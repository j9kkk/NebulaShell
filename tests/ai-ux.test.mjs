// Focused module tests: fake DOM/IPC/clock, no browser or AI service required.
// Run: node --experimental-vm-modules --test tests/ai-ux.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';
import { webcrypto } from 'node:crypto';
import { renderMarkdownBlocks } from '../src/shared/markdown.js';
import { readAllCss } from './helpers/source-bundle.mjs';
import { MockElement as Element, createMockDocument } from './helpers/ai-mock-dom.mjs';

function makeBubble() {
  const bubble = new Element();
  bubble.dataset.role = 'assistant';
  bubble.dataset.responseState = 'completed';
  bubble.parts = { '.ai-body': new Element(), '.ai-meta': new Element(), '.ai-copy': new Element() };
  bubble.parts['.ai-meta'].textContent = '12:00';
  return bubble;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function setup(handler, { confirm = async () => true, submit = null } = {}) {
  const { doc, $ } = createMockDocument({ trackWrites: false });
  const calls = [], toasts = [], timers = new Map(), cancelledFrames = [], menus = [];
  const copies = [], confirmations = [], submissions = [];
  let timerId = 0;
  const state = {
    settings: { ai: { provider: 'custom', protocol: 'openai', baseUrl: 'https://saved.example/v1', model: 'm1', models: ['m1', 'm2'], apiKeySet: true } },
    aiSelected: [], aiModels: [], sessions: new Map(),
  };
  const context = vm.createContext({
    console, crypto: webcrypto, performance, Date,
    document: doc,
    window: { innerWidth: 1024, innerHeight: 768 },
    CSS: { escape: (x) => x },
    setTimeout: (cb, ms) => { const id = ++timerId; timers.set(id, { cb, ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    cancelAnimationFrame: (id) => cancelledFrames.push(id),
  });
  const core = new vm.SyntheticModule(['$', 'state', 'api', 'toast', 'openModal', 'closeModal', 'copyText', 'askConfirm', 'askPrompt', 'showCtxMenu'], function () {
    this.setExport('$', $); this.setExport('state', state);
    this.setExport('toast', (message, type, opts) => toasts.push({ message, type, opts }));
    // 菜单桩:只记录条目,菜单渲染与键盘行为由 tests/menu-conventions.test.mjs 覆盖。
    this.setExport('showCtxMenu', (x, y, items, opts = {}) => {
      menus.push({ x, y, items, label: opts.label || '', trigger: opts.trigger || null, onClose: opts.onClose || null });
    });
    this.setExport('copyText', async (text) => { copies.push(text); return true; });
    this.setExport('askConfirm', async (message, opts) => { confirmations.push({ message, opts }); return confirm(message, opts, state); });
    this.setExport('askPrompt', async (title, defaultValue = '') => defaultValue);
    this.setExport('openModal', (id) => $(id).classList.remove('hidden'));
    this.setExport('closeModal', (id) => $(id).classList.add('hidden'));
    this.setExport('api', async (channel, payload) => {
      calls.push({ channel, payload });
      if (handler) return handler(channel, payload, state);
      if (channel === 'settings:save') {
        const next = structuredClone(state.settings);
        Object.assign(next.ai, payload.ai);
        if (payload.ai.clearApiKey) next.ai.apiKeySet = false;
        if (payload.ai.apiKey) next.ai.apiKeySet = true;
        delete next.ai.apiKey; delete next.ai.clearApiKey;
        return next;
      }
      return { requestId: payload.requestId };
    });
  }, { context });
  const hosts = new vm.SyntheticModule(['escapeHtml'], function () {
    this.setExport('escapeHtml', (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  }, { context });
  const load = async (path) => new vm.SourceTextModule(await readFile(new URL(path, import.meta.url), 'utf8'), { context });
  const aiThreadStateMod = await load('../src/shared/ai-thread-state.js');
  await aiThreadStateMod.link(() => {});
  await aiThreadStateMod.evaluate();
  aiThreadStateMod.namespace.installAiThreadState(state);
  const markdown = await load('../src/shared/markdown.js');
  const classification = await load('../src/shared/ai-command-blocks.js');
  const presets = await load('../src/shared/ai-presets.js');
  const terminal = new vm.SyntheticModule(['getCommandBlockTarget', 'commandBlockTargetStatus', 'submitCommandBlock'], function () {
    const status = (target, text) => {
      const s = target.session;
      if (state.activeId !== target.sessionId || state.sessions.get(target.sessionId) !== s) return { ok: false, reason: '活动终端已变化' };
      if (s.status !== 'connected' || s.readOnly) return { ok: false, reason: '目标不可写' };
      if (/[\n\t]/.test(text) && !s.bracketed) return { ok: false, reason: '多行或含 TAB 的命令需要 bracketed paste' };
      return { ok: true };
    };
    this.setExport('getCommandBlockTarget', () => {
      const session = state.sessions.get(state.activeId);
      return session ? { ok: true, target: { session, sessionId: state.activeId, label: session.label } } : { ok: false, reason: '当前没有活动终端会话' };
    });
    this.setExport('commandBlockTargetStatus', status);
    this.setExport('submitCommandBlock', async (target, text, opts) => {
      const result = status(target, text);
      if (!result.ok) return result;
      submissions.push({ target, text, opts });
      return submit ? submit(target, text, opts) : { ok: true };
    });
  }, { context });
  const icons = await load('../src/shared/icons.js');
  const menuSpec = await load('../src/shared/menu-spec.js');
  const termText = await load('../src/shared/term-text.js');
  const aiScope = await load('../src/shared/ai-scope.js');
  await aiScope.link(() => {});
  await aiScope.evaluate();
  const targetState = await load('../src/shared/ai-target-state.js');
  await targetState.link((specifier) => ({ './ai-scope.js': aiScope }[specifier] ?? (() => { throw new Error('unexpected import: ' + specifier); })()));
  await targetState.evaluate();
  const contextReasoning = await load('../src/shared/ai-context-reasoning.js');
  // 上下文压缩是新加的共享模块,ai.js 现在会导入它;测试里只做透传,行为由
  // tests/ai-compact.test.mjs 覆盖。它自身只依赖 ai-context-reasoning,
  // 先按同一份实例链接好,避免作为依赖模块参与链接时报 Symbol(kWrap)。
  const compact = await load('../src/shared/ai-compact.js');
  await compact.link((specifier) => ({ './ai-context-reasoning.js': contextReasoning }[specifier] ?? (() => { throw new Error('unexpected import: ' + specifier); })()));
  await compact.evaluate();
  // P1 新增的三个无依赖共享模块：双轨会话模型 / 凭据脱敏镜像 / 斜杠指令模板。
  const threadStore = await load('../src/shared/ai-thread-store.js');
  await threadStore.link(() => {});
  await threadStore.evaluate();
  const aiSecrets = await load('../src/shared/ai-secrets.js');
  await aiSecrets.link(() => {});
  await aiSecrets.evaluate();
  const aiSlash = await load('../src/shared/ai-slash.js');
  await aiSlash.link(() => {});
  await aiSlash.evaluate();
  const interaction = new vm.SyntheticModule(['popupPosition'], function () {
    this.setExport('popupPosition', (anchor, w, h, placement) => ({ left: 0, top: 0, placement: placement || 'bottom' }));
  }, { context });
  // 工具回合另有 tests/ai-agent.test.mjs 覆盖;这里桩成「不可用」,本文件只测普通对话路径。
  // syncComposerScopeCheck 用计数器观察「程序化写草稿后是否重算发送钮可用性」，
  // 真实落定逻辑由 tests/ai-agent.test.mjs 覆盖。
  let composerSyncCalls = 0;
  const agentRun = new vm.SyntheticModule(['agentAvailable', 'agentBinding', 'refreshAgentHostBar', 'runAgentSend', 'syncComposerScopeCheck', 'setAgentRunBridge'], function () {
    this.setExport('agentAvailable', () => false);
    this.setExport('agentBinding', () => ({ session: null }));
    this.setExport('refreshAgentHostBar', () => {});
    this.setExport('runAgentSend', async () => {});
    this.setExport('syncComposerScopeCheck', () => { composerSyncCalls += 1; return 0; });
    this.setExport('setAgentRunBridge', () => {});
  }, { context });
  // 常用命令模块只在「代码块 → 存为常用命令」时被调用:桩成记录器,
  // 真实落盘/去重逻辑由 tests/ai-command-blocks.test.mjs 与 monitor 自身覆盖。
  const snippetsSaved = [];
  const monitor = new vm.SyntheticModule(['addSnippetFromCmd', 'snippetNameFor', 'isSnippetCmd'], function () {
    this.setExport('addSnippetFromCmd', async (cmd) => { snippetsSaved.push(String(cmd)); return true; });
    this.setExport('snippetNameFor', (cmd) => String(cmd).trim().slice(0, 16));
    this.setExport('isSnippetCmd', () => false);
  }, { context });
  const aiLinks = new vm.SyntheticModule(['clearThreadLinks', 'connectedAiHostKeys', 'linksForThread'], function () {
    // 桩:与真实模块同语义地读 state.aiLinks(测试直接往 state.aiLinks 里塞条目)。
    this.setExport('clearThreadLinks', (thread) => {
      if (thread) thread.scope = [];
      return 0;
    });
    this.setExport('connectedAiHostKeys', () => [...(state.aiLinks?.values?.() || [])]
      .filter((l) => l?.status === 'connected')
      .map((l) => l.hostKey || l.hostId)
      .filter(Boolean));
    this.setExport('linksForThread', (thread) => {
      const pool = state.aiLinks;
      if (!pool || !thread?.scope) return [];
      return thread.scope.map((id) => pool.get(id)).filter(Boolean);
    });
  }, { context });
  const overlayPosMod = await load('../src/shared/overlay-position.js');
  await overlayPosMod.link(() => {});
  await overlayPosMod.evaluate();
  const overlayMgrMod = await load('../src/modules/overlay-manager.js');
  await overlayMgrMod.link(() => {});
  await overlayMgrMod.evaluate();
  const popoverMod = await load('../src/modules/popover.js');
  await popoverMod.link((specifier) => ({ '../shared/overlay-position.js': overlayPosMod, './overlay-manager.js': overlayMgrMod }[specifier]));
  await popoverMod.evaluate();
  const { namespace: composerNs, module: composerMod } = await loadVmGraph('src/modules/ai-composer.js', {
    context,
    stubs: {
      './core.js': core,
      './overlay-manager.js': overlayMgrMod,
      '../shared/ai-slash.js': aiSlash,
      '../shared/icons.js': icons,
    },
  });
  const { namespace: ai, module } = await loadVmGraph('src/modules/ai.js', {
    context,
    stubs: {
      './core.js': core,
      './overlay-manager.js': overlayMgrMod,
      './popover.js': popoverMod,
      './hosts.js': hosts,
      '../shared/host-util.js': hosts,
      './snippets.js': monitor,
      './terminal.js': terminal,
      './interaction.js': interaction,
      './ai-composer.js': composerMod,
      './ai-agent-run.js': agentRun,
      './ai-links.js': aiLinks,
      './monitor.js': monitor,
      '../shared/icons.js': icons,
      '../shared/markdown.js': markdown,
      '../shared/ai-command-blocks.js': classification,
      '../shared/ai-presets.js': presets,
      '../shared/term-text.js': termText,
      '../shared/ai-target-state.js': targetState,
      '../shared/ai-context-reasoning.js': contextReasoning,
      '../shared/ai-compact.js': compact,
      '../shared/ai-thread-store.js': threadStore,
      '../shared/ai-secrets.js': aiSecrets,
      '../shared/menu-spec.js': menuSpec,
    },
  });
  ai.syncSelectedModelsFromSettings();
  return { ai, state, $, doc, calls, timers, toasts, cancelledFrames, copies, confirmations, submissions, menus, snippetsSaved, composerSyncCalls: () => composerSyncCalls, composer: composerNs };
}

const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

test('draft endpoint switches discard typed keys and never reuse another endpoint credential', async () => {
  const { ai, $, state } = await setup();
  ai.openAiSettings();
  assert.equal(ai.readAiDraft().useSavedApiKey, true);
  $('#ai-apikey').value = 'typed-for-saved';
  ai.fillPreset('deepseek');
  assert.equal($('#ai-apikey').value, '');
  assert.equal(ai.readAiDraft().useSavedApiKey, false);
  assert.equal(state.settings.ai.baseUrl, 'https://saved.example/v1');
  $('#ai-apikey').value = 'typed-for-deepseek';
  $('#ai-baseurl').value = 'https://another.example/v1';
  assert.equal(ai.readAiDraft().apiKey, ''); // submit-time check also protects programmatic changes
  $('#ai-protocol').value = 'anthropic';
  ai.onAiEndpointChange();
  assert.equal(ai.readAiDraft().useSavedApiKey, false);
  $('#ai-protocol').value = 'openai';
  $('#ai-baseurl').value = ' https://saved.example/v1/// ';
  ai.onAiEndpointChange();
  assert.equal(ai.readAiDraft().useSavedApiKey, true);
});

test('chat snapshots saved settings rather than unsaved draft or mutable message arrays', async () => {
  const { ai, $, state, calls } = await setup();
  ai.openAiSettings();
  ai.fillPreset('deepseek');
  const messages = [{ role: 'user', content: 'original' }];
  const request = ai.aiRequest(messages, null);
  const h = state.aiReq;
  const sent = calls.find((c) => c.channel === 'ai:chat').payload;
  assert.equal(sent.ai.baseUrl, 'https://saved.example/v1');
  assert.equal(sent.ai.model, 'm1');
  assert.equal(h.model, 'm1');
  assert.equal(ai.savedAiModelId(), 'm1');
  assert.equal($('#ai-model-trigger').disabled, true);
  state.settings.ai.model = 'm2';
  messages[0].content = 'mutated';
  assert.equal(sent.messages[0].content, 'original');
  assert.equal(h.model, 'm1');
  ai.aiFinishHolder({ requestId: h.id });
  await request;
});

test('model switch syncs saved controls and following request while leaving active draft alone', async () => {
  const { ai, $, state, calls } = await setup();
  await ai.switchModel('m2');
  assert.equal(state.settings.ai.model, 'm2');
  assert.equal($('#ai-model').value, 'm2');
  assert.equal(ai.savedAiModelId(), 'm2');
  ai.openAiSettings();
  ai.fillPreset('deepseek');
  await ai.switchModel('m1');
  assert.equal($('#ai-model').value, 'deepseek-chat');
  assert.equal(ai.savedAiModelId(), 'm1');
  const request = ai.aiRequest([], null);
  const h = state.aiReq;
  await ai.switchModel('m2');
  assert.equal(state.settings.ai.model, 'm1');
  assert.equal(calls.filter((c) => c.channel === 'settings:save').length, 2);
  ai.aiFinishHolder({ requestId: h.id });
  await request;
  ai.closeAiSettings();
  assert.equal($('#ai-model').value, 'm1');
});

test('failed model switch rolls dropdown back and leaves saved settings unchanged', async () => {
  const { ai, $, state } = await setup(() => { throw new Error('disk failure'); });
  // 新模型菜单不再由测试直接赋值;switchModel 以参数传入,失败回滚经 savedAiModelId 断言
  await assert.rejects(ai.switchModel('m2'), /disk failure/);
  assert.equal(state.settings.ai.model, 'm1');
  assert.equal(ai.savedAiModelId(), 'm1');
  // 回滚后触发钮必须恢复可用(switchModel 的 finally 里 modelSwitchPending=false
  // → renderModelSwitch 重置 disabled;#ai-model-switch 元素已删,旧断言恒真)
  assert.equal($('#ai-model-trigger').disabled, false);
});

test('manual model fallback stays draft-only until save; cancellation restores saved controls', async () => {
  const { ai, $, state, calls } = await setup();
  ai.openAiSettings();
  ai.addManualAiModel(' vendor/manual-model ');
  assert.equal($('#ai-model').value, 'vendor/manual-model');
  assert.equal(ai.savedAiModelId(), 'm1');
  assert.ok(!state.settings.ai.models?.some((m) => m.id === 'vendor/manual-model')); // 未保存前不落 settings
  ai.closeAiSettings();
  assert.equal($('#ai-model').value, 'm1');
  ai.openAiSettings();
  ai.addManualAiModel('vendor/manual-model');
  await ai.saveAiSettings();
  assert.equal(state.settings.ai.model, 'vendor/manual-model');
  assert.equal(ai.savedAiModelId(), 'vendor/manual-model');
  assert.ok(calls.at(-1).payload.ai.models.some((m) => m.id === 'vendor/manual-model'));
});

test('removing an enabled model falls back active to first remaining; empty list allowed', async () => {
  const { ai, state, $ } = await setup();
  ai.openAiSettings();
  ai.addManualAiModel('m-a');
  assert.equal($('#ai-model').value, 'm-a'); // 新添加的模型即生效
  // chip ✕ 的删除路径:applySelectedModels 过滤掉目标后生效模型自动回退
  ai.applySelectedModels(state.aiSelected.filter((m) => m.id !== 'm-a'));
  assert.equal($('#ai-model').value, 'm1'); // 落到剩余第一个,不留"列表外仍被使用"的模型
  ai.applySelectedModels([]);
  assert.equal($('#ai-model').value, ''); // 全部移除等同勾选弹框全取消,由空态提示引导重建
});

test('empty model list keeps trigger clickable with config CTA; send is blocked and opens AI settings', async () => {
  const { ai, state, $, toasts, calls } = await setup();
  ai.syncSelectedModelsFromSettings();
  ai.applySelectedModels([]); // 清到 0 模型(空列表是合法态)
  await ai.saveAiSettings();
  const trigger = $('#ai-model-trigger');
  assert.equal(trigger.disabled, false, '0 模型不禁用:点击语义是去配置');
  assert.equal($('#ai-model-name').textContent, '未启用模型，点击配置');
  assert.equal(trigger.title, '配置 AI 模型');
  assert.equal(trigger.classList.contains('ai-model-unset'), true);

  // aiSend 前置守卫:不发请求、提示后打开 AI 设置弹窗
  const n = calls.filter((c) => c.channel === 'ai:chat').length;
  await ai.aiSend('你好');
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, n);
  assert.equal(toasts.some((t) => /请先配置/.test(t.message)), true);
  assert.equal($('#modal-settings').classList.contains('hidden'), false);
});

test('configured model restores trigger title and clears unset state', async () => {
  const { ai, state, $ } = await setup();
  ai.syncSelectedModelsFromSettings();
  const trigger = $('#ai-model-trigger');
  assert.equal(trigger.classList.contains('ai-model-unset'), false);
  assert.equal(trigger.title, '切换模型');
  assert.equal($('#ai-model-name').textContent, 'm1');
  assert.equal(trigger.disabled, false);
});

test('openModelMenu and openAiDrawer enforce mutual exclusivity via overlay-manager', async () => {
  const { ai, $ } = await setup();
  ai.syncSelectedModelsFromSettings();

  const modelMenu = $('#ai-model-menu');
  const modeMenu = $('#ai-mode-menu');
  const drawer = $('#ai-drawer');

  modelMenu.classList.add('hidden');
  modeMenu.classList.add('hidden');
  drawer.classList.add('hidden');

  // Mode menu is open, then openModelMenu is called
  modeMenu.classList.remove('hidden');
  assert.equal(modeMenu.classList.contains('hidden'), false);

  ai.openModelMenu();
  assert.equal(modelMenu.classList.contains('hidden'), false, 'model menu opened');
  assert.equal(modeMenu.classList.contains('hidden'), true, 'mode menu hidden when model menu opens');

  // Opening AI drawer automatically closes open model menu (same floating group)
  ai.openAiDrawer();
  assert.equal(drawer.classList.contains('hidden'), false, 'ai drawer opened');
  assert.equal(modelMenu.classList.contains('hidden'), true, 'model menu hidden when drawer opens');
});

test('endpoint change save without new key emits clearApiKey; freshly typed key replaces it', async () => {
  const { ai, $, calls } = await setup();
  ai.openAiSettings(); ai.fillPreset('deepseek');
  await ai.saveAiSettings();
  assert.equal(calls.at(-1).payload.ai.clearApiKey, true);
  ai.openAiSettings();
  $('#ai-apikey').value = 'replacement';
  await ai.saveAiSettings();
  assert.equal(calls.at(-1).payload.ai.apiKey, 'replacement');
  assert.equal(calls.at(-1).payload.ai.clearApiKey, undefined);
});

test('stop preserves last unpainted Markdown delta, cancels timer/RAF, and ignores late completion', async () => {
  const { ai, state, calls, timers, cancelledFrames } = await setup();
  const bubble = makeBubble();
  bubble.dataset.pending = '1'; bubble.parts['.ai-body'].textContent = '正在思考…';
  const copy = bubble.parts['.ai-copy'];
  const request = ai.aiRequest([], bubble);
  const old = state.aiReq;
  old.acc = '**partial**'; old.raf = 77;
  assert.equal(ai.stopAiGeneration(), true);
  assert.equal(state.aiReq, null);
  assert.equal(timers.size, 0);
  assert.deepEqual(cancelledFrames, [77]);
  assert.equal(bubble.__raw, '**partial**');
  assert.match(bubble.parts['.ai-body'].innerHTML, /<strong>partial<\/strong>/);
  assert.equal(bubble.parts['.ai-copy'], copy);
  assert.equal(state.aiHistory.length, 1);
  assert.equal((await request).aborted, true);
  assert.ok(calls.some((c) => c.channel === 'ai:abort' && c.payload.requestId === old.id));
  const nextRequest = ai.aiRequest([], null);
  const next = state.aiReq;
  assert.equal(ai.aiTouchRequest(old.id), false);
  ai.aiFinishHolder({ requestId: old.id });
  assert.equal(state.aiReq, next);
  ai.aiFinishHolder({ requestId: next.id });
  await nextRequest;
});

test('stop before first token removes pending placeholder and shows an explicit stopped state', async () => {
  const { ai, state, $ } = await setup();
  const bubble = makeBubble();
  bubble.dataset.pending = '1'; bubble.parts['.ai-body'].textContent = '正在思考…';
  const request = ai.aiRequest([], bubble);
  ai.stopAiGeneration();
  assert.equal((await request).aborted, true);
  assert.equal(bubble.parts['.ai-body'].textContent, '（已停止生成）');
  assert.equal(bubble.dataset.pending, undefined);
  assert.equal(state.aiHistory.length, 0);
  assert.equal($('#ai-send').disabled, false);
  assert.equal($('#ai-send').classList.contains('stop'), false); // 单按钮双状态:停止后回到发送态
});

test('stop before IPC registration retries abort after chat acknowledgment', async () => {
  const acknowledgment = deferred();
  const { ai, state, calls } = await setup((channel) => channel === 'ai:chat' ? acknowledgment.promise : null);
  const request = ai.aiRequest([], null);
  const id = state.aiReq.id;
  ai.stopAiGeneration(); await request;
  assert.equal(calls.filter((c) => c.channel === 'ai:abort').length, 1);
  acknowledgment.resolve({ requestId: id });
  await flush();
  assert.equal(calls.filter((c) => c.channel === 'ai:abort' && c.payload.requestId === id).length, 2);
});

test('idle watchdog resets for active request and times out with partial content intact', async () => {
  const { ai, state, calls, timers } = await setup();
  const bubble = makeBubble();
  const request = ai.aiRequest([], bubble);
  const h = state.aiReq;
  const initial = h.idleTimer;
  h.acc = 'partial';
  assert.equal(ai.aiTouchRequest(h.id), true);
  assert.equal(timers.has(initial), false);
  // 超时可配:缺键 → 默认 180 秒;前端看门狗再留 15 秒宽限
  assert.equal(ai.aiTimeoutSec(), 180);
  assert.equal(timers.get(h.idleTimer).ms, 195_000);
  timers.get(h.idleTimer).cb();
  const result = await request;
  assert.match(result.error, /超时/);
  assert.match(bubble.__raw, /partial/);
  assert.match(bubble.__raw, /超时/);
  assert.equal(state.aiReq, null);
  assert.equal(timers.size, 0);
  assert.ok(calls.some((c) => c.channel === 'ai:abort' && c.payload.requestId === h.id));
});

test('idle watchdog follows saved seconds, snapshots per request, and ignores unsaved drafts', async () => {
  const { ai, $, state, timers } = await setup();
  state.settings.ai.requestTimeoutSec = 300;
  const request = ai.aiRequest([], makeBubble());
  const h = state.aiReq;
  assert.equal(timers.get(h.idleTimer).ms, 315_000);
  // 请求进行中改设置:这条请求保留自己的快照
  state.settings.ai.requestTimeoutSec = 60;
  ai.aiTouchRequest(h.id);
  assert.equal(timers.get(h.idleTimer).ms, 75_000);
  ai.stopAiGeneration();
  await request;
  // 草稿不生效:表单填了但没保存,计时仍按已保存值
  ai.openAiSettings();
  $('#ai-timeout').value = '600';
  assert.equal(ai.aiTimeoutSec(), 60);
});

test('timeout seconds are clamped to 30-900 and the message reports the configured value', async () => {
  const { ai, state, timers } = await setup();
  for (const [input, want] of [[5, 30], [900, 900], [5000, 900], [undefined, 180], ['abc', 180]]) {
    state.settings.ai.requestTimeoutSec = input;
    assert.equal(ai.aiTimeoutSec(), want, String(input));
  }
  state.settings.ai.requestTimeoutSec = 90;
  const request = ai.aiRequest([], makeBubble());
  const h = state.aiReq;
  timers.get(h.idleTimer).cb();
  const result = await request;
  assert.match(result.error, /90 秒未收到内容/);
});

test('saving AI settings persists the timeout and refuses out-of-range input', async () => {
  const { ai, $, calls, toasts } = await setup();
  ai.openAiSettings();
  $('#ai-timeout').value = '240';
  await ai.saveAiSettings();
  const saved = calls.filter((c) => c.channel === 'settings:save').pop();
  assert.equal(saved.payload.ai.requestTimeoutSec, 240);

  const before = calls.filter((c) => c.channel === 'settings:save').length;
  $('#ai-timeout').value = '10';
  await ai.saveAiSettings();
  assert.equal(calls.filter((c) => c.channel === 'settings:save').length, before);
  assert.ok(toasts.some((t) => /整数秒/.test(t.message)));
});

test('saving AI settings persists defaultExecMode and new threads inherit it', async () => {
  const { ai, $, calls, state } = await setup();
  ai.openAiSettings();
  assert.equal($('#ai-default-exec-mode').value, 'auto', '未配置时表单默认填 auto');
  $('#ai-default-exec-mode').value = 'manual';
  await ai.saveAiSettings();
  const saved = calls.filter((c) => c.channel === 'settings:save').pop();
  assert.equal(saved.payload.ai.defaultExecMode, 'manual');
  assert.equal(state.settings.ai.defaultExecMode, 'manual', '保存后内存 settings 同步更新');
  const th = ai.createAiThread({ title: '继承默认档位' });
  assert.equal(th.execMode, 'manual', '新建会话继承 settings.ai.defaultExecMode');
  // 草稿选择未保存不影响新建会话
  ai.openAiSettings();
  $('#ai-default-exec-mode').value = 'full';
  assert.equal(ai.createAiThread({ title: '草稿不生效' }).execMode, 'manual');
  // 非法值保存前归一为 auto
  ai.openAiSettings();
  $('#ai-default-exec-mode').value = 'bogus';
  await ai.saveAiSettings();
  const saved2 = calls.filter((c) => c.channel === 'settings:save').pop();
  assert.equal(saved2.payload.ai.defaultExecMode, 'auto');
  assert.equal(ai.createAiThread({ title: '非法回落' }).execMode, 'auto');
});

test('new and cleared AI threads inherit settings.ai.defaultExecMode (缺省 auto)', async () => {
  const { ai, state } = await setup();
  const t0 = ai.ensureDefaultAiThread();
  assert.equal(t0.execMode, 'auto', '未配置 defaultExecMode → 默认 auto');
  t0.execMode = 'full';
  t0.autoAcked = true;
  t0.allowlist = [{ pattern: 'x' }];
  ai.clearCurrentAiThread();
  assert.equal(t0.execMode, 'auto', '清空即新任务 → 恢复默认 auto');
  assert.equal(t0.autoAcked, false);
  assert.equal(t0.allowlist.length, 0);

  state.settings.ai.defaultExecMode = 'manual';
  const t1 = ai.createAiThread({ title: 'manual-default' });
  assert.equal(t1.execMode, 'manual');
  t1.execMode = 'full';
  ai.clearCurrentAiThread();
  assert.equal(t1.execMode, 'manual', '清空恢复全局默认 manual');

  state.settings.ai.defaultExecMode = 'full';
  const t2 = ai.createAiThread({ title: 'full-default' });
  assert.equal(t2.execMode, 'full');
  state.settings.ai.defaultExecMode = 'unknown';
  const t3 = ai.createAiThread({ title: 'unknown-default' });
  assert.equal(t3.execMode, 'auto', '未知值回落 auto');
  // 底栏单会话临时切换仍直接改写当前线程
  t3.execMode = 'manual';
  assert.equal(t3.execMode, 'manual');
});

test('test response does not contaminate assistant conversation history and usage stays available', async () => {
  const { ai, state } = await setup();
  ai.openAiSettings();
  const request = ai.aiRequest([{ role: 'user', content: 'test' }], null, ai.readAiDraft());
  const h = state.aiReq; h.acc = 'OK';
  const usage = { promptTokens: 5, completionTokens: 1 };
  ai.aiFinishHolder({ requestId: h.id, usage, elapsedMs: 25 });
  const result = await request;
  assert.equal(state.aiHistory.length, 0);
  assert.equal(result.usage, usage);
  assert.equal(result.elapsedMs, 25);
});

test('IPC failure releases pending state and surfaces error using the existing body chain', async () => {
  const { ai, state, timers } = await setup(() => { throw new Error('not configured'); });
  const bubble = makeBubble();
  bubble.dataset.pending = '1'; bubble.parts['.ai-body'].textContent = '正在思考…';
  const result = await ai.aiRequest([], bubble);
  assert.equal(result.error, 'not configured');
  assert.equal(state.aiReq, null);
  assert.equal(timers.size, 0);
  assert.match(bubble.__raw, /not configured/);
  assert.equal(bubble.dataset.pending, undefined);
});

test('model discovery response from a previous endpoint cannot overwrite new draft or unlock its fetch', async () => {
  const old = deferred(), fresh = deferred();
  let fetchCount = 0;
  const { ai, $, state } = await setup((channel) => channel === 'ai:models' ? (++fetchCount === 1 ? old.promise : fresh.promise) : null);
  ai.openAiSettings();
  const first = ai.fetchAiModels();
  $('#ai-baseurl').value = 'https://other.example/v1';
  ai.onAiEndpointChange();
  $('#ai-apikey').value = 'fresh-key';
  assert.equal($('#btn-ai-fetch-models').disabled, false);
  const second = ai.fetchAiModels();
  old.resolve([{ id: 'stale-model' }]); await first;
  assert.ok(!state.aiModels.some((m) => m.id === 'stale-model'));
  assert.equal($('#btn-ai-fetch-models').disabled, true);
  ai.closeAiSettings();
  fresh.resolve([{ id: 'closed-model' }]); await second;
  assert.ok(!state.aiModels.some((m) => m.id === 'closed-model'));
});

test('model fetch button enters a loading state and always leaves it', async () => {
  const pending = [deferred(), deferred(), deferred()];
  let fetchCount = 0;
  const { ai, $ } = await setup((channel) => channel === 'ai:models' ? pending[fetchCount++].promise : null);
  const btn = $('#btn-ai-fetch-models');
  ai.openAiSettings();

  // 1) 请求发出即进入执行态
  const first = ai.fetchAiModels();
  assert.equal(btn.disabled, true);
  assert.equal(btn.classList.contains('is-loading'), true);
  assert.equal(btn.getAttribute('aria-busy'), 'true');
  pending[0].resolve([{ id: 'model-a' }]);
  await first;
  assert.equal(btn.disabled, false);
  assert.equal(btn.classList.contains('is-loading'), false);
  assert.equal(btn.getAttribute('aria-busy'), null);

  // 2) 在途切端点:立刻复位,旧请求返回后不得把旋转态带回来
  const second = ai.fetchAiModels();
  assert.equal(btn.classList.contains('is-loading'), true);
  $('#ai-baseurl').value = 'https://other.example/v1';
  ai.onAiEndpointChange();
  assert.equal(btn.disabled, false);
  assert.equal(btn.classList.contains('is-loading'), false);
  assert.equal(btn.getAttribute('aria-busy'), null);
  pending[1].resolve([{ id: 'stale-model' }]);
  await second;
  assert.equal(btn.classList.contains('is-loading'), false);
  assert.equal(btn.getAttribute('aria-busy'), null);

  // 3) 在途关弹窗:同样立刻复位且不被旧请求回写
  $('#ai-apikey').value = 'fresh-key';
  const third = ai.fetchAiModels();
  assert.equal(btn.classList.contains('is-loading'), true);
  ai.closeAiSettings();
  assert.equal(btn.disabled, false);
  assert.equal(btn.classList.contains('is-loading'), false);
  assert.equal(btn.getAttribute('aria-busy'), null);
  pending[2].resolve([{ id: 'closed-model' }]);
  await third;
  assert.equal(btn.classList.contains('is-loading'), false);
  assert.equal(btn.getAttribute('aria-busy'), null);
});

test('model config modal fills mappings from the unsaved protocol draft', async () => {
  const { ai, $, state } = await setup();
  state.settings.ai = {
    provider: 'custom', protocol: 'openai', baseUrl: 'https://saved.example/v1',
    model: 'my-sonnet-4', models: ['my-sonnet-4'], apiKeySet: true,
  };
  ai.openAiSettings();
  // 协议下拉已切到 anthropic,但用户还没点保存:补映射必须按草稿走 thinking 预算
  $('#ai-protocol').value = 'anthropic';
  ai.openModelConfigModal('my-sonnet-4');
  ai.addEditingReasoningLevel('xhigh');
  ai.saveModelConfigModal();
  const saved = state.aiSelected.find((m) => m.id === 'my-sonnet-4');
  assert.ok(saved, '模型应已落盘');
  // vm 内创建的对象跨 realm,比较前先转成同 realm 的纯数据
  const mapped = JSON.parse(JSON.stringify(saved.reasoning.mapping.xhigh));
  assert.deepEqual(mapped, { thinking: { type: 'enabled', budget_tokens: 24576 } });
  assert.equal(mapped.reasoning_effort, undefined);
});

test('terminal noise and untrusted Markdown rendering remain unchanged', async () => {
  const { ai } = await setup();
  assert.equal(ai.stripTerminalNoise('\x1b[31merror\x1b[0m\x1b]0;title\x07\nnext'), 'error\nnext');
  const bubble = makeBubble();
  ai.setAiBody(bubble, '**bold** <script>alert(1)</script>');
  assert.match(bubble.parts['.ai-body'].innerHTML, /<strong>bold<\/strong>/);
  assert.match(bubble.parts['.ai-body'].innerHTML, /&lt;script&gt;/);
  assert.equal(bubble.__raw, '**bold** <script>alert(1)</script>');
});

function connectedTarget(state, id = 's1') {
  const session = { label: `测试主机 ${id}`, status: 'connected', bracketed: true };
  state.sessions.set(id, session);
  state.activeId = id;
  return session;
}

test('each code block has isolated copy data and only explicit shell blocks have execution controls', async () => {
  const { ai, state, copies } = await setup();
  connectedTarget(state);
  const bubble = makeBubble();
  ai.setAiBody(bubble, '```bash\nprintf "<script>"\n```\n```python\nprint(1)\n```\n```\nwhoami\n```');
  const html = bubble.parts['.ai-body'].innerHTML;
  assert.equal((html.match(/data-ai-code-action="copy"/g) || []).length, 3);
  assert.equal((html.match(/data-ai-code-action="execute"/g) || []).length, 1);
  assert.match(html, /&lt;script&gt;/);
  await ai.handleAiCodeAction(bubble, 1, 'copy');
  await ai.handleAiCodeAction(bubble, 0, 'copy');
  assert.deepEqual(copies, ['print(1)', 'printf "<script>"']);
});

test('programmatic user prompts can copy blocks but cannot execute them', async () => {
  const { ai, state, submissions, copies } = await setup();
  connectedTarget(state);
  const bubble = makeBubble(); bubble.dataset.role = 'user';
  ai.setAiBody(bubble, '```bash\nwhoami\n```', { md: true });
  assert.doesNotMatch(bubble.parts['.ai-body'].innerHTML, /data-ai-code-action="execute"/);
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  await ai.handleAiCodeAction(bubble, 0, 'copy');
  assert.equal(submissions.length, 0);
  assert.deepEqual(copies, ['whoami']);
});

test('ordinary single line commands execute without confirmation on the target active at click', async () => {
  const { ai, state, confirmations, submissions, toasts } = await setup();
  connectedTarget(state, 's1');
  const bubble = makeBubble(); ai.setAiBody(bubble, '```sh\npwd\n```');
  connectedTarget(state, 's2');
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 0);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].target.sessionId, 's2');
  assert.equal(submissions[0].text, 'pwd');
  assert.equal(submissions[0].opts.execute, true);
  assert.match(toasts.at(-1).message, /已发送到.*s2/);
  assert.doesNotMatch(toasts.at(-1).message, /执行成功/);
});

test('Docker Go templates and Shell variables copy, execute and fill verbatim without placeholder confirmation', async () => {
  const { ai, state, confirmations, submissions, copies } = await setup();
  connectedTarget(state);
  for (const text of [
    String.raw`docker ps --format 'table {{.Names}}\t{{.ID}}\t{{.Ports}}'`,
    `docker inspect --format '{{json .Config}}' container`,
    `kubectl get pods -o go-template='{{range .items}}{{.metadata.name}}{{end}}'`,
    'ssh "$YOUR_HOST"', 'echo "${YOUR_HOST:-localhost}"',
  ]) {
    const bubble = makeBubble(); ai.setAiBody(bubble, '```bash\n' + text + '\n```');
    const html = bubble.parts['.ai-body'].innerHTML;
    assert.doesNotMatch(html, /class="ai-code-warning"/);
    assert.doesNotMatch(html, /data-ai-code-action="execute"[^>]* disabled/);
    await ai.handleAiCodeAction(bubble, 0, 'copy');
    await ai.handleAiCodeAction(bubble, 0, 'execute');
    await ai.handleAiCodeAction(bubble, 0, 'insert');
    assert.equal(copies.at(-1), text);
    assert.equal(submissions.at(-2).text, text); assert.equal(submissions.at(-2).opts.execute, true);
    assert.equal(submissions.at(-1).text, text); assert.equal(submissions.at(-1).opts.execute, false);
  }
  assert.equal(confirmations.length, 0);
});

test('suspected parameters stay enabled with an escaped explanation, and cancellation sends nothing', async () => {
  const { ai, state, confirmations, submissions } = await setup(null, { confirm: async () => false });
  connectedTarget(state);
  const bubble = makeBubble(); ai.setAiBody(bubble, '```bash\nssh <HOST>\n```');
  const html = bubble.parts['.ai-body'].innerHTML;
  assert.match(html, /class="ai-code-warning"/);
  assert.match(html, /疑似示例参数「&lt;HOST&gt;」/);
  assert.match(html, /需要用户填写的示例参数/);
  assert.match(html, /仅填入终端修改/);
  assert.doesNotMatch(html, /data-ai-code-action="(?:execute|insert)"[^>]* disabled/);
  assert.doesNotMatch(html, /<HOST>/);
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0].message, /疑似示例参数「<HOST>」/);
  assert.match(confirmations[0].message, /目标：测试主机 s1/);
  assert.ok(confirmations[0].message.includes('ssh <HOST>'));
  assert.equal(confirmations[0].opts.defaultFocus, 'cancel');
  assert.equal(submissions.length, 0); assert.equal(bubble.__codeActionPending, false);
});

