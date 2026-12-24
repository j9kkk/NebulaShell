// Batch C Wave C1：云账号与 AI 设置智能粘贴 UI + 校验扫光态单元测试。
// Run: node --experimental-vm-modules --test tests/credential-paste-ui.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createFakeDom, FakeEvent, loadModule, REPO_ROOT } from './helpers/vm-module-loader.mjs';
import path from 'node:path';

const TENCENT_ID = 'AKIDa1b2c3d4e5f6g7h8i9j0k1l2m3n4';
const ALIYUN_ID = 'LTAI5t8Kp2Lm9Qr4Tv7Wz1Yb';
const CLOUD_SECRET = 'K9xP2mQ7vR4nL8wT3bF6yH1cJ5dZ0sA9';
const AI_URL = 'https://api.anthropic.com/v1';
const AI_KEY = 'sk-ant-api03-abcdefgh123456';

function mkEl(doc, tag, { id, cls, value, hidden, inert, dataset } = {}) {
  const el = doc.createElement(tag);
  if (id) el.id = id;
  if (cls) el.className = cls;
  if (value !== undefined) el.value = value;
  if (hidden !== undefined) el.hidden = hidden;
  if (inert !== undefined) el.inert = inert;
  if (dataset) Object.assign(el.dataset, dataset);
  return el;
}

function makePasteEvent(text, type = 'text/plain') {
  const ev = new FakeEvent('paste', { bubbles: true, cancelable: true });
  ev.clipboardData = {
    getData(mime) {
      return mime === type ? text : '';
    },
  };
  return ev;
}

function makePasteNote(doc, id) {
  const note = mkEl(doc, 'div', {
    id,
    cls: 'nb-paste-note nb-fold',
    hidden: true,
    inert: true,
    dataset: { open: 'false' },
  });
  note.setAttribute('aria-live', 'polite');
  const inner = mkEl(doc, 'div', { cls: 'nb-fold-inner' });
  const p = mkEl(doc, 'p', { cls: 'nb-paste-note-text' });
  inner.appendChild(p);
  note.appendChild(inner);
  return { note, p };
}

function buildCloudEnv({ apiHandler } = {}) {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const sec = mkEl(document, 'section', { id: 'settings-sec-cloud' });
  sec.scrollTo = () => {};
  const list = mkEl(document, 'div', { id: 'cloud-accounts' });
  const attachAfterBefore = (el) => {
    el.after = (...nodes) => {
      const p = el.parentElement;
      if (!p) return;
      for (const n of nodes) p.appendChild(n);
    };
    el.before = (...nodes) => {
      const p = el.parentElement;
      if (!p) return;
      for (const n of nodes) p.insertBefore(n, el);
    };
  };
  attachAfterBefore(list);
  const form = mkEl(document, 'div', { id: 'cloud-account-form', cls: 'cloud-account-form nb-fold hidden', dataset: { open: 'false' }, inert: true });
  const title = mkEl(document, 'span', { id: 'cloud-form-title' });
  const vendor = mkEl(document, 'select', { id: 'cloud-form-vendor', value: 'tencent' });
  const label = mkEl(document, 'input', { id: 'cloud-form-label', value: '' });
  const keyIdLbl = mkEl(document, 'label', { id: 'cloud-form-keyid-label' });
  const keyId = mkEl(document, 'input', { id: 'cloud-form-keyid', value: '' });
  const secret = mkEl(document, 'input', { id: 'cloud-form-secret', value: '' });
  secret.type = 'password';
  const revBtn = mkEl(document, 'button', { id: 'btn-reveal-cloud-secret', cls: 'hidden' });
  const endpoint = mkEl(document, 'input', { id: 'cloud-form-endpoint', value: '' });
  const epDisp = mkEl(document, 'span', { id: 'cloud-form-endpoint-display' });
  const help = mkEl(document, 'div', { id: 'cloud-form-help' });
  const { note, p: noteText } = makePasteNote(document, 'cloud-paste-note');
  for (const el of [title, vendor, label, keyIdLbl, keyId, secret, revBtn, endpoint, epDisp, note, help]) {
    form.appendChild(el);
  }
  sec.appendChild(list);
  sec.appendChild(form);
  document.body.appendChild(sec);

  const state = { cloudAccounts: [], cloudEditing: null, cloudResults: [], hosts: [], sessions: new Map() };
  const toasts = [];
  const coreStub = {
    $: (sel) => document.querySelector(sel),
    PROVIDER_LABEL: { cvm: '腾讯云', lighthouse: '腾讯云轻量', aliyun: '阿里云' },
    api: async (channel, payload) => (apiHandler ? apiHandler(channel, payload) : {}),
    askConfirm: async () => true,
    closeModal() {},
    state,
    toast: (msg, type) => toasts.push({ msg, type }),
  };

  return loadModule('src/modules/cloud.js', {
    stubs: {
      'src/modules/core.js': coreStub,
      'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
      'src/modules/terminal.js': { connectHost() {} },
      'src/modules/hosts.js': { refreshHosts: async () => {}, secretMask: (n) => '•'.repeat(n || 8) },
      'src/shared/icons.js': { icon: (name) => `<svg data-icon="${name}"></svg>` },
    },
    globals: {
      ...globals,
      CSS: { escape: (s) => String(s) },
    },
  }).then((cloud) => ({
    cloud, dom, document, state, toasts,
    els: { list, form, vendor, keyId, secret, revBtn, note, noteText },
  }));
}

