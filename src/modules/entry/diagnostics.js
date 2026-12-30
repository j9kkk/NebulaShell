// 只读脱敏运行时诊断快照聚合与一键复制（供「关于」弹窗与排障使用）。
// 严格禁止导出任何主机地址/IP、用户名、密码、私钥、文件路径、sessionId、命令或对话正文。
import { api, copyText, PLATFORM, state, toast } from '../core.js';
import * as terminalMod from '../terminal.js';
import * as aiLinksMod from '../ai-links.js';
import * as desktopPipelineMod from '../desktop-pipeline.js';

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function finiteNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const SAFE_TOKEN_RE = /^[A-Za-z0-9._+-]{1,64}$/;
const ALLOWED_SESSION_KINDS = new Set(['terminal', 'ailink', 'batch']);

function safeToken(value, maxLen = 64) {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || !SAFE_TOKEN_RE.test(trimmed)) return 'unknown';
  return trimmed;
}

/// 严格按白名单字段投影后端快照，丢弃一切未知或越界字段，确保 `sanitized: true` 语义可信。
function sanitizeBackendSnapshot(raw) {
  const app = raw.app && typeof raw.app === 'object' ? raw.app : {};
  const sessions = raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
  const forwards = raw.forwards && typeof raw.forwards === 'object' ? raw.forwards : {};
  const backlog = raw.sshWriteBacklog && typeof raw.sshWriteBacklog === 'object' ? raw.sshWriteBacklog : {};
  const rawPerSession = Array.isArray(backlog.perSession) ? backlog.perSession : [];
  const perSession = rawPerSession.slice(0, 64).map((item) => ({
    kind: ALLOWED_SESSION_KINDS.has(item?.kind) ? item.kind : 'unknown',
    alive: !!item?.alive,
    readOnly: !!item?.readOnly,
    queuedBytes: finiteNonNeg(item?.queuedBytes),
    peakBytes: finiteNonNeg(item?.peakBytes),
    maxBytes: finiteNonNeg(item?.maxBytes),
  }));

  return {
    available: true,
    schemaVersion: finiteNonNeg(raw.schemaVersion) || 1,
    capturedAtMs: finiteNonNeg(raw.capturedAtMs),
    app: {
      version: safeToken(app.version, 64),
      releaseDate: safeToken(app.releaseDate, 32),
      platform: safeToken(app.platform, 32),
      arch: safeToken(app.arch, 32),
    },
    sessions: {
      sshTotal: finiteNonNeg(sessions.sshTotal),
      sshTerminal: finiteNonNeg(sessions.sshTerminal),
      sshAiLink: finiteNonNeg(sessions.sshAiLink),
      sshBatch: finiteNonNeg(sessions.sshBatch),
      sshPending: finiteNonNeg(sessions.sshPending),
      sftpCached: finiteNonNeg(sessions.sftpCached),
      rdpActive: finiteNonNeg(sessions.rdpActive),
      vncActive: finiteNonNeg(sessions.vncActive),
      monitorsActive: finiteNonNeg(sessions.monitorsActive),
      latencyProbesActive: finiteNonNeg(sessions.latencyProbesActive),
      logsActive: finiteNonNeg(sessions.logsActive),
      aiStreamsActive: finiteNonNeg(sessions.aiStreamsActive),
      batchTasksActive: finiteNonNeg(sessions.batchTasksActive),
      transfersActive: finiteNonNeg(sessions.transfersActive),
    },
    forwards: {
      runningRules: finiteNonNeg(forwards.runningRules),
      activeConnections: finiteNonNeg(forwards.activeConnections),
    },
    sshWriteBacklog: {
      sessionCount: finiteNonNeg(backlog.sessionCount),
      totalQueuedBytes: finiteNonNeg(backlog.totalQueuedBytes),
      maxQueuedBytes: finiteNonNeg(backlog.maxQueuedBytes),
      maxPeakBytes: finiteNonNeg(backlog.maxPeakBytes),
      truncated: !!backlog.truncated || rawPerSession.length > 64,
      perSession,
    },
  };
}

