// 极简 Markdown → HTML,专为 AI 助手的输出设计。
//
// 为什么不用第三方库(marked/markdown-it):模型输出是**不可信内容**,渲染进
// innerHTML 前必须先转义;自己实现可以把"先转义、再套结构"的顺序钉死,
// 不必引入 sanitize 依赖。覆盖 AI 回复里实际出现的结构:
// 围栏代码块 / 行内代码 / 标题 / 无序有序列表 / 引用 / 分隔线 / 粗斜体 / 链接。
// 链接只放行 http(s),其余协议(javascript: 等)一律当纯文本。

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// 行内语法。入参必须是**已转义**的文本。
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
      '<a href="$2" data-external="1" rel="noopener noreferrer">$1</a>');
}

function isListItem(line) {
  return /^[-*+]\s+/.test(line) || /^\d+[.)]\s+/.test(line);
}

// GFM 表格行:| a | b | 或 a | b(首尾竖线可省,但格内不能有空竖线歧义)
function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}
const isTableRow = (l) => /^\s*\|?.+\|/.test(l) && l.includes('|');
// 分隔行:| --- | :--: | 至少一个杠,冒号可选(对齐写法)
const isSepRow = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);

/// 把一段连续行渲染成一个块;返回 null 表示"这一行我自己处理不了"
function renderBlock(lines) {
  const first = lines[0];
  const heading = /^(#{1,6})\s+(.*)$/.exec(first);
  if (heading) {
    const level = Math.min(heading[1].length + 2, 6); // h3 起步:气泡里 h1 太大
    return `<h${level}>${inline(esc(heading[2]))}</h${level}>`;
  }
  if (/^(-{3,}|\*{3,})\s*$/.test(first)) return '<hr>';
  if (/^>\s?/.test(first)) {
    return `<blockquote>${lines.map((l) => inline(esc(l.replace(/^>\s?/, '')))).join('<br>')}</blockquote>`;
  }
  if (lines.every((l) => /^[-*+]\s+/.test(l))) {
    return `<ul>${lines.map((l) => `<li>${inline(esc(l.replace(/^[-*+]\s+/, '')))}</li>`).join('')}</ul>`;
  }
  if (lines.every((l) => /^\d+[.)]\s+/.test(l))) {
    return `<ol>${lines.map((l) => `<li>${inline(esc(l.replace(/^\d+[.)]\s+/, '')))}</li>`).join('')}</ol>`;
  }
  if (lines.every((l) => !isListItem(l) && l.trim() !== '')) {
    return `<p>${lines.map((l) => inline(esc(l))).join('<br>')}</p>`;
  }
  return null;
}

// info 的首个词是语言标签;其余信息也属于 opening fence,不能落回普通文本。
function openingFence(line) {
  const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
  if (!match) return null;
  return { mark: match[1], language: match[2].trim().split(/[ \t]+/)[0].toLowerCase() };
}

function closesFence(line, mark) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!match && match[1][0] === mark[0] && match[1].length >= mark.length;
}

// 表格块何时可冻结:只有下一行已是围栏起始行,或下一行是已被换行终结的完整空行时,
// 后续追加 delta 才不可能把它变成新的表格数据行(如 "| web-" 追加成 "| web-01 | … |")。
function tableSealed(lines, rawLines, i) {
  if (i >= lines.length) return false;
  if (openingFence(lines[i])) return true;
  return lines[i].trim() === '' && !!rawLines[i].eol;
}

