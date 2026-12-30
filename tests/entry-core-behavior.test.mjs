import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/entry-core-behavior-cases-extra.mjs';
import * as H from './helpers/entry-core-behavior-env.mjs';
const { fakeTimers, plain, rect, appendEl, makeCoreEnv, makeAiRefEnv, chipByEl, makeEntryStubs, makeEntryEnv } = H;

test('core.api: IPC 信封解包、错误归一、只读会话写拦截与指纹标记解析', async () => {
  const env = await makeCoreEnv();
  const { mod, calls, window, setInvoke } = env;

  // ok:true 原样返回 data（含 falsy）
  setInvoke(async () => ({ ok: true, data: { a: 1 } }));
  assert.deepEqual(await mod.api('settings:get'), { a: 1 });
  for (const data of [0, false, null, undefined, '']) {
    setInvoke(async () => ({ ok: true, data }));
    assert.equal(await mod.api('echo', data), data);
  }
  assert.deepEqual(calls.invoke[0], { channel: 'settings:get', payload: undefined });
  assert.deepEqual(calls.invoke[1], { channel: 'echo', payload: 0 });

  // ok:false 用后端 error；缺省用 channel 兜底
  setInvoke(async () => ({ ok: false, error: '无法读取配置' }));
  await assert.rejects(() => mod.api('settings:get'), /无法读取配置/);
  setInvoke(async () => ({ ok: false }));
  await assert.rejects(() => mod.api('hosts:list'), /hosts:list 调用失败/);
  setInvoke(async () => null);
  await assert.rejects(() => mod.api('hosts:list'), /hosts:list 调用失败/);
  setInvoke(async () => ({}));
  await assert.rejects(() => mod.api('hosts:delete'), /hosts:delete 调用失败/);

  // ssh:write 只读会话拦截（不发 IPC）
  mod.state.sessions.set('s-ro', { sessionId: 's-ro', readOnly: true });
  const before = calls.invoke.length;
  await assert.rejects(() => mod.api('ssh:write', { sessionId: 's-ro', data: 'ls\n' }), /会话处于只读模式/);
  assert.equal(calls.invoke.length, before);
  // 可写/未知会话正常发
  setInvoke(async () => ({ ok: true, data: null }));
  await assert.rejects(() => mod.api('ssh:write', { sessionId: 's-ro', data: 'ls\n' }), /会话处于只读模式/);
  assert.equal(calls.invoke.length, before); // still blocked
  mod.state.sessions.set('s-rw', { sessionId: 's-rw', readOnly: false });
  await mod.api('ssh:write', { sessionId: 's-rw', data: 'ls\n' });
  assert.equal(calls.invoke.length, before + 1);
  assert.deepEqual(calls.invoke.at(-1), { channel: 'ssh:write', payload: { sessionId: 's-rw', data: 'ls\n' } });

  // 指纹变更标记解析/剥离
  const raw = '[NB-FP 10.0.0.1:22|SHA256:old|SHA256:new] 主机指纹已变更，请确认';
  assert.deepEqual(plain(mod.parseFpError(raw)), {
    key: '10.0.0.1:22',
    stored: 'SHA256:old',
    current: 'SHA256:new',
    clean: '主机指纹已变更，请确认',
  });
  assert.equal(mod.parseFpError('普通连接超时'), null);
  assert.equal(mod.parseFpError(''), null);
  assert.equal(mod.stripFpMark('跳板 X 失败: ' + raw), '跳板 X 失败:  主机指纹已变更，请确认');
  assert.equal(mod.stripFpMark('没有标记'), '没有标记');
  // window.nebula.invoke 抛出的底层异常直接冒泡
  setInvoke(async () => { throw new Error('IPC 断开'); });
  await assert.rejects(() => mod.api('app:info'), /IPC 断开/);
});

