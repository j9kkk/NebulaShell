// 主机列表、主机编辑弹窗、指纹管理
import { $, PROVIDER_LABEL, api, askConfirm, bindMenuButton, closeModal, copyText, hasOpenModal, openModal, showCtxMenu, state, toast } from './core.js';
import { closeOverlay, openOverlay } from './overlay-manager.js';
import { icon } from '../shared/icons.js';
import { ctxSections } from '../shared/menu-spec.js';
import { connectHost, rankPickerHosts, refreshPickers } from './terminal.js';

/// 「⭐ 常用」虚拟分组的规范名。星标归属只由 settings.ui.favoriteHostIds 表达,
/// 这个名字**不能**成为 h.group 的值 —— 否则它会同时是虚拟分组和真实分组,
/// 列表里出现两个同名目录(实施首日真实发生过的 bug)。
export const STAR_NOTE = '⭐ 常用';

/// h.group 为空且非云主机时的兜底分组名。导出常量供主机库等处引用,
/// 避免各处硬编码中文字面量。
export const DEFAULT_GROUP = '我的主机';

export function groupOf(h) {
  return h.group || (h.cloud ? PROVIDER_LABEL[h.cloud.provider] || h.cloud.provider : '') || DEFAULT_GROUP;
}

/// 主机地址显示:VNC 密码模式等无名主机(空用户名)不显示前导 `@`。
export function hostAddressLabel(h) {
  const host = String(h?.host ?? '');
  const port = h?.port ?? '';
  return h?.username ? `${h.username}@${host}:${port}` : `${host}:${port}`;
}

/// 界面偏好(收藏/折叠/密度)存在 settings.ui。读写都经这里,前端各处不必判空。
export function uiPrefs() {
  const ui = state.settings?.ui;
  return {
    favoriteHostIds: Array.isArray(ui?.favoriteHostIds) ? ui.favoriteHostIds : [],
    collapsedGroups: Array.isArray(ui?.collapsedGroups) ? ui.collapsedGroups : [],
    customGroups: Array.isArray(ui?.customGroups) ? ui.customGroups : [],
    // 分组目录的显示次序(用户拖拽的结果)。不存在 = 按创建/出现次序。
    groupOrder: Array.isArray(ui?.groupOrder) ? ui.groupOrder : [],
    hostDensity: ui?.hostDensity === 'compact' ? 'compact' : 'comfortable',
  };
}

/// 按用户拖拽过的次序排分组名;没记录过的分组保持传入的相对次序排在后面
/// (Array#sort 稳定,同 rank 不重排)。默认「我的主机」的兜底位置由调用方决定。
export function sortGroupsByPref(names, order = uiPrefs().groupOrder) {
  if (!order.length || !names.length) return [...names];
  const rank = (g) => {
    const i = order.indexOf(g);
    return i === -1 ? order.length : i;
  };
  return [...names].sort((a, b) => rank(a) - rank(b));
}

/// 写界面偏好:乐观更新本地 state,去抖后落盘(切换密度/折叠会连续触发,
/// 每次全量写配置没有意义)。失败只提示,不回滚 —— 这些是纯视图状态。
let uiSaveTimer = null;
export function saveUiPrefs(patch) {
  state.settings = state.settings || {};
  state.settings.ui = { ...uiPrefs(), ...patch };
  clearTimeout(uiSaveTimer);
  uiSaveTimer = setTimeout(() => {
    api('settings:save', { ui: uiPrefs() }).catch((e) => {
      toast('保存界面偏好失败:' + e.message, 'error');
    });
  }, 400);
}

/// 分组名是否是「云厂商自动归类」:不在自建分组里、有成员,且所有成员都是
/// 未显式指定 h.group 的云主机(按导入来源 provider 标签兜底归组)。
/// 不能硬编码厂商名 —— 用户可以自建名为「阿里云」的真实分组。
export function isCloudGroup(name, hosts, customGroups = []) {
  if (customGroups.includes(name)) return false;
  const members = hosts.filter((h) => groupOf(h) === name);
  if (!members.length) return false;
  return members.every((h) => !h.group && h.cloud);
}

/// 检索语法:`#标签` / `@分组` 与普通关键词可混用。
/// 返回 { hosts, filtered } —— 有查询时走命令面板同一套模糊排序。
export function filterHosts(query, hosts) {
  const raw = String(query || '').trim();
  if (!raw) return { hosts, filtered: false };
  const tags = [];
  const groups = [];
  const words = [];
  for (const token of raw.split(/\s+/)) {
    if (token.startsWith('#') && token.length > 1) tags.push(token.slice(1).toLowerCase());
    else if (token.startsWith('@') && token.length > 1) groups.push(token.slice(1).toLowerCase());
    else if (token) words.push(token);
  }
  let out = hosts;
  if (tags.length) {
    out = out.filter((h) =>
      tags.every((t) => (h.tags || []).some((x) => String(x).toLowerCase().includes(t))));
  }
  if (groups.length) {
    out = out.filter((h) => groups.every((g) => groupOf(h).toLowerCase().includes(g)));
  }
  if (!words.length) return { hosts: out, filtered: true };
  // 关键词交给已有的模糊排序(palette-match),与空窗格选择器同一套打分
  const ranked = rankPickerHosts(words.join(' '), out);
  return { hosts: ranked.hosts, filtered: true };
}

export async function refreshHosts() {
  state.hosts = await api('hosts:list');
  await healStarGroup();
  renderHosts();
  // 主机库弹窗、收藏计数等订阅这一个事件,避免各处各自轮询
  document.dispatchEvent(new Event('nebula:hosts-changed'));
}

/// 数据自愈:把 h.group === STAR_NOTE 的主机摘出错误分组。
/// 「常用」是星标标记(favoriteHostIds),不是目录 —— 早期版本允许把它作为
/// 拖拽落点,写入了这个非法值,导致列表出现两个同名「常用」目录。
let healedStarGroup = false;
async function healStarGroup() {
  const bad = state.hosts.filter((h) => h.group === STAR_NOTE);
  if (!bad.length || healedStarGroup) return;
  healedStarGroup = true;
  try {
    await api('hosts:bulkUpdate', { ids: bad.map((h) => h.id), patch: { group: '' } });
    state.hosts = await api('hosts:list');
    toast('已修复主机的错误分组:「常用」是星标标记,不是目录', 'warn');
  } catch { /* 修正失败不阻塞列表;下次启动再试 */ }
}

let activeSidebarGroup = '';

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

/// 单台主机的连接状态：connected > connecting > error > idle。
/// 同一台主机可能开着多个标签，取最高优先级；状态点只表达“有没有在连”。
function hostStatus(hostId) {
  let st = 'idle';
  for (const s of state.sessions.values()) {
    if (!s.host || s.host.id !== hostId) continue;
    if (s.status === 'connected') return 'connected';
    if (s.status === 'connecting') st = 'connecting';
    else if (st !== 'connecting') st = 'error';
  }
  return st;
}

