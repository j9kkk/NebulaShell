//! RDP 帧输出：像素裁剪、脏矩形合并、限速/自适应节流与光标状态推送。

use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD_NO_PAD as B64_NOPAD;
use base64::Engine as _;
use ironrdp_graphics::pointer::DecodedPointer;
use ironrdp_pdu::geometry::{InclusiveRectangle, Rectangle as _};
use ironrdp_session::image::DecodedImage;
use serde_json::json;

use super::StateEmitter;
use crate::remote_frame::{
    encode_frame_packet_rgb24_mode, force_opaque_rgba, FrameSink, FRAME_KIND_DIRTY, FRAME_KIND_FULL,
};

/// 从原始 RGBA 缓冲裁剪 `rect`（越界自动收敛，空矩形返回 `None`）。
pub fn crop_rgba(
    data: &[u8],
    stride: usize,
    bytes_per_pixel: usize,
    image_width: u16,
    image_height: u16,
    rect: &InclusiveRectangle,
) -> Option<(u16, u16, u16, u16, Vec<u8>)> {
    if image_width == 0 || image_height == 0 || bytes_per_pixel == 0 {
        return None;
    }
    if rect.left > rect.right || rect.top > rect.bottom {
        return None;
    }
    if rect.left >= image_width || rect.top >= image_height {
        return None;
    }
    let clamped = InclusiveRectangle {
        left: rect.left,
        top: rect.top,
        right: rect.right.min(image_width - 1),
        bottom: rect.bottom.min(image_height - 1),
    };
    let width = clamped.width();
    let height = clamped.height();
    if width == 0 || height == 0 {
        return None;
    }
    let row_bytes = usize::from(width) * bytes_per_pixel;
    let mut out = Vec::with_capacity(row_bytes * usize::from(height));
    for row in clamped.top..=clamped.bottom {
        let start = usize::from(row) * stride + usize::from(clamped.left) * bytes_per_pixel;
        let end = start + row_bytes;
        if end > data.len() {
            return None;
        }
        out.extend_from_slice(&data[start..end]);
    }
    Some((clamped.left, clamped.top, width, height, out))
}

/// 从 `DecodedImage` 裁剪脏矩形（帧泵热路径）。
pub fn extract_dirty_rect_rgba(
    image: &DecodedImage,
    rect: &InclusiveRectangle,
) -> Option<(u16, u16, u16, u16, Vec<u8>)> {
    let (x, y, width, height, mut pixels) = crop_rgba(
        image.data(),
        image.stride(),
        image.bytes_per_pixel(),
        image.width(),
        image.height(),
        rect,
    )?;
    force_opaque_rgba(&mut pixels);
    Some((x, y, width, height, pixels))
}

/// 从原始 RGBA 缓冲直接裁剪 `rect` 为 RGB24（跳过 alpha 通道，避免热路径双倍分配与无用遍历）。
pub fn crop_rgb24(
    data: &[u8],
    stride: usize,
    bytes_per_pixel: usize,
    image_width: u16,
    image_height: u16,
    rect: &InclusiveRectangle,
) -> Option<(u16, u16, u16, u16, Vec<u8>)> {
    if image_width == 0 || image_height == 0 || bytes_per_pixel < 3 {
        return None;
    }
    if rect.left > rect.right || rect.top > rect.bottom {
        return None;
    }
    if rect.left >= image_width || rect.top >= image_height {
        return None;
    }
    let clamped = InclusiveRectangle {
        left: rect.left,
        top: rect.top,
        right: rect.right.min(image_width - 1),
        bottom: rect.bottom.min(image_height - 1),
    };
    let width = clamped.width();
    let height = clamped.height();
    if width == 0 || height == 0 {
        return None;
    }
    let row_bytes = usize::from(width) * bytes_per_pixel;
    let mut out = Vec::with_capacity(usize::from(width) * usize::from(height) * 3);
    for row in clamped.top..=clamped.bottom {
        let start = usize::from(row) * stride + usize::from(clamped.left) * bytes_per_pixel;
        let end = start + row_bytes;
        if end > data.len() {
            return None;
        }
        for px in data[start..end].chunks_exact(bytes_per_pixel) {
            out.extend_from_slice(&px[..3]);
        }
    }
    Some((clamped.left, clamped.top, width, height, out))
}

