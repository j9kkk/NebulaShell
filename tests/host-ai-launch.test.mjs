import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDom, loadModule } from './helpers/vm-module-loader.mjs';
import * as icons from '../src/shared/icons.js';
import * as hostUtil from '../src/shared/host-util.js';
import * as targetState from '../src/shared/ai-target-state.js';

test('hosts/sidebar 菜单：包含「开启 AI 新会话」，正确禁用 RDP/VNC/deny 主机并触发单向回调', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const hostList = document.createElement('nav');
  hostList.id = 'host-list';
  document.body.appendChild(hostList);

  const hosts = [
    { id: 'h-ssh', name: 'prod-api', host: '10.0.0.10', port: 22, username: 'root', protocol: 'ssh', hasKey: true },
    { id: 'h-rdp', name: 'win-jump', host: '10.0.0.20', port: 3389, username: 'admin', protocol: 'rdp', hasPassword: true },
    { id: 'h-vnc', name: 'mac-build', host: '10.0.0.30', port: 5900, username: 'ci', protocol: 'vnc', hasPassword: true },
    { id: 'h-deny', name: 'db-core', host: '10.0.0.40', port: 22, username: 'root', protocol: 'ssh', aiAccess: 'deny', hasKey: true },
  ];
  const menus = [];
  const state = { hosts, sessions: new Map(), settings: { ui: {} } };

  const sidebarMod = await loadModule('src/modules/hosts/sidebar.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({}),
        askConfirm: async () => true,
        bindMenuButton() {},
        closeModal() {},
        copyText: async () => true,
        hasOpenModal: () => false,
        openModal() {},
        showCtxMenu(_x, _y, items) { menus.push(items); },
        state,
        toast() {},
      },
      'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
      'src/modules/terminal.js': { connectHost() {}, refreshPickers() {}, rankPickerHosts: (_q, list) => ({ hosts: list || [], filtered: false }) },
      'src/shared/icons.js': icons,
      'src/shared/host-util.js': hostUtil,
    },
    globals,
  });

  const launched = [];
  sidebarMod.bindHostAiAction((hostId, opts) => launched.push({ hostId, opts }));
  sidebarMod.renderHosts();

  const openMenuFor = (id) => {
    const row = hostList.querySelector(`.host-item[data-id="${id}"]`);
    assert.ok(row, `row ${id} should render`);
    const ev = {
      target: row,
      clientX: 10,
      clientY: 20,
      preventDefault() {},
      stopPropagation() {},
    };
    hostList.dispatchEvent({ type: 'contextmenu', ...ev });
    return menus[menus.length - 1];
  };

  // 1) SSH 主机：可用、无省略号、sparkles 图标、点击回调注入函数
  const sshItems = openMenuFor('h-ssh');
  const sshAi = sshItems.find((it) => it && it.label === '开启 AI 新会话');
  assert.ok(sshAi, 'SSH 主机右键菜单应包含「开启 AI 新会话」');
  assert.equal(sshAi.icon, 'sparkles');
  assert.equal(sshAi.disabled, false);
  assert.equal(sshAi.label.includes('…') || sshAi.label.includes('...'), false);
  sshAi.run();
  assert.equal(launched.length, 1);
  assert.equal(launched[0].hostId, 'h-ssh');

  // 2) RDP / VNC 主机：禁用并给出远程桌面原因
  const rdpAi = openMenuFor('h-rdp').find((it) => it && it.label === '开启 AI 新会话');
  assert.equal(rdpAi.disabled, true);
  assert.match(rdpAi.reason, /远程桌面/);

  const vncAi = openMenuFor('h-vnc').find((it) => it && it.label === '开启 AI 新会话');
  assert.equal(vncAi.disabled, true);
  assert.match(vncAi.reason, /远程桌面/);

  // 3) aiAccess === 'deny'：禁用并给出禁止原因
  const denyAi = openMenuFor('h-deny').find((it) => it && it.label === '开启 AI 新会话');
  assert.equal(denyAi.disabled, true);
  assert.match(denyAi.reason, /禁止 AI 访问/);
});

