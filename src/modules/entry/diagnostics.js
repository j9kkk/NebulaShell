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
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/// 前端调用 `app:diagnosticsSnapshot` 的最长等待上限（毫秒），防止后端锁竞争或 IPC 悬挂拖死复制按钮。
export const DIAGNOSTICS_IPC_TIMEOUT_MS = 1500;

const SEMVER_RE = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-(?:alpha|beta|rc|dev|pre)(?:\.\d{1,4})?)?$/;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ALLOWED_PLATFORMS = new Set(['linux', 'macos', 'darwin', 'windows', 'freebsd', 'openbsd', 'netbsd']);
const ALLOWED_ARCHES = new Set(['x86_64', 'aarch64', 'x86', 'arm', 'riscv64', 'loongarch64', 'powerpc64', 's390x']);
const ALLOWED_SESSION_KINDS = new Set(['terminal', 'ailink', 'batch']);

function safeVersion(value) {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  return SEMVER_RE.test(trimmed) ? trimmed : 'unknown';
}

function safeIsoDate(value) {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  return ISO_DATE_RE.test(trimmed) ? trimmed : 'unknown';
}

function safeEnum(value, allowed) {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  return allowed.has(trimmed) ? trimmed : 'unknown';
}

/// 严格按白名单字段与语义格式投影后端快照，丢弃一切未知或越界字段，确保 `sanitized: true` 语义可信。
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
      version: safeVersion(app.version),
      releaseDate: safeIsoDate(app.releaseDate),
      platform: safeEnum(app.platform, ALLOWED_PLATFORMS),
      arch: safeEnum(app.arch, ALLOWED_ARCHES),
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
      relayTransfersActive: finiteNonNeg(sessions.relayTransfersActive),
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
      partial: !!backlog.partial,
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
    platform: safeEnum(PLATFORM, ALLOWED_PLATFORMS),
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

/// 合并后端只读 IPC 快照与前端运行态指标；IPC 不可用或超时时平滑降级仅附带前端数据。
export async function buildDiagnosticsSnapshot({ ipcTimeoutMs = DIAGNOSTICS_IPC_TIMEOUT_MS } = {}) {
  const frontend = collectFrontendDiagnostics();
  let backend = { available: false };
  const timeoutMs = typeof ipcTimeoutMs === 'number' && Number.isFinite(ipcTimeoutMs) && ipcTimeoutMs > 0
    ? ipcTimeoutMs
    : DIAGNOSTICS_IPC_TIMEOUT_MS;
  let timer = null;
  const timedOutSentinel = Symbol('diagnostics_ipc_timeout');
  try {
    const ipcPromise = Promise.resolve().then(() => api('app:diagnosticsSnapshot'));
    // 防止超时分支胜出后迟到的 rejection 触发 unhandledRejection
    ipcPromise.catch(() => {});
    const timeoutPromise = new Promise((resolve) => {
      if (typeof setTimeout === 'function') {
        timer = setTimeout(() => resolve(timedOutSentinel), timeoutMs);
      }
    });
    const res = typeof setTimeout === 'function'
      ? await Promise.race([ipcPromise, timeoutPromise])
      : await ipcPromise;
    if (res === timedOutSentinel) {
      backend = { available: false, timedOut: true };
    } else if (res && typeof res === 'object' && !Array.isArray(res)) {
      backend = sanitizeBackendSnapshot(res);
    }
  } catch {
    backend = { available: false };
  } finally {
    if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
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
export async function copyDiagnosticsSnapshot(options = {}) {
  const started = nowMs();
  const snapshot = await buildDiagnosticsSnapshot(options);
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
