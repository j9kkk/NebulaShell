// ai-agent-ui 公共 DOM 小工具：步骤标题/路径/授权/聚焦判定与菜单键盘导航。
import { icon } from '../../shared/icons.js';
import { $ } from '../core.js';

export const TOOL_ICONS = {
  exec: 'terminal', read_terminal: 'terminal', read_file: 'file', tail_file: 'file', search_file: 'search',
  list_dir: 'folder', file_size: 'info', read_journal: 'listChecks', host_info: 'info', edit_file: 'file',
};

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

export function btn(text, cls) {
  const b = el('button', cls, text);
  b.type = 'button';
  return b;
}

export function stepTitle(step) {
  const a = step.args || {};
  switch (step.tool) {
    case 'exec': return ['执行', a.cmd || ''];
    case 'read_file': return ['读取', (a.path || '') + (a.offset ? `（第 ${a.offset} 字节起）` : '')];
    case 'tail_file': return ['查看末尾', (a.path || '') + (a.lines ? ` · ${a.lines} 行` : '')];
    case 'search_file': return ['搜索', `${a.path || ''} · “${a.pattern ?? ''}”`];
    case 'list_dir': return ['列出目录', a.path || ''];
    case 'file_size': return ['查看大小', a.path || ''];
    case 'read_journal': return ['读取系统日志', [a.unit, a.since, a.grep].filter(Boolean).join(' · ')];
    case 'host_info': return ['识别主机环境', ''];
    case 'read_terminal': return ['读取终端', a.lines ? `最近 ${a.lines} 行` : '最近输出'];
    case 'edit_file': return ['修改配置', a.path || ''];
    default: return [step.tool, ''];
  }
}

export const PATH_TOOLS = new Set(['read_file', 'tail_file', 'search_file', 'list_dir', 'file_size', 'edit_file']);

export function splitPath(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('/');
  if (i <= 0) return { dir: '', file: s };
  return { dir: s.slice(0, i + 1), file: s.slice(i + 1) };
}

export function shortSha(sha, keep = 12) {
  const s = String(sha || '');
  return s ? s.slice(0, keep) + '…' : '—';
}

export function baseName(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

export function fmtSecs(ms) {
  return ms >= 10_000 ? Math.round(ms / 1000) + ' 秒' : (ms / 1000).toFixed(1) + ' 秒';
}

export function grantItems(v) {
  return (Array.isArray(v) ? v : v ? [v] : []).filter((a) => a?.keys?.length);
}

export function grantText(items, sep = ' · ') {
  return items.map((a) => `${a.label}${sep}${a.keys.join('、')}`).join('；');
}

export function aiPanelFocused() {
  const panel = $('#ai-panel');
  return !!(panel && document.activeElement && panel.contains(document.activeElement));
}

export function iconBox(cls, name, size) {
  const box = el('span', cls);
  box.innerHTML = icon(name, { size });
  return box;
}

export function menuKeydown(e, menu, itemSelector, { onClose } = {}) {
  if (!e || !menu || menu.classList.contains('hidden')) return;
  const key = e.key;
  if (key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    onClose?.({ focusTrigger: true });
    return;
  }
  if (key === 'Tab') {
    onClose?.();
    return;
  }
  const items = Array.from(menu.querySelectorAll(itemSelector));
  if (!items.length) return;
  const activeEl = document.activeElement;
  const currentIndex = items.indexOf(activeEl);
  if (key === 'ArrowDown' || key === 'Down') {
    e.preventDefault();
    items[(currentIndex + 1) % items.length]?.focus();
  } else if (key === 'ArrowUp' || key === 'Up') {
    e.preventDefault();
    items[(currentIndex - 1 + items.length) % items.length]?.focus();
  } else if ((key === 'Enter' || key === ' ') && items.includes(activeEl)) {
    e.preventDefault();
    activeEl.click();
  }
}

