//! `transfer.rs` 跨主机流式中继集成测试:两台真实协议 mock sshd(内存 SFTP),
//! 通过 `TransferManager::submit_copy` 走完整中继链路,断言字节一致、冲突策略、
//! 中途取消清理 `.nbpart` 与终态不可逆。
//!
//! 端口全部动态绑定(ssh mock 的 `port: 0` 与 `bindPort: 0`),无固定端口冲突。
#![cfg(not(windows))]

use nebulashell_lib::config::Store;
use nebulashell_lib::ssh::SshService;
use nebulashell_lib::transfer::TransferManager;
use russh_sftp::protocol::OpenFlags;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

// mock sshd(node 进程,RSA 密钥生成)并发拉起会互相争抢资源,用例串行化消除床自身 flake。
static TEST_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

struct MockSshd {
    child: Child,
    port: u16,
    dir: PathBuf,
}

impl Drop for MockSshd {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn start_mock_sshd(tag: &str, password: &str, read_delay_ms: u32) -> MockSshd {
    let dir = std::env::temp_dir().join(format!(
        "nb-trelay-sshd-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let port_file = dir.join("port");
    let helper =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../e2e/helpers/sshd-standalone.mjs");
    let child = Command::new("node")
        .arg(&helper)
        .arg(&port_file)
        .arg(password)
        .arg(read_delay_ms.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("启动 node mock sshd 失败(需要 node)");
    let start = Instant::now();
    loop {
        if let Ok(p) = std::fs::read_to_string(&port_file) {
            if let Ok(port) = p.trim().parse::<u16>() {
                return MockSshd { child, port, dir };
            }
        }
        if start.elapsed() > Duration::from_secs(20) {
            panic!("mock sshd 启动超时");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
    tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone()
}

struct Fixture {
    _src: MockSshd,
    _dst: MockSshd,
    ssh: Arc<SshService>,
    manager: Arc<TransferManager>,
    app: tauri::AppHandle<tauri::test::MockRuntime>,
    work: PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.work);
    }
}

async fn fixture(tag: &str, src_read_delay_ms: u32) -> Fixture {
    let password = "itest-pass";
    let src = start_mock_sshd(&format!("{tag}-src"), password, src_read_delay_ms);
    let dst = start_mock_sshd(&format!("{tag}-dst"), password, 0);
    let work = std::env::temp_dir().join(format!(
        "nb-trelay-work-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&work).unwrap();
    let store = Arc::new(Store::load_plain(work.join("store")));
    let ssh = Arc::new(SshService::new(store.clone(), Default::default()));
    let app = mock_app();
    for (name, port, sid) in [
        ("trelay-src", src.port, "src-sess"),
        ("trelay-dst", dst.port, "dst-sess"),
    ] {
        let host = store
            .save_host(&json!({
                "name": name, "host": "127.0.0.1", "port": port,
                "username": "root", "authType": "password", "password": password
            }))
            .unwrap();
        let full = store.host_full(host["id"].as_str().unwrap()).unwrap();
        tokio::time::timeout(
            Duration::from_secs(25),
            ssh.connect(app.clone(), full, sid.into()),
        )
        .await
        .expect("连接 mock sshd 超时")
        .expect("连接 mock sshd 失败");
    }
    let manager = Arc::new(TransferManager::new(ssh.clone(), work.join("ledger")));
    Fixture {
        _src: src,
        _dst: dst,
        ssh,
        manager,
        app,
        work,
    }
}

fn snapshot_of(manager: &TransferManager, task_id: &str) -> Option<Value> {
    manager
        .list()
        .into_iter()
        .find(|t| t["taskId"] == json!(task_id))
}

async fn wait_for<F: Fn(&Value) -> bool>(
    manager: &TransferManager,
    task_id: &str,
    secs: u64,
    pred: F,
) -> Value {
    let start = Instant::now();
    loop {
        if let Some(snap) = snapshot_of(manager, task_id) {
            if pred(&snap) {
                return snap;
            }
        }
        if start.elapsed() > Duration::from_secs(secs) {
            let last = snapshot_of(manager, task_id);
            panic!("等待任务 {task_id} 超时,最后快照: {last:?}");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn is_terminal(stage: &str) -> bool {
    matches!(
        stage,
        "done" | "done-partial" | "partial" | "failed" | "cancelled" | "interrupted"
    )
}

async fn wait_terminal(manager: &TransferManager, task_id: &str, secs: u64) -> Value {
    wait_for(manager, task_id, secs, |s| {
        is_terminal(s["stage"].as_str().unwrap_or(""))
    })
    .await
}

/// 解决挂起的冲突:阶段先置 waiting 再挂 oneshot,这里对极短竞态做重试。
/// `conflict_id` 按任务内序号生成(`c-0`、`c-1`…),与 ask_conflict 的 conflict_seq 对齐。
async fn resolve(manager: &TransferManager, task_id: &str, conflict_id: &str, decision: Value) {
    wait_for(manager, task_id, 15, |s| s["stage"] == json!("waiting")).await;
    let start = Instant::now();
    loop {
        match manager
            .resolve_conflict(task_id, conflict_id, decision.clone())
            .await
        {
            Ok(_) => return,
            Err(e) if start.elapsed() < Duration::from_secs(5) => {
                let _ = e;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(e) => panic!("冲突决策未能送达: {e}"),
        }
    }
}

async fn read_remote(ssh: &SshService, sid: &str, path: &str) -> Vec<u8> {
    let sftp = ssh.open_sftp(sid).await.expect("open sftp");
    let mut f = sftp
        .open(path)
        .await
        .unwrap_or_else(|e| panic!("打开 {path} 失败: {e}"));
    let mut out = Vec::new();
    f.read_to_end(&mut out).await.unwrap();
    out
}

async fn remote_names(ssh: &SshService, sid: &str, dir: &str) -> Vec<String> {
    let sftp = ssh.open_sftp(sid).await.expect("open sftp");
    let mut names: Vec<String> = sftp
        .read_dir(dir)
        .await
        .unwrap_or_else(|e| panic!("列目录 {dir} 失败: {e}"))
        .map(|e| e.file_name())
        .collect();
    names.sort();
    names
}

async fn write_remote(ssh: &SshService, sid: &str, path: &str, data: &[u8]) {
    let sftp = ssh.open_sftp(sid).await.expect("open sftp");
    let mut f = sftp
        .open_with_flags(
            path,
            OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::TRUNCATE,
        )
        .await
        .unwrap_or_else(|e| panic!("创建 {path} 失败: {e}"));
    f.write_all(data).await.unwrap();
    f.shutdown().await.unwrap();
}

async fn mkdir_remote(ssh: &SshService, sid: &str, dir: &str) {
    let sftp = ssh.open_sftp(sid).await.expect("open sftp");
    sftp.create_dir(dir)
        .await
        .unwrap_or_else(|e| panic!("mkdir {dir} 失败: {e}"));
}

async fn submit(fx: &Fixture, items: Vec<&str>, dst_dir: &str, batch_id: &str) -> String {
    let res = fx
        .manager
        .submit_copy(
            fx.app.clone(),
            "src-sess",
            "/home/user",
            None,
            "dst-sess",
            dst_dir,
            None,
            items.into_iter().map(String::from).collect(),
            batch_id,
            false,
        )
        .await
        .expect("submit_copy");
    res["taskId"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn relays_file_and_nested_dir_between_hosts_with_byte_parity() {
    let _guard = TEST_MUTEX.lock().unwrap();
    let fx = fixture("parity", 0).await;
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/dst").await;

    let task_id = submit(
        &fx,
        vec!["copy-src.txt", "srcdir"],
        "/home/user/dst",
        "b-parity",
    )
    .await;
    let snap = wait_terminal(&fx.manager, &task_id, 30).await;
    // 嵌套目录里有一个悬空符号链接按策略跳过 → 终态 done-partial
    assert_eq!(snap["stage"], json!("done-partial"), "snapshot: {snap}");
    assert_eq!(snap["files"]["failed"], json!(0), "snapshot: {snap}");
    assert_eq!(snap["files"]["skipped"], json!(1), "符号链接应跳过: {snap}");
    assert_eq!(snap["files"]["done"], json!(4), "4 个普通文件: {snap}");
    assert_eq!(snap["dirs"]["done"], json!(3), "srcdir/sub/empty: {snap}");
    assert_eq!(snap["truncated"], json!(false));

    // 字节一致
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/dst/copy-src.txt").await,
        b"copy me across hosts\n"
    );
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/dst/srcdir/inner.txt").await,
        b"inner\n"
    );
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/dst/srcdir/sub/deep.txt").await,
        b"deep\n"
    );
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/dst/srcdir/.dotfile").await,
        b"dot\n"
    );
    // 空目录也要复刻
    assert!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/dst/srcdir/empty")
            .await
            .is_empty()
    );
    // 终态不残留 .nbpart 临时文件,也没有复制符号链接
    let names = remote_names(&fx.ssh, "dst-sess", "/home/user/dst").await;
    assert_eq!(names, vec!["copy-src.txt", "srcdir"]);
    let src_dir_names = remote_names(&fx.ssh, "dst-sess", "/home/user/dst/srcdir").await;
    assert!(
        src_dir_names.iter().all(|n| !n.contains("nbpart")),
        "残留临时文件: {src_dir_names:?}"
    );
    assert!(!src_dir_names.contains(&"link-dangling".to_string()));

    // 终态不可逆:再次 cancel 不改写已完成的终态与计数
    fx.manager.cancel(&task_id).unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    let after = snapshot_of(&fx.manager, &task_id).unwrap();
    assert_eq!(
        after["stage"],
        json!("done-partial"),
        "终态不得被 cancel 回退"
    );
    assert_eq!(after["files"]["done"], json!(4));
    let resolved = fx
        .manager
        .resolve_conflict(&task_id, "c-0", json!({ "policy": "skip" }))
        .await;
    assert!(resolved.is_err(), "终态任务不再接受冲突决策");
}

#[tokio::test]
async fn conflict_policies_skip_rename_overwrite_and_dir_merge() {
    let _guard = TEST_MUTEX.lock().unwrap();
    let fx = fixture("conflict", 0).await;

    // ---- 文件冲突:skip ----
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/skip").await;
    write_remote(&fx.ssh, "dst-sess", "/home/user/skip/copy-src.txt", b"OLD").await;
    let t_skip = submit(&fx, vec!["copy-src.txt"], "/home/user/skip", "b-skip").await;
    resolve(
        &fx.manager,
        &t_skip,
        "c-0",
        json!({ "policy": "skip", "applyToAll": false }),
    )
    .await;
    let snap = wait_terminal(&fx.manager, &t_skip, 15).await;
    assert_eq!(snap["stage"], json!("done-partial"), "skip: {snap}");
    assert_eq!(snap["files"]["skipped"], json!(1));
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/skip/copy-src.txt").await,
        b"OLD",
        "skip 不得覆盖已有文件"
    );
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/skip").await,
        vec!["copy-src.txt"]
    );

    // ---- 文件冲突:rename(保留旧文件,新文件落 "name (1).ext") ----
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/ren").await;
    write_remote(&fx.ssh, "dst-sess", "/home/user/ren/copy-src.txt", b"OLD").await;
    let t_ren = submit(&fx, vec!["copy-src.txt"], "/home/user/ren", "b-rename").await;
    resolve(
        &fx.manager,
        &t_ren,
        "c-0",
        json!({ "policy": "rename", "applyToAll": false }),
    )
    .await;
    let snap = wait_terminal(&fx.manager, &t_ren, 15).await;
    assert_eq!(snap["stage"], json!("done"), "rename: {snap}");
    assert_eq!(snap["files"]["done"], json!(1));
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/ren/copy-src.txt").await,
        b"OLD"
    );
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/ren/copy-src (1).txt").await,
        b"copy me across hosts\n"
    );

    // ---- 文件冲突:overwrite ----
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/ow").await;
    write_remote(&fx.ssh, "dst-sess", "/home/user/ow/copy-src.txt", b"OLD").await;
    let t_ow = submit(&fx, vec!["copy-src.txt"], "/home/user/ow", "b-overwrite").await;
    resolve(
        &fx.manager,
        &t_ow,
        "c-0",
        json!({ "policy": "overwrite", "applyToAll": false }),
    )
    .await;
    let snap = wait_terminal(&fx.manager, &t_ow, 15).await;
    assert_eq!(snap["stage"], json!("done"), "overwrite: {snap}");
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/ow/copy-src.txt").await,
        b"copy me across hosts\n"
    );
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/ow").await,
        vec!["copy-src.txt"],
        "overwrite 不应多出副本"
    );

