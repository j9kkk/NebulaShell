//! 远程在线编辑(review.md 02)的定向安全回归测试：
//! 经 `tokio::io::duplex` 跑真实 `russh_sftp` 协议帧，覆盖：
//! - P1：另存走同目录独占受限临时文件、写入前确保权限、禁止覆盖发布、并发新建与 WRITE/CLOSE 失败不删他人文件、
//!   SETSTAT 不支持时绝不把 0600 静默放宽成 0644；
//! - P2：`posix_rename_strict` 保留显式 `OpUnsupported`，泛化 `Failure` / 权限错 / 超时绝不归类为
//!   `E_ATOMIC_UNSUPPORTED` 或触发原位 `TRUNCATE`；
//! - 兼容：`vendor/russh-sftp` 的 `posix_rename` 保持对旧调用方的回退行为不变。
use super::editor::{
    editor_error_code, read_text, write_text, write_text_with_options, WriteTextOptions,
    E_ATOMIC_UNSUPPORTED,
};
use russh_sftp::client::error::Error as SftpErr;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{
    Attrs, Data, FileAttributes, FileMode, Handle, OpenFlags, Packet, Status, StatusCode,
};
use russh_sftp::server::{Handler as SftpHandler, StatusReply};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
struct Observed {
    open_calls: Mutex<Vec<(String, OpenFlags, Option<u32>)>>,
    write_modes: Mutex<Vec<(String, u32)>>,
    setstat_calls: Mutex<Vec<(String, Option<u32>)>>,
    remove_calls: Mutex<Vec<String>>,
    rename_calls: Mutex<Vec<(String, String)>>,
    posix_rename_calls: Mutex<Vec<(String, String)>>,
    hardlink_calls: Mutex<Vec<(String, String)>>,
}

#[derive(Clone)]
struct MockConfig {
    files: Arc<Mutex<HashMap<String, (Vec<u8>, u32)>>>,
    observed: Arc<Observed>,
    honor_open_mode: bool,
    omit_stat_permissions: bool,
    omit_lstat_permissions: bool,
    advertise_hardlink: bool,
    fail_hardlink: Option<StatusCode>,
    fail_setstat: Option<StatusCode>,
    fail_write: Option<StatusCode>,
    fail_close: Option<StatusCode>,
    fail_posix_rename: Option<StatusCode>,
    stall_posix_rename: bool,
    rename_reject_existing: bool,
    inject_target_on_write: Option<(String, Vec<u8>, u32)>,
    inject_target_on_close: Option<(String, Vec<u8>, u32)>,
    inject_target_on_rename: Option<(String, Vec<u8>, u32)>,
}

impl MockConfig {
    fn new(initial: HashMap<String, (Vec<u8>, u32)>) -> Self {
        Self {
            files: Arc::new(Mutex::new(initial)),
            observed: Arc::new(Observed::default()),
            honor_open_mode: false,
            omit_stat_permissions: false,
            omit_lstat_permissions: false,
            advertise_hardlink: false,
            fail_hardlink: None,
            fail_setstat: None,
            fail_write: None,
            fail_close: None,
            fail_posix_rename: None,
            stall_posix_rename: false,
            rename_reject_existing: true,
            inject_target_on_write: None,
            inject_target_on_close: None,
            inject_target_on_rename: None,
        }
    }
}

struct EditorMockFs {
    cfg: MockConfig,
    next_handle: usize,
    handles: HashMap<String, String>,
    injected_write: bool,
    injected_close: bool,
    injected_rename: bool,
}

fn make_file_attrs(len: u64, mode: Option<u32>) -> FileAttributes {
    FileAttributes {
        size: Some(len),
        uid: None,
        user: None,
        gid: None,
        group: None,
        permissions: mode.map(|m| FileMode::REG.bits() | (m & 0o7777)),
        atime: None,
        mtime: Some(1_700_000_000),
    }
}

fn decode_two_strings(data: &[u8]) -> Option<(String, String)> {
    if data.len() < 4 {
        return None;
    }
    let l1 = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let rest = data.get(4..)?;
    let s1 = std::str::from_utf8(rest.get(..l1)?).ok()?.to_string();
    let rest = rest.get(l1..)?;
    if rest.len() < 4 {
        return None;
    }
    let l2 = u32::from_be_bytes([rest[0], rest[1], rest[2], rest[3]]) as usize;
    let s2 = std::str::from_utf8(rest.get(4..4 + l2)?).ok()?.to_string();
    Some((s1, s2))
}

fn ok_status(id: u32) -> Status {
    Status {
        id,
        status_code: StatusCode::Ok,
        error_message: "Ok".into(),
        language_tag: "en-US".into(),
    }
}

impl SftpHandler for EditorMockFs {
    type Error = StatusReply;

    fn unimplemented(&self) -> Self::Error {
        StatusReply::new(StatusCode::OpUnsupported)
    }

    fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> impl Future<Output = Result<russh_sftp::protocol::Version, Self::Error>> + Send {
        let mut version = russh_sftp::protocol::Version::new();
        if self.cfg.advertise_hardlink {
            version.extensions.insert(
                russh_sftp::extensions::HARDLINK.to_string(),
                "1".to_string(),
            );
        }
        std::future::ready(Ok(version))
    }

