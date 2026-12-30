//! 代码审查回归测试子模块(覆盖 review.md 的 01、02、03、05、06、07、08)。
//!
//! 复用外层 `transfer_relay.rs` 的 `fixture`、`TEST_MUTEX` 与远端操作辅助函数；
//! SFTP 故障注入通过 `/.nebula-mock-fault/*` 虚拟控制文件显式启用并隔离到测试专属目录。

use super::*;
use std::sync::atomic::AtomicBool;

async fn enable_fault(ssh: &SshService, sid: &str, name: &str, cfg: Value) {
    let path = format!("/.nebula-mock-fault/{name}");
    let body = serde_json::to_vec(&cfg).expect("serialize fault cfg");
    write_remote(ssh, sid, &path, &body).await;
}

async fn clear_fault(ssh: &SshService, sid: &str, name: &str) {
    let sftp = ssh.open_sftp(sid).await.expect("open sftp");
    let path = format!("/.nebula-mock-fault/{name}");
    sftp.remove_file(&path)
        .await
        .unwrap_or_else(|e| panic!("清理故障注入 {path} 失败: {e}"));
}

fn local_names(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .expect("read local dir")
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    names
}

/// review.md #01: 取消或失败的单文件下载不得删除/截断原有本地文件(覆盖小文件、8 MiB 分段与失败路径)。
#[tokio::test]
async fn review_download_cancel_existing() {
    let _guard = TEST_MUTEX.lock().await;
    let fx = fixture("cancel-download", 0).await;
    let sf = fx.ssh.open_sftp("src-sess").await.unwrap();

    // 1) 小文件(串行路径)已取消状态下载:原文件逐字节保留,不留临时文件
    let small_dir = fx.work.join("dl-small");
    std::fs::create_dir_all(&small_dir).unwrap();
    let small_path = small_dir.join("existing.txt");
    std::fs::write(&small_path, b"old contents").unwrap();
    let cancel_small = Arc::new(AtomicBool::new(true));
    let result = nebulashell_lib::sftp::download(
        sf.clone(),
        fx.app.clone(),
        "src-sess".into(),
        "/home/user/copy-src.txt",
        small_path.to_str().unwrap(),
        "download",
        None,
        Some(cancel_small),
    )
    .await;
    assert_eq!(
        std::fs::read(&small_path).ok(),
        Some(b"old contents".to_vec()),
        "串行下载取消不得删除或截断原本地文件: {result:?}"
    );
    let ok_small = result.expect("取消应返回 cancelled 回包而非错误");
    assert_eq!(ok_small["cancelled"], json!(true), "{ok_small}");
    assert_eq!(
        local_names(&small_dir),
        vec!["existing.txt"],
        "取消后不得残留下载临时文件"
    );

    // 2) 大文件(>= 8 MiB 并发分段路径)已取消状态下载:原文件同样完整保留
    let big_remote = "/home/user/big-cancel-review.bin";
    let big_payload = vec![0x5au8; 8 * 1024 * 1024];
    write_remote(&fx.ssh, "src-sess", big_remote, &big_payload).await;
    let big_dir = fx.work.join("dl-big");
    std::fs::create_dir_all(&big_dir).unwrap();
    let big_path = big_dir.join("existing-big.bin");
    std::fs::write(&big_path, b"old segmented contents").unwrap();
    let cancel_big = Arc::new(AtomicBool::new(true));
    let big_res = nebulashell_lib::sftp::download(
        sf.clone(),
        fx.app.clone(),
        "src-sess".into(),
        big_remote,
        big_path.to_str().unwrap(),
        "download",
        None,
        Some(cancel_big),
    )
    .await;
    assert_eq!(
        std::fs::read(&big_path).ok(),
        Some(b"old segmented contents".to_vec()),
        "分段下载取消不得删除或截断原本地文件: {big_res:?}"
    );
    let ok_big = big_res.expect("分段取消应返回 cancelled 回包");
    assert_eq!(ok_big["cancelled"], json!(true), "{ok_big}");
    assert_eq!(
        local_names(&big_dir),
        vec!["existing-big.bin"],
        "分段取消后不得残留下载临时文件"
    );

    // 3) 远端打开失败(目录无法当作文件打开)也不得破坏已有本地文件
    let err_dir = fx.work.join("dl-err");
    std::fs::create_dir_all(&err_dir).unwrap();
    let err_path = err_dir.join("existing-err.txt");
    std::fs::write(&err_path, b"keep on error").unwrap();
    let err_res = nebulashell_lib::sftp::download(
        sf,
        fx.app.clone(),
        "src-sess".into(),
        "/home/user/srcdir",
        err_path.to_str().unwrap(),
        "download",
        None,
        None,
    )
    .await;
    assert!(err_res.is_err(), "下载目录路径应返回错误: {err_res:?}");
    assert_eq!(
        std::fs::read(&err_path).ok(),
        Some(b"keep on error".to_vec()),
        "下载失败不得删除或截断原本地文件: {err_res:?}"
    );
    assert_eq!(
        local_names(&err_dir),
        vec!["existing-err.txt"],
        "下载失败后不得残留临时文件"
    );
}

