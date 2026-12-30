// 远程编辑器的纯文本/查找/缩进算法(无 DOM、无 CM6,Node 单测直接覆盖)。

export function errorCode(message) {
  const head = String(message || '').split(':')[0].trim();
  return head === 'E_BINARY'
    || head === 'E_TOO_LARGE'
    || head === 'E_NOT_FILE'
    || head === 'E_ATOMIC_UNSUPPORTED'
    ? head
    : '';
}

export function errorText(message) {
  const msg = String(message || '').trim();
  const m = /^E_[A-Z0-9_]+\s*:\s*/.exec(msg);
  return m ? msg.slice(m[0].length).trim() : msg;
}

/// 光标行列:列从 1 起,与底部状态栏一致(文档恒为 \n 换行)。
export function cursorAt(text, pos) {
  const upto = text.slice(0, Math.max(0, Math.min(pos, text.length)));
  const line = upto.split('\n').length;
  const lastNl = upto.lastIndexOf('\n');
  return { line, col: upto.length - lastNl };
}

export function lineCount(text) {
  return Math.max(1, text.split('\n').length);
}

/// 脏态 = 内容或回写换行风格与加载态不同。EOL 也是要写回远端的决策,
/// 只切 LF/CRLF 同样是一次未保存改动 —— 否则保存按钮永远 disabled。

export function indentSelection(text, start, end, outdent = false) {
  const indent = '  ';
  const multi = text.slice(start, end).includes('\n');
  if (!multi) {
    if (!outdent) return { text: text.slice(0, start) + indent + text.slice(end), start: start + indent.length, end: start + indent.length };
    // 单光标反缩进:吃掉光标左侧一个缩进单位(2 空格或 1 tab)
    const left = text.slice(Math.max(0, start - indent.length), start);
    const cut = left.endsWith(indent) ? indent.length : left.endsWith('\t') ? 1 : 0;
    if (!cut) return { text, start, end };
    return { text: text.slice(0, start - cut) + text.slice(end), start: start - cut, end: start - cut };
  }
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const block = text.slice(lineStart, end);
  let removed = 0;
  let added = 0;
  const out = block
    .split('\n')
    .map((line) => {
      if (outdent) {
        if (line.startsWith(indent)) { removed += indent.length; return line.slice(indent.length); }
        if (line.startsWith('\t')) { removed += 1; return line.slice(1); }
        return line;
      }
      added += indent.length;
      return indent + line;
    })
    .join('\n');
  // 选区随缩进平移:插入时两端各加一份缩进量,删除时只减首行真正被删掉的那份,
  // 保证 Tab 连按多次之后 Shift+Tab 仍能原样回到初始选区。
  if (outdent) {
    const firstLine = block.split('\n')[0];
    const cut = firstLine.startsWith(indent) ? indent.length : firstLine.startsWith('\t') ? 1 : 0;
    return {
      text: text.slice(0, lineStart) + out + text.slice(end),
      start: Math.max(lineStart, start - cut),
      end: Math.max(lineStart, end - removed),
    };
  }
  return {
    text: text.slice(0, lineStart) + out + text.slice(end),
    start: start + indent.length,
    end: end + added,
  };
}

/// 查找命中的全部起始下标(不区分大小写,按字面量匹配,不做正则)。
export function findAll(text, query) {
  if (!query) return [];
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  const hits = [];
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i < 0) break;
    hits.push(i);
    from = i + Math.max(1, needle.length);
    if (hits.length >= 5000) break; // 上限:超大文件里高亮全部命中没有意义
  }
  return hits;
}

/// 下一个/上一个命中下标(相对当前选区,循环)。
export function stepHit(hits, from, dir = 1) {
  if (!hits.length) return -1;
  if (dir > 0) return hits.find((i) => i >= from) ?? hits[0];
  const before = hits.filter((i) => i < from);
  return before.length ? before[before.length - 1] : hits[hits.length - 1];
}

/// x/N 计数用的命中序号。offset 是字符偏移,hits 里存的是偏移数组;
/// 把偏移当成下标就会渲染出「180/2」这种越界计数(偏移 179 + 1)。
export function hitOrdinal(hits, offset) {
  return hits.indexOf(offset);
}

/// 交给后端的 content:eol 已经是独立字段,内容保持 `\n` 原样。
/// 这里只做一件事 —— 去掉尾部粘贴进来的孤立 `\r`(它们会被后端当成 \n 再
/// 还原成 \r\r\n),即把 CRLF 先归一,与后端 normalize_newlines 顺序一致。
export function normalizeForSave(content) {
  return String(content).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function fmtBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/* ---------------- 编辑引擎(CodeMirror 6) ----------------
 * 引擎只对外提供四件事:读整篇文本 / 整篇替换 / 读写主选区 / 聚焦。
 * 有真 DOM(WebView)时这些方法落在 EditorView 上;Node 单测桩没有 Element,
 * 就落在 #remote-editor-input 的文本缓冲上 —— 业务流程(保存/冲突/查找/脏态)
 * 因此只有一条路径,不按环境分叉。 */

export function indentGuideColumns(text, step = 2) {
  const out = [];
  const at = []; // 视觉列 → 前导空白字符的偏移
  let visual = 0;
  let i = 0;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
    at[visual] = i;
    visual += text[i] === '\t' ? step : 1;
    i += 1;
  }
  for (let k = 0; k < visual; k += step) {
    if (at[k] !== undefined) out.push(at[k]);
  }
  return out;
}
