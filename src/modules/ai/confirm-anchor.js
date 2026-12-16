import { $, state } from '../core.js';


/// 确认卡是否正挂在底部锚定槽（且属于当前过程视窗的线程×回合）。
export function confirmAnchorAwaiting(root) {
  const anchor = $('#ai-confirm-anchor');
  if (!anchor || anchor.classList.contains('hidden')) return false;
  if (!anchor.querySelector?.('.ai-confirm-context')) return false;
  // 新登记表按线程归属判定（旧式单测直接挂 DOM 时 ownerKey 未设，退回回合 token 判定）
  if (anchor.__ownerKey != null) {
    const rootKey = root?.__threadId || '__global__';
    if (anchor.__ownerKey !== rootKey) return false;
  }
  const owner = anchor.__turn;
  return !owner || !root?.__turn || owner === root.__turn;
}


const CONFIRM_ANCHOR_GLOBAL = '__global__';

const confirmAnchorKey = (threadId) => threadId || CONFIRM_ANCHOR_GLOBAL;


/// 切会话后同步底部确认卡槽：只挂当前活动线程登记的待确认卡，其余线程的留在登记表里
/// （节点保留事件监听，切回仍可继续审批；切走不串台）。
export function syncConfirmAnchorForActiveThread() {
  const anchor = $('#ai-confirm-anchor');
  if (!anchor) return;
  const pending = anchor.__pending;
  if (!pending || typeof pending.get !== 'function') return;
  const key = confirmAnchorKey(state.activeThreadId);
  const entry = pending.get(key);
  if (entry && Array.isArray(entry.nodes) && entry.nodes.length) {
    anchor.replaceChildren(...entry.nodes);
    anchor.__ownerKey = key;
    anchor.__threadId = entry.threadId || null;
    anchor.__turn = entry.turn || null;
    anchor.classList.remove('hidden');
  } else {
    anchor.replaceChildren();
    anchor.classList.add('hidden');
    anchor.__ownerKey = null;
    anchor.__threadId = null;
    anchor.__turn = null;
  }
}


/// 清空 / 删除会话时彻底释放它名下的待确认卡（不影响其他线程当前挂着的卡）。
export function releaseConfirmAnchor(threadId = null) {
  const anchor = $('#ai-confirm-anchor');
  if (!anchor) return;
  const pending = anchor.__pending;
  const key = confirmAnchorKey(threadId);
  if (pending && typeof pending.delete === 'function') pending.delete(key);
  if (anchor.__ownerKey === key || (threadId && anchor.__threadId === threadId)) {
    anchor.replaceChildren();
    anchor.classList.add('hidden');
    anchor.__ownerKey = null;
    anchor.__threadId = null;
    anchor.__turn = null;
  }
}
