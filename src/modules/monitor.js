// 资源监控:指标采集与监控条
import { $, api, askPrompt, closeModal, openModal, setModalDismissHandler, state, toast } from './core.js';
import { closeOverlay, isOverlayOpen, openOverlay } from './overlay-manager.js';
import { feedTrusted } from './terminal.js';
import { icon } from '../shared/icons.js';
import { hasSnippetVars, parseSnippetVars, previewSnippetCmd, renderSnippetCmd } from '../shared/snippet-vars.js';

// 状态栏数值一律定长展示:最多 1 位小数、去掉无意义的尾 .0(100.0→100)。
// 多位小数既挤占槽位也让数字难以速读,这里统一收口。
function trim1(v) {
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

/// 常用命令(独立弹窗 #modal-snippets)。行内三按钮:
/// ▶ 执行(主操作) / ✏ 编辑 / 🗑 删除,三者常显。整行点击不执行 ——
/// 避免在远程主机上误触;执行只认 ▶。命令里的 {{变量:默认值}} 交给 snippet-vars.js
/// 解析:含变量的条目点 ▶ 先弹填参弹窗(#modal-snippet-vars),展开后的命令再走同一条
/// 发送(带回车)/ 填入(不回车)路径,静态命令的体验完全不变;行尾只挂一枚
/// 「含 N 个参数」角标,不新增第二个操作入口。
/// 编辑在行内原地把名称/命令文本换成
/// 输入框(单行,与展示行同构),同一时间只允许一行处于编辑态:
/// inputs 只存在于 DOM,开始另一行的编辑即丢弃未保存的修改。
let editingSnippet = null;

/// 收藏自命令历史时的默认名称:全文截 16 字符(超出加 …),用户可用 ✏ 改名。
export function snippetNameFor(cmd) {
  const t = String(cmd).trim();
  return t.length > 16 ? t.slice(0, 16) + '…' : t;
}

/// 命令是否已在常用命令中(历史页签 ★ 的点亮态依据)。
export function isSnippetCmd(cmd) {
  const t = String(cmd).trim();
  return (state.settings?.snippets || []).some((s) => s.cmd === t);
}

/// 从命令历史一键收藏(见 tools.js renderHistory 的 ★):先弹名称输入框,确认后
/// 才保存 —— 预填命令前 16 字符并全选,直接输入即覆盖,取消/关弹窗不保存。
/// 命令相同视为已收藏,只提示、不弹框(删除入口只在常用命令页签)。
export async function addSnippetFromCmd(cmd) {
  const t = String(cmd).trim();
  if (!t) return false;
  const items = state.settings.snippets || [];
  if (items.some((s) => s.cmd === t)) { toast('该命令已在常用命令中', 'info'); return false; }
  const base = snippetNameFor(t);
  // 弹窗里放命令原文(超长截断)让用户确认存的是什么;名称沿用编辑态的 50 字上限
  const shown = t.length > 160 ? t.slice(0, 160) + '…' : t;
  const raw = await askPrompt(shown, {
    title: '存为常用命令',
    okText: '保存',
    password: false,
    value: base,
    placeholder: '请输入名称',
    validate: (v) => {
      const s = v.trim();
      if (!s) return '请输入名称';
      if (s.length > 50) return '名称不能超过 50 字符';
      return null;
    },
  });
  if (raw == null) return false;
  let name = raw.trim();
  for (let n = 2; items.some((s) => s.name === name); n++) name = `${name}(${n})`;
  items.push({ name, cmd: t.slice(0, 2000) });
  state.settings.snippets = items;
  await saveSnippets();
  toast(`已加入常用命令：${name}`, 'success');
  return true;
}

export function openSnippetsModal() {
  closeModal('#modal-history');   // 两个管理弹窗互斥:同时叠开会互相遮挡且焦点游移
  openModal('#modal-snippets');
  renderSnippets();
  const search = $('#snippet-search');
  if (search) {
    search.focus();
    search.select?.();
  }
}

export function renderSnippets() {
  const list = $('#snippet-list');
  if (!list) return;
  list.innerHTML = '';
  const all = (state.settings && state.settings.snippets) || [];
  // 过滤词留在输入框里(弹窗或页签切换不丢);名称、命令都做不区分大小写的子串匹配。
  const kw = ($('#snippet-search')?.value || '').trim().toLowerCase();
  const items = kw ? all.filter((s) => `${s.name || ''}\n${s.cmd || ''}`.toLowerCase().includes(kw)) : all;
  if (!all.length) {
    list.innerHTML = '<div class="file-empty">还没有常用命令，在下方添加或从命令历史收藏</div>';
    return;
  }
  if (!items.length) {
    list.innerHTML = '<div class="file-empty">没有匹配的常用命令，换个关键词试试。</div>';
    return;
  }
  for (const s of items) {
    const row = document.createElement('div');
    if (editingSnippet === s) {
      row.className = 'snippet-row editing';
      renderSnippetEditor(row, s);
    } else {
      const vars = parseSnippetVars(s.cmd);
      row.className = 'snippet-row';
      // 含变量的条目只挂一个轻量角标(参数个数 + 名字进 title),不堆第二个执行按钮 ——
      // 行内操作位仍是 ▶/✏/🗑 三格,参数编辑发生在执行时的填参弹窗里。
      const badge = vars.length
        ? `<span class="s-var-badge" title="含 ${vars.length} 个参数：${vars.map((v) => v.name).join('、')}">含 ${vars.length} 个参数</span>`
        : '';
      row.innerHTML = `<span class="s-name"></span><span class="s-cmd"></span>${badge}`
        + `<button class="s-exec" type="button" title="在当前终端执行" aria-label="在当前终端执行">${icon('play', { size: 14 })}</button>`
        + `<button class="s-edit" type="button" title="编辑" aria-label="编辑">${icon('pencil', { size: 14 })}</button>`
        + `<button class="s-del" type="button" title="删除" aria-label="删除">${icon('trash', { size: 14 })}</button>`;
      row.querySelector('.s-name').textContent = s.name;
      row.querySelector('.s-cmd').textContent = s.cmd;
      row.title = s.cmd;
      row.querySelector('.s-exec').addEventListener('click', async () => {
        // 模态打开期间终端拒写(见 commandBlockTargetAvailability),先收起本弹窗再投递
        if ($('#modal-snippets') && !$('#modal-snippets').classList.contains('hidden')) {
          closeModal('#modal-snippets');
        }
        await runSnippetCommand(s, { execute: true });
      });
      row.querySelector('.s-edit').addEventListener('click', () => {
        editingSnippet = s;
        renderSnippets();
      });
      row.querySelector('.s-del').addEventListener('click', async (e) => {
        e.stopPropagation();
        if (editingSnippet === s) editingSnippet = null;
        state.settings.snippets = items.filter((x) => x !== s);
        await saveSnippets();
      });
    }
    list.appendChild(row);
  }
}

/// 行内编辑态:输入框原地替换名称/命令文本(单行,与展示行同构),输入框为空时
/// 显示占位提示。编辑态只保留保存/取消两个按钮(▶/✏/🗑 不在)。
/// Enter 保存、Esc 取消(preventDefault 挡住右侧栏根节点的 Esc 处理器)。
function renderSnippetEditor(row, s) {
  row.innerHTML = `<input class="s-edit-name" type="text" maxlength="50" placeholder="请输入名称" aria-label="命令名称" />`
    + `<input class="s-edit-cmd" type="text" maxlength="2000" placeholder="命令内容，支持 {{变量:默认值}}" aria-label="命令内容" />`
    + `<button class="s-save" type="button" title="保存" aria-label="保存">${icon('check', { size: 14 })}</button>`
    + `<button class="s-cancel" type="button" title="取消" aria-label="取消">${icon('x', { size: 14 })}</button>`;
  const nameInput = row.querySelector('.s-edit-name');
  const cmdInput = row.querySelector('.s-edit-cmd');
  nameInput.value = s.name;
  cmdInput.value = s.cmd;
  const close = () => { editingSnippet = null; renderSnippets(); };
  const save = async () => {
    const name = nameInput.value.trim();
    const cmd = cmdInput.value.trim();
    if (!name || !cmd) return toast('请填写名称和命令', 'error');
    s.name = name;
    s.cmd = cmd;
    close();
    await saveSnippets();
  };
  row.querySelector('.s-save').addEventListener('click', save);
  row.querySelector('.s-cancel').addEventListener('click', close);
  for (const input of [nameInput, cmdInput]) {
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === 'Enter') { event.preventDefault(); save(); }
      else if (event.key === 'Escape') { event.preventDefault(); close(); }
    });
  }
  nameInput.focus();
  nameInput.select();
}

export async function saveSnippets() {
  state.settings = await api('settings:save', { snippets: state.settings.snippets });
  renderSnippets();
}

export async function addSnippet() {
  const name = $('#snippet-name').value.trim();
  const cmd = $('#snippet-cmd').value.trim();
  if (!name || !cmd) return toast('请填写名称和命令', 'error');
  const items = (state.settings && state.settings.snippets) || [];
  items.push({ name, cmd });
  state.settings.snippets = items;
  $('#snippet-name').value = '';
  $('#snippet-cmd').value = '';
  await saveSnippets();
}

/* ---------------- 常用命令的变量填参 ---------------- */

/// 最近填值的记忆:localStorage 里按「命令原文」记一份 { name: value }。
/// 用命令原文而不是名称做 key —— 名字可以改、可以重名,命令才是这条模板的身份。
/// 纯本机 UI 偏好,坏了(私密模式/配额满/手改脏数据)只能丢记忆,绝不能让填参开不出来。
const VAR_CACHE_KEY = 'nebula.snippetVarCache.v1';
const VAR_CACHE_MAX = 40;      // 记忆条目上限(按最近使用淘汰,不进设置、不参与同步)
const VAR_VALUE_MAX = 300;     // 单个参数值长度上限:命令行不存长文

function readVarCache() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(VAR_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [key, values] of Object.entries(parsed)) {
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      const clean = {};
      for (const [name, value] of Object.entries(values)) {
        if (typeof value === 'string' && value) clean[name] = value.slice(0, VAR_VALUE_MAX);
      }
      if (Object.keys(clean).length) out[key] = clean;
    }
    return out;
  } catch { return {}; }
}

