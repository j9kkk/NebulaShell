// Focused frontend module tests: DOM/event/observer adapters, no browser or IPC service.
// Run: node --experimental-vm-modules --test tests/interaction-ux.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { posix } from 'node:path';
import { captureCommandRegistry, importedSpecs, loadContextMenus, loadEntryWiring } from './helpers/entry-wiring.mjs';
import { ctxSections } from '../src/shared/menu-spec.js';
import { attachDomInspect } from './helpers/dom-inspect.mjs';

class DomEvent {
  constructor(type, init = {}) {
    Object.assign(this, { type, bubbles: false, cancelable: true, defaultPrevented: false }, init);
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
  stopImmediatePropagation() { this.immediate = true; this.stopped = true; }
}

class EventTargetAdapter {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, callback, options = false) {
    const capture = typeof options === 'boolean' ? options : !!options.capture;
    const entries = this.listeners.get(type) || [];
    if (!entries.some((entry) => entry.callback === callback && entry.capture === capture)) {
      entries.push({ callback, capture });
    }
    this.listeners.set(type, entries);
  }
  removeEventListener(type, callback, options = false) {
    const capture = typeof options === 'boolean' ? options : !!options.capture;
    this.listeners.set(type, (this.listeners.get(type) || []).filter((entry) => entry.callback !== callback || entry.capture !== capture));
  }
  dispatchEvent(event) {
    event.target ||= this;
    const path = [];
    for (let node = this.parentNode; node; node = node.parentNode) path.push(node);
    const invoke = (node, capture) => {
      event.currentTarget = node;
      for (const entry of [...(node.listeners.get(event.type) || [])]) {
        if (entry.capture === capture) entry.callback.call(node, event);
        if (event.immediate) break;
      }
    };
    for (const node of [...path].reverse()) {
      invoke(node, true);
      if (event.stopped) return !event.defaultPrevented;
    }
    invoke(this, true);
    if (!event.immediate) invoke(this, false);
    if (event.bubbles && !event.stopped) {
      for (const node of path) {
        invoke(node, false);
        if (event.stopped) break;
      }
    }
    return !event.defaultPrevented;
  }
}

// Only the CSS subset used by these four modules is needed (including :not and descendants).
function matchesCompound(element, selector) {
  let valid = true;
  selector = selector.replace(/:not\(([^)]+)\)/g, (_, inner) => {
    if (matchesCompound(element, inner)) valid = false;
    return '';
  });
  selector = selector.replace(/:disabled/g, () => { valid &&= element.disabled; return ''; });
  selector = selector.replace(/\[([^\]=]+)(?:=["']?([^"'\]]*)["']?)?\]/g, (_, name, value) => {
    valid &&= element.hasAttribute(name) && (value === undefined || element.getAttribute(name) === value);
    return '';
  });
  selector = selector.replace(/#([\w-]+)/g, (_, id) => { valid &&= element.id === id; return ''; });
  selector = selector.replace(/\.([\w-]+)/g, (_, name) => { valid &&= element.classList.contains(name); return ''; });
  return valid && (!selector || selector === '*' || element.tagName === selector.toUpperCase());
}

