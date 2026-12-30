// 终端域子模块:layout
import { activeTab, state } from '../core.js';
import { planGrid } from '../terminal-layout.js';
import { disposeRdpPane } from '../rdp.js';
import { disposeVncPane } from '../vnc.js';
import { hub } from './hub.js';

/// 远程桌面窗格(RDP / VNC)共用同一套布局、焦点、关闭与回收规则,
/// 只有"连接语义与输入映射"按 kind 分叉到 rdp.js / vnc.js。
const isDesktopKind = (kind) => kind === 'rdp' || kind === 'vnc';

function desktopPanesIn(tab) {
  return tab ? [...tab.panes.values()].filter((p) => isDesktopKind(p.kind)) : [];
}

function disposeDesktopPane(pane) {
  if (pane?.kind === 'vnc') disposeVncPane(pane);
  else if (pane?.kind === 'rdp') disposeRdpPane(pane);
}

export function paneOwner(paneId, tabId) {
  if (tabId) return state.tabs.get(tabId)?.panes.has(paneId) ? state.tabs.get(tabId) : null;
  return [...state.tabs.values()].find((tab) => tab.panes.has(paneId)) || null;
}

// 布局树里的窗格(叶子)数量
export function leafCount(node) {
  if (!node) return 0;
  if (isLeaf(node)) return 1;
  return leafCount(node.a) + leafCount(node.b);
}

export function rebalanceRatios(node) {
  if (!node || isLeaf(node)) return node;
  node.ratio = 0.5; // 关闭窗格后重新均分,避免残留比例导致某侧过窄
  node.a = rebalanceRatios(node.a);
  node.b = rebalanceRatios(node.b);
  return node;
}

export function leaf(paneId) { return { type: 'leaf', paneId }; }

export function isLeaf(n) { return !!n && n.type === 'leaf'; }

export function findLeafPath(node, paneId, path = []) {
  if (!node) return null;
  if (isLeaf(node)) return node.paneId === paneId ? path : null;
  const l = findLeafPath(node.a, paneId, [...path, 'a']);
  if (l) return l;
  return findLeafPath(node.b, paneId, [...path, 'b']);
}

export function nodeAt(node, path) {
  let cur = node;
  for (const k of path) cur = cur[k];
  return cur;
}

export function replaceAt(path, fn) {
  if (!path.length) { state.layout = fn(state.layout); return; }
  const parentPath = path.slice(0, -1);
  const key = path[path.length - 1];
  const parent = nodeAt(state.layout, parentPath);
  parent[key] = fn(parent[key]);
}

/// 在指定锚点叶子右侧插入新窗格叶子(水平切分);无布局时作为根叶子返回,
/// 锚点缺失或不在当前树中时退回包裹根节点,由调用方自行决定锚点回退顺序与比例。
export function insertPaneIntoLayout(layout, paneId, { anchorPaneId = null, ratio = 0.5, type = 'h' } = {}) {
  const newLeaf = leaf(paneId);
  if (!layout) return newLeaf;
  const path = anchorPaneId ? findLeafPath(layout, anchorPaneId) : null;
  const split = (node) => ({ type, ratio, a: node, b: newLeaf });
  if (!path || !path.length) return split(layout);
  const parent = nodeAt(layout, path.slice(0, -1));
  const key = path.at(-1);
  parent[key] = split(parent[key]);
  return layout;
}

// 空窗格判定必须看窗格对象上的 sessionId —— 布局叶节点不持有该字段
// (此前读 node.sessionId 恒为 undefined,导致"永远存在空窗格",
//  新会话复用首个窗格并把已有会话的终端 DOM 清掉)。
export function firstEmptyLeaf(node, tab = activeTab()) {
  if (!node || !tab) return null;
  if (isLeaf(node)) {
    const pane = tab.panes.get(node.paneId);
    // 文件分屏 / 桌面窗格不是"空窗格":新会话绝不复用它们的格子
    return pane && !pane.sessionId && pane.kind !== 'file' && !isDesktopKind(pane.kind) ? node.paneId : null;
  }
  return firstEmptyLeaf(node.a, tab) || firstEmptyLeaf(node.b, tab);
}