    fn open(
        &mut self,
        id: u32,
        filename: String,
        pflags: OpenFlags,
        attrs: FileAttributes,
    ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
        let req_perm = attrs.permissions.map(|p| p & 0o7777);
        self.cfg
            .observed
            .open_calls
            .lock()
            .unwrap()
            .push((filename.clone(), pflags, req_perm));

        let is_write = pflags.contains(OpenFlags::WRITE);
        let mut files = self.cfg.files.lock().unwrap();
        let exists = files.contains_key(&filename);
        let err = if is_write {
            if pflags.contains(OpenFlags::CREATE) && pflags.contains(OpenFlags::EXCLUDE) && exists {
                Some(StatusCode::Failure)
            } else if !exists {
                if !pflags.contains(OpenFlags::CREATE) {
                    Some(StatusCode::NoSuchFile)
                } else {
                    let created_mode = if self.cfg.honor_open_mode {
                        req_perm.unwrap_or(0o644)
                    } else {
                        0o644
                    };
                    files.insert(filename.clone(), (Vec::new(), created_mode));
                    None
                }
            } else {
                if pflags.contains(OpenFlags::TRUNCATE) {
                    if let Some((buf, _)) = files.get_mut(&filename) {
                        buf.clear();
                    }
                }
                None
            }
        } else if !exists {
            Some(StatusCode::NoSuchFile)
        } else {
            None
        };
        drop(files);

        if let Some(code) = err {
            return std::future::ready(Err(StatusReply::new(code)));
        }
        let handle = format!("h{}", self.next_handle);
        self.next_handle += 1;
        self.handles.insert(handle.clone(), filename);
        std::future::ready(Ok(Handle { id, handle }))
    }

    fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> impl Future<Output = Result<Data, Self::Error>> + Send {
        let Some(name) = self.handles.get(&handle).cloned() else {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        };
        let files = self.cfg.files.lock().unwrap();
        let Some((buf, _)) = files.get(&name) else {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        };
        let start = offset as usize;
        if start >= buf.len() {
            return std::future::ready(Err(StatusReply::new(StatusCode::Eof)));
        }
        let end = (start + len as usize).min(buf.len());
        std::future::ready(Ok(Data {
            id,
            data: buf[start..end].to_vec(),
        }))
    }

    fn write(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let Some(name) = self.handles.get(&handle).cloned() else {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        };
        let mut files = self.cfg.files.lock().unwrap();
        if !self.injected_write && name.contains(".nebula-edit-") {
            if let Some((target, bytes, mode)) = &self.cfg.inject_target_on_write {
                self.injected_write = true;
                files.insert(target.clone(), (bytes.clone(), *mode));
            }
        }
        let cur_mode = files.get(&name).map(|(_, m)| *m).unwrap_or(0);
        self.cfg
            .observed
            .write_modes
            .lock()
            .unwrap()
            .push((name.clone(), cur_mode));

        if let Some(code) = self.cfg.fail_write {
            return std::future::ready(Err(StatusReply::new(code)));
        }
        let Some((buf, _)) = files.get_mut(&name) else {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        };
        let start = offset as usize;
        let end = start + data.len();
        if end > buf.len() {
            buf.resize(end, 0);
        }
        buf[start..end].copy_from_slice(&data);
        std::future::ready(Ok(ok_status(id)))
    }

    fn close(
        &mut self,
        id: u32,
        handle: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let name = self.handles.remove(&handle);
        if let Some(ref p) = name {
            if !self.injected_close && p.contains(".nebula-edit-") {
                if let Some((target, bytes, mode)) = &self.cfg.inject_target_on_close {
                    self.injected_close = true;
                    self.cfg
                        .files
                        .lock()
                        .unwrap()
                        .insert(target.clone(), (bytes.clone(), *mode));
                }
            }
            if p.contains(".nebula-edit-") {
                if let Some(code) = self.cfg.fail_close {
                    return std::future::ready(Err(StatusReply::new(code)));
                }
            }
        }
        std::future::ready(Ok(ok_status(id)))
    }

    fn stat(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Attrs, Self::Error>> + Send {
        let files = self.cfg.files.lock().unwrap();
        match files.get(&path) {
            Some((buf, mode)) => {
                let perm = if self.cfg.omit_stat_permissions {
                    None
                } else {
                    Some(*mode)
                };
                std::future::ready(Ok(Attrs {
                    id,
                    attrs: make_file_attrs(buf.len() as u64, perm),
                }))
            }
            None => std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile))),
        }
    }

    fn lstat(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Attrs, Self::Error>> + Send {
        let files = self.cfg.files.lock().unwrap();
        match files.get(&path) {
            Some((buf, mode)) => {
                let perm = if self.cfg.omit_lstat_permissions && path.contains(".nebula-edit-") {
                    None
                } else {
                    Some(*mode)
                };
                std::future::ready(Ok(Attrs {
                    id,
                    attrs: make_file_attrs(buf.len() as u64, perm),
                }))
            }
            None => std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile))),
        }
    }

    fn setstat(
        &mut self,
        id: u32,
        path: String,
        attrs: FileAttributes,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        self.cfg
            .observed
            .setstat_calls
            .lock()
            .unwrap()
            .push((path.clone(), attrs.permissions.map(|p| p & 0o7777)));
        if let Some(code) = self.cfg.fail_setstat {
            return std::future::ready(Err(StatusReply::new(code)));
        }
        let mut files = self.cfg.files.lock().unwrap();
        let Some((_, mode)) = files.get_mut(&path) else {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        };
        if let Some(p) = attrs.permissions {
            *mode = p & 0o7777;
        }
        std::future::ready(Ok(ok_status(id)))
    }

    fn remove(
        &mut self,
        id: u32,
        filename: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        self.cfg
            .observed
            .remove_calls
            .lock()
            .unwrap()
            .push(filename.clone());
        let removed = self.cfg.files.lock().unwrap().remove(&filename);
        if removed.is_none() {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        }
        std::future::ready(Ok(ok_status(id)))
    }

    fn rename(
        &mut self,
        id: u32,
        oldpath: String,
        newpath: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        self.cfg
            .observed
            .rename_calls
            .lock()
            .unwrap()
            .push((oldpath.clone(), newpath.clone()));
        let mut files = self.cfg.files.lock().unwrap();
        if !self.injected_rename {
            if let Some((target, bytes, mode)) = &self.cfg.inject_target_on_rename {
                if target == &newpath {
                    self.injected_rename = true;
                    files.insert(target.clone(), (bytes.clone(), *mode));
                }
            }
        }
        if !files.contains_key(&oldpath) {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        }
        if self.cfg.rename_reject_existing && files.contains_key(&newpath) {
            return std::future::ready(Err(StatusReply::new(StatusCode::Failure)));
        }
        if let Some(entry) = files.remove(&oldpath) {
            files.insert(newpath, entry);
        }
        std::future::ready(Ok(ok_status(id)))
    }

    fn extended(
        &mut self,
        id: u32,
        request: String,
        data: Vec<u8>,
    ) -> impl Future<Output = Result<Packet, Self::Error>> + Send {
        let cfg = self.cfg.clone();
        async move {
            if request == russh_sftp::extensions::HARDLINK {
                let Some((oldpath, newpath)) = decode_two_strings(&data) else {
                    return Err(StatusReply::new(StatusCode::BadMessage));
                };
                cfg.observed
                    .hardlink_calls
                    .lock()
                    .unwrap()
                    .push((oldpath.clone(), newpath.clone()));
                if let Some(code) = cfg.fail_hardlink {
                    return Err(StatusReply::new(code));
                }
                let mut files = cfg.files.lock().unwrap();
                if let Some((target, bytes, mode)) = &cfg.inject_target_on_rename {
                    if target == &newpath && !files.contains_key(target) {
                        files.insert(target.clone(), (bytes.clone(), *mode));
                    }
                }
                let Some(entry) = files.get(&oldpath).cloned() else {
                    return Err(StatusReply::new(StatusCode::NoSuchFile));
                };
                if files.contains_key(&newpath) {
                    return Err(StatusReply::new(StatusCode::Failure));
                }
                files.insert(newpath, entry);
                return Ok(Packet::Status(ok_status(id)));
            }
            if request != "posix-rename@openssh.com" {
                return Err(StatusReply::new(StatusCode::OpUnsupported));
            }
            let Some((oldpath, newpath)) = decode_two_strings(&data) else {
                return Err(StatusReply::new(StatusCode::BadMessage));
            };
            cfg.observed
                .posix_rename_calls
                .lock()
                .unwrap()
                .push((oldpath.clone(), newpath.clone()));
            if cfg.stall_posix_rename {
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
            if let Some(code) = cfg.fail_posix_rename {
                return Err(StatusReply::new(code));
            }
            let mut files = cfg.files.lock().unwrap();
            let Some(entry) = files.remove(&oldpath) else {
                return Err(StatusReply::new(StatusCode::NoSuchFile));
            };
            files.insert(newpath, entry);
            Ok(Packet::Status(ok_status(id)))
        }
    }
}

