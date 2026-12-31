import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';
import { attachDomInspect, attachDomInspectInstance } from './helpers/dom-inspect.mjs';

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
  addEventListener(type, fn) {
    const arr = this.listeners.get(type) || [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  dispatchEvent(ev) {
    const event = {
      bubbles: true,
      defaultPrevented: false,
      propagationStopped: false,
      ...ev,
      target: ev.target || this,
    };
    const origPrevent = event.preventDefault;
    event.preventDefault = () => {
      event.defaultPrevented = true;
      origPrevent?.();
    };
    const origStop = event.stopPropagation;
    event.stopPropagation = () => {
      event.propagationStopped = true;
      origStop?.();
    };
    let cur = this;
    while (cur) {
      const fns = (cur.listeners.get(event.type) || []).slice();
      for (const fn of fns) fn.call(cur, event);
      if (event.propagationStopped || event.bubbles === false) break;
      cur = cur.parentNode;
    }
    return event;
  }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  click() {
    this.dispatchEvent({ type: 'click', bubbles: false, target: this });
  }
  dblclick() {
    this.dispatchEvent({ type: 'dblclick', bubbles: false, target: this });
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches?.(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  setAttribute(k, v) {
    if (!this._attrs) this._attrs = new Map();
    this._attrs.set(k, String(v));
  }
  getAttribute(k) { return this._attrs?.get(k) || null; }
  matches(selector) {
    if (!selector) return false;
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
    const parts = String(selector || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length > 1) {
      let cur = this;
      for (const part of parts) {
        if (cur.matches?.(part)) continue;
        cur = cur.querySelector(part);
        if (!cur) return null;
      }
      return cur;
    }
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
attachDomInspect(MockElement);

async function mountUi({ timers } = {}) {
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
  const triggerLat = new MockElement('span');
  triggerLat.id = 'ai-scope-lat';
  const triggerStatus = new MockElement('span');
  triggerStatus.id = 'ai-scope-status';
  trigger.appendChild(triggerName);
  trigger.appendChild(triggerLat);
  trigger.appendChild(triggerShort);
  trigger.appendChild(triggerStatus);

  const doc = attachDomInspectInstance({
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
              : id === 'ai-scope-lat' ? triggerLat
                : id === 'ai-scope-status' ? triggerStatus
                  : id === 'ai-scope-short' ? triggerShort : null
    ),
    querySelector: (sel) => (
      sel === '#ai-scope-menu' ? root
        : sel === '#ai-scope-menu-list' ? list
          : sel === '#ai-scope-trigger' ? trigger
            : sel === '#ai-scope-name' ? triggerName
              : sel === '#ai-scope-lat' ? triggerLat
                : sel === '#ai-scope-status' ? triggerStatus
                  : sel === '#ai-scope-short' ? triggerShort
                    : root.querySelector(sel)
    ),
  }, 'AiTargetDocument');
  root.ownerDocument = doc;
  list.ownerDocument = doc;
  trigger.ownerDocument = doc;

  const win = { document: doc, addEventListener: () => {}, removeEventListener: () => {} };
  const context = vm.createContext({
    window: win,
    document: doc,
    HTMLElement: MockElement,
    Element: MockElement,
    CSS: { escape: (s) => s },
    setTimeout: timers?.setTimeout || setTimeout,
    clearTimeout: timers?.clearTimeout || clearTimeout,
  });

  const load = async (rel) => new vm.SourceTextModule(await readFile(new URL(rel, import.meta.url), 'utf8'), { context });

  const icons = await load('../src/shared/icons.js');
  await icons.link(() => {});
  await icons.evaluate();

  const core = new vm.SyntheticModule(['$', 'api', 'copyText'], function () {
    this.setExport('$', (sel) => doc.querySelector(sel));
    this.setExport('api', async () => ({}));
    this.setExport('copyText', async () => true);
  }, { context });

  const popover = new vm.SyntheticModule(['openAnchoredPopover', 'closeAnchoredPopover', 'positionAnchoredElement'], function () {
    this.setExport('openAnchoredPopover', ({ el, trigger: t }) => { el?.classList?.remove('hidden'); t?.setAttribute?.('aria-expanded', 'true'); });
    this.setExport('closeAnchoredPopover', () => false);
    this.setExport('positionAnchoredElement', () => null);
  }, { context });

  const hostSearch = await load('../src/shared/ai-host-search.js');
  await hostSearch.link(() => {});
  await hostSearch.evaluate();

  const { namespace: ui, module: uiMod } = await loadVmGraph('src/modules/ai-agent-ui.js', {
    context,
    stubs: {
      '../shared/icons.js': icons,
      '../shared/ai-host-search.js': hostSearch,
      './core.js': core,
      './popover.js': popover,
    },
  });
  return { ui, uiMod, context, root, list, doc, trigger, triggerName, triggerShort, triggerLat, triggerStatus, hostSearch };
}

function row(hostId, name, extra = {}) {
  return {
    hostId,
    name,
    group: '生产环境',
    address: '10.0.1.11 · root',
    checked: false,
    linkState: 'idle',
    aiAccess: 'allowed',
    ...extra,
  };
}

test('renderTargetMenu（v2 单行连接语义）：搜索行 / 条件胶囊条 / 原生目录树 / 7 态行', async () => {
  const { ui, root, list, doc, trigger, triggerName, triggerShort } = await mountUi();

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

  let connectedHost = null;
  let disconnectedHost = null;
  let onlyHost = null;
  let cleared = false;
  let reconnected = null;
  let reconnectAllCalls = 0;
  let dirCall = null;
  let toggledFolder = null;
  let selectedSearchKeys = null;
  let clearedSearch = false;
  const handlers = {
    onConnectHost: (id) => { connectedHost = id; },
    onDisconnectHost: (id) => { disconnectedHost = id; },
    onSelectOnlyHost: (id) => { onlyHost = id; },
    onClearHosts: () => { cleared = true; },
    onReconnectHost: (id) => { reconnected = id; },
    onReconnectAllHosts: async () => { reconnectAllCalls += 1; },
    onDirAction: (keys, mode) => { dirCall = { keys: [...keys], mode }; },
    onToggleFolderExpand: (f) => { toggledFolder = f; },
    onSelectSearchResults: (keys) => { selectedSearchKeys = keys; },
    onClearSearch: () => { clearedSearch = true; },
  };

  const hosts = [
    row('h1', 'web-prod-01', { checked: true, linkState: 'connected', latencyMs: 28, tags: ['prod'], aiAccess: 'allowed' }),
    row('h2', 'db-prod-02', { linkState: 'idle', tags: ['prod'], aiAccess: 'manual' }),
    row('h3', 'cache-03', { linkState: 'connecting' }),
    row('h4', 'edge-04', { linkState: 'error', errorText: 'connection refused' }),
    row('h5', 'edge-05', { checked: true, linkState: 'disconnected', errorText: 'broken pipe' }),
    row('h6', 'pre-06', { linkState: 'disconnecting' }),
    row('h7', 'locked-07', { aiAccess: 'deny', tags: ['prod'] }),
  ];
  const groups = [
    {
      name: '生产环境', keys: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7'], hosts, totalCount: 7,
      selectedCount: 2, connectedCount: 1, pickableCount: 6, allConnected: false,
      action: 'connect', expanded: true,
    },
    {
      name: '锁定目录', keys: [], hosts: [row('h8', 'locked-08', { group: '锁定目录', aiAccess: 'deny' })],
      totalCount: 1, selectedCount: 0, connectedCount: 0, pickableCount: 0, allConnected: false,
      action: 'connect', expanded: true,
    },
  ];

  ui.renderTargetMenu({ scope: ['h1', 'h5'], scopeCount: 2, totalCount: 8, query: '', hosts, groups }, handlers);

  // 结构：只有搜索行 + 胶囊条 + 列表；快捷行/提示条/底栏/分组标题全部退役
  assert.equal(list.children.filter((c) => c.classList.contains('ai-pick-search')).length, 1, '存在搜索行');
  assert.equal(root.querySelectorAll('.ai-pick-quick').length, 0, '快捷行已删除');
  assert.equal(root.querySelectorAll('.ai-pick-tip').length, 0, '空态教学提示已删除');
  assert.equal(root.querySelectorAll('.ai-pick-group-empty').length, 0, '分组空态已删除');
  assert.equal(root.querySelectorAll('.ai-pick-chk').length, 0, '不再有复选框控件');
  assert.equal(root.querySelectorAll('.ai-pick-dir-chk').length, 0, '目录行不再有三态复选框');
  assert.equal(root.querySelectorAll('.ai-pick-foot, .ai-pick-sum, .ai-pick-done, .ai-pick-sw').length, 0, '底栏/汇总/完成/开关全部退役');
  assert.equal(root.querySelectorAll('.ai-pick-group-title').length, 0, '不再拆「已连接 / 其他主机」分组');

  // 胶囊条：范围 ≥ 1 台出现，断链胶囊带 ↻，行尾有清空
  const bar = root.querySelector('.ai-pick-selected-bar');
  assert.ok(bar, '范围 ≥ 1 台显示胶囊条');
  const chips = bar.querySelectorAll('.ai-pick-chip');
  assert.equal(chips.length, 2, '已选 2 台 → 2 颗胶囊');
  assert.ok(chips[0].classList.contains('is-on'), '已连接胶囊 is-on');
  assert.ok(chips[1].classList.contains('is-lost'), '断链胶囊 is-lost');
  assert.equal(chips[1].querySelector('.ai-pick-chip-re').dataset.hostAct, undefined, '↻ 是按钮节点');
  chips[1].querySelector('.ai-pick-chip-re').click();
  assert.equal(reconnected, 'h5', '胶囊 ↻ 触发重连');
  chips[0].querySelector('.ai-pick-chip-x').click();
  assert.equal(disconnectedHost, 'h1', '胶囊 × 显式移出范围');
  const reAll = bar.querySelector('.ai-pick-reconnect-all');
  assert.ok(reAll, '存在断链主机 → 胶囊条给「全部重连」');
  assert.equal(reAll.dataset.scopeAction, 'reconnect-all');
  assert.ok(bar.children.indexOf(reAll) < bar.children.indexOf(bar.querySelector('.ai-pick-clear')), '「全部重连」在「清空」左侧');
  reAll.click();
  assert.equal(reconnectAllCalls, 1, '点「全部重连」触发并行重连');
  assert.equal(reAll.disabled, true, '点击后立刻禁用防连点');
  assert.equal(reAll.textContent, '重连中…');
  bar.querySelector('.ai-pick-clear').click();
  assert.equal(cleared, true, '行尾「清空」清空范围');

  // 主机行：7 态各自的状态点 / 次要信息 / 行尾动作
  const rowOf = (id) => root.querySelector(`.ai-pick-host-v2[data-host-id="${id}"]`);
  assert.equal(rowOf('h1').dataset.linkState, 'connected');
  assert.ok(rowOf('h1').querySelector('.ai-pick-dot').classList.contains('connected'), '已连接绿点');
  assert.equal(rowOf('h1').querySelector('.ai-pick-latency').textContent, '28ms', '稳定连接显示延迟读数');
  assert.ok(rowOf('h1').querySelector('.ai-pick-latency').classList.contains('lat-ok'), '<75ms 走绿档');
  assert.ok(rowOf('h1').querySelectorAll('.ai-pick-badge').some((b) => b.classList.contains('prod')), 'prod 徽标');

  assert.equal(rowOf('h2').dataset.linkState, 'idle');
  assert.ok(rowOf('h2').querySelector('.ai-pick-dot').classList.contains('idle'), '空闲灰点');
  assert.equal(rowOf('h2').querySelector('.ai-pick-latency').textContent, '', '未连接不出延迟读数');
  assert.ok(rowOf('h2').querySelectorAll('.ai-pick-badge').some((b) => b.classList.contains('manual')), '仅手动徽标');
  assert.equal(rowOf('h2').querySelector('.ai-pick-row-act').textContent, '连接', '空闲行悬停给「连接」');

  assert.equal(rowOf('h3').dataset.linkState, 'connecting');
  assert.ok(rowOf('h3').querySelector('.ai-pick-spin'), '连接中走 12px 旋转环');
  assert.equal(rowOf('h3').querySelector('.ai-pick-dot'), null, '连接中不再画「点」');
  assert.equal(rowOf('h3').querySelector('.ai-pick-host-meta').textContent, '连接中…', '原位回执，不跳行');
  assert.equal(rowOf('h3').querySelectorAll('.ai-pick-retry').length, 0, '连接中不给重试钮（防连点）');

  assert.equal(rowOf('h4').dataset.linkState, 'error');
  assert.ok(rowOf('h4').querySelector('.ai-pick-dot').classList.contains('err'), '失败红点');
  assert.equal(rowOf('h4').querySelector('.ai-pick-host-meta').textContent, 'connection refused', '行内原因截句不截字，宽度交给 CSS ellipsis');
  assert.equal(rowOf('h4').querySelector('.ai-pick-host-meta').title, 'connection refused', '悬停看全文');
  assert.ok(rowOf('h4').querySelector('.ai-pick-host-meta').classList.contains('bad'));
  rowOf('h4').querySelector('.ai-pick-retry').click();
  assert.equal(reconnected, 'h4', 'error 行尾「重连」可用');

  assert.equal(rowOf('h5').dataset.linkState, 'disconnected');
  assert.equal(rowOf('h5').querySelector('.ai-pick-host-meta').textContent, '已断开');
  assert.ok(rowOf('h5').querySelector('.ai-pick-row-x'), '断链且仍在范围内 → 行尾给 × 移出');
  assert.equal(rowOf('h5').querySelector('.ai-pick-retry').textContent, '重连', '断链行常显「重连」');
  assert.equal(rowOf('h5').querySelectorAll('.ai-pick-row-act').length, 0, '断链行不再渲染误导性的「连接」悬停按钮');
  rowOf('h5').querySelector('.ai-pick-row-x').click();
  assert.equal(disconnectedHost, 'h5', '行尾 × 显式移出范围');
  assert.equal(connectedHost, null, '× 绝不走连接分支');
  disconnectedHost = null;

  assert.equal(rowOf('h6').dataset.linkState, 'disconnecting');
  assert.ok(rowOf('h6').querySelector('.ai-pick-spin'), '断开中走 12px 中性灰环');
  assert.equal(rowOf('h6').querySelector('.ai-pick-host-meta').textContent, '断开中…');

  assert.equal(rowOf('h7').dataset.linkState, 'deny');
  assert.ok(rowOf('h7').classList.contains('deny'));
  assert.equal(rowOf('h7').getAttribute('aria-disabled'), 'true');
  assert.equal(rowOf('h7').tabIndex, -1, '禁止 AI 的行不可聚焦');
  assert.ok(rowOf('h7').querySelectorAll('.ai-pick-badge').some((b) => b.classList.contains('deny')), '保留「禁止 AI」徽标');
  assert.equal(rowOf('h7').querySelectorAll('.ai-pick-retry, .ai-pick-row-x').length, 0, 'deny 行没有行尾动作');
  assert.equal(rowOf('h7').querySelectorAll('.ai-pick-row-act').length, 0, 'deny 行不渲染悬停动作按钮');
  assert.equal(rowOf('h7').getAttribute('role'), 'button', '主机行是连接语义按钮，不是复选框');
  assert.equal(rowOf('h7').getAttribute('aria-checked'), null, '不再有复选框语义');
  assert.equal(rowOf('h1').getAttribute('role'), 'button', '可选主机行同样是按钮语义');

  // 目录行：展开、计数列、全连/全断、全 deny 目录用占位保住计数列对齐
  const dirRows = root.querySelectorAll('.ai-pick-dir');
  assert.equal(dirRows.length, 2);
  assert.equal(dirRows[0].querySelector('.ai-pick-dir-count').textContent, '1/7', '计数是「已连/总数」');
  const dirAct = dirRows[0].querySelector('.ai-pick-dir-act');
  assert.equal(dirAct.textContent, '全连');
  dirAct.click();
  assert.deepEqual(dirCall.keys, groups[0].keys, '全连把目录内非 deny 主机一起加入');
  assert.equal(dirCall.mode, 'connect');
  dirRows[0].click();
  assert.equal(toggledFolder, '生产环境');

  const emptySlot = dirRows[1].querySelector('.ai-pick-dir-act');
  assert.ok(emptySlot.classList.contains('is-empty'), '全 deny 目录渲染占位而不是按钮');
  assert.equal(emptySlot.getAttribute('aria-hidden'), 'true');
  assert.equal(dirRows[1].querySelectorAll('.ai-pick-retry').length, 0);

  // 单击行 = 连接/断开，双击 = 仅选这一台；deny 行点了没反应
  rowOf('h2').querySelector('.ai-pick-row-act').click();
  assert.equal(connectedHost, 'h2', '悬停「连接」只走连接处理器，绝不移除范围');
  assert.equal(disconnectedHost, null);
  connectedHost = null;
  rowOf('h2').click();
  assert.equal(connectedHost, 'h2', '单击空闲行触发连接');
  rowOf('h2').dblclick();
  assert.equal(onlyHost, 'h2', '双击整行 = 单机快切');
  connectedHost = null;
  disconnectedHost = null;
  rowOf('h7').click();
  assert.equal(connectedHost, null, '禁止 AI 的行点击无效');
  assert.equal(disconnectedHost, null);

  // 已连接行也必须能断开（旧实现里 connected 行点了完全没反应）
  rowOf('h1').click();
  assert.equal(disconnectedHost, 'h1', '已连接行单击 = 显式断开');
  assert.equal(connectedHost, null);
  // 断链行点击 = 重连；绝不能走 toggle 把主机从范围里删掉
  disconnectedHost = null;
  reconnected = null;
  rowOf('h5').click();
  assert.equal(reconnected, 'h5', '断链行单击 = 重连');
  assert.equal(disconnectedHost, null, '断链行点击不会误删范围');
  assert.equal(connectedHost, null);

  // 键盘导航只落在可操作主机行上，跳过 deny
  const pressKey = (k) => ui.onTargetMenuKeydown({ key: k, preventDefault() {}, stopPropagation() {} });
  const focusTrail = [];
  for (let i = 0; i < 8; i += 1) {
    pressKey('ArrowDown');
    focusTrail.push(doc.activeElement);
  }
  assert.ok(focusTrail.every((el) => el && !el.classList.contains('deny')), '方向键不停在禁止 AI 的行上');
  assert.ok(focusTrail.some((el) => el.classList.contains('ai-pick-host-v2')), '方向键能落到主机行');
  doc.activeElement = null;
});

test('renderTargetMenu（v2）：0 台空态 / 搜索态 / 刚连上 1.5s 回执', async () => {
  const { ui, root } = await mountUi();
  const handlers = {
    onConnectHost: () => {},
    onDisconnectHost: () => {},
    onSelectOnlyHost: () => {},
    onClearHosts: () => {},
    onToggleFolderExpand: () => {},
    onSelectSearchResults: () => {},
    onClearSearch: () => {},
  };

  // 0 台：只有搜索行，没有胶囊条，也没有「快捷行」
  ui.renderTargetMenu({ scope: [], scopeCount: 0, totalCount: 0, query: '', hosts: [], groups: [] }, handlers);
  assert.equal(root.querySelectorAll('.ai-pick-selected-bar').length, 0, '0 台时整条胶囊隐藏');
  assert.equal(root.querySelectorAll('.ai-pick-quick').length, 0);
  assert.match(root.querySelector('.ai-pick-empty').textContent, /还没有配置主机/);

  // 有主机但未选：胶囊条不出现
  ui.renderTargetMenu({
    scope: [], scopeCount: 0, totalCount: 2, query: '',
    hosts: [row('h1', 'web-a'), row('h2', 'web-b')],
    groups: [{ name: '生产环境', keys: ['h1', 'h2'], hosts: [row('h1', 'web-a'), row('h2', 'web-b')], totalCount: 2, selectedCount: 0, connectedCount: 0, pickableCount: 2, allConnected: false, action: 'connect', expanded: true }],
  }, handlers);
  assert.equal(root.querySelectorAll('.ai-pick-selected-bar').length, 0, '0 台已选 → 胶囊条隐藏（省高度）');

  // 刚连上（justConnected）→ 次要信息让位给「已连接 · 28ms」，延迟列留白
  const justRow = row('h9', 'just-09', { checked: true, linkState: 'connected', justConnected: true, latencyMs: 28 });
  ui.renderTargetMenu({
    scope: ['h9'], scopeCount: 1, totalCount: 1, query: '',
    hosts: [justRow],
    groups: [{ name: '生产环境', keys: ['h9'], hosts: [justRow], totalCount: 1, selectedCount: 1, connectedCount: 1, pickableCount: 1, allConnected: true, action: 'disconnect', expanded: true }],
  }, handlers);
  const r9 = root.querySelector('.ai-pick-host-v2[data-host-id="h9"]');
  assert.equal(r9.querySelector('.ai-pick-host-meta').textContent, '已连接 · 28ms', '刚连上给绿字回执');
  assert.equal(r9.querySelector('.ai-pick-latency').textContent, '', '回执期间延迟列不重复读数');
  const dir = root.querySelector('.ai-pick-dir-act');
  assert.equal(dir.textContent, '全断', '整目录已连 → 目录行切「全断」');
  assert.equal(dir.dataset.dirMode, 'disconnect');

  // 搜索态：只留搜索行 + 结果头 + 扁平主机行；胶囊条隐藏
  ui.renderTargetMenu({
    scope: ['h1'], scopeCount: 1, totalCount: 2, query: 'prod',
    hosts: [row('h1', 'web-prod-01', { checked: true, linkState: 'connected' }), row('h2', 'db-prod-02')],
  }, handlers);
  assert.equal(root.querySelectorAll('.ai-pick-dir').length, 0, '搜索态不显示目录行');
  assert.equal(root.querySelectorAll('.ai-pick-host-v2').length, 2, '搜索态扁平显示匹配主机');
  assert.equal(root.querySelectorAll('.ai-pick-selected-bar').length, 0, '搜索态隐藏胶囊条');
  const h1row = root.querySelectorAll('.ai-pick-host-v2').find((r) => r.dataset.hostId === 'h1');
  assert.equal(h1row.querySelector('.ai-pick-host-meta').textContent, '生产环境 ›', '搜索态第二行显示目录面包屑');
  root.querySelector('.ai-pick-select-results').click();
  assert.equal(root.querySelectorAll('.ai-pick-qx').length, 1, '搜索行有清空按钮');
});

test('底栏单机断链：「已断开」只输出一次（状态点只画点，绝不二次写字）', async () => {
  const { ui, trigger, triggerName, triggerLat, triggerStatus } = await mountUi();
  ui.updateTargetBar({
    kind: 'single',
    count: 1,
    tone: 'warn',
    disconnectedCount: 1,
    hostSummary: 'web-prod-01',
    hostLabel: 'web-prod-01',
    singleHost: { name: 'web-prod-01' },
    singleLink: { status: 'disconnected', error: 'network', latencyMs: null },
    ariaLabel: '会话主机范围: web-prod-01',
  });

  assert.equal(triggerName.textContent, 'web-prod-01', '主机名单独一个节点（可截断）');
  assert.equal(triggerLat.textContent, '已断开', '状态字由 #ai-scope-lat 唯一输出');
  assert.equal(triggerStatus.textContent, '', '状态点只画圆点，不得再写「已断开」');
  assert.equal(triggerLat.hidden, false);
  const flat = `${triggerName.textContent}${triggerLat.textContent}${triggerStatus.textContent}`;
  assert.equal(flat.split('已断开').length - 1, 1, '触发钮文案里「已断开」只能出现一次（否则溢出压住模式钮）');
});

test('底栏单机已连接：延迟读数进 #ai-scope-lat，状态点仍无文字', async () => {
  const { ui, triggerName, triggerLat, triggerStatus } = await mountUi();
  ui.updateTargetBar({
    kind: 'single',
    count: 1,
    tone: 'connected',
    hostSummary: 'web-prod-01',
    hostLabel: 'web-prod-01',
    singleHost: { name: 'web-prod-01' },
    singleLink: { status: 'connected', latencyMs: 28 },
    ariaLabel: '会话主机范围: web-prod-01',
  });
  assert.equal(triggerName.textContent, 'web-prod-01');
  assert.equal(triggerLat.textContent, '28ms');
  assert.match(triggerLat.className, /lat-ok/);
  assert.equal(triggerStatus.textContent, '');
});

test('历史断链主机：胶囊带 ↻/×、「全部重连」可用且重连中禁用，行内无「连接」误导', async () => {
  const { ui, root } = await mountUi();
  let reconnectAllCalls = 0;
  let reconnected = null;
  let disconnectedHost = null;
  let connectedHost = null;
  const handlers = {
    onConnectHost: (id) => { connectedHost = id; },
    onDisconnectHost: (id) => { disconnectedHost = id; },
    onSelectOnlyHost: () => {},
    onClearHosts: () => {},
    onReconnectHost: (id) => { reconnected = id; },
    onReconnectAllHosts: async () => { reconnectAllCalls += 1; },
    onDirAction: () => {},
    onToggleFolderExpand: () => {},
    onSelectSearchResults: () => {},
    onClearSearch: () => {},
  };
  const hosts = [
    row('amd', 'amd-server', { checked: true, linkState: 'disconnected', errorText: '网络中断' }),
    row('h2', 'web-b', { checked: true, linkState: 'disconnected', errorText: '网络中断' }),
  ];
  const groups = [{
    name: '生产环境', keys: ['amd', 'h2'], hosts, totalCount: 2, selectedCount: 2,
    connectedCount: 0, pickableCount: 2, allConnected: false, action: 'connect', expanded: true,
  }];
  ui.renderTargetMenu({
    scope: ['amd', 'h2'], scopeCount: 2, totalCount: 2, query: '',
    hosts, groups, disconnectedCount: 2, reconnectingAll: false,
  }, handlers);

  const bar = root.querySelector('.ai-pick-selected-bar');
  const chip = bar.querySelector('.ai-pick-chip');
  assert.ok(chip.classList.contains('is-lost'), '断链胶囊 is-lost（红点）');
  assert.ok(chip.querySelector('.ai-pick-chip-re'), '断链胶囊带 ↻');
  assert.ok(chip.querySelector('.ai-pick-chip-x'), '断链胶囊带 ×');
  chip.querySelector('.ai-pick-chip-re').click();
  assert.equal(reconnected, 'amd', '胶囊 ↻ 触发原位重连');
  assert.equal(disconnectedHost, null, '↻ 绝不误删范围');

  const reAll = bar.querySelector('.ai-pick-reconnect-all');
  assert.equal(reAll.textContent, '全部重连');
  assert.equal(reAll.disabled, false);
  reAll.click();
  assert.equal(reconnectAllCalls, 1);
  assert.equal(reAll.disabled, true, '点击后立刻禁用');
  assert.equal(reAll.textContent, '重连中…');

  const r = root.querySelector('.ai-pick-host-v2[data-host-id="amd"]');
  assert.equal(r.dataset.linkState, 'disconnected');
  assert.ok(r.querySelector('.ai-pick-dot').classList.contains('err'), '行内红点');
  assert.equal(r.querySelector('.ai-pick-host-meta').textContent, '已断开');
  assert.equal(r.querySelector('.ai-pick-retry').textContent, '重连', '行内常显「重连」');
  assert.ok(r.querySelector('.ai-pick-row-x'), '行内常显 × 移除');
  assert.equal(r.querySelector('.ai-pick-row-act'), null, 'disconnected 行不渲染「连接」按钮');
  r.querySelector('.ai-pick-retry').click();
  assert.equal(reconnected, 'amd', '行内「重连」触发重连');
  assert.equal(connectedHost, null);
  r.querySelector('.ai-pick-row-x').click();
  assert.equal(disconnectedHost, 'amd', '行内 × 显式移除');
  assert.equal(connectedHost, null);

  // 重连中重绘：菜单数据带 reconnectingAll → 按钮保持禁用 + 重连中…
  ui.renderTargetMenu({
    scope: ['amd', 'h2'], scopeCount: 2, totalCount: 2, query: '',
    hosts, groups, disconnectedCount: 2, reconnectingAll: true,
  }, handlers);
  const busy = root.querySelector('.ai-pick-reconnect-all');
  assert.equal(busy.disabled, true, '重连中按钮禁用防连点');
  assert.equal(busy.textContent, '重连中…');
  busy.click();
  assert.equal(reconnectAllCalls, 1, '禁用态点击不会重复触发');

  // 点击后池条目进入 connecting：按钮必须仍在（重连中… 禁用），不能消失
  const connectingHosts = hosts.map((h) => ({ ...h, linkState: 'connecting', disconnected: false }));
  ui.renderTargetMenu({
    scope: ['amd', 'h2'], scopeCount: 2, totalCount: 2, query: '',
    hosts: connectingHosts, groups: [{ ...groups[0], hosts: connectingHosts, action: 'connect' }],
    disconnectedCount: 0, reconnectingAll: true,
  }, handlers);
  const stillBusy = root.querySelector('.ai-pick-reconnect-all');
  assert.ok(stillBusy, '重连进行中（linkState=connecting）按钮不消失');
  assert.equal(stillBusy.disabled, true);
  assert.equal(stillBusy.textContent, '重连中…');
});

test('全局已连接但不在本轮范围：行显示「连接」并点击走 onConnectHost，不误走断开空转', async () => {
  const { ui, root } = await mountUi();
  let connectedHost = null;
  let disconnectedHost = null;
  let reconnected = null;
  const handlers = {
    onConnectHost: (id) => { connectedHost = id; },
    onDisconnectHost: (id) => { disconnectedHost = id; },
    onSelectOnlyHost: () => {},
    onClearHosts: () => {},
    onReconnectHost: (id) => { reconnected = id; },
    onReconnectAllHosts: async () => {},
    onDirAction: () => {},
    onToggleFolderExpand: () => {},
    onSelectSearchResults: () => {},
    onClearSearch: () => {},
  };
  const hosts = [
    row('h9', 'shared-09', { checked: false, linkState: 'connected', latencyMs: 12 }),
  ];
  const groups = [{
    name: '生产环境', keys: ['h9'], hosts, totalCount: 1, selectedCount: 0,
    connectedCount: 1, pickableCount: 1, allConnected: true, action: 'disconnect', expanded: true,
  }];
  ui.renderTargetMenu({ scope: [], scopeCount: 0, totalCount: 1, query: '', hosts, groups }, handlers);

  const r = root.querySelector('.ai-pick-host-v2[data-host-id="h9"]');
  const act = r.querySelector('.ai-pick-row-act');
  assert.equal(act.textContent, '连接', '不在本轮范围时主动作是「连接」而不是「断开」');
  act.click();
  assert.equal(connectedHost, 'h9', '悬停「连接」走 onConnectHost');
  assert.equal(disconnectedHost, null);
  connectedHost = null;
  r.click();
  assert.equal(connectedHost, 'h9', '单击整行也走 onConnectHost 加入本轮范围');
  assert.equal(disconnectedHost, null);
  assert.equal(reconnected, null);
});

function createFakeTimers() {
  let seq = 0;
  const tasks = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      tasks.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    flushAll() {
      const entries = [...tasks.entries()];
      tasks.clear();
      for (const [, t] of entries) t.fn();
    },
    get pending() {
      return tasks.size;
    },
  };
}

test('AC-1：多次 renderTargetMenu 原地复用搜索框，异步重绘不丢焦点、不覆盖用户输入、不重复绑定监听', async () => {
  const timers = createFakeTimers();
  const { ui, root, list, doc } = await mountUi({ timers });
  const searchCalls = [];
  const handlers = {
    onSearch: (q) => { searchCalls.push(q); },
    onClearSearch: () => {},
  };
  const hosts = [
    row('h1', 'web-prod-01', { checked: true, linkState: 'connected', latencyMs: 28 }),
    row('h2', 'db-prod-02', { linkState: 'idle' }),
  ];

  // 首次渲染创建搜索行
  ui.renderTargetMenu({ scope: ['h1'], scopeCount: 1, totalCount: 2, query: '', hosts }, handlers);
  const searchRow = list.children[0];
  const search = root.querySelector('.ai-pick-search-inp');
  assert.ok(searchRow.classList.contains('ai-target-hosts-search'));
  assert.ok(search);

  // 监控 list 绝不能在后续重绘中卸载或替换 searchRow
  let detachedSearchRow = false;
  let replaceChildrenCalls = 0;
  const origRemoveChild = list.removeChild.bind(list);
  list.removeChild = (child) => {
    if (child === searchRow) detachedSearchRow = true;
    return origRemoveChild(child);
  };
  const origReplaceChildren = list.replaceChildren.bind(list);
  list.replaceChildren = (...nodes) => {
    replaceChildrenCalls += 1;
    return origReplaceChildren(...nodes);
  };

  // 用户聚焦搜索框并输入内容，60ms 防抖尚未触发
  search.focus();
  assert.equal(doc.activeElement, search);
  search.value = 'web';
  search.dispatchEvent({ type: 'input', isComposing: true });
  assert.equal(timers.pending, 1, '组合态 input 照常进入防抖队列');
  assert.ok(searchRow.classList.contains('on'), '输入后立刻同步 .on 样式');
  assert.equal(searchRow.querySelectorAll('.ai-pick-qx').length, 1, '输入后同步显示清空按钮');

  // 60ms 防抖触发前，外部延迟探测/连接态刷新触发异步重绘（仍携带旧 query: ""）
  ui.renderTargetMenu({
    scope: ['h1'], scopeCount: 1, totalCount: 2, query: '',
    hosts: [
      row('h1', 'web-prod-01', { checked: true, linkState: 'connected', latencyMs: 19 }),
      row('h2', 'db-prod-02', { linkState: 'connecting' }),
    ],
  }, handlers);

  assert.equal(list.children[0], searchRow, '搜索行原地保留，不重建');
  assert.equal(root.querySelector('.ai-pick-search-inp'), search, '搜索框为同一个 DOM 实例 (===)');
  assert.equal(detachedSearchRow, false, '绝不摘除再插回搜索行');
  assert.equal(replaceChildrenCalls, 0, '复用期间绝不调用 list.replaceChildren()');
  assert.equal(doc.activeElement, search, '异步重绘后焦点不丢失');
  assert.equal(search.value, 'web', '异步重绘传入旧 query 不得覆盖用户新输入');
  assert.equal(searchRow.querySelectorAll('.ai-pick-qx').length, 1, '不重复生成清空按钮');

  // 再次连续重绘，确认监听数恒为 1、触发一次 input 只回调一次 onSearch
  ui.renderTargetMenu({ scope: ['h1'], scopeCount: 1, totalCount: 2, query: 'web', hosts }, handlers);
  ui.renderTargetMenu({ scope: ['h1'], scopeCount: 1, totalCount: 2, query: 'web', hosts }, handlers);
  assert.equal(search.listeners.get('input').length, 1, 'input 监听不重复叠加');
  assert.equal(search.listeners.get('keydown').length, 1, 'keydown 监听不重复叠加');
  assert.equal(searchRow.listeners.get('mousedown').length, 1, 'mousedown 监听不重复叠加');

  timers.flushAll();
  assert.deepEqual(searchCalls, ['web'], '防抖触发后只执行一次 onSearch');
});

test('AC-2 & AC-3：复用后 Escape 实时读 search.value，IME 组合态 Escape 不清空且阻断冒泡不关浮层', async () => {
  const timers = createFakeTimers();
  const { ui, root, list, doc } = await mountUi({ timers });
  let clearCount = 0;
  const hosts = [row('h1', 'web-prod-01'), row('h2', 'db-prod-02')];
  const handlers = {
    onSearch: () => {},
    onClearSearch: () => {
      clearCount += 1;
      const inp = root.querySelector('.ai-pick-search-inp');
      if (inp) inp.value = '';
      ui.renderTargetMenu({ scope: [], scopeCount: 0, totalCount: 2, query: '', hosts }, handlers, { forceClear: true });
    },
  };

  // 模拟 dom-bindings.js 在 #ai-scope-menu-list 上绑定 onTargetMenuKeydown
  list.addEventListener('keydown', (e) => ui.onTargetMenuKeydown(e));

  // 首次渲染：空搜索词（验证复用后 keydown 不捕获初始 hasQuery=false 闭包）
  ui.renderTargetMenu({ scope: [], scopeCount: 0, totalCount: 2, query: '', hosts }, handlers);
  const search = root.querySelector('.ai-pick-search-inp');
  search.focus();

  // AC-3a：空词 + IME 组合态（isComposing: true）按 Escape → 阻断冒泡，不关浮层
  const imeEmptyEv = search.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true });
  assert.equal(imeEmptyEv.propagationStopped, true, 'IME Escape 必须 stopPropagation');
  assert.equal(root.classList.contains('hidden'), false, 'IME 组合态 Escape 不得关闭浮层');
  assert.equal(clearCount, 0);

  // 输入搜索词后进入有词态
  search.value = 'prod';
  search.dispatchEvent({ type: 'input' });

  // AC-3b：有词 + IME 组合态（isComposing: true）按 Escape → 不清空、阻断冒泡、不关浮层
  const imeComposingEv = search.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true });
  assert.equal(imeComposingEv.propagationStopped, true);
  assert.equal(clearCount, 0, 'isComposing=true 时 Escape 不调用 onClearSearch');
  assert.equal(root.classList.contains('hidden'), false, '不关闭浮层');

  // AC-3c：WebKitGTK 上屏瞬间（isComposing: false, keyCode: 229）按 Escape → 同样不清空、阻断冒泡、不关浮层
  const ime229Ev = search.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, keyCode: 229 });
  assert.equal(ime229Ev.propagationStopped, true);
  assert.equal(clearCount, 0, 'keyCode=229 时 Escape 不调用 onClearSearch');
  assert.equal(root.classList.contains('hidden'), false, '不关闭浮层');

  // AC-2a：非组合态有词按 Escape → 实时判定有词，调用 onClearSearch 并阻止冒泡，同时取消待执行防抖
  const clearEv = search.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, keyCode: 27 });
  assert.equal(clearCount, 1, '复用节点从空变有词后，Escape 走清空分支');
  assert.equal(clearEv.defaultPrevented, true);
  assert.equal(clearEv.propagationStopped, true);
  assert.equal(timers.pending, 0, 'Escape 清空时取消待触发防抖');
  assert.equal(search.value, '', '清空后输入框置空');
  assert.equal(root.classList.contains('hidden'), false, '有词按 Escape 只清空不关浮层');
  assert.equal(root.querySelectorAll('.ai-pick-qx').length, 0, '清空后移除 .ai-pick-qx');

  // AC-2b：已清空后再按非组合态 Escape → 不拦截冒泡，交给 menuKeydown 关闭浮层
  const closeEv = search.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, keyCode: 27 });
  assert.equal(clearCount, 1, '空词按 Escape 不再调用 onClearSearch');
  assert.equal(root.classList.contains('hidden'), true, '空词按 Escape 冒泡至 menuKeydown 关闭浮层');
  assert.equal(closeEv.defaultPrevented, true, 'menuKeydown 接管 Escape');
  assert.equal(doc.activeElement, root.ownerDocument.getElementById('ai-scope-trigger'), '关闭后焦点回到触发钮');
});

