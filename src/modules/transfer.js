// 主机导入 / 导出:事件装配与薄门面(实现分布在 transfer/ 子模块)。
//   - host-export.js:导出弹窗流程与口令校验
//   - host-import.js:导入向导预览 / 问题区 / 冲突策略 / 结果报告
//   - host-import-run.js:导入打开 / 预检 / 拖放 / 写盘
//   - state.js:共享状态与纯辅助
//
// 设计依据:docs/host-import-export-design.md(§5 入口 / §6 导入三步 / §7 导出 / §9 文案与错误)
import { $, api, closeModal, copyText, setModalDismissHandler, toast } from './core.js';
import { observeScrollFade } from '../shared/scroll-fade.js';
import { ex, im, isExcluded, isInvalid, setPassRevealed } from './transfer/state.js';
import {
  normalizeExportPath, pickExportDir, renderExport, renderExportDone, runExport,
} from './transfer/host-export.js';
import { renderImport, renderIssuebox, renderRows, renderWarnings } from './transfer/host-import.js';
import { bindDrop, checkPassNow, inspect, reportText, runApply, schedulePassCheck } from './transfer/host-import-run.js';

export { normalizeExportPath, openExportDialog } from './transfer/host-export.js';
export { openImportDialog } from './transfer/host-import-run.js';

let bound = false;

// ---------------------------------------------------------------- 绑定