class Element extends EventTargetAdapter {
  constructor(document, tag = 'div') {
    super();
    this.ownerDocument = document; this.tagName = tag.toUpperCase(); this.children = [];
    this.dataset = {}; this.attributes = new Map(); this.style = {}; this.disabled = false;
    this.inert = false; this.value = ''; this.scrollTop = 0; this._text = ''; this._className = '';
    this.rect = { left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100 };
    const updateClass = (names) => { this.className = [...names].join(' '); };
    const classes = () => new Set(this.className.split(/\s+/).filter(Boolean));
    this.classList = {
      contains: (name) => classes().has(name),
      add: (...names) => { const next = classes(); names.forEach((name) => next.add(name)); updateClass(next); },
      remove: (...names) => { const next = classes(); names.forEach((name) => next.delete(name)); updateClass(next); },
      toggle: (name, force) => {
        const next = classes(); const on = force ?? !next.has(name);
        if (on) next.add(name); else next.delete(name);
        updateClass(next); return on;
      },
    };
  }
  get className() { return this._className; }
  set className(value) {
    if (this._className === String(value)) return;
    this._className = String(value); this.ownerDocument?.notifyMutation(this);
  }
  get id() { return this.attributes.get('id') || ''; }
  set id(value) { this.attributes.set('id', value); }
  get isConnected() { return !!this.parentNode && (this.parentNode === this.ownerDocument || this.parentNode.isConnected); }
  get nextElementSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] || null; }
  set textContent(value) { this._text = String(value); this.children.forEach((child) => { child.parentNode = null; }); this.children = []; }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  get innerHTML() { return this._html || ''; }
  set innerHTML(value) {
    this.textContent = '';
    this._html = String(value);
    // Context menu markup consists of simple spans; no general HTML parser is needed.
    for (const match of String(value).matchAll(/<span class="([^"]+)"><\/span>/g)) {
      const span = this.ownerDocument.createElement('span'); span.className = match[1]; this.appendChild(span);
    }
  }
  setAttribute(name, value) {
    if (name === 'class') { this.className = value; return; }
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = String(value);
    else this.attributes.set(name, String(value));
    if (name === 'open') this.ownerDocument.notifyMutation(this, 'attributes', [], [], name);
  }
  getAttribute(name) {
    if (name.startsWith('data-')) return this.dataset[name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] ?? null;
    if (name === 'class') return this.className;
    if (name === 'type') return this.type ?? this.attributes.get(name) ?? null;
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  removeAttribute(name) {
    const changed = this.attributes.delete(name);
    if (changed && name === 'open') this.ownerDocument.notifyMutation(this, 'attributes', [], [], name);
  }
  get open() { return this.hasAttribute('open'); }
  set open(value) { if (value) this.setAttribute('open', ''); else this.removeAttribute('open'); }
  showModal() {
    assert.equal(this.tagName, 'DIALOG'); this.open = true;
    (this.querySelector('button:not(:disabled), input:not(:disabled)') || this).focus();
  }
  close() {
    assert.equal(this.tagName, 'DIALOG');
    if (!this.open) return;
    this.open = false;
    queueMicrotask(() => this.dispatchEvent(new DomEvent('close')));
  }
  appendChild(child) {
    child.remove(); child.parentNode = this; this.children.push(child);
    this.ownerDocument.notifyMutation(this, 'childList', [child]);
    return child;
  }
  // toast(core.js)用 el.append(icon, body):与 appendChild 等价的桩。
  append(...nodes) { for (const n of nodes) this.appendChild(n); }
  remove() {
    const parent = this.parentNode;
    if (parent) parent.children.splice(parent.children.indexOf(this), 1);
    this.parentNode = null;
    if (parent) this.ownerDocument.notifyMutation(parent, 'childList', [], [this]);
  }
  contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
  matches(selector) {
    return selector.split(',').some((part) => {
      const tokens = part.trim().split(/\s+(?![^\[]*\])/);
      if (!matchesCompound(this, tokens.pop())) return false;
      let ancestor = this.parentNode;
      while (tokens.length) {
        const token = tokens.pop();
        while (ancestor instanceof Element && !matchesCompound(ancestor, token)) ancestor = ancestor.parentNode;
        if (!(ancestor instanceof Element)) return false;
        ancestor = ancestor.parentNode;
      }
      return true;
    });
  }
  closest(selector) {
    for (let node = this; node instanceof Element; node = node.parentNode) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const matches = [];
    for (const child of this.children) {
      if (child.matches(selector)) matches.push(child);
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  get offsetWidth() { return Math.round(this.rect.width); }
  get offsetHeight() { return Math.round(this.rect.height); }
  getBoundingClientRect() { return this.rect; }
  getClientRects() { return this.isConnected && !this.closest('.hidden') ? [this.rect] : []; }
  focus(options) {
    this.lastFocusOptions = options;
    for (let node = this; node instanceof Element; node = node.parentNode) if (node.inert) return;
    if (!this.isConnected || this.disabled || this.closest('.hidden')) return;
    if (this.ownerDocument.activeElement === this) return;
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(new DomEvent('focusin', { bubbles: true }));
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  click() { if (!this.disabled) this.dispatchEvent(new DomEvent('click', { bubbles: true })); }
  scrollIntoView(options) { this.lastScroll = options; }
}

class DocumentAdapter extends EventTargetAdapter {
  constructor() {
    super(); this.children = []; this.observers = []; this.pendingMutation = false; this.mutationRecords = []; this.observerDeliveries = 0;
    this.body = new Element(this, 'body'); this.body.parentNode = this; this.children.push(this.body);
    this.activeElement = this.body;
  }
  createElement(tag) { return new Element(this, tag); }
  querySelectorAll(selector) { return this.body.querySelectorAll(selector); }
  querySelector(selector) { return this.body.querySelector(selector); }
  getElementById(id) { return this.querySelector(`#${id}`); }
  notifyMutation(target, type = 'attributes', addedNodes = [], removedNodes = [], attributeName = 'class') {
    if (!target.isConnected || !this.observers.length) return;
    this.mutationRecords.push({ type, target, attributeName: type === 'attributes' ? attributeName : null, addedNodes, removedNodes });
    if (this.pendingMutation) return;
    this.pendingMutation = true;
    queueMicrotask(() => {
      this.pendingMutation = false; this.observerDeliveries++;
      const records = this.mutationRecords.splice(0);
      for (const callback of this.observers) callback(records);
    });
  }
}
attachDomInspect(EventTargetAdapter, Element, DocumentAdapter);

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const key = (target, name, init = {}) => {
  const event = new DomEvent('keydown', { key: name, bubbles: true, ...init }); target.dispatchEvent(event); return event;
};
const backdrop = (target) => target.dispatchEvent(new DomEvent('mousedown', { bubbles: true }));
const plain = (value) => JSON.parse(JSON.stringify(value));

async function setup({ platform = 'darwin', width = 800, height = 600 } = {}) {
  const document = new DocumentAdapter();
  const window = new EventTargetAdapter();
  Object.assign(window, { innerWidth: width, innerHeight: height, nebula: { platform } });
  const timers = new Map(); let timerId = 0;
  // 可控时钟:core.js 的「按一下收起后 300ms 内不再弹开」是墙钟语义,
  // 用真实 performance.now() 判断会让单测在高负载下随机变红(点击比 300ms 慢就重开)。
  let clockNow = 0;
  const clock = { now: () => clockNow, advance: (ms) => (clockNow += ms) };
  const context = vm.createContext({
    console, document, window, navigator: { userAgent: '' }, Event: DomEvent, performance: clock,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { document.observers.push(this.callback); }
    },
    setTimeout: (callback) => { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout: (id) => timers.delete(id),
  });
  const cache = new Map();
  async function load(name) {
    // '../shared/...' 从 modules/ 出发解析;其余仍按 modules/ 内相对名
    const file = name.startsWith('../')
      ? name.replace('../', '../src/')   // '../shared/x.js' → '../src/shared/x.js'
      : `../src/modules/${name}`;
    if (!cache.has(name)) cache.set(name, new vm.SourceTextModule(
      await readFile(new URL(file, import.meta.url), 'utf8'), { context, identifier: name },
    ));
    return cache.get(name);
  }
  const resolvedNames = new Map();
  const resolveSpec = (specifier, referencingModule) => {
    if (!specifier.startsWith('.')) return specifier;
    const parent = (referencingModule && referencingModule.identifier) || 'menubar.js';
    let rel = posix.normalize(posix.join(posix.dirname(parent), specifier));
    if (rel.startsWith('./')) rel = rel.slice(2);
    resolvedNames.set(`${parent} -> ${specifier}`, rel);
    return rel;
  };
  const entryModule = await load('menubar.js');
  await entryModule.link((specifier, ref) => load(resolveSpec(specifier, ref)));
  await entryModule.evaluate();
  const core = cache.get('core.js').namespace;
  const interaction = cache.get('interaction.js').namespace;
  const commands = cache.get('commands.js').namespace;
  const menubar = entryModule.namespace;
  const add = (parent, tag, id = '', classes = '') => {
    const element = document.createElement(tag); element.id = id; element.className = classes; parent.appendChild(element); return element;
  };
  const app = add(document.body, 'main', 'app');
  const trigger = add(app, 'button', 'dialog-trigger');
  const ctx = add(document.body, 'div', 'ctx-menu', 'hidden');
  add(document.body, 'div', 'toasts');
  const confirm = add(document.body, 'div', 'modal-confirm', 'modal hidden');
  add(confirm, 'h3', 'confirm-title'); add(confirm, 'p', 'confirm-message');
  const cancelConfirm = add(confirm, 'button', 'btn-confirm-cancel');
  const okConfirm = add(confirm, 'button', 'btn-confirm-ok');
  const prompt = add(document.body, 'div', 'modal-prompt', 'modal hidden');
  add(prompt, 'h3', 'prompt-title'); add(prompt, 'p', 'prompt-message');
  const input = add(prompt, 'input', 'prompt-input');
  add(prompt, 'label', 'prompt-hint');
  const cancelPrompt = add(prompt, 'button', 'btn-prompt-cancel');
  const okPrompt = add(prompt, 'button', 'btn-prompt-ok');
  // 常驻菜单容器(role=menu):里面的命令项走菜单语义(aria-disabled 保持可聚焦、menuitemcheckbox)
  const menuBox = add(app, 'div', 'test-menu');
  menuBox.setAttribute('role', 'menu');
  const root = add(menuBox, 'div');
  core.bindModalInteractions(); trigger.focus();
  return {
    core, interaction, commands, menubar, document, window, add, timers, app, trigger, ctx,
    confirm, cancelConfirm, okConfirm, prompt, input, cancelPrompt, okPrompt, root, context, clock,
  };
}

test('platform modifier preserves macOS shell Ctrl and rejects mixed/Alt application modifiers', async () => {
  for (const platform of ['darwin', 'windows', 'linux']) {
    const { interaction, core } = await setup({ platform });
    const event = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
    const appKey = platform === 'darwin' ? 'metaKey' : 'ctrlKey';
    assert.equal(interaction.isAppModifier({ ...event, [appKey]: true }, platform), true);
    assert.equal(core.isAppModifier({ ...event, [appKey]: true, shiftKey: true }), true);
    assert.equal(core.isAppModifier({ ...event, ctrlKey: true, metaKey: true }), false);
    assert.equal(core.isAppModifier({ ...event, [appKey]: true, altKey: true }), false);
    assert.equal(core.isAppModifier(event), false);
    if (platform === 'darwin') {
      for (const shellKey of ['c', 'd', 'z', 'b', 'f', 'l']) {
        assert.equal(core.isAppModifier({ ...event, ctrlKey: true, key: shellKey }), false, `Ctrl+${shellKey} belongs to the shell`);
      }
      assert.equal(core.accel('mod+shift+d'), '⌘⇧D');
    } else {
      assert.equal(core.isAppModifier({ ...event, metaKey: true }), false);
      assert.equal(core.accel('mod+shift+d'), 'Ctrl+Shift+D');
    }
  }
});

test('editable target detection includes nested contenteditable but not ordinary buttons', async () => {
  const { interaction, add, app, trigger, input } = await setup();
  const editor = add(app, 'div'); editor.setAttribute('contenteditable', 'true');
  const child = add(editor, 'span');
  assert.equal(interaction.isEditableTarget(input), true);
  assert.equal(interaction.isEditableTarget(child), true);
  assert.equal(interaction.isEditableTarget(trigger), false);
  assert.equal(interaction.isEditableTarget(null), false);
});

test('document-level select-all is only the selectstart that lands on body/html, never an input, page text or button', async () => {
  const { interaction, document, add, app, trigger, input } = await setup();
  const text = add(app, 'p');
  assert.equal(interaction.isDocumentSelectAll({ target: document.body }), true);
  const html = { tagName: 'HTML' };
  assert.equal(interaction.isDocumentSelectAll({ target: html }, { body: document.body, documentElement: html }), true);
  assert.equal(interaction.isDocumentSelectAll({ target: input }), false);
  assert.equal(interaction.isDocumentSelectAll({ target: text }), false);
  assert.equal(interaction.isDocumentSelectAll({ target: trigger }), false);
  assert.equal(interaction.isDocumentSelectAll({ target: null }), false);
  assert.equal(interaction.isDocumentSelectAll(null), false);
  // 入口装配把它接到 document 的 selectstart 上并取消(实现位于 entry/ipc-listeners.js)
  const ipcSource = await readFile(new URL('../src/modules/entry/ipc-listeners.js', import.meta.url), 'utf8');
  assert.match(ipcSource, /document\.addEventListener\('selectstart', \(e\) => \{ if \(isDocumentSelectAll\(e\)\) e\.preventDefault\(\); \}\)/);
});

test('popup positioning aligns below, flips above, and clamps oversized popups and offscreen anchors', async () => {
  const { interaction } = await setup();
  const viewport = { width: 800, height: 600 };
  assert.deepEqual(plain(interaction.popupPosition({ right: 780, top: 40, bottom: 70 }, { width: 200, height: 100 }, viewport)),
    { left: 580, top: 70, width: 200, height: 100 });
  assert.deepEqual(plain(interaction.popupPosition({ right: 900, top: 550, bottom: 580 }, { width: 200, height: 150 }, viewport)),
    { left: 592, top: 400, width: 200, height: 150 });
  assert.deepEqual(plain(interaction.popupPosition({ right: -10, top: -20, bottom: -10 }, { width: 1200, height: 900 }, viewport)),
    { left: 8, top: 8, width: 784, height: 584 });
  assert.deepEqual(plain(interaction.popupPosition({ right: 0, top: 0, bottom: 0 }, { width: 20, height: 20 }, { width: 4, height: 4 })),
    { left: 8, top: 8, width: 0, height: 0 });
});

test('confirm Enter activates the CURRENT focused button after moving from initial cancel to OK', async () => {
  const { core, document, confirm, okConfirm, cancelConfirm, trigger } = await setup();
  const result = core.askConfirm('Trust a changed fingerprint?'); await flush();
  assert.equal(document.activeElement, cancelConfirm, 'danger defaults to cancel');
  okConfirm.focus(); const event = key(okConfirm, 'Enter');
  assert.equal(event.defaultPrevented, true);
  assert.equal(await result, true);
  assert.equal(confirm.classList.contains('hidden'), true);
  assert.equal(document.activeElement, trigger);
});

test('confirm Enter cancels after moving from initial OK to cancel, including explicit safe focus', async () => {
  const { core, document, okConfirm, cancelConfirm } = await setup();
  const result = core.askConfirm('Proceed?', { danger: false }); await flush();
  assert.equal(document.activeElement, okConfirm);
  cancelConfirm.focus(); key(cancelConfirm, 'Enter');
  assert.equal(await result, false);
  const safe = core.askConfirm('Trust?', { danger: false, defaultFocus: 'cancel' }); await flush();
  assert.equal(document.activeElement, cancelConfirm);
  key(cancelConfirm, 'Enter'); assert.equal(await safe, false);
});

test('confirm ignores IME Enter, then Escape settles and releases the next queued confirm', async () => {
  const { core, document, confirm, cancelConfirm, okConfirm } = await setup();
  const first = core.askConfirm('First'); const second = core.askConfirm('Second', { danger: false });
  await flush();
  assert.equal(document.querySelector('#confirm-message').textContent, 'First');
  const composed = key(cancelConfirm, 'Enter', { isComposing: true });
  assert.equal(composed.defaultPrevented, false);
  assert.equal(confirm.classList.contains('hidden'), false);
  key(cancelConfirm, 'Escape'); assert.equal(await first, false); await flush();
  assert.equal(document.querySelector('#confirm-message').textContent, 'Second');
  okConfirm.click(); assert.equal(await second, true);
  assert.equal((confirm.listeners.get('keydown') || []).length, 0);
});

test('prompt Escape cancels sensitive input and the queued prompt accepts a fresh value', async () => {
  const { core, document, input, prompt, okPrompt } = await setup();
  const first = core.askPrompt('Password'); const second = core.askPrompt('Name', { password: false, placeholder: 'name' });
  await flush(); input.value = 'secret';
  key(input, 'Escape'); assert.equal(await first, null); await flush();
  assert.equal(document.querySelector('#prompt-message').textContent, 'Name');
  assert.equal(input.value, ''); assert.equal(input.type, 'text'); assert.equal(input.placeholder, 'name');
  input.value = 'new name'; okPrompt.click(); assert.equal(await second, 'new name');
  assert.equal(input.value, ''); assert.equal(prompt.classList.contains('hidden'), true);
  assert.equal((input.listeners.get('keydown') || []).length, 0);
  assert.equal((okPrompt.listeners.get('click') || []).length, 0);
});

test('prompt defaults to plain text; password must be requested explicitly', async () => {
  const { core, input, okPrompt } = await setup();
  // 不传 opts:分组名/标签这类普通文本,输入必须是明文
  const plainPrompt = core.askPrompt('分组名称'); await flush();
  assert.equal(input.type, 'text'); assert.equal(input.autocomplete, 'off');
  input.value = '生产环境'; okPrompt.click(); assert.equal(await plainPrompt, '生产环境'); await flush();
  // 口令类调用方显式声明后才遮蔽
  const secret = core.askPrompt('口令', { password: true }); await flush();
  assert.equal(input.type, 'password'); assert.equal(input.autocomplete, 'new-password');
  okPrompt.click(); assert.equal(await secret, '');
});

test('setModalEscapeHandler consuming Escape keeps the modal open; false lets it close', async () => {
  const { core, document, confirm } = await setup();
  core.openModal(confirm); await flush();
  let consumed = true;
  core.setModalEscapeHandler('#modal-confirm', () => consumed);
  key(document.activeElement, 'Escape');
  assert.equal(confirm.classList.contains('hidden'), false, 'handler returning true keeps the modal open');
  consumed = false;
  key(document.activeElement, 'Escape');
  assert.equal(confirm.classList.contains('hidden'), true, 'handler returning false lets the modal close');
});

test('prompt backdrop dismissal settles its promise, ignores inside clicks, and does not stall its queue', async () => {
  const { core, input, prompt, cancelPrompt, okPrompt } = await setup();
  const first = core.askPrompt('First'); const second = core.askPrompt('Second'); await flush();
  backdrop(input); assert.equal(prompt.classList.contains('hidden'), false);
  backdrop(prompt); assert.equal(await first, null); await flush();
  input.value = 'second'; key(input, 'Enter'); assert.equal(await second, 'second');
  cancelPrompt.click(); okPrompt.click(); assert.equal(core.hasOpenModal(), false, 'stale handlers cannot reopen or resettle dialogs');
});

test('prompt validation keeps the modal open and composing Enter cannot submit', async () => {
  const { core, document, input, prompt } = await setup();
  const result = core.askPrompt('Required', { validate: (value) => value.trim() ? null : 'Value is required' }); await flush();
  key(input, 'Enter'); assert.equal(prompt.classList.contains('hidden'), false);
  assert.equal(document.querySelector('#toasts').children[0].querySelector('.toast-body').textContent, 'Value is required');
  input.value = 'valid'; key(input, 'Enter', { isComposing: true });
  assert.equal(prompt.classList.contains('hidden'), false);
  key(input, 'Enter'); assert.equal(await result, 'valid');
});

test('nested modals inert the app and lower modal, then restore each previous focus in order', async () => {
  const { core, document, app, trigger, confirm, prompt, cancelConfirm, input } = await setup();
  core.openModal(confirm);
  assert.equal(app.inert, true); assert.equal(confirm.inert, false); assert.equal(prompt.inert, true);
  assert.equal(document.body.classList.contains('modal-open'), true);
  assert.equal(confirm.getAttribute('role'), 'dialog');
  assert.equal(confirm.getAttribute('aria-modal'), 'true');
  assert.equal(confirm.getAttribute('aria-labelledby'), 'confirm-title');
  cancelConfirm.focus(); core.openModal(prompt);
  assert.equal(core.topModal(), prompt); assert.equal(confirm.inert, true); assert.equal(prompt.inert, false);
  assert.ok(Number(prompt.style.zIndex) > Number(confirm.style.zIndex));
  trigger.focus(); assert.equal(document.activeElement, input, 'inert app cannot steal modal focus');
  core.closeModal(prompt);
  assert.equal(document.activeElement, cancelConfirm); assert.equal(confirm.inert, false); assert.equal(app.inert, true);
  core.closeModal(confirm);
  assert.equal(app.inert, false); assert.equal(document.activeElement, trigger);
  assert.equal(document.body.classList.contains('modal-open'), false);
});

test('modal Tab wraps in both directions and closing a lower modal cannot steal focus from the top', async () => {
  const { core, document, confirm, prompt, cancelConfirm, okConfirm, input, okPrompt } = await setup();
  core.openModal(confirm);
  okConfirm.focus(); assert.equal(key(okConfirm, 'Tab').defaultPrevented, true); assert.equal(document.activeElement, cancelConfirm);
  key(cancelConfirm, 'Tab', { shiftKey: true }); assert.equal(document.activeElement, okConfirm);
  core.openModal(prompt); core.closeModal(confirm);
  assert.equal(core.topModal(), prompt); assert.equal(prompt.contains(document.activeElement), true);
  okPrompt.focus(); key(okPrompt, 'Tab'); assert.equal(document.activeElement, input);
  core.closeModal(prompt); assert.equal(core.hasOpenModal(), false);
});

test('class-revealed legacy modal gets dialog scope through the observer without repeated reopen', async () => {
  const { core, document, add, app, trigger } = await setup();
  const legacy = add(document.body, 'div', 'legacy-modal', 'modal hidden');
  const heading = add(legacy, 'h3'); add(legacy, 'button');
  legacy.classList.remove('hidden'); await flush();
  assert.equal(core.topModal(), legacy); assert.equal(app.inert, true);
  assert.equal(legacy.getAttribute('aria-labelledby'), heading.id); assert.equal(heading.id, 'legacy-modal-title');
  const order = legacy.dataset.modalOrder; const deliveries = document.observerDeliveries;
  await flush(); assert.equal(legacy.dataset.modalOrder, order); assert.equal(document.observerDeliveries, deliveries);
  core.closeModal(legacy); await flush(); assert.equal(document.activeElement, trigger); assert.equal(app.inert, false);
});

test('directly hiding a prompt settles cancellation, restores focus, and releases the queued prompt', async () => {
  const { core, document, prompt, input, trigger } = await setup();
  const first = core.askPrompt('Legacy hide'); const second = core.askPrompt('Next'); await flush();
  prompt.classList.add('hidden'); await flush(); assert.equal(await first, null);
  assert.equal(document.querySelector('#prompt-message').textContent, 'Next');
  assert.equal(document.activeElement, input);
  input.value = 'after hide'; key(input, 'Enter'); assert.equal(await second, 'after hide');
  assert.equal(document.activeElement, trigger);
});

test('observer tracks appended and removed modals and removal settles an active dialog', async () => {
  const { core, document, add, app, trigger, prompt } = await setup();
  const dynamic = document.createElement('div'); dynamic.id = 'dynamic-modal'; dynamic.className = 'modal';
  const visible = add(dynamic, 'button');
  document.body.appendChild(dynamic); await flush();
  assert.equal(core.topModal(), dynamic); assert.equal(document.activeElement, visible); assert.equal(app.inert, true);
  dynamic.remove(); await flush();
  assert.equal(core.hasOpenModal(), false); assert.equal(app.inert, false); assert.equal(document.activeElement, trigger);
  const result = core.askPrompt('Removed dialog'); await flush();
  prompt.remove(); await flush(); assert.equal(await result, null);
  assert.equal(app.inert, false); assert.equal(document.activeElement, trigger);
});

test('native dialog[open] becomes top modal and Escape cancels once before restoring underlying scope', async () => {
  const { core, document, add, app, confirm, cancelConfirm, trigger } = await setup();
  core.openModal(confirm); cancelConfirm.focus(); await flush();
  const sheet = document.createElement('dialog'); sheet.id = 'upload-conflict-dialog';
  sheet.className = 'upload-conflict';
  add(sheet, 'h3').textContent = 'Upload conflict';
  const skip = add(sheet, 'button'); skip.textContent = 'Skip (default)';
  add(sheet, 'button').textContent = 'Cancel remaining queue';
  let dismissals = 0; let settlements = 0; let closeEvents = 0; let finished = false; let resolve;
  const cancellation = new Promise((done) => { resolve = done; });
  // Match the collision sheet's idempotent finish + native close + removal lifecycle.
  const finish = (policy) => {
    if (finished) return;
    finished = true; settlements++;
    sheet.close(); sheet.remove(); resolve(policy);
  };
  sheet.addEventListener('close', () => { closeEvents++; finish('cancel'); });
  core.setModalDismissHandler(sheet, () => { dismissals++; finish('cancel'); });
  document.body.appendChild(sheet); sheet.showModal(); skip.focus(); await flush();
  assert.equal(sheet.open, true); assert.equal(sheet.matches('dialog[open]'), true);
  assert.equal(core.topModal(), sheet); assert.equal(confirm.inert, true); assert.equal(sheet.inert, false);
  assert.equal(app.inert, true); assert.equal(sheet.contains(document.activeElement), true);
  assert.equal(document.activeElement, skip, 'default collision action stays focused within native scope');
  const escape = key(document.activeElement, 'Escape');
  assert.equal(escape.defaultPrevented, true); assert.equal(await cancellation, 'cancel'); await flush();
  assert.equal(dismissals, 1); assert.equal(settlements, 1); assert.equal(closeEvents, 1);
  assert.equal(sheet.open, false); assert.equal(sheet.isConnected, false);
  assert.equal(core.topModal(), confirm); assert.equal(confirm.inert, false); assert.equal(app.inert, true);
  assert.equal(confirm.contains(document.activeElement), true, 'native close/removal returns focus to underlying modal');
  core.closeModal(sheet); await flush();
  assert.equal(dismissals, 1, 'close event and observer removal must not invoke cancellation again');
  assert.equal(settlements, 1);
  core.closeModal(confirm); await flush();
  assert.equal(app.inert, false); assert.equal(document.activeElement, trigger);
});

test('unrelated DOM churn cannot reopen a modal, move its focus, or emit modal-scope changes', async () => {
  const { core, document, add, app, confirm, okConfirm } = await setup();
  core.openModal(confirm); await flush(); okConfirm.focus();
  const order = confirm.dataset.modalOrder; let scopeEvents = 0;
  document.addEventListener('nebula:modal-scope', () => { scopeEvents++; });
  const terminal = add(app, 'div'); terminal.className = 'terminal';
  add(terminal, 'span').textContent = 'new terminal output'; terminal.classList.add('rendered');
  await flush();
  assert.equal(confirm.dataset.modalOrder, order); assert.equal(document.activeElement, okConfirm); assert.equal(scopeEvents, 0);
  core.closeModal(confirm); await flush();
});

test('a dismiss handler that closes its own modal does not recurse; returning false still blocks', async () => {
  const { core, add, app, confirm } = await setup();
  // 设置窗口的 dismiss handler(dismissSettings)会经 closeAiSettings 再调一次
  // closeModal —— 闸门不可重入时就是无限递归:Esc 关不掉、保存抛
  // "Maximum call stack size exceeded"。
  core.openModal(confirm); await flush();
  let calls = 0;
  core.setModalDismissHandler(confirm, () => { calls++; core.closeModal(confirm); });
  core.closeModal(confirm); await flush();
  assert.equal(calls, 1, 'handler must run exactly once, not recursively');
  assert.equal(confirm.classList.contains('hidden'), true, 'the outer closeModal still closes it');
  // 闸门语义不变:handler 明确返回 false 时不关
  core.openModal(confirm); await flush();
  core.setModalDismissHandler(confirm, () => false);
  core.closeModal(confirm); await flush();
  assert.equal(confirm.classList.contains('hidden'), false, 'false from the handler blocks closing');
});

test('command availability rejects unknown, disconnected/disabled, and modal-blocked actions without executing', async () => {
  const { core, commands, add, app, confirm } = await setup();
  let connected = false; let runs = 0;
  const split = add(app, 'button', 'btn-split'); split.dataset.command = 'split';
  commands.registerCommand('split', { label: 'Split', enabled: () => connected, reason: 'Connect first', run: () => { runs++; } });
  commands.bindCommandButtons();
  assert.equal(commands.commandState('missing'), null); assert.equal(await commands.executeCommand('missing'), false);
  assert.equal(split.disabled, true); assert.equal(split.getAttribute('aria-description'), 'Connect first');
  assert.equal(split.title, 'Connect first', 'standalone buttons surface the reason in their title');
  assert.equal(await commands.executeCommand('split'), false); assert.equal(runs, 0);
  connected = true; commands.refreshCommandStates(); assert.equal(split.disabled, false); assert.equal(split.hasAttribute('aria-description'), false);
  core.openModal(confirm); commands.refreshCommandStates();
  assert.equal(split.disabled, true); assert.equal(split.getAttribute('aria-description'), '请先关闭对话框');
  assert.equal(await commands.executeCommand('split'), false); assert.equal(runs, 0);
  core.closeModal(confirm); commands.refreshCommandStates();
  assert.equal(await commands.executeCommand('split'), true); assert.equal(runs, 1);
});

test('terminal state notifications refresh the real statusbar session button after async connection', async () => {
  const { core, commands, document, window, add, app, confirm, root } = await setup();
  const tile = add(root, 'button', 'btn-tile-tabs'); tile.dataset.command = 'workspace.tile';
  add(tile, 'span', '', 'mm-label'); add(tile, 'span', '', 'mm-state');
  for (const id of ['btn-newtab', 'btn-reconnect', 'btn-disconnect',
    'btn-add-host', 'btn-welcome-add', 'btn-cloud-import', 'btn-welcome-cloud', 'btn-host-manage']) add(app, 'button', id);
  add(app, 'aside', 'sidebar'); add(app, 'aside', 'ai-panel', 'hidden');
  // 状态栏的录制入口已收进「⋯ 更多会话操作」菜单(隐藏代理按钮已下线),这里用一颗
  // data-command="session.record" 的常驻按钮验证同一件事:可用状态必须跟着
  // nebula:state-change 刷新,而不是只在启动时算一次。
  const logBtn = add(app, 'button', 'status-session-log');
  logBtn.dataset.command = 'session.record';
  const session = { status: 'connecting', logActive: false, logBusy: false };
  const state = { sessions: new Map([['session', session]]), activeId: 'session', panes: new Map(), tabs: new Map([['tab', {}]]), workspace: { mode: 'single' } };
  let runs = 0;
  const context = vm.createContext({
    ...core, ...commands, document, window, state, CustomEvent: DomEvent,
    activeTab: () => ({ layout: {} }), leafCount: () => 1, maxPaneCapacity: () => 2,
    splitActive: () => {},
    toggleTabTiling: () => { state.workspace.mode = state.workspace.mode === 'single' ? 'tiled' : 'single'; },
  });
  for (const name of ['newTabWithPicker', 'autoLayoutTab', 'closeCurrent', 'toggleFilePanel', 'reconnectSession', 'toggleReadonly', 'toggleSessionRecord', 'clearActiveTerm', 'openTermSearch', 'openBroadcastPicker', 'openBatchModal', 'openForwardModal', 'openHistoryModal', 'openSnippetsModal', 'openSettings', 'openFingerprints', 'openAbout', 'toggleSidebar',
    'openPalette', 'requestWindowClose', 'renameTab', 'aiDiagnose', 'openHostModal', 'openCloudImport', 'importHosts', 'exportHosts',
    'focusedPaneId', 'paneOwner', 'activateSession', 'hostManageItems', 'openTabList',
    'rightPanelOpen', 'rightTabShown', 'toggleRightPanel', 'toggleRightTab', 'setRightPanel',
    'activeRdpPane', 'disconnectRdpPane', 'reconnectRdpPane',
    'activeVncPane', 'disconnectVncPane', 'reconnectVncPane']) context[name] = () => {};
  context.toggleSessionRecord = () => { runs++; };
  context.openHostLibrary = () => {};
  context.renderHosts = () => {};
  context.uiPrefs = () => ({ favoriteHostIds: [], collapsedGroups: [], hostDensity: 'comfortable' });
  context.saveUiPrefs = () => {};
  // notifyTerminalStateChange 已随标签域拆到 terminal/tabs.js,直接取该真实模块的函数体。
  const terminalSource = await readFile(new URL('../src/modules/terminal/tabs.js', import.meta.url), 'utf8');
  const notifier = terminalSource.match(/^export function notifyTerminalStateChange\(\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(notifier);
  await loadEntryWiring(context);
  vm.runInContext(`${notifier.replace(/^export /, '')}`, context);
  assert.equal(logBtn.disabled, true, '还没连上时不允许录制');
  const tileOff = () => tile.getAttribute('aria-disabled') === 'true';
  assert.equal(tileOff(), true, 'one untiled tab cannot enable tiling');
  assert.equal(tile.disabled, false, 'menu items stay focusable while unavailable');
  assert.equal(tile.getAttribute('aria-description'), '需要至少 2 个标签');
  assert.equal(tile.getAttribute('aria-checked'), 'false');
  assert.equal(tile.querySelector('.mm-label').textContent, '标签平铺');
  assert.equal(commands.commandState('pane.reflow').label, '整理标签分屏');
  assert.equal(await commands.executeCommand('workspace.tile'), false);
  state.tabs.set('second', {}); vm.runInContext('notifyTerminalStateChange()', context);
  assert.equal(tileOff(), false);
  tile.click(); await flush(); assert.equal(state.workspace.mode, 'tiled');
  assert.equal(tile.getAttribute('role'), 'menuitemcheckbox');
  assert.equal(tile.getAttribute('aria-checked'), 'true');
  assert.equal(tile.querySelector('.mm-state').textContent, '✓');
  state.tabs.delete('second'); vm.runInContext('notifyTerminalStateChange()', context);
  assert.equal(tileOff(), false, 'tiling can always be turned off, even after closing to one tab');
  core.openModal(confirm); assert.equal(tileOff(), true);
  assert.equal(await commands.executeCommand('workspace.tile'), false);
  core.closeModal(confirm); assert.equal(tileOff(), false);
  tile.click(); await flush(); assert.equal(state.workspace.mode, 'single'); assert.equal(tileOff(), true);
  logBtn.click(); await flush(); assert.equal(runs, 0);
  session.status = 'connected';
  vm.runInContext('notifyTerminalStateChange()', context);
  assert.equal(logBtn.disabled, false, 'connected notification must reach the command refresh listener');
  logBtn.click(); await flush(); assert.equal(runs, 1);
  session.logBusy = true; vm.runInContext('notifyTerminalStateChange()', context);
  assert.equal(logBtn.disabled, true, 'busy still gates the toggle');
  session.logBusy = false; vm.runInContext('notifyTerminalStateChange()', context);
  assert.equal(logBtn.disabled, false);
  core.openModal(confirm); assert.equal(logBtn.disabled, true);
  core.closeModal(confirm); assert.equal(logBtn.disabled, false);
  session.status = 'disconnected'; vm.runInContext('notifyTerminalStateChange()', context);
  assert.equal(logBtn.disabled, true, 'disconnect notification disables recording again');
  logBtn.click(); await flush(); assert.equal(runs, 1);
});

test('command execution synchronizes checked state and dynamic labels across toolbar and menu controls', async () => {
  const { commands, add, app, root } = await setup();
  let enabled = false; let runs = 0;
  const toolbar = add(app, 'button'); toolbar.dataset.command = 'toggle';
  const item = add(root, 'button'); item.dataset.command = 'toggle';
  const label = add(item, 'span', '', 'mm-label'); const check = add(item, 'span', '', 'mm-state');
  commands.registerCommand('toggle', {
    label: () => enabled ? 'Disable broadcast' : 'Enable broadcast', checked: () => enabled,
    run: () => { enabled = !enabled; runs++; },
  });
  commands.bindCommandButtons(); commands.bindCommandButtons();
  assert.equal(toolbar.getAttribute('aria-pressed'), 'false'); assert.equal(item.getAttribute('role'), 'menuitemcheckbox');
  assert.equal(item.getAttribute('aria-checked'), 'false'); assert.equal(check.textContent, '');
  toolbar.click(); await flush();
  assert.equal(runs, 1, 'binding is idempotent'); assert.equal(toolbar.classList.contains('active'), true);
  assert.equal(toolbar.getAttribute('aria-pressed'), 'true'); assert.equal(item.getAttribute('aria-checked'), 'true');
  assert.equal(check.textContent, '✓'); assert.equal(label.textContent, 'Disable broadcast');
  assert.equal(await commands.executeCommand('toggle'), true);
  assert.equal(item.getAttribute('aria-checked'), 'false'); assert.equal(check.textContent, ''); assert.equal(label.textContent, 'Enable broadcast');
});

test('failed command surfaces an error and refreshes post-failure state rather than leaking a rejection', async () => {
  const { commands, document, add, app } = await setup();
  let available = true;
  const button = add(app, 'button'); button.dataset.command = 'fail';
  commands.registerCommand('fail', { enabled: () => available, run: async () => { available = false; throw new Error('SSH connection lost'); } });
  commands.bindCommandButtons(); assert.equal(await commands.executeCommand('fail'), false);
  assert.equal(button.disabled, true); assert.equal(document.querySelector('#toasts').children[0].querySelector('.toast-body').textContent, 'SSH connection lost');
  assert.equal(document.querySelector('#toasts').children[0].classList.contains('error'), true);
});

test('context popup clamps edges, skips disabled entries, and restores the invoking control on Escape', async () => {
  const { core, document, ctx, trigger } = await setup({ width: 400, height: 300 });
  core.showCtxMenu(999, 999, [{ label: 'Unavailable', disabled: true, run() {} }, '-', { label: 'Copy', key: '⌘C', checked: true, run() {} }]);
  assert.equal(ctx.style.left, '192px'); assert.equal(ctx.style.top, '192px');
  const copy = ctx.querySelectorAll('button')[1]; assert.equal(document.activeElement, copy);
  assert.equal(copy.getAttribute('role'), 'menuitemcheckbox'); assert.equal(copy.getAttribute('aria-checked'), 'true');
  key(copy, 'Escape'); assert.equal(ctx.classList.contains('hidden'), true); assert.equal(document.activeElement, trigger);
  core.showCtxMenu(-100, -100, [{ label: 'Copy', run() {} }]);
  assert.equal(ctx.style.left, '8px'); assert.equal(ctx.style.top, '8px'); core.closeCtxMenu();
});

test('context menu disabled entries carry aria-disabled + reason and ignore activation', async () => {
  const { core, ctx } = await setup();
  let runs = 0;
  core.showCtxMenu(10, 10, [{ label: 'Paste', disabled: true, reason: 'Read-only session', run() { runs++; } }, { label: 'Copy', run() {} }]);
  const [paste] = ctx.querySelectorAll('button');
  assert.equal(paste.getAttribute('aria-disabled'), 'true'); assert.equal(paste.getAttribute('aria-description'), 'Read-only session');
  paste.click(); await flush(); assert.equal(runs, 0); assert.equal(ctx.classList.contains('hidden'), false);
  core.closeCtxMenu();
});

test('context menu row trailing action is a sibling button (never nested), refreshes in place, and closes on empty', async () => {
  const { core, ctx, document } = await setup();
  let mainRuns = 0;
  let closeRuns = 0;
  const items = [
    {
      label: '主机 A', icon: 'circleDot', checked: false,
      run() { mainRuns++; },
      action: {
        icon: 'x', title: '关闭标签', label: '关闭标签 主机 A',
        run() {
          closeRuns++;
          return [{
            label: '主机 B', icon: 'circleDot', checked: true, run() {},
            action: { icon: 'x', title: '关闭标签', label: '关闭标签 主机 B', run: () => null },
          }];
        },
      },
    },
    {
      label: '主机 B', icon: 'circleDot', checked: true,
      run() { mainRuns++; },
      action: { icon: 'x', title: '关闭标签', label: '关闭标签 主机 B', run: () => null },
    },
  ];
  core.showCtxMenu(10, 10, items);
  const rows = ctx.querySelectorAll('.ctx-row');
  const actions = ctx.querySelectorAll('.ctx-row-action');
  assert.equal(rows.length, 2);
  assert.equal(actions.length, 2);
  const mainA = rows[0].querySelector('.ctx-item');
  assert.equal(rows[0].children.length, 2, '.ctx-row 只含主行按钮 + 行尾次操作钮');
  assert.equal(mainA.contains(actions[0]), false, '关闭钮与主行按钮并列,不嵌套 <button>');
  assert.equal(actions[0].tagName, 'BUTTON');
  assert.equal(actions[0].getAttribute('aria-label'), '关闭标签 主机 A');
  assert.equal(actions[0].title, '关闭标签');
  assert.equal(actions[0].getAttribute('role'), null, '次操作钮不占 menuitem 语义');

  actions[0].click(); await flush();
  assert.equal(mainRuns, 0, '点关闭钮不触发主行 run');
  assert.equal(closeRuns, 1);
  assert.equal(ctx.classList.contains('hidden'), false, 'run 返回剩余项时菜单保持展开');
  const refreshed = ctx.querySelectorAll('.ctx-row');
  assert.equal(refreshed.length, 1, '原地刷新为剩余 1 行');
  assert.equal(refreshed[0].querySelector('.ctx-label').textContent, '主机 B');
  assert.equal(document.activeElement, refreshed[0].querySelector('.ctx-item'), '刷新后焦点落回可用行');

  refreshed[0].querySelector('.ctx-row-action').click(); await flush();
  assert.equal(ctx.classList.contains('hidden'), true, 'run 返回 null 时收口关闭菜单');
});

test('in-place menu refresh keeps scrollTop and focuses the neighbouring row without scrolling', async () => {
  const { core, ctx, document } = await setup();
  let labels = Array.from({ length: 12 }, (_, i) => `标签 ${i + 1}`);
  const build = () => labels.map((label) => ({
    label, icon: 'circleDot', checked: false, run() {},
    action: {
      icon: 'x', title: '关闭标签', label: `关闭标签 ${label}`,
      run() {
        labels = labels.filter((x) => x !== label);
        return build();
      },
    },
  }));
  core.showCtxMenu(10, 10, build());
  ctx.scrollTop = 160;
  let rows = ctx.querySelectorAll('.ctx-row');
  assert.equal(rows.length, 12);
  rows[8].querySelector('.ctx-row-action').click(); await flush();
  assert.equal(ctx.classList.contains('hidden'), false, '长列表关闭后菜单保持展开');
  rows = ctx.querySelectorAll('.ctx-row');
  assert.equal(rows.length, 11);
  assert.equal(ctx.scrollTop, 160, '原地刷新保留菜单滚动位置,不跳顶');
  const refreshed = ctx.querySelectorAll('.ctx-item');
  assert.equal(document.activeElement, refreshed[8], '焦点落在被删行原序号(下一行顶替)');
  assert.equal(document.activeElement.textContent.includes('标签 10'), true);
  assert.equal(document.activeElement.lastFocusOptions?.preventScroll, true, '落焦带 preventScroll');

  // 删末尾行时焦点退到新的最后一行,仍保住滚动位置
  ctx.scrollTop = 90;
  ctx.querySelectorAll('.ctx-row')[10].querySelector('.ctx-row-action').click(); await flush();
  rows = ctx.querySelectorAll('.ctx-row');
  assert.equal(rows.length, 10);
  assert.equal(ctx.scrollTop, 90);
  assert.equal(document.activeElement, ctx.querySelectorAll('.ctx-item')[9], '删末行后焦点退到新末行');
  assert.equal(document.activeElement.textContent.includes('标签 11'), true);
});

test('tab strip scroll does not dismiss the tab-list dropdown, other outside scroll still does', async () => {
  const { core, add, app, ctx } = await setup();
  const tabs = add(app, 'div', 'tabs');
  const trigger = add(app, 'button', 'btn-tab-list');
  core.bindCtxMenuDismiss();
  core.showCtxMenu(10, 10, [{ label: 'Tab A', run() {} }], { trigger, label: '全部标签' });
  assert.equal(ctx.classList.contains('hidden'), false);
  tabs.dispatchEvent(new DomEvent('scroll', { bubbles: false }));
  assert.equal(ctx.classList.contains('hidden'), false, '标签条重排/滚动不误关全部标签下拉');
  add(app, 'div', 'outside-scroller').dispatchEvent(new DomEvent('scroll', { bubbles: false }));
  assert.equal(ctx.classList.contains('hidden'), true, '其它区域滚动仍按全局规则收起菜单');
});

test('every registered command with an availability condition also declares a disabled reason', async () => {
  const { definitions } = await captureCommandRegistry();
  assert.ok(definitions.size > 10);
  for (const [id, def] of definitions) {
    if ('enabled' in def) assert.ok(Object.hasOwn(def, 'reason'), `${id} has enabled() but no reason`);
  }
});

test('command palette modal does not block commands; other modals do, except allowInModal commands', async () => {
  const { core, commands, document, add } = await setup();
  const palette = add(document.body, 'div', 'modal-palette', 'modal hidden');
  add(palette, 'input', 'palette-input');
  const other = add(document.body, 'div', 'modal-other', 'modal hidden');
  add(other, 'button', 'other-ok');
  let runs = 0;
  commands.registerCommand('plain', { label: 'Plain', run: () => { runs++; } });
  commands.registerCommand('dlg', { label: 'Settings', kind: 'dialog', run: () => {} });
  commands.registerCommand('quit', { label: 'Quit', allowInModal: true, run: () => { runs++; } });
  // 菜单面与命令面板取同一份 canonical:全应用零省略号
  assert.equal(commands.commandState('dlg').label, 'Settings', 'canonical label stays bare');
  assert.equal(commands.menuLabelOf('dlg'), 'Settings', 'dialog commands get no ellipsis in menus either');
  assert.equal(commands.menuLabelOf('plain'), 'Plain', 'plain actions never get an ellipsis');
  core.openModal(palette);
  assert.equal(commands.commandState('plain').enabled, true, 'the palette itself never disables commands');
  core.closeModal(palette);
  core.openModal(other);
  assert.equal(commands.commandState('plain').enabled, false);
  assert.equal(commands.commandState('plain').reason, '请先关闭对话框');
  assert.equal(await commands.executeCommand('plain'), false);
  assert.equal(await commands.executeCommand('quit'), true, 'quit/close-window work while a dialog is open');
  core.closeModal(other);
  assert.equal(runs, 1);
  const listed = commands.listCommands();
  const plain = listed.find((c) => c.id === 'plain');
  assert.deepEqual([plain.category, plain.kind, plain.shortcut, plain.enabled], ['app', 'action', 'plain', true]);
  assert.equal(listed.find((c) => c.id === 'dlg').kind, 'dialog');
});

test('every registered command has a category and keywords and is reachable from a menu bar (macOS or Windows/Linux)', async () => {
  const { definitions } = await captureCommandRegistry();
  const { SEP, specFor, menuCommandIds } = await import('../src/shared/menu-spec.js');
  const ids = [...definitions.keys()];
  const mac = new Set(menuCommandIds(specFor('mac')));
  const pc = new Set(menuCommandIds(specFor('pc')));
  const { LOCAL_ONLY } = await import('./menu-conventions.data.mjs');
  assert.ok(ids.length >= 30, `expected the full command list, got ${ids.length}`);
  for (const [id, def] of definitions) {
    assert.ok(['app', 'layout', 'panel', 'session', 'host'].includes(def.category), `${id} needs a category`);
    assert.ok(Array.isArray(def.keywords), `${id} needs search keywords`);
    assert.ok(mac.has(id) || pc.has(id) || LOCAL_ONLY.includes(id), `${id} 既不在任何主菜单里,也不是 localOnly 微操作`);
  }
  // 反向:localOnly 允许不在菜单里,但绝不允许出现在菜单里
  for (const id of LOCAL_ONLY) assert.equal(mac.has(id) || pc.has(id), false, `${id} 是 localOnly,严禁进全局主菜单`);
  for (const id of new Set([...mac, ...pc])) assert.ok(ids.includes(id), `menu bar references unregistered command ${id}`);
  // 平台专属:系统预定义项只在 macOS;Windows/Linux 的复制/粘贴/全屏是窗口内菜单才有的命令
  assert.equal(JSON.stringify(specFor('pc')).includes('predefined'), false);
  for (const id of ['term.copy', 'term.paste', 'window.fullscreen']) {
    assert.equal(pc.has(id), true, `${id} in the Windows/Linux menu bar`);
    assert.equal(mac.has(id), false, `${id} not in the macOS menu bar`);
  }
  assert.deepEqual(specFor('mac').map((m) => m.submenu), ['NebulaShell', '文件', '编辑', '视图', '会话', '主机', '帮助']);
  // PC 是收拢树:一级严格 7 项 = 5 个领域子菜单 + 设置直达 + 更多 ▸
  const pcTree = specFor('pc');
  assert.deepEqual(pcTree.filter((n) => n.submenu).map((n) => n.submenu),
    ['工作区与分屏', '终端与会话', '主机与连接', '效率工具', '视图与面板', '更多']);
  assert.deepEqual(pcTree.filter((n) => n.cmd).map((n) => n.cmd), ['settings.open']);
  assert.equal(pcTree.filter((n) => n !== SEP).length, 7, 'PC 一级严格 7 项');
  // 过滤后不留首尾、连续的分隔线(PC 根层与两平台的每个菜单)
  const checkSep = (items, where) => {
    assert.notEqual(items[0], SEP, `${where} starts with a separator`);
    assert.notEqual(items.at(-1), SEP, `${where} ends with a separator`);
    assert.equal(items.some((it, i) => it === SEP && items[i + 1] === SEP), false, `${where} has doubled separators`);
  };
  checkSep(pcTree, 'pc root');
  for (const platform of ['mac', 'pc']) {
    for (const node of specFor(platform)) if (node.items) checkSep(node.items, `${platform} › ${node.submenu}`);
  }
});
test('explicit command targets: element ctx drives state, labels and execution; menu items carry the command id', async () => {
  const { commands, add, app } = await setup();
  const seen = [];
  commands.registerCommand('pane.cmd', {
    label: (ctx) => (ctx?.paneId ? `Pane ${ctx.paneId}` : 'Focused pane'),
    enabled: (ctx) => ctx?.paneId !== 'p2', reason: (ctx) => `busy ${ctx?.paneId}`,
    checked: (ctx) => (ctx?.paneId ? ctx.paneId === 'p1' : undefined),
    run: (ctx) => { seen.push(ctx?.paneId || 'focused'); },
  });
  const make = (pane) => { const b = add(app, 'button'); b.dataset.command = 'pane.cmd'; b.dataset.cmdPane = pane; b.setAttribute('data-label-title', ''); return b; };
  const one = make('p1'); const two = make('p2');
  const direct = add(app, 'button'); direct.dataset.command = 'pane.cmd'; direct.dataset.commandDirect = '1';
  commands.bindCommandButtons();
  assert.equal(one.title, 'Pane p1'); assert.equal(one.getAttribute('aria-pressed'), 'true');
  assert.equal(two.disabled, true); assert.equal(two.title, 'Pane p2（busy p2）'); assert.equal(two.getAttribute('aria-pressed'), 'false');
  one.click(); await flush();
  direct.click(); await flush();
  assert.deepEqual(seen, ['p1'], 'element ctx reaches run(); direct buttons are not double-bound');
  assert.equal(commands.commandState('pane.cmd').checked, undefined, 'no target means not a toggle');
  const item = commands.commandMenuItem('pane.cmd', { paneId: 'p2' }, { danger: true });
  assert.deepEqual([item.command, item.label, item.disabled, item.reason, item.danger], ['pane.cmd', 'Pane p2', true, 'busy p2', true]);
  await commands.commandMenuItem('pane.cmd', { paneId: 'p3' }).run();
  assert.deepEqual(seen, ['p1', 'p3']);
  assert.equal(commands.commandMenuItem('missing'), null);
});

test('context menu items expose data-command and a check column only when a toggle is present', async () => {
  const { core, ctx } = await setup();
  core.showCtxMenu(10, 10, [{ label: 'A', command: 'cmd.a', run() {} }, '-', '-', { label: 'B', checked: false, run() {} }, '-']);
  const buttons = ctx.querySelectorAll('button');
  assert.equal(buttons[0].dataset.command, 'cmd.a');
  assert.equal(ctx.querySelectorAll('.ctx-sep').length, 1, 'duplicate and trailing separators collapse');
  assert.equal(buttons[1].getAttribute('role'), 'menuitemcheckbox');
  assert.ok(buttons[0].querySelector('.ctx-check'), 'rows align when any row is a toggle');
  core.closeCtxMenu();
  core.showCtxMenu(10, 10, [{ label: 'Only', run() {} }]);
  assert.equal(ctx.querySelector('.ctx-check'), null);
  core.closeCtxMenu();
});

// ---- Windows/Linux 收拢式 Logo 主菜单(menubar.js, E4):顶栏单按钮展开六分类级联下拉 ----

async function menubarSetup() {
  const h = await setup({ platform: 'windows', width: 1000, height: 700 });
  h.document.body.classList.add('platform-nonmacos');
  const bar = h.add(h.document.body, 'nav', 'menubar');
  const terminal = h.add(h.app, 'textarea', 'term-input');
  let checked = true; let blockedRuns = 0; const runs = [];
  h.commands.registerCommand('tab.new', { label: '新建标签', run: () => { runs.push('tab.new'); } });
  h.commands.registerCommand('tab.file.add', { label: '新增文件分屏', icon: 'folderPlus', run: () => { runs.push('tab.file.add'); } });
  h.commands.registerCommand('host.new', { label: '新建主机', run: () => { runs.push('host.new'); } });
  h.commands.registerCommand('panel.sidebar', { label: '主机侧栏', checked: () => checked, run: () => { checked = !checked; runs.push('panel.sidebar'); } });
  h.commands.registerCommand('panel.ai', { label: 'AI 助手', checked: () => false, run: () => { runs.push('panel.ai'); } });
  h.commands.registerCommand('panel.monitor', { label: '主机监控', run: () => { runs.push('panel.monitor'); } });
  h.commands.registerCommand('pane.split', { label: '水平分屏', run: () => { runs.push('pane.split'); } });
  h.commands.registerCommand('session.search', { label: '在终端中查找', enabled: () => false, reason: '没有活动会话', run: () => { blockedRuns++; } });
  h.commands.registerCommand('term.copy', { label: '复制', run: () => { runs.push('term.copy'); } });
  h.commands.registerCommand('term.paste', { label: '粘贴', run: () => { runs.push('term.paste'); } });
  h.commands.registerCommand('term.selectAll', { label: '全选', run: () => { runs.push('term.selectAll'); } });
  h.commands.registerCommand('session.clear', { label: '清屏', run: () => { runs.push('session.clear'); } });
  h.commands.registerCommand('session.history', { label: '命令历史', kind: 'dialog', run: () => { runs.push('session.history'); } });
  h.commands.registerCommand('tools.snippets', { label: '常用命令', kind: 'dialog', run: () => { runs.push('tools.snippets'); } });
  h.commands.registerCommand('palette.open', { label: '命令面板', kind: 'dialog', run: () => { runs.push('palette.open'); } });
  h.commands.registerCommand('settings.open', { label: '设置', kind: 'dialog', run: () => { runs.push('settings.open'); } });
  h.commands.registerCommand('app.about', { label: '关于 NebulaShell', run: () => { runs.push('app.about'); } });
  h.commands.registerCommand('app.checkUpdate', { label: '检查更新', kind: 'dialog', run: () => { runs.push('app.checkUpdate'); } });
  h.commands.registerCommand('app.quit', { label: '退出 NebulaShell', run: () => { runs.push('app.quit'); } });
  assert.equal(h.menubar.buildMenubar(), true);
  const trigger = () => bar.querySelector('.menubar-trigger');
  const rootItems = () => h.ctx.querySelectorAll('.ctx-item');
  const rootParent = (text) => rootItems().find((b) => b.classList.contains('ctx-parent') && b.querySelector('.ctx-label')?.textContent === text);
  const subEl = () => h.document.querySelector('#ctx-sub');
  const subItems = () => (subEl()?.querySelectorAll('.ctx-item') || []).map((b) => ({
    label: b.querySelector('.ctx-label').textContent,
    checked: b.getAttribute('aria-checked'),
    disabled: b.getAttribute('aria-disabled') === 'true',
    command: b.dataset.command || '',
  }));
  const isOpen = () => !h.ctx.classList.contains('hidden');
  const isSubOpen = () => !!subEl() && !subEl().classList.contains('hidden');
  return { ...h, bar, terminal, trigger, rootItems, rootParent, subEl, subItems, isOpen, isSubOpen, runs, blockedRuns: () => blockedRuns };
}

test('E4 logo menu renders a single Windows/Linux trigger with four domain submenus and live command states', async () => {
  const h = await menubarSetup();
  assert.equal(h.trigger().id, 'btn-app-menu');
  assert.equal(h.menubar.buildMenubar(), false, 'building twice is a no-op');
  h.trigger().click();
  assert.equal(h.isOpen(), true);
  assert.equal(h.trigger().getAttribute('aria-expanded'), 'true');
  // 一级严格 7 项:5 领域子菜单 + 设置直达 + 更多 ▸;菜单顶部不再有快捷按钮栏
  assert.deepEqual(
    h.rootItems().filter((b) => b.classList.contains('ctx-parent')).map((b) => b.querySelector('.ctx-label').textContent),
    ['工作区与分屏', '终端与会话', '主机与连接', '效率工具', '视图与面板', '更多'],
  );
  assert.deepEqual(
    h.rootItems().filter((b) => b.dataset.command).map((b) => b.dataset.command),
    ['settings.open'],
    '一级只剩设置直达,其余低频入口收进「更多 ▸」',
  );
  assert.equal(h.rootItems().filter((b) => b.classList.contains('ctx-item')).length, 7, '一级严格 7 项');
  assert.equal(h.rootItems().filter((b) => b.dataset.command === 'app.quit').length, 0, '退出收进「更多 ▸」,不再占一级');
  assert.equal(h.ctx.querySelector('.menu-quick-bar'), null, 'PC 主菜单顶部不再渲染快捷按钮栏');
  assert.equal(h.ctx.querySelectorAll('.menu-quick-chip').length, 0, '不再有快捷芯片残留');
  assert.equal('quick' in h.menubar.menubarSnapshot(), false, '快照不再暴露快捷栏字段');
  // 展开「视图与面板」二级菜单:只列已注册命令并带勾选态
  h.rootParent('视图与面板').dispatchEvent(new DomEvent('mouseenter'));
  assert.equal(h.isSubOpen(), true);
  assert.equal(h.rootParent('视图与面板').getAttribute('aria-expanded'), 'true');
  const view = h.subItems();
  assert.deepEqual(view.map((i) => i.command), ['panel.sidebar', 'panel.ai', 'panel.monitor']);
  assert.equal(view.find((i) => i.command === 'panel.sidebar').checked, 'true');
  // 悬停切到「终端与会话」:前一个父项 aria-expanded 复位,禁用项保留并不可执行
  h.rootParent('终端与会话').dispatchEvent(new DomEvent('mouseenter'));
  assert.equal(h.rootParent('视图与面板').getAttribute('aria-expanded'), 'false');
  assert.equal(h.rootParent('终端与会话').getAttribute('aria-expanded'), 'true');
  assert.deepEqual(h.subItems().map((i) => i.command), ['session.search', 'term.copy', 'term.paste', 'term.selectAll', 'session.clear']);
  assert.equal(h.subItems().find((i) => i.command === 'session.search').disabled, true, 'disabled items stay listed with their reason');
  h.subEl().querySelector('.ctx-item').click();
  assert.equal(h.blockedRuns(), 0, 'an unavailable item cannot run');
  // 展开「效率工具」:菜单面与命令面板同一份文案,不带省略号
  h.rootParent('效率工具').dispatchEvent(new DomEvent('mouseenter'));
  assert.deepEqual(h.subItems().map((i) => i.label), ['命令面板', '常用命令', '命令历史']);
  assert.equal(h.menubar.menubarSnapshot().mode, 'logo-dropdown');
  assert.deepEqual(plain(h.menubar.menubarSnapshot().titles.map((t) => t.text)), ['工作区与分屏', '终端与会话', '主机与连接', '效率工具', '视图与面板', '更多']);
});

test('E4 logo menu: →/←/Esc navigate cascading submenus and restore focus to terminal', async () => {
  const h = await menubarSetup();
  h.terminal.focus();
  h.trigger().dispatchEvent(new DomEvent('mousedown', { bubbles: true }));
  h.trigger().click();
  assert.equal(h.isOpen(), true);
  assert.ok(h.ctx._trigger === h.trigger(), '菜单记住触发按钮');
  // 打开后焦点落在根层第一项(工作区与分屏父项);子菜单父项在 → 时展开
  const parent = h.rootParent('工作区与分屏');
  assert.equal(h.ctx.querySelector('.ctx-item').querySelector('.ctx-label').textContent, '工作区与分屏', '第一项是领域子菜单父项');
  parent.focus();
  assert.ok(h.document.activeElement === parent, '焦点落在领域子菜单父项');
  key(parent, 'ArrowRight');
  assert.equal(h.isSubOpen(), true);
  assert.equal(parent.getAttribute('aria-expanded'), 'true');
  key(h.document.activeElement, 'ArrowLeft');
  assert.equal(h.isSubOpen(), false);
  assert.ok(h.document.activeElement === parent, '← 收回二级并焦点回到父项');
  // Esc 关闭主菜单,焦点回到打开前的终端
  key(h.document.activeElement, 'Escape');
  assert.equal(h.isOpen(), false);
  assert.ok(h.document.activeElement === h.terminal, 'focus goes back to the terminal, not to the trigger');
  assert.equal(h.trigger().getAttribute('aria-expanded'), 'false');
});

test('E4 logo menu: clicking open trigger closes it; submenu item restores focus before running; dialogs disable trigger', async () => {
  const h = await menubarSetup();
  let focusAtRun = null;
  h.commands.registerCommand('panel.ai', { label: 'AI 助手', checked: () => false, run: () => { focusAtRun = h.document.activeElement; } });
  h.terminal.focus();
  h.trigger().click();
  assert.equal(h.isOpen(), true);
  h.trigger().click();
  assert.equal(h.isOpen(), false, 'second click on the open trigger closes the menu (keyboard activation path)');
  assert.equal(h.document.activeElement, h.terminal);
  h.trigger().click();
  assert.equal(h.isOpen(), true, 'a keyboard re-activation right after closing reopens');
  // 真实点击:全局 mousedown 先收起菜单,紧接着落在同一按钮上的 click 不能把它再打开(300ms 窗口)
  h.core.bindCtxMenuDismiss();
  const press = (el) => {
    h.window.dispatchEvent(new DomEvent('mousedown', { bubbles: true, target: el }));
    el.dispatchEvent(new DomEvent('mousedown', { bubbles: true }));
    el.click();
  };
  press(h.trigger());
  assert.equal(h.isOpen(), false, 'pressing the open trigger closes it');
  press(h.trigger());
  assert.equal(h.isOpen(), false, 'a click right after the closing press does not reopen');
  h.clock.advance(320); // 越过 300ms 的「刚点掉」窗口,再点必须能重新打开
  h.trigger().click();
  h.rootParent('视图与面板').dispatchEvent(new DomEvent('mouseenter'));
  h.subEl().querySelectorAll('.ctx-item').find((b) => b.dataset.command === 'panel.ai').click();
  await flush();
  assert.ok(focusAtRun === h.terminal, 'focus returns to the terminal before the submenu command runs');
  h.core.openModal(h.confirm);
  assert.equal(h.trigger().disabled, true, 'logo menu trigger is disabled while a dialog is open');
  h.core.closeModal(h.confirm);
  assert.equal(h.trigger().disabled, false);
});

test('E4 logo menu: macOS skips DOM menubar (keeps native menu bar) and hover expands submenu without stealing keyboard focus', async () => {
  const mac = await setup({ platform: 'darwin', width: 1000, height: 700 });
  mac.document.body.classList.add('platform-darwin');
  mac.add(mac.document.body, 'nav', 'menubar');
  assert.equal(mac.menubar.buildMenubar(), false, 'macOS must not build DOM menubar');
  assert.equal(mac.menubar.menubarSnapshot().built, false);

  const h = await menubarSetup();
  h.trigger().click();
  h.rootParent('视图与面板').dispatchEvent(new DomEvent('mouseenter'));
  assert.equal(h.isSubOpen(), true);
  assert.equal(h.subEl().contains(h.document.activeElement), false, 'pointer hover does not jump focus ring onto submenu first item');
  h.rootParent('视图与面板').focus();
  key(h.document.activeElement, 'ArrowRight');
  assert.equal(h.subEl().contains(h.document.activeElement), true, 'keyboard ArrowRight moves focus into submenu');
});

test('toast action button runs once and closes its toast; plain toasts have no button', async () => {
  const { core, document } = await setup();
  let runs = 0;
  core.toast('已下载 a.txt', 'success', { action: { label: '在文件夹中显示', run: () => { runs++; } } });
  core.toast('普通提示', 'error');
  const box = document.querySelector('#toasts');
  assert.equal(box.children.length, 2);
  const button = box.children[0].querySelector('.toast-action');
  assert.equal(button.textContent, '在文件夹中显示');
  assert.equal(box.children[1].querySelector('.toast-action'), null);
  button.click();
  await flush();
  assert.equal(runs, 1);
  assert.deepEqual(box.children.map((t) => t.querySelector('.toast-body').textContent), ['普通提示'], 'the clicked toast closes');
});

test('dropdown: Esc then ↓ reopens at once; Esc after focus fell to body returns focus to the button; a background button cannot open a menu over a dialog', async () => {
  const { core, document, add, app, ctx, confirm } = await setup();
  core.bindCtxMenuDismiss();
  const button = add(app, 'button', 'dd-button');
  core.bindMenuButton(button, () => [{ label: 'One', run() {} }, '-', { label: 'Two', run() {} }]);
  button.focus();
  key(button, 'ArrowDown');
  assert.equal(ctx.classList.contains('hidden'), false);
  key(document.activeElement, 'Escape');
  assert.equal(ctx.classList.contains('hidden'), true);
  assert.equal(document.activeElement, button);
  key(button, 'ArrowDown');
  assert.equal(ctx.classList.contains('hidden'), false, 'closing with Esc does not swallow an immediate reopen');
  // 点分隔线后焦点掉到 body:↓ 与 Esc 仍归菜单,Esc 把焦点还给按钮
  document.activeElement = document.body;
  key(document.body, 'ArrowDown');
  assert.equal(ctx.contains(document.activeElement), true);
  document.activeElement = document.body;
  key(document.body, 'Escape');
  assert.equal(ctx.classList.contains('hidden'), true);
  assert.equal(document.activeElement, button, 'focus returns to the button, not left on body');
  core.openModal(confirm);
  button.click();
  assert.equal(ctx.classList.contains('hidden'), true, 'a button behind the dialog cannot open its menu even when clicked programmatically');
  core.closeModal(confirm);
});

test('dropdown: placement top/auto 把菜单底边抬到触发器上方,#statusbar 内触发时零遮挡整条状态栏', async () => {
  const { core, add, app, ctx, window } = await setup({ platform: 'windows', width: 800, height: 600 });
  // 状态栏贴底(top=572,bottom=600),「⋯」按钮靠右
  const statusbar = add(app, 'div', 'statusbar');
  statusbar.rect = { left: 0, top: 572, right: 800, bottom: 600, width: 800, height: 28 };
  const more = add(statusbar, 'button', 'btn-session-more');
  more.rect = { left: 760, top: 575, right: 790, bottom: 597, width: 30, height: 22 };
  ctx.rect = { left: 0, top: 0, right: 180, bottom: 120, width: 180, height: 120 };
  core.bindMenuButton(more, () => [{ label: 'One', run() {} }], { label: '更多会话操作', placement: 'top', alignRight: true });
  more.click();
  const top = parseFloat(ctx.style.top);
  const left = parseFloat(ctx.style.left);
  assert.equal(top, statusbar.rect.top - ctx.rect.height - 6, '底边锚定在状态栏顶边上方 6px');
  assert.ok(top + ctx.rect.height <= statusbar.rect.top - 4,
    `menuRect.bottom=${top + ctx.rect.height} 遮挡状态栏顶边 ${statusbar.rect.top}`);
  assert.ok(left + ctx.rect.width <= window.innerWidth, `菜单右边缘 ${left + ctx.rect.width} 越界 ${window.innerWidth}`);
  assert.equal(left + ctx.rect.width, more.rect.right, 'alignRight 时菜单右边缘对齐按钮右缘');
  core.closeCtxMenu();

  // 不在状态栏内的按钮:placement 缺省 auto,下方空间不足时翻到触发器上方
  const low = add(app, 'button', 'dd-low');
  low.rect = { left: 100, top: 540, right: 160, bottom: 562, width: 60, height: 22 };
  core.bindMenuButton(low, () => [{ label: 'One', run() {} }], { label: '底部按钮' });
  low.click();
  assert.equal(parseFloat(ctx.style.top), low.rect.top - ctx.rect.height - 6, 'auto 下方不够 → 抬到触发器上方');
  core.closeCtxMenu();

  // 下方空间充足:auto 保持挂在按钮下方
  const high = add(app, 'button', 'dd-high');
  high.rect = { left: 100, top: 10, right: 160, bottom: 32, width: 60, height: 22 };
  core.bindMenuButton(high, () => [{ label: 'One', run() {} }], { label: '顶部按钮' });
  high.click();
  assert.equal(parseFloat(ctx.style.top), high.rect.bottom + 4, 'auto 下方够放 → 挂在按钮下方');
  core.closeCtxMenu();

  // 显式 placement:'bottom' 不翻转(仅在视口内夹取)
  const lowBottom = add(app, 'button', 'dd-low-bottom');
  lowBottom.rect = low.rect;
  core.bindMenuButton(lowBottom, () => [{ label: 'One', run() {} }], { label: '底部按钮', placement: 'bottom' });
  lowBottom.click();
  assert.equal(parseFloat(ctx.style.top), window.innerHeight - ctx.rect.height - 8, 'placement bottom 不抬到上方');
  core.closeCtxMenu();

  // 契约:入口装配里的 #btn-session-more 显式走 placement:'top' + alignRight(实现位于 entry/ipc-listeners.js)
  const ipcSrc = await readFile(new URL('../src/modules/entry/ipc-listeners.js', import.meta.url), 'utf8');
  assert.match(ipcSrc,
    /bindMenuButton\(\$\('#btn-session-more'\),\s*sessionMoreItems,\s*\{\s*label:\s*'更多会话操作',\s*placement:\s*'top',\s*alignRight:\s*true\s*\}\)/,
    '#btn-session-more 必须显式传 placement:top + alignRight:true');
});

test('dropdown: 上翻菜单悬停禁用项加出 .menu-reason 后向上生长,底边仍不盖住 #statusbar', async () => {
  const { core, add, app, ctx } = await setup({ platform: 'windows', width: 800, height: 600 });
  const statusbar = add(app, 'div', 'statusbar');
  statusbar.rect = { left: 0, top: 572, right: 800, bottom: 600, width: 800, height: 28 };
  const more = add(statusbar, 'button', 'btn-session-more');
  more.rect = { left: 760, top: 575, right: 790, bottom: 597, width: 30, height: 22 };
  ctx.rect = { left: 0, top: 0, right: 180, bottom: 120, width: 180, height: 120 };
  const items = () => [
    { label: '清屏', run() {} },
    { label: '广播', disabled: true, reason: '没有可写入的已连接会话（只读会话不参与广播）', run() {} },
  ];
  core.bindMenuButton(more, items, { label: '更多会话操作', placement: 'top', alignRight: true });
  more.click();
  assert.equal(ctx._anchorBottom, statusbar.rect.top - 6, '上翻打开时锁定底边锚点');
  assert.equal(parseFloat(ctx.style.top), ctx._anchorBottom - ctx.offsetHeight, '初始 top 由底边锚点决定');
  const disabled = ctx.querySelector('.ctx-item[aria-disabled="true"]');
  assert.ok(disabled, '禁用项存在');
  // 聚焦/悬停禁用项:showMenuReason 在底部加出 .menu-reason,面板被撑高(复现 R1 遮挡回归)
  ctx.rect.height = 165;
  disabled.focus();
  assert.ok(ctx.querySelector('.menu-reason').textContent.includes('只读会话'), '禁用原因提示栏已出现');
  const grownTop = parseFloat(ctx.style.top);
  assert.equal(grownTop, ctx._anchorBottom - ctx.offsetHeight, '高度增长时按底边锚点重算 top(向上生长)');
  assert.ok(grownTop + ctx.offsetHeight <= statusbar.rect.top - 4,
    `加出原因栏后底边 ${grownTop + ctx.offsetHeight} 不得遮挡状态栏顶边 ${statusbar.rect.top}`);
  assert.equal(ctx.style.width, '180px', '上翻菜单打开时锁宽,原因栏不会把面板撑宽');
  core.closeCtxMenu();
  assert.equal(ctx._anchorBottom, null, '关闭菜单清空底边锚点');
});

test('dropdown: 上翻菜单布局位移后合成的 mouseover 被忽略,不会在行间抖动', async () => {
  const { core, add, app, ctx } = await setup({ platform: 'windows', width: 800, height: 600 });
  const statusbar = add(app, 'div', 'statusbar');
  statusbar.rect = { left: 0, top: 572, right: 800, bottom: 600, width: 800, height: 28 };
  const more = add(statusbar, 'button', 'btn-session-more');
  more.rect = { left: 760, top: 575, right: 790, bottom: 597, width: 30, height: 22 };
  ctx.rect = { left: 0, top: 0, right: 180, bottom: 120, width: 180, height: 120 };
  const items = () => [
    { label: '清屏', run() {} },
    { label: '广播', disabled: true, reason: '只读会话不参与广播', run() {} },
    { label: '诊断', disabled: true, reason: '没有活动会话', run() {} },
  ];
  core.bindMenuButton(more, items, { label: '更多会话操作', placement: 'top', alignRight: true });
  more.click();
  const [, broadcast, diagnose] = ctx.querySelectorAll('.ctx-item');
  const hover = (el, x, y) => el.dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: x, clientY: y }));
  const move = (x, y) => ctx.dispatchEvent(new DomEvent('mousemove', { bubbles: true, clientX: x, clientY: y }));
  // 真实浏览器事件顺序:指针移到新行时 mouseover 先于 mousemove
  hover(broadcast, 100, 500);
  move(100, 500);
  assert.equal(ctx.querySelector('.menu-reason').textContent, '只读会话不参与广播');
  // 上翻菜单加出原因栏后向上生长,行整体上移;浏览器会在鼠标没动(坐标不变)时补发
  // 新落点的 mouseover —— 必须忽略,否则菜单在「长高 → 换行 → 缩回」间逐帧抖动
  hover(diagnose, 100, 500);
  assert.equal(ctx.querySelector('.menu-reason').textContent, '只读会话不参与广播', '合成 mouseover 不改原因栏');
  // 指针真的移动了:坐标变化立刻跟随新行
  hover(diagnose, 100, 520);
  move(100, 520);
  assert.equal(ctx.querySelector('.menu-reason').textContent, '没有活动会话', '指针移动后跟随新行');
  core.closeCtxMenu();
});

// ---- 终端右键(G-5):复制/粘贴走命令注册表 ----
// 用真实 entry.js 的 setupWorkspaceCommands() 注册 44 条命令,再把真实的
// openTermCtxMenu() 取出来执行 —— 右键菜单项、禁用态与原因都是生产代码给的。
async function termMenuSetup() {
  const h = await setup({ platform: 'windows', width: 1000, height: 700 });
  const adapters = {
    registerCommand: h.commands.registerCommand,
    state: h.core.state,
    activeTab: () => null,
    focusedPaneId: () => null,
    leafCount: () => 0,
    paneOwner: (paneId, tabId) => {
      const tab = h.core.state.tabs.get(tabId);
      return tab && tab.panes.has(paneId) ? tab : null;
    },
    uiPrefs: () => ({ hostDensity: 'comfortable', favoriteHostIds: [], collapsedGroups: [] }),
    $: (sel) => h.document.querySelector(sel),
    document: h.document,
    refreshCommandStates: h.commands.refreshCommandStates,
    bindCommandButtons: h.commands.bindCommandButtons,
    commandMenuItem: h.commands.commandMenuItem,
    showCtxMenu: h.core.showCtxMenu,
    ctxSections,
  };
  const registrySource = await readFile(new URL('../src/modules/entry/command-registry.js', import.meta.url), 'utf8');
  for (const names of importedSpecs(registrySource).values()) {
    for (const name of names) {
      if (!(name in adapters)) {
        const delegate = (...args) => {
          const fn = h.context[name];
          return typeof fn === 'function' && fn !== delegate ? fn(...args) : undefined;
        };
        adapters[name] = delegate;
      }
    }
  }
  await loadEntryWiring(h.context, adapters);
  const menus = await loadContextMenus(h.context, adapters);
  const { openTermCtxMenu } = menus;
  const makeSession = ({ selection = 'echo hello', status = 'connected', readOnly = false } = {}) => {
    const id = 's-' + Math.random().toString(36).slice(2);
    const paneId = 'p-' + id;
    const tabId = 't-' + id;
    const term = {
      selection,
      getSelection() { return this.selection; },
      selectAll() {},
      paste() {},
    };
    const session = { sessionId: id, paneId, tabId, status, readOnly, term };
    h.core.state.sessions.set(id, session);
    h.core.state.tabs.set(tabId, { id: tabId, panes: new Map([[paneId, { id: paneId, kind: 'term', sessionId: id }]]) });
    return session;
  };
  const menuItems = () => h.ctx.querySelectorAll('button');
  const itemOf = (command) => menuItems().find((b) => b.dataset.command === command);
  const reasonText = () => {
    const footer = h.ctx.querySelector('.menu-reason');
    return footer && !footer.classList.contains('hidden') ? footer.textContent : '';
  };
  return { ...h, openTermCtxMenu, makeSession, menuItems, itemOf, reasonText };
}

test('G-5 终端右键:复制用打开瞬间的选区快照,空选区置 aria-disabled 并显示原因', async () => {
  const h = await termMenuSetup();
  const copied = [];
  h.context.copyText = (text) => { copied.push(text); return Promise.resolve(true); };
  h.context.toast = () => {};
  const session = h.makeSession({ selection: 'echo hello' });
  h.openTermCtxMenu({ clientX: 20, clientY: 30 }, session);
  const copy = h.itemOf('term.copy');
  assert.ok(copy, '终端右键必须包含 term.copy(来自注册表)');
  assert.equal(copy.getAttribute('aria-disabled'), null, '有选区时复制可用');
  assert.ok(h.itemOf('term.paste'), '终端右键必须包含 term.paste(来自注册表)');
  assert.ok(h.itemOf('term.selectAll'), '终端右键必须包含 term.selectAll(来自注册表)');
  // 右键之后选区被焦点变化清掉:点击时仍复制「打开菜单瞬间」的快照
  session.term.selection = '';
  copy.click();
  await flush();
  assert.deepEqual(copied, ['echo hello'], '复制必须使用 ctx.selectionText 快照,而不是点击时的 getSelection');
  // 空选区:复制禁用 + 原因条
  const empty = h.makeSession({ selection: '' });
  h.openTermCtxMenu({ clientX: 20, clientY: 30 }, empty);
  const blocked = h.itemOf('term.copy');
  assert.equal(blocked.getAttribute('aria-disabled'), 'true', '空选区时复制必须 aria-disabled');
  assert.equal(blocked.getAttribute('aria-description'), '没有选中的内容');
  blocked.focus();
  assert.equal(h.reasonText(), '没有选中的内容', '菜单底部 .menu-reason 必须显示禁用原因');
});

test('G-5 终端右键:只读/断连会话的粘贴禁用并给出对应原因', async () => {
  const h = await termMenuSetup();
  const cases = [
    { status: 'connected', readOnly: true, reason: '只读会话不能粘贴' },
    { status: 'disconnected', readOnly: false, reason: '会话未连接' },
  ];
  for (const { status, readOnly, reason } of cases) {
    const session = h.makeSession({ status, readOnly });
    h.openTermCtxMenu({ clientX: 20, clientY: 30 }, session);
    const paste = h.itemOf('term.paste');
    assert.equal(paste.getAttribute('aria-disabled'), 'true', `${reason} 时粘贴必须禁用`);
    assert.equal(paste.getAttribute('aria-description'), reason);
    paste.focus();
    assert.equal(h.reasonText(), reason, `.menu-reason 必须显示「${reason}」`);
  }
});

// ---- 会话录像命令(session.record):文案/可用性/原因都跟随目标会话 ----
// 文本日志运行中必须禁用:否则「开始录像」会被点成一记静默的「停止文本日志」。
test('G-5 会话录制命令:文案与可用性跟随 ctx 目标,单一入口不再互斥', async () => {
  const h = await termMenuSetup();
  const cast = h.makeSession();
  cast.logActive = true; cast.logFormat = 'cast'; cast.logFile = '/l/web_1.cast';
  const text = h.makeSession();
  text.logActive = true; text.logFormat = 'text'; text.logFile = '/l/web_1.log';
  // 活动标签是「文本格式在录」的会话:目标那条命令的文案仍按自己的状态给
  h.core.state.activeId = text.sessionId;
  const castState = h.commands.commandState('session.record', { sessionId: cast.sessionId });
  assert.equal(castState.label, '停止录制', '文案必须跟随 ctx 目标会话,不能写死活动标签');
  assert.equal(castState.checked, true);
  assert.equal(castState.enabled, true, '录制中的会话自己可以停录');
  assert.equal(castState.reason, '');

  // 文本格式在录同样是「停止录制」:格式只决定落盘内容,不再制造第二条互斥命令
  const textState = h.commands.commandState('session.record', { sessionId: text.sessionId });
  assert.equal(textState.enabled, true);
  assert.equal(textState.label, '停止录制');
  assert.equal(textState.checked, true, '任何格式的录制都算在录');
  assert.equal(textState.reason, '');

  // 停掉后回到「录制会话」且仍可用(已连接)
  cast.logActive = false;
  const idle = h.commands.commandState('session.record', { sessionId: cast.sessionId });
  assert.equal(idle.label, '录制会话');
  assert.equal(idle.checked, false);
  assert.equal(idle.enabled, true);

  // 忙碌闸门:处理中不给点
  cast.logBusy = true;
  assert.equal(h.commands.commandState('session.record', { sessionId: cast.sessionId }).enabled, false);
  cast.logBusy = false;
});

// ---- 二级菜单几何护栏(G-6)----
test('G-6 openCtxSubmenu:子菜单不侵入标题栏,也不越过视口下沿', async () => {
  const { core, document, window, add, ctx } = await setup({ width: 800, height: 600 });
  const bar = add(document.body, 'header', 'titlebar');
  bar.rect = { left: 0, top: 0, right: 800, bottom: 42, width: 800, height: 42 };
  const parentOf = () => ctx.querySelectorAll('button')[0];
  // 场景 1:父项贴着顶栏(自然位置会算到标题栏里面)→ 下界必须抬到 tbBottom + 2
  core.showCtxMenu(24, 20, [{ label: 'Parent', submenu: [{ label: 'Child', run() {} }] }]);
  parentOf().dispatchEvent(new DomEvent('mouseenter'));
  const sub = document.querySelector('#ctx-sub');
  assert.ok(sub, '二级菜单必须创建 #ctx-sub');
  const top1 = parseFloat(sub.style.top);
  assert.ok(top1 >= bar.rect.bottom + 2, `子菜单 top=${top1} 侵入了标题栏(bottom=${bar.rect.bottom})`);
  assert.ok(top1 + sub.getBoundingClientRect().height <= window.innerHeight,
    `子菜单 bottom=${top1 + sub.getBoundingClientRect().height} 越过视口下沿 ${window.innerHeight}`);
  // 场景 2:父项贴近视口底部 → 子菜单必须整体收在视口内
  core.showCtxMenu(24, 20, [{ label: 'Parent', submenu: [{ label: 'Child', run() {} }] }]);
  const parent = parentOf();
  parent.rect = { left: 0, top: 580, right: 200, bottom: 610, width: 200, height: 30 };
  parent.dispatchEvent(new DomEvent('mouseenter'));
  const top2 = parseFloat(sub.style.top);
  assert.ok(top2 >= bar.rect.bottom + 2, `子菜单 top=${top2} 侵入了标题栏`);
  assert.ok(top2 + sub.getBoundingClientRect().height <= window.innerHeight,
    `子菜单 bottom=${top2 + sub.getBoundingClientRect().height} 越过视口下沿 ${window.innerHeight}`);
});

test('ephemeral modal with dataset.removeOnClose removes itself from DOM on Esc or backdrop close', async () => {
  const { core, document, add, app } = await setup();
  core.bindModalInteractions();
  const trigger = add(app, 'button', 'bc-trigger');
  trigger.focus();
  const modal = add(document.body, 'div', 'modal-broadcast', 'modal hidden');
  modal.dataset.removeOnClose = '1';
  const card = add(modal, 'div', '', 'modal-card');
  add(card, 'button', 'bc-cancel');
  core.openModal(modal);
  assert.equal(document.querySelectorAll('#modal-broadcast').length, 1);
  assert.equal(modal.classList.contains('hidden'), false);
  key(modal, 'Escape');
  assert.equal(document.querySelectorAll('#modal-broadcast').length, 0, 'Escape removes ephemeral modal from DOM');
  assert.equal(document.activeElement, trigger, 'focus restores to trigger');
});

test('三列菜单:图标槽恒定存在,> 8 项自动出过滤框且不占列表名额', async () => {
  const { core, ctx } = await setup();
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ label: `Item ${i}`, icon: 'copy', run() {} }));
  // 8 项:不显示过滤框
  core.showCtxMenu(10, 10, mk(8));
  assert.equal(ctx.querySelector('.menu-filter-input'), null, '8 项不显示过滤框');
  assert.equal(ctx.querySelectorAll('.menu-items-host .ctx-item').length, 8);
  assert.equal(ctx.querySelectorAll('.menu-items-host .ctx-item .ctx-icon').length, 8, '每一行都有图标槽');
  core.closeCtxMenu();
  // 9 项
  core.showCtxMenu(10, 10, mk(9));
  assert.ok(ctx.querySelector('.menu-filter-input'), '9 项自动显示过滤框');
  assert.equal(ctx.querySelectorAll('.menu-items-host .ctx-item').length, 9, '过滤框不占列表名额');
  assert.equal(ctx.querySelector('.menu-filter-input').closest('.menu-items-host'), null, '过滤框在列表之外');
  assert.equal(ctx.querySelector('.menu-quick-bar'), null, '菜单顶部不再有快捷按钮栏');
  core.closeCtxMenu();
});

