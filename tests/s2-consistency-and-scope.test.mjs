// 阶段 2 前端一致性与安全契约单元测试：
// 1. AI 工具调用范围参数规范化与 fail-closed 强校验（runScope / linkedSessions / hostKey）
// 2. SFTP 变更操作失败（不再自动重放）的错误反馈、不确定结果刷新目录
// 3. 凭据加密保存失败与配置/AI 历史损坏保护态错误的交互反馈与状态保护
// Run: node --experimental-vm-modules --test tests/s2-consistency-and-scope.test.mjs
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { loadModule } from './helpers/vm-module-loader.mjs';
import { harness as sftpHarness } from '../e2e/helpers/file-tools-harness.mjs';
import { buildScopedToolPayload, normalizeScopeStrings } from '../src/modules/ai-agent-run/run-guard.js';
import { isUncertainSftpError } from '../src/shared/sftp-error.js';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

async function collectJsFiles(dir) {
  const out = [];
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...(await collectJsFiles(full)));
    else if (ent.isFile() && ent.name.endsWith('.js') && !ent.name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

/* ========================================================================== *
 * 1. AI 工具调用范围参数规范化与 fail-closed 审计
 * ========================================================================== */

test('AI scope: buildScopedToolPayload 强制规范化并覆盖非法字段，返回不可变快照副本', () => {
  const scopeInput = [' h1 ', 'h2', 'h1'];
  const sessionsInput = [' s1 ', 's2', 's1'];
  const res = buildScopedToolPayload(
    {
      tool: 'exec',
      args: { cmd: 'uptime' },
      // 即使上游 req 携带畸形字段，也必须被强行覆盖
      runScope: 'not-an-array',
      linkedSessions: { broken: true },
      hostKey: 'evil-host',
      sessionId: 'evil-sid',
    },
    {
      sessionId: ' s1 ',
      hostKey: ' h1 ',
      runScope: scopeInput,
      linkedSessions: sessionsInput,
    },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.payload.runScope, ['h1', 'h2']);
  assert.deepEqual(res.payload.linkedSessions, ['s1', 's2']);
  assert.equal(res.payload.hostKey, 'h1');
  assert.equal(res.payload.sessionId, 's1');
  assert.equal(res.payload.tool, 'exec');

  // 后续修改外部可变数组不得污染已构造载荷
  scopeInput.length = 0;
  sessionsInput.length = 0;
  assert.deepEqual(res.payload.runScope, ['h1', 'h2']);
  assert.deepEqual(res.payload.linkedSessions, ['s1', 's2']);
});

test('AI scope: buildScopedToolPayload 对缺失/非数组/混合类型元素/越界参数 fail-closed 拒绝', () => {
  assert.equal(normalizeScopeStrings('h1'), null);
  assert.equal(normalizeScopeStrings(null), null);
  // 混合类型/含空元素必须整组拒绝，绝不清洗放行
  assert.equal(normalizeScopeStrings(['h1', 42]), null);
  assert.equal(normalizeScopeStrings(['h1', null]), null);
  assert.equal(normalizeScopeStrings(['h1', '']), null);
  assert.equal(normalizeScopeStrings(['h1', '   ']), null);
  assert.deepEqual(normalizeScopeStrings([' h1 ', 'h2', 'h1']), ['h1', 'h2']);

  const badScopes = [undefined, null, 'h1', {}, [], [123, ''], ['h1', 42], ['h1', ''], ['h1', null]];
  for (const runScope of badScopes) {
    const r = buildScopedToolPayload({ tool: 'read_file' }, {
      sessionId: 's1',
      hostKey: 'h1',
      runScope,
      linkedSessions: ['s1'],
    });
    assert.equal(r.ok, false, `畸形 runScope 必须被拒绝: ${JSON.stringify(runScope)}`);
    assert.equal(r.error.code, 'out_of_scope');
  }

  // hostKey 不在 runScope 内
  const oob = buildScopedToolPayload({ tool: 'read_file' }, {
    sessionId: 's1',
    hostKey: 'h-other',
    runScope: ['h1'],
    linkedSessions: ['s1'],
  });
  assert.equal(oob.ok, false);
  assert.equal(oob.error.code, 'out_of_scope');

  // linkedSessions 非法、混合类型或不含 sessionId
  for (const linkedSessions of [undefined, null, 's1', [], ['s2'], ['s1', 99], ['s1', ''], ['s1', null]]) {
    const r = buildScopedToolPayload({ tool: 'read_file' }, {
      sessionId: 's1',
      hostKey: 'h1',
      runScope: ['h1'],
      linkedSessions,
    });
    assert.equal(r.ok, false, `畸形 linkedSessions 必须被拒绝: ${JSON.stringify(linkedSessions)}`);
    assert.equal(r.error.code, 'host_not_linked');
  }
});

test('AI scope: runAgentSend 发起的所有 ai:tool-exec / ai:rollback-edit 均必带有效数组范围与 hostKey', async () => {
  const hosts = [
    { id: 'h1', name: 'web-a', host: '10.0.0.1', username: 'root', port: 22, group: 'prod' },
    { id: 'h2', name: 'db-b', host: '10.0.0.2', username: 'root', port: 22, group: 'prod' },
  ];
  const state = {
    hosts,
    settings: { ai: { model: 'gpt-4o', defaultExecMode: 'auto' } },
    sessions: new Map(),
    activeThreadId: 't1',
    aiThreads: new Map(),
  };
  const thread = { id: 't1', title: '巡检', scope: ['h1', 'h2'], execMode: 'auto', history: [], allowlist: [], taint: [] };
  state.aiThreads.set(thread.id, thread);

  const linkPool = new Map([
    ['h1', { hostKey: 'h1', hostId: 'h1', status: 'connected', sessionId: 'sid-1', refs: 1 }],
    ['h2', { hostKey: 'h2', hostId: 'h2', status: 'connected', sessionId: 'sid-2', refs: 1 }],
  ]);

  const ipcCalls = [];
  let adapterCfg = null;

  const runner = await loadModule('src/modules/ai-agent-run/runner.js', {
    stubs: {
      'src/modules/core.js': {
        api: async (channel, payload) => {
          ipcCalls.push({ channel, payload });
          if (channel === 'ai:tool-exec') return { status: 'done', output: 'ok' };
          if (channel === 'ai:rollback-edit') return { status: 'done', restoredSha: 'abc123456789' };
          return {};
        },
        state,
        toast: () => {},
      },
      'src/modules/ai-agent.js': {
        buildHostSystemPrompt: () => 'sys',
        runAgentTurn: async ({ execTool }) => {
          // 刻意在 req 上混入非法 scope 字段，验证 runner 仍 100% 传递规范化数组
          const r1 = await execTool({
            tool: 'read_file',
            args: { host: 'web-a', path: '/etc/hosts' },
            runScope: 'poison',
            linkedSessions: 123,
            hostKey: 'evil',
          });
          assert.equal(r1.status, 'done');
          const r2 = await adapterCfg.onRollbackEdit({
            step: { hostName: 'db-b', args: { host: 'db-b' } },
            written: { path: '/etc/my.cnf', writtenSha: 'deadbeef' },
          });
          assert.equal(r2.status, 'done');
        },
      },
      'src/modules/ai-agent-ui.js': {
        createAgentAdapter: (cfg) => {
          adapterCfg = cfg;
          return { stepStart() {}, stepEnd() {} };
        },
        createAiNoticeElement: (o) => o,
      },
      'src/modules/ai-links.js': {
        clearThreadLinks: async () => {},
        ensureScopeOwners: async () => {},
        reviveLink: async () => ({ ok: false }),
        unlinkHost: async () => {},
      },
      'src/modules/terminal.js': { readTerminalLines: () => '' },
      'src/modules/ai-agent-run/bridge.js': {
        bridge: {
          renderAiMessage() {},
          appendToThreadView() {},
          trimAiHistory() {},
          refreshThreadUi() {},
          setAiBusy() {},
          setTurnScope() {},
          mountAgentStep: () => null,
          refreshLiveSteps() {},
          aiStickScroll() {},
          recordThreadEntry() {},
          beginAiTurn: () => 1,
          endAiTurn() {},
          recordAgentEditWritten() {},
          recordAgentToolStep() {},
          refreshThreadScopeChips() {},
        },
      },
      'src/modules/ai-agent-run/scope-controller.js': {
        addGrant() {},
        addTaint() {},
        refreshAgentHostBar() {},
        redrawTargetMenu() {},
        resetScopeGuards() {},
        sudoCache: new Map(),
      },
      'src/modules/ai-agent-run/chat.js': {
        agentChat: async () => ({}),
        EXEC_MODE_LABELS: { manual: '手动确认', auto: '自动执行', full: '完全托管' },
      },
      'src/modules/ai-agent-run/sessions.js': {
        connectedSessionForKey: (k) => {
          const l = linkPool.get(k);
          const h = hosts.find((x) => x.id === k);
          return l?.status === 'connected' ? { sessionId: l.sessionId, host: h } : null;
        },
        hostForKey: (k) => hosts.find((x) => x.id === k) || null,
        hostUnreachableReason: () => null,
        terminalForHost: () => null,
      },
    },
    globals: {
      AbortController,
      crypto: { randomUUID: () => 'uuid-1' },
    },
  });

  await runner.runAgentSend(thread, { session: null }, { content: '检查', display: '检查', md: false });

  const scopedCalls = ipcCalls.filter((c) => c.channel === 'ai:tool-exec' || c.channel === 'ai:rollback-edit');
  assert.equal(scopedCalls.length, 2, '应分别发出 1 次 ai:tool-exec 和 1 次 ai:rollback-edit');
  for (const { channel, payload } of scopedCalls) {
    assert.ok(Array.isArray(payload.runScope) && payload.runScope.length > 0, `${channel} 必带非空 runScope 数组`);
    assert.ok(payload.runScope.every((x) => typeof x === 'string' && x.length > 0), `${channel} runScope 元素均为非空字符串`);
    assert.ok(Array.isArray(payload.linkedSessions) && payload.linkedSessions.length > 0, `${channel} 必带非空 linkedSessions 数组`);
    assert.ok(payload.linkedSessions.every((x) => typeof x === 'string' && x.length > 0), `${channel} linkedSessions 元素均为非空字符串`);
    assert.equal(typeof payload.hostKey, 'string', `${channel} 必带字符串 hostKey`);
    assert.ok(payload.runScope.includes(payload.hostKey), `${channel} hostKey 必命中 runScope`);
    assert.ok(payload.linkedSessions.includes(payload.sessionId), `${channel} sessionId 必命中 linkedSessions`);
  }
  assert.deepEqual([...scopedCalls[0].payload.runScope], ['h1', 'h2']);
  assert.equal(scopedCalls[0].payload.hostKey, 'h1');
  assert.equal(scopedCalls[1].payload.hostKey, 'h2');

  // 回合结束后（thread.agentRun === null）：
  // 1) 目标主机仍在当前对话实时范围内且连接有效 -> 合法撤销仍通过，且携带实时 runScope/linkedSessions
  assert.equal(thread.agentRun, null);
  const postTurnOk = await adapterCfg.onRollbackEdit({
    step: { hostKey: 'h1', hostName: 'web-a', args: { host: 'web-a' } },
    written: { path: '/etc/hosts', writtenSha: '112233' },
  });
  assert.equal(postTurnOk.status, 'done', '回合结束后主机仍在当前对话范围内，合法撤销应通过');
  assert.equal(ipcCalls.filter((c) => c.channel === 'ai:rollback-edit').length, 2);

  // 2) 目标主机已从当前对话移出（thread.scope 不再含 h2）-> 必须按实时范围拒绝，不发任何 IPC
  thread.scope = ['h1'];
  const beforeCalls = ipcCalls.length;
  const postTurnOutOfScope = await adapterCfg.onRollbackEdit({
    step: { hostKey: 'h2', hostName: 'db-b', args: { host: 'db-b' } },
    written: { path: '/etc/my.cnf', writtenSha: 'deadbeef' },
  });
  assert.equal(postTurnOutOfScope.status, 'error');
  assert.equal(postTurnOutOfScope.code, 'out_of_scope', '移出对话的主机不得借旧回合快照回滚');
  assert.match(postTurnOutOfScope.message, /不在当前对话允许范围/);
  assert.equal(ipcCalls.length, beforeCalls, '越界回滚不得发出后端 IPC');

  // 3) 原始 thread.scope 含混合类型元素（['h1', 42]）：绝不经 threadScope() 清洗放行，回滚与回合启动均直接拒绝
  thread.scope = ['h1', 42];
  const mixedRollback = await adapterCfg.onRollbackEdit({
    step: { hostKey: 'h1', hostName: 'web-a', args: { host: 'web-a' } },
    written: { path: '/etc/hosts', writtenSha: '112233' },
  });
  assert.equal(mixedRollback.status, 'error');
  assert.equal(mixedRollback.code, 'out_of_scope', '原始 thread.scope 含非字符串元素时回滚必须 fail-closed 拒绝');
  assert.equal(ipcCalls.length, beforeCalls, '混合类型 scope 回滚不得发出后端 IPC');

  const mixedSend = await runner.runAgentSend(thread, { session: null }, { content: '再查一次', display: '再查一次', md: false });
  assert.equal(mixedSend?.status, 'error');
  assert.equal(mixedSend?.code, 'out_of_scope', '原始 thread.scope 含非字符串元素时回合入口必须 fail-closed 拒绝');
  assert.equal(ipcCalls.length, beforeCalls, '混合类型 scope 回合启动不得发出后端 IPC');
});

test('AI scope: 静态审计全前端生产代码不存在绕过 buildScopedToolPayload 的 ai:tool-exec / ai:rollback-edit 调用', async () => {
  const files = await collectJsFiles(path.join(ROOT, 'src'));
  const hits = [];
  for (const file of files) {
    const src = await readFile(file, 'utf8');
    if (/api\(\s*['"]ai:(tool-exec|rollback-edit)['"]/.test(src)) {
      hits.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual(hits, ['src/modules/ai-agent-run/runner.js'], '仅允许 runner.js 发起 ai:tool-exec / ai:rollback-edit');
  const runnerSrc = await readFile(path.join(ROOT, 'src/modules/ai-agent-run/runner.js'), 'utf8');
  assert.match(runnerSrc, /api\('ai:tool-exec',\s*built\.payload\)/);
  assert.match(runnerSrc, /executeLiveRollback\(/);
  assert.match(runnerSrc, /invokeRollback:\s*\(payload\)\s*=>\s*api\('ai:rollback-edit',\s*payload\)/);
});

/* ========================================================================== *
 * 2. SFTP 变更操作失败（不重放）交互反馈与不确定结果刷新
 * ========================================================================== */

test('SFTP error: isUncertainSftpError 精准区分通道超时/断连与确定性业务错误', () => {
  for (const msg of [
    'Timeout',
    'SFTP request timed out',
    'session closed',
    'write channel closed',
    'sender dropped',
    'SendError: channel closed',
    'UnexpectedEof',
    'broken pipe',
    '连接超时',
    '连接已关闭',
  ]) {
    assert.equal(isUncertainSftpError(msg), true, `应识别为不确定结果: ${msg}`);
    assert.equal(isUncertainSftpError(new Error(msg)), true);
  }
  for (const msg of ['Permission denied', 'File exists', 'No such file', '名称不能为空']) {
    assert.equal(isUncertainSftpError(msg), false, `不应误判确定性错误: ${msg}`);
  }
});

test('SFTP mutation: rename 超时失败提示结果不确定并强制刷新目录；确定性错误不无谓刷新且保留输入框', async () => {
  let renameErr = 'SFTP Timeout';
  const h = await sftpHarness('sftp', {
    invoke: async (channel, payload) => {
      if (channel === 'sftp:rename') throw new Error(renameErr);
      if (channel === 'sftp:list') return { path: payload.path, entries: [{ name: 'after-timeout.txt', dir: false, size: 1 }] };
      return [];
    },
  });
  h.connect('s1', '/work');
  const pane = h.mkPane('s1', { cwd: '/work', entries: [{ name: 'old.txt', dir: false, size: 1 }] });
  h.module.buildFilePane(pane);

  // 1) 超时（结果不确定）：弹错误提示 + 自动刷新目录让用户确认远端真实状态
  h.module.startRename({ name: 'old.txt', dir: false }, pane);
  pane.el.querySelector('.fp-mkdir-name').value = 'new.txt';
  await pane.el.querySelector('.fp-mkdir-ok').click();

  assert.equal(h.calls.filter((c) => c.channel === 'sftp:rename').length, 1, '前端不自动重放 rename');
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:list').length, 1, '超时失败应刷新目录确认远端状态');
  assert.ok(h.toasts.some(([m, k]) => k === 'error' && m.includes('结果不确定') && m.includes('Timeout')));

  // 2) 确定性错误（Permission denied）：弹错误提示，不无谓刷目录，保留 renameMode 与输入方便修改
  h.calls.length = 0;
  h.toasts.length = 0;
  renameErr = 'Permission denied';
  h.module.startRename({ name: 'after-timeout.txt', dir: false }, pane);
  pane.el.querySelector('.fp-mkdir-name').value = 'locked.txt';
  await pane.el.querySelector('.fp-mkdir-ok').click();

  assert.equal(h.calls.filter((c) => c.channel === 'sftp:list').length, 0, '确定性错误无需刷新目录');
  assert.equal(pane.el.querySelector('.fp-mkdir-name').value, 'locked.txt', '保留用户输入');
  assert.ok(pane.renameMode, '保留重命名态便于直接修改重试');
  assert.ok(h.toasts.some(([m, k]) => k === 'error' && m.includes('Permission denied') && !m.includes('结果不确定')));
});

test('SFTP mutation: mkdir 与 chmod 命中通道死亡错误时提示结果不确定并刷新目录', async () => {
  const h = await sftpHarness('sftp', {
    invoke: async (channel, payload) => {
      if (channel === 'sftp:mkdir') throw new Error('session closed');
      if (channel === 'sftp:chmod') throw new Error('UnexpectedEof');
      if (channel === 'sftp:list') return { path: payload.path, entries: [{ name: 'created-maybe', dir: true, mode: 0o755 }] };
      return [];
    },
  });
  h.connect('s1', '/srv');
  const pane = h.mkPane('s1', { cwd: '/srv', entries: [{ name: 'app.sh', dir: false, mode: 0o644 }] });
  h.module.buildFilePane(pane);

  // mkdir 超时/通道死亡
  h.module.startMkdir(pane);
  pane.el.querySelector('.fp-mkdir-name').value = 'created-maybe';
  await pane.el.querySelector('.fp-mkdir-ok').click();
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:mkdir').length, 1);
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:list').length, 1, 'mkdir 不确定失败后刷新目录');
  assert.ok(h.toasts.some(([m, k]) => k === 'error' && m.includes('新建目录失败') && m.includes('结果不确定') && m.includes('session closed')));

  // chmod 通道死亡
  h.calls.length = 0;
  h.toasts.length = 0;
  h.module.startChmod({ name: 'app.sh', dir: false, mode: 0o644 }, pane);
  pane.el.querySelector('.fp-chmod-octal').value = '0755';
  await pane.el.querySelector('.fp-chmod-ok').click();
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:chmod').length, 1);
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:list').length, 1, 'chmod 不确定失败后刷新目录');
  assert.ok(h.toasts.some(([m, k]) => k === 'error' && m.includes('修改权限失败') && m.includes('结果不确定') && m.includes('UnexpectedEof')));
});

test('SFTP mutation: upload 超时失败不重放、标记不确定提示并刷新目录', async () => {
  const h = await sftpHarness('sftp', {
    invoke: async (channel, payload) => {
      if (channel === 'sftp:upload') throw new Error('Timeout waiting for SFTP response');
      if (channel === 'sftp:list') return { path: payload.path, entries: [] };
      return [];
    },
  });
  h.connect('s1', '/uploads');
  const pane = h.mkPane('s1', { cwd: '/uploads', entries: [] });
  const results = await h.module.uploadLocalPaths(['/tmp/release.tar.gz'], h.module.paneSnapshot(pane));

  assert.equal(h.calls.filter((c) => c.channel === 'sftp:upload').length, 1, 'upload 失败不自动重放');
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:list').length, 1, 'upload 失败后刷新目标目录');
  assert.equal(results[0].ok, false);
  assert.equal(results[0].uncertain, true);
  assert.ok(h.toasts.some(([m, k]) => k === 'error' && m.includes('release.tar.gz') && m.includes('结果不确定') && m.includes('Timeout')));
});

/* ========================================================================== *
 * 3. 凭据加密保存失败与配置/AI 历史损坏保护态错误反馈
 * ========================================================================== */

function makeDomMap() {
  const map = new Map();
  const makeEl = () => {
    const classes = new Set(['hidden']);
    return {
      value: '',
      textContent: '',
      checked: false,
      disabled: false,
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, f) => {
          const on = f === undefined ? !classes.has(c) : !!f;
          on ? classes.add(c) : classes.delete(c);
          return on;
        },
        contains: (c) => classes.has(c),
      },
      focus() { this.focused = true; },
      querySelector: () => null,
      addEventListener() {},
    };
  };
  const $ = (sel) => {
    if (!map.has(sel)) map.set(sel, makeEl());
    return map.get(sel);
  };
  return { $, map };
}

test('persistence: 主机保存遇凭据加密失败/配置损坏保护态时，不关窗、不丢失表单、展示内联横幅与错误 toast', async () => {
  for (const errText of [
    '凭据加密失败：系统钥匙串不可用，拒绝明文降级写入',
    '配置文件处于损坏保护态，已阻止覆写原文件 (/tmp/config.json)',
  ]) {
    const { $ } = makeDomMap();
    const toasts = [];
    let closed = 0;
    let refreshed = 0;
    const state = { hosts: [{ id: 'existing', name: 'old' }], pickedKey: null };

    const mod = await loadModule('src/modules/hosts/modal-save.js', {
      stubs: {
        'src/modules/core.js': {
          $,
          api: async (channel) => {
            if (channel === 'hosts:save') throw new Error(errText);
            return [];
          },
          closeModal: () => { closed += 1; },
          state,
          toast: (msg, kind) => toasts.push({ msg, kind }),
        },
        'src/modules/hosts/refresh.js': {
          refreshHosts: async () => { refreshed += 1; },
        },
        'src/modules/hosts/modal-form.js': {
          MASKED_SECRET: '••••••••',
          addHostTag: () => {},
        },
        'src/modules/hosts/modal-state.js': {
          hostForm: {
            jumpIds: [],
            tags: ['prod'],
            secrets: {
              password: { has: false, mask: '', plain: null },
              passphrase: { has: false, mask: '', plain: null },
              clearPrivateKey: false,
            },
          },
        },
      },
    });

    $('#host-protocol').value = 'ssh';
    $('#host-name').value = 'prod-web-01';
    $('#host-host').value = '10.0.1.10';
    $('#host-port').value = '22';
    $('#host-username').value = 'deploy';
    $('#host-auth').value = 'password';
    $('#host-password').value = 'TopSecret#2026';

    await mod.saveHostModal();

    assert.equal(closed, 0, '保存失败不得关闭主机编辑弹窗');
    assert.equal(refreshed, 0, '保存失败不得刷新覆盖主机列表');
    assert.deepEqual(state.hosts, [{ id: 'existing', name: 'old' }], '内存主机列表保持原样');
    assert.equal($('#host-password').value, 'TopSecret#2026', '表单中输入的密码必须保留');
    assert.equal($('#host-name').value, 'prod-web-01', '表单中输入的名称必须保留');
    assert.equal($('#host-form-error-banner').classList.contains('hidden'), false, '内联错误横幅必须可见');
    assert.ok($('#host-form-error-text').textContent.includes(errText), '内联错误横幅应含后端失败原因');
    assert.ok(toasts.some((t) => t.kind === 'error' && t.msg.includes(errText)), '必须弹出错误 toast');
  }
});

test('persistence: 设置保存（常规/AI 凭据）遇加密失败或保护态时，不关窗、不污染 state.settings、保留草稿并提示错误', async () => {
  // 1) AI 设置保存（API Key 加密失败）
  const { $ } = makeDomMap();
  const toasts = [];
  let aiClosed = 0;
  const origSettings = {
    ai: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKeySet: false },
  };
  const state = {
    settings: structuredClone(origSettings),
    aiSelected: [{ id: 'gpt-4o', label: 'gpt-4o' }],
    aiModels: [{ id: 'gpt-4o', label: 'gpt-4o' }],
  };
  const aiPanel = await loadModule('src/modules/ai/settings-panel.js', {
    stubs: {
      'src/modules/core.js': {
        $,
        api: async (channel) => {
          if (channel === 'settings:save') throw new Error('凭据加密失败：密钥环拒绝写入');
          return {};
        },
        closeModal: () => { aiClosed += 1; },
        openModal: () => {},
        state,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/core/motion.js': { setFoldOpen: () => {} },
      'src/modules/ai/compact-guard.js': { detectSecretsViaIpc: async () => null, showAiSecretWarn: () => {} },
      'src/modules/ai/send.js': { aiSend: async () => {} },
      'src/modules/ai/bridge.js': {
        aiBridge: { renderModelChips() {}, renderModelSwitch() {}, refreshAgentHostBar() {} },
      },
      'src/modules/ai/config.js': {
        AI_TIMEOUT_DEFAULT_SEC: 90,
        AI_TIMEOUT_MAX_SEC: 600,
        AI_TIMEOUT_MIN_SEC: 10,
        aiDraftState: {},
        aiEndpointIdentity: () => '',
        aiTimeoutSec: () => 90,
        draftEndpoint: () => ({}),
        invalidateAiApiKeyReveal() {},
        onAiApiKeyInput() {},
        onAiEndpointChange() {},
        readAiDraft: () => ({
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o',
          apiKey: 'sk-live-secret-key',
          clearApiKey: false,
          useSavedApiKey: false,
        }),
        resetModelFetchButton() {},
        savedAi: () => ({}),
        savedModels: () => [],
      },
    },
  });

  $('#ai-provider').value = 'openai';
  $('#ai-timeout').value = '90';
  $('#ai-apikey').value = 'sk-live-secret-key';
  $('#ai-default-exec-mode').value = 'auto';
  await aiPanel.saveAiSettings();

  assert.equal(aiClosed, 0, 'AI 设置保存失败不得关闭弹窗');
  assert.deepEqual(state.settings, origSettings, 'state.settings 不得被污染');
  assert.equal($('#ai-apikey').value, 'sk-live-secret-key', '用户输入的 API Key 草稿必须保留');
  assert.ok(toasts.some((t) => t.kind === 'error' && t.msg.includes('凭据加密失败')));
});

test('persistence: 云账号保存遇加密失败/保护态时，不关表单、保留密钥输入与 state.cloudAccounts 并弹错误 toast', async () => {
  const { $ } = makeDomMap();
  const toasts = [];
  const state = {
    cloudAccounts: [{ id: 'acc-0', vendor: 'aliyun', label: '已有账号', keyId: 'LTAI***' }],
    cloudEditing: { id: 'acc-0', vendor: 'aliyun', secretSet: true },
  };
  let refreshed = 0;

  const cloud = await loadModule('src/modules/cloud.js', {
    stubs: {
      'src/modules/core.js': {
        $,
        PROVIDER_LABEL: { tencent: '腾讯云', aliyun: '阿里云' },
        api: async (channel) => {
          if (channel === 'cloud:saveAccount') throw new Error('凭据加密失败：无法加密云账号 Secret');
          if (channel === 'cloud:accounts') { refreshed += 1; return { accounts: [] }; }
          return null;
        },
        askConfirm: async () => true,
        closeModal: () => {},
        state,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/core/motion.js': {
        prefersReducedMotion: () => true,
        setFoldOpen: () => {},
        syncSegmentedThumb: () => {},
      },
      'src/modules/overlay-manager.js': { closeOverlay: () => {}, openOverlay: () => {} },
      'src/modules/terminal.js': { connectHost: () => {} },
      'src/modules/hosts.js': { refreshHosts: async () => {}, secretMask: () => '***' },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/shared/credential-paste.js': { classifyCloudCredential: () => null },
      'src/shared/icons.js': { icon: () => '' },
    },
    globals: {
      document: { createElement: () => ({}) },
      CSS: { escape: (s) => String(s) },
    },
  });

  $('#cloud-form-vendor').value = 'aliyun';
  $('#cloud-form-label').value = '生产阿里云';
  $('#cloud-form-keyid').value = 'LTAI5tNEWKEY';
  $('#cloud-form-secret').value = 'SuperSecretCloudKey';
  $('#cloud-form-endpoint').value = '';

  await cloud.saveCloudAccountFromForm();

  assert.equal(refreshed, 0, '保存失败不得触发列表刷新');
  assert.deepEqual(state.cloudEditing, { id: 'acc-0', vendor: 'aliyun', secretSet: true }, '表单编辑上下文不得丢失');
  assert.equal($('#cloud-form-secret').value, 'SuperSecretCloudKey', '表单输入的 Secret 必须保留');
  assert.equal(state.cloudAccounts.length, 1, '已有云账号内存列表不受破坏');
  assert.ok(toasts.some((t) => t.kind === 'error' && t.msg.includes('凭据加密失败')));
});

test('persistence: AI 线程保存/删除/读取保护态均清晰提示错误且保留内存会话；纯 Web 预览无 IPC 保持静默', async () => {
  const toasts = [];
  let saveImpl = async () => ({ evicted: [] });
  let deleteImpl = async () => ({});
  let loadImpl = async () => ({ threads: [], maxThreads: 50, degraded: false });

  const state = {
    aiThreads: new Map(),
    activeThreadId: 'th-1',
  };
  const th = {
    id: 'th-1',
    title: '排查数据库',
    scope: ['h1'],
    execMode: 'manual',
    history: [{ role: 'user', content: '查慢日志' }],
    entries: [{ kind: 'message', role: 'user', text: '查慢日志' }],
    updatedAt: 1000,
  };
  state.aiThreads.set(th.id, th);

  const threads = await loadModule('src/modules/ai/threads.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel, payload) => {
          if (channel === 'ai:threadsSave') return saveImpl(payload);
          if (channel === 'ai:threadsDelete') return deleteImpl(payload);
          if (channel === 'ai:threads') return loadImpl(payload);
          return {};
        },
        state,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/ai/config.js': { AI_DOM_LIMIT: 200, AI_HISTORY_LIMIT: 40 },
      'src/modules/ai/confirm-anchor.js': { releaseConfirmAnchor() {}, syncConfirmAnchorForActiveThread() {} },
      'src/modules/ai/live-steps.js': { ensureLiveSteps: () => ({ __list: { appendChild() {} } }), refreshLiveSteps() {} },
      'src/modules/ai/turn-dom.js': { markTurnNode() {}, paintTurnMeta() {} },
      'src/modules/ai/bridge.js': {
        aiBridge: {
          ensureThreadContainer: () => null,
          aiStickScroll() {},
          switchAiThread() {},
          refreshThreadUi() {},
        },
      },
      'src/modules/ai-links.js': { clearThreadLinks() {} },
    },
  });

  // 1) ai:threads 返回 degraded: true 保护态：明确提示，不破坏当前内存会话
  loadImpl = async () => ({
    threads: [],
    maxThreads: 50,
    degraded: true,
    error: 'ai-threads.json 解析失败，已进入保护态禁止覆写原文件',
  });
  const count = await threads.loadAiThreadsFromDisk();
  assert.equal(count, 0);
  assert.equal(state.aiThreads.get('th-1'), th, '保护态读取不得破坏内存会话');
  assert.ok(toasts.some((t) => t.kind === 'error' && t.msg.includes('保护态') && t.msg.includes('ai-threads.json')));

  // 2) ai:threadsSave 落盘被保护态拒绝：明确提示、保留内存与 dirty 标记（不丢失并发新增 dirty 项），恢复后再次 flush 仍落盘
  toasts.length = 0;
  const savedPayloads = [];
  const th2 = {
    id: 'th-2',
    title: '并发草稿',
    scope: [],
    execMode: 'manual',
    history: [{ role: 'user', content: '新消息' }],
    entries: [{ kind: 'message', role: 'user', text: '新消息' }],
    updatedAt: 2000,
  };
  state.aiThreads.set(th2.id, th2);
  let failSave = true;
  saveImpl = async (payload) => {
    savedPayloads.push(payload.thread.id);
    if (failSave) {
      // 模拟在途期间并发标记另一条会话为 dirty
      if (payload.thread.id === 'th-1') threads.scheduleThreadPersist(th2);
      throw new Error('AI 历史处于损坏保护态，已阻止覆写');
    }
    return { evicted: [] };
  };
  threads.scheduleThreadPersist(th);
  await threads.flushThreadPersist();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].kind, 'error');
  assert.match(toasts[0].msg, /保存 AI 对话失败.*损坏保护态/);
  assert.equal(state.aiThreads.get('th-1')?.history.length, 1, '保存失败不得丢失内存历史');

  // 后端恢复后再次 flush：原失败的 th-1 与并发新增的 th-2 均被提交落盘
  failSave = false;
  savedPayloads.length = 0;
  await threads.flushThreadPersist();
  assert.ok(savedPayloads.includes('th-1'), '保存失败的草稿必须保留 dirty 并在下次 flush 提交');
  assert.ok(savedPayloads.includes('th-2'), '并发新增的 dirty 项不得丢失');

  // 3) ai:threadsDelete 落盘被拒绝：明确提示错误并返回 false
  toasts.length = 0;
  deleteImpl = async () => { throw new Error('AI 历史处于损坏保护态，无法删除'); };
  const deletedOk = await threads.persistThreadsDelete(['th-old']);
  assert.equal(deletedOk, false, '后端拒绝删除时应返回 false');
  assert.ok(toasts.some((t) => t.kind === 'error' && t.msg.includes('删除 AI 对话记录失败') && t.msg.includes('损坏保护态')));

  // 4) 纯 Web 预览（无 window.nebula.invoke 的 TypeError）：静默不弹误报
  toasts.length = 0;
  saveImpl = async () => { throw new TypeError("Cannot read properties of undefined (reading 'invoke')"); };
  threads.scheduleThreadPersist(th);
  await threads.flushThreadPersist();
  assert.equal(toasts.length, 0, '纯 Web 预览无 IPC 时不应弹误报 toast');
});

