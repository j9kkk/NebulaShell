// 常用命令(独立弹窗 #modal-snippets):收藏、原地编辑、参数模板与填参弹窗。
// 从 monitor.js 剥离,打破 terminal↔monitor 循环依赖。
import * as core from './core.js';
const { $, api, askPrompt, closeModal, openModal, setModalDismissHandler, state, toast } = core;
import { feedTrusted } from './terminal.js';
import { icon } from '../shared/icons.js';
import { parseSnippetVars, previewSnippetCmd, renderSnippetCmd } from '../shared/snippet-vars.js';
import { isImeKeydown } from '../shared/ime.js';

const MOTION_KEY = Symbol.for('nebula.motion');
const isSurfaceOpen = (el) => {
  const fn = typeof globalThis !== 'undefined' ? globalThis[MOTION_KEY]?.isSurfaceOpen : null;
  if (typeof fn === 'function') return fn(el);
  return !!el && el.isConnected !== false && !el.hidden && !el.classList?.contains('hidden') && !el.classList?.contains('is-closing') && !el._closing;
};


/// 常用命令(独立弹窗 #modal-snippets)。行内三按钮:
/// ▶ 执行(主操作) / ✏ 编辑 / 🗑 删除,三者常显。整行点击不执行 ——
/// 避免在远程主机上误触;执行只认 ▶。默认原样直出,只有显式开启参数模板
/// (`parameterized === true`)且命令里含合法 {{变量:默认值}} 时,点 ▶ 才先弹
/// 填参弹窗(#modal-snippet-vars),展开后的命令再走同一条发送(带回车)/
/// 填入(不回车)路径;行尾只挂一枚「含 N 个参数」角标,不新增第二个操作入口。
/// 编辑在行内原地把名称/命令文本换成
/// 输入框(单行,与展示行同构),同一时间只允许一行处于编辑态:
/// inputs 只存在于 DOM,开始另一行的编辑即丢弃未保存的修改。
/// 当前进行中的行内编辑会话(绑定稳定运行时 entryId 与实时草稿):
/// - entryId: 仅存在于前端内存的单调递增条目 ID(绝不写入后端 payload),跨重排/增删精确定位;
/// - draft: { name, cmd, parameterized } 实时跟踪用户输入草稿;
/// - saving: 本次编辑提交是否正在排队/写盘;
/// 只有用户主动取消(Esc/✕)、该 entryId 被成功删除、或本次编辑请求自身提交成功时才置 null。
let editingSession = null;
let snippetGlide = null;
/// 权威已提交常用命令基线与并行运行时 ID:一旦本模块完成过一次成功提交,就以此为真源,
/// 防御其他设置请求(终端/AI 等)的迟到完整响应把 state.settings.snippets 回退到旧快照。
let committedSnippets = null;
let committedIds = [];
let committedVersion = 0;
let nextSnippetId = 1;
const uncommittedSnippetIds = new WeakMap();
/// 串行保存队列:新增、行内编辑、删除统一排队执行。
/// 每个操作轮到自己时读取最新权威已提交列表与 entryId,构造目标数组并写盘;
/// 仅在 IPC 成功后更新权威基线、state.settings 与 UI,避免并发新增丢数据或失败回滚覆盖并发结果。
let snippetSaveQueue = Promise.resolve();

function cloneSnippets(list) {
  return (Array.isArray(list) ? list : []).map((x) => ({ ...x }));
}

function idOfUncommittedSnippet(obj) {
  if (!obj || typeof obj !== 'object') return nextSnippetId++;
  let id = uncommittedSnippetIds.get(obj);
  if (id == null) {
    id = nextSnippetId++;
    uncommittedSnippetIds.set(obj, id);
  }
  return id;
}

function currentSnippetRows() {
  if (committedVersion > 0 && Array.isArray(committedSnippets)) {
    return { list: committedSnippets, ids: committedIds };
  }
  const list = (state.settings && Array.isArray(state.settings.snippets)) ? state.settings.snippets : [];
  return { list, ids: list.map((s) => idOfUncommittedSnippet(s)) };
}

