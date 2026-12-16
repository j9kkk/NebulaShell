// 监控数值/时间格式化与派生小工具(无 DOM、无模块依赖)。
// 状态栏数值一律定长展示:最多 1 位小数、去掉无意义的尾 .0(100.0→100)。
// 多位小数既挤占槽位也让数字难以速读,这里统一收口。
export function trim1(v) {
  const s = Number(v).toFixed(1);
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

export function fmtPct(v) {
  return v == null ? '…' : trim1(v) + '%';
}

export function fmtBytes(n) {
  if (n == null) return '–';
  if (n < 1024) return Math.round(n) + 'B/s';
  const units = ['KB/s', 'MB/s', 'GB/s', 'TB/s'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  // ≥100 的量级小数没有信息量,削掉能让 100GbE 这类速率仍留在窄槽内
  return (v >= 100 ? Math.round(v) : trim1(v)) + units[i];
}

// 内存 used/total:MB 值 ≥1GB 就整对换算成 GB(如 (488/976MB)→(4.9/9.5GB)),
// 槽位更短、与磁盘详情同一量纲;两端必须同单位,否则括号里的比值没有意义。
export function fmtMemPair(usedMB, totalMB) {
  if (usedMB == null || totalMB == null) return '';
  if (totalMB >= 1024) return `(${trim1(usedMB / 1024)}/${trim1(totalMB / 1024)}GB)`;
  return `(${Math.round(usedMB)}/${Math.round(totalMB)}MB)`;
}

// 磁盘 used/total:总量 ≥1TB 换 TB(100TB 盘不再写成 (102400/102400GB)),否则 GB。
export function fmtDiskPair(usedGB, totalGB) {
  if (usedGB == null || totalGB == null) return '';
  if (totalGB >= 1024) return `(${trim1(usedGB / 1024)}/${trim1(totalGB / 1024)}TB)`;
  return `(${trim1(usedGB)}/${trim1(totalGB)}GB)`;
}

// 连接延迟:<1s 用 ms(整数),1-10s 用 1 位小数,更大直接取整秒 ——
// 保证任何取值都不超过 5 字符,不突破定宽槽。
export function fmtLat(ms) {
  if (ms == null) return '–';
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 10000) return trim1(ms / 1000) + 's';
  return Math.round(ms / 1000) + 's';
}

export function spark(values) {
  const blocks = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
  if (!values || !values.length) return '';
  return values.slice(-16).map((v) => blocks[Math.min(7, Math.max(0, Math.round((v / 100) * 7)))]).join('');
}

/// 不用 Math.max(...arr):把上千个点展开进函数实参既慢又受调用栈上限约束。
export function maxOfSeriesValues(...arrays) {
  let max = -Infinity;
  let seen = false;
  for (const arr of arrays) {
    if (!Array.isArray(arr)) continue;
    for (const raw of arr) {
      seen = true;
      const v = Number.isFinite(raw) ? raw : 0;
      if (v > max) max = v;
    }
  }
  return seen ? max : -Infinity;
}

export function fmtDrawerPct(v) {
  if (v == null || !Number.isFinite(v)) return '–';
  return `${Number(v).toFixed(1)}%`;
}

/// 时间刻度/明细卡统一用等宽 HH:mm:ss:三张卡的时间列必须等长,否则同一列
/// 的字符会左右跳动。ts 缺失(旧队列/测试桩)返回 '' —— 绝不拿当前钟点伪造历史时刻。
export function fmtTimeHMS(ts) {
  if (ts == null || !Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/// 轴标用的短钟点 HH:mm(等宽数字,避免同列跳动;ts 缺失返回空串)。
export function fmtTimeHM(ts) {
  if (ts == null || !Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/// 已采集时长的人读写法:45s / 12m / 5h / 3d —— 轴标左侧「已采 X」用。
export function fmtSpanShort(ms) {
  if (!(ms > 0)) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/// 明细卡里的内存量:总量 ≥1GB 整对换算 GB,否则 MB(与 fmtMemPair 同量纲)。
export function fmtMemSize(mb, totalMB) {
  if (mb == null || !Number.isFinite(mb)) return '';
  if ((totalMB ?? mb) >= 1024) return `${trim1(mb / 1024)}GB`;
  return `${Math.round(mb)}MB`;
}

export function latClass(ms) {
  if (ms == null) return '';
  if (ms < 75) return 'lat-ok';
  if (ms < 200) return 'lat-mid';
  return 'lat-bad';
}
