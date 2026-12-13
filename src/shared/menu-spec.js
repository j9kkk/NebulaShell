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
/// 三条互斥口径(架构门禁 G-1 / G-7):
///   · PC_MENU_SPEC 是一棵「收拢式」树:一级严格 7 项(5 个领域子菜单 + 设置… + 更多 ▸),
///     共 44 条唯一命令,整棵树零重复;高频动作由顶部快捷芯片区(PC_QUICK_ACTIONS)
///     1 击直达,芯片是镜像快捷槽,不占一级名额、也不是命令的第二个归属;
///   · MAC_MENU_SPEC 是 7 栏 Apple HIG 菜单栏(原「窗口」栏 3 项低频操作合入「视图」),
///     共 41 条唯一命令,整棵树零重复。系统预定义项(Copy/Paste/全屏)已覆盖的动作
///     不再重复声明同名命令。
/// 纯数据 + 纯函数,不 import 任何模块。

export const SEP = '-';
const cmd = (id, extra = {}) => ({ cmd: id, ...extra });
const pre = (item, text) => ({ predefined: item, text });

/// PC 下拉菜单顶部的高频快捷芯片(1 击直达,不占一级列表名额)。
/// label 取自注册表文案(去掉省略号),icon 取注册表图标 —— 这里只声明顺序与归属。
export const PC_QUICK_ACTIONS = ['tab.new', 'tab.file.add', 'host.new', 'palette.open'];

/// PC 收拢树:一个下拉里的完整应用主菜单,一级严格 7 项。
/// 每个一级子菜单都带 icon/tooltip/keywords:一级 7 项在渲染树里全部有 SVG 图标
/// (验收标准 4),keywords 供菜单内过滤框命中中文名以外的英文/拼音别名。
export const PC_MENU_SPEC = [
  { submenu: '工作区与分屏', icon: 'layout', tooltip: '分屏、标签与工作区布局', keywords: ['workspace', 'split', 'pane', 'gongzuoqu', 'fenping'], items: [
    cmd('tab.new'), cmd('tab.file.add'), cmd('pane.split'), cmd('tab.rename'), SEP,
    cmd('tabs.list'), cmd('workspace.tile'), cmd('pane.reflow'), cmd('pane.zoom'), SEP,
    cmd('files.revealLastDownload'), SEP,
    cmd('workspace.close'),
  ] },
  { submenu: '终端与会话', icon: 'terminal', tooltip: '终端复制、会话与录制回放', keywords: ['terminal', 'session', 'copy', 'zhongduan', 'huihua'], items: [
    cmd('session.search'), cmd('term.copy'), cmd('term.paste'), cmd('term.selectAll'), cmd('session.clear'), SEP,
    cmd('session.reconnect'), cmd('session.disconnect'), cmd('session.readonly'), SEP,
    // 会话录制只有一个入口(session.record) + 回放(session.replay) + 录像文件夹,
    // 原「会话日志 / 开始录像」两条并列命令已合流,这里不再出现第二个录制入口。
    cmd('session.record'), cmd('session.replay'), cmd('session.log.folder'), SEP,
    cmd('tools.broadcast'), cmd('session.diagnose'),
  ] },
  { submenu: '主机与连接', icon: 'server', tooltip: '新建主机、主机库与云端导入导出', keywords: ['host', 'server', 'connect', 'zhuji', 'lianjie'], items: [
    cmd('host.new'), cmd('hosts.library'), SEP,
    cmd('cloud.import'), cmd('hosts.import'), cmd('hosts.export'), cmd('settings.fingerprints'), SEP,
    cmd('view.hostDensity'),
  ] },
  { submenu: '效率工具', icon: 'zap', tooltip: '命令面板、常用命令与批量执行', keywords: ['tools', 'palette', 'snippets', 'xiaolvgongju'], items: [
    cmd('palette.open'), cmd('tools.snippets'), cmd('session.history'), cmd('tools.batch'), cmd('tools.forwards'),
  ] },
  { submenu: '视图与面板', icon: 'panelLeft', tooltip: '侧栏、AI 助手、监控与全屏', keywords: ['view', 'panel', 'ai', 'shitu', 'mianban'], items: [
    cmd('panel.sidebar'), cmd('panel.ai'), cmd('panel.monitor'), SEP,
    cmd('window.fullscreen'),
  ] },
  // 一级第 6 项:设置直达(常用,不进「更多」)
  cmd('settings.open'),
  // 一级第 7 项:低频应用级入口收进「更多 ▸」,整棵树仍只有一条退出
  { submenu: '更多', icon: 'moreHorizontal', tooltip: '关于、检查更新与退出', keywords: ['more', 'about', 'update', 'quit', 'gengduo'], items: [
    cmd('app.about'), cmd('app.checkUpdate'), SEP, cmd('app.quit'),
  ] },
];