/// 窄条的会话状态胶囊：活动会话数（connected + connecting）+ 最高状态色。
/// 0 个活动会话时整个隐藏，不占位。
export function renderRailStatus() {
  const hostBtn = document.getElementById('rail-hosts');
  if (hostBtn) {
    const hostTip = document.getElementById('rail-hosts-tip');
    if (hostTip) hostTip.dataset.tip = `主机列表 · ${state.hosts.length} 台`;
    hostBtn.setAttribute('aria-label', `主机列表（${state.hosts.length} 台）`);
  }
  const btn = document.getElementById('rail-session-status');
  if (!btn) return;
  let active = 0;
  let connected = false;
  for (const s of state.sessions.values()) {
    if (s.status === 'connected') { active += 1; connected = true; }
    else if (s.status === 'connecting') active += 1;
  }
  btn.hidden = active === 0;
  const tip = document.getElementById('rail-session-tip');
  if (tip) tip.hidden = active === 0;
  // 没有活动会话时连分隔线一起收起：否则分隔线下面会挂一条没有下文的状态
  const sep = document.getElementById('rail-sep');
  if (sep) sep.hidden = active === 0;
  if (!active) return;
  const dot = btn.querySelector('.dot');
  if (dot) dot.className = 'dot' + (connected ? '' : ' connecting');
  const count = btn.querySelector('#rail-session-count');
  // 窄条只有 28px，三位数会溢出；超出 99 用 99+，完整数量由 tooltip 兜底
  if (count) count.textContent = active > 99 ? '99+' : String(active);
  const label = `${active} 个活动会话`;
  btn.setAttribute('aria-label', label);
  if (tip) tip.dataset.tip = label;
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
    stripObserver = new ResizeObserver(() => { $('#host-group-strip')?._nbStripUpdate?.(); });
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
    const fav = new Set(prefs.favoriteHostIds);
    const custom = Array.isArray(prefs.customGroups) ? prefs.customGroups : [];
    const groupSet = new Set(custom);
    for (const h of state.hosts || []) groupSet.add(groupOf(h));
    // 与主机库左栏同一份次序(用户在库里拖出来的顺序)
    const allGroupNames = sortGroupsByPref([...groupSet].filter(Boolean));
    // 当前侧栏分组可能已被重命名/删除,不在渲染出的分组条里了 → 回到「全部」
    if (activeSidebarGroup && activeSidebarGroup !== STAR_NOTE && !allGroupNames.includes(activeSidebarGroup)) {
      activeSidebarGroup = '';
    }

    const chips = [
      { name: '', label: '全部', count: (state.hosts || []).length },
      { name: STAR_NOTE, label: '常用', count: (state.hosts || []).filter((h) => fav.has(h.id)).length, fav: true },
      ...allGroupNames.map((g) => ({
        name: g,
        label: g,
        count: (state.hosts || []).filter((h) => groupOf(h) === g).length,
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
    return;
  }

  const renderRow = (h) => {
    const item = document.createElement('div');
    const st = hostStatus(h.id);
    const isStar = favorites.has(h.id);
    item.className = 'host-item'
      + (isActiveHost(h.id) ? ' active' : '')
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
        <button class="hi-menu" type="button" title="主机操作" aria-label="主机操作">${icon('dots')}</button>
        <button class="host-star${isStar ? ' on' : ''}" type="button"
          title="${isStar ? '取消常用' : '设为常用'}" aria-label="${isStar ? '取消常用' : '设为常用'}"
          aria-pressed="${isStar}">${icon('star')}</button>
      </div>`;
    item.title = regionCode ? `${addr}  ·  ${regionCode}` : addr;
    // 点击或中键:直接在新标签中连接(若当前停留于空白单窗格标签则就地复用)。
    item.addEventListener('click', () => {
      connectHost(h.id, null, { newTab: true });
    });
    item.addEventListener('auxclick', (e) => {
      if (e.button === 1) { e.preventDefault(); connectHost(h.id, null, { newTab: true }); }
    });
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
      await api('hosts:delete', { id: h.id });
      toast('已删除', 'success');
      refreshHosts();
    };
    const starThis = (e) => {
      e.stopPropagation();
      const next = new Set(uiPrefs().favoriteHostIds);
      if (next.has(h.id)) next.delete(h.id); else next.add(h.id);
      saveUiPrefs({ favoriteHostIds: [...next] });
      renderHosts();
    };
    // 行尾「⋯」与右键菜单共用同一份动作,避免两处文案漂移。
    // 分组按全应用统一 5 组序(空组省略):① 常用编辑 → ② 视图/收藏 → ④ 复制/移动 → ⑤ 危险。
    // 「编辑主机…」固定第 1 位:找编辑是最高频的右键意图,图标/键位提示/tooltip 一并给出。
    // 会话态每次开菜单时现算:菜单打开期间状态可能已变(刚连上/刚断开)
    const hasSessionNow = () => [...state.sessions.values()].some((s) =>
      s.host && s.host.id === h.id && ['connected', 'connecting'].includes(s.status));
    const menuFor = () => ctxSections([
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
      ],
      [
        {
          label: isStar ? '取消常用' : '设为常用',
          icon: 'star',
          tooltip: isStar ? '从常用分组移除' : '固定到常用分组',
          keywords: ['star', 'favorite', 'cy', 'changyong'],
          run: () => starThis({ stopPropagation() {} }),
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
    bindMenuButton(item.querySelector('.hi-menu'), menuFor, { label: '主机操作', stopPropagation: true });
    item.querySelector('.host-star').addEventListener('click', starThis);
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation(); // 别让窗口级处理器(终端菜单)再插一手
      showCtxMenu(e.clientX, e.clientY, menuFor());
    });
    // 聚焦主机行按 E 直开编辑弹窗:行本身可 focus,按键只在这一行上生效,
    // 输入框/文本域/contenteditable 里打字、弹窗或菜单打开时一律不接管。
    item.tabIndex = 0;
    item.addEventListener('keydown', (e) => {
      if (e.key !== 'e' && e.key !== 'E') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      // 行内的输入框/文本域/下拉/可编辑区里打字优先,绝不抢 E 键
      const t = e.target;
      if (t && t.isContentEditable) return;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '')) return;
      if (hasOpenModal() || document.querySelector('#ctx-menu:not(.hidden)')) return;
      e.preventDefault();
      openHostModal(h);
    });
    return item;
  };

  // E8 融合分组视图：「全部」未过滤且存在 2+ 分组时，按分组渲染轻量小标题，
  // 活动主机滑动指示条（#host-list::before）跨组连续滑移。
  const showGroupHeaders = !filtered && !activeSidebarGroup;
  const distinctGroups = showGroupHeaders ? new Set(displayList.map((h) => groupOf(h))) : null;
  if (showGroupHeaders && distinctGroups.size >= 2) {
    const buckets = new Map();
    for (const h of displayList) {
      const g = groupOf(h);
      if (!buckets.has(g)) buckets.set(g, []);
      buckets.get(g).push(h);
    }
    const ordered = sortGroupsByPref([...buckets.keys()], uiPrefs().groupOrder);
    for (const g of ordered) {
      const rows = buckets.get(g);
      const hd = document.createElement('div');
      hd.className = 'host-group-hd';
      hd.innerHTML = `<span>${escapeHtml(g)}</span><span class="hg-cnt">${rows.length}</span>`;
      nav.appendChild(hd);
      for (const h of rows) nav.appendChild(renderRow(h));
    }
  } else {
    for (const h of displayList) {
      nav.appendChild(renderRow(h));
    }
  }
  nav.scrollTop = keepTop;
  syncHostIndicator();
}

let hostIndObserver = null;
/// D2 活动主机滑动指示条：量测活动 .host-item 的 offsetTop/offsetHeight 写入 #host-list CSS 变量，
/// 驱动 #host-list::before 沿列表平滑滑移；同时挂轻型观察器覆盖非 renderHosts 的 DOM 激活。
export function syncHostIndicator() {
  const list = $('#host-list');
  if (!list || typeof list.style?.setProperty !== 'function') return;
  if (!hostIndObserver && typeof MutationObserver === 'function') {
    hostIndObserver = new MutationObserver(() => syncHostIndicator());
    hostIndObserver.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  }
  const active = list.querySelector?.('.host-item.active');
  const h = typeof active?.offsetHeight === 'number' ? active.offsetHeight : 0;
  if (!active || !(h > 0)) {
    list.style.setProperty('--ind-o', '0');
    if (list.dataset) delete list.dataset.ind;
    return;
  }
  const y = (typeof active.offsetTop === 'number' ? active.offsetTop : 0) + 8;
  const barH = Math.max(12, h - 16);
  const wasReady = list.dataset?.ind === 'ready';
  list.style.setProperty('--ind-y', y + 'px');
  list.style.setProperty('--ind-h', barH + 'px');
  list.style.setProperty('--ind-o', '1');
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

export function isActiveHost(hostId) {
  for (const s of state.sessions.values()) {
    if (s.host.id === hostId && s.sessionId === state.activeId) return true;
  }
  return false;
}

/// 会话状态变化时刷新行状态点与窄条胶囊。连接/断开/重连会连续触发，
/// 节流 120ms；renderHosts 内部会同时更新 #rail-session-status。
if (typeof window !== 'undefined') {
  let sessionStatusTimer = null;
  window.addEventListener('nb:session-status', () => {
    clearTimeout(sessionStatusTimer);
    sessionStatusTimer = setTimeout(() => {
      try { renderHosts(); } catch { /* 启动早期 DOM 尚未就绪 */ }
    }, 120);
  });
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------------- 主机编辑弹窗 ---------------- */

export const MASKED_SECRET = '••••••••';
export function secretMask(len = 8) {
  return '•'.repeat(Math.max(1, len || 8));
}

let hostSecretState = {
  password: { has: false, len: 0, mask: '', plain: null, revealed: false },
  passphrase: { has: false, len: 0, mask: '', plain: null, revealed: false },
  clearPrivateKey: false,
};

let currentJumpIds = [];
let currentHostTags = [];

/// 协议是主机的第一等属性:弹窗顶部三张协议卡是唯一切换点(R1),
/// 协议决定端口/用户名默认值,并折叠只对某个协议有意义的表单行。
export const HOST_PROTOCOLS = {
  ssh: { port: '22', user: 'root' },
  rdp: { port: '3389', user: 'Administrator' },
  vnc: { port: '5900', user: 'macos' },
};

export function normalizeProtocol(val) {
  return Object.prototype.hasOwnProperty.call(HOST_PROTOCOLS, val) ? val : 'ssh';
}

export function syncProtocolCards(val) {
  const current = normalizeProtocol(val || $('#host-protocol')?.value);
  const cards = $('#host-protocol-cards');
  if (cards) {
    cards.querySelectorAll('.proto-card').forEach((card) => {
      const isAct = card.dataset.proto === current;
      card.classList.toggle('active', isAct);
      card.setAttribute?.('aria-checked', String(isAct));
      // roving tabindex:Tab 只停在选中卡,方向键在组内移动焦点
      card.setAttribute?.('tabindex', isAct ? '0' : '-1');
    });
  }
  const sel = $('#host-protocol');
  if (sel) sel.value = current;
}

export function toggleProtocolRows() {
  const protocol = normalizeProtocol($('#host-protocol')?.value);
  const isSsh = protocol === 'ssh';
  const isRdp = protocol === 'rdp';
  const isVnc = protocol === 'vnc';
  // 认证方式(私钥)、连接后执行、会话录制、AI 访问只对 SSH 成立
  for (const id of ['row-auth', 'row-initcmd', 'row-sessionlog', 'row-aiaccess']) {
    $('#' + id)?.classList.toggle('hidden', !isSsh);
  }
  // 密码/私钥两行仍按认证方式分流,不能在 SSH 下把两行同时放开
  toggleAuthRows();
  // 域、帧率、显示与体验只对 RDP 有意义
  $('#row-domain')?.classList.toggle('hidden', !isRdp);
  $('#row-frame-rate')?.classList.toggle('hidden', !isRdp);
  $('#rdp-advanced')?.classList.toggle('hidden', !isRdp);
  // VNC 区块(认证方式 / 屏幕共享),后端已接入 vnc:connect 等 IPC
  const vncPasswordMode = isVnc && ($('#vnc-auth')?.value || 'ard') === 'vnc-password';
  $('#row-vnc-auth')?.classList.toggle('hidden', !isVnc);
  $('#vnc-advanced')?.classList.toggle('hidden', !isVnc);
  // 直连没有传输层加密:提示条只在 VNC 且未开 SSH 隧道时显示,开了隧道就没有这条安全提醒
  $('#row-vnc-notice')?.classList.toggle('hidden', !isVnc || !!$('#vnc-ssh-tunnel')?.checked);
  // VNC 走「VNC 密码」时用户名无意义,收起整行
  $('#row-username')?.classList.toggle('hidden', vncPasswordMode);
  // 密码字段是同一个输入框,标签与占位符随协议/VNC 模式同步语义
  const lblPassword = $('#lbl-password');
  const pwInput = $('#host-password');
  if (lblPassword && pwInput) {
    if (vncPasswordMode) {
      lblPassword.textContent = 'VNC 密码';
      pwInput.placeholder = '填写屏幕共享 VNC 密码';
    } else if (isVnc) {
      lblPassword.textContent = '账号密码';
      pwInput.placeholder = 'macOS 登录账号密码';
    } else {
      lblPassword.textContent = '密码';
      pwInput.placeholder = '密码（留空可连接时询问）';
    }
  }
  syncProtocolCards(protocol);
}

export function setHostProtocol(val) {
  const sel = $('#host-protocol');
  if (!sel) return;
  const prev = normalizeProtocol(sel.value);
  const next = normalizeProtocol(val);
  sel.value = next;
  if (prev !== next) {
    // 端口/用户名只在用户没改过上一协议的默认值时跟着换,不覆盖手填内容
    const port = $('#host-port');
    if (port && (port.value === '' || port.value === HOST_PROTOCOLS[prev].port)) {
      port.value = HOST_PROTOCOLS[next].port;
    }
    const user = $('#host-username');
    if (user && (user.value === '' || user.value === HOST_PROTOCOLS[prev].user)) {
      user.value = HOST_PROTOCOLS[next].user;
    }
  }
  toggleProtocolRows();
  syncHostAccordionBadges();
}

/// VNC 认证方式(ARD / VNC 密码):ARD 需要 macOS 账号密码,VNC 密码模式隐藏用户名行
export function setVncAuthMode(val) {
  const next = val === 'vnc-password' ? 'vnc-password' : 'ard';
  const sel = $('#vnc-auth');
  if (sel) sel.value = next;
  const slider = $('#vnc-auth-slider');
  if (slider) {
    slider.dataset.value = next;
    slider.querySelectorAll('.segmented-item').forEach((btn) => {
      const isAct = btn.dataset.value === next;
      btn.classList.toggle('active', isAct);
      btn.setAttribute?.('aria-checked', String(isAct));
    });
  }
  toggleProtocolRows();
  syncHostAccordionBadges();
  // 切换认证方式后旧的 ARD 64 字节报错立刻作废,不让残留红字挂在隐藏/已改的行上
  clearHostFormErrors();
}

export function syncAuthSliderUI(val) {
  const slider = $('#host-auth-slider');
  if (!slider) return;
  const current = val || $('#host-auth')?.value || 'password';
  slider.dataset.value = current;
  slider.querySelectorAll('.segmented-item').forEach((btn) => {
    const isAct = btn.dataset.value === current;
    btn.classList.toggle('active', isAct);
    btn.setAttribute?.('aria-checked', String(isAct));
  });
}

export function setHostAuthMode(val) {
  const sel = $('#host-auth');
  if (sel) {
    sel.value = val;
    if (typeof Event !== 'undefined' && typeof sel.dispatchEvent === 'function') {
      sel.dispatchEvent(new Event('change'));
    } else {
      syncAuthSliderUI(val);
      toggleAuthRows();
    }
  } else {
    syncAuthSliderUI(val);
    toggleAuthRows();
  }
}

export function getAllHostTags() {
  const set = new Set();
  for (const h of state.hosts || []) {
    for (const t of h.tags || []) {
      if (t && typeof t === 'string' && t.trim()) set.add(t.trim());
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

export function renderHostTagChips() {
  const listEl = $('#host-tags-list');
  const inputEl = $('#host-tag-input');
  const hiddenInput = $('#host-tags');
  if (!listEl) return;
  listEl.innerHTML = '';

  currentHostTags.forEach((tag) => {
    const chip = document.createElement('span');
    chip.className = 'tag-chip';
    chip.dataset.tag = tag;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'tag-chip-name';
    nameSpan.textContent = tag;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'tag-chip-remove';
    delBtn.title = `移除标签 ${tag}`;
    delBtn.setAttribute?.('aria-label', `移除标签 ${tag}`);
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeHostTag(tag);
    });

    chip.appendChild(nameSpan);
    chip.appendChild(delBtn);
    listEl.appendChild(chip);
  });

  if (hiddenInput) {
    hiddenInput.value = currentHostTags.join(', ');
  }
  if (inputEl) {
    inputEl.placeholder = currentHostTags.length > 0 ? '继续输入…' : '输入标签按回车，或下拉选择…';
  }
  syncHostAccordionBadges();
}

export function addHostTag(rawTag) {
  if (!rawTag) return;
  const tag = String(rawTag).trim().replace(/^,+|,+$/g, '');
  if (!tag) return;
  if (!currentHostTags.includes(tag)) {
    currentHostTags.push(tag);
    renderHostTagChips();
  }
}

export function removeHostTag(tag) {
  currentHostTags = currentHostTags.filter((t) => t !== tag);
  renderHostTagChips();
  renderTagMenu($('#host-tag-input')?.value || '');
}

export function renderTagMenu(query = '') {
  const menu = $('#host-tags-menu');
  if (!menu) return;
  const kw = (query || '').trim().toLowerCase();
  const allTags = getAllHostTags();
  const filtered = allTags.filter((t) => !kw || t.toLowerCase().includes(kw));

  menu.innerHTML = '';
  if (filtered.length === 0 && !kw) {
    const empty = document.createElement('div');
    empty.className = 'tag-menu-empty';
    empty.textContent = '暂无历史标签，可输入新标签按回车创建';
    menu.appendChild(empty);
  } else {
    for (const t of filtered) {
      const isSelected = currentHostTags.includes(t);
      const item = document.createElement('div');
      item.className = 'tag-menu-item' + (isSelected ? ' selected' : '');
      item.dataset.tag = t;
      item.innerHTML = `<span>${escapeHtml(t)}</span>${isSelected ? '<span class="tag-check">✓</span>' : ''}`;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isSelected) {
          removeHostTag(t);
        } else {
          addHostTag(t);
        }
        const inp = $('#host-tag-input');
        if (inp) {
          inp.value = '';
          inp.focus();
        }
        renderTagMenu('');
      });
      menu.appendChild(item);
    }
    if (kw && !allTags.some((t) => t.toLowerCase() === kw) && !currentHostTags.some((t) => t.toLowerCase() === kw)) {
      const addRow = document.createElement('div');
      addRow.className = 'tag-menu-add-new';
      addRow.textContent = `按回车新增标签 "${query.trim()}"`;
      addRow.addEventListener('click', (e) => {
        e.stopPropagation();
        addHostTag(query);
        const inp = $('#host-tag-input');
        if (inp) {
          inp.value = '';
          inp.focus();
        }
        renderTagMenu('');
      });
      menu.appendChild(addRow);
    }
  }
}

export function toggleTagMenu(open) {
  const menu = $('#host-tags-menu');
  if (!menu) return;
  const shouldOpen = open !== undefined ? open : menu.classList.contains('hidden');
  if (!shouldOpen) {
    menu.classList.add('hidden');
    closeOverlay('host-tags-menu');
    return;
  }
  const currentQuery = $('#host-tag-input')?.value || '';
  renderTagMenu(currentQuery);
  menu.classList.remove('hidden');
  openOverlay({
    id: 'host-tags-menu',
    kind: 'modal-sub',
    group: 'modal-sub',
    el: menu,
    triggers: () => [$('#host-tags-box')].filter(Boolean),
    closeOnResize: false,
    close: ({ focusTrigger } = {}) => {
      menu.classList.add('hidden');
      if (focusTrigger) $('#host-tag-input')?.focus?.();
    },
  });
}

export function updateSessionLogHint() {
  const sel = $('#host-sessionlog');
  const hint = $('#host-sessionlog-hint');
  if (!sel || !hint) return;
  if (sel.value === 'default') {
    const auto = !!state.settings?.sessionLog?.auto;
    hint.textContent = `当前全局：${auto ? '已开启自动录制' : '未开启自动录制'}`;
  } else {
    hint.textContent = '';
  }
}

export async function toggleHostSecret(field) {
  const st = hostSecretState[field];
  if (!st) return;
  const input = $(`#host-${field}`);
  const btn = $(`#btn-reveal-host-${field}`);
  const hostId = $('#host-id').value;
  if (!st.revealed) {
    if (st.has && st.plain === null && (input.value === st.mask || input.value === MASKED_SECRET) && hostId) {
      try {
        const res = await api('hosts:revealSecret', { id: hostId, field });
        st.plain = res?.value || '';
        st.len = st.plain.length;
        st.mask = secretMask(st.len);
        input.value = st.plain;
      } catch (e) {
        toast('获取明文失败：' + e.message, 'error');
        return;
      }
    }
    input.type = 'text';
    st.revealed = true;
    if (btn) {
      btn.title = '隐藏' + (field === 'password' ? '密码' : '口令');
      btn.innerHTML = icon('eye');
    }
  } else {
    input.type = 'password';
    st.revealed = false;
    if (btn) {
      btn.title = '显示' + (field === 'password' ? '密码' : '口令');
      btn.innerHTML = icon('eyeOff');
    }
  }
}

export function onHostSecretInput(field) {
  const input = $(`#host-${field}`);
  const btn = $(`#btn-reveal-host-${field}`);
  if (!input) return;
  const val = input.value;
  const st = hostSecretState[field];
  if (btn) btn.classList.toggle('hidden', val.length === 0);
  if (val.length === 0 && st && st.revealed) {
    input.type = 'password';
    st.revealed = false;
    if (btn) {
      btn.title = '显示' + (field === 'password' ? '密码' : '口令');
      btn.innerHTML = icon('eyeOff');
    }
  }
}

export function clearHostPrivateKey() {
  state.pickedKey = null;
  hostSecretState.clearPrivateKey = true;
  $('#key-path').textContent = '未选择';
  $('#btn-clear-key')?.classList.add('hidden');
}

export function renderJumpChips() {
  const listEl = $('#host-jump-list');
  const emptyEl = $('#host-jump-placeholder');
  const hiddenSel = $('#host-jump');
  if (!listEl) return;
  listEl.innerHTML = '';
  if (hiddenSel) hiddenSel.innerHTML = '';

  if (currentJumpIds.length === 0) {
    if (emptyEl) emptyEl.classList.remove('hidden');
    // 删空最后一条跳板机也要重算徽标,否则「已配 N 项」会永久滞留
    syncHostAccordionBadges();
    return;
  }
  if (emptyEl) emptyEl.classList.add('hidden');

  currentJumpIds.forEach((id, idx) => {
    const h = state.hosts.find((x) => x.id === id);
    const name = h ? `${h.name || h.host}` : id;

    if (idx > 0) {
      const arrow = document.createElement('span');
      arrow.className = 'jump-arrow';
      arrow.textContent = '→';
      listEl.appendChild(arrow);
    }

    const chip = document.createElement('span');
    chip.className = 'jump-chip';
    chip.dataset.id = id;
    chip.title = `${name}${h ? ` (${h.host})` : ''} - 跳板第 ${idx + 1} 级`;

    const num = document.createElement('span');
    num.className = 'jump-chip-index';
    num.textContent = String(idx + 1);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'jump-chip-name';
    nameSpan.textContent = name;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'jump-chip-remove';
    delBtn.title = '移除此跳板';
    delBtn.setAttribute('aria-label', `移除跳板 ${name}`);
    delBtn.innerHTML = icon('x');
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      currentJumpIds = currentJumpIds.filter((x) => x !== id);
      renderJumpChips();
    });

    chip.appendChild(num);
    chip.appendChild(nameSpan);
    chip.appendChild(delBtn);
    listEl.appendChild(chip);

    if (hiddenSel) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.selected = true;
      hiddenSel.appendChild(opt);
    }
  });
  syncHostAccordionBadges();
}

export function toggleJumpMenu(open) {
  const menu = $('#host-jump-menu');
  if (!menu) return;
  const shouldOpen = open !== undefined ? open : menu.classList.contains('hidden');
  if (!shouldOpen) {
    menu.classList.add('hidden');
    closeOverlay('host-jump-menu');
    return;
  }
  const hostId = $('#host-id').value;
  const candidates = state.hosts.filter((h) => (!hostId || h.id !== hostId) && !currentJumpIds.includes(h.id));
  menu.innerHTML = '';
  if (!candidates.length) {
    const empty = document.createElement('div');
    empty.className = 'jump-menu-empty';
    empty.textContent = state.hosts.length <= 1 ? '暂无可用的其他主机作为跳板' : '所有其他主机已在跳板链中';
    menu.appendChild(empty);
  } else {
    for (const h of candidates) {
      const item = document.createElement('div');
      item.className = 'jump-menu-item';
      item.innerHTML = `<span>${escapeHtml(h.name || h.host)}</span><span class="muted">${escapeHtml(h.host)}</span>`;
      item.addEventListener('click', () => {
        currentJumpIds.push(h.id);
        renderJumpChips();
        toggleJumpMenu(false);
      });
      menu.appendChild(item);
    }
  }
  menu.classList.remove('hidden');
  openOverlay({
    id: 'host-jump-menu',
    kind: 'modal-sub',
    group: 'modal-sub',
    el: menu,
    triggers: () => [$('#host-jump-box')].filter(Boolean),
    closeOnResize: false,
    close: ({ focusTrigger } = {}) => {
      menu.classList.add('hidden');
      if (focusTrigger) $('#btn-host-add-jump')?.focus?.();
    },
  });
}

export function openHostModal(host) {
  state.pickedKey = null;
  const pwHas = !!(host && host.hasPassword);
  const pwLen = (host && host.passwordLen) || 8;
  const pwMask = secretMask(pwLen);

  const ppHas = !!(host && host.hasPassphrase);
  const ppLen = (host && host.passphraseLen) || 8;
  const ppMask = secretMask(ppLen);

  hostSecretState = {
    password: { has: pwHas, len: pwLen, mask: pwMask, plain: null, revealed: false },
    passphrase: { has: ppHas, len: ppLen, mask: ppMask, plain: null, revealed: false },
    clearPrivateKey: false,
  };

  $('#host-modal-title').textContent = host ? '编辑主机' : '新建主机';
  const modeChip = $('#host-modal-mode-chip');
  if (modeChip) {
    modeChip.textContent = host ? '编辑中' : '';
    modeChip.classList.toggle('hidden', !host);
  }
  $('#host-id').value = host ? host.id : '';
  $('#host-name').value = host ? host.name : '';
  $('#host-host').value = host ? host.host : '';
  // 协议与域:老配置没有 protocol 字段,按 SSH 兜底(config.rs 同样处理)
  const protocol = normalizeProtocol(host?.protocol);
  if ($('#host-protocol')) $('#host-protocol').value = protocol;
  $('#host-port').value = host ? host.port : HOST_PROTOCOLS[protocol].port;
  $('#host-username').value = host ? host.username : HOST_PROTOCOLS[protocol].user;
  // VNC 区块按原型默认值回填(#11 接后端前仅落盘 UI)
  const vncAuthVal = host?.vncAuth === 'vnc-password' ? 'vnc-password' : 'ard';
  if ($('#vnc-auth')) $('#vnc-auth').value = vncAuthVal;
  if ($('#vnc-ssh-tunnel')) $('#vnc-ssh-tunnel').checked = host ? host.vncSshTunnel === true : false;
  if ($('#vnc-quality')) $('#vnc-quality').value = host?.vncQuality || 'auto';
  if ($('#vnc-color-depth')) $('#vnc-color-depth').value = String(host?.vncColorDepth || 24);
  if ($('#vnc-clipboard')) $('#vnc-clipboard').checked = host ? host.vncClipboard !== false : true;
  if ($('#vnc-view-only')) $('#vnc-view-only').checked = host ? host.vncViewOnly === true : false;
  if ($('#vnc-scale-fit')) $('#vnc-scale-fit').checked = host ? host.vncScaleFit !== false : true;
  if ($('#vnc-retina')) $('#vnc-retina').checked = host ? host.vncRetina !== false : true;
  if ($('#host-frame-rate')) {
    const raw = host?.rdpDisplay?.frameRate ?? host?.rdpFrameRate;
    const rate = Number(raw);
    $('#host-frame-rate').value = raw === 'auto'
      ? 'auto'
      : RDP_FRAME_RATES.includes(rate) ? String(rate) : '30';
  }
  fillRdpAdvanced(host);
  if ($('#host-domain')) $('#host-domain').value = host && host.domain ? host.domain : '';
  const authMode = host ? host.authType : 'password';
  if ($('#host-auth')) $('#host-auth').value = authMode;
  syncAuthSliderUI(authMode);
  // 同步 VNC 认证滑块视觉(否则仅改 hidden select,重开时滑块停在旧态)
  setVncAuthMode(vncAuthVal);

  // 密码初始化
  const pwInput = $('#host-password');
  const pwRevealBtn = $('#btn-reveal-host-password');
  pwInput.type = 'password';
  if (pwHas) {
    pwInput.value = pwMask;
    if (pwRevealBtn) {
      pwRevealBtn.classList.remove('hidden');
      pwRevealBtn.title = '显示密码';
      pwRevealBtn.innerHTML = icon('eyeOff');
    }
  } else {
    pwInput.value = '';
    if (pwRevealBtn) pwRevealBtn.classList.add('hidden');
  }

  // 私钥口令初始化
  const ppInput = $('#host-passphrase');
  const ppRevealBtn = $('#btn-reveal-host-passphrase');
  ppInput.type = 'password';
  if (ppHas) {
    ppInput.value = ppMask;
    if (ppRevealBtn) {
      ppRevealBtn.classList.remove('hidden');
      ppRevealBtn.title = '显示口令';
      ppRevealBtn.innerHTML = icon('eyeOff');
    }
  } else {
    ppInput.value = '';
    if (ppRevealBtn) ppRevealBtn.classList.add('hidden');
  }

  // 私钥文件路径与清除按钮
  $('#key-path').textContent = host && host.keyPath ? host.keyPath : '未选择';
  const clearKeyBtn = $('#btn-clear-key');
  if (clearKeyBtn) {
    clearKeyBtn.classList.toggle('hidden', !(host && host.keyPath));
  }

  $('#host-group').value = host ? groupOf(host) : '';
  const initialTags = (host && Array.isArray(host.tags)) ? [...host.tags] : (host?.tags || []);
  currentHostTags = [...initialTags];
  if ($('#host-tag-input')) $('#host-tag-input').value = '';
  renderHostTagChips();
  toggleTagMenu(false);

  // 跳板机初始化
  currentJumpIds = (host && Array.isArray(host.jumpIds)) ? [...host.jumpIds] : [];
  renderJumpChips();
  toggleJumpMenu(false);

  $('#host-initcmd').value = host && host.initcmd ? host.initcmd : '';
  if ($('#host-ops-note')) {
    $('#host-ops-note').value = host && typeof host.opsNote === 'string' ? host.opsNote : '';
  }
  $('#host-sessionlog').value = (host && host.sessionLog) || 'default';
  updateSessionLogHint();

  if ($('#host-aiaccess')) $('#host-aiaccess').value = (host && host.aiAccess) || 'default';
  // 折叠区每次打开都回到默认折叠态:首屏只留 4 步,编辑态靠徽标暴露已配项
  for (const id of ['acc-meta', 'acc-advanced']) {
    const box = $('#' + id);
    if (box) box.open = false;
  }
  bindHostModalExtras();
  clearHostFormErrors();
  toggleAuthRows();
  toggleProtocolRows();
  syncHostAccordionBadges();
  openModal('#modal-host');
  $('#host-host').focus();
}

/// 协议卡、折叠区徽标与内联错误全部在 hosts.js 内闭合,entry.js 不需要感知新控件
let hostModalBound = false;

export function bindHostModalExtras() {
  if (hostModalBound) return;
  const modal = $('#modal-host');
  if (!modal) return;
  hostModalBound = true;

  const cards = $('#host-protocol-cards');
  if (cards) {
    cards.addEventListener('click', (e) => {
      const card = e.target?.closest?.('.proto-card');
      if (card?.dataset.proto) setHostProtocol(card.dataset.proto);
    });
    // 方向键在组内移动并选中(roving tabindex),Home/End 跳到首尾
    cards.addEventListener('keydown', (e) => {
      const card = e.target?.closest?.('.proto-card');
      if (!card) return;
      const keys = Object.keys(HOST_PROTOCOLS);
      const idx = keys.indexOf(normalizeProtocol(card.dataset.proto));
      let nextIdx = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (idx + 1) % keys.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (idx - 1 + keys.length) % keys.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = keys.length - 1;
      if (nextIdx === null) return;
      e.preventDefault();
      const nextKey = keys[nextIdx];
      setHostProtocol(nextKey);
      cards.querySelectorAll('.proto-card').forEach((c) => {
        if (c.dataset.proto === nextKey) c.focus?.();
      });
    });
  }

  const vncSlider = $('#vnc-auth-slider');
  if (vncSlider) {
    vncSlider.addEventListener('click', (e) => {
      const item = e.target?.closest?.('.segmented-item');
      if (item?.dataset.value) setVncAuthMode(item.dataset.value);
    });
    vncSlider.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        setVncAuthMode('ard');
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        setVncAuthMode('vnc-password');
      }
    });
  }

  // 隧道开关决定 VNC 直连安全提示条的显隐
  $('#vnc-ssh-tunnel')?.addEventListener('change', () => toggleProtocolRows());

  // 任一字段变动:清掉该字段的错误态并重算折叠头摘要与徽标
  const onFieldChange = (e) => {
    const box = e.target?.closest?.('.field-stack');
    if (box) {
      box.classList.remove('has-error');
      const msg = box.querySelector?.('.field-error-text');
      if (msg) msg.textContent = '';
    }
    syncHostAccordionBadges();
  };
  modal.addEventListener('input', onFieldChange);
  modal.addEventListener('change', onFieldChange);
}

