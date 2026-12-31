// UX Issue #4 回归测试：文件分屏首帧同步「加载中…」、断链/关格竞态取消、重连不闪旧列表与滚动保护、r.path 缓存键。
// Run: node --experimental-vm-modules --test tests/sftp-pane-loading.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDom, loadModule } from './helpers/vm-module-loader.mjs';

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function attachSftpDom(document) {
  const paneEl = document.createElement('div');
  paneEl.className = 'term-pane file-pane';

  const toolbar = document.createElement('div');
  toolbar.className = 'file-toolbar';
  const mkBtn = (cls) => {
    const b = document.createElement('button');
    b.className = `btn icon ${cls}`;
    toolbar.appendChild(b);
    return b;
  };
  const back = mkBtn('fp-back');
  const fwd = mkBtn('fp-forward');
  const up = mkBtn('fp-up');
  const refresh = mkBtn('fp-refresh');
  const star = mkBtn('fp-bookmark');
  paneEl.appendChild(toolbar);

  const mkdirRow = document.createElement('div');
  mkdirRow.className = 'fp-input-row fp-mkdir-row hidden';
  const chmodRow = document.createElement('div');
  chmodRow.className = 'fp-input-row fp-chmod-row hidden';
  paneEl.appendChild(mkdirRow);
  paneEl.appendChild(chmodRow);

  const pathEl = document.createElement('input');
  pathEl.className = 'file-path';
  paneEl.appendChild(pathEl);

  const staleBar = document.createElement('div');
  staleBar.className = 'file-stale-bar hidden';
  const staleText = document.createElement('span');
  staleText.className = 'file-stale-text';
  const reconnectBtn = document.createElement('button');
  reconnectBtn.className = 'btn fp-reconnect';
  staleBar.appendChild(staleText);
  staleBar.appendChild(reconnectBtn);
  paneEl.appendChild(staleBar);

  const listEl = document.createElement('div');
  listEl.className = 'file-list';
  paneEl.appendChild(listEl);

  document.body.appendChild(paneEl);
  return { paneEl, back, fwd, up, refresh, star, pathEl, staleBar, listEl };
}

async function createSftpEnv(apiHandler) {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const calls = [];
  const toasts = [];
  const state = {
    tabs: new Map(),
    sessions: new Map(),
    activeId: 's1',
  };

  const stubs = {
    'src/modules/core.js': {
      $: (sel) => document.querySelector(sel),
      api: async (channel, payload) => {
        calls.push({ channel, payload });
        return apiHandler(channel, payload);
      },
      applyAccelTitles() {},
      bindMenuButton() {},
      closeModal() {},
      copyText: async () => true,
      openModal() {},
      PLATFORM: 'linux',
      showCtxMenu() {},
      state,
      toast: (msg, type) => toasts.push({ msg, type }),
    },
    'src/shared/icons.js': { icon: (name) => `<svg data-icon="${name}"></svg>` },
    'src/shared/format.js': { fmtDateTime: () => '', fmtMtime: () => '12:00', fmtSize: (n) => `${n}B` },
    'src/modules/keymap.js': { accelOf: () => '' },
    'src/shared/menu-spec.js': { ctxSections: (s) => s },
    'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
    'src/shared/sftp-error.js': { isUncertainSftpError: () => false },
    'src/modules/sftp/bookmarks.js': {
      bookmarkMenuItems: () => [],
      isBookmarked: () => false,
      renderFileBookmarks: async () => {},
      toggleBookmark: async () => {},
    },
  };

  const sftpState = await loadModule('src/modules/sftp/state.js', { stubs, globals });
  const sftpList = await loadModule('src/modules/sftp/list.js', {
    stubs: { ...stubs, 'src/modules/sftp/state.js': sftpState },
    globals,
  });
  const sftpPane = await loadModule('src/modules/sftp/pane.js', {
    stubs: {
      ...stubs,
      'src/modules/sftp/state.js': sftpState,
      'src/modules/sftp/list.js': sftpList,
    },
    globals,
  });

  const nodes = attachSftpDom(document);
  const session = { sessionId: 's1', tabId: 'tab-1', status: 'connected', host: { id: 'h1', name: 'srv' }, lastFileDir: null, remoteCwd: null };
  state.sessions.set('s1', session);
  const pane = { id: 'pane-1', kind: 'file', el: nodes.paneEl, ...sftpState.createFilePaneState() };
  const tab = { id: 'tab-1', panes: new Map([['pane-1', pane]]) };
  state.tabs.set('tab-1', tab);

  return { dom, state, session, tab, pane, nodes, calls, toasts, sftpPane, sftpList };
}

