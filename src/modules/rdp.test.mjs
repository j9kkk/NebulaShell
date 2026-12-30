// RDP 窗格的纯逻辑:帧包解码、键鼠映射、滚轮量化。
// 这几条是前后端唯一的契约面(rdp.rs 的 encode_frame_packet / RdpInputPayload),
// 编解码任何一侧漂移都会让画面或输入整体失效,所以逐字段断言而不是只测往返。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createDeferred } from '../../tests/helpers/deferred.mjs';
import {
  FRAME_HEADER_LEN, FRAME_KIND_DIRTY, FRAME_KIND_FULL, FRAME_MAGIC, FRAME_VERSION_DEFLATE,
  FRAME_VERSION_RGB24, MAX_FRAME_QUEUE_BYTES, MAX_PRE_INFLATE_BYTES, REMOTE_PIXEL_BUDGET,
  applyFramePacket, createFrameHandler, decodeFramePacket, disposeFramePipeline, expandRgb24,
  flushFrameQueue, getFrameBacklogBytes, inflateFrameBody, queueFramePacket, resetFramePipeline,
  fingerprintRows, fitRect, rdpMouseButton, scancodeFor, wheelSteps, remoteSizeFor, bindRdpActions,
  renderRdpOverlay,
} from './rdp.js';

/// 按后端 encode_frame_packet 的字段次序造一个帧包
function packet({ kind = 0, x = 0, y = 0, w = 2, h = 2, dw = 4, dh = 4, pixels = null } = {}) {
  const buf = new Uint8Array(FRAME_HEADER_LEN + w * h * 4);
  const view = new DataView(buf.buffer);
  view.setUint32(0, FRAME_MAGIC, true);
  view.setUint16(4, 1, true);
  view.setUint16(6, kind, true);
  view.setUint16(8, x, true);
  view.setUint16(10, y, true);
  view.setUint16(12, w, true);
  view.setUint16(14, h, true);
  view.setUint16(16, dw, true);
  view.setUint16(18, dh, true);
  view.setUint32(20, 0, true);
  if (pixels) buf.set(pixels, FRAME_HEADER_LEN);
  return buf;
}

/// RGB24 版本(3):每像素 3 字节,解出来要标成 rgb 且像素长度按 3 校验
function rgbPacket({ w = 2, h = 2, pixels = null } = {}) {
  const buf = new Uint8Array(FRAME_HEADER_LEN + w * h * 3);
  const view = new DataView(buf.buffer);
  view.setUint32(0, FRAME_MAGIC, true);
  view.setUint16(4, FRAME_VERSION_RGB24, true);
  view.setUint16(6, 0, true);
  view.setUint16(12, w, true);
  view.setUint16(14, h, true);
  view.setUint16(16, w, true);
  view.setUint16(18, h, true);
  if (pixels) buf.set(pixels, FRAME_HEADER_LEN);
  return buf;
}

test('RGB24 帧包:v3 按每像素 3 字节校验,且标成 rgb', () => {
  const frame = decodeFramePacket(rgbPacket({ w: 3, h: 2 }));
  assert.ok(frame, 'v3 必须能解');
  assert.equal(frame.rgb, true);
  assert.equal(frame.compressed, false);
  assert.equal(frame.pixels.length, 3 * 2 * 3);
});

test('RGB24 帧包:像素不足 3 字节/像素时直接丢弃', () => {
  const buf = rgbPacket({ w: 4, h: 4 });
  assert.equal(decodeFramePacket(buf.subarray(0, FRAME_HEADER_LEN + 10)), null);
});

test('expandRgb24 把 alpha 补成 255 且颜色顺序不变', () => {
  const rgba = expandRgb24(new Uint8Array([1, 2, 3, 4, 5, 6]), 2, 1);
  assert.deepEqual([...rgba], [1, 2, 3, 255, 4, 5, 6, 255]);
});

test('帧包解码:头部字段逐项对齐 encode_frame_packet 的布局', () => {
  const buf = packet({ kind: FRAME_KIND_FULL, x: 3, y: 7, w: 5, h: 6, dw: 40, dh: 30 });
  const frame = decodeFramePacket(buf);
  assert.ok(frame);
  assert.equal(frame.kind, FRAME_KIND_FULL);
  assert.equal(frame.x, 3);
  assert.equal(frame.y, 7);
  assert.equal(frame.width, 5);
  assert.equal(frame.height, 6);
  assert.equal(frame.desktopWidth, 40);
  assert.equal(frame.desktopHeight, 30);
  assert.equal(frame.pixels.length, 5 * 6 * 4);
});

test('帧包解码:magic 不对 / 头不全 / 像素不足都返回 null', () => {
  const bad = packet();
  bad[0] = 0x00;
  assert.equal(decodeFramePacket(bad), null, 'magic 不符');
  assert.equal(decodeFramePacket(new Uint8Array(10)), null, '头不全');
  const truncated = packet({ w: 8, h: 8 }).slice(0, FRAME_HEADER_LEN + 16);
  assert.equal(decodeFramePacket(truncated), null, '像素不足');
});

test('帧包解码:像素按 RGBA 原样透出(不重排、不换算)', () => {
  const pixels = new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]);
  const frame = decodeFramePacket(packet({ w: 2, h: 2, pixels }));
  assert.deepEqual([...frame.pixels], [...pixels]);
});

test('扫描码:常用键落在 XT Set 1,扩展键带 0xE000 前缀', () => {
  assert.equal(scancodeFor('KeyA'), 0x1e);
  assert.equal(scancodeFor('Enter'), 0x1c);
  assert.equal(scancodeFor('ShiftLeft'), 0x2a);
  assert.equal(scancodeFor('ControlLeft'), 0x1d);
  assert.equal(scancodeFor('F5'), 0x3f);
  assert.equal(scancodeFor('Space'), 0x39);
  // 方向键 / 右 Ctrl / 小键盘除号 / Win 键在 RDP 里是扩展键
  assert.equal(scancodeFor('ArrowUp'), 0xe048);
  assert.equal(scancodeFor('ControlRight'), 0xe01d);
  assert.equal(scancodeFor('NumpadDivide'), 0xe035);
  assert.equal(scancodeFor('MetaLeft'), 0xe05b);
  assert.equal(scancodeFor('UnknownKey'), null);
});

test('扫描码:全部为 0..0xE0FF 的整数,且不含重复映射', () => {
  const codes = ['KeyA', 'KeyZ', 'Digit0', 'Digit9', 'F12', 'ArrowLeft', 'Insert', 'Delete'];
  const seen = new Set();
  for (const code of codes) {
    const value = scancodeFor(code);
    assert.equal(Number.isInteger(value), true, code);
    assert.ok(value >= 0 && value <= 0xe0ff, code);
    assert.equal(seen.has(value), false, `${code} 与前面的键撞码`);
    seen.add(value);
  }
});

