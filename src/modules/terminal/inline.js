// 终端域子模块:inline
import { $, api, hasOpenModal, state } from '../core.js';
import { createLine, feed as feedLine, firstCommandLine } from '../../shared/cmdline.js';
import { endsWithCommand, logicalLineEnd, normalizeSpace, readCommandFromBuffer } from '../../shared/term-text.js';
import { findInlineSuggestion } from '../../shared/term-suggest.js';
import { clampTermFontSize } from '../theme.js';
import { hub } from './hub.js';
import { commandCollections } from './shared-state.js';

// A command block is one submission, not one submission per pasted newline.
// Share collection with manual input so entry.js's existing output listener works
// unchanged. Start before IPC: output may arrive before ssh:write resolves.

function beginCommandCollection(session, cmd) {
  const revision = {};
  commandCollections.set(session, revision);
  session.lastCmd = cmd;
  session.lastOutput = '';
  // 每轮采集重开都要丢弃上一轮残留的半截序列,否则会串进本轮素材
  session.seqFilter = null;
  session.collectOutput = true;
  return revision;
}

function addCommandHistory(session, cmd) {
  if (!cmd) return;
  api('history:add', { hostId: session.host.id, host: `${session.host.username}@${session.host.host}`, cmd }).catch(() => {});
  rememberGhostHistory(session, cmd);
}

/// 刚执行的命令立刻前插进本机补全缓存:缓存是异步拉的、TTL 30s,不等它过期的话
/// 刚跑过的命令在 30 秒内反而补不出来(偏偏这是最想补的那条)。
export function rememberGhostHistory(session, cmd) {
  if (!session || !cmd || !isActiveGhostSession(session)) return;
  const key = ghostHostKey(session);
  const hit = readGhostHistoryEntry(session, key);
  if (!hit) return; // 还没缓存过:下一次查询直接从后端取,天然含这条
  const same = (it) => (typeof it === 'string' ? it : it && it.cmd) === cmd;
  const hostLabel = session.host ? `${session.host.username}@${session.host.host}` : '';
  const entry = { hostId: session.host && session.host.id, host: hostLabel, cmd, at: Date.now() };
  // 不刷新 hit.at:缓存仍按 TTL 过期后重新对齐后端
  writeGhostHistoryEntry(
    session,
    key,
    { at: hit.at, list: [entry, ...(hit.list || []).filter((it) => !same(it))].slice(0, GHOST_LIST_LIMIT) },
    ghostHistoryVersion,
  );
}

// —— 行内 Ghost Text 补全 ——
// 依据「当前主机命令历史 + 常用命令」做前缀补全,在光标处叠一层只读灰字。
// 只做提示,绝不改变输入状态:Tab 留给远端 Shell 自己的补全,采纳必须显式按
// ArrowRight / Alt+ArrowRight,Esc 或任何让行模型变脏的按键都立即收起。
// 全屏 TUI(备用屏幕)里没有命令行,完全静默。
const GHOST_HISTORY_TTL = 30_000;

const GHOST_LIST_LIMIT = 200;

/** 普通已保存主机的补全历史 LRU 容量上限(防止长期运行无限累积)。 */
export const GHOST_HOST_CACHE_LIMIT = 64;

/** hostId → { at, list }:普通已保存主机的补全候选缓存(有界 LRU,同主机多标签共享)。 */
export const ghostHistory = new Map();

/** session → { at, list, version }:快速连接会话级缓存(随会话关闭自动可 GC,不进全局 Map)。 */
export const quickGhostHistory = new WeakMap();

/** 历史清空版本号:每次清空递增,阻止清空前发起的在途请求回填旧数据。 */
let ghostHistoryVersion = 0;

/** 单调递增请求令牌:避免旧请求 finally 误清清空后已发起的新请求状态。 */
let ghostFetchSeq = 0;

function inlineSuggestOn() {
  const t = (state.settings && state.settings.terminal) || {};
  return t.inlineSuggest !== false; // 缺省开:老配置没有这个键
}

