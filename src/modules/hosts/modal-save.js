// 主机编辑弹窗保存:载荷收集、RDP 字段回填与校验后落盘。
import { $, api, closeModal, state, toast } from '../core.js';
import { refreshHosts } from './refresh.js';
import * as modalForm from './modal-form.js';
import { HOST_PROTOCOLS, RDP_FRAME_RATES, normalizeProtocol } from './protocols.js';
import { hostForm } from './modal-state.js';
import { clearHostFormErrors, showHostFormErrors, showHostSaveError, vncArdCredentialErrors } from './modal-errors.js';

/// 从主机弹窗收集 VNC 专属字段;非 VNC 协议返回 undefined(不写入 payload)。
export function collectVncPayload(protocol) {
  if (protocol !== 'vnc') return undefined;
  return {
    vncAuth: $('#vnc-auth')?.value === 'vnc-password' ? 'vnc-password' : 'ard',
    vncSshTunnel: !!$('#vnc-ssh-tunnel')?.checked,
    vncQuality: $('#vnc-quality')?.value || 'auto',
    vncColorDepth: Number($('#vnc-color-depth')?.value) || 24,
    vncClipboard: $('#vnc-clipboard')?.checked !== false,
    vncViewOnly: !!$('#vnc-view-only')?.checked,
    vncScaleFit: $('#vnc-scale-fit')?.checked !== false,
    vncRetina: $('#vnc-retina')?.checked !== false,
  };
}

/// 远程桌面帧率档位（0 = 不限，跟随服务端）,定义在 protocols.js。

/// 把主机里的显示/体验/网络三段回填到弹窗（缺省即 mstsc 默认体验）
export function fillRdpAdvanced(host) {
  const display = host?.rdpDisplay || {};
  const exp = host?.rdpExperience || {};
  const net = host?.rdpNetwork || {};
  const setVal = (id, val) => {
    const el = $('#' + id);
    if (el && val !== undefined && val !== null) el.value = String(val);
  };
  const setChk = (id, val, dflt) => {
    const el = $('#' + id);
    if (el) el.checked = typeof val === 'boolean' ? val : dflt;
  };
  setVal('rdp-resolution', display.resolution || 'auto');
  setVal('rdp-scale', display.scaleFactor ?? 100);
  setVal('rdp-color-depth', display.colorDepth ?? 32);
  setVal('rdp-quality', net.qualityPreset || 'auto');
  setVal('rdp-bandwidth', net.bandwidthKbps ?? 0);
  setVal('rdp-pixel-budget', display.pixelBudget ?? 1600000);
  setChk('rdp-clipboard', exp.clipboard, true);
  setChk('rdp-egfx', net.egfx, true);
  setChk('rdp-compress', net.compressFrames, true);
  setChk('rdp-font-smoothing', exp.fontSmoothing, true);
  setChk('rdp-composition', exp.desktopComposition, true);
  setChk('rdp-wallpaper', exp.wallpaper, true);
  setChk('rdp-theming', exp.theming, true);
  setChk('rdp-cursor-shadow', exp.cursorShadow, true);
  setChk('rdp-drag-contents', exp.showWindowContents, true);
  setChk('rdp-menu-animations', exp.menuAnimations, false);
  const launch = host?.rdpLaunch || {};
  if ($('#rdp-program')) $('#rdp-program').value = launch.program || '';
  if ($('#rdp-working-dir')) $('#rdp-working-dir').value = launch.workingDir || '';
  setChk('rdp-window-animations', exp.windowAnimations, false);
}

function collectRdpDisplay() {
  const rate = $('#host-frame-rate')?.value;
  return {
    resolution: $('#rdp-resolution')?.value || 'auto',
    scaleFactor: Number($('#rdp-scale')?.value || 100),
    colorDepth: Number($('#rdp-color-depth')?.value || 32),
    pixelBudget: Number($('#rdp-pixel-budget')?.value || 1600000),
    // 'auto' 原样传字符串:后端据此走自适应节拍,别把它强转成 NaN
    frameRate: rate === undefined || rate === '' ? 30 : rate === 'auto' ? 'auto' : Number(rate),
  };
}

