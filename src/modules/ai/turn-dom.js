import { aiBridge } from './bridge.js';
import { renderTurnDiffChips } from './diff-chips.js';
import { $, copyText, state, toast } from '../core.js';
import { setFoldOpen } from '../core/motion.js';
import { icon } from '../../shared/icons.js';


/// 轻量中间说明行：无头像、无元信息、无气泡，2px accent 左竖条 + 单行正文。
export function createLiveNote(text = '') {
  const note = mkEl('div', 'ai-live-note');
  const bar = mkEl('span', 'ai-live-note-bar');
  bar.setAttribute('aria-hidden', 'true');
  const body = mkEl('div', 'ai-live-note-text');
  const raw = String(text || '').trim();
  if (!raw.includes('`')) {
    body.textContent = raw;
  } else {
    const parts = raw.split('`');
    parts.forEach((part, i) => {
      if (!part) return;
      if (i % 2 === 1) body.appendChild(mkEl('code', null, part));
      else body.appendChild(document.createTextNode(part));
    });
  }
  if (!body.children?.length && !body.textContent) body.textContent = raw;
  note.append(bar, body);
  return note;
}


// 本轮 DOM 归属标记：回合开始时换一个新 token，回合内挂进来的节点都带上它，
// 收口时按 token 收集。比"锚点节点 + 遍历兄弟"稳——DOM 上限裁剪掉旧节点时
// 锚点可能先被裁掉，token 标记则只影响被裁掉的那些节点。
export function markTurnNode(thread, el) {
  if (!el || !thread) return;
  if (thread.turnToken) el.__turn = thread.turnToken;
  if (thread.id) el.__threadId = thread.id;
}


// ── 两级渐进披露折叠块（T3 Code 风格）─────────────────────────────────────
// 一级：`工作了 1 分 42 秒 · 1 失败 ›` —— 无底色无边框的一行，紧贴结论上方。
// 二级：`.ai-turn-summary-row`（汇总 + 只读时间戳）+ 原子步骤单行，单行点开原地
// 展开 `.ai-step-detail-panel`。
//
// 唯一 DOM 工厂：流式收口（endAiTurn，拿现成的节点）与磁盘历史回放
// （renderThreadEntries，拿 entries 数据）都只走 buildTurnFoldFragment /
// createTurnFold，杜绝「实时一套、回放另一套」的 DOM 分叉。
const STEP_ICON_OF = {
  thinking: 'brain',
  exec: 'terminal',
  read_terminal: 'terminal',
  read_file: 'file',
  tail_file: 'file',
  edit_file: 'file',
  search_file: 'search',
  list_dir: 'folder',
  file_size: 'info',
  read_journal: 'listChecks',
  host_info: 'info',
};


/// 中间省略的路径渲染：目录可省略、文件名完整。步骤行的文件类工具都走这条。
const STEP_PATH_TOOLS = new Set(['read_file', 'tail_file', 'search_file', 'list_dir', 'file_size', 'edit_file']);


export function stepIconName(tool) {
  return STEP_ICON_OF[String(tool || '')] || 'file';
}


/// 过程区时间统一中文：`6.3 秒`（≥10s 取整）。空值不渲染。
export function fmtStepDuration(ms) {
  const v = Number(ms);
  if (ms == null || !Number.isFinite(v) || v < 0) return '';
  return v >= 10_000 ? `${Math.round(v / 1000)} 秒` : `${(v / 1000).toFixed(1)} 秒`;
}


/// 一级折叠头的中文耗时：`工作了 23 秒` / `工作了 1 分 42 秒`。
export function fmtWorkDuration(ms) {
  const totalSec = Math.max(1, Math.round(Math.max(0, Number(ms) || 0) / 1000));
  if (totalSec < 60) return `工作了 ${totalSec} 秒`;
  return `工作了 ${Math.floor(totalSec / 60)} 分 ${totalSec % 60} 秒`;
}


