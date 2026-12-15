//! 远程画面帧二进制协议（NBFR）与推帧回调，RDP / VNC 共用。
//!
//! 帧包格式：`magic(4) version(2) kind(2) x(2) y(2) w(2) h(2) dw(2) dh(2) reserved(4)`
//! 固定 24 字节小端头，像素为 RGB24（v3）或 zlib(deflate) 后的 RGB24（v4）。
//! RDP（IronRDP）与 VNC（vnc-rs）只负责把各自的像素源整理成 RGB24，
//! 编码与压缩分支完全共用本文件，保证两条链路的帧格式零差异。

/// 前端推帧回调：参数为 [`encode_frame_packet`] 产出的二进制包。
pub type FrameSink = std::sync::Arc<dyn Fn(Vec<u8>) + Send + Sync>;

/// 帧包魔数 `NBFR`。
pub const FRAME_MAGIC: u32 = 0x5246_424E;
/// 帧包固定头长度。
pub const FRAME_HEADER_LEN: usize = 24;
/// 帧类型：脏矩形。
pub const FRAME_KIND_DIRTY: u16 = 0;
/// 帧类型：整帧（尺寸变化后的首帧）。
pub const FRAME_KIND_FULL: u16 = 1;

/// 一个画面帧包。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FramePacket {
    pub version: u16,
    pub kind: u16,
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
    pub desktop_width: u16,
    pub desktop_height: u16,
    pub pixels: Vec<u8>,
}

/// 编码帧包：`magic(4) version(2) kind(2) x(2) y(2) w(2) h(2) dw(2) dh(2) reserved(4)` + RGBA 像素。
#[allow(clippy::too_many_arguments)]
pub fn encode_frame_packet(
    kind: u16,
    x: u16,
    y: u16,
    width: u16,
    height: u16,
    desktop_width: u16,
    desktop_height: u16,
    pixels: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(FRAME_HEADER_LEN + pixels.len());
    out.extend_from_slice(&FRAME_MAGIC.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&x.to_le_bytes());
    out.extend_from_slice(&y.to_le_bytes());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&desktop_width.to_le_bytes());
    out.extend_from_slice(&desktop_height.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(pixels);
    out
}

/// 帧包版本：1 = 像素原样（RGBA），2 = 像素用 zlib(deflate) 压缩过。
///
/// 远端桌面每帧是未压缩 RGBA，1600×1000 一帧就 6.4MB，30fps 意味着每秒近 200MB
/// 要跨进程拷到 webview —— 这是「能操作但卡顿」的主因。压缩后典型降到几百 KB。
pub const FRAME_VERSION_RAW: u16 = 1;
pub const FRAME_VERSION_DEFLATE: u16 = 2;
/// 3 = 像素压成 RGB24（丢掉恒为 0xFF 的 alpha 字节），4 = RGB24 + deflate。
///
/// 每帧 25% 的体积是 alpha，而它在传输前已经被强制成 0xFF —— 换句话说那 1/4 的
/// 流量全是常量。去掉后：裸帧小 25%，zlib 也少扫 1/4 的字节。
pub const FRAME_VERSION_RGB24: u16 = 3;
pub const FRAME_VERSION_RGB24_DEFLATE: u16 = 4;

/// 小于这个体积不值得压缩（zlib 头 + JS 解压开销）。
const FRAME_COMPRESS_MIN: usize = 4096;

/// 编码 RGB24 帧：能压缩就压成 v4，否则裸 v3。
#[allow(clippy::too_many_arguments)]
pub fn encode_frame_packet_rgb24(
    kind: u16,
    x: u16,
    y: u16,
    width: u16,
    height: u16,
    desktop_width: u16,
    desktop_height: u16,
    pixels: &[u8],
) -> Vec<u8> {
    if pixels.len() >= FRAME_COMPRESS_MIN {
        if let Some(body) = deflate(pixels) {
            if body.len() < pixels.len() {
                return build_packet(
                    FRAME_VERSION_RGB24_DEFLATE,
                    kind,
                    x,
                    y,
                    width,
                    height,
                    desktop_width,
                    desktop_height,
                    &body,
                );
            }
        }
    }
    build_packet(
        FRAME_VERSION_RGB24,
        kind,
        x,
        y,
        width,
        height,
        desktop_width,
        desktop_height,
        pixels,
    )
}

