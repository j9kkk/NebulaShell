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

function buildCloudEnv({ apiHandler, refreshHostsImpl, connectHostImpl } = {}) {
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
  const table = mkEl(document, 'table', { id: 'cloud-table', cls: 'hidden' });
  const tbody = mkEl(document, 'tbody', { id: 'cloud-tbody' });
  const cloudCount = mkEl(document, 'span', { id: 'cloud-count' });
  const cloudStatus = mkEl(document, 'div', { id: 'cloud-status' });
  const importBtn = mkEl(document, 'button', { id: 'btn-cloud-import-selected', cls: 'hidden' });
  table.appendChild(tbody);
  sec.appendChild(list);
  sec.appendChild(form);
  sec.appendChild(table);
  sec.appendChild(cloudCount);
  sec.appendChild(cloudStatus);
  sec.appendChild(importBtn);
  document.body.appendChild(sec);

  const state = { cloudAccounts: [], cloudEditing: null, cloudResults: [], hosts: [], sessions: new Map() };
  const toasts = [];
  const closedModals = [];
  let refreshHostsCalls = 0;
  const coreStub = {
    $: (sel) => document.querySelector(sel),
    PROVIDER_LABEL: { cvm: '腾讯云', lighthouse: '腾讯云轻量', aliyun: '阿里云' },
    api: async (channel, payload) => (apiHandler ? apiHandler(channel, payload) : {}),
    askConfirm: async () => true,
    closeModal(sel) { closedModals.push(sel); },
    state,
    toast: (msg, type) => toasts.push({ msg, type }),
  };

  return loadModule('src/modules/cloud.js', {
    stubs: {
      'src/modules/core.js': coreStub,
      'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
      'src/modules/terminal.js': { connectHost: (id) => { if (connectHostImpl) connectHostImpl(id); } },
      'src/modules/hosts.js': {
        refreshHosts: async () => {
          refreshHostsCalls += 1;
          if (refreshHostsImpl) await refreshHostsImpl();
        },
        secretMask: (n) => '•'.repeat(n || 8),
      },
      'src/shared/icons.js': { icon: (name) => `<svg data-icon="${name}"></svg>` },
    },
    globals: {
      ...globals,
      CSS: { escape: (s) => String(s) },
    },
  }).then((cloud) => ({
    cloud, dom, document, state, toasts, closedModals,
    get refreshHostsCalls() { return refreshHostsCalls; },
    els: { list, form, vendor, keyId, secret, revBtn, note, noteText, table, tbody, cloudCount, cloudStatus, importBtn },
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

test('review_stale reveal cannot change another account', async () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  const {cloud, document, state, els} = await buildCloudEnv({apiHandler:()=>promise});
  for(const id of ['a','b']){
    const row = mkEl(document, 'div', {cls:'cloud-account-row',dataset:{accountId:id}});
    row.setAttribute('data-account-id',id);
    els.list.appendChild(row);
  }
  const open=id=>cloud.editCloudAccount({vendor:'tencent',keyId:id,id,secretSet:true,secretLen:8});
  open('a');
  assert.equal(state.cloudEditing.id,'a');
  const reveal = cloud.toggleCloudSecretVisibility();
  open('b');
  assert.equal(state.cloudEditing.id,'b');
  resolve({value:'mock-A-only'});
  await reveal;
  const payload=cloud.cloudFormPayload();
  assert.equal(payload.secret,'',JSON.stringify(payload));
});
test('review_out-of-order conflict responses remove the right task', async () => {
 const store=await loadModule('src/modules/file-transfer/store.js',{stubs:{
    'src/modules/core.js': {api:async()=>({}),askConflict:async()=>({policy:'skip',applyToAll:false}),hasOpenModal:()=>true,state:{},toast(){}},
    'src/modules/commands.js': {refreshCommandStates(){}},
    'src/modules/sftp/state.js':{refreshFilePanesFor(){}}
 }, globals:{setTimeout:()=>{}}});
 for(const taskId of ['task1','task2']){
   store.onTransferEvent({kind:'task',task:{taskId,stage:'waiting'}});
   store.onTransferEvent({kind:'conflict',taskId,conflictId:'c-0',srcKind:'file',dstKind:'file'});
 }
 const {task,conflict}=store.pendingConflicts[1];
 await store.openConflictDialog(task,conflict);
 assert.equal(store.pendingConflicts[0].task.taskId,'task1');
});

function appendAccountRows(document, list, ids) {
  for (const id of ids) {
    const row = mkEl(document, 'div', { cls: 'cloud-account-row', dataset: { accountId: id } });
    row.setAttribute('data-account-id', id);
    list.appendChild(row);
  }
}

function appendCheckedCloudRows(document, tbody, cloud, instances) {
  tbody.innerHTML = '';
  for (const it of instances) {
    const tr = mkEl(document, 'tr', { cls: 'cloud-row' });
    const chk = mkEl(document, 'input', { cls: 'cloud-check', dataset: { instance: cloud.cloudInstanceIdentity(it) } });
    chk.type = 'checkbox';
    chk.checked = true;
    tr.appendChild(chk);
    tbody.appendChild(tr);
  }
}

test('cloud secret reveal: 关闭表单清空明文，且迟到响应不得写回已关闭或重开的同一账号', async () => {
  const resolvers = [];
  const { cloud, document, els } = await buildCloudEnv({
    apiHandler: (channel) => {
      if (channel === 'cloud:revealSecret') {
        return new Promise((resolve) => { resolvers.push(resolve); });
      }
      return {};
    },
  });
  appendAccountRows(document, els.list, ['a']);
  const accA = { vendor: 'tencent', keyId: TENCENT_ID, id: 'a', secretSet: true, secretLen: 10 };

  // 1) 正常揭示后关闭表单 → 明文立即清空并恢复 password/隐藏按钮
  cloud.editCloudAccount(accA);
  const p0 = cloud.toggleCloudSecretVisibility();
  assert.equal(els.revBtn.disabled, true);
  resolvers.shift()({ value: 'plain-secret-A-0' });
  await p0;
  assert.equal(els.secret.value, 'plain-secret-A-0');
  assert.equal(els.secret.type, 'text');
  assert.equal(els.revBtn.disabled, false);

  cloud.closeCloudForm();
  assert.equal(els.secret.value, '', '关闭表单必须清空输入框明文');
  assert.equal(els.secret.type, 'password');
  assert.equal(els.revBtn.classList.contains('hidden'), true);

  // 2) 揭示请求在途时关闭表单 → 迟到响应不得写入明文
  cloud.editCloudAccount(accA);
  const p1 = cloud.toggleCloudSecretVisibility();
  cloud.closeCloudForm();
  resolvers.shift()({ value: 'late-after-close' });
  await p1;
  assert.equal(els.secret.value, '');
  assert.equal(els.secret.type, 'password');

  // 3) 揭示请求在途时关闭再重开同一账号 A → 旧代次响应必须被丢弃，表单保持掩码
  cloud.editCloudAccount(accA);
  const p2 = cloud.toggleCloudSecretVisibility();
  cloud.closeCloudForm();
  cloud.editCloudAccount(accA);
  assert.equal(els.secret.value, '••••••••••');
  assert.equal(els.secret.type, 'password');
  assert.equal(els.revBtn.disabled, false);

  resolvers.shift()({ value: 'stale-same-account' });
  await p2;
  assert.equal(els.secret.value, '••••••••••', '重开同一账号后旧代次响应不得覆写掩码');
  assert.equal(els.secret.type, 'password');
  assert.equal(cloud.cloudFormPayload().secret, '');
});

test('cloud secret reveal: 请求期间用户重新输入或切换厂商，迟到响应与迟到报错均被忽略', async () => {
  const pending = [];
  const { cloud, document, els, toasts } = await buildCloudEnv({
    apiHandler: (channel) => {
      if (channel === 'cloud:revealSecret') {
        return new Promise((resolve, reject) => { pending.push({ resolve, reject }); });
      }
      return {};
    },
  });
  appendAccountRows(document, els.list, ['a', 'b']);
  const accA = { vendor: 'tencent', keyId: TENCENT_ID, id: 'a', secretSet: true, secretLen: 8 };
  const accB = { vendor: 'aliyun', keyId: ALIYUN_ID, id: 'b', secretSet: true, secretLen: 8 };

  // 1) 请求在途时用户重新输入新密钥 → 迟到响应不得覆盖用户输入
  cloud.editCloudAccount(accA);
  const pInput = cloud.toggleCloudSecretVisibility();
  els.secret.value = 'user-typed-new-secret';
  els.secret.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  cloud.onCloudSecretInput();
  assert.equal(els.revBtn.disabled, false, '用户输入后应恢复显隐按钮可用');

  pending.shift().resolve({ value: 'old-server-secret' });
  await pInput;
  assert.equal(els.secret.value, 'user-typed-new-secret');
  assert.equal(els.secret.type, 'password');
  assert.equal(cloud.cloudFormPayload().secret, 'user-typed-new-secret');

  // 2) 请求在途时切换厂商（哪怕再切回原厂商）→ 迟到响应不得回填
  cloud.closeCloudForm();
  cloud.editCloudAccount(accA);
  const pVendor = cloud.toggleCloudSecretVisibility();
  els.vendor.value = 'aliyun';
  cloud.syncCloudFormLabels();
  assert.equal(els.secret.value, '');
  els.vendor.value = 'tencent';
  cloud.syncCloudFormLabels();

  pending.shift().resolve({ value: 'stale-vendor-secret' });
  await pVendor;
  assert.equal(els.secret.value, '', '切换厂商后的迟到响应不得写回密钥');
  assert.equal(els.secret.type, 'password');
  assert.equal(cloud.cloudFormPayload().secret, '');

  // 3) 切换账号后旧请求的失败拒绝不得在当前账号弹出报错 toast 或破坏按钮态
  cloud.closeCloudForm();
  cloud.editCloudAccount(accA);
  const pErr = cloud.toggleCloudSecretVisibility();
  cloud.editCloudAccount(accB);
  const pB = cloud.toggleCloudSecretVisibility();
  assert.equal(els.revBtn.disabled, true);

  pending.shift().reject(new Error('stale A error'));
  await pErr;
  assert.equal(toasts.length, 0, '过时请求的失败不得在 B 上弹出错误提示');
  assert.equal(els.revBtn.disabled, true, '过时请求的 finally 不得误解除 B 的加载禁用态');

  pending.shift().resolve({ value: 'real-secret-B' });
  await pB;
  assert.equal(els.secret.value, 'real-secret-B');
  assert.equal(els.secret.type, 'text');
  assert.equal(els.revBtn.disabled, false);
});

test('cloud batch import: 100 台实例走单次 hosts:bulkSave 批量提交，避免 100 次逐台写盘', async () => {
  const calls = [];
  const env = await buildCloudEnv({
    apiHandler: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === 'hosts:bulkSave') {
        return { hosts: payload.hosts.map((h, i) => ({ id: `h-${i}`, ...h })), saved: payload.hosts.length };
      }
      return {};
    },
  });
  env.state.cloudAccounts = [{ id: 'acc-1', vendor: 'tencent', label: '生产', keyId: TENCENT_ID, secretSet: true }];
  env.state.cloudResults = Array.from({ length: 100 }, (_, i) => ({
    name: `cvm-${i + 1}`,
    host: `10.10.0.${i + 1}`,
    port: 22,
    username: 'root',
    state: 'RUNNING',
    cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: `ins-${i + 1}` },
  }));
  appendCheckedCloudRows(env.document, env.els.tbody, env.cloud, env.state.cloudResults);

  await env.cloud.cloudImportSelected();

  const bulkCalls = calls.filter((c) => c.channel === 'hosts:bulkSave');
  const singleCalls = calls.filter((c) => c.channel === 'hosts:save');
  assert.equal(bulkCalls.length, 1, '100 台导入应仅发送 1 次 hosts:bulkSave');
  assert.equal(singleCalls.length, 0, '不得退化为 100 次 hosts:save');
  assert.equal(bulkCalls[0].payload.hosts.length, 100);
  assert.equal(env.refreshHostsCalls, 1);
  assert.deepEqual(env.closedModals, ['#modal-cloud']);
  assert.equal(env.els.importBtn.disabled, false);
  assert.ok(env.toasts.some((t) => t.type === 'success' && t.msg.includes('100 台')));
});

