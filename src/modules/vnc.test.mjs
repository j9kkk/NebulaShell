// VNC(macOS 屏幕共享)窗格的纯逻辑契约:
// - X11 KeySym 映射(修饰键/字母/功能键/特殊键)与快捷键序列
// - RFB 指针位掩码与滚轮
// - 方案 A 剪贴板的 Latin-1 校验与本地剪贴板写入
// - 只读 / 未连接时输入出口的拦截
// - 复用 NBFR 帧管线的 VNC 画布:scaleFit(自适应 / 1:1)与 retina(DPR)开关
// Run: node --experimental-vm-modules --test src/modules/vnc.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class FakeCtx {
  constructor(canvas) {
    this.canvas = canvas;
    this.calls = [];
    this.imageSmoothingEnabled = true;
    this.imageSmoothingQuality = 'high';
  }
  clearRect(...args) { this.calls.push(['clearRect', ...args]); }
  drawImage(...args) { this.calls.push(['drawImage', ...args]); }
  putImageData(...args) { this.calls.push(['putImageData', ...args]); }
}

class FakeCanvas {
  constructor() {
    this.width = 1;
    this.height = 1;
    this.style = {};
    this.ctx = new FakeCtx(this);
  }
  getContext() { return this.ctx; }
}

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(c) { this.set.add(c); }
  remove(c) { this.set.delete(c); }
  contains(c) { return this.set.has(c); }
  toggle(c, on) {
    const want = on === undefined ? !this.set.has(c) : !!on;
    if (want) this.set.add(c); else this.set.delete(c);
    return want;
  }
}

class FakeElement {
  constructor() {
    this.className = '';
    this.classList = new FakeClassList();
    this.dataset = {};
    this.style = {};
    this.events = {};
    this.children = [];
    this.innerHTML = '';
    this.textContent = '';
    this.disabled = false;
  }
  addEventListener(type, fn) { (this.events[type] ||= []).push(fn); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 420, height: 300 }; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  appendChild(child) { this.children.push(child); return child; }
  setAttribute() {}
  focus() { this.focused = true; }
}

async function fixture() {
  const calls = [];
  const toasts = [];
  const copies = [];
  const ctxMenu = [];
  const state = { tabs: new Map(), activeTabId: null, activeId: null, hosts: [] };
  const $ = () => new FakeElement();
  const windowStub = { devicePixelRatio: 2, nebula: { on() {}, invoke: null } };
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    document: { createElement: (tag) => (tag === 'canvas' ? new FakeCanvas() : new FakeElement()) },
    navigator: { clipboard: { readText: async () => 'from-local' } },
    ImageData: class ImageData {
      constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
    },
    requestAnimationFrame: (fn) => { fn(); return 1; },
    window: windowStub,
  });
  const core = {
    $,
    state,
    api: (channel, payload) => {
      calls.push({ channel, payload });
      return Promise.resolve({});
    },
    copyText: (text) => { copies.push(text); return Promise.resolve(true); },
    parseFpError: (e) => e,
    stripFpMark: (s) => s,
    showCtxMenu: (x, y, items) => { ctxMenu.push({ x, y, items }); },
    toast: (msg, type) => { toasts.push({ msg, type }); },
  };
  const synthetic = (exports) =>
    new vm.SyntheticModule(
      Object.keys(exports),
      function () { for (const [name, value] of Object.entries(exports)) this.setExport(name, value); },
      { context }
    );
  const modules = new Map([
    ['./core.js', synthetic(core)],
    ['../shared/icons.js', synthetic({ icon: () => '<svg></svg>' })],
    ['./vnc.js', new vm.SourceTextModule(await readFile(new URL('./vnc.js', import.meta.url), 'utf8'), { context })],
    ['./rdp.js', new vm.SourceTextModule(await readFile(new URL('./rdp.js', import.meta.url), 'utf8'), { context })],
  ]);
  for (const spec of ['./vnc.js']) {
    const mod = modules.get(spec);
    await mod.link((specifier) => modules.get(specifier));
    await mod.evaluate();
  }
  return { vnc: modules.get('./vnc.js').namespace, rdp: modules.get('./rdp.js').namespace, calls, toasts, copies, ctxMenu, state, windowStub };
}

