import { detectSecretsViaIpc, showAiSecretWarn } from './compact-guard.js';
import { AI_TIMEOUT_DEFAULT_SEC, AI_TIMEOUT_MAX_SEC, AI_TIMEOUT_MIN_SEC, aiDraftState, aiEndpointIdentity, aiTimeoutSec, draftEndpoint, invalidateAiApiKeyReveal, onAiApiKeyInput, onAiEndpointChange, readAiDraft, resetModelFetchButton, savedAi, savedModels } from './config.js';
import { aiSend } from './send.js';
import { aiBridge } from './bridge.js';
import { $, api, closeModal, openModal, state, toast } from '../core.js';
import { mergeSettingsPreservingSnippets } from '../../shared/settings-merge.js';
import { setFoldOpen } from '../core/motion.js';
import { classifyAiCredential } from '../../shared/credential-paste.js';
import { stripTerminalNoise } from '../../shared/term-text.js';
import { AI_PRESETS } from '../../shared/ai-presets.js';
import { defaultExecModeOf, normalizeExecMode } from '../../shared/ai-target-state.js';
import { normModel } from '../../shared/ai-context-reasoning.js';


const boundAiPasteInputs = new WeakSet();
let aiPasteApplying = false;

function setAiPasteNote(text) {
  const box = $('#ai-paste-note');
  if (!box) return;
  const p = box.querySelector('.nb-paste-note-text');
  if (p) p.textContent = text || '';
  setFoldOpen(box, !!text);
}

export function bindAiCredentialPaste() {
  const pairs = [
    ['baseUrl', $('#ai-baseurl')],
    ['apiKey', $('#ai-apikey')],
  ];
  for (const [field, el] of pairs) {
    if (!el || boundAiPasteInputs.has(el)) continue;
    boundAiPasteInputs.add(el);
    el.addEventListener('input', () => { if (!aiPasteApplying) setAiPasteNote(''); });
    el.addEventListener('paste', (e) => {
      const raw = e.clipboardData?.getData?.('text/plain') || e.clipboardData?.getData?.('text') || '';
      const res = classifyAiCredential(raw, field);
      if (!res) return;
      e.preventDefault?.();
      const urlEl = $('#ai-baseurl');
      const keyEl = $('#ai-apikey');
      aiPasteApplying = true;
      try {
        if (res.pair) {
          if (urlEl) {
            urlEl.value = res.pair.baseUrl;
            onAiEndpointChange();
            urlEl.dispatchEvent?.(new Event('input', { bubbles: true }));
          }
          if (keyEl) {
            keyEl.value = res.pair.apiKey;
            onAiApiKeyInput();
            keyEl.dispatchEvent?.(new Event('input', { bubbles: true }));
            keyEl.focus?.({ preventScroll: true });
          }
        } else if (res.target === 'baseUrl' && urlEl) {
          urlEl.value = res.cleaned;
          onAiEndpointChange();
          urlEl.dispatchEvent?.(new Event('input', { bubbles: true }));
          urlEl.focus?.({ preventScroll: true });
        } else if (res.target === 'apiKey' && keyEl) {
          keyEl.value = res.cleaned;
          onAiApiKeyInput();
          keyEl.dispatchEvent?.(new Event('input', { bubbles: true }));
          keyEl.focus?.({ preventScroll: true });
        }
      } finally {
        aiPasteApplying = false;
      }
      setAiPasteNote(res.note);
    });
  }
}

export function closeAiSettings() {
  aiDraftState.draft = null;
  aiDraftState.fetchSeq++;
  resetModelFetchButton();
  invalidateAiApiKeyReveal();
  state.aiModels = savedModels();
  $('#ai-apikey').value = '';
  setAiPasteNote('');
  aiBridge.closeModelPicker();
  closeModal('#modal-settings');
  syncSelectedModelsFromSettings();
}


/// 把 settings 里的已启用模型读进内存。boot 与保存设置后共用。
///
/// 这里刻意不做网络拉取:启用清单是用户勾选的结果,存在本地;
/// 若在启动时拉 /models 来"重建"它,网络一抖动就会把用户的勾选清空。
/// 拉取只发生在用户显式点击"拉取模型"时。
export function syncSelectedModelsFromSettings() {
  if (!aiDraftState.draft) {
    state.aiSelected = savedModels();
    $('#ai-model').value = savedAi().model || (state.aiSelected[0] || {}).id || '';
    aiBridge.renderModelChips();
  }
  aiBridge.renderModelSwitch();
}


