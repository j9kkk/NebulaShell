import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTransferError, isUncertainSftpError } from '../src/shared/sftp-error.js';

test('classifyTransferError: maps known network/SFTP errors to clear Chinese summaries while retaining raw detail', () => {
  const timeout = classifyTransferError(new Error('首次失败: Timeout；重试失败: Timeout'));
  assert.equal(timeout.code, 'timeout');
  assert.match(timeout.summary, /网络超时/);
  assert.match(timeout.detail, /Timeout/);
  assert.equal(timeout.retryable, true);

  const closed = classifyTransferError('sender dropped');
  assert.equal(closed.code, 'channel_closed');
  assert.match(closed.summary, /通道意外断开/);
  assert.equal(closed.retryable, true);

  const disconn = classifyTransferError('会话不存在或已断开');
  assert.equal(disconn.code, 'session_disconnected');
  assert.match(disconn.summary, /SSH 连接已断开/);

  const perm = classifyTransferError('PermissionDenied');
  assert.equal(perm.code, 'permission_denied');
  assert.equal(perm.retryable, false);

  const missing = classifyTransferError('NoSuchFile');
  assert.equal(missing.code, 'not_found');
  assert.equal(missing.retryable, false);

  const disk = classifyTransferError('No space left on device (ENOSPC)');
  assert.equal(disk.code, 'disk_full');
  assert.equal(disk.retryable, false);

  const mismatch = classifyTransferError('目标主机与断点记录不匹配', 'host_mismatch');
  assert.equal(mismatch.code, 'host_mismatch');
  assert.equal(mismatch.retryable, false);

  const changed = classifyTransferError('远端文件长度在传输中发生变化（预期 100 字节）');
  assert.equal(changed.code, 'remote_changed');
  assert.match(changed.summary, /被修改/);

  // 后端显式 errorCode 优先于文本匹配
  const explicit = classifyTransferError('custom raw error', 'timeout');
  assert.equal(explicit.code, 'timeout');
  assert.match(explicit.summary, /网络超时/);
  assert.equal(explicit.detail, 'custom raw error');

  // 未知错误保留原文，不吞错
  const unknown = classifyTransferError('unexpected server glitch');
  assert.equal(unknown.code, 'unknown');
  assert.equal(unknown.summary, 'unexpected server glitch');
  assert.equal(isUncertainSftpError('sender dropped'), true);
});
