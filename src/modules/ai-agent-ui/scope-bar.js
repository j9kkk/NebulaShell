// 输入框左下角主机范围底栏触发钮（#ai-scope-trigger）与延迟/失败原因格式化辅助。
import { $ } from '../core.js';

/// 延迟色阶与 monitor.js 同源：<75ms 绿 / 75–199ms 黄 / ≥200ms 红。
export function latencyTier(ms) {
  if (ms == null) return '';
  if (ms < 75) return 'lat-ok';
  if (ms < 200) return 'lat-mid';
  return 'lat-bad';
}

/// 延迟读数：<1ms 显「<1ms」（Math.round 会给出误导性的「0ms」），其余取整毫秒。
export function fmtLinkLatency(ms) {
  if (ms == null) return '';
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  if (n < 1) return '<1ms';
  return `${Math.round(n)}ms`;
}

// 行内失败原因只留一句短话（悬停看全文）：IPC 的报错常常是 「Error: connect ECONNREFUSED 10.0.1.11:22 — retry 3/3 failed」，原样塞进行 会把主机名和行尾「重连」挤到看不见。
export function shortReason(text, limit = 40) {
  // 只在 JS 里截到「句子」级别，具体显示多宽交给 CSS（.ai-pick-host-meta 自带 ellipsis，360 档 132px / 260 档 78px）；全文永远在行内 title 上。
  const one = String(text || '').replace(/^Error:\s*/i, '').split(/[\r\n]/)[0].trim();
  if (!one) return '连接失败';
  return one.length > limit ? `${one.slice(0, limit)}…` : one;
}

/// 输入框左下角主机范围钮：文案 = hostSummary（未选主机 / 主机名 / N 台可操作）。
export function updateTargetBar(view) {
  const trigger = $('#ai-scope-trigger');
  if (!trigger) return;
  if (!view) {
    trigger.disabled = true;
    return;
  }
  trigger.disabled = false;
  const isEmpty = view.kind === 'chat' || !view.count;
  trigger.dataset.empty = isEmpty ? 'true' : 'false';
  trigger.dataset.tone = view.tone || 'idle';
  trigger.dataset.count = String(view.count || 0);
  trigger.title = `${view.ariaLabel || '会话主机范围'}\n点击选择或修改本会话允许操作的主机范围`;
  trigger.setAttribute('aria-label', view.ariaLabel || '会话主机范围');
  const summaryText = view.hostSummary || view.displayName || '未选主机';
  // 多机摘要在内核里叫「N 台可操作」；触发钮按设计稿显「N 台主机」， 极窄档（<294px 面板）再降一级只留「N 台」。抽屉/提示文案仍沿用内核原始摘要。
  const multi = /^(\d+)\s*台可操作$/.exec(summaryText);
  const fullLabel = multi ? `${multi[1]} 台主机` : summaryText;
  // 单机：底栏要能直接读出「这台现在怎么样」——延迟或已断开，而不是只挂一个点。
  const singleName = view.kind === 'single' ? (view.hostLabel || view.singleHost?.name || summaryText) : '';
  const singleLink = view.kind === 'single' ? view.singleLink : null;
  // 底栏状态字与主机名分开两个 span：主机名可截断，状态字（延迟 / 已断开）必须完整。 早先把两者拼成一个字符串，360 面板下 flex 预算不够，截断先砍掉的是「28ms」， 结果「这台现在怎么样」这个唯一信息反而看不见了。
  let nameText = fullLabel;
  let latText = '';
  let latCls = 'ai-scope-lat';
  if (singleName && singleLink) {
    nameText = singleName;
    if (singleLink.status === 'disconnected') { latText = '已断开'; latCls += ' is-bad'; }
    else if (singleLink.status === 'connecting') { latText = '连接中…'; latCls += ' is-wait'; }
    else if (singleLink.status === 'connected' && singleLink.latencyMs != null) {
      latText = fmtLinkLatency(singleLink.latencyMs);
      latCls += ' ' + latencyTier(singleLink.latencyMs);
    }
  }
  const name = $('#ai-scope-name');
  if (name) name.textContent = nameText;
  const latEl = $('#ai-scope-lat');
  if (latEl) {
    latEl.hidden = !latText;
    latEl.textContent = latText;
    latEl.className = latCls;
    const singleDetail = singleLink?.errorDetail || singleLink?.error || '';
    latEl.title = latText
      ? (singleLink?.status === 'disconnected' && singleDetail
        ? `当前连接：已断开（${singleDetail}）`
        : `当前连接：${latText.replace('…', '')}`)
      : '';
  }
  const shortEl = $('#ai-scope-short');
  if (shortEl) {
    // 极窄档放不下「主机名 + 延迟」：只留主机名，状态仍由圆点与 title 承载。
    shortEl.textContent = singleName || (multi ? `${multi[1]} 台` : fullLabel);
    shortEl.hidden = false;
  }
  // 状态点只在「范围非空」时出现:颜色严格跟随实时连接态
  // (已连接 → 绿 --ok-color / 连接中 → 黄 / 断连 → 红 --danger)。
  // 点只画点、永不写字：单机的「已断开 / 连接中… / 28ms」已经由 #ai-scope-lat
  // 单独输出，两处都写会在 360 档把文字顶出触发钮、压住右侧模式钮。
  // 多机的句子交给 title 与阻塞条，触发钮本身只留一个 6px 圆点。
  const status = $('#ai-scope-status');
  if (status) {
    const showDot = !isEmpty;
    status.hidden = !showDot;
    status.textContent = '';
    status.dataset.tone = view.tone || 'idle';
    status.title = showDot ? (view.statusText || '') : '';
  }
  // 环境徽标：独立于实时连接状态圆点（#ai-scope-status 的 --ok-color/--danger 语义）。 范围内只要有 prod/生产标签的主机就挂一枚，绝不占用/改写状态点的颜色与文案。
  const envTag = $('#ai-scope-tag');
  if (envTag) {
    const tagsOf = (h) => (Array.isArray(h?.tags) ? h.tags.map((t) => String(t).trim().toLowerCase()) : []);
    const isProd = (Array.isArray(view.hosts) ? view.hosts : [])
      .some((h) => tagsOf(h).some((t) => /^(prod|prd|production|生产|线上|正式)$/.test(t)));
    const showTag = !isEmpty && isProd;
    envTag.hidden = !showTag;
    envTag.textContent = showTag ? 'prod' : '';
    envTag.title = showTag ? '范围内包含生产主机（标签含生产类标记）：写操作会更保守' : '';
  }
}