test('鼠标按钮:DOM 的 3/4 映射到 RDP 的 X1/X2,其余原样', () => {
  assert.equal(rdpMouseButton(0), 0);
  assert.equal(rdpMouseButton(1), 1);
  assert.equal(rdpMouseButton(2), 2);
  assert.equal(rdpMouseButton(3), 8);
  assert.equal(rdpMouseButton(4), 9);
});

test('滚轮:累积到阈值才发一档 120 单位,方向与 DOM 相反', () => {
  assert.equal(wheelSteps(0), 0);
  assert.equal(wheelSteps(40), 0);
  assert.equal(wheelSteps(120), -120);
  assert.equal(wheelSteps(-120), 120);
});

test('远端尺寸:无布局信息时返回 null,不猜默认值', () => {
  assert.equal(remoteSizeFor({ surface: null }), null);
});

test('等比适应:画面按远端比例缩到画布内并居中留边,绝不拉伸', () => {
  // 1280×800 画进 1011×1294 的窄高画布:受宽度限制,上下留边
  const narrow = fitRect({ canvas: { width: 1011, height: 1294 }, desktop: { width: 1280, height: 800 } });
  assert.equal(Math.round(narrow.scale * 1280), 1011);
  assert.equal(Math.round(narrow.scale * 800), 632);
  assert.equal(Math.round(narrow.ox), 0);
  assert.equal(Math.round(narrow.oy), 331);
  // 反过来画布更宽时受高度限制,左右留边
  const wide = fitRect({ canvas: { width: 2032, height: 1000 }, desktop: { width: 1280, height: 800 } });
  assert.equal(Math.round(wide.scale * 800), 1000);
  assert.ok(Math.abs(wide.ox - (2032 - 1280 * wide.scale) / 2) < 0.001);
  // 无桌面尺寸时不产生 NaN / Infinity
  const empty = fitRect({ canvas: { width: 10, height: 10 }, desktop: { width: 0, height: 0 } });
  assert.ok(Number.isFinite(empty.scale) && empty.scale > 0);
});

test('指纹分行:32 字节按 16 字节折成固定两行,其余原样转义', () => {
  const fp = 'SHA256:' + Array.from({ length: 32 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0')).join(':');
  const html = fingerprintRows(fp);
  assert.equal((html.match(/rdp-fp-line/g) || []).length, 2);
  assert.ok(html.includes('00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F'));
  assert.ok(html.includes('10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F'));
  // 结构不符的输入(不是 32 字节)不硬拆,原样显示
  assert.equal(fingerprintRows('SHA256:AB:CD'), 'SHA256:AB:CD');
  assert.equal(fingerprintRows(''), '');
});

/// 搭一套最小 DOM:离屏缓冲是 canvas,可见画布只需要记录 drawImage 调用。
function fakePane() {
  const puts = [];
  const draws = [];
  const canvas = { width: 0, height: 0, style: {} };
  const pane = {
    canvas,
    ctx: {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      clearRect() {},
      drawImage(...args) { draws.push(args); },
    },
    surface: { getBoundingClientRect: () => ({ width: 200, height: 100 }) },
    desktop: null,
    fb: null,
    fbCtx: null,
    puts,
    draws,
  };
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.ImageData = class {
    constructor(data, width, height) {
      if (!(data.length === width * height * 4)) throw new Error('IndexSizeError: 像素数与尺寸不符');
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      style: {},
      getContext() {
        return {
          putImageData(image, x, y) { puts.push({ size: [image.width, image.height], x, y }); },
          drawImage() {},
        };
      },
    }),
  };
  return pane;
}

test('首帧就是脏矩形:按桌面尺寸建缓冲区并把像素放到 (x, y),不抛错', () => {
  const pane = fakePane();
  const frame = decodeFramePacket(packet({ kind: 0, x: 1, y: 1, w: 2, h: 2, dw: 4, dh: 4 }));
  assert.doesNotThrow(() => applyFramePacket(pane, frame));
  assert.equal(pane.fb.width, 4);
  assert.equal(pane.fb.height, 4);
  assert.deepEqual(pane.puts, [{ size: [2, 2], x: 1, y: 1 }]);
  assert.ok(pane.draws.length >= 1, '首帧要整体重绘');
  assert.deepEqual(pane.draws.at(-1).slice(1), [50, 0, 100, 100], '整桌面按等比适应铺满高度');
});

test('脏矩形:同一桌面尺寸只贴那一块并只重绘那一块', () => {
  const pane = fakePane();
  applyFramePacket(pane, decodeFramePacket(packet({ kind: FRAME_KIND_FULL, x: 0, y: 0, w: 4, h: 4, dw: 4, dh: 4 })));
  pane.puts.length = 0;
  pane.draws.length = 0;
  applyFramePacket(pane, decodeFramePacket(packet({ kind: 0, x: 2, y: 0, w: 1, h: 1, dw: 4, dh: 4 })));
  assert.deepEqual(pane.puts, [{ size: [1, 1], x: 2, y: 0 }]);
  assert.equal(pane.draws.length, 1);
  assert.deepEqual(pane.draws[0].slice(1), [2, 0, 1, 1, 100, 0, 25, 25], '只重采样这一块');
});

test('像素不足的帧包直接丢掉,不写脏缓冲区', () => {
  const pane = fakePane();
  const frame = { kind: 0, x: 0, y: 0, width: 4, height: 4, desktopWidth: 4, desktopHeight: 4, pixels: new Uint8Array(4) };
  applyFramePacket(pane, frame);
  assert.deepEqual(pane.puts, []);
});

test('远端尺寸:超过像素预算就等比缩,保住比例且不超过上限', () => {
  const pane = { surface: { getBoundingClientRect: () => ({ width: 1500, height: 900 }) } };
  globalThis.window = { devicePixelRatio: 2 };
  const size = remoteSizeFor(pane);
  assert.ok(size.width * size.height <= REMOTE_PIXEL_BUDGET * 1.02, '像素数要落在预算内');
  assert.ok(Math.abs(size.width / size.height - 1500 / 900) < 0.02, '比例不能变');
  assert.ok(size.width % 2 === 0 && size.height % 2 === 0, '宽高取偶数');
  // 小窗格不受预算影响,仍按 DPR 提清晰度
  const small = remoteSizeFor({ surface: { getBoundingClientRect: () => ({ width: 600, height: 400 }) } });
  assert.deepEqual(small, { width: 1200, height: 800, scaleFactor: 2 });
});

test('远端尺寸:主机钉死分辨率时照它连,忽略窗格尺寸', () => {
  globalThis.window = { devicePixelRatio: 2 };
  const pane = {
    host: { rdpDisplay: { resolution: '1920x1080' } },
    surface: { getBoundingClientRect: () => ({ width: 600, height: 400 }) },
  };
  assert.deepEqual(remoteSizeFor(pane), { width: 1920, height: 1080, scaleFactor: 2, fixed: true });
  // auto 仍按窗格走
  const auto = remoteSizeFor({
    host: { rdpDisplay: { resolution: 'auto' } },
    surface: { getBoundingClientRect: () => ({ width: 600, height: 400 }) },
  });
  assert.deepEqual(auto, { width: 1200, height: 800, scaleFactor: 2 });
});

test('远端尺寸:主机像素上限覆盖默认预算', () => {
  globalThis.window = { devicePixelRatio: 1 };
  const pane = {
    host: { rdpDisplay: { pixelBudget: 400000 } },
    surface: { getBoundingClientRect: () => ({ width: 1500, height: 900 }) },
  };
  const size = remoteSizeFor(pane);
  assert.ok(size.width * size.height <= 400000 * 1.02, '要落在主机设定的上限内');
});

test('一帧内的多个帧包合成一次重绘,只画包围盒', async () => {
  const pane = fakePane();
  applyFramePacket(pane, decodeFramePacket(packet({ kind: FRAME_KIND_FULL, x: 0, y: 0, w: 8, h: 8, dw: 8, dh: 8 })));
  pane.puts.length = 0;
  pane.draws.length = 0;
  queueFramePacket(pane, decodeFramePacket(packet({ kind: 0, x: 0, y: 0, w: 1, h: 1, dw: 8, dh: 8 })));
  queueFramePacket(pane, decodeFramePacket(packet({ kind: 0, x: 6, y: 6, w: 2, h: 2, dw: 8, dh: 8 })));
  assert.equal(pane.draws.length, 0, '还没到动画帧,不画');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pane.puts.length, 2, '两块都贴进缓冲');
  assert.equal(pane.draws.length, 1, '只重绘一次');
  // 画布 200x100、桌面 8x8 → scale 12.5、oy 0、ox 50
  assert.deepEqual(pane.draws[0].slice(1), [0, 0, 8, 8, 50, 0, 100, 100]);
});