test('三列菜单:checked 无图标渲染勾选槽,icon + checked 时图标槽标记 .on 并附加右侧 .ctx-check-mark', async () => {
  const { core, ctx } = await setup();
  core.showCtxMenu(10, 10, [
    { label: '开关项', checked: true, run() {} },
    { label: '带图标开关', icon: 'radio', checked: true, key: 'Ctrl+L', run() {} },
    { label: '未勾选图标开关', icon: 'list', checked: false, run() {} },
    { label: '普通项', icon: 'copy', run() {} },
  ]);
  const [plainCheck, iconCheck, uncheckedIcon, plain] = ctx.querySelectorAll('.menu-items-host .ctx-item');
  assert.equal(plainCheck.querySelector('.ctx-icon').getAttribute('aria-hidden'), 'true');
  assert.equal(plainCheck.querySelector('.ctx-icon').classList.contains('on'), true, '无图标但有 checked → 勾选槽上色');
  assert.equal(plainCheck.querySelector('.ctx-check-mark'), null, '无图标的勾选行第 1 列已有 ✓，不重复附加 .ctx-check-mark');
  assert.equal(iconCheck.querySelector('.ctx-icon').classList.contains('on'), true, 'icon + checked 左侧图标标记 .on');
  assert.equal(iconCheck.getAttribute('aria-checked'), 'true');
  const mark = iconCheck.querySelector('.ctx-check-mark');
  assert.ok(mark, 'icon + checked 必须在右侧渲染 .ctx-check-mark 勾选指示');
  assert.equal(mark.getAttribute('aria-hidden'), 'true');
  assert.ok(mark.innerHTML.includes('<svg'), '.ctx-check-mark 渲染 SVG 勾图标');
  const children = [...iconCheck.children];
  assert.ok(children.indexOf(mark) < children.indexOf(iconCheck.querySelector('.ctx-key')), '.ctx-check-mark 位于快捷键之前');
  assert.equal(uncheckedIcon.querySelector('.ctx-check-mark'), null, '未勾选的带图标开关不渲染 .ctx-check-mark');
  assert.equal(uncheckedIcon.getAttribute('aria-checked'), 'false');
  assert.equal(plain.querySelector('.ctx-icon').classList.contains('on'), false, '无图标无勾选 → 空占位不上色');
  assert.equal(plain.querySelector('.ctx-icon').getAttribute('class'), 'ctx-icon ctx-check', '空占位保留勾选列别名(ctx-check)但不上色');
  assert.equal(plain.querySelector('.ctx-check-mark'), null);
  core.closeCtxMenu();
});

