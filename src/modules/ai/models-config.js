import { savedAi } from './config.js';
import { aiBridge } from './bridge.js';
import { $, closeModal, openModal, state, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { builtinReasoningLabel, commitReasoningLabels, ensureLevelMapping, inferModelDefaults, normModel, reasoningLevelLabel } from '../../shared/ai-context-reasoning.js';


let editingModelId = null;

let editingReasoningLevels = [];

// 档位显示名的编辑草稿:key → 用户输入。只在点「保存」时由
// commitReasoningLabels() 收成 labels 落盘;取消/Esc/关闭一律丢弃。
let editingReasoningLabels = {};

// 本次弹窗里**手动新增**的档位 key。保存时只给这些 key 补默认映射:
// 新增那一刻若映射框还是非法 JSON 就不猜(保留草稿),用户修好 JSON 再保存
// 必须补上,否则会留下「选得中但不发推理参数」的档位;旧档位不在此集合里,
// 不会被顺带改。取消/关闭时清空。
let editingReasoningAdded = new Set();


export function openModelConfigModal(modelId) {
  const m = state.aiSelected.find((x) => x.id === modelId);
  if (!m) return;
  editingModelId = modelId;
  $('#cfg-auto').checked = m.autoConfig !== false;
  $('#cfg-model-id').value = m.id;
  $('#cfg-model-name').value = m.name || m.id;
  $('#cfg-context-window').value = m.contextWindow || m.context || 128000;
  $('#cfg-max-output').value = m.maxOutput || 8192;

  editingReasoningLevels = [...(m.reasoning?.levels || ['disabled'])];
  editingReasoningLabels = { ...(m.reasoning?.labels || {}) };
  editingReasoningAdded = new Set();
  renderEditingReasoningLevels();
  updateDefaultReasoningSelect(m.reasoning?.default || 'disabled');

  $('#cfg-reasoning-mapping').value = JSON.stringify(m.reasoning?.mapping || {}, null, 2);
  $('#cfg-mapping-error').textContent = '';
  renderConfigSourceNote(m);

  openModal('#modal-model-config');
}


/// 在弹窗顶部说明当前能力值的来源。上游 /models 给过就是权威值;
/// 只拿到模型 ID(手填、或供应商不返回能力字段)时是本地推荐,可能与实际规格不符。
function renderConfigSourceNote(model) {
  const note = $('#cfg-source-note');
  if (!note) return;
  const source = model?.capabilitySource || 'inferred';
  note.dataset.source = source;
  if (source === 'upstream') {
    note.textContent = '能力值来自供应商的模型列表';
  } else if (source === 'manual') {
    note.textContent = '当前为手动配置；重新「拉取模型」可用供应商值覆盖';
  } else {
    note.textContent = '供应商未提供上下文规格，当前为本地推荐值；可关闭本弹窗后点「拉取模型」获取准确值';
  }
}


/// 丢弃弹窗里未保存的草稿。取消 / X / Esc / 点遮罩 都必须走这里:
/// 关闭不是保存,重开时显示名要回到已提交的值。
export function discardModelConfigDraft() {
  editingModelId = null;
  editingReasoningLevels = [];
  editingReasoningLabels = {};
  editingReasoningAdded = new Set();
}


export function closeModelConfigModal() {
  closeModal('#modal-model-config');
  discardModelConfigDraft();
}


/// 推理等级编辑区:每档一行「只读等宽 key + 可编辑显示名 + 移除」。
/// 左侧永远是内部 key(它决定 option.value / mapping / 请求参数),右侧才是显示名 ——
/// 以前只有一颗裸 key chip,用户没有任何地方填中文名。
function renderEditingReasoningLevels() {
  const container = $('#cfg-reasoning-chips');
  if (!container) return;
  container.replaceChildren();
  if (!editingReasoningLevels.length) {
    const empty = document.createElement('p');
    empty.className = 'reasoning-levels-empty';
    empty.textContent = '暂无推理档位';
    container.appendChild(empty);
    return;
  }

  const head = document.createElement('div');
  head.className = 'reasoning-level-head';
  for (const text of ['参数值', '显示名', '']) {
    const cell = document.createElement('span');
    cell.textContent = text;
    head.appendChild(cell);
  }
  container.appendChild(head);

  for (const key of editingReasoningLevels) {
    const row = document.createElement('div');
    row.className = 'reasoning-level-row';

    const code = document.createElement('code');
    code.className = 'reasoning-level-key';
    code.dataset.key = key;
    code.textContent = key;
    code.title = key;
    row.appendChild(code);

    const input = document.createElement('input');
    input.className = 'inp reasoning-label-input';
    input.type = 'text';
    input.autocomplete = 'off';
    input.maxLength = 120;
    input.dataset.key = key;
    input.setAttribute('aria-label', `${key} 的显示名`);
    // 占位符就是「留空时实际显示的名字」:内置中文名或原始 key
    input.placeholder = builtinReasoningLabel(key) || key;
    input.value = editingReasoningLabels[key] || '';
    input.title = input.value || input.placeholder;
    input.addEventListener('input', () => {
      // 只改内存草稿;提交发生在 saveModelConfigModal()
      const text = input.value.trim();
      if (text) editingReasoningLabels[key] = input.value;
      else delete editingReasoningLabels[key];
      input.title = input.value || input.placeholder;
      updateDefaultReasoningSelect();
    });
    row.appendChild(input);

    if (key !== 'disabled') {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'reasoning-level-del';
      del.title = `移除档位 ${key}`;
      del.setAttribute('aria-label', `移除档位 ${key}`);
      // icon() 只返回注册表里的静态 SVG,不掺用户文本
      del.innerHTML = icon('x', { size: 12 });
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        editingReasoningLevels = editingReasoningLevels.filter((x) => x !== key);
        delete editingReasoningLabels[key];
        editingReasoningAdded.delete(key);
        renderEditingReasoningLevels();
        updateDefaultReasoningSelect();
      });
      row.appendChild(del);
    }
    container.appendChild(row);
  }
}


