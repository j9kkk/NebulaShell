use super::text_fmt::{RawFilter, TextFormatter};
use super::*;
use chrono::TimeZone;
use std::io::Write;

pub(super) fn at(secs: u32) -> DateTime<Local> {
    Local.with_ymd_and_hms(2026, 10, 11, 14, 0, secs).unwrap()
}

/// 驱动格式化器:按 (秒, 文本) 依次喂入,返回产出的行。
fn feed(chunks: &[(u32, &str)], timestamps: bool) -> String {
    let mut f = TextFormatter::new(timestamps, false);
    let mut out = String::new();
    for (t, text) in chunks {
        f.feed(at(*t), text, &mut out);
    }
    f.flush_line(at(59), &mut out, false);
    out
}

// ---- 核心:按行结束时刻打时间戳 ----

#[test]
fn timestamps_are_per_line_at_line_end() {
    let out = feed(&[(1, "ab"), (2, "c\r\nd"), (3, "e\r\n")], true);
    assert_eq!(out, "[14:00:02] abc\n[14:00:03] de\n");
}

#[test]
fn per_char_echo_collapses_into_one_line() {
    // 手敲命令:服务器逐字回显,每个字符一块 —— 必须还是一行
    let owned: Vec<(u32, String)> = "ls -la\r\n"
        .chars()
        .enumerate()
        .map(|(i, c)| (i as u32, c.to_string()))
        .collect();
    let chunks: Vec<(u32, &str)> = owned.iter().map(|(t, s)| (*t, s.as_str())).collect();
    let out = feed(&chunks, true);
    assert_eq!(out.lines().count(), 1);
    assert!(out.ends_with("ls -la\n"));
}

#[test]
fn blank_lines_have_no_timestamp() {
    let out = feed(&[(1, "a\r\n\r\nb\r\n")], true);
    assert_eq!(out, "[14:00:01] a\n\n[14:00:01] b\n");
}

// ---- 单行编辑还原 ----

#[test]
fn backspace_edit_yields_what_user_saw() {
    let out = feed(&[(1, "lss"), (2, "\x08 \x08"), (3, " -la\r\n")], true);
    assert_eq!(out, "[14:00:03] ls -la\n");
}

#[test]
fn carriage_return_progress_bar_keeps_last_frame() {
    let out = feed(&[(1, "10%\r50%\r100%\r\n")], true);
    assert_eq!(out, "[14:00:01] 100%\n");
}

#[test]
fn el_clears_to_end_of_line() {
    let out = feed(&[(1, "ls -la XX"), (2, "\x1b[2D\x1b[K\r\n")], true);
    assert_eq!(out, "[14:00:02] ls -la\n");
}

// ---- 装饰性序列丢弃 ----

/// 内联图片的 base64 绝不能被当正文写进日志文件。超长 OSC 此前会被
/// `pending` 清空后逐字符走 print(),实测一张 200KB 的图会落盘 ~196K 字符。
#[test]
fn long_image_osc_is_replaced_by_placeholder() {
    let payload = "A".repeat(200_000);
    let seq = format!(
        "\x1b]1337;File=inline=1;size=200000;width=10;height=5:{}\x07",
        payload
    );
    let out = feed(&[(1, &format!("{}after\r\n", seq))], false);
    assert!(
        !out.contains("AAAA"),
        "base64 泄漏进日志:{} 字符",
        out.len()
    );
    assert!(out.contains("after"), "终止符之后的正文丢了:{:?}", out);
    assert!(out.contains("[图片"), "缺少占位符:{:?}", out);
    assert!(out.contains("200000B"), "占位符应带字节数:{:?}", out);
}

/// 占位符还原 IIP 头里的文件名(name 是 base64 的 UTF-8)。
#[test]
fn image_placeholder_includes_decoded_name() {
    use base64::Engine;
    let name = base64::engine::general_purpose::STANDARD.encode("compare.png".as_bytes());
    let payload = "A".repeat(100_000);
    let seq = format!(
        "\x1b]1337;File=inline=1;name={};size=1234:{}\x07",
        name, payload
    );
    let out = feed(&[(1, &seq)], false);
    assert!(
        out.contains("[图片 compare.png · 1234B]"),
        "占位符不对:{:?}",
        out
    );
}

/// 跨数据块拼接的图片序列同样不能泄漏,且终止符后能恢复。
#[test]
fn long_image_osc_across_chunks_does_not_leak() {
    let mut f = TextFormatter::new(false, false);
    let mut out = String::new();
    let payload = "A".repeat(100_000);
    f.feed(at(1), "\x1b]1337;File=inline=1;size=100000:", &mut out);
    f.feed(at(2), &payload, &mut out);
    f.feed(at(3), "\x07AFTER\r\n", &mut out);
    assert!(!out.contains("AAAA"), "跨块泄漏:{} 字符", out.len());
    assert!(out.contains("AFTER"), "跨块后正文丢了:{:?}", out);
}