function collectRdpExperience() {
  const chk = (id) => !!$('#' + id)?.checked;
  return {
    fontSmoothing: chk('rdp-font-smoothing'),
    desktopComposition: chk('rdp-composition'),
    wallpaper: chk('rdp-wallpaper'),
    theming: chk('rdp-theming'),
    cursorShadow: chk('rdp-cursor-shadow'),
    showWindowContents: chk('rdp-drag-contents'),
    menuAnimations: chk('rdp-menu-animations'),
    windowAnimations: chk('rdp-window-animations'),
    clipboard: chk('rdp-clipboard'),
  };
}

function collectRdpLaunch() {
  return {
    program: $('#rdp-program')?.value?.trim() || '',
    workingDir: $('#rdp-working-dir')?.value?.trim() || '',
  };
}

function collectRdpNetwork() {
  return {
    qualityPreset: $('#rdp-quality')?.value || 'auto',
    bandwidthKbps: Number($('#rdp-bandwidth')?.value || 0),
    egfx: !!$('#rdp-egfx')?.checked,
    compressFrames: !!$('#rdp-compress')?.checked,
  };
}

/// 收集单个密钥字段（密码 / 私钥口令）：
/// 仅当字段状态与当前表单代次、主机标识一致时才采信掩码/原明文判定，防止串号覆盖。
function collectHostSecretUpdate(field, rawVal, hostId, payload, clearSecrets) {
  const val = String(rawVal ?? '');
  const st = hostForm.secrets?.[field];
  const hasGen = typeof hostForm.gen === 'number';
  const sameHost = !st || st.hostId === undefined || st.hostId === hostId;
  const sameGen = !st || st.formGen === undefined || !hasGen || st.formGen === hostForm.gen;
  const trusted = !!st && sameHost && sameGen;
  const hasExisting = trusted && !!st.has;
  const isMask = hasExisting && !st.dirty && (val === st.mask || val === modalForm.MASKED_SECRET);
  const isPlain = hasExisting && st.plain !== null && val === st.plain;
  if (hasExisting && val === '') {
    clearSecrets.push(field);
  } else if (val !== '' && !isMask && !isPlain) {
    payload[field] = val;
  }
}