test('压缩帧:v2 头解出 compressed 标记,帧体不再按像素数校验', () => {
  const buf = packet({ kind: 0, x: 1, y: 2, w: 40, h: 30, dw: 64, dh: 48, pixels: null });
  const view = new DataView(buf.buffer);
  view.setUint16(4, 2, true); // 版本 2 = deflate
  const short = buf.subarray(0, FRAME_HEADER_LEN + 10);
  const frame = decodeFramePacket(short);
  assert.ok(frame, '压缩帧体体积与原像素数无关');
  assert.equal(frame.version, 2);
  assert.equal(frame.compressed, true);
  assert.equal(frame.pixels.length, 10);
  assert.deepEqual([frame.x, frame.y, frame.width, frame.height], [1, 2, 40, 30]);
});

test('压缩帧:inflate 后像素与原始 RGBA 一致(引擎支持 DecompressionStream 时)', async (t) => {
  if (typeof CompressionStream !== 'function' || typeof DecompressionStream !== 'function') {
    t.skip('当前 Node 没有 CompressionStream');
    return;
  }
  const width = 8, height = 8;
  const raw = new Uint8Array(width * height * 4);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7) % 251;
  const packed = new Uint8Array(await new Response(
    new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate')),
  ).arrayBuffer());
  const header = packet({ kind: 0, x: 0, y: 0, w: width, h: height, dw: width, dh: height, pixels: null });
  const view = new DataView(header.buffer);
  view.setUint16(4, 2, true);
  const frame = decodeFramePacket(new Uint8Array([...header.subarray(0, FRAME_HEADER_LEN), ...packed]));
  assert.ok(frame?.compressed);
  const pixels = await inflateFrameBody(frame.pixels);
  assert.deepEqual([...pixels], [...raw]);
});

/* ---------------- 浮层三态按钮:会话动作经门面注入 ----------------
 * renderRdpOverlay 的取消连接 / 证书取消与信任 / 立即重连按钮不能直接引用 session 层
 * 函数(会形成 pane ↔ session 静态环),改为经 rdpActions 注入。这里把三个注入项换成
 * 记录器,逐态点击真实按钮验证接线没丢。 */

