use super::*;
use crate::sftp_mock::{Fixture, MockSftpOpts};
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::Mutex as StdMutex;

fn app_state_for_fx(fx: &Fixture) -> Arc<AppState> {
    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    Arc::new(AppState {
        store: store.clone(),
        ssh: fx.ssh.clone(),
        rdp: crate::rdp::RdpService::new(store.clone(), fx.ssh.clone()),
        vnc: crate::vnc::VncService::new(store.clone(), fx.ssh.clone()),
        forwards: crate::forward::ForwardService::new(crate::ssh::RemoteTargets::default()),
        transfers: Arc::new(crate::transfer::TransferManager::new(
            fx.ssh.clone(),
            fx.dir.join("ledger"),
        )),
        transfer_aborts: Arc::new(StdMutex::new(HashMap::new())),
        force_exit: AtomicBool::new(false),
        monitors: StdMutex::new(HashMap::new()),
        logs: StdMutex::new(HashMap::new()),
        log_hosts: StdMutex::new(HashMap::new()),
        ai_aborts: Arc::new(StdMutex::new(HashMap::new())),
        batch_aborts: Arc::new(StdMutex::new(HashMap::new())),
        test_results: Arc::new(StdMutex::new(HashMap::new())),
        test_mode: true,
        ai_threads: Arc::new(crate::ai_threads::AiThreads::load(fx.dir.join("threads"))),
        updater: Default::default(),
    })
}

