// AI 工具循环的界面：步骤行、确认卡、sudo 密码卡、继续询问、变更清单、主机条。
// 卡片都挂在对应步骤行里（而不是全局模态）：命令和决定始终在一起，也不与
// 模态层级、「模态打开时终端拒写」的规则互相干扰。
import { icon } from '../shared/icons.js';
import { hostMatchesQuery } from '../shared/ai-host-search.js';
import { $, api, copyText } from './core.js';
import { closeAnchoredPopover, openAnchoredPopover } from './popover.js';

const TOOL_ICONS = {
  exec: 'terminal', read_terminal: 'terminal', read_file: 'file', tail_file: 'file', search_file: 'search',
  list_dir: 'folder', file_size: 'info', read_journal: 'listChecks', host_info: 'info', edit_file: 'file',
};
const LOG_MAX = 200_000;

// toolRunId → 步骤 DOM，ai:tool-output 按它路由。
const runs = new Map();

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function btn(text, cls) {
  const b = el('button', cls, text);
  b.type = 'button';
  return b;
}

export function stepTitle(step) {
  const a = step.args || {};
  switch (step.tool) {
    case 'exec': return ['执行', a.cmd || ''];
    case 'read_file': return ['读取', (a.path || '') + (a.offset ? `（第 ${a.offset} 字节起）` : '')];
    case 'tail_file': return ['查看末尾', (a.path || '') + (a.lines ? ` · ${a.lines} 行` : '')];
    case 'search_file': return ['搜索', `${a.path || ''} · “${a.pattern ?? ''}”`];
    case 'list_dir': return ['列出目录', a.path || ''];
    case 'file_size': return ['查看大小', a.path || ''];
    case 'read_journal': return ['读取系统日志', [a.unit, a.since, a.grep].filter(Boolean).join(' · ')];
    case 'host_info': return ['识别主机环境', ''];
    case 'read_terminal': return ['读取终端', a.lines ? `最近 ${a.lines} 行` : '最近输出'];
    case 'edit_file': return ['修改配置', a.path || ''];
    default: return [step.tool, ''];
  }
}

/// 中间省略的路径渲染：目录可省略、文件名完整（.ai-step-dir 可收缩，.ai-step-file 不收缩）。
/// 尾部一律截断会把 nginx.conf 这类关键文件名吞掉，运维看步骤头就是要认文件名。
const PATH_TOOLS = new Set(['read_file', 'tail_file', 'search_file', 'list_dir', 'file_size', 'edit_file']);

function splitPath(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('/');
  if (i <= 0) return { dir: '', file: s };
  return { dir: s.slice(0, i + 1), file: s.slice(i + 1) };
}

function shortSha(sha, keep = 12) {
  const s = String(sha || '');
  return s ? s.slice(0, keep) + '…' : '—';
}

function baseName(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function fmtSecs(ms) {
  return ms >= 10_000 ? Math.round(ms / 1000) + ' 秒' : (ms / 1000).toFixed(1) + ' 秒';
}

/// 授权条目：后端给数组（一条命令可同时命中下载、修改文件等多类），每条 {rule, label, keys}。
function grantItems(v) {
  return (Array.isArray(v) ? v : v ? [v] : []).filter((a) => a?.keys?.length);
}

function grantText(items, sep = ' · ') {
  return items.map((a) => `${a.label}${sep}${a.keys.join('、')}`).join('；');
}

/// 只在用户正在 AI 面板里操作时抢焦点：用户在终端里打字时弹出卡片不能吞掉按键。
function aiPanelFocused() {
  const panel = $('#ai-panel');
  return !!(panel && document.activeElement && panel.contains(document.activeElement));
}

export function routeToolOutput({ toolRunId, chunk }) {
  const refs = runs.get(toolRunId);
  if (!refs || !chunk) return;
  let text = refs.log.textContent + chunk;
  if (text.length > LOG_MAX) text = '…（前面的输出已省略）\n' + text.slice(-LOG_MAX);
  refs.log.textContent = text;
  refs.log.scrollTop = refs.log.scrollHeight;
  // 运行中只透出最后一行实时尾行（单行省略）：详情面板保持收起，过程不抢正文。
  if (refs.tail) {
    const last = String(chunk).split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean).pop() || '';
    if (last) {
      refs.tail.textContent = last;
      refs.tail.hidden = false;
    }
  }
  refs.onGrow?.();
}

export function createAiNoticeElement({ kind = '', level = 'info', iconName = 'zap', text = '', actions = [] } = {}) {
  const row = el('div', 'ai-notice' + (level && level !== 'info' ? ' ' + level : ''));
  if (kind) row.dataset.kind = kind;
  if (level) row.dataset.level = level;
  row.dataset.role = 'notice';
  const ic = el('span', 'ai-notice-icon mi');
  ic.innerHTML = icon(iconName, { size: 12 });
  const txt = el('span', 'ai-notice-text', text);
  row.append(ic, txt);
  row.__label = txt;
  if (Array.isArray(actions) && actions.length) {
    const actWrap = el('span', 'ai-notice-actions');
    for (const a of actions) {
      if (!a || !a.label) continue;
      const b = btn(a.label, 'ai-notice-act' + (a.className ? ' ' + a.className : ''));
      if (a.action) b.dataset.noticeAction = a.action;
      if (a.hostKey) b.dataset.hostKey = a.hostKey;
      if (typeof a.onClick === 'function') {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          a.onClick(e, row);
        });
      }
      actWrap.append(b);
    }
    row.append(actWrap);
  }
  return row;
}