test('accepting a suspected-parameter warning sends the unchanged block once', async () => {
  const { ai, state, confirmations, submissions } = await setup();
  connectedTarget(state);
  const bubble = makeBubble(); const text = 'ssh YOUR_HOST';
  ai.setAiBody(bubble, '```bash\n' + text + '\n```');
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0].message, /疑似示例参数「YOUR_HOST」/);
  assert.equal(submissions.length, 1); assert.equal(submissions[0].text, text);
  assert.equal(submissions[0].opts.execute, true);
});

test('suspected parameters can be copied or filled for editing without confirmation or automatic replacement', async () => {
  const { ai, state, confirmations, submissions, copies } = await setup(null, { confirm: async () => false });
  connectedTarget(state);
  const bubble = makeBubble(); const text = 'ssh {{YOUR_HOST}}';
  ai.setAiBody(bubble, '```bash\n' + text + '\n```');
  await ai.handleAiCodeAction(bubble, 0, 'copy');
  await ai.handleAiCodeAction(bubble, 0, 'insert');
  assert.equal(confirmations.length, 0); assert.deepEqual(copies, [text]);
  assert.equal(submissions.length, 1); assert.equal(submissions[0].text, text);
  assert.equal(submissions[0].opts.execute, false);
});

test('multiline, risk and parameter warnings share one confirmation', async () => {
  const { ai, state, confirmations, submissions } = await setup();
  connectedTarget(state);
  const text = 'rm -rf <YOUR_PATH>\nprintf "%s" YOUR_HOST';
  const bubble = makeBubble(); ai.setAiBody(bubble, '```bash\n' + text + '\n```');
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0].message, /2 行/);
  assert.match(confirmations[0].message, /递归删除/);
  assert.match(confirmations[0].message, /疑似示例参数「<YOUR_PATH>」/);
  assert.match(confirmations[0].message, /疑似示例参数「YOUR_HOST」/);
  assert.ok(confirmations[0].message.includes(text));
  assert.equal(submissions.length, 1); assert.equal(submissions[0].text, text);
});

test('content warnings never bypass reply, structural or terminal protections', async () => {
  const { ai, state, confirmations, submissions } = await setup();
  const session = connectedTarget(state); const bubble = makeBubble();
  for (const responseState of ['pending', 'streaming', 'aborted', 'failed', 'incomplete']) {
    bubble.dataset.responseState = responseState;
    ai.setAiBody(bubble, '```bash\nssh YOUR_HOST\n```');
    await ai.handleAiCodeAction(bubble, 0, 'execute'); await ai.handleAiCodeAction(bubble, 0, 'insert');
  }
  bubble.dataset.responseState = 'completed';
  for (const markdown of ['```bash\nssh YOUR_HOST', '```bash\n$ ssh YOUR_HOST\n```', '```bash\nssh YOUR_HOST\x1b[31m\n```', '```python\nprint("YOUR_HOST")\n```']) {
    ai.setAiBody(bubble, markdown);
    await ai.handleAiCodeAction(bubble, 0, 'execute'); await ai.handleAiCodeAction(bubble, 0, 'insert');
  }
  ai.setAiBody(bubble, '```bash\nssh YOUR_HOST\n```'); session.readOnly = true;
  await ai.handleAiCodeAction(bubble, 0, 'execute'); await ai.handleAiCodeAction(bubble, 0, 'insert');
  session.readOnly = false; session.bracketed = false;
  ai.setAiBody(bubble, '```bash\nssh YOUR_HOST\npwd\n```');
  await ai.handleAiCodeAction(bubble, 0, 'execute'); await ai.handleAiCodeAction(bubble, 0, 'insert');
  assert.equal(confirmations.length, 0); assert.equal(submissions.length, 0);
});

test('parameter warning confirmations retain target identity and prevent duplicate clicks', async () => {
  const decision = deferred();
  const { ai, state, submissions, confirmations } = await setup(null, { confirm: () => decision.promise });
  connectedTarget(state, 's1'); const bubble = makeBubble();
  ai.setAiBody(bubble, '```bash\nssh YOUR_HOST\n```');
  const action = ai.handleAiCodeAction(bubble, 0, 'execute');
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  await ai.handleAiCodeAction(bubble, 0, 'insert');
  assert.equal(confirmations.length, 1);
  connectedTarget(state, 's2'); decision.resolve(true); await action;
  assert.equal(submissions.length, 0); assert.equal(bubble.__codeActionPending, false);
});

test('refresh preserves warning tooltips but gives terminal blocking reasons precedence', async () => {
  const { ai, state } = await setup(); const session = connectedTarget(state);
  const bubble = makeBubble(); ai.setAiBody(bubble, '```bash\nssh <HOST>\n```');
  const blockElement = { dataset: { codeIndex: '0' } };
  const buttons = ['execute', 'insert'].map(action => ({ dataset: { aiCodeAction: action }, closest: () => blockElement }));
  bubble.querySelectorAll = () => buttons;
  ai.refreshAiCodeActions(bubble);
  for (const button of buttons) { assert.equal(button.disabled, false); assert.match(button.title, /疑似示例参数「<HOST>」/); }
  assert.match(buttons[0].title, /^执行到：/); assert.match(buttons[1].title, /^填入到：/);
  session.readOnly = true; ai.refreshAiCodeActions(bubble);
  for (const button of buttons) { assert.equal(button.disabled, true); assert.equal(button.title, '目标不可写'); }
});

test('multiline confirmation previews exact content, defaults to cancel and cancellation sends nothing', async () => {
  const { ai, state, confirmations, submissions } = await setup(null, { confirm: async () => false });
  connectedTarget(state);
  const bubble = makeBubble();
  const text = "cat > config.json <<'EOF'\n{\n  \"enabled\": true\n}\nEOF";
  ai.setAiBody(bubble, `\`\`\`bash\n${text}\n\`\`\``);
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 1);
  assert.ok(confirmations[0].message.includes(text));
  assert.match(confirmations[0].message, /5 行/);
  assert.equal(confirmations[0].opts.defaultFocus, 'cancel');
  assert.equal(submissions.length, 0);
  assert.equal(bubble.__codeActionPending, false);
});

test('multiline acceptance submits the original CRLF block in one operation', async () => {
  const { ai, state, submissions } = await setup();
  connectedTarget(state);
  const bubble = makeBubble();
  ai.setAiBody(bubble, '```bash\r\n  cd /tmp &&\r\n  pwd\r\n```');
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].text, '  cd /tmp &&\r\n  pwd');
});

test('dangerous single line commands require risk confirmation, while insert never appends Enter', async () => {
  const { ai, state, confirmations, submissions } = await setup();
  connectedTarget(state);
  const bubble = makeBubble(); ai.setAiBody(bubble, '```bash\nrm -rf /tmp/test-only\n```');
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.match(confirmations[0].message, /递归删除/);
  await ai.handleAiCodeAction(bubble, 0, 'insert');
  assert.equal(confirmations.length, 1);
  assert.equal(submissions[1].opts.execute, false);
});

test('streaming, partial, failed and interrupted replies remain copy-only', async () => {
  const { ai, state, copies, submissions } = await setup();
  connectedTarget(state);
  for (const result of ['pending', 'streaming', 'aborted', 'failed', 'incomplete']) {
    const bubble = makeBubble(); bubble.dataset.responseState = result;
    ai.setAiBody(bubble, '```bash\npwd\n```');
    assert.match(bubble.parts['.ai-body'].innerHTML, /data-ai-code-action="execute"[^>]* disabled/);
    await ai.handleAiCodeAction(bubble, 0, 'execute');
    await ai.handleAiCodeAction(bubble, 0, 'copy');
  }
  assert.equal(submissions.length, 0);
  assert.equal(copies.length, 5);
});

test('finish states distinguish stop, EOF, abort and errors independently of streaming CSS', async () => {
  const { ai, state } = await setup(); connectedTarget(state);
  for (const [finishReason, failed, expected] of [['stop', '', 'completed'], ['end', '', 'incomplete'], ['length', '', 'incomplete'], ['content_filter', '', 'incomplete'], ['max_tokens', '', 'incomplete'], ['stop_sequence', '', 'incomplete'], ['aborted', '', 'aborted'], ['stop', 'network error', 'failed']]) {
    const bubble = makeBubble();
    const request = ai.aiRequest([], bubble);
    const h = state.aiReq; h.acc = '```bash\npwd\n```'; h.failed = failed;
    if (failed) ai.setAiBody(bubble, h.acc + '\n⚠️ ' + failed);
    ai.aiFinishHolder({ requestId: h.id, finishReason });
    await request;
    assert.equal(bubble.dataset.responseState, expected);
    assert.equal(bubble.classList.contains('streaming'), false);
    const html = bubble.parts['.ai-body'].innerHTML;
    assert.equal(/data-ai-code-action="execute"[^>]* disabled/.test(html), expected !== 'completed');
  }
});

test('ineligible blocks, no target, readonly and multiline without paste mode never submit', async () => {
  const { ai, state, submissions } = await setup();
  const bubble = makeBubble();
  for (const markdown of ['```bash\npwd', '```bash\n$ pwd\n```', '```python\nprint(1)\n```']) {
    connectedTarget(state);
    ai.setAiBody(bubble, markdown);
    await ai.handleAiCodeAction(bubble, 0, 'execute');
  }
  state.activeId = null;
  ai.setAiBody(bubble, '```bash\npwd\n```');
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  const session = connectedTarget(state); session.readOnly = true;
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  session.readOnly = false; session.bracketed = false;
  for (const text of ['pwd\nwhoami', "printf '<%s>\\n' 'left\tright'"]) {
    ai.setAiBody(bubble, '```bash\n' + text + '\n```');
    await ai.handleAiCodeAction(bubble, 0, 'execute');
    await ai.handleAiCodeAction(bubble, 0, 'insert');
  }
  assert.equal(submissions.length, 0);
});

test('confirmation prevents duplicate submissions and never retargets after focus changes', async () => {
  const decision = deferred();
  const { ai, state, submissions, confirmations } = await setup(null, { confirm: () => decision.promise });
  connectedTarget(state);
  const bubble = makeBubble(); ai.setAiBody(bubble, '```bash\npwd\nwhoami\n```');
  const action = ai.handleAiCodeAction(bubble, 0, 'execute');
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 1);
  connectedTarget(state, 's2');
  decision.resolve(true); await action;
  assert.equal(submissions.length, 0);
  assert.equal(bubble.__codeActionPending, false);
});

test('replaced reply or removed bubble during confirmation cannot send stale commands', async () => {
  for (const mutation of ['replace', 'remove']) {
    const decision = deferred();
    const { ai, state, submissions } = await setup(null, { confirm: () => decision.promise });
    connectedTarget(state);
    const bubble = makeBubble(); ai.setAiBody(bubble, '```bash\npwd\nwhoami\n```');
    const action = ai.handleAiCodeAction(bubble, 0, 'execute');
    if (mutation === 'replace') ai.setAiBody(bubble, '```bash\necho changed\n```');
    else bubble.isConnected = false;
    decision.resolve(true); await action;
    assert.equal(submissions.length, 0);
  }
});

test('submission errors restore controls and do not claim success', async () => {
  const { ai, state, toasts } = await setup(null, { submit: async () => { throw new Error('IPC unavailable'); } });
  connectedTarget(state);
  const bubble = makeBubble(); ai.setAiBody(bubble, '```bash\npwd\n```');
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(bubble.__codeActionPending, false);
  assert.equal(toasts.at(-1).type, 'error');
  assert.match(toasts.at(-1).message, /IPC unavailable/);
});

test('token counts format with K/M units below rounding', async () => {
  const { ai } = await setup();
  assert.equal(ai.formatTokenCount(318), '318');
  assert.equal(ai.formatTokenCount(999), '999');
  assert.equal(ai.formatTokenCount(1000), '1K');
  assert.equal(ai.formatTokenCount(8653), '9K');
  // 999999 四舍五入后是 1000K,应进位成 1M(不显示"一千千")
  assert.equal(ai.formatTokenCount(999999), '1M');
  assert.equal(ai.formatTokenCount(1000000), '1M');
  assert.equal(ai.formatTokenCount(2500000), '3M');
});

test('setAiMeta renders converted token units', async () => {
  const { ai } = await setup();
  const bubble = makeBubble();
  bubble.parts['.ai-meta-text'] = new Element();
  bubble.parts['.ai-meta-text'].textContent = '12:00';
  ai.setAiMeta(bubble, { model: 'gpt-6-luna', usage: { promptTokens: 12500, completionTokens: 865 }, elapsedMs: 14600 });
  assert.equal(bubble.parts['.ai-meta-text'].textContent, '12:00 · gpt-6-luna · tokens 13K入/865出 · 14.6s');
});

test('multi-thread lifecycle: create, derive title, switch, clear and delete', async () => {
  const { ai, state, $ } = await setup();
  const t1 = ai.ensureDefaultAiThread();
  assert.ok(t1.id);
  assert.equal(state.activeThreadId, t1.id);
  assert.equal(ai.deriveThreadTitle('   # 排查 Nginx 502 Bad Gateway 报错原因以及解决方案\n详情'), '排查 Nginx 502 Bad G…');

  t1.history.push({ role: 'user', content: 'first question' });
  t1.title = '排查 Nginx';
  ai.renderAiThreadBar();
  assert.ok($('#ai-drawer-toggle').title.includes('排查 Nginx'));

  const t2 = ai.createAiThread({ title: 'MySQL 慢查询', hostId: 'h2', hostName: 'db-prod' });
  assert.equal(state.activeThreadId, t2.id);
  assert.ok($('#ai-drawer-toggle').title.includes('MySQL 慢查询'));
  assert.equal(t2.history.length, 0);

  ai.switchAiThread(t1.id);
  assert.equal(state.activeThreadId, t1.id);
  assert.equal(t1.containerEl.classList.contains('active'), true);
  assert.equal(t2.containerEl.classList.contains('active'), false);

  ai.clearCurrentAiThread();
  assert.equal(t1.history.length, 0);
  assert.equal(t1.title, '新对话');

  await ai.deleteAiThread(t1.id);
  assert.equal(state.aiThreads.has(t1.id), false);
  assert.equal(state.activeThreadId, t2.id);
});

test('ensureThreadForSession returns current active thread without auto-binding terminal hosts (F5 / v2)', async () => {
  const { ai, state } = await setup();
  const sessA = { sessionId: 's-a', status: 'connected', host: { id: 'host-a', name: 'web-01' } };
  const sessB = { sessionId: 's-b', status: 'connected', host: { id: 'host-b', name: 'db-01' } };

  // v2:新建对话默认范围为空 —— 终端开着不代表 AI 连得上,不再快照当前终端制造幽灵范围
  state.sessions.set('s-a', sessA);
  state.activeId = 's-a';
  const th1 = ai.ensureDefaultAiThread();
  assert.deepEqual([...th1.scope], []);
  assert.equal(th1.hostId, null);
  assert.equal(th1.hostName, null);
  th1.history.push({ role: 'user', content: 'check nginx' });

  // 切换到主机 B 的终端窗口或调用 ensureThreadForSession:不改变当前会话的 scope,也不自动新建会话
  state.sessions.set('s-b', sessB);
  state.activeId = 's-b';
  const cur = ai.ensureThreadForSession(sessB);
  assert.equal(cur.id, th1.id);
  assert.deepEqual([...cur.scope], [], '切终端窗口不自动修改已有会话的 scope');
});

test('background streaming multiplexing updates background thread without polluting active thread', async () => {
  const { ai, state } = await setup();
  const th1 = ai.ensureDefaultAiThread();
  const b1 = makeBubble();
  const p1 = ai.aiRequest([{ role: 'user', content: 'q1' }], b1);
  const req1 = th1.req;
  assert.ok(req1);

  // 流式进行中切换到新会话 th2
  const th2 = ai.createAiThread({ title: '新话题' });
  assert.equal(state.activeThreadId, th2.id);
  assert.equal(th2.req, null);

  // 后台收到 req1 的流式内容与完成事件
  const resolved = ai.findRequestHolder(req1.id);
  assert.equal(resolved.holder, req1);
  assert.equal(resolved.thread, th1);
  req1.acc = '后台生成的完整回复';
  ai.setAiBody(b1, req1.acc);
  ai.aiFinishHolder({ requestId: req1.id, finishReason: 'stop' });
  await p1;

  assert.equal(th1.req, null);
  assert.equal(th1.history.length, 1);
  assert.equal(th1.history[0].content, '后台生成的完整回复');
  assert.equal(th2.history.length, 0);
});

test('cross-host command execution guard warns when active terminal switched to another host', async () => {
  let allowConfirm = false;
  const { ai, state, submissions, confirmations } = await setup(null, { confirm: async () => allowConfirm });
  const s1 = connectedTarget(state, 's1');
  s1.host = { id: 'host-alpha', name: 'Prod-Alpha' };
  ai.ensureThreadForSession(s1);

  const rendered = ai.renderAiMessage('assistant', '```bash\nuptime\n```');
  assert.equal(rendered.__originHostId, 'host-alpha');
  assert.equal(rendered.__originHostName, 'Prod-Alpha');

  const bubble = makeBubble();
  bubble.__originHostId = rendered.__originHostId;
  bubble.__originHostName = rendered.__originHostName;
  ai.setAiBody(bubble, '```bash\nuptime\n```');

  // 终端切到了另一台主机 Beta
  const s2 = connectedTarget(state, 's2');
  s2.host = { id: 'host-beta', name: 'Staging-Beta' };

  // 取消跨主机确认 -> 不执行
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0].message, /Prod-Alpha/);
  assert.match(confirmations[0].message, /Staging-Beta/);
  assert.equal(submissions.length, 0);

  // 确认跨主机执行 -> 正常发送
  allowConfirm = true;
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 2);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].text, 'uptime');
});

test('concurrent requests: A finishes while B is active, B.req retained, state.aiReq sees B, B records history', async () => {
  const { ai, state } = await setup();
  const thA = ai.ensureDefaultAiThread();
  thA.history.push({ role: 'user', content: 'qA' });
  const bA = makeBubble();
  const pA = ai.aiRequest([{ role: 'user', content: 'qA' }], bA);
  const reqA = thA.req;
  assert.ok(reqA);

  const thB = ai.createAiThread({ title: 'Thread B' });
  assert.equal(state.activeThreadId, thB.id);
  thB.history.push({ role: 'user', content: 'qB' });
  const bB = makeBubble();
  const pB = ai.aiRequest([{ role: 'user', content: 'qB' }], bB);
  const reqB = thB.req;
  assert.ok(reqB);
  assert.equal(state.aiReq, reqB);

  // A finishes in background while B is active
  reqA.acc = 'A done';
  ai.setAiBody(bA, reqA.acc);
  ai.aiFinishHolder({ requestId: reqA.id, finishReason: 'stop' });
  await pA;

  // B's req must still be present and state.aiReq must still be B's holder
  assert.equal(thA.req, null);
  assert.equal(thB.req, reqB);
  assert.equal(state.aiReq, reqB);

  // B finishes
  reqB.acc = 'B done';
  ai.setAiBody(bB, reqB.acc);
  ai.aiFinishHolder({ requestId: reqB.id, finishReason: 'stop' });
  await pB;

  assert.equal(thB.req, null);
  assert.equal(state.aiReq, null);
  assert.equal(thB.history.length, 2);
  assert.equal(thA.history.length, 2);
});

test('state.aiReq and state.aiHistory are read-only getters and throw TypeError on assignment', async () => {
  const { state } = await setup();
  assert.throws(() => { state.aiReq = { id: 'x' }; }, TypeError);
  assert.throws(() => { state.aiHistory = []; }, TypeError);
});

test('aiTestConnection runs detached: no thread.req, state.aiReq is null, found by findRequestHolder, no history', async () => {
  let resolveChat;
  const chatDeferred = new Promise((r) => { resolveChat = r; });
  const { ai, state, calls } = await setup(async (channel, payload) => {
    if (channel === 'ai:chat') {
      await chatDeferred;
      return { requestId: payload.requestId };
    }
    return { ok: true };
  });
  const th = ai.ensureDefaultAiThread();
  assert.equal(th.req, null);
  assert.equal(state.aiReq, null);

  const testPromise = ai.aiTestConnection();
  await new Promise((r) => setTimeout(r, 0));

  // In flight: no thread req, state.aiReq remains null
  assert.equal(th.req, null);
  assert.equal(state.aiReq, null);

  const call = calls.find((c) => c.channel === 'ai:chat');
  assert.ok(call);
  const reqId = call.payload.requestId;
  const found = ai.findRequestHolder(reqId);
  assert.ok(found.holder);
  assert.equal(found.thread, null);

  // Finish detached request
  found.holder.acc = 'Pong';
  ai.aiFinishHolder({ requestId: reqId, finishReason: 'stop' });
  resolveChat();
  await testPromise;

  assert.equal(th.history.length, 0);
  assert.equal(state.aiReq, null);
  assert.equal(ai.findRequestHolder(reqId), null);
});

test('deleting busy background thread resolves promise as aborted, emits ai:abort, and clears idleTimer', async () => {
  const { ai, state, calls, timers } = await setup();
  const th1 = ai.ensureDefaultAiThread();
  const b1 = makeBubble();
  const reqPromise = ai.aiRequest([{ role: 'user', content: 'q1' }], b1);
  const req1 = th1.req;
  assert.ok(req1);
  const idleTimerId = req1.idleTimer;
  assert.ok(idleTimerId);

  const th2 = ai.createAiThread({ title: 'Active Thread' });
  assert.equal(state.activeThreadId, th2.id);

  await ai.deleteAiThread(th1.id);
  assert.equal(state.aiThreads.has(th1.id), false);

  const res = await reqPromise;
  assert.equal(res.ok, true);
  assert.equal(res.aborted, true);
  assert.equal(timers.has(idleTimerId), false);

  const abortCall = calls.find((c) => c.channel === 'ai:abort' && c.payload?.requestId === req1.id);
  assert.ok(abortCall);
});

test('updateAiContextIndicator updates trigger title, gauge offset and popover details', async () => {
  const { ai, state, $ } = await setup();
  const th = ai.ensureDefaultAiThread();
  th.history.push({ role: 'user', content: 'hello' });
  th.history.push({ role: 'assistant', content: 'world' });

  const ctx = ai.updateAiContextIndicator();
  assert.ok(ctx);
  assert.ok(ctx.totalTokens > 0);
  assert.equal(ctx.contextLimit, 128000);

  const trigger = $('#ai-context-trigger');
  assert.match(trigger.title, /当前会话上下文/);

  // open and close popover
  ai.openContextPopover();
  assert.equal($('#ai-context-popover').classList.contains('hidden'), false);
  assert.equal($('#ai-context-trigger').getAttribute('aria-expanded'), 'true');

  ai.closeContextPopover();
  assert.equal($('#ai-context-popover').classList.contains('hidden'), true);
  assert.equal($('#ai-context-trigger').getAttribute('aria-expanded'), 'false');
});

/// 把会话历史填到超过某模型窗口的压缩阈值。
function fillHistory(ai, th, { turns = 6, chars = 800 } = {}) {
  for (let i = 0; i < turns; i++) {
    th.history.push({ role: 'user', content: `u${i} ` + 'x'.repeat(chars) });
    th.history.push({ role: 'assistant', content: `a${i} ` + 'y'.repeat(chars) });
  }
}

test('compactThread replaces old turns with an AI summary and keeps recent turns', async () => {
  const { ai, state } = await setup();
  const th = ai.ensureDefaultAiThread();
  fillHistory(ai, th, { turns: 6 });
  const before = th.history.length;

  const pending = ai.compactThread(th);
  // 压缩请求占住会话:用户此时的 Enter 会被挡住,不会并发改 history
  assert.ok(th.req, '压缩期间 thread.req 被占用');
  const h = state.aiReq;
  h.acc = '用户排查了磁盘,发现 /var 占用 90%,已清理日志。';
  ai.aiFinishHolder({ requestId: h.id, finishReason: 'stop' });
  assert.equal(await pending, true);

  // 摘要排在最前,保留最近轮次原文(默认 2 轮 = 4 条)
  assert.ok(th.history.length < before);
  assert.equal(th.history[0].role, 'user');
  assert.match(th.history[0].content, /此前对话摘要/);
  assert.match(th.history[0].content, /\/var 占用 90%/);
  assert.equal(th.history.length, 1 + 4);
  assert.match(th.history.at(-1).content, /a5/, '最近一轮原文保留');
  assert.equal(th.compactedAt != null, true);
});

test('compactThread leaves history untouched when the summary request fails', async () => {
  const { ai, state, toasts } = await setup();
  const th = ai.ensureDefaultAiThread();
  fillHistory(ai, th, { turns: 6 });
  const snapshot = th.history.map((m) => ({ ...m }));

  const pending = ai.compactThread(th);
  ai.aiFinishHolder({ requestId: state.aiReq.id, finishReason: 'error' });
  // 用 ai:error 的路径置失败再收口
  assert.equal(await pending, false);
  assert.deepEqual(th.history, snapshot, '失败时历史原样不动');
  assert.ok(toasts.some((t) => /自动压缩失败/.test(t.message)));
});

test('compactThread refuses when busy, without a window, or with too few turns', async () => {
  const { ai, state } = await setup();
  const th = ai.ensureDefaultAiThread();

  // 历史太短(不足保留轮次 + 1)
  th.history.push({ role: 'user', content: 'only one' });
  assert.equal(await ai.compactThread(th), false);

  // 忙:已有请求进行中
  fillHistory(ai, th, { turns: 5 });
  const blocker = ai.aiRequest([{ role: 'user', content: '占位' }], makeBubble());
  assert.equal(await ai.compactThread(th), false);
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await blocker;
});

test('aiSend compacts automatically once history approaches the context window', async () => {
  const { ai, state, calls } = await setup();
  // 把模型窗口压到很小,让几轮历史就越过 96% 阈值
  state.settings.ai.models = [{ id: 'm1', contextWindow: 6000, maxOutput: 1000 }];
  ai.syncSelectedModelsFromSettings();
  const th = ai.ensureDefaultAiThread();
  fillHistory(ai, th, { turns: 5, chars: 2000 });
  const before = th.history.length;

  const sent = ai.aiSend('再看看内存');
  const tick = () => new Promise((r) => setImmediate(r));
  const isSummary = (req) => /对话压缩器/.test(req.messages?.[0]?.content || '');

  // 历史较大时摘要会分块跑多轮:逐个收口摘要请求,直到出现本轮真实提问
  let summaryReqs = 0;
  let realReq = null;
  for (let guard = 0; guard < 20; guard++) {
    await tick();
    const req = th.req;
    if (!req) continue;
    if (isSummary(req)) {
      summaryReqs++;
      req.acc = `第 ${summaryReqs} 段摘要`;
      ai.aiFinishHolder({ requestId: req.id, finishReason: 'stop' });
      continue;
    }
    realReq = req;
    break;
  }
  assert.ok(summaryReqs > 0, '发送前先跑了摘要请求');
  assert.ok(realReq, '压缩完成后继续发送本轮提问');
  realReq.acc = '内存正常';
  ai.aiFinishHolder({ requestId: realReq.id, finishReason: 'stop' });
  await sent;

  const allChats = calls.filter((c) => c.channel === 'ai:chat');
  assert.equal(allChats.filter((c) => /对话压缩器/.test(c.payload.messages[0].content)).length, summaryReqs);
  assert.ok(th.history.length < before, '历史被压缩');
  assert.match(th.history[0].content, /此前对话摘要/);
  assert.equal(th.history.at(-1).role, 'assistant');
  assert.equal(th.history.at(-1).content, '内存正常');
});


test('draft management: aiSend with text preserves input, switchAiThread restores draft, input send clears draft', async () => {
  const { ai, state, $ } = await setup();
  const th1 = ai.ensureDefaultAiThread();
  $('#ai-input').value = 'typed in th1';

  // 1. aiSend with explicit text preserves input and draft
  const p1 = ai.aiSend('explain this error', 'explain');
  assert.equal($('#ai-input').value, 'typed in th1');
  ai.aiFinishHolder({ requestId: th1.req.id, finishReason: 'stop' });
  await p1;
  assert.equal($('#ai-input').value, 'typed in th1');

  // 2. Switch to th2: th1 draft saved, th2 draft initialized
  const th2 = ai.createAiThread({ title: 'Thread 2' });
  assert.equal(state.activeThreadId, th2.id);
  assert.equal($('#ai-input').value, '');
  $('#ai-input').value = 'typed in th2';

  // Switch back to th1: restores th1 draft
  ai.switchAiThread(th1.id);
  assert.equal($('#ai-input').value, 'typed in th1');
  assert.equal(th2.draft, 'typed in th2');

  // Switch back to th2: restores th2 draft
  ai.switchAiThread(th2.id);
  assert.equal($('#ai-input').value, 'typed in th2');

  // 3. Sending from input clears input and thread draft
  const p2 = ai.aiSend();
  assert.equal($('#ai-input').value, '');
  assert.equal(th2.draft, '');
  ai.aiFinishHolder({ requestId: th2.req.id, finishReason: 'stop' });
  await p2;
  assert.equal($('#ai-input').value, '');
  assert.equal(th2.draft, '');

  // 4. Sending whitespace rawText is treated as from input
  $('#ai-input').value = 'typed in input';
  th2.draft = 'typed in input';
  const p3 = ai.aiSend('   ');
  assert.equal($('#ai-input').value, '');
  assert.equal(th2.draft, '');
  ai.aiFinishHolder({ requestId: th2.req.id, finishReason: 'stop' });
  await p3;
});

test('title generation: explain prefix, diagnose opts.title, explicit title retention, clear resets autoTitle, emoji code points', async () => {
  const { ai, state } = await setup();

  // Explain mode generates 解释：...
  const th1 = ai.ensureDefaultAiThread();
  const p1 = ai.aiSend('npm test failed with exit code 1', 'explain');
  assert.equal(th1.title, '解释：npm test failed…');
  ai.aiFinishHolder({ requestId: th1.req.id, finishReason: 'stop' });
  await p1;

  // Diagnose passes opts.title, and opts.title is truncated with deriveThreadTitle
  const th2 = ai.createAiThread({ title: '新对话' });
  const p2 = ai.aiSend('error details', null, { title: '诊断：这是一个非常长的自定义标题超过十八个字符', md: true });
  assert.equal(th2.title, '诊断：这是一个非常长的自定义标题超过…');
  ai.aiFinishHolder({ requestId: th2.req.id, finishReason: 'stop' });
  await p2;

  // aiDiagnose with multiline command uses first non-empty line
  const sessDiag = { sessionId: 'diag1', host: { id: 'h-diag' }, lastCmd: '\n  nginx -t -c /etc/nginx.conf  \nexit 1', lastOutput: 'failed' };
  state.sessions.set('diag1', sessDiag);
  state.activeId = 'diag1';
  const thDiag = ai.createAiThread({ title: '新对话' });
  await ai.aiDiagnose();
  assert.equal(thDiag.title, '诊断：nginx -t -c /et…');
  ai.aiFinishHolder({ requestId: thDiag.req.id, finishReason: 'stop' });

  // aiDiagnose without command uses 诊断报错
  const sessDiag2 = { sessionId: 'diag2', host: { id: 'h-diag2' }, lastCmd: '', lastOutput: 'some error' };
  state.sessions.set('diag2', sessDiag2);
  state.activeId = 'diag2';
  const thDiag2 = ai.createAiThread({ title: '新对话' });
  await ai.aiDiagnose();
  assert.equal(thDiag2.title, '诊断报错');
  ai.aiFinishHolder({ requestId: thDiag2.req.id, finishReason: 'stop' });

  // Explicit title is never overwritten
  const th3 = ai.createAiThread({ title: '固定标题' });
  assert.equal(th3.autoTitle, false);
  const p3 = ai.aiSend('new message');
  assert.equal(th3.title, '固定标题');
  ai.aiFinishHolder({ requestId: th3.req.id, finishReason: 'stop' });
  await p3;

  // Host-bound thread clears and re-generates title on next message
  state.sessions.set('s4', { sessionId: 's4', status: 'connected', host: { id: 'h4', name: 'web' } });
  const th4 = ai.createAiThread({ title: '主机对话', hostId: 'h4', hostName: 'web' });
  th4.history.push({ role: 'user', content: 'previous' });
  ai.switchAiThread(th4.id);
  ai.clearCurrentAiThread();
  assert.equal(th4.title, '新对话');
  assert.equal(th4.autoTitle, true);
  const p4 = ai.aiSend('df -h');
  assert.equal(th4.title, 'df -h');
  ai.aiFinishHolder({ requestId: th4.req.id, finishReason: 'stop' });
  await p4;

  // Emoji truncation by code point (surrogate pair not split)
  const textWithEmoji = 'A'.repeat(17) + '🚀' + 'B';
  const derived = ai.deriveThreadTitle(textWithEmoji);
  assert.equal(derived, 'A'.repeat(17) + '🚀…');
});

test('newAiThread reuse rules and default scope snapshot from active connected terminal (F5 / F15)', async () => {
  const { ai, state } = await setup();

  // 1. newAiThread reuses current thread if empty and idle
  const th1 = ai.ensureDefaultAiThread();
  assert.equal(th1.history.length, 0);
  assert.deepEqual([...th1.scope], []);
  const res1 = ai.newAiThread();
  assert.equal(res1.id, th1.id);

  // 2. Non-empty current thread -> newAiThread creates a new thread with an EMPTY scope (v2):
  //    an open terminal no longer seeds the scope; the user picks hosts in the selector.
  th1.history.push({ role: 'user', content: 'hello' });
  const sess1 = { sessionId: 's1', status: 'connected', host: { quick: true, id: 'quick-uuid-1', user: 'root', host: '192.168.1.10', port: 22 } };
  state.sessions.set('s1', sess1);
  state.activeId = 's1';
  const th2 = ai.newAiThread();
  assert.notEqual(th2.id, th1.id);
  assert.equal(state.activeThreadId, th2.id);
  assert.deepEqual([...th2.scope], []);
  assert.equal(th2.hostId, null);

  // 3. clearCurrentAiThread clears messages but preserves thread.scope (F15 / L12)
  th2.scope = ['root@192.168.1.10:22'];
  th2.history.push({ role: 'user', content: 'uptime' });
  ai.clearCurrentAiThread();
  assert.equal(th2.history.length, 0);
  assert.deepEqual([...th2.scope], ['root@192.168.1.10:22'], '清空当前会话必须保留已勾选的主机范围');
});

