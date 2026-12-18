// 主文档代次绑定:AI 链接建连的租约验签、发布屏障与页面失效同步回收。
//
// 背景:前端页面刷新/导航会丢掉连接池(`ai-links`),Rust 侧 `SshService` 却还活着。
// 上一代页面的 AI 会话没有主人(没人再发 exec,也没人再来 disconnect),旧页面迟到
// 的 IPC 也不能落进新一代页面的会话表。归属由原生主文档租约(`document_lease`)
// 决定,不再用全局页计数(它分不出同 URL 刷新前的旧文档)。
//
// 规则:
// - 只约束 `SessionKind::AiLink`(由 `PageAuth` 覆盖):终端会话跨页面保留, Batch
//   归任务自己管,二者不登记页面绑定、不查租约。
// - 首次登记、发布、撤销共用租约的同步短临界区:`with_current` 内完成「确认仍是
//   当前文档 + 登记/发布」;换代失效回调在租约释放后同步触发,取消该视图代次的
//   在途令牌、把已发布会话判死并同步强关 fd(零锁、不 await)。
// - 会话表摘除、探活/SFTP 缓存与 AppState 元数据(lifecycle/log_hosts/monitor)
//   由异步收口任务完成;按视图实例+代次+SID+epoch 定向清理,不误伤同 SID 新代。
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};

use crate::document_lease::{DocumentLease, LeaseError, PageLease, ViewInstanceId};

use super::session::{shut_down_session, PendingConnection, Session};
use super::SshService;

/// 租约已换代时 AI 建连被拒的统一文案。
pub const PAGE_STALE_MSG: &str = "连接已取消：页面已换代";
/// AI 通道缺少文档凭据时的有界失败文案。
pub const PAGE_AUTH_REQUIRED_MSG: &str = "缺少当前页面凭据，已拒绝 AI 连接请求";

/// 已验签的主文档租约:`DocumentLease` + 该视图当前代的只读 `PageLease`。
#[derive(Clone)]
pub struct PageAuth {
    lease: Arc<DocumentLease>,
    page: PageLease,
}

impl PageAuth {
    pub fn new(lease: Arc<DocumentLease>, page: PageLease) -> Self {
        Self { lease, page }
    }

    /// 视图实例 + 文档代次:登记、发布与定向断开/回收都按它归属。
    pub fn binding(&self) -> PageBinding {
        PageBinding {
            view_instance: self.page.instance(),
            generation: self.page.generation(),
        }
    }

    /// 确认该凭据仍是当前文档(同步、短临界区)。
    pub fn check_current(&self) -> Result<(), LeaseError> {
        self.with_current(|_| ())
    }

    /// 在线性化短临界区内执行同步动作;文档已被取代/销毁时返回
    /// `LeaseError::StaleDocument`,闭包不执行。
    pub fn with_current<R>(&self, f: impl FnOnce(&PageLease) -> R) -> Result<R, LeaseError> {
        self.lease.with_current(&self.page, f)
    }
}

/// 页面绑定标识:视图实例 + 主文档代次。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PageBinding {
    pub view_instance: ViewInstanceId,
    pub generation: u64,
}

/// 页面失效时被同步撤销的一条 AI 连接(在途令牌 + 可能已发布的会话)。
pub(crate) struct RevokedPageConn {
    pub(crate) session_id: String,
    pub(crate) token: Arc<PendingConnection>,
    /// 已发布会话;仅取消在途令牌时为 None。
    pub(crate) session: Option<Arc<Session>>,
}

struct PageEntry {
    binding: PageBinding,
    session_id: String,
    token: Weak<PendingConnection>,
    session: Weak<Session>,
}

/// 已验签 AI 建连的弱引用登记表(不延长会话/令牌寿命)。
#[derive(Default)]
pub(super) struct PageRegistry {
    next_id: u64,
    entries: HashMap<u64, PageEntry>,
}

impl PageRegistry {
    /// 令牌随建连结束被释放后,登记项自动可剪除。
    fn prune(&mut self) {
        self.entries.retain(|_, e| e.token.upgrade().is_some());
    }

    fn register(
        &mut self,
        binding: PageBinding,
        session_id: &str,
        token: &Arc<PendingConnection>,
    ) -> u64 {
        self.prune();
        let id = self.next_id;
        self.next_id += 1;
        self.entries.insert(
            id,
            PageEntry {
                binding,
                session_id: session_id.to_string(),
                token: Arc::downgrade(token),
                session: Weak::new(),
            },
        );
        id
    }

    fn bind_session(&mut self, id: u64, session: &Arc<Session>) {
        if let Some(entry) = self.entries.get_mut(&id) {
            entry.session = Arc::downgrade(session);
        }
    }

    /// 取出与 (视图实例, 代次 <= generation) 匹配的登记并强关;其余保留。
    fn revoke(&mut self, view_instance: ViewInstanceId, generation: u64) -> Vec<RevokedPageConn> {
        let mut kept = HashMap::with_capacity(self.entries.len());
        let mut revoked = Vec::new();
        for (id, entry) in self.entries.drain() {
            let Some(token) = entry.token.upgrade() else {
                continue; // 建连已结束,弱引用自动清理
            };
            let session = entry.session.upgrade();
            let matches = entry.binding.view_instance == view_instance
                && entry.binding.generation <= generation;
            if !matches {
                kept.insert(id, entry);
                continue;
            }
            token.cancel();
            if let Some(session) = &session {
                session.alive.store(false, Ordering::SeqCst);
                session.kill_transport();
            }
            revoked.push(RevokedPageConn {
                session_id: entry.session_id,
                token,
                session,
            });
        }
        self.entries = kept;
        revoked
    }
}