const DEFAULT_HOST_GROUP = '我的主机';

/// RDP「显示与体验」11 个开关的出厂值:徽标只统计被用户改过的项
const RDP_TOGGLE_DEFAULTS = {
  'rdp-clipboard': true,
  'rdp-egfx': true,
  'rdp-compress': true,
  'rdp-font-smoothing': true,
  'rdp-composition': true,
  'rdp-wallpaper': true,
  'rdp-theming': true,
  'rdp-cursor-shadow': true,
  'rdp-drag-contents': true,
  'rdp-menu-animations': false,
  'rdp-window-animations': false,
};

function countRdpToggleDiffs() {
  let diffs = 0;
  for (const [id, dflt] of Object.entries(RDP_TOGGLE_DEFAULTS)) {
    const el = $('#' + id);
    if (!el) continue;
    if (Boolean(el.checked) !== dflt) diffs += 1;
  }
  return diffs;
}

function setAccordionBadge(el, count) {
  if (!el) return;
  if (count > 0) {
    el.textContent = `已配 ${count} 项`;
    el.hidden = false;
    el.classList.remove('hidden');
  } else {
    el.hidden = true;
    el.classList.add('hidden');
  }
}

/// 折叠头右侧摘要 + 「已配 N 项」徽标:只统计用户显式配过的项,N=0 时隐藏徽标
export function syncHostAccordionBadges() {
  const protocol = normalizeProtocol($('#host-protocol')?.value);

  // 分组与标签:分组、标签、运维备注三项
  const group = ($('#host-group')?.value || '').trim();
  const metaParts = [];
  let metaCount = 0;
  if (group && group !== DEFAULT_HOST_GROUP) {
    metaCount += 1;
    metaParts.push(group);
  }
  if (currentHostTags.length > 0) {
    metaCount += 1;
    const tagText =
      currentHostTags.length === 1 ? currentHostTags[0] : `${currentHostTags[0]} +${currentHostTags.length - 1}`;
    // 标签与分组同名时不重复念一遍(「生产 · 生产」)
    if (!metaParts.includes(tagText)) metaParts.push(tagText);
  }
  if (($('#host-ops-note')?.value || '').trim()) metaCount += 1;
  const metaSummary = $('#acc-meta-summary');
  if (metaSummary) metaSummary.textContent = metaParts.length > 0 ? metaParts.join(' · ') : '默认分组 · 无标签';
  setAccordionBadge($('#acc-meta-badge'), metaCount);

  // 高级连接选项:跳板链 + 当前协议下真正生效的高级项
  const advParts = [];
  let advCount = 0;
  if (currentJumpIds.length > 0) {
    advCount += 1;
    advParts.push(`跳板机 ×${currentJumpIds.length}`);
  }
  // 空态摘要按协议分流,别在 RDP/VNC 下念只有 SSH 才有的功能
  let advDefault = '跳板机 · 录制 · AI 访问';
  if (protocol === 'ssh') {
    if (($('#host-initcmd')?.value || '').trim()) {
      advCount += 1;
      advParts.push('连接后执行');
    }
    const log = $('#host-sessionlog')?.value || 'default';
    if (log !== 'default') {
      advCount += 1;
      advParts.push(log === 'always' ? '总是录制' : '不录制');
    }
    const ai = $('#host-aiaccess')?.value || 'default';
    if (ai !== 'default') {
      advCount += 1;
      advParts.push(ai === 'manual' ? 'AI 仅手动' : 'AI 禁止');
    }
  } else if (protocol === 'rdp') {
    advDefault = '帧率 · 分辨率 · 显示体验';
    const rate = $('#host-frame-rate')?.value;
    if (rate && rate !== '30') {
      advCount += 1;
      advParts.push(rate === 'auto' ? '自适应帧率' : `帧率 ${rate}`);
    }
    const res = $('#rdp-resolution')?.value;
    if (res && res !== 'auto') {
      advCount += 1;
      advParts.push(String(res).replace('x', '×'));
    }
    // RDP「显示与体验」非默认项全部计入徽标,否则配置后徽标错误隐藏
    const quality = $('#rdp-quality')?.value;
    if (quality && quality !== 'auto') {
      advCount += 1;
      advParts.push('画质预设');
    }
    const scale = $('#rdp-scale')?.value;
    if (scale && scale !== '100') {
      advCount += 1;
      advParts.push(`缩放 ${scale}%`);
    }
    const depth = $('#rdp-color-depth')?.value;
    if (depth && depth !== '32') {
      advCount += 1;
      advParts.push(`色深 ${depth} 位`);
    }
    const pixel = $('#rdp-pixel-budget')?.value;
    if (pixel && pixel !== '1600000') {
      advCount += 1;
      advParts.push('像素上限');
    }
    const bw = $('#rdp-bandwidth')?.value;
    if (bw && bw !== '0') {
      advCount += 1;
      advParts.push('带宽上限');
    }
    if (($('#rdp-program')?.value || '').trim()) {
      advCount += 1;
      advParts.push('启动程序');
    }
    if (($('#rdp-working-dir')?.value || '').trim()) {
      advCount += 1;
      advParts.push('工作目录');
    }
    if (countRdpToggleDiffs() > 0) {
      advCount += 1;
      advParts.push('显示与体验');
    }
  } else if (protocol === 'vnc') {
    advDefault = 'SSH 隧道 · 画质 · 键鼠';
    if ($('#vnc-ssh-tunnel')?.checked) {
      advCount += 1;
      advParts.push('SSH 隧道');
    }
    const quality = $('#vnc-quality')?.value;
    if (quality && quality !== 'auto') {
      advCount += 1;
      advParts.push('画质预设');
    }
    const depth = $('#vnc-color-depth')?.value;
    if (depth && depth !== '24') {
      advCount += 1;
      advParts.push(`色深 ${depth} 位`);
    }
    if ($('#vnc-view-only')?.checked) {
      advCount += 1;
      advParts.push('仅查看');
    }
    // 剪贴板/自适应缩放/Retina 默认开,关掉即为非默认配置
    if ($('#vnc-clipboard')?.checked === false) advCount += 1;
    if ($('#vnc-scale-fit')?.checked === false) advCount += 1;
    if ($('#vnc-retina')?.checked === false) advCount += 1;
  }
  const advSummary = $('#acc-adv-summary');
  if (advSummary) advSummary.textContent = advParts.length > 0 ? advParts.join(' · ') : advDefault;
  setAccordionBadge($('#acc-adv-badge'), advCount);
}

