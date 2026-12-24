// Batch B3（词级 Diff、3px 状态条与确认卡键位提示）单元测试。
// Run: node --experimental-vm-modules --test tests/ai-diff-confirm-motion.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';
import { readAllCss } from './helpers/source-bundle.mjs';
import { tokenizeDiffLine, diffLineWords, annotateDiffPairs } from '../src/shared/word-diff.js';

/* ---------------- 1. word-diff.js 纯函数测试 ---------------- */

test('tokenizeDiffLine: 按空白/标识符/标点切分并严格还原原串', () => {
  assert.deepEqual(tokenizeDiffLine(''), []);
  assert.deepEqual(tokenizeDiffLine(null), []);
  const samples = [
    '    worker_connections  1024;',
    'proxy_pass http://127.0.0.1:8080/api?v=2;',
    '配置_项 = "值-123" # 注释',
    '   \t  ',
  ];
  for (const s of samples) {
    const tokens = tokenizeDiffLine(s);
    assert.ok(tokens.length > 0);
    assert.equal(tokens.join(''), s, `token 拼接必须严格还原原串: ${s}`);
  }
  assert.deepEqual(tokenizeDiffLine('foo_1 = 42;'), ['foo_1', ' ', '=', ' ', '42', ';']);
});

test('diffLineWords: 仅高亮变更词并保持精确文本还原', () => {
  const oldLine = '    worker_connections  1024;';
  const newLine = '    worker_connections  4096;';
  const { oldPieces, newPieces } = diffLineWords(oldLine, newLine);

  assert.equal(oldPieces.map((p) => p.text).join(''), oldLine);
  assert.equal(newPieces.map((p) => p.text).join(''), newLine);
  assert.deepEqual(oldPieces.filter((p) => p.changed).map((p) => p.text), ['1024']);
  assert.deepEqual(newPieces.filter((p) => p.changed).map((p) => p.text), ['4096']);
  assert.equal(oldPieces.filter((p) => !p.changed).map((p) => p.text).join(''), '    worker_connections  ;');
});

test('diffLineWords: 同一行多处修改各自精确标出', () => {
  const oldLine = 'listen 80 default_server; # old';
  const newLine = 'listen 443 ssl; # new';
  const { oldPieces, newPieces } = diffLineWords(oldLine, newLine);

  assert.equal(oldPieces.map((p) => p.text).join(''), oldLine);
  assert.equal(newPieces.map((p) => p.text).join(''), newLine);
  const oldChanged = oldPieces.filter((p) => p.changed).map((p) => p.text.trim());
  const newChanged = newPieces.filter((p) => p.changed).map((p) => p.text.trim());
  assert.ok(oldChanged.some((t) => t.includes('80')));
  assert.ok(oldChanged.some((t) => t.includes('old')));
  assert.ok(newChanged.some((t) => t.includes('443')));
  assert.ok(newChanged.some((t) => t.includes('new')));
});

test('diffLineWords: 相似度 < 25% 自动降级整行不拆词涂花', () => {
  const oldLine = 'alpha beta gamma delta epsilon';
  const newLine = 'one two three four five six';
  const { oldPieces, newPieces } = diffLineWords(oldLine, newLine);

  assert.deepEqual(oldPieces, [{ text: oldLine, changed: false }]);
  assert.deepEqual(newPieces, [{ text: newLine, changed: false }]);
});

test('diffLineWords: 超过 200 token 上限时安全降级 O(1) 且不丢字符', () => {
  const base = Array.from({ length: 120 }, (_, i) => `k${i}`).join(' '); // 239 tokens
  const oldLine = base + ' oldVal';
  const newLine = base + ' newVal';
  assert.ok(tokenizeDiffLine(oldLine).length > 200);
  const { oldPieces, newPieces } = diffLineWords(oldLine, newLine);

  assert.deepEqual(oldPieces, [{ text: oldLine, changed: false }]);
  assert.deepEqual(newPieces, [{ text: newLine, changed: false }]);
});

test('diffLineWords: 边界情况（空串、相等行、仅空白差异）严格还原', () => {
  assert.deepEqual(diffLineWords('', 'abc'), { oldPieces: [], newPieces: [{ text: 'abc', changed: false }] });
  assert.deepEqual(diffLineWords('same', 'same'), {
    oldPieces: [{ text: 'same', changed: false }],
    newPieces: [{ text: 'same', changed: false }],
  });
  assert.deepEqual(diffLineWords('   ', '\t\t'), {
    oldPieces: [{ text: '   ', changed: false }],
    newPieces: [{ text: '\t\t', changed: false }],
  });
});

