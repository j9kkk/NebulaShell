// 确认类卡片：命令确认、Diff 审阅、写入落定/回滚条、sudo 密码、批量审批。
// 卡片挂载/收口原语由 step-adapter 通过 ctx 注入，本模块只负责各卡的 DOM 与交互。
import { icon } from '../../shared/icons.js';
import { annotateDiffPairs } from '../../shared/word-diff.js';
import { setFoldOpen } from '../core/motion.js';
import { isLayoutResizing, scheduleAfterResize } from '../core/resize-gate.js';
import { el, btn, shortSha, baseName, grantItems, grantText } from './dom.js';

function addKbdHint(button, key, shortcut) {
  if (shortcut) button.setAttribute('aria-keyshortcuts', shortcut);
  const kbd = el('kbd', 'nb-kbd-hint');
  kbd.setAttribute('aria-hidden', 'true');
  kbd.dataset.key = key;
  button.append(kbd);
}

function renderDiffCode(row, isDel) {
  const prefix = isDel ? '- ' : '+ ';
  const pieces = Array.isArray(row.pieces) ? row.pieces : [];
  if (!pieces.some((pc) => pc.changed)) return el('span', 'diff-code', prefix + String(row.text ?? ''));
  const code = el('span', 'diff-code');
  const wordCls = isDel ? 'diff-word-del' : 'diff-word-add';
  code.append(el('span', null, prefix));
  for (const pc of pieces) {
    if (pc.text) code.append(el('span', pc.changed ? wordCls : null, pc.text));
  }
  return code;
}