/// 短 OSC 行为不变:仍被完整丢弃,不影响既有语义。
#[test]
fn short_osc_keeps_old_behavior() {
    let out = feed(&[(1, "\x1b]0;title\x07text\r\n")], false);
    assert_eq!(out, "text\n");
}

/// 非 IIP 的超长私有序列也要吞弃,且不伪造图片占位符。
#[test]
fn long_non_image_osc_is_discarded() {
    let payload = "B".repeat(50_000);
    let seq = format!("\x1b]9;{}:note\x07AFTER\r\n", payload);
    let out = feed(&[(1, &seq)], false);
    assert!(!out.contains("BBBB"), "非图片超长序列泄漏:{}", out.len());
    assert!(!out.contains("[图片"), "不应伪造图片占位符:{:?}", out);
    assert!(out.contains("AFTER"), "后果正文丢了:{:?}", out);
}

#[test]
fn decorative_sequences_are_dropped() {
    let out = feed(&[(1, "\x1b[31mred\x1b[0m plain\r\n")], true);
    assert_eq!(out, "[14:00:01] red plain\n");
    let out = feed(&[(1, "\x1b]0;title\x07text\r\n")], true);
    assert_eq!(out, "[14:00:01] text\n");
    let out = feed(&[(1, "\x1b[?2004hprompt\r\n")], true);
    assert_eq!(out, "[14:00:01] prompt\n");
    let out = feed(&[(1, "a\x07b\r\n")], true);
    assert_eq!(out, "[14:00:01] ab\n");
}

#[test]
fn escape_split_across_chunks_is_stitched() {
    let out = feed(&[(1, "\x1b[3"), (2, "1mRED\x1b[0m\r\n")], true);
    assert_eq!(out, "[14:00:02] RED\n");
}

#[test]
fn alt_screen_is_folded_to_markers() {
    let mut f = TextFormatter::new(true, false);
    let mut out = String::new();
    f.feed(at(1), "prompt# \r\n", &mut out);
    f.feed(at(2), "\x1b[?1049h\x1b[2Jgarbage\x1b[1;1Hmore", &mut out);
    f.feed(at(3), "\x1b[?1049lback to shell\r\n", &mut out);
    assert_eq!(
            out,
            "[14:00:01] prompt#\n----- 进入全屏程序，界面内容不记录 -----\n----- 全屏程序已退出 -----\n[14:00:03] back to shell\n"
        );
}

#[test]
fn starting_inside_alt_screen_ignores_until_exit() {
    let mut f = TextFormatter::new(true, true);
    let mut out = String::new();
    f.feed(at(1), "\x1b[?1049lrestored\r\n", &mut out);
    assert_eq!(out, "----- 全屏程序已退出 -----\n[14:00:01] restored\n");
}

#[test]
fn cursor_up_ends_line_without_crash() {
    let out = feed(&[(1, "abc\x1b[Adef\r\n")], true);
    assert_eq!(out, "[14:00:01] abc\n[14:00:01] def\n");
}

#[test]
fn wide_chars_backspace_and_el() {
    // 中文占 2 列:\b\b 退一个字,EL 清到行尾
    let out = feed(&[(1, "中文"), (2, "\x08\x08"), (3, "\x1b[K\r\n")], true);
    assert_eq!(out, "[14:00:03] 中\n");
}

#[test]
fn oversized_line_is_split() {
    let long = "x".repeat(MAX_COLS + 10);
    let out = feed(&[(1, &long)], true);
    assert_eq!(out.lines().count(), 2);
}

#[test]
fn day_rollover_writes_date_marker() {
    let mut f = TextFormatter::new(true, false);
    let mut out = String::new();
    f.feed(
        Local.with_ymd_and_hms(2026, 10, 11, 23, 59, 59).unwrap(),
        "night\r\n",
        &mut out,
    );
    f.feed(
        Local.with_ymd_and_hms(2026, 10, 12, 0, 0, 1).unwrap(),
        "morning\r\n",
        &mut out,
    );
    assert_eq!(
        out,
        "[23:59:59] night\n----- 2026-10-12 -----\n[00:00:01] morning\n"
    );
}

// ---- LogEntry:线程、顺序、标记、停止 ----

fn temp_log_path() -> PathBuf {
    std::env::temp_dir().join(format!("nebula-log-{}.log", uuid::Uuid::new_v4()))
}

