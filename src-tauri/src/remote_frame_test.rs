use super::*;
use std::io::Read as _;

fn inflate_zlib(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    flate2::read::ZlibDecoder::new(data)
        .read_to_end(&mut out)
        .expect("zlib 解压失败");
    out
}

fn high_entropy_bytes(len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(len);
    let mut state: u64 = 0x243F_6A88_85A3_08D3;
    for _ in 0..len {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.push((state >> 24) as u8);
    }
    out
}

fn assert_header_bytes(
    buf: &[u8],
    expected_version: u16,
    expected_kind: u16,
    expected_x: u16,
    expected_y: u16,
    expected_w: u16,
    expected_h: u16,
    expected_dw: u16,
    expected_dh: u16,
) {
    assert!(buf.len() >= FRAME_HEADER_LEN);
    assert_eq!(&buf[0..4], b"NBFR", "magic 必须为小端 NBFR");
    assert_eq!(&buf[4..6], &expected_version.to_le_bytes(), "version");
    assert_eq!(&buf[6..8], &expected_kind.to_le_bytes(), "kind");
    assert_eq!(&buf[8..10], &expected_x.to_le_bytes(), "x");
    assert_eq!(&buf[10..12], &expected_y.to_le_bytes(), "y");
    assert_eq!(&buf[12..14], &expected_w.to_le_bytes(), "width");
    assert_eq!(&buf[14..16], &expected_h.to_le_bytes(), "height");
    assert_eq!(&buf[16..18], &expected_dw.to_le_bytes(), "desktop_width");
    assert_eq!(&buf[18..20], &expected_dh.to_le_bytes(), "desktop_height");
    assert_eq!(&buf[20..24], &[0u8; 4], "reserved 必须全 0");
}

#[test]
fn all_versions_encode_exact_24_byte_little_endian_header_and_payload() {
    // 选取高低字节均不同的几何值，逐字节校验小端编码、保留位与负载
    let kind = FRAME_KIND_FULL;
    let x = 0x0102u16;
    let y = 0x0304u16;
    let w = 0x0040u16; // 64
    let h = 0x0020u16; // 32
    let dw = 0x0780u16; // 1920
    let dh = 0x0438u16; // 1080

    // v1: 裸 RGBA（encode_frame_packet）
    let raw_rgba = vec![0x11, 0x22, 0x33, 0xFF, 0x44, 0x55, 0x66, 0xFF];
    let v1 = encode_frame_packet(kind, x, y, 2, 1, dw, dh, &raw_rgba);
    assert_header_bytes(&v1, FRAME_VERSION_RAW, kind, x, y, 2, 1, dw, dh);
    assert_eq!(&v1[FRAME_HEADER_LEN..], raw_rgba.as_slice());
    let dec_v1 = decode_frame_packet(&v1).expect("v1 解码");
    assert_eq!(dec_v1.version, FRAME_VERSION_RAW);
    assert_eq!(dec_v1.pixels, raw_rgba);

    // v2: deflate RGBA（encode_frame_packet_deflate）
    let big_rgba = vec![0x5Au8; usize::from(w) * usize::from(h) * 4];
    let v2 = encode_frame_packet_deflate(kind, x, y, w, h, dw, dh, &big_rgba);
    assert_header_bytes(&v2, FRAME_VERSION_DEFLATE, kind, x, y, w, h, dw, dh);
    assert!(v2.len() - FRAME_HEADER_LEN < big_rgba.len());
    assert_eq!(inflate_zlib(&v2[FRAME_HEADER_LEN..]), big_rgba);

    // v3: 裸 RGB24（encode_frame_packet_rgb24_mode compress=false）
    let big_rgb24 = vec![0x7Cu8; usize::from(w) * usize::from(h) * 3];
    let v3 = encode_frame_packet_rgb24_mode(kind, x, y, w, h, dw, dh, &big_rgb24, false);
    assert_header_bytes(&v3, FRAME_VERSION_RGB24, kind, x, y, w, h, dw, dh);
    assert_eq!(&v3[FRAME_HEADER_LEN..], big_rgb24.as_slice());
    let dec_v3 = decode_frame_packet(&v3).expect("v3 解码");
    assert_eq!(dec_v3.version, FRAME_VERSION_RGB24);
    assert_eq!(dec_v3.pixels, big_rgb24);

    // v4: deflate RGB24（encode_frame_packet_rgb24_mode compress=true）
    let v4 = encode_frame_packet_rgb24_mode(kind, x, y, w, h, dw, dh, &big_rgb24, true);
    assert_header_bytes(&v4, FRAME_VERSION_RGB24_DEFLATE, kind, x, y, w, h, dw, dh);
    assert!(v4.len() - FRAME_HEADER_LEN < big_rgb24.len());
    assert_eq!(inflate_zlib(&v4[FRAME_HEADER_LEN..]), big_rgb24);
}

