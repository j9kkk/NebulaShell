use super::files::{clip_long_lines, complete_utf8_len, fmt_time, human_size};
use super::run::{clean_output, finalize, split_pgid, take_complete_utf8, wrap, HeadTail};
use super::*;

#[test]
fn exec_mode_parsing_is_fail_closed() {
    assert_eq!(
        ExecMode::from_request(&json!({ "mode": "full" })),
        ExecMode::Full
    );
    assert_eq!(
        ExecMode::from_request(&json!({ "mode": "auto" })),
        ExecMode::Auto
    );
    assert_eq!(
        ExecMode::from_request(&json!({ "mode": "manual" })),
        ExecMode::Manual
    );
    // 缺省、空串、拼错的档位都不给更大权限。
    assert_eq!(ExecMode::from_request(&json!({})), ExecMode::Manual);
    assert_eq!(
        ExecMode::from_request(&json!({ "mode": "" })),
        ExecMode::Manual
    );
    assert_eq!(
        ExecMode::from_request(&json!({ "mode": "Full" })),
        ExecMode::Manual
    );
    assert_eq!(ExecMode::from_request(&json!(null)), ExecMode::Manual);
    assert_eq!(ExecMode::Full.label(), "full");
}

#[test]
fn needs_confirm_matches_the_three_tiers() {
    let with = |tier, force_confirm| {
        let mut v = Verdict::empty();
        v.tier = tier;
        v.force_confirm = force_confirm;
        v
    };
    let normal = with(Tier::Normal, false);
    let egress = with(Tier::Egress, false);
    let danger = with(Tier::Danger, false);
    // 未知 OS：任何 auto 都要问,只有托管放行。
    let unknown = with(Tier::Normal, true);
    assert!(
        ExecMode::Manual.needs_confirm(&normal),
        "手动档连普通命令都要问"
    );
    assert!(ExecMode::Auto.needs_confirm(&danger));
    assert!(ExecMode::Auto.needs_confirm(&egress));
    assert!(ExecMode::Auto.needs_confirm(&unknown));
    assert!(
        !ExecMode::Auto.needs_confirm(&normal),
        "自动档的普通命令不该问"
    );
    // 完全托管:一条也不再问。
    for v in [&normal, &egress, &danger, &unknown] {
        assert!(!ExecMode::Full.needs_confirm(v), "托管档不能产生确认");
    }
}

#[test]
fn linked_sessions_whitelist_rejects_unlisted_sessions() {
    // 未带白名单(旧路径):不限制。
    assert!(session_allowed(&json!({ "sessionId": "s1" }), "s1"));
    // 带白名单:只放行列表内。
    let p = json!({ "sessionId": "s2", "linkedSessions": ["s1", "s2"] });
    assert!(session_allowed(&p, "s1"));
    assert!(session_allowed(&p, "s2"));
    assert!(!session_allowed(&p, "s3"), "不在白名单的会话必须被拒");
    // 空数组=一台都没链接,一律拒绝。
    assert!(!session_allowed(&json!({ "linkedSessions": [] }), "s1"));
}

#[test]
fn run_scope_whitelist_rejects_out_of_scope_hosts() {
    // 未带 runScope（兼容旧路径）：默认放行。
    assert!(host_key_in_run_scope(
        &json!({ "sessionId": "s1" }),
        "h-web-01"
    ));
    assert!(session_host_in_run_scope(
        &json!({ "sessionId": "s1" }),
        &json!({ "id": "h-web-01", "name": "web-prod-01" })
    ));

    // 带 runScope：仅允许快照内的主机 key / name，范围外主机立即拒绝。
    let p = json!({
        "sessionId": "s1",
        "runScope": ["h-web-01", "h-db-02"]
    });
    assert!(host_key_in_run_scope(&p, "h-web-01"));
    assert!(host_key_in_run_scope(&p, "@H-DB-02"));
    assert!(
        !host_key_in_run_scope(&p, "h-cache-03"),
        "不在 runScope 内的 hostKey 必须被拒"
    );
    assert!(!host_key_in_run_scope(&p, ""), "空 hostKey 必须被拒");

    assert!(session_host_in_run_scope(
        &p,
        &json!({ "id": "h-web-01", "name": "web-prod-01", "host": "10.0.1.11" })
    ));
    assert!(!session_host_in_run_scope(
        &p,
        &json!({ "id": "h-cache-03", "name": "cache-redis-03", "host": "10.0.1.30" })
    ));

    // 空 runScope（0 台可操作 / 纯对话模式）：任何主机都必须被拒。
    let empty_scope = json!({ "runScope": [] });
    assert!(!host_key_in_run_scope(&empty_scope, "h-web-01"));
    assert!(!session_host_in_run_scope(
        &empty_scope,
        &json!({ "id": "h-web-01", "name": "web-prod-01" })
    ));
}