test('core.toast: 分级生命周期(success 4s / warn 5.5s / error 7s / action 10s)/悬停暂停/倒计时/失败回显', async () => {
  const env = await makeCoreEnv();
  const { mod, timers, toasts, document } = env;

  // 基础生命周期（success 默认 4s）
  mod.toast('已保存', 'success');
  assert.equal(toasts.children.length, 1);
  const first = toasts.children[0];
  assert.equal(first.className, 'toast success');
  assert.equal(first.children.length, 2);
  assert.match(first.children[0].innerHTML, /data-icon="checkCircle"/);
  assert.equal(first.children[1].textContent, '已保存');
  assert.equal(first.children[1].className, 'toast-body');
  timers.advance(3999);
  assert.equal(toasts.children.length, 1);
  timers.advance(1);
  assert.equal(toasts.children.length, 0);

  // error 默认 7s，且 pointerenter 暂停自动关闭、pointerleave 续跑
  mod.toast('连接失败', 'error');
  const errEl = toasts.children.at(-1);
  timers.advance(3000);
  errEl.dispatchEvent(new env.window.Event('pointerenter'));
  assert.equal(errEl.dataset.paused, 'true');
  timers.advance(10000);
  assert.ok(toasts.children.includes(errEl), '悬停期间 Toast 不得自动关闭');
  errEl.dispatchEvent(new env.window.Event('pointerleave'));
  assert.equal(errEl.dataset.paused, undefined);
  timers.advance(799);
  assert.ok(toasts.children.includes(errEl), '移开后至少保留 800ms 宽容');
  timers.run();
  assert.equal(toasts.children.includes(errEl), false);

  // 未知类型回落到 info 图标；error/warn 各自图标
  for (const [type, ic] of [['error', 'xCircle'], ['warn', 'alert'], ['', 'info'], ['wat', 'info']]) {
    mod.toast('x' + type, type);
    const el = toasts.children.at(-1);
    assert.equal(el.className, type ? 'toast ' + type : 'toast');
    assert.match(el.children[0].innerHTML, new RegExp(`data-icon="${ic}"`));
  }
  timers.run();

  // 带按钮默认 10s，不点超时自动移除
  let ran = 0;
  mod.toast('文件已写入', 'success', { action: { label: '打开文件夹', run: () => { ran += 1; } } });
  const el = toasts.children.at(-1);
  const btn = el.children.find((c) => c.className === 'toast-action');
  assert.ok(btn);
  assert.equal(btn.textContent, '打开文件夹');
  assert.equal(btn.type, 'button');
  timers.advance(9999);
  assert.ok(toasts.children.includes(el));
  timers.advance(1);
  assert.equal(toasts.children.includes(el), false);
  assert.equal(ran, 0);

  // 点击 action：立即关闭、执行回调；回调抛错转 error toast
  mod.toast('操作失败', 'error', { action: { label: '重试', run: async () => { throw new Error('磁盘已满'); } } });
  const el2 = toasts.children.at(-1);
  el2.children.find((c) => c.className === 'toast-action').click();
  assert.equal(toasts.children.includes(el2), false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const errToast = toasts.children.at(-1);
  assert.equal(errToast.className, 'toast error');
  assert.equal(errToast.children[1].textContent, '磁盘已满');
  timers.run();

  // countdown：初始 10s → 每秒递减 → 归零自动移除；duration 自定义 4s 从 4s 开始
  mod.toast('已删除 1 项', 'info', { action: { label: '撤销', run: () => {} }, countdown: true });
  const cd = toasts.children.at(-1);
  const count = cd.children.find((c) => c.className === 'toast-count');
  assert.equal(count.textContent, '10s');
  timers.advance(1000);
  assert.equal(count.textContent, '9s');
  timers.advance(8000);
  assert.equal(count.textContent, '1s');
  assert.ok(toasts.children.includes(cd));
  timers.advance(1000);
  assert.equal(toasts.children.includes(cd), false);

  mod.toast('短窗口', 'warn', { action: { label: '撤销', run: () => {} }, countdown: true, duration: 4000 });
  const cd2 = toasts.children.at(-1);
  assert.equal(cd2.children.find((c) => c.className === 'toast-count').textContent, '4s');
  assert.ok(cd2.children.some((c) => c.className === 'toast-action'));
  timers.advance(4000);
  assert.equal(toasts.children.includes(cd2), false);

  // 无 label 或 run 非函数时不渲染按钮
  mod.toast('无按钮', 'info', { action: { label: '', run: () => {} } });
  assert.equal(toasts.children.at(-1).children.length, 2);
  mod.toast('无按钮2', 'info', { action: { label: '看', run: 'x' } });
  assert.equal(toasts.children.at(-1).children.length, 2);
  assert.equal(document.querySelector('#toasts'), toasts);
});

test('core.bindHelpTips: 悬停意图停顿(320ms)/热态即时/聚焦展示/视口翻转夹取/移出遮挡裁剪Esc收起', async () => {
  const env = await makeCoreEnv();
  const { mod, timers, document, window } = env;
  mod.bindHelpTips();
  // 幂等：重复调用不重复建节点/重复绑监听
  mod.bindHelpTips();
  const tips = document.querySelectorAll('#nb-tooltip');
  assert.equal(tips.length, 1);
  const tip = tips[0];
  assert.equal(tip.getAttribute('role'), 'tooltip');
  const tooltip = document.getElementById('nb-tooltip');
  tooltip.offsetWidth = 180;
  tooltip.offsetHeight = 40;

  const wrapper = appendEl(document.body, 'div', { id: 'wrap' });
  rect(wrapper, 0, 0, 1280, 800);
  const trigger = appendEl(wrapper, 'button', { cls: 'nb-help-tip', id: 'tip-t', dataset: { helpTip: '说明文本' } });
  rect(trigger, 100, 100, 120, 24);
  const hit = () => trigger;
  document.elementFromPoint = hit;

  const fire = (type, target, extra = {}) => {
    const ev = new window.Event(type, { bubbles: true, cancelable: true });
    Object.assign(ev, { target, relatedTarget: null }, extra);
    document.dispatchEvent(ev);
  };
  const child = appendEl(trigger, 'span', { text: '子节点' });
  window.dispatchEvent(new window.Event('resize'));

  // 首次悬停：未满 320ms 离开不闪烁；满 320ms 展示于下方居中 (100 + 60 - 90 = 70, top 124+6=130)
  fire('pointerover', trigger);
  timers.advance(200);
  assert.equal(tip.classList.contains('show'), false, '未满 320ms 意图停顿前不误弹');
  fire('pointerout', trigger, { relatedTarget: document.body });
  timers.advance(200);
  assert.equal(tip.classList.contains('show'), false, '提前移出后已取消挂起定时器');

  fire('pointerover', trigger);
  timers.advance(320);
  assert.equal(tip.textContent, '说明文本');
  assert.equal(tip.classList.contains('show'), true);
  assert.equal(tip.style.left, '70px');
  assert.equal(tip.style.top, '130px');

  // 在触发器内部移动（relatedTarget 仍在触发器内）不闪烁
  fire('pointerout', trigger, { relatedTarget: child });
  assert.equal(tip.classList.contains('show'), true);
  fire('pointerover', child, { relatedTarget: trigger });
  assert.equal(tip.classList.contains('show'), true);
  // 移出触发器 → 隐藏（进入 500ms 热态窗口，随后立即悬停相邻提示无需再等 320ms）
  fire('pointerout', trigger, { relatedTarget: document.body });
  assert.equal(tip.classList.contains('show'), false);

  // 聚焦展示 / 失焦隐藏（键盘聚焦恒为 0ms 即时响应）
  fire('focusin', trigger);
  assert.equal(tip.classList.contains('show'), true);
  fire('focusout', trigger);
  assert.equal(tip.classList.contains('show'), false);

  // 底部翻转 + 右侧夹取：rect left 1200 width 60 center 1230, tw180 → 1140 夹到 1092；bottom 784 下方放不下翻到上方 714
  rect(trigger, 1200, 760, 60, 24);
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), true);
  assert.equal(tip.style.left, '1092px');
  assert.equal(tip.style.top, '714px');

  // 上下都放不下：tiny 视口 1280x100，rect top 30 bottom 54，below 60+40>92，above -16<8 → 夹在 92-40=52
  window.innerHeight = 100;
  rect(trigger, 100, 30, 120, 24);
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), true);
  assert.equal(tip.style.top, '52px');
  window.innerHeight = 800;

  // 被 overflow 祖先裁剪：trigger 超出 wrap 右边界 → 不显示
  wrapper.style.overflowY = 'auto';
  rect(wrapper, 0, 0, 100, 100);
  rect(trigger, 120, 50, 40, 20);
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), false);
  // 回到可见区后恢复
  rect(wrapper, 0, 0, 1280, 800);
  rect(trigger, 100, 100, 120, 24);
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), true);

  // 被 sticky 层遮挡（elementFromPoint 命中别的节点）→ 隐藏
  const cover = appendEl(wrapper, 'div', { id: 'cover' });
  document.elementFromPoint = () => cover;
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), false);
  document.elementFromPoint = hit;
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), true);

  // 滚出视口 / 零尺寸 / 无文案 / 已从 DOM 移除
  rect(trigger, 100, -30, 120, 24);
  document.dispatchEvent(new window.Event('scroll'));
  assert.equal(tip.classList.contains('show'), false);
  rect(trigger, 100, 100, 0, 24);
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), false);
  rect(trigger, 100, 100, 120, 24);
  trigger.dataset.helpTip = '';
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), false);
  trigger.dataset.helpTip = '说明文本';
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), true);
  // Esc 收起
  const esc = new window.Event('keydown', { bubbles: true });
  esc.key = 'Escape';
  document.dispatchEvent(esc);
  assert.equal(tip.classList.contains('show'), false);
  // 再次显示后点外部（pointerdown）收起
  rect(trigger, 100, 100, 120, 24);
  fire('pointerover', trigger);
  assert.equal(tip.classList.contains('show'), true);
  fire('pointerdown', wrapper);
  assert.equal(tip.classList.contains('show'), false);
});