function currentSnippetsList() {
  return currentSnippetRows().list;
}

// 与 Rust str::trim()（Unicode White_Space，含 U+0085 NEL）及 .chars().take(N) 严格对齐
const RUST_WS_EDGE = /^\p{White_Space}+|\p{White_Space}+$/gu;

function rustTrim(value) {
  return typeof value === 'string' ? value.replace(RUST_WS_EDGE, '') : '';
}

function takeChars(str, max) {
  return Array.from(str).slice(0, max).join('');
}

function isValidSnippet(item) {
  return rustTrim(item?.name).length > 0;
}

/// 预测发送项经 Rust settings.rs:377 管线（先 trim 再 chars().take(N)，绝不二次 trim）后的精确键。
function submittedAlignKey(item) {
  const name = takeChars(rustTrim(item?.name), 50);
  const cmd = takeChars(typeof item?.cmd === 'string' ? item.cmd : '', 2000);
  const p = typeof item?.parameterized === 'boolean' ? String(item.parameterized) : '';
  return `${name}\u0000${cmd}\u0000${p}`;
}

/// 后端已返回项的原始字段键（原样取值，绝不再做二次 trim 或二次截断）。
function savedAlignKey(item) {
  const name = typeof item?.name === 'string' ? item.name : '';
  const cmd = typeof item?.cmd === 'string' ? item.cmd : '';
  const p = typeof item?.parameterized === 'boolean' ? String(item.parameterized) : '';
  return `${name}\u0000${cmd}\u0000${p}`;
}

function filterValidSnippetsWithIds(list, ids) {
  const nextIds = [];
  const next = list.filter((item, i) => {
    if (!isValidSnippet(item)) return false;
    nextIds.push(Array.isArray(ids) && ids[i] != null ? ids[i] : nextSnippetId++);
    return true;
  });
  return { next, nextIds };
}

function alignCommittedIds(nextList, submittedList, submittedIds) {
  const subList = Array.isArray(submittedList) ? submittedList : [];
  const subIds = Array.isArray(submittedIds) ? submittedIds : [];
  const expectedKeys = subList.map((item) => submittedAlignKey(item));
  const rawSubKeys = subList.map((item) => savedAlignKey(item));
  const savedKeys = nextList.map((item) => savedAlignKey(item));
  if (
    nextList.length === subList.length
    && nextList.length === subIds.length
    && savedKeys.every((key, i) => key === expectedKeys[i] || key === rawSubKeys[i])
  ) {
    return subIds.slice();
  }
  // 若后端裁剪了条目，按顺序贪心以 Rust 规范化预期键（优先）或原样键对齐 ID，绝不对响应项二次 trim。
  const used = new Array(subList.length).fill(false);
  return savedKeys.map((key) => {
    for (let j = 0; j < expectedKeys.length; j += 1) {
      if (!used[j] && expectedKeys[j] === key) {
        used[j] = true;
        return subIds[j] != null ? subIds[j] : nextSnippetId++;
      }
    }
    for (let j = 0; j < rawSubKeys.length; j += 1) {
      if (!used[j] && rawSubKeys[j] === key) {
        used[j] = true;
        return subIds[j] != null ? subIds[j] : nextSnippetId++;
      }
    }
    return nextSnippetId++;
  });
}

function commitSnippetsBaseline(savedSettings, submittedList, submittedIds) {
  const nextList = cloneSnippets(Array.isArray(savedSettings?.snippets) ? savedSettings.snippets : submittedList);
  committedSnippets = nextList;
  committedIds = alignCommittedIds(nextList, submittedList, submittedIds);
  committedVersion += 1;
  const cur = (state.settings && typeof state.settings === 'object') ? state.settings : {};
  state.settings = { ...cur, snippets: cloneSnippets(nextList) };
}