const keyEvent = (code, key, extra = {}) => ({ code, key, preventDefault() {}, ...extra });

test('X11 KeySym:修饰键/特殊键固定表(Meta=⌘ 0xFFE7/0xFFE8)', async () => {
  const { vnc } = await fixture();
  assert.equal(vnc.KEYSYMS.MetaLeft, 0xffe7);
  assert.equal(vnc.KEYSYMS.MetaRight, 0xffe8);
  assert.equal(vnc.keysymForCode('ShiftLeft'), 0xffe1);
  assert.equal(vnc.keysymForCode('ShiftRight'), 0xffe2);
  assert.equal(vnc.keysymForCode('ControlLeft'), 0xffe3);
  assert.equal(vnc.keysymForCode('AltLeft'), 0xffe9);
  assert.equal(vnc.keysymForCode('AltRight'), 0xffea);
  assert.equal(vnc.keysymForCode('CapsLock'), 0xffe5);
  assert.equal(vnc.keysymForCode('Escape'), 0xff1b);
  assert.equal(vnc.keysymForCode('Tab'), 0xff09);
  assert.equal(vnc.keysymForCode('Enter'), 0xff0d);
  assert.equal(vnc.keysymForCode('Backspace'), 0xff08);
  assert.equal(vnc.keysymForCode('Delete'), 0xffff);
  assert.equal(vnc.keysymForCode('ArrowLeft'), 0xff51);
  assert.equal(vnc.keysymForCode('ArrowUp'), 0xff52);
  assert.equal(vnc.keysymForCode('ArrowRight'), 0xff53);
  assert.equal(vnc.keysymForCode('ArrowDown'), 0xff54);
  assert.equal(vnc.keysymForCode('F1'), 0xffbe);
  assert.equal(vnc.keysymForCode('F12'), 0xffc9);
  assert.equal(vnc.keysymForCode('Numpad5'), 0xffb5);
  assert.equal(vnc.keysymForCode('KeyA'), null, '字母不走固定表');
});

test('X11 KeySym:可打印字符取 event.key 码,输入法合成时按物理键位兜底', async () => {
  const { vnc } = await fixture();
  assert.equal(vnc.keysymForEvent(keyEvent('KeyA', 'a')), 0x61);
  assert.equal(vnc.keysymForEvent(keyEvent('KeyA', 'A', { shiftKey: true })), 0x41);
  assert.equal(vnc.keysymForEvent(keyEvent('Digit1', '1')), 0x31);
  assert.equal(vnc.keysymForEvent(keyEvent('Digit1', '!', { shiftKey: true })), 0x21);
  assert.equal(vnc.keysymForEvent(keyEvent('Space', ' ')), 0x20);
  assert.equal(vnc.keysymForEvent(keyEvent('KeyE', 'é')), 0xe9, 'Latin-1 可打印字符原样送');
  assert.equal(vnc.keysymForEvent(keyEvent('KeyA', 'Process')), 0x61, 'IME 合成:按 code 兜底 a');
  assert.equal(vnc.keysymForEvent(keyEvent('Digit9', 'Unidentified')), 0x39, 'IME 合成:按 code 兜底 9');
  assert.equal(vnc.keysymForEvent(keyEvent('Minus', '中')), 0x2d, '中文标点:按物理键位兜底 -');
  assert.equal(vnc.keysymForEvent(keyEvent('MetaLeft', 'Meta')), 0xffe7);
  assert.equal(vnc.keysymForEvent(keyEvent('F5', 'F5')), 0xffc2);
  assert.equal(vnc.keysymForEvent(keyEvent('UnknownCode', '）')), null, '无法映射的键不发');
});

test('RFB 指针:左中右位掩码 1/2/4,滚轮上下 8/16', async () => {
  const { vnc } = await fixture();
  assert.equal(vnc.vncButtonBit(0), 1);
  assert.equal(vnc.vncButtonBit(1), 2);
  assert.equal(vnc.vncButtonBit(2), 4);
  assert.equal(vnc.vncButtonBit(3), 0);
  assert.equal(vnc.vncWheelBit(-100), 8);
  assert.equal(vnc.vncWheelBit(120), 16);
  assert.equal(vnc.vncWheelBit(0), 0);
});

