// 批量执行、命令历史、端口转发
import * as core from './core.js';
const { $, api, askConfirm, closeModal, copyText, openModal, state, stripFpMark, toast } = core;
import { closeOverlay, openOverlay } from './overlay-manager.js';
import { escapeHtml } from '../shared/host-util.js';
import { feedTrusted } from './terminal.js';
import { addSnippetFromCmd, isSnippetCmd } from './snippets.js';
import { icon } from '../shared/icons.js';

const isSurfaceOpen = (el) => {
  const fn = typeof globalThis !== 'undefined' ? globalThis[Symbol.for('nebula.motion')]?.isSurfaceOpen : null;
  return typeof fn === 'function' ? fn(el) : !!el && el.isConnected !== false && !el.hidden && !el.classList?.contains('hidden') && !el.classList?.contains('is-closing') && !el._closing;
};

export let batchChecked = new Set();
export let batchResults = new Map();
let activeBatch = null;
// 批量结果的权威阶段: 'idle' | 'running' | 'complete' | 'failed'
let batchPhase = 'idle';
let batchOrder = [];
// 本批目标的冻结身份(名称 + 用户名@地址[:端口]):展示一律优先用这份快照。
let batchIdentity = new Map();
let batchDetailHostId = null;
let batchExporting = false;
let batchHostInputs = [];
let batchShownIds = new Set();
let batchHostsGlide = null;
let histListGlide = null;
const ensureBatchGlide = (box = $('#batch-hosts')) => (box && typeof core.bindGlideHighlight === 'function'
  ? (batchHostsGlide = core.bindGlideHighlight(box, { itemSelector: 'label', excludeSelector: '.locked label', insetX: 6 }))
  : null);
const ensureHistGlide = (box = $('#hist-list')) => (box && typeof core.bindGlideHighlight === 'function'
  ? (histListGlide = core.bindGlideHighlight(box, { itemSelector: '.hist-row', insetX: 6 }))
  : null);

function batchHostConn(h) {
  const addr = String(h.host || '').includes(':') ? `[${h.host}]` : `${h.host}`;
  const port = Number(h.port) > 0 && Number(h.port) !== 22 ? `:${h.port}` : '';
  return `${h.username || 'root'}@${addr}${port}`;
}

function batchHostLabel(h) {
  return `${h.name || h.host}(${batchHostConn(h)})`;
}

function batchMatches() {
  const kw = ($('#batch-search').value || '').trim().toLowerCase();
  if (!kw) return state.hosts;
  return state.hosts.filter((h) => `${h.name || ''} ${batchHostConn(h)}`.toLowerCase().includes(kw));
}

export function renderBatchHosts() {
  const box = $('#batch-hosts');
  const matched = batchMatches();
  batchHostInputs = [];
  batchShownIds = new Set(matched.map((h) => h.id));
  batchHostsGlide?.hide();
  box.innerHTML = '';
  for (const h of matched) {
    const el = document.createElement('label');
    el.innerHTML = '<input type="checkbox"/><span class="bh-main"></span><span class="bh-sub"></span>';
    const input = el.querySelector('input');
    input.value = h.id;
    input.checked = batchChecked.has(h.id);
    input.disabled = !!activeBatch;
    batchHostInputs.push(input);
    el.querySelector('.bh-main').textContent = h.name || h.host;
    el.querySelector('.bh-sub').textContent = batchHostConn(h);
    input.addEventListener('change', (e) => {
      if (e.target.checked) batchChecked.add(h.id); else batchChecked.delete(h.id);
      updateBatchSelSummary();
      updateBatchUi();
    });
    box.appendChild(el);
  }
  if (!state.hosts.length) { box.innerHTML = '<div class="batch-hosts-empty">暂无主机,请先新建或从云端导入。</div>'; ensureBatchGlide(box)?.hide(); }
  else if (!matched.length) { box.innerHTML = '<div class="batch-hosts-empty">没有匹配的主机,换个关键词试试。</div>'; ensureBatchGlide(box)?.hide(); }
  else ensureBatchGlide(box)?.sync();
  updateBatchSelSummary();
}

function updateBatchSelSummary() {
  // 隐藏的已选目标仍会执行(筛选不改变选择),必须显式展示数量,避免"看到的=执行的"错觉。
  const hidden = [...batchChecked].filter((id) => !batchShownIds.has(id)).length;
  const kw = ($('#batch-search').value || '').trim();
  $('#batch-sel-summary').textContent = !kw
    ? `已选 ${batchChecked.size} / 共 ${state.hosts.length} 台`
    : `已选 ${batchChecked.size} 台 · 匹配 ${batchShownIds.size}/${state.hosts.length}` + (hidden ? ` · 隐藏已选 ${hidden} 台` : '');
}

