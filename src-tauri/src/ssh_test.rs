// SSH 层单测:流式 UTF-8 重组 + 服务器指纹格式兼容。
// 与 cloud_test.rs / store_test.rs 等保持一致 —— 单测一律独立成文件,
// 不在业务文件里夹带 #[cfg(test)] 模块。
use crate::ssh::{
    classify_disconnect_reason, connect_err, fp_digest, fp_matches, fp_mismatch_error, take_utf8,
    HandlerError, RemoteTargets, SshHandler,
};
use russh::client::Handler as _;
use serde_json::json;

// ---------- 流式 UTF-8 重组(中文跨包变乱码的根因) ----------

/// 完整的 ASCII 应立即全部取出
#[test]
fn ascii_passes_through() {
    let mut p = b"hello".to_vec();
    assert_eq!(take_utf8(&mut p), "hello");
    assert!(p.is_empty());
}

/// 多字节字符被切成两半时,前一半必须留在缓冲里等下一批,
/// 不能产出 U+FFFD(这正是"中文跨包变乱码"的根因)。
#[test]
fn split_multibyte_is_buffered_not_replaced() {
    let full = "中".as_bytes().to_vec(); // 3 字节
    let mut p = vec![full[0]];
    assert_eq!(take_utf8(&mut p), "", "不完整字符不应产出任何文本");
    assert_eq!(p, vec![full[0]], "不完整字节应留在缓冲");

    // 第二批补齐剩余字节 -> 拼出完整汉字
    p.extend_from_slice(&full[1..]);
    assert_eq!(take_utf8(&mut p), "中");
    assert!(p.is_empty());
}

/// 前缀完整 + 尾部残缺:只吐出完整部分,残缺留待下批
#[test]
fn partial_tail_is_retained() {
    let mut p = b"abc".to_vec();
    p.extend_from_slice(&"中".as_bytes()[..2]); // 只有 2/3 字节
    assert_eq!(take_utf8(&mut p), "abc");
    assert_eq!(p.len(), 2, "残缺的 2 字节应留存");

    p.push("中".as_bytes()[2]);
    assert_eq!(take_utf8(&mut p), "中");
}

/// 4 字节字符(emoji)同样不能被切断
#[test]
fn four_byte_sequence_is_buffered() {
    let e = "😀".as_bytes().to_vec(); // 4 字节
    let mut p = e[..3].to_vec();
    assert_eq!(take_utf8(&mut p), "", "3/4 字节时不应产出文本");
    p.push(e[3]);
    assert_eq!(take_utf8(&mut p), "😀");
}

/// 逐字节喂入完整字符串,最终结果必须与原文逐字一致
#[test]
fn byte_by_byte_reassembly_matches_original() {
    let text = "中文测试 emoji😀 混排 abc";
    let bytes = text.as_bytes();
    let mut p = Vec::new();
    let mut out = String::new();
    for b in bytes {
        p.push(*b);
        out.push_str(&take_utf8(&mut p));
    }
    assert_eq!(out, text, "逐字节重组结果应与原文一致");
    assert!(!out.contains('\u{FFFD}'), "不应出现替换字符");
}

// ---------- 服务器指纹格式兼容 ----------
// 回归:Electron 时代的 knownHosts 以 64 位 hex 存储,现行 russh 算的是
// 43 位 base64-nopad,直接字符串比较会把同一把密钥误判为"密钥已变更"。

/// 与用户被卡住的案例同构:同一把 ed25519 密钥,hex 存档 vs base64 现算
#[test]
fn legacy_hex_fingerprint_matches_base64() {
    let stored_hex = "e321c9b4e68d3c075f94eefc197cfa5078c57178ced217489fcf94d6a738efa5";
    let current_b64 = data_encoding::BASE64_NOPAD.encode(&fp_digest(stored_hex).unwrap());
    assert_eq!(current_b64.len(), 43, "base64-nopad 摘要应为 43 字符");
    assert!(
        fp_matches(stored_hex, &current_b64),
        "hex 遗留记录必须匹配 base64 现算指纹"
    );
    // 反向同样成立,且 OpenSSH 展示格式(SHA256:xxx)也兼容
    assert!(fp_matches(&current_b64, stored_hex));
    assert!(fp_matches(&format!("SHA256:{}", current_b64), stored_hex));
}

#[test]
fn different_digests_never_match() {
    let a = data_encoding::HEXLOWER.encode(&[1u8; 32]);
    let b = data_encoding::BASE64_NOPAD.encode(&[2u8; 32]);
    assert!(!fp_matches(&a, &b), "摘要不同不得通过校验");
    assert!(!fp_matches("", &b) && !fp_matches(&a, ""), "空值不得通过");
}