#[test]
fn head_tail_keeps_both_ends() {
    let mut h = HeadTail::new(4, 4);
    h.push(b"abc");
    let (text, truncated, total) = h.finish();
    assert_eq!((text.as_str(), truncated, total), ("abc", false, 3));

    let mut h = HeadTail::new(4, 4);
    h.push(b"0123");
    h.push(b"4567");
    assert_eq!(h.finish(), ("01234567".to_string(), false, 8));

    let mut h = HeadTail::new(4, 4);
    h.push(b"0123456");
    h.push(b"789");
    assert_eq!(
        h.finish(),
        ("0123\n…（中间省略 2 字节）…\n6789".to_string(), true, 10)
    );

    let mut h = HeadTail::new(4, 4);
    h.push(b"head-middle-");
    h.push(b"error: boom");
    let (text, truncated, total) = h.finish();
    assert!(truncated);
    assert_eq!(total, 23);
    assert!(text.starts_with("head"), "{text}");
    assert!(text.ends_with("boom"), "{text}");
    assert!(text.contains("省略 15 字节"), "{text}");
}

#[test]
fn clean_output_strips_ansi_and_progress_frames() {
    assert_eq!(clean_output("\x1b[31mred\x1b[0m ok"), "red ok");
    assert_eq!(clean_output("\x1b]0;title\x07done"), "done");
    assert_eq!(clean_output("10%\r50%\r100%\nnext"), "100%\nnext");
    assert_eq!(clean_output("a\r\nb\r\n"), "a\nb\n");
    assert_eq!(clean_output("tab\there\x08"), "tab\there");
}

#[test]
fn pgid_marker_is_split_from_output() {
    assert_eq!(
        split_pgid(b"__NB_PGID 4242\nhello"),
        Some((Some(4242), b"hello".to_vec()))
    );
    assert_eq!(
        split_pgid(b"motd line\n__NB_PGID 7\nrest"),
        Some((Some(7), b"motd line\nrest".to_vec()))
    );
    assert_eq!(split_pgid(b"__NB_PGID 42"), None, "标记行未完整时继续等");
    assert!(split_pgid(&vec![b'x'; 9000]).is_some_and(|(p, _)| p.is_none()));
}

#[test]
fn utf8_chunks_never_split_characters() {
    let mut buf = "中文".as_bytes().to_vec();
    buf.pop();
    let text = take_complete_utf8(&mut buf);
    assert_eq!(text, "中");
    assert_eq!(buf.len(), 2);
    assert_eq!(complete_utf8_len("ab中".as_bytes()), 5);
    assert_eq!(complete_utf8_len(&"ab中".as_bytes()[..4]), 2);
}

#[test]
fn finalize_masks_secrets_and_sudo_password() {
    let (out, n) = finalize("password=abc\nhunter2 echoed", Some("hunter2"));
    assert_eq!(out, "password=[已脱敏]\n[已脱敏] echoed");
    assert_eq!(n, 2);
}

