// Batch B Wave B1 (track-b1-timeline) 单元测试：
// 覆盖 3×3 像素波前加载器、tabular-nums 实时计时器与断连停表、.ai-live-steps-label 文案保真、
// 步骤行双图标槽（工具图标↔箭头）、settleCard 落定胶囊与多文件 Diff Chips 聚合及 Portal 预览。
// Run: node --experimental-vm-modules --test tests/ai-motion-timeline.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';

function makeDom() {
  class El {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.dataset = {};
      this.attrs = {};
      this.children = [];
      this.parentNode = null;
      this.hidden = false;
      this.disabled = false;
      this.inert = false;
      this.title = '';
      this.type = '';
      this.offsetWidth = 340;
      this.offsetHeight = 180;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.scrollWidth = 0;
      this.clientWidth = 200;
      this._text = '';
      this._html = '';
      this._isConnected = null;
      this._rect = { left: 120, top: 160, right: 240, bottom: 182, width: 120, height: 22 };
      this.listeners = new Map();
      const styleMap = {};
      this.style = new Proxy(styleMap, {
        get(t, k) {
          if (k === 'setProperty') return (name, val) => { t[name] = String(val); };
          if (k === 'getPropertyValue') return (name) => t[name] || '';
          return t[k];
        },
        set(t, k, v) { t[k] = String(v); return true; },
      });
    }
    get parentElement() { return this.parentNode; }
    get isConnected() {
      if (this._isConnected !== null) return this._isConnected;
      let cur = this;
      while (cur) {
        if (cur === doc.body || cur === doc.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    set isConnected(v) { this._isConnected = !!v; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) {
      this._text = String(v ?? '');
      for (const c of this.children) c.parentNode = null;
      this.children = [];
    }
    set innerHTML(v) {
      this._html = String(v ?? '');
      this._text = this._html.replace(/<[^>]+>/g, '');
      for (const c of this.children) c.parentNode = null;
      this.children = [];
    }
    get innerHTML() { return this._html || this._text; }
    get classList() {
      const self = this;
      const list = () => self.className.split(/\s+/).filter(Boolean);
      const has = (c) => list().includes(c);
      return {
        contains: has,
        add(...cs) { const s = new Set(list()); cs.forEach((c) => c && s.add(c)); self.className = [...s].join(' '); },
        remove(...cs) { const s = new Set(list()); cs.forEach((c) => s.delete(c)); self.className = [...s].join(' '); },
        toggle(c, force) {
          const on = force === undefined ? !has(c) : !!force;
          if (on) this.add(c);
          else this.remove(c);
          return on;
        },
      };
    }
    appendChild(n) {
      if (!n) return n;
      if (n.parentNode) n.remove();
      n.parentNode = this;
      this.children.push(n);
      return n;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') { this._text += n; continue; }
        if (n) this.appendChild(n);
      }
    }
    insertBefore(node, ref) {
      if (!node) return null;
      if (!ref || ref.parentNode !== this) return this.appendChild(node);
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.splice(this.children.indexOf(ref), 0, node);
      return node;
    }
    before(node) {
      const p = this.parentNode;
      if (!p || !node) return;
      p.insertBefore(node, this);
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
      this._html = '';
      this.append(...nodes);
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
    }
    getAttribute(k) { return this.attrs[k] ?? null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    }
    dispatchEvent(ev) {
      const type = typeof ev === 'string' ? ev : ev?.type;
      const event = {
        type,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
        ...(typeof ev === 'object' ? ev : {}),
      };
      for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
    }
    getBoundingClientRect() { return { ...this._rect }; }
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).filter(Boolean).some((one) => {
        if (one.startsWith('#')) return this.id === one.slice(1);
        if (one.startsWith('.')) return this.classList.contains(one.slice(1));
        return this.tagName === one.toUpperCase();
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches?.(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      const chains = sel.split(',').map((s) => s.trim().split(/\s+/).filter(Boolean)).filter((c) => c.length);
      const out = [];
      const seen = new Set();
      const matchChain = (node, chain) => {
        if (!node.matches?.(chain[chain.length - 1])) return false;
        let idx = chain.length - 2;
        let cur = node.parentNode;
        while (idx >= 0 && cur) {
          if (cur.matches?.(chain[idx])) idx -= 1;
          cur = cur.parentNode;
        }
        return idx < 0;
      };
      const walk = (n) => {
        for (const c of n.children || []) {
          if (!seen.has(c) && chains.some((ch) => matchChain(c, ch))) {
            seen.add(c);
            out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    focus() { doc.activeElement = this; }
  }

  const docListeners = new Map();
  const body = new El('body');
  const root = new El('html');
  root.appendChild(body);
  const doc = {
    body,
    documentElement: root,
    activeElement: null,
    createElement: (tag) => new El(tag),
    createTextNode: (text) => { const n = new El('#text'); n._text = String(text ?? ''); return n; },
    getElementById: (id) => root.querySelector(`#${id}`),
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      const type = typeof ev === 'string' ? ev : ev?.type;
      const event = { type, preventDefault() {}, stopPropagation() {}, ...(typeof ev === 'object' ? ev : {}) };
      for (const fn of [...(docListeners.get(type) || [])]) fn(event);
    },
  };
  return { El, doc };
}

function makeFakeClock(start = 10_000) {
  let now = start;
  let nextId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  return {
    now: () => now,
    intervals,
    timeouts,
    setInterval(fn, ms) {
      const id = nextId++;
      intervals.set(id, { fn, ms, nextAt: now + ms });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let soonest = null;
        for (const [id, it] of intervals) {
          if (it.nextAt <= target && (!soonest || it.nextAt < soonest.at)) {
            soonest = { kind: 'interval', id, at: it.nextAt, fn: it.fn, ms: it.ms };
          }
        }
        for (const [id, t] of timeouts) {
          if (t.at <= target && (!soonest || t.at < soonest.at)) {
            soonest = { kind: 'timeout', id, at: t.at, fn: t.fn };
          }
        }
        if (!soonest) break;
        now = soonest.at;
        if (soonest.kind === 'interval') {
          const entry = intervals.get(soonest.id);
          if (entry) {
            entry.nextAt = now + entry.ms;
            entry.fn();
          }
        } else {
          timeouts.delete(soonest.id);
          soonest.fn();
        }
      }
      now = target;
    },
  };
}

async function loadInVm(entryRel, { doc, clock, extraStubs = {}, windowSize = { width: 1280, height: 800 } } = {}) {
  const FakeDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now()])); }
    static now() { return clock.now(); }
  };
  const win = { innerWidth: windowSize.width, innerHeight: windowSize.height, document: doc };
  const context = vm.createContext({
    document: doc,
    window: win,
    Date: FakeDate,
    setInterval: clock.setInterval.bind(clock),
    clearInterval: clock.clearInterval.bind(clock),
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
    console,
    Map,
    Set,
    WeakMap,
    Promise,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    JSON,
    Error,
    Symbol,
  });
  const synthStubs = {};
  for (const [k, exportsObj] of Object.entries(extraStubs)) {
    const keys = Object.keys(exportsObj);
    const mod = new vm.SyntheticModule(keys, function () {
      for (const name of keys) this.setExport(name, exportsObj[name]);
    }, { context });
    await mod.link(() => { throw new Error('unexpected link'); });
    await mod.evaluate();
    synthStubs[k] = mod;
  }
  return loadVmGraph(entryRel, { context, extraStubs: synthStubs });
}

