// 主机导出弹窗:范围/附带跳板机/口令校验/写盘与结果态。
import { $, api, openModal, state, toast } from '../core.js';
import { escapeHtml } from '../../shared/host-util.js';
import { icon } from '../../shared/icons.js';
import { PASS_MIN, defaultName, ex, setPassRevealed } from './state.js';

// ---------------------------------------------------------------- 导出

let defaultDirs = null;

/// 入口只给默认范围(D2):有勾选 → 已选;有筛选 → 当前筛选;否则全部。
export function openExportDialog({ scope = 'all', ids = [], filteredIds = null } = {}) {
  const all = (state.hosts || []).length;
  ex.opts.all = all;
  ex.opts.selectedIds = [...(ids || [])];
  ex.opts.selected = ex.opts.selectedIds.length;
  ex.opts.filteredIds = Array.isArray(filteredIds) ? [...filteredIds] : null;
  ex.opts.filtered = ex.opts.filteredIds ? ex.opts.filteredIds.length : 0;
  const want = scope === 'ids' ? (ex.opts.selected ? 'selected' : 'all') : scope === 'filtered' ? (ex.opts.filtered ? 'filtered' : 'all') : 'all';
  ex.scope = want;
  ex.path = `${defaultDirs?.downloads || '~/Downloads'}/${defaultName()}`;
  ex.busy = false;
  ex.withPass = false;
  ex.withKeyPaths = false;
  ex.usePass = false;
  ex.pass = '';
  ex.pass2 = '';
  ex.revealPass = false;
  ex.done = null;
  ex.error = '';
  setPassRevealed('export', false);
  ['#io-export-with-pass', '#io-export-with-keypaths', '#io-export-use-pass'].forEach((sel) => {
    const el = $(sel);
    if (el) el.checked = false;
  });
  const pin = $('#io-export-pass-input');
  if (pin) pin.value = '';
  const pin2 = $('#io-export-pass2');
  if (pin2) pin2.value = '';
  renderExport();
  openModal('#modal-export');
  setTimeout(() => $('#io-export-scope')?.focus?.(), 30);
  if (!defaultDirs) {
    api('app:paths')
      .then((p) => {
        defaultDirs = p || null;
        if (defaultDirs?.downloads) {
          ex.path = `${defaultDirs.downloads}/${defaultName()}`;
          const input = $('#io-export-dir');
          if (input && !ex.done) input.value = ex.path;
          renderExport();
        }
      })
      .catch(() => {});
  }
}

export const hostById = () => new Map((state.hosts || []).map((h) => [h.id, h]));

/// 当前范围的主机 id 列表(null = 全部,交给后端 mode:'all')。
function scopeIds() {
  if (ex.scope === 'selected') return ex.opts.selectedIds.filter((id) => hostById().has(id));
  if (ex.scope === 'filtered') return (ex.opts.filteredIds || []).filter((id) => hostById().has(id));
  return null;
}

/// 跳板闭包:把被选中主机引用到、但不在范围内的跳板机补进来(与后端同一规则)。
function jumpClosure(ids) {
  if (!ids) return 0;
  const map = hostById();
  const keep = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const id of [...keep]) {
      const host = map.get(id);
      for (const jump of host?.jumpIds || []) {
        if (jump && !keep.has(jump) && map.has(jump)) {
          keep.add(jump);
          grew = true;
        }
      }
    }
  }
  return keep.size - new Set(ids).size;
}

/// 徽标 / 附带行 / 结果 / toast 共用的唯一一次计算(F-06:不许两套数字)。
function scopeSummary() {
  const ids = scopeIds();
  const count = ids ? ids.length : ex.opts.all;
  return { ids, count, jumps: jumpClosure(ids), total: count + jumpClosure(ids) };
}

