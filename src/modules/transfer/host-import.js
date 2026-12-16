// 主机导入向导视图:步骤预览、摘要、行列表、提示区、问题区、冲突段与结果报告。
import { $ } from '../core.js';
import { escapeHtml } from '../../shared/host-util.js';
import { icon } from '../../shared/icons.js';
import { countOverwrites } from '../../shared/import-plan.js';
import {
  KIND_LABEL, RESULT_LABEL, conflictRows, effectiveDecision, im, isExcluded, isInvalid,
  partialBlocked, tallyResult, writableRows,
} from './state.js';

/// 来源说明:切换来源后这里告诉用户「这一路会读什么」。
const IMPORT_SOURCE_NOTE = {
  json: '支持 .json 完整备份(含凭据)',
  ssh_config: '直接读取本机 ~/.ssh/config,解析 Host / ProxyJump 跳板链',
  file: '支持 OpenSSH config 与 Xshell .xsh(可多选,UTF-8 / UTF-16 都能读)',
};

export function renderImport() {
  const rows = im.inspect?.rows || [];
  const hasFile = !!im.path;
  const locked = hasFile && im.encrypted && !rows.length;
  const stage = im.done ? 'done' : im.failed ? 'failed' : rows.length ? 'preview' : 'pick';
  // 步骤由事件推进(inspect 成功→2,写入结果→3),这里不再"猜"步骤:
  // 否则用户在步骤 2 点「重新选择」会被自动弹回 2,回不去。
  if (stage === 'done' || stage === 'failed') im.step = 3;

  // 步骤条
  document.querySelectorAll('#io-steps li').forEach((li) => {
    const n = Number(li.dataset.step);
    li.classList.toggle('on', n === im.step);
    li.classList.toggle('done', n < im.step);
    if (n === im.step) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  });

  // 路径框只读展示;多文件时给出数量 + 首个文件摘要,避免只显示一个路径造成误解
  const pathInput = $('#io-import-path-input');
  if (pathInput) {
    const display =
      im.paths && im.paths.length > 1
        ? `${im.paths.length} 个文件 · ${im.paths[0]} 等`
        : im.path;
    if (pathInput.value !== display) pathInput.value = display;
  }
  pathInput?.classList.toggle('invalid', !!im.error);
  pathInput?.setAttribute('aria-invalid', im.error ? 'true' : 'false');

  // 口令行:只在文件确实用口令加密时出现
  $('#io-import-pass-row')?.classList.toggle('hidden', !(hasFile && im.encrypted));
  const pass = $('#io-import-pass-input');
  if (pass) {
    pass.classList.toggle('invalid', locked);
    pass.setAttribute('aria-invalid', locked ? 'true' : 'false');
    pass.disabled = im.busy || im.checking || !hasFile;
  }
  $('#btn-reveal-import-pass')?.classList.toggle('hidden', !(hasFile && im.encrypted && im.passphrase.length));

  const errBox = $('#io-import-error');
  errBox?.classList.toggle('hidden', !im.error);
  const errText = $('#io-import-error-t');
  if (errText) errText.textContent = im.error;
  // 路径还在时给一个一键「重新校验」:文件被改后不必重新打开系统文件框
  $('#io-import-recheck')?.classList.toggle('hidden', !(im.error && hasFile));

  const pick = $('#io-import-pick');
  if (pick) {
    pick.disabled = im.busy || im.checking;
    // 本机 ~/.ssh/config 不需要文件框,按钮直接读;其它来源走系统选择框
    pick.textContent = im.checking
      ? '正在读取…'
      : im.source === 'ssh_config'
        ? '读取本机配置'
        : '选择文件';
  }

  // 来源切换:Nebula 备份 / 本机 OpenSSH 配置 / 任意 OpenSSH 或 Xshell 文件
  document.querySelectorAll('#io-import-source .io-source-opt').forEach((btn) => {
    const on = btn.dataset.source === im.source;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    btn.disabled = im.busy || im.checking;
  });
  const formats = $('#io-import-formats');
  if (formats) formats.textContent = IMPORT_SOURCE_NOTE[im.source] || IMPORT_SOURCE_NOTE.json;
  renderWarnings();

  // 步骤 1 的拖放区;读取中保留旧预览但降透明度(9.5 加载态)
  const drop = $('#io-import-drop');
  drop?.classList.toggle('hidden', im.step !== 1);
  const dropText = drop?.querySelector('.io-drop-t');
  if (dropText) {
    dropText.textContent = im.checking
      ? '正在读取文件…'
      : hasFile
        ? '把另一个配置文件拖到这里可以重新读取'
        : '把配置文件拖到这里(.json / OpenSSH config / Xshell .xsh)';
  }

  const preview = $('#io-import-preview');
  preview?.classList.toggle('hidden', im.step !== 2 || !rows.length);
  preview?.classList.toggle('is-loading', im.checking);
  preview?.setAttribute('aria-busy', im.checking ? 'true' : 'false');

  const progress = $('#io-import-progress');
  progress?.classList.toggle('hidden', !im.busy);
  const doneBox = $('#io-import-done');
  doneBox?.classList.toggle('hidden', !(stage === 'done' || stage === 'failed'));

  if (im.step === 2 && rows.length) {
    renderSummary();
    renderIssuebox();
    renderRows();
    renderConflictSegment();
    // 表头全选:只在「有可勾选行」时可用(一致行/问题行永远不勾)
    const selAll = $('#io-import-selectall');
    if (selAll) {
      const pickable = rows.filter((r) => r.kind !== 'identical' && !isInvalid(r));
      const picked = pickable.filter((r) => !isExcluded(r)).length;
      selAll.classList.toggle('disabled', pickable.length === 0);
      const state = picked === 0 || pickable.length === 0 ? 'false' : picked === pickable.length ? 'true' : 'mixed';
      selAll.classList.toggle('on', picked === pickable.length && picked > 0);
      selAll.setAttribute('aria-checked', state);
      selAll.innerHTML = state === 'false' ? '' : state === 'mixed' ? '–' : icon('check', { size: 9 });
    }
  }
  if (stage === 'done' || stage === 'failed') renderResult();

  // 底栏:主按钮文案矩阵 §9.2
  const ok = $('#io-import-ok');
  const cancel = $('#io-import-cancel');
  const back = $('#io-import-back');
  const copy = $('#io-import-copy');
  const reveal = $('#io-import-reveal');
  if (ok) {
    const writable = writableRows().length;
    const blocked = partialBlocked();
    const overwriteCount = countOverwrites(im.inspect?.rows, im);
    ok.textContent =
      stage === 'done'
        ? '完成'
        : stage === 'failed'
          ? '返回预览'
          : im.busy
            ? '导入中…'
            : blocked
              ? '先处理问题行'
              : im.invalid.length
                ? `只导有效行（${writable} 台）`
                : overwriteCount
                  ? `覆盖 ${overwriteCount} 台并导入`
                  : `导入 ${writable} 台`;
    ok.disabled = im.busy || im.checking || (stage !== 'done' && stage !== 'failed' && (writable === 0 || blocked));
    ok.title =
      stage === 'done'
        ? '关闭结果报告'
        : stage === 'failed'
          ? '写入没有发生,回到预览可以重试'
          : blocked
            ? `文件里有 ${im.invalid.length} 行问题数据;勾选「跳过这些问题行」后才能导入其余主机`
            : writable === 0
              ? '没有可导入的主机'
              : '';
  }
  cancel?.classList.toggle('hidden', stage === 'done');
  if (cancel) cancel.textContent = stage === 'failed' ? '关闭' : '取消';
  cancel?.toggleAttribute('disabled', im.busy);
  back?.classList.toggle('hidden', stage !== 'preview');
  copy?.classList.toggle('hidden', stage !== 'done');
  reveal?.classList.toggle('hidden', stage !== 'done' || !im.done?.result?.backup);
  const close = $('#io-import-close');
  if (close) {
    close.disabled = im.busy;
    close.title = im.busy ? '写入进行中,请等待完成' : '关闭 (Esc)';
  }

  // 状态位:出错 → 过程 → 常驻说明
  const hint = $('#io-import-hint');
  if (hint) {
    hint.classList.toggle('bad', !!im.error);
    if (im.busy) hint.textContent = '';
    else if (im.failed) hint.textContent = '';
    else if (im.error) hint.textContent = '';
    else if (im.checking) hint.textContent = '正在读取文件…';
    else if (locked) hint.textContent = '该文件用口令加密,请输入文件口令';
    else if (!hasFile) hint.textContent = '';
    else if (im.invalid.length)
      hint.textContent = im.partial
        ? `将跳过 ${im.invalid.length} 行问题数据,只导入有效行`
        : `有 ${im.invalid.length} 行无法导入:修正文件后重新校验,或勾选「只导有效行」`;
    else if (im.inspect?.legacyPlaintext) hint.textContent = '该文件含明文凭据,导入后建议重新导出一份';
    else if (im.meta?.encryption === 'builtin') hint.textContent = '凭据用内置密钥加密:同一版本的 App 都能解开,等同明文,请按密码本对待';
    else hint.textContent = '导入前会自动备份当前主机库';
  }
}