test('macOS 快捷键菜单:⌘Space / ⌘C / ⌘V / ⌃⌘Q,按下顺序与抬起逆序', async () => {
  const { vnc, calls } = await fixture();
  const hints = vnc.MAC_VNC_SHORTCUTS.map((s) => s.hint);
  for (const want of ['⌘ + Space', '⌘ + C', '⌘ + V', '⌃ + ⌘ + Q']) {
    assert.ok(hints.includes(want), `缺少快捷键 ${want}`);
  }
  const copy = vnc.findVncShortcut('copy');
  assert.equal(JSON.stringify(vnc.shortcutKeyEvents(copy)), JSON.stringify([
    { kind: 'key', keysym: 0xffe7, down: true },
    { kind: 'key', keysym: 0x63, down: true },
    { kind: 'key', keysym: 0x63, down: false },
    { kind: 'key', keysym: 0xffe7, down: false },
  ]));
  const lock = vnc.findVncShortcut('lock');
  const events = vnc.shortcutKeyEvents(lock);
  assert.equal(events.length, 6);
  assert.equal(events[0].keysym, 0xffe3, '⌃ 先按下');
  assert.equal(events[1].keysym, 0xffe7, '⌘ 再按下');
  assert.equal(events[2].keysym, 0x71, '主键最后按下');
  assert.equal(events[5].keysym, 0xffe3, '⌃ 最后抬起');

  // sendVncShortcut:按 sequence 逐条投递 vnc:input
  const pane = vnc.createVncPaneState({ id: 'h1', name: 'Mac', host: 'mac.local', port: '5900' });
  pane.sessionId = 's1';
  assert.equal(vnc.sendVncShortcut(pane, 'copy'), true);
  const sent = calls.filter((c) => c.channel === 'vnc:input').map((c) => c.payload.input);
  assert.equal(sent.length, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0])), { kind: 'key', keysym: 0xffe7, down: true });
  assert.deepEqual(JSON.parse(JSON.stringify(sent[1])), { kind: 'key', keysym: 0x63, down: true });
});

test('窗格状态:view 开关取主机字段(默认 true),readOnly 取 vncViewOnly', async () => {
  const { vnc } = await fixture();
  const a = vnc.createVncPaneState({ id: 'h1', host: 'm.local' });
  assert.equal(a.kind, 'vnc');
  assert.equal(a.view.scaleFit, true);
  assert.equal(a.view.retina, true);
  assert.equal(a.readOnly, false);
  const b = vnc.createVncPaneState({ id: 'h2', host: 'm.local', vncScaleFit: false, vncRetina: false, vncViewOnly: true, vncClipboard: false, vncSshTunnel: true });
  assert.equal(b.view.scaleFit, false);
  assert.equal(b.view.retina, false);
  assert.equal(b.readOnly, true);
  assert.equal(vnc.vncClipboardEnabled(b), false);
  assert.match(vnc.vncChainText(b), /SSH 隧道/);
  const c = vnc.createVncPaneState({ id: 'h3', host: 'm.local', port: '5901', username: 'macos' });
  assert.match(vnc.vncChainText(c), /直连/);
  assert.match(vnc.vncChainText(c), /m\.local:5901/);
  assert.match(vnc.vncChainText(c), /ARD/);
  assert.equal(vnc.vncPaneTitle(a), 'm.local');
});