async fn spawn_mock(
    cfg: MockConfig,
) -> (
    SftpSession,
    Arc<Observed>,
    Arc<Mutex<HashMap<String, (Vec<u8>, u32)>>>,
) {
    let observed = cfg.observed.clone();
    let files = cfg.files.clone();
    let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
    let fs = EditorMockFs {
        cfg,
        next_handle: 0,
        handles: HashMap::new(),
        injected_write: false,
        injected_close: false,
        injected_rename: false,
    };
    tokio::spawn(async move {
        let _ = russh_sftp::server::run(server_stream, fs).await;
    });
    let sftp = SftpSession::new(client_stream)
        .await
        .expect("init SftpSession over duplex");
    (sftp, observed, files)
}

// ───────────────────────── P1：另存安全（临时文件 / 写入前权限 / 禁止覆盖 / SETSTAT 不支持） ─────────────────────────

#[tokio::test]
async fn save_as_uses_exclusive_restricted_temp_enforces_mode_before_write_and_publishes_no_overwrite(
) {
    let src = "/home/user/secret.conf";
    let dst = "/home/user/secret-copy.conf";
    let mut init = HashMap::new();
    init.insert(src.to_string(), (b"token=old\n".to_vec(), 0o600));
    // 模拟忽略 OPEN 属性、默认 0644 建文件的服务端（但支持 SETSTAT）
    let cfg = MockConfig::new(init);
    let (sftp, obs, files) = spawn_mock(cfg).await;

    let read = read_text(&sftp, src, None).await.unwrap();
    let res = write_text_with_options(
        &sftp,
        src,
        "token=new\n",
        read["sha256"].as_str(),
        Some("lf"),
        false,
        WriteTextOptions {
            allow_in_place_fallback: false,
            save_as_path: Some(dst.to_string()),
        },
    )
    .await
    .expect("另存应成功");
    assert_eq!(res["saved"], true);
    assert_eq!(res["savedAs"], true);
    assert_eq!(res["path"], dst);

    // 1) 绝不直接对最终路径发起写模式 OPEN；临时文件在同目录独占创建且请求 0600 权限
    let write_opens: Vec<_> = obs
        .open_calls
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, f, _)| f.contains(OpenFlags::WRITE))
        .cloned()
        .collect();
    assert_eq!(write_opens.len(), 1);
    let (tmp_path, flags, req_perm) = &write_opens[0];
    assert_ne!(tmp_path, dst, "另存绝不得直接写最终路径");
    assert!(
        tmp_path.starts_with("/home/user/.nebula-edit-"),
        "临时文件必须在目标同目录: {tmp_path}"
    );
    assert!(flags.contains(OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE));
    assert_eq!(*req_perm, Some(0o600), "OPEN 必须携带受限权限 0600");

    // 2) 每次 WRITE 到达服务端时，临时文件权限已收紧为 0600（绝不在 0644 下写密文）
    let write_modes = obs.write_modes.lock().unwrap().clone();
    assert!(!write_modes.is_empty());
    for (p, mode_at_write) in &write_modes {
        assert_eq!(p, tmp_path);
        assert_eq!(
            *mode_at_write, 0o600,
            "写入正文前临时文件必须已是 0600，实际: {:04o}",
            mode_at_write
        );
    }

    // 3) 最终以禁止覆盖的普通 RENAME 发布（绝不走 posix-rename）
    assert!(obs.posix_rename_calls.lock().unwrap().is_empty());
    let renames = obs.rename_calls.lock().unwrap().clone();
    assert_eq!(renames, vec![(tmp_path.clone(), dst.to_string())]);

    // 4) 目标内容与权限 0600 完整落盘，原文件未改，无临时文件残留
    let map = files.lock().unwrap();
    assert_eq!(map.len(), 2);
    assert_eq!(map[src], (b"token=old\n".to_vec(), 0o600));
    assert_eq!(map[dst], (b"token=new\n".to_vec(), 0o600));
}

