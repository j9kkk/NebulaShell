// 主机编辑弹窗表单字段:协议卡/认证方式、标签、密钥显隐与跳板链。
import { $, api, state, toast } from '../core.js';
import { bindGlideHighlight } from '../core/glide.js';
import { bindSmoothDetails, cancelExitTransition, runExitTransition } from '../core/motion.js';
import { closeOverlay, openOverlay } from '../overlay-manager.js';
import { icon } from '../../shared/icons.js';
import { escapeHtml } from '../../shared/host-util.js';
import { HOST_SECRET_FIELDS, createSecretFieldState, hostForm } from './modal-state.js';
import { HOST_PROTOCOLS, normalizeProtocol } from './protocols.js';
import { syncHostAccordionBadges } from './modal-badges.js';
import { clearHostFormErrors } from './modal-errors.js';

/* ---------------- 主机编辑弹窗 ---------------- */

export const MASKED_SECRET = '••••••••';
export function secretMask(len = 8) {
  return '•'.repeat(Math.max(1, len || 8));
}

let tagMenuGlide = null;
let jumpMenuGlide = null;

function ensureTagMenuGlide(menu = $('#host-tags-menu')) {
  if (!menu) return null;
  tagMenuGlide = bindGlideHighlight(menu, {
    itemSelector: '.tag-menu-item, .tag-menu-add-new',
    insetX: 4,
    instantHover: true,
  });
  return tagMenuGlide;
}

function ensureJumpMenuGlide(menu = $('#host-jump-menu')) {
  if (!menu) return null;
  jumpMenuGlide = bindGlideHighlight(menu, {
    itemSelector: '.jump-menu-item',
    insetX: 4,
    instantHover: true,
  });
  return jumpMenuGlide;
}

function setMenuPopDown(menu) {
  if (!menu) return;
  if (menu.dataset) menu.dataset.motion = 'pop-down';
  else menu.setAttribute?.('data-motion', 'pop-down');
}

function hideMenuWithMotion(menu, glide) {
  glide?.hide();
  if (!menu || menu.classList?.contains('hidden')) return;
  runExitTransition(menu, 'is-closing', () => {
    menu.classList?.add('hidden');
  }, { targets: [menu] });
}

export function bindHostAccordions() {
  for (const id of ['acc-meta', 'acc-advanced']) {
    const details = $('#' + id);
    if (details) bindSmoothDetails(details)?.sync();
  }
}

export function syncProtocolCards(val) {
  const current = normalizeProtocol(val || $('#host-protocol')?.value);
  const cards = $('#host-protocol-cards');
  if (cards) {
    cards.querySelectorAll('.proto-card').forEach((card) => {
      const isAct = card.dataset.proto === current;
      card.classList.toggle('active', isAct);
      card.setAttribute?.('aria-checked', String(isAct));
      // roving tabindex:Tab 只停在选中卡,方向键在组内移动焦点
      card.setAttribute?.('tabindex', isAct ? '0' : '-1');
    });
  }
  const sel = $('#host-protocol');
  if (sel) sel.value = current;
}

