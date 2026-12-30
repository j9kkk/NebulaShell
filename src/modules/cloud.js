// 云主机导入:多账号凭据 + 全区域一键拉取
import { $, PROVIDER_LABEL, api, askConfirm, closeModal, state, toast } from './core.js';
import { prefersReducedMotion, setFoldOpen, syncSegmentedThumb } from './core/motion.js';
import { closeOverlay, openOverlay } from './overlay-manager.js';
import { connectHost } from './terminal.js';
import { refreshHosts, secretMask } from './hosts.js';
import { escapeHtml } from '../shared/host-util.js';
import { classifyCloudCredential } from '../shared/credential-paste.js';
import { icon } from '../shared/icons.js';

export const VENDOR_LABEL = { tencent: '腾讯云', aliyun: '阿里云' };
export const SERVICE_LABEL = { cvm: 'CVM', lighthouse: '轻量', aliyun: 'ECS', tencent: 'CVM' };
export const CLOUD_OFFICIAL_ENDPOINTS = {
  tencent: 'https://cvm.tencentcloudapi.com',
  aliyun: 'https://ecs.aliyuncs.com',
};

// 密钥获取帮助:随表单厂商切换;外链仅白名单控制台域名(见 commands.rs regex_lite)。
// 多账号重构(90f0e96)时整块随旧 UI 丢失,现恢复并挂到新表单里。
export const CLOUD_KEY_HELP = {
  tencent: `<b>腾讯云 SecretId / SecretKey</b> 获取：登录控制台 → <span class="help-link" data-url="https://console.cloud.tencent.com/cam/capi">访问管理 CAM · API 密钥管理</span> → 「新建密钥」。建议使用子用户密钥并仅授予只读策略 <b>QcloudCVMReadOnlyAccess</b>（轻量服务器为 <b>QcloudLighthouseReadOnlyAccess</b>），避免直接使用主账号密钥。`,
  aliyun: `<b>阿里云 AccessKeyId / AccessKeySecret</b> 获取：登录控制台 → <span class="help-link" data-url="https://ram.console.aliyun.com/manage/ak">RAM 访问控制 · AccessKey 管理</span> → 「创建 AccessKey」。<b>AccessKeySecret 仅在创建时显示一次</b>，请立即保存；建议创建 RAM 子用户并仅授予只读权限 <b>AliyunECSReadOnlyAccess</b>。`,
};
export const CLOUD_KEY_HELP_FOOT = '密钥仅加密保存在本机，不会上传到任何第三方服务器。';

export function providerLabel(p) { return PROVIDER_LABEL[p] || p; }

/// 单调世代号:每次刷新或本地变更账号列表递增,丢弃较旧的 cloud:accounts 迟到响应,
/// 避免删除前发起的刷新晚到把已删账号写回 state.cloudAccounts。
let accountsGen = 0;

/// 账号列表(含已保存凭据的形态)。secret 不回传,编辑时留空 = 保持不变
export async function refreshCloudAccounts() {
  const gen = ++accountsGen;
  const r = await api('cloud:accounts');
  if (gen !== accountsGen) return;
  state.cloudAccounts = r?.accounts || [];
  pruneCloudResultsByAccounts(new Set(state.cloudAccounts.map((a) => a.id)));
  renderCloudAccounts();
  renderCloudImportStrip();
}

function syncCloudResultsView() {
  const tbody = $('#cloud-tbody');
  if (!tbody) return;
  if (!state.cloudResults?.length) {
    tbody.innerHTML = '';
    $('#cloud-table')?.classList.add('hidden');
    const countEl = $('#cloud-count');
    if (countEl) countEl.textContent = '';
    $('#btn-cloud-import-selected')?.classList.add('hidden');
    const statusEl = $('#cloud-status');
    if (statusEl) {
      statusEl.textContent = state.cloudAccounts?.length
        ? '点击拉取将自动探测已配账号的所有地域'
        : '请先在设置中添加云账号';
    }
    return;
  }
  renderCloudRows();
  const statusEl = $('#cloud-status');
  if (statusEl) statusEl.textContent = `获取到 ${state.cloudResults.length} 台实例(按地域分组)`;
}

function pruneDeletedAccountResults(accountId) {
  if (!accountId || !Array.isArray(state.cloudResults) || !state.cloudResults.length) return false;
  const before = state.cloudResults.length;
  state.cloudResults = state.cloudResults.filter((it) => it?.cloud?.accountId !== accountId);
  if (state.cloudResults.length === before) return false;
  syncCloudResultsView();
  return true;
}

function pruneCloudResultsByAccounts(validIds) {
  if (!Array.isArray(state.cloudResults) || !state.cloudResults.length) return false;
  const before = state.cloudResults.length;
  state.cloudResults = state.cloudResults.filter((it) => {
    const aid = it?.cloud?.accountId;
    return !aid || validIds.has(aid);
  });
  if (state.cloudResults.length === before) return false;
  syncCloudResultsView();
  return true;
}