function parseBatchParams() {
  const errors = {};
  const parallelRaw = String($('#batch-parallel').value ?? '').trim();
  const timeoutRaw = String($('#batch-timeout').value ?? '').trim();
  const parallel = Number(parallelRaw);
  const timeout = Number(timeoutRaw);
  if (!parallelRaw || !Number.isInteger(parallel) || parallel < 1 || parallel > 10) errors.parallel = '并行数需为 1-10 的整数';
  if (!timeoutRaw || !Number.isInteger(timeout) || timeout < 1 || timeout > 600) errors.timeout = '超时需为 1-600 的整数';
  return { errors, parallel, timeout };
}

function applyParamErrors(errors) {
  $('#batch-parallel-err').textContent = errors.parallel || '';
  $('#batch-timeout-err').textContent = errors.timeout || '';
}

function updateBatchUi() {
  const batch = activeBatch;
  const running = !!batch;
  const { errors } = parseBatchParams();
  const cmd = $('#batch-cmd').value.trim();
  $('#btn-batch-run').disabled = running || !cmd || !batchChecked.size || Object.keys(errors).length > 0;
  $('#btn-batch-cancel').disabled = !running || batch.cancelling;
  const hasResults = batchResults.size > 0;
  const mode = batchExportMode();
  $('#btn-batch-copy').disabled = !hasResults;
  $('#btn-batch-copy').textContent = !hasResults || mode === 'authoritative'
    ? '复制全部结果'
    : mode === 'failed-snapshot'
      ? '复制失败快照'
      : running
        ? `复制当前快照(${batchResults.size}/${batch.hostIds.size})`
        : '复制当前快照';
  $('#btn-batch-export').disabled = !hasResults || batchExporting;
  $('#btn-batch-export').textContent = !hasResults || mode === 'authoritative'
    ? '导出 JSON'
    : mode === 'failed-snapshot'
      ? '导出失败快照'
      : '导出当前快照';
  // 执行中锁定任务意图相关控件;搜索保持可用(只影响显示,不影响本次快照)。
  $('#batch-cmd').disabled = running;
  $('#batch-parallel').disabled = running;
  $('#batch-timeout').disabled = running;
  for (const input of batchHostInputs) input.disabled = running;
  $('#btn-batch-select-matched').disabled = running || batchShownIds.size === 0;
  $('#btn-batch-clear-sel').disabled = running || batchChecked.size === 0;
  $('#batch-hosts').classList.toggle('locked', running);
  if (running) batchHostsGlide?.hide();
}

function batchRow(hostId) {
  return [...$('#batch-tbody').children].find((row) => row.dataset.h === hostId) || null;
}

function batchStatusText(result) {
  return result.cancelled ? '已取消' : result.ok ? '成功' : `失败${result.code != null ? ' code ' + result.code : ''}`;
}

function buildPendingRows(batch, order) {
  // 目标行按冻结顺序一次性建好,进度只更新对应行,按钮节点常驻避免丢失焦点。
  const tbody = $('#batch-tbody');
  tbody.innerHTML = '';
  for (const hostId of order) {
    const tr = document.createElement('tr');
    tr.dataset.h = hostId;
    tr.innerHTML = '<td class="bh"></td><td class="st"><span class="tag wait">等待结果</span></td><td class="ms">—</td><td class="out"><span></span></td><td class="op"><button class="btn small" disabled>查看详情</button></td>';
    tr.querySelector('.bh').textContent = batchIdentity.get(hostId) || hostId;
    tr.querySelector('.op button').addEventListener('click', () => showBatchDetail(hostId));
    tbody.appendChild(tr);
  }
}

function isProgressSummary(result) {
  return !!(result && result.summaryOnly && result.output == null);
}

function isAuthoritativeResult(result) {
  if (!result) return false;
  if (result.authoritative === false || result.finalResponseFailed) return false;
  if (isProgressSummary(result)) return false;
  return true;
}

function batchExportMode() {
  if (activeBatch) return 'running-snapshot';
  if (batchPhase === 'failed') return 'failed-snapshot';
  for (const r of batchResults.values()) {
    if (r.finalResponseFailed) return 'failed-snapshot';
    if (!isAuthoritativeResult(r)) return 'running-snapshot';
  }
  return 'authoritative';
}

function orderedBatchResults() {
  if (!batchOrder.length) return [...batchResults.values()];
  const seen = new Set();
  const out = [];
  for (const hostId of batchOrder) {
    if (batchResults.has(hostId)) {
      out.push(batchResults.get(hostId));
      seen.add(hostId);
    }
  }
  for (const [hostId, result] of batchResults.entries()) {
    if (!seen.has(hostId)) out.push(result);
  }
  return out;
}

