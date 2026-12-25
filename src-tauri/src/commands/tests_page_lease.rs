//! 主文档租约 → SSH 发布屏障 / 元数据清理 IPC 回归(AC1/AC2/AC3)。

use super::*;
use crate::state::HostMeta;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

// ---- 主文档租约 → SSH 发布屏障 / 元数据清理 IPC 回归(AC1/AC2/AC3) ----

use crate::document_lease::{Delivery, DocumentLease, ViewRef};
use crate::ssh::tests_probe::fixtures;
use crate::ssh::PageAuth;
use tauri::Manager;

struct PageCtx {
    app: tauri::AppHandle<tauri::test::MockRuntime>,
    dir: std::path::PathBuf,
    lease: Arc<DocumentLease>,
    port: u16,
    mock: fixtures::MockHandle,
}

async fn page_ctx(tag: &str) -> PageCtx {
    let (port, mock) = fixtures::start_mock_sshd().await;
    let dir = std::env::temp_dir().join(format!("nb-page-{tag}-{}", uid()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());
    let lease = Arc::new(DocumentLease::new());
    let app = tauri::test::mock_builder()
        .manage(state)
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone();
    crate::state::install_document_reclaimer(&app, &lease);
    PageCtx {
        app,
        dir,
        lease,
        port,
        mock,
    }
}

impl PageCtx {
    fn state(&self) -> tauri::State<'_, AppState> {
        self.app.state::<AppState>()
    }

    /// 注册视图并签发首个入口文档凭据。
    fn open_page(&self, label: &str) -> (ViewRef, String, PageAuth) {
        let view = self.lease.register_view(label);
        assert!(self.lease.begin_navigation(&view, true));
        let nonce = match self.lease.deliver_document(&view) {
            Delivery::Issued { nonce, .. } => nonce,
            other => panic!("入口文档必须签发凭据: {other:?}"),
        };
        let page = self.lease.verify(&view, &nonce).expect("文档凭据通过");
        (view, nonce, PageAuth::new(self.lease.clone(), page))
    }

    /// 同 URL 重载:同一视图实例进入新一代并签发新 nonce(旧文档失效)。
    fn reload(&self, view: &ViewRef) -> String {
        assert!(self.lease.begin_navigation(view, true));
        match self.lease.deliver_document(view) {
            Delivery::Issued { nonce, .. } => nonce,
            other => panic!("新文档必须签发凭据: {other:?}"),
        }
    }
}

fn connect_payload(port: u16, sid: &str) -> Value {
    json!({ "sessionId": sid, "host": fixtures::host_json(port, "h1") })
}

async fn page_invoke(
    ctx: &PageCtx,
    channel: &str,
    payload: Value,
    page: Option<PageAuth>,
) -> Value {
    let state = ctx.state();
    nebula_invoke_with_page(
        ctx.app.clone(),
        state.inner(),
        channel.to_string(),
        payload,
        page,
    )
    .await
    .unwrap_or_else(|e| panic!("{channel} 不应走 Err 通道: {e}"))
}

fn ssh_status_sink(app: &tauri::AppHandle<tauri::test::MockRuntime>) -> Arc<Mutex<Vec<Value>>> {
    use tauri::Listener;
    let events: Arc<Mutex<Vec<Value>>> = Default::default();
    let sink = events.clone();
    app.listen("ssh__status", move |ev| {
        if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
            sink.lock().unwrap().push(payload);
        }
    });
    events
}

