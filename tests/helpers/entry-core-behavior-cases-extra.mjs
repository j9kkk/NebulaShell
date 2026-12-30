import test from 'node:test';
import assert from 'node:assert/strict';
import * as H from './entry-core-behavior-env.mjs';
import { loadModule, parseImports } from './vm-module-loader.mjs';
const { fakeTimers, plain, rect, appendEl, makeCoreEnv, makeAiRefEnv, chipByEl, makeEntryStubs, makeEntryEnv } = H;

test('entry.boot: 命令注册表完整性（47 条命令字段/分类/曝光/禁用原因）与入口桥接', async () => {
  const env = await makeEntryEnv();
  const { mod, cmds, calls, state, handlers } = env;
  assert.ok(cmds, 'commands.js 应以真实模块加载');

  const expectedIds = [
    'palette.open', 'settings.open', 'app.about', 'app.checkUpdate', 'window.close', 'app.quit',
    'window.fullscreen', 'window.bringAllToFront',
    'term.copy', 'term.paste', 'term.selectAll',
    'tab.new', 'tab.rename', 'pane.split', 'tab.file.add', 'files.revealLastDownload', 'pane.zoom',
    'pane.reflow', 'tabs.list', 'workspace.tile', 'workspace.close',
    'panel.sidebar', 'panel.ai', 'panel.monitor', 'ai.newThread', 'ai.cycleEffort',
    'session.history', 'tools.snippets', 'session.search', 'session.clear', 'session.reconnect',
    'session.disconnect', 'session.readonly', 'session.record', 'session.replay', 'session.log.folder',
    'session.diagnose', 'tools.broadcast', 'tools.batch', 'tools.forwards',
    'host.new', 'cloud.import', 'hosts.import', 'hosts.export', 'settings.fingerprints',
    'hosts.library', 'view.hostDensity',
  ].sort();
  const ctx = {};
  const listed = cmds.listCommands(ctx);
  assert.equal(listed.length, expectedIds.length);
  assert.deepEqual(Array.from(listed, (c) => c.id).sort(), expectedIds);

  const validCategories = new Set(Object.keys(cmds.CATEGORY_LABEL));
  const localOnly = [];
  for (const c of listed) {
    assert.ok(validCategories.has(c.category), `${c.id} category=${c.category}`);
    assert.ok(c.label && c.label.length > 0, `${c.id} label empty`);
    assert.ok(c.icon && c.icon.length > 0, `${c.id} icon empty`);
    assert.ok(c.tooltip && c.tooltip.length > 0, `${c.id} tooltip empty`);
    assert.ok(Array.isArray(c.keywords), `${c.id} keywords`);
    assert.ok(['action', 'toggle', 'dialog'].includes(c.kind), `${c.id} kind=${c.kind}`);
    assert.ok(['global', 'localOnly'].includes(c.exposure), `${c.id} exposure=${c.exposure}`);
    assert.equal(typeof c.shortcut, 'string');
    assert.equal(typeof c.enabled, 'boolean');
    assert.ok(!/…|\.\.\./.test(c.label), `${c.id} label 不应带省略号: ${c.label}`);
    if (!c.enabled) assert.ok(c.reason && c.reason.length > 0, `${c.id} disabled 必须给 reason`);
    if (c.exposure === 'localOnly') localOnly.push(c.id);
  }
  assert.deepEqual(localOnly.sort(), ['ai.cycleEffort', 'ai.newThread']);

  // 菜单/面板禁用态示例：空状态下相关命令禁用且有明确原因
  assert.equal(cmds.commandState('pane.split', ctx).enabled, false);
  assert.match(cmds.commandState('pane.split', ctx).reason, /先连接当前窗格的主机/);
  assert.equal(cmds.commandState('tabs.list', ctx).checked, undefined);
  assert.deepEqual(plain(cmds.commandState('tabs.list', ctx)), {
    label: '全部标签', enabled: false, reason: '没有打开的标签',
    icon: 'list', tooltip: '列出并切换全部标签',
    keywords: ['all tabs', 'tab list', 'switch tab', 'qbbq', 'biaoqian', 'liebiao'],
  });
  assert.equal(cmds.commandState('term.copy', ctx).reason, '没有选中的内容');
  assert.equal(cmds.commandState('workspace.tile', ctx).reason, '需要至少 2 个标签');
  assert.equal(cmds.commandState('view.hostDensity', ctx).checked, false);
  assert.equal(cmds.commandState('nope.missing', ctx), null);

  // 启动桥接：state.aiReference 指向真实 ai-reference 三个入口，事件绑定齐全
  assert.deepEqual(Object.keys(state.aiReference).sort(), ['metrics', 'paths', 'terminal']);
  assert.equal(typeof state.aiReference.paths, 'function');
  assert.equal(typeof state.aiReference.terminal, 'function');
  assert.equal(typeof state.aiReference.metrics, 'function');
  assert.equal(calls.api[0].channel, 'settings:get');
  assert.equal(state.settings.terminal.theme, 'nebula');
  for (const ch of ['app:closeRequest', 'ssh:data', 'ssh:status', 'ssh:metrics', 'ssh:latency', 'sftp:progress', 'ai:progress', 'ai:thinking', 'ai:delta', 'ai:done', 'ai:error', 'ai:tool-output', 'ai:tool-delta']) {
    assert.ok((handlers.get(ch) || []).length >= 1, `缺少 IPC 监听 ${ch}`);
  }

  // executeCommand 分发：run 执行 / 路由到模块 / 模态守卫拦截
  state.sessions.clear();
  const ok = await cmds.executeCommand('host.new');
  assert.equal(ok, true);
  assert.equal(calls.openHostModal.length, 1);
  assert.deepEqual(plain(calls.openHostModal[0]), [null]);
  await cmds.executeCommand('hosts.library');
  assert.equal(calls.openHostLibrary.length, 1);
  // view.hostDensity 切换偏好并重绘
  const beforeDensity = calls.saveUiPrefs.length;
  await cmds.executeCommand('view.hostDensity');
  assert.equal(calls.saveUiPrefs.length, beforeDensity + 1);
  assert.deepEqual(plain(calls.saveUiPrefs.at(-1)), { hostDensity: 'compact' });
  assert.equal(calls.renderHosts.length, 1);
  // 模态打开时普通命令被拦截（不执行 run）
  env.control.topModal = { id: 'modal-settings' };
  const blocked = await cmds.executeCommand('host.new');
  assert.equal(blocked, false);
  assert.equal(calls.openHostModal.length, 1);
  // allowInModal 命令仍可执行（app.quit → requestWindowClose；无 Tauri 时 toast 报错）
  env.control.topModal = null;
  await cmds.executeCommand('app.quit');
  assert.equal(calls.toast.at(-1).msg, '当前环境无法关闭窗口');
  assert.equal(calls.toast.at(-1).type, 'error');
  env.control.topModal = { id: 'modal-settings' };
  await cmds.executeCommand('app.quit');
  assert.equal(calls.toast.at(-1).msg, '当前环境无法关闭窗口');
  env.control.topModal = null;

  // term.copy 带选区快照：复制成功 toast；复制失败也 toast
  env.control.copyText = true;
  await cmds.executeCommand('term.copy', { selectionText: 'hello' });
  assert.deepEqual(calls.copyText.at(-1), 'hello');
  assert.equal(calls.toast.at(-1).msg, '已复制 5 个字符');
  assert.equal(calls.toast.at(-1).type, 'success');
  env.control.copyText = false;
  await cmds.executeCommand('term.copy', { selectionText: 'abc' });
  assert.equal(calls.toast.at(-1).msg, '复制失败：剪贴板不可用');
  assert.equal(calls.toast.at(-1).type, 'error');

  // settings.open 路由带 terminal 分区
  await cmds.executeCommand('settings.open');
  assert.deepEqual(plain(calls.openSettings.at(-1)), ['terminal']);
  // 未知命令返回 false
  assert.equal(await cmds.executeCommand('no.such'), false);
  assert.equal(typeof mod.boot, 'function');
});

