// 资源监控:指标采集与监控条
import { $, api, askPrompt, closeModal, openModal, setModalDismissHandler, state, toast } from './core.js';
import { closeOverlay, isOverlayOpen, openOverlay } from './overlay-manager.js';
import { feedTrusted } from './terminal.js';
import { icon } from '../shared/icons.js';
import { parseSnippetVars, previewSnippetCmd, renderSnippetCmd } from '../shared/snippet-vars.js';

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
/// 避免在远程主机上误触;执行只认 ▶。默认原样直出,只有显式开启参数模板
/// (`parameterized === true`)且命令里含合法 {{变量:默认值}} 时,点 ▶ 才先弹
/// 填参弹窗(#modal-snippet-vars),展开后的命令再走同一条发送(带回车)/
/// 填入(不回车)路径;行尾只挂一枚「含 N 个参数」角标,不新增第二个操作入口。
/// 编辑在行内原地把名称/命令文本换成
/// 输入框(单行,与展示行同构),同一时间只允许一行处于编辑态:
/// inputs 只存在于 DOM,开始另一行的编辑即丢弃未保存的修改。
let editingSnippet = null;

/// 是否按参数模板执行:显式 `parameterized` 布尔优先;存量旧数据缺字段时按
/// 「命令里含合法变量」推断 —— Go 模板 {{.Name}} 已被 parseSnippetVars 排除,
/// 不会把 docker stats --format 误判成必填参数。
export function snippetIsParameterized(snippet) {
  if (!snippet) return false;
  if (typeof snippet.parameterized === 'boolean') return snippet.parameterized;
  return parseSnippetVars(snippet.cmd).length > 0;
}

/// 当前条目实际要询问的参数:未开启参数模板或没有合法变量时为空(原样直出)。
export function snippetVarsFor(snippet) {
  if (!snippetIsParameterized(snippet)) return [];
  return parseSnippetVars(snippet.cmd);
}

/// 删除一条常用命令:始终从完整数组 state.settings.snippets 过滤,不能从搜索
/// 过滤后的子集过滤(否则搜索态下删除一条会把未匹配的其他命令一并抹掉)。
export function removeSnippet(snippet) {
  const all = (state.settings && state.settings.snippets) || [];
  state.settings.snippets = all.filter((x) => x !== snippet);
  return state.settings.snippets;
}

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
  items.push({ name, cmd: t.slice(0, 2000), parameterized: false });
  state.settings.snippets = items;
  await saveSnippets();
  toast(`已加入常用命令：${name}`, 'success');
  return true;
}

/// 标题栏 hover 说明:全局 #nb-tooltip 已接入时由它统一渲染;本弹窗在独立分支
/// 基线里还没有全局浮层时,用同一契约(.nb-help-tip[data-help-tip])提供轻量提示。
function bindSnippetHelpTip() {
  const modal = $('#modal-snippets');
  const trigger = modal?.querySelector?.('.nb-help-tip[data-help-tip]');
  if (!modal || !trigger || trigger._snippetTipBound) return;
  if (typeof document !== 'undefined' && document.getElementById?.('nb-tooltip')) return;
  trigger._snippetTipBound = true;
  const tip = document.createElement('div');
  tip.className = 'modal-snippets-tip';
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);
  const place = () => {
    const r = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    tip.style.left = '0px';
    tip.style.top = '0px';
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const left = Math.max(8, Math.min(r.left + r.width / 2 - tw / 2, vw - 8 - tw));
    let top = r.bottom + 6;
    if (top + th > vh - 8) top = Math.max(8, r.top - 6 - th);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  };
  const show = () => {
    if (!trigger.isConnected) return;
    tip.textContent = trigger.dataset.helpTip || '';
    tip.classList.add('show');
    place();
  };
  const hide = () => tip.classList.remove('show');
  trigger.addEventListener('pointerenter', show);
  trigger.addEventListener('pointerleave', hide);
  trigger.addEventListener('focus', show);
  trigger.addEventListener('blur', hide);
}

