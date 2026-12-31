// 执行模式选择器：三档菜单、帮助浮层、本会话授权撤销。
import { icon } from '../../shared/icons.js';
import { $ } from '../core.js';
import { bindGlideHighlight } from '../core/glide.js';
import { el, btn, iconBox, menuKeydown } from './dom.js';
import { closeAnchoredPopover, openAnchoredPopover } from '../popover.js';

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

let modeMenuGlide = null;

function syncModeMenuGlide(list, { instant = false } = {}) {
  if (!list) return;
  modeMenuGlide = bindGlideHighlight(list, {
    itemSelector: '.ai-mode-menu-item:not(:disabled)',
    excludeSelector: '[aria-disabled="true"], :disabled',
    trackFocus: true,
    trackHover: true,
    hideOnLeave: true,
    instantHover: true,
  });
  if ($('#ai-mode-menu')?.classList?.contains?.('hidden')) modeMenuGlide.hide();
  else modeMenuGlide.sync({ instant });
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
  syncModeMenuGlide(list, { instant: true });
  renderGrants(info);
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
    onClose: () => { hideModeHelp(); modeMenuGlide?.hide(); },
  });
  const active = menu.querySelector('.ai-mode-menu-item.active');
  if (active) active.focus();
  syncModeMenuGlide($('#ai-mode-menu-list'), { instant: true });
}

export function closeModeMenu({ focusTrigger = false } = {}) {
  hideModeHelp();
  modeMenuGlide?.hide();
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