/// 常用命令:字符串与 { name, cmd } 两种形态都认,统一成 { cmd } 交给匹配器。
function ghostSnippets() {
  const list = state.settings && state.settings.snippets;
  return Array.isArray(list) ? list : [];
}

function ghostHostKey(s) {
  const id = s && s.host && s.host.id;
  return id == null ? '' : String(id);
}

function isQuickGhostSession(s) {
  if (!s) return false;
  if (s.connection && s.connection.kind === 'quick') return true;
  const host = s.host;
  if (!host) return false;
  if (host.quick === true) return true;
  return typeof host.id === 'string' && host.id.startsWith('quick-');
}

function isActiveGhostSession(s) {
  return !!s && !!(state && state.sessions) && state.sessions.get(s.sessionId) === s;
}

function canCommitGhostHistory(s, version) {
  return version === ghostHistoryVersion && isActiveGhostSession(s);
}

function getHostGhostHistory(key) {
  if (!ghostHistory.has(key)) return null;
  const hit = ghostHistory.get(key);
  ghostHistory.delete(key);
  ghostHistory.set(key, hit);
  return hit;
}

function setHostGhostHistory(key, entry) {
  if (ghostHistory.has(key)) ghostHistory.delete(key);
  ghostHistory.set(key, entry);
  while (ghostHistory.size > GHOST_HOST_CACHE_LIMIT) {
    const oldestKey = ghostHistory.keys().next().value;
    ghostHistory.delete(oldestKey);
  }
}

function readGhostHistoryEntry(s, key) {
  if (isQuickGhostSession(s)) {
    const hit = quickGhostHistory.get(s);
    if (!hit) return null;
    if (hit.version !== ghostHistoryVersion) {
      quickGhostHistory.delete(s);
      return null;
    }
    return hit;
  }
  return getHostGhostHistory(key);
}

function writeGhostHistoryEntry(s, key, entry, version) {
  if (isQuickGhostSession(s)) {
    quickGhostHistory.set(s, { at: entry.at, list: entry.list, version });
    return;
  }
  setHostGhostHistory(key, { at: entry.at, list: entry.list });
}

/// 清空所有补全历史缓存并递增版本号,阻断在途请求回填并允许立即重新拉取。
export function clearGhostHistory() {
  ghostHistoryVersion += 1;
  ghostHistory.clear();
  if (state && state.sessions) {
    for (const s of state.sessions.values()) {
      quickGhostHistory.delete(s);
      s.ghostFetching = false;
      s.ghostFetchToken = 0;
      s.ghostFetchVersion = 0;
    }
  }
}

/// 该会话所属主机的历史(新→旧)。缓存过期时异步补一次,回来后重算当前行。
export function ghostHistoryOf(s) {
  if (!isActiveGhostSession(s)) return [];
  const key = ghostHostKey(s);
  const hit = readGhostHistoryEntry(s, key);
  if (!hit || Date.now() - hit.at > GHOST_HISTORY_TTL) {
    if (!s.ghostFetching || s.ghostFetchVersion !== ghostHistoryVersion) {
      const version = ghostHistoryVersion;
      const token = ++ghostFetchSeq;
      s.ghostFetching = true;
      s.ghostFetchVersion = version;
      s.ghostFetchToken = token;
      const query = key ? { hostId: key, limit: GHOST_LIST_LIMIT } : { limit: GHOST_LIST_LIMIT };
      api('history:list', query)
        .then((list) => {
          if (!canCommitGhostHistory(s, version)) return;
          writeGhostHistoryEntry(s, key, { at: Date.now(), list: Array.isArray(list) ? list : [] }, version);
        })
        .catch(() => {
          if (!canCommitGhostHistory(s, version)) return;
          const fallback = readGhostHistoryEntry(s, key) || hit;
          writeGhostHistoryEntry(s, key, { at: Date.now(), list: fallback ? fallback.list : [] }, version);
        })
        .finally(() => {
          if (s.ghostFetchToken === token) {
            s.ghostFetching = false;
            s.ghostFetchToken = 0;
          }
          // 会话可能在这期间被关掉/替换,或历史已被清空:只有同版本且仍是同一个活动实例才重画
          if (canCommitGhostHistory(s, version)) refreshGhost(s);
        });
    }
    // 首次查询还没回来:这一拍先不提示(有旧缓存就先用旧的)
    return hit ? hit.list : [];
  }
  return hit.list;
}

