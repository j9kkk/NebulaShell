// 主机文件 / 终端选区 / 监控指标快照 → AI 对话的「轻量引用」入口。
//
// 三条落位共用这里：SFTP 右键、SFTP 指针拖拽落点、终端右键 / 监控面板。
// 只插 chip（路径 + 元信息锚点），**绝不预读远程文件内容塞 Prompt** —— 内容由 AI
// 在需要时自己调用只读工具（file_size / read_file / tail_file / search_file / list_dir）。
//
// 不 import ai.js：ai.js → monitor/terminal 已经有很多条边，这里改走
// 「插 chip + 派发 input 事件」让 ai.js 自己的 scope 守卫收尾，避免循环依赖。
import { $, api, state, toast } from './core.js';
import { hostKeyOf, hostLabelOf, threadScope } from '../shared/ai-target-state.js';
import { setRightPanel } from './right-panel.js';
import {
  referenceMetricsSnapshot,
  referencePathsToComposer,
  referenceTerminalSelection,
} from './ai-composer.js';

function activeThread() {
  const id = state.activeThreadId;
  return id && state.aiThreads ? state.aiThreads.get(id) || null : null;
}

/// 打开 AI 面板并把焦点交给输入框（chip 已经插好之后调用）。
export function focusAiComposer() {
  try {
    setRightPanel(true, 'ai');
  } catch { /* 单测/无面板环境 */ }
  const input = $('#ai-input');
  input?.focus?.();
  // 程序化改 DOM 不会触发 input 事件：显式派发一次，让 ai.js 的 scope 守卫 /
  // 上下文指示器同步（越界 chip 立刻变虚线并弹 #ai-chip-warn）。
  if (input && typeof input.dispatchEvent === 'function' && typeof Event === 'function') {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

/// 路径引用：先问 Rust 的 `path_policy`（唯一规则源，避免前后端规则漂移），
/// Deny 直接拦下并提示，Redact 插入时带琥珀色盾牌（读取时脱敏）。
export async function referenceHostPaths({ host, paths = [], focus = true } = {}) {
  if (!host) return { added: [], denied: [] };
  const hostKey = hostKeyOf(host) || host.__key || host.id || '';
  const hostName = hostLabelOf(host) || host.name || hostKey;
  const clean = (Array.isArray(paths) ? paths : []).map((p) => (typeof p === 'string' ? { path: p } : p)).filter((p) => p && p.path);
  if (!clean.length) return { added: [], denied: [] };

  let policies = [];
  try {
    const res = await api('ai:guard-path', { paths: clean.map((p) => p.path) });
    policies = Array.isArray(res?.policies) ? res.policies : [];
  } catch {
    policies = [];
  }

  const specs = clean.map((p, i) => {
    const policy = policies[i] || (p.policy === 'deny' ? 'deny' : (p.policy === 'redact' ? 'redact' : 'allow'));
    return {
      kind: p.kind === 'dir' ? 'dir' : 'file',
      hostKey,
      hostName,
      path: p.path,
      size: p.size ?? null,
      policy,
      redact: policy === 'redact',
    };
  });

  const { added, denied } = referencePathsToComposer(specs, $('#ai-input'));
  if (denied.length) {
    toast(`「${denied[0].path}」属于禁止引用的敏感路径，已拦截`, 'error');
  }
  if (added.length) {
    if (focus) focusAiComposer();
    else toast(`已引用 ${added.length} 项到 AI 对话`, 'success');
  }
  return { added, denied };
}

/// 终端选区：生成可折叠 chip `>_ 终端选区 · N 行`，不自动发送（用户还能补追问）。
export function referenceTerminalText(text, { session = null, focus = true } = {}) {
  const body = String(text || '');
  if (!body.trim()) {
    toast('没有选中的终端内容', 'info');
    return null;
  }
  const host = session?.host || null;
  const chip = referenceTerminalSelection(body, {
    hostKey: host ? hostKeyOf(host) : '',
    hostName: host ? (hostLabelOf(host) || host.name || '') : '',
    el: $('#ai-input'),
  });
  if (chip) {
    if (focus) focusAiComposer();
    toast(`已引用终端选区（${body.split('\n').length} 行），可继续补充追问`, 'info');
  }
  return chip;
}

/// 监控指标快照：当前采样 + 历史峰值/均值，压成一行摘要 chip。
export function metricsSnapshotText(host) {
  if (!host) return '';
  const m = host.metrics || {};
  const hist = host.hist || {};
  const cpuHist = Array.isArray(hist) ? hist : (hist.cpu || []);
  const memHist = Array.isArray(hist) ? [] : (hist.mem || []);
  const pct = (v) => (v == null || !Number.isFinite(Number(v)) ? null : `${Math.round(Number(v))}%`);
  const parts = [];
  const cpu = pct(m.cpuPct);
  if (cpu) parts.push(`CPU ${cpu}`);
  const mem = pct(m.memPct);
  if (mem) parts.push(`内存 ${mem}`);
  const cpuPeak = cpuHist.length ? pct(Math.max(...cpuHist)) : null;
  const memPeak = memHist.length ? pct(Math.max(...memHist)) : null;
  if (cpuPeak) parts.push(`CPU 峰值 ${cpuPeak}`);
  if (memPeak) parts.push(`内存峰值 ${memPeak}`);
  const disk = host.metrics?.diskPct != null ? pct(host.metrics.diskPct) : null;
  if (disk) parts.push(`磁盘 ${disk}`);
  const name = host.name || host.addr || '';
  if (!parts.length) return name ? `（${name}）暂无可用指标` : '';
  return `${parts.join(' · ')}${name ? ` (${name})` : ''}`;
}

/// 「带指标快照问 AI」：注入 `data-kind="snap"` 的轻量 chip 并切到 AI 面板。
export function referenceMetricsForHost(host) {
  const text = metricsSnapshotText(host);
  if (!text) {
    toast('当前主机还没有可用指标', 'info');
    return null;
  }
  const chip = referenceMetricsSnapshot({
    text,
    label: text,
    hostKey: host.hostKey || '',
    hostName: host.name || '',
    el: $('#ai-input'),
  });
  if (chip) focusAiComposer();
  return chip;
}

/// 当前 AI 会话是否已经把该主机纳入 scope（供入口做「越界」提示）。
export function hostInActiveScope(hostKey) {
  const th = activeThread();
  if (!th) return false;
  return threadScope(th, state.hosts).includes(hostKey);
}
