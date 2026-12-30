// 回归测试：全仓其余 7 个模块 8 处搜索/查找输入框 keydown 的 IME 组合态守卫。
// 每个用例均通过 vm-module-loader 加载真实模块与真实 src/shared/ime.js，
// 同时验证：
//   1. isComposing: true 时不误触发 preventDefault / 提交 / 勾选 / 跳转 / 关闭；
//   2. isComposing: false, keyCode: 229（WebKitGTK 上屏瞬间）与 which: 229 时同样拦截；
//   3. 非组合态（isComposing: false, keyCode: 13/27/32/38/40）下原有行为零回归。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeDom, loadModule } from './helpers/vm-module-loader.mjs';

const noop = () => {};
const fallbackStub = (overrides = {}) => ({ ...overrides, __fallback: () => noop });

const IME_CASES = [
  { label: 'isComposing:true', init: { isComposing: true, keyCode: 0 } },
  { label: 'keyCode:229', init: { isComposing: false, keyCode: 229 } },
  { label: 'which:229', init: { isComposing: false, keyCode: 0, which: 229 } },
];

function keyEvent(dom, key, extra = {}) {
  return new dom.window.KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...extra,
  });
}

function makeAutoDom() {
  const dom = createFakeDom();
  const { document, window } = dom;
  const bySelector = new Map();
  const getEl = (sel) => {
    if (!bySelector.has(sel)) {
      const tag = /input|search/i.test(sel) ? 'input' : 'div';
      const el = document.createElement(tag);
      if (sel.startsWith('#')) el.id = sel.slice(1);
      bySelector.set(sel, el);
    }
    return bySelector.get(sel);
  };
  document.querySelector = (sel) => getEl(sel);
  document.getElementById = (id) => getEl('#' + id);
  document.querySelectorAll = () => [];
  window.nebula = { on: noop, invoke: async () => ({ ok: true }) };
  const globals = {
    ...dom.globals,
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: noop,
  };
  return { dom, document, window, getEl, globals };
}

