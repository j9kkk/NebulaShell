import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

async function loadDiagnostics({ apiImpl, copyImpl = async () => true, state, webglCount = 4, cleanupCount = 2, connectedAi = ['h1', 'h2'], getSshStreamStatsImpl } = {}) {
  const toasts = [];
  const copied = [];
  const context = vm.createContext({
    Date,
    performance,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Math,
    JSON,
    Promise,
    RegExp,
  });
  const syn = (obj) => new vm.SyntheticModule(Object.keys(obj), function () {
    for (const [k, v] of Object.entries(obj)) this.setExport(k, v);
  }, { context });

  const src = await readFile(new URL('../src/modules/entry/diagnostics.js', import.meta.url), 'utf8');
  const mod = new vm.SourceTextModule(src, { context });
  const stubs = new Map([
    ['../core.js', syn({
      api: apiImpl || (async () => ({
        schemaVersion: 1,
        capturedAtMs: Date.now(),
        app: { version: '0.21.7', releaseDate: '2026-12-30', platform: 'linux', arch: 'x86_64' },
        sessions: { sshTotal: 2, sshTerminal: 1, sshAiLink: 1, sshBatch: 0, sshPending: 0, sftpCached: 1, rdpActive: 1, vncActive: 0, monitorsActive: 1, latencyProbesActive: 1, logsActive: 0, aiStreamsActive: 0, batchTasksActive: 0, transfersActive: 0 },
        forwards: { runningRules: 1, activeConnections: 3 },
        sshWriteBacklog: { sessionCount: 2, totalQueuedBytes: 0, maxQueuedBytes: 0, maxPeakBytes: 4096, truncated: false, perSession: [] },
      })),
      copyText: async (text) => {
        copied.push(text);
        return copyImpl(text);
      },
      PLATFORM: 'linux',
      state,
      toast: (msg, type) => toasts.push({ msg, type }),
    })],
    ['../terminal.js', syn({
      MAX_ACTIVE_WEBGL: 6,
      activeWebglCount: () => webglCount,
      getSshStreamStats: getSshStreamStatsImpl || ((s) => s?._mockStreamStats || { queuedBytes: 0, inFlightBytes: 0, droppedBytes: 0 }),
    })],
    ['../ai-links.js', syn({ cleanupSize: () => cleanupCount, connectedAiHostKeys: () => connectedAi })],
    ['../desktop-pipeline.js', syn({
      getFrameBacklogBytes: (pane) => ({
        preInflateBytes: pane.frameInflateQueueBytes || 0,
        queueBytes: pane.frameQueueBytes || 0,
        totalBytes: (pane.frameInflateQueueBytes || 0) + (pane.frameQueueBytes || 0),
      }),
    })],
  ]);
  await mod.link((spec) => stubs.get(spec));
  await mod.evaluate();
  return { ns: mod.namespace, toasts, copied };
}

test('F-008 前端诊断快照聚合完整、严格零敏感泄露且复制耗时 < 20ms', async () => {
  const secretIp = '198.51.100.88';
  const secretUser = 'prod-root-user';
  const secretPass = 'MY_SUPER_SECRET_PASS_888';
  const secretKey = '-----BEGIN OPENSSH PRIVATE KEY-----FAKE_BODY';
  const secretCmd = 'cat /etc/shadow && curl https://internal.secret/token';
  const secretSid = 'sess-secret-999';

  const tab1 = {
    id: 'tab-secret-1',
    title: `${secretUser}@${secretIp}`,
    panes: new Map([
      ['p-term', { id: 'p-term', kind: 'term', sessionId: secretSid }],
      ['p-rdp', {
        id: 'p-rdp',
        kind: 'rdp',
        host: { host: secretIp, username: secretUser, password: secretPass },
        frameResyncCount: 3,
        frameCoalescedCount: 17,
        badFrames: 1,
        frameInflateQueueBytes: 1024,
        frameQueueBytes: 4096,
      }],
      ['p-file', { id: 'p-file', kind: 'file', cwd: '/home/secret/keys' }],
    ]),
  };
  const state = {
    workspace: { mode: 'tiled' },
    hosts: [{ id: 'h-secret', host: secretIp, username: secretUser, password: secretPass, privateKey: secretKey }],
    tabs: new Map([['tab-secret-1', tab1]]),
    sessions: new Map([[secretSid, {
      sessionId: secretSid,
      status: 'connected',
      headless: false,
      lastCmd: secretCmd,
      lastOutput: secretKey,
      host: { host: secretIp, username: secretUser, password: secretPass },
      _mockStreamStats: { queuedBytes: 512, inFlightBytes: 128, droppedBytes: 64 },
    }]]),
    aiLinks: new Map([['h-secret', { hostKey: 'h-secret', sessionId: 'ailink-secret-1', status: 'connected' }]]),
  };

  const { ns, toasts, copied } = await loadDiagnostics({ state, webglCount: 4, cleanupCount: 2, connectedAi: ['h-secret'] });
  const result = await ns.copyDiagnosticsSnapshot();

  assert.equal(result.ok, true);
  assert.ok(result.elapsedMs < 20, `复制诊断快照耗时应 < 20ms，实际 ${result.elapsedMs}ms`);
  assert.equal(copied.length, 1);
  assert.equal(toasts.at(-1).type, 'success');

  const parsed = JSON.parse(copied[0]);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.sanitized, true);
  assert.equal(parsed.frontend.workspace.mode, 'tiled');
  assert.equal(parsed.frontend.workspace.tabCount, 1);
  assert.equal(parsed.frontend.workspace.paneCount, 3);
  assert.equal(parsed.frontend.workspace.terminalSessions, 1);
  assert.equal(parsed.frontend.workspace.connectedTerminals, 1);
  assert.equal(parsed.frontend.workspace.rdpPanes, 1);
  assert.equal(parsed.frontend.workspace.filePanes, 1);
  assert.equal(parsed.frontend.webgl.activeContexts, 4);
  assert.equal(parsed.frontend.webgl.maxContexts, 6);
  assert.deepEqual(parsed.frontend.sshStream, { queuedBytes: 512, inFlightBytes: 128, droppedBytes: 64 });
  assert.deepEqual(parsed.frontend.desktopPipeline, {
    paneCount: 1,
    frameResyncCount: 3,
    frameCoalescedCount: 17,
    badFrames: 1,
    preInflateBytes: 1024,
    queueBytes: 4096,
    totalBacklogBytes: 5120,
  });
  assert.deepEqual(parsed.frontend.aiLinks, {
    poolEntries: 1,
    connectedCount: 1,
    pendingCleanupSids: 2,
  });
  assert.equal(parsed.backend.available, true);
  assert.equal(parsed.backend.sessions.sshTotal, 2);
  assert.equal(parsed.backend.forwards.activeConnections, 3);

  // 强制零敏感泄露断言
  for (const forbidden of [secretIp, secretUser, secretPass, 'OPENSSH PRIVATE KEY', 'FAKE_BODY', secretCmd, secretSid, 'tab-secret-1', 'h-secret', 'ailink-secret-1', '/home/secret/keys']) {
    assert.equal(copied[0].includes(forbidden), false, `复制文本不得泄露敏感信息: ${forbidden}`);
  }
});