/// 汇总行右侧的只读时间戳 HH:MM。
export function fmtClock(at) {
  const d = new Date(Number(at) || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}


function splitStepPath(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('/');
  if (i <= 0) return { dir: '', file: s };
  return { dir: s.slice(0, i + 1), file: s.slice(i + 1) };
}


export function mkEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}


/// 步骤行预览内容：文件类拆「目录 + 文件名」（中间省略且不产生拼接空格），
/// 命令走等宽单行，其它工具用一句说明。
function fillStepPreview(preview, step, tool, showHost = false) {
  // 单机回放不画 @主机：host 字段在落库时就写进去了，能否渲染只由「本轮主机数」决定，
  // 流式与历史回放走同一条判定（与 ai-agent-ui 的 hostsInTurn() > 1 同构）。
  const host = showHost ? String(step.host || '').replace(/^@/, '').trim() : '';
  if (host) preview.append(mkEl('span', 'ai-step-host-prefix', '@' + host));
  const raw = String(step.command ?? step.text ?? '').trim();
  if (STEP_PATH_TOOLS.has(tool) && raw) {
    const { dir, file } = splitStepPath(raw);
    // dir 与 file 必须是兄弟节点且之间不插空白：目录省略后路径不能多出一个空格。
    if (dir) preview.append(mkEl('span', 'ai-step-dir', dir));
    preview.append(mkEl('span', 'ai-step-file', file));
    return;
  }
  const label = tool === 'thinking'
    ? firstThinkingLine(raw)
    : (step.preview || raw || String(step.name || tool));
  preview.append(mkEl('span', 'ai-step-preview-text', label));
}


/// 思考行只露第一句（完整推理进二级面板）。
function firstThinkingLine(text) {
  const line = String(text || '').split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean)[0] || '';
  const chars = Array.from(line);
  return chars.length > 90 ? chars.slice(0, 90).join('') + '…' : line;
}


/// 等宽输出是否需要横向滚动：展开时量一次，只有真的溢出才给右侧淡出提示
/// （常驻 mask 会把不溢出的短输出右缘也磨掉）。
/// 淡出由外层 `.ai-step-detail-code` 承载（边框/圆角/底色都在它身上），
/// 所以可滚标记同时打到外层，避免 mask 直接作用在带边框的 `<pre>` 上。
export function markPreScrollable(pre) {
  if (!pre) return;
  const flag = (pre.scrollWidth || 0) > (pre.clientWidth || 0) + 1 ? '1' : '0';
  pre.dataset.scrollable = flag;
  const code = pre.parentElement;
  if (code?.classList?.contains('ai-step-detail-code')) code.dataset.scrollable = flag;
}


