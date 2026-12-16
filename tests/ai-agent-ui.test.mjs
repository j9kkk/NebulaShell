// ai-agent-ui.js 的最小 DOM 回归：步骤行上的「停止这条命令」按钮只能有一个。
// 一次 exec 会被重发（确认卡、sudo 密码卡各一轮），stepRun 每轮都会挂按钮，
// 旧实现只摘最后一个，重试几次就在行尾叠出几个红按钮；跑完也还会留一个。
// Run: node --experimental-vm-modules --test tests/ai-agent-ui.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readAllCss } from './helpers/source-bundle.mjs';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';

const MATCH = (node, sel) => sel.split(',').map((s) => s.trim()).filter(Boolean).some((one) => {
  if (one.startsWith('.')) return node.className.split(/\s+/).includes(one.slice(1));
  return node.tagName === one;
});

class El {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attrs = {};
    this.listeners = new Map();
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.style = {};
    this._text = '';
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); for (const c of this.children) c.parentNode = null; this.children = []; }
  // classList：真实 DOM 有，假 DOM 也得有 —— 等待标记（.ai-card-awaiting）靠它增删。
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    const has = (c) => list().includes(c);
    return {
      contains: has,
      add(...cs) { const s = new Set(list()); for (const c of cs) s.add(c); self.className = [...s].join(' '); },
      remove(...cs) { const s = new Set(list()); for (const c of cs) s.delete(c); self.className = [...s].join(' '); },
      toggle(c, force) {
        const on = force === undefined ? !has(c) : !!force;
        if (on) { const s = new Set(list()); s.add(c); self.className = [...s].join(' '); } else { const s = new Set(list()); s.delete(c); self.className = [...s].join(' '); }
        return on;
      },
    };
  }
  set innerHTML(v) { this.textContent = String(v).replace(/<[^>]+>/g, ''); }
  get innerHTML() { return this._text; }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') { this._text += n; continue; }
      if (!n) continue;
      if (n.parentNode) n.remove();
      n.parentNode = this;
      this.children.push(n);
    }
  }
  prepend(...nodes) {
    const keep = this._text;
    this._text = '';
    const first = [];
    for (const n of nodes) {
      if (typeof n === 'string') { first.push(n); continue; }
      if (!n) continue;
      if (n.parentNode) n.remove();
      n.parentNode = this;
      first.push(n);
    }
    this.children.unshift(...first.filter((x) => typeof x !== 'string'));
    this._text = first.filter((x) => typeof x === 'string').join('') + keep;
  }
  after(node) {
    const p = this.parentNode;
    if (!p || !node) return;
    if (node.parentNode) node.remove();
    node.parentNode = p;
    p.children.splice(p.children.indexOf(this) + 1, 0, node);
  }
  before(node) {
    const p = this.parentNode;
    if (!p || !node) return;
    if (node.parentNode) node.remove();
    node.parentNode = p;
    p.children.splice(p.children.indexOf(this), 0, node);
  }
  insertBefore(node, ref) {
    if (!node) return null;
    if (!ref || ref.parentNode !== this) {
      this.append(node);
      return node;
    }
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.children.splice(this.children.indexOf(ref), 0, node);
    return node;
  }
  remove() {
    const p = this.parentNode;
    if (!p) return;
    const i = p.children.indexOf(this);
    if (i >= 0) p.children.splice(i, 1);
    this.parentNode = null;
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(ev) {
    const type = typeof ev === 'string' ? ev : ev?.type;
    const event = {
      type,
      target: this,
      currentTarget: this,
      stopPropagation() {},
      preventDefault() {},
      ...(typeof ev === 'object' ? ev : {}),
    };
    for (const fn of this.listeners.get(type) || []) fn(event);
  }
  focus() {}
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (MATCH(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

async function setup(extra = {}, { api, timerThrow = false, failCreate = null } = {}) {
  const container = new El('div');
  // 确认卡底部锚定槽：生产 index.html 常驻 #ai-confirm-anchor
  const anchor = new El('div');
  anchor.className = 'ai-confirm-anchor hidden';
  // 计时器注册表：requestConfirm/requestSudoPassword 收口后必须为空，否则步骤头会一直
  // 假报「运行中 N 秒」（1s setInterval 还在跑）。
  const timers = new Map();
  let timerSeq = 0;
  const hooks = { failCreate };
  const doc = {
    activeElement: null,
    createElement: (tag) => {
      if (hooks.failCreate && hooks.failCreate(tag)) throw new Error('createElement failed');
      return new El(tag);
    },
    querySelector: () => null,
  };
  const context = vm.createContext({
    console,
    document: doc,
    setInterval: (fn) => {
      if (timerThrow) throw new Error('setInterval failed');
      timerSeq += 1; timers.set(timerSeq, fn); return timerSeq;
    },
    clearInterval: (id) => { timers.delete(id); },
    setTimeout: (fn) => { void fn; return 0; },
    clearTimeout: () => {},
  });
  const load = async (path) => new vm.SourceTextModule(await readFile(new URL(path, import.meta.url), 'utf8'), { context });
  const icons = await load('../src/shared/icons.js');
  await icons.link(() => { throw new Error('icons 不应有依赖'); });
  await icons.evaluate();
  const core = new vm.SyntheticModule(['$', 'api', 'copyText'], function () {
    this.setExport('$', (sel) => (sel === '#ai-confirm-anchor' ? anchor : null));
    this.setExport('api', api || (async () => ({ ok: true })));
    this.setExport('copyText', async () => true);
  }, { context });
  const hosts = new vm.SyntheticModule(['escapeHtml'], function () {
    this.setExport('escapeHtml', (s) => String(s));
  }, { context });
  const ai = new vm.SyntheticModule(['threadBusy'], function () {
    this.setExport('threadBusy', () => false);
  }, { context });
  const popover = new vm.SyntheticModule(['openAnchoredPopover', 'closeAnchoredPopover', 'positionAnchoredElement'], function () {
    this.setExport('openAnchoredPopover', ({ el, trigger }) => { el?.classList?.remove('hidden'); trigger?.setAttribute?.('aria-expanded', 'true'); });
    this.setExport('closeAnchoredPopover', () => false);
    this.setExport('positionAnchoredElement', () => null);
  }, { context });
  const hostSearch = await load('../src/shared/ai-host-search.js');
  await hostSearch.link(() => {});
  await hostSearch.evaluate();
  const { namespace: ui } = await loadVmGraph('src/modules/ai-agent-ui.js', {
    context,
    stubs: {
      '../shared/icons.js': icons,
      '../shared/ai-host-search.js': hostSearch,
      './core.js': core,
      './hosts.js': hosts,
      './ai.js': ai,
      './popover.js': popover,
    },
  });
  const { tagNode, ...adapterOpts } = extra;
  const adapter = ui.createAgentAdapter({
    mount: (node) => { tagNode?.(node); container.append(node); },
    ...adapterOpts,
  });
  return { adapter, container, anchor, timers, hooks };
}

const step = (id) => ({ id, tool: 'exec', args: { cmd: 'sudo apt-get install -y nginx' }, status: 'running' });
const stops = (container) => container.querySelectorAll('.ai-step-stop').length;

test('一轮 exec 被重发多次（确认卡 / sudo 密码卡）也只留一个停止按钮', async () => {
  const { adapter, container } = await setup();
  const s = step('s1');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-1');
  assert.equal(stops(container), 1);
  // 用户确认、密码验错重填都会让同一步再次开跑
  adapter.stepRun(s, 'run-2');
  adapter.stepRun(s, 'run-3');
  assert.equal(stops(container), 1, '同一行不能叠出多个红按钮');
  adapter.stepEnd(s, { status: 'done', exitCode: 0, durationMs: 12 });
  assert.equal(stops(container), 0, '执行结束后停止按钮必须摘掉');
});

test('失败 / 中止的步骤也不留停止按钮', async () => {
  const { adapter, container } = await setup();
  const bad = step('s2');
  adapter.stepStart(bad);
  adapter.stepRun(bad, 'run-4');
  adapter.stepEnd(bad, { status: 'error', message: '命令不存在' });
  assert.equal(stops(container), 0);

  const abort = step('s3');
  adapter.stepStart(abort);
  adapter.stepRun(abort, 'run-5');
  adapter.stepEnd(abort, { status: 'aborted' });
  assert.equal(stops(container), 0);
});

test('step-adapter 异常 / 取消 / 中断路径必须清除 refs.timer（1s setInterval 无残留）', async () => {
  const { adapter, timers } = await setup();
  const cases = [
    ['err', { status: 'error', message: '命令不存在' }],
    ['abort', { status: 'aborted' }],
    ['skip', { status: 'skipped', reason: 'sudo' }],
    ['done', { status: 'done', exitCode: 0, durationMs: 9 }],
  ];
  for (const [id, res] of cases) {
    const s = step(id);
    adapter.stepStart(s);
    adapter.stepRun(s, 'run-' + id);
    assert.equal(timers.size, 1, `${id}: 运行态应有且仅有 1 个 setInterval`);
    adapter.stepEnd(s, res);
    assert.equal(timers.size, 0, `${id}: 收口后不得残留 refs.timer`);
  }
});

test('step-adapter: stepRun 内部异常（setInterval 抛错）也停表并摘停止按钮', async () => {
  const { adapter, container, timers } = await setup({}, { timerThrow: true });
  const s = step('s-run-throw');
  adapter.stepStart(s);
  assert.throws(() => adapter.stepRun(s, 'run-throw'), /setInterval failed/);
  assert.equal(timers.size, 0, 'stepRun 内部异常后不得残留计时器');
  assert.equal(stops(container), 0, '异常后不得留下死停止按钮');
});

test('step-adapter: stepEnd 内部异常（res 非法）仍清除 refs.timer', async () => {
  const { adapter, timers } = await setup();
  const s = step('s-end-throw');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-end-throw');
  assert.equal(timers.size, 1);
  assert.throws(() => adapter.stepEnd(s, null), '非法 res 会让 stepEnd 内部抛错');
  assert.equal(timers.size, 0, 'stepEnd 回调异常后不得残留 1s setInterval');
});

test('step-adapter: 确认卡构造异常也回滚并清掉正在跑的 refs.timer', async () => {
  const { adapter, container, timers, hooks } = await setup();
  const s = step('s-card-throw');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-card-throw');
  assert.equal(timers.size, 1);
  assert.equal(stops(container), 1);
  hooks.failCreate = (tag) => tag === 'div';
  const decision = await adapter.requestConfirm({ step: s, tier: 'normal', cmd: s.args.cmd });
  hooks.failCreate = null;
  assert.equal(decision.decision, 'skip', '确认卡构造失败要回落到跳过而不是卡死回合');
  assert.equal(timers.size, 0, '异常路径必须清掉运行中的 refs.timer');
  assert.equal(stops(container), 0, '异常路径必须摘掉停止按钮');
});

test('step-adapter: 确认 / sudo 密码 / 批量卡的 signal.abort 中断路径清除全部 refs.timer', async () => {
  const { adapter, timers } = await setup();

  const s1 = step('s-sig-confirm');
  adapter.stepStart(s1);
  adapter.stepRun(s1, 'run-sig1');
  const ac1 = new AbortController();
  const p1 = adapter.requestConfirm({ step: s1, tier: 'normal', cmd: s1.args.cmd, signal: ac1.signal });
  ac1.abort();
  assert.equal(await p1, null, 'abort 时确认卡按已中止收束');
  assert.equal(timers.size, 0, '确认卡 abort 后不得残留计时器');

  const s2 = step('s-sig-sudo');
  adapter.stepStart(s2);
  adapter.stepRun(s2, 'run-sig2');
  const ac2 = new AbortController();
  const p2 = adapter.requestSudoPassword({ step: s2, host: 'web-a', signal: ac2.signal });
  ac2.abort();
  assert.equal(await p2, null, 'abort 时密码卡按已中止收束');
  assert.equal(timers.size, 0, '密码卡 abort 后不得残留计时器');

  const batch = ['sb1', 'sb2'].map((id) => step(id));
  for (const b of batch) {
    adapter.stepStart(b);
    adapter.stepRun(b, 'run-' + b.id);
  }
  assert.equal(timers.size, 2);
  const ac3 = new AbortController();
  const p3 = adapter.requestBatchConfirm({ steps: batch, hosts: ['web-01', 'web-02'], cmd: 'uptime', signal: ac3.signal });
  ac3.abort();
  assert.equal((await p3).decision, 'abort', '批量卡 abort 记成 aborted 而不是 skip');
  assert.equal(timers.size, 0, '批量卡 abort 后所有步骤的计时器都要清零');
});

test('step-adapter: 预中止 signal 的确认 / 密码 / 批量请求不收卡，直接停表收口', async () => {
  const { adapter, container, timers } = await setup();
  const aborted = () => { const ac = new AbortController(); ac.abort(); return ac.signal; };

  const s1 = step('s-pre-confirm');
  adapter.stepStart(s1);
  adapter.stepRun(s1, 'run-pre1');
  assert.equal(timers.size, 1);
  assert.equal((await adapter.requestConfirm({ step: s1, tier: 'normal', cmd: s1.args.cmd, signal: aborted() })).decision, 'skip');
  assert.equal(timers.size, 0, '预中止确认请求不得留着 1s 计时器');
  assert.equal(stops(container), 0);

  const s2 = step('s-pre-sudo');
  adapter.stepStart(s2);
  adapter.stepRun(s2, 'run-pre2');
  assert.equal(await adapter.requestSudoPassword({ step: s2, host: 'web-a', signal: aborted() }), null);
  assert.equal(timers.size, 0, '预中止密码请求不得留着 1s 计时器');

  const batch = ['pb1', 'pb2'].map((id) => step(id));
  for (const b of batch) {
    adapter.stepStart(b);
    adapter.stepRun(b, 'run-' + b.id);
  }
  assert.equal(timers.size, 2);
  assert.equal((await adapter.requestBatchConfirm({ steps: batch, hosts: ['web-01', 'web-02'], cmd: 'uptime', signal: aborted() })).decision, 'skip');
  assert.equal(timers.size, 0, '预中止批量请求不得留着任何计时器');
});

test('step-adapter: stepEnd 收口末尾触发 onGrow 重排（高度/滚底）', async () => {
  let grows = 0;
  const { adapter } = await setup({ onGrow: () => { grows += 1; } });
  const s = step('s-grow');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-grow');
  const before = grows;
  adapter.stepEnd(s, { status: 'done', exitCode: 0, durationMs: 5 });
  assert.equal(grows, before + 1, 'stepEnd 末尾必须调用 onGrow，否则末步展开/收起后不重排');
});

test('不再提供「已连续执行 N 步，是否继续」这张卡', async () => {
  const { adapter } = await setup();
  assert.equal(adapter.confirmContinue, undefined);
});

test('P6 多机回合步骤行渲染轻量 @host 前缀，并在确认卡支持切换目标主机（B1/B3）', async () => {
  const { adapter, container, anchor } = await setup({ hostCount: () => 3 });
  const s = {
    id: 's-host',
    tool: 'exec',
    hostName: 'web-prod-01',
    hostKey: 'h-web-01',
    args: { cmd: 'systemctl reload nginx', host: 'web-prod-01' },
    status: 'running',
  };
  adapter.stepStart(s);
  const badge = container.querySelector('.ai-step-host-prefix');
  assert.ok(badge, '多机回合的步骤行要挂轻量 @host 前缀');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '@web-prod-01');

  const confirmPromise = adapter.requestConfirm({
    step: s,
    tier: 'normal',
    cmd: 'systemctl reload nginx',
    cwd: '/etc/nginx',
    reasons: ['重载服务'],
    hostName: 'web-prod-01',
    hostKey: 'h-web-01',
    scopeHosts: [
      { hostKey: 'h-web-01', name: 'web-prod-01', address: '10.0.1.11 · root' },
      { hostKey: 'h-db-02', name: 'db-prod-02', address: '10.0.1.12 · postgres' },
    ],
  });

  assert.equal(anchor.querySelector('.ai-confirm-context-text').textContent,
    '步骤 #1 · @web-prod-01 systemctl reload nginx',
    '@host 前缀与命令正文之间必须有空格，不能粘成「@web-prod-01systemctl」');
  const hostBtn = anchor.querySelector('.ai-confirm-host-btn');
  assert.ok(hostBtn, '确认卡挂在底部锚定槽，多台可达范围时渲染目标主机切换按钮');
  assert.match(hostBtn.textContent, /@web-prod-01/);

  const opts = anchor.querySelectorAll('.ai-confirm-host-opt');
  assert.equal(opts.length, 2);
  opts[1].dispatchEvent({ type: 'click' });
  assert.equal(badge.textContent, '@db-prod-02', '切换确认卡目标主机后步骤行胶囊应同步更新');

  const runBtn = anchor.querySelector('.primary');
  runBtn.dispatchEvent({ type: 'click' });
  const decision = await confirmPromise;
  assert.equal(decision.decision, 'run');
  assert.equal(decision.host, 'db-prod-02');
  assert.equal(decision.hostKey, 'h-db-02');
});

test('长错误文案不再挤进 26px 状态位，而是独立成错误行（叠字回归）', async () => {
  const { adapter, container } = await setup();
  const s = { id: 's-err', tool: 'exec', hostName: 'OpenCloudOS-ubuntu24', hostKey: 'h-nj1', args: { cmd: 'uptime' }, status: 'running' };
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-e1');
  const msg = '主机未连接（会话已断开），请先重新连接';
  adapter.stepEnd(s, { status: 'error', code: 'session_gone', message: msg });

  const state = container.querySelector('.ai-step-status');
  assert.equal(state.textContent, '失败', '状态位只能是短标签，不能塞整句错误');
  assert.equal(state.title, msg, '完整文案仍要能通过 title 看到');

  const err = container.querySelector('.ai-step-err');
  assert.ok(err, '失败时应有独立的错误行');
  assert.equal(err.hidden, false, '错误行要可见');
  assert.equal(container.querySelector('.ai-step-err-txt').textContent, msg, '错误行承载完整文案');
  assert.equal(container.querySelector('.ai-step-err-act'), null, '未注入重连回调时不渲染按钮（避免死按钮）');
});

test('host_unreachable 的状态位是「主机不可达」，错误行同样独立', async () => {
  const { adapter, container } = await setup();
  const s = { id: 's-unr', tool: 'exec', hostKey: 'h-mq-04', args: { cmd: 'uptime' }, status: 'running' };
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-u1');
  adapter.stepEnd(s, { status: 'error', code: 'host_unreachable', message: '连接超时' });
  assert.equal(container.querySelector('.ai-step-status').textContent, '主机不可达');
  assert.equal(container.querySelector('.ai-step-err-txt').textContent, '连接超时');
});

test('错误行的「重连」调用注入的回调并回显结果', async () => {
  let called = null;
  const { adapter, container } = await setup({ onReconnectHost: async (k) => { called = k; return true; } });
  const s = { id: 's-rc', tool: 'exec', hostKey: 'h-nj1', args: { cmd: 'uptime' }, status: 'running' };
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-r1');
  adapter.stepEnd(s, { status: 'error', code: 'session_gone', message: '主机未连接（会话已断开），请先重新连接' });
  const act = container.querySelector('.ai-step-err-act');
  assert.ok(act, '需要重连按钮');
  act.dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(called, 'h-nj1', '回调要拿到 hostKey');
  assert.equal(act.textContent, '已重连', '成功后按钮回显结果');
});

test('重跑同一步会清掉上一轮的错误行（确认卡/密码卡重发）', async () => {
  const { adapter, container } = await setup();
  const s = { id: 's-rerun', tool: 'exec', hostKey: 'h-nj1', args: { cmd: 'uptime' }, status: 'running' };
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-x1');
  adapter.stepEnd(s, { status: 'error', code: 'session_gone', message: '主机未连接（会话已断开），请先重新连接' });
  assert.equal(container.querySelector('.ai-step-err').hidden, false);
  adapter.stepRun(s, 'run-x2');
  assert.equal(container.querySelector('.ai-step-err').hidden, true, '重跑时必须先清掉旧错误行');
});

/* ---------------- 等待确认 / 密码 / 批量确认态的假计时与死停止按钮 ---------------- */

const stateOf = (container) => container.querySelector('.ai-step-status');
const stopAncestorButton = (stop) => {
  for (let n = stop.parentNode; n; n = n.parentNode) if (n.tagName === 'button') return n;
  return null;
};

test('确认态：摘下停止按钮与计时器、状态「待确认」，点执行后重新起表并挂回按钮', async () => {
  const { adapter, container, anchor, timers } = await setup();
  const s = step('s-confirm');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-c1');
  assert.equal(stops(container), 1);
  assert.equal(timers.size, 1, '真实运行态应有 1 个 1s 计时器');

  const pending = adapter.requestConfirm({ step: s, tier: 'normal', cmd: s.args.cmd });

  assert.equal(stops(container), 0, '等待确认时不能留绑在已失效预检 toolRunId 上的停止按钮');
  assert.equal(timers.size, 0, '等待确认时必须停表，否则步骤头假报「运行中 N 秒」');
  assert.equal(stateOf(container).textContent, '待确认');
  assert.equal(container.querySelector('.ai-step').dataset.status, 'pending');

  // 用户点「执行」→ ai-agent 用新 toolRunId 再进一轮 stepRun
  anchor.querySelector('.primary').dispatchEvent({ type: 'click' });
  assert.equal((await pending).decision, 'run');
  adapter.stepRun(s, 'run-c2');

  assert.equal(stops(container), 1, '确认后真实运行态要重新挂出停止按钮');
  assert.match(stateOf(container).textContent, /^运行中 /);
  assert.equal(timers.size, 1, '确认后计时器要重新起');
  adapter.stepEnd(s, { status: 'done', exitCode: 0, durationMs: 20 });
  assert.equal(timers.size, 0);
});

test('sudo 密码态：摘下停止按钮与计时器，状态「待输入密码」', async () => {
  const { adapter, container, anchor, timers } = await setup();
  const s = step('s-sudo');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-s1');

  const pending = adapter.requestSudoPassword({ host: 'web-prod-01', step: s });

  assert.equal(stops(container), 0);
  assert.equal(timers.size, 0, '等密码时不能继续假计时');
  assert.equal(stateOf(container).textContent, '待输入密码');
  assert.equal(container.querySelector('.ai-step').dataset.status, 'pending');

  // 收尾：填密码确定，把 Promise 结束掉
  anchor.querySelector('.ai-confirm-input').value = 'pw';
  anchor.querySelector('.ai-sudo').querySelector('.primary').dispatchEvent({ type: 'click' });
  const got = await pending;
  assert.equal(got.password, 'pw', '确定后把密码交回调用方，Promise 正常收束');
});

// 过程视窗靠 .ai-step-card 上的 .ai-card-awaiting 判定「还在等用户操作」：
// 挂出就打标记（豁免 4 步裁剪），结算（哪怕卡片里留下 .ai-card-done）必须摘掉。
test('等待标记：审批卡挂出打 .ai-card-awaiting，结算留 .ai-card-done 后摘掉', async () => {
  const { adapter, container, anchor } = await setup();
  const s = step('s-await');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-a1');
  const host = container.querySelector('.ai-step-card');
  assert.equal(host.classList.contains('ai-card-awaiting'), false, '无卡片时没有等待标记');

  const pending = adapter.requestDiffConfirm({
    step: s,
    path: '/etc/nginx/nginx.conf',
    backup: '/etc/nginx/nginx.conf.bak',
    mode: '644',
    diff: [{ kind: 'del', ln: 3, text: 'worker 1;' }, { kind: 'add', ln: 3, text: 'worker 2;' }],
  });
  assert.ok(host.classList.contains('ai-card-awaiting'), '审批卡挂出 → 打等待标记');
  assert.ok(anchor.querySelector('.ai-confirm-diff'), 'Diff 卡挂到底部锚定槽');

  anchor.querySelector('.primary').dispatchEvent({ type: 'click' });
  assert.equal((await pending).decision, 'run');
  const done = host.querySelector('.ai-card-done');
  assert.ok(done, '结算后卡片里留下 .ai-card-done（子节点仍非空）');
  assert.equal(done.textContent, '已确认写入');
  assert.equal(host.classList.contains('ai-card-awaiting'), false, '结算后必须摘掉等待标记，否则过程视窗永久不恢复裁剪');
});

test('等待标记：确认卡在步骤结束时结算（卡片清空）同样摘掉标记', async () => {
  const { adapter, container, anchor } = await setup();
  const s = step('s-await2');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-a2');
  const host = container.querySelector('.ai-step-card');
  const pending = adapter.requestConfirm({ step: s, tier: 'normal', cmd: s.args.cmd });
  assert.ok(host.classList.contains('ai-card-awaiting'), '确认卡挂出 → 打等待标记');
  assert.ok(anchor.querySelector('.ai-confirm'), '确认卡挂到底部锚定槽');
  anchor.querySelector('.primary').dispatchEvent({ type: 'click' });
  await pending;
  assert.equal(anchor.classList.contains('hidden'), true, '结算后锚定槽清空隐藏');
  assert.equal(host.querySelector('.ai-card-done').textContent, '已确认执行', '点执行后卡片结算为一行结果说明');
  adapter.stepEnd(s, { status: 'done', exitCode: 0, durationMs: 20 });
  assert.ok(host.querySelector('.ai-card-done'), '步骤结束后卡片仍留 .ai-card-done');
  assert.equal(host.classList.contains('ai-card-awaiting'), false, '结算后摘掉等待标记');
});

test('批量确认态：批次内每一行（不只第一行）都摘下停止按钮与计时器', async () => {
  const { adapter, container, anchor, timers } = await setup();
  const batch = ['b1', 'b2', 'b3'].map((id) => step(id));
  for (const s of batch) {
    adapter.stepStart(s);
    adapter.stepRun(s, 'run-' + s.id);
  }
  assert.equal(stops(container), 3);
  assert.equal(timers.size, 3);

  const pending = adapter.requestBatchConfirm({ steps: batch, hosts: ['web-01', 'web-02', 'db-01'], cmd: 'uptime' });

  assert.equal(stops(container), 0, '批次内所有行的停止按钮都要摘掉');
  assert.equal(timers.size, 0, '批次内所有计时器都要停');
  const rows = container.querySelectorAll('.ai-step');
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.dataset.status, 'pending');
    assert.equal(row.querySelector('.ai-step-status').textContent, '待确认');
  }
  assert.equal(anchor.querySelectorAll('.ai-batch-confirm').length, 1, '批量卡只挂一张在底部锚定槽');
  assert.equal(container.querySelectorAll('.ai-batch-confirm').length, 0, '批量卡不再塞进步骤行');
  assert.ok(anchor.querySelector('.ai-confirm-context-text').textContent.includes('步骤 #1'));

  anchor.querySelector('.ai-batch-confirm').querySelector('.primary').dispatchEvent({ type: 'click' });
  const decision = await pending;
  assert.equal(decision.decision, 'run');
  assert.deepEqual(decision.hosts, ['web-01', 'web-02', 'db-01']);
});

