//! `document_lease` 确定性重放与入口信号判定。
//!
//! 把三端原生入口信号（`on_navigation` / `on_web_resource_request` / `on_page_load`）
//! 抽象成事件序列，逐条重放 AC2 要求的交错与失败序列，断言：
//! 旧/无凭据通过 = 0、跨视图误撤 = 0、最新成功文档能授权、导航无循环。
//!
//! 平台不变量（锁版 wry 0.55.1 / tauri 2.11.6）：
//! - 后发导航会取代尚未提交的先前导航（WebView2 `NavigationStarting` + `SetCancel`、
//!   WK `decidePolicyForNavigationAction`、WebKitGTK `decide-policy`），被取代的响应
//!   即使送达 webview 也不会成为活动文档；
//! - `on_navigation` 只给 URL，没有导航 id / 主框架标记；`on_web_resource_request`
//!   的请求同样没有导航 id —— 所以凭据按「导航代」签发（预留票据时定死），同一代的
//!   文档响应幂等重发同一份凭据，绝不因到达顺序给旧代补签。

use super::*;
use std::sync::{Arc, Mutex};
use tauri::http::{HeaderMap, HeaderValue};
use tauri::Url;

// ── 原生请求头夹具：取自 WebKitGTK 2.50.6 实测（probe）与 Chromium/WebView2 语义 ──

const GTK_UA: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15";

/// WebKitGTK 主文档导航：`Accept: text/html...` + `Upgrade-Insecure-Requests: 1`（无 Referer）
fn gtk_document_headers() -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert(
        "accept",
        HeaderValue::from_static("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
    );
    h.insert("upgrade-insecure-requests", HeaderValue::from_static("1"));
    h.insert("user-agent", HeaderValue::from_str(GTK_UA).unwrap());
    h
}

/// WebKitGTK 的 fetch（即使 JS 伪造 `Accept: text/html`）：有 Referer、没有 UIR
fn gtk_forged_fetch_headers() -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert(
        "accept",
        HeaderValue::from_static("text/html,application/xhtml+xml"),
    );
    h.insert("referer", HeaderValue::from_static("tauri://localhost"));
    h.insert("user-agent", HeaderValue::from_str(GTK_UA).unwrap());
    h
}

/// WebView2/Chromium 主文档导航
fn chromium_document_headers() -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert("sec-fetch-dest", HeaderValue::from_static("document"));
    h.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
    h.insert("upgrade-insecure-requests", HeaderValue::from_static("1"));
    h
}

/// WebView2/Chromium 的 fetch（Sec-Fetch-Dest: empty）
fn chromium_fetch_headers() -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert("sec-fetch-dest", HeaderValue::from_static("empty"));
    h.insert("sec-fetch-mode", HeaderValue::from_static("cors"));
    h
}

/// WebView2/Chromium 的子框架导航
fn chromium_iframe_headers() -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert("sec-fetch-dest", HeaderValue::from_static("iframe"));
    h.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
    h
}

const ENTRY: &str = "tauri://localhost/index.html";
const ENTRY_ROOT: &str = "tauri://localhost";

fn url(s: &str) -> Url {
    Url::parse(s).expect("test url")
}

// ── 重放驱动：模拟原生入口 → 响应 → 页面对象 ────────────────────────────────

#[derive(Debug, Clone)]
struct Page {
    /// 这份文档从响应体里读到的 pageNonce（没有凭据时 None）
    nonce: Option<String>,
    /// 响应的 HTTP 状态码（403 = 原生侧拒绝交付）
    status: u16,
    /// 该响应所属导航是否仍是最近一次开始的导航（false = 已被取代，webview 丢弃）
    live: bool,
}

struct Replay {
    lease: Arc<DocumentLease>,
    invalidations: Arc<Mutex<Vec<Invalidation>>>,
    /// 最近一次开始的导航序号；每次 begin_navigation 成功 +1
    nav_seq: u64,
}

impl Replay {
    fn new() -> Self {
        let lease = Arc::new(DocumentLease::new());
        let invalidations = Arc::new(Mutex::new(Vec::new()));
        let sink = invalidations.clone();
        lease.subscribe(move |inv| sink.lock().unwrap().push(inv.clone()));
        Self {
            lease,
            invalidations,
            nav_seq: 0,
        }
    }

    fn view(&self, label: &str) -> ViewRef {
        self.lease.register_view(label)
    }

    /// 原生入口 `on_navigation`：返回 true=放行，false=取消导航
    fn navigate(&mut self, view: &ViewRef, target: &str) -> bool {
        let trusted = is_trusted_entry_url(&url(target));
        let allowed = self.lease.begin_navigation(view, trusted);
        if allowed && trusted {
            self.nav_seq += 1;
        }
        allowed
    }

