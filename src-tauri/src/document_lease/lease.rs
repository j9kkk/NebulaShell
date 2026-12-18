//! 状态机：视图实例 → 当前代 → 导航票据 → 当前文档 → 只读租约。
//!
//! 全部临界区都是短同步操作，锁不跨 await；`with_current` 的闭包在锁内执行并带重入保护。

use super::*;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

type Subscriber = Arc<dyn Fn(&Invalidation) + Send + Sync + 'static>;

struct Ticket {
    generation: Generation,
    nonce: String,
}

struct Document {
    generation: Generation,
    nonce: String,
}

struct ViewState {
    view: ViewRef,
    /// 最近一次可信入口导航预留的代；0 = 尚未导航。
    generation: Generation,
    /// 尚未交付文档响应的导航票据（一次性）。
    ticket: Option<Ticket>,
    /// 当前已交付凭据的主文档。
    document: Option<Document>,
}

struct Inner {
    next_instance: ViewInstanceId,
    next_generation: Generation,
    next_subscription: SubscriptionId,
    views: HashMap<ViewInstanceId, ViewState>,
    labels: HashMap<String, ViewInstanceId>,
    subs: Vec<(SubscriptionId, Subscriber)>,
}

pub struct DocumentLease {
    inner: Mutex<Inner>,
}

impl Default for DocumentLease {
    fn default() -> Self {
        Self::new()
    }
}

impl DocumentLease {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                next_instance: 1,
                next_generation: 0,
                next_subscription: 1,
                views: HashMap::new(),
                labels: HashMap::new(),
                subs: Vec::new(),
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn notify(&self, invalidations: &[Invalidation]) {
        if invalidations.is_empty() {
            return;
        }
        let subs: Vec<Subscriber> = self.lock().subs.iter().map(|(_, cb)| cb.clone()).collect();
        for invalidation in invalidations {
            for cb in &subs {
                cb(invalidation);
            }
        }
    }

    /// 为新窗口分配视图实例；同 label 的旧实例（若还活着）同步失效。
    pub fn register_view(&self, label: &str) -> ViewRef {
        let (view, pending) = {
            let mut inner = self.lock();
            let mut pending = Vec::new();
            if let Some(old) = inner.labels.remove(label) {
                if let Some(state) = inner.views.remove(&old) {
                    if let Some(doc) = state.document {
                        pending.push(Invalidation {
                            view: state.view,
                            generation: doc.generation,
                            reason: InvalidationReason::Destroyed,
                        });
                    }
                }
            }
            let instance = inner.next_instance;
            inner.next_instance += 1;
            let view = ViewRef::new(instance, label);
            inner.views.insert(
                instance,
                ViewState {
                    view: view.clone(),
                    generation: 0,
                    ticket: None,
                    document: None,
                },
            );
            inner.labels.insert(label.to_string(), instance);
            (view, pending)
        };
        self.notify(&pending);
        view
    }

    /// 窗口销毁：撤销该实例的当前文档并同步通知（对已销毁实例是幂等的）。
    pub fn destroy_view(&self, instance: ViewInstanceId) {
        let pending = {
            let mut inner = self.lock();
            match inner.views.remove(&instance) {
                Some(state) => {
                    if inner.labels.get(state.view.label()) == Some(&instance) {
                        inner.labels.remove(state.view.label());
                    }
                    match state.document {
                        Some(doc) => vec![Invalidation {
                            view: state.view,
                            generation: doc.generation,
                            reason: InvalidationReason::Destroyed,
                        }],
                        None => Vec::new(),
                    }
                }
                None => Vec::new(),
            }
        };
        self.notify(&pending);
    }

    pub fn view_for_label(&self, label: &str) -> Option<ViewRef> {
        let inner = self.lock();
        inner
            .labels
            .get(label)
            .and_then(|instance| inner.views.get(instance))
            .map(|state| state.view.clone())
    }

    /// 原生 `on_navigation` 入口：返回 true 放行 / false 取消导航。
    ///
    /// - `trusted_entry == false`（外链、非入口路径、javascript: 等）：取消且**不改任何状态**；
    /// - `trusted_entry == true`：同步撤销此视图前代（同步失效通知）→ 分配新代 →
    ///   预留该代一次性导航票据（凭据在此定死）。
    pub fn begin_navigation(&self, view: &ViewRef, trusted_entry: bool) -> bool {
        if !trusted_entry || in_closure() {
            return false;
        }
        let (allowed, pending) = {
            let mut inner = self.lock();
            let next_generation = inner.next_generation + 1;
            let inner = &mut *inner;
            match inner.views.get_mut(&view.instance) {
                Some(state) if state.view.label == view.label => {
                    let mut pending = Vec::new();
                    if let Some(doc) = state.document.take() {
                        pending.push(Invalidation {
                            view: state.view.clone(),
                            generation: doc.generation,
                            reason: InvalidationReason::Superseded,
                        });
                    }
                    state.generation = next_generation;
                    state.ticket = Some(Ticket {
                        generation: next_generation,
                        nonce: mint_nonce(),
                    });
                    inner.next_generation = next_generation;
                    (true, pending)
                }
                _ => (false, Vec::new()),
            }
        };
        self.notify(&pending);
        allowed
    }

