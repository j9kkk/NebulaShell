// 自动升级前端状态机单元测试。
//
// 覆盖面(与上游原型 SPEC.md / Rust updater.rs 契约 1:1):
//   1. aboutViewOf() 的 9 个界面帧(纯视图模型,无 DOM);
//   2. Windows NSIS:updater:download blocked → askConfirm → force:true 链路;
//   3. Linux AppImage ready → updater:restart blocked → askConfirm → force:true 链路;
//   4. 启动静默检查:available 弹带动作 toast + 点亮 #btn-app-menu + 动态菜单文案;
//      up-to-date / disabled / error / skippedVersion 一律完全静默;
//   5. linux-pkg 与首发 macOS 保守降级:只走下载页,绝不触发 updater:download。
//
// 断言对象是**真实模块**:在 vm 里装载 core.js / commands.js / updater.js,
// window.nebula.invoke 由测试桩接管,所以 api()、askConfirm()、toast() 都是生产实现。
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// ---------------------------------------------------------------- DOM 桩

class ClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  add(...names) { names.forEach((n) => this.set.add(n)); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); }
  contains(name) { return this.set.has(name); }
  toggle(name, force) {
    const on = force ?? !this.set.has(name);
    if (on) this.set.add(name); else this.set.delete(name);
    return on;
  }
}

class El {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.id = '';
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.disabled = false;
    this.inert = false;
    this.tabIndex = 0;
    this._text = '';
    this._html = '';
    this.classList = new ClassList(this);
  }
  get className() { return [...this.classList.set].join(' '); }
  set className(value) { this.classList.set = new Set(String(value || '').split(/\s+/).filter(Boolean)); }
  get textContent() { return this._text; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get innerHTML() { return this._html; }
  set innerHTML(value) { this._html = String(value); }
  setAttribute(name, value) {
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
    else this.attributes.set(name, String(value));
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  appendChild(child) { this.children.push(child); child.parentElement = this; return child; }
  remove() {
    const parent = this.parentElement;
    if (parent) {
      const index = parent.children.indexOf(this);
      if (index >= 0) parent.children.splice(index, 1);
    }
    this.parentElement = null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter((x) => x !== fn));
  }
  dispatch(type, event) {
    const payload = event || { type, target: this, defaultPrevented: false, preventDefault() {}, stopPropagation() {} };
    for (const fn of [...(this.listeners.get(type) || [])]) fn(payload);
  }
  click() { this.dispatch('click'); }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  querySelector(selector) { return this.children.find((child) => matches(child, selector)) || null; }
  querySelectorAll(selector) { return this.children.filter((child) => matches(child, selector)); }
  closest() { return null; }
  contains(node) { return this.children.includes(node); }
  getClientRects() { return []; }
  getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }; }
  get isConnected() { return false; }
}

function matches(el, selector) {
  const first = selector.split(',')[0].trim();
  if (first.startsWith('#')) return el.id === first.slice(1);
  if (first.startsWith('.')) return el.classList.contains(first.slice(1));
  if (first.includes(':')) return false;
  return el.tagName.toLowerCase() === first.toLowerCase();
}

function createDocument() {
  const registry = new Map();
  const doc = {
    body: new El('body'),
    activeElement: null,
    listeners: new Map(),
    createElement: (tag) => { const el = new El(tag); el.ownerDocument = doc; return el; },
    getElementById: (id) => registry.get(id) || null,
    querySelector(selector) {
      if (selector.startsWith('#')) return ensure(selector.slice(1));
      return null;
    },
    querySelectorAll(selector) {
      // core.js 只用这一条选择器找弹窗栈
      if (/\.modal/.test(selector)) {
        const onlyVisible = selector.includes(':not(.hidden)');
        return [...registry.values()].filter((el) => el.classList.contains('modal') && (!onlyVisible || !el.classList.contains('hidden')));
      }
      return [];
    },
    addEventListener(type, fn) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, []);
      doc.listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(doc.listeners.get(event?.type) || [])]) fn(event);
      return true;
    },
  };
  const ensure = (id) => {
    if (!registry.has(id)) {
      const el = new El('div');
      el.id = id;
      el.ownerDocument = doc;
      registry.set(id, el);
    }
    return registry.get(id);
  };
  doc.registry = registry;
  doc.activeElement = doc.body;
  doc.ensure = ensure;
  return doc;
}

// ---------------------------------------------------------------- 模块装载

const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