function buildAiEnv({ aiRequestImpl } = {}) {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const sec = mkEl(document, 'section', { id: 'settings-sec-ai' });
  const provider = mkEl(document, 'select', { id: 'ai-provider', value: 'openai' });
  const protocol = mkEl(document, 'select', { id: 'ai-protocol', value: 'openai' });
  const baseUrl = mkEl(document, 'input', { id: 'ai-baseurl', value: 'https://api.openai.com/v1' });
  const apiKey = mkEl(document, 'input', { id: 'ai-apikey', value: '' });
  apiKey.type = 'password';
  const revBtn = mkEl(document, 'button', { id: 'btn-reveal-ai-apikey', cls: 'hidden' });
  const keyStatus = mkEl(document, 'span', { id: 'ai-key-status' });
  const model = mkEl(document, 'input', { id: 'ai-model', value: 'gpt-4o' });
  const modelInline = mkEl(document, 'input', { id: 'ai-model-inline', value: '' });
  const timeout = mkEl(document, 'input', { id: 'ai-timeout', value: '180' });
  const execMode = mkEl(document, 'select', { id: 'ai-default-exec-mode', value: 'auto' });
  const fetchBtn = mkEl(document, 'button', { id: 'btn-ai-fetch-models' });
  const testBtn = mkEl(document, 'button', { id: 'btn-ai-test' });
  testBtn.textContent = '测试连接';
  const { note, p: noteText } = makePasteNote(document, 'ai-paste-note');
  for (const el of [provider, protocol, baseUrl, apiKey, revBtn, keyStatus, model, modelInline, timeout, execMode, fetchBtn, testBtn, note]) {
    sec.appendChild(el);
  }
  document.body.appendChild(sec);

  const state = {
    settings: { ai: { provider: 'openai', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKeySet: false } },
    aiModels: [],
    aiSelected: [],
    sessions: new Map(),
    activeId: null,
  };
  const toasts = [];
  const coreStub = {
    $: (sel) => document.querySelector(sel),
    api: async () => ({}),
    closeModal() {},
    openModal() {},
    state,
    toast: (msg, type) => toasts.push({ msg, type }),
  };
  const bridgeStub = {
    aiBridge: {
      closeModelPicker() {},
      renderModelChips() {},
      renderModelSwitch() {},
    },
  };
  const sharedStubs = {
    'src/modules/core.js': coreStub,
    'src/modules/ai/bridge.js': bridgeStub,
    'src/modules/ai/compact-guard.js': { detectSecretsViaIpc: async () => ({ count: 0 }), showAiSecretWarn() {} },
    'src/modules/ai/send.js': { aiSend() {} },
    'src/modules/ai/models-config.js': { openModelConfigModal() {} },
    'src/modules/ai/request.js': {
      aiRequest: (...args) => (aiRequestImpl ? aiRequestImpl(...args) : Promise.resolve({ usage: { promptTokens: 10, completionTokens: 2 } })),
    },
    'src/shared/icons.js': { icon: (name) => `<svg data-icon="${name}"></svg>` },
  };
  const vmGlobals = {
    ...globals,
    performance: { now: () => 1000 },
  };

  return Promise.all([
    loadModule('src/modules/ai/settings-panel.js', { stubs: sharedStubs, globals: vmGlobals }),
    loadModule('src/modules/ai/models-modal.js', { stubs: sharedStubs, globals: vmGlobals }),
  ]).then(([panel, modal]) => ({
    panel, modal, dom, document, state, toasts,
    els: { provider, protocol, baseUrl, apiKey, revBtn, model, testBtn, note, noteText },
  }));
}