test('entry.ipc: app:closeRequest 合并关闭确认并在确认后 app:exit', async () => {
  const env = await makeEntryEnv();
  const { calls, control, state, handlers } = env;
  let resolveConfirm;
  const pending = () => new Promise((r) => { resolveConfirm = r; });
  control.askConfirm = () => pending();
  const emit = (payload) => env.emit('app:closeRequest', payload);

  emit({ transfers: 2, sessions: 1 });
  assert.equal(calls.askConfirm.length, 1);
  assert.equal(calls.askConfirm[0].msg, '当前有 1 个已连接的会话和2 个未完成的传输任务。退出将断开所有会话并中断传输(已完成的文件不受影响)。确定退出?');
  assert.deepEqual(plain(calls.askConfirm[0].opts), { title: '退出 NebulaShell', okText: '退出', cancelText: '取消' });
  // 确认弹窗未返回前，重复请求复用同一个 Promise 不叠加确认框
  const same = emit({ transfers: 5, sessions: 3 });
  assert.equal(calls.askConfirm.length, 1);
  resolveConfirm(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.api.filter((c) => c.channel === 'app:exit').length, 1);
  // 完成后再次请求可以重新弹
  emit({ transfers: 3, sessions: -1 });
  assert.equal(calls.askConfirm.length, 2);
  assert.equal(calls.askConfirm[1].msg, '当前有 3 个未完成的传输任务。退出将断开所有会话并中断传输(已完成的文件不受影响)。确定退出?');
  resolveConfirm(false);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.api.filter((c) => c.channel === 'app:exit').length, 1);

  // sessions=-1 时用前端 state.sessions 中 connected/connecting 计数；payload.count 作为 transfers 兜底
  state.sessions.set('s1', { sessionId: 's1', status: 'connected' });
  state.sessions.set('s2', { sessionId: 's2', status: 'connecting' });
  state.sessions.set('s3', { sessionId: 's3', status: 'disconnected' });
  emit({ count: 1 });
  assert.equal(calls.askConfirm.length, 3);
  assert.equal(calls.askConfirm[2].msg, '当前有 2 个已连接的会话和1 个未完成的传输任务。退出将断开所有会话并中断传输(已完成的文件不受影响)。确定退出?');
  resolveConfirm(false);
  await new Promise((r) => setImmediate(r));
  // 无会话无传输：可能还有进行中的会话模板
  state.sessions.clear();
  emit({});
  assert.equal(calls.askConfirm.length, 4);
  assert.equal(calls.askConfirm[3].msg, '可能还有进行中的会话。退出将断开所有会话。确定退出?');
  resolveConfirm(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.api.filter((c) => c.channel === 'app:exit').length, 2);
  assert.equal(Array.isArray(handlers.get('app:closeRequest')), true);
});