test('persistence: 保护态拒绝删除 AI 对话时，deleteAiThread 完好保留本地对话、活动态、DOM 与链接', async () => {
  const toasts = [];
  let clearedLinks = 0;
  let releasedAnchors = 0;
  let removedDom = 0;
  let allowDelete = false;

  const th1 = {
    id: 'th-1',
    title: '排查线上故障',
    scope: ['h1'],
    history: [{ role: 'user', content: '看日志' }],
    entries: [],
    updatedAt: 2000,
    containerEl: { remove() { removedDom += 1; }, classList: { toggle() {}, contains: () => false } },
  };
  const th2 = {
    id: 'th-2',
    title: '另一条对话',
    scope: [],
    history: [],
    entries: [],
    updatedAt: 1000,
    containerEl: { remove() { removedDom += 1; }, classList: { toggle() {}, contains: () => false } },
  };
  const state = {
    aiThreads: new Map([[th1.id, th1], [th2.id, th2]]),
    activeThreadId: th1.id,
    hosts: [],
    settings: {},
  };

  const threadUi = await loadModule('src/modules/ai/thread-ui.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel) => {
          if (channel === 'ai:threadsDelete') {
            if (!allowDelete) throw new Error('AI 历史处于损坏保护态，已阻止删除');
            return { ok: true };
          }
          return {};
        },
        askConfirm: async () => true,
        askPrompt: async () => null,
        state,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/ai/bridge.js': { aiBridge: { refreshAgentHostBar() {}, refreshAiEmptyGuide() {} } },
      'src/modules/ai/config.js': { AI_DOM_LIMIT: 200, AI_HISTORY_LIMIT: 40, aiMaxThreads: () => 50 },
      'src/modules/ai/confirm-anchor.js': {
        releaseConfirmAnchor: () => { releasedAnchors += 1; },
        syncConfirmAnchorForActiveThread() {},
      },
      'src/modules/ai/context-meter.js': { updateAiContextIndicator() {} },
      'src/modules/ai/drawer.js': {
        isAiDrawerOpen: () => false,
        renderAiDrawer() {},
        softDeleteThreads: async () => 0,
      },
      'src/modules/ai/live-steps.js': { ensureLiveSteps: () => ({ __list: { appendChild() {} } }), refreshLiveSteps() {} },
      'src/modules/ai/message-dom.js': {
        aiBodyOf: () => null,
        isAiPinned: () => true,
        refreshAiCodeActions() {},
        restoreThreadScroll() {},
      },
      'src/modules/ai/stream.js': { renderAiMessage() {}, setAiBusy() {} },
      'src/modules/ai/thread-scope.js': { refreshThreadScopeChips() {} },
      'src/modules/ai/turn-dom.js': {
        buildTurnFoldFragment: () => null,
        createTurnGroup: () => null,
        fmtClock: () => '',
        markTurnNode() {},
        paintTurnMeta() {},
        setTurnScopeOnGroup() {},
      },
      'src/modules/ai/turn-end.js': { attachTurnFoldHead() {}, finalizeTurnConclusion() {} },
      'src/modules/ai-composer.js': { createChipElement: () => null, getComposerDraft: () => '', setComposerSegs() {} },
      'src/modules/ai-agent-run.js': { refreshAgentHostBar() {} },
      'src/modules/ai-links.js': { clearThreadLinks: () => { clearedLinks += 1; } },
    },
  });

  // 1) 保护态拒绝删除：对话、活动态、DOM、会话链接与确认锚点全部完好保留
  const okDenied = await threadUi.deleteAiThread(th1.id);
  assert.equal(okDenied, false);
  assert.equal(state.aiThreads.has(th1.id), true, '保护态拒绝删除时本地对话必须保留');
  assert.equal(state.activeThreadId, th1.id, '活动对话不得被切换');
  assert.equal(clearedLinks, 0, '不得断开会话关联');
  assert.equal(releasedAnchors, 0, '不得释放待确认卡锚点');
  assert.equal(removedDom, 0, '不得移除对话 DOM 容器');
  assert.ok(toasts.some((t) => t.kind === 'error' && t.msg.includes('损坏保护态')));

  // 2) 后端恢复后允许删除：正常移除并切换到剩余对话
  allowDelete = true;
  const okDeleted = await threadUi.deleteAiThread(th1.id);
  assert.equal(okDeleted, true);
  assert.equal(state.aiThreads.has(th1.id), false);
  assert.equal(state.activeThreadId, th2.id);
  assert.equal(clearedLinks, 1);
  assert.equal(removedDom, 1);
});

