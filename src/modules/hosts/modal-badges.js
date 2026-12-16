// 主机弹窗折叠头摘要与「已配 N 项」徽标。
import { $ } from '../core.js';
import { hostForm } from './modal-state.js';
import { normalizeProtocol } from './protocols.js';

const DEFAULT_HOST_GROUP = '我的主机';

/// RDP「显示与体验」11 个开关的出厂值:徽标只统计被用户改过的项
const RDP_TOGGLE_DEFAULTS = {
  'rdp-clipboard': true,
  'rdp-egfx': true,
  'rdp-compress': true,
  'rdp-font-smoothing': true,
  'rdp-composition': true,
  'rdp-wallpaper': true,
  'rdp-theming': true,
  'rdp-cursor-shadow': true,
  'rdp-drag-contents': true,
  'rdp-menu-animations': false,
  'rdp-window-animations': false,
};

function countRdpToggleDiffs() {
  let diffs = 0;
  for (const [id, dflt] of Object.entries(RDP_TOGGLE_DEFAULTS)) {
    const el = $('#' + id);
    if (!el) continue;
    if (Boolean(el.checked) !== dflt) diffs += 1;
  }
  return diffs;
}

function setAccordionBadge(el, count) {
  if (!el) return;
  if (count > 0) {
    el.textContent = `已配 ${count} 项`;
    el.hidden = false;
    el.classList.remove('hidden');
  } else {
    el.hidden = true;
    el.classList.add('hidden');
  }
}

/// 折叠头右侧摘要 + 「已配 N 项」徽标:只统计用户显式配过的项,N=0 时隐藏徽标
export function syncHostAccordionBadges() {
  const protocol = normalizeProtocol($('#host-protocol')?.value);

  // 分组与标签:分组、标签、运维备注三项
  const group = ($('#host-group')?.value || '').trim();
  const metaParts = [];
  let metaCount = 0;
  if (group && group !== DEFAULT_HOST_GROUP) {
    metaCount += 1;
    metaParts.push(group);
  }
  if (hostForm.tags.length > 0) {
    metaCount += 1;
    const tagText =
      hostForm.tags.length === 1 ? hostForm.tags[0] : `${hostForm.tags[0]} +${hostForm.tags.length - 1}`;
    // 标签与分组同名时不重复念一遍(「生产 · 生产」)
    if (!metaParts.includes(tagText)) metaParts.push(tagText);
  }
  if (($('#host-ops-note')?.value || '').trim()) metaCount += 1;
  const metaSummary = $('#acc-meta-summary');
  if (metaSummary) metaSummary.textContent = metaParts.length > 0 ? metaParts.join(' · ') : '默认分组 · 无标签';
  setAccordionBadge($('#acc-meta-badge'), metaCount);

  // 高级连接选项:跳板链 + 当前协议下真正生效的高级项
  const advParts = [];
  let advCount = 0;
  if (hostForm.jumpIds.length > 0) {
    advCount += 1;
    advParts.push(`跳板机 ×${hostForm.jumpIds.length}`);
  }
  // 空态摘要按协议分流,别在 RDP/VNC 下念只有 SSH 才有的功能
  let advDefault = '跳板机 · 录制 · AI 访问';
  if (protocol === 'ssh') {
    if (($('#host-initcmd')?.value || '').trim()) {
      advCount += 1;
      advParts.push('连接后执行');
    }
    const log = $('#host-sessionlog')?.value || 'default';
    if (log !== 'default') {
      advCount += 1;
      advParts.push(log === 'always' ? '总是录制' : '不录制');
    }
    const ai = $('#host-aiaccess')?.value || 'default';
    if (ai !== 'default') {
      advCount += 1;
      advParts.push(ai === 'manual' ? 'AI 仅手动' : 'AI 禁止');
    }
  } else if (protocol === 'rdp') {
    advDefault = '帧率 · 分辨率 · 显示体验';
    const rate = $('#host-frame-rate')?.value;
    if (rate && rate !== '30') {
      advCount += 1;
      advParts.push(rate === 'auto' ? '自适应帧率' : `帧率 ${rate}`);
    }
    const res = $('#rdp-resolution')?.value;
    if (res && res !== 'auto') {
      advCount += 1;
      advParts.push(String(res).replace('x', '×'));
    }
    // RDP「显示与体验」非默认项全部计入徽标,否则配置后徽标错误隐藏
    const quality = $('#rdp-quality')?.value;
    if (quality && quality !== 'auto') {
      advCount += 1;
      advParts.push('画质预设');
    }
    const scale = $('#rdp-scale')?.value;
    if (scale && scale !== '100') {
      advCount += 1;
      advParts.push(`缩放 ${scale}%`);
    }
    const depth = $('#rdp-color-depth')?.value;
    if (depth && depth !== '32') {
      advCount += 1;
      advParts.push(`色深 ${depth} 位`);
    }
    const pixel = $('#rdp-pixel-budget')?.value;
    if (pixel && pixel !== '1600000') {
      advCount += 1;
      advParts.push('像素上限');
    }
    const bw = $('#rdp-bandwidth')?.value;
    if (bw && bw !== '0') {
      advCount += 1;
      advParts.push('带宽上限');
    }
    if (($('#rdp-program')?.value || '').trim()) {
      advCount += 1;
      advParts.push('启动程序');
    }
    if (($('#rdp-working-dir')?.value || '').trim()) {
      advCount += 1;
      advParts.push('工作目录');
    }
    if (countRdpToggleDiffs() > 0) {
      advCount += 1;
      advParts.push('显示与体验');
    }
  } else if (protocol === 'vnc') {
    advDefault = 'SSH 隧道 · 画质 · 键鼠';
    if ($('#vnc-ssh-tunnel')?.checked) {
      advCount += 1;
      advParts.push('SSH 隧道');
    }
    const quality = $('#vnc-quality')?.value;
    if (quality && quality !== 'auto') {
      advCount += 1;
      advParts.push('画质预设');
    }
    const depth = $('#vnc-color-depth')?.value;
    if (depth && depth !== '24') {
      advCount += 1;
      advParts.push(`色深 ${depth} 位`);
    }
    if ($('#vnc-view-only')?.checked) {
      advCount += 1;
      advParts.push('仅查看');
    }
    // 剪贴板/自适应缩放/Retina 默认开,关掉即为非默认配置
    if ($('#vnc-clipboard')?.checked === false) advCount += 1;
    if ($('#vnc-scale-fit')?.checked === false) advCount += 1;
    if ($('#vnc-retina')?.checked === false) advCount += 1;
  }
  const advSummary = $('#acc-adv-summary');
  if (advSummary) advSummary.textContent = advParts.length > 0 ? advParts.join(' · ') : advDefault;
  setAccordionBadge($('#acc-adv-badge'), advCount);
}
