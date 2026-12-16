// Focused in-memory module tests. No SSH, network, downloads or real file operations.
// Run: node --experimental-vm-modules --test e2e/file-tools.unit.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import * as format from '../src/shared/format.js';
import * as snippetVars from '../src/shared/snippet-vars.js';
import { ctxSections } from '../src/shared/menu-spec.js';

class Element {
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

async function harness(moduleName, { invoke = async () => [], write = async () => true, confirm = async () => true, trusted = async () => ({ ok: true }), platform = 'linux' } = {}) {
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
  const srcRoot = new URL('../src/', import.meta.url);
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
  const module = await loadRepoModule(new URL(`../src/modules/${moduleName}.js`, import.meta.url));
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

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('directory switch keeps committed cwd until success; loading pane rejects destructive ops', async () => {
  const list = deferred();
  const h = await harness('sftp', { invoke: (channel) => channel === 'sftp:list' ? list.promise : [] });
  h.connect('a', '/old-a');
  const pane = h.mkPane('a', { cwd: '/old-a' });
  const target = h.module.paneSnapshot(pane);
  assert.equal(target.sessionId, 'a');
  // 目录切换成功提交前,浏览状态不被半途清空,破坏性操作禁用
  const loading = h.module.loadFileDir(pane, '/new-a');
  await Promise.resolve();
  assert.equal(pane.cwd, '/old-a', '旧目录保留到新目录提交');
  assert.equal(h.module.isFilePaneCurrent(target), false, '加载中禁用破坏性操作');
  list.reject(new Error('denied'));
  assert.equal(await loading, false);
  assert.equal(pane.cwd, '/old-a', '失败后保留原目录');
  assert.equal(h.module.isFilePaneCurrent(h.module.paneSnapshot(pane)), true, '失败回退后原目录仍可用');
});

test('out-of-order listings commit to the latest transaction only (per pane)', async () => {
  const requests = [];
  const h = await harness('sftp', { invoke: (channel) => {
    if (channel !== 'sftp:list') return [];
    const request = deferred(); requests.push(request); return request.promise;
  } });
  h.connect('a', '/');
  const pane = h.mkPane('a', { cwd: '/' });
  const first = h.module.loadFileDir(pane, '/first');
  const second = h.module.loadFileDir(pane, '/second');
  requests[1].resolve({ path: '/second', entries: [] });
  assert.equal(await second, true);
  requests[0].resolve({ path: '/first', entries: [] });
  assert.equal(await first, false);
  assert.equal(pane.cwd, '/second');
});

test('failed history navigation rolls back the cursor and preserves committed directory', async () => {
  const h = await harness('sftp', { invoke: async (channel) => {
    if (channel === 'sftp:list') throw new Error('missing');
    return [];
  } });
  h.connect('a', '/two');
  const pane = h.mkPane('a', { cwd: '/two', hist: ['/one', '/two'] });
  assert.equal(await h.module.fileNavBack(pane), false);
  assert.equal(pane.histIdx, 1);
  assert.equal(pane.cwd, '/two');
});

test('upload queue freezes paths, session and cwd across awaits and serializes queues', async () => {
  const gate = deferred();
  let uploads = 0;
  const h = await harness('sftp', { invoke: async (channel) => {
    if (channel === 'sftp:upload') { if (++uploads === 1) await gate.promise; return { remotePath: '/dest/result', skipped: false }; }
    return [];
  } });
  h.connect('a', '/dest-a');
  h.connect('b', '/dest-b');
  const paneA = h.mkPane('a', { cwd: '/dest-a' });
  const paths = ['/local/one', '/local/two'];
  const targetA = h.module.paneSnapshot(paneA);
  assert.equal(targetA.sessionId, 'a');
  const first = h.module.uploadLocalPaths(paths, targetA);
  paths[1] = '/mutated';
  await Promise.resolve();
  // 第二个队列固定到另一台主机的分屏:队列互不串目标(分屏各属各标签)
  const paneB = h.mkPane('b', { cwd: '/dest-b' });
  const second = h.module.uploadLocalPaths(['/local/three'], h.module.paneSnapshot(paneB));
  gate.resolve();
  await first;
  await second;
  const sent = h.calls.filter((c) => c.channel === 'sftp:upload').map((c) => c.payload);
  assert.deepEqual(sent.map((p) => [p.sessionId, p.remoteDir, p.localPath, p.conflictPolicy]), [
    ['a', '/dest-a', '/local/one', 'error'], ['a', '/dest-a', '/local/two', 'error'], ['b', '/dest-b', '/local/three', 'error'],
  ]);
  // 两个目标分屏都仍然有效:各刷新一次,且刷新只落在自己的目标上
  const refreshed = h.calls.filter((c) => c.channel === 'sftp:list');
  assert.deepEqual(refreshed.map((c) => [c.payload.sessionId, c.payload.path]), [['a', '/dest-a'], ['b', '/dest-b']]);
  // 每个队列都注册了任务中心条目
  assert.equal(h.calls.filter((c) => c.channel === 'task:registerUpload').length, 2);
});

test('upload conflicts offer explicit overwrite/rename/skip and cancel the remaining snapshot queue', async () => {
  for (const policy of ['skip', 'overwrite', 'rename', 'cancel']) {
    const h = await harness('sftp', { invoke: async (channel, payload) => {
      if (channel !== 'sftp:upload') return [];
      if (payload.conflictPolicy === 'error') return { conflict: true, remotePath: '/dest/a' };
      return { skipped: payload.conflictPolicy === 'skip', remotePath: '/dest/a' };
    } });
    h.connect('a', '/dest');
    const pane = h.mkPane('a', { cwd: '/dest' });
    const upload = h.module.uploadLocalPaths(['/local/one', '/local/two'], h.module.paneSnapshot(pane));
    for (let i = 0; i < 20 && !h.document.body.children.length; i++) await Promise.resolve();
    const sheet = h.document.body.children[0];
    assert.ok(sheet, `sheet created for ${policy}`);
    const buttons = sheet.querySelector('.modal-foot').children;
    assert.equal(buttons[0].dataset.policy, 'skip');
    sheet.querySelector('input').checked = true;
    // 决策期间连接其它主机不能改投目标(快照固定 sessionId/cwd)
    h.connect('b', '/other');
    await buttons.find((b) => b.dataset.policy === policy).fire('click');
    const results = await upload;
    const calls = h.calls.filter((c) => c.channel === 'sftp:upload');
    assert.ok(calls.every((c) => c.payload.sessionId === 'a' && c.payload.remoteDir === '/dest'));
    if (policy === 'cancel') {
      assert.equal(calls.length, 1);
      assert.ok(results.every((r) => r.cancelled));
    } else {
      assert.deepEqual(calls.map((c) => c.payload.conflictPolicy), ['error', policy, policy]);
      assert.equal(results.length, 2);
      assert.equal(results[0].skipped, policy === 'skip');
    }
  }
});

test('delete confirmation resolves transport from the pane, not from global focus', async () => {
  const confirmation = deferred();
  const h = await harness('sftp', { confirm: () => confirmation.promise, invoke: async () => ({ skipped: false }) });
  h.connect('a', '/original');
  h.connect('b', '/unrelated');
  const pane = h.mkPane('a', { cwd: '/original' });
  // 活动会话是 b,但分屏在 a 的标签里:通道解析必须落回 a(同标签回退)
  const remove = h.module.removeEntry({ name: 'delete.txt', dir: false }, pane);
  confirmation.resolve(true);
  await remove;
  const deleted = h.calls.find((c) => c.channel === 'sftp:remove').payload;
  assert.equal(deleted.sessionId, 'a');
  assert.equal(deleted.path, '/original/delete.txt');
});

test('rename integration rejects switched targets and traversal names', async () => {
  const h = await harness('sftp');
  h.connect('a', '/original');
  const pane = h.mkPane('a', { cwd: '/original' });
  h.module.startRename({ name: 'source' }, pane);
  await assert.rejects(h.module.commitFileRename('../escape', pane), /名称/);
  // 分屏切换目录后,针对旧目录的重命名必须拒绝(目标快照失效)
  pane.cwd = '/other';
  await assert.rejects(h.module.commitFileRename('new', pane), /目录已切换/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.module.validEntryName('a\\b'), false);
  assert.equal(h.module.validEntryName('a\0b'), false);
});

test('panes of the same session are isolated viewports: concurrent listings commit to their own pane only', async () => {
  const requests = [];
  const h = await harness('sftp', { invoke: (channel) => {
    if (channel !== 'sftp:list') return [];
    const request = deferred(); requests.push(request); return request.promise;
  } });
  h.connect('a', '/a-dir');
  const pa = h.mkPane('a', { cwd: '/a-dir' });
  const pb = h.mkPane('a', { cwd: '/a-dir' });
  // 同标签内两个文件分屏并发列目录,响应乱序:各自提交到自己的窗格
  const la = h.module.loadFileDir(pa, '/x');
  const lb = h.module.loadFileDir(pb, '/y');
  assert.equal(requests.length, 2);
  requests[1].resolve({ path: '/y', entries: [{ name: 'b-file', dir: false, size: 1 }] });
  requests[0].resolve({ path: '/x', entries: [{ name: 'a-file', dir: false, size: 2 }] });
  assert.equal(await la, true);
  assert.equal(await lb, true);
  assert.deepEqual(pa.entries.map((e) => e.name), ['a-file']);
  assert.deepEqual(pb.entries.map((e) => e.name), ['b-file']);
  assert.equal(pa.cwd, '/x');
  assert.equal(pb.cwd, '/y');
});

test('browse state lives on the pane: navigating one pane never touches another; lastFileDir tracks the session', async () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const h = await harness('sftp', { invoke: async (channel, payload) => {
    if (channel === 'sftp:list') return { path: payload.path, entries: [] };
    return [];
  } });
  const s = h.connect('a', '/a-dir');
  const pa = h.mkPane('a', { cwd: '/a-dir', hist: ['/', '/a-dir'] });
  const pb = h.mkPane('a', { cwd: '/a-dir' });
  // 在 pa 上导航:pb 的浏览状态不受影响(状态长在窗格上)
  await h.module.loadFileDir(pa, '/a-dir/child');
  await tick();
  assert.equal(pa.cwd, '/a-dir/child');
  assert.equal(pb.cwd, '/a-dir');
  assert.deepEqual(pb.hist, ['/a-dir']);
  // 会话记忆目录由提交写入(新开分屏的初始目录来源)
  assert.equal(s.lastFileDir, '/a-dir/child');
});

test('progress events route to the matching pane and never leak across panes', async () => {
  const h = await harness('sftp', { invoke: async () => ({ path: '/', entries: [] }) });
  h.connect('a', '/da');
  h.connect('b', '/db');
  const pa = h.mkPane('a', { cwd: '/da' });
  const pb = h.mkPane('b', { cwd: '/db' });
  h.module.routeProgress({ sessionId: 'a', op: 'upload', name: 'f.bin', remoteDir: '/da', pct: 42 });
  // 底部状态栏已移除:进度写入窗格数据 statusText,不再渲染 DOM
  const statusOf = (pane) => pane.statusText;
  assert.equal(statusOf(pa), '上传 f.bin 42%');
  assert.equal(statusOf(pb), '');
  // 目录不匹配(pb 正看着 /db)的进度不写入
  h.module.routeProgress({ sessionId: 'b', op: 'upload', name: 'x', remoteDir: '/elsewhere', pct: 10 });
  assert.equal(statusOf(pb), '');
});

test('all sessions of a tab down -> pane grays out; any session back -> auto refresh', async () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const h = await harness('sftp', { invoke: async (channel, payload) => {
    if (channel === 'sftp:list') return { path: payload.path, entries: [{ name: 'rebuilt', dir: false, size: 1 }] };
    return [];
  } });
  const s = h.connect('a', '/dir');
  const pane = h.mkPane('a', { cwd: '/dir' });
  const tab = h.state.tabs.get('tab-a');
  // 标签内会话断开(手动断开路径也走 syncFilePanesForSession)
  s.status = 'disconnected';
  h.module.syncFilePanesForSession('a');
  assert.equal(pane.stale, true);
  assert.match(pane.statusText, /已断开/);
  // 重连:清灰显并按原目录自动刷新
  s.status = 'connected';
  h.module.syncFilePanesForSession('a');
  await tick();
  assert.equal(pane.stale, false);
  assert.equal(pane.cwd, '/dir');
  assert.deepEqual(pane.entries.map((e) => e.name), ['rebuilt']);
});

