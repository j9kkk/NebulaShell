// 定向单测：覆盖 Sol 复核涉及的 e2e 夹具与审计辅助逻辑：
// 1) T64e auditNarrowPanels：隐藏豁免仅限已确认折叠的 .side-panel，展开栏/左轨/AI 面板异常隐藏必被检出；
// 2) T95b ssh-server + mock-servers：区分终端目录 /home/user/data 与登录目录 /home/user，
//    支持 NB_CWD 回退测试，真实 pwd 输出映射 realHome → /home/user，mock-servers 校验完整路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import { auditNarrowPanels } from './helpers/layout-audit.mjs';
import { startMockSshd } from './helpers/ssh-server.mjs';
import { extractExecPwd, startMockAiServer } from './helpers/mock-servers.mjs';

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...names) { for (const n of names) if (n) set.add(n); },
    remove(...names) { for (const n of names) set.delete(n); },
    contains(n) { return set.has(n); },
    toggle(n, force) {
      if (force === undefined) {
        if (set.has(n)) { set.delete(n); return false; }
        set.add(n); return true;
      }
      if (force) { set.add(n); return true; }
      set.delete(n); return false;
    },
    toString() { return [...set].join(' '); },
  };
}

function makeFakeElement({
  tag = 'div',
  id = '',
  classes = [],
  rect = { left: 0, top: 0, width: 100, height: 28 },
  styleMap = {},
  scrollWidth = null,
  clientWidth = null,
} = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    id,
    classList: makeClassList(classes),
    style: { cssText: '' },
    children: [],
    parentElement: null,
    textContent: '',
    _rect: rect,
    _styleMap: styleMap,
    _scrollWidth: scrollWidth,
    _clientWidth: clientWidth,
    get className() { return this.classList.toString(); },
    set className(v) {
      this.classList = makeClassList(String(v || '').split(/\s+/).filter(Boolean));
    },
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).some((part) => {
        if (part === '#ai-scroll-bottom:not(.show)') {
          return this.id === 'ai-scroll-bottom' && !this.classList.contains('show');
        }
        if (part === '.rp-page:not(.active)') {
          return this.classList.contains('rp-page') && !this.classList.contains('active');
        }
        if (part.startsWith('#')) return this.id === part.slice(1);
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        return this.tagName.toLowerCase() === part.toLowerCase();
      });
    },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    getBoundingClientRect() {
      const r = typeof this._rect === 'function' ? this._rect(this) : this._rect;
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.left + r.width,
        bottom: r.top + r.height,
      };
    },
    getClientRects() {
      const r = this.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? [r] : [];
    },
    get scrollWidth() {
      return this._scrollWidth != null ? this._scrollWidth : Math.round(this.getBoundingClientRect().width);
    },
    get clientWidth() {
      return this._clientWidth != null ? this._clientWidth : Math.round(this.getBoundingClientRect().width);
    },
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const c of node.children) {
          if (c.matches(sel)) out.push(c);
          visit(c);
        }
      };
      visit(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  return el;
}