#[test]
fn compression_threshold_boundaries_apply_identically_to_rgba_and_rgb24() {
    let below = vec![0xAAu8; FRAME_COMPRESS_MIN - 1];
    let at_min = vec![0xAAu8; FRAME_COMPRESS_MIN];

    // 4095 字节（低于门槛）：即使全常量高度可压，也必须保持未压缩
    let rgba_below = encode_frame_packet_deflate(FRAME_KIND_DIRTY, 1, 2, 3, 4, 100, 200, &below);
    assert_header_bytes(
        &rgba_below,
        FRAME_VERSION_RAW,
        FRAME_KIND_DIRTY,
        1,
        2,
        3,
        4,
        100,
        200,
    );
    assert_eq!(&rgba_below[FRAME_HEADER_LEN..], below.as_slice());

    let rgb24_below = encode_frame_packet_rgb24(FRAME_KIND_DIRTY, 1, 2, 3, 4, 100, 200, &below);
    assert_header_bytes(
        &rgb24_below,
        FRAME_VERSION_RGB24,
        FRAME_KIND_DIRTY,
        1,
        2,
        3,
        4,
        100,
        200,
    );
    assert_eq!(&rgb24_below[FRAME_HEADER_LEN..], below.as_slice());

    // 4096 字节（恰好达到门槛）：可压输入必须切换为压缩版本
    let rgba_at = encode_frame_packet_deflate(FRAME_KIND_DIRTY, 5, 6, 32, 32, 100, 200, &at_min);
    assert_header_bytes(
        &rgba_at,
        FRAME_VERSION_DEFLATE,
        FRAME_KIND_DIRTY,
        5,
        6,
        32,
        32,
        100,
        200,
    );
    assert!(rgba_at.len() - FRAME_HEADER_LEN < at_min.len());
    assert_eq!(inflate_zlib(&rgba_at[FRAME_HEADER_LEN..]), at_min);

    let rgb24_at = encode_frame_packet_rgb24(FRAME_KIND_DIRTY, 5, 6, 32, 32, 100, 200, &at_min);
    assert_header_bytes(
        &rgb24_at,
        FRAME_VERSION_RGB24_DEFLATE,
        FRAME_KIND_DIRTY,
        5,
        6,
        32,
        32,
        100,
        200,
    );
    assert!(rgb24_at.len() - FRAME_HEADER_LEN < at_min.len());
    assert_eq!(inflate_zlib(&rgb24_at[FRAME_HEADER_LEN..]), at_min);
}

#[test]
fn incompressible_payload_falls_back_to_raw_for_rgba_and_rgb24() {
    let noise = high_entropy_bytes(FRAME_COMPRESS_MIN * 2);
    let compressed = deflate(&noise).expect("deflate 应完成");
    assert!(
        compressed.len() >= noise.len(),
        "测试样本应不可压缩（原始 {}，压缩后 {}）",
        noise.len(),
        compressed.len()
    );

    let rgba_pkt = encode_frame_packet_deflate(FRAME_KIND_DIRTY, 7, 8, 64, 32, 800, 600, &noise);
    assert_header_bytes(
        &rgba_pkt,
        FRAME_VERSION_RAW,
        FRAME_KIND_DIRTY,
        7,
        8,
        64,
        32,
        800,
        600,
    );
    assert_eq!(&rgba_pkt[FRAME_HEADER_LEN..], noise.as_slice());

    let rgb24_pkt = encode_frame_packet_rgb24(FRAME_KIND_DIRTY, 7, 8, 64, 32, 800, 600, &noise);
    assert_header_bytes(
        &rgb24_pkt,
        FRAME_VERSION_RGB24,
        FRAME_KIND_DIRTY,
        7,
        8,
        64,
        32,
        800,
        600,
    );
    assert_eq!(&rgb24_pkt[FRAME_HEADER_LEN..], noise.as_slice());
}