function updateResultRow(result) {
  const tr = batchRow(result.hostId);
  if (!tr) return;
  const snapshotTag = result.finalResponseFailed && isProgressSummary(result)
    ? '<span class="tag p1">仅快照</span>'
    : '';
  tr.querySelector('.st').innerHTML = `<span class="tag ${result.ok ? 'ok' : 'p1'}">${escapeHtml(batchStatusText(result))}</span>`
    + (result.truncated ? '<span class="tag p1">输出已截断</span>' : '')
    + snapshotTag;
  tr.querySelector('.ms').textContent = `${Number(result.ms) || 0}ms`;
  const text = batchResultText(result);
  const previewTruncated = text.length > 120 || (isProgressSummary(result) && !!result.previewTruncated);
  tr.querySelector('.out span').textContent = text.slice(0, 120) + (previewTruncated ? '…(预览截断)' : '');
  tr.querySelector('.op button').disabled = false;
}

export function batchResultText(result) {
  const summaryOnly = isProgressSummary(result);
  const output = String(summaryOnly ? (result.outputPreview ?? '') : (result.output ?? ''));
  const error = stripFpMark(result.error || '');
  const finalFailed = !!result?.finalResponseFailed;
  const finalError = stripFpMark(result?.finalResponseError || '');
  const retainedChars = result.retainedChars != null ? result.retainedChars : [...output].length;
  const extent = result.originalBytes != null
    ? ` / 原始 ${result.originalBytes} 字节${result.retainedBytes != null ? `,保留 ${result.retainedBytes} 字节` : ''}`
    : result.originalChars != null ? ` / 原始 ${result.originalChars} 字符` : '';
  const notice = result.truncated
    ? `[输出已截断:保留 ${retainedChars} 字符${extent}${result.outputLimitBytes ? `,上限 ${result.outputLimitBytes} 字节` : ''}]\n`
    : '';
  let summarySuffix = '';
  if (finalFailed && (summaryOnly || !error)) {
    summarySuffix = summaryOnly && result.previewTruncated
      ? `${output ? '\n' : ''}[最终响应失败:仅保留前 ${[...output].length} 字符进度摘要快照,未获取完整结果${finalError ? `(${finalError})` : ''}]`
      : `${output ? '\n' : ''}[最终响应失败:当前仅为进度快照,未获最终确认${finalError ? `(${finalError})` : ''}]`;
  } else if (summaryOnly && result.previewTruncated) {
    summarySuffix = `${output ? '\n' : ''}[执行中摘要预览:仅显示前 ${[...output].length} 字符,完整结果将在整批完成后返回]`;
  }
  const body = output + summarySuffix;
  return notice + body + (error ? `${body ? '\n' : ''}[错误] ${error}` : '');
}

export function serializeBatchResults(results = orderedBatchResults()) {
  return JSON.stringify(results.map((r) => {
    const authoritative = isAuthoritativeResult(r);
    const resultState = r.finalResponseFailed
      ? 'failed-snapshot'
      : authoritative
        ? 'authoritative'
        : 'progress-snapshot';
    return {
      ...r,
      authoritative,
      resultState,
      error: stripFpMark(r.error || ''),
      detail: batchResultText(r),
    };
  }), null, 2);
}

async function exportBatchResults() {
  if (batchExporting || !batchResults.size) return;
  const mode = batchExportMode();
  batchExporting = true;
  updateBatchUi();
  try {
    // Freeze retained results before the native dialog; progress may keep arriving.
    const json = serializeBatchResults();
    const saved = await api('batch:exportResults', { json });
    if (saved) {
      const label = mode === 'failed-snapshot'
        ? '批量失败快照'
        : mode === 'running-snapshot'
          ? '批量结果快照'
          : '批量结果';
      toast(`已导出${label}:${saved.path}`, 'success');
    }
  } catch (e) {
    toast('导出失败:' + e.message, 'error');
  } finally {
    batchExporting = false;
    updateBatchUi();
  }
}