export function createConfirmCards(ctx) {
  const {
    steps, releaseStep, pauseStepForCard, attachCard, settleCard, stateText,
    applyStepHostBadge, stepPreviewSummary, onGrow, onRunAndAuto, canAllow,
    onAllowAlways, onRollbackEdit, canUseSaved, setPending,
  } = ctx;

  return {
    requestConfirm(p) {
      const refs = steps.get(p.step?.id);
      if (!refs) return Promise.resolve({ decision: 'skip' });
      return new Promise((resolve) => {
        if (p.signal?.aborted) {
          releaseStep(refs);
          resolve({ decision: 'skip' });
          return;
        }
        try {
          const tier = p.tier || 'normal';
          const card = el('div', `ai-confirm tier-${tier}`);
          card.tabIndex = -1;
          card.setAttribute('role', 'group');
          const head = el('div', 'ai-confirm-head');
          head.innerHTML = icon(tier === 'normal' ? 'info' : 'alert', { size: 14 });
          const titles = { normal: p.forceConfirm ? '无法识别主机系统，需要你确认' : '确认后执行', egress: '访问外部网络，需要你确认', danger: '高危操作，需要你确认' };
          head.append(el('span', 'ai-confirm-title', titles[tier] || titles.normal));

          // B1：确认卡卡头目标主机胶囊；范围 ≥ 2 台时可下拉切换改派本条命令的目标主机
          const scopeHosts = Array.isArray(p.scopeHosts) ? p.scopeHosts.filter((h) => h && !h.unreachable) : [];
          const initialHostName = String(p.host || p.step?.hostName || p.step?.args?.host || (scopeHosts[0]?.name || '')).trim();
          const initialHostKey = String(p.hostKey || p.step?.hostKey || (scopeHosts.find((h) => h.name === initialHostName)?.hostId || scopeHosts[0]?.hostId || '')).trim();
          let selectedHostName = initialHostName;
          let selectedHostKey = initialHostKey;
          let hostPickEl = null;

          const metaTextEl = el('span', 'ai-confirm-meta-text');
          const updateMetaText = () => {
            metaTextEl.textContent = [selectedHostName && '主机 ' + selectedHostName, p.cwd && '目录 ' + p.cwd].filter(Boolean).join(' · ');
          };
          updateMetaText();
          const meta = el('div', 'ai-confirm-meta');
          meta.append(metaTextEl);
          if (p.asRoot) meta.append(el('span', 'ai-root-badge', 'root'));

          if (selectedHostName) {
            if (scopeHosts.length > 1) {
              const hostBtn = btn(null, 'ai-confirm-host-btn');
              hostBtn.setAttribute('aria-haspopup', 'listbox');
              hostBtn.setAttribute('aria-expanded', 'false');
              hostBtn.title = '切换此命令的目标主机（本会话允许范围内）';
              const hostLbl = el('span', 'ai-confirm-host-label', '@' + selectedHostName.replace(/^@/, ''));
              const hostCaret = el('span', 'ai-confirm-host-caret mi');
              hostCaret.innerHTML = icon('chevronDown', { size: 12 });
              hostBtn.append(hostLbl, hostCaret);
              head.append(hostBtn);

              hostPickEl = el('div', 'ai-confirm-host-pick nb-fold');
              hostPickEl.setAttribute('role', 'listbox');
              const hostPickInner = el('div', 'nb-fold-inner');
              const hostPickBody = el('div', 'ai-confirm-host-list');
              hostPickInner.append(hostPickBody);
              hostPickEl.append(hostPickInner);
              setFoldOpen(hostPickEl, false);
              const renderHostOpts = () => {
                const opts = [];
                for (const h of scopeHosts) {
                  const hKey = h.hostKey || h.hostId || '';
                  const isSel = (selectedHostKey && hKey === selectedHostKey) || h.name === selectedHostName;
                  const opt = btn(null, 'ai-confirm-host-opt' + (isSel ? ' on' : ''));
                  opt.setAttribute('role', 'option');
                  opt.setAttribute('aria-selected', isSel ? 'true' : 'false');
                  opt.dataset.hostId = hKey;
                  opt.dataset.hostKey = hKey;
                  opt.dataset.hostName = h.name || '';
                  const ck = el('span', 'ai-confirm-host-ck');
                  if (isSel) ck.innerHTML = icon('check', { size: 12 });
                  const nm = el('span', 'ai-confirm-host-nm', h.name || hKey);
                  const addr = el('span', 'ai-confirm-host-addr', h.address || '');
                  opt.append(ck, nm, addr);
                  opt.addEventListener('click', (e) => {
                    e.stopPropagation();
                    selectedHostKey = hKey;
                    selectedHostName = h.name || hKey;
                    hostLbl.textContent = '@' + selectedHostName.replace(/^@/, '');
                    updateMetaText();
                    if (p.step) {
                      p.step.hostName = selectedHostName;
                      p.step.hostKey = selectedHostKey;
                      applyStepHostBadge(refs.hostBadge, p.step);
                    }
                    setFoldOpen(hostPickEl, false);
                    hostBtn.setAttribute('aria-expanded', 'false');
                    renderHostOpts();
                  });
                  opts.push(opt);
                }
                hostPickBody.replaceChildren(...opts);
              };
              renderHostOpts();
              hostBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const nextOpen = hostPickEl.hidden;
                setFoldOpen(hostPickEl, nextOpen);
                hostBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
              });
            } else {
              head.append(el('span', 'ai-confirm-host-tag', '@' + selectedHostName.replace(/^@/, '')));
            }
          }

          // 命令区本身就是可编辑的:想改命令直接在这里改,点「执行」就按改后的命令跑
          // (不再单开「改后执行」步骤;后端会按新命令重新判档,升档时再确认一次)。
          const cmd = el('textarea', 'ai-confirm-cmd');
          cmd.value = p.cmd;
          cmd.rows = 2;
          cmd.spellcheck = false;
          cmd.title = '可以直接修改命令,点「执行」按改后的命令运行';
          card.append(head);
          if (hostPickEl) card.append(hostPickEl);
          card.append(meta, cmd);
          if (p.reasons?.length) {
            const ul = el('ul', 'ai-confirm-reasons');
            for (const r of p.reasons) ul.append(el('li', null, r));
            card.append(ul);
          }
          // 后端复核出的实际作用对象：要结束的进程、模拟出的卸载集合（含连带卸载）。
          if (p.procs?.length) card.append(el('div', 'ai-confirm-targets', '将结束：' + p.procs.map((x) => `${x.name}（${x.pid}）`).join('、')));
          if (p.pkgs?.length) card.append(el('div', 'ai-confirm-targets', '将卸载：' + p.pkgs.join('、')));
          if (p.preview) {
            const pv = el('div', 'ai-confirm-preview');
            pv.append(el('div', 'ai-confirm-preview-title', '影响范围（只读预览）'), el('pre', null, p.preview.output || '（无输出）'));
            card.append(pv);
          }
          const actions = el('div', 'ai-confirm-actions');
          // 三个按钮按序:执行(主)/ 自动执行(次)/ 跳过(纯文字)。
          // 命令想改就在上面的命令框里改,所以不再有「改后执行」这一步。
          const run = btn(null, tier === 'danger' ? 'btn danger' : 'btn primary');
          run.innerHTML = icon('play', { size: 12 }) + `<span>${tier === 'danger' ? '确认执行' : '执行'}</span>`;
          if (tier === 'normal') addKbdHint(run, '↵', 'Enter');
          const skip = btn('跳过', 'btn ghost');
          addKbdHint(skip, 'Esc', 'Escape');
          const baseActions = [run];
          let auto = null;
          if (tier === 'normal' && !p.forceConfirm && onRunAndAuto) {
            auto = btn(null, 'btn');
            auto.innerHTML = icon('zap', { size: 12 }) + '<span>自动执行</span>';
            auto.title = '执行这条命令,并把本对话切到自动执行';
            baseActions.push(auto);
          }
          baseActions.push(skip);
          // 会话授权（仅自动模式）：后端判定这类命令可授权才给 allowable；
          // 差一点可授权时给 allowBlocked，说明为什么不能「总是允许」。
          const allowHere = !!canAllow?.();
          const grants = grantItems(p.allowable);
          if (allowHere && grants.length) {
            const always = btn(`本会话总是允许：${grantText(grants)}`, 'btn ghost ai-confirm-allow');
            always.title = grants.some((a) => a.rule !== 'egress.download')
              ? '授权后，本会话内此范围的同类操作将直接执行，无法撤销（仅本会话、本主机有效，可在执行模式菜单里撤销授权）。'
              : '之后在自动模式下，对这些站点的同类下载直接执行（仅本会话、本主机有效，可在执行模式菜单里撤销）。\n'
                + '仅在信任该站点运营方时使用：AI 可能把读到的内容写进访问地址。';
            always.addEventListener('click', () => {
              onAllowAlways?.(grants);
              done({ decision: 'run' }, `已执行，并授权本会话自动${grantText(grants, '：')}`);
            });
            baseActions.push(always);
          } else if (allowHere && p.allowBlocked) {
            card.append(el('div', 'ai-confirm-hint', `这条命令不能设为「总是允许」：${p.allowBlocked}`));
          }
          actions.append(...baseActions);
          card.append(actions);

          const onAbort = () => done(null, '已中止');
          function done(decision, note) {
            p.signal?.removeEventListener?.('abort', onAbort);
            releaseStep(refs);
            settleCard(refs, note, decision?.decision === 'skip' ? 'muted' : '');
            resolve(decision);
          }
          p.signal?.addEventListener?.('abort', onAbort, { once: true });
          // 命令框里改过内容就按改后的命令执行(decision:edit),否则就是原命令；若在卡头切换了目标主机则附带 host/hostKey。
          const decisionFor = () => {
            const v = cmd.value.trim();
            const out = v && v !== p.cmd.trim() ? { decision: 'edit', cmd: v } : { decision: 'run' };
            const hostChanged = Boolean(selectedHostName && selectedHostName !== initialHostName);
            if (hostChanged) {
              out.host = selectedHostName;
              if (selectedHostKey) out.hostKey = selectedHostKey;
            }
            return out;
          };
          const submit = (note) => {
            const d = decisionFor();
            const hostSuffix = d.host ? `（已改派至 @${d.host}）` : '';
            done(d, (d.decision === 'edit' ? '已改为：' + d.cmd : note || '已确认执行') + hostSuffix);
          };
          run.addEventListener('click', () => submit());
          auto?.addEventListener('click', () => { onRunAndAuto(); submit('已执行，并切换到自动模式'); });
          skip.addEventListener('click', () => done({ decision: 'skip' }, '已跳过'));
          // 命令框按内容长高(上限由 CSS 的 max-height 管),一条长命令不用先滚才能看全。
          const grow = () => {
            cmd.style.height = 'auto';
            cmd.style.height = Math.min(160, cmd.scrollHeight + 2) + 'px';
            // 命令被清空时没有东西可执行:避免「点执行结果跑了原来那条」。
            const empty = !cmd.value.trim();
            run.disabled = empty;
            if (auto) auto.disabled = empty;
          };
          cmd.addEventListener('input', grow);
          // 普通档：焦点落在「执行」上，回车即执行；高危/外联档没有默认按钮，回车无效。
          card.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.preventDefault(); done({ decision: 'skip' }, '已跳过'); }
          });
          // 进入确认态：摘下绑在已失效预检 toolRunId 上的停止按钮与计时器。
          pauseStepForCard(refs, '待确认');
          attachCard(refs, card, tier === 'normal' ? run : card, {
            context: `步骤 #${refs.ordinal} · ${stepPreviewSummary(refs)}`,
            iconName: tier === 'danger' ? 'alert' : 'terminal',
          });
          grow();
        } catch (err) {
          releaseStep(refs);
          resolve({ decision: 'skip' });
        }
      });
    },
    /// edit_file 的 Diff 审阅卡：带行号红删绿增 + 权限/.bak 声明 + 「确认写入 / 跳过」。
    /// 无论执行档位（手动/自动/托管），这张卡都必须出现 —— 写盘永远要人工点头。
    requestDiffConfirm(p) {
      const refs = steps.get(p.step?.id);
      if (!refs) return Promise.resolve({ decision: 'skip' });
      return new Promise((resolve) => {
        if (p.signal?.aborted) {
          releaseStep(refs);
          resolve({ decision: 'skip' });
          return;
        }
        try {
          const card = el('div', 'ai-confirm ai-confirm-diff');
          card.tabIndex = -1;
          card.setAttribute('role', 'group');
          refs.root.dataset.confirm = 'true';

          const hostName = String(p.host || p.step?.hostName || p.step?.args?.host || '').replace(/^@/, '').trim();
          const hostMeta = (Array.isArray(p.scopeHosts) ? p.scopeHosts : [])
            .find((h) => h && String(h.name || h.hostKey || '').toLowerCase() === hostName.toLowerCase()) || {};
          const tags = Array.isArray(hostMeta.tags) ? hostMeta.tags.map((t) => String(t).trim().toLowerCase()) : [];
          const isProd = tags.some((t) => /^(prod|prd|production|生产|线上|正式)$/.test(t));
          const user = String(hostMeta.username || hostMeta.host?.username || '').toLowerCase();

          // 标题行严格单行（图标不收缩 + 标题省略）：260px 下图标不能孤立占首行、标题不能掉第二行。
          // 徽标（prod/root/@host）单独一行，整行可换行但每个徽标自身不折裂。
          const head = el('div', 'ai-confirm-head');
          head.innerHTML = icon('file', { size: 14 });
          head.append(el('span', 'ai-confirm-title', '配置修改 Diff 审阅'));
          const badges = el('div', 'ai-confirm-badges');
          if (isProd) badges.append(el('span', 'ai-step-tag danger', 'prod'));
          if (user === 'root') badges.append(el('span', 'ai-step-tag danger', 'root'));
          if (hostName) badges.append(el('span', 'ai-confirm-host-tag', '@' + hostName));

          // 元信息按「标签 + 值」成对换行，不用独立 `·` 分隔符 —— 窄宽下不会出现孤零零一个点。
          const metaItem = (label, value) => {
            const it = el('span', 'ai-diff-meta-item');
            it.append(el('span', 'ai-diff-meta-label', label), el('span', 'ai-diff-meta-value', value));
            return it;
          };
          const meta = el('div', 'ai-confirm-meta');
          meta.append(metaItem('权限', p.mode || '—'));
          const backupItem = metaItem('自动备份', baseName(p.backup));
          backupItem.title = `写入前自动备份到 ${p.backup || '同目录 .bak'}（回滚用）`;
          meta.append(backupItem);
          const shaRow = el('div', 'ai-confirm-meta ai-confirm-meta-sha');
          shaRow.append(el('span', 'ai-diff-meta-label', 'SHA256'));
          const shaText = el('code', 'ai-diff-meta-hash', `${shortSha(p.oldSha, 8)} → ${shortSha(p.newSha, 8)}`);
          shaText.title = `写前 ${p.oldSha || '—'}\n写后 ${p.newSha || '—'}`;
          shaRow.append(shaText);

          const box = el('div', 'ai-diff-box');
          for (const row of annotateDiffPairs(Array.isArray(p.diff) ? p.diff : [])) {
            const isDel = row.kind === 'del';
            const line = el('div', 'diff-line ' + (isDel ? 'del' : 'add'));
            line.append(el('span', 'diff-ln', String(row.ln ?? '')), renderDiffCode(row, isDel));
            box.append(line);
          }
          // 长行在窄面板里只能横滚：右侧渐隐 + 滚动条一起提示「还有内容」，滚到末尾渐隐消失。
          const wrap = el('div', 'ai-diff-wrap');
          wrap.append(box);
          const syncScrollHint = () => {
            const more = box.scrollWidth - box.clientWidth - Math.round(box.scrollLeft || 0);
            if (more > 2) wrap.classList.add('is-scrollable');
            else wrap.classList.remove('is-scrollable');
          };
          box.addEventListener('scroll', syncScrollHint, { passive: true });

          const actions = el('div', 'ai-confirm-actions');
          const run = btn(null, 'btn primary');
          run.innerHTML = icon('play', { size: 12 }) + '<span>确认写入</span>';
          addKbdHint(run, '↵', 'Enter');
          const skip = btn('跳过', 'btn ghost');
          addKbdHint(skip, 'Esc', 'Escape');
          actions.append(run, skip);

          card.append(head);
          if (badges.children.length) card.append(badges);
          card.append(meta, shaRow);
          if (p.truncated) card.append(el('div', 'ai-confirm-hint', 'Diff 过长，仅展示前面的修改行'));
          card.append(wrap, actions);
          const onAbort = () => done(null, '已中止');
          let ro = null;
          function done(decision, note) {
            p.signal?.removeEventListener?.('abort', onAbort);
            ro?.disconnect();
            releaseStep(refs);
            settleCard(refs, note, decision?.decision === 'skip' ? 'muted' : '');
            refs.root.dataset.confirm = 'false';
            resolve(decision);
          }
          p.signal?.addEventListener?.('abort', onAbort, { once: true });
          run.addEventListener('click', () => done({ decision: 'run' }, '已确认写入'));
          skip.addEventListener('click', () => done({ decision: 'skip' }, '已跳过'));
          card.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.preventDefault(); done({ decision: 'skip' }, '已跳过'); }
          });
          attachCard(refs, card, run, {
            context: `步骤 #${refs.ordinal} · 写入配置文件前需人工审阅 Diff`,
            iconName: 'file',
          });
          // 卡片挂上后才量得到 overflow；面板拉宽/收窄同样要重算横滚提示。
          syncScrollHint();
          if (typeof ResizeObserver === 'function') {
            ro = new ResizeObserver(() => {
              if (isLayoutResizing()) { scheduleAfterResize(syncScrollHint); return; }
              syncScrollHint();
            });
            ro.observe(wrap);
          }
        } catch (err) {
          releaseStep(refs);
          resolve({ decision: 'skip' });
        }
      });
    },
    /// 写入成功：步骤切换为「已写入」落定态 + `.ai-rollback-bar` 撤销按钮。
    stepWritten(step, res) {
      const refs = steps.get(step.id);
      if (!refs) return;
      try {
        releaseStep(refs);
        refs.root.dataset.status = 'ok';
        refs.root.dataset.confirm = 'false';
        // 写入落定 = 不再等用户操作（撤销按钮不是阻塞式确认），过程视窗恢复裁剪
        refs.card.classList.remove('ai-card-awaiting');
        stateText(refs, '已写入', 'ok');
        setPending?.(false);
        const bar = el('div', 'ai-rollback-bar');
        const note = el('span', 'ai-rollback-note', `已备份 ${baseName(res.backup)} · SHA256 校验通过`);
        note.title = `${res.path}\n备份：${res.backup}\n写入后 SHA256：${res.writtenSha || ''}`;
        const undo = btn(null, 'btn small danger');
        undo.innerHTML = icon('rotate', { size: 11 }) + '<span>撤销修改</span>';
        undo.title = '从 .bak 恢复原文件内容与权限（回滚前会再次校验 SHA256）';
        undo.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (undo.disabled) return;
          undo.disabled = true;
          undo.innerHTML = '<span>回滚中…</span>';
          let out = null;
          try {
            out = await onRollbackEdit?.({
              step,
              written: { path: res.path, writtenSha: res.writtenSha, backup: res.backup, mode: res.mode },
            });
          } catch (err) {
            out = { status: 'error', message: err?.message || String(err) };
          }
          if (out?.status === 'done') {
            refs.root.dataset.status = 'ok';
            stateText(refs, '已回滚', 'muted');
            const doneBar = el('div', 'ai-rollback-bar rolled');
            const doneNote = el('span', 'ai-rollback-note', '已恢复原文件与权限（SHA256 ');
            doneNote.append(el('code', 'ai-rollback-sha', shortSha(out.restoredSha)), el('span', null, '）'));
            doneNote.title = `${res.path}\n回滚后 SHA256：${out.restoredSha || ''}`;
            doneBar.append(doneNote);
            refs.card.replaceChildren(doneBar);
            onGrow?.();
            return;
          }
          undo.disabled = false;
          undo.innerHTML = icon('rotate', { size: 11 }) + '<span>撤销修改</span>';
          note.textContent = '回滚失败：' + (out?.message || '未知错误');
          note.classList.add('bad');
        });
        bar.append(note, undo);
        refs.card.replaceChildren(bar);
        onGrow?.();
      } finally {
        releaseStep(refs);
      }
    },
    requestSudoPassword(p) {
      const refs = steps.get(p.step?.id);
      if (!refs) return Promise.resolve(null);
      return new Promise((resolve) => {
        if (p.signal?.aborted) {
          releaseStep(refs);
          resolve(null);
          return;
        }
        try {
          const card = el('div', 'ai-sudo');
          const head = el('div', 'ai-confirm-head');
          head.innerHTML = icon('lock', { size: 14 });
          head.append(el('span', null, `命令需要 sudo 密码${p.host ? '（' + p.host + '）' : ''}`));
          card.append(head);
          if (p.error) card.append(el('div', 'ai-sudo-error', p.error));
          const row = el('div', 'ai-sudo-row');
          const input = el('input', 'ai-confirm-input');
          input.type = 'password';
          input.autocomplete = 'off';
          input.placeholder = '输入 sudo 密码，回车确认';
          const rememberLabel = el('label', 'switch ai-sudo-remember');
          const remember = el('input');
          remember.type = 'checkbox';
          const slider = el('span', 'switch-slider');
          const label = el('span', 'switch-label', '本会话记住（仅内存）');
          rememberLabel.append(remember, slider, label);
          row.append(input, rememberLabel);
          const actions = el('div', 'ai-confirm-actions');
          const ok = btn('确定', 'btn primary');
          addKbdHint(ok, '↵', 'Enter');
          const cancel = btn('取消', 'btn');
          addKbdHint(cancel, 'Esc', 'Escape');
          actions.append(ok);
          if (canUseSaved?.()) {
            const saved = btn('使用已保存的登录密码', 'btn');
            saved.addEventListener('click', () => done({ useSaved: true, remember: remember.checked }, '使用已保存的登录密码'));
            actions.append(saved);
          }
          actions.append(cancel);
          card.append(row, el('div', 'ai-sudo-hint', '密码只交给 sudo，不会发送给 AI，也不会写入日志。'), actions);
          const onAbort = () => done(null, '已中止');
          function done(v, note) {
            p.signal?.removeEventListener?.('abort', onAbort);
            input.value = '';
            releaseStep(refs);
            settleCard(refs, note, v ? '' : 'muted');
            resolve(v);
          }
          p.signal?.addEventListener?.('abort', onAbort, { once: true });
          const submit = () => { if (input.value) done({ password: input.value, remember: remember.checked }, '已提交 sudo 密码'); };
          ok.addEventListener('click', submit);
          cancel.addEventListener('click', () => done(null, '已取消'));
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); submit(); }
            if (e.key === 'Escape') { e.preventDefault(); done(null, '已取消'); }
          });
          pauseStepForCard(refs, '待输入密码');
          attachCard(refs, card, input, {
            context: `步骤 #${refs.ordinal} · 需要提权输入 sudo 密码后继续`,
            iconName: 'lock',
          });
        } catch (err) {
          releaseStep(refs);
          resolve(null);
        }
      });
    },
    /// 批量确认卡：一条命令同时在多台「非 prod」主机上执行时合并成一张卡。
    /// 高危 / 外联 / prod / 差异命令永远不会走到这里（由 ai-agent.js 先筛掉）。
    requestBatchConfirm(p) {
      const refsList = (Array.isArray(p?.steps) ? p.steps : [])
        .map((s) => steps.get(s?.id))
        .filter(Boolean);
      if (!refsList.length) return Promise.resolve({ decision: 'each' });
      return new Promise((resolve) => {
        if (p.signal?.aborted) {
          for (const refs of refsList) releaseStep(refs);
          resolve({ decision: 'skip' });
          return;
        }
        try {
          const card = el('div', 'ai-batch-confirm');
          card.tabIndex = -1;
          card.setAttribute('role', 'group');
          const head = el('div', 'ai-confirm-head');
          head.innerHTML = icon('alert', { size: 14 });
          const hosts = Array.isArray(p.hosts) ? p.hosts.filter(Boolean) : [];
          const title = el('span', 'ai-confirm-title', `确认后执行 · ${hosts.length} 台主机`);
          head.append(title);

          const chipWrap = el('div', 'ai-batch-hosts');
          const picked = new Set(hosts.map((h) => String(h).toLowerCase()));
          const chips = [];
          for (const name of hosts) {
            const label = el('label', 'ai-batch-host-chip');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.className = 'ai-checkbox';
            box.checked = true;
            box.addEventListener('change', () => {
              const key = String(name).toLowerCase();
              if (box.checked) picked.add(key);
              else picked.delete(key);
              syncLabel();
            });
            label.append(box, el('span', 'ai-batch-host-name', `@${String(name).replace(/^@/, '')}`));
            chips.push(label);
            chipWrap.append(label);
          }

          const cmd = el('textarea', 'ai-confirm-cmd');
          cmd.value = String(p.cmd || '');
          cmd.rows = 2;
          cmd.spellcheck = false;
          // 批量卡代表「同一命令在多台主机上执行」,执行全部时只会跑 p.cmd。
          // 这里必须只读:可编辑但被忽略等于静默丢弃用户的修改(想改命令就选「逐台确认」)。
          cmd.readOnly = true;
          cmd.title = '批量执行同一命令；需要修改命令请选「逐台确认」';

          const actions = el('div', 'ai-confirm-actions');
          const runAll = btn(null, 'btn primary');
          const each = btn('逐台确认', 'btn');
          const skip = btn('全部跳过', 'btn ghost');
          addKbdHint(skip, 'Esc', 'Escape');
          const syncLabel = () => {
            const n = picked.size;
            runAll.innerHTML = icon('play', { size: 12 }) + `<span>执行全部 (${n})</span>`;
            addKbdHint(runAll, '↵', 'Enter');
            runAll.disabled = n === 0;
          };
          syncLabel();

          const done = (decision, note) => {
            p.signal?.removeEventListener?.('abort', onAbort);
            for (const refs of refsList) {
              releaseStep(refs);
              settleCard(refs, note, ['skip', 'abort'].includes(decision.decision) ? 'muted' : '');
            }
            resolve(decision);
          };
          // 中止不是「跳过」:记成 skipped 会污染执行记录与审计(用户根本没做选择)。
          // 交给内核按 aborted 收束。
          const onAbort = () => done({ decision: 'abort' }, '已中止');
          p.signal?.addEventListener?.('abort', onAbort, { once: true });
          runAll.addEventListener('click', () => done({ decision: 'run', hosts: hosts.filter((h) => picked.has(String(h).toLowerCase())) }, '批量确认执行'));
          each.addEventListener('click', () => done({ decision: 'each' }, '逐台确认'));
          skip.addEventListener('click', () => done({ decision: 'skip' }, '已全部跳过'));
          card.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              done({ decision: 'skip' }, '已全部跳过');
            }
          });
          actions.append(runAll, each, skip);
          card.append(head, chipWrap, cmd, actions);
          // 批次内每一行都要收口（不只是挂卡的第一行）：否则其余主机行会继续假计时，
          // 且行尾留下点了也无效的停止按钮。
          for (const item of refsList) pauseStepForCard(item, '待确认');
          attachCard(refsList[0], card, runAll, {
            context: `步骤 #${refsList[0].ordinal} · ${String(p.cmd || '').trim()}`,
            iconName: 'server',
          });
        } catch (err) {
          for (const refs of refsList) releaseStep(refs);
          resolve({ decision: 'skip' });
        }
      });
    },
  };
}
