// AI 过程微加载器与实时耗时计时器（Wave B0 / B1）。

const TICK_MS = 100;
const CHEVRON_STEP_MS = 90;

function setCssVar(el, name, value) {
  if (!el?.style) return;
  if (typeof el.style.setProperty === 'function') el.style.setProperty(name, value);
  else el.style[name] = value;
}

/// 构建 3×3 像素波前微加载器（drive 方块 / dots 圆点），使用 chevron 波前延迟公式。
export function createPixelLoader({ variant = 'drive' } = {}) {
  const root = document.createElement('span');
  const kind = variant === 'dots' ? 'dots' : 'drive';
  root.className = 'nb-pixel-loader';
  if (root.dataset) root.dataset.variant = kind;
  root.setAttribute?.('data-variant', kind);
  root.setAttribute?.('aria-hidden', 'true');
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const cell = document.createElement('span');
      setCssVar(cell, '--delay', `${(c + Math.abs(r - 1)) * CHEVRON_STEP_MS}ms`);
      if (typeof root.appendChild === 'function') root.appendChild(cell);
      else root.append?.(cell);
    }
  }
  return root;
}

/// 格式化经过毫秒数：< 60s 输出 `0.0s`，>= 60s 输出 `1m 02.3s`。
export function formatElapsed(ms) {
  const safe = Math.max(0, Number.isFinite(ms) ? ms : 0);
  const totalTenths = Math.floor(safe / 100);
  if (totalTenths < 600) return `${(totalTenths / 10).toFixed(1)}s`;
  const mins = Math.floor(totalTenths / 600);
  const secs = ((totalTenths % 600) / 10).toFixed(1).padStart(4, '0');
  return `${mins}m ${secs}s`;
}

/// 以 100ms 节拍更新耗时文本；当元素脱离文档（!el.isConnected）时自动清表。
export function startElapsedTimer(el, startedAt = Date.now()) {
  if (!el) return () => {};
  const origin = Number.isFinite(startedAt) ? startedAt : Date.now();
  let stopped = false;
  let timer = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer != null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const render = () => {
    el.textContent = formatElapsed(Date.now() - origin);
  };

  render();
  timer = setInterval(() => {
    if (stopped) return;
    if ('isConnected' in el && !el.isConnected) {
      stop();
      return;
    }
    render();
  }, TICK_MS);

  return stop;
}