#[tokio::test]
async fn save_as_writes_under_0600_then_restores_non_0600_modes_including_readonly() {
    for orig_mode in [0o644u32, 0o755, 0o400] {
        let src = "/home/user/src.conf";
        let dst = "/home/user/dst.conf";
        let mut init = HashMap::new();
        init.insert(src.to_string(), (b"v1\n".to_vec(), orig_mode));
        let (sftp, obs, files) = spawn_mock(MockConfig::new(init)).await;

        let read = read_text(&sftp, src, None).await.unwrap();
        write_text_with_options(
            &sftp,
            src,
            "v2\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: false,
                save_as_path: Some(dst.to_string()),
            },
        )
        .await
        .expect("另存应成功");

        // 写入期间临时文件受限于 0600
        let write_modes = obs.write_modes.lock().unwrap().clone();
        assert!(!write_modes.is_empty());
        assert!(
            write_modes.iter().all(|(_, m)| *m == 0o600),
            "写入期间应保持 0600: {write_modes:?}"
        );

        // 发布后权限恢复为原文件模式
        let map = files.lock().unwrap();
        assert_eq!(
            map[dst],
            (b"v2\n".to_vec(), orig_mode),
            "发布后应精确继承 {:04o}",
            orig_mode
        );
    }
}

#[tokio::test]
async fn save_as_write_failure_with_concurrent_target_never_deletes_other_writers_file() {
    let src = "/home/user/a.conf";
    let dst = "/home/user/out.conf";
    let mut init = HashMap::new();
    init.insert(src.to_string(), (b"src\n".to_vec(), 0o600));
    let mut cfg = MockConfig::new(init);
    cfg.fail_write = Some(StatusCode::Failure);
    cfg.inject_target_on_write = Some((dst.to_string(), b"other-writer".to_vec(), 0o644));

    let (sftp, obs, files) = spawn_mock(cfg).await;
    let read = read_text(&sftp, src, None).await.unwrap();

    let err = write_text_with_options(
        &sftp,
        src,
        "my-content\n",
        read["sha256"].as_str(),
        Some("lf"),
        false,
        WriteTextOptions {
            allow_in_place_fallback: false,
            save_as_path: Some(dst.to_string()),
        },
    )
    .await
    .expect_err("WRITE 失败必须报错");
    assert!(err.contains("write"), "{err}");

    let removes = obs.remove_calls.lock().unwrap().clone();
    assert_eq!(removes.len(), 1);
    assert!(
        removes[0].contains(".nebula-edit-"),
        "只能清理临时文件: {removes:?}"
    );
    assert!(!removes.contains(&dst.to_string()), "绝不得删除目标路径");

    let map = files.lock().unwrap();
    assert_eq!(
        map.get(dst).map(|(b, m)| (b.as_slice(), *m)),
        Some((b"other-writer".as_slice(), 0o644)),
        "并发写入者创建的目标文件必须毫发无损"
    );
    assert!(
        !map.keys().any(|k| k.contains(".nebula-edit-")),
        "临时文件必须已清理"
    );
}

#[tokio::test]
async fn save_as_close_failure_with_concurrent_target_never_deletes_other_writers_file() {
    let src = "/home/user/a.conf";
    let dst = "/home/user/out.conf";
    let mut init = HashMap::new();
    init.insert(src.to_string(), (b"src\n".to_vec(), 0o600));
    let mut cfg = MockConfig::new(init);
    cfg.fail_close = Some(StatusCode::Failure);
    cfg.inject_target_on_close = Some((dst.to_string(), b"other-on-close".to_vec(), 0o640));

    let (sftp, obs, files) = spawn_mock(cfg).await;
    let read = read_text(&sftp, src, None).await.unwrap();

    let err = write_text_with_options(
        &sftp,
        src,
        "my-content\n",
        read["sha256"].as_str(),
        Some("lf"),
        false,
        WriteTextOptions {
            allow_in_place_fallback: false,
            save_as_path: Some(dst.to_string()),
        },
    )
    .await
    .expect_err("CLOSE 失败必须报错");
    assert!(err.contains("close"), "{err}");

    let removes = obs.remove_calls.lock().unwrap().clone();
    assert_eq!(removes.len(), 1);
    assert!(removes[0].contains(".nebula-edit-"));
    assert!(!removes.contains(&dst.to_string()));

    let map = files.lock().unwrap();
    assert_eq!(
        map.get(dst).map(|(b, m)| (b.as_slice(), *m)),
        Some((b"other-on-close".as_slice(), 0o640)),
        "CLOSE 失败时绝不能误删并发新建的目标文件"
    );
    assert!(!map.keys().any(|k| k.contains(".nebula-edit-")));
}

#[tokio::test]
async fn save_as_concurrent_create_before_publish_rejects_overwrite_and_cleans_only_temp() {
    let src = "/home/user/a.conf";
    let dst = "/home/user/raced.conf";
    let mut init = HashMap::new();
    init.insert(src.to_string(), (b"src\n".to_vec(), 0o600));
    let mut cfg = MockConfig::new(init);
    cfg.inject_target_on_rename = Some((dst.to_string(), b"winner".to_vec(), 0o600));

    let (sftp, obs, files) = spawn_mock(cfg).await;
    let read = read_text(&sftp, src, None).await.unwrap();

    let err = write_text_with_options(
        &sftp,
        src,
        "loser\n",
        read["sha256"].as_str(),
        Some("lf"),
        false,
        WriteTextOptions {
            allow_in_place_fallback: false,
            save_as_path: Some(dst.to_string()),
        },
    )
    .await
    .expect_err("并发新建目标时禁止覆盖发布必须拒绝");
    assert!(err.contains("已存在"), "{err}");
    assert!(obs.posix_rename_calls.lock().unwrap().is_empty());

    let removes = obs.remove_calls.lock().unwrap().clone();
    assert_eq!(removes.len(), 1);
    assert!(removes[0].contains(".nebula-edit-"));
    assert!(!removes.contains(&dst.to_string()));

    let map = files.lock().unwrap();
    assert_eq!(map[dst], (b"winner".to_vec(), 0o600));
    assert!(!map.keys().any(|k| k.contains(".nebula-edit-")));
}

