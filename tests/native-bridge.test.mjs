// 终端粘贴的原生剪贴板通道 + 「前置全部窗口」的桥接契约。
//
// 两件事都跨三层(frontend 命令 → 前端桥 → Rust command),任何一层改名都会
// 静默变成「没反应」,所以这里既跑 readClipboardText 的真实实现(把源码里的函数
// 体放进受控上下文执行,断言的是线上代码而不是测试里的副本),也钉住三层名字一致。
//
// Run: node --experimental-vm-modules --test tests/native-bridge.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const url = (p) => new URL(p, import.meta.url);
const read = (p) => readFile(url(p), 'utf8');

// 从 terminal.js 取出 readClipboardText 的函数体(含 export 本身),在独立作用域里
// 用注入的 api / window / navigator 执行。函数靠自由变量取依赖,所以只能重包作用域,
// 不能改签名 —— 这也是它可测的原因。
async function runReadClipboard({ api, window, navigator }) {
  const source = await read('../src/modules/terminal.js');
  const start = source.indexOf('export async function readClipboardText()');
  assert.ok(start > 0, 'terminal.js 里找不到 readClipboardText 定义');
  const end = source.indexOf('\n}\n', start);
  assert.ok(end > start, 'readClipboardText 函数体没找到结尾');
  const body = source.slice(start, end + 3).replace('export ', '');
  const runner = new vm.Script(
    `(async (api, window, navigator) => { ${body}\n return readClipboardText(); })`,
  );
  return runner.runInNewContext({})(api, window, navigator);
}

const tauriWindow = { nebula: { invoke: async () => ({}) } };

test('原生通道有文本:直接返回,零 navigator 调用(不弹系统 Paste 气泡)', async () => {
  const channels = [];
  let clipboardHits = 0;
  const text = await runReadClipboard({
    api: async (channel) => { channels.push(channel); return { supported: true, text: 'pwd\n' }; },
    window: tauriWindow,
    navigator: { clipboard: { readText: async () => { clipboardHits += 1; return 'browser'; } } },
  });
  assert.equal(text, 'pwd\n', '应原样返回原生读取的文本');
  assert.deepEqual(channels, ['clipboard:readText'], '必须走 clipboard:readText 通道');
  assert.equal(clipboardHits, 0, '有原生通道时不得再读浏览器剪贴板');
});

test('原生通道可用但剪贴板为空:返回空串且不降级', async () => {
  let clipboardHits = 0;
  const text = await runReadClipboard({
    api: async () => ({ supported: true, text: null }),
    window: tauriWindow,
    navigator: { clipboard: { readText: async () => { clipboardHits += 1; return 'browser'; } } },
  });
  assert.equal(text, '', '空剪贴板 = 空串,不插入任何东西');
  assert.equal(clipboardHits, 0, 'supported=true 时即使没有文本也不许降级 —— 降级才是会弹气泡的那条路');
});

test('没有原生通道(supported=false)时降级到 navigator.clipboard', async () => {
  let clipboardHits = 0;
  const text = await runReadClipboard({
    api: async () => ({ supported: false, text: null }),
    window: tauriWindow,
    navigator: { clipboard: { readText: async () => { clipboardHits += 1; return 'ls -l'; } } },
  });
  assert.equal(text, 'ls -l');
  assert.equal(clipboardHits, 1);
});

test('原生通道抛错时降级,不把异常抛给调用方', async () => {
  let clipboardHits = 0;
  const text = await runReadClipboard({
    api: async () => { throw new Error('channel missing'); },
    window: tauriWindow,
    navigator: { clipboard: { readText: async () => { clipboardHits += 1; return 'echo ok'; } } },
  });
  assert.equal(text, 'echo ok');
  assert.equal(clipboardHits, 1);
});

test('浏览器/测试环境(window.nebula 不存在)直接走 navigator.clipboard', async () => {
  let channels = 0;
  const text = await runReadClipboard({
    api: async () => { channels += 1; return { supported: true, text: 'x' }; },
    window: {},
    navigator: { clipboard: { readText: async () => 'browser-text' } },
  });
  assert.equal(text, 'browser-text');
  assert.equal(channels, 0, '没有 window.nebula 时不该调用 IPC');
});

test('粘贴路径统一:entry.js 复用 readClipboardText,terminal.js 只留一处降级调用', async () => {
  const entry = await read('../src/modules/entry/command-registry.js');
  const terminal = await read('../src/modules/terminal.js');
  assert.equal(entry.includes('navigator.clipboard.readText'), false,
    'entry.js 的 term.paste 必须复用 terminal.js 的 readClipboardText');
  // 只数代码行(注释里出现这个名字是文档,不是调用)
  const code = terminal.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  const hits = code.match(/navigator\.clipboard\.readText/g) || [];
  assert.equal(hits.length, 1,
    `terminal.js 代码里 navigator.clipboard.readText 只应出现在 readClipboardText 降级分支,实际 ${hits.length} 处`);
  assert.match(terminal, /api\('clipboard:readText'\)/, 'readClipboardText 必须调用 clipboard:readText 原生通道');
  // 快捷键分支仍要 preventDefault:否则 keydown 默认粘贴 + 手动插入 = 双倍粘贴
  assert.match(terminal,
    /if \(matchAction\('term\.paste', ev\)\) \{[\s\S]{0,400}?ev\.preventDefault\(\);[\s\S]{0,200}?readClipboardText\(\)/,
    'term.paste 分支必须先 preventDefault 再读剪贴板');
});

test('三层命名一致:shim ↔ Rust command ↔ 前端命令与菜单', async () => {
  const [shim, lib, commandsRs, win32Rs, entry, spec] = await Promise.all([
    read('../src/nebula-shim.js'),
    read('../src-tauri/src/lib.rs'),
    read('../src-tauri/src/commands/app.rs'),
    read('../src-tauri/src/win32.rs'),
    read('../src/modules/entry/command-registry.js'),
    read('../src/shared/menu-spec.js'),
  ]);

  assert.match(shim, /bringAllToFront: \(\) => tauri\.core\.invoke\('nebula_bring_all_windows_to_front'\)/,
    'shim 必须把 bringAllToFront 桥到 nebula_bring_all_windows_to_front');
  assert.match(lib, /fn nebula_bring_all_windows_to_front\(/, 'lib.rs 必须定义该命令');
  assert.match(lib, /generate_handler!\[[\s\S]*?nebula_bring_all_windows_to_front[\s\S]*?\]/,
    '命令必须注册进 generate_handler!,否则 invoke 报 not allowed');
  assert.match(entry, /registerCommand\('window\.bringAllToFront'/, '前端必须注册 window.bringAllToFront');
  assert.match(spec, /cmd\('window\.bringAllToFront'\)/, 'macOS「视图」栏必须挂这条命令');
  assert.equal(spec.includes("pre('BringAllToFront'"), false, '不得再挂系统预定义项 arrangeInFront:');

  assert.match(commandsRs, /"clipboard:readText" =>/, 'IPC 必须提供 clipboard:readText');
  assert.match(win32Rs, /pub fn read_clipboard_text\(\)/, 'win32.rs 必须提供原生读取实现');
  assert.match(win32Rs, /NSPasteboard::generalPasteboard\(\)/, 'macOS 必须直读 NSPasteboard(不走 pbpaste 子进程)');
});
