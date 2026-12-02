import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class MockElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.value = ''; this.children = []; this.dataset = {}; this.disabled = false;
    this.parentNode = null; this.style = {};
    this._text = ''; this._html = ''; this.listeners = new Map();
    this._classes = new Set();
    this.classList = {
      add: (...items) => items.forEach((x) => this._classes.add(x)),
      remove: (...items) => items.forEach((x) => this._classes.delete(x)),
      contains: (x) => this._classes.has(x),
      toggle: (x, on) => {
        const add = on !== undefined ? Boolean(on) : !this._classes.has(x);
        if (add) this._classes.add(x); else this._classes.delete(x);
        return add;
      },
    };
  }
  get className() { return Array.from(this._classes).join(' '); }
  set className(value) {
    this._classes.clear();
    for (const c of String(value || '').split(/\s+/).filter(Boolean)) {
      this._classes.add(c);
    }
  }
  set textContent(value) { this._text = String(value); this._html = ''; }
  get textContent() { return this._text; }
  set innerHTML(value) {
    this._html = String(value);
    this._text = this._html.replace(/<[^>]+>/g, '');
    this.children = [];
  }
  get innerHTML() { return this._html; }
  appendChild(child) {
    if (child) {
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
    }
    return child;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') {
        const span = new MockElement('span');
        span.textContent = n;
        this.appendChild(span);
      } else if (n) {
        this.appendChild(n);
      }
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  insertBefore(newNode, refNode) {
    if (!newNode) return newNode;
    if (newNode.parentNode) {
      const idx = newNode.parentNode.children.indexOf(newNode);
      if (idx >= 0) newNode.parentNode.children.splice(idx, 1);
    }
    newNode.parentNode = this;
    const refIdx = this.children.indexOf(refNode);
    if (refIdx >= 0) this.children.splice(refIdx, 0, newNode);
    else this.children.push(newNode);
    return newNode;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  click() { this.listeners.get('click')?.({ stopPropagation: () => {}, preventDefault: () => {} }); }
  dblclick() { this.listeners.get('dblclick')?.({ stopPropagation: () => {}, preventDefault: () => {} }); }
  setAttribute(k, v) {
    if (!this._attrs) this._attrs = new Map();
    this._attrs.set(k, String(v));
  }
  getAttribute(k) { return this._attrs?.get(k) || null; }
  matches(selector) {
    if (!selector) return false;
    // 选择器列表(逗号)与 :not(.cls) 是键盘导航要用的形态:
    // 'onTargetMenuKeydown' 传的是 '.ai-pick-host-v2:not(.deny), .ai-pick-dir'。
    if (selector.includes(',')) return selector.split(',').some((s) => this.matches(s.trim()));
    let sel = selector;
    const notMatch = /:not\(\.([\w-]+)\)/.exec(sel);
    if (notMatch) {
      if (this.classList.contains(notMatch[1])) return false;
      sel = sel.replace(notMatch[0], '');
    }
    if (sel.startsWith('.')) {
      const dotIdx = sel.indexOf('[');
      if (dotIdx === -1) return this.classList.contains(sel.slice(1));
      const cls = sel.slice(1, dotIdx);
      if (!this.classList.contains(cls)) return false;
      sel = sel.slice(dotIdx);
    }
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    const m = sel.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (m) {
      const [, attr, val] = m;
      if (attr.startsWith('data-')) {
        const prop = attr.slice(5).replace(/-([a-z])/g, (_, g) => g.toUpperCase());
        const cur = this.dataset[prop];
        return val !== undefined ? cur === val : cur !== undefined;
      }
      const cur = this.getAttribute(attr);
      return val !== undefined ? cur === val : cur !== null;
    }
    return false;
  }
  querySelector(selector) {
    for (const ch of this.children) {
      if (ch.matches && ch.matches(selector)) return ch;
      const found = ch.querySelector?.(selector);
      if (found) return found;
    }
    return null;
  }
  querySelectorAll(selector) {
    const res = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches && ch.matches(selector)) res.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return res;
  }
}