// 默认渲染始终转义。自定义 renderer 收到未经转义的原文,必须自行安全转义。
// index 从 0 开始;language 是小写标签;closed 仅表示 Markdown 围栏已闭合。
//
// 返回块级切片而不是一根整串 HTML:流式渲染靠它冻结已闭合的前置块 ——
// 块一旦不再可能变化(后面还有别的行,或围栏已闭合),DOM 就原地不动,
// 用户可以稳定划词与横向滚动;只有末尾那块(仍在增长)需要重写。
// `closed: false` 表示这块是当前活跃块,后续 delta 会继续往里追加。
export function renderMarkdownBlocks(src, { renderCodeBlock, codeStartIndex = 0 } = {}) {
  // 捕获行尾分隔符,避免接口中的命令原文被 CRLF → LF 或 trim 改写。
  const parts = String(src ?? '').split(/(\r\n|\n)/);
  const rawLines = [];
  for (let n = 0; n < parts.length; n += 2) {
    rawLines.push({ text: parts[n], eol: parts[n + 1] ?? '' });
  }
  const lines = rawLines.map((line) => line.text);
  // 每行起始字符偏移:流式增量解析要按块起点切片,已闭合块不再重解析。
  const lineOffsets = [0];
  for (let n = 0; n < rawLines.length; n++) {
    lineOffsets.push(lineOffsets[n] + rawLines[n].text.length + rawLines[n].eol.length);
  }
  const out = [];
  const codeBlocks = [];
  // closed: 这块之后还有内容/围栏已闭合 → DOM 可冻结;否则是仍在增长的活跃尾块。
  // sealed: 后续追加(delta)不可能再改变这一块的 HTML → 增量解析可整块复用。
  //   仅硬边界才 sealed:已闭合围栏后还有下一行、后接完整空行/围栏/标题、
  //   或列表后接的行不可能被追加成同类型列表项。表格/列表在分片未完成时
  //   (例如 "| web-"、"-"、"2.")不 sealed,下一帧从该块重解析,避免撕裂。
  const push = (html, closed, startLine, sealed) => out.push({
    html,
    closed: !!closed,
    start: lineOffsets[startLine] ?? 0,
    sealed: !!sealed,
  });
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // 围栏代码块:``` 或 ~~~ 开头。流式输出时结尾围栏可能还没到 ——
    // 按"未闭合"处理,把剩余内容全部当代码渲染,别把命令原文当 HTML。
    const startLine = i;
    const fence = openingFence(line);
    if (fence) {
      const buf = [];
      i += 1;
      while (i < lines.length && !closesFence(lines[i], fence.mark)) {
        buf.push(rawLines[i]);
        i += 1;
      }
      const closed = i < lines.length;
      // 围栏前的最后一个行尾只是正文/围栏分隔符,不属于 text。
      // 未闭合且 EOF 以换行结尾时,split 产生的空行会保留真实尾部换行。
      const text = buf.map((l, n) => l.text + (n < buf.length - 1 ? l.eol : '')).join('');
      const block = { index: codeStartIndex + codeBlocks.length, language: fence.language, text, closed };
      codeBlocks.push(block);
      if (closed) i += 1;
      // 闭合围栏后还有下一行(说明闭合行已被换行终结)→ 此后追加不会改动本块。
      push(renderCodeBlock
        ? renderCodeBlock(block)
        : `<pre><code>${esc(text.replace(/\r\n/g, '\n'))}</code></pre>`,
      closed || i < lines.length, startLine, closed && i < lines.length);
      out[out.length - 1].codeIndex = block.index;
      continue;
    }
    if (line.trim() === '') { i += 1; continue; }
    // GFM 表格:当前行是表格行、下一行是分隔行(| --- |)。表格必须显式
    // 识别 —— 否则 | 报错 | 原因 | 这类内容会整段漏成纯文本。
    if (isTableRow(line) && i + 1 < lines.length && isSepRow(lines[i + 1])) {
      const head = splitTableRow(line);
      i += 2; // 跳过表头与分隔行
      const rows = [];
      while (i < lines.length && !openingFence(lines[i]) && isTableRow(lines[i]) && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      // 状态列不折行（✓ 成功 / ⚠ 跳过）：列头命中「状态/结果」或单元格以
      // 状态符号开头时打上 md-cell-status，360px 下不会折成「✓ 成/功」。
      const statusCols = new Set(
        head.map((c, ci) => (/状态|结果|status/i.test(String(c)) ? ci : -1)).filter((ci) => ci >= 0),
      );
      const STATUS_ICON = /^(?:✓|✗|✕|⚠|⏭|×|√)\s*\S/;
      const cell = (c, ci) => `<td${statusCols.has(ci) || STATUS_ICON.test(String(c).trim()) ? ' class="md-cell-status"' : ''}>${inline(esc(c))}</td>`;
      const headHtml = `<tr>${head.map((c, ci) => `<th${statusCols.has(ci) ? ' class="md-cell-status"' : ''}>${inline(esc(c))}</th>`).join('')}</tr>`;
      const bodyHtml = rows
        .map((r) => `<tr>${head.map((_, ci) => cell(r[ci] ?? '', ci)).join('')}</tr>`)
        .join('');
      push(`<div class="md-table-wrap"><table><thead>${headHtml}</thead><tbody>${bodyHtml}</tbody></table></div>`,
        i < lines.length, startLine, tableSealed(lines, rawLines, i));
      continue;
    }
    // 就近收集同构块的行:遇到空行/围栏/另一种块首即停。
    // 无序与有序混排时要按类型断开,否则会渲染成一个个孤立的列表。
    const firstIsUl = /^[-*+]\s+/.test(line);
    const firstIsOl = /^\d+[.)]\s+/.test(line);
    const buf = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() !== '' && !openingFence(lines[i])
      && !/^(#{1,6})\s/.test(lines[i])) {
      if (firstIsUl && !/^[-*+]\s+/.test(lines[i])) break;
      if (firstIsOl && !/^\d+[.)]\s+/.test(lines[i])) break;
      buf.push(lines[i]);
      i += 1;
    }
    // 通用块(段落/列表/标题/引用/分隔线)能否冻结:只有后续追加不会把它续进同一块时才行。
    //   - 空行必须已被换行终结(- "a\n " 追加 "b" 会变成同一段 "a<br>b");
    //   - 后接围栏/标题起始行 → 追加只延长那一行,不会回头合并;
    //   - 列表类型断开时,下一行若仍可能追加成同类型列表项(- / 2. 缺空格)→ 不冻结。
    let sealed = false;
    if (i < lines.length) {
      const stop = lines[i];
      if (openingFence(stop) || /^(#{1,6})\s/.test(stop)) sealed = true;
      else if (stop.trim() === '') sealed = !!rawLines[i].eol;
      else if (firstIsUl) sealed = !/^[-*+]$/.test(stop);
      else if (firstIsOl) sealed = !/^\d+[.)]?$/.test(stop);
    }
    const html = renderBlock(buf);
    if (html) { push(html, i < lines.length, startLine, sealed); continue; }
    // 混合行(如列表中混着普通行):逐行当段落
    push(buf.map((l) => (isListItem(l)
      ? `<ul><li>${inline(esc(l.replace(/^[-*+]\s+/, '')))}</li></ul>`
      : `<p>${inline(esc(l))}</p>`)).join(''), i < lines.length, startLine, sealed);
  }
  return { blocks: out, codeBlocks };
}