test('core.state: 多窗格/标签状态代理读写落到活动标签，AI 线程访问器同步', async () => {
  const env = await makeCoreEnv();
  const { mod } = env;
  const { state } = mod;

  // 无活动标签：空默认值，setter 不抛
  assert.equal(mod.activeTab(), null);
  assert.equal(state.layout, null);
  assert.equal(state.zoomPaneId, null);
  assert.equal(state.activePaneId, null);
  assert.notEqual(state.panes, state.panes); // 每次新建空 Map
  state.layout = { type: 'leaf', id: 'x' };
  state.zoomPaneId = 'p';
  state.activePaneId = 'p';
  assert.equal(state.zoomPaneId, null);

  const layout1 = { type: 'split', first: { type: 'leaf', id: 'p1' }, second: { type: 'leaf', id: 'p2' } };
  const panes1 = new Map([['p1', { id: 'p1', kind: 'term' }], ['p2', { id: 'p2', kind: 'file' }]]);
  const tab1 = { id: 't1', layout: layout1, panes: panes1, zoomPaneId: null, activePaneId: 'p1', sessionId: 's1' };
  const tab2 = { id: 't2', layout: { type: 'leaf', id: 'p9' }, panes: new Map([['p9', { id: 'p9' }]]), zoomPaneId: 'p9', activePaneId: 'p9', sessionId: 's2' };
  state.tabs.set('t1', tab1);
  state.tabs.set('t2', tab2);

  // 切到 t1
  state.activeTabId = 't1';
  assert.equal(mod.activeTab(), tab1);
  assert.equal(state.layout, layout1);
  assert.equal(state.panes, panes1);
  assert.equal(state.activePaneId, 'p1');
  assert.equal(state.zoomPaneId, null);

  // setter 写入 t1，不动 t2
  const layout1b = { type: 'leaf', id: 'p3' };
  state.layout = layout1b;
  state.zoomPaneId = 'p2';
  state.activePaneId = 'p2';
  assert.equal(tab1.layout, layout1b);
  assert.equal(tab1.zoomPaneId, 'p2');
  assert.equal(tab1.activePaneId, 'p2');
  assert.equal(tab2.zoomPaneId, 'p9');
  assert.notEqual(tab2.layout, layout1b);

  // 切到 t2：读回 t2 自己的值
  state.activeTabId = 't2';
  assert.equal(state.layout, tab2.layout);
  assert.equal(state.panes, tab2.panes);
  assert.equal(state.zoomPaneId, 'p9');
  assert.equal(state.activePaneId, 'p9');
  state.zoomPaneId = null;
  assert.equal(tab1.zoomPaneId, 'p2');

  // 未知 activeTabId 回退空
  state.activeTabId = 'missing';
  assert.equal(mod.activeTab(), undefined);
  assert.equal(state.layout, null);
  assert.equal(state.panes.size, 0);

  // installAiThreadState 接入：activeThreadId → activeAiThread()
  assert.equal(mod.activeAiThread(), null);
  const th1 = { id: 'th1', title: '对话1', history: [] };
  const th2 = { id: 'th2', title: '对话2', history: [] };
  state.aiThreads.set('th1', th1);
  state.aiThreads.set('th2', th2);
  state.activeThreadId = 'th2';
  assert.equal(mod.activeAiThread(), th2);
  state.activeThreadId = 'nope';
  assert.equal(mod.activeAiThread(), null);
});


