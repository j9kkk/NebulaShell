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

async function loadE2EProbes({ editorState }) {
  const source = await readFile(PROBES_URL, 'utf8');
  const specs = parseImports(source);
  const window = { __NB_E2E__: true };
  const context = vm.createContext({ window });
  const module = new vm.SourceTextModule(source, { context, identifier: PROBES_URL.pathname });
  await module.link((specifier) => {
    const names = specs.get(specifier);
    if (!names) throw new Error(`Unmapped import ${specifier}`);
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