/// 裁一块脏矩形并转成 RGB24（帧泵热路径）。
pub fn extract_dirty_rect_rgb24(
    image: &DecodedImage,
    rect: &InclusiveRectangle,
) -> Option<(u16, u16, u16, u16, Vec<u8>)> {
    crop_rgb24(
        image.data(),
        image.stride(),
        image.bytes_per_pixel(),
        image.width(),
        image.height(),
        rect,
    )
}

/// 整桌面一帧（前端据此建立/重建离屏缓冲区）。
/// `compress == false` 时固定输出未压缩 RGB24 —— 前端没有 DecompressionStream
/// 时收到压缩帧会解不开直接黑屏。
pub fn encode_full_frame(image: &DecodedImage, compress: bool) -> Option<Vec<u8>> {
    let (_, _, _, _, rgb) = crop_rgb24(
        image.data(),
        image.stride(),
        image.bytes_per_pixel(),
        image.width(),
        image.height(),
        &InclusiveRectangle {
            left: 0,
            top: 0,
            right: image.width().saturating_sub(1),
            bottom: image.height().saturating_sub(1),
        },
    )?;
    Some(encode_frame_packet_rgb24_mode(
        FRAME_KIND_FULL,
        0,
        0,
        image.width(),
        image.height(),
        image.width(),
        image.height(),
        &rgb,
        compress,
    ))
}

/// 合并多个脏矩形为一个包围盒（一帧一次 IPC，避免小矩形风暴）。
pub fn union_rect(rects: &[InclusiveRectangle]) -> Option<InclusiveRectangle> {
    let mut iter = rects.iter();
    let mut acc = iter.next()?.clone();
    for rect in iter {
        acc.left = acc.left.min(rect.left);
        acc.top = acc.top.min(rect.top);
        acc.right = acc.right.max(rect.right);
        acc.bottom = acc.bottom.max(rect.bottom);
    }
    Some(acc)
}

/// 前端帧推送的节流器。
///
/// 服务端在做动画、拖窗口、光标闪烁时会以几十甚至上百 Hz 推小脏矩形，每个矩形都
/// 立刻过一趟 IPC（跨进程 + webview fetch）会把主线程打满，鼠标事件排在后面，
/// 表现就是「画面能动但操作延迟极高」。这里把发送频率压到 [`FRAME_INTERVAL`]，
/// 期间所有脏矩形并成一个包围盒，宁可掉帧也不让队列越攒越长。
pub(crate) struct FrameOut {
    sink: Option<FrameSink>,
    /// 待发脏矩形：小更新各自成块，不再一律合包围盒
    pending: Vec<InclusiveRectangle>,
    last_flush: Instant,
    /// 前端声明支持 deflate 时才压缩（`DecompressionStream` 不可用的引擎走原样）
    compress: bool,
    /// 两帧之间的最小间隔（来自主机的「画面帧率」设置，0 fps = 不节流）
    interval: Duration,
    /// 带宽上限（字节/秒），0 = 不限
    max_bytes_per_sec: u64,
    pub(crate) window_start: Instant,
    window_bytes: u64,
    /// 自适应档：按「有没有帧被留在队列里」调发送间隔
    auto: bool,
    pub(crate) last_tune: Instant,
    pub(crate) window_frames: u64,
    pub(crate) window_deferred: u64,
}