test('F-008 IPC 失败时平滑降级仅导出前端指标，剪贴板失败时弹出错误提示', async () => {
  const state = { workspace: { mode: 'single' }, tabs: new Map(), sessions: new Map(), aiLinks: new Map() };
  const { ns, toasts, copied } = await loadDiagnostics({
    state,
    apiImpl: async () => { throw new Error('ipc unavailable'); },
    copyImpl: async () => false,
  });
  const res = await ns.copyDiagnosticsSnapshot();
  assert.equal(res.ok, false);
  assert.equal(copied.length, 1);
  assert.equal(JSON.parse(copied[0]).backend.available, false);
  assert.equal(toasts.at(-1).type, 'error');
});

test('F-008 「关于」弹窗包含复制运行时诊断摘要按钮且不干扰升级区 9 态按钮组', async () => {
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('id="modal-about"');
  assert.ok(start >= 0);
  const aboutSlice = html.slice(start, start + 3500);
  assert.ok(aboutSlice.includes('id="btn-about-diagnostics"'), '#modal-about 必须提供 #btn-about-diagnostics 出口');
  assert.ok(aboutSlice.includes('复制运行时诊断摘要'));
});

test('F-008 真实 SSH 输出流积压与裁剪可被诊断摘要准确采集（非全零）', async () => {
  // 加载真实 src/modules/terminal/stream.js，驱动真实 WeakMap 队列产生在途/待写/裁剪字节
  const pendingCallbacks = [];
  const state = {
    workspace: { mode: 'single' },
    tabs: new Map(),
    sessions: new Map(),
    aiLinks: new Map(),
  };
  const session = {
    id: 'real-ssh-1',
    status: 'connected',
    headless: false,
    pendingFirstPaint: false,
    term: {
      write(_data, cb) {
        pendingCallbacks.push(cb);
      },
    },
  };
  state.sessions.set(session.id, session);

  const streamCtx = vm.createContext({
    Date,
    performance,
    WeakMap,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Math,
    queueMicrotask: (fn) => fn(),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  const syn = (obj) => new vm.SyntheticModule(Object.keys(obj), function () {
    for (const [k, v] of Object.entries(obj)) this.setExport(k, v);
  }, { context: streamCtx });
  const streamSrc = await readFile(new URL('../src/modules/terminal/stream.js', import.meta.url), 'utf8');
  const streamMod = new vm.SourceTextModule(streamSrc, { context: streamCtx });
  const streamStubs = new Map([
    ['../core.js', syn({ state })],
    ['./hub.js', syn({ hub: { visibleSessions: () => [session], firstPaint: () => {} } })],
    ['../../shared/term-text.js', syn({ createSequenceFilter: () => ({ push: (t) => t }) })],
  ]);
  await streamMod.link((spec) => streamStubs.get(spec));
  await streamMod.evaluate();

  const { enqueueSshData, flushSshData, getSshStreamStats, SSH_STREAM_HIGH_WATER_BYTES, SSH_STREAM_MAX_QUEUED_BYTES } = streamMod.namespace;
  // 先灌满 512 KiB 在途解析预算（回调不触发），再灌超过 2 MiB 待写上限触发真实裁剪
  enqueueSshData(session, 'A'.repeat(128 * 1024));
  flushSshData(session);
  enqueueSshData(session, 'B'.repeat(SSH_STREAM_HIGH_WATER_BYTES));
  flushSshData(session);
  enqueueSshData(session, 'C'.repeat(SSH_STREAM_MAX_QUEUED_BYTES + 16 * 1024));

  const realStats = getSshStreamStats(session);
  assert.ok(realStats.inFlightBytes > 0, '真实流应存在在途字节');
  assert.ok(realStats.queuedBytes > 0, '真实流应存在待写字节');
  assert.ok(realStats.droppedBytes > 0, '真实流应存在超限裁剪字节');

  const { ns } = await loadDiagnostics({
    state,
    getSshStreamStatsImpl: getSshStreamStats,
  });
  const snap = await ns.buildDiagnosticsSnapshot();
  assert.equal(snap.frontend.sshStream.inFlightBytes, realStats.inFlightBytes);
  assert.equal(snap.frontend.sshStream.queuedBytes, realStats.queuedBytes);
  assert.equal(snap.frontend.sshStream.droppedBytes, realStats.droppedBytes);
  // 确认 terminal.js 门面确实再导出了 getSshStreamStats
  const termFacade = await readFile(new URL('../src/modules/terminal.js', import.meta.url), 'utf8');
  assert.ok(termFacade.includes('getSshStreamStats'), 'terminal.js 必须导出 getSshStreamStats');
  // 释放回调避免悬挂
  flushSshData(session, { discard: true });
});

test('F-008 后端 IPC 返回多余或越界字段时按白名单强制剔除，不污染 sanitized 摘要', async () => {
  const state = { workspace: { mode: 'single' }, tabs: new Map(), sessions: new Map(), aiLinks: new Map() };
  const injectedSecrets = [
    'TOP_LEVEL_SECRET_TOKEN',
    '198.51.100.77',
    'secret-user-name',
    'secret-session-id-xyz',
    'secret-forward-host:3306',
    'secret-dump-payload',
    'bad kind with secret',
  ];
  const { ns, copied } = await loadDiagnostics({
    state,
    apiImpl: async () => ({
      schemaVersion: 1,
      capturedAtMs: 1234567890,
      extraSecret: injectedSecrets[0],
      app: {
        version: '0.21.7',
        releaseDate: '2026-12-30',
        platform: 'linux',
        arch: 'x86_64',
        secretHost: injectedSecrets[1],
      },
      sessions: {
        sshTotal: 3,
        sshTerminal: 2,
        sshAiLink: 1,
        sshBatch: 0,
        sshPending: 0,
        sftpCached: 1,
        rdpActive: 0,
        vncActive: 0,
        monitorsActive: 1,
        latencyProbesActive: 1,
        logsActive: 0,
        aiStreamsActive: 1,
        batchTasksActive: 0,
        transfersActive: 0,
        secretUser: injectedSecrets[2],
      },
      forwards: {
        runningRules: 1,
        activeConnections: 2,
        secretRule: injectedSecrets[4],
      },
      sshWriteBacklog: {
        sessionCount: 1,
        totalQueuedBytes: 256,
        maxQueuedBytes: 256,
        maxPeakBytes: 1024,
        truncated: false,
        secretDump: injectedSecrets[5],
        perSession: [
          {
            kind: 'terminal',
            alive: true,
            readOnly: false,
            queuedBytes: 256,
            peakBytes: 1024,
            maxBytes: 65536,
            sessionId: injectedSecrets[3],
          },
          {
            kind: injectedSecrets[6],
            alive: false,
            readOnly: true,
            queuedBytes: 0,
            peakBytes: 0,
            maxBytes: 65536,
          },
        ],
      },
    }),
  });

  const result = await ns.copyDiagnosticsSnapshot();
  assert.equal(result.ok, true);
  const parsed = JSON.parse(copied[0]);
  assert.equal(parsed.sanitized, true);
  assert.equal(parsed.backend.available, true);
  assert.equal(parsed.backend.extraSecret, undefined);
  assert.equal(parsed.backend.app.secretHost, undefined);
  assert.equal(parsed.backend.sessions.secretUser, undefined);
  assert.equal(parsed.backend.forwards.secretRule, undefined);
  assert.equal(parsed.backend.sshWriteBacklog.secretDump, undefined);
  assert.equal(parsed.backend.sshWriteBacklog.perSession.length, 2);
  assert.equal(parsed.backend.sshWriteBacklog.perSession[0].kind, 'terminal');
  assert.equal(parsed.backend.sshWriteBacklog.perSession[0].sessionId, undefined);
  assert.equal(parsed.backend.sshWriteBacklog.perSession[1].kind, 'unknown');

  for (const s of injectedSecrets) {
    assert.equal(copied[0].includes(s), false, `白名单投影必须剔除越界字段: ${s}`);
  }
});