let formParkTimer = null;

function cancelParkForm() {
  if (formParkTimer != null) { clearTimeout(formParkTimer); formParkTimer = null; }
}

function parkCloudForm(form) {
  cancelParkForm();
  if (!form || !form.classList.contains('hidden')) return;
  form.classList.remove('inline');
  const list = $('#cloud-accounts');
  if (list) list.after(form);
}

export function renderCloudAccounts() {
  const box = $('#cloud-accounts');
  if (!box) return;
  cancelParkForm();
  // 编辑器可能被移动到账号行下方,list 重建前先摘下,渲染完按当前编辑态归位
  const form = $('#cloud-account-form');
  const formOpen = form && !form.classList.contains('hidden');
  form?.remove();
  box.innerHTML = '';
  const countEl = $('#settings-cloud-count');
  if (countEl) countEl.textContent = `共 ${state.cloudAccounts.length} 个账号`;
  if (!state.cloudAccounts.length) {
    box.innerHTML = '<div class="muted small-note" style="padding:10px 4px;">尚未添加云账号。添加后即可一键拉取该账号下所有地域的主机（腾讯云自动包含 CVM 与轻量）。</div>';
    if (form) {
      if (formOpen) attachCloudForm(form);
      else {
        form.classList.remove('inline');
        setFoldOpen(form, false, { useHiddenClass: true });
        box.after(form);
      }
    }
    return;
  }
  for (const a of state.cloudAccounts) {
    const row = document.createElement('div');
    row.className = 'cloud-account-row';
    row.dataset.accountId = a.id;
    if (state.cloudEditing?.id === a.id) row.classList.add('editing');
    const vendorClass = a.vendor === 'aliyun' ? 'aliyun' : 'tencent';
    const vendorName = VENDOR_LABEL[a.vendor] || a.vendor;
    const scopeText = a.vendor === 'aliyun' ? 'ECS (自动探测)' : 'CVM + 轻量 (自动探测)';
    row.innerHTML = `
      <div class="cloud-card-row1">
        <span class="cloud-vendor-pill ${vendorClass}">${escapeHtml(vendorName)}</span>
        <span class="cloud-card-label ca-label">${escapeHtml(a.label || '(未命名)')}</span>
        <div class="cloud-card-actions">
          <button class="btn small ca-test" type="button" title="测试该账号凭据有效性">测试</button>
          <button class="btn small ca-edit" type="button">编辑</button>
          <button class="btn small ghost danger ca-del" type="button">删除</button>
        </div>
      </div>
      <div class="cloud-card-row2">
        <span class="cloud-card-key ca-key mono">${escapeHtml(a.keyId || '')}</span>
        ${a.secretSet ? '<span class="cloud-status-dot ok ca-ok">● 密钥已保存</span>' : '<span class="cloud-status-dot warn ca-miss">● 缺密钥</span>'}
        <span class="cloud-scope-hint">${escapeHtml(scopeText)}</span>
      </div>
      <div class="cloud-card-test-result hidden" id="cloud-test-result-${escapeHtml(a.id)}"></div>`;

    const testBtn = row.querySelector('.ca-test');
    const testResultEl = row.querySelector(`#cloud-test-result-${CSS.escape(a.id)}`);
    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      testResultEl.className = 'cloud-card-test-result';
      testResultEl.classList.remove('hidden');
      testResultEl.innerHTML = '<span class="nb-shimmer-text">正在探测所有地域并校验凭据…</span>';
      try {
        const r = await api('cloud:testAccount', { id: a.id });
        testResultEl.className = 'cloud-card-test-result success';
        testResultEl.textContent = `✓ 校验通过：${r.regionCount} 个地域，共发现 ${r.instanceCount} 台实例` +
          (r.errorCount ? `；另有 ${r.errorCount} 项地域查询失败` : '');
        toast('凭据校验通过', 'success');
      } catch (e) {
        testResultEl.className = 'cloud-card-test-result error';
        testResultEl.textContent = '✗ 校验失败：' + e.message;
        toast('校验失败：' + e.message, 'error');
      } finally {
        testBtn.disabled = false;
      }
    });

    row.querySelector('.ca-edit').addEventListener('click', () => editCloudAccount(a));
    row.querySelector('.ca-del').addEventListener('click', async () => {
      if (!(await askConfirm(`删除云账号「${a.label || a.keyId}」?已导入的主机不受影响。`, { title: '删除云账号', okText: '删除' }))) return;
      try {
        await api('cloud:deleteAccount', { id: a.id });
        // 立刻递增世代号并从本地账号列表移除,避免旧刷新或 refreshCloudAccounts 挂起期间
        // 迟到的 cloud:accounts / cloud:fetchAll 误将已删账号视为有效
        accountsGen += 1;
        state.cloudAccounts = (state.cloudAccounts || []).filter((x) => x.id !== a.id);
        if (state.cloudEditing?.id === a.id) closeCloudForm();
        pruneDeletedAccountResults(a.id);
        await refreshCloudAccounts();
      } catch (e) {
        toast('删除云账号失败：' + (e?.message || '未知错误'), 'error');
      }
    });
    box.appendChild(row);
  }
  if (form) {
    if (formOpen) attachCloudForm(form);
    else {
      form.classList.remove('inline');
      setFoldOpen(form, false, { useHiddenClass: true });
      box.after(form);
    }
  }
}