test('initFilePane: 在 await ssh:probeCwd 之前同步显示「加载中…」并禁用导航，回落 null 时按 r.path 缓存', async () => {
  const probeDef = makeDeferred();
  const listDef = makeDeferred();
  const env = await createSftpEnv((ch) => {
    if (ch === 'ssh:probeCwd') return probeDef.promise;
    if (ch === 'sftp:list') return listDef.promise;
    return {};
  });

  const p = env.sftpPane.initFilePane(env.pane);

  // 同步断言：尚未 resolve ssh:probeCwd，界面必须已呈现「加载中…」且导航与路径栏已禁用
  assert.equal(env.pane.loading, true);
  assert.equal(env.nodes.listEl.innerHTML, '<div class="file-empty">加载中…</div>');
  assert.equal(env.nodes.back.disabled, true);
  assert.equal(env.nodes.fwd.disabled, true);
  assert.equal(env.nodes.up.disabled, true);
  assert.equal(env.nodes.pathEl.disabled, true);

  // probeCwd 返回空（回落家目录 path: null）
  probeDef.resolve({ cwd: null });
  await new Promise((r) => setImmediate(r));
  assert.equal(env.calls.filter((c) => c.channel === 'sftp:list').length, 1);
  assert.equal(env.calls.find((c) => c.channel === 'sftp:list').payload.path, null);
  assert.equal(env.nodes.listEl.innerHTML, '<div class="file-empty">加载中…</div>');

  listDef.resolve({ path: '/home/ops', entries: [{ name: 'notes.txt', dir: false, size: 42 }] });
  await p;

  assert.equal(env.pane.loading, false);
  assert.equal(env.pane.cwd, '/home/ops');
  assert.equal(env.nodes.pathEl.disabled, false);
  assert.equal(env.nodes.pathEl.value, '/home/ops');
  assert.equal(env.pane.dirCache.has(null), false, '不得用 null 作为 dirCache 键');
  assert.equal(env.pane.dirCache.has('/home/ops'), true, '必须按服务端解析后的 r.path 写入缓存');
  assert.equal(env.nodes.listEl.querySelectorAll('.file-row[data-name]').length, 1);
});

test('initFilePane: probeCwd 在途时断开连接，立即取消加载并标 stale，迟到响应不得发 sftp:list', async () => {
  const probeDef = makeDeferred();
  const env = await createSftpEnv((ch) => {
    if (ch === 'ssh:probeCwd') return probeDef.promise;
    return { path: '/home/ops', entries: [] };
  });

  const p = env.sftpPane.initFilePane(env.pane);
  assert.equal(env.pane.loading, true);
  assert.equal(env.nodes.listEl.innerHTML, '<div class="file-empty">加载中…</div>');

  // 断链触发 syncFilePanesForTab
  env.session.status = 'disconnected';
  env.sftpPane.syncFilePanesForTab(env.tab);

  assert.equal(env.pane.loading, false);
  assert.equal(env.pane.stale, true);
  assert.equal(env.nodes.staleBar.classList.contains('hidden'), false);

  // 迟到的 probeCwd 返回后必须静默丢弃，不再发起 sftp:list
  probeDef.resolve({ cwd: '/home/ops' });
  await p;
  assert.equal(env.calls.filter((c) => c.channel === 'sftp:list').length, 0);
  assert.equal(env.pane.stale, true);
  assert.equal(env.pane.loading, false);
});