test('createPixelLoader 生成 9 个带 chevron --delay 的像素格，支持 drive/dots 变体', async () => {
  const { doc } = makeDom();
  const clock = makeFakeClock();
  const { namespace: loader } = await loadInVm('src/modules/ai/loader.js', { doc, clock });

  const drive = loader.createPixelLoader({ variant: 'drive' });
  assert.equal(drive.className, 'nb-pixel-loader');
  assert.equal(drive.dataset.variant, 'drive');
  assert.equal(drive.getAttribute('aria-hidden'), 'true');
  assert.equal(drive.children.length, 9);
  const delays = drive.children.map((c) => c.style.getPropertyValue('--delay'));
  assert.deepEqual(delays, [
    '90ms', '180ms', '270ms',
    '0ms', '90ms', '180ms',
    '90ms', '180ms', '270ms',
  ]);

  const dots = loader.createPixelLoader({ variant: 'dots' });
  assert.equal(dots.dataset.variant, 'dots');
  assert.equal(dots.children.length, 9);
});

test('formatElapsed 格式正确，startElapsedTimer 每 100ms 递增并在断连时自动停表', async () => {
  const { doc } = makeDom();
  const clock = makeFakeClock(50_000);
  const { namespace: loader } = await loadInVm('src/modules/ai/loader.js', { doc, clock });

  assert.equal(loader.formatElapsed(0), '0.0s');
  assert.equal(loader.formatElapsed(4200), '4.2s');
  assert.equal(loader.formatElapsed(59_999), '59.9s');
  assert.equal(loader.formatElapsed(60_000), '1m 00.0s');
  assert.equal(loader.formatElapsed(62_350), '1m 02.3s');
  assert.equal(loader.formatElapsed(-100), '0.0s');

  const span = doc.createElement('span');
  doc.body.appendChild(span);
  const stop = loader.startElapsedTimer(span, clock.now());
  assert.equal(span.textContent, '0.0s');
  assert.equal(clock.intervals.size, 1);

  clock.advance(1350);
  assert.equal(span.textContent, '1.3s');

  // 脱离文档后下一次 tick 自动清表
  span.remove();
  assert.equal(span.isConnected, false);
  clock.advance(200);
  assert.equal(clock.intervals.size, 0, '脱离文档后应自动清除 interval');
  assert.equal(span.textContent, '1.3s');

  // 手动 stop() 同样清理
  const span2 = doc.createElement('span');
  doc.body.appendChild(span2);
  const stop2 = loader.startElapsedTimer(span2, clock.now());
  assert.equal(clock.intervals.size, 1);
  stop2();
  assert.equal(clock.intervals.size, 0);
  stop();
});

