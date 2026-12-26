// 合并非 snippets 的 settings:save 响应：
// 常用命令维护独立的串行保存队列与权威基线；其他设置分区（常规/终端/录制/快捷键/AI/切换模型）
// 即使收到较旧的完整 settings 响应，也不得用旧快照覆盖当前已提交的 snippets。
export function mergeSettingsPreservingSnippets(current, incoming) {
  if (!incoming || typeof incoming !== 'object') return incoming;
  if (current && Array.isArray(current.snippets)) {
    return { ...incoming, snippets: current.snippets };
  }
  return incoming;
}