test('ai-reference.referenceHostPaths: guard-path 返回 allow/redact/deny 分流与 chip 插入', async () => {
  const env = await makeAiRefEnv();
  const { mod, state, calls, input } = env;
  const host = { id: 'h1', name: 'web-01', host: '10.0.0.1' };
  env.setGuard(async () => ({ policies: ['allow', 'redact', 'deny'] }));

  const res = await mod.referenceHostPaths({
    host,
    paths: ['/etc/hosts', '/app/.env', '/etc/shadow'],
    focus: false,
  });

  assert.deepEqual(calls.api, [{
    channel: 'ai:guard-path',
    payload: { paths: ['/etc/hosts', '/app/.env', '/etc/shadow'] },
  }]);
  assert.equal(res.added.length, 2);
  assert.equal(res.denied.length, 1);
  assert.equal(res.denied[0].path, '/etc/shadow');
  assert.equal(res.added[0].policy, 'allow');
  assert.equal(res.added[0].redact, false);
  assert.equal(res.added[1].policy, 'redact');
  assert.equal(res.added[1].redact, true);

  // DOM：只插入 allow 与 redact 两枚 file chip，deny 不入草稿
  const chips = input.querySelectorAll('.ai-chip');
  assert.equal(chips.length, 2);
  const allowChip = chipByEl(env, '/etc/hosts');
  const redactChip = chipByEl(env, '/app/.env');
  assert.ok(allowChip);
  assert.ok(redactChip);
  assert.equal(chipByEl(env, '/etc/shadow'), null);
  assert.equal(allowChip.dataset.kind, 'file');
  assert.equal(allowChip.dataset.hostKey, 'h1');
  assert.equal(allowChip.dataset.hostName, 'web-01');
  assert.equal(allowChip.dataset.policy, undefined);
  assert.equal(allowChip.title, '/etc/hosts');
  assert.equal(allowChip.querySelector('.ai-chip-shield'), null);
  assert.equal(redactChip.dataset.redact, 'true');
  assert.equal(redactChip.dataset.policy, 'redact');
  assert.equal(redactChip.title, '/app/.env · 读取时脱敏');
  const shield = redactChip.querySelector('.ai-chip-shield');
  assert.ok(shield);
  assert.match(shield.innerHTML, /data-icon="shield" data-size="10"/);
  assert.equal(allowChip.textContent.trim(), 'hosts');
  assert.equal(input.dataset.empty, '0');
  assert.equal(calls.inputs, 0);

  // 提示：先报被拦截路径（error），再报成功引用数量（success）
  assert.deepEqual(calls.toast, [
    { msg: '「/etc/shadow」属于禁止引用的敏感路径，已拦截', type: 'error' },
    { msg: '已引用 2 项到 AI 对话', type: 'success' },
  ]);
  assert.equal(calls.setRightPanel.length, 0);
  assert.equal(state.activeThreadId, null);
});

