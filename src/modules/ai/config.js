import { aiBridge } from './bridge.js';
import * as core from '../core.js';
const { $, api, state, toast } = core;
const isModalSurfaceOpen = (el) => (typeof core.isSurfaceOpen === 'function'
  ? core.isSurfaceOpen(el)
  : !!el && el.isConnected !== false && !el.hidden && !el._closing && !el.classList?.contains('hidden') && !el.classList?.contains('is-closing'));
import { icon } from '../../shared/icons.js';
import { normModel } from '../../shared/ai-context-reasoning.js';
import { normalizeMaxThreads } from '../../shared/ai-thread-store.js';

export const MASKED_SECRET = '••••••••';

export function secretMask(len = 8) {
  return '•'.repeat(Math.max(1, len || 8));
}

let aiKeySecretState = {
  has: false,
  len: 0,
  mask: '',
  plain: null,
  revealed: false,
  endpoint: '',
  revealSeq: 0,
  inputVer: 0,
};


export const AI_HISTORY_LIMIT = 20;
// 会话数量上限不再是写死的常量：由 settings.ai.maxThreads 决定（默认 100，钳制 20..=500）。
// Rust 侧 `ai_threads::clamp_max_threads` 是同一口径，两边算出的上限必须一致。

export function aiMaxThreads() {
  return normalizeMaxThreads(state.settings?.ai?.maxThreads);
}

// 消息区 DOM 上限:超出的旧气泡直接移除,避免长会话下无界增长。
export const AI_DOM_LIMIT = 200;

// 请求空闲超时:后端按「多久没收到任何数据」计时(等响应头 / 等每个流分片各自独立),
// 用户可配(秒)。前端看门狗只做兜底 —— 正常路径后端先报错,它带原始错误;
// 这里多留 15 秒宽限,避免两套计时抢答、文案口径打架。
export const AI_TIMEOUT_DEFAULT_SEC = 180;

export const AI_TIMEOUT_MIN_SEC = 30;

export const AI_TIMEOUT_MAX_SEC = 900;

export const AI_IDLE_GRACE_MS = 15_000;

// 等待提示的静默阈值:短请求不显示计时,避免文案每秒跳动
export const AI_PENDING_HINT_AFTER_SEC = 10;


/// 当前生效的空闲超时(秒)。只读已保存配置 —— 设置表单是草稿,改完不保存不生效。
export function aiTimeoutSec() {
  const raw = Number((((state.settings || {}).ai) || {}).requestTimeoutSec);
  if (!Number.isFinite(raw) || raw <= 0) return AI_TIMEOUT_DEFAULT_SEC;
  return Math.min(AI_TIMEOUT_MAX_SEC, Math.max(AI_TIMEOUT_MIN_SEC, Math.round(raw)));
}


export function aiIdleTimeoutMs() {
  return aiTimeoutSec() * 1000 + AI_IDLE_GRACE_MS;
}

export const aiDraftState = { draft: null, fetchSeq: 0 };


export function aiEndpointIdentity(ai = {}) {
  return `${ai.protocol || 'openai'}\n${String(ai.baseUrl || '').trim().replace(/\/+$/, '')}`;
}


export function savedAi() { return (state.settings && state.settings.ai) || {}; }

/// 当前生效模型 id:供 __nbTest 钩子等外部观测(原 #ai-model-switch.value 语义)
export function savedAiModelId() { return savedAi().model || ''; }


export function savedModels() {
  const s = savedAi();
  const models = Array.isArray(s.models) ? s.models.map(normModel).filter((m) => m.id) : [];
  if (s.model && !models.some((m) => m.id === s.model)) models.push(normModel(s.model));
  return models;
}


/// 当前会话生效的模型配置(上下文窗口/最大输出/推理档位都从这里读)。
/// 找不到配置时按模型 id 现推一份,避免窗口为空导致裁剪与压缩整条链路失效。
export function activeModelFor() {
  const id = savedAi().model || '';
  if (!id) return null;
  return savedModels().find((m) => m.id === id) || normModel(id);
}