/// review.md #02: 远程编辑临时文件写入失败时不得回退 TRUNCATE 清空原文件。
#[tokio::test]
async fn review_edit_write_error() {
    let _guard = TEST_MUTEX.lock().await;
    let fx = fixture("edit", 0).await;
    let case_dir = "/home/user/edit-review-case";
    let path = "/home/user/edit-review-case/edit-review.txt";
    mkdir_remote(&fx.ssh, "dst-sess", case_dir).await;
    write_remote(&fx.ssh, "dst-sess", path, b"original").await;
    let sf = fx.ssh.open_sftp("dst-sess").await.unwrap();
    let attrs = russh_sftp::protocol::FileAttributes {
        permissions: Some(0o600),
        ..Default::default()
    };
    sf.set_metadata(path, attrs).await.unwrap();

    let v = nebulashell_lib::sftp::read_text(&sf, path, None)
        .await
        .unwrap();
    assert_eq!(v["mode"], json!(0o600));

    // 显式启用范围隔离的写失败故障:仅当 case_dir 内写入 .nebula-edit-* 临时文件时触发
    enable_fault(
        &fx.ssh,
        "dst-sess",
        "fail-write",
        json!({
            "scopePrefix": case_dir,
            "armOnContains": ".nebula-edit-",
        }),
    )
    .await;

    let result =
        nebulashell_lib::sftp::write_text(&sf, path, "new", v["sha256"].as_str(), None, false)
            .await;

    // 故障作用域之外的普通写入不应受影响
    write_remote(&fx.ssh, "dst-sess", "/home/user/unrelated-ok.txt", b"ok").await;
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/unrelated-ok.txt").await,
        b"ok"
    );
    clear_fault(&fx.ssh, "dst-sess", "fail-write").await;

    assert!(
        result.is_err(),
        "临时文件写入失败时 write_text 必须返回 Err: {result:?}"
    );
    let got = read_remote(&fx.ssh, "dst-sess", path).await;
    assert_eq!(got, b"original", "写入失败不得清空或改写原文件: {result:?}");
    let meta = sf.metadata(path).await.unwrap();
    assert_eq!(
        meta.permissions.map(|p| p & 0o7777),
        Some(0o600),
        "写入失败后原文件权限必须保持 0600"
    );
    let names = remote_names(&fx.ssh, "dst-sess", case_dir).await;
    assert_eq!(
        names,
        vec!["edit-review.txt"],
        "写入失败后不得残留 .nebula-edit- 临时文件: {names:?}"
    );
}