function renderBatchDetail(force = false) {
  const result = batchDetailHostId != null ? batchResults.get(batchDetailHostId) : null;
  const detail = $('#batch-result-detail');
  if (!result) {
    batchDetailHostId = null;
    detail.classList.add('hidden');
    return;
  }
  const text = batchResultText(result);
  let note;
  if (result.finalResponseFailed) {
    note = isProgressSummary(result)
      ? '最终响应失败,当前仅保留进度摘要快照,未获取完整结果。'
      : '最终响应失败,当前未获取权威完整结果。';
  } else if (isProgressSummary(result) && result.previewTruncated) {
    note = '执行进行中,当前仅显示进度摘要预览;整批完成后自动更新为完整结果。';
  } else if (!isAuthoritativeResult(result)) {
    note = '执行进行中,当前为进度快照;整批完成后将确认最终权威结果。';
  } else if (result.truncated) {
    note = '后端输出达到上限,以下是保留部分(复制/导出同样包含截断标记)。';
  } else {
    note = '完整后端保留结果;表格仅显示前 120 字符。';
  }
  const ta = $('#batch-detail-output');
  const noteEl = $('#batch-detail-note');
  // 内容与说明均未变时不重写:避免最终结果覆盖进度时重置滚动位置与文本选区。
  if (!force && ta.value === text && noteEl.textContent === note) return;
  $('#batch-detail-title').textContent = `${batchIdentity.get(result.hostId) || result.host || result.hostId} · ${batchStatusText(result)}`;
  noteEl.textContent = note;
  ta.value = text;
  // 先显形再量高(display:none 下 scrollHeight 恒 0),短输出按内容收缩,长输出封顶 40vh。
  detail.classList.remove('hidden');
  if ('style' in ta) {
    ta.style.height = '0px';
    ta.style.height = `${Math.min(ta.scrollHeight, Math.round((window.innerHeight || 800) * 0.4))}px`;
  }
}

function showBatchDetail(hostId) {
  if (!batchResults.has(hostId)) return;
  batchDetailHostId = hostId;
  renderBatchDetail(true);
  const detail = $('#batch-result-detail');
  openOverlay({
    id: 'batch-result-detail', kind: 'modal-sub', group: 'modal-sub', el: detail,
    closeOnOutside: false, closeOnResize: false, closeOnEsc: true,
    close: () => { if (batchDetailHostId !== null) closeBatchDetail(); },
  });
  detail.scrollIntoView?.({ block: 'nearest' });
  $('#btn-batch-detail-close').focus();
}

function closeBatchDetail() {
  const hostId = batchDetailHostId;
  batchDetailHostId = null;
  $('#batch-result-detail').classList.add('hidden');
  closeOverlay('batch-result-detail');
  if (hostId != null) batchRow(hostId)?.querySelector('.op button')?.focus();
}

function pruneChecked() {
  const valid = new Set(state.hosts.map((h) => h.id));
  let removed = 0;
  for (const id of [...batchChecked]) {
    if (!valid.has(id)) { batchChecked.delete(id); removed++; }
  }
  return removed;
}

export function openBatchModal() {
  // 会话内保留草稿与最近一批结果,仅清掉已删除主机的残留选择。
  pruneChecked();
  renderBatchHosts();
  updateBatchUi();
  openModal('#modal-batch');
}

export function bindBatchUi() {
  ensureBatchGlide();
  $('#batch-search').addEventListener('input', () => renderBatchHosts());
  $('#batch-cmd').addEventListener('input', updateBatchUi);
  $('#batch-parallel').addEventListener('input', () => { applyParamErrors(parseBatchParams().errors); updateBatchUi(); });
  $('#batch-timeout').addEventListener('input', () => { applyParamErrors(parseBatchParams().errors); updateBatchUi(); });
  $('#btn-batch-run').addEventListener('click', runBatch);
  $('#btn-batch-cancel').addEventListener('click', cancelBatch);
  $('#btn-batch-close').addEventListener('click', () => closeModal('#modal-batch'));
  $('#btn-batch-copy').addEventListener('click', async () => {
    const mode = batchExportMode();
    const ok = await copyText(serializeBatchResults());
    const label = mode === 'failed-snapshot'
      ? '失败快照'
      : mode === 'running-snapshot'
        ? '当前快照'
        : '结果';
    toast(ok ? `已复制${label}` : '复制失败', ok ? 'success' : 'error');
  });
  $('#btn-batch-export').addEventListener('click', exportBatchResults);
  $('#btn-batch-select-matched').addEventListener('click', () => {
    if (activeBatch) return;
    for (const h of batchMatches()) batchChecked.add(h.id);
    renderBatchHosts();
    updateBatchUi();
  });
  $('#btn-batch-clear-sel').addEventListener('click', () => {
    if (activeBatch) return;
    batchChecked.clear();
    renderBatchHosts();
    updateBatchUi();
  });
  $('#btn-batch-detail-copy').addEventListener('click', async () => {
    const ok = await copyText($('#batch-detail-output').value);
    toast(ok ? '已复制结果' : '复制失败', ok ? 'success' : 'error');
  });
  $('#btn-batch-detail-close').addEventListener('click', closeBatchDetail);
}

async function cancelBatch() {
  const batch = activeBatch;
  if (!batch || batch.cancelling) return;
  batch.cancelling = true;
  updateBatchUi();
  $('#batch-status').textContent = '正在取消,等待各主机结果…';
  try { await api('batch:cancel', { requestId: batch.requestId }); }
  catch (e) {
    if (activeBatch === batch) {
      batch.cancelling = false;
      updateBatchUi();
      $('#batch-status').textContent = '取消失败:' + e.message;
    }
  }
}

