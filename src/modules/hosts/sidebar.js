// 主机侧栏:分组条、主机列表过滤/排序/渲染、活动指示条与欢迎页发射台。
import { $, api, askConfirm, bindMenuButton, copyText, hasOpenModal, showCtxMenu, state, toast } from '../core.js';
import { bindGlideHighlight } from '../core/glide.js';
import { isLayoutResizing, scheduleAfterResize } from '../core/resize-gate.js';
import { DEFAULT_GROUP, escapeHtml, groupOf, hostAddressLabel } from '../../shared/host-util.js';
import { icon } from '../../shared/icons.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { connectHost, refreshPickers } from '../terminal.js';
import { STAR_NOTE, filterHosts, saveUiPrefs, sortGroupsByPref, uiPrefs } from './prefs.js';
import { buildHostStatusMap, hostStatus, renderRailStatus } from './status.js';
import { openHostModal } from './modal.js';
import { refreshHosts, setHostListRenderer } from './refresh.js';

let activeSidebarGroup = '';
let hostAiAction = null;

/// 单向注入主机行「开启 AI 新会话」动作（由 entry.js 装配，避免 hosts → ai / right-panel 循环依赖）。
export function bindHostAiAction(fn) {
  hostAiAction = typeof fn === 'function' ? fn : null;
}

const ensureHostListGlide = (nav) => bindGlideHighlight(nav, {
  itemSelector: '.host-item',
  insetX: 8,
  layerClass: 'nb-glide-layer host-glide-layer',
});

/// 云地域代码 → 可读区域名。副标题空间只有一行，`ap-shanghai` 这类代码
/// 会把「上海 / 新加坡」都截成 `ap-s…`，两台同云主机反而无法区分。
const REGION_LABEL = {
  'ap-shanghai': '上海', 'ap-beijing': '北京', 'ap-guangzhou': '广州', 'ap-chengdu': '成都',
  'ap-nanjing': '南京', 'ap-hongkong': '香港', 'ap-tokyo': '东京', 'ap-seoul': '首尔',
  'ap-bangkok': '曼谷', 'ap-jakarta': '雅加达', 'ap-singapore': '新加坡', 'ap-sydney': '悉尼',
  'ap-mumbai': '孟买', 'na-siliconvalley': '硅谷', 'na-silicon-valley': '硅谷',
  'eu-frankfurt': '法兰克福', 'na-ashburn': '弗吉尼亚',
};
export function regionLabel(region) {
  const code = String(region || '');
  return REGION_LABEL[code] || code;
}

/// 分组条横滑:纵向滚轮转横向滚动(与顶部标签条 terminal.js 同口径,Shift+滚轮与
/// 触控板横扫交给原生),溢出时按滚动位置显隐左右翻页箭头。只读 scrollWidth 并切换
/// 绝对定位箭头的显隐,不改变被观察元素的盒尺寸,因此不会触发 ResizeObserver 循环。
let stripObserver = null;
export function bindHostGroupStrip(strip = $('#host-group-strip')) {
  if (!strip) return null;
  const prev = $('#host-group-prev');
  const next = $('#host-group-next');
  const update = () => {
    const over = strip.scrollWidth > strip.clientWidth + 1;
    const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const canLeft = over && strip.scrollLeft > 1;
    const canRight = over && strip.scrollLeft < max - 1;
    strip.classList.toggle('is-over-left', canLeft);
    strip.classList.toggle('is-over-right', canRight);
    if (prev) {
      prev.classList.toggle('hidden', !canLeft);
      prev.disabled = !canLeft;
      prev.tabIndex = canLeft ? 0 : -1;
    }
    if (next) {
      next.classList.toggle('hidden', !canRight);
      next.disabled = !canRight;
      next.tabIndex = canRight ? 0 : -1;
    }
    return { over, canLeft, canRight };
  };
  strip._nbStripUpdate = update;
  if (!strip._nbStripBound) {
    strip._nbStripBound = true;
    strip.addEventListener('wheel', (e) => {
      if (e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      if (!(strip.scrollWidth > strip.clientWidth + 1)) return;
      e.preventDefault();
      strip.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    }, { passive: false });
    strip.addEventListener('scroll', update, { passive: true });
    const step = (dir) => {
      const amount = Math.max(80, Math.round(strip.clientWidth * 0.7));
      if (typeof strip.scrollBy === 'function') strip.scrollBy({ left: dir * amount, behavior: 'smooth' });
      else strip.scrollLeft += dir * amount;
    };
    prev?.addEventListener('click', () => step(-1));
    next?.addEventListener('click', () => step(1));
  }
  if (!stripObserver && typeof ResizeObserver !== 'undefined') {
    const syncStripAfterResize = () => { $('#host-group-strip')?._nbStripUpdate?.(); };
    stripObserver = new ResizeObserver(() => {
      if (isLayoutResizing()) {
        scheduleAfterResize(syncStripAfterResize);
        return;
      }
      $('#host-group-strip')?._nbStripUpdate?.();
    });
    stripObserver.observe(strip);
  }
  update();
  return update;
}

function syncStripOverflow(strip) {
  if (!strip) return;
  const update = strip._nbStripUpdate || bindHostGroupStrip(strip);
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => update?.());
  else update?.();
}

