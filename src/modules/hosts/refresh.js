// 主机库刷新:重取列表 → 自愈错误分组 → 重绘侧栏 → 广播变更事件。
// renderHosts 通过注入回调避免 refresh ↔ sidebar 循环依赖。
import { api, state } from '../core.js';
import { healStarGroup } from './prefs.js';

let renderList = null;

/// 由 hosts/sidebar.js 在模块初始化时注入 renderHosts。
export function setHostListRenderer(fn) {
  renderList = fn;
}

export async function refreshHosts() {
  state.hosts = await api('hosts:list');
  await healStarGroup();
  renderList?.();
  // 主机库弹窗、收藏计数等订阅这一个事件,避免各处各自轮询
  document.dispatchEvent(new Event('nebula:hosts-changed'));
}