export function renderSummary() {
  const rows = im.inspect?.rows || [];
  const counts = im.inspect?.counts || {};
  const box = $('#io-import-summary');
  if (!box) return;
  const picked = writableRows().length;
  const invalid = im.invalid.length;
  box.innerHTML = [
    `<span class="io-sum-item">共 <b>${rows.length}</b> 台</span>`,
    `<span class="io-sum-sep" aria-hidden="true">·</span>`,
    `<span class="io-sum-item">将导入 <b>${picked}</b> 台</span>`,
    ...(invalid
      ? [
          `<span class="io-sum-sep" aria-hidden="true">·</span>`,
          `<span class="io-sum-item bad">${invalid} 行有问题</span>`,
        ]
      : []),
    `<span class="io-chip add">新增 <b>${counts.add || 0}</b></span>`,
    `<span class="io-chip cred">补凭据 <b>${counts.credOnly || 0}</b></span>`,
    `<span class="io-chip warn">冲突 <b>${counts.conflict || 0}</b></span>`,
    `<span class="io-chip mute">一致 <b>${counts.identical || 0}</b></span>`,
  ].join('');
}

export function renderRows() {
  const rows = im.inspect?.rows || [];
  const order = { conflict: 0, credOnly: 1, add: 2, identical: 3, invalid: 4 };
  const sorted = [...rows].sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
  const limit = im.showAll ? sorted.length : 10;
  const visible = sorted.slice(0, limit);
  const posOf = new Map(rows.map((r, i) => [r.key, i + 1]));
  const body = $('#io-import-rows');
  if (!body) return;
  body.innerHTML = visible
    .map((r) => {
      const diff = r.kind === 'conflict' ? (r.diff || []).filter(Boolean) : [];
      // 问题行:第二行显示第一条原因(剩下的在问题区里),让列表本身也能定位
      const issueLine = isInvalid(r)
        ? [r.errors?.[0] ? `${r.errors[0].field}：${r.errors[0].reason}` : '校验失败']
        : [];
      const noteRow = diff.length || issueLine.length
        ? `<div class="io-r-diffrow${isInvalid(r) ? ' bad' : ''}" title="${escapeHtml((diff.length ? diff : issueLine).join(' · '))}">${escapeHtml((diff.length ? diff : issueLine).slice(0, 2).join(' · '))}${(diff.length || issueLine.length) > 2 ? ' …' : ''}</div>`
        : '';
      const disabled = r.kind === 'identical' || isInvalid(r);
      const checked = !isExcluded(r) && !disabled;
      const dec = isInvalid(r)
        ? `<span class="io-r-kind invalid">${KIND_LABEL.invalid}</span>`
        : r.kind === 'conflict'
          ? `<select class="io-mini-sel" data-key="${escapeHtml(r.key)}" aria-label="第 ${posOf.get(r.key)} 台的处置">
             <option value="skip"${effectiveDecision(r) === 'overwrite' ? '' : ' selected'}>跳过</option>
             <option value="overwrite"${effectiveDecision(r) === 'overwrite' ? ' selected' : ''}>覆盖</option>
           </select>`
          : `<span class="io-r-kind ${r.kind}">${KIND_LABEL[r.kind] || r.kind}</span>`;
      return `<div class="io-item k-${r.kind}${diff.length || issueLine.length ? ' has-diff' : ''}${isExcluded(r) ? ' is-out' : ''}">
        <span class="io-c-check"><span class="hl-box${checked ? ' on' : ''}" role="checkbox" tabindex="${disabled ? -1 : 0}"
          aria-checked="${checked}" aria-label="第 ${posOf.get(r.key)} 台 ${escapeHtml(r.name || '')}"
          data-key="${escapeHtml(r.key)}" data-disabled="${disabled}">${checked ? icon('check', { size: 9 }) : ''}</span></span>
        <span class="io-r-pos mono">#${posOf.get(r.key)}</span>
        <span class="io-r-name" title="${escapeHtml(r.name || '')}">${escapeHtml(r.name || r.host || '')}</span>
        <span class="io-r-addr mono" title="${escapeHtml(`${r.username || ''}@${r.host || ''}:${r.port || 22}`)}">${escapeHtml(r.username || '')}@${escapeHtml(r.host || '')}:${r.port || 22}</span>
        <span class="io-r-group">${escapeHtml(r.group || '—')}</span>
        <span class="io-r-cred ${r.hasCredentials ? 'yes' : 'no'}">${r.hasCredentials ? '有' : '无'}</span>
        <span class="io-r-dec">${dec}</span>
        ${noteRow}
      </div>`;
    })
    .join('');

  const more = $('#io-import-more');
  const rest = sorted.length - visible.length;
  if (more) {
    more.classList.toggle('hidden', sorted.length <= 10);
    more.textContent = im.showAll ? '收起' : `查看全部 ${sorted.length} 台`;
    more.setAttribute('aria-expanded', im.showAll ? 'true' : 'false');
  }
  if (rest > 0 && !im.showAll) more?.setAttribute('title', sorted.slice(10).map((r) => r.name || r.host).join('、'));
}