fn list_dir_names(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_cancel_and_overwrite_commit_gate_are_strictly_mutually_exclusive() {
    let orig = b"original-bytes-before-cancel-race".to_vec();
    let remote = b"new-remote-bytes-after-download".to_vec();

    // 1) 取消落在 symlink_metadata 之后、commit gate 之前：
    //    sftp:cancel 返回 ok:true，下载门闩随后拒绝进入 rename，旧文件逐字节不变、无临时文件残留。
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(remote.clone()),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let state = app_state_for_fx(&fx);
        let sub = fx.local("gate-cancel-wins");
        std::fs::create_dir_all(&sub).unwrap();
        let target = sub.join("app.conf");
        std::fs::write(&target, &orig).unwrap();

        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel::<()>();
        let task_id = "dl-gate-cancel-wins";

        let dl_state = state.clone();
        let dl_app = fx.app.clone();
        let dl_sid = fx.sid.clone();
        let dl_target = target.to_string_lossy().to_string();
        let dl_task = tokio::spawn(async move {
            with_transfer_abort_gate(&dl_state, Some(task_id), |cancel, gate| async move {
                let hooks = crate::sftp::DownloadTestHooks {
                    before_overwrite_commit: Some(Box::new(move || {
                        entered_tx.send(()).unwrap();
                        resume_rx.recv().unwrap();
                    })),
                    after_overwrite_gate: None,
                    ..Default::default()
                };
                crate::sftp::download_with_policy_for_test(
                    sftp,
                    dl_app,
                    dl_sid,
                    "/remote/app.conf",
                    &dl_target,
                    "download",
                    "overwrite",
                    Some(task_id),
                    cancel,
                    gate,
                    hooks,
                )
                .await
            })
            .await
        });

        tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
            .await
            .unwrap();

        let cancel_res = dispatch(
            fx.app.clone(),
            &state,
            "sftp:cancel",
            json!({ "taskId": task_id }),
        )
        .await
        .unwrap();
        assert_eq!(cancel_res["ok"], json!(true));
        assert_eq!(
            cancel_res["data"]["ok"],
            json!(true),
            "门闩前取消应被明确接受: {cancel_res}"
        );

        resume_tx.send(()).unwrap();
        let dl_res = dl_task.await.unwrap().expect("取消应返回 cancelled 回包");
        assert_eq!(dl_res["cancelled"], json!(true));
        assert_eq!(
            std::fs::read(&target).unwrap(),
            orig,
            "取消被接受后绝不允许覆盖旧文件"
        );
        assert_eq!(list_dir_names(&sub), vec!["app.conf".to_string()]);
    }

    // 2) commit gate 先于 sftp:cancel 放行进入 rename：
    //    sftp:cancel 必须返回 gone:true（不得假装接受取消），覆盖正常提交。
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(remote.clone()),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let state = app_state_for_fx(&fx);
        let sub = fx.local("gate-commit-wins");
        std::fs::create_dir_all(&sub).unwrap();
        let target = sub.join("app.conf");
        std::fs::write(&target, &orig).unwrap();

        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel::<()>();
        let task_id = "dl-gate-commit-wins";

        let dl_state = state.clone();
        let dl_app = fx.app.clone();
        let dl_sid = fx.sid.clone();
        let dl_target = target.to_string_lossy().to_string();
        let dl_task = tokio::spawn(async move {
            with_transfer_abort_gate(&dl_state, Some(task_id), |cancel, gate| async move {
                let hooks = crate::sftp::DownloadTestHooks {
                    before_overwrite_commit: None,
                    after_overwrite_gate: Some(Box::new(move || {
                        entered_tx.send(()).unwrap();
                        resume_rx.recv().unwrap();
                    })),
                    ..Default::default()
                };
                crate::sftp::download_with_policy_for_test(
                    sftp,
                    dl_app,
                    dl_sid,
                    "/remote/app.conf",
                    &dl_target,
                    "download",
                    "overwrite",
                    Some(task_id),
                    cancel,
                    gate,
                    hooks,
                )
                .await
            })
            .await
        });

        tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
            .await
            .unwrap();

        let cancel_res = dispatch(
            fx.app.clone(),
            &state,
            "sftp:cancel",
            json!({ "taskId": task_id }),
        )
        .await
        .unwrap();
        assert_eq!(cancel_res["ok"], json!(true));
        assert_eq!(
            cancel_res["data"]["ok"],
            json!(false),
            "已越过提交门闩后取消不得再返回 ok:true: {cancel_res}"
        );
        assert_eq!(cancel_res["data"]["gone"], json!(true));

        resume_tx.send(()).unwrap();
        let dl_res = dl_task.await.unwrap().expect("提交门闩放行后覆盖应成功");
        assert_eq!(dl_res["bytes"], json!(remote.len()));
        assert_eq!(std::fs::read(&target).unwrap(), remote);
        assert_eq!(list_dir_names(&sub), vec!["app.conf".to_string()]);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_cancel_during_download_tree_last_item_returns_cancelled_true_without_rollback() {
    let payload = b"tree-last-item-bytes".to_vec();
    let mut dirs = HashMap::new();
    dirs.insert("/tree".to_string(), vec![("last.txt".to_string(), false)]);
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(payload.clone()),
        dirs,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let state = app_state_for_fx(&fx);
    let root = fx.local("tree-ipc-last-cancel");
    std::fs::create_dir_all(&root).unwrap();

    let (committed_tx, committed_rx) = std::sync::mpsc::channel::<()>();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel::<()>();
    let committed_tx = StdMutex::new(Some(committed_tx));
    let resume_rx = StdMutex::new(Some(resume_rx));
    let task_id = "dl-tree-last-item-cancel";

    let dl_state = state.clone();
    let dl_app = fx.app.clone();
    let dl_sid = fx.sid.clone();
    let dl_root = root.to_string_lossy().to_string();
    let dl_task = tokio::spawn(async move {
        with_transfer_abort_gate(&dl_state, Some(task_id), |cancel, finish_gate| async move {
            let hooks = crate::sftp::DownloadTreeTestHooks {
                before_hard_link: None,
                after_hard_link_commit: Some(Arc::new(move |_, _| {
                    if let Some(tx) = committed_tx.lock().unwrap().take() {
                        tx.send(()).unwrap();
                    }
                    if let Some(rx) = resume_rx.lock().unwrap().take() {
                        rx.recv().unwrap();
                    }
                })),
            };
            crate::sftp::download_tree_for_test(
                &sftp,
                dl_app,
                dl_sid,
                "/tree",
                &dl_root,
                Some(task_id),
                cancel,
                finish_gate,
                hooks,
            )
            .await
        })
        .await
    });

    tokio::task::spawn_blocking(move || committed_rx.recv().unwrap())
        .await
        .unwrap();

    // 最后一项 hard_link 已落盘，此时 sftp:cancel 仍被接受 -> downloadTree 必须返回 cancelled: true 且不回滚 last.txt
    let cancel_res = dispatch(
        fx.app.clone(),
        &state,
        "sftp:cancel",
        json!({ "taskId": task_id }),
    )
    .await
    .unwrap();
    assert_eq!(cancel_res["ok"], json!(true));
    assert_eq!(cancel_res["data"]["ok"], json!(true));

    resume_tx.send(()).unwrap();
    let dl_res = dl_task.await.unwrap().expect("downloadTree 应返回结果");
    assert_eq!(dl_res["cancelled"], json!(true), "{dl_res}");
    assert_eq!(dl_res["done"], json!(1), "{dl_res}");
    assert_eq!(
        std::fs::read(root.join("tree").join("last.txt")).unwrap(),
        payload
    );
    assert_eq!(
        list_dir_names(&root.join("tree")),
        vec!["last.txt".to_string()]
    );
}
