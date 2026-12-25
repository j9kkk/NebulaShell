// 主机侧栏搜索输入防抖(#host-search):连续快速输入合并为一次 renderHosts,
// 避免百台级列表逐键全量重建 DOM;清空输入或回车立即刷新。
import { $ } from '../core.js';
import { renderHosts } from '../hosts.js';
import { isImeKeydown } from '../../shared/ime.js';

export const HOST_SEARCH_DEBOUNCE_MS = 120;

/// 绑定 #host-search:返回 { schedule, flush, cancel } 供清空钮取消待派发渲染。
export function bindHostSearch(render = renderHosts, wait = HOST_SEARCH_DEBOUNCE_MS) {
  const input = $('#host-search');
  if (!input) return null;
  let timer = null;
  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      render();
    }, wait);
  };
  const flush = () => {
    cancel();
    render();
  };
  input.addEventListener('input', (e) => {
    const value = e?.target?.value ?? input.value ?? '';
    if (!String(value).trim()) flush();
    else schedule();
  });
  input.addEventListener('keydown', (e) => {
    if (isImeKeydown(e)) return;
    if (e.key !== 'Enter') return;
    e.preventDefault?.();
    flush();
  });
  return { schedule, flush, cancel };
}
