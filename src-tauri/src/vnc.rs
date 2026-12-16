//! VNC / macOS 屏幕共享（Apple ARD）远程桌面后端（#11）。
//!
//! 设计要点：
//! - 传输复用 [`SshService::open_target_stream`] 的 [`BoxStream`]：直连 `tcp:5900` 与
//!   多级 SSH `direct_tcpip` 隧道返回同一条抽象流，原样喂给 `vnc_rs` 的 `VncConnector`。
//!   由于 RFB 协议本身没有传输层加密，跨公网访问应配置 `jumpIds`（SSH 隧道）。
//! - 认证支持 Apple ARD（`RFB 003.889` / Security Type 30 / 4096-bit DH）与传统
//!   VNC 密码（Type 2 / DES 挑战）。ARD 凭据块每个字段上限 64 字节，连接前显式校验。
//! - 画面复用 [`crate::remote_frame`] 的 NBFR 帧通道：维护离屏 RGB24 framebuffer，
//!   把 `VncEvent::RawImage` 落进缓冲区并按 64×64 瓦片记账，同一 tick 内合并相邻脏
//!   瓦片，按 ~30fps 节流推送 `FRAME_KIND_DIRTY` 包；连接建立与分辨率变化时推整帧
//!   `FRAME_KIND_FULL`。首帧合帧避免 IPC 帧包风暴。
//! - 只读模式（`vncViewOnly=true`）在后端直接丢弃 `pointer`/`key` 输入；原生 RFB
//!   剪贴板（方案 A，仅 ASCII/Latin-1）由 `vncClipboard` 开关控制双向收发。

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::atomic::{AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Mutex as AsyncMutex};
use vnc::{
    ClientKeyEvent, ClientMouseEvent, PixelFormat, Rect, VncClient, VncConnector, VncEncoding,
    VncError, VncEvent, X11Event,
};

use crate::config::Store;
use crate::remote_frame::{
    encode_frame_packet_rgb24_mode, FrameSink, FRAME_KIND_DIRTY, FRAME_KIND_FULL,
};
use crate::ssh::{BoxStream, SetupHandles, SshService};

/// 单步握手/TCP 建连超时。
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// 等待服务端 ServerInit 后首个 SetResolution 事件的上限。
const INIT_TIMEOUT: Duration = Duration::from_secs(10);
/// 帧包节流间隔：约 30fps。
const FRAME_INTERVAL: Duration = Duration::from_millis(33);
/// 增量帧请求间隔：约 30fps 向服务端要脏区。
const REFRESH_INTERVAL: Duration = Duration::from_millis(33);
/// 脏区瓦片边长。
const DIRTY_TILE: u16 = 64;
/// 空闲轮询退避档位（毫秒）：连续无帧时 2→8→20→50，有帧/事件/输入立即回到 2。
const IDLE_BACKOFF_MS: [u64; 4] = [2, 8, 20, 50];

/// 会话空闲轮询退避器（纯状态机，便于单测）：
/// 旧实现空闲时固定 2ms（500 次/秒）忙轮询，改成按连续无帧次数渐进退避。
#[derive(Debug, Default)]
pub(crate) struct IdleBackoff {
    step: usize,
}

impl IdleBackoff {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// 有帧、有事件或有输入时回到最短间隔。
    pub(crate) fn reset(&mut self) {
        self.step = 0;
    }

    /// 记录一次无帧轮询，返回本轮应等待的时长；连续空闲逐档拉长并封顶。
    pub(crate) fn next_delay(&mut self) -> Duration {
        let idx = self.step.min(IDLE_BACKOFF_MS.len() - 1);
        self.step = (self.step + 1).min(IDLE_BACKOFF_MS.len() - 1);
        Duration::from_millis(IDLE_BACKOFF_MS[idx])
    }
}

/// 会话事件发射器：`(事件名, 载荷)`。生产环境映射到 `events::emit_evt`，测试收集到内存。
pub type VncEmitter = Arc<dyn Fn(&'static str, Value) + Send + Sync>;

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

/// 前端 `vnc:input` 载荷（与前端卡契约字段一一对应）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum VncInputPayload {
    Pointer {
        x: u16,
        y: u16,
        #[serde(rename = "buttonMask", default)]
        button_mask: u8,
    },
    Key {
        keysym: u32,
        down: bool,
    },
    Clipboard {
        text: String,
    },
}