    /// 原生 `on_web_resource_request` 入口：为当前代的入口主文档响应交付凭据。
    pub fn deliver_document(&self, view: &ViewRef) -> Delivery {
        if in_closure() {
            return Delivery::Refused(Refusal::Reentrant);
        }
        let mut inner = self.lock();
        match inner.views.get_mut(&view.instance) {
            Some(state) if state.view.label == view.label => {
                if let Some(ticket) = state.ticket.take() {
                    state.document = Some(Document {
                        generation: ticket.generation,
                        nonce: ticket.nonce.clone(),
                    });
                    Delivery::Issued {
                        nonce: ticket.nonce,
                        generation: ticket.generation,
                        redelivered: false,
                    }
                } else if let Some(doc) = &state.document {
                    // 同一导航代的迟到/重复响应：幂等重发同一份凭据，不产生新凭据、不改代。
                    Delivery::Issued {
                        nonce: doc.nonce.clone(),
                        generation: doc.generation,
                        redelivered: true,
                    }
                } else {
                    Delivery::Refused(Refusal::NoDocumentGeneration)
                }
            }
            _ => Delivery::Refused(Refusal::UnknownView),
        }
    }

    /// 页面凭据校验：`(视图实例 + label, pageNonce) → PageLease`。无效不改代、不撤当前文档。
    pub fn verify(&self, view: &ViewRef, page_nonce: &str) -> Result<PageLease, LeaseError> {
        if in_closure() {
            return Err(LeaseError::Reentrant);
        }
        let inner = self.lock();
        let state = inner
            .views
            .get(&view.instance)
            .ok_or(LeaseError::UnknownView)?;
        if state.view.label != view.label {
            return Err(LeaseError::LabelMismatch);
        }
        if page_nonce.is_empty() {
            return Err(LeaseError::MissingNonce);
        }
        let doc = state.document.as_ref().ok_or(LeaseError::NoDocument)?;
        if !constant_time_eq(doc.nonce.as_bytes(), page_nonce.as_bytes()) {
            return Err(LeaseError::BadNonce);
        }
        Ok(PageLease {
            view: state.view.clone(),
            generation: doc.generation,
        })
    }

    /// 当前视图当前文档的租约（线性化读取）。
    pub fn current(&self, view: &ViewRef) -> Option<PageLease> {
        if in_closure() {
            return None;
        }
        let inner = self.lock();
        let state = inner.views.get(&view.instance)?;
        if state.view.label != view.label {
            return None;
        }
        state.document.as_ref().map(|doc| PageLease {
            view: state.view.clone(),
            generation: doc.generation,
        })
    }

    /// 可线性化「确认租约仍是当前文档并执行短同步闭包」：锁内执行，禁止重入/跨 await。
    pub fn with_current<R>(
        &self,
        lease: &PageLease,
        f: impl FnOnce(&PageLease) -> R,
    ) -> Result<R, LeaseError> {
        let _guard = ClosureGuard::enter().ok_or(LeaseError::Reentrant)?;
        let inner = self.lock();
        let state = inner
            .views
            .get(&lease.view.instance)
            .ok_or(LeaseError::StaleDocument)?;
        if state.view.label != lease.view.label {
            return Err(LeaseError::StaleDocument);
        }
        let doc = state.document.as_ref().ok_or(LeaseError::StaleDocument)?;
        if doc.generation != lease.generation {
            return Err(LeaseError::StaleDocument);
        }
        Ok(f(lease))
    }

    /// 订阅换代/销毁失效通知（同步回调，回调时旧租约已失效）。
    pub fn subscribe(&self, cb: impl Fn(&Invalidation) + Send + Sync + 'static) -> SubscriptionId {
        let mut inner = self.lock();
        let id = inner.next_subscription;
        inner.next_subscription += 1;
        inner.subs.push((id, Arc::new(cb)));
        id
    }

    pub fn unsubscribe(&self, id: SubscriptionId) {
        self.lock().subs.retain(|(sub_id, _)| *sub_id != id);
    }
}

fn mint_nonce() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 24];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    data_encoding::HEXLOWER.encode(&bytes)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