test('initFilePane: probeCwd 在途时窗格被关闭移除，迟到响应安全中止且复位 loading', async () => {
  const probeDef = makeDeferred();
  const env = await createSftpEnv((ch) => {
    if (ch === 'ssh:probeCwd') return probeDef.promise;
    return { path: '/home/ops', entries: [] };
  });

  const p = env.sftpPane.initFilePane(env.pane);
  assert.equal(env.pane.loading, true);

  // 窗格从 tab 移除
  env.tab.panes.delete(env.pane.id);
  probeDef.resolve({ cwd: '/home/ops' });
  await p;

  assert.equal(env.pane.loading, false);
  assert.equal(env.calls.filter((c) => c.channel === 'sftp:list').length, 0);
});

test('syncFilePanesForTab: 重连恢复已有 cwd 时立即保持「加载中…」不闪旧列表，完成后还原滚动位置', async () => {
  let listDef = null;
  const env = await createSftpEnv((ch) => {
    if (ch === 'sftp:list') {
      listDef = makeDeferred();
      return listDef.promise;
    }
    return {};
  });

  // 预置已浏览目录与非零滚动位置
  const initialLoad = env.sftpPane.loadFileDir(env.pane, '/var/log');
  listDef.resolve({ path: '/var/log', entries: [{ name: 'old.log', dir: false, size: 10 }] });
  await initialLoad;
  env.nodes.listEl.scrollTop = 240;

  // 模拟断链
  env.session.status = 'disconnected';
  env.sftpPane.syncFilePanesForTab(env.tab);
  assert.equal(env.pane.stale, true);

  // 重连恢复：不得调用二次 renderFilePane 把「加载中…」冲回旧列表，且 pathEl 保持可聚焦不踢焦点
  env.session.status = 'connected';
  env.sftpPane.syncFilePanesForTab(env.tab);

  assert.equal(env.pane.stale, false);
  assert.equal(env.pane.loading, true);
  assert.equal(env.nodes.staleBar.classList.contains('hidden'), true);
  assert.equal(env.nodes.listEl.innerHTML, '<div class="file-empty">加载中…</div>');
  assert.equal(env.nodes.pathEl.disabled, false, '已有 cwd 刷新/重连时保持 pathEl 启用不踢焦点');
  assert.equal(env.pane._listScrollTop, 240, '清空行前已保底真实 scrollTop');

  // 再次渲染（例如外部状态同步）仍不得覆写「加载中…」或丢失滚动记录
  env.sftpList.renderFilePane(env.pane);
  assert.equal(env.nodes.listEl.innerHTML, '<div class="file-empty">加载中…</div>');
  assert.equal(env.pane._listScrollTop, 240);

  // 完成后恢复滚动位置
  listDef.resolve({ path: '/var/log', entries: [{ name: 'fresh.log', dir: false, size: 20 }] });
  await new Promise((r) => setImmediate(r));
  assert.equal(env.pane.loading, false);
  assert.equal(env.nodes.listEl.scrollTop, 240);
  assert.equal(env.nodes.listEl.querySelector('.file-row[data-name]')?.dataset.name, 'fresh.log');
});

