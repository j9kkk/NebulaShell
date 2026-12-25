// 主机范围底栏与选择器浮层：搜索、目录树、已选胶囊、7 态主机行与定位。
import { icon } from '../../shared/icons.js';
import { hostMatchesQuery } from '../../shared/ai-host-search.js';
import { isImeKeydown } from '../../shared/ime.js';
import { $ } from '../core.js';
import { el, btn, menuKeydown } from './dom.js';
import { closeAnchoredPopover, openAnchoredPopover } from '../popover.js';
import { bindGlideHighlight } from '../core/glide.js';
// ------------------------------------------------------------- 输入框左下角主机范围按钮（#ai-scope-trigger）与范围选择器浮层（#ai-scope-menu） -------------------------------------------------------------
let targetHandlers = {};
let scopeListGlide = null;
let searchDebounceTimer = null;

function cancelSearchDebounce() {
  if (searchDebounceTimer != null) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
}

function syncSearchRowUi(searchRow, search) {
  const hasText = String(search.value || '').trim().length > 0;
  searchRow.classList.toggle('on', hasText);
  let clearQ = searchRow.querySelector?.('.ai-pick-qx');
  if (hasText && !clearQ) {
    clearQ = btn('', 'ai-pick-qx');
    clearQ.title = '清空搜索';
    clearQ.setAttribute('aria-label', '清空搜索');
    clearQ.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    clearQ.addEventListener('click', (e) => {
      e.stopPropagation();
      cancelSearchDebounce();
      if (targetHandlers.onClearSearch) targetHandlers.onClearSearch();
      else {
        search.value = '';
        syncSearchRowUi(searchRow, search);
        targetHandlers.onSearch?.('');
      }
    });
    searchRow.append(clearQ);
  } else if (!hasText && clearQ) {
    clearQ.remove();
  }
}

function bindSearchRowEvents(searchRow, search) {
  if (search.__nbScopeSearchBound) return;
  search.__nbScopeSearchBound = true;
  searchRow.addEventListener('mousedown', (e) => {
    const t = e.target;
    if (t === search || t?.closest?.('.ai-pick-qx') || t?.classList?.contains?.('ai-pick-qx')) return;
    e.preventDefault?.();
    search.focus?.();
  });
  search.addEventListener('input', () => {
    syncSearchRowUi(searchRow, search);
    cancelSearchDebounce();
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      targetHandlers.onSearch?.(search.value);
    }, 60);
  });
  search.addEventListener('keydown', (e) => {
    if (isImeKeydown(e)) {
      e.stopPropagation();
      return;
    }
    if (e.key === 'Escape') {
      if (search.value.trim().length > 0) {
        e.preventDefault();
        e.stopPropagation();
        cancelSearchDebounce();
        if (targetHandlers.onClearSearch) targetHandlers.onClearSearch();
        else targetHandlers.onSearch?.('');
      }
      return;
    }
    e.stopPropagation();
  });
}