test('entry.ipc: ssh:data/ssh:status/ssh:metrics 分发到终端、状态栏与监控', async () => {
  const env = await makeEntryEnv();
  const { calls, control, state, timers, handlers } = env;
  const reset = () => {
    for (const k of ['handleSessionStatus', 'updateTab', 'syncFilePanesForSession', 'firstPaint', 'enqueueSshData', 'flushSshData', 'renderMonitorBar', 'renderMonitorDrawer', 'recordSessionMetrics', 'refreshAgentHostBar', 'handleLinkSessionStatus']) calls[k].length = 0;
  };

  // ssh:data:IPC 只负责把包按到达顺序交给终端域的合帧入口;合批/采集/首帧
  // 的真实行为在 terminal/session.js,由 tests/terminal-stream.test.mjs 覆盖。
  const session = {
    sessionId: 's1', tabId: 't1', paneId: 'p1', status: 'connected',
    term: { write: () => {} },
    pendingFirstPaint: true, collectOutput: true,
  };
  state.sessions.set('s1', session);
  env.emit('ssh:data', { sessionId: 'ghost', data: 'ignored' });
  assert.deepEqual(calls.enqueueSshData, [], '无会话的数据包直接丢弃,不进入终端域');
  env.emit('ssh:data', { sessionId: 's1', data: 'error: boom' });
  env.emit('ssh:data', { sessionId: 's1', data: ' tail' });
  assert.equal(calls.enqueueSshData.length, 2, '每个 ssh:data 都必须委托给合帧入口');
  assert.equal(calls.enqueueSshData[0][0], session);
  assert.equal(calls.enqueueSshData[0][1], 'error: boom');
  assert.equal(calls.enqueueSshData[1][0], session);
  assert.equal(calls.enqueueSshData[1][1], ' tail', '委托保持到达顺序');

  // ssh:status：链接会话 → 链接池拦截
  reset();
  control.handleLinkSessionStatus = true;
  env.emit('ssh:status', { sessionId: 'ailink-1', state: 'disconnected' });
  assert.equal(calls.handleLinkSessionStatus.length, 1); // 第一个 ssh:status 监听委托链接池判定
  assert.equal(calls.handleSessionStatus.length, 0);
  control.handleLinkSessionStatus = false;
  timers.run();

  // ssh:status：常规会话 connected，更新 label/updateTab
  reset();
  control.handleSessionStatus = true;
  state.sessions.set('s1', Object.assign(session, { label: 'old', logActive: false, logBusy: false }));
  env.emit('ssh:status', { sessionId: 's1', state: 'connected', label: 'prod-web' });
  assert.ok(calls.handleSessionStatus.some((p) => p.sessionId === 's1'));
  assert.equal(session.label, 'prod-web');
  assert.equal(calls.updateTab.length >= 1, true);
  assert.equal(calls.updateTab[0][0].sessionId, 's1');
  assert.equal(calls.renderMonitorBar.length, 0);
  assert.equal(calls.syncFilePanesForSession.length, 1);
  assert.equal(calls.syncFilePanesForSession[0][0], 's1');
  // 第二个监听 setTimetout(refreshAgentHostBar,0)
  assert.ok(timers.pending() >= 1);
  timers.run();
  assert.equal(calls.refreshAgentHostBar.length, 1);

  // ssh:status：断线清理指标并刷新当前活动会话的状态栏
  reset();
  state.activeId = 's1';
  state.metrics.set('s1', { sessionId: 's1', cpuPct: 10 });
  env.emit('ssh:status', { sessionId: 's1', state: 'disconnected' });
  assert.equal(calls.flushSshData.length, 1, '断开前必须把终端域的积压数据冲刷掉');
  assert.equal(calls.flushSshData[0][0], session);
  assert.equal(state.metrics.has('s1'), false);
  assert.equal(calls.renderMonitorBar.length, 1);
  assert.equal(calls.renderMonitorDrawer.length, 0);
  // 后台会话断线 → 刷监控抽屉
  reset();
  state.activeId = 'other';
  state.sessions.set('s2', { sessionId: 's2', status: 'connected', label: 'bg' });
  state.metrics.set('s2', { sessionId: 's2' });
  env.emit('ssh:status', { sessionId: 's2', state: 'closed' });
  assert.equal(calls.renderMonitorDrawer.length, 1);
  assert.equal(calls.renderMonitorBar.length, 0);
  // handleSessionStatus 返回 false → 不做 label/刷新联动
  reset();
  control.handleSessionStatus = false;
  state.sessions.set('s2', { sessionId: 's2', label: 'keep' });
  env.emit('ssh:status', { sessionId: 's2', state: 'connected', label: 'changed' });
  assert.equal(calls.updateTab.length, 0);
  assert.equal(calls.syncFilePanesForSession.length, 0);
  control.handleSessionStatus = true;
  // 未知会话忽略
  reset();
  env.emit('ssh:status', { sessionId: 'ghost', state: 'connected' });
  assert.equal(calls.updateTab.length, 0);
  assert.equal(calls.handleSessionStatus.length, 0); // 无会话不进入 handleSessionStatus

  // ssh:metrics：活动会话刷状态栏；后台会话延迟 120ms 刷抽屉（仅抽屉可见时）
  timers.run();
  reset();
  env.emit('ssh:metrics', {});
  assert.equal(calls.recordSessionMetrics.length, 0);
  state.activeId = 's1';
  const metric = { sessionId: 's1', cpuPct: 30, memPct: 40 };
  env.emit('ssh:metrics', metric);
  assert.deepEqual(plain(state.metrics.get('s1')), metric);
  assert.equal(calls.recordSessionMetrics.length, 1);
  assert.deepEqual(plain(calls.recordSessionMetrics[0]), ['s1', metric]);
  assert.equal(calls.renderMonitorBar.length, 1);
  // 后台 + 监控抽屉未显示：不调度定时器
  reset();
  state.activeId = 's1';
  control.rightTabShown = false;
  state.metrics.clear();
  env.emit('ssh:metrics', { sessionId: 's2', cpuPct: 5 });
  assert.equal(calls.renderMonitorBar.length, 0);
  assert.equal(calls.renderMonitorDrawer.length, 0);
  assert.equal(timers.pending(), 0);
  // 后台 + 抽屉显示：120ms 合并刷新
  control.rightTabShown = true;
  env.emit('ssh:metrics', { sessionId: 's2', cpuPct: 6 });
  env.emit('ssh:metrics', { sessionId: 's2', cpuPct: 7 });
  assert.equal(timers.pending(), 1);
  timers.advance(119);
  assert.equal(calls.renderMonitorDrawer.length, 0);
  timers.advance(1);
  assert.equal(calls.renderMonitorDrawer.length, 1);

  // sftp:progress 直接转发 routeProgress；ssh:latency 回填延迟
  env.emit('sftp:progress', { taskId: 'task-1', percent: 40 });
  assert.deepEqual(plain(calls.routeProgress.at(-1)), [{ taskId: 'task-1', percent: 40 }]);
  env.emit('ssh:latency', { sessionId: 's1', latencyMs: 42 });
  assert.deepEqual(plain(calls.setLinkLatency.at(-1)), [{ sessionId: 's1', latencyMs: 42 }]);
  env.emit('ssh:latency', { sessionId: 's1' });
  env.emit('ssh:latency', null);
  assert.equal(calls.setLinkLatency.length, 1);
  // ai:progress 心跳
  env.emit('ai:progress', { requestId: 'r1' });
  assert.deepEqual(calls.aiTouchRequest.at(-1), ['r1']);
});