/// 采集纯数值/状态枚举的前端运行时指标（零敏感字段）。
export function collectFrontendDiagnostics() {
  const tabs = state.tabs instanceof Map ? [...state.tabs.values()] : [];
  const sessions = state.sessions instanceof Map ? [...state.sessions.values()] : [];
  let paneCount = 0;
  let rdpPanes = 0;
  let vncPanes = 0;
  let filePanes = 0;
  let desktopPaneCount = 0;
  let frameResyncCount = 0;
  let frameCoalescedCount = 0;
  let badFrames = 0;
  let preInflateBytes = 0;
  let queueBytes = 0;
  let totalBacklogBytes = 0;

  for (const tab of tabs) {
    const panes = tab?.panes instanceof Map ? [...tab.panes.values()] : [];
    paneCount += panes.length;
    for (const pane of panes) {
      if (pane?.kind === 'rdp' || pane?.kind === 'vnc') {
        if (pane.kind === 'rdp') rdpPanes += 1;
        else vncPanes += 1;
        desktopPaneCount += 1;
        frameResyncCount += finiteNonNeg(pane.frameResyncCount);
        frameCoalescedCount += finiteNonNeg(pane.frameCoalescedCount);
        badFrames += finiteNonNeg(pane.badFrames);
        const backlog = typeof desktopPipelineMod.getFrameBacklogBytes === 'function'
          ? desktopPipelineMod.getFrameBacklogBytes(pane)
          : {
            preInflateBytes: finiteNonNeg(pane.frameInflateQueueBytes) + finiteNonNeg(pane.frameInflatingBytes),
            queueBytes: finiteNonNeg(pane.frameQueueBytes),
            totalBytes: finiteNonNeg(pane.frameInflateQueueBytes) + finiteNonNeg(pane.frameInflatingBytes) + finiteNonNeg(pane.frameQueueBytes),
          };
        preInflateBytes += finiteNonNeg(backlog?.preInflateBytes);
        queueBytes += finiteNonNeg(backlog?.queueBytes);
        totalBacklogBytes += finiteNonNeg(backlog?.totalBytes);
      } else if (pane?.kind === 'file') {
        filePanes += 1;
      }
    }
  }

  let connectedTerminals = 0;
  let headlessTerminals = 0;
  let sshStreamQueuedBytes = 0;
  let sshStreamInFlightBytes = 0;
  let sshStreamDroppedBytes = 0;
  for (const s of sessions) {
    if (s?.status === 'connected') connectedTerminals += 1;
    if (s?.headless) headlessTerminals += 1;
    const stats = typeof terminalMod.getSshStreamStats === 'function'
      ? terminalMod.getSshStreamStats(s)
      : null;
    if (stats) {
      sshStreamQueuedBytes += finiteNonNeg(stats.queuedBytes);
      sshStreamInFlightBytes += finiteNonNeg(stats.inFlightBytes);
      sshStreamDroppedBytes += finiteNonNeg(stats.droppedBytes);
    }
  }

  const activeContexts = typeof terminalMod.activeWebglCount === 'function'
    ? finiteNonNeg(terminalMod.activeWebglCount())
    : sessions.filter((s) => !!s?._webgl).length;
  const maxContexts = finiteNonNeg(terminalMod.MAX_ACTIVE_WEBGL ?? 6);
  const connectedAi = typeof aiLinksMod.connectedAiHostKeys === 'function'
    ? aiLinksMod.connectedAiHostKeys().length
    : 0;
  const pendingCleanupSids = typeof aiLinksMod.cleanupSize === 'function'
    ? finiteNonNeg(aiLinksMod.cleanupSize())
    : 0;

  return {
    capturedAtMs: Date.now(),
    platform: String(PLATFORM || 'unknown'),
    workspace: {
      mode: state.workspace?.mode === 'tiled' ? 'tiled' : 'single',
      tabCount: tabs.length,
      paneCount,
      terminalSessions: sessions.length,
      connectedTerminals,
      headlessTerminals,
      rdpPanes,
      vncPanes,
      filePanes,
    },
    webgl: {
      activeContexts,
      maxContexts,
    },
    sshStream: {
      queuedBytes: sshStreamQueuedBytes,
      inFlightBytes: sshStreamInFlightBytes,
      droppedBytes: sshStreamDroppedBytes,
    },
    desktopPipeline: {
      paneCount: desktopPaneCount,
      frameResyncCount,
      frameCoalescedCount,
      badFrames,
      preInflateBytes,
      queueBytes,
      totalBacklogBytes,
    },
    aiLinks: {
      poolEntries: state.aiLinks instanceof Map ? state.aiLinks.size : 0,
      connectedCount: finiteNonNeg(connectedAi),
      pendingCleanupSids,
    },
  };
}

/// 合并后端只读 IPC 快照与前端运行态指标；IPC 不可用时平滑降级仅附带前端数据。
export async function buildDiagnosticsSnapshot() {
  const frontend = collectFrontendDiagnostics();
  let backend = { available: false };
  try {
    const res = await api('app:diagnosticsSnapshot');
    if (res && typeof res === 'object' && !Array.isArray(res)) {
      backend = sanitizeBackendSnapshot(res);
    }
  } catch {
    backend = { available: false };
  }
  return {
    schemaVersion: 1,
    capturedAtMs: Date.now(),
    sanitized: true,
    frontend,
    backend,
  };
}

/// 生成并复制脱敏运行时诊断摘要（JSON）到剪贴板，向用户反馈耗时/结果。
export async function copyDiagnosticsSnapshot() {
  const started = nowMs();
  const snapshot = await buildDiagnosticsSnapshot();
  const text = JSON.stringify(snapshot, null, 2);
  let ok = false;
  try {
    ok = !!(await copyText(text));
  } catch {
    ok = false;
  }
  const elapsedMs = Math.max(0, Math.round((nowMs() - started) * 100) / 100);
  if (ok) toast('已复制运行时诊断摘要（已脱敏）', 'success');
  else toast('复制诊断摘要失败：剪贴板不可用', 'error');
  return { ok, bytes: text.length, elapsedMs, snapshot };
}