export function openSnippetsModal() {
  closeModal('#modal-history');   // 两个管理弹窗互斥:同时叠开会互相遮挡且焦点游移
  openModal('#modal-snippets');
  bindSnippetHelpTip();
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
      const vars = snippetVarsFor(s);
      row.className = 'snippet-row';
      // 仅显式开启参数模板且含合法变量的条目挂轻量角标(参数个数 + 名字进 title),
      // 不堆第二个执行按钮 —— 行内操作位仍是 ▶/✏/🗑 三格,参数编辑发生在执行时的填参弹窗里。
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
        removeSnippet(s);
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
    + `<input class="s-edit-cmd" type="text" maxlength="2000" placeholder="命令内容，例如：df -h" aria-label="命令内容" />`
    + `<label class="s-param-toggle" title="启用参数模板：执行前按 {{变量:默认值}} 询问参数"><input class="s-edit-param" type="checkbox" aria-label="启用参数模板" /><span>{{}}</span></label>`
    + `<button class="s-save" type="button" title="保存" aria-label="保存">${icon('check', { size: 14 })}</button>`
    + `<button class="s-cancel" type="button" title="取消" aria-label="取消">${icon('x', { size: 14 })}</button>`;
  const nameInput = row.querySelector('.s-edit-name');
  const cmdInput = row.querySelector('.s-edit-cmd');
  const paramInput = row.querySelector('.s-edit-param');
  nameInput.value = s.name;
  cmdInput.value = s.cmd;
  paramInput.checked = snippetIsParameterized(s);
  const close = () => { editingSnippet = null; renderSnippets(); };
  const save = async () => {
    const name = nameInput.value.trim();
    const cmd = cmdInput.value.trim();
    if (!name || !cmd) return toast('请填写名称和命令', 'error');
    s.name = name;
    s.cmd = cmd;
    // 显式开/关都落布尔;纯命令关着时省略字段(与存量旧数据一致,推断结果同样是 false)。
    if (paramInput.checked) s.parameterized = true;
    else if (parseSnippetVars(cmd).length) s.parameterized = false;
    else delete s.parameterized;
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
  const paramToggle = $('#snippet-param-toggle');
  const parameterized = !!paramToggle?.checked;
  const items = (state.settings && state.settings.snippets) || [];
  items.push({ name, cmd, parameterized });
  state.settings.snippets = items;
  $('#snippet-name').value = '';
  $('#snippet-cmd').value = '';
  if (paramToggle) paramToggle.checked = false;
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
  if (!snippetVarsFor(snippet).length) {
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

/// 不用 Math.max(...arr):把上千个点展开进函数实参既慢又受调用栈上限约束。
function maxOfSeriesValues(...arrays) {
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

/// 有序 x 序列上找离 target 最近的索引(二分 O(log n))。
/// 与旧线性扫描完全同口径:距离相等时取靠前的点;点可为 [x, y] 数组或 { x } 对象。
export function nearestIndexByX(points, target) {
  const n = points?.length || 0;
  if (!n) return -1;
  const xOf = (p) => (Array.isArray(p) ? p[0] : p.x);
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xOf(points[mid]) < target) lo = mid + 1;
    else hi = mid;
  }
  let idx = lo;
  if (lo > 0) {
    const dCur = Math.abs(xOf(points[lo]) - target);
    const dPrev = Math.abs(xOf(points[lo - 1]) - target);
    if (dPrev <= dCur) idx = lo - 1;
  }
  // 重复 x 且等距:旧线性扫描严格小于才替换,保留最早出现的那个点。
  while (idx > 0 && xOf(points[idx - 1]) === xOf(points[idx])) idx--;
  return idx;
}

/// 保极值分桶降采样:12h/1d 档单条曲线最多 1,440 点,直接铺进 120px 宽的
/// 迷你图会生成 1,400+ 段贝塞尔指令。按 x 像素跨度分桶,每桶只保留 min/max
/// 两点(峰值不丢),首尾点强制保留,输出段数收敛到像素尺度以内。
/// 只作用于 SVG 路径字符串;悬停/快照仍用全分辨率 pts,吸附精度不变。
function decimatePathPoints(pts) {
  const n = pts.length;
  if (n <= 2) return pts;
  const firstX = pts[0].x;
  const span = pts[n - 1].x - firstX;
  const maxPts = Math.max(2, Math.ceil(span));
  if (n <= maxPts) return pts;
  const bucketCount = Math.max(1, Math.floor(maxPts / 2));
  const step = span / bucketCount;
  const out = [];
  const push = (p) => { if (p && out[out.length - 1] !== p) out.push(p); };
  push(pts[0]);
  let i = 0;
  for (let b = 0; b < bucketCount && i < n; b++) {
    const bucketEnd = b === bucketCount - 1 ? Infinity : firstX + (b + 1) * step;
    let high = null;
    let low = null;
    while (i < n && pts[i].x < bucketEnd) {
      const p = pts[i++];
      if (!high || p.y < high.y) high = p; // y 越小数值越高
      if (!low || p.y > low.y) low = p;
    }
    if (!high) continue;
    if (high === low) push(high);
    else if (high.x <= low.x) { push(high); push(low); }
    else { push(low); push(high); }
  }
  push(pts[n - 1]);
  return out;
}

/// Catmull-Rom → 三阶贝塞尔平滑:控制点取相邻点的 1/6 差分,过点且不越界。
/// 只有 1 个点时不生成线段(dLine/dArea 为空)——端点圆单独画,绝不把单点平拉成
/// 一条假横线(诚实绘图)。baselineY 是面积闭合基线(H - padY)。
export function buildSmoothPath(pts, baselineY) {
  if (!pts || pts.length < 2) return { dLine: '', dArea: '' };
  const src = decimatePathPoints(pts);
  let dLine = `M ${src[0].x.toFixed(2)} ${src[0].y.toFixed(2)}`;
  for (let i = 0; i < src.length - 1; i++) {
    const p0 = src[Math.max(0, i - 1)];
    const p1 = src[i];
    const p2 = src[i + 1];
    const p3 = src[Math.min(src.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    dLine += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  const lastX = src[src.length - 1].x.toFixed(2);
  const firstX = src[0].x.toFixed(2);
  const base = baselineY.toFixed(2);
  return { dLine, dArea: `${dLine} L ${lastX} ${base} L ${firstX} ${base} Z` };
}

/// 诚实时间映射的核心:L1 迷你图与 L2 详情图共用同一套算法(#3)。
/// 把 [now - windowMs, now] 的窗口映射到图宽 —— 采集不足一整个窗口时曲线只占
/// 右侧一段,左侧留白交给调用方画虚线底轨,绝不把历史拉伸铺满伪造「一直在采」。
/// 无 ts 的旧队列退化为按索引铺满(时间轴另走 empty 分支,不伪造钟点)。
export function buildTimeAlignedSeries(hist, rangeKey, metricKey, W, H, padX, padY, maxVal = 100, nowTs = Date.now()) {
  const spec = monitorRangeSpec(rangeKey);
  const bucket = seriesForRange(hist, spec.key);
  const vals = Array.isArray(bucket[metricKey]) ? bucket[metricKey] : [];
  const tsArr = Array.isArray(bucket.ts) ? bucket.ts : [];
  const memArr = Array.isArray(bucket.memUsedMB) ? bucket.memUsedMB : [];
  const windowStart = nowTs - spec.windowMs;
  const plotW = W - padX * 2;
  const plotH = H - padY * 2;
  const baselineY = H - padY;
  const ceil = maxVal > 0 ? maxVal : 100;
  const timed = tsArr.some((t) => Number.isFinite(t));

  const pts = [];
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (v == null) continue;
    const t = tsArr[i];
    let x;
    if (timed) {
      if (!Number.isFinite(t) || t < windowStart) continue;
      const u = Math.max(0, Math.min(1, (t - windowStart) / spec.windowMs));
      x = padX + u * plotW;
    } else {
      x = vals.length === 1 ? padX + plotW : padX + (i / (vals.length - 1)) * plotW;
    }
    const norm = Math.max(0, Math.min(1, v / ceil));
    pts.push({ x, y: padY + (1 - norm) * plotH, v, ts: Number.isFinite(t) ? t : null, memUsedMB: memArr[i] ?? null });
  }

  const { dLine, dArea } = buildSmoothPath(pts, baselineY);
  const spanMs = pts.length && pts[0].ts != null ? nowTs - pts[0].ts : 0;
  const isSparse = timed && pts.length > 0 && (pts[0].x > padX + 4 || spanMs < spec.windowMs * 0.9);
  return { pts, dLine, dArea, isSparse, spanMs, firstX: pts.length ? pts[0].x : padX, lastPt: pts.length ? pts[pts.length - 1] : null, baselineY, ceil, timed };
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
function fmtMemSize(mb, totalMB) {
  if (mb == null || !Number.isFinite(mb)) return '';
  if ((totalMB ?? mb) >= 1024) return `${trim1(mb / 1024)}GB`;
  return `${Math.round(mb)}MB`;
}

/// L2 时间对齐绘制:与 L1 共用 buildTimeAlignedSeries,只换尺寸与目标元素。
/// 曲线只画真实采集到的一段,不足窗口时左侧虚线底轨 + 起点竖标;0 点把端点圆
/// 显式 visibility=hidden(不靠负坐标隐藏,overflow 可见时负坐标会被拉成横椭圆)。
/// 返回 { coords, pts, res }。
/// padX=8:viewBox 固定 260,而图区宽度最小只有 210px(面板 260px 档),折算后
/// 端点距容器边 8/260*210 = 6.46px —— 必须 ≥ 高亮点半宽 4px + 1px 外环 = 5px,
/// 否则极窄档的高亮圆环会被削平。
function plotTimeSeries(hist, metricKey, maxVal, els, nowTs) {
  const spec = monitorRangeSpec(currentMonitorRange());
  const res = buildTimeAlignedSeries(hist, spec.key, metricKey, CHART_VIEW_W, CHART_VIEW_H, CHART_PAD_X, 6, maxVal, nowTs);
  const multi = res.pts.length > 1;
  if (els.line) els.line.setAttribute('d', multi ? res.dLine : '');
  if (els.area) els.area.setAttribute('d', multi ? res.dArea : '');
  if (els.pt) {
    if (res.lastPt) {
      els.pt.setAttribute('visibility', 'visible');
      els.pt.setAttribute('cx', res.lastPt.x.toFixed(2));
      els.pt.setAttribute('cy', res.lastPt.y.toFixed(2));
    } else {
      els.pt.setAttribute('visibility', 'hidden');
      els.pt.setAttribute('cx', '-10');
      els.pt.setAttribute('cy', '-10');
    }
  }
  const baseY = (CHART_VIEW_H - 6).toFixed(2);
  const setLine = (el, x1, x2, y1, y2) => {
    if (!el) return;
    el.setAttribute('x1', x1.toFixed(2));
    el.setAttribute('x2', x2.toFixed(2));
    el.setAttribute('y1', y1);
    el.setAttribute('y2', y2);
    el.setAttribute('visibility', 'visible');
  };
  const hide = (el) => { if (el) el.setAttribute('visibility', 'hidden'); };
  if (!res.pts.length) {
    setLine(els.rail, CHART_PAD_X, CHART_VIEW_W - CHART_PAD_X, baseY, baseY);
    hide(els.tick);
  } else if (res.isSparse && res.firstX > CHART_PAD_X + 4) {
    setLine(els.rail, CHART_PAD_X, res.firstX, baseY, baseY);
    setLine(els.tick, res.firstX, res.firstX, '6', baseY);
  } else {
    hide(els.rail);
    hide(els.tick);
  }
  return { coords: res.pts.map((p) => [p.x, p.y]), pts: res.pts, res };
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
      hist: hostHistoryFor(metricsSession.sessionId),
      diagSummary: primary._diagSummary || primary.lastError || '',
      diagRaw: primary._diagRaw || primary.lastError || '',
    });
  }
  return hosts;
}

/* ---------------- 时间范围 1h/12h/1d 与三层时序缓存(#3) ---------------- */

/// 三档时间窗口的单一真值:窗口长度 / 桶粒度 / 环形上限 / 落哪一层 / 采样说明。
/// 图例、卡片轴标、L2 标尺与裁剪上限全部从这里取 —— 渲染函数里不再另写窗口常量。
export const MONITOR_RANGES = {
  '1h': { key: '1h', windowMs: 3_600_000, bucketMs: 3_000, maxPts: 1200, bucketKey: 'raw3s', grainLabel: '3s 采样' },
  '12h': { key: '12h', windowMs: 43_200_000, bucketMs: 30_000, maxPts: 1440, bucketKey: 'bucket30s', grainLabel: '30s 桶' },
  '1d': { key: '1d', windowMs: 86_400_000, bucketMs: 300_000, maxPts: 288, bucketKey: 'bucket5m', grainLabel: '5m 桶' },
};
export function monitorRangeSpec(range) { return MONITOR_RANGES[range] || MONITOR_RANGES['1h']; }
/// L1 与 L2 共用同一个全局范围态(与 monitorSort / monitorQuery 同列在 core.js)。
export function currentMonitorRange() { return monitorRangeSpec(state.monitorRange).key; }
export function setMonitorRange(range) {
  if (!MONITOR_RANGES[range] || state.monitorRange === range) return;
  state.monitorRange = range;
  renderMonitorDrawer();
}

// 一条时序的列:值 / 时间戳 / 内存当帧读数,六列必须等长推进,否则悬停吸附
// 会拿 A 帧的时间配 B 帧的取值。
const SERIES_KEYS = ['cpu', 'mem', 'rx', 'tx', 'ts', 'memUsedMB'];
export function emptyMetricSeries() { return { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] }; }
function emptyHostHistory() {
  return { memTotalMB: null, raw3s: emptyMetricSeries(), bucket30s: emptyMetricSeries(), bucket5m: emptyMetricSeries() };
}
export function isHostHistory(v) { return !!v && !Array.isArray(v) && !!(v.raw3s || v.bucket30s || v.bucket5m); }

/// 主机级三层桶的 sessionId → hostKey 映射:会话关闭后仍要能定位它写过的那份历史。
const sessionHostKeys = new Map();

/// 历史键:有主机身份的会话按 hostKey 归并 —— 同一台机器的多个标签页共用一条历史,
/// 关掉一个标签 / 重连都不丢曲线;没有 host 的会话(单测桩)退回 sessionId,否则所有
/// 无主机会话会被塞进同一个 quick:@:22 桶里互相污染。
export function historyKeyOf(sessionId) {
  if (!sessionId) return '';
  const session = state.sessions?.get?.(sessionId);
  if (session && session.host) {
    const key = hostKeyOf(session);
    // 记住 sessionId → hostKey:会话关闭后 state.sessions 已经没这一条了,
    // 清历史时还得靠这张表找回它写过的那份(否则按 sessionId 兜底会漏删)。
    sessionHostKeys.set(sessionId, key);
    return key;
  }
  return sessionHostKeys.get(sessionId) || String(sessionId);
}

/// 旧格式归一化:普通数组只存过 CPU;旧对象可能缺 ts / memUsedMB / mem / rx / tx。
/// 缺的列一律按 cpu 长度补 null —— 六列不等长会让 append 的桶判定读到不存在的时间戳,
/// 也会让悬停拿 A 帧的时间配 B 帧的取值。补 null 不补 0:缺帧不是「真的 0」。
/// `_acc` 是桶内归并的样本计数,必须跟着走,否则每次采样都被当成桶内第 2 点。
function normalizeSeries(raw) {
  const out = emptyMetricSeries();
  if (Array.isArray(raw)) {
    out.cpu = raw.slice();
    const n = out.cpu.length;
    for (const key of ['mem', 'rx', 'tx', 'ts', 'memUsedMB']) out[key] = new Array(n).fill(null);
    return out;
  }
  if (!raw || typeof raw !== 'object') return out;
  for (const key of SERIES_KEYS) out[key] = Array.isArray(raw[key]) ? raw[key].slice() : [];
  for (const key of SERIES_KEYS) {
    while (out[key].length < out.cpu.length) out[key].unshift(null);
  }
  if (raw._acc && typeof raw._acc === 'object') out._acc = { ...raw._acc };
  return out;
}
function normalizeHostHistory(raw) {
  if (isHostHistory(raw)) {
    return {
      memTotalMB: raw.memTotalMB ?? null,
      raw3s: normalizeSeries(raw.raw3s),
      bucket30s: normalizeSeries(raw.bucket30s),
      bucket5m: normalizeSeries(raw.bucket5m),
    };
  }
  // 旧值(数组 / 扁平对象)只相当于 3s 直采这一层;另两层留给后续采样补
  const host = emptyHostHistory();
  host.raw3s = normalizeSeries(raw);
  host.memTotalMB = raw && !Array.isArray(raw) ? (raw.memTotalMB ?? null) : null;
  return host;
}
/// 只读取该会话所属主机的三层历史(不改写 Map);没有历史时返回空壳。
export function hostHistoryFor(sessionId) {
  return normalizeHostHistory(state.metricHistory.get(historyKeyOf(sessionId)));
}
/// 当前范围该画哪条时序:卡片与 L2 共用同一份取数逻辑。
export function seriesForRange(hist, rangeKey) {
  const spec = monitorRangeSpec(rangeKey);
  if (isHostHistory(hist)) return hist[spec.bucketKey] || emptyMetricSeries();
  return hist || emptyMetricSeries();
}

/// 把一次采样写进一层:raw3s 逐点直采(保留真实时间戳),30s / 5m 桶内按算术均值
/// 归并(同桶只更新桶末位,跨桶才新增一点)。切范围因此不需要重采。
function appendToSeries(series, sample, spec) {
  const raw = spec.bucketKey === 'raw3s';
  const bucketOf = (t) => Math.floor(t / spec.bucketMs) * spec.bucketMs;
  const last = series.ts.length - 1;
  // raw3s 是逐帧原始序列:同一条 ssh:metrics 只按对象身份去重(见 lastRecordedMetric),
  // 不做桶内归并 —— 两次采样恰好落在同一个 3s 槽里也必须各留一点。
  const sameBucket = !raw && last >= 0 && bucketOf(series.ts[last]) === bucketOf(sample.ts);
  if (!sameBucket) {
    series.cpu.push(sample.cpu);
    series.mem.push(sample.mem);
    series.rx.push(sample.rx);
    series.tx.push(sample.tx);
    series.ts.push(raw ? sample.ts : bucketOf(sample.ts));
    series.memUsedMB.push(sample.memUsedMB);
    series._acc = { n: 1 };
    if (series.ts.length > spec.maxPts) {
      const drop = series.ts.length - spec.maxPts;
      for (const key of SERIES_KEYS) series[key].splice(0, drop);
    }
    return;
  }
  // 同桶归并:按桶内样本数取累计均值(不是「上一帧均值 + 新值」的二点平均,
  // 那样第 3 点起权重就错了)。
  const acc = series._acc && series._acc.n > 0 ? series._acc : { n: 1 };
  const n = acc.n + 1;
  acc.n = n;
  series._acc = acc;
  const mean = (arr, value) => {
    const prev = arr[last];
    if (value == null) return prev ?? null;
    if (prev == null) return value;
    return (prev * (n - 1) + value) / n;
  };
  series.cpu[last] = mean(series.cpu, sample.cpu);
  series.mem[last] = mean(series.mem, sample.mem);
  series.rx[last] = mean(series.rx, sample.rx);
  series.tx[last] = mean(series.tx, sample.tx);
  series.memUsedMB[last] = mean(series.memUsedMB, sample.memUsedMB);
}

// 同一条 ssh:metrics 可能既被 entry.js 的监听器入队、又被 renderMonitorBar 刷一次:
// 按对象身份去重,避免同一个采样在曲线上画成两个点。
const lastRecordedMetric = new Map();

/// 把一次采样并入该主机(hostKey)的三层时序(所有会话都要记,不只活动会话)。
export function recordSessionMetrics(sessionId, m) {
  if (!sessionId || !m) return null;
  const key = historyKeyOf(sessionId);
  const host = normalizeHostHistory(state.metricHistory.get(key));
  if (m.memTotalMB != null) host.memTotalMB = m.memTotalMB;
  if (lastRecordedMetric.get(sessionId) !== m) {
    lastRecordedMetric.set(sessionId, m);
    const sample = {
      ts: Number.isFinite(m.ts) ? m.ts : Date.now(),
      cpu: m.cpuPct == null ? 0 : m.cpuPct,
      mem: m.memPct == null ? 0 : m.memPct,
      rx: m.rxBps == null ? 0 : m.rxBps,
      tx: m.txBps == null ? 0 : m.txBps,
      memUsedMB: Number.isFinite(m.memUsedMB) ? m.memUsedMB : null,
    };
    for (const spec of Object.values(MONITOR_RANGES)) appendToSeries(host[spec.bucketKey], sample, spec);
  }
  state.metricHistory.set(key, host);
  // 返回值仍是「3s 直采这一条时序」:状态栏 spark 与既有调用方只读 cpu 队列
  return host.raw3s;
}

/// 会话销毁时清掉曲线与去重条目:同一主机还有别的会话(多标签 / 重连中的新会话)
/// 时保留历史 —— 关掉一个标签不该抹掉这台机器的 24h 曲线。
export function dropSessionMetrics(sessionId) {
  lastRecordedMetric.delete(sessionId);
  const key = historyKeyOf(sessionId);
  sessionHostKeys.delete(sessionId);
  if (!key) return;
  const shared = [...(state.sessions?.values?.() || [])]
    .some((s) => s && s.sessionId !== sessionId && historyKeyOf(s.sessionId) === key);
  if (!shared) state.metricHistory.delete(key);
}

/// 刷新右侧「监控」抽屉(E3):按聚合主机数自适应路由。
/// 0 台 → 空态;1 台 → 直落 L2(无返回栏);>=2 台 → 默认 L1,用户点卡后 L2。
/// 面板收起或停在 AI 页签时开头直接返回,不重建 DOM/SVG —— 底栏遥测条
/// 仍由 renderMonitorBar 实时更新;切回监控页签时 right-panel.js 的 onShown
/// 会立即调用本函数补一次完整刷新。
/// 所有 DOM 访问均空值安全,兼容单元测试的轻量 DOM mock。
function monitorDrawerVisible() {
  const panel = $('#ai-panel');
  if (!panel) return false;
  if (panel.classList?.contains('hidden')) return false;
  return panel.dataset?.tab === 'monitor';
}

/// 轻量页签红点摘要:只从会话状态按主机取代表会话的 status/manualDisconnect,
/// 不调用 hostHistoryFor()、不构建 L1/L2 卡片字段 —— 供抽屉隐藏或停在 AI 页签
/// 早退前同步顶栏 #rp-mon-dot(全局告警红点,不随抽屉显隐)。
function monitorDotHosts() {
  const groups = new Map();
  for (const session of state.sessions?.values?.() || []) {
    if (!session) continue;
    const key = hostKeyOf(session);
    const group = groups.get(key);
    if (group) group.push(session);
    else groups.set(key, [session]);
  }
  const hosts = [];
  for (const sessions of groups.values()) {
    const primary = pickPrimarySession(sessions);
    hosts.push({
      status: primary.status || 'disconnected',
      manualDisconnect: !!primary.manualDisconnect,
    });
  }
  return hosts;
}

export function renderMonitorDrawer() {
  if (!monitorDrawerVisible()) {
    // 顶栏全局告警红点在抽屉收起 / 停在 AI 页签时仍可见:用轻量会话状态同步,
    // 不重建 #rp-monitor 的任何 DOM/SVG。
    renderMonitorDot(monitorDotHosts());
    // 隐藏态期间没有 pointerleave:残留或挂起的悬停态必须就地清场,
    // 否则切回监控页签时旧准星/浮层会复活;常态无悬停时零 DOM 写入。
    if (chartHoverState.size || pendingChartMoves.size || l1HoverPending) {
      l1HoverPending = null;
      clearChartHover();
    }
    return;
  }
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

/* ---------------- L1 迷你波形(CPU / 内存 / 网络)与轻量悬停 ---------------- */

// L1 迷你图尺寸(与原型一致):CPU/内存 120×24 双列,网络 260×24 全宽。
const L1_CELL_W = 120;
const L1_NET_W = 260;
const L1_H = 24;
const L1_PAD_X = 2;
const L1_PAD_Y = 3;
// chartId -> 悬停快照(pts/txPts/尺寸);重绘时整体重建,不跨卡片复用
const l1HoverStore = new Map();
let l1HoverBound = false;
// pointermove 合帧:一帧内多次指针事件只量一次 rect、只写一次 DOM/SVG 浮层
let l1HoverRaf = 0;
let l1HoverPending = null;

function l1GradId(chartId) { return `mon-g-${String(chartId).replace(/[^a-zA-Z0-9_-]/g, '-')}`; }

/// 稀疏右对齐吸附守卫(SPEC §2.3):只有指针落在真实曲线时间跨度
/// [firstX - tol, lastX + tol] 内才允许吸附。左侧虚线空区没有样本,划过那里
/// 强行吸到右端首点会让人误以为「那时候有数据」。L1 / L2 共用同一判定。
export function hoverHitSpan(firstX, lastX, svgX, tol = 6) {
  if (!Number.isFinite(firstX) || !Number.isFinite(lastX) || !Number.isFinite(svgX)) return false;
  return svgX >= firstX - tol && svgX <= lastX + tol;
}

/// 断线保护底轨:0 点画全宽虚线;稀疏右对齐时只画 [padX, firstX] 并加起点竖标。
function l1RailSvg(res, W, H) {
  const baseY = (H - L1_PAD_Y).toFixed(2);
  if (!res.pts.length) {
    return `<line class="mon-empty-rail" x1="${L1_PAD_X}" y1="${baseY}" x2="${W - L1_PAD_X}" y2="${baseY}" />`;
  }
  if (res.isSparse && res.firstX > L1_PAD_X + 4) {
    const x = res.firstX.toFixed(2);
    return `<line class="mon-empty-rail" x1="${L1_PAD_X}" y1="${baseY}" x2="${x}" y2="${baseY}" />`
      + `<line class="mon-start-tick" x1="${x}" y1="${L1_PAD_Y}" x2="${x}" y2="${baseY}" />`;
  }
  return '';
}

/// 一张迷你波形(含 HTML 悬停层)。metricKey 为 'net' 时同时画 ↓rx / ↑tx 双线。
/// 悬停层必须是 SVG 的兄弟节点:viewBox 用 preserveAspectRatio="none" 会被横向
/// 拉伸,SVG 内的准星/圆点/文字会一起变形。
function miniWaveCard(h, metricKey, labelText, valHtml) {
  const spec = monitorRangeSpec(currentMonitorRange());
  const isNet = metricKey === 'net';
  const W = isNet ? L1_NET_W : L1_CELL_W;
  const H = L1_H;
  const series = seriesForRange(h.hist, spec.key);
  const now = Date.now();
  let ceil = 100;
  if (isNet) {
    ceil = calcNetCeiling(maxOfSeriesValues(series.rx, series.tx));
  }
  const primary = buildTimeAlignedSeries(h.hist, spec.key, isNet ? 'rx' : metricKey, W, H, L1_PAD_X, L1_PAD_Y, ceil, now);
  const secondary = isNet ? buildTimeAlignedSeries(h.hist, spec.key, 'tx', W, H, L1_PAD_X, L1_PAD_Y, ceil, now) : null;
  const hasData = primary.pts.length > 0;
  const chartId = `${h.hostKey}:${metricKey}`;
  l1HoverStore.set(chartId, {
    metricKey, W, H,
    pts: primary.pts.map((p) => ({ x: p.x, y: p.y, v: p.v, ts: p.ts })),
    txPts: secondary ? secondary.pts.map((p) => ({ x: p.x, y: p.y, v: p.v, ts: p.ts })) : null,
  });

  const cls = isNet ? 'is-rx' : metricKey === 'mem' ? 'is-mem' : 'is-cpu';
  const gradColor = isNet ? 'var(--net-rx-color)' : metricKey === 'mem' ? 'var(--mem-color)' : 'var(--accent)';
  const gradId = l1GradId(chartId);
  const endPt = (res, r, extraCls) => `<circle class="mon-mini-pt ${extraCls}" cx="${res.lastPt ? res.lastPt.x.toFixed(2) : '-10'}" cy="${res.lastPt ? res.lastPt.y.toFixed(2) : '-10'}" r="${r}" visibility="${res.lastPt ? 'visible' : 'hidden'}" />`;

  return `
    <div class="mon-mini-card${isNet ? ' is-net' : ''}" data-l1-chart="${esc(chartId)}" data-mon="open-l2" data-host="${esc(h.hostKey)}">
      <div class="mon-mini-head">
        <span class="mon-mini-lbl">${labelText}</span>
        ${valHtml}
      </div>
      <div class="mon-mini-chart-wrap" data-chart-id="${esc(chartId)}" data-has-data="${hasData}" data-hover="false">
        <svg class="mon-mini-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${gradColor}" stop-opacity="0.28" />
              <stop offset="100%" stop-color="${gradColor}" stop-opacity="0.02" />
            </linearGradient>
          </defs>
          ${l1RailSvg(primary, W, H)}
          <path fill="url(#${gradId})" d="${primary.dArea}" />
          <path class="mon-mini-line ${cls}" d="${primary.dLine}" />
          ${endPt(primary, 2, cls)}
          ${secondary ? `<path class="mon-mini-line is-tx" d="${secondary.dLine}" />${endPt(secondary, 1.8, 'is-tx')}` : ''}
        </svg>
        <div class="mon-mini-crosshair" aria-hidden="true"></div>
        <span class="mon-mini-hdot ${cls}" data-role="hdot-main" data-visible="false" aria-hidden="true"></span>
        ${secondary ? '<span class="mon-mini-hdot is-tx" data-role="hdot-tx" data-visible="false" aria-hidden="true"></span>' : ''}
        <div class="mon-mini-tt" aria-hidden="true"></div>
      </div>
    </div>`;
}

/// L1 卡脚共用时间轴:无点 → 等待采样… + 采样说明;稀疏 → 左「已采 X · HH:mm」。
function l1CardAxis(series, spec, nowTs) {
  // 与 buildTimeAlignedSeries 同口径:只认窗口内 [now - windowMs, now] 的采样时刻。
  // 环形桶容量可能按桶宽把更早的旧点也留着,不过滤会让轴标的起/终与曲线脱节。
  const windowStart = nowTs - spec.windowMs;
  const ts = (series.ts || []).filter((t) => Number.isFinite(t) && t >= windowStart);
  if (!ts.length) {
    return `<div class="mon-card-axis"><span class="mon-card-axis-start">等待采样…</span><span class="mon-card-axis-end">${spec.grainLabel}</span></div>`;
  }
  const startTs = ts[0];
  const endTs = ts[ts.length - 1];
  const spanMs = nowTs - startTs;
  const sparse = spanMs < spec.windowMs * 0.9;
  const left = sparse ? `已采 ${fmtSpanShort(spanMs)} · ${fmtTimeHM(startTs)}` : fmtTimeHM(startTs);
  return `<div class="mon-card-axis"><span class="mon-card-axis-start">${left}</span><span class="mon-card-axis-end">${fmtTimeHM(endTs)}</span></div>`;
}

/// 悬停:按最近采样点吸附,准星 + 圆点 + 单行浮层(网络两行合一)。
function applyL1Hover(wrap, ratioU) {
  const snap = l1HoverStore.get(wrap?.dataset?.chartId);
  if (!snap || !snap.pts.length) return false;
  const rect = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
  const wrapW = rect?.width || 0;
  const wrapH = rect?.height || 0;
  if (!wrapW || !wrapH) return false;
  const svgX = Math.max(0, Math.min(1, ratioU)) * snap.W;
  // 稀疏态左侧空区没有样本:划过虚线底轨不吸附,直接收起(SPEC §2.3)。
  // 容差 = 绘图区左内边距 + 6px:指针落在容器边缘(曲线端点外那一小段 padding)
  // 仍应吸到端点,不能因为端点距边 2px 就整段失效。
  if (!hoverHitSpan(snap.pts[0].x, snap.pts[snap.pts.length - 1].x, svgX, L1_PAD_X + 6)) {
    hideL1Hover(wrap);
    return false;
  }
  const bestIdx = nearestIndexByX(snap.pts, svgX);
  if (bestIdx < 0) return false;
  const best = snap.pts[bestIdx];
  const txPt = snap.txPts && snap.txPts.length
    ? snap.txPts[nearestIndexByX(snap.txPts, best.x)]
    : null;
  const px = (best.x / snap.W) * wrapW;
  const py = (best.y / snap.H) * wrapH;
  wrap.dataset.hover = 'true';
  const cross = wrap.querySelector('.mon-mini-crosshair');
  const dot = wrap.querySelector('[data-role="hdot-main"]');
  const dotTx = wrap.querySelector('[data-role="hdot-tx"]');
  const tt = wrap.querySelector('.mon-mini-tt');
  if (cross) cross.style.left = `${px.toFixed(1)}px`;
  if (dot) {
    dot.style.left = `${px.toFixed(1)}px`;
    dot.style.top = `${py.toFixed(1)}px`;
    dot.dataset.visible = 'true';
  }
  if (dotTx && txPt) {
    dotTx.style.left = `${((txPt.x / snap.W) * wrapW).toFixed(1)}px`;
    dotTx.style.top = `${((txPt.y / snap.H) * wrapH).toFixed(1)}px`;
    dotTx.dataset.visible = 'true';
  }
  if (tt) {
    const tStr = fmtTimeHM(best.ts);
    tt.textContent = snap.metricKey === 'net'
      ? `${tStr} · ↓${fmtBytes(best.v)} ↑${fmtBytes(txPt ? txPt.v : null)}`
      : `${tStr} · ${fmtDrawerPct(best.v)}`;
    tt.setAttribute('aria-hidden', 'false');
    const tw = Number(tt.offsetWidth) || 80;
    const GAP = 8;
    let left = px + GAP;
    if (left + tw > wrapW - 2) left = px - tw - GAP;
    left = Math.max(2, Math.min(wrapW - tw - 2, left));
    // 浮层放在图下方:向上会盖住卡头标签与瞬时读数
    tt.style.left = `${left.toFixed(1)}px`;
    tt.style.top = `${(wrapH + 3).toFixed(1)}px`;
  }
  return true;
}

function hideL1Hover(wrap) {
  if (!wrap) return;
  wrap.dataset.hover = 'false';
  for (const el of wrap.querySelectorAll?.('[data-visible]') || []) el.dataset.visible = 'false';
  const tt = wrap.querySelector('.mon-mini-tt');
  if (tt) {
    tt.style.left = '0px';
    tt.style.top = '0px';
    tt.setAttribute('aria-hidden', 'true');
  }
}

/// 事件绑定只做一次(委托在 #rp-mon-grid 上):卡片 innerHTML 每次重绘都换新,
/// 绑在卡片自身会随重绘丢失,而且会重复叠加监听器。
function flushL1HoverMove() {
  l1HoverRaf = 0;
  const pending = l1HoverPending;
  l1HoverPending = null;
  if (!pending) return;
  const { wrap, clientX } = pending;
  const rect = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
  if (!rect || !rect.width) return;
  applyL1Hover(wrap, (clientX - rect.left) / rect.width);
}

export function bindL1WaveHover() {
  if (l1HoverBound) return;
  const grid = $('#rp-mon-grid');
  if (!grid || typeof grid.addEventListener !== 'function') return;
  l1HoverBound = true;
  const wrapOf = (target) => (target && typeof target.closest === 'function' ? target.closest('.mon-mini-chart-wrap') : null);
  grid.addEventListener('pointermove', (event) => {
    const wrap = wrapOf(event.target);
    if (!wrap || wrap.dataset.hasData !== 'true') return;
    l1HoverPending = { wrap, clientX: event.clientX };
    if (l1HoverRaf) return;
    l1HoverRaf = requestAnimationFrame(flushL1HoverMove);
  });
  grid.addEventListener('pointerout', (event) => {
    const wrap = wrapOf(event.target);
    if (!wrap) return;
    if (event.relatedTarget && wrap.contains?.(event.relatedTarget)) return;
    l1HoverPending = null;
    hideL1Hover(wrap);
  });
  grid.addEventListener('pointerleave', () => {
    l1HoverPending = null;
    for (const wrap of grid.querySelectorAll?.('.mon-mini-chart-wrap') || []) hideL1Hover(wrap);
  });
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
  const spec = monitorRangeSpec(currentMonitorRange());
  const series = seriesForRange(h.hist, spec.key);
  // 当前值取「当前范围那一层」的末位:12h/1d 档就是该档最新桶的值,与曲线末点
  // 严格对齐(卡上数字和波形末端必须是同一帧);该层还没写入时退回实时采样。
  const lastVal = (key, fallback) => {
    const arr = Array.isArray(series[key]) ? series[key] : [];
    const v = arr.length ? arr[arr.length - 1] : null;
    return Number.isFinite(v) ? v : fallback;
  };
  const cpuPct = lastVal('cpu', m.cpuPct);
  const memPctVal = lastVal('mem', m.memPct);
  const diskPct = m.diskPct == null ? null : Math.min(100, Math.max(0, m.diskPct));
  const diskCls = m.diskPct == null ? '' : m.diskPct >= 90 ? 'hot' : m.diskPct >= 70 ? 'warn' : '';
  const netVal = `<span class="mon-mini-net"><span class="mon-rx">↓</span>${esc(fmtBytes(lastVal('rx', m.rxBps)))}<span class="mon-tx">↑</span>${esc(fmtBytes(lastVal('tx', m.txBps)))}</span>`;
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
        <div class="mon-wave-grid">
          ${miniWaveCard(h, 'cpu', 'CPU', `<span class="mon-mini-pct">${esc(fmtDrawerPct(cpuPct))}</span>`)}
          ${miniWaveCard(h, 'mem', '内存', `<span class="mon-mini-pct">${esc(fmtDrawerPct(memPctVal))}</span>`)}
        </div>
        ${miniWaveCard(h, 'net', '网络', netVal)}
        ${l1CardAxis(series, spec, Date.now())}
        <div class="mon-r4-disk">
          <div class="mon-r4-disk-top">
            <span class="mon-disk-pair">
              <span class="mon-mini-lbl">磁盘 /</span>
              <span class="mon-disk-pct ${diskCls}">${esc(fmtDrawerPct(m.diskPct))}</span>
            </span>
            ${hostRightMeta(h)}
          </div>
          <div class="mon-thin-track" aria-hidden="true"><div class="mon-thin-fill ${diskCls}" style="width:${diskPct == null ? 0 : diskPct}%"></div></div>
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

/// L1 / L2 两组分段器共用同一个 state.monitorRange:这里按当前范围统一刷 aria-pressed,
/// 切换后两级视图永远显示同一档(不允许各画各的)。
function syncRangeButtons() {
  const range = currentMonitorRange();
  const nodes = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('[data-mon-range]') : [];
  for (const btn of nodes) btn.setAttribute('aria-pressed', String(btn.dataset.monRange === range));
}

/// 窗口说明文案(采样粒度 + 是否已采满窗口),L1 范围条与 L2 范围条共用。
/// 只认窗口内 [now - windowMs, now] 的采样时刻,与 buildTimeAlignedSeries 同口径;
/// 一台都还没有窗口内样本时如实说「等待采样…」,不假装实时在采。
function windowMetaText(hosts, spec, now) {
  let any = false;
  let sparse = false;
  for (const h of hosts) {
    const ts = (seriesForRange(h.hist, spec.key).ts || []).filter((t) => Number.isFinite(t) && t >= now - spec.windowMs);
    if (!ts.length) continue;
    any = true;
    if (now - ts[0] < spec.windowMs * 0.9) sparse = true;
  }
  if (!any) return `${spec.grainLabel} · 等待采样…`;
  return `${spec.grainLabel} · ${sparse ? '不足窗口真实右对齐' : '实时窗口'}`;
}

/// L1 范围条右侧说明:搜索框出现时(>=5 台)这行让位给搜索,不两行叠着挤。
function syncWindowMeta(hosts) {
  const el = $('#rp-mon-l1-window-meta');
  if (!el) return;
  const spec = monitorRangeSpec(currentMonitorRange());
  el.textContent = windowMetaText(hosts, spec, Date.now());
  el.classList?.toggle('hidden', hosts.length >= 5);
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
  syncRangeButtons();
  syncWindowMeta(live);
  bindL1WaveHover();
  // 卡片重绘会换掉所有悬停节点:快照跟着重建,旧的 chartId 快照不能留
  l1HoverStore.clear();
  l1HoverPending = null;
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
  // 范围条也跟着收:空态没有主机可切范围,留着就是一行死控件。
  $('#rp-mon-l2-range-bar')?.classList?.add('hidden');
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
// 与 plotTimeSeries 的 padX 必须一致:稀疏底轨与起点竖标按同一套坐标画。
const CHART_PAD_X = 8;

// 每张图的坐标快照:{ count, ts, coords }(+ 内存当帧读数 / 网络双系列 rx,tx)
const seriesSnapshots = new Map();
// 悬停态:active=指针仍在图上,clientX=最后一次屏幕横坐标。3s 采样刷新时用它
// 重算吸附点,不必等下一个 pointermove。
const chartHoverState = new Map();
let chartHostKey = null;
const chartHoverBoundEls = new Set();
// pointermove 合帧:同帧多次移动只保留最后坐标,一帧只跑一次吸附/浮层布局
const pendingChartMoves = new Map();
let chartHoverRaf = 0;

function flushChartHoverMoves() {
  chartHoverRaf = 0;
  const pending = [...pendingChartMoves];
  pendingChartMoves.clear();
  for (const [key, clientX] of pending) {
    const snap = seriesSnapshots.get(key);
    if (!snap || !snap.count) continue;
    chartHoverState.set(key, { active: true, clientX });
    applyChartHover(key);
  }
}

function scheduleChartHoverMove(key, clientX) {
  pendingChartMoves.set(key, clientX);
  if (chartHoverRaf) return;
  chartHoverRaf = requestAnimationFrame(flushChartHoverMoves);
}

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

/// 三槽时间轴(与原型 renderL2AxisHtml 一致):n=0 或无 ts → empty(隐藏);
/// n=1 只右端;n>=2 且不足一个窗口 → data-axis=two 且左槽写「不足窗口(已采 X)」;
/// 采满窗口才 three(起/中/终,分钟精度)。
function applyChartAxis(key, snap) {
  const dom = CHART_DOM[key];
  const axis = $(dom.axis);
  if (!axis) return;
  const startEl = $(dom.axisStart);
  const midEl = $(dom.axisMid);
  const endEl = $(dom.axisEnd);
  const setText = (el, txt) => { if (el) el.textContent = txt; };
  const clear = () => { setText(startEl, ''); setText(midEl, ''); setText(endEl, ''); };
  const tsArr = snap && Array.isArray(snap.ts) ? snap.ts : [];
  const n = tsArr.length;
  const valid = n > 0 && tsArr.some((t) => Number.isFinite(t));

  if (!valid) {
    axis.dataset.axis = 'empty';
    clear();
    return;
  }
  if (n === 1) {
    axis.dataset.axis = 'single';
    clear();
    setText(endEl, fmtTimeHMS(tsArr[0]));
    return;
  }
  const start = fmtTimeHM(tsArr[0]);
  const mid = fmtTimeHM(tsArr[Math.floor((n - 1) / 2)]);
  const end = fmtTimeHM(tsArr[n - 1]);
  if (snap.sparse) {
    axis.dataset.axis = 'two';
    setText(startEl, `不足窗口(已采 ${fmtSpanShort(snap.spanMs)}) · ${start}`);
    setText(midEl, mid);
    setText(endEl, end);
    return;
  }
  axis.dataset.axis = 'three';
  setText(startEl, start);
  setText(midEl, mid);
  setText(endEl, end);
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

  const primaryCoords = key === 'net'
    ? (snap.rxCoords && snap.rxCoords.length ? snap.rxCoords : snap.txCoords)
    : snap.coords;
  const coords = Array.isArray(primaryCoords) ? primaryCoords : [];
  if (!coords.length) {
    chartHoverState.delete(key);
    hideChartHover(key);
    return;
  }
  // 右对齐后点距不再等分(稀疏时左半段根本没有点):按「最近采样点的 x」吸附,
  // 而不是按索引比例反算 —— 后者会让高亮点整体偏左、和指针脱节。
  const svgX = Math.max(0, Math.min(1, (hs.clientX - rect.left) / rect.width)) * CHART_VIEW_W;
  // 稀疏态左侧空区没有样本:划过虚线底轨不吸附,直接收起(SPEC §2.3)。
  // 容差 = 绘图区内边距 + 6px(端点距容器边 8px,容器最右一列像素仍属最后一个点)。
  if (!hoverHitSpan(coords[0][0], coords[coords.length - 1][0], svgX, CHART_PAD_X + 6)) {
    hideChartHover(key);
    return;
  }
  const idx = nearestIndexByX(coords, svgX);
  const primaryPt = coords[idx];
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
    const trackMove = (e) => {
      const snap = seriesSnapshots.get(key);
      if (!snap || !snap.count) return;
      const clientX = Number(e?.clientX);
      if (!Number.isFinite(clientX)) return;
      scheduleChartHoverMove(key, clientX);
    };
    wrap.addEventListener('pointerenter', track);
    wrap.addEventListener('pointermove', trackMove);
    const clear = () => {
      pendingChartMoves.delete(key);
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
  pendingChartMoves.clear();
  chartHoverState.clear();
  chartHostKey = null;
  for (const key of CHART_KEYS) hideChartHover(key);
}

function renderTrendCharts(host) {
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
  const m = host.metrics;
  const spec = monitorRangeSpec(currentMonitorRange());
  // 三层桶里取当前范围那一层:切换 1h/12h/1d 只换取数,不重采、不重连。
  const series = seriesForRange(host.hist, spec.key);
  const now = Date.now();
  const memTotalMB = host.hist?.memTotalMB ?? null;
  const winVals = (pts) => pts.map((p) => p.v);
  const winTs = (pts) => pts.map((p) => p.ts);

  // 换了一台主机 / 换了一档范围:旧的悬停坐标没有意义,先清干净再渲染
  const hoverKey = `${host.hostKey}:${spec.key}`;
  if (chartHostKey !== hoverKey) {
    chartHoverState.clear();
    chartHostKey = hoverKey;
  }

  // CPU 卡
  setText('#rp-mon-cpu-val', m ? fmtDrawerPct(m.cpuPct) : '–');
  const cpu = plotTimeSeries(host.hist, 'cpu', 100, {
    line: $('#rp-mon-cpu-line'), area: $('#rp-mon-cpu-area'), pt: $('#rp-mon-cpu-pt'),
    rail: $('#rp-mon-cpu-rail'), tick: $('#rp-mon-cpu-tick'),
  }, now);
  const cpuVals = winVals(cpu.pts);
  if (cpuVals.length) {
    setText('#rp-mon-cpu-max', fmtDrawerPct(maxOfSeriesValues(cpuVals)));
    setText('#rp-mon-cpu-avg', fmtDrawerPct(cpuVals.reduce((a, b) => a + b, 0) / cpuVals.length));
  } else {
    setText('#rp-mon-cpu-max', '–');
    setText('#rp-mon-cpu-avg', '–');
  }
  seriesSnapshots.set('cpu', {
    count: cpu.pts.length, vals: cpuVals, ts: winTs(cpu.pts), coords: cpu.coords,
    sparse: cpu.res.isSparse, spanMs: cpu.res.spanMs,
  });

  // 内存卡
  setText('#rp-mon-mem-val', m ? fmtDrawerPct(m.memPct) : '–');
  setText('#rp-mon-mem-det', m ? fmtMemPair(m.memUsedMB, m.memTotalMB) : '');
  const mem = plotTimeSeries(host.hist, 'mem', 100, {
    line: $('#rp-mon-mem-line'), area: $('#rp-mon-mem-area'), pt: $('#rp-mon-mem-pt'),
    rail: $('#rp-mon-mem-rail'), tick: $('#rp-mon-mem-tick'),
  }, now);
  const memVals = winVals(mem.pts);
  if (memVals.length) {
    setText('#rp-mon-mem-max', fmtDrawerPct(maxOfSeriesValues(memVals)));
    // 重连/断线窗口:history 仍在(曲线要保留),但 metrics 已被删 → host.metrics 为 null。
    // 这里只能读历史点,不能再解引用 m(旧实现直接 m.memUsedMB,抛 TypeError 打断整张
    // 抽屉的渲染:CPU/磁盘/网络卡一起停在上一帧)。
    if (m && m.memUsedMB != null && m.memTotalMB != null) {
      const availMB = Math.max(0, m.memTotalMB - m.memUsedMB);
      setText('#rp-mon-mem-avail', m.memTotalMB >= 1024 ? `${trim1(availMB / 1024)}GB` : `${Math.round(availMB)}MB`);
    } else if (m) {
      setText('#rp-mon-mem-avail', fmtDrawerPct(100 - m.memPct));
    } else {
      setText('#rp-mon-mem-avail', '–');
    }
  } else {
    setText('#rp-mon-mem-max', '–');
    setText('#rp-mon-mem-avail', '–');
  }
  seriesSnapshots.set('mem', {
    count: mem.pts.length, vals: memVals, coords: mem.coords, ts: winTs(mem.pts),
    memUsedMB: mem.pts.map((p) => p.memUsedMB), memTotalMB,
    sparse: mem.res.isSparse, spanMs: mem.res.spanMs,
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

  // 网络吞吐卡:↓/↑ 共用同一把标尺,两条线按同一时间窗口右对齐
  setText('#rp-mon-net-rx', m ? fmtBytes(m.rxBps) : '–');
  setText('#rp-mon-net-tx', m ? fmtBytes(m.txBps) : '–');
  const ceiling = calcNetCeiling(maxOfSeriesValues(series.rx, series.tx));
  const netRx = plotTimeSeries(host.hist, 'rx', ceiling, {
    line: $('#rp-mon-net-rx-line'), area: $('#rp-mon-net-rx-area'), pt: $('#rp-mon-net-rx-pt'),
    rail: $('#rp-mon-net-rail'), tick: $('#rp-mon-net-tick'),
  }, now);
  const netTx = plotTimeSeries(host.hist, 'tx', ceiling, {
    line: $('#rp-mon-net-tx-line'), pt: $('#rp-mon-net-tx-pt'),
  }, now);
  if (netRx.pts.length || netTx.pts.length) {
    setText('#rp-mon-net-max-rx', netRx.pts.length ? fmtBytes(maxOfSeriesValues(winVals(netRx.pts))) : '–');
    setText('#rp-mon-net-max-tx', netTx.pts.length ? fmtBytes(maxOfSeriesValues(winVals(netTx.pts))) : '–');
    setText('#rp-mon-net-scale', `标尺 ${fmtBytes(ceiling)}`);
  } else {
    setText('#rp-mon-net-max-rx', '–');
    setText('#rp-mon-net-max-tx', '–');
    setText('#rp-mon-net-scale', '标尺 –');
  }
  // 单侧历史(只采到 ↓ 或只采到 ↑)时,以有数据的一侧作为时间基准:
  // 两边都空才算空态,否则悬停会锁死在空数组上、整段历史不可查。
  const netPts = netRx.pts.length ? netRx.pts : netTx.pts;
  const netRes = netRx.pts.length ? netRx.res : netTx.res;
  seriesSnapshots.set('net', {
    count: netPts.length, ts: winTs(netPts), rxCoords: netRx.coords, txCoords: netTx.coords,
    rx: winVals(netRx.pts), tx: winVals(netTx.pts),
    sparse: netRes.isSparse, spanMs: netRes.spanMs,
  });

  // 时间轴与可悬停标记跟着「这张图到底有没有样本点」走:空态隐藏时间刻度,
  // 也不给 crosshair 光标(没有点可查)。
  for (const key of CHART_KEYS) {
    const snap = seriesSnapshots.get(key);
    const wrap = $(CHART_DOM[key].wrap);
    if (wrap) wrap.dataset.hasData = String(!!(snap && snap.count));
    // 时间刻度必须配这张图自己的采样时刻(右对齐后点数与窗口一一对应)
    applyChartAxis(key, snap || { ts: [] });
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
  // 时间范围分段器独立成行(不随顶栏隐藏):单主机时 L2 也必须能切 1h/12h/1d
  $('#rp-mon-l2-range-bar')?.classList?.remove('hidden');
  syncRangeButtons();
  setText('#rp-mon-l2-window-meta', windowMetaText(host.hist ? [host] : [], monitorRangeSpec(currentMonitorRange()), Date.now()));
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

