import { createFakeDom, loadModule } from './vm-module-loader.mjs';

const CORE = 'src/modules/core.js';
const HOSTS = 'src/modules/hosts.js';
const ICONS = 'src/shared/icons.js';
const SCROLL_FADE = 'src/shared/scroll-fade.js';

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function appendEl(parent, tag, opts = {}) {
  const doc = parent.ownerDocument || parent;
  const el = doc.createElement(tag);
  if (opts.id) el.id = opts.id;
  if (opts.cls) el.className = opts.cls;
  if (opts.type) el.setAttribute('type', opts.type);
  for (const [k, v] of Object.entries(opts.attrs || {})) el.setAttribute(k, v);
  for (const [k, v] of Object.entries(opts.dataset || {})) el.dataset[k] = v;
  if (opts.value !== undefined) el.value = opts.value;
  if (opts.checked !== undefined) el.checked = opts.checked;
  if (opts.text !== undefined) el.textContent = opts.text;
  parent.appendChild(el);
  return el;
}

function buildDom(document) {
  // 导出卡
  const exportModal = appendEl(document.body, 'section', { id: 'modal-export', cls: 'modal hidden' });
  const config = appendEl(exportModal, 'div', { id: 'io-export-config' });
  appendEl(config, 'span', { id: 'io-export-count', text: '0 台' });
  appendEl(config, 'select', { id: 'io-export-scope' });
  appendEl(config, 'span', { id: 'io-export-extra' });
  appendEl(config, 'span', { id: 'io-export-dir' });
  appendEl(config, 'input', { id: 'io-export-name', type: 'text' });
  appendEl(config, 'button', { id: 'io-export-pick', text: '更改…' });
  appendEl(config, 'input', { id: 'io-export-with-pass', type: 'checkbox' });
  appendEl(config, 'input', { id: 'io-export-with-keypaths', type: 'checkbox' });
  appendEl(config, 'input', { id: 'io-export-use-pass', type: 'checkbox' });
  const passRow = appendEl(config, 'div', { id: 'io-export-pass-row', cls: 'hidden' });
  appendEl(passRow, 'input', { id: 'io-export-pass-input', type: 'password' });
  appendEl(passRow, 'button', { id: 'btn-reveal-export-pass', cls: 'hidden', type: 'button' });
  const pass2Row = appendEl(config, 'div', { id: 'io-export-pass2-row', cls: 'hidden' });
  appendEl(pass2Row, 'input', { id: 'io-export-pass2', type: 'password' });
  appendEl(config, 'div', { id: 'io-export-pass-note' });
  const done = appendEl(exportModal, 'div', { id: 'io-export-done', cls: 'hidden' });
  appendEl(done, 'span', { id: 'io-export-done-ico' });
  appendEl(done, 'span', { id: 'io-export-done-title' });
  appendEl(done, 'span', { id: 'io-export-done-sub' });
  appendEl(done, 'div', { id: 'io-export-done-path' });
  appendEl(exportModal, 'div', { id: 'io-export-hint' });
  appendEl(exportModal, 'button', { id: 'io-export-ok', text: '导出' });
  appendEl(exportModal, 'button', { id: 'io-export-cancel', text: '取消' });
  appendEl(exportModal, 'button', { id: 'io-export-close', text: '关闭' });
  appendEl(exportModal, 'button', { id: 'io-export-reveal', cls: 'hidden', text: '在文件夹中显示' });
  appendEl(exportModal, 'button', { id: 'io-export-copy', cls: 'hidden', text: '复制路径' });
  appendEl(exportModal, 'button', { id: 'io-export-again', cls: 'hidden', text: '再导一份' });

  // 导入卡
  const importModal = appendEl(document.body, 'section', { id: 'modal-import', cls: 'modal hidden' });
  const steps = appendEl(importModal, 'ol', { id: 'io-steps' });
  for (const step of [1, 2, 3]) appendEl(steps, 'li', { dataset: { step: String(step) }, text: `步骤${step}` });
  const source = appendEl(importModal, 'div', { id: 'io-import-source' });
  for (const src of ['json', 'ssh_config', 'file']) {
    appendEl(source, 'button', {
      cls: 'io-source-opt',
      type: 'button',
      dataset: { source: src },
      text: src,
    });
  }
  appendEl(importModal, 'div', { id: 'io-import-formats' });
  const warnbox = appendEl(importModal, 'div', { id: 'io-import-warnings', cls: 'hidden' });
  appendEl(warnbox, 'span', { id: 'io-warnbox-title' });
  appendEl(warnbox, 'ul', { id: 'io-warnbox-list' });
  appendEl(warnbox, 'button', { id: 'io-warnbox-more', type: 'button' });
  appendEl(importModal, 'input', { id: 'io-import-path-input', type: 'text', attrs: { readonly: '' } });
  const drop = appendEl(importModal, 'div', { id: 'io-import-drop' });
  appendEl(drop, 'span', { cls: 'io-drop-t' });
  const passRowI = appendEl(importModal, 'div', { id: 'io-import-pass-row', cls: 'hidden' });
  appendEl(passRowI, 'input', { id: 'io-import-pass-input', type: 'password' });
  appendEl(passRowI, 'button', { id: 'btn-reveal-import-pass', cls: 'hidden', type: 'button' });
  const errBox = appendEl(importModal, 'div', { id: 'io-import-error', cls: 'hidden' });
  appendEl(errBox, 'span', { id: 'io-import-error-t' });
  appendEl(importModal, 'button', { id: 'io-import-recheck', cls: 'hidden', type: 'button' });
  appendEl(importModal, 'button', { id: 'io-import-pick', type: 'button', text: '选择文件' });
  appendEl(importModal, 'button', { id: 'io-import-reselect', cls: 'hidden', type: 'button', text: '重新选择' });
  const preview = appendEl(importModal, 'div', { id: 'io-import-preview', cls: 'hidden' });
  appendEl(preview, 'h3', { id: 'io-import-title', attrs: { tabindex: '-1' } });
  appendEl(preview, 'div', { id: 'io-import-summary' });
  const issuebox = appendEl(preview, 'div', { id: 'io-import-errorbox', cls: 'hidden' });
  appendEl(issuebox, 'span', { id: 'io-issuebox-title' });
  appendEl(issuebox, 'ul', { id: 'io-issuebox-list' });
  appendEl(issuebox, 'button', { id: 'io-issuebox-more', cls: 'hidden', type: 'button' });
  const partialRow = appendEl(issuebox, 'div', { id: 'io-issuebox-partial-row' });
  appendEl(partialRow, 'span', { id: 'io-issuebox-partial', attrs: { role: 'checkbox', tabindex: '0' } });
  appendEl(issuebox, 'span', { id: 'io-issuebox-partial-note' });
  const conflicts = appendEl(preview, 'div', { id: 'io-import-conflicts', cls: 'hidden' });
  appendEl(conflicts, 'span', { id: 'io-conflict-count' });
  const decisions = appendEl(conflicts, 'div', { id: 'io-import-decisions' });
  for (const decision of ['skip', 'overwrite']) {
    appendEl(decisions, 'button', {
      cls: 'io-seg',
      type: 'button',
      dataset: { decision },
      text: decision,
    });
  }
  appendEl(conflicts, 'div', { id: 'io-import-overwrite-scope', cls: 'hidden' });
  appendEl(preview, 'span', { id: 'io-import-selectall', attrs: { role: 'checkbox', tabindex: '0' } });
  appendEl(preview, 'div', { id: 'io-import-rows' });
  appendEl(preview, 'button', { id: 'io-import-more', cls: 'hidden', type: 'button' });
  appendEl(importModal, 'div', { id: 'io-import-progress', cls: 'hidden' });
  const doneI = appendEl(importModal, 'div', { id: 'io-import-done', cls: 'hidden' });
  const banner = appendEl(doneI, 'div', { id: 'io-done-banner' });
  appendEl(banner, 'span', { id: 'io-done-ico' });
  appendEl(banner, 'span', { id: 'io-done-title' });
  appendEl(banner, 'span', { id: 'io-done-sub' });
  appendEl(doneI, 'div', { id: 'io-done-stats' });
  appendEl(doneI, 'div', { id: 'io-done-rows' });
  const backupRow = appendEl(doneI, 'div', { id: 'io-done-backup', cls: 'hidden' });
  appendEl(backupRow, 'div', { id: 'io-done-backup-path' });
  appendEl(importModal, 'div', { id: 'io-import-hint' });
  appendEl(importModal, 'button', { id: 'io-import-ok', text: '导入' });
  appendEl(importModal, 'button', { id: 'io-import-cancel', text: '取消' });
  appendEl(importModal, 'button', { id: 'io-import-back', cls: 'hidden', text: '返回' });
  appendEl(importModal, 'button', { id: 'io-import-copy', cls: 'hidden', text: '复制报告' });
  appendEl(importModal, 'button', { id: 'io-import-reveal', cls: 'hidden', text: '在文件夹中显示' });
  appendEl(importModal, 'button', { id: 'io-import-close', text: '关闭' });
  appendEl(document.body, 'section', { id: 'modal-host-library', cls: 'modal hidden' });
}

