// 步骤行适配器：步骤生命周期 DOM、输出路由、错误重连与计时器清理。
import { icon } from '../../shared/icons.js';
import { summarizeEditDiff } from '../ai/diff-chips.js';
import { $, api, copyText } from '../core.js';
import { setFoldOpen } from '../core/motion.js';
import { el, btn, TOOL_ICONS, PATH_TOOLS, stepTitle, splitPath, fmtSecs, grantItems, grantText, aiPanelFocused } from './dom.js';
import { createConfirmCards } from './confirm-cards.js';

const LOG_MAX = 200_000;

// toolRunId → 步骤 DOM，ai:tool-output 按它路由。
const runs = new Map();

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
    if (refs?.timer) clearInterval(refs.timer);
    if (refs) refs.timer = 0;
  };

  const cancelToggleRaf = (refs) => {
    if (!refs || refs.toggleRaf == null) return false;
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(refs.toggleRaf);
    refs.toggleRaf = null;
    return true;
  };

  /// 停表 + 摘掉本步的停止按钮：异常/中止/确认卡收口都走这一个出口，杜绝 1s setInterval 残留。
  const releaseStep = (refs) => {
    if (!refs) return;
    clearTicker(refs);
    refs.stopBtn?.remove();
    refs.stopBtn = null;
  };

  /// 挂出确认/密码卡时统一收口等待态。
  /// 后端判定 needs-confirm / needs-sudo-password 后立刻 Drop 掉 RunGuard，这一轮预检的
  /// toolRunId 已从后端 runs 表里消失：不停表就会一直假报「运行中 N 秒」，不摘按钮则点了
  /// 必是 ai:tool-cancel → cancelled:false 的死操作。确认后由下一轮 stepRun 用新
  /// toolRunId 重新起表、重新挂按钮。
  const pauseStepForCard = (refs, label) => {
    releaseStep(refs);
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

  const recordEditDiffSummary = (refs, step, payload = {}) => {
    if (!refs || step?.tool !== 'edit_file') return;
    const path = String(payload?.path || refs.pendingDiff?.path || step?.args?.path || '').trim();
    const lines = Array.isArray(payload?.diff)
      ? payload.diff
      : (Array.isArray(payload?.lines) ? payload.lines : (refs.pendingDiff?.lines || []));
    const summary = summarizeEditDiff({ path, lines, add: payload?.add, del: payload?.del });
    if (summary) refs.root.__diffSummary = summary;
  };

  const settleCard = (refs, note, cls = '') => {
    if (note) {
      const isMuted = String(cls).split(/\s+/).includes('muted')
        || /^(已跳过|已全部跳过|已取消|已中止)/.test(String(note));
      const doneEl = el('div', 'ai-card-done' + (cls ? ' ' + cls : ''));
      const pill = el('span', 'nb-settled-pill' + (isMuted ? ' muted' : ''));
      const ico = el('span', 'nb-settled-pill-ico');
      ico.setAttribute('aria-hidden', 'true');
      ico.innerHTML = icon(isMuted ? 'x' : 'check', { size: 10 });
      pill.append(ico, el('span', 'nb-settled-pill-text', note));
      doneEl.append(pill);
      refs.card.replaceChildren(doneEl);
    } else {
      refs.card.replaceChildren();
    }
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
  const cards = createConfirmCards({
    steps, releaseStep, pauseStepForCard, attachCard, settleCard, stateText,
    applyStepHostBadge, stepPreviewSummary, onGrow, onRunAndAuto, canAllow,
    onAllowAlways, onRollbackEdit, canUseSaved, setPending,
  });

  return {
    stepStart(step) {
      const root = el('div', 'ai-step ai-step-item ai-step-enter');
      root.dataset.tool = step.tool;
      root.dataset.status = 'running';
      // 头部是「容器 + 两个并列按钮」：展开/收起的 .ai-step-head 与运行中的 .ai-step-stop。
      // 停止按钮绝不能塞进 .ai-step-head —— button 里套 button 是非法 DOM（点击/焦点语义都乱）。
      stepOrdinal += 1;
      const row = el('div', 'ai-step-row');
      const head = btn(null, 'ai-step-head');
      head.setAttribute('aria-expanded', 'false');
      const ic = el('span', 'ai-step-icon');
      const icoTool = el('span', 'ai-step-ico-tool');
      icoTool.innerHTML = icon(TOOL_ICONS[step.tool] || 'file', { size: 16 });
      const icoChev = el('span', 'ai-step-ico-chev');
      icoChev.innerHTML = icon('chevronDown', { size: 12 });
      ic.append(icoTool, icoChev);
      const previewBox = el('span', 'ai-step-preview');
      const hostPrefix = el('span', 'ai-step-host-prefix');
      hostPrefix.hidden = true;
      previewBox.append(hostPrefix);
      const state = el('span', 'ai-step-status ai-step-status-muted', '进行中…');
      const chev = el('span', 'ai-step-chev');
      chev.innerHTML = icon('chevronRight', { size: 12 });
      head.append(ic, previewBox, state, chev);

      // 二级详情面板：默认收起，点这一行才原地展开（顶栏状态前置 + 复制）。
      const panel = el('div', 'ai-step-detail-panel nb-fold');
      setFoldOpen(panel, false);
      const panelInner = el('div', 'nb-fold-inner');
      const panelBody = el('div', 'ai-step-detail-body');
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
      panelBody.append(meta, code);
      panelInner.append(panelBody);
      panel.append(panelInner);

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
        toggleRaf: null, togglePendingOpen: false,
      };
      head.addEventListener('click', () => {
        const nextOpen = panel.hidden;
        setFoldOpen(panel, nextOpen);
        head.setAttribute('aria-expanded', String(nextOpen));
        const cancelledPendingOpen = refs.togglePendingOpen && cancelToggleRaf(refs);
        if (!cancelledPendingOpen) cancelToggleRaf(refs);
        refs.togglePendingOpen = false;
        if (!nextOpen && cancelledPendingOpen) return;
        const flushToggle = () => {
          refs.toggleRaf = null;
          refs.togglePendingOpen = false;
          if (panel.isConnected === false) return;
          if (!panel.hidden) markScrollable(refs.log);
          onGrow?.();
        };
        if (typeof requestAnimationFrame === 'function') {
          refs.togglePendingOpen = nextOpen;
          refs.toggleRaf = requestAnimationFrame(flushToggle);
        } else {
          flushToggle();
        }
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
      try {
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
      } catch (err) {
        releaseStep(refs);
        throw err;
      }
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
      try {
        releaseStep(refs);
        refs.tail.hidden = true;
        if (refs.runId) runs.delete(refs.runId);
        const status = res.status === 'done' ? (step.tool === 'exec' && res.exitCode && res.exitCode !== 0 ? 'warn' : 'ok') : res.status;
        // 正常退出不画「退出码 0」胶囊：成功是默认预期，只用克制灰阶耗时说明跑了多久；
        // 失败（错误 / 非零退出）才用 --danger 醒目提示。
        const failed = status === 'error' || status === 'warn';
        refs.root.dataset.status = failed ? 'error' : status;
        if (res.status === 'done') {
          if (step.tool === 'edit_file') recordEditDiffSummary(refs, step, res);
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
          cancelToggleRaf(refs);
          refs.togglePendingOpen = false;
          setFoldOpen(refs.panel, false);
          refs.head.setAttribute('aria-expanded', 'false');
        }
        if (refs.card.querySelector('.ai-confirm, .ai-sudo') || (refs.card.__anchor && refs.card.__anchorKey != null)) {
          settleCard(refs, '');
        }
        onGrow?.();
      } finally {
        releaseStep(refs);
      }
    },
    ...cards,
    requestDiffConfirm(p) {
      const refs = steps.get(p?.step?.id);
      if (refs && Array.isArray(p?.diff)) {
        refs.pendingDiff = { path: String(p.path || p.step?.args?.path || ''), lines: p.diff };
      }
      return cards.requestDiffConfirm(p);
    },
    stepWritten(step, res) {
      const refs = steps.get(step?.id);
      if (refs) recordEditDiffSummary(refs, step, res);
      return cards.stepWritten(step, res);
    },
    audit,
  };
}