/// 装载真实模块。handlers 决定每个 IPC 通道返回什么(默认：未实现 → api() 抛错)。
async function createEnv({ handlers = {}, platform = 'linux' } = {}) {
  const document = createDocument();
  const calls = [];
  const listeners = new Map();
  const window = {
    innerWidth: 1200, innerHeight: 800,
    nebula: {
      platform,
      invoke: async (channel, payload) => {
        calls.push([channel, payload]);
        const handler = handlers[channel];
        if (!handler) return { ok: false, error: `未实现的通道 ${channel}` };
        try {
          return { ok: true, data: await handler(payload) };
        } catch (error) {
          return { ok: false, error: error?.message || String(error) };
        }
      },
      on: (channel, cb) => { listeners.set(channel, cb); return () => listeners.delete(channel); },
    },
  };
  const EventStub = class { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } };
  const context = vm.createContext({
    console, document, window, navigator: { userAgent: '' }, performance,
    Event: EventStub, CustomEvent: EventStub,
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 0, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  });
  const cache = new Map();
  const load = async (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    const mod = new vm.SourceTextModule(await readFile(new URL(rel, import.meta.url), 'utf8'), { context, identifier: rel });
    cache.set(rel, mod);
    return mod;
  };
  const linker = async (specifier, referrer) => {
    const resolved = new URL(specifier, new URL(referrer.identifier, import.meta.url));
    const rel = resolved.pathname.includes('/src/shared/')
      ? `../src/shared/${resolved.pathname.split('/src/shared/')[1]}`
      : `../src/modules/${resolved.pathname.split('/src/modules/')[1]}`;
    return load(rel);
  };
  for (const rel of ['../src/modules/core.js', '../src/modules/commands.js', '../src/modules/updater.js']) {
    const mod = await load(rel);
    if (mod.status === 'unlinked') {
      await mod.link(linker);
      await mod.evaluate();
    }
  }
  return {
    document,
    window,
    calls,
    listeners,
    context,
    load,
    linker,
    core: cache.get('../src/modules/core.js').namespace,
    commands: cache.get('../src/modules/commands.js').namespace,
    updater: cache.get('../src/modules/updater.js').namespace,
    el: (id) => document.ensure(id),
    channels: () => calls.map(([channel]) => channel),
  };
}

const update = (extra = {}) => ({
  version: '0.12.3', notes: '- 新增应用内自动更新\n- 修复分屏重连缓存', pubDate: '2026-12-09', releaseUrl: 'https://github.com/j9kkk/NebulaShell/releases/tag/v0.12.3', ...extra,
});

const snapshot = (extra = {}) => ({
  enabled: true, platform: 'linux', installer: 'linux-appimage', hotUpdateSupported: true,
  currentVersion: '0.12.2', releaseUrl: 'https://github.com/j9kkk/NebulaShell/releases/latest',
  state: 'idle', update: null, skippedVersion: null, lastCheckedAt: null, error: null, ...extra,
});

const plain = (value) => JSON.parse(JSON.stringify(value));
const visibleButtons = (view) => plain(view.buttons.filter((b) => b.visible).map((b) => b.id));
const textOf = (view, id) => view.buttons.find((b) => b.id === id)?.text;

// ---------------------------------------------------------------- 1. 九态视图模型

test('aboutViewOf:9 个界面帧的文案/按钮/区块严格按 SPEC §2.2', async () => {
  const { updater } = await createEnv();

  const frame1 = updater.aboutViewOf(snapshot({ state: 'up-to-date' }));
  assert.equal(frame1.pill.text, '已是最新');
  assert.equal(frame1.box.visible, false, '帧 1 不展开更新区');
  assert.deepEqual(visibleButtons(frame1), ['btn-about-check', 'btn-about-close']);

  const frame2 = updater.aboutViewOf(snapshot({ state: 'checking' }));
  assert.equal(frame2.pill.text, '正在检查更新…');
  assert.equal(frame2.pill.busy, true);
  assert.equal(frame2.box.visible, false, '帧 2 不展开更新区');
  const check = frame2.buttons.find((b) => b.id === 'btn-about-check');
  assert.equal(check.text, '正在检查…');
  assert.equal(check.disabled, true, '检查中必须禁用触发钮防重入');
  assert.equal(check.busy, true, '检查中必须 aria-busy');

  const frame3 = updater.aboutViewOf(snapshot({ state: 'available', installer: 'linux-appimage', hotUpdateSupported: true, update: update() }));
  assert.equal(frame3.pill.text, 'v0.12.3 可更新');
  assert.equal(frame3.pill.tone, 'is-accent');
  assert.equal(frame3.box.visible, true);
  assert.equal(frame3.box.title, '发现新版本 v0.12.3 · 2026-12-09');
  assert.equal(frame3.box.meta, 'AppImage');
  assert.equal(frame3.details.visible, true);
  assert.equal(frame3.details.notes, true, '可热更帧要能展开更新说明');
  assert.deepEqual(visibleButtons(frame3), ['btn-about-skip', 'btn-about-close', 'btn-about-update']);
  assert.equal(textOf(frame3, 'btn-about-update'), '下载并更新');
  assert.equal(textOf(frame3, 'btn-about-skip'), '忽略此版本');

  const frame4 = updater.aboutViewOf(snapshot({ state: 'available', platform: 'windows', installer: 'windows-nsis', hotUpdateSupported: true, update: update() }));
  assert.equal(frame4.box.meta, 'Windows NSIS');
  assert.match(frame4.box.note, /安装程序启动前将退出应用/);
  assert.equal(textOf(frame4, 'btn-about-update'), '下载并安装（完成后将退出）');
  assert.deepEqual(visibleButtons(frame4), ['btn-about-skip', 'btn-about-close', 'btn-about-update']);

  const frame5 = updater.aboutViewOf(
    snapshot({ state: 'downloading', update: update() }),
    { phase: 'downloading', downloaded: 12.4 * 1024 * 1024, total: 25.8 * 1024 * 1024, percent: 48, bytesPerSec: 3.2 * 1024 * 1024 },
  );
  assert.equal(frame5.pill.text, '下载中 48%');
  assert.equal(frame5.progress.visible, true);
  assert.equal(frame5.progress.percent, 48);
  assert.match(frame5.progress.left, /^48% · 12\.4 MB \/ 25\.8 MB$/);
  assert.match(frame5.progress.right, /^3\.2 MB\/s$/);
  assert.deepEqual(visibleButtons(frame5), ['btn-about-close', 'btn-about-update']);
  assert.equal(textOf(frame5, 'btn-about-update'), '下载中…');
  assert.equal(frame5.buttons.find((b) => b.id === 'btn-about-update').disabled, true);

  const frame6a = updater.aboutViewOf(snapshot({ state: 'ready', update: update() }));
  assert.equal(frame6a.pill.text, 'v0.12.3 已就绪');
  assert.equal(frame6a.pill.tone, 'is-ok');
  assert.equal(frame6a.box.title, 'v0.12.3 已下载就绪，重启后生效');
  assert.deepEqual(visibleButtons(frame6a), ['btn-about-later', 'btn-about-restart']);
  assert.equal(textOf(frame6a, 'btn-about-restart'), '立即重启更新');

  const frame6b = updater.aboutViewOf(snapshot({ state: 'installing', platform: 'windows', installer: 'windows-nsis', update: update() }));
  assert.equal(frame6b.box.title, '正在启动安装程序并退出…');
  assert.deepEqual(visibleButtons(frame6b), ['btn-about-close'], '安装退出中不得渲染「稍后 / 立即重启」');
  assert.equal(frame6b.buttons[0].disabled, true);

  const frame7 = updater.aboutViewOf(snapshot({ state: 'available', installer: 'linux-pkg', hotUpdateSupported: false, update: update() }));
  assert.equal(frame7.pill.text, 'v0.12.3 可用');
  assert.equal(frame7.box.note, '当前安装包不支持应用内自动更新');
  assert.equal(frame7.details.notes, true);
  assert.deepEqual(visibleButtons(frame7), ['btn-about-close', 'btn-about-download-page']);
  assert.equal(textOf(frame7, 'btn-about-download-page'), '前往下载页');

  const frame8 = updater.aboutViewOf(snapshot({ enabled: false, state: 'disabled' }));
  assert.equal(frame8.pill.text, '未启用自动更新');
  assert.equal(frame8.pill.tone, '', '未启用必须是中性样式,不能是危险色');
  assert.equal(frame8.box.iconTone, 'is-muted');
  assert.equal(frame8.box.title, '当前构建未启用自动更新');
  assert.deepEqual(visibleButtons(frame8), ['btn-about-close'], '未启用不得出现检查/重试按钮');

  const frame9 = updater.aboutViewOf(snapshot({ state: 'error', error: { summary: '签名校验失败', detail: 'error: minisign signature mismatch' } }));
  assert.equal(frame9.pill.tone, 'is-danger');
  assert.equal(frame9.box.titleDanger, true);
  assert.equal(frame9.box.title, '签名校验失败');
  assert.equal(frame9.details.label, '错误详情');
  assert.match(frame9.details.raw, /minisign signature mismatch/);
  assert.deepEqual(visibleButtons(frame9), ['btn-about-download-page-sec', 'btn-about-close', 'btn-about-retry']);
});

