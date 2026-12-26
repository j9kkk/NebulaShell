// Tauri 环境下的 window.nebula 适配层:与 Electron preload 契约一致
// Electron 下 preload 已定义 window.nebula,本脚本自动跳过
(function () {
  if (window.nebula) return;
  const tauri = window.__TAURI__;
  if (!tauri) return;
  const map = (c) => String(c).replace(/:/g, '__');
  // 主文档凭据:原生响应钩子注入到 <head> 的 meta(先于任何脚本)。缺失时不带 pageNonce,
  // 由原生侧对 AiLink 做有界失败;其他通道不依赖它。
  const pageNonce = () => {
    const meta = document.querySelector('meta[name="nebula-page-nonce"]');
    const value = meta && meta.getAttribute('content');
    return value ? value : null;
  };
  window.nebula = {
    invoke: (channel, payload) => {
      const args = {
        channel: map(channel),
        payload: payload === undefined ? null : payload,
      };
      const nonce = pageNonce();
      if (nonce) args.pageNonce = nonce;
      return tauri.core.invoke('nebula_invoke', args);
    },
    // 仅测试模式:主窗口跟随所有 Space 并聚焦(e2e 可见性预检用)
    testPinWindow: () => tauri.core.invoke('nebula_test_pin_window'),
    // 还原并前置全部窗口:系统 arrangeInFront: 不会把最小化到 Dock 的窗口拉回来,
    // 所以菜单栏「视图 › 前置全部窗口」走这条原生命令
    bringAllToFront: () => tauri.core.invoke('nebula_bring_all_windows_to_front'),
    // 原生窗口外观('light' | 'dark')跟随主题,macOS 红绿灯按它绘制深/浅款
    setAppearance: (theme) => tauri.core.invoke('nebula_set_appearance', { theme }),
    on: (channel, cb) => {
      let un = null;
      let cancelled = false;
      const dispose = (fn) => {
        if (typeof fn !== 'function') return;
        try {
          const ret = fn();
          if (ret && typeof ret.catch === 'function') ret.catch(() => {});
        } catch { /* ignore unlisten failure */ }
      };
      try {
        Promise.resolve(
          tauri.event.listen(map(channel), (e) => {
            if (!cancelled) cb(e.payload);
          }),
        ).then(
          (u) => {
            if (cancelled) {
              dispose(u);
              return;
            }
            un = u;
          },
          () => { /* ignore listen failure to prevent unhandled rejection */ },
        );
      } catch { /* ignore synchronous listen failure */ }
      return () => {
        if (cancelled) return;
        cancelled = true;
        if (un) {
          const fn = un;
          un = null;
          dispose(fn);
        }
      };
    },
    platform: navigator.userAgent.includes('Mac')
      ? 'darwin'
      : navigator.userAgent.includes('Win')
        ? 'windows'
        : 'linux',
  };
})();