/// 二级详情面板：顶栏（状态前置 + 复制）与正文（思考段落 / 命令输出）。
function buildStepDetailPanel(step, tool, status) {
  const panel = mkEl('div', 'ai-step-detail-panel nb-fold');
  setFoldOpen(panel, false);
  const foldInner = mkEl('div', 'nb-fold-inner');
  const content = mkEl('div', 'ai-step-detail-body');
  const isError = status === 'error';
  const meta = mkEl('div', 'ai-step-detail-meta');
  const left = mkEl('span', 'ai-step-detail-meta-left' + (isError ? ' is-error' : ''));
  if (tool === 'thinking') {
    const dur = fmtStepDuration(step.durationMs);
    left.textContent = '思考片段' + (dur ? ` · ${dur}` : '');
  } else {
    // 状态前置：exec 只认退出码；其它工具失败时必须是「失败」，不能把失败标成「完成」。
    const exitLabel = tool === 'exec'
      ? `退出码 ${step.exitCode ?? (isError ? 1 : 0)}`
      : (isError ? '失败' : (step.label || '完成'));
    const host = String(step.host || '').replace(/^@/, '').trim();
    const dur = fmtStepDuration(step.durationMs);
    left.textContent = [exitLabel, host ? `@${host}` : '', dur].filter(Boolean).join(' · ');
  }
  const cmd = String(step.command || '').trim();
  const out = String(step.output || '').trim();
  // `$ 命令` 只属于 exec：read_file / edit_file 的 command 是路径，拼上去会变成
  // `$ /etc/nginx/nginx.conf`（历史详情与复制内容都失真）。
  const copyPayload = tool === 'thinking'
    ? String(step.text || '')
    : (tool === 'exec'
      ? [cmd ? `$ ${cmd}` : '', out].filter(Boolean).join('\n')
      : [cmd, out].filter(Boolean).join('\n'));
  const copy = mkEl('button', 'ai-step-copy-btn');
  copy.type = 'button';
  copy.innerHTML = `${icon('copy', { size: 11 })}<span>复制</span>`;
  copy.addEventListener('click', (e) => {
    e.stopPropagation();
    Promise.resolve(copyText(copyPayload)).catch(() => {});
    copy.classList.add('copied');
    copy.innerHTML = `${icon('check', { size: 11 })}<span>已复制</span>`;
    setTimeout(() => {
      if (!copy.isConnected) return;
      copy.classList.remove('copied');
      copy.innerHTML = `${icon('copy', { size: 11 })}<span>复制</span>`;
    }, 1500);
  });
  meta.append(left, copy);
  content.append(meta);
  if (tool === 'thinking') {
    content.append(mkEl('div', 'ai-step-detail-prose', String(step.text || '')));
  } else {
    const pre = mkEl('pre', 'ai-step-detail-pre' + (isError ? ' is-wrap' : ''));
    const body = out || String(step.text || '').trim() || '（历史记录未保留完整输出）';
    pre.textContent = tool === 'exec' && cmd ? `$ ${cmd}\n${body}` : body;
    // 边框 / 圆角 / 底色 / overflow 在容器上承载：<pre> 只负责滚动，
    // 右侧淡出用容器伪元素叠一条渐变，不会再把右边框和圆角一起溶掉。
    const code = mkEl('div', 'ai-step-detail-code');
    code.append(pre);
    content.append(code);
  }
  foldInner.append(content);
  panel.append(foldInner);
  return panel;
}