test('AC-4：点击搜索行图标/空白区聚焦输入框；scope-controller 的 onSearch 不抢焦点不重置光标，onClearSearch 聚焦时也能清空', async () => {
  const timers = createFakeTimers();
  const { ui, uiMod, context, root, doc, hostSearch } = await mountUi({ timers });

  const state = {
    hosts: [
      { id: 'h1', name: 'web-prod-01', host: '10.0.1.11', username: 'root', group: '生产环境', tags: ['prod'] },
      { id: 'h2', name: 'db-prod-02', host: '10.0.1.12', username: 'root', group: '生产环境', tags: ['prod'] },
    ],
    sessions: new Map(),
    settings: { ai: { provider: 'custom', protocol: 'openai', baseUrl: 'https://x', model: 'm1', models: ['m1'], apiKeySet: true } },
    aiLinks: new Map(),
    aiThreads: new Map(),
  };
  const thread = { id: 'th-1', scope: ['h1'], history: [], execMode: 'manual' };

  const load = async (rel) => new vm.SourceTextModule(await readFile(new URL(rel, import.meta.url), 'utf8'), { context });
  const scopeMod = await load('../src/shared/ai-scope.js');
  await scopeMod.link(() => {});
  await scopeMod.evaluate();
  const targetState = await load('../src/shared/ai-target-state.js');
  await targetState.link((s) => (s === './ai-scope.js' ? scopeMod : null));
  await targetState.evaluate();

  const coreRun = new vm.SyntheticModule(['$', 'api', 'askConfirm', 'state', 'toast'], function () {
    this.setExport('$', (sel) => doc.querySelector(sel));
    this.setExport('api', async () => ({}));
    this.setExport('askConfirm', async () => true);
    this.setExport('state', state);
    this.setExport('toast', () => {});
  }, { context });
  const composerStub = new vm.SyntheticModule(
    ['getComposerChips', 'getComposerText', 'refreshComposerChipsScope', 'removeOutChips'],
    function () {
      this.setExport('getComposerChips', () => []);
      this.setExport('getComposerText', () => '');
      this.setExport('refreshComposerChipsScope', () => ({ outCount: 0, outLabels: [] }));
      this.setExport('removeOutChips', () => {});
    },
    { context },
  );
  const linksStub = new vm.SyntheticModule(
    ['aiLinkSession', 'beginThreadScopeChange', 'clearThreadLinks', 'connectedAiHostKeys', 'getLinkState',
      'isThreadScopeTokenCurrent', 'linkHost', 'linkHosts', 'linkedSessionIds', 'linksForThread',
      'probeConnectedLinks', 'reviveLink', 'threadAlive', 'unlinkHost'],
    function () {
      this.setExport('aiLinkSession', () => null);
      this.setExport('beginThreadScopeChange', () => 1);
      this.setExport('clearThreadLinks', async () => {});
      this.setExport('connectedAiHostKeys', () => []);
      this.setExport('getLinkState', (k) => ({ hostKey: k, status: 'idle', error: null, sessionId: null, refs: 0 }));
      this.setExport('isThreadScopeTokenCurrent', () => true);
      this.setExport('linkHost', async () => ({ ok: true }));
      this.setExport('linkHosts', async () => []);
      this.setExport('linkedSessionIds', () => []);
      this.setExport('linksForThread', () => []);
      this.setExport('probeConnectedLinks', () => {});
      this.setExport('reviveLink', async () => ({ ok: true }));
      this.setExport('threadAlive', () => true);
      this.setExport('unlinkHost', async () => {});
    },
    { context },
  );

  const { namespace: bridgeNs, module: bridgeMod } = await loadVmGraph('src/modules/ai-agent-run/bridge.js', { context });
  bridgeNs.setAgentRunBridge({
    activeAiThread: () => thread,
    threadBusy: () => false,
    scheduleThreadPersist: () => {},
    refreshThreadUi: () => {},
    refreshThreadScopeChips: () => {},
    focusAiInput: () => {},
    appendToThreadView: () => {},
  });

  const { namespace: ctrl } = await loadVmGraph('src/modules/ai-agent-run/scope-controller.js', {
    context,
    stubs: {
      './bridge.js': bridgeMod,
      '../core.js': coreRun,
      '../../shared/ai-host-search.js': hostSearch,
      '../../shared/ai-target-state.js': targetState,
      '../ai-agent-ui.js': uiMod,
      '../ai-composer.js': composerStub,
      '../ai-links.js': linksStub,
    },
  });

  // 初次渲染
  ui.renderTargetMenu(ctrl.getTargetMenuData(), ctrl.targetMenuHandlers());
  const searchRow = root.querySelector('.ai-target-hosts-search');
  const searchIcon = searchRow.querySelector('.ai-pick-search-ic');
  const search = searchRow.querySelector('.ai-pick-search-inp');

  // 1) 点击放大镜图标与容器空白区 → preventDefault 并聚焦输入框
  doc.activeElement = null;
  const iconDown = searchRow.dispatchEvent({ type: 'mousedown', target: searchIcon });
  assert.equal(iconDown.defaultPrevented, true, '点放大镜图标 preventDefault');
  assert.equal(doc.activeElement, search, '点放大镜图标聚焦搜索框');

  doc.activeElement = null;
  const blankDown = searchRow.dispatchEvent({ type: 'mousedown', target: searchRow });
  assert.equal(blankDown.defaultPrevented, true, '点容器空白区 preventDefault');
  assert.equal(doc.activeElement, search, '点容器空白区聚焦搜索框');

  // 点输入框本身不 preventDefault
  const inpDown = searchRow.dispatchEvent({ type: 'mousedown', target: search });
  assert.equal(inpDown.defaultPrevented, false, '点输入框本身不干扰默认光标定位');

  // 2) onSearch 执行后不得调用 focus() 或 setSelectionRange()（不重置光标、不抢焦点）
  let focusCalls = 0;
  let selectionRangeCalls = 0;
  const origFocus = search.focus.bind(search);
  search.focus = () => { focusCalls += 1; origFocus(); };
  search.setSelectionRange = () => { selectionRangeCalls += 1; };

  // 场景 A：用户把焦点切到主机行（打完字 60ms 内点了主机行），此时 onSearch 触发
  const hostRow = root.querySelector('.ai-pick-host-v2[data-host-id="h1"]');
  hostRow.focus();
  assert.equal(doc.activeElement, hostRow);
  ctrl.targetMenuHandlers().onSearch('web');
  assert.equal(focusCalls, 0, 'onSearch 不得调用 input.focus() 抢回焦点');
  assert.equal(selectionRangeCalls, 0, 'onSearch 不得调用 input.setSelectionRange() 重置光标');
  assert.equal(doc.activeElement, hostRow, '焦点仍留在主机行');
  assert.equal(root.querySelectorAll('.ai-pick-host-v2').length, 1, '列表按搜索词过滤生效');

  // 场景 B：搜索框聚焦中编辑词中间，onSearch 同样不重置光标/焦点
  origFocus();
  search.value = 'w-eb';
  focusCalls = 0;
  selectionRangeCalls = 0;
  ctrl.targetMenuHandlers().onSearch('w-eb');
  assert.equal(focusCalls, 0, '聚焦编辑时 onSearch 不重复 focus()');
  assert.equal(selectionRangeCalls, 0, '聚焦编辑时 onSearch 不调用 setSelectionRange() 把光标跳到末尾');
  assert.equal(root.querySelector('.ai-pick-search-inp'), search, '仍为同一 input 实例');

  // 点清空按钮 .ai-pick-qx 的 mousedown 不应被 searchRow preventDefault 吞掉
  const clearBtn = searchRow.querySelector('.ai-pick-qx');
  assert.ok(clearBtn);
  const qxDown = searchRow.dispatchEvent({ type: 'mousedown', target: clearBtn });
  assert.equal(qxDown.defaultPrevented, false, '点击清空按钮不走 searchRow 的 preventDefault');

  // 3) onClearSearch：即使焦点在搜索框内且有挂起防抖，也能清空 search.value、取消防抖并保留焦点
  search.value = 'prod';
  search.dispatchEvent({ type: 'input' });
  assert.equal(timers.pending, 1);
  focusCalls = 0;
  ctrl.targetMenuHandlers().onClearSearch();
  assert.equal(ctrl.getTargetMenuQuery(), '', 'query 已清空');
  assert.equal(search.value, '', '即使聚焦在搜索框内，onClearSearch 也能清空 search.value');
  assert.equal(timers.pending, 0, 'onClearSearch 取消待触发防抖');
  assert.equal(doc.activeElement, search, '清空后焦点保留在搜索框');
  assert.equal(focusCalls, 1, 'onClearSearch 显式保留 input.focus()');
  assert.equal(root.querySelectorAll('.ai-pick-qx').length, 0, '清空后移除清空按钮');
});