function hideGhost(s) {
  s.ghostSuggestion = null;
  if (s.ghostEl) s.ghostEl.classList.add('hidden');
  s.ghostEl && s.ghostEl.replaceChildren?.();
}

export function hideAllGhosts() {
  for (const s of state.sessions.values()) hideGhost(s);
}

/// 当前行可补全的前缀:只认「从提示符起一直在敲、光标停在末尾」的行。历史调用、
/// Tab 补全、方向键之后 histBuf 只是屏幕猜测,dirty 行干脆不猜(灰字会接错位置)。
function ghostPrefix(s) {
  const line = s.cmdLine;
  if (!line || !line.started || line.dirty) return '';
  return line.text || '';
}

function ghostBlocked(s) {
  if (!inlineSuggestOn()) return true;
  if (s.status !== 'connected' || s.readOnly || s.manualDisconnect) return true;
  if (s.inAltScreen || state.activeId !== s.sessionId) return true;
  if (hasOpenModal()) return true;
  const term = s.term;
  // 全屏应用(vim/htop/less/tmux)在备用缓冲区里,那里的按键不是命令行
  return !term || !term.buffer || !term.buffer.active || term.buffer.active.type !== 'normal';
}

function computeGhost(s) {
  if (ghostBlocked(s)) return null;
  const prefix = ghostPrefix(s);
  if (!prefix) return null;
  return findInlineSuggestion(prefix, { hostHistory: ghostHistoryOf(s), snippets: ghostSnippets() });
}

function ensureGhostEl(s) {
  // s.pane 是窗格元素本身(见文件中 s.pane.getBoundingClientRect 等用法),
  // 不是 { el } 容器:灰字直接挂在它下面,绝对定位相对它的内边距框。
  const host = s.pane;
  if (!host || !host.isConnected) return null;
  if (s.ghostEl && s.ghostEl.parentNode === host) return s.ghostEl;
  const el = document.createElement('span');
  el.className = 'term-ghost hidden';
  el.setAttribute('aria-hidden', 'true');
  host.appendChild(el);
  s.ghostEl = el;
  return el;
}

/// 灰字该从哪一格开始。行模型(提示符结束列 + 已键入字符数)才是可信来源:
/// term.onData 里读到的 buffer.cursorX 还没收到远端回显,落后一格 —— 按它摆会把
/// 灰字画到刚敲的字符上(叠字)。回显到达后 onWriteParsed 调 syncGhostPosition 用
/// 真实光标再摆一次;行模型还原不了的(chained 行 / 补全等脏行)退回 buffer 光标。
function ghostCell(s) {
  const buffer = s.term.buffer.active;
  const cursorX = Number(buffer.cursorX) || 0;
  const line = s.cmdLine;
  const anchor = line && line.anchor;
  if (anchor && !anchor.chained && Number.isFinite(anchor.startCol) && line.started && !line.dirty) {
    return Math.max(anchor.startCol + Array.from(line.text || '').length, cursorX);
  }
  return cursorX;
}

/// 实心块光标正好占着输入末尾那一格:灰字从下一格起排,首字符才不会被光标块盖住
/// (看起来像吞字)。竖线/下划线光标不挡字,精确对齐即可。
function ghostCursorGap(term) {
  return String((term.options && term.options.cursorStyle) || 'block') === 'block' ? 1 : 0;
}

