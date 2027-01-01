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
fn linked_sessions_whitelist_is_fail_closed_and_rejects_invalid_types() {
    // 缺失 / null / 非数组 / 含非字符串元素 / 空 sessionId 一律拒绝（fail-closed）
    assert!(
        !session_allowed(&json!({ "sessionId": "s1" }), "s1"),
        "缺失 linkedSessions 必须拒绝"
    );
    assert!(!session_allowed(&json!({ "linkedSessions": null }), "s1"));
    assert!(!session_allowed(&json!({ "linkedSessions": "s1" }), "s1"));
    assert!(!session_allowed(&json!({ "linkedSessions": {} }), "s1"));
    assert!(!session_allowed(&json!({ "linkedSessions": 123 }), "s1"));
    assert!(!session_allowed(&json!({ "linkedSessions": true }), "s1"));
    assert!(
        !session_allowed(&json!({ "linkedSessions": ["s1", 42] }), "s1"),
        "含非字符串元素必须整条拒绝"
    );
    assert!(
        !session_allowed(&json!({ "linkedSessions": ["s1", null] }), "s1"),
        "含 null 元素必须整条拒绝"
    );
    assert!(!session_allowed(&json!({ "linkedSessions": ["s1"] }), ""));

    // 带合法白名单:只放行列表内。
    let p = json!({ "sessionId": "s2", "linkedSessions": ["s1", "s2"] });
    assert!(session_allowed(&p, "s1"));
    assert!(session_allowed(&p, "s2"));
    assert!(!session_allowed(&p, "s3"), "不在白名单的会话必须被拒");
    // 空数组=一台都没链接,一律拒绝。
    assert!(!session_allowed(&json!({ "linkedSessions": [] }), "s1"));
}

#[test]
fn run_scope_whitelist_is_fail_closed_and_rejects_missing_or_invalid_types() {
    let web_host = json!({ "id": "h-web-01", "name": "web-prod-01", "host": "10.0.1.11" });

    // 缺失 / null / 非数组 / 含非字符串或空元素：一律拒绝（fail-closed）
    for bad in [
        json!({ "sessionId": "s1" }),
        json!({ "runScope": null }),
        json!({ "runScope": "h-web-01" }),
        json!({ "runScope": { "id": "h-web-01" } }),
        json!({ "runScope": 1 }),
        json!({ "runScope": true }),
        json!({ "runScope": ["h-web-01", 123] }),
        json!({ "runScope": ["h-web-01", null] }),
        json!({ "runScope": ["h-web-01", ""] }),
        json!({ "runScope": ["h-web-01", " @ "] }),
    ] {
        assert!(
            !host_key_in_run_scope(&bad, "h-web-01"),
            "非法或缺失 runScope 必须拒绝 hostKey: {bad}"
        );
        assert!(
            !session_host_in_run_scope(&bad, &web_host),
            "非法或缺失 runScope 必须拒绝 session.host: {bad}"
        );
    }

    // 带合法 runScope：仅允许快照内的主机 key / name，范围外主机立即拒绝。
    let p = json!({
        "sessionId": "s1",
        "runScope": ["h-web-01", "h-db-02"]
    });
    assert!(host_key_in_run_scope(&p, "h-web-01"));
    assert!(host_key_in_run_scope(&p, "@h-db-02"));
    assert!(
        !host_key_in_run_scope(&p, "H-DB-02"),
        "仅大小写不同的规范 ID 在 IPC 边界必须被拒绝，防止串机"
    );
    assert!(
        !host_key_in_run_scope(&p, "h-cache-03"),
        "不在 runScope 内的 hostKey 必须被拒"
    );
    assert!(!host_key_in_run_scope(&p, ""), "空 hostKey 必须被拒");

    assert!(session_host_in_run_scope(&p, &web_host));
    assert!(!session_host_in_run_scope(
        &p,
        &json!({ "id": "h-cache-03", "name": "cache-redis-03", "host": "10.0.1.30" })
    ));

    // 空 runScope（0 台可操作 / 纯对话模式）：任何主机都必须被拒。
    let empty_scope = json!({ "runScope": [] });
    assert!(!host_key_in_run_scope(&empty_scope, "h-web-01"));
    assert!(!session_host_in_run_scope(&empty_scope, &web_host));
}