export function createAgentAdapter({ mount, onGrow, isActive, setPending, onRunAndAuto, canAllow, onAllowAlways, audit, canUseSaved, onReconnectHost, onRollbackEdit, hostCount }) {
  const steps = new Map();
  let stepOrdinal = 0;
  // 单机回合不画 @主机：一个会话里每行都重复主机名是纯噪音。
  const hostsInTurn = () => (typeof hostCount === 'function' ? Number(hostCount()) || 1 : 1);

  /// 状态位只有灰阶与危险两档：正常态用克制灰阶，失败才用醒目 danger。
  const stateText = (refs, text, cls = '') => {
    refs.state.textContent = text;
    const error = cls === 'error';
    refs.state.className = 'ai-step-status '
      + (error ? 'ai-step-status-error' : 'ai-step-status-muted')
      + (cls === 'dur' ? ' ai-step-status-dur' : '');
    refs.state.hidden = !text;
  };

  const hostTextOf = (step) => String(step?.hostName || step?.args?.host || '').replace(/^@/, '').trim();

  /// 等宽输出是否需要横向滚动：展开时量一次，只有真溢出才给右侧淡出提示。
  /// 淡出由外层 `.ai-step-detail-code` 承载（边框/圆角/底色在它身上）。
  const markScrollable = (pre) => {
    if (!pre) return;
    const flag = (pre.scrollWidth || 0) > (pre.clientWidth || 0) + 1 ? '1' : '0';
    pre.dataset.scrollable = flag;
    const code = pre.parentElement;
    if (code?.classList?.contains('ai-step-detail-code')) code.dataset.scrollable = flag;
  };

  /// 多机回合才画轻量 @host 前缀（无边框、--muted），单机整段不渲染。
  const applyStepHost = (refs, step) => {
    const host = hostTextOf(step);
    const show = !!host && hostsInTurn() > 1;
    refs.hostPrefix.textContent = show ? '@' + host : '';
    refs.hostPrefix.hidden = !show;
    return show;
  };

  /// 预览内容：exec 走等宽命令，路径类拆「目录 + 文件名」，其它工具给一句说明。
  const paintPreview = (refs, step) => {
    applyStepHost(refs, step);
    const pathTools = PATH_TOOLS.has(step.tool);
    refs.previewBox.className = 'ai-step-preview'
      + (step.tool === 'exec' ? ' is-mono' : '')
      + (pathTools ? ' is-path' : '');
    // 只清预览内容，@host 前缀是常驻首子节点。
    for (const child of [...refs.previewBox.children]) {
      if (child !== refs.hostPrefix) refs.previewBox.removeChild(child);
    }
    const args = step.args || {};
    const path = String(args.path || '');
    if (pathTools && path) {
      const { dir, file } = splitPath(path);
      // 目录与文件名必须是兄弟节点且之间不插空白：目录省略后不能多出一个空格。
      if (dir) refs.previewBox.append(el('span', 'ai-step-dir', dir));
      refs.previewBox.append(el('span', 'ai-step-file', file));
      const extra = String(stepTitle(step)[1] || '').slice(path.length);
      if (extra) refs.previewBox.append(el('span', 'ai-step-note', extra));
      return;
    }
    if (step.tool === 'exec') {
      refs.previewBox.append(el('span', 'ai-step-preview-text', String(args.cmd || '')));
      return;
    }
    const [verb, detail] = stepTitle(step);
    refs.previewBox.append(el('span', 'ai-step-preview-text', [verb, detail].filter(Boolean).join(' ')));
  };

  /// 二级详情面板：顶栏「状态前置 + 复制」，正文是命令与输出（错误日志折行）。
  const paintDetailPanel = (refs, step, res, { failed = false, running = false } = {}) => {
    const isExec = step.tool === 'exec';
    const host = hostTextOf(step);
    const dur = res?.durationMs != null ? fmtSecs(res.durationMs) : '';
    const exitLabel = running
      ? '执行中'
      : isExec
        ? `退出码 ${res?.exitCode ?? (failed ? 1 : 0)}`
        : (failed ? '失败' : '完成');
    refs.metaLeft.className = 'ai-step-detail-meta-left' + (failed ? ' is-error' : '');
    refs.metaLeft.textContent = [exitLabel, host ? '@' + host : '', dur].filter(Boolean).join(' · ');
    const cmd = String(step.args?.cmd || '').trim();
    const body = String(res?.output || res?.note || (failed ? res?.message : '') || '').trim();
    const out = body || (running ? '（等待输出…）' : '（无输出）');
    // 等宽表格类输出保留列对齐（横向滚动 + 右侧淡出提示），错误日志折行。
    refs.log.className = 'ai-step-detail-pre' + (failed ? ' is-wrap' : '');
    refs.log.textContent = isExec && cmd ? `$ ${cmd}\n${out}` : out;
    refs.copyPayload = isExec && cmd ? `$ ${cmd}\n${body}` : body;
  };

  /// 步骤失败时把完整原因放进卡内的独立错误行（不再挤进 26px 的状态位）。
  /// session_gone / host_unreachable 时右侧给「重连」，回调由调用方注入。
  const setStepError = (refs, step, res) => {
    if (!refs.errEl) return;
    const msg = String(res?.message || '').trim();
    const hostKey = step?.hostKey || step?.host || '';
    const canReconnect = (res?.code === 'session_gone' || res?.code === 'host_unreachable')
      && !!hostKey && typeof onReconnectHost === 'function';
    refs.errEl.replaceChildren();
    if (!msg && !canReconnect) { refs.errEl.hidden = true; return; }
    refs.errEl.append(el('span', 'ai-step-err-txt', msg || '主机已断开'));
    if (canReconnect) {
      const act = btn('重连', 'ai-step-err-act');
      act.addEventListener('click', async (e) => {
        e.stopPropagation();
        act.disabled = true;
        act.textContent = '连接中…';
        let ok = false;
        try { ok = !!(await onReconnectHost(hostKey)); } catch { ok = false; }
        act.textContent = ok ? '已重连' : '重连失败';
        act.dataset.ok = ok ? 'true' : 'false';
        setTimeout(() => {
          if (act.isConnected) { act.disabled = false; act.textContent = '重连'; }
        }, 2400);
      });
      refs.errEl.append(act);
    }
    refs.errEl.hidden = false;
    refs.errEl.title = msg;
  };

  const clearTicker = (refs) => {
    clearInterval(refs.timer);
    refs.timer = 0;
  };

  /// 挂出确认/密码卡时统一收口等待态。
  /// 后端判定 needs-confirm / needs-sudo-password 后立刻 Drop 掉 RunGuard，这一轮预检的
  /// toolRunId 已从后端 runs 表里消失：不停表就会一直假报「运行中 N 秒」，不摘按钮则点了
  /// 必是 ai:tool-cancel → cancelled:false 的死操作。确认后由下一轮 stepRun 用新
  /// toolRunId 重新起表、重新挂按钮。
  const pauseStepForCard = (refs, label) => {
    clearTicker(refs);
    refs.stopBtn?.remove();
    refs.stopBtn = null;
    if (refs.runId) runs.delete(refs.runId);
    refs.runId = null;
    refs.root.dataset.status = 'pending';
    refs.tail.hidden = true;
    stateText(refs, label, 'muted');
  };

  const stepPreviewSummary = (refs) => {
    const host = String(refs.hostPrefix?.textContent || '').trim();
    const box = refs.previewBox;
    const parts = [...(box?.children || [])].filter((n) => n && n !== refs.hostPrefix).map((n) => String(n.textContent || ''));
    let body = (parts.length ? parts.join('') : String(box?.textContent || '')).trim();
    if (host && body.startsWith(host)) body = body.slice(host.length).trim();
    return [host, body].filter(Boolean).join(' ');
  };

  const attachCard = (refs, card, focusTarget, { context = '', iconName = 'info' } = {}) => {
    refs.card.classList.add('ai-card-awaiting');
    refs.root.dataset.status = 'pending';
    const anchor = $('#ai-confirm-anchor');
    // 确认卡不再塞在步骤行里撑高/被过程视窗裁剪：统一挂到底部锚定槽（输入框正上方），
    // 卡顶一行 .ai-confirm-context 说明它对应哪一步；结算后清空锚点，步骤回流时间线。
    const ctx = el('div', 'ai-confirm-context');
    const ic = el('span', 'ai-confirm-context-ico');
    ic.setAttribute('aria-hidden', 'true');
    ic.innerHTML = icon(iconName, { size: 12 });
    const txt = el('span', 'ai-confirm-context-text',
      context || `步骤 #${refs.ordinal || 1} · ${stepPreviewSummary(refs)}`);
    ctx.append(ic, txt);
    ctx.title = txt.textContent;
    // 按线程登记待确认卡：切会话只挂当前线程那张，切回仍可继续审批，清空/删除时释放。
    const ownerId = refs.root?.__threadId || null;
    const key = ownerId || '__global__';
    if (!(anchor.__pending instanceof Map)) anchor.__pending = new Map();
    anchor.__pending.set(key, { threadId: ownerId, turn: refs.root?.__turn || null, nodes: [ctx, card] });
    refs.card.__anchor = anchor;
    refs.card.__anchorKey = key;
    if (isActive?.() === false) {
      // 后台线程只登记不挂载：不让它的确认卡串到当前活动线程输入框上方
      if (!anchor.children?.length) anchor.classList.add('hidden');
    } else {
      anchor.replaceChildren(ctx, card);
      anchor.__ownerKey = key;
      anchor.__turn = refs.root?.__turn || null;
      anchor.__threadId = ownerId;
      anchor.classList.remove('hidden');
    }
    onGrow?.();
    if (aiPanelFocused()) (focusTarget || card).focus?.();
    if (!isActive?.()) setPending?.(true, true);
    else setPending?.(true, false);
  };

  const settleCard = (refs, note, cls = '') => {
    refs.card.replaceChildren(note ? el('div', 'ai-card-done' + (cls ? ' ' + cls : ''), note) : '');
    refs.card.classList.remove('ai-card-awaiting');
    const anchor = refs.card.__anchor || $('#ai-confirm-anchor');
    if (anchor) {
      const key = refs.card.__anchorKey || '__global__';
      anchor.__pending?.delete?.(key);
      const owns = anchor.__ownerKey != null ? anchor.__ownerKey === key : refs.card.__anchor === anchor;
      if (owns) {
        anchor.replaceChildren();
        anchor.classList.add('hidden');
        anchor.__ownerKey = null;
        anchor.__turn = null;
        anchor.__threadId = null;
      }
      refs.card.__anchor = null;
      refs.card.__anchorKey = null;
    }
    refs.root.dataset.status = 'running';
    setPending?.(false);
    // 卡片结算后视窗的裁剪条件变了，交给宿主重算（并恢复贴底滚动）
    onGrow?.();
  };

  const applyStepHostBadge = (hostBadge, step) => {
    if (!hostBadge) return;
    // 确认卡切换目标主机时同步行前缀（单机仍然不画）。
    const host = hostTextOf(step);
    const show = !!host && hostsInTurn() > 1;
    hostBadge.textContent = show ? '@' + host : '';
    hostBadge.hidden = !show;
  };

  return {
    stepStart(step) {
      const root = el('div', 'ai-step ai-step-item');
      root.dataset.tool = step.tool;
      root.dataset.status = 'running';
      // 头部是「容器 + 两个并列按钮」：展开/收起的 .ai-step-head 与运行中的 .ai-step-stop。
      // 停止按钮绝不能塞进 .ai-step-head —— button 里套 button 是非法 DOM（点击/焦点语义都乱）。
      stepOrdinal += 1;
      const row = el('div', 'ai-step-row');
      const head = btn(null, 'ai-step-head');
      head.setAttribute('aria-expanded', 'false');
      const ic = el('span', 'ai-step-icon');
      ic.innerHTML = icon(TOOL_ICONS[step.tool] || 'file', { size: 16 });
      const previewBox = el('span', 'ai-step-preview');
      const hostPrefix = el('span', 'ai-step-host-prefix');
      hostPrefix.hidden = true;
      previewBox.append(hostPrefix);
      const state = el('span', 'ai-step-status ai-step-status-muted', '进行中…');
      const chev = el('span', 'ai-step-chev');
      chev.innerHTML = icon('chevronRight', { size: 12 });
      head.append(ic, previewBox, state, chev);

      // 二级详情面板：默认收起，点这一行才原地展开（顶栏状态前置 + 复制）。
      const panel = el('div', 'ai-step-detail-panel');
      panel.hidden = true;
      const meta = el('div', 'ai-step-detail-meta');
      const metaLeft = el('span', 'ai-step-detail-meta-left');
      const copy = btn(null, 'ai-step-copy-btn');
      copy.title = '复制这条命令与输出';
      copy.innerHTML = `${icon('copy', { size: 11 })}<span>复制</span>`;
      meta.append(metaLeft, copy);
      const log = el('pre', 'ai-step-detail-pre');
      // 边框 / 圆角 / 底色 / overflow 在容器上承载：<pre> 只负责滚动，
      // 右侧淡出是容器伪元素，不会把右边框和圆角一起溶掉。
      const code = el('div', 'ai-step-detail-code');
      code.append(log);
      panel.append(meta, code);

      // 运行态的实时输出尾行（单行省略，不撑高、不抖动）。
      const tail = el('div', 'ai-live-stream-tail');
      tail.hidden = true;

      const errEl = el('div', 'ai-step-err');
      errEl.hidden = true;
      const card = el('div', 'ai-step-card');
      row.append(head);
      root.append(row, tail, errEl, card, panel);

      const refs = {
        root, row, head, hostPrefix, hostBadge: hostPrefix, previewBox, state, chev, errEl, card, panel,
        metaLeft, log, copy, tail, step, ordinal: stepOrdinal,
        started: Date.now(), timer: 0, onGrow, runId: null, stopBtn: null, copyPayload: '',
      };
      head.addEventListener('click', () => {
        panel.hidden = !panel.hidden;
        head.setAttribute('aria-expanded', String(!panel.hidden));
        if (!panel.hidden) markScrollable(refs.log);
        onGrow?.();
      });
      copy.addEventListener('click', (e) => {
        e.stopPropagation();
        Promise.resolve(copyText(refs.copyPayload)).catch(() => {});
        copy.classList.add('copied');
        copy.innerHTML = `${icon('check', { size: 11 })}<span>已复制</span>`;
        setTimeout(() => {
          if (!copy.isConnected) return;
          copy.classList.remove('copied');
          copy.innerHTML = `${icon('copy', { size: 11 })}<span>复制</span>`;
        }, 1500);
      });
      paintPreview(refs, step);
      paintDetailPanel(refs, step, null, { running: true });
      steps.set(step.id, refs);
      mount(root);
    },

    stepRun(step, toolRunId) {
      const refs = steps.get(step.id);
      if (!refs) return;
      runs.set(toolRunId, refs);
      refs.runId = toolRunId;
      refs.started = Date.now();
      if (refs.errEl) { refs.errEl.hidden = true; refs.errEl.replaceChildren(); }
      refs.tail.hidden = true;
      refs.tail.textContent = '';
      if (step.tool !== 'exec') return;
      clearTicker(refs);
      // 一次 exec 可能被重跑（确认卡、sudo 密码卡都会重发同一步），每轮都会走到
      // 这里：先摘掉上一轮的停止按钮，否则重试几次就在行尾叠出几个红按钮。
      refs.stopBtn?.remove();
      refs.root.dataset.status = 'running';
      const stop = btn(null, 'ai-step-stop');
      stop.title = '停止这条命令';
      stop.innerHTML = icon('stop', { size: 10 });
      stop.addEventListener('click', (e) => {
        e.stopPropagation();
        if (stop.disabled) return;
        // 按下即生效：立刻禁用 + 停表 + 换文案，不能让用户觉得按钮没反应；
        // 真正的终止仍交给后端 ai:tool-cancel（等命令退出由 stepEnd 收束）。
        stop.disabled = true;
        clearTicker(refs);
        stateText(refs, '正在停止…', 'muted');
        api('ai:tool-cancel', { toolRunId }).catch(() => {});
      });
      const tick = () => stateText(refs, '运行中 ' + fmtSecs(Date.now() - refs.started), 'muted');
      tick();
      refs.timer = setInterval(tick, 1000);
      // 停止按钮是 .ai-step-head 的兄弟节点（行尾，固定 20×20 占位），不进 head 内部。
      refs.row.append(stop);
      refs.stopBtn = stop;
      paintDetailPanel(refs, step, null, { running: true });
    },

    stepUpdate(step) {
      const refs = steps.get(step.id);
      if (!refs) return;
      paintPreview(refs, step);
      paintDetailPanel(refs, step, null, { running: refs.root.dataset.status === 'running' });
    },

    stepEnd(step, res) {
      const refs = steps.get(step.id);
      if (!refs) return;
      clearTicker(refs);
      refs.stopBtn?.remove();
      refs.stopBtn = null;
      refs.tail.hidden = true;
      if (refs.runId) runs.delete(refs.runId);
      const status = res.status === 'done' ? (step.tool === 'exec' && res.exitCode && res.exitCode !== 0 ? 'warn' : 'ok') : res.status;
      // 正常退出不画「退出码 0」胶囊：成功是默认预期，只用克制灰阶耗时说明跑了多久；
      // 失败（错误 / 非零退出）才用 --danger 醒目提示。
      const failed = status === 'error' || status === 'warn';
      refs.root.dataset.status = failed ? 'error' : status;
      if (res.status === 'done') {
        if (failed) stateText(refs, step.tool === 'exec' ? `退出码 ${res.exitCode}` : '失败', 'error');
        else if (res.durationMs != null) stateText(refs, fmtSecs(res.durationMs), 'dur');
        else stateText(refs, step.tool === 'exec' ? '' : '完成', 'muted');
      } else if (res.status === 'skipped') {
        stateText(refs, res.reason === 'sudo' ? '未输入密码' : '已跳过', 'muted');
      } else if (res.status === 'aborted') {
        stateText(refs, '已中止', 'muted');
      } else {
        // 26px 的步骤行装不下一句 20 字的错误文案:状态位只留短标签,完整原因走独立错误行。
        // exec 的失败优先给退出码（运维一眼定位非零退出），其余工具只标「失败」。
        const shortMsg = step.tool === 'exec' && res.exitCode != null
          ? `退出码 ${res.exitCode}`
          : res.code === 'out_of_scope'
            ? '越界已拦截'
            : (res.code === 'host_unreachable' ? '主机不可达' : '失败');
        stateText(refs, shortMsg, 'error');
        if (res.message) refs.state.title = res.message;
        setStepError(refs, step, res);
      }
      const text = [res.output, res.note, res.status === 'error' ? res.message : ''].filter(Boolean).join('\n');
      paintDetailPanel(refs, step, { ...res, output: text }, { failed });
      // 按会话授权免确认执行的命令要能一眼看出来（可追溯，也提醒授权仍在生效）。
      const whitelisted = grantItems(res.whitelisted);
      if (whitelisted.length) {
        const tag = el('span', 'ai-step-tag', '按授权');
        tag.title = `按会话授权自动执行：${grantText(whitelisted)}`;
        refs.state.before(tag);
      }
      // 完全托管下放行的高危命令:没有确认卡,事后唯一能看出「这条本该确认」的就是这个标签。
      if (res.decision === 'managed' && res.tier && res.tier !== 'normal') {
        const tag = el('span', 'ai-step-tag danger', '托管执行');
        tag.title = `完全托管下直接执行（${res.tier === 'danger' ? '高危' : '外联'}命令），未经确认`;
        refs.state.before(tag);
      }
      // 正常结束的步骤默认收起详情：过程退居背景，点开才看输出。
      if (!failed) {
        refs.panel.hidden = true;
        refs.head.setAttribute('aria-expanded', 'false');
      }
      if (refs.card.querySelector('.ai-confirm, .ai-sudo') || (refs.card.__anchor && refs.card.__anchorKey != null)) {
        settleCard(refs, '');
      }
      onGrow?.();
    },

    requestConfirm(p) {
      const refs = steps.get(p.step?.id);
      if (!refs) return Promise.resolve({ decision: 'skip' });
      return new Promise((resolve) => {
        const tier = p.tier || 'normal';
        const card = el('div', `ai-confirm tier-${tier}`);
        card.tabIndex = -1;
        card.setAttribute('role', 'group');
        const head = el('div', 'ai-confirm-head');
        head.innerHTML = icon(tier === 'normal' ? 'info' : 'alert', { size: 14 });
        const titles = { normal: p.forceConfirm ? '无法识别主机系统，需要你确认' : '确认后执行', egress: '访问外部网络，需要你确认', danger: '高危操作，需要你确认' };
        head.append(el('span', 'ai-confirm-title', titles[tier] || titles.normal));

        // B1：确认卡卡头目标主机胶囊；范围 ≥ 2 台时可下拉切换改派本条命令的目标主机
        const scopeHosts = Array.isArray(p.scopeHosts) ? p.scopeHosts.filter((h) => h && !h.unreachable) : [];
        const initialHostName = String(p.host || p.step?.hostName || p.step?.args?.host || (scopeHosts[0]?.name || '')).trim();
        const initialHostKey = String(p.hostKey || p.step?.hostKey || (scopeHosts.find((h) => h.name === initialHostName)?.hostId || scopeHosts[0]?.hostId || '')).trim();
        let selectedHostName = initialHostName;
        let selectedHostKey = initialHostKey;
        let hostPickEl = null;

        const metaTextEl = el('span', 'ai-confirm-meta-text');
        const updateMetaText = () => {
          metaTextEl.textContent = [selectedHostName && '主机 ' + selectedHostName, p.cwd && '目录 ' + p.cwd].filter(Boolean).join(' · ');
        };
        updateMetaText();
        const meta = el('div', 'ai-confirm-meta');
        meta.append(metaTextEl);
        if (p.asRoot) meta.append(el('span', 'ai-root-badge', 'root'));

        if (selectedHostName) {
          if (scopeHosts.length > 1) {
            const hostBtn = btn(null, 'ai-confirm-host-btn');
            hostBtn.setAttribute('aria-haspopup', 'listbox');
            hostBtn.setAttribute('aria-expanded', 'false');
            hostBtn.title = '切换此命令的目标主机（本会话允许范围内）';
            const hostLbl = el('span', 'ai-confirm-host-label', '@' + selectedHostName.replace(/^@/, ''));
            const hostCaret = el('span', 'ai-confirm-host-caret mi');
            hostCaret.innerHTML = icon('chevronDown', { size: 12 });
            hostBtn.append(hostLbl, hostCaret);
            head.append(hostBtn);

            hostPickEl = el('div', 'ai-confirm-host-pick');
            hostPickEl.setAttribute('role', 'listbox');
            hostPickEl.hidden = true;
            const renderHostOpts = () => {
              const opts = [];
              for (const h of scopeHosts) {
                const hKey = h.hostKey || h.hostId || '';
                const isSel = (selectedHostKey && hKey === selectedHostKey) || h.name === selectedHostName;
                const opt = btn(null, 'ai-confirm-host-opt' + (isSel ? ' on' : ''));
                opt.setAttribute('role', 'option');
                opt.setAttribute('aria-selected', isSel ? 'true' : 'false');
                opt.dataset.hostId = hKey;
                opt.dataset.hostKey = hKey;
                opt.dataset.hostName = h.name || '';
                const ck = el('span', 'ai-confirm-host-ck');
                if (isSel) ck.innerHTML = icon('check', { size: 12 });
                const nm = el('span', 'ai-confirm-host-nm', h.name || hKey);
                const addr = el('span', 'ai-confirm-host-addr', h.address || '');
                opt.append(ck, nm, addr);
                opt.addEventListener('click', (e) => {
                  e.stopPropagation();
                  selectedHostKey = hKey;
                  selectedHostName = h.name || hKey;
                  hostLbl.textContent = '@' + selectedHostName.replace(/^@/, '');
                  updateMetaText();
                  if (p.step) {
                    p.step.hostName = selectedHostName;
                    p.step.hostKey = selectedHostKey;
                    applyStepHostBadge(refs.hostBadge, p.step);
                  }
                  hostPickEl.hidden = true;
                  hostBtn.setAttribute('aria-expanded', 'false');
                  renderHostOpts();
                });
                opts.push(opt);
              }
              hostPickEl.replaceChildren(...opts);
            };
            renderHostOpts();
            hostBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              const nextOpen = hostPickEl.hidden;
              hostPickEl.hidden = !nextOpen;
              hostBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
            });
          } else {
            head.append(el('span', 'ai-confirm-host-tag', '@' + selectedHostName.replace(/^@/, '')));
          }
        }

        // 命令区本身就是可编辑的:想改命令直接在这里改,点「执行」就按改后的命令跑
        // (不再单开「改后执行」步骤;后端会按新命令重新判档,升档时再确认一次)。
        const cmd = el('textarea', 'ai-confirm-cmd');
        cmd.value = p.cmd;
        cmd.rows = 2;
        cmd.spellcheck = false;
        cmd.title = '可以直接修改命令,点「执行」按改后的命令运行';
        card.append(head);
        if (hostPickEl) card.append(hostPickEl);
        card.append(meta, cmd);
        if (p.reasons?.length) {
          const ul = el('ul', 'ai-confirm-reasons');
          for (const r of p.reasons) ul.append(el('li', null, r));
          card.append(ul);
        }
        // 后端复核出的实际作用对象：要结束的进程、模拟出的卸载集合（含连带卸载）。
        if (p.procs?.length) card.append(el('div', 'ai-confirm-targets', '将结束：' + p.procs.map((x) => `${x.name}（${x.pid}）`).join('、')));
        if (p.pkgs?.length) card.append(el('div', 'ai-confirm-targets', '将卸载：' + p.pkgs.join('、')));
        if (p.preview) {
          const pv = el('div', 'ai-confirm-preview');
          pv.append(el('div', 'ai-confirm-preview-title', '影响范围（只读预览）'), el('pre', null, p.preview.output || '（无输出）'));
          card.append(pv);
        }
        const actions = el('div', 'ai-confirm-actions');
        // 三个按钮按序:执行(主)/ 自动执行(次)/ 跳过(纯文字)。
        // 命令想改就在上面的命令框里改,所以不再有「改后执行」这一步。
        const run = btn(null, tier === 'danger' ? 'btn danger' : 'btn primary');
        run.innerHTML = icon('play', { size: 12 }) + `<span>${tier === 'danger' ? '确认执行' : '执行'}</span>`;
        const skip = btn('跳过', 'btn ghost');
        const baseActions = [run];
        let auto = null;
        if (tier === 'normal' && !p.forceConfirm && onRunAndAuto) {
          auto = btn(null, 'btn');
          auto.innerHTML = icon('zap', { size: 12 }) + '<span>自动执行</span>';
          auto.title = '执行这条命令,并把本对话切到自动执行';
          baseActions.push(auto);
        }
        baseActions.push(skip);
        // 会话授权（仅自动模式）：后端判定这类命令可授权才给 allowable；
        // 差一点可授权时给 allowBlocked，说明为什么不能「总是允许」。
        const allowHere = !!canAllow?.();
        const grants = grantItems(p.allowable);
        if (allowHere && grants.length) {
          const always = btn(`本会话总是允许：${grantText(grants)}`, 'btn ghost ai-confirm-allow');
          always.title = grants.some((a) => a.rule !== 'egress.download')
            ? '授权后，本会话内此范围的同类操作将直接执行，无法撤销（仅本会话、本主机有效，可在执行模式菜单里撤销授权）。'
            : '之后在自动模式下，对这些站点的同类下载直接执行（仅本会话、本主机有效，可在执行模式菜单里撤销）。\n'
              + '仅在信任该站点运营方时使用：AI 可能把读到的内容写进访问地址。';
          always.addEventListener('click', () => {
            onAllowAlways?.(grants);
            done({ decision: 'run' }, `已执行，并授权本会话自动${grantText(grants, '：')}`);
          });
          baseActions.push(always);
        } else if (allowHere && p.allowBlocked) {
          card.append(el('div', 'ai-confirm-hint', `这条命令不能设为「总是允许」：${p.allowBlocked}`));
        }
        actions.append(...baseActions);
        card.append(actions);

        const onAbort = () => done(null, '已中止');
        function done(decision, note) {
          p.signal?.removeEventListener?.('abort', onAbort);
          settleCard(refs, note, decision?.decision === 'skip' ? 'muted' : '');
          resolve(decision);
        }
        p.signal?.addEventListener?.('abort', onAbort, { once: true });
        // 命令框里改过内容就按改后的命令执行(decision:edit),否则就是原命令；若在卡头切换了目标主机则附带 host/hostKey。
        const decisionFor = () => {
          const v = cmd.value.trim();
          const out = v && v !== p.cmd.trim() ? { decision: 'edit', cmd: v } : { decision: 'run' };
          const hostChanged = Boolean(selectedHostName && selectedHostName !== initialHostName);
          if (hostChanged) {
            out.host = selectedHostName;
            if (selectedHostKey) out.hostKey = selectedHostKey;
          }
          return out;
        };
        const submit = (note) => {
          const d = decisionFor();
          const hostSuffix = d.host ? `（已改派至 @${d.host}）` : '';
          done(d, (d.decision === 'edit' ? '已改为：' + d.cmd : note || '已确认执行') + hostSuffix);
        };
        run.addEventListener('click', () => submit());
        auto?.addEventListener('click', () => { onRunAndAuto(); submit('已执行，并切换到自动模式'); });
        skip.addEventListener('click', () => done({ decision: 'skip' }, '已跳过'));
        // 命令框按内容长高(上限由 CSS 的 max-height 管),一条长命令不用先滚才能看全。
        const grow = () => {
          cmd.style.height = 'auto';
          cmd.style.height = Math.min(160, cmd.scrollHeight + 2) + 'px';
          // 命令被清空时没有东西可执行:避免「点执行结果跑了原来那条」。
          const empty = !cmd.value.trim();
          run.disabled = empty;
          if (auto) auto.disabled = empty;
        };
        cmd.addEventListener('input', grow);
        // 普通档：焦点落在「执行」上，回车即执行；高危/外联档没有默认按钮，回车无效。
        card.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') { e.preventDefault(); done({ decision: 'skip' }, '已跳过'); }
        });
        // 进入确认态：摘下绑在已失效预检 toolRunId 上的停止按钮与计时器。
        pauseStepForCard(refs, '待确认');
        attachCard(refs, card, tier === 'normal' ? run : card, {
          context: `步骤 #${refs.ordinal} · ${stepPreviewSummary(refs)}`,
          iconName: tier === 'danger' ? 'alert' : 'terminal',
        });
        grow();
      });
    },

    /// edit_file 的 Diff 审阅卡：带行号红删绿增 + 权限/.bak 声明 + 「确认写入 / 跳过」。
    /// 无论执行档位（手动/自动/托管），这张卡都必须出现 —— 写盘永远要人工点头。
    requestDiffConfirm(p) {
      const refs = steps.get(p.step?.id);
      if (!refs) return Promise.resolve({ decision: 'skip' });
      return new Promise((resolve) => {
        const card = el('div', 'ai-confirm ai-confirm-diff');
        card.tabIndex = -1;
        card.setAttribute('role', 'group');
        refs.root.dataset.confirm = 'true';

        const hostName = String(p.host || p.step?.hostName || p.step?.args?.host || '').replace(/^@/, '').trim();
        const hostMeta = (Array.isArray(p.scopeHosts) ? p.scopeHosts : [])
          .find((h) => h && String(h.name || h.hostKey || '').toLowerCase() === hostName.toLowerCase()) || {};
        const tags = Array.isArray(hostMeta.tags) ? hostMeta.tags.map((t) => String(t).trim().toLowerCase()) : [];
        const isProd = tags.some((t) => /^(prod|prd|production|生产|线上|正式)$/.test(t));
        const user = String(hostMeta.username || hostMeta.host?.username || '').toLowerCase();

        // 标题行严格单行（图标不收缩 + 标题省略）：260px 下图标不能孤立占首行、标题不能掉第二行。
        // 徽标（prod/root/@host）单独一行，整行可换行但每个徽标自身不折裂。
        const head = el('div', 'ai-confirm-head');
        head.innerHTML = icon('file', { size: 14 });
        head.append(el('span', 'ai-confirm-title', '配置修改 Diff 审阅'));
        const badges = el('div', 'ai-confirm-badges');
        if (isProd) badges.append(el('span', 'ai-step-tag danger', 'prod'));
        if (user === 'root') badges.append(el('span', 'ai-step-tag danger', 'root'));
        if (hostName) badges.append(el('span', 'ai-confirm-host-tag', '@' + hostName));

        // 元信息按「标签 + 值」成对换行，不用独立 `·` 分隔符 —— 窄宽下不会出现孤零零一个点。
        const metaItem = (label, value) => {
          const it = el('span', 'ai-diff-meta-item');
          it.append(el('span', 'ai-diff-meta-label', label), el('span', 'ai-diff-meta-value', value));
          return it;
        };
        const meta = el('div', 'ai-confirm-meta');
        meta.append(metaItem('权限', p.mode || '—'));
        const backupItem = metaItem('自动备份', baseName(p.backup));
        backupItem.title = `写入前自动备份到 ${p.backup || '同目录 .bak'}（回滚用）`;
        meta.append(backupItem);
        const shaRow = el('div', 'ai-confirm-meta ai-confirm-meta-sha');
        shaRow.append(el('span', 'ai-diff-meta-label', 'SHA256'));
        const shaText = el('code', 'ai-diff-meta-hash', `${shortSha(p.oldSha, 8)} → ${shortSha(p.newSha, 8)}`);
        shaText.title = `写前 ${p.oldSha || '—'}\n写后 ${p.newSha || '—'}`;
        shaRow.append(shaText);

        const box = el('div', 'ai-diff-box');
        for (const row of Array.isArray(p.diff) ? p.diff : []) {
          const line = el('div', 'diff-line ' + (row.kind === 'del' ? 'del' : 'add'));
          line.append(
            el('span', 'diff-ln', String(row.ln ?? '')),
            el('span', 'diff-code', (row.kind === 'del' ? '- ' : '+ ') + String(row.text ?? '')),
          );
          box.append(line);
        }
        // 长行在窄面板里只能横滚：右侧渐隐 + 滚动条一起提示「还有内容」，滚到末尾渐隐消失。
        const wrap = el('div', 'ai-diff-wrap');
        wrap.append(box);
        const syncScrollHint = () => {
          const more = box.scrollWidth - box.clientWidth - Math.round(box.scrollLeft || 0);
          if (more > 2) wrap.classList.add('is-scrollable');
          else wrap.classList.remove('is-scrollable');
        };
        box.addEventListener('scroll', syncScrollHint, { passive: true });

        const actions = el('div', 'ai-confirm-actions');
        const run = btn(null, 'btn primary');
        run.innerHTML = icon('play', { size: 12 }) + '<span>确认写入</span>';
        const skip = btn('跳过', 'btn ghost');
        actions.append(run, skip);

        card.append(head);
        if (badges.children.length) card.append(badges);
        card.append(meta, shaRow);
        if (p.truncated) card.append(el('div', 'ai-confirm-hint', 'Diff 过长，仅展示前面的修改行'));
        card.append(wrap, actions);
        const onAbort = () => done(null, '已中止');
        let ro = null;
        function done(decision, note) {
          p.signal?.removeEventListener?.('abort', onAbort);
          ro?.disconnect();
          settleCard(refs, note, decision?.decision === 'skip' ? 'muted' : '');
          refs.root.dataset.confirm = 'false';
          resolve(decision);
        }
        p.signal?.addEventListener?.('abort', onAbort, { once: true });
        run.addEventListener('click', () => done({ decision: 'run' }, '已确认写入'));
        skip.addEventListener('click', () => done({ decision: 'skip' }, '已跳过'));
        card.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') { e.preventDefault(); done({ decision: 'skip' }, '已跳过'); }
        });
        attachCard(refs, card, run, {
          context: `步骤 #${refs.ordinal} · 写入配置文件前需人工审阅 Diff`,
          iconName: 'file',
        });
        // 卡片挂上后才量得到 overflow；面板拉宽/收窄同样要重算横滚提示。
        syncScrollHint();
        if (typeof ResizeObserver === 'function') {
          ro = new ResizeObserver(syncScrollHint);
          ro.observe(wrap);
        }
      });
    },

    /// 写入成功：步骤切换为「已写入」落定态 + `.ai-rollback-bar` 撤销按钮。
    stepWritten(step, res) {
      const refs = steps.get(step.id);
      if (!refs) return;
      clearTicker(refs);
      refs.stopBtn?.remove();
      refs.root.dataset.status = 'ok';
      refs.root.dataset.confirm = 'false';
      // 写入落定 = 不再等用户操作（撤销按钮不是阻塞式确认），过程视窗恢复裁剪
      refs.card.classList.remove('ai-card-awaiting');
      stateText(refs, '已写入', 'ok');
      setPending?.(false);
      const bar = el('div', 'ai-rollback-bar');
      const note = el('span', 'ai-rollback-note', `已备份 ${baseName(res.backup)} · SHA256 校验通过`);
      note.title = `${res.path}\n备份：${res.backup}\n写入后 SHA256：${res.writtenSha || ''}`;
      const undo = btn(null, 'btn small danger');
      undo.innerHTML = icon('rotate', { size: 11 }) + '<span>撤销修改</span>';
      undo.title = '从 .bak 恢复原文件内容与权限（回滚前会再次校验 SHA256）';
      undo.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (undo.disabled) return;
        undo.disabled = true;
        undo.innerHTML = '<span>回滚中…</span>';
        let out = null;
        try {
          out = await onRollbackEdit?.({
            step,
            written: { path: res.path, writtenSha: res.writtenSha, backup: res.backup, mode: res.mode },
          });
        } catch (err) {
          out = { status: 'error', message: err?.message || String(err) };
        }
        if (out?.status === 'done') {
          refs.root.dataset.status = 'ok';
          stateText(refs, '已回滚', 'muted');
          const doneBar = el('div', 'ai-rollback-bar rolled');
          const doneNote = el('span', 'ai-rollback-note', '已恢复原文件与权限（SHA256 ');
          doneNote.append(el('code', 'ai-rollback-sha', shortSha(out.restoredSha)), el('span', null, '）'));
          doneNote.title = `${res.path}\n回滚后 SHA256：${out.restoredSha || ''}`;
          doneBar.append(doneNote);
          refs.card.replaceChildren(doneBar);
          onGrow?.();
          return;
        }
        undo.disabled = false;
        undo.innerHTML = icon('rotate', { size: 11 }) + '<span>撤销修改</span>';
        note.textContent = '回滚失败：' + (out?.message || '未知错误');
        note.classList.add('bad');
      });
      bar.append(note, undo);
      refs.card.replaceChildren(bar);
      onGrow?.();
    },

    requestSudoPassword(p) {
      const refs = steps.get(p.step?.id);
      if (!refs) return Promise.resolve(null);
      return new Promise((resolve) => {
        const card = el('div', 'ai-sudo');
        const head = el('div', 'ai-confirm-head');
        head.innerHTML = icon('lock', { size: 14 });
        head.append(el('span', null, `命令需要 sudo 密码${p.host ? '（' + p.host + '）' : ''}`));
        card.append(head);
        if (p.error) card.append(el('div', 'ai-sudo-error', p.error));
        const row = el('div', 'ai-sudo-row');
        const input = el('input', 'ai-confirm-input');
        input.type = 'password';
        input.autocomplete = 'off';
        input.placeholder = '输入 sudo 密码，回车确认';
        const rememberLabel = el('label', 'switch ai-sudo-remember');
        const remember = el('input');
        remember.type = 'checkbox';
        const slider = el('span', 'switch-slider');
        const label = el('span', 'switch-label', '本会话记住（仅内存）');
        rememberLabel.append(remember, slider, label);
        row.append(input, rememberLabel);
        const actions = el('div', 'ai-confirm-actions');
        const ok = btn('确定', 'btn primary');
        const cancel = btn('取消', 'btn');
        actions.append(ok);
        if (canUseSaved?.()) {
          const saved = btn('使用已保存的登录密码', 'btn');
          saved.addEventListener('click', () => done({ useSaved: true, remember: remember.checked }, '使用已保存的登录密码'));
          actions.append(saved);
        }
        actions.append(cancel);
        card.append(row, el('div', 'ai-sudo-hint', '密码只交给 sudo，不会发送给 AI，也不会写入日志。'), actions);
        const onAbort = () => done(null, '已中止');
        function done(v, note) {
          p.signal?.removeEventListener?.('abort', onAbort);
          input.value = '';
          settleCard(refs, note, v ? '' : 'muted');
          resolve(v);
        }
        p.signal?.addEventListener?.('abort', onAbort, { once: true });
        const submit = () => { if (input.value) done({ password: input.value, remember: remember.checked }, '已提交 sudo 密码'); };
        ok.addEventListener('click', submit);
        cancel.addEventListener('click', () => done(null, '已取消'));
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); submit(); }
          if (e.key === 'Escape') { e.preventDefault(); done(null, '已取消'); }
        });
        pauseStepForCard(refs, '待输入密码');
        attachCard(refs, card, input, {
          context: `步骤 #${refs.ordinal} · 需要提权输入 sudo 密码后继续`,
          iconName: 'lock',
        });
      });
    },

    /// 批量确认卡：一条命令同时在多台「非 prod」主机上执行时合并成一张卡。
    /// 高危 / 外联 / prod / 差异命令永远不会走到这里（由 ai-agent.js 先筛掉）。
    requestBatchConfirm(p) {
      const refsList = (Array.isArray(p?.steps) ? p.steps : [])
        .map((s) => steps.get(s?.id))
        .filter(Boolean);
      if (!refsList.length) return Promise.resolve({ decision: 'each' });
      return new Promise((resolve) => {
        const card = el('div', 'ai-batch-confirm');
        card.tabIndex = -1;
        card.setAttribute('role', 'group');
        const head = el('div', 'ai-confirm-head');
        head.innerHTML = icon('alert', { size: 14 });
        const hosts = Array.isArray(p.hosts) ? p.hosts.filter(Boolean) : [];
        const title = el('span', 'ai-confirm-title', `确认后执行 · ${hosts.length} 台主机`);
        head.append(title);

        const chipWrap = el('div', 'ai-batch-hosts');
        const picked = new Set(hosts.map((h) => String(h).toLowerCase()));
        const chips = [];
        for (const name of hosts) {
          const label = el('label', 'ai-batch-host-chip');
          const box = document.createElement('input');
          box.type = 'checkbox';
          box.className = 'ai-checkbox';
          box.checked = true;
          box.addEventListener('change', () => {
            const key = String(name).toLowerCase();
            if (box.checked) picked.add(key);
            else picked.delete(key);
            syncLabel();
          });
          label.append(box, el('span', 'ai-batch-host-name', `@${String(name).replace(/^@/, '')}`));
          chips.push(label);
          chipWrap.append(label);
        }

        const cmd = el('textarea', 'ai-confirm-cmd');
        cmd.value = String(p.cmd || '');
        cmd.rows = 2;
        cmd.spellcheck = false;
        // 批量卡代表「同一命令在多台主机上执行」,执行全部时只会跑 p.cmd。
        // 这里必须只读:可编辑但被忽略等于静默丢弃用户的修改(想改命令就选「逐台确认」)。
        cmd.readOnly = true;
        cmd.title = '批量执行同一命令；需要修改命令请选「逐台确认」';

        const actions = el('div', 'ai-confirm-actions');
        const runAll = btn(null, 'btn primary');
        const each = btn('逐台确认', 'btn');
        const skip = btn('全部跳过', 'btn ghost');
        const syncLabel = () => {
          const n = picked.size;
          runAll.innerHTML = icon('play', { size: 12 }) + `<span>执行全部 (${n})</span>`;
          runAll.disabled = n === 0;
        };
        syncLabel();

        const done = (decision, note) => {
          p.signal?.removeEventListener?.('abort', onAbort);
          for (const refs of refsList) settleCard(refs, note, ['skip', 'abort'].includes(decision.decision) ? 'muted' : '');
          resolve(decision);
        };
        // 中止不是「跳过」:记成 skipped 会污染执行记录与审计(用户根本没做选择)。
        // 交给内核按 aborted 收束。
        const onAbort = () => done({ decision: 'abort' }, '已中止');
        p.signal?.addEventListener?.('abort', onAbort, { once: true });
        runAll.addEventListener('click', () => done({ decision: 'run', hosts: hosts.filter((h) => picked.has(String(h).toLowerCase())) }, '批量确认执行'));
        each.addEventListener('click', () => done({ decision: 'each' }, '逐台确认'));
        skip.addEventListener('click', () => done({ decision: 'skip' }, '已全部跳过'));
        card.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            done({ decision: 'skip' }, '已全部跳过');
          }
        });
        actions.append(runAll, each, skip);
        card.append(head, chipWrap, cmd, actions);
        // 批次内每一行都要收口（不只是挂卡的第一行）：否则其余主机行会继续假计时，
        // 且行尾留下点了也无效的停止按钮。
        for (const item of refsList) pauseStepForCard(item, '待确认');
        attachCard(refsList[0], card, runAll, {
          context: `步骤 #${refsList[0].ordinal} · ${String(p.cmd || '').trim()}`,
          iconName: 'server',
        });
      });
    },

    audit,
  };
}