test('src/index.html: 包含 #cloud-paste-note 与 #ai-paste-note 规范折展结构', async () => {
  const html = await readFile(path.join(REPO_ROOT, 'src/index.html'), 'utf8');
  assert.match(
    html,
    /<div id="cloud-paste-note" class="nb-paste-note nb-fold" data-open="false" aria-live="polite" hidden inert><div class="nb-fold-inner"><p class="nb-paste-note-text"><\/p><\/div><\/div>/,
  );
  assert.match(
    html,
    /<div id="ai-paste-note" class="nb-paste-note nb-fold" data-open="false" aria-live="polite" hidden inert><div class="nb-fold-inner"><p class="nb-paste-note-text"><\/p><\/div><\/div>/,
  );
});

test('cloud smart paste: 单字段错贴自动路由、派发 input、转移焦点、展开提示并支持手动输入/关闭自动收起', async () => {
  const { cloud, document, els } = await buildCloudEnv();
  cloud.editCloudAccount(null);

  let keyInputs = 0;
  let secInputs = 0;
  els.keyId.addEventListener('input', () => { keyInputs += 1; });
  els.secret.addEventListener('input', () => { secInputs += 1; });

  // 1) 把 AKID 错贴进 secret 框 → 自动落入 keyId、派发 input、聚焦 keyId、展开提示
  const ev1 = makePasteEvent(`  ${TENCENT_ID}\n`);
  els.secret.dispatchEvent(ev1);
  assert.equal(ev1.defaultPrevented, true);
  assert.equal(els.keyId.value, TENCENT_ID);
  assert.equal(els.secret.value, '');
  assert.equal(keyInputs, 1);
  assert.equal(document.activeElement, els.keyId);
  assert.equal(els.note.dataset.open, 'true');
  assert.equal(els.note.hidden, false);
  assert.equal(els.note.inert, false);
  assert.equal(els.note.dataset.tone, 'info');
  assert.match(els.noteText.textContent, /AKID/);

  // 2) 手动输入后自动折叠收起并清空文案
  els.keyId.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  assert.equal(els.note.dataset.open, 'false');
  assert.equal(els.note.hidden, true);
  assert.equal(els.note.inert, true);
  assert.equal(els.noteText.textContent, '');

  // 3) 把 Secret 错贴进 keyId 框 → 自动落入 secret、显示眼睛按钮、聚焦 secret、展开提示
  const ev2 = makePasteEvent(CLOUD_SECRET);
  els.keyId.dispatchEvent(ev2);
  assert.equal(ev2.defaultPrevented, true);
  assert.equal(els.secret.value, CLOUD_SECRET);
  assert.equal(secInputs, 1);
  assert.equal(els.revBtn.classList.contains('hidden'), false);
  assert.equal(document.activeElement, els.secret);
  assert.equal(els.note.dataset.open, 'true');
  assert.match(els.noteText.textContent, /Secret/);

  // 4) 跨厂商 LTAI 粘贴（当前为 tencent）→ warn 提示
  const ev3 = makePasteEvent(ALIYUN_ID);
  els.secret.dispatchEvent(ev3);
  assert.equal(ev3.defaultPrevented, true);
  assert.equal(els.keyId.value, ALIYUN_ID);
  assert.equal(els.note.dataset.open, 'true');
  assert.equal(els.note.dataset.tone, 'warn');
  assert.match(els.noteText.textContent, /腾讯云/);

  // 5) 关闭表单自动收起并清空提示
  cloud.closeCloudForm();
  assert.equal(els.note.dataset.open, 'false');
  assert.equal(els.note.hidden, true);
  assert.equal(els.note.inert, true);
  assert.equal(els.noteText.textContent, '');

  // 6) 同字段粘贴不拦截
  cloud.editCloudAccount(null);
  const evSame = makePasteEvent(TENCENT_ID);
  els.keyId.dispatchEvent(evSame);
  assert.equal(evSame.defaultPrevented, false);
  assert.equal(els.note.dataset.open, 'false');
});