function updateDefaultReasoningSelect(selectedVal) {
  const sel = $('#cfg-reasoning-default');
  if (!sel) return;
  const current = selectedVal || sel.value;
  sel.replaceChildren();
  for (const lvl of editingReasoningLevels) {
    const opt = document.createElement('option');
    // value 永远是内部 key:默认档位在下拉里换了名字,存下去的仍必须是 key
    opt.value = lvl;
    opt.textContent = reasoningLevelLabel(lvl, editingReasoningLabels);
    sel.appendChild(opt);
  }
  if (editingReasoningLevels.includes(current)) {
    sel.value = current;
  } else {
    sel.value = editingReasoningLevels[0] || 'disabled';
  }
}


/// 当前正在配置的模型属于哪个参数族:Claude 家族走 thinking 预算,其余走 reasoning_effort。
/// 端点协议说明「怎么发」,模型 ID 说明「发给谁」—— 两边都看一眼(中转站的协议与模型族可能不同名)。
function editingReasoningProtocol() {
  // 设置页草稿优先:用户可能刚把协议下拉切到 anthropic 还没点保存,
  // 此刻弹窗补的映射必须按「即将保存的协议」走,否则会落成 reasoning_effort。
  const protocol = String($('#ai-protocol')?.value || savedAi().protocol || '');
  const modelId = String(editingModelId || '');
  if (/anthropic|claude/i.test(protocol) || /claude/i.test(modelId)) return 'anthropic';
  return protocol || 'openai';
}


/// 手动新增的档位若没有请求映射,选中它等于「什么也没发生」——
/// 按当前模型族补一条默认映射(Anthropic: thinking 预算;其余: reasoning_effort);
/// 已有映射(用户手写)原样保留。
/// JSON 此刻还不合法时不猜:留给保存校验报错,不擅自覆盖用户的草稿。
function ensureEditingLevelMapping(key) {
  const area = $('#cfg-reasoning-mapping');
  if (!area) return;
  const raw = String(area.value || '').trim();
  let parsed = {};
  if (raw) {
    try {
      parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    } catch {
      return;
    }
  }
  area.value = JSON.stringify(ensureLevelMapping(parsed, key, editingReasoningProtocol()), null, 2);
}


export function addEditingReasoningLevel(level) {
  const name = String(level || $('#cfg-reasoning-input')?.value || '').trim().toLowerCase();
  if (!name) return;
  if (!editingReasoningLevels.includes(name)) {
    editingReasoningLevels.push(name);
    // 记下「本次新增」:映射框此刻非法 JSON 时不猜,但保存时必须补映射
    editingReasoningAdded.add(name);
    ensureEditingLevelMapping(name);
    renderEditingReasoningLevels();
    updateDefaultReasoningSelect();
  }
  const input = $('#cfg-reasoning-input');
  if (input) input.value = '';
}


