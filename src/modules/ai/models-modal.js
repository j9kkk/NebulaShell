import { FETCH_BTN_TITLE, FETCH_BTN_TITLE_BUSY, aiDraftState, aiEndpointIdentity, draftEndpoint, readAiDraft } from './config.js';
import { openModelConfigModal } from './models-config.js';
import { aiRequest } from './request.js';
import { aiBridge } from './bridge.js';
import { $, api, closeModal, openModal, state, toast } from '../core.js';
import { bindGlideHighlight } from '../core/glide.js';
import { icon } from '../../shared/icons.js';
import { formatTokenCount, normModel } from '../../shared/ai-context-reasoning.js';


export function addManualAiModel(id = $('#ai-model-inline')?.value) {
  const model = String(id || '').trim();
  if (!model) return toast('请填写模型 ID', 'error');
  if (!state.aiSelected.some((m) => m.id === model)) state.aiSelected.push(normModel(model));
  if (!state.aiModels.some((m) => m.id === model)) state.aiModels.push(normModel(model));
  $('#ai-model').value = model;
  const input = $('#ai-model-inline');
  if (input) input.value = '';
  renderModelChips();
}


export async function aiTestConnection() {
  // 仅相同端点可沿用已保存密钥。测试不写对话历史。
  const override = readAiDraft();
  if (!override.model) return toast('请先选择模型', 'error');
  const btn = $('#btn-ai-test');
  const t0 = performance.now();
  btn.disabled = true;
  btn.innerHTML = '<span class="nb-shimmer-text">测试中…</span>';
  try {
    const r = await aiRequest([{ role: 'user', content: '请只回复两个字母：OK' }], null, override, { detached: true });
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    if (r && r.error) {
      toast(`测试失败（${sec}s）：${r.error}`, 'error');
    } else if (r?.aborted) {
      toast('测试已停止');
    } else {
      const u = r && r.usage;
      const tok = u && (u.promptTokens != null || u.completionTokens != null)
        ? `，tokens ${u.promptTokens != null ? formatTokenCount(u.promptTokens) : '?'}入/${u.completionTokens != null ? formatTokenCount(u.completionTokens) : '?'}出` : '';
      toast(`连接成功：${override.model}，延迟 ${sec}s${tok}`, 'success');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '测试连接';
  }
}


/// 拉取模型后的诊断输出(仅控制台):这次上游给了哪些能力字段。
/// 一个能力字段都没有时,列表里所有模型都会挂「本地推荐」胶囊 ——
/// 这条日志用来快速判断"是供应商没给"还是"我们没解析"。
function logModelFetchDiagnostics(rawList, normalized) {
  if (typeof console === 'undefined' || !console.debug) return;
  try {
    const keySet = new Set();
    for (const raw of rawList || []) {
      for (const k of Object.keys(raw || {})) {
        if (k === 'id' || k === 'name' || k === 'ownedBy' || k === 'created') continue;
        keySet.add(k);
      }
    }
    const withCaps = (normalized || []).filter((m) => m.capabilitySource === 'upstream').length;
    const total = (normalized || []).length;
    console.debug('[AI 模型拉取]', {
      模型数: total,
      带上游能力字段: withCaps,
      上游额外字段: [...keySet].sort(),
      结论: withCaps === 0
        ? '上游未提供上下文/输出规格，全部使用本地推荐值'
        : `其中 ${withCaps} 个模型使用了上游权威值`,
    });
  } catch { /* 诊断失败不影响主流程 */ }
}


// dsh 式快速配置:按当前协议请求 /models,结果填入弹框供勾选
export async function fetchAiModels() {  const btn = $('#btn-ai-fetch-models');
  const config = readAiDraft();
  if (!config.baseUrl) return toast('请先填写 Base URL', 'error');
  if (!config.apiKey && !config.useSavedApiKey) return toast('请先填写 API Key，再拉取模型列表', 'error');
  const draft = aiDraftState.draft;
  const endpoint = aiEndpointIdentity(config);
  const seq = ++aiDraftState.fetchSeq;
  const isCurrent = () => aiDraftState.draft === draft && seq === aiDraftState.fetchSeq && endpoint === aiEndpointIdentity(draftEndpoint());
  btn.__aiFetchSeq = seq;
  btn.disabled = true;
  btn.classList.add('is-loading');
  btn.setAttribute('aria-busy', 'true');
  btn.title = FETCH_BTN_TITLE_BUSY;
  try {
    const list = await api('ai:models', config);
    if (!isCurrent()) return;
    if (!list || !list.length) {
      toast('供应商未返回任何模型，可手动填写模型 ID', 'error');
      return;
    }
    state.aiModels = list.map(normModel).filter((m) => m.id);
    // 诊断:很多中转站的 /models 只回 id/owned_by,一个能力字段都没有。
    // 把"这次到底拿到了哪些字段"记下来,换供应商时能一眼看出要不要补别名,
    // 不用再手工 curl 探测。只在控制台可见,不进配置。
    logModelFetchDiagnostics(list, state.aiModels);
    // 把已启用但本次没拉到的模型并进候选:否则用户勾过的模型会从弹框里
    // 凭空消失,看起来像"被自动取消了"。
    for (const cur of state.aiSelected) {
      if (!state.aiModels.some((m) => m.id === cur.id)) state.aiModels.push(cur);
    }
    openModelPicker();
    toast(`获取到 ${list.length} 个模型，请勾选要启用的`, 'success');
  } catch (e) {
    if (isCurrent()) toast('拉取模型失败：' + e.message + '；可手动填写模型 ID', 'error');
  } finally {
    // 新端点的 fetch 不得被旧 fetch 的 finally 提前解锁。
    if (btn.__aiFetchSeq === seq) {
      btn.disabled = false;
      btn.classList.remove('is-loading');
      btn.removeAttribute('aria-busy');
      btn.title = FETCH_BTN_TITLE;
    }
  }
}


/* ---------------- 模型选择与能力配置 ---------------- */

function modelLabel(m) {
  return m.name && m.name !== m.id ? `${m.name}  ·  ${m.id}` : m.id;
}


/// created 可能是 unix 秒(OpenAI)或 RFC3339 串(Anthropic);解析不出来就不展示
function modelCreated(m) {
  const c = m.created;
  if (c == null || c === '') return '';
  let d = null;
  if (typeof c === 'number' || /^\d+$/.test(String(c))) {
    // 10 位是秒,13 位是毫秒
    const n = Number(c);
    d = new Date(String(c).length > 10 ? n : n * 1000);
  } else {
    d = new Date(String(c));
  }
  if (!d || Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}


/// 模型行的能力胶囊:上下文 / 输出 / 思考档 / 视觉 / 图像模型 / 本地推荐。
/// 拾取器与设置页共用同一份数据,避免两处各写一套格式化逻辑再次漂移。
///
/// 注意读 contextWindow 而不是 context:后者是上游原始值(常为 null),
/// 前者才是 normModel 规范化后的实际生效值 —— 之前读错这里,导致
/// 即使有值也显示不出来。
export function modelCapabilityBadges(m) {
  if (!m) return [];
  const badges = [];
  if (m.kind === 'image') {
    badges.push({ key: 'kind', text: '图像模型', title: '图像生成模型，不参与对话上下文' });
    return badges;
  }
  if (m.contextWindow > 0) {
    badges.push({
      key: 'ctx',
      text: `${formatTokenCount(m.contextWindow)} 上下文`,
      title: `上下文窗口 ${m.contextWindow.toLocaleString()} tokens`,
    });
  }
  if (m.maxOutput > 0) {
    badges.push({
      key: 'out',
      text: `${formatTokenCount(m.maxOutput)} 输出`,
      title: `最大输出 ${m.maxOutput.toLocaleString()} tokens`,
    });
  }
  const levels = (m.reasoning?.levels || []).filter((l) => l !== 'disabled');
  if (levels.length) {
    badges.push({
      key: 'reasoning',
      text: `${levels.length} 档思考`,
      title: `支持档位：${(m.reasoning.levels || []).join(' / ')}`,
    });
  }
  if (m.vision) badges.push({ key: 'vision', text: '视觉', title: '支持图片输入' });
  // 供应商没给能力字段时,这些数是本地按模型 ID 猜的,必须让用户看得见
  if (m.capabilitySource !== 'upstream') {
    badges.push({
      key: 'source',
      text: '本地推荐',
      title: '供应商的模型列表未提供上下文/输出规格，当前数值为本地推荐，可在编辑模型配置中修改',
    });
  }
  return badges;
}


function modelMeta(m) {
  const parts = [];
  if (m.ownedBy) parts.push(m.ownedBy);
  const c = modelCreated(m);
  if (c) parts.push(c);
  return parts.join(' · ');
}


// 弹框内的临时勾选态(点"确定"前不影响已保存设置)
let pickerChecked = new Set();

let pickerFocus = '';

let pickerFilter = '';

let pickerGlide = null;
function ensurePickerGlide(box = $('#model-picker-list')) {
  if (!box) return null;
  pickerGlide = bindGlideHighlight(box, {
    itemSelector: '.picker-item',
    activeSelector: '.picker-item.active',
    insetX: 4,
  });
  return pickerGlide;
}


function pickerMatches() {
  const kw = pickerFilter.trim().toLowerCase();
  if (!kw) return state.aiModels;
  return state.aiModels.filter((m) => {
    // 胶囊里的信息也要可搜:输入「1m」「384k」能按上下文/输出筛出模型,
    // 只看 id/name/ownedBy 时这些数字是搜不到的。
    const hay = [
      m.id, m.name, m.ownedBy,
      m.contextWindow ? formatTokenCount(m.contextWindow) : '',
      m.maxOutput ? formatTokenCount(m.maxOutput) : '',
      ...modelCapabilityBadges(m).map((b) => b.text),
    ].join(' ').toLowerCase();
    return hay.includes(kw);
  });
}


function renderModelPickerList() {
  const box = $('#model-picker-list');
  const list = pickerMatches();
  pickerGlide?.hide();
  box.innerHTML = '';
  if (!list.length) {
    const em = document.createElement('div');
    em.className = 'picker-empty';
    em.textContent = state.aiModels.length ? '没有匹配的模型' : '暂无模型,请先点击"拉取模型"';
    box.appendChild(em);
  } else {
    for (const m of list) {
      const on = pickerChecked.has(m.id);
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'picker-item' + (on ? ' active' : '');
      el.dataset.model = m.id;
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', on ? 'true' : 'false');
      // 建模为 checkbox:勾选=启用。整行可点,避免只点中小方块才生效。
      el.innerHTML = '<span class="picker-box" aria-hidden="true">✓</span>' +
        '<span class="picker-text"><span class="picker-name"></span>' +
        '<span class="picker-meta-row"><span class="picker-meta"></span>' +
        '<span class="picker-badges"></span></span></span>';
      el.querySelector('.picker-name').textContent = modelLabel(m);
      const meta = modelMeta(m);
      el.querySelector('.picker-meta').textContent = meta;
      el.querySelector('.picker-meta').classList.toggle('hidden', !meta);
      const badgeBox = el.querySelector('.picker-badges');
      for (const b of modelCapabilityBadges(m)) {
        const chip = document.createElement('span');
        chip.className = 'model-badge picker-badge';
        chip.dataset.kind = b.key;
        chip.textContent = b.text;
        chip.title = b.title;
        badgeBox.appendChild(chip);
      }
      el.addEventListener('click', () => {
        if (pickerChecked.has(m.id)) pickerChecked.delete(m.id);
        else pickerChecked.add(m.id);
        pickerFocus = m.id;
        renderModelPickerList();
        updateModelPickerCount();
      });
      box.appendChild(el);
    }
  }
  const act = box.querySelector(`.picker-item[data-model="${CSS.escape(pickerFocus)}"]`);
  if (act) {
    act.classList.add('focus');
    act.scrollIntoView({ block: 'nearest' });
  }
  const glide = ensurePickerGlide(box);
  if (!list.length) glide?.hide();
  else glide?.sync();
  updateModelPickerCount();
}


function updateModelPickerCount() {
  const shown = pickerMatches().length;
  const total = state.aiModels.length;
  $('#model-picker-count').textContent = pickerFilter.trim()
    ? `已选 ${pickerChecked.size} 个 · 显示 ${shown}/${total}`
    : `已选 ${pickerChecked.size} 个 / 共 ${total} 个`;
}


/// 上下键移动焦点 + 空格/回车切换勾选,与多选列表的常规手感一致
export function movePickerSelection(delta) {
  const list = pickerMatches();
  if (!list.length) return;
  const i = list.findIndex((m) => m.id === pickerFocus);
  const next = i < 0 ? 0 : Math.min(list.length - 1, Math.max(0, i + delta));
  pickerFocus = list[next].id;
  renderModelPickerList();
}


/// 空格/回车:切换当前焦点的勾选态(不关闭弹框 —— 多选场景要能连续勾)
export function togglePickerFocus() {
  if (!pickerFocus) return;
  if (pickerChecked.has(pickerFocus)) pickerChecked.delete(pickerFocus);
  else pickerChecked.add(pickerFocus);
  renderModelPickerList();
}


export function pickerSelectAll(on) {
  // 只作用于"当前搜索结果",这样"搜索后全选"能当作批量勾选的快捷方式
  for (const m of pickerMatches()) {
    if (on) pickerChecked.add(m.id);
    else pickerChecked.delete(m.id);
  }
  renderModelPickerList();
}


export function openModelPicker() {
  pickerChecked = new Set(state.aiSelected.map((m) => m.id));
  pickerFocus = state.aiSelected[0] ? state.aiSelected[0].id : (state.aiModels[0] || {}).id || '';
  pickerFilter = '';
  $('#model-picker-search').value = '';
  renderModelPickerList();
  openModal('#modal-model-picker');
  ensurePickerGlide($('#model-picker-list'))?.sync({ instant: true });
  $('#model-picker-search').focus();
}


export function closeModelPicker() {
  closeModal('#modal-model-picker');
}


/// 确定:勾选结果写回设置表单并立即反映到"模型"一栏(仍需点"保存"落盘)。
/// 默认模型由 applySelectedModels 维护:此前为空时第一个勾选自动成为默认。
export function confirmModelPicker() {
  applySelectedModels(state.aiModels.filter((m) => pickerChecked.has(m.id)));
  closeModelPicker();
}


export function filterModelPicker(kw) {
  pickerFilter = kw || '';
  renderModelPickerList();
}


/// 用勾选结果更新"已启用模型"集合与默认模型。
/// 默认模型若被取消勾选/移除,自动落到剩下的第一个 —— 否则保存后会留下
/// 一个列表上已看不见、却仍作为默认被请求使用的模型(不变量:列表非空则
/// 默认必存在)。
export function applySelectedModels(list) {
  state.aiSelected = list.map(normModel).filter((m) => m.id);
  const ids = state.aiSelected.map((m) => m.id);
  if (!ids.includes($('#ai-model').value)) {
    $('#ai-model').value = ids[0] || '';
  }
  renderModelChips();
}


/// "模型"一栏:chip 列表 + 框内输入。点 chip = 设为默认模型(新会话/后续
/// 请求的默认值,会话内仍可在 AI 边栏随时切换);chip 右侧 ✕ = 从启用列表
/// 移除(默认模型被移除时自动落到剩下的第一个);框尾输入模型 ID 回车即
/// 添加(addManualAiModel)。chip 只渲染进 #ai-model-chips-list —— 输入框
/// 是 #ai-model-chips 的常驻兄弟节点,不能被 innerHTML 重置一起清掉。
export function renderModelChips() {
  const list = $('#ai-model-chips-list') || $('#ai-model-chips');
  list.innerHTML = '';
  if (!state.aiSelected.length) return;
  const active = $('#ai-model').value;
  for (const m of state.aiSelected) {
    const chip = document.createElement('span');
    chip.className = 'model-chip' + (m.id === active ? ' active' : '');
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    chip.title = m.id === active ? `默认模型 · ${m.id}` : `设为默认模型：${m.id}`;
    const name = document.createElement('span');
    name.className = 'model-chip-name';
    name.textContent = m.name || m.id;
    chip.appendChild(name);
    if (m.id === active) {
      const badge = document.createElement('span');
      badge.className = 'model-chip-default';
      badge.textContent = '默认';
      chip.appendChild(badge);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'model-chip-del';
    del.title = `移除 ${m.id}（不再启用）`;
    del.setAttribute('aria-label', `移除模型 ${m.id}`);
    del.innerHTML = icon('x');
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      applySelectedModels(state.aiSelected.filter((x) => x.id !== m.id));
    });
    chip.appendChild(del);
    const setDefault = () => {
      $('#ai-model').value = m.id;
      renderModelChips();
      aiBridge.renderModelSwitch();
    };
    chip.addEventListener('click', setDefault);
    chip.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.isComposing) { e.preventDefault(); setDefault(); }
    });
    list.appendChild(chip);
  }
  renderModelTable();
}