test('dom-bindings.js: #model-picker-search 与 #term-search-input 均在 IME 态放行、非 IME 态正常响应', async () => {
  const { dom, getEl, globals } = makeAutoDom();
  const calls = {
    move: [],
    toggleFocus: 0,
    confirm: 0,
    termSearch: [],
    termClose: 0,
  };

  const ns = await loadModule('src/modules/entry/dom-bindings.js', {
    stubs: {
      'src/modules/core.js': fallbackStub({
        $: (sel) => getEl(sel),
        api: async () => ({}),
        state: { sessions: new Map(), tabs: new Map(), hosts: [], settings: {} },
      }),
      'src/modules/core/resize-gate.js': fallbackStub({ isLayoutResizing: () => false }),
      'src/modules/overlay-manager.js': fallbackStub(),
      'src/modules/commands.js': fallbackStub(),
      'src/modules/terminal.js': fallbackStub({
        doTermSearch: (back) => { calls.termSearch.push(!!back); },
        closeTermSearch: () => { calls.termClose += 1; },
      }),
      'src/modules/hosts.js': fallbackStub(),
      'src/modules/host-library.js': fallbackStub(),
      'src/modules/transfer.js': fallbackStub(),
      'src/modules/rail-cards.js': fallbackStub(),
      'src/modules/cloud.js': fallbackStub(),
      'src/modules/ai.js': fallbackStub({
        movePickerSelection: (delta) => { calls.move.push(delta); },
        togglePickerFocus: () => { calls.toggleFocus += 1; },
        confirmModelPicker: () => { calls.confirm += 1; },
      }),
      'src/modules/ai/settings-panel.js': fallbackStub(),
      'src/modules/ai-agent-ui.js': fallbackStub(),
      'src/modules/ai-composer.js': fallbackStub(),
      'src/modules/ai-agent-run.js': fallbackStub({ targetMenuHandlers: {} }),
      'src/modules/ai-links.js': fallbackStub(),
      'src/modules/snippets.js': fallbackStub(),
      'src/modules/file-transfer.js': fallbackStub(),
      'src/modules/settings.js': fallbackStub(),
      'src/modules/right-panel.js': fallbackStub(),
      'src/modules/tools.js': fallbackStub(),
      'src/modules/entry/context-menus.js': fallbackStub(),
      'src/modules/entry/command-registry.js': fallbackStub(),
      'src/modules/entry/host-search.js': fallbackStub({ bindHostSearch: () => null }),
    },
    globals,
  });

  ns.bindDomEvents();

  // 1) #model-picker-search
  const modelSearch = getEl('#model-picker-search');
  for (const ime of IME_CASES) {
    for (const key of ['ArrowDown', 'ArrowUp', ' ', 'Enter']) {
      const ev = keyEvent(dom, key, ime.init);
      modelSearch.dispatchEvent(ev);
      assert.equal(ev.defaultPrevented, false, `#model-picker-search ${ime.label} + ${JSON.stringify(key)} 不应 preventDefault`);
    }
  }
  assert.deepEqual(calls.move, []);
  assert.equal(calls.toggleFocus, 0);
  assert.equal(calls.confirm, 0);

  const downEv = keyEvent(dom, 'ArrowDown', { isComposing: false, keyCode: 40 });
  modelSearch.dispatchEvent(downEv);
  assert.equal(downEv.defaultPrevented, true);
  assert.deepEqual(calls.move, [1]);

  const upEv = keyEvent(dom, 'ArrowUp', { isComposing: false, keyCode: 38 });
  modelSearch.dispatchEvent(upEv);
  assert.equal(upEv.defaultPrevented, true);
  assert.deepEqual(calls.move, [1, -1]);

  const spaceEv = keyEvent(dom, ' ', { isComposing: false, keyCode: 32 });
  modelSearch.dispatchEvent(spaceEv);
  assert.equal(spaceEv.defaultPrevented, true);
  assert.equal(calls.toggleFocus, 1);

  const enterEv = keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13 });
  modelSearch.dispatchEvent(enterEv);
  assert.equal(enterEv.defaultPrevented, true);
  assert.equal(calls.confirm, 1);

  // 2) #term-search-input
  const termSearch = getEl('#term-search-input');
  for (const ime of IME_CASES) {
    for (const key of ['Enter', 'Escape']) {
      const ev = keyEvent(dom, key, { ...ime.init, shiftKey: key === 'Enter' });
      termSearch.dispatchEvent(ev);
      assert.equal(ev.defaultPrevented, false, `#term-search-input ${ime.label} + ${key} 不应 preventDefault`);
    }
  }
  assert.deepEqual(calls.termSearch, []);
  assert.equal(calls.termClose, 0);

  const tEnter = keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13, shiftKey: false });
  termSearch.dispatchEvent(tEnter);
  assert.equal(tEnter.defaultPrevented, true);
  assert.deepEqual(calls.termSearch, [false]);

  const tShiftEnter = keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13, shiftKey: true });
  termSearch.dispatchEvent(tShiftEnter);
  assert.equal(tShiftEnter.defaultPrevented, true);
  assert.deepEqual(calls.termSearch, [false, true]);

  const tEsc = keyEvent(dom, 'Escape', { isComposing: false, keyCode: 27 });
  termSearch.dispatchEvent(tEsc);
  assert.equal(tEsc.defaultPrevented, true);
  assert.equal(calls.termClose, 1);
});

