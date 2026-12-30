// 共享底座：DOM 查询、IPC 封装、平台/快捷键、通用 toast 与剪贴板。
import { isAppModifier as matchAppModifier } from '../interaction.js';
import { icon } from '../../shared/icons.js';
import { state } from './state.js';
import { runExitTransition } from './motion.js';

export const $ = (s) => document.querySelector(s);

export async function api(channel, payload) {
  if (channel === 'ssh:write') {
    const session = state.sessions.get(payload?.sessionId);
    if (session?.readOnly) throw new Error('会话处于只读模式');
  }
  const r = await window.nebula.invoke(channel, payload);
  if (!r || r.ok !== true) throw new Error((r && r.error) || channel + ' 调用失败');
  return r.data;
}

// 指纹变更:后端在连接错误里附加可机读标记 [NB-FP host:port|旧指纹|新指纹]。
// 错误通道是纯字符串(见 commands.rs err_msg;跳板链还会套"跳板 X 失败:"前缀),
// 故按标记检索。放在 core 是因为不只连接流程要看它 —— 批量执行的错误列也会
// 原样展示后端错误串,不清理就会把标记漏给用户。
export const FP_MARK = /\[NB-FP ([^|\]]+)\|([^|\]]+)\|([^|\]]+)\]/;

/// 解析指纹变更标记;非指纹错误返回 null(调用方按普通错误处理)。
export function parseFpError(msg) {
  const m = FP_MARK.exec(String(msg || ''));
  if (!m) return null;
  return { key: m[1], stored: m[2], current: m[3], clean: String(msg).replace(FP_MARK, '').trim() };
}

/// 展示用:剥掉可机读标记,只留人话(无标记时原样返回)。
export function stripFpMark(msg) {
  return String(msg || '').replace(FP_MARK, '').trim();
}

/* ---------------- 平台与快捷键提示 ----------------
   界面上的快捷键提示必须按运行平台显示:macOS 用 ⌘/⇧/⌥,Windows 与 Linux
   用 Ctrl/Shift/Alt。此前标题里写死 ⌘,在 Windows/Linux 上与实际可用按键
   (Ctrl)不符 —— 功能本身没问题(见 entry.js 的 mod = metaKey||ctrlKey),
   错的是"提示"。
   平台取自 preload/shim 注入的 window.nebula.platform(userAgent 推导),
   取不到时退回 UA 嗅探,保证在浏览器里调试也不显示错。 */
export const PLATFORM = (() => {
  const p = (typeof window !== 'undefined' && window.nebula && window.nebula.platform) || '';
  if (p) return p;
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  if (/Mac|iPhone|iPad/i.test(ua)) return 'darwin';
  if (/Win/i.test(ua)) return 'windows';
  return 'linux';
})();

export const IS_MAC = PLATFORM === 'darwin';
export const isAppModifier = (event) => matchAppModifier(event, PLATFORM);

const MAC_KEY = { mod: '⌘', cmd: '⌘', meta: '⌘', ctrl: '⌃', shift: '⇧', alt: '⌥', enter: '↵', tab: '⇥', space: 'Space', esc: 'Esc' };
const PC_KEY = { mod: 'Ctrl', cmd: 'Win', meta: 'Win', ctrl: 'Ctrl', shift: 'Shift', alt: 'Alt', enter: 'Enter', tab: 'Tab', space: 'Space', esc: 'Esc' };

/// 修饰键的显示顺序(与 spec 的书写顺序无关):macOS 惯例 ⌘ ⌃ ⌥ ⇧,
/// Windows/Linux 惯例 Ctrl Shift Alt Win。spec 里写 'alt+cmd+B' 也渲染成 ⌘⌥B。
const MAC_MOD_ORDER = { cmd: 0, mod: 0, meta: 0, ctrl: 1, alt: 2, shift: 3 };
const PC_MOD_ORDER = { ctrl: 0, mod: 0, shift: 1, alt: 2, cmd: 3, meta: 3 };

