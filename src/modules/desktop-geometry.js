/// 画面按「等比适应」画进可见画布:远端分辨率与窗格比例不一致时(分屏、后端还没
/// 跟上 resize)在两侧留背景色,绝不横向/纵向拉伸 —— 拉伸会让窗口与文字比例失真,
/// 用户看到的桌面就是错的比例。返回 {scale, ox, oy} 供脏矩形复用同一套变换。
/// pane.view.scaleFit === false 时改为 1:1(native):画布已按桌面尺寸撑开,不缩放不留边。
export function fitRect(pane) {
  const dw = Math.max(1, pane?.desktop?.width || 0);
  const dh = Math.max(1, pane?.desktop?.height || 0);
  const cw = Math.max(1, pane?.canvas?.width || 1);
  const ch = Math.max(1, pane?.canvas?.height || 1);
  if (pane?.view?.scaleFit === false) {
    return { scale: Math.max(cw / dw, ch / dh), ox: 0, oy: 0 };
  }
  const scale = Math.min(cw / dw, ch / dh);
  return { scale, ox: (cw - dw * scale) / 2, oy: (ch - dh * scale) / 2 };
}

const isPositiveFinite = (value) => Number.isFinite(value) && value > 0;

/// 把视口坐标换算成远端桌面坐标(clamp 到桌面范围);尺寸或坐标无效时返回 null。
export function desktopPoint(pane, event) {
  if (!event || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) {
    return null;
  }
  const rect = pane?.canvas?.getBoundingClientRect?.();
  const dw = Number(pane?.desktop?.width);
  const dh = Number(pane?.desktop?.height);
  const cw = Number(pane?.canvas?.width);
  const ch = Number(pane?.canvas?.height);
  if (
    !rect
    || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)
    || !isPositiveFinite(rect.width) || !isPositiveFinite(rect.height)
    || !isPositiveFinite(dw) || !isPositiveFinite(dh)
    || !isPositiveFinite(cw) || !isPositiveFinite(ch)
  ) {
    return null;
  }
  // 先换到画布内部坐标,再按等比适应(P4 留边)反算回远端像素,否则点得越靠右偏得越多
  const canvasX = (event.clientX - rect.left) * (cw / rect.width);
  const canvasY = (event.clientY - rect.top) * (ch / rect.height);
  const { scale, ox, oy } = fitRect(pane);
  if (!isPositiveFinite(scale)) return null;
  const x = Math.min(dw - 1, Math.max(0, Math.floor((canvasX - ox) / scale)));
  const y = Math.min(dh - 1, Math.max(0, Math.floor((canvasY - oy) / scale)));
  return { x, y };
}