/// 端到端:配置里预置 hex 格式指纹,check_server_key 应放行,并把记录
/// 自愈升级为现行 base64 格式(之后无需再进兼容分支)
#[tokio::test]
async fn check_server_key_accepts_legacy_hex_and_upgrades_it() {
    let dir = std::env::temp_dir().join(format!("nb-fp-{}", uuid::Uuid::new_v4()));
    let store = crate::config::Store::load_plain(dir.clone());
    let kp = russh::keys::key::KeyPair::generate_ed25519();
    let pk = kp.clone_public_key().unwrap();
    let fp = pk.fingerprint();
    let digest = fp_digest(&fp).unwrap();
    let legacy_hex = data_encoding::HEXLOWER.encode(&digest);

    let mut handler = SshHandler {
        host_id: "h1".into(),
        key: "127.0.0.1:22".into(),
        password: String::new(),
        store: std::sync::Arc::new(store),
        remote_targets: RemoteTargets::default(),
        pending_remote_forwards: Default::default(),
        remote_pump: None,
        fp_mismatch: Default::default(),
        disconnect_signal: Default::default(),
    };
    // 预置 hex 遗留记录
    handler.store.mutate_data_for_test(|data| {
        data["knownHosts"]["127.0.0.1:22"] = json!(legacy_hex.clone());
    });
    assert!(
        handler.check_server_key(&pk).await.unwrap(),
        "同一把密钥的 hex 遗留指纹必须放行"
    );
    let upgraded = handler
        .store
        .known_host_fingerprint("127.0.0.1:22")
        .unwrap();
    assert_eq!(upgraded, fp, "放行的同时应把记录升级为现行 base64 格式");

    // 摘要真的不同 → 必须拒绝,且把"哪台、新旧指纹"回填到 fp_mismatch,
    // 供上层构造可一键恢复的错误(Handler 被 russh 消费后无处可取)。
    let other = russh::keys::key::KeyPair::generate_ed25519()
        .clone_public_key()
        .unwrap();
    let other_fp = other.fingerprint();
    assert!(
        !handler.check_server_key(&other).await.unwrap(),
        "不同密钥必须拒绝"
    );
    let recorded = handler.fp_mismatch.lock().unwrap().clone();
    // stored 是"当时记录里的值":前一次调用已把 hex 自愈升级为 base64,故这里应是 fp。
    assert_eq!(
        recorded,
        Some(("127.0.0.1:22".to_string(), fp.clone(), other_fp.clone())),
        "拒绝时必须记录 主机键 + 本地旧指纹 + 服务器新指纹"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------- 指纹变更错误:可机读标记(前端据此提供一键重置信任) ----------

/// 错误串必须带 `[NB-FP key|stored|current]`,且三段可原样取回。
/// 前端靠它把"指纹变更"与普通连接失败区分开;分隔符 `|`/`]` 不能出现在指纹里。
#[test]
fn fp_mismatch_error_carries_machine_readable_marker() {
    let msg = fp_mismatch_error("example.com:2222", "SHA256:oldAAA", "SHA256:newBBB");
    assert!(msg.contains("[NB-FP example.com:2222|SHA256:oldAAA|SHA256:newBBB]"));
    // 新指纹(base64-nopad)与 hex 两种编码都不含分隔符 —— 标记解析才有保证
    assert!(!msg.contains('\n'), "错误文案应是单行,便于前端/toast 展示");
}

/// 指纹变更优先于通用 UnknownKey 文案:否则用户看到的只是
/// "服务器主机指纹与已保存记录不一致",拿不到 host:port,无从恢复。
#[test]
fn connect_err_prefers_recorded_mismatch_over_generic_message() {
    let slot: crate::ssh::FpMismatch = Default::default();
    // 未回填时:退回通用人话(不泄露内部 Error 原文)
    let plain = connect_err(
        "h",
        crate::ssh::HandlerError::russh(russh::Error::UnknownKey),
        &slot,
    );
    assert!(plain.starts_with("h:"));
    assert!(!plain.contains("NB-FP"), "无指纹详情时不应伪造标记");

    // 回填后:必须带上标记,且主机名可取
    *slot.lock().unwrap() = Some(("h:22".into(), "OLD".into(), "NEW".into()));
    let tagged = connect_err(
        "h",
        crate::ssh::HandlerError::russh(russh::Error::UnknownKey),
        &slot,
    );
    assert!(
        tagged.contains("[NB-FP h:22|OLD|NEW]"),
        "回填后应输出可机读标记,实际: {tagged}"
    );
}

// ---------- 会话日志断开原因(与 ssh:status 载荷一一对应) ----------

#[test]
fn pump_exit_reason_maps_status_payloads() {
    assert_eq!(
        crate::ssh::pump_exit_reason(&json!({ "state": "exited", "code": 0 })),
        "远端会话已退出（退出码 0）"
    );
    assert_eq!(
        crate::ssh::pump_exit_reason(&json!({ "state": "exited", "code": 127 })),
        "远端会话已退出（退出码 127）"
    );
    assert_eq!(
        crate::ssh::pump_exit_reason(&json!({ "state": "exited", "reason": "exit-signal" })),
        "远端会话被信号终止"
    );
    assert_eq!(
        crate::ssh::pump_exit_reason(&json!({ "state": "disconnected", "reason": "network" })),
        "网络中断"
    );
    assert_eq!(
        crate::ssh::pump_exit_reason(&json!({ "state": "disconnected", "reason": "keepalive" })),
        "心跳超时"
    );
    assert_eq!(
        crate::ssh::pump_exit_reason(&json!({ "state": "disconnected", "reason": "by_peer" })),
        "对端主动断开"
    );
}

#[test]
fn disconnect_reason_classification_maps_all_transport_causes() {
    use russh::client::{DisconnectReason, RemoteDisconnectInfo};

    let ka = classify_disconnect_reason(&DisconnectReason::Error(HandlerError::russh(
        russh::Error::KeepaliveTimeout,
    )));
    assert_eq!(ka.reason, "keepalive");

    let eof = classify_disconnect_reason(&DisconnectReason::Error(HandlerError::russh(
        russh::Error::IO(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "eof",
        )),
    )));
    assert_eq!(eof.reason, "eof");

    let reset = classify_disconnect_reason(&DisconnectReason::Error(HandlerError::russh(
        russh::Error::IO(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset",
        )),
    )));
    assert_eq!(reset.reason, "reset");

    let timed_out = classify_disconnect_reason(&DisconnectReason::Error(HandlerError::russh(
        russh::Error::IO(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "timed out",
        )),
    )));
    assert_eq!(timed_out.reason, "timeout");

    let peer = classify_disconnect_reason(&DisconnectReason::ReceivedDisconnect(
        RemoteDisconnectInfo {
            reason_code: russh::Disconnect::ByApplication,
            message: "kicked by admin".into(),
            lang_tag: "en".into(),
        },
    ));
    assert_eq!(peer.reason, "by_peer");
    assert!(peer.detail.contains("kicked by admin"));

    let lost = classify_disconnect_reason(&DisconnectReason::ReceivedDisconnect(
        RemoteDisconnectInfo {
            reason_code: russh::Disconnect::ConnectionLost,
            message: String::new(),
            lang_tag: "en".into(),
        },
    ));
    assert_eq!(lost.reason, "network");

    let proto = classify_disconnect_reason(&DisconnectReason::ReceivedDisconnect(
        RemoteDisconnectInfo {
            reason_code: russh::Disconnect::ProtocolError,
            message: "bad packet".into(),
            lang_tag: "en".into(),
        },
    ));
    assert_eq!(proto.reason, "protocol");

    let closed = classify_disconnect_reason(&DisconnectReason::Error(HandlerError::russh(
        russh::Error::Disconnect,
    )));
    assert_eq!(closed.reason, "closed");
}