/// 一级折叠头 + 二级展开区（返回两段节点，调用方决定包在哪个容器里）。
/// `steps` 走数据（历史回放），`nodes` 走现成节点（流式收口），两条路同构。
export function buildTurnFoldFragment({
  durationMs = null,
  time = '',
  steps = null,
  nodes = null,
  countNodes = null,
  stepList = null,
  hostCount = 1,
  onToggle = null,
} = {}) {
  const counts = foldCounts({ steps, nodes: nodes || countNodes || (stepList ? [...stepList.children] : null) });
  const failCount = counts.failCount;

  const head = mkEl('button', 'ai-turn-fold-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', 'false');
  const label = mkEl('span', 'ai-turn-fold-label');
  // 老历史没有回合耗时：优雅回退成「已执行 N 步」，不留一个空头。
  label.textContent = durationMs == null ? `已执行 ${counts.stepCount} 步` : fmtWorkDuration(durationMs);
  head.append(label);
  if (failCount) head.append(mkEl('span', 'ai-turn-fold-fail', ` · ${failCount} 失败`));
  const chev = mkEl('span', 'ai-turn-fold-chev');
  chev.innerHTML = icon('chevronRight', { size: 12 });
  head.append(chev);

  const body = mkEl('div', 'ai-turn-fold-body nb-fold');
  setFoldOpen(body, false);
  const foldInner = mkEl('div', 'nb-fold-inner');
  const content = mkEl('div', 'ai-turn-fold-content');

  // 汇总行：`[hammer] 已执行 13 条命令，1 项环境识别` + 右对齐只读时间戳。
  const row = mkEl('div', 'ai-turn-summary-row');
  const sumIcon = mkEl('span', 'ai-turn-summary-icon');
  sumIcon.innerHTML = icon('hammer', { size: 13 });
  const sumText = mkEl('span', 'ai-turn-summary-text');
  sumText.append(mkEl('span', null, turnSummaryLabel({ ...counts, hostCount })));
  if (failCount) {
    sumText.append(mkEl('span', 'is-fail-txt', hostCount > 1 ? ` · ${failCount} 失败` : `，${failCount} 项失败`));
  }
  const sumTime = mkEl('span', 'ai-turn-summary-time', time || '');
  if (!time) sumTime.hidden = true;
  row.append(sumIcon, sumText, sumTime);
  content.append(row);

  // 单机（hostCount <= 1）回放不渲染 @主机 前缀：与流式态 hostsInTurn() > 1 同一条判定。
  const showHost = hostCount > 1;
  const mapStep = (s) => {
    if (!s) return null;
    if (s.kind === 'note') return createLiveNote(s.text || '');
    if (s.kind === 'thinking') return createThinkingItem(s);
    return createStepItem(s, { showHost });
  };
  const list = steps ? steps.map(mapStep).filter(Boolean) : (nodes || []);
  // 步骤行统一进共享列表容器：执行中视窗（.ai-live-steps）与收口后的折叠区用的是
  // 同一个 .ai-step-list（gap 2px / 22px 行高），收口只是换父容器，像素零跳变。
  let listEl = stepList || null;
  const ensureList = () => {
    if (!listEl) {
      listEl = mkEl('div', 'ai-step-list');
      content.append(listEl);
    }
    return listEl;
  };
  if (stepList) content.append(stepList);
  for (const node of list) {
    if (!node) continue;
    if (node.classList?.contains('ai-step') || node.classList?.contains('ai-live-note')) {
      ensureList().append(node);
      continue;
    }
    content.append(node);
  }
  renderTurnDiffChips(content, { steps, nodes: nodes || (listEl ? [...listEl.children] : null) });
  foldInner.append(content);
  body.append(foldInner);

  head.addEventListener('click', () => {
    const nextOpen = body.hidden;
    setFoldOpen(body, nextOpen);
    head.setAttribute('aria-expanded', String(nextOpen));
    onToggle?.(nextOpen);
  });
  return { head, body };
}


/// 折叠区的统计口径：命令行数 / 环境识别 / 失败数 / 步骤数。
/// 传节点时按 `.ai-step`（含后代）数，传数据时按 kind 数 —— 同一个口径。
function foldCounts({ steps, nodes } = {}) {
  let stepCount = 0;
  let cmdCount = 0;
  let envCount = 0;
  let failCount = 0;
  if (Array.isArray(steps)) {
    for (const s of steps) {
      if (!s) continue;
      if (s.kind === 'note') continue;
      stepCount += 1;
      if (s.kind === 'thinking') continue;
      const tool = String(s.tool || s.name || '');
      if (tool === 'exec') cmdCount += 1;
      if (tool === 'host_info') envCount += 1;
      // 失败口径：显式 error/warn，或 exec 非零退出码（落库时 status 可能仍是 ok，
      // 旧版记录甚至没有 status —— 退出码是权威信号）。
      if (s.status === 'error' || s.status === 'warn'
        || (tool === 'exec' && s.exitCode != null && Number(s.exitCode) !== 0)) failCount += 1;
    }
    return { stepCount, cmdCount, envCount, failCount };
  }
  for (const n of nodes || []) {
    if (!n || n.classList?.contains?.('ai-live-note')) continue;
    const list = n?.matches?.('.ai-step') ? [n] : [...(n?.querySelectorAll?.('.ai-step') || [])];
    for (const item of list) {
      stepCount += 1;
      const tool = String(item.dataset?.tool || '');
      if (tool === 'exec') cmdCount += 1;
      if (tool === 'host_info') envCount += 1;
      if (item.dataset?.status === 'error') failCount += 1;
    }
  }
  return { stepCount, cmdCount, envCount, failCount };
}