export function renderHosts() {
  renderRailStatus();
  const nav = $('#host-list');
  if (!nav) return;
  // 重绘会清空 DOM,滚动位置要手动保住(否则每次输入搜索词都跳回顶部)
  const keepTop = nav.scrollTop;
  const prefs = uiPrefs();
  const favorites = new Set(prefs.favoriteHostIds);
  const density = prefs.hostDensity;

  // 横向分组标签条渲染
  const strip = $('#host-group-strip');
  if (strip) {
    bindHostGroupStrip(strip);
    strip.innerHTML = '';
    const hostsAll = Array.isArray(state.hosts) ? state.hosts : [];
    const custom = Array.isArray(prefs.customGroups) ? prefs.customGroups : [];
    // 单趟遍历同时收集分组集合、各分组计数与常用计数(O(H));不再对每个分组名重复 filter(O(G×H))。
    const groupSet = new Set();
    const groupCounts = new Map();
    let favCount = 0;
    for (const h of hostsAll) {
      const g = groupOf(h);
      if (g) {
        groupSet.add(g);
        groupCounts.set(g, (groupCounts.get(g) || 0) + 1);
      }
      if (favorites.has(h.id)) favCount += 1;
    }
    for (const g of custom) groupSet.add(g);
    // 与主机库左栏同一份次序(用户在库里拖出来的顺序)
    const allGroupNames = sortGroupsByPref([...groupSet].filter(Boolean));
    // 当前侧栏分组可能已被重命名/删除,不在渲染出的分组条里了 → 回到「全部」
    if (activeSidebarGroup && activeSidebarGroup !== STAR_NOTE && !allGroupNames.includes(activeSidebarGroup)) {
      activeSidebarGroup = '';
    }

    const chips = [
      { name: '', label: '全部', count: hostsAll.length },
      { name: STAR_NOTE, label: '常用', count: favCount, fav: true },
      ...allGroupNames.map((g) => ({
        name: g,
        label: g,
        count: groupCounts.get(g) || 0,
      })),
    ];

    for (const c of chips) {
      const chip = document.createElement('div');
      chip.className = 'host-group-chip'
        + (activeSidebarGroup === c.name ? ' active' : '')
        + (c.fav ? ' fav' : '')
        + (c.count === 0 ? ' zero' : '');
      chip.setAttribute('role', 'button');
      chip.setAttribute('aria-pressed', String(activeSidebarGroup === c.name));
      chip.innerHTML = `${c.fav ? icon('star', { size: 10 }) : ''}<span>${escapeHtml(c.label)}</span>`
        + `<span class="chip-cnt">${c.count}</span>`;
      chip.addEventListener('click', () => {
        activeSidebarGroup = c.name;
        renderHosts();
      });
      strip.appendChild(chip);
    }
    syncStripOverflow(strip);
  }

  const { hosts: list, filtered } = filterHosts($('#host-search')?.value, state.hosts);

  // 按横向分组标签筛选主机列表 (单层平铺, 无多层手风琴折叠浪费高度)
  let displayList = list;
  if (!filtered) {
    if (activeSidebarGroup === STAR_NOTE) {
      displayList = displayList.filter((h) => favorites.has(h.id));
    } else if (activeSidebarGroup) {
      displayList = displayList.filter((h) => groupOf(h) === activeSidebarGroup);
    }
  }

  // 重绘自身对 #host-list 的 childList 变更会触发 MutationObserver 二次量测;
  // 先暂停观察器,统一在本次渲染末尾 syncHostIndicator() 量测一次。
  pauseHostIndicatorObserver();
  const hostGlide = ensureHostListGlide(nav);
  nav.innerHTML = '';
  nav.classList.toggle('dense', density === 'compact');
  const countEl = $('#host-count');
  if (countEl) countEl.textContent = String(state.hosts.length);
  // 空窗格的主机选择器是同一份主机数据的另一个视图,必须跟着刷新
  refreshPickers();
  renderWelcomeLaunchpad();
  if (!displayList.length) {
    // 三种空态共用一套结构：无主机（双出口）/ 搜索无结果（清除）/ 分组为空（查看全部）
    const query = String($('#host-search')?.value || '').trim();
    const searchEmpty = filtered && !!query;
    const groupEmpty = !searchEmpty && !!activeSidebarGroup;
    const title = searchEmpty ? '没有匹配的主机' : groupEmpty ? '该分组下暂无主机' : '还没有主机';
    const sub = searchEmpty
      ? '换个关键词，或试试 #标签 / @分组。'
      : groupEmpty
        ? '切换分组，或新建一台。'
        : '新建一台，或从文件 / 云账号导入。';
    const emptyIcon = searchEmpty ? 'search' : groupEmpty ? 'folder' : 'terminal';
    const actions = searchEmpty
      ? '<button class="he-link" type="button" data-clear-search>清除筛选</button>'
      : groupEmpty
        ? '<button class="he-link" type="button" data-all-groups>查看全部主机</button>'
        : `<div class="he-acts">
             <button class="btn primary" type="button" data-empty-new>${icon('plus')}新建主机</button>
             <button class="btn" type="button" data-empty-cloud>${icon('cloud')}从云导入</button>
           </div>
           <button class="he-link" type="button" data-empty-import>${icon('import')}导入主机</button>`;
    nav.innerHTML = `<div class="host-empty">
      <div class="he-ico">${icon(emptyIcon, { size: 16 })}</div>
      <b>${title}</b>
      <p>${sub}</p>
      ${actions}
    </div>`;
    nav.querySelector('[data-clear-search]')?.addEventListener('click', () => {
      const input = $('#host-search');
      if (input) {
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      renderHosts();
    });
    nav.querySelector('[data-all-groups]')?.addEventListener('click', () => {
      activeSidebarGroup = '';
      renderHosts();
    });
    nav.querySelector('[data-empty-new]')?.addEventListener('click', () => openHostModal(null));
    // 文件导入走欢迎页那颗按钮(data-command="hosts.import"),与云导入同一套转发方式,
    // 避免 hosts 反向依赖 entry / transfer。
    nav.querySelector('[data-empty-import]')?.addEventListener('click', () => {
      document.getElementById('btn-welcome-import')?.click();
    });
    // 云导入入口仍是欢迎页那颗按钮（data-command="cloud.import"），避免 hosts 反向依赖 entry
    nav.querySelector('[data-empty-cloud]')?.addEventListener('click', () => {
      document.getElementById('btn-welcome-cloud')?.click();
    });
    nav.scrollTop = keepTop;
    hostGlide.hide();
    // 空态同样要把活动指示条归零(否则清空筛选后残留上一帧的位置)
    syncHostIndicator();
    return;
  }

  const { statusByHost, activeHostId } = buildHostStatusMap();
  ensureHostListDelegation(nav);

  const renderRow = (h) => {
    const item = document.createElement('div');
    const st = statusByHost.get(h.id) || 'idle';
    const isStar = favorites.has(h.id);
    item.className = 'host-item'
      + (activeHostId === h.id ? ' active' : '')
      + (isStar ? ' starred' : '');
    item.dataset.id = h.id;
    const port = Number(h.port) === 22 ? '' : `:${h.port}`;
    const user = h.username && h.username !== 'root' ? `${h.username}@` : '';
    const addr = hostAddressLabel(h);
    const subAddr = `${user}${h.host}${port}`;
    const regionCode = h.cloud && h.cloud.region ? h.cloud.region : '';
    const region = regionLabel(regionCode);
    const credMissing = !h.hasPassword && !h.hasKey;
    // 副标题只留 用户(非 root)@主机:端口(非22) + 区域；root 与 22 是绝大多数情况，冗余
    item.innerHTML = `
      <span class="host-st"><i class="host-dot ${st}"></i></span>
      <div class="host-main">
        <div class="host-name"><span class="t">${escapeHtml(h.name)}</span>${h.protocol === 'rdp' ? '<span class="proto-badge rdp">RDP</span>' : ''}${h.protocol === 'vnc' ? '<span class="proto-badge vnc">VNC</span>' : ''}${credMissing
          ? `<span class="key" title="缺少凭据，编辑主机补全">${icon('key')}</span>` : ''}</div>
        <div class="host-sub"><span class="ip">${escapeHtml(subAddr)}</span>${region
          ? `<span class="sep">·</span><span class="reg">${escapeHtml(region)}</span>` : ''}</div>
      </div>
      <div class="host-actions">
        <button class="hi-menu" type="button" title="主机操作" aria-label="主机操作" aria-haspopup="menu" aria-expanded="false">${icon('dots')}</button>
        <button class="host-star${isStar ? ' on' : ''}" type="button"
          title="${isStar ? '取消常用' : '设为常用'}" aria-label="${isStar ? '取消常用' : '设为常用'}"
          aria-pressed="${isStar}">${icon('star')}</button>
      </div>`;
    item.title = regionCode ? `${addr}  ·  ${regionCode}` : addr;
    item.tabIndex = 0;
    return item;
  };

  // E8 融合分组视图：「全部」未过滤且存在 2+ 分组时，按分组渲染轻量小标题，
  // 活动主机滑动指示条（#host-list::before）跨组连续滑移。
  const showGroupHeaders = !filtered && !activeSidebarGroup;
  const buckets = showGroupHeaders ? new Map() : null;
  if (buckets) {
    // 只遍历一次:同时得到分组集合与分桶
    for (const h of displayList) {
      const g = groupOf(h);
      let rows = buckets.get(g);
      if (!rows) {
        rows = [];
        buckets.set(g, rows);
      }
      rows.push(h);
    }
  }
  // DocumentFragment 批量挂载:整份列表一次插入,避免逐行 append 触发多次布局失效。
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : null;
  const mount = frag || nav;
  if (showGroupHeaders && buckets.size >= 2) {
    const ordered = sortGroupsByPref([...buckets.keys()], uiPrefs().groupOrder);
    for (const g of ordered) {
      const rows = buckets.get(g);
      const hd = document.createElement('div');
      hd.className = 'host-group-hd';
      hd.innerHTML = `<span>${escapeHtml(g)}</span><span class="hg-cnt">${rows.length}</span>`;
      mount.appendChild(hd);
      for (const h of rows) mount.appendChild(renderRow(h));
    }
  } else {
    for (const h of displayList) {
      mount.appendChild(renderRow(h));
    }
  }
  if (frag) nav.appendChild(frag);
  nav.scrollTop = keepTop;
  hostGlide.sync();
  syncHostIndicator();
}

let hostIndObserver = null;
let hostIndObserving = false;

/// 渲染前暂停观察器:重绘产生的大批 childList 变更不应派发二次量测;
/// MutationObserver.disconnect() 会丢弃尚未派发的队列,由渲染末尾单次 syncHostIndicator 接替。
function pauseHostIndicatorObserver() {
  if (hostIndObserver && hostIndObserving) {
    hostIndObserver.disconnect();
    hostIndObserving = false;
  }
}

/// D2 活动主机滑动指示条：量测活动 .host-item 的 offsetTop/offsetHeight 写入 #host-list CSS 变量，
/// 驱动 #host-list::before 沿列表平滑滑移；同时挂轻型观察器覆盖非 renderHosts 的 DOM 激活。
export function syncHostIndicator() {
  const list = $('#host-list');
  if (!list || typeof list.style?.setProperty !== 'function') return;
  if (!hostIndObserver && typeof MutationObserver === 'function') {
    hostIndObserver = new MutationObserver(() => syncHostIndicator());
  }
  if (hostIndObserver && !hostIndObserving) {
    hostIndObserver.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    hostIndObserving = true;
  }
  const active = list.querySelector?.('.host-item.active');
  const h = typeof active?.offsetHeight === 'number' ? active.offsetHeight : 0;
  if (!active || !(h > 0)) {
    list.style.setProperty('--ind-o', '0');
    if (list.dataset) {
      delete list.dataset.ind;
      delete list.dataset.indVisible;
    }
    return;
  }
  const y = (typeof active.offsetTop === 'number' ? active.offsetTop : 0) + 8;
  const barH = Math.max(12, h - 16);
  const wasReady = list.dataset?.ind === 'ready';
  list.style.setProperty('--ind-y', y + 'px');
  list.style.setProperty('--ind-h', barH + 'px');
  list.style.setProperty('--ind-o', '1');
  if (list.dataset) list.dataset.indVisible = 'true';
  if (!wasReady && list.dataset) {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (list.querySelector?.('.host-item.active')) list.dataset.ind = 'ready';
      });
    } else {
      list.dataset.ind = 'ready';
    }
  }
}

