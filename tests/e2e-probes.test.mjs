// 入口:E2E 探针单测。用真实 e2e-probes.js 在 vm 中以合成依赖加载,
// 断言 window.__nbTest.remoteEditor.state() 读取的是 remote-editor.js 导出的 ed 状态,
// 而不是未绑定标识符(历史上漏导入 ed as remoteEditorState 会抛 ReferenceError)。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const PROBES_URL = new URL('../src/modules/entry/e2e-probes.js', import.meta.url);
const stub = () => undefined;

/// 解析静态 import（支持 `orig as local`）: specifier → [{ imported, local }]
function parseImports(source) {
  const map = new Map();
  for (const m of source.matchAll(/^import\s+\{([^}]+)\}\s+from\s+'([^']+)';/gm)) {
    const specs = m[1].split(',').map((s) => s.trim()).filter(Boolean).map((spec) => {
      const [imported, local] = spec.split(/\s+as\s+/).map((x) => x.trim());
      return { imported, local: local || imported };
    });
    map.set(m[2], specs);
  }
  return map;
}

async function loadE2EProbes({ editorState = {}, stateObj = { sessions: new Map() }, documentObj = undefined, extraGlobals = {} } = {}) {
  const source = await readFile(PROBES_URL, 'utf8');
  const specs = parseImports(source);
  const window = { __NB_E2E__: true };
  const context = vm.createContext({
    window,
    document: documentObj,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    ...extraGlobals,
  });
  const module = new vm.SourceTextModule(source, { context, identifier: PROBES_URL.pathname });
  await module.link((specifier) => {
    const names = specs.get(specifier);
    if (!names) throw new Error(`Unmapped import ${specifier}`);
    if (specifier === '../core.js') {
      const exports = {
        $: (sel) => documentObj?.querySelector?.(sel) || null,
        askConfirm: stub,
        askPrompt: stub,
        PLATFORM: 'linux',
        state: stateObj,
      };
      return new vm.SyntheticModule([...new Set(names.map((n) => n.imported))], function () {
        for (const name of new Set(names.map((n) => n.imported))) {
          this.setExport(name, exports[name]);
        }
      }, { context });
    }
    if (specifier === '../remote-editor.js') {
      const exports = {
        ed: editorState,
        isEditorOpen: () => true,
        openRemoteEditor: stub,
        saveRemoteEditor: stub,
      };
      return new vm.SyntheticModule([...new Set(names.map((n) => n.imported))], function () {
        for (const name of new Set(names.map((n) => n.imported))) {
          this.setExport(name, exports[name]);
        }
      }, { context });
    }
    const exportedNames = [...new Set(names.map((n) => n.imported))];
    return new vm.SyntheticModule(exportedNames, function () {
      if (specifier === './e2e-ui-probes.js') {
        this.setExport('createUiProbes', () => ({}));
        return;
      }
      for (const name of exportedNames) this.setExport(name, stub);
    }, { context });
  });
  await module.evaluate();
  return { ns: module.namespace, window };
}

test('e2e-probes: window.__nbTest.remoteEditor.state() 读取 remote-editor 的 ed 状态', async () => {
  const editorState = {
    sessionId: 's-1',
    path: '/etc/nginx/nginx.conf',
    dirty: true,
    saving: false,
    loading: false,
    eol: 'crlf',
    mode: 420,
    size: 2048,
    sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    lines: 77,
  };
  const { ns, window } = await loadE2EProbes({ editorState });
  ns.installE2EProbes();
  assert.ok(window.__nbTest, 'window.__nbTest 已注入');
  assert.deepEqual(JSON.parse(JSON.stringify(window.__nbTest.remoteEditor.state())), {
    path: '/etc/nginx/nginx.conf',
    dirty: true,
    saving: false,
    loading: false,
    eol: 'crlf',
    mode: 420,
    size: 2048,
    sha: '01234567',
    lines: 77,
  });
  assert.equal(window.__nbTest.remoteEditor.isOpen(), true);
});

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toString: () => [...set].join(' '),
  };
}

