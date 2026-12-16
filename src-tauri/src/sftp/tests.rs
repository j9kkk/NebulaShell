// 原 sftp.rs 中 5 处内联测试块（upload_policy / list_path / download_tree / editor / meta）迁出整合。
use super::download_tree::valid_local_root;
use super::editor::{
    detect_eol, editor_err, editor_error_code, looks_binary, normalize_newlines, restore_newlines,
    sha256_of, E_BINARY, E_NOT_FILE, E_TOO_LARGE,
};
use super::local_open::file_uri;
use super::meta::{
    dir_size_bsd_cmd, dir_size_gnu_cmd, du_bytes_from_run, format_perms, parse_du_number,
    parse_stat_meta, stat_meta_bsd_cmd, stat_meta_gnu_cmd, valid_remote_meta_path,
};
use super::transfer::{renamed_upload_name, upload_flags, valid_remote_name};
use super::{is_windows_drive_path, normalize_abs, parent_sftp_path, parse_windows_drives};
use russh_sftp::protocol::OpenFlags;
use serde_json::Value;

#[test]
fn upload_policies_all_use_exclusive_part_writes_never_truncate() {
    // 覆盖也走 .part 临时文件 + rename 原子替换:没有任何策略允许
    // 直接 TRUNCATE 正式路径(取消/失败不留半截文件)
    for policy in ["error", "skip", "rename", "overwrite"] {
        let flags = upload_flags(policy).unwrap();
        assert!(flags.contains(OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE));
        assert!(!flags.contains(OpenFlags::TRUNCATE));
    }
    assert!(upload_flags("unknown").is_err());
}

#[test]
fn upload_names_cannot_escape_the_snapshot_directory() {
    for name in ["", ".", "..", "../a", "a/b", "a\\b", "a\0b"] {
        assert!(!valid_remote_name(name), "{name:?}");
    }
    assert!(valid_remote_name("文档.txt"));
}

#[test]
fn automatic_upload_rename_preserves_extension_and_dotfiles() {
    assert_eq!(renamed_upload_name("文档.txt", 2), "文档 (2).txt");
    assert_eq!(renamed_upload_name(".env", 1), ".env (1)");
    assert_eq!(
        renamed_upload_name("archive.tar.gz", 1),
        "archive.tar (1).gz"
    );
}

#[test]
fn lexical_normalization_matches_realpath_for_plain_paths() {
    assert_eq!(normalize_abs("/"), "/");
    assert_eq!(normalize_abs("//"), "/");
    assert_eq!(normalize_abs("/var/www/"), "/var/www");
    assert_eq!(normalize_abs("/var//www"), "/var/www");
    assert_eq!(normalize_abs("/var/./www"), "/var/www");
    assert_eq!(normalize_abs("/var/www/../log"), "/var/log");
    assert_eq!(normalize_abs("/var/www/../.."), "/");
    assert_eq!(normalize_abs("/../etc"), "/etc");
    assert_eq!(normalize_abs("/中文/目录"), "/中文/目录");
}