test('ipc-listeners.js: #ai-drawer-search 在 IME 态按 Esc 不关闭抽屉，非 IME 态正常关闭', async () => {
  const { dom, getEl, globals } = makeAutoDom();
  const closed = [];

  const ns = await loadModule('src/modules/entry/ipc-listeners.js', {
    stubs: {
      'src/modules/core.js': fallbackStub({
        $: (sel) => getEl(sel),
        hasOpenModal: () => false,
        state: { sessions: new Map(), tabs: new Map(), hosts: [] },
      }),
      'src/modules/interaction.js': fallbackStub({
        isDocumentSelectAll: () => false,
        isEditableTarget: () => false,
      }),
      'src/modules/commands.js': fallbackStub(),
      'src/modules/terminal.js': fallbackStub(),
      'src/modules/ai.js': fallbackStub({
        closeAiDrawer: (opts) => { closed.push(opts); },
      }),
      'src/modules/ai-reference.js': fallbackStub(),
      'src/modules/ai-agent-ui.js': fallbackStub(),
      'src/modules/ai-agent-run.js': fallbackStub(),
      'src/modules/ai-links.js': fallbackStub(),
      'src/modules/monitor.js': fallbackStub(),
      'src/modules/sftp.js': fallbackStub(),
      'src/modules/right-panel.js': fallbackStub({ rightTabShown: () => false }),
      'src/modules/keymap.js': fallbackStub({
        appShortcutOf: () => null,
        digitOf: () => null,
        matchAction: () => false,
      }),
      'src/modules/entry/command-registry.js': fallbackStub(),
    },
    globals,
  });

  ns.bindIpcListeners();

  const drawerSearch = getEl('#ai-drawer-search');
  for (const ime of IME_CASES) {
    const ev = keyEvent(dom, 'Escape', ime.init);
    drawerSearch.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, false, `#ai-drawer-search ${ime.label} + Escape 不应 preventDefault`);
    assert.equal(ev._stop, false, `#ai-drawer-search ${ime.label} + Escape 不应 stopPropagation`);
  }
  assert.deepEqual(closed, []);

  const normalEsc = keyEvent(dom, 'Escape', { isComposing: false, keyCode: 27 });
  drawerSearch.dispatchEvent(normalEsc);
  assert.equal(normalEsc.defaultPrevented, true);
  assert.equal(normalEsc._stop, true);
  assert.deepEqual(JSON.parse(JSON.stringify(closed)), [{ focusToggle: true }]);
});

test('remote-editor.js: #remote-editor-find-input 在 IME 态按 Enter 不跳转查找，非 IME 态正常查找', async () => {
  const { dom, getEl, globals } = makeAutoDom();
  const selections = [];
  let renderFindCalls = 0;

  const ns = await loadModule('src/modules/remote-editor.js', {
    stubs: {
      'src/shared/editor-format.js': {
        LANGUAGES: [{ id: 'plain', label: 'Plain' }],
        detectLanguage: () => 'plain',
        formatDocument: () => ({ ok: false }),
        languageMeta: () => ({ id: 'plain', check: false }),
        offsetOfLineCol: () => 0,
        validateDocument: () => [],
      },
      'src/modules/core.js': {
        $: (sel) => getEl(sel),
        api: async () => ({}),
        askConfirm: async () => true,
        askConflict: async () => ({ policy: 'cancel', applyToAll: false }),
        askPrompt: async () => null,
        closeModal: noop,
        openModal: noop,
        setModalDismissHandler: noop,
        setModalEscapeHandler: noop,
        toast: noop,
      },
      'src/modules/remote-editor/cm-setup.js': {
        bumpFind: noop,
        canRender: false,
        docText: () => 'alpha beta alpha gamma',
        focusEditor: noop,
        loadDocument: noop,
        mountEditor: noop,
        refreshView: noop,
        replaceAllText: noop,
        selectionMain: () => ({ from: 0, to: 0, head: 0 }),
        setEditable: noop,
        setLanguage: noop,
        setSelection: (from, to, scroll) => { selections.push({ from, to, scroll }); },
        showDiagnostics: noop,
      },
      'src/modules/remote-editor/view.js': {
        renderCursor: noop,
        renderFindHits: () => { renderFindCalls += 1; },
        renderLint: noop,
        renderMeta: noop,
        setStatus: noop,
      },
    },
    globals,
  });

  ns.bindRemoteEditor();
  const findInput = getEl('#remote-editor-find-input');
  findInput.value = 'alpha';

  for (const ime of IME_CASES) {
    const ev = keyEvent(dom, 'Enter', ime.init);
    findInput.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, false, `#remote-editor-find-input ${ime.label} + Enter 不应 preventDefault`);
  }
  assert.equal(renderFindCalls, 0);
  assert.deepEqual(selections, []);

  const normalEnter = keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13 });
  findInput.dispatchEvent(normalEnter);
  assert.equal(normalEnter.defaultPrevented, true);
  assert.equal(renderFindCalls, 1);
  assert.deepEqual(selections, [{ from: 0, to: 5, scroll: true }]);

  const shiftEnter = keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13, shiftKey: true });
  findInput.dispatchEvent(shiftEnter);
  assert.equal(shiftEnter.defaultPrevented, true);
  assert.equal(renderFindCalls, 2);
  assert.deepEqual(selections, [
    { from: 0, to: 5, scroll: true },
    { from: 11, to: 16, scroll: true },
  ]);
});

