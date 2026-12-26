use super::*;
use serde_json::json;

#[test]
fn clear_session_cache_drops_only_that_sessions_entries() {
    let info = HostInfo {
        user: "tester".into(),
        os_family: "unix".into(),
        os_known: true,
        ..HostInfo::default()
    };
    {
        let mut c = cache().lock().unwrap();
        c.insert(("sid-a".into(), 7), info.clone());
        c.insert(("sid-a".into(), 8), info.clone());
        c.insert(("sid-b".into(), 7), info.clone());
    }
    {
        let mut c = cwd_cache().lock().unwrap();
        c.insert(("sid-a".into(), 7), (Instant::now(), "/tmp/a".into()));
        c.insert(("sid-b".into(), 7), (Instant::now(), "/tmp/b".into()));
    }

    clear_session_cache("sid-a");

    let c = cache().lock().unwrap();
    assert!(
        !c.keys().any(|(s, _)| s == "sid-a"),
        "hostinfo 条目应按会话整体清除"
    );
    assert!(
        c.contains_key(&("sid-b".into(), 7)),
        "其他会话缓存不得受影响"
    );
    drop(c);
    let cwd = cwd_cache().lock().unwrap();
    assert!(
        !cwd.keys().any(|(s, _)| s == "sid-a"),
        "cwd 缓存应随会话清除"
    );
    assert!(cwd.contains_key(&("sid-b".into(), 7)));
    drop(cwd);

    clear_session_cache("sid-b");
    clear_session_cache("sid-a");
    assert!(
        !cache()
            .lock()
            .unwrap()
            .keys()
            .any(|(s, _)| s == "sid-a" || s == "sid-b"),
        "本测试会话的 hostinfo 缓存应全部清除"
    );
    let cwd = cwd_cache().lock().unwrap();
    assert!(!cwd.keys().any(|(s, _)| s == "sid-a" || s == "sid-b"));
}

#[tokio::test]
async fn ssh_disconnect_ipc_clears_hostinfo_caches() {
    let dir = std::env::temp_dir().join(format!("nebula-hostinfo-ipc-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = crate::state::AppState::for_test(dir.clone());
    let sid = "sid-hostinfo-ipc";

    {
        let mut c = cache().lock().unwrap();
        c.insert(
            (sid.into(), 11),
            HostInfo {
                os_known: true,
                ..HostInfo::default()
            },
        );
    }
    cwd_cache()
        .lock()
        .unwrap()
        .insert((sid.into(), 11), (Instant::now(), "/srv/app".into()));

    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();
    let res = crate::commands::nebula_invoke_generic(
        app,
        &state,
        "ssh:disconnect".into(),
        json!({ "sessionId": sid }),
    )
    .await;
    assert!(res.is_ok(), "ssh:disconnect 不应报错: {:?}", res);

    assert!(
        !cache().lock().unwrap().keys().any(|(s, _)| s == sid),
        "ssh:disconnect 路径必须清理 hostinfo 缓存"
    );
    assert!(
        !cwd_cache().lock().unwrap().keys().any(|(s, _)| s == sid),
        "ssh:disconnect 路径必须清理 cwd 缓存"
    );
    clear_session_cache(sid);
    std::fs::remove_dir_all(&dir).ok();
}