test('syncFilePanesForTab: !cwd && !lastFileDir 重连恢复自动调用 initFilePane；初始化在途重入不重复请求', async () => {
  const probeDef = makeDeferred();
  const listDef = makeDeferred();
  const env = await createSftpEnv((ch) => {
    if (ch === 'ssh:probeCwd') return probeDef.promise;
    if (ch === 'sftp:list') return listDef.promise;
    return {};
  });

  // 初始尚未加载过目录即处于断链 stale 态
  env.pane.stale = true;
  env.pane.cwd = null;
  env.session.lastFileDir = null;

  // 重连恢复：应走 initFilePane 并立即显示「加载中…」
  env.sftpPane.syncFilePanesForTab(env.tab);
  assert.equal(env.pane.stale, false);
  assert.equal(env.pane.loading, true);
  assert.equal(env.nodes.listEl.innerHTML, '<div class="file-empty">加载中…</div>');
  assert.equal(env.calls.filter((c) => c.channel === 'ssh:probeCwd').length, 1);

  // 同标签另一会话再触发 syncFilePanesForTab：loading 中不得重复发起 probeCwd 或清空「加载中…」
  env.sftpPane.syncFilePanesForTab(env.tab);
  assert.equal(env.calls.filter((c) => c.channel === 'ssh:probeCwd').length, 1);
  assert.equal(env.nodes.listEl.innerHTML, '<div class="file-empty">加载中…</div>');

  // fileNavUp / fileRefresh 在 loading 期间被防重入守卫拦截
  env.sftpPane.fileNavUp(env.pane);
  env.sftpPane.fileRefresh(env.pane);
  assert.equal(env.calls.filter((c) => c.channel === 'sftp:list').length, 0);

  probeDef.resolve({ cwd: '/srv' });
  await new Promise((r) => setImmediate(r));
  listDef.resolve({ path: '/srv', entries: [] });
  await new Promise((r) => setImmediate(r));
  assert.equal(env.pane.cwd, '/srv');
  assert.equal(env.pane.loading, false);
});

test('syncFilePanesForTab: 断链无条件失效在途后台 SWR 刷新，迟到回包不得清空 stale 或抑制重连强刷', async () => {
  const listDefs = [];
  const env = await createSftpEnv((ch) => {
    if (ch === 'sftp:list') {
      const d = makeDeferred();
      listDefs.push(d);
      return d.promise;
    }
    return {};
  });

  // 预置一个已过期的目录缓存，触发 stale-while-revalidate 后台刷新（pane.loading === false）
  env.pane.dirCache.set('/etc', {
    entries: [{ name: 'cached.conf', dir: false, size: 12 }],
    at: Date.now() - 60000,
  });
  const ok = await env.sftpPane.loadFileDir(env.pane, '/etc');
  assert.equal(ok, true);
  assert.equal(env.pane.loading, false, '缓存命中时前台不置 loading');
  assert.equal(listDefs.length, 1, '过期缓存应触发 1 次后台 SWR sftp:list');

  // 后台刷新在途时断链：syncFilePanesForTab 必须无条件递增 reqGen 使其失效
  env.session.status = 'disconnected';
  env.sftpPane.syncFilePanesForTab(env.tab);
  assert.equal(env.pane.stale, true);

  // 迟到的后台刷新回包到达：必须被丢弃，绝不可把 pane.stale 清回 false
  listDefs[0].resolve({ path: '/etc', entries: [{ name: 'stale-bg.conf', dir: false, size: 99 }] });
  await new Promise((r) => setImmediate(r));
  assert.equal(env.pane.stale, true, '断链后迟到的后台 SWR 回包不得清空 stale');
  assert.equal(env.pane.entries[0]?.name, 'cached.conf', '迟到回包不得覆写当前列表');

  // 重连恢复：因 stale 保持 true，必须触发强制 sftp:list 并立即显示「加载中…」
  env.session.status = 'connected';
  env.sftpPane.syncFilePanesForTab(env.tab);
  assert.equal(listDefs.length, 2, '重连后必须发起新的强制 sftp:list');
  assert.equal(env.pane.loading, true);
  assert.equal(env.nodes.listEl.innerHTML, '<div class="file-empty">加载中…</div>');

  listDefs[1].resolve({ path: '/etc', entries: [{ name: 'fresh.conf', dir: false, size: 100 }] });
  await new Promise((r) => setImmediate(r));
  assert.equal(env.pane.loading, false);
  assert.equal(env.pane.entries[0]?.name, 'fresh.conf');
});