/// 汇总行文案：单机 `已执行 13 条命令，1 项环境识别`；
/// 多机 `3 台主机 · 4 条命令`（主机数已占前缀，命令数不再叠「已执行」，否则 360px 放不下）。
export function turnSummaryLabel({ hostCount = 1, cmdCount = 0, envCount = 0, stepCount = 0 } = {}) {
  const cmds = cmdCount ? `${cmdCount} 条命令` : `${stepCount} 步`;
  if (hostCount > 1) {
    return [`${hostCount} 台主机`, cmds, envCount ? `${envCount} 项环境识别` : ''].filter(Boolean).join(' · ');
  }
  const parts = [cmdCount ? `已执行 ${cmdCount} 条命令` : `已执行 ${stepCount} 步`];
  if (envCount) parts.push(`${envCount} 项环境识别`);
  return parts.join('，');
}


/// 只读原子步骤行（历史回放 / 折叠区里的普通工具步骤）。
export function createStepItem(step = {}, { showHost = false } = {}) {
  const tool = String(step.tool || step.name || 'tool');
  const raw = String(step.status || 'ok');
  // exec 的非零退出码就是失败态，旧版记录可能把 status 落成 ok。
  const exitFail = tool === 'exec' && step.exitCode != null && Number(step.exitCode) !== 0;
  const status = raw === 'error' || raw === 'warn' || exitFail ? 'error' : raw;
  const item = mkEl('div', 'ai-step ai-step-item');
  item.dataset.tool = tool;
  item.dataset.status = status;
  if (step.at) item.dataset.at = String(step.at);
  const row = mkEl('div', 'ai-step-row');
  const head = mkEl('button', 'ai-step-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', 'false');
  const ic = mkEl('span', 'ai-step-icon');
  const icoTool = mkEl('span', 'ai-step-ico-tool');
  icoTool.innerHTML = icon(stepIconName(tool), { size: 16 });
  const icoChev = mkEl('span', 'ai-step-ico-chev');
  icoChev.innerHTML = icon('chevronDown', { size: 12 });
  ic.append(icoTool, icoChev);
  const preview = mkEl('span', 'ai-step-preview'
    + (tool === 'exec' ? ' is-mono' : '')
    + (STEP_PATH_TOOLS.has(tool) ? ' is-path' : ''));
  fillStepPreview(preview, step, tool, showHost);
  const statusEl = mkEl('span', 'ai-step-status');
  if (status === 'error') {
    statusEl.classList.add('ai-step-status-error');
    statusEl.textContent = tool === 'exec' ? `退出码 ${step.exitCode ?? 1}` : '失败';
  } else if (status === 'skipped') {
    statusEl.classList.add('ai-step-status-muted');
    statusEl.textContent = step.reason === 'sudo' ? '未输入密码' : '已跳过';
  } else if (status === 'aborted') {
    statusEl.classList.add('ai-step-status-muted');
    statusEl.textContent = '已中止';
  } else {
    statusEl.classList.add('ai-step-status-muted');
    statusEl.textContent = fmtStepDuration(step.durationMs);
    // 纯耗时单独打标：260px 窄档只隐藏它，不能连「待确认 / 已跳过」一起收掉。
    if (statusEl.textContent) statusEl.classList.add('ai-step-status-dur');
  }
  const chev = mkEl('span', 'ai-step-chev');
  chev.innerHTML = icon('chevronRight', { size: 12 });
  head.append(ic, preview, statusEl, chev);
  row.append(head);
  const panel = buildStepDetailPanel(step, tool, status);
  let measureRaf = null;
  const cancelMeasureRaf = () => {
    if (measureRaf != null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(measureRaf);
      measureRaf = null;
    }
  };
  head.addEventListener('click', () => {
    const nextOpen = panel.hidden;
    setFoldOpen(panel, nextOpen);
    head.setAttribute('aria-expanded', String(nextOpen));
    cancelMeasureRaf();
    if (!nextOpen) return;
    const pre = panel.querySelector('.ai-step-detail-pre');
    if (!pre) return;
    const measure = () => {
      measureRaf = null;
      if (panel.isConnected === false || panel.hidden) return;
      markPreScrollable(pre);
    };
    if (typeof requestAnimationFrame === 'function') {
      measureRaf = requestAnimationFrame(measure);
    } else {
      measure();
    }
  });
  item.append(row, panel);
  return item;
}