test('版本发布日期:versionLabel/isoDateOf 唯一格式,关于弹窗与更新帧都带日期', async () => {
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ state: 'idle', currentVersion: '0.16.0', releaseDate: '2026-12-14' }),
      'updater:check': () => snapshot({ state: 'available', currentVersion: '0.16.0', releaseDate: '2026-12-14', update: update({ pubDate: '2026-12-15T08:30:00Z' }) }),
    },
  });
  const { updater, el } = env;

  assert.equal(updater.isoDateOf('2026-12-15'), '2026-12-15');
  assert.equal(updater.isoDateOf('2026-12-15T08:30:00Z'), '2026-12-15');
  assert.equal(updater.isoDateOf(''), '');
  assert.equal(updater.isoDateOf(null), '');
  assert.equal(updater.versionLabel('0.16.0', '2026-12-14'), 'v0.16.0 · 2026-12-14');
  assert.equal(updater.versionLabel('v0.16.0', '2026-12-14T00:00:00Z'), 'v0.16.0 · 2026-12-14');
  assert.equal(updater.versionLabel('0.16.0', ''), 'v0.16.0', '无日期回退 v{version}');
  assert.equal(updater.versionLabel('0.16.0', null), 'v0.16.0');
  assert.equal(updater.versionLabel('', '2026-12-14'), '');

  await updater.ensureStatus();
  updater.renderAbout();
  assert.equal(el('about-version').textContent, 'v0.16.0 · 2026-12-14');

  updater.renderAbout(snapshot({ state: 'idle', currentVersion: '0.16.0', releaseDate: '' }));
  assert.equal(el('about-version').textContent, 'v0.16.0', 'releaseDate 缺失时回退 v{version}');

  // 发现新版本:标题带远端 pubDate 的 YYYY-MM-DD
  const view = updater.aboutViewOf(snapshot({
    state: 'available', update: update({ pubDate: '2026-12-15T08:30:00Z' }),
  }));
  assert.equal(view.box.title, '发现新版本 v0.12.3 · 2026-12-15');
  const noDate = updater.aboutViewOf(snapshot({ state: 'available', update: update({ pubDate: null }) }));
  assert.equal(noDate.box.title, '发现新版本 v0.12.3', '远端无 pubDate 时不拼多余分隔符');
});