test('entry.ipc: log:state 按单调 seq 丢弃乱序迟到的旧 auto/stopped 事件，不回退到旧文件', async () => {
  const env = await makeEntryEnv();
  const { calls, state } = env;
  const session = {
    sessionId: 's-log',
    tabId: 't1',
    paneId: 'p1',
    status: 'connected',
    logActive: false,
    logFile: null,
    logFormat: null,
    logBytes: 0,
  };
  state.sessions.set('s-log', session);
  state.activeId = 's-log';

  // 1. 新代 B 的 auto 事件（seq=3）先到达
  env.emit('log:state', {
    sessionId: 's-log',
    active: true,
    file: '/logs/conn_b.cast',
    format: 'cast',
    name: 'conn_b.cast',
    bytes: 0,
    seq: 3,
    reason: 'auto',
    message: '',
  });
  assert.equal(session.logActive, true);
  assert.equal(session.logFile, '/logs/conn_b.cast');
  assert.equal(session.logFormat, 'cast');
  assert.equal(session.logSeq, 3);
  const tabCountAfterB = calls.updateTab.length;
  const statusCountAfterB = calls.updateStatusbar.length;

  // 2. 旧代 A 的 auto 事件（seq=1）在 B 之后迟到 → 必须被严格丢弃，界面仍显示 B 的文件
  env.emit('log:state', {
    sessionId: 's-log',
    active: true,
    file: '/logs/conn_a.log',
    format: 'text',
    name: 'conn_a.log',
    bytes: 0,
    seq: 1,
    reason: 'auto',
    message: '',
  });
  assert.equal(session.logActive, true);
  assert.equal(session.logFile, '/logs/conn_b.cast', '旧 auto 事件绝不得把界面回退到 A 的文件');
  assert.equal(session.logFormat, 'cast');
  assert.equal(session.logSeq, 3);
  assert.equal(calls.updateTab.length, tabCountAfterB);
  assert.equal(calls.updateStatusbar.length, statusCountAfterB);

  // 3. B 停止（seq=4）后，旧 auto A（seq=1）仍不得把已停止状态拉回录制中
  env.emit('log:state', {
    sessionId: 's-log',
    active: false,
    file: '/logs/conn_b.cast',
    format: 'cast',
    bytes: 128,
    seq: 4,
    reason: 'stopped',
    message: '',
  });
  assert.equal(session.logActive, false);
  assert.equal(session.logSeq, 4);
  env.emit('log:state', {
    sessionId: 's-log',
    active: true,
    file: '/logs/conn_a.cast',
    format: 'cast',
    bytes: 0,
    seq: 1,
    reason: 'auto',
    message: '',
  });
  assert.equal(session.logActive, false, '旧 auto 不得复活已停止的录制状态');
  assert.equal(session.logFile, '/logs/conn_b.cast');

  // 4. 手工开始 C（seq=5）生效；同 seq 冲突文件与更低 seq 的旧 stopped/auto 一律丢弃
  env.emit('log:state', {
    sessionId: 's-log',
    active: true,
    file: '/logs/manual_c.cast',
    format: 'cast',
    bytes: 0,
    seq: 5,
    reason: 'started',
    message: '',
  });
  assert.equal(session.logActive, true);
  assert.equal(session.logFile, '/logs/manual_c.cast');
  assert.equal(session.logSeq, 5);
  env.emit('log:state', {
    sessionId: 's-log',
    active: true,
    file: '/logs/conflict.cast',
    format: 'cast',
    bytes: 0,
    seq: 5,
    reason: 'auto',
    message: '',
  });
  assert.equal(session.logFile, '/logs/manual_c.cast', '同 seq 不同文件不得覆盖当前录制');
  env.emit('log:state', {
    sessionId: 's-log',
    active: false,
    file: '/logs/conn_b.cast',
    format: 'cast',
    bytes: 128,
    seq: 4,
    reason: 'stopped',
    message: '',
  });
  assert.equal(session.logActive, true, '旧文件迟到 stopped 不得影响手工录制 C');
  assert.equal(session.logFile, '/logs/manual_c.cast');

  // 5. 当前为 A(seq=1) 时，新代 B 先到 stopped(seq=3) 后到 auto(seq=2)：
  //    带权威 seq 的 stopped(seq=3) 不应被 fileMatches 丢弃，随后迟到的 auto(seq=2) 被 seq 拒绝，
  //    绝不得把已停止的 B 误标为运行中；同样覆盖 error(seq=11) 先于 auto(seq=10) 到达与过时通知丢弃。
  const session2 = {
    sessionId: 's-log-oob',
    tabId: 't1',
    paneId: 'p2',
    status: 'connected',
    logActive: true,
    logFile: '/logs/old_a.cast',
    logFormat: 'cast',
    logBytes: 10,
    logSeq: 1,
  };
  state.sessions.set('s-log-oob', session2);
  env.emit('log:state', {
    sessionId: 's-log-oob',
    active: false,
    file: '/logs/new_b.cast',
    format: 'cast',
    bytes: 0,
    seq: 3,
    reason: 'stopped',
    message: '',
  });
  assert.equal(session2.logActive, false, '权威 seq=3 的 B stopped 必须生效');
  assert.equal(session2.logFile, '/logs/new_b.cast');
  assert.equal(session2.logSeq, 3);
  env.emit('log:state', {
    sessionId: 's-log-oob',
    active: true,
    file: '/logs/new_b.cast',
    format: 'cast',
    bytes: 0,
    seq: 2,
    reason: 'auto',
    message: '',
  });
  assert.equal(session2.logActive, false, '迟到的 B auto(seq=2) 不得把已停录的 B 误标为运行中');
  assert.equal(session2.logSeq, 3);

  // error(seq=11) 先于 auto(seq=10) 到达：生效并弹一次错；随后迟到的 auto(seq=10) 与过时 error(seq=4) 均丢弃且不再弹错
  const toastsBeforeErr = calls.toast.length;
  env.emit('log:state', {
    sessionId: 's-log-oob',
    active: false,
    file: '/logs/new_c.cast',
    format: 'cast',
    name: 'new_c.cast',
    bytes: 0,
    seq: 11,
    reason: 'error',
    message: '磁盘已满',
  });
  assert.equal(session2.logActive, false);
  assert.equal(session2.logFile, '/logs/new_c.cast');
  assert.equal(session2.logSeq, 11);
  assert.equal(calls.toast.length, toastsBeforeErr + 1);
  env.emit('log:state', {
    sessionId: 's-log-oob',
    active: true,
    file: '/logs/new_c.cast',
    format: 'cast',
    bytes: 0,
    seq: 10,
    reason: 'auto',
    message: '',
  });
  env.emit('log:state', {
    sessionId: 's-log-oob',
    active: false,
    file: '/logs/old_a.cast',
    format: 'cast',
    name: 'old_a.cast',
    bytes: 0,
    seq: 4,
    reason: 'error',
    message: '旧错误',
  });
  assert.equal(session2.logActive, false);
  assert.equal(session2.logFile, '/logs/new_c.cast');
  assert.equal(session2.logSeq, 11);
  assert.equal(calls.toast.length, toastsBeforeErr + 1, '过时 seq 的 error 通知必须丢弃，不再弹 toast');

  // 6. 后续新一轮自动录制 D（seq=7 > 5）正常切换；兼容无 seq 的旧格式事件
  env.emit('log:state', {
    sessionId: 's-log',
    active: true,
    file: '/logs/reconnect_d.cast',
    format: 'cast',
    bytes: 0,
    seq: 7,
    reason: 'auto',
    message: '',
  });
  assert.equal(session.logActive, true);
  assert.equal(session.logFile, '/logs/reconnect_d.cast');
  assert.equal(session.logSeq, 7);

  // 无 seq 兼容：旧文件 stopped 按文件名过滤，不影响 D
  env.emit('log:state', {
    sessionId: 's-log',
    active: false,
    file: '/logs/conn_a.cast',
    format: 'cast',
    reason: 'stopped',
    message: '',
  });
  assert.equal(session.logActive, true);
  assert.equal(session.logFile, '/logs/reconnect_d.cast');
});