#[test]
fn wrapper_quotes_every_layer() {
    let w = wrap("/var/log", "echo 'hi' && ls", false);
    assert!(w.starts_with("exec sh -c '"));
    assert!(
        w.ends_with("nb '/var/log' 'echo '\\''hi'\\'' && ls'"),
        "{w}"
    );
    let s = wrap("", "sudo apt-get update", true);
    assert!(s.contains("nb '' "));
    // 密码只能走 stdin 那一行 + sudo 自己的 -S 管道，不能再回到 askpass：
    // sudo 会改写 -p 的提示语，askpass=printenv 拿到的不是变量名，永远拿不到密码。
    assert!(!s.contains("SUDO_ASKPASS"));
    assert!(s.contains("sudo -S"));
    assert!(s.contains("read -r __nb_pw"));
}

#[test]
fn host_info_parsing() {
    let out = "Linux 5.15.0-91-generic x86_64\n__NB_SEP\nPRETTY_NAME=\"Ubuntu 22.04.4 LTS\"\nID=ubuntu\n__NB_SEP\nroot\n0\n/bin/bash\n__NB_SEP\nsystemd\njournald\n";
    let i = hostinfo::parse(out);
    assert!(i.os_known && i.is_root && i.systemd && i.journald);
    assert_eq!(i.os, "Ubuntu 22.04.4 LTS");
    assert_eq!(i.os_id, "ubuntu");
    assert_eq!(i.user, "root");
    assert_eq!(i.shell, "/bin/bash");

    let mac = hostinfo::parse(
        "Darwin 23.1.0 arm64\n__NB_SEP\n__NB_SEP\nalice\n501\n/bin/zsh\n__NB_SEP\n",
    );
    assert!(mac.os_known && !mac.is_root);
    assert_eq!(mac.os, "Darwin");

    let unknown = hostinfo::parse("% Invalid input detected\n");
    assert!(!unknown.os_known);
    assert!(hostinfo::summary(&unknown).contains("都需要用户确认"));

    let win = hostinfo::parse(
        "__NB_WIN_HOSTINFO__\r\nWindows_NT 10.0.20348 AMD64\r\nMicrosoft Windows Server 2022 Datacenter\r\nAdministrator\r\nadmin\r\nPowerShell\r\n",
    );
    assert!(win.os_known && win.is_root && !win.systemd && !win.journald);
    assert_eq!(win.os_family, "windows");
    assert_eq!(win.os_id, "windows");
    assert_eq!(win.os, "Microsoft Windows Server 2022 Datacenter");
    assert_eq!(win.user, "Administrator");
    assert!(hostinfo::summary(&win).contains("Windows OpenSSH"));
}

#[test]
fn windows_wrapper_and_readonly_commands_encode_cleanly() {
    use base64::Engine as _;
    let wrapped = super::run::wrap_windows("/C:/Users/Administrator", "Get-Process");
    assert!(wrapped.starts_with("powershell -NoLogo -NoProfile -NonInteractive -EncodedCommand "));
    let b64 = wrapped.rsplit(' ').next().unwrap();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .unwrap();
    let u16s: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let decoded = String::from_utf16(&u16s).unwrap();
    assert!(decoded.contains("__NB_PGID $PID"));
    assert!(decoded.contains(r"Set-Location -LiteralPath 'C:\Users\Administrator'"));
    assert!(decoded.ends_with("Get-Process"));

    assert_eq!(
        tail_cmd_windows("/C:/logs/app.log", 100),
        r"Get-Content -LiteralPath 'C:\logs\app.log' -Tail 100 -ErrorAction Stop"
    );
    let s = search_cmd_windows(
        "/C:/logs/app.log",
        &json!({ "pattern": "ERROR", "ignoreCase": true }),
    );
    assert!(
        s.contains(r"Select-String -LiteralPath 'C:\logs\app.log' -Pattern 'ERROR' -SimpleMatch")
    );
}