/// 把灰字摆到光标格之后:位置与格宽都取自 xterm 的 .xterm-screen(它正好是
/// rows×cols 的绘制区),按格数换算,不依赖字体度量。窗格被折叠(width=0)时放弃。
function placeGhost(s, el) {
  const host = s.pane;
  const screen = host && host.querySelector ? host.querySelector('.xterm-screen') : null;
  if (!screen) return false;
  const term = s.term;
  if (!term || !term.cols || !term.rows) return false;
  const box = screen.getBoundingClientRect();
  const outer = host.getBoundingClientRect();
  if (!box.width || !box.height || !outer.width) return false;
  const buffer = term.buffer.active;
  const cellW = box.width / term.cols;
  const cellH = box.height / term.rows;
  const cell = ghostCell(s) + ghostCursorGap(term);
  // 折行到下一行 / 顶到最后一列时单行浮层画不出来:宁可不提示,也不画半截错位
  if (cell + Array.from(el.textContent || '').length > term.cols) return false;
  // left/top 相对窗格的内边距框(position:absolute 的包含块),要扣掉边框与内边距
  el.style.left = `${(box.left - outer.left - host.clientLeft) + cell * cellW}px`;
  el.style.top = `${(box.top - outer.top - host.clientTop) + (buffer.cursorY || 0) * cellH}px`;
  el.style.lineHeight = `${cellH}px`;
  el.style.fontSize = `${clampTermFontSize(term.options && term.options.fontSize)}px`;
  // 与终端同字体(xterm 的 fontFamily 可被设置页改成任意字体,不能靠 CSS 变量)
  el.style.fontFamily = (term.options && term.options.fontFamily) || '';
  return true;
}

/// 回显/缩放/滚动之后按真实光标重定位。onData 那一刻只用行模型预判位置,远端回显
/// 写入 buffer 后必须再校正一次;回滚到历史(视口离底)时屏幕上的行不是当前输入行,
/// 灰字没有可对齐的位置 —— 直接收起。
function syncGhostPosition(s) {
  if (!s.ghostSuggestion || !s.ghostEl) return;
  const term = s.term;
  const buffer = term && term.buffer && term.buffer.active;
  if (!buffer || buffer.type !== 'normal' || buffer.viewportY !== buffer.baseY) { hideGhost(s); return; }
  if (!placeGhost(s, s.ghostEl)) hideGhost(s);
}

function refreshGhost(s) {
  const suggestion = computeGhost(s);
  if (!suggestion) { hideGhost(s); return; }
  const el = ensureGhostEl(s);
  if (!el) { hideGhost(s); return; }
  el.textContent = suggestion.suffix;
  if (!placeGhost(s, el)) { hideGhost(s); return; }
  s.ghostSuggestion = suggestion;
  el.classList.remove('hidden');
}

/// 设置页切换开关后调用:关掉时立刻隐去所有已画的灰字。
export function refreshInlineSuggest() {
  for (const s of state.sessions.values()) {
    if (inlineSuggestOn()) refreshGhost(s);
    else hideGhost(s);
  }
}

/// 采纳建议:把尾巴当用户输入写进当前会话(行模型与远端同步推进),然后收起 ——
/// 采纳后不立刻给下一条,先让用户看清整行再决定。
function acceptGhost(s) {
  const suggestion = s.ghostSuggestion;
  if (!suggestion || !suggestion.suffix) return false;
  hideGhost(s);
  consumeCommandKeys(s, suggestion.suffix);
  hub.writeSessionInput(s.sessionId, suggestion.suffix);
  hideGhost(s);
  return true;
}

// 跨模块通知:设置页切换开关、命令历史被清空(弹窗里「清空」)时,补全缓存与
// 已画的灰字都可能过期。
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('nb:inline-suggest', () => refreshInlineSuggest());
  window.addEventListener('nb:history-changed', () => {
    clearGhostHistory();
    hideAllGhosts();
  });
}