    /// 原生响应入口 `on_web_resource_request`：按请求头分类并（可能）注入凭据。
    /// `nav_seq` 为该请求所属导航的序号（用来标记响应是否已被取代）。
    fn document_response(
        &self,
        view: &ViewRef,
        headers: &HeaderMap,
        path: &str,
        nav_seq: u64,
    ) -> Page {
        let kind = classify_entry_request("GET", path, headers);
        match kind {
            EntryRequest::Document => match self.lease.deliver_document(view) {
                Delivery::Issued { nonce, .. } => Page {
                    nonce: Some(nonce),
                    status: 200,
                    live: nav_seq == self.nav_seq,
                },
                Delivery::Refused(_) => Page {
                    nonce: None,
                    status: 403,
                    live: false,
                },
            },
            // 子框架请求：原生侧直接拒绝（403），不注入；普通 fetch 照常返回无凭据 HTML
            EntryRequest::NonDocument if is_subframe_request(headers) => Page {
                nonce: None,
                status: 403,
                live: false,
            },
            _ => Page {
                nonce: None,
                status: 200,
                live: false,
            },
        }
    }

    /// 页面发起 IPC 校验：拿自己从文档里读到的凭据去 verify
    fn verify_page(&self, view: &ViewRef, page: &Page) -> Result<PageLease, LeaseError> {
        match page.nonce.as_deref() {
            Some(n) => self.lease.verify(view, n),
            None => Err(LeaseError::MissingNonce),
        }
    }

    fn take_invalidations(&self) -> Vec<Invalidation> {
        std::mem::take(&mut *self.invalidations.lock().unwrap())
    }
}

// ── 首载 ────────────────────────────────────────────────────────────────────

#[test]
fn first_load_delivers_credential_and_authorizes() {
    let mut r = Replay::new();
    let v = r.view("main");
    assert!(r.navigate(&v, ENTRY), "本地入口导航必须放行");
    let page = r.document_response(&v, &gtk_document_headers(), "/index.html", r.nav_seq);
    assert_eq!(page.status, 200);
    assert!(page.nonce.is_some(), "首载文档必须随响应拿到凭据");

    let lease = r.verify_page(&v, &page).expect("首载文档必须能授权");
    assert_eq!(lease.generation(), 1, "首个导航代从 1 开始");
    assert_eq!(lease.instance(), v.instance());
    assert_eq!(lease.label(), "main");
    assert!(r.lease.with_current(&lease, |cur| cur.generation()).is_ok());
    assert_eq!(r.take_invalidations(), vec![], "首载不该触发失效通知");
}

#[test]
fn first_load_without_navigation_reservation_refuses_delivery() {
    // 没经过原生入口（无票据）的文档请求：拒绝交付，不发任何凭据
    let r = Replay::new();
    let v = r.view("main");
    let page = r.document_response(&v, &gtk_document_headers(), "/index.html", 0);
    assert_eq!(page.status, 403);
    assert!(page.nonce.is_none());
    assert_eq!(r.verify_page(&v, &page), Err(LeaseError::MissingNonce));
    assert_eq!(r.lease.current(&v), None);
}

// ── 无效凭据不改代 ──────────────────────────────────────────────────────────

#[test]
fn invalid_verify_never_bumps_generation_or_revokes_current_document() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY);
    let page = r.document_response(&v, &gtk_document_headers(), "/index.html", r.nav_seq);
    let good = page.nonce.clone().unwrap();
    let lease = r.verify_page(&v, &page).unwrap();

    assert_eq!(
        r.lease.verify(&v, "not-the-nonce"),
        Err(LeaseError::BadNonce)
    );
    assert_eq!(r.lease.verify(&v, ""), Err(LeaseError::MissingNonce));
    let other = ViewRef::new(v.instance() + 99, "main");
    assert_eq!(r.lease.verify(&other, &good), Err(LeaseError::UnknownView));
    let wrong_label = ViewRef::new(v.instance(), "other");
    assert_eq!(
        r.lease.verify(&wrong_label, &good),
        Err(LeaseError::LabelMismatch)
    );

    // 无效校验后：代不变、当前文档仍可授权、无失效通知
    assert_eq!(r.lease.current(&v), Some(lease.clone()));
    assert_eq!(r.verify_page(&v, &page), Ok(lease));
    assert_eq!(r.take_invalidations(), vec![]);
}

// ── 同址连续刷新 ────────────────────────────────────────────────────────────

