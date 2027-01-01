// 端口转发单规则代次连接跟踪器与并发限流器（全异步首轮 poll 排空屏障，绝不阻塞 Tokio worker 线程）。
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};

use super::{next_rule_generation, DEFAULT_MAX_CONNS_PER_RULE};

/// 单条转发规则（单一代次）下所有活跃连接的任务句柄表、取消信号与并发限流器。
/// - `closed` 与 `handles` 同锁：`cancel_all` 置位后拒绝任何新连接，
///   且 `insert` 严格先于连接任务内 `ConnGuard::drop` 的 `remove`，杜绝孤儿句柄泄漏。
/// - `first_poll` / `first_poll_drained`（Tokio 异步 `Notify`，零阻塞 `Condvar`）同步关闭与业务
///   future 的首次 poll：不与 `state` 嵌套持锁，也不在 `fut.poll()` 或跨 `.await` 期间持锁；
///   `cancel_all_and_drain().await` 返回前保证既无新的首次 poll 能进入，也无已放行的首次 poll 仍在途。
/// - `permits` 覆盖建连（TCP/SOCKS5 握手/SSH 开通道）到双向转发结束的完整生命周期；
///   `ConnGuard::drop` 释放许可并扣减 `live_tasks`。
pub(crate) struct ConnTracker {
    generation: u64,
    #[cfg(test)]
    max_conns: usize,
    next: AtomicU64,
    live_tasks: AtomicUsize,
    closed_flag: AtomicBool,
    cancelled: Notify,
    permits: Arc<Semaphore>,
    pub(super) state: Mutex<ConnState>,
    first_poll: Mutex<FirstPollState>,
    first_poll_drained: Notify,
    #[cfg(test)]
    before_first_poll_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl Default for ConnTracker {
    fn default() -> Self {
        Self::new(next_rule_generation(), DEFAULT_MAX_CONNS_PER_RULE)
    }
}

#[derive(Default)]
pub(super) struct ConnState {
    pub(super) closed: bool,
    handles: HashMap<u64, tokio::task::AbortHandle>,
}

#[derive(Default)]
struct FirstPollState {
    closed: bool,
    in_flight: usize,
}

struct FirstPollGuard<'a> {
    tracker: &'a ConnTracker,
}

impl Drop for FirstPollGuard<'_> {
    fn drop(&mut self) {
        let drained = {
            let mut fp = self
                .tracker
                .first_poll
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            fp.in_flight -= 1;
            fp.in_flight == 0
        };
        if drained {
            self.tracker.first_poll_drained.notify_waiters();
        }
    }
}

/// 仅对业务 future 的首次 poll 施加关闭同步闸门；后续 poll 零额外开销。
/// `fut` 在本函数退出、取消或 panic 时先于外层 `ConnGuard` 析构，且全程不持互斥锁运行业务或跨 `.await`。
async fn run_with_first_poll_gate<Fut>(tracker: Arc<ConnTracker>, fut: Fut)
where
    Fut: std::future::Future<Output = ()>,
{
    tokio::pin!(fut);
    let mut started = false;
    std::future::poll_fn(|cx| {
        if !started {
            #[cfg(test)]
            tracker.run_before_first_poll_hook();
            let Some(gate) = tracker.try_enter_first_poll() else {
                return std::task::Poll::Ready(());
            };
            started = true;
            let res = fut.as_mut().poll(cx);
            drop(gate);
            return res;
        }
        fut.as_mut().poll(cx)
    })
    .await;
}

struct ConnGuard {
    tracker: Arc<ConnTracker>,
    id: u64,
    _permit: Option<OwnedSemaphorePermit>,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.tracker
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .handles
            .remove(&self.id);
        self.tracker.live_tasks.fetch_sub(1, Ordering::Release);
        // `_permit` 紧随其后自动 drop，归还信号量许可。
    }
}

impl ConnTracker {
    pub(crate) fn new(generation: u64, max_conns: usize) -> Self {
        let cap = max_conns.max(1);
        Self {
            generation,
            #[cfg(test)]
            max_conns: cap,
            next: AtomicU64::new(0),
            live_tasks: AtomicUsize::new(0),
            closed_flag: AtomicBool::new(false),
            cancelled: Notify::new(),
            permits: Arc::new(Semaphore::new(cap)),
            state: Mutex::new(ConnState::default()),
            first_poll: Mutex::new(FirstPollState::default()),
            first_poll_drained: Notify::new(),
            #[cfg(test)]
            before_first_poll_hook: Mutex::new(None),
        }
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.closed_flag.load(Ordering::Acquire)
    }

    pub(crate) fn has_in_flight_first_polls(&self) -> bool {
        self.first_poll
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .in_flight
            > 0
    }