/// 折叠编辑器的落位:编辑已有账号 → 嵌入该账号卡片内部(与信息区融为一体,
/// 加 .inline 走无边框分隔线样式);新增 → 列表顶部独立卡片(无账号可依附)。
/// 账号行已被删除等找不到目标时收起编辑器。
function attachCloudForm(form) {
  const list = $('#cloud-accounts');
  if (!list) return false;
  if (state.cloudEditing) {
    const row = list.querySelector(`.cloud-account-row[data-account-id="${CSS.escape(state.cloudEditing.id)}"]`);
    if (row) {
      row.appendChild(form);
      form.classList.add('inline');
      return true;
    }
    closeCloudForm();
    return false;
  }
  form.classList.remove('inline');
  const first = list.querySelector('.cloud-account-row');
  if (first) first.before(form);
  else list.appendChild(form);
  return true;
}

export function syncCloudTabsThumb() {
  const tabs = typeof document !== 'undefined' ? document.querySelector?.('.cloud-tabs') : null;
  if (!tabs) return;
  const active = tabs.querySelector?.('.active, .on, [aria-selected="true"]') || null;
  syncSegmentedThumb(tabs, active);
}

/// 云导入向导瘦身横条与零账号引导状态
export function renderCloudImportStrip() {
  syncCloudTabsThumb();
  const strip = $('#cloud-import-account-strip');
  if (!strip) return;
  const summaryEl = $('#cloud-strip-summary');
  const hintEl = $('#cloud-strip-hint');
  const fetchBtn = $('#btn-cloud-fetch');
  const emptyGuide = $('#cloud-import-empty-guide');
  const cloudTable = $('#cloud-table');
  const statusEl = $('#cloud-status');

  const count = state.cloudAccounts.length;
  if (count === 0) {
    strip.classList.add('empty');
    if (summaryEl) summaryEl.textContent = '尚未配置云厂商 API 凭据，无法探测云端实例';
    if (hintEl) hintEl.classList.add('hidden');
    if (fetchBtn) fetchBtn.disabled = true;
    if (statusEl) statusEl.textContent = '请先在设置中添加云账号';
    if (emptyGuide && !state.cloudResults?.length) emptyGuide.classList.remove('hidden');
    if (cloudTable && !state.cloudResults?.length) cloudTable.classList.add('hidden');
  } else {
    strip.classList.remove('empty');
    const names = state.cloudAccounts.map((a) => `${VENDOR_LABEL[a.vendor] || a.vendor}${a.label ? ' (' + a.label + ')' : ''}`).join('、');
    if (summaryEl) summaryEl.innerHTML = `已生效 <b>${count} 个云账号</b>：${escapeHtml(names)}`;
    if (hintEl) {
      hintEl.classList.remove('hidden');
      hintEl.textContent = '· 支持全地域自动发现';
    }
    if (fetchBtn) fetchBtn.disabled = false;
    if (emptyGuide) emptyGuide.classList.add('hidden');
    if (statusEl && !state.cloudResults?.length) {
      statusEl.textContent = '点击拉取将自动探测已配账号的所有地域';
    }
  }
}

/// 已存密钥的编辑态:默认只显示实际长度的 • 掩码(与主机弹窗密钥规范一致),
/// 明文在用户点眼睛时经 cloud:revealSecret 按需取回;掩码原样提交 = 保持不变。
/// 表单代次、揭示序号与输入版本号联合隔离异步响应,防止切换/关闭/重开/重输后串号或回填明文。
let cloudFormGen = 0;
let cloudFormOpen = false;
let cloudRevealSeq = 0;
let cloudSecretInputVer = 0;
let cloudSecret = { len: 0, mask: '', revealed: false, fetched: false, dirty: false };

function setRevealBtn(btn, shown) {
  if (!btn) return;
  const label = shown ? '隐藏密钥' : '显示密钥';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.innerHTML = icon(shown ? 'eye' : 'eyeOff');
}

function invalidateCloudSecretReveal() {
  cloudRevealSeq += 1;
  const btn = $('#btn-reveal-cloud-secret');
  if (btn) btn.disabled = false;
}

function markCloudSecretEdited() {
  cloudSecretInputVer += 1;
  cloudSecret.dirty = true;
  invalidateCloudSecretReveal();
}

