use super::tests::at;
use super::*;
use chrono::TimeZone;

// ---- Asciicast v2 (.cast) ----

fn temp_cast_path() -> PathBuf {
    std::env::temp_dir().join(format!("nebula-cast-{}.cast", uuid::Uuid::new_v4()))
}

#[test]
fn cast_files_use_cast_extension() {
    let dir = std::env::temp_dir().join(format!("nebula-castdir-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let p = next_log_file_ext(&dir, "web", "2026-10-11_10-00-00", "cast");
    assert_eq!(p.file_name().unwrap(), "web_2026-10-11_10-00-00.cast");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn cast_mode_writes_v2_header_and_jsonl_events() {
    let path = temp_cast_path();
    let entry = LogEntry::new(
        path.clone(),
        std::fs::File::create(&path).unwrap(),
        LogFormat::Cast,
        false,
        false,
        false,
        |_| {},
    )
    .unwrap();
    entry.push_header("web-01", "root@10.0.0.1:22", 120, 40);
    entry.set_preamble(vec!["old line".into()]);
    entry.record(at(1), "hello\r\n").unwrap();
    entry.record_resize(132, 43);
    entry.record(at(3), "world\r\n").unwrap();
    entry.stop("会话已关闭").unwrap();

    let content = std::fs::read_to_string(&path).unwrap();
    let mut lines = content.lines();
    let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    assert_eq!(header["version"], 2);
    assert_eq!(header["width"], 120);
    assert_eq!(header["height"], 40);
    assert_eq!(header["title"], "web-01");
    assert!(header["timestamp"].as_i64().unwrap() > 0);

    let mut prev = -1.0f64;
    let (mut o, mut r) = (0, 0);
    for line in lines {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        let arr = v.as_array().unwrap();
        let secs = arr[0].as_f64().unwrap();
        assert!(secs >= prev, "时间戳必须单调不减");
        prev = secs;
        match arr[1].as_str().unwrap() {
            "o" => {
                o += 1;
                assert!(arr[2].is_string());
            }
            "r" => {
                r += 1;
                assert_eq!(arr[2].as_str().unwrap(), "132x43");
            }
            other => panic!("未知事件类型 {}", other),
        }
    }
    assert!(o >= 2, "至少两条 o 事件(含 preamble)");
    assert_eq!(r, 1, "仅一次 resize");
    std::fs::remove_file(path).unwrap();
}

#[test]
fn cast_writer_emits_monotonic_elapsed_and_dedups_resize() {
    let mut w = CastWriter::new();
    let mut out = String::new();
    let t0 = Local.with_ymd_and_hms(2026, 10, 11, 14, 0, 0).unwrap();
    w.write_header("web-01", 80, 24, t0, &mut out);
    w.output(t0 + std::time::Duration::from_secs(1), "a", &mut out);
    w.resize(t0 + std::time::Duration::from_secs(2), 100, 30, &mut out);
    w.resize(t0 + std::time::Duration::from_secs(3), 100, 30, &mut out); // 同尺寸忽略
    w.output(t0 + std::time::Duration::from_secs(4), "b", &mut out);

    let mut lines = out.lines();
    let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    assert_eq!(header["version"], 2);
    let mut stamps: Vec<f64> = Vec::new();
    let mut r = 0;
    for line in lines {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        let arr = v.as_array().unwrap();
        stamps.push(arr[0].as_f64().unwrap());
        if arr[1].as_str() == Some("r") {
            r += 1;
        }
    }
    assert_eq!(r, 1, "重复尺寸不应重复写 r");
    assert_eq!(stamps.len(), 3);
    for pair in stamps.windows(2) {
        assert!(pair[1] > pair[0], "elapsed 必须严格递增");
    }
    assert!((stamps[0] - 1.0).abs() < 1e-6);
    assert!((stamps[1] - 2.0).abs() < 1e-6);
    assert!((stamps[2] - 4.0).abs() < 1e-6);
}

#[test]
fn read_cast_parses_header_events_and_duration() {
    let path = temp_cast_path();
    let body = concat!(
        "{\"version\":2,\"width\":90,\"height\":30,\"timestamp\":1700000000,\"title\":\"box\"}\n",
        "[0.5, \"o\", \"hi\"]\n",
        "# 注释行应被跳过\n",
        "[1.25, \"r\", \"100x40\"]\n",
        "[3.5, \"o\", \"bye\"]\n",
    );
    std::fs::write(&path, body).unwrap();
    let parsed = read_cast(&path).unwrap();
    assert_eq!(parsed["header"]["version"], 2);
    assert_eq!(parsed["header"]["title"], "box");
    assert_eq!(parsed["events"].as_array().unwrap().len(), 3);
    assert!((parsed["durationSec"].as_f64().unwrap() - 3.5).abs() < 1e-6);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn read_cast_rejects_wrong_version_and_oversize() {
    let path = temp_cast_path();
    std::fs::write(&path, "{\"version\":1,\"width\":80,\"height\":24}\n").unwrap();
    let err = read_cast(&path).unwrap_err();
    assert!(err.contains("version"), "错误信息应指出 version: {}", err);
    std::fs::remove_file(&path).unwrap();

    let big = temp_cast_path();
    let f = std::fs::File::create(&big).unwrap();
    f.set_len(MAX_CAST_BYTES + 1).unwrap();
    drop(f);
    let err = read_cast(&big).unwrap_err();
    assert!(err.contains("过大"), "错误信息应指出过大: {}", err);
    std::fs::remove_file(big).unwrap();
}

#[test]
fn scan_cast_dir_lists_only_cast_sorted_with_meta() {
    let dir = std::env::temp_dir().join(format!("nebula-castscan-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
            dir.join("a.cast"),
            "{\"version\":2,\"width\":80,\"height\":24,\"timestamp\":1,\"title\":\"web\"}\n[1.5,\"o\",\"x\"]\n",
        )
        .unwrap();
    std::fs::write(
            dir.join("c.cast"),
            "{\"version\":2,\"width\":80,\"height\":24,\"timestamp\":2,\"title\":\"db\"}\n[3.25,\"o\",\"y\"]\n",
        )
        .unwrap();
    std::fs::write(dir.join("b.log"), "not a cast").unwrap();
    let list = scan_cast_dir(&dir);
    assert_eq!(list.len(), 2, "只应列出 .cast");
    let names: Vec<&str> = list.iter().map(|c| c.name.as_str()).collect();
    assert!(names.contains(&"a.cast") && names.contains(&"c.cast"));
    let a = list.iter().find(|c| c.name == "a.cast").unwrap();
    assert_eq!(a.title, "web");
    assert!((a.duration_sec - 1.5).abs() < 1e-6);
    assert!(a.size > 0 && a.mtime > 0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn peek_cast_tail_boundary_split_multibyte_utf8_keeps_duration() {
    // 回归:尾部 8 KiB 边界恰好切断多字节 UTF-8 字符(如中文输出)时,
    // 旧实现 read_to_string 返回 InvalidData → 时长静默归零(列表显 0:00)。
    // 新实现按字节读 + from_utf8_lossy + 丢弃残缺首行,应仍解析出最后一条事件的秒数。
    let dir = std::env::temp_dir().join(format!("nebula-castutf8-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();

    let header = "{\"version\":2,\"width\":80,\"height\":24,\"timestamp\":1,\"title\":\"中文\"}\n";
    let final_line = "[7.500000, \"o\", \"END\"]\n";
    // 构造:让 "中" 的 3 字节恰好横跨 8 KiB 尾部边界(边界落在其第 2 个字节)。
    // 推导见下:total 尾长固定 8192,使 size - 8192 == 字符起始 + 1。
    let tail_fixed = 3usize; // 大事件行尾 `"]\n`? 实为 `"` `]` `\n` 共 3 字节
    let m = 8192usize + 1 - 3 - tail_fixed - final_line.len();
    let data = format!("{}{}{}", "a".repeat(10), "中", "a".repeat(m));
    let body = format!("{}[0.000000, \"o\", \"{}\"]\n{}", header, data, final_line);
    let path = dir.join("cn.cast");
    std::fs::write(&path, body.as_bytes()).unwrap();

    // 断言构造确实把边界切在多字节字符中间(否则本回归测不到目标路径)。
    let bytes = std::fs::read(&path).unwrap();
    let size = bytes.len();
    let boundary = size - 8192;
    assert!(
        boundary > 0 && (bytes[boundary] & 0xC0) == 0x80,
        "构造应让 8KiB 边界落在多字节字符的续字节上(实际 byte=0x{:02X})",
        bytes[boundary]
    );

    let list = scan_cast_dir(&dir);
    let item = list
        .iter()
        .find(|c| c.name == "cn.cast")
        .expect("应扫描到该录像");
    assert!(
        (item.duration_sec - 7.5).abs() < 1e-6,
        "边界切断多字节字符时时长仍应为 7.5,实际 {}",
        item.duration_sec
    );
    std::fs::remove_dir_all(dir).unwrap();
}

// ---- 录像重命名 / 删除(#5)----

fn cast_dir() -> PathBuf {
    std::env::temp_dir().join(format!("nebula-castops-{}", uuid::Uuid::new_v4()))
}

fn write_cast(dir: &Path, name: &str) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, b"{\"version\": 2}\n[0.0, \"o\", \"hi\"]\n").unwrap();
    path
}

#[test]
fn sanitize_cast_name_strips_paths_and_illegal_chars() {
    assert_eq!(sanitize_cast_name("demo"), "demo.cast");
    assert_eq!(sanitize_cast_name("demo.cast"), "demo.cast");
    assert_eq!(sanitize_cast_name("  demo  "), "demo.cast");
    // 目录成分只认最后一段:绝不能把 ../ 带进新文件名
    assert_eq!(sanitize_cast_name("../../etc/passwd"), "passwd.cast");
    assert_eq!(sanitize_cast_name("/var/log/web-1.cast"), "web-1.cast");
    assert_eq!(sanitize_cast_name("a:b*c?d"), "a-b-c-d.cast");
    assert_eq!(sanitize_cast_name("a    b"), "a b.cast");
    // 非法字符换成的 `-` 不在首尾留残渣,也不进扩展名
    assert_eq!(sanitize_cast_name("回放 *"), "回放.cast");
    assert_eq!(sanitize_cast_name("<机密>"), "机密.cast");
    assert_eq!(sanitize_cast_name("a*"), "a.cast");
    // 清洗后为空 / 只剩点 → 空串(调用方据此拒绝)
    assert_eq!(sanitize_cast_name(""), "");
    assert_eq!(sanitize_cast_name("   "), "");
    assert_eq!(sanitize_cast_name(".cast"), "");
    assert_eq!(sanitize_cast_name(".."), "");
}

#[test]
fn cast_in_log_dir_blocks_traversal_and_non_cast() {
    let dir = cast_dir();
    let path = write_cast(&dir, "ok.cast");
    assert!(cast_in_log_dir(&dir, &path.to_string_lossy()).is_ok());

    // 目录外文件:即使扩展名是 .cast 也拒绝
    let outside = write_cast(&std::env::temp_dir(), "outside.cast");
    let err = cast_in_log_dir(&dir, &outside.to_string_lossy()).unwrap_err();
    assert!(err.contains("录像目录内"), "应拦目录外文件:{err}");

    // `..` 穿越:指向目录外
    let sneaky = dir.join("..").join("outside.cast");
    assert!(cast_in_log_dir(&dir, &sneaky.to_string_lossy()).is_err());

    // 非 .cast 扩展名
    let txt = write_cast(&dir, "note.txt");
    assert!(cast_in_log_dir(&dir, &txt.to_string_lossy())
        .unwrap_err()
        .contains(".cast"));

    // 不存在的文件
    let missing = dir.join("nope.cast");
    assert!(cast_in_log_dir(&dir, &missing.to_string_lossy()).is_err());

    std::fs::remove_file(&outside).unwrap();
    std::fs::remove_file(&txt).unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn rename_cast_cleans_name_and_refuses_overwrite() {
    let dir = cast_dir();
    let path = write_cast(&dir, "old.cast");
    let (to, name) = rename_cast(&dir, &path.to_string_lossy(), "  新名字  ").unwrap();
    assert_eq!(name, "新名字.cast");
    assert!(to.exists(), "改名后新文件必须存在");
    assert!(!path.exists(), "旧文件名必须消失");

    // 同名冲突:绝不静默覆盖已有录像
    let other = write_cast(&dir, "keeper.cast");
    let err = rename_cast(&dir, &to.to_string_lossy(), "keeper").unwrap_err();
    assert!(err.contains("同名录像已存在"), "应拒绝覆盖:{err}");
    assert!(other.exists(), "被占用的目标文件必须原样保留");

    // 改成自己:拒绝(避免误判成功)
    assert!(rename_cast(&dir, &other.to_string_lossy(), "keeper.cast").is_err());

    // 清洗后为空:拒绝
    assert!(rename_cast(&dir, &other.to_string_lossy(), "   ").is_err());

    std::fs::remove_file(&to).unwrap();
    std::fs::remove_file(&other).unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn delete_cast_only_touches_files_inside_the_dir() {
    let dir = cast_dir();
    let path = write_cast(&dir, "gone.cast");
    delete_cast(&dir, &path.to_string_lossy()).unwrap();
    assert!(!path.exists(), "删除后文件必须消失");

    // 目录外文件即使扩展名正确也不能删
    let outside = write_cast(&std::env::temp_dir(), "keep-me.cast");
    assert!(delete_cast(&dir, &outside.to_string_lossy()).is_err());
    assert!(outside.exists(), "目录外文件必须原样保留");

    // 不存在 / 非 .cast 同样拒绝
    assert!(delete_cast(&dir, &dir.join("nope.cast").to_string_lossy()).is_err());

    std::fs::remove_file(&outside).unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}