/// 执行模式选择器:触发钮只显示档位名称(「手动确认」/「自动执行」/「完全托管」),常驻显示。
/// 「不操作主机 / 作用于哪些主机」归顶栏主机下拉,这里不再重复。
const MODES = [
  { id: 'manual', icon: 'lock', title: '手动确认', short: '手动', desc: '执行命令前先向你确认' },
  { id: 'auto', icon: 'zap', title: '自动执行', short: '自动', desc: '普通命令自动执行，高危和外联仍会确认' },
  { id: 'full', icon: 'unlock', title: '完全托管', short: '托管', desc: '不再确认任何命令，包括高危和外联' },
];
const MODE_TITLES = Object.fromEntries(MODES.map((m) => [m.id, m.title]));
// 窄档(T3/T4)触发钮只显示双字,省下的宽度留给主机名(见 style.css 的 composer 容器查询)
const MODE_SHORTS = Object.fromEntries(MODES.map((m) => [m.id, m.short]));
// 「?」帮助浮层的内容：三档沿用菜单图标；主机安全逐条配图标，会外发数据的那条用警示色。
const MODE_HELP = {
  modes: {
    manual: '每条命令先展示给你，确认后才执行。',
    auto: '普通命令直接执行；高危、外联、覆盖文件的命令仍会停下来确认。',
    full: '一条也不再确认：高危、外联、删除数据、覆盖文件都直接执行，做错了没有挽回的机会。',
  },
  // 每档的补充说明：自动档讲会话授权；托管档只讲风险与适用场景。
  notes: {
    auto: {
      icon: 'checkCircle',
      text: '下载、修改或删除文件、结束进程、卸载软件包可在确认卡上「本会话总是允许」（按站点、目录、进程名或包名）。之后同类操作直接执行、无法撤销；授权可在本菜单撤销。多主机模式下不提供「总是允许」，每条命令都单独确认。',
    },
    full: {
      icon: 'alert',
      warn: true,
      text: '完全托管等于把主机交给 AI 连续操作：没有确认卡，也没有「跳过」的机会，误删数据、改坏配置都会立即生效。仅在你信任这次任务、且这台主机可以重建时使用；换主机或换链接方式会自动降级（默认降为自动执行；全局默认设为手动确认时降为手动确认）。',
    },
  },
  footnote: '本会话允许操作哪些主机，请在输入框左下角的主机按钮里勾选（仅限制本会话，与终端标签无关）。',
  security: [
    { icon: 'terminal', text: '命令只会发送到本会话已勾选的主机范围内（运行时硬校验，越界拒绝执行）。' },
    { icon: 'key', text: 'sudo 密码与 SSH 登录凭据不会发送给 AI。' },
    { icon: 'alert', warn: true, text: '命令输出和读取的文件内容会发送给 AI 模型。发送前自动脱敏常见的密钥、令牌与密码格式，但无法保证识别所有敏感信息。' },
  ],
};