test('markBubblePending 挂载像素加载器 + shimmer 文案 + 独立计时器，流式/清理时停表', async () => {
  const { doc } = makeDom();
  const clock = makeFakeClock(100_000);
  const msgs = doc.createElement('div');
  msgs.id = 'ai-messages';
  doc.body.appendChild(msgs);

  const msgDomStub = {
    aiBodyOf: (b) => b?.querySelector?.('.ai-body') || b,
    aiForceStickScroll: () => {},
    handleAiCodeAction: () => {},
    isAiPinned: () => true,
    setAiBody: (b, t) => { const body = b?.querySelector?.('.ai-body'); if (body) body.textContent = String(t ?? ''); },
  };
  const { namespace: stream } = await loadInVm('src/modules/ai/stream.js', {
    doc,
    clock,
    extraStubs: {
      'src/modules/core.js': {
        $: (sel) => doc.querySelector(sel),
        api: async () => ({}),
        copyText: async () => true,
        state: { sessions: new Map(), activeId: null, activeThreadId: 't1', aiThreads: [] },
        toast: () => {},
      },
      'src/modules/ai/bridge.js': {
        aiBridge: {
          aiStickScroll: () => {},
          ensureDefaultAiThread: () => {},
          ensureThreadContainer: (t) => t?.containerEl || msgs,
          appendToThreadView: (t, n) => (t?.containerEl || msgs).appendChild(n),
          renderModelSwitch: () => {},
          retryFailedMessage: () => {},
        },
      },
      'src/modules/ai/message-dom.js': msgDomStub,
      'src/modules/ai-agent-run.js': { syncComposerScopeCheck: () => {} },
      'src/modules/ai-links.js': { clearThreadLinks: () => {}, linkStateOf: () => null },
    },
  });

  const bubble = doc.createElement('div');
  bubble.className = 'ai-msg assistant';
  const body = doc.createElement('div');
  body.className = 'ai-body';
  bubble.appendChild(body);
  msgs.appendChild(bubble);

  stream.markBubblePending(bubble);
  const loaderEl = body.querySelector('.nb-pixel-loader');
  const labelEl = body.querySelector('.ai-pending-label');
  const timerEl = body.querySelector('.ai-pending-timer');
  assert.ok(loaderEl && loaderEl.dataset.variant === 'drive');
  assert.equal(loaderEl.children.length, 9);
  assert.ok(labelEl && labelEl.classList.contains('nb-shimmer-text'));
  assert.equal(labelEl.textContent, '正在思考…');
  assert.ok(timerEl);
  assert.equal(timerEl.textContent, '0.0s');

  clock.advance(500);
  assert.equal(timerEl.textContent, '0.5s');

  stream.markBubbleStreaming(bubble);
  assert.equal(clock.intervals.size, 0, '转入流式后必须停止全部等待定时器');
  assert.equal(body.querySelector('.nb-pixel-loader'), null);
  assert.equal(bubble.classList.contains('pending'), false);
  assert.equal(bubble.classList.contains('streaming'), true);

  // clearBubbleState 路径同样停表
  const bubble2 = doc.createElement('div');
  bubble2.className = 'ai-msg assistant';
  const body2 = doc.createElement('div');
  body2.className = 'ai-body';
  bubble2.appendChild(body2);
  msgs.appendChild(bubble2);
  stream.markBubblePending(bubble2);
  assert.ok(clock.intervals.size > 0);
  stream.clearBubbleState(bubble2);
  assert.equal(clock.intervals.size, 0, 'clearBubbleState 必须停止定时器');
});

