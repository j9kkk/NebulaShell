use super::*;
use crate::ssh::AsyncReadWrite;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::oneshot;

async fn wait_for(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if pred() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    pred()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn try_spawn_with_full_capacity_skips_factory_and_recovers_on_release() {
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), 2));
    let (tx1, rx1) = oneshot::channel::<()>();
    let (tx2, rx2) = oneshot::channel::<()>();

    // 1. 两条路径各占 1 个并发许可至满载
    let p1 = tracker.acquire_permit().await.expect("首许可应可用");
    assert!(tracker.spawn_tracked_with_permit(p1, async move {
        let _ = rx1.await;
    }));

    let factory_calls = Arc::new(AtomicUsize::new(0));
    let fc = factory_calls.clone();
    assert!(tracker.try_spawn_with(move || {
        fc.fetch_add(1, Ordering::SeqCst);
        async move {
            let _ = rx2.await;
        }
    }));
    assert_eq!(factory_calls.load(Ordering::SeqCst), 1);
    assert_eq!(tracker.active(), 2);
    assert_eq!(tracker.live_tasks(), 2);
    assert_eq!(tracker.available_permits(), 0);

    // 2. 满载时 try_spawn_with 必须非阻塞返回 false，且绝不调用构造闭包
    let fc = factory_calls.clone();
    let rejected = tracker.try_spawn_with(move || {
        fc.fetch_add(1, Ordering::SeqCst);
        async {}
    });
    assert!(!rejected, "满载时非阻塞路径必须拒绝");
    assert_eq!(
        factory_calls.load(Ordering::SeqCst),
        1,
        "拿不到许可时绝不能调用构造闭包"
    );
    assert_eq!(tracker.active(), 2);
    assert_eq!(tracker.live_tasks(), 2);

    // 3. 释放一条任务后，计数与许可回落，后续非阻塞登记恢复成功
    let _ = tx1.send(());
    assert!(
        wait_for(Duration::from_secs(2), || {
            tracker.active() == 1 && tracker.live_tasks() == 1 && tracker.available_permits() == 1
        })
        .await
    );

    let (tx3, rx3) = oneshot::channel::<()>();
    let fc = factory_calls.clone();
    assert!(tracker.try_spawn_with(move || {
        fc.fetch_add(1, Ordering::SeqCst);
        async move {
            let _ = rx3.await;
        }
    }));
    assert_eq!(factory_calls.load(Ordering::SeqCst), 2);
    assert_eq!(tracker.active(), 2);
    assert_eq!(tracker.available_permits(), 0);

    let _ = tx2.send(());
    let _ = tx3.send(());
    assert!(
        wait_for(Duration::from_secs(2), || {
            tracker.active() == 0 && tracker.live_tasks() == 0 && tracker.available_permits() == 2
        })
        .await
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closed_tracker_rejects_both_paths_releases_permit_and_skips_factory() {
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), 2));
    // 在关闭前预先拿到一个许可，模拟 accept 与 stop 竞态
    let permit = tracker.acquire_permit().await.expect("关闭前许可应可用");
    assert_eq!(tracker.available_permits(), 1);

    tracker.cancel_all();
    assert!(tracker.is_closed());

    // 持已有许可路径：返回 false，不启动任务，且归还许可
    let polled = Arc::new(AtomicUsize::new(0));
    let polled_clone = polled.clone();
    let ok_permit = tracker.spawn_tracked_with_permit(permit, async move {
        polled_clone.fetch_add(1, Ordering::SeqCst);
    });
    assert!(!ok_permit);
    assert_eq!(tracker.active(), 0);
    assert_eq!(tracker.live_tasks(), 0);
    assert_eq!(
        tracker.available_permits(),
        2,
        "关闭后拒绝登记必须归还已持许可"
    );

    // 非阻塞路径：返回 false，且不调用构造闭包
    let factory_calls = Arc::new(AtomicUsize::new(0));
    let fc = factory_calls.clone();
    let ok_try = tracker.try_spawn_with(move || {
        fc.fetch_add(1, Ordering::SeqCst);
        async {}
    });
    assert!(!ok_try);
    assert_eq!(
        factory_calls.load(Ordering::SeqCst),
        0,
        "已关闭时绝不能调用构造闭包"
    );

    tokio::task::yield_now().await;
    assert_eq!(polled.load(Ordering::SeqCst), 0);
    assert_eq!(tracker.active(), 0);
    assert_eq!(tracker.live_tasks(), 0);
    assert_eq!(tracker.available_permits(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn immediate_exit_tasks_on_both_paths_reclaim_handles_counts_and_permits() {
    let cap = 8usize;
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
    let completed = Arc::new(AtomicUsize::new(0));
    let mut spawned = 0usize;

    for i in 0..200 {
        let done = completed.clone();
        if i % 2 == 0 {
            let permit = tracker.acquire_permit().await.expect("未关闭时许可应可用");
            assert!(tracker.spawn_tracked_with_permit(permit, async move {
                done.fetch_add(1, Ordering::SeqCst);
            }));
            spawned += 1;
        } else if tracker.try_spawn_with(move || async move {
            done.fetch_add(1, Ordering::SeqCst);
        }) {
            spawned += 1;
        }
    }

    let drained = wait_for(Duration::from_secs(3), || {
        completed.load(Ordering::SeqCst) == spawned
            && tracker.active() == 0
            && tracker.live_tasks() == 0
            && tracker.available_permits() == cap
    })
    .await;
    assert!(
        drained,
        "立即结束任务必须全部摘除句柄并归还许可: completed={}/{} active={} live={} permits={}/{}",
        completed.load(Ordering::SeqCst),
        spawned,
        tracker.active(),
        tracker.live_tasks(),
        tracker.available_permits(),
        cap
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_registration_and_cancel_all_reclaim_all_counts_and_permits() {
    let cap = 6usize;

    for round in 0..25 {
        let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
        let try_factory_calls = Arc::new(AtomicUsize::new(0));
        let try_spawned = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(5));

        let mut workers = Vec::new();
        // 2 个并发调用 spawn_tracked_with_permit
        for _ in 0..2 {
            let t = tracker.clone();
            let b = barrier.clone();
            workers.push(tokio::spawn(async move {
                b.wait().await;
                for i in 0..24 {
                    let Some(permit) = t.acquire_permit().await else {
                        break;
                    };
                    if i % 2 == 0 {
                        let _ = t.spawn_tracked_with_permit(permit, std::future::pending::<()>());
                    } else {
                        let _ = t.spawn_tracked_with_permit(permit, async {});
                    }
                }
            }));
        }
        // 2 个并发调用 try_spawn_with
        for _ in 0..2 {
            let t = tracker.clone();
            let b = barrier.clone();
            let fc = try_factory_calls.clone();
            let ts = try_spawned.clone();
            workers.push(tokio::spawn(async move {
                b.wait().await;
                for i in 0..32 {
                    let fc_inner = fc.clone();
                    let ok = t.try_spawn_with(move || {
                        fc_inner.fetch_add(1, Ordering::SeqCst);
                        async move {
                            if i % 2 == 0 {
                                std::future::pending::<()>().await;
                            }
                        }
                    });
                    if ok {
                        ts.fetch_add(1, Ordering::SeqCst);
                    }
                    tokio::task::yield_now().await;
                }
            }));
        }
        // 1 个并发触发 cancel_all
        {
            let t = tracker.clone();
            let b = barrier.clone();
            workers.push(tokio::spawn(async move {
                b.wait().await;
                if round % 2 == 1 {
                    tokio::task::yield_now().await;
                }
                t.cancel_all();
            }));
        }

        for w in workers {
            w.await.unwrap();
        }

        assert!(tracker.is_closed(), "round={round} 应已关闭");
        assert_eq!(
            try_factory_calls.load(Ordering::SeqCst),
            try_spawned.load(Ordering::SeqCst),
            "round={round} try_spawn_with 构造闭包调用次数必须与成功登记次数严格一致"
        );
        let reclaimed = wait_for(Duration::from_secs(3), || {
            tracker.active() == 0 && tracker.live_tasks() == 0 && tracker.available_permits() == cap
        })
        .await;
        assert!(
            reclaimed,
            "round={round} 关闭与登记并发后计数与许可必须全部归零: active={} live={} permits={}/{}",
            tracker.active(),
            tracker.live_tasks(),
            tracker.available_permits(),
            cap
        );
    }
}

struct DropWitness {
    dropped: Arc<AtomicUsize>,
    tracker: Arc<ConnTracker>,
    live_at_drop_sum: Arc<AtomicUsize>,
}

impl Drop for DropWitness {
    fn drop(&mut self) {
        self.dropped.fetch_add(1, Ordering::SeqCst);
        // 记录 fut 被 drop 时 live_tasks 的值：若 fut 先于 ConnGuard 析构，则此时至少为 1。
        self.live_at_drop_sum
            .fetch_add(self.tracker.live_tasks(), Ordering::SeqCst);
    }
}

/// 确定性回归（current_thread）：两条登记路径（spawn_tracked_with_permit / try_spawn_with）
/// 在任务首次 poll 前即被 cancel_all() 取消时，必须回收全部 live_tasks、handles 与 permits，
/// 且无锁死锁；同时确认业务 future 先于 ConnGuard 析构。
#[tokio::test(flavor = "current_thread")]
async fn unpolled_cancel_reclaims_live_tasks_and_permits_on_current_thread() {
    let cap = 4usize;
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
    let polled = Arc::new(AtomicUsize::new(0));
    let fut_dropped = Arc::new(AtomicUsize::new(0));
    let live_at_drop_sum = Arc::new(AtomicUsize::new(0));

    // 先在 spawn 前拿到 2 个许可，之后整个 spawn -> cancel_all 区间不经过任何 .await，
    // 在 current_thread 运行时下确定性保证所有被 spawn 任务在 cancel_all 前从未被 poll。
    let p1 = tracker.acquire_permit().await.expect("permit 1");
    let p2 = tracker.acquire_permit().await.expect("permit 2");

    for permit in [p1, p2] {
        let polled = polled.clone();
        let witness = DropWitness {
            dropped: fut_dropped.clone(),
            tracker: tracker.clone(),
            live_at_drop_sum: live_at_drop_sum.clone(),
        };
        assert!(tracker.spawn_tracked_with_permit(permit, async move {
            let _w = witness;
            polled.fetch_add(1, Ordering::SeqCst);
            std::future::pending::<()>().await;
        }));
    }

    for _ in 0..2 {
        let polled = polled.clone();
        let witness = DropWitness {
            dropped: fut_dropped.clone(),
            tracker: tracker.clone(),
            live_at_drop_sum: live_at_drop_sum.clone(),
        };
        assert!(tracker.try_spawn_with(move || async move {
            let _w = witness;
            polled.fetch_add(1, Ordering::SeqCst);
            std::future::pending::<()>().await;
        }));
    }

    assert_eq!(
        polled.load(Ordering::SeqCst),
        0,
        "spawn 后未让出不得被 poll"
    );
    assert_eq!(tracker.active(), cap);
    assert_eq!(tracker.live_tasks(), cap);
    assert_eq!(tracker.available_permits(), 0);

    tracker.cancel_all();
    assert!(tracker.is_closed());
    assert_eq!(tracker.active(), 0);

    let reclaimed = wait_for(Duration::from_secs(2), || {
        tracker.live_tasks() == 0
            && tracker.available_permits() == cap
            && fut_dropped.load(Ordering::SeqCst) == cap
    })
    .await;
    assert!(
        reclaimed,
        "未 poll 即取消后计数、许可与 future 必须全部回收: active={} live={} permits={}/{} dropped={}",
        tracker.active(),
        tracker.live_tasks(),
        tracker.available_permits(),
        cap,
        fut_dropped.load(Ordering::SeqCst)
    );
    assert_eq!(
        polled.load(Ordering::SeqCst),
        0,
        "被取消任务在首次 poll 前即应丢弃，绝不应被 poll"
    );
    assert!(
        live_at_drop_sum.load(Ordering::SeqCst) >= cap,
        "业务 future 应先于 ConnGuard 析构释放资源"
    );
}

/// 确定性回归：runtime 关闭时直接丢弃未 poll 的受跟踪任务，无锁死锁且计数/句柄/许可全部归零。
#[test]
fn runtime_shutdown_drops_unpolled_tracked_tasks_without_deadlock() {
    let cap = 3usize;
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("创建 current_thread runtime");

    rt.block_on(async {
        let p = tracker.acquire_permit().await.expect("permit");
        assert!(tracker.spawn_tracked_with_permit(p, std::future::pending::<()>()));
        assert!(tracker.try_spawn_with(|| std::future::pending::<()>()));
        assert_eq!(tracker.active(), 2);
        assert_eq!(tracker.live_tasks(), 2);
        assert_eq!(tracker.available_permits(), 1);
    });

    // 关闭 runtime 将同步取消并析构未 poll 任务，不应发生任何自死锁
    rt.shutdown_timeout(Duration::from_secs(2));
    assert_eq!(tracker.active(), 0);
    assert_eq!(tracker.live_tasks(), 0);
    assert_eq!(tracker.available_permits(), cap);
}

/// 可控线程顺序回归：在 `spawn_registered_locked` 释放 `state` 锁之后、向启动闸门投递
/// `(fut, guard)` 之前，另一线程完整执行 `cancel_all()`。
/// 必须满足：业务 future 绝不执行首次 poll（`polled == 0`），且 `fut`、`live_tasks`、
/// `handles` 与 `permits` 全部安全回收、无死锁。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_all_racing_before_start_gate_never_polls_future_and_reclaims_counts() {
    let cap = 2usize;
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
    let polled = Arc::new(AtomicUsize::new(0));
    let first_poll_saw_closed = Arc::new(AtomicUsize::new(0));
    let fut_dropped = Arc::new(AtomicUsize::new(0));
    let live_at_drop_sum = Arc::new(AtomicUsize::new(0));

    let (entered_tx, entered_rx) = oneshot::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let rt_handle = tokio::runtime::Handle::current();

    let t_spawn = tracker.clone();
    let polled_bg = polled.clone();
    let saw_closed_bg = first_poll_saw_closed.clone();
    let dropped_bg = fut_dropped.clone();
    let live_sum_bg = live_at_drop_sum.clone();
    let spawner = std::thread::spawn(move || {
        let _enter = rt_handle.enter();
        let mut entered_tx = Some(entered_tx);
        let t_inner = t_spawn.clone();
        t_spawn.try_spawn_with(move || {
            // 此时 `spawn_registered_locked` 已完成锁内登记并释放 `state` 锁，
            // 但尚未向启动闸门投递 `(fut, guard)`；通知主线程立刻执行 `cancel_all()`。
            let _ = entered_tx.take().unwrap().send(());
            release_rx.recv().expect("等待主线程 cancel_all 完成");
            let witness = DropWitness {
                dropped: dropped_bg,
                tracker: t_inner.clone(),
                live_at_drop_sum: live_sum_bg,
            };
            let t_check = t_inner.clone();
            async move {
                let _w = witness;
                polled_bg.fetch_add(1, Ordering::SeqCst);
                if t_check.is_closed() {
                    saw_closed_bg.fetch_add(1, Ordering::SeqCst);
                }
                std::future::pending::<()>().await;
            }
        })
    });

    // 确定性等待 spawner 进入释放锁后的窗口，再完整执行 cancel_all()
    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("等待进入工厂闭包超时")
        .expect("工厂闭包信号通道不应提前关闭");

    tracker.cancel_all();
    assert!(tracker.is_closed());
    assert_eq!(tracker.active(), 0);

    // 放行 spawner 完成投递
    release_tx.send(()).unwrap();
    let accepted = spawner.join().expect("spawner 线程不应 panic");
    assert!(accepted, "在 cancel_all 前完成锁内登记应返回 true");

    let reclaimed = wait_for(Duration::from_secs(2), || {
        tracker.live_tasks() == 0
            && tracker.available_permits() == cap
            && fut_dropped.load(Ordering::SeqCst) == 1
    })
    .await;
    assert!(
        reclaimed,
        "关闭抢先发生后必须回收全部计数与 future: active={} live={} permits={}/{} dropped={}",
        tracker.active(),
        tracker.live_tasks(),
        tracker.available_permits(),
        cap,
        fut_dropped.load(Ordering::SeqCst)
    );
    assert_eq!(
        polled.load(Ordering::SeqCst),
        0,
        "cancel_all 抢先完成后，业务 future 绝不能执行首次 poll"
    );
    assert_eq!(
        first_poll_saw_closed.load(Ordering::SeqCst),
        0,
        "不得出现 registration_accepted=true 且 first_poll_saw_closed=true"
    );
    assert!(
        live_at_drop_sum.load(Ordering::SeqCst) >= 1,
        "业务 future 应先于 ConnGuard 析构"
    );
}

/// 确定性回归（Sol 复核竞态）：`start_rx.await` 已收到 `(fut, guard)`、尚未进入首次 poll 闸门时，
/// 另一线程完整执行 `cancel_all()` 并返回；随后放行工作线程，业务 future 绝不得执行首次 poll，
/// 且 `fut` 先于 `ConnGuard` 析构、计数与许可全部归零（覆盖两条登记路径）。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_all_racing_after_start_rx_before_first_poll_gate_never_polls_future() {
    for use_permit_path in [true, false] {
        let cap = 2usize;
        let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
        let polled = Arc::new(AtomicUsize::new(0));
        let fut_dropped = Arc::new(AtomicUsize::new(0));
        let live_at_drop_sum = Arc::new(AtomicUsize::new(0));

        let (at_gate_tx, at_gate_rx) = oneshot::channel::<()>();
        let at_gate_tx = Mutex::new(Some(at_gate_tx));
        let (release_gate_tx, release_gate_rx) = std::sync::mpsc::channel::<()>();
        let release_gate_rx = Mutex::new(release_gate_rx);

        tracker.set_before_first_poll_hook(move || {
            if let Some(tx) = at_gate_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            release_gate_rx
                .lock()
                .unwrap()
                .recv()
                .expect("等待主线程完成 cancel_all");
        });

        let witness = DropWitness {
            dropped: fut_dropped.clone(),
            tracker: tracker.clone(),
            live_at_drop_sum: live_at_drop_sum.clone(),
        };
        let polled_bg = polled.clone();
        let accepted = if use_permit_path {
            let permit = tracker.acquire_permit().await.expect("permit");
            tracker.spawn_tracked_with_permit(permit, async move {
                let _w = witness;
                polled_bg.fetch_add(1, Ordering::SeqCst);
                std::future::pending::<()>().await;
            })
        } else {
            tracker.try_spawn_with(move || async move {
                let _w = witness;
                polled_bg.fetch_add(1, Ordering::SeqCst);
                std::future::pending::<()>().await;
            })
        };
        assert!(accepted, "use_permit_path={use_permit_path} 登记应成功");

        // 确定性等到工作线程已通过 start_rx.await 并停在首次 poll 闸门前
        tokio::time::timeout(Duration::from_secs(2), at_gate_rx)
            .await
            .expect("等待任务到达首次 poll 闸门超时")
            .expect("闸门信号通道不应提前关闭");

        // 另一线程完整执行 cancel_all 并立即返回
        tracker.cancel_all();
        assert!(tracker.is_closed());
        assert_eq!(tracker.active(), 0);

        // 放行工作线程继续执行：必须观察到关闭状态并跳过 fut 首次 poll
        release_gate_tx.send(()).unwrap();

        let reclaimed = wait_for(Duration::from_secs(2), || {
            tracker.live_tasks() == 0
                && tracker.available_permits() == cap
                && fut_dropped.load(Ordering::SeqCst) == 1
        })
        .await;
        assert!(
            reclaimed,
            "use_permit_path={use_permit_path} 停止后计数/许可/future 必须全部回收: active={} live={} permits={}/{} dropped={}",
            tracker.active(),
            tracker.live_tasks(),
            tracker.available_permits(),
            cap,
            fut_dropped.load(Ordering::SeqCst)
        );
        assert_eq!(
            polled.load(Ordering::SeqCst),
            0,
            "use_permit_path={use_permit_path} cancel_all 返回后绝不能首次 poll 业务 future"
        );
        assert!(
            live_at_drop_sum.load(Ordering::SeqCst) >= 1,
            "use_permit_path={use_permit_path} 业务 future 应先于 ConnGuard 析构"
        );
    }
}

struct BlockingFirstPollFuture {
    polled: Arc<AtomicUsize>,
    second_poll: Arc<AtomicUsize>,
    first_poll_finished: Arc<AtomicBool>,
    entered_tx: Option<oneshot::Sender<()>>,
    release_rx: Option<std::sync::mpsc::Receiver<()>>,
    panic_on_first_poll: bool,
    _witness: DropWitness,
}

impl std::future::Future for BlockingFirstPollFuture {
    type Output = ();

    fn poll(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        let count = self.polled.fetch_add(1, Ordering::SeqCst);
        if count == 0 {
            if let Some(tx) = self.entered_tx.take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.release_rx.take() {
                let _ = rx.recv();
            }
            if self.panic_on_first_poll {
                panic!("simulated panic during first poll");
            }
            self.first_poll_finished.store(true, Ordering::SeqCst);
            // 故意自唤醒，验证 cancel_all 已 abort 后不会被再次 poll。
            cx.waker().wake_by_ref();
            std::task::Poll::Pending
        } else {
            self.second_poll.fetch_add(1, Ordering::SeqCst);
            std::task::Poll::Pending
        }
    }
}

/// 确定性时序验证：业务 future 正在执行首次 poll 时并发调用 `cancel_all_and_drain().await`，
/// 异步屏障必须等待该已放行首次 poll 退出后才返回（不阻塞 OS/Tokio 线程）；
/// 返回后既无在途首次 poll，也不会再次 poll（即便首次 poll 自唤醒），且计数与许可全部回收。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_all_and_drain_waits_for_in_flight_first_poll_and_prevents_second_poll() {
    let cap = 2usize;
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
    let polled = Arc::new(AtomicUsize::new(0));
    let second_poll = Arc::new(AtomicUsize::new(0));
    let first_poll_finished = Arc::new(AtomicBool::new(false));
    let fut_dropped = Arc::new(AtomicUsize::new(0));
    let live_at_drop_sum = Arc::new(AtomicUsize::new(0));

    let (entered_tx, entered_rx) = oneshot::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

    let fut = BlockingFirstPollFuture {
        polled: polled.clone(),
        second_poll: second_poll.clone(),
        first_poll_finished: first_poll_finished.clone(),
        entered_tx: Some(entered_tx),
        release_rx: Some(release_rx),
        panic_on_first_poll: false,
        _witness: DropWitness {
            dropped: fut_dropped.clone(),
            tracker: tracker.clone(),
            live_at_drop_sum: live_at_drop_sum.clone(),
        },
    };
    assert!(tracker.try_spawn_with(move || fut));

    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("等待进入首次 poll 超时")
        .expect("entered_tx 不应提前关闭");

    let t_cancel = tracker.clone();
    let mut drain_task = tokio::spawn(async move {
        t_cancel.cancel_all_and_drain().await;
    });

    assert!(
        wait_for(Duration::from_secs(2), || {
            tracker.is_closed() && tracker.active() == 0
        })
        .await
    );
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(
        !first_poll_finished.load(Ordering::SeqCst),
        "释放前首次 poll 应仍在途"
    );
    assert!(
        !drain_task.is_finished(),
        "已放行的首次 poll 尚未退出前，cancel_all_and_drain 不得提前返回"
    );

    // 放行首次 poll 后，异步排空屏障立即返回，且此时 first_poll_finished 必为 true
    release_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), &mut drain_task)
        .await
        .expect("首次 poll 结束后 cancel_all_and_drain 应立即返回")
        .expect("drain task 不应 panic");
    assert!(
        first_poll_finished.load(Ordering::SeqCst),
        "cancel_all_and_drain 返回时在途首次 poll 必须已完成"
    );

    let reclaimed = wait_for(Duration::from_secs(2), || {
        tracker.live_tasks() == 0
            && tracker.available_permits() == cap
            && fut_dropped.load(Ordering::SeqCst) == 1
    })
    .await;
    assert!(
        reclaimed,
        "cancel_all 后计数与许可必须全部回收: active={} live={} permits={}/{} dropped={}",
        tracker.active(),
        tracker.live_tasks(),
        tracker.available_permits(),
        cap,
        fut_dropped.load(Ordering::SeqCst)
    );
    assert_eq!(polled.load(Ordering::SeqCst), 1);
    assert_eq!(
        second_poll.load(Ordering::SeqCst),
        0,
        "cancel_all 返回后不得再执行后续 poll"
    );
    assert!(live_at_drop_sum.load(Ordering::SeqCst) >= 1);
}