test('task terminal state refreshes only panes still browsing the target dir', async () => {
  const requests = [];
  const h = await harness('sftp', { invoke: (channel, payload) => {
    if (channel !== 'sftp:list') return [];
    const request = deferred(); requests.push(request); return request.promise;
  } });
  h.connect('a', '/same');
  const pSame = h.mkPane('a', { cwd: '/same' });
  const pOther = h.mkPane('a', { cwd: '/other' });
  h.module.refreshFilePanesFor('a', '/same');
  // 只有仍在浏览目标目录的分屏被刷新
  assert.equal(requests.length, 1);
  assert.equal(h.calls.find((c) => c.channel === 'sftp:list').payload.path, '/same');
});

// 发送、可用性判定与焦点归还都在 terminal.js 的 submitCommandBlock(见 terminal.test.mjs);
// 这里只断言页面走可信路径、参数正确,失败时把原因告诉用户。
// ▶ 是唯一执行入口(常显);整行点击不再执行,避免远程误触。
test('snippet page executes through the trusted command path and reports why it was declined', async () => {
  const sent = [];
  let result = { ok: false, reason: '目标会话处于只读模式' };
  const h = await harness('snippets', { trusted: async (...args) => { sent.push(args); return result; } });
  h.connect('a');
  h.state.settings.snippets = [{ name: 'snippet', cmd: 'echo safe' }];
  h.module.renderSnippets();
  const row = h.$('#snippet-list').children[0];
  await row.fire('click');
  assert.equal(sent.length, 0, 'row click is not an execute affordance any more');
  await row.querySelector('.s-exec').fire('click');
  assert.deepEqual(h.toasts, [['目标会话处于只读模式', 'error']], 'declined input surfaces the reason');
  result = { ok: true };
  await row.querySelector('.s-exec').fire('click');
  assert.equal(h.toasts.length, 1);
  // 选项对象建在 vm 上下文里(另一套原型),按 JSON 比较
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [['echo safe', { execute: true }], ['echo safe', { execute: true }]]);
  assert.equal(h.calls.length, 0, 'no direct ssh:write bypass');
});