async function runAuditWithDom(configure) {
  const prevDoc = globalThis.document;
  const prevGcs = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  try {
    const titlebar = makeFakeElement({ id: 'titlebar', rect: { left: 0, top: 0, width: 1280, height: 32 } });
    const tabbar = makeFakeElement({ id: 'tabbar', rect: { left: 260, top: 32, width: 660, height: 36 } });
    const statusbar = makeFakeElement({ id: 'statusbar', rect: { left: 0, top: 790, width: 1280, height: 24 } });

    const sidebar = makeFakeElement({
      id: 'sidebar',
      rect: (el) => {
        const w = el.classList.contains('collapsed') ? 40 : (parseFloat(el.style.width) || 260);
        return { left: 0, top: 32, width: w, height: 758 };
      },
    });
    const sideRail = makeFakeElement({
      classes: ['side-rail'],
      rect: { left: 0, top: 32, width: 40, height: 758 },
    });
    const railBtn = makeFakeElement({
      tag: 'button',
      id: 'rail-hosts',
      classes: ['btn', 'icon'],
      rect: { left: 5, top: 40, width: 30, height: 30 },
    });
    sideRail.appendChild(railBtn);

    const sidePanel = makeFakeElement({
      classes: ['side-panel'],
      rect: () => (sidebar.classList.contains('collapsed')
        ? { left: 40, top: 32, width: 0, height: 758 }
        : { left: 40, top: 32, width: Math.max(100, (parseFloat(sidebar.style.width) || 260) - 40), height: 758 }),
      styleMap: () => (sidebar.classList.contains('collapsed')
        ? { visibility: 'hidden', overflowX: 'hidden' }
        : { visibility: 'visible', overflowX: 'visible' }),
    });
    // 模拟真实布局：折叠时 .side-panel 里的按钮仍保留非零 rect 且位于 40px 之外
    const addHostBtn = makeFakeElement({
      tag: 'button',
      id: 'btn-add-host',
      classes: ['btn'],
      rect: { left: 50, top: 42, width: 64, height: 26 },
      styleMap: () => ({
        visibility: sidebar.classList.contains('collapsed') ? 'hidden' : 'visible',
      }),
    });
    sidePanel.appendChild(addHostBtn);
    sidebar.appendChild(sideRail);
    sidebar.appendChild(sidePanel);

    const aiPanel = makeFakeElement({
      id: 'ai-panel',
      rect: (el) => ({ left: 800, top: 32, width: parseFloat(el.style.width) || 360, height: 758 }),
    });
    const aiHeader = makeFakeElement({
      classes: ['ai-header'],
      rect: { left: 800, top: 32, width: 260, height: 36 },
    });
    const rpTabAi = makeFakeElement({
      tag: 'button',
      id: 'rp-tab-ai',
      rect: { left: 808, top: 38, width: 68, height: 24 },
    });
    aiHeader.appendChild(rpTabAi);

    const rpAi = makeFakeElement({
      id: 'rp-ai',
      classes: ['rp-page', 'active'],
      rect: { left: 800, top: 68, width: 260, height: 722 },
    });
    const scrollBottomBtn = makeFakeElement({
      tag: 'button',
      id: 'ai-scroll-bottom',
      classes: ['ai-scroll-bottom'],
      rect: { left: 1000, top: 620, width: 28, height: 28 },
      styleMap: { visibility: 'hidden' },
    });
    const aiSend = makeFakeElement({
      tag: 'button',
      id: 'ai-send',
      rect: { left: 990, top: 740, width: 28, height: 28 },
    });
    const modelName = makeFakeElement({ id: 'ai-model-name', rect: { left: 860, top: 740, width: 100, height: 20 } });
    rpAi.appendChild(scrollBottomBtn);
    rpAi.appendChild(aiSend);
    rpAi.appendChild(modelName);

    const rpMonitor = makeFakeElement({
      id: 'rp-monitor',
      classes: ['rp-page'],
      rect: { left: 800, top: 68, width: 260, height: 722 },
      styleMap: { visibility: 'hidden' },
    });
    const monBtn = makeFakeElement({
      tag: 'button',
      id: 'rp-mon-sort-current',
      rect: { left: 808, top: 80, width: 64, height: 22 },
      styleMap: { visibility: 'hidden' },
    });
    rpMonitor.appendChild(monBtn);

    aiPanel.appendChild(aiHeader);
    aiPanel.appendChild(rpAi);
    aiPanel.appendChild(rpMonitor);

    const root = makeFakeElement({ id: 'app' });
    root.appendChild(titlebar);
    root.appendChild(tabbar);
    root.appendChild(sidebar);
    root.appendChild(aiPanel);
    root.appendChild(statusbar);

    const nodes = {
      sidebar, sideRail, railBtn, sidePanel, addHostBtn,
      aiPanel, aiHeader, rpTabAi, rpAi, scrollBottomBtn, aiSend, rpMonitor, monBtn,
    };
    if (configure) configure(nodes);

    globalThis.document = {
      querySelector: (sel) => root.querySelector(sel),
      querySelectorAll: (sel) => root.querySelectorAll(sel),
    };
    globalThis.getComputedStyle = (el) => {
      const own = typeof el._styleMap === 'function' ? el._styleMap(el) : (el._styleMap || {});
      let visibility = own.visibility;
      if (!visibility) {
        let cur = el.parentElement;
        while (cur && !visibility) {
          const ps = typeof cur._styleMap === 'function' ? cur._styleMap(cur) : (cur._styleMap || {});
          if (ps.visibility) visibility = ps.visibility;
          cur = cur.parentElement;
        }
      }
      return {
        visibility: visibility || 'visible',
        overflowX: own.overflowX || 'visible',
        overflow: own.overflow || 'visible',
        textOverflow: own.textOverflow || 'clip',
      };
    };
    globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);

    return await auditNarrowPanels();
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGcs;
    globalThis.requestAnimationFrame = prevRaf;
  }
}

test('T64e auditNarrowPanels: 正常收起的 .side-panel 豁免隐藏，AI 面板合法隐藏态无误报', async () => {
  const res = await runAuditWithDom();
  assert.deepEqual(res.issues, [], `正常态不应报错: ${JSON.stringify(res.issues)}`);
  assert.equal(res.samples, 12);
});