export function toggleProtocolRows() {
  bindHostAccordions();
  const protocol = normalizeProtocol($('#host-protocol')?.value);
  const isSsh = protocol === 'ssh';
  const isRdp = protocol === 'rdp';
  const isVnc = protocol === 'vnc';
  // 认证方式(私钥)、连接后执行、会话录制、AI 访问只对 SSH 成立
  for (const id of ['row-auth', 'row-initcmd', 'row-sessionlog', 'row-aiaccess']) {
    $('#' + id)?.classList.toggle('hidden', !isSsh);
  }
  // 密码/私钥两行仍按认证方式分流,不能在 SSH 下把两行同时放开
  toggleAuthRows();
  // 域、帧率、显示与体验只对 RDP 有意义
  $('#row-domain')?.classList.toggle('hidden', !isRdp);
  $('#row-frame-rate')?.classList.toggle('hidden', !isRdp);
  $('#rdp-advanced')?.classList.toggle('hidden', !isRdp);
  // VNC 区块(认证方式 / 屏幕共享),后端已接入 vnc:connect 等 IPC
  const vncPasswordMode = isVnc && ($('#vnc-auth')?.value || 'ard') === 'vnc-password';
  $('#row-vnc-auth')?.classList.toggle('hidden', !isVnc);
  $('#vnc-advanced')?.classList.toggle('hidden', !isVnc);
  // 直连没有传输层加密:提示条只在 VNC 且未开 SSH 隧道时显示,开了隧道就没有这条安全提醒
  $('#row-vnc-notice')?.classList.toggle('hidden', !isVnc || !!$('#vnc-ssh-tunnel')?.checked);
  // VNC 走「VNC 密码」时用户名无意义,收起整行
  $('#row-username')?.classList.toggle('hidden', vncPasswordMode);
  // 密码字段是同一个输入框,标签与占位符随协议/VNC 模式同步语义
  const lblPassword = $('#lbl-password');
  const pwInput = $('#host-password');
  if (lblPassword && pwInput) {
    if (vncPasswordMode) {
      lblPassword.textContent = 'VNC 密码';
      pwInput.placeholder = '填写屏幕共享 VNC 密码';
    } else if (isVnc) {
      lblPassword.textContent = '账号密码';
      pwInput.placeholder = 'macOS 登录账号密码';
    } else {
      lblPassword.textContent = '密码';
      pwInput.placeholder = '密码（留空可连接时询问）';
    }
  }
  syncProtocolCards(protocol);
}

export function setHostProtocol(val) {
  const sel = $('#host-protocol');
  if (!sel) return;
  const prev = normalizeProtocol(sel.value);
  const next = normalizeProtocol(val);
  sel.value = next;
  if (prev !== next) {
    // 端口/用户名只在用户没改过上一协议的默认值时跟着换,不覆盖手填内容
    const port = $('#host-port');
    if (port && (port.value === '' || port.value === HOST_PROTOCOLS[prev].port)) {
      port.value = HOST_PROTOCOLS[next].port;
    }
    const user = $('#host-username');
    if (user && (user.value === '' || user.value === HOST_PROTOCOLS[prev].user)) {
      user.value = HOST_PROTOCOLS[next].user;
    }
  }
  toggleProtocolRows();
  syncHostAccordionBadges();
}

/// VNC 认证方式(ARD / VNC 密码):ARD 需要 macOS 账号密码,VNC 密码模式隐藏用户名行
export function setVncAuthMode(val) {
  const next = val === 'vnc-password' ? 'vnc-password' : 'ard';
  const sel = $('#vnc-auth');
  if (sel) sel.value = next;
  const slider = $('#vnc-auth-slider');
  if (slider) {
    slider.dataset.value = next;
    slider.querySelectorAll('.segmented-item').forEach((btn) => {
      const isAct = btn.dataset.value === next;
      btn.classList.toggle('active', isAct);
      btn.setAttribute?.('aria-checked', String(isAct));
    });
  }
  toggleProtocolRows();
  syncHostAccordionBadges();
  // 切换认证方式后旧的 ARD 64 字节报错立刻作废,不让残留红字挂在隐藏/已改的行上
  clearHostFormErrors();
}

export function syncAuthSliderUI(val) {
  const slider = $('#host-auth-slider');
  if (!slider) return;
  const current = val || $('#host-auth')?.value || 'password';
  slider.dataset.value = current;
  slider.querySelectorAll('.segmented-item').forEach((btn) => {
    const isAct = btn.dataset.value === current;
    btn.classList.toggle('active', isAct);
    btn.setAttribute?.('aria-checked', String(isAct));
  });
}

export function setHostAuthMode(val) {
  const sel = $('#host-auth');
  if (sel) {
    sel.value = val;
    if (typeof Event !== 'undefined' && typeof sel.dispatchEvent === 'function') {
      sel.dispatchEvent(new Event('change'));
    } else {
      syncAuthSliderUI(val);
      toggleAuthRows();
    }
  } else {
    syncAuthSliderUI(val);
    toggleAuthRows();
  }
}