class FakeNode {
  constructor(tag = 'div') {
    this.tag = tag;
    this.children = [];
    this.events = {};
    this.dataset = {};
    this.className = '';
    this.textContent = '';
    this.style = {};
    this.disabled = false;
    this._html = '';
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  set innerHTML(v) { this._html = v; if (v === '') this.children = []; }
  get innerHTML() { return this._html; }
  appendChild(child) { this.children.push(child); child.parentElement = this; return child; }
  addEventListener(type, fn) { (this.events[type] ||= []).push(fn); }
  querySelector(selector) {
    if (!this._qs) this._qs = new Map();
    if (!this._qs.has(selector)) this._qs.set(selector, new FakeNode());
    return this._qs.get(selector);
  }
  querySelectorAll() { return []; }
  async click() { for (const fn of this.events.click || []) await fn({}); }
  focus() {}
}

function fakeOverlayPane(phase, extra = {}) {
  const host = new FakeNode();
  const el = { querySelector: (selector) => (selector === '.rdp-overlay' ? host : null), classList: { contains: () => false } };
  const surface = new FakeNode();
  return { phase, host, el, surface, hostMeta: {}, ...extra };
}

test('RDP 浮层三态按钮:取消连接 / 证书取消与信任 / 立即重连经注入动作生效', async () => {
  const calls = [];
  globalThis.document = { createElement: () => new FakeNode(), querySelector: () => null };
  bindRdpActions({
    connectRdpPane: (pane) => calls.push(['connect', pane]),
    disconnectRdpPane: (pane) => calls.push(['disconnect', pane]),
    replyCert: async (requestId, accept) => calls.push(['cert', requestId, accept]),
  });

  // connecting:取消连接 → disconnectRdpPane
  const connecting = fakeOverlayPane('connecting');
  renderRdpOverlay(connecting);
  const cancel = connecting.host.children.at(-1).children[0];
  await cancel.click();
  assert.deepEqual(calls.at(-1), ['disconnect', connecting]);
  assert.equal(connecting.phase, 'idle');

  // cert:取消 / 信任并连接 → replyCert(false) / replyCert(true)
  calls.length = 0;
  const cert = fakeOverlayPane('cert', { cert: { requestId: 'req-1', sha256Hex: 'AB' } });
  renderRdpOverlay(cert);
  await cert.host.children.at(-1).children[0].children[0].click();
  assert.deepEqual(calls.at(-1), ['cert', 'req-1', false]);
  calls.length = 0;
  cert.cert = { requestId: 'req-2' };
  cert.phase = 'cert';
  renderRdpOverlay(cert);
  await cert.host.children.at(-1).children[0].children[1].click();
  assert.deepEqual(calls.at(-1), ['cert', 'req-2', true]);

  // down:立即重连 → connectRdpPane
  calls.length = 0;
  const down = fakeOverlayPane('down', { reason: '链路中断' });
  renderRdpOverlay(down);
  await down.host.children.at(-1).children[0].children[1].click();
  assert.deepEqual(calls.at(-1), ['connect', down]);
});

/* ---------------- Phase 1: RDP 取消生命周期 + 帧队列边界回归 ---------------- */

async function rdpSessionFixture({ apiImpl = null } = {}) {
  const calls = [];
  const toasts = [];
  const listeners = new Map();
  const state = { tabs: new Map(), activeTabId: null };
  let rafSeq = 0;
  const rafQueue = new Map();
  const cancelledRafs = [];
  const channelHandlers = [];
  const windowStub = {
    devicePixelRatio: 1,
    nebula: {
      on(name, fn) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(fn);
      },
    },
    __TAURI__: {
      core: {
        Channel: class FakeChannel {
          constructor(fn) {
            this.onmessage = fn;
            channelHandlers.push(fn);
          }
        },
      },
    },
  };
  const context = vm.createContext({
    console,
    crypto: globalThis.crypto,
    performance: globalThis.performance,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => {
      const id = ++rafSeq;
      rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => {
      cancelledRafs.push(id);
      rafQueue.delete(id);
    },
    ImageData: class ImageData {
      constructor(data, width, height) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    },
    document: {
      createElement: () => new FakeNode(),
      querySelector: () => null,
    },
    window: windowStub,
  });
  const core = {
    $: () => null,
    state,
    api: (channel, payload) => {
      calls.push({ channel, payload });
      return apiImpl ? apiImpl(channel, payload) : Promise.resolve({});
    },
    parseFpError: () => null,
    stripFpMark: (s) => s,
    showCtxMenu: () => {},
    toast: (msg, type) => toasts.push({ msg, type }),
  };
  const synthetic = (exports) =>
    new vm.SyntheticModule(
      Object.keys(exports),
      function () { for (const [k, v] of Object.entries(exports)) this.setExport(k, v); },
      { context },
    );
  const loadRealMod = async (rel) => {
    const url = new URL(rel, import.meta.url);
    return new vm.SourceTextModule(await readFile(url, 'utf8'), { context, identifier: url.href });
  };
  const pipelineMod = await loadRealMod('./desktop-pipeline.js');
  const pipelineSubs = new Map();
  for (const sub of ['codec.js', 'net-stat.js', 'canvas.js', 'frame-queue.js', 'channel.js', 'input-vnc.js']) {
    const rel = `./desktop-pipeline/${sub}`;
    pipelineSubs.set(new URL(rel, import.meta.url).href, await loadRealMod(rel));
  }
  const geometryMod = await loadRealMod('./desktop-geometry.js');
  const resizeMod = await loadRealMod('./desktop-resize.js');
  const paneMod = await loadRealMod('./rdp/pane.js');
  const sessionMod = await loadRealMod('./rdp/session.js');
  const resizeGateMod = synthetic({ isLayoutResizing: () => false, scheduleAfterResize: (fn) => fn?.() });
  const map = new Map([
    ['../core.js', synthetic(core)],
    ['./core/resize-gate.js', resizeGateMod],
    ['../core/resize-gate.js', resizeGateMod],
    ['../../shared/icons.js', synthetic({ icon: () => '<svg></svg>' })],
    ['../../shared/host-util.js', synthetic({ escapeHtml: (s) => String(s) })],
    ['./input.js', synthetic({ bindRdpInput() {} })],
    ['./desktop-geometry.js', geometryMod],
    ['../desktop-geometry.js', geometryMod],
    ['../desktop-pipeline.js', pipelineMod],
    ['../desktop-resize.js', resizeMod],
    ['./pane.js', paneMod],
    ['./session.js', sessionMod],
  ]);
  const resolveMod = (spec, referrer) => {
    if (map.has(spec)) return map.get(spec);
    if (referrer?.identifier) {
      const resolved = new URL(spec, referrer.identifier).href;
      if (pipelineSubs.has(resolved)) return pipelineSubs.get(resolved);
    }
    return undefined;
  };
  for (const mod of [...pipelineSubs.values(), pipelineMod, resizeMod, paneMod, sessionMod]) {
    await mod.link(resolveMod);
    await mod.evaluate();
  }
  const paneNs = paneMod.namespace;
  const sessionNs = sessionMod.namespace;
  paneNs.bindRdpActions({
    connectRdpPane: sessionNs.connectRdpPane,
    disconnectRdpPane: sessionNs.disconnectRdpPane,
    replyCert: sessionNs.replyCert,
  });
  sessionNs.bindRdpEvents();
  const emit = (name, payload) => {
    for (const fn of listeners.get(name) || []) fn(payload);
  };
  return {
    pipeline: pipelineMod.namespace,
    pane: paneNs,
    session: sessionNs,
    calls,
    toasts,
    state,
    emit,
    rafQueue,
    cancelledRafs,
    channelHandlers,
  };
}

test('RDP 握手中销毁窗格:预生成 sessionId 立即断开,迟到成功仅发补偿断开且绝不重启统计', async () => {
  const pending = createDeferred();
  const { pane: paneNs, session, calls } = await rdpSessionFixture({
    apiImpl: (channel) => (channel === 'rdp:connect' ? pending.promise : Promise.resolve({})),
  });
  const p = paneNs.createRdpPaneState({ id: 'h-rdp-1', host: '10.0.0.1' });
  const connecting = session.connectRdpPane(p);

  const connectCall = calls.find((c) => c.channel === 'rdp:connect');
  assert.ok(connectCall, '必须发起 rdp:connect');
  const preSessionId = connectCall.payload.sessionId;
  assert.equal(typeof preSessionId, 'string');
  assert.ok(preSessionId.length > 0, '前端必须预生成非空唯一 sessionId');
  assert.equal(p.pendingSessionId, preSessionId);
  assert.equal(p.sessionId, null);

  // 握手中销毁窗格：立刻用预生成 sessionId 发 rdp:disconnect
  session.disposeRdpPane(p);
  assert.equal(p.disposed, true);
  assert.equal(p.phase, 'idle');
  assert.equal(p.statTimer || 0, 0);
  const discAfterDispose = calls.filter((c) => c.channel === 'rdp:disconnect');
  assert.equal(discAfterDispose.length, 1);
  assert.equal(discAfterDispose[0].payload.sessionId, preSessionId);

  // 迟到的 rdp:connect 成功：发补偿断开，不复活 phase/sessionId/statTimer
  pending.resolve({ sessionId: preSessionId, width: 1280, height: 800 });
  await connecting;
  assert.equal(p.phase, 'idle', '已销毁窗格绝不变回 connected');
  assert.equal(p.sessionId, null);
  assert.equal(p.statTimer || 0, 0, '绝不能重启 netstat 统计计时器');
  const discAfterLate = calls.filter((c) => c.channel === 'rdp:disconnect');
  assert.equal(discAfterLate.length, 2, '迟到成功必须发补偿断开');
  assert.equal(discAfterLate[1].payload.sessionId, preSessionId);
});

test('RDP 证书等待期间取消:立即按预生成 sessionId 断开,迟到拒绝或成功均不覆盖状态', async () => {
  const pending = createDeferred();
  const { pane: paneNs, session, calls, state, emit } = await rdpSessionFixture({
    apiImpl: (channel) => (channel === 'rdp:connect' ? pending.promise : Promise.resolve({})),
  });
  const p = paneNs.createRdpPaneState({ id: 'h-cert', host: '10.0.0.2' });
  p.id = 'p-cert';
  state.tabs.set('t1', { panes: new Map([['p-cert', p]]) });

  const connecting = session.connectRdpPane(p);
  const preSessionId = calls.find((c) => c.channel === 'rdp:connect').payload.sessionId;
  emit('rdp:cert_confirm', { sessionId: preSessionId, requestId: 'req-cert-1', sha256Hex: 'AA:BB' });
  assert.equal(p.phase, 'cert');
  assert.equal(p.cert?.requestId, 'req-cert-1');

  await session.disconnectRdpPane(p);
  assert.equal(p.phase, 'idle');
  assert.equal(p.cert, null);
  assert.equal(p.connecting, false);
  const disc = calls.filter((c) => c.channel === 'rdp:disconnect');
  assert.equal(disc.length, 1);
  assert.equal(disc[0].payload.sessionId, preSessionId);

  // 后端随后因取消拒绝 rdp:connect：旧代错误绝不能把 phase 改回 down
  pending.reject(new Error('连接已取消'));
  await connecting;
  assert.equal(p.phase, 'idle');
  assert.equal(p.reason, '');
  assert.equal(p.statTimer || 0, 0);
});

test('RDP 同窗格快速重连:旧代延迟拒绝与延迟成功均不破坏新代状态,正常断开停表并清帧管线', async () => {
  const deferreds = [];
  const { pane: paneNs, session, calls, rafQueue, cancelledRafs } = await rdpSessionFixture({
    apiImpl: (channel) => {
      if (channel === 'rdp:connect') {
        const d = createDeferred();
        deferreds.push(d);
        return d.promise;
      }
      return Promise.resolve({});
    },
  });
  const p = paneNs.createRdpPaneState({ id: 'h-fast', host: '10.0.0.3' });
  const c1 = session.connectRdpPane(p);
  const sid1 = calls.filter((c) => c.channel === 'rdp:connect')[0].payload.sessionId;

  // 迅速重连两次
  const c2 = session.reconnectRdpPane(p);
  const sid2 = calls.filter((c) => c.channel === 'rdp:connect')[1].payload.sessionId;
  const c3 = session.reconnectRdpPane(p);
  const sid3 = calls.filter((c) => c.channel === 'rdp:connect')[2].payload.sessionId;
  assert.notEqual(sid1, sid2);
  assert.notEqual(sid2, sid3);
  assert.equal(p.connecting, true);
  assert.equal(p.pendingSessionId, sid3);

  // 第 1 代迟到拒绝 + finally：不得清除第 3 代 connecting 或改写 phase
  deferreds[0].reject(new Error('first failed'));
  await c1;
  assert.equal(p.connecting, true, '旧代 finally 不得覆盖新代 connecting');
  assert.equal(p.phase, 'connecting');
  assert.equal(p.pendingSessionId, sid3);

  // 第 3 代连上
  deferreds[2].resolve({ sessionId: sid3, width: 1024, height: 768 });
  await c3;
  assert.equal(p.sessionId, sid3);
  assert.equal(p.phase, 'connected');
  assert.ok(p.statTimer, '第 3 代应启动统计计时器');

  // 第 2 代在已连接之后迟到成功：发补偿断开且不得覆盖第 3 代
  deferreds[1].resolve({ sessionId: sid2, width: 800, height: 600 });
  await c2;
  assert.equal(p.sessionId, sid3);
  assert.equal(p.phase, 'connected');
  assert.ok(
    calls.some((c) => c.channel === 'rdp:disconnect' && c.payload.sessionId === sid2),
    '第 2 代迟到成功必须补偿断开',
  );

  // 正常断开：停止统计计时器、取消已调度 RAF、释放帧缓冲
  p.frameQueue = [{ pixels: new Uint8Array(16) }];
  p.frameQueueBytes = 16;
  p.frameRaf = 42;
  p.frameRafKind = 'raf';
  rafQueue.set(42, () => {});
  p.fb = { width: 1024, height: 768 };
  p.fbCtx = {};
  await session.disconnectRdpPane(p);
  assert.equal(p.statTimer, 0, '普通断开必须停掉 netstat 计时器');
  assert.equal(p.frameRaf, 0);
  assert.ok(cancelledRafs.includes(42), '普通断开必须取消挂起 RAF');
  assert.equal(p.frameQueue.length, 0);
  assert.equal(p.frameQueueBytes, 0);
  assert.equal(p.fb, null);
  assert.equal(p.fbCtx, null);
});

test('暂停 RAF 投递 300×256×256 RGB 包:无背板时严格不超字节预算并触发全帧重同步,整帧到达后恢复', () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  let scheduled = 0;
  globalThis.requestAnimationFrame = () => ++scheduled;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const resyncReasons = [];
    const pane = {
      onFrameResync: (_p, reason) => resyncReasons.push(reason),
    };
    let peakBytes = 0;
    for (let i = 0; i < 300; i += 1) {
      queueFramePacket(pane, { pixels: new Uint8Array(256 * 256 * 3) });
      peakBytes = Math.max(peakBytes, pane.frameQueueBytes || 0);
    }
    assert.equal(scheduled, 1, '暂停 RAF 下只应调度一次回调');
    assert.ok(peakBytes <= MAX_FRAME_QUEUE_BYTES, `峰值字节 ${peakBytes} 超出预算 ${MAX_FRAME_QUEUE_BYTES}`);
    assert.equal(pane.frameQueueBytes, 0, '溢出后清空不完整增量队列');
    assert.equal(pane.frameNeedsResync, true, '溢出必须进入等待全帧重同步状态');
    assert.equal(resyncReasons.length, 1, '突发溢出应节流为单次全帧重同步请求');

    // 重同步等待期间继续投递脏块被丢弃，直到 FULL 整帧到达恢复
    assert.equal(queueFramePacket(pane, { kind: FRAME_KIND_DIRTY, pixels: new Uint8Array(64) }), false);
    assert.equal(pane.frameQueue.length, 0);
    const full = { kind: FRAME_KIND_FULL, x: 0, y: 0, width: 4, height: 4, desktopWidth: 4, desktopHeight: 4, rgb: true, pixels: new Uint8Array(4 * 4 * 3) };
    assert.equal(queueFramePacket(pane, full), true);
    assert.equal(pane.frameNeedsResync, false);
    assert.equal(pane.frameQueue.length, 1);
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  }
});

