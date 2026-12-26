// SFTP 通道死亡 / 结果不确定错误判定（与后端 is_channel_dead_error 对齐）。
// 后端对非幂等变更操作（mkdir/rename/chmod/upload/writeText/remove）遇到超时或断连
// 不再自动重放，前端据此识别不确定结果，提示用户并刷新目录或保护编辑器草稿。

const UNCERTAIN_SFTP_ERROR_RE = /timeout|timed\s*out|session closed|write channel closed|sender dropped|unexpectedeof|unexpected\s*eof|broken\s*pipe|connection\s*reset|channel\s*closed|超时|断开|连接已关闭|通道已关闭/i;

export function isUncertainSftpError(err) {
  const msg = typeof err === 'string' ? err : String(err?.message || err || '');
  return UNCERTAIN_SFTP_ERROR_RE.test(msg);
}