test('openAbout:用 app:info 的 releaseDate 渲染 #about-version,并交给 updater 刷新', async () => {
  const env = await createEnv({
    handlers: {
      'app:info': () => ({ version: '0.16.0', releaseDate: '2026-12-14', platform: 'macos' }),
      'updater:status': () => snapshot({ state: 'idle', currentVersion: '0.16.0', releaseDate: '2026-12-14' }),
    },
  });
  const entrySource = await readFile(new URL('../src/modules/entry.js', import.meta.url), 'utf8');
  const openAboutSource = entrySource.match(/export async function openAbout\([\s\S]*?\n\}/)?.[0];
  assert.ok(openAboutSource, 'entry.js 里找不到 openAbout()');
  const opened = [];
  const context = env.context;
  context.$ = env.core.$;
  context.api = env.core.api;
  context.versionLabel = env.updater.versionLabel;
  context.PLATFORM_LABEL = { darwin: 'macOS', macos: 'macOS', windows: 'Windows', linux: 'Linux' };
  context.PLATFORM = 'darwin';
  context.openModal = (selector) => { opened.push(selector); };
  context.openUpdaterSection = async ({ checkUpdate }) => { opened.push(`updater:${checkUpdate}`); };
  vm.runInContext(`${openAboutSource.replace(/^export /, '')}`, context);
  await context.openAbout();
  await flush();
  assert.equal(env.el('about-version').textContent, 'v0.16.0 · 2026-12-14');
  assert.equal(env.el('about-platform').textContent, 'macOS');
  assert.deepEqual(opened, ['#modal-about', 'updater:false']);

  // 无 releaseDate 回退 v{version};app:info 失败显示「未知」
  env.context.api = async () => ({ version: '0.16.0', platform: 'linux' });
  await context.openAbout();
  await flush();
  assert.equal(env.el('about-version').textContent, 'v0.16.0');
  env.context.api = async () => { throw new Error('ipc down'); };
  await context.openAbout();
  await flush();
  assert.equal(env.el('about-version').textContent, '未知');
});

test('interruptMessage:只列非 0 项;后端读锁失败(sessions<0)回退前端已连接会话数', async () => {
  const { updater, core } = await createEnv();
  assert.equal(
    updater.interruptMessage({ lead: '更新下载完成后将自动退出应用', sessions: 2, transfers: 1 }),
    '更新下载完成后将自动退出应用并中断当前 2 个活跃会话 / 1 个文件传输，是否继续？',
  );
  assert.equal(
    updater.interruptMessage({ lead: '更新下载完成后将自动退出应用', sessions: 0, transfers: 3 }),
    '更新下载完成后将自动退出应用并中断当前 3 个文件传输，是否继续？',
  );
  assert.equal(
    updater.interruptMessage({ lead: '立即重启应用以完成 v0.12.3 更新', connector: '，将中断当前', sessions: 1, transfers: 0 }),
    '立即重启应用以完成 v0.12.3 更新，将中断当前 1 个活跃会话，是否继续？',
  );
  core.state.sessions.set('s1', { sessionId: 's1', status: 'connected' });
  core.state.sessions.set('s2', { sessionId: 's2', status: 'closed' });
  assert.equal(
    updater.interruptMessage({ lead: '更新下载完成后将自动退出应用', sessions: -1, transfers: 0 }),
    '更新下载完成后将自动退出应用并中断当前 1 个活跃会话，是否继续？',
    'sessions<0 时必须回退到前端活跃会话数',
  );
  core.state.sessions.clear();
});

// ---------------------------------------------------------------- 2. 下载链路

test('Windows NSIS:blocked → askConfirm(danger/取消优先) → force:true 重调', async () => {
  let blockedOnce = false;
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ platform: 'windows', installer: 'windows-nsis', state: 'available', update: update() }),
      'updater:check': () => snapshot({ platform: 'windows', installer: 'windows-nsis', state: 'available', update: update() }),
      'updater:download': ({ force }) => {
        if (!force && !blockedOnce) { blockedOnce = true; return { blocked: true, sessions: 2, transfers: 1 }; }
        return { blocked: false };
      },
    },
  });
  const { updater, el, channels } = env;
  await updater.ensureStatus();
  assert.equal(updater.aboutViewOf(updater.currentStatus()).box.meta, 'Windows NSIS');

  const done = updater.runDownload();
  await flush();
  // askConfirm 复用 #modal-confirm:标题/正文/按钮文案按 SPEC §2.3 帧 4
  assert.equal(el('confirm-title').textContent, '确认下载并退出应用');
  assert.equal(el('confirm-message').textContent, '更新下载完成后将自动退出应用并中断当前 2 个活跃会话 / 1 个文件传输，是否继续？');
  assert.equal(el('btn-confirm-ok').textContent, '继续下载并安装');
  assert.equal(el('btn-confirm-ok').className, 'btn danger', '中断会话的确认必须是危险样式');
  assert.equal(env.document.activeElement, el('btn-confirm-cancel'), 'danger 确认默认焦点必须落在「取消」');

  el('btn-confirm-ok').click();
  await done;
  assert.deepEqual(channels().filter((c) => c === 'updater:download'), ['updater:download', 'updater:download']);
  const forced = plain(env.calls.filter(([c]) => c === 'updater:download').map(([, payload]) => payload));
  assert.deepEqual(forced, [{ force: false }, { force: true }], '第二次必须带 force:true');
});