#[test]
fn repeated_same_url_reload_revokes_previous_and_authorizes_latest() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY_ROOT);
    let first = r.document_response(&v, &gtk_document_headers(), "", r.nav_seq);
    let mut prev_lease = r.verify_page(&v, &first).unwrap();

    for round in 2..=6u64 {
        assert!(r.navigate(&v, ENTRY_ROOT), "同址刷新是可信入口导航");
        let inv = r.take_invalidations();
        assert_eq!(inv.len(), 1, "换代必须同步通知一次");
        assert_eq!(inv[0].reason, InvalidationReason::Superseded);
        assert_eq!(inv[0].generation, prev_lease.generation());
        // 旧凭据立刻失效（换代同步完成，不依赖任何后续回调）
        assert!(r.verify_page(&v, &first).is_err());
        assert!(r.lease.verify(&v, first.nonce.as_deref().unwrap()).is_err());
        assert_eq!(
            r.lease.with_current(&prev_lease, |l| l.generation()),
            Err(LeaseError::StaleDocument)
        );
        assert_eq!(r.lease.current(&v), None, "新文档交付前当前文档为空");

        let page = r.document_response(&v, &gtk_document_headers(), "", r.nav_seq);
        assert_eq!(page.status, 200);
        assert_ne!(page.nonce, first.nonce, "每次导航的凭据必须唯一");
        let lease = r.verify_page(&v, &page).expect("最新成功文档必须能授权");
        assert_eq!(lease.generation(), round);
        prev_lease = lease;
        assert_eq!(
            r.lease.verify(&v, first.nonce.as_deref().unwrap()),
            Err(LeaseError::BadNonce)
        );
    }
}

// ── Windows：A 开始 → B 开始 → A 完成/失败 → B 完成 ─────────────────────────

#[test]
fn windows_interleaving_a_start_b_start_a_finish_b_finish() {
    let mut r = Replay::new();
    let v = r.view("main");
    // 初始文档（旧页，从未调用过 IPC）
    r.navigate(&v, ENTRY_ROOT);
    let old = r.document_response(&v, &chromium_document_headers(), "/", r.nav_seq);
    let old_lease = r.verify_page(&v, &old).unwrap();
    r.take_invalidations();

    // A 开始
    let nav_a = r.nav_seq + 1;
    assert!(r.navigate(&v, ENTRY_ROOT));
    assert_eq!(r.take_invalidations().len(), 1, "A 开始即撤销旧页");
    // B 开始（A 尚未交付响应）
    let nav_b = r.nav_seq + 1;
    assert!(r.navigate(&v, ENTRY_ROOT));
    assert_eq!(
        r.take_invalidations(),
        vec![],
        "A 没有交付过文档，换代无额外失效通知"
    );

    // A 的响应迟到：属于被取代的导航（live=false），webview 丢弃它
    let late_a = r.document_response(&v, &chromium_document_headers(), "/", nav_a);
    assert!(!late_a.live);
    // B 的响应（最新导航）
    let page_b = r.document_response(&v, &chromium_document_headers(), "/", nav_b);
    assert!(page_b.live);
    assert_eq!(page_b.status, 200);
    // 「A 完成 / 失败」：load-finished / load-failed 事件不参与认领
    // （DocumentLease 没有 Finished 入口；此处仅说明平台事件不会改状态）
    let lease_b = r.verify_page(&v, &page_b).expect("最新成功文档必须能授权");
    assert!(lease_b.generation() > old_lease.generation());

    // 旧页零 IPC 记录也照样失效；迟到响应不产生第二份有效凭据
    assert!(r.verify_page(&v, &old).is_err());
    assert_eq!(
        late_a.nonce, page_b.nonce,
        "迟到响应只会拿到同一代的同一份凭据，不会多出一份"
    );
    assert!(r
        .lease
        .with_current(&old_lease, |l| l.generation())
        .is_err());
    assert_eq!(
        r.lease.with_current(&lease_b, |l| l.generation()),
        Ok(lease_b.generation())
    );
}

#[test]
fn windows_late_response_arriving_after_live_document_does_not_revoke_it() {
    // 反序：A 被取代，但 B 的响应先到、A 的响应后到（tokio 调度乱序）
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY_ROOT);
    let nav_a = r.nav_seq + 1;
    r.navigate(&v, ENTRY_ROOT);
    let nav_b = r.nav_seq + 1;
    r.navigate(&v, ENTRY_ROOT);
    let page_b = r.document_response(&v, &chromium_document_headers(), "/", nav_b);
    let lease_b = r.verify_page(&v, &page_b).unwrap();
    let late_a = r.document_response(&v, &chromium_document_headers(), "/", nav_a);
    assert!(!late_a.live);
    assert_eq!(late_a.nonce, page_b.nonce);
    // 幂等重发：不换代、不失效、B 仍可授权
    assert_eq!(r.take_invalidations(), vec![]);
    assert_eq!(r.verify_page(&v, &page_b), Ok(lease_b.clone()));
    assert_eq!(r.lease.current(&v), Some(lease_b));
}

// ── 重放 / 子框架 / 非文档请求 ──────────────────────────────────────────────