test('cross-host guard allows execution between quick-connect sessions of same endpoint without warning', async () => {
  let allowConfirm = false;
  const { ai, state, submissions, confirmations } = await setup(null, { confirm: async () => allowConfirm });

  // Terminal active on s1 (quick connect root@10.0.0.1:22)
  const s1 = connectedTarget(state, 's1');
  s1.host = { quick: true, id: 'quick-1', user: 'root', host: '10.0.0.1', port: 22 };
  ai.ensureThreadForSession(s1);

  const bubble = makeBubble();
  const rendered = ai.renderAiMessage('assistant', '```bash\nwhoami\n```');
  bubble.__originHostId = rendered.__originHostId;
  bubble.__originHostName = rendered.__originHostName;
  ai.setAiBody(bubble, '```bash\nwhoami\n```');

  // Terminal switches to s2: different UUID, but SAME quick-connect endpoint
  const s2 = connectedTarget(state, 's2');
  s2.host = { quick: true, id: 'quick-2', user: 'root', host: '10.0.0.1', port: 22 };

  // Executes WITHOUT cross-host confirmation
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 0);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].text, 'whoami');

  // Terminal switches to s3: DIFFERENT endpoint
  const s3 = connectedTarget(state, 's3');
  s3.host = { quick: true, id: 'quick-3', user: 'root', host: '10.0.0.2', port: 22 };

  // Should trigger cross-host confirmation
  await ai.handleAiCodeAction(bubble, 0, 'execute');
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0].message, /10\.0\.0\.1/);
  assert.match(confirmations[0].message, /10\.0\.0\.2/);
});

test('settings.ai.maxThreads 控制会话上限（默认 100 / 钳制 20..=500），超限淘汰最旧空闲会话', async () => {
  const { ai, state, toasts } = await setup();
  // 不再有写死的 AI_THREAD_LIMIT：上限读已保存设置，缺省 100，越界夹到 20..=500。
  assert.equal(ai.AI_THREAD_LIMIT, undefined, '写死的常量已移除');
  assert.equal(ai.DEFAULT_MAX_THREADS, 100);
  assert.equal(ai.MIN_MAX_THREADS, 20);
  assert.equal(ai.MAX_MAX_THREADS, 500);
  assert.equal(ai.aiMaxThreads(), 100);

  state.settings.ai.maxThreads = 5;
  assert.equal(ai.aiMaxThreads(), 20, '低于下限钳到 20');
  state.settings.ai.maxThreads = 900;
  assert.equal(ai.aiMaxThreads(), 500, '高于上限钳到 500');
  state.settings.ai.maxThreads = 20;

  // 填到上限
  const threads = [];
  for (let i = 0; i < 20; i++) {
    const t = ai.createAiThread({ title: `Thread ${i}` });
    t.updatedAt = 1000 + i;
    threads.push(t);
  }
  assert.equal(state.aiThreads.size, 20);

  // Thread 0 最旧且为空；Thread 1 非空；Thread 2 忙；Thread 19 是活动会话
  threads[1].history.push({ role: 'user', content: 'msg' });
  threads[2].req = { id: 'busy-holder' };

  // 第 21 条应淘汰 Thread 0（最旧的空闲会话）
  ai.createAiThread({ title: 'Thread 20' });
  await ai.flushThreadPersist();
  assert.equal(state.aiThreads.size, 20);
  assert.equal(state.aiThreads.has(threads[0].id), false);
  assert.equal(state.aiThreads.has(threads[1].id), true);
  assert.equal(state.aiThreads.has(threads[2].id), true);

  // 剩余全会话都填内容后，再建一条应淘汰最旧的非空空闲会话并给出提示
  for (const t of state.aiThreads.values()) {
    if (t.history.length === 0) t.history.push({ role: 'user', content: 'fill' });
  }
  ai.createAiThread({ title: 'Thread 21' });
  await ai.flushThreadPersist();
  assert.equal(state.aiThreads.size, 20);
  assert.equal(state.aiThreads.has(threads[1].id), false);
  assert.ok(toasts.some((t) => t.message.includes('Thread 1')));
});

test('unread status: background completion sets unread, switching back clears unread, trigger classes update', async () => {
  const { ai, state, $ } = await setup();
  const thA = ai.ensureDefaultAiThread();
  const bA = makeBubble();
  const pA = ai.aiRequest([{ role: 'user', content: 'qA' }], bA);
  const reqA = thA.req;

  // Switch to Thread B
  const thB = ai.createAiThread({ title: 'Thread B' });
  assert.equal(state.activeThreadId, thB.id);

  // Drawer toggle should have .has-busy while A is running in background
  ai.refreshThreadUi();
  assert.equal($('#ai-drawer-toggle').classList.contains('has-busy'), true);

  // Thread A finishes in background
  reqA.acc = 'A done';
  ai.setAiBody(bA, reqA.acc);
  ai.aiFinishHolder({ requestId: reqA.id, finishReason: 'stop' });
  await pA;

  // thA should be marked unread, drawer toggle should have .has-unread and lose .has-busy
  assert.equal(thA.unread, true);
  assert.equal($('#ai-drawer-toggle').classList.contains('has-unread'), true);
  assert.equal($('#ai-drawer-toggle').classList.contains('has-busy'), false);

  // Switching back to thA clears unread
  ai.switchAiThread(thA.id);
  assert.equal(thA.unread, false);
  assert.equal($('#ai-drawer-toggle').classList.contains('has-unread'), false);
});

test('requestDeleteAiThread 空闲会话走 10s 软删撤销，忙碌会话才二次确认', async () => {
  let userChoice = false;
  const { ai, state, confirmations, toasts } = await setup(null, { confirm: async () => userChoice });

  // 1. 空会话：直接软删，不弹确认（撤销 Toast 就是确认）
  const th1 = ai.ensureDefaultAiThread();
  const th2 = ai.createAiThread({ title: 'Empty 2' });
  assert.equal(th2.history.length, 0);

  await ai.requestDeleteAiThread(th2.id);
  assert.equal(confirmations.length, 0);
  assert.equal(state.aiThreads.has(th2.id), false);
  const undoToast = toasts.filter((t) => t.opts?.action?.label === '撤销').at(-1);
  assert.ok(undoToast, '软删必须给出可撤销 Toast');
  assert.equal(undoToast.opts.countdown, true, '撤销窗口带 10s 倒计时反馈');
  undoToast.opts.action.run();
  assert.equal(state.aiThreads.has(th2.id), true, '撤销后会话恢复');

  await ai.requestClearAiThread();
  assert.equal(confirmations.length, 0);

  // 2. 有内容的空闲会话：同样走软删，不再弹「此操作不可撤销」
  const th3 = ai.createAiThread({ title: 'Has History' });
  th3.history.push({ role: 'user', content: 'msg' });
  await ai.requestDeleteAiThread(th3.id);
  assert.equal(confirmations.length, 0, '空闲会话不再二次确认');
  assert.equal(state.aiThreads.has(th3.id), false);
  assert.equal(toasts.filter((t) => t.opts?.action?.label === '撤销').length >= 2, true);

  // 3. 忙碌会话：先确认（中止生成不可悄悄发生），确认后仍给撤销
  const th4 = ai.createAiThread({ title: 'Busy' });
  th4.req = { id: 'busy-holder', detached: false, resolve: () => {} };
  userChoice = false;
  await ai.requestDeleteAiThread(th4.id);
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0].message, /正在生成回复/);
  assert.equal(state.aiThreads.has(th4.id), true, '取消则保留');
  userChoice = true;
  await ai.requestDeleteAiThread(th4.id);
  assert.equal(confirmations.length, 2);
  assert.equal(state.aiThreads.has(th4.id), false);

  // 4. 非空活动会话的清空仍要确认
  th1.history.push({ role: 'user', content: 'important' });
  userChoice = false;
  await ai.requestClearAiThread();
  assert.equal(confirmations.length, 3);
  assert.equal(th1.history.length, 1);

  userChoice = true;
  await ai.requestClearAiThread();
  assert.equal(confirmations.length, 4);
  assert.equal(th1.history.length, 0);
});

test('ai drawer: open, close, toggle, keyword search, count badge and rename', async () => {
  const { ai, state, $ } = await setup();
  const drawer = $('#ai-drawer');
  drawer.classList.add('hidden');
  const toggleBtn = $('#ai-drawer-toggle');
  const countBadge = $('#ai-thread-count-badge');
  const searchInp = $('#ai-drawer-search');
  const list = $('#ai-drawer-list');

  // 1. Initial state: default thread
  const th1 = ai.ensureDefaultAiThread();
  assert.equal(ai.isAiDrawerOpen(), false);

  // 2. Open drawer
  ai.openAiDrawer();
  assert.equal(ai.isAiDrawerOpen(), true);
  assert.equal(drawer.classList.contains('hidden'), false);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(toggleBtn.classList.contains('active'), true);

  // 3. Toggle drawer -> closes
  ai.toggleAiDrawer();
  assert.equal(ai.isAiDrawerOpen(), false);
  assert.equal(drawer.classList.contains('hidden'), true);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(toggleBtn.classList.contains('active'), false);

  // 4. Create multiple threads and check badge count
  const th2 = ai.createAiThread({ title: 'Nginx config' });
  const th3 = ai.createAiThread({ title: 'Docker container' });
  ai.renderAiThreadBar();
  assert.equal(countBadge.textContent, '3');
  assert.equal(countBadge.classList.contains('visible'), true);

  // 5. Render drawer with filter(行式列表:分组头 + .ai-drawer-row 混排)
  ai.openAiDrawer();
  const rows = () => list.children.filter((c) => (c.className || '').includes('ai-drawer-row'));
  const groupTitles = () => list.children.filter((c) => (c.className || '').includes('ai-drawer-group-title'));
  assert.equal(rows().length, 3);
  assert.ok(groupTitles().length >= 1, '列表按时间分组渲染分组头');
  assert.ok(groupTitles().every((g) => ['已置顶', '今天', '最近 7 天', '更早'].includes(g.textContent)));

  // Filter keyword 'nginx'
  ai.renderAiDrawer('nginx');
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].dataset.threadId, th2.id);

  // Filter keyword 'docker'
  ai.renderAiDrawer('docker');
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].dataset.threadId, th3.id);

  // Clear filter
  ai.renderAiDrawer('');
  assert.equal(rows().length, 3);

  // 6. Rename thread
  await ai.renameAiThread(th2.id, 'Nginx Reverse Proxy');
  assert.equal(th2.title, 'Nginx Reverse Proxy');
  assert.equal(th2.autoTitle, false);

  // Active thread rename updates drawer toggle title tooltip
  ai.switchAiThread(th2.id);
  assert.ok($('#ai-drawer-toggle').title.includes('Nginx Reverse Proxy'));
  await ai.renameAiThread(th2.id, 'Production Nginx');
  assert.ok($('#ai-drawer-toggle').title.includes('Production Nginx'));

  // Close drawer
  ai.closeAiDrawer();
  assert.equal(ai.isAiDrawerOpen(), false);
});




test('clicking a chip sets it as default model with badge shown', async () => {
  const { ai, $ } = await chipSetup();
  const list = () => $('#ai-model-chips-list');
  assert.equal(list().children.length, 2);
  // 点第二个 chip → 设为默认(草稿),徽标与 title 跟随(点击后重渲染,须重新取节点)
  list().children[1].listeners.get('click')();
  const chips = list().children;
  assert.equal($('#ai-model').value, 'm2');
  assert.equal(chips[1].classList.contains('active'), true);
  assert.match(chips[1].title, /默认模型/);
  assert.ok(chips[1].children.some((c) => c.classList.contains('model-chip-default') && c.textContent === '默认'), '默认徽标');
  assert.equal(chips[0].classList.contains('active'), false);
  assert.match(chips[0].title, /设为默认模型/);
  // ✕ 删除走 applySelectedModels,不触发设默认
  chips[1].querySelector('.model-chip-del').listeners.get('click')({ stopPropagation() {} });
  assert.equal($('#ai-model').value, 'm1', '默认被移除时回落到剩余第一个');
});

test('saveAiSettings enforces default-model invariant and toasts the fallback', async () => {
  const { ai, $, state, toasts } = await chipSetup();
  // 草稿默认与启用集合不一致(漏选) → 保存时自动落第一个
  $('#ai-model').value = '';
  await ai.saveAiSettings();
  assert.equal(state.settings.ai.model, 'm1');
  assert.equal(ai.savedAiModelId(), 'm1');
  assert.ok(toasts.some((t) => /已设 m1 为默认模型/.test(t.message)));
});

/// chips 用例专用:打开设置弹窗让 aiSelected 就位(mock settings 已有 m1/m2)
async function chipSetup() {
  const ctx = await setup();
  ctx.ai.openAiSettings();
  return ctx;
}

test('failed reply gains retry: history truncated and original message resent', async () => {
  let failNext = true;
  const { ai, state, calls } = await setup(async (channel, payload) => {
    if (channel === 'ai:chat' && failNext) throw new Error('boom: connection reset');
    return { requestId: payload.requestId };
  });
  const th = ai.ensureDefaultAiThread();
  const sent = () => calls.filter((c) => c.channel === 'ai:chat');
  const n0 = sent().length;

  // 第一次发送:后端拒绝 → 气泡 failed,用户消息已落历史
  await ai.aiSend('查一下磁盘', '', { noTools: true });
  assert.equal(sent().length, n0 + 1);
  assert.equal(th.history.length, 1, '失败的 user 消息已落历史');
  const failedBubble = th.containerEl.children.at(-1);
  assert.equal(failedBubble.dataset.responseState, 'failed');

  // 重发:历史截断到失败回合之前,再发一次(这次放行)
  failNext = false;
  const userBubble = failedBubble.previousElementSibling;
  assert.equal(userBubble.dataset.role, 'user');
  assert.equal(userBubble.__raw, '查一下磁盘');
  assert.equal(userBubble.dataset.aiMode, '');
  const retryBtn = failedBubble.querySelector('[data-ai-retry]');
  assert.ok(retryBtn, '失败气泡带重发按钮');
  failedBubble.listeners.get('click')({ target: retryBtn, stopPropagation() {} });
  // 截断+重发同步发生:重发的 user 消息立即落回历史(旧的已截掉)
  assert.equal(th.history.length, 1, '失败回合已截断,重发消息已落历史');
  assert.equal(failedBubble.removed, true, '失败气泡已移除');
  assert.equal(userBubble.removed, true, '旧用户气泡一并移除,避免视觉重复');
  assert.equal(sent().length, n0 + 2, '重发请求已发出');
  const lastSent = sent().at(-1).payload.messages.at(-1);
  assert.equal(lastSent.role, 'user');
  assert.equal(lastSent.content, '查一下磁盘');

  // 完成后历史重新落回一条 user + 一条 assistant
  const h = state.aiReq;
  h.acc = '磁盘使用正常';
  ai.aiFinishHolder({ requestId: h.id, finishReason: 'stop' });
  assert.equal(th.history.length, 2);
});

test('retry is rejected while thread is busy', async () => {
  const { ai, state, calls, toasts } = await setup();
  const th = ai.ensureDefaultAiThread();
  const user = ai.renderAiMessage('user', '你好吗');
  user.__raw = '你好吗';
  const failed = ai.renderAiMessage('assistant', '⚠️ 超时');
  failed.dataset.responseState = 'failed';
  th.history.push({ role: 'user', content: '你好吗' });

  // 占住线程
  const blocker = makeBubble();
  const req = ai.aiRequest([{ role: 'user', content: '占位' }], blocker);

  const n = calls.filter((c) => c.channel === 'ai:chat').length;
  const retryBtn = failed.querySelector('[data-ai-retry]');
  failed.listeners.get('click')({ target: retryBtn, stopPropagation() {} });
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, n, '忙时不发重发请求');
  assert.ok(toasts.some((t) => /正在处理中/.test(t.message)));
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await req;
});

test('apiKey mask length reflects actual key length and reveal/hide preserves it', async () => {
  const { ai, $, state } = await setup(async (channel) => {
    if (channel === 'ai:revealApiKey') return { apiKey: 'sk-proj-12345678901234567890' }; // 28 chars
    return { ok: true };
  });
  state.settings.ai.apiKeySet = true;
  state.settings.ai.apiKeyLen = 28;
  ai.openAiSettings();
  const input = $('#ai-apikey');
  assert.equal(input.value, '•'.repeat(28), '初始掩码应与真实 API Key 长度 28 一致');
  assert.equal(input.type, 'password');

  // 查看明文
  await ai.toggleAiApiKeyVisibility();
  assert.equal(input.value, 'sk-proj-12345678901234567890');
  assert.equal(input.type, 'text');

  // 隐藏明文
  await ai.toggleAiApiKeyVisibility();
  assert.equal(input.type, 'password');
  assert.equal(input.value.length, 28, '隐藏后长度依然为 28 字符');
});

test('scope with unconnected host does not intercept aiSend with banner: sends as chat when agentUnavailable (F20)', async () => {
  const { ai, $, calls } = await setup();
  const th = ai.createAiThread({ title: '主机离线测试', scope: ['h-down'] });
  ai.switchAiThread(th.id);

  $('#ai-input').value = 'systemctl status nginx';
  const n0 = calls.filter((c) => c.channel === 'ai:chat').length;

  const p = ai.aiSend();

  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, n0 + 1, '不再通过离线横条拦截发送');
  assert.equal($('#ai-input').value, '', '输入框正常清空并送出');
  assert.equal(th.sendBlocked, null);
  ai.aiFinishHolder({ requestId: th.req.id, finishReason: 'stop' });
  await p;
});

test('empty scope sends as plain chat without tools (F6)', async () => {
  const { ai, $, state, calls } = await setup();
  const th = ai.createAiThread({ title: '纯对话会话', scope: [] });
  ai.switchAiThread(th.id);
  assert.deepEqual([...th.scope], []);
  assert.equal(state.sessions.size, 0);

  const n0 = calls.filter((c) => c.channel === 'ai:chat').length;
  $('#ai-input').value = '写个排序算法';
  const p = ai.aiSend();

  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, n0 + 1, '空 scope 时走普通对话');
  assert.equal($('#ai-input').value, '', '已成功发出的输入框已清空');
  assert.equal(th.sendBlocked, null);
  ai.aiFinishHolder({ requestId: th.req.id, finishReason: 'stop' });
  await p;
});

test('ai drawer rows: empty scope shows 纯对话; 1 host shows host name; multi scope shows 首台 +N (F16)', async () => {
  const { ai, $, state } = await setup();
  state.hosts = [
    { id: 'h1', name: 'web-prod-01', host: '10.0.1.11' },
    { id: 'h2', name: 'db-prod-02', host: '10.0.1.12' },
    { id: 'h3', name: 'cache-redis-03', host: '10.0.2.21' },
  ];

  // 1. scope 为空 -> 显示「纯对话」
  const thChat = ai.createAiThread({ title: '纯对话会话', scope: [] });

  // 2. scope 为 1 台 -> 显示该主机名
  const thSingle = ai.createAiThread({ title: '单主机排查', scope: ['h1'] });

  // 3. scope 为多台 + 生成中 -> 「3 台可操作」与生成中并列
  const thMulti = ai.createAiThread({ title: '跨主机排查', scope: ['h1', 'h2', 'h3'] });
  thMulti.req = { id: 'req-busy' };

  ai.openAiDrawer();
  const list = $('#ai-drawer-list');
  const rowOf = (id) => list.children.find((c) => (c.className || '').includes('ai-drawer-row') && c.dataset?.threadId === id);
  const rowHtml = (row) => {
    const collect = (node) => {
      if (!node) return '';
      const own = `${node.innerHTML || ''}${node.textContent || ''}`;
      return own + (node.children || []).map(collect).join('');
    };
    const bodyEl = row.children.find((c) => (c.className || '').includes('ai-drawer-row-body'));
    return collect(bodyEl);
  };

  const rowChat = rowOf(thChat.id);
  assert.ok(rowChat, '空 scope 对话渲染为无外框行 .ai-drawer-row');
  assert.match(rowHtml(rowChat), /ai-drawer-host-tag chat/, '空 scope 对话显示纯对话标签');
  assert.match(rowHtml(rowChat), /纯对话/);
  assert.equal(rowChat.classList.contains('active'), false);

  const rowSingle = rowOf(thSingle.id);
  assert.ok(rowSingle);
  assert.match(rowHtml(rowSingle), /ai-drawer-host-tag/, '单主机 scope 显示主机名标签');
  assert.match(rowHtml(rowSingle), /web-prod-01/);
  assert.ok(rowSingle.querySelector('.ai-drawer-row-more'), '每行右侧保留唯一的 ⋯ 操作钮');

  const rowMulti = rowOf(thMulti.id);
  assert.ok(rowMulti);
  assert.match(rowHtml(rowMulti), /ai-drawer-host-tag/, '多主机 scope 显示首台 +N 标签');
  assert.match(rowHtml(rowMulti), /web-prod-01 \+2/, '多机行显示「首台 +N」');
  assert.match(rowHtml(rowMulti), /dot idle/, '全部未连接 → 灰点');
  assert.match(rowHtml(rowMulti), /生成中/, 'busy 对话在行内标出生成中');
});

test('工具回合收口:中间步骤与本轮命令清单收进默认收起的折叠块,最终结论留在信息流', async () => {
  const { ai, state } = await setup();
  const th = ai.createAiThread({ title: '折叠' });
  state.activeThreadId = th.id;

  const token = ai.beginAiTurn(th);
  const doc = ai.renderAiMessage('user', '网站 502 了，帮我查下').ownerDocument;
  const step = () => {
    const node = doc.createElement('div');
    node.className = 'ai-step';
    node.dataset.tool = 'exec';
    ai.appendToThreadView(th, node);
    return node;
  };
  step();
  step();
  // 中间轮次只调用工具：气泡没有正文
  ai.renderAiMessage('assistant', '', { thread: th });
  const conclusion = ai.renderAiMessage('assistant', '根因：容器内 Caddy 的站点地址填的是服务器 IP', { thread: th });

  ai.endAiTurn(th, token);

  const folds = th.containerEl.children.filter((c) => c.className === 'ai-turn-group');
  assert.equal(folds.length, 1, '一轮只生成一个回合容器（2 行回合头）');
  const group = folds[0];
  assert.equal(group.dataset.state, 'done', '收口后回合容器转为 done');
  assert.ok(group.querySelector('.ai-turn-head'), '唯一回合头');
  assert.ok(group.querySelector('.ai-turn-subhead'), '第 2 行折叠入口 + 作用域');
  const foldBody = group.querySelector('.ai-turn-fold-body');
  assert.ok(foldBody, '过程收进折叠区');
  assert.equal(foldBody.hidden, true, '历史/收口折叠区默认收起');
  const foldHead = group.querySelector('.ai-turn-fold-head');
  assert.equal(foldHead.getAttribute('aria-expanded'), 'false');
  assert.equal(group.querySelectorAll('.ai-step').length, 2, '步骤行收进共享时间线列表');
  assert.ok(group.querySelector('.ai-turn-summary-row'), '汇总行收进折叠块');
  assert.equal(group.querySelector('.ai-step-item'), null, '合成节点不是原子行（真实步骤行才带 ai-step-item）');
  const conclusionWrap = group.querySelector('.ai-turn-conclusion');
  assert.ok(conclusionWrap && conclusionWrap.contains(conclusion), '结论留在 .ai-turn-conclusion 内');
  assert.equal(conclusion.querySelector('.ai-meta'), null, '结论气泡不自带头像/元信息（统一在回合头）');
  assert.ok(!foldBody.contains(conclusion), '最终结论不在折叠区里');
  assert.equal(th.containerEl.children.filter((c) => String(c.className).includes('ai-step')).length, 0,
    '步骤行不再散落在信息流里');
  // 折叠区在结论之前（过程在上、结论在下）
  assert.ok(group.children.indexOf(foldBody) < group.children.indexOf(conclusionWrap));
});

test('工具回合收口:模型直接作答（无步骤行）与失败轮都不折叠', async () => {
  const { ai, state } = await setup();
  const th = ai.createAiThread({ title: '不折叠' });
  state.activeThreadId = th.id;

  // 1) 一轮只有一条回复：没有可折叠的过程
  const plain = ai.beginAiTurn(th);
  ai.renderAiMessage('assistant', '直接给结论', { thread: th });
  ai.endAiTurn(th, plain);
  const plainGroup = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.equal(plainGroup.querySelector('.ai-turn-fold-body'), null, '直接作答无折叠区');
  const plainWrap = plainGroup.querySelector('.ai-turn-conclusion');
  assert.ok(plainWrap && plainWrap.querySelector('.ai-msg'), '直接作答案仍在回合容器内');

  // 2) 失败轮：错误气泡不折叠，保留失败态现场（重发按钮靠它定位）
  const failedTurn = ai.beginAiTurn(th);
  const doc = ai.renderAiMessage('user', '再试一次').ownerDocument;
  const step = doc.createElement('div');
  step.className = 'ai-step';
  ai.appendToThreadView(th, step);
  const failed = ai.renderAiMessage('assistant', '⚠️ 连接超时', { thread: th });
  failed.dataset.responseState = 'failed';
  ai.endAiTurn(th, failedTurn);
  assert.equal(th.containerEl.children.filter((c) => c.className === 'ai-turn-fold').length, 0);
  const failedGroup = th.containerEl.children.filter((c) => c.className === 'ai-turn-group').at(-1);
  assert.ok(failedGroup.contains(failed), '失败气泡保留在回合容器里');
  assert.ok(failedGroup.contains(step), '失败轮步骤保留在回合容器时间线里');
});

test('工具回合 entries:false 时不写粗粒度 entries：带输出的步骤由 agent 统一落库', async () => {
  const { ai, doc } = await setup();
  const th = ai.ensureDefaultAiThread();
  const bubble = doc.createElement('div');
  bubble.className = 'ai-msg assistant';
  bubble.dataset.role = 'assistant';
  const col = doc.createElement('div');
  col.className = 'ai-col';
  const body = doc.createElement('div');
  body.className = 'ai-body';
  col.appendChild(body);
  bubble.appendChild(col);
  const p = ai.aiRequest([{ role: 'user', content: '看端口' }], bubble, undefined, { thread: th, record: false, entries: false });
  const req = th.req;
  req.thinking = '先确认 443 有没有监听';
  ai.aiFinishHolder({
    requestId: req.id,
    finishReason: 'stop',
    toolCalls: [{ name: 'exec', arguments: '{"cmd":"ss -lntp"}' }],
  });
  await p;
  const entries = th.entries || [];
  assert.equal(entries.filter((e) => e.kind === 'thinking').length, 0, '思考由 agent 侧带耗时落库');
  assert.equal(entries.filter((e) => e.kind === 'tool').length, 0, '工具步骤由 agent 侧带退出码/输出落库');
});

test('只调用工具且有思考的轮次保留气泡，回合收口时展平成思考原子行并丢弃空气泡', async () => {
  const { ai, doc } = await setup();
  const th = ai.createAiThread({ title: '思考展平' });
  const token = ai.beginAiTurn(th);
  // 模拟收口前残留的旧版思考胶囊 + 空气泡（真实链路由 aiShowThinking 挂出）
  const bubble = ai.renderAiMessage('assistant', '', { thread: th });
  ai.aiShowThinking(bubble, '先确认 443 有没有监听', { startedAt: Date.now() - 3200 });
  ai.aiSealThinking(bubble);
  assert.ok(th.containerEl.contains(bubble), '思考胶囊先挂在回合容器气泡里，等收口展平');

  const step = doc.createElement('div');
  step.className = 'ai-step';
  step.dataset.tool = 'exec';
  step.dataset.status = 'ok';
  ai.appendToThreadView(th, step);
  const conclusion = ai.renderAiMessage('assistant', '结论：443 没监听', { thread: th });
  ai.endAiTurn(th, token);

  const group = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(group, '本轮过程收进回合容器');
  assert.equal(group.contains(bubble), false, '只调用工具的中间气泡不留在信息流里');
  const thinking = group.querySelector('.ai-turn-fold-body').querySelector('.ai-step-item[data-tool="thinking"]');
  assert.ok(thinking, '思考被展平成原子行');
  assert.match(thinking.querySelector('.ai-step-preview-text').textContent, /443/);
  assert.match(thinking.querySelector('.ai-step-detail-meta-left').textContent, /^思考片段 · \d+(\.\d)? 秒$/);
  assert.equal(group.querySelectorAll('.ai-avatar').length, 1, '整轮只有回合头 1 个 Logo，折叠区零头像');
  assert.ok(group.contains(conclusion), '结论在同一回合容器内');
});

test('tokenRateOf only reports a rate when generation time is measurable', async () => {
  const { ai } = await setup();
  assert.equal(ai.tokenRateOf(null), null);
  // 没有输出 / 没有计时 / 时长过短都视为不可用
  assert.equal(ai.tokenRateOf({ completionTokens: 0, genMs: 5000 }), null);
  assert.equal(ai.tokenRateOf({ completionTokens: 100, genMs: null }), null);
  assert.equal(ai.tokenRateOf({ completionTokens: 100, genMs: 150 }), null); // <200ms 是噪声
  // 正常:100 token / 2s = 50 tok/s
  assert.equal(ai.tokenRateOf({ completionTokens: 100, genMs: 2000 }), 50);
  // 边界:刚好 200ms 可用
  assert.equal(ai.tokenRateOf({ completionTokens: 20, genMs: 200 }), 100);
});