test('e2e-probes: aiBubbles 识别 nb-pixel-loader、旧 ai-spinner 与无加载器气泡', async () => {
  const makeBubble = ({ classes, text, bodyText, pixelVariant = null, hasLegacySpinner = false }) => {
    const classList = makeClassList(classes);
    const pixelEl = pixelVariant
      ? {
          dataset: { variant: pixelVariant },
          getAttribute: (k) => (k === 'data-variant' ? pixelVariant : null),
        }
      : null;
    const spinnerEl = hasLegacySpinner ? {} : null;
    const bodyEl = bodyText == null ? null : { textContent: bodyText };
    return {
      className: classes.join(' '),
      classList,
      textContent: text,
      querySelector: (sel) => {
        if (sel === '.nb-pixel-loader') return pixelEl;
        if (sel === '.ai-spinner') return spinnerEl;
        if (sel === '.ai-body') return bodyEl;
        return null;
      },
    };
  };

  const bubbles = [
    makeBubble({
      classes: ['ai-msg', 'assistant', 'pending'],
      text: '02:17正在思考…0.2s重发',
      bodyText: '正在思考…0.2s',
      pixelVariant: 'drive',
    }),
    makeBubble({
      classes: ['ai-msg', 'assistant', 'pending'],
      text: '正在思考…',
      bodyText: '正在思考…',
      hasLegacySpinner: true,
    }),
    makeBubble({
      classes: ['ai-msg', 'assistant'],
      text: 'SLOW-REPLY: 首段 次段',
      bodyText: 'SLOW-REPLY: 首段 次段',
    }),
  ];

  const activeView = { querySelectorAll: (sel) => (sel === '.ai-msg' ? bubbles : []) };
  const documentObj = {
    querySelector: (sel) => (sel === '#ai-messages .ai-thread-view.active' ? activeView : null),
  };

  const { ns, window } = await loadE2EProbes({ documentObj });
  ns.installE2EProbes();
  const got = JSON.parse(JSON.stringify(window.__nbTest.aiBubbles()));

  assert.equal(got.length, 3);
  assert.deepEqual(got[0], {
    role: 'assistant pending',
    text: '02:17正在思考…0.2s重发',
    bodyText: '正在思考…0.2s',
    pending: true,
    streaming: false,
    hasLoader: true,
    loaderKind: 'pixel',
    loaderVariant: 'drive',
    hasSpinner: true,
  });
  assert.equal(got[1].hasLoader, true);
  assert.equal(got[1].loaderKind, 'spinner');
  assert.equal(got[1].loaderVariant, null);
  assert.equal(got[1].hasSpinner, true);
  assert.equal(got[2].pending, false);
  assert.equal(got[2].hasLoader, false);
  assert.equal(got[2].loaderKind, null);
  assert.equal(got[2].loaderVariant, null);
  assert.equal(got[2].hasSpinner, false);
});

test('e2e-probes: selectionOverlayOffscreen 有界等待 runExit 退场动画，未隐藏时仍判失败', async () => {
  const runCase = async ({ hideDelayMs }) => {
    const bubbleClassList = makeClassList([]);
    let selectionVisible = false;
    let selectedText = '';
    const lines = Array.from({ length: 160 }, (_, i) => ({
      translateToString: () => (i === 10 ? 'nb-line-005 hello' : i === 145 ? 'nb-line-145 world' : `line-${i}`),
    }));
    const vp = {
      scrollHeight: 1000,
      _scrollTop: 0,
      get scrollTop() { return this._scrollTop; },
      set scrollTop(v) {
        this._scrollTop = v;
        selectionVisible = false;
        if (hideDelayMs != null) {
          setTimeout(() => bubbleClassList.remove('show'), hideDelayMs);
        }
      },
    };
    const pane = {
      querySelector: (sel) => (sel === '.xterm-viewport' ? vp : null),
      querySelectorAll: (sel) => (sel === '.xterm-selection > div'
        ? (selectionVisible ? [{ getBoundingClientRect: () => ({ width: 80, height: 18 }) }] : [])
        : []),
    };
    const term = {
      rows: 24,
      cols: 80,
      buffer: { active: { length: lines.length, getLine: (i) => lines[i] } },
      scrollToLine: () => {},
      scrollToBottom: () => {},
      clearSelection: () => { selectedText = ''; },
      getSelection: () => selectedText,
      select: () => {
        selectionVisible = true;
        selectedText = 'selected-text';
        bubbleClassList.add('show');
      },
    };
    const stateObj = {
      activeId: 's-1',
      sessions: new Map([['s-1', { pane, term }]]),
    };
    const documentObj = {
      querySelector: (sel) => (sel === '#ai-explain-bubble' ? { classList: bubbleClassList } : null),
    };
    const { ns, window } = await loadE2EProbes({ stateObj, documentObj });
    ns.installE2EProbes();
    return JSON.parse(JSON.stringify(await window.__nbTest.selectionOverlayOffscreen()));
  };

  // 正常退场：hideExplainBubble 经 runExit (~80ms) 后移除 show
  const hiddenRes = await runCase({ hideDelayMs: 80 });
  assert.equal(hiddenRes.above.visible, 1);
  assert.equal(hiddenRes.above.offscreen, 0);
  assert.equal(hiddenRes.above.bubbleBefore, true);
  assert.equal(hiddenRes.above.bubbleAfter, false);
  assert.equal(hiddenRes.below.visible, 1);
  assert.equal(hiddenRes.below.offscreen, 0);
  assert.equal(hiddenRes.below.bubbleBefore, true);
  assert.equal(hiddenRes.below.bubbleAfter, false);

  // 未隐藏回归：气泡始终带 show 时超时后仍返回 bubbleAfter: true 触发断言失败
  const stuckRes = await runCase({ hideDelayMs: null });
  assert.equal(stuckRes.above.bubbleBefore, true);
  assert.equal(stuckRes.above.bubbleAfter, true);
  assert.equal(stuckRes.below.bubbleBefore, true);
  assert.equal(stuckRes.below.bubbleAfter, true);
});