// 兼容旧调用点(boot / 保存后);语义已从"联网刷新候选"变为"同步本地启用清单"
export async function refreshAiModels() {
  syncSelectedModelsFromSettings();
}

// 终端原始字节流里的 ANSI/OSC 控制序列(括号粘贴 \x1b[?2004h、OSC 标题
// \x1b]0;...\x07、光标/颜色等)对 AI 是纯噪声,拼进诊断 prompt 会显示为乱码。
// 实现与命令历史共用(shared/term-text.js),这里再导出保持原调用点。


/// 返回是否已发出诊断请求;调用方据此切到右侧工具栏的 AI 页签。
export async function aiDiagnose(extraRaw = '') {
  const s = state.sessions.get(state.activeId);
  if (!s) { toast('请先连接主机', 'error'); return false; }
  // 只取最后一次输入的命令 + 它提交之后的控制台输出(terminal.js 在 onData/
  // ssh:data 里跟踪),不再扫整屏 —— 全屏里早前的无关输出会稀释诊断焦点。
  const cmd = stripTerminalNoise(String(s.lastCmd || '')).trim();
  const output = stripTerminalNoise(String(s.lastOutput || '')).trim();
  // 断开态诊断卡的原始错误快照(#rp-diag-raw):往往就是这次故障的唯一现场证据。
  const snapshot = stripTerminalNoise(String(extraRaw || '')).trim();
  if (!cmd && !output && !snapshot) { toast('还没有执行过命令,无诊断依据', 'error'); return false; }
  const recent = [
    cmd || output ? `最后一次输入的命令：\n${cmd || '(未捕获)'}` : '',
    cmd || output ? `该命令的控制台输出：\n${output || '(无输出)'}` : '',
    snapshot ? `连接/会话错误快照：\n${snapshot}` : '',
  ].filter(Boolean).join('\n\n').slice(-3000);
  const firstCmdLine = cmd ? cmd.split('\n').map((l) => l.trim()).find(Boolean) : '';
  const title = firstCmdLine ? `诊断：${firstCmdLine}` : '诊断报错';
  const prompt = '请诊断以下最后一次命令及其控制台输出,指出关键报错与修复建议:\n```\n' + recent + '\n```';
  // D2-3：诊断文本同样属于「用户输入」，命中凭据不能静默外发明文 ——
  // 在 #ai-chip-warn 给「自动脱敏 / 仍按原文」二选一，二选一后由 entry.js 发送暂存内容。
  const hit = await detectSecretsViaIpc(prompt);
  if (hit.count) {
    showAiSecretWarn(hit.kinds, { text: prompt, mode: 'diagnose', opts: { md: true, session: s, title } });
    return true;
  }
  aiSend(prompt, 'diagnose', { md: true, session: s, title });
  return true;
}


/* ---------------- 监控条增强(H1/H2):磁盘 + sparkline ---------------- */

export function openAiSettings() {
  aiDraftState.draft = null;
  aiDraftState.fetchSeq++;
  resetModelFetchButton();
  invalidateAiApiKeyReveal();
  state.aiModels = [];
  $('#ai-apikey').value = '';
  const inline = $('#ai-model-inline');
  if (inline) inline.value = '';
  const sel = $('#ai-provider');
  sel.innerHTML = '';
  for (const [key, p] of Object.entries(AI_PRESETS)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = p.label;
    sel.appendChild(opt);
  }
  const s = (state.settings && state.settings.ai) || {};
  const providerKey = Object.keys(AI_PRESETS).find((k) =>
    AI_PRESETS[k].baseUrl === s.baseUrl && k !== 'custom') || (s.baseUrl ? 'custom' : 'openai');
  sel.value = s.provider && s.provider !== 'custom' ? s.provider : providerKey;
  fillPreset(sel.value);
  if (s.baseUrl) $('#ai-baseurl').value = s.baseUrl;
  // 已启用模型从内存集合重建 chip(含老配置的单 model 迁移)
  state.aiSelected = savedModels();
  $('#ai-model').value = s.model || (state.aiSelected[0] || {}).id || '';
  // 候选池:启动时是空的(不再联网拉取),先把已启用的并进来,
  // 这样用户不点"拉取模型"也能重开弹框调整勾选。
  for (const m of state.aiSelected) {
    if (!state.aiModels.some((x) => x.id === m.id)) state.aiModels.push(m);
  }
  aiBridge.renderModelChips();
  aiBridge.renderModelSwitch();
  $('#ai-protocol').value = s.protocol || 'openai';
  const timeoutInput = $('#ai-timeout');
  if (timeoutInput) timeoutInput.value = String(aiTimeoutSec());
  const execModeSel = $('#ai-default-exec-mode');
  if (execModeSel) execModeSel.value = defaultExecModeOf(state.settings);
  $('#ai-apikey').value = '';
  aiDraftState.draft = { endpoint: aiEndpointIdentity(draftEndpoint()) };
  onAiEndpointChange();
  bindAiCredentialPaste();
  setAiPasteNote('');
  openModal('#modal-settings');
}


