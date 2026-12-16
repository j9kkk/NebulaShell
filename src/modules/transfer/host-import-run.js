// 主机导入流程:打开重置、预检、拖放、报告文本与写盘。
import { $, api, openModal } from '../core.js';
import { refreshHosts } from '../hosts.js';
import { buildImportDecisions } from '../../shared/import-plan.js';
import { RESULT_LABEL, im, partialBlocked, setPassRevealed, tallyResult } from './state.js';
import { renderImport } from './host-import.js';

let dropBound = false;
let inspectSeq = 0;
let passTimer = 0;
const PASS_DEBOUNCE = 450; // 口令输入后等这么久再预检:后端要做一次 scrypt 派生,不能按每个按键发

export function openImportDialog() {
  im.step = 1;
  im.path = '';
  im.meta = null;
  im.inspect = null;
  im.passphrase = '';
  im.encrypted = false;
  im.checking = false;
  im.error = '';
  im.busy = false;
  im.revealPass = false;
  im.done = null;
  im.failed = '';
  im.decision = 'skip';
  im.perRow = {};
  im.excluded = new Set();
  im.showAll = false;
  im.digest = '';
  im.invalid = [];
  im.partial = false;
  im.showAllIssues = false;
  im.source = 'json';
  im.paths = [];
  im.warnings = [];
  im.showAllWarnings = false;
  const pass = $('#io-import-pass-input');
  if (pass) pass.value = '';
  const pathInput = $('#io-import-path-input');
  if (pathInput) pathInput.value = '';
  setPassRevealed('import', false);
  renderImport();
  openModal('#modal-import');
  bindDrop();
  setTimeout(() => $('#io-import-pick')?.focus?.(), 30);
}

export async function inspect(path, pathsArr) {
  const seq = ++inspectSeq;
  clearTimeout(passTimer);
  im.checking = true;
  im.error = '';
  im.failed = '';
  im.done = null;
  renderImport();
  let res;
  try {
    // 来源决定后端怎么读:json = 系统文件框选 .json;ssh_config = 直接读本机配置;
    // file = 多选 OpenSSH config / Xshell .xsh(可一次导入多个)。
    // 批量路径(拖入多文件或「重新校验」整批)直接透传,后端按整批算指纹。
    const batch = Array.isArray(pathsArr) ? pathsArr.filter(Boolean) : [];
    res = await api('hosts:importInspect', {
      path: batch.length ? '' : path || '',
      paths: batch.length ? batch : undefined,
      passphrase: im.passphrase || '',
      source: im.source === 'ssh_config' ? 'ssh_config' : '',
      multi: im.source === 'file' && !path && !batch.length,
    });
  } catch (e) {
    if (seq !== inspectSeq) return;
    // 读取失败 = 回到步骤 1 的单一错误块,并清掉上一份文件的预览与结果(U-02)。
    // 注意:口令错时不能把口令行收起来 —— 那正是用户要重输的地方。
    im.checking = false;
    im.error = e?.message || '读取文件失败';
    im.inspect = null;
    im.meta = null;
    im.digest = '';
    im.invalid = [];
    im.partial = false;
    im.warnings = [];
    im.paths = [];
    im.showAllWarnings = false;
    if (!im.passphrase) im.encrypted = false;
    im.done = null;
    im.step = 1;
    if (path) im.path = path;
    renderImport();
    setTimeout(() => $('#io-import-error')?.scrollIntoView?.({ block: 'nearest' }), 0);
    const pass = $('#io-import-pass-input');
    if (pass && !pass.disabled) pass.focus();
    return;
  }
  if (seq !== inspectSeq) return;
  im.checking = false;
  if (res === null || res === undefined) {
    renderImport(); // 用户取消选择
    return;
  }
  im.path = res.path || path || '';
  im.meta = res.file || null;
  im.digest = res.digest || '';
  // 第三方配置:一次可能读入多个文件,落盘时按同一批路径重读(指纹对整批一起算)
  im.paths = Array.isArray(res.paths) ? res.paths : [];
  im.warnings = Array.isArray(res.warnings) ? res.warnings : [];
  im.showAllWarnings = false;
  im.inspect = res.needsPassphrase ? null : res.inspect;
  im.invalid = res.needsPassphrase ? [] : res.inspect?.invalidRows || [];
  im.partial = false;
  im.showAllIssues = false;
  im.encrypted = !!res.needsPassphrase || im.meta?.encryption === 'passphrase';
  im.error = '';
  im.perRow = {};
  im.decision = 'skip'; // 新文件回到默认策略(冲突默认跳过)
  im.excluded = new Set();
  im.showAll = false;
  im.step = im.inspect?.rows?.length ? 2 : 1;
  renderImport();
  if (res.needsPassphrase) $('#io-import-pass-input')?.focus?.();
  if (im.step === 2) setTimeout(() => $('#io-import-title')?.focus?.(), 0);
}

