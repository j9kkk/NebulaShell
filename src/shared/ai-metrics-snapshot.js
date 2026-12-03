// 监控指标 → 一行轻量摘要（供「带指标快照问 AI」的 snap chip 与单测共用）。
//
// 只做纯计算，不碰 DOM / state：摘要要同时说明「当前值」和「趋势」（峰值 + 均值），
// 否则模型拿到 CPU 96% 也无法判断是刚飙起来还是长期高负载。

const pctOf = (v) => (v == null || !Number.isFinite(Number(v)) ? null : `${Math.round(Number(v))}%`);
const avgOf = (list) => (list.length ? list.reduce((a, b) => a + Number(b), 0) / list.length : null);

/// host 形如 `{ name, addr, metrics: { cpuPct, memPct, diskPct }, hist: { cpu: [], mem: [] } }`。
/// `hist` 为裸数组时按 CPU 历史处理（兼容旧的单序列形态）。
export function metricsSnapshotText(host) {
  if (!host) return '';
  const m = host.metrics || {};
  const hist = host.hist || {};
  const cpuHist = (Array.isArray(hist) ? hist : (hist.cpu || [])).filter((v) => Number.isFinite(Number(v)));
  const memHist = (Array.isArray(hist) ? [] : (hist.mem || [])).filter((v) => Number.isFinite(Number(v)));
  const parts = [];
  const cpu = pctOf(m.cpuPct);
  if (cpu) parts.push(`CPU ${cpu}`);
  const mem = pctOf(m.memPct);
  if (mem) parts.push(`内存 ${mem}`);
  if (cpuHist.length) parts.push(`CPU 峰值 ${pctOf(Math.max(...cpuHist))}`);
  if (memHist.length) parts.push(`内存峰值 ${pctOf(Math.max(...memHist))}`);
  if (cpuHist.length) parts.push(`CPU 均值 ${pctOf(avgOf(cpuHist))}`);
  if (memHist.length) parts.push(`内存均值 ${pctOf(avgOf(memHist))}`);
  const disk = pctOf(m.diskPct);
  if (disk) parts.push(`磁盘 ${disk}`);
  const name = host.name || host.addr || '';
  if (!parts.length) return name ? `（${name}）暂无可用指标` : '';
  return `${parts.join(' · ')}${name ? ` (${name})` : ''}`;
}