export function getAllHostTags() {
  const set = new Set();
  for (const h of state.hosts || []) {
    for (const t of h.tags || []) {
      if (t && typeof t === 'string' && t.trim()) set.add(t.trim());
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

export function renderHostTagChips() {
  const listEl = $('#host-tags-list');
  const inputEl = $('#host-tag-input');
  const hiddenInput = $('#host-tags');
  if (!listEl) return;
  listEl.innerHTML = '';

  hostForm.tags.forEach((tag) => {
    const chip = document.createElement('span');
    chip.className = 'tag-chip';
    chip.dataset.tag = tag;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'tag-chip-name';
    nameSpan.textContent = tag;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'tag-chip-remove';
    delBtn.title = `移除标签 ${tag}`;
    delBtn.setAttribute?.('aria-label', `移除标签 ${tag}`);
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeHostTag(tag);
    });

    chip.appendChild(nameSpan);
    chip.appendChild(delBtn);
    listEl.appendChild(chip);
  });

  if (hiddenInput) {
    hiddenInput.value = hostForm.tags.join(', ');
  }
  if (inputEl) {
    inputEl.placeholder = hostForm.tags.length > 0 ? '继续输入…' : '输入标签按回车，或下拉选择…';
  }
  syncHostAccordionBadges();
}

export function addHostTag(rawTag) {
  if (!rawTag) return;
  const tag = String(rawTag).trim().replace(/^,+|,+$/g, '');
  if (!tag) return;
  if (!hostForm.tags.includes(tag)) {
    hostForm.tags.push(tag);
    renderHostTagChips();
  }
}

export function removeHostTag(tag) {
  hostForm.tags = hostForm.tags.filter((t) => t !== tag);
  renderHostTagChips();
  renderTagMenu($('#host-tag-input')?.value || '');
}

export function renderTagMenu(query = '') {
  const menu = $('#host-tags-menu');
  if (!menu) return;
  const kw = (query || '').trim().toLowerCase();
  const allTags = getAllHostTags();
  const filtered = allTags.filter((t) => !kw || t.toLowerCase().includes(kw));

  menu.innerHTML = '';
  if (filtered.length === 0 && !kw) {
    const empty = document.createElement('div');
    empty.className = 'tag-menu-empty';
    empty.textContent = '暂无历史标签，可输入新标签按回车创建';
    menu.appendChild(empty);
    ensureTagMenuGlide(menu)?.hide();
  } else {
    for (const t of filtered) {
      const isSelected = hostForm.tags.includes(t);
      const item = document.createElement('div');
      item.className = 'tag-menu-item' + (isSelected ? ' selected' : '');
      item.dataset.tag = t;
      item.innerHTML = `<span>${escapeHtml(t)}</span>${isSelected ? '<span class="tag-check">✓</span>' : ''}`;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isSelected) {
          removeHostTag(t);
        } else {
          addHostTag(t);
        }
        const inp = $('#host-tag-input');
        if (inp) {
          inp.value = '';
          inp.focus();
        }
        renderTagMenu('');
      });
      menu.appendChild(item);
    }
    if (kw && !allTags.some((t) => t.toLowerCase() === kw) && !hostForm.tags.some((t) => t.toLowerCase() === kw)) {
      const addRow = document.createElement('div');
      addRow.className = 'tag-menu-add-new';
      addRow.textContent = `按回车新增标签 "${query.trim()}"`;
      addRow.addEventListener('click', (e) => {
        e.stopPropagation();
        addHostTag(query);
        const inp = $('#host-tag-input');
        if (inp) {
          inp.value = '';
          inp.focus();
        }
        renderTagMenu('');
      });
      menu.appendChild(addRow);
    }
    ensureTagMenuGlide(menu)?.sync();
  }
}

export function toggleTagMenu(open) {
  const menu = $('#host-tags-menu');
  if (!menu) return;
  setMenuPopDown(menu);
  const shouldOpen = open !== undefined ? open : (menu.classList.contains('hidden') || menu.classList.contains('is-closing'));
  if (!shouldOpen) {
    hideMenuWithMotion(menu, tagMenuGlide);
    closeOverlay('host-tags-menu');
    return;
  }
  const currentQuery = $('#host-tag-input')?.value || '';
  cancelExitTransition(menu, 'is-closing');
  renderTagMenu(currentQuery);
  menu.classList.remove('hidden');
  openOverlay({
    id: 'host-tags-menu',
    kind: 'modal-sub',
    group: 'modal-sub',
    el: menu,
    triggers: () => [$('#host-tags-box')].filter(Boolean),
    closeOnResize: false,
    close: ({ focusTrigger } = {}) => {
      hideMenuWithMotion(menu, tagMenuGlide);
      if (focusTrigger) $('#host-tag-input')?.focus?.();
    },
  });
}