async fn wait_until(mut cond: impl FnMut() -> bool, what: &str) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
    loop {
        if cond() {
            return;
        }
        assert!(std::time::Instant::now() < deadline, "等待超时: {what}");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// 入口准入:旧文档 nonce(零前置业务 IPC、迟到抵达)被 entry 校验拒绝;缺凭据
/// 到命令层也有界失败;新页凭据正例可建连且 AiLink 成功不写 log_hosts;旧页
/// 凭据迟到断开被拒。
#[tokio::test]
async fn page_lease_entry_rejects_old_document_and_accepts_new_page() {
    let ctx = page_ctx("entry").await;
    let state = ctx.state();
    let (view, old_nonce, old_auth) = ctx.open_page("main");
    let new_nonce = ctx.reload(&view);
    let stale_payload = connect_payload(ctx.port, "ailink-entry-stale");
    let err = crate::commands::authorize_page(
        &ctx.lease,
        "main",
        Some(&old_nonce),
        "ssh:connectQuick",
        &stale_payload,
    )
    .err()
    .expect("旧文档 nonce 必须被入口拒绝");
    assert_eq!(err.code(), "document_lease_stale");
    assert!(
        crate::commands::authorize_page(
            &ctx.lease,
            "main",
            Some(&new_nonce),
            "ssh:connectQuick",
            &stale_payload,
        )
        .unwrap()
        .is_some(),
        "新文档 nonce 必须通过"
    );
    // 命令层兜底:缺 PageAuth 的 AiLink 请求有界失败,不建连、不写表。
    let denied = page_invoke(&ctx, "ssh:connectQuick", stale_payload, None).await;
    assert_eq!(denied["ok"], json!(false));
    assert!(denied["error"]
        .as_str()
        .unwrap()
        .contains(crate::ssh::PAGE_AUTH_REQUIRED_MSG));
    assert_eq!(ctx.mock.clients(), 0);

    // 新页正例:走入口同款 authorize_page 拿凭据,正常建连。
    let fresh_payload = connect_payload(ctx.port, "ailink-entry-fresh");
    let fresh = crate::commands::authorize_page(
        &ctx.lease,
        "main",
        Some(&new_nonce),
        "ssh:connectQuick",
        &fresh_payload,
    )
    .unwrap()
    .unwrap();
    let res = page_invoke(&ctx, "ssh:connectQuick", fresh_payload, Some(fresh)).await;
    assert_eq!(res["ok"], json!(true), "新页建连失败: {res}");
    ctx.mock.wait_clients(1, 3000).await;
    assert!(
        !state
            .log_hosts
            .lock()
            .unwrap()
            .contains_key("ailink-entry-fresh"),
        "AiLink 成功不得写终端 log_hosts"
    );
    // 旧页凭据迟到断开:被拒且不能断掉新页的会话。
    let stale_disc = page_invoke(
        &ctx,
        "ssh:disconnect",
        json!({"sessionId": "ailink-entry-fresh"}),
        Some(old_auth),
    )
    .await;
    assert_eq!(stale_disc["ok"], json!(false));
    assert!(stale_disc["error"]
        .as_str()
        .unwrap()
        .contains("document_lease_stale"));
    assert!(state
        .ssh
        .sessions
        .lock()
        .await
        .contains_key("ailink-entry-fresh"));
    state.ssh.disconnect("ailink-entry-fresh").await;
    ctx.mock.wait_clients(0, 3000).await;
    let _ = std::fs::remove_dir_all(&ctx.dir);
}

/// 换代时在途的 AI IPC 建连被同步撤销:不发 connected、不发 Ok(0)、不入表、
/// 不写 log_hosts,立即有界返回 cancelled。
#[tokio::test]
async fn page_reload_cancels_inflight_ipc_connect_without_connected_event() {
    let ctx = page_ctx("inflight").await;
    let state = ctx.state();
    let (view, _nonce, auth) = ctx.open_page("main");
    let events = ssh_status_sink(&ctx.app);
    let sid = "ailink-ipc-inflight";
    let payload = connect_payload(ctx.port, sid);
    // 占住会话表:建连停在与租约互斥的发布点,此时同址重载 → 必须撤销且
    // 不进入发布闭包(旧页绝不发 connected / 绝不返回成功建连)。
    let sessions = state.ssh.sessions.lock().await;
    let request = async {
        let state = ctx.state();
        nebula_invoke_with_page(
            ctx.app.clone(),
            state.inner(),
            "ssh:connectQuick".into(),
            payload,
            Some(auth),
        )
        .await
        .unwrap()
    };
    let invalidate = async {
        ctx.mock.wait_auths(1, 5000).await;
        let _ = ctx.reload(&view);
    };
    let (res, ()) = tokio::join!(request, invalidate);
    drop(sessions);
    assert_eq!(
        res["data"]["cancelled"],
        json!(true),
        "在途建连只能以取消失败收口: {res}"
    );
    wait_until(
        || {
            let sessions_empty = state
                .ssh
                .sessions
                .try_lock()
                .map(|s| !s.contains_key(sid))
                .unwrap_or(false);
            let pending_empty = state
                .ssh
                .pending
                .try_lock()
                .map(|p| p.is_empty())
                .unwrap_or(false);
            sessions_empty && pending_empty
        },
        "会话表与在途表清空",
    )
    .await;
    ctx.mock.wait_clients(0, 3000).await;
    assert!(
        !events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["sessionId"] == sid && e["state"] == "connected"),
        "过时页面绝不发 connected"
    );
    assert!(!state.log_hosts.lock().unwrap().contains_key(sid));
    assert!(state.ssh.latency_probes.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&ctx.dir);
}