export async function runBatch() {
  if (activeBatch) return;
  const pruned = pruneChecked();
  if (pruned) {
    renderBatchHosts();
    toast(`已忽略 ${pruned} 台已删除的主机`, 'error');
  }
  const cmd = $('#batch-cmd').value.trim();
  if (!cmd) { $('#batch-cmd').focus(); return toast('请输入命令', 'error'); }
  if (!batchChecked.size) { $('#batch-search').focus(); return toast('请选择目标主机', 'error'); }
  const { errors, parallel, timeout } = parseBatchParams();
  if (Object.keys(errors).length) {
    // 参数不合法就停在表单:不静默换默认值,也不把越界值丢给后端裁剪。
    applyParamErrors(errors);
    $(errors.parallel ? '#batch-parallel' : '#batch-timeout').focus();
    return toast('请先修正标红的参数', 'error');
  }
  // Freeze every mutable form value before starting async work.
  const hostIds = [...batchChecked];
  batchOrder = [...hostIds];
  batchIdentity = new Map(state.hosts.map((h) => [h.id, batchHostLabel(h)]));
  const requestId = `batch-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const batch = { requestId, hostIds: new Set(hostIds), cancelling: false, settled: false };
  activeBatch = batch;
  batchPhase = 'running';
  batchResults = new Map();
  batchDetailHostId = null;
  $('#batch-summary').textContent = `命令:${cmd} · ${hostIds.length} 台 · 并行 ${parallel} · 超时 ${timeout}s`;
  $('#batch-result-detail').classList.add('hidden');
  $('#batch-empty').classList.add('hidden');
  $('#batch-results').classList.remove('hidden');
  buildPendingRows(batch, hostIds);
  $('#batch-status').textContent = `执行中(0/${hostIds.length})…`;
  updateBatchUi();
  const accept = (result, { authoritative = false, finalFailed = false, finalError = '' } = {}) => {
    if (activeBatch !== batch || !batch.hostIds.has(result.hostId) || (result.requestId && result.requestId !== requestId)) return;
    if (!authoritative && !finalFailed && batch.settled) return;
    const prev = batchResults.get(result.hostId);
    // 最终权威结果绝不被迟到的非权威进度覆盖；非摘要进度亦不被迟到摘要覆盖。
    if (!authoritative && !finalFailed && prev) {
      if (prev.authoritative === true) return;
      if (!isProgressSummary(prev) && isProgressSummary(result)) return;
    }
    const next = { ...result, authoritative: Boolean(authoritative) };
    if (finalFailed) {
      next.authoritative = false;
      next.finalResponseFailed = true;
      next.finalResponseError = finalError;
    } else {
      delete next.finalResponseFailed;
      delete next.finalResponseError;
    }
    batchResults.set(result.hostId, next);
    updateResultRow(next);
    if (batchDetailHostId === result.hostId) renderBatchDetail(finalFailed);
    if (!batch.settled) {
      $('#batch-status').textContent = `${batch.cancelling ? '正在取消' : '执行中'}(${batchResults.size}/${hostIds.length})…`;
    }
    updateBatchUi();
  };
  const off = window.nebula.on('batch:progress', (result) => accept(result));
  try {
    const results = await api('batch:exec', { requestId, hostIds, command: cmd, timeoutMs: timeout * 1000, maxParallel: parallel });
    batch.settled = true;
    batchPhase = 'complete';
    // The final response is authoritative; reconcile in frozen host order regardless of out-of-order progress.
    const byHost = new Map();
    for (const result of results) {
      if (result && batch.hostIds.has(result.hostId)) byHost.set(result.hostId, result);
    }
    batchResults = new Map();
    for (const hostId of hostIds) {
      const result = byHost.get(hostId) || { hostId, ok: false, error: '后端未返回此主机的执行结果' };
      accept(result, { authoritative: true });
    }
    const all = [...batchResults.values()];
    const okCount = all.filter((r) => r.ok).length;
    const cancelledCount = all.filter((r) => r.cancelled).length;
    const failCount = all.length - okCount - cancelledCount;
    $('#batch-status').textContent = `完成:${okCount} 成功 / ${failCount} 失败 / ${cancelledCount} 取消`;
    // 主动取消不是执行失败:失败才用错误提示,纯取消用中性文案。
    if (failCount > 0) toast(`批量执行完成(${okCount}/${hostIds.length} 成功)`, 'error');
    else if (cancelledCount > 0) toast('批量执行已结束(含主动取消)', '');
    else toast(`批量执行完成(${okCount}/${hostIds.length} 成功)`, 'success');
  } catch (e) {
    batch.settled = true;
    batchPhase = 'failed';
    const prevResults = batchResults;
    batchResults = new Map();
    for (const hostId of hostIds) {
      const existing = prevResults.get(hostId);
      if (existing) {
        accept(existing, { finalFailed: true, finalError: e.message });
      } else {
        accept({ hostId, ok: false, output: '', error: '执行请求失败:' + e.message }, { finalFailed: true, finalError: e.message });
      }
    }
    $('#batch-status').textContent = '执行失败:' + e.message;
  } finally {
    off();
    if (activeBatch === batch) activeBatch = null;
    for (const input of batchHostInputs) input.disabled = false;
    updateBatchUi();
  }
}

/* ---------------- 指纹管理(B6) ---------------- */

export let fwRules = [];

export function forwardRuntimeView(rule, value) {
  // Boolean fallback supports an older backend, but never labels configured :0 active.
  const running = typeof value === 'object' && value !== null ? value.running === true : value === true;
  const port = typeof value === 'object' && value !== null ? value.port : null;
  const host = typeof value === 'object' && value !== null ? (value.bindHost || rule.bindHost) : rule.bindHost;
  const formatHost = (h) => String(h).includes(':') ? `[${h}]` : h;
  const address = running
    ? `${formatHost(host)}:${port > 0 ? port : rule.bindPort > 0 ? rule.bindPort : '实际端口未知'}`
    : `${formatHost(rule.bindHost)}:${rule.bindPort}`;
  return { running, address: address + (rule.type === 'R' ? '(远端)' : ''), port };
}

export async function refreshForwards() {
  fwRules = await api('forwards:list');
  const states = await api('forward:states', { ids: fwRules.map((r) => r.id) }).catch(() => ({}));
  const tbody = $('#fw-tbody');
  tbody.innerHTML = '';
  if (!fwRules.length) $('#fw-table').classList.add('hidden');
  else $('#fw-table').classList.remove('hidden');
  for (const r of fwRules) {
    const runtime = forwardRuntimeView(r, states[r.id]);
    const running = runtime.running;
    const typeLabel = { L: '本地', R: '远程', D: 'SOCKS' }[r.type] || r.type;
    const bind = runtime.address;
    const dest = r.type === 'D' ? '—' : `${r.destHost}:${r.destPort}`;
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${escapeHtml(r.name)}${r.autoStart ? ' <span class="tag">自动</span>' : ''}</td>
      <td><span class="tag">${escapeHtml(typeLabel)}</span></td><td class="mono">${escapeHtml(bind)}</td>
      <td class="mono">${escapeHtml(dest)}</td>
      <td>${running ? '<span class="badge-run">● 活跃</span>' : '<span class="badge-stop">■ 停止</span>'}</td>
      <td>${running ? '<button class="btn small fw-stop">停止</button>' : '<button class="btn small fw-start">启动</button>'} <button class="btn small fw-del">删除</button></td>`;
    const btn = running ? tr.querySelector('.fw-stop') : tr.querySelector('.fw-start');
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        if (running) { await api('forward:stop', { id: r.id }); toast('已停止', 'success'); }
        else {
          const res = await api('forward:start', r);
          const started = forwardRuntimeView(r, { ...res, running: true });
          toast(`已启动,监听 ${started.address}`, 'success');
        }
        await refreshForwards();
      } catch (e) { toast('转发失败:' + e.message, 'error'); }
      finally { btn.disabled = false; }
    });
    tr.querySelector('.fw-del').addEventListener('click', async () => {
      if (!(await askConfirm(`删除规则「${r.name}」?`, { title: '删除转发规则', okText: '删除' }))) return;
      try {
        // 规则删除写盘与停止监听由后端原子协调:只有写盘成功后后端才停止活跃转发,
        // 避免写盘失败时规则仍在但转发被提前断开。
        await api('forwards:delete', { id: r.id });
        await refreshForwards();
      } catch (e) {
        toast('删除失败:' + (e?.message || '未知错误'), 'error');
      }
    });
    tbody.appendChild(tr);
  }
  // 主机选择器
  const sel = $('#fw-host');
  const cur = sel.value;
  sel.innerHTML = '';
  for (const h of state.hosts) {
    const o = document.createElement('option');
    o.value = h.id;
    o.textContent = `${h.name}(${h.username}@${h.host})`;
    sel.appendChild(o);
  }
  if (cur) sel.value = cur;
}