function rememberVarValues(cmd, values) {
  const key = String(cmd || '');
  const clean = {};
  for (const [name, value] of Object.entries(values || {})) {
    const v = String(value ?? '').trim();
    if (v) clean[name] = v.slice(0, VAR_VALUE_MAX);
  }
  if (!key || !Object.keys(clean).length) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const cache = readVarCache();
    delete cache[key];            // 重新插入到末尾 = 刷新「最近使用」顺序
    cache[key] = clean;
    const keys = Object.keys(cache);
    for (const stale of keys.slice(0, Math.max(0, keys.length - VAR_CACHE_MAX))) delete cache[stale];
    localStorage.setItem(VAR_CACHE_KEY, JSON.stringify(cache));
  } catch { /* 记忆失败不影响本次填参 */ }
}

/// 同一时刻只允许一个填参弹窗:双击 ▶ 时第二个 Promise 不能挂着等一个已经易主的 DOM。
let varDialogSettle = null;

/// 弹出填参弹窗。返回 Promise<{ values, execute } | null>(null = 取消/Esc/关窗)。
/// 复用全局 .modal / .modal-card / .inp / .btn —— 焦点环、边框、圆角全部走全局规则,
/// 这里不写任何组件级变体。
function askSnippetVars(snippet) {
  const cmd = String(snippet?.cmd || '');
  const vars = parseSnippetVars(cmd);
  const cached = readVarCache()[cmd] || {};
  return new Promise((resolve) => {
    const modal = $('#modal-snippet-vars');
    const fields = $('#snippet-vars-fields');
    const preview = $('#snippet-vars-preview');
    const title = $('#snippet-vars-title');
    const runBtn = $('#btn-snippet-vars-run');
    const fillBtn = $('#btn-snippet-vars-fill');
    const cancelBtn = $('#btn-snippet-vars-cancel');
    if (!modal || !fields || !preview) { resolve(null); return; }
    // 上一个弹窗的 Promise 先收尾,避免连点时两次点击各自挂一个没人认领的 Promise
    if (varDialogSettle) varDialogSettle(null);

    title.textContent = snippet?.name ? `填入参数 · ${snippet.name}` : '填入参数';
    fields.innerHTML = '';
    const inputs = new Map();
    for (const v of vars) {
      const label = document.createElement('label');
      label.className = 'snippet-var-field';
      const name = document.createElement('span');
      name.className = 'snippet-var-name';
      name.textContent = v.name;
      const input = document.createElement('input');
      input.className = 'inp';
      input.type = 'text';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.maxLength = VAR_VALUE_MAX;
      input.dataset.varName = v.name;
      // 上次填过的值优先,其次模板默认值;两者都没有就是必填空框
      const remembered = cached[v.name];
      input.value = typeof remembered === 'string' && remembered ? remembered : v.defaultValue;
      input.placeholder = v.defaultValue ? `默认：${v.defaultValue}` : '必填';
      input.setAttribute('aria-label', `参数 ${v.name}`);
      label.append(name, input);
      fields.appendChild(label);
      inputs.set(v.name, input);
    }

    const collect = () => {
      const out = {};
      for (const [name, input] of inputs) out[name] = input.value;
      return out;
    };
    const refresh = () => {
      const { text, complete } = previewSnippetCmd(cmd, collect());
      preview.textContent = text;
      // 还差必填项时预览只是「半成品」:用次要色声明它还不是最终命令
      preview.parentElement?.classList.toggle('is-incomplete', !complete);
    };
    const focusFirstEmptyRequired = () => {
      for (const v of vars) {
        const input = inputs.get(v.name);
        if (input && !input.value.trim() && !v.defaultValue) { input.focus(); return; }
      }
    };

    let settled = false;
    const done = (payload) => {
      if (settled) return;
      settled = true;
      varDialogSettle = null;
      setModalDismissHandler(modal, null);
      runBtn.removeEventListener('click', onRun);
      fillBtn.removeEventListener('click', onFill);
      cancelBtn.removeEventListener('click', onCancel);
      for (const input of inputs.values()) {
        input.removeEventListener('input', refresh);
        input.removeEventListener('keydown', onKey);
      }
      closeModal(modal);
      resolve(payload);
    };
    const submit = (execute) => {
      let expanded;
      const values = collect();
      try {
        expanded = renderSnippetCmd(cmd, values);
      } catch (e) {
        toast(e.message, 'error');
        focusFirstEmptyRequired();
        return;
      }
      rememberVarValues(cmd, values);
      done({ values, expanded, execute });
    };
    const onRun = () => submit(true);
    const onFill = () => submit(false);
    const onCancel = () => done(null);
    const onKey = (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); submit(true); }
    };
    runBtn.addEventListener('click', onRun);
    fillBtn.addEventListener('click', onFill);
    cancelBtn.addEventListener('click', onCancel);
    for (const input of inputs.values()) {
      input.addEventListener('input', refresh);
      input.addEventListener('keydown', onKey);
    }
    setModalDismissHandler(modal, onCancel);
    varDialogSettle = done;
    refresh();
    openModal(modal);
    // openModal 已把焦点放在第一个输入框;全选让直接输入即覆盖上次的值
    const first = inputs.values().next().value;
    if (first) first.select?.();
  });
}

/// 触发一条常用命令:无变量走原来的一键发送/填入,含变量先填参再送。
/// execute=true → 回车执行;false → 只填入不回车(填参弹窗的「填入终端」)。
async function runSnippetCommand(snippet, { execute = true } = {}) {
  const cmd = String(snippet?.cmd || '');
  if (!hasSnippetVars(cmd)) {
    const r = await feedTrusted(cmd, { execute });
    if (!r.ok) toast(r.reason, 'error');
    return r;
  }
  const picked = await askSnippetVars(snippet);
  if (!picked) return { ok: false, canceled: true };  // 取消:不发送、不改动终端
  const r = await feedTrusted(picked.expanded, { execute: picked.execute });
  if (!r.ok) toast(r.reason, 'error');
  return r;
}


/* ---------------- SFTP 文件面板 ---------------- */

export function spark(values) {
  const blocks = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
  if (!values || !values.length) return '';
  return values.slice(-16).map((v) => blocks[Math.min(7, Math.max(0, Math.round((v / 100) * 7)))]).join('');
}

const RING_CIRC = 47.12; // 2 * Math.PI * 7.5
// 非零占比的最小可见弧(%):3% 的真实弧长在 15px 环上不到 1.5px,读起来像噪点而不是仪表。
// 只影响绘制,数值文字仍是真实值;颜色阈值也按真实值判断。
const RING_MIN_PCT = 12;

function setRing(id, pct) {
  const ring = $(id);
  if (!ring) return;
  const fg = ring.querySelector?.('.mon-ring-fg');
  if (pct == null) {
    if (fg) fg.style.strokeDashoffset = String(RING_CIRC);
    ring.classList?.remove('ring-warn', 'ring-danger');
    return;
  }
  const clamped = Math.min(100, Math.max(0, pct));
  const drawn = clamped > 0 ? Math.max(clamped, RING_MIN_PCT) : 0;
  if (fg) fg.style.strokeDashoffset = (RING_CIRC * (1 - drawn / 100)).toFixed(2);
  ring.classList?.toggle('ring-warn', clamped >= 70 && clamped < 85);
  ring.classList?.toggle('ring-danger', clamped >= 85);
}

function buildSplinePath(coords, W, H) {
  if (!coords || !coords.length) return { dLine: '', dArea: '' };
  let dLine = `M ${coords[0][0]} ${coords[0][1]}`;
  for (let i = 0; i < coords.length - 1; i++) {
    const [x0, y0] = coords[i];
    const [x1, y1] = coords[i + 1];
    const cx = Number(((x0 + x1) / 2).toFixed(1));
    dLine += ` C ${cx} ${y0}, ${cx} ${y1}, ${x1} ${y1}`;
  }
  const dArea = `${dLine} L ${W} ${H} L 0 ${H} Z`;
  return { dLine, dArea };
}

export function calcNetCeiling(maxBps) {
  if (!maxBps || maxBps <= 10240) return 10240; // 10 KB/s
  let unit = 1024;
  while (maxBps >= unit * 1024 && unit < 1024 * 1024 * 1024) {
    unit *= 1024;
  }
  const val = maxBps / unit;
  const mag = Math.pow(10, Math.floor(Math.log10(val)));
  const norm = val / mag;
  let factor = 10;
  if (norm <= 1) factor = 1;
  else if (norm <= 2) factor = 2;
  else if (norm <= 5) factor = 5;
  else factor = 10;
  return Math.max(10240, factor * mag * unit);
}