test('persistence: 仅有 2 条对话时并发触发删除，串行删除队列确保前后端剩余 100% 一致（前端 1 条、后端仅删 1 条）', async () => {
  const backendThreads = new Set(['th-1', 'th-2']);
  const deleteCalls = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

  const makeThread = (id, title, updatedAt) => ({
    id,
    title,
    scope: [],
    history: [{ role: 'user', content: title }],
    entries: [],
    updatedAt,
    containerEl: { remove() {}, classList: { toggle() {}, contains: () => false } },
  });
  const th1 = makeThread('th-1', '对话 1', 2000);
  const th2 = makeThread('th-2', '对话 2', 1000);
  const state = {
    aiThreads: new Map([[th1.id, th1], [th2.id, th2]]),
    activeThreadId: th1.id,
    hosts: [],
    settings: {},
  };

  const drawer = await loadModule('src/modules/ai/drawer.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel, payload) => {
          if (channel === 'ai:threadsDelete') {
            deleteCalls.push([...payload.ids]);
            if (deleteCalls.length === 1) await firstGate;
            for (const id of payload.ids) backendThreads.delete(id);
            return { ok: true };
          }
          return {};
        },
        copyText: async () => true,
        showCtxMenu() {},
        state,
        toast: () => {},
      },
      'src/modules/core/motion.js': { cancelExitTransition() {}, runExitTransition() {} },
      'src/modules/core/glide.js': { bindGlideHighlight: () => ({ hide() {} }) },
      'src/modules/overlay-manager.js': { closeOverlay() {}, openOverlay() {} },
      'src/modules/ai/bridge.js': {
        aiBridge: {
          switchAiThread: (id) => { state.activeThreadId = id; },
          refreshThreadUi() {},
        },
      },
      'src/modules/ai/config.js': { AI_DOM_LIMIT: 200, AI_HISTORY_LIMIT: 40 },
      'src/modules/ai/confirm-anchor.js': { releaseConfirmAnchor() {}, syncConfirmAnchorForActiveThread() {} },
      'src/modules/ai/live-steps.js': { ensureLiveSteps: () => ({ __list: { appendChild() {} } }), refreshLiveSteps() {} },
      'src/modules/ai/turn-dom.js': { markTurnNode() {}, paintTurnMeta() {} },
      'src/modules/ai-links.js': { clearThreadLinks() {}, connectedAiHostKeys: () => [] },
    },
  });

  // 并发触发删除仅有的 2 条对话
  const p1 = drawer.softDeleteThreads(['th-1'], { label: '删除' });
  const p2 = drawer.softDeleteThreads(['th-2'], { label: '删除' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(deleteCalls.length, 1, '首条删除在途时，第二条必须排队不得并发发出 IPC');
  assert.deepEqual(deleteCalls[0], ['th-1']);

  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, 1);
  assert.equal(r2, 0, '只剩最后 1 条时第二条删除必须被阻止');
  assert.equal(deleteCalls.length, 1, '后端仅收到 1 次删除请求，绝不删光');
  assert.deepEqual([...state.aiThreads.keys()], ['th-2'], '前端剩余唯一对话 th-2');
  assert.deepEqual([...backendThreads], ['th-2'], '后端剩余对话集合与前端 100% 一致');
  assert.equal(state.aiThreads.get('th-2').history.length, 1, '保留的最后 1 条对话内容完好无损');
});