/// 多 WebView 隔离 + 元数据清理范围:main 视图同址重载只回收 main 的 AI 会话
/// 并清其 log_hosts;aux 视图 AI、终端与 batch 不受影响;旧凭据迟到请求被拒,
/// 新代同 SID 不被旧代清理/旧断开误伤。
#[tokio::test]
async fn page_reclaim_is_scoped_to_view_and_clears_only_reclaimed_metadata() {
    let ctx = page_ctx("scope").await;
    let state = ctx.state();
    let (main_view, _main_nonce, main_auth) = ctx.open_page("main");
    let (_aux_view, _aux_nonce, aux_auth) = ctx.open_page("aux");
    let events = ssh_status_sink(&ctx.app);
    for (sid, page) in [
        ("ailink-main-1", Some(main_auth.clone())),
        ("ailink-main-2", Some(main_auth.clone())),
        ("term-main-1", None),
        ("batch-main-1", None),
    ] {
        let res = page_invoke(
            &ctx,
            "ssh:connectQuick",
            connect_payload(ctx.port, sid),
            page,
        )
        .await;
        assert_eq!(res["ok"], json!(true), "建连失败 {sid}: {res}");
    }
    let res = page_invoke(
        &ctx,
        "ssh:connectQuick",
        connect_payload(ctx.port, "ailink-aux-1"),
        Some(aux_auth.clone()),
    )
    .await;
    assert_eq!(res["ok"], json!(true), "aux 建连失败: {res}");
    ctx.mock.wait_clients(5, 3000).await;
    {
        let hosts = state.log_hosts.lock().unwrap();
        assert!(
            !hosts.contains_key("ailink-main-1"),
            "AiLink 不写 log_hosts"
        );
        assert!(!hosts.contains_key("ailink-aux-1"));
        assert!(hosts.contains_key("term-main-1"), "终端仍写 log_hosts");
        assert!(hosts.contains_key("batch-main-1"), "batch 仍写 log_hosts");
    }
    // 历史残留 AI 元数据:页面回收必须按被回收 SID 清掉。
    for sid in ["ailink-main-1", "ailink-main-2", "ailink-aux-1"] {
        state.log_hosts.lock().unwrap().insert(
            sid.to_string(),
            HostMeta {
                name: "ai".into(),
                userhost: "u@h".into(),
            },
        );
    }
    let new_nonce = ctx.reload(&main_view);
    wait_until(
        || {
            let done = state
                .ssh
                .sessions
                .try_lock()
                .map(|s| {
                    !s.contains_key("ailink-main-1")
                        && !s.contains_key("ailink-main-2")
                        && s.contains_key("ailink-aux-1")
                })
                .unwrap_or(false);
            let hosts = state.log_hosts.lock().unwrap();
            done && !hosts.contains_key("ailink-main-1")
                && !hosts.contains_key("ailink-main-2")
                && hosts.contains_key("ailink-aux-1")
        },
        "main AI 会话与元数据被定向回收",
    )
    .await;
    ctx.mock.wait_clients(3, 3000).await;
    {
        let sessions = state.ssh.sessions.lock().await;
        assert!(sessions.contains_key("ailink-aux-1"), "aux 视图不受影响");
        assert!(sessions.contains_key("term-main-1"), "终端会话不受影响");
        assert!(sessions.contains_key("batch-main-1"), "batch 会话不受影响");
    }
    {
        let hosts = state.log_hosts.lock().unwrap();
        assert!(hosts.contains_key("ailink-aux-1"), "aux 元数据不得被误清");
        assert!(hosts.contains_key("term-main-1"));
        assert!(hosts.contains_key("batch-main-1"));
    }
    // 新代同 SID 建连。
    let fresh_main = PageAuth::new(
        ctx.lease.clone(),
        ctx.lease.verify(&main_view, &new_nonce).unwrap(),
    );
    let res = page_invoke(
        &ctx,
        "ssh:connectQuick",
        connect_payload(ctx.port, "ailink-main-1"),
        Some(fresh_main.clone()),
    )
    .await;
    assert_eq!(res["ok"], json!(true), "新代建连失败: {res}");
    ctx.mock.wait_clients(4, 3000).await;
    // 旧页凭据迟到断开/建连:都拒绝,不误伤新代同 SID 会话。
    let stale_disc = page_invoke(
        &ctx,
        "ssh:disconnect",
        json!({"sessionId": "ailink-main-1"}),
        Some(main_auth.clone()),
    )
    .await;
    assert_eq!(stale_disc["ok"], json!(false));
    assert!(state
        .ssh
        .sessions
        .lock()
        .await
        .contains_key("ailink-main-1"));
    let late = page_invoke(
        &ctx,
        "ssh:connectQuick",
        connect_payload(ctx.port, "ailink-late"),
        Some(main_auth),
    )
    .await;
    assert_eq!(late["ok"], json!(false));
    assert_eq!(ctx.mock.clients(), 4, "旧凭据迟到建连不得产生 TCP");
    assert!(
        !events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["sessionId"] == "ailink-late"),
        "被拒的过时建连不得产生任何状态事件"
    );
    // 新页凭据定向断开同 SID:只撤新一代。
    let disc = page_invoke(
        &ctx,
        "ssh:disconnect",
        json!({"sessionId": "ailink-main-1"}),
        Some(fresh_main),
    )
    .await;
    assert_eq!(disc["ok"], json!(true), "新页断开失败: {disc}");
    ctx.mock.wait_clients(3, 3000).await;
    assert!(!state
        .ssh
        .sessions
        .lock()
        .await
        .contains_key("ailink-main-1"));
    // 收尾:通过真实 IPC 断开剩余会话(停终端 monitor)。
    for sid in ["term-main-1", "batch-main-1"] {
        let res = page_invoke(&ctx, "ssh:disconnect", json!({"sessionId": sid}), None).await;
        assert_eq!(res["ok"], json!(true));
    }
    let res = page_invoke(
        &ctx,
        "ssh:disconnect",
        json!({"sessionId": "ailink-aux-1"}),
        Some(aux_auth),
    )
    .await;
    assert_eq!(res["ok"], json!(true));
    ctx.mock.wait_clients(0, 3000).await;
    let _ = std::fs::remove_dir_all(&ctx.dir);
}