test('cacheHitRateOf handles the three protocol shapes and hides when unsupported', async () => {
  const { ai } = await setup();
  // 供应商完全不报缓存:返回 null(界面隐藏该行),不是 0
  assert.equal(ai.cacheHitRateOf({ promptTokens: 1000 }), null);
  assert.equal(ai.cacheHitRateOf(null), null);

  // OpenAI:promptTokens 已含 cached
  assert.equal(ai.cacheHitRateOf({ promptTokens: 1000, cacheReadTokens: 800 }, 'openai'), 0.8);
  // OpenAI 命中为 0:如实返回 0(真没命中),不是 null
  assert.equal(ai.cacheHitRateOf({ promptTokens: 1000, cacheReadTokens: 0 }, 'openai'), 0);

  // DeepSeek:命中与未命中分别是两个字段
  assert.equal(ai.cacheHitRateOf({ cacheReadTokens: 750, cacheWriteTokens: 250 }, 'openai'), 0.75);

  // Anthropic:input 不含缓存部分,分母要加回 read+write
  assert.equal(
    ai.cacheHitRateOf({ promptTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 100 }, 'anthropic'),
    800 / 1000,
  );

  // 异常口径:命中率 >100% 时封顶
  assert.equal(ai.cacheHitRateOf({ promptTokens: 100, cacheReadTokens: 900 }, 'openai'), 1);
  // 分母为 0 时不可计算
  assert.equal(ai.cacheHitRateOf({ promptTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null);
});

/* ================= P0 · AI 对话流式交互重构(D1-1 ~ D1-6)单测 =================
   这组用例守住的是「交互契约」,不是像素:焦点落点、空态卡的数量与卸载时机、
   块级增量冻结、思考胶囊保留、回底胶囊的新内容态、气泡菜单命令集、
   抽屉分组/计数/更多菜单、手动压缩入口禁用态,以及诊断快照随请求外发。 */

/// 构造带真实父子关系的助手气泡(makeBubble 的 parts 桩没有 parentElement,
/// 思考块要 insertBefore 到 .ai-body 之前,必须用真 DOM 结构)。
function liveBubble(hostEl, role = 'assistant') {
  const doc = hostEl.ownerDocument || hostEl;
  const bubble = doc.createElement('div');
  bubble.className = `ai-msg ${role}`;
  bubble.dataset.role = role;
  bubble.dataset.responseState = 'streaming';
  const col = doc.createElement('div');
  col.className = 'ai-col';
  const body = doc.createElement('div');
  body.className = 'ai-body';
  col.appendChild(body);
  const row = doc.createElement('div');
  row.className = 'ai-row';
  row.appendChild(col);
  bubble.appendChild(row);
  return bubble;
}

test('D1-1 打开即聚焦:切到 AI 页/打开面板时聚焦 #ai-input,抽屉展开时不抢焦点', async () => {
  const { ai, $ } = await setup();
  const input = $('#ai-input');
  const drawer = $('#ai-drawer');
  drawer.classList.add('hidden');
  input.ownerDocument.activeElement = null;
  ai.focusAiInput();
  assert.equal(input.ownerDocument.activeElement, input, '空闲态聚焦输入框');

  drawer.classList.remove('hidden');
  input.ownerDocument.activeElement = null;
  ai.focusAiInput();
  assert.equal(input.ownerDocument.activeElement, null, '抽屉展开时不抢焦点');
  drawer.classList.add('hidden');
});

test('D1-1 打开即聚焦:点右轨 #rail-ai / #rail-monitor 打开面板后触发器不拦焦点', async () => {
  const { ai, $, doc } = await setup();
  const input = $('#ai-input');
  $('#ai-drawer').classList.add('hidden');

  // 鼠标点触发器会把焦点落在按钮上,而按钮在 #ai-panel 之外 —— 打开面板时记录的
  // 触发器(triggerEl)是「打开动作」本身,不算用户主动移到面板外。
  // 现役触发器为右轨 #rail-ai / #rail-monitor 与状态栏监控条 #monitor-bar。
  for (const id of ['rail-ai', 'rail-monitor', 'monitor-bar']) {
    const trigger = doc.createElement();
    trigger.id = id;
    doc.activeElement = trigger;
    ai.focusAiInput(doc.activeElement);
    assert.equal(doc.activeElement, input, `点 #${id} 打开面板后焦点进入输入框`);
  }

  // 面板外的真实控件(终端输入等)仍然不抢:触发器之外的焦点一律尊重。
  const opened = doc.createElement();
  opened.id = 'rail-ai';
  const outside = doc.createElement();
  outside.id = 'some-terminal-input';
  doc.activeElement = outside;
  ai.focusAiInput(opened);
  assert.equal(doc.activeElement, outside, '用户在面板外控件上时不抢焦点');
});

test('D1-1 空态 3 卡:关联主机态与纯对话态各 3 颗可点卡,首句发出即卸载', async () => {
  const { ai, $, state } = await setup();
  $('#ai-drawer').classList.add('hidden');
  state.hosts = [{ id: 'h1', name: 'web-prod-01', host: '10.0.1.11' }];
  const th = ai.createAiThread({ title: '空态', scope: ['h1'] });
  ai.switchAiThread(th.id);
  ai.refreshAiEmptyGuide();

  const guide = th.containerEl.children.find((c) => c.className === 'ai-empty-guide');
  assert.ok(guide, '空对话渲染 .ai-empty-guide');
  const prompts = guide.children.find((c) => c.className === 'ai-empty-prompts');
  assert.equal(prompts.children.length, 3, '空态恰好 3 张引导卡');
  assert.ok(prompts.children.every((c) => c.className === 'ai-empty-card' && c.tagName !== 'DIV'), '三张卡都是 button');
  // 关联主机态:标题点名主机,文案指向运维任务
  assert.match(guide.innerHTML, /已关联 web-prod-01/);

  // 点卡只填草稿,不自动发请求
  prompts.children[0].listeners.get('click')();
  const input = $('#ai-input');
  assert.match(input.children[0].textContent, /排查最近 5 分钟的服务报错/, '点击引导卡填充对应提问');
  assert.equal(input.ownerDocument.activeElement, input, '填充后焦点回到输入框');

  // 首句发出(历史非空)→ 引导卡卸载
  th.history.push({ role: 'user', content: 'q' });
  ai.refreshAiEmptyGuide();
  assert.ok(!th.containerEl.children.some((c) => c.className === 'ai-empty-guide'), '首句发出后卸载引导卡');

  // 纯对话态换一套文案
  const chat = ai.createAiThread({ title: '纯对话', scope: [] });
  ai.switchAiThread(chat.id);
  ai.refreshAiEmptyGuide();
  const chatGuide = chat.containerEl.children.find((c) => c.className === 'ai-empty-guide');
  assert.ok(chatGuide);
  assert.match(chatGuide.innerHTML, /纯对话/);
  const chatPrompts = chatGuide.children.find((c) => c.className === 'ai-empty-prompts');
  assert.equal(chatPrompts.children.length, 3);
  assert.match(chatPrompts.children[0].innerHTML, /解释一段命令/, '纯对话态换一套引导卡');
});

test('D1-2 块级增量:已闭合块 DOM 冻结,只有末尾活跃块带 .ai-block-active', async () => {
  const { ai, $ } = await setup();
  const bubble = liveBubble($('#ai-messages'), 'assistant');
  ai.setAiBody(bubble, '第一段\n\n第二段', { incremental: true });
  const body = bubble.querySelector('.ai-body');
  assert.equal(body.__blocks.length, 2);
  assert.ok(!body.__blocks[0].classList.contains('ai-block-active'), '已闭合块不带活跃标记');
  assert.ok(body.__blocks[1].classList.contains('ai-block-active'), '末尾活跃块带渲染动效钩子');

  const frozenHtml = body.__blocks[0].innerHTML;
  ai.setAiBody(bubble, '第一段\n\n第二段还在增长', { incremental: true });
  assert.equal(body.__blocks[0].innerHTML, frozenHtml, '已闭合块不重排(划词/横滚稳定)');
  assert.match(body.__blocks[1].innerHTML, /第二段还在增长/);
});

test('D1-2 renderMarkdownBlocks:块切片的 closed 标记只对末尾未完结块为 false', () => {
  const blocks = renderMarkdownBlocks('a\n\nb\n\nc').blocks;
  assert.deepEqual(blocks.map((b) => b.closed), [true, true, false]);
  // 未闭合围栏 = 活跃块;闭合围栏即使位于末尾也算闭合
  assert.equal(renderMarkdownBlocks('```\nls\n').blocks.at(-1).closed, false);
  assert.equal(renderMarkdownBlocks('```\nls\n```').blocks.at(-1).closed, true);
});

test('D1-3 思考胶囊:流中单行摘要,收尾保留折叠胶囊并带耗时', async () => {
  const { ai, $ } = await setup();
  const bubble = liveBubble($('#ai-messages'), 'assistant');
  ai.aiShowThinking(bubble, '先看 nginx 配置\n再核对 keepalive 超时');
  const box = bubble.querySelector('.ai-thinking');
  assert.ok(box.classList.contains('streaming'));
  const summary = box.querySelector('.ai-thinking-summary');
  assert.equal(summary.textContent, '再核对 keepalive 超时', '流中摘要透出最新一行');
  assert.ok(summary.title, '完整摘要进 title,窄宽时也能看全');

  ai.aiSealThinking(bubble);
  assert.ok(!box.classList.contains('streaming'));
  assert.match(box.querySelector('.ai-thinking-label').textContent, /^已深度思考/);
  assert.equal(box.querySelector('.ai-thinking-summary').textContent, '', '正文开始后摘要让位');

  ai.finalizeThinking(bubble);
  assert.equal(bubble.querySelector('.ai-thinking'), box, '收尾不销毁思考块(可回看)');
  assert.match(box.querySelector('.ai-thinking-label').textContent, /^已深度思考( · \d+\.\ds)?$/);
});

test('D1-3 请求收尾不销毁思考块(aiFinishHolder 走 finalizeThinking)', async () => {
  const { ai, state, $ } = await setup();
  const th = ai.createAiThread({ title: '思考保留' });
  state.activeThreadId = th.id;
  const bubble = liveBubble($('#ai-messages'), 'assistant');
  th.containerEl.appendChild(bubble);
  const p = ai.aiRequest([{ role: 'user', content: 'hi' }], bubble, undefined, { thread: th });
  ai.aiShowThinking(bubble, '想想');
  ai.aiFinishHolder({ requestId: th.req.id, finishReason: 'stop' });
  await p;
  assert.ok(bubble.querySelector('.ai-thinking'), '回合结束后思考胶囊仍在气泡里');
});

test('D1-4 回底胶囊:未贴底有新内容时展开 data-has-new,回底后清除', async () => {
  const { ai, $ } = await setup();
  ai.bindAiScroll();
  const box = $('#ai-messages');
  const btn = $('#ai-scroll-bottom');
  box.scrollHeight = 1000;
  box.clientHeight = 400;
  box.scrollTop = 0;
  box.listeners.get('scroll')();

  ai.aiMarkNewContent();
  assert.equal(btn.dataset.hasNew, 'true', '未贴底 + 有新内容 → 胶囊态');
  assert.ok(btn.classList.contains('show'));
  assert.match(btn.getAttribute('aria-label'), /有新内容/);

  ai.aiForceStickScroll();
  assert.equal(btn.dataset.hasNew, undefined, '回底清除新内容态');
  assert.ok(!btn.classList.contains('show'));
});

test('D1-5 复制钮落在助手元信息行;气泡右键菜单命令集区分角色', async () => {
  const { ai, menus } = await setup();
  const th = ai.createAiThread({ title: '菜单' });
  ai.switchAiThread(th.id);
  const assistant = ai.renderAiMessage('assistant', '结论：容器网络不通');
  const meta = assistant.children.find((c) => c.className === 'ai-meta');
  assert.ok(meta.children.some((c) => c.className === 'ai-copy'), '复制钮在 .ai-meta 行内(与思考头零碰撞)');

  ai.openAiBubbleMenu(assistant, 20, 30);
  const assistantMenu = menus.at(-1);
  assert.equal(assistantMenu.label, '消息菜单');
  assert.equal(assistantMenu.items.filter((i) => i !== '-').map((i) => i.label).join('|'), '引用到输入框|重新生成|复制全文');

  const user = ai.renderAiMessage('user', '帮我看看 nginx');
  ai.openAiBubbleMenu(user, 20, 30);
  assert.equal(menus.at(-1).items.filter((i) => i !== '-').map((i) => i.label).join('|'), '编辑并重发|复制');
});

test('D1-5 编辑并重发:展开多行 textarea,保存后截断这一轮之后的历史', async () => {
  const { ai, state } = await setup();
  const th = ai.createAiThread({ title: '编辑' });
  state.activeThreadId = th.id;
  const user = ai.renderAiMessage('user', '旧问题');
  th.history.push({ role: 'user', content: '旧问题' }, { role: 'assistant', content: '旧回答' });

  ai.startEditUserBubble(user);
  const box = user.querySelector('.ai-edit-box');
  assert.ok(box, '展开 .ai-edit-box');
  assert.ok(user.classList.contains('editing'), '编辑态隐藏原正文');
  const input = box.querySelector('.ai-edit-input');
  assert.equal(input.value, '旧问题', '预填原文');
  assert.equal(input.rows, 2, '多行输入');

  input.value = '改过的问题';
  box.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  assert.equal(th.history.map((m) => m.role).join(','), 'user', '保存时截断后续轮次');
  assert.equal(th.history[0].content, '改过的问题', '用新文本重发');
});

test('D1-5 代码块菜单「存为常用命令」直通 snippets 创建流程', async () => {
  const { ai, snippetsSaved } = await setup();
  const th = ai.createAiThread({ title: '命令' });
  ai.switchAiThread(th.id);
  const bubble = ai.renderAiMessage('assistant', '先看配置:\n\n```\nsystemctl reload nginx\n```');
  await ai.handleAiCodeAction(bubble, 0, 'snippet');
  assert.equal(snippetsSaved.join('|'), 'systemctl reload nginx', '命令原文进常用命令');
});

test('D1-6 抽屉:四段分组、轻计数、行式列表与 ⋯ 更多菜单(P0 动作集)', async () => {
  const { ai, $, menus } = await setup();
  const now = Date.now();
  const thToday = ai.createAiThread({ title: '今天的事' });
  thToday.updatedAt = now;
  const thOld = ai.createAiThread({ title: '上个月' });
  thOld.updatedAt = now - 40 * 24 * 3600 * 1000;
  const thPinned = ai.createAiThread({ title: '置顶会话' });
  thPinned.pinned = true;
  thPinned.updatedAt = now - 40 * 24 * 3600 * 1000;

  assert.equal(ai.threadGroupOf(thToday, now), 'today');
  assert.equal(ai.threadGroupOf(thOld, now), 'older');
  assert.equal(ai.threadGroupOf(thPinned, now), 'pinned');

  ai.renderAiDrawer('');
  assert.equal($('#ai-drawer-count').textContent, '3', '抽屉头轻计数 = 会话总数');

  ai.renderAiDrawer('今天');
  assert.equal($('#ai-drawer-count').textContent, '1 / 3', '过滤态显示命中/总数');
  ai.renderAiDrawer('');

  ai.openDrawerMoreMenu($('#ai-drawer-more'));
  const more = menus.at(-1);
  assert.equal(more.label, '更多管理操作');
  assert.equal(more.items.map((i) => (i === '-' ? '~' : i.label)).join('|'),
    '批量管理|~|清理空对话|清空当前对话|清空非置顶历史', '① 常用编辑 / ⑤ 危险各成一组,中间一条分隔线');
});

test('P1 漏斗筛选：当前主机按交集命中，筛选态计数显示 命中/总数，漏斗点亮 + 1 枚过滤标签', async () => {
  const { ai, $, state } = await setup();
  state.hosts = [{ id: 'h-a', name: 'edge-hk-01', host: '10.0.0.1' }];
  const a = ai.createAiThread({ title: 'A', scope: ['h-a'] });
  const b = ai.createAiThread({ title: 'B' }); // 纯对话
  const c = ai.createAiThread({ title: 'C', scope: ['h-a'] });
  c.pinned = true;
  assert.ok(a && b && c);

  ai.setAiDrawerFilter('host');
  assert.equal($('#ai-drawer-count').textContent, '2 / 3', '当前主机 = 交集命中（A、C）');
  assert.equal($('#ai-drawer-filter').classList.contains('active'), true, '漏斗图标高亮 --accent');
  assert.equal($('#ai-drawer-filter-chip').classList.contains('hidden'), false, '激活非「全部」时出过滤标签');
  assert.equal($('#ai-drawer-filter-chip-label').textContent, '当前主机');

  ai.setAiDrawerFilter('chat');
  assert.equal($('#ai-drawer-count').textContent, '1 / 3');

  ai.setAiDrawerFilter('pinned');
  assert.equal($('#ai-drawer-count').textContent, '1 / 3');
  assert.equal($('#ai-drawer-filter-chip-label').textContent, '已置顶');

  ai.setAiDrawerFilter('all');
  assert.equal($('#ai-drawer-count').textContent, '3', '复位后回到纯总数');
  assert.equal($('#ai-drawer-filter').classList.contains('active'), false);
  assert.equal($('#ai-drawer-filter-chip').classList.contains('hidden'), true);
});

test('P1 全文搜索：命中行渲染 1 行片段 + <mark>，空结果精确文案', async () => {
  const { ai, $ } = await setup();
  const t = ai.createAiThread({ title: '日志排查' });
  t.history.push({ role: 'user', content: '看看 worker_connections 是不是设太小了' });
  t.entries.push({ kind: 'tool', name: 'tail_file', command: 'tail -n 50 /var/log/nginx/error.log' });

  ai.renderAiDrawer('worker_connections');
  const list = $('#ai-drawer-list');
  const snippets = list.querySelectorAll('.ai-drawer-row-snippet');
  assert.equal(snippets.length, 1, '命中行下方 1 行片段');
  assert.match(snippets[0].innerHTML, /<mark>worker_connections<\/mark>/, '命中词 <mark> 高亮');

  ai.renderAiDrawer('tail -n 50');
  assert.equal(list.querySelectorAll('.ai-drawer-row-snippet').length, 1, '命令也参与全文搜索');

  ai.renderAiDrawer('绝对不存在的词');
  assert.equal(list.textContent, '未找到匹配的对话', '空结果精确文案');
});

test('P1 批量管理：行首复选框 + 底栏已选计数，批量删除给 10s 撤销并可恢复', async () => {
  const { ai, $, state, toasts } = await setup();
  const a = ai.createAiThread({ title: 'A' });
  const b = ai.createAiThread({ title: 'B' });
  ai.createAiThread({ title: 'C' });
  assert.ok(a && b);

  ai.setBatchMode(true);
  assert.equal($('#ai-batch-bar').classList.contains('hidden'), false, '批量底栏浮现');
  const rows = $('#ai-drawer-list').querySelectorAll('.ai-drawer-row');
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.querySelector('.ai-drawer-row-check')), '每行左显复选框（走全局暗色复选框样式）');

  ai.toggleBatchThread(b.id, true);
  assert.equal($('#ai-batch-count').textContent, '已选 1 项');
  assert.equal($('#ai-batch-delete').disabled, false);

  const removed = await ai.requestBatchDelete();
  assert.equal(removed, 1);
  assert.equal(state.aiThreads.has(b.id), false);
  const tip = toasts.at(-1);
  assert.match(tip.message, /批量删除 1 条对话/);
  assert.equal(tip.opts?.countdown, true, '带 10s 倒计时视觉反馈');
  assert.equal(tip.opts?.action?.label, '撤销');

  tip.opts.action.run();
  assert.equal(state.aiThreads.has(b.id), true, '撤销后会话回来');
});

test('P1 行菜单:置顶 / 重命名 / 导出 Markdown / 复制为 Markdown / 清空（仅活动）/ 删除,按 5 组排序', async () => {
  const { ai, $, menus, state, copies, calls } = await setup();
  const a = ai.createAiThread({ title: 'A' });
  state.activeThreadId = a.id;
  ai.renderAiDrawer('');
  const row = $('#ai-drawer-list').querySelector('.ai-drawer-row');
  // 行右键与悬浮 ⋯ 共用同一个菜单：这里直接触发 contextmenu（⋯ 上挂了两个 click 监听，
  // 轻量 DOM mock 每种事件只保留最后一个，用它断言会打不到 openMenu）。
  row.listeners.get('contextmenu')({ stopPropagation() {}, preventDefault() {}, currentTarget: row });

  const menu = menus.at(-1);
  assert.equal(menu.label, '会话菜单');
  assert.equal(JSON.stringify(menu.items.map((i) => (i === '-' ? '~' : i.label))),
    JSON.stringify(['置顶对话', '重命名', '~', '导出 Markdown…', '~', '复制为 Markdown', '~', '清空当前对话', '删除对话']),
    '① 常用编辑 → ② 文件操作(导出) → ④ 复制/移动 → ⑤ 危险');
  assert.equal(menu.items[6], '-', '复制动作与清空/删除之间保留分隔线');

  menu.items[0].run();
  assert.equal(a.pinned, true, '置顶生效');
  await menu.items[5].run();
  assert.match(copies.at(-1), /^# A/, '复制内容是可用的 Markdown');
  await menu.items[3].run();
  assert.ok(calls.some((c) => c.channel === 'ai:threadsExport'), '导出走保存对话框 IPC');
});

test('P1 输入侧凭据守卫：命中不静默外发，二选一后按脱敏/原文发送', async () => {
  const { ai, $, calls, composer, toasts } = await setup();
  // 与真实启动路径一致：先有默认会话，再往编辑器写草稿（否则建线程时会把草稿清掉）。
  ai.ensureDefaultAiThread();
  composer.setComposerText('export PASSWORD="hunter2" && echo ok', $('#ai-input'));
  assert.match(composer.getComposerText($('#ai-input')), /hunter2/, '草稿确实写进了编辑器');
  assert.equal(ai.savedAiModelId(), 'm1', '模型已配置');
  await ai.aiSend();
  assert.ok(calls.some((c) => c.channel === 'ai:chat') === false,
    `命中凭据时不得直接把草稿发给模型（channels: ${calls.map((c) => c.channel).join(',')}）`);
  assert.match($('#ai-chip-warn-text').textContent, /(口令键值|凭据)/, '警示条说明命中的类别');
  assert.equal($('#ai-chip-warn').dataset.mode, 'secret');
  assert.equal($('#ai-chip-warn').classList.contains('hidden'), false, '展开内联警示条');
  assert.equal($('#ai-send').disabled, true, '阻断态同步禁用发送钮');

  const redactPending = ai.redactComposerDraft();
  await redactPending;
  assert.match(composer.getComposerText($('#ai-input')), /\[已脱敏\]/);
  ai.hideAiChipWarn();
  assert.equal($('#ai-chip-warn').dataset.mode, 'scope');

  const pending = ai.aiSend(null, undefined, { secretAck: true });
  await flush();
  const sent = calls.filter((c) => c.channel === 'ai:chat').at(-1);
  assert.ok(sent, '确认后正常发出');
  assert.ok(!JSON.stringify(sent.payload.messages).includes('hunter2'), '脱敏后的正文不含明文口令');
  const holder = ai.activeAiThread()?.req;
  if (holder) ai.aiFinishHolder({ requestId: holder.id, finishReason: 'stop' });
  await pending;
});

test('P1 手打 @主机:/私钥 路径命中 Deny 时硬拦发送', async () => {
  let denyPaths = [];
  const { ai, $, calls, composer } = await setup((channel, payload) => {
    if (channel === 'ai:guard-path') return { policies: (payload.paths || []).map(() => 'deny') };
    return { requestId: payload?.requestId };
  });
  denyPaths = ['/root/.ssh/id_ed25519'];
  ai.ensureDefaultAiThread();
  composer.setComposerText('帮我看看 @edge-hk-01:/root/.ssh/id_ed25519 这个文件', $('#ai-input'));
  const before = calls.filter((c) => c.channel === 'ai:chat').length;
  await ai.aiSend();
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, before, 'Deny 路径不得发出');
  assert.ok(denyPaths.length);
});

test('P1 双轨持久化：用户/助手消息进 entries，脏会话走 ai:threadsSave，删除走 ai:threadsDelete', async () => {
  const { ai, $, state, calls, composer } = await setup();
  const th = ai.ensureDefaultAiThread();
  composer.setComposerText('排查 502', $('#ai-input'));
  const pending = ai.aiSend();
  await flush();
  assert.ok(th.entries.some((e) => e.kind === 'message' && e.role === 'user' && e.text.includes('502')), '用户消息进 UI 时间线');
  assert.ok(calls.some((c) => c.channel === 'ai:threadsSave'), '脏会话落盘');

  const req = th.req;
  if (req) {
    req.acc = '先看 error.log';
    ai.aiFinishHolder({ requestId: req.id, finishReason: 'stop' });
  }
  await pending;
  await flush();
  assert.ok(th.entries.some((e) => e.kind === 'message' && e.role === 'assistant'), '助手回复也进 entries');

  ai.createAiThread({ title: 'B' });
  await ai.deleteAiThread(th.id);
  assert.ok(calls.some((c) => c.channel === 'ai:threadsDelete' && c.payload.ids.includes(th.id)), '删除同步磁盘');
  assert.equal(state.aiThreads.has(th.id), false);
});

test('D1-6 压缩改走 `/compact` 斜杠指令:旧浮层按钮已移除,直接输入被拦成命令', async () => {
  // 静态契约:上下文浮层底部那枚「立即压缩较早对话」按钮已随斜杠指令上线删除
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.ok(!html.includes('ai-ctx-compact'), '旧手动压缩按钮已从 index.html 移除');

  const { ai, $, state, calls, composer, toasts } = await setup();
  const th = ai.ensureDefaultAiThread();

  // 1. 历史还不够长:只给提示,绝不把指令当消息发给模型
  th.history.push({ role: 'user', content: 'only one' });
  composer.setComposerText('  /COMPACT  ', $('#ai-input'));
  await ai.aiSend();
  assert.equal(composer.getComposerText($('#ai-input')), '', '指令被消费后输入框清空(大小写/空格都认)');
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, 0, '`/compact` 不会被当成普通消息发出');
  assert.ok(toasts.some((t) => /还没有可压缩的较早轮次/.test(t.message)), '给出「没得压缩」的提示');

  // 2. 忙碌态不硬压:提示生成结束后再压
  th.req = { id: 'busy' };
  composer.setComposerText('/compact', $('#ai-input'));
  await ai.aiSend();
  assert.ok(toasts.some((t) => /生成结束后才能压缩较早对话/.test(t.message)), '忙碌态给出可执行提示');
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, 0, '忙碌态也不会外发指令');
  th.req = null;

  // 3. 有可压缩轮次:指令直接触发压缩,历史被摘要替换
  th.history = [];
  fillHistory(ai, th, { turns: 6 });
  const before = th.history.length;
  composer.setComposerText('/compact', $('#ai-input'));
  const sent = ai.aiSend();
  const summaryReq = state.aiReq;
  assert.ok(summaryReq, '压缩请求占住会话');
  summaryReq.acc = '用户排查了磁盘,发现 /var 占用 90%。';
  ai.aiFinishHolder({ requestId: summaryReq.id, finishReason: 'stop' });
  await sent;
  assert.ok(th.history.length < before, '较早轮次被摘要替换');
  assert.match(th.history[0].content, /此前对话摘要/);
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, 1, '只有摘要请求,没有把 /compact 发出去');
  assert.match(calls.filter((c) => c.channel === 'ai:chat')[0].payload.messages[0].content, /对话压缩器/);
});

test('#rp-diag-ai:诊断请求携带 #rp-diag-raw 原始错误快照', async () => {
  const { ai, $, state, calls } = await setup();
  state.activeId = 's1';
  state.sessions.set('s1', {
    sessionId: 's1', status: 'connected', lastCmd: '', lastOutput: '',
    host: { id: 'h1', name: 'web-prod-01' },
  });
  const p = ai.aiDiagnose('ssh: connect to host 10.0.1.11 port 22: Connection refused');
  await flush();
  const chat = calls.filter((c) => c.channel === 'ai:chat').at(-1);
  const prompt = chat.payload.messages.at(-1).content;
  assert.match(prompt, /连接\/会话错误快照/);
  assert.match(prompt, /Connection refused/);
  ai.aiFinishHolder({ requestId: state.aiThreads.get(state.activeThreadId).req.id, finishReason: 'stop' });
  await p;
});

test('P0 多机空态:范围 ≥ 2 台时切「多机协同」3 卡并显示 首台、次台 +M', async () => {
  const { ai, $, state } = await setup();
  $('#ai-drawer').classList.add('hidden');
  state.hosts = [
    { id: 'h1', name: 'web-prod-01', host: '10.0.1.11' },
    { id: 'h2', name: 'db-prod-02', host: '10.0.1.12' },
    { id: 'h3', name: 'cache-redis-03', host: '10.0.2.21' },
  ];
  const th = ai.createAiThread({ title: '多机空态', scope: ['h1', 'h2', 'h3'] });
  ai.switchAiThread(th.id);
  ai.refreshAiEmptyGuide();

  const guide = th.containerEl.children.find((c) => c.className === 'ai-empty-guide');
  assert.ok(guide, '多机空对话也渲染引导卡');
  assert.match(guide.innerHTML, /多机协同 · 已选 3 台（web-prod-01、db-prod-02 \+1）/, '抬头按首台、次台 +M 展示');
  const prompts = guide.children.find((c) => c.className === 'ai-empty-prompts');
  assert.equal(prompts.children.length, 3, '多机态恰好 3 张专属卡');
  assert.match(prompts.children[0].innerHTML, /横向对比负载与磁盘/);
  assert.match(prompts.children[1].innerHTML, /跨机检查统一服务状态/);
  assert.match(prompts.children[2].innerHTML, /比对关键配置文件差异/);
});

test('P0 抽屉全主机搜索:范围内任一主机名/标签都能命中该会话', async () => {
  const { ai, $, state } = await setup();
  state.hosts = [
    { id: 'h1', name: 'web-prod-01', host: '10.0.1.11', tags: ['prod'] },
    { id: 'h2', name: 'db-prod-02', host: '10.0.1.12', tags: ['prod'] },
    { id: 'h3', name: 'cache-redis-03', host: '10.0.2.21' },
  ];
  const multi = ai.createAiThread({ title: '跨主机排查', scope: ['h1', 'h2'] });
  ai.createAiThread({ title: '缓存排查', scope: ['h3'] });
  ai.openAiDrawer();
  const list = $('#ai-drawer-list');
  const rows = () => list.children.filter((c) => (c.className || '').includes('ai-drawer-row'));
  ai.renderAiDrawer('db-prod-02');
  assert.equal(rows().length, 1, '按第二台主机名搜索命中多机会话');
  assert.equal(rows()[0].dataset.threadId, multi.id);
  ai.renderAiDrawer('cache-redis');
  assert.equal(rows().length, 1, '按另一台主机名命中对应会话');
  ai.renderAiDrawer('prod');
  assert.equal(rows().length, 1, '按主机标签索引命中多机会话');
  assert.equal(rows()[0].dataset.threadId, multi.id);
  ai.renderAiDrawer('不会命中');
  assert.match(list.innerHTML, /未找到匹配的对话/, '精确搜索空态文案不变');
});

/* ================= 第 1 轮评审打回项的行为级回归 =================
   每条都对应评审 comment 里点名的一个缺陷：范围切换后引导卡不刷新、重生成
   重复用户气泡、同帧思考帧被吞、更多菜单禁用态与可删集合不一致、行菜单
   Esc 关闭后 ⋯ 常显、多机折叠头缺主机/失败计数。 */

test('评审#1 空态引导卡随 scope 变化重建(0 → 1 → 3 → 0 台)', async () => {
  const { ai, $, state } = await setup();
  $('#ai-drawer').classList.add('hidden');
  state.hosts = [
    { id: 'h1', name: 'web-prod-01', host: '10.0.1.11' },
    { id: 'h2', name: 'db-prod-02', host: '10.0.1.12' },
    { id: 'h3', name: 'cache-03', host: '10.0.2.30' },
  ];
  const th = ai.createAiThread({ title: '范围切换', scope: [] });
  ai.switchAiThread(th.id);
  const guides = () => th.containerEl.children.filter((c) => c.className === 'ai-empty-guide');
  const guide = () => guides()[0];

  ai.refreshAiEmptyGuide();
  assert.match(guide().innerHTML, /纯对话/, '0 台 → 纯对话引导');
  const sig0 = guide().dataset.scopeSig;

  th.scope = ['h1'];
  ai.refreshAiEmptyGuide();
  assert.match(guide().innerHTML, /已关联 web-prod-01/, '1 台 → 关联主机引导');
  assert.notEqual(guide().dataset.scopeSig, sig0, '签名随范围变化');

  th.scope = ['h1', 'h2', 'h3'];
  ai.refreshAiEmptyGuide();
  assert.match(guide().innerHTML, /多机协同 · 已选 3 台/, '3 台 → 多机协同引导');

  th.scope = [];
  ai.refreshAiEmptyGuide();
  assert.match(guide().innerHTML, /纯对话/, '回到 0 台 → 纯对话引导');
  assert.equal(guides().length, 1, '始终只有一块引导卡');
});

test('评审#2 重新生成:用户气泡不重复、旧步骤摘除、mentions 与模式保留', async () => {
  const { ai, state, doc } = await setup();
  const th = ai.createAiThread({ title: '重生成' });
  state.activeThreadId = th.id;
  const mentions = [{ hostKey: 'h1', label: 'web-prod-01' }];
  const user = ai.renderAiMessage('user', '查一下 nginx', { mentions });
  user.dataset.aiMode = 'diagnose';
  user.dataset.aiMd = '1';
  const step = doc.createElement('div');
  step.className = 'ai-step';
  th.containerEl.appendChild(step);
  const answer = ai.renderAiMessage('assistant', '旧回答');
  th.history.push({ role: 'user', content: '查一下 nginx' }, { role: 'assistant', content: '旧回答' });

  assert.equal(ai.regenerateLastAnswer(), true);

  const msgs = th.containerEl.children.filter((c) => String(c.className).startsWith('ai-msg'));
  assert.equal(msgs.filter((c) => c.dataset.role === 'user').length, 1, '用户气泡不重复');
  assert.ok(!th.containerEl.children.includes(user), '原用户气泡被摘掉(由 aiSend 重新渲染)');
  assert.ok(!th.containerEl.children.includes(step), '上一轮的步骤行一起摘掉');
  assert.ok(!th.containerEl.children.includes(answer), '旧助手回复已移除');
  const fresh = msgs.find((c) => c.dataset.role === 'user');
  assert.notEqual(fresh, user, '重发的是新渲染的用户气泡');
  assert.equal(fresh.__mentions?.[0]?.hostKey, 'h1', '@主机 mentions 保留');
  assert.equal(fresh.dataset.aiMode, 'diagnose', '诊断模式保留');
  assert.equal(fresh.dataset.aiMd, '1', 'Markdown 渲染标记保留');
  assert.equal(th.history.map((m) => m.role).join(','), 'user', '历史只留这条用户消息,等待新回复');
});

test('评审#5 thinking → done 同帧:收尾前同步刷出排队思考帧,内容不丢', async () => {
  const { ai, state, $, cancelledFrames } = await setup();
  const th = ai.createAiThread({ title: '同帧' });
  state.activeThreadId = th.id;
  const bubble = liveBubble($('#ai-messages'), 'assistant');
  th.containerEl.appendChild(bubble);
  const pending = ai.aiRequest([{ role: 'user', content: 'hi' }], bubble, undefined, { thread: th });
  const { holder: h } = ai.findRequestHolder(th.req.id);
  // 模拟 entry.js 的现场:思考帧已攒好并排进 rAF(h.thinkRaf 有值),节点还没建。
  h.thinking = '第一步：先看 nginx 配置';
  h.thinkStartedAt = Date.now() - 1600;
  h.thinkRaf = 777;

  ai.aiFinishHolder({ requestId: th.req.id, finishReason: 'stop' });
  await pending;

  const box = bubble.querySelector('.ai-thinking');
  assert.ok(box, '同帧收尾不会把思考块吞掉');
  assert.match(box.querySelector('.ai-thinking-text').textContent, /先看 nginx 配置/);
  assert.match(box.querySelector('.ai-thinking-label').textContent, /已深度思考 · 1\.\ds/, '耗时按首帧时刻计');
  assert.ok(cancelledFrames.includes(777), '排队的帧被取消,不会在收尾后再写 DOM');
});

test('评审#7 抽屉 ⋯ 菜单禁用态与实际可清理集合一致(活动会话不计入)', async () => {
  const { ai, $, menus } = await setup();
  const act = ai.createAiThread({ title: '活动空会话' });
  ai.switchAiThread(act.id);
  ai.openDrawerMoreMenu($('#ai-drawer-more'));
  const first = menus.at(-1).items;
  assert.equal(first.find((i) => i.command === 'ai.thread.purgeEmpty').disabled, true, '只剩活动空会话 → 禁止清理空对话');
  assert.equal(first.find((i) => i.command === 'ai.thread.purgeUnpinned').disabled, true, '没有非置顶历史可清');

  const other = ai.createAiThread({ title: '另一个空会话' });
  ai.switchAiThread(other.id);
  ai.openDrawerMoreMenu($('#ai-drawer-more'));
  const second = menus.at(-1).items;
  assert.equal(second.find((i) => i.command === 'ai.thread.purgeEmpty').disabled, false, '有非活动空会话 → 可清理');
  assert.equal(second.find((i) => i.command === 'ai.thread.purgeUnpinned').disabled, false, '有非置顶会话 → 可清理');
});

test('评审#7 行菜单关闭钩子:Esc/点外关闭后 .menu-open 一并复位', async () => {
  const { ai, $, menus } = await setup();
  ai.createAiThread({ title: '行菜单' });
  ai.openAiDrawer();
  ai.renderAiDrawer('');
  const row = $('#ai-drawer-list').children.find((c) => String(c.className).includes('ai-drawer-row'));
  assert.ok(row, '抽屉渲染出会话行');
  row.listeners.get('contextmenu')({ stopPropagation() {}, preventDefault() {}, currentTarget: row });
  assert.ok(row.classList.contains('menu-open'), '菜单打开时 ⋯ 常显');
  const menu = menus.at(-1);
  assert.equal(typeof menu.onClose, 'function', '行菜单注册了关闭钩子');
  menu.onClose();
  assert.ok(!row.classList.contains('menu-open'), '关闭后(含 Esc)恢复常态 0 钮');
});

test('评审#4 多机回合折叠头:主机数 + 步数 + 失败步数', async () => {
  const { ai, state, doc } = await setup();
  const th = ai.createAiThread({ title: '折带头' });
  state.activeThreadId = th.id;
  const token = ai.beginAiTurn(th);
  ai.setTurnScope(th, { text: '3 台主机 · 手动确认', hosts: ['dev-1', 'dev-2', 'dev-3'], totalHosts: 3, modeLabel: '手动确认', multi: true, tip: 'dev-1、dev-2、dev-3' });
  const addStep = (host, status) => {
    const step = doc.createElement('div');
    step.className = 'ai-step';
    step.dataset.tool = 'exec';
    step.dataset.status = status;
    ai.appendToThreadView(th, step);
    const badge = doc.createElement('span');
    badge.className = 'ai-step-host-prefix';
    badge.textContent = '@' + host;
    step.appendChild(badge);
    return step;
  };
  ['dev-1', 'dev-2', 'dev-3'].forEach((h) => addStep(h, 'ok'));
  addStep('dev-2', 'error');
  const keep = ai.renderAiMessage('assistant', '三台主机结论：仅 dev-2 失败', { thread: th });
  ai.endAiTurn(th, token);

  const group = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(group, '本轮过程收进回合容器');
  const foldBody = group.querySelector('.ai-turn-fold-body');
  assert.ok(foldBody, '过程折叠区存在');
  const head = group.querySelector('.ai-turn-fold-head');
  assert.match(head.children[0].textContent, /^工作了 \d+ 秒$/, '一级折叠头是中文耗时文案');
  assert.equal(head.querySelector('.ai-turn-fold-fail').textContent, ' · 1 失败', '失败数用 danger 色单独成段');
  const summary = foldBody.querySelector('.ai-turn-summary-row');
  const summaryText = summary.querySelector('.ai-turn-summary-text');
  assert.equal(summaryText.children[0].textContent, '3 台主机 · 4 条命令',
    '汇总行点出主机数与命令数');
  assert.equal(summaryText.children[1].textContent, ' · 1 失败', '失败数用 danger 色跟在命令数后');
  assert.equal(th.containerEl.children.filter((c) => String(c.className).includes('ai-step')).length, 0,
    '步骤行已收进回合时间线');
  const scope = group.querySelector('.ai-turn-scope');
  assert.equal(scope.querySelector('.ai-turn-scope-text').textContent, '3 台主机 · 手动确认', '正常作用域并入第 2 行');
  assert.equal(scope.dataset.multi, 'true');
});

test('评审#4 折叠头主机数取「作用域声明台数」与「实际跑过的主机」较大值', async () => {
  const { ai, state, doc } = await setup();
  const th = ai.createAiThread({ title: '不可达主机' });
  state.activeThreadId = th.id;
  const token = ai.beginAiTurn(th);
  // 作用域声明 3 台（实际只在一台跑过：另两台不可达）
  ai.setTurnScope(th, { text: '3 台主机 · 手动确认', hosts: ['dev-1', 'dev-2', 'dev-3'], totalHosts: 3, modeLabel: '手动确认', multi: true, tip: 'dev-1、dev-2、dev-3' });
  const step = doc.createElement('div');
  step.className = 'ai-step';
  step.dataset.tool = 'exec';
  step.dataset.status = 'ok';
  ai.appendToThreadView(th, step);
  const badge = doc.createElement('span');
  badge.className = 'ai-step-host-prefix';
  badge.textContent = '@dev-1';
  step.appendChild(badge);
  const keep = ai.renderAiMessage('assistant', '只有 dev-1 可达，其余两台连接超时', { thread: th });
  ai.endAiTurn(th, token);

  const group = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  const head = group.querySelector('.ai-turn-fold-head');
  assert.match(head.children[0].textContent, /^工作了 \d+ 秒$/);
  const summary = group.querySelector('.ai-turn-summary-row');
  assert.equal(summary.querySelector('.ai-turn-summary-text').children[0].textContent, '3 台主机 · 1 条命令',
    '不可达主机也要计入台数，靠第 2 行作用域声明兜底');
});

// ── 第 1 轮评审修复回归（D1-6 / D2-1 / D2-3）───────────────────────────────

test('toolCallSummary 从 JSON 字符串参数里取 cmd / path，不再持久化空命令', async () => {
  const { ai } = await setup();
  assert.equal(ai.toolCallSummary({ name: 'exec', arguments: '{"cmd":"ss -lntp"}' }).command, 'ss -lntp');
  assert.equal(
    ai.toolCallSummary({ name: 'read_file', arguments: '{"path":"/var/log/nginx/error.log"}' }).command,
    '/var/log/nginx/error.log',
  );
  // 已被解析成对象（agent 内部形态）同样可用
  assert.equal(ai.toolCallSummary({ tool: 'exec', args: { cmd: 'df -h' } }).command, 'df -h');
  // 非法 JSON 不能抛，也不能写出假命令
  assert.equal(ai.toolCallSummary({ name: 'exec', arguments: '{oops' }).command, '');
});

test('agent 模式 record:false 时思考 / 工具步骤仍完整落入 entries（带真实命令）', async () => {
  const { ai, doc } = await setup();
  const th = ai.ensureDefaultAiThread();
  // 真实气泡结构（.ai-msg > .ai-col > .ai-body）：思考胶囊要挂在 .ai-body 之前
  const bubble = doc.createElement('div');
  bubble.className = 'ai-msg assistant';
  bubble.dataset.role = 'assistant';
  const col = doc.createElement('div');
  col.className = 'ai-col';
  const body = doc.createElement('div');
  body.className = 'ai-body';
  col.appendChild(body);
  bubble.appendChild(col);
  const p = ai.aiRequest([{ role: 'user', content: '看端口' }], bubble, undefined, { thread: th, record: false });
  const req = th.req;
  req.thinking = '先确认 443 有没有监听';
  ai.aiFinishHolder({
    requestId: req.id,
    finishReason: 'stop',
    toolCalls: [{ name: 'exec', arguments: '{"cmd":"ss -lntp | grep 443"}' }],
  });
  await p;
  const entries = th.entries || [];
  const thinking = entries.find((e) => e.kind === 'thinking');
  assert.ok(thinking && /443/.test(thinking.text), '思考条目落库');
  const tool = entries.find((e) => e.kind === 'tool');
  assert.ok(tool, '工具步骤落库');
  assert.equal(tool.command, 'ss -lntp | grep 443', '命令来自 JSON arguments.cmd');
  assert.equal(entries.some((e) => e.kind === 'message' && e.role === 'assistant'), false,
    '本轮 record:false 不写助手消息（由 agent 回合自己补写）');
});

