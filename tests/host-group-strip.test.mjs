// 主机分组条横滑回归:纵向滚轮转横向、Shift/触控板横扫交给原生、溢出时按滚动位置
// 显隐左右翻页箭头(点击平滑步进)、不溢出时双箭头隐藏、重复 bind 不叠加监听。
// Run: node --experimental-vm-modules --test tests/host-group-strip.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { ctxSections } from '../src/shared/menu-spec.js';

function classSet() {
  const set = new Set();
  return {
    toggle(name, force) {
      const on = force === undefined ? !set.has(name) : !!force;
      if (on) set.add(name); else set.delete(name);
      return on;
    },
    contains: (name) => set.has(name),
  };
}

function makeStrip({ scrollWidth = 0, clientWidth = 0 } = {}) {
  const listeners = new Map();
  return {
    scrollWidth,
    clientWidth,
    scrollLeft: 0,
    scrollByCalls: [],
    classList: classSet(),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
    scrollBy(opts) {
      this.scrollByCalls.push(opts);
      this.scrollLeft += opts.left;
    },
  };
}

function makeButton() {
  const listeners = new Map();
  return {
    disabled: false,
    tabIndex: 0,
    classList: classSet(),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const fn of listeners.get('click') || []) fn({ preventDefault() {} });
    },
  };
}