test('T64e auditNarrowPanels: 展开侧栏、折叠态左轨或 AI 面板出现异常 visibility:hidden 必被检出', async () => {
  // 1) 展开态侧栏里的按钮异常隐藏
  const expSidebar = await runAuditWithDom(({ addHostBtn }) => {
    addHostBtn._styleMap = { visibility: 'hidden' };
  });
  assert.ok(
    expSidebar.issues.some((i) => i.kind === 'unexpected-hidden' && i.where === 'btn-add-host' && i.width >= 180),
    `展开侧栏异常隐藏必须检出: ${JSON.stringify(expSidebar.issues)}`,
  );

  // 2) 折叠态左轨(.side-rail)按钮异常隐藏（不在 .side-panel 内，绝不能享受豁免）
  const collapsedRail = await runAuditWithDom(({ railBtn, sidebar }) => {
    railBtn._styleMap = () => ({ visibility: sidebar.classList.contains('collapsed') ? 'hidden' : 'visible' });
  });
  assert.ok(
    collapsedRail.issues.some((i) => i.kind === 'unexpected-hidden' && i.where === 'rail-hosts' && i.width === 40),
    `折叠态左轨按钮异常隐藏必须检出: ${JSON.stringify(collapsedRail.issues)}`,
  );

  // 3) AI 面板活跃控件异常隐藏
  const aiHidden = await runAuditWithDom(({ aiSend }) => {
    aiSend._styleMap = { visibility: 'hidden' };
  });
  assert.ok(
    aiHidden.issues.some((i) => i.kind === 'unexpected-hidden' && i.where === 'ai-send'),
    `AI 面板活跃控件异常隐藏必须检出: ${JSON.stringify(aiHidden.issues)}`,
  );

  // 4) .side-panel 未确认折叠(width 未压到 <=1)时不得享受隐藏豁免
  const uncollapsedPanel = await runAuditWithDom(({ sidePanel, addHostBtn }) => {
    sidePanel._rect = { left: 40, top: 32, width: 120, height: 758 };
    sidePanel._styleMap = { visibility: 'hidden', overflowX: 'hidden' };
    addHostBtn._styleMap = { visibility: 'hidden' };
  });
  assert.ok(
    uncollapsedPanel.issues.some((i) => i.kind === 'collapsed-panel-visible'),
    `未收起 .side-panel 必须报 collapsed-panel-visible: ${JSON.stringify(uncollapsedPanel.issues)}`,
  );
  assert.ok(
    uncollapsedPanel.issues.some((i) => i.kind === 'unexpected-hidden' && i.where === 'btn-add-host' && i.width === 40),
    `未确认收起的 .side-panel 不得豁免其内部按钮: ${JSON.stringify(uncollapsedPanel.issues)}`,
  );
});

function sshExec(port, command, { username = 'root', password = 'test-pass-123' } = {}) {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    client.on('ready', () => {
      client.exec(command, (err, stream) => {
        if (err) { client.end(); reject(err); return; }
        let out = '';
        let errOut = '';
        stream.on('data', (d) => { out += d.toString(); });
        stream.stderr.on('data', (d) => { errOut += d.toString(); });
        stream.on('close', (code) => {
          client.end();
          resolve({ code, out, errOut });
        });
      });
    });
    client.on('error', reject);
    client.connect({ host: '127.0.0.1', port, username, password });
  });
}