test('真实运行态点停止：发 ai:tool-cancel、禁用按钮、状态「正在停止…」，且不再嵌套 button', async () => {
  const calls = [];
  const { adapter, container } = await setup({}, {
    api: async (name, payload) => { calls.push({ name, payload }); return { cancelled: true }; },
  });
  const s = step('s-stop');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-st1');

  const head = container.querySelector('.ai-step-head');
  const stop = container.querySelector('.ai-step-stop');
  assert.ok(head && stop);
  assert.equal(stopAncestorButton(stop), null, '嵌套 <button> 必须为 0：停止按钮不能落在任何 button 祖先内');
  assert.equal(head.contains(stop), false, '停止按钮是 .ai-step-head 的兄弟节点');
  assert.equal(head.tagName, 'button', '展开/收起仍由 .ai-step-head 承担');
  assert.equal(head.getAttribute('aria-expanded'), 'false');
  head.dispatchEvent({ type: 'click' });
  assert.equal(head.getAttribute('aria-expanded'), 'true', '展开交互不受结构改动影响');

  stop.dispatchEvent({ type: 'click' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'ai:tool-cancel');
  assert.equal(calls[0].payload.toolRunId, 'run-st1');
  assert.equal(stop.disabled, true, '点过就必须禁用，避免重复下发取消');
  assert.equal(stateOf(container).textContent, '正在停止…');
  stop.dispatchEvent({ type: 'click' });
  assert.equal(calls.length, 1, '重复点击不再发取消请求');
});

// 底部确认卡锚定槽按线程登记：后台线程（isActive=false）只入表不挂槽，结算/中止后释放登记。
test('确认卡按线程登记：非活动线程不挂槽、结算后清掉登记', async () => {
  const { adapter, container, anchor } = await setup({
    hostCount: () => 1,
    isActive: () => false,
    tagNode: (node) => { node.__threadId = 'th-bg'; node.__turn = 'tok-bg'; },
  });
  const s = step('s-bg');
  adapter.stepStart(s);
  adapter.stepRun(s, 'run-bg');
  const pending = adapter.requestConfirm({ step: s, tier: 'normal', cmd: s.args.cmd });
  assert.equal(anchor.classList.contains('hidden'), true, '后台线程的确认卡不得挂到当前活动线程的槽位');
  assert.equal(anchor.children.length, 0, '槽位里不能出现后台线程的卡片');
  assert.ok(anchor.__pending?.has('th-bg'), '后台线程待确认卡按线程 id 登记保留');
  const entry = anchor.__pending.get('th-bg');
  assert.equal(entry.threadId, 'th-bg');
  assert.equal(entry.nodes.length, 2);
  const hostCard = container.querySelector('.ai-step-card');
  assert.equal(hostCard.__anchorKey, 'th-bg');
  // 直接点登记里保留的卡片主按钮：结算后该线程登记与卡上的锚点引用一起清空
  entry.nodes[1].querySelector('.primary').dispatchEvent({ type: 'click' });
  assert.equal((await pending).decision, 'run');
  assert.equal(anchor.__pending.has('th-bg'), false, '结算后释放该线程登记');
  assert.equal(hostCard.__anchor, null, '步骤卡不再引用锚定槽');
  assert.equal(hostCard.__anchorKey, null);
  assert.equal(anchor.children.length, 0, '结算不触碰/不塞入槽位');
  assert.equal(anchor.classList.contains('hidden'), true);
});

// 悬停底色只能画一层。--hover-bg 是半透明 rgba：父行 .ai-step-row:hover 与
// .ai-step-head:hover 同时命中时会在 head 区域叠成两层 alpha，行尾停止按钮那一段
// 只有一层，视觉上出现明暗竖缝（已发生过一次回归，用规则层面钉死）。
test('悬停底色单层：head 只改文字色，底色由 .ai-step-row:hover 承担', async () => {
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  const hoverRule = css.match(/^\.ai-step-head:hover\s*\{[^}]*\}/m)?.[0] || '';
  assert.ok(hoverRule, '.ai-step-head:hover 仍然存在（只改文字色）');
  assert.equal(/background/.test(hoverRule), false, '.ai-step-head:hover 不得声明背景');
  assert.match(css, /\.ai-step-row:hover\s*\{[^}]*background:\s*var\(--surface-hover-weak\)/,
    '步骤行的悬停底色只由 .ai-step-row:hover 统一承担');
  const headRule = css.match(/^\.ai-step-head\s*\{[^}]*\}/m)[0];
  assert.match(headRule, /background:\s*transparent/, '.ai-step-head 自身背景必须透明，悬停底色只由父行提供');
});