test('暂停 RAF 投递 300×256×256 RGB 脏矩形:有固定背板时原序合入背板,零丢块且像素逐字节一致', () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  const prevDoc = globalThis.document;
  const prevImg = globalThis.ImageData;
  const prevWin = globalThis.window;

  const dw = 512;
  const dh = 512;
  const actualFb = new Uint8ClampedArray(dw * dh * 4);
  const expectedFb = new Uint8ClampedArray(dw * dh * 4);
  const draws = [];
  let rafCallback = null;
  let scheduled = 0;

  globalThis.window = { devicePixelRatio: 1 };
  globalThis.requestAnimationFrame = (fn) => {
    scheduled += 1;
    rafCallback = fn;
    return scheduled;
  };
  globalThis.cancelAnimationFrame = () => { rafCallback = null; };
  globalThis.ImageData = class {
    constructor(data, width, height) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      style: {},
      getContext() {
        return {
          putImageData(image, ox, oy) {
            for (let row = 0; row < image.height; row += 1) {
              const dstOff = ((oy + row) * dw + ox) * 4;
              const srcOff = row * image.width * 4;
              actualFb.set(image.data.subarray(srcOff, srcOff + image.width * 4), dstOff);
            }
          },
        };
      },
    }),
  };

  try {
    const pane = {
      canvas: { width: dw, height: dh, style: {} },
      ctx: {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'high',
        clearRect() {},
        drawImage(...args) { draws.push(args); },
      },
      surface: { getBoundingClientRect: () => ({ width: dw, height: dh }) },
      desktop: { width: dw, height: dh },
      fb: null,
      fbCtx: null,
    };

    // 先贴一帧整图建立背板
    const initRgb = new Uint8Array(dw * dh * 3).fill(10);
    applyFramePacket(pane, {
      kind: FRAME_KIND_FULL, rgb: true, x: 0, y: 0, width: dw, height: dh,
      desktopWidth: dw, desktopHeight: dh, pixels: initRgb,
    });
    for (let i = 0; i < dw * dh; i += 1) {
      expectedFb[i * 4] = 10;
      expectedFb[i * 4 + 1] = 10;
      expectedFb[i * 4 + 2] = 10;
      expectedFb[i * 4 + 3] = 255;
    }
    draws.length = 0;

    // 暂停 RAF 投递 300 个 256×256 RGB 脏矩形（56.25 MiB），预算 1 MiB
    let peakQueueBytes = 0;
    const positions = [[0, 0], [256, 0], [0, 256], [256, 256]];
    for (let i = 0; i < 300; i += 1) {
      const [rx, ry] = positions[i % 4];
      const r = (i * 3) & 0xff;
      const g = (i * 5 + 17) & 0xff;
      const b = (i * 7 + 53) & 0xff;
      const rgb = new Uint8Array(256 * 256 * 3);
      for (let p = 0; p < 256 * 256; p += 1) {
        rgb[p * 3] = r;
        rgb[p * 3 + 1] = g;
        rgb[p * 3 + 2] = b;
      }
      queueFramePacket(pane, {
        kind: FRAME_KIND_DIRTY, rgb: true, x: rx, y: ry, width: 256, height: 256,
        desktopWidth: dw, desktopHeight: dh, pixels: rgb,
      }, { maxQueueBytes: 1024 * 1024 });
      peakQueueBytes = Math.max(peakQueueBytes, pane.frameQueueBytes || 0);
      // 同步写入参考缓冲
      for (let row = 0; row < 256; row += 1) {
        for (let col = 0; col < 256; col += 1) {
          const off = ((ry + row) * dw + (rx + col)) * 4;
          expectedFb[off] = r;
          expectedFb[off + 1] = g;
          expectedFb[off + 2] = b;
          expectedFb[off + 3] = 255;
        }
      }
    }

    assert.equal(scheduled, 1);
    assert.ok(peakQueueBytes <= 1024 * 1024, `队列峰值 ${peakQueueBytes} 不得超过 1 MiB`);
    assert.equal(pane.frameQueueBytes, 0, '进入背板合帧后队列保持 0 字节');
    assert.equal(draws.length, 0, 'RAF 暂停期间不绘可见画布');
    assert.equal(pane.frameResyncCount || 0, 0, '有背板合帧无需重同步');

    // 恢复 RAF：仅一次 drawImage，且背板像素与参考逐字节一致
    rafCallback();
    assert.equal(draws.length, 1, '恢复 RAF 只重绘一次合并包围盒');
    assert.deepEqual(actualFb, expectedFb, '300 个增量矩形合入背板后像素必须完全一致');
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
    globalThis.document = prevDoc;
    globalThis.ImageData = prevImg;
    globalThis.window = prevWin;
  }
});