test('Windows NSIS:取消确认 → 不再带 force 重调,状态不变', async () => {
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ platform: 'windows', installer: 'windows-nsis', state: 'available', update: update() }),
      'updater:download': () => ({ blocked: true, sessions: 1, transfers: 0 }),
    },
  });
  const { updater, el } = env;
  await updater.ensureStatus();
  const done = updater.runDownload();
  await flush();
  el('btn-confirm-cancel').click();
  assert.equal(await done, false);
  assert.equal(env.calls.filter(([c]) => c === 'updater:download').length, 1, '取消后不得再调 updater:download');
  assert.equal(updater.currentStatus().state, 'available');
});

test('Linux AppImage:ready → 立即重启命中活跃会话 → askConfirm → force:true 重调 restart', async () => {
  let restarted = false;
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ state: 'ready', update: update() }),
      'updater:restart': ({ force }) => {
        if (!force) return { blocked: true, sessions: 3, transfers: 0 };
        restarted = true;
        return { blocked: false };
      },
    },
  });
  const { updater, el } = env;
  await updater.ensureStatus();
  const done = updater.runRestart();
  await flush();
  assert.equal(el('confirm-title').textContent, '确认重启并更新');
  assert.equal(el('confirm-message').textContent, '立即重启应用以完成 v0.12.3 更新，将中断当前 3 个活跃会话，是否继续？');
  assert.equal(el('btn-confirm-ok').textContent, '立即重启');
  assert.equal(env.document.activeElement, el('btn-confirm-cancel'));
  el('btn-confirm-ok').click();
  assert.equal(await done, true);
  assert.equal(restarted, true);
  assert.deepEqual(plain(env.calls.filter(([c]) => c === 'updater:restart').map(([, p]) => p)), [{ force: false }, { force: true }]);
});

test('runDownload:resolve 后绝不倒退覆盖已推进的 installing/ready/error 帧', async () => {
  // 后端在 updater:download 执行期间用 updater:progress 推进界面,Promise resolve 时
  // 只回 { blocked:false }(或带回显式 state)。resolve 后必须保持已推进的帧,不能回退到帧 5。
  const cases = [
    ['progress installing + resolve { blocked:false }', { phase: 'installing' }, { blocked: false }, 'installing'],
    ['progress ready + resolve { blocked:false }', { phase: 'ready', version: '0.12.3' }, { blocked: false }, 'ready'],
    ['progress error + resolve { blocked:false }', { phase: 'error', summary: '签名校验失败', detail: 'minisign mismatch' }, { blocked: false }, 'error'],
    ['resolve 直接带 state:installing', null, { blocked: false, state: 'installing' }, 'installing'],
    ['无 progress 且无 state:仍进帧 5', null, { blocked: false }, 'downloading'],
  ];
  for (const [name, event, reply, expected] of cases) {
    const env = await createEnv({
      handlers: {
        'updater:status': () => snapshot({ state: 'available', platform: 'windows', installer: 'windows-nsis', update: update() }),
        'updater:download': () => {
          if (event) env.updater.onProgress(event);
          return reply;
        },
      },
    });
    const { updater } = env;
    await updater.ensureStatus();
    assert.equal(await updater.runDownload(), true, name);
    assert.equal(updater.currentStatus().state, expected, name);
    if (expected === 'error') {
      assert.equal(updater.currentStatus().error.summary, '签名校验失败', `${name}:错误摘要必须来自事件 payload`);
    }
  }
});

test('Linux AppImage:无活跃会话时 updater:download 直接返回 ready,不发确认', async () => {
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ state: 'available', update: update() }),
      'updater:download': () => ({ blocked: false, state: 'ready', version: '0.12.3' }),
    },
  });
  const { updater } = env;
  await updater.ensureStatus();
  assert.equal(await updater.runDownload(), true);
  assert.equal(updater.currentStatus().state, 'ready');
  assert.equal(env.channels().includes('updater:restart'), false);
});

// ---------------------------------------------------------------- 3. 启动静默检查

test('启动静默检查:发现未跳过的新版本 → 带动作 toast + 提示点 + 菜单动态文案', async () => {
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ state: 'idle' }),
      'updater:check': () => snapshot({ state: 'available', update: update() }),
    },
  });
  const { updater, core, document, el } = env;
  const opened = [];
  updater.setAboutOpener(() => opened.push('about'));
  await updater.startUpdater();

  assert.equal(env.listeners.has('updater:progress'), true, '必须订阅 updater:progress');
  assert.equal(updater.hasAvailableUpdate(), true);
  assert.equal(el('btn-app-menu').classList.contains('has-update'), true, '#btn-app-menu 必须点亮提示点');

  const toasts = el('toasts');
  assert.equal(toasts.children.length, 1, '发现新版本必须弹一次 toast');
  const toast = toasts.children[0];
  assert.equal(toast.className, 'toast info');
  assert.equal(toast.children[1].textContent, '发现新版本 v0.12.3');
  const action = toast.children.find((child) => child.className === 'toast-action');
  assert.ok(action, 'toast 必须带「查看更新」动作');
  assert.equal(action.textContent, '查看更新');
  action.click();
  await flush();
  assert.deepEqual(opened, ['about'], '动作必须打开关于弹窗');
});