/// 确定性回归（Sol Wave 2 R1）：`ForwardService::stop_async` 在首次 poll 已入闸门时
/// 必须异步等待其退出后再返回并上报停止，确保停止应答后不会再发起目标连接。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_async_waits_for_admitted_first_poll_before_acknowledging_stop() {
    let dir = std::env::temp_dir().join(format!("nb-fw-stop-async-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
    let ssh = Arc::new(crate::ssh::SshService::new(store, Default::default()));
    let service = Arc::new(ForwardService::new(Default::default()));
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();

    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), 2));
    let polled = Arc::new(AtomicUsize::new(0));
    let second_poll = Arc::new(AtomicUsize::new(0));
    let first_poll_finished = Arc::new(AtomicBool::new(false));
    let fut_dropped = Arc::new(AtomicUsize::new(0));
    let live_at_drop_sum = Arc::new(AtomicUsize::new(0));
    let (entered_tx, entered_rx) = oneshot::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

    let fut = BlockingFirstPollFuture {
        polled,
        second_poll: second_poll.clone(),
        first_poll_finished: first_poll_finished.clone(),
        entered_tx: Some(entered_tx),
        release_rx: Some(release_rx),
        panic_on_first_poll: false,
        _witness: DropWitness {
            dropped: fut_dropped.clone(),
            tracker: tracker.clone(),
            live_at_drop_sum,
        },
    };
    assert!(tracker.try_spawn_with(move || fut));
    service
        .conns
        .lock()
        .unwrap()
        .insert("rule-drain".into(), tracker.clone());
    service.running.lock().unwrap().insert(
        "rule-drain".into(),
        RunningEntry {
            session_id: "sess-drain".into(),
            kind: 'L',
            bind_host: "127.0.0.1".into(),
            bound_port: 19999,
            task: Some(tokio::spawn(std::future::pending())),
            remote_forward: None,
        },
    );

    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("等待进入首次 poll 超时")
        .unwrap();

    let svc = service.clone();
    let app_stop = app.clone();
    let ssh_stop = ssh.clone();
    let mut stop_task =
        tokio::spawn(async move { svc.stop_async(&app_stop, ssh_stop, "rule-drain").await });

    assert!(wait_for(Duration::from_secs(2), || tracker.is_closed()).await);
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(
        !stop_task.is_finished(),
        "首次 poll 尚未退出前 stop_async 不得返回停止应答"
    );

    release_tx.send(()).unwrap();
    let stopped = tokio::time::timeout(Duration::from_secs(2), &mut stop_task)
        .await
        .expect("首次 poll 退出后 stop_async 应立即返回")
        .unwrap();
    assert!(stopped);
    assert!(first_poll_finished.load(Ordering::SeqCst));
    assert_eq!(second_poll.load(Ordering::SeqCst), 0);
    assert!(
        wait_for(Duration::from_secs(2), || {
            tracker.live_tasks() == 0 && tracker.available_permits() == 2
        })
        .await
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// 确定性回归（Sol Wave 2 R2）：
/// 1) 重叠的 `stop_async` 必须共同等待已在途排空的首次 poll 退出，不能抢先应答；
/// 2) 排空期间若同规则已重启为新代次，旧代排空结束后不得补发过期的 `running: false` 事件。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn overlapping_stop_async_drains_and_restart_during_drain_suppresses_stale_event() {
    use tauri::Listener;
    let dir = std::env::temp_dir().join(format!("nb-fw-overlap-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
    let ssh = Arc::new(crate::ssh::SshService::new(store, Default::default()));
    let service = Arc::new(ForwardService::new(Default::default()));
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();

    let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = events.clone();
    app.listen("forward__state", move |ev| {
        if let Ok(val) = serde_json::from_str::<Value>(ev.payload()) {
            events_cb.lock().unwrap().push(val);
        }
    });

    let gen1 = next_rule_generation();
    let tracker1 = Arc::new(ConnTracker::new(gen1, 2));
    let (entered_tx, entered_rx) = oneshot::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let fut = BlockingFirstPollFuture {
        polled: Arc::new(AtomicUsize::new(0)),
        second_poll: Arc::new(AtomicUsize::new(0)),
        first_poll_finished: Arc::new(AtomicBool::new(false)),
        entered_tx: Some(entered_tx),
        release_rx: Some(release_rx),
        panic_on_first_poll: false,
        _witness: DropWitness {
            dropped: Arc::new(AtomicUsize::new(0)),
            tracker: tracker1.clone(),
            live_at_drop_sum: Arc::new(AtomicUsize::new(0)),
        },
    };
    assert!(tracker1.try_spawn_with(move || fut));
    service
        .conns
        .lock()
        .unwrap()
        .insert("rule-ov".into(), tracker1.clone());
    service
        .latest_gen
        .lock()
        .unwrap()
        .insert("rule-ov".into(), gen1);
    service.running.lock().unwrap().insert(
        "rule-ov".into(),
        RunningEntry {
            session_id: "sess-1".into(),
            kind: 'L',
            bind_host: "127.0.0.1".into(),
            bound_port: 18001,
            task: Some(tokio::spawn(std::future::pending())),
            remote_forward: None,
        },
    );

    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("等待进入首次 poll 超时")
        .unwrap();

    // Caller 1 开始 stop_async 并进入排空等待
    let mut stop1 = tokio::spawn({
        let svc = service.clone();
        let a = app.clone();
        let s = ssh.clone();
        async move { svc.stop_async(&a, s, "rule-ov").await }
    });
    assert!(wait_for(Duration::from_secs(2), || tracker1.is_closed()).await);

    // Caller 2 在首次 poll 仍在途时发起重叠 stop_async：同样必须等待首次 poll 退出
    let mut stop2 = tokio::spawn({
        let svc = service.clone();
        let a = app.clone();
        let s = ssh.clone();
        async move { svc.stop_async(&a, s, "rule-ov").await }
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(!stop1.is_finished(), "Caller 1 必须等待首次 poll 排空");
    assert!(
        !stop2.is_finished(),
        "重叠 Caller 2 也不得在首次 poll 退出前应答"
    );

    // 排空期间同规则重启为新代次 gen2（模拟立即重开）
    let gen2 = next_rule_generation();
    let tracker2 = Arc::new(ConnTracker::new(gen2, 2));
    service
        .conns
        .lock()
        .unwrap()
        .insert("rule-ov".into(), tracker2);
    service
        .latest_gen
        .lock()
        .unwrap()
        .insert("rule-ov".into(), gen2);
    service.running.lock().unwrap().insert(
        "rule-ov".into(),
        RunningEntry {
            session_id: "sess-1".into(),
            kind: 'L',
            bind_host: "127.0.0.1".into(),
            bound_port: 18002,
            task: Some(tokio::spawn(std::future::pending())),
            remote_forward: None,
        },
    );

    // 放行旧代首次 poll：Caller 1 与 Caller 2 立刻收尾，但不得向新代次发过期 running:false
    release_tx.send(()).unwrap();
    let r1 = tokio::time::timeout(Duration::from_secs(2), &mut stop1)
        .await
        .expect("Caller 1 应立即完成")
        .unwrap();
    let r2 = tokio::time::timeout(Duration::from_secs(2), &mut stop2)
        .await
        .expect("Caller 2 应立即完成")
        .unwrap();
    assert!(r1);
    assert!(!r2);
    assert!(service.is_running("rule-ov"), "新代次必须保持运行");
    let stale_false = events
        .lock()
        .unwrap()
        .iter()
        .any(|e| e["ruleId"] == "rule-ov" && e["running"] == false);
    assert!(
        !stale_false,
        "旧代次排空完成后不得为已重启的新代次补发 running:false"
    );

    // 清理 gen2：此时 gen2 的停止事件应正常发出（port=18002），证明监听链路有效且仅抑制了旧代事件
    assert!(service.stop_async(&app, ssh, "rule-ov").await);
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["ruleId"] == "rule-ov" && e["running"] == false && e["port"] == 18002),
        "gen2 正常停止时应收到对应的 running:false 事件"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// 确定性回归（Sol Wave 2 R2）：`stop_by_session_async` 在首次 `.await` 前原子捕获并取消
/// 该会话全部规则代次；等待首条规则排空期间另一条规则在其他会话上重启不会被误杀。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_by_session_async_cancels_all_generations_atomically_and_preserves_other_session_restart(
) {
    use tauri::Listener;
    let dir = std::env::temp_dir().join(format!("nb-fw-sess-atom-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
    let ssh = Arc::new(crate::ssh::SshService::new(store, Default::default()));
    let service = Arc::new(ForwardService::new(Default::default()));
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();

    let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = events.clone();
    app.listen("forward__state", move |ev| {
        if let Ok(val) = serde_json::from_str::<Value>(ev.payload()) {
            events_cb.lock().unwrap().push(val);
        }
    });

    // rule-a 在 sess-1 上有在途首次 poll；rule-b 也在 sess-1 上运行
    let gen_a = next_rule_generation();
    let tracker_a = Arc::new(ConnTracker::new(gen_a, 2));
    let (entered_tx, entered_rx) = oneshot::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let fut_a = BlockingFirstPollFuture {
        polled: Arc::new(AtomicUsize::new(0)),
        second_poll: Arc::new(AtomicUsize::new(0)),
        first_poll_finished: Arc::new(AtomicBool::new(false)),
        entered_tx: Some(entered_tx),
        release_rx: Some(release_rx),
        panic_on_first_poll: false,
        _witness: DropWitness {
            dropped: Arc::new(AtomicUsize::new(0)),
            tracker: tracker_a.clone(),
            live_at_drop_sum: Arc::new(AtomicUsize::new(0)),
        },
    };
    assert!(tracker_a.try_spawn_with(move || fut_a));

    let gen_b1 = next_rule_generation();
    let tracker_b1 = Arc::new(ConnTracker::new(gen_b1, 2));
    service
        .conns
        .lock()
        .unwrap()
        .insert("rule-a".into(), tracker_a.clone());
    service
        .conns
        .lock()
        .unwrap()
        .insert("rule-b".into(), tracker_b1.clone());
    service
        .latest_gen
        .lock()
        .unwrap()
        .insert("rule-a".into(), gen_a);
    service
        .latest_gen
        .lock()
        .unwrap()
        .insert("rule-b".into(), gen_b1);
    service.running.lock().unwrap().insert(
        "rule-a".into(),
        RunningEntry {
            session_id: "sess-1".into(),
            kind: 'L',
            bind_host: "127.0.0.1".into(),
            bound_port: 19001,
            task: Some(tokio::spawn(std::future::pending())),
            remote_forward: None,
        },
    );
    service.running.lock().unwrap().insert(
        "rule-b".into(),
        RunningEntry {
            session_id: "sess-1".into(),
            kind: 'L',
            bind_host: "127.0.0.1".into(),
            bound_port: 19002,
            task: Some(tokio::spawn(std::future::pending())),
            remote_forward: None,
        },
    );

    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("等待 rule-a 进入首次 poll 超时")
        .unwrap();

    // 触发 sess-1 清理：rule-a 与 rule-b(sess-1) 必须在首次 await 前一并取消并移出 running
    let mut cleanup = tokio::spawn({
        let svc = service.clone();
        let a = app.clone();
        let s = ssh.clone();
        async move { svc.stop_by_session_async(&a, s, "sess-1").await }
    });
    assert!(
        wait_for(Duration::from_secs(2), || tracker_a.is_closed()
            && tracker_b1.is_closed())
        .await
    );
    assert!(
        !cleanup.is_finished(),
        "rule-a 仍在首次 poll 中，cleanup 必须等待"
    );

    // 排空期间 rule-b 在另一个会话 sess-2 上重启
    let gen_b2 = next_rule_generation();
    let tracker_b2 = Arc::new(ConnTracker::new(gen_b2, 2));
    service
        .conns
        .lock()
        .unwrap()
        .insert("rule-b".into(), tracker_b2.clone());
    service
        .latest_gen
        .lock()
        .unwrap()
        .insert("rule-b".into(), gen_b2);
    service.running.lock().unwrap().insert(
        "rule-b".into(),
        RunningEntry {
            session_id: "sess-2".into(),
            kind: 'L',
            bind_host: "127.0.0.1".into(),
            bound_port: 19003,
            task: Some(tokio::spawn(std::future::pending())),
            remote_forward: None,
        },
    );

    // 放行 rule-a 首次 poll：sess-1 清理完成，但 sess-2 上的 rule-b 必须安然无恙且无过期 running:false
    release_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), &mut cleanup)
        .await
        .expect("sess-1 清理应在排空后完成")
        .unwrap();
    assert!(!service.is_running("rule-a"));
    assert!(
        service.is_running("rule-b"),
        "sess-2 上重启的 rule-b 不得被 sess-1 清理误杀"
    );
    assert!(
        !tracker_b2.is_closed(),
        "sess-2 上新代次 tracker 不得被关闭"
    );
    assert_eq!(service.runtime_state("rule-b")["sessionId"], "sess-2");
    assert_eq!(service.runtime_state("rule-b")["port"], 19003);
    let evs = events.lock().unwrap();
    assert!(evs
        .iter()
        .any(|e| e["ruleId"] == "rule-a" && e["running"] == false));
    assert!(!evs
        .iter()
        .any(|e| e["ruleId"] == "rule-b" && e["running"] == false));
    drop(evs);

    let _ = service.stop_async(&app, ssh, "rule-b").await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// 确定性回归：首次 poll 内 panic 会释放 FirstPollGuard 并立即唤醒 `cancel_all_and_drain()`，且计数与许可全部回收。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn first_poll_panic_unblocks_cancel_all_and_drain_and_reclaims_counts() {
    let cap = 2usize;
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
    let polled = Arc::new(AtomicUsize::new(0));
    let second_poll = Arc::new(AtomicUsize::new(0));
    let first_poll_finished = Arc::new(AtomicBool::new(false));
    let fut_dropped = Arc::new(AtomicUsize::new(0));
    let live_at_drop_sum = Arc::new(AtomicUsize::new(0));

    let (entered_tx, entered_rx) = oneshot::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

    let fut = BlockingFirstPollFuture {
        polled,
        second_poll,
        first_poll_finished,
        entered_tx: Some(entered_tx),
        release_rx: Some(release_rx),
        panic_on_first_poll: true,
        _witness: DropWitness {
            dropped: fut_dropped.clone(),
            tracker: tracker.clone(),
            live_at_drop_sum: live_at_drop_sum.clone(),
        },
    };
    assert!(tracker.try_spawn_with(move || fut));

    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("等待进入首次 poll 超时")
        .expect("entered_tx 不应提前关闭");

    let t_cancel = tracker.clone();
    let drain_task = tokio::spawn(async move {
        t_cancel.cancel_all_and_drain().await;
    });
    assert!(wait_for(Duration::from_secs(2), || tracker.is_closed()).await);
    release_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), drain_task)
        .await
        .expect("首次 poll panic 后必须释放 FirstPollGuard 并唤醒 cancel_all_and_drain")
        .unwrap();

    let reclaimed = wait_for(Duration::from_secs(2), || {
        tracker.active() == 0
            && tracker.live_tasks() == 0
            && tracker.available_permits() == cap
            && fut_dropped.load(Ordering::SeqCst) == 1
    })
    .await;
    assert!(reclaimed, "首次 poll panic 后计数与许可必须全部回收");
}

struct ReentrantDropGuard {
    tracker: Arc<ConnTracker>,
    calls: Arc<AtomicUsize>,
}

impl Drop for ReentrantDropGuard {
    fn drop(&mut self) {
        let _ = self.tracker.active();
        self.tracker.cancel_all();
        self.calls.fetch_add(1, Ordering::SeqCst);
    }
}

/// 确定性回归：首次 poll 与析构回调中重入 `active()` / `try_spawn_with()` / `cancel_all()`
/// 均不得死锁（证明首次 poll 与析构期间既不持 `ConnState` 锁，也不自等待首次 poll 闸门）。
#[tokio::test(flavor = "current_thread")]
async fn first_poll_and_drop_reentrancy_never_deadlock() {
    let cap = 3usize;
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
    let nested_polled = Arc::new(AtomicUsize::new(0));
    let drop_calls = Arc::new(AtomicUsize::new(0));
    let (done_tx, done_rx) = oneshot::channel::<()>();

    let t = tracker.clone();
    let nested_polled_bg = nested_polled.clone();
    let drop_guard = ReentrantDropGuard {
        tracker: tracker.clone(),
        calls: drop_calls.clone(),
    };
    assert!(tracker.try_spawn_with(move || async move {
        let _drop_guard = drop_guard;
        // 首次 poll 中访问 ConnState（active / try_spawn_with）并重入 cancel_all 均不得死锁
        assert!(t.active() >= 1);
        let np = nested_polled_bg.clone();
        assert!(t.try_spawn_with(move || async move {
            np.fetch_add(1, Ordering::SeqCst);
            std::future::pending::<()>().await;
        }));
        t.cancel_all();
        let _ = done_tx.send(());
    }));

    tokio::time::timeout(Duration::from_secs(2), done_rx)
        .await
        .expect("首次 poll 重入调用不得死锁")
        .expect("done_tx 不应提前关闭");

    let reclaimed = wait_for(Duration::from_secs(2), || {
        tracker.active() == 0
            && tracker.live_tasks() == 0
            && tracker.available_permits() == cap
            && drop_calls.load(Ordering::SeqCst) == 1
    })
    .await;
    assert!(
        reclaimed,
        "重入 cancel_all 与析构后计数与许可必须全部回收: active={} live={} permits={}/{} drops={}",
        tracker.active(),
        tracker.live_tasks(),
        tracker.available_permits(),
        cap,
        drop_calls.load(Ordering::SeqCst)
    );
    assert_eq!(
        nested_polled.load(Ordering::SeqCst),
        0,
        "在同一次首次 poll 内调用 cancel_all 后，刚登记但未 poll 的子任务绝不能执行首次 poll"
    );
}

/// 确定性回归：两个不同线程上的首次 poll 同时重入 `cancel_all()` 时绝不互锁，
/// 且外部并发 `cancel_all()` 仍会排空两条首次 poll 后才返回，全部计数与许可归零。
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn concurrent_reentrant_cancel_all_from_two_first_polls_never_deadlocks() {
    let cap = 2usize;
    let tracker = Arc::new(ConnTracker::new(next_rule_generation(), cap));
    let both_entered = Arc::new(std::sync::Barrier::new(2));
    let both_cancelled = Arc::new(std::sync::Barrier::new(2));
    let (ext_ready_tx, ext_ready_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx1, release_rx1) = std::sync::mpsc::channel::<()>();
    let (release_tx2, release_rx2) = std::sync::mpsc::channel::<()>();
    let finished = Arc::new(AtomicUsize::new(0));

    for (idx, release_rx) in [release_rx1, release_rx2].into_iter().enumerate() {
        let t = tracker.clone();
        let entered = both_entered.clone();
        let cancelled = both_cancelled.clone();
        let ready_tx = ext_ready_tx.clone();
        let done = finished.clone();
        assert!(tracker.try_spawn_with(move || async move {
            // 两条首次 poll 确定性同时在途，并在不同工作线程上同时重入 cancel_all()
            entered.wait();
            t.cancel_all();
            cancelled.wait();
            if idx == 0 {
                let _ = ready_tx.send(());
            }
            // 继续保持首次 poll 在途，验证外部 cancel_all 仍会等待排空
            release_rx.recv().expect("等待主线程放行首次 poll");
            done.fetch_add(1, Ordering::SeqCst);
            std::future::pending::<()>().await;
        }));
    }

    // 两条首次 poll 同时重入 cancel_all 必须无互锁完成，外部 cancel_all 也非阻塞返回
    ext_ready_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("双线程首次 poll 同时重入 cancel_all 不得互锁");
    assert!(tracker.is_closed());
    tracker.cancel_all();
    assert_eq!(finished.load(Ordering::SeqCst), 0);

    release_tx1.send(()).unwrap();
    release_tx2.send(()).unwrap();
    assert!(
        wait_for(Duration::from_secs(2), || finished.load(Ordering::SeqCst)
            == 2)
        .await,
        "两条首次 poll 应正常完成"
    );

    let reclaimed = wait_for(Duration::from_secs(2), || {
        tracker.active() == 0 && tracker.live_tasks() == 0 && tracker.available_permits() == cap
    })
    .await;
    assert!(
        reclaimed,
        "双线程重入 cancel_all 后计数与许可必须全部回收: active={} live={} permits={}/{}",
        tracker.active(),
        tracker.live_tasks(),
        tracker.available_permits(),
        cap
    );
}

#[tokio::test]
async fn start_rejects_malformed_ports_and_preserves_explicit_zero_bind() {
    let dir = std::env::temp_dir().join(format!("nb-fw-port-{}", uuid::Uuid::new_v4()));
    let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
    let ssh = Arc::new(crate::ssh::SshService::new(store, Default::default()));
    let fwd = ForwardService::new(Default::default());
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let handle = app.handle().clone();

    for (rule, desc) in [
        (
            serde_json::json!({ "id": "r1", "type": "L", "hostId": "h1", "bindHost": "127.0.0.1", "bindPort": 80.5, "destHost": "127.0.0.1", "destPort": 80 }),
            "小数 bindPort",
        ),
        (
            serde_json::json!({ "id": "r2", "type": "L", "hostId": "h1", "bindHost": "127.0.0.1", "bindPort": "8080", "destHost": "127.0.0.1", "destPort": 80 }),
            "字符串 bindPort",
        ),
        (
            serde_json::json!({ "id": "r3", "type": "L", "hostId": "h1", "bindHost": "127.0.0.1", "bindPort": 65536, "destHost": "127.0.0.1", "destPort": 80 }),
            "越界 bindPort",
        ),
        (
            serde_json::json!({ "id": "r4", "type": "L", "hostId": "h1", "bindHost": "127.0.0.1", "bindPort": 0, "destHost": "127.0.0.1", "destPort": 0 }),
            "零 destPort",
        ),
        (
            serde_json::json!({ "id": "r5", "type": "R", "hostId": "h1", "bindHost": "127.0.0.1", "bindPort": 0, "destHost": "127.0.0.1", "destPort": 80.5 }),
            "小数 destPort",
        ),
    ] {
        let err = fwd
            .start(handle.clone(), ssh.clone(), &rule)
            .await
            .expect_err(desc);
        assert!(err.contains("无效"), "{desc} 应报无效端口错误，实际: {err}");
    }

    // 显式 bindPort: 0 与合法 destPort: 80 通过端口校验并进入会话检查
    let ok_port_rule = serde_json::json!({
        "id": "r6", "type": "L", "hostId": "h-missing",
        "bindHost": "127.0.0.1", "bindPort": 0, "destHost": "127.0.0.1", "destPort": 80
    });
    let err = fwd
        .start(handle, ssh, &ok_port_rule)
        .await
        .expect_err("未连接会话应报错");
    assert!(
        err.contains("未连接"),
        "显式 bindPort: 0 应通过端口校验进入会话检查，实际: {err}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

async fn pump<T1: AsyncReadWrite + 'static, T2: AsyncReadWrite + 'static>(a: T1, b: T2) {
    let (ra, wa) = tokio::io::split(a);
    let (rb, wb) = tokio::io::split(b);
    pump_halves(ra, wa, rb, wb).await;
}

mod runtime_state_tests {
    use super::*;

    #[tokio::test]
    async fn runtime_state_reports_allocated_port_and_actual_bind_address() {
        let service = ForwardService::new(Arc::new(Mutex::new(HashMap::new())));
        service.running.lock().unwrap().insert(
            "rule".into(),
            RunningEntry {
                session_id: "session".into(),
                kind: 'L',
                bind_host: "127.0.0.1".into(),
                bound_port: 32145,
                task: Some(tokio::spawn(std::future::pending())),
                remote_forward: None,
            },
        );
        let value = service.runtime_state("rule");
        assert_eq!(value["running"], true);
        assert_eq!(value["port"], 32145);
        assert_eq!(value["bindHost"], "127.0.0.1");
        assert_eq!(service.runtime_states(&["rule".into()])["rule"], value);
        assert_eq!(service.runtime_state("missing")["running"], false);
        service
            .running
            .lock()
            .unwrap()
            .remove("rule")
            .unwrap()
            .task
            .unwrap()
            .abort();
    }

    #[tokio::test]
    async fn finished_listener_is_stopped_but_remote_registration_is_running() {
        let task = tokio::spawn(async {});
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
        let mut entry = RunningEntry {
            session_id: "session".into(),
            kind: 'D',
            bind_host: "::1".into(),
            bound_port: 12345,
            task: Some(task),
            remote_forward: None,
        };
        assert!(!entry_is_running(&entry));
        entry.kind = 'R';
        entry.task = None;
        assert!(entry_is_running(&entry));
    }
}

mod connection_cleanup_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone()
    }

    async fn install_tracked_rule(
        service: &ForwardService,
        rule_id: &str,
        session_id: &str,
    ) -> (TcpStream, Arc<ConnTracker>) {
        // 模拟远端目标：回显服务
        let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = echo.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    loop {
                        match s.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if s.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });
        // 模拟本地监听器已 accept 的一条连接，经 pump 与远端目标相连
        let fwd = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fwd_addr = fwd.local_addr().unwrap();
        let client = TcpStream::connect(fwd_addr).await.unwrap();
        let (sock, _) = fwd.accept().await.unwrap();
        let remote = TcpStream::connect(echo_addr).await.unwrap();
        let tracker = Arc::new(ConnTracker::default());
        tracker.spawn_tracked(pump(sock, remote));
        service
            .conns
            .lock()
            .unwrap()
            .insert(rule_id.into(), tracker.clone());
        service.running.lock().unwrap().insert(
            rule_id.into(),
            RunningEntry {
                session_id: session_id.into(),
                kind: 'L',
                bind_host: "127.0.0.1".into(),
                bound_port: fwd_addr.port() as u32,
                task: Some(tokio::spawn(std::future::pending())),
                remote_forward: None,
            },
        );
        (client, tracker)
    }

    fn dummy_ssh() -> (Arc<crate::ssh::SshService>, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("nebula-forward-cleanup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        (
            Arc::new(crate::ssh::SshService::new(store, Default::default())),
            dir,
        )
    }

    async fn assert_relay_then_closed(
        client: TcpStream,
        tracker: &Arc<ConnTracker>,
        trigger: impl FnOnce(),
    ) {
        let (mut r, mut w) = client.into_split();
        w.write_all(b"ping").await.unwrap();
        let mut buf = [0u8; 4];
        tokio::time::timeout(std::time::Duration::from_secs(2), r.read_exact(&mut buf))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&buf, b"ping");
        assert_eq!(tracker.active(), 1);
        trigger();
        assert_eq!(tracker.active(), 0);
        let _ = w.write_all(b"x").await;
        let mut rest = [0u8; 8];
        let closed =
            tokio::time::timeout(std::time::Duration::from_secs(2), r.read(&mut rest)).await;
        match closed {
            Ok(Ok(0)) | Ok(Err(_)) => {}
            other => panic!("停止后既有连接必须断开释放, got {:?}", other),
        }
    }

    #[tokio::test]
    async fn stop_cancels_existing_forward_connections() {
        let service = ForwardService::new(Arc::new(Mutex::new(HashMap::new())));
        let app = mock_app();
        let (ssh, dir) = dummy_ssh();
        let (client, tracker) = install_tracked_rule(&service, "rule-l", "sess-l").await;
        assert_relay_then_closed(client, &tracker, || {
            assert!(service.stop(&app, ssh.clone(), "rule-l"));
        })
        .await;
        assert!(!service.running.lock().unwrap().contains_key("rule-l"));
        assert!(!service.conns.lock().unwrap().contains_key("rule-l"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn stop_by_session_cancels_existing_forward_connections() {
        let service = ForwardService::new(Arc::new(Mutex::new(HashMap::new())));
        let app = mock_app();
        let (ssh, dir) = dummy_ssh();
        let (client, tracker) = install_tracked_rule(&service, "rule-d", "sess-d").await;
        assert_relay_then_closed(client, &tracker, || {
            service.stop_by_session(&app, ssh.clone(), "sess-d");
        })
        .await;
        assert!(!service.running.lock().unwrap().contains_key("rule-d"));
        assert!(!service.conns.lock().unwrap().contains_key("rule-d"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn cancel_all_rejects_new_connections() {
        let tracker = Arc::new(ConnTracker::default());
        tracker.spawn_tracked(std::future::pending::<()>());
        assert_eq!(tracker.active(), 1);
        tracker.cancel_all();
        assert_eq!(tracker.active(), 0);

        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        tracker.spawn_tracked(async move {
            let _ = tx.send(());
        });
        tokio::task::yield_now().await;
        assert!(rx.await.is_err(), "closed tracker 必须拒绝并丢弃新连接任务");
        assert_eq!(tracker.active(), 0);
        assert!(tracker.state.lock().unwrap().closed);
    }

    #[tokio::test]
    async fn finished_connection_is_removed_automatically() {
        let tracker = Arc::new(ConnTracker::default());
        for _ in 0..64 {
            tracker.spawn_tracked(async {});
        }
        let drained = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while tracker.active() != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(
            drained.is_ok(),
            "连接自然结束后必须自动摘除句柄，残留={}",
            tracker.active()
        );
    }
}

mod phase1_forward_tests {
    use super::*;
    use std::collections::HashSet;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone()
    }

    async fn wait_for(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        while tokio::time::Instant::now() < deadline {
            if pred() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        pred()
    }

    /// 本地 TCP 回显服务，并记录活跃连接数（用于断言对端 TCP socket 已被彻底关闭）。
    async fn spawn_counting_echo() -> (u16, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let active = Arc::new(AtomicUsize::new(0));
        let active_bg = active.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let active_conn = active_bg.clone();
                active_conn.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        match s.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if s.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    active_conn.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        (port, active)
    }

    #[derive(Default)]
    struct MockSshdControl {
        server_handle: Mutex<Option<russh::server::Handle>>,
        forward_events: Mutex<Vec<(&'static str, u32)>>,
        cancel_delay: Mutex<Duration>,
        next_dynamic_port: AtomicU64,
        direct_open_entered: Notify,
        direct_open_release: Notify,
        direct_open_count: AtomicUsize,
        closed_channels: Mutex<Vec<russh::ChannelId>>,
    }

    struct TestForwardSshd {
        ctrl: Arc<MockSshdControl>,
        echo_channels: HashSet<russh::ChannelId>,
    }

    #[async_trait::async_trait]
    impl russh::server::Handler for TestForwardSshd {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> Result<russh::server::Auth, Self::Error> {
            Ok(russh::server::Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            _channel: russh::Channel<russh::server::Msg>,
            session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            *self.ctrl.server_handle.lock().unwrap() = Some(session.handle());
            Ok(true)
        }

        async fn shell_request(
            &mut self,
            channel: russh::ChannelId,
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel);
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            _data: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel);
            session.data(channel, russh::CryptoVec::from_slice(b"pong\n"));
            session.exit_status_request(channel, 0);
            session.eof(channel);
            session.close(channel);
            Ok(())
        }

        async fn channel_open_direct_tcpip(
            &mut self,
            channel: russh::Channel<russh::server::Msg>,
            host_to_connect: &str,
            _port_to_connect: u32,
            _originator_address: &str,
            _originator_port: u32,
            _session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            self.ctrl.direct_open_count.fetch_add(1, Ordering::SeqCst);
            if host_to_connect == "reject.test" {
                return Ok(false);
            }
            if host_to_connect == "delayed.test" {
                let release = self.ctrl.direct_open_release.notified();
                tokio::pin!(release);
                release.as_mut().enable();
                self.ctrl.direct_open_entered.notify_waiters();
                release.await;
            }
            self.echo_channels.insert(channel.id());
            Ok(true)
        }

        async fn data(
            &mut self,
            channel: russh::ChannelId,
            data: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            if self.echo_channels.contains(&channel) {
                session.data(channel, russh::CryptoVec::from_slice(data));
            }
            Ok(())
        }

        async fn channel_eof(
            &mut self,
            channel: russh::ChannelId,
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            if self.echo_channels.remove(&channel) {
                session.eof(channel);
                session.close(channel);
            }
            Ok(())
        }

        async fn channel_close(
            &mut self,
            channel: russh::ChannelId,
            _session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            self.echo_channels.remove(&channel);
            self.ctrl.closed_channels.lock().unwrap().push(channel);
            Ok(())
        }

        async fn tcpip_forward(
            &mut self,
            _address: &str,
            port: &mut u32,
            session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            *self.ctrl.server_handle.lock().unwrap() = Some(session.handle());
            if *port == 0 {
                *port = self.ctrl.next_dynamic_port.fetch_add(1, Ordering::SeqCst) as u32;
            }
            self.ctrl
                .forward_events
                .lock()
                .unwrap()
                .push(("bind", *port));
            Ok(true)
        }

        async fn cancel_tcpip_forward(
            &mut self,
            _address: &str,
            port: u32,
            _session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            let delay = *self.ctrl.cancel_delay.lock().unwrap();
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            self.ctrl
                .forward_events
                .lock()
                .unwrap()
                .push(("cancel", port));
            Ok(true)
        }
    }

    struct ForwardHarness {
        app: tauri::AppHandle<tauri::test::MockRuntime>,
        ssh: Arc<crate::ssh::SshService>,
        forwards: ForwardService,
        ctrl: Arc<MockSshdControl>,
        host_id: String,
        sid: String,
        dir: std::path::PathBuf,
    }

    impl ForwardHarness {
        async fn new(tag: &str) -> Self {
            let ctrl = Arc::new(MockSshdControl::default());
            ctrl.next_dynamic_port.store(29100, Ordering::SeqCst);
            let config = Arc::new(russh::server::Config {
                keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
                auth_rejection_time: Duration::from_millis(0),
                auth_rejection_time_initial: Some(Duration::from_millis(0)),
                ..Default::default()
            });
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            {
                let ctrl = ctrl.clone();
                tokio::spawn(async move {
                    loop {
                        let Ok((socket, _)) = listener.accept().await else {
                            break;
                        };
                        let handler = TestForwardSshd {
                            ctrl: ctrl.clone(),
                            echo_channels: HashSet::new(),
                        };
                        tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
                    }
                });
            }

            let dir =
                std::env::temp_dir().join(format!("nebula-fwd-p1-{tag}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
            let remote_targets = crate::ssh::RemoteTargets::default();
            let ssh = Arc::new(crate::ssh::SshService::new(
                store.clone(),
                remote_targets.clone(),
            ));
            let forwards = ForwardService::new(remote_targets);
            let app = mock_app();
            let host_id = format!("h-{tag}");
            let sid = format!("sid-{tag}");
            ssh.connect(
                app.clone(),
                json!({
                    "id": host_id,
                    "name": tag,
                    "host": "127.0.0.1",
                    "port": port,
                    "username": "test",
                    "password": "pw",
                    "authType": "password"
                }),
                sid.clone(),
            )
            .await
            .expect("连接测试 mock sshd 失败");

            let ready = wait_for(Duration::from_secs(2), || {
                ctrl.server_handle.lock().unwrap().is_some()
            })
            .await;
            assert!(ready, "mock sshd 应捕获 server handle");

            Self {
                app,
                ssh,
                forwards,
                ctrl,
                host_id,
                sid,
                dir,
            }
        }

        fn server_handle(&self) -> russh::server::Handle {
            self.ctrl
                .server_handle
                .lock()
                .unwrap()
                .clone()
                .expect("server handle present")
        }

        async fn teardown(self) {
            self.ssh.disconnect(&self.sid).await;
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }

    async fn socks5_handshake_only(stream: &mut TcpStream, host: &str, port: u16) {
        stream.write_all(&[5, 1, 0]).await.unwrap();
        let mut resp = [0u8; 2];
        stream.read_exact(&mut resp).await.unwrap();
        assert_eq!(resp, [5, 0]);
        let mut req = vec![5u8, 1, 0, 3, host.len() as u8];
        req.extend_from_slice(host.as_bytes());
        req.extend_from_slice(&port.to_be_bytes());
        stream.write_all(&req).await.unwrap();
    }

    /// 确定性回归（Sol Wave 2 R3）：状态发布与新代次登记由 `state_publish` 串行化，
    /// 即使并发 `start()` 恰好在 `should_emit_stopped` 与 `emit_state(..., false)` 之间竞争，
    /// `forward__state` 事件顺序也严格为 `[false, true]`，绝不会出现 `[true, false]`。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn state_publish_serializes_stop_emission_against_concurrent_restart() {
        use tauri::Listener;
        let h = Arc::new(ForwardHarness::new("pub-order").await);
        let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let events_cb = events.clone();
        h.app.listen("forward__state", move |ev| {
            if let Ok(val) = serde_json::from_str::<Value>(ev.payload()) {
                events_cb.lock().unwrap().push(val);
            }
        });

        let rule = json!({
            "id": "rule-pub",
            "hostId": h.host_id,
            "type": "L",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
            "destHost": "127.0.0.1",
            "destPort": 8080,
        });
        let first_port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .expect("首次启动 L 转发");
        assert!(first_port > 0);
        events.lock().unwrap().clear();

        let (hook_entered_tx, hook_entered_rx) = oneshot::channel::<()>();
        let hook_tx = Mutex::new(Some(hook_entered_tx));
        let fired = AtomicBool::new(false);
        h.forwards.set_before_emit_stopped_hook(move || {
            if !fired.swap(true, Ordering::SeqCst) {
                if let Some(tx) = hook_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        });

        let stop_task = tokio::spawn({
            let h = h.clone();
            async move {
                h.forwards
                    .stop_async(&h.app, h.ssh.clone(), "rule-pub")
                    .await
            }
        });

        tokio::time::timeout(Duration::from_secs(2), hook_entered_rx)
            .await
            .expect("等待进入 emit_stopped 临界区超时")
            .unwrap();

        // 正在旧代 check 与 emit 间隙发起真实重启：必须被 state_publish 串行排在 false 之后
        let restart_task = tokio::spawn({
            let h = h.clone();
            let r = rule.clone();
            async move { h.forwards.start(h.app.clone(), h.ssh.clone(), &r).await }
        });

        assert!(stop_task.await.unwrap());
        let restarted_port = restart_task.await.unwrap().expect("重启 L 转发");
        assert!(restarted_port > 0);

        let seq: Vec<bool> = events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e["ruleId"] == "rule-pub")
            .filter_map(|e| e["running"].as_bool())
            .collect();
        assert_eq!(
            seq,
            vec![false, true],
            "事件序列必须严格为 [false, true]，绝不可因竞态出现 [true, false]"
        );

        assert!(
            h.forwards
                .stop_async(&h.app, h.ssh.clone(), "rule-pub")
                .await
        );
    }

    /// 第一优先：停止 R 规则时，在主 SSH 保持在线的前提下，既有活跃流必须迅速 EOF/报错，
    /// 任务数、许可数与本机目标 socket 全部归零。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn remote_forward_stop_cancels_active_stream_while_ssh_stays_alive() {
        let h = ForwardHarness::new("r-stop").await;
        h.forwards.set_max_conns_per_rule(4);
        let (echo_port, echo_active) = spawn_counting_echo().await;
        let rule = json!({
            "id": "rule-r-active",
            "hostId": h.host_id,
            "type": "R",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
            "destHost": "127.0.0.1",
            "destPort": echo_port,
        });
        let bound_port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .expect("启动 R 转发");
        let tracker = h.forwards.tracker_for("rule-r-active").unwrap();
        assert_eq!(tracker.max_conns(), 4);
        assert_eq!(tracker.available_permits(), 4);

        // 服务端打开一条 forwarded-tcpip 流并完成真实双向回显
        let srv = h.server_handle();
        let ch = srv
            .channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 51001)
            .await
            .expect("打开 forwarded-tcpip");
        let mut remote_stream = ch.into_stream();
        remote_stream.write_all(b"hello-r").await.unwrap();
        let mut got = [0u8; 7];
        tokio::time::timeout(Duration::from_secs(2), remote_stream.read_exact(&mut got))
            .await
            .expect("R 转发回显超时")
            .expect("R 转发回显失败");
        assert_eq!(&got, b"hello-r");
        assert_eq!(h.forwards.active_connections("rule-r-active"), 1);
        assert_eq!(tracker.live_tasks(), 1);
        assert_eq!(h.forwards.available_permits("rule-r-active"), Some(3));
        assert_eq!(echo_active.load(Ordering::SeqCst), 1);

        // 保持主 SSH 在线，仅停止 R 规则
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-r-active"));
        assert_eq!(tracker.active(), 0);
        assert_eq!(h.forwards.active_connections("rule-r-active"), 0);
        assert!(h.forwards.remote_targets.lock().unwrap().is_empty());

        // 1. 远端 SSH 流必须在期限内收到 EOF 或错误（不再继续传输）
        let mut buf = [0u8; 16];
        let remote_closed =
            tokio::time::timeout(Duration::from_secs(2), remote_stream.read(&mut buf)).await;
        match remote_closed {
            Ok(Ok(0)) | Ok(Err(_)) => {}
            other => panic!("停止 R 规则后远端流必须立即关闭/EOF, got {:?}", other),
        }

        // 2. 本机目标 TCP 连接、受跟踪任务与并发许可全部回落归零
        let drained = wait_for(Duration::from_secs(2), || {
            tracker.live_tasks() == 0
                && tracker.available_permits() == 4
                && echo_active.load(Ordering::SeqCst) == 0
        })
        .await;
        assert!(
            drained,
            "停止 R 规则后任务/许可/本地连接必须归零: live={} permits={} echo={}",
            tracker.live_tasks(),
            tracker.available_permits(),
            echo_active.load(Ordering::SeqCst)
        );

        // 3. 主 SSH 会话必须保持在线且可正常 exec
        let (code, out) = h
            .ssh
            .exec(&h.sid, "ping")
            .await
            .expect("停止 R 规则后主 SSH 会话必须保持可用");
        assert_eq!(code, 0);
        assert_eq!(out.trim(), "pong");

        h.teardown().await;
    }

    /// 第一优先：立即重启同规则/同固定端口的 R 转发，旧代延迟 cancel_tcpip_forward 与旧流清理
    /// 绝不影响新代监听与新流转发。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn remote_forward_immediate_restart_isolated_from_old_generation_cleanup() {
        let h = ForwardHarness::new("r-restart").await;
        // 故意给旧代 cancel_tcpip_forward 加 80ms 延迟，放大 stop -> 立即 start 的竞态窗口
        *h.ctrl.cancel_delay.lock().unwrap() = Duration::from_millis(80);
        let (echo_port, echo_active) = spawn_counting_echo().await;
        let rule = json!({
            "id": "rule-r-same",
            "hostId": h.host_id,
            "type": "R",
            "bindHost": "127.0.0.1",
            "bindPort": 29222,
            "destHost": "127.0.0.1",
            "destPort": echo_port,
        });

        // 代次 1：建立并激活一条流
        let port1 = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .expect("代次 1 启动失败");
        assert_eq!(port1, 29222);
        let tracker1 = h.forwards.tracker_for("rule-r-same").unwrap();
        let gen1 = tracker1.generation();

        let srv = h.server_handle();
        let mut s1 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", 29222, "127.0.0.1", 52001)
            .await
            .unwrap()
            .into_stream();
        s1.write_all(b"gen1").await.unwrap();
        let mut b1 = [0u8; 4];
        s1.read_exact(&mut b1).await.unwrap();
        assert_eq!(&b1, b"gen1");

        // 停止代次 1 后不等待，立即重启同一条 R 规则（同 ID、同固定端口）
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-r-same"));
        let port2 = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .expect("立即重启代次 2 应成功");
        assert_eq!(port2, 29222);
        let tracker2 = h.forwards.tracker_for("rule-r-same").unwrap();
        let gen2 = tracker2.generation();
        assert!(gen2 > gen1, "新代必须分配严格递增的 generation");

        // 服务端事件必须严格先 cancel 旧代、再 bind 新代，杜绝旧 cancel 晚到误杀新代
        assert_eq!(
            *h.ctrl.forward_events.lock().unwrap(),
            vec![("bind", 29222), ("cancel", 29222), ("bind", 29222)]
        );

        // 旧流必须已关闭，且旧 tracker 任务归零
        let mut tail = [0u8; 8];
        let old_closed = tokio::time::timeout(Duration::from_secs(2), s1.read(&mut tail)).await;
        assert!(matches!(old_closed, Ok(Ok(0)) | Ok(Err(_))));
        assert!(wait_for(Duration::from_secs(2), || tracker1.live_tasks() == 0).await);

        // 代次 2 的新流必须正常转发，不受旧代清理影响
        let mut s2 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", 29222, "127.0.0.1", 52002)
            .await
            .unwrap()
            .into_stream();
        s2.write_all(b"gen2-ok").await.unwrap();
        let mut b2 = [0u8; 7];
        tokio::time::timeout(Duration::from_secs(2), s2.read_exact(&mut b2))
            .await
            .expect("代次 2 流超时")
            .expect("代次 2 流读取失败");
        assert_eq!(&b2, b"gen2-ok");
        assert_eq!(tracker2.active(), 1);
        assert_eq!(tracker2.live_tasks(), 1);

        // 停止代次 2 后全部归零
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-r-same"));
        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker2.live_tasks() == 0 && echo_active.load(Ordering::SeqCst) == 0
            })
            .await
        );
        h.teardown().await;
    }

    /// 远程转发并发上限：满额时立即非阻塞拒收多余回连（不卡 SSH 会话），旧流释放后归还许可。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn remote_forward_concurrency_cap_enforced_and_permits_returned() {
        let h = ForwardHarness::new("r-cap").await;
        h.forwards.set_max_conns_per_rule(2);
        let (echo_port, echo_active) = spawn_counting_echo().await;
        let rule = json!({
            "id": "rule-r-cap",
            "hostId": h.host_id,
            "type": "R",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
            "destHost": "127.0.0.1",
            "destPort": echo_port,
        });
        let bound_port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .unwrap();
        let tracker = h.forwards.tracker_for("rule-r-cap").unwrap();
        let srv = h.server_handle();

        // 占满 2 个并发许可
        let mut s1 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 53001)
            .await
            .unwrap()
            .into_stream();
        s1.write_all(b"a").await.unwrap();
        let mut b = [0u8; 1];
        s1.read_exact(&mut b).await.unwrap();

        let mut s2 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 53002)
            .await
            .unwrap()
            .into_stream();
        s2.write_all(b"b").await.unwrap();
        s2.read_exact(&mut b).await.unwrap();

        assert_eq!(tracker.active(), 2);
        assert_eq!(tracker.available_permits(), 0);

        // 第 3 条回连超出上限：必须非阻塞关闭，绝不阻塞 SSH 会话
        let mut s3 = tokio::time::timeout(
            Duration::from_secs(2),
            srv.channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 53003),
        )
        .await
        .expect("满额拒收绝不能阻塞 SSH 回调")
        .unwrap()
        .into_stream();
        let mut extra = [0u8; 8];
        let s3_res = tokio::time::timeout(Duration::from_secs(2), s3.read(&mut extra)).await;
        assert!(
            matches!(s3_res, Ok(Ok(0)) | Ok(Err(_))),
            "超额回连必须立刻关闭, got {:?}",
            s3_res
        );
        assert_eq!(tracker.active(), 2);

        // 正常关闭 s1 → 归还 1 个许可，随后第 4 条回连可成功建立
        s1.shutdown().await.unwrap();
        drop(s1);
        assert!(
            wait_for(Duration::from_secs(2), || tracker.available_permits() == 1).await,
            "旧流退出后必须归还并发许可"
        );
        let mut s4 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 53004)
            .await
            .unwrap()
            .into_stream();
        s4.write_all(b"c").await.unwrap();
        s4.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"c");

        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-r-cap"));
        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker.live_tasks() == 0
                    && tracker.available_permits() == 2
                    && echo_active.load(Ordering::SeqCst) == 0
            })
            .await
        );
        h.teardown().await;
    }

    /// P1：SOCKS5 半握手（0 字节、发完方法协商停顿、慢速滴灌）必须在整体截止时间内超时释放，
    /// 任务数、许可数与进程 FD 数全部回落。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn socks5_partial_handshake_times_out_and_reclaims_resources() {
        let h = ForwardHarness::new("d-timeout").await;
        h.forwards
            .set_socks5_handshake_timeout(Duration::from_millis(120));
        h.forwards.set_max_conns_per_rule(8);
        let rule = json!({
            "id": "rule-d-to",
            "hostId": h.host_id,
            "type": "D",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
        });
        let port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .unwrap();
        let tracker = h.forwards.tracker_for("rule-d-to").unwrap();

        // 1. 0 字节静默挂起
        let mut silent = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        let mut buf = [0u8; 16];
        let r = tokio::time::timeout(Duration::from_secs(2), silent.read(&mut buf)).await;
        assert!(
            matches!(r, Ok(Ok(0)) | Ok(Err(_))),
            "0 字节半握手必须超时断开, got {:?}",
            r
        );
        drop(silent);

        // 2. 完成方法协商后只发半个 IPv4 请求并挂起
        let mut half = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        half.write_all(&[5, 1, 0]).await.unwrap();
        let mut meth = [0u8; 2];
        half.read_exact(&mut meth).await.unwrap();
        assert_eq!(meth, [5, 0]);
        half.write_all(&[5, 1, 0, 1, 127, 0]).await.unwrap();
        let r2 = tokio::time::timeout(Duration::from_secs(2), half.read(&mut buf)).await;
        assert!(
            matches!(r2, Ok(Ok(0)) | Ok(Err(_))),
            "不完整 CONNECT 请求必须超时断开, got {:?}",
            r2
        );
        drop(half);

        // 3. 慢速滴灌（每 50ms 发 1 字节）仍受整体 120ms 截止时间约束，不能靠缓慢喂字节续命
        let mut drip = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        let drip_started = tokio::time::Instant::now();
        let drip_bytes = [5u8, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 0, 80];
        let mut timed_out = false;
        for &byte in &drip_bytes {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if drip.write_all(&[byte]).await.is_err() {
                timed_out = true;
                break;
            }
            if drip_started.elapsed() > Duration::from_millis(350) {
                break;
            }
        }
        if !timed_out {
            let mut rest = [0u8; 16];
            // 读掉可能已回的 [5, 0] 后，连接必须已被服务端关闭
            loop {
                match tokio::time::timeout(Duration::from_secs(1), drip.read(&mut rest)).await {
                    Ok(Ok(0)) | Ok(Err(_)) => {
                        timed_out = true;
                        break;
                    }
                    Ok(Ok(_)) => continue,
                    Err(_) => break,
                }
            }
        }
        assert!(timed_out, "慢速滴灌必须命中整体握手截止时间");
        drop(drip);

        // 4. 多轮并发与串行半握手后，每条客户端均收到对端关闭（证明服务端 socket FD 已关闭），
        //    且受跟踪任务数、活跃计数与并发许可全部归零回落。
        let mut stalled = Vec::new();
        for _ in 0..8 {
            let mut s = TcpStream::connect(("127.0.0.1", port as u16))
                .await
                .unwrap();
            let _ = s.write_all(&[5, 1]).await;
            stalled.push(s);
        }
        for mut s in stalled {
            let r = tokio::time::timeout(Duration::from_secs(2), s.read(&mut buf)).await;
            assert!(
                matches!(r, Ok(Ok(0)) | Ok(Err(_))),
                "批量半握手必须全部超时关闭（释放服务端 socket FD）, got {:?}",
                r
            );
            drop(s);
        }

        let reclaimed = wait_for(Duration::from_secs(2), || {
            tracker.active() == 0 && tracker.live_tasks() == 0 && tracker.available_permits() == 8
        })
        .await;
        assert!(
            reclaimed,
            "半握手超时后任务与许可必须全部归零: active={} live={} permits={}",
            tracker.active(),
            tracker.live_tasks(),
            tracker.available_permits()
        );

        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-d-to"));
        h.teardown().await;
    }

    /// P1：SOCKS5 必须在 SSH direct-tcpip 成功之后才回成功应答；
    /// 建连阶段不受握手超时影响；通道失败时返回非 0 SOCKS5 错误应答并干净关闭。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn socks5_reply_ordering_and_channel_open_failure_error_reply() {
        let h = ForwardHarness::new("d-order").await;
        h.forwards
            .set_socks5_handshake_timeout(Duration::from_millis(120));
        let rule = json!({
            "id": "rule-d-order",
            "hostId": h.host_id,
            "type": "D",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
        });
        let port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .unwrap();
        let tracker = h.forwards.tracker_for("rule-d-order").unwrap();

        // A. SSH 开通道被卡住 220ms（大于 120ms 握手超时）：
        //    期间客户端绝不能提前收到成功应答，放行后才收到 [5, 0, ...] 且可正常转发。
        let mut s_ok = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        {
            let entered = h.ctrl.direct_open_entered.notified();
            tokio::pin!(entered);
            entered.as_mut().enable();
            socks5_handshake_only(&mut s_ok, "delayed.test", 80).await;
            tokio::time::timeout(Duration::from_secs(2), entered)
                .await
                .expect("服务端应收到 delayed.test 的 direct-tcpip 请求");
        }

        let mut probe = [0u8; 10];
        let early = tokio::time::timeout(Duration::from_millis(220), s_ok.read(&mut probe)).await;
        assert!(
            early.is_err(),
            "SSH direct-tcpip 尚未成功前绝不能回发 SOCKS5 应答, got {:?}",
            early
        );
        assert_eq!(tracker.active(), 1, "开通道期间不应被 120ms 握手超时误杀");

        // 放行 SSH 通道打开 → 现在收到成功应答并可正常双向通信
        h.ctrl.direct_open_release.notify_waiters();
        let mut reply = [0u8; 10];
        tokio::time::timeout(Duration::from_secs(2), s_ok.read_exact(&mut reply))
            .await
            .expect("放行后应尽快收到 SOCKS5 成功应答")
            .expect("读取 SOCKS5 成功应答失败");
        assert_eq!(reply[0], 5);
        assert_eq!(reply[1], 0x00);
        s_ok.write_all(b"after-open").await.unwrap();
        let mut echo = [0u8; 10];
        s_ok.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"after-open");
        drop(s_ok);

        // B. SSH 开通道失败（reject.test）→ 客户端必须收到非 0 错误应答并干净关闭
        let mut s_err = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        socks5_handshake_only(&mut s_err, "reject.test", 80).await;
        let mut err_reply = [0u8; 10];
        tokio::time::timeout(Duration::from_secs(2), s_err.read_exact(&mut err_reply))
            .await
            .expect("通道失败应返回 SOCKS5 错误应答")
            .expect("读取 SOCKS5 错误应答失败");
        assert_eq!(err_reply[0], 5);
        assert_ne!(
            err_reply[1], 0x00,
            "通道失败绝不能回复成功 (0x00), got {:?}",
            err_reply
        );
        let mut eof_buf = [0u8; 8];
        let closed = tokio::time::timeout(Duration::from_secs(2), s_err.read(&mut eof_buf)).await;
        assert!(matches!(closed, Ok(Ok(0)) | Ok(Err(_))));
        drop(s_err);

        // 校验常见错误码映射
        assert_eq!(socks5_error_reply_code("ConnectFailed"), 0x05);
        assert_eq!(socks5_error_reply_code("AdministrativelyProhibited"), 0x02);
        assert_eq!(socks5_error_reply_code("HostUnreachable"), 0x04);
        assert_eq!(socks5_error_reply_code("远端打开会话通道超时"), 0x01);

        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker.active() == 0 && tracker.live_tasks() == 0
            })
            .await
        );
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-d-order"));
        h.teardown().await;
    }

    /// P1：已建立的空闲 SOCKS5 连接在超过握手超时之后依然存活可用，且停止规则后被取消归零。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn socks5_established_idle_connection_survives_past_handshake_timeout() {
        let h = ForwardHarness::new("d-idle").await;
        h.forwards
            .set_socks5_handshake_timeout(Duration::from_millis(100));
        let rule = json!({
            "id": "rule-d-idle",
            "hostId": h.host_id,
            "type": "D",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
        });
        let port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .unwrap();
        let tracker = h.forwards.tracker_for("rule-d-idle").unwrap();

        let mut s = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        socks5_handshake_only(&mut s, "ok.test", 8080).await;
        let mut reply = [0u8; 10];
        s.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[1], 0x00);

        s.write_all(b"first").await.unwrap();
        let mut got = [0u8; 5];
        s.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"first");

        // 空闲静置远超 100ms 握手超时
        tokio::time::sleep(Duration::from_millis(280)).await;
        s.write_all(b"alive").await.unwrap();
        s.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"alive");
        assert_eq!(tracker.active(), 1);

        // 停止 D 规则后既有连接立即断开，且远端通道收到 Close、计数归零
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-d-idle"));
        let mut rest = [0u8; 8];
        let closed = tokio::time::timeout(Duration::from_secs(2), s.read(&mut rest)).await;
        assert!(matches!(closed, Ok(Ok(0)) | Ok(Err(_))));
        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker.active() == 0
                    && tracker.live_tasks() == 0
                    && !h.ctrl.closed_channels.lock().unwrap().is_empty()
            })
            .await
        );
        h.teardown().await;
    }

    /// P1：本地转发(L)中，一条慢 SSH 开通道绝不能阻塞后续并发本地连接的 accept 与建连转发。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_forward_slow_channel_open_does_not_block_concurrent_connections() {
        let (echo_port, _echo_active) = spawn_counting_echo().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fwd_port = listener.local_addr().unwrap().port();
        let tracker = Arc::new(ConnTracker::new(next_rule_generation(), 4));

        let call_seq = Arc::new(AtomicUsize::new(0));
        let first_entered = Arc::new(Notify::new());
        let first_release = Arc::new(Notify::new());

        let loop_task = {
            let call_seq = call_seq.clone();
            let first_entered = first_entered.clone();
            let first_release = first_release.clone();
            spawn_accept_loop(listener, tracker.clone(), move |sock| {
                let seq = call_seq.fetch_add(1, Ordering::SeqCst);
                let first_entered = first_entered.clone();
                let first_release = first_release.clone();
                async move {
                    if seq == 0 {
                        let wait = first_release.notified();
                        tokio::pin!(wait);
                        wait.as_mut().enable();
                        first_entered.notify_waiters();
                        wait.await;
                    }
                    if let Ok(remote) = TcpStream::connect(("127.0.0.1", echo_port)).await {
                        pump(sock, remote).await;
                    }
                }
            })
        };

        // 连接 #1 触发慢开通道并停在等待处
        let entered = first_entered.notified();
        tokio::pin!(entered);
        entered.as_mut().enable();
        let mut slow_client = TcpStream::connect(("127.0.0.1", fwd_port)).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), entered)
            .await
            .expect("第 1 条连接应进入建连阶段");
        assert_eq!(tracker.active(), 1);
        assert_eq!(tracker.available_permits(), 3);

        // 连接 #1 仍阻塞在建连阶段时，连接 #2 必须立即被 accept 并完成完整回显
        let mut fast_client = TcpStream::connect(("127.0.0.1", fwd_port)).await.unwrap();
        fast_client.write_all(b"fast-path").await.unwrap();
        let mut buf = [0u8; 9];
        tokio::time::timeout(Duration::from_secs(2), fast_client.read_exact(&mut buf))
            .await
            .expect("慢建连绝不能阻塞后续并发连接")
            .expect("连接 #2 回显失败");
        assert_eq!(&buf, b"fast-path");
        assert_eq!(tracker.active(), 2);

        // 放行连接 #1 后也能正常完成回显
        first_release.notify_waiters();
        slow_client.write_all(b"slow-path").await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), slow_client.read_exact(&mut buf))
            .await
            .expect("放行后连接 #1 回显超时")
            .expect("连接 #1 回显失败");
        assert_eq!(&buf, b"slow-path");

        drop(fast_client);
        drop(slow_client);
        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker.active() == 0
                    && tracker.live_tasks() == 0
                    && tracker.available_permits() == 4
            })
            .await
        );
        loop_task.abort();
        tracker.cancel_all();
    }

    /// P1：每规则并发上限生效（L 与 D 均受限），满额时暂停接收，关闭连接归还许可，
    /// 且满额状态下 stop() 仍能立刻取消并清零全部计数。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_and_dynamic_per_rule_concurrency_cap_and_stop_cleanup() {
        let h = ForwardHarness::new("ld-cap").await;
        h.forwards.set_max_conns_per_rule(2);
        h.forwards
            .set_socks5_handshake_timeout(Duration::from_millis(120));

        // --- 本地转发 L 并发上限 ---
        let l_rule = json!({
            "id": "rule-l-cap",
            "hostId": h.host_id,
            "type": "L",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
            "destHost": "127.0.0.1",
            "destPort": 8080,
        });
        let l_port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &l_rule)
            .await
            .unwrap();
        let l_tracker = h.forwards.tracker_for("rule-l-cap").unwrap();
        assert_eq!(l_tracker.available_permits(), 2);

        let mut c1 = TcpStream::connect(("127.0.0.1", l_port as u16))
            .await
            .unwrap();
        c1.write_all(b"11").await.unwrap();
        let mut b = [0u8; 2];
        c1.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"11");

        let mut c2 = TcpStream::connect(("127.0.0.1", l_port as u16))
            .await
            .unwrap();
        c2.write_all(b"22").await.unwrap();
        c2.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"22");
        assert_eq!(l_tracker.active(), 2);
        assert_eq!(l_tracker.available_permits(), 0);

        // 第 3 条连接在满额期间不得被 accept/转发（active 严格 <= 2）
        let mut c3 = TcpStream::connect(("127.0.0.1", l_port as u16))
            .await
            .unwrap();
        c3.write_all(b"33").await.unwrap();
        let blocked = tokio::time::timeout(Duration::from_millis(150), c3.read_exact(&mut b)).await;
        assert!(blocked.is_err(), "满额时第 3 条连接应等待并发许可");
        assert_eq!(l_tracker.active(), 2);

        // 释放 c1 → 归还许可 → c3 立即被 accept 并完成回显
        drop(c1);
        tokio::time::timeout(Duration::from_secs(2), c3.read_exact(&mut b))
            .await
            .expect("释放许可后第 3 条连接应立即获得服务")
            .expect("c3 回显失败");
        assert_eq!(&b, b"33");
        assert_eq!(l_tracker.active(), 2);
        assert_eq!(l_tracker.available_permits(), 0);

        // 满额状态下停止 L 规则：必须立刻取消，c2/c3 均断开且计数归零
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-l-cap"));
        assert_eq!(l_tracker.active(), 0);
        let mut rest = [0u8; 8];
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), c2.read(&mut rest)).await,
            Ok(Ok(0)) | Ok(Err(_))
        ));
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), c3.read(&mut rest)).await,
            Ok(Ok(0)) | Ok(Err(_))
        ));
        assert!(
            wait_for(Duration::from_secs(2), || {
                l_tracker.live_tasks() == 0 && l_tracker.available_permits() == 2
            })
            .await
        );

        // --- 动态转发 D 并发上限（许可覆盖半握手与活跃转发全周期）---
        let d_rule = json!({
            "id": "rule-d-cap",
            "hostId": h.host_id,
            "type": "D",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
        });
        let d_port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &d_rule)
            .await
            .unwrap();
        let d_tracker = h.forwards.tracker_for("rule-d-cap").unwrap();

        // 1 条已建连 + 1 条半握手挂起，占满 2 个许可
        let mut d1 = TcpStream::connect(("127.0.0.1", d_port as u16))
            .await
            .unwrap();
        socks5_handshake_only(&mut d1, "ok.test", 80).await;
        let mut rep = [0u8; 10];
        d1.read_exact(&mut rep).await.unwrap();
        assert_eq!(rep[1], 0x00);

        let mut d_stall = TcpStream::connect(("127.0.0.1", d_port as u16))
            .await
            .unwrap();
        d_stall.write_all(&[5, 1]).await.unwrap();
        assert!(
            wait_for(Duration::from_secs(1), || d_tracker.active() == 2).await,
            "半握手也必须计入每规则并发配额"
        );
        assert_eq!(d_tracker.available_permits(), 0);

        // 半握手 120ms 超时释放后，第 3 条合法 SOCKS5 连接立即获得许可并成功建连
        let mut d3 = TcpStream::connect(("127.0.0.1", d_port as u16))
            .await
            .unwrap();
        socks5_handshake_only(&mut d3, "ok.test", 80).await;
        tokio::time::timeout(Duration::from_secs(2), d3.read_exact(&mut rep))
            .await
            .expect("半握手超时释放许可后，排队客户端应成功完成握手")
            .expect("d3 应答读取失败");
        assert_eq!(rep[1], 0x00);
        drop(d_stall);

        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-d-cap"));
        assert!(
            wait_for(Duration::from_secs(2), || {
                d_tracker.active() == 0
                    && d_tracker.live_tasks() == 0
                    && d_tracker.available_permits() == 2
            })
            .await
        );
        drop(d1);
        drop(d3);

        h.teardown().await;
    }

    /// 回归：在 `current_thread` 运行时下，`spawn_remote_forward_channel` 在任务首次 poll 前
    /// 即被 `cancel_all()` 取消时，`AutoCloseChannel` 必须在未 poll 的 Drop 路径上发送
    /// `SSH_MSG_CHANNEL_CLOSE`，同时 `live_tasks` 与并发许可全部归零；
    /// 而当 tracker 已关闭或满载拒绝时，不构造 `AutoCloseChannel`（保留调用方原关闭路径）。
    #[tokio::test(flavor = "current_thread")]
    async fn remote_forward_channel_cancelled_before_first_poll_closes_ssh_channel_and_reclaims_counts(
    ) {
        let h = ForwardHarness::new("r-unpolled").await;

        // 1. 获取真实 russh::Channel 并登记到独立 RemoteTarget（指向不可达端口无需实际建连）
        let ch = h
            .ssh
            .direct_tcpip_channel(&h.sid, "ok.test", 8080, "127.0.0.1", 0)
            .await
            .expect("打开测试 SSH 通道");
        let tracker = Arc::new(ConnTracker::new(next_rule_generation(), 2));
        let target = RemoteTarget {
            dest_host: "127.0.0.1".into(),
            dest_port: 1,
            rule_id: "rule-r-unpolled".into(),
            generation: tracker.generation(),
            tracker: tracker.clone(),
        };

        assert!(h.ctrl.closed_channels.lock().unwrap().is_empty());

        // current_thread 下连续调用 spawn 与 cancel_all，不经过任何 .await，
        // 确定性保证被 spawn 的任务在首次 poll 之前就被取消。
        assert!(spawn_remote_forward_channel(&target, ch));
        assert_eq!(tracker.active(), 1);
        assert_eq!(tracker.live_tasks(), 1);
        assert_eq!(tracker.available_permits(), 1);

        tracker.cancel_all();
        assert_eq!(tracker.active(), 0);

        let reclaimed = wait_for(Duration::from_secs(2), || {
            tracker.live_tasks() == 0
                && tracker.available_permits() == 2
                && !h.ctrl.closed_channels.lock().unwrap().is_empty()
        })
        .await;
        assert!(
            reclaimed,
            "未 poll 即取消时必须关闭 SSH 通道并回收计数与许可: live={} permits={} closed={}",
            tracker.live_tasks(),
            tracker.available_permits(),
            h.ctrl.closed_channels.lock().unwrap().len()
        );

        // 2. 已关闭 tracker 拒绝登记时，不构造 AutoCloseChannel（不自行发送 SSH_MSG_CHANNEL_CLOSE），
        //    由调用方（handler.rs）按原路径 session.close(channel_id) 处理。
        let closed_before = h.ctrl.closed_channels.lock().unwrap().len();
        let ch_rejected = h
            .ssh
            .direct_tcpip_channel(&h.sid, "ok.test", 8080, "127.0.0.1", 0)
            .await
            .expect("打开拒绝路径测试 SSH 通道");
        assert!(!spawn_remote_forward_channel(&target, ch_rejected));
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            h.ctrl.closed_channels.lock().unwrap().len(),
            closed_before,
            "拒绝登记时不得构造 AutoCloseChannel 触发重复关闭"
        );
        assert_eq!(tracker.live_tasks(), 0);
        assert_eq!(tracker.available_permits(), 2);

        h.teardown().await;
    }
}
