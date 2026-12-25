import test from 'node:test';
import assert from 'node:assert/strict';
import { isImeKeydown } from './ime.js';

test('isImeKeydown: isComposing=true 返回 true', () => {
  assert.equal(isImeKeydown({ isComposing: true, key: 'Enter', keyCode: 13 }), true);
});

test('isImeKeydown: WebKitGTK 兼容 keyCode=229 或 which=229 即使 isComposing=false 也返回 true', () => {
  assert.equal(isImeKeydown({ isComposing: false, key: 'Enter', keyCode: 229 }), true);
  assert.equal(isImeKeydown({ isComposing: false, key: 'Escape', which: 229 }), true);
});

test('isImeKeydown: 普通按键与空值返回 false', () => {
  assert.equal(isImeKeydown({ isComposing: false, key: 'Enter', keyCode: 13, which: 13 }), false);
  assert.equal(isImeKeydown({ key: 'Escape' }), false);
  assert.equal(isImeKeydown(null), false);
  assert.equal(isImeKeydown(undefined), false);
});