test('persistence: 删除请求在途时置顶触发自动保存，统一串行队列确保磁盘与前端均无复活记录', async () => {
  const diskThreads = new Map([
    ['th-1', { id: 'th-1', title: '待删对话', pinned: false }],
    ['th-2', { id: 'th-2', title: '保留对话', pinned: false }],
  ]);
  const ipcLog = [];
  let releaseDelete;
  const deleteGate = new Promise((resolve) => { releaseDelete = resolve; });

  const makeThread = (id, title, updatedAt) => ({
    id,
    title,
    pinned: false,
    scope: [],
    history: [{ role: 'user', content: title }],
    entries: [],
    updatedAt,
    containerEl: { remove() {}, classList: { toggle() {}, contains: () => false } },
  });
  const th1 = makeThread('th-1', '待删对话', 2000);
  const th2 = makeThread('th-2', '保留对话', 1000);
  const state = {
    aiThreads: new Map([[th1.id, th1], [th2.id, th2]]),
    activeThreadId: th1.id,
    hosts: [],
    settings: {},
  };

  const drawer = await loadModule('src/modules/ai/drawer.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel, payload) => {
          ipcLog.push({ channel, payload });
          if (channel === 'ai:threadsDelete') {
            await deleteGate;
            for (const id of payload.ids) diskThreads.delete(id);
            return { ok: true };
          }
          if (channel === 'ai:threadsSave') {
            diskThreads.set(payload.thread.id, payload.thread);
            return { evicted: [] };
          }
          return {};
        },
        copyText: async () => true,
        showCtxMenu() {},
        state,
        toast: () => {},
      },
      'src/modules/core/motion.js': { cancelExitTransition() {}, runExitTransition() {} },
      'src/modules/core/glide.js': { bindGlideHighlight: () => ({ hide() {} }) },
      'src/modules/overlay-manager.js': { closeOverlay() {}, openOverlay() {} },
      'src/modules/ai/bridge.js': {
        aiBridge: {
          ensureDefaultAiThread: () => th2,
          switchAiThread: (id) => { state.activeThreadId = id; },
          refreshThreadUi() {},
        },
      },
      'src/modules/ai/config.js': { AI_DOM_LIMIT: 200, AI_HISTORY_LIMIT: 40 },
      'src/modules/ai/confirm-anchor.js': { releaseConfirmAnchor() {}, syncConfirmAnchorForActiveThread() {} },
      'src/modules/ai/live-steps.js': { ensureLiveSteps: () => ({ __list: { appendChild() {} } }), refreshLiveSteps() {} },
      'src/modules/ai/turn-dom.js': { markTurnNode() {}, paintTurnMeta() {} },
      'src/modules/ai-links.js': { clearThreadLinks() {}, connectedAiHostKeys: () => [] },
    },
  });

  // 1) 发起删除 th-1（IPC 悬停在 deleteGate）
  const delPromise = drawer.softDeleteThreads(['th-1'], { label: '删除' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(ipcLog.filter((x) => x.channel === 'ai:threadsDelete').length, 1);

  // 2) 删除在途时对该对话执行置顶，触发 scheduleThreadPersist + microtask flushThreadPersist
  drawer.toggleThreadPin(th1);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    ipcLog.filter((x) => x.channel === 'ai:threadsSave').length,
    0,
    '删除在途时自动保存必须排队，绝不得并发发往后端',
  );

  // 3) 后端确认删除完成，等待队列清空
  releaseDelete();
  assert.equal(await delPromise, 1);
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(
    ipcLog.filter((x) => x.channel === 'ai:threadsSave' && x.payload?.thread?.id === 'th-1').length,
    0,
    '已删对话绝不得被后续自动保存重新写回磁盘',
  );
  assert.equal(state.aiThreads.has('th-1'), false, '前端无复活记录');
  assert.equal(diskThreads.has('th-1'), false, '磁盘无复活记录');
  assert.equal(diskThreads.has('th-2'), true);
});