function fakeTimers() {
  let seq = 0;
  const queue = new Map();
  const setTimeout = (fn, ms = 0, ...args) => {
    const id = ++seq;
    queue.set(id, { fn, ms, args });
    return id;
  };
  const clearTimeout = (id) => queue.delete(id);
  const run = (limitMs = Infinity) => {
    for (let round = 0; round < 20; round += 1) {
      let ran = false;
      const entries = [...queue.entries()].sort((a, b) => a[1].ms - b[1].ms || a[0] - b[0]);
      for (const [id, t] of entries) {
        if (t.ms > limitMs) continue;
        queue.delete(id);
        t.fn(...t.args);
        ran = true;
        break;
      }
      if (!ran) break;
    }
    return queue.size;
  };
  return { setTimeout, clearTimeout, run, queue };
}

const makeRow = (over = {}) => ({
  key: over.key || 'row',
  name: over.name || 'host',
  host: over.host || '10.0.0.1',
  port: over.port || 22,
  username: over.username || 'root',
  group: over.group || '生产',
  kind: over.kind || 'add',
  hasCredentials: over.hasCredentials ?? true,
  ...over,
});

function sampleInspect(over = {}) {
  const rows = over.rows || [
    makeRow({ key: 'a1', name: 'web-01', host: '10.0.0.1', kind: 'add' }),
    makeRow({ key: 'c1', name: 'db-01', host: '10.0.0.2', kind: 'conflict', diff: ['密码不同', '端口 22→2222', '备注不同'] }),
    makeRow({ key: 'c2', name: 'app-02', host: '10.0.0.3', group: '测试', kind: 'conflict', diff: ['备注不同'] }),
    makeRow({ key: 'k1', name: 'cache-01', host: '10.0.0.4', group: '', kind: 'credOnly' }),
    makeRow({ key: 'i1', name: 'same-01', host: '10.0.0.5', kind: 'identical' }),
    makeRow({ key: 'b1', name: 'bad-host', host: '', kind: 'invalid', errors: [{ field: 'host', reason: '主机名为空' }, { field: 'port', reason: '端口超出范围' }] }),
  ];
  const invalidRows = over.invalidRows || [
    { index: 5, line: 42, name: 'bad-host', field: 'host', reason: '主机名为空' },
    { index: 6, line: 43, name: 'bad-2', field: 'port', reason: '端口超出范围' },
  ];
  return {
    path: over.path !== undefined ? over.path : '/tmp/backup.json',
    digest: over.digest || 'sha256:abc',
    file: over.file || { name: 'backup.json', encryption: 'builtin' },
    paths: over.paths || [],
    warnings: over.warnings || [],
    inspect: {
      rows,
      counts: over.counts || { add: 1, credOnly: 1, conflict: 2, identical: 1, invalid: 1 },
      invalidRows,
      legacyPlaintext: over.legacyPlaintext || false,
    },
  };
}