function iconBox(cls, name, size) {
  const box = el('span', cls);
  box.innerHTML = icon(name, { size });
  return box;
}

function renderModeHelp(pop) {
  const head = el('div', 'mh-head');
  head.append(el('div', 'mh-title', '执行模式'), el('div', 'mh-sub', '决定 AI 能否在你的主机上执行命令'));
  const modes = el('div', 'mh-list');
  for (const m of MODES) {
    const body = el('div', 'mh-body');
    body.append(el('div', 'mh-name', m.title), el('div', 'mh-desc', MODE_HELP.modes[m.id]));
    if (MODE_HELP.notes[m.id]) {
      const n = MODE_HELP.notes[m.id];
      const note = el('div', 'mh-note' + (n.warn ? ' warn' : ''));
      note.append(iconBox('mh-note-icon', n.icon, 12), el('span', null, n.text));
      body.append(note);
    }
    const row = el('div', `mh-row mh-mode-${m.id}`);
    row.append(iconBox('mh-icon', m.icon, 13), body);
    modes.append(row);
  }
  if (MODE_HELP.footnote) {
    const fn = el('div', 'mh-desc', MODE_HELP.footnote);
    fn.style.padding = '4px 8px';
    fn.style.color = 'var(--muted)';
    fn.style.fontSize = '11px';
    modes.append(fn);
  }
  const section = el('div', 'mh-section');
  section.append(iconBox('mh-section-icon', 'lock', 12), el('span', null, '主机安全'));
  const security = el('div', 'mh-list');
  for (const s of MODE_HELP.security) {
    const row = el('div', 'mh-row mh-sec' + (s.warn ? ' warn' : ''));
    row.append(iconBox('mh-icon', s.icon, 13), el('div', 'mh-desc', s.text));
    security.append(row);
  }
  pop.replaceChildren(head, modes, section, security);
}

