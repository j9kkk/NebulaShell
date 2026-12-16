//! VNC 协议层：认证方式（ARD Type 30 / VNC 密码 Type 2）、主机设置、RFB 版本归一、
//! 连接器构造与错误映射。

use std::pin::Pin;
use std::task::{Context, Poll};

use serde_json::Value;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use vnc::{PixelFormat, VncClient, VncConnector, VncEncoding, VncError};

use crate::ssh::BoxStream;

/// 认证方式：macOS「屏幕共享」账号（Type 30）或传统 VNC 密码（Type 2）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VncAuth {
    /// Apple ARD：`RFB 003.889` → 3.8 握手 → DH → AES-128-ECB 128 字节凭据块。
    Ard { username: String, password: String },
    /// 传统 VNC Authentication（DES 挑战）。
    Password { password: String },
}

impl VncAuth {
    /// 两种方式都要给 `set_auth_method` 备一份密码：ARD 服务端没开 type 30 时
    /// vnc-rs 会回落到「无认证」或「VNC 密码」，没有密码就报 `ArdNotOffered`。
    fn password(&self) -> &str {
        match self {
            VncAuth::Ard { password, .. } | VncAuth::Password { password } => password,
        }
    }
}

/// `set_auth_method` 要的 future 类型。密码在连接前已经拿到，`Ready` 就够。
pub type CredFuture = std::future::Ready<Result<String, VncError>>;

/// 主机配置里全部 `vnc*` 字段的归一视图（默认值与 `config.rs` 白名单一致）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VncSettings {
    /// `"ard" | "vnc-password"`
    pub auth_mode: String,
    pub ssh_tunnel: bool,
    /// `"auto" | "high" | "medium" | "low"`，渲染/带宽档位（后端保持 RGB24 帧通道）。
    pub quality: String,
    /// `24 | 16 | 8`，前端调色/缩放档位；NBFR 始终 RGB24。
    pub color_depth: i64,
    pub clipboard: bool,
    pub view_only: bool,
    pub scale_fit: bool,
    pub retina: bool,
}

impl VncSettings {
    pub fn from_host(host: &Value) -> Self {
        Self {
            auth_mode: match host["vncAuth"].as_str() {
                Some("vnc-password") => "vnc-password",
                _ => "ard",
            }
            .to_string(),
            ssh_tunnel: host["vncSshTunnel"].as_bool().unwrap_or(false),
            quality: match host["vncQuality"].as_str() {
                Some("high") => "high",
                Some("medium") => "medium",
                Some("low") => "low",
                _ => "auto",
            }
            .to_string(),
            color_depth: match host["vncColorDepth"].as_i64() {
                Some(16) => 16,
                Some(8) => 8,
                _ => 24,
            },
            clipboard: host["vncClipboard"].as_bool().unwrap_or(true),
            view_only: host["vncViewOnly"].as_bool().unwrap_or(false),
            scale_fit: host["vncScaleFit"].as_bool().unwrap_or(true),
            retina: host["vncRetina"].as_bool().unwrap_or(true),
        }
    }
}

/// ARD 凭据块每个字段上限 64 字节（UTF-8 字节数，按字节截断/填充）。
/// 超长时 vnc-rs 会静默截断导致认证失败，这里在连接前显式报中文错误。
pub fn validate_ard_credentials(username: &str, password: &str) -> Result<(), String> {
    if username.len() > 64 {
        return Err(format!(
            "ARD 用户名超过 64 字节上限（当前 {} 字节）",
            username.len()
        ));
    }
    if password.len() > 64 {
        return Err(format!(
            "ARD 密码超过 64 字节上限（当前 {} 字节）",
            password.len()
        ));
    }
    Ok(())
}

/// macOS 屏幕共享服务端自报的非标准 RFB 版本串。
const APPLE_RFB_VERSION: &[u8; 12] = b"RFB 003.889\n";
/// 归一后喂给 vnc-rs 的标准 3.8 版本串（vnc-rs 只认 3.3 / 3.7 / 3.8）。
const NORMALIZED_RFB_VERSION: &[u8; 12] = b"RFB 003.008\n";

/// RFB 版本握手用的流包装器：缓存服务端首 12 字节版本串，按需把 macOS 的
/// `RFB 003.889\n` 归一成 `RFB 003.008\n` 再转发，其余字节与其余版本串原样透传。
///
/// 存在原因：`vnc-rs 0.6.1` 只在带 ARD 凭据（`ard.is_some()`）时才把 `003.889`
/// 当作 3.8 处理；「VNC 密码」模式下它按 RFC 6143 兜底把 `003.889` 解析成 3.3，
/// 于是客户端回 `RFB 003.003\n`，macOS 15+ 直接以 `Incompatible Version.` 拒连。
/// 归一放在传输层，不引入 vendor 分叉，也不改 vnc-rs 的版本协商逻辑。
pub struct AppleRfbVersionStream<S> {
    inner: S,
    /// `true`（仅 VNC 密码模式）时归一 `RFB 003.889\n`；`false`（ARD 模式）只缓冲不替换。
    normalize_apple_version: bool,
    /// 判定前累积的服务端首 12 字节（短分片读入时可能分多次到达）。
    prefix: [u8; 12],
    prefix_len: usize,
    /// 判定后待转发的首段（归一结果或原样前缀）。
    head: Vec<u8>,
    head_pos: usize,
    decided: bool,
}

