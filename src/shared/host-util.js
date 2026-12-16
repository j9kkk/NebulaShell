// 主机纯工具:HTML 转义、分组名与地址标签。独立于 hosts.js 以便各模块直接引用,
// 不把主机列表/编辑弹窗整块拖进无关模块的导入图。

export const PROVIDER_LABEL = { tencent: '腾讯云', lighthouse: '腾讯云轻量', aliyun: '阿里云' };

/// h.group 为空且非云主机时的兜底分组名。导出常量供主机库等处引用,
/// 避免各处硬编码中文字面量。
export const DEFAULT_GROUP = '我的主机';

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function groupOf(h) {
  return h.group || (h.cloud ? PROVIDER_LABEL[h.cloud.provider] || h.cloud.provider : '') || DEFAULT_GROUP;
}

/// 主机地址显示:VNC 密码模式等无名主机(空用户名)不显示前导 `@`。
export function hostAddressLabel(h) {
  const host = String(h?.host ?? '');
  const port = h?.port ?? '';
  return h?.username ? `${h.username}@${host}:${port}` : `${host}:${port}`;
}