test('cloud smart paste: 双行凭据对自动拆分填入 ID 与 Secret，并派发双字段 input', async () => {
  const { cloud, document, els } = await buildCloudEnv();
  cloud.editCloudAccount(null);

  let keyInputs = 0;
  let secInputs = 0;
  els.keyId.addEventListener('input', () => { keyInputs += 1; });
  els.secret.addEventListener('input', () => { secInputs += 1; });

  const ev = makePasteEvent(`${CLOUD_SECRET}\r\n${TENCENT_ID}`);
  els.keyId.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(els.keyId.value, TENCENT_ID);
  assert.equal(els.secret.value, CLOUD_SECRET);
  assert.equal(keyInputs, 1);
  assert.equal(secInputs, 1);
  assert.equal(document.activeElement, els.secret);
  assert.equal(els.revBtn.classList.contains('hidden'), false);
  assert.equal(els.note.dataset.open, 'true');
  assert.equal(els.note.hidden, false);
  assert.equal(els.note.inert, false);
  assert.match(els.noteText.textContent, /拆分填入/);
});

test('cloud .ca-test: 校验期间渲染 .nb-shimmer-text，成功与失败后均干净还原纯文本', async () => {
  let resolveTest;
  let rejectTest;
  const { cloud, state, els } = await buildCloudEnv({
    apiHandler: (channel) => {
      if (channel === 'cloud:testAccount') {
        return new Promise((res, rej) => {
          resolveTest = res;
          rejectTest = rej;
        });
      }
      return {};
    },
  });

  state.cloudAccounts = [{ id: 'acc-1', vendor: 'tencent', label: '生产', keyId: TENCENT_ID, secretSet: true }];
  cloud.renderCloudAccounts();

  const testBtn = els.list.querySelector('.ca-test');
  const resEl = els.list.querySelector('#cloud-test-result-acc-1');
  assert.ok(testBtn);
  assert.ok(resEl);

  const flush = () => new Promise((r) => setImmediate(r));

  // 成功路径
  testBtn.dispatchEvent(new FakeEvent('click', { bubbles: true }));
  assert.equal(testBtn.disabled, true);
  assert.equal(resEl.classList.contains('hidden'), false);
  const shimmer1 = resEl.querySelector('.nb-shimmer-text');
  assert.ok(shimmer1, '探测中应包含 .nb-shimmer-text');
  assert.equal(shimmer1.textContent, '正在探测所有地域并校验凭据…');

  resolveTest({ regionCount: 3, instanceCount: 5, errorCount: 0 });
  await flush();
  assert.equal(testBtn.disabled, false);
  assert.equal(resEl.querySelector('.nb-shimmer-text'), null);
  assert.equal(resEl.classList.contains('success'), true);
  assert.match(resEl.textContent, /校验通过：3 个地域，共发现 5 台实例/);

  // 失败路径
  testBtn.dispatchEvent(new FakeEvent('click', { bubbles: true }));
  assert.ok(resEl.querySelector('.nb-shimmer-text'));
  rejectTest(new Error('InvalidSecretId'));
  await flush();
  assert.equal(testBtn.disabled, false);
  assert.equal(resEl.querySelector('.nb-shimmer-text'), null);
  assert.equal(resEl.classList.contains('error'), true);
  assert.match(resEl.textContent, /校验失败：InvalidSecretId/);
});

