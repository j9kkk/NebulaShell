// 轻量防抖工具:AI 输入框 Token 估算(150ms)与会话抽屉搜索(120ms)共用。
// 单测直接覆盖合并/取消/清空即刷语义,模块侧只做绑定。

export function createDebouncer(fn, delayMs) {
  let timer = null;
  const debounced = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, delayMs);
  };
  debounced.cancel = () => {
    if (timer) { clearTimeout(timer); timer = null; }
  };
  debounced.pending = () => !!timer;
  return debounced;
}

/// 搜索类输入的统一语义:非空 → 防抖合并重绘;清空(或全空白) → 取消防抖并立即重绘。
export function runSearchDebounced(debouncer, render, raw) {
  const value = String(raw ?? '');
  if (!value.trim()) {
    debouncer.cancel();
    render('');
    return 'immediate';
  }
  debouncer(value);
  return 'debounced';
}