function enqueueSnippetMutation(buildNext, { rerenderOnError = true } = {}) {
  const run = async () => {
    const { list, ids } = currentSnippetRows();
    const current = cloneSnippets(list);
    const currentIds = ids.slice();
    const outcome = buildNext(current, currentIds);
    if (!outcome || outcome.cancel) return { ok: false, cancelled: true, result: outcome?.result };
    const filtered = filterValidSnippetsWithIds(outcome.next, outcome.nextIds);
    try {
      const saved = await api('settings:save', { snippets: filtered.next });
      commitSnippetsBaseline(saved, filtered.next, filtered.nextIds);
      if (outcome.onSuccess) outcome.onSuccess();
      renderSnippets();
      return { ok: true, result: outcome.result };
    } catch (e) {
      if (rerenderOnError) renderSnippets();
      toast('保存失败:' + (e?.message || '未知错误'), 'error');
      return { ok: false, error: e };
    }
  };
  const task = snippetSaveQueue.then(run, run);
  snippetSaveQueue = task.catch(() => {});
  return task;
}

function ensureSnippetGlide(list = $('#snippet-list')) {
  if (!list || typeof core.bindGlideHighlight !== 'function') return null;
  snippetGlide = core.bindGlideHighlight(list, {
    itemSelector: '.snippet-row',
    excludeSelector: '.editing',
    insetX: 6,
  });
  return snippetGlide;
}

/// 搜索框输入防抖:连续快速输入合并为一次过滤渲染;清空/回车立即刷新。
const SEARCH_DEBOUNCE_MS = 120;
let searchTimer = null;
function cancelSearchDebounce() {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
}
function flushSnippetSearch() {
  cancelSearchDebounce();
  renderSnippets();
}
function scheduleSnippetSearch() {
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    renderSnippets();
  }, SEARCH_DEBOUNCE_MS);
}

/// 绑定 #snippet-search / #snippet-clear:输入防抖合并过滤,清空或回车立即刷新。
export function bindSnippetSearch() {
  ensureSnippetGlide();
  const input = $('#snippet-search');
  if (!input) return;
  input.addEventListener('input', (e) => {
    const value = e?.target?.value ?? input.value ?? '';
    if (!String(value).trim()) flushSnippetSearch();
    else scheduleSnippetSearch();
  });
  input.addEventListener('keydown', (e) => {
    if (isImeKeydown(e)) return;
    if (e.key !== 'Enter') return;
    e.preventDefault?.();
    flushSnippetSearch();
  });
  const clearBtn = $('#snippet-clear');
  clearBtn?.addEventListener('click', () => {
    input.value = '';
    flushSnippetSearch();
    input.focus();
  });
}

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
  const { list: all, ids } = currentSnippetRows();
  const next = [];
  const nextIds = [];
  for (let i = 0; i < all.length; i += 1) {
    if (all[i] === snippet) continue;
    next.push(all[i]);
    nextIds.push(ids[i]);
  }
  if (committedVersion > 0) {
    committedSnippets = cloneSnippets(next);
    committedIds = nextIds;
  }
  if (state.settings) state.settings.snippets = next;
  return next;
}

/// 收藏自命令历史时的默认名称:全文截 16 字符(超出加 …),用户可用 ✏ 改名。
export function snippetNameFor(cmd) {
  const t = String(cmd).trim();
  return t.length > 16 ? t.slice(0, 16) + '…' : t;
}

/// 命令是否已在常用命令中(历史页签 ★ 的点亮态依据)。
export function isSnippetCmd(cmd) {
  const t = String(cmd).trim();
  return currentSnippetsList().some((s) => s.cmd === t);
}