/// AiLink `ssh:disconnect` 必须经真实入口 `commands::authorize_page` 验签后走
/// `commands::ssh::dispatch` 释放会话/TCP/探活/页绑定：
/// ① 当前合法页带 nonce 断开成功且服务端资源全归零；
/// ② 旧页/缺 nonce 在入口报 `document_lease_stale`/`document_lease_missing` 且不误断新代；
/// ③ 终端与 batch 无 nonce 仍正常断开（不被识别为 AiLink）。
///
/// 修复前 `is_ai_link_request` 未纳入 `ssh:disconnect`，入口对 AiLink 断开返回
/// `Ok(None)`，dispatch 随即以 `PAGE_AUTH_REQUIRED_MSG` 拒绝——即本用例的 RED。
#[tokio::test]
async fn ssh_disconnect_through_entry_requires_current_page_and_releases() {
    let ctx = page_ctx("disconnect").await;
    let state = ctx.state();
    let (view, nonce, _) = ctx.open_page("main");

    // 建 AiLink 会话（经入口拿凭据）、终端与 batch 会话。
    let sid_ai = "ailink-disc-1";
    let ai_payload = connect_payload(ctx.port, sid_ai);
    let ai_auth = crate::commands::authorize_page(
        &ctx.lease,
        "main",
        Some(&nonce),
        "ssh:connectQuick",
        &ai_payload,
    )
    .unwrap()
    .expect("当前合法页建连凭据");
    let res = page_invoke(&ctx, "ssh:connectQuick", ai_payload, Some(ai_auth)).await;
    assert_eq!(res["ok"], json!(true), "AiLink 建连失败: {res}");
    for sid in ["term-disc-1", "batch-disc-1"] {
        let res = page_invoke(
            &ctx,
            "ssh:connectQuick",
            connect_payload(ctx.port, sid),
            None,
        )
        .await;
        assert_eq!(res["ok"], json!(true), "会话建连失败 {sid}: {res}");
    }
    ctx.mock.wait_clients(3, 3000).await;

    // ① 当前合法页带 nonce 断开 AiLink：入口必须验签出凭据（修复前返回 None 被拒）。
    let disc_payload = json!({ "sessionId": sid_ai });
    let page = crate::commands::authorize_page(
        &ctx.lease,
        "main",
        Some(&nonce),
        "ssh:disconnect",
        &disc_payload,
    )
    .unwrap();
    assert!(page.is_some(), "当前合法页 ssh:disconnect 必须取得租约凭据");
    let res = page_invoke(&ctx, "ssh:disconnect", disc_payload.clone(), page).await;
    assert_eq!(res["ok"], json!(true), "当前页断 AiLink 失败: {res}");
    assert!(
        !state.ssh.sessions.lock().await.contains_key(sid_ai),
        "会话未摘除"
    );
    assert!(!state.ssh.has_live_or_pending(sid_ai).await, "页绑定仍存活");
    assert!(
        !state
            .ssh
            .latency_probes
            .lock()
            .unwrap()
            .contains_key(sid_ai),
        "探活未停"
    );
    ctx.mock.wait_clients(2, 3000).await;

    // ② 旧页/缺 nonce：入口有界拒绝，且不误断新代同 SID 会话。
    let new_nonce = ctx.reload(&view);
    let ai_payload2 = connect_payload(ctx.port, sid_ai);
    let ai_auth2 = crate::commands::authorize_page(
        &ctx.lease,
        "main",
        Some(&new_nonce),
        "ssh:connectQuick",
        &ai_payload2,
    )
    .unwrap()
    .expect("新代建连凭据");
    let res = page_invoke(&ctx, "ssh:connectQuick", ai_payload2, Some(ai_auth2)).await;
    assert_eq!(res["ok"], json!(true), "新代建连失败: {res}");
    ctx.mock.wait_clients(3, 3000).await;

    let stale = crate::commands::authorize_page(
        &ctx.lease,
        "main",
        Some(&nonce),
        "ssh:disconnect",
        &disc_payload,
    )
    .err()
    .expect("旧页 nonce 必须被入口拒绝");
    assert_eq!(stale.code(), "document_lease_stale");
    let missing =
        crate::commands::authorize_page(&ctx.lease, "main", None, "ssh:disconnect", &disc_payload)
            .err()
            .expect("缺 nonce 必须被入口拒绝");
    assert_eq!(missing.code(), "document_lease_missing");
    assert!(
        state.ssh.sessions.lock().await.contains_key(sid_ai),
        "旧页/缺证断开不得误伤新代"
    );

    // 新页凭据定向断开新代。
    let page2 = crate::commands::authorize_page(
        &ctx.lease,
        "main",
        Some(&new_nonce),
        "ssh:disconnect",
        &disc_payload,
    )
    .unwrap()
    .expect("新代断开凭据");
    let res = page_invoke(&ctx, "ssh:disconnect", disc_payload.clone(), Some(page2)).await;
    assert_eq!(res["ok"], json!(true), "新代断开失败: {res}");
    assert!(!state.ssh.sessions.lock().await.contains_key(sid_ai));
    ctx.mock.wait_clients(2, 3000).await;

    // ③ 终端与 batch 无 nonce 正常断开，且不被识别为 AiLink（入口零查证）。
    for sid in ["term-disc-1", "batch-disc-1"] {
        let p = json!({ "sessionId": sid });
        assert!(
            crate::commands::authorize_page(&ctx.lease, "main", None, "ssh:disconnect", &p)
                .unwrap()
                .is_none(),
            "终端/batch 不应查租约 {sid}"
        );
        let res = page_invoke(&ctx, "ssh:disconnect", p, None).await;
        assert_eq!(res["ok"], json!(true), "终端/batch 断开失败 {sid}: {res}");
    }
    ctx.mock.wait_clients(0, 3000).await;
    let _ = std::fs::remove_dir_all(&ctx.dir);
}