test('live-steps 保留 .ai-live-steps-label 精确文案、独立走表，并在收口时停表且标记 .is-settled', async () => {
  const { doc } = makeDom();
  const clock = makeFakeClock(200_000);
  const msgs = doc.createElement('div');
  msgs.id = 'ai-messages';
  doc.body.appendChild(msgs);
  const anchor = doc.createElement('div');
  anchor.id = 'ai-confirm-anchor';
  doc.body.appendChild(anchor);

  const stubs = {
    'src/modules/core.js': {
      $: (sel) => doc.querySelector(sel),
      api: async () => ({}),
      copyText: async () => true,
      state: { activeThreadId: 't1', sessions: new Map() },
      toast: () => {},
    },
    'src/modules/ai/bridge.js': {
      aiBridge: {
        aiStickScroll: () => {},
        ensureDefaultAiThread: () => {},
        ensureThreadContainer: (t) => t?.containerEl || msgs,
        appendToThreadView: (t, n) => (t?.containerEl || msgs).appendChild(n),
        renderModelSwitch: () => {},
        retryFailedMessage: () => {},
      },
    },
    'src/modules/ai/message-dom.js': {
      aiBodyOf: (b) => b?.querySelector?.('.ai-body') || b,
      aiForceStickScroll: () => {},
      handleAiCodeAction: () => {},
      isAiPinned: () => true,
      setAiBody: () => {},
    },
  };
  const { namespace: liveMod } = await loadInVm('src/modules/ai/live-steps.js', { doc, clock, extraStubs: stubs });
  const { namespace: turnDom } = await loadInVm('src/modules/ai/turn-dom.js', { doc, clock, extraStubs: stubs });
  const { namespace: turnEnd } = await loadInVm('src/modules/ai/turn-end.js', { doc, clock, extraStubs: stubs });

  const thread = { id: 't1', containerEl: msgs, turnStartedAt: clock.now() };
  const token = turnDom.beginAiTurn(thread);
  thread.turnStartedAt = clock.now();

  const s1 = turnDom.createStepItem({ tool: 'exec', command: 'uptime', status: 'ok', durationMs: 120 });
  const s2 = turnDom.createStepItem({ tool: 'read_file', command: '/etc/hosts', status: 'ok', durationMs: 80 });
  liveMod.mountAgentStep(thread, s1);
  liveMod.mountAgentStep(thread, s2);

  const live = thread.liveStepsEl;
  assert.ok(live.querySelector('.ai-live-steps-dot .nb-pixel-loader'), 'dot 内嵌像素波前加载器');
  assert.equal(live.querySelector('.ai-live-steps-dot .nb-pixel-loader').dataset.variant, 'dots');
  const label = live.querySelector('.ai-live-steps-label');
  const timer = live.querySelector('.ai-live-steps-timer');
  assert.equal(label.textContent, '正在执行 · 已完成 2 步', '精确文案绝不混入计时');
  assert.equal(label.classList.contains('nb-shimmer-text'), true, '运行态启用扫光文字');
  assert.equal(timer.textContent, '0.0s');
  assert.equal(s1.classList.contains('ai-step-enter'), true, '实时挂载步骤带 fade-up 入场类');

  clock.advance(1200);
  assert.equal(timer.textContent, '1.2s', '独立计时器按 100ms 递增');
  assert.equal(label.textContent, '正在执行 · 已完成 2 步', '走表不污染 label 文案');

  // 待确认时撤掉扫光
  const fakeCtx = doc.createElement('div');
  fakeCtx.className = 'ai-confirm-context';
  anchor.replaceChildren(fakeCtx);
  anchor.classList.remove('hidden');
  anchor.__turn = token;
  liveMod.refreshLiveSteps(thread);
  assert.equal(live.dataset.awaiting, 'true');
  assert.equal(label.textContent, '待确认 · 已完成 2 步');
  assert.equal(label.classList.contains('nb-shimmer-text'), false, '待确认态关闭扫光');
  anchor.replaceChildren();
  anchor.classList.add('hidden');

  // 回合收口停表并挂 .is-settled
  turnEnd.endAiTurn(thread, token);
  assert.equal(clock.intervals.size, 0, 'endAiTurn 收口后 live-steps 计时器已清除');
  const foldHead = msgs.querySelector('.ai-turn-fold-head');
  assert.ok(foldHead && foldHead.classList.contains('is-settled'), '收口后折叠头带 .is-settled');
});