export function paneIdsInOrder(tab) {
  const out = [];
  (function walk(n) {
    if (!n) return;
    if (isLeaf(n)) { if (tab.panes.has(n.paneId)) out.push(n.paneId); return; }
    walk(n.a); walk(n.b);
  })(tab.layout);
  return out;
}

export function buildGrid(paneIds, dir) {
  const { width, height } = hub.layoutDimensions();
  return planGrid(paneIds, width, height, dir).layout;
}

export function activeLeafPaneId() {
  if (state.activePaneId) {
    const p = state.panes.get(state.activePaneId);
    // "空窗格复用"只认终端空窗格;文件分屏 / RDP 桌面有自己的内容,绝不能被新会话顶掉
    if (p && !p.sessionId && p.kind !== 'file' && !isDesktopKind(p.kind)) return state.activePaneId;
  }
  const s = state.sessions.get(state.activeId);
  if (s && s.paneId) return s.paneId;
  const first = firstLeafPaneId(state.layout);
  return first;
}

/// 解析"用户此刻看着的那个窗格"(关闭操作的靶子)。
/// 不能用 activeLeafPaneId():它为了"分屏时复用空窗格"而**优先返回空窗格**,
/// 用作关闭靶子就会把旁边的空窗格关掉、留下用户正用的那个 —— 与直觉相反。
/// 定序:DOM 焦点标记 > 活动会话 > 记下的空窗格 > 首个。
export function focusedPaneId() {
  const tab = activeTab();
  if (!tab || !tab.layout) return null;
  // 1) DOM 上有 focused 标记的窗格(点过/正在输入的)
  const el = document.querySelector('.term-pane.focused');
  if (el && el.dataset.pane && tab.panes.has(el.dataset.pane)) return el.dataset.pane;
  // 2) 活动会话所在窗格
  const s = state.sessions.get(state.activeId);
  if (s && s.paneId && s.tabId === tab.id && tab.panes.has(s.paneId)) return s.paneId;
  // 3) 记下的空窗格(用户刚点过的),最后退回首个
  if (tab.activePaneId && tab.panes.has(tab.activePaneId)) return tab.activePaneId;
  return firstLeafPaneId(tab.layout);
}

/// 「关闭当前窗格」/ ⌘W 关闭的就是焦点窗格,与命令名一致(同类终端都如此)。
/// 曾经优先关空窗格(当年分屏会先生成"选择主机"的空窗格),现在分屏直接复用
/// 当前主机,空窗格自己也有 ✕,不再需要特殊照顾。
export function pickPaneToClose(tab) {
  if (tab.id === state.activeTabId) return focusedPaneId();
  return tab.activePaneId && tab.panes.has(tab.activePaneId) ? tab.activePaneId : firstLeafPaneId(tab.layout);
}

export function firstLeafPaneId(node) {
  if (!node) return null;
  if (isLeaf(node)) return node.paneId;
  return firstLeafPaneId(node.a) || firstLeafPaneId(node.b);
}

/// 从指定标签的布局树里摘除一个窗格(作用于 tab 对象,不受当前活动标签影响)
export function removePaneFromTab(tab, paneId) {
  if (!tab || !tab.layout) return;
  const path = findLeafPath(tab.layout, paneId);
  if (!path) return;
  const setAt = (node, p, val) => {
    if (!p.length) return val;
    const [k, ...rest] = p;
    node[k] = setAt(node[k], rest, val);
    return node;
  };
  tab.layout = setAt(tab.layout, path, null);
  const collapse = (node) => {
    if (node === null || isLeaf(node)) return node;
    const a = collapse(node.a); const b = collapse(node.b);
    if (a === null) return b;
    if (b === null) return a;
    node.a = a; node.b = b;
    return node;
  };
  tab.layout = collapse(tab.layout);
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  activeLeafPaneId,
  buildGrid,
  desktopPanesIn,
  disposeDesktopPane,
  findLeafPath,
  firstEmptyLeaf,
  firstLeafPaneId,
  focusedPaneId,
  insertPaneIntoLayout,
  isDesktopKind,
  isLeaf,
  leaf,
  leafCount,
  nodeAt,
  paneIdsInOrder,
  paneOwner,
  pickPaneToClose,
  rebalanceRatios,
  removePaneFromTab,
  replaceAt,
});