test('三列菜单:tooltip 落地为 title,禁用原因仍在行上', async () => {
  const { core, ctx } = await setup();
  core.showCtxMenu(10, 10, [
    { label: '编辑', icon: 'pencil', tooltip: '编辑当前主机', run() {} },
    { label: '只读', icon: 'lock', disabled: true, reason: '未连接', run() {} },
  ]);
  const [edit, ro] = ctx.querySelectorAll('.menu-items-host .ctx-item');
  assert.equal(edit.title, '编辑当前主机');
  assert.equal(ro.getAttribute('aria-description'), '未连接');
  core.closeCtxMenu();
});

test('命令注册表的 icon/tooltip/keywords 透传到菜单项', async () => {
  const { commands } = await setup();
  commands.registerCommand('test.iconic', {
    label: '示例命令',
    icon: 'pencil',
    tooltip: (ctx) => `作用于 ${ctx?.name || '当前会话'}`,
    keywords: ['demo', 'sl'],
    run() {},
  });
  const item = commands.commandMenuItem('test.iconic', { name: 'host-01' });
  assert.equal(item.icon, 'pencil');
  assert.equal(item.tooltip, '作用于 host-01', 'tooltip 支持 (ctx) => string');
  assert.deepEqual(item.keywords, ['demo', 'sl']);
  assert.equal(commands.commandState('test.iconic', { name: 'host-02' }).tooltip, '作用于 host-02');
});