/// 流式增量解析缓存:每帧只重解析「末尾仍在增长的活跃块」,历史已密封块
/// (含其代码块 HTML)直接复用,消除 O(L²) 全量重跑。
/// 追加型 delta 下与一次性 renderMarkdownBlocks 字节级一致;非追加(重写/切换)
/// 自动回退全量解析,调用方无需感知。
export function createMarkdownBlockStream() {
  return { text: '', blocks: [], codeBlocks: [] };
}


export function renderMarkdownBlocksCached(cache, src, { renderCodeBlock } = {}) {
  const text = String(src ?? '');
  // 无缓存直接全量解析(不写 cache,避免 cache=null 时抛 TypeError)。
  if (!cache) return renderMarkdownBlocks(text, { renderCodeBlock });
  const full = () => {
    const r = renderMarkdownBlocks(text, { renderCodeBlock });
    cache.text = text;
    cache.blocks = r.blocks;
    cache.codeBlocks = r.codeBlocks;
    return r;
  };
  if (!cache.blocks || !cache.blocks.length || !text.startsWith(cache.text)) return full();
  if (text === cache.text) return { blocks: cache.blocks, codeBlocks: cache.codeBlocks };
  const prev = cache.blocks;
  // 只复用开头连续的 sealed 块;从第一个未密封块起(含其后的块)重新解析。
  let reuseCount = 0;
  while (reuseCount < prev.length && prev[reuseCount].sealed) reuseCount += 1;
  let tailStart;
  if (reuseCount < prev.length) {
    tailStart = prev[reuseCount].start ?? 0;
  } else {
    // 全部块都已密封:新内容从上一帧文本末尾起算。
    // 末尾若停在一行未换行的空白行上,追加字符会让该行变成正文(保留行首空白),
    // 必须从这一行行首重解析,不能直接跳过它。
    const prevText = cache.text;
    tailStart = prevText.endsWith('\n') ? prevText.length : prevText.lastIndexOf('\n') + 1;
  }
  if (text.slice(0, tailStart) !== cache.text.slice(0, tailStart)) return full();
  const stable = prev.slice(0, reuseCount);
  const stableCodeCount = stable.reduce((m, b) => (b.codeIndex != null ? Math.max(m, b.codeIndex + 1) : m), 0);
  const tail = renderMarkdownBlocks(text.slice(tailStart), { renderCodeBlock, codeStartIndex: stableCodeCount });
  // 子串解析出的块起点是相对偏移,换算回整段绝对偏移,后续帧的 tailStart 才能对齐。
  for (const b of tail.blocks) b.start = (b.start || 0) + tailStart;
  const blocks = stable.concat(tail.blocks);
  const codeBlocks = cache.codeBlocks.filter((b) => b.index < stableCodeCount).concat(tail.codeBlocks);
  cache.text = text;
  cache.blocks = blocks;
  cache.codeBlocks = codeBlocks;
  return { blocks, codeBlocks };
}

/// 整段渲染(一次性写入用):块级切片拼回一根 HTML。
export function renderMarkdown(src, { renderCodeBlock } = {}) {
  const { blocks, codeBlocks } = renderMarkdownBlocks(src, { renderCodeBlock });
  return { html: blocks.map((b) => b.html).join(''), codeBlocks };
}

// 兼容现有调用方,不启用命令操作 UI。
export function mdToHtml(src) {
  return renderMarkdown(src).html;
}