test('慢解压链容量边界与代次守卫:超出解压前上限触发全帧重同步,旧代迟到回调被丢弃', async () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  let rafScheduled = 0;
  let rafCancelled = 0;
  globalThis.requestAnimationFrame = () => ++rafScheduled;
  globalThis.cancelAnimationFrame = () => { rafCancelled += 1; };

  const makeCompressed = ({ kind = FRAME_KIND_DIRTY, bodyLen = 128 } = {}) => {
    const buf = new Uint8Array(FRAME_HEADER_LEN + bodyLen);
    const view = new DataView(buf.buffer);
    view.setUint32(0, FRAME_MAGIC, true);
    view.setUint16(4, FRAME_VERSION_DEFLATE, true);
    view.setUint16(6, kind, true);
    view.setUint16(12, 2, true);
    view.setUint16(14, 2, true);
    view.setUint16(16, 4, true);
    view.setUint16(18, 4, true);
    return buf;
  };

  try {
    const pane = {};
    const resyncs = [];
    const inflateQueue = [];
    const gen1 = resetFramePipeline(pane, {
      onResync: (_p, reason) => resyncs.push(reason),
    });
    const handler1 = createFrameHandler(pane, {
      generation: gen1,
      maxPreInflateBytes: 300,
      inflate: () => {
        const d = createDeferred();
        inflateQueue.push(d);
        return d.promise;
      },
    });

    // 投递 3 个 120B 压缩脏包：前 2 个在 300B 预算内（1 个在途 + 1 个排队），第 3 个超限触发 resync
    handler1(makeCompressed({ bodyLen: 120 }));
    handler1(makeCompressed({ bodyLen: 120 }));
    assert.ok(getFrameBacklogBytes(pane).preInflateBytes <= 300);
    assert.equal(resyncs.length, 0);

    handler1(makeCompressed({ bodyLen: 120 }));
    assert.equal(resyncs.length, 1);
    assert.equal(resyncs[0], 'inflate-overflow');
    assert.equal(pane.frameNeedsResync, true);
    assert.equal(pane.frameInflateQueue.length, 0);
    assert.ok(getFrameBacklogBytes(pane).preInflateBytes <= 300);

    // 此时旧在途脏包解压完成：因 resyncEpoch 已失效，绝不入队也不推进 frames
    inflateQueue.shift().resolve(new Uint8Array(2 * 2 * 4));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(pane.frames || 0, 0);
    assert.equal(pane.frameQueue.length, 0);

    // 收到压缩整帧 FULL：解除 resync 等待并成功解压入队
    handler1(makeCompressed({ kind: FRAME_KIND_FULL, bodyLen: 100 }));
    assert.equal(pane.frameNeedsResync, false);
    inflateQueue.shift().resolve(new Uint8Array(2 * 2 * 4));
    await pane.frameChain;
    assert.equal(pane.frames, 1);
    assert.equal(pane.frameQueue.length, 1);

    // 新一包开始解压后立刻关闭/销毁管线：取消 RAF、清空队列、释放缓冲，旧解压迟到完成被忽略
    handler1(makeCompressed({ bodyLen: 100 }));
    const staleDeferred = inflateQueue.shift();
    pane.fb = { width: 4, height: 4 };
    pane.fbCtx = {};
    disposeFramePipeline(pane);
    assert.equal(rafCancelled, 1);
    assert.equal(pane.frameRaf, 0);
    assert.equal(pane.frameQueue.length, 0);
    assert.equal(pane.frameInflateQueue.length, 0);
    assert.equal(pane.fb, null);
    assert.equal(pane.fbCtx, null);

    const framesBefore = pane.frames;
    staleDeferred.resolve(new Uint8Array(2 * 2 * 4));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(pane.frames, framesBefore, '关闭后旧代解压回调必须被忽略');
    assert.equal(pane.frameQueue.length, 0);
    assert.equal(pane.frameRaf, 0);
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  }
});

