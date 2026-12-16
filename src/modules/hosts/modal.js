// 主机编辑弹窗:打开/回填与一次性事件绑定。
import { $, state, openModal } from '../core.js';
import { groupOf } from '../../shared/host-util.js';
import { icon } from '../../shared/icons.js';
import {
  MASKED_SECRET, renderHostTagChips, renderJumpChips, secretMask,
  setHostProtocol, setVncAuthMode, syncAuthSliderUI, toggleAuthRows, toggleJumpMenu,
  toggleProtocolRows, toggleTagMenu, updateSessionLogHint,
} from './modal-form.js';
import { HOST_PROTOCOLS, RDP_FRAME_RATES, normalizeProtocol } from './protocols.js';
import { clearHostFormErrors } from './modal-errors.js';
import { fillRdpAdvanced } from './modal-save.js';
import { syncHostAccordionBadges } from './modal-badges.js';
import { hostForm } from './modal-state.js';

export function openHostModal(host) {
  state.pickedKey = null;
  const pwHas = !!(host && host.hasPassword);
  const pwLen = (host && host.passwordLen) || 8;
  const pwMask = secretMask(pwLen);

  const ppHas = !!(host && host.hasPassphrase);
  const ppLen = (host && host.passphraseLen) || 8;
  const ppMask = secretMask(ppLen);

  hostForm.secrets = {
    password: { has: pwHas, len: pwLen, mask: pwMask, plain: null, revealed: false },
    passphrase: { has: ppHas, len: ppLen, mask: ppMask, plain: null, revealed: false },
    clearPrivateKey: false,
  };

  $('#host-modal-title').textContent = host ? '编辑主机' : '新建主机';
  const modeChip = $('#host-modal-mode-chip');
  if (modeChip) {
    modeChip.textContent = host ? '编辑中' : '';
    modeChip.classList.toggle('hidden', !host);
  }
  $('#host-id').value = host ? host.id : '';
  $('#host-name').value = host ? host.name : '';
  $('#host-host').value = host ? host.host : '';
  // 协议与域:老配置没有 protocol 字段,按 SSH 兜底(config.rs 同样处理)
  const protocol = normalizeProtocol(host?.protocol);
  if ($('#host-protocol')) $('#host-protocol').value = protocol;
  $('#host-port').value = host ? host.port : HOST_PROTOCOLS[protocol].port;
  $('#host-username').value = host ? host.username : HOST_PROTOCOLS[protocol].user;
  // VNC 区块按原型默认值回填(#11 接后端前仅落盘 UI)
  const vncAuthVal = host?.vncAuth === 'vnc-password' ? 'vnc-password' : 'ard';
  if ($('#vnc-auth')) $('#vnc-auth').value = vncAuthVal;
  if ($('#vnc-ssh-tunnel')) $('#vnc-ssh-tunnel').checked = host ? host.vncSshTunnel === true : false;
  if ($('#vnc-quality')) $('#vnc-quality').value = host?.vncQuality || 'auto';
  if ($('#vnc-color-depth')) $('#vnc-color-depth').value = String(host?.vncColorDepth || 24);
  if ($('#vnc-clipboard')) $('#vnc-clipboard').checked = host ? host.vncClipboard !== false : true;
  if ($('#vnc-view-only')) $('#vnc-view-only').checked = host ? host.vncViewOnly === true : false;
  if ($('#vnc-scale-fit')) $('#vnc-scale-fit').checked = host ? host.vncScaleFit !== false : true;
  if ($('#vnc-retina')) $('#vnc-retina').checked = host ? host.vncRetina !== false : true;
  if ($('#host-frame-rate')) {
    const raw = host?.rdpDisplay?.frameRate ?? host?.rdpFrameRate;
    const rate = Number(raw);
    $('#host-frame-rate').value = raw === 'auto'
      ? 'auto'
      : RDP_FRAME_RATES.includes(rate) ? String(rate) : '30';
  }
  fillRdpAdvanced(host);
  if ($('#host-domain')) $('#host-domain').value = host && host.domain ? host.domain : '';
  const authMode = host ? host.authType : 'password';
  if ($('#host-auth')) $('#host-auth').value = authMode;
  syncAuthSliderUI(authMode);
  // 同步 VNC 认证滑块视觉(否则仅改 hidden select,重开时滑块停在旧态)
  setVncAuthMode(vncAuthVal);

  // 密码初始化
  const pwInput = $('#host-password');
  const pwRevealBtn = $('#btn-reveal-host-password');
  pwInput.type = 'password';
  if (pwHas) {
    pwInput.value = pwMask;
    if (pwRevealBtn) {
      pwRevealBtn.classList.remove('hidden');
      pwRevealBtn.title = '显示密码';
      pwRevealBtn.innerHTML = icon('eyeOff');
    }
  } else {
    pwInput.value = '';
    if (pwRevealBtn) pwRevealBtn.classList.add('hidden');
  }

  // 私钥口令初始化
  const ppInput = $('#host-passphrase');
  const ppRevealBtn = $('#btn-reveal-host-passphrase');
  ppInput.type = 'password';
  if (ppHas) {
    ppInput.value = ppMask;
    if (ppRevealBtn) {
      ppRevealBtn.classList.remove('hidden');
      ppRevealBtn.title = '显示口令';
      ppRevealBtn.innerHTML = icon('eyeOff');
    }
  } else {
    ppInput.value = '';
    if (ppRevealBtn) ppRevealBtn.classList.add('hidden');
  }

  // 私钥文件路径与清除按钮
  $('#key-path').textContent = host && host.keyPath ? host.keyPath : '未选择';
  const clearKeyBtn = $('#btn-clear-key');
  if (clearKeyBtn) {
    clearKeyBtn.classList.toggle('hidden', !(host && host.keyPath));
  }

  $('#host-group').value = host ? groupOf(host) : '';
  const initialTags = (host && Array.isArray(host.tags)) ? [...host.tags] : (host?.tags || []);
  hostForm.tags = [...initialTags];
  if ($('#host-tag-input')) $('#host-tag-input').value = '';
  renderHostTagChips();
  toggleTagMenu(false);

  // 跳板机初始化
  hostForm.jumpIds = (host && Array.isArray(host.jumpIds)) ? [...host.jumpIds] : [];
  renderJumpChips();
  toggleJumpMenu(false);

  $('#host-initcmd').value = host && host.initcmd ? host.initcmd : '';
  if ($('#host-ops-note')) {
    $('#host-ops-note').value = host && typeof host.opsNote === 'string' ? host.opsNote : '';
  }
  $('#host-sessionlog').value = (host && host.sessionLog) || 'default';
  updateSessionLogHint();

  if ($('#host-aiaccess')) $('#host-aiaccess').value = (host && host.aiAccess) || 'default';
  // 折叠区每次打开都回到默认折叠态:首屏只留 4 步,编辑态靠徽标暴露已配项
  for (const id of ['acc-meta', 'acc-advanced']) {
    const box = $('#' + id);
    if (box) box.open = false;
  }
  bindHostModalExtras();
  clearHostFormErrors();
  toggleAuthRows();
  toggleProtocolRows();
  syncHostAccordionBadges();
  openModal('#modal-host');
  $('#host-host').focus();
}