#[test]
fn pixel_helpers_preserve_rgb24_and_rgba_semantics() {
    let mut rgba = vec![10, 20, 30, 0x00, 40, 50, 60, 0x7F];
    force_opaque_rgba(&mut rgba);
    assert_eq!(rgba, vec![10, 20, 30, 0xFF, 40, 50, 60, 0xFF]);

    let rgb24 = rgba_to_rgb24(&rgba);
    assert_eq!(rgb24, vec![10, 20, 30, 40, 50, 60]);
}

#[test]
fn eddff65_v1_to_v4_fixed_samples_match_exact_wire_bytes() {
    // 基于提交 eddff65 的 NBFR v1–v4 固定小样例：
    // 全部头字段（magic、字面版本号 1..=4、kind、几何、reserved）及负载（含 v2/v4 完整 zlib 压缩字节）
    // 均使用字面常量核对，不复用生产版本常量，防止协议常量或压缩帧线格式静默漂移。

    // v1 (raw RGBA): kind=1, x=0x0102, y=0x0304, w=2, h=1, dw=1920(0x0780), dh=1080(0x0438)
    let v1_pixels = [0x11u8, 0x22, 0x33, 0xFF, 0x44, 0x55, 0x66, 0xFF];
    let v1_expected: &[u8] = &[
        0x4E, 0x42, 0x46, 0x52, // magic "NBFR"
        0x01, 0x00, // version = 1 (raw RGBA)
        0x01, 0x00, // kind = 1 (full)
        0x02, 0x01, // x = 0x0102
        0x04, 0x03, // y = 0x0304
        0x02, 0x00, // w = 2
        0x01, 0x00, // h = 1
        0x80, 0x07, // dw = 1920
        0x38, 0x04, // dh = 1080
        0x00, 0x00, 0x00, 0x00, // reserved
        0x11, 0x22, 0x33, 0xFF, 0x44, 0x55, 0x66, 0xFF, // raw RGBA payload
    ];
    let v1 = encode_frame_packet(1, 0x0102, 0x0304, 2, 1, 1920, 1080, &v1_pixels);
    assert_eq!(
        v1.as_slice(),
        v1_expected,
        "v1 完整帧字节必须与 eddff65 一致"
    );
    assert_eq!(decode_frame_packet(&v1).expect("v1 解码").version, 1);

    // v2 (deflate RGBA): kind=0, x=0x0102, y=0x0304, w=32, h=32, dw=1920, dh=1080, 4096B 0x5A
    let v2_pixels = vec![0x5Au8; 32 * 32 * 4];
    let v2_expected: &[u8] = &[
        0x4E, 0x42, 0x46, 0x52, // magic "NBFR"
        0x02, 0x00, // version = 2 (deflate RGBA)
        0x00, 0x00, // kind = 0 (dirty)
        0x02, 0x01, // x = 0x0102
        0x04, 0x03, // y = 0x0304
        0x20, 0x00, // w = 32
        0x20, 0x00, // h = 32
        0x80, 0x07, // dw = 1920
        0x38, 0x04, // dh = 1080
        0x00, 0x00, 0x00, 0x00, // reserved
        // zlib(Compression::fast) of [0x5A; 4096]
        0x78, 0x01, 0xED, 0xD0, 0x81, 0x10, 0x00, 0x00, 0x00, 0x03, 0x21, 0xCF, 0xF7, 0x07, 0x99,
        0xC7, 0xAE, 0x10, 0x2A, 0x0C, 0x18, 0x30, 0x60, 0xC0, 0x80, 0x01, 0x03, 0x06, 0x0C, 0x18,
        0x30, 0x60, 0xC0, 0x80, 0x81, 0xF7, 0x81, 0x01, 0x83, 0x4B, 0xA0, 0x4C,
    ];
    let v2 = encode_frame_packet_deflate(0, 0x0102, 0x0304, 32, 32, 1920, 1080, &v2_pixels);
    assert_eq!(
        v2.as_slice(),
        v2_expected,
        "v2 完整帧字节必须与 eddff65 一致"
    );
    assert_eq!(decode_frame_packet(&v2).expect("v2 解码").version, 2);
    assert_eq!(inflate_zlib(&v2[24..]), v2_pixels);

    // v3 (raw RGB24): kind=1, x=0x0102, y=0x0304, w=2, h=1, dw=1920, dh=1080
    let v3_pixels = [0x11u8, 0x22, 0x33, 0x44, 0x55, 0x66];
    let v3_expected: &[u8] = &[
        0x4E, 0x42, 0x46, 0x52, // magic "NBFR"
        0x03, 0x00, // version = 3 (raw RGB24)
        0x01, 0x00, // kind = 1 (full)
        0x02, 0x01, // x = 0x0102
        0x04, 0x03, // y = 0x0304
        0x02, 0x00, // w = 2
        0x01, 0x00, // h = 1
        0x80, 0x07, // dw = 1920
        0x38, 0x04, // dh = 1080
        0x00, 0x00, 0x00, 0x00, // reserved
        0x11, 0x22, 0x33, 0x44, 0x55, 0x66, // raw RGB24 payload
    ];
    let v3 = encode_frame_packet_rgb24(1, 0x0102, 0x0304, 2, 1, 1920, 1080, &v3_pixels);
    assert_eq!(
        v3.as_slice(),
        v3_expected,
        "v3 完整帧字节必须与 eddff65 一致"
    );
    assert_eq!(decode_frame_packet(&v3).expect("v3 解码").version, 3);
    let v3_mode_off =
        encode_frame_packet_rgb24_mode(1, 0x0102, 0x0304, 2, 1, 1920, 1080, &v3_pixels, false);
    assert_eq!(v3_mode_off.as_slice(), v3_expected);

    // v4 (deflate RGB24): kind=1, x=0x0102, y=0x0304, w=48, h=32, dw=1920, dh=1080, 4608B 0x7C
    let v4_pixels = vec![0x7Cu8; 48 * 32 * 3];
    let v4_expected: &[u8] = &[
        0x4E, 0x42, 0x46, 0x52, // magic "NBFR"
        0x04, 0x00, // version = 4 (deflate RGB24)
        0x01, 0x00, // kind = 1 (full)
        0x02, 0x01, // x = 0x0102
        0x04, 0x03, // y = 0x0304
        0x30, 0x00, // w = 48
        0x20, 0x00, // h = 32
        0x80, 0x07, // dw = 1920
        0x38, 0x04, // dh = 1080
        0x00, 0x00, 0x00, 0x00, // reserved
        // zlib(Compression::fast) of [0x7C; 4608]
        0x78, 0x01, 0xED, 0xD0, 0x01, 0x0D, 0x00, 0x00, 0x00, 0xC2, 0xA0, 0xE2, 0x0F, 0x6F, 0x0F,
        0x07, 0x11, 0x28, 0x0C, 0x18, 0x30, 0x60, 0xC0, 0x80, 0x01, 0x03, 0x06, 0x0C, 0x18, 0x30,
        0x60, 0xC0, 0x80, 0x01, 0x03, 0x06, 0x9E, 0x07, 0x06, 0x07, 0x8F, 0xB8, 0x79,
    ];
    let v4 = encode_frame_packet_rgb24(1, 0x0102, 0x0304, 48, 32, 1920, 1080, &v4_pixels);
    assert_eq!(
        v4.as_slice(),
        v4_expected,
        "v4 完整帧字节必须与 eddff65 一致"
    );
    assert_eq!(decode_frame_packet(&v4).expect("v4 解码").version, 4);
    let v4_mode_on =
        encode_frame_packet_rgb24_mode(1, 0x0102, 0x0304, 48, 32, 1920, 1080, &v4_pixels, true);
    assert_eq!(v4_mode_on.as_slice(), v4_expected);
    assert_eq!(inflate_zlib(&v4[24..]), v4_pixels);
}
