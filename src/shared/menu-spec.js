/// 菜单声明树(唯一来源 SSOT):Windows/Linux 的收拢式应用主菜单(menubar.js)与
/// macOS 原生菜单栏(native-menu.js)都只消费这一份,不各自拼接。
///
/// 节点形态:
///   { cmd }                    命令项(名称/键位/勾选/禁用原因运行时取自注册表)
///   { predefined, text }       macOS 系统预定义项(只在 mac)
///   '-'                        分隔线
///   { submenu, items, role? }  子菜单(role 只对 macOS 生效)
/// only: 'mac' | 'pc' 把一个节点限定在单平台;specFor() 清理后输出该平台的树。
///
/// 两条互斥口径(架构门禁 G-1):
///   · PC_MENU_SPEC 是一棵「收拢式」树:根层只放 3 条高频直达命令 + 4 个领域
///     子菜单 + 设置/关于/检查更新 + 唯一退出,共 44 条唯一命令,整棵树零重复;
///   · MAC_MENU_SPEC 是 8 栏 Apple HIG 菜单栏,共 41 条唯一命令,整棵树零重复。
///     系统预定义项(Copy/Paste/全屏)已覆盖的动作不再重复声明同名命令。
/// 纯数据 + 纯函数,不 import 任何模块。

export const SEP = '-';
const cmd = (id, extra = {}) => ({ cmd: id, ...extra });
const pre = (item, text) => ({ predefined: item, text });

/// PC 收拢树:一个下拉里的完整应用主菜单。
export const PC_MENU_SPEC = [
  // 根层顶区:3 条最高频动作,一次点击直达(不藏进子菜单)
  cmd('tab.new'), cmd('host.new'), cmd('palette.open'),
  SEP,
  { submenu: '工作区与分屏', items: [
    cmd('pane.split'), cmd('tab.file.add'), cmd('tab.rename'), SEP,
    cmd('tabs.list'), cmd('workspace.tile'), cmd('pane.reflow'), cmd('pane.zoom'), SEP,
    cmd('files.revealLastDownload'), SEP,
    cmd('workspace.close'),
  ] },
  { submenu: '终端与会话', items: [
    cmd('session.search'), cmd('term.copy'), cmd('term.paste'), cmd('term.selectAll'), cmd('session.clear'), SEP,
    cmd('session.reconnect'), cmd('session.disconnect'), cmd('session.readonly'), cmd('session.log'), cmd('session.log.folder'), cmd('session.replay'), cmd('session.record'), SEP,
    cmd('tools.broadcast'), cmd('session.diagnose'),
  ] },
  { submenu: '主机与工具', items: [
    cmd('hosts.library'), cmd('cloud.import'), cmd('hosts.import'), cmd('hosts.export'), cmd('settings.fingerprints'), SEP,
    cmd('tools.snippets'), cmd('session.history'), cmd('tools.batch'), cmd('tools.forwards'), SEP,
    cmd('view.hostDensity'),
  ] },
  { submenu: '视图与面板', items: [
    cmd('panel.sidebar'), cmd('panel.ai'), cmd('panel.monitor'), SEP,
    cmd('window.fullscreen'),
  ] },
  SEP,
  // 根层底区:应用级低频入口(检查更新紧贴关于,菜单树只在这里出现各一次)
  cmd('settings.open'), cmd('app.about'), cmd('app.checkUpdate'),
  SEP,
  // 根层末区:整棵树的唯一退出
  cmd('app.quit'),
];

/// macOS 8 栏菜单栏(Apple HIG)。系统预定义项承担撤销/剪切/拷贝/粘贴/全选与全屏,
/// 命令面板只保留「帮助」一处,AI 面板内的微操作不进原生菜单。
export const MAC_MENU_SPEC = [
  { submenu: 'NebulaShell', items: [
    cmd('app.about'), cmd('app.checkUpdate'), SEP,
    cmd('settings.open'), SEP,
    pre('Services', '服务'), SEP,
    pre('Hide', '隐藏 NebulaShell'), pre('HideOthers', '隐藏其他'), pre('ShowAll', '全部显示'), SEP,
    cmd('app.quit'),
  ] },
  { submenu: '文件', items: [
    cmd('tab.new'), cmd('tab.rename'), SEP,
    cmd('pane.split'), cmd('tab.file.add'), SEP,
    cmd('files.revealLastDownload'), SEP,
    cmd('workspace.close'), cmd('window.close'),
  ] },
  { submenu: '编辑', items: [
    pre('Undo', '撤销'), pre('Redo', '重做'), SEP,
    pre('Cut', '剪切'), pre('Copy', '拷贝'), pre('Paste', '粘贴'), pre('SelectAll', '全选'), SEP,
    cmd('session.search'), cmd('session.clear'),
  ] },
  { submenu: '视图', items: [
    cmd('panel.sidebar'), cmd('panel.ai'), cmd('panel.monitor'), SEP,
    cmd('tabs.list'), cmd('workspace.tile'), cmd('pane.reflow'), cmd('pane.zoom'), SEP,
    pre('Fullscreen', '进入全屏'),
  ] },
  { submenu: '主机', items: [
    cmd('host.new'), cmd('hosts.library'), SEP,
    cmd('cloud.import'), cmd('hosts.import'), cmd('hosts.export'), SEP,
    cmd('settings.fingerprints'), SEP,
    cmd('tools.snippets'), cmd('session.history'), cmd('tools.batch'), cmd('tools.forwards'), SEP,
    cmd('view.hostDensity'),
  ] },
  { submenu: '会话', items: [
    cmd('session.reconnect'), cmd('session.disconnect'), SEP,
    cmd('session.readonly'), cmd('session.log'), cmd('session.log.folder'), cmd('session.replay'), cmd('session.record'), SEP,
    cmd('tools.broadcast'), cmd('session.diagnose'),
  ] },
  { submenu: '窗口', role: 'window', items: [
    pre('Minimize', '最小化'), pre('Maximize', '缩放'), SEP,
    pre('BringAllToFront', '前置全部窗口'),
  ] },
  { submenu: '帮助', role: 'help', items: [
    cmd('palette.open'),
  ] },
];

const SPECS = { pc: PC_MENU_SPEC, mac: MAC_MENU_SPEC };

/// 清掉非本平台的节点,收拢开头/结尾/连续的分隔线(声明树本身是干净的,
/// 这一步保证 only 过滤后也不会留下孤立分隔线)。
function tidy(items, platform) {
  const out = [];
  for (const item of items) {
    if (item !== SEP && item.only && item.only !== platform) continue;
    if (item === SEP && (!out.length || out.at(-1) === SEP)) continue;
    out.push(item.items ? { ...item, items: tidy(item.items, platform) } : item);
  }
  while (out.at(-1) === SEP) out.pop();
  return out;
}

/// 某平台('pc' | 'mac')的声明树。传入 spec 可对任意自定义树套同一条清理规则。
export function specFor(platform, spec = SPECS[platform]) {
  if (!spec) throw new Error(`specFor: 未知平台 ${platform}`);
  return tidy(spec, platform);
}

/// 展平整棵树里的命令 id(含重复,用于唯一性门禁 G-1)。
export function menuCommandList(spec) {
  const out = [];
  const walk = (items) => {
    for (const it of items) {
      if (it.cmd) out.push(it.cmd);
      if (it.items) walk(it.items);
    }
  };
  walk(spec);
  return out;
}

/// 菜单树里出现的全部命令 id(去重,用于可达性测试)。
export function menuCommandIds(spec) {
  return [...new Set(menuCommandList(spec))];
}