// 行内编辑:✏ 展开(同时只允许一行)、Enter 保存、Esc 取消、空值不发保存请求
test('snippet inline edit commits through settings:save and Esc discards', async () => {
  const h = await harness('snippets', { invoke: async (channel, payload) => (channel === 'settings:save' ? payload : []) });
  h.state.settings.snippets = [{ name: 'old', cmd: 'df -h' }];
  h.module.renderSnippets();
  const row = h.$('#snippet-list').children[0];
  await row.querySelector('.s-edit').fire('click');
  const editor = h.$('#snippet-list').children[0];
  // 编辑态以 .s-edit-name 输入框预填为标志(桩不解析 innerHTML,以值区分展示/编辑态)
  const name = editor.querySelector('.s-edit-name');
  const cmd = editor.querySelector('.s-edit-cmd');
  assert.equal(name.value, 'old');
  assert.equal(cmd.value, 'df -h');
  // 空名称不发保存请求
  name.value = '  ';
  await editor.querySelector('.s-save').fire('click');
  assert.equal(h.calls.some((c) => c.channel === 'settings:save'), false, 'empty name is rejected locally');
  assert.deepEqual(h.toasts.at(-1), ['请填写名称和命令', 'error']);
  // Esc 取消:回到展示态且不改数据
  name.value = 'x'; cmd.value = 'y';
  await cmd.fire('keydown', { key: 'Escape', preventDefault() {}, isComposing: false });
  const shown = h.$('#snippet-list').children[0];
  assert.equal(shown.querySelector('.s-name').textContent, 'old', 'Esc restores the display row');
  assert.equal(h.state.settings.snippets[0].name, 'old');
  // 再次进入编辑,Enter 保存生效
  await shown.querySelector('.s-edit').fire('click');
  const editor2 = h.$('#snippet-list').children[0];
  editor2.querySelector('.s-edit-name').value = '磁盘';
  editor2.querySelector('.s-edit-cmd').value = 'df -hT';
  await editor2.querySelector('.s-edit-cmd').fire('keydown', { key: 'Enter', preventDefault() {}, isComposing: false });
  const saved = h.calls.find((c) => c.channel === 'settings:save');
  assert.deepEqual(JSON.parse(JSON.stringify(saved.payload.snippets)), [{ name: '磁盘', cmd: 'df -hT' }]);
  assert.equal(h.$('#snippet-list').children[0].querySelector('.s-name').textContent, '磁盘', 'row re-renders with new values');
});

// 收藏自历史:去重(命令相同不重复添加)、默认名截 16 字符、重名自动 (N) 后缀
test('favorite from history dedupes by command and suffixes colliding names', async () => {
  const h = await harness('snippets', { invoke: async (channel, payload) => (channel === 'settings:save' ? payload : []) });
  h.state.settings.snippets = [{ name: 'df -h', cmd: 'df --human-readable' }];
  // 命令相同:提示已收藏,不新增
  assert.equal(await h.module.addSnippetFromCmd('df --human-readable'), false);
  assert.deepEqual(h.toasts.at(-1), ['该命令已在常用命令中', 'info']);
  assert.equal(h.state.settings.snippets.length, 1);
  // 长命令:名称取前 16 字符 + …
  assert.equal(h.module.snippetNameFor('systemctl restart nginx now'), 'systemctl restar…');
  // 名称与现有条目撞车:追加 (2);两条长命令截出同一名称 → 再撞再递增
  await h.module.addSnippetFromCmd('df -h');
  await h.module.addSnippetFromCmd('systemctl restart nginx-one');
  await h.module.addSnippetFromCmd('systemctl restart nginx-two');
  assert.deepEqual(
    JSON.parse(JSON.stringify(h.state.settings.snippets.map((s) => s.name))),
    ['df -h', 'df -h(2)', 'systemctl restar…', 'systemctl restar…(2)'],
  );
  assert.equal(h.state.settings.snippets[1].cmd, 'df -h');
  assert.equal(h.calls.filter((c) => c.channel === 'settings:save').length, 3, 'each favorite persists once');
});

test('history page fills the terminal through the trusted path without Enter and reports failures', async () => {
  const sent = [];
  let result = { ok: false, reason: '目标会话未连接' };
  const h = await harness('tools', { invoke: async () => [{ cmd: 'echo history', host: 'a' }], trusted: async (...args) => { sent.push(args); return result; } });
  h.connect('a');
  await h.module.renderHistory('');
  const row = h.$('#hist-list').children[0];
  await row.fire('click');
  assert.deepEqual(h.toasts, [['目标会话未连接', 'error']]);
  result = { ok: true };
  await row.fire('click');
  assert.equal(h.toasts.length, 1);
  assert.deepEqual(sent, [['echo history'], ['echo history']], 'fill only: no execute option, no Enter');
  assert.equal(h.calls.some((c) => c.channel === 'ssh:write'), false);
});

// ★ 收藏接线:已收藏命令点亮,点击委托 addSnippetFromCmd 并原地点亮(不整列表重渲染)
test('history rows expose a favorite star that delegates to the snippet helper', async () => {
  const h = await harness('tools', { invoke: async () => [
    { cmd: 'echo favorited', host: 'a' },
    { cmd: 'echo fresh', host: 'b' },
  ] });
  await h.module.renderHistory('');
  const rows = h.$('#hist-list').children;
  const known = rows[0].querySelector('.h-fav');
  assert.equal(known.classes.has('active'), true, 'already-favorited command lights up');
  assert.equal(known.title, '已在常用命令中');
  assert.equal(rows[1].querySelector('.h-fav').title, '收藏为常用命令');
  // 点击 ★ 走收藏助手,行本身的填入语义不受影响(桩 fire 不冒泡,行点击独立)
  await rows[1].querySelector('.h-fav').fire('click', { stopPropagation() {}, target: rows[1].querySelector('.h-fav') });
  assert.deepEqual(h.calls.filter((c) => c.channel === 'snippet:addFromCmd').map((c) => c.payload.cmd), ['echo fresh']);
  assert.equal(rows[1].querySelector('.h-fav').classes.has('active'), true, 'row lights up in place after favoriting');
  assert.equal(rows[1].querySelector('.h-fav').title, '已在常用命令中');
});

test('batch detail and exported results retain output and explicitly flag backend truncation', async () => {
  const h = await harness('tools');
  const output = '<unsafe>\n' + 'x'.repeat(5000) + '\n';
  const result = { hostId: 'a', output, error: 'oops [NB-FP key|old|new]', truncated: true, originalChars: 9999, code: 2 };
  const detail = h.module.batchResultText(result);
  assert.ok(detail.includes(output));
  assert.match(detail, /已截断/);
  assert.match(detail, /9999/);
  assert.ok(!detail.includes('[NB-FP'));
  const exported = JSON.parse(h.module.serializeBatchResults([result]));
  assert.equal(exported[0].output, output);
  assert.equal(exported[0].code, 2);
  assert.equal(exported[0].truncated, true);
  const bytes = h.module.batchResultText({ ...result, originalBytes: 12345, retainedBytes: 5009, originalChars: 5009 });
  assert.match(bytes, /原始 12345 字节/);
  assert.ok(!bytes.includes('原始 5009 字符'), 'retained char count is not claimed as original');
});

test('batch snapshots form values, filters unrelated progress, deduplicates and reconciles final results', async () => {
  const response = deferred();
  const h = await harness('tools', { invoke: (channel) => channel === 'batch:exec' ? response.promise : [] });
  h.state.hosts.push(
    { id: 'a', name: 'alpha', username: 'root', host: '10.0.0.1', port: 22 },
    { id: 'b', name: 'beta', username: 'root', host: '10.0.0.2', port: 22 },
  );
  h.module.batchChecked.add('a');
  h.module.batchChecked.add('b');
  h.$('#batch-cmd').value = 'snapshot command';
  h.$('#batch-timeout').value = '12';
  h.$('#batch-parallel').value = '2';
  const running = h.module.runBatch();
  h.$('#batch-cmd').value = 'changed';
  h.module.batchChecked.clear();
  const payload = h.calls.find((c) => c.channel === 'batch:exec').payload;
  assert.equal(payload.command, 'snapshot command');
  assert.equal(payload.timeoutMs, 12000);
  assert.deepEqual([...payload.hostIds], ['a', 'b']);
  const event = h.events.get('batch:progress');
  event({ requestId: 'other', hostId: 'a', ok: true });
  event({ requestId: payload.requestId, hostId: 'unrelated', ok: true });
  assert.equal(h.module.batchResults.size, 0);
  event({ requestId: payload.requestId, hostId: 'a', ok: true, output: 'progress' });
  event({ requestId: payload.requestId, hostId: 'a', ok: true, output: 'duplicate' });
  assert.equal(h.module.batchResults.size, 1);
  response.resolve([{ requestId: payload.requestId, hostId: 'a', ok: true, output: 'authoritative' }, { requestId: payload.requestId, hostId: 'b', ok: false, cancelled: true }]);
  await running;
  assert.equal(h.module.batchResults.size, 2);
  assert.equal(h.module.batchResults.get('a').output, 'authoritative');
  assert.match(h.$('#batch-status').textContent, /1 成功 \/ 0 失败 \/ 1 取消/);
  assert.equal(h.events.has('batch:progress'), false);
});