#[test]
fn replay_and_fetch_requests_never_receive_a_credential() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY);
    let page = r.document_response(&v, &gtk_document_headers(), "/index.html", r.nav_seq);
    let lease = r.verify_page(&v, &page).unwrap();
    r.take_invalidations();

    // WebKitGTK：JS 伪造 Accept: text/html 的 fetch（无 UIR、有 Referer）→ 不注入
    let forged = r.document_response(&v, &gtk_forged_fetch_headers(), "/index.html", r.nav_seq);
    assert!(forged.nonce.is_none());
    assert!(r.verify_page(&v, &forged).is_err());
    // Chromium：fetch（Sec-Fetch-Dest: empty）
    let fetch = r.document_response(&v, &chromium_fetch_headers(), "/index.html", r.nav_seq);
    assert!(fetch.nonce.is_none());
    // 子框架（Sec-Fetch-Dest: iframe）→ 拒绝交付，且不动当前文档
    let frame = r.document_response(&v, &chromium_iframe_headers(), "/index.html", r.nav_seq);
    assert_eq!(frame.status, 403);
    assert!(frame.nonce.is_none());
    assert_eq!(r.take_invalidations(), vec![]);
    assert_eq!(r.lease.current(&v), Some(lease.clone()));
    assert_eq!(
        r.lease.with_current(&lease, |l| l.generation()),
        Ok(lease.generation())
    );
    // 非入口路径（子资源）不参与凭据判定
    assert_eq!(
        classify_entry_request("GET", "/app.js", &gtk_document_headers()),
        EntryRequest::NotEntry
    );
    // 重复交付（缓存重放同一导航代）不会产生第二份凭据
    let dup = r.document_response(&v, &gtk_document_headers(), "/index.html", r.nav_seq);
    assert_eq!(dup.nonce, page.nonce, "同一代重放只重发同一份凭据");
    assert_eq!(r.verify_page(&v, &dup), Ok(lease));
}

#[test]
fn frame_blocking_csp_is_part_of_the_delivered_policy() {
    // 子框架在引擎层就被响应头挡住（WebKitGTK 2.50.6 实测：加了该响应头后 iframe
    // 既不触发 decide-policy 也不发起请求），因此不会走到原生入口触发换代。
    assert!(FRAME_BLOCK_CSP.contains("frame-src 'none'"));
    assert!(FRAME_BLOCK_CSP.contains("child-src 'none'"));
    assert_eq!(ENTRY_DOCUMENT_CACHE_CONTROL, "no-store");
}

// ── 销毁 / 复用 label ───────────────────────────────────────────────────────

#[test]
fn destroy_and_label_reuse_never_inherits_the_old_credential() {
    let mut r = Replay::new();
    let v1 = r.view("main");
    r.navigate(&v1, ENTRY);
    let p1 = r.document_response(&v1, &gtk_document_headers(), "/index.html", r.nav_seq);
    let n1 = p1.nonce.clone().unwrap();
    let lease1 = r.verify_page(&v1, &p1).unwrap();
    r.take_invalidations();

    r.lease.destroy_view(v1.instance());
    let inv = r.take_invalidations();
    assert_eq!(inv.len(), 1);
    assert_eq!(inv[0].reason, InvalidationReason::Destroyed);
    assert_eq!(inv[0].generation, lease1.generation());
    assert_eq!(r.lease.verify(&v1, &n1), Err(LeaseError::UnknownView));
    assert_eq!(
        r.lease.with_current(&lease1, |l| l.generation()),
        Err(LeaseError::StaleDocument)
    );
    assert_eq!(r.lease.current(&v1), None);
    assert_eq!(r.lease.view_for_label("main"), None);

    // 同 label 新窗口：全新实例号，旧凭据/旧 ViewRef 一律无效
    let v2 = r.view("main");
    assert_ne!(v2.instance(), v1.instance(), "复用 label 必须分配新实例");
    assert_eq!(r.lease.verify(&v1, &n1), Err(LeaseError::UnknownView));
    assert!(r.navigate(&v2, ENTRY));
    let p2 = r.document_response(&v2, &gtk_document_headers(), "/index.html", r.nav_seq);
    assert_ne!(p2.nonce.as_deref(), Some(n1.as_str()));
    let lease2 = r.verify_page(&v2, &p2).unwrap();
    assert_eq!(lease2.instance(), v2.instance());
    assert!(lease2.generation() > lease1.generation());
    assert_eq!(r.lease.verify(&v2, &n1), Err(LeaseError::BadNonce));
}

#[test]
fn registering_same_label_again_retires_the_previous_instance_synchronously() {
    let mut r = Replay::new();
    let v1 = r.view("main");
    r.navigate(&v1, ENTRY);
    let p1 = r.document_response(&v1, &gtk_document_headers(), "/index.html", r.nav_seq);
    let lease1 = r.verify_page(&v1, &p1).unwrap();
    r.take_invalidations();

    let v2 = r.lease.register_view("main");
    let inv = r.take_invalidations();
    assert_eq!(inv.len(), 1, "重复开窗必须同步让前一个同 label 实例失效");
    assert_eq!(inv[0].reason, InvalidationReason::Destroyed);
    assert_eq!(inv[0].view.instance(), v1.instance());
    assert_ne!(v1.instance(), v2.instance());
    assert_eq!(
        r.lease.with_current(&lease1, |l| l.generation()),
        Err(LeaseError::StaleDocument)
    );
    assert_eq!(r.lease.view_for_label("main"), Some(v2));
}

