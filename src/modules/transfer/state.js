// 导入/导出共享状态与纯辅助:结果文案、计数、显隐口令与冲突谓词。
import { $ } from '../core.js';
import { icon } from '../../shared/icons.js';
import { effectiveConflictDecision, selectWritableRows } from '../../shared/import-plan.js';

export const PASS_MIN = 8;
export const today = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
export const defaultName = () => `nebulashell-hosts-${today()}.json`;

/// 处置结果 → 报告用中文;后端 rows[].result 只有这五种取值(config.rs import_run)。
export const RESULT_LABEL = { written: '新增', overwritten: '覆盖', filled: '补凭据', skipped: '跳过', unchanged: '未改动', invalid: '问题行' };
export const KIND_LABEL = { add: '新增', credOnly: '补凭据', conflict: '冲突', identical: '一致', invalid: '问题行' };

export function tallyResult(rows) {
  const t = { written: 0, overwritten: 0, filled: 0, skipped: 0, unchanged: 0, invalid: 0 };
  for (const r of rows || []) if (Object.hasOwn(t, r?.result)) t[r.result] += 1;
  return t;
}

export const ex = {
  scope: 'all',
  opts: { all: 0, filtered: 0, selected: 0, filteredIds: [], selectedIds: [] },
  path: '',
  busy: false,
  // 两个开关互相独立,默认都关 —— 打开的是一张「纯结构导出」,
  // 密码与密钥路径各自要用户自己勾。
  withPass: false,
  withKeyPaths: false,
  usePass: false,
  pass: '',
  pass2: '',
  revealPass: false,
  done: null,
  error: '',
};

/// 口令显隐(导出/导入共用):密文 ↔ 明文,图标换 eye/eyeOff,标题跟着变。
export function setPassRevealed(which, on) {
  const isImport = which === 'import';
  const input = $(isImport ? '#io-import-pass-input' : '#io-export-pass-input');
  const btn = $(isImport ? '#btn-reveal-import-pass' : '#btn-reveal-export-pass');
  if (isImport) im.revealPass = !!on;
  else ex.revealPass = !!on;
  const revealed = isImport ? im.revealPass : ex.revealPass;
  if (input) input.type = revealed ? 'text' : 'password';
  if (btn) {
    btn.title = revealed ? '隐藏口令' : '显示口令';
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = icon(revealed ? 'eye' : 'eyeOff');
  }
}

export const im = {
  step: 1,
  path: '',
  meta: null,
  inspect: null,
  passphrase: '',
  encrypted: false,
  checking: false,
  error: '',
  busy: false,
  revealPass: false,
  done: null,
  failed: '',
  decision: 'skip',
  perRow: {},
  excluded: new Set(),
  showAll: false,
  // F-04:预检拿到的文件指纹,写入时原样带回;不符则整批拒绝
  digest: '',
  // F-09:结构化问题行 + 用户是否明确同意「只导有效行」(默认 false = 整份拒绝)
  invalid: [],
  partial: false,
  showAllIssues: false,
  // 第三方配置适配:来源三选一 + 预检给的非阻塞提示 + 本次读到的全部文件路径
  source: 'json',
  paths: [],
  warnings: [],
  showAllWarnings: false,
};

export const conflictRows = () => (im.inspect?.rows || []).filter((r) => r.kind === 'conflict');
export const effectiveDecision = (row) => effectiveConflictDecision(row, im);
export const isExcluded = (row) => im.excluded.has(row.key);
/// 问题行:校验没通过,永远不勾选、永远不写盘(F-09)。
export const isInvalid = (row) => row.kind === 'invalid';
/// 会真正写盘的行:未排除、不是「一致」、也不是问题行，且冲突行未被设为「跳过」。
export const writableRows = () => selectWritableRows(im.inspect?.rows, im);
/// 有坏行且用户还没勾「只导有效行」:主按钮不可点,默认整份拒绝。
export const partialBlocked = () => im.invalid.length > 0 && !im.partial;