function clearCloudSecretField() {
  cloudSecret = { len: 0, mask: '', revealed: false, fetched: false, dirty: false };
  const secInput = $('#cloud-form-secret');
  if (secInput) {
    secInput.value = '';
    secInput.type = 'password';
  }
  const revBtn = $('#btn-reveal-cloud-secret');
  if (revBtn) {
    revBtn.disabled = false;
    revBtn.classList.add('hidden');
    setRevealBtn(revBtn, false);
  }
}

/// 伸缩折叠编辑器:点「编辑」在对应账号卡片内部展开(与信息区融为一体)、
/// 再点同一个「编辑」折叠;「＋ 添加账号」(existing 为空)在列表顶部独立展开。
export function editCloudAccount(existing) {
  const form = $('#cloud-account-form');
  // 同一目标的编辑器已展开 → 折叠收起(按 id 比对,列表刷新后对象引用会换新)
  const sameTarget = state.cloudEditing && existing
    ? state.cloudEditing.id === existing.id
    : state.cloudEditing === existing;
  if (form && !form.classList.contains('hidden') && sameTarget) { closeCloudForm(); return; }
  cloudFormGen += 1;
  cloudFormOpen = true;
  cloudSecretInputVer += 1;
  invalidateCloudSecretReveal();
  state.cloudEditing = existing || null;
  const vendor = existing ? existing.vendor : 'tencent';
  $('#cloud-form-vendor').value = vendor;
  $('#cloud-form-label').value = existing ? existing.label || '' : '';
  $('#cloud-form-keyid').value = existing ? existing.keyId || '' : '';
  const secInput = $('#cloud-form-secret');
  secInput.type = 'password';
  const revBtn = $('#btn-reveal-cloud-secret');
  if (revBtn) revBtn.disabled = false;
  if (existing?.secretSet) {
    cloudSecret = { len: existing.secretLen || 8, mask: secretMask(existing.secretLen), revealed: false, fetched: false, dirty: false };
    secInput.value = cloudSecret.mask;
    if (revBtn) { revBtn.classList.remove('hidden'); setRevealBtn(revBtn, false); }
  } else {
    cloudSecret = { len: 0, mask: '', revealed: false, fetched: false, dirty: false };
    secInput.value = '';
    if (revBtn) { revBtn.classList.add('hidden'); setRevealBtn(revBtn, false); }
  }
  $('#cloud-form-endpoint').value = existing ? existing.endpoint || '' : '';
  const titleEl = $('#cloud-form-title');
  if (titleEl) titleEl.textContent = existing ? `编辑云账号：${existing.label || existing.keyId}` : '添加云账号';
  syncCloudFormLabels();
  bindCloudCredentialPaste();
  cancelParkForm();
  markEditingRow();
  if (!attachCloudForm(form)) return;
  // 搬移父节点后先提交 0fr 起始帧再切展开,确保浏览器播放 0fr -> 1fr 平滑折展
  setFoldOpen(form, false, { useHiddenClass: true });
  void form.offsetHeight;
  setFoldOpen(form, true, { useHiddenClass: true });
  openOverlay({
    id: 'cloud-account-form', kind: 'modal-sub', group: 'modal-sub', el: form,
    closeOnOutside: false, closeOnResize: false, closeOnEsc: true,
    close: () => { if (!form.classList.contains('hidden')) closeCloudForm(); },
  });
  // 不抢焦点:展开即聚焦会把键盘输入/输入法从用户当前操作中夺走
  const sec = $('#settings-sec-cloud');
  if (sec) {
    sec.scrollTo({ top: Math.max(0, form.offsetTop - sec.offsetTop - 8), left: 0, behavior: 'smooth' });
    sec.scrollLeft = 0;
  }
}

/// 正在编辑的账号行加高亮描边,其余还原
function markEditingRow() {
  const list = $('#cloud-accounts');
  if (!list) return;
  const id = state.cloudEditing?.id;
  for (const row of list.querySelectorAll('.cloud-account-row')) {
    row.classList.toggle('editing', !!id && row.dataset.accountId === id);
  }
}