#[tokio::test]
async fn save_as_aborts_before_write_when_setstat_unsupported_and_0600_would_widen_to_0644() {
    let src = "/home/user/secret.conf";
    let dst = "/home/user/secret-copy.conf";
    let mut init = HashMap::new();
    init.insert(src.to_string(), (b"top-secret\n".to_vec(), 0o600));
    let mut cfg = MockConfig::new(init);
    cfg.honor_open_mode = false; // 忽略 OPEN 属性，按 0644 建临时文件
    cfg.fail_setstat = Some(StatusCode::OpUnsupported);

    let (sftp, obs, files) = spawn_mock(cfg).await;
    let read = read_text(&sftp, src, None).await.unwrap();

    let err = write_text_with_options(
        &sftp,
        src,
        "new-secret\n",
        read["sha256"].as_str(),
        Some("lf"),
        false,
        WriteTextOptions {
            allow_in_place_fallback: false,
            save_as_path: Some(dst.to_string()),
        },
    )
    .await
    .expect_err("SETSTAT 不支持且临时文件权限宽于 0600 时绝不能报告成功");
    assert!(err.contains("0600") && err.contains("0644"), "{err}");

    assert!(
        obs.write_modes.lock().unwrap().is_empty(),
        "权限不满足前绝不得写入任何正文"
    );
    assert!(obs.rename_calls.lock().unwrap().is_empty());

    let map = files.lock().unwrap();
    assert!(!map.contains_key(dst), "目标文件不得被创建");
    assert!(
        !map.keys().any(|k| k.contains(".nebula-edit-")),
        "临时文件必须已清理"
    );
    assert_eq!(map[src], (b"top-secret\n".to_vec(), 0o600));
}

#[tokio::test]
async fn save_as_succeeds_safely_when_setstat_unsupported_but_open_honored_0600() {
    let src = "/home/user/secret.conf";
    let dst = "/home/user/secret-copy.conf";
    let mut init = HashMap::new();
    init.insert(src.to_string(), (b"top-secret\n".to_vec(), 0o600));
    let mut cfg = MockConfig::new(init);
    cfg.honor_open_mode = true; // 服务端遵守 OPEN(0600)
    cfg.fail_setstat = Some(StatusCode::OpUnsupported);

    let (sftp, obs, files) = spawn_mock(cfg).await;
    let read = read_text(&sftp, src, None).await.unwrap();

    let res = write_text_with_options(
        &sftp,
        src,
        "new-secret\n",
        read["sha256"].as_str(),
        Some("lf"),
        false,
        WriteTextOptions {
            allow_in_place_fallback: false,
            save_as_path: Some(dst.to_string()),
        },
    )
    .await
    .expect("OPEN 已生效 0600 时即使 SETSTAT 不支持也应安全另存");
    assert_eq!(res["saved"], true);
    assert_eq!(res["savedAs"], true);

    let write_modes = obs.write_modes.lock().unwrap().clone();
    assert!(!write_modes.is_empty());
    assert!(write_modes.iter().all(|(_, m)| *m == 0o600));

    let map = files.lock().unwrap();
    assert_eq!(map[dst], (b"new-secret\n".to_vec(), 0o600));
    assert!(!map.keys().any(|k| k.contains(".nebula-edit-")));
}