test('只读拦截:readOnly 下键鼠 / 剪贴板 / 快捷键全部不向后端发', async () => {
  const { vnc, calls } = await fixture();
  const pane = vnc.createVncPaneState({ id: 'h1', host: 'm.local', vncViewOnly: true });
  pane.sessionId = 's1';
  assert.equal(vnc.vncInput(pane, { kind: 'pointer', x: 1, y: 2, buttonMask: 1 }), false);
  assert.equal(vnc.sendVncKey(pane, keyEvent('KeyA', 'a'), true), 0x61);
  assert.equal(vnc.sendVncShortcut(pane, 'copy'), false);
  assert.equal(vnc.sendVncClipboard(pane, 'hello'), false);
  assert.equal(calls.filter((c) => c.channel === 'vnc:input').length, 0);
  assert.equal(pane.pressedKeys.size, 0, '只读下不记录按下键');

  // 解除只读后同一出口立刻放行
  vnc.setVncReadOnly(pane, false);
  assert.equal(vnc.sendVncKey(pane, keyEvent('KeyA', 'a'), true), 0x61);
  assert.equal(vnc.vncInput(pane, { kind: 'pointer', x: 3, y: 4, buttonMask: 1 }), true);
  const sent = calls.filter((c) => c.channel === 'vnc:input');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].payload.input.kind, 'key');
  assert.equal(sent[0].payload.input.keysym, 0x61);
  assert.equal(sent[1].payload.input.buttonMask, 1);

  // 未连接(sessionId=null)也拦截
  pane.sessionId = null;
  assert.equal(vnc.vncInput(pane, { kind: 'pointer', x: 0, y: 0, buttonMask: 0 }), false);

  // 切回只读时释放已按下的键
  pane.sessionId = 's2';
  pane.pressedKeys.clear();
  vnc.sendVncKey(pane, keyEvent('MetaLeft', 'Meta'), true);
  assert.equal(pane.pressedKeys.size, 1);
  vnc.setVncReadOnly(pane, true);
  assert.equal(pane.pressedKeys.size, 0);
  const last = calls.filter((c) => c.channel === 'vnc:input').at(-1).payload.input;
  assert.equal(last.keysym, 0xffe7);
  assert.equal(last.down, false);
});

test('方案 A 剪贴板:ASCII / Latin-1 放行,非 Latin-1 温和提示且不发送', async () => {
  const { vnc, calls, toasts, copies } = await fixture();
  assert.equal(vnc.hasNonLatin1('hello 123 -_~'), false);
  assert.equal(vnc.hasNonLatin1('café ±'), false, 'Latin-1 区间可传');
  assert.equal(vnc.hasNonLatin1('中文'), true);
  assert.equal(vnc.hasNonLatin1('emoji 😀'), true);

  const pane = vnc.createVncPaneState({ id: 'h1', host: 'm.local' });
  pane.sessionId = 's1';
  assert.equal(vnc.sendVncClipboard(pane, 'clip-payload'), true);
  const sentClip = calls.filter((c) => c.channel === 'vnc:input' && c.payload.input.kind === 'clipboard');
  assert.equal(sentClip.length, 1);
  assert.equal(sentClip[0].payload.sessionId, 's1');
  assert.equal(sentClip[0].payload.input.text, 'clip-payload');

  const before = calls.length;
  assert.equal(vnc.sendVncClipboard(pane, '中文内容'), false);
  assert.equal(calls.length, before, '非 Latin-1 不发出 vnc:input');
  assert.equal(toasts.at(-1).type, 'warn');
  assert.match(toasts.at(-1).msg, /ASCII \/ Latin-1/);

  // 远端 → 本地:开启剪贴板才写入本地
  assert.equal(vnc.applyVncClipboardText(pane, 'from-remote'), true);
  assert.equal(vnc.applyVncClipboardText(pane, 'from-remote-2'), true);
  assert.equal(copies.length, 2);
  assert.equal(copies[0], 'from-remote');
  const off = vnc.createVncPaneState({ id: 'h2', host: 'm.local', vncClipboard: false });
  assert.equal(vnc.applyVncClipboardText(off, 'should-skip'), false);
  assert.equal(vnc.sendVncClipboard(off, 'should-skip'), false);

  // ⌘V 上行:本地剪贴板读回后经 RFB 发送
  const pane2 = vnc.createVncPaneState({ id: 'h3', host: 'm.local' });
  pane2.sessionId = 's2';
  assert.equal(await vnc.syncVncClipboardFromLocal(pane2), true);
  const lastClip = calls.filter((c) => c.channel === 'vnc:input' && c.payload.input.kind === 'clipboard').at(-1);
  assert.equal(lastClip.payload.input.text, 'from-local');
});

/* ---------------- NBFR 帧渲染(VNC 复用 rdp.js 管线) ---------------- */