test('forward runtime state shows actual ephemeral address, treats stopped objects as stopped', async () => {
  const h = await harness('tools');
  const rule = { bindHost: 'localhost', bindPort: 0, type: 'D' };
  const actual = h.module.forwardRuntimeView(rule, { running: true, bindHost: '::1', port: 45678 });
  assert.equal(actual.address, '[::1]:45678');
  assert.equal(actual.running, true);
  assert.equal(h.module.forwardRuntimeView(rule, { running: false }).running, false);
  assert.match(h.module.forwardRuntimeView(rule, true).address, /实际端口未知/);
});

test('multi-select: OS-strict Mod/Cmd click, shift range, append range and refresh intersection', async () => {
  const h = await harness('sftp', { invoke: async (channel, payload) => {
    if (channel === 'sftp:list') return { path: payload.path, entries: payload.path === '/d' ? [{ name: 'a.txt', dir: false, size: 1 }, { name: 'b.txt', dir: false, size: 2 }, { name: 'c', dir: true, size: 0 }] : [{ name: 'a.txt', dir: false, size: 1 }, { name: 'c', dir: true, size: 0 }] };
    return [];
  } });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d', hist: ['/d'], entries: [{ name: 'a.txt', dir: false, size: 1 }, { name: 'b.txt', dir: false, size: 2 }, { name: 'c', dir: true, size: 0 }] });
  // 单击 = 单选,锚点更新
  h.module.selectEntries(pane, pane.entries[0], 0, {});
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['a.txt']));
  // Linux 上 Win/⌘(metaKey) 不触发多选;只有 ctrlKey 才是 OS 修饰键
  h.module.selectEntries(pane, pane.entries[2], 2, { metaKey: true });
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['c']), 'Linux 忽略 metaKey');
  h.module.selectEntries(pane, pane.entries[0], 0, { ctrlKey: true });
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['c', 'a.txt']));
  // Ctrl 点已选项 = 取消该选中
  h.module.selectEntries(pane, pane.entries[0], 0, { ctrlKey: true });
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['c']));
  // Shift 从锚点(0)到 1 = 区间 [a.txt, b.txt],Ctrl+Shift 追加区间
  h.module.selectEntries(pane, pane.entries[1], 1, { shiftKey: true });
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['a.txt', 'b.txt']));
  h.module.selectEntries(pane, pane.entries[0], 0, { ctrlKey: true });
  h.module.selectEntries(pane, pane.entries[1], 1, { shiftKey: true, ctrlKey: true });
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['b.txt', 'a.txt']));
  // 无修饰单击重置单选并把锚点移到该项;再 Shift 即从新锚点取区间
  h.module.selectEntries(pane, pane.entries[0], 0, {});
  h.module.selectEntries(pane, pane.entries[1], 1, { shiftKey: true });
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['a.txt', 'b.txt']));
  // Esc / 点空白走 clearFileSelection 清空并复位锚点/游标
  h.module.clearFileSelection(pane);
  assert.equal(pane.selectedNames.length, 0);
  assert.equal(pane.anchorIdx, null);
  assert.equal(pane.cursorIdx, null);
  // 全选 + 刷新交集:目录响应里没有 b.txt,选中集收缩
  h.module.selectAllEntries(pane);
  assert.equal(pane.selectedNames.length, 3);
  await h.module.loadFileDir(pane, '/other');
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['a.txt', 'c']));
});

test('multi-select: macOS only honors Cmd(metaKey) and ignores Ctrl', async () => {
  const h = await harness('sftp', { platform: 'darwin', invoke: async () => [] });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  pane.entries = [{ name: 'a.txt' }, { name: 'b.txt' }, { name: 'c' }];
  h.module.selectEntries(pane, pane.entries[0], 0, {});
  h.module.selectEntries(pane, pane.entries[2], 2, { ctrlKey: true });
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['c']), 'macOS 忽略 ctrlKey');
  h.module.selectEntries(pane, pane.entries[0], 0, { metaKey: true });
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['c', 'a.txt']));
});

test('keyboard selection: arrows move, Shift+arrow extends from anchor, no wrap out of range', async () => {
  const h = await harness('sftp', { invoke: async () => [] });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  pane.entries = [{ name: 'a.txt' }, { name: 'b.txt' }, { name: 'c.txt' }];
  h.module.clearFileSelection(pane);
  // 无选中按 ↓ = 第一项
  h.module.moveFileSelection(pane, 1, false);
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['a.txt']));
  assert.equal(pane.cursorIdx, 0);
  assert.equal(pane.anchorIdx, 0);
  // ↓ 移动单选
  h.module.moveFileSelection(pane, 1, false);
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['b.txt']));
  // Shift+↓ 从锚点(1)扩到 2
  h.module.moveFileSelection(pane, 1, true);
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['b.txt', 'c.txt']));
  // 越界不滚出列表
  h.module.moveFileSelection(pane, 1, true);
  assert.equal(pane.cursorIdx, 2);
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['b.txt', 'c.txt']));
  // Shift+↑ 收回
  h.module.moveFileSelection(pane, -1, true);
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['b.txt']));
  // ↑ 到 0 后继续 ↑ 停在第一项
  h.module.moveFileSelection(pane, -1, false);
  h.module.moveFileSelection(pane, -1, false);
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['a.txt']));
  assert.equal(pane.cursorIdx, 0);
});

test('select-all returns focus to .file-list so Escape clears the selection', async () => {
  const entries = [{ name: 'a.txt', dir: false, size: 1 }, { name: 'b.txt', dir: false, size: 2 }];
  const h = await harness('sftp', { invoke: async (channel, payload) => channel === 'sftp:list' ? { path: payload.path, entries } : [] });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  h.module.buildFilePane(pane);
  await h.module.loadFileDir(pane, '/d');
  const box = pane.el.querySelector('.file-list');
  const btn = pane.el.querySelector('.fp-selectall');
  box.focused = false;
  btn.click();
  assert.equal(JSON.stringify(pane.selectedNames), JSON.stringify(['a.txt', 'b.txt']));
  assert.equal(box.focused, true, '全选按钮点击后焦点必须回到 .file-list');
  assert.deepEqual({ ...box.focusOpts }, { preventScroll: true });
  await box.fire('keydown', {
    key: 'Escape', defaultPrevented: false, isComposing: false,
    preventDefault() {}, stopPropagation() {},
  });
  assert.equal(pane.selectedNames.length, 0, 'Esc 必须清空全选');
  assert.equal(pane.anchorIdx, null);
  assert.equal(pane.cursorIdx, null);
  // 再点一次(已全选→清空)仍把焦点留在列表
  btn.click();
  assert.equal(pane.selectedNames.length, 2);
  btn.click();
  assert.equal(pane.selectedNames.length, 0);
  assert.equal(box.focused, true);
  // 右键菜单「全选文件」同样交回焦点
  pane.selectedNames = ['a.txt', 'b.txt'];
  h.module.openFileCtxMenu(10, 10, entries[0], pane);
  const menu = h.ctxMenus.at(-1);
  const item = menu.find((x) => x && typeof x === 'object' && x.label === '全选文件');
  assert.ok(item, '多选组态菜单应含「全选文件」');
  pane.selectedNames = [];
  box.focused = false;
  item.run();
  assert.equal(pane.selectedNames.length, 2);
  assert.equal(box.focused, true, '右键全选后焦点必须回到 .file-list');
});