impl VncInputPayload {
    fn is_pointer_or_key(&self) -> bool {
        matches!(
            self,
            VncInputPayload::Pointer { .. } | VncInputPayload::Key { .. }
        )
    }
}

/// VNC 会话表里的一项：输入命令队列 + 只读标记 + 代次。
struct VncSession {
    tx: mpsc::UnboundedSender<VncCommand>,
    view_only: bool,
    epoch: u64,
}

pub(crate) enum VncCommand {
    Input(VncInputPayload),
    Disconnect,
}

static NEXT_EPOCH: AtomicU64 = AtomicU64::new(1);

/// 离屏帧缓冲：RGB24 像素 + 64×64 脏瓦片位图 + 合帧输出。
///
/// 合并规则：每行连续脏瓦片先合成一条横向 run；相邻两行同一 x 区间的 run
/// 继续向下并成矩形。这样一块 128×64 的更新只发一个 128×64 脏矩形，而不是
/// 两个 64×64 包；互不相邻的瓦片区各占一块，不会合出整屏包围盒。
pub struct FrameBuffer {
    width: u16,
    height: u16,
    pixels: Vec<u8>,
    tile_cols: usize,
    tile_rows: usize,
    dirty: Vec<bool>,
    last_flush: Option<Instant>,
    /// 是否允许 deflate（前端传 `compression: "deflate"` 时为 true）。
    compress: bool,
}

impl FrameBuffer {
    pub fn new(width: u16, height: u16) -> Self {
        let mut fb = Self {
            width,
            height,
            pixels: Vec::new(),
            tile_cols: 0,
            tile_rows: 0,
            dirty: Vec::new(),
            last_flush: None,
            compress: true,
        };
        fb.resize(width, height);
        fb
    }

    /// 按前端能力设置帧压缩开关；`false` 时所有帧固定为未压缩 v3。
    pub fn set_compression(&mut self, compress: bool) {
        self.compress = compress;
    }

    pub fn compression(&self) -> bool {
        self.compress
    }

    pub fn width(&self) -> u16 {
        self.width
    }

    pub fn height(&self) -> u16 {
        self.height
    }

    /// 分辨率变化时重建缓冲（清空画面并丢掉旧脏区），返回是否真的变了。
    pub fn resize(&mut self, width: u16, height: u16) -> bool {
        if width == self.width && height == self.height && !self.pixels.is_empty() {
            return false;
        }
        self.width = width;
        self.height = height;
        self.pixels = vec![0u8; usize::from(width) * usize::from(height) * 3];
        self.tile_cols = usize::from(width).div_ceil(usize::from(DIRTY_TILE));
        self.tile_rows = usize::from(height).div_ceil(usize::from(DIRTY_TILE));
        self.dirty = vec![false; self.tile_cols * self.tile_rows];
        self.last_flush = None;
        true
    }

    pub fn has_dirty(&self) -> bool {
        self.dirty.iter().any(|&d| d)
    }

    /// 距上次推帧是否已到节流间隔。
    pub fn due(&self, interval: Duration) -> bool {
        self.last_flush
            .map(|t| t.elapsed() >= interval)
            .unwrap_or(true)
    }

    fn mark_dirty_rect(&mut self, x: usize, y: usize, w: usize, h: usize) {
        if w == 0 || h == 0 || self.tile_cols == 0 || self.tile_rows == 0 {
            return;
        }
        let tile = usize::from(DIRTY_TILE);
        let tx0 = (x / tile).min(self.tile_cols - 1);
        let tx1 = ((x + w - 1) / tile).min(self.tile_cols - 1);
        let ty0 = (y / tile).min(self.tile_rows - 1);
        let ty1 = ((y + h - 1) / tile).min(self.tile_rows - 1);
        for ty in ty0..=ty1 {
            for tx in tx0..=tx1 {
                self.dirty[ty * self.tile_cols + tx] = true;
            }
        }
    }

