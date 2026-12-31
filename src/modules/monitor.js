// 资源监控薄门面:对外导出与拆分前 monitor.js 逐名一致,实现分布在 monitor/ 子模块。
// 依赖方向(单向):format/store -> charts -> l2 -> cards -> drawer -> monitor.js。
export { fmtPct, fmtBytes, fmtMemPair, fmtDiskPair, fmtLat, spark, fmtTimeHMS, fmtTimeHM, fmtSpanShort } from './monitor/format.js';
export {
  MONITOR_RANGES, monitorRangeSpec, currentMonitorRange, emptyMetricSeries, isHostHistory,
  historyKeyOf, hostHistoryFor, seriesForRange, snapshotSeriesForRange,
  canAcceptSessionMetrics, recordSessionMetrics, dropSessionMetrics,
  hostKeyOf, aggregateMonitoredHosts,
} from './monitor/store.js';
export {
  nearestIndexByX, nearestIndexByTs, syncMatchToleranceMs, buildSmoothPath, buildTimeAlignedSeries,
  calcNetCeiling, fmtYAxisBytes, hoverHitSpan, selectSeriesTierForWindow, visibleMaxOfSeries,
  bindL1WaveHover, getL2Zoom, clearL2Zoom,
} from './monitor/charts.js';
export { setMonitorSwitcherOpen, toggleMonitorSwitcher, monitorSwitcherOpen } from './monitor/l2.js';
export {
  setMonitorRange, resetMonitorZoom, renderMonitorDrawer, openMonitorHost, openMonitorOverview, setMonitorSort,
  setMonitorQuery, toggleMonitorManualGroup, sessionIdForHost, currentMonitorHost, renderMonitorBar,
} from './monitor/drawer.js';
