// 词级 Diff 纯函数（Wave B0 / B3）：零 DOM、LCS 词粒度高亮、上限保护与低相似度降级。

const MAX_TOKENS = 200;
const MIN_SIMILARITY = 0.25;
const TOKEN_RE = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const WS_RE = /^\s+$/;

/// 按空白 / 标识符 / 单标点切分文本；拼接所有 token 严格还原原串。
export function tokenizeDiffLine(text) {
  const s = String(text ?? '');
  return s ? (s.match(TOKEN_RE) || []) : [];
}

const wholePieces = (text) => (text ? [{ text, changed: false }] : []);

function mergePieces(tokens, matched) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const changed = !matched[i];
    const last = out[out.length - 1];
    if (last && last.changed === changed) last.text += tokens[i];
    else out.push({ text: tokens[i], changed });
  }
  return out;
}

/// 计算单对旧/新行的词级差异片段：
/// - 单行 token 超过 200 时安全降级为整行不拆词；
/// - 非空白公共 token 相似度 < 25% 时降级不涂花；
/// - 任意情况下 oldPieces / newPieces 拼接结果严格等于原串。
export function diffLineWords(oldText, newText) {
  const oldStr = String(oldText ?? '');
  const newStr = String(newText ?? '');
  const fallback = () => ({ oldPieces: wholePieces(oldStr), newPieces: wholePieces(newStr) });
  if (!oldStr || !newStr || oldStr === newStr) return fallback();

  const a = tokenizeDiffLine(oldStr);
  const b = tokenizeDiffLine(newStr);
  if (!a.length || !b.length || a.length > MAX_TOKENS || b.length > MAX_TOKENS) return fallback();

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const m = a.length - prefix - suffix;
  const n = b.length - prefix - suffix;
  const aMatched = new Uint8Array(a.length);
  const bMatched = new Uint8Array(b.length);
  for (let i = 0; i < prefix; i++) aMatched[i] = bMatched[i] = 1;
  for (let i = 0; i < suffix; i++) aMatched[a.length - 1 - i] = bMatched[b.length - 1 - i] = 1;

  if (m > 0 && n > 0) {
    const cols = n + 1;
    const dp = new Uint16Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const ai = a[prefix + i];
      const row = i * cols;
      const next = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        dp[row + j] = ai === b[prefix + j]
          ? dp[next + j + 1] + 1
          : (dp[next + j] >= dp[row + j + 1] ? dp[next + j] : dp[row + j + 1]);
      }
    }
    for (let i = 0, j = 0; i < m && j < n;) {
      if (a[prefix + i] === b[prefix + j]) {
        aMatched[prefix + i] = bMatched[prefix + j] = 1;
        i++; j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) i++;
      else j++;
    }
  }

  let aNonWs = 0, bNonWs = 0, commonNonWs = 0;
  for (let i = 0; i < a.length; i++) {
    if (!WS_RE.test(a[i])) { aNonWs++; if (aMatched[i]) commonNonWs++; }
  }
  for (let j = 0; j < b.length; j++) if (!WS_RE.test(b[j])) bNonWs++;
  const totalNonWs = aNonWs + bNonWs;
  if (totalNonWs === 0 || (2 * commonNonWs) / totalNonWs < MIN_SIMILARITY) return fallback();

  return { oldPieces: mergePieces(a, aMatched), newPieces: mergePieces(b, bMatched) };
}

/// 扫描 Diff 行序列：将连续 del 块与紧随其后的连续 add 块按序一一配对并附加词级 pieces。
export function annotateDiffPairs(rows) {
  if (!Array.isArray(rows)) return [];
  const out = rows.map((row) => ({ ...row, pieces: wholePieces(String(row?.text ?? '')) }));
  for (let i = 0; i < out.length;) {
    if (out[i]?.kind !== 'del') { i++; continue; }
    const delStart = i;
    while (i < out.length && out[i]?.kind === 'del') i++;
    const addStart = i;
    while (i < out.length && out[i]?.kind === 'add') i++;
    const pairs = Math.min(addStart - delStart, i - addStart);
    for (let k = 0; k < pairs; k++) {
      const { oldPieces, newPieces } = diffLineWords(out[delStart + k].text, out[addStart + k].text);
      out[delStart + k].pieces = oldPieces;
      out[addStart + k].pieces = newPieces;
    }
  }
  return out;
}
