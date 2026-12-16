// RDP 输入:XT Set 1 扫描码映射、鼠标/滚轮与窗格键鼠事件转发。

import { api } from '../core.js';
import { bindDesktopPointer, fitRect } from '../desktop-pipeline.js';

const SCANCODES = {
  Escape: 0x01,
  Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06,
  Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b,
  Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f,
  KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14,
  KeyY: 0x15, KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19,
  BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c, ControlLeft: 0x1d,
  KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22,
  KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26,
  Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a,
  Backslash: 0x2b, KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f,
  KeyB: 0x30, KeyN: 0x31, KeyM: 0x32, Comma: 0x33, Period: 0x34,
  Slash: 0x35, ShiftRight: 0x36, NumpadMultiply: 0x37, AltLeft: 0x38,
  Space: 0x39, CapsLock: 0x3a,
  F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40,
  F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44,
  NumLock: 0x45, ScrollLock: 0x46,
  Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4a,
  Numpad4: 0x4b, Numpad5: 0x4c, Numpad6: 0x4d, NumpadAdd: 0x4e,
  Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51, Numpad0: 0x52,
  NumpadDecimal: 0x53, IntlBackslash: 0x56, F11: 0x57, F12: 0x58,
  NumpadEnter: 0xe01c, ControlRight: 0xe01d, NumpadDivide: 0xe035,
  PrintScreen: 0xe037, AltRight: 0xe038,
  Home: 0xe047, ArrowUp: 0xe048, PageUp: 0xe049, ArrowLeft: 0xe04b,
  ArrowRight: 0xe04d, End: 0xe04f, ArrowDown: 0xe050, PageDown: 0xe051,
  Insert: 0xe052, Delete: 0xe053,
  MetaLeft: 0xe05b, MetaRight: 0xe05c, ContextMenu: 0xe05d,
};

/// KeyboardEvent.code → XT 扫描码;未知按键返回 null(调用方再试 unicode 通道)。
export function scancodeFor(code) {
  const value = SCANCODES[code];
  return typeof value === 'number' ? value : null;
}

/// DOM 的 button 编号 → RDP 按钮编号(3 = 后退键、4 = 前进键,对应 X1 / X2)。
export function rdpMouseButton(button) {
  if (button === 3) return 8;
  if (button === 4) return 9;
  return button;
}

/// 滚轮像素增量 → RDP 的 120 单位步进。DOM 一次滚动常见 ±100px,
/// 累积到阈值才发一档,避免每个 wheel 事件都触发远端滚动。
export function wheelSteps(acc) {
  if (acc <= -100) return 120;
  if (acc >= 100) return -120;
  return 0;
}

/* ---------------- 窗格状态 ---------------- */

function rdpInput(pane, input) {
  if (!pane.sessionId || pane.readOnly) return;
  api('rdp:input', { sessionId: pane.sessionId, input }).catch(() => {});
}

/// 把视口坐标换算成远端桌面坐标(clamp 到桌面范围)。
function desktopPoint(pane, event) {
  const rect = pane.canvas?.getBoundingClientRect?.();
  const dw = pane.desktop.width, dh = pane.desktop.height;
  if (!rect || !dw || !dh) return { x: 0, y: 0 };
  // 先换到画布内部坐标,再按等比适应(P4 留边)反算回远端像素,否则点得越靠右偏得越多
  const canvasX = (event.clientX - rect.left) * (pane.canvas.width / Math.max(1, rect.width));
  const canvasY = (event.clientY - rect.top) * (pane.canvas.height / Math.max(1, rect.height));
  const { scale, ox, oy } = fitRect(pane);
  const x = Math.min(dw - 1, Math.max(0, Math.floor((canvasX - ox) / scale)));
  const y = Math.min(dh - 1, Math.max(0, Math.floor((canvasY - oy) / scale)));
  return { x, y };
}

export function bindRdpInput(pane) {
  const surface = pane.surface;
  if (!surface) return;
  let frame = 0;
  const flushMove = () => {
    frame = 0;
    rdpInput(pane, { kind: 'mouse_move', x: pane.lastPos.x, y: pane.lastPos.y });
  };
  surface.addEventListener('mousedown', (event) => {
    event.preventDefault();
    surface.focus();
    const point = desktopPoint(pane, event);
    pane.lastPos = point;
    if (surface.setPointerCapture) {
      try { surface.setPointerCapture(event.pointerId ?? 0); } catch { /* 合成事件没有 pointerId */ }
    }
    rdpInput(pane, { kind: 'mouse_button', button: rdpMouseButton(event.button), pressed: true, x: point.x, y: point.y });
  });
  surface.addEventListener('mouseup', (event) => {
    const point = desktopPoint(pane, event);
    pane.lastPos = point;
    rdpInput(pane, { kind: 'mouse_button', button: rdpMouseButton(event.button), pressed: false, x: point.x, y: point.y });
  });
  surface.addEventListener('mousemove', (event) => {
    pane.lastPos = desktopPoint(pane, event);
    if (!frame) frame = requestAnimationFrame(flushMove);
  });
  surface.addEventListener('contextmenu', (event) => event.preventDefault());
  surface.addEventListener('wheel', (event) => {
    event.preventDefault();
    pane.wheelAcc += event.deltaY;
    const steps = wheelSteps(pane.wheelAcc);
    if (!steps) return;
    pane.wheelAcc = 0;
    rdpInput(pane, { kind: 'wheel', vertical: true, delta: steps });
  }, { passive: false });

  surface.addEventListener('keydown', (event) => {
    if (event.metaKey && event.key === 'Tab') return; // ⌘Tab 留给系统
    const code = event.code;
    const scancode = scancodeFor(code);
    if (scancode !== null) {
      event.preventDefault();
      rdpInput(pane, { kind: 'scancode', code: scancode, pressed: true });
      return;
    }
    if (!hasCommandModifier(event) && event.key && event.key.length === 1) {
      event.preventDefault();
      rdpInput(pane, { kind: 'unicode', ch: event.key, pressed: true });
    }
  });
  surface.addEventListener('keyup', (event) => {
    const scancode = scancodeFor(event.code);
    if (scancode !== null) {
      event.preventDefault();
      rdpInput(pane, { kind: 'scancode', code: scancode, pressed: false });
      return;
    }
    if (!hasCommandModifier(event) && event.key && event.key.length === 1) {
      event.preventDefault();
      rdpInput(pane, { kind: 'unicode', ch: event.key, pressed: false });
    }
  });
  surface.addEventListener('blur', () => {
    // 失焦释放所有按键:否则远端 Ctrl/Alt 会卡住(macOS 切窗口尤其明显)
    if (pane.sessionId && !pane.readOnly) api('rdp:input', { sessionId: pane.sessionId, input: { kind: 'release_all' } }).catch(() => {});
  });
}

function hasCommandModifier(event) {
  return !!(event.ctrlKey || event.altKey || event.metaKey);
}

/* ---------------- 帧绘制 ---------------- */