export function setupTransfer() {
  if (bound) return;
  bound = true;
  // 拖放监听在 boot 就挂上:库内拖入 .json 也要能直接进导入
  bindDrop();
  // 行列表的底部渐隐(全局滚动容器规则):登记一次,MutationObserver 会跟着行重绘走
  observeScrollFade(document.querySelector('#io-import-rows'));

  // ---- 导出
  $('#io-export-pick')?.addEventListener('click', pickExportDir);
  $('#io-export-scope')?.addEventListener('change', (e) => {
    ex.scope = e.target.value;
    ex.done = null;
    renderExport();
  });
  $('#io-export-name')?.addEventListener('input', (e) => {
    const cut = ex.path.lastIndexOf('/');
    const dir = cut > 0 ? ex.path.slice(0, cut + 1) : '';
    ex.path = `${dir}${e.target.value}`;
    if (ex.error) {
      ex.error = '';
      renderExport();
    }
  });
  $('#io-export-name')?.addEventListener('blur', () => {
    // 只规范化输入框里的值,不在这里重绘整张卡:
    // 重绘会在 mousedown 与 mouseup 之间改按钮文本/布局,WebKit 会因此吞掉对「导出」的点击。
    const cut = ex.path.lastIndexOf('/');
    const dir = cut > 0 ? ex.path.slice(0, cut + 1) : '';
    ex.path = normalizeExportPath(`${dir}${$('#io-export-name')?.value ?? ''}`);
    const input = $('#io-export-name');
    if (input) input.value = cut > 0 ? ex.path.slice(ex.path.lastIndexOf('/') + 1) : ex.path;
  });
  // 两个开关各自独立:关密码不动密钥路径,反之亦然。
  $('#io-export-with-pass')?.addEventListener('change', (e) => {
    ex.withPass = !!e.target.checked;
    // 密码关掉 = 没有可加密的内容,口令状态一并复位(否则再勾回来会带着旧口令)
    if (!ex.withPass) {
      ex.usePass = false;
      const on = $('#io-export-use-pass');
      if (on) on.checked = false;
    }
    renderExport();
  });
  $('#io-export-with-keypaths')?.addEventListener('change', (e) => {
    ex.withKeyPaths = !!e.target.checked;
    renderExport();
  });
  $('#io-export-use-pass')?.addEventListener('change', (e) => {
    ex.usePass = !!e.target.checked;
    renderExport();
    if (ex.usePass) $('#io-export-pass-input')?.focus?.();
  });
  $('#io-export-pass-input')?.addEventListener('input', (e) => {
    ex.pass = e.target.value;
    renderExport();
  });
  $('#io-export-pass2')?.addEventListener('input', (e) => {
    ex.pass2 = e.target.value;
    renderExport();
  });
  $('#btn-reveal-export-pass')?.addEventListener('click', () => {
    setPassRevealed('export', !ex.revealPass);
    $('#io-export-pass-input')?.focus?.();
  });
  $('#io-export-ok')?.addEventListener('click', () => {
    if (ex.done) { closeModal('#modal-export'); return; }
    runExport();
  });
  $('#io-export-again')?.addEventListener('click', () => {
    ex.done = null;
    ex.error = '';
    renderExport();
    renderExportDone();
    ['#io-export-reveal', '#io-export-copy', '#io-export-again'].forEach((sel) => $(sel)?.classList.add('hidden'));
    $('#io-export-cancel')?.classList.remove('hidden');
    $('#io-export-config')?.classList.remove('hidden');
    const ok = $('#io-export-ok');
    if (ok) { ok.textContent = '导出'; ok.title = ''; }
  });
  $('#io-export-copy')?.addEventListener('click', async () => {
    const ok = await copyText(ex.done?.path || '');
    toast(ok ? '路径已复制' : '复制失败', ok ? 'ok' : 'error');
  });
  $('#io-export-reveal')?.addEventListener('click', () => {
    const p = ex.done?.path;
    if (p) api('local:reveal', { path: p }).catch((e) => toast(e?.message || '无法打开文件夹', 'error'));
  });
  $('#io-export-cancel')?.addEventListener('click', () => closeModal('#modal-export'));
  $('#io-export-close')?.addEventListener('click', () => closeModal('#modal-export'));
  setModalDismissHandler('#modal-export', () => !ex.busy);

  // ---- 导入
  const pickFile = () => {
    if (im.busy || im.checking) return;
    // 来源 = 本机 ~/.ssh/config:不需要文件框,后端直接按 source 读;
    // 其余来源:json 单选 .json,file 多选 .config/.xsh
    inspect('');
  };
  $('#io-import-pick')?.addEventListener('click', pickFile);
  $('#io-import-reselect')?.addEventListener('click', pickFile);
  // 切换来源 = 换一份文件:清掉上一份的路径/预览/指纹,回到步骤 1
  const setSource = (src) => {
    if (im.busy || im.checking || im.source === src) return;
    im.source = src;
    im.path = '';
    im.paths = [];
    im.meta = null;
    im.inspect = null;
    im.digest = '';
    im.invalid = [];
    im.partial = false;
    im.warnings = [];
    im.showAllWarnings = false;
    im.error = '';
    im.failed = '';
    im.done = null;
    im.encrypted = false;
    im.step = 1;
    const pathInput = $('#io-import-path-input');
    if (pathInput) pathInput.value = '';
    renderImport();
    setTimeout(() => $('#io-import-pick')?.focus?.(), 0);
  };
  document.querySelectorAll('#io-import-source .io-source-opt').forEach((btn) => {
    btn.addEventListener('click', () => setSource(btn.dataset.source));
  });
  $('#io-warnbox-more')?.addEventListener('click', () => {
    im.showAllWarnings = !im.showAllWarnings;
    renderWarnings();
  });
  // 文件被改后的一键重校:用保留的路径再读一次,不弹系统文件框
  $('#io-import-recheck')?.addEventListener('click', () => {
    if (im.busy || im.checking || !im.path) return;
    inspect(im.path, im.paths && im.paths.length > 1 ? im.paths : undefined);
  });
  $('#io-import-back')?.addEventListener('click', () => {
    if (im.busy) return;
    im.step = 1;
    renderImport();
    setTimeout(() => $('#io-import-pick')?.focus?.(), 0);
  });
  $('#io-import-more')?.addEventListener('click', () => {
    im.showAll = !im.showAll;
    renderRows();
  });
  // 问题区:展开全部问题行
  $('#io-issuebox-more')?.addEventListener('click', () => {
    im.showAllIssues = !im.showAllIssues;
    renderIssuebox();
  });
  // 「只导有效行」必须由用户明确勾选(默认整份拒绝是安全默认)
  const togglePartial = () => {
    if (im.busy) return;
    im.partial = !im.partial;
    renderImport();
  };
  $('#io-issuebox-partial-row')?.addEventListener('click', togglePartial);
  $('#io-issuebox-partial')?.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      togglePartial();
    }
  });
  // 表头全选 / 全不选(只作用于可勾选行;问题行永远不勾)
  const toggleAll = () => {
    if (im.busy) return;
    const pickable = (im.inspect?.rows || []).filter((r) => r.kind !== 'identical' && !isInvalid(r));
    const allPicked = pickable.length > 0 && pickable.every((r) => !isExcluded(r));
    if (allPicked) pickable.forEach((r) => im.excluded.add(r.key));
    else im.excluded.clear();
    renderImport();
  };
  $('#io-import-selectall')?.addEventListener('click', toggleAll);
  $('#io-import-selectall')?.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggleAll(); }
  });
  document.querySelectorAll('#io-import-decisions .io-seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (im.busy) return;
      im.decision = btn.dataset.decision === 'overwrite' ? 'overwrite' : 'skip';
      im.perRow = {}; // 全局策略覆盖逐台选择(§6.7)
      renderImport();
    });
  });
  // 行内:勾选 = 是否导入;冲突行的下拉 = 逐台处置
  $('#io-import-rows')?.addEventListener('click', (e) => {
    const box = e.target.closest('.hl-box[data-key]');
    if (!box || im.busy || box.dataset.disabled === 'true') return;
    const key = box.dataset.key;
    if (im.excluded.has(key)) im.excluded.delete(key);
    else im.excluded.add(key);
    renderImport();
  });
  $('#io-import-rows')?.addEventListener('keydown', (e) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    const box = e.target.closest('.hl-box[data-key]');
    if (!box) return;
    e.preventDefault();
    box.click();
  });
  $('#io-import-rows')?.addEventListener('change', (e) => {
    const sel = e.target.closest('.io-mini-sel[data-key]');
    if (!sel || im.busy) return;
    im.perRow[sel.dataset.key] = sel.value === 'overwrite' ? 'overwrite' : 'skip';
    renderImport();
  });
  $('#io-import-cancel')?.addEventListener('click', () => closeModal('#modal-import'));
  $('#io-import-close')?.addEventListener('click', () => closeModal('#modal-import'));
  $('#io-import-ok')?.addEventListener('click', () => {
    if (im.done) { closeModal('#modal-import'); return; }
    if (im.failed) { im.failed = ''; im.step = 2; renderImport(); return; }
    runApply();
  });
  $('#io-import-copy')?.addEventListener('click', async () => {
    const ok = await copyText(reportText());
    toast(ok ? '导入报告已复制' : '复制失败', ok ? 'ok' : 'error');
  });
  $('#io-import-reveal')?.addEventListener('click', () => {
    const path = im.done?.result?.backup;
    if (!path) return;
    api('local:reveal', { path }).catch((e) => toast(e?.message || '无法打开文件夹', 'error'));
  });
  setModalDismissHandler('#modal-import', () => !im.busy);

  // 口令:输入即校验(防抖),回车立刻校验;失败原因写错误块
  $('#io-import-pass-input')?.addEventListener('input', (e) => {
    im.passphrase = e.target.value;
    const len = String(e.target.value || '').length;
    $('#btn-reveal-import-pass')?.classList.toggle('hidden', len === 0);
    if (len === 0 && im.revealPass) setPassRevealed('import', false);
    im.error = '';
    schedulePassCheck();
  });
  $('#io-import-pass-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      checkPassNow();
    }
  });
  $('#btn-reveal-import-pass')?.addEventListener('click', () => {
    setPassRevealed('import', !im.revealPass);
    $('#io-import-pass-input')?.focus?.();
  });

  // 主按钮快捷键(⌘↵ / Ctrl+Enter),禁用时不触发
  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.key !== 'Enter') return;
    const target = document.activeElement;
    const inExport = target?.closest?.('#modal-export');
    const inImport = target?.closest?.('#modal-import');
    if (inExport) {
      e.preventDefault();
      if (!$('#io-export-ok')?.disabled) $('#io-export-ok')?.click();
    } else if (inImport) {
      e.preventDefault();
      if (!$('#io-import-ok')?.disabled) $('#io-import-ok')?.click();
    }
  });
}