export async function saveHostModal() {
  const id = String($('#host-id').value || '');
  const protocol = normalizeProtocol($('#host-protocol')?.value);
  const vnc = collectVncPayload(protocol);
  const vncPasswordMode = vnc?.vncAuth === 'vnc-password';
  const payload = {
    id: id || undefined,
    name: $('#host-name').value.trim(),
    host: $('#host-host').value.trim(),
    protocol,
    domain: protocol === 'rdp' ? ($('#host-domain')?.value.trim() || '') : '',
    rdpFrameRate: protocol === 'rdp' ? Number($('#host-frame-rate')?.value ?? 30) || 0 : undefined,
    rdpDisplay: protocol === 'rdp' ? collectRdpDisplay() : undefined,
    rdpExperience: protocol === 'rdp' ? collectRdpExperience() : undefined,
    rdpNetwork: protocol === 'rdp' ? collectRdpNetwork() : undefined,
    rdpLaunch: protocol === 'rdp' ? collectRdpLaunch() : undefined,
    port: Number($('#host-port').value) || Number(HOST_PROTOCOLS[protocol].port),
    // VNC 密码模式没有用户名:用户名行被隐藏,输入框里残留的默认值不能写进保存载荷
    username: vncPasswordMode
      ? ''
      : ($('#host-username').value.trim() || HOST_PROTOCOLS[protocol].user),
    // RDP / VNC 只走密码认证:即使弹窗还残留着 SSH 的「私钥」态,保存载荷也必须是 password
    authType: protocol === 'rdp' || protocol === 'vnc' ? 'password' : $('#host-auth').value,
    group: $('#host-group').value.trim(),
    jumpIds: [...hostForm.jumpIds],
    initcmd: protocol === 'rdp' || protocol === 'vnc' ? '' : $('#host-initcmd').value.trim(),
    opsNote: ($('#host-ops-note')?.value || '').trim(),
    sessionLog: $('#host-sessionlog') ? $('#host-sessionlog').value : 'default',
    aiAccess: $('#host-aiaccess') ? $('#host-aiaccess').value : undefined,
    ...(vnc || {}),
  };

  const clearSecrets = [];

  // 密码与私钥口令共用代次/主机标识/脏标记判定：清空已有值视为删除；非空且非占位掩码/原明文视为新值
  collectHostSecretUpdate('password', $('#host-password')?.value, id || '', payload, clearSecrets);
  collectHostSecretUpdate('passphrase', $('#host-passphrase')?.value, id || '', payload, clearSecrets);

  // 私钥文件清除
  if (hostForm.secrets.clearPrivateKey) {
    clearSecrets.push('privateKey');
  }

  if (clearSecrets.length > 0) {
    payload.clearSecrets = clearSecrets;
  }

  // 标签保存前处理:若行内输入框中尚有未按回车提交的非空文字,先自动追加
  const pendingTag = $('#host-tag-input')?.value.trim();
  if (pendingTag) {
    modalForm.addHostTag(pendingTag);
    if ($('#host-tag-input')) $('#host-tag-input').value = '';
  }
  if ($('#host-tags')) {
    const explicitVal = $('#host-tags').value.trim();
    if (explicitVal) {
      payload.tags = explicitVal.split(',').map((tag) => tag.trim()).filter(Boolean);
    } else {
      payload.tags = [...hostForm.tags];
    }
  } else {
    payload.tags = [...hostForm.tags];
  }

  // 内联校验:错误落字段下方红字 + 红框 + 底部总览条,焦点送到首个错误字段
  const errors = [];
  if (!payload.host) errors.push({ field: 'host', message: '请填写主机地址' });
  const rawPort = String($('#host-port')?.value ?? '').trim();
  const portNum = Number(rawPort);
  if (!rawPort || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    errors.push({ field: 'port', message: '端口须为 1–65535 的整数', inline: '1–65535' });
  }
  if (payload.authType === 'key') {
    if (state.pickedKey) {
      payload.privateKey = state.pickedKey.content;
      payload.keyPath = state.pickedKey.path;
    } else if (id && !hostForm.secrets.clearPrivateKey) {
      // 编辑时不重选私钥文件 → 保持原私钥
    } else {
      errors.push({ field: 'key', message: '请选择私钥文件' });
    }
  }
  if (protocol === 'vnc' && vnc?.vncAuth === 'ard') {
    // ARD 协议把用户名/密码限制在 64 字节内:超长在发请求前就拦下,不让后端报一个笼统错误
    errors.push(...vncArdCredentialErrors({
      authMode: 'ard',
      username: payload.username,
      password: payload.password || '',
    }));
  }
  if (errors.length > 0) {
    showHostFormErrors(errors);
    return;
  }
  clearHostFormErrors();

  const saveGen = hostForm.gen;
  modalForm.invalidateHostSecretReveal?.();
  try {
    await api('hosts:save', payload);
  } catch (e) {
    const msg = e?.message || '未知错误';
    if (hostForm.gen === saveGen) showHostSaveError(msg);
    toast('保存失败：' + msg, 'error');
    return;
  }
  if (hostForm.gen === saveGen) {
    closeModal('#modal-host');
    if (hostForm.gen === saveGen && hostForm.open) {
      modalForm.resetHostModalSecrets?.();
    }
  }
  toast('已保存主机', 'success');
  try {
    await refreshHosts();
  } catch (e) {
    toast('刷新主机列表失败：' + (e?.message || '未知错误'), 'error');
  }
}