test('步骤行双图标槽（工具图标 + 箭头）与 settleCard 落定胶囊渲染', async () => {
  const { doc } = makeDom();
  const clock = makeFakeClock(300_000);
  const host = doc.createElement('div');
  const anchor = doc.createElement('div');
  anchor.id = 'ai-confirm-anchor';
  anchor.className = 'hidden';
  doc.body.append(host, anchor);

  const stubs = {
    'src/modules/core.js': {
      $: (sel) => doc.querySelector(sel),
      api: async () => ({}),
      copyText: async () => true,
      state: { activeThreadId: 't1' },
      toast: () => {},
    },
  };
  const { namespace: turnDom } = await loadInVm('src/modules/ai/turn-dom.js', { doc, clock, extraStubs: stubs });
  const { namespace: adapterMod } = await loadInVm('src/modules/ai-agent-ui/step-adapter.js', { doc, clock, extraStubs: stubs });

  // 历史步骤双图标槽且不带 .ai-step-enter
  const hist = turnDom.createStepItem({ tool: 'exec', command: 'ls', status: 'ok', durationMs: 50 });
  assert.ok(hist.querySelector('.ai-step-icon .ai-step-ico-tool'), '历史步骤含工具图标槽');
  assert.ok(hist.querySelector('.ai-step-icon .ai-step-ico-chev'), '历史步骤含交叉淡入箭头槽');
  assert.equal(hist.classList.contains('ai-step-enter'), false, '历史回放步骤不挂入场动画');

  // 实时步骤双图标槽 + .ai-step-enter + settleCard 落定胶囊
  const adapter = adapterMod.createAgentAdapter({
    mount: (node) => host.appendChild(node),
    isActive: () => true,
  });
  const s1 = { id: 'live-1', tool: 'exec', args: { cmd: 'systemctl status nginx' } };
  adapter.stepStart(s1);
  const liveStep = host.querySelector('.ai-step');
  assert.equal(liveStep.classList.contains('ai-step-enter'), true, '实时步骤挂 .ai-step-enter');
  assert.ok(liveStep.querySelector('.ai-step-icon .ai-step-ico-tool'), '实时步骤含工具图标槽');
  assert.ok(liveStep.querySelector('.ai-step-icon .ai-step-ico-chev'), '实时步骤含交叉淡入箭头槽');

  // 确认通过 -> 默认绿调 .nb-settled-pill（非 muted）
  const pOk = adapter.requestConfirm({ step: s1, tier: 'normal', cmd: s1.args.cmd });
  anchor.querySelector('.primary').dispatchEvent({ type: 'click' });
  await pOk;
  const doneOk = liveStep.querySelector('.ai-card-done');
  const pillOk = doneOk.querySelector('.nb-settled-pill');
  assert.ok(pillOk, 'settleCard 渲染 .nb-settled-pill');
  assert.equal(pillOk.classList.contains('muted'), false);
  assert.ok(pillOk.querySelector('.nb-settled-pill-ico'), '含状态圆徽');
  assert.equal(doneOk.textContent, '已确认执行', '保留 .ai-card-done.textContent 精确契约');

  // 跳过 -> muted 变体
  const s2 = { id: 'live-2', tool: 'exec', args: { cmd: 'rm -rf /tmp/x' } };
  adapter.stepStart(s2);
  const pSkip = adapter.requestConfirm({ step: s2, tier: 'danger', cmd: s2.args.cmd });
  anchor.querySelector('.ghost').dispatchEvent({ type: 'click' });
  await pSkip;
  const step2El = host.querySelectorAll('.ai-step')[1];
  const pillMuted = step2El.querySelector('.nb-settled-pill');
  assert.ok(pillMuted && pillMuted.classList.contains('muted'), '跳过时落定胶囊带 .muted');
  assert.equal(step2El.querySelector('.ai-card-done').textContent, '已跳过');
});