/// macOS 7 栏菜单栏(Apple HIG)。系统预定义项承担撤销/剪切/拷贝/粘贴/全选与全屏,
/// 原「窗口」栏的最小化/缩放合入「视图」;「前置全部窗口」不能再用系统预定义项
/// (arrangeInFront: 不会把最小化到 Dock 的窗口还原),改走命令 window.bringAllToFront。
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
  { submenu: '视图', role: 'window', items: [
    cmd('panel.sidebar'), cmd('panel.ai'), cmd('panel.monitor'), SEP,
    cmd('tabs.list'), cmd('workspace.tile'), cmd('pane.reflow'), cmd('pane.zoom'), SEP,
    pre('Fullscreen', '进入全屏'), SEP,
    pre('Minimize', '最小化'), pre('Maximize', '缩放'), SEP,
    cmd('window.bringAllToFront'),
  ] },
  { submenu: '会话', items: [
    cmd('session.reconnect'), cmd('session.disconnect'), SEP,
    cmd('session.readonly'), SEP,
    // 「会话」栏的录制闭环三件套:录制会话 → 会话回放 → 打开录像文件夹。
    cmd('session.record'), cmd('session.replay'), cmd('session.log.folder'), SEP,
    cmd('tools.broadcast'), cmd('session.diagnose'),
  ] },
  { submenu: '主机', items: [
    cmd('host.new'), cmd('hosts.library'), SEP,
    cmd('cloud.import'), cmd('hosts.import'), cmd('hosts.export'), SEP,
    cmd('settings.fingerprints'), SEP,
    cmd('tools.snippets'), cmd('session.history'), cmd('tools.batch'), cmd('tools.forwards'), SEP,
    cmd('view.hostDensity'),
  ] },
  { submenu: '帮助', role: 'help', items: [
    cmd('palette.open'),
  ] },
];

/// 右键菜单统一 5 组顺序(空组省略):① 常用编辑 → ② 文件操作 → ③ 视图/分屏
/// → ④ 复制/移动 → ⑤ 高级/危险操作。各模块只声明分组内容,分隔线由 ctxSections 补,
/// 保证所有右键菜单的分组顺序与空组处理只有一处实现。
export const CTX_GROUPS = ['常用编辑', '文件操作', '视图/分屏', '复制/移动', '高级/危险操作'];

/// 把若干组菜单项合成一条菜单列表:丢掉空组(含只含 falsy 的组),组间补一条分隔线,
/// 首尾不留孤立分隔线。调用方无需再手写 '-'。
export function ctxSections(sections) {
  const out = [];
  for (const section of sections) {
    const list = (section || []).flat(1).filter(Boolean);
    if (!list.length) continue;
    if (out.length) out.push(SEP);
    out.push(...list);
  }
  return out;
}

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

/// 一级菜单项数(子菜单标题与根层命令项都算一项;分隔线不算)。
export function menuRootCount(spec) {
  return spec.filter((node) => node !== SEP).length;
}