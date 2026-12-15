// D2-4 edit_file 的 UI 回归：路径中间省略、Diff 审阅卡、落定态撤销条、prod 环境徽标。
// Run: node --experimental-vm-modules --test tests/ai-edit-diff.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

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
  prepend(...nodes) {
    const keep = this._text;
    this._text = '';
    const first = [];
    for (const n of nodes) {
      if (typeof n === 'string') { first.push(n); continue; }
      if (!n) continue;
      if (n.parentNode) n.remove();
      n.parentNode = this;
      first.push(n);
    }
    this.children.unshift(...first.filter((x) => typeof x !== 'string'));
    this._text = first.filter((x) => typeof x === 'string').join('') + keep;
  }
  after(node) {
    const p = this.parentNode;
    if (!p || !node) return;
    if (node.parentNode) node.remove();
    node.parentNode = p;
    p.children.splice(p.children.indexOf(this) + 1, 0, node);
  }
  before(node) {
    const p = this.parentNode;
    if (!p || !node) return;
    if (node.parentNode) node.remove();
    node.parentNode = p;
    p.children.splice(p.children.indexOf(this), 0, node);
  }
  insertBefore(node, ref) {
    if (!node) return null;
    if (!ref || ref.parentNode !== this) { this.append(node); return node; }
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.children.splice(this.children.indexOf(ref), 0, node);
    return node;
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

async function setup(extra = {}) {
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
    setTimeout: (fn) => { void fn; return 0; },
    clearTimeout: () => {},
  });
  const load = async (path) => new vm.SourceTextModule(await readFile(new URL(path, import.meta.url), 'utf8'), { context });
  const icons = await load('../src/shared/icons.js');
  await icons.link(() => { throw new Error('icons 不应有依赖'); });
  await icons.evaluate();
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
  const hostSearch = await load('../src/shared/ai-host-search.js');
  await hostSearch.link(() => {});
  await hostSearch.evaluate();
  const ui = await load('../src/modules/ai-agent-ui.js');
  await ui.link((specifier) => ({
    '../shared/icons.js': icons,
    '../shared/ai-host-search.js': hostSearch,
    './core.js': core,
    './hosts.js': hosts,
    './ai.js': ai,
    './popover.js': popover,
  }[specifier] ?? (() => { throw new Error('unexpected import: ' + specifier); })()));
  await ui.evaluate();
  const adapter = ui.namespace.createAgentAdapter({ mount: (node) => container.append(node), ...extra });
  return { adapter, container, anchor, els, ui };
}

const editStep = (id, path = '/etc/nginx/nginx.conf') => ({
  id,
  tool: 'edit_file',
  args: { path },
  status: 'running',
});

const preview = (over = {}) => ({
  status: 'needs-confirm',
  tool: 'edit_file',
  host: 'prod-web-01',
  path: '/etc/nginx/nginx.conf',
  mode: '0644',
  oldSha: 'a'.repeat(64),
  newSha: 'b'.repeat(64),
  backup: '/etc/nginx/nginx.conf.bak',
  added: 1,
  removed: 1,
  diff: [
    { kind: 'del', ln: 14, text: '    worker_connections  1024;' },
    { kind: 'add', ln: 14, text: '    worker_connections  4096;' },
  ],
  ...over,
});

test('步骤头路径中间省略：目录可省略，文件名完整保留', async () => {
  const { adapter, container } = await setup();
  const s = editStep('e1', '/etc/nginx/conf.d/very/long/nginx.conf');
  adapter.stepStart(s);
  const dir = container.querySelector('.ai-step-dir');
  const file = container.querySelector('.ai-step-file');
  assert.ok(dir && file, '路径必须拆成目录 + 文件名两个节点');
  assert.equal(file.textContent, 'nginx.conf', '文件名必须完整');
  assert.ok(dir.textContent.endsWith('/'), '目录节点以 / 结尾');
  const head = container.querySelector('.ai-step-head');
  assert.equal(head.getAttribute('aria-expanded'), 'false');
});

test('Diff 审阅卡：行号红删绿增 + 权限/.bak 声明 + 确认写入/跳过', async () => {
  const { adapter, container, anchor } = await setup();
  const s = editStep('e2');
  adapter.stepStart(s);
  const pending = adapter.requestDiffConfirm({
    ...preview(),
    step: s,
    scopeHosts: [{ name: 'prod-web-01', tags: ['prod'], username: 'root' }],
  });
  const card = anchor.querySelector('.ai-confirm-diff');
  assert.ok(card, '必须把 .ai-confirm-diff 挂到底部锚定槽');
  assert.equal(container.querySelector('.ai-step').dataset.confirm, 'true');
  const lines = anchor.querySelectorAll('.diff-line');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].className.includes('del'));
  assert.ok(lines[1].className.includes('add'));
  assert.equal(lines[0].querySelector('.diff-ln').textContent, '14');
  assert.ok(lines[0].querySelector('.diff-code').textContent.includes('1024'));
  const meta = card.querySelector('.ai-confirm-meta').textContent;
  assert.ok(meta.includes('0644'), '必须标注权限');
  assert.ok(meta.includes('.bak'), '必须声明自动备份');
  const sha = card.querySelector('.ai-confirm-meta-sha').textContent;
  assert.ok(sha.includes('SHA256') && sha.includes('→'), 'SHA256 写前/写后独立一行');
  // 元信息不再用独立 `·` 分隔符（窄宽下会孤零零占一行）
  assert.ok(!anchor.querySelectorAll('.ai-confirm-sep').length, '不得再有独立分隔符节点');
  assert.ok(![...anchor.querySelectorAll('.ai-confirm-meta, .ai-confirm-meta-sha')]
    .some((n) => n.textContent.trim() === '·'));
  // 标题行只放图标 + 标题；prod/root/@host 徽标独立成行，标题行才能严格 nowrap
  const head = card.querySelector('.ai-confirm-head').textContent;
  assert.ok(head.includes('配置修改 Diff 审阅'));
  const badges = card.querySelector('.ai-confirm-badges').textContent;
  assert.ok(badges.includes('prod') && badges.includes('root'), 'prod/root 独立红标');
  assert.ok(badges.includes('@prod-web-01'));
  const actions = card.querySelector('.ai-confirm-actions');
  const labels = actions.querySelectorAll('button').map((b) => b.textContent);
  assert.deepEqual(labels, ['确认写入', '跳过']);
  actions.querySelectorAll('button')[0].dispatchEvent({ type: 'click' });
  assert.equal((await pending).decision, 'run');
  assert.equal(anchor.classList.contains('hidden'), true, '确认后清空隐藏锚定槽');
});