/// 按前端能力开关编码 RGB24 帧：`compress == true` 时能压就压成 v4，
/// `compress == false` 时固定输出未压缩的 v3 裸 RGB24 —— 前端没有
/// `DecompressionStream` 时不能收到 v4，否则无法解压黑屏。
#[allow(clippy::too_many_arguments)]
pub fn encode_frame_packet_rgb24_mode(
    kind: u16,
    x: u16,
    y: u16,
    width: u16,
    height: u16,
    desktop_width: u16,
    desktop_height: u16,
    pixels: &[u8],
    compress: bool,
) -> Vec<u8> {
    if compress {
        encode_frame_packet_rgb24(
            kind,
            x,
            y,
            width,
            height,
            desktop_width,
            desktop_height,
            pixels,
        )
    } else {
        build_packet(
            FRAME_VERSION_RGB24,
            kind,
            x,
            y,
            width,
            height,
            desktop_width,
            desktop_height,
            pixels,
        )
    }
}

/// 编码一帧：能压缩就压（解压不了再退回原样）。
#[allow(clippy::too_many_arguments)]
pub fn encode_frame_packet_deflate(
    kind: u16,
    x: u16,
    y: u16,
    width: u16,
    height: u16,
    desktop_width: u16,
    desktop_height: u16,
    pixels: &[u8],
) -> Vec<u8> {
    if pixels.len() >= FRAME_COMPRESS_MIN {
        if let Some(body) = deflate(pixels) {
            if body.len() < pixels.len() {
                return build_packet(
                    FRAME_VERSION_DEFLATE,
                    kind,
                    x,
                    y,
                    width,
                    height,
                    desktop_width,
                    desktop_height,
                    &body,
                );
            }
        }
    }
    encode_frame_packet(
        kind,
        x,
        y,
        width,
        height,
        desktop_width,
        desktop_height,
        pixels,
    )
}

fn deflate(pixels: &[u8]) -> Option<Vec<u8>> {
    use std::io::Write as _;
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    encoder.write_all(pixels).ok()?;
    encoder.finish().ok()
}

#[allow(clippy::too_many_arguments)]
fn build_packet(
    version: u16,
    kind: u16,
    x: u16,
    y: u16,
    width: u16,
    height: u16,
    desktop_width: u16,
    desktop_height: u16,
    body: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(FRAME_HEADER_LEN + body.len());
    out.extend_from_slice(&FRAME_MAGIC.to_le_bytes());
    out.extend_from_slice(&version.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&x.to_le_bytes());
    out.extend_from_slice(&y.to_le_bytes());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&desktop_width.to_le_bytes());
    out.extend_from_slice(&desktop_height.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(body);
    out
}

/// 解码帧包（前端与单测共用同一份格式定义）。
pub fn decode_frame_packet(buf: &[u8]) -> Option<FramePacket> {
    if buf.len() < FRAME_HEADER_LEN {
        return None;
    }
    if u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) != FRAME_MAGIC {
        return None;
    }
    let u16_at = |offset: usize| u16::from_le_bytes([buf[offset], buf[offset + 1]]);
    let version = u16_at(4);
    if version > FRAME_VERSION_RGB24_DEFLATE {
        return None;
    }
    let mut packet = FramePacket {
        version,
        kind: u16_at(6),
        x: u16_at(8),
        y: u16_at(10),
        width: u16_at(12),
        height: u16_at(14),
        desktop_width: u16_at(16),
        desktop_height: u16_at(18),
        pixels: buf[FRAME_HEADER_LEN..].to_vec(),
    };
    // 压缩帧的体积与原像素数无关，长度校验只对原样帧有意义
    let expected = match version {
        FRAME_VERSION_RAW => Some(usize::from(packet.width) * usize::from(packet.height) * 4),
        FRAME_VERSION_RGB24 => Some(usize::from(packet.width) * usize::from(packet.height) * 3),
        _ => None,
    };
    if let Some(expected) = expected {
        if packet.pixels.len() < expected {
            return None;
        }
        packet.pixels.truncate(expected);
    }
    Some(packet)
}

/// RGBA → RGB24（每像素丢第 4 字节）。
pub fn rgba_to_rgb24(pixels: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(pixels.len() / 4 * 3);
    for px in pixels.chunks_exact(4) {
        out.extend_from_slice(&px[..3]);
    }
    out
}

/// 把像素的第 4 字节强制为不透明。
///
/// 服务端 32bpp 位图的填充字节常是 `0x00`，原样当 alpha 交给画布会让整块画面全透明，
/// 前端只能看到画布底色 —— 表现就是「连上了但全黑」。
pub fn force_opaque_rgba(pixels: &mut [u8]) {
    for px in pixels.chunks_exact_mut(4) {
        px[3] = 0xFF;
    }
}