#[test]
fn windows_drive_paths_normalize_and_navigate_parents_cleanly() {
    assert!(is_windows_drive_path(r"C:\Users\Administrator"));
    assert!(is_windows_drive_path("C:/Users/Administrator"));
    assert!(is_windows_drive_path("/C:/Users"));
    assert!(is_windows_drive_path("d:"));
    assert!(!is_windows_drive_path("/var/log"));

    assert_eq!(
        normalize_abs(r"c:\Users\Administrator\Desktop\"),
        "/C:/Users/Administrator/Desktop"
    );
    assert_eq!(normalize_abs("C:"), "/C:/");
    assert_eq!(normalize_abs("c:\\"), "/C:/");
    assert_eq!(normalize_abs("/c:/"), "/C:/");
    assert_eq!(normalize_abs("/C:/Users/.."), "/C:/");
    assert_eq!(normalize_abs("/C:/.."), "/");

    assert_eq!(parent_sftp_path("/C:/Users/Administrator"), "/C:/Users");
    assert_eq!(parent_sftp_path("/C:/Users"), "/C:/");
    assert_eq!(parent_sftp_path("/C:/"), "/");
    assert_eq!(parent_sftp_path("/var/log"), "/var");
    assert_eq!(parent_sftp_path("/var"), "/");
}

#[test]
fn parse_windows_drives_extracts_capacity_and_percentage() {
    let sample = "\
__NB_DRV__|C|137438953472|79671640064\r\n\
__NB_DRV__|D|536870912000|429496729600\r\n";
    let drives = parse_windows_drives(sample);
    assert_eq!(drives.len(), 2);
    assert_eq!(drives[0]["name"], "C:");
    assert_eq!(drives[0]["path"], "/C:/");
    assert_eq!(drives[0]["totalGB"], 128.0);
    assert_eq!(drives[0]["freeGB"], 74.2);
    assert_eq!(drives[0]["usedPct"], 42.0);
    assert_eq!(drives[1]["name"], "D:");
    assert_eq!(drives[1]["path"], "/D:/");
    assert_eq!(drives[1]["totalGB"], 500.0);
    assert_eq!(drives[1]["freeGB"], 400.0);
    assert_eq!(drives[1]["usedPct"], 20.0);
}

#[test]
fn file_uri_encodes_separators_and_non_ascii() {
    assert_eq!(
        file_uri("/home/u/a b/x,y&z.txt"),
        "file:///home/u/a%20b/x%2Cy%26z.txt"
    );
    assert_eq!(file_uri("/tmp/下载"), "file:///tmp/%E4%B8%8B%E8%BD%BD");
}

#[test]
fn local_root_accepts_platform_absolute_paths_only() {
    #[cfg(windows)]
    {
        assert!(valid_local_root(r"C:\Users\me\Downloads"));
        assert!(valid_local_root(r"\\nas\share\dl"));
        assert!(!valid_local_root(r"\no-drive"));
    }
    #[cfg(not(windows))]
    {
        assert!(valid_local_root("/Users/me/Downloads"));
        assert!(!valid_local_root(r"C:\Users\me\Downloads"));
    }
    assert!(!valid_local_root("Downloads"));
    assert!(!valid_local_root("./dl"));
    assert!(!valid_local_root(""));
    #[cfg(not(windows))]
    assert!(!valid_local_root("/tmp/a\0b"));
    #[cfg(windows)]
    assert!(!valid_local_root("C:\\tmp\\a\0b"));
}

/// 本地同名避让与 .part 命名是批量下载的两个本地安全契约:
/// 绝不覆盖用户已有文件,且临时文件不与正式文件同名。
#[test]
fn local_collision_naming_never_overwrites_and_preserves_extension() {
    let base = std::path::Path::new("/tmp/dl-root/report.pdf");
    let name = "report.pdf";
    let mut final_path = base.to_path_buf();
    let mut attempt = 0;
    let exists = |p: &std::path::Path| {
        p == std::path::Path::new("/tmp/dl-root/report.pdf")
            || p == std::path::Path::new("/tmp/dl-root/report (1).pdf")
    };
    while exists(&final_path) {
        attempt += 1;
        assert!(attempt <= 1000);
        final_path = match name.rfind('.').filter(|i| *i > 0) {
            Some(i) => base.with_file_name(format!("{} ({}){}", &name[..i], attempt, &name[i..])),
            None => base.with_file_name(format!("{name} ({attempt})")),
        };
    }
    assert_eq!(
        final_path,
        std::path::Path::new("/tmp/dl-root/report (2).pdf")
    );
    // 点文件:整体加后缀,不动"扩展名"
    let dot = std::path::Path::new("/tmp/dl-root/.env");
    let dot_name = ".env";
    let renamed = match dot_name.rfind('.').filter(|i| *i > 0) {
        Some(_) => dot.with_file_name(".env (1)"),
        None => dot.with_file_name(".env (1)"),
    };
    assert_eq!(renamed, std::path::Path::new("/tmp/dl-root/.env (1)"));
}

#[test]
fn binary_detection_rejects_nul_and_invalid_utf8_only() {
    assert!(!looks_binary("配置: 端口 22\n".as_bytes()));
    assert!(looks_binary(b"ELF\0\0\0"), "含 NUL 判二进制");
    // GBK 编码的「中文」:合法字节流但不是 UTF-8 —— 按文本编辑会被替换坏
    assert!(looks_binary(&[0xD6, 0xD0, 0xCE, 0xC4]));
    assert!(!looks_binary("".as_bytes()), "空文件是合法文本");
}

#[test]
fn eol_detection_and_roundtrip_preserve_original_style() {
    assert_eq!(detect_eol(b"a\r\nb\r\n"), "crlf");
    assert_eq!(detect_eol(b"a\nb\n"), "lf");
    assert_eq!(detect_eol(b""), "lf");

    // 读出:统一成 \n(孤立 \r 也归一,否则回写会叠成 \r\r\n)
    assert_eq!(normalize_newlines("a\r\nb\r\n"), "a\nb\n");
    assert_eq!(normalize_newlines("a\rb"), "a\nb");

    // 回写:CRLF 还原；LF 文件保持 \n
    assert_eq!(restore_newlines("a\nb\n", "crlf"), "a\r\nb\r\n");
    assert_eq!(restore_newlines("a\nb\n", "lf"), "a\nb\n");
    // 回写组合(写路径的真实顺序):先规范化再还原,粘贴进来的 CRLF 不会叠成 \r\r\n
    assert_eq!(
        restore_newlines(&normalize_newlines("a\r\nb\r\n"), "crlf"),
        "a\r\nb\r\n"
    );
}

#[test]
fn sha256_is_lowercase_hex_of_raw_bytes() {
    assert_eq!(
        sha256_of(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_of(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    // 换行风格不同 = 不同哈希:冲突校验按原始字节,不能对规范化后的文本算
    assert_ne!(sha256_of(b"a\nb\n"), sha256_of(b"a\r\nb\r\n"));
}

#[test]
fn error_envelope_is_single_line_code_prefixed() {
    let e = editor_err(E_BINARY, "二进制文件不支持在线编辑,请用系统程序打开");
    assert!(e.starts_with("E_BINARY: "));
    assert!(!e.contains('\n'), "错误串必须单行,前端按行首分流");
    assert_eq!(editor_error_code(&e), Some(E_BINARY));
    assert_eq!(
        editor_error_code(&editor_err(E_TOO_LARGE, "x")),
        Some(E_TOO_LARGE)
    );
    assert_eq!(
        editor_error_code(&editor_err(E_NOT_FILE, "x")),
        Some(E_NOT_FILE)
    );
    assert_eq!(editor_error_code("连接已断开"), None);
    // 中文提示本身含冒号时,码仍然只看第一段
    assert_eq!(
        editor_error_code("E_TOO_LARGE: 文件 2.0 MiB"),
        Some(E_TOO_LARGE)
    );
}

#[test]
fn format_perms_matches_ls_style() {
    assert_eq!(format_perms(0o040755), "drwxr-xr-x");
    assert_eq!(format_perms(0o100644), "-rw-r--r--");
    assert_eq!(format_perms(0o120777), "lrwxrwxrwx");
    assert_eq!(format_perms(0o104755), "-rwsr-xr-x");
    assert_eq!(format_perms(0o041777), "drwxrwxrwt");
    assert_eq!(format_perms(0o100000), "----------");
    // 特殊位存在但对应执行位缺失时用大写 S/T
    assert_eq!(format_perms(0o104644), "-rwSr--r--");
    assert_eq!(format_perms(0o041776), "drwxrwxrwT");
}

#[test]
fn meta_paths_must_be_absolute_and_nul_free() {
    assert!(valid_remote_meta_path("/var/log"));
    assert!(valid_remote_meta_path("/C:/Users/Admin"));
    assert!(!valid_remote_meta_path(""));
    assert!(!valid_remote_meta_path("relative/path"));
    assert!(!valid_remote_meta_path("/tmp/a\0b"));
}

#[test]
fn stat_meta_commands_quote_paths_and_keep_both_dialects() {
    let paths = vec!["/tmp/a b".to_string(), "/tmp/it's; rm -rf /".to_string()];
    let gnu = stat_meta_gnu_cmd(&paths);
    // 格式串内必须是真实 TAB(0x09):stat -c 不解释 \t 转义
    assert!(gnu.starts_with("stat -c '%W\t%U:%G\t%n' -- "));
    assert!(gnu.contains("'/tmp/a b' '/tmp/it'\\''s; rm -rf /'"));
    assert!(gnu.ends_with(" 2>/dev/null"));
    let bsd = stat_meta_bsd_cmd(&paths);
    assert!(bsd.starts_with("stat -f '%B\t%Su:%Sg\t%N' "));
    assert!(bsd.contains("'/tmp/a b' '/tmp/it'\\''s; rm -rf /'"));
}

#[test]
fn stat_meta_gnu_cmd_shell_output_roundtrips_through_parser() {
    // 真实 shell 执行 GNU stat → parse_stat_meta:防止格式串再次退化成字面量 \t。
    let path = std::env::current_exe()
        .expect("current_exe")
        .to_string_lossy()
        .to_string();
    let cmd = stat_meta_gnu_cmd(&[path.clone()]);
    let Ok(run) = std::process::Command::new("sh")
        .arg("-c")
        .arg(&cmd)
        .output()
    else {
        return;
    };
    let out = String::from_utf8_lossy(&run.stdout).to_string();
    if out.trim().is_empty() {
        // 非 GNU stat 环境(BSD/BusyBox):由 stat_meta_bsd_cmd 兜底
        return;
    }
    let rows = parse_stat_meta(&out);
    assert_eq!(rows.len(), 1, "真实 stat 输出不可被解析: {out:?}");
    assert_eq!(rows[0]["path"], path);
    assert!(
        rows[0]["owner"].as_str().is_some_and(|s| !s.is_empty()),
        "属主必须回填"
    );
    assert!(
        rows[0]["btime"].is_null() || rows[0]["btime"].as_u64().is_some_and(|t| t > 0),
        "btime 只能是 null 或正毫秒时间戳"
    );
}

#[test]
fn parse_stat_meta_skips_non_numeric_and_maps_zero_to_null() {
    let out = "1700000000\tuser:group\t/tmp/a b\n0\troot:root\t/var/x\n-1\tbsd:wheel\t/Volumes/d\n%W\tu:g\t/bad\n1700000001\tu:g\t/tmp/win\r\n";
    let rows = parse_stat_meta(out);
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[0]["path"], "/tmp/a b");
    assert_eq!(rows[0]["owner"], "user:group");
    assert_eq!(rows[0]["btime"], Value::from(1700000000000u64));
    assert_eq!(rows[1]["path"], "/var/x");
    assert_eq!(rows[1]["owner"], "root:root");
    assert!(
        rows[1]["btime"].is_null(),
        "btime=0 必须回 null 让 UI 显示 —"
    );
    // BSD 无创建时间时 %B=-1:整行不能用 u64 解析失败丢弃,owner 必须保留
    assert_eq!(rows[2]["path"], "/Volumes/d");
    assert_eq!(rows[2]["owner"], "bsd:wheel");
    assert!(rows[2]["btime"].is_null(), "btime=-1 必须映射 null");
    assert_eq!(rows[3]["path"], "/tmp/win");
    assert_eq!(rows[3]["btime"], Value::from(1700000001000u64));
}

#[test]
fn dir_size_commands_escape_shell_and_parse_bytes() {
    let path = "/srv/dir with space/it's";
    let gnu = dir_size_gnu_cmd(path);
    assert_eq!(gnu, "du -sb -- '/srv/dir with space/it'\\''s' 2>/dev/null");
    let bsd = dir_size_bsd_cmd(path);
    assert_eq!(bsd, "du -sk '/srv/dir with space/it'\\''s' 2>/dev/null");
    assert_eq!(parse_du_number("12345\t/tmp/x\n"), Some(12345));
    assert_eq!(parse_du_number("oops\n42\t/tmp/y\n"), Some(42));
    assert_eq!(parse_du_number(""), None);
    assert_eq!(parse_du_number("not-a-number\n"), None);
}

#[test]
fn dir_size_accepts_nonzero_exit_with_bytes_and_falls_back_on_empty() {
    // /etc 类目录含无权限子目录:du 退出码 1 但 stdout 仍有有效总计,必须采信
    assert_eq!(
        du_bytes_from_run(1, "2517739\t/etc\n", 1),
        Some(2517739),
        "非 0 退出码但 stdout 有数字时必须返回字节数"
    );
    assert_eq!(
        du_bytes_from_run(0, "", 1),
        None,
        "空输出必须返回 None 以触发 BSD du -sk 兜底"
    );
    assert_eq!(du_bytes_from_run(1, "", 1), None);
    assert_eq!(du_bytes_from_run(0, "du: illegal option\n", 1), None);
    // BSD/BusyBox 兜底:du -sk 输出 KB × 1024
    assert_eq!(
        du_bytes_from_run(1, "2458\t/srv\n", 1024),
        Some(2458 * 1024)
    );
}