// —— 命令历史采集:按键模型为主,屏幕为证 ——
// 输入经 shared/cmdline.js 的行模型还原成命令文本(histBuf 是它的文本)。回车时
// 不立即入库,等远端回显后核对屏幕:键盘输入的行必须在提示符后看得到回显才记录
// —— sudo/ssh 的密码提示关闭了回显,密码因此不会进历史;含光标移动、补全、
// 历史调用的行模型还原不了,改读屏幕上的命令。历史填入、常用命令、AI 命令块
// 是可信来源,免校验。判定在命令行换行时进行(早于随后的清屏等输出被解析),
// 最迟 ECHO_TIMEOUT;校验不了一律不记。xterm 缓冲区不可用时(单测替身)退化为
// 只看模型。行位置一律用 marker 保存:回滚区写满后旧行被裁掉,绝对行号会整体前移。
//
// 备用屏幕(alt screen)期间的按键是 top/vim/less 等全屏 TUI 的程序快捷键而非
// 命令行,不采集 —— 否则快捷键会拼进下一条命令,TUI 里的回车(:wq)还会被误记
// 成命令。边界由 createSession 的 CSI ?1049/?47/?1047 钩子与 buffer.onBufferChange
// (ESC c 全屏复位不经 CSI)驱动。代价:tmux 客户端整体运行在备用屏幕里,其内层
// 会话的命令采集会暂停,lastOutput 仍在累积,诊断素材不至完全失效。
const ECHO_TIMEOUT = 1500;

const SCAN_LIMIT = 200;

const canVerify = (term) => !!(term?.buffer?.normal && typeof term.registerMarker === 'function');

const cursorRow = (buf) => buf.baseY + buf.cursorY;

const liveMarker = (marker) => !!marker && !marker.isDisposed && marker.line >= 0;

function disposeAnchor(anchor) {
  try { anchor?.marker?.dispose(); } catch { /* ignore */ }
}

/// 会话上的行模型。histBuf 被外部直接改写(命令块回滚等)时以它为准重建,来源未知按键盘输入处理。
function lineOf(s) {
  const text = s.histBuf || '';
  if (!s.cmdLine || s.cmdLine.text !== text) {
    disposeAnchor(s.cmdLine?.anchor);
    s.cmdLine = createLine();
    if (text) Object.assign(s.cmdLine, { text, started: true, typed: true });
  }
  return s.cmdLine;
}

/// 新行开始时的锚点:提示符结束位置(光标所在行与列)和此刻的提示符文字。
/// 上一次回车的回显还没到(连续输入、非 bracketed 的多行粘贴)时,光标还停在
/// 上一条命令所在行,锚点不可信:记为 chained,判定时到之后的行里找"提示符 + 命令"。
function anchorNewLine(s) {
  const term = s.term;
  if (!canVerify(term) || term.buffer.active?.type === 'alternate') return null;
  const buf = term.buffer.normal;
  const marker = term.registerMarker(0);
  if (!marker) return null;
  const enter = s.cmdEnterMarker;
  const chained = liveMarker(enter) && cursorRow(buf) <= enter.line;
  const startCol = buf.cursorX;
  return { marker, startCol, chained, promptText: buf.getLine(marker.line)?.translateToString(false, 0, startCol) ?? '' };
}

function lineHooks(s) {
  return {
    onStart: (line) => { line.anchor = anchorNewLine(s); },
    onSubmit: (item) => submitTypedLine(s, item),
    onAbort: disposeAnchor,
  };
}

export function consumeCommandKeys(s, d) {
  if (s.inAltScreen) return;
  const line = lineOf(s);
  feedLine(line, d, lineHooks(s));
  s.histBuf = line.text;
  // 控制字符(回车/退格/Tab/Ctrl+* )与转义序列(方向键、Esc、粘贴帧)都会让这一行
  // 不再可信或改写屏幕,建议立刻收起;只有普通字符输入才重算。
  if (/[\x00-\x1f\x7f\x1b]/.test(d)) hideGhost(s);
  else refreshGhost(s);
}

