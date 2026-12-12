// 远程在线编辑(readText / writeText)的真实 SFTP 端到端:拉起 node mock sshd,
// 经真实 SSH 协议 + 内存 SFTP 服务端跑读写,验证上限/类型/二进制拒绝、
// SHA256 并发冲突拦截、force 强制覆盖、CRLF 还原与权限保留。
//
// 平台限制同 integration.rs:仅 macOS/Linux(mock sshd 依赖 node 子进程)。
#![cfg(not(windows))]

use nebulashell_lib::config::Store;
use nebulashell_lib::sftp;
use nebulashell_lib::ssh::SshService;
use serde_json::json;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

struct MockSshd {
    child: Child,
    port: u16,
    dir: PathBuf,
}

impl Drop for MockSshd {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn start_mock_sshd(password: &str) -> MockSshd {
    let dir = std::env::temp_dir().join(format!(
        "nb-editor-sshd-{}-{}",
        std::process::id(),
        password.len()
    ));
    let _ = std::fs::create_dir_all(&dir);
    let port_file = dir.join("port");
    let helper =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../e2e/helpers/sshd-standalone.mjs");
    let child = Command::new("node")
        .arg(&helper)
        .arg(&port_file)
        .arg(password)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("启动 node mock sshd 失败(需要 node)");
    let start = std::time::Instant::now();
    loop {
        if let Ok(p) = std::fs::read_to_string(&port_file) {
            if let Ok(port) = p.trim().parse::<u16>() {
                return MockSshd { child, port, dir };
            }
        }
        if start.elapsed() > Duration::from_secs(15) {
            panic!("mock sshd 启动超时");
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn tmp_store(tag: &str) -> Arc<Store> {
    let dir = std::env::temp_dir().join(format!("nb-editor-store-{}-{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    Arc::new(Store::load_plain(dir))
}

/// 上传一份字节到远端(测试夹具:mock sshd 是内存文件系统,只能经 SFTP 写入)。
async fn seed<R: tauri::Runtime>(
    sftp: &russh_sftp::client::SftpSession,
    app: &tauri::AppHandle<R>,
    name: &str,
    bytes: &[u8],
) -> String {
    // upload 按**本地文件名**命名远端文件,所以夹具目录随机、文件名必须精确
    let dir = std::env::temp_dir().join(format!("nb-editor-seed-{}-{}", std::process::id(), name));
    let local = dir.join(name);
    tokio::fs::create_dir_all(&dir).await.ok();
    tokio::fs::write(&local, bytes).await.expect("写本地夹具");
    sftp::upload(
        sftp,
        app.clone(),
        "editor".to_string(),
        local.to_str().unwrap(),
        "/home/user",
    )
    .await
    .expect("上传夹具");
    tokio::fs::remove_file(&local).await.ok();
    format!("/home/user/{name}")
}

/// 远端原始字节(download 到本地临时文件后读回):哈希/换行断言必须看原始字节。
async fn remote_bytes<R: tauri::Runtime>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: &tauri::AppHandle<R>,
    remote: &str,
) -> Vec<u8> {
    let local = std::env::temp_dir().join(format!(
        "nb-editor-dl-{}-{}",
        std::process::id(),
        remote.rsplit('/').next().unwrap()
    ));
    sftp::download(
        sftp,
        app.clone(),
        "editor".to_string(),
        remote,
        local.to_str().unwrap(),
        "download",
        None,
        None,
    )
    .await
    .expect("下载校验");
    let bytes = tokio::fs::read(&local).await.expect("读回下载文件");
    tokio::fs::remove_file(&local).await.ok();
    bytes
}

#[tokio::test]
async fn sftp_editor_read_write_contract() {
    let app = tauri::test::mock_builder()
        .build(tauri::generate_context!())
        .expect("mock app");
    let handle = app.handle().clone();
    let mock = start_mock_sshd("itest-pass");
    let store = tmp_store("editor");
    let host = store
        .save_host(&json!({
            "name": "it-editor", "host": "127.0.0.1", "port": mock.port,
            "username": "root", "authType": "password", "password": "itest-pass"
        }))
        .unwrap();
    let full = store.host_full(host["id"].as_str().unwrap()).unwrap();
    let ssh = Arc::new(SshService::new(store.clone(), Default::default()));
    let sid = "editor";
    ssh.connect(handle.clone(), full, sid.into())
        .await
        .expect("连接");
    let chan = ssh.open_sftp(sid).await.expect("sftp 通道");

    // —— 夹具 ——
    let lf_bytes = "server {\n  listen 80;\n}\n".as_bytes();
    let lf_path = seed(&chan, &handle, "nb-lf.conf", lf_bytes).await;
    let crlf_bytes = "a\r\nb\r\n".as_bytes();
    let crlf_path = seed(&chan, &handle, "nb-crlf.conf", crlf_bytes).await;
    let bin_path = seed(&chan, &handle, "nb-bin.dat", b"ELF\x00\x01\x02").await;

    // 1) 正常文本:内容规范化 + 原始字节哈希 + 元信息
    let r = sftp::read_text(&chan, &lf_path, None)
        .await
        .expect("读文本");
    assert_eq!(r["content"], String::from_utf8(lf_bytes.to_vec()).unwrap());
    assert_eq!(r["eol"], "lf");
    assert_eq!(r["sha256"], sftp::sha256_of(lf_bytes));
    assert_eq!(r["size"], lf_bytes.len());
    assert_eq!(r["mode"], 0o644, "mode 取权限位(不含类型位)");
    assert_eq!(r["path"], lf_path);
    assert!(r["mtime"].as_u64().unwrap() > 0, "mtime 应为毫秒时间戳");

    // 2) CRLF:内容统一成 \n,eol 供回写还原
    let r = sftp::read_text(&chan, &crlf_path, None)
        .await
        .expect("读 CRLF");
    assert_eq!(r["content"], "a\nb\n");
    assert_eq!(r["eol"], "crlf");
    assert_eq!(
        r["sha256"],
        sftp::sha256_of(crlf_bytes),
        "哈希按原始 CRLF 字节算"
    );

    // 3) 二进制拒绝:E_BINARY
    let e = sftp::read_text(&chan, &bin_path, None)
        .await
        .expect_err("含 NUL 必须拒绝");
    assert_eq!(sftp::editor_error_code(&e), Some(sftp::E_BINARY), "{e}");

    // 4) 超大拒绝:maxBytes 收紧到 4 字节
    let e = sftp::read_text(&chan, &lf_path, Some(4))
        .await
        .expect_err("超上限必须拒绝");
    assert_eq!(sftp::editor_error_code(&e), Some(sftp::E_TOO_LARGE), "{e}");

    // 5) 目录拒绝:E_NOT_FILE
    let e = sftp::read_text(&chan, "/home/user/data", None)
        .await
        .expect_err("目录必须拒绝");
    assert_eq!(sftp::editor_error_code(&e), Some(sftp::E_NOT_FILE), "{e}");

    // 6) 正常保存:内容落盘 + 返回新哈希/大小
    let base = sftp::read_text(&chan, &lf_path, None).await.unwrap();
    let new_text = "server {\n  listen 8080;\n}\n";
    let w = sftp::write_text(
        &chan,
        &lf_path,
        new_text,
        base["sha256"].as_str(),
        Some("lf"),
        false,
    )
    .await
    .expect("保存");
    assert_eq!(w["saved"], true);
    assert_eq!(w["conflict"], false);
    assert_eq!(w["sha256"], sftp::sha256_of(new_text.as_bytes()));
    assert_eq!(w["size"], new_text.len());
    let raw = remote_bytes(chan.clone(), &handle, &lf_path).await;
    assert_eq!(raw, new_text.as_bytes(), "远端原始字节应等于写入内容");
    // 临时文件不许残留
    let listing = sftp::list(&chan, Some("/home/user".into())).await.unwrap();
    assert!(
        !listing["entries"].to_string().contains(".nebula-edit-"),
        "重命名成功后不得留下临时文件"
    );
    // 权限保留:重新读一次 mode
    let again = sftp::read_text(&chan, &lf_path, None).await.unwrap();
    assert_eq!(again["mode"], 0o644, "回写后权限保持 0644");

    // 7) SHA256 冲突拦截:用旧哈希保存 → 不覆盖
    let stale = sftp::write_text(
        &chan,
        &lf_path,
        "server {\n  listen 9999;\n}\n",
        base["sha256"].as_str(),
        Some("lf"),
        false,
    )
    .await
    .expect("冲突是正常回包,不是错误");
    assert_eq!(stale["saved"], false);
    assert_eq!(stale["conflict"], true);
    assert_eq!(stale["currentSha256"], sftp::sha256_of(new_text.as_bytes()));
    assert_eq!(stale["message"], "远端文件已被修改");
    assert_eq!(
        remote_bytes(chan.clone(), &handle, &lf_path).await,
        new_text.as_bytes(),
        "冲突时不得写入"
    );

    // 8) force 强制覆盖
    let forced_text = "server {\n  listen 9999;\n}\n";
    let forced = sftp::write_text(
        &chan,
        &lf_path,
        forced_text,
        base["sha256"].as_str(),
        Some("lf"),
        true,
    )
    .await
    .expect("force 保存");
    assert_eq!(forced["saved"], true);
    assert_eq!(
        remote_bytes(chan.clone(), &handle, &lf_path).await,
        forced_text.as_bytes()
    );

    // 9) CRLF 还原:eol=crlf 时回写成 \r\n(没有孤立 \n)
    let cr = sftp::read_text(&chan, &crlf_path, None).await.unwrap();
    let w = sftp::write_text(
        &chan,
        &crlf_path,
        "a\nb\nc\n",
        cr["sha256"].as_str(),
        Some("crlf"),
        false,
    )
    .await
    .expect("CRLF 保存");
    assert_eq!(w["saved"], true);
    let raw = remote_bytes(chan.clone(), &handle, &crlf_path).await;
    assert_eq!(raw, b"a\r\nb\r\nc\r\n", "CRLF 文件必须还原成 \\r\\n");
    let reread = sftp::read_text(&chan, &crlf_path, None).await.unwrap();
    assert_eq!(reread["eol"], "crlf");
    assert_eq!(reread["content"], "a\nb\nc\n");

    // 10) 缺少 expectedSha256 = 拒绝(不允许无校验盲写)
    let e = sftp::write_text(&chan, &lf_path, "x\n", None, Some("lf"), false)
        .await
        .expect_err("缺哈希必须拒绝");
    assert!(e.contains("expectedSha256"), "{e}");

    // 11) 非默认权限保留:0600 的配置写回后不得被 umask 放宽成 0644。
    //     主路径是「临时文件 setstat 成原权限 → posix-rename 原子替换」,这里
    //     顺带覆盖了临时文件路径(setstat + posix-rename),不再是回退分支。
    let secret_path = seed(&chan, &handle, "nb-secret.conf", b"token=1\n").await;
    let mut attrs = russh_sftp::protocol::FileAttributes::default();
    attrs.permissions = Some(0o600);
    chan.set_metadata(secret_path.as_str(), attrs)
        .await
        .expect("夹具 chmod 0600");
    let sec = sftp::read_text(&chan, &secret_path, None).await.unwrap();
    assert_eq!(sec["mode"], 0o600, "夹具权限应为 0600");
    let w = sftp::write_text(
        &chan,
        &secret_path,
        "token=2\n",
        sec["sha256"].as_str(),
        Some("lf"),
        false,
    )
    .await
    .expect("保存 0600 文件");
    assert_eq!(w["saved"], true);
    let after = chan.metadata(secret_path.as_str()).await.expect("stat");
    assert_eq!(
        after.permissions.map(|p| p & 0o7777),
        Some(0o600),
        "写回后权限必须仍是 0600"
    );

    // 12) force 覆盖超过硬上限(4 MiB)的文件:强制覆盖不做逐字节比对,
    //     不能被「读全量 → E_TOO_LARGE」拦死。
    let big = vec![b'a'; (sftp::EDIT_MAX_LIMIT_BYTES + 1024) as usize];
    let big_path = seed(&chan, &handle, "nb-big.conf", &big).await;
    let e = sftp::read_text(&chan, &big_path, None)
        .await
        .expect_err("超上限读应拒绝");
    assert_eq!(sftp::editor_error_code(&e), Some(sftp::E_TOO_LARGE), "{e}");
    let tiny = "tiny\n";
    let forced = sftp::write_text(&chan, &big_path, tiny, None, Some("lf"), true)
        .await
        .expect("force 覆盖超限文件");
    assert_eq!(forced["saved"], true);
    assert_eq!(
        remote_bytes(chan.clone(), &handle, &big_path).await,
        tiny.as_bytes(),
        "强制覆盖应把超限文件替换成新内容"
    );

    ssh.disconnect(sid).await;
}