test('输入 db_pwd=… 的草稿必须先打 ai:redact IPC 并拦下明文外发（第 2 轮评审回归）', async () => {
  const { ai, $, calls, composer } = await setup((channel, payload) => {
    if (channel === 'ai:redact') {
      return { text: payload.text, count: payload.text.includes('db_pwd') ? 1 : 0 };
    }
    return { requestId: payload.requestId };
  });
  ai.ensureDefaultAiThread();
  composer.setComposerText('检查一下 db_pwd=' + 'hunter2' + ' 为什么连不上', $('#ai-input'));
  await ai.aiSend();
  assert.ok(calls.some((c) => c.channel === 'ai:redact'), 'JS 镜像命中后必须走 Rust 权威检测');
  assert.equal(calls.some((c) => c.channel === 'ai:chat'), false, '明文口令不得外发');
  assert.equal($('#ai-chip-warn').dataset.mode, 'secret');
  assert.equal($('#ai-send').disabled, true, '警示条出现时发送钮同步禁用');
});

test('messageEntryOf 保留 chip.label（term/snap 历史标签不丢）', async () => {
  const { ai } = await setup();
  const entry = ai.messageEntryOf('看下这个', {
    chips: [
      { type: 'chip', kind: 'term', label: '>_ 终端选区 · 3 行', text: 'a\nb' },
      { type: 'chip', kind: 'snap', label: '指标快照 · CPU 96%', text: 'CPU 96%' },
      { type: 'chip', kind: 'host', hostKey: 'h1', hostName: 'edge-hk-01', label: 'edge-hk-01' },
    ],
  });
  assert.equal(entry.chips.length, 3);
  assert.equal(entry.chips[0].label, '>_ 终端选区 · 3 行');
  assert.equal(entry.chips[1].label, '指标快照 · CPU 96%');
  assert.equal(entry.chips[0].text, 'a\nb');
  assert.equal(entry.chips[2].hostName, 'edge-hk-01');
});

test('切回历史会话按 entries 懒渲染：消息 + 折叠思考 + 工具步骤 + chip 全都在', async () => {
  const { ai } = await setup();
  const th = ai.createAiThread({ title: '历史 502' });
  th.entries = [
    {
      kind: 'message',
      role: 'user',
      text: '排查 @edge-hk-01 的 502',
      mentions: [{ hostKey: 'h1', label: 'edge-hk-01' }],
      chips: [{ kind: 'file', hostKey: 'h1', hostName: 'edge-hk-01', path: '/etc/nginx/nginx.conf', redact: true }],
    },
    {
      kind: 'message',
      role: 'user',
      text: '这一段报错什么意思',
      mentions: [],
      chips: [
        { kind: 'term', hostKey: 'h1', label: '>_ 终端选区 · 3 行', text: 'a\nb\nc' },
        { kind: 'snap', hostKey: '', label: '指标快照 · CPU 96% · 内存 88%', text: 'CPU 96% 内存 88%' },
      ],
    },
    { kind: 'thinking', text: '先看 upstream 是否活着' },
    { kind: 'tool', name: 'exec', command: 'ss -lntp' },
    { kind: 'message', role: 'assistant', text: 'nginx 未监听 443，upstream 已挂' },
  ];
  // createAiThread 已建过容器：模拟「从磁盘载入」时容器是空的
  th.containerEl.children = [];
  th.containerEl.__entriesRendered = false;
  ai.ensureDefaultAiThread();
  const container = th.containerEl;
  // 思考与工具步骤收进与流式收口同构的回合容器 / 折叠区
  const group = container.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(group, '历史回放生成 .ai-turn-group');
  assert.equal(group.dataset.state, 'done');
  assert.equal(group.querySelector('.ai-turn-fold-head').getAttribute('aria-expanded'), 'false');
  const foldBody = group.querySelector('.ai-turn-fold-body');
  assert.equal(foldBody.hidden, true, '历史回放默认收起');
  // 旧记录没有 turnDurationMs：一级折叠头优雅回退成「已执行 N 步」
  assert.equal(group.querySelector('.ai-turn-fold-head').children[0].textContent, '已执行 2 步');
  const items = foldBody.querySelectorAll('.ai-step-item');
  assert.equal(items.length, 2, '思考 + 工具两条原子行');
  assert.equal(items[0].dataset.tool, 'thinking');
  assert.match(items[0].querySelector('.ai-step-preview-text').textContent, /upstream/);
  assert.equal(items[1].dataset.tool, 'exec');
  assert.match(items[1].querySelector('.ai-step-preview-text').textContent, /ss -lntp/);
  const panel = items[1].querySelector('.ai-step-detail-panel');
  assert.equal(panel.hidden, true, '二级详情默认收起');
  assert.match(panel.querySelector('.ai-step-detail-pre').textContent, /ss -lntp/);
  const refs = container.querySelector('.ai-msg-refs');
  assert.ok(refs, 'chip 元信息被还原');
  assert.ok(refs.children.some((c) => c.classList.contains('ai-chip-file')), '文件引用 chip 可见');
  // 终端选区 / 指标快照 chip 必须还原持久化的短标签，不能被主机名覆盖（第 2 轮评审回归）
  const allRefs = container.querySelectorAll('.ai-msg-refs');
  const termChip = allRefs.flatMap((r) => r.children).find((c) => c.classList.contains('ai-chip-term'));
  const snapChip = allRefs.flatMap((r) => r.children).find((c) => c.classList.contains('ai-chip-snap'));
  assert.ok(termChip, '终端选区 chip 可见');
  assert.match(termChip.textContent, /终端选区 · 3 行/);
  assert.ok(!termChip.textContent.includes('edge-hk-01'), '终端选区 chip 不显示主机名');
  assert.ok(snapChip, '指标快照 chip 可见');
  assert.match(snapChip.textContent, /CPU 96%/);
  const assistant = container.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'assistant');
  assert.equal(assistant.length, 1);
  assert.match(assistant[0].querySelector('.ai-body').textContent, /upstream/);
  // 过程在上、结论在下：折叠区在 .ai-turn-conclusion 之前（同一回合容器内）
  const conclusionWrap = group.querySelector('.ai-turn-conclusion');
  assert.ok(conclusionWrap && conclusionWrap.contains(assistant[0]), '结论气泡在 .ai-turn-conclusion 内');
  assert.ok(group.children.indexOf(foldBody) < group.children.indexOf(conclusionWrap));
  assert.ok(container.children.includes(group));
});

test('会话上限淘汰保护置顶会话', async () => {
  const { ai, state } = await setup();
  state.settings.ai.maxThreads = 20;
  const threads = [];
  for (let i = 0; i < 20; i++) {
    const t = ai.createAiThread({ title: `T${i}` });
    t.updatedAt = 1000 + i;
    threads.push(t);
  }
  threads[0].pinned = true; // 最旧但置顶
  ai.createAiThread({ title: 'overflow' });
  await ai.flushThreadPersist();
  assert.equal(state.aiThreads.has(threads[0].id), true, '置顶会话不被淘汰');
  assert.equal(state.aiThreads.has(threads[1].id), false, '淘汰最旧的非置顶会话');
});

test('输入侧凭据检测/脱敏优先走 Rust ai:redact IPC', async () => {
  const { ai, $, calls, composer } = await setup((channel, payload) => {
    if (channel === 'ai:redact') {
      return payload.text.includes('PASSWORD')
        ? { text: 'export PASSWORD=[已脱敏]', count: 1 }
        : { text: payload.text, count: 0 };
    }
    return { requestId: payload.requestId };
  });
  const hit = await ai.detectSecretsViaIpc('export PASSWORD="hunter2"');
  assert.equal(hit.count, 1);
  assert.ok(hit.kinds.length > 0, '命中类别用于提示条文案');
  assert.equal(calls.filter((c) => c.channel === 'ai:redact').length, 1, '确实调了 IPC');

  const clean = await ai.detectSecretsViaIpc('ls -lh /var/log');
  assert.equal(clean.count, 0);

  composer.setComposerText('export PASSWORD="hunter2"', $('#ai-input'));
  const n = await ai.redactComposerDraft();
  assert.equal(n, 1);
  assert.match(composer.getComposerText($('#ai-input')), /\[已脱敏\]/);
});

test('Deny 路径不被 secretAck 绕过，且覆盖 ~/ 私钥写法', async () => {
  const { ai, $, calls, toasts, composer } = await setup((channel, payload) => {
    if (channel === 'ai:guard-path') {
      const paths = payload.paths || [];
      return { policies: paths.map((p) => (/shadow|id_rsa/.test(p) ? 'deny' : 'allow')) };
    }
    if (channel === 'ai:redact') return { text: payload.text, count: 0 };
    return { requestId: payload.requestId };
  });
  ai.ensureDefaultAiThread();
  composer.setComposerText('@edge-hk-01:/etc/shadow 帮我看看', $('#ai-input'));
  await ai.aiSend(null, undefined, { secretAck: true });
  assert.equal(calls.some((c) => c.channel === 'ai:chat'), false, 'secretAck 也要被路径守卫拦住');
  assert.ok(toasts.some((t) => /禁止引用/.test(t.message)));

  calls.length = 0;
  toasts.length = 0;
  composer.setComposerText('@edge-hk-01:~/.ssh/id_rsa 内容是什么', $('#ai-input'));
  await ai.aiSend(null, undefined, { secretAck: true });
  const guard = calls.find((c) => c.channel === 'ai:guard-path');
  assert.ok(guard, '~/ 路径同样触发守卫');
  assert.deepEqual([...guard.payload.paths], ['~/.ssh/id_rsa']);
  assert.equal(calls.some((c) => c.channel === 'ai:chat'), false);
});

test('草稿命中凭据时发送被拦下并给出二选一，未命中零打扰', async () => {
  const { ai, $, calls, composer } = await setup((channel, payload) => {
    if (channel === 'ai:redact') {
      return payload.text.includes('Bearer') ? { text: payload.text, count: 1 } : { text: payload.text, count: 0 };
    }
    return { requestId: payload.requestId };
  });
  ai.ensureDefaultAiThread();
  composer.setComposerText('curl -H "Authorization: Bearer abcdefghijklmnop" https://x', $('#ai-input'));
  await ai.aiSend();
  assert.equal(calls.some((c) => c.channel === 'ai:chat'), false, '命中外发前必须拦下');
  assert.equal($('#ai-chip-warn').dataset.mode, 'secret');
  assert.match($('#ai-chip-warn-text').textContent, /凭据|令牌/);
  assert.equal($('#ai-send').disabled, true);

  // 未命中的普通草稿零打扰
  ai.hideAiChipWarn();
  composer.setComposerText('ls -lh /var/log', $('#ai-input'));
  ai.aiSend();
  await flush();
  assert.equal($('#ai-chip-warn').dataset.mode, 'scope');
  assert.equal(calls.some((c) => c.channel === 'ai:chat'), true, '普通提问照常发车');
});

// ── 第 2 轮评审修复回归（@主机 / 失败态 / 思考展平与耗时 / edit_file 去重）────────

/// 历史回放：把 entries 挂到一条新会话上并按懒渲染重建信息流。
function replayThread(ai, state, entries) {
  const th = ai.createAiThread({ title: '回放' });
  state.activeThreadId = th.id;
  ai.ensureThreadContainer(th);
  th.entries = entries;
  th.containerEl.replaceChildren();
  th.containerEl.__entriesRendered = false;
  ai.ensureThreadContainer(th);
  return th;
}

test('第 2 轮评审①：单机历史回放零 @主机 前缀（落库 host 字段不再无条件渲染）', async () => {
  const { ai, state } = await setup();
  const th = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '重启一下 nginx', mentions: [], chips: [] },
    { kind: 'tool', name: 'exec', command: 'systemctl restart nginx', host: '腾讯云 上海', status: 'ok', exitCode: 0, durationMs: 900, output: 'ok' },
    { kind: 'message', role: 'assistant', text: '已重启', turnDurationMs: 21000 },
  ]);
  const fold = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(fold, '历史回放生成回合容器');
  assert.equal(fold.querySelectorAll('.ai-step-host-prefix').length, 0,
    '单机（hostCount=1）回放不渲染 @主机 前缀，与流式态同构');
  const item = fold.querySelector('.ai-step[data-tool="exec"]');
  assert.ok(item, '命令原子行仍在');
  assert.equal(item.querySelector('.ai-step-preview-text').textContent, 'systemctl restart nginx');
});

test('第 2 轮评审①：多机历史回放保留轻量 @主机 前缀', async () => {
  const { ai, state } = await setup();
  const th = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '两台都查一下', mentions: [], chips: [] },
    { kind: 'tool', name: 'exec', command: 'nginx -t', host: 'dev-1', status: 'ok', exitCode: 0 },
    { kind: 'tool', name: 'exec', command: 'nginx -t', host: 'dev-2', status: 'ok', exitCode: 0 },
    { kind: 'message', role: 'assistant', text: '两台都正常', turnDurationMs: 8000 },
  ]);
  const fold = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  const prefixes = fold.querySelectorAll('.ai-step-host-prefix');
  assert.equal(prefixes.length, 2, '多机回放每行前置 @主机');
  assert.deepEqual(prefixes.map((n) => n.textContent), ['@dev-1', '@dev-2']);
});

test('第 2 轮评审②：exec 非零退出码落库为 error，历史回放保留失败态与「· 1 失败」', async () => {
  const { ai, state } = await setup();
  const th = ai.createAiThread({ title: '非零退出' });
  state.activeThreadId = th.id;
  const step = { id: 'x1', tool: 'exec', args: { cmd: 'systemctl restart nginx' }, status: 'running' };
  ai.recordAgentToolStep(th, step, {
    status: 'done', exitCode: 1, durationMs: 1200, message: '命令返回非零退出码',
    output: 'Job for nginx.service failed because the control process exited with error code.',
  });
  const entry = th.entries.find((e) => e.kind === 'tool');
  assert.equal(entry.status, 'error', 'res.status=done 但 exitCode=1 → 落库为 error');
  assert.equal(entry.exitCode, 1);
  // 旧版记录（status 落成 ok 但退出码非 0）同样要判失败
  th.entries = [entry, {
    kind: 'tool', name: 'exec', command: 'df -h', status: 'ok', exitCode: 2, durationMs: 300,
  }];
  th.entries.unshift({ kind: 'message', role: 'user', text: '重启', mentions: [], chips: [] });
  th.entries.push({ kind: 'message', role: 'assistant', text: '重启失败', turnDurationMs: 38000 });
  th.containerEl.replaceChildren();
  th.containerEl.__entriesRendered = false;
  ai.ensureThreadContainer(th);
  const fold = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.equal(fold.querySelector('.ai-turn-fold-fail').textContent, ' · 2 失败',
    '折叠头按退出码把两条非零退出都算失败（新记录 + 旧版 status:ok 记录）');
  const bad = fold.querySelector('.ai-step[data-tool="exec"]');
  assert.equal(bad.dataset.status, 'error');
  assert.equal(bad.querySelector('.ai-step-status').textContent, '退出码 1');
  assert.ok(bad.querySelector('.ai-step-status').classList.contains('ai-step-status-error'),
    '失败态走 danger 样式');
});

test('第 2 轮评审②：非 exec 失败标「失败」且不打 $ 前缀；skipped/aborted 状态保留', async () => {
  const { ai, state } = await setup();
  // sudo 跳过经真实落库路径写入：跳过原因必须落盘，回放才能还原「未输入密码」
  const th0 = ai.createAiThread({ title: '落库' });
  ai.recordAgentToolStep(th0, { id: 'k1', tool: 'exec', args: { cmd: 'rm -rf /tmp/x' }, status: 'running' }, { status: 'skipped', reason: 'sudo' });
  const skippedEntry = th0.entries.find((e) => e.kind === 'tool');
  assert.equal(skippedEntry.status, 'skipped');
  assert.equal(skippedEntry.reason, 'sudo', 'skipped 原因随 tool entry 落库');
  const th = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '看配置', mentions: [], chips: [] },
    { kind: 'tool', name: 'read_file', command: '/etc/nginx/nginx.conf', status: 'error', durationMs: 80, output: 'permission denied' },
    skippedEntry,
    { kind: 'tool', name: 'exec', command: 'sleep 60', status: 'aborted' },
    { kind: 'message', role: 'assistant', text: '读不到配置', turnDurationMs: 6000 },
  ]);
  const fold = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  const readRow = fold.querySelector('.ai-step[data-tool="read_file"]');
  // 展开二级详情
  readRow.querySelector('.ai-step-head').listeners.get('click')();
  const panel = readRow.querySelector('.ai-step-detail-panel');
  assert.equal(panel.querySelector('.ai-step-detail-meta-left').textContent.split(' · ')[0], '失败',
    '非 exec 失败详情标「失败」，不是「完成」');
  const pre = panel.querySelector('.ai-step-detail-pre');
  assert.equal(pre.textContent, 'permission denied', '路径工具不拼 $ 前缀');
  const code = panel.querySelector('.ai-step-detail-code');
  assert.ok(code, '<pre> 外层有承载边框/底色的容器');
  const statuses = fold.querySelectorAll('.ai-step-status').map((n) => n.textContent);
  assert.ok(statuses.includes('未输入密码'), 'skipped(sudo) 保留「未输入密码」');
  assert.ok(statuses.includes('已中止'), 'aborted 保留「已中止」');
});

test('第 2 轮评审④：edit_file 写入成功只落一条 tool entry，摘要并进同一条', async () => {
  const { ai } = await setup();
  const th = ai.createAiThread({ title: '写入' });
  const step = { id: 'e1', tool: 'edit_file', args: { path: '/etc/nginx/nginx.conf' }, status: 'running' };
  ai.recordAgentToolStep(th, step, { status: 'done', exitCode: 0, durationMs: 40, output: '' });
  ai.recordAgentEditWritten(th, step, {
    path: '/etc/nginx/nginx.conf', mode: '0644', backup: '/etc/nginx/nginx.conf.bak.1',
    writtenSha: 'abcdef0123456789',
  });
  // 重复的 stepEnd / 重复的落定回调都不能再写第二条
  ai.recordAgentToolStep(th, step, { status: 'done', exitCode: 0 });
  ai.recordAgentEditWritten(th, step, { path: '/etc/nginx/nginx.conf', mode: '0644', backup: '/etc/nginx/nginx.conf.bak.1', writtenSha: 'abcdef0123456789' });
  const tools = th.entries.filter((e) => e.kind === 'tool');
  assert.equal(tools.length, 1, '一次编辑只落一条 tool entry');
  assert.equal(tools[0].command, '/etc/nginx/nginx.conf', '预览用路径（不是「写入 路径」）');
  assert.match(tools[0].output, /^已写入 \/etc\/nginx\/nginx\.conf（权限 0644），已备份 .*SHA256 abcdef012345…$/,
    '备份/权限/SHA256 摘要进同一条记录的 output');
});

test('第 2 轮评审③：结论轮思考收进折叠块，思考耗时用冻结的结束时刻', async () => {
  const { ai, state } = await setup();
  const th = ai.createAiThread({ title: '结论轮思考' });
  state.activeThreadId = th.id;
  const token = ai.beginAiTurn(th);
  // 回合已经跑了 40 秒（首轮思考 5 秒 + 之后 35 秒命令）
  th.turnStartedAt = Date.now() - 40000;
  const step = ai.renderAiMessage('user', '跑个巡检').ownerDocument.createElement('div');
  step.className = 'ai-step';
  step.dataset.tool = 'exec';
  step.dataset.status = 'ok';
  ai.appendToThreadView(th, step);
  step.__turn = token;
  const conclusion = ai.renderAiMessage('assistant', '', { thread: th });
  ai.aiShowThinking(conclusion, '先确认磁盘队列，再看 nginx 上游是否超时', { startedAt: Date.now() - 5000 });
  ai.aiSealThinking(conclusion);
  assert.ok(Number(conclusion.querySelector('.ai-thinking').__endedAt) > 0, '思考结束时冻结结束时刻');
  ai.setAiBody(conclusion, '结论：iowait 偏高，先看磁盘队列。');
  conclusion.__turn = token;
  ai.endAiTurn(th, token);

  const fold = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(fold, '有工具步骤 → 本轮收进回合容器');
  assert.equal(conclusion.querySelector('.ai-thinking'), null, '结论气泡里不再残留旧版思考胶囊');
  const thinking = fold.querySelector('.ai-step-item[data-tool="thinking"]');
  assert.ok(thinking, '结论轮的思考被展平成原子行');
  assert.match(thinking.querySelector('.ai-step-preview-text').textContent, /磁盘队列/);
  const dur = thinking.querySelector('.ai-step-status').textContent;
  assert.match(dur, /^5\.\d 秒$/, '思考耗时用冻结的 5 秒，而不是整轮 40 秒');
  const head = fold.querySelector('.ai-turn-fold-label').textContent;
  assert.match(head, /^工作了 3[5-9] 秒$|^工作了 4\d 秒$/, '一级折叠头仍是整轮耗时');
});

// ── #1 发送钮圆形四态（参考 T3 Code）─────────────────────────────────────────
test('#1 发送钮四态：就绪 15px / 停止 13px + .stop / 提交中 spinner 锁点击', async () => {
  const { ai, $ } = await setup();
  const send = $('#ai-send');
  // ② 就绪态：15px 箭头、title=发送，禁用与否交给范围/草稿检查统一落定
  ai.setAiBusy(false);
  assert.equal(send.classList.contains('stop'), false);
  assert.equal(send.title, '发送');
  assert.equal(send.disabled, false);
  assert.match(send.innerHTML, /width="15"/, '就绪箭头 15px');
  // ③ 生成中：.stop + 13px 实心方停，仍可点（职责已切成中止）
  ai.setAiBusy(true);
  assert.equal(send.classList.contains('stop'), true);
  assert.equal(send.title, '停止生成');
  assert.equal(send.disabled, false, '停止态必须可点');
  assert.match(send.innerHTML, /width="13"/, '停止图标 13px');
  // ④ 提交过渡：spinner + 禁用 + data-submitting（CSS 里再叠 pointer-events:none）
  ai.setAiBusy(false);
  ai.setSendSubmitting(true);
  assert.equal(send.dataset.submitting, 'true');
  assert.equal(send.getAttribute('aria-busy'), 'true');
  assert.equal(send.disabled, true, '提交中不接受第二次点击');
  assert.match(send.innerHTML, /M21 12a9/, '提交中显示 spinner');
  ai.setSendSubmitting(false);
  assert.equal(send.dataset.submitting, undefined);
  assert.equal(send.title, '发送');
  assert.match(send.innerHTML, /width="15"/);
});

test('#1 发送早退（未配模型）也必须还原提交态，不留死 spinner', async () => {
  const { ai, $, state, toasts } = await setup();
  state.settings.ai = { ...state.settings.ai, models: [], model: '' };
  ai.syncSelectedModelsFromSettings();
  const send = $('#ai-send');
  await ai.aiSend('你好', 'chat');
  assert.equal(send.dataset.submitting, undefined, 'finally 里清掉提交态');
  assert.equal(send.classList.contains('stop'), false);
  assert.match(toasts.at(-1).message, /请先配置 AI 模型/);
});

// ── #2a 执行中的过程视窗：只露最新 4 步，点状态条原地展开 ────────────────────
test('#2a 单时间线过程视窗：首步建窗、>180px 锁高滚到底、点头原地展开/收起', async () => {
  const { ai, state, doc } = await setup();
  const th = ai.createAiThread({ title: '视窗' });
  state.activeThreadId = th.id;
  ai.beginAiTurn(th);
  const mkStep = (status = 'ok') => {
    const node = doc.createElement('div');
    node.className = 'ai-step';
    node.dataset.status = status;
    ai.mountAgentStep(th, node);
    return node;
  };
  const first = mkStep();
  assert.ok(th.liveStepsEl, '首个工具步骤挂载即建过程视窗');
  const live = th.liveStepsEl;
  const group = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(group, '回合容器存在');
  assert.equal(live.parentNode, group, '视窗挂在回合容器里（不再散落消息列表）');
  assert.ok(live.querySelector('.ai-live-steps-head'), '顶部固定 22px 状态条');
  assert.equal(live.dataset.expanded, 'false');
  assert.equal(live.__list.classList.contains('ai-step-list'), true, '步骤进共享列表');
  assert.equal(first.parentNode, live.__list);
  for (let i = 0; i < 3; i++) mkStep();
  assert.equal(live.dataset.overflow, 'false', '内容不超过 180px 不锁高');
  const viewport = live.querySelector('.ai-live-steps-viewport');
  viewport.scrollHeight = 260;
  ai.refreshLiveSteps(th);
  assert.equal(live.dataset.overflow, 'true', '内容超 180px 即锁高');
  assert.equal(live.dataset.expanded, 'false');
  assert.equal(live.querySelectorAll('.ai-step').length, 4, 'DOM 里步骤一个不少');
  assert.equal(viewport.scrollTop, 260, '锁高时滚到底，只露最新内容');
  assert.equal(live.querySelector('.ai-live-steps-toggle').hidden, false, '超出才给展开提示');
  assert.equal(live.querySelector('.ai-live-steps-toggle').textContent, '展开全部');
  live.querySelector('.ai-live-steps-head').listeners.get('click')({});
  assert.equal(live.dataset.expanded, 'true');
  assert.equal(live.querySelector('.ai-live-steps-head').getAttribute('aria-expanded'), 'true');
  assert.equal(live.querySelector('.ai-live-steps-toggle').textContent, '收起');
  assert.equal(viewport.scrollTop, 0, '展开后不再滚到底');
  live.querySelector('.ai-live-steps-head').listeners.get('click')({});
  assert.equal(live.dataset.expanded, 'false', '再点收起');
  assert.equal(live.querySelector('.ai-live-steps-head').getAttribute('aria-expanded'), 'false');
});

test('#2a 确认卡挂底部锚定槽：过程视窗标记待确认、卡不占过程行，结算后清除锚点', async () => {
  const { ai, state, doc, $ } = await setup();
  const th = ai.createAiThread({ title: '确认' });
  state.activeThreadId = th.id;
  ai.beginAiTurn(th);
  let last;
  for (let i = 0; i < 6; i++) {
    const node = doc.createElement('div');
    node.className = 'ai-step';
    node.dataset.status = 'ok';
    ai.mountAgentStep(th, node);
    last = node;
  }
  const live = th.liveStepsEl;
  assert.equal(live.dataset.awaiting, 'false');
  // 与 ai-agent-ui attachCard 同构：卡片挂到 #ai-confirm-anchor 并带 .ai-confirm-context
  const anchor = $('#ai-confirm-anchor');
  const ctx = doc.createElement('div');
  ctx.className = 'ai-confirm-context';
  ctx.textContent = '步骤 #3 · 需要确认';
  anchor.replaceChildren(ctx);
  anchor.classList.remove('hidden');
  ai.refreshLiveSteps(th);
  assert.equal(live.dataset.awaiting, 'true', '有待确认卡 → 状态条待确认 + 警示点');
  assert.match(live.querySelector('.ai-live-steps-label').textContent, /^待确认 · 已完成 6 步/);
  // 卡片不占过程行：点击状态条仍可展开/收起时间线
  live.querySelector('.ai-live-steps-head').listeners.get('click')({});
  assert.equal(live.dataset.expanded, 'true');
  // 与 settleCard 同构：清空锚点并隐藏
  anchor.replaceChildren();
  anchor.classList.add('hidden');
  ai.refreshLiveSteps(th);
  assert.equal(live.dataset.awaiting, 'false', '结算后恢复执行中态');
  assert.match(live.querySelector('.ai-live-steps-label').textContent, /^正在执行 · 已完成 6 步/);
  assert.equal(live.querySelector('.ai-live-steps-toggle').textContent, '收起');
});

test('#2a 状态条文案随步骤状态变化：完成数、失败数与待确认互斥', async () => {
  const { ai, state, doc } = await setup();
  const th = ai.createAiThread({ title: '文案' });
  state.activeThreadId = th.id;
  ai.beginAiTurn(th);
  const mkStep = (status) => {
    const node = doc.createElement('div');
    node.className = 'ai-step';
    node.dataset.status = status;
    ai.mountAgentStep(th, node);
    return node;
  };
  mkStep('ok');
  mkStep('ok');
  const running = mkStep('running');
  const live = th.liveStepsEl;
  assert.equal(live.querySelector('.ai-live-steps-label').textContent, '正在执行 · 已完成 2 步');
  running.dataset.status = 'error';
  ai.refreshLiveSteps(th);
  assert.equal(live.querySelector('.ai-live-steps-fail').textContent, '· 1 失败');
  assert.equal(live.querySelector('.ai-live-steps-fail').hidden, false);
  running.dataset.status = 'ok';
  ai.refreshLiveSteps(th);
  assert.equal(live.querySelector('.ai-live-steps-fail').hidden, true, '无失败时不占位');
});

test('#3 底部确认卡锚定槽按线程隔离：切走不串台、切回继续待确认、清空/删除释放', async () => {
  const { ai, doc, $ } = await setup();
  const anchor = $('#ai-confirm-anchor');
  const thA = ai.createAiThread({ title: 'A' });
  const thB = ai.createAiThread({ title: 'B' });
  ai.switchAiThread(thA.id);
  ai.beginAiTurn(thA);
  const stepA = doc.createElement('div');
  stepA.className = 'ai-step';
  stepA.dataset.status = 'pending';
  ai.mountAgentStep(thA, stepA);
  const mkCard = (label, turn) => {
    const ctx = doc.createElement('div');
    ctx.className = 'ai-confirm-context';
    ctx.textContent = label;
    const card = doc.createElement('div');
    card.className = 'ai-confirm';
    return { ctx, card, turn };
  };
  const mountPending = (thread, p) => {
    if (!(anchor.__pending instanceof Map)) anchor.__pending = new Map();
    anchor.__pending.set(thread.id, { threadId: thread.id, turn: p.turn, nodes: [p.ctx, p.card] });
    anchor.replaceChildren(p.ctx, p.card);
    anchor.__ownerKey = thread.id;
    anchor.__threadId = thread.id;
    anchor.__turn = p.turn;
    anchor.classList.remove('hidden');
  };
  const aPending = mkCard('步骤 #1 · 待确认 A', stepA.__turn);
  mountPending(thA, aPending);
  ai.refreshLiveSteps(thA);
  assert.equal(thA.liveStepsEl.dataset.awaiting, 'true');

  // 切到 B（空历史线程）：A 的卡立即摘除且槽位隐藏，B 上方不显示
  ai.switchAiThread(thB.id);
  assert.equal(anchor.classList.contains('hidden'), true, '切到 B 后 A 的待确认卡隐藏');
  assert.equal(anchor.children.length, 0, 'A 的确认卡从槽位摘除');
  assert.ok(anchor.__pending.has(thA.id), 'A 的卡保留在登记表，切回可恢复');

  // 切回 A：恢复挂载，状态条与等待判定继续成立
  ai.switchAiThread(thA.id);
  assert.equal(anchor.classList.contains('hidden'), false, '切回 A 恢复待确认卡');
  assert.equal(anchor.querySelector('.ai-confirm-context'), aPending.ctx);
  assert.equal(anchor.__threadId, thA.id);
  ai.refreshLiveSteps(thA);
  assert.equal(thA.liveStepsEl.dataset.awaiting, 'true', '切回后仍判定待确认');

  // 两个线程同时有待确认卡：各自登记，来回切只挂活动线程那张
  ai.switchAiThread(thB.id);
  ai.beginAiTurn(thB);
  const stepB = doc.createElement('div');
  stepB.className = 'ai-step';
  stepB.dataset.status = 'pending';
  ai.mountAgentStep(thB, stepB);
  const bPending = mkCard('步骤 #2 · 待确认 B', stepB.__turn);
  mountPending(thB, bPending);
  ai.switchAiThread(thA.id);
  assert.equal(anchor.querySelector('.ai-confirm-context'), aPending.ctx, '切回 A 挂 A 的卡');
  ai.switchAiThread(thB.id);
  assert.equal(anchor.querySelector('.ai-confirm-context'), bPending.ctx, '切回 B 挂 B 的卡');
  assert.equal(anchor.__pending.size, 2, '两张待确认卡各自保留');

  // 清空活动线程 B：释放 B 的登记与挂载，A 的登记不受影响
  ai.clearCurrentAiThread();
  assert.equal(anchor.classList.contains('hidden'), true, '清空后槽位隐藏');
  assert.equal(anchor.children.length, 0);
  assert.equal(anchor.__pending.has(thB.id), false, '清空释放 B 的待确认卡');
  assert.ok(anchor.__pending.has(thA.id), '不误删 A 的登记');

  // 删除线程 A：清掉 A 的登记与卡，槽位保持隐藏
  ai.switchAiThread(thA.id);
  assert.equal(anchor.querySelector('.ai-confirm-context'), aPending.ctx);
  await ai.deleteAiThread(thA.id);
  assert.equal(anchor.classList.contains('hidden'), true, '删除后槽位隐藏');
  assert.equal(anchor.children.length, 0);
  assert.equal(anchor.__pending.has(thA.id), false, '删除释放 A 的待确认卡');
});

// ── #2b 收口：共享列表原样交接，22px 行高零跳变 ──────────────────────────────
test('#2b 收口把视窗里的共享列表原样交给折叠块，节点不重建也不留空壳', async () => {
  const { ai, state, doc } = await setup();
  const th = ai.createAiThread({ title: '收口' });
  state.activeThreadId = th.id;
  const token = ai.beginAiTurn(th);
  const steps = [];
  for (let i = 0; i < 5; i++) {
    const node = doc.createElement('div');
    node.className = 'ai-step';
    node.dataset.status = 'ok';
    ai.mountAgentStep(th, node);
    steps.push(node);
  }
  const liveList = th.liveStepsEl.__list;
  const conclusion = ai.renderAiMessage('assistant', '结论：已修好', { thread: th });
  conclusion.__turn = token;
  ai.endAiTurn(th, token);
  const fold = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(fold, '有工具步骤 → 本轮收进回合容器');
  assert.equal(fold.querySelector('.ai-step-list'), liveList, '折叠区直接用视窗里那个列表节点');
  assert.equal(liveList.children.length, 5);
  assert.ok(steps.every((s) => s.parentNode === liveList), '步骤行不重建');
  assert.equal(th.containerEl.children.filter((c) => c.className === 'ai-live-steps').length, 0, '视窗空壳已摘掉');
  assert.equal(th.liveStepsEl, null, '下一回合另起视窗');
  const conclusionWrap = fold.querySelector('.ai-turn-conclusion');
  assert.ok(conclusionWrap && conclusionWrap.contains(conclusion), '结论留在同回合 .ai-turn-conclusion 内');
  assert.ok(fold.children.indexOf(fold.querySelector('.ai-turn-fold-body')) < fold.children.indexOf(conclusionWrap),
    '过程折叠区在结论之前');
});