#[test]
fn header_preamble_data_and_footer_land_in_order() {
    let path = temp_log_path();
    let entry = LogEntry::new(
        path.clone(),
        std::fs::File::create(&path).unwrap(),
        LogFormat::Text,
        true,
        false,
        false,
        |_| {},
    )
    .unwrap();
    entry.push_header("web-01", "root@10.0.0.1:22", 100, 30);
    entry.set_preamble(vec!["old line".into()]);
    entry.record(at(5), "hello\r\n").unwrap();
    entry.stop("会话已关闭").unwrap();
    let content = std::fs::read_to_string(&path).unwrap();
    assert!(content.starts_with("===== NebulaShell 会话日志 ====="));
    assert!(content.contains("主机：web-01（root@10.0.0.1:22）"));
    assert!(content.contains("----- 以下为开始记录前屏幕上已有的内容（共 1 行）-----"));
    assert!(content.contains("old line\n"));
    assert!(content.contains("----- 以下为实时记录 -----\n"));
    assert!(content.contains("[14:00:05] hello"));
    assert!(content.contains("记录结束") && content.contains("（会话已关闭）"));
    assert!(!entry.active());
    std::fs::remove_file(path).unwrap();
}

#[test]
fn raw_mode_keeps_bytes_and_marks_events() {
    let path = temp_log_path();
    let entry = LogEntry::new(
        path.clone(),
        std::fs::File::create(&path).unwrap(),
        LogFormat::Raw,
        false,
        false,
        false,
        |_| {},
    )
    .unwrap();
    entry.push_header("web-01", "root@10.0.0.1:22", 100, 30);
    entry.record(at(5), "\x1b[31mraw\x1b[0m\r\n").unwrap();
    entry.event_marker("连接已断开：网络中断").unwrap();
    entry.stop("手动停止").unwrap();
    let content = std::fs::read_to_string(&path).unwrap();
    assert!(content.contains("\x1b[31mraw\x1b[0m\r\n"), "原始字节不变");
    assert!(!content.contains("[14:00:05]"), "raw 模式没有时间戳");
    assert!(content.contains("连接已断开：网络中断"));
    assert!(content.contains("记录结束"));
    std::fs::remove_file(path).unwrap();
}

/// raw 模式原样落盘,图片 base64 同样不能进文件(否则一张图几十 MB)。
#[test]
fn raw_mode_replaces_long_image_payload() {
    let path = temp_log_path();
    let entry = LogEntry::new(
        path.clone(),
        std::fs::File::create(&path).unwrap(),
        LogFormat::Raw,
        false,
        false,
        false,
        |_| {},
    )
    .unwrap();
    let payload = "A".repeat(200_000);
    entry
        .record(
            at(5),
            &format!(
                "\x1b]1337;File=inline=1;size=200000:{}\x07AFTER\r\n",
                payload
            ),
        )
        .unwrap();
    entry.stop("手动停止").unwrap();
    let content = std::fs::read_to_string(&path).unwrap();
    assert!(
        !content.contains("AAAA"),
        "raw 模式泄漏 base64:{} 字符",
        content.len()
    );
    assert!(content.contains("[图片"), "缺少占位符");
    assert!(content.contains("AFTER"), "终止符后正文丢了");
    std::fs::remove_file(path).unwrap();
}

/// raw 模式的短序列必须逐字节原样保留,否则回放语义就破了。
#[test]
fn raw_mode_keeps_short_sequences_intact() {
    let mut f = RawFilter::new();
    let mut out = String::new();
    f.feed("\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07plain", &mut out);
    f.flush(&mut out);
    assert_eq!(out, "\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07plain");
}

/// 块尾只到一半的私有序列:收尾时不能丢,也不能卡住后续输出。
#[test]
fn raw_mode_flushes_partial_sequence_at_end() {
    let mut f = RawFilter::new();
    let mut out = String::new();
    f.feed("before\x1b]0;tit", &mut out);
    f.flush(&mut out);
    assert_eq!(out, "before\x1b]0;tit");
}

#[test]
fn no_timestamps_mode_stamps_nothing() {
    let path = temp_log_path();
    let entry = LogEntry::new(
        path.clone(),
        std::fs::File::create(&path).unwrap(),
        LogFormat::Text,
        false,
        false,
        false,
        |_| {},
    )
    .unwrap();
    entry.record(at(5), "hello\r\n").unwrap();
    entry.stop("手动停止").unwrap();
    let content = std::fs::read_to_string(&path).unwrap();
    assert!(content.starts_with("hello\n"), "{}", content);
    assert!(!content.contains("[14:00:05]"));
    std::fs::remove_file(path).unwrap();
}

struct FailingWriter {
    fail_flush: bool,
}

impl Write for FailingWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.fail_flush {
            Ok(data.len())
        } else {
            Err(std::io::Error::other("write failed"))
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        if self.fail_flush {
            Err(std::io::Error::other("flush failed"))
        } else {
            Ok(())
        }
    }
}