test('cloud batch import: 中途失败（预校验拦截与后端原子拒绝）均不产生半截提交且保留弹窗提示根因', async () => {
  const calls = [];
  let accountsResponse = [{ id: 'acc-1', vendor: 'tencent', label: '保留账号', keyId: TENCENT_ID, secretSet: true }];
  const env = await buildCloudEnv({
    apiHandler: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === 'hosts:bulkSave') {
        throw new Error('第 2 台主机（cvm-2）：关联的云账号已删除，请刷新云主机列表');
      }
      if (channel === 'cloud:accounts') {
        return { accounts: accountsResponse };
      }
      return {};
    },
  });

  // 1) 前端预校验：第 2 台引用已删账号 → 0 次 IPC，且自动清理已删账号旧实例
  env.state.cloudAccounts = [{ id: 'acc-1', vendor: 'tencent', label: '保留账号', keyId: TENCENT_ID, secretSet: true }];
  env.state.cloudResults = [
    { name: 'cvm-1', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } },
    { name: 'cvm-2', host: '10.0.0.2', state: 'RUNNING', cloud: { accountId: 'acc-gone', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-2' } },
  ];
  appendCheckedCloudRows(env.document, env.els.tbody, env.cloud, env.state.cloudResults);
  await env.cloud.cloudImportSelected();

  assert.equal(calls.length, 0, '本地预校验发现已删账号时不得发任何保存 IPC');
  assert.equal(env.refreshHostsCalls, 0);
  assert.equal(env.closedModals.length, 0);
  assert.deepEqual(env.state.cloudResults.map((it) => it.cloud.instanceId), ['ins-1']);
  assert.ok(env.toasts.some((t) => t.type === 'error' && t.msg.includes('云账号已删除')));

  // 2) 后端原子拒绝（并发删除 acc-2）：仅 1 次 hosts:bulkSave，0 次 hosts:save，同步刷新账号并清理脏行
  env.toasts.length = 0;
  env.state.cloudAccounts = [
    { id: 'acc-1', vendor: 'tencent', label: '保留账号', keyId: TENCENT_ID, secretSet: true },
    { id: 'acc-2', vendor: 'aliyun', label: '并发被删', keyId: ALIYUN_ID, secretSet: true },
  ];
  env.state.cloudResults = [
    { name: 'cvm-1', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } },
    { name: 'cvm-2', host: '10.0.0.2', state: 'RUNNING', cloud: { accountId: 'acc-2', provider: 'aliyun', region: 'cn-hangzhou', instanceId: 'ins-2' } },
  ];
  appendCheckedCloudRows(env.document, env.els.tbody, env.cloud, env.state.cloudResults);
  await env.cloud.cloudImportSelected();

  assert.equal(calls.filter((c) => c.channel === 'hosts:bulkSave').length, 1);
  assert.equal(calls.filter((c) => c.channel === 'hosts:save').length, 0);
  assert.equal(env.closedModals.length, 0, '原子批量失败不应关闭弹窗');
  assert.equal(env.els.importBtn.disabled, false);
  assert.deepEqual(env.state.cloudResults.map((it) => it.cloud.instanceId), ['ins-1'], '后端报账号已删除后应同步移除脏行');
  assert.ok(env.toasts.some((t) => t.type === 'error' && t.msg.includes('第 2 台主机')));
});

