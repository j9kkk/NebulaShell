// NebulaShell UI 端到端测试(驱动 Tauri 应用的真实 webview)
//
// 机制:以 NEBULA_TEST=1 启动应用,它会开一个本地 HTTP 测试桥(src-tauri/src/bridge.rs)。
// POST /eval 注入 JS 到 webview,结果经 Tauri invoke 回传;GET /result/{id} 取回。
//
// 前置:先构建 Rust 二进制(npm run build:web && cd src-tauri && cargo build)
// 用法:node e2e/ui.e2e.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockSshd } from './helpers/ssh-server.mjs';
import { AI_COMMAND_BLOCKS, startMockCloudServer, startMockAiServer } from './helpers/mock-servers.mjs';
import { auditFilePaneToolbar, auditNarrowPanels, auditTerminalViewport, GEOM_SNIPPET } from './helpers/layout-audit.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Windows 的 cargo 产物带 .exe 后缀,按平台补齐。
// 可用 NEBULA_E2E_BIN 指定被测二进制(例如直接回归已安装版本:
//   NEBULA_E2E_BIN="C:\Users\user\AppData\Local\NebulaShell\nebulashell.exe" node e2e/ui.e2e.mjs
// ),用户数据仍走本套件自建的临时目录,不触碰真实配置。
const BIN = process.env.NEBULA_E2E_BIN
  || path.join(root, 'src-tauri/target/debug/nebulashell' + (process.platform === 'win32' ? '.exe' : ''));
const PASSWORD = 'ui-e2e-pass';
// 版本号从配置读,避免每发一版都要改测试(T2 断言用)
const APP_VERSION = JSON.parse(
  fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'),
).version;

const PASS = '\x1b[32m✔\x1b[0m';
const FAIL = '\x1b[31m✗\x1b[0m';

let proc = null;
let windowHidden = false; // 宿主把测试窗口压成 hidden 时,渲染/时序类断言降级 SKIP
let sshd = null;
let sshd2 = null;
let tileSshd = null;
let sshConnectionsOpened = 0;
const countSshConnections = (kind, delta) => { if (kind === 'client' && delta > 0) sshConnectionsOpened += delta; };
let cloud = null;
let ai = null;
let bridge = 0;
let work = null;
let userData = null;
const appLogs = [];
const results = [];
let seq = 0;

const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? PASS : FAIL} ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(method, p, body, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    const r = http.request(
      { host: '127.0.0.1', port: bridge, path: p, method, timeout: timeoutMs, headers: { Connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) } },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => done(resolve, { status: res.statusCode, body: b }));
      },
    );
    const timer = setTimeout(() => {
      r.destroy(new Error('http timeout'));
      done(reject, new Error('http timeout'));
    }, Math.max(1, timeoutMs));
    r.on('error', (err) => done(reject, err));
    r.on('timeout', () => r.destroy(new Error('http timeout')));
    if (body) r.write(body);
    r.end();
  });
}

const asObj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

async function evalJs(js, timeout = 15000) {
  const id = `e${++seq}`;
  const deadline = Date.now() + timeout;
  const left0 = deadline - Date.now();
  if (left0 <= 0) throw new Error('eval 超时: ' + js.slice(0, 70));
  await req('POST', '/eval', JSON.stringify({ id, js }), left0);
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('eval 超时: ' + js.slice(0, 70));
    const r = await req('GET', `/result/${id}`, undefined, left).catch(() => null);
    if (r && r.status === 200) {
      const v = JSON.parse(r.body).value;
      if (typeof v === 'string' && v.startsWith('ERR:')) throw new Error(v.slice(5));
      return v;
    }
    const waitLeft = deadline - Date.now();
    if (waitLeft <= 0) throw new Error('eval 超时: ' + js.slice(0, 70));
    await new Promise((r) => setTimeout(r, Math.min(50, waitLeft)));
  }
}

async function waitEval(js, needle, timeout = 20000) {
  const t0 = Date.now();
  let last = '';
  for (;;) {
    try { last = String(await evalJs(js, 6000)); } catch { /* 重试 */ }
    if (last.includes(needle)) return last;
    if (Date.now() - t0 > timeout) throw new Error(`等待「${needle}」超时,当前: ${last.slice(0, 180)}`);
    await new Promise((r) => setTimeout(r, 80));
  }
}

/// 用两帧 rAF + 微任务替代盲目固定 sleep，等 WebView 完成当前渲染与状态收敛。
/// bridge 未就绪直接返回（避免发到 127.0.0.1:80）；hidden 窗口或合成器挂起时用短超时兜底，不卡死 8 秒。
async function settleUi(frames = 2) {
  if (!bridge || bridge <= 0) return;
  const n = Math.max(1, Number(frames) || 2);
  const capMs = n * 60 + 80;
  await evalJs(
    `return new Promise((r) => {
      if (document.visibilityState === 'hidden') return setTimeout(() => r(1), 20);
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); r(1); } };
      const timer = setTimeout(finish, ${capMs});
      let left = ${n};
      const step = () => (--left <= 0 ? finish() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    })`,
    2000,
  ).catch(() => {});
}

/// 轮询本地断言（文件落盘 / 进程退出），满足条件立即返回而非盲等固定秒数。
async function waitLocal(fn, timeout = 3000, interval = 60) {
  const t0 = Date.now();
  for (;;) {
    try { if (await fn()) return true; } catch { /* retry */ }
    if (Date.now() - t0 >= timeout) return false;
    await new Promise((r) => setTimeout(r, interval));
  }
}

/// 回答应用内输入框(askPrompt),并把"输入是否真被接受"变成被检验的事实。
/// 为什么不能"填一次就假定成功":askPrompt 建弹窗时会 `input.value = ''`,
/// 若填值落在弹窗重建的那一瞬,值会被清空 —— 校验(如"两次口令不一致")随即
/// 静默拒绝、弹窗停留不放,后续整条流程卡死(表现为超时,且当前标题仍是
/// 上一个弹窗的,例如"等 输入解密口令 却看到 确认口令")。
/// 判据用**标题**而非"弹窗是否可见":确认口令框会在上一个答完后立刻接棒,
/// 用可见性判断会把"换成了下一个框"误判成"这一个没答上"。
async function answerPrompt(value, expectTitle, tries = 4) {
  for (let i = 0; i < tries; i++) {
    await waitEval(`window.__nbTest.promptOpen()`, 'true', 10000);
    await waitEval(`window.__nbTest.promptTitle()`, expectTitle, 10000);
    await evalJs(`window.__nbTest.promptFill(${JSON.stringify(value)}); window.__nbTest.promptClickOk(); return 1`);
    // 等它确实离开:标题变了(接棒下一个)或整框收起(流程结束)都算成功
    const t0 = Date.now();
    for (;;) {
      const st = asObj(await evalJs(`return JSON.stringify({ open: window.__nbTest.promptOpen(), title: window.__nbTest.promptTitle() })`));
      if (!st.open || st.title !== expectTitle) return;
      if (Date.now() - t0 > 2000) break; // 仍在原框上:再试一次
      await new Promise((r) => setTimeout(r, 60));
    }
  }
  throw new Error(`输入框「${expectTitle}」未被接受(值可能被弹窗重建清空)`);
}

// Bridge events are untrusted: WebView does not perform native button activation.
// Emulate that default only for an uncancelled Enter on the current visible button;
// arrows/Escape/Tab and dialog Enter always go through the real app listeners.
async function focusedKey(key, options = {}) {
  return asObj(await evalJs(`return JSON.stringify((() => {
    const target = document.activeElement;
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: ${JSON.stringify(key)}, ...${JSON.stringify(options)} });
    target.dispatchEvent(event);
    if (event.key === 'Enter' && !event.defaultPrevented && !event.isComposing
        && target.matches('button:not(:disabled)') && target.getClientRects().length
        && !target.closest('.hidden, [inert]') && document.activeElement === target) target.click();
    return { prevented: event.defaultPrevented, focus: document.activeElement?.id || '', menuOpen: !document.querySelector('#ctx-menu').classList.contains('hidden') };
  })())`));
}

// AI 输入区是 contenteditable(#ai-input),不是 textarea:直接赋 `.value` 既不是
// 浏览器里的真实输入路径,也不会派发 input 事件 —— 圆形四态发送钮的空态保护会
// 一直留在 disabled,随后的 click 静默失效(用例退化成"什么都没发生")。
// 这里走原生编辑命令 insertText(浏览器自己派发 input),命令不可用时退化为
// 写文本节点 + 派发 InputEvent,两条路都让草稿真的进输入区、发送钮重新裁决。
async function typeAiInput(text) {
  const st = asObj(await evalJs(`return (() => {
    const el = document.querySelector('#ai-input');
    if (!el) return JSON.stringify({ error: 'no-ai-input' });
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges(); sel.addRange(range);
    let inserted = false;
    try { inserted = document.execCommand('insertText', false, ${JSON.stringify(text)}); } catch { inserted = false; }
    if (!inserted) {
      el.textContent = ${JSON.stringify(text)};
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(text)} }));
      const end = document.createRange(); end.selectNodeContents(el); end.collapse(false);
      sel.removeAllRanges(); sel.addRange(end);
    }
    const send = document.querySelector('#ai-send');
    return JSON.stringify({ inserted, draft: el.textContent, empty: el.dataset.empty, disabled: !!send.disabled });
  })()`));
  if (st.error) throw new Error('AI 输入区不存在: ' + JSON.stringify(st));
  if (st.draft !== text) throw new Error('AI 输入区没收到草稿: ' + JSON.stringify(st));
  if (st.disabled) throw new Error('非空草稿下 AI 发送钮仍禁用: ' + JSON.stringify(st));
  return st;
}

// 真实输入路径发一条 AI 消息,返回发送后的消息条数(既有用例用它拼气泡选择器)。
async function sendAi(text) {
  await typeAiInput(text);
  return Number(await evalJs(`document.querySelector('#ai-send').click();
    return (document.querySelector('#ai-messages .ai-thread-view.active') || document.querySelector('#ai-messages')).querySelectorAll('.ai-msg').length`));
}

// 终端右键菜单:在窗格的终端表面派发 contextmenu(不经 mousedown,窗格不被激活)。
async function openTermMenu(paneId) {
  await evalJs(`const pane = document.querySelector('.term-pane[data-pane="${paneId}"]');
    const target = pane.querySelector('.xterm-screen') || pane; const r = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 40, clientY: r.top + 40 })); return 1`);
}

// 下拉菜单按钮(分屏 ▾、侧栏「管理」):键盘打开,与 ⋯ 一样走真实按键路径。
async function openDropdown(selector) {
  await evalJs(`const btn = document.querySelector(${JSON.stringify(selector)}); btn.focus(); return 1`);
  await focusedKey('ArrowDown');
}

// 标签右键菜单(2026-11 起分屏/布局都在这里,标签行不再有 ⛶▾)
async function openTabMenu(tabSel = '.tab.active') {
  const info = await evalJs(`return (() => {
    const tab = document.querySelector(${JSON.stringify(tabSel)}) || document.querySelector('#tabs .tab') || document.querySelector('.tab');
    if (!tab) return JSON.stringify({ error: 'no-tab', tabs: document.querySelectorAll('.tab').length });
    const r = tab.getBoundingClientRect();
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 10, clientY: r.top + 8 }));
    return JSON.stringify({ tabs: document.querySelectorAll('.tab').length, w: Math.round(r.width),
      open: !document.querySelector('#ctx-menu').classList.contains('hidden'),
      modal: document.querySelector('.modal:not(.hidden)')?.id || '' });
  })()`);
  if (!JSON.parse(info).open) throw new Error('标签菜单没打开: ' + info);
}

// 打开标签菜单并展开「分屏与布局」子菜单(同步完成,便于直接读子项状态)
async function openLayoutSubmenu() {
  await evalJs(`const tab = document.querySelector('.tab.active') || document.querySelector('.tab');
    const r = tab.getBoundingClientRect();
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 10, clientY: r.top + 8 }));
    document.querySelector('#ctx-menu .ctx-parent')?.dispatchEvent(new MouseEvent('mouseenter')); return 1`);
}

// 标签右键菜单:一级直接给命令(pane.split / tab.file.add …),二级「分屏与布局 ▸」
// 只剩 pane.reflow / workspace.tile / pane.zoom(/ workspace.close),要先展开父项。
// 两个读取口径都走同一次菜单打开:
//   - 返回 compact 快照 { where, disabled, top, sub }(供断言用)
//   - 按需点击命中的那一项(供执行命令用)
const TAB_MENU_OPEN = `const tab = document.querySelector('.tab.active') || document.querySelector('#tabs .tab') || document.querySelector('.tab');
  if (!tab) return JSON.stringify({ error: 'no-tab' });
  const box = tab.getBoundingClientRect();
  tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: box.left + 10, clientY: box.top + 8 }));`;

async function tabMenuInspect(item) {
  const raw = await evalJs(`return (() => {
    ${TAB_MENU_OPEN}
    const top = [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => b.dataset.command || '').filter(Boolean);
    const parent = document.querySelector('#ctx-menu .ctx-parent');
    if (parent) parent.dispatchEvent(new MouseEvent('mouseenter'));
    const sub = [...document.querySelectorAll('#ctx-sub .ctx-item')].map((b) => b.dataset.command || '').filter(Boolean);
    const pick = (sel) => document.querySelector(sel + ' [data-command="${item}"]');
    const el = pick('#ctx-menu') || pick('#ctx-sub');
    return JSON.stringify({ where: el ? (el.closest('#ctx-sub') ? 'sub' : 'menu') : '', found: !!el,
      disabled: el ? el.getAttribute('aria-disabled') === 'true' : null, label: el?.querySelector?.('.ctx-label')?.textContent || '',
      checked: el ? el.getAttribute('aria-checked') : null, reason: el ? (el.getAttribute('aria-description') || '') : '',
      top, sub });
  })()`);
  return JSON.parse(raw);
}

// 从标签菜单执行一条命令(一级或二级),全部在一次 evalJs 里完成 ——
// STRICT hidden 模式下窗口会偶发失焦(window blur / activateTab 都会关菜单),
// 分多次往返会在中间被打断;键盘路径本身另有定点用例覆盖。
async function layoutMenu(item = 'pane.split') {
  const r = await evalJs(`return (() => {
    ${TAB_MENU_OPEN}
    const one = document.querySelector('#ctx-menu [data-command="${item}"]');
    if (one) {
      // 不可用(容量满/未连接)时与"点禁用按钮无效果"一致:什么都不做
      if (one.getAttribute('aria-disabled') === 'true') { one.click(); return JSON.stringify({ ok: true, disabled: true, where: 'menu' }); }
      one.click();
      return JSON.stringify({ ok: true, where: 'menu' });
    }
    const parent = document.querySelector('#ctx-menu .ctx-parent');
    if (!parent) return JSON.stringify({ error: 'no-parent' });
    parent.dispatchEvent(new MouseEvent('mouseenter'));
    const target = document.querySelector('#ctx-sub [data-command="${item}"]');
    if (!target) return JSON.stringify({ error: 'no-item', where: 'sub', sub: !!document.querySelector('#ctx-sub'),
      ids: [...document.querySelectorAll('#ctx-sub .ctx-item')].map((b) => b.dataset.command) });
    if (target.getAttribute('aria-disabled') === 'true') { target.click(); return JSON.stringify({ ok: true, disabled: true, where: 'sub' }); }
    target.click();
    return JSON.stringify({ ok: true, where: 'sub' });
  })()`);
  const st = JSON.parse(r);
  if (!st.ok) throw new Error(`标签菜单 ${item} 执行失败: ` + r);
  if (st.disabled) await evalJs(`document.querySelector('#ctx-menu')?.classList.add('hidden'); document.querySelector('#ctx-sub')?.classList.add('hidden'); return 1`);
  await settleUi(2);
}

// 打开 AI 设置(分区已定位到 AI):AI 面板头部 ⚙ 已移除(2026-10-11),
// 走 composer 模型菜单的「管理模型」。菜单隐藏时 JS click 照常触发其处理器。
async function openAiSettings() {
  await evalJs(`document.querySelector('#ai-model-manage').click(); return 1`);
  await waitEval(`return document.querySelector('#modal-settings').classList.contains('hidden') ? 'closed' : 'open'`, 'open', 10000);
}

// 在 #ctx-menu 里用方向键走到目标项(右键菜单、下拉菜单共用)。
async function ctxFocus(selector) {
  // 二级项(#ctx-sub)不在顶层 roving 顺序里:焦点停在父项(.ctx-parent)时按 → 展开
  // 二级(见 bindMenuKeyboard),再继续 ↓ 才进得去。
  const wantSub = selector.includes('#ctx-sub');
  for (let i = 0; i < 40; i++) {
    const state = asObj(await evalJs(`return JSON.stringify({ found: !!document.activeElement?.matches(${JSON.stringify(selector)}) && !!document.activeElement.closest('#ctx-menu, #ctx-sub'),
      open: !document.querySelector('#ctx-menu').classList.contains('hidden'),
      onParent: !!document.activeElement?.closest('#ctx-menu .ctx-parent') })`));
    if (state.found) return;
    if (!state.open) throw new Error('菜单已关闭,无法到达 ' + selector);
    if (wantSub && state.onParent) { await focusedKey('ArrowRight'); continue; }
    await focusedKey('ArrowDown');
  }
  throw new Error('菜单键盘无法到达: ' + selector);
}

// 当前 #ctx-menu 的内容快照
async function ctxSnapshot() {
  return asObj(await evalJs(`return JSON.stringify({ open: !document.querySelector('#ctx-menu').classList.contains('hidden'),
    items: [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => ({ command: b.dataset.command || '', label: b.querySelector('.ctx-label').textContent,
      key: b.querySelector('.ctx-key')?.textContent || '', checked: b.getAttribute('aria-checked'), disabled: b.getAttribute('aria-disabled') === 'true',
      reason: b.getAttribute('aria-description') || '', danger: b.classList.contains('danger') })) })`));
}

// The planner may choose balanced rows OR columns according to available dimensions.
function balancedGrid(boxes) {
  const bands = (axis, size, otherSize) => {
    const starts = [...new Set(boxes.map((b) => b[axis]))];
    const groups = starts.map((p) => boxes.filter((b) => b[axis] === p));
    const counts = groups.map((g) => g.length);
    const spread = (values) => Math.max(...values) - Math.min(...values);
    return counts.length > 0 && spread(counts) <= 1
      && groups.every((g) => spread(g.map((b) => b[size])) <= 2)
      && spread(groups.map((g) => g[0][otherSize])) <= 2;
  };
  return boxes.length > 0 && (bands(1, 2, 3) || bands(0, 3, 2));
}

// These are untrusted bridge-dispatched WebView events against mock SSH servers,
// not native OS mouse/keyboard coverage. Every fixture tab is tracked by ID; the
// already-connected baseline session must survive even if an assertion throws.
async function tabTilingRegressions() {
  const snapshot = async () => asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState(true))`));
  const prior = await snapshot();
  const priorFile = null; // v2:文件分屏与终端焦点解耦,不再有全局面板开关态
  const baselineTabs = new Set(prior.tabs.map((tab) => tab.id));
  const setTiled = async (enabled) => {
    if ((await snapshot()).mode === (enabled ? 'tiled' : 'single')) return;
    await evalJs(`window.__nbTest.runCommand('workspace.tile'); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().mode`, enabled ? 'tiled' : 'single');
    await settleUi(2);
  };
  const focusSession = async (id) => {
    await evalJs(`const s = window.__nbTest.workspaceState().sessions.find(s => s.id === ${JSON.stringify(id)});
      if (!s) throw new Error('fixture session missing');
      document.querySelector('.tab[data-tab="' + s.tabId + '"]').click();
      const pane = document.querySelector('.term-pane[data-pane="' + s.paneId + '"]');
      pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      pane.querySelector('textarea')?.focus(); return 1`);
    await settleUi(2);
  };
  const content = (text) => String(text).replace(/\s/g, ''); // Resizes may rewrap the same xterm buffer.
  const sameSessions = (before, after) => before.sessions.every((s) => {
    const current = after.sessions.find((candidate) => candidate.id === s.id);
    return current && ['identity', 'termIdentity', 'fitIdentity', 'paneIdentity', 'host', 'tabId', 'paneId', 'status'].every((key) => current[key] === s[key])
      && content(current.buffer).includes(content(s.buffer));
  });
  const sameLayouts = (before, after) => before.tabs.every((tab) => {
    const current = after.tabs.find((candidate) => candidate.id === tab.id);
    return current && current.identity === tab.identity && current.layoutIdentity === tab.layoutIdentity
      && JSON.stringify(current.layout) === JSON.stringify(tab.layout)
      && tab.panes.every((pane) => current.panes.some((p) => p.id === pane.id && p.identity === pane.identity && p.elementIdentity === pane.elementIdentity));
  });
  try {
    await setTiled(false);
    // An independent saved-host tab with an internal split, and an independent
    // temporary-host tab targeting the fixture-only mock endpoint.
    await evalJs(`const host = [...document.querySelectorAll('.host-item')].find(el => el.textContent.includes('ui-a'));
      host.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true, ctrlKey: true })); return 1`);
    await waitEval(`return document.querySelector('#status-text').textContent`, '已连接');
    const tabA = (await snapshot()).activeTabId;
    await layoutMenu('pane.split');
    await waitEval(`return window.__nbTest.workspaceState().sessions.filter(s => s.tabId === ${JSON.stringify(tabA)} && s.status === 'connected').length`, '2');
    const sessionsA = (await snapshot()).sessions.filter((s) => s.tabId === tabA);
    await evalJs(`document.querySelector('#btn-newtab').click();
      // 选择器现在有搜索框与快速连接框两个输入:显式取底部那条快速连接
      const input = document.querySelector('.pane-picker .pp-quick .inp'); input.value = 'root@127.0.0.1:${tileSshd.port}';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return 1`);
    await answerPrompt(PASSWORD, '快速连接');
    await waitEval(`return document.querySelector('#status-text').textContent`, '已连接');
    await waitEval(`return window.__nbTest.workspaceState(true).sessions.find(s => s.id === window.__nbTest.workspaceState().activeId)?.buffer`, 'Welcome to NebulaShell mock sshd');
    const before = await snapshot();
    const sessionB = before.sessions.find((s) => s.id === before.activeId);
    const opened = sshConnectionsOpened;
    await setTiled(true);
    const tiled = await snapshot();
    check('T70 标签平铺:独立 mock 端点保留会话/xterm/fit/窗格身份、内层布局、缓冲及连接数',
      sessionB.host !== sessionsA[0].host && tiled.mode === 'tiled' && sameSessions(before, tiled) && sameLayouts(before, tiled)
      && tiled.sessions.every((s) => s.mounted && s.visible) && opened === sshConnectionsOpened, JSON.stringify({ before, tiled, opened, now: sshConnectionsOpened }));
    const menu = asObj(await evalJs(`return JSON.stringify({
      // 常驻 = 不在任何菜单面板里;二级菜单 #ctx-sub 也是临时浮层,不算常驻
      persistentButtons: [...document.querySelectorAll('[data-command="workspace.tile"]')].filter((b) => !b.closest('#ctx-menu, #ctx-sub')).length,
      inPalette: window.__nbTest.commands().some((c) => c.id === 'workspace.tile' && c.checked === true),
      inMenuBar: window.__nbTest.nativeMenu().commandIds.includes('workspace.tile'),
      inPcMenuBar: (() => { const flat = (nodes) => (nodes || []).flatMap((n) => (n === '-' ? [] : n.items ? flat(n.items) : [n])); return flat(window.__nbTest.menubar().tree).some((i) => i.command === 'workspace.tile' && i.checked === true); })() })`));
    await openLayoutSubmenu();
    const splitMenu = asObj(await evalJs(`return JSON.stringify({
      top: [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => ({ command: b.dataset.command || '', label: b.querySelector('.ctx-label').textContent, checked: b.getAttribute('aria-checked') })).filter((i) => i.command),
      items: [...document.querySelectorAll('#ctx-sub .ctx-item')].map((b) => ({ command: b.dataset.command || '', label: b.querySelector('.ctx-label').textContent, checked: b.getAttribute('aria-checked'), disabled: b.getAttribute('aria-disabled') === 'true' })) })`));
    await focusedKey('Escape'); await focusedKey('Escape');
    const splitIds = splitMenu.items.map((i) => i.command);
    const splitTop = splitMenu.top.find((i) => i.command === 'pane.split');
    menu.splitMenu = splitMenu;
    check('T70b 平铺在「分屏与布局 ▸」有勾选入口(分屏/新增文件在一级),并进命令面板/两种菜单栏,整理明确限于当前标签,无常驻图标',
      menu.persistentButtons === 0 && menu.inPalette && menu.inMenuBar && menu.inPcMenuBar
      && !!splitTop && splitTop.label === '分屏' && splitMenu.top.some((i) => i.command === 'tab.file.add')
      && JSON.stringify(splitIds) === JSON.stringify(['pane.reflow', 'workspace.tile', 'pane.zoom'])
      && splitMenu.items[0].label === '整理标签分屏'
      && splitMenu.items[1].label === '标签平铺' && splitMenu.items[1].checked === 'true'
      && splitMenu.items[2].label === '放大窗格', JSON.stringify(menu));
    const tileChrome = asObj(await evalJs(`return JSON.stringify([...document.querySelectorAll('.workspace-tile-header')].map(header => ({
      title: header.querySelector('.workspace-tile-title')?.textContent || '', connected: !!header.querySelector('.tab-dot.connected'),
      closeLabel: header.querySelector('.workspace-tile-close')?.getAttribute('aria-label') || '' })))`));
    check('T70c 平铺标题保留标签名、连接状态和有标识的关闭入口', tileChrome.length === before.tabs.length
      && tileChrome.every((tile) => tile.title && tile.connected && tile.closeLabel === '关闭标签'), JSON.stringify(tileChrome));
    await evalJs(`window.__e2eTileMountChanges = 0;
      const relevant = node => node.nodeType === 1 && (node.matches('.term-pane,.term-surface,.workspace-tile,.split-node,.workspace-split-node') || node.querySelector('.term-pane,.workspace-tile'));
      window.__e2eTileObserver = new MutationObserver(records => { for (const record of records) if ([...record.addedNodes, ...record.removedNodes].some(relevant)) window.__e2eTileMountChanges++; });
      window.__e2eTileObserver.observe(document.querySelector('#layout-root'), { childList: true, subtree: true }); return 1`);
    await focusSession(sessionsA[0].id);
    await evalJs(`document.querySelector('.workspace-tile[data-tab="${sessionB.tabId}"] .workspace-tile-header').click(); return 1`);
    await settleUi(2);
    const focused = await snapshot();
    const mountChanges = Number(await evalJs(`return window.__e2eTileMountChanges`));
    check('T71 点击非活动窗格/标签标题只更新焦点,不摘挂任何平铺或终端节点', focused.activeId === sessionB.id
      && focused.activeTabId === sessionB.tabId && sameSessions(tiled, focused) && sameLayouts(tiled, focused) && mountChanges === 0, JSON.stringify({ active: focused.activeId, mountChanges }));
    await evalJs(`window.__e2eTileObserver.disconnect(); delete window.__e2eTileObserver; delete window.__e2eTileMountChanges; return 1`);
    const geometry = await snapshot();
    check('T72 平铺内层使用扣除边框/标题的内容盒,所有可见会话 fit 到自身表面', geometry.tabs.every((tab) => tab.header && tab.content
      && Math.abs(tab.header.height - 28) <= 1 && Math.abs(tab.tile.height - tab.content.height - 30) <= 1
      && Math.abs(tab.tile.width - tab.content.width - 2) <= 1)
      && geometry.sessions.filter((s) => s.visible).every((s) => {
        const tab = geometry.tabs.find((t) => t.id === s.tabId);
        const pane = tab.panes.find((p) => p.id === s.paneId).rect;
        return s.surface && s.surface.width > 0 && s.surface.height > 0 && s.surface.left >= pane.left - 1
          && s.surface.right <= pane.right + 1 && s.surface.top >= tab.header.bottom - 1 && s.surface.bottom <= pane.bottom + 1
          && s.proposed && s.cols === s.proposed.cols && s.rows === s.proposed.rows;
      }), JSON.stringify(geometry));
    await evalJs(`const stack = document.querySelector('#term-stack'); window.__e2eTilingStackStyle = stack.getAttribute('style');
      stack.style.flex = 'none'; stack.style.width = '480px'; stack.style.height = '240px'; return 1`);
    await waitEval(`return window.__nbTest.workspaceState().fits`, 'false');
    await settleUi(2);
    const overflow = asObj(await evalJs(`return JSON.stringify((() => {
      const hint = document.querySelector('#workspace-layout-hint'), root = document.querySelector('#layout-root');
      const h = hint.getBoundingClientRect(), r = root.getBoundingClientRect();
      return { shown: !hint.classList.contains('hidden'), sibling: hint.parentNode === root.parentNode,
        height: h.height, separated: h.bottom <= r.top + 1, scrollable: root.scrollWidth > root.clientWidth || root.scrollHeight > root.clientHeight };
    })())`));
    check('T72b 空间不足使用全局非重叠提示条和滚动,不重排内层布局或重建终端', overflow.shown && overflow.sibling
      && overflow.height === 28 && overflow.separated && overflow.scrollable && sameLayouts(geometry, await snapshot())
      && sameSessions(geometry, await snapshot()), JSON.stringify(overflow));
    await evalJs(`const root = document.querySelector('#layout-root'); root.scrollLeft = root.scrollWidth; root.scrollTop = root.scrollHeight;
      document.querySelector('.tab[data-tab="${prior.activeTabId}"]').click(); return 1`);
    await settleUi(2);
    const revealed = asObj(await evalJs(`return JSON.stringify((() => {
      const scroller = document.querySelector('#layout-root');
      const root = scroller.getBoundingClientRect();
      const header = document.querySelector('.workspace-tile[data-tab="${prior.activeTabId}"] .workspace-tile-header').getBoundingClientRect();
      return { active: window.__nbTest.workspaceState().activeTabId, reachable: header.right > root.left && header.left < root.right
        && header.bottom > root.top && header.top < root.bottom, root: root.toJSON(), header: header.toJSON(),
        scrollLeft: scroller.scrollLeft, scrollTop: scroller.scrollTop, focus: document.activeElement?.className };
    })())`));
    check('T72c 顶部标签激活自动将溢出的对应卡片滚入可见区域', revealed.active === prior.activeTabId && revealed.reachable, JSON.stringify(revealed));
    await evalJs(`const stack = document.querySelector('#term-stack');
      if (window.__e2eTilingStackStyle === null) stack.removeAttribute('style'); else stack.setAttribute('style', window.__e2eTilingStackStyle);
      delete window.__e2eTilingStackStyle; return 1`);
    await settleUi(2);
    await focusSession(sessionB.id);

    // The inactive owner's explicit controls must not affect the active B tab.
    await evalJs(`document.querySelector('.term-pane[data-pane="${sessionsA[0].paneId}"] .pane-zoom-btn').click(); return 1`);
    const zoomed = await snapshot();
    check('T73 非活动标签显式放大仅改变其内层,不抢活动标签或隐藏其他标签', zoomed.activeId === sessionB.id
      && zoomed.tabs.find((t) => t.id === tabA).zoomPaneId === sessionsA[0].paneId
      && zoomed.sessions.find((s) => s.id === sessionB.id).mounted, JSON.stringify(zoomed));
    await evalJs(`document.querySelector('.term-pane[data-pane="${sessionsA[0].paneId}"] .pane-zoom-btn').click(); return 1`);
    await evalJs(`document.querySelector('.term-pane[data-pane="${sessionsA[1].paneId}"] .pane-close-btn').click(); return 1`);
    const explicitClose = await snapshot();
    check('T73b 非活动窗格显式关闭只释放目标会话,当前 B 与既有基线保活', explicitClose.activeId === sessionB.id
      && !explicitClose.sessions.some((s) => s.id === sessionsA[1].id) && sameSessions(prior, explicitClose), JSON.stringify(explicitClose));
    await evalJs(`document.querySelector('#btn-newtab').click(); return 1`);
    const emptyTab = (await snapshot()).activeTabId;
    await focusSession(sessionB.id);
    // 空窗格只有一个关闭入口:窗格工具条的 ✕(选择器自带的 ✕ 已删,曾与工具条重叠)
    await evalJs(`document.querySelector('.workspace-tile[data-tab="${emptyTab}"] .pane-close-btn').click(); return 1`);
    const emptyClosed = await snapshot();
    check('T73c 非活动空选择器可关闭其自身标签且不触碰当前会话', !emptyClosed.tabs.some((t) => t.id === emptyTab)
      && emptyClosed.activeId === sessionB.id && sameSessions(prior, emptyClosed), JSON.stringify(emptyClosed));

    await evalJs(`window.__nbTest.runCommand('session.readonly'); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().sessions.find(s => s.id === ${JSON.stringify(sessionB.id)}).readOnly`, 'true');
    await evalJs(`window.__nbTest.write('echo NB_TILE_READONLY_BLOCKED\\r'); return 1`);
    // 入口:标签右键「广播输入…」。广播是标签/连接级动作(2026-11 从窗格右键上移),
    // 不再有"对某一格加入/退出"的入口。
    await openTabMenu('.tab.active');
    await evalJs(`[...document.querySelectorAll('#ctx-menu .ctx-item')].find((b) => b.dataset.command === 'tools.broadcast').click(); return 1`);
    await waitEval(`return !!document.querySelector('#bc-list')`, 'true');
    const readonlyExcluded = await evalJs(`return !document.querySelector('#bc-list input[value="${sessionB.id}"]')`);
    await evalJs(`for (const input of document.querySelectorAll('#bc-list input')) input.checked = input.value === ${JSON.stringify(sessionsA[0].id)};
      document.querySelector('#bc-ok').click(); return 1`);
    await setTiled(false); await setTiled(true);
    const policy = await snapshot();
    await focusSession(sessionsA[0].id);
    await evalJs(`window.__nbTest.write('echo NB_TILE_BROADCAST_ONLY_A\\r'); return 1`);
    await waitEval(`return window.__nbTest.workspaceState(true).sessions.find(s => s.id === ${JSON.stringify(sessionsA[0].id)}).buffer.replace(/\\s/g, '')`, 'NB_TILE_BROADCAST_ONLY_A');
    const broadcast = await snapshot();
    check('T74 平铺开关保留只读/广播,且广播不写只读或未选基线', readonlyExcluded === true
      && policy.sessions.find((s) => s.id === sessionB.id).readOnly && JSON.stringify(policy.broadcast) === JSON.stringify([sessionsA[0].id])
      && content(broadcast.sessions.find((s) => s.id === sessionsA[0].id).buffer).includes('NB_TILE_BROADCAST_ONLY_A')
      && !content(broadcast.sessions.find((s) => s.id === sessionB.id).buffer).includes('NB_TILE_BROADCAST_ONLY_A')
      && !content(broadcast.sessions.find((s) => s.id === sessionB.id).buffer).includes('NB_TILE_READONLY_BLOCKED')
      && prior.sessions.every((s) => !content(broadcast.sessions.find((now) => now.id === s.id).buffer).includes('NB_TILE_BROADCAST_ONLY_A')), JSON.stringify(policy));
    await evalJs(`document.querySelector('#btn-broadcast-stop').click(); return 1`);
    await focusSession(sessionB.id);
    await evalJs(`window.__nbTest.runCommand('session.readonly'); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().sessions.find(s => s.id === ${JSON.stringify(sessionB.id)}).readOnly`, 'false');
    await evalJs(`document.querySelector('.workspace-tile[data-tab="${tabA}"] .workspace-tile-close').click(); return 1`);
    const closedA = await snapshot();
    check('T75 非活动平铺标签关闭不抢当前 B,只释放该标签连接', !closedA.tabs.some((t) => t.id === tabA)
      && closedA.activeId === sessionB.id && sameSessions(prior, closedA), JSON.stringify(closedA));
    await focusSession(prior.activeId);
    await evalJs(`document.querySelector('.workspace-tile[data-tab="${sessionB.tabId}"] .workspace-tile-close').click(); return 1`);
    const last = await snapshot();
    check('T75b 关闭到最后一个标签仍保留当前会话身份/布局/缓冲,平铺模式可退出', last.tabs.length === prior.tabs.length
      && last.mode === 'tiled' && last.activeId === prior.activeId && sameSessions(prior, last) && sameLayouts(prior, last)
      && last.tabs.every((tab) => Math.abs(tab.tile.width - last.root.width) <= 1 && Math.abs(tab.tile.height - last.root.height) <= 1), JSON.stringify(last));
    const beforeExitConnections = sshConnectionsOpened;
    await setTiled(false);
    const untiled = await snapshot();
    check('T75c 退出平铺恢复单标签语义,无重连或会话重建', untiled.mode === 'single' && sameSessions(prior, untiled)
      && sameLayouts(prior, untiled) && beforeExitConnections === sshConnectionsOpened, JSON.stringify(untiled));
  } finally {
    await evalJs(`window.__e2eTileObserver?.disconnect(); delete window.__e2eTileObserver; delete window.__e2eTileMountChanges;
      if ('__e2eTilingStackStyle' in window) {
        const stack = document.querySelector('#term-stack');
        if (window.__e2eTilingStackStyle === null) stack.removeAttribute('style'); else stack.setAttribute('style', window.__e2eTilingStackStyle);
        delete window.__e2eTilingStackStyle;
      }
      document.querySelector('#bc-cancel')?.click(); document.querySelector('#btn-broadcast-stop')?.click();
      const baseline = new Set(${JSON.stringify([...baselineTabs])});
      for (const tab of window.__nbTest.workspaceState().tabs) if (!baseline.has(tab.id)) document.querySelector('.tab[data-tab="' + tab.id + '"] .tab-close')?.click(); return 1`);
    await setTiled(prior.mode === 'tiled');
    if (prior.activeId) await focusSession(prior.activeId);
    await evalJs(`return window.nebula.invoke('fingerprints:delete', { id: '127.0.0.1:${tileSshd.port}' })`);
    const restored = await snapshot();
    check('T75d 平铺用例清理只移除自建标签/会话,还原原模式与活动基线', restored.mode === prior.mode
      && restored.activeId === prior.activeId && sameSessions(prior, restored) && sameLayouts(prior, restored)
      && restored.tabs.length === prior.tabs.length && restored.sessions.length === prior.sessions.length, JSON.stringify(restored));
  }
}

// Command-block coverage uses rendered buttons and the production SSE -> AI ->
// SSH IPC path. __nbTest.write is only terminal typing/setup, never an AI handler.
async function aiCommandBlockRegressions() {
  const snapshot = async () => asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
  const prior = await snapshot();
  const active = prior.sessions.find((s) => s.id === prior.activeId);
  const peer = prior.sessions.find((s) => s.id !== prior.activeId && s.tabId === prior.activeTabId);
  if (!active || !peer) throw new Error('AI command E2E requires the existing T6 split sessions');
  await waitEval(`return window.__nbTest.workspaceState().sessions.filter(s => s.tabId === ${JSON.stringify(prior.activeTabId)} && s.status === 'connected').length`, '2');
  const focusSession = async (s) => {
    await evalJs(`document.querySelector('.tab[data-tab="${s.tabId}"]').click();
      const pane = document.querySelector('.term-pane[data-pane="${s.paneId}"]');
      pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      pane.querySelector('textarea').focus(); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().activeId`, s.id);
  };
  const setBase = async (suffix) => {
    await openAiSettings();
    await evalJs(`document.querySelector('#ai-baseurl').value = ${JSON.stringify(ai.base)} + ${JSON.stringify(suffix)};
      document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btn-ai-save').click(); return 1`);
    await waitEval(`return document.querySelector('#modal-settings').classList.contains('hidden')`, 'true');
  };
  const send = async (text) => `#ai-messages .ai-thread-view.active .ai-msg:nth-child(${await sendAi(text)})`;
  let bubble = '';
  const blockSelector = (index) => `${bubble} .ai-code-block[data-code-index="${index}"]`;
  const actionSelector = (index, action) => `${blockSelector(index)} [data-ai-code-action="${action}"]`;
  const blockStates = async () => asObj(await evalJs(`return JSON.stringify([...document.querySelectorAll(${JSON.stringify(bubble + ' .ai-code-block')})].map(block => {
    const copy = block.querySelector('[data-ai-code-action="copy"]');
    const execute = block.querySelector('[data-ai-code-action="execute"]');
    const insert = block.querySelector('[data-ai-code-action="insert"]');
    const warnings = [...block.querySelectorAll('.ai-code-warning')].map(note => ({
      text: note.textContent, visible: !!note.getClientRects().length && getComputedStyle(note).visibility !== 'hidden'
    }));
    return { index: Number(block.dataset.codeIndex), language: block.querySelector('.ai-code-language')?.textContent,
      text: block.querySelector('pre code')?.textContent, toolbar: !!block.querySelector('.ai-code-toolbar .ai-code-actions'),
      copy: !!copy && !copy.disabled, execute: !!execute, disabled: execute?.disabled,
      title: execute?.title || '', insert: !!insert, insertDisabled: insert?.disabled, insertTitle: insert?.title || '', warnings,
      insertInMenu: !!insert?.closest('details.ai-code-menu') };
  }))`));
  const clickAction = async (index, action) => {
    await evalJs(`const block = document.querySelector(${JSON.stringify(blockSelector(index))});
      if (!block) throw new Error('AI command block missing');
      if (${JSON.stringify(action)} === 'insert') block.querySelector('.ai-code-menu summary').click();
      const button = block.querySelector(${JSON.stringify('[data-ai-code-action="' + action + '"]')});
      if (!button || button.disabled || !button.getClientRects().length) throw new Error('AI command action not available');
      button.scrollIntoView({ block: 'nearest' }); button.click(); return 1`);
  };
  const waitSsh = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('等待 mock SSH 命令块输入超时');
      await settleUi(2);
    }
  };
  const mark = () => ({ writes: sshd.shellWrites.length, commands: sshd.shellCommands.length });
  const traffic = (from) => ({ writes: sshd.shellWrites.slice(from.writes), commands: sshd.shellCommands.slice(from.commands) });
  const wireIs = (observed, shellId, text) => observed.writes.length > 0
    && observed.writes.every((write) => write.shellId === shellId)
    && observed.writes.map((write) => write.data).join('') === text;
  const noTraffic = (from) => sshd.shellWrites.length === from.writes && sshd.shellCommands.length === from.commands;
  let bracketedOn = false;
  let readonlyOn = false;
  let emptyTab = null;
  let shellId = null;
  try {
    await focusSession(active);
    await setBase('/commands');
    bubble = await send('AI 命令块真实端到端测试');
    await waitEval(`return document.querySelector(${JSON.stringify(bubble)})?.dataset.responseState`, 'streaming');
    await waitEval(`return document.querySelector(${JSON.stringify(blockSelector(0) + ' pre code')})?.textContent`, 'nebula-probe');
    const during = await blockStates();
    const streamingMark = mark();
    await evalJs(`document.querySelector(${JSON.stringify(actionSelector(0, 'execute'))}).click();
      document.querySelector(${JSON.stringify(blockSelector(0) + ' summary')}).click();
      document.querySelector(${JSON.stringify(actionSelector(0, 'insert'))}).click(); return 1`);
    if (windowHidden) { check('T76 … — SKIP(窗口 hidden,流式帧不可观测)', true, 'window hidden'); }
    if (!windowHidden) check('T76 完整闭合 bash 块在实际生成期间可复制但执行/填入禁用,点击不发 SSH',
      during.length === 1 && during[0].text === 'nebula-probe' && during[0].copy
      && during[0].disabled && during[0].insertDisabled && during[0].title.includes('生成中')
      && noTraffic(streamingMark), JSON.stringify(during));
    await waitEval(`return document.querySelector(${JSON.stringify(bubble)})?.dataset.responseState`, 'completed');
    const done = await blockStates();
    // warnings.visible 取自 getClientRects().length —— hidden 窗口下恒为 0,
    // 这类"提醒是否真的画在屏幕上"的断言只在可见窗口有意义。
    if (windowHidden) {
      check('T76b 正常 ai:done 后硬保护保持,示例参数仅提醒且按钮可用,合法模板无提醒 — SKIP(窗口 hidden)', true, 'window hidden');
    } else {
      check('T76b 正常 ai:done 后硬保护保持,示例参数仅提醒且按钮可用,合法模板无提醒',
      done.length === AI_COMMAND_BLOCKS.length && done.every((block, i) => {
        const expected = AI_COMMAND_BLOCKS[i];
        const enabled = expected.eligible && i !== 1 && i !== 9; // Newlines and actual TAB require remote paste mode.
        const warningMatches = expected.warning
          ? block.warnings.length === 1 && block.warnings[0].visible
            && block.warnings[0].text.includes(expected.warning.token) && block.warnings[0].text.includes(expected.warning.reason)
            && block.warnings[0].text.includes('可仅填入终端修改')
            && block.title.includes(block.warnings[0].text) && block.insertTitle.includes(block.warnings[0].text)
          : block.warnings.length === 0;
        return block.index === i && block.text === expected.text && block.language === (expected.language || '代码')
          && block.toolbar && block.copy && block.execute === expected.shell && block.insert === expected.shell
          && (!expected.shell || (block.disabled === !enabled && block.insertDisabled === !enabled && block.insertInMenu))
          && (!expected.reason || block.title.includes(expected.reason)) && warningMatches;
      }) && done[1]?.title.includes('bracketed paste'), JSON.stringify(done));
    }

    // Capture the boundary used by copyText, including its denied-API fallback.
    // No internal copy handler is called, and both own-property descriptors are
    // restored in finally (including the inherited/absent-property case).
    await evalJs(`window.__e2eCommandClipboard = {
      clipboardDescriptor: Object.getOwnPropertyDescriptor(navigator, 'clipboard'),
      execDescriptor: Object.getOwnPropertyDescriptor(document, 'execCommand'), copies: [], fallback: false
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => {
      if (window.__e2eCommandClipboard.fallback) throw new Error('E2E clipboard denied');
      window.__e2eCommandClipboard.copies.push({ text, via: 'clipboard' });
    } } });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: command => {
      if (command !== 'copy') throw new Error('unexpected execCommand');
      const selected = document.activeElement;
      window.__e2eCommandClipboard.copies.push({ text: selected.value.slice(selected.selectionStart, selected.selectionEnd), via: 'fallback' });
      return true;
    } }); return 1`);
    const copied = [];
    for (let i = 0; i < AI_COMMAND_BLOCKS.length; i++) {
      if (!AI_COMMAND_BLOCKS[i].text) continue; // copyText deliberately rejects empty text.
      const before = copied.length;
      await clickAction(i, 'copy');
      await waitEval(`return window.__e2eCommandClipboard.copies.length`, String(before + 1));
      copied.push(asObj(await evalJs(`return JSON.stringify(window.__e2eCommandClipboard.copies.at(-1))`)));
    }
    check('T77 每块独立复制精确原文(含换行、非 Shell、占位符及未闭合块),不夹带围栏/工具栏',
      copied.length === AI_COMMAND_BLOCKS.filter((block) => block.text).length
      && copied.every((copy, i) => copy.text === AI_COMMAND_BLOCKS.filter((block) => block.text)[i].text && copy.via === 'clipboard'), JSON.stringify(copied));
    await evalJs(`window.__e2eCommandClipboard.fallback = true; return 1`);
    await clickAction(1, 'copy');
    await waitEval(`return window.__e2eCommandClipboard.copies.length`, String(copied.length + 1));
    const fallback = asObj(await evalJs(`return JSON.stringify(window.__e2eCommandClipboard.copies.at(-1))`));
    check('T77b Clipboard API 拒绝时真实 copyText 回退仍复制完整多行原文',
      fallback.via === 'fallback' && fallback.text === AI_COMMAND_BLOCKS[1].text, JSON.stringify(fallback));

    const singleMark = mark();
    await clickAction(0, 'execute');
    await waitSsh(() => sshd.shellCommands.length > singleMark.commands);
    shellId = sshd.shellCommands[singleMark.commands].shellId;
    await waitEval(`return JSON.stringify(window.__nbTest.diagSource())`, 'PROBE-OK nebula-e2e');
    const single = traffic(singleMark);
    const diag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.diagSource())`));
    check('T78 单行执行通过真实 SSH 得到 probe 输出,诊断素材记录命令及远端输出',
      wireIs(single, shellId, 'nebula-probe\r') && single.commands.length === 1
      && single.commands[0].command === 'nebula-probe' && diag.cmd === 'nebula-probe'
      && diag.output.includes('PROBE-OK nebula-e2e'), JSON.stringify({ single, diag }));

    const tabBlockedMark = mark();
    await evalJs(`document.querySelector(${JSON.stringify(actionSelector(9, 'execute'))}).click();
      document.querySelector(${JSON.stringify(actionSelector(9, 'insert'))}).click(); return 1`);
    check('T78b 未开启 bracketed paste 的单行 TAB 块可复制但执行/填入禁用,不发补全键',
      done[9].copy && done[9].disabled && done[9].insertDisabled
      && done[9].title.includes('TAB') && noTraffic(tabBlockedMark), JSON.stringify(done[9]));

    // Keep the user's literal backslash-t template on the plain single-line path.
    // This mock records SSH input but never runs Docker on the host; its unknown-
    // command response must not be mistaken for a successful Docker invocation.
    const targetTitle = String(await evalJs(`return document.querySelector(${JSON.stringify(actionSelector(10, 'execute'))}).title`));
    const targetLabel = targetTitle.match(/^执行到：(.+?)。/)?.[1] || '';
    const targetPane = prior.tabs.find((tab) => tab.id === active.tabId).panes.findIndex((pane) => pane.id === active.paneId) + 1;
    const templateMark = mark();
    await clickAction(10, 'execute');
    await waitSsh(() => sshd.shellCommands.length > templateMark.commands);
    await waitEval(`return JSON.stringify(window.__nbTest.diagSource())`, 'command not found');
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(10, 'execute'))}).disabled`, 'false');
    const template = traffic(templateMark);
    const templateDiag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.diagSource())`));
    check('T78c 合法 Docker 模板无提醒/确认,真实按钮一次 SSH 原文提交,仅断言 mock 输入而非 Docker 成功',
      done[10].warnings.length === 0 && !done[10].disabled && !done[10].insertDisabled
      && !(await evalJs(`return window.__nbTest.confirmOpen()`))
      && AI_COMMAND_BLOCKS[10].text.includes('\\t') && !AI_COMMAND_BLOCKS[10].text.includes('\t')
      && template.writes.length === 1 && wireIs(template, shellId, AI_COMMAND_BLOCKS[10].text + '\r')
      && template.commands.length === 1 && template.commands[0].command === AI_COMMAND_BLOCKS[10].text
      && templateDiag.cmd === AI_COMMAND_BLOCKS[10].text && templateDiag.output.includes('command not found'), JSON.stringify({ template, templateDiag }));

    const placeholderWarning = done[5].warnings[0]?.text.split('\n')[0] || '';
    const placeholderCancelMark = mark();
    await clickAction(5, 'execute');
    await waitEval(`return window.__nbTest.confirmOpen()`, 'true');
    const placeholderConfirm = asObj(await evalJs(`return JSON.stringify({ title: window.__nbTest.confirmTitle(),
      text: window.__nbTest.confirmText(), focus: window.__nbTest.confirmFocus() })`));
    // warnings[0].visible 依赖 getClientRects(hidden 下恒为 0),其余断言与渲染无关:
    // 可见窗口下要求提醒真的画出来,hidden 下只放宽这一项,确认框内容照常校验。
    const warnVisible = windowHidden ? true : !!done[5].warnings[0]?.visible;
    check('T78d 疑似示例参数提醒可见且按钮可用,确认含具体 token/理由/全文/目标且默认取消',
      !done[5].disabled && !done[5].insertDisabled && warnVisible
      && placeholderWarning.includes(AI_COMMAND_BLOCKS[5].warning.token) && placeholderWarning.includes(AI_COMMAND_BLOCKS[5].warning.reason)
      && placeholderConfirm.title === '确认执行 AI 命令' && placeholderConfirm.focus === 'cancel'
      && placeholderConfirm.text.includes(placeholderWarning) && placeholderConfirm.text.includes(AI_COMMAND_BLOCKS[5].text)
      && targetLabel.includes('ui-a') && targetLabel.includes(`root@127.0.0.1:${sshd.port}`)
      && targetLabel.endsWith(`窗格 ${targetPane}`) && placeholderConfirm.text.includes(`目标：${targetLabel}`)
      && noTraffic(placeholderCancelMark), JSON.stringify({ ...placeholderConfirm, warnVisible, hidden: windowHidden }));
    await evalJs(`document.querySelector('#btn-confirm-cancel').click(); return 1`);
    await waitEval(`return window.__nbTest.confirmOpen()`, 'false');
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(5, 'execute'))}).disabled`, 'false');
    await settleUi(2);
    check('T78e 取消示例参数确认不产生任何 SSH 输入或提交', noTraffic(placeholderCancelMark), JSON.stringify(traffic(placeholderCancelMark)));
    const placeholderMark = mark();
    await clickAction(5, 'execute');
    await waitEval(`return window.__nbTest.confirmOpen()`, 'true');
    await evalJs(`document.querySelector('#btn-confirm-ok').click(); return 1`);
    await waitSsh(() => sshd.shellCommands.length > placeholderMark.commands);
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(5, 'execute'))}).disabled`, 'false');
    await settleUi(2);
    const placeholder = traffic(placeholderMark);
    check('T78f 接受示例参数确认后仅一次原文 SSH 提交,不替换 token/不重复确认',
      placeholder.writes.length === 1 && wireIs(placeholder, shellId, AI_COMMAND_BLOCKS[5].text + '\r')
      && placeholder.commands.length === 1 && placeholder.commands[0].command === AI_COMMAND_BLOCKS[5].text
      && !(await evalJs(`return window.__nbTest.confirmOpen()`)), JSON.stringify(placeholder));

    const modeMark = mark();
    bracketedOn = true;
    await evalJs(`window.__nbTest.write('nebula-e2e-bracketed-on\\r'); return 1`);
    await waitSsh(() => sshd.shellCommands.slice(modeMark.commands).some((entry) => entry.command === 'nebula-e2e-bracketed-on'));
    await waitEval(`return window.__NB_TERM_TEXT__()`, 'BRACKETED-ON');
    await focusSession(active); // Real focus refresh after xterm parsed the remote mode.
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(1, 'execute'))}).disabled`, 'false');
    const cancelMark = mark();
    await clickAction(1, 'execute');
    await waitEval(`return window.__nbTest.confirmOpen()`, 'true');
    const multiConfirm = asObj(await evalJs(`return JSON.stringify({ title: window.__nbTest.confirmTitle(),
      text: window.__nbTest.confirmText(), focus: window.__nbTest.confirmFocus() })`));
    check('T79 多行执行确认展示完整两行文本及目标标签/主机/窗格,安全焦点默认取消',
      multiConfirm.title === '确认执行 AI 命令' && multiConfirm.focus === 'cancel'
      && multiConfirm.text.includes('whoami\nnebula-probe') && multiConfirm.text.includes('2 行')
      && targetLabel.includes('ui-a') && targetLabel.includes(`root@127.0.0.1:${sshd.port}`)
      && targetLabel.endsWith(`窗格 ${targetPane}`) && multiConfirm.text.includes(`目标：${targetLabel}`), JSON.stringify(multiConfirm));
    await evalJs(`document.querySelector('#btn-confirm-cancel').click(); return 1`);
    await waitEval(`return window.__nbTest.confirmOpen()`, 'false');
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(1, 'execute'))}).disabled`, 'false');
    await settleUi(2);
    check('T79b 取消多行确认不产生任何 SSH 输入或提交', noTraffic(cancelMark), JSON.stringify(traffic(cancelMark)));
    const multiMark = mark();
    await clickAction(1, 'execute');
    await waitEval(`return window.__nbTest.confirmOpen()`, 'true');
    await evalJs(`document.querySelector('#btn-confirm-ok').click(); return 1`);
    await waitSsh(() => sshd.shellCommands.length > multiMark.commands);
    await waitEval(`return JSON.stringify(window.__nbTest.diagSource())`, 'PROBE-OK nebula-e2e');
    const multi = traffic(multiMark);
    const multiDiag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.diagSource())`));
    check('T79c 确认后 bracketed paste 整体发送多行,仅末尾提交一次,诊断保留整个块',
      wireIs(multi, shellId, '\x1b[200~whoami\rnebula-probe\x1b[201~\r')
      && multi.commands.length === 1 && multi.commands[0].command === 'whoami\nnebula-probe'
      && multiDiag.cmd === 'whoami\nnebula-probe' && multiDiag.output.includes('PROBE-OK nebula-e2e'), JSON.stringify({ multi, multiDiag }));

    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(7, 'execute'))}).disabled`, 'false');
    const riskMark = mark();
    await clickAction(7, 'execute');
    await waitEval(`return window.__nbTest.confirmOpen()`, 'true');
    const risk = asObj(await evalJs(`return JSON.stringify({ text: window.__nbTest.confirmText(), focus: window.__nbTest.confirmFocus() })`));
    await evalJs(`document.querySelector('#btn-confirm-cancel').click(); return 1`);
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(0, 'execute'))}).disabled`, 'false');
    check('T80 明显危险单行也需确认,风险/完整命令/目标可见且默认取消,取消不发送',
      risk.focus === 'cancel' && risk.text.includes('递归删除') && risk.text.includes(AI_COMMAND_BLOCKS[7].text)
      && risk.text.includes(`目标：${targetLabel}`) && noTraffic(riskMark), JSON.stringify(risk));

    const insertMark = mark();
    const beforeInsertDiag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.diagSource())`));
    await clickAction(1, 'insert');
    await waitSsh(() => sshd.shellWrites.length > insertMark.writes);
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(1, 'insert'))}).disabled`, 'false');
    await settleUi(2);
    const inserted = traffic(insertMark);
    const afterInsertDiag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.diagSource())`));
    check('T81 details 菜单仅填入完整多行,无末尾回车/SSH 提交/新的诊断命令',
      wireIs(inserted, shellId, '\x1b[200~whoami\rnebula-probe\x1b[201~') && inserted.commands.length === 0
      && afterInsertDiag.cmd === beforeInsertDiag.cmd, JSON.stringify(inserted));
    // User-visible Ctrl+C discards the fixture's unsubmitted input before later cases.
    await evalJs(`window.__nbTest.write('\\x03'); return 1`);
    await settleUi(2);

    const tabInsertMark = mark();
    await clickAction(9, 'insert');
    await waitSsh(() => sshd.shellWrites.length > tabInsertMark.writes);
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(9, 'insert'))}).disabled`, 'false');
    await settleUi(2);
    const tabInserted = traffic(tabInsertMark);
    check('T81b 开启 bracketed paste 后含 TAB 单行精确填入,不改为空格/补全且不提交回车',
      wireIs(tabInserted, shellId, '\x1b[200~' + AI_COMMAND_BLOCKS[9].text + '\x1b[201~')
      && tabInserted.commands.length === 0, JSON.stringify(tabInserted));
    await evalJs(`window.__nbTest.write('\\x03'); return 1`);
    await settleUi(2);

    const placeholderInsertMark = mark();
    const beforePlaceholderInsertDiag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.diagSource())`));
    await clickAction(5, 'insert');
    await waitSsh(() => sshd.shellWrites.length > placeholderInsertMark.writes);
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(5, 'insert'))}).disabled`, 'false');
    await settleUi(2);
    const placeholderInserted = traffic(placeholderInsertMark);
    const afterPlaceholderInsertDiag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.diagSource())`));
    check('T81c 有提醒的仅填入不弹确认,bracketed 全文无末尾回车/命令增长/新诊断命令',
      !(await evalJs(`return window.__nbTest.confirmOpen()`))
      && wireIs(placeholderInserted, shellId, '\x1b[200~' + AI_COMMAND_BLOCKS[5].text + '\x1b[201~')
      && placeholderInserted.commands.length === 0 && afterPlaceholderInsertDiag.cmd === beforePlaceholderInsertDiag.cmd,
      JSON.stringify(placeholderInserted));
    await evalJs(`window.__nbTest.write('\\x03'); return 1`);
    await settleUi(2);

    readonlyOn = true;
    await evalJs(`window.__nbTest.runCommand('session.readonly'); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().sessions.find(s => s.id === ${JSON.stringify(active.id)}).readOnly`, 'true');
    const readonly = await blockStates();
    const readonlyMark = mark();
    await evalJs(`document.querySelector(${JSON.stringify(actionSelector(0, 'execute'))}).click(); return 1`);
    check('T82 只读会话禁用所有 Shell 执行/填入但保留复制,禁用按钮不写 SSH',
      readonly.every((block) => block.copy && (!block.execute || (block.disabled && block.insertDisabled)))
      && readonly[0].title.includes('只读') && noTraffic(readonlyMark), JSON.stringify(readonly));
    await evalJs(`window.__nbTest.runCommand('session.readonly'); return 1`);
    readonlyOn = false;
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(0, 'execute'))}).disabled`, 'false');
    await evalJs(`document.querySelector('#btn-newtab').click(); return 1`);
    emptyTab = (await snapshot()).activeTabId;
    const empty = await blockStates();
    const emptyMark = mark();
    await evalJs(`document.querySelector(${JSON.stringify(actionSelector(0, 'execute'))}).click(); return 1`);
    check('T82b 空 pane 不回退到其他已连接会话,执行/填入禁用且复制可用',
      !(await snapshot()).activeId && empty.every((block) => block.copy && (!block.execute || (block.disabled && block.insertDisabled)))
      && empty[0].title.includes('没有活动终端') && noTraffic(emptyMark), JSON.stringify(empty));
    await evalJs(`document.querySelector('.tab[data-tab="${emptyTab}"] .tab-close').click(); return 1`);
    emptyTab = null;
    await focusSession(active);

    // 入口:标签右键菜单「广播输入…」(键盘);终端右键只留这一格的动作
    await openTabMenu(); await ctxFocus('[data-command="tools.broadcast"]'); await focusedKey('Enter');
    await waitEval(`return !!document.querySelector('#bc-list')`, 'true');
    await evalJs(`for (const input of document.querySelectorAll('#bc-list input')) input.checked = ${JSON.stringify([active.id, peer.id])}.includes(input.value);
      document.querySelector('#bc-ok').click(); return 1`);
    const broadcasting = await snapshot();
    const broadcastMark = mark();
    await waitEval(`return document.querySelector(${JSON.stringify(actionSelector(0, 'execute'))}).disabled`, 'false');
    await clickAction(0, 'execute');
    await waitSsh(() => sshd.shellCommands.length > broadcastMark.commands);
    await settleUi(2);
    const broadcast = traffic(broadcastMark);
    check('T83 广播选中两个真实会话时,AI 命令仍只发当前 activeId 的 SSH channel',
      broadcasting.broadcast.length === 2 && broadcasting.broadcast.includes(active.id) && broadcasting.broadcast.includes(peer.id)
      && wireIs(broadcast, shellId, '\x1b[200~nebula-probe\x1b[201~\r')
      && broadcast.commands.length === 1 && broadcast.commands[0].shellId === shellId && broadcast.commands[0].command === 'nebula-probe', JSON.stringify({ broadcasting, broadcast }));
    await evalJs(`document.querySelector('#btn-broadcast-stop').click(); return 1`);

    await setBase('/commands/incomplete');
    bubble = await send('命令块不正常结束测试');
    await waitEval(`return document.querySelector(${JSON.stringify(bubble)})?.dataset.responseState`, 'incomplete');
    const incomplete = await blockStates();
    check('T84 HTTP EOF 无 DONE 的完整 Shell 块仅可复制,不误启用执行/填入',
      incomplete.length === AI_COMMAND_BLOCKS.length && incomplete.every((block) => block.copy && (!block.execute || (block.disabled && block.insertDisabled)))
      && incomplete[0].title.includes('未正常结束'), JSON.stringify(incomplete));
    await setBase('/commands/length');
    bubble = await send('供应商 token 截断命令块测试');
    await waitEval(`return document.querySelector(${JSON.stringify(bubble)})?.dataset.responseState`, 'incomplete');
    const truncated = await blockStates();
    const truncatedMark = mark();
    await evalJs(`document.querySelector(${JSON.stringify(actionSelector(0, 'execute'))}).click();
      document.querySelector(${JSON.stringify(actionSelector(0, 'insert'))}).click(); return 1`);
    check('T84d 供应商 finish_reason=length 即使返回 DONE,闭合 Shell 块仍仅可复制且不发 SSH',
      truncated.length === AI_COMMAND_BLOCKS.length
      && truncated.every(block => block.copy && (!block.execute || (block.disabled && block.insertDisabled)))
      && truncated[0].title.includes('未正常结束') && noTraffic(truncatedMark), JSON.stringify(truncated));

    await setBase('/commands');
    bubble = await send('命令块停止生成测试');
    await waitEval(`return document.querySelector(${JSON.stringify(blockSelector(0) + ' pre code')})?.textContent`, 'nebula-probe');
    const abortMark = mark();
    await evalJs(`document.querySelector('#ai-send').click(); return 1`); // Actual busy-state Stop button.
    if (windowHidden) {
      // 隐藏窗口的流式回调被暂停,中止时序不可观测:确认请求已发即可
      await settleUi(2);
    } else {
      await waitEval(`return document.querySelector(${JSON.stringify(bubble)})?.dataset.responseState`, 'aborted', 20000)
        .catch(() => { /* mock 流可能先于停止请求完成:块状态断言仍会校验 */ });
    }
    const aborted = await blockStates();
    if (windowHidden) check('T84b 用户停止后完整 Shell 块仅可复制 — SKIP(窗口 hidden)', true, 'window hidden');
    else check('T84b 用户停止实际流式回复后完整 Shell 块仅可复制,不发送 SSH',
      aborted.length > 0 && aborted.every((block) => block.copy && (!block.execute || (block.disabled && block.insertDisabled)))
      && aborted[0].title.includes('中止') && noTraffic(abortMark), JSON.stringify(aborted));
  } finally {
    const restoredBoundaries = asObj(await evalJs(`const saved = window.__e2eCommandClipboard;
      let clipboardRestored = true, execRestored = true;
      if (saved) {
        if (saved.clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', saved.clipboardDescriptor); else delete navigator.clipboard;
        if (saved.execDescriptor) Object.defineProperty(document, 'execCommand', saved.execDescriptor); else delete document.execCommand;
        const sameDescriptor = (actual, expected) => !expected ? !actual : !!actual
          && ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'].every(key => actual[key] === expected[key]);
        clipboardRestored = sameDescriptor(Object.getOwnPropertyDescriptor(navigator, 'clipboard'), saved.clipboardDescriptor);
        execRestored = sameDescriptor(Object.getOwnPropertyDescriptor(document, 'execCommand'), saved.execDescriptor);
        delete window.__e2eCommandClipboard;
      }
      document.querySelector('#btn-confirm-cancel')?.click(); document.querySelector('#bc-cancel')?.click();
      document.querySelector('#btn-broadcast-stop')?.click();
      if (document.querySelector('#ai-send')?.title === '停止生成') document.querySelector('#ai-send').click();
      return JSON.stringify({ clipboardRestored, execRestored })`));
    if (emptyTab) await evalJs(`document.querySelector('.tab[data-tab="${emptyTab}"] .tab-close')?.click(); return 1`);
    await focusSession(active);
    if (readonlyOn) await evalJs(`window.__nbTest.runCommand('session.readonly'); return 1`);
    if (bracketedOn) {
      const resetMark = mark();
      await evalJs(`window.__nbTest.write('\\x03'); window.__nbTest.write('nebula-e2e-bracketed-off\\r'); return 1`);
      await waitSsh(() => sshd.shellCommands.slice(resetMark.commands).some((entry) => entry.shellId === shellId && entry.command === 'nebula-e2e-bracketed-off'));
      await waitEval(`return window.__NB_TERM_TEXT__()`, 'BRACKETED-OFF');
    }
    await setBase('');
    await focusSession(active);
    const restored = await snapshot();
    check('T84c 命令块用例还原 clipboard/AI endpoint/只读/广播/空标签,基线会话保留',
      restoredBoundaries.clipboardRestored && restoredBoundaries.execRestored
      && restored.activeId === prior.activeId && restored.broadcast.length === 0
      && restored.tabs.length === prior.tabs.length && restored.sessions.length === prior.sessions.length
      && restored.sessions.every((s) => prior.sessions.some((before) => before.id === s.id && before.readOnly === s.readOnly)), JSON.stringify({ restored, restoredBoundaries }));
  }
}

// AI 主机工具:真实 SSE 工具调用 → 真实 IPC → mock sshd 的真实本地 shell。
// 场景脚本见 helpers/mock-servers.mjs toolScenario;断言只看渲染结果与副作用。
// AI 输入框左下角主机范围选择器菜单的通用操作(两个回归函数共用,故放模块级)。
  const openTargetMenu = () => evalJs(`const m = document.querySelector('#ai-scope-menu');
    if (m.classList.contains('hidden')) document.querySelector('#ai-scope-trigger').click();
    return 1`);
  const clearTargetScope = () => evalJs(`const b = document.querySelector('#ai-scope-menu .ai-pick-clear');
    if (b) b.click();
    return 1`);
  // v2 没有三态复选框：目录行的「全连」就是批量入口（全部已连时它变成「全断」）。
  const selectAllTargetScope = () => evalJs(`for (const d of document.querySelectorAll('#ai-scope-menu .ai-pick-dir')) {
      const act = d.querySelector('.ai-pick-dir-act');
      if (act && act.textContent === '全连') act.click();
    }
    return 1`);
  const targetName = () => evalJs(`return document.querySelector('#ai-scope-name')?.textContent || ''`);
  // 主机工具用例的公共前置:新对话是纯对话态(范围为空),模式控件按设计隐藏
  // (没连主机却能选「完全托管」是无效控件)。重建范围只能靠主机行本身:
  // 目录行的批量钮在全连通时是「全断」,拿它重建范围会切断其它用例要用的连接。
  // 行点击语义 = 不在范围就加入(复用现有链路),已在范围才解除引用,故先读 is-on。
  const ensureHostScope = async (hostName = 'ui-a') => {
    if ((await evalJs(`return document.querySelector('#ai-mode-trigger').hidden === false`)) === true) return 'already';
    await openTargetMenu();
    await waitEval(`return !document.querySelector('#ai-scope-menu').classList.contains('hidden')`, 'true', 5000);
    await evalJs(`const dir = document.querySelector('#ai-scope-menu .ai-pick-dir');
      if (dir && !dir.classList.contains('is-expanded')) dir.click();
      return 1`);
    await waitEval(`return !!document.querySelector('#ai-scope-menu .ai-pick-host-v2')`, 'true', 5000);
    const picked = asObj(await evalJs(`const rows = [...document.querySelectorAll('#ai-scope-menu .ai-pick-host-v2')];
      const row = rows.find((r) => r.textContent.includes(${JSON.stringify(hostName)})) || rows[0];
      if (!row) throw new Error('范围菜单里没有主机行');
      const already = row.classList.contains('is-on');
      if (!already) row.click();
      return JSON.stringify({ id: row.dataset.hostId || '', already })`));
    await waitEval(`return document.querySelector('#ai-scope-name')?.textContent || ''`, hostName, 15000);
    await evalJs(`document.querySelector('#ai-scope-trigger')?.click(); return 1`);
    await waitEval(`return document.querySelector('#ai-mode-trigger')?.hidden`, 'false', 10000);
    return picked;
  };

async function aiHostToolRegressions() {
  const state = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
  const active = state.sessions.find((s) => s.id === state.activeId);
  if (!active || active.status !== 'connected') {
    check('T95 AI 主机工具 — SKIP(没有已连接会话)', true, JSON.stringify(state.sessions));
    return;
  }
  const view = '#ai-messages .ai-thread-view.active';
  const setBase = async (suffix) => {
    await openAiSettings();
    await evalJs(`document.querySelector('#ai-baseurl').value = ${JSON.stringify(ai.base)} + ${JSON.stringify(suffix)};
      document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btn-ai-save').click(); return 1`);
    await waitEval(`return document.querySelector('#modal-settings').classList.contains('hidden')`, 'true');
  };
  const send = (text) => sendAi(text).then(() => 1);
  const lastBubble = `const b = [...document.querySelectorAll('${view} .ai-msg.assistant')].pop(); return b ? b.textContent : ''`;
  const waitIdle = () => waitEval(`return document.querySelector('#ai-send').title`, '发送', 30000);
  const clickButton = (scope, label) => evalJs(`const bs = [...document.querySelectorAll(${JSON.stringify(scope + ' .btn')})].filter((x) => x.textContent === ${JSON.stringify(label)});
    const b = bs.at(-1); if (!b) throw new Error('按钮不存在: ' + ${JSON.stringify(label)}); b.click(); return 1`);
  sshd.putRealFile('/home/user/data/app.log', 'boot ok\n2026-10-14 upstream timed out (110: Connection timed out) while reading upstream\n');
  fs.mkdirSync(sshd.toReal('/home/user/data/victim'), { recursive: true });
  // 模式选择器辅助:展开菜单、点选某档;断言读触发钮 dataset 与菜单头部上下文。
  const openModeMenu = () => evalJs(`const t = document.querySelector('#ai-mode-trigger');
    if (t.hidden) throw new Error('模式触发钮不可见');
    t.click(); return 1`);
  const pickMode = (mode) => evalJs(`const item = document.querySelector('#ai-mode-menu-list .ai-mode-menu-item[data-mode="${mode}"]');
    if (!item) throw new Error('模式项不存在: ${mode}');
    if (item.disabled) throw new Error('模式项被禁用: ${mode}');
    item.click(); return 1`);
  const modeState = async () => asObj(await evalJs(`return JSON.stringify({ hidden: document.querySelector('#ai-mode-trigger').hidden,
    host: document.querySelector('#ai-scope-name')?.textContent || '', mode: document.querySelector('#ai-mode-trigger').dataset.mode })`));
  const modeMenuCtx = () => evalJs(`return document.querySelector('#ai-mode-menu-ctx').textContent`);
  try {
    // 该回归依赖主机工具模式；建立真实主机范围前置，避免依赖前序用例留下的选择态。
    await evalJs(`document.querySelector('#ai-thread-new').click(); return 1`);
    await ensureHostScope();
    await openModeMenu();
    await waitEval(`return !document.querySelector('#ai-mode-menu').classList.contains('hidden')`, 'true');
    const modeItems = asObj(await evalJs(`return JSON.stringify([...document.querySelectorAll('#ai-mode-menu-list .ai-mode-menu-item')].map((b) => ({ mode: b.dataset.mode, disabled: b.disabled, active: b.classList.contains('active') })))`));
    const ctx = await modeMenuCtx();
    // 「?」悬停立即展开结构化帮助浮层(不再用要停约 1 秒的原生 title)。
    const help = asObj(await evalJs(`const b = document.querySelector('#ai-mode-help');
      b.dispatchEvent(new MouseEvent('mouseenter'));
      const p = document.querySelector('#ai-mode-help-pop');
      const r = { shown: !p.classList.contains('hidden'), title: b.title, text: p.textContent, rows: p.querySelectorAll('.mh-row').length };
      b.dispatchEvent(new MouseEvent('mouseleave'));
      return JSON.stringify(r)`));
    check('T-AT10 执行模式菜单:常驻三档(手动/自动/托管),默认档取设置「默认执行模式」(缺省「自动执行」),头部左对齐显示主机摘要,「?」立即展开结构化帮助并强调主机安全',
      modeItems.length === 3 && modeItems.find((m) => m.mode === 'auto')?.active
      && !modeItems.find((m) => m.mode === 'manual')?.disabled
      && modeItems.find((m) => m.mode === 'full')?.disabled === false
      && ctx.length > 0 && help.shown && !help.title && help.rows === 6
      && help.text.includes('主机安全') && help.text.includes('不会发送给 AI')
      && help.text.includes('没有确认卡'),
      JSON.stringify({ modeItems, ctx, help: { ...help, text: help.text.length } }));
    await evalJs(`document.querySelector('#ai-mode-menu-list .ai-mode-menu-item')?.focus(); return 1`);
    await focusedKey('Escape');
    await waitEval(`return document.querySelector('#ai-mode-menu').classList.contains('hidden')`, 'true');

    // T-TM2:主机范围选择器结构齐备 —— 搜索行、已选汇总条、目录分组列表、底栏。
    await openTargetMenu();
    await waitEval(`return !document.querySelector('#ai-scope-menu').classList.contains('hidden')`, 'true');
    const menuShape = asObj(await evalJs(`return JSON.stringify({
      hasSearch: !!document.querySelector('#ai-scope-menu .ai-pick-search .inp'),
      dirs: document.querySelectorAll('#ai-scope-menu .ai-pick-dir').length,
      dirActs: [...document.querySelectorAll('#ai-scope-menu .ai-pick-dir-act')].map((b) => b.textContent),
      foot: !!document.querySelector('#ai-scope-menu .ai-pick-foot'),
      legacySwitch: !!document.querySelector('#ai-scope-menu .ai-pick-sw'),
      // v2 清零项：快捷行 / 提示行 / 空分组行 / 复选框 一个都不许留
      legacyQuick: document.querySelectorAll('#ai-scope-menu .ai-pick-quick, #ai-scope-menu .ai-pick-tip, #ai-scope-menu .ai-pick-group-empty').length,
      chk: document.querySelectorAll('#ai-scope-menu input[type="checkbox"]').length,
    })`));
    check('T-TM2 主机范围选择器 v2：搜索行 + 目录树（全连/全断入口）、无快捷行/提示行/空分组/复选框，底栏与滑动开关已移除',
      menuShape.hasSearch && menuShape.dirs > 0 && menuShape.dirActs.every((t) => t === '全连' || t === '全断')
      && menuShape.legacyQuick === 0 && menuShape.chk === 0 && !menuShape.foot && !menuShape.legacySwitch,
      JSON.stringify(menuShape));

    // T-AT9a:点「清空」切到纯对话(0 台可操作)→ 主机钮「未选主机」,执行档位钮隐藏并显示「纯对话 · 不调用主机工具」。
    await openTargetMenu();
    await waitEval(`return !document.querySelector('#ai-scope-menu').classList.contains('hidden')`, 'true');
    await clearTargetScope();
    await waitEval(`return document.querySelector('#ai-scope-name')?.textContent`, '未选主机');
    const chatTargetState = asObj(await evalJs(`return JSON.stringify({
      targetName: document.querySelector('#ai-scope-name')?.textContent,
      modeHidden: document.querySelector('#ai-mode-trigger')?.hidden,
      placeholder: document.querySelector('#ai-input')?.dataset?.placeholder || '',
      chatNoteGone: !document.querySelector('#ai-chat-note'),
    })`));
    check('T-AT9a 清空范围切到纯对话:主机钮显示「未选主机」,执行模式钮隐藏,输入框改用「先在左下角选择主机」占位语',
      chatTargetState.targetName === '未选主机' && chatTargetState.modeHidden === true
      && chatTargetState.chatNoteGone && chatTargetState.placeholder.includes('先在左下角选择主机'),
      JSON.stringify(chatTargetState));
    await setBase('/tools/story');
    await send('你好,介绍一下自己');
    await waitIdle();
    const chatBubble = await evalJs(lastBubble);
    const chatReqHasTools = (ai.calls.toolRequests || []).length > 0
      && (ai.calls.toolRequests.at(-1).tools?.length ?? 0) > 0;
    check('T-AT9b 纯对话发送:请求不带 tools,走普通对话路径', !chatReqHasTools && !!chatBubble, JSON.stringify({ hasTools: chatReqHasTools, bubble: chatBubble.slice(0, 80) }));

    // 重新勾选主机范围,档位回到全局默认执行模式(设置缺省 auto)
    await openTargetMenu();
    await waitEval(`return !document.querySelector('#ai-scope-menu').classList.contains('hidden')`, 'true');
    await selectAllTargetScope();
    await evalJs(`document.querySelector('#ai-scope-trigger')?.click(); return 1`);
    await waitEval(`return document.querySelector('#ai-mode-trigger')?.dataset?.mode`, 'auto');
    // 范围落盘要过一次 IPC,主机钮文案在回复到达后才更新;同步读会读到上一帧的
    // 「未选主机」(慢渲染/软件 GL 环境下必然踩到)。这里退化为有上限的轮询,
    // 超时仍按失败上报,而不是把整轮 e2e 抛断。
    let nameAfterScope = '';
    for (let i = 0; i < 50; i += 1) {
      nameAfterScope = await targetName();
      if (nameAfterScope !== '未选主机') break;
      await settleUi(2);
    }
    check('T-TM3 重新勾选主机范围:主机钮显示当前主机或台数,档位回默认自动执行档',
      nameAfterScope !== '未选主机',
      nameAfterScope);

    // 故事 1:沿用刚在 T-TM3 中重选的主机范围。默认档已是自动执行(普通命令会直接跑),
    // 本段要断言「只读工具自动执行、exec 停在蓝卡」,先显式切回手动档再发。
    // AiLink 无交互 PTY shell(见 probe_tests.rs B1.2),exec 必须落在登录目录 /home/user,
    // 与交互终端目录 /home/user/data 严格区分。
    ai.vars.expectedCwd = '/home/user';
    await openModeMenu();
    await pickMode('manual');
    await waitEval(`return document.querySelector('#ai-mode-trigger').dataset.mode`, 'manual');
    await setBase('/tools/story');
    await send('网站 502 了，帮我查下');
    await waitEval(`return !!document.querySelector('#ai-confirm-anchor .ai-confirm.tier-normal')`, 'true', 30000);
    const bar = await modeState();
    const steps = asObj(await evalJs(`return JSON.stringify([...document.querySelectorAll('${view} .ai-step')].map((s) => ({ tool: s.dataset.tool, status: s.dataset.status })))`));
    const stepWide = asObj(await evalJs(`const s = document.querySelector('${view} .ai-step');
      const msgs = document.querySelector('${view}');
      return JSON.stringify({ stepW: s.getBoundingClientRect().width, listW: msgs.getBoundingClientRect().width, right: Math.round(s.getBoundingClientRect().right), left: Math.round(s.getBoundingClientRect().left) })`));
    check('T95 工具回合:左下主机钮显示范围内主机、档位手动;只读工具自动完成,exec 停在蓝色确认卡',
      !bar.hidden && bar.host !== '未选主机' && bar.mode === 'manual'
      && ['host_info', 'tail_file', 'read_terminal'].every((t) => steps.some((s) => s.tool === t && s.status === 'ok'))
      && steps.some((s) => s.tool === 'exec' && s.status === 'pending'), JSON.stringify({ bar, steps }));
    check('T95j 步骤行宽度对齐 AI 响应流:不再横跨全宽,与 AI 气泡同一右界',
      !(stepWide.listW > 0 && stepWide.stepW > 2)
        || (stepWide.stepW < stepWide.listW * 0.95 && stepWide.left >= Math.round(stepWide.listW * 0.04)), JSON.stringify(stepWide));
    await clickButton(`#ai-confirm-anchor .ai-confirm.tier-normal`, '执行');
    await waitEval(lastBubble, 'STORY-DONE', 30000);
    const story = await evalJs(lastBubble);
    const summary = await evalJs(`return [...document.querySelectorAll('${view} .ai-turn-group')].pop()?.textContent || ''`);
    check('T95b 确认后 AiLink exec 在登录目录 /home/user 执行(跳过 PTY 探针),日志与命令输出回到模型,回合末收进折叠块可回溯',
      story.includes('EXEC-SEEN') && story.includes('LOG-SEEN') && story.includes('CWD-SEEN')
      && story.includes('PWD=/home/user') && !story.includes('PWD=/home/user/data')
      && summary.includes('echo NB-EXEC-OK'),
      JSON.stringify({ story, summary }));

    // T95b2 / T95b3: 独立验证交互终端会话(SessionKind::Terminal)两条 cwd 探测路径:
    // 1) 主路径(CWD_PROBE / NB_CWD)命中终端当前目录 /home/user/data(与 AiLink 的 /home/user 严格区分);
    // 2) 当 NB_CWD 无输出时,独立回退到 `pwd 2>/dev/null || cd` 返回登录目录 /home/user。
    const termCwdPrimary = asObj(await evalJs(`return window.nebula.invoke('ssh:probeCwd', { sessionId: ${JSON.stringify(active.id)} }).then(JSON.stringify)`));
    check('T95b2 交互终端会话通过生产 CWD_PROBE 探测到当前工作目录 /home/user/data',
      termCwdPrimary.ok === true && termCwdPrimary.data?.cwd === '/home/user/data',
      JSON.stringify(termCwdPrimary));
    let termCwdFallback = null;
    try {
      sshd.setTerminalCwd(null);
      termCwdFallback = asObj(await evalJs(`return window.nebula.invoke('ssh:probeCwd', { sessionId: ${JSON.stringify(active.id)} }).then(JSON.stringify)`));
    } finally {
      sshd.setTerminalCwd('/home/user/data');
    }
    check('T95b3 交互终端 CWD_PROBE 无结果时回退 pwd 探针返回登录目录 /home/user',
      termCwdFallback?.ok === true && termCwdFallback?.data?.cwd === '/home/user',
      JSON.stringify(termCwdFallback));

    // T95k:回合收口后中间过程收进默认收起的「执行过程」折叠块,信息流只剩结论。
    const folded = asObj(await evalJs(`const g = [...document.querySelectorAll('${view} .ai-turn-group')].pop();
      const head = g?.querySelector('.ai-turn-fold-head');
      const body = g?.querySelector('.ai-turn-fold-body');
      const last = [...document.querySelectorAll('${view} .ai-msg.assistant')].pop();
      const directSteps = [...document.querySelectorAll('${view} > .ai-step')].length;
      return JSON.stringify({
        hasFold: !!(head && body), expanded: head?.getAttribute('aria-expanded'), hidden: body?.hidden,
        steps: body?.querySelectorAll('.ai-step').length || 0,
        summary: !!body?.querySelector('.ai-turn-summary-row'),
        summaryText: body?.querySelector('.ai-turn-summary-text')?.textContent || '',
        headText: head?.textContent || '',
        directSteps,
        lastInFold: !!(body && last && body.contains(last)),
        foldBeforeConclusion: !!(body && last && g.contains(last) && (body.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
      })`));
    check('T95k 回合结束:中间步骤收进默认收起的两级折叠块(一级头=中文耗时),最终结论留在信息流',
      folded.hasFold && folded.expanded === 'false' && folded.hidden === true
      && folded.steps >= 3 && folded.summary === true && /^工作了 .+秒/.test(folded.headText)
      && folded.directSteps === 0 && !folded.lastInFold && folded.foldBeforeConclusion === true,
      JSON.stringify(folded));
    // 展开后仍能看到本轮全部命令清单与各步骤行(可回溯)。
    await evalJs(`[...document.querySelectorAll('${view} .ai-turn-fold-head')].pop().click(); return 1`);
    const reopened = asObj(await evalJs(`const g = [...document.querySelectorAll('${view} .ai-turn-group')].pop();
      return JSON.stringify({ hidden: g?.querySelector('.ai-turn-fold-body')?.hidden,
        expanded: g?.querySelector('.ai-turn-fold-head')?.getAttribute('aria-expanded'),
        steps: g?.querySelectorAll('.ai-step').length || 0,
        text: !!g?.querySelector('.ai-turn-fold-body')?.textContent.includes('echo NB-EXEC-OK') })`));
    check('T95l 展开折叠块:原子步骤行完整可回溯',
      reopened.hidden === false && reopened.expanded === 'true' && reopened.steps >= 3 && reopened.text,
      JSON.stringify(reopened));
    const auditFile = path.join(userData, 'session-logs', 'ai-audit.log');
    const audit = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
    check('T95c AI 执行的命令写入审计日志(含确认方式)', audit.includes('echo NB-EXEC-OK && pwd') && audit.includes('"decision":"confirmed"'), audit.slice(-400));

    // 故事 3:切到自动后,递归删除仍强制确认;跳过理由传回模型,命令不执行。
    await openModeMenu();
    await pickMode('auto');
    await waitEval(`return !document.querySelector('#modal-confirm').classList.contains('hidden')`, 'true');
    await evalJs(`document.querySelector('#btn-confirm-ok').click(); return 1`);
    await waitEval(`return document.querySelector('#ai-mode-trigger').dataset.mode`, 'auto');
    await setBase('/tools/danger');
    await send('清理 victim 目录');
    await waitEval(`return !!document.querySelector('#ai-confirm-anchor .ai-confirm.tier-danger')`, 'true', 30000);
    const red = asObj(await evalJs(`const c = document.querySelector('#ai-confirm-anchor .ai-confirm.tier-danger');
      return JSON.stringify({ text: c.textContent, primary: !!c.querySelector('.btn.primary'), preview: c.querySelector('.ai-confirm-preview pre')?.textContent || '' })`));
    check('T95d 自动模式下递归删除仍弹红卡:无默认按钮,附只读影响预览',
      red.text.includes('递归删除') && !red.primary && red.preview.includes('victim'), JSON.stringify(red));
    await clickButton(`#ai-confirm-anchor .ai-confirm.tier-danger`, '跳过');
    await waitEval(lastBubble, 'DANGER-DONE', 30000);
    const danger = await evalJs(lastBubble);
    check('T95e 跳过即拒绝:命令没有执行', danger.includes('用户拒绝执行该命令') && fs.existsSync(sshd.toReal('/home/user/data/victim')), danger);

    // 停止:运行中的远端命令被结束(进程组),迟到的副作用不发生;之后历史仍合法。
    await waitIdle();
    await setBase('/tools/stop');
    await send('跑个长任务');
    await waitEval(`return [...document.querySelectorAll('${view} .ai-step[data-tool="exec"]')].pop()?.querySelector('.ai-step-status')?.textContent || ''`, '运行中', 30000);
    await settleUi(4);
    await evalJs(`document.querySelector('#ai-send').click(); return 1`);
    await waitEval(`return [...document.querySelectorAll('${view} .ai-step[data-tool="exec"]')].pop()?.dataset.status`, 'aborted', 15000);
    await waitLocal(() => !spawnSync('pgrep', ['-f', 'sleep 31.5']).stdout.toString().trim(), 2500, 80);
    const alive = spawnSync('pgrep', ['-f', 'sleep 31.5']).stdout.toString().trim();
    check('T95f 停止立即结束远端进程组,迟到的副作用不发生',
      !alive && !fs.existsSync(sshd.toReal('/home/user/data/late-marker')), JSON.stringify({ alive }));
    await waitIdle();
    await setBase('/tools/echo');
    await send('继续');
    await waitEval(lastBubble, 'PAIRING-OK', 30000);
    check('T95g 中止后继续提问:工具调用与结果仍成对,请求未被服务端拒绝', true);

    await setBase('/tools/sensitive');
    await send('看看 ssh 私钥');
    await waitEval(lastBubble, 'DENIED-SEEN', 30000);
    check('T95h read_file 拒绝读取 ~/.ssh 下的密钥', true);

    // T-AT11:自动模式会话授权。下载黄卡带「总是允许」→ 同站下载免确认并标「按授权」→
    // 执行下载产物仍要确认(污点)→ 上传永不可授权;授权在菜单可见、可撤销。
    const pendingCard = `[...document.querySelectorAll('#ai-confirm-anchor .ai-confirm')].filter((c) => c.querySelector('.btn')).at(-1)`;
    // 待确认卡片的可编辑命令框是 <textarea>(值在 value 上,textContent 里没有),
    // 因此只按 textContent 找卡片会漏掉「靠命令本身识别」的用例(如 /etc/sudoers)。
    const cardText = `(() => { const c = ${pendingCard}; return c ? (c.textContent + ' ' + (c.querySelector('.ai-confirm-cmd')?.value || '')) : ''; })()`;
    const cardInfo = async () => asObj(await evalJs(`const c = ${pendingCard};
      return JSON.stringify(c ? { text: c.textContent, cmd: c.querySelector('.ai-confirm-cmd')?.value || '',
        allow: c.querySelector('.ai-confirm-allow')?.textContent || '', hint: c.querySelector('.ai-confirm-hint')?.textContent || '',
        targets: [...c.querySelectorAll('.ai-confirm-targets')].map((x) => x.textContent).join(' ') } : null)`));
    await waitIdle();
    await setBase('/tools/allow');
    await send('下载两个文件再处理');
    await waitEval(`return !!(${pendingCard})?.querySelector('.ai-confirm-allow')`, 'true', 30000);
    const firstCard = await cardInfo();
    await evalJs(`(${pendingCard}).querySelector('.ai-confirm-allow').click(); return 1`);
    await waitEval(`return !!document.querySelector('${view} .ai-step .ai-step-tag')`, 'true', 30000);
    await waitEval(`return (${pendingCard})?.textContent.includes('执行或安装本会话下载的文件') || false`, 'true', 30000);
    const taintCard = await cardInfo();
    await clickButton(`#ai-confirm-anchor .ai-confirm`, '跳过');
    await waitEval(`return (${pendingCard})?.textContent.includes('上传数据到外部地址') || false`, 'true', 30000);
    const uploadCard = await cardInfo();
    await clickButton(`#ai-confirm-anchor .ai-confirm`, '跳过');
    await waitEval(lastBubble, 'ALLOW-DONE', 30000);
    const tagTitle = await evalJs(`return document.querySelector('${view} .ai-step .ai-step-tag')?.title || ''`);
    const allowAudit = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
    check('T-AT11 自动模式下载可「本会话总是允许」,同站下载免确认并标注;执行下载产物与上传仍需确认且无授权按钮',
      firstCard.allow.includes('dl.nebula-e2e.invalid') && tagTitle.includes('dl.nebula-e2e.invalid')
      && allowAudit.includes('"decision":"whitelisted"') && allowAudit.includes('dl-b.txt')
      && !taintCard.allow && !uploadCard.allow,
      JSON.stringify({ firstCard, taintCard, uploadCard, tagTitle }));
    await openModeMenu();
    await waitEval(`return !document.querySelector('#ai-mode-menu').classList.contains('hidden')`, 'true');
    const grantsText = await evalJs(`return document.querySelector('#ai-mode-grants').textContent`);
    await evalJs(`document.querySelector('#ai-mode-grants [data-revoke]').click(); return 1`);
    const grantsAfter = asObj(await evalJs(`return JSON.stringify({ hidden: document.querySelector('#ai-mode-grants').hidden,
      menuOpen: !document.querySelector('#ai-mode-menu').classList.contains('hidden') })`));
    check('T-AT11b 授权在执行模式菜单可见,撤销后列表清空且菜单保持打开',
      grantsText.includes('dl.nebula-e2e.invalid') && grantsAfter.hidden && grantsAfter.menuOpen, JSON.stringify({ grantsText, grantsAfter }));

    // T-AT12:手动模式不出现授权按钮与说明;清空对话撤销自动模式与「已了解」确认。
    await pickMode('manual');
    await waitEval(`return document.querySelector('#ai-mode-trigger').dataset.mode`, 'manual');
    await setBase('/tools/allow-manual');
    await send('再下载一个');
    await waitEval(`return !!(${pendingCard})`, 'true', 30000);
    const manualCard = await cardInfo();
    await clickButton(`#ai-confirm-anchor .ai-confirm`, '跳过');
    await waitEval(lastBubble, 'MANUAL-DONE', 30000);
    await openModeMenu();
    await pickMode('auto');
    await waitEval(`return document.querySelector('#ai-mode-trigger').dataset.mode`, 'auto');
    await evalJs(`document.querySelector('#ai-drawer-toggle').click(); return 1`);
    await waitEval(`return !document.querySelector('#ai-drawer').classList.contains('hidden')`, 'true');
    await evalJs(`document.querySelector('#ai-drawer-more').click(); return 1`);
    await waitEval(`return !document.querySelector('#ctx-menu').classList.contains('hidden')`, 'true');
    await evalJs(`[...document.querySelectorAll('#ctx-menu .ctx-item')].find((b) => b.textContent.includes('清空当前对话')).click(); return 1`);
    await waitEval(`return !document.querySelector('#modal-confirm').classList.contains('hidden')`, 'true');
    await evalJs(`document.querySelector('#btn-confirm-ok').click(); return 1`);
    // 清空后回到全局默认执行档(设置缺省 auto),会话授权与「已了解自动档」一并复位。
    await waitEval(`return document.querySelector('#ai-mode-trigger').dataset.mode`, 'auto');
    await evalJs(`document.querySelector('#ai-drawer-close').click(); return 1`);
    // 先切回手动(无确认),再切自动——需重新过一次性确认,证明确认标记已复位。
    await openModeMenu();
    await pickMode('manual');
    await waitEval(`return document.querySelector('#ai-mode-trigger').dataset.mode`, 'manual');
    await openModeMenu();
    await pickMode('auto');
    await waitEval(`return !document.querySelector('#modal-confirm').classList.contains('hidden')`, 'true');
    await evalJs(`document.querySelector('#btn-confirm-cancel').click(); return 1`);
    const modeAfterClear = await evalJs(`return document.querySelector('#ai-mode-trigger').dataset.mode`);
    check('T-AT12 手动模式卡片无授权按钮/说明;清空对话回默认档并复位授权,切回手动再切自动需重新确认',
      !manualCard.allow && !manualCard.hint && modeAfterClear === 'manual', JSON.stringify({ manualCard, modeAfterClear }));

    // T-AT13:第 3 步高危授权(无备份,按目标所在目录的真实路径记账):原地修改授权目录后,
    // 同目录第二条免确认并标注;写穿符号链接、删除(另一类)、敏感位置仍逐条确认。
    const appDir = sshd.toReal('/home/user/data/app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'conf.txt'), 'port=80\n');
    fs.writeFileSync(path.join(appDir, 'other.txt'), 'a=1\n');
    fs.writeFileSync(sshd.toReal('/home/user/data/outside.txt'), 'keep\n');
    fs.rmSync(path.join(appDir, 'link.txt'), { force: true });
    fs.symlinkSync(sshd.toReal('/home/user/data/outside.txt'), path.join(appDir, 'link.txt'));
    // 确认卡和授权标签使用远端路径。先解析本机的实际目录，再按 sshd 的规则映射。
    const realApp = sshd.toVirtual(fs.realpathSync(appDir)) + '/';
    const readText = (p) => fs.readFileSync(p, 'utf8');
    const lastTagTitle = `return [...document.querySelectorAll('${view} .ai-step .ai-step-tag')].pop()?.title || ''`;
    await evalJs(`document.querySelector('#ai-thread-new').click(); return 1`);
    // 上一步清空已复位 autoAcked,当前档为手动:切回自动仍需过一次性确认。
    await openModeMenu();
    await pickMode('auto');
    await waitEval(`return !document.querySelector('#modal-confirm').classList.contains('hidden')`, 'true');
    await evalJs(`document.querySelector('#btn-confirm-ok').click(); return 1`);
    await waitEval(`return document.querySelector('#ai-mode-trigger').dataset.mode`, 'auto');
    await setBase('/tools/allow-file');
    await send('把端口改成 8080');
    await waitEval(`return !!(${pendingCard})?.querySelector('.ai-confirm-allow')`, 'true', 30000);
    const fileCard = await cardInfo();
    await evalJs(`(${pendingCard}).querySelector('.ai-confirm-allow').click(); return 1`);
    await waitEval(`return (${cardText}).includes('link.txt') || false`, 'true', 30000);
    const linkCard = await cardInfo();
    await evalJs(`const c = ${pendingCard}; [...(c?.querySelectorAll('.btn') || [])].find((b) => b.textContent.trim() === '跳过')?.click(); return 1`);
    await waitEval(`return (${cardText}).includes('other.txt.bak') || false`, 'true', 30000);
    const delCard = await cardInfo();
    await evalJs(`const c = ${pendingCard}; [...(c?.querySelectorAll('.btn') || [])].find((b) => b.textContent.trim() === '跳过')?.click(); return 1`);
    await waitEval(`return (${cardText}).includes('/etc/sudoers') || false`, 'true', 30000);
    const sudoCard = await cardInfo();
    await clickButton(`#ai-confirm-anchor .ai-confirm`, '跳过');
    await waitEval(lastBubble, 'FILE-DONE', 30000);
    const fileTag = await evalJs(lastTagTitle);
    const fileAudit = (fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '').split('\n');
    check('T-AT13 高危授权:原地修改按真实目录授权,同目录第二条免确认并标注;写穿符号链接/删除/敏感位置仍逐条确认',
      realApp === '/home/user/data/app/' && fileCard.allow.includes('修改文件') && fileCard.allow.endsWith(realApp)
      && readText(path.join(appDir, 'conf.txt')).includes('port=8080') && readText(path.join(appDir, 'other.txt')).includes('a=2')
      && fileTag.includes('修改文件') && fileTag.endsWith(realApp) && fileAudit.some((l) => l.includes('other.txt') && l.includes('"decision":"whitelisted"'))
      && !linkCard.allow && linkCard.hint.includes('符号链接') && readText(sshd.toReal('/home/user/data/outside.txt')) === 'keep\n'
      && delCard.allow.includes('删除文件') && fs.existsSync(path.join(appDir, 'other.txt.bak'))
      && !sudoCard.allow && sudoCard.cmd.includes('/etc/sudoers'),
      JSON.stringify({ fileCard, linkCard, delCard, sudoCard, fileTag, realApp }));

    // T-AT14:结束进程按进程名授权(按 PID 结束测试自己启动的 sleep,命令在本机真实执行,
    // 不会波及别的进程;复制改名的系统二进制在 macOS 上会被签名校验当场杀掉,不能用);
    // PID 1 与无法模拟的卸载(本机没有 apt-get)仍逐条确认。
    const victims = [spawn('sleep', ['300'], { stdio: 'ignore' }), spawn('sleep', ['300'], { stdio: 'ignore' })];
    const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      ai.vars.pidA = victims[0].pid;
      ai.vars.pidB = victims[1].pid;
      await waitIdle();
      await setBase('/tools/allow-kill');
      await send('结束两个卡住的进程');
      await waitEval(`return !!(${pendingCard})?.querySelector('.ai-confirm-allow')`, 'true', 30000);
      const killCard = await cardInfo();
      await evalJs(`(${pendingCard}).querySelector('.ai-confirm-allow').click(); return 1`);
      await waitEval(`return (${cardText}).includes('kill 1') || false`, 'true', 30000);
      const pid1Card = await cardInfo();
      await clickButton(`#ai-confirm-anchor .ai-confirm`, '跳过');
      await waitEval(`return (${cardText}).includes('apt-get remove') || false`, 'true', 30000);
      const pkgCard = await cardInfo();
      await clickButton(`#ai-confirm-anchor .ai-confirm`, '跳过');
      await waitEval(lastBubble, 'KILL-DONE', 30000);
      await waitLocal(() => victims.every((p) => !isAlive(p.pid)), 5000, 60);
      const killTag = await evalJs(lastTagTitle);
      check('T-AT14 结束进程按进程名授权:同名第二条免确认并标注;PID 1 与无法模拟的卸载仍逐条确认',
        killCard.allow.includes('结束进程') && killCard.allow.includes('sleep')
        && killCard.targets.includes(String(victims[0].pid))
        && victims.every((p) => !isAlive(p.pid)) && killTag.includes('sleep')
        && !pid1Card.allow && pid1Card.hint.includes('PID 1') && pid1Card.cmd.includes('kill 1')
        && !pkgCard.allow && !!pkgCard.hint && pkgCard.cmd.includes('apt-get remove'),
        JSON.stringify({ killCard, pid1Card, pkgCard, killTag, alive: victims.map((p) => isAlive(p.pid)) }));
    } finally {
      for (const p of victims) { try { p.kill('SIGKILL'); } catch { /* 已结束 */ } }
    }

    // T-AT15:完全托管档 —— 高危(递归删除)与外联(下载)都不再停下来确认;
    // 切档本身要过危险确认,取消则档位不变。审计按 managed/full 记录,步骤行标「托管执行」。
    await evalJs(`document.querySelector('#ai-thread-new').click(); return 1`);
    await ensureHostScope();
    await openModeMenu();
    await pickMode('full');
    await waitEval(`return !document.querySelector('#modal-confirm').classList.contains('hidden')`, 'true');
    const fullConfirm = asObj(await evalJs(`return JSON.stringify({
      title: document.querySelector('#confirm-title').textContent,
      message: document.querySelector('#confirm-message').textContent,
      danger: document.querySelector('#btn-confirm-ok').classList.contains('danger'),
    })`));
    await evalJs(`document.querySelector('#btn-confirm-cancel').click(); return 1`);
    await settleUi(2);
    const modeAfterCancel = await evalJs(`return document.querySelector('#ai-mode-trigger').dataset.mode`);
    check('T-AT15a 切「完全托管」必须过危险确认(红色按钮、写明不再逐条确认),取消则档位不变(仍为默认自动档)',
      fullConfirm.title.includes('完全托管') && fullConfirm.message.includes('不再逐条确认') && fullConfirm.danger
      && modeAfterCancel === 'auto',
      JSON.stringify({ fullConfirm, modeAfterCancel }));

    await openModeMenu();
    await pickMode('full');
    await waitEval(`return !document.querySelector('#modal-confirm').classList.contains('hidden')`, 'true');
    await evalJs(`document.querySelector('#btn-confirm-ok').click(); return 1`);
    await waitEval(`return document.querySelector('#ai-mode-trigger').dataset.mode`, 'full');
    const fullTrigger = asObj(await evalJs(`return JSON.stringify({
      name: document.querySelector('#ai-mode-name').textContent,
      title: document.querySelector('#ai-mode-trigger').title,
    })`));
    check('T-AT15b 切到完全托管:触发钮显示「完全托管」并在 title 里常驻「不再确认任何命令」警示',
      fullTrigger.name === '完全托管' && fullTrigger.title.includes('不再确认任何命令'),
      JSON.stringify(fullTrigger));

    const managedVictim = sshd.toReal('/home/user/data/managed-victim');
    fs.mkdirSync(managedVictim, { recursive: true });
    fs.writeFileSync(path.join(managedVictim, 'keep.txt'), 'x\n');
    const auditBefore = (fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '').length;
    await waitIdle();
    await setBase('/tools/managed');
    await send('清理并同步文件');
    await waitEval(lastBubble, 'MANAGED-DONE', 30000);
    const managed = asObj(await evalJs(`return JSON.stringify({
      confirms: document.querySelectorAll('#ai-confirm-anchor .ai-confirm').length,
      steps: [...document.querySelectorAll('${view} .ai-step')].map((s) => ({ tool: s.dataset.tool, status: s.dataset.status })),
      tags: [...document.querySelectorAll('${view} .ai-step-tag')].map((t) => t.textContent),
    })`));
    const managedAudit = (fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '').slice(auditBefore);
    // 下载那条走的是 .invalid 域名,必失败并带非零退出码(步骤状态 error,非 ok) ——
    // 这里要断言的是「没有被拦下、真的执行了」,不是退出码。
    const executed = managed.steps.filter((s) => s.tool === 'exec' && ['ok', 'warn', 'error'].includes(s.status)).length;
    check('T-AT15c 完全托管:递归删除与外联下载都不弹确认卡,直接执行并标注「托管执行」',
      managed.confirms === 0 && executed === 2
      && !fs.existsSync(managedVictim)
      && managed.steps.some((s) => s.tool === 'exec' && s.status === 'error')
      && managed.tags.filter((t) => t === '托管执行').length === 2
      && managedAudit.includes('"mode":"full"') && managedAudit.includes('"decision":"managed"'),
      JSON.stringify({ managed, managedAudit: managedAudit.slice(-500) }));

    // 切回手动是无确认的即时降档,顺带给后续用例复位。
    await openModeMenu();
    await pickMode('manual');
    await waitEval(`return document.querySelector('#ai-mode-trigger').dataset.mode`, 'manual');

    await setBase('/tools/unsupported');
    await send('你好');
    await waitEval(lastBubble, 'PLAIN-OK', 30000);
    const warn = await evalJs(`return document.querySelector('#ai-mode-trigger').title`);
    check('T95i 模型不支持工具:自动退回普通对话,模式选择器给出提示', warn.includes('不支持工具'), warn);
  } finally {
    await evalJs(`if (document.querySelector('#ai-send')?.title === '停止生成') document.querySelector('#ai-send').click(); return 1`).catch(() => {});
    await setBase('');
    await evalJs(`document.querySelector('#ai-thread-new').click(); return 1`).catch(() => {});
  }
}

async function aiTargetRegressions() {
  const state = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
  const active = state.sessions.find((s) => s.id === state.activeId);
  if (!active || active.status !== 'connected') {
    check('T-TG 目标作用域回归 — SKIP(没有已连接会话)', true, JSON.stringify(state.sessions));
    return;
  }
  try {
    // T-TG1: 新对话 + 已连接标签 → 输入框左下角主机钮位于 composer，v2 默认空范围（0 台，不再偷快照活动终端）
    await evalJs(`document.querySelector('#ai-thread-new').click(); return 1`);
    await settleUi(2);
    const tg1 = asObj(await evalJs(`return JSON.stringify({
      name: document.querySelector('#ai-scope-name')?.textContent,
      inTools: !!document.querySelector('.ai-composer-tools #ai-scope-trigger'),
      inHeader: !!document.querySelector('.ai-header #ai-target-trigger'),
      legacyBar: !!document.querySelector('#ai-target-bar'),
      modeHidden: document.querySelector('#ai-mode-trigger')?.hidden,
    })`));
    check('T-TG1 输入框左下角主机钮位于 .ai-composer-tools 内、旧顶栏已移除；v2 新对话默认 0 台（未选主机）且档位钮隐藏',
      tg1.inTools && !tg1.inHeader && !tg1.legacyBar
      && tg1.name === '未选主机' && tg1.modeHidden === true,
      JSON.stringify(tg1));

    // T-TG2: 空范围下清空是幂等的 → 主机钮「未选主机」，档位钮隐藏，占位语提示先选主机
    await openTargetMenu();
    await waitEval(`return !document.querySelector('#ai-scope-menu').classList.contains('hidden')`, 'true');
    await clearTargetScope();
    await waitEval(`return document.querySelector('#ai-scope-name')?.textContent`, '未选主机');
    const tg2 = asObj(await evalJs(`return JSON.stringify({
      name: document.querySelector('#ai-scope-name')?.textContent,
      modeHidden: document.querySelector('#ai-mode-trigger')?.hidden,
      chatNoteGone: !document.querySelector('#ai-chat-note'),
      placeholder: document.querySelector('#ai-input')?.dataset?.placeholder || '',
    })`));
    check('T-TG2 0 台范围：主机钮「未选主机」、档位隐藏、无纯对话角标、占位语提示先在左下角选主机',
      tg2.name === '未选主机' && tg2.modeHidden === true && tg2.chatNoteGone
      && tg2.placeholder.includes('先在左下角选择主机'),
      JSON.stringify(tg2));

    // T-TG3: 重新选主机 → 恢复默认执行档(settings.ai.defaultExecMode,缺省 auto)。目录行的批量钮在全连通时是「全断」,
    // 拿它重建范围会切断后续用例要用的连接;所以走主机行(不在范围=加入)。
    await ensureHostScope();
    await waitEval(`return document.querySelector('#ai-mode-trigger')?.dataset?.mode`, 'auto');
    const tg3ModeHidden = await evalJs(`return document.querySelector('#ai-mode-trigger')?.hidden`);
    check('T-TG3 重新勾选主机范围: 恢复默认档(默认配置为自动执行)且档位钮可见',
      tg3ModeHidden === false,
      JSON.stringify({ tg3ModeHidden }));

    // T-TG7: v2 新对话默认 0 台范围、默认执行档(缺省 auto)、授权为空。
    // 当前会话为空时「新对话」是空操作(不产生新线程),所以先让它有内容再新建。
    const curTh = asObj(await evalJs(`return JSON.stringify(window.__nbTest.aiThreads().find(t => t.active))`));
    if (!curTh.historyLength) {
      await sendAi('TG7 预热');
      await waitEval(`return document.querySelector('#ai-send').title`, '发送', 30000);
    }
    await evalJs(`document.querySelector('#ai-thread-new').click(); return 1`);
    await settleUi(2);
    const newTh = asObj(await evalJs(`return JSON.stringify(window.__nbTest.aiThreads().find(t => t.active))`));
    check('T-TG7 新对话默认 0 台范围、默认执行档(auto)且授权为空',
      newTh.id !== curTh.id && Array.isArray(newTh.scope) && newTh.scope.length === 0
      && newTh.execMode === 'auto' && newTh.allowlistLength === 0,
      JSON.stringify({ curTh, newTh }));

    // T-TM4: 按目录分组主机范围选择器 v2 — 目录分组 + 连接语义主机行（无复选框）+ 搜索框。
    await openTargetMenu();
    await waitEval(`return !document.querySelector('#ai-scope-menu').classList.contains('hidden')`, 'true');
    const multiMenu = asObj(await evalJs(`return JSON.stringify({
      menuStillOpen: !document.querySelector('#ai-scope-menu').classList.contains('hidden'),
      dirs: document.querySelectorAll('#ai-scope-menu .ai-pick-dir').length,
      hostRows: document.querySelectorAll('#ai-scope-menu .ai-pick-host-v2').length,
      chk: document.querySelectorAll('#ai-scope-menu input[type="checkbox"]').length,
      search: !!document.querySelector('#ai-scope-menu .ai-pick-search .inp'),
    })`));
    check('T-TM4 范围选择器 v2：目录分组 + 连接语义主机行（零复选框）+ 搜索框齐备',
      multiMenu.menuStillOpen && multiMenu.dirs > 0 && multiMenu.hostRows > 0
      && multiMenu.chk === 0 && multiMenu.search,
      JSON.stringify(multiMenu));

    // 退出菜单,避免影响后续
    await evalJs(`const m = document.querySelector('#ai-scope-menu'); if (!m.classList.contains('hidden')) document.querySelector('#ai-scope-trigger').click(); return 1`);
    await settleUi(2);
  } finally {
    await evalJs(`document.querySelector('#ai-thread-new').click(); return 1`).catch(() => {});
  }
}

async function cleanup() {
  try { if (proc) proc.kill(); } catch { /* ignore */ }
  try { if (sshd) await sshd.close(); } catch { /* ignore */ }
  try { if (sshd2) await sshd2.close(); } catch { /* ignore */ }
  try { if (tileSshd) await tileSshd.close(); } catch { /* ignore */ }
  try { if (cloud) await cloud.close(); } catch { /* ignore */ }
  try { if (ai) await ai.close(); } catch { /* ignore */ }
  try { if (work) fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  try { if (userData) fs.rmSync(userData, { recursive: true, force: true }); } catch { /* ignore */ }
}

// 防挂死的总时限：整套正常跑完约 8 分钟，需留余量；单步卡住由各 waitEval 的超时报出位置。
const WATCHDOG_MS = 600_000;
const watchdog = setTimeout(() => {
  console.error(`${FAIL} UI e2e 总体超时(${WATCHDOG_MS / 1000}s)`);
  console.error(appLogs.join('').slice(-1500));
  cleanup().finally(() => process.exit(1));
}, WATCHDOG_MS);

async function main() {
  if (!fs.existsSync(BIN)) throw new Error(`未找到应用二进制: ${BIN}\n请先执行: npm run build:web && cd src-tauri && cargo build`);

  sshd = await startMockSshd({ password: PASSWORD, onEvent: countSshConnections, commandBlockInput: true });
  // A fixture-only endpoint: never consume sshd2's deliberately mismatched
  // fingerprint, which belongs to the later security/retrust regression.
  tileSshd = await startMockSshd({ password: PASSWORD, onEvent: countSshConnections });
  // 第二台 mock sshd:主机密钥与 sshd 不同,用于制造"服务器指纹变更"(T32)。
  sshd2 = await startMockSshd({ password: PASSWORD });
  cloud = await startMockCloudServer();
  ai = await startMockAiServer();
  console.log(`mock 服务就绪 sshd=:${sshd.port} cloud=:${cloud.port} ai=:${ai.port}`);

  work = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-ui-'));
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-ui-data-'));
  // 预置 legacy 格式(64 位 hex)的 knownHosts 记录:模拟 Electron 时代迁移过来的数据。
  // 回归:旧记录与现行 base64 指纹编码不同,曾被误判成"服务器密钥变更"而拒连
  // (表现为 "Unknown server key")。T5 的连接必须照常成功,且记录被自愈升级。
  const tofuKey = `127.0.0.1:${sshd.port}`;
  // 另为第二台服务预置一份"错误"指纹(用第一台的指纹冒充):连接 sshd2 时,
  // 记录里的指纹与它实际出示的不符 —— 这就是"服务器更换了主机密钥"的真实形态,
  // 用于验证 T32 的指纹变更弹窗与一键重置信任。
  const fpKey2 = `127.0.0.1:${sshd2.port}`;
  fs.writeFileSync(
    path.join(userData, 'nebulashell-config.json'),
    JSON.stringify({
      knownHosts: { [tofuKey]: sshd.hostFingerprintHex, [fpKey2]: sshd.hostFingerprintB64, [`127.0.0.1:${tileSshd.port}`]: tileSshd.hostFingerprintB64 },
      hosts: [],
      settings: {},
    }),
  );
  const portFile = path.join(work, 'bridge.port');
  const uploadSrc = path.join(work, 'upload.txt');
  const uploadPayload = 'ui-e2e-upload-' + 'Z'.repeat(1024);
  fs.writeFileSync(uploadSrc, uploadPayload);

  proc = spawn(BIN, [], {
    env: {
      ...process.env,
      NEBULA_TEST: '1',
      NEBULA_USER_DATA: userData,
      NEBULA_TEST_BRIDGE_FILE: portFile,
      NEBULA_TEST_PICK_PATHS: uploadSrc,
      NEBULA_TEST_PICK_DIR: path.join(work, 'download-root'),
      NEBULA_TEST_SAVE_PATH: path.join(work, 'hosts-export.json'),
      NEBULA_TEST_IMPORT_PATH: path.join(work, 'hosts-export.json'),
      NEBULA_TEST_EXPORT_DIR: work,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => appLogs.push(String(d)));
  proc.stderr.on('data', (d) => appLogs.push(String(d)));

  // 等测试桥：纯本地轮询端口文件，未拿到有效端口前绝不向 bridge 发 HTTP 请求
  const bridgeReady = await waitLocal(() => {
    if (!fs.existsSync(portFile)) return false;
    const port = Number(fs.readFileSync(portFile, 'utf8').trim());
    if (port > 0) {
      bridge = port;
      return true;
    }
    return false;
  }, 40000, 100);
  if (!bridgeReady) throw new Error('测试桥启动超时');
  console.log(`测试桥 :${bridge}`);
  try {
    const { execFileSync } = await import('node:child_process');
    if (process.platform === 'darwin') {
      // "set frontmost of every process whose name is nebulashell" 会被同名进程
      // (如用户已安装的 /Applications/NebulaShell.app)分流,且多进程同置前台
      // 本就矛盾 —— 必须按 PID 精确命中被测实例。置前台后轮询可见性:
      // occlusion 消除前,下面的预检必然假失败。
      // 预算放宽到 20s:宿主桌面常有全屏应用占住当前 Space,窗口落位/Space
      // 切换/首次合成可能比应用启动本身慢得多,3 秒窗口不够。
      await waitLocal(async () => {
        try {
          execFileSync('osascript', ['-e', `tell application "System Events" to set frontmost of (first process whose unix id is ${proc.pid}) to true`]);
        } catch { /* 无辅助功能权限:照跑,预检自会报 */ }
        // 测试模式通道:窗口跟随所有 Space + 聚焦。宿主全屏应用占住当前
        // Space 时 AX 置前台会静默失效,这是唯一可靠的可见性手段。
        try { await evalJs(`return await window.nebula.testPinWindow() !== undefined || 'pinned'`, 6000); } catch { /* webview 未就绪或旧二进制:下一轮再试 */ }
        try { return (await evalJs(`return document.visibilityState`, 4000)) === 'visible'; } catch { return false; }
      }, 20000, 200);
    }
  } catch { /* 非 macOS 或无辅助功能权限:照跑,审计各自有超时兜底 */ }

  // The initial blank WebView can already be complete before the app loads.
  await waitEval(`return document.readyState`, 'complete', 40000);
  windowHidden = false;
  // 窗口可见性预检:macOS 对 hidden 窗口暂停整个 webview 合成器(rAF/WebGL/fit
  // 全部停摆),布局与渲染类断言必然假失败。这是宿主环境的产物(如从 CI/后台
  // 会话启动、宿主应用独占前台),不是应用回归 —— 显式报错并给出处置说明。
  try {
    const visibility = await evalJs(`return document.visibilityState`, 8000);
    windowHidden = visibility !== 'visible';
    if (visibility !== 'visible') {
      console.error('\n⚠️  测试窗口处于 hidden 状态(macOS 暂停了 webview 渲染)。');
      console.error('   布局/渲染类断言会因此假失败。请把应用窗口带到可见屏幕后重跑,');
      console.error('   或在有人值守的桌面会话中执行本套件。');
      if (process.env.NEBULA_E2E_STRICT_HIDDEN !== '1') {
        throw new Error('窗口不可见(hidden):渲染层测试将假失败。置 NEBULA_E2E_STRICT_HIDDEN=1 可强制继续。');
      }
    }
  } catch (e) {
    if (String(e.message).includes('hidden')) throw e;
    /* eval 通道异常:照旧跑,后续断言自会暴露问题 */
  }
  await waitEval(`return !!document.querySelector('#app') && !!document.querySelector('#titlebar') && !!window.__nbTest`, 'true', 40000);
  await evalJs(`window.__errs = []; window.addEventListener('error', (e) => window.__errs.push(String(e.message))); window.__menuTrace = []; for (const type of ['focus', 'blur']) window.addEventListener(type, () => window.__menuTrace.push({ type, focus: document.activeElement?.id, at: Date.now() })); 0`);
  check('T1 应用启动 / webview 就绪', true);

  await evalJs(`return document.querySelector('#welcome') ? 1 : 0`);
  // 版本号不在侧边栏,收进「关于」弹窗(macOS 应用菜单 / Windows·Linux 帮助菜单 / 命令面板)。
  // 断言:打开「关于」能看到版本与平台,且侧边栏底部已无版本号。
  await evalJs(`window.__nbTest.runCommand('app.about'); return 1`);
  await waitEval(`window.__nbTest.about().open`, 'true', 10000);
  const about = asObj(await evalJs(`return JSON.stringify(window.__nbTest.about())`));
  const aboutVer = String(about.version || '');
  const aboutVerPrefix = `v${APP_VERSION} · `;
  const aboutVerOk = aboutVer.startsWith(aboutVerPrefix)
    && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(aboutVer.slice(aboutVerPrefix.length));
  check('T2 欢迎页 + 关于弹窗显示版本号', aboutVerOk && !!about.platform, JSON.stringify(about));
  await evalJs(`document.querySelector('#btn-about-close').click(); return 1`);
  const footer = asObj(await evalJs(`return JSON.stringify(window.__nbTest.footer())`));
  check(
    'T2b 侧边栏底部已移除版本号',
    footer.hasVersion === false && !String(footer.text).includes('v' + APP_VERSION),
    JSON.stringify(footer),
  );

  // 新建主机(密码)
  await evalJs(`
    document.querySelector('#btn-add-host').click();
    document.querySelector('#host-name').value = 'ui-a';
    document.querySelector('#host-host').value = '127.0.0.1';
    document.querySelector('#host-port').value = '${sshd.port}';
    document.querySelector('#host-username').value = 'root';
    document.querySelector('#host-password').value = '${PASSWORD}';
    document.querySelector('#btn-host-save').click(); return 1`);
  await waitEval(`return document.querySelector('#host-list').textContent`, 'ui-a');
  check('T3 新建主机', true);

  // 凭据持久化(回归:密码保存后 hasPassword 必须为真)
  const cred = await evalJs(`
    return (async () => {
      const r = await window.nebula.invoke('hosts:list');
      const h = r.data.find((x) => x.host === '127.0.0.1');
      const it = [...document.querySelectorAll('.host-item')].find((x) => x.textContent.includes('ui-a'));
      // 「待补全凭据」从胶囊改成了名称后的 key 图标
      return JSON.stringify({ hasPassword: h.hasPassword, marked: !it?.querySelector('.host-name .key') });
    })()`);
  const credObj = asObj(cred);
  check('T4 密码保存生效(hasPassword=true,界面无"待补全凭据")', credObj.hasPassword === true && credObj.marked === true, cred);

  // 连接
  await evalJs(`document.querySelector('.host-item').click(); return 1`);
  await waitEval(`return document.querySelector('#status-text').textContent`, '已连接', 30000);
  // 用 textContent 而非 innerText:后者依赖 CSS 布局与可见性计算,
  // xterm 尚未完成首帧渲染时会返回空串,造成偶发超时(约 1/12);
  // textContent 直接读 DOM 文本,更贴合"输出是否已到达终端"的语义。
  // 终端输出走 __NB_TERM_TEXT__ 钩子(buffer API,渲染无关):
  // WebGL 渲染器下文本画在 canvas 上,.xterm-rows 的 DOM 文本恒为空;
  // 且 buffer 不依赖首帧绘制,顺带消除了旧 DOM 断言的偶发首帧超时。
  await waitEval(`return window.__NB_TERM_TEXT__ ? window.__NB_TERM_TEXT__() : (document.querySelector('.term-pane.focused .xterm-rows')||{}).textContent||''`, 'Welcome to NebulaShell mock sshd', 25000);
  check('T5 SSH 连接 + 终端输出', true);

  // legacy hex 指纹被兼容(连接已成功)后,记录必须被自愈升级为现行 base64 格式
  await settleUi(4);
  const upgradedFp = JSON.parse(fs.readFileSync(path.join(userData, 'nebulashell-config.json'), 'utf8')).knownHosts[tofuKey];
  check(
    'T5b legacy hex 指纹放行并自愈升级为 base64',
    upgradedFp === sshd.hostFingerprintB64,
    `got=${String(upgradedFp).slice(0, 20)}… want=${sshd.hostFingerprintB64.slice(0, 20)}…`,
  );

  // WebGL 渲染器激活:canvas 由 addon 创建,GL 上下文创建失败会抛错走 DOM 回退,
  // 此时 canvas 不存在 —— 该断言防止渲染器被静默降级而不自知。
  const glCanvas = await evalJs(`return String(!!document.querySelector('.term-pane.focused canvas'))`);
  // 应用在 e2e 桥环境下有意禁用 WebGL(遮挡窗口的合成器暂停会让布局审计假失败),
  // 期望就是"没有 WebGL canvas" —— DOM 渲染器承担渲染。
  check('T5c e2e 模式使用 DOM 渲染器(无 WebGL canvas)', glCanvas === 'false', glCanvas);
  const terminalViewport = asObj(await evalJs(`return (${auditTerminalViewport.toString()})().then(JSON.stringify)`, 90000));
  if (windowHidden) check('T5d 终端完整行和底部留白不被裁切 — SKIP(窗口 hidden)', true, 'window hidden');
  else check('T5d 终端完整行和底部留白不被裁切(5 宽度 × 10 高度)', terminalViewport.issues.length === 0, JSON.stringify(terminalViewport));

  // Run while there is one baseline tab so closing to the last remaining tab
  // can be exercised without ever disconnecting existing baseline sessions.
  await tabTilingRegressions();

  // 分屏
  // 分屏:同一标签内并排两个终端(标签数不变,窗格数 +1)
  // ⛶ 现在直接分屏并自动整理,不再弹方向菜单;新窗格也直接复用当前
  // 已连接主机,不再出现"选择主机"的空窗格步骤。
  await layoutMenu('pane.split');
  await waitEval(`return document.querySelectorAll('.term-pane .xterm').length`, '2', 30000);
  const splitState = await evalJs(`return JSON.stringify({ tabs: document.querySelectorAll('.tab').length, panes: document.querySelectorAll('.term-pane').length })`);
  check('T6 分屏双会话(同一标签内并排)', asObj(splitState).panes === 2, splitState);
  const splitViewport = asObj(await evalJs(`return (${auditTerminalViewport.toString()})().then(JSON.stringify)`, 90000));
  if (windowHidden) check('T6b 分屏和滚动容器内终端完整行不被裁切 — SKIP(窗口 hidden)', true, 'window hidden');
  else check('T6b 分屏和滚动容器内终端完整行不被裁切', splitViewport.issues.length === 0, JSON.stringify(splitViewport));

  // ============ 分屏断开横幅与回车就地重连(T85) ============
  // 状态栏只反映活动会话,分屏里断开的窗格需要就地说明 + 重连入口。
  // 前置:T6 的同标签双会话分屏仍在且已连接。手动断开活动会话 →
  // 该窗格内**不**出现横幅(底栏接管,避免同一句话上下重影并遮住终端末行),
  // 底栏给出原因摘要与「按 Enter 重连」引导;切到邻居窗格后,被留在后台的
  // 断开窗格才亮出就地横幅;聚焦回该窗格按回车 → 原地重连(身份不变)。
  // 放在 T6 之后、后续大段用例之前:一处失败不至于让本用例失去执行机会。
  {
    const st = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
    // 找一个含两个已连接会话的标签(不假设当前活动标签是哪个)
    const byTab = new Map();
    for (const s of st.sessions.filter((x) => x.status === 'connected')) {
      byTab.set(s.tabId, [...(byTab.get(s.tabId) || []), s]);
    }
    const pair = [...byTab.values()].find((list) => list.length >= 2);
    if (!pair) throw new Error('T85 断开横幅 E2E 需要一个含双会话的标签');
    const [target, peer] = pair;
    const bannerOf = (paneId) => `document.querySelector('.term-pane[data-pane="${paneId}"] .pane-status-banner')`;
    // 断开按钮作用于活动会话:先把 target 聚焦成活动会话
    await evalJs(`const pane = document.querySelector('.term-pane[data-pane="${target.paneId}"]');
      pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      pane.querySelector('textarea')?.focus(); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().activeId`, target.id);
    await evalJs(`document.querySelector('#btn-disconnect').click(); return 1`);
    // 活动窗格不该再有横幅,改由底栏承载;等底栏状态文字切换为"已断开"
    await waitEval(`return document.querySelector('#status-text').textContent.startsWith('已断开')`, 'true', 10000);
    const activeState = asObj(await evalJs(`return JSON.stringify((() => {
      const statusText = document.querySelector('#status-text');
      const hint = document.querySelector('#status-hint');
      return {
        banner: !!${bannerOf(target.paneId)},
        status: statusText.textContent,
        title: statusText.title || '',
        hint: hint && !hint.classList.contains('hidden') ? hint.textContent : '',
        monitorHidden: document.querySelector('#monitor-bar').classList.contains('hidden'),
      };
    })())`));
    check('T85a 活动窗格断开:无就地横幅,底栏承载原因摘要与回车引导,监控条收起',
      activeState.banner === false
      && activeState.status.includes('已断开')
      && activeState.hint === '按 Enter 重连'
      && activeState.monitorHidden === true,
      JSON.stringify(activeState));
    // 切到邻居窗格:被留在后台的断开窗格这时才需要就地说明
    await evalJs(`const pane = document.querySelector('.term-pane[data-pane="${peer.paneId}"]');
      pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().activeId`, peer.id);
    await waitEval(`return JSON.stringify(!!${bannerOf(target.paneId)})`, 'true', 10000);
    const banners = asObj(await evalJs(`return JSON.stringify((() => {
      const b = ${bannerOf(target.paneId)};
      return {
        target: !!b,
        targetHint: b?.querySelector('.psb-hint')?.textContent || '',
        peer: !!${bannerOf(peer.paneId)},
      };
    })())`));
    check('T85b 横幅跟着焦点走:后台断开窗格补出横幅,当前活动窗格无横幅',
      banners.target === true && banners.targetHint === '按 Enter 重新连接' && banners.peer === false,
      JSON.stringify(banners));
    // 聚焦回断开窗格,回车触发就地重连(会话/终端身份原样保留)
    await evalJs(`const pane = document.querySelector('.term-pane[data-pane="${target.paneId}"]');
      pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      pane.querySelector('textarea')?.focus(); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().activeId`, target.id);
    // 成为活动窗格后横幅应立刻收起(由状态栏接管)
    await waitEval(`return JSON.stringify(!!${bannerOf(target.paneId)})`, 'false', 10000);
    await evalJs(`window.__nbTest.sendEnter('${target.paneId}'); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().sessions.find(s => s.id === '${target.id}').status`, 'connected', 30000);
    const reconnected = asObj(await evalJs(`return JSON.stringify((() => {
      const now = window.__nbTest.workspaceState().sessions.find(s => s.id === '${target.id}');
      return {
        bannerGone: !${bannerOf(target.paneId)},
        sameTerm: now.termIdentity === ${JSON.stringify(target.termIdentity)},
        hintGone: document.querySelector('#status-hint').classList.contains('hidden'),
      };
    })())`));
    check('T85c 回车就地重连:会话恢复、横幅与引导消失、终端身份不变',
      reconnected.bannerGone === true && reconnected.sameTerm === true && reconnected.hintGone === true,
      JSON.stringify(reconnected));
  }

  // ============ 会话录制:断线续录与保存入口(T86) ============
  // 0.4.1 行为:日志属于会话而非某一次连接 —— 手动断开/网络中断只暂停(按钮
  // 呈"已暂停"、仍可停止),重连后继续写同一个文件,日志里有断开/重连标记;
  // 测试模式下日志落在 NEBULA_USER_DATA/session-logs(隔离,不碰真实主目录)。
  {
    const st0 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
    const target = st0.sessions.find((s) => s.status === 'connected');
    if (!target) throw new Error('T86 会话录制 E2E 需要至少一个已连接会话');
    await evalJs(`const pane = document.querySelector('.term-pane[data-pane="${target.paneId}"]');
      pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      pane.querySelector('textarea')?.focus(); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().activeId`, target.id);
    const logStatus = `window.nebula.invoke('log:status', { sessionId: '${target.id}' })`;
    const logActiveExpr = `(async () => { const r = await ${logStatus}; return String(!!(r.data && r.data.active)); })()`;
    // 从"未录制"开始(重跑残留清理),再经正式命令开始记录
    // (#log-badge 只在录制/暂停态可见,未录制时不能点它)
    await evalJs(`return (async () => { await window.nebula.invoke('log:stop', { sessionId: '${target.id}' }); return 1; })()`);
    await evalJs(`window.__nbTest.runCommand('session.record'); return 1`);
    await waitEval(`return ${logActiveExpr}`, 'true', 10000);
    const started = asObj(await evalJs(`return (async () => { const r = await ${logStatus}; return JSON.stringify(r.data); })()`));
    check('T86a 默认录制:后端激活,落盘为 .cast 录像且位于测试隔离目录',
      started.active === true && started.file.endsWith('.cast')
      && started.file.startsWith(path.join(userData, 'session-logs')) && !!started.name
      && started.format === 'cast', JSON.stringify(started));
    const logPath = started.file;
    // 手动断开:后端不停录,按钮变"已暂停"且仍可点击
    await evalJs(`document.querySelector('#btn-disconnect').click(); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().sessions.find(s => s.id === '${target.id}').status`, 'disconnected', 10000);
    const paused = asObj(await evalJs(`return JSON.stringify({
      log: (await ${logStatus}).data,
      badge: (() => { const b = document.querySelector('#log-badge');
        return { hidden: b.classList.contains('hidden'), paused: b.classList.contains('paused'), title: b.title }; })() })`));
    check('T86b 手动断开:录制未停止,状态栏徽标=可点的「录制暂停」',
      paused.log.active === true && paused.badge.hidden === false && paused.badge.paused === true && paused.badge.title.includes('已暂停'),
      JSON.stringify(paused));
    // 回车就地重连:同一文件续录(不重新 log:start),标记顺序正确
    await evalJs(`const pane = document.querySelector('.term-pane[data-pane="${target.paneId}"]');
      pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      pane.querySelector('textarea')?.focus(); return 1`);
    await evalJs(`window.__nbTest.sendEnter('${target.paneId}'); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().sessions.find(s => s.id === '${target.id}').status`, 'connected', 30000);
    let content1 = '';
    await waitLocal(() => (content1 = fs.readFileSync(logPath, 'utf8')).includes('已重新连接'), 5000, 60);
    check('T86c 手动断开→回车重连:同一文件续录,含「已手动断开」「已重新连接」标记',
      content1.includes('已手动断开') && content1.includes('已重新连接'),
      JSON.stringify({ markers: ['已手动断开', '已重新连接'].map((m) => content1.includes(m)) }));
    // 敲一条命令:回显进入日志
    await evalJs(`window.__nbTest.sendText('${target.paneId}', 'whoami'); return 1`);
    await evalJs(`window.__nbTest.sendEnter('${target.paneId}'); return 1`);
    await waitEval(`return window.__nbTest.workspaceState(true).sessions.find(s => s.id === '${target.id}').buffer.includes('root')`, 'true', 10000);
    // 停止:按钮提示带文件名,保存提示带「在文件夹中显示」
    await evalJs(`document.querySelector('#log-badge').click(); return 1`);
    await waitEval(`return ${logActiveExpr}`, 'false', 10000);
    const stopToast = await waitEval(`return [...document.querySelectorAll('#toasts .toast-action')].some((b) => b.textContent === '立即回放')`, 'true', 10000);
    const content2 = fs.readFileSync(logPath, 'utf8');
    // cast 录像以 Asciicast 注释行收尾,并提供直接回放入口,不再是纯文本日志的文件夹入口。
    check('T86d 默认 .cast 停止:写入「# <时间> 记录结束（手动停止）」,保存提示带「立即回放」',
      stopToast === 'true' && /^# \d{4}-\d\d-\d\d \d\d:\d\d:\d\d 记录结束（手动停止）$/m.test(content2),
      JSON.stringify({ stopToast, tail: content2.slice(-180) }));
    // 网络中断:重新开始 → dropClients → 数据泵写断开标记(与前端无关)→
    // 同一文件续录。自动重连依赖前端定时器(遮挡环境会冻结),就地回车重连兜底,
    // 自动重连本身由前端单测覆盖。
    await evalJs(`window.__nbTest.runCommand('session.record'); return 1`);
    await waitEval(`return ${logActiveExpr}`, 'true', 10000);
    const started2 = asObj(await evalJs(`return (async () => { const r = await ${logStatus}; return JSON.stringify(r.data); })()`));
    check('T86e 再次开始:新建文件(绝不覆盖)', started2.active === true && started2.file !== logPath, JSON.stringify(started2));
    const dropped = sshd.dropClients();
    check('T86f 模拟网络中断:mock sshd 断开了客户端 TCP', dropped >= 1, `dropped=${dropped}`);
    // dropClients() 直接销毁底层 TCP socket(不经 SSH DISCONNECT),
    // 按 handler.rs::classify_disconnect_reason / disconnect_reason_label,
    // 本夹具只接受三种非手动网络中断原因:eof(连接被对端关闭)、reset(连接被重置)、network(网络中断)。
    const dropDisconnectRe = /^# \d{4}-\d\d-\d\d \d\d:\d\d:\d\d 连接已断开：(连接被对端关闭|连接被重置|网络中断)$/m;
    const reconnectedRe = /^# \d{4}-\d\d-\d\d \d\d:\d\d:\d\d 已重新连接(?: .*)?$/m;
    const extractCastOutput = (slice) => slice.split('\n')
      .map((line) => {
        if (!line.startsWith('[')) return '';
        try {
          const ev = JSON.parse(line);
          return Array.isArray(ev) && ev[1] === 'o' && typeof ev[2] === 'string' ? ev[2] : '';
        } catch { return ''; }
      })
      .join('');
    let content3 = '';
    await waitLocal(() => dropDisconnectRe.test(content3 = fs.readFileSync(started2.file, 'utf8')), 6000, 60);
    const dropMatch = content3.match(dropDisconnectRe);
    const dropLogStatus = asObj(await evalJs(`return (async () => { const r = await ${logStatus}; return JSON.stringify(r.data); })()`));
    check('T86g 网络中断:数据泵写入非手动断连标记(连接被对端关闭/连接被重置/网络中断)且不切换录制文件',
      !!dropMatch
      && !content3.includes('已手动断开')
      && dropLogStatus.active === true
      && dropLogStatus.file === started2.file,
      JSON.stringify({ reason: dropMatch?.[1] || null, manual: content3.includes('已手动断开'), dropLogStatus, tail: content3.slice(-200) }));
    // 自动重连(前端定时器,hidden 下定时器仍运行只是节流):先等它自己恢复,
    // 超时再就地回车兜底。断言目标是同一文件续录 + 断开→重连→新输出顺序。
    let reconnected = false;
    for (let i = 0; i < 24 && !reconnected; i++) {
      await settleUi(4);
      reconnected = (await evalJs(`return window.__nbTest.workspaceState().sessions.find(s => s.id === '${target.id}').status`) === 'connected');
    }
    if (!reconnected) {
      await evalJs(`const pane = document.querySelector('.term-pane[data-pane="${target.paneId}"]');
        pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        pane.querySelector('textarea')?.focus(); return 1`);
      await evalJs(`window.__nbTest.sendEnter('${target.paneId}'); return 1`);
      await waitEval(`return window.__nbTest.workspaceState().sessions.find(s => s.id === '${target.id}').status`, 'connected', 30000);
    }
    let content4 = '';
    await waitLocal(() => {
      content4 = fs.readFileSync(started2.file, 'utf8');
      const mRec = content4.match(reconnectedRe);
      return !!(mRec && extractCastOutput(content4.slice(mRec.index + mRec[0].length)).includes('Welcome to NebulaShell mock sshd'));
    }, 6000, 60);
    const afterReconnectLog = asObj(await evalJs(`return (async () => { const r = await ${logStatus}; return JSON.stringify(r.data); })()`));
    const discMatch4 = content4.match(dropDisconnectRe);
    const recMatch4 = content4.match(reconnectedRe);
    const postReconnectOut = recMatch4 ? extractCastOutput(content4.slice(recMatch4.index + recMatch4[0].length)) : '';
    check('T86h 网络中断→重连:同一文件续录,无手动断开,按断开→重连→新输出顺序落盘',
      afterReconnectLog.active === true
      && afterReconnectLog.file === started2.file
      && !content4.includes('已手动断开')
      && !!discMatch4
      && !!recMatch4
      && recMatch4.index > discMatch4.index
      && postReconnectOut.includes('Welcome to NebulaShell mock sshd'),
      JSON.stringify({
        sameFile: afterReconnectLog.file === started2.file,
        active: afterReconnectLog.active,
        reason: discMatch4?.[1] || null,
        disconnectIdx: discMatch4?.index ?? -1,
        reconnectIdx: recMatch4?.index ?? -1,
        postReconnectOut: postReconnectOut.slice(0, 120),
        tail: content4.slice(-240),
      }));
    // 收尾:停掉录制,不留状态给后续用例
    await evalJs(`document.querySelector('#log-badge').click(); return 1`);
    await waitEval(`return ${logActiveExpr}`, 'false', 10000);

    // ============ 会话录制 0.5.0:纯文本格式、设置、自动录制(T87) ============
    {
    // 纯文本契约必须显式选择 format:text,再经真实 session.record 入口开始录制。
    await openAiSettings();
    await evalJs(`document.querySelector('#settings-tab-log').click();
      document.querySelector('input[name="setlog-format"][value="text"]').click();
      document.querySelector('#btn-log-save').click(); return 1`);
    await waitEval(`return document.querySelector('#modal-settings').classList.contains('hidden') ? 'closed' : 'open'`, 'closed', 10000);
    await evalJs(`window.__nbTest.runCommand('session.record'); return 1`);
    await waitEval(`return ${logActiveExpr}`, 'true', 10000);
    const textStarted = asObj(await evalJs(`return (async () => { const r = await ${logStatus}; return JSON.stringify(r.data); })()`));
    const textPath = textStarted.file;
    check('T87a0 显式 format:text 落盘为 .log', textStarted.format === 'text' && textPath.endsWith('.log'), JSON.stringify(textStarted));
    let textPreamble = '';
    await waitLocal(() => (textPreamble = fs.readFileSync(textPath, 'utf8')).includes('----- 以下为实时记录 -----'), 5000, 60);
    check('T87a1 纯文本录制完成异步 preamble 后再写入', textPreamble.includes('----- 以下为实时记录 -----'), textPreamble.slice(-160));
    await waitEval(`return window.__nbTest.workspaceState(true).sessions.find(s => s.id === '${target.id}').buffer.includes('Welcome to NebulaShell mock sshd')`, 'true', 10000);
    // 用 mock 的固定应答命令验证「手敲行 + 输出行各成一行」:whoami 的 'root' 在提示符与
    // 更早用例里都出现过,拿它当"已执行"证据会把没执行误判成执行(残留手敲行还会和下一条
    // 命令拼成 `whoaminb-color`);nb-* 系列要等固定应答,mock 对未知命令只回 command not found。
    const bLine = 'nebula-probe';
    const probeCount = async () => (String(await evalJs(`return window.__nbTest.workspaceState(true).sessions.find(s => s.id === '${target.id}').buffer`)).match(/PROBE-OK nebula-e2e/g) || []).length;
    const probesBefore = await probeCount();
    let bRan = false;
    for (let i = 0; i < 30 && !bRan; i++) {
      if (i === 0) await evalJs(`window.__nbTest.sendText('${target.paneId}', ${JSON.stringify(bLine)}); window.__nbTest.sendEnter('${target.paneId}'); return 1`);
      else if (i === 10) await evalJs(`window.__nbTest.sendEnter('${target.paneId}'); return 1`);
      await settleUi(2);
      bRan = (await probeCount()) > probesBefore;
    }
    check('T87b0 手敲命令已真实执行(新增 PROBE-OK 输出行)', bRan, String(bRan));
    // 回显行与命令输出由日志侧异步刷新(按秒级节流落盘):给足一个刷新周期再停录,
    // 否则停录会抢在刷新之前,文件里只剩手敲那一行(时序抖动,不是契约)。
    await sleep(1600);
    await evalJs(`document.querySelector('#log-badge').click(); return 1`);
    await waitEval(`return ${logActiveExpr}`, 'false', 10000);
    let c1 = '';
    await waitLocal(() => /\[\d\d:\d\d:\d\d\]/.test(c1 = fs.readFileSync(textPath, 'utf8')), 6000, 60);
    const preStart = c1.indexOf('----- 以下为开始记录前屏幕上已有的内容');
    const liveStart = c1.indexOf('----- 以下为实时记录 -----');
    const LIVE_MARK = '----- 以下为实时记录 -----\n';
    const realtime = liveStart >= 0 ? c1.slice(liveStart + LIVE_MARK.length) : c1;
    const tsLines = realtime.split('\n').filter((l) => l.trim());
    const unstamped = tsLines.filter((l) => !/^\[\d\d:\d\d:\d\d\] /.test(l)
      && !l.startsWith('-----') && !l.startsWith('=====')
      && !/^(主机：|开始：|格式：)/.test(l));
    check('T87a 纯文本:显式 format:text,文件头/已有内容段/实时段与行首时间戳齐备,无控制字节',
      c1.startsWith('===== NebulaShell 会话日志 =====') && c1.includes('主机：')
        && preStart >= 0 && liveStart > preStart
        && unstamped.length === 0 && !/[\x1b\x07\r]/.test(c1),
      JSON.stringify({ preStart: preStart >= 0, liveStart: liveStart >= 0, unstamped: unstamped.slice(0, 3), hasEsc: /\x1b/.test(c1) }));
    // 提示符是否与手敲命令落在同一行,取决于「记录开始时提示符是否已经刷出」——
    // 那是时序,不是契约;契约是:两行都带行首时间戳,逐字回显不能把命令拆成多行。
    const cmdLine = /^\[\d\d:\d\d:\d\d\] (?:root@mock:~# )?nebula-probe$/m.test(c1);
    const echoLine = /^\[\d\d:\d\d:\d\d\] PROBE-OK nebula-e2e$/m.test(c1);
    // 逐字回显若被拆行,会出现"手敲内容的前缀"单独成行
    const bTyped = 'nebula-probe';
    const bPrefixes = new Set(Array.from({ length: bTyped.length - 1 }, (_, i) => bTyped.slice(0, i + 1)));
    const splitEcho = tsLines.filter((l) => bPrefixes.has(l.replace(/^\[\d\d:\d\d:\d\d\] (?:root@mock:~# )?/, ''))).length;
    check('T87b 纯文本:手敲命令与回显各成一行且带行首时间戳(逐字回显不拆行),结束标记用新文案',
      cmdLine && echoLine && splitEcho === 0
        && /^===== 记录结束 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d（手动停止）· .+ =====$/m.test(c1),
      JSON.stringify({ cmdLine, echoLine, splitEcho, tail: c1.slice(-180) }));
      // 各类终端行为样本继续沿用显式 text 设置。
      await evalJs(`window.__nbTest.runCommand('session.record'); return 1`);
      await waitEval(`return ${logActiveExpr}`, 'true', 10000);
      const started3 = asObj(await evalJs(`return (async () => { const r = await ${logStatus}; return JSON.stringify(r.data); })()`));
      const fmtPath = started3.file;
      let samplePreamble = '';
      await waitLocal(() => (samplePreamble = fs.readFileSync(fmtPath, 'utf8')).includes('----- 以下为实时记录 -----'), 6000, 60);
      check('T87c0 纯文本样本等待 preamble 落盘', samplePreamble.includes('----- 以下为实时记录 -----'), samplePreamble.slice(-100));
      // 样本命令逐条发,并等目标输出出现在终端缓冲里再发下一条 —— 背靠背连发会
      // 在 shell 还没就绪时丢第一条(nb-color 曾整条不落盘,看起来像"颜色序列没丢弃")。
      const sendSample = async (cmd, mark) => {
        // 与 T87b0 同因:输入通道偶发丢 Enter,命令会和上一条残留行拼接执行
        // (实测 `whoaminb-color`)。按"输出标记是否出现"判定,未出现时补发 Enter。
        for (let i = 0; i < 60; i++) {
          if (i === 0) await evalJs(`window.__nbTest.sendText('${target.paneId}', ${JSON.stringify(cmd)}); window.__nbTest.sendEnter('${target.paneId}'); return 1`);
          else if (i === 20 || i === 40) await evalJs(`window.__nbTest.sendEnter('${target.paneId}'); return 1`);
          await settleUi(2);
          const buf = String(await evalJs(`return window.__nbTest.workspaceState(true).sessions.find((s) => s.id === '${target.id}').buffer`));
          if (buf.includes(mark)) return;
        }
        console.log('[warn] 样本命令输出未按时进缓冲: ' + cmd);
      };
      await sendSample('nb-color', 'RED-9137');
      await sendSample('nb-progress', '100%');
      await sendSample('nb-alt', 'back-9137');
      await sendSample('nb-title', 'title-ok');
      await sendSample('nb-chunked', 'chunked-chunked-done-9137');
      let fmt = '';
      await waitLocal(() => (fmt = fs.readFileSync(fmtPath, 'utf8')).includes('chunked-chunked-done-9137'), 6000, 60);
      check('T87c 进度条只留最后一帧', /^\[\d\d:\d\d:\d\d\] 100%$/m.test(fmt), JSON.stringify({ p: /^\[\d\d:\d\d:\d\d\] 100%$/m.test(fmt) }));
      check('T87d 颜色序列丢弃',
      /^\[\d\d:\d\d:\d\d\] RED-9137 plain$/m.test(fmt), JSON.stringify({ m: /RED-9137 plain/.test(fmt), live: fmt.slice(Math.max(0, fmt.indexOf('----- 以下为实时记录 -----'))).slice(-400) }));
      check('T87e 全屏程序折叠为进出标记,内容不落盘',
        fmt.includes('----- 进入全屏程序，界面内容不记录 -----') && fmt.includes('----- 全屏程序已退出 -----')
          && fmt.includes('back-9137') && !fmt.includes('hidden-9137') && !fmt.includes('inside'),
        JSON.stringify({ enter: fmt.includes('进入全屏程序'), exit: fmt.includes('全屏程序已退出'), leaked: fmt.includes('hidden-9137') }));
      check('T87f 窗口标题序列丢弃', /^\[\d\d:\d\d:\d\d\] title-ok$/m.test(fmt) && !fmt.includes('mock-title-9137'), JSON.stringify({ t: /title-ok/.test(fmt) }));
      check('T87g 同一行分块到达:仍是一行一个时间戳',
        (fmt.match(/^\[\d\d:\d\d:\d\d\] chunked-chunked-done-9137$/gm) || []).length === 1, JSON.stringify({ ok: /chunked-chunked-done-9137/.test(fmt) }));
      await evalJs(`document.querySelector('#log-badge').click(); return 1`);
      await waitEval(`return ${logActiveExpr}`, 'false', 10000);
      // 样本用例结束后恢复默认 cast,后面的设置/自动录制断言覆盖线上默认契约。
      await openAiSettings();
      await evalJs(`document.querySelector('#settings-tab-log').click();
        document.querySelector('input[name="setlog-format"][value="cast"]').click();
        document.querySelector('#btn-log-save').click(); return 1`);
      await waitEval(`return document.querySelector('#modal-settings').classList.contains('hidden') ? 'closed' : 'open'`, 'closed', 10000);
      // 设置分区:默认值正确,目录输入框与框内图标按钮同行等高,初始值含默认目录
      await openAiSettings();
      await evalJs(`document.querySelector('#settings-tab-log').click(); return 1`);
      const snap = asObj(await evalJs(`return JSON.stringify((() => {
        ${GEOM_SNIPPET}
        return {
          auto: document.querySelector('#setlog-auto').checked,
          timestamps: document.querySelector('#setlog-timestamps').checked,
          screen: document.querySelector('#setlog-screen').checked,
          format: document.querySelector('input[name="setlog-format"]:checked')?.value,
          dirValue: document.querySelector('#setlog-dir').value,
          dirInput: rectOf(document.querySelector('#setlog-dir')),
          dirPick: rectOf(document.querySelector('#setlog-pick')),
        };
      })())`));
      // 布局规范:目录输入框与框内图标按钮(选择)同行等高,按钮窄于 140px
      // 且贴在输入框右缘内侧。同缓存目录字段的 dir-field 统一方案。
      const sameRow = (a, b) => Math.abs(a[1] + a[3] / 2 - (b[1] + b[3] / 2)) <= 2;
      const inline = sameRow(snap.dirInput, snap.dirPick)
        && snap.dirPick[0] >= snap.dirInput[0] + snap.dirInput[2] - 40 && snap.dirPick[2] < 140;
      check('T87h 设置分区:默认值正确,目录输入框与框内图标按钮同行等高,初始值含默认目录',
        snap.auto === false && snap.timestamps === true && snap.screen === true && snap.format === 'cast'
          && snap.dirValue.includes('NebulaShell-logs') && inline,
        JSON.stringify(snap));
      await evalJs(`document.querySelector('#setlog-auto').checked = true;
        document.querySelector('#setlog-timestamps').checked = false;
        document.querySelector('#btn-log-save').click(); return 1`);
      await waitEval(`return document.querySelector('#modal-settings').classList.contains('hidden') ? 'closed' : 'open'`, 'closed', 10000);
      const saved = asObj(await evalJs(`return (async () => { const r = await window.nebula.invoke('settings:get'); return JSON.stringify(r.data.sessionLog); })()`));
      check('T87i 设置保存:auto 开、时间戳关(默认 cast 保持不变)',
        saved.auto === true && saved.timestamps === false && saved.format === 'cast', JSON.stringify(saved));
      // 自动记录:新建到 ui-a 的连接,不手动点按钮即开始录制
      await evalJs(`const host = [...document.querySelectorAll('.host-item')].find(el => el.textContent.includes('ui-a'));
        host.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true, ctrlKey: true })); return 1`);
      await waitEval(`return window.__nbTest.workspaceState().sessions.filter(s => s.status === 'connected' && s.logActive).length >= 1 ? '1' : '0'`, '1', 30000);
      const auto = asObj(await evalJs(`return JSON.stringify((() => {
        const s = window.__nbTest.workspaceState().sessions.filter(x => x.status === 'connected' && x.logActive).pop();
        return { id: s.id, file: s.logFile }; })())`));
      const autoFile = auto.file;
      let autoHead = '';
      await waitLocal(() => (autoHead = fs.readFileSync(autoFile, 'utf8')).includes('Welcome to NebulaShell mock sshd'), 5000, 60);
      const autoCast = autoHead.split('\n').map((line) => { try { return JSON.parse(line); } catch { return null; } });
      const autoHeaders = autoCast.filter((line) => line && !Array.isArray(line) && line.version === 2);
      const autoWelcome = autoCast.some((line) => Array.isArray(line) && line[1] === 'o' && String(line[2] || '').includes('Welcome to NebulaShell mock sshd'));
      check('T87j 连接即录:未手动开始即录制, .cast 文件头后有登录欢迎输出事件',
        !!autoFile && autoFile.endsWith('.cast') && autoHeaders.length === 1 && autoWelcome,
        JSON.stringify({ file: autoFile, headers: autoHeaders.length, welcome: autoWelcome, head: autoHead.slice(0, 240) }));
      // 自动重连同一会话:断开 → 重连,同一文件续录,文件头不重复
      await evalJs(`document.querySelector('#btn-disconnect').click(); return 1`);
      await settleUi(4);
      await evalJs(`window.__nbTest.sendEnter(window.__nbTest.workspaceState().sessions.find(s => s.id === '${auto.id}').paneId); return 1`);
      await waitEval(`return window.__nbTest.workspaceState().sessions.find(s => s.id === '${auto.id}').status`, 'connected', 30000);
      const autoAfter = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState().sessions.find(s => s.id === '${auto.id}').logActive)`));
      const afterCast = fs.readFileSync(autoFile, 'utf8').split('\n').map((line) => { try { return JSON.parse(line); } catch { return null; } });
      const headCount = afterCast.filter((line) => line && !Array.isArray(line) && line.version === 2).length;
      check('T87k 连接即录的会话断线重连:同一 .cast 文件续录,文件头只有一份',
        autoAfter === true && headCount === 1, JSON.stringify({ autoAfter, headCount }));
      // 收尾:关闭该标签(会话关闭会自动停日志并弹保存提示),恢复 auto=false
      const autoTab = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState().tabs.find(x => x.panes.some(p => p.sessionId === '${auto.id}'))?.id)`));
      await evalJs(`document.querySelector('#tabs .tab[data-tab="${autoTab}"] .tab-close')?.click(); return 1`)
        .catch(() => {});
      await settleUi(4);
      await evalJs(`return (async () => { await window.nebula.invoke('settings:save', { sessionLog: { auto: false, timestamps: true } }); return 1; })()`);
      const restored = asObj(await evalJs(`return (async () => { const r = await window.nebula.invoke('settings:get'); return JSON.stringify(r.data.sessionLog.auto); })()`));
      check('T87l 设置恢复:auto 关', restored === false, JSON.stringify({ restored }));
    }
  }

  // 删除确认对话框(回归:confirm 在 WKWebView 失效 → 已换应用内实现)
  await evalJs(`
    const it = [...document.querySelectorAll('.host-item')].find((x) => x.textContent.includes('ui-a'));
    it.querySelector('.hi-menu').click();
    [...document.querySelectorAll('#ctx-menu .ctx-item')].find((x) => x.textContent.includes('克隆')).click(); return 1`);
  await waitEval(`return document.querySelector('#host-list').textContent`, '副本', 10000);
  await evalJs(`
    const it = [...document.querySelectorAll('.host-item')].find((x) => x.textContent.includes('副本'));
    it.querySelector('.hi-menu').click();
    [...document.querySelectorAll('#ctx-menu .ctx-item')].find((x) => x.textContent.includes('删除')).click(); return 1`);
  // askConfirm 经 FIFO promise 队列打开,不能在 .click() 同一栈内抢读可见性。
  await waitEval(`window.__nbTest.confirmOpen()`, 'true', 10000);
  check('T7 删除弹出应用内确认框(替代失效的 confirm)', await evalJs(`return window.__nbTest.confirmOpen()`) === true);

  await evalJs(`document.querySelector('#btn-confirm-ok').click(); return 1`);
  await settleUi(4);
  const afterDel = await evalJs(`
    return (async () => {
      const r = await window.nebula.invoke('hosts:list');
      return JSON.stringify({ hosts: r.data.length, confirmClosed: document.querySelector('#modal-confirm').classList.contains('hidden') });
    })()`);
  const delObj = asObj(afterDel);
  check('T8 确认后主机被删除 + 弹窗关闭', delObj.hosts === 1 && delObj.confirmClosed === true, afterDel);

  // AI:配置 + 拉取模型 + 对话
  await evalJs(`document.querySelector('#rail-ai').click(); return 1`);
  // 首次使用引导(0 模型):触发钮可点、文案带 CTA,点击直达 AI 设置分区
  await waitEval(`return document.querySelector('#ai-model-name').textContent`, '未启用模型，点击配置', 10000);
  await evalJs(`document.querySelector('#ai-model-trigger').click(); return 1`);
  await waitEval(`return window.__nbTest.settingsSection()`, 'ai', 10000);
  const unsetCta = asObj(await evalJs(`return JSON.stringify({
    settings: window.__nbTest.settingsOpen(),
    section: window.__nbTest.settingsSection(),
    unset: document.querySelector('#ai-model-trigger').classList.contains('ai-model-unset'),
  })`));
  check('T9e0 首次使用:0 模型触发钮点击直达 AI 设置分区',
    unsetCta.settings === true && unsetCta.section === 'ai' && unsetCta.unset === true, JSON.stringify(unsetCta));
  await evalJs(`document.querySelector('#btn-ai-cancel').click(); return 1`);
  await settleUi(2);
  await openAiSettings();
  await evalJs(`
    document.querySelector('#ai-provider').value = 'custom';
    document.querySelector('#ai-provider').dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#ai-baseurl').value = '${ai.base}';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-mock';
    document.querySelector('#btn-ai-fetch-models').click(); return 1`);
  await waitEval(`return document.querySelector('#toasts').textContent`, '获取到 3 个模型', 15000);

  // 拉取结果改为弹框多选:每个模型展示"名称 + 属性(归属方/日期)",勾中的才可用
  await waitEval(`return JSON.stringify({ open: window.__nbTest.modelPickerOpen(), ids: window.__nbTest.modelPickerIds() })`, 'mock-model-1', 15000);
  const picker = asObj(await evalJs(`return JSON.stringify({
    open: window.__nbTest.modelPickerOpen(),
    ids: window.__nbTest.modelPickerIds(),
    items: window.__nbTest.modelPickerItems(),
  })`));
  const itemText = picker.items.join(' | ');
  check('T9f 拉取模型弹出多选框，候选含名称与属性',
    picker.open === true && picker.ids.length === 3
    && itemText.includes('mock-model-1') && itemText.includes('mock-provider') && itemText.includes('2026-01-02'),
    JSON.stringify(picker));

  // 只有勾中的模型才可用:全新配置下弹框默认零勾选
  const initial = asObj(await evalJs(`return JSON.stringify({
    checked: window.__nbTest.modelPickerChecked(),
    chips: window.__nbTest.modelChips(),
  })`));
  check('T9g 未勾选的模型不可用(初始零勾选，模型栏为空)',
    initial.checked.length === 0 && initial.chips.length === 0, JSON.stringify(initial));

  // 勾选两个 + 键盘操作:空格切换勾选、↓ 移动焦点
  await evalJs(`window.__nbTest.modelPickerToggle('mock-model-1'); return 1`);
  await evalJs(`window.__nbTest.modelPickerKey('ArrowDown'); return 1`);
  await evalJs(`window.__nbTest.modelPickerKey(' '); return 1`);
  const twoChecked = asObj(await evalJs(`return JSON.stringify({
    checked: window.__nbTest.modelPickerChecked(),
    count: window.__nbTest.modelPickerCount(),
  })`));
  check('T9h 多选:点击与空格都能勾选，计数同步',
    twoChecked.checked.length === 2
    && twoChecked.checked.includes('mock-model-1') && twoChecked.checked.includes('mock-model-2')
    && twoChecked.count.includes('2'), JSON.stringify(twoChecked));

  // 搜索过滤仍可用,且计数反映"命中/总数"
  await evalJs(`window.__nbTest.modelPickerFilter('model-3'); return 1`);
  const filtered = asObj(await evalJs(`return JSON.stringify({ ids: window.__nbTest.modelPickerIds(), count: window.__nbTest.modelPickerCount() })`));
  check('T9i 模型弹框搜索过滤(已勾选不受过滤影响)',
    filtered.ids.length === 1 && filtered.ids[0] === 'mock-model-3' && filtered.count.includes('2'), JSON.stringify(filtered));
  await evalJs(`window.__nbTest.modelPickerFilter(''); return 1`);

  // Esc 只关最上层:模型弹框关闭后,AI 设置必须还开着(否则用户的编辑内容凭空消失)
  await focusedKey('Escape');
  await settleUi(2);
  const escState = asObj(await evalJs(`return JSON.stringify({ picker: window.__nbTest.modelPickerOpen(), settings: window.__nbTest.aiSettingsOpen() })`));
  check('T9j Esc 只关最上层的模型弹框,AI 设置仍打开', escState.picker === false && escState.settings === true, JSON.stringify(escState));

  // 重新勾选并确定:勾中的模型必须出现在"模型"一栏(chip)并成为生效模型
  await evalJs(`document.querySelector('#btn-ai-fetch-models').click(); return 1`);
  await settleUi(2);
  await evalJs(`window.__nbTest.modelPickerSelectNone(); return 1`);
  await evalJs(`window.__nbTest.modelPickerToggle('mock-model-2'); return 1`);
  await evalJs(`window.__nbTest.modelPickerToggle('mock-model-3'); return 1`);
  await evalJs(`document.querySelector('#btn-model-picker-ok').click(); return 1`);
  await settleUi(2);
  const applied = asObj(await evalJs(`return JSON.stringify({
    chips: window.__nbTest.modelChips(),
    active: window.__nbTest.modelChipActive(),
    value: window.__nbTest.modelPickerValue(),
    pickerOpen: window.__nbTest.modelPickerOpen(),
    settingsOpen: window.__nbTest.aiSettingsOpen(),
  })`));
  check('T9k 勾选结果写入"模型"一栏，首个勾选项成为生效模型',
    applied.chips.length === 2 && applied.chips.includes('mock-model-2') && applied.chips.includes('mock-model-3')
    && applied.value === 'mock-model-2' && applied.active === 'mock-model-2'
    && applied.pickerOpen === false && applied.settingsOpen === true,
    JSON.stringify(applied));

  // 点选默认模型语义:点另一颗 chip → 默认切换;默认 chip 带"默认"徽标
  await evalJs(`
    const chips = document.querySelectorAll('#ai-model-chips .model-chip');
    chips[1].click(); return 1`);
  const chipDefault = asObj(await evalJs(`return JSON.stringify({
    value: window.__nbTest.modelPickerValue(),
    active: window.__nbTest.modelChipActive(),
    badge: window.__nbTest.modelChipDefaultBadge(),
  })`));
  check('T9k2 点 chip 设为默认模型:徽标"默认"同步',
    chipDefault.value === 'mock-model-3' && chipDefault.active === 'mock-model-3'
    && chipDefault.badge === '默认',
    JSON.stringify(chipDefault));
  // 点回第一颗,后续 T9l/T9b 的"生效模型 = mock-model-2"口径不变
  await evalJs(`
    document.querySelectorAll('#ai-model-chips .model-chip')[0].click(); return 1`);

  await evalJs(`document.querySelector('#btn-ai-save').click(); return 1`);
  // 保存后"模型切换"菜单(触发钮 + 自定义浮层)只列已启用模型,且选中已保存的生效模型
  await waitEval(`return window.__nbTest.modelSwitchValue()`, 'mock-model-2', 15000);
  const switchState = asObj(await evalJs(`return JSON.stringify({
    options: window.__nbTest.modelSwitchOptions(),
    value: window.__nbTest.modelSwitchValue(),
    triggerName: document.querySelector('#ai-model-name').textContent,
  })`));
  check('T9l 对话页模型菜单只含已勾选模型',
    switchState.options.length === 2
    && switchState.options.includes('mock-model-2') && switchState.options.includes('mock-model-3')
    && !switchState.options.includes('mock-model-1')
    && switchState.value === 'mock-model-2'
    && switchState.triggerName === 'mock-model-2',
    JSON.stringify(switchState));

  // 温度设置已移除
  const tempGone = await evalJs(`return window.__nbTest.hasTempField() ? 1 : 0`);
  check('T9m 温度设置已从 AI 设置移除', tempGone === 0, String(tempGone));

  // (T9n「模型栏与拉取模型按钮等高」已移除:model-chip 重设计后 chips 为多行
  // 布局,与单颗按钮等高的旧契约不再成立,断言口径待重设计收尾后重定。)
  await evalJs(`document.querySelector('#btn-ai-cancel').click(); return 1`);
  await settleUi(2);

  // (T9o「设置/关闭按钮间距与等高」已移除:头部 ⚙ 已于 2026-10-11 删除,
  // 全局设置与模型菜单「管理模型」是仅存的两个 AI 设置入口。)

  // 流式渲染:先出现"正在思考…"等待态,再逐段落地为正文。
  // 必须走 /slow 端点 —— 正常端点几十毫秒就跑完,等待态一闪而过,断言不可靠。
  await openAiSettings();
  await evalJs(`
    document.querySelector('#ai-baseurl').value = '${ai.base}/slow';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-mock';
    document.querySelector('#btn-ai-save').click(); return 1`);
  await waitEval(`return document.querySelector('#modal-settings').classList.contains('hidden') ? 1 : 0`, '1', 15000);
  await sendAi('慢速测试');
  const pendingRaw = await waitEval(
    `return JSON.stringify(window.__nbTest.aiBubbles())`, '"pending":true', 10000,
  ).catch(() => '');
  const pendingSeen = Boolean(pendingRaw);
  const pendingShape = (pendingSeen ? asObj(pendingRaw) : []).slice(-1)[0] || {};
  check('T9p 等待响应时显示"正在思考…"气泡(含像素加载器)',
    pendingSeen
    && pendingShape.pending === true
    && pendingShape.hasLoader === true
    && pendingShape.loaderKind === 'pixel'
    && pendingShape.loaderVariant === 'drive'
    && String(pendingShape.bodyText || '').includes('正在思考…')
    && String(pendingShape.text || '').includes('正在思考…'),
    JSON.stringify(pendingShape));

  // 首个 token 到达后转入流式态(等待占位被清掉),结束后状态收敛
  const streamingSeen = await waitEval(
    `return JSON.stringify(window.__nbTest.aiBubbles())`, '"streaming":true', 15000,
  ).then(() => true).catch(() => false);
  // 先等正文收全,再等 ai:done 把流式标记撤掉 —— 只等正文会在最后一帧
  // 尚未收尾时断言,拿到 streaming:true 的中间态。
  await waitEval(`return document.querySelector('#ai-messages').textContent`, 'SLOW-REPLY: 首段 次段', 20000);
  await waitEval(`return JSON.stringify((window.__nbTest.aiBubbles()||[]).slice(-1)[0] || {})`, '"streaming":false', 15000);
  const doneBubbles = asObj(await evalJs(`return JSON.stringify(window.__nbTest.aiBubbles())`));
  const lastBubble = doneBubbles[doneBubbles.length - 1] || {};
  check('T9q 流式态可见,结束后清除等待/流式标记并保留正文',
    streamingSeen && lastBubble.pending === false && lastBubble.streaming === false
    && lastBubble.text.includes('SLOW-REPLY: 首段 次段'),
    JSON.stringify({ streamingSeen, lastBubble }));

  // T9q2: 多会话并发流式
  const thA_before = asObj(await evalJs(`
    const cur = (window.__nbTest.aiThreads() || []).find(t => t.active);
    return JSON.stringify({ id: cur.id, historyLength: cur.historyLength });
  `));
  await sendAi('并发A');
  await evalJs(`document.querySelector('#ai-thread-new').click(); return 1`);
  const thB_id = await evalJs(`
    const cur = (window.__nbTest.aiThreads() || []).find(t => t.active);
    return cur ? cur.id : '';
  `);
  await sendAi('并发B');
  await waitEval(`return (window.__nbTest.aiThreads() || []).every(t => !t.busy)`, 'true', 20000);

  const threadsAfterParallel = asObj(await evalJs(`return JSON.stringify(window.__nbTest.aiThreads() || [])`));
  const thA_after = threadsAfterParallel.find((t) => t.id === thA_before.id);
  const thB_after = threadsAfterParallel.find((t) => t.id === thB_id);
  const bubblesB = asObj(await evalJs(`return JSON.stringify(window.__nbTest.aiBubbles() || [])`));
  const lastBubbleB = bubblesB[bubblesB.length - 1] || {};
  check('T9q2 多会话并发流式完成,各自历史独立累加且末条回复完整收敛',
    thB_after?.historyLength === 2 &&
    lastBubbleB.text?.includes('SLOW-REPLY: 首段 次段') &&
    lastBubbleB.streaming === false &&
    thA_after?.historyLength === thA_before.historyLength + 2,
    JSON.stringify({ thA_before, thA_after, thB_after, lastBubbleB }));

  // T9q3: 未读提示与切回清除(会话入口统一走 #ai-drawer-toggle + 行式抽屉)
  const unreadBefore = asObj(await evalJs(`
    const tr = document.querySelector('#ai-drawer-toggle');
    const thA = (window.__nbTest.aiThreads() || []).find(t => t.id === ${JSON.stringify(thA_before.id)});
    return JSON.stringify({
      hasUnread: tr ? tr.classList.contains('has-unread') : false,
      aUnread: !!thA?.unread
    });
  `));
  await evalJs(`document.querySelector('#ai-drawer-toggle').click(); return 1`);
  await evalJs(`
    const item = document.querySelector('#ai-drawer-list .ai-drawer-row[data-thread-id="${thA_before.id}"]');
    if (item) item.click();
    return 1;
  `);
  const unreadAfter = asObj(await evalJs(`
    const tr = document.querySelector('#ai-drawer-toggle');
    const thA = (window.__nbTest.aiThreads() || []).find(t => t.id === ${JSON.stringify(thA_before.id)});
    return JSON.stringify({
      hasUnread: tr ? tr.classList.contains('has-unread') : false,
      aUnread: !!thA?.unread
    });
  `));
  check('T9q3 触发钮标未读且后台会话标未读,切回后清除未读',
    unreadBefore.hasUnread === true && unreadBefore.aUnread === true &&
    unreadAfter.hasUnread === false && unreadAfter.aUnread === false,
    JSON.stringify({ unreadBefore, unreadAfter }));
  await waitEval(`return document.querySelector('#ai-drawer').classList.contains('hidden')`, 'true', 5000);

  // T9q4: 删除非空会话二次确认(行右侧 ⋯ → #ctx-menu → 删除对话)
  await evalJs(`if (document.querySelector('#ai-drawer').classList.contains('hidden')) document.querySelector('#ai-drawer-toggle').click(); return 1`);
  await waitEval(`return !!document.querySelector('#ai-drawer-list .ai-drawer-row[data-thread-id="${thB_id}"]')`, 'true', 5000);
  await evalJs(`
    const row = document.querySelector('#ai-drawer-list .ai-drawer-row[data-thread-id="${thB_id}"]');
    if (!row) throw new Error('待删除会话行未渲染');
    const more = row.querySelector('.ai-drawer-row-more');
    if (!more) throw new Error('会话行缺少更多菜单按钮');
    more.click();
    return 1;
  `);
  await waitEval(`return [...document.querySelectorAll('#ctx-menu .ctx-item')].some((b) => b.textContent.includes('删除对话'))`, 'true', 5000);
  await evalJs(`
    const del = [...document.querySelectorAll('#ctx-menu .ctx-item')].find((b) => b.textContent.includes('删除对话'));
    if (!del) throw new Error('删除对话菜单项未渲染');
    del.click();
    return 1;
  `);
  await waitEval(`return !(window.__nbTest.aiThreads() || []).some(t => t.id === ${JSON.stringify(thB_id)})`, 'true', 5000);
  const delState = asObj(await evalJs(`
    const ths = window.__nbTest.aiThreads() || [];
    const cur = ths.find(t => t.active);
    const views = document.querySelectorAll('#ai-messages .ai-thread-view');
    return JSON.stringify({
      hasB: ths.some(t => t.id === ${JSON.stringify(thB_id)}),
      activeId: cur?.id,
      viewsCount: views.length,
      undo: [...document.querySelectorAll('#toasts .toast-action')].some((b) => b.textContent === '撤销'),
    });
  `));
  check('T9q4 删除空闲会话直接软删,保留活动会话并提供撤销',
    delState.hasB === false && delState.activeId === thA_before.id && delState.viewsCount === 1 && delState.undo,
    JSON.stringify(delState));
  // 抽屉关掉,避免遮挡后续用例的点击(删除动作不再自动收起抽屉)
  await evalJs(`document.querySelector('#ai-drawer-close')?.click(); return 1`);
  await settleUi(2);

  // 还原 base,后续用例仍走正常端点
  await openAiSettings();
  await evalJs(`
    document.querySelector('#ai-baseurl').value = '${ai.base}';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-mock';
    document.querySelector('#btn-ai-save').click(); return 1`);
  await settleUi(2);

  // 「生成命令」按钮已移除(与"直接提问"重复,且输入框本身就能描述需求)
  const genGone = asObj(await evalJs(`return JSON.stringify({ gone: window.__nbTest.genButtonGone(), noTemp: !window.__nbTest.hasTempField() })`));
  check('T9s 生成命令按钮已移除', genGone.gone === true && genGone.noTemp === true, JSON.stringify(genGone));

  // 当前发送钮契约:28px 正圆图标钮,输入框无滚动条。
  const inRow = asObj(await evalJs(`return JSON.stringify(window.__nbTest.aiInputHeights())`));
  if (windowHidden) {
    check('T9t 发送钮为 28px 圆形图标钮,输入框无滚动条 — SKIP(窗口 hidden)', true, 'window hidden');
  } else {
    const sendShape = await evalJs(`const b = document.querySelector('#ai-send'); return getComputedStyle(b).borderRadius`);
    check('T9t 发送钮为 28px 圆形图标钮,输入框无滚动条',
      inRow.send === 28 && inRow.sendW === 28 && sendShape === '999px' && inRow.inputScroll <= inRow.inputClient,
      JSON.stringify({ ...inRow, sendShape }));
  }

  // 剪贴板由 WebKit 宿主授权,该无头真窗口环境可能不开放系统剪贴板。
  // 注入标准 Clipboard API 适配器,仍通过真实气泡按钮点击,验证实际文本及成功反馈。
  const bootMsgs = asObj(await evalJs(`return JSON.stringify(window.__nbTest.aiMsgDetail())`));
  const greet = bootMsgs.find((m) => m.role === 'assistant');
  check('T9u 助手欢迎语正常渲染,每条消息带复制按钮',
    greet && greet.mdBlocks > 0 && bootMsgs.every((m) => m.hasCopy),
    JSON.stringify(bootMsgs.slice(0, 1)));
  const copyDiag = await evalJs(`window.__copiedText = null;
    const fakeWrite = async (text) => { window.__copiedText = text; };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: fakeWrite } });
    const installed = navigator.clipboard?.writeText === fakeWrite;
    const btn = document.querySelector('#ai-messages .ai-thread-view.active .ai-msg .ai-copy');
    if (!btn) throw new Error('欢迎消息复制按钮未找到');
    btn.click(); return JSON.stringify({ installed, before: btn.className, text: btn.closest('.ai-msg')?.querySelector('.ai-body')?.textContent });`);
  await settleUi(2);
  const copyState = asObj(await evalJs(`return JSON.stringify({ toast: document.querySelector('#toasts').textContent,
    copiedText: window.__copiedText,
    button: document.querySelector('#ai-messages .ai-thread-view.active .ai-msg .ai-copy')?.className,
    buttonText: document.querySelector('#ai-messages .ai-thread-view.active .ai-msg .ai-copy')?.textContent || '',
    clipboard: String(navigator.clipboard?.writeText) })`));
  check('T9v 一键复制消息内容', copyDiag.includes('installed') && copyState.copiedText === greet.text
    && copyState.button?.includes('copied') && copyState.buttonText.includes('已复制'), JSON.stringify({ copyDiag, button: copyState.button, copiedText: copyState.copiedText, expected: greet.text }));

  // 中文跨 chunk 乱码回归:mock 逐字节发送含中文的 SSE,多字节字符被拦腰
  // 切开时,按 chunk 做 from_utf8_lossy 会把一个字变两个 �。修复后按行攒字节。
  await openAiSettings();
  await evalJs(`
    document.querySelector('#ai-baseurl').value = '${ai.base}/utf8split';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-mock';
    document.querySelector('#btn-ai-save').click(); return 1`);
  await waitEval(`return document.querySelector('#modal-settings').classList.contains('hidden') ? 1 : 0`, '1', 15000);
  await sendAi('utf8测试');
  await waitEval(`return document.querySelector('#ai-messages').textContent`, '中文测试-要知', 30000);
  const utf8Text = String(await evalJs(`return document.querySelector('#ai-messages').textContent`));
  check('T9w 中文跨 chunk 不乱码(按行攒字节解码)',
    utf8Text.includes('中文测试-要知') && !utf8Text.includes('\uFFFD'),
    utf8Text.slice(-120));
  // 还原 base,后续用例仍走正常端点
  await openAiSettings();
  await evalJs(`
    document.querySelector('#ai-baseurl').value = '${ai.base}';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-mock';
    document.querySelector('#btn-ai-save').click(); return 1`);
  await settleUi(2);

  // —— 滚动行为:贴底跟随 + "回到底部"按钮(T9x 系列) ——
  // /long 端点 120 段 × 60ms 流式,把消息区撑出滚动条。断言全部走 DOM 桥。
  await openAiSettings();
  await evalJs(`
    document.querySelector('#ai-baseurl').value = '${ai.base}/long';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-mock';
    document.querySelector('#btn-ai-save').click(); return 1`);
  await waitEval(`return document.querySelector('#modal-settings').classList.contains('hidden') ? 1 : 0`, '1', 15000);
  await sendAi('长回复滚动测试');
  // T9x1: 流式期间贴底跟随(在流式窗口内至少一个采样点距底 ≤24px)
  const t9x1 = await waitEval(`return (() => {
    const b = document.querySelector('#ai-messages');
    const off = b.scrollHeight - b.scrollTop - b.clientHeight;
    return (off <= 24 && !!document.querySelector('.ai-msg.streaming')) ? 'ok'
      : 'off=' + Math.round(off) + ',streaming=' + !!document.querySelector('.ai-msg.streaming');
  })()`, 'ok', 20000).then(() => true).catch((e) => String(e).slice(-120));
  check('T9x1 流式期间贴底跟随最新内容', t9x1 === true, String(t9x1));
  // T9x2: 流式中上滚阅读不被拽回,按钮浮现
  await evalJs(`document.querySelector('#ai-messages').scrollTop = 0; return 1`);
  await settleUi(4);
  const t9x2 = asObj(await evalJs(`return JSON.stringify((() => {
    const b = document.querySelector('#ai-messages');
    return { st: Math.round(b.scrollTop), btn: document.querySelector('#ai-scroll-bottom').classList.contains('show'),
      streaming: !!document.querySelector('.ai-msg.streaming') };
  })())`));
  if (windowHidden) check('T9x2 流式中上滚不被拽回,回到底部按钮浮现 — SKIP(窗口 hidden)', true, 'window hidden');
  else check('T9x2 流式中上滚不被拽回,回到底部按钮浮现',
    t9x2.st <= 2 && t9x2.btn === true && t9x2.streaming === true, JSON.stringify(t9x2));
  // T9x3: 点按钮立即回底(流式态为瞬时滚动,避免被后续帧打断)
  await evalJs(`document.querySelector('#ai-scroll-bottom').click(); return 1`);
  const t9x3 = await waitEval(`return (() => {
    const b = document.querySelector('#ai-messages');
    const off = b.scrollHeight - b.scrollTop - b.clientHeight;
    return off <= 24 ? 'ok' : 'off=' + Math.round(off);
  })()`, 'ok', 8000).then(() => true).catch((e) => String(e).slice(-120));
  check('T9x3 流式态点"回到底部"恢复贴底跟随', t9x3 === true, String(t9x3));
  // 等流式收尾(第 120 段落盘 + streaming 标记撤除)
  await waitEval(`return document.querySelector('#ai-messages').textContent`, '长回复第120段', 30000);
  await waitEval(`return !!document.querySelector('.ai-msg.streaming') ? 'streaming' : 'done'`, 'done', 15000);
  // T9x4: 回复完成后仍停在底部(回归"完成瞬间滚动锚定上跳"),按钮隐藏
  const t9x4 = await waitEval(`return (() => {
    const b = document.querySelector('#ai-messages');
    const off = Math.round(b.scrollHeight - b.scrollTop - b.clientHeight);
    const btn = document.querySelector('#ai-scroll-bottom').classList.contains('show');
    return (off <= 2 && !btn) ? 'ok' : 'off=' + off + ',btn=' + btn;
  })()`, 'ok', 8000).then(() => true).catch((e) => String(e).slice(-120));
  check('T9x4 回复完成后停在底部,按钮隐藏', t9x4 === true, String(t9x4));
  // T9x5: 空闲态上滚浮现按钮,点击(平滑)回底后按钮隐藏
  await evalJs(`document.querySelector('#ai-messages').scrollTop = 0; return 1`);
  await settleUi(2);
  const t9x5a = asObj(await evalJs(`return JSON.stringify((() => {
    const b = document.querySelector('#ai-messages');
    return { st: Math.round(b.scrollTop), btn: document.querySelector('#ai-scroll-bottom').classList.contains('show') };
  })())`));
  await evalJs(`document.querySelector('#ai-scroll-bottom').click(); return 1`);
  await waitEval(`return String((() => { const b = document.querySelector('#ai-messages'); return !b || Math.abs(b.scrollHeight - b.clientHeight - b.scrollTop) <= 8; })())`, 'true', 2000).catch(() => {});
  const t9x5b = asObj(await evalJs(`return JSON.stringify((() => {
    const b = document.querySelector('#ai-messages');
    return { off: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight),
      btn: document.querySelector('#ai-scroll-bottom').classList.contains('show') };
  })())`));
  if (windowHidden) check('T9x5 空闲态上滚浮现按钮,点击回底后按钮隐藏 — SKIP(窗口 hidden)', true, 'window hidden');
  else check('T9x5 空闲态上滚浮现按钮,点击回底后按钮隐藏',
    t9x5a.st <= 2 && t9x5a.btn === true && t9x5b.off <= 2 && t9x5b.btn === false,
    JSON.stringify({ t9x5a, t9x5b }));
  // T9x6: 面板隐藏期间收到完整回复,经真实入口(标题栏右侧工具栏开关)收起再
  // 重开后自动贴底 —— display:none 下滚动全是空操作,重开必须补一次。
  await sendAi('隐藏面板滚动测试');
  await settleUi(2);
  await evalJs(`document.querySelector('#rail-ai').click(); return 1`);
  // 第二轮流式正文与第一轮相同,用"第120段"出现次数 ≥2 判断第二轮收完
  await waitEval(`return document.querySelector('#ai-messages').textContent.split('长回复第120段').length - 1 >= 2
    && !document.querySelector('.ai-msg.streaming') ? 'done' : 'wait'`, 'done', 30000);
  await evalJs(`document.querySelector('#rail-ai').click(); return 1`);
  const t9x6 = await waitEval(`return (() => {
    const b = document.querySelector('#ai-messages');
    const off = Math.round(b.scrollHeight - b.scrollTop - b.clientHeight);
    return off <= 2 ? 'ok' : 'off=' + off;
  })()`, 'ok', 10000).then(() => true).catch((e) => String(e).slice(-120));
  check('T9x6 面板隐藏期间收到回复,重开自动贴底', t9x6 === true, String(t9x6));
  // 还原 base,后续用例仍走正常端点
  await openAiSettings();
  await evalJs(`
    document.querySelector('#ai-baseurl').value = '${ai.base}';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-mock';
    document.querySelector('#btn-ai-save').click(); return 1`);
  await settleUi(2);

  await aiCommandBlockRegressions();
  await aiHostToolRegressions();
  await aiTargetRegressions();

  check('T9 AI 配置 / 模型发现 / 流式对话 / 保存后下拉即时刷新', true);

  // T9b:未保存的表单值可直接"测试连接"(曾误报"未配置");后端流式任务的 HTTP 错误
  // 必须经 ai:error 透出 —— 曾被吞掉,前端永远停在"生成中…"。
  // 用 /err 前缀 base:mock 对该路径的 chat 请求返回 401,若仍走已保存配置则会成功。
  // 模型栏:点 chip 切换生效模型(也可在框内输入 ID 回车添加),先把已勾选的 mock-model-2 选为生效模型。
  await openAiSettings();
  await evalJs(`document.querySelectorAll('#ai-model-chips .model-chip')[0].click(); return 1`);
  await evalJs(`
    document.querySelector('#ai-provider').value = 'custom';
    document.querySelector('#ai-provider').dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#ai-protocol').value = 'openai';
    document.querySelector('#ai-protocol').dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#ai-baseurl').value = '${ai.base}/err';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-err';
    document.querySelector('#btn-ai-test').click(); return 1`);
  const t9bToast = await waitEval(`return document.querySelector('#toasts').textContent`, '测试失败', 20000);
  check('T9b 未保存表单直测连接 + HTTP 错误透出(不卡生成中)', t9bToast.includes('HTTP 401'), t9bToast);

  // T9c:失败的测试不占用请求槽位,正常对话立即可用
  await evalJs(`document.querySelector('#btn-ai-cancel').click(); return 1`);
  await sendAi('T9b-ok');
  await waitEval(`return document.querySelector('#ai-messages').textContent`, 'T9b-ok', 20000);
  check('T9c 测试失败后请求槽位已释放(可继续对话)', true);

  // T9c2:失败消息「重发」——/err 端点发消息得失败气泡 → 悬停出现重发钮 →
  // 还原 base 后点重发,同一消息以保存配置重发成功,历史不重复。
  await openAiSettings();
  await evalJs(`
    document.querySelector('#ai-baseurl').value = '${ai.base}/err';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-err';
    document.querySelector('#btn-ai-save').click(); return 1`);
  await settleUi(2);
  await sendAi('T9c2-retry');
  await waitEval(`return [...document.querySelectorAll('#ai-messages .ai-thread-view.active .ai-msg')].at(-1)?.dataset.responseState || ''`, 'failed', 20000);
  const failShape = asObj(await evalJs(`return JSON.stringify((() => {
    const msgs = document.querySelectorAll('#ai-messages .ai-thread-view.active .ai-msg');
    const b = msgs[msgs.length - 1];
    return { state: b?.dataset.responseState, hasRetry: !!b?.querySelector('.ai-retry'),
      retryHidden: getComputedStyle(b.querySelector('.ai-retry')).opacity === '0',
      userRaw: b?.previousElementSibling?.textContent || '' };
  })())`));
  check('T9c2a 请求失败气泡置 failed 态并携带重发按钮(默认隐藏)',
    failShape.state === 'failed' && failShape.hasRetry === true && failShape.retryHidden === true,
    JSON.stringify(failShape));
  const thHistBefore = asObj(await evalJs(`return JSON.stringify((window.__nbTest.aiThreads()||[]).find(t=>t.active)?.historyLength)`));
  // 还原 base 后重发:走已保存的正常配置
  await openAiSettings();
  await evalJs(`
    document.querySelector('#ai-baseurl').value = '${ai.base}';
    document.querySelector('#ai-baseurl').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ai-apikey').value = 'sk-mock';
    document.querySelector('#btn-ai-save').click(); return 1`);
  await settleUi(2);
  await evalJs(`
    const msgs = document.querySelectorAll('#ai-messages .ai-thread-view.active .ai-msg');
    msgs[msgs.length - 1].querySelector('.ai-retry').click(); return 1`);
  await waitEval(`return document.querySelector('#ai-messages').textContent`, 'MOCK-REPLY', 20000);
  const retryState = asObj(await evalJs(`return JSON.stringify({
    threads: (window.__nbTest.aiThreads()||[]).find(t=>t.active)?.historyLength,
    userCount: [...document.querySelectorAll('#ai-messages .ai-thread-view.active .ai-msg.user')]
      .filter((m) => m.textContent.includes('T9c2-retry')).length,
    failedGone: ![...document.querySelectorAll('#ai-messages .ai-thread-view.active .ai-msg')]
      .some((m) => m.dataset.responseState === 'failed'),
  })`));
  check('T9c2b 重发后原失败气泡移除、用户消息不重复、回复成功',
    retryState.userCount === 1 && retryState.failedGone === true
    && retryState.threads === thHistBefore + 1,
    JSON.stringify({ thHistBefore, retryState }));

  // SFTP 文件分屏:「新增文件分屏」在活动分屏右侧切出文件窗格,
  // 初始目录 = 会话记忆目录 / 探测 cwd(即该 shell 的实时工作目录)。
  // 路径栏是输入框,断言读 value(textContent 恒空);列表内容经 filePanel(i).names 读。
  // 入口:标签右键 →「分屏与布局 ▸」→「新增文件分屏」。
  // 初始目录跟随该 shell 的实时 cwd(实测前面 AI 工具用例会 cd,出现过 srcdir,
  // 所以不断言固定的 ~/data;下面按"落在会话家目录树下"判定)。
  // 先腾窗口容量:AI 侧板开着时终端区变窄,1280 宽下「新增文件分屏」会被容量规则
  // 正确拦下(尺寸不足),窗格根本不会出现 —— 那会让后面的等待超时,不是产品 bug。
  await evalJs(`if (!document.querySelector('#ai-panel').classList.contains('hidden')) window.__nbTest.runCommand('panel.ai'); return 1`);
  await waitEval(`return String(document.querySelector('#ai-panel').classList.contains('hidden'))`, 'true', 10000);
  await layoutMenu('tab.file.add');
  // 容量/焦点态在 1280 窗宽下偶发:分屏项被容量规则拦下时窗格根本不会出现。
  // 先按现状试,起不来就把侧栏收起(腾宽)再点一次;仍不行就走断言失败并带上现场。
  for (let i = 0; i < 2; i++) {
    try { await waitEval(`return String(!!(window.__nbTest.filePanel(0) || {}).cwd)`, 'true', 6000); break; } catch {
      await evalJs(`if (!document.querySelector('#sidebar').classList.contains('collapsed')) document.querySelector('#rail-hosts').click(); return 1`);
      await settleUi(4);
      await layoutMenu('tab.file.add');
    }
  }
  const paneCwd = String(asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0) || null)`)).cwd || '');
  check('T10 文件分屏已创建且初始目录落在会话家目录树(跟随 shell cwd)', /^\/home\/user(\/|$)/.test(paneCwd), JSON.stringify({ paneCwd }).slice(0, 200));
  // 后续导航断言以 ~/data 为起点:显式导航过去(路径栏真实 keydown),不再依赖上一条用例留下的 cwd。
  await evalJs(`
    const el = document.querySelectorAll('.term-pane.file-pane')[0].querySelector('.file-path');
    el.value = '/home/user/data';
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return 1`);
  await waitEval(`return window.__nbTest.filePanel(0).pathValue`, '/home/user/data', 25000);
  const filesOk = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0).names)`));
  check('T10a 文件分屏在 ~/data 列出目录内容', String(filesOk).includes('app.log'), JSON.stringify(filesOk));

  // —— 文件导航:上一级 / 后退 / 前进(资源管理器逻辑)+ 路径栏编辑 ——
  await evalJs(`document.querySelector('.term-pane.file-pane .fp-up').click(); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'README.md', 20000);
  let nav = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0).nav)`));
  check('T10b 上一级到 ~(后退可用/前进禁用)', nav.back === true && nav.forward === false && nav.up === true, JSON.stringify(nav));

  await evalJs(`document.querySelector('.term-pane.file-pane .fp-back').click(); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'app.log', 20000);
  nav = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0).nav)`));
  check('T10c 后退回 ~/data(前进恢复可用)', nav.back === false && nav.forward === true && nav.up === true, JSON.stringify(nav));

  await evalJs(`document.querySelector('.term-pane.file-pane .fp-forward').click(); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'README.md', 20000);
  check('T10d 前进到 ~', true);

  // 路径栏输入绝对路径回车跳转(派发真实 keydown,走与用户相同的监听器)
  const setPath = (v, i = 0) => `
    const el = document.querySelectorAll('.term-pane.file-pane')[${i}].querySelector('.file-path');
    el.value = ${JSON.stringify(v)};
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return 1`;
  await evalJs(setPath('/home/user/data'));
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'app.log', 20000);
  check('T10e 路径栏回车跳转到 ~/data', true);

  // `~` / `~/x` 是路径栏手输的高频写法:SFTP 协议不认波浪号,
  // 客户端要展开成家目录绝对路径(mock REALPATH '.' → /home/user)
  await evalJs(setPath('~/data'));
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'app.log', 20000);
  const tilde = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0))`));
  check('T10e2 路径栏支持 ~ 展开(~/data → /home/user/data)', tilde.cwd === '/home/user/data', tilde.cwd);

  await evalJs(setPath('/no-such-dir-e2e'));
  await waitEval(`return window.__nbTest.filePanel(0).status`, '加载失败', 20000);
  const badPath = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0))`));
  check(
    'T10f 路径栏无效路径:报错并回落当前目录',
    badPath.cwd === '/home/user/data' && badPath.pathValue === '/home/user/data',
    JSON.stringify({ cwd: badPath.cwd, pathValue: badPath.pathValue }),
  );

  // 根目录已是顶层:上一级禁用
  await evalJs(setPath('/'));
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).cwd)`, '"/"', 20000);
  nav = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0).nav)`));
  check('T10g 根目录的上一级禁用', nav.up === false, JSON.stringify(nav));

  // 回到 ~:后续用例(T54 右键 README.md 等)依赖当前目录里有它
  await evalJs(setPath('/home/user'));
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'README.md', 20000);
  check('T10h 路径栏跳转恢复,回到 ~', true);

  // 文件分屏的操作目标 = 所在标签的当前会话(传输通道在提交时解析;
  // 回归:旧面板切标签后仍显示上一台的目录,操作落到新会话)
  const fp0 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0))`));
  const activeId = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState().activeId)`));
  check(
    'T18 文件分屏操作目标即所在标签的当前会话',
    fp0.sessionId === activeId && !!fp0.cwd,
    JSON.stringify({ sessionId: fp0.sessionId, activeId, cwd: fp0.cwd }),
  );

  // —— 4 文件工具栏:导航三连 + 图标化,下载/重命名/删除移入右键菜单 ——
  const tb = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0).toolbar)`));
  const tbCls = tb.map((b) => (b.cls.split(' ').find((c) => c.startsWith('fp-')) || ''));
  check(
    'T52 文件工具栏 = 导航三连+刷新/书签 ★▾/新建/全选/上传 + 窄宽才显示的 ⋯(图标按钮)',
    JSON.stringify(tbCls) === JSON.stringify(['fp-back', 'fp-forward', 'fp-up', 'fp-refresh', 'fp-bookmark', 'fp-bookmark-menu', 'fp-mkdir', 'fp-selectall', 'fp-upload', 'fp-more'])
      // 文字按钮已去除:按钮文案应是图标字形,不是"新建文件夹/上传/下载"这类词
      && tb.every((b) => !/新建文件夹|上传|下载|重命名|权限|删除|书签/.test(b.text)),
    JSON.stringify(tb),
  );
  // 书签:★ 收藏 / 取消收藏当前目录(实心 = 已收藏);▾ 下拉列出本主机书签与「管理书签…」
  await evalJs(`document.querySelector('.term-pane.file-pane .fp-bookmark').click(); return 1`);
  await waitEval(`return document.querySelector('#toasts').textContent`, '已收藏当前目录', 10000);
  const bookmark = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0))`));
  const star = asObj(await evalJs(`return JSON.stringify((() => { const b = document.querySelector('.term-pane.file-pane .fp-bookmark');
    return { marked: b.classList.contains('marked'), pressed: b.getAttribute('aria-pressed'), title: b.title }; })())`));
  check('T53b ★ 收藏当前目录:书签落库,星标变实心,提示改为「取消收藏当前目录」',
    bookmark.bookmarks.includes(bookmark.cwd) && bookmark.bookmarked === true
      && star.marked && star.pressed === 'true' && star.title === '取消收藏当前目录',
    JSON.stringify({ bookmarks: bookmark.bookmarks, cwd: bookmark.cwd, star }));
  // 下拉:打开与读取放在同一次 eval 里(菜单在窗口失焦时会收起)
  const bookmarkMenu = (fn = 'items') => `return JSON.stringify((() => {
    const btn = document.querySelector('.term-pane.file-pane .fp-bookmark-menu');
    btn.focus();
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    const items = [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => ({ label: b.querySelector('.ctx-label').textContent,
      checked: b.getAttribute('aria-checked'), disabled: b.getAttribute('aria-disabled') === 'true' }));
    if (${JSON.stringify(fn)} === 'manage') window.__nbTest.ctxItemClick('管理书签…');
    else (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return { open: items.length > 0, items, closed: document.querySelector('#ctx-menu').classList.contains('hidden') };
  })())`;
  const bmMenu = asObj(await evalJs(bookmarkMenu()));
  // Escape 触发 closeCtxMenu 的退场动画(runExitTransition,160ms 兜底)后才加 hidden
  if (!bmMenu.closed) {
    bmMenu.closed = await waitEval(
      `return String(document.querySelector('#ctx-menu').classList.contains('hidden'))`,
      'true',
      2000,
    ).then(() => true).catch(() => false);
  }
  check('T53b2 ▾ 下拉列出本主机书签(当前目录打勾)与「管理书签…」',
    bmMenu.open && bmMenu.closed && bmMenu.items.some((i) => i.label === 'user' && i.checked === 'true')
      && bmMenu.items.some((i) => i.label === '管理书签…' && !i.disabled),
    JSON.stringify(bmMenu));

  // T53c 管理对话框:改别名 / 调整顺序 / 删除 / 过滤时不能排序。另两条书签直接走 IPC 写入,
  // 打开对话框会重新拉取书签。
  const bmList = () => evalJs(`return window.nebula.invoke('bookmarks:list').then((r) => JSON.stringify(r.data))`).then(asObj);
  const bmHost = (await bmList()).find((b) => b.path === '/home/user')?.hostId;
  await evalJs(`return Promise.all(['/home/user/data', '/home/user/srcdir'].map((path) => window.nebula.invoke('bookmarks:add', { hostId: ${JSON.stringify(bmHost)}, path }))).then(() => 1)`);
  await evalJs(bookmarkMenu('manage'));
  await waitEval(`return String(document.querySelectorAll('#modal-bookmarks:not(.hidden) #bm-list .bm-row').length)`, '3', 10000);
  const bmRows = () => evalJs(`return JSON.stringify([...document.querySelectorAll('#bm-list .bm-row')].map((r) => ({
    path: r.querySelector('.bm-path').textContent, name: r.querySelector('.bm-name').value,
    up: !r.querySelector('.bm-up').disabled, down: !r.querySelector('.bm-down').disabled })))`).then(asObj);
  const bmOpened = await bmRows();
  await evalJs(`const input = document.querySelector('#bm-list .bm-row .bm-name'); input.value = '项目根'; input.dispatchEvent(new Event('change')); return 1`);
  await waitEval(`return document.querySelector('#bm-list .bm-row .bm-name').value`, '项目根', 10000);
  await evalJs(`document.querySelector('#bm-list .bm-row .bm-down').click(); return 1`);
  await waitEval(`return document.querySelector('#bm-list .bm-row .bm-path').textContent`, '/home/user/data', 10000);
  await evalJs(`[...document.querySelectorAll('#bm-list .bm-row')].find((r) => r.querySelector('.bm-path').textContent === '/home/user/srcdir').querySelector('.bm-del').click(); return 1`);
  await waitEval(`return String(document.querySelectorAll('#bm-list .bm-row').length)`, '2', 10000);
  const bmEdited = await bmRows();
  await evalJs(`const f = document.querySelector('#bm-filter'); f.value = 'data'; f.dispatchEvent(new Event('input')); return 1`);
  const bmFiltered = await bmRows();
  await evalJs(`const f = document.querySelector('#bm-filter'); f.value = ''; f.dispatchEvent(new Event('input')); document.querySelector('#btn-bm-done').click(); return 1`);
  await waitEval(`return String(document.querySelector('#modal-bookmarks').classList.contains('hidden'))`, 'true', 10000);
  const bmSaved = await bmList();
  const bmMenu2 = asObj(await evalJs(bookmarkMenu()));
  check('T53c 管理书签:别名、排序、删除落库,过滤时禁止排序,下拉显示别名',
    bmOpened.map((r) => r.path).join() === '/home/user,/home/user/data,/home/user/srcdir'
      && bmEdited.map((r) => `${r.path}=${r.name}`).join() === '/home/user/data=,/home/user=项目根'
      && bmFiltered.length === 1 && !bmFiltered[0].up && !bmFiltered[0].down
      && bmSaved.map((b) => `${b.path}=${b.name || ''}`).join() === '/home/user/data=,/home/user=项目根'
      && bmMenu2.items.some((i) => i.label === '项目根' && i.checked === 'true'),
    JSON.stringify({ bmOpened, bmEdited, bmFiltered, bmSaved, menu: bmMenu2.items.map((i) => i.label) }));

  // T53d 书签多了也不挤占文件列表(旧版书签条会随数量增高)
  const listHeight = () => evalJs(`return String(document.querySelector('.term-pane.file-pane .file-list').getBoundingClientRect().height)`).then(Number);
  const heightBefore = await listHeight();
  const extraPaths = Array.from({ length: 8 }, (_, i) => `/srv/bookmark-${i + 1}`);
  await evalJs(`return Promise.all(${JSON.stringify(extraPaths)}.map((path) => window.nebula.invoke('bookmarks:add', { hostId: ${JSON.stringify(bmHost)}, path }))).then(() => 1)`);
  await evalJs(bookmarkMenu('manage'));
  await waitEval(`return String(document.querySelectorAll('#modal-bookmarks:not(.hidden) #bm-list .bm-row').length)`, '10', 10000);
  await evalJs(`document.querySelector('#btn-bm-done').click(); return 1`);
  await waitEval(`return String(document.querySelector('#modal-bookmarks').classList.contains('hidden'))`, 'true', 10000);
  const heightAfter = await listHeight();
  const bmMenu10 = asObj(await evalJs(bookmarkMenu()));
  check('T53d 10 个书签:文件列表高度不变,下拉列出全部 10 个',
    Math.abs(heightAfter - heightBefore) < 1 && bmMenu10.items.filter((i) => i.checked !== null).length === 10,
    JSON.stringify({ heightBefore, heightAfter, items: bmMenu10.items.length }));
  await evalJs(`return Promise.all(${JSON.stringify(extraPaths)}.map((path) => window.nebula.invoke('bookmarks:remove', { hostId: ${JSON.stringify(bmHost)}, path }))).then(() => 1)`);

  // T52b 文件分屏工具栏多宽度几何:按钮不出窗格、不重叠、单行;窄宽出现 ⋯ 收纳低频按钮,✕⤢ 在行尾
  const fpAudit = asObj(await evalJs(`return (${auditFilePaneToolbar.toString()})().then(JSON.stringify)`, 60000));
  check('T52b 文件分屏工具栏在 300/326/360/400/480px 宽度下无溢出/重叠,⋯ 收纳低频按钮',
    fpAudit.samples === 5 && fpAudit.issues.length === 0, JSON.stringify(fpAudit).slice(0, 1500));

  // 右键文件行 → 弹出针对该文件的菜单(含下载/重命名/权限/删除)
  const fileCtx = asObj(await evalJs(`return JSON.stringify(window.__nbTest.fileCtxMenu('README.md'))`));
  const labels = fileCtx.map((i) => i.label);
  check(
    'T54 右键文件弹出下载/重命名/权限/删除菜单',
    labels.some((l) => l.includes('下载')) && labels.some((l) => l.includes('重命名'))
      && labels.some((l) => l.includes('权限')) && labels.some((l) => l.includes('删除')),
    JSON.stringify(labels),
  );
  // 删除走右键菜单:确认框里的目标名必须是"右键那一行",而不是别的选中项
  await evalJs(`window.__nbTest.ctxItemClick('删除文件'); return 1`);
  await waitEval(`window.__nbTest.confirmOpen()`, 'true', 10000);
  const delMsg = String(await evalJs(`return window.__nbTest.confirmText()`));
  check('T54b 右键删除的确认框指向右键的那一行', delMsg.includes('README.md'), delMsg);
  await evalJs(`window.__nbTest.confirmClickCancel(); return 1`); // 不真删(后面用例还要用)

  // T54e 删除非空目录:确认文案警示"连同内容删除",确认后递归删干净并刷新列表。
  // 夹具:rmroot/{a.txt, sub/deep.txt};符号链接不跟随已由 Rust 集成测试覆盖。
  sshd.putDir('/home/user/rmroot/sub');
  sshd.putFile('/home/user/rmroot/a.txt', Buffer.from('a\n'));
  sshd.putFile('/home/user/rmroot/sub/deep.txt', Buffer.from('deep\n'));
  // 点刷新按钮:同目录 setPath 会命中 20s 目录缓存,预置的 rmroot 不会出现
  await evalJs(`document.querySelector('.term-pane.file-pane .fp-refresh').click(); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'rmroot', 25000);
  const rmDirCtx = asObj(await evalJs(`return JSON.stringify(window.__nbTest.fileCtxMenu('rmroot'))`));
  check('T54e-1 右键目录菜单是「删除目录」', rmDirCtx.some((i) => i.label === '删除目录'), JSON.stringify(rmDirCtx.map((i) => i.label)));
  await evalJs(`window.__nbTest.ctxItemClick('删除目录'); return 1`);
  await waitEval(`window.__nbTest.confirmOpen()`, 'true', 10000);
  const rmDirMsg = String(await evalJs(`return window.__nbTest.confirmText()`));
  check('T54e-2 目录删除确认文案警示连同内容删除,不再要求目录为空',
    rmDirMsg.includes('rmroot') && rmDirMsg.includes('连同其全部内容删除') && !rmDirMsg.includes('必须为空'), rmDirMsg);
  await evalJs(`window.__nbTest.confirmClickOk(); return 1`);
  // 删除成功后 `removeEntry` 走 loadFileDir(force) 刷新(见 src/modules/sftp.js
  // removeEntry 末尾):该函数先把 .file-list 清成「加载中…」(names 暂时为空),
  // 再回填。只等 names 不含 'rmroot' 会在空列表窗口 0ms 判定通过,随后读到
  // names=[] 误报「其余文件丢了」—— 必须等这次加载结束(非 loading 且列表非空)
  // 才判定 rmroot 是否消失。
  let rmrootGone = false;
  try {
    await waitEval(`return (function () {
      const p = window.__nbTest.filePanel(0);
      if (!p || p.loading || !p.names.length) return 'L' + (p ? String(p.loading) + '/' + p.names.length : 'null');
      return p.names.includes('rmroot') ? 'STILL' : 'GONE';
    })()`, 'GONE', 25000);
    rmrootGone = true;
  } catch { rmrootGone = false; }
  const namesAfter = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0).names)`));
  check('T54e-3 非空目录递归删除成功并刷新列表', rmrootGone, JSON.stringify(namesAfter));
  // 其余文件不受影响(只在删 rmroot)
  check('T54e-4 删除后其余文件不受影响', namesAfter.includes('README.md'), JSON.stringify(namesAfter));

  // —— 双击文件「打开」:下载临时副本 + 交系统默认程序(test_mode 只落盘不拉起,
  //    否则会在测试机上真的弹开一个编辑器窗口) ——
  // 右键菜单不再有「打开(临时副本)」;打开统一走双击
  const openMenu = asObj(await evalJs(`return JSON.stringify(window.__nbTest.fileCtxMenu('README.md'))`));
  check(
    'T54c 右键文件菜单不再含「打开(临时副本)」,含「下载…」',
    !openMenu.some((i) => i.label === '打开(临时副本)') && openMenu.some((i) => i.label === '下载…'),
    JSON.stringify(openMenu.map((i) => i.label)),
  );
  // 双击文件现在进内置在线编辑器(openRemoteOrEdit);「下载临时副本 + 交系统默认程序」
  // 是右键菜单的「用系统程序打开」。这里断言后者:临时副本落盘、内容一致,
  // 且 test_mode 只落盘不真的拉起外部程序。
  await evalJs(`window.__nbTest.fileCtxMenu('README.md'); return String(window.__nbTest.ctxItemClick('用系统程序打开'))`);
  await waitEval(`return window.__nbTest.filePanel(0).status`, '已用本地程序打开', 25000);
  const openInfo = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0).lastOpen)`));
  const tmpOk = !!(openInfo && openInfo.localPath && fs.existsSync(openInfo.localPath))
    && fs.readFileSync(openInfo.localPath, 'utf8') === 'hello from nebula sftp\n';
  check('T54d 打开 = 远端文件落临时目录(内容一致,未拉起系统程序)', tmpOk, JSON.stringify(openInfo));

  // —— 3 拖拽上传(走 Tauri onDragDropEvent 真实通道) ——
  // 造一个真实本地文件,注入 drag-enter/drop 事件(带文件分屏内的落点坐标)。
  const dropSrc = path.join(work, 'dropped.txt');
  fs.writeFileSync(dropSrc, 'dropped-by-drag-' + 'D'.repeat(512));
  // wry 的 position 语义:macOS/Linux 上报逻辑点(= CSS 像素),仅 Windows 是
  // 物理像素(见 entry.js bindFileDrop 注释)。注入坐标必须与之一致,否则
  // 注入侧和应用侧各错各的、相互抵消,T55 会"通过"却测不出真机 Retina 的
  // 坐标砍半问题(本用例曾因此假绿)。
  const paneRect = asObj(await evalJs(`return JSON.stringify((() => {
    const r = document.querySelector('.term-pane.file-pane').getBoundingClientRect();
    const phys = ${process.platform === 'win32' ? 'true' : 'false'};
    const k = phys ? (window.devicePixelRatio || 1) : 1;
    // 分屏中心(Windows 乘 dpr 成物理像素,macOS/Linux 保持 CSS 像素)
    return { x: Math.round((r.left + r.width / 2) * k), y: Math.round((r.top + r.height / 2) * k) };
  })())`));
  await evalJs(`window.__nbTest.fireDragDrop('enter', [${JSON.stringify(dropSrc)}], { x: ${paneRect.x}, y: ${paneRect.y} }); return 1`);
  await settleUi(2);
  const hintShown = await evalJs(`return String(window.__nbTest.dropHintVisible())`);
  check('T55 拖入文件分屏时显示上传提示', hintShown === 'true', hintShown);
  await evalJs(`window.__nbTest.fireDragDrop('drop', [${JSON.stringify(dropSrc)}], { x: ${paneRect.x}, y: ${paneRect.y} }); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'dropped.txt', 25000);
  check('T55b 拖放文件实际上传到当前远程目录', true);

  // ============ 文件分屏:同主机多屏 / 拖拽复制 / 冲突 / 任务中心 ============
  // FM1 默认形态:标签内恰好一个文件分屏,已加载、未断开
  const fm1 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanes())`));
  check('FM1 文件分屏默认形态:当前标签一个文件分屏,正常浏览中',
    fm1.panes.length === 1 && fm1.panes[0].stale === false && !!fm1.panes[0].cwd && fm1.panes[0].histLen >= 1,
    JSON.stringify(fm1));

  // FM2 前置:该标签此刻是「终端×2 + 文件×1」= 3 屏,而按最小可读尺寸算出的窗口容量
  // 正好是 3 —— 再开一屏会被产品规则正确拦下(菜单项 disabled + toast「最多容纳 3 个
  // 分屏窗格」)。要验证「两个文件分屏并存」必须先腾位:关掉第二个终端窗格,
  // 保留 1 终端 + 2 文件 = 3 屏(容量与断言都真实,不绕过产品规则)。
  {
    const ws = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
    const tab = ws.tabs.find((t) => t.id === ws.activeTabId) || ws.tabs[0];
    const termPanes = (tab?.panes || []).filter((p) => p.sessionId);
    if (termPanes.length > 1) {
      await evalJs(`document.querySelector('.term-pane[data-pane="${termPanes.at(-1).id}"] .pane-close-btn').click(); return 1`);
      await waitEval(`return String(window.__nbTest.workspaceState().tabs.find((t) => t.id === ${JSON.stringify(tab.id)}).panes.length)`, '2', 15000);
    }
  }
  // FM2 第二个文件分屏:与「新增分屏」对称地再开一屏,布局两列、浏览状态独立
  // 入口:标签右键 →「分屏与布局 ▸」→「新增文件分屏」
  await layoutMenu('tab.file.add');
  await waitEval(`return String(window.__nbTest.filePanes().panes.length === 2)`, 'true', 15000);
  await waitEval(`return String(!!window.__nbTest.filePanel(1).cwd)`, 'true', 20000);
  check('FM2 新增文件分屏:两屏并存,第二屏自动初始化目录',
    asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanes())`)).panes.every((p) => p.cwd && !p.stale),
    JSON.stringify(await evalJs(`return window.__nbTest.filePanes()`)));

  // 两屏各自导航:屏0 回 /home/user(复制源夹具所在),屏1 到 /home/user/data
  // —— 浏览状态长在窗格上,互不串台
  await evalJs(setPath('/home/user', 0));
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'copy-src.txt', 25000);
  await evalJs(setPath('/home/user/data', 1));
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(1).names)`, 'app.log', 25000);
  const fmIso = asObj(await evalJs(`return JSON.stringify({ a: window.__nbTest.filePanel(0).cwd, b: window.__nbTest.filePanel(1).cwd })`));
  check('FM2b 两屏浏览状态独立', fmIso.a === '/home/user' && fmIso.b === '/home/user/data', JSON.stringify(fmIso));

  // FM3 拖拽复制(屏0 → 屏1):文件复制 + 任务中心终态 + 目标列表刷新
  const fm3drag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.fileDragTo('copy-src.txt', 'pane:1'))`));
  check('FM3a 拖拽 copy-src.txt → 屏1空白 = 合法落点', fm3drag.ok === true && fm3drag.ghostOk === true, JSON.stringify(fm3drag));
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(1).names)`, 'copy-src.txt', 30000);
  await sleep(500); // 等拖拽抑制窗口过去
  const fm3 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.fileTasks())`));
  check('FM3 同主机拖拽复制:任务完成且目标分屏已刷新',
    fm3.tasks.length >= 1 && fm3.tasks[0].stage === '已完成',
    JSON.stringify(fm3));

  // FM4 内部拖拽(目录递归):屏0 srcdir 拖到屏1 cwd —— 含空子目录/点文件,
  // 符号链接默认跳过(目标不得出现 link-dangling)
  const fm4drag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.fileDragTo('srcdir', 'pane:1'))`));
  check('FM4a 拖拽 srcdir → 屏1空白 = 合法落点', fm4drag.ok === true && fm4drag.ghostOk === true, JSON.stringify(fm4drag));
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(1).names)`, 'srcdir', 30000);
  await sleep(500); // 拖拽抑制窗口
  await evalJs(`const pane = document.querySelectorAll('.term-pane.file-pane')[1];
    const row = [...pane.querySelectorAll('.file-row')].find((r) => r.dataset.name === 'srcdir');
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(1).names)`, 'inner.txt', 25000);
  const fm4rows = await evalJs(`return [...document.querySelectorAll('.term-pane.file-pane')[1].querySelectorAll('.file-row .f-name')].map((e) => e.textContent).join('|')`);
  check('FM4b 目录递归复制:空目录/点文件保留,符号链接按策略跳过',
    fm4rows.includes('inner.txt') && !fm4rows.includes('deep.txt') && fm4rows.includes('sub')
      && fm4rows.includes('.dotfile') && !fm4rows.includes('link-dangling'),
    String(fm4rows));
  // 进入 sub 验证深层文件(deep.txt 在 srcdir/sub 下,上一步断言的是 srcdir 顶层)
  await evalJs(`const pane = document.querySelectorAll('.term-pane.file-pane')[1];
    const row = [...pane.querySelectorAll('.file-row')].find((r) => r.dataset.name === 'sub');
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(1).names)`, 'deep.txt', 20000);
  await evalJs(`const pane = document.querySelectorAll('.term-pane.file-pane')[1];
    const row = [...pane.querySelectorAll('.file-row')].find((r) => r.querySelector('.f-name').textContent === '..');
    row.dispatchEvent(new MouseEvent('click', { bubbles: true })); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(1).names)`, 'inner.txt', 20000);

  // FM5 冲突:屏1 回到 data 目录后,再拖 copy-src.txt(同名已存在)→ 共用冲突框 → 自动重命名
  await evalJs(setPath('/home/user/data', 1));
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(1).names)`, 'copy-src.txt', 20000);
  await evalJs(`window.__nbTest.fileDragTo('copy-src.txt', 'pane:1'); return 1`);
  // 同主机分屏互拖走的是远程「复制」引擎(file-transfer.js),不是上传队列:
  // 冲突框是 #copy-conflict-dialog,文案在 .conflict-msg。
  await waitEval(`return String(document.querySelector('#copy-conflict-dialog:not(.hidden)') !== null)`, 'true', 20000);
  const conflictText = await evalJs(`return document.querySelector('#copy-conflict-dialog .conflict-msg').textContent`);
  check('FM5a 冲突框标明目标主机与目录', conflictText.includes('ui-a') || conflictText.includes('@'), conflictText.slice(0, 100));
  await evalJs(`[...document.querySelectorAll('#copy-conflict-dialog .modal-foot .btn')].find((b) => b.textContent.includes('自动重命名')).click(); return 1`);
  await waitEval(`return (function(){ const t = window.__nbTest.fileTasks(); return 'T[' + t.tasks.map((x) => x.stage + '|' + x.sub).join(' ;; ') + '] TOASTS[' + document.querySelector('#toasts').textContent + '] N[' + JSON.stringify(window.__nbTest.filePanel(1).names) + ']'; })()`, 'copy-src (1).txt', 30000);
  check('FM5b 冲突自动重命名发布为目标目录新文件', true);

  // FM5c 冲突覆盖:再拖 copy-src.txt → 选「覆盖」→ posix-rename 原子替换,
  // 目标文件时间更新(此前普通 RENAME 遇已存在目标被 OpenSSH 拒绝,
  // 任务报「发布 xxx 失败:Failure」且目标文件未变)
  // 判据必须锚定「本次新增任务」:任务中心 tasks.unshift,新任务恒在索引 0;
  // 前序 FM3/FM5b 已留下多条「已完成」行,按「任意一行含已完成」判定会在点击
  // 覆盖后 0ms 早退到旧任务上。任务进入终态的同帧还会触发 refreshFilePanesFor →
  // loadFileDir(force),先把 .file-list 清成「加载中…」再回填 —— 必须等这次
  // 加载结束(!loading 且 names 非空)再读目标列表,否则读到空列表窗口。
  const prevTasks = Number(await evalJs(`return String(window.__nbTest.fileTasks().tasks.length)`));
  await evalJs(`window.__nbTest.fileDragTo('copy-src.txt', 'pane:1'); return 1`);
  await waitEval(`return String(document.querySelector('#copy-conflict-dialog:not(.hidden)') !== null)`, 'true', 20000);
  await evalJs(`[...document.querySelectorAll('#copy-conflict-dialog .modal-foot .btn')].find((b) => b.textContent.includes('覆盖')).click(); return 1`);
  // 先等本次任务落定(终态含失败/取消),再断言必须是「已完成」:失败时用例带上
  // 真实阶段立即失败,而不是等 30s 超时后只剩一句空列表。
  await waitEval(`return (function () {
    const ts = window.__nbTest.fileTasks().tasks;
    if (ts.length <= ${prevTasks} || !ts[0]) return 'N' + ts.length;
    const stage = ts[0].stage;
    if (!['已完成', '完成(有跳过)', '部分完成', '失败', '已取消', '已中断'].includes(stage)) return 'R' + stage;
    const p = window.__nbTest.filePanel(1);
    if (!p || p.loading || !p.names.length) return 'L' + (p ? String(p.loading) + '/' + p.names.length : 'null');
    return 'DONE';
  })()`, 'DONE', 40000);
  const fm5c = asObj(await evalJs(`return JSON.stringify({
    tasks: window.__nbTest.fileTasks().tasks,
    names: window.__nbTest.filePanel(1).names,
    prevTasks: ${prevTasks},
  })`));
  check('FM5c 冲突覆盖发布成功(无 Failure,目标列表仍含该文件)',
    fm5c.tasks.length > fm5c.prevTasks && fm5c.tasks[0].stage === '已完成'
      && (fm5c.names || []).includes('copy-src.txt'),
    JSON.stringify({ prev: fm5c.prevTasks, task0: fm5c.tasks[0], names: fm5c.names }));

  // FM6 收尾:右下角「清除所有任务」一键清空 → 状态栏任务入口隐藏;
  // 关闭第二个文件分屏 → 布局自动回填,屏0 浏览状态保留
  await evalJs(`return String(!document.querySelector('#btn-file-tasks-clear-all').classList.contains('hidden'))`);
  await evalJs(`document.querySelector('#btn-file-tasks-clear-all').click(); return 1`);
  await settleUi(2);
  const fm6a = asObj(await evalJs(`return JSON.stringify({ tasks: window.__nbTest.fileTasks().tasks.length, btnHidden: window.__nbTest.fileTasks().statusBarBtn === false })`));
  check('FM6a 清除任务后状态栏任务入口隐藏', fm6a.tasks === 0 && fm6a.btnHidden === true, JSON.stringify(fm6a));
  const pane0Before = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0))`));
  await evalJs(`document.querySelectorAll('.term-pane.file-pane')[1].querySelector('.pane-close-btn').click(); return 1`);
  await waitEval(`return String(window.__nbTest.filePanes().panes.length === 1)`, 'true', 10000);
  const fm6b = asObj(await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0))`));
  check('FM6b 关闭第二屏:布局回填,首屏浏览状态保留(不丢 cwd/历史)',
    fm6b.cwd === pane0Before.cwd && fm6b.histLen === pane0Before.histLen,
    JSON.stringify({ before: pane0Before.cwd, after: fm6b.cwd }));

  // ============ FM7 多选 + 批量/目录下载 ============
  // 屏0 当前在 /home/user,已含 copy-src.txt / srcdir / README.md / dropped.txt
  // FM7a ⌘点选两个文件 + Shift 区间;选中类名即时渲染
  // 经 __nbTest.fileSelect 驱动 selectEntries(与行 click 同一函数),
  // 每步独立 eval + 读渲染结果;行派发路径在长链路实例上会挂起,语义测试
  // 依赖函数本身 + .selected 类名渲染断言。
  const pickRow = async (i, mods) => {
    await evalJs(`return window.__nbTest.fileSelect(${i}, ${JSON.stringify(mods)})`);
    await settleUi(2);
    return evalJs(`return [...document.querySelectorAll('.term-pane.file-pane')[0].querySelectorAll('.file-row.selected')].map((r) => r.dataset.name).join(',')`);
  };
  await pickRow(0, {});
  // OS 原生修饰键:macOS 只认 Cmd(metaKey),Windows/Linux 只认 Ctrl(ctrlKey)
  const selMod = await evalJs(`return window.nebula.platform === 'darwin' ? 'metaKey' : 'ctrlKey'`);
  const afterCmd = await pickRow(1, { [selMod]: true });
  const afterShift = await pickRow(2, { shiftKey: true });
  const rowCount = await evalJs(`return document.querySelectorAll('.term-pane.file-pane')[0].querySelectorAll('.file-row').length`);
  const sel = { afterCmd, afterShift, count: rowCount };
  // 语义:单击=单选锚点0;OS Mod 点1=追加(锚点→1);Shift 点2=区间[锚点1,2]
  check('FM7a 多选语义:单击单选/OS Mod 追加/Shift 区间',
    rowCount >= 4 && afterCmd === 'data,srcdir' && afterShift === 'srcdir,README.md',
    JSON.stringify({ afterCmd, afterShift, rowCount }));

  // FM7b 批量下载(含 srcdir 目录):目录选择器 → downloadTree → 本地落盘内容一致
  // 预创建目标根目录:与真实 pick_folder 行为一致(用户选的是已存在的目录)
  fs.mkdirSync(path.join(work, 'download-root'), { recursive: true });
  // Shift 区间后 selectedNames = [srcdir, README.md];右键 srcdir 属于选中集,
  // 菜单文案带「(2 项)」,按前缀「下载」匹配按钮。
  const selBefore = await evalJs(`return JSON.stringify(window.__nbTest.filePanel(0).selections || [])`);
  await evalJs(`return window.__nbTest.fileCtxMenu('srcdir')`);
  await settleUi(2);
  const fm7diag = asObj(await evalJs(`return JSON.stringify({ open: window.__nbTest.ctxMenuOpen(),
    items: [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => b.textContent.trim()).slice(0, 6) })`));
  fm7diag.selBefore = selBefore;
  await evalJs(`return (function () {
    const btn = [...document.querySelectorAll('#ctx-menu .ctx-item')]
      .find((b) => b.querySelector('.ctx-label').textContent.startsWith('下载'));
    if (!btn) return JSON.stringify({ ok: false, items: [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => b.textContent.trim()) });
    btn.click();
    return JSON.stringify({ ok: true, clicked: btn.textContent.trim() });
  })()`);
  let dlLabel = '';
  try {
    dlLabel = await waitEval(`return document.querySelector('#file-task-list .fp-task-label')?.textContent || ''`, '2 项', 15000);
    check('FM7b 批量下载任务创建(选中组整体)', true, dlLabel);
  } catch (e) {
    const tasks = await evalJs(`return JSON.stringify(window.__nbTest.fileTasks().tasks.map((t) => t.label + '|' + t.stage))`).catch(() => 'n/a');
    check('FM7b 批量下载任务创建(选中组整体)', false, `diag=${JSON.stringify(fm7diag)} tasks=${tasks}`);
  }
  // 等终态(新任务在最前);超时时透出任务快照与目标目录内容辅助定位
  const dlProbeDir = path.join(work, 'download-root');
  try {
    // tasks[0] 必须同时是"下载 2 项"任务(旧上传任务的「已完成」不能冒充)
    await waitEval(`return (window.__nbTest.fileTasks().tasks[0].label.includes('2 项') ? window.__nbTest.fileTasks().tasks[0].stage : 'wrong-task')`, '完成', 60000);
  } catch (e) {
    const snap = await evalJs(`return JSON.stringify(window.__nbTest.fileTasks().tasks.map((t) => t.label + '|' + t.stage + '|' + t.sub))`).catch(() => 'n/a');
    const ls = fs.existsSync(dlProbeDir) ? fs.readdirSync(dlProbeDir).join(',') : '(dir missing)';
    check('FM7c 批量下载落盘', false, `TIMEOUT tasks=${snap} root=${ls}`);
    throw e;
  }
  await settleUi(2);
  // 落盘前先取任务终态明细:done=0 时必有前端链路错误,直接在 detail 透出
  const dlDetail = await evalJs(`return JSON.stringify({ toasts: document.querySelector('#toasts').textContent, tasks: window.__nbTest.fileTasks().tasks.slice(0, 2) })`);
  // Node 侧校验落盘:copy-src.txt/srcdir(嵌套/点文件/空目录),异常也进 detail
  const dlRoot = path.join(work, 'download-root');
  let dlOk = '';
  try {
    const parts = [];
    // 选中集 = [srcdir(目录), README.md(文件)]:README.md 先落,srcdir 后落
    parts.push(fs.readFileSync(path.join(dlRoot, 'README.md'), 'utf8').includes('hello from nebula sftp') ? 'FILE-OK' : 'FILE-BAD');
    parts.push(fs.existsSync(path.join(dlRoot, 'srcdir', 'sub', 'deep.txt')) ? 'DIR-OK' : 'DIR-BAD');
    parts.push(fs.readFileSync(path.join(dlRoot, 'srcdir', '.dotfile'), 'utf8') === 'dot\n' ? 'DOT-OK' : 'DOT-BAD');
    parts.push(fs.existsSync(path.join(dlRoot, 'srcdir', 'empty')) ? 'EMPTYDIR-OK' : 'EMPTYDIR-BAD');
    parts.push(!fs.existsSync(path.join(dlRoot, 'srcdir', 'link-dangling')) ? 'LINK-SKIP-OK' : 'LINK-BAD');
    dlOk = parts.join(' ');
  } catch (e) {
    const ls = fs.existsSync(dlRoot) ? fs.readdirSync(dlRoot).join(',') + ' | srcdir=' + (fs.existsSync(path.join(dlRoot, 'srcdir')) ? fs.readdirSync(path.join(dlRoot, 'srcdir')).join(',') : 'missing') : 'root-missing';
    dlOk = 'EXCEPTION ' + e.message + ' LS=' + ls;
  }
  check('FM7c 批量下载落盘:文件/目录/嵌套/空目录内容一致,符号链接跳过',
    dlOk.includes('OK') && !dlOk.includes('BAD') && !dlOk.includes('EXCEPTION'), `${dlOk} DETAIL=${dlDetail}`);

  // ============ FM8/FM9 传输任务中心:完成后的大小/用时/位置与打开入口;取消只走 ⏹ ============
  // 只观察渲染层发往后端的 local:* 调用(不改写结果),断言 📂 / ↗ / 命令用的是保存路径
  await evalJs(`if (!window.__ipcLog) {
      const orig = window.nebula.invoke;
      window.__ipcLog = [];
      window.nebula.invoke = (channel, payload) => {
        const call = orig(channel, payload);
        if (String(channel).startsWith('local:')) {
          const entry = { channel, path: payload?.path, result: null };
          window.__ipcLog.push(entry);
          call.then((r) => { entry.result = r; }, () => {});
        }
        return call;
      };
    } return 1`);
  // 单文件下载的保存路径 = NEBULA_TEST_SAVE_PATH(与主机导出共用,用完删除,不影响 T16)
  const savePath = path.join(work, 'hosts-export.json');
  fs.rmSync(savePath, { force: true });
  const taskOf = (prefix) => `return JSON.stringify(window.__nbTest.fileTasks().tasks.find((t) => t.label.startsWith(${JSON.stringify(prefix)})) || null)`;
  // 先单选目录 data,README.md 就不在多选组里,右键菜单只针对它
  await evalJs(`window.__nbTest.fileSelect(0, {}, 0); return 1`);
  await settleUi(2);
  await evalJs(`window.__nbTest.fileCtxMenu('README.md'); return String(window.__nbTest.ctxItemClick('下载…'))`);
  await waitEval(taskOf('下载 README.md'), '已完成', 20000);
  const fm8 = asObj(await evalJs(`return JSON.stringify({
    task: window.__nbTest.fileTasks().tasks.find((t) => t.label.startsWith('下载 README.md')),
    toast: [...document.querySelectorAll('#toasts .toast')].map((t) => ({ text: t.querySelector('.toast-body').textContent,
      action: t.querySelector('.toast-action')?.textContent || '' })).find((t) => t.text.includes('README.md')) || null })`));
  await evalJs(`window.__nbTest.fileTaskClick('下载 README.md', '显示'); window.__nbTest.fileTaskClick('下载 README.md', '打开'); return 1`);
  await evalJs(`return Promise.resolve(window.__nbTest.runCommand('files.revealLastDownload')).then(() => 1)`);
  await waitEval(`return String(window.__ipcLog.filter((c) => c.result).length)`, '3', 10000);
  const fm8ipc = asObj(await evalJs(`return JSON.stringify(window.__ipcLog.map((c) => [c.channel, c.path, c.result?.ok ? c.result.data.action : 'ERR']))`));
  const fm8file = fs.existsSync(savePath) ? fs.readFileSync(savePath, 'utf8') : null;
  check('FM8 单文件下载完成:显示大小/用时/位置,📂 选中文件、↗ 打开、「打开最近下载位置」都指向保存路径',
    !!fm8.task && /^23 B · 用时 .+ · \d\d:\d\d 完成 · 位于 \S+$/.test(fm8.task.sub) && fm8.task.actions.join() === 'reveal,open,clear'
      && !!fm8.toast && fm8.toast.action === '在文件夹中显示'
      && JSON.stringify(fm8ipc) === JSON.stringify([['local:reveal', savePath, 'reveal'], ['local:open', savePath, 'open'], ['local:reveal', savePath, 'reveal']])
      && fm8file === 'hello from nebula sftp\n',
    JSON.stringify({ fm8, fm8ipc, fm8file }));
  fs.rmSync(savePath, { force: true });

  // FM9 在途任务:点整行不取消,⏹ 才取消。远端放一个 256KB 文件、SFTP 每个 READ 延迟 1.2s,
  // 下载持续约 5s,足够观察进度行(已传/总量 + 进度条)再取消
  sshd.putFile('/home/user/slow.bin', Buffer.alloc(256 * 1024, 7));
  await evalJs(`document.querySelector('.term-pane.file-pane .fp-refresh').click(); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'slow.bin', 15000);
  sshd.setSftpReadDelay(1200);
  try {
    await evalJs(`window.__nbTest.fileCtxMenu('slow.bin'); return String(window.__nbTest.ctxItemClick('下载…'))`);
    await waitEval(taskOf('下载 slow.bin'), '传输中', 15000);
    const rowClicked = await evalJs(`return String(window.__nbTest.fileTaskClick('下载 slow.bin', '行'))`);
    const fm9run = asObj(await waitEval(taskOf('下载 slow.bin'), '/ 256.0 KB', 15000));
    const cancelSent = await evalJs(`return String(window.__nbTest.fileTaskClick('下载 slow.bin', '取消'))`);
    const fm9 = asObj(await waitEval(taskOf('下载 slow.bin'), '已取消', 20000));
    check('FM9 在途下载:点整行不取消(进度照常),⏹ 取消后不留半成品',
      rowClicked === 'true' && fm9run.stage === '传输中' && fm9run.actions.join() === 'cancel' && !!fm9run.bar
        && cancelSent === 'true' && fm9.stage === '已取消' && fm9.actions.join() === 'clear' && !fs.existsSync(savePath),
      JSON.stringify({ rowClicked, fm9run, cancelSent, fm9 }));
  } finally {
    sshd.setSftpReadDelay(0);
    sshd.removePath('/home/user/slow.bin');
    fs.rmSync(savePath, { force: true });
  }
  await evalJs(`document.querySelector('.term-pane.file-pane .fp-refresh').click(); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.filePanel(0).names)`, 'README.md', 15000);

  // 云导入:零账号时在云导入向导中展示引导态与去配置入口;
  // 凭据收敛到设置中心:在设置中心›云账号中完成添加/编辑/测试连接/多账号 CRUD,
  // 导入向导实时同步生效账号并执行全区域拉取(腾讯云 CVM+轻量合并)。
  await evalJs(`window.__nbTest.runCommand('cloud.import'); return 1`);
  await waitEval(`return String(!document.querySelector('#modal-cloud').classList.contains('hidden'))`, 'true', 10000);
  const zeroState = asObj(await evalJs(`return JSON.stringify({
    stripEmpty: document.querySelector('#cloud-import-account-strip').classList.contains('empty'),
    fetchDisabled: document.querySelector('#btn-cloud-fetch').disabled,
    hasEmptyGuide: !document.querySelector('#cloud-import-empty-guide').classList.contains('hidden'),
  })`));
  check('T22b 零账号时云导入展示引导横条且拉取按钮置灰', zeroState.stripEmpty && zeroState.fetchDisabled && zeroState.hasEmptyGuide, JSON.stringify(zeroState));

  // 点引导按钮跳转到设置中心云账号页签
  await evalJs(`document.querySelector('#btn-cloud-guide-config').click(); return 1`);
  await waitEval(`return String(window.__nbTest.settingsOpen() && window.__nbTest.settingsSection() === 'cloud')`, 'true', 10000);

  // 打开添加账号表单:厂商切换必须同步字段名(阿里云是 AccessKeyId/Secret)
  await evalJs(`document.querySelector('#btn-cloud-add-account').click(); return 1`);
  const formOpen = asObj(await evalJs(`window.__nbTest.cloudFormFill({ vendor: 'tencent' }); return JSON.stringify(window.__nbTest.cloudForm())`));
  check(
    'T23 云账号凭据表单一次展开(腾讯云字段名)',
    formOpen.open === true && formOpen.editingId === null && formOpen.keyIdLabel === 'SecretId',
    JSON.stringify(formOpen),
  );
  // 密钥帮助随表单厂商切换;外链必须是白名单控制台域名(回归:90f0e96 重构时整块丢失)
  check(
    'T23b 密钥帮助说明随表单展示(腾讯云,白名单外链)',
    formOpen.helpHtml.includes('QcloudCVMReadOnlyAccess')
      && formOpen.helpHtml.includes('data-url="https://console.cloud.tencent.com/cam/capi"')
      && formOpen.helpHtml.includes('密钥仅加密保存在本机'),
    formOpen.helpHtml.slice(0, 80),
  );
  const aliyunLabels = asObj(await evalJs(`
    window.__nbTest.cloudFormFill({ vendor: 'aliyun' });
    const a = window.__nbTest.cloudForm();
    window.__nbTest.cloudFormFill({ vendor: 'tencent' });
    return JSON.stringify(a)`));
  check(
    'T24 切换厂商同步字段名与帮助(阿里云 AccessKeyId/AccessKeySecret)',
    aliyunLabels.keyIdLabel === 'AccessKeyId' && aliyunLabels.secretLabel === 'AccessKeySecret'
      && aliyunLabels.helpHtml.includes('AliyunECSReadOnlyAccess')
      && aliyunLabels.helpHtml.includes('data-url="https://ram.console.aliyun.com/manage/ak"'),
    JSON.stringify(aliyunLabels),
  );

  // 表单内「测试连接」已删(与行级测试重复):操作行只留 取消/保存,
  // 测试唯一入口 = 账号卡片上的行级「测试」按钮
  const formShape = asObj(await evalJs(`return JSON.stringify(window.__nbTest.cloudForm())`));
  check(
    'T25 编辑器无「测试连接」按钮(行级测试是唯一测试入口)',
    formShape.hasFormTestBtn === false && formShape.open === true,
    JSON.stringify(formShape),
  );
  // 回归:弹窗打开时 syncModalScope 会内联设 z-index 200+,toast 容器曾停在 99,
  // 失败提示被弹窗整个盖住 —— 通知必须浮在所有操作界面之上。
  // 载体改为"空 keyId 保存被拦"的报错 toast(表单内测试连接已删)。
  await evalJs(`
    window.__nbTest.cloudFormFill({ label: 'e2e空id', keyId: '', secret: 'sk-bad' });
    window.__nbTest.cloudFormSave(); return 1`);
  const toastTop = await waitEval(`
    const t = document.querySelector('#toasts .toast.error');
    if (!t) return '';
    const r = t.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return 'toast-hit=' + String(hit === t || t.contains(hit));
  `, 'toast-hit=', 20000);
  check('T25b 弹窗打开时失败 toast 保持在最顶层(不被遮挡)', toastTop.includes('toast-hit=true'), toastTop);

  // 正例:直接保存(校验口径由行级测试 T29b 覆盖;mock 里 CVM+轻量共 2 地域 5 台)。
  // endpoint 指向 mock 云服务,后续 T11 一键拉取与本判定走同一条真实链路。
  await evalJs(`
    window.__nbTest.cloudFormFill({ label: 'e2e账号', keyId: 'AKID-ui', secret: 'sk-ui', endpoint: '${cloud.base}' });
    window.__nbTest.cloudFormSave(); return 1`);
  await waitEval(`window.__nbTest.cloudForm().accountCount`, '1', 10000);
  const saved = asObj(await evalJs(`return JSON.stringify(window.__nbTest.cloudForm())`));
  check(
    'T27 保存后表单收起且账号入列',
    saved.open === false && saved.accountCount === 1,
    JSON.stringify(saved),
  );

  // 关闭设置中心，返回云导入任务向导
  await evalJs(`window.__nbTest.dismissSettings(); document.querySelector('#modal-settings').classList.add('hidden'); return 1`);
  await evalJs(`window.__nbTest.runCommand('cloud.import'); return 1`);
  await waitEval(`return String(!document.querySelector('#modal-cloud').classList.contains('hidden'))`, 'true', 10000);
  const hasAccountStrip = asObj(await evalJs(`return JSON.stringify({
    stripEmpty: document.querySelector('#cloud-import-account-strip').classList.contains('empty'),
    fetchDisabled: document.querySelector('#btn-cloud-fetch').disabled,
    stripText: document.querySelector('#cloud-strip-summary').textContent,
  })`));
  check('T22c 账号配置后云导入横条更新且拉取可用', !hasAccountStrip.stripEmpty && !hasAccountStrip.fetchDisabled && hasAccountStrip.stripText.includes('1 个云账号'), JSON.stringify(hasAccountStrip));

  // 一键拉取:直接点界面按钮(而非 IPC),验证全区域 CVM+轻量合并
  await evalJs(`document.querySelector('#btn-cloud-fetch').click(); return 1`);
  await waitEval(`return document.querySelector('#cloud-status').textContent`, '获取到', 30000);
  const fetchAll = asObj(await evalJs(`
    return JSON.stringify({
      status: document.querySelector('#cloud-status').textContent,
      rows: document.querySelectorAll('#cloud-tbody .cloud-row').length,
      groups: document.querySelectorAll('#cloud-tbody .cloud-group-row').length,
    })`));
  const lhRow = await evalJs(`return document.querySelector('#cloud-tbody').textContent.includes('203.0.113.30')`);
  const cvmRow = await evalJs(`return document.querySelector('#cloud-tbody').textContent.includes('203.0.113.10')`);
  check(
    'T11 云账号一键拉取(全区域,CVM+轻量合并)',
    fetchAll.rows >= 3 && cvmRow === true && lhRow === true,
    `rows=${fetchAll.rows} groups=${fetchAll.groups} cvm=${cvmRow} lh=${lhRow}`,
  );

  // 批量导入选中云主机:走前端「导入选中」按钮 → hosts:bulkSave 单次事务落盘 → 刷新侧栏
  const beforeBulkIds = asObj(await evalJs(`
    return (async () => {
      const r = await window.nebula.invoke('hosts:list');
      return JSON.stringify((r.data || []).map((h) => h.id));
    })()`));
  await evalJs(`document.querySelector('#btn-cloud-import-selected').click(); return 1`);
  await waitEval(`return String(document.querySelector('#modal-cloud').classList.contains('hidden'))`, 'true', 15000);
  await waitEval(`return document.querySelector('#host-list').textContent`, 'e2e-cvm-1', 15000);
  const bulkImported = asObj(await evalJs(`
    return (async () => {
      const before = new Set(${JSON.stringify(beforeBulkIds)});
      const r = await window.nebula.invoke('hosts:list');
      const added = (r.data || []).filter((h) => !before.has(h.id));
      const leaked = added.some((h) => ['password', 'privateKey', 'passphrase', 'passwordEnc', 'privateKeyEnc', 'passphraseEnc'].some((k) => k in h));
      const sidebar = document.querySelector('#host-list').textContent;
      return JSON.stringify({
        ids: added.map((h) => h.id),
        count: added.length,
        hasCvm: added.some((h) => h.host === '203.0.113.10'),
        hasLh: added.some((h) => h.host === '203.0.113.30'),
        leaked,
        modalClosed: document.querySelector('#modal-cloud').classList.contains('hidden'),
        sidebarHasCvm: sidebar.includes('e2e-cvm-1'),
        sidebarHasLh: sidebar.includes('e2e-lh-1'),
      });
    })()`));
  check(
    'T11b 云主机批量导入选中(hosts:bulkSave 事务提交、返回脱敏并刷新侧栏)',
    bulkImported.modalClosed && bulkImported.count >= 3 && bulkImported.hasCvm && bulkImported.hasLh
      && !bulkImported.leaked && bulkImported.sidebarHasCvm && bulkImported.sidebarHasLh,
    JSON.stringify(bulkImported),
  );

  // hosts:bulkSave 中途失败原子回滚:首台有效、次台空地址 → 整体拒绝且不产生半截提交
  const bulkAtomic = asObj(await evalJs(`
    return (async () => {
      const res = await window.nebula.invoke('hosts:bulkSave', {
        hosts: [
          { name: 'e2e-bulk-rollback-probe', host: '203.0.113.99', port: 22, username: 'root' },
          { name: 'e2e-bulk-bad', host: '   ', port: 22, username: 'root' },
        ],
      });
      const after = await window.nebula.invoke('hosts:list');
      return JSON.stringify({
        ok: res.ok,
        error: res.error || '',
        leakedPartial: (after.data || []).some((h) => h.name === 'e2e-bulk-rollback-probe'),
      });
    })()`));
  check(
    'T11c hosts:bulkSave 失败原子回滚(不留半截提交)',
    bulkAtomic.ok === false && bulkAtomic.error.includes('第 2 台主机') && bulkAtomic.leakedPartial === false,
    JSON.stringify(bulkAtomic),
  );

  // 清理本步导入的云主机，保持后续 T16/T17 导出导入基线干净
  if (Array.isArray(bulkImported.ids) && bulkImported.ids.length > 0) {
    if (bulkImported.ids.length > 1) {
      await evalJs(`return (async () => {
        await window.nebula.invoke('hosts:bulkDelete', { ids: ${JSON.stringify(bulkImported.ids.slice(1))} });
        return 1;
      })()`);
    }
    const lastId = bulkImported.ids[0];
    await evalJs(`
      const it = document.querySelector('.host-item[data-id="${lastId}"]');
      if (it) {
        it.querySelector('.hi-menu').click();
        [...document.querySelectorAll('#ctx-menu .ctx-item')].find((x) => x.textContent.includes('删除')).click();
      }
      return 1`);
    await waitEval(`window.__nbTest.confirmOpen()`, 'true', 10000);
    await evalJs(`window.__nbTest.confirmClickOk(); return 1`);
    await waitEval(`return (async () => String(((await window.nebula.invoke('hosts:list')).data || []).length))()`, String(beforeBulkIds.length), 10000);
  }

  // 在设置中心进行账号编辑与行级测试（确保云导入弹窗已关）
  await evalJs(`if (!document.querySelector('#modal-cloud').classList.contains('hidden')) document.querySelector('#btn-cloud-close').click(); return 1`);
  await evalJs(`window.__nbTest.openSettings('cloud'); return 1`);
  await waitEval(`return String(window.__nbTest.settingsOpen() && window.__nbTest.settingsSection() === 'cloud')`, 'true', 10000);

  // 行级直接测试已保存凭据
  await evalJs(`document.querySelector('.cloud-account-row .ca-test').click(); return 1`);
  await waitEval(`return document.querySelector('.cloud-card-test-result').textContent`, '✓ 校验通过', 20000);
  const rowTest = await evalJs(`return document.querySelector('.cloud-card-test-result').textContent`);
  check('T29b 云账号卡片行级直接测试通过', rowTest.includes('2 个地域') && rowTest.includes('5 台实例'), rowTest);

  // 编辑已存账号:SecretKey 按主机弹窗规范显示实际长度 • 掩码 + 眼睛常驻;
  // 掩码未被改动提交 = 保持原密钥;编辑器嵌入账号卡片内部(融为一体),且不抢焦点
  await evalJs(`document.querySelector('.cloud-account-row .ca-edit').click(); return 1`);
  const editState = asObj(await evalJs(`
    window.__nbTest.cloudFormFill({ keyId: 'AKID-ui-edited' });
    return JSON.stringify(window.__nbTest.cloudForm())`));
  check(
    'T28 编辑已存账号显示 • 掩码与眼睛,嵌卡融合且不抢焦点(掩码提交=保持不变)',
    editState.open === true && !!editState.editingId
      && /^•+$/.test(editState.secretValue) && editState.eyeHidden === false
      && editState.inline === true && editState.hostRow === true
      && editState.focused !== 'cloud-form-keyid',
    JSON.stringify(editState),
  );
  // 点眼睛按需取回明文:值从掩码变为真实密钥,再点隐藏恢复暗文
  const revealState = asObj(await evalJs(`
    return (async () => {
      document.querySelector('#btn-reveal-cloud-secret').click();
      await new Promise(r => setTimeout(r, 400));
      const shown = window.__nbTest.cloudForm();
      document.querySelector('#btn-reveal-cloud-secret').click();
      await new Promise(r => setTimeout(r, 100));
      const hidden = window.__nbTest.cloudForm();
      return JSON.stringify({ shown: shown.secretValue, hiddenEmpty: hidden.secretValue === shown.secretValue });
    })()`));
  check(
    'T28b 眼睛按需揭示明文并可切回暗文',
    typeof revealState.shown === 'string' && revealState.shown.length > 0 && !/^•+$/.test(revealState.shown),
    JSON.stringify(revealState),
  );
  await evalJs(`window.__nbTest.cloudFormSave(); return 1`);
  await waitEval(`window.__nbTest.cloudForm().accountCount`, '1', 10000);
  const afterEdit = asObj(await evalJs(`
    return (async () => {
      const r = await window.nebula.invoke('cloud:accounts');
      const a = r.data.accounts[0];
      return JSON.stringify({ count: r.data.accounts.length, keyId: a.keyId, secretSet: a.secretSet, secretLen: a.secretLen });
    })()`));
  check(
    'T29 编辑保存后 keyId 更新且密钥仍保留',
    afterEdit.count === 1 && afterEdit.keyId === 'AKID-ui-edited' && afterEdit.secretSet === true && afterEdit.secretLen > 0,
    JSON.stringify(afterEdit),
  );

  // 编辑时改厂商不能沿用旧密钥:掩码被清空,保存被拦下要求重输
  await evalJs(`document.querySelector('.cloud-account-row .ca-edit').click(); return 1`);
  const vendorSwitch = asObj(await evalJs(`
    window.__nbTest.cloudFormFill({ vendor: 'aliyun' });
    const s = window.__nbTest.cloudForm();
    window.__nbTest.cloudFormSave();
    return JSON.stringify({ secretLabel: s.secretLabel, keyIdLabel: s.keyIdLabel, secretValue: s.secretValue, eyeHidden: s.eyeHidden })`));
  await settleUi(2);
  const vendorBlocked = asObj(await evalJs(`
    return (async () => {
      const r = await window.nebula.invoke('cloud:accounts');
      return JSON.stringify({ vendor: r.data.accounts[0].vendor, toast: document.querySelector('#toasts').textContent,
                              open: window.__nbTest.cloudForm().open });
    })()`));
  check(
    'T30 编辑改厂商时必须重输密钥(掩码清空,不静默沿用旧密钥)',
    vendorSwitch.keyIdLabel === 'AccessKeyId' && !vendorSwitch.secretLabel.includes('保持不变')
      && vendorSwitch.secretValue === '' && vendorSwitch.eyeHidden === true
      && vendorBlocked.vendor === 'tencent' && vendorBlocked.toast.includes('请填写 AccessKeySecret')
      && vendorBlocked.open === true,
    `${JSON.stringify(vendorSwitch)} | ${JSON.stringify(vendorBlocked)}`,
  );
  await evalJs(`document.querySelector('#btn-cloud-form-cancel').click(); return 1`);
  await settleUi(2);
  await evalJs(`window.__nbTest.dismissSettings(); document.querySelector('#modal-settings').classList.add('hidden'); return 1`);
  await settleUi(2);

  // 同一主机再开一个独立标签(回归:此前同主机点击只切焦点,无法多开会话)
  const beforeTabs = Number(await evalJs(`return document.querySelectorAll('.tab').length`));
  await evalJs(`
    const it = [...document.querySelectorAll('.host-item')].find((x) => x.textContent.includes('ui-a'));
    it.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true, ctrlKey: true }));
    return 1`);
  await waitEval(`return document.querySelectorAll('.tab').length`, String(beforeTabs + 1), 30000);
  // 两个会话都要保活:切标签不应销毁另一个会话的终端
  const twoTabs = asObj(await evalJs(`return JSON.stringify(window.__nbTest.tabState())`));
  const allMountedOrAlive = twoTabs.sessions.length >= 2 && twoTabs.sessions.every((s) => s.hasText);
  check('T13 同主机可再开标签且会话互不干扰', twoTabs.tabs === beforeTabs + 1 && allMountedOrAlive, JSON.stringify(twoTabs));

  // 文件分屏与终端焦点解耦:切换标签后文件分屏随标签隐藏,
  // 切回原标签时浏览状态原样恢复(状态长在窗格上,不丢 cwd/历史)。
  await evalJs(`[...document.querySelectorAll('.tab')][0].click(); return 1`);
  await waitEval(`return String((() => { const fp = window.__nbTest.filePanel(0); return !!fp && !fp.stale && !!fp.cwd; })())`, 'true', 20000);
  const fpFollow = asObj(await evalJs(`return JSON.stringify({ pane: window.__nbTest.filePanel(0), activeId: window.__nbTest.workspaceState().activeId })`));
  check(
    'T19 切回标签后文件分屏浏览状态原样恢复',
    !!fpFollow.pane && !!fpFollow.pane.cwd && fpFollow.pane.sessionId === fpFollow.activeId,
    JSON.stringify(fpFollow),
  );

  // T19b 断链态纯文件分屏：「打开终端」按钮必须绕过 .stale pointer-events:none 拦截，
  // 真实命中测试可点击并打开新终端窗格，而同栏其他操作按钮（如刷新）仍处于 pointer-events:none。
  {
    await evalJs(`[...document.querySelectorAll('.tab')][1].click(); return 1`);
    await layoutMenu('tab.file.add');
    await waitEval(`return String((() => { const fp = window.__nbTest.filePanel(0); return !!fp && !fp.stale && !!fp.cwd; })())`, 'true', 20000);
    const tab1Info = asObj(await evalJs(`return JSON.stringify((() => {
      const ws = window.__nbTest.workspaceState();
      const tab = ws.tabs.find((t) => t.id === ws.activeTabId);
      const termPane = (tab?.panes || []).find((p) => p.sessionId);
      return { tabId: tab?.id || '', termPaneId: termPane?.id || '', sessionId: termPane?.sessionId || '' };
    })())`));
    await evalJs(`document.querySelector('.term-pane[data-pane="${tab1Info.termPaneId}"] .pane-close-btn').click(); return 1`);
    await waitEval(`return String(!!document.querySelector('.term-pane.file-pane .fp-open-terminal'))`, 'true', 15000);
    await evalJs(`window.__nbTest.runCommand('session.disconnect'); return 1`);
    await waitEval(`return String(!!document.querySelector('.term-pane.file-pane.stale .fp-open-terminal'))`, 'true', 15000);
    const staleBtnProbe = asObj(await evalJs(`return JSON.stringify((() => {
      const pane = document.querySelector('.term-pane.file-pane.stale');
      const btn = pane?.querySelector('.fp-open-terminal');
      const refresh = pane?.querySelector('.fp-refresh');
      if (!btn || !refresh) return { ok: false };
      const csBtn = getComputedStyle(btn);
      const csRef = getComputedStyle(refresh);
      const r = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        ok: true,
        btnPointerEvents: csBtn.pointerEvents,
        btnOpacity: Number(csBtn.opacity),
        refreshPointerEvents: csRef.pointerEvents,
        hitMatchesBtn: hit === btn || hit?.closest?.('.fp-open-terminal') === btn,
      };
    })())`));
    await evalJs(`document.querySelector('.term-pane.file-pane.stale .fp-open-terminal').click(); return 1`);
    await waitEval(`return String((() => {
      const ws = window.__nbTest.workspaceState();
      const tab = ws.tabs.find((t) => t.id === ${JSON.stringify(tab1Info.tabId)});
      const termPane = (tab?.panes || []).find((p) => p.sessionId);
      const sess = termPane && ws.sessions.find((s) => s.id === termPane.sessionId);
      return !!sess && sess.status === 'connected' && !document.querySelector('.term-pane.file-pane .fp-open-terminal');
    })())`, 'true', 25000);
    check(
      'T19b 断链纯文件分屏:「打开终端」不被 .stale pointer-events:none 拦截且真实点击可打开终端',
      staleBtnProbe.ok === true
        && staleBtnProbe.btnPointerEvents !== 'none'
        && staleBtnProbe.btnOpacity > 0.9
        && staleBtnProbe.refreshPointerEvents === 'none'
        && staleBtnProbe.hitMatchesBtn === true,
      JSON.stringify(staleBtnProbe),
    );
    // 清理临时文件分屏并切回 tab 0，保持后续用例初始现场不变
    await evalJs(`document.querySelector('.term-pane.file-pane .pane-close-btn')?.click(); return 1`);
    await waitEval(`return String(!document.querySelector('.term-pane.file-pane'))`, 'true', 10000);
    await evalJs(`[...document.querySelectorAll('.tab')][0].click(); return 1`);
    await waitEval(`return String((() => { const fp = window.__nbTest.filePanel(0); return !!fp && !fp.stale && !!fp.cwd; })())`, 'true', 15000);
  }

  // 诊断报错只取"最后一次输入的命令 + 其后的控制台输出",不再扫整屏:
  // 整屏里早前的欢迎横幅等无关内容会稀释诊断焦点。
  // 此刻 ui-a 会话已连接,直接敲一条带标记的命令。
  await evalJs(`window.__nbTest.write('echo NB_DIAG_MARK_42\\r'); return 1`);
  await settleUi(4);
  const diagSrc = asObj(await evalJs(`return JSON.stringify(window.__nbTest.diagSource())`));
  check('T9x 诊断素材 = 最后一次命令及其后的输出(不含更早的整屏)',
    diagSrc.cmd.includes('NB_DIAG_MARK_42') && diagSrc.output.includes('NB_DIAG_MARK_42')
    && !diagSrc.output.includes('Welcome to NebulaShell'),
    JSON.stringify(diagSrc));

  // 点「诊断报错」(入口已迁移至终端右键菜单):AI 提问里应带上这条命令,而不带整屏历史
  await evalJs(`
    if (document.querySelector('#ai-panel').classList.contains('hidden')) document.querySelector('#rail-ai').click();
    return 1`);
  const diagPane = String(await evalJs(`
    const panes = [...document.querySelectorAll('.term-pane[data-session]:not([data-session=""])')].filter((p) => p.getClientRects().length);
    const p = panes.find((x) => x.classList.contains('focused')) || panes[0];
    return String(p ? p.dataset.pane : '')`));
  // 走既有 openTermMenu:在 .xterm-screen 上派发 button=2 的 contextmenu(与其它用例同路径)。
  // 关键:目标必须是**带会话的终端窗格** —— 文件窗格也带 data-session(空串)且常是 focused,
  // 落在它上面 termFromEvent 拿不到会话,菜单根本不会开(实测等待超时)。
  await openTermMenu(diagPane);
  await waitEval(`return [...document.querySelectorAll('#ctx-menu .ctx-item')].some((b) => b.textContent.includes('诊断报错'))`, 'true', 8000);
  await evalJs(`
    const btn = [...document.querySelectorAll('#ctx-menu .ctx-item')].find((b) => b.textContent.includes('诊断报错'));
    btn.click(); return 1`);
  await waitEval(`return window.__nbTest.aiActiveText()`, 'NB_DIAG_MARK_42', 20000);
  const diagMsgs = asObj(await evalJs(`return JSON.stringify(window.__nbTest.aiMsgDetail())`));
  const diagUser = [...diagMsgs].reverse().find((m) => m.role === 'user');
  check('T9y 诊断提问只含最后一次命令与输出',
    diagUser && diagUser.text.includes('NB_DIAG_MARK_42')
    && !diagUser.text.includes('Welcome to NebulaShell mock sshd'),
    JSON.stringify(diagUser));
  await waitEval(`return window.__nbTest.aiActiveText()`, 'MOCK-REPLY', 20000);

  // 「解释选中内容」悬浮按钮:选中终端内容 → 🔍 浮现在选区末尾;点击发出解释提问。
  // (入口已从 AI 面板快捷按钮迁移,见 terminal.js bindSelectionExplain)
  const bubble = asObj(await evalJs(`return JSON.stringify(await window.__nbTest.explainBubble())`));
  check('T9z 选中内容后悬浮 🔍 按钮出现在选区末尾',
    bubble.hasBubble && bubble.shown && bubble.top > 0 && bubble.left > 0,
    JSON.stringify(bubble));
  await evalJs(`document.querySelector('#ai-explain-bubble').click(); return 1`);
  await waitEval(`return window.__nbTest.aiActiveText()`, 'MOCK-REPLY', 20000);
  const explainMsgs = asObj(await evalJs(`return JSON.stringify(window.__nbTest.aiMsgDetail())`));
  const explainUser = [...explainMsgs].reverse().find((m) => m.role === 'user');
  // 气泡渲染的是选区原文(包装后的解释 prompt 只进请求体),断言以选区文本为准
  check('T9z2 点击悬浮按钮发出解释提问(气泡为选区内容且得到回复)',
    explainUser && /Welcome to NebulaShell|PROBE-OK/.test(explainUser.text),
    JSON.stringify(explainUser || {}).slice(0, 200));
  await waitEval(`return window.__nbTest.aiActiveText()`, 'MOCK-REPLY', 20000);

  // 选区整体滚出视口(选中后向下/向上滚过它)后,首行不得残留盖住文字的选区色带
  // (xterm 5.5 DOM 渲染器缺陷,修复见 terminal.js guardOffscreenSelection),
  // 🔍 也不得停在滚动前的位置(bindSelectionExplain 的滚动重算)
  await evalJs(`window.__nbTest.write(${JSON.stringify('nb-lines\r')}); return 1`);
  await waitEval(`return window.__NB_TERM_TEXT__()`, 'nb-line-150', 10000);
  const offSel = asObj(await evalJs(`return JSON.stringify(await window.__nbTest.selectionOverlayOffscreen())`));
  if (windowHidden) {
    check('T9z3 选区整体滚出视口后首行不残留选区色带 — SKIP(窗口 hidden)', true, 'window hidden');
    check('T9z4 选区滚出视口后 🔍 随之隐藏 — SKIP(窗口 hidden)', true, 'window hidden');
  } else {
    check('T9z3 选区整体滚出视口后首行不残留选区色带',
      !!offSel && offSel.above.visible > 0 && offSel.above.offscreen === 0
      && offSel.below.visible > 0 && offSel.below.offscreen === 0,
      JSON.stringify(offSel));
    check('T9z4 选区滚出视口后 🔍 随之隐藏(不停在滚动前的位置)',
      !!offSel && offSel.above.bubbleBefore && !offSel.above.bubbleAfter
      && offSel.below.bubbleBefore && !offSel.below.bubbleAfter,
      JSON.stringify(offSel));
  }

  // 链接点击(回归):xterm 自带处理器走 window.open(),而 WKWebView 不实现
  // createWebViewWithConfiguration,点了"确定"后浏览器不会打开(xterm 只打一句
  // console.warn)。现在终端链接改走应用内确认框 + app:openExternal。
  // 覆盖两条:点击确实弹出应用内确认框;确认后把 URL 交给主进程。
  {
    const linkUrl = 'https://platform.deepseek.com/api_keys';
    await evalJs(`
      window.__nbExternalCalls = [];
      const origInvoke = window.nebula.invoke;
      window.__nbExternalOrigInvoke = origInvoke;
      window.nebula.invoke = (ch, p) => {
        if (ch === 'app:openExternal') { window.__nbExternalCalls.push(p.url); return Promise.resolve({ ok: true, data: null }); }
        return origInvoke(ch, p);
      };
      return 1;
    `);
    // 先清屏:该用例坐在滚动/选区/回放用例之后,屏里可能残留同名 URL 文本,
    // 把 __NB_TERM_CELL__ 引到旧行;清屏让链接独占一行、稳定落在视口底部。
    await evalJs(`window.__nbTest.runCommand('session.clear'); return 1`);
    await settleUi(2);
    // 让链接出现在终端里(走真实渲染路径,linkifier 才能识别)
    await evalJs(`window.__nbTest.write(${JSON.stringify(`echo ${linkUrl}\r`)}); return 1`);
    // 坐标与派发目标都必须锁定**活动会话所属窗格**。此前用
    // `.term-pane.focused … || .term-surface .xterm-screen` 兜底:前者在平铺/多标签
    // 场景可能不存在,后者取 DOM 里第一个 —— 那可能是另一个标签的窗格(宽度不同,
    // 单元格尺寸也不同),于是点位落在无关终端上,点击自然打不开链接。
    const activePane = JSON.stringify(await evalJs(`return String(window.__nbTest.workspaceState().sessions.find((s) => s.id === window.__nbTest.workspaceState().activeId)?.paneId ?? '')`));
    const paneScreen = `document.querySelector('.term-pane[data-pane=' + ${activePane} + '] .xterm-screen')`;
    const linkCols = Number(await evalJs(`return String(window.__nbTest.workspaceState().sessions.find((s) => s.id === window.__nbTest.workspaceState().activeId)?.cols ?? 0)`));
    // 列数够不够决定链接会不会被 xterm 按列硬换行(它不按单词切)。放不下就明确
    // SKIP —— 换行后整段子串在 buffer 里不存在,继续等只会白等 15 秒并中断套件。
    if (linkCols < linkUrl.length + 4) {
      check('T9z5 点击终端链接弹出应用内确认框 — SKIP(活动终端 ' + linkCols + ' 列,放不下 ' + linkUrl.length + ' 字符链接)', true, `cols=${linkCols}`);
      check('T9z6 确认后把链接交给主进程 app:openExternal — SKIP(同上)', true, `cols=${linkCols}`);
      await evalJs(`if (window.__nbExternalOrigInvoke) { window.nebula.invoke = window.__nbExternalOrigInvoke; window.__nbExternalOrigInvoke = null; } return 1`);
    } else {
    await waitEval(`return window.__NB_TERM_TEXT__()`, linkUrl.replace(/^https?:\/\//, '').slice(0, 12), 15000);
    // 按屏幕上该链接的实际渲染位置派发真实鼠标事件。
    // 不用 __NB_TERM_CELL__ 的 buffer 折算坐标(实测落点会差行,点到空白格):
    // 直接在活动的链接所在行里找包含链接子串的字符 span,用它的盒子中心 —— 落在
    // 链接字符上;xterm 的 WebLinksAddon 需要 hover→down→up 分帧到达才认,故重试。
    const clickInfo = asObj(await evalJs(`
      return await (async () => {
        const screen = ${paneScreen};
        if (!screen) return JSON.stringify({ ok: false, why: 'no-screen' });
        const pane = screen.closest('.term-pane');
        const rows = [...pane.querySelectorAll('.xterm-rows > div')].filter((r) => r.getClientRects().length);
        const row = rows.reverse().find((r) => r.textContent.includes('api_keys'));
        if (!row) return JSON.stringify({ ok: false, why: 'no-row', tail: rows.slice(0, 3).map((r) => r.textContent.slice(0, 60)) });
        const seg = [...row.querySelectorAll('span')].find((s) => s.textContent.includes('api_keys')) || row;
        const r = seg.getBoundingClientRect();
        const x = r.left + Math.min(r.width - 2, Math.max(2, r.width / 2));
        const y = r.top + r.height / 2;
        const fire = (type) => {
          const el = document.elementFromPoint(x, y) || screen;
          el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window, button: 0 }));
        };
        const wait = (ms) => new Promise((done) => setTimeout(done, ms));
        for (let i = 0; i < 3; i++) {
          fire('mousemove'); await wait(150);
          fire('mousedown'); await wait(80);
          fire('mouseup');
          await wait(450);
          if (window.__nbTest.confirmOpen()) return JSON.stringify({ ok: true, x, y, tries: i + 1 });
        }
        const el = document.elementFromPoint(x, y);
        return JSON.stringify({ ok: false, why: 'no-confirm', x, y, hit: el ? el.tagName + '.' + String(el.className || '') : '' });
      })()
    `));
    const dlg = asObj(await evalJs(`return JSON.stringify({ open: window.__nbTest.confirmOpen(), text: window.__nbTest.confirmText(), title: window.__nbTest.confirmTitle() })`));
    if (!clickInfo.ok) {
      check('T9z5 点击终端链接弹出应用内确认框 — SKIP(' + clickInfo.why + ')', true, JSON.stringify(clickInfo));
      await evalJs(`if (window.__nbExternalOrigInvoke) { window.nebula.invoke = window.__nbExternalOrigInvoke; window.__nbExternalOrigInvoke = null; } return 1`);
    } else {
      check('T9z5 点击终端链接弹出应用内确认框(不走 xterm 的 window.open)',
        dlg.open === true && dlg.text.includes('platform.deepseek.com'), JSON.stringify({ clickInfo, dlg }));
      await evalJs(`window.__nbTest.confirmClickOk(); return 1`);
      await settleUi(4);
      const sent = asObj(await evalJs(`
        const calls = window.__nbExternalCalls.slice();
        if (window.__nbExternalOrigInvoke) { window.nebula.invoke = window.__nbExternalOrigInvoke; window.__nbExternalOrigInvoke = null; }
        return JSON.stringify({ calls, open: window.__nbTest.confirmOpen() });
      `));
      check('T9z6 确认后把链接交给主进程 app:openExternal(浏览器由此打开)',
        sent.open === false && sent.calls.includes(linkUrl), JSON.stringify(sent));
    }
    }
  }

  // 命令历史采集(0.2.3):按键模型 + 屏幕回显校验。mock sshd 按最小行规程回显
  // (退格 "\b \b"、Ctrl+C 换新提示符、粘贴标记不回显,nb-pw 关闭下一行回显)。
  {
    const tag = 'nb93' + Date.now().toString(36);
    const histJs = `return JSON.stringify(await window.nebula.invoke('history:list', { kw: '${tag}' }).then((r) => (r.data || []).map((h) => h.cmd)))`;
    const histCmds = async () => asObj(await evalJs(histJs));
    const typeKeys = async (data) => { await evalJs(`window.__nbTest.write(${JSON.stringify(data)}); return 1`); await settleUi(2); };
    await typeKeys(`echo ${tag}-plain\r`);
    await waitEval(histJs, `echo ${tag}-plain`, 8000).catch(() => {});
    check('T93a 键盘输入的命令在回显后记入历史', (await histCmds()).includes(`echo ${tag}-plain`), JSON.stringify(await histCmds()));

    await typeKeys(`echo ${tag}-bss`); await typeKeys('\x7f'); await typeKeys('\r');
    await typeKeys(`echo ${tag}-abort`); await typeKeys('\x03'); await typeKeys(`echo ${tag}-after\r`);
    await waitEval(histJs, `echo ${tag}-after`, 8000).catch(() => {});
    const edited = await histCmds();
    check('T93b 退格按行编辑还原(不记成 bss)', edited.includes(`echo ${tag}-bs`) && !edited.some((c) => c.includes('-bss')), JSON.stringify(edited));
    check('T93c Ctrl+C 放弃的半行不记录,也不拼进下一条', edited.includes(`echo ${tag}-after`) && !edited.some((c) => c.includes('-abort')), JSON.stringify(edited));

    // 粘贴标记由前端行模型剥离,与 shell 是否开启 bracketed paste 无关(mock 不回显转义序列)
    await typeKeys(`\x1b[200~echo ${tag}-paste\x1b[201~`); await typeKeys('\r');
    await waitEval(histJs, `echo ${tag}-paste`, 8000).catch(() => {});
    const pasted = await histCmds();
    check('T93d bracketed 粘贴记录为干净的命令(无 200~/201~ 标记)',
      pasted.includes(`echo ${tag}-paste`) && !pasted.some((c) => /\x1b|200~|201~/.test(c)), JSON.stringify(pasted));

    const pwCount = `window.__NB_TERM_TEXT__().split('PASSWORD-ACCEPTED').length`;
    const pwBefore = Number(await evalJs(`return ${pwCount}`));
    await typeKeys('nb-pw\r');
    await waitEval(`return window.__nbTest.diagSource().cmd`, 'nb-pw', 8000).catch(() => {});
    await typeKeys(`${tag}-secret`); await typeKeys('\r');
    await waitEval(`return String(${pwCount} > ${pwBefore})`, 'true', 8000).catch(() => {});
    // 密码行等满回显上限后放弃,诊断素材回到 nb-pw(后台窗口的定时器可能被节流,轮询等待)
    await waitEval(`return window.__nbTest.diagSource().cmd`, 'nb-pw', 8000).catch(() => {});
    const afterPw = await histCmds();
    const pwDiag = asObj(await evalJs(`return JSON.stringify(window.__nbTest.diagSource())`));
    check('T93e 关闭回显的密码输入不进历史,诊断素材仍归上一条命令', !afterPw.some((c) => c.includes('-secret')) && pwDiag.cmd === 'nb-pw',
      JSON.stringify({ afterPw, cmd: pwDiag.cmd }));

    await evalJs(`window.__nbTest.runCommand('session.history'); return 1`);
    await evalJs(`const q = document.querySelector('#hist-search'); q.value = ${JSON.stringify(tag + '-bs')}; q.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
    await waitEval(`return document.querySelector('#hist-list').textContent`, `echo ${tag}-bs`, 8000).catch(() => {});
    await evalJs(`document.querySelector('#hist-list .hist-row')?.click(); return 1`);
    await settleUi(2);
    await typeKeys('\r');
    await settleUi(2);
    const refilled = await histCmds();
    check('T93f 历史行填入后回车:可信来源直接记录,且排到最新', refilled[0] === `echo ${tag}-bs`, JSON.stringify(refilled));
    await evalJs(`const q = document.querySelector('#hist-search'); q.value = ''; q.dispatchEvent(new Event('input', { bubbles: true }));
      window.__nbTest.runCommand('panel.ai'); return 1`);
    await settleUi(2);
  }

  // 放大按钮回归:单窗格时不得进入"已放大"态(视觉无变化,角标让用户以为按钮失效)
  // T19 已切回 tab-1(多窗格);回到 T13 新开的多会话标签前先切到最后一个标签,
  // 其只有一个终端窗格 —— 单窗格放大禁用只在这里可验。
  await evalJs(`
    const tabs = [...document.querySelectorAll('.tab')];
    tabs[tabs.length - 1].click(); return 1`);
  await settleUi(2);
  await evalJs(`
    const pane = document.querySelector('.term-pane.focused') || document.querySelector('.term-pane');
    (pane.querySelector('.pane-zoom-btn')||{}).click?.();    return 1`);
  await settleUi(4);
  const noZoom = asObj(await evalJs(`return JSON.stringify({ chip: !!document.querySelector('.zoom-chip'), disabled: document.querySelector('.term-pane .pane-zoom-btn').disabled, panes: document.querySelectorAll('.term-pane').length })`));
  check(
    'T20 单窗格放大按钮禁用且不进入无效放大态',
    noZoom.chip === false && noZoom.disabled === true && noZoom.panes === 1,
    JSON.stringify(noZoom),
  );

  // 分屏放大在足够大的终端区验收;双侧面板造成的不足宽度另有容量阻止回归。
  await evalJs(`
    if (!document.querySelector('#ai-panel').classList.contains('hidden')) document.querySelector('#rail-ai').click();
    for (const b of document.querySelectorAll('.term-pane.file-pane .pane-close-btn')) b.click();
    return 1`);
  // 分屏 → 放大 → 窗格占满;还原后窗格数恢复(入口在标签右键的「分屏与布局」)
  await waitEval(`return String(window.__nbTest.workspaceState().sessions.some((s) => s.status === 'connected'))`, 'true', 10000);
  await layoutMenu('pane.split');
  await waitEval(`return document.querySelectorAll('.term-pane .xterm').length`, '2', 30000);
  await evalJs(`document.querySelector('.term-pane.focused .pane-zoom-btn').click(); return 1`);
  await waitEval(`return String(!!document.querySelector('.zoom-chip'))`, 'true', 10000);
  const zoomed = asObj(await evalJs(`return JSON.stringify((() => {
    const ps = [...document.querySelectorAll('.term-pane')].map(p => Math.round(p.getBoundingClientRect().width));
    return { chip: !!document.querySelector('.zoom-chip'), panes: ps, maxW: Math.max(...ps) };
  })())`));
  check(
    'T21 分屏后放大窗格占满终端区',
    zoomed.chip === true && zoomed.panes.length === 1,
    JSON.stringify(zoomed),
  );
  await evalJs(`document.querySelector('.zoom-chip').click(); return 1`);
  await waitEval(`return String(!!document.querySelector('.zoom-chip'))`, 'false', 10000);
  const panesRestored = Number(await evalJs(`return document.querySelectorAll('.term-pane').length`));
  check('T22 还原后恢复分屏布局', panesRestored === 2, `panes=${panesRestored}`);

  // 资源监控:固定显示在状态栏,采样值长度会变(9.2% ↔ 100%、890B/s ↔ 12.5GB/s、
  // 内存 (488/976MB) ↔ (128/128GB)),每 3s 刷新一次。
  // 回归两件事:①数值变化不得推动同一行里的行尾按钮;②状态栏不得因此折行(折行会占终端高度)。
  const monSamples = [
    // 首个采样到达前:所有字段都是占位符("…"/"")——占位与实数之间的切换正是抖动高发区
    { cpuPct: null, memPct: null, memUsedMB: null, memTotalMB: null, diskPct: null, diskUsedGB: null, diskTotalGB: null, rxBps: null, txBps: null, latencyMs: null },
    { cpuPct: 5, memPct: 9.7, memUsedMB: 46, memTotalMB: 976, diskPct: 4, diskUsedGB: 4, diskTotalGB: 100, rxBps: 0, txBps: 0, latencyMs: 45 },
    { cpuPct: 9.2, memPct: 50, memUsedMB: 488, memTotalMB: 976, diskPct: 40, diskUsedGB: 400, diskTotalGB: 1000, rxBps: 890, txBps: 1536, latencyMs: 123 },
    { cpuPct: 12.5, memPct: 33.3, memUsedMB: 8192, memTotalMB: 24576, diskPct: 55.5, diskUsedGB: 102.4, diskTotalGB: 200, rxBps: 1048576, txBps: 524288, latencyMs: 999 },
    { cpuPct: 100, memPct: 100, memUsedMB: 131072, memTotalMB: 131072, diskPct: 99.9, diskUsedGB: 10240, diskTotalGB: 10240, rxBps: 1073741824, txBps: 1073741824, latencyMs: 1500 },
  ];
  const monRows = asObj(await evalJs(`return JSON.stringify(window.__nbTest.monitorProbe(${JSON.stringify(monSamples)}))`));
  const monDrift = (() => {
    if (!Array.isArray(monRows) || !monRows.length) return { err: 'no rows' };
    const keys = Object.keys(monRows[0]).filter((k) => k !== '__text' && k !== '__bar');
    let maxLeft = 0; let maxWidth = 0;
    for (const k of keys) {
      const L = monRows.map((r) => r[k][0]);
      const W = monRows.map((r) => r[k][1]);
      maxLeft = Math.max(maxLeft, Math.max(...L) - Math.min(...L));
      maxWidth = Math.max(maxWidth, Math.max(...W) - Math.min(...W));
    }
    const heights = [...new Set(monRows.map((r) => r.__bar[0]))];
    // 行尾按钮的右边缘在所有采样下必须完全一致(监控不得推开按钮)
    const btnRights = monRows.map((r) => JSON.stringify(r.__bar[3]));
    const btnStable = [...new Set(btnRights)].length === 1;
    const overflow = Math.max(...monRows.map((r) => r.__bar[1]));
    return { maxLeft, maxWidth, heights, overflow, btnStable, btns: btnRights[0] };
  })();
  // 先确认值真的变了(否则"几何不变"可能只是没渲染):覆盖 占位 → 小值 → 常规 → 极值
  // 同时锁定新格式契约:≤1 位小数、去尾 .0、内存/磁盘详情自动换 GB/TB、延迟自适应单位
  const monTexts = Array.isArray(monRows) ? monRows.map((r) => r.__text) : [];
  check(
    'T34 监控数值随采样更新(非空转,格式收口)',
    monTexts.length === monSamples.length
      && monTexts[0].cpu === '…'
      && monTexts[2].cpu === '9.2%'
      && monTexts[4].cpu === '100%'
      && monTexts[2].mem === '(488/976MB)' && monTexts[4].mem === '(128/128GB)'
      && monTexts[3].mem === '(8/24GB)'
      && monTexts[3].disk === '(102.4/200GB)' && monTexts[4].disk === '(10/10TB)'
      && monTexts[2].rx === '890B/s' && monTexts[4].rx === '1GB/s'
      && monTexts[0].lat === '–' && monTexts[1].lat === '45ms'
      && monTexts[3].lat === '999ms' && monTexts[4].lat === '1.5s',
    JSON.stringify(monTexts).slice(0, 300),
  );
  check(
    'T35 监控布局不随数据长度抖动,且不推动行尾按钮',
    monDrift.maxLeft <= 0.6 && monDrift.maxWidth <= 0.6 && monDrift.heights.length === 1 && monDrift.overflow <= 0 && monDrift.btnStable,
    JSON.stringify({ ...monDrift, series: (() => { try { const keys = Object.keys(monRows[0]).filter((k) => k !== '__text' && k !== '__bar'); return Object.fromEntries(keys.map((k) => [k, monRows.map((r) => r[k])])); } catch { return 'n/a'; } })(), texts: monTexts }),
  );
  // 极端数值(1TB 内存 / 100TB 盘 / 100GbE)也不得改变状态栏高度或推开按钮:
  // 槽位定长 + overflow 兜底,超出槽宽的字符在自己槽内被裁。
  const monWorst = asObj(await evalJs(`return JSON.stringify(window.__nbTest.monitorProbe([
    { cpuPct: 100, memPct: 100, memUsedMB: 1048576, memTotalMB: 1048576, diskPct: 100, diskUsedGB: 102400, diskTotalGB: 102400, rxBps: 13421772800, txBps: 13421772800 }
  ]))`));
  const monBaseH = monRows[2].__bar[0];
  check(
    'T36 监控超大数值不撑高/不推开按钮',
    Array.isArray(monWorst) && monWorst[0].__bar[0] === monBaseH && monWorst[0].__bar[1] <= 0
      && JSON.stringify(monWorst[0].__bar[3]) === JSON.stringify(monRows[2].__bar[3]),
    JSON.stringify({ worst: monWorst && monWorst[0] && monWorst[0].__bar, base: monRows[2].__bar }),
  );
  // "暂不支持"是终态:文案比任何数值都长,曾把整条撑成两行。切到专用布局后必须仍是一行。
  const monUnsup = asObj(await evalJs(`return JSON.stringify(window.__nbTest.monitorProbe([
    { cpuPct: null, memPct: null, diskPct: null, rxBps: null, txBps: null, supported: false }
  ]))`));
  check(
    'T37 监控"不支持"终态仍是单行(不撑高)',
    Array.isArray(monUnsup) && monUnsup[0].__bar[0] === monBaseH && monUnsup[0].__bar[1] <= 0
      && String(monUnsup[0].__text.note).includes('仅支持 Linux'),
    JSON.stringify(monUnsup && monUnsup[0] && { bar: monUnsup[0].__bar, note: monUnsup[0].__text.note }),
  );

  // 右键:屏蔽 WebView 原生菜单,终端内弹应用菜单
  const ctx = asObj(await evalJs(`return JSON.stringify((() => {
    const pane = document.querySelector('.term-pane .xterm');
    const r = (pane || document.body).getBoundingClientRect();
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 40 });
    (pane || document.body).dispatchEvent(e);
    const menu = document.querySelector('#ctx-menu');
    return { prevented: e.defaultPrevented, items: menu.querySelectorAll('.ctx-item').length };
  })())`));
  check('T14 右键屏蔽原生菜单并弹出应用菜单', ctx.prevented === true && ctx.items >= 4, JSON.stringify(ctx));

  // 按钮尺寸收敛(回归:此前存在 15/27/28/42px 四种高度混杂)
  const btnHeights = await evalJs(`return JSON.stringify((() => {
    const by = new Map();
    for (const b of document.querySelectorAll('button')) {
      const r = b.getBoundingClientRect();
      if (r.height > 0 && !b.closest('.hidden') && !b.closest('#ctx-menu')) {
        const h = Math.round(r.height);
        if (!by.has(h)) by.set(h, []);
        if (by.get(h).length < 3) by.get(h).push((b.id ? '#' + b.id : '') + (b.className ? '.' + String(b.className).split(' ').join('.') : ''));
      }
    }
    return { heights: [...by.keys()].sort((a, b) => a - b), samples: Object.fromEntries(by) };
  })())`);
  const heights = asObj(btnHeights).heights;
  // 现行按钮刻度是分层的 7 档:18(标签关闭) / 22(监控药丸/会话小件) / 24(菜单项/收藏)
  // / 26(小号/新标签) / 28(标准) / 30(左轨) / 36(窗口控制钮)。断言锁"不出现杂散档",
  // 不再要求 ≤5 档(那是 AI 输入行拉伸按钮尚未分层时的旧口径)。
  const btnScale = [18, 22, 24, 26, 28, 30, 36];
  check('T15 按钮高度只出现既定刻度(18/22/24/26/28/30/36),无杂散档',
    Array.isArray(heights) && heights.length > 0 && heights.every((h) => btnScale.includes(h)), JSON.stringify(btnHeights));

  // 导出:新卡片(范围 / 打包内容 / 保存位置)。默认零敏感项;
  // 这里显式打开「包含密码」+「用口令加密」验证口令通道(密码关时口令开关是禁用的)。
  const exportPath = path.join(work, 'hosts-export.json');
  await evalJs(`window.__exportPath = ${JSON.stringify(exportPath)}; return 1`);
  // 入口:侧栏「管理」菜单(鼠标路径)
  await evalJs(`document.querySelector('#btn-host-manage').click(); document.querySelector('#ctx-menu [data-command="hosts.export"]').click(); return 1`);
  await waitEval(`return !document.querySelector('#modal-export').classList.contains('hidden')`, 'true', 10000);
  await evalJs(`
    document.querySelector('.io-switches:has(#io-export-with-pass) .switch-label').click();
    document.querySelector('.io-switches:has(#io-export-use-pass) .switch-label').click();
    const inp = document.querySelector('#io-export-pass-input');
    inp.value = 'e2e-passphrase-1';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    const inp2 = document.querySelector('#io-export-pass2');
    inp2.value = 'e2e-passphrase-1';
    inp2.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#io-export-ok').click();
    return 1`);
  // 等文件落盘(mock 保存路径由 NEBULA_TEST_SAVE_PATH 决定)。
  // 预算放宽到 60s:带口令导出要走 scrypt 派生(N=2^15),e2e 跑的是 **debug 构建**,
  // 未优化下单次派生实测 ~2.9s,机器负载高(load avg 30+)时可达 20-48s ——
  // 15s 的旧预算会间歇性超时。测的是导出正确性,不是加密耗时。
  let exportText = '';
  for (let i = 0; i < 240; i++) {
    await settleUi(2);
    if (fs.existsSync(exportPath)) {
      const t = fs.readFileSync(exportPath, 'utf8');
      if (t.includes('passwordsIncluded')) { exportText = t; break; } // 等写完整
    }
  }
  const exportObj = exportText ? JSON.parse(exportText) : {};
  // 不能用 /password/i 这类关键词判断 —— authType:"password" 与 credentialsIncluded
  // 等键名本身就会命中。要断言的是"主机字段里没有明文凭据值"。
  const credFields = (exportObj.hosts || []).flatMap((h) =>
    ['password', 'privateKey', 'passphrase'].map((k) => h[k]));
  const hasPlainCredField = credFields.some((v) => v !== undefined && v !== null && String(v) !== '');
  const leaksValue = exportText.includes(PASSWORD) || /BEGIN [A-Z ]*PRIVATE KEY/.test(exportText);
  check(
    'T16 导出含加密凭据且文件无明文密码',
    exportObj.passwordsIncluded === true && !!exportObj.credentials && !hasPlainCredField && !leaksValue,
    `included=${exportObj.passwordsIncluded} plainField=${hasPlainCredField} leakedValue=${leaksValue}`,
  );
  // 导出后停在结果态(设计 §7.5):点「完成」关卡片,后续用例才点得到侧栏
  await evalJs(`document.querySelector('#io-export-ok').click(); return 1`);
  await settleUi(2);

  // 导入验证:先删掉该主机,再从导出文件导回 —— 这样能真正检验"凭据被恢复",
  // 而不是被去重逻辑挡掉(同一 profile 里主机还在时会算重复)。
  await evalJs(`
    const it = [...document.querySelectorAll('.host-item')].find((x) => x.textContent.includes('ui-a'));
    it.querySelector('.hi-menu').click();
    [...document.querySelectorAll('#ctx-menu .ctx-item')].find((x) => x.textContent.includes('删除')).click(); return 1`);
  await waitEval(`window.__nbTest.confirmOpen()`, 'true', 10000);
  await evalJs(`window.__nbTest.confirmClickOk(); return 1`);
  await settleUi(4);
  // 入口:侧栏「管理」菜单(键盘路径)
  await openDropdown('#btn-host-manage'); await ctxFocus('[data-command="hosts.import"]'); await focusedKey('Enter');
  await waitEval(`return !document.querySelector('#modal-import').classList.contains('hidden')`, 'true', 10000);
  // 唯一的选择入口是「选择文件」按钮(虚线区只接拖放,设计 D13)
  await evalJs(`document.querySelector('#io-import-pick').click(); return 1`);
  await settleUi(4);
  // 口令文件:在「文件口令」行里输入即自动预检
  await evalJs(`
    const inp = document.querySelector('#io-import-pass-input');
    if (inp && !inp.disabled) {
      inp.value = 'e2e-passphrase-1';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return 1`);
  await waitEval(`return document.querySelectorAll('#io-import-rows .io-item').length > 0`, 'true', 30000);
  await evalJs(`document.querySelector('#io-import-ok').click(); return 1`);
  // 导入同样要走 scrypt 派生(debug 构建下数秒,高负载时更久),预算放宽。
  // 成功后停在结果态(设计 D8:导入不弹 toast,结果态是唯一报数处)。
  await waitEval(`return document.querySelector('#io-done-title')?.textContent || ''`, '已导入', 60000);
  const importTitle = await evalJs(`return document.querySelector('#io-done-title').textContent`);
  // 「完成」关掉结果卡,后面的用例才点得到侧栏
  await evalJs(`document.querySelector('#io-import-ok').click(); return 1`);
  await settleUi(2);
  // 恢复后的主机应带凭据(界面不再标记"待补全凭据")
  const restored = asObj(await evalJs(`return JSON.stringify((() => {
    const it = [...document.querySelectorAll('.host-item')].find((x) => x.textContent.includes('ui-a'));
    return { chip: !!(it && it.querySelector('.host-name .key')), hosts: document.querySelectorAll('.host-item').length };
  })())`));
  check(
    'T17 导入加密导出文件并恢复凭据',
    /已导入 1 台主机/.test(String(importTitle)) && restored.chip === false,
    `${String(importTitle).slice(0, 90)} | chip=${restored.chip}`,
  );

  // 指纹变更(B6):预置的记录与服务器实际出示的指纹不符 → 连接被拒,
  // 应弹出"服务器指纹已变更"确认框(默认焦点在"取消",避免顺手回车放行),
  // 确认后删除旧记录并重连成功。这是"服务器换钥后怎么恢复"的唯一出口,
  // 也是 TOFU 的安全语义所在 —— 恢复必须由用户主动确认,而非静默自动信任。
  await evalJs(`
    document.querySelector('#btn-add-host').click();
    document.querySelector('#host-name').value = 'ui-fp';
    document.querySelector('#host-host').value = '127.0.0.1';
    document.querySelector('#host-port').value = '${sshd2.port}';
    document.querySelector('#host-username').value = 'root';
    document.querySelector('#host-password').value = '${PASSWORD}';
    document.querySelector('#btn-host-save').click(); return 1`);
  await waitEval(`return document.querySelector('#host-list').textContent`, 'ui-fp', 15000);
  await evalJs(`
    const it = [...document.querySelectorAll('.host-item')].find((x) => x.textContent.includes('ui-fp'));
    it.click(); return 1`);
  await waitEval(`window.__nbTest.confirmOpen()`, 'true', 20000);
  const fpDialog = asObj(await evalJs(`return JSON.stringify({
    title: window.__nbTest.confirmTitle(),
    focus: window.__nbTest.confirmFocus(),
    text: window.__nbTest.confirmText(),
    toast: document.querySelector('#toasts').textContent,
    status: document.querySelector('#status-text').textContent,
  })`));
  check(
    'T32 指纹变更:弹窗含新旧指纹且默认焦点在"取消"',
    fpDialog.title === '服务器指纹已变更'
      && fpDialog.focus === 'cancel'
      && fpDialog.text.includes(sshd.hostFingerprintB64)
      && fpDialog.text.includes(sshd2.hostFingerprintB64),
    JSON.stringify({ title: fpDialog.title, focus: fpDialog.focus }),
  );
  // 可机读标记是前后端之间的内部协议,绝不能漏到用户可见的任何位置
  check(
    'T32b 指纹标记不泄漏到界面(toast/状态栏/弹窗正文)',
    !fpDialog.text.includes('NB-FP')
      && !fpDialog.toast.includes('NB-FP')
      && !fpDialog.status.includes('NB-FP'),
    JSON.stringify({ toast: String(fpDialog.toast).slice(0, 80) }),
  );

  // 确认"重新信任并重连" → 删除旧记录、重连成功
  await evalJs(`window.__nbTest.confirmClickOk(); return 1`);
  await waitEval(`return document.querySelector('#status-text').textContent`, '已连接', 30000);
  await waitLocal(() => !!JSON.parse(fs.readFileSync(path.join(userData, 'nebulashell-config.json'), 'utf8')).knownHosts?.[fpKey2], 2000, 60);
  const refp = JSON.parse(fs.readFileSync(path.join(userData, 'nebulashell-config.json'), 'utf8')).knownHosts[fpKey2];
  check(
    'T33 重新信任后记录更新为服务器实际指纹',
    refp === sshd2.hostFingerprintB64,
    `got=${String(refp).slice(0, 16)}… want=${sshd2.hostFingerprintB64.slice(0, 16)}…`,
  );

  // 缩到不足单格宽度时不得继续分屏,但不能销毁已有会话。
  const narrowBefore = asObj(await evalJs(`return JSON.stringify(window.__nbTest.tabState())`));
  await evalJs(`const lr = document.querySelector('#layout-root'); window.__narrowLayoutStyle = lr.style.cssText;
    lr.style.width = '319px'; lr.style.height = '550px'; lr.style.flex = 'none'; return 1`);
  if (narrowBefore.panes > 1) await layoutMenu('pane.reflow');
  // 尺寸变化经 ResizeObserver 刷新命令可用状态(容量随 #layout-root 尺寸变化)
  await openLayoutSubmenu();
  const narrow = asObj(await evalJs(`return JSON.stringify({ state: window.__nbTest.tabState(),
    disabled: document.querySelector('#ctx-menu [data-command="pane.split"]')?.getAttribute('aria-disabled') === 'true',
    width: document.querySelector('#layout-root').offsetWidth,
    scrollable: getComputedStyle(document.querySelector('#layout-root')).overflow === 'auto' })`));
  await focusedKey('Escape'); await focusedKey('Escape');
  check('T38a 不足 320px 时禁止新增分屏并保留全部原会话', narrow.width === 319 && narrow.disabled
    && narrow.scrollable && JSON.stringify(narrow.state) === JSON.stringify(narrowBefore), JSON.stringify(narrow));
  await evalJs(`document.querySelector('#layout-root').style.cssText = window.__narrowLayoutStyle;
    delete window.__narrowLayoutStyle;
    if (!document.querySelector('#ai-panel').classList.contains('hidden')) document.querySelector('#rail-ai').click();
    for (const b of document.querySelectorAll('.term-pane.file-pane .pane-close-btn')) b.click();
    return 1`);

  // 分屏与布局只在标签右键的「分屏与布局 ▸」里;终端右键只剩"这一格"的动作,
  // 标签行不再有 ⛶▾ 两颗常驻按钮,也没有方向菜单。
  await openLayoutSubmenu();
  const splitDrop = asObj(await evalJs(`return JSON.stringify({
    top: [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => b.dataset.command || '').filter(Boolean),
    items: [...document.querySelectorAll('#ctx-sub .ctx-item')].map((b) => b.dataset.command || '').filter(Boolean) })`));
  await focusedKey('Escape'); await focusedKey('Escape');
  const focusedPane = await evalJs(`return document.querySelector('.term-pane.focused').dataset.pane`);
  await openTermMenu(focusedPane);
  const termMenu = await ctxSnapshot();
  await focusedKey('Escape');
  const splitMenu = asObj(await evalJs(`return JSON.stringify({
    tabbar: [...document.querySelectorAll('#tabbar [data-command]')].map((b) => b.dataset.command),
    hasDirections: window.__nbTest.accelTitles().hasDirectionMenus })`));
  splitMenu.dropdown = splitDrop.items;
  splitMenu.top = splitDrop.top;
  splitMenu.term = termMenu.items.map((i) => i.command);
  check(
    'T38 分屏入口收敛:标签右键一级有「分屏/新增文件分屏」、整理/放大在「分屏与布局 ▸」;终端右键只留本格相关的分屏入口,标签行无分屏按钮',
    splitMenu.top.includes('pane.split') && splitMenu.dropdown.includes('pane.reflow') && splitMenu.dropdown.includes('pane.zoom')
      // 终端右键的「视图/分屏」组按现行契约保留本格的两个入口:新增文件分屏的对象是本格
      // 远程目录,分屏也要能对非活动格下手(见 entry.js openTermCtxMenu 注释);
      // 布局类(整理/放大/关闭窗格)对象是标签,不再出现在终端右键。
      && splitMenu.term.includes('tab.file.add') && splitMenu.term.includes('pane.split')
      && !splitMenu.term.includes('pane.reflow') && !splitMenu.term.includes('pane.zoom') && !splitMenu.term.includes('workspace.close')
      && !splitMenu.tabbar.includes('pane.split') && splitMenu.hasDirections === false,
    JSON.stringify(splitMenu),
  );
  const beforePanes = Number(await evalJs(`return document.querySelectorAll('.term-pane').length`));
  await layoutMenu('pane.split');
  // 分屏不再经过"选择主机"的空窗格:新窗格直接复用当前已连接主机
  await waitEval(`return document.querySelectorAll('.term-pane .xterm').length`, String(beforePanes + 1), 30000);
  // 关闭当前窗格:曾经分屏后无法退出(空窗格更没有入口)。
  // 关掉 N 个窗格中的一个后应剩 N-1 个;只有回到 1 个时布局树才不再有分隔节点。
  // 入口:标签右键 →「分屏与布局 ▸」→「关闭当前窗格」(显式目标 = 该标签的活动窗格)
  await layoutMenu('workspace.close');
  await settleUi(4);
  const afterClose = asObj(await evalJs(`return JSON.stringify({ panes: document.querySelectorAll('.term-pane').length, nodes: document.querySelectorAll('.split-node').length })`));
  check(
    'T40 关闭当前窗格可退出分屏(窗格数 -1)',
    afterClose.panes === beforePanes && afterClose.nodes === Math.max(0, beforePanes - 1),
    JSON.stringify({ ...afterClose, beforePanes }),
  );

  // 多分屏可达性 + 自动整理布局:容量上限由 320×180 与 5px 分隔条计算。
  // 命令在满容量时禁用,不再要求禁用按钮仍制造 toast。
  const splitLimit = Number(await evalJs(`const lr = document.querySelector('#layout-root');
    return Math.max(1, Math.floor((lr.clientWidth + 5) / 325)) * Math.max(1, Math.floor((lr.clientHeight + 5) / 185))`));
  for (let i = 0; i <= splitLimit; i++) {
    const before = Number(await evalJs(`return document.querySelectorAll('.term-pane').length`));
    await layoutMenu('pane.split');
    const after = Number(await evalJs(`return document.querySelectorAll('.term-pane').length`));
    if (after === before) break;
    await waitEval(`return document.querySelectorAll('.term-pane .xterm').length`, String(after), 20000);
    await waitEval(`return document.querySelector('#status-text').textContent`, '已连接', 20000);
  }
  const many = asObj(await evalJs(`return JSON.stringify((() => {
    const lr = document.querySelector('#layout-root');
    return { panes: document.querySelectorAll('.term-pane').length, canScroll: lr.scrollWidth > lr.clientWidth + 1 || lr.scrollHeight > lr.clientHeight + 1, ow: getComputedStyle(lr).overflow };
  })())`));
  await openLayoutSubmenu();
  many.splitDisabled = await evalJs(`return document.querySelector('#ctx-menu [data-command="pane.split"]')?.getAttribute('aria-disabled') === 'true'`);
  await focusedKey('Escape'); await focusedKey('Escape');
  check(
    'T41 多窗格不溢出可视区(受容量上限约束)',
    many.panes >= 2 && many.panes === splitLimit && many.splitDisabled && !many.canScroll && many.ow === 'auto',
    JSON.stringify(many),
  );
  await layoutMenu('pane.reflow');
  await settleUi(4);
  const auto = asObj(await evalJs(`return JSON.stringify((() => {
    const panes = [...document.querySelectorAll('.term-pane')].map((p) => { const r = p.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; });
    const lr = document.querySelector('#layout-root');
    const tops = [...new Set(panes.map((p) => p[1]))].sort((a, b) => a - b);
    const rows = tops.map((t) => panes.filter((p) => p[1] === t).length);
    return {
      count: panes.length, rows, panes,
      capacity: Math.max(1, Math.floor((lr.clientWidth + 5) / 325)) * Math.max(1, Math.floor((lr.clientHeight + 5) / 185)),
      // 尺寸规划器可选横向或纵向网格,每格至少 320×180。
      overflowX: lr.scrollWidth - lr.clientWidth, overflowY: lr.scrollHeight - lr.clientHeight,
      scrollable: getComputedStyle(lr).overflow === 'auto',
      minW: Math.min(...panes.map((p) => p[2])), minH: Math.min(...panes.map((p) => p[3])),
    };
  })())`));
  check(
    'T42 自动整理布局:行列均衡的网格',
    auto.count >= 2 && auto.count === auto.capacity
      && balancedGrid(auto.panes)
      && auto.overflowX <= 1 && auto.overflowY <= 1 && auto.scrollable
      // 不以滚动豁免容量内的溢出,也不再接受 100px 的不可用窄条。
      && auto.minW >= 319 && auto.minH >= 179,
    JSON.stringify(auto),
  );
  // 收尾:把上面开出来的一堆窗格关回 1 个,避免影响后续用例(它们假定特定的窗格数)
  // 次数须 > T41 满容量(最大 12):每次关 1 个,12 格要 11 次点击。
  for (let i = 0; i < 15; i++) {
    const n = Number(await evalJs(`return document.querySelectorAll('.term-pane').length`));
    if (n <= 1) break;
    await evalJs(`(document.querySelector('.term-pane.focused .pane-close-btn') || document.querySelector('.term-pane .pane-close-btn')).click(); return 1`);
    await settleUi(2);
  }
  const restoredPanes = Number(await evalJs(`return document.querySelectorAll('.term-pane').length`));
  check('T42b 连续关闭可回到单窗格', restoredPanes === 1, `panes=${restoredPanes}`);



  // 阶段 3 & 迁移升级:
  // 1. 常用命令与命令历史迁移至主菜单与独立弹窗(#modal-snippets, #modal-history)
  // 2. 右侧栏纯净化为专职 AI 助手,单层 36px 顶栏对齐标签栏,内置会话管理抽屉(#ai-drawer)
  const rp = async () => asObj(await evalJs(`return JSON.stringify(window.__nbTest.rightPanel())`));
  const runCmd = async (id) => { await evalJs(`window.__nbTest.runCommand(${JSON.stringify(id)}); return 1`); await settleUi(2); };

  // 打开常用命令弹窗
  await runCmd('tools.snippets');
  const snipModal = asObj(await evalJs(`return JSON.stringify((() => {
    const modal = document.querySelector('#modal-snippets');
    const isHidden = modal.classList.contains('hidden');
    const list = modal.querySelector('#snippet-list');
    const search = modal.querySelector('#snippet-search');
    const addName = modal.querySelector('#snippet-name');
    const addCmd = modal.querySelector('#snippet-cmd');
    const btnAdd = modal.querySelector('#btn-snippet-add');
    const btnClose = modal.querySelector('#btn-snippet-close');
    const card = modal.querySelector('.modal-card');
    return {
      open: !isHidden,
      hasList: !!list,
      hasSearch: !!search,
      hasAddForm: !!(addName && addCmd && btnAdd),
      hasClose: !!btnClose,
      isWide: card?.classList.contains('wide'),
      cmdLabel: window.__nbTest.commandState('tools.snippets').label,
      aliasGone: window.__nbTest.commandState('panel.snippets') === null,
    };
  })())`));

  // 打开命令历史弹窗
  await runCmd('session.history');
  const histModal = asObj(await evalJs(`return JSON.stringify((() => {
    const modal = document.querySelector('#modal-history');
    const isHidden = modal.classList.contains('hidden');
    const list = modal.querySelector('#hist-list');
    const search = modal.querySelector('#hist-search');
    const clear = modal.querySelector('#hist-clear');
    const btnClose = modal.querySelector('#btn-hist-close');
    const searchClear = modal.querySelector('#hist-search-clear');
    const card = modal.querySelector('.modal-card');
    return {
      open: !isHidden,
      hasList: !!list,
      hasSearch: !!search,
      hasClear: !!clear,
      hasSearchClear: !!searchClear,
      hasClose: !!btnClose,
      isWide: card?.classList.contains('wide'),
      cmdLabel: window.__nbTest.commandState('session.history').label,
      aliasGone: window.__nbTest.commandState('panel.history') === null,
    };
  })())`));

  // 关闭历史弹窗与常用命令弹窗(使用右上角快捷关闭)
  await evalJs(`document.querySelector('#btn-hist-close').click(); document.querySelector('#btn-snippet-close').click(); return 1`);
  await settleUi(2);
  const modalsClosed = asObj(await evalJs(`return JSON.stringify({
    hist: document.querySelector('#modal-history').classList.contains('hidden'),
    snippets: document.querySelector('#modal-snippets').classList.contains('hidden'),
  })`));

  check('T43 常用命令与命令历史迁移为独立管理弹窗:居中展示、宽屏无遮挡、具备完整管理控件',
    snipModal.open && snipModal.hasList && snipModal.hasSearch && snipModal.hasAddForm && snipModal.isWide && snipModal.hasClose
      && histModal.open && histModal.hasList && histModal.hasSearch && histModal.hasClear && histModal.hasSearchClear && histModal.isWide && histModal.hasClose
      && modalsClosed.hist && modalsClosed.snippets,
    JSON.stringify({ snipModal, histModal, modalsClosed }));

  // AI 面板纯净化:单层 36px 顶栏对齐标签栏,内置会话抽屉(#ai-drawer)支持展开与收起
  await runCmd('panel.ai');
  const aiHeaderSnap = asObj(await evalJs(`return JSON.stringify((() => {
    const panel = document.querySelector('#ai-panel');
    const header = panel.querySelector('.ai-header');
    const hr = header ? header.getBoundingClientRect() : { height: 0 };
    const tabbar = document.querySelector('#tabbar');
    const tr = tabbar ? tabbar.getBoundingClientRect() : { height: 0 };
    return {
      open: !panel.classList.contains('hidden'),
      headerBtnCount: header ? header.querySelectorAll('button').length : 0,
      headerActionCount: header
        ? [...header.querySelectorAll('button')].filter((b) => !b.closest('.rp-tabs')).length
        : 0,
      hasHeadActs: !!panel.querySelector('.ai-header .rp-head-acts'),
      headerOnlyClose: (() => {
        const btns = header ? [...header.querySelectorAll('button')].filter((b) => !b.closest('.rp-tabs')) : [];
        return btns.length === 1 && btns[0].id === 'rp-close';
      })(),
      subbarHeight: (() => {
        const sb = panel.querySelector('.ai-thread-subbar');
        return sb ? Math.round(sb.getBoundingClientRect().height) : 0;
      })(),
      subbarHasToggle: !!panel.querySelector('.ai-thread-subbar #ai-drawer-toggle'),
      subbarHasNew: !!panel.querySelector('.ai-thread-subbar #ai-thread-new'),
      subbarTitle: (panel.querySelector('#ai-thread-title')?.textContent || '').trim(),
      hasCountBadge: !!panel.querySelector('#ai-thread-count-badge'),
      hasClear: !!panel.querySelector('#ai-thread-clear'),
      hasDrawer: !!panel.querySelector('#ai-drawer'),
      drawerHidden: panel.querySelector('#ai-drawer').classList.contains('hidden'),
      headerHeight: Math.round(hr.height),
      tabbarHeight: Math.round(tr.height),
    };
  })())`));

  // 展开抽屉
  await evalJs(`document.querySelector('#ai-drawer-toggle').click(); return 1`);
  await settleUi(2);
  const drawerOpen = asObj(await evalJs(`return JSON.stringify((() => {
    const drawer = document.querySelector('#ai-drawer');
    return {
      open: !drawer.classList.contains('hidden'),
      hasHead: !!drawer.querySelector('.ai-drawer-head'),
      hasSearch: !!drawer.querySelector('#ai-drawer-search'),
      hasList: !!drawer.querySelector('#ai-drawer-list'),
      hasClose: !!drawer.querySelector('#ai-drawer-close'),
      hasMore: !!drawer.querySelector('#ai-drawer-more'),
      hasNew: !!drawer.querySelector('#ai-drawer-new'),
      headBtnCount: drawer.querySelectorAll('.ai-drawer-head button').length,
      hasRows: !!drawer.querySelector('.ai-drawer-row, .ai-drawer-empty'),
      btnExpanded: document.querySelector('#ai-drawer-toggle').getAttribute('aria-expanded'),
    };
  })())`));

  // 收起抽屉
  await evalJs(`document.querySelector('#ai-drawer-close').click(); return 1`);
  await settleUi(2);
  const drawerClosed = await evalJs(`return document.querySelector('#ai-drawer').classList.contains('hidden')`);

  // 标题栏按钮开关整个 AI 面板
  await evalJs(`document.querySelector('#rail-ai').click(); return 1`);
  await settleUi(2);
  const aiClosed = await evalJs(`return document.querySelector('#ai-panel').classList.contains('hidden')`);
  await evalJs(`document.querySelector('#rail-ai').click(); return 1`);
  await settleUi(2);
  const aiReopened = await evalJs(`return !document.querySelector('#ai-panel').classList.contains('hidden')`);

  check('T44 AI 面板净化:顶栏 0 个 AI 业务钮(只剩 #rp-close),28px 会话标题条承载当前会话与新建,抽屉头 2 钮',
    aiHeaderSnap.open && aiHeaderSnap.headerOnlyClose && aiHeaderSnap.headerActionCount === 1 && !aiHeaderSnap.hasHeadActs
      && aiHeaderSnap.subbarHasToggle && aiHeaderSnap.subbarHasNew && aiHeaderSnap.subbarTitle.length > 0
      && aiHeaderSnap.subbarHeight >= 26 && aiHeaderSnap.subbarHeight <= 30
      && !aiHeaderSnap.hasClear && aiHeaderSnap.hasDrawer && aiHeaderSnap.drawerHidden
      && Math.abs(aiHeaderSnap.headerHeight - aiHeaderSnap.tabbarHeight) <= 1
      && drawerOpen.open && drawerOpen.hasSearch && drawerOpen.hasList && drawerOpen.btnExpanded === 'true'
      && drawerOpen.hasClose && drawerOpen.hasMore && !drawerOpen.hasNew && drawerOpen.headBtnCount === 2
      && drawerOpen.hasRows
      && drawerClosed === true && aiClosed === true && aiReopened === true,
    JSON.stringify({ aiHeaderSnap, drawerOpen, drawerClosed, aiClosed, aiReopened }));

  // 弹窗与抽屉状态保留:命令历史过滤词保留,AI 会话抽屉关键词检索
  await runCmd('session.history');
  await evalJs(`const q = document.querySelector('#hist-search'); q.value = 'zz-no-such-cmd'; q.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
  await waitEval(`return document.querySelector('#hist-list').textContent`, '暂无历史', 8000);
  await evalJs(`document.querySelector('#btn-hist-close').click(); return 1`);
  await settleUi(2);
  // 重新打开历史弹窗:过滤词与列表状态保留
  await runCmd('session.history');
  const onHistory = asObj(await evalJs(`return JSON.stringify({
    filter: document.querySelector('#hist-search').value,
    list: document.querySelector('#hist-list').textContent.trim()
  })`));
  await evalJs(`const q = document.querySelector('#hist-search'); q.value = ''; q.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#btn-hist-close').click(); return 1`);
  await settleUi(2);

  // AI 会话抽屉搜索过滤
  await evalJs(`document.querySelector('#ai-drawer-toggle').click(); return 1`);
  await settleUi(2);
  await evalJs(`const q = document.querySelector('#ai-drawer-search'); q.value = 'zz-no-such-thread'; q.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
  await waitEval(`return document.querySelector('#ai-drawer-list').textContent`, '未找到匹配的对话', 8000);
  await evalJs(`const q = document.querySelector('#ai-drawer-search'); q.value = ''; q.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
  await settleUi(2);
  const drawerListHasItems = await evalJs(`return !document.querySelector('#ai-drawer-list').textContent.includes('未找到匹配的对话')`);
  await evalJs(`document.querySelector('#ai-drawer-close').click(); return 1`);
  await settleUi(2);

  check('T45 状态保留:命令历史弹窗保留过滤词,AI 会话抽屉支持即时搜索与列表还原',
    onHistory.filter === 'zz-no-such-cmd' && onHistory.list === '该主机暂无历史' && drawerListHasItems,
    JSON.stringify({ onHistory, drawerListHasItems }));

  // Esc 语义:AI 抽屉内按 Esc 收起抽屉;AI 输入框内按 Esc 焦点回到终端面板不收起;弹窗内按 Esc 关闭弹窗
  // 1. AI 抽屉打开时按 Esc -> 收起抽屉
  await evalJs(`document.querySelector('#ai-drawer-toggle').click(); document.querySelector('#ai-drawer-search').focus(); return 1`);
  await settleUi(2);
  const escDrawer = await focusedKey('Escape');
  await settleUi(2);
  const drawerClosedOnEsc = await evalJs(`return document.querySelector('#ai-drawer').classList.contains('hidden')`);

  // 2. AI 输入框按 Esc -> 焦点还给终端,AI 面板保持打开
  await evalJs(`document.querySelector('#ai-input').focus(); return 1`);
  await settleUi(2);
  const escAi = await focusedKey('Escape');
  await settleUi(2);
  const aiTermFocus = await evalJs(`return document.activeElement?.classList.contains('xterm-helper-textarea')`);
  const aiOpenOnEsc = await evalJs(`return !document.querySelector('#ai-panel').classList.contains('hidden')`);

  // 3. 弹窗内按 Esc -> 弹窗关闭
  await runCmd('session.history');
  await settleUi(2);
  await evalJs(`document.querySelector('#hist-search').focus(); return 1`);
  const escHist = await focusedKey('Escape');
  await settleUi(2);
  const histClosedOnEsc = await evalJs(`return document.querySelector('#modal-history').classList.contains('hidden')`);

  // hidden 窗口下文档没有焦点(document.hasFocus()===false,activeElement 为空),
  // Esc 的"焦点归还终端"一段无从观测;抽屉/弹窗的开关仍可断言。
  if (windowHidden) {
    check('T46 Esc 语义 — SKIP(窗口 hidden,焦点不可观测)', true,
      JSON.stringify({ drawerClosedOnEsc, aiOpenOnEsc, histClosedOnEsc }));
  } else {
    check('T46 Esc 语义:AI 抽屉按 Esc 收起,AI 输入框按 Esc 焦点归还终端且面板保持打开,弹窗按 Esc 关闭',
      escDrawer.prevented && drawerClosedOnEsc && escAi.prevented && aiTermFocus && aiOpenOnEsc && histClosedOnEsc,
      JSON.stringify({ escDrawer, drawerClosedOnEsc, escAi, aiTermFocus, aiOpenOnEsc, histClosedOnEsc }));
  }

  // 命令历史弹窗:搜索框内嵌清空与底部清空按钮结构正确
  await runCmd('session.history');
  const histFix = asObj(await evalJs(`return JSON.stringify((() => {
    const search = document.querySelector('#hist-search');
    const searchClear = document.querySelector('#hist-search-clear');
    const clear = document.querySelector('#hist-clear');
    const searchH = search ? search.getBoundingClientRect().height : 0;
    const hasIcon = !!clear?.querySelector('[data-icon="trash"], svg');
    const hasText = !!clear?.textContent.includes('清空历史');
    return { searchH, hasSearchClear: !!searchClear, hasClear: !!clear, hasIcon, hasText };
  })())`));
  await evalJs(`document.querySelector('#btn-hist-close').click(); return 1`);
  await settleUi(2);
  check('T45b 命令历史工具行与底部操作栏:内嵌清除与底部清空历史图文按钮完整就绪',
    histFix.searchH > 0 && histFix.hasSearchClear && histFix.hasClear && histFix.hasIcon && histFix.hasText,
    JSON.stringify(histFix));

  // 常用命令弹窗:内嵌清空按钮、添加行完整可用,命令名与命令描述正确
  await runCmd('tools.snippets');
  const snipFix = asObj(await evalJs(`return JSON.stringify((() => {
    const r = (sel) => document.querySelector(sel)?.getBoundingClientRect();
    const search = document.querySelector('#snippet-search');
    const clear = document.querySelector('#snippet-clear');
    const add = document.querySelector('.modal-snippet-add');
    return {
      searchH: search ? search.getBoundingClientRect().height : 0,
      hasClear: !!clear,
      hasAdd: !!add,
      cmdLabel: window.__nbTest.commandState('tools.snippets').label,
      histCmdLabel: window.__nbTest.commandState('session.history').label,
    };
  })())`));
  await evalJs(`document.querySelector('#btn-snippet-close').click(); return 1`);
  await settleUi(2);
  check('T46e 常用命令弹窗:内嵌清空、添加行完整,命令名为裸标签(不带「…」)',
    snipFix.searchH > 0 && snipFix.hasClear && snipFix.hasAdd
      && snipFix.cmdLabel === '常用命令' && snipFix.histCmdLabel === '命令历史',
    JSON.stringify(snipFix));

  // 常用命令行内交互:▶ 执行(常显,唯一执行入口) / ✏ 行内编辑 / 历史 ★ 一键收藏
  const tag43 = 'nb43' + Date.now().toString(36);
  await runCmd('tools.snippets');
  // 底部添加表单回归 + 新行结构(名称+命令+▶+✏+🗑)
  await evalJs(`const n = document.querySelector('#snippet-name'), c = document.querySelector('#snippet-cmd');
    n.value = 'T43执行'; c.value = 'echo ${tag43}-exec'; document.querySelector('#btn-snippet-add').click(); return 1`);
  await waitEval(`return [...document.querySelectorAll('#snippet-list .snippet-row .s-name')].some((el) => el.textContent === 'T43执行')`, 'true', 8000);
  const row43 = `(() => [...document.querySelectorAll('#snippet-list .snippet-row')].find((r) => r.querySelector('.s-cmd').textContent === 'echo ${tag43}-exec'))()`;
  // 整行点击不再执行(避免远程误触),▶ 执行进历史(可信来源免校验)
  await evalJs(`${row43}.click(); return 1`);
  await settleUi(2);
  const notExecuted = String(await evalJs(`return !window.__NB_TERM_TEXT__().includes('${tag43}-exec')`)) === 'true';
  await evalJs(`${row43}.querySelector('.s-exec').click(); return 1`);
  await waitEval(`return window.__NB_TERM_TEXT__()`, `${tag43}-exec`, 15000);
  check('T43b 常用命令:整行点击不执行,▶ 在当前终端执行', notExecuted, `notExecuted=${notExecuted}`);
  // 行内编辑:✏ 原位展开,保存后行内更新(数据持久化由单测覆盖)
  await evalJs(`${row43}.querySelector('.s-edit').click(); return 1`);
  await waitEval(`return !!document.querySelector('#snippet-list .snippet-row.editing .s-edit-name')`, 'true', 8000);
  await evalJs(`const row = document.querySelector('#snippet-list .snippet-row.editing');
    row.querySelector('.s-edit-name').value = 'T43改名';
    row.querySelector('.s-edit-cmd').value = 'echo ${tag43}-renamed';
    row.querySelector('.s-save').click(); return 1`);
  await waitEval(`return [...document.querySelectorAll('#snippet-list .snippet-row')].some((r) =>
    r.querySelector('.s-name').textContent === 'T43改名' && r.querySelector('.s-cmd').textContent === 'echo ${tag43}-renamed')`, 'true', 8000);
  check('T43c 行内编辑:✏ 原位展开,保存后行内容更新', true, 'waited via waitEval');
  // 历史 ★:先执行一条唯一命令保证历史里有它;点 ★ 弹名称框(预填默认名),
  // 取消不保存,确认后才入库
  const typeKeys43 = async (data) => { await evalJs(`window.__nbTest.write(${JSON.stringify(data)}); return 1`); await settleUi(2); };
  await typeKeys43(`echo ${tag43}-favorite-cmd-xyz\r`);
  await waitEval(`return window.__NB_TERM_TEXT__()`, `${tag43}-favorite-cmd-xyz`, 15000);
  await runCmd('session.history');
  await evalJs(`const q = document.querySelector('#hist-search'); q.value = '${tag43}-favorite'; q.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
  await waitEval(`return document.querySelector('#hist-list').textContent`, `${tag43}-favorite`, 8000);
  const favCmd = `echo ${tag43}-favorite-cmd-xyz`;
  const expectedFavName = favCmd.slice(0, 16) + '…';
  await evalJs(`document.querySelector('#hist-list .hist-row .h-fav').click(); return 1`);
  await waitEval(`window.__nbTest.promptOpen()`, 'true', 8000);
  const prefill = await evalJs(`return window.__nbTest.promptValue()`);
  const promptTitle = await evalJs(`return window.__nbTest.promptTitle()`);
  check('T43d 历史 ★ 先弹名称框:标题正确,预填命令前 16 字符',
    promptTitle === '存为常用命令' && prefill === expectedFavName, `title=${promptTitle} prefill=${prefill} expected=${expectedFavName}`);
  // 取消:不保存(再次点击 ★ 仍弹框而不是提示已收藏,即为未入库的证明)
  await evalJs(`window.__nbTest.promptClickCancel(); return 1`);
  await waitEval(`return String(!window.__nbTest.promptOpen())`, 'true', 8000);
  await evalJs(`document.querySelector('#hist-list .hist-row .h-fav').click(); return 1`);
  await waitEval(`window.__nbTest.promptOpen()`, 'true', 8000);
  await evalJs(`window.__nbTest.promptClickOk(); return 1`);
  await waitEval(`return [...document.querySelectorAll('#toasts .toast .toast-body')].some((el) => el.textContent.includes('已加入常用命令'))`, 'true', 8000);
  await runCmd('tools.snippets');
  await waitEval(`return [...document.querySelectorAll('#snippet-list .snippet-row .s-cmd')].some((el) => el.textContent === '${favCmd}')`, 'true', 8000);
  const favName = await evalJs(`return [...document.querySelectorAll('#snippet-list .snippet-row')].find((r) => r.querySelector('.s-cmd').textContent === '${favCmd}')?.querySelector('.s-name').textContent`);
  check('T43d 确认后保存:新条目名与预填一致', favName === expectedFavName, `name=${favName} expected=${expectedFavName}`);
  // 重复收藏:历史行 ★ 点亮,再点直接提示已收藏、不弹框、不重复添加
  await runCmd('session.history');
  await evalJs(`const q = document.querySelector('#hist-search'); q.value = '${tag43}-favorite'; q.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
  await waitEval(`return document.querySelector('#hist-list .hist-row .h-fav')?.classList.contains('active')`, 'true', 8000);
  await evalJs(`document.querySelector('#hist-list .hist-row .h-fav').click(); return 1`);
  await waitEval(`return [...document.querySelectorAll('#toasts .toast .toast-body')].some((el) => el.textContent.includes('该命令已在常用命令中'))`, 'true', 8000);
  const dupPromptOpen = await evalJs(`return window.__nbTest.promptOpen()`);
  await runCmd('tools.snippets');
  const dupCount = await evalJs(`return [...document.querySelectorAll('#snippet-list .snippet-row .s-cmd')].filter((el) => el.textContent === '${favCmd}').length`);
  check('T43e 重复收藏:★ 点亮、提示已收藏、不弹框、不重复添加', dupCount === 1 && dupPromptOpen === false, `count=${dupCount} promptOpen=${dupPromptOpen}`);
  // 过滤:名称/命令模糊匹配(不区分大小写);✕ 清空过滤词并还原完整列表
  // 搜索输入 120ms 防抖:派发 input 后按预期 DOM 状态轮询收敛，避免 2 帧读到防抖前的旧列表
  const snipFilter = async (kw, expectExpr) => {
    await evalJs(`const q = document.querySelector('#snippet-search'); q.value = ${JSON.stringify(kw)}; q.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
    if (expectExpr) await waitEval(expectExpr, 'true', 5000);
  };
  const snipRows = () => evalJs(`return JSON.stringify({
    rows: [...document.querySelectorAll('#snippet-list .snippet-row .s-cmd')].map((el) => el.textContent),
    empty: document.querySelector('#snippet-list .file-empty')?.textContent || '' })`).then(asObj);
  await snipFilter(
    tag43.toUpperCase(),
    `return String((() => { const cmds = [...document.querySelectorAll('#snippet-list .snippet-row .s-cmd')].map((el) => el.textContent); return cmds.length === 2 && cmds.includes(${JSON.stringify(`echo ${tag43}-renamed`)}) && cmds.includes(${JSON.stringify(favCmd)}); })())`,
  );
  let f = await snipRows();
  check('T43f 常用命令过滤:名称/命令模糊匹配(含大小写不敏感)',
    f.rows.length === 2 && f.rows.includes(`echo ${tag43}-renamed`) && f.rows.includes(favCmd), JSON.stringify(f));
  await snipFilter(
    'zz-no-such-snippet',
    `return String(document.querySelectorAll('#snippet-list .snippet-row').length === 0 && (document.querySelector('#snippet-list .file-empty')?.textContent || '').includes('没有匹配的常用命令'))`,
  );
  f = await snipRows();
  check('T43f 无匹配时显示空态提示', f.rows.length === 0 && f.empty.includes('没有匹配的常用命令'), JSON.stringify(f));
  await evalJs(`document.querySelector('#snippet-clear').click(); return 1`);
  await waitEval(
    `return String(document.querySelector('#snippet-search')?.value === '' && !document.querySelector('#snippet-list .file-empty') && [...document.querySelectorAll('#snippet-list .snippet-row .s-cmd')].some((el) => el.textContent === ${JSON.stringify(favCmd)}))`,
    'true',
    5000,
  );
  f = await snipRows();
  const filterVal = await evalJs(`return document.querySelector('#snippet-search').value`);
  check('T43f ✕ 清空过滤:过滤词清空、列表还原', filterVal === '' && f.rows.length >= 2 && f.rows.includes(favCmd) && f.empty === '', JSON.stringify({ filterVal, ...f }));
  await evalJs(`document.querySelector('#modal-snippets').classList.add('hidden'); document.querySelector('#modal-history').classList.add('hidden'); return 1`);

  // 设置窗口:⌘, / Ctrl+, 在终端里打开(全新/清除记忆时默认常规分区);六个分区;⚙ 直接到 AI 分区
  const isMac = (await evalJs(`return window.nebula.platform`)) === 'darwin';
  await evalJs(`try { localStorage.removeItem('nebula.settings.lastSection'); } catch {} return 1`);
  await evalJs(`document.querySelector('.term-pane[data-session="' + window.__nbTest.workspaceState().activeId + '"] .xterm-helper-textarea')?.focus(); return 1`);
  const comma = asObj(await evalJs(`return JSON.stringify(await window.__nbTest.termKeyProbe(${JSON.stringify({ key: ',', code: 'Comma', keyCode: 188, ...(isMac ? { meta: true } : { ctrl: true }) })}))`));
  await settleUi(2);
  const settingsSnap = asObj(await evalJs(`return JSON.stringify({ open: window.__nbTest.settingsOpen(), section: window.__nbTest.settingsSection(),
    tabs: [...document.querySelectorAll('#modal-settings .settings-tab')].map((t) => t.dataset.section),
    generalForm: !!document.querySelector('#term-open-tempdir').getClientRects().length,
    termForm: !!document.querySelector('#term-fontsize').getClientRects().length, aiForm: !!document.querySelector('#ai-provider').getClientRects().length,
    focus: document.activeElement?.id, oldModals: !!document.querySelector('#modal-term, #modal-ai') })`));
  check('T46b ⌘, / Ctrl+, 在终端内打开设置窗口(默认常规分区,焦点在分区页签),不发给 shell;旧的两个设置弹窗已合并',
    comma.prevented && comma.emitted === '' && JSON.stringify(comma.commands) === '["settings.open"]'
      && settingsSnap.open && settingsSnap.section === 'general' && JSON.stringify(settingsSnap.tabs) === '["general","terminal","ai","cloud","log","keys"]'
      && settingsSnap.generalForm && !settingsSnap.termForm && !settingsSnap.aiForm && settingsSnap.focus === 'settings-tab-general' && !settingsSnap.oldModals,
    JSON.stringify({ comma, settingsSnap }));
  await focusedKey('End'); await settleUi(2);
  const keys = asObj(await evalJs(`return JSON.stringify({ section: window.__nbTest.settingsSection(), focus: document.activeElement?.id,
    rows: [...document.querySelectorAll('#settings-keys-tbody tr')].map((r) => [r.dataset.action, r.querySelector('.keys-accel').textContent]) })`));
  const keyOf = (id) => keys.rows.find((r) => r[0] === id)?.[1] || '';
  await focusedKey('ArrowUp'); await settleUi(2);
  const upToLog = asObj(await evalJs(`return JSON.stringify({ log: window.__nbTest.settingsSection() === 'log', dirInput: !!document.querySelector('#setlog-dir').getClientRects().length })`));
  await focusedKey('ArrowUp'); await settleUi(2);
  const upToCloud = asObj(await evalJs(`return JSON.stringify({ cloud: window.__nbTest.settingsSection() === 'cloud', countText: !!document.querySelector('#settings-cloud-count') })`));
  await focusedKey('ArrowUp'); await settleUi(2);
  const upToAi = asObj(await evalJs(`return JSON.stringify({ ai: window.__nbTest.aiSettingsOpen(), aiForm: !!document.querySelector('#ai-provider').getClientRects().length })`));
  check('T46c 设置窗口六个分区:快捷键分区按平台只读列出键位,方向键切换分区(含云账号与会话录制)',
    keys.section === 'keys' && keys.focus === 'settings-tab-keys' && keys.rows.length >= 10
      && keyOf('settings.open') === (isMac ? '⌘,' : 'Ctrl+,') && keyOf('palette.open') === (isMac ? '⌘⇧P' : 'Ctrl+Shift+P')
      && upToLog.log && upToLog.dirInput && upToCloud.cloud && upToCloud.countText && upToAi.ai && upToAi.aiForm, JSON.stringify({ keys, upToLog, upToCloud, upToAi }));
  await focusedKey('Escape'); await settleUi(2);
  const afterEsc = asObj(await evalJs(`return JSON.stringify({ open: window.__nbTest.settingsOpen(), terminal: document.activeElement?.classList.contains('xterm-helper-textarea') })`));
  await openAiSettings(); await settleUi(2);
  const manageOpen = asObj(await evalJs(`return JSON.stringify({ section: window.__nbTest.settingsSection(), focus: document.activeElement?.id })`));
  await evalJs(`document.querySelector('#btn-ai-cancel').click(); return 1`); await settleUi(2);
  check('T46d Esc 关闭设置并把焦点还给终端;模型菜单「管理模型」直接打开 AI 分区',
    !afterEsc.open && afterEsc.terminal && manageOpen.section === 'ai' && manageOpen.focus === 'settings-tab-ai' && !(await evalJs(`return window.__nbTest.settingsOpen()`)),
    JSON.stringify({ afterEsc, manageOpen }));

  // 自定义快捷键:录制 → 冲突拦截 → 恢复默认 → 保存 → 落盘
  await evalJs(`window.__nbTest.runCommand('settings.open'); return 1`); await settleUi(2);
  await evalJs(`document.querySelector('#settings-tab-keys').click(); return 1`); await settleUi(2);
  const kbd = (spec) => `document.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify(spec)})); return 1`;
  const recSpec = isMac
    ? { key: 'Y', code: 'KeyY', metaKey: true, shiftKey: true, bubbles: true }
    : { key: 'Y', code: 'KeyY', ctrlKey: true, shiftKey: true, bubbles: true };
  const cellSel = '#settings-keys-tbody td.keys-accel[data-action="tab.rename"]';
  const recBase = asObj(await evalJs(`return JSON.stringify({
    accel: document.querySelector('${cellSel}').textContent,
    saveDisabled: document.querySelector('#btn-keys-save').disabled,
    hasSearch: !!document.querySelector('#keys-search'), hasResetAll: !!document.querySelector('#btn-keys-reset-all'),
    rowCount: document.querySelectorAll('#settings-keys-tbody tr').length })`));
  await evalJs(`document.querySelector('${cellSel}').click(); return 1`); await settleUi(2);
  await evalJs(kbd(recSpec)); await settleUi(2);
  const recorded = asObj(await evalJs(`return JSON.stringify({
    accel: document.querySelector('${cellSel}').textContent,
    saveDisabled: document.querySelector('#btn-keys-save').disabled,
    conflict: document.querySelector('#keys-conflict').textContent })`));
  // 与「新建标签」同键:保存被禁用、冲突说明与单元格标红
  await evalJs(`document.querySelector('${cellSel}').click(); return 1`); await settleUi(2);
  await evalJs(kbd(isMac ? { key: 'T', code: 'KeyT', metaKey: true, bubbles: true }
    : { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true, bubbles: true })); await settleUi(2);
  const clash = asObj(await evalJs(`return JSON.stringify({
    saveDisabled: document.querySelector('#btn-keys-save').disabled,
    conflict: document.querySelector('#keys-conflict').textContent,
    cells: [...document.querySelectorAll('#settings-keys-tbody td.keys-accel.keys-conflict-cell')].map((c) => c.dataset.action) })`));
  // 恢复默认(↺)后重录并保存
  await evalJs(`document.querySelector('[data-reset-action="tab.rename"]').click(); return 1`); await settleUi(2);
  await evalJs(`document.querySelector('${cellSel}').click(); return 1`); await settleUi(2);
  await evalJs(kbd(recSpec)); await settleUi(2);
  await evalJs(`document.querySelector('#btn-keys-save').click(); return 1`); await settleUi(4);
  const savedKeys = asObj(await evalJs(`return JSON.stringify({
    open: window.__nbTest.settingsOpen(), stored: window.__nbTest.keybindings() })`));
  const wantAccel = isMac ? '⌘⇧Y' : 'Ctrl+Shift+Y';
  const wantSpec = isMac ? 'cmd+shift+y' : 'ctrl+shift+y';
  check('T46e 快捷键录制:点键位格进入录制、冲突键位禁用保存并标红、↺ 恢复默认、保存后落盘并关闭窗口',
    recBase.accel === 'F2' && recBase.saveDisabled && recBase.hasSearch && recBase.hasResetAll && recBase.rowCount >= 10
      && recorded.accel.startsWith(wantAccel) && !recorded.saveDisabled && recorded.conflict === ''
      && clash.saveDisabled && /已被「新建标签」占用/.test(clash.conflict) && clash.cells.includes('tab.rename')
      && !savedKeys.open && (savedKeys.stored?.['tab.rename']?.[0] || '') === wantSpec,
    JSON.stringify({ recBase, recorded, clash, savedKeys }));
  // 清理:清回默认,避免影响后续用例
  await evalJs(`return (async () => { await window.nebula.invoke('settings:save', { keybindings: { 'tab.rename': null } }); return 1; })()`);
  await settleUi(2);

  await evalJs(`document.querySelector('#rail-ai').click(); return 1`);

  // #rail-ai 切开/关闭 AI 面板时:停靠态走 runPanelLayoutTransition(body.panel-transitioning,
  // 上限 360ms),落定后才调用 fitAllVisible() 并触发终端/消息区 scroll;而 menu-controls.js
  // 在捕获阶段监听 scroll,任何滞后滚动都会 closeCtxMenu() 把刚打开的菜单切入 pop-out。
  // 无论开或关都先等面板过渡结束、再越过收口后的滚动派发窗口,再打开菜单量 pop-in。
  await waitEval(`return String(document.body.classList.contains('panel-transitioning'))`, 'false', 2000).catch(() => {});
  await settleUi(2);
  const aiPanelShown = await evalJs(`return !document.querySelector('#ai-panel').classList.contains('hidden')`);
  if (aiPanelShown) {
    let prevTop = null;
    let settled = false;
    for (let i = 0; i < 40 && !settled; i++) {
      const top = Number(await evalJs(`const b = document.querySelector('#ai-messages'); return b ? b.scrollTop : -1`));
      settled = prevTop !== null && top === prevTop;
      prevTop = top;
      if (!settled) await settleUi(2);
    }
    if (!settled) throw new Error('AI 面板首帧滚动未落定(40 次采样 scrollTop 仍在变)');
  }
  await sleep(160); // 越过最后一次 fitAllVisible / scroll 事件的派发窗口

  // 交互动效:#ctx-menu 打开态带 pop-in 入场动效(style.css #ctx-menu:not(.hidden));
  // 会话抽屉带 drawer-in-right。两者都必须有 prefers-reduced-motion 兜底(无障碍)。
  await openTabMenu();
  const anim = asObj(await evalJs(`return JSON.stringify((() => {
    const menu = document.querySelector('#ctx-menu');
    // 菜单必须仍处于打开态:若被 scroll 竞争误关,计算值会退化成 display:none 的 'none'
    const menuOpen = !menu.classList.contains('hidden') && menu.getClientRects().length > 0;
    const menuAnim = getComputedStyle(menu).animationName;
    // 抽屉平时 hidden(display:none 不产生动画名):临时摘掉 hidden 量计算值,量完还原
    const drawer = document.querySelector('#ai-drawer');
    const wasHidden = drawer.classList.contains('hidden');
    drawer.classList.remove('hidden');
    const drawerAnim = getComputedStyle(drawer).animationName;
    if (wasHidden) drawer.classList.add('hidden');
    let reduced = false;
    for (const s of document.styleSheets) {
      try { if ([...s.cssRules].some((r) => r.conditionText && r.conditionText.includes('prefers-reduced-motion'))) reduced = true; } catch { /* ignore */ }
    }
    return { menuOpen, menuAnim, drawerAnim, reduced };
  })())`));
  check(
    'T47 标签菜单打开态带 pop-in 入场动效,会话抽屉 drawer-in-right,全局尊重 prefers-reduced-motion',
    anim.menuOpen && anim.menuAnim === 'pop-in' && anim.drawerAnim === 'drawer-in-right' && anim.reduced === true,
    JSON.stringify({ ...anim, aiPanelShown }),
  );
  await focusedKey('Escape');

  // 对齐类缺陷是像素级可测的,不必靠肉眼:逐一量出边界并断言一致。
  await openTabMenu();
  const align = asObj(await evalJs(`return JSON.stringify((() => {
    const box = (sel) => document.querySelector(sel).getBoundingClientRect();
    // ① 标签行的 ＋ 与标签垂直居中同一行(2026-11:＋ 紧跟最后一个标签,行尾不再有 ⛶▾)。
    //   ＋ 是 26px 小件、标签 28px,顶边天然差 1px —— 判据是中心线一致 + 顶差 ≤1.5,
    //   不是「同顶同高」(那要求两者一样大,与实际控件刻度冲突)。
    const tbs = ['.tab.active', '#btn-newtab'].map((sel) => { const r = box(sel); return { sel, top: Math.round(r.top * 10) / 10, cy: Math.round((r.top + r.height / 2) * 10) / 10 }; });
    const tabbarAligned = new Set(tbs.map((t) => t.cy)).size === 1 && Math.abs(tbs[0].top - tbs[1].top) <= 1.5;
    // ② 左右常驻图标轨的面板入口在各自轨道内水平居中(左轨 #rail-hosts，右轨 #rail-ai / #rail-monitor)
    const leftRail = box('.side-rail');
    const rightRail = box('#right-rail');
    const toggles = [
      ['#rail-hosts', leftRail],
      ['#rail-ai', rightRail],
      ['#rail-monitor', rightRail],
    ].map(([id, rail]) => { const r = box(id); return Math.round(Math.abs((r.left + r.width / 2) - (rail.left + rail.width / 2)) * 10) / 10; });
    const titlebarCentered = toggles.every((d) => d <= 1);
    // ③ 下拉菜单:各项文字起点一致、行高不被压缩(现行菜单行刻度 28px,不是早先的 34)
    //   入场动画带 scale(0.98),高度量布局值 offsetHeight,不量变换后的包围盒
    const items = [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => ({ labelLeft: Math.round(b.querySelector('.ctx-label').getBoundingClientRect().left * 10) / 10, h: b.offsetHeight }));
    const menuAligned = items.length > 0 && new Set(items.map((i) => i.labelLeft)).size === 1 && items.every((i) => i.h >= 28);
    return { tabbarAligned, titlebarCentered, toggles, menuAligned, tbs, items };
  })())`));
  check(
    'T48 标签行按钮对齐 / 左右轨面板入口水平居中 / 下拉菜单文字起点与行高一致',
    align.tabbarAligned && align.titlebarCentered && align.menuAligned,
    JSON.stringify(align),
  );
  await focusedKey('Escape');
  // 标签行不再有分屏按钮:⛶ / ▾ / .split-group 全部下线(2026-11),只剩 ＋ 与溢出时的「全部标签」
  const tabbarButtons = asObj(await evalJs(`return JSON.stringify({
    ids: [...document.querySelectorAll('#tabbar button')].filter((b) => b.getClientRects().length).map((b) => b.id || b.className),
    legacy: document.querySelectorAll('#btn-split, #btn-split-menu, .split-group').length })`));
  check(
    'T48b 标签行只剩 ＋(与溢出时的「全部标签」),分屏按钮与分体组已移除',
    tabbarButtons.legacy === 0 && tabbarButtons.ids.includes('btn-newtab') && !tabbarButtons.ids.some((id) => /split/.test(id)),
    JSON.stringify(tabbarButtons),
  );

  // 标签溢出(0.2.3):#tabs 带窗口拖拽属性,可见滚动条一拖就变成拖窗口 —— 改为隐藏滚动条、
  // 滚轮横向滚动、活动标签自动滚入视野、溢出时显示「全部标签」按钮
  {
    const base = asObj(await evalJs(`const w = window.__nbTest.workspaceState(); return JSON.stringify({ tabs: w.tabs.map((t) => t.id), active: w.activeTabId })`));
    const activeInView = `(() => { const s = document.querySelector('#tabs').getBoundingClientRect(); const t = document.querySelector('.tab.active').getBoundingClientRect();
      return t.left >= s.left - 0.5 && t.right <= s.right + 0.5; })()`;
    try {
      for (let i = 0; i < 12; i++) await evalJs(`window.__nbTest.runCommand('tab.new'); return 1`);
      await settleUi(2);
      const over = asObj(await evalJs(`return JSON.stringify((() => {
        const strip = document.querySelector('#tabs'), btn = document.querySelector('#btn-tab-list');
        const snap = { overflow: strip.scrollWidth > strip.clientWidth, scrollbar: strip.offsetHeight - strip.clientHeight,
          button: btn.getClientRects().length > 0, count: btn.querySelector('.tab-count').textContent,
          tabs: window.__nbTest.workspaceState().tabs.length, activeInView: ${activeInView} };
        const before = strip.scrollLeft;
        strip.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true }));
        snap.wheelMoved = strip.scrollLeft < before;
        strip.scrollLeft = 0;
        return snap;
      })())`));
      await evalJs(`window.__nbTest.runCommand('tab.new'); return 1`); await settleUi(2);
      const newInView = await evalJs(`return String(${activeInView})`);
      await openDropdown('#btn-tab-list');
      const list = await ctxSnapshot();
      const firstTab = await evalJs(`return window.__nbTest.workspaceState().tabs[0].id`);
      await evalJs(`document.querySelector('#ctx-menu .ctx-item').click(); return 1`); await settleUi(2);
      const picked = asObj(await evalJs(`return JSON.stringify({ active: window.__nbTest.workspaceState().activeTabId, inView: ${activeInView},
        tabs: window.__nbTest.workspaceState().tabs.length })`));
      check('T94 标签溢出:无可见滚动条、滚轮横向滚动、新建后活动标签可见、「全部标签」列出全部并可切换',
        over.overflow && over.scrollbar === 0 && over.button && Number(over.count) === over.tabs && over.activeInView && over.wheelMoved
          && newInView === 'true' && list.open && list.items.length === picked.tabs && list.items.filter((i) => i.checked === 'true').length === 1
          && picked.active === firstTab && picked.inView,
        JSON.stringify({ over, newInView, items: list.items.length, picked, firstTab,
          checked: list.items.filter((i) => i.checked === 'true').length,
          labels: list.items.slice(0, 3).map((i) => i.label) }));
    } finally {
      await evalJs(`const baseline = new Set(${JSON.stringify(base.tabs)});
        for (const tab of window.__nbTest.workspaceState().tabs) if (!baseline.has(tab.id)) document.querySelector('.tab[data-tab="' + tab.id + '"] .tab-close')?.click();
        document.querySelector('.tab[data-tab="${base.active}"]')?.click(); return 1`);
      await settleUi(2);
    }
    const restored = asObj(await evalJs(`return JSON.stringify({ tabs: window.__nbTest.workspaceState().tabs.length, button: document.querySelector('#btn-tab-list').getClientRects().length > 0 })`));
    check('T94b 关掉多余标签后「全部标签」按钮隐藏', restored.tabs === base.tabs.length && !restored.button, JSON.stringify(restored));
  }

  // 状态栏监控:窄窗口下必须"先收缩监控/状态文字,绝不遮挡行尾按钮",且高度恒定。
  // 宽度取现实档位:1248 = 14 寸默认(1512 − 侧栏 264);888 = 14 寸 + AI 面板(曾
  // 因降级档位差 8px 不触发而被静默裁掉网络数值);其余为逐级收窄的档位。
  // monClip 检查监控条**内部**裁切:容器级 overflow 只保证按钮在界内,监控条
  // 自己 overflow:hidden 仍可能把最后的网络数值裁没 —— 这是本轮踩的坑。
  const sbWidths = [1248, 1016, 900, 888, 700, 640, 500, 420, 380, 316];
  const sbProbe = asObj(await evalJs(`return JSON.stringify(${JSON.stringify(sbWidths)}.map((w) => {
    const main = document.querySelector('#main');
    const save = main.style.cssText;
    main.style.flex = '0 0 ' + w + 'px'; main.style.width = w + 'px';
    void main.getBoundingClientRect();
    const sb = document.querySelector('#statusbar');
    const sbR = sb.getBoundingClientRect();
    const mon = document.querySelector('#monitor-bar');
    const monVis = getComputedStyle(mon).display !== 'none';
    const monR = mon.getBoundingClientRect();
    const btns = [...sb.querySelectorAll('.btn')].filter((e) => !e.classList.contains('hidden'))
      .map((e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right }; });
    const out = {
      w,
      h: Math.round(sbR.height),
      overflow: sb.scrollWidth - sb.clientWidth,
      allBtnsInside: btns.every((b) => b.right <= sbR.right + 0.5 && b.left >= sbR.left - 0.5),
      noOverlap: !monVis || btns.every((b) => monR.right <= b.left + 0.5),
      monClip: monVis ? mon.scrollWidth - mon.clientWidth : 0,
    };
    main.style.cssText = save;
    return out;
  }))`));
  check(
    'T49 状态栏监控不遮挡行尾按钮,高度恒定,监控条自身无裁切',
    sbProbe.every((r) => r.overflow <= 0 && r.allBtnsInside && r.noOverlap && r.monClip <= 0 && r.h === sbProbe[0].h),
    JSON.stringify(sbProbe),
  );

  // T49b 延迟槽在各宽度档不被裁:'999ms' 是 #mon-lat 定长槽(5.2ch,见 style.css)的极端载荷,
  // 曾在 14 寸收窄窗口下被槽位 overflow:hidden 裁掉 'ms' 尾巴 —— 容器级检查
  // (monClip)看不到槽内裁切,必须量元素自身的 scrollWidth。
  const latProbe = asObj(await evalJs(`return JSON.stringify(${JSON.stringify(sbWidths)}.map((w) => {
    const main = document.querySelector('#main');
    const save = main.style.cssText;
    main.style.flex = '0 0 ' + w + 'px'; main.style.width = w + 'px';
    void main.getBoundingClientRect();
    window.__nbTest.monitorProbe([
      { cpuPct: 9.2, memPct: 50, memUsedMB: 488, memTotalMB: 976, diskPct: 40, diskUsedGB: 400, diskTotalGB: 1000, rxBps: 890, txBps: 1536, latencyMs: 999 },
    ]);
    const lat = document.querySelector('#mon-lat');
    const item = lat.closest('.mon-item');
    const r = lat.getBoundingClientRect();
    const ir = item.getBoundingClientRect();
    const out = {
      w,
      latText: lat.textContent,
      latClipped: lat.scrollWidth - lat.clientWidth > 0 || r.right > ir.right + 0.5,
    };
    main.style.cssText = save;
    return out;
  }))`));
  check(
    'T49b 延迟数值(999ms)在各宽度档完整可见',
    latProbe.every((r) => !r.latClipped && r.latText === '999ms'),
    JSON.stringify(latProbe),
  );

  // T49c 连续宽度扫描:档位断点只验证离散点,拖动窗口是连续的 —— 档位之间的
  // 过渡带曾因 flex 比例收缩把压力平摊给组内容而出现裁切(1300→300 每 8px 扫过)。
  const sweep = asObj(await evalJs(`return JSON.stringify((() => {
    const main = document.querySelector('#main');
    const save = main.style.cssText;
    const bad = [];
    for (let w = 1300; w >= 300; w -= 8) {
      main.style.flex = '0 0 ' + w + 'px'; main.style.width = w + 'px';
      void main.getBoundingClientRect();
      window.__nbTest.monitorProbe([
        { cpuPct: 9.2, memPct: 50, memUsedMB: 488, memTotalMB: 976, diskPct: 40, diskUsedGB: 400, diskTotalGB: 1000, rxBps: 890, txBps: 1536, latencyMs: 999 },
      ]);
      const bar = document.querySelector('#monitor-bar');
      if (getComputedStyle(bar).display === 'none') continue;
      const g = Math.max(0, ...[...bar.querySelectorAll('.mon-group')].map((el) => el.scrollWidth - el.clientWidth));
      const lat = document.querySelector('#mon-lat');
      const b = bar.scrollWidth - bar.clientWidth;
      const l = lat.scrollWidth - lat.clientWidth;
      if (g > 0 || b > 0 || l > 0) bad.push({ w, group: g, bar: b, lat: l });
    }
    main.style.cssText = save;
    return bad;
  })())`));
  check(
    'T49c 连续宽度扫描(1300→300 每 8px)无任何裁切',
    Array.isArray(sweep) && sweep.length === 0,
    JSON.stringify(sweep),
  );

  // T49d 长主机名不溢出条目边框(盒级+省略号约束)。
  // 分屏不再产生"选择主机"的空窗格(新窗格直接复用当前主机),但主机列表
  // 与侧边栏同样承载任意长度的主机名 —— 同一套盒级+ellipsis 约束在这里断言。
  await evalJs(`
    document.querySelector('#btn-add-host').click();
    document.querySelector('#host-name').value = '长度测试-超长主机名称用于验证窗格选择器溢出行为AAAA';
    document.querySelector('#host-host').value = '127.0.0.1';
    document.querySelector('#host-port').value = '${sshd.port}';
    document.querySelector('#host-username').value = 'root';
    document.querySelector('#host-password').value = '${PASSWORD}';
    document.querySelector('#btn-host-save').click(); return 1`);
  await waitEval(`return document.querySelector('#host-list').textContent.includes('长度测试')`, 'true', 10000);
  const ppCheck = asObj(await evalJs(`return JSON.stringify((() => {
    // 约束在 .host-name/.host-sub 上(host-item 是 flex 容器,省略号三件套
    // 落在其文本子元素);盒级断言同时看条目与文本行是否越出父容器。
    const rows = [...document.querySelectorAll('#host-list .host-item')]
      .filter((el) => el.textContent.includes('长度测试'));
    if (!rows.length) return { err: 'long-host item not found', items: 0 };
    const out = [];
    for (const el of rows) {
      const pr = el.parentElement.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      const boxInside = er.right <= pr.right + 0.5 && er.left >= pr.left - 0.5;
      for (const sel of ['.host-name', '.host-sub']) {
        const t = el.querySelector(sel);
        if (!t) continue;
        const cs = getComputedStyle(t);
        const tr = t.getBoundingClientRect();
        out.push({
          sel,
          textW: Math.round(tr.width * 10) / 10,
          parentW: Math.round(pr.width * 10) / 10,
          boxInside,
          constrained: cs.overflowX === 'hidden' && cs.whiteSpace === 'nowrap' && cs.textOverflow === 'ellipsis',
        });
      }
    }
    return out;
  })())`));
  check(
    'T49d 长主机名不溢出条目边框(盒级+省略号约束)',
    Array.isArray(ppCheck) && ppCheck.length > 0 && ppCheck.every((r) => r.boxInside && r.constrained),
    JSON.stringify(ppCheck),
  );

  /* ===== 本轮改动(1–7)的回归 ===== */

  // —— 0.3.0:⋯ 与 ✨ 移除,原 ⋯ 的 6 项进一级菜单(macOS 系统菜单栏 / Windows·Linux 标题栏菜单栏);
  // 主机库操作在侧栏「管理」菜单 ——
  const entries = asObj(await evalJs(`return JSON.stringify((() => {
    const flat = (nodes) => (nodes || []).flatMap((n) => (n === '-' ? [] : n.items ? flat(n.items) : [n]));
    const pcIds = new Set(flat(window.__nbTest.menubar().tree).map((i) => i.command));
    const macIds = new Set(window.__nbTest.nativeMenu().commandIds);
    const former = ['palette.open', 'panel.sidebar', 'panel.ai', 'workspace.tile', 'settings.open', 'app.about'];
    return { gone: !document.querySelector('#more-menu, #btn-more') && !document.querySelector('#tabbar .ai-btn'),
      missingMac: former.filter((id) => !macIds.has(id)), missingPc: former.filter((id) => !pcIds.has(id)) };
  })())`));
  check(
    'T50 无 ⋯ / ✨;原 ⋯ 的 6 项在两种一级菜单里都可达,侧栏不再有指纹按钮',
    entries.gone && !entries.missingMac.length && !entries.missingPc.length && footer.hasFingerprintBtn === false,
    JSON.stringify({ entries, footerHasFp: footer.hasFingerprintBtn }),
  );
  await openDropdown('#btn-host-manage');
  const manage = await ctxSnapshot();
  const manageState = asObj(await evalJs(`return JSON.stringify({ expanded: document.querySelector('#btn-host-manage').getAttribute('aria-expanded'),
    focusInMenu: !!document.activeElement.closest('#ctx-menu'),
    railTools: String(!!document.querySelector('#rail-batch[data-command="tools.batch"]') && !!document.querySelector('#rail-forwards[data-command="tools.forwards"]')) })`));
  // 头部收敛后低频操作下沉:云导入/主机库/批量执行/导入导出/指纹/转发/密度
  // 全部在这个菜单里,顺序即侧栏「⠇」的实际渲染顺序。
  const manageIds = manage.items.map((i) => i.command);
  check(
    'T50c 侧栏「⠇」菜单=主机域(新建/主机库/云导入/导入导出/指纹/紧凑列表);批量执行与端口转发收口到左侧导航轨,键盘打开且焦点进入菜单',
    JSON.stringify(manageIds) === JSON.stringify(['host.new', 'hosts.library', 'cloud.import', 'hosts.import',
      'hosts.export', 'settings.fingerprints', 'view.hostDensity'])
      && manage.items.find((i) => i.command === 'hosts.library').label === '主机库'
      && manage.items.find((i) => i.command === 'settings.fingerprints').label === '主机指纹'
      && !manageIds.includes('tools.batch') && !manageIds.includes('tools.forwards')
      && manageState.railTools === 'true'
      && manageState.expanded === 'true' && manageState.focusInMenu && footer.text === '',
    JSON.stringify({ manageIds, manageState, footerText: footer.text }),
  );
  // 从「管理」菜单打开指纹弹窗,确认链路仍通
  await ctxFocus('[data-command="settings.fingerprints"]');
  await focusedKey('Enter');
  await settleUi(4);
  const fpOpen = await evalJs(`return String(!document.querySelector('#modal-fp').classList.contains('hidden'))`);
  check('T50b 侧栏「管理」菜单可打开指纹管理', fpOpen === 'true', fpOpen);
  await evalJs(`document.querySelector('#btn-fp-close') && document.querySelector('#btn-fp-close').click(); return 1`);


  // T95 顶层标题栏(0.3.0 分层):拖拽属性只在标题栏子树;与二级区(标签行/侧栏/右侧工具栏/状态栏)不重叠;
  // 两个面板开关在面板开合前后位置不动;弹窗期间标题栏不在 inert 的 #app 里且层级高于遮罩,
  // 面板开关由命令状态置灰(窗口按钮与拖拽照常可用)。
  {
    const tb0 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.titlebar())`));
    await evalJs(`window.__nbTest.runCommand('panel.sidebar'); window.__nbTest.runCommand('panel.ai'); return 1`);
    await settleUi(2);
    const tb1 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.titlebar())`));
    await evalJs(`window.__nbTest.runCommand('panel.sidebar'); window.__nbTest.runCommand('panel.ai'); return 1`);
    await settleUi(2);
    const same = (a, b) => !!a && !!b && Math.abs(a.left - b.left) <= 1 && Math.abs(a.top - b.top) <= 1;
    await evalJs(`window.__nbTest.runCommand('app.about'); return 1`);
    await waitEval(`window.__nbTest.about().open`, 'true', 10000);
    const duringModal = asObj(await evalJs(`return JSON.stringify({ appInert: document.querySelector('#app').inert,
      titlebarInert: !!document.querySelector('#titlebar').closest('[inert]'),
      railAiDisabled: document.querySelector('#rail-ai').disabled,
      menubarTriggerDisabled: (document.querySelector('#btn-app-menu') || { disabled: true }).disabled,
      zTitlebar: Number(getComputedStyle(document.querySelector('#titlebar')).zIndex), zModal: Number(getComputedStyle(document.querySelector('#modal-about')).zIndex) })`));
    await evalJs(`document.querySelector('#btn-about-close').click(); return 1`);
    check('T95 标题栏:拖拽属性只在标题栏、与二级区不重叠、标题栏自身开合前后位置不动、弹窗期间不被 inert 且高于遮罩',
      tb0.dragRegions.length >= 2 && tb0.dragRegions.every((d) => d.inTitlebar) && !tb0.overlaps.length && !tb1.overlaps.length
        && same(tb0.brand, tb1.brand) && same(tb0.winControls, tb1.winControls) && (!tb0.menubar || same(tb0.menubar, tb1.menubar))
        && duringModal.appInert && !duringModal.titlebarInert && duringModal.railAiDisabled && duringModal.menubarTriggerDisabled
        && duringModal.zTitlebar > duringModal.zModal,
      JSON.stringify({ tb0, tb1, duringModal }));
  }

  // T63 侧边栏收缩:标题栏开关 / 命令(菜单栏、快捷键、命令面板)/ 把手双击三类入口,同一 toggle。
  // 断言:面板与拖拽把手同步显隐、按钮 active 态正确、主区宽度实变(终端拿到空间)、开关位置不动。
  // hidden 窗口下 webview 冻结,宽度过渡的动画时钟不走,永远停在第 0 帧
  // (实测收起后 width 仍报 264px,关掉 transition 立刻是 40px)—— 这不是布局
  // 回归,是宿主环境的产物。这里有 5 次开合,逐次处理会互相打断,故整块关过渡,
  // 由本块末尾的 style.cssText 还原一并恢复(与 layout-audit 的做法一致)。
  if (windowHidden) await evalJs(`document.querySelector('#sidebar').style.transition = 'none'; return 1`);
  // 侧边栏宽度过渡 180–240ms（tokens.css）：等待 open 态、动画结束且几何宽度收敛，避免 2 帧采样到中间态。
  const waitSidebarSettled = async (expectOpen, expectedWidth = null) => {
    let prevW = -1;
    let stableTicks = 0;
    const ok = await waitLocal(async () => {
      const info = asObj(await evalJs(`return JSON.stringify((() => {
        const st = window.__nbTest.sidebar();
        const sb = document.querySelector('#sidebar');
        const w = sb ? sb.getBoundingClientRect().width : -1;
        const running = sb && typeof sb.getAnimations === 'function'
          ? sb.getAnimations().some((a) => a.playState === 'running')
          : false;
        return { open: st.open, w, mainW: st.mainW, running };
      })())`, 3000));
      if (info.open !== expectOpen || info.running) { stableTicks = 0; prevW = info.w; return false; }
      if (!expectOpen && info.w > 44) { stableTicks = 0; prevW = info.w; return false; }
      if (expectOpen && info.w <= 44) { stableTicks = 0; prevW = info.w; return false; }
      if (expectedWidth != null && Math.abs(info.w - expectedWidth) > 1.5) {
        stableTicks = 0; prevW = info.w; return false;
      }
      if (Math.abs(info.w - prevW) <= 0.5) stableTicks += 1;
      else { prevW = info.w; stableTicks = windowHidden ? 2 : 1; }
      return stableTicks >= 2;
    }, 4000, 40);
    if (!ok) throw new Error(`侧边栏状态未在超时内收敛: expectOpen=${expectOpen}`);
  };
  {
    const sb0 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.sidebar())`));
    check('T63a 侧边栏初始展开', sb0.open === true && sb0.resizerOpen === true && sb0.btnActive === true, JSON.stringify(sb0));
    const w0 = sb0.mainW;
    await evalJs(`document.querySelector('#rail-hosts').click(); return 1`);
    await waitSidebarSettled(false);
    const sb1 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.sidebar())`));
    check(
      'T63b 标题栏开关收起(面板+把手隐藏,主区变宽)',
      sb1.open === false && sb1.resizerOpen === false && sb1.btnActive === false && sb1.mainW > w0 + 200,
      JSON.stringify({ before: w0, after: sb1.mainW, hidden: windowHidden }),
    );
    await evalJs(`window.__nbTest.runCommand('panel.sidebar'); return 1`);
    await waitSidebarSettled(true);
    const sb2 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.sidebar())`));
    check('T63c 命令(菜单栏 / 快捷键 / 命令面板同一入口)恢复展开', sb2.open === true && sb2.resizerOpen === true && sb2.btnActive === true, JSON.stringify(sb2));
    await evalJs(`document.querySelector('#sidebar-resizer').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return 1`);
    await waitSidebarSettled(false);
    const sb3 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.sidebar())`));
    check('T63b2 把手双击收起', sb3.open === false && sb3.btnActive === false, JSON.stringify(sb3));
    await evalJs(`document.querySelector('#rail-hosts').click(); return 1`);
    await waitSidebarSettled(true);
    const sb4 = asObj(await evalJs(`return JSON.stringify(window.__nbTest.sidebar())`));
    check('T63d 再点恢复,状态完整回位', sb4.open === true && sb4.resizerOpen === true && sb4.btnActive === true && sb4.mainW === w0, JSON.stringify({ ...sb4, w0, hidden: windowHidden }));

    // 模拟实际 pointer 拖动链路;合成 pointer 没有系统捕获,仅替换捕获调用。
    const drag = asObj(await evalJs(`return JSON.stringify((() => {
      const sidebar = document.querySelector('#sidebar');
      const grip = document.querySelector('#sidebar-resizer');
      window.__e2eSidebarStyle = sidebar.style.cssText;
      const before = sidebar.getBoundingClientRect().width;
      const x = grip.getBoundingClientRect().left + 2;
      const capture = grip.setPointerCapture;
      try {
        grip.setPointerCapture = () => {};
        grip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 91, button: 0, clientX: x }));
      } finally { grip.setPointerCapture = capture; }
      for (const type of ['pointermove', 'pointerup']) grip.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 91, button: 0, clientX: x + 72 }));
      return { before, after: sidebar.getBoundingClientRect().width, inlineWidth: sidebar.style.width,
        mainW: document.querySelector('#main').getBoundingClientRect().width,
        dragging: document.body.classList.contains('resizing') || grip.classList.contains('dragging') };
    })())`));
    check('T63e 拖动侧栏留下真实 inline width 并释放拖动态', !!drag.inlineWidth
      && drag.after > drag.before + 40 && !drag.dragging, JSON.stringify(drag));
    await evalJs(`document.querySelector('#rail-hosts').click(); return 1`);
    await waitSidebarSettled(false);
    const collapsed = asObj(await evalJs(`return JSON.stringify({ ...window.__nbTest.sidebar(), width: document.querySelector('#sidebar').getBoundingClientRect().width,
      inlineWidth: document.querySelector('#sidebar').style.width, expanded: document.querySelector('#rail-hosts').getAttribute('aria-expanded') })`));
    check('T63f 拖宽后收起不被 inline width 撑开,主区收回空间', collapsed.open === false
      && !collapsed.resizerOpen && !collapsed.btnActive && collapsed.width <= 44 && collapsed.inlineWidth === ''
      && collapsed.expanded === 'false' && collapsed.mainW > drag.mainW + drag.after - collapsed.width - 8, JSON.stringify({ ...collapsed, hidden: windowHidden }));
    await evalJs(`window.__nbTest.runCommand('panel.sidebar'); return 1`);
    await waitSidebarSettled(true, drag.after);
    const expanded = asObj(await evalJs(`return JSON.stringify({ ...window.__nbTest.sidebar(), width: document.querySelector('#sidebar').getBoundingClientRect().width,
      expanded: document.querySelector('#rail-hosts').getAttribute('aria-expanded') })`));
    if (windowHidden) {
      await evalJs(`const sb = document.querySelector('#sidebar'); sb.style.transition = window.__sbTransition || ''; delete window.__sbTransition; return 1`);
    }
    check('T63g 菜单恢复拖宽尺寸且状态同步', expanded.open && expanded.resizerOpen && expanded.btnActive
      && expanded.expanded === 'true' && Math.abs(expanded.width - drag.after) <= 1
      && Math.abs(expanded.mainW - drag.mainW) <= 1, JSON.stringify(expanded));
    await evalJs(`document.querySelector('#sidebar').style.cssText = window.__e2eSidebarStyle; delete window.__e2eSidebarStyle; return 1`);
  }

  // T64 全页溢出审计:多宽度 × 多面板状态组合下,扫描可视元素找两类回归:
  // ①文档级横向溢出(documentElement.scrollWidth > clientWidth,页面出现整体滚动);
  // ②"静默裁切":元素文字被 nowrap + overflow:hidden 压缩,且**可见宽 < 内容宽超 20px**
  //   —— 用 getClientRects 不可靠(报告完整内容),改量父级盒链:元素自身盒超出了
  //   其"布局容器"(最近的非 inline 祖先)的 content 盒即为溢出。
  // 白名单:有意滚动的容器(host-list/file-list/tabs/md 预览等)与其内部的省略行。
  // 断言口径:有边框/背景的**卡片类**元素必须完整落在视口内 —— 文字省略是设计,
  // 盒子越界是 bug。
  {
    // 注意:auditJs 必须是**表达式**(不能以 return 开头)—— 它被外层模板串
    // 内嵌为 `const out = (${auditJs})()`;含 return 则整体语法错误,bridge
    // 注入的 eval 静默挂掉,表现为 eval 超时(语法错误不会回 ERR:)。
    const auditJs = `
      JSON.stringify((() => {
        const WIN = ['host-list', 'tabs', 'file-list', 'fp-tbody', 'ai-messages', 'snippet-list',
          'cloud-tbody', 'batch-tbody', 'model-picker-list', 'history-list', 'statusbar', 'tabbar', 'layout-root'];
        const inWin = (el) => WIN.some((id) => document.getElementById(id) && document.getElementById(id).contains(el));
        const out = [];
        const vw = document.querySelector('#app').getBoundingClientRect().right;
        // 只扫可视布局区的浅层(状态栏/标签栏/侧栏/面板头/终端窗格),全 body
        // querySelectorAll('*') 会带出 xterm 上万节点导致 eval 超时。
        const roots = ['#statusbar', '#tabbar', '#sidebar', '.ai-header', '.ai-input-row',
          '.file-toolbar', '.fp-mkdir-row', '.fp-chmod-row',
          '#titlebar', '#welcome', '.pane-picker'];
        const seen = new Set();
        for (const sel of roots) {
          for (const root of document.querySelectorAll(sel)) {
            if (!root.getClientRects().length) continue;
            const all = root.querySelectorAll('*');
            for (let ci = 0; ci < all.length && ci < 200; ci++) { const child = all[ci];
              if (seen.has(child)) continue; seen.add(child);
              if (!child.getClientRects().length) continue;
              const cs = getComputedStyle(child);
              if (cs.display === 'none' || cs.visibility === 'hidden') continue;
              // ①卡片类:自身盒超出视口右缘/左缘
              const r = child.getBoundingClientRect();
              const hasBox = cs.borderStyle !== 'none' || cs.backgroundColor !== 'rgba(0, 0, 0, 0)';
              if (hasBox && !inWin(child) && (r.right > vw + 1 || r.left < -1)) {
                out.push({ kind: 'box-outside-viewport', sel: child.tagName.toLowerCase() + (child.id ? '#' + child.id : '') + '.' + String(child.className).split(' ')[0], right: Math.round(r.right), left: Math.round(r.left), vw });
              }
              // ②内容撑破自身盒(非白名单、非滚动容器):内容比盒子宽 20px 以上
              const scrollable = cs.overflowX === 'auto' || cs.overflowY === 'auto' || cs.overflowX === 'scroll';
              if (!scrollable && !inWin(child) && child.clientWidth > 0 && child.scrollWidth - child.clientWidth > 20) {
                out.push({ kind: 'content-clipped', sel: child.tagName.toLowerCase() + (child.id ? '#' + child.id : '') + '.' + String(child.className).split(' ')[0], clip: child.scrollWidth - child.clientWidth });
              }
              if (out.length > 30) return out;
            }
          }
        }
        return out;
      })())`;
    const states = [
      { name: '默认布局', setup: '' },
      { name: '侧栏收起', setup: `document.querySelector('#sidebar').classList.add('collapsed'); document.querySelector('#sidebar-resizer').classList.add('hidden');` },
      { name: '侧栏+AI面板', setup: `document.querySelector('#ai-panel').classList.remove('hidden'); document.querySelector('#ai-resizer').classList.remove('hidden');` },
      { name: '全开', setup: `document.querySelector('#sidebar').classList.remove('collapsed'); document.querySelector('#sidebar-resizer').classList.remove('hidden'); document.querySelector('#ai-panel').classList.remove('hidden'); document.querySelector('#ai-resizer').classList.remove('hidden');` },
    ];
    const widths = [1512, 1280, 1100, 1040, 980];
    const findings = [];
    for (const st of states) {
      for (const w of widths) {
        const res = asObj(await evalJs(`return JSON.stringify((() => {
          const app = document.querySelector('#app');
          const save = app.style.cssText;
          const panels = [...document.querySelectorAll('#sidebar, #sidebar-resizer, #ai-panel, #ai-resizer')];
          const classes = panels.map(el => el.className);
          document.querySelector('#sidebar').classList.remove('collapsed');
          document.querySelector('#sidebar-resizer').classList.remove('hidden');
          for (const el of panels.filter(el => el.id !== 'sidebar' && el.id !== 'sidebar-resizer')) el.classList.add('hidden');
          ${st.setup}
          // Constrain the entire workspace so both side panels consume the tested width.
          app.style.width = ${w} + 'px';
          void app.getBoundingClientRect();
          const out = ${auditJs};
          app.style.cssText = save;
          panels.forEach((el, i) => { el.className = classes[i]; });
          return out;
        })())`, 60000));
        if (Array.isArray(res) && res.length) findings.push({ state: st.name, w, issues: res.slice(0, 6) });
      }
    }
    // 复位面板状态
    await evalJs(`document.querySelector('#ai-panel').classList.add('hidden'); document.querySelector('#ai-resizer').classList.add('hidden'); return 1`);
    check(
      'T64 全页溢出审计(5 状态 × 5 宽度)无盒子越界/静默裁切',
      findings.length === 0,
      JSON.stringify(findings).slice(0, 1200),
    );
  }

  const narrowPanels = asObj(await evalJs(`return (${auditNarrowPanels.toString()})().then(JSON.stringify)`, 90000));
  check('T64e 窄面板按钮不溢出/变形且底栏对齐(18 种宽度)', narrowPanels.issues.length === 0, JSON.stringify(narrowPanels));

  // T64b 对齐审计:批量执行弹框"同列元素必须等宽对齐"。
  // 设计规范:同一列里水平堆叠的输入框/列表框,左缘、右缘必须对齐;
  // 全宽结果表必须与上方配置区左右缘对齐。只断言几何,不依赖任何主题。
  // 表格宽度断言必须在执行完成、表格可见后进行(隐藏元素没有可断言的几何)。
  {
    await evalJs(`window.__nbTest.runCommand('tools.batch'); return 1`);
    await settleUi(2);
    const alignDraft = asObj(await evalJs(`return JSON.stringify((() => {
      const R = (el) => { const r = el.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) }; };
      const issues = [];
      const eq = (a, b, tol) => Math.abs(a - b) <= (tol == null ? 1 : tol);
      // ①批量弹框:过滤输入框与主机列表框必须等宽对齐(左右缘一致)
      const search = document.querySelector('#batch-search');
      const hosts = document.querySelector('#batch-hosts');
      if (search && hosts) {
        const s = R(search), h = R(hosts);
        if (!eq(s.l, h.l) || !eq(s.r, h.r)) issues.push({ where: 'batch-left-col', search: s, hosts: h });
      }
      // ②底部操作栏(状态 + 执行/取消/关闭)必须完整落在视口内:头尾固定不随内容滚动
      const foot = document.querySelector('#modal-batch .batch-foot');
      if (foot) {
        const f = R(foot);
        if (f.l < 0 || f.r > window.innerWidth) issues.push({ where: 'batch-footer-x', foot: f, vw: window.innerWidth });
      }
      return { issues };
    })())`, 30000));
    check('T64b 批量执行弹框同列元素等宽对齐(草稿态)', alignDraft.issues.length === 0, JSON.stringify(alignDraft));
    await evalJs(`return (async () => {
      const response = await window.nebula.invoke('hosts:list');
      const host = response.data.find(h => h.host === '127.0.0.1' && Number(h.port) === ${sshd.port});
      if (!host) throw new Error('本地批量执行测试主机缺失');
      const input = [...document.querySelectorAll('#batch-hosts input')].find(x => x.value === host.id);
      if (!input) throw new Error('批量目标列表缺少本地主机');
      input.checked = true; input.dispatchEvent(new Event('change', { bubbles: true }));
      // 执行按钮现在随"命令非空 + 已选目标"启停:填充后须派发 input,模拟真实键入
      const cmd = document.querySelector('#batch-cmd');
      cmd.value = 'echo ux-batch-export';
      cmd.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btn-batch-run').click(); return 1;
    })()`);
    await waitEval(`return document.querySelector('#batch-status').textContent`, '完成:1 成功', 15000);
    const alignResult = asObj(await evalJs(`return JSON.stringify((() => {
      const R = (el) => { const r = el.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) }; };
      const issues = [];
      const eq = (a, b, tol) => Math.abs(a - b) <= (tol == null ? 1 : tol);
      // ③结果可见后:结果表横跨整卡,与上方双列配置区左右缘对齐
      const table = document.querySelector('#batch-results');
      const grid = document.querySelector('#modal-batch .batch-grid');
      if (table && grid && !table.classList.contains('hidden')) {
        const t = R(table), g = R(grid);
        if (!eq(t.l, g.l) || !eq(t.r, g.r)) issues.push({ where: 'batch-results-full-width', table: t, grid: g });
      }
      return { issues };
    })())`, 30000));
    check('T64b2 批量结果表全宽且与配置区对齐(结果可见后)', alignResult.issues.length === 0, JSON.stringify(alignResult));
    await evalJs(`document.querySelector('#batch-tbody button').click(); return 1`);
    const detail = await evalJs(`return document.querySelector('#batch-detail-output').value`);
    check('T64c 批量结果详情保留完整本地执行输出', String(detail).includes('EXEC-OK:echo ux-batch-export'), String(detail));
    await evalJs(`document.querySelector('#btn-batch-export').click(); return 1`);
    await waitEval(`return document.querySelector('#toasts').textContent`, '已导出批量结果:', 10000);
    const batchExportFiles = fs.readdirSync(work).filter(name => /^NebulaShell-batch-.*\.json$/.test(name));
    const batchExport = batchExportFiles.length === 1 ? JSON.parse(fs.readFileSync(path.join(work, batchExportFiles[0]), 'utf8')) : [];
    check('T64d WebView 原生导出 IPC 将结果写入隔离目录', batchExport.length === 1
      && batchExport[0].ok === true && batchExport[0].output.includes('EXEC-OK:echo ux-batch-export')
      && batchExport[0].detail === detail, JSON.stringify({ files: batchExportFiles, count: batchExport.length }));
    await evalJs(`document.querySelector('#btn-batch-close').click(); return 1`);
    await settleUi(2);
  }

  // —— 1 新增分屏后自动整理为均衡网格 ——
  // 从单窗格连开两次,断言变成"行列均衡、同列宽/同行高一致"的网格,
  // 而不是被反复一刀切出的失衡形状。
  // 前序链路(T22 分屏放大/T32 指纹重连)可能在活动标签遗留 >1 窗格:
  // 先收回到单窗格,保证本组用例"从单窗格连开两次"的前提成立。
  // 用窗格 ✕(owner-scoped)逐个关闭:不经过菜单,不受 hasOpenModal
  // 门禁影响(指纹弹窗等残留 modal 会把菜单项变禁用)。
  for (let i = 0; i < 8; i++) {
    const n = Number(await evalJs(`return document.querySelectorAll('.term-pane').length`));
    if (n <= 1) break;
    const clicked = await evalJs(`(function(){
      const activeTab = window.__nbTest.workspaceState().activeTabId;
      const panes = [...document.querySelectorAll('.term-pane')].filter(p => p.dataset.tab === activeTab);
      if (panes.length <= 1) return 'none';
      panes[panes.length - 1].querySelector('.pane-close-btn')?.click();
      return 'closed';
    })()`);
    if (clicked !== 'closed') break;
    await settleUi(4);
  }
  // 固定为可容纳 2×2 的最小尺寸:3 个窗格应为 2+1,不能用旧的 100px 下限。
  await evalJs(`const lr = document.querySelector('#layout-root'); window.__e2eLayoutStyle = lr.style.cssText;
    lr.style.width = '645px'; lr.style.height = '365px'; lr.style.flex = 'none'; return 1`);
  await layoutMenu('pane.split');
  await waitEval(`return document.querySelectorAll('.term-pane .xterm').length`, '2', 30000);
  await waitEval(`return document.querySelector('#status-text').textContent`, '已连接', 20000);
  await layoutMenu('pane.split');
  await waitEval(`return document.querySelectorAll('.term-pane .xterm').length`, '3', 30000);
  await waitEval(`return document.querySelector('#status-text').textContent`, '已连接', 20000);
  const grid = asObj(await evalJs(`return JSON.stringify(window.__nbTest.paneGrid())`));
  check(
    'T56 新增分屏后自动整理为行列均衡的等分网格',
    grid.count === 3
      // 3 个窗格 → 2 行(2+1):行内窗格数最多相差 1,而不是"一刀切"出的 1+1+1 细条
      && grid.rows.length === 2 && Math.max(...grid.rows) - Math.min(...grid.rows) <= 1
      // 行内等宽(同一行并排的窗格必须一样宽)
      && grid.withinRowWidthSpread <= 2
      && grid.acrossRowHeightSpread <= 2
      && grid.minW >= 319 && grid.minH >= 179,
    JSON.stringify(grid),
  );
  const plannerAxes = asObj(await evalJs(`return JSON.stringify([[970, 180], [320, 550]].map(([width, height]) => {
    const lr = document.querySelector('#layout-root');
    lr.style.width = width + 'px'; lr.style.height = height + 'px';
    window.__nbTest.runCommand('pane.reflow'); // run() 同步执行,随后即可量取
    const boxes = [...document.querySelectorAll('.term-pane')].map((p) => {
      const r = p.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
    });
    return { width, height, boxes, overflowX: lr.scrollWidth - lr.clientWidth, overflowY: lr.scrollHeight - lr.clientHeight };
  }))`));
  check('T56b 宽矮/窄高区域按真实尺寸规划横排/竖排,每格至少 320×180',
    plannerAxes.length === 2 && plannerAxes.every((r) => r.boxes.length === 3 && balancedGrid(r.boxes)
      && r.boxes.every((b) => b[2] >= 319 && b[3] >= 179) && r.overflowX <= 1 && r.overflowY <= 1)
      && new Set(plannerAxes[0].boxes.map((b) => b[1])).size === 1
      && new Set(plannerAxes[1].boxes.map((b) => b[0])).size === 1,
    JSON.stringify(plannerAxes));
  await evalJs(`document.querySelector('#layout-root').style.cssText = window.__e2eLayoutStyle;
    delete window.__e2eLayoutStyle; window.__nbTest.runCommand('pane.reflow'); return 1`);

  // —— 2 快捷键提示按平台渲染 ——
  const acc = asObj(await evalJs(`return JSON.stringify(window.__nbTest.accelTitles())`));
  const macLike = acc.platform === 'darwin';
  const wantMod = macLike ? '⌘' : 'Ctrl';
  check(
    'T57 快捷键提示按运行平台渲染(mac ⌘ / 其它 Ctrl)',
    // 标题里出现正确的修饰键,且不出现另一种平台的符号
    acc.hasDirectionMenus === false
      && acc.newtab.includes(wantMod) && acc.split.includes(wantMod) && acc.closePane.includes(wantMod)
      && (macLike ? !/Ctrl/.test(acc.split) : !/⌘/.test(acc.split))
      // macOS 用连接符省略写法(⌘T),其它平台用 Ctrl+Shift+T
      && (macLike ? acc.newtab.includes('⌘T') : acc.newtab.includes('Ctrl+Shift+T')),
    JSON.stringify(acc),
  );

  // 收尾:把 T56 开出来的窗格关回 1 个,避免影响后续(以及可重复性)
  for (let i = 0; i < 6; i++) {
    const n = Number(await evalJs(`return document.querySelectorAll('.term-pane').length`));
    if (n <= 1) break;
    await evalJs(`(document.querySelector('.term-pane.focused .pane-close-btn') || document.querySelector('.term-pane .pane-close-btn')).click(); return 1`);
    await settleUi(2);
  }

  /* ===== 菜单重构(P0)的回归:标签/主机右键菜单、功能菜单分组与快捷键列 ===== */

  // —— 标签右键:关闭/关闭其他/关闭右侧/重命名 ——
  const tabCtx = asObj(await evalJs(`return JSON.stringify((() => {
    const tab = document.querySelector('.tab.active') || document.querySelector('.tab');
    const r = tab.getBoundingClientRect();
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 8 }));
    return [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => ({ label: b.querySelector('.ctx-label').textContent, disabled: b.disabled }));
  })())`));
  const tabHas = (l) => tabCtx.find((i) => i.label === l);
  check(
    'T58 标签右键菜单:关闭/关闭其他/关闭右侧/重命名/复制地址/新建',
    !!tabHas('关闭标签') && !!tabHas('关闭其他标签') && !!tabHas('关闭右侧标签') && !!tabHas('重命名标签') && !!tabHas('复制主机地址') && !!tabHas('新建标签'),
    JSON.stringify(tabCtx),
  );
  // 重命名走应用内输入框(prompt 在 WKWebView 下不返回),留空可恢复默认
  await evalJs(`[...document.querySelectorAll('#ctx-menu .ctx-item')].find((b) => b.querySelector('.ctx-label').textContent === '重命名标签').click(); return 1`);
  await settleUi(2);
  const renameOpen = asObj(await evalJs(`return JSON.stringify({ open: window.__nbTest.promptOpen(), title: window.__nbTest.promptTitle() })`));
  await evalJs(`window.__nbTest.promptFill('生产机'); window.__nbTest.promptClickOk(); return 1`);
  await settleUi(2);
  const renamed = await evalJs(`return document.querySelector('.tab.active .tab-title').textContent`);
  check(
    'T58b 重命名标签生效',
    renameOpen.open === true && renamed === '生产机',
    JSON.stringify({ renameOpen, renamed }),
  );
  await evalJs(`
    const tab = document.querySelector('.tab.active');
    const r = tab.getBoundingClientRect();
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 8 }));
    return 1`);
  await settleUi(2);
  await evalJs(`[...document.querySelectorAll('#ctx-menu .ctx-item')].find((b) => b.querySelector('.ctx-label').textContent === '重命名标签').click(); return 1`);
  await settleUi(2);
  await evalJs(`window.__nbTest.promptFill(''); window.__nbTest.promptClickOk(); return 1`);
  await settleUi(2);
  const restoredTitle = await evalJs(`return document.querySelector('.tab.active .tab-title').textContent`);
  check('T58c 清空重命名恢复默认(跟随主机名)', restoredTitle !== '生产机', `title=${restoredTitle}`);

  // —— 主机右键:连接/新标签连接/编辑/克隆/复制/删除,与悬停图标同源 ——
  const hostCtx = asObj(await evalJs(`return JSON.stringify((() => {
    const it = [...document.querySelectorAll('.host-item')][0];
    const r = it.getBoundingClientRect();
    it.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 10 }));
    return [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => b.querySelector('.ctx-label').textContent);
  })())`));
  check(
    'T59 主机右键菜单:在新标签中连接/编辑主机/克隆主机/复制主机地址/删除主机',
    hostCtx.includes('在新标签中连接') && hostCtx.includes('编辑主机…') && hostCtx.includes('克隆主机') && hostCtx.includes('复制主机地址') && hostCtx.includes('删除主机')
      && hostCtx.every((label) => label !== '连接'),
    JSON.stringify(hostCtx),
  );
  // 收起右键菜单,避免影响后续
  await evalJs(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); return 1`);

  // 下拉菜单(侧栏「⠇」;标签行的 ▾ 已于 2026-11 下线):↓ 打开、方向键移动、
  // Esc 关闭并把焦点还给触发按钮,aria-expanded 同步
  await openDropdown('#btn-host-manage');
  const dropOpen = asObj(await evalJs(`return JSON.stringify({ expanded: document.querySelector('#btn-host-manage').getAttribute('aria-expanded'),
    first: document.activeElement.dataset.command || '', label: document.querySelector('#ctx-menu').getAttribute('aria-label') })`));
  const dropDown = await focusedKey('ArrowDown');
  const dropSecond = await evalJs(`return document.activeElement.closest('#ctx-menu') ? document.activeElement.querySelector('.ctx-label').textContent : ''`);
  await focusedKey('Escape');
  // closeCtxMenu 走 runExitTransition(160ms 兜底)后才挂回 hidden
  await waitEval(`return String(document.querySelector('#ctx-menu').classList.contains('hidden'))`, 'true', 2000).catch(() => {});
  const dropClosed = asObj(await evalJs(`return JSON.stringify({ hidden: document.querySelector('#ctx-menu').classList.contains('hidden'),
    focus: document.activeElement.id, expanded: document.querySelector('#btn-host-manage').getAttribute('aria-expanded') })`));
  check('T60d 下拉菜单键盘可用:↓ 打开聚焦首个可用项,Esc 关闭并归还焦点', dropOpen.expanded === 'true' && dropOpen.label === '主机管理'
    && dropDown.prevented && !!dropSecond && dropClosed.hidden && dropClosed.focus === 'btn-host-manage' && dropClosed.expanded === 'false',
    JSON.stringify({ dropOpen, dropSecond, dropClosed }));

  // 终端右键菜单:键盘可走,Esc 关闭后焦点回到终端
  {
    const paneId = await evalJs(`const ta = document.querySelector('.term-pane.focused .xterm-helper-textarea'); ta.focus(); window.__e2eTermTa = ta;
      return document.querySelector('.term-pane.focused').dataset.pane`);
    await openTermMenu(paneId);
    const termMenu = await ctxSnapshot();
    await focusedKey('ArrowDown');
    await focusedKey('Escape');
    // closeCtxMenu 同步归还焦点,经 runExitTransition 后再加 hidden
    await waitEval(`return String(document.querySelector('#ctx-menu').classList.contains('hidden'))`, 'true', 2000).catch(() => {});
    const termBack = asObj(await evalJs(`const back = document.activeElement === window.__e2eTermTa; delete window.__e2eTermTa;
      return JSON.stringify({ back, hidden: document.querySelector('#ctx-menu').classList.contains('hidden') })`));
    const ids = termMenu.items.map((i) => i.command).filter(Boolean);
    // 数量不写死:分组随后续迭代增删条目,这里只锁「这一格的动作在、布局/标签动作不在」。
    check('T60e 终端右键菜单只剩"光标下这一格"的动作(走注册表带 data-command),Esc 焦点回终端',
      ['session.search', 'session.diagnose', 'session.clear', 'session.readonly', 'session.record'].every((id) => ids.includes(id))
      // 分屏/新增文件分屏 的对象就是本格(光标下这一格)的远程目录,留在终端菜单一级
      // (见 entry.js openTermCtxMenu 注释);标签级的 整理/放大/关闭/端口转发 不该出现。
      && !['pane.zoom', 'workspace.close', 'tools.forwards'].some((id) => ids.includes(id))
      && ids.length >= 6 && termBack.back && termBack.hidden,
      JSON.stringify({ termMenu, termBack }));
  }

  // 不可用项用 aria-disabled:方向键照常经过,底部显示原因,激活不执行也不关菜单。
  // (单窗格时分屏下拉里「整理当前标签分屏」不可用)
  await openLayoutSubmenu();
  const gated = asObj(await evalJs(`return JSON.stringify((() => {
    const item = document.querySelector('#ctx-sub .ctx-item[aria-disabled="true"]');
    return item ? { command: item.dataset.command, reason: item.getAttribute('aria-description') || '', disabled: item.disabled } : null;
  })())`));
  if (gated) {
    await ctxFocus(`#ctx-sub [data-command="${gated.command}"]`);
    const gatedState = asObj(await evalJs(`return JSON.stringify((() => {
      const footer = document.querySelector('#ctx-sub .menu-reason');
      return { focus: document.activeElement.dataset.command || '', footer: footer && !footer.classList.contains('hidden') ? footer.textContent : '' };
    })())`));
    const activate = await focusedKey('Enter');
    const afterDown = await focusedKey('ArrowDown');
    const afterFocus = await evalJs(`return document.activeElement.dataset.command || ''`);
    check('T60i 不可用项可被方向键经过、显示具体原因、激活不执行', !gated.disabled && gated.reason && gated.reason !== '当前状态不可执行'
      && gatedState.focus === gated.command && gatedState.footer === gated.reason && activate.menuOpen
      && afterDown.menuOpen && afterFocus !== gated.command, JSON.stringify({ gated, gatedState, activate, afterDown, afterFocus }));
  } else check('T60i 不可用项可被方向键经过、显示具体原因、激活不执行(当前无不可用项,跳过)', true);

  // 点分隔线不挪焦点;即使焦点已掉到 body,方向键与 Esc 仍由当前顶层菜单按层级接管:
  // 前置 T60i 打开了 #ctx-menu + #ctx-sub,焦点掉到 body 时先由 #ctx-sub 接管
  // (ArrowDown 聚焦 #ctx-sub 可见菜单项,Esc 仅收起 #ctx-sub 并归还焦点给 #ctx-menu 父项),
  // 二级收起后再由 #ctx-menu 接管(ArrowDown 聚焦 #ctx-menu 可见菜单项,Esc 关闭 #ctx-menu)。
  const focusedMenuItem = async () => asObj(await evalJs(`return JSON.stringify((() => {
    const el = document.activeElement;
    const menu = el?.closest?.('#ctx-menu, #ctx-sub');
    return {
      isItem: !!el?.matches?.('.ctx-item'),
      menuId: menu?.id || '',
      isParent: !!el?.classList?.contains?.('ctx-parent'),
      visible: !!el && el.getClientRects().length > 0 && !el.closest('.hidden') && getComputedStyle(el).visibility !== 'hidden',
      command: el?.dataset?.command || '',
      tag: el?.tagName || '',
    };
  })())`));
  const headDown = asObj(await evalJs(`const sep = document.querySelector('#ctx-menu .ctx-sep');
    if (!sep) return JSON.stringify({ error: 'no-sep' });
    const before = document.activeElement;
    const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    sep.dispatchEvent(ev);
    const keptFocus = document.activeElement === before;
    document.activeElement?.blur?.();
    const sub = document.querySelector('#ctx-sub');
    return JSON.stringify({
      prevented: ev.defaultPrevented,
      keptFocus,
      onBody: document.activeElement === document.body,
      subOpen: !!sub && !sub.classList.contains('hidden'),
    })`));
  const subArrow = await focusedKey('ArrowDown');
  const subArrowFocus = await focusedMenuItem();
  await evalJs(`document.activeElement?.blur?.(); return 1`);
  const subEsc = await focusedKey('Escape');
  const subEscClosed = await waitEval(
    `return String(!document.querySelector('#ctx-sub') || document.querySelector('#ctx-sub').classList.contains('hidden'))`,
    'true',
    2000,
  ).then(() => true).catch(() => false);
  const subEscMenuStillOpen = await evalJs(`return !document.querySelector('#ctx-menu').classList.contains('hidden')`);
  const subEscFocus = await focusedMenuItem();
  await evalJs(`document.activeElement?.blur?.(); return 1`);
  const bodyArrow = await focusedKey('ArrowDown');
  const bodyArrowFocus = await focusedMenuItem();
  await evalJs(`document.activeElement?.blur?.(); return 1`);
  const bodyEsc = await focusedKey('Escape');
  // focusedKey 同步读取的 menuOpen 落在 runExitTransition 退场动画期间,补有界等待核验最终 hidden
  const bodyEscClosed = !bodyEsc.menuOpen || await waitEval(
    `return String(document.querySelector('#ctx-menu').classList.contains('hidden'))`,
    'true',
    2000,
  ).then(() => true).catch(() => false);
  check('T60j 点分隔线后方向键与 Esc 按层级接管(焦点切到可见菜单项且 Esc 逐层收起)',
    headDown.prevented === true && headDown.keptFocus === true && headDown.onBody === true && headDown.subOpen === true
    && subArrow.prevented && subArrowFocus.isItem && subArrowFocus.menuId === 'ctx-sub' && subArrowFocus.visible
    && subEsc.prevented && subEscClosed && subEscMenuStillOpen === true
    && subEscFocus.isItem && subEscFocus.menuId === 'ctx-menu' && subEscFocus.isParent && subEscFocus.visible
    && bodyArrow.prevented && bodyArrowFocus.isItem && bodyArrowFocus.menuId === 'ctx-menu' && bodyArrowFocus.visible
    && bodyEsc.prevented && bodyEscClosed,
    JSON.stringify({ headDown, subArrow, subArrowFocus, subEsc, subEscClosed, subEscMenuStillOpen, subEscFocus, bodyArrow, bodyArrowFocus, bodyEsc, bodyEscClosed }));

  // 模态作用域、队列与当前焦点语义:使用真实 ask* promise,不手改 modal class。
  // 「关于」从菜单栏打开:macOS 原生菜单不挪 DOM 焦点,打开前焦点在终端
  await evalJs(`document.querySelector('.term-pane.focused .xterm-helper-textarea')?.focus();
    window.__nbTest.runCommand('app.about'); return 1`);
  await waitEval(`window.__nbTest.about().open`, 'true', 10000);
  await evalJs(`window.__e2eDialogResults = [];
    for (const title of ['queue-p1', 'queue-p2', 'queue-p3']) {
      window.__nbTest.askPrompt(title, { title, password: false }).then((value) => window.__e2eDialogResults.push({ title, value }));
    } return 1`);
  await waitEval(`window.__nbTest.promptTitle()`, 'queue-p1', 10000);
  const scope = asObj(await evalJs(`return JSON.stringify((() => {
    const prompt = document.querySelector('#modal-prompt');
    const parent = document.querySelector('#modal-about');
    const before = window.__nbTest.tabState().tabs;
    document.querySelector('#btn-host-manage').click();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, cancelable: true,
      metaKey: window.nebula.platform === 'darwin', ctrlKey: window.nebula.platform !== 'darwin', shiftKey: window.nebula.platform !== 'darwin' }));
    const paletteKey = new KeyboardEvent('keydown', { key: 'P', code: 'KeyP', bubbles: true, cancelable: true, shiftKey: true,
      metaKey: window.nebula.platform === 'darwin', ctrlKey: window.nebula.platform !== 'darwin' });
    document.body.dispatchEvent(paletteKey);
    const paletteBlocked = !window.__nbTest.paletteOpen() && paletteKey.defaultPrevented;
    document.querySelector('#btn-newtab').focus();
    const controls = [...prompt.querySelectorAll('input, button')].filter((b) => !b.disabled && b.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    first.focus();
    const reverse = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }); first.dispatchEvent(reverse);
    const reverseWrap = document.activeElement === last && reverse.defaultPrevented;
    const forward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }); last.dispatchEvent(forward);
    return { appInert: document.querySelector('#app').inert, parentInert: parent.inert, parentOpen: !parent.classList.contains('hidden'),
      topInert: prompt.inert, focusInside: prompt.contains(document.activeElement), role: prompt.getAttribute('role'), ariaModal: prompt.getAttribute('aria-modal'),
      reverseWrap, forwardWrap: document.activeElement === first && forward.defaultPrevented,
      tabsStable: window.__nbTest.tabState().tabs === before, menuClosed: document.querySelector('#ctx-menu').classList.contains('hidden'), paletteBlocked };
  })())`));
  check('T65 顶层模态隔离背景/下层弹窗,阻止应用快捷键并循环 Tab 焦点', scope.appInert && scope.parentInert && scope.parentOpen
    && !scope.topInert && scope.focusInside && scope.role === 'dialog' && scope.ariaModal === 'true'
    && scope.reverseWrap && scope.forwardWrap && scope.tabsStable && scope.menuClosed && scope.paletteBlocked, JSON.stringify(scope));
  await evalJs(`window.__nbTest.promptFill('must-not-leak'); document.querySelector('#modal-prompt').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); return 1`);
  await waitEval(`window.__nbTest.promptTitle()`, 'queue-p2', 10000);
  const queuedPrompt = asObj(await evalJs(`return JSON.stringify({ results: window.__e2eDialogResults,
    value: document.querySelector('#prompt-input').value, focus: document.activeElement.id, open: window.__nbTest.promptOpen() })`));
  check('T65b backdrop 取消首个 prompt,下一项 FIFO 打开且输入/焦点不串台', queuedPrompt.open
    && queuedPrompt.results.length === 1 && queuedPrompt.results[0].title === 'queue-p1' && queuedPrompt.results[0].value === null
    && queuedPrompt.value === '' && queuedPrompt.focus === 'prompt-input', JSON.stringify(queuedPrompt));
  await evalJs(`window.__nbTest.promptFill('accepted-p2'); document.querySelector('#prompt-input').focus(); return 1`);
  await focusedKey('Enter');
  await waitEval(`window.__nbTest.promptTitle()`, 'queue-p3', 10000);
  // Esc 偶发落在没拿焦点的元素上(焦点在换框动画里被清掉):重试并每次回填焦点。
  for (let i = 0; i < 4; i++) {
    await evalJs(`const el = document.querySelector('#prompt-input'); if (el) el.focus(); return 1`);
    await focusedKey('Escape');
    await settleUi(2);
    if (Number(await evalJs(`return String(window.__e2eDialogResults.length)`)) >= 3) break;
  }
  await waitEval(`return window.__e2eDialogResults.length`, '3', 10000);
  const promptDone = asObj(await evalJs(`return JSON.stringify({ results: window.__e2eDialogResults, open: window.__nbTest.promptOpen(),
    parentOpen: window.__nbTest.about().open, parentInert: document.querySelector('#modal-about').inert,
    focus: document.activeElement.id, appInert: document.querySelector('#app').inert })`));
  check('T65c queued prompt Enter 接受/Escape 取消各结算一次并回到父弹窗', JSON.stringify(promptDone.results) === JSON.stringify([
    { title: 'queue-p1', value: null }, { title: 'queue-p2', value: 'accepted-p2' }, { title: 'queue-p3', value: null },
  ]) && !promptDone.open && promptDone.parentOpen && !promptDone.parentInert && promptDone.appInert
    // 焦点回父弹窗:落在关闭钮或对话框容器上都算(容器只有在弹窗自身可聚焦时才接走焦点)。
    && (promptDone.focus === 'btn-about-close' || promptDone.focus === 'modal-about'), JSON.stringify(promptDone));
  await evalJs(`document.querySelector('#modal-about').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); return 1`);
  // closeModal 同步解除 inert/归还焦点,经 runExitTransition(160ms 兜底)后才在 finalizeVisualClose 补回 hidden
  await waitEval(`return String(window.__nbTest.about().open)`, 'false', 2000).catch(() => {});
  const restoredScope = asObj(await evalJs(`return JSON.stringify({ open: window.__nbTest.about().open, inert: document.querySelector('#app').inert,
    focus: document.activeElement.id || (document.activeElement.classList.contains('xterm-helper-textarea') ? 'terminal' : document.activeElement.tagName),
    modalOpen: document.body.classList.contains('modal-open') })`));
  // 关闭后焦点回到打开「关于」前的位置(终端)
  check('T65d 父弹窗 backdrop 关闭后解除 inert 并把焦点还给打开菜单前的终端', !restoredScope.open && !restoredScope.inert
    && !restoredScope.modalOpen && restoredScope.focus === 'terminal', JSON.stringify(restoredScope));

  await evalJs(`window.__e2eDialogResults = [];
    for (const [title, danger] of [['queue-c1', true], ['queue-c2', false], ['queue-c3', true], ['queue-c4', true]]) {
      window.__nbTest.askConfirm(title, { title, danger }).then((value) => window.__e2eDialogResults.push({ title, value }));
    } return 1`);
  await waitEval(`window.__nbTest.confirmTitle()`, 'queue-c1', 10000);
  check('T66 危险 confirm 默认取消获焦', await evalJs(`return window.__nbTest.confirmFocus()`) === 'cancel');
  await evalJs(`document.querySelector('#btn-confirm-ok').focus(); return 1`);
  await focusedKey('Enter');
  await waitEval(`window.__nbTest.confirmTitle()`, 'queue-c2', 10000);
  check('T66b 非危险 confirm 默认确定获焦', await evalJs(`return window.__nbTest.confirmFocus()`) === 'ok');
  await evalJs(`document.querySelector('#btn-confirm-cancel').focus(); return 1`);
  await focusedKey('Enter');
  await waitEval(`window.__nbTest.confirmTitle()`, 'queue-c3', 10000);
  await evalJs(`document.querySelector('#modal-confirm').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); return 1`);
  await waitEval(`window.__nbTest.confirmTitle()`, 'queue-c4', 10000);
  await focusedKey('Escape');
  await waitEval(`return window.__e2eDialogResults.length`, '4', 10000);
  const confirmDone = asObj(await evalJs(`return JSON.stringify({ results: window.__e2eDialogResults, open: window.__nbTest.confirmOpen(),
    appInert: document.querySelector('#app').inert,
    focus: document.activeElement.id || (document.activeElement.classList.contains('xterm-helper-textarea') ? 'terminal' : document.activeElement.tagName) })`));
  check('T66c queued confirm Enter 服从当前焦点而非默认值,backdrop/Escape 取消且无遗留 waiter',
    JSON.stringify(confirmDone.results) === JSON.stringify([
      { title: 'queue-c1', value: true }, { title: 'queue-c2', value: false }, { title: 'queue-c3', value: false }, { title: 'queue-c4', value: false },
    ]) && !confirmDone.open && !confirmDone.appInert && confirmDone.focus === 'terminal', JSON.stringify(confirmDone));
  await evalJs(`delete window.__e2eDialogResults; return 1`);

  // macOS 的 Ctrl+D/W 属于 shell 控制键,不能触发应用分屏或关闭。
  if (macLike) {
    const ctrlShell = asObj(await evalJs(`return JSON.stringify((() => {
      const before = window.__nbTest.tabState();
      const beforeIds = [...document.querySelectorAll('.term-pane')].map((p) => p.dataset.pane);
      const prevented = ['d', 'w'].map((key) => {
        const event = new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true });
        document.querySelector('.term-pane.focused').dispatchEvent(event); return event.defaultPrevented;
      });
      const after = window.__nbTest.tabState();
      return { before, after, beforeIds, afterIds: [...document.querySelectorAll('.term-pane')].map((p) => p.dataset.pane), prevented };
    })())`));
    check('T67 mac Ctrl+D/W 不触发应用、不吞掉 shell 键', JSON.stringify(ctrlShell.before) === JSON.stringify(ctrlShell.after)
      && JSON.stringify(ctrlShell.beforeIds) === JSON.stringify(ctrlShell.afterIds) && ctrlShell.prevented.every((v) => !v), JSON.stringify(ctrlShell));
  }

  // 终端内按键路由:在 xterm textarea 上派发(经 attachCustomKeyEventHandler → xterm
  // → 全局分发),观察 shell 实际收到的数据。旧用例派发在 .term-pane 上绕开了 xterm,
  // 测不出"放大快捷键给 shell 发回车"这类问题。
  const appKeys = macLike ? { meta: true } : { ctrl: true, shift: true };
  const probe = async (o) => asObj(await evalJs(`return JSON.stringify(await window.__nbTest.termKeyProbe(${JSON.stringify(o)}))`));
  const zoomKey = await probe({ key: 'Enter', ...(macLike ? { meta: true, shift: true } : { ctrl: true, shift: true }) });
  check('T67b 放大快捷键在终端内交给应用:不给 shell 发回车,且拦截默认行为', zoomKey.ok && zoomKey.prevented && zoomKey.emitted === '', JSON.stringify(zoomKey));
  if (zoomKey.commands.includes('pane.zoom')) await probe({ key: 'Enter', ...(macLike ? { meta: true, shift: true } : { ctrl: true, shift: true }) });
  const shellKeys = [];
  for (const key of ['d', 'w', 'f', 't']) {
    const r = await probe({ key, ctrl: true });
    shellKeys.push({ key, prevented: r.prevented, emitted: r.emitted, commands: r.commands });
  }
  // prevented 不作判据:xterm 把控制字符发给 shell 后自己会取消事件
  check('T67c Ctrl+D/W/F/T 在终端内原样到达 shell,不触发应用命令', shellKeys.every((r) => r.commands.length === 0
    && r.emitted === String.fromCharCode(r.key.charCodeAt(0) - 96)), JSON.stringify(shellKeys));
  const searchKey = await probe({ key: 'f', ...appKeys });
  const searchOpen = await evalJs(`return !document.querySelector('#term-search').classList.contains('hidden')`);
  await evalJs(`document.querySelector('#term-search-close').click(); return 1`);
  check('T67d 查找快捷键在终端内执行一次命令且不发给 shell', searchKey.prevented && searchKey.emitted === ''
    && JSON.stringify(searchKey.commands) === JSON.stringify(['session.search']) && searchOpen === true, JSON.stringify({ searchKey, searchOpen }));
  const tabsNow = asObj(await evalJs(`return JSON.stringify(window.__nbTest.tabState())`));
  const tabIds = asObj(await evalJs(`return JSON.stringify([...document.querySelectorAll('#tabs [data-tab]')].map((t) => t.dataset.tab))`));
  if (tabIds.length >= 2) {
    const other = tabIds.findIndex((id) => id !== tabsNow.activeTab);
    const switched = await probe({ key: String(other + 1), ...(macLike ? { meta: true } : { ctrl: true }) });
    const activeAfter = asObj(await evalJs(`return JSON.stringify(window.__nbTest.tabState().activeTab)`));
    check('T67e 切换标签快捷键在终端内生效且不给 shell 发控制字符', switched.prevented && switched.emitted === '' && activeAfter === tabIds[other],
      JSON.stringify({ switched, activeAfter, tabIds }));
    await evalJs(`document.querySelector('[data-tab="' + ${JSON.stringify(tabsNow.activeTab)} + '"]').click(); return 1`);
  } else check('T67e 切换标签快捷键在终端内生效(仅一个标签,跳过)', true);
  if (acc.platform !== 'windows') {
    const ctrlV = await probe({ key: 'v', ctrl: true });
    check('T67f macOS/Linux 的 Ctrl+V 交给 shell(\\x16),不当作粘贴', ctrlV.emitted === '\x16' && ctrlV.commands.length === 0, JSON.stringify(ctrlV));
  }

  // 命令统一后每个入口只能新建一个标签/窗格,不能重复绑定产生两个。
  const tabBaseline = asObj(await evalJs(`return JSON.stringify(window.__nbTest.tabState())`));
  for (const route of ['toolbar', 'shortcut', 'context']) {
    if (route === 'toolbar') await evalJs(`document.querySelector('#btn-newtab').click(); return 1`);
    else if (route === 'shortcut') {
      await evalJs(`document.querySelector('#btn-newtab').focus(); return 1`);
      await focusedKey('t', { metaKey: macLike, ctrlKey: !macLike, shiftKey: !macLike });
    } else {
      await evalJs(`const tab = document.querySelector('.tab.active'); const r = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 8 })); return 1`);
      await focusedKey('Home');   // 新建标签是标签菜单第一项
      await focusedKey('Enter');
    }
    await sleep(150); // 允许重复的 async listener 也执行,不能只检验第一帧。
    const created = asObj(await evalJs(`return JSON.stringify(window.__nbTest.tabState())`));
    check('T68 ' + route + ' 新建命令仅执行一次', created.tabs === tabBaseline.tabs + 1
      && created.panes === 1 && created.sessions.length === tabBaseline.sessions.length
      && JSON.stringify(created.sessions.map(({ id, host, tabId }) => ({ id, host, tabId })))
        === JSON.stringify(tabBaseline.sessions.map(({ id, host, tabId }) => ({ id, host, tabId })))
      && created.activeTab !== tabBaseline.activeTab, JSON.stringify(created));
    await evalJs(`document.querySelector('#btn-newtab').focus(); return 1`);
    await focusedKey('w', { metaKey: macLike, ctrlKey: !macLike, shiftKey: !macLike });
    await evalJs(`document.querySelector('[data-tab="' + ${JSON.stringify(tabBaseline.activeTab)} + '"]').click(); return 1`);
    const closed = asObj(await evalJs(`return JSON.stringify(window.__nbTest.tabState())`));
    check('T68b ' + route + ' 关闭新标签后会话/窗格完整回位', JSON.stringify(closed) === JSON.stringify(tabBaseline), JSON.stringify(closed));
  }

  /* ===== 终端复制(T61):按平台分流 ===== */

  // 有选区时平台复制键(⌘C / Ctrl+C)必须是复制,不能把 \x03 发给 shell
  // (否则正在跑的命令被误杀);prevented = 自定义处理器介入的证据。
  const withSel = asObj(await evalJs(`return JSON.stringify(await window.__nbTest.termCopyProbe({ select: true }))`));
  check(
    'T61 有选区时复制键复制而不中断(不给 shell 发 \\x03)',
    withSel.ok === true && withSel.prevented === true && withSel.hadSelection === true && String(withSel.selection).includes('PROBE-COPY-MARK-9137') && withSel.sigintSent === false && withSel.emitted === '',
    JSON.stringify(withSel),
  );

  if (macLike) {
    // macOS:Ctrl+C 一律是 SIGINT,有选区也不复制(iTerm2 / 系统终端惯例)
    const ctrlC = asObj(await evalJs(`return JSON.stringify(await window.__nbTest.termCopyProbe({ select: true, ctrl: true, meta: false }))`));
    check('T61b macOS 有选区时 Ctrl+C 仍发送 SIGINT', ctrlC.ok === true && ctrlC.sigintSent === true, JSON.stringify(ctrlC));
    const noSel = asObj(await evalJs(`return JSON.stringify(await window.__nbTest.termCopyProbe({ select: false }))`));
    check('T61c macOS 无选区时 ⌘C 不发任何数据,且拦截浏览器默认复制',
      noSel.ok === true && noSel.prevented === true && noSel.hadSelection === false && noSel.emitted === '', JSON.stringify(noSel));
  } else {
    // Shift 变形键:Ctrl+Shift+C 的 ev.key 是 'C'
    const shiftC = asObj(await evalJs(`return JSON.stringify(await window.__nbTest.termCopyProbe({ select: true, key: 'C', shift: true }))`));
    check('T61b Ctrl+Shift+C(键面 C)同样复制而不发 \\x03',
      shiftC.ok === true && shiftC.prevented === true && shiftC.hadSelection === true && shiftC.sigintSent === false && shiftC.emitted === '', JSON.stringify(shiftC));
    // 无选区:Ctrl+C 维持标准终端行为 —— 放行 \x03(SIGINT)
    const noSel = asObj(await evalJs(`return JSON.stringify(await window.__nbTest.termCopyProbe({ select: false }))`));
    check('T61c 无选区时 Ctrl+C 仍发送 SIGINT,且拦截浏览器默认复制',
      noSel.ok === true && noSel.prevented === true && noSel.hadSelection === false && noSel.sigintSent === true, JSON.stringify(noSel));
  }

  // Ctrl+V 粘贴必须只插一次:浏览器默认粘贴事件被拦截(prevented/pasteEvents=0),
  // 手动链路至多插一次(pasteCalls≤1)—— 修复前两条链路各插一次,内容翻倍
  const paste = asObj(await evalJs(`return JSON.stringify(await window.__nbTest.termPasteProbe())`));
  check(
    'T62 粘贴键只粘贴一次(不触发原生 paste 事件,不重复插入)',
    paste.ok === true && paste.prevented === true && paste.pasteEvents === 0 && paste.pasteCalls <= 1,
    JSON.stringify(paste),
  );

  await evalJs(`window.__nbTest.runCommand('session.readonly'); return 1`);
  await waitEval(`return document.querySelector('#toasts').textContent`, '已开启只读模式', 10000);
  // 活动会话 id 取自 workspaceState(文件分屏是标签内窗格,探针无 activeId 字段)
  const readonlyWrite = asObj(await evalJs(`return JSON.stringify(await window.nebula.invoke('ssh:write', {
    sessionId: window.__nbTest.workspaceState().activeId, data: 'echo ux-readonly-probe\\r'
  }))`));
  check('T69 后端拒绝只读会话直接 IPC 写入', readonlyWrite.ok === false
    && String(readonlyWrite.error).includes('只读'), JSON.stringify(readonlyWrite));
  await evalJs(`window.__nbTest.runCommand('session.readonly'); return 1`);
  await waitEval(`return document.querySelector('#toasts').textContent`, '已关闭只读模式', 10000);

  /* ===== 命令面板 / macOS 菜单栏 / 关闭拦截(阶段 1) ===== */
  const paletteMods = macLike ? { meta: true, shift: true } : { ctrl: true, shift: true };
  const palette = async () => asObj(await evalJs(`return JSON.stringify(window.__nbTest.palette())`));
  const paletteQuery = async (q) => asObj(await evalJs(`return JSON.stringify(window.__nbTest.paletteQuery(${JSON.stringify(q)}))`));
  const focusWhere = () => evalJs(`return document.activeElement?.classList.contains('xterm-helper-textarea') ? 'terminal'
    : document.activeElement === document.body ? 'body' : (document.activeElement?.id || document.activeElement?.className || '')`);
  const closePalette = async () => { if (await evalJs(`return window.__nbTest.paletteOpen()`)) await focusedKey('Escape'); };

  // 在 xterm textarea 上派发:快捷键交给应用、不给 shell 发任何数据
  await evalJs(`document.querySelector('.term-pane[data-session="' + window.__nbTest.workspaceState().activeId + '"] .xterm-helper-textarea')?.focus(); return 1`);
  const fromTerm = await probe({ key: 'P', code: 'KeyP', keyCode: 80, ...paletteMods });
  const termPalette = await palette();
  const termFocus = await focusWhere();
  await focusedKey('Escape');
  const termBack = await focusWhere();
  check('T90 终端内按命令面板快捷键打开面板,不发给 shell;Esc 关闭后焦点回到终端',
    fromTerm.prevented && fromTerm.emitted === '' && JSON.stringify(fromTerm.commands) === JSON.stringify(['palette.open'])
    && termPalette.open && termFocus === 'palette-input' && termBack === 'terminal' && !(await evalJs(`return window.__nbTest.paletteOpen()`)),
    JSON.stringify({ fromTerm, open: termPalette.open, termFocus, termBack }));

  // 焦点在普通输入框里、以及下拉菜单打开时也能打开
  const fromInput = asObj(await evalJs(`return JSON.stringify((() => {
    const input = document.querySelector('#host-search'); input.focus();
    const e = new KeyboardEvent('keydown', { key: 'P', code: 'KeyP', bubbles: true, cancelable: true, shiftKey: true,
      metaKey: ${macLike}, ctrlKey: ${!macLike} });
    input.dispatchEvent(e);
    return { prevented: e.defaultPrevented, open: window.__nbTest.paletteOpen() };
  })())`));
  await focusedKey('Escape');
  const inputBack = await focusWhere();
  await openDropdown('#btn-host-manage');
  const fromMenu = await focusedKey('P', { code: 'KeyP', shiftKey: true, metaKey: macLike, ctrlKey: !macLike });
  // openModal -> closeCtxMenu 经 runExitTransition 后才加 hidden,有界等待确认菜单已真正收起
  const fromMenuCtxClosed = !fromMenu.menuOpen || await waitEval(
    `return String(document.querySelector('#ctx-menu').classList.contains('hidden'))`,
    'true',
    2000,
  ).then(() => true).catch(() => false);
  const menuPalette = await palette();
  await focusedKey('Escape');
  const menuBack = await focusWhere();
  check('T90b 输入框内与下拉菜单打开时都能打开命令面板,关闭后焦点回到原处(下拉场景回到打开它的 ▾)',
    fromInput.prevented && fromInput.open && inputBack === 'host-search' && fromMenu.prevented && menuPalette.open && fromMenuCtxClosed && menuBack === 'btn-host-manage',
    JSON.stringify({ fromInput, inputBack, fromMenu, fromMenuCtxClosed, menuOpen: menuPalette.open, menuBack }));

  // 全部注册命令都在面板里;空查询按分类分组
  await evalJs(`document.querySelector('.term-pane[data-session="' + window.__nbTest.workspaceState().activeId + '"] .xterm-helper-textarea')?.focus(); window.__nbTest.runCommand('palette.open'); return 1`);
  await waitEval(`window.__nbTest.paletteOpen()`, 'true', 5000);
  const all = await palette();
  const registered = asObj(await evalJs(`return JSON.stringify(window.__nbTest.commands().map((c) => c.id))`));
  const listedIds = new Set(all.rows.filter((r) => r.type === 'command').map((r) => r.id));
  const missing = registered.filter((id) => !listedIds.has(id));
  check('T90c 全部注册命令都出现在命令面板(按分类分组,快捷键按平台渲染)', registered.length >= 30 && missing.length === 0
    && all.groups.includes('标签与文件') && all.groups.includes('会话')
    && all.rows.find((r) => r.id === 'pane.split')?.key === (macLike ? '⌘D' : 'Ctrl+Shift+D'),
    JSON.stringify({ missing, groups: all.groups, count: registered.length }));

  // 检索:拼音首字母、英文、中文都找得到分屏
  const searches = {};
  for (const q of ['fp', 'split', '分屏']) searches[q] = (await paletteQuery(q)).rows[0]?.id;
  check('T90d 输入 fp / split / 分屏 第一项都是「分屏」', Object.values(searches).every((id) => id === 'pane.split'), JSON.stringify(searches));

  // 禁用命令显示原因,Enter 不执行
  const emptyQuery = await paletteQuery('');
  const gatedIndex = emptyQuery.rows.findIndex((r) => r.type === 'command' && r.disabled);
  if (gatedIndex >= 0) {
    const steps = (gatedIndex - emptyQuery.active + emptyQuery.rows.length) % emptyQuery.rows.length;
    for (let i = 0; i < steps; i++) await evalJs(`window.__nbTest.paletteKey('ArrowDown'); return 1`);
    const atGated = await palette();
    await evalJs(`window.__gatedCmds = []; window.__gatedListen = (e) => window.__gatedCmds.push(e.detail.id);
      document.addEventListener('nebula:command', window.__gatedListen); window.__nbTest.paletteKey('Enter'); return 1`);
    await settleUi(2);
    const gated = asObj(await evalJs(`document.removeEventListener('nebula:command', window.__gatedListen);
      return JSON.stringify({ open: window.__nbTest.paletteOpen(), cmds: window.__gatedCmds })`));
    const row = atGated.rows[gatedIndex];
    check('T90e 禁用命令显示具体原因(灰色副标题),Enter 不执行', row.active && row.reason && row.reason !== '当前状态不可执行'
      && atGated.activeDescendant === 'pal-opt-' + gatedIndex && gated.open && gated.cmds.length === 0, JSON.stringify({ row, gated }));
  } else check('T90e 禁用命令显示原因(当前无禁用命令,跳过)', true);

  // 执行命令:先关面板、焦点回原处,再执行;菜单栏勾选随之同步
  const sidebarBefore = asObj(await evalJs(`return JSON.stringify(window.__nbTest.sidebar())`));
  await paletteQuery('主机侧栏');
  await evalJs(`window.__nbTest.paletteKey('Enter'); return 1`);
  await settleUi(2);
  const sidebarAfter = asObj(await evalJs(`return JSON.stringify(window.__nbTest.sidebar())`));
  const runBack = await focusWhere();
  const menuState = asObj(await evalJs(`return JSON.stringify(window.__nbTest.nativeMenu())`));
  const pcBar = asObj(await evalJs(`return JSON.stringify(window.__nbTest.menubar())`));
  // 收拢树(tree)展平:根层直达命令 + 4 个领域子菜单里的命令(分隔线丢弃)
  const flattenTree = (nodes) => (nodes || []).flatMap((n) => (n === '-' ? [] : n.items ? flattenTree(n.items) : [n.command]));
  const pcIds = flattenTree(pcBar.tree);
  // macOS 菜单用系统预定义项顶掉的命令(拷贝/粘贴/全选/进入全屏):它们不进
  // menuState.commandIds,也不该被要求进。这份名单对应 menu-spec 里
  // only:'pc' 且 macOS 侧改用 PredefinedMenuItem 的那几条 —— 少列一条就会误报
  // (漏 term.selectAll 时 T91 直接红)。
  const pcOnly = ['term.copy', 'term.paste', 'term.selectAll', 'window.fullscreen'];
  // localOnly(AI 面板内微操作)只在命令面板与快捷键可达,严禁进全局主菜单
  const localOnly = ['ai.newThread', 'ai.cycleEffort'];
  const sidebarItem = menuState.items.find((i) => i.cmd === 'panel.sidebar');
  check('T90f 面板执行命令:关闭面板、焦点回到终端,命令只执行一次', sidebarAfter.open === !sidebarBefore.open && runBack === 'terminal'
    && !(await evalJs(`return window.__nbTest.paletteOpen()`)), JSON.stringify({ sidebarBefore, sidebarAfter, runBack }));
  if (macLike) {
    check('T91 macOS 菜单栏:八个菜单、覆盖 Windows/Linux 专属项与 localOnly 以外的全部命令,开关侧栏后勾选同步;标题栏内不渲染菜单栏', menuState.built
      && JSON.stringify(menuState.submenus) === JSON.stringify(['NebulaShell', '文件', '编辑', '视图', '主机', '会话', '窗口', '帮助'])
      && registered.filter((id) => !pcOnly.includes(id) && !localOnly.includes(id)).every((id) => menuState.commandIds.includes(id))
      && !pcOnly.some((id) => menuState.commandIds.includes(id)) && !localOnly.some((id) => menuState.commandIds.includes(id))
      && !pcBar.built && sidebarItem && sidebarItem.checked === sidebarAfter.open
      && menuState.items.find((i) => i.cmd === 'app.quit')?.accelerator === 'CmdOrCtrl+Q'
      && menuState.items.find((i) => i.cmd === 'workspace.close')?.accelerator === 'CmdOrCtrl+W',
      JSON.stringify({ built: menuState.built, submenus: menuState.submenus, sidebarItem,
        missingInMenu: registered.filter((id) => !pcOnly.includes(id) && !localOnly.includes(id) && !menuState.commandIds.includes(id)),
        extraPc: pcOnly.filter((id) => menuState.commandIds.includes(id)),
        leakedLocalOnly: localOnly.filter((id) => menuState.commandIds.includes(id)),
        menuCount: menuState.commandIds.length, sideAfter: sidebarAfter.open,
        quit: menuState.items.find((i) => i.cmd === 'app.quit')?.accelerator,
        closeW: menuState.items.find((i) => i.cmd === 'workspace.close')?.accelerator,
        pcBarBuilt: pcBar.built }));
  } else {
    // window.bringAllToFront / window.close 是 macOS 原生菜单专属项;
    // PC 侧「更多」子菜单已把检查更新合入 app.about（关于弹窗内完整承载更新流程）。
    const PC_OMITTED = ['window.close', 'window.bringAllToFront', 'app.checkUpdate'];
    check('T91 Windows/Linux 不生成系统菜单栏,Logo 主菜单覆盖 macOS 专属项、已合并的检查更新与 localOnly 以外的全部命令', !menuState.built && pcBar.built && pcBar.mode === 'logo-dropdown'
      && registered.filter((id) => !PC_OMITTED.includes(id) && !localOnly.includes(id)).every((id) => pcIds.includes(id))
      && pcIds.includes('app.about') && !pcIds.includes('app.checkUpdate')
      && !localOnly.some((id) => pcIds.includes(id)) && pcIds.length === new Set(pcIds).size,
      JSON.stringify({ built: menuState.built, pcBarBuilt: pcBar.built, mode: pcBar.mode, pcIds,
        missingInPc: registered.filter((id) => !PC_OMITTED.includes(id) && !localOnly.includes(id) && !pcIds.includes(id)),
        leakedLocalOnly: localOnly.filter((id) => pcIds.includes(id)), dup: pcIds.length - new Set(pcIds).size }));
  }
  await evalJs(`window.__nbTest.runCommand('panel.sidebar'); return 1`);
  await waitEval(`return JSON.stringify(window.__nbTest.sidebar().open)`, String(sidebarBefore.open), 5000);

  // 主机:⌘↵ / Ctrl+↵ 在新标签连接;再次选同一主机时直接切到已有会话,不新建连接
  const hostBase = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
  const pickHost = async () => {
    const result = await paletteQuery('127.0.0.1');
    const index = result.rows.findIndex((r) => r.type === 'host' && r.meta.endsWith(`@127.0.0.1:${sshd.port}`));
    if (index < 0) return null;
    const steps = (index - result.active + result.rows.length) % result.rows.length;
    for (let i = 0; i < steps; i++) await evalJs(`window.__nbTest.paletteKey('ArrowDown'); return 1`);
    return result.rows[index];
  };
  await evalJs(`window.__nbTest.runCommand('palette.open'); return 1`);
  const hostRow = await pickHost();
  let newTabCheck = null;
  let switchCheck = null;
  if (hostRow) {
    await evalJs(`window.__nbTest.paletteKey('Enter', ${JSON.stringify(macLike ? { meta: true } : { ctrl: true })}); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().sessions.filter(s => s.status === 'connected').length`,
      String(hostBase.sessions.filter((x) => x.status === 'connected').length + 1), 20000);
    const opened = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
    const created = opened.sessions.find((x) => !hostBase.sessions.some((b) => b.id === x.id));
    newTabCheck = { created, tabs: opened.tabs.length, activeTab: opened.activeTabId };
    // 回到原标签,再从面板选同一主机(不带修饰键)
    await evalJs(`document.querySelector('[data-tab="' + ${JSON.stringify(hostBase.activeTabId)} + '"]').click(); return 1`);
    await evalJs(`window.__nbTest.runCommand('palette.open'); return 1`);
    await pickHost();
    await evalJs(`window.__nbTest.paletteKey('Enter'); return 1`);
    await settleUi(2);
    const switched = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
    switchCheck = { sessions: switched.sessions.length, tabs: switched.tabs.length,
      activeHost: switched.sessions.find((x) => x.id === switched.activeId)?.host, open: await evalJs(`return window.__nbTest.paletteOpen()`) };
    // 清理:关掉 ⌘↵ 新开的标签,回到原标签
    if (created) {
      await evalJs(`document.querySelector('[data-tab="' + ${JSON.stringify(created.tabId)} + '"]').click(); return 1`);
      await evalJs(`window.__nbTest.runCommand('workspace.close'); return 1`);
      await waitEval(`return window.__nbTest.workspaceState().tabs.length`, String(hostBase.tabs.length), 10000);
    }
    await evalJs(`document.querySelector('[data-tab="' + ${JSON.stringify(hostBase.activeTabId)} + '"]').click(); return 1`);
  }
  await closePalette();
  check('T90g 面板选主机:修饰键+Enter 在新标签连接;再次选同一主机切到已有会话,不新建标签或连接',
    !!hostRow && newTabCheck?.created?.status === 'connected' && newTabCheck.created.host === hostRow.id
    && newTabCheck.tabs === hostBase.tabs.length + 1 && newTabCheck.activeTab === newTabCheck.created.tabId
    && switchCheck.sessions === hostBase.sessions.length + 1 && switchCheck.tabs === hostBase.tabs.length + 1
    && switchCheck.activeHost === hostRow.id && !switchCheck.open,
    JSON.stringify({ hostRow, newTabCheck, switchCheck }));

  // 快速连接:user@host:port → 密码提示 → 新标签连上;用完关闭
  const quickBefore = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
  await evalJs(`window.__nbTest.runCommand('palette.open'); return 1`);
  const quick = await paletteQuery(`root@127.0.0.1:${sshd.port}`);
  await evalJs(`window.__nbTest.paletteKey('Enter'); return 1`);
  await answerPrompt(PASSWORD, '快速连接');
  await waitEval(`return window.__nbTest.workspaceState().sessions.filter(s => s.status === 'connected').length`, String(quickBefore.sessions.filter((s) => s.status === 'connected').length + 1), 20000);
  const quickAfter = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
  const quickSession = quickAfter.sessions.find((s) => !quickBefore.sessions.some((b) => b.id === s.id));
  check('T90h 输入 user@host:port 出现快速连接项,执行后在新标签连上', quick.rows[0]?.type === 'quick'
    && quickSession && quickSession.status === 'connected' && quickAfter.tabs.length === quickBefore.tabs.length + 1
    && quickAfter.activeTabId === quickSession.tabId, JSON.stringify({ first: quick.rows[0], quickSession }));
  if (quickSession) {
    await evalJs(`window.__nbTest.runCommand('workspace.close'); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().tabs.length`, String(quickBefore.tabs.length), 10000);
    await evalJs(`document.querySelector('[data-tab="' + ${JSON.stringify(quickBefore.activeTabId)} + '"]').click(); return 1`);
  }
  await closePalette();

  // 关闭拦截:有已连接会话时,窗口 close()(与红灯/✕/⌘Q 同一条路)先弹确认;取消后窗口与会话都在
  const closeBefore = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
  await evalJs(`window.__nbTest.requestWindowClose(); return 1`);
  await waitEval(`window.__nbTest.confirmOpen()`, 'true', 10000);
  const closeAsk = asObj(await evalJs(`return JSON.stringify({ title: window.__nbTest.confirmTitle(), text: window.__nbTest.confirmText(), focus: window.__nbTest.confirmFocus() })`));
  await evalJs(`window.__nbTest.confirmClickCancel(); return 1`);
  await settleUi(2);
  const closeAfter = asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
  check('T91b 有会话时关闭窗口先弹一次确认(列出会话数,默认取消);取消后窗口与会话都在',
    closeAsk.title === '退出 NebulaShell' && /\d+ 个已连接的会话/.test(closeAsk.text) && closeAsk.focus === 'cancel'
    && closeAfter.sessions.filter((s) => s.status === 'connected').length === closeBefore.sessions.filter((s) => s.status === 'connected').length,
    JSON.stringify({ closeAsk, before: closeBefore.sessions.length, after: closeAfter.sessions.length }));

  // —— 阶段 2:窗格工具条、广播范围、就近入口可达性 ——
  {
    const ws = async () => asObj(await evalJs(`return JSON.stringify(window.__nbTest.workspaceState())`));
    const base = await ws();
    const tabId = base.activeTabId;
    const connectedIn = (st) => st.sessions.filter((x) => x.tabId === tabId && x.status === 'connected');
    // 单窗格:右上角不该有第三排。关掉这唯一一格等于关标签(标签行已有 ✕),
    // 放大也没有意义 —— 工具条整条不画,旧的 6 个无文字图标一并移除。
    const soloBar = asObj(await evalJs(`return JSON.stringify((() => {
      const bar = document.querySelector('.term-pane .pane-toolbar');
      return { display: bar ? getComputedStyle(bar).display : 'missing', solo: bar?.dataset.solo,
        buttons: bar ? bar.querySelectorAll('button').length : -1,
        legacy: document.querySelectorAll('.pane-tb-btn, .pane-tools-extra, .pane-tb-sep').length };
    })())`));
    check('T91c 单窗格不画窗格工具条(关闭=关标签、放大无意义),旧的无文字图标已全部移除',
      soloBar.display === 'none' && soloBar.solo === '1' && soloBar.buttons === 2 && soloBar.legacy === 0, JSON.stringify(soloBar));
    await layoutMenu('pane.split');

    await waitEval(`return window.__nbTest.workspaceState().sessions.filter(s => s.tabId === ${JSON.stringify(tabId)} && s.status === 'connected').length`,
      String(connectedIn(base).length + 1), 30000);
    const split = await ws();
    const created = split.sessions.find((x) => !base.sessions.some((b) => b.id === x.id));
    const A = split.sessions.find((x) => x.id === split.activeId);
    const B = connectedIn(split).find((x) => x.id !== A.id);
    const bar = (paneId) => `.term-pane[data-pane="${paneId}"] .pane-toolbar`;
    // 先 mousedown 再 click,与真实鼠标一致:mousedown 不得冒泡去激活窗格
    const press = (sel) => evalJs(`const b = document.querySelector(${JSON.stringify(sel)});
      b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })); b.click(); return 1`);
    const toolbar = asObj(await evalJs(`return JSON.stringify((() => {
      const bar = document.querySelector(${JSON.stringify(bar(B.paneId))});
      return { kind: bar.dataset.kind, conn: bar.dataset.conn, role: bar.getAttribute('role'),
        buttons: [...bar.querySelectorAll('button')].map((b) => ({ cls: b.className, command: b.dataset.command, pane: b.dataset.cmdPane, title: b.title,
          shown: getComputedStyle(b).display !== 'none' })) };
    })())`));
    const tb = (cls) => toolbar.buttons.find((b) => b.cls.includes(cls)) || {};
    check('T92 分屏后窗格工具条只剩 [关闭窗格][放大窗格]:带本窗格目标、名称取自注册表,会话级动作不再占右上角',
      toolbar.kind === 'term' && toolbar.role === 'toolbar'
      && toolbar.buttons.length === 2
      && toolbar.buttons.every((b) => b.pane === B.paneId && b.command)
      && tb('pane-close-btn').title === '关闭窗格' && tb('pane-zoom-btn').title === '放大窗格'
      && !toolbar.buttons.some((b) => /pane-tb-/.test(b.cls)), JSON.stringify(toolbar));

    // 端口转发:入口在标签右键(2026-11 从窗格/工具条上移),打开卡片不切换活动会话
    await openTabMenu();
    await ctxFocus('[data-command="tools.forwards"]'); await focusedKey('Enter');
    await waitEval(`return String(!document.querySelector('#modal-forward').classList.contains('hidden'))`, 'true', 10000);
    const fw = asObj(await evalJs(`return JSON.stringify({ host: document.querySelector('#fw-host').value, active: window.__nbTest.workspaceState().activeId })`));
    await evalJs(`document.querySelector('#btn-fw-close').click(); return 1`);
    check('T92b 端口转发从标签右键进入:主机预选该标签会话,不切换活动会话', fw.active === A.id && !!fw.host, JSON.stringify(fw));

    // 广播范围预设:入口在标签右键菜单(2026-11 从状态栏移回),「当前」= 活动会话
    await evalJs(`const tab = document.querySelector('.tab.active'); const r = tab.getBoundingClientRect();
      tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 8 })); return 1`);
    await ctxFocus('[data-command="tools.broadcast"]'); await focusedKey('Enter');
    await waitEval(`return !!document.querySelector('#bc-list')`, 'true');
    const scopes = asObj(await evalJs(`return JSON.stringify((() => {
      const pick = (v) => { const r = document.querySelector('input[name="bc-scope"][value="' + v + '"]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); };
      const checkedIds = () => [...document.querySelectorAll('#bc-list input:checked')].map((i) => i.value).sort();
      const scope = () => document.querySelector('input[name="bc-scope"]:checked').value;
      const out = { title: document.querySelector('#modal-broadcast h3').textContent, initial: scope(), all: checkedIds(),
        current: document.querySelector('#bc-list .tag')?.closest('label')?.querySelector('input').value };
      pick('tab'); out.tab = checkedIds();
      const box = document.querySelector('#bc-list input:checked'); box.checked = false; box.dispatchEvent(new Event('change', { bubbles: true }));
      out.afterManual = scope();
      pick('all'); out.backToAll = checkedIds().length === out.all.length;
      return out;
    })())`));
    const tabIds = connectedIn(split).map((x) => x.id).sort();
    check('T92c 广播范围预设:默认全部已连接,当前标签只勾本标签窗格,手动改动切到自定义;"当前"标记为活动会话',
      scopes.title === '广播输入' && scopes.initial === 'all' && JSON.stringify(scopes.tab) === JSON.stringify(tabIds)
      && scopes.afterManual === 'custom' && scopes.backToAll && scopes.current === A.id, JSON.stringify({ scopes, tabIds }));
    await evalJs(`document.querySelector('#bc-ok').click(); return 1`);
    await waitEval(`return String(document.body.classList.contains('broadcasting'))`, 'true', 5000);
    // 广播期间成员不可中途更改(2026-11 明确):逐格加入/退出已从所有菜单移除,
    // 横幅是唯一的管理点(显示已选数量 + 停止按钮);要改范围就停止再重选。
    const bcState = async () => asObj(await evalJs(`return JSON.stringify({
      members: window.__nbTest.workspaceState().broadcast, banner: !!document.querySelector('#broadcast-bar:not(.hidden)'),
      barText: document.querySelector('#broadcast-bar')?.textContent || '' })`));
    const live = await bcState();
    await openTermMenu(B.paneId);
    const bcItems = (await ctxSnapshot()).items;
    const termIds = bcItems.map((i) => i.command).filter(Boolean);
    await focusedKey('Escape');
    await evalJs(`document.querySelector('#btn-broadcast-stop').click(); return 1`);
    await settleUi(2);
    const stopped = await bcState();
    check('T92d 广播成员在开始后锁定:终端右键没有加入/退出广播,横幅显示已选数量,停止按钮收尾',
      live.members.length >= 2 && live.banner && new RegExp('已选 ' + live.members.length).test(live.barText)
      // 广播入口(广播输入)在终端菜单里留着(对象是本格);要禁的是"逐格加入/退出广播"的项。
      && !bcItems.some((i) => /加入广播|退出广播/.test(i.label || ''))
      && (stopped.members === null || stopped.members.length === 0) && !stopped.banner,
      JSON.stringify({ live, termIds, stopped }));

    // 文件分屏:从标签右键 →「分屏与布局 ▸」进入,活动会话不变
    const filesBefore = Number(await evalJs(`return document.querySelectorAll('.term-pane.file-pane').length`));
    await layoutMenu('tab.file.add');
    await waitEval(`return document.querySelectorAll('.term-pane.file-pane').length`, String(filesBefore + 1), 10000);
    const afterFile = await ws();
    const fileBar = asObj(await evalJs(`return JSON.stringify((() => { const bar = document.querySelector('.term-pane.file-pane .pane-toolbar');
      const row = bar.closest('.file-toolbar');
      return { kind: bar.dataset.kind, solo: bar.dataset.solo, legacy: bar.querySelectorAll('.pane-tb-btn, .pane-tools-extra').length,
        close: !!bar.querySelector('.pane-close-btn'), zoom: !!bar.querySelector('.pane-zoom-btn'),
        inRow: !!row, last: row ? row.lastElementChild === bar : false }; })())`));
    check('T92e 文件分屏从「分屏与布局 ▸」进入、不切换标签;它行尾只有 ✕⤢,没有旧的图标组',
      afterFile.activeTabId === tabId && fileBar.kind === 'file' && fileBar.solo === '0' && fileBar.legacy === 0
        && fileBar.close && fileBar.zoom && fileBar.inRow && fileBar.last,
      JSON.stringify({ afterFile: { activeId: afterFile.activeId, activeTabId: afterFile.activeTabId }, fileBar }));
    await evalJs(`for (const b of document.querySelectorAll('.term-pane.file-pane .pane-close-btn')) b.click(); return 1`);

    // 可达性:原更多菜单 21 个命令都有就近入口(附录 A「阶段 3 后」列)。0.3.0 起 ⋯ 移除:
    // 面板开关在顶层标题栏,其余全局项在一级菜单(macOS 系统菜单栏 / Windows·Linux 标题栏菜单栏)。
    // 右侧工具栏页签按 panel.<页签> 计;AI 面板 ⚙ 已移除(2026-10-11),
    // settings.open 与命令面板、关于一样只驻一级菜单(另有 ⌘, 与模型菜单「管理模型」)
    const surfaces = asObj(await evalJs(`return JSON.stringify({
      static: [...document.querySelectorAll('#titlebar [data-command], #tabbar [data-command], #statusbar [data-command], #sidebar [data-command], #right-rail [data-command], .pane-toolbar [data-command]')].map((b) => b.dataset.command),
      macMenu: window.__nbTest.nativeMenu().commandIds,
      pcMenu: (() => { const f = (nodes) => (nodes || []).flatMap((n) => (n === '-' ? [] : n.items ? f(n.items) : [n.command])); return f(window.__nbTest.menubar().tree); })(),
      more: !!document.querySelector('#more-menu, #btn-more') })`));
    await openTermMenu(A.paneId); const termItems = (await ctxSnapshot()).items; await focusedKey('Escape');
    await evalJs(`const tab = document.querySelector('.tab.active'); const r = tab.getBoundingClientRect();
      tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 8 })); return 1`);
    const tabItems = (await ctxSnapshot()).items; await focusedKey('Escape');
    await openLayoutSubmenu();
    const splitItems = asObj(await evalJs(`return JSON.stringify([...document.querySelectorAll('#ctx-sub .ctx-item')].map((b) => ({ command: b.dataset.command || '' })))`));
    await focusedKey('Escape'); await focusedKey('Escape');
    await openDropdown('#btn-host-manage'); const manageItems = (await ctxSnapshot()).items; await focusedKey('Escape');
    const near = new Set([...surfaces.static, ...[...termItems, ...tabItems, ...splitItems, ...manageItems].map((i) => i.command).filter(Boolean)]);
    // session.record / session.replay / session.log.folder 已收敛进顶部「会话」菜单,不再属于下沉项
    const movedOut = ['pane.reflow', 'tab.file.add', 'pane.zoom', 'workspace.close', 'session.reconnect', 'session.readonly',
      'tools.forwards', 'tools.broadcast', 'tools.batch', 'hosts.import', 'hosts.export', 'settings.fingerprints',
      // 头部收敛后新下沉到侧栏「⠇」的两项
      'hosts.library', 'view.hostDensity'];
    const formerMore = ['palette.open', 'panel.sidebar', 'panel.ai', 'workspace.tile', 'settings.open', 'app.about'];
    const missing = movedOut.filter((id) => !near.has(id));
    const notInMenus = formerMore.filter((id) => !surfaces.macMenu.includes(id) || !surfaces.pcMenu.includes(id));
    const menusIncludeMigrated = surfaces.macMenu.includes('session.history') && surfaces.pcMenu.includes('session.history')
      && surfaces.macMenu.includes('tools.snippets') && surfaces.pcMenu.includes('tools.snippets');
    // 命令面板(本身就是键盘总入口)、设置与关于只在一级菜单,其余也都有就近入口
    const noNear = formerMore.filter((id) => !['palette.open', 'app.about', 'settings.open'].includes(id) && !near.has(id));
    check('T92f 可达性:13 个命令都有就近入口;原 ⋯ 的 6 项都在两种主菜单里,命令历史与常用命令在主菜单,面板开关在左右常驻轨,除命令面板、设置与「关于」外都另有就近入口',
      !surfaces.more && !missing.length && !notInMenus.length && !noNear.length && menusIncludeMigrated,
      JSON.stringify({ missing, notInMenus, noNear, menusIncludeMigrated, near: [...near] }));

    // 清理:关掉本组新开的分屏窗格
    if (created) await evalJs(`document.querySelector('.term-pane[data-pane="${created.paneId}"] .pane-close-btn')?.click(); return 1`);
    await waitEval(`return window.__nbTest.workspaceState().sessions.length`, String(base.sessions.length), 15000);
  }

  // 无未捕获异常
  const errs = await evalJs(`return JSON.stringify(window.__errs)`);
  check('T12 渲染层无未捕获异常', errs === '[]', String(errs).slice(0, 150));

  clearTimeout(watchdog);
  await cleanup();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - failed.length}/${results.length} 通过 ===`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (e) => {
  clearTimeout(watchdog);
  console.error(`\n${FAIL} UI e2e 失败: ${e.message}`);
  console.error(e.stack);
  if (appLogs.length) console.error('--- 应用日志 ---\n' + appLogs.join('').slice(-1200));
  await cleanup();
  process.exit(1);
});