export function renderModelTable() {
  const table = $('#ai-model-table');
  const empty = $('#ai-model-table-empty');
  if (!table) return;
  table.innerHTML = '';
  if (!state.aiSelected.length) {
    if (empty) empty.classList.remove('hidden');
    return;
  }
  if (empty) empty.classList.add('hidden');
  const active = $('#ai-model').value;

  for (const m of state.aiSelected) {
    const row = document.createElement('div');
    const isDefault = m.id === active;
    row.className = 'model-table-row' + (isDefault ? ' is-default' : '');
    row.dataset.modelId = m.id;

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'ai-default-model-radio';
    radio.className = 'model-row-radio';
    radio.checked = isDefault;
    radio.title = isDefault ? '当前默认模型' : '点击设为默认模型';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'model-row-title-wrap';
    const nameEl = document.createElement('span');
    nameEl.className = 'model-row-name';
    nameEl.textContent = m.name || m.id;
    nameEl.title = `${m.name || m.id} (${m.id})`;
    titleWrap.appendChild(nameEl);

    if (isDefault) {
      const defBadge = document.createElement('span');
      defBadge.className = 'model-badge badge-default';
      defBadge.textContent = '默认';
      titleWrap.appendChild(defBadge);
    }

    const ctx = m.contextWindow || m.context;
    if (ctx) {
      const ctxBadge = document.createElement('span');
      ctxBadge.className = 'model-badge badge-ctx';
      // 走统一的 formatTokenCount:1000000 显示 1M 而不是「1000K」
      ctxBadge.textContent = formatTokenCount(ctx);
      // 标明来源:上游权威值 vs 本地按模型 ID 推导的推荐值。
      // 后者可能与供应商实际规格不一致,用户可点「拉取模型」刷新为上游值。
      const fromUpstream = m.capabilitySource === 'upstream';
      ctxBadge.title = `上下文窗口: ${ctx.toLocaleString()} Tokens（${fromUpstream ? '来自供应商' : '本地推荐，可点「拉取模型」获取准确值'}）`;
      if (!fromUpstream) ctxBadge.dataset.source = 'inferred';
      titleWrap.appendChild(ctxBadge);
    }

    if (m.vision) {
      const visBadge = document.createElement('span');
      visBadge.className = 'model-badge badge-vision';
      visBadge.textContent = '视觉';
      titleWrap.appendChild(visBadge);
    }

    const reasoningLevels = m.reasoning?.levels || [];
    const validLevels = reasoningLevels.filter((lvl) => lvl !== 'disabled');
    if (validLevels.length > 0) {
      const rBadge = document.createElement('span');
      rBadge.className = 'model-badge badge-reasoning';
      rBadge.textContent = `${validLevels.length}档思考`;
      rBadge.title = `支持档位: ${reasoningLevels.join(', ')}`;
      titleWrap.appendChild(rBadge);
    }

    const setDefault = () => {
      $('#ai-model').value = m.id;
      renderModelChips();
      aiBridge.renderModelSwitch();
    };
    radio.addEventListener('change', setDefault);
    titleWrap.addEventListener('click', setDefault);

    const actions = document.createElement('div');
    actions.className = 'model-row-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'model-row-btn edit';
    editBtn.title = '编辑能力配置（上下文/最大输出/推理等级）';
    editBtn.innerHTML = icon('pencil', { size: 14 });
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openModelConfigModal(m.id);
    });
    actions.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'model-row-btn del';
    delBtn.title = `移除 ${m.id}`;
    delBtn.innerHTML = icon('trash', { size: 14 });
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      applySelectedModels(state.aiSelected.filter((x) => x.id !== m.id));
    });
    actions.appendChild(delBtn);

    row.appendChild(radio);
    row.appendChild(titleWrap);
    row.appendChild(actions);
    table.appendChild(row);
  }
}