// ── 两个视图：隔离，不误撤 ─────────────────────────────────────────────────

#[test]
fn two_views_never_revoke_each_other() {
    let mut r = Replay::new();
    let a = r.view("main");
    let b = r.view("preview");
    assert_ne!(a.instance(), b.instance());

    r.navigate(&a, ENTRY);
    let pa = r.document_response(&a, &gtk_document_headers(), "/index.html", r.nav_seq);
    let lease_a = r.verify_page(&a, &pa).unwrap();
    r.navigate(&b, ENTRY);
    let pb = r.document_response(&b, &gtk_document_headers(), "/index.html", r.nav_seq);
    let lease_b = r.verify_page(&b, &pb).unwrap();
    r.take_invalidations();

    // A 换代：只撤 A，B 不受影响（跨视图误撤 = 0）
    r.navigate(&a, ENTRY);
    let inv = r.take_invalidations();
    assert_eq!(inv.len(), 1);
    assert_eq!(inv[0].view.instance(), a.instance());
    assert!(r.verify_page(&a, &pa).is_err());
    assert_eq!(r.verify_page(&b, &pb), Ok(lease_b.clone()));
    assert_eq!(
        r.lease.with_current(&lease_b, |l| l.generation()),
        Ok(lease_b.generation())
    );
    assert_eq!(
        r.lease.with_current(&lease_a, |l| l.generation()),
        Err(LeaseError::StaleDocument)
    );

    // 跨视图凭据不通用
    let pa2 = r.document_response(&a, &gtk_document_headers(), "/index.html", r.nav_seq);
    let na2 = pa2.nonce.clone().unwrap();
    assert!(r.lease.verify(&b, &na2).is_err(), "A 的凭据不能授权 B");
    assert!(
        r.lease.verify(&a, pb.nonce.as_deref().unwrap()).is_err(),
        "B 的凭据不能授权 A"
    );

    // 销毁 B 不影响 A
    r.lease.destroy_view(b.instance());
    let inv = r.take_invalidations();
    assert_eq!(inv.len(), 1);
    assert_eq!(inv[0].view.instance(), b.instance());
    let lease_a2 = r.verify_page(&a, &pa2).expect("A 仍可授权");
    assert_eq!(
        r.lease.with_current(&lease_a2, |l| l.generation()),
        Ok(lease_a2.generation())
    );
}

// ── WK / GTK 失败序列 ───────────────────────────────────────────────────────

#[test]
fn gtk_failure_sequence_load_fails_then_reload_recovers() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY_ROOT);
    let ok = r.document_response(&v, &gtk_document_headers(), "", r.nav_seq);
    let lease = r.verify_page(&v, &ok).unwrap();
    r.take_invalidations();

    // 刷新：原生入口先同步撤销前代，随后响应失败（没有任何文档交付）
    assert!(r.navigate(&v, ENTRY_ROOT));
    assert_eq!(r.take_invalidations().len(), 1);
    assert!(
        r.verify_page(&v, &ok).is_err(),
        "失败的刷新不得让旧页继续授权"
    );
    assert_eq!(r.lease.current(&v), None);
    assert_eq!(
        r.lease.with_current(&lease, |l| l.generation()),
        Err(LeaseError::StaleDocument)
    );

    // 可恢复重载：再刷新一次，响应到达后新页可用
    assert!(r.navigate(&v, ENTRY_ROOT));
    let again = r.document_response(&v, &gtk_document_headers(), "", r.nav_seq);
    let lease2 = r.verify_page(&v, &again).expect("恢复重载后必须能授权");
    assert!(lease2.generation() > lease.generation());
    assert!(r.verify_page(&v, &ok).is_err());
}

#[test]
fn wk_failure_sequence_external_navigation_denied_without_revocation() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY);
    let page = r.document_response(&v, &gtk_document_headers(), "/index.html", r.nav_seq);
    let lease = r.verify_page(&v, &page).unwrap();
    r.take_invalidations();

    // 外链/非入口导航：取消，不改代、不撤当前文档（不是入口导航，没有新文档）
    assert!(!r.navigate(&v, "https://example.com/"), "外链必须被取消");
    assert!(
        !r.navigate(&v, "tauri://localhost/app.js"),
        "非入口路径必须被取消"
    );
    assert!(
        !r.navigate(&v, "javascript:alert(1)"),
        "javascript: 必须被取消"
    );
    assert_eq!(
        r.take_invalidations(),
        vec![],
        "被取消的导航不得误撤当前文档"
    );
    assert_eq!(r.verify_page(&v, &page), Ok(lease.clone()));
    assert_eq!(r.lease.current(&v), Some(lease));
    // 导航无循环：被取消的导航不预留新代
    assert_eq!(r.nav_seq, 1);
}