test('F2：断链主机行、胶囊与底栏保留短文案「已断开」，并在 title 提示完整断链原因', async () => {
  const { ui, root, triggerLat } = await mountUi();
  const hosts = [
    row('h1', 'web-prod-01', {
      checked: true,
      linkState: 'disconnected',
      errorText: '对端主动断开',
      errorDetail: '对端主动断开：对端断开(ByApplication): kicked',
    }),
  ];
  const groups = [{
    name: '生产环境', keys: ['h1'], hosts, totalCount: 1, selectedCount: 1,
    connectedCount: 0, pickableCount: 1, allConnected: false, action: 'connect', expanded: true,
  }];
  ui.renderTargetMenu({
    scope: ['h1'], scopeCount: 1, totalCount: 1, query: '', hosts, groups, disconnectedCount: 1,
  }, {});

  const r = root.querySelector('.ai-pick-host-v2[data-host-id="h1"]');
  assert.equal(r.querySelector('.ai-pick-host-meta').textContent, '已断开', '行内短文案保持「已断开」');
  assert.match(r.title, /对端主动断开：对端断开\(ByApplication\): kicked/, '行 title 含完整断链详情');
  assert.equal(r.querySelector('.ai-pick-host-meta').title, '对端主动断开：对端断开(ByApplication): kicked');

  const chip = root.querySelector('.ai-pick-chip');
  assert.match(chip.title, /已断开（对端主动断开：对端断开\(ByApplication\): kicked）/, '胶囊 title 含断链详情');

  ui.updateTargetBar({
    kind: 'single',
    count: 1,
    tone: 'warn',
    disconnectedCount: 1,
    hostSummary: 'web-prod-01',
    hostLabel: 'web-prod-01',
    singleHost: { name: 'web-prod-01' },
    singleLink: {
      status: 'disconnected',
      error: '对端主动断开',
      errorDetail: '对端主动断开：对端断开(ByApplication): kicked',
      latencyMs: null,
    },
    ariaLabel: '会话主机范围: web-prod-01',
  });
  assert.equal(triggerLat.textContent, '已断开', '底栏短文案保持「已断开」');
  assert.match(triggerLat.title, /对端主动断开：对端断开\(ByApplication\): kicked/, '底栏 title 含断链详情');
});