test('cloud batch import: 旧后端不支持 hosts:bulkSave 时回退逐台提交，明确报告成功/失败数并刷新已保存项', async () => {
  const savedHosts = [];
  const env = await buildCloudEnv({
    apiHandler: async (channel, payload) => {
      if (channel === 'hosts:bulkSave') throw new Error('IPC 通道未授权: hosts:bulkSave');
      if (channel === 'hosts:save') {
        if (payload.name === 'cvm-2') throw new Error('磁盘只读');
        savedHosts.push(payload.name);
        return { id: `id-${payload.name}` };
      }
      return {};
    },
  });
  env.state.cloudAccounts = [{ id: 'acc-1', vendor: 'tencent', label: '生产', keyId: TENCENT_ID, secretSet: true }];
  env.state.cloudResults = [
    { name: 'cvm-1', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } },
    { name: 'cvm-2', host: '10.0.0.2', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-2' } },
    { name: 'cvm-3', host: '10.0.0.3', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-3' } },
  ];
  appendCheckedCloudRows(env.document, env.els.tbody, env.cloud, env.state.cloudResults);

  await env.cloud.cloudImportSelected();

  assert.deepEqual(savedHosts, ['cvm-1', 'cvm-3']);
  assert.equal(env.refreshHostsCalls, 1, '存在已保存项时必须刷新主机列表');
  assert.equal(env.closedModals.length, 0, '部分失败时不应关闭弹窗');
  assert.ok(env.toasts.some((t) => t.type === 'error' && t.msg.includes('成功 2 台') && t.msg.includes('失败 1 台') && t.msg.includes('cvm-2')));
});

test('cloud batch import: 仅精确匹配 hosts:bulkSave 未支持错误才回退，主机名或其它通道含关键字不得绕过事务', async () => {
  const calls = [];
  let bulkErr = null;
  const env = await buildCloudEnv({
    apiHandler: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === 'hosts:bulkSave') throw bulkErr;
      if (channel === 'cloud:accounts') {
        return { accounts: [{ id: 'acc-1', vendor: 'tencent', label: '保留账号', keyId: TENCENT_ID, secretSet: true }] };
      }
      return {};
    },
  });

  // 直接校验匹配函数边界
  assert.equal(env.cloud.isBulkSaveUnsupportedError(new Error('IPC 通道未授权: hosts:bulkSave')), true);
  assert.equal(env.cloud.isBulkSaveUnsupportedError(new Error('IPC 通道未授权: hosts:list')), false);
  assert.equal(env.cloud.isBulkSaveUnsupportedError(new Error('第 1 台主机（IPC 通道未授权: hosts:bulkSave）：主机地址不能为空')), false);
  assert.equal(env.cloud.isBulkSaveUnsupportedError(new Error('第 1 台主机（IPC 通道未授权）：关联的云账号已删除')), false);

  // 1) 主机名包含「IPC 通道未授权: hosts:bulkSave」导致业务报错 → 绝不得回退逐台 hosts:save
  bulkErr = new Error('第 1 台主机（IPC 通道未授权: hosts:bulkSave）：关联的云账号已删除，请刷新云主机列表');
  env.state.cloudAccounts = [
    { id: 'acc-1', vendor: 'tencent', label: '保留账号', keyId: TENCENT_ID, secretSet: true },
    { id: 'acc-2', vendor: 'aliyun', label: '已删账号', keyId: ALIYUN_ID, secretSet: true },
  ];
  env.state.cloudResults = [
    { name: 'IPC 通道未授权: hosts:bulkSave', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-2', provider: 'aliyun', region: 'cn-hangzhou', instanceId: 'ins-1' } },
    { name: 'cvm-2', host: '10.0.0.2', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-2' } },
  ];
  appendCheckedCloudRows(env.document, env.els.tbody, env.cloud, env.state.cloudResults);
  await env.cloud.cloudImportSelected();

  assert.equal(calls.filter((c) => c.channel === 'hosts:bulkSave').length, 1);
  assert.equal(calls.filter((c) => c.channel === 'hosts:save').length, 0, '业务失败含关键词不得回退逐台保存');
  assert.equal(env.closedModals.length, 0);
  assert.equal(env.refreshHostsCalls, 0);
  assert.deepEqual(env.state.cloudResults.map((it) => it.cloud.instanceId), ['ins-2'], '已删账号实例应被清理');
  assert.ok(env.toasts.some((t) => t.type === 'error' && t.msg.startsWith('导入失败：')));

  // 2) 其它通道的「IPC 通道未授权」→ 同样绝不得回退逐台 hosts:save
  calls.length = 0;
  env.toasts.length = 0;
  bulkErr = new Error('IPC 通道未授权: hosts:list');
  env.state.cloudAccounts = [{ id: 'acc-1', vendor: 'tencent', label: '保留账号', keyId: TENCENT_ID, secretSet: true }];
  env.state.cloudResults = [
    { name: 'cvm-1', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } },
    { name: 'cvm-2', host: '10.0.0.2', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-2' } },
  ];
  appendCheckedCloudRows(env.document, env.els.tbody, env.cloud, env.state.cloudResults);
  await env.cloud.cloudImportSelected();

  assert.equal(calls.filter((c) => c.channel === 'hosts:bulkSave').length, 1);
  assert.equal(calls.filter((c) => c.channel === 'hosts:save').length, 0, '其它通道未授权不得触发逐台回退');
  assert.equal(env.closedModals.length, 0);
  assert.ok(env.toasts.some((t) => t.type === 'error' && t.msg === '导入失败：IPC 通道未授权: hosts:list'));
});

test('cloud batch import: 提交成功但 refreshHosts 失败时分离报告刷新错误，绝不重复提交或误报导入失败', async () => {
  // 1) 批量提交成功，但 refreshHosts 抛出含「IPC 通道未授权: hosts:bulkSave」的错误 → 不得重跑 hosts:save
  const calls1 = [];
  const env1 = await buildCloudEnv({
    apiHandler: async (channel, payload) => {
      calls1.push({ channel, payload });
      if (channel === 'hosts:bulkSave') return { hosts: payload.hosts.map((h, i) => ({ id: `h-${i}`, ...h })), saved: payload.hosts.length };
      return {};
    },
    refreshHostsImpl: async () => {
      throw new Error('IPC 通道未授权: hosts:bulkSave');
    },
  });
  env1.state.cloudAccounts = [{ id: 'acc-1', vendor: 'tencent', label: '生产', keyId: TENCENT_ID, secretSet: true }];
  env1.state.cloudResults = [
    { name: 'cvm-1', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } },
    { name: 'cvm-2', host: '10.0.0.2', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-2' } },
  ];
  appendCheckedCloudRows(env1.document, env1.els.tbody, env1.cloud, env1.state.cloudResults);
  await env1.cloud.cloudImportSelected();

  assert.equal(calls1.filter((c) => c.channel === 'hosts:bulkSave').length, 1);
  assert.equal(calls1.filter((c) => c.channel === 'hosts:save').length, 0, 'refreshHosts 失败绝不得触发重复逐台提交');
  assert.deepEqual(env1.closedModals, ['#modal-cloud']);
  assert.equal(env1.refreshHostsCalls, 1);
  assert.ok(env1.toasts.some((t) => t.type === 'success' && t.msg.includes('已导入 2 台主机')));
  assert.ok(env1.toasts.some((t) => t.type === 'error' && t.msg === '刷新主机列表失败：IPC 通道未授权: hosts:bulkSave'));
  assert.equal(env1.toasts.some((t) => t.msg.startsWith('导入失败：')), false, '提交成功后不得误报导入失败');

  // 2) 单台导入成功但 refreshHosts 失败 → 同样分离提示
  const calls2 = [];
  const env2 = await buildCloudEnv({
    apiHandler: async (channel, payload) => {
      calls2.push({ channel, payload });
      if (channel === 'hosts:save') return { id: 'h-single', ...payload };
      return {};
    },
    refreshHostsImpl: async () => {
      throw new Error('列表刷新超时');
    },
  });
  env2.state.cloudAccounts = [{ id: 'acc-1', vendor: 'tencent', label: '生产', keyId: TENCENT_ID, secretSet: true }];
  env2.state.cloudResults = [
    { name: 'cvm-1', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } },
  ];
  appendCheckedCloudRows(env2.document, env2.els.tbody, env2.cloud, env2.state.cloudResults);
  await env2.cloud.cloudImportSelected();

  assert.equal(calls2.filter((c) => c.channel === 'hosts:save').length, 1);
  assert.deepEqual(env2.closedModals, ['#modal-cloud']);
  assert.ok(env2.toasts.some((t) => t.type === 'success' && t.msg.includes('已导入 1 台主机')));
  assert.ok(env2.toasts.some((t) => t.type === 'error' && t.msg === '刷新主机列表失败：列表刷新超时'));
  assert.equal(env2.toasts.some((t) => t.msg.startsWith('导入失败：')), false);

  // 3) 旧版回退部分成功后 refreshHosts 失败 → 保留部分导入结果并单独报刷新失败
  const calls3 = [];
  const env3 = await buildCloudEnv({
    apiHandler: async (channel, payload) => {
      calls3.push({ channel, payload });
      if (channel === 'hosts:bulkSave') throw new Error('IPC 通道未授权: hosts:bulkSave');
      if (channel === 'hosts:save') {
        if (payload.name === 'cvm-2') throw new Error('磁盘只读');
        return { id: `id-${payload.name}` };
      }
      return {};
    },
    refreshHostsImpl: async () => {
      throw new Error('IPC 通道未授权: hosts:list');
    },
  });
  env3.state.cloudAccounts = [{ id: 'acc-1', vendor: 'tencent', label: '生产', keyId: TENCENT_ID, secretSet: true }];
  env3.state.cloudResults = [
    { name: 'cvm-1', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } },
    { name: 'cvm-2', host: '10.0.0.2', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-2' } },
  ];
  appendCheckedCloudRows(env3.document, env3.els.tbody, env3.cloud, env3.state.cloudResults);
  await env3.cloud.cloudImportSelected();

  assert.equal(calls3.filter((c) => c.channel === 'hosts:save').length, 2, '不得因刷新失败再次重复逐台提交');
  assert.equal(env3.closedModals.length, 0);
  assert.ok(env3.toasts.some((t) => t.type === 'error' && t.msg.includes('部分导入完成：成功 1 台，失败 1 台')));
  assert.ok(env3.toasts.some((t) => t.type === 'error' && t.msg === '刷新主机列表失败：IPC 通道未授权: hosts:list'));
  assert.equal(env3.toasts.some((t) => t.msg.startsWith('导入失败：')), false);

  // 4) 行内「连接」导入成功后 refreshHosts 失败 → 不误报导入失败且不触发连接
  const connected = [];
  const env4 = await buildCloudEnv({
    apiHandler: async (channel, payload) => {
      if (channel === 'hosts:save') return { id: 'h-conn-1', ...payload };
      return {};
    },
    refreshHostsImpl: async () => {
      throw new Error('刷新失败');
    },
    connectHostImpl: (id) => connected.push(id),
  });
  env4.state.cloudAccounts = [{ id: 'acc-1', vendor: 'tencent', label: '生产', keyId: TENCENT_ID, secretSet: true }];
  env4.state.cloudResults = [
    { name: 'cvm-1', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } },
  ];
  env4.cloud.renderCloudRows();
  const connBtn = env4.els.tbody.querySelector('.cloud-connect');
  assert.ok(connBtn, '应渲染行内连接按钮');
  // FakeElement.innerHTML 不解码属性值里的 &quot;，这里还原真实浏览器解码后的 dataset.instance
  connBtn.dataset.instance = env4.cloud.cloudInstanceIdentity(env4.state.cloudResults[0]);
  const clickListeners = connBtn.listeners?.get('click') || [];
  assert.ok(clickListeners.length > 0);
  await clickListeners[0].fn();

  assert.deepEqual(env4.closedModals, ['#modal-cloud']);
  assert.deepEqual(connected, [], '刷新失败时不应继续 connectHost');
  assert.ok(env4.toasts.some((t) => t.type === 'error' && t.msg === '刷新主机列表失败：刷新失败'));
  assert.equal(env4.toasts.some((t) => t.msg.startsWith('导入失败：')), false);
});

