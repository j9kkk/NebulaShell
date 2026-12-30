const hasOwn = Object.prototype.hasOwnProperty;

export const TOOL_ICONS = Object.freeze({
  exec: 'terminal', read_terminal: 'terminal', read_file: 'file', tail_file: 'file', search_file: 'search',
  list_dir: 'folder', file_size: 'info', read_journal: 'listChecks', host_info: 'info', edit_file: 'file',
});

export const PATH_TOOLS = new Set(['read_file', 'tail_file', 'search_file', 'list_dir', 'file_size', 'edit_file']);

/// 兼容老 WebView（无 Object.hasOwn）且阻断原型键（constructor/toString/__proto__ 等）的图标查表。
export function toolIconName(tool, fallback = 'file') {
  return typeof tool === 'string' && hasOwn.call(TOOL_ICONS, tool) ? TOOL_ICONS[tool] : fallback;
}