test('三列菜单:过滤框输入后只留命中项,空组与首尾分隔线折叠', async () => {
  const { core, ctx, document } = await setup();
  core.showCtxMenu(10, 10, [
    { label: '打开文件', keywords: ['open', 'dkwj'], run() {} },
    '-',
    { label: '复制路径', keywords: ['copy', 'fzlj'], run() {} },
    '-',
    { label: '跟随连接目录', keywords: ['follow', 'gsml'], run() {} },
  ]);
  const input = ctx.querySelector('.menu-filter-input');
  assert.equal(input, null, '3 项不出现过滤框,走键盘首字母跳转');
  core.closeCtxMenu();
  // 9 项菜单里过滤
  const items = [];
  for (let i = 0; i < 3; i++) items.push({ label: `文件 ${i}`, keywords: ['file'], run() {} });
  items.push('-');
  for (let i = 0; i < 3; i++) items.push({ label: `目录 ${i}`, keywords: ['dir'], run() {} });
  items.push('-');
  for (let i = 0; i < 3; i++) items.push({ label: `会话 ${i}`, keywords: ['session'], run() {} });
  core.showCtxMenu(10, 10, items);
  const box = ctx.querySelector('.menu-filter-input');
  assert.ok(box, '9 项出现过滤框');
  box.value = '文件';
  box.dispatchEvent(new DomEvent('input', { bubbles: true }));
  const rows = [...ctx.querySelectorAll('.menu-items-host .ctx-item')];
  assert.equal(rows.length, 3, '只剩 3 个命中项');
  assert.deepEqual(rows.map((r) => r.querySelector('.ctx-label').textContent), ['文件 0', '文件 1', '文件 2']);
  assert.equal(ctx.querySelectorAll('.menu-items-host .ctx-sep').length, 0, '空组/首尾分隔线全部折叠');
  box.value = 'zzz';
  box.dispatchEvent(new DomEvent('input', { bubbles: true }));
  assert.equal(ctx.querySelectorAll('.menu-items-host .ctx-item').length, 0);
  assert.ok(ctx.querySelector('.menu-empty'), '无命中显示空状态');
  assert.equal(ctx.querySelectorAll('.menu-items-host .ctx-sep').length, 0, '空态下不留分隔线');
  core.closeCtxMenu();
});