    /// 把一块 `rgba()` 像素（VNC `RawImage`）落进离屏缓冲并记脏。
    /// 越界部分按缓冲区尺寸裁剪；长度与矩形不匹配时整块忽略。
    pub fn blit_rgba(&mut self, rect: Rect, pixels: &[u8]) {
        let (w, h) = (usize::from(self.width), usize::from(self.height));
        let x0 = usize::from(rect.x);
        let y0 = usize::from(rect.y);
        let rw = usize::from(rect.width);
        let rh = usize::from(rect.height);
        if rw == 0 || rh == 0 || x0 >= w || y0 >= h {
            return;
        }
        if pixels.len() < rw * rh * 4 {
            return;
        }
        let cw = rw.min(w - x0);
        let ch = rh.min(h - y0);
        let src_stride = rw * 4;
        for row in 0..ch {
            let src_row = row * src_stride;
            let dst_row = ((y0 + row) * w + x0) * 3;
            for col in 0..cw {
                let s = src_row + col * 4;
                let d = dst_row + col * 3;
                self.pixels[d..d + 3].copy_from_slice(&pixels[s..s + 3]);
            }
        }
        self.mark_dirty_rect(x0, y0, cw, ch);
    }

    /// 就地实现 CopyRect：先从 src 拷出（处理重叠），再写到 dst 并记脏。
    pub fn copy_rect(&mut self, dst: Rect, src: Rect) {
        let (w, h) = (usize::from(self.width), usize::from(self.height));
        let sx = usize::from(src.x);
        let sy = usize::from(src.y);
        let dx = usize::from(dst.x);
        let dy = usize::from(dst.y);
        if sx >= w || sy >= h || dx >= w || dy >= h {
            return;
        }
        let cw = usize::from(dst.width)
            .min(usize::from(src.width))
            .min(w - sx)
            .min(w - dx);
        let ch = usize::from(dst.height)
            .min(usize::from(src.height))
            .min(h - sy)
            .min(h - dy);
        if cw == 0 || ch == 0 {
            return;
        }
        let mut tmp = Vec::with_capacity(cw * ch * 3);
        for row in 0..ch {
            let off = ((sy + row) * w + sx) * 3;
            tmp.extend_from_slice(&self.pixels[off..off + cw * 3]);
        }
        for row in 0..ch {
            let off = ((dy + row) * w + dx) * 3;
            self.pixels[off..off + cw * 3].copy_from_slice(&tmp[row * cw * 3..(row + 1) * cw * 3]);
        }
        self.mark_dirty_rect(dx, dy, cw, ch);
    }

    /// 取出并清空当前脏瓦片，合并为像素矩形列表。
    fn take_dirty_rects(&mut self) -> Vec<(u16, u16, u16, u16)> {
        // active: (x0_tile, x1_tile, y0_tile, height_tiles)
        let mut active: Vec<(usize, usize, usize, usize)> = Vec::new();
        let mut finished: Vec<(usize, usize, usize, usize)> = Vec::new();
        for ty in 0..self.tile_rows {
            let mut runs: Vec<(usize, usize)> = Vec::new();
            let mut tx = 0;
            while tx < self.tile_cols {
                if self.dirty[ty * self.tile_cols + tx] {
                    let start = tx;
                    while tx < self.tile_cols && self.dirty[ty * self.tile_cols + tx] {
                        tx += 1;
                    }
                    runs.push((start, tx));
                } else {
                    tx += 1;
                }
            }
            let mut next_active = Vec::new();
            for (rx0, rx1) in runs {
                if let Some(pos) = active.iter().position(|a| a.0 == rx0 && a.1 == rx1) {
                    let mut a = active.remove(pos);
                    a.3 += 1;
                    next_active.push(a);
                } else {
                    next_active.push((rx0, rx1, ty, 1));
                }
            }
            finished.extend(active.drain(..));
            active = next_active;
        }
        finished.extend(active);
        self.dirty.fill(false);

        let tile = u32::from(DIRTY_TILE);
        let (dw, dh) = (u32::from(self.width), u32::from(self.height));
        let mut rects: Vec<(u16, u16, u16, u16)> = finished
            .into_iter()
            .filter_map(|(x0, x1, y0, ht)| {
                let x = (x0 as u32) * tile;
                let y = (y0 as u32) * tile;
                if x >= dw || y >= dh {
                    return None;
                }
                let x2 = ((x1 as u32) * tile).min(dw);
                let y2 = (((y0 + ht) as u32) * tile).min(dh);
                Some((x as u16, y as u16, (x2 - x) as u16, (y2 - y) as u16))
            })
            .filter(|(_, _, w, h)| *w > 0 && *h > 0)
            .collect();
        rects.sort_unstable_by_key(|r| (r.1, r.0));
        rects
    }