#[tokio::test]
async fn check_server_key_marks_store_dirty_when_persistence_fails() {
    let dir = std::env::temp_dir().join(format!("nb-fp-unwritable-{}", uuid::Uuid::new_v4()));
    let store = std::sync::Arc::new(crate::config::Store::load_plain(dir.clone()));
    // 阻塞目录使写盘失败
    std::fs::remove_dir_all(&dir).unwrap();
    std::fs::write(&dir, b"blocker").unwrap();

    let kp = russh::keys::key::KeyPair::generate_ed25519();
    let pk = kp.clone_public_key().unwrap();
    let fp = pk.fingerprint();

    let mut handler = SshHandler {
        host_id: "h-unwritable".into(),
        key: "127.0.0.1:2202".into(),
        password: String::new(),
        store: store.clone(),
        remote_targets: RemoteTargets::default(),
        pending_remote_forwards: Default::default(),
        remote_pump: None,
        fp_mismatch: Default::default(),
        disconnect_signal: Default::default(),
    };

    // 首次信任即使写盘失败也不应阻断连接，且应记录内存并置脏待重试
    let ok = handler.check_server_key(&pk).await.expect("不应阻断连接");
    assert!(ok);
    assert_eq!(
        store.known_host_fingerprint("127.0.0.1:2202").as_deref(),
        Some(fp.as_str())
    );

    std::fs::remove_file(&dir).unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    assert!(
        store.flush_if_dirty(),
        "SSH 指纹落盘失败后应置脏，目录恢复后可补写"
    );
    let reloaded = crate::config::Store::load_plain(dir.clone());
    assert_eq!(
        reloaded.known_host_fingerprint("127.0.0.1:2202").as_deref(),
        Some(fp.as_str())
    );
    std::fs::remove_dir_all(&dir).ok();
}