test('菜单空态:无搜索框不提示清空搜索框,支持自定义 emptyText', async () => {
  const { core, ctx, add, app } = await setup();
  // 1) 有搜索框且关键词无命中:保留搜索提示
  const items = Array.from({ length: 9 }, (_, i) => ({ label: `项 ${i}`, keywords: ['item'], run() {} }));
  core.showCtxMenu(10, 10, items);
  const box = ctx.querySelector('.menu-filter-input');
  assert.ok(box, '9 项菜单带搜索框');
  box.value = 'zzz';
  box.dispatchEvent(new DomEvent('input', { bubbles: true }));
  assert.equal(ctx.querySelector('.menu-empty-title').textContent, '无匹配菜单项');
  assert.equal(ctx.querySelector('.menu-empty-hint').textContent, '试试其它关键词,或清空搜索框');
  core.closeCtxMenu();
  // 2) 无搜索框的空菜单:不能穿帮提示「清空搜索框」
  core.showCtxMenu(10, 10, []);
  assert.equal(ctx.querySelector('.menu-empty-title').textContent, '暂无可用项');
  assert.equal(ctx.querySelector('.menu-empty-hint'), null);
  core.closeCtxMenu();
  // 3) 调用方自定义空态文案(如全部标签列表无标签)
  core.showCtxMenu(10, 10, [], { emptyText: '没有打开的标签' });
  assert.equal(ctx.querySelector('.menu-empty-title').textContent, '没有打开的标签');
  assert.equal(ctx.querySelector('.menu-empty-hint'), null);
  core.closeCtxMenu();
  // 4) bindMenuButton 透传 emptyText,按钮下拉同样落地
  const btn = add(app, 'button', 'btn-empty');
  core.bindMenuButton(btn, () => [], { label: '全部标签', alignRight: true, emptyText: '没有打开的标签' });
  btn.click();
  assert.equal(ctx.classList.contains('hidden'), false);
  assert.equal(ctx.querySelector('.menu-empty-title').textContent, '没有打开的标签');
  assert.equal(ctx.querySelector('.menu-empty-hint'), null);
  core.closeCtxMenu();
});

// ---- M2 键盘路径护栏(R1 打回:方向键只在「搜索框 ↔ 命中行」之间走)----

test('三列菜单:方向键只在「搜索框 ↔ 命中行」之间走,Home/End 归输入框', async () => {
  const { core, ctx, document } = await setup();
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ label: `项 ${i}`, icon: 'copy', run() {} }));
  core.showCtxMenu(10, 10, mk(9));
  const input = ctx.querySelector('.menu-filter-input');
  const rows = [...ctx.querySelectorAll('.menu-items-host .ctx-item')];
  // 恒等比较而不是 assert.equal:Mock DOM 元素是强连通的(子节点↔父节点、菜单↔行),
  // 失败时 assert.equal 会把两侧对象全量 inspect,路径组合爆炸直接打满 CPU。
  const focusOn = (el) => assert.ok(document.activeElement === el, '焦点应落在预期行/输入框上');
  input.focus();
  focusOn(input);
  // ① 搜索框 ↓ 落向列表首行
  key(input, 'ArrowDown');
  focusOn(rows[0]);
  // ② 首行 ↑ 回到搜索框
  key(rows[0], 'ArrowUp');
  focusOn(input);
  // ③ 搜索框里 Home/End 是移光标,不能抢焦点
  key(input, 'Home');
  focusOn(input);
  key(input, 'End');
  focusOn(input);
  // 搜索框 ↑ 落向末行,末行 ↓ 环形回首行
  key(input, 'ArrowUp');
  focusOn(rows.at(-1));
  key(rows.at(-1), 'ArrowDown');
  focusOn(rows[0]);
  core.closeCtxMenu();
});

test('三列菜单:过滤一级菜单时自动收起已展开的二级,不留孤儿浮层', async () => {
  const { core, ctx, document } = await setup();
  const items = Array.from({ length: 9 }, (_, i) => ({ label: `项 ${i}`, run() {} }));
  items[0] = { label: '分屏与布局', submenu: [{ label: '左右分屏', run() {} }] };
  core.showCtxMenu(10, 10, items);
  ctx.querySelectorAll('.ctx-item')[0].dispatchEvent(new DomEvent('mouseenter'));
  const sub = document.querySelector('#ctx-sub');
  assert.equal(sub.classList.contains('hidden'), false, '二级已展开');
  const box = ctx.querySelector('.menu-filter-input');
  box.value = '项 3';
  box.dispatchEvent(new DomEvent('input', { bubbles: true }));
  assert.equal(sub.classList.contains('hidden'), true, '父菜单重绘后二级必须收起');
  core.closeCtxMenu();
});

test('二级菜单:> 8 项自动出过滤框,方向键/首字母跳转/Esc 两段式与一级一致', async () => {
  const { core, ctx, document } = await setup();
  const children = Array.from({ length: 10 }, (_, i) => ({ label: `子项 ${i}`, keywords: [`z${i}`], run() {} }));
  core.showCtxMenu(10, 10, [{ label: '分屏与布局', submenu: children }]);
  ctx.querySelectorAll('.ctx-item')[0].dispatchEvent(new DomEvent('mouseenter'));
  const sub = document.querySelector('#ctx-sub');
  assert.ok(sub, '二级菜单必须创建 #ctx-sub');
  const rows = [...sub.querySelectorAll('.menu-items-host .ctx-item')];
  const focusOn = (el) => assert.ok(document.activeElement === el, '焦点应落在预期行/输入框上');
  rows[0].focus();
  key(rows[0], 'End');
  focusOn(rows[9]);
  key(rows[9], 'Home');
  focusOn(rows[0]);
  key(rows[0], 'ArrowDown');
  focusOn(rows[1]);
  // 首字母/连续键入跳转:单字符 z 是轮转语义,从第 0 项落到下一个命中项 rows[1](z1);
  // 再敲 7 拼成 z7,前缀细化留在当前行往后找,落到第 7 项。
  rows[0].focus();
  key(rows[0], 'z');
  focusOn(rows[1]);
  key(document.activeElement, '7');
  focusOn(rows[7]);
  // 过滤:子菜单内搜索框只留命中项
  const box = sub.querySelector('.menu-filter-input');
  box.value = '子项 7';
  box.dispatchEvent(new DomEvent('input', { bubbles: true }));
  const left = [...sub.querySelectorAll('.menu-items-host .ctx-item')];
  assert.equal(left.length, 1);
  assert.equal(left[0].querySelector('.ctx-label').textContent, '子项 7');
  // Esc 两段式:先清空查询词(二级还开着),再按一次只收二级,一级不动
  box.focus();
  key(box, 'Escape');
  assert.equal(sub.classList.contains('hidden'), false, '第一下 Esc 只清空查询词');
  assert.equal(box.value, '');
  assert.equal(sub.querySelectorAll('.menu-items-host .ctx-item').length, 10, '清空后恢复 10 项');
  key(box, 'Escape');
  assert.equal(sub.classList.contains('hidden'), true, '第二下 Esc 收起二级');
  assert.equal(ctx.classList.contains('hidden'), false, '一级菜单不受影响');
  core.closeCtxMenu();
});

// ---- T1: 菜单搜索框点击聚焦 / IME 守卫 / 子菜单键盘与悬停 / 弹窗内子菜单焦点陷阱 / 右键与重复监听清理 ----

