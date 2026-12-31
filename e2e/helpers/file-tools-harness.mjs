// Shared in-memory VM harness for SFTP / file-transfer module unit tests.
// Extracted from file-tools.unit.test.mjs so new test files can reuse it without
// growing the legacy monolith past the anti-bloat line budget.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import * as format from '../../src/shared/format.js';
import * as snippetVars from '../../src/shared/snippet-vars.js';
import { ctxSections } from '../../src/shared/menu-spec.js';
import { attachDomInspect } from '../../tests/helpers/dom-inspect.mjs';

export class Element {
  constructor() {
    this.children = [];
    this.elements = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.value = '';
    this.textContent = '';
    this.disabled = false;
    this.style = {};
    this.offsetWidth = 420;
    this.offsetHeight = 100;
    this.scrollTop = 0;
    this.getBoundingClientRect = () => ({ top: 1200, bottom: 1226, left: 1600, right: 1626 });
    this.classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((n) => this.classes.add(n)),
      remove: (...names) => names.forEach((n) => this.classes.delete(n)),
      contains: (n) => this.classes.has(n),
      toggle: (n, force) => {
        const add = force ?? !this.classes.has(n);
        add ? this.classes.add(n) : this.classes.delete(n);
        return add;
      },
    };
  }
  set innerHTML(value) { this.html = value; this.children = []; this.elements.clear(); this.scrollTop = 0; }
  get innerHTML() { return this.html || ''; }
  // 行是真实子节点,className 必须落进 classes:selected 断言与增量同步都靠它
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  // 可见性桩:窄窗格容器查询会把低频按钮收进 ⋯,折叠判定读的就是 getClientRects()。
  getClientRects() { return this.visible === false ? [] : [this.getBoundingClientRect()]; }
  appendChild(child) {
    if (child?.isFragment) {
      const kids = [...child.children];
      child.children = [];
      for (const k of kids) { k.parentElement = this; this.children.push(k); }
      return child;
    }
    child.remove(); child.parentElement = this; this.children.push(child); return child;
  }
  append(...kids) { kids.forEach((k) => this.appendChild(k)); }
  insertBefore(child, ref) {
    child.remove();
    child.parentElement = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(child);
    else this.children.splice(i, 0, child);
    return child;
  }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() {
    const siblings = this.parentElement?.children || [];
    const i = siblings.indexOf(this);
    return i < 0 ? null : siblings[i + 1] || null;
  }
  replaceChildren(...children) { this.children = children; }
  querySelector(selector) {
    // 行必须是真实子节点:桩不能凭空造,否则 renderFileList 会以为列表里
    // 还有行,「用 scroll 留底值还原滚动位置」的分支永远测不到。
    if (selector.startsWith('.file-row')) return this.children.find((c) => c.classes.has('file-row')) || null;
    // 「打开终端」入口同样按真实子节点查:显隐切换靠它判断是否已插入。
    if (selector === '.fp-open-terminal') return this.children.find((c) => c.classes.has('fp-open-terminal')) || null;
    if (!this.elements.has(selector)) this.elements.set(selector, new Element());
    return this.elements.get(selector);
  }
  querySelectorAll(selector) {
    if (selector === '.file-row[data-name]') {
      return this.children.filter((c) => c.classes.has('file-row') && typeof c.dataset.name === 'string');
    }
    return [];
  }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  setAttribute() {}
  async fire(name, event = { target: { classList: { contains: () => false }, closest: () => null } }) {
    return this.listeners.get(name)?.(event);
  }
  after() {}
  focus(opts) { this.focused = true; this.focusOpts = opts; }
  select() {}
  close() {}
  remove() {
    const siblings = this.parentElement?.children;
    const i = siblings ? siblings.indexOf(this) : -1;
    if (i >= 0) siblings.splice(i, 1);
    this.parentElement = null;
  }
  click() { return this.fire('click', { stopPropagation() {}, target: this }); }
  showModal() {}
}
attachDomInspect(Element);