test('persistence: createAiThread 达会话上限且后端拒绝淘汰删除时，本地候选会话不被误删、前后端一致', async () => {
  const toasts = [];
  const deleteCalls = [];
  let allowDelete = false;
  let clearedLinks = 0;
  let removedDom = 0;

  const makeEl = () => ({
    className: '',
    dataset: {},
    children: [],
    classList: { toggle() {}, contains: () => false },
    appendChild() {},
    remove() { removedDom += 1; },
  });
  const thOld = {
    id: 'th-old',
    title: '最早会话',
    scope: ['h1'],
    history: [{ role: 'user', content: '重要历史' }],
    entries: [],
    updatedAt: 1000,
    containerEl: makeEl(),
  };
  const thActive = {
    id: 'th-active',
    title: '当前会话',
    scope: [],
    history: [{ role: 'user', content: '当前问题' }],
    entries: [],
    updatedAt: 2000,
    containerEl: makeEl(),
  };
  const state = {
    aiThreads: new Map([[thOld.id, thOld], [thActive.id, thActive]]),
    activeThreadId: thActive.id,
    hosts: [],
    settings: { ai: { maxThreads: 2 } },
  };

  const threadUi = await loadModule('src/modules/ai/thread-ui.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel, payload) => {
          if (channel === 'ai:threadsDelete') {
            deleteCalls.push([...payload.ids]);
            if (!allowDelete) throw new Error('AI 历史处于损坏保护态，已阻止淘汰删除');
            return { ok: true };
          }
          return { evicted: [] };
        },
        askConfirm: async () => true,
        askPrompt: async () => null,
        state,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/ai/bridge.js': { aiBridge: { refreshAgentHostBar() {}, refreshAiEmptyGuide() {} } },
      'src/modules/ai/config.js': { AI_DOM_LIMIT: 200, AI_HISTORY_LIMIT: 40, aiMaxThreads: () => 2 },
      'src/modules/ai/confirm-anchor.js': { releaseConfirmAnchor() {}, syncConfirmAnchorForActiveThread() {} },
      'src/modules/ai/context-meter.js': { updateAiContextIndicator() {} },
      'src/modules/ai/drawer.js': {
        isAiDrawerOpen: () => false,
        renderAiDrawer() {},
        softDeleteThreads: async () => 0,
      },
      'src/modules/ai/live-steps.js': { ensureLiveSteps: () => ({ __list: { appendChild() {} } }), refreshLiveSteps() {} },
      'src/modules/ai/message-dom.js': {
        aiBodyOf: () => null,
        isAiPinned: () => true,
        refreshAiCodeActions() {},
        restoreThreadScroll() {},
      },
      'src/modules/ai/stream.js': { renderAiMessage() {}, setAiBusy() {} },
      'src/modules/ai/thread-scope.js': { refreshThreadScopeChips() {} },
      'src/modules/ai/turn-dom.js': {
        buildTurnFoldFragment: () => null,
        createTurnGroup: () => null,
        fmtClock: () => '',
        markTurnNode() {},
        paintTurnMeta() {},
        setTurnScopeOnGroup() {},
      },
      'src/modules/ai/turn-end.js': { attachTurnFoldHead() {}, finalizeTurnConclusion() {} },
      'src/modules/ai-composer.js': { createChipElement: () => null, getComposerDraft: () => '', setComposerSegs() {} },
      'src/modules/ai-agent-run.js': { refreshAgentHostBar() {} },
      'src/modules/ai-links.js': { clearThreadLinks: () => { clearedLinks += 1; } },
    },
    globals: {
      document: { createElement: () => makeEl() },
    },
  });

  // 1) 达上限新建对话但后端拒绝淘汰删除：thOld 不得被静默移除
  const created = threadUi.createAiThread({ title: '新对话' });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(created && state.aiThreads.has(created.id));
  assert.deepEqual(deleteCalls, [['th-old']], '应尝试通过后端确认淘汰最旧候选会话');
  assert.equal(state.aiThreads.has('th-old'), true, '后端拒绝删除时本地候选会话必须完好保留');
  assert.equal(clearedLinks, 0, '后端拒绝删除时不得断开候选会话链接');
  assert.equal(removedDom, 0, '后端拒绝删除时不得移除候选会话 DOM');
  assert.equal(toasts.some((t) => t.kind === 'info' && t.msg.includes('已移除较早的')), false, '不得误弹已移除提示');
  assert.ok(toasts.some((t) => t.kind === 'error' && t.msg.includes('损坏保护态')));

  // 2) 后端恢复后（给新会话写入内容使其不走空会话优先）再次超限新建：确认成功后正常淘汰最早会话 th-old
  allowDelete = true;
  created.history.push({ role: 'user', content: '非空消息' });
  threadUi.createAiThread({ title: '再次新建' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(state.aiThreads.has('th-old'), false, '后端确认后正常移除最早候选会话');
  assert.equal(clearedLinks, 1);
  assert.equal(removedDom, 1);
});