test('#2b 22px 行高 / 18px 右槽 / 28px 圆钮 的样式契约（执行中与完成态同源）', async () => {
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  const blockOf = (selector) => {
    const i = css.indexOf(selector + ' {');
    assert.ok(i > -1, selector + ' 规则存在');
    return css.slice(i, css.indexOf('}', i));
  };
  assert.match(blockOf('.ai-step-head'), /height: 22px; min-height: 22px/, '步骤行 22px');
  assert.match(blockOf('.ai-step-icon'), /width: 13px; height: 13px/, '图标 13px');
  assert.match(blockOf('.ai-step-chev'), /width: 18px; height: 18px/, 'chevron 槽 18px');
  assert.match(blockOf('.ai-step-stop'), /width: 18px; height: 18px/, '停止钮 18px（与 chevron 等宽）');
  assert.match(blockOf('.ai-step-list'), /gap: 2px/, '共享列表行距 2px');
  assert.match(blockOf('.ai-turn-summary-row'), /height: 22px; min-height: 22px/, '汇总行同为 22px');
  const send = blockOf('.ai-input-row .ai-send');
  assert.match(send, /width: 28px; height: 28px/, '发送钮 28px 正圆');
  assert.match(send, /border-radius: var\(--radius-pill\)/, '正圆走 radius-pill token');
  const viewportRule = '.ai-live-steps[data-overflow="true"][data-expanded="false"] .ai-live-steps-viewport {';
  const vi = css.indexOf(viewportRule);
  assert.ok(vi > -1, '视窗锁高规则存在');
  const viewportBlock = css.slice(vi, css.indexOf('}', vi));
  assert.match(viewportBlock, /height: 180px; max-height: 180px;/, '固定 180px 最大高度');
  assert.match(viewportBlock, /overflow-y: auto; overflow-x: hidden/, '单滚动视窗');
  // 顶部渐隐必须走 mask（画在元素自己的框上，不随 scrollTop 滚走，也不依赖任何底色 token）
  assert.match(viewportBlock, /mask-image: linear-gradient\(to bottom, transparent 0, #000 20px, #000 100%\)/, '顶部 20px 渐隐走 mask');
  assert.equal(/\.ai-live-steps-viewport::before/.test(css), false, '不再用会被滚出可视顶边的 ::before 遮罩');
  assert.match(blockOf('.ai-live-steps-viewport'), /padding: 2px 2px 2px 0/, '视窗内距保留');
  // 不再有 4 步定高 103px 旧规则
  assert.equal(/103px/.test(css), false, '旧 4 步锁高已移除');
  // 确认卡底部锚定槽
  assert.ok(css.includes('.ai-confirm-anchor {') && css.includes('.ai-confirm-context {'), '确认卡锚定槽样式存在');
  const narrow = css.slice(css.indexOf('@container composer (max-width: 262px)'));
  assert.match(narrow, /\.ai-input-row \.ai-send \{ width: 26px; height: 26px; \}/, '极窄档 26px');
});

test('R1 阻塞项 CSS 契约：结论单缩进/焦点规则/tip 内收/subhead 无 min-height', async () => {
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  const blockOf = (selector) => {
    const i = css.indexOf(selector + ' {');
    assert.ok(i > -1, selector + ' 规则存在');
    return css.slice(i, css.indexOf('}', i));
  };
  // 1) 结论气泡只在 .ai-turn-conclusion 缩进一次，内部 .ai-row 归零
  assert.match(blockOf('.ai-turn-conclusion .ai-msg.assistant .ai-row'), /padding-left: 0;/);
  // 2) 作用域完全继承全局焦点环：不关 outline、不私画 :focus-visible box-shadow
  const scope = blockOf('.ai-turn-scope');
  assert.equal(/outline:\s*none/.test(scope), false, '.ai-turn-scope 不得关闭原生 outline');
  assert.equal(/\.ai-turn-scope[^{}]*:focus[^{}]*\{[^}]*box-shadow/.test(css), false, '不得私画 :focus-visible box-shadow');
  // 4) 260 窄档短文案与长文案共用 flex/省略及 accent 500 样式
  assert.match(blockOf('.ai-live-steps-label, .ai-live-label-short'),
    /flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/);
  assert.match(blockOf('.ai-live-steps-toggle, .ai-live-toggle-short'),
    /flex: none; font-size: var\(--fs-xs\); color: var\(--accent\); font-weight: 500; white-space: nowrap;/);
  // 5) 提示浮层以第 2 行为定位上下文并向容器内收，不向左/右溢出
  const sub = blockOf('.ai-turn-subhead');
  assert.match(sub, /position: relative;/);
  assert.equal(/min-height:\s*32px/.test(sub), false, '第 2 行不再有 32px min-height 断层');
  const tip = blockOf('.ai-turn-scope-tip');
  assert.match(tip, /position: absolute; left: 32px; right: auto;/);
  assert.match(tip, /max-width: min\(260px, calc\(100% - 32px\)\)/);
});

// ── #1 发送钮可用性：程序化写草稿（不走 input 事件）也必须重算 ────────────────
test('#1 引导卡与引用回填程序化写草稿后重算发送钮可用性（空对话不再卡在禁用灰圆）', async () => {
  const { ai, $, menus, composerSyncCalls } = await setup();
  $('#ai-drawer').classList.add('hidden');
  const th = ai.createAiThread({ title: '空态', scope: [] });
  ai.switchAiThread(th.id);
  ai.refreshAiEmptyGuide();

  const guide = th.containerEl.children.find((c) => c.className === 'ai-empty-guide');
  const prompts = guide.children.find((c) => c.className === 'ai-empty-prompts');
  const beforeGuide = composerSyncCalls();
  prompts.children[0].listeners.get('click')();
  assert.equal(composerSyncCalls(), beforeGuide + 1, '引导卡写草稿后必须重算发送钮可用性');
  assert.ok(String($('#ai-input').children[0].textContent).trim().length > 0, '草稿已填入');

  const bubble = ai.renderAiMessage('assistant', '结论：容器网络不通', { thread: th });
  ai.openAiBubbleMenu(bubble, 20, 30);
  const quote = menus.at(-1).items.find((i) => i.label === '引用到输入框');
  assert.ok(quote, '助手气泡菜单带「引用到输入框」');
  const beforeQuote = composerSyncCalls();
  quote.run();
  assert.equal(composerSyncCalls(), beforeQuote + 1, '引用回填后同样要重算发送钮可用性');
  assert.match($('#ai-input').children[0].textContent, /^> 结论：容器网络不通/, '引用块已回填');
});

test('setAiMeta 分段写入 .ai-meta-text：时间/模型/思考/裁剪/tokens/耗时各自 nowrap span', async () => {
  const { ai, doc } = await setup();
  const bubble = makeBubble();
  const meta = doc.createElement('span');
  meta.className = 'ai-meta-text';
  meta.__segmented = true;
  const stamp = doc.createElement('span');
  stamp.className = 'ai-meta-seg';
  stamp.textContent = '12:00';
  meta.appendChild(stamp);
  bubble.parts['.ai-meta-text'] = meta;
  ai.setAiMeta(bubble, {
    model: 'deepseek-flash', effort: 'high', effortLabels: { high: '超高' },
    usage: { promptTokens: 13200, completionTokens: 865 }, elapsedMs: 14600, trimmedCount: 3,
  });
  const segs = meta.children.map((n) => n.textContent);
  assert.deepEqual(segs, [
    '12:00', ' · deepseek-flash', ' · 思考:超高', ' · 已裁剪3条旧消息',
    ' · tokens 13K入/865出', ' · 14.6s',
  ]);
  assert.ok(meta.children.every((n) => n.className === 'ai-meta-seg'), '每个字段一个独立 span');
});

test('过程单时间线：轻量说明与步骤按时间混排、说明不计入命令数/失败数、有工具回合一等行省略耗时', async () => {
  const { ai, doc, state } = await setup();
  const th = ai.createAiThread({ title: '混排' });
  state.activeThreadId = th.id;
  const token = ai.beginAiTurn(th);
  ai.appendLiveNote(th, '先确认 nginx 是否在监听 443');
  const add = (cmd) => {
    const step = doc.createElement('div');
    step.className = 'ai-step';
    step.dataset.tool = 'exec';
    step.dataset.status = 'ok';
    step.querySelector = (sel) => sel === '.ai-step-preview-text' ? { textContent: cmd } : null;
    ai.mountAgentStep(th, step);
  };
  add('ss -lntp | grep 443');
  ai.appendLiveNote(th, '443 有监听，继续看 upstream 日志');
  add('tail -n 50 /var/log/nginx/error.log');
  const conclusion = ai.renderAiMessage('assistant', '根因：upstream 502', { thread: th });
  ai.setAiMeta(conclusion, {
    model: 'deepseek-flash', effort: 'high', effortLabels: { high: '超高' },
    usage: { promptTokens: 13200, completionTokens: 865 }, elapsedMs: 14600,
  });
  ai.endAiTurn(th, token);

  const group = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(group.querySelector('.ai-turn-head'), '置顶唯一回合头');
  assert.ok(group.querySelector('.ai-turn-subhead'), '第 2 行 subhead');
  const fold = group.querySelector('.ai-turn-fold-body');
  const list = fold.querySelector('.ai-step-list');
  assert.equal(list.children.length, 4, '2 条说明 + 2 条步骤');
  assert.ok(list.children[0].classList.contains('ai-live-note'));
  assert.ok(list.children[1].classList.contains('ai-step'));
  assert.ok(list.children[2].classList.contains('ai-live-note'));
  assert.ok(list.children[3].classList.contains('ai-step'));
  assert.equal(fold.querySelector('.ai-turn-summary-row').querySelector('.ai-turn-summary-text').children[0].textContent,
    '已执行 2 条命令', '说明行不计入命令数');
  assert.equal(group.querySelector('.ai-turn-fold-fail'), null, '说明行不计失败');
  assert.equal(group.querySelectorAll('.ai-avatar').length, 1, '整轮仅回合头 1 个 Logo');
  const metaTexts = group.querySelector('.ai-meta-text').children.map((n) => n.textContent);
  assert.ok(metaTexts.some((t) => t.includes('思考:超高')), '回合头写思考档位');
  assert.ok(metaTexts.includes(' · tokens 13K入/865出'), '完成态写 tokens');
  assert.ok(!metaTexts.some((t) => /14\.6s/.test(t)), '有工具步骤的回合省略末尾单步耗时');
  assert.ok(!metaTexts.some((t) => t.includes('执行中')), '完成态不再显示执行中');
});

test('纯问答回合第 1 行仍保留单次耗时；回合头在第 2 行没有无框作用域时不渲染多余控件', async () => {
  const { ai, state } = await setup();
  const th = ai.createAiThread({ title: '纯问答' });
  state.activeThreadId = th.id;
  const token = ai.beginAiTurn(th);
  const bubble = ai.renderAiMessage('assistant', '直接回答', { thread: th });
  ai.setAiMeta(bubble, { model: 'deepseek-flash', usage: { promptTokens: 1200, completionTokens: 300 }, elapsedMs: 2400 });
  ai.endAiTurn(th, token);
  const group = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  const metaText = group.querySelector('.ai-meta-text').children.map((n) => n.textContent);
  assert.ok(metaText.includes(' · tokens 1K入/300出'));
  assert.ok(metaText.includes(' · 2.4s'), '纯问答无工具步骤保留耗时');
  assert.equal(group.querySelector('.ai-turn-scope'), null, '未设置作用域时不渲染空控件');
  assert.equal(group.querySelector('.ai-turn-fold-head'), null, '无过程步骤不渲染折叠入口');
  assert.equal(group.querySelector('.ai-turn-conclusion')?.contains(bubble), true);
});

// ── 0.18.1 · AI 历史回放回合合并 / 断连空气泡清零 / 用户时间右对齐 ──────────────

test('历史回放：相邻 user 之间多条助手正文合并为唯一 1 个回合，前段降级为过程 note', async () => {
  const { ai, state } = await setup();
  const t0 = new Date(2026, 0, 5, 9, 7, 0).getTime();
  const th = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '看看监控指标', mentions: [], chips: [], at: t0 },
    { kind: 'thinking', text: '先看 CPU 与内存', at: t0 + 1000 },
    { kind: 'tool', name: 'exec', command: 'top -bn1 | head', status: 'ok', exitCode: 0, at: t0 + 2000 },
    { kind: 'message', role: 'assistant', text: 'CPU 92%，我再看下内存', at: t0 + 3000 },
    { kind: 'tool', name: 'exec', command: 'free -m', status: 'ok', exitCode: 0, at: t0 + 4000 },
    {
      kind: 'message', role: 'assistant', text: '内存还剩 1.2G，mysqld 占用过高',
      agentTurn: true, turnDurationMs: 12000, scopeText: 'web-1 · 手动确认', scopeHosts: ['web-1'], at: t0 + 12000,
    },
  ]);
  const container = th.containerEl;
  const groups = container.children.filter((c) => c.className === 'ai-turn-group');
  assert.equal(groups.length, 1, '同一提问下只生成 1 个 .ai-turn-group，不再按助手正文拆段');
  const group = groups[0];
  const assistants = container.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'assistant');
  assert.equal(assistants.length, 1, '只有最后一条非空助手正文作结论气泡');
  assert.match(assistants[0].querySelector('.ai-body').textContent, /mysqld 占用过高/);
  const conclusionWrap = group.querySelector('.ai-turn-conclusion');
  assert.ok(conclusionWrap && conclusionWrap.contains(assistants[0]), '结论气泡在 .ai-turn-conclusion 内');
  const foldBody = group.querySelector('.ai-turn-fold-body');
  assert.ok(foldBody, '过程折叠区存在');
  const list = foldBody.querySelector('.ai-step-list');
  const rows = list.children;
  assert.equal(rows.length, 4, '思考 + 命令 + 降级 note + 命令 = 4 行');
  assert.ok(rows[0].classList.contains('ai-step'), '思考原子行');
  assert.ok(rows[1].classList.contains('ai-step'), '第一条命令原子行');
  assert.ok(rows[2].classList.contains('ai-live-note'), '前一段助手正文降级为过程 note 行');
  assert.match(rows[2].querySelector('.ai-live-note-text').textContent, /CPU 92%/);
  assert.ok(rows[3].classList.contains('ai-step'), '第二条命令原子行');
  assert.equal(group.querySelector('.ai-turn-fold-label').textContent, '工作了 12 秒', '整轮耗时取收口消息');
  assert.equal(group.querySelector('.ai-turn-scope-text').textContent, 'web-1 · 手动确认', '作用域取收口消息');
  assert.equal(container.children.filter((c) => String(c.className).includes('ai-msg') && c.dataset.role === 'assistant').length, 0,
    '回合外不散落独立助手气泡');
});

test('历史回放：断连/中止无结论时不留空气泡，已执行步骤收进折叠区', async () => {
  const { ai, state } = await setup();
  const t1 = new Date(2026, 0, 5, 10, 30, 0).getTime();
  const th = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '查一下 nginx', mentions: [], chips: [], at: t1 },
    { kind: 'tool', name: 'exec', command: 'systemctl status nginx', status: 'aborted', at: t1 + 1000 },
    { kind: 'message', role: 'assistant', text: '', at: t1 + 2000 },
  ]);
  const container = th.containerEl;
  const assistants = container.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'assistant');
  assert.equal(assistants.length, 0, '断连/中止不产生空内容 .ai-msg.assistant 气泡');
  const group = container.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(group, '回合头 + 过程折叠区仍在');
  assert.equal(group.dataset.state, 'done');
  assert.equal(group.querySelector('.ai-turn-conclusion'), null, '没有结论气泡容器');
  const foldBody = group.querySelector('.ai-turn-fold-body');
  assert.ok(foldBody && foldBody.hidden === true, '折叠区默认收起');
  assert.equal(foldBody.querySelectorAll('.ai-step').length, 1, '已执行步骤收进折叠区');
  assert.equal(group.querySelector('.ai-turn-fold-label').textContent, '已执行 1 步');

  // 末尾只剩步骤（没有任何助手消息条目）同样不丢过程、不造空气泡
  const th2 = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '看看负载', mentions: [], chips: [], at: t1 },
    { kind: 'tool', name: 'exec', command: 'uptime', status: 'ok', exitCode: 0, at: t1 + 500 },
  ]);
  const g2 = th2.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(g2 && g2.querySelector('.ai-turn-fold-body').querySelectorAll('.ai-step').length === 1);
  assert.equal(th2.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'assistant').length, 0);
});

test('实时 endAiTurn：断连无结论（keep=null）清掉空气泡并把过程折进回合组', async () => {
  const { ai, state } = await setup();
  const th = ai.createAiThread({ title: '断连收口' });
  state.activeThreadId = th.id;
  const token = ai.beginAiTurn(th);
  const doc = ai.renderAiMessage('user', '看下磁盘').ownerDocument;
  const step = doc.createElement('div');
  step.className = 'ai-step';
  step.dataset.tool = 'exec';
  step.dataset.status = 'ok';
  ai.appendToThreadView(th, step);
  const emptyBubble = ai.renderAiMessage('assistant', '', { thread: th });
  assert.ok(th.containerEl.contains(emptyBubble), '断连前留给模型的空气泡先挂在回合容器里');

  ai.endAiTurn(th, token);

  const group = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(group, '回合容器仍在');
  assert.equal(group.dataset.state, 'done', '收口后转 done');
  assert.equal(group.dataset.hasTools, 'true');
  assert.equal(group.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'assistant').length, 0,
    '残留空壳 .ai-msg.assistant 气泡被清理');
  assert.equal(group.querySelector('.ai-turn-conclusion'), null, '无结论不生成 .ai-turn-conclusion');
  assert.equal(group.querySelector('.ai-live-steps'), null, '执行中视窗已折叠，不留未收口的过程区');
  const foldBody = group.querySelector('.ai-turn-fold-body');
  assert.ok(foldBody && foldBody.hidden === true, '过程折叠进默认收起的折叠区');
  assert.equal(foldBody.querySelectorAll('.ai-step').length, 1, '已完成步骤保留在折叠区');
  assert.ok(group.querySelector('.ai-turn-fold-head'), '折叠头存在');

  // 断连且一条过程都没有：空壳回合组直接移除，不留孤立回合头
  const token2 = ai.beginAiTurn(th);
  ai.renderAiMessage('assistant', '', { thread: th });
  ai.endAiTurn(th, token2);
  assert.equal(th.containerEl.children.filter((c) => c.className === 'ai-turn-group').length, 1,
    '无过程无结论的空回合组不残留');
});

test('历史回放用户消息时间戳：保留原始 entry.at 且 CSS 令其靠右紧贴「我」头像', async () => {
  const { ai, state } = await setup();
  const at = new Date(2026, 0, 5, 9, 7, 0).getTime();
  const th = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '你好', mentions: [], chips: [], at },
    { kind: 'message', role: 'assistant', text: '你好，有什么可以帮你的', mentions: [], at: at + 1000 },
  ]);
  const userBubble = th.containerEl.children.find((c) => c.className.includes('ai-msg') && c.dataset.role === 'user');
  assert.ok(userBubble, '用户气泡存在');
  const userMeta = userBubble.querySelector('.ai-meta-text');
  assert.ok(userMeta, '用户气泡带元信息时间');
  assert.equal(userMeta.children[0].textContent, '09:07', '历史回放用 entry.at 还原原始发送时间，不覆写成打开时刻');

  // renderAiMessage 的 opts.at 入参
  const direct = ai.renderAiMessage('user', '再问一句', { thread: th, at });
  assert.equal(direct.querySelector('.ai-meta-text').children[0].textContent, '09:07');
  // 不传 at 的实时消息仍走当前时钟格式 HH:MM
  const live = ai.renderAiMessage('user', '实时', { thread: th });
  assert.match(live.querySelector('.ai-meta-text').children[0].textContent, /^\d{2}:\d{2}$/);

  // CSS 契约：全局 .ai-meta-text 的 flex:1 1 auto 会把 row-reverse 行里的时间拉到最左
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  const ruleRe = /\.ai-msg\.user \.ai-meta-text\s*\{([^}]*)\}/g;
  const hits = [...css.matchAll(ruleRe)].map((m) => m[1]);
  assert.equal(hits.length, 1, '用户消息 .ai-meta-text 只有一条覆盖规则（全局规则唯一的定向特例）');
  assert.match(hits[0], /flex:\s*0 0 auto;/, '不吃 flex:1 spare space，紧跟「我」头像');
  assert.match(hits[0], /text-align:\s*right;/, '折行时仍靠右');
});

test('实时 endAiTurn：mountAgentStep 后中止占位气泡清场，已达步骤折进折叠区且不留空壳', async () => {
  const { ai, state, doc } = await setup();
  const th = ai.createAiThread({ title: '中止收口' });
  state.activeThreadId = th.id;
  const token = ai.beginAiTurn(th);
  const step = doc.createElement('div');
  step.className = 'ai-step';
  step.dataset.tool = 'exec';
  step.dataset.status = 'aborted';
  ai.mountAgentStep(th, step);
  const placeholder = ai.renderAiMessage('assistant', '（已停止生成）', { thread: th });
  placeholder.dataset.responseState = 'aborted';
  const live = th.containerEl.querySelector('.ai-live-steps');
  assert.ok(live, '执行中过程视窗已挂载');

  ai.endAiTurn(th, token);

  const group = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(group, '回合容器仍在');
  assert.equal(group.dataset.state, 'done');
  assert.equal(group.querySelector('.ai-live-steps'), null, '执行中视窗已收口，不再停在「正在执行」');
  assert.equal(group.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'assistant').length, 0,
    '占位气泡已清场，不留空壳 assistant 气泡');
  assert.equal(group.querySelector('.ai-turn-conclusion'), null, '占位文本不当结论气泡');
  const foldBody = group.querySelector('.ai-turn-fold-body');
  assert.ok(foldBody && foldBody.hidden === true, '过程折进默认收起的折叠区');
  assert.equal(foldBody.querySelectorAll('.ai-step').length, 1, '已执行步骤保留在折叠区');
  assert.equal(foldBody.querySelectorAll('.ai-live-note').length, 0, '「（已停止生成）」不得降级成过程说明行');

  // 无过程步骤时保持原样：占位气泡照常早退可见，不生成折叠区
  const th2 = ai.createAiThread({ title: '纯中止' });
  state.activeThreadId = th2.id;
  const token2 = ai.beginAiTurn(th2);
  const only = ai.renderAiMessage('assistant', '（已停止生成）', { thread: th2 });
  only.dataset.responseState = 'aborted';
  ai.endAiTurn(th2, token2);
  const g2 = th2.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(g2, '无过程时回合组保留');
  assert.equal(g2.dataset.state, 'done');
  assert.ok(g2.contains(only), '无过程时占位气泡原样保留');
  assert.equal(g2.querySelector('.ai-turn-fold-body'), null, '无过程不生成折叠区');
});

test('历史回放：turnDurationMs 为 null/空串时折叠头回退「已执行 N 步」，不误显「工作了 1 秒」', async () => {
  const { ai, state } = await setup();
  const t = new Date(2026, 0, 5, 11, 0, 0).getTime();
  const th = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '查一下负载', mentions: [], chips: [], at: t },
    { kind: 'tool', name: 'exec', command: 'uptime', status: 'ok', exitCode: 0, at: t + 500 },
    { kind: 'message', role: 'assistant', text: '负载偏高', agentTurn: true, turnDurationMs: null, at: t + 1000 },
  ]);
  const group = th.containerEl.children.find((c) => c.className === 'ai-turn-group');
  assert.ok(group, '回放生成回合容器');
  const label = group.querySelector('.ai-turn-fold-label');
  assert.equal(label.textContent, '已执行 1 步', 'turnDurationMs:null 经 Number(null)===0 误显「工作了 1 秒」的回归已堵');
  assert.equal(group.querySelector('.ai-msg[data-role="assistant"]').querySelector('.ai-body').textContent, '负载偏高');

  // 空串同样视为无有效耗时；有真实耗时仍按耗时展示
  const th2 = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '再看一次', mentions: [], chips: [], at: t },
    { kind: 'tool', name: 'exec', command: 'uptime', status: 'ok', exitCode: 0, at: t + 500 },
    { kind: 'message', role: 'assistant', text: '正常', agentTurn: true, turnDurationMs: '', at: t + 1000 },
  ]);
  assert.equal(th2.containerEl.querySelector('.ai-turn-fold-label').textContent, '已执行 1 步', '空串不误判为 0ms');

  const th3 = replayThread(ai, state, [
    { kind: 'message', role: 'user', text: '第三次', mentions: [], chips: [], at: t },
    { kind: 'tool', name: 'exec', command: 'uptime', status: 'ok', exitCode: 0, at: t + 500 },
    { kind: 'message', role: 'assistant', text: '好了', agentTurn: true, turnDurationMs: 12000, at: t + 12000 },
  ]);
  assert.equal(th3.containerEl.querySelector('.ai-turn-fold-label').textContent, '工作了 12 秒', '有效耗时照常展示');
});

test('Issue #8: 用户气泡悬停编辑钮直属 .ai-meta，O(1) data-busy 同步与忙态/切线程竞态守卫', async () => {
  const { ai, $, state, toasts } = await setup();
  const th = ai.createAiThread({ title: '悬停编辑' });
  ai.switchAiThread(th.id);
  const assistant = ai.renderAiMessage('assistant', '你好');
  const assistantMeta = assistant.children.find((c) => c.className === 'ai-meta');
  assert.equal(assistantMeta.children.some((c) => c.className === 'ai-edit'), false, '助手消息不渲染 .ai-edit');

  const user = ai.renderAiMessage('user', '第一句');
  th.history.push({ role: 'user', content: '第一句' }, { role: 'assistant', content: '答1' });
  const userMeta = user.children.find((c) => c.className === 'ai-meta');
  const copyIdx = userMeta.children.findIndex((c) => c.className === 'ai-copy');
  const editIdx = userMeta.children.findIndex((c) => c.className === 'ai-edit');
  assert.ok(copyIdx >= 0 && editIdx === copyIdx + 1, '.ai-edit 紧跟 .ai-copy 直属 .ai-meta');

  // O(1) data-busy 同步 + 忙态点击打开被拦
  ai.setAiBusy(true);
  assert.equal($('#ai-messages').dataset.busy, 'true', 'setAiBusy(true) 写 #ai-messages[data-busy="true"]');
  th.req = { id: 'req-busy' };
  userMeta.children[editIdx].listeners.get('click')({ stopPropagation() {} });
  assert.equal(user.querySelector('.ai-edit-box'), null, '忙态不得展开编辑框');
  assert.ok(toasts.some((t) => /正在处理中/.test(t.message)));

  // 空闲后点击 .ai-edit 展开编辑框；保存瞬间变为忙态时必须拦截并不截断历史
  th.req = null;
  ai.setAiBusy(false);
  assert.equal($('#ai-messages').dataset.busy, 'false');
  userMeta.children[editIdx].listeners.get('click')({ stopPropagation() {} });
  const box = user.querySelector('.ai-edit-box');
  assert.ok(box, '点击悬停 .ai-edit 展开原地编辑框');
  const ta = box.querySelector('.ai-edit-input');
  ta.value = '修改后';
  th.req = { id: 'req-race' };
  box.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  assert.equal(th.history.length, 2, '保存竞态命中忙态时不得截断 history');
  assert.ok(user.classList.contains('editing'), '忙态拦截后保留编辑框供用户稍后重试');

  // 切走线程后的保存竞态：直接收起旧编辑框，不改旧线程历史
  th.req = null;
  const th2 = ai.createAiThread({ title: '另一个线程' });
  ai.switchAiThread(th2.id);
  box.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  assert.equal(th.history.length, 2, '切走线程后保存不得改动旧线程');
  assert.equal(user.classList.contains('editing'), false);
});

test('Issue #8: 编辑框单实例约束、自动撑高与 Ctrl/Cmd+Enter / Esc / IME 快捷键', async () => {
  const { ai, state } = await setup();
  const th = ai.createAiThread({ title: '快捷键' });
  state.activeThreadId = th.id;
  const u1 = ai.renderAiMessage('user', '问题 A');
  const u2 = ai.renderAiMessage('user', '问题 B');
  th.history.push(
    { role: 'user', content: '问题 A' },
    { role: 'assistant', content: '回答 A' },
    { role: 'user', content: '问题 B' },
    { role: 'assistant', content: '回答 B' },
  );

  ai.startEditUserBubble(u1);
  assert.equal(u1.classList.contains('editing'), true);
  ai.startEditUserBubble(u2);
  assert.equal(u1.classList.contains('editing'), false, '同线程打开新编辑框会自动关闭旧编辑框');
  assert.equal(u1.querySelector('.ai-edit-box'), null);
  assert.equal(u2.classList.contains('editing'), true);

  const ta = u2.querySelector('.ai-edit-input');
  ta.scrollHeight = 148;
  ta.listeners.get('input')();
  assert.equal(ta.style.height, '148px');
  assert.equal(ta.style.overflowY, 'hidden');
  ta.scrollHeight = 320;
  ta.listeners.get('input')();
  assert.equal(ta.style.height, '220px', '超过 220px 封顶并开启内部滚动');
  assert.equal(ta.style.overflowY, 'auto');

  // IME 组合态忽略 Escape 与 Ctrl+Enter
  let prevented = false;
  ta.listeners.get('keydown')({ key: 'Escape', isComposing: true, preventDefault() { prevented = true; }, stopPropagation() {} });
  assert.equal(prevented, false);
  assert.equal(u2.classList.contains('editing'), true);

  let stopped = false;
  ta.listeners.get('keydown')({ key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.equal(prevented && stopped, true, 'Esc 取消编辑并阻止冒泡');
  assert.equal(u2.classList.contains('editing'), false);

  // Ctrl+Enter 提交保存并重发
  ai.startEditUserBubble(u2);
  const ta2 = u2.querySelector('.ai-edit-input');
  ta2.value = '问题 B2';
  const saveBtn = u2.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发');
  saveBtn.click = () => saveBtn.listeners.get('click')();
  ta2.listeners.get('keydown')({ key: 'Enter', ctrlKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(th.history.at(-1).content, '问题 B2');
});

test('Issue #8: 重复提问精准截断首条 + entries/history 同步落盘与重载回放无僵尸', async () => {
  const { ai, state, calls } = await setup();
  const th = ai.createAiThread({ title: '新对话' });
  ai.switchAiThread(th.id);

  // 连续发两轮完全相同的提问
  const p1 = ai.aiSend('检查 nginx');
  const h1 = state.aiReq;
  h1.acc = '首轮回复';
  ai.aiFinishHolder({ requestId: h1.id });
  await p1;

  const p2 = ai.aiSend('检查 nginx');
  const h2 = state.aiReq;
  h2.acc = '次轮回复';
  ai.aiFinishHolder({ requestId: h2.id });
  await p2;

  const userBubbles = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(userBubbles.length, 2);
  assert.ok(userBubbles[0].dataset.entryId && userBubbles[1].dataset.entryId);
  assert.notEqual(userBubbles[0].dataset.entryId, userBubbles[1].dataset.entryId, '重复提问各自拥有独立 entryId');
  assert.equal(th.history[0].entryId, userBubbles[0].dataset.entryId);
  assert.equal(th.entries.filter((e) => e.kind === 'message').length, 4);

  // 编辑第一条重复提问（不应误伤第二条）
  ai.startEditUserBubble(userBubbles[0]);
  const ta = userBubbles[0].querySelector('.ai-edit-input');
  ta.value = '检查 haproxy';
  userBubbles[0].querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  const h3 = state.aiReq;
  h3.acc = '新首轮回复';
  ai.aiFinishHolder({ requestId: h3.id });
  await flush();

  assert.equal(th.history.length, 2, '截断并重发后 history 仅剩新第 1 轮');
  assert.equal(th.history[0].content, '检查 haproxy');
  assert.equal(th.entries.filter((e) => e.role === 'user').map((e) => e.text).join('|'), '检查 haproxy',
    'thread.entries 同步截断，旧第 2 轮不会残留成僵尸');
  assert.equal(th.title, '检查 haproxy', '首轮自动标题随新提问刷新');

  // 立即持久化快照 + 模拟重启回放
  await ai.flushThreadPersist();
  const saveCall = calls.filter((c) => c.channel === 'ai:threadsSave').at(-1);
  assert.ok(saveCall, '编辑截断触发 ai:threadsSave 落盘');
  assert.equal(saveCall.payload.thread.entries.filter((e) => e.role === 'user').map((e) => e.text).join('|'), '检查 haproxy');

  const replayed = replayThread(ai, state, saveCall.payload.thread.entries);
  const replayedUsers = replayed.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(replayedUsers.length, 1);
  assert.equal(replayedUsers[0].dataset.entryId, saveCall.payload.thread.entries[0].id, '重载回放还原 entryId');
});

test('Issue #8: explain 包装模式编辑、压缩前历史重建、chips 保留过滤、D2-1 路径守卫与手动改名保护', async () => {
  const { ai, state, toasts } = await setup(async (channel, payload) => {
    if (channel === 'ai:guard-path') {
      return { policies: payload.paths.map((p) => (p.includes('shadow') ? 'deny' : 'allow')) };
    }
    return { requestId: payload.requestId };
  });
  const th = ai.createAiThread({ title: '新对话' });
  ai.switchAiThread(th.id);

  // 1) messageEntryOf 不再丢弃无 type:'chip' 的持久化 chip 元信息
  const persistedChip = { kind: 'file', hostKey: 'h1', hostName: 'web-01', path: '/etc/nginx.conf', label: 'nginx.conf' };
  const builtEntry = ai.messageEntryOf('查看 /etc/nginx.conf', { role: 'user', chips: [persistedChip], mode: 'explain', md: true });
  assert.equal(builtEntry.chips.length, 1, '持久化 chip 再次落库不得被过滤掉');
  assert.equal(builtEntry.mode, 'explain');

  // 2) explain 包装模式 + chips 保留/过滤 + 手动重命名保护
  const pExp = ai.aiSend('oom-killer on /etc/nginx.conf', 'explain', { chips: [persistedChip], mentions: [{ hostKey: 'h1', label: 'web-01' }] });
  state.aiReq.acc = '解释结果';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await pExp;
  await ai.renameAiThread(th.id, '我的自定义排障');

  const uExp = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  ai.startEditUserBubble(uExp);
  const taExp = uExp.querySelector('.ai-edit-input');
  // 命中敏感路径时被 D2-1 硬拦
  taExp.value = '看看 @web-01:/etc/shadow';
  uExp.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  await flush();
  await flush();
  assert.ok(toasts.some((t) => /敏感路径/.test(t.message)), '编辑态同样受 D2-1 敏感路径守卫保护');
  assert.equal(uExp.classList.contains('editing'), true, '被拦截后停留在编辑态');

  // 正常修改 explain 文本且保留 /etc/nginx.conf 锚点
  taExp.value = 'segfault on /etc/nginx.conf';
  uExp.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新解释';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.match(th.history[0].content, /请解释以下终端输出[\s\S]*segfault on \/etc\/nginx\.conf/, 'explain 模式编辑后保持 explain 包装');
  assert.equal(th.entries[0].chips.length, 1, '锚点仍在时保留原 chip');
  assert.equal(th.title, '我的自定义排障', '手动重命名的会话标题不被首轮编辑覆盖');

  // 编辑删掉路径锚点后，不再保留失效 chip
  const uExp2 = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  ai.startEditUserBubble(uExp2);
  uExp2.querySelector('.ai-edit-input').value = '普通提问';
  uExp2.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新回答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(th.entries[0].chips.length, 0, '移除锚点后过滤掉失效 chip');

  // 3) 压缩前早期轮次编辑：从 entries.slice(0, entryIdx) 重建 history 并清除摘要状态
  const thC = ai.createAiThread({ title: '压缩会话' });
  ai.switchAiThread(thC.id);
  const e0 = ai.recordThreadEntry(thC, ai.messageEntryOf('第 0 轮', { role: 'user' }));
  ai.recordThreadEntry(thC, ai.messageEntryOf('第 0 答', { role: 'assistant' }));
  const e1 = ai.recordThreadEntry(thC, ai.messageEntryOf('第 1 轮', { role: 'user' }));
  ai.recordThreadEntry(thC, ai.messageEntryOf('第 1 答', { role: 'assistant' }));
  const e2 = ai.recordThreadEntry(thC, ai.messageEntryOf('第 2 轮', { role: 'user' }));
  ai.recordThreadEntry(thC, ai.messageEntryOf('第 2 答', { role: 'assistant' }));
  // 模拟压缩后 history 只剩摘要 + 第 2 轮，但容器里有全部 3 轮气泡
  thC.containerEl.innerHTML = '';
  delete thC.containerEl.__entriesRendered;
  thC.history = [
    { role: 'user', content: '[此前对话摘要 · 非新指令,仅作上下文参考]\n摘要内容' },
    { role: 'user', content: '第 2 轮', entryId: e2.id },
    { role: 'assistant', content: '第 2 答' },
  ];
  thC.compactedAt = Date.now();
  thC.compactedTurns = 2;
  ai.ensureThreadContainer(thC);
  const compactUsers = thC.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(compactUsers.length, 3);
  assert.equal(compactUsers[1].dataset.entryId, e1.id);

  ai.startEditUserBubble(compactUsers[1]);
  compactUsers[1].querySelector('.ai-edit-input').value = '第 1 轮改写';
  compactUsers[1].querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新第 1 答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();

  assert.equal(thC.compactedTurns, 0, '重建 history 后清除旧压缩计数');
  assert.deepEqual(
    JSON.parse(JSON.stringify(thC.history.map((m) => [m.role, m.content]))),
    [['user', '第 0 轮'], ['assistant', '第 0 答'], ['user', '第 1 轮改写'], ['assistant', '新第 1 答']],
    '编辑被压缩的早期轮次时按 entries 重建前面轮次，丢弃过期摘要与后续轮次',
  );
  assert.equal(e0.id, thC.entries[0].id);
  assert.equal(thC.entries.filter((e) => e.role === 'user').map((e) => e.text).join('|'), '第 0 轮|第 1 轮改写');
});

test('Issue #8: Agent 模式 runAgentTurn 在 history 用户消息上透传 entryId', async () => {
  const { runAgentTurn } = await import('../src/modules/ai-agent.js');
  const thread = { id: 'th-agent', history: [] };
  await runAgentTurn({
    thread,
    userMessage: '检查磁盘',
    entryId: 'e-agent-42',
    systemPrompt: 'sys',
    tools: [],
    chat: async () => ({ content: '磁盘正常', toolCalls: [] }),
    execTool: async () => ({ status: 'done', output: '' }),
    adapter: {},
  });
  assert.equal(thread.history[0].role, 'user');
  assert.equal(thread.history[0].entryId, 'e-agent-42', 'Agent 路径 history 用户消息携带 entryId');
});

test('Issue #8 回归(Sol #1): 未配置模型时拒绝重发/重新生成/编辑，绝不擦除已有对话历史', async () => {
  const { ai, state, toasts } = await setup();
  const th = ai.createAiThread({ title: '保留对话' });
  ai.switchAiThread(th.id);
  const p1 = ai.aiSend('第一轮');
  state.aiReq.acc = '第一答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p1;

  // 清空已启用模型，模拟用户删光模型后再点编辑/重新生成/失败重发
  state.settings.ai.models = [];
  state.settings.ai.model = '';
  ai.syncSelectedModelsFromSettings();

  const u = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  ai.startEditUserBubble(u);
  u.querySelector('.ai-edit-input').value = '改写第一轮';
  u.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  assert.equal(th.history.length, 2, '无模型时编辑保存不得截断 history');
  assert.equal(th.entries.length, 2, '无模型时编辑保存不得截断 entries');
  assert.equal(th.containerEl.querySelectorAll('.ai-msg').length, 2, '无模型时不得删除 DOM 气泡');
  assert.ok(toasts.some((t) => /请先配置 AI 模型/.test(t.message)));

  assert.equal(ai.regenerateLastAnswer(), false, '无模型时 regenerateLastAnswer 返回 false');
  assert.equal(th.history.length, 2, '无模型时 regenerateLastAnswer 不得截断 history');
  assert.equal(th.entries.length, 2);

  const a = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'assistant')[0];
  a.dataset.responseState = 'failed';
  a.listeners.get('click')({ target: a.querySelector('[data-ai-retry]'), stopPropagation() {} });
  assert.equal(th.history.length, 2, '无模型时失败重发不得截断 history');
  assert.equal(th.entries.length, 2);
});

test('Issue #8 回归(Sol #2): guardDraftPaths 异步期间取消或切换编辑框，返回后绝不误发', async () => {
  const gate1 = deferred();
  const gate2 = deferred();
  let guardCall = 0;
  const { ai, state, calls } = await setup(async (channel, payload) => {
    if (channel === 'ai:guard-path') {
      guardCall += 1;
      await (guardCall === 1 ? gate1.promise : gate2.promise);
      return { policies: payload.paths.map(() => 'allow') };
    }
    return { requestId: payload.requestId };
  });
  const th = ai.createAiThread({ title: '异步取消' });
  ai.switchAiThread(th.id);
  const p1 = ai.aiSend('第一轮');
  state.aiReq.acc = '答1';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p1;
  const p2 = ai.aiSend('第二轮');
  state.aiReq.acc = '答2';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p2;

  const [u1, u2] = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  const chatCountBefore = calls.filter((c) => c.channel === 'ai:chat').length;

  // 场景 A: 触发异步路径守卫后用户点取消
  ai.startEditUserBubble(u1);
  u1.querySelector('.ai-edit-input').value = '看 @web-01:/var/log/syslog';
  u1.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  u1.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '取消').listeners.get('click')();
  gate1.resolve();
  await flush();
  await flush();
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, chatCountBefore, '已取消的编辑在守卫返回后不得发送');
  assert.equal(th.history.length, 4, '已取消的编辑不得截断 history');

  // 场景 B: 触发异步路径守卫后用户转去编辑另一条气泡（旧编辑被取代）
  ai.startEditUserBubble(u1);
  u1.querySelector('.ai-edit-input').value = '看 @web-01:/var/log/nginx.log';
  u1.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  ai.startEditUserBubble(u2);
  gate2.resolve();
  await flush();
  await flush();
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, chatCountBefore, '被新编辑取代的旧保存不得发送');
  assert.equal(th.history.length, 4);
  assert.equal(u2.classList.contains('editing'), true);
});