export function draftEndpoint() {
  return { protocol: $('#ai-protocol').value, baseUrl: $('#ai-baseurl').value.trim() };
}


export const FETCH_BTN_TITLE = '拉取模型列表';

export const FETCH_BTN_TITLE_BUSY = '正在拉取模型列表…';


export function resetModelFetchButton() {
  const btn = $('#btn-ai-fetch-models');
  if (!btn) return;
  btn.__aiFetchSeq = 0;
  btn.disabled = false;
  btn.title = FETCH_BTN_TITLE;
  // 在途请求被换端点/关弹窗打断后,旧请求的 finally 因 seq 不匹配不再清理,
  // 这里必须把执行态一起复位,否则图标会永久卡在旋转态。
  btn.classList.remove('is-loading');
  btn.removeAttribute('aria-busy');
}


export function onAiEndpointChange() {
  const endpoint = aiEndpointIdentity(draftEndpoint());
  if (!aiDraftState.draft) aiDraftState.draft = { endpoint };
  if (aiDraftState.draft.endpoint !== endpoint) {
    // 即使用户已输入新密钥,换端点后也不能悄悄把它发送给另一家。
    $('#ai-apikey').value = '';
    $('#ai-apikey').type = 'password';
    aiDraftState.draft.endpoint = endpoint;
    state.aiModels = [];
    aiDraftState.fetchSeq++;
    resetModelFetchButton();
    aiBridge.closeModelPicker();
  }
  const same = endpoint === aiEndpointIdentity(savedAi());
  const usableSavedKey = same && savedAi().apiKeySet;
  const keyInput = $('#ai-apikey');
  const revealBtn = $('#btn-reveal-ai-apikey');
  const nextSeq = aiKeySecretState.revealSeq + 1;
  const nextVer = aiKeySecretState.inputVer + 1;
  const wasSavedPlain = aiKeySecretState.plain !== null && keyInput.value === aiKeySecretState.plain;
  if (usableSavedKey) {
    const len = savedAi().apiKeyLen || 8;
    const mask = secretMask(len);
    const sameEndpoint = aiKeySecretState.endpoint === endpoint;
    aiKeySecretState = {
      has: true,
      len,
      mask,
      plain: sameEndpoint ? aiKeySecretState.plain : null,
      revealed: sameEndpoint ? aiKeySecretState.revealed : false,
      endpoint,
      revealSeq: nextSeq,
      inputVer: nextVer,
    };
    if (!keyInput.value || keyInput.value === MASKED_SECRET || keyInput.value === mask || (!sameEndpoint && wasSavedPlain)) {
      keyInput.value = mask;
      keyInput.type = 'password';
    }
    keyInput.placeholder = '密钥';
    if (revealBtn) {
      revealBtn.classList.remove('hidden');
      revealBtn.title = aiKeySecretState.revealed ? '隐藏密钥' : '显示密钥';
      revealBtn.innerHTML = icon(aiKeySecretState.revealed ? 'eye' : 'eyeOff');
    }
  } else {
    if (!keyInput.value || keyInput.value === MASKED_SECRET || keyInput.value === aiKeySecretState.mask || wasSavedPlain) {
      keyInput.value = '';
      keyInput.type = 'password';
    }
    aiKeySecretState = {
      has: false,
      len: 0,
      mask: '',
      plain: null,
      revealed: false,
      endpoint,
      revealSeq: nextSeq,
      inputVer: nextVer,
    };
    keyInput.placeholder = '新端点需填写密钥（本地服务可留空）';
    if (revealBtn) {
      revealBtn.classList.toggle('hidden', !keyInput.value);
      revealBtn.title = '显示密钥';
      revealBtn.innerHTML = icon('eyeOff');
    }
  }
  const status = $('#ai-key-status');
  if (status) status.textContent = '';
}


