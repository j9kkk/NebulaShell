// ai-perf 真实模块运行时 harness(从 tests/ai-perf.test.mjs 抽出,保持测试文件单一职责<600行)。
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadVmGraph } from './vm-graph.mjs';
import { createMockDocument } from './ai-mock-dom.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export async function setupAiRuntime() {
  const { doc, $ } = createMockDocument({ trackWrites: true, includeDocListener: true });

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