test('Issue #8 回归(Sol #3): 编辑正文粘贴凭据触发 D2-3 二选一守卫，未确认前绝不截断，脱敏/取消均可靠', async () => {
  const { ai, $, state, calls } = await setup();
  const th = ai.createAiThread({ title: '凭据守卫' });
  ai.switchAiThread(th.id);
  const p1 = ai.aiSend('查看配置');
  state.aiReq.acc = '配置正常';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p1;

  const u = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  const chatCount0 = calls.filter((c) => c.channel === 'ai:chat').length;
  ai.startEditUserBubble(u);
  u.querySelector('.ai-edit-input').value = '请检查 export PASSWORD="superSecretValue99"';
  u.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  await flush();
  await flush();

  assert.equal($('#ai-chip-warn').dataset.mode, 'secret', '编辑粘贴凭据必须触发 D2-3 凭据警示条');
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, chatCount0, '用户确认前不得外发');
  assert.equal(th.history.length, 2, '用户确认前不得截断原对话');

  // 取消编辑必须清掉挂起的 pendingSecretSend 并隐藏警示条
  u.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '取消').listeners.get('click')();
  assert.equal(ai.takePendingSecretSend(), null, '取消编辑时必须清空暂存的待发凭据编辑');
  assert.equal($('#ai-chip-warn').classList.contains('hidden'), true);

  // 再次触发凭据提示后，模拟用户点击「自动脱敏后发送」
  ai.startEditUserBubble(u);
  u.querySelector('.ai-edit-input').value = '请检查 export PASSWORD="superSecretValue99"';
  u.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  await flush();
  await flush();
  const pending = ai.takePendingSecretSend();
  assert.ok(pending && pending.opts?.editContext, '凭据守卫挂起编辑上下文');
  const redacted = await ai.redactTextViaIpc(pending.text);
  assert.ok(!redacted.text.includes('superSecretValue99'), '凭据已被脱敏');
  const sendP = ai.aiSend(redacted.text, pending.mode, { ...pending.opts, secretAck: true });
  state.aiReq.acc = '脱敏后回复';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await sendP;

  assert.equal(th.history.length, 2, '确认脱敏发送后正确截断并重发');
  assert.ok(!th.history[0].content.includes('superSecretValue99'), '发给模型与落库的均为脱敏后文本');
  assert.equal(th.entries.filter((e) => e.role === 'user').length, 1);
});

test('Issue #8 回归(Sol #4): 已知 entryId 不在 history 时绝不按位置误删无关轮次，而是按 entries 确定性重建', async () => {
  const { ai, state } = await setup();
  const th = ai.createAiThread({ title: '失配保护' });
  ai.switchAiThread(th.id);

  const e0 = ai.recordThreadEntry(th, ai.messageEntryOf('第 0 轮', { role: 'user' }));
  ai.recordThreadEntry(th, ai.messageEntryOf('第 0 答', { role: 'assistant' }));
  const e1 = ai.recordThreadEntry(th, ai.messageEntryOf('第 1 轮', { role: 'user' }));
  ai.recordThreadEntry(th, ai.messageEntryOf('第 1 答', { role: 'assistant' }));
  const e2 = ai.recordThreadEntry(th, ai.messageEntryOf('第 2 轮', { role: 'user' }));
  ai.recordThreadEntry(th, ai.messageEntryOf('第 2 答', { role: 'assistant' }));

  // 制造 history 与 DOM 偏移：history 里只有 e0 和 e2（e1 缺失），DOM 里有全部 3 条；
  // 盲目倒数第 2 条会误命中 history[0](e0) 并删光 e0！
  th.containerEl.innerHTML = '';
  delete th.containerEl.__entriesRendered;
  th.history = [
    { role: 'user', content: '第 0 轮', entryId: e0.id },
    { role: 'assistant', content: '第 0 答' },
    { role: 'user', content: '第 2 轮', entryId: e2.id },
    { role: 'assistant', content: '第 2 答' },
  ];
  ai.ensureThreadContainer(th);
  const users = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(users[1].dataset.entryId, e1.id);

  ai.startEditUserBubble(users[1]);
  users[1].querySelector('.ai-edit-input').value = '第 1 轮新问';
  users[1].querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新答1';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();

  assert.deepEqual(
    JSON.parse(JSON.stringify(th.history.map((m) => [m.role, m.content]))),
    [['user', '第 0 轮'], ['assistant', '第 0 答'], ['user', '第 1 轮新问'], ['assistant', '新答1']],
    'e0 必须完整保留，不得被错误的位置兜底删掉',
  );
});

test('Issue #8 回归(Sol #5): 重发历史中较早的失败气泡不得抹掉后续已成功的对话轮次', async () => {
  let failOnce = true;
  const { ai, state } = await setup(async (channel, payload) => {
    if (channel === 'ai:chat' && failOnce) {
      failOnce = false;
      throw new Error('临时超时');
    }
    return { requestId: payload.requestId };
  });
  const th = ai.createAiThread({ title: '旧失败重发' });
  ai.switchAiThread(th.id);

  // 第 1 轮失败
  await ai.aiSend('第一轮失败问题');
  const failedBubble = th.containerEl.children.at(-1);
  assert.equal(failedBubble.dataset.responseState, 'failed');

  // 第 2 轮成功
  const p2 = ai.aiSend('第二轮成功问题');
  state.aiReq.acc = '第二轮成功回答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p2;
  assert.equal(th.history.length, 3); // u1 + u2 + a2

  // 点击第 1 轮（非末尾）失败气泡的重发按钮：后续第 2 轮必须完整保留
  failedBubble.listeners.get('click')({ target: failedBubble.querySelector('[data-ai-retry]'), stopPropagation() {} });
  state.aiReq.acc = '重发后的回答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();

  assert.ok(th.history.some((m) => m.content === '第二轮成功问题'), '后续成功提问必须保留');
  assert.ok(th.history.some((m) => m.content === '第二轮成功回答'), '后续成功回答必须保留');
  assert.equal(th.history.at(-2).content, '第一轮失败问题', '旧失败问题以新轮次重发');
  assert.equal(th.entries.filter((e) => e.text === '第二轮成功问题').length, 1, 'entries 中的后续成功轮次同样保留');
});

test('Issue #8 回归(Sol #6/#8/#9): 文件 chip 换路径自动剔除、@mentions 随编辑重算、手动标题不误判解释前缀、旧版 explain 回放还原模式', async () => {
  const { ai, state } = await setup();
  state.hosts = [
    { id: 'h1', name: 'web-01', host: '10.0.0.1' },
    { id: 'h2', name: 'db-02', host: '10.0.0.2' },
  ];
  const th = ai.createAiThread({ title: '新对话' });
  ai.switchAiThread(th.id);

  const fileChip = { kind: 'file', hostKey: 'h1', hostName: 'web-01', path: '/etc/nginx.conf', label: 'nginx.conf' };
  const p1 = ai.aiSend('@web-01 看 /etc/nginx.conf', '', {
    chips: [fileChip],
    mentions: [{ hostKey: 'h1', label: 'web-01' }],
  });
  state.aiReq.acc = '已看';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p1;

  // Sol #8: 普通问答首轮被手动改名为「解释：...」后，编辑首轮绝不可覆盖手动标题
  const manualWithExplainPrefix = ai.deriveThreadTitle('解释：@web-01 看 /etc/nginx.conf');
  await ai.renameAiThread(th.id, manualWithExplainPrefix);

  // Sol #6a: 同主机换文件路径 -> 旧 nginx.conf 文件 chip 必须剔除（不得因同主机名残留）
  const u1 = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  ai.startEditUserBubble(u1);
  u1.querySelector('.ai-edit-input').value = '@web-01 看 /etc/haproxy.cfg';
  u1.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(th.entries[0].chips.length, 0, '同主机换文件路径后必须移除过期文件 chip');
  assert.equal(th.entries[0].mentions.map((m) => m.hostKey).join(','), 'h1', '@web-01 仍在时保留对应 mention');
  assert.equal(th.title, manualWithExplainPrefix, '手动改为「解释：…」前缀的标题不得被普通问答编辑覆盖');

  // Sol #6b: 删掉 @web-01 并改为 @db-02 -> mentions 必须同步剔除 h1 并解析出 h2
  const u2 = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  ai.startEditUserBubble(u2);
  u2.querySelector('.ai-edit-input').value = '@db-02 查慢查询';
  u2.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '查好了';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(th.entries[0].mentions.map((m) => m.hostKey).join(','), 'h2', '移除 @web-01 改为 @db-02 后 mentions 同步更新');

  // 彻底移除所有 @主机 -> mentions 清空
  const u3 = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  ai.startEditUserBubble(u3);
  u3.querySelector('.ai-edit-input').value = '纯通用 Linux 问题';
  u3.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '通用答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(th.entries[0].mentions.length, 0, '删除 @主机后 mentions 必须清空');

  // Sol #9: 旧版持久化的 explain 条目（缺少 entry.mode/entry.md）回放时从 history 推断 explain 模式
  const legacyRaw = 'ERROR: bind 0.0.0.0:80 failed';
  const thLegacy = ai.createAiThread({ title: '旧版回放' });
  ai.switchAiThread(thLegacy.id);
  thLegacy.containerEl.innerHTML = '';
  delete thLegacy.containerEl.__entriesRendered;
  thLegacy.entries = [
    { id: 'legacy-u1', kind: 'message', role: 'user', text: legacyRaw, mentions: [], chips: [], at: Date.now() },
    { id: 'legacy-a1', kind: 'message', role: 'assistant', text: '端口被占用', mentions: [], chips: [], at: Date.now() },
  ];
  thLegacy.history = [
    { role: 'user', content: `请解释以下终端输出，指出关键信息、潜在问题与建议：\n\`\`\`\n${legacyRaw}\n\`\`\`` },
    { role: 'assistant', content: '端口被占用' },
  ];
  ai.ensureThreadContainer(thLegacy);
  const legacyUser = thLegacy.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  assert.equal(legacyUser.dataset.aiMode, 'explain', '旧版无 entry.mode 的 explain 回放应推断出 explain 模式');
  assert.equal(legacyUser.dataset.aiMd, '1');

  ai.startEditUserBubble(legacyUser);
  legacyUser.querySelector('.ai-edit-input').value = 'ERROR: bind 0.0.0.0:443 failed';
  legacyUser.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '443 被占用';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.match(thLegacy.history[0].content, /请解释以下终端输出[\s\S]*443 failed/, '旧版 explain 回放编辑后保持 explain 包装');
});

test('Issue #8 回归(Sol #42-1): Agent 模式主机预检失败（全部不可达或 scope 异常）绝不擦除原对话历史', async () => {
  // 在隔离 VM 中挂载真实 runner.js + ai.js（agentAvailable=true，范围内主机全部不可达）
  const { doc, $ } = createMockDocument({ trackWrites: false });
  const toasts = [];
  const state = {
    settings: { ai: { provider: 'custom', protocol: 'openai', baseUrl: 'https://saved.example/v1', model: 'm1', models: ['m1'], apiKeySet: true } },
    aiSelected: [], aiModels: [], sessions: new Map(), hosts: [{ id: 'h-down', name: 'down-01', host: '10.0.0.9' }],
    aiLinks: new Map([['h-down', { hostKey: 'h-down', status: 'error', error: '连接超时' }]]),
  };
  const context = vm.createContext({
    console, crypto: webcrypto, performance, Date, document: doc,
    window: { innerWidth: 1024, innerHeight: 768 }, CSS: { escape: (x) => x },
    setTimeout, clearTimeout, cancelAnimationFrame: () => {},
  });
  const core = new vm.SyntheticModule(['$', 'state', 'api', 'toast', 'openModal', 'closeModal', 'copyText', 'askConfirm', 'askPrompt', 'showCtxMenu'], function () {
    this.setExport('$', $); this.setExport('state', state);
    this.setExport('toast', (m, t) => toasts.push({ m, t }));
    this.setExport('showCtxMenu', () => {}); this.setExport('copyText', async () => true);
    this.setExport('askConfirm', async () => true); this.setExport('askPrompt', async () => '');
    this.setExport('openModal', () => {}); this.setExport('closeModal', () => {});
    this.setExport('api', async (ch, payload) => ({ requestId: payload?.requestId }));
  }, { context });
  const load = async (p) => new vm.SourceTextModule(await readFile(new URL(p, import.meta.url), 'utf8'), { context });
  const aiThreadStateMod = await load('../src/shared/ai-thread-state.js');
  await aiThreadStateMod.link(() => {}); await aiThreadStateMod.evaluate();
  aiThreadStateMod.namespace.installAiThreadState(state);
  const hosts = new vm.SyntheticModule(['escapeHtml'], function () { this.setExport('escapeHtml', (s) => String(s)); }, { context });
  const icons = await load('../src/shared/icons.js');
  const menuSpec = await load('../src/shared/menu-spec.js');
  const markdown = await load('../src/shared/markdown.js');
  const classification = await load('../src/shared/ai-command-blocks.js');
  const presets = await load('../src/shared/ai-presets.js');
  const termText = await load('../src/shared/term-text.js');
  const aiScope = await load('../src/shared/ai-scope.js');
  await aiScope.link(() => {}); await aiScope.evaluate();
  const targetState = await load('../src/shared/ai-target-state.js');
  await targetState.link((s) => ({ './ai-scope.js': aiScope }[s])); await targetState.evaluate();
  const contextReasoning = await load('../src/shared/ai-context-reasoning.js');
  const compact = await load('../src/shared/ai-compact.js');
  await compact.link((s) => ({ './ai-context-reasoning.js': contextReasoning }[s])); await compact.evaluate();
  const threadStore = await load('../src/shared/ai-thread-store.js');
  await threadStore.link(() => {}); await threadStore.evaluate();
  const aiSecrets = await load('../src/shared/ai-secrets.js');
  await aiSecrets.link(() => {}); await aiSecrets.evaluate();
  const aiSlash = await load('../src/shared/ai-slash.js');
  await aiSlash.link(() => {}); await aiSlash.evaluate();
  const overlayPos = await load('../src/shared/overlay-position.js');
  await overlayPos.link(() => {}); await overlayPos.evaluate();
  const overlayMgr = await load('../src/modules/overlay-manager.js');
  await overlayMgr.link(() => {}); await overlayMgr.evaluate();
  const popover = await load('../src/modules/popover.js');
  await popover.link((s) => ({ '../shared/overlay-position.js': overlayPos, './overlay-manager.js': overlayMgr }[s])); await popover.evaluate();
  const terminal = new vm.SyntheticModule(['getCommandBlockTarget', 'commandBlockTargetStatus', 'submitCommandBlock', 'readTerminalLines'], function () {
    this.setExport('getCommandBlockTarget', () => ({ ok: false }));
    this.setExport('commandBlockTargetStatus', () => ({ ok: false }));
    this.setExport('submitCommandBlock', async () => ({ ok: false }));
    this.setExport('readTerminalLines', () => '');
  }, { context });
  const interaction = new vm.SyntheticModule(['popupPosition'], function () {
    this.setExport('popupPosition', () => ({ left: 0, top: 0, placement: 'bottom' }));
  }, { context });
  const monitor = new vm.SyntheticModule(['addSnippetFromCmd', 'snippetNameFor', 'isSnippetCmd'], function () {
    this.setExport('addSnippetFromCmd', async () => true);
    this.setExport('snippetNameFor', (c) => String(c));
    this.setExport('isSnippetCmd', () => false);
  }, { context });
  const aiLinks = new vm.SyntheticModule([
    'aiLinkSession', 'beginThreadScopeChange', 'clearThreadLinks', 'connectedAiHostKeys',
    'ensureScopeOwners', 'getLinkState', 'isThreadScopeTokenCurrent', 'linkHost', 'linkHosts',
    'linkedSessionIds', 'linksForThread', 'probeConnectedLinks', 'reviveLink', 'threadAlive', 'unlinkHost',
  ], function () {
    this.setExport('aiLinkSession', () => null);
    this.setExport('beginThreadScopeChange', () => 1);
    this.setExport('clearThreadLinks', () => 0);
    this.setExport('connectedAiHostKeys', () => []);
    this.setExport('ensureScopeOwners', async () => {});
    this.setExport('getLinkState', (k) => state.aiLinks.get(k) || null);
    this.setExport('isThreadScopeTokenCurrent', () => true);
    this.setExport('linkHost', async () => ({ ok: false }));
    this.setExport('linkHosts', async () => []);
    this.setExport('linkedSessionIds', () => []);
    this.setExport('linksForThread', () => []);
    this.setExport('probeConnectedLinks', async () => {});
    this.setExport('reviveLink', async () => ({ ok: false, error: '连接超时' }));
    this.setExport('threadAlive', () => true);
    this.setExport('unlinkHost', async () => {});
  }, { context });
  const agentUi = new vm.SyntheticModule([
    'closeTargetMenu', 'createAgentAdapter', 'createAiNoticeElement', 'renderTargetMenu', 'updateModePicker', 'updateTargetBar',
  ], function () {
    this.setExport('closeTargetMenu', () => {});
    this.setExport('createAgentAdapter', () => ({}));
    this.setExport('createAiNoticeElement', () => doc.createElement('div'));
    this.setExport('renderTargetMenu', () => {});
    this.setExport('updateModePicker', () => {});
    this.setExport('updateTargetBar', () => {});
  }, { context });
  const agentRunBridge = await load('../src/modules/ai-agent-run/bridge.js');
  await agentRunBridge.link(() => {}); await agentRunBridge.evaluate();
  const { module: composerMod } = await loadVmGraph('src/modules/ai-composer.js', {
    context,
    stubs: { './core.js': core, './overlay-manager.js': overlayMgr, '../shared/ai-slash.js': aiSlash, '../shared/icons.js': icons },
  });
  const { namespace: runnerNs } = await loadVmGraph('src/modules/ai-agent-run/runner.js', {
    context,
    stubs: {
      '../core.js': core,
      '../ai-agent-ui.js': agentUi,
      '../ai-composer.js': composerMod,
      '../ai-links.js': aiLinks,
      '../terminal.js': terminal,
      './bridge.js': agentRunBridge,
      '../../shared/ai-target-state.js': targetState,
      '../../shared/ai-scope.js': aiScope,
    },
  });
  const agentRun = new vm.SyntheticModule(['agentAvailable', 'agentBinding', 'refreshAgentHostBar', 'runAgentSend', 'syncComposerScopeCheck', 'setAgentRunBridge'], function () {
    this.setExport('agentAvailable', (th) => Array.isArray(th?.scope) && th.scope.length > 0);
    this.setExport('agentBinding', () => ({ session: null }));
    this.setExport('refreshAgentHostBar', () => {});
    this.setExport('runAgentSend', runnerNs.runAgentSend);
    this.setExport('syncComposerScopeCheck', () => 0);
    this.setExport('setAgentRunBridge', agentRunBridge.namespace.setAgentRunBridge);
  }, { context });
  const { namespace: ai } = await loadVmGraph('src/modules/ai.js', {
    context,
    stubs: {
      './core.js': core, './overlay-manager.js': overlayMgr, './popover.js': popover, './hosts.js': hosts,
      '../shared/host-util.js': hosts, './snippets.js': monitor, './terminal.js': terminal, './interaction.js': interaction,
      './ai-composer.js': composerMod, './ai-agent-run.js': agentRun, './ai-links.js': aiLinks, './monitor.js': monitor,
      '../shared/icons.js': icons, '../shared/markdown.js': markdown, '../shared/ai-command-blocks.js': classification,
      '../shared/ai-presets.js': presets, '../shared/term-text.js': termText, '../shared/ai-target-state.js': targetState,
      '../shared/ai-context-reasoning.js': contextReasoning, '../shared/ai-compact.js': compact,
      '../shared/ai-thread-store.js': threadStore, '../shared/ai-secrets.js': aiSecrets, '../shared/menu-spec.js': menuSpec,
    },
  });
  ai.syncSelectedModelsFromSettings();
  const th = ai.createAiThread({ title: '原对话标题', scope: ['h-down'] });
  ai.switchAiThread(th.id);
  const e0 = ai.recordThreadEntry(th, ai.messageEntryOf('原问题', { role: 'user' }));
  ai.recordThreadEntry(th, ai.messageEntryOf('原回答', { role: 'assistant' }));
  th.history.push({ role: 'user', content: '原问题', entryId: e0.id }, { role: 'assistant', content: '原回答' });
  const u0 = ai.renderAiMessage('user', '原问题', { thread: th });
  u0.dataset.entryId = e0.id;
  ai.renderAiMessage('assistant', '原回答', { thread: th });

  // 触发编辑并重发：所有范围内主机均不可达 -> 拒绝发送且原 history/entries/title/DOM 100% 完好
  ai.startEditUserBubble(u0);
  u0.querySelector('.ai-edit-input').value = '修改后的问题';
  u0.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  await flush();
  await flush();

  assert.equal(th.history.length, 2, 'Agent 主机全不可达时不得擦除原 history');
  assert.equal(th.history[0].content, '原问题');
  assert.equal(th.entries.length, 2, 'Agent 主机全不可达时不得擦除原 entries');
  assert.equal(th.title, '原对话标题', 'Agent 主机全不可达时不得改写原标题');
  assert.equal(th.containerEl.querySelectorAll('.ai-msg').length, 2, 'Agent 主机全不可达时不得删除原 DOM 气泡');
  assert.ok(toasts.some((t) => /不可达/.test(t.m)));
});

test('Issue #8 回归(Sol #42-2): 异步路径/凭据守卫期间继续修改 textarea，旧快照绝不误发', async () => {
  const pathGate = deferred();
  const { ai, state, calls } = await setup(async (channel, payload) => {
    if (channel === 'ai:guard-path') {
      await pathGate.promise;
      return { policies: payload.paths.map(() => 'allow') };
    }
    return { requestId: payload.requestId };
  });
  const th = ai.createAiThread({ title: '修订锁' });
  ai.switchAiThread(th.id);
  const p1 = ai.aiSend('旧消息');
  state.aiReq.acc = '旧回复';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p1;

  const u = th.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  const chatBefore = calls.filter((c) => c.channel === 'ai:chat').length;
  ai.startEditUserBubble(u);
  const ta = u.querySelector('.ai-edit-input');
  ta.value = '看 @web-01:/var/log/a.log';
  ta.listeners.get('input')();
  u.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();

  // 守卫异步等待期间用户改写了输入内容
  ta.value = '看 @web-01:/var/log/b.log';
  ta.listeners.get('input')();
  pathGate.resolve();
  await flush();
  await flush();

  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, chatBefore, '修改 textarea 后旧快照不得发送');
  assert.equal(th.history.length, 2, '旧快照不得截断原对话');
  assert.equal(u.classList.contains('editing'), true);
});

test('Issue #8 回归(Sol #42-3/#42-4/#42-5/#42-6/#42-7): 已知 entryId 不误匹配旧无 ID 轮次、entries 末尾校验、basename/换主机/多词主机名、手动「新对话」与旧 explain 重建', async () => {
  const { ai, state } = await setup();
  state.hosts = [
    { id: 'h-ops', name: 'Ops Server', host: '10.1.0.5' },
    { id: 'h1', name: 'web-01', host: '10.1.0.1' },
    { id: 'h2', name: 'db-02', host: '10.1.0.2' },
  ];

  // Sol #42-3: 两条相同提问，history 仅存第 1 条（无 entryId），第 2 条有 entryId 但不在 history 中
  const th3 = ai.createAiThread({ title: '重复ID隔离' });
  ai.switchAiThread(th3.id);
  const e1 = ai.recordThreadEntry(th3, ai.messageEntryOf('检查 nginx', { role: 'user' }));
  ai.recordThreadEntry(th3, ai.messageEntryOf('答1', { role: 'assistant' }));
  const e2 = ai.recordThreadEntry(th3, ai.messageEntryOf('检查 nginx', { role: 'user' }));
  ai.recordThreadEntry(th3, ai.messageEntryOf('答2', { role: 'assistant' }));
  th3.containerEl.innerHTML = '';
  delete th3.containerEl.__entriesRendered;
  th3.history = [
    { role: 'user', content: '检查 nginx' }, // 旧版无 entryId
    { role: 'assistant', content: '答1' },
  ];
  ai.ensureThreadContainer(th3);
  const users3 = th3.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(users3[1].dataset.entryId, e2.id);

  ai.startEditUserBubble(users3[1]);
  users3[1].querySelector('.ai-edit-input').value = '检查 haproxy';
  users3[1].querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新答2';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.deepEqual(
    JSON.parse(JSON.stringify(th3.history.map((m) => [m.role, m.content]))),
    [['user', '检查 nginx'], ['assistant', '答1'], ['user', '检查 haproxy'], ['assistant', '新答2']],
    '已知 entryId 缺失于 history 时必须按 entries 重建，绝不误匹配并删掉旧无 ID 的第 1 轮',
  );
  assert.equal(th3.entries[0].id, e1.id);

  // Sol #42-4: retryFailedMessage 末尾校验必须同时检查 thread.entries（即便 DOM 无后续气泡）
  let failFirst = true;
  const fx4 = await setup(async (channel, payload) => {
    if (channel === 'ai:chat' && failFirst) {
      failFirst = false;
      throw new Error('首轮失败');
    }
    return { requestId: payload.requestId };
  });
  const th4 = fx4.ai.createAiThread({ title: 'entries末尾校验' });
  fx4.ai.switchAiThread(th4.id);
  await fx4.ai.aiSend('失败问题');
  const failed4 = th4.containerEl.children.at(-1);
  // 模拟 entries 中已记录了更新的后续轮次（尚未在 DOM 渲染）
  fx4.ai.recordThreadEntry(th4, fx4.ai.messageEntryOf('后续已入库提问', { role: 'user' }));
  fx4.ai.recordThreadEntry(th4, fx4.ai.messageEntryOf('后续已入库回答', { role: 'assistant' }));
  failed4.listeners.get('click')({ target: failed4.querySelector('[data-ai-retry]'), stopPropagation() {} });
  fx4.state.aiReq.acc = '重发成功';
  fx4.ai.aiFinishHolder({ requestId: fx4.state.aiReq.id });
  await flush();
  assert.ok(th4.entries.some((e) => e.text === '后续已入库提问'), 'entries 存在更晚条目时不得按末尾截断抹掉它');

  // Sol #42-5: 文件 chip 防 basename 碰撞 & 防换主机残留 + 多词主机名 @Ops Server 保留
  const th5 = ai.createAiThread({ title: '新对话' });
  ai.switchAiThread(th5.id);
  const nginxChip = { kind: 'file', hostKey: 'h1', hostName: 'web-01', path: '/etc/nginx.conf', label: 'nginx.conf' };
  const p5 = ai.aiSend('@Ops Server 看 @web-01:/etc/nginx.conf', '', {
    chips: [nginxChip],
    mentions: [{ hostKey: 'h-ops', label: 'Ops Server' }, { hostKey: 'h1', label: 'web-01' }],
  });
  state.aiReq.acc = '好的';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p5;

  // Sol #42-6: 手动重命名为「新对话」后不得被首轮编辑覆盖
  await ai.renameAiThread(th5.id, '新对话');

  // 同 basename 不同路径 (@db-02:/var/lib/nginx.conf) -> 旧 /etc/nginx.conf 必须剔除；@Ops Server 必须保留
  const u5a = th5.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  ai.startEditUserBubble(u5a);
  u5a.querySelector('.ai-edit-input').value = '@Ops Server 看 @db-02:/var/lib/nginx.conf';
  u5a.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  await flush();
  await flush();
  state.aiReq.acc = 'ok';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(th5.entries[0].chips.length, 0, '仅 basename 相同但完整路径变化时必须剔除旧文件 chip');
  assert.deepEqual(
    JSON.parse(JSON.stringify(th5.entries[0].mentions.map((m) => m.hostKey))),
    ['h-ops', 'h2'],
    '多词主机名 @Ops Server 必须完整保留，并同步解析新输入的 @db-02',
  );
  assert.equal(th5.title, '新对话', '手动重命名为「新对话」的标题不得被自动覆盖');

  // 同路径但换主机 (@web-01:/etc/nginx.conf -> @db-02:/etc/nginx.conf) -> 旧 web-01 文件 chip 必须剔除
  const th5b = ai.createAiThread({ title: '同路径换主机' });
  ai.switchAiThread(th5b.id);
  const p5b = ai.aiSend('看 @web-01:/etc/nginx.conf', '', { chips: [nginxChip], mentions: [{ hostKey: 'h1', label: 'web-01' }] });
  state.aiReq.acc = 'ok';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p5b;
  const u5b = th5b.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  ai.startEditUserBubble(u5b);
  u5b.querySelector('.ai-edit-input').value = '看 @db-02:/etc/nginx.conf';
  u5b.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  await flush();
  await flush();
  state.aiReq.acc = 'ok2';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(th5b.entries[0].chips.length, 0, '同路径但绑定主机改为 @db-02 时必须剔除原 @web-01 文件 chip');

  // Sol #42-7: 重建 history 时保留旧版（缺 entry.mode）Explain 条目的包装 prompt
  const th7 = ai.createAiThread({ title: '旧Explain重建' });
  ai.switchAiThread(th7.id);
  const raw0 = 'panic: nil pointer dereference';
  const legacyE0 = ai.recordThreadEntry(th7, { kind: 'message', role: 'user', text: raw0, mentions: [], chips: [], at: Date.now() });
  ai.recordThreadEntry(th7, ai.messageEntryOf('空指针解释', { role: 'assistant' }));
  const legacyE1 = ai.recordThreadEntry(th7, ai.messageEntryOf('追问一', { role: 'user' }));
  ai.recordThreadEntry(th7, ai.messageEntryOf('追问答一', { role: 'assistant' }));
  th7.containerEl.innerHTML = '';
  delete th7.containerEl.__entriesRendered;
  // history 里保留旧版带 Explain 包装的第 0 轮，而第 1 轮已不在 history 中（触发从 entries.slice(0, entryIdx) 重建）
  th7.history = [
    { role: 'user', content: `请解释以下终端输出，指出关键信息、潜在问题与建议：\n\`\`\`\n${raw0}\n\`\`\`` },
    { role: 'assistant', content: '空指针解释' },
  ];
  ai.ensureThreadContainer(th7);
  const users7 = th7.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(users7[0].dataset.entryId, legacyE0.id);
  assert.equal(users7[1].dataset.entryId, legacyE1.id);
  ai.startEditUserBubble(users7[1]);
  users7[1].querySelector('.ai-edit-input').value = '追问一改写';
  users7[1].querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新追问答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.match(th7.history[0].content, /请解释以下终端输出[\s\S]*panic: nil pointer dereference/,
    '从 entries 重建 history 时必须保留旧版 Explain 条目的包装 prompt');
});