/// B2 回归:建连发布后立刻被对端踢断(非用户取消、非页面换代,lifecycle token == false),
/// `ssh:connectQuick` 必须返回错误信封(`ok: false`),绝不能误报 `cancelled: true`。
#[tokio::test]
async fn post_connect_immediate_drop_returns_error_not_cancelled() {
    let ctx = page_ctx("drop-immediate").await;
    let state = ctx.state();
    let (_view, nonce, _) = ctx.open_page("main");
    let sid = "ailink-drop-immediate";
    let payload = connect_payload(ctx.port, sid);
    let auth = crate::commands::authorize_page(
        &ctx.lease,
        "main",
        Some(&nonce),
        "ssh:connectQuick",
        &payload,
    )
    .unwrap()
    .expect("当前页建连凭据");

    // 占住 activation 锁:让 connect_verified 完成发布并停在命令层激活检查之前。
    let lifecycle = state.connection_lifecycle(sid);
    let hold = lifecycle.activation.lock().await;
    let app = ctx.app.clone();
    let req = tokio::spawn(async move {
        let state = app.state::<AppState>();
        nebula_invoke_with_page(
            app.clone(),
            state.inner(),
            "ssh:connectQuick".into(),
            payload,
            Some(auth),
        )
        .await
        .unwrap()
    });
    // 等待会话发布且首个探活通道落地(以便 mock 拿到 server handle 可踢断)
    ctx.mock.wait_opens(1, 3000).await;
    ctx.mock.kick().await;
    // 等底层传输断开被感知
    wait_until(
        || {
            state
                .ssh
                .sessions
                .try_lock()
                .map(|s| s.get(sid).is_none_or(|sess| !sess.is_transport_alive()))
                .unwrap_or(false)
        },
        "传输断开",
    )
    .await;
    drop(hold);
    let res = tokio::time::timeout(std::time::Duration::from_secs(5), req)
        .await
        .expect("connectQuick 应及时返回")
        .unwrap();
    assert_eq!(res["ok"], json!(false), "建连后立即掉线不得返回 ok: {res}");
    assert!(
        res["data"]["cancelled"].is_null(),
        "建连后立即掉线绝不能误报 cancelled: true: {res}"
    );
    assert!(
        res["error"]
            .as_str()
            .unwrap_or("")
            .contains("连接建立后立即断开"),
        "错误文案应说明建连后立即断开: {res}"
    );
    ctx.mock.wait_clients(0, 3000).await;
    let _ = std::fs::remove_dir_all(&ctx.dir);
}