export function schedulePassCheck() {
  clearTimeout(passTimer);
  if (!im.path || !im.passphrase) return;
  passTimer = setTimeout(() => {
    if (im.path && im.passphrase)
      inspect(im.path, im.paths && im.paths.length > 1 ? im.paths : undefined);
  }, PASS_DEBOUNCE);
}

/// 回车立即校验口令(取消防抖等待)。
export function checkPassNow() {
  clearTimeout(passTimer);
  passTimer = 0;
  if (im.path && im.passphrase) inspect(im.path, im.paths && im.paths.length > 1 ? im.paths : undefined);
}

/** 配置文件拖放:导入卡开着 → 预检该批文件;主机库开着 → 打开导入卡并预检(设计 §1)。
 *  支持 .json / OpenSSH config / Xshell .xsh,可一次拖入多个第三方配置文件。
 *  其它情况不碰,交给 entry.js 的文件面板上传。 */
export function bindDrop() {
  if (dropBound) return;
  dropBound = true;
  const win = window.__TAURI__?.webviewWindow?.getCurrentWebviewWindow?.();
  win?.onDragDropEvent?.(({ payload }) => {
    if (payload?.type !== 'drop') return;
    const paths = (payload.paths || []).filter(Boolean);
    if (!paths.length) return;
    const importOpen = !document.getElementById('modal-import')?.classList.contains('hidden');
    const libraryOpen = !document.getElementById('modal-host-library')?.classList.contains('hidden');
    if (!importOpen && !libraryOpen) return;
    if (!importOpen) openImportDialog();
    // 全是 .json 走 Nebula 来源;否则当作第三方配置文件(OpenSSH / Xshell)批处理。
    const allJson = paths.every((p) => /\.json$/i.test(p));
    im.source = allJson ? 'json' : 'file';
    im.step = 1;
    if (paths.length > 1) inspect('', paths);
    else inspect(paths[0]);
  });
}

export function reportText() {
  const result = im.done?.result;
  if (!result) return '';
  const t = tallyResult(result.rows);
  const name = im.meta?.name || (im.path || '').split('/').pop() || '';
  return [
    'NebulaShell 主机导入报告',
    `时间: ${new Date().toLocaleString()}`,
    `文件: ${name}`,
    `结果: 新增 ${t.written} · 覆盖 ${t.overwritten} · 补凭据 ${t.filled} · 跳过 ${t.skipped} · 未改动 ${t.unchanged}`,
    `备份: ${result.backup || '(未生成)'}`,
    '',
    '明细:',
    ...(result.rows || []).map((r) => {
      // F-15:私钥写失败的告警跟着行走,复制报告/下载明细里不能丢
      const warns = (r.warnings || []).filter(Boolean);
      const tail = warns.length ? `（${warns.join('；')}）` : '';
      return `  ${r.name || r.key} — ${RESULT_LABEL[r.result] || r.result}${tail}`;
    }),
  ].join('\n');
}

export async function runApply() {
  if (im.busy || !im.path || !im.inspect?.rows?.length) return;
  if (partialBlocked()) return; // 有坏行且用户没勾「只导有效行」:默认整份拒绝
  const decisions = buildImportDecisions(im.inspect.rows, im);
  im.busy = true;
  im.error = '';
  im.failed = '';
  renderImport();
  let res;
  try {
    res = await api('hosts:importApply', {
      path: im.path,
      // 多文件(或本机 ~/.ssh/config)时把这一批路径一起回传,后端重读整批再核指纹
      paths: im.paths && im.paths.length > 1 ? im.paths : undefined,
      passphrase: im.passphrase,
      decisions,
      // F-04:预检时确认的那份文件指纹;后端读写各一次,靠它把两次钉在一起
      digest: im.digest,
      // F-09:只有用户明确勾选才允许跳过问题行
      allowPartial: im.partial && im.invalid.length > 0,
    });
  } catch (e) {
    const msg = String(e?.message || '');
    // 文件在确认后被改过:写入没有发生,把卡片退回步骤 1 并保留路径让用户重新校验
    if (msg.startsWith('E_FILE_CHANGED')) {
      im.busy = false;
      im.step = 1;
      im.error = msg.replace(/^E_FILE_CHANGED:\s*/, '');
      im.inspect = null;
      im.invalid = [];
      im.partial = false;
      im.meta = null;
      im.digest = '';
      im.failed = '';
      im.done = null;
      renderImport();
      setTimeout(() => $('#io-import-error')?.scrollIntoView?.({ block: 'nearest' }), 0);
      return;
    }
    // 写入是整批原子:失败 = 什么都没写。留在卡里,失败原因写在结果态横幅里。
    im.busy = false;
    im.failed = msg || '导入失败,请检查文件后重试';
    renderImport();
    return;
  }
  im.busy = false;
  if (res?.needsPassphrase) {
    renderImport();
    return;
  }
  if (!res?.result) {
    im.failed = '后端没有返回结果,请重新读取文件后再试';
    renderImport();
    return;
  }
  // 结果态是唯一报数处(D8):不再弹 toast
  im.done = { at: Date.now(), result: res.result };
  renderImport();
  refreshHosts();
}