#[tokio::test]
async fn save_as_aborts_when_setstat_unsupported_and_lstat_omits_permissions_or_setstat_fails_generically(
) {
    // 1) SETSTAT OpUnsupported 且 lstat 未返回权限位 -> 无法证明安全，必须拒绝
    {
        let src = "/home/user/secret.conf";
        let dst = "/home/user/copy.conf";
        let mut init = HashMap::new();
        init.insert(src.to_string(), (b"s\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.honor_open_mode = true;
        cfg.omit_lstat_permissions = true;
        cfg.fail_setstat = Some(StatusCode::OpUnsupported);
        let (sftp, obs, files) = spawn_mock(cfg).await;
        let read = read_text(&sftp, src, None).await.unwrap();
        let err = write_text_with_options(
            &sftp,
            src,
            "x\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: false,
                save_as_path: Some(dst.to_string()),
            },
        )
        .await
        .expect_err("未返回权限位时不得盲信");
        assert!(err.contains("权限"), "{err}");
        assert!(obs.write_modes.lock().unwrap().is_empty());
        assert!(!files.lock().unwrap().contains_key(dst));
    }

    // 2) SETSTAT 返回泛化 Failure（即使 OPEN 遵守了 0600）-> 直接失败并清理临时文件
    {
        let src = "/home/user/secret.conf";
        let dst = "/home/user/copy.conf";
        let mut init = HashMap::new();
        init.insert(src.to_string(), (b"s\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.honor_open_mode = true;
        cfg.fail_setstat = Some(StatusCode::Failure);
        let (sftp, obs, files) = spawn_mock(cfg).await;
        let read = read_text(&sftp, src, None).await.unwrap();
        let err = write_text_with_options(
            &sftp,
            src,
            "x\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: false,
                save_as_path: Some(dst.to_string()),
            },
        )
        .await
        .expect_err("SETSTAT 泛化失败不得静默报告成功");
        assert!(err.contains("chmod"), "{err}");
        assert!(obs.write_modes.lock().unwrap().is_empty());
        let map = files.lock().unwrap();
        assert!(!map.contains_key(dst));
        assert!(!map.keys().any(|k| k.contains(".nebula-edit-")));
    }
}

// ───────────────────────── P2：禁止将泛化 Failure / 不确定错误归为能力不支持 ─────────────────────────

#[tokio::test]
async fn posix_rename_generic_failure_never_reports_atomic_unsupported_or_truncates() {
    let path = "/home/user/app.conf";
    let mut init = HashMap::new();
    init.insert(path.to_string(), (b"original-bytes\n".to_vec(), 0o600));
    let mut cfg = MockConfig::new(init);
    // 服务端支持 posix-rename，但因磁盘/权限/IO 返回泛化 Failure
    cfg.fail_posix_rename = Some(StatusCode::Failure);
    let (sftp, obs, files) = spawn_mock(cfg).await;

    let read = read_text(&sftp, path, None).await.unwrap();
    let sha = read["sha256"].as_str();

    // 1) 普通保存：绝不得返回 E_ATOMIC_UNSUPPORTED（避免诱导用户二次确认 TRUNCATE）
    let err1 = write_text(&sftp, path, "updated\n", sha, Some("lf"), false)
        .await
        .expect_err("posix-rename 返回泛化 Failure 必须报错");
    assert_eq!(
        editor_error_code(&err1),
        None,
        "泛化 Failure 绝不能归为 E_ATOMIC_UNSUPPORTED: {err1}"
    );
    assert!(err1.contains("rename"), "{err1}");

    // 2) 即使显式传 allow_in_place_fallback=true，泛化 Failure 也绝不得降级 TRUNCATE
    let err2 = write_text_with_options(
        &sftp,
        path,
        "updated\n",
        sha,
        Some("lf"),
        false,
        WriteTextOptions {
            allow_in_place_fallback: true,
            save_as_path: None,
        },
    )
    .await
    .expect_err("泛化 Failure 即使 allow_in_place_fallback=true 也必须直接返回失败");
    assert_eq!(editor_error_code(&err2), None, "{err2}");

    let trunc_opens: Vec<_> = obs
        .open_calls
        .lock()
        .unwrap()
        .iter()
        .filter(|(p, f, _)| p == path && f.contains(OpenFlags::TRUNCATE))
        .cloned()
        .collect();
    assert!(
        trunc_opens.is_empty(),
        "绝不得发起原位 TRUNCATE: {trunc_opens:?}"
    );
    assert!(
        obs.rename_calls.lock().unwrap().is_empty(),
        "严格 posix_rename_strict 不应回退普通 RENAME"
    );

    let map = files.lock().unwrap();
    assert_eq!(map[path], (b"original-bytes\n".to_vec(), 0o600));
    assert!(!map.keys().any(|k| k.contains(".nebula-edit-")));
}

#[tokio::test]
async fn posix_rename_permission_denied_and_setstat_generic_failure_never_trigger_atomic_unsupported(
) {
    // 1) posix-rename 返回 PermissionDenied -> WriteFailure（不归为 AtomicUnsupported）
    {
        let path = "/home/user/app.conf";
        let mut init = HashMap::new();
        init.insert(path.to_string(), (b"keep\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.fail_posix_rename = Some(StatusCode::PermissionDenied);
        let (sftp, obs, files) = spawn_mock(cfg).await;
        let read = read_text(&sftp, path, None).await.unwrap();
        let err = write_text_with_options(
            &sftp,
            path,
            "new\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: true,
                save_as_path: None,
            },
        )
        .await
        .expect_err("rename PermissionDenied 应直接失败");
        assert_eq!(editor_error_code(&err), None, "{err}");
        assert!(obs
            .open_calls
            .lock()
            .unwrap()
            .iter()
            .all(|(p, f, _)| p != path || !f.contains(OpenFlags::TRUNCATE)));
        assert_eq!(files.lock().unwrap()[path], (b"keep\n".to_vec(), 0o600));
    }

    // 2) SETSTAT 返回泛化 Failure -> WriteFailure（不归为 AtomicUnsupported）
    {
        let path = "/home/user/app.conf";
        let mut init = HashMap::new();
        init.insert(path.to_string(), (b"keep\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.fail_setstat = Some(StatusCode::Failure);
        let (sftp, obs, files) = spawn_mock(cfg).await;
        let read = read_text(&sftp, path, None).await.unwrap();
        let err = write_text_with_options(
            &sftp,
            path,
            "new\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: true,
                save_as_path: None,
            },
        )
        .await
        .expect_err("SETSTAT 泛化 Failure 应直接失败");
        assert_eq!(editor_error_code(&err), None, "{err}");
        assert!(obs
            .open_calls
            .lock()
            .unwrap()
            .iter()
            .all(|(p, f, _)| p != path || !f.contains(OpenFlags::TRUNCATE)));
        let map = files.lock().unwrap();
        assert_eq!(map[path], (b"keep\n".to_vec(), 0o600));
        assert!(!map.keys().any(|k| k.contains(".nebula-edit-")));
    }
}

#[tokio::test]
async fn posix_rename_explicit_op_unsupported_allows_explicit_in_place_confirmation_without_plain_rename(
) {
    let path = "/home/user/app.conf";
    let mut init = HashMap::new();
    init.insert(path.to_string(), (b"v1\n".to_vec(), 0o600));
    let mut cfg = MockConfig::new(init);
    cfg.fail_posix_rename = Some(StatusCode::OpUnsupported);
    let (sftp, obs, files) = spawn_mock(cfg).await;

    let read = read_text(&sftp, path, None).await.unwrap();
    let sha = read["sha256"].as_str();

    // 1) 未显式确认：返回 E_ATOMIC_UNSUPPORTED，且绝不回退普通 RENAME
    let err = write_text(&sftp, path, "v2\n", sha, Some("lf"), false)
        .await
        .expect_err("显式 OpUnsupported 应返回 E_ATOMIC_UNSUPPORTED");
    assert_eq!(editor_error_code(&err), Some(E_ATOMIC_UNSUPPORTED), "{err}");
    assert!(
        obs.rename_calls.lock().unwrap().is_empty(),
        "posix_rename_strict 遇 OpUnsupported 不应回退普通 RENAME"
    );
    assert_eq!(files.lock().unwrap()[path], (b"v1\n".to_vec(), 0o600));
    assert!(!files
        .lock()
        .unwrap()
        .keys()
        .any(|k| k.contains(".nebula-edit-")));

    // 2) 用户显式确认原位覆盖后成功保存并保留原权限
    let ok = write_text_with_options(
        &sftp,
        path,
        "v2\n",
        sha,
        Some("lf"),
        false,
        WriteTextOptions {
            allow_in_place_fallback: true,
            save_as_path: None,
        },
    )
    .await
    .expect("显式确认原位覆盖应成功");
    assert_eq!(ok["saved"], true);
    assert_eq!(ok["fallbackInPlace"], true);
    assert_eq!(files.lock().unwrap()[path], (b"v2\n".to_vec(), 0o600));
}

#[tokio::test]
async fn posix_rename_timeout_is_uncertain_and_never_falls_back_to_truncate() {
    let path = "/home/user/app.conf";
    let mut init = HashMap::new();
    init.insert(path.to_string(), (b"v1\n".to_vec(), 0o600));
    let mut cfg = MockConfig::new(init);
    cfg.stall_posix_rename = true;
    let (sftp, obs, files) = spawn_mock(cfg).await;
    sftp.set_timeout(1);

    let read = read_text(&sftp, path, None).await.unwrap();
    let err = write_text_with_options(
        &sftp,
        path,
        "v2\n",
        read["sha256"].as_str(),
        Some("lf"),
        false,
        WriteTextOptions {
            allow_in_place_fallback: true,
            save_as_path: None,
        },
    )
    .await
    .expect_err("rename 超时属于结果不确定，必须直接返回错误");
    assert_eq!(editor_error_code(&err), None, "{err}");
    assert!(err.contains("Timeout"), "{err}");
    assert!(obs
        .open_calls
        .lock()
        .unwrap()
        .iter()
        .all(|(p, f, _)| p != path || !f.contains(OpenFlags::TRUNCATE)));
    assert_eq!(files.lock().unwrap()[path], (b"v1\n".to_vec(), 0o600));
}

#[tokio::test]
async fn temp_replace_enforces_0600_before_write_even_when_open_mode_ignored() {
    let path = "/home/user/secret.conf";
    let mut init = HashMap::new();
    init.insert(path.to_string(), (b"secret=1\n".to_vec(), 0o600));
    let mut cfg = MockConfig::new(init);
    cfg.honor_open_mode = false;
    let (sftp, obs, files) = spawn_mock(cfg).await;

    let read = read_text(&sftp, path, None).await.unwrap();
    let res = write_text(
        &sftp,
        path,
        "secret=2\n",
        read["sha256"].as_str(),
        Some("lf"),
        false,
    )
    .await
    .expect("正常保存应成功");
    assert_eq!(res["saved"], true);

    let write_modes = obs.write_modes.lock().unwrap().clone();
    assert!(!write_modes.is_empty());
    assert!(
        write_modes.iter().all(|(_, m)| *m == 0o600),
        "temp_replace 写入正文前临时文件必须已是 0600: {write_modes:?}"
    );
    assert_eq!(files.lock().unwrap()[path], (b"secret=2\n".to_vec(), 0o600));
}

#[tokio::test]
async fn russh_sftp_posix_rename_keeps_fallback_while_strict_preserves_op_unsupported() {
    let mut init = HashMap::new();
    init.insert("/dir/a.tmp".to_string(), (b"new".to_vec(), 0o644));
    init.insert("/dir/b.tmp".to_string(), (b"new2".to_vec(), 0o644));
    init.insert("/dir/existing.txt".to_string(), (b"old".to_vec(), 0o644));
    let mut cfg = MockConfig::new(init);
    cfg.fail_posix_rename = Some(StatusCode::OpUnsupported);
    let (sftp, obs, files) = spawn_mock(cfg).await;

    // 1) posix_rename_strict：直接保留 OpUnsupported，不回退普通 RENAME
    let strict_err = sftp
        .posix_rename_strict("/dir/a.tmp", "/dir/existing.txt")
        .await
        .expect_err("strict API 必须保留 OpUnsupported");
    assert!(
        matches!(strict_err, SftpErr::Status(ref s) if s.status_code == StatusCode::OpUnsupported),
        "预期 OpUnsupported，实际: {strict_err:?}"
    );
    assert!(obs.rename_calls.lock().unwrap().is_empty());

    // 2) posix_rename（旧 API）：保持对其他调用方的自动回退行为不变
    sftp.posix_rename("/dir/b.tmp", "/dir/fresh.txt")
        .await
        .expect("普通 posix_rename 遇 OpUnsupported 仍应回退普通 RENAME");
    assert_eq!(
        obs.rename_calls.lock().unwrap().as_slice(),
        &[("/dir/b.tmp".to_string(), "/dir/fresh.txt".to_string())]
    );
    assert_eq!(files.lock().unwrap()["/dir/fresh.txt"].0, b"new2");
}

// ───────────────────────── Sol P1：源 STAT 缺省权限按 0600 处理 & save_as 优先 hardlink ─────────────────────────

#[tokio::test]
async fn write_text_and_save_as_default_to_0600_when_source_stat_omits_permissions() {
    // 1) 正常覆盖保存：源 STAT 不返回权限位 -> 必须以最小权限 0600 发布，绝不放宽为 0644
    {
        let path = "/home/user/secret.env";
        let mut init = HashMap::new();
        init.insert(path.to_string(), (b"KEY=old\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.omit_stat_permissions = true;
        let (sftp, obs, files) = spawn_mock(cfg).await;

        let read = read_text(&sftp, path, None).await.unwrap();
        assert_eq!(read["mode"], 0o600);
        let res = write_text(
            &sftp,
            path,
            "KEY=new\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
        )
        .await
        .expect("STAT 缺省权限时按 0600 原子保存应成功");
        assert_eq!(res["saved"], true);
        assert!(
            obs.setstat_calls
                .lock()
                .unwrap()
                .iter()
                .all(|(_, m)| *m == Some(0o600)),
            "绝不能把缺省权限的临时文件放宽成 0644: {:?}",
            *obs.setstat_calls.lock().unwrap()
        );
        assert_eq!(files.lock().unwrap()[path], (b"KEY=new\n".to_vec(), 0o600));
    }

    // 2) 另存（支持 SETSTAT）：源 STAT 不返回权限位 -> 另存目标必须落为 0600，绝不放宽为 0644
    {
        let src = "/home/user/secret.env";
        let dst = "/home/user/secret-copy.env";
        let mut init = HashMap::new();
        init.insert(src.to_string(), (b"KEY=old\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.omit_stat_permissions = true;
        let (sftp, obs, files) = spawn_mock(cfg).await;

        let read = read_text(&sftp, src, None).await.unwrap();
        let res = write_text_with_options(
            &sftp,
            src,
            "KEY=copy\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: false,
                save_as_path: Some(dst.to_string()),
            },
        )
        .await
        .expect("STAT 缺省权限时另存应以 0600 成功");
        assert_eq!(res["savedAs"], true);
        assert!(obs
            .setstat_calls
            .lock()
            .unwrap()
            .iter()
            .all(|(_, m)| *m == Some(0o600)));
        assert_eq!(files.lock().unwrap()[dst], (b"KEY=copy\n".to_vec(), 0o600));
    }

    // 3) 另存（不支持 SETSTAT 且 OPEN 被忽略成 0644）：
    //    源 STAT 不返回权限位时按 0600 要求校验，必须拒绝发布（绝不能因默认 0644 而误放行）
    {
        let src = "/home/user/secret.env";
        let dst = "/home/user/leaked.env";
        let mut init = HashMap::new();
        init.insert(src.to_string(), (b"KEY=old\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.omit_stat_permissions = true;
        cfg.honor_open_mode = false;
        cfg.fail_setstat = Some(StatusCode::OpUnsupported);
        let (sftp, obs, files) = spawn_mock(cfg).await;

        let read = read_text(&sftp, src, None).await.unwrap();
        let err = write_text_with_options(
            &sftp,
            src,
            "KEY=secret\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: false,
                save_as_path: Some(dst.to_string()),
            },
        )
        .await
        .expect_err("STAT 缺省权限且临时文件实际为 0644 时必须拒绝发布私密内容");
        assert!(err.contains("0600") && err.contains("0644"), "{err}");
        assert!(obs.write_modes.lock().unwrap().is_empty());
        assert!(!files.lock().unwrap().contains_key(dst));
        assert!(!files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.contains(".nebula-edit-")));
    }
}

#[tokio::test]
async fn save_as_prefers_hardlink_when_advertised_and_never_falls_back_to_rename() {
    // 1) 声明 hardlink：另存走 hardlink 发布并清理临时链接，不调用 rename / posix-rename
    {
        let src = "/home/user/a.conf";
        let dst = "/home/user/b.conf";
        let mut init = HashMap::new();
        init.insert(src.to_string(), (b"v1\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.advertise_hardlink = true;
        cfg.rename_reject_existing = false;
        let (sftp, obs, files) = spawn_mock(cfg).await;

        let read = read_text(&sftp, src, None).await.unwrap();
        let res = write_text_with_options(
            &sftp,
            src,
            "v2\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: false,
                save_as_path: Some(dst.to_string()),
            },
        )
        .await
        .expect("声明 hardlink 时另存应成功");
        assert_eq!(res["savedAs"], true);
        assert_eq!(obs.hardlink_calls.lock().unwrap().len(), 1);
        assert!(obs.rename_calls.lock().unwrap().is_empty());
        assert!(obs.posix_rename_calls.lock().unwrap().is_empty());
        let removes = obs.remove_calls.lock().unwrap().clone();
        assert_eq!(removes.len(), 1);
        assert!(removes[0].contains(".nebula-edit-"));
        assert_eq!(files.lock().unwrap()[dst], (b"v2\n".to_vec(), 0o600));
    }

    // 2) 声明 hardlink 但调用失败（模拟底层盘不支持硬链接）：严禁退回 rename，清理临时文件
    {
        let src = "/home/user/a.conf";
        let dst = "/home/user/c.conf";
        let mut init = HashMap::new();
        init.insert(src.to_string(), (b"v1\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.advertise_hardlink = true;
        cfg.fail_hardlink = Some(StatusCode::OpUnsupported);
        let (sftp, obs, files) = spawn_mock(cfg).await;

        let read = read_text(&sftp, src, None).await.unwrap();
        let err = write_text_with_options(
            &sftp,
            src,
            "v2\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: false,
                save_as_path: Some(dst.to_string()),
            },
        )
        .await
        .expect_err("hardlink 失败不得退回普通 rename");
        assert!(err.contains("另存失败"), "{err}");
        assert_eq!(obs.hardlink_calls.lock().unwrap().len(), 1);
        assert!(obs.rename_calls.lock().unwrap().is_empty());
        assert!(!files.lock().unwrap().contains_key(dst));
        assert!(!files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.contains(".nebula-edit-")));
    }

    // 3) 声明 hardlink 且并发创建目标冲突：即使普通 RENAME 会覆盖也不得退回，保留并发写入者
    {
        let src = "/home/user/a.conf";
        let dst = "/home/user/raced.conf";
        let mut init = HashMap::new();
        init.insert(src.to_string(), (b"v1\n".to_vec(), 0o600));
        let mut cfg = MockConfig::new(init);
        cfg.advertise_hardlink = true;
        cfg.rename_reject_existing = false;
        cfg.inject_target_on_rename = Some((dst.to_string(), b"winner".to_vec(), 0o600));
        let (sftp, obs, files) = spawn_mock(cfg).await;

        let read = read_text(&sftp, src, None).await.unwrap();
        let err = write_text_with_options(
            &sftp,
            src,
            "loser\n",
            read["sha256"].as_str(),
            Some("lf"),
            false,
            WriteTextOptions {
                allow_in_place_fallback: false,
                save_as_path: Some(dst.to_string()),
            },
        )
        .await
        .expect_err("并发目标存在时 hardlink 必须拒绝覆盖");
        assert!(err.contains("已存在"), "{err}");
        assert_eq!(obs.hardlink_calls.lock().unwrap().len(), 1);
        assert!(obs.rename_calls.lock().unwrap().is_empty());
        assert_eq!(files.lock().unwrap()[dst], (b"winner".to_vec(), 0o600));
        assert!(!files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.contains(".nebula-edit-")));
    }
}