export function saveModelConfigModal() {
  if (!editingModelId) return;
  const mappingStr = $('#cfg-reasoning-mapping')?.value.trim();
  let mapping = {};
  if (mappingStr) {
    try {
      mapping = JSON.parse(mappingStr);
      if (typeof mapping !== 'object' || mapping === null || Array.isArray(mapping)) {
        throw new Error('映射必须是一个 JSON 对象');
      }
    } catch (e) {
      $('#cfg-mapping-error').textContent = 'JSON 格式错误：' + e.message;
      return;
    }
  }
  // 最后一道关:本次手动新增的档位若还没有映射(新增那一刻 JSON 非法而跳过),
  // 在 JSON 已经合法后补齐。已有条目(含用户手写的值)原样保留,
  // 旧档位不在此集合内,不会被顺带改动。
  const beforeMapping = JSON.stringify(mapping);
  for (const key of editingReasoningAdded) {
    if (!editingReasoningLevels.includes(key)) continue;
    mapping = ensureLevelMapping(mapping, key, editingReasoningProtocol());
  }
  if (JSON.stringify(mapping) !== beforeMapping) {
    // 把补好的映射写回输入框:保存后重开弹窗看到的必须就是真正落盘的那份
    $('#cfg-reasoning-mapping').value = JSON.stringify(mapping, null, 2);
  }

  const target = state.aiSelected.find((x) => x.id === editingModelId);
  if (target) {
    target.autoConfig = $('#cfg-auto').checked;
    target.name = $('#cfg-model-name').value.trim() || target.id;
    target.contextWindow = Number($('#cfg-context-window').value) || 128000;
    target.maxOutput = Number($('#cfg-max-output').value) || 8192;
    target.reasoning = {
      levels: editingReasoningLevels,
      default: $('#cfg-reasoning-default').value || 'disabled',
      mapping,
      // 只有这里才把草稿提交成 labels:取消/关闭的草稿不会走到这一步
      labels: commitReasoningLabels(editingReasoningLevels, editingReasoningLabels),
    };
    // 用户亲手改过就不再是"上游权威值":标记为手动,避免界面继续声称来自供应商。
    // 之后重新「拉取模型」会用上游值覆盖(见 fetchAiModels)。
    target.capabilitySource = 'manual';
    const inAll = state.aiModels.find((x) => x.id === editingModelId);
    if (inAll) Object.assign(inAll, target);
  }

  closeModelConfigModal();
  aiBridge.renderModelChips();
  aiBridge.renderModelSwitch();
  toast('模型配置已更新', 'success');
}


/// 「恢复默认推荐」:先回到上游给的能力值(若有),再退回按 ID 推导的默认。
/// 之前直接传 null,把拉取到的 1M 上下文 / 384K 输出抹成了通用的 128000。
export function resetModelConfigModal() {
  if (!editingModelId) return;
  const upstream = state.aiModels.find((x) => x.id === editingModelId) || null;
  const inferred = inferModelDefaults(editingModelId, upstream?.context ?? null, !!upstream?.vision);
  $('#cfg-auto').checked = true;
  $('#cfg-model-name').value = upstream?.name || editingModelId;
  $('#cfg-context-window').value = upstream?.context || inferred.contextWindow;
  $('#cfg-max-output').value = upstream?.maxOutput || inferred.maxOutput;
  // 上游声明了推理档位就以它为准,否则用按 ID 推导的
  const levels = upstream?.effortLevels?.length ? upstream.effortLevels.slice() : inferred.reasoning.levels;
  const defLevel = upstream?.effortLevels?.length
    ? (upstream.effortDefault && upstream.effortLevels.includes(upstream.effortDefault) ? upstream.effortDefault : levels[0])
    : inferred.reasoning.default;
  editingReasoningLevels = levels;
  // 档位整体换成了推荐值:本次手动新增清单随之作废
  editingReasoningAdded = new Set();
  // 「恢复默认推荐」= 回到没有自定义显示名的状态,让内置中文名/原始 key 重新生效
  editingReasoningLabels = {};
  renderEditingReasoningLevels();
  updateDefaultReasoningSelect(defLevel);
  $('#cfg-reasoning-mapping').value = JSON.stringify(inferred.reasoning.mapping || {}, null, 2);
  $('#cfg-mapping-error').textContent = '';
  renderConfigSourceNote(upstream ? normModel(upstream) : null);
}