/// 第三方配置的提示区(通配符块被跳过、跳板缺失、Xshell 凭据需补填…):
/// 只提示不拦截,不改可导入行,也不参与冲突决策。
export function renderWarnings() {
  const box = $('#io-import-warnings');
  if (!box) return;
  const all = im.warnings || [];
  // 只在有第三方配置提示时出现;完成态(步骤 3)留给结果报告
  box.classList.toggle('hidden', all.length === 0 || im.step === 3);
  const limit = im.showAllWarnings ? all.length : 4;
  const list = $('#io-warnbox-list');
  if (list) {
    list.innerHTML = all
      .slice(0, limit)
      .map((w) => `<li>${escapeHtml(w)}</li>`)
      .join('');
  }
  const title = $('#io-warnbox-title');
  if (title) title.textContent = `${all.length} 条导入提示`;
  const more = $('#io-warnbox-more');
  if (more) {
    more.classList.toggle('hidden', all.length <= 4);
    more.textContent = im.showAllWarnings ? '收起提示' : `查看全部 ${all.length} 条`;
    more.setAttribute('aria-expanded', im.showAllWarnings ? 'true' : 'false');
  }
}

/// 问题区(F-09):坏行结构化列出(位置 · 主机 · 字段:原因),可展开;
/// 「只导有效行」必须由用户明确勾选 —— 默认整份拒绝是安全默认。
export function renderIssuebox() {
  const box = $('#io-import-errorbox');
  if (!box) return;
  const issues = im.invalid || [];
  box.classList.toggle('hidden', issues.length === 0);
  if (!issues.length) return;
  const valid = writableRows().length;
  const title = $('#io-issuebox-title');
  if (title) title.textContent = `${issues.length} 行无法导入`;
  const list = $('#io-issuebox-list');
  if (list) {
    const limit = im.showAllIssues ? issues.length : 3;
    list.innerHTML = issues
      .slice(0, limit)
      .map((it) => {
        const loc = it.line ? `第 ${it.line} 行` : `第 ${it.index} 台`;
        return `<li><span class="io-issue-loc">${escapeHtml(loc)}</span>${
          it.name ? ` <span class="io-issue-name">${escapeHtml(it.name)}</span>` : ''
        } · ${escapeHtml(it.field)}：${escapeHtml(it.reason)}</li>`;
      })
      .join('');
  }
  const more = $('#io-issuebox-more');
  if (more) {
    more.classList.toggle('hidden', issues.length <= 3);
    more.textContent = im.showAllIssues ? '收起' : `查看全部 ${issues.length} 行`;
    more.setAttribute('aria-expanded', im.showAllIssues ? 'true' : 'false');
  }
  const chk = $('#io-issuebox-partial');
  if (chk) {
    chk.classList.toggle('on', im.partial);
    chk.setAttribute('aria-checked', im.partial ? 'true' : 'false');
    chk.innerHTML = im.partial ? icon('check', { size: 9 }) : '';
  }
  const note = $('#io-issuebox-partial-note');
  if (note) {
    note.textContent = im.partial
      ? `将跳过这 ${issues.length} 行,导入其余 ${valid} 台`
      : '不勾选则整份文件都不导入';
  }
}