test('entry.ipc: ai:delta/thinking/done/error/tool 事件走 holder + rAF 合帧', async () => {
  const env = await makeEntryEnv();
  const { calls, control, state, flushRaf } = env;
  const bubble = env.document.createElement('div');
  bubble.dataset.responseState = 'streaming';
  const thread = { id: 'th1' };
  const holder = { acc: '', thinking: '', raf: 0, thinkRaf: 0, bubble, thread };
  const match = { holder, thread };
  control.findRequestHolder = (id) => (id === 'r1' ? match : null);
  state.activeThreadId = 'th1';

  // ai:delta：两帧合并为一次 rAF 写入，首 token 记录时间戳
  env.emit('ai:delta', { requestId: 'r1', text: 'Hel' });
  env.emit('ai:delta', { requestId: 'r1', text: 'lo' });
  assert.equal(holder.acc, 'Hello');
  assert.equal(typeof holder.firstTokenAt, 'number');
  assert.equal(bubble.dataset.text, 'Hello');
  assert.equal(calls.aiTouchRequest.length, 2);
  assert.equal(calls.markBubbleStreaming.length, 2);
  assert.equal(calls.flushThinking.length, 2);
  assert.equal(calls.aiSealThinking.length, 2);
  assert.equal(calls.setAiBody.length, 0); // rAF 尚未 flush
  assert.equal(env.rafQueue.length, 1);
  flushRaf();
  assert.equal(calls.setAiBody.length, 1);
  assert.equal(calls.setAiBody[0][0], bubble);
  assert.equal(calls.setAiBody[0][1], 'Hello');
  assert.deepEqual(plain(calls.setAiBody[0][2]), { incremental: true });
  assert.equal(calls.aiMarkNewContent.length, 1);
  assert.equal(calls.aiStickScroll.length, 1);
  // 未知 requestId 忽略
  env.emit('ai:delta', { requestId: 'unknown', text: 'x' });
  assert.equal(calls.aiTouchRequest.length, 2);

  // ai:thinking：累积到 holder.thinking，rAF 刷思考块；后台线程不触发贴底
  const holder2 = { thinking: '', thinkRaf: 0, thinkStartedAt: 0, bubble: env.document.createElement('div'), thread: { id: 'th2' } };
  holder2.bubble.dataset.responseState = 'streaming';
  control.findRequestHolder = (id) => (id === 'r1' ? match : id === 'r2' ? { holder: holder2, thread: holder2.thread } : null);
  env.emit('ai:thinking', { requestId: 'r2', text: '想一想' });
  env.emit('ai:thinking', { requestId: 'r2', text: '…' });
  assert.equal(holder2.thinking, '想一想…');
  assert.ok(holder2.thinkStartedAt > 0);
  assert.equal(env.rafQueue.length, 1);
  flushRaf();
  assert.equal(calls.aiShowThinking.length, 1);
  assert.equal(calls.aiShowThinking[0][1], '想一想…');
  assert.equal(calls.aiMarkNewContent.length, 1); // 后台线程不增加
  // 未知/无 bubble holder 不写 DOM
  control.findRequestHolder = () => ({ holder: { thinking: '' }, thread: null });
  env.emit('ai:thinking', { requestId: 'r3', text: 'z' });
  assert.equal(calls.aiShowThinking.length, 1);

  // ai:done：清工具准备态并收尾 holder
  control.findRequestHolder = (id) => (id === 'r1' ? match : null);
  env.emit('ai:done', { requestId: 'r1', text: 'done' });
  assert.equal(calls.aiFinishHolder.length, 1);
  assert.equal(calls.aiFinishHolder[0][0].requestId, 'r1');

  // ai:tool-delta / ai:tool-output
  env.emit('ai:tool-delta', { requestId: 'r1', name: 'read_file' });
  assert.equal(calls.aiTouchRequest.at(-1)[0], 'r1');
  env.emit('ai:tool-output', { requestId: 'r1', text: 'chunk' });
  assert.deepEqual(plain(calls.routeToolOutput.at(-1)), [{ requestId: 'r1', text: 'chunk' }]);

  // ai:error：保留已有正文并写错误文案、记录 failedCode
  holder.acc = '部分输出';
  env.emit('ai:error', { requestId: 'r1', message: '上游超时', code: 'E_TIMEOUT' });
  assert.equal(holder.failedCode, 'E_TIMEOUT');
  assert.equal(holder.failed, '上游超时');
  assert.equal(calls.clearBubbleState.length, 1);
  assert.equal(calls.setAiBody.at(-1)[0], bubble);
  assert.equal(calls.setAiBody.at(-1)[1], '部分输出\n⚠️ 上游超时');
  // 未知 requestId 不出错不写
  const before = calls.setAiBody.length;
  env.emit('ai:error', { requestId: 'ghost', message: 'x' });
  assert.equal(calls.setAiBody.length, before);
});

