// docs/menu-conventions.md 的可执行摘要:改名表(§6)、省略号判定(§2 E7)、
// 键位终态表(§7.1)。回归测试(tests/menu-conventions.test.mjs)与渲染验收脚本
// (reports/menu-verify-2026-11-02/verify.mjs)共用这一份,避免两边各写一张表。

// id → [canonical 文案, 菜单面是否追加「…」]
export const CONVENTIONS = {
  'palette.open': ['命令面板', true],
  'settings.open': ['设置', true],
  'app.about': ['关于 NebulaShell', false],
  'app.checkUpdate': ['检查更新', true],
  'window.close': ['关闭窗口', false],
  'app.quit': ['退出 NebulaShell', false],
  'window.fullscreen': ['全屏', false],
  'term.copy': ['复制', false],
  'term.paste': ['粘贴', false],
  'term.selectAll': ['全选', false],
  'tab.new': ['新建标签', false],
  'tab.rename': ['重命名标签', true],
  'pane.split': ['分屏', false],
  'tab.file.add': ['新增文件分屏', false],
  'files.revealLastDownload': ['在文件夹中显示最近下载', false],
  'pane.zoom': ['放大或还原窗格', false],
  'pane.reflow': ['整理标签分屏', false],
  'tabs.list': ['全部标签', false],
  'workspace.tile': ['标签平铺', false],
  'workspace.close': ['关闭窗格或标签', false],
  'panel.sidebar': ['主机侧栏', false],
  'panel.monitor': ['主机监控', false],
  'ai.newThread': ['新建 AI 对话', false],
  'ai.cycleEffort': ['切换思考强度', false],
  'session.history': ['命令历史', true],
  'tools.snippets': ['常用命令', true],
  'session.search': ['在终端中查找', true],
  'session.clear': ['清屏', false],
  'session.reconnect': ['重新连接', false],
  'session.disconnect': ['断开连接', false],
  'session.readonly': ['只读模式', false],
  'session.log': ['会话日志', false],
  'session.log.folder': ['打开日志文件夹', false],
  'session.replay': ['回放录像', true],
  'session.record': ['开始录像', false],
  'session.diagnose': ['用 AI 诊断报错', false],
  'tools.broadcast': ['广播输入', true],
  'tools.batch': ['批量执行', true],
  'tools.forwards': ['端口转发', true],
  'host.new': ['新建主机', true],
  'cloud.import': ['从云导入', true],
  'hosts.import': ['导入主机', true],
  'hosts.export': ['导出主机', true],
  'settings.fingerprints': ['主机指纹', true],
  'hosts.library': ['主机库', true],
  'view.hostDensity': ['紧凑列表', false],
  'panel.ai': ['AI 助手', false],
};

// 动态文案白名单(N5):canonical + 允许的变体
export const DYNAMIC = {
  'app.checkUpdate': ['检查更新', '检查更新 (有新版本)'],
  'pane.zoom': ['放大或还原窗格', '放大窗格', '还原窗格'],
  'workspace.close': ['关闭窗格或标签', '关闭窗格', '关闭标签'],
  'tools.broadcast': ['广播输入', '停止广播'],
  'session.record': ['开始录像', '停止录像'],
};

// 曝光层级:组件内微操作(localOnly)只在命令面板/快捷键/所属面板出现,
// 严禁进全局主菜单。这是 G-2 的数据源。
export const LOCAL_ONLY = ['ai.newThread', 'ai.cycleEffort'];

// 顶部高频快捷区(M3):镜像快捷槽 —— 渲染成一排芯片,不占一级菜单名额,
// 也不构成命令的第二归属(每枚芯片指向的命令本就在主菜单树里)。
export const QUICK_ACTIONS = ['tab.new', 'tab.file.add', 'host.new', 'palette.open'];

// 右键菜单固定 5 组顺序(M3,§8):空组省略、组间恰好一条分隔线、单组 ≤ 5 项。
export const CTX_GROUP_ORDER = ['常用编辑', '文件操作', '视图/分屏', '复制/移动', '高级/危险操作'];

// 一级信息架构终态(M3,§9):PC 收拢式 7 项 / macOS 原生 7 栏。
export const PC_ROOT = ['工作区与分屏', '终端与会话', '主机与连接', '效率工具', '视图与面板', '设置', '更多'];
export const MAC_COLUMNS = ['NebulaShell', '文件', '编辑', '视图', '会话', '主机', '帮助'];