/// D3 发射台首屏：按「已连接/连接中 → 常用星标 → 主机列表顺位」挑最多 3 台直达卡；
/// 无主机时渲染清晰引导空态，保持 #welcome 在空库与满库两种状态下都均衡可用。
export function renderWelcomeLaunchpad() {
  const welcome = $('#welcome');
  if (welcome?.classList?.contains('hidden')) return;
  const wrap = $('#welcome-recent');
  if (!wrap) return;
  const countEl = $('#welcome-host-count');
  const all = Array.isArray(state.hosts) ? state.hosts : [];
  if (countEl) countEl.textContent = all.length ? `共 ${all.length} 台` : '';
  wrap.innerHTML = '';
  if (!all.length) {
    const empty = document.createElement('div');
    empty.className = 'launch-empty';
    empty.innerHTML = `<div class="launch-empty-ico">${icon('server', { size: 18 })}</div>`
      + '<div class="launch-empty-body"><b>还没有保存的主机</b><p>点击上方「新建主机」，或从 SSH 配置文件与云账号一键导入。</p></div>';
    wrap.appendChild(empty);
    return;
  }
  const favorites = new Set(uiPrefs().favoriteHostIds);
  const rank = (h) => {
    const st = hostStatus(h.id);
    if (st === 'connected' || st === 'connecting') return 0;
    if (favorites.has(h.id)) return 1;
    return 2;
  };
  const top = [...all]
    .map((h, i) => ({ h, r: rank(h), i }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, 3)
    .map((x) => x.h);
  for (const h of top) {
    const st = hostStatus(h.id);
    const isStar = favorites.has(h.id);
    const port = Number(h.port) === 22 ? '' : `:${h.port}`;
    const user = h.username && h.username !== 'root' ? `${h.username}@` : '';
    const subAddr = `${user}${h.host}${port}`;
    const grp = groupOf(h);
    const reg = regionLabel(h.cloud?.region || '');
    const meta = [subAddr, reg || (grp && grp !== DEFAULT_GROUP ? grp : '')].filter(Boolean).join(' · ');
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'launch-card';
    card.dataset.hostId = h.id;
    card.innerHTML = `
      <span class="lc-icon">${icon(h.protocol === 'rdp' ? 'layout' : h.protocol === 'vnc' ? 'osApple' : 'server', { size: 16 })}</span>
      <span class="lc-body">
        <span class="lc-title-row">
          <span class="lc-title">${escapeHtml(h.name)}</span>
          ${h.protocol === 'rdp' ? '<span class="proto-badge rdp">RDP</span>' : ''}
          ${h.protocol === 'vnc' ? '<span class="proto-badge vnc">VNC</span>' : ''}
          ${isStar ? `<span class="lc-star" aria-hidden="true">${icon('star', { size: 11 })}</span>` : ''}
          ${st !== 'idle' ? `<i class="host-dot ${st}" aria-hidden="true"></i>` : ''}
        </span>
        <span class="lc-sub">${escapeHtml(meta)}</span>
      </span>
      <span class="lc-arrow" aria-hidden="true">${icon('arrowRight', { size: 14 })}</span>`;
    card.addEventListener('click', () => connectHost(h.id, null, { newTab: true }));
    wrap.appendChild(card);
  }
}

const delegatedHostLists = new WeakSet();
const boundMenuButtons = new WeakSet();

function findHostById(id) {
  if (!id || !Array.isArray(state.hosts)) return null;
  return state.hosts.find((h) => h.id === id) || null;
}

function toggleHostFavorite(hostId) {
  const next = new Set(uiPrefs().favoriteHostIds);
  if (next.has(hostId)) next.delete(hostId); else next.add(hostId);
  saveUiPrefs({ favoriteHostIds: [...next] });
  renderHosts();
}

function hostRowMenuItems(h) {
  const addr = hostAddressLabel(h);
  const isStar = new Set(uiPrefs().favoriteHostIds).has(h.id);
  const aiProto = String(h.protocol || 'ssh').toLowerCase();
  const aiIsRemoteDesktop = aiProto === 'rdp' || aiProto === 'vnc';
  const aiDenied = h.aiAccess === 'deny';
  const aiDisabled = aiIsRemoteDesktop || aiDenied;
  const aiReason = aiIsRemoteDesktop
    ? '远程桌面主机不支持 AI 命令执行'
    : (aiDenied ? '该主机已禁止 AI 访问' : undefined);
  const hasSessionNow = () => [...state.sessions.values()].some((s) =>
    s.host && s.host.id === h.id && ['connected', 'connecting'].includes(s.status));
  const cloneThis = async () => {
    try {
      await api('hosts:clone', { id: h.id });
      toast('已克隆主机', 'success');
      refreshHosts();
    } catch (err) {
      toast('克隆失败：' + err.message, 'error');
    }
  };
  const delThis = async () => {
    if (!(await askConfirm(`确定删除主机「${h.name}」吗？此操作不可撤销。`, { title: '删除主机', okText: '删除' }))) return;
    try {
      await api('hosts:delete', { id: h.id });
      toast('已删除', 'success');
      refreshHosts();
    } catch (err) {
      toast('删除失败：' + (err?.message || '未知错误'), 'error');
    }
  };
  return ctxSections([
    [
      {
        label: '编辑主机…',
        icon: 'pencil',
        key: 'E',
        tooltip: '编辑主机连接参数、凭据与分组',
        accent: true,
        keywords: ['edit', 'bj', 'host', '编辑', '修改'],
        run: () => openHostModal(h),
      },
      {
        label: '在新标签中连接',
        icon: 'terminal',
        key: '↵',
        tooltip: '用这台主机新开一个标签',
        keywords: ['connect', 'connect host', 'open', 'lj', 'lianjie'],
        run: () => connectHost(h.id, null, { newTab: true }),
      },
      ...(hasSessionNow() ? [{
        label: '切换到已有标签',
        icon: 'arrowRight',
        tooltip: '跳到这台主机正在运行的会话',
        keywords: ['switch', 'existing session', 'qd', 'qiehuan'],
        run: () => connectHost(h.id, null, { reuseExisting: true }),
      }] : []),
      {
        label: '开启 AI 新会话',
        icon: 'sparkles',
        tooltip: aiReason || '为这台主机新建 AI 对话并自动建立连接',
        disabled: aiDisabled,
        reason: aiReason,
        keywords: ['ai', 'chat', 'new ai', 'assistant', '对话', '新会话', '助手'],
        run: () => hostAiAction?.(h.id, { triggerEl: typeof document !== 'undefined' ? document.activeElement : null }),
      },
    ],
    [
      {
        label: isStar ? '取消常用' : '设为常用',
        icon: 'star',
        tooltip: isStar ? '从常用分组移除' : '固定到常用分组',
        keywords: ['star', 'favorite', 'cy', 'changyong'],
        run: () => toggleHostFavorite(h.id),
      },
    ],
    [
      {
        label: '克隆主机',
        icon: 'copyPlus',
        tooltip: '复制一份连接配置,改个名字就能新建',
        keywords: ['clone', 'copy', 'kl', 'kelong'],
        run: () => cloneThis(),
      },
      {
        label: '复制主机地址',
        icon: 'clipboard',
        tooltip: '复制 username@host:port',
        keywords: ['copy address', 'dz', 'dizhi'],
        run: () => {
          copyText(addr).then((ok) => toast(ok ? '已复制' : '复制失败', ok ? 'success' : 'error'));
        },
      },
    ],
    [
      {
        label: '删除主机',
        icon: 'trash',
        danger: true,
        tooltip: '删除这台主机及其凭据,不可撤销',
        keywords: ['delete', 'remove', 'sc', 'shanchu'],
        run: () => delThis(),
      },
    ],
  ]);
}

/// #host-list 根容器单层事件委托：替代每行 6 个独立闭包监听，百台主机零闭包风暴（F-003）。
function ensureHostListDelegation(nav) {
  if (!nav || delegatedHostLists.has(nav)) return;
  delegatedHostLists.add(nav);
  const ensureMenuBound = (btn, hostId) => {
    if (!btn || boundMenuButtons.has(btn)) return;
    boundMenuButtons.add(btn);
    bindMenuButton(btn, () => {
      const h = findHostById(hostId);
      return h ? hostRowMenuItems(h) : [];
    }, { label: '主机操作', stopPropagation: true });
  };
  // 首次 mousedown / 键盘(ArrowDown/Enter/Space) 落到 .hi-menu 时在捕获阶段惰性绑定 bindMenuButton，
  // 保证原始事件直接进入目标阶段共用菜单逻辑，既省闭包又不丢首次键盘开菜单能力（F-003）。
  nav.addEventListener('mousedown', (e) => {
    const menuBtn = e.target?.closest?.('.hi-menu');
    if (!menuBtn) return;
    const item = menuBtn.closest?.('.host-item[data-id]');
    if (item) ensureMenuBound(menuBtn, item.dataset.id);
  }, true);
  nav.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'Enter' && e.key !== ' ') return;
    const menuBtn = e.target?.closest?.('.hi-menu');
    if (!menuBtn) return;
    const item = menuBtn.closest?.('.host-item[data-id]');
    if (item) ensureMenuBound(menuBtn, item.dataset.id);
  }, true);
  nav.addEventListener('click', (e) => {
    const menuBtn = e.target?.closest?.('.hi-menu');
    if (menuBtn) {
      const item = menuBtn.closest?.('.host-item[data-id]');
      if (item && !boundMenuButtons.has(menuBtn)) {
        ensureMenuBound(menuBtn, item.dataset.id);
        menuBtn.click();
      }
      e.stopPropagation();
      return;
    }
    const starBtn = e.target?.closest?.('.host-star');
    if (starBtn) {
      e.stopPropagation();
      const item = starBtn.closest?.('.host-item[data-id]');
      if (item?.dataset?.id) toggleHostFavorite(item.dataset.id);
      return;
    }
    const item = e.target?.closest?.('.host-item[data-id]');
    if (!item?.dataset?.id) return;
    connectHost(item.dataset.id, null, { newTab: true });
  });
  nav.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const item = e.target?.closest?.('.host-item[data-id]');
    if (!item?.dataset?.id) return;
    e.preventDefault();
    connectHost(item.dataset.id, null, { newTab: true });
  });
  nav.addEventListener('contextmenu', (e) => {
    const item = e.target?.closest?.('.host-item[data-id]');
    if (!item?.dataset?.id) return;
    const h = findHostById(item.dataset.id);
    if (!h) return;
    e.preventDefault();
    e.stopPropagation();
    showCtxMenu(e.clientX, e.clientY, hostRowMenuItems(h));
  });
  nav.addEventListener('keydown', (e) => {
    if (e.key !== 'e' && e.key !== 'E') return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    const t = e.target;
    if (t && t.isContentEditable) return;
    if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '')) return;
    if (hasOpenModal() || document.querySelector('#ctx-menu:not(.hidden)')) return;
    const item = t?.closest?.('.host-item[data-id]');
    if (!item?.dataset?.id) return;
    const h = findHostById(item.dataset.id);
    if (!h) return;
    e.preventDefault();
    openHostModal(h);
  });
}