/// 从命令历史一键收藏(见 tools.js renderHistory 的 ★):先弹名称输入框,确认后
/// 才保存 —— 预填命令前 16 字符并全选,直接输入即覆盖,取消/关弹窗不保存。
/// 命令相同视为已收藏,只提示、不弹框(删除入口只在常用命令页签)。
export async function addSnippetFromCmd(cmd) {
  const t = String(cmd).trim();
  if (!t) return false;
  const items = currentSnippetsList();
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
  const requestedName = raw.trim();
  const cmdText = t.slice(0, 2000);
  const res = await enqueueSnippetMutation((current, currentIds) => {
    if (current.some((s) => s.cmd === t)) return { cancel: true, result: 'dup' };
    let name = requestedName;
    for (let n = 2; current.some((s) => s.name === name); n++) name = `${requestedName}(${n})`;
    return {
      next: [...current, { name, cmd: cmdText, parameterized: false }],
      nextIds: [...currentIds, nextSnippetId++],
      result: name,
    };
  });
  if (res.cancelled && res.result === 'dup') {
    toast('该命令已在常用命令中', 'info');
    return false;
  }
  if (!res.ok) return false;
  toast(`已加入常用命令：${res.result}`, 'success');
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
    const flipTop = top + th > vh - 8;
    if (flipTop) top = Math.max(8, r.top - 6 - th);
    if (tip.dataset) tip.dataset.side = flipTop ? 'top' : 'bottom';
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
  cancelSearchDebounce();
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
  snippetGlide?.hide();
  list.innerHTML = '';
  const { list: all, ids } = currentSnippetRows();
  // 过滤词留在输入框里(弹窗或页签切换不丢);名称、命令都做不区分大小写的子串匹配。
  const kw = ($('#snippet-search')?.value || '').trim().toLowerCase();
  const indexed = [];
  for (let allIdx = 0; allIdx < all.length; allIdx += 1) {
    const s = all[allIdx];
    if (!kw || `${s.name || ''}\n${s.cmd || ''}`.toLowerCase().includes(kw)) {
      indexed.push({ s, entryId: ids[allIdx] });
    }
  }
  if (!all.length) {
    list.innerHTML = '<div class="file-empty">还没有常用命令，在下方添加或从命令历史收藏</div>';
    ensureSnippetGlide(list)?.hide();
    return;
  }
  if (!indexed.length) {
    list.innerHTML = '<div class="file-empty">没有匹配的常用命令，换个关键词试试。</div>';
    ensureSnippetGlide(list)?.hide();
    return;
  }
  for (const { s, entryId } of indexed) {
    const row = document.createElement('div');
    if (editingSession && editingSession.entryId === entryId) {
      row.className = 'snippet-row editing';
      renderSnippetEditor(row, s, editingSession);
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
        if (isSurfaceOpen($('#modal-snippets'))) {
          closeModal('#modal-snippets');
        }
        await runSnippetCommand(s, { execute: true });
      });
      row.querySelector('.s-edit').addEventListener('click', () => {
        editingSession = {
          entryId,
          draft: { name: s.name, cmd: s.cmd, parameterized: snippetIsParameterized(s) },
          saving: false,
          saveBtn: null,
        };
        renderSnippets();
      });
      row.querySelector('.s-del').addEventListener('click', async (e) => {
        e.stopPropagation();
        await enqueueSnippetMutation((current, currentIds) => {
          const deletedIdx = currentIds.indexOf(entryId);
          if (deletedIdx < 0) return { cancel: true };
          const next = current.slice();
          next.splice(deletedIdx, 1);
          const nextIds = currentIds.slice();
          nextIds.splice(deletedIdx, 1);
          return {
            next,
            nextIds,
            onSuccess: () => {
              if (editingSession && editingSession.entryId === entryId) {
                editingSession = null;
              }
            },
          };
        });
      });
    }
    list.appendChild(row);
  }
  ensureSnippetGlide(list)?.sync();
}