#[test]
fn same_document_fragment_navigation_does_not_revoke_current_lease() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY);
    let page = r.document_response(&v, &gtk_document_headers(), "/index.html", r.nav_seq);
    let lease = r.verify_page(&v, &page).unwrap();
    r.take_invalidations();

    for frag in [
        "tauri://localhost/#top",
        "tauri://localhost/index.html#sec-1",
        "http://tauri.localhost/#",
    ] {
        assert!(
            !r.navigate(&v, frag),
            "同文档 #fragment 导航不得作为换代入口放行: {frag}"
        );
    }
    assert_eq!(
        r.take_invalidations(),
        vec![],
        "fragment 导航不得撤销当前主文档或 AI 连接"
    );
    assert_eq!(r.verify_page(&v, &page), Ok(lease.clone()));
    assert_eq!(r.lease.current(&v), Some(lease));
    assert_eq!(r.nav_seq, 1);
}

#[test]
fn denied_navigation_before_first_load_leaves_no_credential_and_no_generation() {
    let mut r = Replay::new();
    let v = r.view("main");
    assert!(!r.navigate(&v, "https://evil.example/"));
    assert_eq!(r.nav_seq, 0);
    let page = r.document_response(&v, &gtk_document_headers(), "/index.html", 0);
    assert_eq!(page.status, 403, "没经过可信入口的加载不得交付凭据");
    assert_eq!(r.lease.current(&v), None);
}

// ── with_current 线性化与重入保护 ──────────────────────────────────────────

#[test]
fn with_current_rejects_reentrant_use_instead_of_deadlocking() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY);
    let page = r.document_response(&v, &gtk_document_headers(), "/index.html", r.nav_seq);
    let lease = r.verify_page(&v, &page).unwrap();
    let nonce = page.nonce.clone().unwrap();

    let inner = r.lease.with_current(&lease, |_| {
        // 闭包内再次访问租约：必须被拒绝而不是死锁
        (r.lease.verify(&v, &nonce), r.lease.current(&v))
    });
    let (verify_inside, current_inside) = inner.expect("外层闭包应执行");
    assert_eq!(verify_inside, Err(LeaseError::Reentrant));
    assert_eq!(current_inside, None);
    // 闭包外一切正常
    assert_eq!(r.verify_page(&v, &page), Ok(lease));
}

#[test]
fn invalidation_callbacks_run_synchronously_and_may_read_the_new_state() {
    let lease = Arc::new(DocumentLease::new());
    let seen: Arc<Mutex<Vec<(u64, bool)>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let l2 = lease.clone();
    lease.subscribe(move |inv| {
        let current = l2.current(&inv.view).is_some();
        sink.lock().unwrap().push((inv.generation, current));
    });
    let v = lease.register_view("main");
    lease.begin_navigation(&v, true);
    let first = match lease.deliver_document(&v) {
        Delivery::Issued {
            nonce, generation, ..
        } => (nonce, generation),
        other => panic!("expected issued, got {:?}", other),
    };
    assert!(lease.verify(&v, &first.0).is_ok());
    // 同步通知：begin_navigation 返回时回调已经跑完，且看到的是失效后的状态
    lease.begin_navigation(&v, true);
    let events = seen.lock().unwrap().clone();
    assert_eq!(events, vec![(first.1, false)]);
}

// ── 入口 URL / 请求分类 / 注入 ─────────────────────────────────────────────

#[test]
fn trusted_entry_url_covers_the_three_platform_entry_forms() {
    for ok in [
        "tauri://localhost",
        "tauri://localhost/",
        "tauri://localhost/index.html",
        "tauri://localhost/?ui-contract",
        "http://tauri.localhost/",
        "http://tauri.localhost",
        "https://tauri.localhost/index.html",
    ] {
        assert!(is_trusted_entry_url(&url(ok)), "应视为可信入口: {}", ok);
    }
    for bad in [
        "tauri://localhost/#section",
        "tauri://localhost/index.html#",
        "http://tauri.localhost/#top",
        "tauri://localhost/app.js",
        "tauri://localhost/nebula-shim.js",
        "tauri://localhost/../etc/passwd",
        "http://localhost:1420/",
        "https://example.com/",
        "https://tauri.localhost.evil.com/",
        "file:///index.html",
        "javascript:alert(1)",
        "about:blank",
        "data:text/html,<h1>x</h1>",
    ] {
        assert!(
            !is_trusted_entry_url(&url(bad)),
            "不得视为可信入口: {}",
            bad
        );
    }
}