/// opts.hostId:从窗格工具条或右键菜单打开时预选该窗格的主机(快速连接的
/// 临时主机不在主机库里,保持原选择)。
export async function openForwardModal(opts = {}) {
  await refreshForwards();
  if (opts.hostId && state.hosts.some((h) => h.id === opts.hostId)) $('#fw-host').value = opts.hostId;
  openModal('#modal-forward');
}

/// 解析 `host:port` 或 `[ipv6]:port`；仅填 `:port` 时沿用 defaultHost。
/// 端口部分必须是非负整数；若提供了小数或非数字端口，标记 `invalidPort: true` 避免被静默当成 0。
export function parseHostPort(raw, defaultHost = '') {
  const s = String(raw || '').trim();
  if (!s) return { host: defaultHost, port: 0, invalidPort: false };
  const parsePortStr = (portStr) => {
    const trimmed = String(portStr || '').trim();
    if (!trimmed) return { port: 0, invalidPort: false };
    if (!/^\d+$/.test(trimmed)) return { port: NaN, invalidPort: true };
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0 || n > 65535) return { port: NaN, invalidPort: true };
    return { port: n, invalidPort: false };
  };
  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close > 0) {
      const host = s.slice(1, close).trim() || defaultHost;
      const rest = s.slice(close + 1).trim();
      if (!rest) return { host, port: 0, invalidPort: false };
      if (!rest.startsWith(':')) return { host, port: NaN, invalidPort: true };
      return { host, ...parsePortStr(rest.slice(1)) };
    }
    return { host: s, port: NaN, invalidPort: true };
  }
  const idx = s.lastIndexOf(':');
  if (idx < 0) return { host: s, port: 0, invalidPort: false };
  // 多个冒号且无方括号（裸 IPv6 地址如 ::1）时不错误截断为 host:port
  if (s.indexOf(':') !== idx) return { host: s, port: 0, invalidPort: false };
  return {
    host: s.slice(0, idx).trim() || defaultHost,
    ...parsePortStr(s.slice(idx + 1)),
  };
}