test('同目录重绘保住 .file-list 滚动位置:选中/后台刷新不回顶部,换目录才归零', async () => {
  const entries = Array.from({ length: 34 }, (_, i) => ({ name: `f${String(i).padStart(2, '0')}.txt`, dir: false, size: i }));
  const h = await harness('sftp', { invoke: async (channel, payload) => (channel === 'sftp:list' ? { path: payload.path, entries } : []) });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  const box = pane.el.querySelector('.file-list');
  const rows = () => box.children.filter((c) => c.classes.has('file-row') && typeof c.dataset.name === 'string');
  await h.module.loadFileDir(pane, '/d');
  assert.equal(rows().length, entries.length);

  box.scrollTop = 240;
  const firstRow = rows()[0];
  // 单击 / ⌘ 多选 / Shift 区间只增量切 selected,不重建行节点:v0.14 验收里
  // 「滚到中段单击一下跳回顶部」的根因就是这里走了整格重建。
  h.module.selectEntries(pane, pane.entries[5], 5, {});
  assert.equal(box.scrollTop, 240, '单击后滚动位置不变');
  assert.equal(rows()[0], firstRow, '选中不该重建行节点');
  assert.equal(JSON.stringify(rows().filter((r) => r.classes.has('selected')).map((r) => r.dataset.name)), JSON.stringify(['f05.txt']));
  h.module.selectAllEntries(pane);
  assert.equal(box.scrollTop, 240, '全选后滚动位置不变');
  assert.equal(rows().filter((r) => r.classes.has('selected')).length, entries.length);
  h.module.clearFileSelection(pane);
  assert.equal(box.scrollTop, 240, '清空选中后滚动位置不变');
  assert.equal(rows().filter((r) => r.classes.has('selected')).length, 0);

  // 同目录强制刷新(刷新按钮/写操作后):写占位符会清空行,重绘后仍要还原
  box.scrollTop = 240;
  await h.module.loadFileDir(pane, '/d', { force: true });
  assert.equal(box.scrollTop, 240, '同目录刷新后滚动位置还原');
  // 切到别的目录才归零
  await h.module.loadFileDir(pane, '/other');
  assert.equal(box.scrollTop, 0, '换目录应回到顶部');
});

test('SFTP .fp-more 宽/窄屏互斥:菜单项与可见工具栏按钮交集严格为 0', async () => {
  const h = await harness('sftp', { invoke: async () => [] });
  h.connect('a', '/w');
  const pane = h.mkPane('a', { cwd: '/w', entries: [{ name: 'one.txt' }] });
  h.module.buildFilePane(pane);
  const more = pane.el.elements.get('.fp-more');
  assert.ok(more && typeof more._menuItems === 'function', '.fp-more 必须绑定 ⋯ 菜单构建器');
  const menuLabels = () => plain(more._menuItems().filter((item) => item !== '-').map((item) => item.label.replace(/…$/, '')));
  const plain = (value) => JSON.parse(JSON.stringify(value));
  // 工具栏里与 ⋯ 菜单同语义的三颗低频按钮;折叠与否由 getClientRects() 决定(与生产代码一致)
  const toolbar = [['.fp-forward', '前进'], ['.fp-mkdir', '新建文件夹'], ['.fp-selectall', '全选']];
  const visibleLabels = () => toolbar
    .filter(([sel]) => pane.el.elements.get(sel).getClientRects().length) 
    .map(([, label]) => label);
  const overlap = (menu, visible) => menu.filter((label) => visible.includes(label));
  // 宽屏:工具栏全展开 → 无可折叠项,⋯ 菜单为空(按钮由容器查询自动隐藏)
  assert.deepEqual(menuLabels(), [], '宽屏 ⋯ 不得留空菜单项');
  assert.deepEqual(visibleLabels(), ['前进', '新建文件夹', '全选']);
  assert.deepEqual(overlap(menuLabels(), visibleLabels()), []);
  // 窄屏:低频按钮被折进 ⋯ → 菜单只补齐这三项(已移除「反选」),仍与可见按钮零交集
  for (const [sel] of toolbar) pane.el.elements.get(sel).visible = false;
  assert.deepEqual(menuLabels(), ['前进', '新建文件夹', '全选'], '窄屏 ⋯ 补齐折叠项');
  for (const [sel] of toolbar) {
    assert.equal(pane.el.elements.get(sel).getClientRects().length, 0, `${sel} 窄屏必须折叠`);
  }
  assert.deepEqual(visibleLabels(), []);
  assert.deepEqual(overlap(menuLabels(), visibleLabels()), []);
  // 全选态:同一位置的文案切换为「全不选」,仍不与可见按钮重叠
  pane.selectedNames = pane.entries.map((entry) => entry.name);
  assert.ok(menuLabels().includes('全不选'), '已全选时 ⋯ 内该项显示「全不选」');
  pane.selectedNames = [];
});

test('file list: sticky header, perms column and non-blocking statMeta backfill of ctime/owner', async () => {
  const meta = deferred();
  const entries = [
    { name: 'a.txt', dir: false, size: 1536, mtime: 1700000000000, mode: 0o100644, perms: '-rw-r--r--' },
    { name: 'docs', dir: true, size: 0, mtime: 1700000000000, mode: 0o040755, perms: 'drwxr-xr-x' },
  ];
  const h = await harness('sftp', { invoke: async (channel, payload) => {
    if (channel === 'sftp:list') return { path: payload.path, entries };
    if (channel === 'sftp:statMeta') return meta.promise;
    return [];
  } });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  await h.module.loadFileDir(pane, '/d');
  assert.equal(pane.cwd, '/d', '首屏不等待 statMeta 即可提交目录');
  const box = pane.el.querySelector('.file-list');
  const head = box.children.find((c) => c.classes.has('file-head'));
  assert.ok(head, '列表必须有表头');
  assert.match(head.innerHTML, /名称/);
  assert.match(head.innerHTML, /权限/);
  assert.match(head.innerHTML, /大小/);
  assert.match(head.innerHTML, /创建时间/);
  assert.match(head.innerHTML, /修改时间/);
  const rows = box.children.filter((c) => c.classes.has('file-row') && typeof c.dataset.name === 'string');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelector('.f-perm').textContent, '-rw-r--r--');
  assert.equal(rows[1].querySelector('.f-perm').textContent, 'drwxr-xr-x');
  assert.equal(rows[0].querySelector('.f-ctime').textContent, '—', '未回填前创建时间显示 —');
  assert.match(rows[0].title, /权限 -rw-r--r-- \(0644\)/);
  assert.match(rows[0].title, /属主 —/);
  assert.match(rows[0].title, /创建时间 —/);
  assert.match(rows[0].title, /修改时间 /);
  assert.match(rows[1].title, /权限 drwxr-xr-x \(0755\)/);
  const metaCall = h.calls.find((c) => c.channel === 'sftp:statMeta');
  assert.ok(metaCall, '应异步发起批量 statMeta');
  assert.equal(metaCall.payload.sessionId, 'a');
  assert.deepEqual(metaCall.payload.paths, ['/d/a.txt', '/d/docs']);
  meta.resolve({ entries: [
    { path: '/d/a.txt', btime: 1600000000000, owner: 'alice:staff' },
    { path: '/d/docs', btime: null, owner: 'root:root' },
  ] });
  await new Promise((r) => setTimeout(r, 0));
  assert.notEqual(rows[0].querySelector('.f-ctime').textContent, '—', '创建时间应回填');
  assert.match(rows[0].title, /属主 alice:staff/);
  assert.match(rows[0].title, /创建时间 /);
  assert.equal(rows[1].querySelector('.f-ctime').textContent, '—', 'btime=0/null 仍显示 —');
  assert.match(rows[1].title, /属主 root:root/);
});