/* ------------------------------------------------------------------ */
/* vm-module-loader：解析边界 / 重导出 / 环状依赖回归                     */
/* ------------------------------------------------------------------ */

test('vm-loader.parseImports: 注释与副作用 import 不误注 default，解析 export ... from 与命名导入', () => {
  const sideAndComment = parseImports(`// import fakeDefault from './core.js'
/* import { missing } from './core.js' */
import './side.js';
import { api } from './core.js';
const s = \`
import bogus from './bad.js'
\`;
`);
  assert.deepEqual(sideAndComment.get('./side.js'), []);
  assert.deepEqual(sideAndComment.get('./core.js'), ['api']);
  assert.equal(sideAndComment.has('./bad.js'), false);

  const reexports = parseImports(`export { val, helper as alias } from './dep.js';
export * from './other.js';
export * as ns from './ns.js';`);
  assert.deepEqual(reexports.get('./dep.js'), ['val', 'helper']);
  assert.deepEqual(reexports.get('./other.js'), []);
  assert.deepEqual(reexports.get('./ns.js'), []);

  const mixed = parseImports(`import d, { a, b as c } from './x.js';
import * as ns from './y.js';`);
  assert.deepEqual(mixed.get('./x.js'), ['default', 'a', 'b']);
  assert.deepEqual(mixed.get('./y.js'), []);
});