test('persistence: 超限淘汰等待 ai:threadsDelete 期间用户切到候选对话，后端确认后仍无条件移除并自动切回新建对话', async () => {
  let releaseDelete;
  const deleteGate = new Promise((resolve) => { releaseDelete = resolve; });
  let deleteCalled = 0;
  let drawerRerendered = 0;

  const makeEl = () => ({
    className: '',
    dataset: {},
    children: [],
    classList: { toggle() {}, contains: () => false },
    appendChild() {},
    remove() {},
  });
  const thOld = {
    id: 'th-old',
    title: '最早会话',
    scope: [],
    history: [{ role: 'user', content: '旧内容' }],
    entries: [],
    updatedAt: 1000,
    containerEl: makeEl(),
  };
  const thActive = {
    id: 'th-active',
    title: '当前会话',
    scope: [],
    history: [{ role: 'user', content: '当前内容' }],
    entries: [],
    updatedAt: 2000,
    containerEl: makeEl(),
  };
  const state = {
    aiThreads: new Map([[thOld.id, thOld], [thActive.id, thActive]]),
    activeThreadId: thActive.id,
    hosts: [],
    settings: { ai: { maxThreads: 2 } },
  };

  const threadUi = await loadModule('src/modules/ai/thread-ui.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel) => {
          if (channel === 'ai:threadsDelete') {
            deleteCalled += 1;
            await deleteGate;
            return { ok: true };
          }
          return { evicted: [] };
        },
        askConfirm: async () => true,
        askPrompt: async () => null,
        state,
        toast: () => {},
      },
      'src/modules/ai/bridge.js': { aiBridge: { refreshAgentHostBar() {}, refreshAiEmptyGuide() {} } },
      'src/modules/ai/config.js': { AI_DOM_LIMIT: 200, AI_HISTORY_LIMIT: 40, aiMaxThreads: () => 2 },
      'src/modules/ai/confirm-anchor.js': { releaseConfirmAnchor() {}, syncConfirmAnchorForActiveThread() {} },
      'src/modules/ai/context-meter.js': { updateAiContextIndicator() {} },
      'src/modules/ai/drawer.js': {
        isAiDrawerOpen: () => true,
        renderAiDrawer: () => { drawerRerendered += 1; },
        softDeleteThreads: async () => 0,
      },
      'src/modules/ai/live-steps.js': { ensureLiveSteps: () => ({ __list: { appendChild() {} } }), refreshLiveSteps() {} },
      'src/modules/ai/message-dom.js': {
        aiBodyOf: () => null,
        isAiPinned: () => true,
        refreshAiCodeActions() {},
        restoreThreadScroll() {},
      },
      'src/modules/ai/stream.js': { renderAiMessage() {}, setAiBusy() {} },
      'src/modules/ai/thread-scope.js': { refreshThreadScopeChips() {} },
      'src/modules/ai/turn-dom.js': {
        buildTurnFoldFragment: () => null,
        createTurnGroup: () => null,
        fmtClock: () => '',
        markTurnNode() {},
        paintTurnMeta() {},
        setTurnScopeOnGroup() {},
      },
      'src/modules/ai/turn-end.js': { attachTurnFoldHead() {}, finalizeTurnConclusion() {} },
      'src/modules/ai-composer.js': { createChipElement: () => null, getComposerDraft: () => '', setComposerSegs() {} },
      'src/modules/ai-agent-run.js': { refreshAgentHostBar() {} },
      'src/modules/ai-links.js': { clearThreadLinks() {} },
    },
    globals: {
      document: { createElement: () => makeEl() },
    },
  });

  const created = threadUi.createAiThread({ title: '新建会话' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(deleteCalled, 1, '淘汰删除 IPC 已发出并在途');

  // 等待 ai:threadsDelete 期间用户把活动会话切回了待淘汰候选 th-old
  threadUi.switchAiThread('th-old');
  assert.equal(state.activeThreadId, 'th-old');

  // 后端确认已从磁盘删除 th-old
  releaseDelete();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(state.aiThreads.has('th-old'), false, '后端已确认删除，本地必须无条件移除防止前后端分叉');
  assert.equal(state.activeThreadId, created.id, '活动对话应自动安全切回新建会话');
  assert.ok(drawerRerendered >= 1, '已打开的抽屉应同步刷新');
});