test('terminal/picker.js: .pp-search-input 与快速连接输入框在 IME 态放行、非 IME 态正常交互', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  // picker.js 使用 insertAdjacentHTML / replaceChildren
  const origCreate = document.createElement.bind(document);
  document.createElement = (tag) => {
    const el = origCreate(tag);
    el.insertAdjacentHTML = () => {};
    el.replaceChildren = (...kids) => {
      el.children.length = 0;
      for (const k of kids) el.appendChild(k);
    };
    return el;
  };

  const toasts = [];
  const connectedHosts = [];
  const quickConnects = [];
  const parseCalls = [];
  const hosts = [
    { id: 'h1', name: 'web-01', username: 'root', host: '10.0.0.1', port: 22, hasKey: true },
    { id: 'h2', name: 'db-01', username: 'root', host: '10.0.0.2', port: 22, hasKey: true },
  ];
  const paneEl = document.createElement('div');
  document.body.appendChild(paneEl);
  const tab = {
    id: 'tab-1',
    panes: new Map([['pane-1', { id: 'pane-1', el: paneEl, sessionId: null, kind: 'terminal', pickerRendered: false }]]),
  };
  const state = { activeTabId: 'tab-1', hosts };

  const ns = await loadModule('src/modules/terminal/picker.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        activeTab: () => tab,
        state,
        toast: (msg, type) => toasts.push({ msg, type }),
      },
      'src/shared/icons.js': { icon: (n) => `<svg data-icon="${n}"></svg>` },
      'src/modules/commands.js': { bindCommandButton: noop },
      'src/modules/split-layout-renderer.js': { replaceLayoutContent: noop },
      'src/modules/terminal/hub.js': {
        hub: {
          isDesktopKind: () => false,
          activatePane: noop,
          connectHost: async (id) => { connectedHosts.push(id); return true; },
          quickConnect: async (parsed) => { quickConnects.push(parsed); return true; },
          parseQuickTarget: (val) => {
            parseCalls.push(val);
            if (val === 'root@10.0.0.9:22') return { username: 'root', host: '10.0.0.9', port: 22 };
            return null;
          },
        },
      },
    },
    globals: {
      ...globals,
      requestAnimationFrame: () => 1,
    },
  });

  ns.renderPickers(tab);
  const searchInput = paneEl.querySelector('.pp-search-input');
  const quickInput = paneEl.querySelector('.pp-quick .inp');
  assert.ok(searchInput, '应渲染 .pp-search-input');
  assert.ok(quickInput, '应渲染快速连接输入框');

  // 1) .pp-search-input: IME 态下 ArrowDown / ArrowUp / Enter / Escape 均不触发
  searchInput.value = 'web';
  let blurCalls = 0;
  const origBlur = searchInput.blur.bind(searchInput);
  searchInput.blur = () => { blurCalls += 1; origBlur(); };
  for (const ime of IME_CASES) {
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) {
      const ev = keyEvent(dom, key, ime.init);
      searchInput.dispatchEvent(ev);
      assert.equal(ev.defaultPrevented, false, `.pp-search-input ${ime.label} + ${key} 不应 preventDefault`);
    }
  }
  assert.equal(searchInput.value, 'web', 'IME 态 Escape 不应清空搜索词');
  assert.equal(blurCalls, 0, 'IME 态 Escape 不应 blur');
  assert.deepEqual(connectedHosts, [], 'IME 态 Enter 不应触发连接');
  assert.equal(paneEl.querySelectorAll('.pp-item.active').length, 0, 'IME 态方向键不应改变高亮');

  // 非 IME 态: Escape 先清空搜索词，再按一次 blur
  searchInput.dispatchEvent(keyEvent(dom, 'Escape', { isComposing: false, keyCode: 27 }));
  assert.equal(searchInput.value, '', '非 IME 态首次 Escape 应清空搜索词');
  assert.equal(blurCalls, 0);
  searchInput.dispatchEvent(keyEvent(dom, 'Escape', { isComposing: false, keyCode: 27 }));
  assert.equal(blurCalls, 1, '非 IME 态空框再按 Escape 应 blur');

  // 非 IME 态: ArrowDown 高亮第一项，ArrowDown 高亮第二项，ArrowUp 回到第一项
  const d1 = keyEvent(dom, 'ArrowDown', { isComposing: false, keyCode: 40 });
  searchInput.dispatchEvent(d1);
  assert.equal(d1.defaultPrevented, true);
  const items = paneEl.querySelectorAll('.pp-item');
  assert.equal(items[0].classList.contains('active'), true);

  const d2 = keyEvent(dom, 'ArrowDown', { isComposing: false, keyCode: 40 });
  searchInput.dispatchEvent(d2);
  assert.equal(items[1].classList.contains('active'), true);

  const u1 = keyEvent(dom, 'ArrowUp', { isComposing: false, keyCode: 38 });
  searchInput.dispatchEvent(u1);
  assert.equal(u1.defaultPrevented, true);
  assert.equal(items[0].classList.contains('active'), true);

  // 2) 快速连接输入框: 先测 IME 态不触发，再测非 IME 态触发（在 picker 被关闭前）
  parseCalls.length = 0;
  quickInput.value = 'root@10.0.0.9:22';
  for (const ime of IME_CASES) {
    const ev = keyEvent(dom, 'Enter', ime.init);
    quickInput.dispatchEvent(ev);
  }
  await Promise.resolve();
  assert.deepEqual(parseCalls, [], '快速连接框 IME 态 Enter 不应解析地址');
  assert.deepEqual(quickConnects, [], '快速连接框 IME 态 Enter 不应发起连接');
  assert.deepEqual(toasts, []);

  // 非 IME 态: .pp-search-input Enter 连接高亮主机 h1
  const enterSearch = keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13 });
  searchInput.dispatchEvent(enterSearch);
  await Promise.resolve();
  assert.equal(enterSearch.defaultPrevented, true);
  assert.deepEqual(connectedHosts, ['h1']);

  // 非 IME 态: 快速连接输入框 Enter 触发 parseQuickTarget + quickConnect
  quickInput.dispatchEvent(keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13 }));
  await Promise.resolve();
  assert.deepEqual(parseCalls, ['root@10.0.0.9:22']);
  assert.deepEqual(quickConnects, [{ username: 'root', host: '10.0.0.9', port: 22 }]);
});

