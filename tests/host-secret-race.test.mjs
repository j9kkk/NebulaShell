// 主机编辑弹窗密码与私钥口令异步揭示竞态回归测试：
// 覆盖延迟 hosts:revealSecret 跨主机串号、关窗/重开同主机、变更输入、旧回包/旧报错不误启按钮，
// 以及经真实 saveHostModal() 落盘路径验证 hosts:save 载荷绝不混入旧主机凭据。
// Run: node --experimental-vm-modules --test tests/host-secret-race.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createFakeDom, FakeEvent, loadModule, REPO_ROOT } from './helpers/vm-module-loader.mjs';

function mkEl(doc, tag, { id, cls, value, type, checked, hidden, dataset } = {}) {
  const el = doc.createElement(tag);
  if (id) el.id = id;
  if (cls) el.className = cls;
  if (value !== undefined) el.value = value;
  if (type !== undefined) el.type = type;
  if (checked !== undefined) el.checked = checked;
  if (hidden !== undefined) el.hidden = hidden;
  if (dataset) Object.assign(el.dataset, dataset);
  return el;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function buildHostModalEnv({ apiHandler } = {}) {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const modal = mkEl(document, 'div', { id: 'modal-host', cls: 'modal hidden' });
  const ids = [
    ['h3', { id: 'host-modal-title' }],
    ['span', { id: 'host-modal-mode-chip', cls: 'hidden' }],
    ['input', { id: 'host-id', type: 'hidden', value: '' }],
    ['select', { id: 'host-protocol', value: 'ssh' }],
    ['div', { id: 'host-protocol-cards' }],
    ['div', { id: 'row-vnc-notice', cls: 'hidden' }],
    ['div', { id: 'row-vnc-auth', cls: 'hidden' }],
    ['div', { id: 'vnc-auth-slider', dataset: { value: 'ard' } }],
    ['select', { id: 'vnc-auth', value: 'ard' }],
    ['input', { id: 'vnc-ssh-tunnel', type: 'checkbox', checked: false }],
    ['select', { id: 'vnc-quality', value: 'auto' }],
    ['select', { id: 'vnc-color-depth', value: '24' }],
    ['input', { id: 'vnc-clipboard', type: 'checkbox', checked: true }],
    ['input', { id: 'vnc-view-only', type: 'checkbox', checked: false }],
    ['input', { id: 'vnc-scale-fit', type: 'checkbox', checked: true }],
    ['input', { id: 'vnc-retina', type: 'checkbox', checked: true }],
    ['div', { id: 'vnc-advanced', cls: 'hidden' }],
    ['div', { id: 'row-username' }],
    ['div', { id: 'field-username', cls: 'field-stack' }],
    ['input', { id: 'host-username', value: 'root' }],
    ['div', { id: 'row-domain', cls: 'hidden' }],
    ['input', { id: 'host-domain', value: '' }],
    ['div', { id: 'row-auth' }],
    ['div', { id: 'host-auth-slider', dataset: { value: 'password' } }],
    ['select', { id: 'host-auth', value: 'password' }],
    ['div', { id: 'row-password' }],
    ['label', { id: 'lbl-password' }],
    ['div', { id: 'field-password', cls: 'field-stack' }],
    ['input', { id: 'host-password', type: 'password', value: '' }],
    ['button', { id: 'btn-reveal-host-password', cls: 'btn icon btn-reveal-secret hidden' }],
    ['div', { id: 'row-key', cls: 'hidden' }],
    ['div', { id: 'field-key', cls: 'field-stack' }],
    ['div', { id: 'key-row-box', cls: 'key-row' }],
    ['span', { id: 'key-path' }],
    ['button', { id: 'btn-clear-key', cls: 'hidden' }],
    ['input', { id: 'host-passphrase', type: 'password', value: '' }],
    ['button', { id: 'btn-reveal-host-passphrase', cls: 'btn icon btn-reveal-secret hidden' }],
    ['div', { id: 'field-host', cls: 'field-stack' }],
    ['input', { id: 'host-host', value: '' }],
    ['div', { id: 'field-port', cls: 'field-stack' }],
    ['input', { id: 'host-port', value: '22' }],
    ['input', { id: 'host-name', value: '' }],
    ['details', { id: 'acc-meta' }],
    ['span', { id: 'acc-meta-summary' }],
    ['span', { id: 'acc-meta-badge', hidden: true }],
    ['input', { id: 'host-group', value: '' }],
    ['div', { id: 'host-tags-box' }],
    ['div', { id: 'host-tags-list' }],
    ['input', { id: 'host-tag-input', value: '' }],
    ['input', { id: 'host-tags', type: 'hidden', value: '' }],
    ['div', { id: 'host-tags-menu', cls: 'hidden' }],
    ['textarea', { id: 'host-ops-note', value: '' }],
    ['details', { id: 'acc-advanced' }],
    ['span', { id: 'acc-adv-summary' }],
    ['span', { id: 'acc-adv-badge', hidden: true }],
    ['div', { id: 'row-initcmd' }],
    ['input', { id: 'host-initcmd', value: '' }],
    ['div', { id: 'row-sessionlog' }],
    ['select', { id: 'host-sessionlog', value: 'default' }],
    ['span', { id: 'host-sessionlog-hint' }],
    ['div', { id: 'row-aiaccess' }],
    ['select', { id: 'host-aiaccess', value: 'default' }],
    ['div', { id: 'row-frame-rate', cls: 'hidden' }],
    ['select', { id: 'host-frame-rate', value: '30' }],
    ['div', { id: 'rdp-advanced', cls: 'hidden' }],
    ['div', { id: 'host-jump-list' }],
    ['span', { id: 'host-jump-placeholder' }],
    ['select', { id: 'host-jump' }],
    ['div', { id: 'host-jump-menu', cls: 'hidden' }],
    ['div', { id: 'host-form-error-banner', cls: 'hidden' }],
    ['span', { id: 'host-form-error-text' }],
  ];
  for (const [tag, opts] of ids) {
    modal.appendChild(mkEl(document, tag, opts));
  }
  document.body.appendChild(modal);

  const $ = (sel) => document.querySelector(sel);
  const state = { hosts: [], settings: {}, pickedKey: null };
  const calls = [];
  const toasts = [];
  const dismissHandlers = new Map();
  let closeCalls = 0;

  const core = {
    $,
    state,
    PROVIDER_LABEL: {},
    api: async (channel, payload) => {
      calls.push({ channel, payload: payload ? structuredClone(payload) : payload });
      if (apiHandler) return apiHandler(channel, payload);
      if (channel === 'hosts:list') return { hosts: state.hosts };
      return {};
    },
    askConfirm: async () => true,
    bindMenuButton() {},
    setModalDismissHandler(id, fn) {
      const target = typeof id === 'string' ? $(id) : id;
      if (target) dismissHandlers.set(target, fn);
    },
    openModal(id) {
      const target = typeof id === 'string' ? $(id) : id;
      if (target) {
        target._closing = false;
        target.classList.remove('hidden');
        target.classList.remove('is-closing');
      }
    },
    closeModal(id) {
      closeCalls += 1;
      const target = typeof id === 'string' ? $(id) : id;
      if (!target) return;
      const handler = dismissHandlers.get(target);
      if (handler && handler() === false) return;
      target.classList.add('hidden');
    },
    hasOpenModal: () => !modal.classList.contains('hidden'),
    showCtxMenu() {},
    toast: (msg, type) => toasts.push({ msg, type }),
    copyText: async () => true,
  };

  const hosts = await loadModule('src/modules/hosts.js', {
    stubs: {
      'src/modules/core.js': core,
      'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
      'src/modules/terminal.js': {
        connectHost() {},
        rankPickerHosts: (q, list) => ({ hosts: list || [], filtered: false }),
        refreshPickers() {},
      },
      'src/shared/icons.js': { icon: (name) => `<svg data-icon="${name}"></svg>` },
      'src/shared/host-util.js': {
        PROVIDER_LABEL: {},
        DEFAULT_GROUP: '我的主机',
        escapeHtml: (x) => String(x),
        groupOf: (h) => h.group || '我的主机',
        hostAddressLabel: (h) => (h?.username ? `${h.username}@${h.host}:${h.port}` : `${h.host}:${h.port}`),
      },
    },
    globals,
  });

  // 模拟 dom-bindings.js 真实输入监听接线
  $('#host-password').addEventListener('input', () => hosts.onHostSecretInput('password'));
  $('#host-passphrase').addEventListener('input', () => hosts.onHostSecretInput('passphrase'));
  $('#host-auth').addEventListener('change', () => {
    hosts.syncAuthSliderUI();
    hosts.toggleAuthRows();
  });

  return {
    $,
    dom,
    core,
    hosts,
    state,
    calls,
    toasts,
    modal,
    get closeCalls() { return closeCalls; },
    els: {
      modal,
      id: $('#host-id'),
      pw: $('#host-password'),
      pwBtn: $('#btn-reveal-host-password'),
      pp: $('#host-passphrase'),
      ppBtn: $('#btn-reveal-host-passphrase'),
      auth: $('#host-auth'),
      errBanner: $('#host-form-error-banner'),
      errText: $('#host-form-error-text'),
    },
  };
}

const HOST_A = {
  id: 'host-a',
  name: 'Alpha',
  host: '10.0.0.1',
  port: 22,
  username: 'root',
  protocol: 'ssh',
  authType: 'password',
  hasPassword: true,
  passwordLen: 10,
  hasPassphrase: false,
};

const HOST_B = {
  id: 'host-b',
  name: 'Beta',
  host: '10.0.0.2',
  port: 22,
  username: 'ops',
  protocol: 'ssh',
  authType: 'password',
  hasPassword: true,
  passwordLen: 10,
  hasPassphrase: false,
};

const HOST_C_NO_PW = {
  id: 'host-c',
  name: 'Gamma',
  host: '10.0.0.3',
  port: 22,
  username: 'ops',
  protocol: 'ssh',
  authType: 'password',
  hasPassword: false,
  passwordLen: 0,
  hasPassphrase: false,
};

const KEY_HOST_A = {
  id: 'key-host-a',
  name: 'KeyAlpha',
  host: '10.0.1.1',
  port: 22,
  username: 'deploy',
  protocol: 'ssh',
  authType: 'key',
  keyPath: '/tmp/sim-key-a',
  hasPassword: false,
  hasPassphrase: true,
  passphraseLen: 12,
};

const KEY_HOST_B = {
  id: 'key-host-b',
  name: 'KeyBeta',
  host: '10.0.1.2',
  port: 22,
  username: 'deploy',
  protocol: 'ssh',
  authType: 'key',
  keyPath: '/tmp/sim-key-b',
  hasPassword: false,
  hasPassphrase: true,
  passphraseLen: 12,
};

const KEY_HOST_C_NO_PP = {
  id: 'key-host-c',
  name: 'KeyGamma',
  host: '10.0.1.3',
  port: 22,
  username: 'deploy',
  protocol: 'ssh',
  authType: 'key',
  keyPath: '/tmp/sim-key-c',
  hasPassword: false,
  hasPassphrase: false,
  passphraseLen: 0,
};

test('P1 回归（密码）：延迟 A 的 hosts:revealSecret，关闭并打开 B/C 后放行 A 响应，真实 saveHostModal 绝不混入 A 的密码', async () => {
  const pending = [];
  const env = await buildHostModalEnv({
    apiHandler: (channel) => {
      if (channel === 'hosts:revealSecret') {
        const d = deferred();
        pending.push(d);
        return d.promise;
      }
      if (channel === 'hosts:list') return { hosts: [] };
      return {};
    },
  });

  // 1) A -> 关闭 -> 打开有同长度掩码的 B -> 放行 A -> 真实保存 B
  env.hosts.openHostModal(HOST_A);
  const pRevealA = env.hosts.toggleHostSecret('password');
  assert.equal(env.els.pwBtn.disabled, true);

  env.core.closeModal('#modal-host');
  assert.equal(env.els.pw.value, '', '关窗必须清空密码框');
  assert.equal(env.els.pw.type, 'password');
  assert.equal(env.els.pwBtn.disabled, false);

  env.hosts.openHostModal(HOST_B);
  assert.equal(env.els.id.value, 'host-b');
  assert.equal(env.els.pw.value, '••••••••••');
  assert.equal(env.els.pwBtn.disabled, false);

  pending.shift().resolve({ field: 'password', value: 'sim-secret-A-only' });
  await pRevealA;

  assert.equal(env.els.pw.value, '••••••••••', 'A 的迟到响应不得覆盖 B 的密码框');
  assert.equal(env.els.pw.type, 'password', 'A 的迟到响应不得切开 B 的明文显示');

  await env.hosts.saveHostModal();
  const saveB = env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(saveB.id, 'host-b');
  assert.equal(saveB.password, undefined, '保存 B 时绝不能携带 A 的模拟密码');
  assert.equal(saveB.clearSecrets, undefined);

  // 2) A -> 不经关窗直接切到无密码主机 C -> 放行 A -> 真实保存 C
  env.hosts.openHostModal(HOST_A);
  const pRevealA2 = env.hosts.toggleHostSecret('password');
  env.hosts.openHostModal(HOST_C_NO_PW);
  assert.equal(env.els.pw.value, '');
  assert.equal(env.els.pwBtn.classList.contains('hidden'), true);

  pending.shift().resolve({ field: 'password', value: 'sim-secret-A-second' });
  await pRevealA2;

  assert.equal(env.els.pw.value, '', '无密码主机 C 不得被写入 A 的密码');
  assert.equal(env.els.pw.type, 'password');
  assert.equal(env.els.pwBtn.classList.contains('hidden'), true);

  await env.hosts.saveHostModal();
  const saveC = env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(saveC.id, 'host-c');
  assert.equal(saveC.password, undefined, '保存 C 时绝不能携带 A 的模拟密码');
  assert.equal(saveC.clearSecrets, undefined);
});

test('P1 回归（私钥口令）：延迟 A 的 passphrase revealSecret，关闭并打开 B/C 后放行 A 响应，真实 saveHostModal 绝不混入 A 的口令', async () => {
  const pending = [];
  const env = await buildHostModalEnv({
    apiHandler: (channel) => {
      if (channel === 'hosts:revealSecret') {
        const d = deferred();
        pending.push(d);
        return d.promise;
      }
      if (channel === 'hosts:list') return { hosts: [] };
      return {};
    },
  });

  // 1) KeyHost A -> 关闭 -> 打开 KeyHost B -> 放行 A -> 真实保存 B
  env.hosts.openHostModal(KEY_HOST_A);
  const pRevealA = env.hosts.toggleHostSecret('passphrase');
  assert.equal(env.els.ppBtn.disabled, true);

  env.core.closeModal('#modal-host');
  assert.equal(env.els.pp.value, '', '关窗必须清空口令框');
  assert.equal(env.els.pp.type, 'password');
  assert.equal(env.els.ppBtn.disabled, false);

  env.hosts.openHostModal(KEY_HOST_B);
  assert.equal(env.els.pp.value, '••••••••••••');

  pending.shift().resolve({ field: 'passphrase', value: 'sim-passphrase-A' });
  await pRevealA;

  assert.equal(env.els.pp.value, '••••••••••••', 'A 的迟到口令不得覆盖 B');
  assert.equal(env.els.pp.type, 'password');

  await env.hosts.saveHostModal();
  const saveB = env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(saveB.id, 'key-host-b');
  assert.equal(saveB.passphrase, undefined, '保存 B 时绝不能携带 A 的模拟口令');
  assert.equal(saveB.clearSecrets, undefined);

  // 2) KeyHost A -> 切到无口令 KeyHost C -> 放行 A -> 真实保存 C
  env.hosts.openHostModal(KEY_HOST_A);
  const pRevealA2 = env.hosts.toggleHostSecret('passphrase');
  env.hosts.openHostModal(KEY_HOST_C_NO_PP);

  pending.shift().resolve({ field: 'passphrase', value: 'sim-passphrase-A-2' });
  await pRevealA2;

  assert.equal(env.els.pp.value, '');
  assert.equal(env.els.pp.type, 'password');

  await env.hosts.saveHostModal();
  const saveC = env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(saveC.id, 'key-host-c');
  assert.equal(saveC.passphrase, undefined);
  assert.equal(saveC.clearSecrets, undefined);
});

test('表单关闭、裸 DOM 隐藏与重开同一主机：密码与口令的旧代次回包均被丢弃且明文不滞留', async () => {
  const pending = [];
  const env = await buildHostModalEnv({
    apiHandler: (channel) => {
      if (channel === 'hosts:revealSecret') {
        const d = deferred();
        pending.push(d);
        return d.promise;
      }
      if (channel === 'hosts:list') return { hosts: [] };
      return {};
    },
  });

  // 1) 正常揭示后关窗：明文立刻清空
  env.hosts.openHostModal(HOST_A);
  const pOk = env.hosts.toggleHostSecret('password');
  pending.shift().resolve({ field: 'password', value: 'sim-plain-A' });
  await pOk;
  assert.equal(env.els.pw.value, 'sim-plain-A');
  assert.equal(env.els.pw.type, 'text');
  assert.equal(env.els.pwBtn.disabled, false);

  env.core.closeModal('#modal-host');
  assert.equal(env.els.pw.value, '');
  assert.equal(env.els.pw.type, 'password');
  assert.equal(env.els.pwBtn.classList.contains('hidden'), true);

  // 2) 揭示在途关窗 → 迟到回包不得写回
  env.hosts.openHostModal(HOST_A);
  const pClose = env.hosts.toggleHostSecret('password');
  env.core.closeModal('#modal-host');
  pending.shift().resolve({ field: 'password', value: 'sim-late-after-close' });
  await pClose;
  assert.equal(env.els.pw.value, '');
  assert.equal(env.els.pw.type, 'password');

  // 3) 揭示在途关窗并重开同一主机 A（相同 hostId，不同代次）→ 旧回包被丢弃
  env.hosts.openHostModal(HOST_A);
  const pReopen = env.hosts.toggleHostSecret('password');
  env.core.closeModal('#modal-host');
  env.hosts.openHostModal(HOST_A);
  assert.equal(env.els.pw.value, '••••••••••');
  assert.equal(env.els.pwBtn.disabled, false);

  pending.shift().resolve({ field: 'password', value: 'sim-stale-same-host' });
  await pReopen;
  assert.equal(env.els.pw.value, '••••••••••', '重开同一主机后旧代次回包不得覆盖掩码');
  assert.equal(env.els.pw.type, 'password');
  await env.hosts.saveHostModal();
  assert.equal(env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload.password, undefined);

  // 4) 口令同样覆盖重开同一主机 A
  env.hosts.openHostModal(KEY_HOST_A);
  const pReopenPp = env.hosts.toggleHostSecret('passphrase');
  env.core.closeModal('#modal-host');
  env.hosts.openHostModal(KEY_HOST_A);
  pending.shift().resolve({ field: 'passphrase', value: 'sim-stale-same-key-host' });
  await pReopenPp;
  assert.equal(env.els.pp.value, '••••••••••••');
  assert.equal(env.els.pp.type, 'password');
  await env.hosts.saveHostModal();
  assert.equal(env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload.passphrase, undefined);

  // 5) 绕过 dismiss handler 仅给 #modal-host 加 .hidden 关闭时，迟到回包同样不得写入
  env.hosts.openHostModal(HOST_A);
  const pDomHide = env.hosts.toggleHostSecret('password');
  env.els.modal.classList.add('hidden');
  pending.shift().resolve({ field: 'password', value: 'sim-late-after-dom-hide' });
  await pDomHide;
  assert.equal(env.els.pw.value, '••••••••••');
  assert.equal(env.els.pw.type, 'password');
});

test('变更输入与清空输入：请求在途用户改写密码/口令，按钮立即可用、旧回包不覆盖、真实保存落新值或 clearSecrets', async () => {
  const pending = [];
  const env = await buildHostModalEnv({
    apiHandler: (channel) => {
      if (channel === 'hosts:revealSecret') {
        const d = deferred();
        pending.push(d);
        return d.promise;
      }
      if (channel === 'hosts:list') return { hosts: [] };
      return {};
    },
  });

  // 1) 密码在途时用户改写为新值
  env.hosts.openHostModal(HOST_A);
  const pPw = env.hosts.toggleHostSecret('password');
  assert.equal(env.els.pwBtn.disabled, true);

  env.els.pw.value = 'sim-user-typed-pw';
  env.els.pw.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  assert.equal(env.els.pwBtn.disabled, false, '用户输入新密码后应恢复显隐按钮可用');

  // 此时点眼睛直接显隐本地输入，不再发 revealSecret IPC
  const revealCountBefore = env.calls.filter((c) => c.channel === 'hosts:revealSecret').length;
  await env.hosts.toggleHostSecret('password');
  assert.equal(env.calls.filter((c) => c.channel === 'hosts:revealSecret').length, revealCountBefore);
  assert.equal(env.els.pw.type, 'text');

  // 放行旧回包：不得覆盖用户输入或破坏显隐态
  pending.shift().resolve({ field: 'password', value: 'sim-stale-server-pw' });
  await pPw;
  assert.equal(env.els.pw.value, 'sim-user-typed-pw');
  assert.equal(env.els.pw.type, 'text');

  await env.hosts.saveHostModal();
  const savedEdited = env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(savedEdited.id, 'host-a');
  assert.equal(savedEdited.password, 'sim-user-typed-pw');

  // 2) 密码在途时用户清空输入 → 旧回包被忽略，真实保存带 clearSecrets: ['password']
  env.hosts.openHostModal(HOST_A);
  const pClear = env.hosts.toggleHostSecret('password');
  env.els.pw.value = '';
  env.els.pw.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  assert.equal(env.els.pwBtn.classList.contains('hidden'), true);
  assert.equal(env.els.pwBtn.disabled, false);

  pending.shift().resolve({ field: 'password', value: 'sim-stale-before-clear' });
  await pClear;
  assert.equal(env.els.pw.value, '');
  assert.equal(env.els.pw.type, 'password');

  await env.hosts.saveHostModal();
  const savedCleared = env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(savedCleared.id, 'host-a');
  assert.equal(savedCleared.password, undefined);
  assert.deepEqual(savedCleared.clearSecrets, ['password']);

  // 3) 口令在途时用户改写为新口令 → 旧回包被忽略，真实保存落新口令
  env.hosts.openHostModal(KEY_HOST_A);
  const pPp = env.hosts.toggleHostSecret('passphrase');
  assert.equal(env.els.ppBtn.disabled, true);
  env.els.pp.value = 'sim-user-typed-pp';
  env.els.pp.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  assert.equal(env.els.ppBtn.disabled, false);

  pending.shift().resolve({ field: 'passphrase', value: 'sim-stale-server-pp' });
  await pPp;
  assert.equal(env.els.pp.value, 'sim-user-typed-pp');
  assert.equal(env.els.pp.type, 'password');

  await env.hosts.saveHostModal();
  const savedPp = env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(savedPp.id, 'key-host-a');
  assert.equal(savedPp.passphrase, 'sim-user-typed-pp');
});

test('旧回包与旧报错绝不错误重启当前按钮或污染当前主机 toast（密码与口令双向隔离）', async () => {
  const pending = [];
  const env = await buildHostModalEnv({
    apiHandler: (channel) => {
      if (channel === 'hosts:revealSecret') {
        const d = deferred();
        pending.push(d);
        return d.promise;
      }
      if (channel === 'hosts:list') return { hosts: [] };
      return {};
    },
  });

  // 1) 密码：A 在途 -> 切 B -> B 也发起 reveal -> A 拒绝失败不得弹 toast 也不得把 B 按钮改成 disabled=false
  env.hosts.openHostModal(HOST_A);
  const pA = env.hosts.toggleHostSecret('password');
  // 同一主机加载中重入不再发第二个 IPC
  await env.hosts.toggleHostSecret('password');
  assert.equal(pending.length, 1, '在途加载中重复点击不得并发重复 IPC');

  env.hosts.openHostModal(HOST_B);
  assert.equal(env.els.pwBtn.disabled, false);
  const pB = env.hosts.toggleHostSecret('password');
  assert.equal(env.els.pwBtn.disabled, true);

  pending.shift().reject(new Error('stale host-a error'));
  await pA;
  assert.equal(env.toasts.length, 0, '过时请求失败不得在 B 上弹错误 toast');
  assert.equal(env.els.pwBtn.disabled, true, '过时请求的 finally 不得误解除 B 的加载禁用态');
  assert.equal(env.els.pw.value, '••••••••••');

  pending.shift().resolve({ field: 'password', value: 'sim-real-B' });
  await pB;
  assert.equal(env.els.pw.value, 'sim-real-B');
  assert.equal(env.els.pw.type, 'text');
  assert.equal(env.els.pwBtn.disabled, false);

  // 隐藏后再显示：复用意图缓存的明文，不再二次请求 IPC
  const ipcBeforeReReveal = env.calls.filter((c) => c.channel === 'hosts:revealSecret').length;
  await env.hosts.toggleHostSecret('password');
  assert.equal(env.els.pw.type, 'password');
  await env.hosts.toggleHostSecret('password');
  assert.equal(env.els.pw.type, 'text');
  assert.equal(env.calls.filter((c) => c.channel === 'hosts:revealSecret').length, ipcBeforeReReveal);

  // B 未改动原明文保存 → hosts:save 不回传 password
  await env.hosts.saveHostModal();
  const saveB = env.calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(saveB.id, 'host-b');
  assert.equal(saveB.password, undefined);

  // 2) 口令：KeyHost A 在途 -> 切 KeyHost B -> B 也发起 reveal -> A 成功返回不得覆盖 B 也不得误启 B 按钮
  env.hosts.openHostModal(KEY_HOST_A);
  const pKeyA = env.hosts.toggleHostSecret('passphrase');
  env.hosts.openHostModal(KEY_HOST_B);
  const pKeyB = env.hosts.toggleHostSecret('passphrase');
  assert.equal(env.els.ppBtn.disabled, true);

  pending.shift().resolve({ field: 'passphrase', value: 'sim-stale-key-A' });
  await pKeyA;
  assert.equal(env.els.ppBtn.disabled, true, 'A 的迟到成功回包也不得误解除 B 口令按钮禁用态');
  assert.equal(env.els.pp.value, '••••••••••••');
  assert.equal(env.els.pp.type, 'password');

  pending.shift().resolve({ field: 'passphrase', value: 'sim-real-key-B' });
  await pKeyB;
  assert.equal(env.els.pp.value, 'sim-real-key-B');
  assert.equal(env.els.pp.type, 'text');
  assert.equal(env.els.ppBtn.disabled, false);

  // 3) 切换认证方式（密码 -> 私钥）：在途密码 reveal 失效且按钮复位
  env.hosts.openHostModal(HOST_A);
  const pSwitchAuth = env.hosts.toggleHostSecret('password');
  assert.equal(env.els.pwBtn.disabled, true);
  env.hosts.setHostAuthMode('key');
  assert.equal(env.els.pwBtn.disabled, false, '切走密码认证方式应作废在途揭示并复位按钮');
  pending.shift().resolve({ field: 'password', value: 'sim-late-after-auth-switch' });
  await pSwitchAuth;
  assert.equal(env.els.pw.value, '••••••••••');
  assert.equal(env.els.pw.type, 'password');
});

test('保存请求在途切换主机：旧保存结束或失败不得误关新主机弹窗或污染新主机错误条，且 dom-bindings 已绑定关闭清理', async () => {
  const saveDeferreds = [];
  const env = await buildHostModalEnv({
    apiHandler: (channel) => {
      if (channel === 'hosts:save') {
        const d = deferred();
        saveDeferreds.push(d);
        return d.promise;
      }
      if (channel === 'hosts:list') return { hosts: [] };
      return {};
    },
  });

  // 1) A 保存中切到 B，A 保存成功不得把 B 的弹窗关掉
  env.hosts.openHostModal(HOST_A);
  const pSaveA = env.hosts.saveHostModal();
  const closesBefore = env.closeCalls;
  env.hosts.openHostModal(HOST_B);
  saveDeferreds.shift().resolve({});
  await pSaveA;
  assert.equal(env.closeCalls, closesBefore, '旧代次保存完成不得误关新打开的主机弹窗');
  assert.equal(env.els.modal.classList.contains('hidden'), false);
  assert.equal(env.els.id.value, 'host-b');

  // 2) B 保存中切到 A，B 保存失败不得在 A 弹窗渲染内联错误横幅
  const pSaveB = env.hosts.saveHostModal();
  env.hosts.openHostModal(HOST_A);
  saveDeferreds.shift().reject(new Error('sim-save-b-error'));
  await pSaveB;
  assert.equal(env.els.errBanner.classList.contains('hidden'), true, '旧代次保存失败不得把报错挂到当前主机表单');

  // 3) 静态接线检查：entry/dom-bindings.js 必须把 #modal-host 关闭钩子接到 dismissHostModal
  const bindingsSrc = await readFile(path.join(REPO_ROOT, 'src/modules/entry/dom-bindings.js'), 'utf8');
  assert.match(bindingsSrc, /setModalDismissHandler\(\s*['"]#modal-host['"]\s*,\s*dismissHostModal\s*\)/);
});
