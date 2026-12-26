// 主机弹窗内联校验:字段红字/红框、总览条与 ARD 64 字节凭据限制。
import { $ } from '../core.js';

/// 内联错误:字段下方红字 + 红框(--ring-danger),底部总览条汇总,焦点送到首个错误字段
const HOST_ERROR_FIELDS = {
  host: '#field-host',
  port: '#field-port',
  username: '#field-username',
  password: '#field-password',
  key: '#field-key',
};

/// ARD 认证协议限制:macOS 用户名与密码 UTF-8 字节长度均不得超过 64(后端同样校验)。
export const VNC_ARD_MAX_BYTES = 64;

/// UTF-8 字节长度(不依赖 TextEncoder:单测 vm 上下文没有该全局)。
export function utf8ByteLength(value) {
  let bytes = 0;
  for (const ch of String(value ?? '')) {
    const cp = ch.codePointAt(0);
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/// 纯函数:ARD 模式下的 64 字节凭据校验(返回与内联错误同构的数组)。
export function vncArdCredentialErrors({ authMode, username, password }) {
  if (authMode !== 'ard') return [];
  const bytes = (value) => utf8ByteLength(value);
  const errors = [];
  if (bytes(username) > VNC_ARD_MAX_BYTES) {
    errors.push({
      field: 'username',
      message: `macOS 用户名超过 ${VNC_ARD_MAX_BYTES} 字节(ARD 认证限制)`,
      inline: `用户名须 ≤ ${VNC_ARD_MAX_BYTES} 字节`,
    });
  }
  if (bytes(password) > VNC_ARD_MAX_BYTES) {
    errors.push({
      field: 'password',
      message: `密码超过 ${VNC_ARD_MAX_BYTES} 字节(ARD 认证限制)`,
      inline: `密码须 ≤ ${VNC_ARD_MAX_BYTES} 字节`,
    });
  }
  return errors;
}

export function clearHostFormErrors() {
  for (const [field, sel] of Object.entries(HOST_ERROR_FIELDS)) {
    const box = $(sel);
    if (!box) continue;
    box.classList.remove('has-error');
    const msg = box.querySelector?.('.field-error-text');
    if (msg) msg.textContent = '';
    // 私钥行容器 .key-row 无默认边框,红框靠 .is-error-box 才画得出来
    if (field === 'key') $('#key-row-box')?.classList.remove('is-error-box');
  }
  const banner = $('#host-form-error-banner');
  if (banner) banner.classList.add('hidden');
  const text = $('#host-form-error-text');
  if (text) text.textContent = '';
}

export function showHostFormErrors(errors) {
  clearHostFormErrors();
  for (const { field, message, inline } of errors) {
    const box = $(HOST_ERROR_FIELDS[field]);
    if (!box) continue;
    box.classList.add('has-error');
    const msg = box.querySelector?.('.field-error-text');
    // inline 是窄列可容纳的短文案(如端口 1–65535),message 是总览条完整句
    if (msg) msg.textContent = inline || message;
    if (field === 'key') $('#key-row-box')?.classList.add('is-error-box');
  }
  const text = $('#host-form-error-text');
  if (text) text.textContent = '校验未通过：' + errors.map((e) => e.message).join('；');
  const banner = $('#host-form-error-banner');
  if (banner) banner.classList.remove('hidden');
  // 焦点送到首个错误字段:私钥行只有按钮可选,文本框行则聚焦 input
  const first = errors[0] ? $(HOST_ERROR_FIELDS[errors[0].field]) : null;
  const focusable = first?.querySelector?.('input') || first?.querySelector?.('button');
  focusable?.focus?.();
}

export function showHostSaveError(message) {
  const msg = String(message || '未知错误').trim() || '未知错误';
  const text = $('#host-form-error-text');
  if (text) text.textContent = '保存失败：' + msg;
  const banner = $('#host-form-error-banner');
  if (banner) banner.classList.remove('hidden');
}