#[test]
fn entry_request_classification_matches_platform_signals() {
    assert_eq!(
        classify_entry_request("GET", "/index.html", &gtk_document_headers()),
        EntryRequest::Document
    );
    assert_eq!(
        classify_entry_request("GET", "", &gtk_document_headers()),
        EntryRequest::Document
    );
    assert_eq!(
        classify_entry_request("GET", "/", &gtk_document_headers()),
        EntryRequest::Document
    );
    assert_eq!(
        classify_entry_request("GET", "/index.html", &gtk_forged_fetch_headers()),
        EntryRequest::NonDocument
    );
    assert_eq!(
        classify_entry_request("GET", "/", &chromium_document_headers()),
        EntryRequest::Document
    );
    assert_eq!(
        classify_entry_request("GET", "/", &chromium_fetch_headers()),
        EntryRequest::NonDocument
    );
    assert_eq!(
        classify_entry_request("GET", "/", &chromium_iframe_headers()),
        EntryRequest::NonDocument
    );
    assert_eq!(
        classify_entry_request("POST", "/index.html", &gtk_document_headers()),
        EntryRequest::NotEntry
    );
    assert_eq!(
        classify_entry_request("GET", "/app.js", &gtk_document_headers()),
        EntryRequest::NotEntry
    );
    assert_eq!(
        classify_entry_request("GET", "/index.html", &HeaderMap::new()),
        EntryRequest::NonDocument
    );
}

#[test]
fn inject_page_nonce_places_meta_before_any_script() {
    let html = "<!doctype html>\n<html>\n<head>\n  <meta charset=\"UTF-8\" />\n  <script src=\"./nebula-shim.js\"></script>\n</head><body></body></html>";
    let out = inject_page_nonce(html, "abc123").expect("must inject");
    let meta_at = out.find("nebula-page-nonce").expect("meta present");
    let head_at = out.find("<head>").unwrap();
    let script_at = out.find("<script").unwrap();
    assert!(
        meta_at > head_at && meta_at < script_at,
        "凭据必须在任何脚本之前可读"
    );
    assert!(out.contains("content=\"abc123\""));
    assert_eq!(
        inject_page_nonce("<html><body>no head</body></html>", "x"),
        None
    );
}

// ── AiLink 有界失败 ─────────────────────────────────────────────────────────

#[test]
fn ai_link_requests_are_identified_without_touching_other_channels() {
    let j = |v: serde_json::Value| v;
    assert!(is_ai_link_request(
        "ssh:connect",
        &j(serde_json::json!({"sessionId": "ailink-1"}))
    ));
    assert!(is_ai_link_request(
        "ssh:connect",
        &j(serde_json::json!({"sessionId": "x", "kind": "ailink"}))
    ));
    assert!(is_ai_link_request(
        "ssh:connectQuick",
        &j(serde_json::json!({"sessionId": "ailink-2"}))
    ));
    // ssh:disconnect 与建连同口径：仅 AiLink（前缀 kind），终端/batch 保持 false。
    assert!(is_ai_link_request(
        "ssh:disconnect",
        &j(serde_json::json!({"sessionId": "ailink-3"}))
    ));
    assert!(is_ai_link_request(
        "ssh:disconnect",
        &j(serde_json::json!({"sessionId": "x", "kind": "ailink"}))
    ));
    assert!(!is_ai_link_request(
        "ssh:disconnect",
        &j(serde_json::json!({"sessionId": "term-1"}))
    ));
    assert!(!is_ai_link_request(
        "ssh:disconnect",
        &j(serde_json::json!({"sessionId": "batch-1"}))
    ));
    assert!(!is_ai_link_request(
        "ssh:connect",
        &j(serde_json::json!({"sessionId": "term-1"}))
    ));
    assert!(!is_ai_link_request(
        "ssh:connect",
        &j(serde_json::json!({"sessionId": "batch-1"}))
    ));
    assert!(!is_ai_link_request(
        "settings:get",
        &j(serde_json::json!({"sessionId": "ailink-1"}))
    ));
    assert!(!is_ai_link_request(
        "ai:chat",
        &j(serde_json::json!({"sessionId": "ailink-1"}))
    ));
    // 有界失败文案：确定性、可读、不含凭据
    let msg = LeaseError::MissingNonce.message();
    assert!(!msg.is_empty());
    assert_eq!(LeaseError::MissingNonce.code(), "document_lease_missing");
    assert_eq!(LeaseError::BadNonce.code(), "document_lease_stale");
    assert_eq!(LeaseError::StaleDocument.code(), "document_lease_stale");
}

// ── 原生响应入口 apply_entry_response：真实生产路径 ─────────────────────────

const INDEX_HTML: &str = "<!doctype html>\n<html lang=\"zh-CN\">\n<head>\n  <meta charset=\"UTF-8\" />\n  <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'\" />\n  <title>NebulaShell</title>\n  <script type=\"module\" src=\"./app.js\"></script>\n</head>\n<body><div id=\"app\"></div></body>\n</html>\n";

fn asset_response(
    content_type: &str,
    body: &str,
) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
    let mut resp = tauri::http::Response::new(std::borrow::Cow::Owned(body.as_bytes().to_vec()));
    resp.headers_mut()
        .insert("content-type", HeaderValue::from_str(content_type).unwrap());
    resp
}

fn body_text(resp: &tauri::http::Response<std::borrow::Cow<'static, [u8]>>) -> String {
    String::from_utf8(resp.body().to_vec()).unwrap()
}

