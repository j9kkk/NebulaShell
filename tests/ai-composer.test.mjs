import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readAllCss } from './helpers/source-bundle.mjs';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';

class FakeNode {
  constructor(tag = 'div', nodeType = 1) {
    this.nodeType = nodeType;
    this.tagName = nodeType === 1 ? tag.toUpperCase() : '';
    this._nodeValue = '';
    this.value = '';
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this._text = '';
    this._attrs = new Map();
    this._classes = new Set();
    this.listeners = new Map();
    this.classList = {
      add: (...xs) => xs.forEach((x) => this._classes.add(x)),
      remove: (...xs) => xs.forEach((x) => this._classes.delete(x)),
      contains: (x) => this._classes.has(x),
      toggle: (x, on) => {
        const add = on !== undefined ? !!on : !this._classes.has(x);
        if (add) this._classes.add(x); else this._classes.delete(x);
        return add;
      },
    };
  }
  get childNodes() { return this.children; }
  // 真实 Chromium 里给 Text.nodeValue 赋值会把 selection 坍缩到节点偏移 0：
  // 单测 mock 复刻这个行为，才能覆盖「改写后必须手动恢复 caret」的回归。
  get nodeValue() { return this._nodeValue; }
  set nodeValue(val) {
    this._nodeValue = String(val ?? '');
    this.ownerDocument?._onTextWrite?.(this);
  }
  get className() { return [...this._classes].join(' '); }
  set className(val) {
    this._classes.clear();
    for (const c of String(val || '').split(/\s+/).filter(Boolean)) this._classes.add(c);
  }
  get textContent() {
    if (this.nodeType === 3) return this.nodeValue;
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(val) {
    if (this.nodeType === 3) {
      this.nodeValue = String(val ?? '');
    } else {
      this._text = String(val ?? '');
      this.children = [];
    }
  }
  setAttribute(k, v) { this._attrs.set(k, String(v)); }
  getAttribute(k) { return this._attrs.get(k) ?? null; }
  removeAttribute(k) { this._attrs.delete(k); }
  appendChild(child) {
    if (!child) return child;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(newNode, refNode) {
    if (!newNode) return newNode;
    newNode.parentNode = this;
    const idx = this.children.indexOf(refNode);
    if (idx >= 0) this.children.splice(idx, 0, newNode);
    else this.children.push(newNode);
    return newNode;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  replaceChild(newNode, oldNode) {
    const idx = this.children.indexOf(oldNode);
    if (idx >= 0) {
      newNode.parentNode = this;
      this.children.splice(idx, 1, newNode);
      oldNode.parentNode = null;
    }
    return oldNode;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx > 0 ? this.parentNode.children[idx - 1] : null;
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._text = '';
    for (const n of nodes) this.appendChild(n);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const ch of n.children || []) {
        if (sel === '.ai-chip' && ch.classList?.contains('ai-chip')) out.push(ch);
        if (sel === '.ai-chip[data-out="true"]' && ch.classList?.contains('ai-chip') && ch.dataset?.out === 'true') out.push(ch);
        if (sel === '.ai-mention-row' && ch.classList?.contains('ai-mention-row')) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
}

async function setupComposer() {
  const input = new FakeNode('div', 1);
  input.id = 'ai-input';
  const pop = new FakeNode('div', 1);
  pop.id = 'ai-mention-pop';
  pop.classList.add('hidden');
  // 最小 Selection / Range 模拟：真实 Chromium 下改写 nodeValue 会把 caret 打回 0，
  // 这里用 `_onTextWrite` 复刻，用来断言 trimPathSpaces 之后 caret 仍在 `:` 之后。
  const selection = {
    rangeCount: 1,
    isCollapsed: true,
    anchorNode: null,
    anchorOffset: 0,
    removeAllRanges() { this.anchorNode = null; this.anchorOffset = 0; },
    addRange(range) {
      this.anchorNode = range.startContainer;
      this.anchorOffset = range.startOffset;
    },
  };
  const win = {
    document: null,
    getSelection: () => selection,
  };
  const doc = {
    defaultView: win,
    createElement: (tag) => {
      const n = new FakeNode(tag, 1);
      n.ownerDocument = doc;
      return n;
    },
    createTextNode: (txt) => {
      const n = new FakeNode('#text', 3);
      n.nodeValue = String(txt ?? '');
      n.ownerDocument = doc;
      return n;
    },
    querySelector: (sel) => {
      if (sel === '#ai-input') return input;
      if (sel === '#ai-mention-pop') return pop;
      return null;
    },
  };
  input.ownerDocument = doc;
  pop.ownerDocument = doc;
  win.document = doc;

  // 改写文本节点 → 模拟浏览器把 caret 坍缩到偏移 0。
  doc._onTextWrite = (node) => {
    if (selection.anchorNode === node) selection.anchorOffset = 0;
  };
  doc.createRange = () => ({
    startContainer: null,
    startOffset: 0,
    setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
    setEnd() {},
  });

  const context = vm.createContext({
    document: doc,
    window: win,
  });
  const core = new vm.SyntheticModule(['$'], function () {
    this.setExport('$', (sel) => doc.querySelector(sel));
  }, { context });
  const overlayMgr = new vm.SyntheticModule(['openOverlay', 'closeOverlay'], function () {
    this.setExport('openOverlay', () => {});
    this.setExport('closeOverlay', () => false);
  }, { context });
  // chip 上的脱敏盾牌走 icons 注册表；这里只关心节点结构，图标内容无关紧要。
  const iconsMod = new vm.SyntheticModule(['icon'], function () {
    this.setExport('icon', () => '<svg data-icon="shield"></svg>');
  }, { context });

  // `/` 斜杠指令模板是独立的纯数据模块：直接按同源加载，避免在测试里复制一份。
  const slash = new vm.SourceTextModule(
    await readFile(new URL('../src/shared/ai-slash.js', import.meta.url), 'utf8'),
    { context },
  );
  await slash.link(() => {});
  await slash.evaluate();
  const { namespace: composer } = await loadVmGraph('src/modules/ai-composer.js', {
    context,
    stubs: {
      './core.js': core,
      './overlay-manager.js': overlayMgr,
      '../shared/ai-slash.js': slash,
      '../shared/icons.js': iconsMod,
    },
  });
  return { composer, input, pop, doc, selection };
}

test('ai-composer: 纯文本读写、清空、data-empty 与草稿往返 (P3)', async () => {
  const { composer, input } = await setupComposer();
  composer.bindComposerEvents(input);
  assert.equal(input.dataset.empty, '1');
  assert.equal(composer.getComposerText(input), '');

  composer.setComposerText('排查 nginx 502', input);
  assert.equal(input.dataset.empty, '0');
  assert.equal(composer.getComposerText(input), '排查 nginx 502');
  assert.deepEqual([...composer.getComposerMentions(input)], []);
  assert.equal(composer.getComposerDraft(input), '排查 nginx 502');

  composer.clearComposer(input);
  assert.equal(input.dataset.empty, '1');
  assert.equal(composer.getComposerText(input), '');
});

test('ai-composer: `@主机:/路径` 补全浮层展示大小/目录/脱敏/禁止，扩权行只有一个 + (D2-1)', async () => {
  const { composer, input, pop } = await setupComposer();
  const host = { hostKey: 'h-edge', name: 'edge-hk-01', label: 'edge-hk-01' };
  composer.renderPathPop({
    host,
    dirPath: '/etc/nginx',
    prefix: '',
    inScope: false,
    entries: [
      { name: 'conf.d', dir: true, path: '/etc/nginx/conf.d' },
      { name: 'nginx.conf', dir: false, size: 3120, path: '/etc/nginx/nginx.conf', policy: 'allow' },
      { name: '.env.production', dir: false, size: 512, path: '/etc/nginx/.env.production', policy: 'redact' },
      { name: 'id_ed25519', dir: false, size: 411, path: '/etc/nginx/id_ed25519', policy: 'deny' },
    ],
    onPick: () => {},
    onAddScope: () => {},
  });
  assert.equal(pop.classList.contains('hidden'), false, '浮层展开');
  assert.equal(composer.mentionPopMode(), 'path');
  const rows = pop.querySelectorAll('.ai-mention-row');
  // 目录排在文件前面
  assert.match(rows[0].textContent, /conf\.d\/.*目录/);
  assert.match(rows[1].textContent, /nginx\.conf.*3\.0 KB/);
  assert.match(rows[2].textContent, /读取时脱敏/);
  assert.match(rows[3].textContent, /禁止引用/);
  // 范围外主机：显式扩权行只有一个 `+` 图标，文案里不再带 `+`（杜绝「+ + 将…」）
  const addRow = rows.find((r) => r.classList.contains('ai-path-add-scope'));
  assert.ok(addRow, '范围外主机给出显式扩权行');
  const plus = addRow.children.find((c) => c.classList.contains('ai-path-plus'));
  assert.equal(plus.textContent, '+');
  assert.equal(addRow.textContent, '+将「edge-hk-01」加入本会话范围并引用');
  assert.ok(!addRow.textContent.includes('+ +'), '不会渲染成双加号');
});

test('ai-composer: `@host:` 触发路径补全，选中文件插入轻量路径 chip（不读内容）', async () => {
  const { composer, input, pop } = await setupComposer();
  composer.setComposerText('@edge-hk-01:/var/ng', input);
  const textNode = input.children[0];
  const hit = composer.detectPathAtCursor(input);
  // 无 selection 环境退化到最后一个文本节点末尾
  assert.ok(hit, '识别出 @主机:/路径 触发点');
  assert.equal(hit.hostLabel, 'edge-hk-01');
  assert.equal(hit.path, '/var/ng');
  assert.equal(hit.dir, '/var/');
  assert.equal(hit.prefix, 'ng');

  const ok = composer.applyPathPickToComposer(
    { name: 'nginx.conf', dir: false, size: 3120, path: '/var/nginx.conf', policy: 'redact' },
    { ...hit, textNode, atOffset: 0 },
    input,
    { hostKey: 'h-edge', hostName: 'edge-hk-01' },
  );
  assert.equal(ok, true);
  const chips = composer.getComposerChips(input);
  assert.equal(chips.length, 1);
  assert.equal(chips[0].kind, 'file');
  assert.equal(chips[0].path, '/var/nginx.conf');
  assert.equal(chips[0].redact, true, 'Redact 档 chip 带盾牌标记');
  assert.equal(composer.getComposerText(input), '@edge-hk-01:/var/nginx.conf ', 'chip 序列化为路径文本，尾部留一个空格便于继续追问');
  assert.equal(pop.classList.contains('hidden'), true, '选完收起浮层');
});

test('ai-composer: 行首 `/` 填模板（不自动发送），↑↓ 只动候选索引 (D2-5)', async () => {
  const { composer, input, pop } = await setupComposer();
  composer.bindComposerEvents(input, { getScopeHosts: () => [] });
  composer.setComposerText('/', input);
  input.listeners.get('input')?.();
  assert.equal(composer.mentionPopMode(), 'slash');
  const rows = pop.querySelectorAll('.ai-mention-row');
  assert.equal(rows.length, 6, '5 个模板指令 + 1 个动作指令(/compact)');
  assert.equal(rows.at(-1).dataset.kind, 'action');
  assert.equal(rows[0].dataset.kind, 'template');
  assert.match(pop.children.find((c) => c.classList.contains('ai-mention-hd'))?.textContent ?? '', /斜杠指令（↑↓ 选择 · Enter 执行\/填入 · Esc 关闭）/);
  composer.handleComposerKeydown({ key: 'ArrowDown', preventDefault() {} }, input);
  composer.handleComposerKeydown({ key: 'Enter', shiftKey: false, preventDefault() {} }, input);
  const text = composer.getComposerText(input);
  assert.match(text, /^请分析以下日志/, '回车填入 /log 模板而不是发送');
  assert.equal(composer.isMentionPopOpen(), false);
});

test('ai-composer: 选中动作型 `/compact` 清空片段并触发 onSlashAction，不填模板', async () => {
  const { composer, input, pop } = await setupComposer();
  const fired = [];
  composer.bindComposerEvents(input, {
    getScopeHosts: () => [],
    onSlashAction: (cmd) => fired.push(cmd.id),
  });
  composer.setComposerText('/com', input);
  input.listeners.get('input')?.();
  assert.equal(composer.mentionPopMode(), 'slash');
  const rows = pop.querySelectorAll('.ai-mention-row');
  assert.equal(rows.length, 1, '前缀 /com 只命中 /compact');
  assert.equal(rows[0].dataset.slash, 'compact');

  rows[0].listeners.get('click')?.({ stopPropagation() {} });
  assert.deepEqual([...fired], ['compact'], '点击触发 onSlashAction');
  assert.equal(composer.getComposerText(input), '', '行首 `/com` 片段被清掉,不填模板');
  assert.equal(composer.isMentionPopOpen(), false, '浮层收起');
});

test('ai-composer: 键盘选中等价于点击动作指令（Enter 执行 /compact）', async () => {
  const { composer, input } = await setupComposer();
  const fired = [];
  composer.bindComposerEvents(input, {
    getScopeHosts: () => [],
    onSlashAction: (cmd) => fired.push(cmd.id),
  });
  composer.setComposerText('/compact', input);
  input.listeners.get('input')?.();
  assert.equal(composer.mentionPopMode(), 'slash');
  composer.handleComposerKeydown({ key: 'Enter', shiftKey: false, preventDefault() {} }, input);
  assert.deepEqual([...fired], ['compact']);
  assert.equal(composer.getComposerText(input), '');
  assert.equal(composer.isMentionPopOpen(), false);
});

test('ai-composer: 含内联 chip 的分段序列化、mentions 提取与 scope 失效灰化 (F10/F11/F13/F21)', async () => {
  const { composer, input } = await setupComposer();
  composer.setComposerSegs([
    { type: 'text', text: '对比 ' },
    { type: 'chip', hostKey: 'h-web-01', label: 'web-prod-01' },
    { type: 'text', text: ' 和 @outside-host 的日志 ' },
    { type: 'chip', hostKey: 'h-db-02', label: 'db-prod-02' },
  ], input);

  assert.equal(composer.getComposerText(input), '对比 @web-prod-01 和 @outside-host 的日志 @db-prod-02');
  // 范围外手打的 @outside-host 是纯文本，不进 mentions
  assert.deepEqual([...composer.getComposerMentions(input)], ['h-web-01', 'h-db-02']);

  // 当 h-db-02 被移出 scope 时，对应 chip 标为 data-out="true"
  const res1 = composer.refreshComposerChipsScope(['h-web-01'], input);
  assert.equal(res1.outCount, 1);
  assert.deepEqual([...res1.outLabels], ['db-prod-02']);
  assert.deepEqual([...composer.getComposerMentions(input)], ['h-web-01'], '失效 chip 默认不计入有效 mentions');
  assert.deepEqual([...composer.getComposerMentions(input, { includeOut: true })], ['h-web-01', 'h-db-02']);

  // 重新勾回 h-db-02 后自动恢复正常态（F25）
  const res2 = composer.refreshComposerChipsScope(['h-web-01', 'h-db-02'], input);
  assert.equal(res2.outCount, 0);
  assert.deepEqual([...composer.getComposerMentions(input)], ['h-web-01', 'h-db-02']);
});

test('ai-composer: @ 触发检测、#ai-mention-pop 渲染与键盘选择插入 chip (P4 / F9)', async () => {
  const { composer, input, pop } = await setupComposer();
  const scopeHosts = [
    { hostKey: 'h-web-01', name: 'web-prod-01', address: '10.0.1.11 · root', connected: true },
    { hostKey: 'h-db-02', name: 'db-prod-02', address: '10.0.1.25 · root', connected: true },
  ];
  composer.bindComposerEvents(input, {
    getScopeHosts: () => scopeHosts,
  });

  // 1. 输入 user@host 邮箱/SSH 串不触发 @ 浮层
  composer.setComposerText('root@10.0.1.11', input);
  input.listeners.get('input')?.();
  assert.equal(composer.isMentionPopOpen(), false);

  // 2. 输入 "排查 @" 立刻触发 #ai-mention-pop，列出全部 2 台范围内主机
  composer.setComposerText('排查 @', input);
  input.listeners.get('input')?.();
  assert.equal(composer.isMentionPopOpen(), true);
  assert.equal(pop.classList.contains('hidden'), false);
  const rows = [...pop.querySelectorAll('.ai-mention-row')].filter((r) => !r.classList.contains('all'));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].classList.contains('active'), true);
  // 多机范围首行额外提供 @全部主机（不参与 ↑/↓ 候选索引）
  const allRow = pop.querySelectorAll('.ai-mention-row').find((r) => r.classList.contains('all'));
  assert.ok(allRow, '多机范围首行提供 @全部主机');
  assert.match(allRow.textContent, /全部主机/);

  // 3. 按 ArrowDown 切换到第 2 台（db-prod-02），按 Enter 插入 chip
  const downConsumed = composer.handleComposerKeydown({ key: 'ArrowDown', preventDefault() {} }, input);
  assert.equal(downConsumed, true);
  assert.equal(rows[1].classList.contains('active'), true);

  const enterConsumed = composer.handleComposerKeydown({ key: 'Enter', shiftKey: false, preventDefault() {} }, input);
  assert.equal(enterConsumed, true);
  assert.equal(composer.isMentionPopOpen(), false);
  assert.equal(composer.getComposerText(input), '排查 @db-prod-02 ');
  assert.deepEqual([...composer.getComposerMentions(input)], ['h-db-02']);
});

test('ai-composer: 选中 @主机 chip 后敲冒号自动吞空格并接上二段补全 (D2-1)', async () => {
  const { composer, input, pop, selection } = await setupComposer();
  // insertChipAtMention 落地的形态：chip 原子节点 + 尾随空格文本节点
  const host = { hostKey: 'h-edge', name: 'edge-hk-01', label: 'edge-hk-01' };
  assert.equal(composer.insertChipAtMention(host, input), true);
  const chip = input.children.find((c) => c.classList.contains('ai-chip'));
  assert.ok(chip, 'chip 已插入');
  const tail = input.children[input.children.length - 1];
  assert.equal(tail.nodeType, 3);
  tail.nodeValue = ' :'; // 用户随后敲 ':'，落成 chip + " :"
  // 真实 Chromium：caret 停在冒号之后（" :" 的第 2 个偏移）
  selection.anchorNode = tail;
  selection.anchorOffset = 2;

  // input 事件 → checkMention 会先跑 trimPathSpaces
  let pathCalls = 0;
  composer.bindComposerEvents(input, {
    getScopeHosts: () => [],
    getHostByLabel: () => host,
    loadPathRows: async () => { pathCalls += 1; return { dir: '/', inScope: true, entries: [] }; },
  });
  input.listeners.get('input')?.();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pathCalls, 1, 'checkPath 真的跑了 loadPathRows');
  await new Promise((r) => setImmediate(r));
  const last = input.children[input.children.length - 1];
  assert.equal(last.nodeValue, ':', 'chip 与冒号之间的空格被吞掉');
  assert.equal(selection.anchorNode, last, 'caret 仍落在冒号所在的文本节点');
  assert.equal(selection.anchorOffset, 1, ' caret 恢复到冒号之后，而不是被打回偏移 0');

  const hit = composer.detectPathAtCursor(input);
  assert.ok(hit, '从 chip + 冒号识别出二段补全触发点');
  assert.equal(hit.hostLabel, 'edge-hk-01');
  assert.equal(hit.path, '');
  assert.equal(hit.chipEl, chip);
  assert.equal(composer.mentionPopMode(), 'path', '立即触发 sftp:list 路径浮层');

  // 目录下钻：chip 被吸收进 `@host:/path/` 文本，不会留下两颗 @host
  composer.applyPathPickToComposer(
    { name: 'etc', dir: true, path: '/etc' },
    hit,
    input,
    { hostKey: 'h-edge', hostName: 'edge-hk-01' },
  );
  assert.equal(composer.getComposerText(input).trim(), '@edge-hk-01:/etc/');
  assert.equal(composer.getComposerChips(input).length, 0, '目录下钻阶段不残留 host chip');
});

test('ai-composer: 手打 `@host: ` 吞尾部空格后 caret 仍在冒号之后，浮层保持打开', async () => {
  const { composer, input, selection } = await setupComposer();
  const host = { hostKey: 'h-edge', name: 'edge-hk-01', label: 'edge-hk-01' };
  composer.setComposerText('看下 @edge-hk-01: ', input);
  const textNode = input.children[0];
  selection.anchorNode = textNode;
  selection.anchorOffset = textNode.nodeValue.length;

  let pathCalls = 0;
  composer.bindComposerEvents(input, {
    getScopeHosts: () => [],
    getHostByLabel: () => host,
    loadPathRows: async () => { pathCalls += 1; return { dir: '/', inScope: true, entries: [] }; },
  });
  input.listeners.get('input')?.();
  await new Promise((r) => setImmediate(r));

  assert.equal(textNode.nodeValue, '看下 @edge-hk-01:', '行内尾部空格被吞掉');
  assert.equal(selection.anchorNode, textNode);
  assert.equal(selection.anchorOffset, textNode.nodeValue.length, 'caret 仍在冒号之后（不被重置到偏移 0）');
  assert.equal(pathCalls, 1, '二段补全照常拉 sftp:list');
  assert.equal(composer.mentionPopMode(), 'path', '浮层保持打开可继续下钻');
  const hit = composer.detectPathAtCursor(input);
  assert.ok(hit && hit.hostLabel === 'edge-hk-01' && hit.path === '', '触发点仍是 @edge-hk-01:');
});

test('ai-composer: 终端选区/指标快照 chip 不参与主机 scope 校验，文件 chip 提示主机名 (D2-2)', async () => {
  const { composer, input } = await setupComposer();
  composer.setComposerSegs([
    { type: 'chip', kind: 'term', hostKey: 'h-gone', label: '>_ 终端选区 · 3 行', text: 'a\nb\nc' },
    { type: 'chip', kind: 'snap', hostKey: '', label: 'CPU 96%', text: 'CPU 96%' },
    { type: 'chip', kind: 'file', hostKey: 'h-file', hostName: 'cache-03', label: 'nginx.conf', path: '/etc/nginx/nginx.conf' },
  ], input);
  const res = composer.refreshComposerChipsScope(['h-live'], input);
  assert.equal(res.outCount, 1, '只有越界的 file chip 被标记');
  assert.deepEqual([...res.outLabels], ['cache-03'], '提示条给主机名而不是文件名');
  const chips = composer.getComposerChips(input);
  assert.equal(chips[0].out, false, '终端选区 chip 永不被 scope 判失效');
  assert.equal(chips[1].out, false, '指标快照 chip 永不被 scope 判失效');
});

test('ai-composer: Redact 档路径 chip 带琥珀盾牌与「读取时脱敏」标识', async () => {
  const { composer, input } = await setupComposer();
  composer.insertComposerChip({
    kind: 'file', hostKey: 'h-edge', hostName: 'edge-hk-01', label: '.env.production',
    path: '/srv/app/.env.production', redact: true, policy: 'redact',
  }, input);
  const chip = input.children.find((c) => c.classList.contains('ai-chip'));
  assert.ok(chip, 'chip 已插入');
  const shield = chip.children.find((c) => c.classList.contains('ai-chip-shield'));
  assert.ok(shield, 'Redact 档渲染盾牌图标');
  assert.match(shield.innerHTML, /shield/);
  assert.match(chip.title, /读取时脱敏/);
});

test('ai-composer: 路径补全浮层标题始终带冒号', async () => {
  const { composer, pop } = await setupComposer();
  composer.renderPathPop({
    host: { hostKey: 'h-edge', name: 'edge-hk-01', label: 'edge-hk-01' },
    dirPath: '/etc/nginx/',
    entries: [{ name: 'nginx.conf', dir: false, size: 10, path: '/etc/nginx/nginx.conf' }],
    inScope: true,
  });
  const hd = pop.children.find((c) => c.classList.contains('ai-mention-hd'));
  assert.equal(hd.textContent.startsWith('@edge-hk-01:/etc/nginx/'), true, hd.textContent);
});

/* =============== 空态光标 / IME 组合态 回归 =============== */

test('ai-composer: IME 组合起手写 data-composing，compositionend 与重绘草稿都会清除', async () => {
  const { composer, input } = await setupComposer();
  composer.bindComposerEvents(input);
  assert.equal(input.dataset.composing, undefined, '起手前无组合态标记');
  assert.equal(input.getAttribute('data-composing'), null);

  input.listeners.get('compositionstart')?.();
  assert.equal(input.dataset.composing, '1', 'compositionstart 写入 dataset.composing');
  assert.equal(input.getAttribute('data-composing'), '1', '同时写 data-composing 属性(CSS 选择器口径)');
  // 组合态期间不弹 @ / 路径浮层，仍由 isComposing 反映
  assert.equal(composer.isComposerComposing(), true);

  input.listeners.get('compositionend')?.();
  assert.equal(input.dataset.composing, undefined, 'compositionend 清掉 dataset.composing');
  assert.equal(input.getAttribute('data-composing'), null, 'compositionend 清掉属性');
  assert.equal(composer.isComposerComposing(), false);
  assert.equal(input.dataset.empty, '1', '组合结束后空态占位语照常可用');
});

test('ai-composer: 切线程/清空草稿清掉残留 data-composing（compositionend 被吞也不留隐藏态）', async () => {
  const { composer, input } = await setupComposer();
  composer.bindComposerEvents(input);

  // 模拟 compositionend 丢失：只起了手就切线程。
  input.listeners.get('compositionstart')?.();
  assert.equal(input.getAttribute('data-composing'), '1');
  assert.equal(composer.isComposerComposing(), true, '起手后 JS 组合态为 true');
  composer.setComposerSegs([{ type: 'text', text: '换线程后的草稿' }], input);
  assert.equal(input.getAttribute('data-composing'), null, 'setComposerSegs 兜底清标记');
  assert.equal(input.dataset.composing, undefined);
  assert.equal(composer.isComposerComposing(), false, 'setComposerSegs 同步复位 isComposing，避免 Enter/补全被永久吞掉');
  assert.equal(input.dataset.empty, '0', '有内容时空态标记仍按内容走');

  input.listeners.get('compositionstart')?.();
  assert.equal(composer.isComposerComposing(), true);
  composer.clearComposer(input);
  assert.equal(input.getAttribute('data-composing'), null, 'clearComposer 同样清标记');
  assert.equal(composer.isComposerComposing(), false, 'clearComposer 同步复位 isComposing');
  assert.equal(input.dataset.empty, '1', '清空后回到空态，占位语可显示');
});

test('ai-composer: 空态占位语脱流契约 —— #ai-input 定位上下文 + ::before 绝对定位对齐内边距', async () => {
  // 背景：占位伪元素留在行内流里时，空态获焦的 caret 会被排在它之后（视觉落在
  // 提示语末尾），窄档 `display: block` 更会把 caret 挤到第 2 行。这里把修法锁成静态契约。
  const css = (await readAllCss(new URL('../src/style.css', import.meta.url)))
    .replace(/\/\*[\s\S]*?\*\//g, '');

  const ruleAfter = (selector, from = 0) => {
    const at = css.indexOf(selector, from);
    assert.ok(at >= 0, `style.css 里找不到选择器：${selector}`);
    const open = css.indexOf('{', at);
    const close = css.indexOf('}', open);
    return { at, body: css.slice(open + 1, close) };
  };

  const inputRule = ruleAfter('#ai-input {');
  assert.match(inputRule.body, /position:\s*relative/, '#ai-input 必须是 ::before 的定位容器');
  assert.match(inputRule.body, /padding:\s*8px 10px/, '内边距契约(base 8px 10px)保持不变');
  assert.match(inputRule.body, /line-height:\s*20px/);
  assert.match(inputRule.body, /min-height:\s*52px/);
  assert.match(inputRule.body, /max-height:\s*132px/);

  const gated = '#ai-input[data-empty="1"]:not([data-composing="1"])::before';
  const beforeRule = ruleAfter(gated);
  assert.match(beforeRule.body, /content:\s*attr\(data-placeholder\)/);
  assert.match(beforeRule.body, /position:\s*absolute/, '占位伪元素必须脱流');
  assert.match(beforeRule.body, /inset:\s*8px 10px auto 10px/, 'inset 与 padding 精确对齐');
  assert.match(beforeRule.body, /pointer-events:\s*none/);
  assert.match(beforeRule.body, /user-select:\s*none/);

  // 未加组合态门控的旧选择器必须彻底消失，否则组合起手仍会看到占位语。
  assert.equal(css.includes('#ai-input[data-empty="1"]::before'), false,
    '旧的 #ai-input[data-empty="1"]::before 选择器不得残留');

  // inset 四值与 #ai-input 的 padding 逐项对齐：上=padding-top，右=padding-right，左=padding-left。
  const pad = inputRule.body.match(/padding:\s*([^;]+);/)[1].trim().split(/\s+/);
  const padTop = pad[0];
  const padRight = pad.length === 1 ? pad[0] : pad[1];
  const padLeft = pad.length >= 4 ? pad[3] : pad[1];
  const inset = beforeRule.body.match(/inset:\s*([^;]+);/)[1].trim().split(/\s+/);
  assert.deepEqual(inset, [padTop, padRight, 'auto', padLeft],
    'inset 必须由 #ai-input 的 padding 推导，不是另写一套数字');

  // 窄档：只保留单行省略，不许回落到普通流（display: block 会把 caret 挤到第 2 行）。
  const narrowAt = css.indexOf('@container composer (max-width: 322px)');
  assert.ok(narrowAt >= 0, '找不到窄档容器查询');
  const narrowBefore = ruleAfter(gated, narrowAt);
  assert.doesNotMatch(narrowBefore.body, /display:\s*block/, '窄档不得设 display: block');
  assert.match(narrowBefore.body, /white-space:\s*nowrap/);
  assert.match(narrowBefore.body, /text-overflow:\s*ellipsis/);
  assert.match(narrowBefore.body, /overflow:\s*hidden/);
  assert.equal(narrowBefore.at > narrowAt, true, '窄档规则确实写在 @container 作用域内');
});

test('ai-composer: paste 纯文本走 insertComposerText 插入并触发 onInput（不抛 ReferenceError）', async () => {
  const { composer, input, pop } = await setupComposer();
  let inputCalls = 0;
  composer.bindComposerEvents(input, { onInput: () => { inputCalls += 1; } });
  let prevented = false;
  input.listeners.get('paste')?.({
    clipboardData: { getData: (type) => (type === 'text/plain' ? '粘贴的纯文本' : '') },
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true, '接管粘贴必须 preventDefault');
  assert.equal(composer.getComposerText(input), '粘贴的纯文本', '纯文本必须真的插进编辑器');
  assert.equal(inputCalls, 1, '粘贴后触发 onInput 刷新草稿');
  assert.equal(pop.classList.contains('hidden'), true, '粘贴后收起候选浮层');
  assert.equal(input.dataset.empty, '0');
});