export function fillPreset(key) {
  setAiPasteNote('');
  const p = AI_PRESETS[key] || AI_PRESETS.custom;
  if (key !== 'custom') {
    $('#ai-baseurl').value = p.baseUrl;
    $('#ai-protocol').value = p.protocol;
    // 预置厂商的默认模型直接作为"已启用"清单:否则切到 OpenAI 后
    // 模型栏是空的,用户还得先拉一次列表才能用。
    state.aiSelected = p.model ? [normModel(p.model)] : [];
    $('#ai-model').value = p.model || '';
  } else {
    const cur = (state.settings && state.settings.ai) || {};
    $('#ai-baseurl').value = cur.baseUrl || '';
    $('#ai-protocol').value = cur.protocol || 'openai';
    state.aiSelected = Array.isArray(cur.models) ? cur.models.map(normModel).filter((m) => m.id) : [];
    if (!state.aiSelected.length && cur.model) state.aiSelected = [normModel(cur.model)];
    $('#ai-model').value = cur.model || (state.aiSelected[0] || {}).id || '';
  }
  onAiEndpointChange();
  state.aiModels = state.aiSelected.map((m) => ({ ...m }));
  aiBridge.renderModelChips();
}


export async function saveAiSettings() {
  const draft = readAiDraft();
  // 超时是唯一会决定"多久算失败"的业务参数:越界/非整数一律拒绝保存并聚焦,
  // 不做静默夹取(用户会以为存的就是自己填的值)。后端仍会 clamp 兜底。
  const timeoutEl = $('#ai-timeout');
  const timeoutRaw = String((timeoutEl && timeoutEl.value) ?? '').trim();
  const timeoutSec = timeoutRaw === '' ? AI_TIMEOUT_DEFAULT_SEC : Number(timeoutRaw);
  if (!Number.isInteger(timeoutSec) || timeoutSec < AI_TIMEOUT_MIN_SEC || timeoutSec > AI_TIMEOUT_MAX_SEC) {
    toast(`响应超时需要 ${AI_TIMEOUT_MIN_SEC}–${AI_TIMEOUT_MAX_SEC} 之间的整数秒`, 'error');
    if (timeoutEl) { timeoutEl.value = String(aiTimeoutSec()); timeoutEl.focus(); }
    return;
  }
  // 不变量:启用列表非空则默认模型必存在。草稿漏选(如只勾选未点选)时
  // 自动落第一个并提示,保证保存出去的配置永远可直接发起请求。
  let model = draft.model;
  if (state.aiSelected.length && !state.aiSelected.some((m) => m.id === model)) {
    model = state.aiSelected[0].id;
    $('#ai-model').value = model;
    aiBridge.renderModelChips();
    toast(`已设 ${model} 为默认模型`, 'success');
  }
  const payload = {
    ai: {
      provider: $('#ai-provider').value,
      protocol: draft.protocol, baseUrl: draft.baseUrl, model,
      models: state.aiSelected.map((m) => ({ ...m })),
      requestTimeoutSec: timeoutSec,
      defaultExecMode: normalizeExecMode($('#ai-default-exec-mode')?.value),
    },
  };
  if (draft.apiKey) payload.ai.apiKey = draft.apiKey;
  // 换端点且未填新密钥,或主动清空已有密钥时通知后端清除密钥。
  else if (draft.clearApiKey || !draft.useSavedApiKey) payload.ai.clearApiKey = true;
  try {
    const saved = await api('settings:save', payload);
    state.settings = mergeSettingsPreservingSnippets(state.settings, saved);
    closeAiSettings();
    toast('AI 设置已保存', 'success');
  } catch (e) {
    toast('保存失败：' + (e?.message || '未知错误'), 'error');
  }
}