/// 只读思考片段行：一级只露首句，二级给完整推理 + 复制。
export function createThinkingItem({ text = '', durationMs = null, at = null } = {}) {
  const item = createStepItem({
    tool: 'thinking',
    status: 'ok',
    text: String(text || ''),
    durationMs,
    at,
  });
  item.dataset.tool = 'thinking';
  return item;
}


/// 一次性 AI 回合容器：唯一 Logo + 2 行统一回合头（第 1 行元信息、第 2 行折叠入口 + 去框作用域）。
export function createTurnGroup({ thread = null, stamp = null } = {}) {
  const group = mkEl('div', 'ai-turn-group');
  group.dataset.state = 'running';
  group.dataset.hasTools = 'false';
  const head = mkEl('div', 'ai-turn-head');
  const meta = mkEl('div', 'ai-meta');
  const avatar = mkEl('span', 'ai-avatar');
  avatar.setAttribute('aria-hidden', 'true');
  avatar.innerHTML = '<img src="./ai-avatar.svg" alt="" width="24" height="24">';
  const metaText = makeMetaText(stamp || fmtClock(Date.now()));
  const copy = mkEl('button', 'ai-copy');
  copy.type = 'button';
  copy.title = '复制本轮回答';
  copy.setAttribute('aria-label', '复制本轮回答');
  copy.innerHTML = icon('copy', { size: 11 });
  copy.hidden = true;
  copy.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const ok = await copyText(group.__copyPayload ?? '');
    if (!ok) { toast('复制失败：剪贴板不可用', 'error'); return; }
    copy.classList.add('copied');
    copy.innerHTML = icon('check') + '<span>已复制</span>';
    setTimeout(() => {
      copy.classList.remove('copied');
      copy.innerHTML = icon('copy', { size: 11 });
    }, 1500);
  });
  meta.append(avatar, metaText, copy);
  const subhead = mkEl('div', 'ai-turn-subhead');
  head.append(meta, subhead);
  group.append(head);
  group.__head = head;
  group.__subhead = subhead;
  group.__metaText = metaText;
  group.__copy = copy;
  group.__stamp = stamp || fmtClock(Date.now());
  if (thread) markTurnNode(thread, group);
  return group;
}


/// 元信息行分段：时间/模型/思考档位/tokens 各为独立 nowrap span（整段折行）。
export function writeMetaParts(metaEl, parts) {
  if (!metaEl) return;
  const seg = (Array.isArray(parts) ? parts : []).filter((x) => x != null && x !== '').map((x) => String(x));
  if (!metaEl.__segmented && !(metaEl.children?.length)) {
    // 兼容桩对象/旧结构：没有分段标记且没有子节点时退回纯文本
    metaEl.textContent = seg.join(' · ');
    return;
  }
  metaEl.__segmented = true;
  const nodes = seg.map((part, i) => mkEl('span', 'ai-meta-seg', i === 0 ? part : ` · ${part}`));
  if (typeof metaEl.replaceChildren === 'function') metaEl.replaceChildren(...nodes);
  else {
    metaEl.children = nodes;
    metaEl.textContent = seg.join(' · ');
  }
}


export function makeMetaText(stamp) {
  const el = mkEl('span', 'ai-meta-text');
  el.__segmented = true;
  writeMetaParts(el, [stamp]);
  return el;
}


export function turnGroupOf(el) {
  if (!el) return null;
  if (el.__turnGroup) return el.__turnGroup;
  try { return el.closest?.('.ai-turn-group') || null; } catch { return null; }
}