test('ai-reference.referenceHostPaths: focus 默认切 AI 面板并派发 input 事件；全 allow 不弹成功 toast', async () => {
  const env = await makeAiRefEnv();
  const { mod, calls, input, document } = env;
  const host = { id: 'h1', name: 'web-01', host: '10.0.0.1' };
  env.setGuard(async () => ({ policies: ['allow', 'allow'] }));

  const res = await mod.referenceHostPaths({ host, paths: ['/srv/a.txt', '/srv/b.txt'] });
  assert.equal(res.added.length, 2);
  assert.equal(res.denied.length, 0);
  assert.deepEqual(calls.setRightPanel, [{ show: true, tab: 'ai' }]);
  assert.equal(calls.inputs, 1);
  assert.equal(document.activeElement, input);
  assert.equal(input.querySelectorAll('.ai-chip').length, 2);
  // 默认 focus 时不弹「已引用」成功 toast
  assert.equal(calls.toast.length, 0);

  // 再有 deny 路径时以 focus 打开仍会先提示 deny
  env.setGuard(async () => ({ policies: ['deny'] }));
  await mod.referenceHostPaths({ host, paths: ['/root/.ssh/id_rsa'] });
  assert.equal(calls.toast.at(-1).type, 'error');
  assert.equal(calls.toast.at(-1).msg, '「/root/.ssh/id_rsa」属于禁止引用的敏感路径，已拦截');
  assert.equal(calls.setRightPanel.length, 1); // 无 added 不触发 focus
  assert.equal(calls.inputs, 1);
  assert.equal(input.querySelectorAll('.ai-chip').length, 2);

  // setRightPanel 抛错被吞掉，chip 插入与焦点仍继续
  calls.rightPanelThrows = true;
  env.setGuard(async () => ({ policies: ['allow'] }));
  const res2 = await mod.referenceHostPaths({ host, paths: ['/srv/c.txt'], focus: true });
  assert.equal(res2.added.length, 1);
  assert.equal(calls.setRightPanel.length, 2);
  assert.equal(calls.inputs, 2);
  assert.equal(chipByEl(env, '/srv/c.txt') !== null, true);
});