test('persistence: 置顶对话后触发删除被后端拒绝，脏标记不丢失且下次 flush 仍将置顶修改落盘', async () => {
  const savedSnapshots = [];
  const makeThread = (id, title, updatedAt) => ({
    id,
    title,
    pinned: false,
    scope: [],
    history: [{ role: 'user', content: title }],
    entries: [],
    updatedAt,
    containerEl: { remove() {}, classList: { toggle() {}, contains: () => false } },
  });
  const th1 = makeThread('th-1', '待置顶后删除', 2000);
  const th2 = makeThread('th-2', '另一条', 1000);
  const state = {
    aiThreads: new Map([[th1.id, th1], [th2.id, th2]]),
    activeThreadId: th1.id,
    hosts: [],
    settings: {},
  };

  let deleteShouldFail = true;
  let saveCallsBeforeFlush = 0;

  const threadsMod = await loadModule('src/modules/ai/threads.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel, payload) => {
          if (channel === 'ai:threadsDelete') {
            if (deleteShouldFail) throw new Error('AI 历史处于损坏保护态，拒绝删除');
            return { ok: true };
          }
          if (channel === 'ai:threadsSave') {
            savedSnapshots.push(payload.thread);
            return { evicted: [] };
          }
          return {};
        },
        state,
        toast: () => {},
      },
      'src/modules/ai/config.js': { AI_DOM_LIMIT: 200, AI_HISTORY_LIMIT: 40 },
      'src/modules/ai/confirm-anchor.js': { releaseConfirmAnchor() {}, syncConfirmAnchorForActiveThread() {} },
      'src/modules/ai/live-steps.js': { ensureLiveSteps: () => ({ __list: { appendChild() {} } }), refreshLiveSteps() {} },
      'src/modules/ai/turn-dom.js': { markTurnNode() {}, paintTurnMeta() {} },
      'src/modules/ai/bridge.js': {
        aiBridge: {
          ensureThreadContainer: () => null,
          aiStickScroll() {},
          switchAiThread() {},
          refreshThreadUi() {},
        },
      },
      'src/modules/ai-links.js': { clearThreadLinks() {} },
    },
  });

  // 1) 置顶 th-1 并标记 dirty（未等微任务 flush 就立即发起删除）
  th1.pinned = true;
  threadsMod.scheduleThreadPersist(th1);
  // 2) 同 tick 触发删除，但后端拒绝删除
  const deleted = await threadsMod.enqueueThreadDelete(
    () => threadsMod.persistThreadsDelete([th1.id]),
    [th1.id],
  );
  assert.equal(deleted, false);
  assert.equal(state.aiThreads.has('th-1'), true);
  saveCallsBeforeFlush = savedSnapshots.length;

  // 3) 随后显式调用 flushThreadPersist：此前被置顶的 th-1 脏标记不得丢失，必须成功落盘
  await threadsMod.flushThreadPersist();
  assert.ok(
    savedSnapshots.some((t) => t.id === 'th-1' && t.pinned === true),
    `删除被拒后置顶修改仍应由后续 flush 落盘（saveCallsBeforeFlush=${saveCallsBeforeFlush}, total=${savedSnapshots.length}）`,
  );
});

