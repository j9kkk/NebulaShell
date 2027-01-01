// 主机一键「开启 AI 新会话」编排器：
// 校验协议与权限 → 收起历史抽屉/范围菜单并展开 AI 面板 → 严格复用干净空会话或新建独立会话
// → 0ms 刷新引导卡与聚焦输入框 → 代次守卫下异步建立/复用独立 AiLink 连接。
import { $, state, toast } from '../core.js';
import {
  defaultExecModeOf, hostKeyOf, hostLabelOf, setThreadScope, threadScope,
} from '../../shared/ai-target-state.js';
import {
  activeAiThread, closeAiDrawer, createAiThread, ensureDefaultAiThread, focusAiInput,
  isAiDrawerOpen, refreshThreadUi, scheduleThreadPersist, threadBusy,
} from '../ai.js';
import { getComposerChips, getComposerText } from '../ai-composer.js';
import { resetScopeGuards } from '../ai-agent-run.js';
import { closeTargetMenu } from '../ai-agent-ui.js';
import {
  beginThreadScopeChange, getLinkState, isThreadScopeTokenCurrent, linkHost,
  reviveLink, threadAlive,
} from '../ai-links.js';
import { setRightPanel } from '../right-panel.js';

export function isHostSshAiSupported(host) {
  if (!host || typeof host !== 'object') return false;
  const proto = String(host.protocol || 'ssh').toLowerCase();
  return proto !== 'rdp' && proto !== 'vnc';
}

function findTargetHost(hostId) {
  const raw = String(hostId || '').trim();
  if (!raw || !Array.isArray(state.hosts)) return null;
  return state.hosts.find((h) => h && (h.id === raw || hostKeyOf(h) === raw)) || null;
}

function hasLiveComposerContent(thread) {
  if (String(thread?.draft || '').trim().length > 0) return true;
  const input = $('#ai-input');
  if (!input) return false;
  if (String(getComposerText(input) || '').trim().length > 0) return true;
  const chips = getComposerChips(input);
  return Array.isArray(chips) && chips.length > 0;
}

function canReuseEmptyThread(thread, hostKey) {
  if (!thread || threadBusy(thread) || thread.pendingConfirm || thread.__deleting) return false;
  if ((thread.history?.length || 0) > 0) return false;
  if ((thread.entries?.length || 0) > 0) return false;
  if (hasLiveComposerContent(thread)) return false;
  const scope = threadScope(thread, state.hosts);
  return scope.length === 0 || (scope.length === 1 && scope[0] === hostKey);
}

/// 从主机入口一键开启并绑定目标主机的 AI 新会话。
/// 同步阶段完成面板展开、会话就绪与输入框聚焦（0ms 可打字），后台异步建链并带代次防串台。
export async function startAiThreadForHost(hostId, { triggerEl = null } = {}) {
  const host = findTargetHost(hostId);
  if (!host) {
    toast('目标主机不存在', 'error');
    return null;
  }
  const hostName = hostLabelOf(host);
  if (!isHostSshAiSupported(host)) {
    toast('远程桌面主机不支持 AI 命令执行', 'warn');
    return null;
  }
  if (host.aiAccess === 'deny') {
    toast(`${hostName} 已禁止 AI 访问`, 'warn');
    return null;
  }
  const hostKey = hostKeyOf(host);
  if (!hostKey) {
    toast('主机标识无效', 'error');
    return null;
  }

  // 先收起可能遮挡对话区的历史抽屉与主机范围菜单，再切到 AI 页签。
  if (isAiDrawerOpen()) closeAiDrawer();
  closeTargetMenu();
  setRightPanel(true, 'ai');

  ensureDefaultAiThread();
  const cur = activeAiThread();
  let thread;
  if (canReuseEmptyThread(cur, hostKey)) {
    thread = cur;
    const curScope = threadScope(thread, state.hosts);
    if (curScope.length === 0) {
      setThreadScope(thread, [hostKey], state.hosts, defaultExecModeOf(state.settings));
      thread.hostId = hostKey;
      thread.hostName = hostName;
      resetScopeGuards(thread);
    }
  } else {
    thread = createAiThread({
      scope: [hostKey],
      hostId: hostKey,
      hostName,
      title: '新对话',
    });
  }

  const token = beginThreadScopeChange(thread);
  refreshThreadUi();
  focusAiInput(triggerEl);

  const linkSt = getLinkState(hostKey);
  let res;
  try {
    res = linkSt?.status === 'connected'
      ? await linkHost(thread, hostKey)
      : await reviveLink(thread, hostKey, { force: false });
  } catch (err) {
    res = { ok: false, error: String(err?.message || err || '连接失败') };
  }

  if (!isThreadScopeTokenCurrent(thread, token) || !threadAlive(thread)) {
    return thread;
  }
  if (!res?.ok && !res?.cancelled) {
    const reason = String(res?.error || '连接失败').trim() || '连接失败';
    toast(`${hostName} 连接失败：${reason}`, 'error');
  }
  refreshThreadUi();
  scheduleThreadPersist(thread);
  return thread;
}