/// review.md #03: 跨主机复制发布前若其他写入者并发创建同名文件，未获覆盖许可时不得静默覆盖。
#[tokio::test]
async fn review_file_publish_race() {
    let _guard = TEST_MUTEX.lock().await;
    let fx = fixture("race", 0).await;
    write_remote(&fx.ssh, "src-sess", "/home/user/new-review.txt", b"my copy").await;

    // 1) 非覆盖模式发布遇到并发新建目标:绝不得静默覆盖 "other writer"
    let dst_dir = "/home/user/race-dst";
    let dst_file = "/home/user/race-dst/new-review.txt";
    mkdir_remote(&fx.ssh, "dst-sess", dst_dir).await;
    enable_fault(
        &fx.ssh,
        "dst-sess",
        "rename-race",
        json!({
            "targetPath": dst_file,
            "content": "other writer",
            "once": true,
        }),
    )
    .await;

    let id = submit(&fx, vec!["new-review.txt"], dst_dir, "b-race").await;
    let first = wait_for(&fx.manager, &id, 10, |s| {
        s["stage"] == json!("waiting") || is_terminal(s["stage"].as_str().unwrap_or(""))
    })
    .await;
    assert_eq!(
        first["stage"],
        json!("waiting"),
        "发布竞态应挂起并重新询问冲突而非静默结束: {first}, dst={:?}",
        read_remote(&fx.ssh, "dst-sess", dst_file).await
    );
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", dst_file).await,
        b"other writer",
        "发布冲突挂起时目标内容必须仍为其他写入者: {first}"
    );
    resolve(
        &fx.manager,
        &id,
        "c-0",
        json!({ "policy": "skip", "applyToAll": false }),
    )
    .await;
    let snap = wait_terminal(&fx.manager, &id, 10).await;
    let got = read_remote(&fx.ssh, "dst-sess", dst_file).await;
    assert_eq!(got, b"other writer", "发布竞态不得覆盖其他写入者: {snap}");
    assert_eq!(
        snap["stage"],
        json!("done-partial"),
        "选择跳过发布竞态冲突后应落到 done-partial: {snap}"
    );
    assert_eq!(snap["files"]["skipped"], json!(1), "{snap}");
    assert_eq!(snap["files"]["done"], json!(0), "{snap}");
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", dst_dir).await,
        vec!["new-review.txt"],
        "发布竞态结束后不得残留 .nbpart 临时文件"
    );

    // 2) auto_rename=true 遇到发布竞态:保留 "other writer",自身改名落盘为 "new-review (1).txt"
    let auto_dir = "/home/user/race-auto";
    let auto_file = "/home/user/race-auto/new-review.txt";
    mkdir_remote(&fx.ssh, "dst-sess", auto_dir).await;
    enable_fault(
        &fx.ssh,
        "dst-sess",
        "rename-race",
        json!({
            "targetPath": auto_file,
            "content": "other writer",
            "once": true,
        }),
    )
    .await;
    let auto_id = fx
        .manager
        .submit_copy(
            fx.app.clone(),
            "src-sess",
            "/home/user",
            None,
            "dst-sess",
            auto_dir,
            None,
            vec!["new-review.txt".to_string()],
            "b-race-auto",
            true,
        )
        .await
        .expect("submit auto_rename")["taskId"]
        .as_str()
        .unwrap()
        .to_string();
    let auto_snap = wait_terminal(&fx.manager, &auto_id, 10).await;
    assert_eq!(auto_snap["stage"], json!("done"), "{auto_snap}");
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", auto_file).await,
        b"other writer",
        "自动改名发布竞态不得覆盖其他写入者: {auto_snap}"
    );
    assert_eq!(
        read_remote(
            &fx.ssh,
            "dst-sess",
            "/home/user/race-auto/new-review (1).txt"
        )
        .await,
        b"my copy",
        "自动改名发布竞态应将源内容写入重命名后的文件: {auto_snap}"
    );
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", auto_dir).await,
        vec!["new-review (1).txt", "new-review.txt"],
        "自动改名发布后不得残留 .nbpart 临时文件"
    );

    // 3) 发布竞态挂起后显式选择 overwrite:确认走原子替换并落盘 "my copy"
    let ow_dir = "/home/user/race-overwrite";
    let ow_file = "/home/user/race-overwrite/new-review.txt";
    mkdir_remote(&fx.ssh, "dst-sess", ow_dir).await;
    enable_fault(
        &fx.ssh,
        "dst-sess",
        "rename-race",
        json!({
            "targetPath": ow_file,
            "content": "other writer",
            "once": true,
        }),
    )
    .await;
    let ow_id = submit(&fx, vec!["new-review.txt"], ow_dir, "b-race-ow").await;
    let ow_wait = wait_for(&fx.manager, &ow_id, 10, |s| {
        s["stage"] == json!("waiting") || is_terminal(s["stage"].as_str().unwrap_or(""))
    })
    .await;
    assert_eq!(ow_wait["stage"], json!("waiting"), "{ow_wait}");
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", ow_file).await,
        b"other writer",
        "确认覆盖前不得替换其他写入者: {ow_wait}"
    );
    resolve(
        &fx.manager,
        &ow_id,
        "c-0",
        json!({ "policy": "overwrite", "applyToAll": false }),
    )
    .await;
    let ow_snap = wait_terminal(&fx.manager, &ow_id, 10).await;
    assert_eq!(ow_snap["stage"], json!("done"), "{ow_snap}");
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", ow_file).await,
        b"my copy",
        "显式选择覆盖后应原子替换为源内容: {ow_snap}"
    );
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", ow_dir).await,
        vec!["new-review.txt"],
        "显式覆盖发布后不得残留 .nbpart 临时文件"
    );
}