impl<S> AppleRfbVersionStream<S> {
    pub fn new(inner: S, normalize_apple_version: bool) -> Self {
        Self {
            inner,
            normalize_apple_version,
            prefix: [0u8; 12],
            prefix_len: 0,
            head: Vec::new(),
            head_pos: 0,
            decided: false,
        }
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> AsyncRead for AppleRfbVersionStream<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let me = self.get_mut();
        if !me.decided {
            // 必须攒够 12 字节才能判定版本串；不足时继续读，EOF 则已读部分原样透传。
            while me.prefix_len < APPLE_RFB_VERSION.len() {
                let (poll, filled) = {
                    let mut tmp = ReadBuf::new(&mut me.prefix[me.prefix_len..]);
                    let poll = Pin::new(&mut me.inner).poll_read(cx, &mut tmp);
                    (poll, tmp.filled().len())
                };
                match poll {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Err(err)) => return Poll::Ready(Err(err)),
                    Poll::Ready(Ok(())) => {
                        if filled == 0 {
                            break;
                        }
                        me.prefix_len += filled;
                    }
                }
            }
            let len = me.prefix_len;
            let head: &[u8] = if me.normalize_apple_version
                && len == APPLE_RFB_VERSION.len()
                && &me.prefix == APPLE_RFB_VERSION
            {
                NORMALIZED_RFB_VERSION
            } else {
                &me.prefix[..len]
            };
            me.head = head.to_vec();
            me.head_pos = 0;
            me.decided = true;
        }
        if me.head_pos < me.head.len() {
            let n = buf.remaining().min(me.head.len() - me.head_pos);
            buf.put_slice(&me.head[me.head_pos..me.head_pos + n]);
            me.head_pos += n;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut me.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for AppleRfbVersionStream<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// 把一条已建立的字节流（直连 5900 或 SSH `direct_tcpip` 隧道）包成 VNC 连接器。
///
/// 像素格式固定 `rgba()`：网络字节序 `[r, g, b, a]`，正好是
/// [`crate::remote_frame::rgba_to_rgb24`] 的输入约定，中间不需要再交换通道。
/// 「VNC 密码」模式开启 [`AppleRfbVersionStream`] 的 `003.889` 归一；
/// ARD 模式只缓冲首 12 字节后原样透传（vnc-rs 自己处理 Apple 版本串与 Type 30）。
pub fn connector(stream: BoxStream, auth: &VncAuth) -> VncConnector<BoxStream, CredFuture> {
    let normalize_apple_version = matches!(auth, VncAuth::Password { .. });
    let stream: BoxStream = Box::new(AppleRfbVersionStream::new(stream, normalize_apple_version));
    let connector = VncConnector::new(stream)
        .set_pixel_format(PixelFormat::rgba())
        // 顺序就是 SetEncodings 的顺序：macOS 会挑第一个它认识的编码。
        .add_encoding(VncEncoding::Zrle)
        .add_encoding(VncEncoding::Raw)
        .add_encoding(VncEncoding::CopyRect)
        .allow_shared(true)
        .set_auth_method(std::future::ready(Ok(auth.password().to_string())));
    match auth {
        VncAuth::Ard { username, password } => {
            connector.set_ard_credentials(username.clone(), password.clone())
        }
        VncAuth::Password { .. } => connector,
    }
}

/// 握手 + 认证 + ServerInit 全流程，返回已连接的客户端。
pub async fn start_client(stream: BoxStream, auth: &VncAuth) -> Result<VncClient, VncError> {
    let state = connector(stream, auth).build()?.try_start().await?;
    state.finish()
}

/// ARD 被服务端拒认（`Authentication or authorization failure`，不区分大小写）时
/// 拼出含原始原因的中文排障指引；其它原因返回 `None`（只保留原文案）。
fn ard_auth_failure_hint(reason: &str) -> Option<String> {
    let rejected = reason
        .to_lowercase()
        .contains("authentication or authorization failure");
    if !rejected {
        return None;
    }
    Some(format!(
        "ARD 认证失败: {reason}\n\
         排障建议：\n\
         1. 核对 macOS 短用户名（在「终端」执行 whoami 获取）与系统登录密码是否正确；\n\
         2. 确认「系统设置 → 通用 → 共享」已开启「屏幕共享」，并允许该账号访问；\n\
         3. 若目标机设置的是独立 VNC 密码，请在主机设置中改选「VNC 密码」模式。"
    ))
}

/// 把 `vnc-rs` 错误翻译成可读的中文消息（`vnc:state.error.message` / connect 返回值）。
pub fn map_vnc_error(error: VncError) -> String {
    match error {
        VncError::NoPassword => "VNC 密码未配置".to_string(),
        VncError::WrongPassword => "VNC 密码错误".to_string(),
        VncError::ArdAuthFailed(reason) => {
            ard_auth_failure_hint(&reason).unwrap_or_else(|| format!("ARD 认证失败: {reason}"))
        }
        VncError::ArdNotOffered => {
            "服务端未提供 ARD 认证（Type 30），请改用 VNC 密码认证".to_string()
        }
        VncError::ArdVersionConflict(_) => "服务端 RFB 版本不支持 ARD 认证".to_string(),
        VncError::ArdProtocol(reason) => format!("ARD 协议错误: {reason}"),
        VncError::InvalidSecurityTyep(code) => {
            format!("服务端拒绝了认证方式（security type {code}）")
        }
        VncError::NoEncoding => "未协商到可用的 VNC 编码".to_string(),
        VncError::InvalidImageData => "VNC 服务端图像数据无法解码".to_string(),
        VncError::ConnectError => "VNC 连接失败".to_string(),
        VncError::IoError(e) => format!("VNC 连接 I/O 错误: {e}"),
        other => format!("VNC 协议错误: {other}"),
    }
}
