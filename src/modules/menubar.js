// Windows/Linux 的收拢式应用主菜单(E4):按 shared/menu-spec.js 的 PC 声明树收进顶栏
// Logo 点击下拉(#btn-app-menu)。根层是 3 条高频直达命令 + 4 个领域子菜单 + 设置/关于
// + 唯一退出,全部由声明树直接映射 —— 这里不手写任何一条菜单项,也不额外拼接 app.quit。
// 复用 #ctx-menu + #ctx-sub + core.bindMenuButton(完整保留快捷键、勾选态、禁用原因与键盘导航)。
// macOS 仍走原生系统菜单栏(native-menu.js),不受影响。
//
// 不绑定 Alt 助记键与 F10:终端里 Alt+F 是 readline 按词前移、F10 是 htop/mc 的
// 退出键;键盘用户用命令面板或直接聚焦 Logo 下拉按钮。
import { $, bindMenuButton, topModal } from './core.js';
import { commandMenuItem, commandState, executeCommand, menuLabelOf } from './commands.js';
import { icon } from '../shared/icons.js';
import { PC_QUICK_ACTIONS, SEP, specFor } from '../shared/menu-spec.js';

const PC_SPEC = specFor('pc');
const triggerBtn = () => $('#menubar .menubar-trigger');

/// 声明树 → showCtxMenu 的节点:命令项走注册表(名称/键位/勾选/禁用原因只有一处来源),
/// 子菜单递归映射,分隔线原样透传。
/// accelerator: false 仅用于平台缺键(S7),只清空键位槽不改名称。
export function specMenuItems(entries) {
  const items = [];
  for (const entry of entries) {
    if (entry === SEP) { items.push('-'); continue; }
    if (entry.submenu) {
      const submenu = specMenuItems(entry.items);
      if (submenu.some((it) => it !== '-')) {
        const node = { label: entry.submenu, submenu };
        // 子菜单同样透传规范元数据:一级 7 项都必须带图标(验收标准 4)
        if (entry.icon) node.icon = entry.icon;
        if (entry.tooltip) node.tooltip = entry.tooltip;
        if (entry.keywords) node.keywords = entry.keywords;
        items.push(node);
      }
      continue;
    }
    const overrides = entry.accelerator === false ? { key: '' } : {};
    const item = commandMenuItem(entry.cmd, undefined, overrides);
    if (item) items.push(item);
  }
  return items;
}

/// Logo 下拉的完整渲染树 = PC 声明树的纯映射(根层命令项 / 分隔线 / 子菜单)。
export function rootMenuItems() {
  return specMenuItems(PC_SPEC);
}

/// 渲染树 → 可比较的纯结构(菜单项只留 id 与可见态),门禁 G-1/G-2 拿它与
/// 声明树做 1:1 比对。
function snapshotNodes(items) {
  return items.map((node) => {
    if (node === '-') return '-';
    if (node.submenu) return { label: node.label, items: snapshotNodes(node.submenu) };
    return { command: node.command, label: node.label, key: node.key, checked: node.checked, disabled: node.disabled };
  });
}

/// 顶部高频快捷芯片(镜像快捷槽):4 枚 1 击直达,不占一级列表名额。
/// 名称/图标/键位/禁用态全部取自注册表,这里只决定顺序与归属(PC_QUICK_ACTIONS)。
/// 芯片文案与菜单项同一份 canonical:省略号已全面移除,不再需要在这里剥后缀(E7)。
/// 键位写进 title 而非芯片正文:内联完整快捷键(如 Ctrl+Shift+Alt+N)会把一级菜单
/// 撑到 691px,挤偏二级子菜单(R1 实测);芯片只保留图标 + 短名称。
export function quickActionItems() {
  return PC_QUICK_ACTIONS.map((id) => {
    const info = commandState(id);
    const listed = commandMenuItem(id, undefined, {});
    if (!info || !listed) return null;
    const shortcut = listed.key || '';
    const label = menuLabelOf(id);
    return {
      command: id,
      icon: info.icon,
      label,
      title: shortcut ? `${info.tooltip || label} (${shortcut})` : info.tooltip,
      disabled: !info.enabled,
      onClick: () => executeCommand(id),
    };
  }).filter(Boolean);
}

function syncDisabled() {
  const btn = triggerBtn();
  if (btn) btn.disabled = !!topModal();
}

export function buildMenubar() {
  const bar = $('#menubar');
  if (!bar || !document.body.classList.contains('platform-nonmacos') || bar.querySelector('.menubar-trigger')) return false;
  const btn = document.createElement('button');
  btn.id = 'btn-app-menu';
  btn.type = 'button';
  btn.className = 'tb-brand-btn menubar-trigger';
  btn.setAttribute('role', 'menuitem');
  btn.setAttribute('aria-label', '主菜单');
  btn.title = '主菜单';
  const logo = document.createElement('span');
  logo.className = 'logo';
  // 品牌星轨(方案 A)满铺矢量标,与 macOS 顶栏 .logo、欢迎页/关于页同源
  const mark = document.createElement('img');
  mark.className = 'logo-mark';
  mark.setAttribute('src', './icon-windows.svg');
  mark.setAttribute('alt', '');
  mark.setAttribute('width', '20');
  mark.setAttribute('height', '20');
  mark.setAttribute('draggable', 'false');
  logo.appendChild(mark);
  const logoText = document.createElement('span');
  logoText.className = 'logo-text';
  logoText.textContent = 'NebulaShell';
  logo.appendChild(logoText);
  const caret = document.createElement('span');
  caret.className = 'tb-menu-caret mi';
  caret.setAttribute('aria-hidden', 'true');
  caret.innerHTML = icon('chevronDown');
  btn.appendChild(logo);
  btn.appendChild(caret);

  bindMenuButton(btn, rootMenuItems, {
    label: 'NebulaShell 主菜单',
    ignoreFocusClosest: '#menubar, #ctx-menu, #ctx-sub',
    preferTerminalFocus: true,
    // 传函数引用而非求值结果:禁用态随上下文(是否已连接宿主)变化,必须每次开菜单重算。
    // 启动时静态求值会让「新增文件分屏」在建链后仍永久停在 disabled(R1 P0)。
    quickActions: quickActionItems,
  });

  bar.appendChild(btn);
  document.addEventListener('nebula:modal-scope', syncDisabled);
  syncDisabled();
  return true;
}

/// 测试观测:直接观测 rootMenuItems() 的真实完整渲染树(根层项 + 所有子菜单项),
/// 不遗漏任何节点;titles 只取根层子菜单标题。
export function menubarSnapshot() {
  const btn = triggerBtn();
  const built = !!btn;
  const expanded = btn ? btn.getAttribute('aria-expanded') : 'false';
  const disabled = btn ? btn.disabled : false;
  const tree = built ? snapshotNodes(rootMenuItems()) : [];
  return {
    built,
    mode: 'logo-dropdown',
    trigger: btn ? { id: btn.id, text: 'NebulaShell', expanded, disabled } : null,
    titles: tree.filter((node) => node.items).map((node) => ({ text: node.label, expanded, disabled })),
    tree,
    // 高频快捷区(镜像快捷槽):一级列表之外的另一条直达路径,每枚芯片都要能追到命令
    quick: built ? quickActionItems() : [],
  };
}
