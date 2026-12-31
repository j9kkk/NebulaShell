// 原 sftp.rs 中 5 处内联测试块（upload_policy / list_path / download_tree / editor / meta）迁出整合。
use super::download_tree::{
    download_tree, download_tree_for_test, download_tree_with_publish_mode, valid_local_root,
    DownloadTreeTestHooks,
};
use super::editor::{
    detect_eol, editor_err, editor_error_code, looks_binary, normalize_newlines, restore_newlines,
    sha256_of, E_ATOMIC_UNSUPPORTED, E_BINARY, E_NOT_FILE, E_TOO_LARGE,
};
use super::local_open::file_uri;
use super::meta::{
    dir_size_bsd_cmd, dir_size_gnu_cmd, du_bytes_from_run, format_perms, parse_du_number,
    parse_stat_meta, stat_meta_bsd_cmd, stat_meta_gnu_cmd, valid_remote_meta_path,
};
use super::transfer::{
    create_exclusive_local_temp, download_with_policy, download_with_policy_for_test,
    download_with_policy_publish_mode, parse_download_policy, publish_local_with_rename_with,
    publish_no_overwrite, publish_no_overwrite_with, renamed_upload_name, temp_part_name,
    upload_flags, valid_remote_name, verify_downloaded_len, DownloadConflictPolicy,
    DownloadTestHooks, PublishNoOverwriteError, PublishNoReplaceMode,
};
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
fn shared_numbered_name_covers_index_zero_dotfiles_multi_ext_cjk_and_no_ext() {
    use crate::session_meta::numbered_name;
    assert_eq!(numbered_name(".env", 0), ".env");
    assert_eq!(numbered_name(".env", 1), ".env (1)");
    assert_eq!(numbered_name("a.tar.gz", 0), "a.tar.gz");
    assert_eq!(numbered_name("a.tar.gz", 1), "a.tar (1).gz");
    assert_eq!(numbered_name("中文文档.md", 0), "中文文档.md");
    assert_eq!(numbered_name("中文文档.md", 3), "中文文档 (3).md");
    assert_eq!(numbered_name("Makefile", 0), "Makefile");
    assert_eq!(numbered_name("Makefile", 2), "Makefile (2)");
    assert_eq!(numbered_name("中文无后缀", 1), "中文无后缀 (1)");
}