test('启动静默检查:上次已下载就绪(ready)也按「有新版本」提示一次', async () => {
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ state: 'idle' }),
      'updater:check': () => snapshot({ state: 'ready', update: update() }),
    },
  });
  await env.updater.startUpdater();
  assert.equal(env.el('toasts').children.length, 1, 'ready 属 SPEC §1.3 的「有新版本」,要提示一次');
  assert.equal(env.el('btn-app-menu').classList.contains('has-update'), true);
  assert.equal(env.updater.hasAvailableUpdate(), true);
});

test('启动静默检查:已是最新 / 禁用 / 失败 / 命中跳过版本 一律完全静默', async () => {
  const cases = [
    ['up-to-date', snapshot({ state: 'up-to-date' })],
    ['disabled', snapshot({ enabled: false, state: 'disabled' })],
    ['skipped', snapshot({ state: 'available', skippedVersion: '0.12.3', update: update() })],
    ['error', snapshot({ state: 'error', error: { summary: '检查失败', detail: 'network down' } })],
  ];
  for (const [name, checkSnapshot] of cases) {
    const env = await createEnv({
      handlers: { 'updater:status': () => snapshot({ state: 'idle' }), 'updater:check': () => checkSnapshot },
    });
    const { updater, el } = env;
    await updater.startUpdater();
    assert.equal(el('toasts').children.length, 0, `${name}:静默检查失败/无更新不得弹 toast`);
    assert.equal(el('btn-app-menu').classList.contains('has-update'), false, `${name}:不得点亮提示点`);
    assert.equal(env.el('modal-about').getAttribute('role'), null, `${name}:不得自动弹出关于窗`);
    assert.equal(updater.hasAvailableUpdate(), false, `${name}:不得判定为有新版本`);
  }
});

test('启动静默检查:IPC 抛错也完全静默(不弹 toast、不点亮提示点)', async () => {
  const env = await createEnv({ handlers: { 'updater:status': () => snapshot({ state: 'idle' }) } });
  await env.updater.startUpdater(); // updater:check 未实现 → api() 抛错
  assert.equal(env.el('toasts').children.length, 0);
  assert.equal(env.el('btn-app-menu').classList.contains('has-update'), false);
  assert.equal(env.updater.currentStatus().state, 'error', '错误只记录在状态机里,不打扰用户');
});

test('无 Tauri/测试桥(window.nebula.invoke 缺失)时 startUpdater 优雅跳过', async () => {
  const env = await createEnv({ handlers: { 'updater:check': () => snapshot({ state: 'available', update: update() }) } });
  env.window.nebula.invoke = undefined;
  await env.updater.startUpdater();
  assert.deepEqual(env.calls, [], '没有桥就不该发任何 IPC');
  assert.equal(env.el('toasts').children.length, 0);
});

test('updater:progress 事件驱动下载中 → 就绪帧', async () => {
  const env = await createEnv({
    handlers: { 'updater:status': () => snapshot({ state: 'available', update: update() }) },
  });
  const { updater, el } = env;
  await updater.ensureStatus();
  await updater.startUpdater();
  const emit = env.listeners.get('updater:progress');
  assert.ok(emit, 'startUpdater/绑定阶段必须注册 updater:progress');
  emit({ phase: 'downloading', downloaded: 12.4 * 1024 * 1024, total: 25.8 * 1024 * 1024, percent: 48, bytesPerSec: 3.2 * 1024 * 1024, version: '0.12.3' });
  assert.equal(updater.currentStatus().state, 'downloading');
  assert.equal(el('about-update-pill').children.length, 1, '下载中胶囊只有文字(带 spinner 时是 2)');
  assert.equal(el('about-update-pill').children[0].textContent, '下载中 48%');
  emit({ phase: 'ready', version: '0.12.3' });
  assert.equal(updater.currentStatus().state, 'ready');
  // 就绪帧必须把真实按钮从 hidden 里放出来(旧断言查了不存在的 ID about-update-later → 恒假绿)
  assert.equal(el('btn-about-later').classList.contains('hidden'), false, '就绪帧要露出「稍后」');
  assert.equal(el('btn-about-restart').classList.contains('hidden'), false, '就绪帧要露出「立即重启更新」');
  assert.equal(el('btn-about-close').classList.contains('hidden'), true, '就绪帧不渲染「关闭」');
  assert.equal(el('btn-about-update').classList.contains('hidden'), true, '就绪帧不渲染下载钮');
});

test('帧 6b 的 spinner 必须挂 .about-spin;帧 5 在 NSIS 下给出退出提示', async () => {
  const env = await createEnv({
    handlers: { 'updater:status': () => snapshot({ state: 'available', update: update() }) },
  });
  const { updater, el } = env;
  await updater.ensureStatus();

  updater.renderAbout(snapshot({ state: 'installing', platform: 'windows', installer: 'windows-nsis', update: update() }));
  assert.equal(el('about-update-title').textContent, '正在启动安装程序并退出…');
  assert.match(el('about-update-ico').innerHTML, /class="about-spin"/, '安装退出中的 14px 圆环必须带 .about-spin 才会转');
  assert.equal(el('about-update-ico').classList.contains('hidden'), false);

  // 其它帧的图标不能误挂动画类
  updater.renderAbout(snapshot({ state: 'ready', update: update() }));
  assert.doesNotMatch(el('about-update-ico').innerHTML, /about-spin/);

  const progress = { phase: 'downloading', downloaded: 10 * 1024 * 1024, total: 25.8 * 1024 * 1024, percent: 39, bytesPerSec: 3.2 * 1024 * 1024 };
  updater.renderAbout(snapshot({ state: 'downloading', installer: 'windows-nsis', update: update() }), progress);
  assert.equal(el('about-update-note').textContent, '下载完成后将自动启动安装程序并退出', '帧 5 必须提前说明装完即退出');
  assert.equal(el('about-update-note').classList.contains('hidden'), false);

  updater.renderAbout(snapshot({ state: 'downloading', installer: 'linux-appimage', update: update() }), progress);
  assert.equal(el('about-update-note').classList.contains('hidden'), true, 'AppImage 下载中不该出现退出提示');
});