/// 关闭/重开 AI 设置窗口时立刻作废任何在途 `ai:revealApiKey` 响应并清除缓存明文。
export function invalidateAiApiKeyReveal() {
  aiKeySecretState.revealSeq += 1;
  aiKeySecretState.inputVer += 1;
  aiKeySecretState.revealed = false;
  aiKeySecretState.plain = null;
  const input = $('#ai-apikey');
  const btn = $('#btn-reveal-ai-apikey');
  if (input && input.type === 'text') input.type = 'password';
  if (btn) {
    btn.title = '显示密钥';
    btn.innerHTML = icon('eyeOff');
  }
}

export async function toggleAiApiKeyVisibility() {
  const input = $('#ai-apikey');
  const btn = $('#btn-reveal-ai-apikey');
  if (!input || !btn) return;
  if (!aiKeySecretState.revealed) {
    if (aiKeySecretState.has && aiKeySecretState.plain === null && (input.value === aiKeySecretState.mask || input.value === MASKED_SECRET)) {
      const seq = ++aiKeySecretState.revealSeq;
      const ver = aiKeySecretState.inputVer;
      const ep = aiKeySecretState.endpoint;
      try {
        const res = await api('ai:revealApiKey');
        const modal = typeof input.closest === 'function' ? input.closest('.modal') : null;
        if (
          seq !== aiKeySecretState.revealSeq
          || ver !== aiKeySecretState.inputVer
          || ep !== aiKeySecretState.endpoint
          || input.isConnected === false
          || (modal && !isModalSurfaceOpen(modal))
        ) {
          return;
        }
        aiKeySecretState.plain = res?.apiKey || '';
        aiKeySecretState.len = aiKeySecretState.plain.length;
        aiKeySecretState.mask = secretMask(aiKeySecretState.len);
        input.value = aiKeySecretState.plain;
      } catch (e) {
        if (seq === aiKeySecretState.revealSeq) {
          toast('获取 API Key 明文失败：' + e.message, 'error');
        }
        return;
      }
    }
    input.type = 'text';
    aiKeySecretState.revealed = true;
    btn.title = '隐藏密钥';
    btn.innerHTML = icon('eye');
  } else {
    aiKeySecretState.revealSeq += 1;
    input.type = 'password';
    aiKeySecretState.revealed = false;
    btn.title = '显示密钥';
    btn.innerHTML = icon('eyeOff');
  }
}


export function onAiApiKeyInput() {
  const input = $('#ai-apikey');
  const btn = $('#btn-reveal-ai-apikey');
  if (!input || !btn) return;
  aiKeySecretState.inputVer += 1;
  aiKeySecretState.revealSeq += 1;
  const val = input.value;
  btn.classList.toggle('hidden', val.length === 0);
  if (val.length === 0) {
    aiKeySecretState.revealed = false;
    if (input.type === 'text') {
      input.type = 'password';
      btn.title = '显示密钥';
      btn.innerHTML = icon('eyeOff');
    }
  }
}


export function readAiDraft() {
  // 除入口事件外再校验一次,避免脚本或预设更改绕过 input/change 事件。
  onAiEndpointChange();
  const rawKey = $('#ai-apikey').value.trim();
  const same = aiDraftState.draft.endpoint === aiEndpointIdentity(savedAi());
  const hadSavedKey = same && savedAi().apiKeySet;
  let clearApiKey = false;
  let apiKey = '';
  let useSavedApiKey = false;

  const isMask = rawKey === aiKeySecretState.mask || rawKey === MASKED_SECRET;
  const isPlain = aiKeySecretState.plain !== null && rawKey === aiKeySecretState.plain;

  if (hadSavedKey && rawKey === '') {
    clearApiKey = true;
  } else if (rawKey !== '' && !isMask && !isPlain) {
    apiKey = rawKey;
  } else if ((isMask || isPlain) && hadSavedKey) {
    useSavedApiKey = true;
  }

  return {
    ...draftEndpoint(), model: $('#ai-model').value.trim(),
    apiKey,
    useSavedApiKey,
    clearApiKey,
  };
}