test('vm-loader: 注释行与副作用 import 之后的 stub 注入不缺 __default', async () => {
  const F = 'tests/helpers/vm-fixtures';
  const mod = await loadModule(`${F}/comment-and-side.js`, {
    stubs: { [`${F}/dep.js`]: { val: 9, helper: () => 'h' } },
  });
  assert.equal(mod.result, '9:h');
});

test('vm-loader: export ... from 真实链路求值（命名重导出 + export *）', async () => {
  const F = 'tests/helpers/vm-fixtures';
  const mod = await loadModule(`${F}/reexport-consumer.js`);
  assert.equal(mod.out, '42|ok|ok');
});

test('vm-loader: 环状依赖（fixture 环与仓内 sftp↔file-transfer）通过单次 link/evaluate', async () => {
  const F = 'tests/helpers/vm-fixtures';
  const cycleSeen = new Map();
  const cycle = await loadModule(`${F}/cycle-a.js`, {
    onModule: (resolved, namespace) => cycleSeen.set(resolved, namespace),
  });
  assert.equal(cycle.probe(), 'AA');
  assert.equal(cycleSeen.get(`${F}/cycle-a.js`), cycle);
  assert.equal(cycleSeen.get(`${F}/cycle-b.js`).readA(), 'A');

  const mk = () => ({ __default: {}, __fallback: () => () => {} });
  const stubs = {
    'src/modules/core.js': mk(),
    'src/shared/icons.js': mk(),
    'src/shared/menu-spec.js': mk(),
    'src/shared/format.js': mk(),
    'src/modules/keymap.js': mk(),
    'src/modules/hosts.js': mk(),
    'src/modules/remote-editor.js': mk(),
    'src/modules/overlay-manager.js': mk(),
    'src/modules/commands.js': mk(),
    'src/modules/interaction.js': mk(),
  };
  const seen = new Map();
  const sftp = await loadModule('src/modules/sftp.js', {
    stubs,
    onModule: (resolved, namespace) => seen.set(resolved, namespace),
  });
  assert.equal(sftp.fileParent('/a/b/c'), '/a/b');
  const ft = seen.get('src/modules/file-transfer.js');
  assert.ok(ft, 'file-transfer.js 应作为共享模块图中的真实模块被求值');
  assert.equal(typeof ft.registerUploadTask, 'function');
});

test('vm-loader: 菱形依赖共享模块单例（并发 link 下只实例化/求值一次，B/C 共享 D 状态）', async () => {
  const F = 'tests/helpers/vm-fixtures';
  const seen = new Map();
  const mod = await loadModule(`${F}/diamond-a.js`, {
    onModule: (resolved, namespace) => seen.set(resolved, namespace),
  });
  assert.equal(mod.dLoads, 1, 'diamond-d.js 顶层只能执行 1 次');
  assert.equal(mod.first, 1);
  assert.equal(mod.second, 2);
  assert.equal(mod.shared, true);
  // B/C 看到的应是同一个 D namespace 与同一份可变 state
  const b = seen.get(`${F}/diamond-b.js`);
  const c = seen.get(`${F}/diamond-c.js`);
  assert.ok(b && c);
  assert.equal(b.bumpB(), 3);
  assert.equal(c.bumpC(), 4);
});