export async function toggleCloudSecretVisibility() {
  const input = $('#cloud-form-secret');
  const btn = $('#btn-reveal-cloud-secret');
  if (!input || !btn) return;
  if (input.type === 'password') {
    // 首次揭示:值仍是未改动的掩码时才向后端按需取明文(掩码本身不含密钥)
    const shouldFetch = state.cloudEditing
      && !cloudSecret.fetched
      && !cloudSecret.dirty
      && cloudSecret.mask
      && input.value === cloudSecret.mask;
    if (shouldFetch) {
      const reqFormGen = cloudFormGen;
      const reqAccountId = state.cloudEditing.id;
      const reqVendor = $('#cloud-form-vendor')?.value || '';
      const reqInputVer = cloudSecretInputVer;
      const reqMask = cloudSecret.mask;
      const reqRevealSeq = ++cloudRevealSeq;
      const isCurrent = () => (
        cloudFormOpen
        && cloudFormGen === reqFormGen
        && cloudRevealSeq === reqRevealSeq
        && cloudSecretInputVer === reqInputVer
        && state.cloudEditing?.id === reqAccountId
        && ($('#cloud-form-vendor')?.value || '') === reqVendor
        && $('#cloud-form-secret') === input
        && input.type === 'password'
        && input.value === reqMask
      );
      btn.disabled = true;
      try {
        const r = await api('cloud:revealSecret', { id: reqAccountId });
        if (!isCurrent()) return;
        const plain = r?.value || '';
        cloudSecret.revealed = true;
        cloudSecret.fetched = true;
        cloudSecret.len = plain.length;
        cloudSecret.mask = secretMask(cloudSecret.len);
        input.value = plain;
      } catch (e) {
        if (!isCurrent()) return;
        toast('获取明文失败：' + (e?.message || '未知错误'), 'error');
        return;
      } finally {
        if (cloudFormGen === reqFormGen && cloudRevealSeq === reqRevealSeq) {
          btn.disabled = false;
        }
      }
    } else {
      cloudSecret.revealed = true;
    }
    input.type = 'text';
    setRevealBtn(btn, true);
  } else {
    invalidateCloudSecretReveal();
    input.type = 'password';
    cloudSecret.revealed = false;
    setRevealBtn(btn, false);
  }
}

export function onCloudSecretInput() {
  markCloudSecretEdited();
  const input = $('#cloud-form-secret');
  const btn = $('#btn-reveal-cloud-secret');
  if (!input) return;
  if (btn) btn.classList.toggle('hidden', input.value.length === 0);
  if (input.value.length === 0 && cloudSecret.revealed) {
    input.type = 'password';
    cloudSecret.revealed = false;
    setRevealBtn(btn, false);
  }
}

export function secretFieldName(vendor) {
  return vendor === 'aliyun' ? 'AccessKeySecret' : 'SecretKey';
}
export function keyIdFieldName(vendor) {
  return vendor === 'aliyun' ? 'AccessKeyId' : 'SecretId';
}

export function syncCloudFormLabels() {
  cloudSecretInputVer += 1;
  invalidateCloudSecretReveal();
  const vendor = $('#cloud-form-vendor').value;
  $('#cloud-form-keyid-label').textContent = keyIdFieldName(vendor);
  $('#cloud-form-keyid').placeholder = vendor === 'aliyun' ? 'LTAI…' : 'AKID…';
  const prev = state.cloudEditing;
  // 编辑已存密钥的账号时,留空 = 保持不变;但换了厂商就不能再沿用旧密钥:
  // 掩码一并清掉(它代表的是旧厂商的密钥),placeholder 改回真实字段名。
  const keepExisting = prev && prev.secretSet && prev.vendor === vendor;
  const secInput = $('#cloud-form-secret');
  if (prev && prev.secretSet && prev.vendor !== vendor) {
    clearCloudSecretField();
  }
  secInput.placeholder = keepExisting
    ? '已保存，留空保持不变'
    : secretFieldName(vendor);
  const epDisplay = $('#cloud-form-endpoint-display');
  if (epDisplay) {
    epDisplay.textContent = CLOUD_OFFICIAL_ENDPOINTS[vendor] || 'https://cvm.tencentcloudapi.com';
  }
  $('#cloud-form-help').innerHTML =
    (CLOUD_KEY_HELP[vendor] || '') + '<br />' + CLOUD_KEY_HELP_FOOT;
  setCloudPasteNote('');
}

const boundCloudPasteInputs = new WeakSet();
let cloudPasteApplying = false;

function setCloudPasteNote(text, warn = false) {
  const box = $('#cloud-paste-note');
  if (!box) return;
  const p = box.querySelector('.nb-paste-note-text');
  if (p) p.textContent = text || '';
  if (box.dataset) box.dataset.tone = warn ? 'warn' : 'info';
  setFoldOpen(box, !!text);
}

function applyCloudFieldValue(el, val) {
  if (!el) return;
  el.value = val;
  el.dispatchEvent?.(new Event('input', { bubbles: true }));
}

