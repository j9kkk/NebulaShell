// 输入侧本地凭据脱敏守卫（JS 侧镜像）。
//
// 规则必须与 Rust `ai_exec_guard::redact::redact` 保持同一口径：桌面端走
// `ai:redact` IPC（唯一权威实现），纯 Web / 单测环境走这里，两边判定一致才不会
// 出现「浏览器里提示已脱敏、桌面端却原样外发」这类静默漏发。
//
// 覆盖四类：PEM 私钥整块、已知格式令牌（AWS/GitHub/GitLab/OpenAI/Google/Slack/JWT/crypt）、
// Authorization Bearer|Basic、URL 里的口令、`password=` 这类键值。

export const SECRET_MASK = '[已脱敏]';

const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

const TOKEN_RES = [
  /\b(?:AKIA|ASIA)[A-Z0-9]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\$(?:1|2[aby]?|5|6|7|y|gy|argon2)[^\s:]{12,}/g,
];

const BEARER_RE = /\b(Bearer|Basic)([ \t]+)([A-Za-z0-9._~+/=-]{8,})/gi;
const URL_CRED_RE = /(:\/\/)([^\s:/@]+):([^\s@/]+)@/g;

// 键名口径与 Rust `ai_exec_guard::redact::is_secret_key` 逐一对应（改一边必须同步另一边）：
// 键名包含下列片段、以 `_pwd` / `_pass` 结尾，或键名本身就是 `pass`。
// 漏掉 `_pwd` / `_pass` / 独立 `pass` 会让 `db_pwd=hunter2` 这类真实口令绕过
// `ai:redact` IPC 静默明文外发。
const SECRET_KEY_FRAGMENTS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'api_key',
  'apikey',
  'api-key',
  'access_key',
  'accesskey',
  'private_key',
  'privatekey',
  'credential',
];

export function isSecretKeyName(key) {
  const raw = String(key ?? '').toLowerCase();
  if (!raw) return false;
  return SECRET_KEY_FRAGMENTS.some((frag) => raw.includes(frag))
    || raw.endsWith('_pwd')
    || raw.endsWith('_pass')
    || raw === 'pass';
}

// 键名本身先粗召回（任意标识符），是否算凭据交给 isSecretKeyName 判定，
// 这样新增键名只改一处规则、不必再维护易漂移的正则白名单。
const KEY_VALUE_RE = /([A-Za-z0-9_.-]+)([ \t]*[:=][ \t]*)(["']?)([^\s,;&"'<>)\]}]+)\3/g;

function worthMasking(value) {
  if (!value) return false;
  if (value === SECRET_MASK) return false;
  // 值里的 `]` 会被字符类截断（`[已脱敏]` → `[已脱敏`），用前缀判断保证幂等。
  if (value.startsWith('[已脱敏')) return false;
  if (/^[*xX]+$/.test(value)) return false;
  if (value.startsWith('$')) return false;
  return !['null', 'none', 'true', 'false', '""', "''"].includes(value.toLowerCase());
}

/// 返回（脱敏后文本, 替换次数）。
export function redactSecrets(input) {
  let text = String(input ?? '');
  let count = 0;
  text = text.replace(PEM_RE, () => {
    count += 1;
    return SECRET_MASK;
  });
  for (const re of TOKEN_RES) {
    text = text.replace(re, () => {
      count += 1;
      return SECRET_MASK;
    });
  }
  text = text.replace(BEARER_RE, (whole, scheme, space) => {
    count += 1;
    return `${scheme}${space}${SECRET_MASK}`;
  });
  text = text.replace(URL_CRED_RE, (_whole, sep, user) => {
    count += 1;
    return `${sep}${user}:${SECRET_MASK}@`;
  });
  text = text.replace(KEY_VALUE_RE, (whole, key, sep, quote, value) => {
    if (!isSecretKeyName(key) || !worthMasking(value)) return whole;
    count += 1;
    return `${key}${sep}${quote}${SECRET_MASK}${quote}`;
  });
  return { text, count };
}

/// 扫一遍键值对，确认是否存在「键名像凭据且值可脱敏」的组合（secretKinds 用）。
function hasSecretKeyValue(raw) {
  KEY_VALUE_RE.lastIndex = 0;
  let m;
  while ((m = KEY_VALUE_RE.exec(raw))) {
    if (isSecretKeyName(m[1]) && worthMasking(m[4])) {
      KEY_VALUE_RE.lastIndex = 0;
      return true;
    }
  }
  KEY_VALUE_RE.lastIndex = 0;
  return false;
}

/// 只判定有没有命中（发送前守卫用，不关心脱敏结果）。
export function detectSecrets(input) {
  return redactSecrets(input).count > 0;
}

/// 命中的类别摘要，用于警示条文案（不暴露具体值）。
export function secretKinds(input) {
  const raw = String(input ?? '');
  const kinds = [];
  if (PEM_RE.test(raw)) kinds.push('PEM 私钥');
  PEM_RE.lastIndex = 0;
  if (TOKEN_RES.some((re) => { const hit = re.test(raw); re.lastIndex = 0; return hit; })) kinds.push('访问令牌');
  if (BEARER_RE.test(raw)) kinds.push('Authorization 凭据');
  BEARER_RE.lastIndex = 0;
  if (URL_CRED_RE.test(raw)) kinds.push('URL 口令');
  URL_CRED_RE.lastIndex = 0;
  if (hasSecretKeyValue(raw)) kinds.push('口令键值');
  return kinds;
}