fn nonce_in(resp: &tauri::http::Response<std::borrow::Cow<'static, [u8]>>) -> Option<String> {
    let body = body_text(resp);
    let key = "name=\"nebula-page-nonce\" content=\"";
    let start = body.find(key)? + key.len();
    let end = start + body[start..].find('"')?;
    Some(body[start..end].to_string())
}

#[test]
fn apply_entry_response_injects_credential_into_the_main_document_only() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY);

    // 子资源原样放行
    let mut js = asset_response("application/javascript", "console.log('app')");
    apply_entry_response(
        &r.lease,
        &v,
        "GET",
        "/app.js",
        &gtk_document_headers(),
        &mut js,
    );
    assert_eq!(js.status(), 200);
    assert_eq!(body_text(&js), "console.log('app')");
    assert!(js.headers().get("content-security-policy").is_none());

    // 主文档：注入凭据 + 子框架封锁 CSP + no-store
    let mut doc = asset_response("text/html", INDEX_HTML);
    apply_entry_response(
        &r.lease,
        &v,
        "GET",
        "/index.html",
        &gtk_document_headers(),
        &mut doc,
    );
    assert_eq!(doc.status(), 200);
    let nonce = nonce_in(&doc).expect("主文档响应必须带凭据 meta");
    assert_eq!(
        doc.headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok()),
        Some(FRAME_BLOCK_CSP)
    );
    assert_eq!(
        doc.headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let body = body_text(&doc);
    assert!(
        body.find("nebula-page-nonce").unwrap() < body.find("<script").unwrap(),
        "凭据先于脚本"
    );
    assert!(
        body.contains(INDEX_HTML.split("<title>").nth(1).unwrap()),
        "原始文档内容不被破坏"
    );

    let lease = r.lease.verify(&v, &nonce).expect("注入的凭据必须能授权");
    assert_eq!(lease.generation(), 1);

    // 同址刷新：旧凭据失效，新文档可用
    r.navigate(&v, ENTRY);
    let mut doc2 = asset_response("text/html", INDEX_HTML);
    apply_entry_response(
        &r.lease,
        &v,
        "GET",
        "/index.html",
        &gtk_document_headers(),
        &mut doc2,
    );
    let nonce2 = nonce_in(&doc2).unwrap();
    assert_ne!(nonce, nonce2);
    assert_eq!(r.lease.verify(&v, &nonce), Err(LeaseError::BadNonce));
    let lease2 = r.lease.verify(&v, &nonce2).expect("新文档必须能授权");
    assert!(lease2.generation() > lease.generation());
    assert!(r.lease.with_current(&lease, |l| l.generation()).is_err());
    assert!(r.lease.with_current(&lease2, |l| l.generation()).is_ok());
}

#[test]
fn apply_entry_response_refuses_subframe_and_serves_fetch_without_credential() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY);
    let mut doc = asset_response("text/html", INDEX_HTML);
    apply_entry_response(&r.lease, &v, "GET", "/", &gtk_document_headers(), &mut doc);
    let nonce = nonce_in(&doc).unwrap();
    let lease = r.lease.verify(&v, &nonce).unwrap();

    // 子框架（WebView2 语义）→ 403，且不动当前文档
    let mut frame = asset_response("text/html", INDEX_HTML);
    apply_entry_response(
        &r.lease,
        &v,
        "GET",
        "/index.html",
        &chromium_iframe_headers(),
        &mut frame,
    );
    assert_eq!(frame.status(), 403);
    assert!(nonce_in(&frame).is_none());
    assert_eq!(r.lease.verify(&v, &nonce), Ok(lease.clone()));

    // fetch（WebKitGTK 伪造 Accept）→ 200 无凭据
    let mut fetch = asset_response("text/html", INDEX_HTML);
    apply_entry_response(
        &r.lease,
        &v,
        "GET",
        "/index.html",
        &gtk_forged_fetch_headers(),
        &mut fetch,
    );
    assert_eq!(fetch.status(), 200);
    assert!(nonce_in(&fetch).is_none());
    assert_eq!(r.lease.verify(&v, &nonce), Ok(lease));

    // 没有预留导航代的主文档请求（直接打开/重放）→ 403
    let fresh = Replay::new();
    let fv = fresh.view("main");
    let mut replay = asset_response("text/html", INDEX_HTML);
    apply_entry_response(
        &fresh.lease,
        &fv,
        "GET",
        "/index.html",
        &gtk_document_headers(),
        &mut replay,
    );
    assert_eq!(replay.status(), 403);
    assert!(nonce_in(&replay).is_none());
}

#[test]
fn apply_entry_response_fails_closed_when_document_is_not_html() {
    let mut r = Replay::new();
    let v = r.view("main");
    r.navigate(&v, ENTRY);
    let mut resp = asset_response("application/json", "{}");
    apply_entry_response(
        &r.lease,
        &v,
        "GET",
        "/index.html",
        &gtk_document_headers(),
        &mut resp,
    );
    assert_eq!(resp.status(), 403, "入口路径的非 HTML 响应不得交付凭据");
    assert_eq!(r.lease.current(&v), None);
}