/// 把规范化的快捷键写法('mod+shift+D')渲染成当前平台的显示形式。
/// macOS 惯例是不加连接符(⌘⇧D),Windows/Linux 用 +(Ctrl+Shift+D)。
/// 范围写法 'cmd+1..9' 渲染成两端式 '⌘1…⌘9'(菜单不支持范围键,由页面分发)。
export function accel(spec) {
  const parts = String(spec || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  const table = IS_MAC ? MAC_KEY : PC_KEY;
  const order = IS_MAC ? MAC_MOD_ORDER : PC_MOD_ORDER;
  const mods = [];
  let key = '';
  for (const part of parts) {
    const k = part.toLowerCase();
    if (order[k] !== undefined) mods.push(k);
    else key = part;
  }
  mods.sort((a, b) => order[a] - order[b]);
  const render = (name) => {
    const label = table[name.toLowerCase()] || (name.length === 1 ? name.toUpperCase() : name);
    const out = [...mods.map((m) => table[m]), label];
    return IS_MAC ? out.join('') : out.join('+');
  };
  if (key === '1..9') return `${render('1')}…${render('9')}`;
  return key ? render(key) : mods.map((m) => table[m]).join(IS_MAC ? '' : '+');
}

/// 按平台重写带快捷键的元素标题。
/// 约定:data-title 是文案模板(%1/%2 是占位符),data-accel 用 | 分隔多个快捷键
/// (顺序与占位符一一对应)。data-accel 的取值优先写 keymap 动作名(如
/// 'term.copy',自定义键位生效),也兼容裸 spec(如 'mod+T');动作名解析
/// 由 keymap.accelSpec 提供,这里延迟取用避免 core↔keymap 循环依赖。
/// 用属性而不是在 JS 里写死,是为了让"文案和快捷键"就留在标记旁边 ——
/// 加一个按钮时不必再来改这里。
export function applyAccelTitles(root = document) {
  // 惰性 import 不可用(同步函数),用模块注册:entry.js boot 时注入。
  const resolve = applyAccelTitles._accelSpec || ((s) => accel(s));
  for (const el of root.querySelectorAll('[data-accel]')) {
    const specs = String(el.dataset.accel).split('|').map((s) => resolve(s.trim()));
    let title = el.dataset.title || '';
    specs.forEach((k, i) => { title = title.split('%' + (i + 1)).join(k); });
    el.title = title;
    // data-accel-text:把解析出的键位写进元素文本(徽章类提示用),否则空
    // kbd 会渲染成一个空心小条。放在这里随自定义键位每次重写。
    // 没有 data-title 模板时,title 补成完整键位 —— 徽章在窄宽度下会被
    // 省略(如 Ctrl+Shift+Alt+...),悬停要能看到完整组合。
    if (el.hasAttribute('data-accel-text')) {
      el.textContent = specs.filter(Boolean).join(' / ');
      if (!title) el.title = el.textContent;
    }
  }
}


/* ---------------- 通用 UI ---------------- */

/// 通知图标按类型区分;长消息(如具体失败原因)自动换行完整展示。
const TOAST_ICONS = { success: 'checkCircle', error: 'xCircle', warn: 'alert', info: 'info' };

/// opts.action = { label, run }:提示里带一个按钮(如「在文件夹中显示」),点了即关闭提示;
/// 默认停留按严重度分级:带按钮 10s、error 7s、warn 5.5s、其余(info/success) 4s,opts.duration 可改。
/// 悬停或键盘聚焦期间暂停自动关闭与倒计时,移开后按剩余时间(至少 800ms 宽容)续跑。
/// opts.countdown = true:同时渲染「10s」倒计时,让撤销窗口的剩余时间可见(仅 action 场景用)。
export function toast(msg, type = '', opts = {}) {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  const iconEl = document.createElement('span');
  iconEl.className = 'toast-icon';
  iconEl.innerHTML = icon(TOAST_ICONS[type] || 'info');
  const body = document.createElement('span');
  body.className = 'toast-body';
  body.textContent = msg;
  el.appendChild(iconEl); el.appendChild(body);
  const action = opts?.action;
  const defaultDuration = action ? 10000 : (type === 'error' ? 7000 : type === 'warn' ? 5500 : 4000);
  const total = opts?.duration ?? defaultDuration;
  const RESUME_MIN_MS = 800;
  let timer = null;
  let autoTimer = null;
  let closed = false;
  let paused = false;
  let remaining = total;
  let startedAt = Date.now();
  let countEl = null;
  let leftSecs = Math.round(total / 1000);

  const clearTimers = () => {
    if (timer) { clearInterval(timer); timer = null; }
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimers();
    runExitTransition(el, 'is-closing', () => {
      el.remove();
    });
  };
  const startCountdown = () => {
    if (!countEl || timer) return;
    timer = setInterval(() => {
      leftSecs -= 1;
      if (leftSecs <= 0) { close(); return; }
      countEl.textContent = `${leftSecs}s`;
    }, 1000);
  };
  const scheduleAuto = (ms) => {
    startedAt = Date.now();
    remaining = ms;
    autoTimer = setTimeout(close, ms);
    startCountdown();
  };
  const pause = () => {
    if (closed || paused) return;
    paused = true;
    remaining = Math.max(0, remaining - Math.max(0, Date.now() - startedAt));
    clearTimers();
    if (el.dataset) el.dataset.paused = 'true';
  };
  const resume = () => {
    if (closed || !paused) return;
    paused = false;
    if (el.dataset) delete el.dataset.paused;
    scheduleAuto(Math.max(remaining, RESUME_MIN_MS));
  };

  if (opts?.countdown && total >= 1000) {
    countEl = document.createElement('span');
    countEl.className = 'toast-count';
    countEl.textContent = `${leftSecs}s`;
    el.appendChild(countEl);
  }
  if (action?.label && typeof action.run === 'function') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast-action';
    button.textContent = action.label;
    button.addEventListener('click', () => {
      close();
      Promise.resolve().then(action.run).catch((e) => toast(e?.message || String(e), 'error'));
    });
    el.appendChild(button);
  }
  el.addEventListener?.('pointerenter', pause);
  el.addEventListener?.('pointerleave', resume);
  el.addEventListener?.('focusin', pause);
  el.addEventListener?.('focusout', (ev) => {
    if (ev?.relatedTarget && el.contains?.(ev.relatedTarget)) return;
    resume();
  });
  $('#toasts').appendChild(el);
  scheduleAuto(total);
}

/// 复制文本到剪贴板:优先 async Clipboard API,被拒时退回 execCommand('copy')。
/// WebView2 下 writeText 会因 webview 失焦/激活态丢失抛 NotAllowedError ——
/// 此前各调用点 .catch(() => {}) 把失败静默吞掉,剪贴板残留旧内容,
/// 用户视角就是"复制无效/复制出来的不是选中的内容"。execCommand 虽已废弃,
/// 却是 WebView2 里不依赖 document.focus() 的唯一兜底通道。返回是否成功,
/// 失败必须由调用方可见(toast),不再静默。
export async function copyText(text) {
  const s = String(text ?? '');
  if (!s) return false;
  try {
    await navigator.clipboard.writeText(s);
    return true;
  } catch { /* 失焦/权限拒绝:走 execCommand 兜底 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = s;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, s.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/// 在系统文件管理器中显示本地路径（后端 local:reveal），供回放器等非传输模块直接复用。
export async function revealLocalPath(path) {
  try {
    await api('local:reveal', { path });
    return true;
  } catch (e) {
    toast('无法在文件夹中显示:' + (e && e.message ? e.message : e), 'error');
    return false;
  }
}