function fmtDrawerPct(v) {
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

/// 明细卡里的内存量:总量 ≥1GB 整对换算 GB,否则 MB(与 fmtMemPair 同量纲)。
function fmtMemSize(mb, totalMB) {
  if (mb == null || !Number.isFinite(mb)) return '';
  if ((totalMB ?? mb) >= 1024) return `${trim1(mb / 1024)}GB`;
  return `${Math.round(mb)}MB`;
}

/// 折线绘制:空数据时把端点圆显式收起(不能只靠 cx=-10 —— overflow 可见时会
/// 漏到卡片外并被 preserveAspectRatio=none 拉成横椭圆)。
/// 返回真实样本点在 viewBox(260×64) 中的坐标,供悬停吸附的坐标快照复用。
/// padX=8:viewBox 是固定 260,而图区宽度最小只有 210px(面板 260px 档),
/// 折算后左/右端点距容器边 8/260*210 = 6.46px —— 必须 ≥ 高亮点半宽 4px + 1px
/// 外环 = 5px,否则极窄档端点的高亮圆环会被削平(padX=5 时只有 4.04px)。
function plotDrawerSeries(vals, maxVal, lineEl, areaEl, ptEl) {
  const W = 260;
  const H = 64;
  const padX = 8;
  const padY = 6;
  const plotW = W - padX * 2;
  const plotH = H - padY * 2;
  if (!vals || !vals.length) {
    if (lineEl) lineEl.setAttribute('d', '');
    if (areaEl) areaEl.setAttribute('d', '');
    if (ptEl) {
      ptEl.setAttribute('visibility', 'hidden');
      ptEl.setAttribute('cx', '-10');
      ptEl.setAttribute('cy', '-10');
    }
    return [];
  }
  const pts = vals.length === 1 ? [vals[0], vals[0]] : vals;
  const ceil = maxVal > 0 ? maxVal : 100;
  const coords = pts.map((v, i) => {
    const x = padX + (i / (pts.length - 1)) * plotW;
    const clamped = Math.min(ceil, Math.max(0, v));
    const y = H - padY - (clamped / ceil) * plotH;
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });
  const { dLine } = buildSplinePath(coords, W, H);
  const firstX = coords[0][0];
  const lastX = coords[coords.length - 1][0];
  const dArea = `${dLine} L ${lastX} ${H} L ${firstX} ${H} Z`;
  if (lineEl) lineEl.setAttribute('d', dLine);
  if (areaEl) areaEl.setAttribute('d', dArea);
  if (ptEl) {
    const last = coords[coords.length - 1];
    ptEl.setAttribute('visibility', 'visible');
    ptEl.setAttribute('cx', String(last[0]));
    ptEl.setAttribute('cy', String(last[1]));
  }
  // 单点也要与真实样本一一对应:曲线为了能画出线段把唯一值复制成两个点,
  // 因此唯一物理样本落在右端末点。
  return vals.length === 1 ? [coords[coords.length - 1]] : coords;
}

/* ---------------- 多主机监控:L1 总览 / L2 单机详情 ---------------- */

/// 同一主机的多个标签页合并成一张卡:已保存主机用 host.id,快速连接(不入库)
/// 用 user@host:port —— 快速连接每次都是新凭据/新生命周期,不能和主机库里的
/// 同地址条目合并。
export function hostKeyOf(session) {
  const host = session?.host || {};
  const port = host.port || 22;
  if (host.quick || String(host.id || '').startsWith('quick-')) {
    return `quick:${host.username || ''}@${host.host || ''}:${port}`;
  }
  if (host.id) return String(host.id);
  return `quick:${host.username || ''}@${host.host || ''}:${port}`;
}

// 同机多会话时谁代表这张卡:connected > connecting > error/disconnected,
// 同级优先当前活动会话 —— 否则正在用的那台可能被同机的旧会话盖掉。
const STATUS_RANK = { connected: 3, connecting: 2, disconnected: 1, error: 1, exited: 1 };

const rankOf = (session) => STATUS_RANK[session?.status] || 0;
const isLiveHost = (h) => h.status === 'connected' || h.status === 'connecting';

function pickPrimarySession(sessions) {
  return sessions.reduce(( best, s ) => {
    const d = rankOf(s) - rankOf(best);
    if (d > 0) return s;
    if (d < 0) return best;
    const activeOf = (x) => (x.sessionId === state.activeId ? 1 : 0);
    return activeOf(s) > activeOf(best) ? s : best;
  }, sessions[0]);
}

/// 把 state.sessions 收敛成「主机」维度:一台主机一张卡,卡上字段取自代表会话
/// (primarySession),指标取该主机任意一个仍在采样的会话。
export function aggregateMonitoredHosts() {
  const groups = new Map();
  for (const session of state.sessions.values()) {
    if (!session) continue;
    const key = hostKeyOf(session);
    const host = session.host || {};
    const port = host.port || 22;
    let group = groups.get(key);
    if (!group) {
      group = {
        hostKey: key,
        name: host.name || session.label || `${host.host || ''}:${port}`,
        host: host.host || '',
        port,
        addr: `${host.username ? `${host.username}@` : ''}${host.host || ''}:${port}`,
        shortAddr: `${host.host || ''}:${port}`,
        sessions: [],
        isCurrent: false,
      };
      groups.set(key, group);
    }
    group.sessions.push(session);
    if (session.sessionId === state.activeId) group.isCurrent = true;
  }

  const hosts = [];
  for (const group of groups.values()) {
    const primary = pickPrimarySession(group.sessions);
    const metricsSession = state.metrics.get(primary.sessionId)
      ? primary
      : group.sessions.find((s) => state.metrics.has(s.sessionId)) || primary;
    const m = state.metrics.get(metricsSession.sessionId) || null;
    hosts.push({
      ...group,
      primarySession: primary,
      sessionId: primary.sessionId,
      sessionCount: group.sessions.length,
      status: primary.status || 'disconnected',
      manualDisconnect: !!primary.manualDisconnect,
      metrics: m,
      // 采样不支持的分辨率只看 metrics.supported:旧主机可能一条指标都没有
      supported: !m || m.supported !== false,
      hist: state.metricHistory.get(metricsSession.sessionId) || { cpu: [], mem: [], rx: [], tx: [] },
      diagSummary: primary._diagSummary || primary.lastError || '',
      diagRaw: primary._diagRaw || primary.lastError || '',
    });
  }
  return hosts;
}

const MAX_HIST = 32;
// 一条曲线的历史队列键:ts / memUsedMB 必须与 cpu 等长推进,悬停吸附索引才能
// 同时索引到「这一帧的值」与「这一帧的时间」。
const HIST_KEYS = ['cpu', 'mem', 'rx', 'tx', 'ts', 'memUsedMB'];
// 同一条 ssh:metrics 可能既被 entry.js 的监听器入队、又被 renderMonitorBar 刷一次:
// 按对象身份去重,避免同一个采样在曲线上画成两个点。
const lastRecordedMetric = new Map();

/// 把一次采样并入该会话的趋势队列(所有会话都要记,不只活动会话)。
export function recordSessionMetrics(sessionId, m) {
  if (!sessionId || !m) return null;
  const prev = state.metricHistory.get(sessionId);
  // 兼容旧格式(普通数组只存 CPU / 旧对象没有 ts、memUsedMB)
  const hist = Array.isArray(prev)
    ? { cpu: prev.slice(-MAX_HIST), mem: [], rx: [], tx: [], ts: [], memUsedMB: [], memTotalMB: null }
    : {
      cpu: [...(prev?.cpu || [])], mem: [...(prev?.mem || [])], rx: [...(prev?.rx || [])], tx: [...(prev?.tx || [])],
      ts: [...(prev?.ts || [])], memUsedMB: [...(prev?.memUsedMB || [])], memTotalMB: prev?.memTotalMB ?? null,
    };
  if (m.memTotalMB != null) hist.memTotalMB = m.memTotalMB;
  if (lastRecordedMetric.get(sessionId) !== m) {
    lastRecordedMetric.set(sessionId, m);
    // 旧队列缺 ts / memUsedMB 时先按 cpu 长度补 null 对齐:否则时间轴与明细卡
    // 会整体错位一格(时间戳对应到别的采样点的值)。
    for (const key of ['ts', 'memUsedMB']) {
      while (hist[key].length < hist.cpu.length) hist[key].unshift(null);
    }
    const push = (key, value) => {
      hist[key].push(value);
      if (hist[key].length > MAX_HIST) hist[key].splice(0, hist[key].length - MAX_HIST);
    };
    push('cpu', m.cpuPct == null ? 0 : m.cpuPct);
    push('mem', m.memPct == null ? 0 : m.memPct);
    push('rx', m.rxBps == null ? 0 : m.rxBps);
    push('tx', m.txBps == null ? 0 : m.txBps);
    push('ts', Number.isFinite(m.ts) ? m.ts : Date.now());
    push('memUsedMB', Number.isFinite(m.memUsedMB) ? m.memUsedMB : null);
  } else {
    for (const key of HIST_KEYS) {
      if (hist[key].length > MAX_HIST) hist[key] = hist[key].slice(-MAX_HIST);
    }
  }
  state.metricHistory.set(sessionId, hist);
  return hist;
}

/// 会话销毁时清掉曲线与去重条目,避免长时间开关会话留下空壳。
export function dropSessionMetrics(sessionId) {
  state.metricHistory.delete(sessionId);
  lastRecordedMetric.delete(sessionId);
}

/// 刷新右侧「监控」抽屉(E3):按聚合主机数自适应路由。
/// 0 台 → 空态;1 台 → 直落 L2(无返回栏);>=2 台 → 默认 L1,用户点卡后 L2。
/// 所有 DOM 访问均空值安全,兼容单元测试的轻量 DOM mock。
export function renderMonitorDrawer() {
  const page = $('#rp-monitor');
  if (!page) return;
  const hosts = aggregateMonitoredHosts();
  renderMonitorDot(hosts);
  const view = resolveMonitorView(hosts);
  // 离开 L2(空态 / 回到 L1 总览)时折线图不再可见:悬停浮层与指针坐标一起清掉,
  // 否则下次进 L2 会带着上一次的 clientX 重新吸附。
  if (view.mode === 'empty') { clearChartHover(); renderMonitorEmpty(); return; }
  if (view.mode === 'l1') { clearChartHover(); renderL1(hosts); return; }
  renderL2(hosts, view.host);
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function latClass(ms) {
  if (ms == null) return '';
  if (ms < 75) return 'lat-ok';
  if (ms < 200) return 'lat-mid';
  return 'lat-bad';
}

/// L1 卡片内的迷你 CPU 走势线(120×22,只有一条折线 + 极淡面积,不画空网格)。
function miniSparkSvg(hist) {
  const CPU_MAX = 100;
  const W = 120;
  const H = 22;
  const padX = 2;
  const padY = 3;
  const raw = (hist || []).slice(-16);
  const vals = raw.length ? raw : [];
  let path = '';
  let area = '';
  let last = null;
  if (vals.length) {
    const pts = vals.length === 1 ? [vals[0], vals[0]] : vals;
    const coords = pts.map((v, i) => {
      const x = padX + (i / (pts.length - 1)) * (W - padX * 2);
      const clamped = Math.min(CPU_MAX, Math.max(0, v));
      const y = H - padY - (clamped / CPU_MAX) * (H - padY * 2);
      return [Number(x.toFixed(1)), Number(y.toFixed(1))];
    });
    const { dLine } = buildSplinePath(coords, W, H);
    path = dLine;
    area = `${dLine} L ${coords[coords.length - 1][0]} ${H} L ${coords[0][0]} ${H} Z`;
    last = coords[coords.length - 1];
  }
  return `<svg class="mon-mini-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">`
    + (area ? `<path fill="var(--accent)" fill-opacity="0.14" d="${area}" />` : '')
    + (path ? `<path fill="none" stroke="var(--accent)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="${path}" />` : '')
    + (last ? `<circle cx="${last[0]}" cy="${last[1]}" r="2" fill="var(--accent)" />` : '')
    + '</svg>';
}

/// 卡片归类:在线 / 非支持 OS(降维 68px)/ 连接中 / 异常断开 / 手动断开。
function hostKind(h) {
  if (h.status === 'connected') return h.supported ? 'online' : 'unsupported';
  if (h.status === 'connecting') return 'connecting';
  return h.manualDisconnect ? 'manual' : 'error';
}

function hostRightMeta(h) {
  if (h.sessionCount > 1) return `<span class="mon-sess-chip">${h.sessionCount} 会话</span>`;
  return `<span class="mon-addr-meta" title="${esc(h.addr)}">${esc(h.shortAddr)}</span>`;
}

/// 「切到终端」图标钮:与整卡热区 .mon-host-hit 是兄弟节点(禁止 button 嵌套 button)。
function jumpTermButton(h, { compact = false } = {}) {
  const label = h.isCurrent ? '当前终端会话' : '切到终端';
  return `<button type="button" class="mon-act-icon" data-mon="jump-term" data-host="${esc(h.hostKey)}"`
    + ` data-active-term="${h.isCurrent}" title="${label}" aria-label="切到 ${esc(h.name)} 终端">`
    + `${icon('terminal', { size: compact ? 12 : 12 })}</button>`;
}

function renderOnlineCard(h) {
  const m = h.metrics || {};
  const ms = m.latencyMs;
  const memPct = m.memPct == null ? 0 : Math.min(100, Math.max(0, m.memPct));
  const diskPct = m.diskPct == null ? 0 : Math.min(100, Math.max(0, m.diskPct));
  const diskCls = m.diskPct == null ? '' : m.diskPct >= 90 ? 'hot' : m.diskPct >= 70 ? 'warn' : '';
  return `
    <div class="mon-host-card" data-kind="online" data-current="${h.isCurrent}" data-host="${esc(h.hostKey)}">
      <button type="button" class="mon-host-hit" data-mon="open-l2" data-host="${esc(h.hostKey)}" aria-label="查看 ${esc(h.name)} 实时指标"></button>
      <div class="mon-host-body">
        <div class="mon-r1">
          <span class="dot connected" aria-hidden="true"></span>
          <span class="mon-host-name" title="${esc(h.addr)}">${esc(h.name)}</span>
          ${h.isCurrent ? '<span class="mon-badge-cur">当前</span>' : ''}
          <span class="mon-host-lat ${latClass(ms)}">${esc(fmtLat(ms))}</span>
          ${jumpTermButton(h)}
        </div>
        <div class="mon-r2">
          <span class="mon-cpu-pair"><span class="mon-k">CPU</span><span class="mon-cpu-v">${esc(fmtDrawerPct(m.cpuPct))}</span></span>
          ${miniSparkSvg(h.hist?.cpu)}
        </div>
        <div class="mon-r3">
          <div class="mon-mini-bar-col">
            <div class="mon-mini-bar-top"><span class="mon-mini-lbl">内存</span><span class="mon-mini-pct">${esc(fmtDrawerPct(m.memPct))}</span></div>
            <div class="mon-thin-track" aria-hidden="true"><div class="mon-thin-fill mem" style="width:${memPct}%"></div></div>
          </div>
          <div class="mon-mini-bar-col">
            <div class="mon-mini-bar-top"><span class="mon-mini-lbl">磁盘</span><span class="mon-mini-pct">${esc(fmtDrawerPct(m.diskPct))}</span></div>
            <div class="mon-thin-track" aria-hidden="true"><div class="mon-thin-fill ${diskCls}" style="width:${diskPct}%"></div></div>
          </div>
        </div>
        <div class="mon-r4">
          <span class="mon-net-pair"><span class="mon-rx">↓</span>${esc(fmtBytes(m.rxBps))} · <span class="mon-tx">↑</span>${esc(fmtBytes(m.txBps))}</span>
          ${hostRightMeta(h)}
        </div>
      </div>
    </div>`;
}

/// 非支持 OS / 连接中:~68px 单行提示卡,不画空进度条与空走势线。
function renderCompactCard(h) {
  const connecting = h.status === 'connecting';
  const ms = h.metrics?.latencyMs;
  const statusText = connecting ? '连接中…' : esc(fmtLat(ms));
  return `
    <div class="mon-host-card" data-kind="${connecting ? 'connecting' : 'unsupported'}" data-current="${h.isCurrent}" data-host="${esc(h.hostKey)}">
      <button type="button" class="mon-host-hit" data-mon="open-l2" data-host="${esc(h.hostKey)}" aria-label="查看 ${esc(h.name)} 连接状态"></button>
      <div class="mon-host-body">
        <div class="mon-r1">
          <span class="dot ${connecting ? 'connecting' : 'connected'}" aria-hidden="true"></span>
          <span class="mon-host-name" title="${esc(h.addr)}">${esc(h.name)}</span>
          ${h.isCurrent ? '<span class="mon-badge-cur">当前</span>' : ''}
          <span class="mon-host-lat ${connecting ? '' : latClass(ms)}"${connecting ? ' style="color:var(--warn-text)"' : ''}>${statusText}</span>
          ${jumpTermButton(h)}
        </div>
        <div class="mon-unsup-line">
          <span class="mon-unsup-txt">${connecting ? '' : icon('info', { size: 12 })}<span>${connecting ? '正在建立 SSH 连接，握手完成后自动开始采样…' : '仅实时监测延迟 · 不支持系统采样'}</span></span>
          ${hostRightMeta(h)}
        </div>
      </div>
    </div>`;
}

/// 异常断开(!manualDisconnect)/ 手动断开:~80px,红底 + 单行原因 + 行内重连。
function renderBrokenCard(h, kind) {
  const manual = kind === 'manual';
  const summary = h.diagSummary || (manual ? '你已主动断开连接' : '连接已断开');
  return `
    <div class="mon-host-card" data-kind="${kind}" data-current="${h.isCurrent}" data-host="${esc(h.hostKey)}">
      <button type="button" class="mon-host-hit" data-mon="open-l2" data-host="${esc(h.hostKey)}" aria-label="查看 ${esc(h.name)} ${manual ? '连接状态' : '故障诊断'}"></button>
      <div class="mon-host-body">
        <div class="mon-r1">
          <span class="dot ${manual ? 'disconnected' : 'error'}" aria-hidden="true"></span>
          <span class="mon-host-name" title="${esc(h.addr)}">${esc(h.name)}</span>
          <span class="mon-badge-off${manual ? ' manual' : ''}">${manual ? '手动断开' : '已断开'}</span>
          <button type="button" class="mon-act-reconn" data-mon="reconnect" data-host="${esc(h.hostKey)}" title="立即重连 ${esc(h.name)}">${icon('rotate', { size: 11 })}<span>重连</span></button>
        </div>
        <div class="mon-err-line">
          <span class="mon-err-msg" title="${esc(summary)}">${esc(summary)}</span>
          <span class="mon-err-host">${h.sessionCount > 1 ? `${h.sessionCount} 会话` : esc(h.shortAddr)}</span>
        </div>
      </div>
    </div>`;
}

function renderHostCard(h) {
  const kind = hostKind(h);
  if (kind === 'error' || kind === 'manual') return renderBrokenCard(h, kind);
  if (kind === 'online') return renderOnlineCard(h);
  return renderCompactCard(h);
}

function monitorCounts(hosts) {
  return {
    online: hosts.filter((h) => h.status === 'connected'),
    errors: hosts.filter((h) => !isLiveHost(h) && !h.manualDisconnect),
    manual: hosts.filter((h) => !isLiveHost(h) && h.manualDisconnect),
    live: hosts.filter(isLiveHost),
  };
}

/// 「当前置顶」= 主终端所在主机排第一,其余支持采样的在前;
/// 「异常优先」= CPU 最高的排第一(最可能需要处理的那台先露面)。
/// 异常断开的主机在两种排序下都置顶(告警优先于偏好)。
function orderLiveHosts(live) {
  const score = (h) => (state.monitorSort === 'error-first'
    ? (h.metrics?.cpuPct == null ? -1 : h.metrics.cpuPct)
    : Number(h.isCurrent) * 1000 + Number(h.supported));
  return live.slice().sort((a, b) => score(b) - score(a));
}

function setSummary(hosts) {
  const el = $('#rp-mon-summary');
  if (!el) return;
  const { online, errors, manual } = monitorCounts(hosts);
  const parts = [`<span class="rp-mon-summary-ok">${online.length} 在线</span>`];
  if (errors.length) parts.push(`<span class="rp-mon-summary-err">· ${errors.length} 异常</span>`);
  if (manual.length) parts.push(`<span class="rp-mon-summary-manual">· ${manual.length} 断开</span>`);
  el.innerHTML = parts.join(' ');
}

function syncSortButtons() {
  for (const btn of [$('#rp-mon-sort-current'), $('#rp-mon-sort-error')]) {
    if (btn) btn.setAttribute('aria-pressed', String(btn.dataset.monSort === state.monitorSort));
  }
}

function syncSearch(hosts) {
  const wrap = $('#rp-mon-search-wrap');
  const input = $('#rp-mon-search');
  const clear = $('#rp-mon-search-clear');
  const show = hosts.length >= 5;
  // 搜索框只在 >=5 台主机时可见;隐藏时必须清词,否则列表被不可见的过滤条件锁死
  if (!show && state.monitorQuery) {
    state.monitorQuery = '';
    if (input) input.value = '';
  }
  wrap?.classList?.toggle('hidden', !show);
  input?.classList?.toggle('hidden', !show);
  clear?.classList?.toggle('hidden', !show || !state.monitorQuery);
  if (input && input.value !== state.monitorQuery) input.value = state.monitorQuery;
}

function renderL1(hosts) {
  closeSwitcher();
  $('#rp-mon-l1')?.classList?.remove('hidden');
  $('#rp-mon-l2')?.classList?.add('hidden');
  setSummary(hosts);
  syncSortButtons();
  syncSearch(hosts);

  const grid = $('#rp-mon-grid');
  if (!grid) return;
  const { online, errors, manual, live } = monitorCounts(hosts);
  const q = String(state.monitorQuery || '').trim().toLowerCase();
  const match = (h) => !q || `${h.name} ${h.addr}`.toLowerCase().includes(q);

  const cards = [...errors, ...orderLiveHosts(live)].filter(match).map(renderHostCard);
  const manualHosts = manual.filter(match);
  // 主动断开的主机不该把总览挤满:有在线主机且 >=2 台时折进底部一行
  const foldManual = !q && online.length > 0 && manualHosts.length >= 2;
  if (foldManual) {
    const expanded = !!state.monitorManualExpanded;
    cards.push(`
      <div class="mon-manual-group">
        <button type="button" class="mon-manual-toggle" data-mon="toggle-manual" aria-expanded="${expanded}">
          <span class="mon-manual-toggle-left"><span class="dot idle" aria-hidden="true"></span><span>已手动断开 (${manualHosts.length})</span></span>
          <span class="chev">${icon('chevronDown', { size: 13 })}</span>
        </button>
        ${expanded ? `<div class="mon-manual-subgrid">${manualHosts.map(renderHostCard).join('')}</div>` : ''}
      </div>`);
  } else {
    cards.push(...manualHosts.map(renderHostCard));
  }

  if (!cards.length) {
    grid.innerHTML = `<div class="rp-mon-empty">
      <div class="rp-mon-empty-title">没有匹配的主机</div>
      <div class="rp-mon-empty-desc">清空搜索关键词可查看全部 ${hosts.length} 台主机。</div>
    </div>`;
    return;
  }
  grid.innerHTML = cards.join('');
}

function renderMonitorEmpty() {
  closeSwitcher();
  $('#rp-mon-l1')?.classList?.add('hidden');
  $('#rp-mon-l2')?.classList?.remove('hidden');
  $('#rp-mon-l2-bar')?.classList?.add('hidden');
  $('#rp-mon-hero')?.classList?.add('hidden');
  $('#rp-diag-card')?.classList?.add('hidden');
  $('#rp-mon-unsupported')?.classList?.add('hidden');
  $('#rp-mon-cards')?.classList?.add('hidden');
  $('#rp-mon-empty')?.classList?.remove('hidden');
  const dot = $('#rp-mon-status-dot');
  if (dot) dot.className = 'dot idle';
  const hostEl = $('#rp-mon-host');
  if (hostEl) hostEl.textContent = '尚未建立连接';
  const pill = $('#rp-mon-state-pill');
  if (pill) { pill.textContent = '未连接'; pill.dataset.state = 'idle'; }
  $('#rp-mon-hero-cur')?.classList?.add('hidden');
  $('#rp-mon-hero-sess')?.classList?.add('hidden');
  const title = $('#rp-mon-empty-title');
  const desc = $('#rp-mon-empty-desc');
  if (title) title.textContent = '暂无实时监控数据';
  if (desc) desc.textContent = '从左侧主机列表连接任意 SSH 会话后，将自动展示 CPU、内存、磁盘、网络趋势与连接诊断。';
}

/// 页签红点是「全局告警」:任意主机非手动断开都在这里亮红,不只是当前看的这台。
function renderMonitorDot(hosts) {
  const dot = $('#rp-mon-dot');
  if (!dot) return;
  if (!hosts.length) {
    dot.classList.add('hidden');
    dot.dataset.state = 'idle';
    return;
  }
  dot.classList.remove('hidden');
  if (hosts.some((h) => !isLiveHost(h) && !h.manualDisconnect)) { dot.dataset.state = 'disconnected'; return; }
  if (hosts.some((h) => h.status === 'connected')) { dot.dataset.state = 'connected'; return; }
  dot.dataset.state = hosts.some((h) => h.status === 'connecting') ? 'connecting' : 'disconnected';
}

function resolveMonitorView(hosts) {
  if (!hosts.length) return { mode: 'empty' };
  // 只有 1 台主机时没有"总览"可看:直落 L2,并隐藏返回栏(见 renderL2)
  if (hosts.length === 1) {
    state.monitorView = 'auto';
    state.monitorHostKey = hosts[0].hostKey;
    return { mode: 'l2', host: hosts[0] };
  }
  if (state.monitorView !== 'l2') return { mode: 'l1' };
  const host = hosts.find((h) => h.hostKey === state.monitorHostKey)
    || hosts.find((h) => h.isCurrent)
    || hosts[0];
  state.monitorHostKey = host.hostKey;
  return { mode: 'l2', host };
}

function renderDiagCard(host) {
  const card = $('#rp-diag-card');
  if (!card) return;
  card.classList.remove('hidden');
  const summary = host.diagSummary || (host.manualDisconnect ? '已手动断开连接' : '连接已断开');
  const raw = host.manualDisconnect ? '' : String(host.diagRaw || '');
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
  setText('#rp-diag-summary', summary);
  setText('#rp-diag-sub', host.manualDisconnect
    ? '你已主动断开当前会话，随时可以一键重连。'
    : '检查网络连通性、端口或凭据，或交由 AI 排查。');
  setText('#rp-diag-target', host.addr || host.name);
  setText('#rp-diag-status', host.status);
  setText('#rp-diag-raw', raw || '无额外底层错误输出（正常关闭或手动断开）');
}

/* ---------------- 折线图时间轴 + 悬停明细(#4) ---------------- */

// 三张折线图的静态 DOM 锚点:曲线、准星、高亮点、浮层、时间轴都是 index.html 里
// 一次铺好的节点,3s 采样只原位改属性/文本 —— 零重建,悬停才不会闪。
// 一律按 id 取值(不在 wrap 内 querySelector):单测的轻量 DOM 桩只记忆
// document.querySelector('#id'),子节点查询拿到的是临时节点。
const CHART_DOM = {
  cpu: {
    wrap: '#rp-mon-cpu-wrap', cross: '#rp-mon-cpu-cross', dot: '#rp-mon-cpu-hdot', dot2: null,
    tt: '#rp-mon-cpu-tt', axis: '#rp-mon-cpu-axis',
    axisStart: '#rp-mon-cpu-axis-start', axisMid: '#rp-mon-cpu-axis-mid', axisEnd: '#rp-mon-cpu-axis-end',
  },
  mem: {
    wrap: '#rp-mon-mem-wrap', cross: '#rp-mon-mem-cross', dot: '#rp-mon-mem-hdot', dot2: null,
    tt: '#rp-mon-mem-tt', axis: '#rp-mon-mem-axis',
    axisStart: '#rp-mon-mem-axis-start', axisMid: '#rp-mon-mem-axis-mid', axisEnd: '#rp-mon-mem-axis-end',
  },
  net: {
    wrap: '#rp-mon-net-wrap', cross: '#rp-mon-net-cross', dot: '#rp-mon-net-hdot-rx', dot2: '#rp-mon-net-hdot-tx',
    tt: '#rp-mon-net-tt', axis: '#rp-mon-net-axis',
    axisStart: '#rp-mon-net-axis-start', axisMid: '#rp-mon-net-axis-mid', axisEnd: '#rp-mon-net-axis-end',
  },
};
const CHART_KEYS = Object.keys(CHART_DOM);
const CHART_VIEW_W = 260;
const CHART_VIEW_H = 64;
// 与 plotDrawerSeries 的 padX 必须一致:悬停吸附索引按同一套坐标换算。
const CHART_PAD_X = 8;
const CHART_PLOT_W = CHART_VIEW_W - CHART_PAD_X * 2;

// 每张图的坐标快照:{ count, ts, coords }(+ 内存当帧读数 / 网络双系列 rx,tx)
const seriesSnapshots = new Map();
// 悬停态:active=指针仍在图上,clientX=最后一次屏幕横坐标。3s 采样刷新时用它
// 重算吸附点,不必等下一个 pointermove。
const chartHoverState = new Map();
let chartHostKey = null;
const chartHoverBoundEls = new Set();

function hideChartHover(key) {
  const dom = CHART_DOM[key];
  const wrap = $(dom.wrap);
  if (wrap) wrap.dataset.hover = 'false';
  for (const sel of [dom.dot, dom.dot2]) {
    const el = sel ? $(sel) : null;
    if (el) el.dataset.visible = 'false';
  }
  const tt = $(dom.tt);
  if (tt) {
    // 归位到图区左上角:隐藏态浮层不能沿用上一次的 left/top —— 面板从 360px
    // 拖窄到 260px 时,停在旧右侧位置的 stale 盒会把 #rp-mon-cards 的
    // scrollWidth 撑过 clientWidth(图区因此不再需要 overflow:hidden,
    // 高亮圆点的 1px 外环也就能完整画出来)。
    tt.style.left = '0px';
    tt.style.top = '0px';
    if (tt.dataset) tt.dataset.side = '';
    tt.setAttribute('aria-hidden', 'true');
  }
}

/// 把一条历史队列末尾对齐到 len:源比目标长取末尾 len 项,源比目标短头部补 fill。
/// ts / memUsedMB 必须配「这张图自己画了多少点」——旧 Array 队列升级后 cpu 被补齐到
/// 3 帧而 mem 只有 1 帧,直接塞全局 tsHist 会让时间与取值整体错位一格。
function tailAlign(arr, len, fill = null) {
  if (!(len > 0)) return [];
  const src = Array.isArray(arr) ? arr : [];
  if (src.length >= len) return src.slice(src.length - len);
  const head = new Array(len - src.length).fill(fill);
  return [...head, ...src];
}

/// X 轴三档自适应:n=0 或无 ts → empty(隐藏,不伪造时间);n=1 只右端显示当前
/// 时刻;n=2 起/止;n>=3 起/中/终(窄档由 @container 隐去中点)。
function applyChartAxis(key, tsArr) {
  const dom = CHART_DOM[key];
  const axis = $(dom.axis);
  if (!axis) return;
  const startEl = $(dom.axisStart);
  const midEl = $(dom.axisMid);
  const endEl = $(dom.axisEnd);
  const setText = (el, txt) => { if (el) el.textContent = txt; };
  const clear = () => { setText(startEl, ''); setText(midEl, ''); setText(endEl, ''); };
  const n = Array.isArray(tsArr) ? tsArr.length : 0;
  const times = Array.from({ length: n }, (_, i) => fmtTimeHMS(tsArr[i]));

  if (!n || !times.some((t) => t)) {
    axis.dataset.axis = 'empty';
    clear();
    return;
  }
  if (n === 1) {
    axis.dataset.axis = 'single';
    clear();
    setText(endEl, times[0]);
    return;
  }
  if (n === 2) {
    axis.dataset.axis = 'two';
    clear();
    setText(startEl, times[0]);
    setText(endEl, times[1]);
    return;
  }
  axis.dataset.axis = 'three';
  // 起/中/终必须对应曲线左/中/右三个真实采样点,中点取中间样本的时刻
  setText(startEl, times[0]);
  setText(midEl, times[Math.floor((n - 1) / 2)]);
  setText(endEl, times[n - 1]);
}

/// 悬停刷新:按最近采样点吸附,画出 1px 准星 + 正圆高亮点(网络双系列同时高亮
/// ↓rx/↑tx),并把明细卡双向钳制在绘图区 [2px, wrap-2px] 内(不遮卡头/时间轴)。
function applyChartHover(key) {
  const dom = CHART_DOM[key];
  const wrap = $(dom.wrap);
  if (!wrap) return;
  const snap = seriesSnapshots.get(key);
  const hs = chartHoverState.get(key);
  const rect = typeof wrap.getBoundingClientRect === 'function'
    ? wrap.getBoundingClientRect()
    : { left: 0, top: 0, width: 0, height: 0 };
  // 无悬停态 / 无样本点 / 容器不可见(面板收起、切到 AI 页签)一律彻底清态。
  // 容器宽 0 时若继续往下写,会在隐藏容器里留下 data-hover="true" 的幽灵浮层,
  // 而且 chartHoverState 还活着 —— 来一次新采样就自动「复活」。
  if (!hs || !hs.active || !snap || !snap.count || !(rect.width > 0)) {
    chartHoverState.delete(key);
    hideChartHover(key);
    return;
  }

  const n = snap.count;
  let idx = 0;
  if (n > 1) {
    const u = Math.max(0, Math.min(1, (hs.clientX - rect.left) / rect.width));
    const svgX = u * CHART_VIEW_W;
    idx = Math.max(0, Math.min(n - 1, Math.round(((svgX - CHART_PAD_X) / CHART_PLOT_W) * (n - 1))));
  }

  const primaryCoords = key === 'net' ? snap.rxCoords : snap.coords;
  const primaryPt = primaryCoords && primaryCoords[idx] ? primaryCoords[idx] : null;
  if (!primaryPt) {
    chartHoverState.delete(key);
    hideChartHover(key);
    return;
  }

  const xSvg = primaryPt[0];
  const ySvg = primaryPt[1];
  const xPct = (xSvg / CHART_VIEW_W) * 100;
  const cross = $(dom.cross);
  if (cross) cross.style.left = `${xPct.toFixed(3)}%`;

  const dotPrimary = dom.dot ? $(dom.dot) : null;
  const dotSecondaryEl = dom.dot2 ? $(dom.dot2) : null;
  let anchorYSvg = ySvg;
  let primaryVisible = true;

  if (key === 'net') {
    // 单侧历史时两条曲线仍按等长对齐(缺的一侧补 0 才画得出),但「这一帧是否真有
    // 这个方向的数据」由明细数组判定:没有就收起对应高亮点,不留幽灵点、也不伪造 0 B/s。
    const rxHas = Array.isArray(snap.rx) && snap.rx[idx] != null;
    const txHas = Array.isArray(snap.tx) && snap.tx[idx] != null;
    const txPt = txHas && snap.txCoords && snap.txCoords[idx] ? snap.txCoords[idx] : null;
    primaryVisible = rxHas;
    if (rxHas && txPt) anchorYSvg = (ySvg + txPt[1]) / 2;
    else if (!rxHas && txPt) anchorYSvg = txPt[1];
    if (dotSecondaryEl) {
      if (txPt) {
        dotSecondaryEl.style.left = `${xPct.toFixed(3)}%`;
        dotSecondaryEl.style.top = `${((txPt[1] / CHART_VIEW_H) * 100).toFixed(3)}%`;
        dotSecondaryEl.dataset.visible = 'true';
      } else {
        dotSecondaryEl.dataset.visible = 'false';
      }
    }
  }
  if (dotPrimary) {
    if (primaryVisible) {
      dotPrimary.style.left = `${xPct.toFixed(3)}%`;
      dotPrimary.style.top = `${((ySvg / CHART_VIEW_H) * 100).toFixed(3)}%`;
      dotPrimary.dataset.visible = 'true';
    } else {
      dotPrimary.dataset.visible = 'false';
    }
  }

  const tt = $(dom.tt);
  if (!tt) return;
  const timeStr = fmtTimeHMS(snap.ts ? snap.ts[idx] : null);
  let html = timeStr ? `<div class="rp-mon-tt-time">${timeStr}</div>` : '';
  if (key === 'cpu') {
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-dot is-cpu"></span><strong class="rp-mon-tt-val">${fmtDrawerPct(snap.vals[idx])}</strong></div>`;
  } else if (key === 'mem') {
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-dot is-mem"></span><strong class="rp-mon-tt-val">${fmtDrawerPct(snap.vals[idx])}</strong></div>`;
    const used = snap.memUsedMB ? snap.memUsedMB[idx] : null;
    const total = snap.memTotalMB;
    // 当帧缺 memUsedMB / 主机总内存时降级成只有占用率一行,绝不拿比例伪造 GB
    if (Number.isFinite(used) && Number.isFinite(total)) {
      const avail = Math.max(0, total - used);
      html += `<div class="rp-mon-tt-sub">已用 ${fmtMemSize(used, total)} · 可用 ${fmtMemSize(avail, total)}</div>`;
    }
  } else if (key === 'net') {
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-arrow is-rx">↓</span><strong class="rp-mon-tt-val">${fmtBytes(snap.rx[idx])}</strong></div>`;
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-arrow is-tx">↑</span><strong class="rp-mon-tt-val">${fmtBytes(snap.tx[idx])}</strong></div>`;
  }
  tt.innerHTML = html;
  tt.setAttribute('aria-hidden', 'false');
  wrap.dataset.hover = 'true';

  // 必须先写内容再量尺寸:浮层高度随行数变(CPU 2 行 / 内存 3 行 / 网络 3 行),
  // 量早了会让翻转与钳制点整体偏移一行。
  const wrapW = rect.width;
  const wrapH = rect.height || CHART_VIEW_H;
  const tw = Number(tt.offsetWidth) || 0;
  const th = Number(tt.offsetHeight) || 0;
  const GAP = 8;
  const PAD = 2;
  const anchorXPx = (xSvg / CHART_VIEW_W) * wrapW;
  const anchorYPx = (anchorYSvg / CHART_VIEW_H) * wrapH;

  // 水平:优先右侧;右边放不下整体翻到左侧;最后再双向钳回绘图区
  let leftPx = anchorXPx + GAP;
  if (leftPx + tw > wrapW - PAD) leftPx = anchorXPx - GAP - tw;
  leftPx = Math.max(PAD, Math.min(wrapW - tw - PAD, leftPx));

  // 垂直:以高亮点为中心上下对齐,并钳在绘图区上下边界内
  let topPx = Math.max(PAD, Math.min(wrapH - th - PAD, anchorYPx - th / 2));

  tt.style.left = `${Math.round(leftPx)}px`;
  tt.style.top = `${Math.round(topPx)}px`;
  tt.dataset.side = leftPx < anchorXPx ? 'left' : 'right';
}

/// 指针进出/取消只改状态再刷一次浮层;监听按元素去重(静态节点只绑一次)。
function bindChartHover() {
  for (const key of CHART_KEYS) {
    const wrap = $(CHART_DOM[key].wrap);
    if (!wrap || typeof wrap.addEventListener !== 'function') continue;
    if (chartHoverBoundEls.has(wrap)) continue;
    chartHoverBoundEls.add(wrap);
    const track = (e) => {
      const snap = seriesSnapshots.get(key);
      if (!snap || !snap.count) return;
      const clientX = Number(e?.clientX);
      if (!Number.isFinite(clientX)) return;
      chartHoverState.set(key, { active: true, clientX });
      applyChartHover(key);
    };
    wrap.addEventListener('pointerenter', track);
    wrap.addEventListener('pointermove', track);
    const clear = () => {
      chartHoverState.delete(key);
      applyChartHover(key);
    };
    wrap.addEventListener('pointerleave', clear);
    wrap.addEventListener('pointercancel', clear);
  }
}

/// 切主机 / 切 L1 总览 / 主机断连:立刻收掉三张图的悬停浮层与保存的指针坐标,
/// 否则换一台主机后旧 clientX 会吸附到新主机毫不相干的历史点上。
function clearChartHover() {
  chartHoverState.clear();
  chartHostKey = null;
  for (const key of CHART_KEYS) hideChartHover(key);
}

function renderTrendCharts(host) {
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
  const m = host.metrics;
  // 旧格式(普通数组只存 CPU)没有时间轴与内存当帧读数:整列按「无 ts」降级
  const legacy = Array.isArray(host.hist);
  const rawHist = legacy ? {} : (host.hist || {});
  const cpuHist = (legacy ? host.hist : (rawHist.cpu || [])).slice(-24);
  const memHist = (rawHist.mem || []).slice(-24);
  const rxHist = (rawHist.rx || []).slice(-24);
  const txHist = (rawHist.tx || []).slice(-24);
  const tsHist = (rawHist.ts || []).slice(-24);
  const memUsedHist = (rawHist.memUsedMB || []).slice(-24);
  const memTotalMB = rawHist.memTotalMB ?? null;

  // 换了一台主机:旧的悬停坐标没有意义,先清干净再渲染
  if (chartHostKey !== host.hostKey) {
    chartHoverState.clear();
    chartHostKey = host.hostKey;
  }

  // CPU 卡
  setText('#rp-mon-cpu-val', m ? fmtDrawerPct(m.cpuPct) : '–');
  const cpuData = cpuHist.length && m?.cpuPct != null ? cpuHist : [];
  if (cpuData.length) {
    setText('#rp-mon-cpu-max', fmtDrawerPct(Math.max(...cpuData)));
    setText('#rp-mon-cpu-avg', fmtDrawerPct(cpuData.reduce((a, b) => a + b, 0) / cpuData.length));
  } else {
    setText('#rp-mon-cpu-max', '–');
    setText('#rp-mon-cpu-avg', '–');
  }
  const cpuCoords = plotDrawerSeries(cpuData, 100, $('#rp-mon-cpu-line'), $('#rp-mon-cpu-area'), $('#rp-mon-cpu-pt'));
  seriesSnapshots.set('cpu', {
    count: cpuData.length, vals: cpuData, ts: tailAlign(tsHist, cpuData.length), coords: cpuCoords,
  });

  // 内存卡
  setText('#rp-mon-mem-val', m ? fmtDrawerPct(m.memPct) : '–');
  setText('#rp-mon-mem-det', m ? fmtMemPair(m.memUsedMB, m.memTotalMB) : '');
  const memData = memHist.length && m?.memPct != null ? memHist : [];
  if (memData.length) {
    setText('#rp-mon-mem-max', fmtDrawerPct(Math.max(...memData)));
    if (m.memUsedMB != null && m.memTotalMB != null) {
      const availMB = Math.max(0, m.memTotalMB - m.memUsedMB);
      setText('#rp-mon-mem-avail', m.memTotalMB >= 1024 ? `${trim1(availMB / 1024)}GB` : `${Math.round(availMB)}MB`);
    } else {
      setText('#rp-mon-mem-avail', fmtDrawerPct(100 - m.memPct));
    }
  } else {
    setText('#rp-mon-mem-max', '–');
    setText('#rp-mon-mem-avail', '–');
  }
  const memCoords = plotDrawerSeries(memData, 100, $('#rp-mon-mem-line'), $('#rp-mon-mem-area'), $('#rp-mon-mem-pt'));
  seriesSnapshots.set('mem', {
    count: memData.length, vals: memData, coords: memCoords,
    ts: tailAlign(tsHist, memData.length), memUsedMB: tailAlign(memUsedHist, memData.length), memTotalMB,
  });

  // 磁盘卡
  const diskPct = m?.diskPct;
  setText('#rp-mon-disk-val', diskPct == null ? '–' : fmtDrawerPct(diskPct));
  setText('#rp-mon-disk-det', m ? fmtDiskPair(m.diskUsedGB, m.diskTotalGB) : '');
  if (m && m.diskUsedGB != null && m.diskTotalGB != null) {
    const availGB = Math.max(0, m.diskTotalGB - m.diskUsedGB);
    setText('#rp-mon-disk-avail', availGB >= 1024 ? `${trim1(availGB / 1024)}TB` : `${trim1(availGB)}GB`);
  } else {
    setText('#rp-mon-disk-avail', '–');
  }
  const diskFill = $('#rp-mon-disk-fill');
  if (diskFill) {
    const pct = diskPct == null ? 0 : Math.max(0, Math.min(100, diskPct));
    diskFill.style.width = `${pct}%`;
    diskFill.classList.toggle('warn', pct >= 70 && pct < 90);
    diskFill.classList.toggle('hot', pct >= 90);
  }

  // 网络吞吐卡
  setText('#rp-mon-net-rx', m ? fmtBytes(m.rxBps) : '–');
  setText('#rp-mon-net-tx', m ? fmtBytes(m.txBps) : '–');
  const hasNet = (rxHist.length || txHist.length) && m && (m.rxBps != null || m.txBps != null);
  let rxCoords = [];
  let txCoords = [];
  let rxData = [];
  let txData = [];
  // 明细卡用的对齐数组:整侧没有历史时补 null(显示「–」),不把补位的 0 当成
  // 「这一帧其实是 0 B/s」。
  let rxSeries = [];
  let txSeries = [];
  let netLen = 0;
  if (hasNet) {
    const maxRx = rxHist.length ? Math.max(...rxHist) : (m.rxBps || 0);
    const maxTx = txHist.length ? Math.max(...txHist) : (m.txBps || 0);
    const ceiling = calcNetCeiling(Math.max(maxRx, maxTx, m.rxBps || 0, m.txBps || 0));
    setText('#rp-mon-net-max-rx', fmtBytes(maxRx));
    setText('#rp-mon-net-max-tx', fmtBytes(maxTx));
    setText('#rp-mon-net-scale', `标尺 ${fmtBytes(ceiling)}`);
    // ↓/↑ 两条历史长度可能不等(旧队列升级、只采到单侧字段):末尾对齐到长的一侧,
    // 否则坐标数组长度被短的一侧锁死,悬停只能吸到第一个点、其余历史不可查。
    netLen = Math.max(rxHist.length, txHist.length);
    rxData = tailAlign(rxHist, netLen, 0);
    txData = tailAlign(txHist, netLen, 0);
    rxSeries = tailAlign(rxHist, netLen, null);
    txSeries = tailAlign(txHist, netLen, null);
    rxCoords = plotDrawerSeries(rxData, ceiling, $('#rp-mon-net-rx-line'), $('#rp-mon-net-rx-area'), $('#rp-mon-net-rx-pt'));
    txCoords = plotDrawerSeries(txData, ceiling, $('#rp-mon-net-tx-line'), null, $('#rp-mon-net-tx-pt'));
  } else {
    setText('#rp-mon-net-max-rx', '–');
    setText('#rp-mon-net-max-tx', '–');
    setText('#rp-mon-net-scale', '标尺 –');
    plotDrawerSeries([], 10240, $('#rp-mon-net-rx-line'), $('#rp-mon-net-rx-area'), $('#rp-mon-net-rx-pt'));
    plotDrawerSeries([], 10240, $('#rp-mon-net-tx-line'), null, $('#rp-mon-net-tx-pt'));
  }
  seriesSnapshots.set('net', {
    count: netLen, rx: rxSeries, tx: txSeries, ts: tailAlign(tsHist, netLen), rxCoords, txCoords,
  });

  // 时间轴与可悬停标记跟着「这张图到底有没有样本点」走:空态隐藏时间刻度,
  // 也不给 crosshair 光标(没有点可查)。
  for (const key of CHART_KEYS) {
    const snap = seriesSnapshots.get(key);
    const wrap = $(CHART_DOM[key].wrap);
    if (wrap) wrap.dataset.hasData = String(!!(snap && snap.count));
    // 时间刻度必须配这张图自己的末尾对齐 ts:旧 Array 队列升级后 cpu 3 帧而
    // mem 只有 1 帧,塞全局 tsHist 会让刻度与曲线错位。
    applyChartAxis(key, snap && snap.count ? snap.ts : []);
  }

  // 3s 新采样:曲线与快照刚更新完,就在同一同步调用栈里按保存的 clientX 重算
  // 吸附点与浮层位置 —— 不经过 data-hover=false 的隐藏/重显周期,指针不闪。
  bindChartHover();
  for (const key of CHART_KEYS) applyChartHover(key);
}

// L2 顶栏的主机快切菜单是否展开(纯 UI 态,不进 state)。
// 同时注册进全局 overlay-manager:点外关闭 / 单一 Esc 栈 / nebula:close-menus 都由它统一处理,
// 窄屏 body.rp-overlay 下按 Esc 先收快切菜单、再收监控抽屉。
let switcherOpen = false;
let switcherUnregistering = false;

function hideSwitcherDom() {
  const btn = $('#rp-mon-switcher');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  const menu = $('#rp-mon-menu');
  if (!menu) return;
  menu.classList.add('hidden');
  if (menu.innerHTML) menu.innerHTML = '';
}

/// overlay-manager 侧关闭(点外 / Esc / 互斥 / close-menus / resize)时收敛 UI 态。
/// 这时 overlay 条目已被摘除,不能再回调 closeOverlay,否则与 setMonitorSwitcherOpen 形成回环。
function collapseSwitcherFromOverlay(opts = {}) {
  if (!switcherOpen) return;
  switcherOpen = false;
  hideSwitcherDom();
  if (opts.focusTrigger) $('#rp-mon-switcher')?.focus?.();
}

function syncSwitcherOverlay() {
  if (switcherOpen) {
    openOverlay({
      id: 'monitor-switcher',
      kind: 'popover',
      group: 'popover',
      el: () => $('#rp-mon-menu'),
      triggers: () => $('#rp-mon-switcher'),
      closeOnResize: false,
      close: (opts) => collapseSwitcherFromOverlay(opts),
    });
    return;
  }
  if (switcherUnregistering || !isOverlayOpen('monitor-switcher')) return;
  switcherUnregistering = true;
  try {
    closeOverlay('monitor-switcher', { focusTrigger: false, reason: 'switcher-closed' });
  } finally {
    switcherUnregistering = false;
  }
}

export function setMonitorSwitcherOpen(open) {
  const next = !!open;
  if (switcherOpen === next) return;
  switcherOpen = next;
  renderMonitorDrawer();
  syncSwitcherOverlay();
  if (switcherOpen) $('#rp-mon-menu')?.querySelector?.('.rp-mon-menu-item[aria-selected="true"]')?.focus?.();
}

export function toggleMonitorSwitcher() { setMonitorSwitcherOpen(!switcherOpen); }

export const monitorSwitcherOpen = () => switcherOpen;

/// 内部收起(离开 L2 / 主机数 <2 / 返回总览):只收敛 UI 并同步弹层栈,不抢焦点。
function closeSwitcher() {
  if (!switcherOpen) return;
  switcherOpen = false;
  hideSwitcherDom();
  syncSwitcherOverlay();
}

function renderSwitcher(hosts, host) {
  const btn = $('#rp-mon-switcher');
  if (btn) btn.setAttribute('aria-expanded', String(switcherOpen));
  const dot = $('#rp-mon-switcher-dot');
  if (dot) dot.className = `dot ${host.status === 'error' ? 'error' : host.status}`;
  const name = $('#rp-mon-switcher-name');
  if (name) { name.textContent = host.name; name.title = host.addr; }
  const menu = $('#rp-mon-menu');
  if (!menu) return;
  menu.classList.toggle('hidden', !switcherOpen);
  if (!switcherOpen) { if (menu.innerHTML) menu.innerHTML = ''; return; }
  // ssh:metrics 周期刷新会反复走到这里:内容没变就不重写 DOM,
  // 变了也要把焦点还给重绘前聚焦的那个主机选项(否则键盘用户被踢回 body)。
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const focusHost = active && typeof menu.contains === 'function' && menu.contains(active)
    ? (active.closest?.('[data-host]')?.dataset?.host ?? null)
    : null;
  const html = hosts.map((h) => {
    const meta = h.status === 'connected' ? fmtLat(h.metrics?.latencyMs) : h.manualDisconnect ? '手动断开' : '已断开';
    return `<button type="button" class="rp-mon-menu-item" role="option" aria-selected="${h.hostKey === host.hostKey}"`
      + ` data-mon="pick-host" data-host="${esc(h.hostKey)}">`
      + `<span class="dot ${h.status === 'error' ? 'error' : h.status}" aria-hidden="true"></span>`
      + `<span class="rp-mon-menu-name">${esc(h.name)}</span>`
      + `${h.isCurrent ? '<span class="mon-badge-cur">当前</span>' : ''}`
      + `<span class="rp-mon-menu-meta">${esc(meta)}</span></button>`;
  }).join('');
  if (menu.innerHTML === html) return;
  menu.innerHTML = html;
  if (focusHost) {
    const items = typeof menu.querySelectorAll === 'function' ? [...menu.querySelectorAll('[data-host]')] : [];
    items.find((el) => el.dataset?.host === focusHost)?.focus?.();
  }
}

function renderL2(hosts, host) {
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
  $('#rp-mon-l1')?.classList?.add('hidden');
  $('#rp-mon-l2')?.classList?.remove('hidden');
  $('#rp-mon-empty')?.classList?.add('hidden');
  $('#rp-mon-hero')?.classList?.remove('hidden');
  // 「带指标快照问 AI」只在真的采到了指标时才有意义：断开/连接中/不支持监控时
  // 隐藏并禁用，避免点一下只弹一句「暂无可用指标」。
  const askAi = $('#rp-mon-ask-ai');
  if (askAi) {
    const canAsk = host.status === 'connected' && !(host.metrics && host.metrics.supported === false);
    askAi.classList.toggle('hidden', !canAsk);
    askAi.disabled = !canAsk;
    askAi.setAttribute('aria-hidden', canAsk ? 'false' : 'true');
  }

  // 顶栏只在 >=2 台主机时出现:1 台直落 L2 时"全部主机"没有落点
  const hasBar = hosts.length >= 2;
  $('#rp-mon-l2-bar')?.classList?.toggle('hidden', !hasBar);
  if (!hasBar) { closeSwitcher(); } else {
    setText('#rp-mon-back-lbl', `全部主机 (${hosts.length})`);
    renderSwitcher(hosts, host);
    const jump = $('#rp-mon-jump-term');
    if (jump) {
      jump.dataset.host = host.hostKey;
      jump.dataset.isCurrent = String(host.isCurrent);
      jump.title = host.isCurrent ? '主终端已在此主机' : '切换主终端到此主机';
    }
    setText('#rp-mon-jump-lbl', host.isCurrent ? '当前终端' : '切到终端');
  }

  const connected = host.status === 'connected';
  const connecting = host.status === 'connecting';
  const dot = $('#rp-mon-status-dot');
  if (dot) dot.className = `dot ${host.status}`;
  const hostEl = $('#rp-mon-host');
  if (hostEl) { hostEl.textContent = host.name; hostEl.title = host.addr; }
  const pill = $('#rp-mon-state-pill');
  if (pill) {
    pill.textContent = connected ? '已连接' : connecting ? '连接中' : '已断开';
    pill.dataset.state = connected ? 'connected' : connecting ? 'connecting' : 'disconnected';
  }
  $('#rp-mon-hero-cur')?.classList?.toggle('hidden', !host.isCurrent);
  const sessEl = $('#rp-mon-hero-sess');
  if (sessEl) {
    sessEl.classList.toggle('hidden', host.sessionCount < 2);
    sessEl.textContent = `${host.sessionCount} 会话`;
  }

  const m = host.metrics;
  const latEl = $('#rp-mon-lat');
  const sub = $('#rp-mon-hero-sub');
  if (connected) {
    sub?.classList?.remove('hidden');
    if (latEl) {
      const ms = m?.latencyMs;
      latEl.textContent = fmtLat(ms);
      latEl.classList.toggle('lat-ok', ms != null && ms < 75);
      latEl.classList.toggle('lat-mid', ms != null && ms >= 75 && ms < 200);
      latEl.classList.toggle('lat-bad', ms != null && ms >= 200);
    }
    setText('#rp-mon-addr', host.addr);
    const addrEl = $('#rp-mon-addr');
    if (addrEl) addrEl.title = host.addr;
  } else {
    sub?.classList?.add('hidden');
  }

  const cardsEl = $('#rp-mon-cards');
  const unsupEl = $('#rp-mon-unsupported');
  const diagCard = $('#rp-diag-card');
  if (!connected) {
    cardsEl?.classList?.add('hidden');
    unsupEl?.classList?.add('hidden');
    // 主机断连/重连中:曲线不再更新,悬停浮层必须立刻收起(保留会挂着旧读数)
    clearChartHover();
    if (connecting) {
      diagCard?.classList?.add('hidden');
      $('#rp-mon-empty')?.classList?.remove('hidden');
      setText('#rp-mon-empty-title', '正在建立 SSH 连接…');
      setText('#rp-mon-empty-desc', '握手完成后将自动开始采集 CPU、内存、磁盘与网络指标。');
      return;
    }
    renderDiagCard(host);
    return;
  }

  diagCard?.classList?.add('hidden');
  if (m && m.supported === false) {
    unsupEl?.classList?.remove('hidden');
    cardsEl?.classList?.add('hidden');
    clearChartHover();
    return;
  }
  unsupEl?.classList?.add('hidden');
  cardsEl?.classList?.remove('hidden');
  renderTrendCharts(host);
}

/* ---------------- 监控面板交互(L1 卡片 / L2 顶栏) ---------------- */

/// 点 L1 卡片:只把监控焦点移到该主机的 L2,主终端不动。
export function openMonitorHost(hostKey) {
  if (!hostKey) return;
  state.monitorHostKey = hostKey;
  state.monitorView = 'l2';
  closeSwitcher();
  renderMonitorDrawer();
}

/// 返回 L1 多机总览。
export function openMonitorOverview() {
  state.monitorView = 'l1';
  closeSwitcher();
  renderMonitorDrawer();
}

export function setMonitorSort(mode) {
  if (mode !== 'current-first' && mode !== 'error-first') return;
  state.monitorSort = mode;
  renderMonitorDrawer();
}

export function setMonitorQuery(query) {
  state.monitorQuery = String(query ?? '');
  renderMonitorDrawer();
}

export function toggleMonitorManualGroup() {
  state.monitorManualExpanded = !state.monitorManualExpanded;
  renderMonitorDrawer();
}

/// 某台主机用哪个会话执行「切到终端 / 重连 / AI 诊断」:代表会话优先,
/// 已连接的那条优先(representative 已经是这个语义)。hostKey 省略时取
/// 当前监控焦点,焦点失效则退回当前活动主机。
export function sessionIdForHost(hostKey) {
  const key = hostKey || state.monitorHostKey;
  const hosts = aggregateMonitoredHosts();
  const host = hosts.find((h) => h.hostKey === key)
    || hosts.find((h) => h.isCurrent)
    || hosts[0];
  return host ? host.primarySession.sessionId : null;
}

/// L2 当前查看的主机(供 entry.js 的重连/诊断按目标会话执行)。
export function currentMonitorHost() {
  const hosts = aggregateMonitoredHosts();
  return hosts.find((h) => h.hostKey === state.monitorHostKey) || hosts.find((h) => h.isCurrent) || hosts[0] || null;
}

export function renderMonitorBar() {
  const bar = $('#monitor-bar');
  // 监控固定显示在状态栏,不再有开关(旧 #btn-monitor 已移除)。
  // 无活动会话时隐藏:此时状态栏显示"就绪 — 尚未建立连接",监控块没有意义。
  const active = state.activeId ? state.sessions.get(state.activeId) : null;
  // 未连接时同样隐藏:指标来自 SSH 会话,断开后 entry.js 已删掉 metrics,
  // 这一整块只剩一排"–",却仍占几百像素,把断开原因和重连提示挤成省略号。
  // 断开态状态栏最该说清"为什么断、怎么连回来",这几个空仪表没有任何信息。
  if (!active || active.status !== 'connected') {
    bar.classList.add('hidden');
    renderMonitorDrawer();
    return;
  }
  bar.classList.remove('hidden');
  const m = state.metrics.get(state.activeId);
  const set = (id, txt) => { $(id).textContent = txt; };
  // 数值槽是定长的,超大主机(如 100TB 盘)的详情可能被裁掉;裁切时把完整值放进
  // title,悬停仍可读到精确数字 —— 定长换来的稳定不该以丢信息为代价。
  const setV = (id, txt) => { const el = $(id); el.textContent = txt; el.title = txt; };
  // 延迟按阈值着色(<75ms 绿 / <200ms 琥珀 / 更高红):这是单次往返的
  // 真实 RTT,同城直连在绿档、跨省多半琥珀、跨国专线进红档 —— 阈值按
  // 用户敲一个键到看到回显的感知划档,不用读数字也能判断链路质量。
  const setLat = (ms) => {
    const el = $('#mon-lat');
    el.textContent = fmtLat(ms);
    el.title = ms == null ? '' : `连接延迟(单次往返):${fmtLat(ms)}`;
    el.classList.toggle('lat-ok', ms != null && ms < 75);
    el.classList.toggle('lat-mid', ms != null && ms >= 75 && ms < 200);
    el.classList.toggle('lat-bad', ms != null && ms >= 200);
  };
  if (!m) {
    bar.classList.remove('mon-unsupported');
    set('#mon-cpu', '–'); set('#mon-mem', '–'); set('#mon-disk', '–'); set('#mon-rx', '–'); set('#mon-tx', '–');
    setV('#mon-mem-det', ''); setV('#mon-disk-det', '');
    setLat(null);
    set('#mon-note', ''); set('#mon-spark-cpu', '');
    setRing('#mon-cpu-bar', null); setRing('#mon-mem-bar', null); setRing('#mon-disk-bar', null);
    renderMonitorDrawer();
    return;
  }
  if (m.supported === false) {
    // 整条切到"不支持"布局:数值槽位隐藏,避免终态文案把长条撑成两行。
    // 延迟例外:echo 往返不依赖 /proc,非 Linux 主机照样有实时延迟可看。
    bar.classList.add('mon-unsupported');
    set('#mon-cpu', '–'); set('#mon-mem', '–'); set('#mon-disk', '–'); set('#mon-rx', '–'); set('#mon-tx', '–');
    setV('#mon-mem-det', ''); setV('#mon-disk-det', '');
    setLat(m.latencyMs);
    set('#mon-note', '该主机暂不支持资源监控(仅支持 Linux / macOS)');
    set('#mon-spark-cpu', '');
    setRing('#mon-cpu-bar', null); setRing('#mon-mem-bar', null); setRing('#mon-disk-bar', null);
    renderMonitorDrawer();
    return;
  }
  bar.classList.remove('mon-unsupported');

  // 历史队列统一由 recordSessionMetrics 写入(它与 entry.js 的 ssh:metrics
  // 监听器共用去重表,同一个采样不会画成两个点)。
  const histObj = recordSessionMetrics(state.activeId, m) || { cpu: [], mem: [], rx: [], tx: [] };
  const cpuHist = histObj.cpu;

  // 标签与数值分开槽位:数值统一走定宽格式化(≤1 位小数、去尾 .0),
  // 任何取值都只在自己槽内变化,不推动邻居。
  setV('#mon-cpu', fmtPct(m.cpuPct));
  setV('#mon-mem', fmtPct(m.memPct));
  setV('#mon-mem-det', fmtMemPair(m.memUsedMB, m.memTotalMB));
  setV('#mon-disk', m.diskPct == null ? '–' : fmtPct(m.diskPct));
  setV('#mon-disk-det', fmtDiskPair(m.diskUsedGB, m.diskTotalGB));
  setV('#mon-rx', fmtBytes(m.rxBps));
  setV('#mon-tx', fmtBytes(m.txBps));
  setLat(m.latencyMs);
  set('#mon-note', '');
  set('#mon-spark-cpu', spark(cpuHist));
  setRing('#mon-cpu-bar', m.cpuPct);
  setRing('#mon-mem-bar', m.memPct);
  setRing('#mon-disk-bar', m.diskPct);
  renderMonitorDrawer();
}

/* ---------------- AI 设置弹窗 ---------------- */