    // ---- 目录冲突:merge(保留目标已有内容并合入源目录) ----
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/merge").await;
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/merge/srcdir").await;
    write_remote(
        &fx.ssh,
        "dst-sess",
        "/home/user/merge/srcdir/keep.txt",
        b"keep\n",
    )
    .await;
    let t_merge = submit(&fx, vec!["srcdir"], "/home/user/merge", "b-merge").await;
    resolve(
        &fx.manager,
        &t_merge,
        "c-0",
        json!({ "policy": "merge", "applyToAll": false }),
    )
    .await;
    let snap = wait_terminal(&fx.manager, &t_merge, 20).await;
    assert_eq!(snap["stage"], json!("done-partial"), "merge: {snap}");
    assert_eq!(snap["dirs"]["done"], json!(3), "srcdir/sub/empty: {snap}");
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/merge/srcdir/keep.txt").await,
        b"keep\n",
        "目录合并不得删除目标已有文件"
    );
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/merge/srcdir/inner.txt").await,
        b"inner\n"
    );

    // ---- 目录冲突:skip(整个目录跳过,不散落内容) ----
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/dskip").await;
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/dskip/srcdir").await;
    write_remote(
        &fx.ssh,
        "dst-sess",
        "/home/user/dskip/srcdir/keep.txt",
        b"keep\n",
    )
    .await;
    let t_dskip = submit(&fx, vec!["srcdir"], "/home/user/dskip", "b-dskip").await;
    resolve(
        &fx.manager,
        &t_dskip,
        "c-0",
        json!({ "policy": "skip", "applyToAll": false }),
    )
    .await;
    let snap = wait_terminal(&fx.manager, &t_dskip, 15).await;
    assert_eq!(snap["stage"], json!("done-partial"), "dir skip: {snap}");
    assert_eq!(snap["dirs"]["skipped"], json!(1));
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/dskip/srcdir").await,
        vec!["keep.txt"],
        "被跳过的目录不得被写入任何内容"
    );

    // applyToAll:同一任务里第二个同名文件冲突自动沿用首个决策
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/all").await;
    write_remote(&fx.ssh, "dst-sess", "/home/user/all/copy-src.txt", b"OLD").await;
    write_remote(&fx.ssh, "dst-sess", "/home/user/all/srcdir", b"").await;
    let t_all = submit(
        &fx,
        vec!["copy-src.txt", "srcdir"],
        "/home/user/all",
        "b-all",
    )
    .await;
    resolve(
        &fx.manager,
        &t_all,
        "c-0",
        json!({ "policy": "overwrite", "applyToAll": true }),
    )
    .await;
    // 目录位置被普通文件占用时 "overwrite" 不是合法目录决策 → 退化为 skip
    resolve(
        &fx.manager,
        &t_all,
        "c-1",
        json!({ "policy": "skip", "applyToAll": true }),
    )
    .await;
    let snap = wait_terminal(&fx.manager, &t_all, 15).await;
    assert_eq!(snap["files"]["done"], json!(1), "applyToAll: {snap}");
    assert!(snap["dirs"]["skipped"].as_u64().unwrap() >= 1);
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/all/copy-src.txt").await,
        b"copy me across hosts\n"
    );
}