test('diff-chips 聚合多文件 edit_file、渲染芯片并管理全局单例预览 Portal（悬停/聚焦/Esc/钳制）', async () => {
  const { doc } = makeDom();
  const clock = makeFakeClock(400_000);
  const container = doc.createElement('div');
  const anchor = doc.createElement('div');
  anchor.id = 'ai-confirm-anchor';
  doc.body.append(container, anchor);

  const stubs = {
    'src/modules/core.js': {
      $: (sel) => doc.querySelector(sel),
      api: async () => ({}),
      copyText: async () => true,
      state: { activeThreadId: 't1' },
      toast: () => {},
    },
  };
  const { namespace: chips } = await loadInVm('src/modules/ai/diff-chips.js', {
    doc,
    clock,
    windowSize: { width: 420, height: 320 },
  });
  const { namespace: adapterMod } = await loadInVm('src/modules/ai-agent-ui/step-adapter.js', {
    doc,
    clock,
    extraStubs: stubs,
  });

  // 1) step-adapter 经 requestDiffConfirm -> stepWritten 在步骤节点上写入 __diffSummary
  const mounted = [];
  const adapter = adapterMod.createAgentAdapter({
    mount: (node) => { container.appendChild(node); mounted.push(node); },
    isActive: () => true,
  });
  const e1 = { id: 'ed-1', tool: 'edit_file', args: { path: '/etc/nginx/nginx.conf' } };
  adapter.stepStart(e1);
  const p1 = adapter.requestDiffConfirm({
    step: e1,
    path: '/etc/nginx/nginx.conf',
    backup: '/etc/nginx/nginx.conf.bak',
    mode: '0644',
    diff: [
      { kind: 'del', ln: 10, text: 'worker_connections 1024;' },
      { kind: 'add', ln: 10, text: 'worker_connections 4096;' },
      { kind: 'add', ln: 11, text: 'multi_accept on;' },
    ],
  });
  anchor.querySelector('.primary').dispatchEvent({ type: 'click' });
  await p1;
  adapter.stepWritten(e1, {
    status: 'done',
    path: '/etc/nginx/nginx.conf',
    backup: '/etc/nginx/nginx.conf.bak',
    writtenSha: 'a'.repeat(64),
  });
  assert.ok(mounted[0].__diffSummary, 'stepWritten 应在步骤元素上挂载 __diffSummary');
  assert.equal(mounted[0].__diffSummary.add, 2);
  assert.equal(mounted[0].__diffSummary.del, 1);

  // 同文件第二次修改 + 第二个文件聚合
  const e2 = { id: 'ed-2', tool: 'edit_file', args: { path: '/etc/nginx/nginx.conf' } };
  adapter.stepStart(e2);
  adapter.stepEnd(e2, {
    status: 'done',
    path: '/etc/nginx/nginx.conf',
    diff: [{ kind: 'add', ln: 20, text: 'keepalive_timeout 30;' }],
  });
  const e3 = { id: 'ed-3', tool: 'edit_file', args: { path: '/etc/redis/redis.conf' } };
  adapter.stepStart(e3);
  adapter.stepEnd(e3, {
    status: 'done',
    path: '/etc/redis/redis.conf',
    diff: [{ kind: 'del', ln: 5, text: 'port 6379' }, { kind: 'add', ln: 5, text: 'port 6380' }],
  });

  const bar = chips.renderTurnDiffChips(container, { nodes: mounted });
  assert.ok(bar && bar.classList.contains('ai-diff-chips'));
  const chipBtns = bar.querySelectorAll('.ai-diff-chip');
  assert.equal(chipBtns.length, 2, '同路径修改聚合为 1 枚芯片，共 2 个文件');
  assert.equal(chipBtns[0].querySelector('.ai-diff-chip-name').textContent, 'nginx.conf');
  assert.equal(chipBtns[0].querySelector('.ai-diff-chip-add').textContent, '+3');
  assert.equal(chipBtns[0].querySelector('.ai-diff-chip-del').textContent, '−1');
  assert.equal(chipBtns[0].style.getPropertyValue('--i'), '0');
  assert.equal(chipBtns[1].querySelector('.ai-diff-chip-name').textContent, 'redis.conf');
  assert.equal(chipBtns[1].style.getPropertyValue('--i'), '1');

  // 2) 靠近视口右缘/底缘时悬停：先经过 180ms 意图停顿防划过误弹，满 180ms 后打开 Portal 并校验钳制与上翻面
  chipBtns[0]._rect = { left: 300, top: 260, right: 410, bottom: 282, width: 110, height: 22 };
  chipBtns[0].dispatchEvent({ type: 'mouseenter' });
  clock.advance(100);
  assert.equal(doc.getElementById('ai-diff-preview-pop'), null, '未满 180ms 意图停顿前不误弹预览');
  clock.advance(80);
  const pop = doc.getElementById('ai-diff-preview-pop');
  assert.ok(pop && pop.parentNode === doc.body, '预览 Portal 挂载在 document.body');
  assert.equal(pop.classList.contains('hidden'), false);
  assert.equal(chipBtns[0].getAttribute('aria-expanded'), 'true');
  assert.equal(pop.dataset.placement, 'top', '底部空间不足时自动翻至上方');
  assert.ok(parseInt(pop.style.left, 10) >= 8, '左缘安全钳制');
  assert.ok(parseInt(pop.style.left, 10) + pop.offsetWidth <= 420 - 8, '右缘不越出视口');

  // 3) 鼠标离开芯片进入 Portal 时取消关闭（安全悬停桥）
  chipBtns[0].dispatchEvent({ type: 'mouseleave' });
  pop.dispatchEvent({ type: 'mouseenter' });
  clock.advance(300);
  assert.equal(pop.classList.contains('hidden'), false, '悬停在 Portal 内时保持打开');

  // 4) 离开 Portal 延迟后自动关闭
  pop.dispatchEvent({ type: 'mouseleave' });
  clock.advance(200);
  assert.equal(pop.classList.contains('hidden'), true);
  assert.equal(chipBtns[0].getAttribute('aria-expanded'), 'false');

  // 5) 键盘 focus 打开 + Escape 立即关闭，且全局单例不重复创建
  chipBtns[1].dispatchEvent({ type: 'focus' });
  assert.equal(pop.classList.contains('hidden'), false);
  assert.equal(doc.body.querySelectorAll('#ai-diff-preview-pop').length, 1, '全局唯一单例');
  chipBtns[1].dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(pop.classList.contains('hidden'), true);
  assert.equal(chipBtns[1].getAttribute('aria-expanded'), 'false');
});