async function loadHostsWithStrip(strip, prev, next) {
  const elements = {
    '#host-group-strip': strip,
    '#host-group-prev': prev,
    '#host-group-next': next,
  };
  const state = { settings: { ui: {} }, hosts: [] };
  const imports = {
    './core.js': {
      $: (selector) => elements[selector] || null,
      PROVIDER_LABEL: { tencent: '腾讯云', aliyun: '阿里云' },
      api: async () => ({}),
      askConfirm: async () => true,
      bindMenuButton() {},
      closeModal() {}, copyText() {}, hasOpenModal: () => false, openModal() {}, showCtxMenu() {},
      state,
      toast() {},
    },
    '../shared/icons.js': { icon: () => '' },
    '../shared/menu-spec.js': { ctxSections },
    '../shared/host-util.js': {
      PROVIDER_LABEL: { tencent: '腾讯云', aliyun: '阿里云' },
      DEFAULT_GROUP: '我的主机',
      escapeHtml: (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
      groupOf: (h) => h.group || (h.cloud ? ({ tencent: '腾讯云', aliyun: '阿里云' }[h.cloud.provider] || h.cloud.provider) : '') || '我的主机',
      hostAddressLabel: (h) => (h?.username ? `${h.username}@${h.host}:${h.port}` : `${h.host}:${h.port}`),
    },

    './overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
    './terminal.js': { connectHost: async () => {}, rankPickerHosts: (x) => x, refreshPickers() {} },
  };
  const context = vm.createContext({ console });
  const module = new vm.SourceTextModule(
    await readFile(new URL('../src/modules/hosts.js', import.meta.url), 'utf8'),
    { context },
  );
  await module.link(async (specifier) => {
    const values = imports[specifier];
    assert.ok(values, `Unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [name, value] of Object.entries(values)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

test('溢出时纵向滚轮转横向滚动;Shift/触控板横扫与不溢出时不拦截', async () => {
  const strip = makeStrip({ scrollWidth: 300, clientWidth: 100 });
  const prev = makeButton();
  const next = makeButton();
  const hosts = await loadHostsWithStrip(strip, prev, next);
  hosts.bindHostGroupStrip(strip);

  let prevented = false;
  strip.dispatch('wheel', { deltaX: 0, deltaY: 120, deltaMode: 0, shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(strip.scrollLeft, 120, '纵向滚轮增量直接转成横向 scrollLeft');

  prevented = false;
  strip.dispatch('wheel', { deltaX: 0, deltaY: 120, deltaMode: 0, shiftKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'Shift+滚轮交给原生');
  assert.equal(strip.scrollLeft, 120);

  prevented = false;
  strip.dispatch('wheel', { deltaX: 80, deltaY: 10, deltaMode: 0, shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, '触控板横向滚动交给原生');
  assert.equal(strip.scrollLeft, 120);

  strip.scrollWidth = 100;
  strip.clientWidth = 100;
  prevented = false;
  strip.dispatch('wheel', { deltaX: 0, deltaY: 120, deltaMode: 0, shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, '不溢出时不吃滚轮');
  assert.equal(strip.scrollLeft, 120);
});

test('箭头按滚动位置显隐:开头只显右、中间双显、到头只显左、不溢出全隐', async () => {
  const strip = makeStrip({ scrollWidth: 300, clientWidth: 100 });
  const prev = makeButton();
  const next = makeButton();
  const hosts = await loadHostsWithStrip(strip, prev, next);
  hosts.bindHostGroupStrip(strip);

  // 起点 scrollLeft=0:左边到头隐藏,右边可滚显示
  assert.equal(prev.classList.contains('hidden'), true);
  assert.equal(prev.disabled, true);
  assert.equal(prev.tabIndex, -1);
  assert.equal(next.classList.contains('hidden'), false);
  assert.equal(next.disabled, false);
  assert.equal(next.tabIndex, 0);
  assert.equal(strip.classList.contains('is-over-left'), false);
  assert.equal(strip.classList.contains('is-over-right'), true);

  // 中间:左右箭头都显示,两侧渐隐都开
  strip.scrollLeft = 100;
  strip.dispatch('scroll', {});
  assert.equal(prev.classList.contains('hidden'), false);
  assert.equal(next.classList.contains('hidden'), false);
  assert.equal(strip.classList.contains('is-over-left'), true);
  assert.equal(strip.classList.contains('is-over-right'), true);

  // 右端到头:右箭头隐藏,左箭头显示
  strip.scrollLeft = 200;
  strip.dispatch('scroll', {});
  assert.equal(prev.classList.contains('hidden'), false);
  assert.equal(next.classList.contains('hidden'), true);
  assert.equal(next.disabled, true);
  assert.equal(strip.classList.contains('is-over-left'), true);
  assert.equal(strip.classList.contains('is-over-right'), false);

  // 不溢出:双箭头隐藏、两侧渐隐全关
  strip.scrollWidth = 100;
  strip.scrollLeft = 0;
  strip.dispatch('scroll', {});
  assert.equal(prev.classList.contains('hidden'), true);
  assert.equal(next.classList.contains('hidden'), true);
  assert.equal(strip.classList.contains('is-over-left'), false);
  assert.equal(strip.classList.contains('is-over-right'), false);
});

test('点击箭头平滑步进一屏约 70%(至少 80px);重复 bind 不叠加监听', async () => {
  const strip = makeStrip({ scrollWidth: 600, clientWidth: 200 });
  const prev = makeButton();
  const next = makeButton();
  const hosts = await loadHostsWithStrip(strip, prev, next);
  hosts.bindHostGroupStrip(strip);
  hosts.bindHostGroupStrip(strip);

  next.click();
  assert.equal(strip.scrollByCalls.length, 1);
  assert.equal(strip.scrollByCalls[0].left, 140);
  assert.equal(strip.scrollByCalls[0].behavior, 'smooth');

  strip.scrollLeft = 200;
  strip.dispatch('scroll', {});
  prev.click();
  assert.equal(strip.scrollByCalls.length, 2);
  assert.equal(strip.scrollByCalls[1].left, -140);
  assert.equal(strip.scrollByCalls[1].behavior, 'smooth');

  // 重复 bind 后滚轮监听仍只有一份
  const before = strip.scrollLeft;
  strip.dispatch('wheel', { deltaX: 0, deltaY: 50, deltaMode: 0, shiftKey: false, preventDefault() {} });
  assert.equal(strip.scrollLeft - before, 50);
});