test('renderTargetMenu（2 层极简）：搜索/快捷行/已选胶囊/已连接置顶/目录三态/仅选与拒绝态', async () => {
  const root = new MockElement('div');
  root.id = 'ai-scope-menu';
  const list = new MockElement('div');
  list.id = 'ai-scope-menu-list';
  root.appendChild(list);

  const trigger = new MockElement('button');
  trigger.id = 'ai-scope-trigger';
  const triggerName = new MockElement('span');
  triggerName.id = 'ai-scope-name';
  const triggerShort = new MockElement('span');
  triggerShort.id = 'ai-scope-short';
  trigger.appendChild(triggerName);
  trigger.appendChild(triggerShort);

  const doc = {
    activeElement: null,
    createElement: (tag) => {
      const el = new MockElement(tag);
      el.ownerDocument = doc;
      return el;
    },
    getElementById: (id) => (
      id === 'ai-scope-menu' ? root
        : id === 'ai-scope-menu-list' ? list
          : id === 'ai-scope-trigger' ? trigger
            : id === 'ai-scope-name' ? triggerName
              : id === 'ai-scope-short' ? triggerShort : null
    ),
    querySelector: (sel) => (
      sel === '#ai-scope-menu' ? root
        : sel === '#ai-scope-menu-list' ? list
          : sel === '#ai-scope-trigger' ? trigger
            : sel === '#ai-scope-name' ? triggerName
              : sel === '#ai-scope-short' ? triggerShort
                : root.querySelector(sel)
    ),
  };

  const win = {
    document: doc,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const context = vm.createContext({
    window: win,
    document: doc,
    HTMLElement: MockElement,
    Element: MockElement,
    CSS: { escape: (s) => s },
  });

  const load = async (rel) => {
    const code = await readFile(new URL(rel, import.meta.url), 'utf8');
    return new vm.SourceTextModule(code, { context });
  };

  const icons = await load('../src/shared/icons.js');
  await icons.link(() => {});
  await icons.evaluate();

  const core = new vm.SyntheticModule(['$', 'api'], function () {
    this.setExport('$', (sel) => doc.querySelector(sel));
    this.setExport('api', async () => ({}));
  }, { context });

  const popover = new vm.SyntheticModule(['openAnchoredPopover', 'closeAnchoredPopover', 'positionAnchoredElement'], function () {
    this.setExport('openAnchoredPopover', ({ el, trigger: t }) => { el?.classList?.remove('hidden'); t?.setAttribute?.('aria-expanded', 'true'); });
    this.setExport('closeAnchoredPopover', () => false);
    this.setExport('positionAnchoredElement', () => null);
  }, { context });

  const hostSearch = await load('../src/shared/ai-host-search.js');
  await hostSearch.link(() => {});
  await hostSearch.evaluate();

  const uiMod = await load('../src/modules/ai-agent-ui.js');
  await uiMod.link((specifier) => {
    if (specifier === '../shared/icons.js') return icons;
    if (specifier === '../shared/ai-host-search.js') return hostSearch;
    if (specifier === './core.js') return core;
    if (specifier === './popover.js') return popover;
    throw new Error('Unknown import: ' + specifier);
  });
  await uiMod.evaluate();
  const ui = uiMod.namespace;

  // 1. 触发钮：多机摘要在触发钮上显示「N 台主机」，极窄档另有「N 台」
  ui.updateTargetBar({
    kind: 'multi',
    count: 3,
    tone: 'connected',
    hostSummary: '3 台可操作',
    ariaLabel: '会话主机范围: 3 台可操作',
  });
  assert.equal(triggerName.textContent, '3 台主机');
  assert.equal(triggerShort.textContent, '3 台');
  assert.equal(trigger.dataset.count, '3');
  assert.equal(trigger.dataset.empty, 'false');

  let toggledHost = null;
  let onlyHost = null;
  let cleared = false;
  let selectedConnected = false;
  let selectedCurrent = false;
  let toggledGroup = null;
  let toggledFolder = null;
  let selectedSearchKeys = null;
  let clearedSearch = false;
  const handlers = {
    onToggleHost: (id) => { toggledHost = id; },
    onSelectOnlyHost: (id) => { onlyHost = id; },
    onClearHosts: () => { cleared = true; },
    onSelectConnected: () => { selectedConnected = true; },
    onSelectCurrentTerminal: () => { selectedCurrent = true; },
    onToggleGroup: (f, keys) => { toggledGroup = { f, keys }; },
    onToggleFolderExpand: (f) => { toggledFolder = f; },
    onSelectSearchResults: (keys) => { selectedSearchKeys = keys; },
    onClearSearch: () => { clearedSearch = true; },
  };

  ui.renderTargetMenu({
    scope: ['h1'],
    scopeCount: 1,
    totalCount: 3,
    query: '',
    hosts: [
      { hostId: 'h1', name: 'web-prod-01', group: '生产环境', address: '10.0.1.11 · root', checked: true, connected: true, tags: ['prod'], aiAccess: 'allowed' },
      { hostId: 'h2', name: 'db-prod-02', group: '生产环境', address: '10.0.1.25 · root', checked: false, connected: false, tags: ['prod'], aiAccess: 'manual' },
      { hostId: 'h3', name: 'cache-03', group: '测试环境', address: '10.0.2.30 · root', checked: false, connected: false, aiAccess: 'deny' },
    ],
    groups: [
      {
        name: '生产环境', keys: ['h2'], totalCount: 1, selectedCount: 0, state: 'none', expanded: true,
        hosts: [{ hostId: 'h2', name: 'db-prod-02', group: '生产环境', address: '10.0.1.25 · root', checked: false, tags: ['prod'], aiAccess: 'manual' }],
      },
      {
        name: '测试环境', keys: ['h3'], totalCount: 1, selectedCount: 0, state: 'none', expanded: true,
        hosts: [{ hostId: 'h3', name: 'cache-03', group: '测试环境', address: '10.0.2.30 · root', checked: false, aiAccess: 'deny' }],
      },
    ],
  }, handlers);

  // 2 层结构：第一行搜索、第二行快捷；无底栏 / 汇总条 / 滑动开关
  const rows = list.children.filter((c) => c.classList.contains('ai-pick-search'));
  assert.equal(rows.length, 1, '存在搜索行');
  assert.equal(list.children.filter((c) => c.classList.contains('ai-pick-quick')).length, 1, '存在快捷行');
  assert.equal(root.querySelectorAll('.ai-pick-foot').length, 0, '底栏已移除');
  assert.equal(root.querySelectorAll('.ai-pick-sum').length, 0, '汇总条已移除');
  assert.equal(root.querySelectorAll('.ai-pick-done').length, 0, '「完成」钮已移除');
  assert.equal(root.querySelectorAll('.ai-pick-sw').length, 0, '滑动开关已移除');

  // 已连接置顶 + 其他主机目录：h1 只在已连接组出现一次
  const hostRows = root.querySelectorAll('.ai-pick-host-v2');
  assert.equal(hostRows.length, 3, '3 台主机各一行');
  assert.equal(hostRows.filter((r) => r.dataset.hostId === 'h1').length, 1, '已连接主机不重复出现在目录组');
  assert.equal(root.querySelectorAll('.ai-pick-group-title').length, 2, '已连接 / 其他主机目录 两条分组头');
  assert.equal(root.querySelectorAll('.ai-pick-group-title')[0].textContent, '已连接');
  assert.equal(root.querySelectorAll('.ai-pick-group-title')[1].textContent, '其他主机目录');

  // 主机行：全局自定义复选框 + 真实状态点 + 徽标
  const rowOf = (id) => root.querySelector(`.ai-pick-host-v2[data-host-id="${id}"]`);
  assert.equal(rowOf('h1').getAttribute('role'), 'checkbox');
  assert.equal(rowOf('h1').getAttribute('aria-checked'), 'true');
  assert.equal(rowOf('h1').querySelector('.ai-pick-chk').checked, true, '勾选态同步到复选框');
  assert.ok(rowOf('h1').querySelector('.ai-pick-dot').classList.contains('connected'), '已连接绿点');
  assert.ok(rowOf('h1').querySelectorAll('.ai-pick-badge').some((b) => b.classList.contains('prod')), 'prod 环境徽标');
  assert.ok(rowOf('h2').querySelectorAll('.ai-pick-badge').some((b) => b.classList.contains('manual')), '仅手动策略徽标');
  assert.ok(rowOf('h2').querySelector('.ai-pick-dot').classList.contains('off'), '未连接主机不得误显绿点（B-2）');
  assert.equal(rowOf('h3').querySelector('.ai-pick-chk').disabled, true, '禁止 AI 的主机禁选');
  assert.equal(rowOf('h3').getAttribute('aria-disabled'), 'true');

  // 键盘导航：方向键在主机行/目录行之间移动，并且跳过「禁止 AI」的行。
  // （旧实现查的是已改名的 .ai-target-host，整个菜单键盘操作完全无响应。）
  const pressKey = (k) => ui.onTargetMenuKeydown({ key: k, preventDefault() {}, stopPropagation() {} });
  const focusTrail = [];
  for (let i = 0; i < 8; i += 1) {
    pressKey('ArrowDown');
    focusTrail.push(doc.activeElement);
  }
  assert.ok(focusTrail.every((el) => el && !el.classList.contains('deny')), '方向键不停在禁止 AI 的行上');
  assert.ok(focusTrail.some((el) => el.classList.contains('ai-pick-host-v2')), '方向键能落到主机行');
  assert.ok(!focusTrail.includes(rowOf('h3')), '禁止 AI 的主机永远不会被键盘选中');
  doc.activeElement = null;

  // 单击行勾选；「仅选」切单机；双击切单机
  rowOf('h2').click();
  assert.equal(toggledHost, 'h2', '单击行触发勾选');
  rowOf('h2').querySelector('.ai-pick-only').click();
  assert.equal(onlyHost, 'h2', '悬停「仅选」只留这一台');
  rowOf('h2').dblclick();
  assert.equal(onlyHost, 'h2', '双击行=仅选');

  // 快捷行：当前终端 / 已连接 / 纯对话
  const quickBtns = root.querySelectorAll('.ai-pick-quick-btn');
  const quickBtn = (action) => quickBtns.find((b) => b.dataset.scopeAction === action);
  quickBtn('current-terminal').click();
  assert.equal(selectedCurrent, true);
  quickBtn('select-connected').click();
  assert.equal(selectedConnected, true);
  quickBtn('clear').click();
  assert.equal(cleared, true);

  // 目录行：点行展开、点三态复选框整目录全选。
  // 「禁止 AI」的主机不参与全选（SPEC §6.2 #5）：目录里全是拒绝主机时复选框禁用。
  const dirRows = root.querySelectorAll('.ai-pick-dir');
  assert.equal(dirRows.length, 2, '其他主机目录：生产环境 / 测试环境');
  dirRows[1].click();
  assert.equal(toggledFolder, '测试环境');
  const denyDirChk = dirRows[1].querySelector('.ai-pick-dir-chk');
  assert.equal(denyDirChk.dataset.state, 'none');
  assert.equal(denyDirChk.disabled, true, '目录内全是禁止 AI 主机 → 复选框禁用');
  assert.equal(dirRows[1].querySelector('.ai-pick-dir-count').textContent, '0/1', '计数仍显示目录共 1 台');
  denyDirChk.click();
  assert.equal(toggledGroup, null, '禁止 AI 主机不会被目录全选带进范围');
  const dirChk = dirRows[0].querySelector('.ai-pick-dir-chk');
  dirChk.click();
  assert.deepEqual([...toggledGroup.keys], ['h2'], '目录全选只含可选主机');

  // 已选胶囊条：范围 ≥ 2 台才出现，点 × 立即取消
  ui.renderTargetMenu({
    scope: ['h1', 'h2'],
    scopeCount: 2,
    totalCount: 3,
    query: '',
    hosts: [
      { hostId: 'h1', name: 'web-prod-01', group: '生产环境', address: '10.0.1.11 · root', checked: true, connected: true },
      { hostId: 'h2', name: 'db-prod-02', group: '生产环境', address: '10.0.1.25 · root', checked: true, connected: false },
      { hostId: 'h3', name: 'cache-03', group: '测试环境', address: '10.0.2.30 · root', checked: false },
    ],
  }, handlers);
  const chips = root.querySelectorAll('.ai-pick-chip');
  assert.equal(chips.length, 2, '已选 2 台 → 2 颗胶囊');
  chips[0].querySelector('.ai-pick-chip-x').click();
  assert.equal(toggledHost, 'h1', '胶囊 × 立即取消该主机');

  // 搜索态：扁平结果 + 面包屑 + 全选结果 + 清空
  ui.renderTargetMenu({
    scope: ['h1'],
    scopeCount: 1,
    totalCount: 3,
    query: 'prod',
    hosts: [
      { hostId: 'h1', name: 'web-prod-01', group: '生产环境', address: '10.0.1.11 · root', checked: true, connected: true },
      { hostId: 'h2', name: 'db-prod-02', group: '生产环境', address: '10.0.1.25 · root', checked: false },
    ],
  }, handlers);
  assert.equal(root.querySelectorAll('.ai-pick-dir').length, 0, '搜索态不显示目录行');
  assert.equal(root.querySelectorAll('.ai-pick-host-v2').length, 2, '搜索态扁平显示匹配主机');
  assert.equal(root.querySelector('.ai-pick-host-v2[data-host-id="h1"]').querySelector('.ai-pick-host-meta').textContent, '生产环境 ›');
  assert.equal(root.querySelectorAll('.ai-pick-chip').length, 0, '搜索态隐藏已选胶囊条，省出结果高度');
  root.querySelector('.ai-pick-select-results').click();
  assert.deepEqual([...selectedSearchKeys], ['h1', 'h2']);
  root.querySelector('.ai-pick-qx').click();
  assert.equal(clearedSearch, true);

  // 目录三态：同一目录两台里只勾一台且都未连接 → 半选（indeterminate）。
  // 真机菜单里勾中即建连、被勾主机随即提到「已连接」组，所以半选只在
  // 「已勾选但连接尚未建立」的瞬态出现；这里直接验证组件对该态的渲染契约。
  ui.renderTargetMenu({
    scope: ['h5'],
    scopeCount: 1,
    totalCount: 2,
    query: '',
    hosts: [
      { hostId: 'h5', name: 'pre-05', group: '预发', address: '10.0.3.5 · root', checked: true, connected: false },
      { hostId: 'h6', name: 'pre-06', group: '预发', address: '10.0.3.6 · root', checked: false, connected: false },
    ],
  }, handlers);
  const partDir = root.querySelectorAll('.ai-pick-dir')[0];
  const partChk = partDir.querySelector('.ai-pick-dir-chk');
  assert.equal(partChk.dataset.state, 'part', '目录半选态');
  assert.equal(partChk.indeterminate, true, '半选走原生 indeterminate 呈现');
  assert.equal(partChk.checked, false);
  assert.equal(partDir.querySelector('.ai-pick-dir-count').textContent, '1/2');
});