test('annotateDiffPairs: 连续 del/add 块按序一一配对，多余行保持无词级高亮', () => {
  assert.deepEqual(annotateDiffPairs(null), []);
  const rows = [
    { kind: 'del', ln: 10, text: 'port = 8080' },
    { kind: 'del', ln: 11, text: 'host = "127.0.0.1"' },
    { kind: 'add', ln: 10, text: 'port = 9090' },
    { kind: 'ctx', ln: 12, text: 'timeout = 30' },
    { kind: 'add', ln: 13, text: 'retries = 3' },
  ];
  const out = annotateDiffPairs(rows);
  assert.equal(out.length, 5);
  // 第 1 对（del[0] <-> add[0]）有词级高亮
  assert.deepEqual(out[0].pieces.filter((p) => p.changed).map((p) => p.text), ['8080']);
  assert.deepEqual(out[2].pieces.filter((p) => p.changed).map((p) => p.text), ['9090']);
  // 多余的 del[1]、ctx、独立 add[4] 均不拆词高亮
  assert.equal(out[1].pieces.some((p) => p.changed), false);
  assert.equal(out[3].pieces.some((p) => p.changed), false);
  assert.equal(out[4].pieces.some((p) => p.changed), false);
  // 每行 pieces 拼接严格等于原 text
  for (let i = 0; i < rows.length; i++) {
    assert.equal(out[i].pieces.map((p) => p.text).join(''), rows[i].text);
    assert.equal(out[i].ln, rows[i].ln);
    assert.equal(out[i].kind, rows[i].kind);
  }
});

/* ---------------- 2. confirm-cards.js VM DOM 测试 ---------------- */

const MATCH = (node, sel) => sel.split(',').map((s) => s.trim()).filter(Boolean).some((one) => {
  if (one.startsWith('.')) return node.className.split(/\s+/).includes(one.slice(1));
  if (one.startsWith('#')) return node.attrs.id === one.slice(1);
  return node.tagName === one;
});