export function updateSessionLogHint() {
  const sel = $('#host-sessionlog');
  const hint = $('#host-sessionlog-hint');
  if (!sel || !hint) return;
  if (sel.value === 'default') {
    const auto = !!state.settings?.sessionLog?.auto;
    hint.textContent = `当前全局：${auto ? '已开启自动录制' : '未开启自动录制'}`;
  } else {
    hint.textContent = '';
  }
}

function secretFieldLabel(field) {
  return field === 'password' ? '密码' : '口令';
}

function setHostSecretRevealBtn(btn, field, shown) {
  if (!btn) return;
  const label = (shown ? '隐藏' : '显示') + secretFieldLabel(field);
  btn.title = label;
  btn.setAttribute?.('aria-label', label);
  btn.innerHTML = icon(shown ? 'eye' : 'eyeOff');
}

function isHostModalVisible(modal) {
  if (!modal) return true;
  return !modal.classList?.contains('hidden')
    && !modal.classList?.contains('is-closing')
    && !modal._closing;
}

export function invalidateHostSecretReveal(field) {
  const fields = field ? [field] : HOST_SECRET_FIELDS;
  for (const key of fields) {
    if (!HOST_SECRET_FIELDS.includes(key)) continue;
    hostForm.secretSeq[key] = (hostForm.secretSeq[key] || 0) + 1;
    const st = hostForm.secrets?.[key];
    if (st) st.loading = false;
    const btn = $(`#btn-reveal-host-${key}`);
    if (btn) btn.disabled = false;
  }
}

export function initHostModalSecrets(host) {
  hostForm.gen += 1;
  hostForm.open = true;
  const hostId = host?.id ? String(host.id) : '';
  hostForm.hostId = hostId;
  for (const field of HOST_SECRET_FIELDS) {
    hostForm.secretSeq[field] = (hostForm.secretSeq[field] || 0) + 1;
    hostForm.secretInputVer[field] = (hostForm.secretInputVer[field] || 0) + 1;
  }

  const pwHas = !!(host && host.hasPassword);
  const pwLen = (host && host.passwordLen) || 8;
  const pwMask = pwHas ? secretMask(pwLen) : '';

  const ppHas = !!(host && host.hasPassphrase);
  const ppLen = (host && host.passphraseLen) || 8;
  const ppMask = ppHas ? secretMask(ppLen) : '';

  hostForm.secrets = {
    password: createSecretFieldState({ has: pwHas, len: pwLen, mask: pwMask, hostId, formGen: hostForm.gen }),
    passphrase: createSecretFieldState({ has: ppHas, len: ppLen, mask: ppMask, hostId, formGen: hostForm.gen }),
    clearPrivateKey: false,
  };

  for (const field of HOST_SECRET_FIELDS) {
    const st = hostForm.secrets[field];
    const input = $(`#host-${field}`);
    const btn = $(`#btn-reveal-host-${field}`);
    if (input) {
      input.type = 'password';
      input.value = st.has ? st.mask : '';
    }
    if (btn) {
      btn.disabled = false;
      btn.classList.toggle('hidden', !st.has);
      setHostSecretRevealBtn(btn, field, false);
    }
  }
}

export function resetHostModalSecrets() {
  hostForm.gen += 1;
  hostForm.open = false;
  hostForm.hostId = '';
  state.pickedKey = null;
  for (const field of HOST_SECRET_FIELDS) {
    hostForm.secretSeq[field] = (hostForm.secretSeq[field] || 0) + 1;
    hostForm.secretInputVer[field] = (hostForm.secretInputVer[field] || 0) + 1;
    const input = $(`#host-${field}`);
    if (input) {
      input.value = '';
      input.type = 'password';
    }
    const btn = $(`#btn-reveal-host-${field}`);
    if (btn) {
      btn.disabled = false;
      btn.classList.add('hidden');
      setHostSecretRevealBtn(btn, field, false);
    }
  }
  hostForm.secrets = {
    password: createSecretFieldState({ formGen: hostForm.gen }),
    passphrase: createSecretFieldState({ formGen: hostForm.gen }),
    clearPrivateKey: false,
  };
}

export function dismissHostModal() {
  resetHostModalSecrets();
  return true;
}