test('entry/host-search.js: #host-search 在 IME 态按 Enter 不立即 flush，非 IME 态立即刷新', async () => {
  const dom = createFakeDom();
  dom.document.body.innerHTML = '<input id="host-search" type="text" />';
  let renders = 0;
  const ns = await loadModule('src/modules/entry/host-search.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => dom.document.querySelector(sel) },
      'src/modules/hosts.js': { renderHosts: () => { renders += 1; } },
    },
    globals: dom.globals,
  });

  ns.bindHostSearch();
  const input = dom.document.querySelector('#host-search');

  for (const ime of IME_CASES) {
    const ev = keyEvent(dom, 'Enter', ime.init);
    input.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, false, `#host-search ${ime.label} + Enter 不应 preventDefault`);
  }
  assert.equal(renders, 0);

  const normalEnter = keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13 });
  input.dispatchEvent(normalEnter);
  assert.equal(normalEnter.defaultPrevented, true);
  assert.equal(renders, 1);
});

test('host-library.js: #hl-search 在 IME 态按 Enter 不立即 flush，非 IME 态立即刷新', async () => {
  const dom = createFakeDom();
  dom.document.body.innerHTML = '<div id="modal-host-library"><input id="hl-search" type="text" /></div>';
  let flushCalls = 0;

  const ns = await loadModule('src/modules/host-library.js', {
    stubs: {
      'src/modules/core.js': fallbackStub({
        $: (sel) => dom.document.querySelector(sel),
        state: { hosts: [], settings: {} },
      }),
      'src/modules/core/glide.js': { bindGlideHighlight: () => ({ sync: noop, hide: noop }) },
      'src/modules/hosts.js': fallbackStub(),
      'src/modules/transfer.js': fallbackStub(),
      'src/modules/terminal.js': fallbackStub(),
      'src/modules/host-library/state.js': {
        filterRows: () => [],
        groupModel: () => [],
        hosts: () => [],
        lib: { selected: new Set(), activeGroup: '', keyword: '', editing: null },
      },
      'src/modules/host-library/editing.js': {
        cancelEdit: noop,
        configureHostLibraryEditing: noop,
        startCreate: noop,
      },
      'src/modules/host-library/actions.js': {
        bulkDelete: noop,
        bulkTag: noop,
        configureHostLibraryActions: noop,
        moveToGroup: noop,
      },
      'src/modules/host-library/view.js': {
        cancelSearchDebounce: noop,
        flushSearchRender: () => { flushCalls += 1; },
        renderGroups: noop,
        renderLibrary: noop,
        scheduleSearchRender: noop,
      },
    },
    globals: dom.globals,
  });

  ns.bindHostLibrary();
  const input = dom.document.querySelector('#hl-search');

  for (const ime of IME_CASES) {
    const ev = keyEvent(dom, 'Enter', ime.init);
    input.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, false, `#hl-search ${ime.label} + Enter 不应 preventDefault`);
  }
  assert.equal(flushCalls, 0);

  const normalEnter = keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13 });
  input.dispatchEvent(normalEnter);
  assert.equal(normalEnter.defaultPrevented, true);
  assert.equal(flushCalls, 1);
});