#[tokio::test]
async fn cancel_mid_transfer_cleans_nbpart_and_stale_epoch_is_rejected() {
    let _guard = TEST_MUTEX.lock().unwrap();
    // 源端每个 SFTP READ 延迟 120ms:大文件必然有可观测的在途窗口
    let fx = fixture("cancel", 120).await;
    let payload: Vec<u8> = (0..512 * 1024).map(|i| (i % 251) as u8).collect();
    write_remote(&fx.ssh, "src-sess", "/home/user/big.bin", &payload).await;
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/cdst").await;

    let task_id = submit(&fx, vec!["big.bin"], "/home/user/cdst", "b-cancel").await;
    // 进入 transferring 且至少已落一块数据,再取消(确保 .nbpart 已创建在目标端)
    wait_for(&fx.manager, &task_id, 15, |s| {
        s["stage"] == json!("transferring") && s["bytes"].as_u64().unwrap_or(0) > 0
    })
    .await;
    fx.manager.cancel(&task_id).unwrap();
    let snap = wait_terminal(&fx.manager, &task_id, 15).await;
    assert_eq!(snap["stage"], json!("cancelled"), "snapshot: {snap}");
    assert_eq!(snap["files"]["cancelled"], json!(1), "snapshot: {snap}");
    assert_eq!(snap["files"]["done"], json!(0), "取消不得发布半截文件");
    let leftover = remote_names(&fx.ssh, "dst-sess", "/home/user/cdst").await;
    assert!(
        leftover.is_empty(),
        "取消后目标目录必须干净(无 .nbpart 残余/无半截文件): {leftover:?}"
    );
    // 取消后终态不可逆
    fx.manager.cancel(&task_id).unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    let after = snapshot_of(&fx.manager, &task_id).unwrap();
    assert_eq!(
        after["stage"],
        json!("cancelled"),
        "终态不得被二次 cancel 改写"
    );
    assert!(
        fx.manager
            .resolve_conflict(&task_id, "c-0", json!({ "policy": "skip" }))
            .await
            .is_err(),
        "终态任务不接受冲突决策"
    );

    // 代次校验:expected epoch 不匹配时 submit 直接拒绝,不静默落到已重连的连接上
    let epoch = fx.ssh.session_epoch("src-sess").await.expect("epoch");
    let err = fx
        .manager
        .submit_copy(
            fx.app.clone(),
            "src-sess",
            "/home/user",
            Some(epoch + 999),
            "dst-sess",
            "/home/user/cdst",
            None,
            vec!["copy-src.txt".to_string()],
            "b-stale",
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err, "源连接已变化,请重新操作");
    // 参数校验:非法条目名 / 非绝对目录一律前置拒绝
    let bad_item = fx
        .manager
        .submit_copy(
            fx.app.clone(),
            "src-sess",
            "/home/user",
            None,
            "dst-sess",
            "/home/user/cdst",
            None,
            vec!["../escape".to_string()],
            "b-bad",
            false,
        )
        .await
        .unwrap_err();
    assert!(bad_item.contains("无效的条目名称"), "{bad_item}");
    let bad_dir = fx
        .manager
        .submit_copy(
            fx.app.clone(),
            "src-sess",
            "relative",
            None,
            "dst-sess",
            "/home/user/cdst",
            None,
            vec!["copy-src.txt".to_string()],
            "b-bad2",
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(bad_dir, "复制源与目标必须是绝对目录");
}