    fn crop_rgb24(&self, x: u16, y: u16, w: u16, h: u16) -> Vec<u8> {
        let stride = usize::from(self.width) * 3;
        let mut out = Vec::with_capacity(usize::from(w) * usize::from(h) * 3);
        for row in 0..usize::from(h) {
            let off = usize::from(y + row as u16) * stride + usize::from(x) * 3;
            out.extend_from_slice(&self.pixels[off..off + usize::from(w) * 3]);
        }
        out
    }

    /// 合并脏瓦片并编码成一帧或多帧 `FRAME_KIND_DIRTY` 包（同时刷新节流时间戳）。
    pub fn take_dirty_packets(&mut self) -> Vec<Vec<u8>> {
        let rects = self.take_dirty_rects();
        self.last_flush = Some(Instant::now());
        rects
            .into_iter()
            .map(|(x, y, w, h)| {
                let rgb = self.crop_rgb24(x, y, w, h);
                encode_frame_packet_rgb24_mode(
                    FRAME_KIND_DIRTY,
                    x,
                    y,
                    w,
                    h,
                    self.width,
                    self.height,
                    &rgb,
                    self.compress,
                )
            })
            .collect()
    }

    /// 整桌面一帧（连接建立、分辨率变化时）。
    pub fn full_packet(&self) -> Vec<u8> {
        encode_frame_packet_rgb24_mode(
            FRAME_KIND_FULL,
            0,
            0,
            self.width,
            self.height,
            self.width,
            self.height,
            &self.pixels,
            self.compress,
        )
    }
}

/// 单个会话的运行上下文：帧缓冲、设置、事件发射器。
struct SessionCtx {
    session_id: String,
    settings: VncSettings,
    tunneled: bool,
    auth_mode: String,
    desktop_name: String,
    fb: FrameBuffer,
    emit: VncEmitter,
    frame_sink: Option<FrameSink>,
}

impl SessionCtx {
    fn emit(&self, name: &'static str, payload: Value) {
        (self.emit)(name, payload);
    }

    fn emit_state(&self, state: &str, extra: Value) {
        let mut payload = json!({
            "sessionId": self.session_id.clone(),
            "state": state,
        });
        if let (Some(obj), Some(extra)) = (payload.as_object_mut(), extra.as_object()) {
            for (k, v) in extra {
                obj.insert(k.clone(), v.clone());
            }
        }
        self.emit("vnc:state", payload);
    }

    fn send_full(&self) {
        if let Some(sink) = self.frame_sink.as_ref() {
            sink(self.fb.full_packet());
        }
    }

    /// 把缓冲里的脏瓦片合帧推给前端；返回本次是否真的发出了帧。
    fn flush_frames(&mut self) -> bool {
        if !self.fb.has_dirty() || !self.fb.due(FRAME_INTERVAL) {
            return false;
        }
        let packets = self.fb.take_dirty_packets();
        if let Some(sink) = self.frame_sink.as_ref() {
            for packet in packets {
                sink(packet);
            }
        }
        true
    }