async function setupLauncher({
  hosts,
  initialThread,
  drawerOpen = false,
  composerText = '',
  composerChips = [],
  linkStatus = 'idle',
  reviveImpl = null,
  linkImpl = null,
} = {}) {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const input = document.createElement('div');
  input.id = 'ai-input';
  document.body.appendChild(input);

  const calls = [];
  const toasts = [];
  let active = initialThread;
  let drawer = drawerOpen;
  let seq = 1;
  let tokenCounter = 0;
  const latestTokenByThread = new Map();

  const state = {
    hosts: hosts || [],
    settings: { ai: { defaultExecMode: 'auto' } },
    aiThreads: new Map(initialThread ? [[initialThread.id, initialThread]] : []),
  };

  const launcher = await loadModule('src/modules/entry/host-ai-launcher.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        state,
        toast(msg, level) { toasts.push({ msg, level }); },
      },
      'src/shared/ai-target-state.js': targetState,
      'src/modules/ai.js': {
        activeAiThread: () => active,
        isAiDrawerOpen: () => drawer,
        closeAiDrawer: () => { drawer = false; calls.push('closeAiDrawer'); },
        ensureDefaultAiThread: () => { calls.push('ensureDefaultAiThread'); },
        createAiThread: ({ scope, hostId, hostName, title }) => {
          const th = {
            id: `th-new-${seq++}`,
            title,
            autoTitle: true,
            scope: [...(scope || [])],
            hostId,
            hostName,
            history: [],
            entries: [],
            draft: '',
          };
          state.aiThreads.set(th.id, th);
          active = th;
          calls.push(`createAiThread:${th.id}:${hostId}`);
          return th;
        },
        focusAiInput: (triggerEl) => { calls.push(['focusAiInput', triggerEl]); },
        refreshThreadUi: () => { calls.push(`refreshThreadUi:${active?.id}:${(active?.scope || []).join(',')}`); },
        scheduleThreadPersist: (th) => { calls.push(`persist:${th.id}`); },
        threadBusy: (th) => !!th?.busy,
      },
      'src/modules/ai-composer.js': {
        getComposerText: () => composerText,
        getComposerChips: () => composerChips,
      },
      'src/modules/ai-agent-run.js': {
        resetScopeGuards: (th) => { calls.push(`resetScopeGuards:${th.id}`); },
      },
      'src/modules/ai-agent-ui.js': {
        closeTargetMenu: () => { calls.push('closeTargetMenu'); },
      },
      'src/modules/ai-links.js': {
        beginThreadScopeChange: (th) => {
          const tok = ++tokenCounter;
          latestTokenByThread.set(th.id, tok);
          return tok;
        },
        isThreadScopeTokenCurrent: (th, tok) => latestTokenByThread.get(th.id) === tok,
        threadAlive: (th) => state.aiThreads.has(th.id),
        getLinkState: () => ({ status: linkStatus }),
        linkHost: async (th, key) => {
          calls.push(`linkHost:${th.id}:${key}`);
          return linkImpl ? linkImpl(th, key) : { ok: true, reused: true };
        },
        reviveLink: async (th, key, opts) => {
          calls.push(`reviveLink:${th.id}:${key}:${opts?.force}`);
          return reviveImpl ? reviveImpl(th, key, opts) : { ok: true };
        },
      },
      'src/modules/right-panel.js': {
        setRightPanel: (open, tab) => { calls.push(`setRightPanel:${open}:${tab}`); },
      },
    },
    globals,
  });

  return {
    launcher,
    calls,
    toasts,
    state,
    getActive: () => active,
    invalidateToken: (th) => latestTokenByThread.set(th.id, ++tokenCounter),
  };
}

test('startAiThreadForHost：拦截 RDP/VNC/deny/缺失主机，不污染当前会话', async () => {
  const hosts = [
    { id: 'h-rdp', name: 'win', host: '10.0.0.2', protocol: 'rdp' },
    { id: 'h-deny', name: 'sec', host: '10.0.0.3', protocol: 'ssh', aiAccess: 'deny' },
  ];
  const init = { id: 'th-0', scope: [], history: [], entries: [], draft: '' };
  const env = await setupLauncher({ hosts, initialThread: init });

  assert.equal(await env.launcher.startAiThreadForHost('missing'), null);
  assert.equal(await env.launcher.startAiThreadForHost('h-rdp'), null);
  assert.equal(await env.launcher.startAiThreadForHost('h-deny'), null);
  assert.equal(env.toasts.length, 3);
  assert.deepEqual(env.calls, []);
  assert.deepEqual(init.scope, []);
});

