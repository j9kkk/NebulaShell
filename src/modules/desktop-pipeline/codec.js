// 共享桌面管线：NBFR 帧包解码、RGB24→RGBA 扩展与 Zlib 解压。

export const FRAME_MAGIC = 0x5246424e;
export const FRAME_HEADER_LEN = 24;
export const FRAME_KIND_DIRTY = 0;
export const FRAME_KIND_FULL = 1;
/// 帧包版本：1 = 像素原样，2 = zlib(deflate) 压缩（见 rdp.rs FRAME_VERSION_*）
export const FRAME_VERSION_RAW = 1;
export const FRAME_VERSION_DEFLATE = 2;
// 3/4 = RGB24(每像素 3 字节,alpha 隐含为 255):后端把恒为 0xFF 的那 1/4 流量去掉了
export const FRAME_VERSION_RGB24 = 3;
export const FRAME_VERSION_RGB24_DEFLATE = 4;

export const REMOTE_PIXEL_BUDGET = 1_600_000;
/// 帧队列容量边界：解压前（压缩帧体）4 MiB，解压后（原始像素队列）8 MiB。
export const MAX_PRE_INFLATE_BYTES = 4 * 1024 * 1024;
export const MAX_FRAME_QUEUE_BYTES = 8 * 1024 * 1024;
/// 溢出触发全帧重同步的最小间隔，避免背压风暴里连续重复发 IPC。
export const FRAME_RESYNC_THROTTLE_MS = 250;

/// 解码一帧:magic(4) version(2) kind(2) x(2) y(2) w(2) h(2) dw(2) dh(2) reserved(4) + RGBA。
/// 全部小端;像素不足一帧视为坏包返回 null(不抛错,丢帧比崩界面好)。
export function decodeFramePacket(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.length < FRAME_HEADER_LEN) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== FRAME_MAGIC) return null;
  const version = view.getUint16(4, true);
  if (![FRAME_VERSION_RAW, FRAME_VERSION_DEFLATE, FRAME_VERSION_RGB24, FRAME_VERSION_RGB24_DEFLATE].includes(version)) return null;
  const width = view.getUint16(12, true);
  const height = view.getUint16(14, true);
  const body = bytes.subarray(FRAME_HEADER_LEN);
  const rgb = version === FRAME_VERSION_RGB24 || version === FRAME_VERSION_RGB24_DEFLATE;
  const compressed = version === FRAME_VERSION_DEFLATE || version === FRAME_VERSION_RGB24_DEFLATE;
  const rawBytes = width * height * (rgb ? 3 : 4);
  if (!compressed && body.length < rawBytes) return null;
  return {
    version,
    rgb,
    compressed,
    kind: view.getUint16(6, true),
    x: view.getUint16(8, true),
    y: view.getUint16(10, true),
    width,
    height,
    desktopWidth: view.getUint16(16, true),
    desktopHeight: view.getUint16(18, true),
    pixels: compressed ? body : body.subarray(0, rawBytes),
  };
}

export function canInflateFrames() {
  return typeof DecompressionStream === 'function' && typeof Blob === 'function';
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 4;

export function expandRgb24(pixels, width, height, scratch = null) {
  const count = width * height;
  const need = count * 4;
  const out = (scratch && scratch.length >= need) ? scratch.subarray(0, need) : new Uint8ClampedArray(need);
  if (IS_LITTLE_ENDIAN && (out.byteOffset & 3) === 0) {
    const u32 = new Uint32Array(out.buffer, out.byteOffset, count);
    for (let i = 0, src = 0; i < count; i += 1, src += 3) {
      u32[i] = pixels[src] | (pixels[src + 1] << 8) | (pixels[src + 2] << 16) | 0xff000000;
    }
    return out;
  }
  for (let i = 0, src = 0, dst = 0; i < count; i += 1, src += 3, dst += 4) {
    out[dst] = pixels[src];
    out[dst + 1] = pixels[src + 1];
    out[dst + 2] = pixels[src + 2];
    out[dst + 3] = 255;
  }
  return out;
}

/// 解开压缩帧体，返回 RGBA 像素。
export async function inflateFrameBody(body) {
  const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream('deflate'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

export function packetByteLength(packet) {
  if (!packet) return 0;
  return typeof packet.pixels?.byteLength === 'number' ? packet.pixels.byteLength : 0;
}