test('snippets.js: #snippet-search 在 IME 态按 Enter 不触发刷新，非 IME 态立即刷新', async () => {
  const dom = createFakeDom();
  dom.document.body.innerHTML = '<div id="modal-snippets"><input id="snippet-search" type="text" /><div id="snippet-list"></div><button id="snippet-clear"></button></div>';
  const list = dom.document.querySelector('#snippet-list');
  const state = {
    settings: { snippets: [{ name: 'disk', cmd: 'df -h', parameterized: false }] },
    sessions: new Map(),
    activeId: null,
  };

  const ns = await loadModule('src/modules/snippets.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => dom.document.querySelector(sel),
        api: async (_ch, p) => p,
        askPrompt: async () => null,
        closeModal: noop,
        openModal: noop,
        setModalDismissHandler: noop,
        state,
        toast: noop,
      },
      'src/modules/terminal.js': { feedTrusted: async () => ({ ok: true }) },
      'src/shared/icons.js': { icon: (n) => `<svg data-icon="${n}"></svg>` },
    },
    globals: dom.globals,
  });

  ns.bindSnippetSearch();
  const input = dom.document.querySelector('#snippet-search');
  assert.equal(list.children.length, 0, '绑定后尚未渲染列表');

  for (const ime of IME_CASES) {
    const ev = keyEvent(dom, 'Enter', ime.init);
    input.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, false, `#snippet-search ${ime.label} + Enter 不应 preventDefault`);
  }
  assert.equal(list.children.length, 0, 'IME 态 Enter 不应触发 renderSnippets');

  const normalEnter = keyEvent(dom, 'Enter', { isComposing: false, keyCode: 13 });
  input.dispatchEvent(normalEnter);
  assert.equal(normalEnter.defaultPrevented, true);
  assert.ok(list.children.length > 0, '非 IME 态 Enter 应立即触发 renderSnippets 渲染列表');
});
