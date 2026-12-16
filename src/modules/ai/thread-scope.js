import { activeAiThread } from './threads.js';
import { aiBridge } from './bridge.js';
import { $, state } from '../core.js';
import { threadScope } from '../../shared/ai-target-state.js';


export function ensureThreadForSession() {
  return aiBridge.ensureDefaultAiThread();
}


export function refreshThreadScopeChips(thread = activeAiThread()) {
  if (!thread) return;
  const container = thread.containerEl || thread.container || $('#ai-messages');
  if (!container || typeof container.querySelectorAll !== 'function') return;
  const scopeSet = new Set(threadScope(thread, state.hosts));
  for (const chip of container.querySelectorAll('.ai-msg-chip[data-host-key]')) {
    const key = chip.dataset.hostKey;
    if (key && !scopeSet.has(key)) {
      chip.dataset.out = 'true';
      chip.title = '已移出范围';
    } else {
      delete chip.dataset.out;
      chip.removeAttribute('title');
    }
  }
}
