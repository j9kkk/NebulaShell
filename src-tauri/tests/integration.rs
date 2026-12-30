// 集成测试(真实 SSH 协议端到端):拉起 node mock sshd,验证
// 连接认证 / exec / SFTP 上传下载删除全链路。事件经 mock app 的事件系统即可,无需真实窗口。
//
// 平台限制:仅 macOS/Linux 运行。Windows 上该测试二进制加载 russh 依赖时抛
// STATUS_ENTRYPOINT_NOT_FOUND(0xc0000139),且 mock sshd 依赖 node 子进程 —— 该组合在
// Windows CI 环境不可用。Windows 的正确性由单元测试(20 项)与真实构建验证覆盖。
#![cfg(not(windows))]

mod common;

use common::sshd::MockSshd;
use nebulashell_lib::config::Store;
use nebulashell_lib::ssh::SshService;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

fn start_mock_sshd(password: &str) -> MockSshd {
    MockSshd::start_default("it", password)
}

fn store2_host(store: &Arc<Store>, port: u16) -> serde_json::Value {
    store
        .save_host(&json!({
            "name": "it-sftp", "host": "127.0.0.1", "port": port,
            "username": "root", "authType": "password", "password": "itest-pass"
        }))
        .unwrap()
}

fn tmp_store(tag: &str) -> Arc<Store> {
    let dir = std::env::temp_dir().join(format!("nb-it-store-{}-{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    Arc::new(Store::load_plain(dir))
}

#[tokio::test]
async fn ssh_connect_exec_roundtrip() {
    let app = tauri::test::mock_builder()
        .build(tauri::generate_context!())
        .expect("mock app");
    let handle = app.handle().clone();
    let mock = start_mock_sshd("itest-pass");
    let store = tmp_store("conn");

    let host = store
        .save_host(&json!({
            "name": "it-a", "host": "127.0.0.1", "port": mock.port,
            "username": "root", "authType": "password", "password": "itest-pass"
        }))
        .unwrap();
    let full = store.host_full(host["id"].as_str().unwrap()).unwrap();

    let ssh = Arc::new(SshService::new(store.clone(), Default::default()));
    let sid = "it-sess-1";
    tokio::time::timeout(
        Duration::from_secs(20),
        ssh.connect(handle.clone(), full, sid.into()),
    )
    .await
    .expect("连接超时")
    .expect("连接应成功(密码认证 + shell)");

    // exec:独立通道执行命令并收退出码
    let (code, out) = tokio::time::timeout(Duration::from_secs(10), ssh.exec(sid, "nebula-probe"))
        .await
        .expect("exec 超时")
        .expect("exec 应成功");
    assert_eq!(code, 0);
    assert!(out.contains("EXEC-OK:nebula-probe"), "exec 输出: {}", out);

    // resize:window-change 链路(不 panic 即链路可用)
    ssh.resize(sid, 88, 24).await.expect("resize");

    // 错误密码:明确失败
    let bad_host = store
        .save_host(&json!({
            "name": "it-bad", "host": "127.0.0.1", "port": mock.port,
            "username": "root", "authType": "password", "password": "WRONG"
        }))
        .unwrap();
    let bad_full = store.host_full(bad_host["id"].as_str().unwrap()).unwrap();
    let r = ssh.connect(handle.clone(), bad_full, "it-bad".into()).await;
    assert!(r.is_err(), "错误密码应认证失败");

    ssh.disconnect(sid).await;

    // —— SFTP 全链路(复用同一 mock sshd 与 app 上下文)——
    let host2 = store
        .save_host(&json!({
            "name": "it-sftp", "host": "127.0.0.1", "port": mock.port,
            "username": "root", "authType": "password", "password": "itest-pass"
        }))
        .unwrap();
    let full = store.host_full(host2["id"].as_str().unwrap()).unwrap();
    let ssh = Arc::new(SshService::new(store.clone(), Default::default()));
    let sid = "it-sftp";
    ssh.connect(handle.clone(), full, sid.into())
        .await
        .expect("连接");

    let sftp = ssh.open_sftp(sid).await.expect("sftp 通道");
    let root = nebulashell_lib::sftp::list(&sftp, None)
        .await
        .expect("列目录");
    assert!(
        root["entries"].to_string().contains("README.md"),
        "应有预置文件"
    );

    let dir = std::env::temp_dir().join(format!("nb-it-sftp-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let local = dir.join("up.bin");
    let payload = "tauri-it-payload-0123456789abcdef".repeat(8);
    std::fs::write(&local, &payload).unwrap();

    nebulashell_lib::sftp::upload(
        &sftp,
        handle.clone(),
        sid.into(),
        local.to_str().unwrap(),
        "/home/user",
    )
    .await
    .expect("上传");

    let dl = dir.join("down.bin");
    nebulashell_lib::sftp::download(
        sftp.clone(),
        handle.clone(),
        sid.into(),
        "/home/user/up.bin",
        dl.to_str().unwrap(),
        "download",
        None,
        None,
    )
    .await
    .expect("下载");
    assert_eq!(
        std::fs::read(&dl).unwrap(),
        payload.as_bytes(),
        "下载内容应与上传一致"
    );

    nebulashell_lib::sftp::remove(&sftp, "/home/user/up.bin", false, false)
        .await
        .expect("删除");

    // —— 递归删除非空目录 ——
    // 造树:/home/user/rmroot/{a.txt, sub/{deep.txt}, empty/, link -> /home/user/README.md}
    // 链接目标在目录树外,必须存活 —— 递归删除绝不跟随符号链接。
    nebulashell_lib::sftp::mkdir(&sftp, "/home/user/rmroot")
        .await
        .expect("mkdir root");
    nebulashell_lib::sftp::mkdir(&sftp, "/home/user/rmroot/sub")
        .await
        .expect("mkdir sub");
    nebulashell_lib::sftp::mkdir(&sftp, "/home/user/rmroot/empty")
        .await
        .expect("mkdir empty");
    let seed_dir = std::env::temp_dir().join(format!("nb-it-rmrec-{}", std::process::id()));
    std::fs::create_dir_all(seed_dir.join("sub")).unwrap();
    std::fs::write(seed_dir.join("a.txt"), "a\n").unwrap();
    std::fs::write(seed_dir.join("sub/deep.txt"), "deep\n").unwrap();
    nebulashell_lib::sftp::upload(
        &sftp,
        handle.clone(),
        sid.into(),
        seed_dir.join("a.txt").to_str().unwrap(),
        "/home/user/rmroot",
    )
    .await
    .expect("seed a.txt");
    nebulashell_lib::sftp::upload(
        &sftp,
        handle.clone(),
        sid.into(),
        seed_dir.join("sub/deep.txt").to_str().unwrap(),
        "/home/user/rmroot/sub",
    )
    .await
    .expect("seed deep.txt");
    let _ = std::fs::remove_dir_all(&seed_dir);
    // mock sshd 不支持 SYMLINK(OpUnsupported),链接场景由 e2e mock 覆盖;
    // 这里仅在有支持时验证"不跟随链接"
    let link_supported = sftp
        .symlink("/home/user/README.md", "/home/user/rmroot/link")
        .await
        .is_ok();

    // 非 recursive 删非空目录:仍报错(协议语义保留),且目录原封不动
    assert!(
        nebulashell_lib::sftp::remove(&sftp, "/home/user/rmroot", true, false)
            .await
            .is_err(),
        "非空目录非递归删除应失败"
    );
    assert!(
        sftp.metadata("/home/user/rmroot").await.is_ok(),
        "失败后目录应还在"
    );

    // 递归删除:成功,且链接目标(树外)存活
    nebulashell_lib::sftp::remove(&sftp, "/home/user/rmroot", true, true)
        .await
        .expect("递归删除");
    let left = nebulashell_lib::sftp::list(&sftp, Some("/home/user".into()))
        .await
        .expect("列目录");
    let names: Vec<&str> = left["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["name"].as_str())
        .collect();
    assert!(
        !names.contains(&"rmroot"),
        "rmroot 应已删除,实际: {names:?}"
    );
    // README.md 预置文件一直在;若链接创建成功,它就是链接目标,同样必须存活
    assert!(names.contains(&"README.md"), "README.md 不应被误删");
    let _ = link_supported;

    let _ = std::fs::remove_dir_all(&dir);
    ssh.disconnect(sid).await;
}

fn count_temp_dirs_with_prefix(prefix: &str) -> usize {
    std::fs::read_dir(std::env::temp_dir())
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with(prefix))
        })
        .count()
}

fn assert_port_released(port: u16) {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    assert!(
        std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_err(),
        "Drop 后端口 {port} 应已关闭且不可再连接"
    );
}

#[test]
fn mock_sshd_parallel_instances_and_reclaim_on_drop() {
    let t1 = std::thread::spawn(|| MockSshd::start_default("parallel", "itest-pass"));
    let t2 = std::thread::spawn(|| MockSshd::start_default("parallel", "itest-pass"));
    let m1 = t1.join().expect("并发实例 1 启动应成功");
    let m2 = t2.join().expect("并发实例 2 启动应成功");

    let p1 = m1.port;
    let p2 = m2.port;
    let d1 = m1.dir().to_path_buf();
    let d2 = m2.dir().to_path_buf();

    assert_ne!(p1, p2, "并行启动的两个 mock sshd 必须分配不同端口");
    assert_ne!(d1, d2, "并行启动的两个 mock sshd 必须使用隔离的临时目录");
    assert!(d1.exists() && d2.exists(), "运行中临时目录应存在");
    assert!(
        std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], p1)),
            Duration::from_millis(500)
        )
        .is_ok(),
        "实例 1 端口应可连接"
    );
    assert!(
        std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], p2)),
            Duration::from_millis(500)
        )
        .is_ok(),
        "实例 2 端口应可连接"
    );

    drop(m1);
    drop(m2);

    assert!(
        !d1.exists(),
        "实例 1 Drop 后临时目录应已回收: {}",
        d1.display()
    );
    assert!(
        !d2.exists(),
        "实例 2 Drop 后临时目录应已回收: {}",
        d2.display()
    );
    assert_port_released(p1);
    assert_port_released(p2);
}