/// 光标该由谁画。
///
/// `pointer_software_rendering = true` 时服务端把光标**画进画面**，此时本地光标必须隐藏，
/// 否则就是双鼠标；但服务端发 PointerDefault / PointerHidden 时又明确要求「用你自己的系统指针」，
/// 那时再隐藏就没光标了 —— 所以必须跟着这三种状态走，不能一刀切。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PointerMode {
    /// 服务端已把指针画进画面：隐藏本地光标
    #[default]
    Remote,
    /// 服务端让你用自己的箭头
    Default,
    /// 服务端要求隐藏指针
    Hidden,
}

impl PointerMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Remote => "remote",
            Self::Default => "local",
            Self::Hidden => "hidden",
        }
    }
}

/// 光标形状 + 归属状态，变化时才推给前端。
#[derive(Default)]
pub(crate) struct PointerState {
    pub(crate) mode: PointerMode,
    last_mode: Option<PointerMode>,
    /// 持有上一次发送的 `Arc<DecodedPointer>` 并用 `Arc::ptr_eq` 判等，避免裸指针地址复用（ABA）吞掉新光标。
    last_shape: Option<Arc<DecodedPointer>>,
    pub(super) shape: Option<Arc<DecodedPointer>>,
    painter: bool,
}

impl PointerState {
    /// 有变化就发一条 `rdp:state {state:"pointer"}`。
    pub(crate) fn emit_if_changed(
        &mut self,
        emit: &StateEmitter,
        session_id: &str,
        shape: Option<&Arc<DecodedPointer>>,
    ) {
        let shape = shape.or(self.shape.as_ref());
        let same_shape = match (self.last_shape.as_ref(), shape) {
            (None, None) => true,
            (Some(a), Some(b)) => Arc::ptr_eq(a, b),
            _ => false,
        };
        if self.painter && self.last_mode == Some(self.mode) && same_shape {
            return;
        }
        self.painter = true;
        self.last_mode = Some(self.mode);
        self.last_shape = shape.cloned();
        let mut payload = json!({
            "sessionId": session_id,
            "state": "pointer",
            "mode": self.mode.as_str(),
        });
        if let Some(pointer) = shape {
            // 形状很小(通常 32×32)，base64 直传；形状只在真正变化时发，不是每帧
            payload["cursor"] = json!({
                "width": pointer.width,
                "height": pointer.height,
                "hotspotX": pointer.hotspot_x,
                "hotspotY": pointer.hotspot_y,
                "data": B64_NOPAD.encode(&pointer.bitmap_data),
            });
        }
        emit(payload);
    }
}

/// 剪贴板结账节拍：轮询线程 1.2s 一次，这里 250ms 结一次账，手感上够「复制即生效」。
pub(crate) const CLIPBOARD_TICK: Duration = Duration::from_millis(250);

/// 构造固定周期定时器：missed tick 采用 Delay，不补发积压的 tick。
pub(crate) fn poll_interval(period: Duration) -> tokio::time::Interval {
    let mut interval = tokio::time::interval(period);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    interval
}

/// 把主机设置的帧率换算成发送间隔；0 = 不节流（每批脏矩形立刻发）。
pub fn frame_interval_for(fps: u64) -> Duration {
    match fps {
        0 => Duration::ZERO,
        f => Duration::from_millis((1000 / f.clamp(1, 240)).max(1)),
    }
}

/// 待发脏矩形的上限：再多就说明画面整片在变，合包围盒反而更省。
const MAX_PENDING_RECTS: usize = 6;

fn rects_touch(a: &InclusiveRectangle, b: &InclusiveRectangle) -> bool {
    // 留 2px 容差：相邻一两像素的两块并起来只多传一条边，比多发一个包头划算
    a.left <= b.right.saturating_add(2)
        && b.left <= a.right.saturating_add(2)
        && a.top <= b.bottom.saturating_add(2)
        && b.top <= a.bottom.saturating_add(2)
}

