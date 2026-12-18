//! 主文档身份租约（document_lease）。
//!
//! 目标：让「当前这个窗口里活着的主文档」拥有一份**只属于它这一次导航**的凭据，
//! 并且凭据只能随该次加载的主 HTML 响应交付 —— 不按 URL、不按到达顺序、不按自注册、
//! 不按 Finished、不按事后全局 eval 认领。
//!
//! ## 契约
//! - 装配层（`lib.rs`）在每个窗口创建前 `register_view(label)`，把视图实例号绑定到
//!   该窗口的原生钩子：`on_navigation` → [`DocumentLease::begin_navigation`]，
//!   `on_web_resource_request` → [`classify_entry_request`] + [`DocumentLease::deliver_document`]，
//!   窗口销毁事件 → [`DocumentLease::destroy_view`]。
//! - 每次**本地可信顶层入口**导航：同步撤销此视图前代（同步失效通知）→ 分配新代 →
//!   预留该代唯一的一次性导航票据（凭据在此时定死，不是回调时补签）。
//! - 该代的主 HTML 文档响应消费票据，凭据随响应体注入（`<meta name="nebula-page-nonce">`）
//!   并通过 [`DocumentLease::deliver_document`] 记为当前文档。同一代的后续文档响应只
//!   幂等重发同一份凭据（迟到/重复响应不会多出一份凭据，也不会撤销当前文档）。
//! - 页面拿到凭据后调 [`DocumentLease::verify`]（原生视图实例 + label + pageNonce）换取
//!   只读 [`PageLease`]；无效校验不改代、不撤当前文档。
//! - 下游（SSH 会话发布）用 [`DocumentLease::with_current`] 在短同步闭包里线性化地
//!   「确认租约仍是当前文档并执行发布」，订阅 [`Invalidation`] 做换代/销毁同步失效。
//!
//! ## 锁纪律
//! 内部只有一把 `std::sync::Mutex`，临界区全是短同步操作；`with_current` 的闭包在锁内
//! 执行（`FnOnce`，不能 await）。闭包内再访问租约会被 [`LeaseError::Reentrant`] 拒绝而
//! 不是死锁；失效通知在释放锁之后同步回调。
//!
//! ## 平台信号（锁版 tauri 2.11.6 / wry 0.55.1，详见 ARCHITECTURE.md 第 3 节）
//! - `on_navigation` 三端都只给 URL（WebView2 `NavigationStarting`、WK
//!   `decidePolicyForNavigationAction`、WebKitGTK `decide-policy`），没有导航 id、
//!   也没有主框架标记 ⇒ 导航代由本模块分配，不依赖平台身份。
//! - `on_web_resource_request` 只在 `tauri` 自定义协议生效，三端都能改写响应体与响应头。
//! - 「这是主文档请求」的判据：Chromium/WebView2 用 `Sec-Fetch-Dest: document`；
//!   WebKit（WK/GTK）没有 `Sec-Fetch-*`，用 `Upgrade-Insecure-Requests`（Fetch 规范里的
//!   forbidden header，页面 JS 不可伪造）。实测见 `document_lease/tests.rs` 夹具。
//! - 子框架：交付的文档响应头带 [`FRAME_BLOCK_CSP`]，引擎在原生入口之前就拦掉 iframe
//!   （WebKitGTK 2.50.6 实测：既不触发 decide-policy 也不发起请求）；即使某端漏掉，
//!   `Sec-Fetch-Dest: iframe` 的请求也会被 [`Delivery::Refused`] 拒绝。

use std::cell::Cell;

mod entry;
mod lease;
mod window;

pub use entry::{
    apply_entry_response, classify_entry_request, inject_page_nonce, is_ai_link_request,
    is_subframe_request, is_trusted_entry_url,
};
pub use lease::DocumentLease;
pub use window::assemble_main_window;

pub type ViewInstanceId = u64;
pub type Generation = u64;
pub type SubscriptionId = u64;