/// 回车提交。输出采集立即开始(输出可能先于判定到达),lastCmd 却要等判定通过
/// 才写入 —— 判定前它可能是一条没回显的密码。
function submitTypedLine(s, item) {
  const term = s.term;
  const verify = canVerify(term);
  if (verify && term.buffer.active?.type !== 'alternate') {
    try { s.cmdEnterMarker?.dispose(); } catch { /* ignore */ }
    s.cmdEnterMarker = term.registerMarker(0) || null;
  }
  const text = item.text.trim();
  const instant = item.trusted && !item.typed && !item.dirty;
  const prev = { lastCmd: s.lastCmd, lastOutput: s.lastOutput, collectOutput: s.collectOutput, collection: commandCollections.get(s) };
  const collection = beginCommandCollection(s, instant || (!verify && !item.dirty) ? text : '');
  const entry = { item, text, anchor: item.anchor, collection, prev, at: Date.now(), scanOffset: null, scanBudget: SCAN_LIMIT };
  // 空行回车只开启新的采集;脏行的模型文本可以是空的(↑ 调出的命令只在屏幕上)
  if (!text && !item.dirty) { disposeAnchor(entry.anchor); return; }
  if (!verify) { settleCommand(s, entry, item.dirty ? null : text); return; }
  (s.cmdPending ||= []).push(entry);
  drainCommands(s);
}

/// 记录或放弃一条提交。放弃(没校验到回显)时,本次回车之后的输出仍属于上一条
/// 命令(如 sudo apt update 输入密码后的输出),采集回滚并接上。
function settleCommand(s, entry, verdict) {
  disposeAnchor(entry.anchor);
  const current = commandCollections.get(s) === entry.collection;
  if (verdict) {
    const cmd = verdict.trim();
    if (current) s.lastCmd = cmd;
    addCommandHistory(s, cmd);
    return;
  }
  if (!current) return;
  const prev = entry.prev;
  s.lastCmd = prev.lastCmd;
  s.lastOutput = prev.collectOutput ? ((prev.lastOutput || '') + (s.lastOutput || '')).slice(-6000) : prev.lastOutput;
  s.collectOutput = prev.collectOutput;
  if (prev.collection) commandCollections.set(s, prev.collection);
  else commandCollections.delete(s);
}

/// 按提交顺序逐条判定;队首没到判定时机就等下一次换行 / 写入解析完 / 超时。
/// 等待上限从各自提交时算起,一条没回显的行不会把后面每一条都再拖一个周期。
function drainCommands(s) {
  const queue = s.cmdPending;
  if (!queue?.length) return;
  const now = Date.now();
  while (queue.length) {
    const entry = queue[0];
    const verdict = judgeCommand(s, entry, now - entry.at >= ECHO_TIMEOUT);
    if (verdict === undefined) break;
    queue.shift();
    settleCommand(s, entry, verdict);
  }
  clearTimeout(s.cmdTimer);
  s.cmdTimer = queue.length ? setTimeout(() => drainCommands(s), Math.max(20, queue[0].at + ECHO_TIMEOUT - Date.now())) : null;
}

/// 返回要记录的命令文本;null = 不记;undefined = 还没到判定时机。
function judgeCommand(s, entry, timedOut) {
  const { item, anchor } = entry;
  if (item.trusted && !item.typed && !item.dirty) return entry.text;
  if (!anchor || item.lost || !liveMarker(anchor.marker)) return null;
  const term = s.term;
  const buf = term.buffer.normal;
  const cur = cursorRow(buf);
  const needle = normalizeSpace(firstCommandLine(item.text));
  if (!anchor.chained) {
    const row = anchor.marker.line;
    const end = logicalLineEnd(buf, row);
    if (cur <= end && !timedOut) return undefined;
    const region = readCommandFromBuffer(buf, row, anchor.startCol, term.cols) ?? '';
    if (item.dirty) return readDirtyCommand(buf, entry, row, region);
    // 锚点在行首 = 开始输入时提示符还没出现。行首的文字可能是程序关闭回显之前
    // tty 替它回显的密码(sudo 启动慢时提前敲好),这种行只认"提示符 + 命令"
    if (anchor.startCol > 0 && normalizeSpace(region).startsWith(needle)) return entry.text;
    if (endsWithCommand(readCommandFromBuffer(buf, row, 0, term.cols) ?? '', needle)) return entry.text;
    // 回显不在锚点行:提示符是在输入之后才出现的(边输出边敲),转为向后查找
    anchor.chained = true;
    entry.scanOffset = end + 1 - row;
  }
  if (item.dirty) return null;
  if (scanForEcho(s, entry, needle, cur)) return entry.text;
  return timedOut ? null : undefined;
}