test('AC-1 菜单 mousedown: 放行搜索框原生聚焦，点击 .menu-filter 容器转焦输入框，分隔线与空白处仍阻止失焦', async () => {
  const { core, ctx, document } = await setup();
  const children = [
    ...Array.from({ length: 4 }, (_, i) => ({ label: `子项 ${i}`, run() {} })),
    '-',
    ...Array.from({ length: 5 }, (_, i) => ({ label: `子项 ${i + 4}`, run() {} })),
  ];
  const items = [
    { label: '分屏与布局', submenu: children },
    '-',
    ...Array.from({ length: 8 }, (_, i) => ({ label: `主项 ${i}`, run() {} })),
  ];
  const mousedown = (el) => {
    const ev = new DomEvent('mousedown', { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev;
  };
  core.showCtxMenu(10, 10, items);

  // 一级菜单（≥9 项）
  const rootFilter = ctx.querySelector('.menu-filter');
  const rootIcon = ctx.querySelector('.menu-filter-ico');
  const rootInput = ctx.querySelector('.menu-filter-input');
  const rootSep = ctx.querySelector('.ctx-sep');
  assert.ok(rootFilter && rootIcon && rootInput && rootSep);

  assert.equal(mousedown(rootInput).defaultPrevented, false, '一级搜索框 input 的 mousedown 不应被 preventDefault');
  const rootIconEv = mousedown(rootIcon);
  assert.equal(rootIconEv.defaultPrevented, true, '点击一级放大镜图标应阻止失焦');
  assert.ok(document.activeElement === rootInput, '点击一级放大镜图标后焦点落入搜索框');
  ctx.querySelector('.ctx-item').focus();
  const rootBoxEv = mousedown(rootFilter);
  assert.equal(rootBoxEv.defaultPrevented, true, '点击一级 .menu-filter 内边距区应阻止失焦');
  assert.ok(document.activeElement === rootInput, '点击一级 .menu-filter 容器区后焦点落入搜索框');
  assert.equal(mousedown(rootSep).defaultPrevented, true, '点击一级分隔线仍应 preventDefault');
  assert.equal(mousedown(ctx).defaultPrevented, true, '点击一级菜单空白处仍应 preventDefault');

  // 二级菜单（≥9 项）
  ctx.querySelector('.ctx-parent').dispatchEvent(new DomEvent('mouseenter'));
  const sub = document.querySelector('#ctx-sub');
  const subFilter = sub.querySelector('.menu-filter');
  const subIcon = sub.querySelector('.menu-filter-ico');
  const subInput = sub.querySelector('.menu-filter-input');
  const subSep = sub.querySelector('.ctx-sep');
  assert.ok(subFilter && subIcon && subInput && subSep);

  assert.equal(mousedown(subInput).defaultPrevented, false, '二级搜索框 input 的 mousedown 不应被 preventDefault');
  sub.querySelector('.ctx-item').focus();
  const subIconEv = mousedown(subIcon);
  assert.equal(subIconEv.defaultPrevented, true, '点击二级放大镜图标应阻止失焦');
  assert.ok(document.activeElement === subInput, '点击二级放大镜图标后焦点落入二级搜索框');
  sub.querySelector('.ctx-item').focus();
  const subBoxEv = mousedown(subFilter);
  assert.equal(subBoxEv.defaultPrevented, true, '点击二级 .menu-filter 容器区应阻止失焦');
  assert.ok(document.activeElement === subInput, '点击二级 .menu-filter 容器区后焦点落入二级搜索框');
  assert.equal(mousedown(subSep).defaultPrevented, true, '点击二级分隔线仍应 preventDefault');
  assert.equal(mousedown(sub).defaultPrevented, true, '点击二级菜单空白处仍应 preventDefault');

  core.closeCtxMenu();
});

test('AC-2 IME 组合态守卫: isComposing 与 keyCode=229 均不触发菜单搜索框与弹窗按键动作', async () => {
  const { core, ctx, document, add, prompt, input: promptInput } = await setup();
  let runs = 0;
  const items = Array.from({ length: 9 }, (_, i) => ({ label: `项 ${i}`, run() { runs++; } }));
  const imeCases = [
    { label: 'isComposing: true', init: { isComposing: true } },
    { label: 'isComposing: false, keyCode: 229', init: { isComposing: false, keyCode: 229 } },
  ];

  // 1) 菜单搜索框内的组合态按键
  core.showCtxMenu(10, 10, items);
  const filterInput = ctx.querySelector('.menu-filter-input');
  filterInput.focus();
  filterInput.value = '项 1';
  filterInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  assert.equal(ctx.querySelectorAll('.menu-items-host .ctx-item').length, 1);

  for (const { label, init } of imeCases) {
    for (const k of ['Enter', 'Escape', 'ArrowDown', 'ArrowUp', 'Tab']) {
      const ev = key(filterInput, k, init);
      assert.equal(ev.defaultPrevented, false, `${label} 下菜单搜索框 ${k} 不应被拦截`);
      assert.equal(runs, 0, `${label} 下菜单搜索框 ${k} 不得执行菜单项`);
      assert.equal(filterInput.value, '项 1', `${label} 下菜单搜索框 ${k} 不得清空查询词`);
      assert.ok(document.activeElement === filterInput, `${label} 下菜单搜索框 ${k} 不得移走焦点`);
      assert.equal(ctx.classList.contains('hidden'), false, `${label} 下菜单搜索框 ${k} 不得关闭菜单`);
    }
  }
  core.closeCtxMenu();

  // 2) 普通弹窗内输入框的组合态 Esc / Tab
  const modal = add(document.body, 'div', 'modal-ime-test', 'modal hidden');
  const modalInput = add(modal, 'input', 'modal-ime-input');
  add(modal, 'button', 'modal-ime-ok');
  core.openModal(modal);
  modalInput.focus();
  for (const { label, init } of imeCases) {
    for (const k of ['Escape', 'Tab']) {
      const ev = key(modalInput, k, init);
      assert.equal(ev.defaultPrevented, false, `${label} 下弹窗输入框 ${k} 不应被拦截`);
      assert.equal(modal.classList.contains('hidden'), false, `${label} 下弹窗输入框 ${k} 不得关闭弹窗`);
      assert.ok(document.activeElement === modalInput, `${label} 下弹窗输入框 ${k} 不得移走焦点`);
    }
  }
  key(modalInput, 'Escape');
  assert.equal(modal.classList.contains('hidden'), true, '非组合态 Escape 正常关闭弹窗');

  // 3) askPrompt 输入框的组合态 Enter / Escape / Tab
  const promptPromise = core.askPrompt('输入名称');
  await flush();
  promptInput.value = '测试';
  for (const { label, init } of imeCases) {
    for (const k of ['Enter', 'Escape', 'Tab']) {
      const ev = key(promptInput, k, init);
      assert.equal(ev.defaultPrevented, false, `${label} 下 prompt 输入框 ${k} 不应被拦截`);
      assert.equal(prompt.classList.contains('hidden'), false, `${label} 下 prompt 输入框 ${k} 不得关闭或提交`);
      assert.ok(document.activeElement === promptInput, `${label} 下 prompt 输入框 ${k} 不得移走焦点`);
    }
  }
  key(promptInput, 'Escape');
  assert.equal(await promptPromise, null, '非组合态 Escape 正常取消 prompt');
});

test('AC-3 子菜单焦点掉回 body 时 Esc 仅关二级；二级搜索框聚焦或有词时一级 mouseover 不误关二级', async () => {
  const { core, ctx, document } = await setup();
  const children = Array.from({ length: 10 }, (_, i) => ({ label: `子项 ${i}`, run() {} }));
  core.showCtxMenu(10, 10, [
    { label: '普通项', run() {} },
    { label: '分屏与布局', submenu: children },
  ]);
  const [plainItem, parentItem] = ctx.querySelectorAll('.menu-items-host .ctx-item');
  assert.ok(document.activeElement === plainItem, '初始焦点在第一行普通项');

  // 悬停父项：mouseenter 会 blur 前一项使焦点掉回 document.body，并展开 #ctx-sub（focus: false）
  parentItem.dispatchEvent(new DomEvent('mouseenter'));
  const sub = document.querySelector('#ctx-sub');
  assert.ok(sub && !sub.classList.contains('hidden'), '悬停父项后二级已展开');
  assert.ok(document.activeElement === document.body, '焦点掉回 document.body');

  // 焦点在 document.body 且 #ctx-sub 展开时按 Esc：仅关闭 #ctx-sub，#ctx-menu 保持打开并还原焦点到父项
  key(document.body, 'Escape');
  assert.equal(sub.classList.contains('hidden'), true, 'Esc 仅关闭 #ctx-sub');
  assert.equal(ctx.classList.contains('hidden'), false, '一级 #ctx-menu 保持打开');
  assert.ok(document.activeElement === parentItem, '关闭二级后焦点回到父项');

  // 重新展开二级，测试一级 mouseover 防误关保护
  parentItem.dispatchEvent(new DomEvent('mouseenter'));
  assert.equal(sub.classList.contains('hidden'), false);
  const subInput = sub.querySelector('.menu-filter-input');

  // 1) 二级搜索框聚焦（尚无搜索词）时，悬停一级非父项不关闭 #ctx-sub
  subInput.focus();
  plainItem.dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 20, clientY: 20 }));
  assert.equal(sub.classList.contains('hidden'), false, '二级搜索框聚焦时，一级 mouseover 非父项不得关闭二级');

  // 2) 二级有过滤词（即使焦点移回 body）时，悬停一级非父项仍不关闭 #ctx-sub
  subInput.value = '子项 3';
  subInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  subInput.blur();
  plainItem.dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 25, clientY: 25 }));
  assert.equal(sub.classList.contains('hidden'), false, '二级有搜索词时，一级 mouseover 非父项不得关闭二级');

  // 3) 清空搜索词且无焦点时，一级 mouseover 非父项照常关闭 #ctx-sub
  subInput.value = '';
  subInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  plainItem.dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 30, clientY: 30 }));
  assert.equal(sub.classList.contains('hidden'), true, '二级未使用时，一级 mouseover 非父项正常关闭二级');

  core.closeCtxMenu();
});

test('AC-4 弹窗内打开 #ctx-sub: 焦点不被抢回弹窗、Esc 分层关闭、搜索框 Tab 关闭整棵菜单且焦点不逃出弹窗', async () => {
  const { core, ctx, document, add } = await setup();
  const modal = add(document.body, 'div', 'modal-sub-test', 'modal hidden');
  const modalBtn = add(modal, 'button', 'modal-menu-trigger');
  add(modal, 'button', 'modal-other-btn');
  const children = Array.from({ length: 10 }, (_, i) => ({ label: `操作 ${i}`, run() {} }));
  const openInModal = () => {
    modalBtn.focus();
    core.showCtxMenu(40, 40, [
      { label: '一级普通项', run() {} },
      { label: '更多操作', submenu: children },
    ], { trigger: modalBtn, returnFocus: modalBtn });
    const parent = ctx.querySelector('.ctx-parent');
    parent.dispatchEvent(new DomEvent('mouseenter'));
    return { parent, sub: document.querySelector('#ctx-sub') };
  };

  core.openModal(modal);
  let { parent, sub } = openInModal();
  const subInput = sub.querySelector('.menu-filter-input');
  const subFirstRow = sub.querySelector('.menu-items-host .ctx-item');

  // 聚焦 #ctx-sub 搜索框和菜单项，不被 focusin 焦点陷阱抢回 modal
  subInput.focus();
  assert.ok(document.activeElement === subInput, '弹窗内聚焦 #ctx-sub 搜索框不被 top.focus() 抢回');
  subFirstRow.focus();
  assert.ok(document.activeElement === subFirstRow, '弹窗内聚焦 #ctx-sub 菜单项不被 top.focus() 抢回');

  // 按 Escape：先关 #ctx-sub，再关 #ctx-menu，弹窗始终保持打开
  key(subFirstRow, 'Escape');
  assert.equal(sub.classList.contains('hidden'), true, '第一次 Esc 关闭 #ctx-sub');
  assert.equal(ctx.classList.contains('hidden'), false, '#ctx-menu 保持打开');
  assert.equal(modal.classList.contains('hidden'), false, '弹窗保持打开');
  assert.ok(document.activeElement === parent, '焦点回到父项');

  key(parent, 'Escape');
  assert.equal(ctx.classList.contains('hidden'), true, '第二次 Esc 关闭 #ctx-menu');
  assert.equal(modal.classList.contains('hidden'), false, '弹窗仍然保持打开');
  assert.ok(document.activeElement === modalBtn, '焦点还原到弹窗内触发钮');

  // 焦点掉回 body 且 #ctx-sub 展开时按 Escape，同样只关 #ctx-sub 不关弹窗
  ({ sub } = openInModal());
  assert.ok(document.activeElement === document.body);
  key(document.body, 'Escape');
  assert.equal(sub.classList.contains('hidden'), true, 'body 焦点下 Esc 仅关 #ctx-sub');
  assert.equal(ctx.classList.contains('hidden'), false, '#ctx-menu 仍开');
  assert.equal(modal.classList.contains('hidden'), false, '弹窗仍开');
  core.closeCtxMenu();

  // 在 #ctx-sub 搜索框按 Tab：关闭整棵菜单，弹窗保持打开，且焦点回到弹窗内不逃逸
  ({ sub } = openInModal());
  const tabInput = sub.querySelector('.menu-filter-input');
  tabInput.focus();
  const tabEv = key(tabInput, 'Tab');
  assert.equal(tabEv.defaultPrevented, true, '搜索框 Tab 必须阻止浏览器默认移焦');
  assert.equal(sub.classList.contains('hidden'), true, 'Tab 关闭 #ctx-sub');
  assert.equal(ctx.classList.contains('hidden'), true, 'Tab 同时关闭 #ctx-menu');
  assert.equal(modal.classList.contains('hidden'), false, 'Tab 不关闭弹窗');
  assert.equal(modal.contains(document.activeElement), true, 'Tab 关闭菜单后焦点留在弹窗内');
  assert.ok(document.activeElement === modalBtn, '焦点精准还原到弹窗内触发钮');

  // 在 #ctx-sub 菜单项按 Tab：同样关闭整棵菜单且焦点回到弹窗内
  ({ sub } = openInModal());
  const tabRow = sub.querySelector('.menu-items-host .ctx-item');
  tabRow.focus();
  const rowTabEv = key(tabRow, 'Tab');
  assert.equal(rowTabEv.defaultPrevented, true);
  assert.equal(sub.classList.contains('hidden'), true);
  assert.equal(ctx.classList.contains('hidden'), true);
  assert.equal(modal.classList.contains('hidden'), false);
  assert.equal(modal.contains(document.activeElement), true, '子菜单项按 Tab 后焦点不逃逸出弹窗');

  core.closeModal(modal);
});

test('AC-5 菜单上右键不关闭菜单、openCtxSubmenu 无重复 _reasonBound、.menu-filter 具备 cursor: text', async () => {
  const h = await setup();
  const menus = await loadContextMenus(h.context, {
    $: (sel) => h.document.querySelector(sel),
    bindCtxMenuDismiss: h.core.bindCtxMenuDismiss,
    closeCtxMenu: h.core.closeCtxMenu,
    hasOpenModal: h.core.hasOpenModal,
    PLATFORM: h.core.PLATFORM,
    showCtxMenu: h.core.showCtxMenu,
    state: h.core.state,
    ctxSections,
  });
  menus.bindContextMenu();

  const children = Array.from({ length: 9 }, (_, i) => ({ label: `子项 ${i}`, run() {} }));
  h.core.showCtxMenu(10, 10, [
    { label: '父项', submenu: children },
    ...Array.from({ length: 8 }, (_, i) => ({ label: `主项 ${i}`, run() {} })),
  ]);
  h.ctx.querySelector('.ctx-parent').dispatchEvent(new DomEvent('mouseenter'));
  const sub = h.document.querySelector('#ctx-sub');
  assert.equal(h.ctx.classList.contains('hidden'), false);
  assert.equal(sub.classList.contains('hidden'), false);

  const rightClick = (target) => {
    const ev = new DomEvent('contextmenu', { bubbles: true, cancelable: true, target });
    h.window.dispatchEvent(ev);
    return ev;
  };
  // 在 #ctx-menu 与 #ctx-sub（含搜索框与菜单项）上派发 contextmenu 不关闭菜单
  for (const el of [h.ctx, h.ctx.querySelector('.menu-filter-input'), sub, sub.querySelector('.menu-filter-input')]) {
    const ev = rightClick(el);
    assert.equal(ev.defaultPrevented, true, '菜单上右键仍阻止原生菜单');
    assert.equal(h.ctx.classList.contains('hidden'), false, '菜单上右键不得关闭 #ctx-menu');
    assert.equal(sub.classList.contains('hidden'), false, '菜单上右键不得关闭 #ctx-sub');
  }
  // 菜单外空白处右键仍正常关闭
  rightClick(h.app);
  assert.equal(h.ctx.classList.contains('hidden'), true, '菜单外空白处右键仍关闭菜单');

  // openCtxSubmenu 不再存在重复的 sub._reasonBound 监听
  assert.equal(sub._reasonBound, undefined, 'sub 不应存在重复的 _reasonBound 标记');
  assert.equal((sub.listeners.get('focusin') || []).length, 1, 'sub 只应绑定一份 focusin 监听');
  assert.equal((sub.listeners.get('mouseover') || []).length, 1, 'sub 只应绑定一份 mouseover 监听');
  const ctxMenuSrc = await readFile(new URL('../src/modules/core/ctx-menu.js', import.meta.url), 'utf8');
  assert.equal(ctxMenuSrc.includes('_reasonBound'), false, 'ctx-menu.js 不应残留 _reasonBound');

  // .menu-filter 具备 cursor: text
  const cssSrc = await readFile(new URL('../src/styles/workspace-menus.css', import.meta.url), 'utf8');
  const filterRule = cssSrc.match(/\.menu-filter\s*\{[^}]*\}/)?.[0] || '';
  assert.match(filterRule, /\bcursor:\s*text\s*;/, '.menu-filter 必须声明 cursor: text');
});