test('startAiThreadForHost：复用冷启动空白纯对话，自动收起抽屉、0ms 聚焦并异步建链', async () => {
  const hosts = [{ id: 'h-a', name: 'web-01', host: '10.0.0.11', protocol: 'ssh' }];
  const init = { id: 'th-cold', scope: [], history: [], entries: [], draft: '' };
  const fakeTrigger = { tagName: 'BUTTON' };
  let releaseConnect;
  const connectGate = new Promise((r) => { releaseConnect = r; });

  const env = await setupLauncher({
    hosts,
    initialThread: init,
    drawerOpen: true,
    reviveImpl: async () => {
      await connectGate;
      return { ok: true };
    },
  });

  const pending = env.launcher.startAiThreadForHost('h-a', { triggerEl: fakeTrigger });
  // 握手完成前，同步段已收起历史抽屉、切到 AI 页签、就地升级 scope、刷新并聚焦输入框
  assert.ok(env.calls.includes('closeAiDrawer'));
  assert.ok(env.calls.includes('closeTargetMenu'));
  assert.ok(env.calls.includes('setRightPanel:true:ai'));
  assert.equal(env.getActive().id, 'th-cold');
  assert.deepEqual(env.getActive().scope, ['h-a']);
  assert.ok(env.calls.includes('resetScopeGuards:th-cold'));
  assert.ok(env.calls.some((c) => Array.isArray(c) && c[0] === 'focusAiInput' && c[1] === fakeTrigger));
  assert.ok(env.calls.includes('reviveLink:th-cold:h-a:false'));

  releaseConnect();
  await pending;
  assert.ok(env.calls.includes('persist:th-cold'));
  assert.equal(env.toasts.length, 0);
});

test('startAiThreadForHost：存在历史、草稿、Chip、忙碌或已绑其他主机时必须新建独立会话', async () => {
  const hosts = [
    { id: 'h-a', name: 'web-01', host: '10.0.0.11', protocol: 'ssh' },
    { id: 'h-b', name: 'web-02', host: '10.0.0.12', protocol: 'ssh' },
  ];

  // 有历史消息
  const envHist = await setupLauncher({
    hosts,
    initialThread: { id: 'th-1', scope: [], history: [{ role: 'user', content: 'hi' }], entries: [], draft: '' },
  });
  await envHist.launcher.startAiThreadForHost('h-a');
  assert.equal(envHist.getActive().id, 'th-new-1');
  assert.equal(envHist.getActive().autoTitle, true);

  // 有草稿
  const envDraft = await setupLauncher({
    hosts,
    initialThread: { id: 'th-2', scope: [], history: [], entries: [], draft: '' },
    composerText: '排查 nginx',
  });
  await envDraft.launcher.startAiThreadForHost('h-a');
  assert.equal(envDraft.getActive().id, 'th-new-1');

  // 有引用 Chip
  const envChip = await setupLauncher({
    hosts,
    initialThread: { id: 'th-3', scope: [], history: [], entries: [], draft: '' },
    composerChips: [{ hostKey: 'h-b', path: '/etc/hosts' }],
  });
  await envChip.launcher.startAiThreadForHost('h-a');
  assert.equal(envChip.getActive().id, 'th-new-1');

  // 已绑定其它主机
  const envOther = await setupLauncher({
    hosts,
    initialThread: { id: 'th-4', scope: ['h-b'], history: [], entries: [], draft: '' },
  });
  await envOther.launcher.startAiThreadForHost('h-a');
  assert.equal(envOther.getActive().id, 'th-new-1');
  assert.deepEqual(envOther.state.aiThreads.get('th-4').scope, ['h-b']);
});

test('startAiThreadForHost：已连接池走 linkHost 复用；断链失败弹 Toast；过期代次不误报', async () => {
  const hosts = [{ id: 'h-a', name: 'web-01', host: '10.0.0.11', protocol: 'ssh' }];

  // 已连接池：复用同主机空会话 + linkHost
  const envReuse = await setupLauncher({
    hosts,
    initialThread: { id: 'th-same', scope: ['h-a'], history: [], entries: [], draft: '' },
    linkStatus: 'connected',
  });
  await envReuse.launcher.startAiThreadForHost('h-a');
  assert.equal(envReuse.getActive().id, 'th-same');
  assert.ok(envReuse.calls.includes('linkHost:th-same:h-a'));

  // 建链失败：弹出清晰错误 Toast
  const envFail = await setupLauncher({
    hosts,
    initialThread: { id: 'th-fail', scope: ['h-a'], history: [], entries: [], draft: '' },
    reviveImpl: async () => ({ ok: false, error: '认证失败' }),
  });
  await envFail.launcher.startAiThreadForHost('h-a');
  assert.equal(envFail.toasts.length, 1);
  assert.match(envFail.toasts[0].msg, /web-01.*认证失败/);

  // 过期代次：异步建链返回失败前范围代次已推进，不弹过期 Toast
  let finishStale;
  const envRace = await setupLauncher({
    hosts,
    initialThread: { id: 'th-race', scope: ['h-a'], history: [], entries: [], draft: '' },
    reviveImpl: () => new Promise((r) => { finishStale = r; }),
  });
  const p = envRace.launcher.startAiThreadForHost('h-a');
  envRace.invalidateToken(envRace.getActive());
  finishStale({ ok: false, error: '超时' });
  await p;
  assert.equal(envRace.toasts.length, 0);
});
