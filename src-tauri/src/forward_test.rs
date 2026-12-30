use super::*;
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

/// 确定性时序验证：业务 future 正在执行首次 poll 时并发调用 `cancel_all()`，
/// `cancel_all()` 必须等待该首次 poll 结束才返回；返回后既不会有首次 poll 仍在途，
/// 也不会再次 poll（即便首次 poll 自唤醒），且计数与许可全部回收。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_all_waits_for_in_flight_first_poll_and_prevents_poll_after_return() {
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

    let (cancel_done_tx, cancel_done_rx) = std::sync::mpsc::channel::<()>();
    let t_cancel = tracker.clone();
    let cancel_thread = std::thread::spawn(move || {
        t_cancel.cancel_all();
        let _ = cancel_done_tx.send(());
    });

    // 等到 cancel_all 已设置关闭标记并摘除句柄，确认它正在等待首次 poll 退出而未提前返回
    assert!(
        wait_for(Duration::from_secs(2), || {
            tracker.is_closed() && tracker.active() == 0
        })
        .await
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        !first_poll_finished.load(Ordering::SeqCst),
        "释放前首次 poll 应仍在途"
    );
    assert!(
        cancel_done_rx.try_recv().is_err(),
        "首次 poll 尚未结束前 cancel_all 绝不能提前返回"
    );

    // 放行首次 poll 后，cancel_all 应立即完成，且此时 first_poll_finished 已为 true
    release_tx.send(()).unwrap();
    cancel_done_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("首次 poll 结束后 cancel_all 应迅速返回");
    cancel_thread.join().expect("cancel 线程不应 panic");

    assert!(
        first_poll_finished.load(Ordering::SeqCst),
        "cancel_all 返回时在途首次 poll 必须已完成"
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

/// 确定性回归：首次 poll 内 panic 不会阻塞正在等待的 `cancel_all()`，且计数与许可全部回收。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn first_poll_panic_unblocks_waiting_cancel_all_and_reclaims_counts() {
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

    let (cancel_done_tx, cancel_done_rx) = std::sync::mpsc::channel::<()>();
    let t_cancel = tracker.clone();
    let cancel_thread = std::thread::spawn(move || {
        t_cancel.cancel_all();
        let _ = cancel_done_tx.send(());
    });

    assert!(wait_for(Duration::from_secs(2), || tracker.is_closed()).await);
    release_tx.send(()).unwrap();
    cancel_done_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("首次 poll panic 后必须释放 FirstPollGuard 并唤醒 cancel_all");
    cancel_thread.join().expect("cancel 线程不应 panic");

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

    // 两条首次 poll 同时重入 cancel_all 必须无互锁完成
    ext_ready_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("双线程首次 poll 同时重入 cancel_all 不得互锁");
    assert!(tracker.is_closed());

    // 此时两条首次 poll 仍在途：普通外部 cancel_all 必须等待它们排空后才返回
    let (ext_cancel_done_tx, ext_cancel_done_rx) = std::sync::mpsc::channel::<()>();
    let t_ext = tracker.clone();
    let ext_thread = std::thread::spawn(move || {
        t_ext.cancel_all();
        let _ = ext_cancel_done_tx.send(());
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(finished.load(Ordering::SeqCst), 0);
    assert!(
        ext_cancel_done_rx.try_recv().is_err(),
        "普通外部 cancel_all 仍须等待在途首次 poll 排空"
    );

    release_tx1.send(()).unwrap();
    release_tx2.send(()).unwrap();
    ext_cancel_done_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("两条首次 poll 结束后外部 cancel_all 应立即返回");
    ext_thread.join().expect("外部 cancel 线程不应 panic");
    assert_eq!(finished.load(Ordering::SeqCst), 2);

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