fn union_pair(a: &InclusiveRectangle, b: &InclusiveRectangle) -> InclusiveRectangle {
    InclusiveRectangle {
        left: a.left.min(b.left),
        top: a.top.min(b.top),
        right: a.right.max(b.right),
        bottom: a.bottom.max(b.bottom),
    }
}

fn rect_area(r: &InclusiveRectangle) -> u64 {
    let w = u64::from(r.right.saturating_sub(r.left)) + 1;
    let h = u64::from(r.bottom.saturating_sub(r.top)) + 1;
    w * h
}

/// 找出「并起来最不浪费面积」的一对（块数超上限时用）。
fn cheapest_merge_pair(rects: &[InclusiveRectangle]) -> (usize, usize) {
    let mut best = (0, 1);
    let mut best_waste = u64::MAX;
    for i in 0..rects.len() {
        for j in (i + 1)..rects.len() {
            let waste = rect_area(&union_pair(&rects[i], &rects[j]))
                .saturating_sub(rect_area(&rects[i]))
                .saturating_sub(rect_area(&rects[j]));
            if waste < best_waste {
                best_waste = waste;
                best = (i, j);
            }
        }
    }
    best
}

impl FrameOut {
    pub(crate) fn new(sink: Option<FrameSink>, compress: bool, interval: Duration) -> Self {
        Self {
            sink,
            pending: Vec::new(),
            last_flush: Instant::now(),
            compress,
            interval,
            max_bytes_per_sec: 0,
            window_start: Instant::now(),
            window_bytes: 0,
            auto: false,
            last_tune: Instant::now(),
            window_frames: 0,
            window_deferred: 0,
        }
    }

    /// 自适应档的起点/上下限:60fps 起步,拥堵退到 15fps,通畅最多追到 125fps
    pub(crate) const AUTO_START: Duration = Duration::from_millis(16);
    pub(crate) const AUTO_MIN: Duration = Duration::from_millis(8);
    pub(crate) const AUTO_MAX: Duration = Duration::from_millis(66);

    /// 打开自适应:帧率档位选「自适应」时用。
    pub(crate) fn with_auto(mut self, auto: bool) -> Self {
        self.auto = auto;
        if auto && self.interval.is_zero() {
            self.interval = Self::AUTO_START;
        }
        self
    }

    /// 每秒调一次发送间隔。
    ///
    /// 判据只有一条:**有没有帧因为额度/节流被留在队列里**。
    /// 有 → 说明发不完,放慢;没有 → 说明还有余量,加快。
    /// 不用去猜链路带宽,也不用统计 RTT —— 队列长度本身就是最直接的拥塞信号。
    pub(crate) fn auto_tune(&mut self) {
        if !self.auto || self.last_tune.elapsed() < Duration::from_secs(1) {
            return;
        }
        let deferred = std::mem::take(&mut self.window_deferred);
        let frames = std::mem::take(&mut self.window_frames);
        self.last_tune = Instant::now();
        if frames == 0 && deferred == 0 {
            return;
        }
        self.interval = if deferred > 0 {
            // 放慢 25%,最多到 AUTO_MAX
            (self.interval.mul_f64(1.25)).min(Self::AUTO_MAX)
        } else {
            // 加快 15%,最快到 AUTO_MIN
            (self.interval.mul_f64(0.85)).max(Self::AUTO_MIN)
        };
    }

    /// 当前实际发送间隔(自适应档下会变)。
    pub(crate) fn current_interval(&self) -> Duration {
        self.interval
    }

    /// 主机的「带宽上限」:滑动 1 秒窗口,额度用完就把这块脏矩形留到下一秒,
    /// 宁可掉帧也不超量 —— 这是「最低网络占用」的硬闸,不是建议值。
    pub(crate) fn with_bandwidth_limit(mut self, bytes_per_sec: u64) -> Self {
        self.max_bytes_per_sec = bytes_per_sec;
        self
    }