test('file list: statMeta failure/unsupported degrades to — without toast or blocking', async () => {
  const h = await harness('sftp', { invoke: async (channel, payload) => {
    if (channel === 'sftp:list') return { path: payload.path, entries: [{ name: 'a.txt', dir: false, size: 1, mtime: 1, mode: 0o100644, perms: '-rw-r--r--' }] };
    if (channel === 'sftp:statMeta') throw new Error('exec not allowed');
    return [];
  } });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  await h.module.loadFileDir(pane, '/d');
  await new Promise((r) => setTimeout(r, 0));
  const box = pane.el.querySelector('.file-list');
  const row = box.children.find((c) => c.classes.has('file-row') && c.dataset.name === 'a.txt');
  assert.equal(row.querySelector('.f-ctime').textContent, '—');
  assert.match(row.title, /属主 —/);
  assert.equal(h.toasts.length, 0, '元信息降级不得弹错');
});

test('viewDirSize: folder only, in-place 计算中…, cached by cwd+name, toast exact bytes', async () => {
  const req = deferred();
  const dir = { name: 'docs', dir: true, size: 0, mtime: 1, mode: 0o040755, perms: 'drwxr-xr-x' };
  const file = { name: 'a.txt', dir: false, size: 12, mtime: 1, mode: 0o100644, perms: '-rw-r--r--' };
  const h = await harness('sftp', { invoke: async (channel, payload) => {
    if (channel === 'sftp:list') return { path: '/d', entries: [dir, file] };
    if (channel === 'sftp:statMeta') return { entries: [] };
    if (channel === 'sftp:dirSize') return req.promise;
    return [];
  } });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  await h.module.loadFileDir(pane, '/d');
  const box = pane.el.querySelector('.file-list');
  const rowOf = (name) => box.children.find((c) => c.classes.has('file-row') && c.dataset.name === name);
  assert.equal(rowOf('docs').querySelector('.f-size').textContent, '', '文件夹未计算前大小为空');
  const pending = h.module.viewDirSize(dir, pane);
  assert.equal(rowOf('docs').querySelector('.f-size').textContent, '计算中…');
  const sizeCall = h.calls.find((c) => c.channel === 'sftp:dirSize');
  assert.ok(sizeCall);
  assert.equal(sizeCall.payload.sessionId, 'a');
  assert.equal(sizeCall.payload.path, '/d/docs');
  req.resolve({ bytes: 123456789 });
  assert.equal(await pending, 123456789);
  assert.equal(rowOf('docs').querySelector('.f-size').textContent, format.fmtSize(123456789));
  assert.match(rowOf('docs').title, /123456789 字节/);
  assert.ok(h.toasts.some(([msg, kind]) => msg.includes('123456789') && msg.includes('字节') && kind === 'success'));
  // 第二次直接用 cwd+name 缓存,不再发 dirSize 请求
  const before = h.calls.filter((c) => c.channel === 'sftp:dirSize').length;
  await h.module.viewDirSize(dir, pane);
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:dirSize').length, before);
  // 普通文件不走目录大小
  assert.equal(await h.module.viewDirSize(file, pane), null);
});

test('context menu: 查看大小 only for folder targets (single or multi all-folders), no 反选 anywhere', async () => {
  const entries = [
    { name: 'docs', dir: true, size: 0, mode: 0o040755, perms: 'drwxr-xr-x' },
    { name: 'src', dir: true, size: 0, mode: 0o040755, perms: 'drwxr-xr-x' },
    { name: 'a.txt', dir: false, size: 12, mode: 0o100644, perms: '-rw-r--r--' },
  ];
  const h = await harness('sftp', { invoke: async (channel, payload) => {
    if (channel === 'sftp:list') return { path: '/d', entries };
    if (channel === 'sftp:statMeta') return { entries: [] };
    return [];
  } });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  await h.module.loadFileDir(pane, '/d');
  const labelsOf = (menu) => menu.filter((x) => typeof x === 'object').map((x) => x.label);
  // 普通文件:无「查看大小」
  h.module.selectEntries(pane, entries[2], 2, {});
  h.module.openFileCtxMenu(10, 10, entries[2], pane);
  let labels = labelsOf(h.ctxMenus.at(-1));
  assert.ok(!labels.includes('查看大小'), '普通文件不显示查看大小');
  assert.ok(labels.includes('权限…'));
  // 单个文件夹:显示「查看大小」
  h.module.selectEntries(pane, entries[0], 0, {});
  h.module.openFileCtxMenu(10, 10, entries[0], pane);
  labels = labelsOf(h.ctxMenus.at(-1));
  assert.ok(labels.includes('查看大小'), '文件夹显示查看大小');
  // 多选纯文件夹(含右键目标):显示带数量的「查看大小」
  pane.selectedNames = ['docs', 'src'];
  h.module.openFileCtxMenu(10, 10, entries[1], pane);
  labels = labelsOf(h.ctxMenus.at(-1));
  assert.ok(labels.includes('查看大小(2 项)'));
  // 多选混合(文件夹+文件):不显示
  pane.selectedNames = ['docs', 'a.txt'];
  h.module.openFileCtxMenu(10, 10, entries[0], pane);
  labels = labelsOf(h.ctxMenus.at(-1));
  assert.ok(!labels.some((l) => l.startsWith('查看大小')));
  // 全菜单均无「反选」
  for (const menu of h.ctxMenus) assert.ok(!labelsOf(menu).includes('反选'));
});

test('multi-download routes single files to save dialog and batches to folder picker', async () => {
  const pickDir = deferred();
  const h = await harness('sftp', { invoke: async (channel, payload) => {
    if (channel === 'dialog:saveFile') return '/tmp/saved-single.bin';
    if (channel === 'dialog:pickDirectory') return pickDir.promise;
    if (channel === 'sftp:download') return { localPath: payload.localPath };
    if (channel === 'sftp:downloadTree') return { done: 2, skipped: 1, failed: 0, cancelled: false };
    return [];
  } });
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  // 单文件 → 旧链路(sftp:download),不弹目录选择
  await h.module.downloadEntry({ name: 'a.txt', dir: false }, pane);
  assert.ok(h.calls.some((c) => c.channel === 'sftp:download' && c.payload.remotePath === '/d/a.txt'));
  assert.ok(!h.calls.some((c) => c.channel === 'sftp:downloadTree'));
  // 多选(含目录) → 目录选择 + downloadTree 逐项;任务中心注册了批量条目
  Object.assign(pane, { selectedNames: ['a.txt', 'c'], entries: [{ name: 'a.txt', dir: false, size: 1 }, { name: 'c', dir: true, size: 0 }] });
  const batch = h.module.downloadEntry(null, pane);
  pickDir.resolve('/tmp/dl-root');
  await batch;
  const trees = h.calls.filter((c) => c.channel === 'sftp:downloadTree');
  assert.deepEqual(trees.map((c) => c.payload.remotePath), ['/d/a.txt', '/d/c']);
  assert.ok(trees.every((c) => c.payload.localPath === '/tmp/dl-root'));
  assert.ok(h.calls.some((c) => c.channel === 'task:registerTreeDownload' && c.payload.names.join() === 'a.txt,c'));
  // 删除也支持多选
  pane.selectedNames = ['a.txt', 'c'];
  const removed = h.module.removeEntry(null, pane);
  await removed;
  const removes = h.calls.filter((c) => c.channel === 'sftp:remove');
  assert.equal(JSON.stringify(removes.map((c) => [c.payload.path, c.payload.isDir])), JSON.stringify([['/d/a.txt', false], ['/d/c', true]]));
});

