// 主文档凭据在 shim 侧的传递契约：pageNonce 只从 <head> 的 meta 读取、作为顶层参数
// 随 nebula_invoke 传递；meta 缺失时不带该字段（由原生侧对 AiLink 做有界失败）。
//
// Run: node --experimental-vm-modules --test tests/page-nonce-shim.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const plain = (value) => JSON.parse(JSON.stringify(value));
const source = await readFile(new URL('../src/nebula-shim.js', import.meta.url), 'utf8');

/** 在带 document/__TAURI__ 的隔离上下文里执行真实 shim，返回它发出的 invoke 调用。 */
function runShim({ nonce = null } = {}) {
  const calls = [];
  const document = {
    querySelector: (selector) =>
      selector === 'meta[name="nebula-page-nonce"]' && nonce
        ? { getAttribute: (name) => (name === 'content' ? nonce : null) }
        : null,
  };
  const window = {
    __TAURI__: {
      core: {
        invoke: (command, args) => {
          calls.push({ command, args });
          return Promise.resolve({ ok: true });
        },
      },
      event: { listen: async () => () => {} },
    },
  };
  const context = vm.createContext({
    window,
    document,
    navigator: { userAgent: 'X11; Linux x86_64' },
    Promise,
  });
  new vm.Script(source, { filename: 'src/nebula-shim.js' }).runInContext(context);
  return { nebula: window.nebula, calls };
}

test('meta 存在：pageNonce 作为顶层参数随 nebula_invoke 传递，通道名仍映射 __', async () => {
  const { nebula, calls } = runShim({ nonce: 'deadbeef'.repeat(6) });
  await nebula.invoke('ssh:connect', { sessionId: 'ailink-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'nebula_invoke');
  assert.deepEqual(plain(calls[0].args), {
    channel: 'ssh__connect',
    payload: { sessionId: 'ailink-1' },
    pageNonce: 'deadbeef'.repeat(6),
  });
  assert.equal('pageNonce' in plain(calls[0].args.payload), false, '凭据不得混进业务载荷');
});

test('meta 缺失：不带 pageNonce 字段（AiLink 由原生侧有界失败，其他通道不受影响）', async () => {
  const { nebula, calls } = runShim({ nonce: null });
  await nebula.invoke('settings:get', {});
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0].args), { channel: 'settings__get', payload: {} });
  assert.equal(Object.prototype.hasOwnProperty.call(plain(calls[0].args), 'pageNonce'), false);
});

test('payload 省略仍归一为 null（保持既有桥接契约）', async () => {
  const { nebula, calls } = runShim({ nonce: 'abc123' });
  await nebula.invoke('app:getInfo');
  assert.deepEqual(plain(calls[0].args), { channel: 'app__getInfo', payload: null, pageNonce: 'abc123' });
});

test('已有 window.nebula（Electron preload）时不覆盖，也不读 meta', () => {
  const existing = { invoke: () => 'preload' };
  const document = { querySelector: () => { throw new Error('不应访问 document'); } };
  const window = { nebula: existing, __TAURI__: { core: { invoke: () => 'tauri' } } };
  const context = vm.createContext({ window, document, navigator: { userAgent: 'Mac' }, Promise });
  new vm.Script(source).runInContext(context);
  assert.equal(window.nebula, existing);
});
