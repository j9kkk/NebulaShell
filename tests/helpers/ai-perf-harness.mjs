// ai-perf 真实模块运行时 harness(从 tests/ai-perf.test.mjs 抽出,保持测试文件单一职责<600行)。
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadVmGraph } from './vm-graph.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

class Element {
  constructor() {
    this.value = ''; this.children = []; this.dataset = {}; this.disabled = false;
    this.parentNode = null; this.style = {}; this.offsetWidth = 200; this.offsetHeight = 150;
    this._text = ''; this._html = ''; this.listeners = new Map();
    this._textWrites = 0; this._htmlWrites = 0;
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
    for (const c of String(value || '').split(/\s+/).filter(Boolean)) this._classes.add(c);
  }
  set textContent(value) { this._text = String(value); this._html = ''; this._textWrites += 1; }
  get textContent() { return this._text; }
  set innerHTML(value) {
    this._html = String(value);
    this._text = this._html.replace(/<[^>]+>/g, '');
    this._htmlWrites += 1;
    this.children = [];
  }
  get innerHTML() { return this._html; }
  get parentElement() { return this.parentNode; }
  get firstChild() { return this.children[0] || null; }
  getBoundingClientRect() {
    return { top: 100, bottom: 120, left: 200, right: 300, width: 100, height: 20 };
  }
  get previousElementSibling() {
    const siblings = this.parentNode?.children;
    if (!siblings) return null;
    const i = siblings.indexOf(this);
    return i > 0 ? siblings[i - 1] : null;
  }
  get nextElementSibling() {
    const siblings = this.parentNode?.children;
    if (!siblings) return null;
    const i = siblings.indexOf(this);
    return i >= 0 && i < siblings.length - 1 ? siblings[i + 1] : null;
  }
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
        const span = new Element();
        span.textContent = n;
        this.appendChild(span);
      } else if (n) {
        this.appendChild(n);
      }
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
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
    this.removed = true;
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  setAttribute(k, v) {
    if (!this._attrs) this._attrs = new Map();
    this._attrs.set(k, String(v));
  }
  getAttribute(k) { return this._attrs?.get(k) || null; }
  removeAttribute(k) { this._attrs?.delete(k); }
  hasAttribute(k) { return !!this._attrs?.has(k); }
  matches(selector) {
    if (!selector) return false;
    const compound = /^\.([\w-]+)(\[[^\]]+\])$/.exec(selector);
    if (compound) {
      if (!this.classList.contains(compound[1])) return false;
      return this.matches(compound[2]);
    }
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const m = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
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
    if (this.parts?.[selector]) return this.parts[selector];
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
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export async function setupAiRuntime() {
  const doc = { querySelector: null, querySelectorAll: null, createElement: null, createTextNode: null, activeElement: null, addEventListener() {} };
  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) {
      const el = new Element();
      el.ownerDocument = doc;
      if (selector.startsWith('#')) el.id = selector.slice(1);
      else if (selector.startsWith('.')) el.className = selector.slice(1);
      elements.set(selector, el);
    }
    return elements.get(selector);
  };
  doc.querySelector = $;
  doc.querySelectorAll = (sel) => { const el = $(sel); return el ? [el] : []; };
  doc.createElement = () => { const el = new Element(); el.ownerDocument = doc; return el; };
  doc.createTextNode = (text) => { const el = new Element(); el.ownerDocument = doc; el.textContent = text; return el; };

  const timers = new Map();
  let timerId = 0;
  const state = {
    settings: { ai: { provider: 'custom', protocol: 'openai', baseUrl: 'https://saved.example/v1', model: 'm1', models: ['m1', 'm2'], apiKeySet: true } },
    aiSelected: [], aiModels: [], sessions: new Map(), hosts: [],
  };
  const context = vm.createContext({
    console, crypto: webcrypto, performance, Date,
    document: doc,
    window: { innerWidth: 1024, innerHeight: 768, addEventListener() {} },
    CSS: { escape: (x) => x },
    setTimeout: (cb, ms) => { const id = ++timerId; timers.set(id, { cb, ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    cancelAnimationFrame: () => {},
    structuredClone,
  });

  const core = new vm.SyntheticModule(
    ['$', 'state', 'api', 'toast', 'openModal', 'closeModal', 'copyText', 'askConfirm', 'askPrompt', 'showCtxMenu'],
    function () {
      this.setExport('$', $);
      this.setExport('state', state);
      this.setExport('toast', () => {});
      this.setExport('showCtxMenu', () => {});
      this.setExport('copyText', async () => true);
      this.setExport('askConfirm', async () => true);
      this.setExport('askPrompt', async (title, defaultValue = '') => defaultValue);
      this.setExport('openModal', (id) => $(id).classList.remove('hidden'));
      this.setExport('closeModal', (id) => $(id).classList.add('hidden'));
      this.setExport('api', async (channel, payload = {}) => ({ requestId: payload.requestId }));
    }, { context });

  const hostUtil = new vm.SyntheticModule(['escapeHtml'], function () {
    this.setExport('escapeHtml', escapeHtml);
  }, { context });

  const popover = new vm.SyntheticModule(['openAnchoredPopover', 'closeAnchoredPopover'], function () {
    this.setExport('openAnchoredPopover', ({ el, trigger } = {}) => {
      el?.classList.remove('hidden');
      trigger?.setAttribute('aria-expanded', 'true');
      return true;
    });
    this.setExport('closeAnchoredPopover', (id) => {
      const el = $(`#${id}`);
      if (!el) return false;
      el.classList.add('hidden');
      return true;
    });
  }, { context });

  const overlayManager = new vm.SyntheticModule(['openOverlay', 'closeOverlay'], function () {
    this.setExport('openOverlay', () => true);
    this.setExport('closeOverlay', () => true);
  }, { context });

  const agentRun = new vm.SyntheticModule(
    ['agentAvailable', 'agentBinding', 'refreshAgentHostBar', 'runAgentSend', 'syncComposerScopeCheck', 'setAgentRunBridge'],
    function () {
      this.setExport('agentAvailable', () => false);
      this.setExport('agentBinding', () => ({ session: null }));
      this.setExport('refreshAgentHostBar', () => {});
      this.setExport('runAgentSend', async () => {});
      this.setExport('syncComposerScopeCheck', () => 0);
      this.setExport('setAgentRunBridge', () => {});
    }, { context });

  const composer = new vm.SyntheticModule(
    ['clearComposer', 'createChipElement', 'getComposerChips', 'getComposerDraft', 'getComposerMentions', 'getComposerSegs', 'getComposerText', 'setComposerSegs'],
    function () {
      this.setExport('clearComposer', () => {});
      this.setExport('createChipElement', () => doc.createElement('span'));
      this.setExport('getComposerChips', () => []);
      this.setExport('getComposerDraft', () => '');
      this.setExport('getComposerMentions', () => []);
      this.setExport('getComposerSegs', (el) => (el && String(el.value || '') ? [{ type: 'text', text: String(el.value) }] : []));
      this.setExport('getComposerText', (el) => (el ? String(el.value || '') : ''));
      this.setExport('setComposerSegs', () => {});
    }, { context });

  const aiLinks = new vm.SyntheticModule(['clearThreadLinks', 'connectedAiHostKeys'], function () {
    this.setExport('clearThreadLinks', (thread) => { if (thread) thread.scope = []; return 0; });
    this.setExport('connectedAiHostKeys', () => []);
  }, { context });

  const terminal = new vm.SyntheticModule(['getCommandBlockTarget', 'commandBlockTargetStatus', 'submitCommandBlock'], function () {
    const unavailable = { ok: false, reason: '当前没有活动终端会话' };
    this.setExport('getCommandBlockTarget', () => unavailable);
    this.setExport('commandBlockTargetStatus', () => unavailable);
    this.setExport('submitCommandBlock', async () => unavailable);
  }, { context });

  const snippets = new vm.SyntheticModule(['addSnippetFromCmd'], function () {
    this.setExport('addSnippetFromCmd', async () => true);
  }, { context });

  // 安装 state.aiThreads / activeThreadId 以及 aiHistory/aiReq 只读视图(与真实入口一致)。
  const threadStateMod = new vm.SourceTextModule(readFileSync(join(ROOT, 'src/shared/ai-thread-state.js'), 'utf8'), { context });
  await threadStateMod.link(() => {});
  await threadStateMod.evaluate();
  threadStateMod.namespace.installAiThreadState(state);

  const { namespace: ai } = await loadVmGraph('src/modules/ai.js', {
    context,
    stubs: {
      './core.js': core,
      './popover.js': popover,
      './overlay-manager.js': overlayManager,
      './ai-agent-run.js': agentRun,
      './ai-composer.js': composer,
      './ai-links.js': aiLinks,
      './terminal.js': terminal,
      './snippets.js': snippets,
      '../shared/host-util.js': hostUtil,
    },
  });

  const flushTimers = () => {
    const pending = [...timers.values()];
    timers.clear();
    for (const t of pending) t.cb();
    return pending.map((t) => t.ms);
  };
  return { ai, state, $, doc, timers, flushTimers };
}