let helpHideTimer = null;

/// 悬停/聚焦「?」立即展开（原生 title 有延迟）。优先放在菜单左侧——输入区在 AI 面板里，
/// 面板多贴窗口右侧；左右都放不下就放到菜单上方。
export function showModeHelp() {
  const pop = $('#ai-mode-help-pop');
  const menu = $('#ai-mode-menu');
  if (!pop || !menu || menu.classList.contains('hidden')) return;
  clearTimeout(helpHideTimer);
  if (!pop.childElementCount) renderModeHelp(pop);
  openAnchoredPopover({
    id: 'ai-mode-help-pop',
    el: pop,
    trigger: menu,
    triggers: () => [$('#ai-mode-help'), menu].filter(Boolean),
    group: null,
    parentId: 'ai-mode-menu',
    placement: 'left',
    align: 'start',
    gap: 8,
    width: 300,
    height: 280,
    reparent: false,
    onClose: () => clearTimeout(helpHideTimer),
  });
}

/// 移开指针时稍等再收起，留出从「?」移进浮层的时间。
export function hideModeHelp({ delay = 0 } = {}) {
  clearTimeout(helpHideTimer);
  const hide = () => {
    const closed = closeAnchoredPopover('ai-mode-help-pop');
    if (!closed) $('#ai-mode-help-pop')?.classList.add('hidden');
  };
  if (delay) helpHideTimer = setTimeout(hide, delay);
  else hide();
}

// 最近一次渲染的选择器信息与选中回调:菜单开合/选中由 entry.js 的事件调用,
// 状态留在本模块,entry 不持有跨模块变量。
let lastPickerInfo = null;
let pickerHandlers = {};

export function selectMode(mode) {
  pickerHandlers.onSelectMode?.(mode);
}

export function revokeGrant(index) {
  pickerHandlers.onRevoke?.(index);
}

export function updateModePicker(info, { onSelectMode, onRevoke } = {}) {
  const trigger = $('#ai-mode-trigger');
  const input = $('#ai-input');
  if (!trigger) return;
  if (info) {
    lastPickerInfo = info;
    if (onSelectMode) pickerHandlers = { onSelectMode, onRevoke };
  }
  const showMode = info ? info.showModeControl !== false : false;
  trigger.hidden = !showMode;
  if (input) {
    // 0 台主机：底栏只剩「未选主机 ▾」，提示语指向那个入口；
    // ≥1 台：提示 @ 可以点名范围内主机。极窄档（<262px）用更短的一句，
    // 由容器查询切到 data-placeholder-narrow，不靠 JS 量宽度。
    const ph = showMode
      ? '输入 @ 从范围内选主机，或直接提问…'
      : '输入问题，或先在左下角选择主机…';
    const phNarrow = showMode
      ? '输入 @ 选主机，或直接提问…'
      : '输入问题，或左下角选主机…';
    if (input.tagName === 'TEXTAREA') input.placeholder = ph;
    if (input.dataset) input.dataset.placeholder = ph;
    input.setAttribute?.('data-placeholder', ph);
    input.setAttribute?.('data-placeholder-narrow', phNarrow);
  }
  if (!showMode) closeModeMenu();

  const mode = info?.mode || 'manual';
  trigger.dataset.mode = mode;
  trigger.dataset.locked = info?.modeLocked ? 'true' : 'false';
  trigger.dataset.degraded = info?.warn ? 'true' : 'false';
  $('#ai-mode-name').textContent = MODE_TITLES[mode] || mode;
  const shortEl = $('#ai-mode-short');
  if (shortEl) shortEl.textContent = MODE_SHORTS[mode] || MODE_TITLES[mode] || mode;

  const iconWrap = trigger.querySelector('.ai-mode-icon');
  if (iconWrap) iconWrap.innerHTML = icon(MODES.find((m) => m.id === mode)?.icon || 'lock', { size: 13 });

  const grants = info?.grants?.length ? `\n本会话已授权 ${info.grants.length} 项（点击查看或撤销）` : '';
  const host = info?.hostSummary ? `\n会话范围：${info.hostSummary}` : '';
  const lockedNames = Array.isArray(info?.modeLockedBy) ? info.modeLockedBy.filter(Boolean) : [];
  const lockedLabel = lockedNames.length
    ? lockedNames.map((n) => `「${n}」`).join('')
    : '范围内主机';
  // 托管档没有确认卡,触发钮本身就是随时可见的唯一警示:标题里直接写明「不再确认」。
  const modeHint = mode === 'full' ? '（不再确认任何命令）' : '';
  trigger.title = info?.warn
    ? info.warn
    : info?.modeLocked
      ? `执行模式：${MODE_TITLES[mode]}（${lockedLabel} 设置为只允许手动确认）\n点击查看/切换执行模式`
      : `执行模式：${MODE_TITLES[mode]}${modeHint}${host}\n点击切换执行模式${grants}`;
  trigger.disabled = !!info?.disabled;

  // 菜单若开着，同步刷新（线程/范围变化时）
  if (!$('#ai-mode-menu').classList.contains('hidden')) renderModeMenu(lastPickerInfo);
}

/// 「本会话已授权」：逐项可撤销。授权只在自动模式生效；手动/对话/托管下仅作展示
/// (托管档本来就不确认,授权列表不参与判定,但保留着以便切回自动档继续用)。
function renderGrants(info) {
  const box = $('#ai-mode-grants');
  if (!box) return;
  const grants = info.grants || [];
  box.hidden = !grants.length;
  box.replaceChildren();
  if (!grants.length) return;
  const title = info.mode === 'auto'
    ? '本会话已授权'
    : info.mode === 'full'
      ? '本会话已授权（完全托管下不再使用）'
      : '本会话已授权（切到自动执行后生效）';
  const head = el('div', 'ai-mode-grants-title', title);
  box.append(head);
  grants.forEach((g, i) => {
    const row = el('div', 'ai-mode-grant');
    row.append(el('span', 'ai-mode-grant-name', `${g.label || '下载'} · ${g.key}`));
    const revoke = btn(null, 'ai-mode-grant-revoke');
    revoke.innerHTML = icon('x', { size: 12 });
    revoke.title = '撤销这项授权';
    revoke.setAttribute('aria-label', `撤销授权：${g.label || '下载'} · ${g.key}`);
    revoke.dataset.revoke = String(i);
    row.append(revoke);
    box.append(row);
  });
}