test('F6：已连接主机行鼠标双击（detail 1 → 2 → dblclick）只触发 onSelectOnlyHost，绝不先断开再重连', async () => {
  const timers = createFakeTimers();
  const { ui, root } = await mountUi({ timers });
  let disconnectCalls = 0;
  let onlyCalls = [];
  const handlers = {
    onConnectHost: () => {},
    onDisconnectHost: () => { disconnectCalls += 1; },
    onSelectOnlyHost: (id) => { onlyCalls.push(id); },
  };
  const hosts = [
    row('h1', 'web-prod-01', { checked: true, linkState: 'connected', latencyMs: 22 }),
  ];
  const groups = [{
    name: '生产环境', keys: ['h1'], hosts, totalCount: 1, selectedCount: 1,
    connectedCount: 1, pickableCount: 1, allConnected: true, action: 'disconnect', expanded: true,
  }];
  ui.renderTargetMenu({ scope: ['h1'], scopeCount: 1, totalCount: 1, query: '', hosts, groups }, handlers);

  const r = root.querySelector('.ai-pick-host-v2[data-host-id="h1"]');

  // 真实鼠标双击序列：click(detail:1) → click(detail:2) → dblclick
  r.dispatchEvent({ type: 'click', detail: 1, bubbles: false, target: r });
  assert.equal(disconnectCalls, 0, '首次点击延迟 180ms，不立即断开');
  assert.equal(timers.pending, 1);
  r.dispatchEvent({ type: 'click', detail: 2, bubbles: false, target: r });
  assert.equal(timers.pending, 0, 'detail>=2 取消挂起的单击定时器');
  r.dispatchEvent({ type: 'dblclick', detail: 2, bubbles: false, target: r });
  timers.flushAll();
  assert.deepEqual(onlyCalls, ['h1'], '双击触发一次 onSelectOnlyHost');
  assert.equal(disconnectCalls, 0, '整个双击过程绝不调用 onDisconnectHost');

  // 真实鼠标单击（detail:1）超时后仍正常触发断开
  r.dispatchEvent({ type: 'click', detail: 1, bubbles: false, target: r });
  assert.equal(disconnectCalls, 0);
  timers.flushAll();
  assert.equal(disconnectCalls, 1, '单击满 180ms 后正常触发断开');

  // 键盘/程序化点击（无 detail）保持同步触发
  r.click();
  assert.equal(disconnectCalls, 2, '无 detail 的键盘/合成点击保持同步');
});