/// review.md #05: 目录冲突选择整体重命名后必须实际创建新目录(覆盖空目录与嵌套目录)。
#[tokio::test]
async fn review_dir_rename() {
    let _guard = TEST_MUTEX.lock().await;
    let fx = fixture("dirrename", 0).await;
    let dst_sftp = fx.ssh.open_sftp("dst-sess").await.unwrap();

    // 1) 空目录冲突重命名:目标必须真实存在 "empty-review (1)" 目录
    mkdir_remote(&fx.ssh, "src-sess", "/home/user/empty-review").await;
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/empty-review").await;
    let id = submit(&fx, vec!["empty-review"], "/home/user", "b-dirrename").await;
    resolve(
        &fx.manager,
        &id,
        "c-0",
        json!({ "policy": "rename", "applyToAll": false }),
    )
    .await;
    let snap = wait_terminal(&fx.manager, &id, 10).await;
    assert_eq!(snap["stage"], json!("done"), "{snap}");
    assert_eq!(snap["dirs"]["done"], json!(1), "{snap}");
    let names = remote_names(&fx.ssh, "dst-sess", "/home/user").await;
    assert!(
        names.contains(&"empty-review (1)".to_string()),
        "missing dir, {snap}"
    );
    let renamed_meta = dst_sftp
        .symlink_metadata("/home/user/empty-review (1)")
        .await
        .expect("重命名后的空目录必须可 stat");
    assert!(renamed_meta.is_dir(), "重命名目标必须是目录");
    assert!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/empty-review (1)")
            .await
            .is_empty()
    );

    // 2) 嵌套目录冲突重命名:父目录与子项全部落入 "srcdir (1)",原目标目录保持不变
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/dir-ren-dst").await;
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/dir-ren-dst/srcdir").await;
    write_remote(
        &fx.ssh,
        "dst-sess",
        "/home/user/dir-ren-dst/srcdir/keep.txt",
        b"keep\n",
    )
    .await;
    let nested_id = submit(
        &fx,
        vec!["srcdir"],
        "/home/user/dir-ren-dst",
        "b-dirrename-nested",
    )
    .await;
    resolve(
        &fx.manager,
        &nested_id,
        "c-0",
        json!({ "policy": "rename", "applyToAll": false }),
    )
    .await;
    let nested_snap = wait_terminal(&fx.manager, &nested_id, 15).await;
    assert_eq!(
        nested_snap["stage"],
        json!("done-partial"),
        "含悬空符号链接应跳过: {nested_snap}"
    );
    assert_eq!(nested_snap["dirs"]["done"], json!(3), "{nested_snap}");
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/dir-ren-dst").await,
        vec!["srcdir", "srcdir (1)"]
    );
    assert!(dst_sftp
        .symlink_metadata("/home/user/dir-ren-dst/srcdir (1)")
        .await
        .expect("srcdir (1) 目录本身必须存在")
        .is_dir());
    assert_eq!(
        read_remote(
            &fx.ssh,
            "dst-sess",
            "/home/user/dir-ren-dst/srcdir (1)/inner.txt"
        )
        .await,
        b"inner\n"
    );
    assert_eq!(
        read_remote(
            &fx.ssh,
            "dst-sess",
            "/home/user/dir-ren-dst/srcdir (1)/sub/deep.txt"
        )
        .await,
        b"deep\n"
    );
    assert!(dst_sftp
        .symlink_metadata("/home/user/dir-ren-dst/srcdir (1)/empty")
        .await
        .expect("嵌套空子目录必须存在")
        .is_dir());
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/dir-ren-dst/srcdir").await,
        vec!["keep.txt"],
        "重命名不得污染原目录"
    );
}

