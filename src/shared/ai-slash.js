// 行首 `/` 的斜杠指令（P1 · D2-5 前段）。
//
// 与 `@` 候选共用 `#ai-mention-pop`：同一套浮层、同一套 ↑↓ / Enter / Esc。
// 两类指令:
// - 模板指令(kind 缺省 = template):选中后把模板填进输入框(不是直接发送)——
//   用户还要补主机/路径/时间范围。
// - 动作指令(kind: 'action'):选中即执行,清掉行首 `/...` 片段,不往输入框填东西
//   (如 `/compact` 压缩较早对话)。

export const SLASH_COMMANDS = [
  {
    id: 'diag',
    name: '/diag',
    label: '故障诊断',
    hint: '从现象到验证步骤的结构化排障',
    template: '请帮我做一次故障诊断。\n现象：\n影响范围（主机/服务/时间）：\n最近变更：\n请按「可能原因 → 验证命令 → 判定标准」的结构给出排障步骤，并标出哪些命令是只读的。',
  },
  {
    id: 'log',
    name: '/log',
    label: '日志分析',
    hint: '定位错误日志的根因与时间线',
    template: '请分析以下日志，按时间线梳理异常，指出最先出现的根因事件与被连带影响的组件，并给出下一步要看的日志路径与过滤命令（只读）：\n```\n\n```',
  },
  {
    id: 'health',
    name: '/health',
    label: '健康巡检',
    hint: 'CPU/内存/磁盘/服务一次性体检',
    template: '请对目标主机做一次健康巡检：CPU 与负载、内存与 swap、磁盘使用率与 inode、关键服务状态、最近重启记录。\n请按「检查项 → 命令（只读）→ 判定阈值 → 建议」列成表格。',
  },
  {
    id: 'diff',
    name: '/diff',
    label: '配置对比',
    hint: '同一路径配置逐台比对差异',
    template: '请比对以下配置文件/主机的差异，按差异项列出影响与风险，并给出回滚方式（先不要修改任何文件）：\n路径：\n主机：',
  },
  {
    id: 'script',
    name: '/script',
    label: '生成安全脚本',
    hint: '带幂等与回滚说明的脚本',
    template: '请生成一个安全、可重复执行的运维脚本，要求：\n1. 执行前做环境与前置条件检查；\n2. 幂等（重复执行不产生副作用）；\n3. 附带回滚步骤；\n4. 每一步有中文注释。\n目标：',
  },
  {
    id: 'compact',
    name: '/compact',
    label: '压缩对话',
    hint: '摘要较早轮次，释放上下文空间',
    kind: 'action',
  },
];

/// 按输入片段（`/d`、`/di`…）匹配斜杠指令；`/` 单独输入时返回全部。
export function matchSlashCommands(query = '') {
  const q = String(query || '').replace(/^\//, '').trim().toLowerCase();
  if (!q) return [...SLASH_COMMANDS];
  return SLASH_COMMANDS.filter((c) => c.id.startsWith(q) || c.label.includes(q) || c.name.slice(1).startsWith(q));
}

export function slashById(id) {
  return SLASH_COMMANDS.find((c) => c.id === id || c.name === id || c.name === `/${id}`) || null;
}