export async function saveForwardRule() {
  const bind = parseHostPort($('#fw-bind').value, '127.0.0.1');
  if (bind.invalidPort) {
    toast('保存失败: 绑定端口必须是 0~65535 的整数', 'error');
    return;
  }
  const bindHost = bind.host || '127.0.0.1';
  const bindPort = bind.port;
  const type = $('#fw-type').value;
  const dest = parseHostPort($('#fw-dest').value, '');
  if (type !== 'D' && (dest.invalidPort || dest.port < 1)) {
    toast('保存失败: 目标端口必须是 1~65535 的整数', 'error');
    return;
  }
  const rule = {
    name: $('#fw-name').value.trim() || `转发${Date.now() % 1000}`,
    type,
    hostId: $('#fw-host').value,
    bindHost, bindPort,
    destHost: type === 'D' ? '' : dest.host,
    destPort: type === 'D' ? 0 : dest.port,
    autoStart: $('#fw-auto').checked,
  };
  try {
    await api('forwards:save', rule);
    toast('规则已保存', 'success');
    $('#fw-name').value = '';
    await refreshForwards();
  } catch (e) {
    toast('保存失败:' + e.message, 'error');
  }
}

/* ---------------- 命令历史 ---------------- */
// 历史范围:'host' = 当前活动终端主机,'all' = 全部主机混排。
let historyScope = 'host';
let histSearchTimer = null;
let histReqSeq = 0;

function activeHistoryHost() {
  const s = state.sessions && state.sessions.get ? state.sessions.get(state.activeId) : null;
  if (!s || s.status !== 'connected' || !s.host) return null;
  const id = s.host.id;
  if (id == null || id === '') return null;
  const where = `${s.host.username || ''}@${s.host.host || ''}`;
  return { id: String(id), label: s.host.name || where };
}

function applyHistoryScope() {
  const host = activeHistoryHost();
  if (historyScope === 'host' && !host) historyScope = 'all';
  const scope = historyScope === 'host' ? 'host' : 'all';
  const hostBtn = $('#hist-scope-host');
  const allBtn = $('#hist-scope-all');
  if (hostBtn) {
    hostBtn.classList.toggle('on', scope === 'host');
    hostBtn.setAttribute('aria-checked', scope === 'host' ? 'true' : 'false');
    hostBtn.title = host ? `只看 ${host.label} 的命令历史` : '当前没有活动终端会话';
  }
  if (allBtn) {
    allBtn.classList.toggle('on', scope === 'all');
    allBtn.setAttribute('aria-checked', scope === 'all' ? 'true' : 'false');
  }
  const clear = $('#hist-clear');
  if (clear) {
    const label = scope === 'host' && host ? `清空 ${host.label} 的命令历史` : '清空全部命令历史';
    clear.title = label;
    clear.setAttribute('aria-label', label);
  }
  return { scope, host: scope === 'host' ? host : null };
}

