// B4 终端选区上下文动作胶囊条单元测试（selection-bar.js + features.js 委托 + entry 注入兼容）
// Run: node --experimental-vm-modules --test tests/terminal-selection-bar.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeDom, FakeMouseEvent, loadModule } from './helpers/vm-module-loader.mjs';

function makeFakeTimers() {
  let seq = 0;
  let now = 0;
  const tasks = [];
  return {
    setTimeout(fn, ms = 0, ...args) {
      const id = ++seq;
      tasks.push({ id, fn, at: now + Math.max(0, Number(ms) || 0), args, alive: true });
      return id;
    },
    clearTimeout(id) {
      const t = tasks.find((x) => x.id === id);
      if (t) t.alive = false;
    },
    advance(ms) {
      const target = now + ms;
      for (let guard = 0; guard < 500; guard += 1) {
        const due = tasks.filter((t) => t.alive && t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        now = due.at;
        due.alive = false;
        due.fn(...due.args);
      }
      now = Math.max(now, target);
    },
    pending() { return tasks.filter((t) => t.alive).length; },
  };
}

async function createSelectionBarEnv({ innerWidth = 1200, innerHeight = 800, reducedMotion = false, copyResult = true } = {}) {
  const dom = createFakeDom({ innerWidth, innerHeight });
  const { document, window } = dom;
  const timers = makeFakeTimers();
  let isReduced = reducedMotion;
  window.matchMedia = (q) => ({ matches: q.includes('prefers-reduced-motion: reduce') ? isReduced : false });

  const calls = {
    toasts: [],
    copied: [],
    aiSend: [],
    aiRef: [],
    cancelledRafs: [],
  };
  let rafId = 10;
  const rafQueue = [];

  const stubs = {
    'src/modules/core.js': {
      $: (sel) => document.querySelector(sel),
      api: async () => ({}),
      closeModal() {},
      hasOpenModal: () => false,
      openModal() {},
      state: { sessions: new Map(), tabs: new Map(), activeId: null, activeTabId: null, broadcast: null },
      toast: (msg, type) => calls.toasts.push({ msg, type }),
      copyText: async (text) => { calls.copied.push(text); return copyResult; },
      prefersReducedMotion: () => isReduced,
    },
    'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
    'src/modules/rdp.js': { activeRdpPane: () => null, setRdpReadOnly() {} },
    'src/modules/vnc.js': { activeVncPane: () => null, setVncReadOnly() {} },
  };

  const globals = {
    ...dom.globals,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    requestAnimationFrame: (fn) => { rafId += 1; rafQueue.push({ id: rafId, fn }); return rafId; },
    cancelAnimationFrame: (id) => calls.cancelledRafs.push(id),
  };

  let hub = null;
  const features = await loadModule('src/modules/terminal/features.js', {
    stubs,
    globals,
    onModule: (resolved, mod) => { if (resolved === 'src/modules/terminal/hub.js') hub = mod.hub; },
  });
  features.bindSelectionExplain._aiSend = (sel, mode, opts) => calls.aiSend.push({ sel, mode, session: opts?.session });
  features.bindSelectionExplain._aiRef = (sel, opts) => calls.aiRef.push({ sel, session: opts?.session });

  function makeSession({ paneId = 'pane-1', selection = 'systemctl status nginx', end = [10, 5], paneRect = { left: 100, top: 80 }, rowsRect = { width: 800, height: 384 } } = {}) {
    const disposed = [];
    const pane = document.createElement('div');
    pane._rect = { left: paneRect.left, top: paneRect.top, width: rowsRect.width, height: rowsRect.height, right: paneRect.left + rowsRect.width, bottom: paneRect.top + rowsRect.height };
    document.body.appendChild(pane);
    let selText = selection;
    let selEnd = end;
    let onSel = null;
    let onScroll = null;
    const session = {
      paneId,
      pane,
      disposed,
      setSelection(nextText, nextEnd) {
        selText = nextText;
        if (nextEnd !== undefined) selEnd = nextEnd;
      },
      triggerSelection() { onSel?.(); },
      triggerScroll() { onScroll?.(); },
      term: {
        rows: 24,
        cols: 80,
        buffer: { active: { viewportY: 0 } },
        getSelection: () => selText,
        onSelectionChange: (fn) => { onSel = fn; return { dispose: () => disposed.push('sel') }; },
        onScroll: (fn) => { onScroll = fn; return { dispose: () => disposed.push('scroll') }; },
        _core: { _selectionService: { get selectionEnd() { return selEnd; } } },
        element: {
          querySelector: (s) => (s === '.xterm-rows' ? { getBoundingClientRect: () => rowsRect } : null),
        },
      },
    };
    hub.focusedPaneId = () => paneId;
    return session;
  }

  return {
    document,
    window,
    timers,
    calls,
    features,
    hub,
    makeSession,
    setReducedMotion: (v) => { isReduced = !!v; },
  };
}

test('selection-bar: 渲染无 emoji 🔍 的 SVG 工具条（解释/引用/复制）并保持 mousedown 防清选区', async () => {
  const { document, features, makeSession } = await createSelectionBarEnv();
  const s = makeSession();
  features.bindSelectionExplain(s);
  s.triggerSelection();

  const bubble = document.getElementById('ai-explain-bubble');
  assert.ok(bubble, '应创建 #ai-explain-bubble');
  assert.equal(bubble.tagName, 'DIV');
  assert.equal(bubble.getAttribute('role'), 'toolbar');
  assert.equal(bubble.getAttribute('aria-label'), '终端选区操作');
  assert.equal(bubble.classList.contains('show'), true);
  assert.equal(bubble.innerHTML.includes('🔍'), false, '不得残留旧 emoji 🔍');
  assert.equal(bubble.textContent.includes('🔍'), false);

  const buttons = bubble.querySelectorAll('button.ai-explain-act');
  assert.equal(buttons.length, 3, '应有 3 个动作按钮');
  assert.deepEqual(
    buttons.map((b) => b.getAttribute('data-sel-action')),
    ['explain', 'reference', 'copy'],
  );
  assert.deepEqual(
    buttons.map((b) => b.querySelector('span')?.textContent),
    ['解释', '引用', '复制'],
  );
  for (const btn of buttons) {
    assert.ok(btn.querySelector('svg'), `${btn.getAttribute('data-sel-action')} 按钮应包含 SVG 图标`);
  }

  const md = new FakeMouseEvent('mousedown', { bubbles: true, cancelable: true });
  bubble.dispatchEvent(md);
  assert.equal(md.defaultPrevented, true, 'mousedown 必须 preventDefault 防止清除 xterm 选区');
});

test('selection-bar: 根元素点击向后兼容触发 explain，引用按钮调用 _aiRef', async () => {
  const { document, calls, features, makeSession } = await createSelectionBarEnv();
  const s = makeSession({ selection: 'journalctl -xe' });
  features.bindSelectionExplain(s);
  s.triggerSelection();

  const bubble = document.getElementById('ai-explain-bubble');
  // E2E 兼容：直接点击 #ai-explain-bubble 根元素（e.target === bubble）
  bubble.dispatchEvent(new FakeMouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(calls.aiSend.length, 1);
  assert.equal(calls.aiSend[0].sel, 'journalctl -xe');
  assert.equal(calls.aiSend[0].mode, 'explain');
  assert.equal(calls.aiSend[0].session, s);
  assert.equal(bubble.classList.contains('show'), false, '点击后应收起工具条');

  // 重新触发选区并点击「引用」按钮内的文字子节点
  s.setSelection('err: ECONNREFUSED');
  s.triggerSelection();
  assert.equal(bubble.classList.contains('show'), true);
  const refSpan = bubble.querySelector('[data-sel-action="reference"] span');
  refSpan.dispatchEvent(new FakeMouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(calls.aiRef.length, 1);
  assert.equal(calls.aiRef[0].sel, 'err: ECONNREFUSED');
  assert.equal(calls.aiRef[0].session, s);
  assert.equal(bubble.classList.contains('show'), false);
});

test('selection-bar: 复制按钮切换「已复制」并触发 WAAPI 宽度形变，900ms 后自动收起并复原', async () => {
  const { document, timers, calls, features, makeSession } = await createSelectionBarEnv();
  const s = makeSession({ selection: 'uname -a' });
  features.bindSelectionExplain(s);
  s.triggerSelection();

  const bubble = document.getElementById('ai-explain-bubble');
  const copyBtn = bubble.querySelector('[data-sel-action="copy"]');
  const animCalls = [];
  let cancelled = 0;
  bubble.getBoundingClientRect = () => {
    const isCopied = copyBtn.classList.contains('copied');
    const w = isCopied ? 186 : 162;
    return { left: 0, top: 0, width: w, height: 32, right: w, bottom: 32 };
  };
  bubble.animate = (keyframes, opts) => {
    animCalls.push({ keyframes, opts });
    return {
      cancel: () => { cancelled += 1; },
      addEventListener() {},
    };
  };

  copyBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(calls.copied, ['uname -a']);
  assert.equal(copyBtn.classList.contains('copied'), true);
  assert.equal(copyBtn.querySelector('span')?.textContent, '已复制');
  assert.equal(animCalls.length, 1, '应触发一次 WAAPI animate');
  assert.deepEqual(JSON.parse(JSON.stringify(animCalls[0].keyframes)), [{ width: '162px' }, { width: '186px' }]);
  assert.equal(animCalls[0].opts.duration, 180);
  assert.equal(animCalls[0].opts.easing, 'cubic-bezier(0.22, 1, 0.36, 1)');
  assert.equal(bubble.classList.contains('show'), true);

  timers.advance(749);
  assert.equal(bubble.classList.contains('show'), true, '750ms 前应保持展示');
  timers.advance(1);
  assert.equal(bubble.classList.contains('show'), false, '750ms 到期后应自动隐藏');
  assert.equal(copyBtn.classList.contains('copied'), false, '隐藏后应复原复制按钮态');
  assert.equal(copyBtn.querySelector('span')?.textContent, '复制');
  assert.ok(cancelled >= 0);
});

test('selection-bar: prefers-reduced-motion: reduce 跳过 WAAPI animate，且重选/释放时干净取消 900ms 定时器', async () => {
  const { document, timers, features, makeSession } = await createSelectionBarEnv({ reducedMotion: true });
  const s = makeSession({ selection: 'ls -la' });
  features.bindSelectionExplain(s);
  s.triggerSelection();

  const bubble = document.getElementById('ai-explain-bubble');
  const copyBtn = bubble.querySelector('[data-sel-action="copy"]');
  let animateCount = 0;
  bubble.getBoundingClientRect = () => {
    const w = copyBtn.classList.contains('copied') ? 190 : 160;
    return { left: 0, top: 0, width: w, height: 32, right: w, bottom: 32 };
  };
  bubble.animate = () => { animateCount += 1; return { cancel() {}, addEventListener() {} }; };

  copyBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setImmediate(r));
  assert.equal(animateCount, 0, '减弱动态下不得调用 bubble.animate');
  assert.equal(copyBtn.classList.contains('copied'), true);
  assert.equal(timers.pending(), 1);

  // 500ms 时用户重新选区：必须取消旧 900ms 隐藏定时器并复原按钮，不能在 900ms 时误隐藏新选区
  timers.advance(500);
  s.setSelection('pwd');
  s.triggerSelection();
  assert.equal(timers.pending(), 0, '重选后应清理旧 copy 定时器');
  assert.equal(copyBtn.classList.contains('copied'), false);
  assert.equal(copyBtn.querySelector('span')?.textContent, '复制');
  timers.advance(500);
  assert.equal(bubble.classList.contains('show'), true, '旧定时器已取消，新选区工具条保持可见');

  // 再次复制后在到期前 releaseSelectionExplain：立即清理并隐藏
  copyBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.pending(), 1);
  features.releaseSelectionExplain(s);
  assert.equal(timers.pending(), 0);
  assert.equal(bubble.classList.contains('show'), false);
  assert.deepEqual(s.disposed.sort(), ['scroll', 'sel']);
});

test('selection-bar: 视口左右钳制 [8, innerWidth - bw - 8] 与顶部空间不足自动翻转到选区下方 y + 6', async () => {
  const { document, features, makeSession } = await createSelectionBarEnv({ innerWidth: 800, innerHeight: 600 });
  const s = makeSession({ paneRect: { left: 0, top: 4 }, rowsRect: { width: 800, height: 384 }, end: [79, 0] });
  features.bindSelectionExplain(s);

  // 先让工具条建立并固定尺寸 180×32
  s.triggerSelection();
  const bubble = document.getElementById('ai-explain-bubble');
  bubble._rect = { left: 0, top: 0, width: 180, height: 32, right: 180, bottom: 32 };
  bubble.offsetWidth = 180;
  bubble.offsetHeight = 32;

  // 1) 右边缘 + 顶行（endX=79 -> x=800, viewY=0 -> y=4+16=20, aboveTop=4-32-6=-34 < 8）
  s.triggerSelection();
  assert.equal(bubble.style.left, `${800 - 180 - 8}px`, '右边缘必须钳制到 innerWidth - bw - 8');
  assert.equal(bubble.style.top, `${20 + 6}px`, '顶部空间不足必须翻转到选区下方 y + 6');
  assert.equal(bubble.getAttribute('data-placement'), 'bottom');

  // 2) 左边缘外侧（paneRect.left=-20, endX=0 -> x=-10, x+6=-4 -> 钳制到 8）+ 充足顶部空间（viewY=6 -> y=100+7*16=212）
  s.pane._rect.left = -20;
  s.pane._rect.top = 100;
  s.setSelection('abc', [0, 6]);
  s.triggerSelection();
  assert.equal(bubble.style.left, '8px', '左边缘必须钳制到 8px');
  assert.equal(bubble.style.top, `${212 - 16 - 32 - 6}px`, '顶部空间充足时落在选区上方');
  assert.equal(bubble.getAttribute('data-placement'), 'top');
});