// 回归:任务中心浮层必须挂在 body 上(fixed 定位),不能留在 #statusbar 里 ——
// #statusbar 有 overflow-y:hidden 且是定位锚,浮层弹到状态栏上方会被整体裁掉,
// 表现为"点击 ⇅ 无反应"。⇅ 按钮宽度也要能容纳"图标+徽标"。
test('task popover re-parents to body, positions on open, toggles with tasks', async () => {
  const h = await harness('file-transfer');
  h.module.bindTransferUi();
  const pop = h.$('#file-task-popover');
  assert.equal(pop.parentElement, h.document.body, '浮层必须移出状态栏挂到 body');
  assert.ok(h.$('#rail-transfers').classes.has('hidden'), '无任务时传输入口隐藏');
  h.module.registerUploadTask({ paneId: 'p1', sessionId: 'host-a', dstDir: '/', names: ['f.txt'] });
  assert.ok(!h.$('#rail-transfers').classes.has('hidden'), '有任务时传输入口显示');
  assert.equal(h.$('#rail-transfer-badge').textContent, '1');
  h.module.toggleTaskPopover(true);
  assert.ok(!pop.classes.has('hidden'), '有任务时浮层可打开');
  assert.equal(pop.style.left, '100px', '打开时按锚点定位');
  assert.equal(pop.style.top, '200px');
  h.module.toggleTaskPopover();
  assert.ok(pop.classes.has('hidden'), '再次点击收起');
  // 再加一个任务徽标计数 +1;完成后不再计入(徽标=进行中+需注意)
  h.module.toggleTaskPopover(true);
  assert.ok(!pop.classes.has('hidden'));
  const t2 = h.module.registerUploadTask({ paneId: 'p1', sessionId: 'host-a', dstDir: '/', names: ['g.txt'] });
  assert.equal(h.$('#rail-transfer-badge').textContent, '2');
  t2.finish('done');
  assert.equal(h.$('#rail-transfer-badge').textContent, '1');
});