    /// 本次是否还能发 `len` 字节(超额就返回 false,调用方保留 pending)。
    pub(crate) fn take_budget(&mut self, len: usize) -> bool {
        if self.max_bytes_per_sec == 0 {
            return true;
        }
        if self.window_start.elapsed() >= Duration::from_secs(1) {
            self.window_start = Instant::now();
            self.window_bytes = 0;
        }
        if self.window_bytes + len as u64 > self.max_bytes_per_sec {
            return false;
        }
        self.window_bytes += len as u64;
        true
    }

    /// 定时补发用的等待时长（0 间隔时给个下限，避免 sleep(0) 空转）
    pub(crate) fn interval(&self) -> Duration {
        if self.interval.is_zero() {
            Duration::from_millis(5)
        } else {
            self.interval
        }
    }

    /// 累加脏矩形。
    ///
    /// 以前是无条件合包围盒：光标闪一下(10×20)和角落一个角标(10×20)分开在两个
    /// 对角的角上，合出来就是整屏，白白多传几十倍像素。现在只把相交/相邻的并起来，
    /// 互不相干的各占一块；块数超过 `MAX_PENDING_RECTS` 才挑「合并代价最小」的一对并掉。
    pub(crate) fn merge(&mut self, rect: &InclusiveRectangle) {
        let mut incoming = rect.clone();
        let mut i = 0;
        while i < self.pending.len() {
            if rects_touch(&self.pending[i], &incoming) {
                let cur = self.pending.swap_remove(i);
                incoming = union_pair(&cur, &incoming);
                i = 0; // 并完可能又贴上了别的块，重扫
                continue;
            }
            i += 1;
        }
        self.pending.push(incoming);
        while self.pending.len() > MAX_PENDING_RECTS {
            let (a, b) = cheapest_merge_pair(&self.pending);
            let merged = union_pair(&self.pending[a], &self.pending[b]);
            let (hi, lo) = (a.max(b), a.min(b));
            self.pending.swap_remove(hi);
            self.pending.swap_remove(lo);
            self.pending.push(merged);
        }
    }

    /// 待发块数（单测用）。
    pub(crate) fn pending_count(&self) -> usize {
        self.pending.len()
    }

    /// 推到上限就发；`force` 用于会话结束前把最后一块补上。
    pub(crate) fn flush(&mut self, image: &DecodedImage, force: bool) {
        if self.pending.is_empty() || self.sink.is_none() {
            return;
        }
        if !force && self.last_flush.elapsed() < self.interval {
            return;
        }
        self.auto_tune();
        let rects = std::mem::take(&mut self.pending);
        for (idx, rect) in rects.iter().enumerate() {
            if let Some((x, y, w, h, pixels)) = extract_dirty_rect_rgb24(image, rect) {
                let packet = encode_frame_packet_rgb24_mode(
                    FRAME_KIND_DIRTY,
                    x,
                    y,
                    w,
                    h,
                    image.width(),
                    image.height(),
                    &pixels,
                    self.compress,
                );
                if !self.take_budget(packet.len()) {
                    // 本秒额度用完:这块和后面的一起留到下一轮,别丢了
                    self.window_deferred += (rects.len() - idx) as u64;
                    self.pending.extend(rects[idx..].iter().cloned());
                    return;
                }
                self.window_frames += 1;
                if let Some(sink) = self.sink.as_ref() {
                    sink(packet);
                }
                self.last_flush = Instant::now();
            }
        }
    }

    /// 整桌面一帧：会话建立、分辨率重激活后用。
    pub(super) fn send_full(&self, image: &DecodedImage) {
        let Some(sink) = self.sink.as_ref() else {
            return;
        };
        if let Some(bytes) = encode_full_frame(image, self.compress) {
            sink(bytes);
        }
    }

    /// 清空尚未发出的脏矩形（全帧重同步前调用，避免整帧后又发陈旧脏块）。
    pub(crate) fn clear_pending(&mut self) {
        self.pending.clear();
    }

    pub(crate) fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }
}