test('ai-reference.referenceHostPaths: guard 失败回退 per-path policy，dir/size 元数据与边界输入', async () => {
  const env = await makeAiRefEnv();
  const { mod, calls, input } = env;
  const host = { id: 'h2', name: 'db', host: '10.0.0.2' };

  // guard-path IPC 抛错 → 不阻塞，按入参自带 policy 决定
  env.setGuard(async () => { throw new Error('guard backend down'); });
  const res = await mod.referenceHostPaths({
    host,
    focus: false,
    paths: [
      { path: '/var/log', kind: 'dir', policy: 'redact', size: 128 },
      { path: '/root/secret', policy: 'deny' },
      { path: '/srv/ok.txt', policy: 'bogus' },
    ],
  });
  assert.equal(res.added.length, 2);
  assert.equal(res.denied.length, 1);
  assert.equal(res.denied[0].path, '/root/secret');
  assert.deepEqual(plain(calls.toast.at(-2)), { msg: '「/root/secret」属于禁止引用的敏感路径，已拦截', type: 'error' });
  const dirChip = chipByEl(env, '/var/log');
  assert.ok(dirChip);
  assert.equal(dirChip.dataset.kind, 'dir');
  assert.equal(dirChip.dataset.size, '128');
  assert.equal(dirChip.dataset.policy, 'redact');
  assert.equal(dirChip.dataset.redact, 'true');
  assert.equal(dirChip.textContent, '▸ log');
  const okChip = chipByEl(env, '/srv/ok.txt');
  assert.ok(okChip);
  assert.equal(okChip.dataset.policy, undefined);
  assert.equal(input.querySelectorAll('.ai-chip').length, 2);

  // 边界：无 host / 空 paths / 空项过滤 / policies 长度不足回退 allow
  const beforeCalls = calls.api.length;
  assert.deepEqual(plain(await mod.referenceHostPaths({ host: null, paths: ['/a'] })), { added: [], denied: [] });
  assert.deepEqual(plain(await mod.referenceHostPaths({ host, paths: [] })), { added: [], denied: [] });
  assert.deepEqual(plain(await mod.referenceHostPaths({ host, paths: ['', { path: '' }, null] })), { added: [], denied: [] });
  assert.equal(calls.api.length, beforeCalls);

  env.setGuard(async () => ({ policies: null }));
  const res2 = await mod.referenceHostPaths({ host, paths: ['/x/one', '/x/two'], focus: true });
  assert.equal(res2.added.length, 2);
  assert.ok(res2.added.every((s) => s.policy === 'allow' && s.redact === false));
  assert.equal(calls.setRightPanel.length, 1); // focus true 触发一次
  assert.equal(input.querySelectorAll('.ai-chip').length, 4);

  // host 无 id 时用 username@host:port 生成 hostKey
  const quickHost = { username: 'u', host: 'example.com', port: 2222 };
  env.setGuard(async () => ({ policies: ['allow'] }));
  await mod.referenceHostPaths({ host: quickHost, paths: ['/tmp/q.txt'], focus: false });
  const qChip = chipByEl(env, '/tmp/q.txt');
  assert.ok(qChip);
  assert.equal(qChip.dataset.hostKey, 'u@example.com:2222');
  assert.equal(qChip.dataset.hostName, 'example.com');
});