    fn try_enter_first_poll(&self) -> Option<FirstPollGuard<'_>> {
        let mut fp = self.first_poll.lock().unwrap_or_else(|e| e.into_inner());
        if fp.closed || self.is_closed() {
            return None;
        }
        fp.in_flight += 1;
        drop(fp);
        Some(FirstPollGuard { tracker: self })
    }

    #[cfg(test)]
    pub(super) fn set_before_first_poll_hook<F>(&self, hook: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
        *self
            .before_first_poll_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(hook));
    }

    #[cfg(test)]
    fn run_before_first_poll_hook(&self) {
        let hook = self
            .before_first_poll_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(hook) = hook {
            hook();
        }
    }

    pub(crate) async fn cancelled(&self) {
        let notified = self.cancelled.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_closed() {
            return;
        }
        notified.await;
    }

    /// 等待一个可用并发许可；若规则已停止则立即返回 `None`。
    pub(crate) async fn acquire_permit(&self) -> Option<OwnedSemaphorePermit> {
        if self.is_closed() {
            return None;
        }
        match self.permits.clone().acquire_owned().await {
            Ok(permit) => {
                if self.is_closed() {
                    drop(permit);
                    None
                } else {
                    Some(permit)
                }
            }
            Err(_) => None,
        }
    }

    /// 在已持 `state` 锁且确认未关闭的前提下登记并启动受跟踪任务。
    fn spawn_registered_locked<F, Fut>(
        self: &Arc<Self>,
        mut state: std::sync::MutexGuard<'_, ConnState>,
        permit: OwnedSemaphorePermit,
        make_fut: F,
    ) where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (start_tx, start_rx) = tokio::sync::oneshot::channel::<(Fut, ConnGuard)>();
        let tracker_for_gate = self.clone();
        let handle = tokio::spawn(async move {
            let Ok((fut, guard)) = start_rx.await else {
                return;
            };
            run_with_first_poll_gate(tracker_for_gate, fut).await;
            drop(guard);
        });
        self.live_tasks.fetch_add(1, Ordering::AcqRel);
        state.handles.insert(id, handle.abort_handle());
        drop(state);

        let guard = ConnGuard {
            tracker: self.clone(),
            id,
            _permit: Some(permit),
        };
        let fut = make_fut();
        if let Err((fut, guard)) = start_tx.send((fut, guard)) {
            drop(fut);
            drop(guard);
        }
    }

    /// 持已有并发许可启动受跟踪任务；若 tracker 已关闭则丢弃任务与许可并返回 `false`。
    pub(crate) fn spawn_tracked_with_permit<F>(
        self: &Arc<Self>,
        permit: OwnedSemaphorePermit,
        fut: F,
    ) -> bool
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed {
            drop(state);
            drop(fut);
            drop(permit);
            return false;
        }
        self.spawn_registered_locked(state, permit, move || fut);
        true
    }

    /// 非阻塞尝试占用一个并发许可并原子登记+启动任务（供 SSH 事件循环中的远程转发回调使用，
    /// 绝不阻塞 `server_channel_open_forwarded_tcpip`）。
    /// 当 tracker 已关闭或并发已满时返回 `false`，不调用 `make_fut`。
    pub(crate) fn try_spawn_with<F, Fut>(self: &Arc<Self>, make_fut: F) -> bool
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed {
            return false;
        }
        let Ok(permit) = self.permits.clone().try_acquire_owned() else {
            return false;
        };
        self.spawn_registered_locked(state, permit, make_fut);
        true
    }

    #[cfg(test)]
    pub(super) fn spawn_tracked<F>(self: &Arc<Self>, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let _ = self.try_spawn_with(|| fut);
    }

    /// 同步关闭跟踪器、封锁后续首次 poll 入口并 abort 全部在途连接句柄（不阻塞任何工作线程）。
    pub(crate) fn cancel_all(&self) {
        let handles: Vec<tokio::task::AbortHandle> = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.closed = true;
            self.closed_flag.store(true, Ordering::Release);
            state.handles.drain().map(|(_, h)| h).collect()
        };
        {
            let mut fp = self.first_poll.lock().unwrap_or_else(|e| e.into_inner());
            fp.closed = true;
        }
        self.permits.close();
        self.cancelled.notify_waiters();
        for h in handles {
            h.abort();
        }
    }

    /// 异步等待所有在关闭前已放行的在途首次 poll 退出（绝不阻塞 OS/Tokio 线程）。
    pub(crate) async fn wait_first_polls_drained(&self) {
        loop {
            let notified = self.first_poll_drained.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut fp = self.first_poll.lock().unwrap_or_else(|e| e.into_inner());
                fp.closed = true;
                if fp.in_flight == 0 {
                    return;
                }
            }
            notified.await;
        }
    }

    /// 关闭跟踪器并异步等待所有已放行的首次 poll 排空，确保返回后不再有新连接发起。
    #[cfg(test)]
    pub(crate) async fn cancel_all_and_drain(&self) {
        self.cancel_all();
        self.wait_first_polls_drained().await;
    }

    pub(crate) fn active(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .handles
            .len()
    }

    pub(crate) fn available_permits(&self) -> usize {
        self.permits.available_permits()
    }

    #[cfg(test)]
    pub(super) fn live_tasks(&self) -> usize {
        self.live_tasks.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub(super) fn max_conns(&self) -> usize {
        self.max_conns
    }
}
