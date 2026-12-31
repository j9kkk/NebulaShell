// 主机弹窗 v2(#4)的模块级契约:协议默认值跟随、VNC 拦截、折叠徽标与内联错误态。
// Run: node --experimental-vm-modules --test tests/host-modal-v2.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadModule } from './helpers/vm-module-loader.mjs';
import { ctxSections } from '../src/shared/menu-spec.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

class Element {
  value = '';
  textContent = '';
  children = [];
  dataset = {};
  events = {};
  checked = false;
  hidden = false;
  open = false;
  className = '';
  // classList 在桩上要真的记账:徽标「显示/隐藏」与错误态都靠它断言
  set = new globalThis.Set();
  classList = {
    add: (c) => this.set.add(c),
    remove: (c) => this.set.delete(c),
    toggle: (c, on) => {
      const want = on === undefined ? !this.set.has(c) : !!on;
      if (want) this.set.add(c);
      else this.set.delete(c);
      return want;
    },
    contains: (c) => this.set.has(c),
  };
  setAttribute(k, v) {
    if (k === 'class') this.className = v;
    else this[k] = v;
  }
  getAttribute(k) {
    return this[k];
  }
  removeAttribute(k) {
    delete this[k];
  }
  addEventListener(type, fn) {
    this.events[type] = fn;
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  after() {}
  remove() {}
  set innerHTML(html) {
    this.html = html;
  }
  get innerHTML() {
    return this.html || '';
  }
  querySelectorAll(selector) {
    if (!selector.startsWith('.')) {
      // 标签选择器('input'):桩元素带 tag 字段,够 showHostFormErrors 找焦点落点
      return this.children.flatMap((c) => [c, ...c.querySelectorAll(selector)]).filter((c) => c.tag === selector);
    }
    const cls = selector.slice(1).split(':')[0];
    return this.children.flatMap((c) => [c, ...c.querySelectorAll(selector)]).filter((c) => c.className.split(' ').includes(cls));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  closest() {
    return null;
  }
  focus() {
    this.focused = true;
  }
}

async function fixture() {
  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  };
  const calls = [];
  const toasted = [];
  const core = {
    $,
    state: { settings: {}, editingHost: null },
    PROVIDER_LABEL: {},
    api: async (channel, payload) => {
      calls.push({ channel, payload });
      return {};
    },
    askConfirm: async () => true,
    bindMenuButton() {},
    closeModal() {},
    hasOpenModal: () => false,
    openModal() {},
    showCtxMenu() {},
    toast: (msg, type) => toasted.push({ msg, type }),
    copyText: async () => true,
  };
  const events = {};
  Object.assign(events, {
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
    document: {
      createElement: () => new Element(),
      querySelectorAll: () => [],
      getElementById: (id) => $(`#${id}`),
      dispatchEvent() {},
    },
  });
  // 拆分后 hosts.js 是薄门面,子模块互引;用通用 vm-module-loader 递归加载真实子模块,
  // 只把 core/overlay/terminal/icons/menu-spec/host-util 六处域外边界注入为桩。
  const stubs = {
    'src/modules/core.js': core,
    'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
    'src/modules/terminal.js': { connectHost() {}, rankPickerHosts: (q, list) => ({ hosts: list || [], filtered: false }), refreshPickers() {} },
    'src/shared/icons.js': { icon: () => '<svg></svg>' },
    'src/shared/menu-spec.js': { ctxSections },
    'src/shared/host-util.js': { PROVIDER_LABEL: {}, DEFAULT_GROUP: '我的主机', escapeHtml: (x) => String(x), groupOf: (h) => h.group || '我的主机', hostAddressLabel: (h) => (h?.username ? `${h.username}@${h.host}:${h.port}` : `${h.host}:${h.port}`) },
  };
  const hosts = await loadModule('src/modules/hosts.js', { stubs, globals: events });
  return { $, calls, toasted, hosts };
}

const fire = (el, type) => el.events[type]?.( { target: el, preventDefault() {} });

test('三协议默认值:ssh 22/root、rdp 3389/Administrator、vnc 5900/macos', async () => {
  const { hosts } = await fixture();
  assert.deepEqual(JSON.parse(JSON.stringify(hosts.HOST_PROTOCOLS)), {
    ssh: { port: '22', user: 'root' },
    rdp: { port: '3389', user: 'Administrator' },
    vnc: { port: '5900', user: 'macos' },
  });
  assert.equal(hosts.normalizeProtocol('vnc'), 'vnc');
  assert.equal(hosts.normalizeProtocol('telnet'), 'ssh');
  assert.equal(hosts.normalizeProtocol(undefined), 'ssh');
});

test('切协议只覆盖未手改的默认端口/用户名', async () => {
  const { $, hosts } = await fixture();
  $('#host-protocol').value = 'ssh';
  $('#host-port').value = '22';
  $('#host-username').value = 'root';
  hosts.setHostProtocol('rdp');
  assert.equal($('#host-port').value, '3389');
  assert.equal($('#host-username').value, 'Administrator');

  // 用户手改过 → 切协议不动它
  $('#host-protocol').value = 'rdp';
  $('#host-port').value = '3390';
  $('#host-username').value = 'ops';
  hosts.setHostProtocol('ssh');
  assert.equal($('#host-port').value, '3390');
  assert.equal($('#host-username').value, 'ops');
});

test('协议切换同步卡片选中态与 roving tabindex', async () => {
  const { $, hosts } = await fixture();
  const cards = $('#host-protocol-cards');
  const make = (proto) => {
    const el = new Element();
    el.className = 'proto-card';
    el.dataset.proto = proto;
    cards.appendChild(el);
    return el;
  };
  const [ssh, rdp, vnc] = ['ssh', 'rdp', 'vnc'].map(make);
  $('#host-protocol').value = 'ssh';
  hosts.syncProtocolCards('rdp');
  assert.equal($('#host-protocol').value, 'rdp');
  assert.equal(rdp.classList.contains('active'), true);
  assert.equal(ssh.classList.contains('active'), false);
  assert.equal(vnc.classList.contains('active'), false);
  assert.equal(rdp.getAttribute('tabindex'), '0');
  assert.equal(ssh.getAttribute('tabindex'), '-1');
  assert.equal(rdp.getAttribute('aria-checked'), 'true');
});

test('VNC 选中:提示条显示、VNC 区块可见、SSH 专属行收起', async () => {
  const { $, hosts } = await fixture();
  $('#host-protocol').value = 'vnc';
  hosts.toggleProtocolRows();
  assert.equal($('#row-vnc-auth').classList.contains('hidden'), false);
  assert.equal($('#vnc-advanced').classList.contains('hidden'), false);
  assert.equal($('#row-vnc-notice').classList.contains('hidden'), false);
  assert.equal($('#row-auth').classList.contains('hidden'), true);
  assert.equal($('#row-initcmd').classList.contains('hidden'), true);
  assert.equal($('#row-sessionlog').classList.contains('hidden'), true);
  assert.equal($('#row-aiaccess').classList.contains('hidden'), true);
  assert.equal($('#rdp-advanced').classList.contains('hidden'), true);
});

test('保存 VNC 主机:解除拦截,进 hosts:save 且携带全部 VNC 字段', async () => {
  const { $, hosts, calls, toasted } = await fixture();
  $('#host-protocol').value = 'vnc';
  $('#host-host').value = 'mac-studio.local';
  $('#host-port').value = '5900';
  $('#host-name').value = 'Mac Studio';
  $('#host-username').value = 'macos';
  $('#host-password').value = 'secret';
  $('#host-auth').value = 'password';
  $('#vnc-auth').value = 'vnc-password';
  $('#vnc-ssh-tunnel').checked = true;
  $('#vnc-quality').value = 'high';
  $('#vnc-color-depth').value = '16';
  $('#vnc-clipboard').checked = false;
  $('#vnc-view-only').checked = true;
  $('#vnc-scale-fit').checked = false;
  $('#vnc-retina').checked = false;
  await hosts.saveHostModal();
  const saved = calls.filter((c) => c.channel === 'hosts:save');
  assert.equal(saved.length, 1);
  const p = saved[0].payload;
  assert.equal(p.protocol, 'vnc');
  assert.equal(p.port, 5900);
  assert.equal(p.domain, '');
  assert.equal(p.initcmd, '');
  assert.equal(p.authType, 'password');
  assert.equal(p.vncAuth, 'vnc-password');
  assert.equal(p.username, '', 'VNC 密码模式不写用户名');
  assert.equal(p.vncSshTunnel, true);
  assert.equal(p.vncQuality, 'high');
  assert.equal(p.vncColorDepth, 16);
  assert.equal(p.vncClipboard, false);
  assert.equal(p.vncViewOnly, true);
  assert.equal(p.vncScaleFit, false);
  assert.equal(p.vncRetina, false);
  assert.equal($('#host-form-error-banner').classList.contains('hidden'), true);
});

test('VNC 密码模式允许用户名为空;ARD 模式回填默认 macos', async () => {
  const { $, hosts, calls } = await fixture();
  $('#host-protocol').value = 'vnc';
  $('#host-host').value = 'mac-studio.local';
  $('#host-port').value = '5900';
  $('#vnc-auth').value = 'vnc-password';
  $('#host-username').value = '   ';
  $('#host-password').value = 'pw';
  await hosts.saveHostModal();
  let p = calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(p.username, '');
  assert.equal(p.vncAuth, 'vnc-password');

  $('#vnc-auth').value = 'ard';
  $('#host-username').value = '   ';
  $('#host-password').value = '';
  $('#host-id').value = 'h1';
  await hosts.saveHostModal();
  p = calls.filter((c) => c.channel === 'hosts:save').at(-1).payload;
  assert.equal(p.username, 'macos');
  assert.equal(p.vncAuth, 'ard');
});

test('VNC ARD 凭据 64 字节校验:用户名/密码超长拦在保存前', async () => {
  const { $, hosts, calls } = await fixture();
  // 纯函数边界:64 字节通过,65 字节(含中文按 3 字节/字)拦截
  assert.equal(hosts.utf8ByteLength('a'.repeat(64)), 64);
  assert.equal(hosts.utf8ByteLength('中'.repeat(22)), 66);
  assert.equal(hosts.vncArdCredentialErrors({ authMode: 'vnc-password', username: 'a'.repeat(99) }).length, 0);
  assert.equal(hosts.vncArdCredentialErrors({ authMode: 'ard', username: 'a'.repeat(64) }).length, 0);
  assert.equal(hosts.vncArdCredentialErrors({ authMode: 'ard', username: 'a'.repeat(65) }).map((e) => e.field).join(), 'username');
  assert.equal(hosts.vncArdCredentialErrors({ authMode: 'ard', username: 'macos', password: '中'.repeat(22) }).map((e) => e.field).join(), 'password');

  // 表单路径:超长不进 hosts:save,横幅明确写 64 字节
  $('#host-protocol').value = 'vnc';
  $('#host-host').value = 'mac-studio.local';
  $('#host-port').value = '5900';
  $('#vnc-auth').value = 'ard';
  $('#host-username').value = 'a'.repeat(65);
  $('#host-password').value = 'ok';
  await hosts.saveHostModal();
  assert.equal(calls.filter((c) => c.channel === 'hosts:save').length, 0);
  assert.equal($('#host-form-error-banner').classList.contains('hidden'), false);
  assert.match($('#host-form-error-text').textContent, /64 字节/);
});

test('VNC 勾选 SSH 隧道后隐藏直连安全提示条', async () => {
  const { $, hosts } = await fixture();
  $('#host-protocol').value = 'vnc';
  $('#vnc-ssh-tunnel').checked = false;
  hosts.toggleProtocolRows();
  assert.equal($('#row-vnc-notice').classList.contains('hidden'), false);
  $('#vnc-ssh-tunnel').checked = true;
  hosts.toggleProtocolRows();
  assert.equal($('#row-vnc-notice').classList.contains('hidden'), true);
  $('#host-protocol').value = 'ssh';
  hosts.toggleProtocolRows();
  assert.equal($('#row-vnc-notice').classList.contains('hidden'), true);
});

test('校验失败:字段内联错误 + 总览条 + 焦点送达首个错误字段', async () => {
  const { $, hosts, calls } = await fixture();
  $('#host-protocol').value = 'ssh';
  $('#host-host').value = '';
  $('#host-port').value = '70000';
  const fieldHost = $('#field-host');
  const msg = new Element();
  msg.className = 'field-error-text';
  fieldHost.appendChild(msg);
  const hostInput = new Element();
  hostInput.tag = 'input';
  fieldHost.appendChild(hostInput);
  await hosts.saveHostModal();
  assert.equal(calls.filter((c) => c.channel === 'hosts:save').length, 0);
  assert.equal(fieldHost.classList.contains('has-error'), true);
  assert.equal($('#field-port').classList.contains('has-error'), true);
  assert.equal(msg.textContent, '请填写主机地址');
  assert.match($('#host-form-error-text').textContent, /^校验未通过：/);
  assert.equal(hostInput.focused, true);
  // 合法输入后清空错误态
  hosts.clearHostFormErrors();
  assert.equal(fieldHost.classList.contains('has-error'), false);
  assert.equal($('#host-form-error-banner').classList.contains('hidden'), true);
});

test('折叠徽标:默认隐藏,N>0 时显示「已配 N 项」并带摘要', async () => {
  const { $, hosts } = await fixture();
  $('#host-protocol').value = 'ssh';
  hosts.syncHostAccordionBadges();
  assert.equal($('#acc-meta-badge').hidden, true);
  assert.equal($('#acc-adv-badge').hidden, true);

  $('#host-group').value = '核心生产';
  $('#host-ops-note').value = '改 nginx 先 nginx -t';
  hosts.addHostTag('生产');
  hosts.syncHostAccordionBadges();
  const badge = $('#acc-meta-badge');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '已配 3 项');
  assert.match($('#acc-meta-summary').textContent, /核心生产/);

  hosts.removeHostTag('生产');
  $('#host-group').value = '我的主机';
  $('#host-ops-note').value = '';
  hosts.syncHostAccordionBadges();
  assert.equal(badge.hidden, true);
});