test('ai-reference: 终端选区 / 指标快照 / scope 判定与空态提示', async () => {
  const env = await makeAiRefEnv();
  const { mod, calls, input, state } = env;

  // 终端选区：空或纯空白拒绝
  assert.equal(mod.referenceTerminalText('', { focus: false }), null);
  assert.equal(mod.referenceTerminalText('   \n\t ', { focus: true }), null);
  assert.deepEqual(calls.toast.slice(-2), [
    { msg: '没有选中的终端内容', type: 'info' },
    { msg: '没有选中的终端内容', type: 'info' },
  ]);
  assert.equal(input.querySelectorAll('.ai-chip').length, 0);

  // 终端选区：插入 term chip（dataset.text 保存原文），focus=false 不切面板
  const host = { id: 'h1', name: 'web-01', host: '10.0.0.1' };
  const body = 'line1\nerror: boom\nline3';
  const chip = mod.referenceTerminalText(body, { session: { host }, focus: false });
  assert.ok(chip);
  assert.equal(chip.dataset.kind, 'term');
  assert.equal(chip.dataset.hostKey, 'h1');
  assert.equal(chip.dataset.hostName, 'web-01');
  assert.equal(chip.dataset.text, body);
  assert.equal(chip.dataset.hostLabel, '>_ 终端选区 · 3 行');
  assert.equal(chip.textContent, '>_ 终端选区 · 3 行');
  assert.equal(calls.toast.at(-1).msg, '已引用终端选区（3 行），可继续补充追问');
  assert.equal(calls.toast.at(-1).type, 'info');
  assert.equal(calls.setRightPanel.length, 0);

  // 终端选区：无 session host 也能插 chip，focus=true 切 AI
  const chip2 = mod.referenceTerminalText('single line', { focus: true });
  assert.ok(chip2);
  assert.equal(chip2.dataset.hostKey, '');
  assert.equal(chip2.dataset.hostLabel, '>_ 终端选区 · 1 行');
  assert.deepEqual(calls.setRightPanel, [{ show: true, tab: 'ai' }]);
  assert.equal(calls.toast.at(-1).msg, '已引用终端选区（1 行），可继续补充追问');

  // 指标快照：无 host → info 空态，不插 chip
  assert.equal(mod.referenceMetricsForHost(null), null);
  assert.deepEqual(plain(calls.toast.at(-1)), { msg: '当前主机还没有可用指标', type: 'info' });
  const chipCount = input.querySelectorAll('.ai-chip').length;
  // 主机存在但没有指标数据：仍生成摘要 chip（降级文案「暂无可用指标」）
  const noMetrics = mod.referenceMetricsForHost({ name: 'no-metrics', metrics: {} });
  assert.ok(noMetrics);
  assert.equal(noMetrics.dataset.kind, 'snap');
  assert.equal(noMetrics.dataset.hostLabel, '指标快照');
  assert.equal(noMetrics.dataset.text, '（no-metrics）暂无可用指标');
  assert.equal(input.querySelectorAll('.ai-chip').length, chipCount + 1);

  // 指标快照：有 metrics → snap chip + 完整摘要挂 dataset.text + 切 AI 面板
  const monHost = {
    id: 'h1', name: 'web-01', hostKey: 'h1',
    metrics: { cpuPct: 42.4, memPct: 61.6, diskPct: 55 },
    hist: { cpu: [20, 80], mem: [30, 70] },
  };
  const snap = mod.referenceMetricsForHost(monHost);
  assert.ok(snap);
  assert.equal(snap.dataset.kind, 'snap');
  assert.equal(snap.dataset.hostKey, 'h1');
  assert.equal(snap.dataset.hostName, 'web-01');
  assert.equal(snap.dataset.hostLabel, '指标快照 · CPU 42% · 内存 62%');
  assert.equal(snap.dataset.text, 'CPU 42% · 内存 62% · CPU 峰值 80% · 内存峰值 70% · CPU 均值 50% · 内存均值 50% · 磁盘 55% (web-01)');
  assert.equal(snap.textContent, '指标快照 · CPU 42% · 内存 62%');
  assert.equal(input.querySelectorAll('.ai-chip').length, chipCount + 2);
  assert.equal(calls.setRightPanel.length, 2 + 1);

  // 指标快照无 cpu/mem 但有指标时 head 回退为纯「指标快照」
  const diskOnly = mod.referenceMetricsForHost({ name: 'disk-srv', metrics: { diskPct: 91 } });
  assert.ok(diskOnly);
  assert.equal(diskOnly.dataset.hostLabel, '指标快照');
  assert.equal(diskOnly.dataset.text, '磁盘 91% (disk-srv)');

  // hostInActiveScope：无线程/无 scope/越界/命中
  assert.equal(mod.hostInActiveScope('h1'), false);
  state.aiThreads.set('th1', { id: 'th1', scope: ['h1'] });
  state.aiThreads.set('th2', { id: 'th2', scope: [] });
  state.hosts = [{ id: 'h1', host: '10.0.0.1', port: 22 }, { id: 'h2', host: '10.0.0.2', port: 22 }];
  state.activeThreadId = 'th1';
  assert.equal(mod.hostInActiveScope('h1'), true);
  assert.equal(mod.hostInActiveScope('h2'), false);
  state.activeThreadId = 'th2';
  assert.equal(mod.hostInActiveScope('h1'), false);
  state.activeThreadId = 'missing';
  assert.equal(mod.hostInActiveScope('h1'), false);

  // focusAiComposer 直接调用：无 input 节点也不抛
  input.remove();
  assert.doesNotThrow(() => mod.focusAiComposer());
  assert.equal(calls.setRightPanel.length, 5);
});