test('cloud batch import: 失败后同步云账号复用 refreshCloudAccounts 代次保护，乱序旧回包不得让已删账号 B 重新出现', async () => {
  const accA = { id: 'acc-a', vendor: 'tencent', label: 'A', keyId: TENCENT_ID, secretSet: true };
  const accB = { id: 'acc-b', vendor: 'aliyun', label: 'B', keyId: ALIYUN_ID, secretSet: true };
  const accC = { id: 'acc-c', vendor: 'tencent', label: 'C', keyId: TENCENT_ID, secretSet: true };

  const pendingAccounts = [];
  const env = await buildCloudEnv({
    apiHandler: async (channel) => {
      if (channel === 'hosts:bulkSave') {
        throw new Error('第 1 台主机（cvm-a）：关联的云账号已删除，请刷新云主机列表');
      }
      if (channel === 'cloud:deleteAccount') {
        return { ok: true };
      }
      if (channel === 'cloud:accounts') {
        return new Promise((resolve) => { pendingAccounts.push(resolve); });
      }
      return {};
    },
  });

  env.state.cloudAccounts = [accA, accB, accC];
  env.state.cloudResults = [
    { name: 'cvm-a', host: '10.0.0.1', state: 'RUNNING', cloud: { accountId: 'acc-a', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-a' } },
    { name: 'ecs-b', host: '10.0.0.2', state: 'RUNNING', cloud: { accountId: 'acc-b', provider: 'aliyun', region: 'cn-hangzhou', instanceId: 'ins-b' } },
    { name: 'cvm-c', host: '10.0.0.3', state: 'RUNNING', cloud: { accountId: 'acc-c', provider: 'cvm', region: 'ap-guangzhou', instanceId: 'ins-c' } },
  ];
  env.cloud.renderCloudAccounts();
  appendCheckedCloudRows(env.document, env.els.tbody, env.cloud, env.state.cloudResults);

  // 1) 发起批量导入：后端报 acc-a 已删除，同步发起第 1 个 cloud:accounts（挂起，稍后将晚到返回 [B, C]）
  const importPromise = env.cloud.cloudImportSelected();
  await new Promise((r) => setImmediate(r));
  assert.equal(pendingAccounts.length, 1, '导入失败后应立即发起 cloud:accounts 刷新');

  // 2) 在旧同步回包仍在途时，用户删除账号 B（触发 deleteAccount + 新一代 refreshCloudAccounts，返回 [C]）
  const rowB = env.els.list.querySelector('.cloud-account-row[data-account-id="acc-b"]');
  assert.ok(rowB, '账号 B 行应已渲染');
  const delBtnB = rowB.querySelector('.ca-del');
  const delClick = delBtnB.listeners?.get('click')?.[0]?.fn;
  assert.ok(delClick, '删除按钮应已绑定点击事件');
  const deletePromise = delClick();
  await new Promise((r) => setImmediate(r));
  assert.equal(pendingAccounts.length, 2, '删除账号 B 后应发起新一代 cloud:accounts 刷新');

  // 新回包先到达：只剩 C
  pendingAccounts[1]({ accounts: [accC] });
  await deletePromise;
  assert.deepEqual(env.state.cloudAccounts.map((a) => a.id), ['acc-c']);
  assert.deepEqual(env.state.cloudResults.map((it) => it.cloud.instanceId), ['ins-c']);

  // 3) 此时较早的导入错误同步旧回包（含已删账号 B）才晚到：必须按代次丢弃，绝不得让 B 重新出现
  pendingAccounts[0]({ accounts: [accB, accC] });
  await importPromise;

  assert.deepEqual(
    env.state.cloudAccounts.map((a) => a.id),
    ['acc-c'],
    '乱序旧 cloud:accounts 回包绝不得覆盖更新后的账号列表导致已删账号 B 复活',
  );
  assert.deepEqual(
    env.state.cloudResults.map((it) => it.cloud.instanceId),
    ['ins-c'],
    'cloudResults 也应保持与最新账号列表一致',
  );
  assert.equal(
    env.els.list.querySelector('.cloud-account-row[data-account-id="acc-b"]'),
    null,
    'DOM 中不得重新渲染已删账号 B',
  );
});