test('密码行只在 SSH+私钥时让位,SSH 密码/RDP 都可见', async () => {
  const { $, hosts } = await fixture();
  $('#host-protocol').value = 'ssh';
  $('#host-auth').value = 'password';
  hosts.toggleAuthRows();
  assert.equal($('#row-password').classList.contains('hidden'), false);
  assert.equal($('#row-key').classList.contains('hidden'), true);

  $('#host-auth').value = 'key';
  hosts.toggleAuthRows();
  assert.equal($('#row-password').classList.contains('hidden'), true);
  assert.equal($('#row-key').classList.contains('hidden'), false);

  $('#host-protocol').value = 'rdp';
  hosts.toggleAuthRows();
  assert.equal($('#row-password').classList.contains('hidden'), false);
  assert.equal($('#row-key').classList.contains('hidden'), true);
});

test('VNC 认证方式切换:ARD 与 VNC 密码两种态', async () => {
  const { $, hosts } = await fixture();
  $('#host-protocol').value = 'vnc';
  hosts.setVncAuthMode('vnc-password');
  assert.equal($('#vnc-auth').value, 'vnc-password');
  assert.equal($('#lbl-password').textContent, 'VNC 密码');
  assert.equal($('#row-username').classList.contains('hidden'), true);
  hosts.setVncAuthMode('ard');
  assert.equal($('#vnc-auth').value, 'ard');
  assert.equal($('#lbl-password').textContent, '账号密码');
  assert.equal($('#row-username').classList.contains('hidden'), false);
});