export async function harness(moduleName, { invoke = async () => [], write = async () => true, confirm = async () => true, trusted = async () => ({ ok: true }), platform = 'linux' } = {}) {
  const toasts = [];
  const ctxMenus = [];
  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  };
  const state = {
    sessions: new Map(), activeId: null, hosts: [],
    settings: { snippets: [] },
    tabs: new Map(), activeTabId: 'tab-1', tabSeq: 0, paneSeq: 0,
  };
  const calls = [];
  const api = async (channel, payload) => {
    calls.push({ channel, payload });
    return invoke(channel, payload);
  };
  const events = new Map();
  const makeFragment = () => { const f = new Element(); f.isFragment = true; return f; };
  const document = { createElement: () => new Element(), createDocumentFragment: makeFragment, body: new Element(), getElementById: () => null, addEventListener: () => {}, dispatchEvent: () => {} };
  const context = vm.createContext({
    console, document, setTimeout, clearTimeout, Blob, URL,
    // 任务中心的每秒刷新:unref 免得测试进程等它
    setInterval: (fn, ms) => { const timer = setInterval(fn, ms); timer.unref(); return timer; },
    clearInterval,
    crypto: { randomUUID: () => 'test-uuid-' + Math.random() },
    Event: class { constructor(type) { this.type = type; } },
    window: {
      nebula: { on: (name, fn) => { events.set(name, fn); return () => events.delete(name); } },
      innerWidth: 1700, innerHeight: 1300,
      addEventListener: () => {},
    },
  });
  const imports = {
    './core.js': { $, api, state, askConfirm: confirm, askPrompt: async (_msg, opts) => opts?.value ?? null, copyText: async () => true, toast: (...args) => toasts.push(args),
      askConflict: ({ id = 'modal-conflict', title = '', message = '', checkboxChecked = false, buttons = [], cancelPolicy = 'cancel' }) => new Promise((resolve) => {
        const sheet = document.createElement('div');
        sheet.id = id;
        sheet.className = 'modal';
        sheet.querySelector('h3').textContent = title;
        sheet.querySelector('p').textContent = message;
        sheet.querySelector('input').checked = !!checkboxChecked;
        let done = false;
        const finish = (policy) => {
          if (done) return;
          done = true;
          const applyToAll = !!sheet.querySelector('input').checked;
          sheet.remove();
          resolve({ policy, applyToAll });
        };
        for (const item of buttons) {
          const btn = document.createElement('button');
          btn.textContent = item.label;
          btn.dataset.policy = item.policy;
          btn.addEventListener('click', () => finish(item.policy));
          sheet.querySelector('.modal-foot').appendChild(btn);
        }
        sheet.dismiss = () => finish(cancelPolicy);
        document.body.appendChild(sheet);
      }),
      showCtxMenu: (x, y, items) => { ctxMenus.push(items); }, bindMenuButton: (button, items) => { button._menuItems = items; }, makeDraggable: () => {}, openModal: () => {}, closeModal: () => {},
      setModalDismissHandler: (element, handler) => { element.dismiss = handler; },
      hasOpenModal: () => false, stripFpMark: (s) => String(s || '').replace(/\[NB-FP [^\]]+\]/, '').trim(),
      applyAccelTitles: () => {}, PLATFORM: platform },
    './overlay-manager.js': { openOverlay: () => {}, closeOverlay: () => {}, closeAllOverlays: () => {}, closeOverlayGroup: () => {}, isOverlayOpen: () => false },
    './hosts.js': { escapeHtml: (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;') },
    // SVG 图标注册表:vm 桩给最小实现(占位 svg 串),测试只断言结构不断言图形
    '../shared/icons.js': { icon: (name) => `<svg data-icon="${name}"></svg>`, ICON_NAMES: ['stub'] },
    '../shared/menu-spec.js': { ctxSections },
    // 历史填入 / 常用命令执行走 feedTrusted(可信输入,与 AI 命令块同一条发送路径)
    './terminal.js': {
      writeSessionInput: write, feedTrusted: trusted,
      reconnectSession: async (sessionId) => { calls.push({ channel: 'terminal:reconnect', payload: { sessionId } }); return true; },
      openTerminalPane: async (tabId) => { calls.push({ channel: 'terminal:openTerminalPane', payload: { tabId } }); return {}; },
    },
    // file-transfer.js 由 e2e 覆盖真实链路;单测里用记录型桩,断言任务注册发生过
    './file-transfer.js': {
      registerUploadTask: ({ names }) => {
        calls.push({ channel: 'task:registerUpload', payload: { names } });
        return { taskId: 'up-stub', isCancelled: () => false, cancelRest: () => {}, mark: () => {}, finish: () => {} };
      },
      registerDownloadTask: ({ name }) => {
        calls.push({ channel: 'task:registerDownload', payload: { name } });
        return { taskId: 'dl-stub', done: () => {}, failed: () => {}, cancelled: () => {} };
      },
      registerTreeDownloadTask: ({ names, localRoot }) => {
        calls.push({ channel: 'task:registerTreeDownload', payload: { names, localRoot } });
        return { taskId: 'dt-stub', isCancelled: () => false, itemDone: () => {}, finish: () => {}, failed: () => {}, cancelled: () => {} };
      },
      revealLocalPath: async (path) => { calls.push({ channel: 'task:reveal', payload: { path } }); return true; },
      openLocalPath: async (path) => { calls.push({ channel: 'task:open', payload: { path } }); return true; },
      taskProgressFromEvent: () => false,
      wasRecentDrag: () => false,
      submitCopyTask: async (params) => { calls.push({ channel: 'task:submitCopy', payload: params }); return {}; },
    },
    './interaction.js': { popupPosition: () => ({ left: 100, top: 200 }) },
    './commands.js': { refreshCommandStates: () => {} },
    // tools.js 引 monitor.js 的收藏助手;桩记录调用并回"已收藏",点亮态断言用它驱动
    './monitor.js': {
      addSnippetFromCmd: async (cmd) => { calls.push({ channel: 'snippet:addFromCmd', payload: { cmd } }); return true; },
      isSnippetCmd: (cmd) => cmd === 'echo favorited',
    },
    './snippets.js': {
      addSnippetFromCmd: async (cmd) => { calls.push({ channel: 'snippet:addFromCmd', payload: { cmd } }); return true; },
      isSnippetCmd: (cmd) => cmd === 'echo favorited',
      snippetNameFor: (cmd) => String(cmd).slice(0, 16),
    },
    '../shared/host-util.js': {
      PROVIDER_LABEL: { tencent: '腾讯云', aliyun: '阿里云' },
      DEFAULT_GROUP: '我的主机',
      escapeHtml: (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'),
      groupOf: (h) => h.group || (h.cloud ? ({ tencent: '腾讯云', aliyun: '阿里云' }[h.cloud.provider] || h.cloud.provider) : '') || '我的主机',
      hostAddressLabel: (h) => (h?.username ? `${h.username}@${h.host}:${h.port}` : `${h.host}:${h.port}`),
    },
    // 显示格式是纯函数,用真实实现
    '../shared/format.js': { ...format },
    // 常用命令 {{变量}} 解析器同样是纯函数,单测用真实实现
    '../shared/snippet-vars.js': { ...snippetVars },
    // SVG 图标注册表:sftp.js/file-transfer.js 动态拼图标,单测只要 svg 串存在
    '../shared/icons.js': { icon: (name) => `<svg data-icon="${name}"></svg>` },
    '../shared/menu-spec.js': { ctxSections },
    // sftp.js 右键菜单标签用 accelOf 渲染快捷键提示;单测断言不涉及具体键位
    './keymap.js': { accelOf: () => '⌘A', matchAction: () => false, accelSpec: (s) => s },
    // sftp.js 引 remote-editor.js(双击优先内置编辑器);测试只关心 sftp 侧路由
    './remote-editor.js': {
      openRemoteEditor: async () => ({ status: 'opened' }),
    },
    // file-transfer.js 引 sftp.js 的窗格查找;任务中心单测用不到,给空实现
    './sftp.js': {
      findFilePane: () => null, filePaneFromEl: () => null,
      paneSession: () => null, refreshFilePanesFor: () => {},
    },
  };
  const srcRoot = new URL('../../src/', import.meta.url);
  const srcPath = decodeURIComponent(srcRoot.pathname);
  const relOf = (url) => {
    const p = decodeURIComponent(new URL(url).pathname);
    return p.startsWith(srcPath) ? path.posix.join('src', path.posix.relative(srcPath, p)) : null;
  };
  const stubMap = new Map();
  for (const [spec, values] of Object.entries(imports)) {
    const key = spec.startsWith('.') ? path.posix.normalize(path.posix.join('src/modules', spec)) : spec;
    stubMap.set(key, values);
  }
  const stubCache = new Map();
  const getStub = async (key) => {
    if (!stubCache.has(key)) {
      const values = stubMap.get(key);
      const synthetic = new vm.SyntheticModule(Object.keys(values), function () {
        for (const [name, value] of Object.entries(values)) this.setExport(name, value);
      }, { context });
      await synthetic.link(() => {});
      await synthetic.evaluate();
      stubCache.set(key, synthetic);
    }
    return stubCache.get(key);
  };
  const loaded = new Map();
  const resolveImport = async (specifier, parentUrl) => {
    const resolved = new URL(specifier, parentUrl);
    const key = relOf(resolved);
    if (key && stubMap.has(key)) return getStub(key);
    assert.ok(key, `Unexpected external import ${specifier}`);
    return loadRepoModule(resolved);
  };
  function loadRepoModule(url) {
    const key = relOf(url);
    if (loaded.has(key)) return loaded.get(key);
    const pending = (async () => {
      const mod = new vm.SourceTextModule(await readFile(url, 'utf8'), {
        context,
        identifier: key,
        importModuleDynamically: (specifier) => resolveImport(specifier, url),
      });
      await mod.link((specifier) => resolveImport(specifier, url));
      await mod.evaluate();
      return mod;
    })();
    loaded.set(key, pending);
    return pending;
  }
  const module = await loadRepoModule(new URL(`../../src/modules/${moduleName}.js`, import.meta.url));
  // sftp/state.js 通过注册表回调解耦 terminal.js（不再动态 import terminal.js），
  // 单测直接加载 sftp 门面时显式注入 terminal 桩回调。
  if (typeof module.namespace.bindFileActions === 'function') {
    module.namespace.bindFileActions({
      reconnectSession: imports['./terminal.js'].reconnectSession,
      openTerminalPane: imports['./terminal.js'].openTerminalPane,
    });
  }
  const ElementClass = Element;
  const connect = (id, cwd = '/') => {
    const session = { sessionId: id, status: 'connected', host: { id, name: id, username: 'u', host: id, port: 22 }, lastFileDir: cwd, tabId: 'tab-' + id };
    state.sessions.set(id, session);
    state.activeId = id;
    // 每个会话一个标签(与真实模型一致:一个标签 = 一台主机;分屏同属一个标签)
    if (!state.tabs.has(session.tabId)) {
      state.tabs.set(session.tabId, { id: session.tabId, el: new Element(), panes: new Map(), layout: null, activePaneId: null, zoomPaneId: null, sessionId: id });
    }
    return session;
  };
  /// 建一个文件分屏(浏览状态直接长在窗格对象上;el 为桩 Element,
  /// querySelector 按选择器自动建子元素,渲染断言读这些桩)
  const mkPane = (sessionId, { cwd = null, entries = [], hist = cwd ? [cwd] : [], loading = false, stale = false } = {}) => {
    const tab = state.tabs.get('tab-' + sessionId)
      || state.tabs.get([...state.tabs.keys()][0]);
    assert.ok(tab, `tab for session ${sessionId}`);
    const pane = {
      id: 'fp-' + (++state.paneSeq),
      kind: 'file',
      el: new Element(),
      tabId: tab.id,
      ...module.namespace.createFilePaneState(),
    };
    Object.assign(pane, { cwd, entries, hist, histIdx: hist.length - 1, loading, stale, lastSessionId: sessionId });
    tab.panes.set(pane.id, pane);
    tab.activePaneId = pane.id;
    return pane;
  };
  return { module: module.namespace, state, $, calls, events, connect, mkPane, document, toasts, ctxMenus, Element: ElementClass };
}

export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