export function renderExport() {
  const sum = scopeSummary();
  const badge = $('#io-export-count');
  if (badge) badge.textContent = `${sum.total} 台`;

  // 范围下拉:只列出真正可用的项,0 台不可选
  const sel = $('#io-export-scope');
  if (sel) {
    const options = [['all', `全部 ${ex.opts.all} 台`]];
    if (ex.opts.filtered && ex.opts.filtered < ex.opts.all) options.push(['filtered', `当前筛选 ${ex.opts.filtered} 台`]);
    if (ex.opts.selected) options.push(['selected', `已选 ${ex.opts.selected} 台`]);
    const sig = options.map(([v, t]) => `${v}:${t}`).join('|');
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.innerHTML = options.map(([v, t]) => `<option value="${v}">${escapeHtml(t)}</option>`).join('');
    }
    sel.value = ex.scope;
    sel.disabled = ex.busy || !!ex.done;
  }

  const extra = $('#io-export-extra');
  if (extra) extra.textContent = sum.jumps ? `附带 ${sum.jumps} 台跳板机` : '不含跳板机';

  renderExportPath();

  // 两个开关都不勾 = 纯结构导出,口令加密没有作用对象 → 整行禁用,说明写清楚为什么。
  const usePassEl = $('#io-export-use-pass');
  if (usePassEl) {
    usePassEl.disabled = !ex.withPass || ex.busy;
    usePassEl.checked = ex.withPass && ex.usePass;
  }
  const passOn = ex.withPass && ex.usePass;
  const passRow = $('#io-export-pass-row');
  if (passRow) passRow.classList.toggle('hidden', !passOn);
  const pass2Row = $('#io-export-pass2-row');
  if (pass2Row) pass2Row.classList.toggle('hidden', !passOn);
  const passNote = $('#io-export-pass-note');
  if (passNote) {
    let text;
    let warn = false;
    if (!ex.withPass) {
      text = '没有可加密的内容';
    } else if (passOn) {
      text = '口令只用来加密这个文件,不保存';
    } else {
      text = '关: 内置密钥保护,等同明文';
      warn = true;
    }
    passNote.textContent = text;
    passNote.classList.toggle('warn', warn);
  }

  const passLen = ex.pass.trim().length;
  const tooShort = passOn && passLen > 0 && passLen < PASS_MIN;
  const mismatch = passOn && ex.pass2.length > 0 && ex.pass2 !== ex.pass;
  const passEl = $('#io-export-pass-input');
  if (passEl) {
    passEl.classList.toggle('invalid', tooShort);
    passEl.setAttribute('aria-invalid', tooShort ? 'true' : 'false');
  }
  const pass2 = $('#io-export-pass2');
  if (pass2) {
    pass2.classList.toggle('invalid', mismatch);
    pass2.setAttribute('aria-invalid', mismatch ? 'true' : 'false');
  }
  $('#btn-reveal-export-pass')?.classList.toggle('hidden', !passOn || !ex.pass.length);

  const ok = $('#io-export-ok');
  if (ok) {
    ok.disabled = ex.busy || sum.count === 0 || (passOn && (passLen < PASS_MIN || ex.pass !== ex.pass2));
    ok.textContent = ex.busy ? '导出中…' : '导出';
  }
  const cancel = $('#io-export-cancel');
  if (cancel) cancel.disabled = ex.busy;
  const close = $('#io-export-close');
  if (close) close.disabled = ex.busy;

  const hint = $('#io-export-hint');
  if (hint) {
    // 底栏左侧是「这次到底会导出什么」的唯一一句话:错误优先,没有错误就是范围状态。
    let text = '';
    let bad = false;
    let warn = false;
    if (ex.error) { text = ex.error; bad = true; }
    else if (ex.busy) text = '正在写入文件…';
    else if (sum.count === 0) { text = '没有可导出的主机'; bad = true; }
    else if (passOn && passLen === 0) text = `请输入文件口令(至少 ${PASS_MIN} 位)`;
    else if (tooShort) { text = `文件口令至少 ${PASS_MIN} 位,当前 ${passLen} 位`; bad = true; }
    else if (mismatch) { text = '两次输入的文件口令不一致'; bad = true; }
    else if (passOn && ex.pass2.length === 0) text = '请再次输入文件口令';
    else if (ex.withPass && !ex.withKeyPaths) {
      text = passOn ? `含 ${sum.count} 台密码,已加密` : `含 ${sum.count} 台密码,未加密`;
      warn = !passOn;
    } else if (!ex.withPass && ex.withKeyPaths) text = `含 ${sum.count} 条密钥路径`;
    else if (ex.withPass && ex.withKeyPaths) {
      text = passOn
        ? `含 ${sum.count} 台密码 · ${sum.count} 条密钥路径,已加密`
        : `含 ${sum.count} 台密码 · ${sum.count} 条密钥路径,未加密`;
      warn = !passOn;
    } else text = '不含密码与密钥路径';
    hint.classList.toggle('bad', bad);
    hint.classList.toggle('warn', warn && !bad);
    hint.textContent = text;
  }
}

/// 保存位置:目录只读 + 唯一入口「更改…」,文件名单独一行。
/// 卡里显示 ~ 缩写(路径太长会吃掉整行),实际写盘用绝对路径。
function renderExportPath() {
  const dirEl = $('#io-export-dir');
  const nameEl = $('#io-export-name');
  const cut = ex.path.lastIndexOf('/');
  const dir = cut > 0 ? ex.path.slice(0, cut) : '';
  const name = cut >= 0 ? ex.path.slice(cut + 1) : ex.path;
  const home = defaultDirs?.home;
  const shown = home && dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir;
  if (dirEl && dirEl.textContent !== shown) dirEl.textContent = shown || '~/Downloads';
  if (nameEl && nameEl.value !== name) nameEl.value = name;
}

/// 路径规范化(§7.6):扩展名跟随格式;写成目录(以 / 结尾或末段无扩展名)时补默认文件名。
export function normalizeExportPath(raw) {
  const downloads = defaultDirs?.downloads || '~/Downloads';
  let p = String(raw || '').trim();
  if (!p) return `${downloads}/${defaultName()}`;
  if (p.endsWith('/')) return `${p}${defaultName()}`;
  const cut = p.lastIndexOf('/');
  const dir = cut >= 0 ? p.slice(0, cut + 1) : '';
  const name = cut >= 0 ? p.slice(cut + 1) : p;
  if (!name.includes('.')) return `${dir}${name}/${defaultName()}`.replace(/\/\/+/g, '/');
  if (!/\.json$/i.test(name)) return `${dir}${name.replace(/\.[^.]*$/, '.json')}`;
  return p;
}

