// 行内 Ghost Text 补全的纯匹配逻辑(不碰 DOM,便于单测与在 terminal.js 里复用)。
//
// 设计取舍:
// - 只做前缀补全,不做模糊/子串:行内灰字是「回车即可执行」的强暗示,替用户猜中段
//   很容易变成把不想要的命令补全成整条;前缀匹配的结果一定是「用户已敲的那截 + 尾巴」。
// - 大小写敏感:shell 本身大小写敏感,大小写不敏感的前缀匹配会把 `GIT st` 补成
//   `GIT status` 这种混合大小写的残句。
// - 结果必须真的能多出字符(suffix 非空),否则等价于没有提示,不如不画。

/** 含换行/控制序列的候选或前缀一律不参与补全(来自粘贴块、方向键残留的脏数据)。 */
const UNSAFE = /[\x00-\x1f\x7f]/;

/** 历史条目 `{cmd}` 与常用命令(字符串或 `{cmd}`)统一取命令文本。 */
function commandOf(item) {
  if (typeof item === 'string') return item;
  if (item && typeof item.cmd === 'string') return item.cmd;
  return '';
}

/**
 * 在候选中找前缀匹配项,返回完整命令与待补尾巴。
 * @param {string} prefix 当前行已在输入的完整文本(光标在末尾)
 * @param {{hostHistory?: any[], snippets?: any[]}} sources 主机历史(新→旧)与常用命令
 * @returns {{full: string, suffix: string, source: 'history'|'snippet'} | null}
 */
export function findInlineSuggestion(prefix, { hostHistory = [], snippets = [] } = {}) {
  if (typeof prefix !== 'string') return null;
  // 空/纯空白/单字符:信息量太低,提示只会闪成一团噪音
  if (prefix.trim().length < 2) return null;
  // 多行(续行、粘贴进来的整段脚本)与含控制字符的行不猜
  if (UNSAFE.test(prefix)) return null;
  // 以空格开头的行是「刻意隐藏历史」的写法,也不猜
  if (prefix.startsWith(' ')) return null;

  const order = [
    ['history', Array.isArray(hostHistory) ? hostHistory : []],
    ['snippet', Array.isArray(snippets) ? snippets : []],
  ];
  for (const [source, list] of order) {
    for (const item of list) {
      const full = commandOf(item);
      if (!full || UNSAFE.test(full)) continue;
      if (!full.startsWith(prefix)) continue;
      const suffix = full.slice(prefix.length);
      // 完全相同(或只剩空白)没有可补内容,继续找更长的候选
      if (!suffix.trim()) continue;
      return { full, suffix, source };
    }
  }
  return null;
}