/// 交付给主文档的响应头：禁止任何子框架（iframe/object/embed）。
pub const FRAME_BLOCK_CSP: &str = "frame-src 'none'; child-src 'none'";
/// 入口文档响应头：凭据文档不进缓存（禁缓存/重放）。
pub const ENTRY_DOCUMENT_CACHE_CONTROL: &str = "no-store";
/// 注入到主文档 `<head>` 之后的凭据 meta 名。
pub const PAGE_NONCE_META: &str = "nebula-page-nonce";

thread_local! {
    static IN_CLOSURE: Cell<bool> = const { Cell::new(false) };
}

fn in_closure() -> bool {
    IN_CLOSURE.with(|c| c.get())
}

struct ClosureGuard;

impl ClosureGuard {
    fn enter() -> Option<Self> {
        if in_closure() {
            return None;
        }
        IN_CLOSURE.with(|c| c.set(true));
        Some(Self)
    }
}

impl Drop for ClosureGuard {
    fn drop(&mut self) {
        IN_CLOSURE.with(|c| c.set(false));
    }
}

/// 原生视图身份：创建期分配的实例号 + 窗口 label。
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ViewRef {
    instance: ViewInstanceId,
    label: String,
}

impl ViewRef {
    pub fn new(instance: ViewInstanceId, label: impl Into<String>) -> Self {
        Self {
            instance,
            label: label.into(),
        }
    }

    pub fn instance(&self) -> ViewInstanceId {
        self.instance
    }

    pub fn label(&self) -> &str {
        &self.label
    }
}

/// 只读租约：某个视图实例的某一代主文档。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PageLease {
    view: ViewRef,
    generation: Generation,
}

impl PageLease {
    pub fn view(&self) -> &ViewRef {
        &self.view
    }

    pub fn instance(&self) -> ViewInstanceId {
        self.view.instance
    }

    pub fn label(&self) -> &str {
        &self.view.label
    }

    pub fn generation(&self) -> Generation {
        self.generation
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LeaseError {
    UnknownView,
    LabelMismatch,
    MissingNonce,
    NoDocument,
    StaleDocument,
    BadNonce,
    Reentrant,
}

impl LeaseError {
    /// 稳定的机器码（有界失败信封用；不含任何凭据）。
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnknownView => "document_lease_unknown_view",
            Self::LabelMismatch => "document_lease_label_mismatch",
            Self::MissingNonce | Self::NoDocument => "document_lease_missing",
            Self::StaleDocument | Self::BadNonce => "document_lease_stale",
            Self::Reentrant => "document_lease_busy",
        }
    }

    /// 面向用户的有界失败文案：确定、可读、不泄露凭据。
    pub fn message(&self) -> &'static str {
        match self {
            Self::UnknownView | Self::LabelMismatch => "文档视图身份无效，已拒绝 AI 连接请求",
            Self::MissingNonce | Self::NoDocument => {
                "缺少文档凭据，已拒绝 AI 连接请求，请重新加载页面"
            }
            Self::StaleDocument | Self::BadNonce => {
                "文档凭据已失效，已拒绝 AI 连接请求，请重新加载页面"
            }
            Self::Reentrant => "文档租约重入访问，已拒绝",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InvalidationReason {
    /// 新的一次可信入口导航换代。
    Superseded,
    /// 视图销毁 / 同 label 被新实例顶替。
    Destroyed,
}

/// 换代/销毁同步失效通知：回调执行时旧租约已经失效（`with_current` 会拒绝）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Invalidation {
    pub view: ViewRef,
    pub generation: Generation,
    pub reason: InvalidationReason,
}

/// 原生入口请求分类结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryRequest {
    /// 不是入口文档请求（子资源、非 GET）。
    NotEntry,
    /// 入口主文档导航请求：可以交付凭据。
    Document,
    /// 入口路径但不是主文档导航（fetch / 子框架等）：不交付凭据。
    NonDocument,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    UnknownView,
    NotDocument,
    NoDocumentGeneration,
    Reentrant,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Delivery {
    Issued {
        nonce: String,
        generation: Generation,
        /// true = 同一导航代的幂等重发（迟到/重复响应），不是新凭据。
        redelivered: bool,
    },
    Refused(Refusal),
}

#[cfg(test)]
mod tests;