#[test]
fn validate_tool_scope_enforces_complete_valid_scope_and_linked_sessions() {
    // 合法完整请求
    let valid = json!({
        "sessionId": "s1",
        "hostKey": "h-web-01",
        "runScope": ["h-web-01", "h-db-02"],
        "linkedSessions": ["s1", "s2"],
    });
    assert_eq!(
        validate_tool_scope(&valid).unwrap(),
        ("s1".to_string(), "h-web-01".to_string())
    );

    // 缺失/非法 runScope
    for p in [
        json!({ "sessionId": "s1", "hostKey": "h-web-01", "linkedSessions": ["s1"] }),
        json!({ "sessionId": "s1", "hostKey": "h-web-01", "runScope": "h-web-01", "linkedSessions": ["s1"] }),
        json!({ "sessionId": "s1", "hostKey": "h-web-01", "runScope": ["h-web-01", 7], "linkedSessions": ["s1"] }),
        json!({ "sessionId": "s1", "hostKey": "h-web-01", "runScope": [], "linkedSessions": ["s1"] }),
    ] {
        let e = validate_tool_scope(&p).unwrap_err();
        assert_eq!(e["status"], json!("error"));
        assert_eq!(
            e["code"],
            json!("out_of_scope"),
            "应返回 out_of_scope: {p} -> {e}"
        );
    }

    // 缺失/非法/越界 hostKey
    for p in [
        json!({ "sessionId": "s1", "runScope": ["h-web-01"], "linkedSessions": ["s1"] }),
        json!({ "sessionId": "s1", "hostKey": 123, "runScope": ["h-web-01"], "linkedSessions": ["s1"] }),
        json!({ "sessionId": "s1", "hostKey": "  ", "runScope": ["h-web-01"], "linkedSessions": ["s1"] }),
        json!({ "sessionId": "s1", "hostKey": "h-other", "runScope": ["h-web-01"], "linkedSessions": ["s1"] }),
    ] {
        let e = validate_tool_scope(&p).unwrap_err();
        assert_eq!(
            e["code"],
            json!("out_of_scope"),
            "应返回 out_of_scope: {p} -> {e}"
        );
    }

    // 缺失/非法/越界 linkedSessions 或 sessionId
    for p in [
        json!({ "sessionId": "s1", "hostKey": "h-web-01", "runScope": ["h-web-01"] }),
        json!({ "sessionId": "s1", "hostKey": "h-web-01", "runScope": ["h-web-01"], "linkedSessions": "s1" }),
        json!({ "sessionId": "s1", "hostKey": "h-web-01", "runScope": ["h-web-01"], "linkedSessions": ["s1", false] }),
        json!({ "sessionId": "s2", "hostKey": "h-web-01", "runScope": ["h-web-01"], "linkedSessions": ["s1"] }),
        json!({ "sessionId": "", "hostKey": "h-web-01", "runScope": ["h-web-01"], "linkedSessions": [""] }),
    ] {
        let e = validate_tool_scope(&p).unwrap_err();
        assert_eq!(
            e["code"],
            json!("host_not_linked"),
            "应返回 host_not_linked: {p} -> {e}"
        );
    }
}