/// review.md #06: 目录冲突选择 cancelRest 后，任务必须落到 cancelled 终态且不复制后续条目。
#[tokio::test]
async fn review_dir_cancel() {
    let _guard = TEST_MUTEX.lock().await;
    let fx = fixture("dircancel", 0).await;
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/dircancel-dst").await;
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/dircancel-dst/srcdir").await;
    write_remote(
        &fx.ssh,
        "dst-sess",
        "/home/user/dircancel-dst/srcdir/keep.txt",
        b"keep\n",
    )
    .await;

    let id = submit(
        &fx,
        vec!["srcdir", "copy-src.txt"],
        "/home/user/dircancel-dst",
        "b-dircancel",
    )
    .await;
    resolve(
        &fx.manager,
        &id,
        "c-0",
        json!({ "policy": "cancelRest", "applyToAll": false }),
    )
    .await;
    let snap = wait_terminal(&fx.manager, &id, 10).await;
    assert_eq!(snap["stage"], json!("cancelled"), "{snap}");
    assert_eq!(
        snap["dirs"]["done"],
        json!(0),
        "取消目录不得计为完成: {snap}"
    );
    assert_eq!(
        snap["files"]["done"],
        json!(0),
        "取消后后续文件不得被复制: {snap}"
    );
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/dircancel-dst").await,
        vec!["srcdir"],
        "cancelRest 后不得继续复制 copy-src.txt"
    );
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/dircancel-dst/srcdir").await,
        vec!["keep.txt"],
        "cancelRest 不得修改已有目录内容"
    );
}