function rgbaPacket({ x = 0, y = 0, w = 2, h = 2, dw = 4, dh = 4, kind = 1, pixels = null, rgb = false } = {}) {
  const rdp = globalThis.__vncRdp;
  const bpp = rgb ? 3 : 4;
  const buf = new Uint8Array(rdp.FRAME_HEADER_LEN + w * h * bpp);
  const view = new DataView(buf.buffer);
  view.setUint32(0, rdp.FRAME_MAGIC, true);
  view.setUint16(4, rgb ? rdp.FRAME_VERSION_RGB24 : 1, true);
  view.setUint16(6, kind, true);
  view.setUint16(8, x, true);
  view.setUint16(10, y, true);
  view.setUint16(12, w, true);
  view.setUint16(14, h, true);
  view.setUint16(16, dw, true);
  view.setUint16(18, dh, true);
  if (pixels) buf.set(pixels, rdp.FRAME_HEADER_LEN);
  return buf;
}

function wireCanvas(pane, { rectW = 420, rectH = 300 } = {}) {
  pane.surface = new FakeElement();
  pane.surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: rectW, height: rectH });
  pane.canvas = new FakeCanvas();
  pane.ctx = pane.canvas.ctx;
}

test('NBFR 帧渲染:VNC 窗格复用 rdp.js 的解码与合成,离屏缓冲按桌面尺寸建立', async () => {
  const { vnc, rdp, windowStub } = await fixture();
  globalThis.__vncRdp = rdp;
  const pane = vnc.createVncPaneState({ id: 'h1', host: 'm.local' });
  wireCanvas(pane, { rectW: 420, rectH: 300 });
  const packet = rdp.decodeFramePacket(rgbaPacket({ w: 4, h: 4, dw: 4, dh: 4, kind: rdp.FRAME_KIND_FULL }));
  rdp.compositePackets(pane, [packet]);
  assert.equal(pane.fb.width, 4);
  assert.equal(pane.fb.height, 4);
  assert.equal(pane.desktop.width, 4);
  // 视觉画布按 DPR(2) 放大,且 fit 后居中无拉伸
  assert.equal(pane.canvas.width, 840);
  assert.equal(pane.canvas.height, 600);
  const fit = rdp.fitRect(pane);
  assert.equal(fit.scale, 150);
  assert.equal(fit.ox, (840 - 4 * 150) / 2);
  const drew = pane.ctx.calls.filter((c) => c[0] === 'drawImage');
  assert.ok(drew.length >= 1);
  // retina=false → 按 1 倍渲染
  const low = vnc.createVncPaneState({ id: 'h2', host: 'm.local', vncRetina: false });
  wireCanvas(low, { rectW: 420, rectH: 300 });
  rdp.compositePackets(low, [rdp.decodeFramePacket(rgbaPacket({ w: 4, h: 4, dw: 4, dh: 4, kind: rdp.FRAME_KIND_FULL }))]);
  assert.equal(low.canvas.width, 420);
  assert.equal(low.canvas.height, 300);
  assert.equal(windowStub.devicePixelRatio, 2);
});

test('NBFR 帧渲染:关闭自适应缩放(scaleFit=false)时 1:1 撑开画布,surface 可滚动', async () => {
  const { vnc, rdp } = await fixture();
  globalThis.__vncRdp = rdp;
  const pane = vnc.createVncPaneState({ id: 'h1', host: 'm.local', vncScaleFit: false });
  wireCanvas(pane, { rectW: 420, rectH: 300 });
  const packet = rdp.decodeFramePacket(rgbaPacket({ w: 4, h: 4, dw: 4, dh: 4, kind: rdp.FRAME_KIND_FULL }));
  rdp.compositePackets(pane, [packet]);
  assert.equal(pane.canvas.width, 8, '4px 桌面 × DPR 2');
  assert.equal(pane.canvas.height, 8);
  assert.equal(pane.canvas.style.width, '4px');
  assert.equal(pane.surface.classList.contains('is-native'), true);
  const fit = rdp.fitRect(pane);
  assert.equal(fit.scale, 2);
  assert.equal(fit.ox, 0);
  assert.equal(fit.oy, 0);
});