export async function toggleHostSecret(field) {
  if (!HOST_SECRET_FIELDS.includes(field)) return;
  const st = hostForm.secrets?.[field];
  const input = $(`#host-${field}`);
  const btn = $(`#btn-reveal-host-${field}`);
  if (!st || !input) return;
  const modal = $('#modal-host');
  if (!hostForm.open || (modal && (modal.classList?.contains('is-closing') || modal._closing))) return;
  const hostId = String($('#host-id')?.value || '');
  if (!st.revealed && input.type === 'password') {
    if (st.loading) return;
    const isUntouchedMask = st.has
      && !st.fetched
      && !st.dirty
      && st.plain === null
      && (input.value === st.mask || input.value === MASKED_SECRET);
    if (isUntouchedMask) {
      if (!hostId || hostId !== hostForm.hostId || st.hostId !== hostId || st.formGen !== hostForm.gen) return;
      const reqFormGen = hostForm.gen;
      const reqHostId = hostId;
      const reqInputVer = hostForm.secretInputVer[field] || 0;
      const reqMask = input.value;
      const reqRevealSeq = ++hostForm.secretSeq[field];
      const startedVisible = !!modal && isHostModalVisible(modal);
      const isCurrent = () => (
        hostForm.open
        && hostForm.gen === reqFormGen
        && hostForm.hostId === reqHostId
        && String($('#host-id')?.value || '') === reqHostId
        && hostForm.secretSeq[field] === reqRevealSeq
        && hostForm.secretInputVer[field] === reqInputVer
        && hostForm.secrets?.[field] === st
        && !st.dirty
        && !st.fetched
        && $(`#host-${field}`) === input
        && input.type === 'password'
        && input.value === reqMask
        && (!startedVisible || isHostModalVisible(modal))
      );
      st.loading = true;
      if (btn) btn.disabled = true;
      try {
        const res = await api('hosts:revealSecret', { id: reqHostId, field });
        if (!isCurrent()) return;
        const plain = typeof res?.value === 'string' ? res.value : '';
        st.plain = plain;
        st.fetched = true;
        st.len = plain.length;
        st.mask = secretMask(st.len);
        input.value = plain;
      } catch (e) {
        if (!isCurrent()) return;
        toast('获取明文失败：' + (e?.message || '未知错误'), 'error');
        return;
      } finally {
        if (
          hostForm.open
          && hostForm.gen === reqFormGen
          && hostForm.hostId === reqHostId
          && hostForm.secretSeq[field] === reqRevealSeq
          && (!startedVisible || isHostModalVisible(modal))
        ) {
          st.loading = false;
          if (btn) btn.disabled = false;
        }
      }
    }
    input.type = 'text';
    st.revealed = true;
    setHostSecretRevealBtn(btn, field, true);
  } else {
    invalidateHostSecretReveal(field);
    input.type = 'password';
    st.revealed = false;
    setHostSecretRevealBtn(btn, field, false);
  }
}

export function onHostSecretInput(field) {
  if (!HOST_SECRET_FIELDS.includes(field)) return;
  const input = $(`#host-${field}`);
  const btn = $(`#btn-reveal-host-${field}`);
  if (!input) return;
  hostForm.secretInputVer[field] = (hostForm.secretInputVer[field] || 0) + 1;
  const st = hostForm.secrets?.[field];
  if (st) st.dirty = true;
  invalidateHostSecretReveal(field);
  const val = input.value;
  if (btn) btn.classList.toggle('hidden', val.length === 0);
  if (val.length === 0 && st && st.revealed) {
    input.type = 'password';
    st.revealed = false;
    setHostSecretRevealBtn(btn, field, false);
  }
}

export function clearHostPrivateKey() {
  state.pickedKey = null;
  hostForm.secrets.clearPrivateKey = true;
  $('#key-path').textContent = '未选择';
  $('#btn-clear-key')?.classList.add('hidden');
}