#[tokio::test]
async fn rollback_edit_rejects_missing_or_invalid_scope_fail_closed() {
    let dir = std::env::temp_dir().join(format!("nb-ai-rb-scope-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());

    let missing = rollback_edit(&state, &json!({ "sessionId": "s1", "path": "/etc/hosts" })).await;
    assert_eq!(missing["status"], json!("error"));
    assert_eq!(missing["code"], json!("out_of_scope"));

    let bad_type = rollback_edit(
        &state,
        &json!({
            "sessionId": "s1",
            "hostKey": "h1",
            "runScope": ["h1"],
            "linkedSessions": "s1",
            "path": "/etc/hosts",
        }),
    )
    .await;
    assert_eq!(bad_type["status"], json!("error"));
    assert_eq!(bad_type["code"], json!("host_not_linked"));

    let _ = std::fs::remove_dir_all(&dir);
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

#[tokio::test]
async fn dead_transport_returns_session_gone_before_alive_flips() {
    let (port, mock) = crate::ssh::tests_probe::fixtures::start_mock_sshd().await;
    let dir = std::env::temp_dir().join(format!("nb-ai-gone-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();
    let sid = "ailink-ai-gone";
    state
        .ssh
        .connect(
            app,
            crate::ssh::tests_probe::fixtures::host_json(port, "h1"),
            sid.into(),
        )
        .await
        .expect("建连失败");
    let session = state.ssh.sessions.lock().await.get(sid).cloned().unwrap();
    let epoch = session.epoch;
    assert!(session.is_transport_alive());
    assert!(state.ssh.is_session_epoch_alive(sid, epoch).await);

    // 断连前:非 systemd 存活主机上 read_journal 仍报 unsupported,预检放行。
    let non_systemd = hostinfo::HostInfo {
        os_known: true,
        journald: false,
        ..hostinfo::HostInfo::default()
    };
    let alive_journal = cmd_builders::ensure_journal_ready(&state, sid, epoch, &non_systemd)
        .await
        .unwrap_err();
    assert_eq!(alive_journal["code"], "unsupported");
    assert!(exec_handler::ensure_preflight_alive(&state, sid, epoch)
        .await
        .is_ok());

    // 模拟轮询窗口内 transport 刚死但 alive 尚未被后台回收改写:
    // kill_transport 同步关掉底层 TCP,再触发 err_or_gone / path_error_or_gone。
    mock.wait_opens(1, 3000).await;
    mock.kick().await;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while session.is_transport_alive() {
        assert!(std::time::Instant::now() < deadline, "传输应被感知为断开");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    let r1 = err_or_gone(&state, sid, epoch, "原始错误").await;
    assert_eq!(
        r1["code"], "session_gone",
        "断连后必须归类为 session_gone: {r1}"
    );

    let r2 = path_error_or_gone(
        &state,
        sid,
        epoch,
        PathError::Failed("io err".into()),
        "读取",
    )
    .await;
    assert_eq!(
        r2["code"], "session_gone",
        "PathError::Failed 断连后应归类为 session_gone: {r2}"
    );

    // 断连后 hostinfo::get 返回默认未知系统:read_journal 与 exec 预检均必须返回 session_gone,
    // 不能误报 unsupported("没有 journalctl") 或弹出伪造的 needs-confirm。
    let dead_info = hostinfo::get(&state, sid, epoch, true).await;
    assert!(!dead_info.os_known);
    let dead_journal = cmd_builders::ensure_journal_ready(&state, sid, epoch, &dead_info)
        .await
        .unwrap_err();
    assert_eq!(
        dead_journal["code"], "session_gone",
        "断连后 read_journal 不得误报 unsupported: {dead_journal}"
    );
    let dead_exec = exec_handler::ensure_preflight_alive(&state, sid, epoch)
        .await
        .unwrap_err();
    assert_eq!(
        dead_exec["code"], "session_gone",
        "断连后 exec 预检不得弹出 needs-confirm: {dead_exec}"
    );

    // 敏感路径/文件不存在的语义在断连判断之外仍保持原有分类。
    let denied = path_error_or_gone(
        &state,
        sid,
        epoch,
        PathError::Denied("/root/.ssh/id_rsa".into()),
        "读取",
    )
    .await;
    assert_eq!(denied["code"], "path_denied");

    // 断连后 hostinfo::cwd 不得缓存空路径。
    let _ = hostinfo::cwd(&state, sid, epoch).await;
    hostinfo::clear_session_cache(sid);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Sol P1 回归：多主机回合中 `hostKey` 与 `sessionId` 指向不同主机时，
/// 即使两者分别都在 `runScope` 与 `linkedSessions` 内，也必须立即拒绝；
/// 且校验通过后若同 `sid` 发生连接换代，绑定 `epoch` 的 exec/SFTP 入口全部拒绝执行。
#[tokio::test]
async fn validate_tool_session_binds_host_key_and_epoch_across_multi_host_and_reconnect() {
    let (port, _mock) = crate::ssh::tests_probe::fixtures::start_mock_sshd().await;
    let dir = std::env::temp_dir().join(format!("nb-ai-bind-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();

    let sid1 = "ailink-bind-h1";
    let sid2 = "ailink-bind-h2";
    state
        .ssh
        .connect(
            app.clone(),
            crate::ssh::tests_probe::fixtures::host_json(port, "h1"),
            sid1.into(),
        )
        .await
        .expect("h1 建连失败");
    state
        .ssh
        .connect(
            app,
            crate::ssh::tests_probe::fixtures::host_json(port, "h2"),
            sid2.into(),
        )
        .await
        .expect("h2 建连失败");

    // 1. 多主机回合中 hostKey="h1" 但 sessionId 指向 h2 → 必须拒绝
    let mismatched = json!({
        "sessionId": sid2,
        "hostKey": "h1",
        "runScope": ["h1", "h2"],
        "linkedSessions": [sid1, sid2],
        "path": "/etc/hosts",
        "writtenSha": "abc",
    });
    let err_v = validate_tool_session(&state, &mismatched)
        .await
        .err()
        .expect("hostKey 与 session.host 不一致必须拒绝");
    assert_eq!(err_v["code"], json!("out_of_scope"));
    let rb_err = rollback_edit(&state, &mismatched).await;
    assert_eq!(rb_err["code"], json!("out_of_scope"));

    // 2. 匹配的 hostKey="h1" + sid1 → 校验通过并返回准确 epoch
    let matched = json!({
        "sessionId": sid1,
        "hostKey": "h1",
        "runScope": ["h1", "h2"],
        "linkedSessions": [sid1, sid2],
    });
    let ok_v = validate_tool_session(&state, &matched)
        .await
        .expect("匹配的 hostKey 与 sessionId 应通过");
    let orig_epoch = ok_v.epoch;
    assert_eq!(ok_v.sid, sid1);

    // 2b. 先为当前活跃代次预热 cwd 缓存，验证活跃期命中返回缓存目录
    hostinfo::seed_cwd_cache_for_test(sid1, orig_epoch, "/srv/old-host");
    assert_eq!(
        hostinfo::cwd(&state, sid1, orig_epoch).await,
        "/srv/old-host",
        "活跃代次温缓存命中应返回原目录"
    );

    // 3. 校验后同 sid 换代（epoch 变化）→ 所有绑定 epoch 的执行与 SFTP 入口必须拒绝
    state
        .ssh
        .replace_session_epoch_for_test(sid1, orig_epoch + 10)
        .await
        .expect("换代应成功");
    assert!(
        state
            .ssh
            .exec_open_for_epoch(sid1, orig_epoch, "echo hi", None)
            .await
            .is_err(),
        "换代后旧 epoch 的 exec_open_for_epoch 必须拒绝"
    );
    assert!(
        state
            .ssh
            .exec_timeout_for_epoch(
                sid1,
                orig_epoch,
                "echo hi",
                std::time::Duration::from_secs(2)
            )
            .await
            .is_err(),
        "换代后旧 epoch 的 exec_timeout_for_epoch 必须拒绝"
    );
    assert!(
        state
            .ssh
            .open_sftp_for_epoch(sid1, orig_epoch)
            .await
            .is_err(),
        "换代后旧 epoch 的 open_sftp_for_epoch 必须拒绝"
    );
    assert!(
        run::quick(
            &state,
            sid1,
            orig_epoch,
            "echo hi",
            None,
            std::time::Duration::from_secs(2)
        )
        .await
        .is_err(),
        "换代后旧 epoch 的 run::quick 必须拒绝"
    );
    assert!(
        state
            .ssh
            .probe_cwd_for_epoch(sid1, orig_epoch)
            .await
            .is_err(),
        "换代后旧 epoch 的 probe_cwd_for_epoch 必须拒绝"
    );
    // 3a. 温缓存命中但同 sid 已换代：必须淘汰旧缓存并返回空串，且不发起探测
    let opens_before = _mock.opens();
    let stale_cwd = hostinfo::cwd(&state, sid1, orig_epoch).await;
    assert!(
        stale_cwd.is_empty(),
        "温缓存命中但同 sid 已换代时 hostinfo::cwd 必须返回空串，实际: {stale_cwd}"
    );
    assert!(
        !hostinfo::has_cwd_cache_for_test(sid1, orig_epoch),
        "换代后命中旧 cwd 缓存必须被立即淘汰"
    );
    assert_eq!(
        _mock.opens(),
        opens_before,
        "换代后旧 epoch 的 hostinfo::cwd 不得向新连接发起任何探测"
    );

    // 3b. 探测期间同 sid 发生换代：即使探测已返回目录，探测完成后复核 epoch 失效仍必须返回空串且不写缓存
    let ok_v2 = validate_tool_session(
        &state,
        &json!({
            "sessionId": sid2,
            "hostKey": "h2",
            "runScope": ["h1", "h2"],
            "linkedSessions": [sid1, sid2],
        }),
    )
    .await
    .expect("sid2 校验应通过");
    let orig_epoch2 = ok_v2.epoch;
    hostinfo::clear_session_cache(sid2);
    let post_probe_cwd = hostinfo::cwd_with_probe_for_test(&state, sid2, orig_epoch2, || async {
        state
            .ssh
            .replace_session_epoch_for_test(sid2, orig_epoch2 + 10)
            .await
            .expect("探测期间换代应成功");
        Ok(Some("/srv/stale-probed".to_string()))
    })
    .await;
    assert!(
        post_probe_cwd.is_empty(),
        "探测完成后复核发现已换代必须返回空串，实际: {post_probe_cwd}"
    );
    assert!(
        !hostinfo::has_cwd_cache_for_test(sid2, orig_epoch2),
        "探测完成后已换代的结果绝不得写入 cwd 缓存"
    );

    // 3c. cwd_cache 写入严格按 epoch 单调递增：旧代次绝不得覆盖或驱逐已写入的新代次缓存
    let sid_mono = "ailink-mono-cache";
    hostinfo::clear_session_cache(sid_mono);
    assert!(
        hostinfo::store_cwd_cache_monotonic(sid_mono, 20, "/srv/new-epoch"),
        "首次写入新代次应成功"
    );
    assert!(
        !hostinfo::store_cwd_cache_monotonic(sid_mono, 10, "/srv/old-epoch"),
        "旧代次写入必须被单调门禁拒绝"
    );
    assert_eq!(
        hostinfo::get_cwd_cache_for_test(sid_mono, 20).as_deref(),
        Some("/srv/new-epoch"),
        "新代次缓存条目不得被旧代次驱逐或覆盖"
    );
    assert!(
        !hostinfo::has_cwd_cache_for_test(sid_mono, 10),
        "旧代次不得写入缓存"
    );
    assert!(
        hostinfo::store_cwd_cache_monotonic(sid_mono, 25, "/srv/newer-epoch"),
        "更高代次应正常更新并清理旧项"
    );
    assert!(
        !hostinfo::has_cwd_cache_for_test(sid_mono, 20),
        "更高代次写入后应清理低代次旧项"
    );
    assert_eq!(
        hostinfo::get_cwd_cache_for_test(sid_mono, 25).as_deref(),
        Some("/srv/newer-epoch")
    );
    hostinfo::clear_session_cache(sid_mono);

    hostinfo::clear_session_cache(sid1);
    hostinfo::clear_session_cache(sid2);
    let _ = std::fs::remove_dir_all(&dir);
}

mod open_sftp_io_behavior_tests {
    use super::*;
    use russh::server::{Auth, Msg as ServerMsg, Session as ServerSession};
    use russh::{Channel as ServerChannel, ChannelId};
    use russh_sftp::protocol::{File, FileAttributes, Handle, Name, OpenFlags, StatusCode};
    use russh_sftp::server::{Handler as SftpHandler, StatusReply};
    use std::collections::HashMap;
    use std::future::Future;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;
    use std::time::Duration;

    #[derive(Default)]
    struct MockSftpCtrl {
        subsystems: AtomicUsize,
        realpath_calls: AtomicUsize,
        write_opens: AtomicUsize,
        stat_calls: AtomicUsize,
        realpath_entered: tokio::sync::Notify,
        realpath_release: tokio::sync::Notify,
    }

    #[derive(Clone)]
    struct AiSftpFs {
        ctrl: Arc<MockSftpCtrl>,
        session_handle: russh::server::Handle,
        kill_stream: Arc<tokio::sync::Notify>,
    }

    impl SftpHandler for AiSftpFs {
        type Error = StatusReply;

        fn unimplemented(&self) -> Self::Error {
            StatusReply::new(StatusCode::OpUnsupported)
        }

        fn realpath(
            &mut self,
            id: u32,
            path: String,
        ) -> impl Future<Output = Result<Name, Self::Error>> + Send {
            self.ctrl.realpath_calls.fetch_add(1, Ordering::SeqCst);
            let ctrl = self.ctrl.clone();
            let session_handle = self.session_handle.clone();
            let kill_stream = self.kill_stream.clone();
            async move {
                match path.as_str() {
                    "/srv/drop-on-resolve" => {
                        let _ = session_handle
                            .disconnect(
                                russh::Disconnect::ByApplication,
                                "dropped during resolve".into(),
                                "en".into(),
                            )
                            .await;
                        kill_stream.notify_one();
                        // 有界兜底等待：外层 select! 收到通知后会立刻取消本 future 并丢弃通道流，
                        // 避免 std::future::pending() 永久挂起，也防止在断连生效前回发响应包。
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        Err(StatusReply::new(StatusCode::ConnectionLost))
                    }
                    "/srv/pause-on-resolve" => {
                        let release = ctrl.realpath_release.notified();
                        tokio::pin!(release);
                        release.as_mut().enable();
                        ctrl.realpath_entered.notify_waiters();
                        release.await;
                        Ok(Name {
                            id,
                            files: vec![File {
                                filename: "/srv/pause-on-resolve".to_string(),
                                longname: "/srv/pause-on-resolve".to_string(),
                                attrs: FileAttributes::default(),
                            }],
                        })
                    }
                    "/srv/missing" => Err(StatusReply::new(StatusCode::NoSuchFile)),
                    "/tmp/link-to-secret" => Ok(Name {
                        id,
                        files: vec![File {
                            filename: "/root/.ssh/id_rsa".to_string(),
                            longname: "/root/.ssh/id_rsa".to_string(),
                            attrs: FileAttributes::default(),
                        }],
                    }),
                    other => Ok(Name {
                        id,
                        files: vec![File {
                            filename: other.to_string(),
                            longname: other.to_string(),
                            attrs: FileAttributes::default(),
                        }],
                    }),
                }
            }
        }

        fn stat(
            &mut self,
            _id: u32,
            _path: String,
        ) -> impl Future<Output = Result<russh_sftp::protocol::Attrs, Self::Error>> + Send {
            self.ctrl.stat_calls.fetch_add(1, Ordering::SeqCst);
            std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)))
        }

        fn open(
            &mut self,
            _id: u32,
            _filename: String,
            pflags: OpenFlags,
            _attrs: FileAttributes,
        ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
            if pflags.contains(OpenFlags::WRITE) {
                self.ctrl.write_opens.fetch_add(1, Ordering::SeqCst);
            }
            std::future::ready(Err(StatusReply::new(StatusCode::Failure)))
        }
    }

    struct AiSftpSshd {
        ctrl: Arc<MockSftpCtrl>,
        channels: StdMutex<HashMap<ChannelId, ServerChannel<ServerMsg>>>,
    }

    #[async_trait::async_trait]
    impl russh::server::Handler for AiSftpSshd {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            channel: ServerChannel<ServerMsg>,
            _session: &mut ServerSession,
        ) -> Result<bool, Self::Error> {
            self.channels.lock().unwrap().insert(channel.id(), channel);
            Ok(true)
        }

        async fn shell_request(
            &mut self,
            channel: ChannelId,
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel);
            Ok(())
        }

        async fn subsystem_request(
            &mut self,
            channel: ChannelId,
            name: &str,
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            let Some(chan) = self.channels.lock().unwrap().remove(&channel) else {
                session.channel_failure(channel);
                return Ok(());
            };
            if name != "sftp" {
                session.channel_failure(channel);
                return Ok(());
            }
            self.ctrl.subsystems.fetch_add(1, Ordering::SeqCst);
            session.channel_success(channel);
            let kill_stream = Arc::new(tokio::sync::Notify::new());
            let fs = AiSftpFs {
                ctrl: self.ctrl.clone(),
                session_handle: session.handle(),
                kill_stream: kill_stream.clone(),
            };
            tokio::spawn(async move {
                let kill_wait = kill_stream.notified();
                tokio::pin!(kill_wait);
                kill_wait.as_mut().enable();
                tokio::select! {
                    biased;
                    _ = kill_wait => {}
                    _ = russh_sftp::server::run(chan.into_stream(), fs) => {}
                }
            });
            Ok(())
        }
    }

    async fn start_ai_sftp_sshd() -> (u16, Arc<MockSftpCtrl>) {
        let ctrl = Arc::new(MockSftpCtrl::default());
        let config = Arc::new(russh::server::Config {
            keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
            auth_rejection_time: Duration::from_millis(0),
            auth_rejection_time_initial: Some(Duration::from_millis(0)),
            ..Default::default()
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let ctrl_bg = ctrl.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = AiSftpSshd {
                    ctrl: ctrl_bg.clone(),
                    channels: StdMutex::new(HashMap::new()),
                };
                tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
            }
        });
        (port, ctrl)
    }

    fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone()
    }

    #[tokio::test]
    async fn open_sftp_io_classifies_open_failure_and_path_access_intent() {
        // 1. 存活会话上 SFTP 通道初始化失败：归类为 failed 且保留「无法打开 SFTP 通道：」前缀，
        //    不会误报 session_gone，也不会触发写操作重试。
        let (fail_port, _fail_mock) = crate::ssh::tests_probe::fixtures::start_mock_sshd_opts(
            crate::ssh::tests_probe::fixtures::MockOpts {
                fail_sftp_init: true,
                ..Default::default()
            },
        )
        .await;
        let dir = std::env::temp_dir().join(format!("nb-ai-sftp-open-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::for_test(dir.clone());
        let app = mock_app();

        let fail_sid = "ailink-open-fail";
        state
            .ssh
            .connect(
                app.clone(),
                crate::ssh::tests_probe::fixtures::host_json(fail_port, "h-fail"),
                fail_sid.into(),
            )
            .await
            .expect("建连失败");
        let fail_epoch = state.ssh.sessions.lock().await.get(fail_sid).unwrap().epoch;

        let open_err = open_sftp_io(&state, fail_sid, fail_epoch, "/etc/hosts", PathAccess::Read)
            .await
            .err()
            .expect("SFTP 禁开时应返回错误");
        assert_eq!(open_err["code"], json!("failed"));
        assert!(
            open_err["message"]
                .as_str()
                .unwrap_or("")
                .starts_with("无法打开 SFTP 通道："),
            "应保留打开通道失败前缀: {open_err}"
        );

        let rb_open_err = rollback_edit(
            &state,
            &json!({
                "sessionId": fail_sid,
                "hostKey": "h-fail",
                "runScope": ["h-fail"],
                "linkedSessions": [fail_sid],
                "path": "/etc/hosts",
                "writtenSha": "deadbeef",
            }),
        )
        .await;
        assert_eq!(rb_open_err["code"], json!("failed"));
        assert!(rb_open_err["message"]
            .as_str()
            .unwrap_or("")
            .starts_with("无法打开 SFTP 通道："));

        // 2. 正常 SFTP 会话：解析路径成功、读写意图敏感路径报错文案隔离、缺路径与空路径分类一致。
        let (ok_port, ctrl) = start_ai_sftp_sshd().await;
        let ok_sid = "ailink-sftp-ok";
        state
            .ssh
            .connect(
                app,
                crate::ssh::tests_probe::fixtures::host_json(ok_port, "h-ok"),
                ok_sid.into(),
            )
            .await
            .expect("建连失败");
        let ok_epoch = state.ssh.sessions.lock().await.get(ok_sid).unwrap().epoch;

        let (_sftp, real) =
            open_sftp_io(&state, ok_sid, ok_epoch, "/srv/app.conf", PathAccess::Read)
                .await
                .expect("合法路径应解析成功");
        assert_eq!(real, "/srv/app.conf");

        let read_denied = open_sftp_io(
            &state,
            ok_sid,
            ok_epoch,
            "/tmp/link-to-secret",
            PathAccess::Read,
        )
        .await
        .err()
        .expect("指向敏感文件的软链必须被拒");
        assert_eq!(read_denied["code"], json!("path_denied"));
        assert!(read_denied["message"]
            .as_str()
            .unwrap()
            .contains("不允许读取"));
        assert!(!read_denied["message"]
            .as_str()
            .unwrap()
            .contains("不允许修改"));

        let write_denied = open_sftp_io(
            &state,
            ok_sid,
            ok_epoch,
            "/tmp/link-to-secret",
            PathAccess::Write,
        )
        .await
        .err()
        .expect("写意图拒绝应带修改文案");
        assert_eq!(write_denied["code"], json!("path_denied"));
        assert!(write_denied["message"]
            .as_str()
            .unwrap()
            .contains("不允许修改"));
        assert!(!write_denied["message"]
            .as_str()
            .unwrap()
            .contains("不允许读取"));

        // rollback_edit 顶层 path 走同一套 Write 意图路径解析与敏感拦截
        let rb_denied = rollback_edit(
            &state,
            &json!({
                "sessionId": ok_sid,
                "hostKey": "h-ok",
                "runScope": ["h-ok"],
                "linkedSessions": [ok_sid],
                "path": "/tmp/link-to-secret",
                "writtenSha": "deadbeef",
            }),
        )
        .await;
        assert_eq!(rb_denied["code"], json!("path_denied"));
        assert!(rb_denied["message"]
            .as_str()
            .unwrap()
            .contains("不允许修改"));

        let missing = open_sftp_io(&state, ok_sid, ok_epoch, "/srv/missing", PathAccess::Read)
            .await
            .err()
            .expect("不存在路径应返回 not_found");
        assert_eq!(missing["code"], json!("not_found"));

        let empty = open_sftp_io(&state, ok_sid, ok_epoch, "   ", PathAccess::Write)
            .await
            .err()
            .expect("空路径应返回 failed");
        assert_eq!(empty["code"], json!("failed"));
        assert_eq!(empty["message"], json!("缺少路径"));
        assert_eq!(ctrl.write_opens.load(Ordering::SeqCst), 0);

        state.ssh.disconnect(fail_sid).await;
        state.ssh.disconnect(ok_sid).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn open_sftp_io_and_rollback_return_session_gone_on_resolve_disconnect_and_reconnect_without_replay(
    ) {
        let (port, ctrl) = start_ai_sftp_sshd().await;
        let dir = std::env::temp_dir().join(format!("nb-ai-sftp-gone-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::for_test(dir.clone());
        let app = mock_app();

        // 1. 解析路径期间底层 SSH 传输断开 → 归类为 session_gone，且绝不自动重试或重放写操作
        let sid_drop = "ailink-sftp-drop";
        state
            .ssh
            .connect(
                app.clone(),
                crate::ssh::tests_probe::fixtures::host_json(port, "h-drop"),
                sid_drop.into(),
            )
            .await
            .expect("建连失败");
        let drop_epoch = state.ssh.sessions.lock().await.get(sid_drop).unwrap().epoch;
        // 预开同代 SFTP 并在该测试连接上收紧单请求超时，避免远端真实断连后等满生产 30s 超时
        let drop_sftp = state
            .ssh
            .open_sftp_for_epoch(sid_drop, drop_epoch)
            .await
            .expect("预开同代 SFTP 通道失败");
        drop_sftp.set_timeout(1);
        drop(drop_sftp);
        let sub_before_drop = ctrl.subsystems.load(Ordering::SeqCst);
        let rp_before = ctrl.realpath_calls.load(Ordering::SeqCst);

        let drop_err = open_sftp_io(
            &state,
            sid_drop,
            drop_epoch,
            "/srv/drop-on-resolve",
            PathAccess::Read,
        )
        .await
        .err()
        .expect("解析路径时断开必须报错");
        assert_eq!(
            drop_err["code"],
            json!("session_gone"),
            "解析路径期间断连必须返回 session_gone: {drop_err}"
        );
        assert!(
            !state.ssh.is_session_epoch_alive(sid_drop, drop_epoch).await,
            "远端真实断连后同代会话必须已失活"
        );
        assert_eq!(
            ctrl.subsystems.load(Ordering::SeqCst),
            sub_before_drop,
            "断连失败后绝不能重开 SFTP 通道"
        );
        assert_eq!(
            ctrl.realpath_calls.load(Ordering::SeqCst) - rp_before,
            1,
            "断连失败后绝不能自动重放 realpath"
        );

        // 同理覆盖写/回滚路径：rollback_edit 在解析路径时断开也返回 session_gone 且零写操作
        let sid_rb_drop = "ailink-rb-drop";
        state
            .ssh
            .connect(
                app.clone(),
                crate::ssh::tests_probe::fixtures::host_json(port, "h-rb-drop"),
                sid_rb_drop.into(),
            )
            .await
            .expect("建连失败");
        let rb_drop_epoch = state
            .ssh
            .sessions
            .lock()
            .await
            .get(sid_rb_drop)
            .unwrap()
            .epoch;
        let rb_drop_sftp = state
            .ssh
            .open_sftp_for_epoch(sid_rb_drop, rb_drop_epoch)
            .await
            .expect("预开同代 SFTP 通道失败");
        rb_drop_sftp.set_timeout(1);
        drop(rb_drop_sftp);
        let sub_before_rb = ctrl.subsystems.load(Ordering::SeqCst);
        let rp_before_rb = ctrl.realpath_calls.load(Ordering::SeqCst);
        let rb_drop_err = rollback_edit(
            &state,
            &json!({
                "sessionId": sid_rb_drop,
                "hostKey": "h-rb-drop",
                "runScope": ["h-rb-drop"],
                "linkedSessions": [sid_rb_drop],
                "path": "/srv/drop-on-resolve",
                "writtenSha": "abc123",
            }),
        )
        .await;
        assert_eq!(rb_drop_err["code"], json!("session_gone"));
        assert!(
            !state
                .ssh
                .is_session_epoch_alive(sid_rb_drop, rb_drop_epoch)
                .await,
            "回滚解析路径断连后同代会话必须已失活"
        );
        assert_eq!(
            ctrl.subsystems.load(Ordering::SeqCst),
            sub_before_rb,
            "回滚断连后绝不能重开 SFTP 通道"
        );
        assert_eq!(ctrl.realpath_calls.load(Ordering::SeqCst) - rp_before_rb, 1);
        assert_eq!(ctrl.stat_calls.load(Ordering::SeqCst), 0);
        assert_eq!(ctrl.write_opens.load(Ordering::SeqCst), 0);

        // 2. 重连换代后旧代次请求：直接返回 session_gone，绝不向新连接发起任何 SFTP 请求或写重放
        let sid_reconn = "ailink-sftp-reconn";
        state
            .ssh
            .connect(
                app.clone(),
                crate::ssh::tests_probe::fixtures::host_json(port, "h-reconn"),
                sid_reconn.into(),
            )
            .await
            .expect("首连失败");
        let old_epoch = state
            .ssh
            .sessions
            .lock()
            .await
            .get(sid_reconn)
            .unwrap()
            .epoch;
        // 同 sid 重连生成新代次
        state
            .ssh
            .connect(
                app.clone(),
                crate::ssh::tests_probe::fixtures::host_json(port, "h-reconn"),
                sid_reconn.into(),
            )
            .await
            .expect("重连失败");
        let new_epoch = state
            .ssh
            .sessions
            .lock()
            .await
            .get(sid_reconn)
            .unwrap()
            .epoch;
        assert_ne!(old_epoch, new_epoch, "重连必须产生新代次");

        let sub_before = ctrl.subsystems.load(Ordering::SeqCst);
        let rp_before = ctrl.realpath_calls.load(Ordering::SeqCst);
        for access in [PathAccess::Read, PathAccess::Write] {
            let stale = open_sftp_io(&state, sid_reconn, old_epoch, "/srv/app.conf", access)
                .await
                .err()
                .expect("重连后旧代次请求必须被拒");
            assert_eq!(stale["code"], json!("session_gone"));
        }
        assert_eq!(
            ctrl.subsystems.load(Ordering::SeqCst),
            sub_before,
            "旧代次被拒时不得在新连接上打开 SFTP 通道"
        );
        assert_eq!(ctrl.realpath_calls.load(Ordering::SeqCst), rp_before);

        // 3. 解析路径在途期间发生换代（即便旧传输仍返回 Ok）：复核 epoch 失效，拒绝继续写操作
        let sid_race = "ailink-sftp-race";
        state
            .ssh
            .connect(
                app,
                crate::ssh::tests_probe::fixtures::host_json(port, "h-race"),
                sid_race.into(),
            )
            .await
            .expect("建连失败");
        let race_epoch = state.ssh.sessions.lock().await.get(sid_race).unwrap().epoch;
        let entered = ctrl.realpath_entered.notified();
        tokio::pin!(entered);
        entered.as_mut().enable();

        let state_ref = &state;
        let race_fut = open_sftp_io(
            state_ref,
            sid_race,
            race_epoch,
            "/srv/pause-on-resolve",
            PathAccess::Write,
        );
        let (race_res, _) = tokio::join!(race_fut, async {
            tokio::time::timeout(Duration::from_secs(3), entered)
                .await
                .expect("应进入 realpath");
            state_ref
                .ssh
                .replace_session_epoch_for_test(sid_race, race_epoch + 10)
                .await
                .expect("换代应成功");
            ctrl.realpath_release.notify_waiters();
        });
        let race_err = race_res.err().expect("解析在途换代后必须拒绝返回通道");
        assert_eq!(race_err["code"], json!("session_gone"));
        assert_eq!(ctrl.write_opens.load(Ordering::SeqCst), 0);

        state.ssh.disconnect(sid_drop).await;
        state.ssh.disconnect(sid_rb_drop).await;
        state.ssh.disconnect(sid_reconn).await;
        state.ssh.disconnect(sid_race).await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
