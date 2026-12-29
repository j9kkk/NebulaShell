//! VNC 离屏 RGB24 帧缓冲：blit / CopyRect 与 64×64 脏瓦片合并后编码出包。

use std::time::{Duration, Instant};

use vnc::Rect;

use crate::remote_frame::{encode_frame_packet_rgb24_mode, FRAME_KIND_DIRTY, FRAME_KIND_FULL};

/// 脏区瓦片边长。
const DIRTY_TILE: u16 = 64;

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

    pub fn clear_dirty(&mut self) {
        self.dirty.fill(false);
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