/// 行内编辑态:输入框原地替换名称/命令文本(单行,与展示行同构),输入框为空时
/// 显示占位提示。编辑态只保留保存/取消两个按钮(▶/✏/🗑 不在)。
/// Enter 保存、Esc 取消(preventDefault 挡住右侧栏根节点的 Esc 处理器)。
function renderSnippetEditor(row, s, session) {
  row.innerHTML = `<input class="s-edit-name" type="text" maxlength="50" placeholder="请输入名称" aria-label="命令名称" />`
    + `<input class="s-edit-cmd" type="text" maxlength="2000" placeholder="命令内容，例如：df -h" aria-label="命令内容" />`
    + `<label class="s-param-toggle" title="启用参数模板：执行前按 {{变量:默认值}} 询问参数"><input class="s-edit-param" type="checkbox" aria-label="启用参数模板" /><span>{{}}</span></label>`
    + `<button class="s-save" type="button" title="保存" aria-label="保存">${icon('check', { size: 14 })}</button>`
    + `<button class="s-cancel" type="button" title="取消" aria-label="取消">${icon('x', { size: 14 })}</button>`;
  const nameInput = row.querySelector('.s-edit-name');
  const cmdInput = row.querySelector('.s-edit-cmd');
  const paramInput = row.querySelector('.s-edit-param');
  const saveBtn = row.querySelector('.s-save');
  session.saveBtn = saveBtn;
  nameInput.value = session.draft.name;
  cmdInput.value = session.draft.cmd;
  paramInput.checked = !!session.draft.parameterized;
  if (saveBtn) saveBtn.disabled = !!session.saving;
  const syncDraft = () => {
    session.draft.name = nameInput.value;
    session.draft.cmd = cmdInput.value;
    session.draft.parameterized = !!paramInput.checked;
  };
  nameInput.addEventListener('input', syncDraft);
  cmdInput.addEventListener('input', syncDraft);
  paramInput.addEventListener('change', syncDraft);
  const close = () => {
    if (editingSession === session) editingSession = null;
    renderSnippets();
  };
  const save = async () => {
    if (session.saving) return false;
    syncDraft();
    const name = session.draft.name.trim();
    const cmd = session.draft.cmd.trim();
    if (!name || !cmd) { toast('请填写名称和命令', 'error'); return false; }
    session.saving = true;
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await enqueueSnippetMutation((current, currentIds) => {
        const idx = currentIds.indexOf(session.entryId);
        if (idx < 0) return { cancel: true };
        const updated = { ...current[idx], name, cmd };
        // 显式开/关都落布尔;纯命令关着时省略字段(与存量旧数据一致,推断结果同样是 false)。
        if (session.draft.parameterized) updated.parameterized = true;
        else if (parseSnippetVars(cmd).length) updated.parameterized = false;
        else delete updated.parameterized;
        const next = current.slice();
        next[idx] = updated;
        return {
          next,
          nextIds: currentIds,
          onSuccess: () => {
            if (editingSession === session) editingSession = null;
          },
        };
      }, { rerenderOnError: false });
      return res.ok;
    } finally {
      session.saving = false;
      if (saveBtn) saveBtn.disabled = false;
      if (session.saveBtn) session.saveBtn.disabled = false;
    }
  };
  saveBtn.addEventListener('click', save);
  row.querySelector('.s-cancel').addEventListener('click', close);
  for (const input of [nameInput, cmdInput]) {
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === 'Enter') { event.preventDefault(); return save(); }
      if (event.key === 'Escape') { event.preventDefault(); close(); }
    });
  }
  nameInput.focus();
  nameInput.select();
}

export async function saveSnippets(nextSnippets) {
  const res = await enqueueSnippetMutation((current, currentIds) => {
    if (nextSnippets === undefined) return { next: current, nextIds: currentIds };
    const next = cloneSnippets(nextSnippets);
    return { next, nextIds: next.map((_, i) => currentIds[i] ?? nextSnippetId++) };
  });
  return res.ok;
}

export async function addSnippet() {
  const nameInput = $('#snippet-name');
  const cmdInput = $('#snippet-cmd');
  const name = nameInput.value.trim();
  const cmd = cmdInput.value.trim();
  if (!name || !cmd) return toast('请填写名称和命令', 'error');
  const paramToggle = $('#snippet-param-toggle');
  const parameterized = !!paramToggle?.checked;
  const res = await enqueueSnippetMutation((current, currentIds) => ({
    next: [...current, { name, cmd, parameterized }],
    nextIds: [...currentIds, nextSnippetId++],
  }));
  if (!res.ok) return;
  if (nameInput.value.trim() === name && cmdInput.value.trim() === cmd) {
    nameInput.value = '';
    cmdInput.value = '';
    if (paramToggle) paramToggle.checked = false;
  }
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
