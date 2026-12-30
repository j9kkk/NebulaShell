// 验证 Item 16: 普通模式与性能写入计数模式共用 MockElement / createMockDocument，
// 对同一节点操作序列得到相同的 DOM 树、查询与事件结果，且写入计数按需启用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { MockElement, createMockDocument } from './helpers/ai-mock-dom.mjs';

function runScenario(trackWrites) {
  const { doc, $ } = createMockDocument({ trackWrites });
  const root = $('#ai-root');
  root.classList.add('panel', 'open');
  root.classList.toggle('open', false);
  root.classList.toggle('active');

  const first = doc.createElement('div');
  first.className = 'step pending';
  first.dataset.stepStatus = 'failed';
  first.setAttribute('aria-label', 'step-1');
  first.textContent = 'alpha';

  const second = doc.createElement('div');
  second.className = 'step done';
  second.innerHTML = '<span>beta</span>';

  const inserted = doc.createElement('div');
  inserted.id = 'mid';
  inserted.textContent = 'middle';

  root.appendChild(first);
  root.appendChild(second);
  root.insertBefore(inserted, second);
  root.append('tail-text');

  const events = [];
  first.addEventListener('click', (ev) => events.push({ type: ev.type, target: first.getAttribute('aria-label') }));
  first.listeners.get('click')({ type: 'click' });
  first.focus();

  const snapshot = {
    rootClasses: root.className,
    childCount: root.children.length,
    firstChildText: root.firstChild.textContent,
    midPrevText: inserted.previousElementSibling.textContent,
    midNextText: inserted.nextElementSibling.textContent,
    compoundMatchCount: root.querySelectorAll('.step[data-step-status="failed"]').length,
    byId: root.querySelector('#mid')?.textContent ?? null,
    closestStep: first.closest('.step')?.getAttribute('aria-label') ?? null,
    containsSecond: root.contains(second),
    activeIsFirst: doc.activeElement === first,
    events,
    tailText: root.children[root.children.length - 1].textContent,
  };

  second.remove();
  snapshot.afterRemoveCount = root.children.length;
  snapshot.afterRemoveContains = root.contains(second);

  return { snapshot, first, second, root };
}

test('ai-mock-dom: 普通模式与性能模式对同一操作序列产生完全一致的树和事件结果', () => {
  const normal = runScenario(false);
  const perf = runScenario(true);

  assert.deepEqual(normal.snapshot, perf.snapshot);

  // 普通模式不启用写入计数
  assert.equal(normal.first._textWrites, undefined);
  assert.equal(normal.first._htmlWrites, undefined);
  assert.equal(normal.second._htmlWrites, undefined);

  // 性能模式准确统计 textContent / innerHTML 写入次数(含 append 字符串创建的节点)
  assert.equal(perf.first._textWrites, 1);
  assert.equal(perf.first._htmlWrites, 0);
  assert.equal(perf.second._htmlWrites, 1);
  assert.equal(perf.second._textWrites, 0);
  assert.equal(perf.root.children[perf.root.children.length - 1]._textWrites, 1);
});

test('ai-mock-dom: replaceChildren 清理旧父指针并保持新子树一致', () => {
  const a = new MockElement({ trackWrites: false });
  const b = new MockElement({ trackWrites: true });
  const childA = new MockElement();
  const childB = new MockElement({ trackWrites: true });

  a.appendChild(childA);
  b.appendChild(childB);
  a.replaceChildren('hello');
  b.replaceChildren('hello');

  assert.equal(childA.parentNode, null);
  assert.equal(childB.parentNode, null);
  assert.equal(a.firstChild.textContent, 'hello');
  assert.equal(b.firstChild.textContent, 'hello');
  assert.equal(a.firstChild._textWrites, undefined);
  assert.equal(b.firstChild._textWrites, 1);
});