/// 内联错误:字段下方红字 + 红框(--ring-danger),底部总览条汇总,焦点送到首个错误字段
const HOST_ERROR_FIELDS = {
  host: '#field-host',
  port: '#field-port',
  username: '#field-username',
  password: '#field-password',
  key: '#field-key',
};

/// ARD 认证协议限制:macOS 用户名与密码 UTF-8 字节长度均不得超过 64(后端同样校验)。
export const VNC_ARD_MAX_BYTES = 64;

/// UTF-8 字节长度(不依赖 TextEncoder:单测 vm 上下文没有该全局)。
export function utf8ByteLength(value) {
  let bytes = 0;
  for (const ch of String(value ?? '')) {
    const cp = ch.codePointAt(0);
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/// 纯函数:ARD 模式下的 64 字节凭据校验(返回与内联错误同构的数组)。
export function vncArdCredentialErrors({ authMode, username, password }) {
  if (authMode !== 'ard') return [];
  const bytes = (value) => utf8ByteLength(value);
  const errors = [];
  if (bytes(username) > VNC_ARD_MAX_BYTES) {
    errors.push({
      field: 'username',
      message: `macOS 用户名超过 ${VNC_ARD_MAX_BYTES} 字节(ARD 认证限制)`,
      inline: `用户名须 ≤ ${VNC_ARD_MAX_BYTES} 字节`,
    });
  }
  if (bytes(password) > VNC_ARD_MAX_BYTES) {
    errors.push({
      field: 'password',
      message: `密码超过 ${VNC_ARD_MAX_BYTES} 字节(ARD 认证限制)`,
      inline: `密码须 ≤ ${VNC_ARD_MAX_BYTES} 字节`,
    });
  }
  return errors;
}

/// 从主机弹窗收集 VNC 专属字段;非 VNC 协议返回 undefined(不写入 payload)。
export function collectVncPayload(protocol) {
  if (protocol !== 'vnc') return undefined;
  return {
    vncAuth: $('#vnc-auth')?.value === 'vnc-password' ? 'vnc-password' : 'ard',
    vncSshTunnel: !!$('#vnc-ssh-tunnel')?.checked,
    vncQuality: $('#vnc-quality')?.value || 'auto',
    vncColorDepth: Number($('#vnc-color-depth')?.value) || 24,
    vncClipboard: $('#vnc-clipboard')?.checked !== false,
    vncViewOnly: !!$('#vnc-view-only')?.checked,
    vncScaleFit: $('#vnc-scale-fit')?.checked !== false,
    vncRetina: $('#vnc-retina')?.checked !== false,
  };
}

export function clearHostFormErrors() {
  for (const [field, sel] of Object.entries(HOST_ERROR_FIELDS)) {
    const box = $(sel);
    if (!box) continue;
    box.classList.remove('has-error');
    const msg = box.querySelector?.('.field-error-text');
    if (msg) msg.textContent = '';
    // 私钥行容器 .key-row 无默认边框,红框靠 .is-error-box 才画得出来
    if (field === 'key') $('#key-row-box')?.classList.remove('is-error-box');
  }
  const banner = $('#host-form-error-banner');
  if (banner) banner.classList.add('hidden');
  const text = $('#host-form-error-text');
  if (text) text.textContent = '';
}

export function showHostFormErrors(errors) {
  clearHostFormErrors();
  for (const { field, message, inline } of errors) {
    const box = $(HOST_ERROR_FIELDS[field]);
    if (!box) continue;
    box.classList.add('has-error');
    const msg = box.querySelector?.('.field-error-text');
    // inline 是窄列可容纳的短文案(如端口 1–65535),message 是总览条完整句
    if (msg) msg.textContent = inline || message;
    if (field === 'key') $('#key-row-box')?.classList.add('is-error-box');
  }
  const text = $('#host-form-error-text');
  if (text) text.textContent = '校验未通过：' + errors.map((e) => e.message).join('；');
  const banner = $('#host-form-error-banner');
  if (banner) banner.classList.remove('hidden');
  // 焦点送到首个错误字段:私钥行只有按钮可选,文本框行则聚焦 input
  const first = errors[0] ? $(HOST_ERROR_FIELDS[errors[0].field]) : null;
  const focusable = first?.querySelector?.('input') || first?.querySelector?.('button');
  focusable?.focus?.();
}

export function toggleAuthRows() {
  const current = $('#host-auth')?.value || 'password';
  const isKey = current === 'key';
  const isSsh = normalizeProtocol($('#host-protocol')?.value) === 'ssh';
  // 私钥认证只对 SSH 成立;密码行是 SSH/RDP/VNC 共用的同一个输入框,
  // 只有「SSH + 私钥」时才让位给私钥行(VNC 密码模式复用同一字段并换标签)。
  const showKey = isSsh && isKey;
  $('#row-password')?.classList.toggle('hidden', showKey);
  $('#row-key')?.classList.toggle('hidden', !showKey);
  syncAuthSliderUI(current);
}

/// 远程桌面帧率档位（0 = 不限，跟随服务端）
const RDP_FRAME_RATES = [0, 15, 24, 30, 60, 90, 120, 144];

/// 把主机里的显示/体验/网络三段回填到弹窗（缺省即 mstsc 默认体验）
function fillRdpAdvanced(host) {
  const display = host?.rdpDisplay || {};
  const exp = host?.rdpExperience || {};
  const net = host?.rdpNetwork || {};
  const setVal = (id, val) => {
    const el = $('#' + id);
    if (el && val !== undefined && val !== null) el.value = String(val);
  };
  const setChk = (id, val, dflt) => {
    const el = $('#' + id);
    if (el) el.checked = typeof val === 'boolean' ? val : dflt;
  };
  setVal('rdp-resolution', display.resolution || 'auto');
  setVal('rdp-scale', display.scaleFactor ?? 100);
  setVal('rdp-color-depth', display.colorDepth ?? 32);
  setVal('rdp-quality', net.qualityPreset || 'auto');
  setVal('rdp-bandwidth', net.bandwidthKbps ?? 0);
  setVal('rdp-pixel-budget', display.pixelBudget ?? 1600000);
  setChk('rdp-clipboard', exp.clipboard, true);
  setChk('rdp-egfx', net.egfx, true);
  setChk('rdp-compress', net.compressFrames, true);
  setChk('rdp-font-smoothing', exp.fontSmoothing, true);
  setChk('rdp-composition', exp.desktopComposition, true);
  setChk('rdp-wallpaper', exp.wallpaper, true);
  setChk('rdp-theming', exp.theming, true);
  setChk('rdp-cursor-shadow', exp.cursorShadow, true);
  setChk('rdp-drag-contents', exp.showWindowContents, true);
  setChk('rdp-menu-animations', exp.menuAnimations, false);
  const launch = host?.rdpLaunch || {};
  if ($('#rdp-program')) $('#rdp-program').value = launch.program || '';
  if ($('#rdp-working-dir')) $('#rdp-working-dir').value = launch.workingDir || '';
  setChk('rdp-window-animations', exp.windowAnimations, false);
}

function collectRdpDisplay() {
  const rate = $('#host-frame-rate')?.value;
  return {
    resolution: $('#rdp-resolution')?.value || 'auto',
    scaleFactor: Number($('#rdp-scale')?.value || 100),
    colorDepth: Number($('#rdp-color-depth')?.value || 32),
    pixelBudget: Number($('#rdp-pixel-budget')?.value || 1600000),
    // 'auto' 原样传字符串:后端据此走自适应节拍,别把它强转成 NaN
    frameRate: rate === undefined || rate === '' ? 30 : rate === 'auto' ? 'auto' : Number(rate),
  };
}

function collectRdpExperience() {
  const chk = (id) => !!$('#' + id)?.checked;
  return {
    fontSmoothing: chk('rdp-font-smoothing'),
    desktopComposition: chk('rdp-composition'),
    wallpaper: chk('rdp-wallpaper'),
    theming: chk('rdp-theming'),
    cursorShadow: chk('rdp-cursor-shadow'),
    showWindowContents: chk('rdp-drag-contents'),
    menuAnimations: chk('rdp-menu-animations'),
    windowAnimations: chk('rdp-window-animations'),
    clipboard: chk('rdp-clipboard'),
  };
}

function collectRdpLaunch() {
  return {
    program: $('#rdp-program')?.value?.trim() || '',
    workingDir: $('#rdp-working-dir')?.value?.trim() || '',
  };
}

function collectRdpNetwork() {
  return {
    qualityPreset: $('#rdp-quality')?.value || 'auto',
    bandwidthKbps: Number($('#rdp-bandwidth')?.value || 0),
    egfx: !!$('#rdp-egfx')?.checked,
    compressFrames: !!$('#rdp-compress')?.checked,
  };
}

export async function saveHostModal() {
  const id = $('#host-id').value;
  const protocol = normalizeProtocol($('#host-protocol')?.value);
  const vnc = collectVncPayload(protocol);
  const vncPasswordMode = vnc?.vncAuth === 'vnc-password';
  const payload = {
    id: id || undefined,
    name: $('#host-name').value.trim(),
    host: $('#host-host').value.trim(),
    protocol,
    domain: protocol === 'rdp' ? ($('#host-domain')?.value.trim() || '') : '',
    rdpFrameRate: protocol === 'rdp' ? Number($('#host-frame-rate')?.value ?? 30) || 0 : undefined,
    rdpDisplay: protocol === 'rdp' ? collectRdpDisplay() : undefined,
    rdpExperience: protocol === 'rdp' ? collectRdpExperience() : undefined,
    rdpNetwork: protocol === 'rdp' ? collectRdpNetwork() : undefined,
    rdpLaunch: protocol === 'rdp' ? collectRdpLaunch() : undefined,
    port: Number($('#host-port').value) || Number(HOST_PROTOCOLS[protocol].port),
    // VNC 密码模式没有用户名:用户名行被隐藏,输入框里残留的默认值不能写进保存载荷
    username: vncPasswordMode
      ? ''
      : ($('#host-username').value.trim() || HOST_PROTOCOLS[protocol].user),
    // RDP / VNC 只走密码认证:即使弹窗还残留着 SSH 的「私钥」态,保存载荷也必须是 password
    authType: protocol === 'rdp' || protocol === 'vnc' ? 'password' : $('#host-auth').value,
    group: $('#host-group').value.trim(),
    jumpIds: [...currentJumpIds],
    initcmd: protocol === 'rdp' || protocol === 'vnc' ? '' : $('#host-initcmd').value.trim(),
    opsNote: ($('#host-ops-note')?.value || '').trim(),
    sessionLog: $('#host-sessionlog') ? $('#host-sessionlog').value : 'default',
    aiAccess: $('#host-aiaccess') ? $('#host-aiaccess').value : undefined,
    ...(vnc || {}),
  };

  const clearSecrets = [];

  // 密码处理: 手动清空已有密码视为删除; 非空且非占位掩码且非原明文视为新密码; 占位掩码保持不变
  const pwVal = $('#host-password').value;
  const pwSt = hostSecretState.password;
  const pwIsMask = pwVal === pwSt.mask || pwVal === MASKED_SECRET;
  const pwIsPlain = pwSt.plain !== null && pwVal === pwSt.plain;
  if (pwSt.has && pwVal === '') {
    clearSecrets.push('password');
  } else if (pwVal !== '' && !pwIsMask && !pwIsPlain) {
    payload.password = pwVal;
  }

  // 私钥口令处理
  const ppVal = $('#host-passphrase').value;
  const ppSt = hostSecretState.passphrase;
  const ppIsMask = ppVal === ppSt.mask || ppVal === MASKED_SECRET;
  const ppIsPlain = ppSt.plain !== null && ppVal === ppSt.plain;
  if (ppSt.has && ppVal === '') {
    clearSecrets.push('passphrase');
  } else if (ppVal !== '' && !ppIsMask && !ppIsPlain) {
    payload.passphrase = ppVal;
  }

  // 私钥文件清除
  if (hostSecretState.clearPrivateKey) {
    clearSecrets.push('privateKey');
  }

  if (clearSecrets.length > 0) {
    payload.clearSecrets = clearSecrets;
  }

  // 标签保存前处理:若行内输入框中尚有未按回车提交的非空文字,先自动追加
  const pendingTag = $('#host-tag-input')?.value.trim();
  if (pendingTag) {
    addHostTag(pendingTag);
    if ($('#host-tag-input')) $('#host-tag-input').value = '';
  }
  if ($('#host-tags')) {
    const explicitVal = $('#host-tags').value.trim();
    if (explicitVal) {
      payload.tags = explicitVal.split(',').map((tag) => tag.trim()).filter(Boolean);
    } else {
      payload.tags = [...currentHostTags];
    }
  } else {
    payload.tags = [...currentHostTags];
  }

  // 内联校验:错误落字段下方红字 + 红框 + 底部总览条,焦点送到首个错误字段
  const errors = [];
  if (!payload.host) errors.push({ field: 'host', message: '请填写主机地址' });
  const rawPort = String($('#host-port')?.value ?? '').trim();
  const portNum = Number(rawPort);
  if (!rawPort || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    errors.push({ field: 'port', message: '端口须为 1–65535 的整数', inline: '1–65535' });
  }
  if (payload.authType === 'key') {
    if (state.pickedKey) {
      payload.privateKey = state.pickedKey.content;
      payload.keyPath = state.pickedKey.path;
    } else if (id && !hostSecretState.clearPrivateKey) {
      // 编辑时不重选私钥文件 → 保持原私钥
    } else {
      errors.push({ field: 'key', message: '请选择私钥文件' });
    }
  }
  if (protocol === 'vnc' && vnc?.vncAuth === 'ard') {
    // ARD 协议把用户名/密码限制在 64 字节内:超长在发请求前就拦下,不让后端报一个笼统错误
    errors.push(...vncArdCredentialErrors({
      authMode: 'ard',
      username: payload.username,
      password: payload.password || '',
    }));
  }
  if (errors.length > 0) {
    showHostFormErrors(errors);
    return;
  }
  clearHostFormErrors();

  try {
    await api('hosts:save', payload);
    closeModal('#modal-host');
    toast('已保存主机', 'success');
    await refreshHosts();
  } catch (e) {
    toast('保存失败：' + e.message, 'error');
  }
}

/* ---------------- 终端会话 ---------------- */

export async function openFingerprints() {
  try {
    const list = await api('fingerprints:list');
    const tbody = $('#fp-tbody');
    tbody.innerHTML = '';
    if (!list.length) {
      // 空态走表外原语(R1):占位 <tr> 会继承行分隔线,并在 tbody 里留下"非数据行"
      $('#fp-table').classList.add('hidden');
      $('#fp-empty').classList.remove('hidden');
    } else {
      $('#fp-empty').classList.add('hidden');
      for (const f of list) {
        const tr = document.createElement('tr');
        const fingerprint = String(f.fp);
        tr.innerHTML = `<td class="mono">${escapeHtml(f.id)}</td><td class="mono"><span tabindex="0" aria-label="完整主机指纹" style="display:block;user-select:text">${escapeHtml(fingerprint)}</span></td><td class="fp-actions"><span class="fp-row-actions"><button class="btn small fp-copy" aria-label="${escapeHtml(f.id)} 复制完整指纹">复制</button><button class="btn small danger fp-del" aria-label="${escapeHtml(f.id)} 删除指纹">删除</button></span></td>`;
        tr.querySelector('.fp-copy').addEventListener('click', async () => {
          const ok = await copyText(fingerprint);
          toast(ok ? '完整指纹已复制' : '复制失败', ok ? 'success' : 'error');
        });
        tr.querySelector('.fp-del').addEventListener('click', async () => {
          if (!(await askConfirm(`删除主机 ${f.id} 的指纹?下次连接将重新信任。`, { title: '删除指纹', okText: '删除' }))) return;
          await api('fingerprints:delete', { id: f.id });
          openFingerprints();
        });
        tbody.appendChild(tr);
      }
      $('#fp-table').classList.remove('hidden');
    }
    openModal('#modal-fp');
  } catch (e) {
    toast('加载指纹失败:' + e.message, 'error');
  }
}

/* ---------------- 端口转发管理(I1/I2) ---------------- */