async function makeEnv({ hosts = null, handlers = {} } = {}) {
  const dom = createFakeDom();
  const { document, window } = dom;
  buildDom(document);
  const timers = fakeTimers();
  const globals = {
    ...dom.globals,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  };
  const calls = {
    api: [],
    toast: [],
    modalOpens: [],
    modalCloses: [],
    dismissHandlers: new Map(),
    refreshHosts: 0,
    observeScrollFade: [],
    copyText: [],
    copyResult: true,
  };
  const state = {
    hosts: hosts || [
      { id: 'h1', name: 'web', addr: '10.0.0.1', jumpIds: ['h2'] },
      { id: 'h2', name: 'jump', addr: '10.0.0.9' },
      { id: 'h3', name: 'db', addr: '10.0.0.2' },
      { id: 'h4', name: 'cache', addr: '10.0.0.3' },
    ],
  };
  const handlerMap = {
    'app:paths': async () => ({ downloads: '/home/joker/Downloads', home: '/home/joker' }),
    'dialog:pickDirectory': async () => '/picked/dir',
    'hosts:exportFile': async () => ({
      count: 2,
      path: '/home/joker/Downloads/out.json',
      includedJumps: 1,
      passwordsIncluded: true,
      keyPathsIncluded: false,
    }),
    'local:reveal': async () => undefined,
    ...handlers,
  };
  const api = async (channel, payload) => {
    const snapshot = clone(payload);
    calls.api.push({ channel, payload: snapshot });
    const h = handlerMap[channel];
    if (!h) return undefined;
    return h(snapshot);
  };
  const coreStub = {
    $: (sel) => document.querySelector(sel),
    api,
    closeModal: (sel) => {
      calls.modalCloses.push(sel);
      document.querySelector(sel)?.classList.add('hidden');
    },
    copyText: async (text) => {
      calls.copyText.push(text);
      return calls.copyResult;
    },
    openModal: (sel) => {
      calls.modalOpens.push(sel);
      document.querySelector(sel)?.classList.remove('hidden');
    },
    setModalDismissHandler: (sel, fn) => calls.dismissHandlers.set(sel, fn),
    state,
    toast: (msg, type, opts) => calls.toast.push({ msg, type, opts }),
    __fallback: () => () => {},
  };
  const hostsStub = {
    refreshHosts: () => { calls.refreshHosts += 1; },
    groupOf: (h) => h.group || '未分组',
    escapeHtml: esc,
  };
  const iconsStub = { icon: (name, opts) => `<svg data-icon="${name}"${opts?.size ? ` data-size="${opts.size}"` : ''}></svg>` };
  const scrollStub = { observeScrollFade: (el) => calls.observeScrollFade.push(el) };

  const mod = await loadModule('src/modules/transfer.js', {
    stubs: {
      [CORE]: coreStub,
      [HOSTS]: hostsStub,
      [ICONS]: iconsStub,
      [SCROLL_FADE]: scrollStub,
    },
    globals,
  });
  const byId = (id) => document.querySelector('#' + id);
  return { dom, document, window, globals, byId, state, calls, mod, timers, handlerMap };
}

async function flush() {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

function click(window, el) {
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}

function change(window, el, value, checked) {
  if (checked !== undefined) el.checked = checked;
  if (value !== undefined) el.value = value;
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function input(window, el, value) {
  el.value = value;
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}


export { CORE, HOSTS, ICONS, SCROLL_FADE, clone, esc, appendEl, buildDom, fakeTimers, makeRow, sampleInspect, makeEnv, flush, click, change, input };