test('跳过 Diff：resolve skip 并给出落定提示', async () => {
  const { adapter, anchor } = await setup();
  const s = editStep('e3');
  adapter.stepStart(s);
  const pending = adapter.requestDiffConfirm({ ...preview(), step: s });
  const buttons = anchor.querySelector('.ai-confirm-actions').querySelectorAll('button');
  buttons[buttons.length - 1].dispatchEvent({ type: 'click' });
  assert.equal((await pending).decision, 'skip');
});

test('写入后落定态：已写入 + 撤销修改 → 回滚成功切已回滚', async () => {
  const calls = [];
  const { adapter, container } = await setup({
    onRollbackEdit: async (payload) => {
      calls.push(payload);
      return { status: 'done', restoredSha: 'c'.repeat(64), mode: '0644' };
    },
  });
  const s = editStep('e4');
  adapter.stepStart(s);
  adapter.stepWritten(s, {
    status: 'done',
    path: '/etc/nginx/nginx.conf',
    writtenSha: 'b'.repeat(64),
    backup: '/etc/nginx/nginx.conf.bak',
    mode: '0644',
  });
  const step = container.querySelector('.ai-step');
  assert.equal(step.dataset.status, 'ok');
  assert.equal(step.querySelector('.ai-step-status').textContent, '已写入');
  const bar = step.querySelector('.ai-rollback-bar');
  assert.ok(bar, '落定态必须有撤销条');
  assert.ok(bar.textContent.includes('已备份 nginx.conf.bak'));
  assert.ok(bar.textContent.includes('SHA256 校验通过'));
  const undo = bar.querySelector('.btn');
  assert.equal(undo.textContent, '撤销修改');
  undo.dispatchEvent({ type: 'click' });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].written.writtenSha, 'b'.repeat(64));
  assert.equal(step.querySelector('.ai-step-status').textContent, '已回滚');
  const rolled = step.querySelector('.ai-rollback-bar');
  assert.ok(rolled.className.includes('rolled'));
  assert.ok(rolled.textContent.includes('已恢复原文件与权限'));
});

test('回滚失败（外部改动）留在原地并显示错误，不伪装成功', async () => {
  const { adapter, container } = await setup({
    onRollbackEdit: async () => ({ status: 'error', code: 'modified', message: '文件在写入后又被修改，已拒绝回滚' }),
  });
  const s = editStep('e5');
  adapter.stepStart(s);
  adapter.stepWritten(s, { status: 'done', path: '/etc/a.conf', writtenSha: 'b'.repeat(64), backup: '/etc/a.conf.bak', mode: '0600' });
  const step = container.querySelector('.ai-step');
  step.querySelector('.ai-rollback-bar').querySelector('.btn').dispatchEvent({ type: 'click' });
  await new Promise((r) => setImmediate(r));
  assert.equal(step.querySelector('.ai-step-status').textContent, '已写入', '回滚失败不能把状态改成已回滚');
  assert.ok(step.querySelector('.ai-rollback-note').textContent.includes('已拒绝回滚'));
  const undo = step.querySelector('.ai-rollback-bar').querySelector('.btn');
  assert.equal(undo.disabled, false, '失败后按钮要恢复可点');
});

test('范围触发钮：prod 环境徽标独立于连接状态点', async () => {
  const { ui, els } = await setup();
  const mk = (id, cls) => {
    const e = new El('span');
    e.className = cls;
    els.set('#' + id, e);
    return e;
  };
  const trigger = mk('ai-scope-trigger', 'ai-scope-trigger');
  const name = mk('ai-scope-name', 'ai-scope-name');
  const short = mk('ai-scope-short', 'ai-scope-short');
  const status = mk('ai-scope-status', 'ai-scope-status');
  const tag = mk('ai-scope-tag', 'ai-scope-tag');
  trigger.hidden = false;

  ui.namespace.updateTargetBar({
    kind: 'host', count: 2, hostSummary: '2 台可操作', tone: 'connected', statusText: '全部就绪',
    hosts: [{ name: 'web-1', tags: ['web'] }, { name: 'web-2', tags: ['prod'] }],
  });
  assert.equal(name.textContent, '2 台主机');
  assert.equal(short.textContent, '2 台');
  assert.equal(tag.hidden, false);
  assert.equal(tag.textContent, 'prod');
  // 状态点语义不被环境徽标覆盖：tone 仍由实时连接态决定
  assert.equal(status.dataset.tone, 'connected');
  assert.equal(status.hidden, false);

  ui.namespace.updateTargetBar({
    kind: 'host', count: 1, hostSummary: 'web-1', tone: 'warn', statusText: '未连接',
    hosts: [{ name: 'web-1', tags: ['web'] }],
  });
  assert.equal(tag.hidden, true, '无生产主机时不显示 prod 徽标');
  assert.equal(tag.textContent, '');
  assert.equal(status.dataset.tone, 'warn');
});