export function bindCloudCredentialPaste() {
  for (const [field, el] of [['keyId', $('#cloud-form-keyid')], ['secret', $('#cloud-form-secret')]]) {
    if (!el || boundCloudPasteInputs.has(el)) continue;
    boundCloudPasteInputs.add(el);
    el.addEventListener('input', () => {
      if (field === 'secret') markCloudSecretEdited();
      if (!cloudPasteApplying) setCloudPasteNote('');
    });
    el.addEventListener('paste', (e) => {
      const raw = e.clipboardData?.getData?.('text/plain') || e.clipboardData?.getData?.('text') || '';
      const res = classifyCloudCredential(raw, field, $('#cloud-form-vendor')?.value || 'tencent');
      if (!res) return;
      e.preventDefault?.();
      const keyEl = $('#cloud-form-keyid'), secEl = $('#cloud-form-secret');
      cloudPasteApplying = true;
      try {
        if (res.pair) {
          applyCloudFieldValue(keyEl, res.pair.keyId);
          applyCloudFieldValue(secEl, res.pair.secret);
          onCloudSecretInput();
          secEl?.focus?.({ preventScroll: true });
        } else {
          const dst = res.target === 'keyId' ? keyEl : secEl;
          applyCloudFieldValue(dst, res.cleaned);
          if (res.target === 'secret') onCloudSecretInput();
          dst?.focus?.({ preventScroll: true });
        }
      } finally { cloudPasteApplying = false; }
      setCloudPasteNote(res.note, !!res.vendorMismatch);
    });
  }
}

export function closeCloudForm() {
  cloudFormGen += 1;
  cloudFormOpen = false;
  cloudSecretInputVer += 1;
  invalidateCloudSecretReveal();
  state.cloudEditing = null;
  clearCloudSecretField();
  setCloudPasteNote('');
  const form = $('#cloud-account-form');
  cancelParkForm();
  if (form) setFoldOpen(form, false, { useHiddenClass: true });
  closeOverlay('cloud-account-form');
  // 真实浏览器等 0fr 收起动画结束后再归位到列表之后,避免搬移节点打断折起动效;
  // VM / 减弱动态无动画,立即归位。
  const canAnimate = !!form && typeof form.getAnimations === 'function' && !prefersReducedMotion();
  if (canAnimate) formParkTimer = setTimeout(() => parkCloudForm(form), 260);
  else parkCloudForm(form);
  markEditingRow();
  const sec = $('#settings-sec-cloud');
  if (sec) sec.scrollLeft = 0;
}

export function cloudFormPayload() {
  const raw = $('#cloud-form-secret').value;
  // 掩码原样(未被改动)提交 = 保持已存密钥不变;清空同理。明文只在
  // 用户揭示或重新输入后才随表单发送。
  const secretUnchanged = state.cloudEditing
    && ((!cloudSecret.dirty && cloudSecret.mask && raw === cloudSecret.mask) || raw.trim() === '');
  return {
    id: state.cloudEditing ? state.cloudEditing.id : '',
    vendor: $('#cloud-form-vendor').value,
    label: $('#cloud-form-label').value.trim(),
    keyId: $('#cloud-form-keyid').value.trim(),
    secret: secretUnchanged ? '' : raw.trim(),
    endpoint: $('#cloud-form-endpoint').value.trim(),
  };
}

/// 保存前校验:新账号必填两项;编辑时留空则以已存密钥兜底
export function validateCloudForm(p) {
  if (!p.keyId) return `${keyIdFieldName(p.vendor)} 不能为空`;
  const prev = state.cloudEditing;
  const hasSaved = prev && prev.secretSet;
  // 换了厂商还沿用旧密钥必然是错的(后端会保留原 Secret),必须重输
  const vendorChanged = hasSaved && prev.vendor !== p.vendor;
  if (!p.secret && (!hasSaved || vendorChanged)) {
    return `请填写 ${secretFieldName(p.vendor)}`;
  }
  return null;
}

export async function saveCloudAccountFromForm() {
  const p = cloudFormPayload();
  const err = validateCloudForm(p);
  if (err) return toast(err, 'error');
  const formGen = cloudFormGen;
  const isEditing = !!state.cloudEditing;
  try {
    await api('cloud:saveAccount', p);
    accountsGen += 1;
    toast(isEditing ? '云账号已更新' : '云账号已添加', 'success');
    if (cloudFormGen === formGen) closeCloudForm();
    await refreshCloudAccounts();
  } catch (e) {
    toast('保存失败：' + (e?.message || '未知错误'), 'error');
  }
}