/// 轻量原地状态同步（F-003）：会话连接/断开/切换时只更新已有 .host-item 的状态点与 .active，
/// 零 DOM 销毁重建、O(S) 构建状态映射，欢迎页仅在可见时补刷。
export function patchHostStatuses() {
  renderRailStatus();
  const nav = $('#host-list');
  if (nav && typeof nav.querySelectorAll === 'function') {
    const rows = nav.querySelectorAll('.host-item[data-id]');
    if (rows.length > 0) {
      const { statusByHost, activeHostId } = buildHostStatusMap();
      pauseHostIndicatorObserver();
      for (const row of rows) {
        const hid = row.dataset?.id;
        if (!hid) continue;
        const st = statusByHost.get(hid) || 'idle';
        const dot = row.querySelector?.('.host-dot');
        const nextDotCls = `host-dot ${st}`;
        if (dot && dot.className !== nextDotCls) dot.className = nextDotCls;
        row.classList?.toggle('active', activeHostId === hid);
      }
      syncHostIndicator();
    }
  }
  const welcome = $('#welcome');
  if (!welcome || !welcome.classList?.contains?.('hidden')) {
    renderWelcomeLaunchpad();
  }
}

/// 会话状态变化时原地刷新行状态点与窄条胶囊（不整表重建 DOM）。连接/断开/重连会连续触发，节流 120ms。
if (typeof window !== 'undefined') {
  let sessionStatusTimer = null;
  window.addEventListener('nb:session-status', () => {
    clearTimeout(sessionStatusTimer);
    sessionStatusTimer = setTimeout(() => {
      try { patchHostStatuses(); } catch { /* 启动早期 DOM 尚未就绪 */ }
    }, 120);
  });
}

// refreshHosts 经注入回调重绘侧栏,避免 refresh ↔ sidebar 循环依赖。
setHostListRenderer(renderHosts);