export function renderConflictSegment() {
  const conflicts = conflictRows();
  const seg = $('#io-import-conflicts');
  seg?.classList.toggle('hidden', conflicts.length === 0);
  if (!conflicts.length) return;
  const note = $('#io-conflict-count');
  if (note) note.textContent = `${conflicts.length} 台与本地配置不同`;
  document.querySelectorAll('#io-import-decisions .io-seg').forEach((btn) => {
    const on = btn.dataset.decision === im.decision;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  $('#io-import-overwrite-scope')?.classList.toggle('hidden', im.decision !== 'overwrite');
}

/// 结果报告:整批统计 + 逐条处置 + 备份路径。写入是整批原子,
/// 所以没有"单条失败重试",失败只有整批未写入一种形态。
export function renderResult() {
  const failed = !!im.failed;
  const result = im.done?.result || null;
  const t = tallyResult(result?.rows);
  const written = t.written + t.overwritten + t.filled;

  $('#io-done-banner')?.classList.toggle('bad', failed);
  const ico = $('#io-done-ico');
  if (ico) ico.innerHTML = icon(failed ? 'alert' : 'checkCircle');
  const title = $('#io-done-title');
  if (title) title.textContent = failed ? '导入失败' : `已导入 ${written} 台主机`;
  const sub = $('#io-done-sub');
  const keyWarnings = (result?.rows || []).reduce((n, r) => n + (r.warnings?.length || 0), 0);
  if (sub) {
    if (failed) {
      sub.textContent = `本次没有写入任何主机,主机库与导入前完全一致${im.failed ? `(${im.failed})` : ''}`;
    } else {
      // F-15:私钥写失败不再静默 —— 成功态副标题也让用户看见(逐行原因在下面明细里)
      const base = result?.backup ? '导入前的配置已备份到本地' : '主机库已更新';
      sub.textContent = keyWarnings ? `${base} · ${keyWarnings} 个私钥写入失败` : base;
    }
  }

  const stats = $('#io-done-stats');
  if (stats) {
    stats.innerHTML = failed
      ? ''
      : [
          ['新增', t.written, 'add'],
          ['覆盖', t.overwritten, 'overwrite'],
          ['补凭据', t.filled, ''],
          ['跳过', t.skipped, 'skip'],
          ['未改动', t.unchanged, ''],
          ...(t.invalid ? [['问题行', t.invalid, 'invalid']] : []),
        ]
          .filter(([, v]) => v > 0 || true)
          .map(([k, v, tone]) => `<div class="io-stat ${tone}"><span class="io-stat-k">${k}</span><span class="io-stat-v">${v}</span></div>`)
          .join('');
  }

  const NOTE = {
    written: '新加入主机库',
    overwritten: '已用文件覆盖',
    filled: '已补全凭据',
    skipped: '按决策跳过,本地保留',
    unchanged: '与本地一致',
    invalid: '校验失败,未导入',
  };
  const list = $('#io-done-rows');
  if (list) {
    const rows = failed ? [] : result?.rows || [];
    list.classList.toggle('hidden', !rows.length);
    list.innerHTML = rows
      .map(
        (r) => {
          // F-15:私钥写入失败等落盘告警压过普通说明,并标黄(标题里带完整原因)
          const warns = (r.warnings || []).filter(Boolean);
          const note = warns.length ? warns.join('；') : NOTE[r.result] || '';
          return `<div class="io-item">
        <span class="io-r-name" title="${escapeHtml(r.name || r.key || '')}">${escapeHtml(r.name || r.key || '')}</span>
        <span class="io-r-note${warns.length ? ' is-warn' : ''}" title="${escapeHtml(note)}">${escapeHtml(note)}</span>
        <span class="io-r-res ${r.result}">${RESULT_LABEL[r.result] || r.result}</span>
      </div>`;
        },
      )
      .join('');
  }

  const backupRow = $('#io-done-backup');
  const backupPath = $('#io-done-backup-path');
  backupRow?.classList.toggle('hidden', failed || !result?.backup);
  if (backupPath) {
    const p = (!failed && result?.backup) || '';
    const cut = p.lastIndexOf('/');
    backupPath.innerHTML = p
      ? `<span class="io-backup-dir">${escapeHtml(p.slice(0, cut + 1))}</span><b>${escapeHtml(p.slice(cut + 1))}</b>`
      : '';
    backupPath.title = p;
  }
}