export function renderModeMenu(info) {
  const list = $('#ai-mode-menu-list');
  if (!list) return;
  // 第一行左对齐显示本会话的主机范围摘要(未选主机 / 主机名 / N 台可操作)。
  const ctx = $('#ai-mode-menu-ctx');
  ctx.innerHTML = '';
  ctx.textContent = info?.hostSummary || '未选主机';
  if (info?.isRoot) {
    ctx.append(Object.assign(document.createElement('span'), { className: 'ai-root-badge', textContent: 'root' }));
  }
  list.innerHTML = '';
  for (const m of MODES) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'ai-mode-menu-item' + (m.id === info.mode ? ' active' : '');
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', m.id === info.mode ? 'true' : 'false');
    item.dataset.mode = m.id;
    const ic = document.createElement('span');
    ic.className = 'mi';
    ic.innerHTML = icon(m.icon, { size: 14 });
    const body = document.createElement('span');
    body.className = 'mode-item-body';
    const title = document.createElement('span');
    title.className = 'mode-item-title';
    title.append(Object.assign(document.createElement('span'), { textContent: m.title }));
    title.append(Object.assign(document.createElement('span'), { className: 'check', textContent: '✓' }));
    body.append(title);
    body.append(Object.assign(document.createElement('span'), { className: 'mode-item-desc', textContent: m.desc }));
    // 主机策略「仅手动确认」是硬上限:自动与托管两档一起置灰,而不是只锁自动。
    if (m.id !== 'manual' && info.modeLocked) {
      item.disabled = true;
      const lockedNames = Array.isArray(info.modeLockedBy) ? info.modeLockedBy.filter(Boolean) : [];
      const lockText = lockedNames.length
        ? `已被${lockedNames.map((n) => `「${n}」`).join('')}锁定为仅手动确认`
        : '该主机设置为仅手动确认';
      body.append(Object.assign(document.createElement('span'), { className: 'mode-item-lock', textContent: lockText }));
    }
    item.append(ic, body);
    list.append(item);
  }
  renderGrants(info);
}

function menuKeydown(e, menu, itemSelector, { onClose } = {}) {
  if (!e || !menu || menu.classList.contains('hidden')) return;
  const key = e.key;
  if (key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    onClose?.({ focusTrigger: true });
    return;
  }
  if (key === 'Tab') {
    onClose?.();
    return;
  }
  const items = Array.from(menu.querySelectorAll(itemSelector));
  if (!items.length) return;
  const activeEl = document.activeElement;
  const currentIndex = items.indexOf(activeEl);
  if (key === 'ArrowDown' || key === 'Down') {
    e.preventDefault();
    items[(currentIndex + 1) % items.length]?.focus();
  } else if (key === 'ArrowUp' || key === 'Up') {
    e.preventDefault();
    items[(currentIndex - 1 + items.length) % items.length]?.focus();
  } else if ((key === 'Enter' || key === ' ') && items.includes(activeEl)) {
    e.preventDefault();
    activeEl.click();
  }
}

export function openModeMenu(info = lastPickerInfo) {
  const menu = $('#ai-mode-menu');
  const trigger = $('#ai-mode-trigger');
  if (!menu || !trigger || trigger.disabled) return;
  if (info) lastPickerInfo = info;
  renderModeMenu(lastPickerInfo);
  openAnchoredPopover({
    id: 'ai-mode-menu',
    el: menu,
    trigger,
    placement: 'top',
    align: 'start',
    gap: 4,
    width: 240,
    height: 220,
    reparent: false,
    onClose: () => hideModeHelp(),
  });
  const active = menu.querySelector('.ai-mode-menu-item.active');
  if (active) active.focus();
}

export function closeModeMenu({ focusTrigger = false } = {}) {
  hideModeHelp();
  const closed = closeAnchoredPopover('ai-mode-menu', { focusTrigger });
  if (!closed) {
    const menu = $('#ai-mode-menu');
    const trigger = $('#ai-mode-trigger');
    if (menu) menu.classList.add('hidden');
    if (trigger) {
      trigger.setAttribute('aria-expanded', 'false');
      if (focusTrigger && typeof trigger.focus === 'function') trigger.focus();
    }
  }
}

export function toggleModeMenu() {
  const menu = $('#ai-mode-menu');
  if (!menu) return;
  if (menu.classList.contains('hidden')) openModeMenu();
  else closeModeMenu();
}

export function onModeMenuKeydown(e) {
  const menu = $('#ai-mode-menu');
  menuKeydown(e, menu, '.ai-mode-menu-item:not(:disabled)', { onClose: closeModeMenu });
}

// -------------------------------------------------------------
// 输入框左下角主机范围按钮（#ai-scope-trigger）与范围选择器浮层（#ai-scope-menu）
// -------------------------------------------------------------

let targetHandlers = {};

/// 输入框左下角主机范围钮：文案 = hostSummary（未选主机 / 主机名 / N 台可操作）。
export function updateTargetBar(view) {
  const trigger = $('#ai-scope-trigger');
  if (!trigger) return;
  if (!view) {
    trigger.disabled = true;
    return;
  }
  trigger.disabled = false;
  const isEmpty = view.kind === 'chat' || !view.count;
  trigger.dataset.empty = isEmpty ? 'true' : 'false';
  trigger.dataset.tone = view.tone || 'idle';
  trigger.dataset.count = String(view.count || 0);
  trigger.title = `${view.ariaLabel || '会话主机范围'}\n点击选择或修改本会话允许操作的主机范围`;
  trigger.setAttribute('aria-label', view.ariaLabel || '会话主机范围');

  const summaryText = view.hostSummary || view.displayName || '未选主机';
  // 多机摘要在内核里叫「N 台可操作」；触发钮按设计稿显「N 台主机」，
  // 极窄档（<294px 面板）再降一级只留「N 台」。抽屉/提示文案仍沿用内核原始摘要。
  const multi = /^(\d+)\s*台可操作$/.exec(summaryText);
  const fullLabel = multi ? `${multi[1]} 台主机` : summaryText;
  // 单机：底栏要能直接读出「这台现在怎么样」——延迟或已断开，而不是只挂一个点。
  const singleName = view.kind === 'single' ? (view.hostLabel || view.singleHost?.name || summaryText) : '';
  const singleLink = view.kind === 'single' ? view.singleLink : null;
  // 底栏状态字与主机名分开两个 span：主机名可截断，状态字（延迟 / 已断开）必须完整。
  // 早先把两者拼成一个字符串，360 面板下 flex 预算不够，截断先砍掉的是「28ms」，
  // 结果「这台现在怎么样」这个唯一信息反而看不见了。
  let nameText = fullLabel;
  let latText = '';
  let latCls = 'ai-scope-lat';
  if (singleName && singleLink) {
    nameText = singleName;
    if (singleLink.status === 'disconnected') { latText = '已断开'; latCls += ' is-bad'; }
    else if (singleLink.status === 'connecting') { latText = '连接中…'; latCls += ' is-wait'; }
    else if (singleLink.status === 'connected' && singleLink.latencyMs != null) {
      latText = fmtLinkLatency(singleLink.latencyMs);
      latCls += ' ' + latencyTier(singleLink.latencyMs);
    }
  }
  const name = $('#ai-scope-name');
  if (name) name.textContent = nameText;
  const latEl = $('#ai-scope-lat');
  if (latEl) {
    latEl.hidden = !latText;
    latEl.textContent = latText;
    latEl.className = latCls;
    latEl.title = latText ? `当前连接：${latText.replace('…', '')}` : '';
  }
  const shortEl = $('#ai-scope-short');
  if (shortEl) {
    // 极窄档放不下「主机名 + 延迟」：只留主机名，状态仍由圆点与 title 承载。
    shortEl.textContent = singleName || (multi ? `${multi[1]} 台` : fullLabel);
    shortEl.hidden = false;
  }

  // 状态点只在「范围非空」时出现:颜色严格跟随实时连接态
  // (已连接 → 绿 --ok-color / 连接中 → 黄 / 断连 → 红 --danger)。
  // 点只画点、永不写字：单机的「已断开 / 连接中… / 28ms」已经由 #ai-scope-lat
  // 单独输出，两处都写会在 360 档把文字顶出触发钮、压住右侧模式钮。
  // 多机的句子交给 title 与阻塞条，触发钮本身只留一个 6px 圆点。
  const status = $('#ai-scope-status');
  if (status) {
    const showDot = !isEmpty;
    status.hidden = !showDot;
    status.textContent = '';
    status.dataset.tone = view.tone || 'idle';
    status.title = showDot ? (view.statusText || '') : '';
  }

  // 环境徽标：独立于实时连接状态圆点（#ai-scope-status 的 --ok-color/--danger 语义）。
  // 范围内只要有 prod/生产标签的主机就挂一枚，绝不占用/改写状态点的颜色与文案。
  const envTag = $('#ai-scope-tag');
  if (envTag) {
    const tagsOf = (h) => (Array.isArray(h?.tags) ? h.tags.map((t) => String(t).trim().toLowerCase()) : []);
    const isProd = (Array.isArray(view.hosts) ? view.hosts : [])
      .some((h) => tagsOf(h).some((t) => /^(prod|prd|production|生产|线上|正式)$/.test(t)));
    const showTag = !isEmpty && isProd;
    envTag.hidden = !showTag;
    envTag.textContent = showTag ? 'prod' : '';
    envTag.title = showTag ? '范围内包含生产主机（标签含生产类标记）：写操作会更保守' : '';
  }
}

// -------------------------------------------------------------
// 主机选择器（v2 · 已验收原型 .oil-ui/ai-scope-decouple）
//   32px 搜索行
//   条件胶囊条（范围 ≥ 1 台且无搜索词：点 × 移除、断链胶囊带 ↻ 重连、行尾「清空」）
//   统一目录树：目录行（展开箭头 + 名称 + 已连/总数 + 全连|全断）+ 主机行
// 无快捷行、无分组标题、无空态提示条、无复选框：行本身就是控件。
// 主机行 7 态：idle / connecting / connected（~1.5s 已连接回执）/ error /
//   disconnected / disconnecting / deny，状态只来自 AI 连接池，原位刷新不跳行。
// -------------------------------------------------------------

function tagsOfHost(h) {
  return Array.isArray(h?.tags) ? h.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean) : [];
}

function hostBadges(h) {
  const wrap = el('span', 'ai-pick-badges');
  if (tagsOfHost(h).some((t) => /^(prod|prd|production|生产|线上|正式)$/.test(t))) {
    wrap.append(el('span', 'ai-pick-badge prod', 'prod'));
  }
  if (h.aiAccess === 'manual') wrap.append(el('span', 'ai-pick-badge manual', '仅手动'));
  if (h.aiAccess === 'deny') wrap.append(el('span', 'ai-pick-badge deny', '禁止 AI'));
  return wrap;
}

/// 延迟色阶与 monitor.js 同源：<75ms 绿 / 75–199ms 黄 / ≥200ms 红。
function latencyTier(ms) {
  if (ms == null) return '';
  if (ms < 75) return 'lat-ok';
  if (ms < 200) return 'lat-mid';
  return 'lat-bad';
}

/// 延迟读数：<1ms 显「<1ms」（Math.round 会给出误导性的「0ms」），其余取整毫秒。
function fmtLinkLatency(ms) {
  if (ms == null) return '';
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  if (n < 1) return '<1ms';
  return `${Math.round(n)}ms`;
}

/// 行内失败原因只留一句短话（悬停看全文）：IPC 的报错常常是
/// 「Error: connect ECONNREFUSED 10.0.1.11:22 — retry 3/3 failed」，原样塞进行
/// 会把主机名和行尾「重连」挤到看不见。
function shortReason(text, limit = 40) {
  // 只在 JS 里截到「句子」级别，具体显示多宽交给 CSS（.ai-pick-host-meta 自带
  // ellipsis，360 档 132px / 260 档 78px）；全文永远在行内 title 上。
  const one = String(text || '').replace(/^Error:\s*/i, '').split(/[\r\n]/)[0].trim();
  if (!one) return '连接失败';
  return one.length > limit ? `${one.slice(0, limit)}…` : one;
}