test('大压缩整帧解压期间脏帧超限:保留并绘出在途整帧,同时预约后续全帧补齐丢失脏尾', async () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  let rafCallback = null;
  globalThis.requestAnimationFrame = (fn) => { rafCallback = fn; return 1; };
  globalThis.cancelAnimationFrame = () => { rafCallback = null; };

  const makeCompressed = ({ kind = FRAME_KIND_DIRTY, bodyLen = 128, w = 2, h = 2, dw = 4, dh = 4 } = {}) => {
    const buf = new Uint8Array(FRAME_HEADER_LEN + bodyLen);
    const view = new DataView(buf.buffer);
    view.setUint32(0, FRAME_MAGIC, true);
    view.setUint16(4, FRAME_VERSION_DEFLATE, true);
    view.setUint16(6, kind, true);
    view.setUint16(12, w, true);
    view.setUint16(14, h, true);
    view.setUint16(16, dw, true);
    view.setUint16(18, dh, true);
    return buf;
  };

  try {
    const pane = fakePane();
    const resyncs = [];
    const inflates = [];
    const gen = resetFramePipeline(pane, {
      onResync: (_p, reason) => { resyncs.push(reason); return true; },
    });
    const handler = createFrameHandler(pane, {
      generation: gen,
      maxPreInflateBytes: 300,
      inflate: () => {
        const d = createDeferred();
        inflates.push(d);
        return d.promise;
      },
    });

    // 1) 一个 260B 压缩 FULL 整帧正在解压（接近 300B 上限）
    handler(makeCompressed({ kind: FRAME_KIND_FULL, bodyLen: 260, w: 4, h: 4, dw: 4, dh: 4 }));
    assert.equal(inflates.length, 1);

    // 2) 解压期间陆续到达的脏帧触发 pre-inflate 溢出：绝不能作废在途 FULL
    handler(makeCompressed({ kind: FRAME_KIND_DIRTY, bodyLen: 100 }));
    handler(makeCompressed({ kind: FRAME_KIND_DIRTY, bodyLen: 100 }));
    assert.equal(pane.frameNeedsResync, true);
    assert.equal(resyncs.length, 1);
    assert.equal(resyncs[0], 'inflate-overflow');
    assert.ok(getFrameBacklogBytes(pane).preInflateBytes <= 300);

    // 3) 在途 FULL 解压完成：必须正常入队并绘制建立 pane.fb，且保留 frameNeedsResync=true 等待补帧
    inflates.shift().resolve(new Uint8Array(4 * 4 * 4).fill(200));
    await pane.frameChain;
    assert.equal(pane.frames, 1, '在途整帧必须被应用而非自毁丢弃');
    assert.equal(pane.frameQueue.length, 1);
    rafCallback();
    assert.ok(pane.fb && pane.fb.width === 4 && pane.fb.height === 4, '在途整帧必须建立背板并绘出');
    assert.ok(pane.draws.length >= 1, '可见画布必须绘出整帧而非黑屏活锁');
    assert.equal(pane.frameNeedsResync, true, '丢失过脏尾，需保持重同步态直到下一张干净整帧');

    // 4) 节流期过后若脏帧继续到达，应重试触发 resync（绝不永久卡死）
    pane.lastFrameResyncAt = 0;
    handler(makeCompressed({ kind: FRAME_KIND_DIRTY, bodyLen: 50 }));
    assert.equal(resyncs.length, 2);
    assert.equal(resyncs[1], 'awaiting-full-frame');

    // 5) 补发的新 FULL 整帧到达且无脏尾溢出：解除 resync 恢复正常增量流
    handler(makeCompressed({ kind: FRAME_KIND_FULL, bodyLen: 200, w: 4, h: 4, dw: 4, dh: 4 }));
    inflates.shift().resolve(new Uint8Array(4 * 4 * 4).fill(150));
    await pane.frameChain;
    assert.equal(pane.frameNeedsResync, false);
    assert.equal(pane.frames, 2);
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  }
});