test('Issue #8 回归(Sol #47): 部分流式失败末尾重发不重复气泡、路径边界/主机最长匹配、移位历史 Explain 保留与 Agent 延迟提交自动压缩', async () => {
  const { ai, state } = await setup();
  state.hosts = [
    { id: 'h-ops', name: 'Ops', host: '10.2.0.1' },
    { id: 'h-ops-srv', name: 'Ops Server', host: '10.2.0.2' },
    { id: 'h-web', name: 'web-01', host: '10.2.0.3' },
  ];

  // 1) 部分流式失败（已写入一条 partial assistant entry）仍属于末尾失败回合：重发必须截断而不复制用户气泡
  const th1 = ai.createAiThread({ title: '部分流式失败' });
  ai.switchAiThread(th1.id);
  const p1 = ai.aiSend('查一下报错');
  const h1 = state.aiReq;
  h1.acc = '先查到一半…';
  h1.failed = '流中断';
  ai.aiFinishHolder({ requestId: h1.id });
  await p1;
  assert.equal(th1.entries.length, 2, '部分流式失败后 entries 含本轮 user + partial assistant');
  const failedTail = th1.containerEl.children.at(-1);
  assert.equal(failedTail.dataset.responseState, 'failed');

  failedTail.listeners.get('click')({ target: failedTail.querySelector('[data-ai-retry]'), stopPropagation() {} });
  state.aiReq.acc = '完整回答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  const usersAfterRetry = th1.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(usersAfterRetry.length, 1, '末尾部分流式失败重发不得产生重复用户气泡');
  assert.equal(th1.entries.filter((e) => e.role === 'user').length, 1);

  // 2) 路径右边界（/etc/nginx.conf 不可匹配 /etc/nginx.conf.bak）+ 主机最长匹配（@Ops -> @Ops Server 剔除旧 Ops chip）
  const th2 = ai.createAiThread({ title: '边界校验' });
  ai.switchAiThread(th2.id);
  const nginxChip = { kind: 'file', hostKey: 'h-web', hostName: 'web-01', path: '/etc/nginx.conf', label: 'nginx.conf' };
  const opsChip = { kind: 'host', hostKey: 'h-ops', hostName: 'Ops', label: 'Ops' };
  const p2 = ai.aiSend('@Ops 看 /etc/nginx.conf', '', {
    chips: [opsChip, nginxChip],
    mentions: [{ hostKey: 'h-ops', label: 'Ops' }],
  });
  state.aiReq.acc = '已查';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await p2;

  const u2 = th2.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
  ai.startEditUserBubble(u2);
  u2.querySelector('.ai-edit-input').value = '@Ops Server 看 /etc/nginx.conf.bak';
  u2.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '已查 bak';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(th2.entries[0].chips.length, 0, '/etc/nginx.conf.bak 与 @Ops Server 均须剔除旧 /etc/nginx.conf 和旧 Ops chip');
  assert.deepEqual(
    JSON.parse(JSON.stringify(th2.entries[0].mentions.map((m) => m.hostKey))),
    ['h-ops-srv'],
    '最长匹配解析出 Ops Server',
  );

  // 3) prevHistory 已移位（前序被裁掉一轮）时，旧版无 entry.mode 的 Explain 仍按内容匹配保留包装
  const th3 = ai.createAiThread({ title: '移位Explain' });
  ai.switchAiThread(th3.id);
  const rawExp = 'segfault at 0x0';
  ai.recordThreadEntry(th3, ai.messageEntryOf('最早一轮', { role: 'user' }));
  ai.recordThreadEntry(th3, ai.messageEntryOf('最早一答', { role: 'assistant' }));
  ai.recordThreadEntry(th3, { kind: 'message', role: 'user', text: rawExp, mentions: [], chips: [], at: Date.now() });
  ai.recordThreadEntry(th3, ai.messageEntryOf('解释段错误', { role: 'assistant' }));
  const e2 = ai.recordThreadEntry(th3, ai.messageEntryOf('第三轮', { role: 'user' }));
  ai.recordThreadEntry(th3, ai.messageEntryOf('第三答', { role: 'assistant' }));
  th3.containerEl.innerHTML = '';
  delete th3.containerEl.__entriesRendered;
  // history 已移位：只留第 1 轮（Explain 包装），第 0 轮与第 2 轮都不在 history 中
  th3.history = [
    { role: 'user', content: `请解释以下终端输出，指出关键信息、潜在问题与建议：\n\`\`\`\n${rawExp}\n\`\`\`` },
    { role: 'assistant', content: '解释段错误' },
  ];
  ai.ensureThreadContainer(th3);
  const users3 = th3.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(users3[2].dataset.entryId, e2.id);
  ai.startEditUserBubble(users3[2]);
  users3[2].querySelector('.ai-edit-input').value = '第三轮改写';
  users3[2].querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新三答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.match(th3.history[2].content, /请解释以下终端输出[\s\S]*segfault at 0x0/,
    '移位后的 prevHistory 仍能识别并保留旧版 Explain 包装');

  // 4) Agent 延迟提交（beforeCommit）仍会触发自动压缩 compactThread
  const { doc, $ } = createMockDocument({ trackWrites: false });
  const compactCalls = [];
  const stateA = {
    settings: {
      ai: {
        provider: 'custom',
        protocol: 'openai',
        baseUrl: 'https://saved.example/v1',
        model: 'small-ctx',
        models: [{ id: 'small-ctx', name: 'small-ctx', contextWindow: 600, maxOutput: 50 }],
        apiKeySet: true,
      },
    },
    aiSelected: [], aiModels: [], sessions: new Map(),
    hosts: [{ id: 'h-ok', name: 'ok-01', host: '10.0.0.8' }],
  };
  const ctxA = vm.createContext({
    console, crypto: webcrypto, performance, Date, document: doc,
    window: { innerWidth: 1024, innerHeight: 768 }, CSS: { escape: (x) => x },
    setTimeout, clearTimeout, cancelAnimationFrame: () => {},
  });
  let aiA = null;
  const coreA = new vm.SyntheticModule(['$', 'state', 'api', 'toast', 'openModal', 'closeModal', 'copyText', 'askConfirm', 'askPrompt', 'showCtxMenu'], function () {
    this.setExport('$', $); this.setExport('state', stateA);
    this.setExport('toast', () => {}); this.setExport('showCtxMenu', () => {});
    this.setExport('copyText', async () => true); this.setExport('askConfirm', async () => true);
    this.setExport('askPrompt', async () => ''); this.setExport('openModal', () => {});
    this.setExport('closeModal', () => {});
    this.setExport('api', async (ch, payload) => {
      if (ch === 'ai:chat') {
        compactCalls.push(payload);
        // 压缩摘要请求同步在微任务后返回摘要，让 compactThread 成功落定
        queueMicrotask(() => {
          const cur = stateA.aiReq;
          if (cur && cur.id === payload.requestId) {
            cur.acc = '压缩后的摘要';
            aiA.aiFinishHolder({ requestId: cur.id });
          }
        });
      }
      return { requestId: payload?.requestId };
    });
  }, { context: ctxA });
  const loadA = async (p) => new vm.SourceTextModule(await readFile(new URL(p, import.meta.url), 'utf8'), { context: ctxA });
  const tsMod = await loadA('../src/shared/ai-thread-state.js');
  await tsMod.link(() => {}); await tsMod.evaluate();
  tsMod.namespace.installAiThreadState(stateA);
  const hostsA = new vm.SyntheticModule(['escapeHtml'], function () { this.setExport('escapeHtml', (s) => String(s)); }, { context: ctxA });
  const iconsA = await loadA('../src/shared/icons.js');
  const menuSpecA = await loadA('../src/shared/menu-spec.js');
  const markdownA = await loadA('../src/shared/markdown.js');
  const classA = await loadA('../src/shared/ai-command-blocks.js');
  const presetsA = await loadA('../src/shared/ai-presets.js');
  const termTextA = await loadA('../src/shared/term-text.js');
  const scopeA = await loadA('../src/shared/ai-scope.js');
  await scopeA.link(() => {}); await scopeA.evaluate();
  const targetA = await loadA('../src/shared/ai-target-state.js');
  await targetA.link((s) => ({ './ai-scope.js': scopeA }[s])); await targetA.evaluate();
  const crA = await loadA('../src/shared/ai-context-reasoning.js');
  const compactA = await loadA('../src/shared/ai-compact.js');
  await compactA.link((s) => ({ './ai-context-reasoning.js': crA }[s])); await compactA.evaluate();
  const storeA = await loadA('../src/shared/ai-thread-store.js');
  await storeA.link(() => {}); await storeA.evaluate();
  const secretsA = await loadA('../src/shared/ai-secrets.js');
  await secretsA.link(() => {}); await secretsA.evaluate();
  const slashA = await loadA('../src/shared/ai-slash.js');
  await slashA.link(() => {}); await slashA.evaluate();
  const posA = await loadA('../src/shared/overlay-position.js');
  await posA.link(() => {}); await posA.evaluate();
  const mgrA = await loadA('../src/modules/overlay-manager.js');
  await mgrA.link(() => {}); await mgrA.evaluate();
  const popA = await loadA('../src/modules/popover.js');
  await popA.link((s) => ({ '../shared/overlay-position.js': posA, './overlay-manager.js': mgrA }[s])); await popA.evaluate();
  const termA = new vm.SyntheticModule(['getCommandBlockTarget', 'commandBlockTargetStatus', 'submitCommandBlock'], function () {
    this.setExport('getCommandBlockTarget', () => ({ ok: false }));
    this.setExport('commandBlockTargetStatus', () => ({ ok: false }));
    this.setExport('submitCommandBlock', async () => ({ ok: false }));
  }, { context: ctxA });
  const interA = new vm.SyntheticModule(['popupPosition'], function () {
    this.setExport('popupPosition', () => ({ left: 0, top: 0, placement: 'bottom' }));
  }, { context: ctxA });
  const monA = new vm.SyntheticModule(['addSnippetFromCmd', 'snippetNameFor', 'isSnippetCmd'], function () {
    this.setExport('addSnippetFromCmd', async () => true);
    this.setExport('snippetNameFor', (c) => String(c));
    this.setExport('isSnippetCmd', () => false);
  }, { context: ctxA });
  const linksA = new vm.SyntheticModule(['clearThreadLinks', 'connectedAiHostKeys', 'linksForThread'], function () {
    this.setExport('clearThreadLinks', () => 0);
    this.setExport('connectedAiHostKeys', () => ['h-ok']);
    this.setExport('linksForThread', () => [{ hostKey: 'h-ok', status: 'connected' }]);
  }, { context: ctxA });
  let committedInAgent = null;
  const agentRunA = new vm.SyntheticModule(['agentAvailable', 'agentBinding', 'refreshAgentHostBar', 'runAgentSend', 'syncComposerScopeCheck', 'setAgentRunBridge'], function () {
    this.setExport('agentAvailable', () => true);
    this.setExport('agentBinding', () => ({ session: { sessionId: 's1', host: { id: 'h-ok', name: 'ok-01' } } }));
    this.setExport('refreshAgentHostBar', () => {});
    this.setExport('runAgentSend', async (_th, _b, payload) => {
      committedInAgent = await payload.beforeCommit();
      return { status: 'done' };
    });
    this.setExport('syncComposerScopeCheck', () => 0);
    this.setExport('setAgentRunBridge', () => {});
  }, { context: ctxA });
  const { module: compModA } = await loadVmGraph('src/modules/ai-composer.js', {
    context: ctxA,
    stubs: { './core.js': coreA, './overlay-manager.js': mgrA, '../shared/ai-slash.js': slashA, '../shared/icons.js': iconsA },
  });
  ({ namespace: aiA } = await loadVmGraph('src/modules/ai.js', {
    context: ctxA,
    stubs: {
      './core.js': coreA, './overlay-manager.js': mgrA, './popover.js': popA, './hosts.js': hostsA,
      '../shared/host-util.js': hostsA, './snippets.js': monA, './terminal.js': termA, './interaction.js': interA,
      './ai-composer.js': compModA, './ai-agent-run.js': agentRunA, './ai-links.js': linksA, './monitor.js': monA,
      '../shared/icons.js': iconsA, '../shared/markdown.js': markdownA, '../shared/ai-command-blocks.js': classA,
      '../shared/ai-presets.js': presetsA, '../shared/term-text.js': termTextA, '../shared/ai-target-state.js': targetA,
      '../shared/ai-context-reasoning.js': crA, '../shared/ai-compact.js': compactA,
      '../shared/ai-thread-store.js': storeA, '../shared/ai-secrets.js': secretsA, '../shared/menu-spec.js': menuSpecA,
    },
  }));
  aiA.syncSelectedModelsFromSettings();
  const thA = aiA.createAiThread({ title: 'Agent压缩', scope: ['h-ok'] });
  aiA.switchAiThread(thA.id);
  const big = '日志行 '.repeat(120);
  for (let i = 0; i < 4; i += 1) {
    const e = aiA.recordThreadEntry(thA, aiA.messageEntryOf(`问${i} ${big}`, { role: 'user' }));
    aiA.recordThreadEntry(thA, aiA.messageEntryOf(`答${i} ${big}`, { role: 'assistant' }));
    thA.history.push({ role: 'user', content: `问${i} ${big}`, entryId: e.id }, { role: 'assistant', content: `答${i} ${big}` });
    const b = aiA.renderAiMessage('user', `问${i} ${big}`, { thread: thA });
    b.dataset.entryId = e.id;
    aiA.renderAiMessage('assistant', `答${i} ${big}`, { thread: thA });
  }
  const lastU = thA.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user').at(-1);
  aiA.startEditUserBubble(lastU);
  lastU.querySelector('.ai-edit-input').value = `改写最后一问 ${big}`;
  lastU.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  await flush();
  await flush();
  await flush();

  assert.ok(committedInAgent?.ok, 'Agent 延迟提交成功');
  assert.ok(compactCalls.length >= 1, 'Agent 延迟提交路径仍触发自动压缩请求');
  assert.ok(thA.compactedTurns > 0, '历史在延迟提交后完成自动压缩');
});

test('Issue #8 回归(Sol 终审): 延迟重发期间新轮次到达不误删、压缩期间清空会话中止发送、重复文案 Explain 精确配对、严格路径边界与多词主机路径守卫', async () => {
  // ---- 1) P2: 重复普通+Explain 文案配对（正序 / 逆序 / 裁剪移位） ----
  const { ai, $, state, calls, composer } = await setup((channel, payload) => {
    if (channel === 'ai:guard-path') {
      const policies = (payload.paths || []).map((p) => (/shadow|id_rsa|id_ed25519/.test(p) ? 'deny' : 'allow'));
      return { policies };
    }
    return { requestId: payload?.requestId };
  });
  state.hosts = [
    { id: 'h-ops-srv', name: 'Ops Server', host: '10.2.0.2' },
    { id: 'h-web', name: 'web-01', host: '10.2.0.3' },
  ];

  // Case A: 较早的普通消息 + 较新的 Explain 消息（完全同文），重建时前者保持普通、后者保持 Explain
  const dupText = 'panic: duplicate text';
  const thDup = ai.createAiThread({ title: '重复文案Explain' });
  ai.switchAiThread(thDup.id);
  ai.recordThreadEntry(thDup, { kind: 'message', role: 'user', text: dupText, mentions: [], chips: [], at: Date.now() });
  ai.recordThreadEntry(thDup, ai.messageEntryOf('普通答复', { role: 'assistant' }));
  ai.recordThreadEntry(thDup, { kind: 'message', role: 'user', text: dupText, mentions: [], chips: [], at: Date.now() });
  ai.recordThreadEntry(thDup, ai.messageEntryOf('解释答复', { role: 'assistant' }));
  const dupE2 = ai.recordThreadEntry(thDup, ai.messageEntryOf('第三轮', { role: 'user' }));
  ai.recordThreadEntry(thDup, ai.messageEntryOf('第三答', { role: 'assistant' }));
  thDup.containerEl.innerHTML = '';
  delete thDup.containerEl.__entriesRendered;
  thDup.history = [
    { role: 'user', content: dupText },
    { role: 'assistant', content: '普通答复' },
    { role: 'user', content: `请解释以下终端输出，指出关键信息、潜在问题与建议：\n\`\`\`\n${dupText}\n\`\`\`` },
    { role: 'assistant', content: '解释答复' },
  ];
  ai.ensureThreadContainer(thDup);
  const dupUsers = thDup.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(dupUsers[2].dataset.entryId, dupE2.id);
  ai.startEditUserBubble(dupUsers[2]);
  dupUsers[2].querySelector('.ai-edit-input').value = '第三轮改写';
  dupUsers[2].querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新三答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(thDup.history[0].content, dupText, '较早的普通消息不得因后面同文 Explain 而被误包');
  assert.match(thDup.history[2].content, /请解释以下终端输出[\s\S]*panic: duplicate text/, '较新的 Explain 消息保留包装');

  // Case B: 前端被裁掉（只剩较新的 Explain），重建时仅较新的那条被识别为 Explain
  const thTrimDup = ai.createAiThread({ title: '裁剪后重复文案Explain' });
  ai.switchAiThread(thTrimDup.id);
  ai.recordThreadEntry(thTrimDup, { kind: 'message', role: 'user', text: dupText, mentions: [], chips: [], at: Date.now() });
  ai.recordThreadEntry(thTrimDup, ai.messageEntryOf('普通答复', { role: 'assistant' }));
  ai.recordThreadEntry(thTrimDup, { kind: 'message', role: 'user', text: dupText, mentions: [], chips: [], at: Date.now() });
  ai.recordThreadEntry(thTrimDup, ai.messageEntryOf('解释答复', { role: 'assistant' }));
  const trimE2 = ai.recordThreadEntry(thTrimDup, ai.messageEntryOf('后续追问', { role: 'user' }));
  ai.recordThreadEntry(thTrimDup, ai.messageEntryOf('后续答复', { role: 'assistant' }));
  thTrimDup.containerEl.innerHTML = '';
  delete thTrimDup.containerEl.__entriesRendered;
  thTrimDup.history = [
    { role: 'user', content: `请解释以下终端输出，指出关键信息、潜在问题与建议：\n\`\`\`\n${dupText}\n\`\`\`` },
    { role: 'assistant', content: '解释答复' },
  ];
  ai.ensureThreadContainer(thTrimDup);
  const trimUsers = thTrimDup.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(trimUsers[2].dataset.entryId, trimE2.id);
  ai.startEditUserBubble(trimUsers[2]);
  trimUsers[2].querySelector('.ai-edit-input').value = '后续追问改写';
  trimUsers[2].querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新后续答复';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(thTrimDup.history[0].content, dupText, '裁剪后较早的普通同文消息仍保持普通');
  assert.match(thTrimDup.history[2].content, /请解释以下终端输出[\s\S]*panic: duplicate text/, '裁剪后较新的 Explain 消息保留包装');

  // Case C (Sol #55-2): 同文普通 + Explain 后面紧跟一条未入 prevHistory 的 replay-only 条目，
  // 仍须按有序子序列对齐，保留中间 Explain 的包装而不被末尾 replay-only 抢位
  const thReplayTail = ai.createAiThread({ title: '末尾ReplayOnlyExplain' });
  ai.switchAiThread(thReplayTail.id);
  ai.recordThreadEntry(thReplayTail, { kind: 'message', role: 'user', text: dupText, mentions: [], chips: [], at: Date.now() });
  ai.recordThreadEntry(thReplayTail, ai.messageEntryOf('普通答复', { role: 'assistant' }));
  ai.recordThreadEntry(thReplayTail, { kind: 'message', role: 'user', text: dupText, mentions: [], chips: [], at: Date.now() });
  ai.recordThreadEntry(thReplayTail, ai.messageEntryOf('解释答复', { role: 'assistant' }));
  // 末尾 replay-only（未进入 prevHistory，即便同文也绝不能把上一条 Explain 抢走）
  ai.recordThreadEntry(thReplayTail, { kind: 'message', role: 'user', text: dupText, mentions: [], chips: [], at: Date.now() });
  const replayE3 = ai.recordThreadEntry(thReplayTail, ai.messageEntryOf('第四轮', { role: 'user' }));
  ai.recordThreadEntry(thReplayTail, ai.messageEntryOf('第四答', { role: 'assistant' }));
  thReplayTail.containerEl.innerHTML = '';
  delete thReplayTail.containerEl.__entriesRendered;
  thReplayTail.history = [
    { role: 'user', content: dupText },
    { role: 'assistant', content: '普通答复' },
    { role: 'user', content: `请解释以下终端输出，指出关键信息、潜在问题与建议：\n\`\`\`\n${dupText}\n\`\`\`` },
    { role: 'assistant', content: '解释答复' },
  ];
  ai.ensureThreadContainer(thReplayTail);
  const replayUsers = thReplayTail.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user');
  assert.equal(replayUsers[3].dataset.entryId, replayE3.id);
  ai.startEditUserBubble(replayUsers[3]);
  replayUsers[3].querySelector('.ai-edit-input').value = '第四轮改写';
  replayUsers[3].querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  state.aiReq.acc = '新四答';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await flush();
  assert.equal(thReplayTail.history[0].content, dupText, '首条普通同文消息保持普通');
  assert.match(thReplayTail.history[2].content, /请解释以下终端输出[\s\S]*panic: duplicate text/, '次条 Explain 保留包装不被末尾 replay-only 错位');
  assert.equal(thReplayTail.history[4].content, dupText, '末尾 replay-only 保持普通');

  // ---- 2) P2: 严格路径右边界（拒绝 +old / 备份，接受中文逗号、冒号行号与反引号） ----
  const nginxChip = { kind: 'file', hostKey: 'h-web', hostName: 'web-01', path: '/etc/nginx.conf', label: 'nginx.conf' };
  for (const [editedText, expectKept, msg] of [
    ['看 /etc/nginx.conf+old', false, '/etc/nginx.conf+old 必须剔除旧 chip'],
    ['看 /etc/nginx.conf备份', false, '/etc/nginx.conf备份 必须剔除旧 chip'],
    ['看 /etc/nginx.conf，还有日志', true, '中文逗号定界应保留 /etc/nginx.conf chip'],
    ['看 /etc/nginx.conf:42', true, '冒号行号定界应保留 /etc/nginx.conf chip'],
    ['请检查 `/etc/nginx.conf` 配置', true, 'Markdown 反引号定界应保留 /etc/nginx.conf chip'],
  ]) {
    const thP = ai.createAiThread({ title: '路径边界' });
    ai.switchAiThread(thP.id);
    const p = ai.aiSend('看 /etc/nginx.conf', '', { chips: [nginxChip] });
    state.aiReq.acc = 'ok';
    ai.aiFinishHolder({ requestId: state.aiReq.id });
    await p;
    const u = thP.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user')[0];
    ai.startEditUserBubble(u);
    u.querySelector('.ai-edit-input').value = editedText;
    u.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
    state.aiReq.acc = 'ok2';
    ai.aiFinishHolder({ requestId: state.aiReq.id });
    await flush();
    assert.equal(thP.entries[0].chips.length, expectKept ? 1 : 0, msg);
  }

  // ---- 3) P2: draftPathRefs 检测多词主机名 `@Ops Server:/etc/shadow` & 不误伤 URL ----
  const thGuard = ai.createAiThread({ title: '多词主机路径守卫' });
  ai.switchAiThread(thGuard.id);
  const beforeChat = calls.filter((c) => c.channel === 'ai:chat').length;
  composer.setComposerText('帮我读 (@Ops Server:/etc/shadow)', $('#ai-input'));
  await ai.aiSend();
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, beforeChat, '多词主机名 @Ops Server:/etc/shadow 必须被 Deny 守卫硬拦');

  composer.setComposerText('看 @Ops Server:~/.ssh/id_rsa', $('#ai-input'));
  await ai.aiSend();
  assert.equal(calls.filter((c) => c.channel === 'ai:chat').length, beforeChat, '多词主机名 @Ops Server:~/.ssh/id_rsa 必须被 Deny 守卫硬拦');

  const beforeGuardCalls = calls.filter((c) => c.channel === 'ai:guard-path').length;
  composer.setComposerText('请检查 @web-01 的 https://example.com/api', $('#ai-input'));
  const pUrl = ai.aiSend();
  assert.equal(calls.filter((c) => c.channel === 'ai:guard-path').length, beforeGuardCalls, 'URL https:// 不得误触发 draftPathRefs');
  state.aiReq.acc = 'ok';
  ai.aiFinishHolder({ requestId: state.aiReq.id });
  await pUrl;

  // ---- 4) P1: Agent 延迟提交的 2 条并发边界（重发预检期间新轮次到达 + 压缩期间清空会话） ----
  const { doc: docB, $: $B } = createMockDocument({ trackWrites: false });
  let pendingCompactReqId = null;
  let holdPreflightResolve = null;
  let holdDeleteIpcResolve = null;
  const stateB = {
    settings: {
      ai: {
        provider: 'custom',
        protocol: 'openai',
        baseUrl: 'https://saved.example/v1',
        model: 'small-ctx',
        models: [{ id: 'small-ctx', name: 'small-ctx', contextWindow: 600, maxOutput: 50 }],
        apiKeySet: true,
      },
    },
    aiSelected: [], aiModels: [], sessions: new Map(),
    hosts: [{ id: 'h-ok', name: 'ok-01', host: '10.0.0.8' }],
  };
  const ctxB = vm.createContext({
    console, crypto: webcrypto, performance, Date, document: docB,
    window: { innerWidth: 1024, innerHeight: 768 }, CSS: { escape: (x) => x },
    setTimeout, clearTimeout, cancelAnimationFrame: () => {},
  });
  let aiB = null;
  const coreB = new vm.SyntheticModule(['$', 'state', 'api', 'toast', 'openModal', 'closeModal', 'copyText', 'askConfirm', 'askPrompt', 'showCtxMenu'], function () {
    this.setExport('$', $B); this.setExport('state', stateB);
    this.setExport('toast', () => {}); this.setExport('showCtxMenu', () => {});
    this.setExport('copyText', async () => true); this.setExport('askConfirm', async () => true);
    this.setExport('askPrompt', async () => ''); this.setExport('openModal', () => {});
    this.setExport('closeModal', () => {});
    this.setExport('api', async (ch, payload) => {
      if (ch === 'ai:chat') pendingCompactReqId = payload.requestId;
      if (ch === 'ai:threadsDelete' && holdDeleteIpcResolve) {
        const hook = holdDeleteIpcResolve;
        await new Promise((resolve) => { hook(resolve); });
      }
      return { requestId: payload?.requestId };
    });
  }, { context: ctxB });
  const loadB = async (p) => new vm.SourceTextModule(await readFile(new URL(p, import.meta.url), 'utf8'), { context: ctxB });
  const tsB = await loadB('../src/shared/ai-thread-state.js');
  await tsB.link(() => {}); await tsB.evaluate();
  tsB.namespace.installAiThreadState(stateB);
  const hostsB = new vm.SyntheticModule(['escapeHtml'], function () { this.setExport('escapeHtml', (s) => String(s)); }, { context: ctxB });
  const iconsB = await loadB('../src/shared/icons.js');
  const menuSpecB = await loadB('../src/shared/menu-spec.js');
  const markdownB = await loadB('../src/shared/markdown.js');
  const classB = await loadB('../src/shared/ai-command-blocks.js');
  const presetsB = await loadB('../src/shared/ai-presets.js');
  const termTextB = await loadB('../src/shared/term-text.js');
  const scopeB = await loadB('../src/shared/ai-scope.js');
  await scopeB.link(() => {}); await scopeB.evaluate();
  const targetB = await loadB('../src/shared/ai-target-state.js');
  await targetB.link((s) => ({ './ai-scope.js': scopeB }[s])); await targetB.evaluate();
  const crB = await loadB('../src/shared/ai-context-reasoning.js');
  const compactB = await loadB('../src/shared/ai-compact.js');
  await compactB.link((s) => ({ './ai-context-reasoning.js': crB }[s])); await compactB.evaluate();
  const storeB = await loadB('../src/shared/ai-thread-store.js');
  await storeB.link(() => {}); await storeB.evaluate();
  const secretsB = await loadB('../src/shared/ai-secrets.js');
  await secretsB.link(() => {}); await secretsB.evaluate();
  const slashB = await loadB('../src/shared/ai-slash.js');
  await slashB.link(() => {}); await slashB.evaluate();
  const posB = await loadB('../src/shared/overlay-position.js');
  await posB.link(() => {}); await posB.evaluate();
  const mgrB = await loadB('../src/modules/overlay-manager.js');
  await mgrB.link(() => {}); await mgrB.evaluate();
  const popB = await loadB('../src/modules/popover.js');
  await popB.link((s) => ({ '../shared/overlay-position.js': posB, './overlay-manager.js': mgrB }[s])); await popB.evaluate();
  const termB = new vm.SyntheticModule(['getCommandBlockTarget', 'commandBlockTargetStatus', 'submitCommandBlock'], function () {
    this.setExport('getCommandBlockTarget', () => ({ ok: false }));
    this.setExport('commandBlockTargetStatus', () => ({ ok: false }));
    this.setExport('submitCommandBlock', async () => ({ ok: false }));
  }, { context: ctxB });
  const interB = new vm.SyntheticModule(['popupPosition'], function () {
    this.setExport('popupPosition', () => ({ left: 0, top: 0, placement: 'bottom' }));
  }, { context: ctxB });
  const monB = new vm.SyntheticModule(['addSnippetFromCmd', 'snippetNameFor', 'isSnippetCmd'], function () {
    this.setExport('addSnippetFromCmd', async () => true);
    this.setExport('snippetNameFor', (c) => String(c));
    this.setExport('isSnippetCmd', () => false);
  }, { context: ctxB });
  const linksB = new vm.SyntheticModule(['clearThreadLinks', 'connectedAiHostKeys', 'linksForThread'], function () {
    this.setExport('clearThreadLinks', () => 0);
    this.setExport('connectedAiHostKeys', () => ['h-ok']);
    this.setExport('linksForThread', () => [{ hostKey: 'h-ok', status: 'connected' }]);
  }, { context: ctxB });
  let lastAgentResult = null;
  let lastCommitted = null;
  let renderedAfterCommit = 0;
  const agentRunB = new vm.SyntheticModule(['agentAvailable', 'agentBinding', 'refreshAgentHostBar', 'runAgentSend', 'syncComposerScopeCheck', 'setAgentRunBridge'], function () {
    this.setExport('agentAvailable', () => true);
    this.setExport('agentBinding', () => ({ session: { sessionId: 's1', host: { id: 'h-ok', name: 'ok-01' } } }));
    this.setExport('refreshAgentHostBar', () => {});
    this.setExport('runAgentSend', async (_th, _b, payload) => {
      if (holdPreflightResolve) {
        await new Promise((resolve) => { holdPreflightResolve = resolve; });
      }
      lastCommitted = await payload.beforeCommit();
      if (!lastCommitted || !lastCommitted.ok) {
        lastAgentResult = { status: 'aborted' };
        return lastAgentResult;
      }
      renderedAfterCommit += 1;
      lastAgentResult = { status: 'done' };
      return lastAgentResult;
    });
    this.setExport('syncComposerScopeCheck', () => 0);
    this.setExport('setAgentRunBridge', () => {});
  }, { context: ctxB });
  const { module: compModB } = await loadVmGraph('src/modules/ai-composer.js', {
    context: ctxB,
    stubs: { './core.js': coreB, './overlay-manager.js': mgrB, '../shared/ai-slash.js': slashB, '../shared/icons.js': iconsB },
  });
  ({ namespace: aiB } = await loadVmGraph('src/modules/ai.js', {
    context: ctxB,
    stubs: {
      './core.js': coreB, './overlay-manager.js': mgrB, './popover.js': popB, './hosts.js': hostsB,
      '../shared/host-util.js': hostsB, './snippets.js': monB, './terminal.js': termB, './interaction.js': interB,
      './ai-composer.js': compModB, './ai-agent-run.js': agentRunB, './ai-links.js': linksB, './monitor.js': monB,
      '../shared/icons.js': iconsB, '../shared/markdown.js': markdownB, '../shared/ai-command-blocks.js': classB,
      '../shared/ai-presets.js': presetsB, '../shared/term-text.js': termTextB, '../shared/ai-target-state.js': targetB,
      '../shared/ai-context-reasoning.js': crB, '../shared/ai-compact.js': compactB,
      '../shared/ai-thread-store.js': storeB, '../shared/ai-secrets.js': secretsB, '../shared/menu-spec.js': menuSpecB,
    },
  }));
  aiB.syncSelectedModelsFromSettings();

  // 4a) P1: retryFailedMessage 期间（Agent 预检挂起），有新轮次插入 -> beforeCommit 复核 isRetryTailTurn，绝不截断新轮次
  const thRace = aiB.createAiThread({ title: '重发竞态', scope: ['h-ok'] });
  aiB.switchAiThread(thRace.id);
  const eFail = aiB.recordThreadEntry(thRace, aiB.messageEntryOf('失败原问', { role: 'user' }));
  thRace.history.push({ role: 'user', content: '失败原问', entryId: eFail.id });
  const uFail = aiB.renderAiMessage('user', '失败原问', { thread: thRace });
  uFail.dataset.entryId = eFail.id;
  const aFail = aiB.renderAiMessage('assistant', '⚠️ 网络超时', { thread: thRace });
  aFail.dataset.responseState = 'failed';

  holdPreflightResolve = () => {};
  aFail.listeners.get('click')({ target: aFail.querySelector('[data-ai-retry]'), stopPropagation() {} });
  await flush();
  // 模拟预检期间到达一条更新的用户+助手轮次
  const eNewer = aiB.recordThreadEntry(thRace, aiB.messageEntryOf('更新的一问', { role: 'user' }));
  aiB.recordThreadEntry(thRace, aiB.messageEntryOf('更新的一答', { role: 'assistant' }));
  thRace.history.push(
    { role: 'user', content: '更新的一问', entryId: eNewer.id },
    { role: 'assistant', content: '更新的一答' },
  );
  const uNewer = aiB.renderAiMessage('user', '更新的一问', { thread: thRace });
  uNewer.dataset.entryId = eNewer.id;
  aiB.renderAiMessage('assistant', '更新的一答', { thread: thRace });

  const releasePreflight = holdPreflightResolve;
  holdPreflightResolve = null;
  releasePreflight();
  await flush();
  await flush();
  assert.ok(lastCommitted?.ok, '降级为末尾新发一轮后正常提交');
  assert.ok(thRace.entries.some((e) => e.id === eNewer.id), '预检期间到达的新条目绝不得被截断删除');
  assert.ok(thRace.history.some((m) => m.entryId === eNewer.id), '预检期间到达的新 history 绝不得被截断删除');
  assert.ok(thRace.containerEl.children.includes(uNewer), '预检期间到达的新 DOM 气泡绝不得被移除');
  assert.equal(thRace.entries.filter((e) => e.role === 'user' && e.text === '失败原问').length, 2, '以非末尾新轮次追加重发');

  // 4b) P1: Agent beforeCommit 自动压缩期间用户点击「清空对话」-> beforeCommit 返回 false，回合干净中止且不回填历史
  const thClear = aiB.createAiThread({ title: '压缩中清空', scope: ['h-ok'] });
  aiB.switchAiThread(thClear.id);
  const big = '日志行 '.repeat(120);
  for (let i = 0; i < 4; i += 1) {
    const e = aiB.recordThreadEntry(thClear, aiB.messageEntryOf(`问${i} ${big}`, { role: 'user' }));
    aiB.recordThreadEntry(thClear, aiB.messageEntryOf(`答${i} ${big}`, { role: 'assistant' }));
    thClear.history.push({ role: 'user', content: `问${i} ${big}`, entryId: e.id }, { role: 'assistant', content: `答${i} ${big}` });
    const b = aiB.renderAiMessage('user', `问${i} ${big}`, { thread: thClear });
    b.dataset.entryId = e.id;
    aiB.renderAiMessage('assistant', `答${i} ${big}`, { thread: thClear });
  }
  renderedAfterCommit = 0;
  pendingCompactReqId = null;
  const lastU = thClear.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user').at(-1);
  aiB.startEditUserBubble(lastU);
  lastU.querySelector('.ai-edit-input').value = `改写最后一问 ${big}`;
  lastU.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  await flush();
  await flush();
  assert.ok(pendingCompactReqId, '进入 beforeCommit 自动压缩请求');
  // 压缩请求尚未返回时清空会话
  aiB.clearCurrentAiThread();
  await flush();
  await flush();
  assert.equal(lastCommitted, false, '清空会话中止压缩后 beforeCommit 必须返回 false');
  assert.equal(lastAgentResult?.status, 'aborted', 'Agent 回合必须干净中止');
  assert.equal(renderedAfterCommit, 0, '中止后不得渲染新用户气泡或启动新回合');
  assert.equal(thClear.history.length, 0, '清空后的 history 不得被旧压缩/重发回填');
  assert.equal(thClear.entries.length, 0, '清空后的 entries 不得被旧重发回填');

  // 4c) P1 (Sol #55-1): 确认删除对话、后端 delete IPC 尚未返回期间自动压缩完成 ->
  // __deleting + __clearEpoch 立即拦住 compactThread 与 beforeCommit，绝不启动 Agent 回合
  const thKeep = aiB.createAiThread({ title: '保留对话', scope: ['h-ok'] });
  const thDel = aiB.createAiThread({ title: '删除中压缩', scope: ['h-ok'] });
  aiB.switchAiThread(thDel.id);
  for (let i = 0; i < 4; i += 1) {
    const e = aiB.recordThreadEntry(thDel, aiB.messageEntryOf(`删问${i} ${big}`, { role: 'user' }));
    aiB.recordThreadEntry(thDel, aiB.messageEntryOf(`删答${i} ${big}`, { role: 'assistant' }));
    thDel.history.push({ role: 'user', content: `删问${i} ${big}`, entryId: e.id }, { role: 'assistant', content: `删答${i} ${big}` });
    const b = aiB.renderAiMessage('user', `删问${i} ${big}`, { thread: thDel });
    b.dataset.entryId = e.id;
    aiB.renderAiMessage('assistant', `删答${i} ${big}`, { thread: thDel });
  }
  renderedAfterCommit = 0;
  pendingCompactReqId = null;
  lastCommitted = null;
  lastAgentResult = null;
  const lastDelU = thDel.containerEl.querySelectorAll('.ai-msg').filter((n) => n.dataset.role === 'user').at(-1);
  aiB.startEditUserBubble(lastDelU);
  lastDelU.querySelector('.ai-edit-input').value = `删前改写 ${big}`;
  lastDelU.querySelector('.ai-edit-acts').children.find((b) => b.textContent === '保存并重发').listeners.get('click')();
  await flush();
  await flush();
  assert.ok(pendingCompactReqId, '进入自动压缩请求');

  // 触发删除确认并挂起后端 ai:threadsDelete IPC
  let deleteIpcEntered = false;
  let releaseDel = null;
  holdDeleteIpcResolve = (resolve) => {
    deleteIpcEntered = true;
    releaseDel = resolve;
  };
  const delPromise = aiB.requestDeleteAiThread(thDel.id);
  try {
    for (let t = 0; t < 10 && !deleteIpcEntered; t += 1) await new Promise((r) => setTimeout(r, 0));
    assert.equal(thDel.__deleting, true, '确认删除后、后端 IPC 返回前必须立标 __deleting');
    assert.equal(deleteIpcEntered, true, '后端 ai:threadsDelete IPC 处于挂起态');

    // 压缩请求在 delete IPC 挂起期间返回摘要 -> 必须被 __deleting 拦截，绝不启动 Agent 回合
    const compactReq = stateB.aiReq;
    if (compactReq && compactReq.id === pendingCompactReqId) {
      compactReq.acc = '晚到的压缩摘要';
      aiB.aiFinishHolder({ requestId: compactReq.id });
    }
    await flush();
    await flush();
    assert.equal(lastCommitted, false, '待删对话的压缩完成时 beforeCommit 必须返回 false');
    assert.equal(lastAgentResult?.status, 'aborted', '待删对话绝不得启动 Agent 回合');
    assert.equal(renderedAfterCommit, 0, '待删对话不得渲染新用户气泡');
  } finally {
    if (stateB.aiReq) aiB.aiFinishHolder({ requestId: stateB.aiReq.id });
    holdDeleteIpcResolve = null;
    if (releaseDel) releaseDel();
  }
  await delPromise;
  assert.equal(stateB.aiThreads.has(thDel.id), false, '删除最终落定');
  assert.equal(stateB.aiThreads.has(thKeep.id), true, '其余对话不受影响');
});