// 任务中心两行布局:行 = [head(dot,label,actions), bar, info]
const taskRow = (h, i = 0) => {
  const row = h.$('#file-task-list').children[i];
  const [head, bar, info] = row.children;
  const [, label, actions] = head.children;
  return { row, label, actions, bar, fill: bar.children[0], info, buttons: () => actions.children.map((b) => b.dataset.action) };
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('task center: single download shows bytes/speed/remaining, then size/duration/place with reveal and open', async () => {
  const h = await harness('file-transfer', { invoke: async (channel, payload) => ({ action: channel, path: payload?.path }) });
  h.module.bindTransferUi();
  const task = h.module.registerDownloadTask({ paneId: 'p1', sessionId: 'host-a', name: 'big.tar', remotePath: '/r/big.tar', localPath: '/Users/me/Downloads/big.tar' });
  const r = taskRow(h);
  assert.deepEqual(r.buttons(), ['cancel']);
  const cancelBtn = r.actions.children[0];
  h.module.taskProgressFromEvent({ taskId: task.taskId, op: 'download', name: 'big.tar', pct: 0, bytes: 0, total: 4 * 1024 * 1024 });
  await sleep(350);
  h.module.taskProgressFromEvent({ taskId: task.taskId, op: 'download', name: 'big.tar', pct: 25, bytes: 1024 * 1024, total: 4 * 1024 * 1024 });
  h.module.toggleTaskPopover(true);
  assert.match(r.info.textContent, /^1\.0 MB \/ 4\.0 MB · [\d.]+ MB\/s · 剩余 /);
  assert.equal(r.fill.dataset.pct, '25%');
  assert.equal(r.fill.style['--pct'], '0.25');
  assert.equal(r.bar.classes.has('is-running'), true);
  assert.equal(r.bar.classes.has('hidden'), false);
  assert.equal(r.actions.children[0], cancelBtn, '进度更新不重建按钮(按下与松开之间换元素会丢点击)');
  task.done();
  assert.deepEqual(r.buttons(), ['reveal', 'open', 'clear']);
  assert.equal(r.bar.classes.has('hidden'), true);
  assert.match(r.info.textContent, /^4\.0 MB · 用时 .+ · \d\d:\d\d 完成 · 位于 Downloads$/);
  assert.match(r.info.title, /本地:\/Users\/me\/Downloads\/big\.tar/);
  await r.actions.children[0].click();
  await r.actions.children[1].click();
  const local = h.calls.filter((c) => c.channel.startsWith('local:'));
  assert.deepEqual(local.map((c) => [c.channel, c.payload.path]), [
    ['local:reveal', '/Users/me/Downloads/big.tar'], ['local:open', '/Users/me/Downloads/big.tar'],
  ]);
  assert.deepEqual({ ...h.module.lastDownloadLocation() }, { path: '/Users/me/Downloads/big.tar', isDir: false });
  await r.actions.children[2].click();
  assert.equal(h.$('#rail-transfers').classes.has('hidden'), true, '清除最后一条后传输入口隐藏');
  assert.deepEqual({ ...h.module.lastDownloadLocation() }, { path: '/Users/me/Downloads/big.tar', isDir: false }, '清除记录不影响最近下载位置');
});

test('task center: clicking a running row never cancels; ⏹ cancels once and then shows pending', async () => {
  const h = await harness('file-transfer');
  h.module.bindTransferUi();
  const up = h.module.registerUploadTask({ paneId: 'p1', sessionId: 'host-a', dstDir: '/srv', names: ['a.txt', 'b.txt'] });
  const r = taskRow(h);
  await r.row.click();
  assert.equal(h.calls.some((c) => c.channel === 'sftp:cancel'), false, '整行点击不再是取消');
  assert.equal(up.isCancelled(), false);
  await r.actions.children[0].click();
  assert.deepEqual(h.calls.filter((c) => c.channel === 'sftp:cancel').map((c) => c.payload.taskId), [up.taskId]);
  assert.equal(up.isCancelled(), true, '上传队列在文件边界停下');
  assert.equal(r.actions.children[0].disabled, true);
  assert.equal(r.info.textContent, '正在取消…');
  await r.actions.children[0].click();
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:cancel').length, 1, '取消只发一次');
});

test('task center: batch download accumulates bytes across downloadTree calls and opens the target folder', async () => {
  const h = await harness('file-transfer');
  h.module.bindTransferUi();
  const task = h.module.registerTreeDownloadTask({ paneId: 'p1', sessionId: 'host-a', names: ['logs', 'conf'], localRoot: '/tmp/dl' });
  const r = taskRow(h);
  h.module.taskProgressFromEvent({ taskId: task.taskId, op: 'download', name: 'logs/a.log', bytes: 300, total: 300, taskBytes: 300, filesDone: 0 });
  task.itemDone({ bytes: 500, done: 2 });
  // 第二次 downloadTree:taskBytes 从 0 重新累计,任务级字节接着前一项
  h.module.taskProgressFromEvent({ taskId: task.taskId, op: 'download', name: 'conf/x.ini', bytes: 100, total: 900, taskBytes: 100, filesDone: 0 });
  h.module.toggleTaskPopover(true);
  assert.match(r.info.textContent, /^已下载 2 个文件 · 600 B · 当前 conf\/x\.ini$/);
  assert.equal(r.bar.classes.has('hidden'), true, '批量任务总量未知,不画进度条');
  task.itemDone({ bytes: 900, done: 1 });
  task.finish('done', { done: 3, skipped: 1, failed: 0 });
  assert.deepEqual(r.buttons(), ['reveal', 'clear']);
  assert.equal(r.actions.children[0].title, '打开文件夹');
  assert.match(r.info.textContent, /^3 个文件 · 跳过 1 · 1\.4 KB · 用时 /);
  await r.actions.children[0].click();
  assert.deepEqual(h.calls.filter((c) => c.channel.startsWith('local:')).map((c) => [c.channel, c.payload.path]), [['local:open', '/tmp/dl']]);
});

/* ---------------- 纯文件分屏断链恢复 / 打开终端入口 ---------------- */

test('纯文件分屏断链:stale 提示条可见且提供重连,恢复后清 stale 并强制刷新目录', async () => {
  const h = await harness('sftp', { invoke: async (channel) => channel === 'sftp:list' ? { path: '/d', entries: [] } : [] });
  const s = h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d', stale: true });
  h.module.buildFilePane(pane);
  const tab = h.state.tabs.get('tab-a');
  s.status = 'disconnected';
  h.module.syncFilePanesForTab(tab);
  assert.equal(pane.stale, true);
  assert.match(pane.staleReason, /连接已断开/);
  assert.equal(pane.statusText, pane.staleReason);
  const bar = pane.el.querySelector('.file-stale-bar');
  const text = pane.el.querySelector('.file-stale-text');
  const btn = pane.el.querySelector('.fp-reconnect');
  assert.equal(bar.classes.has('hidden'), false, 'stale 提示条必须显示');
  assert.equal(text.textContent, pane.staleReason);

  // 点「重连」→ 调用 terminal.js reconnectSession(标签主机会话)
  await btn.fire('click', { preventDefault() {}, stopPropagation() {}, target: btn });
  await new Promise(setImmediate);
  assert.ok(h.calls.some((c) => c.channel === 'terminal:reconnect' && c.payload.sessionId === 'a'));

  // 连上后:解除 stale、提示条隐藏、强制刷新目录
  s.status = 'connected';
  h.module.syncFilePanesForTab(tab);
  assert.equal(pane.stale, false);
  assert.equal(pane.staleReason, '');
  assert.equal(bar.classes.has('hidden'), true);
  await new Promise(setImmediate);
  assert.ok(h.calls.some((c) => c.channel === 'sftp:list' && c.payload.path === '/d' && c.payload.sessionId === 'a'));
});

test('焦点在文件分屏按 Enter 触发重连;输入框/按钮里的 Enter 不劫持', async () => {
  const h = await harness('sftp');
  const s = h.connect('a', '/d');
  s.status = 'disconnected';
  const pane = h.mkPane('a', { cwd: '/d', stale: true });
  h.module.buildFilePane(pane);
  const key = (target) => ({ key: 'Enter', isComposing: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
    target, preventDefault() {}, stopPropagation() {} });

  // 焦点在窗格/文件列表(非交互元素):Enter 重连
  await pane.el.fire('keydown', key({ closest: () => null }));
  await new Promise(setImmediate);
  assert.ok(h.calls.some((c) => c.channel === 'terminal:reconnect' && c.payload.sessionId === 'a'));

  // 焦点在路径输入框或按钮:保留原生 Enter 行为,不触发重连
  const before = h.calls.filter((c) => c.channel === 'terminal:reconnect').length;
  await pane.el.fire('keydown', key({ closest: (sel) => sel.includes('input') ? {} : null }));
  await pane.el.fire('keydown', key({ closest: (sel) => sel.includes('button') ? {} : null }));
  await new Promise(setImmediate);
  assert.equal(h.calls.filter((c) => c.channel === 'terminal:reconnect').length, before);
});

test('纯文件分屏工具栏提供「打开终端」入口;终端窗格存在时移除入口', async () => {
  const h = await harness('sftp');
  h.connect('a', '/d');
  const pane = h.mkPane('a', { cwd: '/d' });
  h.module.buildFilePane(pane);
  const tab = h.state.tabs.get('tab-a');
  h.module.syncFilePaneTerminalEntries(tab);
  const bar = pane.el.querySelector('.file-toolbar');
  const btn = bar.querySelector('.fp-open-terminal');
  assert.ok(btn, '纯文件分屏应出现打开终端按钮');
  assert.match(btn.className, /\bfp-open-terminal\b/);
  assert.equal(btn.title, '打开终端');

  await btn.fire('click', { preventDefault() {}, stopPropagation() {}, target: btn });
  await new Promise(setImmediate);
  assert.ok(h.calls.some((c) => c.channel === 'terminal:openTerminalPane' && c.payload.tabId === 'tab-a'));

  // 终端窗格出现后:入口自动收起
  tab.panes.set('term-1', { id: 'term-1', sessionId: 'a', el: new h.Element() });
  h.module.syncFilePaneTerminalEntries(tab);
  assert.equal(bar.querySelector('.fp-open-terminal'), null);
});

test('SFTP 大目录:DocumentFragment 分批挂载 + Set 选区 O(1) + 事件委托点击/双击/右键一致', async () => {
  const h = await harness('sftp');
  h.connect('big', '/big');
  const entries = Array.from({ length: 2000 }, (_, i) => ({
    name: `f${i}`, dir: i % 10 === 0, size: i, perms: '-rw-r--r--',
    mtime: 1700000000, btime: 1700000000, owner: 'u',
  }));
  const pane = h.mkPane('big', { cwd: '/big', entries });
  const box = pane.el.querySelector('.file-list');
  const mounts = [];
  const append = box.appendChild.bind(box);
  box.appendChild = (child) => { if (child.isFragment) mounts.push(child.children.length); return append(child); };
  h.module.renderFileList(pane);
  const rows = () => box.querySelectorAll('.file-row[data-name]');
  for (let i = 0; i < 100 && rows().length < entries.length; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(rows().length, entries.length, '2000 行全部分批挂载'); assert.ok(mounts.length > 1, '大目录必须分多次 DocumentFragment 挂载');
  assert.ok(mounts.every((n) => n <= 302), `每批不超过 FRAGMENT_BATCH(+表头/..):${mounts.join(',')}`);
  const set = h.module.selectionSet(pane);
  assert.equal(typeof set.has, 'function'); assert.equal(set.size, 0);
  const allRows = rows();
  const row = allRows[5]; const dirRow = allRows[10]; const ctxRow = allRows[6];
  row.closest = (sel) => (sel === '.file-row' ? row : null);
  await box.fire('click', { target: row, metaKey: false, shiftKey: false, ctrlKey: false });
  assert.equal(pane.selectedNames.length, 1, '委托点击走同一套单选逻辑'); assert.equal(pane.selectedNames[0], entries[5].name);
  const selectedSet = h.module.selectionSet(pane);
  assert.equal(selectedSet.size, 1, '选区缓存的 Set 被 O(1) 命中');
  assert.equal(h.module.selectionSet(pane), selectedSet, '未改 selectedNames 时复用同一 Set');
  dirRow.closest = (sel) => (sel === '.file-row' ? dirRow : null);
  await box.fire('dblclick', { target: dirRow });
  for (let i = 0; i < 20 && !h.calls.some((c) => c.channel === 'sftp:list'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(h.calls.some((c) => c.channel === 'sftp:list' && c.payload.path === '/big/f10'), '双击目录走 loadFileDir');
  ctxRow.closest = (sel) => (sel === '.file-row' ? ctxRow : null);
  await box.fire('contextmenu', {
    target: ctxRow, preventDefault() {}, stopPropagation() {}, clientX: 12, clientY: 34,
  });
  assert.equal(h.ctxMenus.length, 1, '容器级 contextmenu 委托打开右键菜单');
});