/// 一键拉取:所有(或勾选的)账号 × 全部地域,腾讯云自动合并 CVM + 轻量
export async function cloudFetchAll() {
  const ids = state.cloudAccounts.map((a) => a.id);
  if (!ids.length) return toast('请先添加云账号', 'error');
  $('#cloud-status').textContent = '正在探测所有地域并拉取实例…(首次约需数秒)';
  $('#btn-cloud-fetch').disabled = true;
  try {
    const r = await api('cloud:fetchAll', { accountIds: ids });
    // 防止拉取期间删除云账号导致迟到响应把已删账号的实例回填进 cloudResults
    const validIds = new Set((state.cloudAccounts || []).map((a) => a.id));
    state.cloudResults = (r.instances || []).filter((i) => {
      if (!i.host) return false;
      const aid = i?.cloud?.accountId;
      return !aid || validIds.has(aid);
    });
    // 错误去重后展示(单地域失败不阻断)
    const errs = [...new Set(r.errors || [])];
    const errBox = $('#cloud-errors');
    if (errs.length) {
      errBox.classList.remove('hidden');
      errBox.innerHTML = `<b>部分地域拉取失败(${errs.length})</b>` +
        errs.slice(0, 5).map((e) => `<div class="muted">${escapeHtml(e)}</div>`).join('') +
        (errs.length > 5 ? `<div class="muted">… 共 ${errs.length} 条</div>` : '');
    } else {
      errBox.classList.add('hidden');
    }
    if (!state.cloudResults.length) {
      $('#cloud-status').textContent = state.cloudAccounts?.length
        ? '所有地域均未发现可用实例(无公网 IP 的实例已过滤)'
        : '请先在设置中添加云账号';
      renderCloudRows();
      if (!state.cloudAccounts?.length) $('#cloud-table')?.classList.add('hidden');
      return;
    }
    $('#cloud-status').textContent = `获取到 ${state.cloudResults.length} 台实例(按地域分组)`;
    renderCloudRows();
  } catch (e) {
    $('#cloud-status').textContent = '获取失败';
    toast('获取失败：' + e.message, 'error');
  } finally {
    $('#btn-cloud-fetch').disabled = false;
  }
}