#[test]
fn read_only_commands_quote_user_input() {
    assert_eq!(
        tail_cmd("/var/log/a b.log", 50, false),
        "tail -n 50 -- '/var/log/a b.log'"
    );
    assert_eq!(
        tail_cmd("/x.gz", 10, true),
        "gzip -dc -- '/x.gz' | tail -n 10"
    );
    let args = json!({ "pattern": "it's; rm -rf /", "context": 9, "ignoreCase": true });
    assert_eq!(
        search_cmd("/var/log/syslog", &args, false),
        "grep -n -F -i -C 5 -m 200 -e 'it'\\''s; rm -rf /' -- '/var/log/syslog'"
    );
    assert_eq!(
        journal_cmd(&json!({ "unit": "nginx", "since": "10 min ago", "lines": 9999 })),
        "journalctl --no-pager -o short-iso -u 'nginx' --since '10 min ago' -n 500"
    );
    assert_eq!(
        journal_cmd(&json!({ "grep": "OOM" })),
        "journalctl --no-pager -o short-iso -n 20000 | grep -F -i -e 'OOM' | tail -n 200"
    );
}

#[test]
fn sudo_detection_is_lexical() {
    assert!(mentions_sudo("sudo apt-get update"));
    assert!(mentions_sudo("cd /x && sudo -E make install"));
    assert!(mentions_sudo("echo hi | /usr/bin/sudo tee /x"));
    assert!(!mentions_sudo("pseudo-random"));
    assert!(!mentions_sudo("grep sudoers /etc/group"));
}

#[test]
fn small_formatters() {
    assert_eq!(human_size(512), "512 B");
    assert_eq!(human_size(1536), "1.5 KB");
    assert_eq!(fmt_time(0), "1970-01-01 00:00");
    assert_eq!(fmt_time(1_760_400_000), "2025-10-14 00:00");
    assert_eq!(
        clip_long_lines("ab\ncdef", 3),
        "ab\ncde…（此行过长，已截断）"
    );
}

#[test]
fn edit_file_stage_comes_from_request_top_level_only() {
    // 正确形态：stage 在 payload 顶层（与 expectedOldSha / confirmed 对齐）。
    let preview = json!({
        "tool": "edit_file",
        "stage": "preview",
        "args": { "path": "/etc/nginx/nginx.conf", "search": "a", "replace": "b" }
    });
    assert_eq!(edit_stage(&preview).unwrap(), "preview");
    let apply = json!({
        "tool": "edit_file",
        "stage": "apply",
        "args": { "path": "/etc/nginx/nginx.conf", "search": "a", "replace": "b" },
        "expectedOldSha": "aa",
        "expectedNewSha": "bb"
    });
    assert_eq!(edit_stage(&apply).unwrap(), "apply", "顶层 apply 必须生效");
    // 缺省 / 空串按 preview 处理（首次调用不带 stage）。
    assert_eq!(edit_stage(&json!({ "args": {} })).unwrap(), "preview");
    assert_eq!(
        edit_stage(&json!({ "stage": "", "args": {} })).unwrap(),
        "preview"
    );
    // 旧 Bug 形态：stage 塞在 args 里 → 明确报协议错误，不再静默落回 preview。
    let wrong = json!({
        "tool": "edit_file",
        "args": { "path": "/etc/nginx/nginx.conf", "stage": "apply" }
    });
    let e = edit_stage(&wrong).unwrap_err();
    assert_eq!(e["code"], "protocol");
    assert!(e["message"].as_str().unwrap().contains("顶层"));
    // 未知 stage 也拒绝，不猜。
    let bad = json!({ "stage": "applyy", "args": {} });
    assert_eq!(edit_stage(&bad).unwrap_err()["code"], "invalid");
}

#[test]
fn path_denied_message_matches_the_tool_action() {
    let denied = || PathError::Denied("/root/.ssh/id_rsa".to_string());
    let read = path_error(denied(), "读取");
    assert!(read["message"].as_str().unwrap().contains("不允许读取"));
    let edit = path_error(denied(), "修改");
    assert_eq!(edit["code"], "path_denied");
    assert!(
        edit["message"].as_str().unwrap().contains("不允许修改"),
        "{edit}"
    );
    assert!(!edit["message"].as_str().unwrap().contains("不允许读取"));
}