/// 单条主机行（7 态，原位不跳行）。
/// 结构：状态点 · 名称 · 徽标 · 次要信息(地址/原因/连接中) · 延迟读数 · 行尾动作。
/// 单击 = 连接（或断开已在范围内的）；双击 = 单机快切；error/disconnected 行尾给「重连」。
/// 动作语义解耦：「连接」只走 onConnectHost，「重连」只走 onReconnectHost，
/// 只有「断开」/ 行尾 × 才走 onDisconnectHost 移除范围 —— 连接/重连绝不误删范围。
function createHostRow(h, { isSearch = false } = {}) {
  const deny = h.aiAccess === 'deny';
  const state = deny ? 'deny' : (h.linkState || 'idle');
  const row = el('div', 'ai-pick-host-v2'
    + (h.checked && !deny ? ' is-on' : '')
    + (deny ? ' deny' : '')
    + (isSearch ? ' is-search' : ''));
  row.dataset.hostId = h.hostId;
  row.dataset.linkState = state;
  // v2 主机行是「连接语义」按钮，不是复选框：单击连接/断开，双击单机快切。
  row.setAttribute('role', 'button');
  if (state === 'connected') row.setAttribute('aria-pressed', 'true');
  row.tabIndex = deny ? -1 : 0;
  if (deny) row.setAttribute('aria-disabled', 'true');
  if (state === 'connected') row.setAttribute('aria-label', `${h.name || h.hostId}，已连接，回车断开`);
  else if (state === 'disconnected' || state === 'error') row.setAttribute('aria-label', `${h.name || h.hostId}，${state === 'error' ? '连接失败' : '已断开'}，回车重连`);

  const name = h.name || h.hostId;
  // in-scope 且已连接才显示/执行「断开」；全局链路还连着但不在本对话范围里
  // （例如新建对话后旧对话仍持有连接）时，点该行应把主机加入本对话范围。
  const inScope = !!h.checked;
  const connectedInScope = state === 'connected' && inScope;
  const clickHint = state === 'disconnected' ? '单击重连，双击仅用这一台'
    : connectedInScope ? '单击断开，双击仅用这一台'
      : '单击连接，双击仅用这一台';
  row.title = deny
    ? `${name}：已禁止 AI 访问`
    : (state === 'error'
      ? `${name}：${h.errorText || '连接失败'}（点击重连）`
      : `${name}\n${clickHint}`);

  const dotCls = state === 'connected' ? 'ai-pick-dot connected'
    : state === 'error' || state === 'disconnected' ? 'ai-pick-dot err'
      : 'ai-pick-dot off idle';
  // connecting / disconnecting 不画「会呼吸的点」而画 12px 旋转环：
  // 点看起来像「已就绪但颜色不对」，旋转环才读得出「正在建链/正在断开」。
  const dot = (state === 'connecting' || state === 'disconnecting')
    ? el('span', `ai-spinner ai-pick-spin${state === 'disconnecting' ? ' is-off' : ''}`)
    : el('span', dotCls);
  const nameEl = el('span', 'ai-pick-host-name', name);
  // 260px 极窄档优先截断主机名，绝不把徽标/延迟/重连顶出边界。
  nameEl.title = name;

  let metaText = h.address || '';
  if (state === 'connecting') metaText = '连接中…';
  else if (state === 'disconnecting') metaText = '断开中…';
  else if (state === 'error') metaText = shortReason(h.errorText);
  else if (state === 'disconnected') metaText = '已断开';
  else if (state === 'connected') {
    metaText = h.justConnected
      ? (h.latencyMs != null ? `已连接 · ${fmtLinkLatency(h.latencyMs)}` : '已连接')
      : (isSearch && h.group ? `${h.group} ›` : (h.address || ''));
  }
  const meta = el('span', 'ai-pick-host-meta'
    + (state === 'error' || state === 'disconnected' ? ' bad' : '')
    + (state === 'connecting' ? ' connecting' : '')
    + (state === 'disconnecting' ? ' disconnecting' : ''));
  meta.textContent = metaText;
  if (state === 'error' && h.errorText) meta.title = h.errorText;

  // 延迟读数：只在稳定连接且已知读数时显示；刚连上的 1.5s 让位给「已连接」回执。
  const lat = el('span', 'ai-pick-latency ' + latencyTier(h.latencyMs));
  if (state === 'connected' && !h.justConnected && h.latencyMs != null) {
    lat.textContent = fmtLinkLatency(h.latencyMs);
    lat.title = `往返延迟 ${fmtLinkLatency(h.latencyMs)}`;
  }

  const acts = el('span', 'ai-pick-tail-acts');
  if (state === 'error' || state === 'disconnected') {
    const retry = btn('重连', 'ai-pick-retry');
    retry.dataset.hostAct = 'reconnect';
    retry.title = `重新建立 ${name} 的 AI 连接`;
    retry.addEventListener('click', (e) => {
      e.stopPropagation();
      targetHandlers.onReconnectHost?.(h.hostId);
    });
    acts.append(retry);
    if (state === 'disconnected' || (h.checked && !deny)) {
      const x = btn('', 'ai-pick-row-x');
      x.dataset.hostAct = 'remove';
      x.title = `把 ${name} 移出本会话范围`;
      x.setAttribute('aria-label', `把 ${name} 移出本会话范围`);
      x.innerHTML = icon('x', { size: 10 });
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        targetHandlers.onDisconnectHost?.(h.hostId);
      });
      acts.append(x);
    }
  }

  // 悬停主动作：只有 idle（连接）与 connected（断开）两态有；connecting / disconnecting /
  // error / disconnected / deny 一律不渲染，彻底排除「按钮压在文字上」的可能。
  const act = (state === 'idle' || state === 'connected') ? btn(connectedInScope ? '断开' : '连接', 'ai-pick-row-act') : null;
  if (act) {
    act.dataset.hostAct = connectedInScope ? 'disconnect' : 'connect';
    act.title = connectedInScope ? `断开 ${name} 的 AI 连接` : `为 ${name} 建立 AI 连接并加入范围`;
    act.tabIndex = -1;
    act.addEventListener('click', (e) => {
      e.stopPropagation();
      if (connectedInScope) targetHandlers.onDisconnectHost?.(h.hostId);
      else targetHandlers.onConnectHost?.(h.hostId);
    });
  }

  row.append(dot, nameEl, hostBadges(h), meta, lat, acts);
  if (act) row.append(act);
  // 单击语义按状态分流，任何一态都不能「点空白等于移出范围」：
  //   idle        → 连接并入范围（onConnectHost）
  //   connected   → 断开（onDisconnectHost，行本身就是 toggle，回车走同一条 click）
  //   disconnected/error → 重连；error 从未进范围，重连会顺带写入范围
  //   connecting/disconnecting/deny → 不响应（连点/误触）
  row.addEventListener('click', (e) => {
    if (e.target?.closest?.('.ai-pick-row-act, .ai-pick-retry, .ai-pick-row-x')) return;
    if (deny) return;
    if (state === 'connecting' || state === 'disconnecting') return;
    if (state === 'disconnected' || state === 'error') targetHandlers.onReconnectHost?.(h.hostId);
    else if (state === 'connected') {
      if (inScope) targetHandlers.onDisconnectHost?.(h.hostId);
      else targetHandlers.onConnectHost?.(h.hostId);
    } else targetHandlers.onConnectHost?.(h.hostId);
  });
  row.addEventListener('dblclick', (e) => {
    e.preventDefault?.();
    if (deny) return;
    if (targetHandlers.onSelectOnlyHost) targetHandlers.onSelectOnlyHost(h.hostId);
  });
  return row;
}

/// 目录行：点行 = 展开/收起；右侧轻量「全连 / 全断」= 整目录批量建链 / 断开。
/// 计数列恒为「已连/总数」，按钮不参与计算列宽，所有目录的计数列纵向对齐。
function createDirRow(g) {
  const dir = el('div', 'ai-pick-dir' + (g.expanded ? ' is-expanded' : ''));
  dir.dataset.folder = g.name;
  const chev = el('span', 'ai-pick-chev');
  chev.innerHTML = g.expanded
    ? '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>'
    : '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>';
  const dirName = el('span', 'ai-pick-dir-name', g.name);
  dirName.title = g.name;
  const connectedCount = g.connectedCount ?? (g.hosts || []).filter((h) => h.connected).length;
  const dirCount = el('span', 'ai-pick-dir-count', `${connectedCount}/${g.totalCount ?? (g.hosts || []).length}`);

  dir.append(chev, dirName, dirCount);

  // 目录里全是禁止 AI 的主机时不渲染动作钮（点了也没东西可连）。
  // 其余情况常显「全连 / 全断」：它是这个目录唯一的批量入口，藏到 hover 里等于没有
  // （触控板/键盘用户永远找不到）；0 台已选时也只降低字色，不做可见性门控。
  if ((g.pickableCount ?? (g.hosts || []).filter((h) => h.aiAccess !== 'deny').length) > 0) {
    const action = g.action || (g.allConnected ? 'disconnect' : 'connect');
    const label = action === 'disconnect' ? '全断' : '全连';
    const actBtn = btn(label, 'ai-pick-dir-act'
      + (action === 'disconnect' ? ' is-disconn' : '')
      + ((g.selectedCount || 0) === 0 ? ' is-idle' : ''));
    actBtn.dataset.action = 'dir-toggle-all';
    actBtn.dataset.dirMode = action;
    actBtn.dataset.folderAct = g.name;
    actBtn.title = action === 'disconnect'
      ? `断开目录「${g.name}」里全部 AI 连接`
      : `连接目录「${g.name}」里全部可用主机`;
    actBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      targetHandlers.onDirAction?.(g.keys, action);
    });
    dir.append(actBtn);
  } else {
    // 占位保持计数列对齐：所有目录的「已连/总数」必须在同一条竖线上。
    const slot = el('span', 'ai-pick-dir-act is-empty');
    slot.setAttribute('aria-hidden', 'true');
    dir.append(slot);
  }

  dir.addEventListener('click', () => targetHandlers.onToggleFolderExpand?.(g.name));
  return dir;
}