    /// 处理一个 `VncEvent`；返回 `true` 表示需要向服务端发 `FullRefresh`。
    fn handle_event(&mut self, event: VncEvent) -> Result<bool, String> {
        match event {
            VncEvent::SetResolution(screen) => {
                let (w, h) = (screen.width, screen.height);
                if w == 0 || h == 0 {
                    return Err("VNC 服务端返回了无效的桌面尺寸".to_string());
                }
                if self.fb.resize(w, h) {
                    self.emit_state(
                        "resized",
                        json!({
                            "width": w,
                            "height": h,
                            "desktopName": self.desktop_name.clone(),
                            "tunneled": self.tunneled,
                            "authMode": self.auth_mode.clone(),
                        }),
                    );
                    self.send_full();
                    return Ok(true);
                }
                Ok(false)
            }
            VncEvent::RawImage(rect, pixels) => {
                // 只落缓冲 + 记脏瓦片；合帧推送统一在事件批处理结束后由
                // `flush_frames` 做，同一 tick 内的多个 ZRLE tile 才能并成一块。
                self.fb.blit_rgba(rect, &pixels);
                Ok(false)
            }
            VncEvent::Copy(dst, src) => {
                // NBFR 没有 CopyRect op：在离屏缓冲就地重放并把目标区记为脏区。
                self.fb.copy_rect(dst, src);
                Ok(false)
            }
            VncEvent::Text(text) => {
                if self.settings.clipboard {
                    self.emit(
                        "vnc:clipboard",
                        json!({ "sessionId": self.session_id.clone(), "text": text }),
                    );
                }
                Ok(false)
            }
            VncEvent::Error(message) => Err(format!("VNC 服务端错误: {message}")),
            _ => Ok(false),
        }
    }
}

/// VNC 会话服务：连接串通 SSH 隧道 / 直连、注册会话、帧泵循环与输入分发。
pub struct VncService {
    store: Arc<Store>,
    ssh: Arc<SshService>,
    sessions: AsyncMutex<HashMap<String, VncSession>>,
    active: AtomicUsize,
    /// 同主机 SSH 隧道（`vncSshTunnel=true` 且无跳板机）连接的 SSH 端口。
    /// 生产恒为 22；单测注入 mock sshd 端口验证真实加密转发链路。
    ssh_tunnel_port: AtomicU16,
}

impl VncService {
    pub fn new(store: Arc<Store>, ssh: Arc<SshService>) -> Arc<Self> {
        Arc::new(Self {
            store,
            ssh,
            sessions: AsyncMutex::new(HashMap::new()),
            active: AtomicUsize::new(0),
            ssh_tunnel_port: AtomicU16::new(SshService::SAME_HOST_SSH_PORT),
        })
    }

    /// 单测注入同主机 SSH 隧道端口（生产路径不调用，保持 22）。
    #[cfg(test)]
    pub(crate) fn set_ssh_tunnel_port(&self, port: u16) {
        self.ssh_tunnel_port.store(port, Ordering::Relaxed);
    }

    /// 单测钩子：不跑真实 RFB 握手，直接在会话表登记一条「已连接」会话。
    /// 供升级守卫 / 退出清理这类跨模块回归验证 active_sessions 与 disconnect_all。
    #[cfg(test)]
    pub(crate) async fn install_test_session(
        &self,
        session_id: &str,
    ) -> mpsc::UnboundedReceiver<VncCommand> {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut sessions = self.sessions.lock().await;
        let epoch = NEXT_EPOCH.fetch_add(1, Ordering::Relaxed);
        let replaced = sessions.insert(
            session_id.to_string(),
            VncSession {
                tx,
                view_only: false,
                epoch,
            },
        );
        if replaced.is_none() {
            self.active.fetch_add(1, Ordering::Relaxed);
        }
        rx
    }

    pub async fn session_ids(&self) -> Vec<String> {
        self.sessions.lock().await.keys().cloned().collect()
    }

    pub fn active_sessions(&self) -> usize {
        self.active.load(Ordering::Relaxed)
    }