/// 回合头第 1 行元信息重绘：
/// - 有工具步骤且执行中：`时间 · 模型 · 思考:档位 · 执行中`
/// - 有工具步骤且完成：`时间 · 模型 · 思考:档位 · tokens …`（省略末尾单步耗时）
/// - 无工具步骤：保留 tokens 与单次耗时（纯问答）
export function paintTurnMeta(group) {
  if (!group) return;
  const metaEl = group.__metaText || group.querySelector?.('.ai-meta-text');
  if (!metaEl) return;
  const d = group.__metaData || {};
  const parts = [group.__stamp || fmtClock(Date.now())];
  if (d.model) parts.push(d.model);
  if (d.effortLabel) parts.push(`思考:${d.effortLabel}`);
  if (d.trimmed) parts.push(d.trimmed);
  const hasTools = group.dataset.hasTools === 'true';
  const running = group.dataset.state !== 'done';
  if (hasTools && running) {
    parts.push('执行中');
  } else {
    if (d.tokens) parts.push(d.tokens);
    if (!hasTools && d.elapsedMs != null) parts.push((d.elapsedMs / 1000).toFixed(1) + 's');
  }
  writeMetaParts(metaEl, parts);
}


export function setTurnScopeOnGroup(group, { text = '', hosts = [], totalHosts = 1, modeLabel = '手动确认', tip = '' } = {}) {
  if (!group) return null;
  const subhead = group.__subhead || group.querySelector?.('.ai-turn-subhead');
  if (!subhead) return null;
  const multi = Number(totalHosts) > 1;
  const names = (Array.isArray(hosts) ? hosts : []).filter(Boolean);
  const scopeText = text || (multi
    ? `${Number(totalHosts)} 台主机 · ${modeLabel}`
    : `${names[0] || '本机'} · ${modeLabel}`);
  const tipText = multi ? (tip || names.join('、')) : '';
  let scope = subhead.querySelector('.ai-turn-scope');
  if (!scope) {
    scope = mkEl('span', 'ai-turn-scope');
    const ico = mkEl('span', 'ai-turn-scope-ico');
    ico.innerHTML = icon('zap', { size: 11 });
    const txt = mkEl('span', 'ai-turn-scope-text');
    const tipEl = mkEl('span', 'ai-turn-scope-tip');
    scope.append(ico, txt, tipEl);
    subhead.append(scope);
  }
  scope.dataset.multi = String(multi);
  scope.setAttribute('tabindex', multi ? '0' : '-1');
  scope.querySelector('.ai-turn-scope-text').textContent = scopeText;
  const tipEl = scope.querySelector('.ai-turn-scope-tip');
  tipEl.textContent = tipText;
  tipEl.hidden = !tipText;
  scope.title = multi ? `${names.join('、')} · ${modeLabel}` : `作用域：${scopeText}`;
  return scope;
}


/// 运行中更新本轮第 2 行去框作用域（由 recordTouchedHost 调用，不再插入独立 .ai-notice）。
export function setTurnScope(thread, info = {}) {
  const group = thread?.turnGroupEl?.parentNode ? thread.turnGroupEl : null;
  if (!group) return null;
  return setTurnScopeOnGroup(group, info);
}


/// 工具回合开始：换新 token 并记录回合起点（endAiTurn 用它们认本轮节点、算耗时）。
export function beginAiTurn(thread) {
  const token = {};
  if (thread) {
    thread.turnToken = token;
    thread.turnStartedAt = Date.now();
    // 新回合的第一步必须另起过程视窗，不能续到上一轮那个（可能还没收口）
    thread.liveStepsEl = null;
    const group = createTurnGroup({ thread, stamp: fmtClock(thread.turnStartedAt) });
    group.__turn = token;
    const container = aiBridge.ensureThreadContainer(thread) || $('#ai-messages');
    if (container) container.appendChild(group);
    thread.turnGroupEl = group;
    if (thread.id === state.activeThreadId) aiBridge.aiStickScroll();
  }
  return token;
}