test('RDP 建连完成前发生溢流或早期 resync 失败:connect 落地后立即补发 rdp:resync 且节流过期可重试', async () => {
  const connectDeferred = createDeferred();
  let failFirstResync = true;
  const { pane: paneNs, session, pipeline, calls } = await rdpSessionFixture({
    apiImpl: (channel) => {
      if (channel === 'rdp:connect') return connectDeferred.promise;
      if (channel === 'rdp:resync' && failFirstResync) {
        failFirstResync = false;
        return Promise.reject(new Error('session not ready'));
      }
      return Promise.resolve({});
    },
  });
  const p = paneNs.createRdpPaneState({ id: 'h-early-resync', host: '10.0.0.9' });
  const connecting = session.connectRdpPane(p);
  const preSid = calls.find((c) => c.channel === 'rdp:connect').payload.sessionId;

  // 建连 Promise 尚未落地前帧队列溢流：先用 pendingSessionId 尝试 resync（后端未就绪失败后清除 pending 锁存）
  p.maxFrameQueueBytes = 1024;
  pipeline.queueFramePacket(p, { pixels: new Uint8Array(2048) });
  await Promise.resolve();
  assert.equal(p.frameNeedsResync, true);
  assert.equal(
    calls.filter((c) => c.channel === 'rdp:resync' && c.payload.sessionId === preSid).length,
    1,
  );

  // connect 落地后发现仍处于 frameNeedsResync，必须立刻补发 rdp:resync
  connectDeferred.resolve({ sessionId: preSid, width: 800, height: 600 });
  await connecting;
  assert.equal(
    calls.filter((c) => c.channel === 'rdp:resync' && c.payload.sessionId === preSid).length,
    2,
    'connect 落地后应立即补发 rdp:resync',
  );

  // 节流窗口过后继续收到脏帧：应再次触发 rdp:resync 而非永久冻结
  p.lastFrameResyncAt = 0;
  pipeline.queueFramePacket(p, { kind: FRAME_KIND_DIRTY, pixels: new Uint8Array(64) });
  assert.equal(
    calls.filter((c) => c.channel === 'rdp:resync' && c.payload.sessionId === preSid).length,
    3,
    '节流过期后继续收到脏帧必须能重试 rdp:resync',
  );
  session.disposeRdpPane(p);
});

test('RDP 证书浮层点击取消后立即重连:未决 IPC 落地绝不覆盖新一代连接状态', async () => {
  const connectDeferreds = [];
  const disconnectDeferred = createDeferred();
  const certReplyDeferred = createDeferred();
  const { pane: paneNs, session, state, emit } = await rdpSessionFixture({
    apiImpl: (channel) => {
      if (channel === 'rdp:connect') {
        const d = createDeferred();
        connectDeferreds.push(d);
        return d.promise;
      }
      if (channel === 'rdp:disconnect') return disconnectDeferred.promise;
      if (channel === 'rdp:cert_reply') return certReplyDeferred.promise;
      return Promise.resolve({});
    },
  });

  const hostNode = new FakeNode();
  const p = paneNs.createRdpPaneState({ id: 'h-cert-race', host: '10.0.0.10' });
  p.id = 'p-cert-race';
  p.el = { querySelector: (sel) => (sel === '.rdp-overlay' ? hostNode : null), classList: { contains: () => false } };
  p.surface = new FakeNode();
  state.tabs.set('t1', { panes: new Map([['p-cert-race', p]]) });

  const c1 = session.connectRdpPane(p);
  const sid1 = p.pendingSessionId;
  emit('rdp:cert_confirm', { sessionId: sid1, requestId: 'req-race-1', sha256Hex: 'AA:BB' });
  assert.equal(p.phase, 'cert');

  // 点击证书卡片的「取消」按钮（此时 disconnect / cert_reply 均仍在等待中）
  const cancelBtn = hostNode.children.at(-1).children.at(-1).children[0];
  const cancelClick = cancelBtn.click();
  assert.equal(p.phase, 'idle');

  // 用户在旧取消 IPC 落地前立即点击重连，进入新一代连接并收到新证书
  const c2 = session.connectRdpPane(p);
  const sid2 = p.pendingSessionId;
  assert.notEqual(sid1, sid2);
  emit('rdp:cert_confirm', { sessionId: sid2, requestId: 'req-race-2', sha256Hex: 'CC:DD' });
  assert.equal(p.phase, 'cert');
  assert.equal(p.cert?.requestId, 'req-race-2');

  // 旧取消流程的两个 IPC 此时才 settle：绝不能清空新一代的 phase 或 cert
  disconnectDeferred.resolve({});
  certReplyDeferred.resolve({});
  await cancelClick;
  assert.equal(p.phase, 'cert', '旧取消回调不得覆盖新一代 phase');
  assert.equal(p.cert?.requestId, 'req-race-2', '旧取消回调不得清空新一代 cert');

  connectDeferreds[0].reject(new Error('cancelled'));
  connectDeferreds[1].resolve({ sessionId: sid2, width: 1024, height: 768 });
  await Promise.all([c1, c2]);
  assert.equal(p.phase, 'connected');
  assert.equal(p.sessionId, sid2);
  session.disposeRdpPane(p);
});

test('F-004 expandRgb24:复用 scratch 缓冲零新分配且像素字节完全正确', async () => {
  const { expandRgb24 } = await import('./desktop-pipeline.js');
  const rgb = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 250, 251, 252]);
  const scratch = new Uint8ClampedArray(64);
  const out = expandRgb24(rgb, 2, 2, scratch);
  assert.equal(out.buffer, scratch.buffer, '充足 scratch 时应原地复用同一底层 ArrayBuffer');
  assert.equal(out.length, 16);
  assert.deepEqual([...out], [
    10, 20, 30, 255,
    40, 50, 60, 255,
    70, 80, 90, 255,
    250, 251, 252, 255,
  ]);
  const fresh = expandRgb24(rgb, 2, 2);
  assert.deepEqual([...fresh], [...out], '不传 scratch 时结果应与复用路径一致');
});