impl SshService {
    /// 首次登记(在 `with_current` 闭包内调用):把该代次的建连令牌挂进页面注册表。
    pub(super) fn register_page_connect(
        &self,
        binding: PageBinding,
        session_id: &str,
        token: &Arc<PendingConnection>,
    ) -> u64 {
        self.page_bindings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .register(binding, session_id, token)
    }

    /// 发布点登记(同一 `with_current` 闭包内):把已发布会话关联到登记项,
    /// 使随后的失效回调能同步停探活/强关它的 transport。
    pub(super) fn bind_page_session(&self, registration: u64, session: &Arc<Session>) {
        self.page_bindings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .bind_session(registration, session);
    }

    /// 页面失效(换代/销毁)时的**同步**撤销:取消在途令牌、判死已发布会话并
    /// 同步强关 TCP。零 await、零 tokio 锁;会话表/缓存收口交给异步任务。
    pub(crate) fn revoke_page(
        &self,
        view_instance: ViewInstanceId,
        generation: u64,
    ) -> Vec<RevokedPageConn> {
        self.page_bindings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .revoke(view_instance, generation)
    }

    /// 同步撤销后的异步收口:按代次摘除仍属于该次登记的 pending/会话行,
    /// 停该 epoch 的探活与 SFTP 缓存并优雅关闭;不触碰同 SID 的更新代次。
    pub(crate) async fn cleanup_revoked(&self, revoked: RevokedPageConn) {
        let RevokedPageConn {
            session_id,
            token,
            session,
        } = revoked;
        let mut pending = self.pending.lock().await;
        if pending
            .get(&session_id)
            .is_some_and(|current| Arc::ptr_eq(current, &token))
        {
            pending.remove(&session_id);
        }
        let mut sessions = self.sessions.lock().await;
        if let Some(session) = &session {
            if sessions
                .get(&session_id)
                .is_some_and(|current| Arc::ptr_eq(current, session))
            {
                sessions.remove(&session_id);
            }
        }
        let newer = sessions
            .get(&session_id)
            .is_some_and(|s| s.alive.load(Ordering::Acquire))
            || pending.contains_key(&session_id);
        drop(sessions);
        drop(pending);
        if let Some(session) = session {
            self.stop_latency_probe_for(&session_id, session.epoch);
            if !newer {
                crate::ai_tools::hostinfo::clear_session_cache(&session_id);
            }
            self.forget_sftp_for(&session_id, session.epoch).await;
            shut_down_session(session).await;
        }
    }

    /// 按页面绑定定向断开:只撤销该视图代次的 pending/会话,同 SID 新代不受
    /// 影响。返回被摘除会话的 epoch(供命令层/测试核对)。
    pub(crate) async fn disconnect_page(
        &self,
        session_id: &str,
        binding: PageBinding,
    ) -> Option<u64> {
        let mut pending = self.pending.lock().await;
        if pending
            .get(session_id)
            .is_some_and(|t| t.page_binding() == Some(binding))
        {
            if let Some(token) = pending.remove(session_id) {
                token.cancel();
            }
        }
        let mut sessions = self.sessions.lock().await;
        let removed = sessions
            .get(session_id)
            .filter(|s| s.page == Some(binding))
            .cloned();
        if let Some(session) = &removed {
            sessions.remove(session_id);
            session.alive.store(false, Ordering::Relaxed);
            // 该代会话的建立令牌也持有命令层生命周期令牌:一并取消这一代。
            session.generation.cancel();
        }
        let newer = sessions
            .get(session_id)
            .is_some_and(|s| s.alive.load(Ordering::Acquire))
            || pending.contains_key(session_id);
        let epoch = removed.as_ref().map(|s| s.epoch);
        if let Some(epoch) = epoch {
            self.stop_latency_probe_for(session_id, epoch);
        }
        drop(sessions);
        drop(pending);
        if let Some(session) = removed {
            if !newer {
                crate::ai_tools::hostinfo::clear_session_cache(session_id);
            }
            let epoch = session.epoch;
            shut_down_session(session).await;
            self.forget_sftp_for(session_id, epoch).await;
        }
        epoch
    }

    /// 该 SID 是否仍有活跃会话或在途建连(用于判断元数据是否已被新代接管)。
    pub(crate) async fn has_live_or_pending(&self, session_id: &str) -> bool {
        if self.pending.lock().await.contains_key(session_id) {
            return true;
        }
        self.sessions
            .lock()
            .await
            .get(session_id)
            .is_some_and(|s| s.alive.load(Ordering::Acquire))
    }

    /// 生产固定 [`super::CONNECT_BUDGET`];单测调小以便观察超时收口。
    #[cfg(test)]
    pub(crate) fn set_connect_budget_for_test(&self, budget: std::time::Duration) {
        self.connect_budget_ms
            .store(budget.as_millis() as u64, Ordering::Relaxed);
    }
}