test('persistence: 保存请求在途时发起删除，先保存失败再删除被拒，脏标记不丢失且下次 flush 重新发起 ai:threadsSave', async () => {
  let releaseSave;
  const saveGate = new Promise((resolve) => { releaseSave = resolve; });
  let saveAttempts = 0;
  let failFirstSave = true;
  const savedSnapshots = [];

  const th1 = {
    id: 'th-1',
    title: '置顶并在途保存',
    pinned: true,
    scope: [],
    history: [{ role: 'user', content: '记录' }],
    entries: [],
    updatedAt: 2000,
  };
  const th2 = {
    id: 'th-2',
    title: '另一条',
    pinned: false,
    scope: [],
    history: [],
    entries: [],
    updatedAt: 1000,
  };
  const state = {
    aiThreads: new Map([[th1.id, th1], [th2.id, th2]]),
    activeThreadId: th1.id,
    hosts: [],
    settings: {},
  };

  const threadsMod = await loadModule('src/modules/ai/threads.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel, payload) => {
          if (channel === 'ai:threadsSave') {
            saveAttempts += 1;
            if (saveAttempts === 1) {
              await saveGate;
              if (failFirstSave) throw new Error('磁盘暂时不可写');
            }
            savedSnapshots.push(payload.thread);
            return { evicted: [] };
          }
          if (channel === 'ai:threadsDelete') {
            throw new Error('AI 历史处于损坏保护态，拒绝删除');
          }
          return {};
        },
        state,
        toast: () => {},
      },
      'src/modules/ai/config.js': { AI_DOM_LIMIT: 200, AI_HISTORY_LIMIT: 40 },
      'src/modules/ai/confirm-anchor.js': { releaseConfirmAnchor() {}, syncConfirmAnchorForActiveThread() {} },
      'src/modules/ai/live-steps.js': { ensureLiveSteps: () => ({ __list: { appendChild() {} } }), refreshLiveSteps() {} },
      'src/modules/ai/turn-dom.js': { markTurnNode() {}, paintTurnMeta() {} },
      'src/modules/ai/bridge.js': {
        aiBridge: {
          ensureThreadContainer: () => null,
          aiStickScroll() {},
          switchAiThread() {},
          refreshThreadUi() {},
        },
      },
      'src/modules/ai-links.js': { clearThreadLinks() {} },
    },
  });

  // 1) 置顶触发保存并停在 saveGate（ai:threadsSave 在途）
  threadsMod.scheduleThreadPersist(th1);
  const savePromise = threadsMod.flushThreadPersist();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(saveAttempts, 1, '首次 ai:threadsSave 已发出并在途');

  // 2) 保存尚在途时发起删除（同步置位 deletingThreadCounts，排在保存后）
  const deletePromise = threadsMod.enqueueThreadDelete(
    () => threadsMod.persistThreadsDelete([th1.id]),
    [th1.id],
  );

  // 3) 放行首次保存使其失败，随后排队的删除亦被后端拒绝
  releaseSave();
  await savePromise;
  const deleted = await deletePromise;
  assert.equal(deleted, false, '删除应被后端拒绝');
  assert.equal(state.aiThreads.has('th-1'), true);

  // 4) 再次 flushThreadPersist：必须重新发出 ai:threadsSave 落盘 th-1 的置顶修改
  await threadsMod.flushThreadPersist();
  assert.equal(saveAttempts, 2, '恢复的脏标记应在下次 flush 触发新的 ai:threadsSave');
  assert.ok(savedSnapshots.some((t) => t.id === 'th-1' && t.pinned === true));
});