export function renderJumpChips() {
  const listEl = $('#host-jump-list');
  const emptyEl = $('#host-jump-placeholder');
  const hiddenSel = $('#host-jump');
  if (!listEl) return;
  listEl.innerHTML = '';
  if (hiddenSel) hiddenSel.innerHTML = '';

  if (hostForm.jumpIds.length === 0) {
    if (emptyEl) emptyEl.classList.remove('hidden');
    // 删空最后一条跳板机也要重算徽标,否则「已配 N 项」会永久滞留
    syncHostAccordionBadges();
    return;
  }
  if (emptyEl) emptyEl.classList.add('hidden');

  hostForm.jumpIds.forEach((id, idx) => {
    const h = state.hosts.find((x) => x.id === id);
    const name = h ? `${h.name || h.host}` : id;

    if (idx > 0) {
      const arrow = document.createElement('span');
      arrow.className = 'jump-arrow';
      arrow.textContent = '→';
      listEl.appendChild(arrow);
    }

    const chip = document.createElement('span');
    chip.className = 'jump-chip';
    chip.dataset.id = id;
    chip.title = `${name}${h ? ` (${h.host})` : ''} - 跳板第 ${idx + 1} 级`;

    const num = document.createElement('span');
    num.className = 'jump-chip-index';
    num.textContent = String(idx + 1);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'jump-chip-name';
    nameSpan.textContent = name;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'jump-chip-remove';
    delBtn.title = '移除此跳板';
    delBtn.setAttribute('aria-label', `移除跳板 ${name}`);
    delBtn.innerHTML = icon('x');
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hostForm.jumpIds = hostForm.jumpIds.filter((x) => x !== id);
      renderJumpChips();
    });

    chip.appendChild(num);
    chip.appendChild(nameSpan);
    chip.appendChild(delBtn);
    listEl.appendChild(chip);

    if (hiddenSel) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.selected = true;
      hiddenSel.appendChild(opt);
    }
  });
  syncHostAccordionBadges();
}

export function toggleJumpMenu(open) {
  const menu = $('#host-jump-menu');
  if (!menu) return;
  setMenuPopDown(menu);
  const shouldOpen = open !== undefined ? open : (menu.classList.contains('hidden') || menu.classList.contains('is-closing'));
  if (!shouldOpen) {
    hideMenuWithMotion(menu, jumpMenuGlide);
    closeOverlay('host-jump-menu');
    return;
  }
  const hostId = $('#host-id').value;
  const candidates = state.hosts.filter((h) => (!hostId || h.id !== hostId) && !hostForm.jumpIds.includes(h.id));
  cancelExitTransition(menu, 'is-closing');
  menu.innerHTML = '';
  if (!candidates.length) {
    const empty = document.createElement('div');
    empty.className = 'jump-menu-empty';
    empty.textContent = state.hosts.length <= 1 ? '暂无可用的其他主机作为跳板' : '所有其他主机已在跳板链中';
    menu.appendChild(empty);
    ensureJumpMenuGlide(menu)?.hide();
  } else {
    for (const h of candidates) {
      const item = document.createElement('div');
      item.className = 'jump-menu-item';
      item.innerHTML = `<span>${escapeHtml(h.name || h.host)}</span><span class="muted">${escapeHtml(h.host)}</span>`;
      item.addEventListener('click', () => {
        hostForm.jumpIds.push(h.id);
        renderJumpChips();
        toggleJumpMenu(false);
      });
      menu.appendChild(item);
    }
    ensureJumpMenuGlide(menu)?.sync();
  }
  menu.classList.remove('hidden');
  openOverlay({
    id: 'host-jump-menu',
    kind: 'modal-sub',
    group: 'modal-sub',
    el: menu,
    triggers: () => [$('#host-jump-box')].filter(Boolean),
    closeOnResize: false,
    close: ({ focusTrigger } = {}) => {
      hideMenuWithMotion(menu, jumpMenuGlide);
      if (focusTrigger) $('#btn-host-add-jump')?.focus?.();
    },
  });
}

export function toggleAuthRows() {
  const current = $('#host-auth')?.value || 'password';
  const isKey = current === 'key';
  const isSsh = normalizeProtocol($('#host-protocol')?.value) === 'ssh';
  // 私钥认证只对 SSH 成立;密码行是 SSH/RDP/VNC 共用的同一个输入框,
  // 只有「SSH + 私钥」时才让位给私钥行(VNC 密码模式复用同一字段并换标签)。
  const showKey = isSsh && isKey;
  $('#row-password')?.classList.toggle('hidden', showKey);
  $('#row-key')?.classList.toggle('hidden', !showKey);
  invalidateHostSecretReveal(showKey ? 'password' : 'passphrase');
  syncAuthSliderUI(current);
}
