// 主机选择器的搜索口径(SPEC §6.1):主机名 / IP(含用户名) / 目录 / 标签 一处定义。
// 菜单数据(getTargetMenuData)在进入渲染前就按它过滤,渲染层用同一个函数复筛 ——
// 两处各写一份曾导致「搜标签在数据层就被筛光,渲染层再匹配也救不回来」。

/// 归一化成可搜索的文本:名称、地址、目录、标签(标签单独拼接,不受 address 格式影响)。
export function hostSearchText(host) {
  const tags = Array.isArray(host?.tags) ? host.tags : [];
  return [
    host?.name || '',
    host?.address || '',
    host?.group || '',
    tags.join(' '),
  ].join(' ').toLowerCase();
}

/// 空查询恒命中;其余按包含匹配(大小写不敏感)。
export function hostMatchesQuery(host, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  return hostSearchText(host).includes(q);
}