function createSearchRow() {
  const searchRow = el('div', 'ai-pick-search ai-target-hosts-search');
  const searchIcon = el('span', 'ai-pick-search-ic');
  searchIcon.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
  const search = document.createElement('input');
  search.className = 'inp ai-pick-search-inp';
  search.type = 'text';
  search.placeholder = '搜索主机 / IP / 目录 / 标签…';
  search.setAttribute('aria-label', '搜索主机、IP、目录或标签');
  search.autocomplete = 'off';
  searchRow.append(searchIcon, search);
  bindSearchRowEvents(searchRow, search);
  return { searchRow, search };
}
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
  // 多机摘要在内核里叫「N 台可操作」；触发钮按设计稿显「N 台主机」， 极窄档（<294px 面板）再降一级只留「N 台」。抽屉/提示文案仍沿用内核原始摘要。
  const multi = /^(\d+)\s*台可操作$/.exec(summaryText);
  const fullLabel = multi ? `${multi[1]} 台主机` : summaryText;
  // 单机：底栏要能直接读出「这台现在怎么样」——延迟或已断开，而不是只挂一个点。
  const singleName = view.kind === 'single' ? (view.hostLabel || view.singleHost?.name || summaryText) : '';
  const singleLink = view.kind === 'single' ? view.singleLink : null;
  // 底栏状态字与主机名分开两个 span：主机名可截断，状态字（延迟 / 已断开）必须完整。 早先把两者拼成一个字符串，360 面板下 flex 预算不够，截断先砍掉的是「28ms」， 结果「这台现在怎么样」这个唯一信息反而看不见了。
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
  // 环境徽标：独立于实时连接状态圆点（#ai-scope-status 的 --ok-color/--danger 语义）。 范围内只要有 prod/生产标签的主机就挂一枚，绝不占用/改写状态点的颜色与文案。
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
// 行内失败原因只留一句短话（悬停看全文）：IPC 的报错常常是 「Error: connect ECONNREFUSED 10.0.1.11:22 — retry 3/3 failed」，原样塞进行 会把主机名和行尾「重连」挤到看不见。
function shortReason(text, limit = 40) {
  // 只在 JS 里截到「句子」级别，具体显示多宽交给 CSS（.ai-pick-host-meta 自带 ellipsis，360 档 132px / 260 档 78px）；全文永远在行内 title 上。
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
  // in-scope 且已连接才显示/执行「断开」；全局链路还连着但不在本对话范围里 （例如新建对话后旧对话仍持有连接）时，点该行应把主机加入本对话范围。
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
  // connecting / disconnecting 不画「会呼吸的点」而画 12px 旋转环： 点看起来像「已就绪但颜色不对」，旋转环才读得出「正在建链/正在断开」。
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
  // 悬停主动作：只有 idle（连接）与 connected（断开）两态有；connecting / disconnecting / error / disconnected / deny 一律不渲染，彻底排除「按钮压在文字上」的可能。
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
// 目录行：点行 = 展开/收起；右侧轻量「全连 / 全断」= 整目录批量建链 / 断开。 计数列恒为「已连/总数」，按钮不参与计算列宽，所有目录的计数列纵向对齐。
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
  // 目录里全是禁止 AI 的主机时不渲染动作钮（点了也没东西可连）。 其余情况常显「全连 / 全断」：它是这个目录唯一的批量入口，藏到 hover 里等于没有 （触控板/键盘用户永远找不到）；0 台已选时也只降低字色，不做可见性门控。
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
export function renderTargetMenu(menuData, handlers = {}, { focusHostId, forceClear = false } = {}) {
  const list = $('#ai-scope-menu-list');
  if (!list) return;
  if (handlers && Object.keys(handlers).length) targetHandlers = { ...targetHandlers, ...handlers };
  const data = menuData || {};
  scopeListGlide?.destroy?.();
  scopeListGlide = null;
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
  // 1. 32px 搜索行：原地复用已挂载的搜索行，只清除其后的兄弟节点，避免卸载再挂回导致失焦或中断 IME。
  const firstChild = list.children[0] || null;
  const reusedSearch = firstChild?.classList?.contains?.('ai-target-hosts-search')
    ? firstChild.querySelector?.('.ai-pick-search-inp')
    : null;
  let searchRow;
  let search;
  if (reusedSearch) {
    searchRow = firstChild;
    search = reusedSearch;
    bindSearchRowEvents(searchRow, search);
    while (list.children.length > 1) {
      list.removeChild(list.children[list.children.length - 1]);
    }
  } else {
    list.replaceChildren();
    ({ searchRow, search } = createSearchRow());
    list.append(searchRow);
  }
  if (forceClear) {
    cancelSearchDebounce();
    search.value = query;
  } else if (document.activeElement !== search && search.value !== query) {
    search.value = query;
  }
  syncSearchRowUi(searchRow, search);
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
        cancelSearchDebounce();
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
  scopeListGlide = bindGlideHighlight(listEl, {
    itemSelector: '.ai-pick-dir, .ai-pick-host-v2:not(.deny)',
    insetX: 4,
  });
  positionScopeMenu();
  if (focusHostId) {
    const row = list.querySelector(`.ai-pick-host-v2[data-host-id="${CSS.escape(focusHostId)}"]`);
    row?.focus?.();
    if (row) scopeListGlide.moveTo(row, { instant: true });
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
  // 与 .ai-composer 等宽（不再锁 320px）：360px 面板下弹框必须与输入区同宽， 只有窄于最小可读宽度或撞到视口时才收敛。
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
    // 锚点是 composer 而不是触发钮:由 positionScopeMenu 接管定位, resize 时重新贴一次而不是收掉面板。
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
  cancelSearchDebounce();
  scopeListGlide?.hide?.();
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
  // 主机行在 2 层极简版里叫 .ai-pick-host-v2（旧的 .ai-target-host 已不存在）。 只把可勾选的主机行作为方向键的落点：跳过 .deny（tabIndex=-1、按不动）， 也不含目录行（目录行本身不可聚焦，混进来会让方向键卡在第一行）。
  menuKeydown(e, menu, '.ai-pick-host-v2:not(.deny)', { onClose: closeTargetMenu });
}