test('UX #5 #ctx-menu: 指针悬停 0ms 瞬移、禁项/分隔线隐藏滑块、不 blur 搜索框且悬停后 ↑↓/Enter 顺滑衔接', async () => {
  const h = await setup();
  let ranLabel = '';
  const items = [
    { label: '复制', disabled: true, reason: '无选区', run() { ranLabel = '复制'; } },
    { label: '粘贴', run() { ranLabel = '粘贴'; } },
    '-',
    { label: '录制会话', run() { ranLabel = '录制会话'; } },
    { label: '新增文件分屏', run() { ranLabel = '新增文件分屏'; } },
    ...Array.from({ length: 6 }, (_, i) => ({ label: `扩展项 ${i}`, run() { ranLabel = `扩展项 ${i}`; } })),
  ];
  h.core.showCtxMenu(10, 10, items);

  const host = h.ctx.querySelector('.menu-items-host');
  const layer = host.querySelector('.nb-glide-layer');
  const rows = [...host.querySelectorAll('.ctx-item')];
  const sep = host.querySelector('.ctx-sep');
  const filterInput = h.ctx.querySelector('.menu-filter-input');
  host.rect = { left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400 };
  rows.forEach((r, idx) => {
    r.offsetParent = host;
    r.offsetTop = idx * 30;
    r.rect = { left: 0, top: idx * 30, right: 200, bottom: idx * 30 + 28, width: 200, height: 28 };
  });

  // 打开后焦点落在首个可用项「粘贴」(rows[1])
  assert.equal(h.document.activeElement, rows[1]);

  // 1) 真指针移到「录制会话」(rows[2])：滑块 0ms 瞬移(data-ready="false")，旧焦点项 blur 且滑块不被误藏
  h.ctx.dispatchEvent(new DomEvent('mousemove', { bubbles: true, clientX: 40, clientY: 70 }));
  rows[2].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 45, clientY: 72 }));
  rows[2].dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 45, clientY: 72 }));
  assert.equal(layer.dataset.ready, 'false', '右键菜单指针悬停必须保持 data-ready="false" 0ms 跟手');
  assert.equal(layer.style['--glide-y'], '60px');
  assert.equal(layer.style['--glide-o'], '1');
  assert.notEqual(h.document.activeElement, rows[1], '指针移到其他项后应清除首项残留焦点');

  // 2) 悬停状态下按 ArrowDown：从悬停项 rows[2] 顺滑步进到 rows[3]（「新增文件分屏」），而非跳回首项
  const downEv = new DomEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
  h.document.dispatchEvent(downEv);
  assert.equal(h.document.activeElement, rows[3]);

  // 3) 再次悬停 rows[2] 后直接按 Enter：执行悬停项
  h.ctx.dispatchEvent(new DomEvent('mousemove', { bubbles: true, clientX: 46, clientY: 73 }));
  rows[2].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 47, clientY: 74 }));
  rows[2].dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 47, clientY: 74 }));
  const enterEv = new DomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  h.document.dispatchEvent(enterEv);
  await new Promise((r) => setImmediate(r));
  assert.equal(ranLabel, '录制会话');

  // 4) 重开菜单：悬停禁用项与分隔线均隐藏滑块，且当焦点在搜索框时悬停菜单项绝不 blur 搜索框
  h.core.showCtxMenu(10, 10, items);
  const host2 = h.ctx.querySelector('.menu-items-host');
  const layer2 = host2.querySelector('.nb-glide-layer');
  const rows2 = [...host2.querySelectorAll('.ctx-item')];
  const sep2 = host2.querySelector('.ctx-sep');
  const filter2 = h.ctx.querySelector('.menu-filter-input');
  host2.rect = { left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400 };
  rows2.forEach((r, idx) => {
    r.offsetParent = host2;
    r.offsetTop = idx * 30;
    r.rect = { left: 0, top: idx * 30, right: 200, bottom: idx * 30 + 28, width: 200, height: 28 };
  });

  rows2[2].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 50, clientY: 75 }));
  assert.equal(layer2.style['--glide-o'], '1');
  rows2[0].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 50, clientY: 10 }));
  assert.equal(layer2.style['--glide-o'], '0', '悬停禁用项必须隐藏滑块');
  rows2[2].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 50, clientY: 75 }));
  assert.equal(layer2.style['--glide-o'], '1');
  sep2.dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 50, clientY: 50 }));
  assert.equal(layer2.style['--glide-o'], '0', '悬停分隔线必须隐藏滑块');

  filter2.focus();
  assert.equal(h.document.activeElement, filter2);
  h.ctx.dispatchEvent(new DomEvent('mousemove', { bubbles: true, clientX: 52, clientY: 76 }));
  rows2[2].dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 53, clientY: 77 }));
  assert.equal(h.document.activeElement, filter2, '指针划过菜单项绝不可 blur 顶部搜索框');

  // 5) 回归 #1：同坐标边界事件（布局位移导致指针不动但落点换到 rows2[3]）时，高亮与 Enter 必须同指 rows2[3]
  ranLabel = '';
  h.ctx.dispatchEvent(new DomEvent('mousemove', { bubbles: true, clientX: 60, clientY: 90 }));
  rows2[2].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 61, clientY: 91 }));
  rows2[2].dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 61, clientY: 91 }));
  // 模拟静止指针同坐标 (60, 90) 的边界事件落到 rows2[3]（「新增文件分屏」）
  rows2[3].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 60, clientY: 90 }));
  rows2[3].dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 60, clientY: 90 }));
  assert.equal(layer2.style['--glide-y'], '90px', '同坐标边界事件将高亮移至 rows2[3]');
  filter2.blur();
  const enterShifted = new DomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  h.document.dispatchEvent(enterShifted);
  await new Promise((r) => setImmediate(r));
  assert.equal(ranLabel, '新增文件分屏', 'Enter 必须执行当前高亮的 rows2[3]，不得错执行旧悬停项 rows2[2]');

  // 6) 回归 #2：聚焦顶部搜索框时，悬停带子菜单的 .ctx-parent 父项绝不可夺走搜索框焦点
  const parentItems = [
    { label: '分屏与布局', submenu: [{ label: '横向分屏', run() {} }] },
    ...Array.from({ length: 8 }, (_, i) => ({ label: `普通项 ${i}`, run() {} })),
  ];
  h.core.showCtxMenu(10, 10, parentItems);
  const filter3 = h.ctx.querySelector('.menu-filter-input');
  const parentBtn = h.ctx.querySelector('.ctx-parent');
  filter3.focus();
  assert.equal(h.document.activeElement, filter3);
  parentBtn.dispatchEvent(new DomEvent('mouseenter', { bubbles: false }));
  parentBtn.dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 30, clientY: 40 }));
  parentBtn.dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 30, clientY: 40 }));
  assert.equal(h.document.activeElement, filter3, '悬停子菜单父项时必须保留顶部搜索框焦点');

  // 7) 回归 R2-#1：焦点在搜索框内，悬停第 2 个可用项后按 Enter，必须执行高亮的第 2 项而非第 1 项
  let picked = '';
  const searchItems = [
    { label: '命令 Alpha', run() { picked = 'Alpha'; } },
    { label: '命令 Beta', run() { picked = 'Beta'; } },
    ...Array.from({ length: 7 }, (_, i) => ({ label: `命令 Extra ${i}`, run() { picked = `Extra ${i}`; } })),
  ];
  h.core.showCtxMenu(10, 10, searchItems);
  const host4 = h.ctx.querySelector('.menu-items-host');
  const rows4 = [...host4.querySelectorAll('.ctx-item')];
  const filter4 = h.ctx.querySelector('.menu-filter-input');
  host4.rect = { left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400 };
  rows4.forEach((r, idx) => {
    r.offsetParent = host4;
    r.offsetTop = idx * 30;
    r.rect = { left: 0, top: idx * 30, right: 200, bottom: idx * 30 + 28, width: 200, height: 28 };
  });
  filter4.focus();
  assert.equal(h.document.activeElement, filter4);
  rows4[1].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 40, clientY: 40 }));
  rows4[1].dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 40, clientY: 40 }));
  assert.equal(h.document.activeElement, filter4, '悬停结果项期间焦点仍留在搜索框');
  const filterEnter = new DomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  filter4.dispatchEvent(filterEnter);
  await new Promise((r) => setImmediate(r));
  assert.equal(picked, 'Beta', '搜索框聚焦且悬停第 2 项时，Enter 必须执行高亮的第 2 项');

  // 8) 回归 R2-#2：悬停父项展开子菜单（焦点在 body）时，按 ArrowRight 进子菜单首项，且 Esc 仍由子菜单处理
  const subItems = [
    { label: '普通首项', run() {} },
    { label: '布局父项', submenu: [{ label: '子项一', run() {} }, { label: '子项二', run() {} }] },
  ];
  h.core.showCtxMenu(10, 10, subItems);
  const host5 = h.ctx.querySelector('.menu-items-host');
  const rows5 = [...host5.querySelectorAll('.ctx-item')];
  host5.rect = { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 };
  rows5.forEach((r, idx) => {
    r.offsetParent = host5;
    r.offsetTop = idx * 30;
    r.rect = { left: 0, top: idx * 30, right: 200, bottom: idx * 30 + 28, width: 200, height: 28 };
  });
  rows5[1].dispatchEvent(new DomEvent('mouseenter', { bubbles: false }));
  rows5[1].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 40, clientY: 40 }));
  const sub5 = h.document.querySelector('#ctx-sub');
  assert.equal(sub5.classList.contains('hidden'), false, '悬停父项展开子菜单');
  assert.equal(h.document.activeElement, h.document.body, '悬停父项后焦点落回 body');
  const rightEv = new DomEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
  h.document.dispatchEvent(rightEv);
  assert.equal(h.document.activeElement, sub5.querySelector('.ctx-item'), 'ArrowRight 应将焦点送入已展开子菜单的首个可用项');

  // 9) 回归 R3-#1 & R3-#2：
  //    a) 搜索框聚焦时悬停 .ctx-parent（展开子菜单）再按 Enter，应进入子菜单首个可用行而非折叠关闭；
  //    b) 子菜单首行禁用且带行尾 action 按钮时，ArrowRight 与搜索框 Enter 均必须聚焦第 2 行可用 .ctx-item，而非首行 .ctx-row-action。
  const actionSubMenu = [
    { label: '禁用子项', disabled: true, action: { label: '删除', run() {} }, run() {} },
    { label: '可用子项', run() {} },
  ];
  const r3Items = [
    { label: '普通首项', run() {} },
    { label: '带动作子菜单', submenu: actionSubMenu },
    ...Array.from({ length: 7 }, (_, i) => ({ label: `填充项 ${i}`, run() {} })),
  ];
  h.core.showCtxMenu(10, 10, r3Items);
  const host6 = h.ctx.querySelector('.menu-items-host');
  const rows6 = [...host6.querySelectorAll('.ctx-item')];
  const filter6 = h.ctx.querySelector('.menu-filter-input');
  host6.rect = { left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400 };
  rows6.forEach((r, idx) => {
    r.offsetParent = host6;
    r.offsetTop = idx * 30;
    r.rect = { left: 0, top: idx * 30, right: 200, bottom: idx * 30 + 28, width: 200, height: 28 };
  });

  // 搜索框聚焦 -> 悬停父项展开子菜单 -> 按 Enter：子菜单保持打开，焦点落在「可用子项」（跳过禁用首行与其 .ctx-row-action）
  filter6.focus();
  rows6[1].dispatchEvent(new DomEvent('mouseenter', { bubbles: false }));
  rows6[1].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 40, clientY: 40 }));
  rows6[1].dispatchEvent(new DomEvent('mouseover', { bubbles: true, clientX: 40, clientY: 40 }));
  const sub6 = h.document.querySelector('#ctx-sub');
  assert.equal(sub6.classList.contains('hidden'), false, '悬停父项展开子菜单');
  assert.equal(h.document.activeElement, filter6, '焦点仍在搜索框');
  const subRows6 = [...sub6.querySelectorAll('.menu-items-host .ctx-item')];
  assert.ok(sub6.querySelector('.ctx-row-action'), '禁用首行确实带有行尾次操作按钮');

  filter6.dispatchEvent(new DomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.equal(sub6.classList.contains('hidden'), false, '搜索框按 Enter 不得折叠已展开的子菜单');
  assert.equal(h.document.activeElement, subRows6[1], '搜索框 Enter 进入子菜单时必须跳过禁用首行及行尾按钮，落焦首个可用 .ctx-item');

  // 同样验证 ArrowRight 路径：悬停父项（焦点落回 body）按 ArrowRight 同样聚焦「可用子项」而非 .ctx-row-action
  h.document.activeElement.blur();
  rows6[1].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 41, clientY: 41 }));
  h.document.dispatchEvent(new DomEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.equal(h.document.activeElement, subRows6[1], 'ArrowRight 进入子菜单时必须聚焦首个可用 .ctx-item 而非行尾按钮');

  // 当子菜单全为禁用项时，回落聚焦首个禁用 .ctx-item（不报错）
  const allDisabledSub = [
    { label: '全禁一', disabled: true, run() {} },
    { label: '全禁二', disabled: true, run() {} },
  ];
  h.core.showCtxMenu(10, 10, [
    { label: '普通项', run() {} },
    { label: '全禁父项', submenu: allDisabledSub },
  ]);
  const host7 = h.ctx.querySelector('.menu-items-host');
  const rows7 = [...host7.querySelectorAll('.ctx-item')];
  host7.rect = { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 };
  rows7.forEach((r, idx) => {
    r.offsetParent = host7;
    r.offsetTop = idx * 30;
    r.rect = { left: 0, top: idx * 30, right: 200, bottom: idx * 30 + 28, width: 200, height: 28 };
  });
  rows7[1].dispatchEvent(new DomEvent('mouseenter', { bubbles: false }));
  rows7[1].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 40, clientY: 40 }));
  const sub7 = h.document.querySelector('#ctx-sub');
  h.document.dispatchEvent(new DomEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.equal(h.document.activeElement, sub7.querySelector('.menu-items-host .ctx-item'), '全禁用子菜单应安全回落到首个 .ctx-item');

  // 10) 回归 R4-#1：悬停标签 A 同时聚焦标签 B 的行尾操作钮（.ctx-row-action）时按 Enter，
  //     document 捕获监听不得拦截激活标签 A，必须放行给当前聚焦的行尾按钮执行。
  let activatedTab = '';
  let closedTab = '';
  h.core.showCtxMenu(10, 10, [
    { label: '标签 A', run() { activatedTab = 'A'; }, action: { label: '关闭 A', run() { closedTab = 'A'; } } },
    { label: '标签 B', run() { activatedTab = 'B'; }, action: { label: '关闭 B', run() { closedTab = 'B'; } } },
  ]);
  const host8 = h.ctx.querySelector('.menu-items-host');
  const rows8 = [...host8.querySelectorAll('.ctx-item')];
  const actions8 = [...host8.querySelectorAll('.ctx-row-action')];
  host8.rect = { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 };
  rows8.forEach((r, idx) => {
    r.offsetParent = host8;
    r.offsetTop = idx * 30;
    r.rect = { left: 0, top: idx * 30, right: 170, bottom: idx * 30 + 28, width: 170, height: 28 };
  });

  // 先悬停标签 A（滑块停在 A），再聚焦标签 B 的行尾关闭按钮
  rows8[0].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 30, clientY: 12 }));
  actions8[1].focus();
  assert.equal(h.document.activeElement, actions8[1]);
  const actionEnter = new DomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  h.document.dispatchEvent(actionEnter);
  await new Promise((r) => setImmediate(r));
  assert.equal(actionEnter.defaultPrevented, false, '行尾操作按钮聚焦时，菜单捕获监听不得截断 Enter');
  assert.equal(activatedTab, '', '不得误激活悬停中的标签 A');
  assert.equal(closedTab, '');

  // 11) 回归 R5-#1：悬停 .ctx-parent 展开子菜单且焦点落回 body 时，按 Enter 进入子菜单首个可用项；
  //     若指针已移入子菜单悬停某子项，按 Enter 仍由子菜单执行该子项，且 Escape 仍收起子菜单。
  let subRan = '';
  h.core.showCtxMenu(10, 10, [
    { label: '普通首项', run() {} },
    {
      label: '布局父项',
      submenu: [
        { label: '禁子项', disabled: true, run() { subRan = 'disabled'; } },
        { label: '横向分屏', run() { subRan = 'split-h'; } },
        { label: '纵向分屏', run() { subRan = 'split-v'; } },
      ],
    },
  ]);
  const host9 = h.ctx.querySelector('.menu-items-host');
  const rows9 = [...host9.querySelectorAll('.ctx-item')];
  host9.rect = { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 };
  rows9.forEach((r, idx) => {
    r.offsetParent = host9;
    r.offsetTop = idx * 30;
    r.rect = { left: 0, top: idx * 30, right: 200, bottom: idx * 30 + 28, width: 200, height: 28 };
  });
  rows9[1].dispatchEvent(new DomEvent('mouseenter', { bubbles: false }));
  rows9[1].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 40, clientY: 40 }));
  const sub9 = h.document.querySelector('#ctx-sub');
  const subHost9 = sub9.querySelector('.menu-items-host');
  const subRows9 = [...subHost9.querySelectorAll('.ctx-item')];
  subHost9.rect = { left: 200, top: 0, right: 400, bottom: 200, width: 200, height: 200 };
  subRows9.forEach((r, idx) => {
    r.offsetParent = subHost9;
    r.offsetTop = idx * 30;
    r.rect = { left: 200, top: idx * 30, right: 400, bottom: idx * 30 + 28, width: 200, height: 28 };
  });
  assert.equal(sub9.classList.contains('hidden'), false);
  assert.equal(h.document.activeElement, h.document.body);

  // 悬停父项按 Enter -> 焦点送入子菜单首个可用项「横向分屏」
  h.document.dispatchEvent(new DomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.equal(h.document.activeElement, subRows9[1], '悬停父项且焦点在 body 时按 Enter 应进入子菜单首个可用项');

  // 焦点再回 body，指针离开一级菜单移入子菜单悬停「纵向分屏」后按 Enter -> 交子菜单执行「纵向分屏」
  h.document.activeElement.blur();
  host9.dispatchEvent(new DomEvent('pointerleave', { bubbles: false }));
  subRows9[2].dispatchEvent(new DomEvent('pointerover', { bubbles: true, clientX: 240, clientY: 70 }));
  h.document.dispatchEvent(new DomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await new Promise((r) => setImmediate(r));
  assert.equal(subRan, 'split-v', '指针悬停在子菜单项上按 Enter 应执行该子菜单项');
});

test('F-005 Sol Major: 真实 ctx-menu 点击菜单项传 onClose({selected:true}) 并运行 run，按 Escape 传 onClose({selected:false})', async () => {
  const h = await setup();
  const events = [];
  h.core.showCtxMenu(10, 10, [
    { label: '目标主机 A', run() { events.push('run:A'); } },
    { label: '目标主机 B', run() { events.push('run:B'); } },
  ], {
    onClose: (info) => { events.push(`close:${Boolean(info?.selected)}`); },
  });
  const rows = [...h.ctx.querySelectorAll('.menu-items-host .ctx-item')];
  assert.equal(rows.length, 2);
  rows[0].dispatchEvent(new DomEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ['close:true', 'run:A'], '真实点击菜单项应先以 selected:true 触发 onClose，再执行微任务 run');

  events.length = 0;
  h.core.showCtxMenu(10, 10, [
    { label: '目标主机 A', run() { events.push('run:A'); } },
  ], {
    onClose: (info) => { events.push(`close:${Boolean(info?.selected)}`); },
  });
  h.document.dispatchEvent(new DomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ['close:false'], '按 Escape 关闭菜单应以 selected:false 触发 onClose 且不执行项动作');
});

test('Carbon Major #2: askConfirm 支持 AbortSignal（打开中即时关闭，排队中取消则出队时不弹窗）', async () => {
  const { core, confirm, cancelConfirm, app } = await setup();

  // 1) 弹窗已打开时触发 abort -> 立即关闭 #modal-confirm 并以 false 结算，释放 #app.inert
  const ac1 = new AbortController();
  const p1 = core.askConfirm('继续执行？', { danger: false, signal: ac1.signal });
  await flush();
  assert.equal(confirm.classList.contains('hidden'), false);
  ac1.abort();
  assert.equal(await p1, false, 'abort 必须立即以 false 结算 askConfirm');
  assert.equal(confirm.classList.contains('hidden'), true, 'abort 必须立即关闭 #modal-confirm');
  assert.equal(app.inert, false, 'abort 关闭弹窗后 #app 不得残留 inert');

  // 2) 排队中的第二个 askConfirm 在等待期间已 abort -> 前一个关闭后绝不弹出孤儿弹窗
  const first = core.askConfirm('First');
  const ac2 = new AbortController();
  const second = core.askConfirm('Second (aborted in queue)', { danger: false, signal: ac2.signal });
  await flush();
  ac2.abort();
  cancelConfirm.click();
  assert.equal(await first, false);
  assert.equal(await second, false, '排队期间已中止的确认框必须直接返回 false');
  await flush();
  assert.equal(confirm.classList.contains('hidden'), true, '已中止的排队确认框绝不可在清空后弹出');
});