/// review.md #07: 传输进行中触发同主机连接清理不得删除正在写入的 .nbpart 临时文件。
#[tokio::test]
async fn review_reconnect_cleanup_keeps_live_parts() {
    let _guard = TEST_MUTEX.lock().await;
    let fx = fixture("live-parts", 500).await;
    mkdir_remote(&fx.ssh, "dst-sess", "/home/user/out").await;
    let payload: Vec<u8> = (0..384 * 1024)
        .map(|i| ((i * 31 + 7) % 251) as u8)
        .collect();
    write_remote(&fx.ssh, "src-sess", "/home/user/test.bin", &payload).await;

    let id = submit(&fx, vec!["test.bin"], "/home/user/out", "b-live-parts").await;
    wait_for(&fx.manager, &id, 10, |s| {
        s["bytes"].as_u64().unwrap_or(0) > 0
    })
    .await;
    let before = remote_names(&fx.ssh, "dst-sess", "/home/user/out").await;
    assert!(
        before.iter().any(|p| p.contains(".nbpart-")),
        "在途传输应已创建 .nbpart 临时文件: {before:?}"
    );

    fx.manager
        .clone()
        .on_session_connected("dst-sess".to_string());
    tokio::time::sleep(Duration::from_millis(250)).await;
    let after = remote_names(&fx.ssh, "dst-sess", "/home/user/out").await;
    assert_eq!(
        before,
        after,
        "during live transfer {}",
        snapshot_of(&fx.manager, &id).unwrap()
    );

    let snap = wait_terminal(&fx.manager, &id, 20).await;
    assert_eq!(
        snap["stage"],
        json!("done"),
        "活跃临时文件保住后应正常完成: {snap}"
    );
    assert_eq!(
        read_remote(&fx.ssh, "dst-sess", "/home/user/out/test.bin").await,
        payload,
        "完成后目标字节必须完整一致"
    );
    assert_eq!(
        remote_names(&fx.ssh, "dst-sess", "/home/user/out").await,
        vec!["test.bin"],
        "完成后不得残留 .nbpart 临时文件"
    );
}

/// review.md #08: 首任务等待冲突时继续提交 100 个任务，首任务仍必须留在活跃表并可决策与取消。
#[tokio::test]
async fn review_live_registry() {
    let _guard = TEST_MUTEX.lock().await;
    let fx = fixture("registry", 0).await;
    let id = submit(
        &fx,
        vec!["srcdir", "copy-src.txt"],
        "/home/user",
        "b-registry-first",
    )
    .await;
    wait_for(&fx.manager, &id, 10, |s| s["stage"] == json!("waiting")).await;

    let mut extra_ids = Vec::new();
    for i in 0..100 {
        match fx
            .manager
            .submit_copy(
                fx.app.clone(),
                "src-sess",
                "/home/user",
                None,
                "dst-sess",
                "/home/user",
                None,
                vec!["srcdir".to_string()],
                &format!("b-registry-extra-{i}"),
                false,
            )
            .await
        {
            Ok(res) => {
                if let Some(tid) = res["taskId"].as_str() {
                    extra_ids.push(tid.to_string());
                }
            }
            // 修复后若在队列满时显式拒绝新任务，属于合法背压行为，不应 panic。
            Err(_) => break,
        }
    }

    let active_for_src = fx.manager.active_for_sessions(&["src-sess".to_string()]);
    assert!(
        active_for_src.iter().any(|t| t["taskId"] == json!(id)),
        "首任务仍处于冲突等待，不应被挤出活跃集合; visible count {}",
        fx.manager.list().len()
    );

    let resolved = fx
        .manager
        .resolve_conflict(&id, "c-0", json!({ "policy": "skip", "applyToAll": false }))
        .await;
    assert!(
        resolved.is_ok(),
        "cannot resolve active conflict after extra submits: {resolved:?}, visible count {}",
        fx.manager.list().len()
    );

    // c-0 跳过 srcdir 后推进到第二个条目 copy-src.txt 的冲突 c-1，再验证首任务仍可取消
    wait_for(&fx.manager, &id, 10, |s| {
        s["dirs"]["skipped"].as_u64().unwrap_or(0) >= 1 && s["stage"] == json!("waiting")
    })
    .await;
    assert!(
        fx.manager.cancel(&id).is_ok(),
        "cannot cancel active conflict, visible count {}",
        fx.manager.list().len()
    );
    let snap = wait_terminal(&fx.manager, &id, 10).await;
    assert_eq!(snap["stage"], json!("cancelled"), "{snap}");

    for extra_id in extra_ids {
        let _ = fx.manager.cancel(&extra_id);
    }
}