class El {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attrs = {};
    this.listeners = new Map();
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.style = {};
    this.classList = {
      add: (c) => { if (!this.className.split(/\s+/).includes(c)) this.className = (this.className + ' ' + c).trim(); },
      remove: (c) => { this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
      contains: (c) => this.className.split(/\s+/).includes(c),
    };
    this._text = '';
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); for (const c of this.children) c.parentNode = null; this.children = []; }
  set innerHTML(v) { this.textContent = String(v).replace(/<[^>]+>/g, ''); }
  get innerHTML() { return this._text; }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') { this._text += n; continue; }
      if (!n) continue;
      if (n.parentNode) n.remove();
      n.parentNode = this;
      this.children.push(n);
    }
  }
  remove() {
    const p = this.parentNode;
    if (!p) return;
    const i = p.children.indexOf(this);
    if (i >= 0) p.children.splice(i, 1);
    this.parentNode = null;
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  dispatchEvent(ev) {
    const type = typeof ev === 'string' ? ev : ev?.type;
    const event = { type, target: this, currentTarget: this, stopPropagation() {}, preventDefault() {}, ...(typeof ev === 'object' ? ev : {}) };
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
  }
  focus() {}
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (MATCH(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

async function setupUi() {
  const container = new El('div');
  const anchor = new El('div');
  anchor.className = 'ai-confirm-anchor hidden';
  const els = new Map([['#ai-confirm-anchor', anchor]]);
  const doc = {
    activeElement: null,
    createElement: (tag) => new El(tag),
    querySelector: (sel) => els.get(sel) || null,
  };
  const context = vm.createContext({
    console,
    document: doc,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const load = async (p) => new vm.SourceTextModule(await readFile(new URL(p, import.meta.url), 'utf8'), { context });
  const icons = await load('../src/shared/icons.js');
  await icons.link(() => {});
  await icons.evaluate();
  const hostSearch = await load('../src/shared/ai-host-search.js');
  await hostSearch.link(() => {});
  await hostSearch.evaluate();
  const core = new vm.SyntheticModule(['$', 'api', 'copyText'], function () {
    this.setExport('$', (sel) => els.get(sel) || null);
    this.setExport('api', async () => ({ ok: true }));
    this.setExport('copyText', async () => true);
  }, { context });
  const hosts = new vm.SyntheticModule(['escapeHtml'], function () {
    this.setExport('escapeHtml', (s) => String(s));
  }, { context });
  const ai = new vm.SyntheticModule(['threadBusy'], function () {
    this.setExport('threadBusy', () => false);
  }, { context });
  const popover = new vm.SyntheticModule(['openAnchoredPopover', 'closeAnchoredPopover', 'positionAnchoredElement'], function () {
    this.setExport('openAnchoredPopover', () => {});
    this.setExport('closeAnchoredPopover', () => false);
    this.setExport('positionAnchoredElement', () => null);
  }, { context });
  const { namespace: ui } = await loadVmGraph('src/modules/ai-agent-ui.js', {
    context,
    stubs: {
      '../shared/icons.js': icons,
      '../shared/ai-host-search.js': hostSearch,
      './core.js': core,
      './hosts.js': hosts,
      './ai.js': ai,
      './popover.js': popover,
    },
  });
  const adapter = ui.createAgentAdapter({ mount: (node) => container.append(node) });
  return { adapter, container, anchor };
}

test('Diff 审阅卡: 配对 del/add 行渲染词级高亮且 .diff-code.textContent 严格保留原行', async () => {
  const { adapter, anchor } = await setupUi();
  const step = { id: 'd1', tool: 'edit_file', args: { path: '/etc/nginx/nginx.conf' }, status: 'running' };
  adapter.stepStart(step);
  const diff = [
    { kind: 'del', ln: 14, text: '    worker_connections  1024;' },
    { kind: 'add', ln: 14, text: '    worker_connections  4096;' },
    { kind: 'del', ln: 20, text: 'alpha beta gamma delta epsilon;' },
    { kind: 'add', ln: 20, text: 'one two three four five;' },
    { kind: 'add', ln: 21, text: 'keepalive_timeout 65;' },
  ];
  const pending = adapter.requestDiffConfirm({
    step,
    host: 'web-01',
    path: '/etc/nginx/nginx.conf',
    mode: '0644',
    oldSha: 'a'.repeat(64),
    newSha: 'b'.repeat(64),
    backup: '/etc/nginx/nginx.conf.bak',
    diff,
  });

  const lines = anchor.querySelectorAll('.diff-line');
  assert.equal(lines.length, 5);
  // 配对高相似度行：仅变更词标出 .diff-word-del / .diff-word-add
  assert.deepEqual(lines[0].querySelectorAll('.diff-word-del').map((n) => n.textContent), ['1024']);
  assert.deepEqual(lines[1].querySelectorAll('.diff-word-add').map((n) => n.textContent), ['4096']);
  // 低相似度行（< 25%）和未配对新增行：不涂花
  assert.equal(lines[2].querySelectorAll('.diff-word-del').length, 0);
  assert.equal(lines[3].querySelectorAll('.diff-word-add').length, 0);
  assert.equal(lines[4].querySelectorAll('.diff-word-add').length, 0);
  // 所有行 .diff-code.textContent 严格等于精确原始行
  for (let i = 0; i < diff.length; i++) {
    const expected = (diff[i].kind === 'del' ? '- ' : '+ ') + diff[i].text;
    assert.equal(lines[i].querySelector('.diff-code').textContent, expected);
  }

  // Diff 审阅卡主按钮带 ↵ + aria-keyshortcuts="Enter"，跳过带 Esc + aria-keyshortcuts="Escape"
  const buttons = anchor.querySelector('.ai-confirm-actions').querySelectorAll('button');
  assert.deepEqual(buttons.map((b) => b.textContent), ['确认写入', '跳过']);
  assert.equal(buttons[0].getAttribute('aria-keyshortcuts'), 'Enter');
  const runKbd = buttons[0].querySelector('.nb-kbd-hint');
  assert.ok(runKbd && runKbd.tagName === 'kbd');
  assert.equal(runKbd.getAttribute('aria-hidden'), 'true');
  assert.equal(runKbd.dataset.key, '↵');

  assert.equal(buttons[1].getAttribute('aria-keyshortcuts'), 'Escape');
  const skipKbd = buttons[1].querySelector('.nb-kbd-hint');
  assert.ok(skipKbd && skipKbd.tagName === 'kbd');
  assert.equal(skipKbd.getAttribute('aria-hidden'), 'true');
  assert.equal(skipKbd.dataset.key, 'Esc');

  anchor.querySelector('.ai-confirm-diff').dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal((await pending).decision, 'skip');
});

test('确认卡键位提示安全不变量: normal 挂 Enter+Esc；danger 与 egress 严禁主按钮 Enter 提示或绑定', async () => {
  const { adapter, anchor } = await setupUi();

  // 1) tier === 'normal'
  const sNorm = { id: 'c-norm', tool: 'exec', args: { cmd: 'systemctl status nginx' }, status: 'running' };
  adapter.stepStart(sNorm);
  const pNorm = adapter.requestConfirm({ step: sNorm, tier: 'normal', cmd: sNorm.args.cmd });
  const normBtns = anchor.querySelector('.ai-confirm-actions').querySelectorAll('button');
  const normRun = normBtns[0];
  const normSkip = normBtns[normBtns.length - 1];
  assert.equal(normRun.getAttribute('aria-keyshortcuts'), 'Enter');
  assert.equal(normRun.querySelector('.nb-kbd-hint')?.dataset.key, '↵');
  assert.equal(normRun.querySelector('.nb-kbd-hint')?.getAttribute('aria-hidden'), 'true');
  assert.equal(normSkip.getAttribute('aria-keyshortcuts'), 'Escape');
  assert.equal(normSkip.querySelector('.nb-kbd-hint')?.dataset.key, 'Esc');
  normRun.dispatchEvent({ type: 'click' });
  assert.equal((await pNorm).decision, 'run');

  // 2) tier === 'danger' & tier === 'egress'
  for (const tier of ['danger', 'egress']) {
    const s = { id: `c-${tier}`, tool: 'exec', args: { cmd: tier === 'danger' ? 'rm -rf /tmp/x' : 'curl https://x.test' }, status: 'running' };
    adapter.stepStart(s);
    let settled = false;
    const p = adapter.requestConfirm({ step: s, tier, cmd: s.args.cmd }).then((r) => { settled = true; return r; });
    const card = anchor.querySelector('.ai-confirm');
    const btns = card.querySelector('.ai-confirm-actions').querySelectorAll('button');
    const primary = btns[0];
    const skip = btns[btns.length - 1];

    assert.equal(primary.querySelector('.nb-kbd-hint'), null, `${tier}: 主按钮严禁渲染 Enter 键位提示`);
    assert.equal(primary.getAttribute('aria-keyshortcuts'), null, `${tier}: 主按钮严禁绑定 Enter 快捷键语义`);
    assert.equal(skip.getAttribute('aria-keyshortcuts'), 'Escape', `${tier}: 跳过按钮保留 Esc 快捷键`);
    assert.equal(skip.querySelector('.nb-kbd-hint')?.dataset.key, 'Esc');

    // 在卡片上按 Enter 绝不能触发执行
    card.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await Promise.resolve();
    assert.equal(settled, false, `${tier}: 回车键绝不能触发自动执行`);

    // Escape 正常跳过
    card.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal((await p).decision, 'skip');
  }
});

test('CSS 契约: 3px 绿/斜纹红状态条、词级高亮与 data-key 键位渲染', async () => {
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  assert.match(css, /\.diff-line\s*\{[^}]*position:\s*relative[^}]*padding:\s*0 4px 0 8px/);
  assert.match(css, /\.diff-line\.add::before\s*\{[^}]*background:\s*var\(--diff-add-bar\)/);
  assert.match(css, /\.diff-line\.del::before\s*\{[^}]*background:\s*var\(--diff-del-hatch\)/);
  assert.match(css, /\.diff-word-add,\s*\.diff-word-del\s*\{[^}]*box-decoration-break:\s*clone/);
  assert.match(css, /\.diff-word-add\s*\{[^}]*background:\s*var\(--diff-word-add-bg\)/);
  assert.match(css, /\.diff-word-del\s*\{[^}]*background:\s*var\(--diff-word-del-bg\)/);
  assert.match(css, /\.nb-kbd-hint\[data-key\]::after\s*\{[^}]*content:\s*attr\(data-key\)/);
});