/// 协议卡、折叠区徽标与内联错误全部在 hosts 模块内闭合,entry.js 不需要感知新控件
let hostModalBound = false;

export function bindHostModalExtras() {
  if (hostModalBound) return;
  const modal = $('#modal-host');
  if (!modal) return;
  hostModalBound = true;

  const cards = $('#host-protocol-cards');
  if (cards) {
    cards.addEventListener('click', (e) => {
      const card = e.target?.closest?.('.proto-card');
      if (card?.dataset.proto) setHostProtocol(card.dataset.proto);
    });
    // 方向键在组内移动并选中(roving tabindex),Home/End 跳到首尾
    cards.addEventListener('keydown', (e) => {
      const card = e.target?.closest?.('.proto-card');
      if (!card) return;
      const keys = Object.keys(HOST_PROTOCOLS);
      const idx = keys.indexOf(normalizeProtocol(card.dataset.proto));
      let nextIdx = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (idx + 1) % keys.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (idx - 1 + keys.length) % keys.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = keys.length - 1;
      if (nextIdx === null) return;
      e.preventDefault();
      const nextKey = keys[nextIdx];
      setHostProtocol(nextKey);
      cards.querySelectorAll('.proto-card').forEach((c) => {
        if (c.dataset.proto === nextKey) c.focus?.();
      });
    });
  }

  const vncSlider = $('#vnc-auth-slider');
  if (vncSlider) {
    vncSlider.addEventListener('click', (e) => {
      const item = e.target?.closest?.('.segmented-item');
      if (item?.dataset.value) setVncAuthMode(item.dataset.value);
    });
    vncSlider.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        setVncAuthMode('ard');
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        setVncAuthMode('vnc-password');
      }
    });
  }

  // 隧道开关决定 VNC 直连安全提示条的显隐
  $('#vnc-ssh-tunnel')?.addEventListener('change', () => toggleProtocolRows());

  // 任一字段变动:清掉该字段的错误态并重算折叠头摘要与徽标
  const onFieldChange = (e) => {
    const box = e.target?.closest?.('.field-stack');
    if (box) {
      box.classList.remove('has-error');
      const msg = box.querySelector?.('.field-error-text');
      if (msg) msg.textContent = '';
    }
    syncHostAccordionBadges();
  };
  modal.addEventListener('input', onFieldChange);
  modal.addEventListener('change', onFieldChange);
}