/// 已选胶囊条：范围 ≥ 1 台且无搜索词时出现。
/// 断链胶囊带 ↻ 重连图标（与 × 拉开间距，防误触），行尾一枚轻量「清空」；
/// 存在断链主机时在「清空」左侧多一枚「全部重连」（并行恢复，重连中禁用防连点）。
/// 胶囊包进自己的 .ai-pick-chips 承担换行，「清空」固定在首行行尾（260px 面板
/// 两枚胶囊就占满整行，它一旦跟着换行会把整条撑高）。
function createChipsBar(selected, { reconnectingAll = false } = {}) {
  const bar = el('div', 'ai-pick-selected-bar');
  const chips = el('div', 'ai-pick-chips');
  const lost = [];
  for (const h of selected) {
    const chip = el('span', 'ai-pick-chip');
    const chipName = h.name || h.hostId;
    if (h.linkState === 'connected') chip.classList.add('is-on');
    if (h.linkState === 'disconnected' || h.linkState === 'error') {
      chip.classList.add('is-lost');
      lost.push(h);
    }
    // 胶囊被 max-width 截断时，title 是唯一能看到全名与实时读数的地方。
    const chipState = h.linkState === 'disconnected' ? '已断开'
      : h.linkState === 'error' ? '连接失败'
        : h.linkState === 'connecting' ? '连接中'
          : h.linkState === 'connected' && h.latencyMs != null ? fmtLinkLatency(h.latencyMs)
            : h.linkState === 'connected' ? '已连接' : '';
    chip.title = chipState ? `${chipName} · ${chipState}` : chipName;
    const dot = el('span', 'ai-pick-chip-dot');
    dot.dataset.tone = h.linkState === 'connected' ? 'connected'
      : (h.linkState === 'disconnected' || h.linkState === 'error') ? 'warn'
        : (h.linkState === 'connecting' ? 'connecting' : 'idle');
    chip.append(dot, el('span', 'ai-pick-chip-t', h.name || h.hostId));
    if (h.linkState === 'disconnected' || h.linkState === 'error') {
      const re = btn('', 'ai-pick-chip-re');
      re.title = `重连 ${h.name || h.hostId}`;
      re.setAttribute('aria-label', `重连 ${h.name || h.hostId}`);
      re.innerHTML = icon('refresh', { size: 10 });
      re.addEventListener('click', (e) => {
        e.stopPropagation();
        targetHandlers.onReconnectHost?.(h.hostId);
      });
      chip.append(re);
    }
    const x = btn('', 'ai-pick-chip-x');
    x.title = `从本会话移除 ${h.name || h.hostId}`;
    x.setAttribute('aria-label', `从本会话移除 ${h.name || h.hostId}`);
    x.innerHTML = icon('x', { size: 10 });
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      targetHandlers.onDisconnectHost?.(h.hostId);
    });
    chip.append(x);
    chips.append(chip);
  }
  const clear = btn('清空', 'ai-pick-clear');
  clear.dataset.scopeAction = 'clear';
  clear.title = '清空范围，只做纯对话';
  clear.addEventListener('click', (e) => {
    e.stopPropagation();
    targetHandlers.onClearHosts?.();
  });
  if (lost.length || reconnectingAll) {
    const reconnectAll = btn(reconnectingAll ? '重连中…' : '全部重连', 'ai-pick-reconnect-all');
    reconnectAll.dataset.scopeAction = 'reconnect-all';
    reconnectAll.disabled = !!reconnectingAll;
    reconnectAll.title = `并行重连范围内全部 ${lost.length || selected.filter((h) => h.linkState === 'connecting').length} 台断链主机`;
    reconnectAll.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (reconnectAll.disabled) return;
      reconnectAll.disabled = true;
      reconnectAll.textContent = '重连中…';
      try { await targetHandlers.onReconnectAllHosts?.(); } catch { /* 失败由处理器统一提示 */ }
    });
    bar.append(chips, reconnectAll, clear);
  } else {
    bar.append(chips, clear);
  }
  return bar;
}

/// 主机范围选择器浮层：搜索行 → 已选胶囊 → 目录树（主机库原序，连接/失败都不跳行）。
export function renderTargetMenu(menuData, handlers = {}, { focusHostId } = {}) {
  const list = $('#ai-scope-menu-list');
  if (!list) return;
  if (handlers && Object.keys(handlers).length) targetHandlers = { ...targetHandlers, ...handlers };

  const data = menuData || {};
  list.replaceChildren();

  const rawHosts = data.hosts || [];
  const query = String(data.query || '');
  const hasQuery = query.trim().length > 0;
  const q = query.trim().toLowerCase();
  const selectable = (h) => h && h.aiAccess !== 'deny';
  const scopeCount = typeof data.scopeCount === 'number'
    ? data.scopeCount
    : rawHosts.filter((h) => h.checked).length;
  const selected = rawHosts.filter((h) => h.checked && !h.denied);
  const matches = (h) => hostMatchesQuery(h, q);
  const filtered = hasQuery ? rawHosts.filter(matches) : rawHosts;

  // 1. 32px 搜索行
  const searchRow = el('div', 'ai-pick-search ai-target-hosts-search' + (hasQuery ? ' on' : ''));
  const searchIcon = el('span', 'ai-pick-search-ic');
  searchIcon.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
  const search = document.createElement('input');
  search.className = 'inp ai-pick-search-inp';
  search.type = 'text';
  search.placeholder = '搜索主机 / IP / 目录 / 标签…';
  search.setAttribute('aria-label', '搜索主机、IP、目录或标签');
  search.autocomplete = 'off';
  search.value = query;
  let searchTimer = null;
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => targetHandlers.onSearch?.(search.value), 60);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && hasQuery) {
      e.preventDefault();
      e.stopPropagation();
      targetHandlers.onClearSearch?.();
      return;
    }
    if (e.key !== 'Escape') e.stopPropagation();
  });
  searchRow.append(searchIcon, search);
  if (hasQuery) {
    const clearQ = btn('', 'ai-pick-qx');
    clearQ.title = '清空搜索';
    clearQ.setAttribute('aria-label', '清空搜索');
    clearQ.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    clearQ.addEventListener('click', (e) => {
      e.stopPropagation();
      if (targetHandlers.onClearSearch) targetHandlers.onClearSearch();
      else targetHandlers.onSearch?.('');
    });
    searchRow.append(clearQ);
  }
  list.append(searchRow);

  // 2. 已选胶囊条（仅范围 ≥ 1 台且未搜索时出现；0 台整条隐藏）
  if (!hasQuery && scopeCount >= 1 && selected.length) {
    list.append(createChipsBar(selected, { reconnectingAll: !!data.reconnectingAll }));
  }

  // 3. 列表区
  const listEl = el('div', 'ai-pick-list ai-target-hosts-list');

  if (hasQuery) {
    const resHead = el('div', 'ai-pick-res-head');
    resHead.append(el('span', 'n', `${filtered.length} 条结果`));
    const selectableFiltered = filtered.filter(selectable);
    if (selectableFiltered.length > 0) {
      const actLabel = filtered.length > 10 ? '选择前 10 条' : '全选结果';
      const selectResBtn = btn(actLabel, 'act ai-pick-select-results ai-target-hosts-select-all');
      selectResBtn.dataset.scopeAction = 'select-results';
      selectResBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const keys = selectableFiltered.map((h) => h.hostId).filter(Boolean);
        if (targetHandlers.onSelectSearchResults) targetHandlers.onSelectSearchResults(keys);
        else targetHandlers.onToggleAll?.(true);
      });
      resHead.append(selectResBtn);
    }
    listEl.append(resHead);

    if (filtered.length === 0) {
      const emptyBox = el('div', 'ai-pick-empty ai-target-hosts-empty');
      emptyBox.append(el('div', 't', `没有匹配 "${query.trim()}" 的主机或目录`));
      const resetBtn = btn('清空搜索', 's ai-pick-empty-reset');
      resetBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (targetHandlers.onClearSearch) targetHandlers.onClearSearch();
        else targetHandlers.onSearch?.('');
      });
      emptyBox.append(resetBtn);
      listEl.append(emptyBox);
    } else {
      for (const h of filtered) listEl.append(createHostRow(h, { isSearch: true }));
    }
  } else if (!rawHosts.length) {
    listEl.append(el('div', 'ai-pick-empty ai-target-hosts-empty', '还没有配置主机'));
  } else {
    // 统一目录树：主机库原序、连接成功/失败都不重排（用户按位置找机器）。
    let groups = Array.isArray(data.groups) ? data.groups : [];
    if (!groups.length) {
      const map = new Map();
      for (const h of rawHosts) {
        const gName = h.group || '我的主机';
        if (!map.has(gName)) map.set(gName, []);
        map.get(gName).push(h);
      }
      groups = [...map.entries()].map(([name, gHosts]) => {
        const pickable = gHosts.filter(selectable);
        const connectedCount = gHosts.filter((h) => h.connected).length;
        return {
          name,
          keys: pickable.map((h) => h.hostId),
          hosts: gHosts,
          totalCount: gHosts.length,
          connectedCount,
          pickableCount: pickable.length,
          selectedCount: gHosts.filter((h) => h.checked && !h.denied).length,
          allConnected: pickable.length > 0 && pickable.every((h) => h.connected),
          action: (pickable.length > 0 && pickable.every((h) => h.connected)) ? 'disconnect' : 'connect',
          expanded: gHosts.some((h) => h.checked),
        };
      });
    }
    for (const g of groups) {
      listEl.append(createDirRow(g));
      if (g.expanded !== false) {
        for (const h of g.hosts || []) listEl.append(createHostRow(h));
      }
    }
  }
  list.append(listEl);

  positionScopeMenu();

  if (focusHostId) {
    const row = list.querySelector(`.ai-pick-host-v2[data-host-id="${CSS.escape(focusHostId)}"]`);
    row?.focus?.();
  }
}

/// #ai-scope-menu 的锚点:输入区一体外框 `.ai-composer`。
/// 早先锚在左下角的 `#ai-scope-trigger` 上,浮层会横切输入框(底边压住 #ai-input,
/// 左缘内缩还露出半个占位符首字)。贴在 composer 上方、左右与输入区边界对齐,
/// 宽度也跟 composer 走 —— 260px 极窄面板下浮层不会比输入框更宽。
function composerAnchorEl() {
  const el = $('#rp-ai .ai-composer') || $('#ai-scope-trigger')?.closest?.('.ai-composer');
  return el || $('#ai-scope-trigger');
}

const SCOPE_MENU_MIN_W = 216;
const SCOPE_MENU_GAP = 8;

export function positionScopeMenu() {
  const menu = $('#ai-scope-menu');
  const anchor = composerAnchorEl();
  if (!menu || !anchor || typeof menu.getBoundingClientRect !== 'function') return null;
  const rect = anchor.getBoundingClientRect?.();
  if (!rect) return null;
  const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
  const margin = 8;
  // 与 .ai-composer 等宽（不再锁 320px）：360px 面板下弹框必须与输入区同宽，
  // 只有窄于最小可读宽度或撞到视口时才收敛。
  const width = Math.min(Math.max(SCOPE_MENU_MIN_W, Math.round(rect.width)), Math.max(SCOPE_MENU_MIN_W, vw - margin * 2));
  menu.style.width = `${width}px`;
  const height = menu.offsetHeight || 360;
  let top = rect.top - SCOPE_MENU_GAP - height;
  if (top < margin) top = Math.min(rect.bottom + SCOPE_MENU_GAP, Math.max(margin, vh - margin - height));
  const left = Math.max(margin, Math.min(rect.left, Math.max(margin, vw - margin - width)));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  return { left, top, width, height };
}

export function openTargetMenu(menuData, handlers) {
  const menu = $('#ai-scope-menu');
  const trigger = $('#ai-scope-trigger');
  if (!menu || !trigger || trigger.disabled) return;

  if (menuData) renderTargetMenu(menuData, handlers);
  openAnchoredPopover({
    id: 'ai-scope-menu',
    el: menu,
    trigger,
    placement: 'top',
    align: 'start',
    gap: 4,
    width: 320,
    height: 360,
    reparent: false,
    // 锚点是 composer 而不是触发钮:由 positionScopeMenu 接管定位,
    // resize 时重新贴一次而不是收掉面板。
    closeOnResize: false,
    onResize: () => positionScopeMenu(),
  });
  positionScopeMenu();

  // 弹框一打开就让延迟读数变新：ai-links 内部按 3s 节流，重复开合不会连打 IPC。
  targetHandlers.onProbeLatency?.();

  const searchInp = menu.querySelector('.ai-pick-search-inp');
  if (searchInp) searchInp.focus?.();
}

export function closeTargetMenu({ focusTrigger = false } = {}) {
  const closed = closeAnchoredPopover('ai-scope-menu', { focusTrigger });
  if (!closed) {
    const menu = $('#ai-scope-menu');
    const trigger = $('#ai-scope-trigger');
    if (menu) menu.classList.add('hidden');
    if (trigger) {
      trigger.setAttribute('aria-expanded', 'false');
      if (focusTrigger && typeof trigger.focus === 'function') trigger.focus();
    }
  }
}

export function toggleTargetMenu(menuData, handlers) {
  const menu = $('#ai-scope-menu');
  if (!menu) return;
  if (menu.classList.contains('hidden')) openTargetMenu(menuData, handlers);
  else closeTargetMenu();
}

/// 这次点击是否来自指定菜单/触发钮内部。
export function clickFromMenu(event, ids) {
  const path = typeof event?.composedPath === 'function' ? event.composedPath() : [];
  if (path.some((node) => node && ids.includes(node.id))) return true;
  return ids.some((id) => !!event?.target?.closest?.(`#${id}`));
}

export function onTargetMenuKeydown(e) {
  const menu = $('#ai-scope-menu');
  // 主机行在 2 层极简版里叫 .ai-pick-host-v2（旧的 .ai-target-host 已不存在）。
  // 只把可勾选的主机行作为方向键的落点：跳过 .deny（tabIndex=-1、按不动），
  // 也不含目录行（目录行本身不可聚焦，混进来会让方向键卡在第一行）。
  menuKeydown(e, menu, '.ai-pick-host-v2:not(.deny)', { onClose: closeTargetMenu });
}