test('updater:progress error:取 payload 的摘要/详情,不沿用旧 status.error', async () => {
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ state: 'error', update: update(), error: { summary: '旧的检查失败', detail: 'stale detail' } }),
    },
  });
  const { updater, el } = env;
  await updater.ensureStatus();
  assert.equal(updater.currentStatus().error.summary, '旧的检查失败');

  updater.onProgress({ phase: 'error', error: { summary: '下载校验失败', detail: 'sha256 mismatch' } });
  assert.equal(updater.currentStatus().state, 'error');
  assert.equal(updater.currentStatus().error.summary, '下载校验失败');
  assert.equal(updater.currentStatus().error.detail, 'sha256 mismatch');
  assert.equal(el('about-update-title').textContent, '下载校验失败');
  assert.equal(el('about-error-raw').textContent, 'sha256 mismatch', '详情要能折叠展示原始报错');

  // 平铺字段与字符串形式也认
  updater.onProgress({ phase: 'error', summary: '网络中断', detail: 'connection reset' });
  assert.equal(updater.currentStatus().error.summary, '网络中断');
  assert.equal(updater.currentStatus().error.detail, 'connection reset');
  updater.onProgress({ phase: 'error', error: '磁盘已满' });
  assert.equal(updater.currentStatus().error.summary, '磁盘已满');

  // 完全没带错误信息时给中性兜底,绝不显示上一次的旧错误
  updater.onProgress({ phase: 'error' });
  assert.equal(updater.currentStatus().error.summary, '更新失败');
  assert.equal(updater.currentStatus().error.detail, '');
});

// ---------------------------------------------------------------- 4. 降级跳转
test('linux-pkg / 首发 macOS 保守:发现新版本只给下载页,绝不触发 updater:download', async () => {
  for (const installer of ['linux-pkg', 'macos-app']) {
    const env = await createEnv({
      handlers: {
        'updater:status': () => snapshot({ platform: installer === 'macos-app' ? 'macos' : 'linux', installer, hotUpdateSupported: false, state: 'available', update: update() }),
        'app:openExternal': () => ({}),
      },
    });
    const { updater, el } = env;
    await updater.ensureStatus();
    const view = updater.aboutViewOf(updater.currentStatus());
    assert.deepEqual(plain(view.buttons.filter((b) => b.visible).map((b) => b.id)), ['btn-about-close', 'btn-about-download-page'], `${installer}:只给关闭 + 下载页`);
    assert.match(view.box.note, /不支持应用内自动更新/);

    updater.openDownloadPage();
    await flush();
    assert.equal(el('confirm-title').textContent, '打开外部链接');
    assert.equal(el('confirm-message').textContent, 'https://github.com/j9kkk/NebulaShell/releases/tag/v0.12.3');
    el('btn-confirm-ok').click();
    await flush();
    assert.deepEqual(plain(env.calls.filter(([c]) => c === 'app:openExternal').map(([, p]) => p)), [{ url: 'https://github.com/j9kkk/NebulaShell/releases/tag/v0.12.3' }]);
    assert.equal(env.channels().includes('updater:download'), false, `${installer}:降级不得触发应用内下载`);
  }
});

test('无 releaseUrl 时下载页回落到 releases/latest', async () => {
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ installer: 'linux-pkg', hotUpdateSupported: false, state: 'available', releaseUrl: '', update: update({ releaseUrl: '' }) }),
      'app:openExternal': () => ({}),
    },
  });
  await env.updater.ensureStatus();
  env.updater.openDownloadPage();
  await flush();
  assert.equal(env.el('confirm-message').textContent, 'https://github.com/j9kkk/NebulaShell/releases/latest');
});

// ---------------------------------------------------------------- 5. 跳过版本

test('忽略此版本:调用 updater:skip 并回到「已是最新」,提示点同步消失', async () => {
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ state: 'available', update: update() }),
      'updater:skip': ({ version }) => ({ skippedVersion: version }),
    },
  });
  const { updater, el } = env;
  await updater.ensureStatus();
  assert.equal(updater.hasAvailableUpdate(), true);
  await updater.skipCurrentVersion();
  assert.deepEqual(plain(env.calls.filter(([c]) => c === 'updater:skip').map(([, p]) => p)), [{ version: '0.12.3' }]);
  assert.equal(updater.currentStatus().skippedVersion, '0.12.3');
  assert.equal(updater.aboutViewOf(updater.currentStatus()).pill.text, '已是最新');
  assert.equal(updater.hasAvailableUpdate(), false);
  assert.equal(el('btn-app-menu').classList.contains('has-update'), false);
});