#[test]
fn mock_sshd_startup_failure_and_timeout_cleanup_dir() {
    use common::sshd::MockSshdOptions;

    // 1) 不存在的 node 可执行文件:立即返回 Err 且不遗留临时目录
    let bad_bin_tag = format!("badbin-{}", uuid::Uuid::new_v4());
    let bad_bin_prefix = format!("nb-mock-sshd-{bad_bin_tag}-");
    let err = MockSshd::try_start(
        MockSshdOptions::new(&bad_bin_tag, "itest-pass")
            .with_node_bin("/nonexistent-nebula-node-bin"),
    )
    .err()
    .expect("无效可执行文件必须失败");
    assert!(err.contains("拉起 mock sshd"), "错误信息: {err}");
    assert_eq!(
        count_temp_dirs_with_prefix(&bad_bin_prefix),
        0,
        "spawn 失败后不得残留临时目录"
    );

    // 2) 不存在的脚本导致子进程立即退出:应快速返回(不傻等超时)并清理目录
    let fast_exit_tag = format!("fastexit-{}", uuid::Uuid::new_v4());
    let fast_exit_prefix = format!("nb-mock-sshd-{fast_exit_tag}-");
    let started = std::time::Instant::now();
    let err = MockSshd::try_start(
        MockSshdOptions::new(&fast_exit_tag, "itest-pass")
            .with_helper_script("/nonexistent-nebula-sshd-script.mjs")
            .with_startup_timeout(Duration::from_secs(10)),
    )
    .err()
    .expect("缺失脚本必须失败");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "子进程提前退出应立即失败,实际耗时 {:?}",
        started.elapsed()
    );
    assert!(err.contains("提前退出"), "错误信息: {err}");
    assert_eq!(
        count_temp_dirs_with_prefix(&fast_exit_prefix),
        0,
        "提前退出后不得残留临时目录"
    );

    // 3) 脚本阻塞不写端口文件:超时后应 kill + wait 并清理目录
    let hang_tag = format!("hang-{}", uuid::Uuid::new_v4());
    let hang_prefix = format!("nb-mock-sshd-{hang_tag}-");
    let script_dir =
        std::env::temp_dir().join(format!("nb-mock-hang-script-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&script_dir).unwrap();
    let hang_script = script_dir.join("hang.mjs");
    std::fs::write(&hang_script, "setInterval(() => {}, 10000);\n").unwrap();
    let err = MockSshd::try_start(
        MockSshdOptions::new(&hang_tag, "itest-pass")
            .with_helper_script(&hang_script)
            .with_startup_timeout(Duration::from_millis(250)),
    )
    .err()
    .expect("超时启动必须返回 Err");
    let _ = std::fs::remove_dir_all(&script_dir);
    assert!(err.contains("启动超时"), "错误信息: {err}");
    assert_eq!(
        count_temp_dirs_with_prefix(&hang_prefix),
        0,
        "启动超时后不得残留临时目录"
    );
}

#[test]
fn mock_sshd_early_exit_panic_reclaims_port_and_dir() {
    let recorded = std::sync::Arc::new(std::sync::Mutex::new(None::<(u16, std::path::PathBuf)>));
    let recorded_inner = recorded.clone();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let mock = MockSshd::start_default("panic-cleanup", "itest-pass");
        *recorded_inner.lock().unwrap() = Some((mock.port, mock.dir().to_path_buf()));
        assert!(mock.dir().exists());
        panic!("simulated early test failure");
    }));
    assert!(result.is_err(), "应捕获模拟的提前退出 panic");
    let (port, dir) = recorded
        .lock()
        .unwrap()
        .take()
        .expect("panic 前应已记录端口与目录");
    assert!(
        !dir.exists(),
        "用例提前退出后临时目录应已回收: {}",
        dir.display()
    );
    assert_port_released(port);
}