/// 含导航/补全键的行:命令以屏幕为准。提示符必须没变(Ctrl+R 搜索界面、重绘过的
/// 行读不准),多行与行首锚点不读;模型里第一次变脏前的文字必须是屏幕命令的开头。
function readDirtyCommand(buf, entry, row, region) {
  const { item, anchor } = entry;
  if (item.text.includes('\n') || anchor.startCol === 0) return null;
  const prompt = buf.getLine(row)?.translateToString(false, 0, anchor.startCol) ?? '';
  if (prompt !== anchor.promptText) return null;
  const cmd = region.trim();
  // 只有星号:pwfeedback 的密码提示下误按了方向键或 Tab
  if (!cmd || /^\*+$/.test(cmd)) return null;
  const clean = normalizeSpace(item.cleanPrefix);
  return !clean || normalizeSpace(cmd).startsWith(clean) ? cmd : null;
}

/// 在锚点之后已经结束的行里找"提示符 + 命令"(只看光标之上的完整行),增量推进,
/// 最多 SCAN_LIMIT 行。偏移相对锚点 marker 保存,不受回滚区裁剪影响。
function scanForEcho(s, entry, needle, cur) {
  const buf = s.term.buffer.normal;
  const base = entry.anchor.marker.line;
  if (entry.scanOffset == null) entry.scanOffset = logicalLineEnd(buf, base) + 1 - base;
  let row = base + entry.scanOffset;
  while (row < cur && entry.scanBudget > 0) {
    const end = logicalLineEnd(buf, row);
    if (end >= cur) break;
    if (endsWithCommand(readCommandFromBuffer(buf, row, 0, s.term.cols) ?? '', needle)) return true;
    entry.scanBudget -= end + 1 - row;
    row = end + 1;
  }
  entry.scanOffset = row - base;
  return false;
}

/// 连接重建、会话关闭时丢弃未完成的行与未判定的提交(新 shell 与它们无关)。
function resetCommandCapture(s) {
  disposeAnchor(s.cmdLine?.anchor);
  s.cmdLine = null;
  s.histBuf = '';
  for (const entry of s.cmdPending || []) disposeAnchor(entry.anchor);
  s.cmdPending = [];
  clearTimeout(s.cmdTimer);
  s.cmdTimer = null;
  try { s.cmdEnterMarker?.dispose(); } catch { /* ignore */ }
  s.cmdEnterMarker = null;
}

// 备用屏幕切换边界。进入时清一次行模型:切换序列被解析前的一瞬间敲下的按键
// 已不可能属于命令行,丢弃最干净。退出不需要清:TUI 期间的按键从未入模型。
export function setAltScreen(s, on) {
  if (s.inAltScreen === on) return;
  s.inAltScreen = on;
  // 进出全屏 TUI 时命令行语义都变了:灰字立刻收起,退出后重新输入再提示
  hideGhost(s);
  if (on) {
    disposeAnchor(s.cmdLine?.anchor);
    s.cmdLine = null;
    s.histBuf = '';
  }
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  acceptGhost,
  addCommandHistory,
  anchorNewLine,
  beginCommandCollection,
  canVerify,
  clearGhostHistory,
  computeGhost,
  consumeCommandKeys,
  cursorRow,
  disposeAnchor,
  drainCommands,
  ensureGhostEl,
  ghostBlocked,
  ghostCell,
  ghostCursorGap,
  ghostHistoryOf,
  ghostHostKey,
  ghostPrefix,
  ghostSnippets,
  hideAllGhosts,
  hideGhost,
  inlineSuggestOn,
  isQuickGhostSession,
  judgeCommand,
  lineHooks,
  lineOf,
  liveMarker,
  placeGhost,
  readDirtyCommand,
  refreshGhost,
  refreshInlineSuggest,
  rememberGhostHistory,
  resetCommandCapture,
  scanForEcho,
  setAltScreen,
  settleCommand,
  submitTypedLine,
  syncGhostPosition,
});