#[test]
fn download_policy_and_temp_part_name_guard_inputs() {
    assert_eq!(
        parse_download_policy("overwrite").unwrap(),
        DownloadConflictPolicy::Overwrite
    );
    assert_eq!(
        parse_download_policy("error").unwrap(),
        DownloadConflictPolicy::Error
    );
    assert_eq!(
        parse_download_policy("skip").unwrap(),
        DownloadConflictPolicy::Skip
    );
    assert_eq!(
        parse_download_policy("rename").unwrap(),
        DownloadConflictPolicy::Rename
    );
    assert!(parse_download_policy("invalid").is_err());

    let long_cjk = "测试文件名".repeat(50);
    let part = temp_part_name(&long_cjk);
    assert!(part.starts_with('.'));
    assert!(part.contains(".nbpart-"));
    assert!(
        part.len() < 160,
        "临时文件名必须受长度上限保护: {}",
        part.len()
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
    assert_eq!(
        editor_error_code(&editor_err(E_ATOMIC_UNSUPPORTED, "不支持 posix-rename")),
        Some(E_ATOMIC_UNSUPPORTED)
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

// ───────────────────────── 本地原子 no-replace 发布 ─────────────────────────

fn list_dir_entries(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publish_no_overwrite_atomically_publishes_and_never_replaces_existing_targets() {
    let dir = std::env::temp_dir().join(format!("nb-noreplace-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();

    // 1. 目标不存在：原子发布成功，临时文件消失
    let part1 = dir.join(".a.nbpart-1");
    let target1 = dir.join("a.txt");
    std::fs::write(&part1, b"fresh-1").unwrap();
    publish_no_overwrite(&part1, &target1)
        .await
        .expect("目标不存在应发布成功");
    assert!(!part1.exists(), "发布后临时文件应已移走");
    assert_eq!(std::fs::read(&target1).unwrap(), b"fresh-1");

    // 2. 目标已存在普通文件：原子返回 AlreadyExists，原文件逐字节不变
    let part2 = dir.join(".a.nbpart-2");
    std::fs::write(&part2, b"should-not-overwrite").unwrap();
    let res = publish_no_overwrite(&part2, &target1).await;
    assert_eq!(res, Err(PublishNoOverwriteError::AlreadyExists));
    assert_eq!(std::fs::read(&target1).unwrap(), b"fresh-1");
    assert!(part2.exists());
    std::fs::remove_file(&part2).unwrap();

    // 3. 目标已存在目录：返回 AlreadyExists（或非覆盖失败），目录完好无损
    let existing_dir = dir.join("occupied-dir");
    std::fs::create_dir_all(&existing_dir).unwrap();
    let part3 = dir.join(".dir.nbpart-3");
    std::fs::write(&part3, b"dir-test").unwrap();
    let res_dir = publish_no_overwrite(&part3, &existing_dir).await;
    assert!(
        matches!(res_dir, Err(PublishNoOverwriteError::AlreadyExists)),
        "已存在目录应被原子拒绝: {res_dir:?}"
    );
    assert!(existing_dir.is_dir());
    std::fs::remove_file(&part3).unwrap();

    // 4. Unix 悬空符号链接：同样不得被覆盖或删除
    #[cfg(unix)]
    {
        let broken_link = dir.join("dangling.txt");
        std::os::unix::fs::symlink(dir.join("missing-target"), &broken_link).unwrap();
        let part4 = dir.join(".dangling.nbpart-4");
        std::fs::write(&part4, b"link-test").unwrap();
        let res_link = publish_no_overwrite(&part4, &broken_link).await;
        assert_eq!(res_link, Err(PublishNoOverwriteError::AlreadyExists));
        assert!(
            std::fs::symlink_metadata(&broken_link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "悬空符号链接不得被覆盖或删除"
        );
        std::fs::remove_file(&part4).unwrap();
    }

    // 5. 多任务并发竞争同一目标：有且仅有一个胜出，其余全部 AlreadyExists，内容完整
    let race_target = dir.join("race.txt");
    let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(8));
    let mut tasks = Vec::new();
    for i in 0..8usize {
        let b = barrier.clone();
        let p = dir.join(format!(".race.nbpart-{i}"));
        let t = race_target.clone();
        let body = format!("winner-{i:04}").into_bytes();
        std::fs::write(&p, &body).unwrap();
        tasks.push(tokio::spawn(async move {
            b.wait().await;
            let r = publish_no_overwrite(&p, &t).await;
            if r.is_err() {
                let _ = tokio::fs::remove_file(&p).await;
            }
            (i, r)
        }));
    }
    let mut winners = Vec::new();
    for t in tasks {
        let (i, r) = t.await.unwrap();
        match r {
            Ok(()) => winners.push(i),
            Err(PublishNoOverwriteError::AlreadyExists) => {}
            Err(other) => panic!("并发竞争只允许 Ok 或 AlreadyExists，实际: {other:?}"),
        }
    }
    assert_eq!(
        winners.len(),
        1,
        "并发竞争必须恰好只有一个胜出者: {winners:?}"
    );
    assert_eq!(
        std::fs::read(&race_target).unwrap(),
        format!("winner-{:04}", winners[0]).into_bytes()
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publish_no_overwrite_fails_safely_without_rename_fallback_when_hard_link_unsupported() {
    let dir = std::env::temp_dir().join(format!("nb-noreplace-fb-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();

    // 1. hard_link 不支持且目标不存在：绝不回退到普通 rename，明确报错安全失败
    let part1 = dir.join(".unsup.nbpart-1");
    let target1 = dir.join("never-created.txt");
    std::fs::write(&part1, b"unsup-data").unwrap();
    let res1 = publish_no_overwrite_with(&part1, &target1, |_, _| async {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "no hard_link",
        ))
    })
    .await;
    match res1 {
        Err(PublishNoOverwriteError::Unsupported(msg)) => {
            assert!(msg.contains("不支持原子非覆盖发布"), "{msg}");
        }
        other => panic!("hard_link 不支持时必须返回 Unsupported 安全失败，实际: {other:?}"),
    }
    assert!(!target1.exists(), "不得回退普通 rename 偷偷落盘");
    assert!(part1.exists(), "失败时应由调用方清理临时文件");
    std::fs::remove_file(&part1).unwrap();

    // 2. hard_link 返回 PermissionDenied（模拟 FAT32/exFAT 等返回 EPERM）且目标已存在：
    //    绝不回退 symlink_metadata + rename，绝不覆盖也绝不删除目标
    let part2 = dir.join(".unsup.nbpart-2");
    let target2 = dir.join("existing-peer.txt");
    std::fs::write(&target2, b"peer-precious-data").unwrap();
    std::fs::write(&part2, b"download-data").unwrap();
    let res2 = publish_no_overwrite_with(&part2, &target2, |_, _| async {
        Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "hard_link EPERM on fat32",
        ))
    })
    .await;
    match res2 {
        Err(PublishNoOverwriteError::Other(msg)) => {
            assert!(msg.contains("未回退普通重命名"), "{msg}");
        }
        other => panic!("hard_link 权限/策略失败必须安全报错且不回退 rename，实际: {other:?}"),
    }
    assert_eq!(
        std::fs::read(&target2).unwrap(),
        b"peer-precious-data",
        "既有目标绝不能被覆盖或删除"
    );

    // 3. publish_local_with_rename_with 在底层不支持时立刻安全失败，不刷 1000 次、不删已有目标
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls_c = calls.clone();
    let rename_err =
        publish_local_with_rename_with(&part2, &target2, "existing-peer.txt", move |_, _| {
            calls_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async {
                Err(PublishNoOverwriteError::Unsupported(
                    "当前文件系统不支持原子非覆盖发布".into(),
                ))
            }
        })
        .await
        .expect_err("无法保证 no-replace 时避让重命名必须安全失败");
    assert!(rename_err.contains("不支持原子非覆盖发布"), "{rename_err}");
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(std::fs::read(&target2).unwrap(), b"peer-precious-data");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_and_download_tree_fail_safely_without_touching_target_when_no_replace_unsupported(
) {
    use crate::sftp_mock::*;
    use std::collections::HashMap;
    use std::sync::Arc;

    let remote_payload = b"remote-file-content".to_vec();
    let mut dirs = HashMap::new();
    dirs.insert("/tree".to_string(), vec![("keep.txt".to_string(), false)]);

    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(remote_payload.clone()),
        dirs,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;

    // 1. 单文件下载（error / skip / rename）在无法保证 no-replace 时均安全失败，
    //    清理 .nbpart-* 且绝不创建、修改或删除目标文件。
    for policy in ["error", "skip"] {
        let sub = fx.local(&format!("unsup-{policy}"));
        std::fs::create_dir_all(&sub).unwrap();
        let target = sub.join("fresh.txt");
        let err = download_with_policy_publish_mode(
            sftp.clone(),
            fx.app.clone(),
            fx.sid.clone(),
            "/tree/keep.txt",
            target.to_str().unwrap(),
            "download",
            policy,
            None,
            None,
            PublishNoReplaceMode::SimulateUnsupported,
        )
        .await
        .expect_err("无法保证 no-replace 时必须安全失败");
        assert!(
            err.contains("不支持原子非覆盖发布"),
            "policy={policy} err={err}"
        );
        assert!(!target.exists(), "policy={policy} 不得回退普通 rename 落盘");
        assert!(
            list_dir_entries(&sub).is_empty(),
            "policy={policy} 失败后不得残留 .nbpart-* 临时文件"
        );
    }

    // rename 策略遇到已存在目标且底层不支持 no-replace：保留原件、清理临时文件、明确报错
    let rename_dir = fx.local("unsup-rename");
    std::fs::create_dir_all(&rename_dir).unwrap();
    let existing = rename_dir.join("keep.txt");
    let orig = b"local-existing-bytes".to_vec();
    std::fs::write(&existing, &orig).unwrap();
    let rename_err = download_with_policy_publish_mode(
        sftp.clone(),
        fx.app.clone(),
        fx.sid.clone(),
        "/tree/keep.txt",
        existing.to_str().unwrap(),
        "download",
        "rename",
        None,
        None,
        PublishNoReplaceMode::SimulateUnsupported,
    )
    .await
    .expect_err("rename 在无法保证 no-replace 时必须安全失败");
    assert!(rename_err.contains("不支持原子非覆盖发布"), "{rename_err}");
    assert_eq!(
        std::fs::read(&existing).unwrap(),
        orig,
        "原文件不得被覆盖或删除"
    );
    assert_eq!(
        list_dir_entries(&rename_dir),
        vec!["keep.txt".to_string()],
        "不得残留临时文件或通过普通 rename 生成副本"
    );

    // 2. download_tree 在无法保证 no-replace 时安全记录失败，保留既有本地文件且无临时文件残留
    let tree_root = fx.local("unsup-tree");
    let existing_tree_file = tree_root.join("tree").join("keep.txt");
    std::fs::create_dir_all(existing_tree_file.parent().unwrap()).unwrap();
    std::fs::write(&existing_tree_file, &orig).unwrap();
    let tree_res = download_tree_with_publish_mode(
        &sftp,
        fx.app.clone(),
        fx.sid.clone(),
        "/tree",
        tree_root.to_str().unwrap(),
        None,
        None,
        PublishNoReplaceMode::SimulateUnsupported,
    )
    .await
    .expect("download_tree 应返回逐项隔离结果");
    assert_eq!(tree_res["done"], serde_json::json!(0));
    assert_eq!(tree_res["failed"], serde_json::json!(1));
    assert!(
        tree_res["lastError"]
            .as_str()
            .unwrap_or("")
            .contains("不支持原子非覆盖发布"),
        "{tree_res}"
    );
    assert_eq!(
        std::fs::read(&existing_tree_file).unwrap(),
        orig,
        "download_tree 失败不得删除或覆盖已有本地文件"
    );
    assert_eq!(
        list_dir_entries(&tree_root.join("tree")),
        vec!["keep.txt".to_string()],
        "download_tree 失败后不得残留 .nbpart-* 临时文件"
    );
}

// ───────────────────────── 下载已知长度校验 / 提前 EOF 保护 ─────────────────────────

#[test]
fn verify_downloaded_len_distinguishes_unknown_empty_and_mismatched_lengths() {
    // 未知长度：0 字节和非 0 字节均允许
    assert!(verify_downloaded_len(None, 0).is_ok());
    assert!(verify_downloaded_len(None, 12345).is_ok());
    // 已知空文件：仅 0 字节合法，非 0 拒绝
    assert!(verify_downloaded_len(Some(0), 0).is_ok());
    assert!(verify_downloaded_len(Some(0), 1).is_err());
    // 已知非空文件：精确匹配才通过，变短或变长均拒绝
    assert!(verify_downloaded_len(Some(1024), 1024).is_ok());
    assert!(verify_downloaded_len(Some(1024), 512).is_err());
    assert!(verify_downloaded_len(Some(1024), 2048).is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serial_download_truncated_or_grown_after_stat_fails_and_preserves_existing_file() {
    use crate::sftp_mock::*;
    use std::sync::Arc;

    let orig = b"precious-old-local-file-contents-must-stay-intact".to_vec();

    // 1. 串行下载：stat 报 128 KiB，实际读取在 40 KiB 处提前 EOF（截短）
    //    即使策略为 overwrite，也必须失败、清理 .nbpart-* 并逐字节保留旧目标！
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(40 * 1024)),
            stat_size_override: Some(Some(128 * 1024)),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local("serial-trunc");
        std::fs::create_dir_all(&sub).unwrap();
        let target = sub.join("app.bin");
        std::fs::write(&target, &orig).unwrap();

        let err = download_with_policy(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/app.bin",
            target.to_str().unwrap(),
            "download",
            "overwrite",
            None,
            None,
        )
        .await
        .expect_err("串行下载提前 EOF（stat 后截短）绝不能当成功覆盖旧文件");
        assert!(err.contains("变短") || err.contains("EOF"), "{err}");
        assert_eq!(
            std::fs::read(&target).unwrap(),
            orig,
            "提前 EOF 失败后旧目标必须逐字节保留"
        );
        assert_eq!(
            list_dir_entries(&sub),
            vec!["app.bin".to_string()],
            "不得残留 .nbpart-* 临时文件"
        );
    }

    // 2. 串行下载：stat 报 32 KiB，实际读取超过 32 KiB（变长）→ 同样失败并保留旧目标
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(64 * 1024)),
            stat_size_override: Some(Some(32 * 1024)),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local("serial-grown");
        std::fs::create_dir_all(&sub).unwrap();
        let target = sub.join("app.bin");
        std::fs::write(&target, &orig).unwrap();

        let err = download_with_policy(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/app.bin",
            target.to_str().unwrap(),
            "download",
            "overwrite",
            None,
            None,
        )
        .await
        .expect_err("远端长度变长时不得用不一致副本覆盖旧文件");
        assert!(err.contains("长度"), "{err}");
        assert_eq!(std::fs::read(&target).unwrap(), orig);
        assert_eq!(list_dir_entries(&sub), vec!["app.bin".to_string()]);
    }

    // 3. 已知空文件（stat=Some(0)，实际 0 字节）：合法成功
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(Vec::new()),
            stat_size_override: Some(Some(0)),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local("serial-empty");
        std::fs::create_dir_all(&sub).unwrap();
        let target = sub.join("empty.txt");
        let res = download_with_policy(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/empty.txt",
            target.to_str().unwrap(),
            "download",
            "overwrite",
            None,
            None,
        )
        .await
        .expect("已知空文件 0 字节下载应成功");
        assert_eq!(res["bytes"], serde_json::json!(0));
        assert_eq!(std::fs::read(&target).unwrap(), Vec::<u8>::new());
    }

    // 4. 未知长度（stat=None）：无论 0 字节还是非空字节均合法成功
    for (tag, payload) in [
        ("unknown-empty", Vec::new()),
        ("unknown-nonempty", b"streamed-unknown-len".to_vec()),
    ] {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(payload.clone()),
            stat_size_override: Some(None),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local(tag);
        std::fs::create_dir_all(&sub).unwrap();
        let target = sub.join("stream.bin");
        let res = download_with_policy(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/stream.bin",
            target.to_str().unwrap(),
            "download",
            "overwrite",
            None,
            None,
        )
        .await
        .expect("未知长度下载在 EOF 时应成功");
        assert_eq!(res["bytes"], serde_json::json!(payload.len() as u64));
        assert_eq!(std::fs::read(&target).unwrap(), payload);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parallel_download_truncated_or_grown_after_stat_fails_and_preserves_existing_file() {
    use crate::sftp_mock::*;
    use std::sync::Arc;

    let orig = b"existing-large-target-must-not-be-overwritten".to_vec();

    // 1. 分段路径（stat=8 MiB），实际只有 7 MiB（stat 后截短）→ 失败并保留旧目标
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(7 * MIB)),
            stat_size_override: Some(Some(8 * MIB)),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local("par-trunc");
        std::fs::create_dir_all(&sub).unwrap();
        let target = sub.join("big.bin");
        std::fs::write(&target, &orig).unwrap();

        let err = download_with_policy(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/big.bin",
            target.to_str().unwrap(),
            "download",
            "overwrite",
            None,
            None,
        )
        .await
        .expect_err("分段下载遇到 stat 后截短必须失败");
        assert!(err.contains("变短") || err.contains("EOF"), "{err}");
        assert_eq!(std::fs::read(&target).unwrap(), orig);
        assert_eq!(list_dir_entries(&sub), vec!["big.bin".to_string()]);
    }

    // 2. 分段路径（stat=8 MiB），实际有 8 MiB + 128 字节（stat 后变长）→ 失败并保留旧目标
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(8 * MIB + 128)),
            stat_size_override: Some(Some(8 * MIB)),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local("par-grown");
        std::fs::create_dir_all(&sub).unwrap();
        let target = sub.join("big.bin");
        std::fs::write(&target, &orig).unwrap();

        let err = download_with_policy(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/big.bin",
            target.to_str().unwrap(),
            "download",
            "overwrite",
            None,
            None,
        )
        .await
        .expect_err("分段下载遇到 stat 后变长必须失败");
        assert!(err.contains("长度"), "{err}");
        assert_eq!(std::fs::read(&target).unwrap(), orig);
        assert_eq!(list_dir_entries(&sub), vec!["big.bin".to_string()]);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_tree_rejects_truncated_file_preserves_existing_and_accepts_empty_or_unknown() {
    use crate::sftp_mock::*;
    use std::collections::HashMap;
    use std::sync::Arc;

    let orig = b"existing-tree-file-untouched".to_vec();

    // 1. download_tree：stat 后截短 → 记入 failed，旧文件逐字节不变，不生成缺字节 (1) 副本或 .nbpart
    {
        let mut dirs = HashMap::new();
        dirs.insert("/tree".to_string(), vec![("data.bin".to_string(), false)]);
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(16 * 1024)),
            stat_size_override: Some(Some(64 * 1024)),
            dirs,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let root = fx.local("tree-trunc");
        let existing = root.join("tree").join("data.bin");
        std::fs::create_dir_all(existing.parent().unwrap()).unwrap();
        std::fs::write(&existing, &orig).unwrap();

        let res = download_tree(
            &sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/tree",
            root.to_str().unwrap(),
            None,
            None,
        )
        .await
        .expect("download_tree 返回逐项统计");
        assert_eq!(res["done"], serde_json::json!(0));
        assert_eq!(res["failed"], serde_json::json!(1));
        let last_err = res["lastError"].as_str().unwrap_or("");
        assert!(
            last_err.contains("变短") || last_err.contains("EOF"),
            "{res}"
        );
        assert_eq!(std::fs::read(&existing).unwrap(), orig);
        assert_eq!(
            list_dir_entries(&root.join("tree")),
            vec!["data.bin".to_string()],
            "截短文件不得落地也不得残留 .nbpart-*"
        );
    }

    // 2. download_tree：已知空文件与未知长度均应成功落盘，且不覆盖已有同名文件
    for (tag, payload, size_override) in [
        ("tree-empty", Vec::new(), Some(Some(0))),
        ("tree-unknown", b"tree-unknown-body".to_vec(), Some(None)),
    ] {
        let mut dirs = HashMap::new();
        dirs.insert("/tree".to_string(), vec![("item.txt".to_string(), false)]);
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(payload.clone()),
            stat_size_override: size_override,
            dirs,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let root = fx.local(tag);
        let existing = root.join("tree").join("item.txt");
        std::fs::create_dir_all(existing.parent().unwrap()).unwrap();
        std::fs::write(&existing, &orig).unwrap();

        let res = download_tree(
            &sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/tree",
            root.to_str().unwrap(),
            None,
            None,
        )
        .await
        .expect("download_tree 应成功");
        assert_eq!(res["done"], serde_json::json!(1), "{tag}: {res}");
        assert_eq!(res["failed"], serde_json::json!(0), "{tag}: {res}");
        assert_eq!(std::fs::read(&existing).unwrap(), orig, "{tag}: 原文件不变");
        assert_eq!(
            std::fs::read(root.join("tree").join("item (1).txt")).unwrap(),
            payload,
            "{tag}: 新文件应避让重命名为 item (1).txt"
        );
        assert_eq!(
            list_dir_entries(&root.join("tree")),
            vec!["item (1).txt".to_string(), "item.txt".to_string()]
        );
    }
}

// ───────────────────────── 单文件覆盖取消边界 & Unix 权限保护 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_overwrite_cancel_after_metadata_before_commit_preserves_old_file() {
    use crate::sftp_mock::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let orig = b"precious-old-local-file-must-survive-cancel".to_vec();
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(b"new-remote-payload-that-must-not-overwrite".to_vec()),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let sub = fx.local("overwrite-cancel-window");
    std::fs::create_dir_all(&sub).unwrap();
    let target = sub.join("config.toml");
    std::fs::write(&target, &orig).unwrap();

    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_in_hook = cancel.clone();
    let hooks = DownloadTestHooks {
        // 确定性注入：在完成 symlink_metadata 之后、进入最终取消/提交门闩之前置位取消。
        // 旧实现中最后一次 cancelled() 在 symlink_metadata().await 之前，此时仍会继续 rename 覆盖旧文件。
        before_overwrite_commit: Some(Box::new(move || {
            cancel_in_hook.store(true, Ordering::Release);
        })),
        after_overwrite_gate: None,
        ..Default::default()
    };

    let res = download_with_policy_for_test(
        sftp,
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/config.toml",
        target.to_str().unwrap(),
        "download",
        "overwrite",
        None,
        Some(cancel),
        None,
        hooks,
    )
    .await
    .expect("取消应返回 cancelled 回包而非错误");

    assert_eq!(res["cancelled"], serde_json::json!(true));
    assert_eq!(
        std::fs::read(&target).unwrap(),
        orig,
        "覆盖提交前取消必须逐字节保留旧文件"
    );
    assert_eq!(
        list_dir_entries(&sub),
        vec!["config.toml".to_string()],
        "取消后必须清理 .nbpart-* 临时文件"
    );
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unix_local_download_restricts_temp_to_0600_preserves_regular_mode_and_never_follows_symlink(
) {
    use crate::sftp_mock::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;

    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(b"secret-downloaded-payload".to_vec()),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let sub = fx.local("unix-perms");
    std::fs::create_dir_all(&sub).unwrap();

    // 1. 临时文件从创建起即为 0600（绝不以 0644 创建）
    let (tmp_path, tmp_file) = create_exclusive_local_temp(&sub, "id_rsa")
        .await
        .expect("创建独占临时文件应成功");
    let tmp_mode = std::fs::symlink_metadata(&tmp_path)
        .unwrap()
        .permissions()
        .mode()
        & 0o7777;
    assert_eq!(
        tmp_mode, 0o600,
        "Unix 本地下载临时文件创建即须限制为 0600，实际: {:04o}",
        tmp_mode
    );
    drop(tmp_file);
    std::fs::remove_file(&tmp_path).unwrap();

    // 2. 新建下载（目标不存在）：保持 0600，绝不放宽为 0644
    let fresh = sub.join("fresh.key");
    download_with_policy(
        sftp.clone(),
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/fresh.key",
        fresh.to_str().unwrap(),
        "download",
        "overwrite",
        None,
        None,
    )
    .await
    .expect("新建下载应成功");
    assert_eq!(
        std::fs::symlink_metadata(&fresh)
            .unwrap()
            .permissions()
            .mode()
            & 0o7777,
        0o600,
        "新建下载文件应保持 0600 最小权限"
    );

    // 3. 覆盖已有 0600 / 0640 / 0755 / 0400 普通文件：保留原读写权限（不放宽）
    for orig_mode in [0o600u32, 0o640, 0o755, 0o400] {
        let target = sub.join(format!("existing-{orig_mode:04o}.dat"));
        std::fs::write(&target, b"old-secret").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(orig_mode)).unwrap();

        download_with_policy(
            sftp.clone(),
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/secret.dat",
            target.to_str().unwrap(),
            "download",
            "overwrite",
            None,
            None,
        )
        .await
        .expect("覆盖普通文件应成功");

        assert_eq!(
            std::fs::read(&target).unwrap(),
            b"secret-downloaded-payload"
        );
        let after_mode = std::fs::symlink_metadata(&target)
            .unwrap()
            .permissions()
            .mode()
            & 0o7777;
        assert_eq!(
            after_mode, orig_mode,
            "覆盖已有普通文件应精确保留 {:04o}，实际 {:04o}",
            orig_mode, after_mode
        );
    }

    // 4. 覆盖带特殊位（如 sticky 0o1640）的普通文件：剥离特殊位，仅保留读写权限 0640
    let special_target = sub.join("special-bits.dat");
    std::fs::write(&special_target, b"old-special").unwrap();
    if std::fs::set_permissions(&special_target, std::fs::Permissions::from_mode(0o1640)).is_ok() {
        let before_mode = std::fs::symlink_metadata(&special_target)
            .unwrap()
            .permissions()
            .mode()
            & 0o7777;
        if before_mode & 0o7000 != 0 {
            download_with_policy(
                sftp.clone(),
                fx.app.clone(),
                fx.sid.clone(),
                "/remote/special.dat",
                special_target.to_str().unwrap(),
                "download",
                "overwrite",
                None,
                None,
            )
            .await
            .expect("覆盖带特殊位文件应成功");
            let after_mode = std::fs::symlink_metadata(&special_target)
                .unwrap()
                .permissions()
                .mode()
                & 0o7777;
            assert_eq!(
                after_mode,
                before_mode & 0o777,
                "覆盖时必须剥离特殊位（setuid/setgid/sticky），实际 {:04o}",
                after_mode
            );
        }
    }

    // 5. 覆盖目标为 symlink：绝不跟随 symlink 写入或复制目标 0644 权限；
    //    原 symlink 目标文件毫发无损，替换后的普通文件保持 0600
    let real_target = sub.join("symlink-real-target.txt");
    std::fs::write(&real_target, b"do-not-touch-symlink-target").unwrap();
    std::fs::set_permissions(&real_target, std::fs::Permissions::from_mode(0o644)).unwrap();
    let link_path = sub.join("link-to-target.txt");
    std::os::unix::fs::symlink(&real_target, &link_path).unwrap();

    download_with_policy(
        sftp,
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/link.txt",
        link_path.to_str().unwrap(),
        "download",
        "overwrite",
        None,
        None,
    )
    .await
    .expect("覆盖 symlink 条目本身应成功");

    assert_eq!(
        std::fs::read(&real_target).unwrap(),
        b"do-not-touch-symlink-target",
        "绝不能跟随 symlink 覆写其目标文件"
    );
    assert_eq!(
        std::fs::symlink_metadata(&real_target)
            .unwrap()
            .permissions()
            .mode()
            & 0o7777,
        0o644
    );
    let link_after = std::fs::symlink_metadata(&link_path).unwrap();
    assert!(
        link_after.file_type().is_file() && !link_after.file_type().is_symlink(),
        "rename 应原子替换 symlink 条目本身为普通文件"
    );
    assert_eq!(
        link_after.permissions().mode() & 0o7777,
        0o600,
        "不得从 symlink 或其指向目标继承 0644/0777 权限"
    );
    assert_eq!(
        std::fs::read(&link_path).unwrap(),
        b"secret-downloaded-payload"
    );
}

// ───────────────────────── downloadTree 逐文件提交与取消互斥 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_tree_cancel_guards_each_commit_rename_retry_and_last_item_without_rollback() {
    use crate::sftp_mock::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    let payload = b"tree-file-body".to_vec();

    // 1. 批量两文件：首文件提交后不回滚；取消落在第二个文件同步 hard_link 前 -> 阻止第二个提交，
    //    返回 cancelled: true, done: 1，零临时文件残留。
    {
        let mut dirs = HashMap::new();
        dirs.insert(
            "/tree".to_string(),
            vec![("a.txt".to_string(), false), ("b.txt".to_string(), false)],
        );
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(payload.clone()),
            dirs,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let root = fx.local("tree-cancel-second");
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_hook = cancel.clone();
        let hooks = DownloadTreeTestHooks {
            before_hard_link: Some(Arc::new(move |name, attempt| {
                if name == "b.txt" && attempt == 0 {
                    cancel_hook.store(true, Ordering::Release);
                }
            })),
            after_hard_link_commit: None,
        };

        let res = download_tree_for_test(
            &sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/tree",
            root.to_str().unwrap(),
            None,
            Some(cancel),
            None,
            hooks,
        )
        .await
        .expect("取消应返回 cancelled 结果");

        assert_eq!(res["cancelled"], serde_json::json!(true), "{res}");
        assert_eq!(res["done"], serde_json::json!(1), "{res}");
        assert_eq!(res["failed"], serde_json::json!(0), "{res}");
        assert_eq!(
            list_dir_entries(&root.join("tree")),
            vec!["a.txt".to_string()],
            "已提交的 a.txt 不得回滚，未提交的 b.txt 与临时文件不得落地"
        );
        assert_eq!(
            std::fs::read(root.join("tree").join("a.txt")).unwrap(),
            payload
        );
    }

    // 2. 重命名避让重试时复查取消：dup.txt 已存在使 attempt=0 命中 AlreadyExists，
    //    在 attempt=1 之前置位取消 -> 立刻中止重试，不生成 dup (1).txt，保留原 dup.txt。
    {
        let mut dirs = HashMap::new();
        dirs.insert("/tree".to_string(), vec![("dup.txt".to_string(), false)]);
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(payload.clone()),
            dirs,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let root = fx.local("tree-cancel-retry");
        let existing = root.join("tree").join("dup.txt");
        std::fs::create_dir_all(existing.parent().unwrap()).unwrap();
        std::fs::write(&existing, b"keep-existing-dup").unwrap();

        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_hook = cancel.clone();
        let seen_attempts = Arc::new(AtomicUsize::new(0));
        let seen_attempts_hook = seen_attempts.clone();
        let hooks = DownloadTreeTestHooks {
            before_hard_link: Some(Arc::new(move |name, attempt| {
                seen_attempts_hook.fetch_add(1, Ordering::SeqCst);
                if name == "dup.txt" && attempt == 1 {
                    cancel_hook.store(true, Ordering::Release);
                }
            })),
            after_hard_link_commit: None,
        };

        let res = download_tree_for_test(
            &sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/tree",
            root.to_str().unwrap(),
            None,
            Some(cancel),
            None,
            hooks,
        )
        .await
        .expect("重试期取消应返回 cancelled 结果");

        assert_eq!(res["cancelled"], serde_json::json!(true), "{res}");
        assert_eq!(res["done"], serde_json::json!(0), "{res}");
        assert_eq!(seen_attempts.load(Ordering::SeqCst), 2);
        assert_eq!(std::fs::read(&existing).unwrap(), b"keep-existing-dup");
        assert_eq!(
            list_dir_entries(&root.join("tree")),
            vec!["dup.txt".to_string()],
            "重试复查取消后不得生成 dup (1).txt 或残留 .nbpart-*"
        );
    }

    // 3. 最后一项提交之后收到取消（目录树 & 顶层单文件两种入口）：
    //    已提交文件不回滚（done 保持准确），但整批结果必须返回 cancelled: true。
    for (tag, remote_root, dirs, expected_rel) in [
        (
            "tree-cancel-after-last-dir",
            "/tree",
            HashMap::from([("/tree".to_string(), vec![("only.txt".to_string(), false)])]),
            std::path::PathBuf::from("tree").join("only.txt"),
        ),
        (
            "tree-cancel-after-last-single",
            "/only.txt",
            HashMap::new(),
            std::path::PathBuf::from("only.txt"),
        ),
    ] {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(payload.clone()),
            dirs,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let root = fx.local(tag);
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_hook = cancel.clone();
        let hooks = DownloadTreeTestHooks {
            before_hard_link: None,
            after_hard_link_commit: Some(Arc::new(move |_, _| {
                cancel_hook.store(true, Ordering::Release);
            })),
        };

        let res = download_tree_for_test(
            &sftp,
            fx.app.clone(),
            fx.sid.clone(),
            remote_root,
            root.to_str().unwrap(),
            None,
            Some(cancel),
            None,
            hooks,
        )
        .await
        .expect("最后一项后取消应返回结果");

        assert_eq!(
            res["cancelled"],
            serde_json::json!(true),
            "{tag}: 最后一项后取消必须返回 cancelled: true: {res}"
        );
        assert_eq!(
            res["done"],
            serde_json::json!(1),
            "{tag}: 已提交项不得回滚: {res}"
        );
        assert_eq!(
            std::fs::read(root.join(&expected_rel)).unwrap(),
            payload,
            "{tag}: 已提交文件必须保留完整内容"
        );
    }
}
