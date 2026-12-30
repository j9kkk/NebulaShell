//! 统一管理集成测试用 node mock sshd 子进程生命周期:
//! - 每次启动创建进程 + UUID 隔离的临时目录与 port 文件,支持并发拉起多实例;
//! - 就绪轮询同时检测子进程提前退出、端口文件解析与回环 TCP 可连接性;
//! - 启动失败、超时或用例提前退出(panic unwind / drop)均保证 kill + wait + 删除临时目录。
#![allow(dead_code)]

use std::fs::File;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const DEFAULT_STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
const POLL_INTERVAL: Duration = Duration::from_millis(50);

/// mock sshd 启动参数。保留 `read_delay_ms`(SFTP 慢读延迟)与
/// `cat_close_after`(延迟探测常驻通道提前断流)两个故障注入维度。
#[derive(Debug, Clone)]
pub struct MockSshdOptions {
    pub tag: String,
    pub password: String,
    pub read_delay_ms: u32,
    pub cat_close_after: u32,
    pub startup_timeout: Duration,
    pub node_bin: PathBuf,
    pub helper_script: PathBuf,
}

impl MockSshdOptions {
    pub fn new(tag: impl Into<String>, password: impl Into<String>) -> Self {
        Self {
            tag: tag.into(),
            password: password.into(),
            read_delay_ms: 0,
            cat_close_after: 0,
            startup_timeout: DEFAULT_STARTUP_TIMEOUT,
            node_bin: PathBuf::from("node"),
            helper_script: default_helper_script(),
        }
    }

    pub fn with_read_delay_ms(mut self, read_delay_ms: u32) -> Self {
        self.read_delay_ms = read_delay_ms;
        self
    }

    pub fn with_cat_close_after(mut self, cat_close_after: u32) -> Self {
        self.cat_close_after = cat_close_after;
        self
    }

    pub fn with_startup_timeout(mut self, timeout: Duration) -> Self {
        self.startup_timeout = timeout;
        self
    }

    pub fn with_node_bin(mut self, node_bin: impl Into<PathBuf>) -> Self {
        self.node_bin = node_bin.into();
        self
    }

    pub fn with_helper_script(mut self, helper_script: impl Into<PathBuf>) -> Self {
        self.helper_script = helper_script.into();
        self
    }
}

pub fn default_helper_script() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../e2e/helpers/sshd-standalone.mjs")
}

/// 进程受管的 mock sshd 句柄;Drop 时统一 kill + wait + 删除临时目录。
pub struct MockSshd {
    child: Child,
    pub port: u16,
    dir: PathBuf,
}

impl MockSshd {
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn start(opts: MockSshdOptions) -> Self {
        Self::try_start(opts).expect("启动 node mock sshd 失败")
    }

    pub fn start_default(tag: &str, password: &str) -> Self {
        Self::start(MockSshdOptions::new(tag, password))
    }

    pub fn start_with_delay(tag: &str, password: &str, read_delay_ms: u32) -> Self {
        Self::start(MockSshdOptions::new(tag, password).with_read_delay_ms(read_delay_ms))
    }

    pub fn start_with_cat_close(tag: &str, password: &str, cat_close_after: u32) -> Self {
        Self::start(MockSshdOptions::new(tag, password).with_cat_close_after(cat_close_after))
    }

    pub fn try_start(opts: MockSshdOptions) -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!(
            "nb-mock-sshd-{}-{}-{}",
            sanitize_tag(&opts.tag),
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("创建 mock sshd 临时目录 {} 失败: {e}", dir.display()))?;

        let port_file = dir.join("port");
        let stderr_file = dir.join("stderr.log");
        let stderr_stdio = match File::create(&stderr_file) {
            Ok(f) => Stdio::from(f),
            Err(_) => Stdio::null(),
        };

        let mut cmd = Command::new(&opts.node_bin);
        cmd.arg(&opts.helper_script)
            .arg(&port_file)
            .arg(&opts.password)
            .arg(opts.read_delay_ms.to_string())
            .arg(opts.cat_close_after.to_string())
            .stdout(Stdio::null())
            .stderr(stderr_stdio);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!(
                    "拉起 mock sshd ({} {}) 失败: {e}",
                    opts.node_bin.display(),
                    opts.helper_script.display()
                ));
            }
        };

        let start = Instant::now();
        loop {
            if let Ok(raw) = std::fs::read_to_string(&port_file) {
                if let Ok(port) = raw.trim().parse::<u16>() {
                    if port > 0 && port_is_listening(port) {
                        return Ok(Self { child, port, dir });
                    }
                }
            }

            match child.try_wait() {
                Ok(Some(status)) => {
                    let stderr = read_stderr_snippet(&stderr_file);
                    let _ = std::fs::remove_dir_all(&dir);
                    return Err(format!(
                        "mock sshd 就绪前提前退出({status}){}",
                        format_stderr_suffix(&stderr)
                    ));
                }
                Ok(None) => {}
                Err(e) => {
                    cleanup_child_and_dir(&mut child, &dir);
                    return Err(format!("轮询 mock sshd 进程状态失败: {e}"));
                }
            }

            if start.elapsed() >= opts.startup_timeout {
                let stderr = read_stderr_snippet(&stderr_file);
                cleanup_child_and_dir(&mut child, &dir);
                return Err(format!(
                    "mock sshd 启动超时({:?}){}",
                    opts.startup_timeout,
                    format_stderr_suffix(&stderr)
                ));
            }

            std::thread::sleep(POLL_INTERVAL);
        }
    }
}

impl Drop for MockSshd {
    fn drop(&mut self) {
        cleanup_child_and_dir(&mut self.child, &self.dir);
    }
}

fn cleanup_child_and_dir(child: &mut Child, dir: &Path) {
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(dir);
}

fn port_is_listening(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

fn sanitize_tag(tag: &str) -> String {
    let clean: String = tag
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean.is_empty() {
        "sshd".to_string()
    } else {
        clean
    }
}

fn read_stderr_snippet(path: &Path) -> String {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .trim()
        .chars()
        .take(500)
        .collect()
}

fn format_stderr_suffix(stderr: &str) -> String {
    if stderr.is_empty() {
        String::new()
    } else {
        format!(": {stderr}")
    }
}