test('AI settings smart paste: 单字段互换 + 双行拆填（不互相清空）+ 焦点转移 + 手输/关闭自动收起', async () => {
  const { panel, document, els } = await buildAiEnv();
  panel.openAiSettings();

  let urlInputs = 0;
  let keyInputs = 0;
  els.baseUrl.addEventListener('input', () => { urlInputs += 1; });
  els.apiKey.addEventListener('input', () => { keyInputs += 1; });

  // 1) 把 API Key 错贴进 #ai-baseurl → 写入 #ai-apikey、派发 input、显示显隐钮、聚焦 #ai-apikey、展开 #ai-paste-note
  const evKey = makePasteEvent(`  ${AI_KEY} `);
  els.baseUrl.dispatchEvent(evKey);
  assert.equal(evKey.defaultPrevented, true);
  assert.equal(els.apiKey.value, AI_KEY);
  assert.equal(keyInputs, 1);
  assert.equal(els.revBtn.classList.contains('hidden'), false);
  assert.equal(document.activeElement, els.apiKey);
  assert.equal(els.note.dataset.open, 'true');
  assert.equal(els.note.hidden, false);
  assert.equal(els.note.inert, false);
  assert.match(els.noteText.textContent, /API Key/);

  // 2) 手动输入后自动折叠
  els.apiKey.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  assert.equal(els.note.dataset.open, 'false');
  assert.equal(els.note.hidden, true);
  assert.equal(els.note.inert, true);
  assert.equal(els.noteText.textContent, '');

  // 3) 把 Base URL 错贴进 #ai-apikey → 写入 #ai-baseurl、触发端点切换、聚焦 #ai-baseurl、展开 #ai-paste-note
  const evUrl = makePasteEvent(AI_URL);
  els.apiKey.dispatchEvent(evUrl);
  assert.equal(evUrl.defaultPrevented, true);
  assert.equal(els.baseUrl.value, AI_URL);
  assert.equal(urlInputs, 1);
  assert.equal(document.activeElement, els.baseUrl);
  assert.equal(els.note.dataset.open, 'true');
  assert.match(els.noteText.textContent, /Base URL/);

  // 4) 双行 Base URL + API Key 粘贴 → 两者都正确落位（onAiEndpointChange 不会把新填入的 key 清空）
  const nextUrl = 'https://proxy.example.com/v1';
  const nextKey = 'sk-proj-abcdefgh123456';
  const evPair = makePasteEvent(`${nextKey}\n${nextUrl}`);
  els.baseUrl.dispatchEvent(evPair);
  assert.equal(evPair.defaultPrevented, true);
  assert.equal(els.baseUrl.value, nextUrl);
  assert.equal(els.apiKey.value, nextKey);
  assert.equal(urlInputs, 2);
  assert.equal(keyInputs, 3);
  assert.equal(els.revBtn.classList.contains('hidden'), false);
  assert.equal(document.activeElement, els.apiKey);
  assert.equal(els.note.dataset.open, 'true');
  assert.match(els.noteText.textContent, /拆分填入/);

  // 5) 关闭设置面板自动折叠清空
  panel.closeAiSettings();
  assert.equal(els.note.dataset.open, 'false');
  assert.equal(els.note.hidden, true);
  assert.equal(els.note.inert, true);

  // 6) 同字段粘贴不拦截
  panel.openAiSettings();
  const evSame = makePasteEvent(AI_URL);
  els.baseUrl.dispatchEvent(evSame);
  assert.equal(evSame.defaultPrevented, false);
  assert.equal(els.note.dataset.open, 'false');
});

test('AI aiTestConnection: 测试中渲染 .nb-shimmer-text，完成与异常后均还原纯文本「测试连接」', async () => {
  let resolveReq;
  let rejectReq;
  const { modal, els } = await buildAiEnv({
    aiRequestImpl: () => new Promise((res, rej) => {
      resolveReq = res;
      rejectReq = rej;
    }),
  });

  // 正常完成
  const p1 = modal.aiTestConnection();
  assert.equal(els.testBtn.disabled, true);
  const shimmer1 = els.testBtn.querySelector('.nb-shimmer-text');
  assert.ok(shimmer1, '测试中应包含 .nb-shimmer-text');
  assert.equal(shimmer1.textContent, '测试中…');

  resolveReq({ usage: { promptTokens: 8, completionTokens: 2 } });
  await p1;
  assert.equal(els.testBtn.disabled, false);
  assert.equal(els.testBtn.querySelector('.nb-shimmer-text'), null);
  assert.equal(els.testBtn.textContent, '测试连接');

  // 异常抛错也通过 finally 还原
  const p2 = modal.aiTestConnection();
  assert.ok(els.testBtn.querySelector('.nb-shimmer-text'));
  rejectReq(new Error('network down'));
  await assert.rejects(p2, /network down/);
  assert.equal(els.testBtn.disabled, false);
  assert.equal(els.testBtn.querySelector('.nb-shimmer-text'), null);
  assert.equal(els.testBtn.textContent, '测试连接');
});