fn failing_entry(fail_flush: bool, reported: Arc<Mutex<Vec<String>>>) -> Arc<LogEntry> {
    // 绕过 File 类型手动搭一条最小管道,复刻 Worker 的失败上报语义
    let (sender, receiver) = mpsc::sync_channel::<LogMsg>(16);
    let error = Arc::new(Mutex::new(None));
    let worker_error = error.clone();
    let handle = std::thread::spawn(move || {
        let mut w = FailingWriter { fail_flush };
        for msg in receiver {
            if let LogMsg::Data { text, .. } = msg {
                if let Err(e) = w.write_all(text.as_bytes()) {
                    let m = format!("日志写入失败：{}", e);
                    if fail_once(&worker_error, m.clone()) {
                        reported.lock().unwrap().push(m);
                    }
                }
            }
        }
        if let Err(e) = w.flush() {
            let m = format!("日志保存失败：{}", e);
            if fail_once(&worker_error, m.clone()) {
                reported.lock().unwrap().push(m);
            }
        }
    });
    Arc::new(LogEntry {
        file: PathBuf::new(),
        format: LogFormat::Text,
        sender: Mutex::new(Some(sender)),
        worker: Mutex::new(Some(handle)),
        error,
        bytes: Arc::new(AtomicU64::new(0)),
        ever_connected: AtomicBool::new(false),
        has_content: Arc::new(AtomicBool::new(false)),
        content_enqueued: AtomicBool::new(false),
        pending_owner: AtomicU64::new(0),
        state_seq: AtomicU64::new(0),
        queued: Arc::new(AtomicU64::new(0)),
        dropped: Arc::new(AtomicU64::new(0)),
        drop_notified: AtomicBool::new(false),
    })
}

#[test]
fn write_and_flush_failures_are_reported_once_and_returned_by_stop() {
    for fail_flush in [false, true] {
        let errors = Arc::new(Mutex::new(Vec::new()));
        let entry = failing_entry(fail_flush, errors.clone());
        entry.record(at(1), "output").unwrap();
        let error = entry.stop("手动停止").unwrap_err();
        assert!(error.contains(if fail_flush {
            "flush failed"
        } else {
            "write failed"
        }));
        assert!(!entry.active());
        entry.record(at(2), "later output").unwrap();
        for _ in 0..100 {
            if errors.lock().unwrap().len() == 1 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(errors.lock().unwrap().len(), 1);
        assert_eq!(entry.stop("手动停止").unwrap_err(), error);
    }
}

#[test]
fn mark_connected_reports_reconnection() {
    let path = temp_log_path();
    let entry = LogEntry::new(
        path.clone(),
        std::fs::File::create(&path).unwrap(),
        LogFormat::Text,
        false,
        false,
        false,
        |_| {},
    )
    .unwrap();
    assert!(!entry.mark_connected());
    assert!(entry.mark_connected());
    entry.stop("会话已关闭").unwrap();
    std::fs::remove_file(path).unwrap();
}

#[test]
fn sanitize_label_keeps_readable_names() {
    assert_eq!(sanitize_label("web-01.example.com"), "web-01.example.com");
    assert_eq!(sanitize_label("生产环境 Web 服务器"), "生产环境_Web_服务器");
    assert_eq!(sanitize_label("a///b:"), "a_b");
    assert_eq!(sanitize_label("___"), "session");
    assert_eq!(sanitize_label(""), "session");
    assert_eq!(sanitize_label("root@10.0.0.1:22"), "root_10.0.0.1_22");
    let long = sanitize_label("x".repeat(100).as_str());
    assert_eq!(long.chars().count(), 60);
}

#[test]
fn next_log_file_never_collides() {
    let dir = std::env::temp_dir().join(format!("nebula-logdir-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let first = next_log_file(&dir, "web", "2026-10-11_10-00-00");
    assert_eq!(first.file_name().unwrap(), "web_2026-10-11_10-00-00.log");
    std::fs::File::create(&first).unwrap();
    let second = next_log_file(&dir, "web", "2026-10-11_10-00-00");
    assert_eq!(second.file_name().unwrap(), "web_2026-10-11_10-00-00_2.log");
    std::fs::File::create(&second).unwrap();
    let third = next_log_file(&dir, "web", "2026-10-11_10-00-00");
    assert_eq!(third.file_name().unwrap(), "web_2026-10-11_10-00-00_3.log");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn open_log_file_picks_free_name_with_owner_only_mode() {
    let dir = std::env::temp_dir().join(format!("nebula-logdir-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let (path, handle) = open_log_file(&dir, "web", "2026-10-11_10-00-00").unwrap();
    drop(handle);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let (path2, handle2) = open_log_file(&dir, "web", "2026-10-11_10-00-00").unwrap();
    drop(handle2);
    assert_ne!(path, path2);
    assert!(path2
        .file_name()
        .unwrap()
        .to_string_lossy()
        .ends_with("_2.log"));
    std::fs::remove_dir_all(dir).unwrap();
}