export async function pickExportDir() {
  const idx = ex.path.lastIndexOf('/');
  const picked = await api('dialog:pickDirectory', { defaultPath: idx > 0 ? ex.path.slice(0, idx) : '' });
  if (picked && typeof picked === 'string') {
    const name = idx > 0 ? ex.path.slice(idx + 1) : defaultName();
    ex.path = `${picked.replace(/\/$/, '')}/${name}`;
    renderExport();
  }
}

/// 导出摘要:结果态与 toast 共用这一句(D8)。说了什么,文件里就有什么。
function exportSummary(res) {
  const parts = [`已导出 ${res.count} 台`];
  if (res.includedJumps) parts.push(`含 ${res.includedJumps} 台跳板机`);
  if (res.passwordsIncluded) parts.push(res.encrypted ? '含密码(已加密)' : '含密码(未加密)');
  if (res.keyPathsIncluded) parts.push('含密钥路径');
  if (!res.passwordsIncluded && !res.keyPathsIncluded) parts.push('不含密码与密钥路径');
  return parts.join(' · ');
}

export async function runExport() {
  if (ex.busy) return;
  const sum = scopeSummary();
  if (!sum.count) return;
  const passOn = ex.withPass && ex.usePass;
  if (passOn && (ex.pass.trim().length < PASS_MIN || ex.pass !== ex.pass2)) return;
  // 文件名单独编辑:规范化只作用于末段,目录保持不变
  const nameRaw = $('#io-export-name')?.value ?? '';
  if (nameRaw.trim()) {
    const cut = ex.path.lastIndexOf('/');
    const dir = cut > 0 ? ex.path.slice(0, cut + 1) : '';
    ex.path = normalizeExportPath(`${dir}${nameRaw.trim()}`);
  }
  ex.busy = true;
  ex.error = '';
  renderExport();
  const cut = ex.path.lastIndexOf('/');
  let res;
  try {
    res = await api('hosts:exportFile', {
      scope: sum.ids ? { mode: 'ids', ids: sum.ids } : { mode: 'all' },
      dir: cut > 0 ? ex.path.slice(0, cut) : '',
      filename: cut > 0 ? ex.path.slice(cut + 1) : ex.path,
      passphrase: passOn ? ex.pass : undefined,
      withPasswords: ex.withPass,
      withKeyPaths: ex.withKeyPaths,
    });
  } catch (e) {
    // 失败留在卡里:路径不丢,按钮恢复,原因进底栏(err 文案由后端给)
    ex.busy = false;
    ex.error = e?.message || '导出失败';
    renderExport();
    return;
  }
  ex.busy = false;
  if (!res) {
    renderExport(); // 用户取消保存对话框
    return;
  }
  // encrypted 由本端决定(后端只回 passwordsIncluded),摘要与结果态都读它
  ex.done = { ...res, encrypted: passOn, summary: exportSummary({ ...res, encrypted: passOn }) };
  ex.error = '';
  renderExport();
  renderExportDone();
  toast(ex.done.summary, 'ok', {
    action: { label: '在文件夹中显示', run: () => api('local:reveal', { path: res.path }) },
  });
}

export function renderExportDone() {
  const done = ex.done;
  $('#io-export-config')?.classList.toggle('hidden', !!done);
  const box = $('#io-export-done');
  box?.classList.toggle('hidden', !done);
  if (!done) return;
  const ico = $('#io-export-done-ico');
  if (ico) ico.innerHTML = icon('checkCircle');
  const title = $('#io-export-done-title');
  if (title) title.textContent = done.summary;
  const sub = $('#io-export-done-sub');
  if (sub) {
    // 结果态必须说清「下次导入会发生什么」,因为默认就是什么都不带
    let subText;
    if (!done.passwordsIncluded && !done.keyPathsIncluded) subText = '不含密码与密钥路径,导入后需重新填写';
    else if (done.passwordsIncluded && done.encrypted) subText = '密码已用文件口令加密,导入时需要口令';
    else if (done.passwordsIncluded) subText = '密码用内置密钥保护,本机导入可还原';
    else subText = '只含密钥文件路径,换机后需重新选择私钥';
    sub.textContent = subText;
  }
  const pathEl = $('#io-export-done-path');
  if (pathEl) {
    const p = done.path || '';
    const cut = p.lastIndexOf('/');
    pathEl.innerHTML = p
      ? `<span class="io-backup-dir">${escapeHtml(p.slice(0, cut + 1))}</span><b>${escapeHtml(p.slice(cut + 1))}</b>`
      : '';
    pathEl.title = p;
  }
  // 结果态:配置按钮让位给结果动作
  $('#io-export-reveal')?.classList.remove('hidden');
  $('#io-export-cancel')?.classList.add('hidden');
  const ok = $('#io-export-ok');
  if (ok) {
    ok.disabled = false;
    ok.textContent = '完成';
    ok.title = '关闭导出结果';
  }
}