test('T95b ssh-server: 区分 NB_CWD(/home/user/data) 与 pwd 回退(/home/user)，且真实 pwd 映射 realHome → /home/user', async () => {
  const sshd = await startMockSshd();
  try {
    const ordinary = await sshExec(sshd.port, 'uname -a');
    assert.equal(ordinary.code, 0);
    assert.equal(ordinary.out, 'EXEC-OK:uname -a\n');

    // 1) 终端 CWD_PROBE(NB_CWD) 返回交互终端目录 /home/user/data
    const probe = await sshExec(sshd.port, 'echo "NB_CWD probe"');
    assert.equal(probe.code, 0);
    assert.equal(probe.out.trim(), 'NB_CWD /home/user/data');

    // 2) 普通 pwd 探针(AiLink / 兜底) 返回登录目录 /home/user，严格区别于 /home/user/data
    const pwdFallback = await sshExec(sshd.port, 'pwd 2>/dev/null || cd');
    assert.equal(pwdFallback.code, 0);
    assert.equal(pwdFallback.out.trim(), '/home/user');
    assert.notEqual(pwdFallback.out.trim(), '/home/user/data');

    // 3) 模拟 NB_CWD 无输出，独立验证回退路径仍然落到 /home/user
    sshd.setTerminalCwd(null);
    const emptyProbe = await sshExec(sshd.port, 'echo "NB_CWD probe"');
    assert.equal(emptyProbe.code, 0);
    assert.equal(emptyProbe.out.trim(), '');
    const afterEmptyPwd = await sshExec(sshd.port, 'pwd 2>/dev/null || cd');
    assert.equal(afterEmptyPwd.out.trim(), '/home/user');
    sshd.setTerminalCwd('/home/user/data');

    // 4) 真实 __NB_PGID shell 执行 pwd 时，将 realHome 映射回虚拟路径 /home/user 与 /home/user/data
    const realLogin = await sshExec(sshd.port, "printf '__NB_PGID %s\\n' \"$$\"; cd /home/user && echo NB-EXEC-OK && pwd");
    assert.equal(realLogin.code, 0);
    assert.equal(extractExecPwd(realLogin.out, 'NB-EXEC-OK'), '/home/user');
    assert.equal(realLogin.out.includes(sshd.realHome), false, '输出不得泄漏宿主机临时目录 realHome');

    const realData = await sshExec(sshd.port, "printf '__NB_PGID %s\\n' \"$$\"; cd /home/user/data && echo NB-EXEC-OK && pwd");
    assert.equal(realData.code, 0);
    assert.equal(extractExecPwd(realData.out, 'NB-EXEC-OK'), '/home/user/data');
    assert.equal(realData.out.includes(sshd.realHome), false, '输出不得泄漏宿主机临时目录 realHome');
  } finally {
    await sshd.close();
  }
});

test('T95b mock-servers: story 严格比对真实 pwd 完整路径，不再用 includes("/data")', async () => {
  const ai = await startMockAiServer();
  const postStory = async (toolOutput) => {
    const res = await fetch(`${ai.base}/tools/story/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tools: [{ type: 'function', function: { name: 'exec' } }],
        messages: [
          { role: 'user', content: 'check' },
          { role: 'assistant', content: 'step1', tool_calls: [{ id: 'c_tail', type: 'function', function: { name: 'tail_file', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c_tail', content: 'upstream timed out' },
          { role: 'assistant', content: '', tool_calls: [{ id: 'c_exec', type: 'function', function: { name: 'exec', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c_exec', content: toolOutput },
        ],
      }),
    });
    const text = await res.text();
    const chunks = text.split('\n')
      .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
      .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content || '');
    return chunks.join('');
  };

  try {
    // 1) AiLink 默认期望 /home/user：精确匹配通过
    ai.vars.expectedCwd = '/home/user';
    const okLogin = await postStory('退出码 0\n<<<TOOL_OUTPUT>>>\nNB-EXEC-OK\n/home/user\n<<<END_TOOL_OUTPUT>>>');
    assert.match(okLogin, /EXEC-SEEN/);
    assert.match(okLogin, /LOG-SEEN/);
    assert.match(okLogin, /CWD-SEEN/);
    assert.match(okLogin, /PWD=\/home\/user(?:\s|$)/);

    // 2) 期望 /home/user 时，实际落到 /home/user/data 必须判 CWD-MISSING
    const mismatchData = await postStory('退出码 0\n<<<TOOL_OUTPUT>>>\nNB-EXEC-OK\n/home/user/data\n<<<END_TOOL_OUTPUT>>>');
    assert.match(mismatchData, /CWD-MISSING/);
    assert.match(mismatchData, /PWD=\/home\/user\/data/);

    // 3) 期望 /home/user/data 时，即使输出别处含 "/data" 子串、实际 pwd 为 /home/user 也必须判 CWD-MISSING
    ai.vars.expectedCwd = '/home/user/data';
    const fakeSubstr = await postStory('路径 /tmp/fake/data\n<<<TOOL_OUTPUT>>>\nNB-EXEC-OK\n/home/user\n<<<END_TOOL_OUTPUT>>>');
    assert.match(fakeSubstr, /CWD-MISSING/);
    assert.match(fakeSubstr, /PWD=\/home\/user(?:\s|$)/);

    // 4) 期望 /home/user/data 且真实 pwd 为完整 /home/user/data 才判 CWD-SEEN
    const exactData = await postStory('退出码 0\n<<<TOOL_OUTPUT>>>\nNB-EXEC-OK\n/home/user/data\n<<<END_TOOL_OUTPUT>>>');
    assert.match(exactData, /CWD-SEEN/);
    assert.match(exactData, /PWD=\/home\/user\/data(?:\s|$)/);
  } finally {
    await ai.close();
  }
});