    /// 生产入口：从 `Store` 取主机、按配置建流并启动会话，事件经 Tauri 发出。
    pub async fn connect<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_id: &str,
        session_id: Option<String>,
        compress_frames: bool,
        frame_sink: Option<FrameSink>,
    ) -> Result<Value, String> {
        let emit: VncEmitter = Arc::new(move |name, payload| {
            crate::events::emit_evt(&app, name, payload);
        });
        self.connect_with_emitter(host_id, session_id, compress_frames, frame_sink, emit)
            .await
    }

    /// 测试与生产共用的连接主流程：校验凭据 → 建流 → 握手 → 注册会话 → 起帧泵。
    pub async fn connect_with_emitter(
        self: &Arc<Self>,
        host_id: &str,
        session_id: Option<String>,
        compress_frames: bool,
        frame_sink: Option<FrameSink>,
        emit: VncEmitter,
    ) -> Result<Value, String> {
        let session_id = session_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("vnc-{}", uuid::Uuid::new_v4()));
        emit(
            "vnc:state",
            json!({ "sessionId": session_id, "state": "connecting" }),
        );

        let result = async {
            let host = self.store.host_full(host_id)?;
            let settings = VncSettings::from_host(&host);
            let host_addr = host["host"].as_str().unwrap_or("").trim().to_string();
            if host_addr.is_empty() {
                return Err("未配置目标主机地址".to_string());
            }
            let port = host["port"]
                .as_i64()
                .filter(|p| (1..=65535).contains(p))
                .map(|p| p as u16)
                .unwrap_or(5900);
            let has_jumps = host["jumpIds"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .any(|x| x.as_str().is_some_and(|s| !s.trim().is_empty()))
                })
                .unwrap_or(false);
            // 隧道策略：
            // - 配置了 jumpIds：经跳板机 SSH direct_tcpip 加密转发（open_target_stream）；
            // - 仅勾选 vncSshTunnel：经目标主机自身 SSH 22 端口 direct_tcpip 到本机 VNC 端口，
            //   SSH 不可达/认证失败直接报错，绝不降级明文；
            // - 否则直连 5900。
            // tunneled 一律按真实建立的 SSH 句柄判断，绝不按配置项谎报。
            let ssh_tunnel_port = self.ssh_tunnel_port.load(Ordering::Relaxed);
            let (stream, setup_handles) = if has_jumps {
                tokio::time::timeout(HANDSHAKE_TIMEOUT, self.ssh.open_target_stream(&host, 5900))
                    .await
                    .map_err(|_| format!("{host_addr}:{port} 连接超时"))??
            } else if settings.ssh_tunnel {
                tokio::time::timeout(
                    HANDSHAKE_TIMEOUT,
                    self.ssh
                        .open_same_host_tunnel_on(&host, port, ssh_tunnel_port),
                )
                .await
                .map_err(|_| format!("同主机 SSH 隧道 {host_addr}:{ssh_tunnel_port} 连接超时"))?
                .map_err(|e| format!("{host_addr} 无法建立同主机 SSH 隧道: {e}"))?
            } else {
                let addr = format!("{host_addr}:{port}");
                let sock = tokio::time::timeout(HANDSHAKE_TIMEOUT, TcpStream::connect(&addr))
                    .await
                    .map_err(|_| format!("{addr} 连接超时"))?
                    .map_err(|e| format!("{addr} 连接失败: {e}"))?;
                let _ = sock.set_nodelay(true);
                (Box::new(sock) as BoxStream, SetupHandles::default())
            };
            let tunneled = !setup_handles.0.is_empty();
            self.start_session(
                host,
                session_id.clone(),
                stream,
                setup_handles,
                settings,
                compress_frames,
                frame_sink,
                emit.clone(),
                tunneled,
            )
            .await
        }
        .await;

        if let Err(message) = &result {
            emit(
                "vnc:state",
                json!({
                    "sessionId": session_id,
                    "state": "error",
                    "message": message,
                }),
            );
        }
        result
    }

    /// 在已建立的流上完成 VNC 握手并把会话登记进表、起帧泵任务。
    /// 测试直接传入 duplex 流，绕开真实 TCP/SSH 建连。
    #[allow(clippy::too_many_arguments)]
    pub async fn start_session(
        self: &Arc<Self>,
        host: Value,
        session_id: String,
        stream: BoxStream,
        setup_handles: SetupHandles,
        settings: VncSettings,
        compress_frames: bool,
        frame_sink: Option<FrameSink>,
        emit: VncEmitter,
        tunneled: bool,
    ) -> Result<Value, String> {
        let username = host["username"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("macos")
            .to_string();
        let password = host["password"].as_str().unwrap_or("").to_string();
        if password.is_empty() {
            return Err("VNC 密码未配置，请先在主机配置中填写密码".to_string());
        }
        let auth_mode = settings.auth_mode.clone();
        let auth = if auth_mode == "vnc-password" {
            VncAuth::Password {
                password: password.clone(),
            }
        } else {
            validate_ard_credentials(&username, &password)?;
            VncAuth::Ard {
                username: username.clone(),
                password: password.clone(),
            }
        };

        let client = tokio::time::timeout(HANDSHAKE_TIMEOUT, start_client(stream, &auth))
            .await
            .map_err(|_| "VNC 握手超时".to_string())?
            .map_err(map_vnc_error)?;

        // 握手后服务端的第一条事件固定是 SetResolution；沿途其它事件留到帧泵里处理。
        let mut pending_events: Vec<VncEvent> = Vec::new();
        let resolution = {
            let wait = async {
                loop {
                    match client.poll_event().await {
                        Ok(Some(VncEvent::SetResolution(screen))) => {
                            break Ok((screen.width, screen.height));
                        }
                        Ok(Some(event)) => pending_events.push(event),
                        Ok(None) => tokio::time::sleep(Duration::from_millis(2)).await,
                        Err(e) => break Err(map_vnc_error(e)),
                    }
                }
            };
            tokio::time::timeout(INIT_TIMEOUT, wait)
                .await
                .map_err(|_| "等待 VNC 桌面尺寸超时".to_string())?
        };
        let (width, height) = resolution?;
        if width == 0 || height == 0 {
            return Err("VNC 服务端返回了无效的桌面尺寸".to_string());
        }
        let desktop_name = client.server_name().to_string();

        let mut fb = FrameBuffer::new(width, height);
        // 前端声明支持 deflate 才压缩（v4）；否则固定发未压缩 v3 裸 RGB24。
        fb.set_compression(compress_frames);
        let mut ctx = SessionCtx {
            session_id: session_id.clone(),
            settings: settings.clone(),
            tunneled,
            auth_mode: auth_mode.clone(),
            desktop_name: desktop_name.clone(),
            fb,
            emit: emit.clone(),
            frame_sink,
        };

        let epoch = NEXT_EPOCH.fetch_add(1, Ordering::Relaxed);
        let (tx, mut rx) = mpsc::unbounded_channel();
        {
            let mut sessions = self.sessions.lock().await;
            if let Some(old) = sessions.insert(
                session_id.clone(),
                VncSession {
                    tx,
                    view_only: settings.view_only,
                    epoch,
                },
            ) {
                let _ = old.tx.send(VncCommand::Disconnect);
            } else {
                self.active.fetch_add(1, Ordering::Relaxed);
            }
        }

        ctx.emit_state(
            "connected",
            json!({
                "width": width,
                "height": height,
                "desktopName": desktop_name.clone(),
                "tunneled": tunneled,
                "authMode": auth_mode.clone(),
            }),
        );
        ctx.send_full();

        let service = self.clone();
        let task_session_id = session_id.clone();
        tokio::spawn(async move {
            let _setup_handles = setup_handles;
            let outcome = run_session(&client, &mut ctx, &mut pending_events, &mut rx).await;
            let _ = client.close().await;

            let mut sessions = service.sessions.lock().await;
            let current = sessions
                .get(&task_session_id)
                .is_some_and(|s| s.epoch == epoch);
            if current {
                sessions.remove(&task_session_id);
                service.active.fetch_sub(1, Ordering::Relaxed);
            }
            drop(sessions);
            if !current {
                return; // 同 sessionId 已被新会话接管，不再覆盖前端状态
            }
            match outcome {
                Ok(reason) => ctx.emit_state("disconnected", json!({ "reason": reason })),
                Err(message) => {
                    ctx.emit_state("error", json!({ "message": message, "reason": message }));
                    ctx.emit_state("disconnected", json!({ "reason": message }));
                }
            }
        });

        Ok(json!({
            "sessionId": session_id,
            "width": width,
            "height": height,
            "desktopName": desktop_name,
            "authMode": auth_mode,
            "tunneled": tunneled,
        }))
    }

    /// 分发前端输入；只读模式下丢弃 pointer/key，剪贴板开关关闭时丢弃 clipboard。
    pub async fn send_input(&self, session_id: &str, input: VncInputPayload) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let Some(session) = sessions.get(session_id) else {
            return Err(format!("VNC 会话不存在: {session_id}"));
        };
        if session.view_only && input.is_pointer_or_key() {
            return Ok(());
        }
        session
            .tx
            .send(VncCommand::Input(input))
            .map_err(|_| format!("VNC 会话已断开: {session_id}"))
    }

    pub async fn disconnect(&self, session_id: &str) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let Some(session) = sessions.get(session_id) else {
            return Err(format!("VNC 会话不存在: {session_id}"));
        };
        // 会话从表里移除与 disconnected 事件由帧泵任务统一收尾，
        // 这样同 sessionId 重连接管（epoch 变化）时不会误报旧会话断开。
        let _ = session.tx.send(VncCommand::Disconnect);
        Ok(())
    }

    pub async fn disconnect_all(&self) {
        let sessions = self.sessions.lock().await;
        for session in sessions.values() {
            let _ = session.tx.send(VncCommand::Disconnect);
        }
    }
}

