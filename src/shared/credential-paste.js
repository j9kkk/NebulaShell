// 云账号与 AI 设置智能粘贴分类器（Wave C0，纯函数、零 DOM）。

const TENCENT_ID_RE = /^AKID[A-Za-z0-9]{16,}$/;
const ALIYUN_ID_RE = /^LTAI[A-Za-z0-9]{12,}$/;
const CLOUD_SECRET_RE = /^[A-Za-z0-9+/=_-]{28,64}$/;
const AI_BASE_URL_RE = /^https?:\/\/[^\s]+$/i;
const AI_API_KEY_RE = /^(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9_-]{16,})$/;

function splitNonEmptyLines(raw) {
  if (typeof raw !== 'string') return [];
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function detectCloudKeyIdVendor(text) {
  if (TENCENT_ID_RE.test(text)) return 'tencent';
  if (ALIYUN_ID_RE.test(text)) return 'aliyun';
  return null;
}

function isHighEntropyCloudSecret(text) {
  if (!CLOUD_SECRET_RE.test(text) || detectCloudKeyIdVendor(text)) return false;
  if (text.startsWith('/') || text.includes('//')) return false;
  const classes = Number(/[a-z]/.test(text)) + Number(/[A-Z]/.test(text)) + Number(/[0-9]/.test(text));
  return classes >= 2 && new Set(text).size >= 10;
}

function isVendorMismatch(detectedVendor, vendor) {
  const cur = typeof vendor === 'string' ? vendor.trim().toLowerCase() : '';
  return (detectedVendor === 'tencent' && cur === 'aliyun')
    || (detectedVendor === 'aliyun' && cur === 'tencent');
}

function formatKeyIdNote(detectedVendor, mismatch) {
  const isTc = detectedVendor === 'tencent';
  const base = isTc
    ? '检测到腾讯云 SecretId（AKID…），已自动填入上方字段'
    : '检测到阿里云 AccessKey ID（LTAI…），已自动填入上方字段';
  if (!mismatch) return base;
  return `${base}；当前厂商为${isTc ? '阿里云' : '腾讯云'}，请核对`;
}

function formatCloudPairNote(detectedVendor, mismatch) {
  if (!mismatch) return '检测到成对凭据，已自动拆分填入 ID 与密钥字段';
  return detectedVendor === 'tencent'
    ? '检测到腾讯云凭据对，已自动拆分填入；当前厂商为阿里云，请核对'
    : '检测到阿里云凭据对，已自动拆分填入；当前厂商为腾讯云，请核对';
}

function isAiApiKey(text) {
  if (text.startsWith('sk-ant-')) return /^sk-ant-[A-Za-z0-9_-]{12,}$/.test(text);
  if (text.startsWith('sk-proj-')) return /^sk-proj-[A-Za-z0-9_-]{12,}$/.test(text);
  return AI_API_KEY_RE.test(text);
}

/// 分类云账号粘贴内容：识别 AKID/LTAI、高熵密钥及双行凭据对；命中当前字段或无法判定时返回 null。
export function classifyCloudCredential(raw, currentField, vendor) {
  const lines = splitNonEmptyLines(raw);
  if (lines.length === 0 || lines.length > 2) return null;

  if (lines.length === 2) {
    const [a, b] = lines;
    const va = detectCloudKeyIdVendor(a);
    const vb = detectCloudKeyIdVendor(b);
    const detectedVendor = va && isHighEntropyCloudSecret(b) ? va
      : (isHighEntropyCloudSecret(a) && vb ? vb : null);
    if (!detectedVendor) return null;
    const keyId = va && detectedVendor === va && isHighEntropyCloudSecret(b) ? a : b;
    const secret = keyId === a ? b : a;
    const vendorMismatch = isVendorMismatch(detectedVendor, vendor);
    return { pair: { keyId, secret }, detectedVendor, vendorMismatch, note: formatCloudPairNote(detectedVendor, vendorMismatch) };
  }

  const cleaned = lines[0];
  const detectedVendor = detectCloudKeyIdVendor(cleaned);
  if (detectedVendor) {
    if (currentField === 'keyId') return null;
    const vendorMismatch = isVendorMismatch(detectedVendor, vendor);
    return { target: 'keyId', cleaned, detectedVendor, vendorMismatch, note: formatKeyIdNote(detectedVendor, vendorMismatch) };
  }
  if (isHighEntropyCloudSecret(cleaned)) {
    if (currentField === 'secret') return null;
    return { target: 'secret', cleaned, note: '检测到密钥（Secret），已自动填入下方字段' };
  }
  return null;
}

/// 分类 AI 设置粘贴内容：识别 Base URL、常见 API Key 前缀及双行组合；命中当前字段或无法判定时返回 null。
export function classifyAiCredential(raw, currentField) {
  const lines = splitNonEmptyLines(raw);
  if (lines.length === 0 || lines.length > 2) return null;

  if (lines.length === 2) {
    const [a, b] = lines;
    if (AI_BASE_URL_RE.test(a) && isAiApiKey(b)) {
      return { pair: { baseUrl: a, apiKey: b }, note: '检测到 Base URL 与 API Key，已自动拆分填入对应字段' };
    }
    if (isAiApiKey(a) && AI_BASE_URL_RE.test(b)) {
      return { pair: { baseUrl: b, apiKey: a }, note: '检测到 API Key 与 Base URL，已自动拆分填入对应字段' };
    }
    return null;
  }

  const cleaned = lines[0];
  if (AI_BASE_URL_RE.test(cleaned)) {
    if (currentField === 'baseUrl') return null;
    return { target: 'baseUrl', cleaned, note: '检测到接口地址（URL），已自动填入 Base URL' };
  }
  if (isAiApiKey(cleaned)) {
    if (currentField === 'apiKey') return null;
    return { target: 'apiKey', cleaned, note: '检测到 API Key，已自动填入 API Key 字段' };
  }
  return null;
}
