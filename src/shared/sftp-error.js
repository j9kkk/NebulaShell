// SFTP 通道死亡 / 结果不确定错误判定（与后端 is_channel_dead_error 对齐）。
// 后端对非幂等变更操作（mkdir/rename/chmod/upload/writeText/remove）遇到超时或断连
// 不再自动重放，前端据此识别不确定结果，提示用户并刷新目录或保护编辑器草稿。

const UNCERTAIN_SFTP_ERROR_RE = /timeout|timed\s*out|session closed|write channel closed|sender dropped|unexpectedeof|unexpected\s*eof|broken\s*pipe|connection\s*reset|channel\s*closed|超时|断开|连接已关闭|通道已关闭/i;

export function isUncertainSftpError(err) {
  const msg = typeof err === 'string' ? err : String(err?.message || err || '');
  return UNCERTAIN_SFTP_ERROR_RE.test(msg);
}

const TRANSFER_ERROR_MAP = [
  {
    code: 'timeout',
    re: /timeout|timed\s*out|超时/i,
    summary: '网络超时（链路响应过慢或丢包）',
    retryable: true,
  },
  {
    code: 'session_disconnected',
    re: /会话不存在或已断开|会话连接已|连接已断开|未连接/i,
    summary: 'SSH 连接已断开，请重连主机后继续',
    retryable: true,
  },
  {
    code: 'channel_closed',
    re: /session closed|unexpected\s*eof|unexpectedeof|channel\s*closed|sender dropped|broken\s*pipe|connection\s*reset|connection\s*aborted|通道已关闭/i,
    summary: 'SFTP 通道意外断开',
    retryable: true,
  },
  {
    code: 'permission_denied',
    re: /permission\s*denied|权限不足/i,
    summary: '权限不足，无法读取远端文件或写入本地目录',
    retryable: false,
  },
  {
    code: 'not_found',
    re: /no\s*such\s*file|not\s*found|文件不存在/i,
    summary: '远端文件不存在或已被移除',
    retryable: false,
  },
  {
    code: 'disk_full',
    re: /no\s*space|enospc|磁盘空间/i,
    summary: '本地磁盘空间不足',
    retryable: false,
  },
  {
    code: 'remote_changed',
    re: /长度在传输中发生变化|提前\s*eof|变短/i,
    summary: '远端文件在下载期间被修改',
    retryable: true,
  },
  {
    code: 'host_mismatch',
    re: /host_mismatch|目标主机与断点记录不匹配/i,
    summary: '目标主机与断点记录不匹配，已拒绝跨主机续传',
    retryable: false,
  },
];

/// 把后端传输错误归一为面向用户的清晰中文摘要，同时保留原始错误详情供展开排查。
export function classifyTransferError(err, errorCode = '') {
  const detail = (typeof err === 'string' ? err : String(err?.message || err || '')).trim();
  const codeHint = String(errorCode || '').trim().toLowerCase();
  if (codeHint) {
    const byCode = TRANSFER_ERROR_MAP.find((item) => item.code === codeHint);
    if (byCode) return { code: byCode.code, summary: byCode.summary, detail, retryable: byCode.retryable };
  }
  for (const item of TRANSFER_ERROR_MAP) {
    if (item.re.test(detail)) {
      return { code: item.code, summary: item.summary, detail, retryable: item.retryable };
    }
  }
  return {
    code: codeHint || 'unknown',
    summary: detail || '传输失败',
    detail,
    retryable: true,
  };
}