/// #ai-scope-menu 的锚点:输入区一体外框 `.ai-composer`。
/// 贴在 composer 上方、左右与输入区边界对齐，宽度也跟 composer 走 —— 260px 极窄面板下浮层不会比输入框更宽。
function composerAnchorEl() {
  const node = $('#rp-ai .ai-composer') || $('#ai-scope-trigger')?.closest?.('.ai-composer');
  return node || $('#ai-scope-trigger');
}
const SCOPE_MENU_MIN_W = 216;
const SCOPE_MENU_GAP = 8;

export function positionScopeMenu() {
  const menu = $('#ai-scope-menu');
  const anchor = composerAnchorEl();
  if (!menu || !anchor || typeof menu.getBoundingClientRect !== 'function') return null;
  const rect = anchor.getBoundingClientRect?.();
  if (!rect) return null;
  const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
  const margin = 8;
  // 与 .ai-composer 等宽（不再锁 320px）：360px 面板下弹框必须与输入区同宽， 只有窄于最小可读宽度或撞到视口时才收敛。
  const width = Math.min(Math.max(SCOPE_MENU_MIN_W, Math.round(rect.width)), Math.max(SCOPE_MENU_MIN_W, vw - margin * 2));
  menu.style.width = `${width}px`;
  const height = menu.offsetHeight || 360;
  let top = rect.top - SCOPE_MENU_GAP - height;
  if (top < margin) top = Math.min(rect.bottom + SCOPE_MENU_GAP, Math.max(margin, vh - margin - height));
  const left = Math.max(margin, Math.min(rect.left, Math.max(margin, vw - margin - width)));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  return { left, top, width, height };
}

/// 这次点击是否来自指定菜单/触发钮内部。
export function clickFromMenu(event, ids) {
  const path = typeof event?.composedPath === 'function' ? event.composedPath() : [];
  if (path.some((node) => node && ids.includes(node.id))) return true;
  return ids.some((id) => !!event?.target?.closest?.(`#${id}`));
}