export function openHistoryModal() {
  closeModal('#modal-snippets');   // 两个管理弹窗互斥:同时叠开会互相遮挡且焦点游移
  // 每次打开都回到默认范围:有活动主机就看当前主机,没有就是全部
  historyScope = 'host';
  openModal('#modal-history');
  const search = $('#hist-search');
  renderHistory(search ? search.value : '');
  if (search) {
    search.focus();
    search.select?.();
  }
}

/// 命令历史管理弹窗(亦可在历史页内使用);绑定控件与关闭逻辑。
export function bindHistoryPage() {
  ensureHistGlide();
  const scheduleHistSearch = (val, immediate = false) => {
    if (histSearchTimer) { clearTimeout(histSearchTimer); histSearchTimer = null; }
    // 输入变更瞬间立即递增序号，作废防抖窗口内迟到的旧响应（既不覆盖列表也不误弹错）。
    histReqSeq += 1;
    if (immediate || !val) { renderHistory(val); return; }
    histSearchTimer = setTimeout(() => { histSearchTimer = null; renderHistory(val); }, 120);
  };
  $('#hist-search')?.addEventListener('input', (e) => scheduleHistSearch(e.target.value, false));
  $('#hist-search')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') scheduleHistSearch(e.target.value, true);
  });
  $('#hist-search-clear')?.addEventListener('click', () => {
    const q = $('#hist-search');
    if (q) { q.value = ''; scheduleHistSearch('', true); q.focus(); }
  });
  $('#hist-scope-host')?.addEventListener('click', () => {
    if (!activeHistoryHost()) return toast('当前没有活动终端会话,无法只看单机历史', 'info');
    historyScope = 'host';
    scheduleHistSearch($('#hist-search')?.value || '', true);
  });
  $('#hist-scope-all')?.addEventListener('click', () => {
    historyScope = 'all';
    scheduleHistSearch($('#hist-search')?.value || '', true);
  });
  $('#hist-clear')?.addEventListener('click', async () => {
    const { host } = applyHistoryScope();
    const message = host ? `清空 ${host.label} 的命令历史?` : '清空全部命令历史?';
    if (!(await askConfirm(message, { title: '清空历史', okText: '清空' }))) return;
    try {
      await api('history:clear', host ? { hostId: host.id } : {});
      window.dispatchEvent(new CustomEvent('nb:history-changed'));
      await renderHistory($('#hist-search')?.value || '');
    } catch (e) {
      toast('清空历史失败:' + (e?.message || '未知错误'), 'error');
    }
  });
  $('#btn-hist-close')?.addEventListener('click', () => closeModal('#modal-history'));
}

/// 重新拉取并渲染。keepScroll:保留滚动位置;行尾 ★ 一键收藏为常用命令。
export async function renderHistory(kw, { keepScroll = false } = {}) {
  const reqSeq = ++histReqSeq;
  const { scope, host } = applyHistoryScope();
  let list;
  try {
    list = await api('history:list', host ? { kw, hostId: host.id } : { kw });
  } catch (e) {
    if (reqSeq === histReqSeq) toast('加载命令历史失败:' + (e?.message || '未知错误'), 'error');
    return;
  }
  if (reqSeq !== histReqSeq) return;
  const box = $('#hist-list');
  if (!box) return;
  const top = box.scrollTop;
  histListGlide?.hide();
  box.innerHTML = '';
  if (!list.length) {
    box.innerHTML = `<div class="file-empty">${scope === 'host' ? '该主机暂无历史' : '暂无历史'}</div>`;
    ensureHistGlide(box)?.hide();
    return;
  }
  for (const h of list) {
    const row = document.createElement('div');
    row.className = 'hist-row';
    const favorited = isSnippetCmd(h.cmd);
    row.innerHTML = `<span class="h-cmd"></span><span class="h-meta">${escapeHtml(h.host || '')}</span>`
      + `<button class="h-fav" type="button">${icon('star', { size: 14 })}</button>`;
    row.querySelector('.h-cmd').textContent = h.cmd;
    const favBtn = row.querySelector('.h-fav');
    if (favorited) favBtn.classList.add('active');
    favBtn.title = favorited ? '已在常用命令中' : '收藏为常用命令';
    favBtn.setAttribute('aria-label', favBtn.title);
    row.title = `${h.cmd}\n点击填入当前终端,不回车`;
    row.addEventListener('click', async () => {
      if (isSurfaceOpen($('#modal-history'))) closeModal('#modal-history');
      const r = await feedTrusted(h.cmd);
      if (!r.ok) toast(r.reason, 'error');
    });
    favBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (await addSnippetFromCmd(h.cmd)) {
        favBtn.classList.add('active');
        favBtn.title = '已在常用命令中';
        favBtn.setAttribute('aria-label', '已在常用命令中');
      }
    });
    box.appendChild(row);
  }
  ensureHistGlide(box)?.sync();
  if (keepScroll) box.scrollTop = top;
}

