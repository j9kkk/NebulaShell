// 资源监控薄门面:对外导出与拆分前 monitor.js 逐名一致,实现分布在 monitor/ 子模块。
// 依赖方向(单向):format/store -> window/charts -> disk-pie/ports -> l2 -> cards -> drawer -> monitor.js。
import { onHostHistoryDropped } from './monitor/store.js';
import { dropDiskPieCache } from './monitor/disk-pie.js';
import { dropPortsCache } from './monitor/ports.js';

// P2 #12: 主机最后一个会话关闭时同步回收前端磁盘与端口缓存，避免长生命周期内存泄漏。
onHostHistoryDropped((hostKey) => {
  dropDiskPieCache(hostKey);
  dropPortsCache(hostKey);
});

export { fmtPct, fmtBytes, fmtMemPair, fmtDiskPair, fmtLat, spark, fmtTimeHMS, fmtTimeHM, fmtSpanShort } from './monitor/format.js';
export {
  MONITOR_RANGES, monitorRangeSpec, currentMonitorRange, emptyMetricSeries, isHostHistory,
  historyKeyOf, hostHistoryFor, seriesForRange, snapshotSeriesForRange,
  canAcceptSessionMetrics, recordSessionMetrics, dropSessionMetrics,
  hostKeyOf, aggregateMonitoredHosts,
} from './monitor/store.js';
export {
  MIN_ADAPTIVE_WINDOW_MS, SHORT_AXIS_THRESHOLD_MS,
  pickAdaptiveTier, resolveAdaptiveWindow, formatAdaptiveWindowMeta,
} from './monitor/window.js';
export {
  nearestIndexByX, nearestIndexByTs, syncMatchToleranceMs, buildSmoothPath, buildTimeAlignedSeries,
  calcNetCeiling, fmtYAxisBytes, hoverHitSpan, selectSeriesTierForWindow, visibleMaxOfSeries,
  bindL1WaveHover, getL2Zoom, clearL2Zoom,
} from './monitor/charts.js';
export { fmtSizeBytes, buildDiskPieSlices, computeDonutGeometry } from './monitor/disk-pie.js';
export { formatPortCopyText, filterListeningPorts, scopeLabelOf } from './monitor/ports.js';
export { setMonitorSwitcherOpen, toggleMonitorSwitcher, monitorSwitcherOpen } from './monitor/l2.js';
export {
  setMonitorRange, resetMonitorZoom, renderMonitorDrawer, openMonitorHost, openMonitorOverview, setMonitorSort,
  setMonitorQuery, toggleMonitorManualGroup, sessionIdForHost, currentMonitorHost, renderMonitorBar,
  refreshMonitorDiskUsage, refreshMonitorPorts, toggleMonitorPorts,
  setMonitorPortsProto, setMonitorPortsQuery,
} from './monitor/drawer.js';