// 主键位的显示形式 [macOS, Windows, Linux](§7.1)
export const ACCEL = {
  'tab.new': ['⌘T', 'Ctrl+Shift+T', 'Ctrl+Shift+T'],
  'workspace.close': ['⌘W', 'Ctrl+Shift+W', 'Ctrl+Shift+W'],
  'session.search': ['⌘F', 'Ctrl+Shift+F', 'Ctrl+Shift+F'],
  'pane.split': ['⌘D', 'Ctrl+Shift+D', 'Ctrl+Shift+D'],
  'pane.zoom': ['⌘⇧↵', 'Ctrl+Shift+Enter', 'Ctrl+Shift+Enter'],
  'tab.switch': ['⌘1…⌘9', 'Ctrl+1…Ctrl+9', 'Ctrl+1…Ctrl+9'],
  'files.selectAll': ['⌘A', 'Ctrl+A', 'Ctrl+A'],
  'term.copy': ['⌘C', 'Ctrl+C', 'Ctrl+Shift+C'],
  'term.paste': ['⌘V', 'Ctrl+V', 'Ctrl+Shift+V'],
  'term.selectAll': ['⌘A', 'Ctrl+Shift+A', 'Ctrl+Shift+A'],
  'palette.open': ['⌘⇧P', 'Ctrl+Shift+P', 'Ctrl+Shift+P'],
  'palette.connectNewTab': ['⌘↵', 'Ctrl+Enter', 'Ctrl+Enter'],
  'settings.open': ['⌘,', 'Ctrl+,', 'Ctrl+,'],
  'session.clear': ['⌘K', '', ''],
  'panel.sidebar': ['⌘B', 'Ctrl+Shift+B', 'Ctrl+Shift+B'],
  'panel.ai': ['⌘⌥B', 'Ctrl+Shift+Alt+B', 'Ctrl+Shift+Alt+B'],
  'ai.newThread': ['⌘N', 'Ctrl+Shift+N', 'Ctrl+Shift+N'],
  'ai.cycleEffort': ['⌘⌥E', 'Ctrl+Shift+Alt+E', 'Ctrl+Shift+Alt+E'],
  'session.history': ['⌘⇧H', 'Ctrl+Shift+H', 'Ctrl+Shift+H'],
  'tools.snippets': ['⌘⇧S', 'Ctrl+Shift+S', 'Ctrl+Shift+S'],
  'window.fullscreen': ['', 'F11', 'F11'],
  'host.new': ['⌘⇧N', 'Ctrl+Shift+Alt+N', 'Ctrl+Shift+Alt+N'],
  'tab.rename': ['F2', 'F2', 'F2'],
  'tab.file.add': ['⌘⇧E', 'Ctrl+Shift+E', 'Ctrl+Shift+E'],
  'tabs.list': ['⌘⌥L', 'Ctrl+Shift+Alt+L', 'Ctrl+Shift+Alt+L'],
  'workspace.tile': ['⌘⌥T', 'Ctrl+Shift+Alt+T', 'Ctrl+Shift+Alt+T'],
  'pane.reflow': ['⌘⌥R', 'Ctrl+Shift+Alt+R', 'Ctrl+Shift+Alt+R'],
  'session.reconnect': ['⌘⇧R', 'Ctrl+Shift+R', 'Ctrl+Shift+R'],
  'session.readonly': ['⌘⇧L', 'Ctrl+Shift+L', 'Ctrl+Shift+L'],
  'session.log': ['⌘⇧J', 'Ctrl+Shift+J', 'Ctrl+Shift+J'],
  'session.diagnose': ['⌘⌥D', 'Ctrl+Shift+Alt+D', 'Ctrl+Shift+Alt+D'],
  'tools.broadcast': ['⌘⇧G', 'Ctrl+Shift+G', 'Ctrl+Shift+G'],
  'tools.forwards': ['⌘⌥F', 'Ctrl+Shift+Alt+F', 'Ctrl+Shift+Alt+F'],
  'window.close': ['⌘⇧W', '', ''],
  'app.quit': ['⌘Q', '', ''],
};

// macOS 原生菜单加速键(muda 写法,修饰键按 spec 书写顺序输出):菜单里显示了
// 键位的项必须转得出这一串,否则 AppKit 侧静默无键(§6.3 / S7)。
// 注:AppKit 自己按 ⌘⌃⌥⇧ 顺序画符号,与这里的书写顺序无关 —— 用户看到的是
// accel() 渲染的那一列(§7.1)。
export const MAC_ACCELERATOR = {
  'palette.open': 'CmdOrCtrl+Shift+P',
  'settings.open': 'CmdOrCtrl+Comma',
  'window.close': 'CmdOrCtrl+Shift+W',
  'app.quit': 'CmdOrCtrl+Q',
  'tab.new': 'CmdOrCtrl+T',
  'tab.rename': 'F2',
  'pane.split': 'CmdOrCtrl+D',
  'tab.file.add': 'CmdOrCtrl+Shift+E',
  'pane.zoom': 'CmdOrCtrl+Shift+Enter',
  'pane.reflow': 'Alt+CmdOrCtrl+R',
  'tabs.list': 'Alt+CmdOrCtrl+L',
  'workspace.tile': 'Alt+CmdOrCtrl+T',
  'workspace.close': 'CmdOrCtrl+W',
  'panel.sidebar': 'CmdOrCtrl+B',
  'panel.ai': 'Alt+CmdOrCtrl+B',
  'ai.newThread': 'CmdOrCtrl+N',
  'ai.cycleEffort': 'Alt+CmdOrCtrl+E',
  'session.history': 'CmdOrCtrl+Shift+H',
  'tools.snippets': 'CmdOrCtrl+Shift+S',
  'session.search': 'CmdOrCtrl+F',
  'session.clear': 'CmdOrCtrl+K',
  'session.reconnect': 'CmdOrCtrl+Shift+R',
  'session.readonly': 'CmdOrCtrl+Shift+L',
  'session.log': 'CmdOrCtrl+Shift+J',
  'session.diagnose': 'Alt+CmdOrCtrl+D',
  'tools.broadcast': 'CmdOrCtrl+Shift+G',
  'tools.forwards': 'Alt+CmdOrCtrl+F',
  'host.new': 'CmdOrCtrl+Shift+N',
};
