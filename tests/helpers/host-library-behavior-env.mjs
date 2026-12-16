import assert from 'node:assert/strict';
import { createFakeDom, loadModule } from './vm-module-loader.mjs';

const CORE = 'src/modules/core.js';
const TRANSFER = 'src/modules/transfer.js';
const ICONS = 'src/shared/icons.js';
const HOSTS = 'src/modules/hosts.js';
const DRAG = 'src/shared/drag.js';
const TERMINAL = 'src/modules/terminal.js';

const STAR = '⭐ 常用';
const DEFAULT_GROUP = '我的主机';

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function appendEl(parent, tag, opts = {}) {
  const doc = parent.ownerDocument || parent;
  const el = doc.createElement(tag);
  if (opts.id) el.id = opts.id;
  if (opts.cls) el.className = opts.cls;
  if (opts.type) el.setAttribute('type', opts.type);
  for (const [k, v] of Object.entries(opts.dataset || {})) el.dataset[k] = v;
  if (opts.text !== undefined) el.textContent = opts.text;
  parent.appendChild(el);
  return el;
}

function buildDom(document) {
  const modal = appendEl(document.body, 'section', { id: 'modal-host-library', cls: 'modal hidden' });
  const card = appendEl(modal, 'div', { cls: 'hl-card' });
  appendEl(card, 'input', { id: 'hl-search', type: 'text' });
  appendEl(card, 'button', { id: 'hl-search-clear', type: 'button' });
  appendEl(card, 'span', { id: 'hl-count' });
  appendEl(card, 'span', { id: 'hl-summary' });
  appendEl(card, 'button', { id: 'hl-close', type: 'button' });
  appendEl(card, 'div', { id: 'hl-groups' });
  const wrap = appendEl(card, 'div', { id: 'hl-table-wrap' });
  const table = appendEl(wrap, 'table');
  appendEl(table, 'tbody', { id: 'hl-tbody' });
  const empty = appendEl(card, 'div', { id: 'hl-empty', cls: 'hidden' });
  appendEl(empty, 'div', { id: 'hl-empty-title' });
  appendEl(empty, 'div', { id: 'hl-empty-hint', cls: 'hidden' });
  appendEl(empty, 'button', { id: 'hl-empty-action', cls: 'hidden', type: 'button' });
  appendEl(empty, 'button', { id: 'hl-empty-import', cls: 'hidden', type: 'button' });
  appendEl(card, 'span', { id: 'hl-check-all', attrs: { role: 'checkbox' } });
  appendEl(card, 'button', { id: 'hl-cancel-sel', type: 'button' });
  appendEl(card, 'div', { id: 'hl-batch-empty' });
  const active = appendEl(card, 'div', { id: 'hl-batch-active', cls: 'hidden' });
  appendEl(active, 'span', { id: 'hl-sel-count' });
  appendEl(active, 'button', { id: 'hl-bulk-move', type: 'button' });
  appendEl(active, 'button', { id: 'hl-bulk-connect', type: 'button' });
  appendEl(active, 'button', { id: 'hl-bulk-tag', type: 'button' });
  appendEl(active, 'button', { id: 'hl-bulk-del', type: 'button' });
  appendEl(card, 'button', { id: 'hl-import', type: 'button' });
  appendEl(card, 'button', { id: 'hl-export', type: 'button' });
  appendEl(card, 'button', { id: 'hl-new-host', type: 'button' });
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
    for (let round = 0; round < 30; round += 1) {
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

function buildHosts(n = 120) {
  const out = [];
  for (let i = 1; i <= n; i += 1) {
    const id = 'h' + String(i).padStart(3, '0');
    const group = i % 3 === 1 ? '生产' : i % 3 === 2 ? '测试' : '';
    const isCloud = !group && i % 2 === 0;
    out.push({
      id,
      name: i % 10 === 0 ? `db-${id}` : `web-${id}`,
      host: `10.0.${Math.floor(i / 250)}.${i % 250}`,
      port: 22,
      username: i === 13 ? '' : i % 7 === 0 ? 'deploy' : 'root',
      group,
      tags: i % 5 === 0 ? ['db', 'core'] : ['web'],
      hasPassword: i % 2 === 0,
      hasKey: i === 1 ? false : i % 2 === 1,
      protocol: i % 11 === 0 ? 'rdp' : i % 13 === 0 ? 'vnc' : undefined,
      cloud: isCloud ? { provider: 'aliyun' } : undefined,
    });
  }
  return out;
}

function groupOf(h) {
  return h.group || (h.cloud ? ({ aliyun: '阿里云', tencent: '腾讯云' }[h.cloud.provider] || h.cloud.provider) : '') || DEFAULT_GROUP;
}

async function makeEnv({ hosts = buildHosts(), prefs = null, handlers = {} } = {}) {
  const dom = createFakeDom();
  const { document, window } = dom;
  buildDom(document);
  const timers = fakeTimers();
  const globals = { ...dom.globals, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout };
  const calls = {
    api: [],
    toast: [],
    confirm: [],
    prompt: [],
    refreshHosts: 0,
    renderHosts: 0,
    openHostModal: [],
    openExportDialog: [],
    openImportDialog: 0,
    connectHost: [],
    saveUiPrefs: [],
    modalOpens: [],
    modalCloses: [],
    ctxMenus: [],
    drags: [],
    closeModal: 0,
  };
  const state = {
    hosts: [...hosts],
    settings: {
      ui: {
        favoriteHostIds: ['h001', 'h002', 'h010'],
        customGroups: ['生产', '测试', '空组'],
        groupOrder: [],
        ...(prefs || {}),
      },
    },
  };
  const control = { confirmResult: true, promptResult: null };
  const menuButtons = new Map();
  const escapeHandlers = new Map();

  const uiPrefs = () => state.settings?.ui || { favoriteHostIds: [], customGroups: [], groupOrder: [] };
  const saveUiPrefs = (patch) => {
    calls.saveUiPrefs.push({ ...patch });
    state.settings.ui = { ...uiPrefs(), ...patch };
  };
  const sortGroupsByPref = (names, order = uiPrefs().groupOrder || []) => {
    const rank = new Map(order.map((g, i) => [g, i]));
    return [...names].sort((a, b) => {
      const ra = rank.has(a) ? rank.get(a) : order.length + names.indexOf(a);
      const rb = rank.has(b) ? rank.get(b) : order.length + names.indexOf(b);
      return ra - rb;
    });
  };
  const isCloudGroup = (name, hostsArr, custom) => {
    if ((custom || []).includes(name)) return false;
    const members = hostsArr.filter((h) => groupOf(h) === name);
    return members.length > 0 && members.every((h) => !h.group && h.cloud);
  };

  const handlerMap = {
    'hosts:bulkUpdate': async (p) => {
      for (const id of p.ids) {
        const h = state.hosts.find((x) => x.id === id);
        if (h) Object.assign(h, p.patch);
      }
      return { updated: p.ids.length };
    },
    'hosts:bulkDelete': async (p) => {
      state.hosts = state.hosts.filter((h) => !p.ids.includes(h.id));
      return { deleted: p.ids.length };
    },
    'hosts:delete': async (p) => {
      state.hosts = state.hosts.filter((h) => h.id !== p.id);
      return { deleted: 1 };
    },
    'hosts:clone': async (p) => {
      const src = state.hosts.find((h) => h.id === p.id);
      if (src) state.hosts.push({ ...src, id: `${src.id}-copy`, name: `${src.name}-copy` });
      return { id: `${src?.id}-copy` };
    },
    'hosts:reorder': async () => undefined,
    ...handlers,
  };

  const api = async (channel, payload) => {
    const snapshot = payload === undefined ? undefined : JSON.parse(JSON.stringify(payload));
    calls.api.push({ channel, payload: snapshot });
    const h = handlerMap[channel];
    if (!h) return undefined;
    return h(snapshot);
  };

  const coreStub = {
    $: (sel) => document.querySelector(sel),
    PROVIDER_LABEL: { aliyun: '阿里云', tencent: '腾讯云' },
    api,
    askConfirm: async (msg, opts) => {
      calls.confirm.push({ msg, opts });
      return control.confirmResult;
    },
    askPrompt: async (msg, opts) => {
      calls.prompt.push({ msg, opts });
      return control.promptResult;
    },
    bindMenuButton: (el, provider, opts) => {
      menuButtons.set(el?.id || '', { el, provider, opts });
      return () => {};
    },
    closeModal: (sel) => {
      calls.closeModal += 1;
      calls.modalCloses.push(sel);
      document.querySelector(sel)?.classList.add('hidden');
    },
    copyText: async () => true,
    hasOpenModal: () => true,
    openModal: (sel) => {
      calls.modalOpens.push(sel);
      document.querySelector(sel)?.classList.remove('hidden');
    },
    setModalEscapeHandler: (card, fn) => escapeHandlers.set(card?.id || '#modal-host-library', fn),
    showCtxMenu: (x, y, sections, opts) => calls.ctxMenus.push({ x, y, sections, opts }),
    state,
    toast: (msg, type) => calls.toast.push({ msg, type }),
    __fallback: () => () => {},
  };
  const hostsStub = {
    DEFAULT_GROUP,
    STAR_NOTE: STAR,
    escapeHtml: esc,
    groupOf,
    isCloudGroup,
    openHostModal: (h) => calls.openHostModal.push(h),
    refreshHosts: async () => {
      calls.refreshHosts += 1;
      if (handlerMap.refreshHosts) await handlerMap.refreshHosts();
    },
    renderHosts: () => { calls.renderHosts += 1; },
    saveUiPrefs,
    sortGroupsByPref,
    uiPrefs,
  };
  const transferStub = {
    openExportDialog: (opts) => calls.openExportDialog.push(opts),
    openImportDialog: () => { calls.openImportDialog += 1; },
  };
  const dragStub = {
    startMouseDrag: (ev, el, handlers) => calls.drags.push({ ev, el, handlers }),
  };
  const termStub = {
    connectHost: (id, opts1, opts2) => calls.connectHost.push({ id, opts1, opts2 }),
  };

  const mod = await loadModule('src/modules/host-library.js', {
    stubs: {
      [CORE]: coreStub,
      [TRANSFER]: transferStub,
      [ICONS]: { icon: (name, opts) => `<svg data-icon="${name}"${opts?.size ? ` data-size="${opts.size}"` : ''}></svg>` },
      [HOSTS]: hostsStub,
      [DRAG]: dragStub,
      [TERMINAL]: termStub,
    },
    globals,
  });
  const byId = (id) => document.querySelector('#' + id);
  return {
    dom,
    document,
    window,
    globals,
    byId,
    state,
    calls,
    mod,
    timers,
    control,
    handlerMap,
    escapeHandlers,
    menuButtons,
  };
}

function enhance(env) {
  const { byId, document } = env;
  return {
    ...env,
    groupEl(name) {
      return [...byId('hl-groups').children].find((el) => el.dataset?.group === name) || null;
    },
    rows() {
      return [...byId('hl-tbody').children];
    },
    row(id) {
      return byId('hl-tbody').querySelector(`tr[data-id="${id}"]`);
    },
    click(el) {
      assert.ok(el, 'click target missing');
      el.click();
    },
    async open() {
      env.mod.bindHostLibrary();
      env.mod.openHostLibrary();
      env.timers.run();
    },
  };
}

async function setup(opts = {}) {
  return enhance(await makeEnv(opts));
}

function groupsHtml(env) {
  return [...env.byId('hl-groups').children].map((el) => el.dataset?.group ?? el.textContent).join('|');
}


export { CORE, TRANSFER, ICONS, HOSTS, DRAG, TERMINAL, STAR, DEFAULT_GROUP, esc, appendEl, buildDom, fakeTimers, buildHosts, groupOf, makeEnv, enhance, setup, groupsHtml };