test('跳板链删空:renderJumpChips 空分支同样重算徽标', async () => {
  const { $, hosts } = await fixture();
  $('#host-protocol').value = 'ssh';
  const badge = $('#acc-adv-badge');
  // 模拟此前有跳板机时残留的徽标
  badge.hidden = false;
  badge.textContent = '已配 1 项';
  badge.classList.remove('hidden');
  hosts.renderJumpChips();
  assert.equal(badge.hidden, true);
  assert.equal(badge.classList.contains('hidden'), true);
  assert.equal($('#host-jump-empty').classList.contains('hidden'), false);
});

test('折叠摘要按协议分流:空态不念 SSH 专属功能', async () => {
  const { $, hosts } = await fixture();
  const defaults = {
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
  for (const [id, dflt] of Object.entries(defaults)) $('#' + id).checked = dflt;
  $('#host-protocol').value = 'rdp';
  hosts.syncHostAccordionBadges();
  assert.equal($('#acc-adv-summary').textContent, '帧率 · 分辨率 · 显示体验');
  $('#host-protocol').value = 'vnc';
  hosts.syncHostAccordionBadges();
  assert.equal($('#acc-adv-summary').textContent, 'SSH 隧道 · 画质 · 键鼠');
});

test('RDP 徽标统计显示与体验非默认项(画质/缩放/色深/像素/带宽/程序/目录)', async () => {
  const { $, hosts } = await fixture();
  const defaults = {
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
  for (const [id, dflt] of Object.entries(defaults)) $('#' + id).checked = dflt;
  $('#host-protocol').value = 'rdp';
  $('#host-frame-rate').value = '30';
  $('#rdp-resolution').value = 'auto';
  $('#rdp-quality').value = 'auto';
  $('#rdp-scale').value = '100';
  $('#rdp-color-depth').value = '32';
  $('#rdp-pixel-budget').value = '1600000';
  $('#rdp-bandwidth').value = '0';
  $('#rdp-program').value = '';
  $('#rdp-working-dir').value = '';
  hosts.syncHostAccordionBadges();
  assert.equal($('#acc-adv-badge').hidden, true);

  $('#rdp-quality').value = 'lan';
  $('#rdp-scale').value = '125';
  $('#rdp-color-depth').value = '16';
  $('#rdp-pixel-budget').value = '2300000';
  $('#rdp-bandwidth').value = '5120';
  $('#rdp-program').value = 'notepad.exe';
  $('#rdp-working-dir').value = 'C:\\tmp';
  hosts.syncHostAccordionBadges();
  const badge = $('#acc-adv-badge');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '已配 7 项');
  assert.match($('#acc-adv-summary').textContent, /画质预设/);
  assert.match($('#acc-adv-summary').textContent, /启动程序/);
});

test('重开新建主机时 VNC 认证滑块视觉与隐藏 select 同步回 ARD', async () => {
  const { $, hosts } = await fixture();
  const slider = $('#vnc-auth-slider');
  slider.dataset.value = 'vnc-password';
  $('#vnc-auth').value = 'vnc-password';
  await hosts.openHostModal(null);
  assert.equal($('#vnc-auth').value, 'ard');
  assert.equal(slider.dataset.value, 'ard');
});

test('SSH 私钥缺失:聚焦选择按钮并给 .key-row 画红框', async () => {
  const { $, hosts, calls } = await fixture();
  $('#host-protocol').value = 'ssh';
  $('#host-auth').value = 'key';
  $('#host-host').value = '10.0.0.5';
  $('#host-port').value = '22';
  $('#host-id').value = '';
  const fieldKey = $('#field-key');
  const msg = new Element();
  msg.className = 'field-error-text';
  fieldKey.appendChild(msg);
  const pickBtn = new Element();
  pickBtn.tag = 'button';
  fieldKey.appendChild(pickBtn);
  await hosts.saveHostModal();
  assert.equal(calls.filter((c) => c.channel === 'hosts:save').length, 0);
  assert.equal(fieldKey.classList.contains('has-error'), true);
  assert.equal($('#key-row-box').classList.contains('is-error-box'), true);
  assert.equal(pickBtn.focused, true);
  assert.equal(msg.textContent, '请选择私钥文件');
  hosts.clearHostFormErrors();
  assert.equal($('#key-row-box').classList.contains('is-error-box'), false);
});

test('端口错误:窄列内联短文案 1–65535,总览条保留完整句', async () => {
  const { $, hosts } = await fixture();
  $('#host-protocol').value = 'ssh';
  $('#host-host').value = '10.0.0.5';
  $('#host-auth').value = 'password';
  $('#host-port').value = '70000';
  const fieldPort = $('#field-port');
  const msg = new Element();
  msg.className = 'field-error-text';
  fieldPort.appendChild(msg);
  await hosts.saveHostModal();
  assert.equal(msg.textContent, '1–65535');
  assert.match($('#host-form-error-text').textContent, /端口须为 1–65535 的整数/);
});

/* ---------------- R1 回归:VNC 保存解禁、ARD 内联报错与空用户名地址 ---------------- */

function wireErrorField($, selector) {
  const box = $(selector);
  const msg = new Element();
  msg.className = 'field-error-text';
  box.appendChild(msg);
  const input = new Element();
  input.tag = 'input';
  box.appendChild(input);
  return { box, msg };
}

test('VNC ARD 64B 报错走字段内联红字 + has-error 红框,切换认证方式清空残留报错', async () => {
  const { $, hosts, calls } = await fixture();
  const userField = wireErrorField($, '#field-username');
  const passField = wireErrorField($, '#field-password');
  $('#host-protocol').value = 'vnc';
  $('#host-host').value = 'mac-studio.local';
  $('#host-port').value = '5900';
  $('#vnc-auth').value = 'ard';
  $('#host-username').value = 'a'.repeat(65);
  $('#host-password').value = 'ok';
  await hosts.saveHostModal();
  assert.equal(calls.filter((c) => c.channel === 'hosts:save').length, 0);
  assert.equal(userField.box.classList.contains('has-error'), true, '用户名字段红框走全局 .field-stack.has-error');
  assert.equal(userField.msg.textContent, '用户名须 ≤ 64 字节', '内联短文案,不把整句塞进窄列');
  assert.equal(passField.box.classList.contains('has-error'), false);
  // 切换认证方式:残留报错立即清空
  hosts.setVncAuthMode('vnc-password');
  assert.equal(userField.box.classList.contains('has-error'), false);
  assert.equal(userField.msg.textContent, '');
  assert.equal($('#host-form-error-banner').classList.contains('hidden'), true);

  // 密码超长:密码字段内联红字
  hosts.setVncAuthMode('ard');
  $('#host-username').value = 'macos';
  $('#host-password').value = '中'.repeat(22);
  await hosts.saveHostModal();
  assert.equal(calls.filter((c) => c.channel === 'hosts:save').length, 0);
  assert.equal(passField.box.classList.contains('has-error'), true);
  assert.equal(passField.msg.textContent, '密码须 ≤ 64 字节');
  assert.match($('#host-form-error-text').textContent, /密码超过 64 字节/);
});

test('SSH 私钥态切到 VNC 后保存:强制 authType=password、initcmd 置空,不再被私钥校验拦截', async () => {
  const { $, hosts, calls, toasted } = await fixture();
  $('#host-protocol').value = 'ssh';
  $('#host-auth').value = 'key';
  $('#host-initcmd').value = 'echo hi';
  hosts.setHostProtocol('vnc');
  $('#host-host').value = 'mac-studio.local';
  $('#host-port').value = '5900';
  $('#host-username').value = 'macos';
  $('#host-password').value = 'secret';
  $('#vnc-auth').value = 'ard';
  await hosts.saveHostModal();
  const saves = calls.filter((c) => c.channel === 'hosts:save');
  assert.equal(saves.length, 1, '切到 VNC 后必须能保存');
  assert.equal(saves[0].payload.protocol, 'vnc');
  assert.equal(saves[0].payload.authType, 'password');
  assert.equal(saves[0].payload.initcmd, '');
  assert.equal(toasted.some((t) => /私钥/.test(t.msg)), false, '不再被私钥校验拦截');
  assert.equal($('#host-form-error-banner').classList.contains('hidden'), true);
});

test('空用户名地址显示:VNC 密码模式主机不出现前导 @', async () => {
  const { hosts } = await fixture();
  assert.equal(hosts.hostAddressLabel({ username: '', host: '192.168.31.51', port: 5900 }), '192.168.31.51:5900');
  assert.equal(hosts.hostAddressLabel({ username: 'macos', host: '192.168.31.51', port: 5900 }), 'macos@192.168.31.51:5900');
});

test('协议卡使用 32x32 彩色 SVG 徽标与 16x16 无裁切角标,且保留 sidebar 所需 osApple', () => {
  const html = readFileSync(join(ROOT, 'src/index.html'), 'utf8');
  const css = readFileSync(join(ROOT, 'src/styles/modals-host-edit.css'), 'utf8');
  const build = readFileSync(join(ROOT, 'build.mjs'), 'utf8');
  const icons = readFileSync(join(ROOT, 'src/shared/icons.js'), 'utf8');

  for (const name of ['proto-ssh.svg', 'proto-rdp.svg', 'proto-vnc.svg']) {
    const svg = readFileSync(join(ROOT, 'src-tauri/icons', name), 'utf8');
    assert.match(svg, /<svg[^>]*viewBox="0 0 64 64"/, `${name} 应为 64×64 高清矢量源`);
    assert.match(svg, /<(?:linearGradient|radialGradient)\b/, `${name} 应含彩色渐变图层`);
    assert.ok(build.includes(`'${name}'`), `build.mjs 必须复制 ${name} 到 dist/`);
    assert.match(html, new RegExp(`<img class="proto-card-logo" src="\\./${name.replace('.', '\\.')}"[^>]*width="32" height="32"`),
      `index.html 协议卡必须渲染 32×32 ${name}`);
  }
  assert.equal((css.match(/#modal-host \.proto-card\.active \.proto-card-icon\b/g) || []).length, 0,
    '应移除旧的单色 .proto-card-icon 重复规则');
  const checkBlock = css.match(/#modal-host \.proto-card-check\s*\{[\s\S]*?\}/);
  assert.ok(checkBlock, '找不到 .proto-card-check 样式');
  assert.match(checkBlock[0], /top:\s*7px;/);
  assert.match(checkBlock[0], /right:\s*7px;/);
  assert.match(checkBlock[0], /width:\s*16px;/);
  assert.match(checkBlock[0], /height:\s*16px;/);
  assert.match(checkBlock[0], /pointer-events:\s*none;/);
  assert.match(icons, /osApple:/, 'sidebar 仍使用 osApple,不可误删');
});