/// 会话主循环：轮询 VncEvent、合帧推送、节流请求增量、处理命令通道。
async fn run_session(
    client: &VncClient,
    ctx: &mut SessionCtx,
    pending_events: &mut Vec<VncEvent>,
    cmd_rx: &mut mpsc::UnboundedReceiver<VncCommand>,
) -> Result<String, String> {
    let mut need_full = false;
    for event in pending_events.drain(..) {
        if ctx.handle_event(event)? {
            need_full = true;
        }
    }
    if need_full {
        client
            .input(X11Event::FullRefresh)
            .await
            .map_err(map_vnc_error)?;
    }
    let mut last_refresh = Instant::now();
    let mut backoff = IdleBackoff::new();

    loop {
        let mut had_event = false;
        loop {
            match client.poll_event().await {
                Ok(Some(event)) => {
                    had_event = true;
                    if ctx.handle_event(event)? {
                        client
                            .input(X11Event::FullRefresh)
                            .await
                            .map_err(map_vnc_error)?;
                        last_refresh = Instant::now();
                    }
                }
                Ok(None) => break,
                Err(e) => return Err(map_vnc_error(e)),
            }
        }
        let flushed = ctx.flush_frames();
        if last_refresh.elapsed() >= REFRESH_INTERVAL {
            client
                .input(X11Event::Refresh)
                .await
                .map_err(map_vnc_error)?;
            last_refresh = Instant::now();
        }

        if had_event || flushed {
            // 有帧或有事件：保持 2ms 高响应节奏，并重置退避档位。
            backoff.reset();
            match cmd_rx.try_recv() {
                Ok(VncCommand::Disconnect) => return Ok("已手动断开".to_string()),
                Ok(VncCommand::Input(payload)) => apply_input(client, ctx, payload).await?,
                Err(mpsc::error::TryRecvError::Empty) => {}
                Err(mpsc::error::TryRecvError::Disconnected) => return Ok("会话已关闭".to_string()),
            }
            tokio::task::yield_now().await;
        } else {
            // 空闲：按连续无帧次数渐进退避，输入/断连事件仍即时唤醒。
            let delay = backoff.next_delay();
            tokio::select! {
                cmd = cmd_rx.recv() => {
                    backoff.reset();
                    match cmd {
                        Some(VncCommand::Disconnect) => return Ok("已手动断开".to_string()),
                        Some(VncCommand::Input(payload)) => apply_input(client, ctx, payload).await?,
                        None => return Ok("会话已关闭".to_string()),
                    }
                }
                _ = tokio::time::sleep(delay) => {}
            }
        }
    }
}

/// 输入载荷 → vnc-rs X11 事件；只读/剪贴板关闭时静默丢弃。
async fn apply_input(
    client: &VncClient,
    ctx: &SessionCtx,
    payload: VncInputPayload,
) -> Result<(), String> {
    if ctx.settings.view_only && payload.is_pointer_or_key() {
        return Ok(());
    }
    if !ctx.settings.clipboard && matches!(payload, VncInputPayload::Clipboard { .. }) {
        return Ok(());
    }
    let event = match payload {
        VncInputPayload::Pointer { x, y, button_mask } => {
            X11Event::PointerEvent(ClientMouseEvent {
                position_x: x,
                position_y: y,
                bottons: button_mask,
            })
        }
        VncInputPayload::Key { keysym, down } => X11Event::KeyEvent(ClientKeyEvent {
            keycode: keysym,
            down,
        }),
        VncInputPayload::Clipboard { text } => X11Event::CopyText(text),
    };
    client.input(event).await.map_err(map_vnc_error)?;
    Ok(())
}