export function renderCloudRows() {
  const tbody = $('#cloud-tbody');
  tbody.innerHTML = '';
  // 按地域分组展示(组内:厂商 + 实例)
  const groups = new Map();
  for (const it of state.cloudResults) {
    const g = `${it.cloud.region}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(it);
  }
  const instances = new Map(state.cloudResults.map((it) => [cloudInstanceIdentity(it), it]));
  for (const [region, list] of groups) {
    const head = document.createElement('tr');
    head.className = 'cloud-group-row';
    head.innerHTML = `<td colspan="8">📍 ${escapeHtml(region)} · ${list.length} 台</td>`;
    tbody.appendChild(head);
    for (const it of list) {
      const identity = escapeHtml(cloudInstanceIdentity(it));
      const running = /running/i.test(it.state);
      const tr = document.createElement('tr');
      tr.className = 'cloud-row';
      tr.innerHTML = `
        <td><input type="checkbox" class="cloud-check" data-instance="${identity}" ${running ? 'checked' : ''} /></td>
        <td>${escapeHtml(it.name)}</td>
        <td class="mono">${escapeHtml(it.host || '（无公网 IP）')}</td>
        <td><span class="tag">${escapeHtml(SERVICE_LABEL[it.cloud.provider] || it.cloud.provider)}</span></td>
        <td class="muted">${escapeHtml(it.cloud.region)}</td>
        <td><span class="badge ${running ? 'running' : /stop/i.test(it.state) ? 'stopped' : 'other'}">${escapeHtml(it.state || '-')}</span></td>
        <td class="muted">${escapeHtml(it.cloud.os || '-')}</td>
        <td><button class="btn small cloud-connect" data-instance="${identity}">连接</button></td>`;
      tbody.appendChild(tr);
    }
  }
  tbody.querySelectorAll('.cloud-connect').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const it = instances.get(btn.dataset.instance);
      if (!it) return toast('实例列表已变化，请重新拉取', 'error');
      btn.disabled = true;
      try {
        let saved;
        try {
          saved = await importInstance(it);
        } catch (e) {
          toast('导入失败：' + (e?.message || '未知错误'), 'error');
          return;
        }
        closeModal('#modal-cloud');
        if (await refreshHostsAfterImport()) {
          connectHost(saved.id);
        }
      } finally {
        btn.disabled = false;
      }
    });
  });
  $('#cloud-table').classList.remove('hidden');
  const checked = tbody.querySelectorAll('.cloud-check:checked').length;
  $('#cloud-count').textContent = `共 ${state.cloudResults.length} 台，已选 ${checked} 台`;
  $('#btn-cloud-import-selected').classList.toggle('hidden', state.cloudResults.length === 0);
}

// Identity must not depend on the region-grouped presentation order or mutable IP/name.
export function cloudInstanceIdentity(it) {
  const cloud = it.cloud || {};
  return JSON.stringify([cloud.accountId || '', cloud.provider || '', cloud.region || '', cloud.instanceId || '']);
}

export function selectedCloudInstances(results, checks) {
  const instances = new Map(results.map((it) => [cloudInstanceIdentity(it), it]));
  return [...new Set([...checks].map((c) => c.dataset.instance))].map((key) => {
    const it = instances.get(key);
    if (!it) throw new Error('实例列表已变化，请重新拉取');
    return it;
  });
}

export function instancePayload(it, group) {
  return {
    name: it.name,
    host: it.host,
    port: it.port || 22,
    username: it.username || 'root',
    authType: 'password',
    group,
    tags: [providerLabel(it.cloud.provider), it.cloud.region],
    cloud: it.cloud,
  };
}

function assertCloudAccountPresent(it) {
  const accountId = it?.cloud?.accountId;
  if (!accountId) return;
  if (Array.isArray(state.cloudAccounts) && !state.cloudAccounts.some((a) => a.id === accountId)) {
    pruneDeletedAccountResults(accountId);
    throw new Error('关联的云账号已删除，请刷新云主机列表');
  }
}

export async function importInstance(it) {
  assertCloudAccountPresent(it);
  try {
    return await api('hosts:save', instancePayload(it, providerLabel(it.cloud.provider)));
  } catch (e) {
    if (it?.cloud?.accountId && /云账号已删除/.test(String(e?.message || ''))) {
      pruneDeletedAccountResults(it.cloud.accountId);
    }
    throw e;
  }
}

let cloudImporting = false;

function validateCloudImportList(checked) {
  const missingAccountIds = new Set();
  const hasAccounts = Array.isArray(state.cloudAccounts);
  const validIds = hasAccounts ? new Set(state.cloudAccounts.map((a) => a.id)) : null;
  for (let i = 0; i < checked.length; i += 1) {
    const it = checked[i];
    const accountId = it?.cloud?.accountId;
    if (accountId && validIds && !validIds.has(accountId)) {
      missingAccountIds.add(accountId);
    }
    if (!String(it?.host || '').trim()) {
      throw new Error(`第 ${i + 1} 台主机（${it?.name || '未命名'}）：主机地址不能为空`);
    }
  }
  if (missingAccountIds.size > 0) {
    for (const id of missingAccountIds) pruneDeletedAccountResults(id);
    throw new Error('关联的云账号已删除，请刷新云主机列表');
  }
}

const BULK_SAVE_UNSUPPORTED_ERROR = 'IPC 通道未授权: hosts:bulkSave';

export function isBulkSaveUnsupportedError(err) {
  return String(err?.message || '').trim() === BULK_SAVE_UNSUPPORTED_ERROR;
}

async function syncDeletedAccountsAfterImportError(msg) {
  if (!/云账号已删除/.test(msg)) return;
  await refreshCloudAccounts().catch(() => {});
}

async function refreshHostsAfterImport() {
  try {
    await refreshHosts();
    return true;
  } catch (e) {
    toast('刷新主机列表失败：' + (e?.message || '未知错误'), 'error');
    return false;
  }
}

async function importCloudInstancesSequentially(checked) {
  const saved = [];
  const failed = [];
  for (const it of checked) {
    try {
      const host = await importInstance(it);
      saved.push({ instance: it, host });
    } catch (e) {
      failed.push({ name: it?.name || it?.host || '未命名', reason: e?.message || '未知错误' });
    }
  }
  return { saved, failed };
}

export async function cloudImportSelected() {
  if (cloudImporting) return;
  const checks = document.querySelectorAll('#cloud-tbody .cloud-check:checked');
  if (!checks.length) return toast('请先勾选要导入的实例', 'error');
  const btn = $('#btn-cloud-import-selected');
  cloudImporting = true;
  if (btn) btn.disabled = true;
  try {
    let checked;
    try {
      checked = selectedCloudInstances(state.cloudResults, checks);
      validateCloudImportList(checked);
    } catch (e) {
      toast('导入失败：' + (e?.message || '未知错误'), 'error');
      return;
    }

    let savedCount = 0;
    let failed = [];
    if (checked.length === 1) {
      try {
        await importInstance(checked[0]);
        savedCount = 1;
      } catch (e) {
        toast('导入失败：' + (e?.message || '未知错误'), 'error');
        return;
      }
    } else {
      const payloads = checked.map((it) => instancePayload(it, providerLabel(it.cloud.provider)));
      try {
        await api('hosts:bulkSave', { hosts: payloads });
        savedCount = checked.length;
      } catch (e) {
        if (isBulkSaveUnsupportedError(e)) {
          const res = await importCloudInstancesSequentially(checked);
          savedCount = res.saved.length;
          failed = res.failed;
        } else {
          const msg = String(e?.message || '未知错误');
          await syncDeletedAccountsAfterImportError(msg);
          toast('导入失败：' + msg, 'error');
          return;
        }
      }
    }

    if (!failed.length) {
      closeModal('#modal-cloud');
      toast(`已导入 ${savedCount} 台主机，请编辑主机补全登录凭据`, 'success');
      await refreshHostsAfterImport();
    } else if (savedCount > 0) {
      toast(`部分导入完成：成功 ${savedCount} 台，失败 ${failed.length} 台（${failed[0].name}：${failed[0].reason}）`, 'error');
      await refreshHostsAfterImport();
    } else {
      toast('导入失败：' + failed[0].reason, 'error');
    }
  } finally {
    cloudImporting = false;
    if (btn) btn.disabled = false;
  }
}