test('updater:status 通道不存在(旧后端)时按「未启用自动更新」渲染,不是错误态', async () => {
  const env = await createEnv();
  await env.updater.ensureStatus();
  const view = env.updater.aboutViewOf(env.updater.currentStatus());
  assert.equal(view.pill.text, '未启用自动更新');
  assert.equal(view.pill.tone, '');
  assert.deepEqual(plain(view.buttons.filter((b) => b.visible).map((b) => b.id)), ['btn-about-close']);
});

test('renderAbout:操作栏按钮的显隐/文案/禁用态逐帧落到真实 DOM', async () => {
  const env = await createEnv({
    handlers: { 'updater:status': () => snapshot({ state: 'available', update: update() }) },
  });
  const { updater, el } = env;
  const ids = ['btn-about-check', 'btn-about-skip', 'btn-about-download-page-sec', 'btn-about-later',
    'btn-about-close', 'btn-about-update', 'btn-about-restart', 'btn-about-download-page', 'btn-about-retry'];
  const reset = () => ids.forEach((id) => { el(id).className = 'btn hidden'; el(id).disabled = false; });
  const visible = () => ids.filter((id) => !el(id).classList.contains('hidden'));

  reset();
  await updater.ensureStatus();
  updater.renderAbout();
  assert.deepEqual(visible(), ['btn-about-skip', 'btn-about-close', 'btn-about-update'], '帧 3:忽略 + 关闭 + 下载并更新');
  assert.equal(el('btn-about-update').textContent, '下载并更新');

  reset();
  updater.renderAbout(snapshot({ state: 'installing', installer: 'windows-nsis', update: update() }));
  assert.deepEqual(visible(), ['btn-about-close'], '帧 6b:只留关闭,且禁用');
  assert.equal(el('btn-about-close').disabled, true);

  reset();
  updater.renderAbout(snapshot({ state: 'error', error: { summary: '签名校验失败', detail: 'boom' } }));
  assert.deepEqual(visible(), ['btn-about-download-page-sec', 'btn-about-close', 'btn-about-retry'], '帧 9:下载页 + 关闭 + 重试');
  assert.equal(el('btn-about-retry').classList.contains('primary'), true);
  assert.equal(el('btn-about-close').classList.contains('primary'), false, '关闭钮永不带 primary');
  assert.equal(el('btn-about-update').classList.contains('primary'), false, '非本帧的按钮必须隐藏');
});

// ---------------------------------------------------------------- 6. 命令注册

test('app.checkUpdate:注册为 dialog、菜单文案与 canonical 一致(零省略号),有新版本时名称带后缀', async () => {
  const env = await createEnv({
    handlers: {
      'updater:status': () => snapshot({ state: 'idle' }),
      'updater:check': () => snapshot({ state: 'available', update: update() }),
    },
  });
  const { context, commands, updater } = env;
  const entrySource = await readFile(new URL('../src/modules/entry.js', import.meta.url), 'utf8');
  const wiring = entrySource.match(/^function setupWorkspaceCommands\(\) \{[\s\S]*?^}/m)?.[0];
  assert.ok(wiring, 'entry.js 里找不到 setupWorkspaceCommands()');

  const stub = () => undefined;
  const imported = new Set();
  for (const line of entrySource.matchAll(/^import\s+(?:\{([^}]+)\}|(\w+))\s+from\s+['"]/gm)) {
    if (line[1]) for (const part of line[1].split(',')) { const name = part.trim().split(/\s+as\s+/).pop(); if (name) imported.add(name); }
    else if (line[2]) imported.add(line[2]);
  }
  const adapters = {
    registerCommand: commands.registerCommand,
    refreshCommandStates: commands.refreshCommandStates,
    bindCommandButtons: commands.bindCommandButtons,
    state: env.core.state,
    hasAvailableUpdate: updater.hasAvailableUpdate,
    activeTab: () => null,
    focusedPaneId: () => null,
    paneOwner: () => null,
    leafCount: stub,
    uiPrefs: () => ({ hostDensity: 'comfortable', favoriteHostIds: [], collapsedGroups: [] }),
    $: () => new El('div'),
    document: env.document,
  };
  for (const [name, value] of Object.entries(adapters)) context[name] = value;
  for (const name of imported) if (!(name in adapters) && !(name in context)) context[name] = stub;
  for (const match of entrySource.matchAll(/^(?:export )?(?:async )?function (\w+)\s*\(/gm)) if (!(match[1] in context)) context[match[1]] = stub;
  for (const match of entrySource.matchAll(/^(?:export )?const (\w+) =/gm)) if (!(match[1] in context)) context[match[1]] = stub;

  vm.runInContext(`${wiring}\nsetupWorkspaceCommands();`, context);

  const command = commands.listCommands().find((c) => c.id === 'app.checkUpdate');
  assert.ok(command, 'app.checkUpdate 必须注册');
  assert.equal(command.category, 'app');
  assert.equal(command.kind, 'dialog');
  assert.equal(command.exposure, 'global');
  assert.equal(command.label, '检查更新');
  assert.equal(commands.menuLabelOf('app.checkUpdate'), '检查更新');
  assert.deepEqual(plain(command.keywords), ['update', 'check update', 'upgrade', 'gx', 'gengxin', 'jcgx']);

  await updater.startUpdater();
  assert.equal(updater.hasAvailableUpdate(), true);
  assert.equal(commands.commandState('app.checkUpdate').label, '检查更新 (有新版本)');
  assert.equal(commands.menuLabelOf('app.checkUpdate'), '检查更新 (有新版本)');
});
