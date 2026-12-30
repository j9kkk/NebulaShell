// 入口:DOM 事件绑定(云表单/设置/AI 面板/上下文弹层/终端搜索/尺寸观察器)。
import { $, api, askPrompt, closeModal, setModalDismissHandler, state, toast } from '../core.js';
import { isLayoutResizing, scheduleAfterResize } from '../core/resize-gate.js';
import { closeAllOverlays } from '../overlay-manager.js';
import { refreshCommandStates } from '../commands.js';
import { bindWorkspaceResizeObserver, closeTermSearch, doTermSearch } from '../terminal.js';
import { addHostTag, clearHostPrivateKey, dismissHostModal, onHostSecretInput, removeHostTag, renderHosts, renderTagMenu, saveHostModal, setHostAuthMode, toggleAuthRows, toggleHostSecret, toggleJumpMenu, toggleProtocolRows, toggleTagMenu, updateSessionLogHint } from '../hosts.js';
import { bindHostLibrary } from '../host-library.js';
import { setupTransfer } from '../transfer.js';
import { bindRailCards } from '../rail-cards.js';
import { bindCloudCredentialPaste, closeCloudForm, cloudFetchAll, cloudImportSelected, editCloudAccount, onCloudSecretInput, saveCloudAccountFromForm, syncCloudFormLabels, toggleCloudSecretVisibility } from '../cloud.js';
import { addManualAiModel, aiSend, aiTestConnection, closeModelConfigModal, closeModelMenu, closeModelPicker, confirmModelPicker, delayCloseContextPopover, discardModelConfigDraft, fetchAiModels, fillPreset, filterModelPicker, hideAiChipWarn, movePickerSelection, onAiApiKeyInput, onAiEndpointChange, openContextPopover, openModelMenu, pickerSelectAll, scheduleAiContextIndicator, selectAiReasoningEffort, redactComposerDraft, redactTextViaIpc, runManualCompact, takePendingSecretSend, refreshSecretGuard, refreshThreadUi, renderModelSwitch, resetModelConfigModal, savedAiModelId, saveAiSettings, saveModelConfigModal, addEditingReasoningLevel, scheduleThreadPersist, stopAiGeneration, switchModel, syncReasoningThumb, threadBusy, activeAiThread, toggleAiApiKeyVisibility, toggleContextPopover, togglePickerFocus, updateAiContextIndicator } from '../ai.js';
import { bindAiCredentialPaste } from '../ai/settings-panel.js';
import { closeModeMenu, hideModeHelp, onModeMenuKeydown, onTargetMenuKeydown, revokeGrant, selectMode, showModeHelp, toggleModeMenu, toggleTargetMenu } from '../ai-agent-ui.js';
import { applyPathPickToComposer, bindComposerEvents, handleComposerKeydown, isComposerComposing } from '../ai-composer.js';
import { hostKeyOf, hostLabelOf } from '../../shared/ai-target-state.js';
import { isImeKeydown } from '../../shared/ime.js';
import { applyScopeSelection, getScopeMentionHosts, getTargetMenuData, redrawTargetMenu, refreshAgentHostBar, removeOutChipsFromComposer, resetExpandedFoldersForMenu, restoreOutChipsToScope, syncComposerScopeCheck, targetMenuHandlers } from '../ai-agent-run.js';
import { aiLinkSession } from '../ai-links.js';
import { addSnippet, bindSnippetSearch } from '../snippets.js';
import { bindTransferUi } from '../file-transfer.js';
import { bindSettings, dismissSettings, openSettings } from '../settings.js';
import { bindRightPanel } from '../right-panel.js';
import { bindBatchUi, bindHistoryPage, saveForwardRule } from '../tools.js';
import { openTermCtxMenu, bindFileDrop } from './context-menus.js';
import { copyDiagnosticsSnapshot } from './diagnostics.js';
import { setupWorkspaceCommands } from './command-registry.js';
import { bindHostSearch } from './host-search.js';

export function bindDomEvents() {
  $('#btn-cloud-add-account').addEventListener('click', () => editCloudAccount(null));
  $('#cloud-form-vendor').addEventListener('change', syncCloudFormLabels);
  $('#btn-cloud-form-save').addEventListener('click', saveCloudAccountFromForm);
  $('#btn-cloud-form-cancel').addEventListener('click', closeCloudForm);
  $('#btn-reveal-cloud-secret')?.addEventListener('click', toggleCloudSecretVisibility);
  $('#cloud-form-secret')?.addEventListener('input', onCloudSecretInput);
  bindCloudCredentialPaste();
  // 密钥帮助里的跳转链接:仅白名单控制台域名(后端 regex_lite 二次校验)
  $('#cloud-form-help').addEventListener('click', (e) => {
    const link = e.target.closest('.help-link');
    if (!link) return;
    api('app:openExternal', { url: link.dataset.url }).catch((err) =>
      toast('无法打开链接：' + err.message, 'error'),
    );
  });
  // 表单内回车 = 保存(密钥输入框不再走 askPrompt 链路)
  $('#cloud-account-form').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
      e.preventDefault();
      saveCloudAccountFromForm();
    }
  });

  // 主机搜索防抖:连续快速输入合并为一次 renderHosts;清空/回车立即刷新。
  const hostSearch = bindHostSearch();
  // 清空钮:命令历史/常用命令同款 .search-clear-btn。清空后焦点留在输入框,
  // 便于继续输入(而不是跳到别处)。
  $('#host-search-clear').addEventListener('click', () => {
    const inp = $('#host-search');
    inp.value = '';
    if (hostSearch) hostSearch.flush(); else renderHosts();
    inp.focus();
  });
  bindRailCards();
  $('#host-auth').addEventListener('change', toggleAuthRows);

  // 协议卡片(#4 起唯一入口):点击与键盘交互在 hosts.js 的 bindHostModalExtras();
  // 隐藏 select 的 change 只兜底联动端口/用户名默认值与表单行显隐
  $('#host-protocol').addEventListener('change', toggleProtocolRows);

  // 认证方式滑块:点击分段项切换 + 键盘左右箭头支持
  $('#host-auth-slider')?.addEventListener('click', (e) => {
    const item = e.target.closest('.segmented-item');
    if (item && item.dataset.value) {
      setHostAuthMode(item.dataset.value);
    }
  });
  $('#host-auth-slider')?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      setHostAuthMode('password');
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      setHostAuthMode('key');
    }
  });

  // 标签交互:点击容器聚焦输入框并展开候选菜单
  $('#host-tags-container')?.addEventListener('click', (e) => {
    if (!e.target.closest('.tag-chip')) {
      $('#host-tag-input')?.focus();
      toggleTagMenu(true);
    }
  });
  $('#host-tag-input')?.addEventListener('input', () => {
    toggleTagMenu(true);
  });
  $('#host-tag-input')?.addEventListener('focus', () => {
    toggleTagMenu(true);
  });
  $('#host-tag-input')?.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ',' || e.key === '，') && !e.isComposing) {
      e.preventDefault();
      const val = $('#host-tag-input').value.trim().replace(/^[，,]+|[，,]+$/g, '');
      if (val) {
        addHostTag(val);
        $('#host-tag-input').value = '';
        renderTagMenu('');
      }
    } else if (e.key === 'Backspace' && $('#host-tag-input').value === '') {
      const chips = $('#host-tags-list')?.querySelectorAll('.tag-chip');
      if (chips && chips.length > 0) {
        const lastTag = chips[chips.length - 1].dataset.tag;
        if (lastTag) removeHostTag(lastTag);
      }
    }
  });

  $('#btn-host-save').addEventListener('click', saveHostModal);
  $('#btn-host-cancel').addEventListener('click', () => closeModal('#modal-host'));
  setModalDismissHandler('#modal-host', dismissHostModal);
  $('#btn-reveal-host-password')?.addEventListener('click', () => toggleHostSecret('password'));
  $('#host-password')?.addEventListener('input', () => onHostSecretInput('password'));
  $('#btn-reveal-host-passphrase')?.addEventListener('click', () => toggleHostSecret('passphrase'));
  $('#host-passphrase')?.addEventListener('input', () => onHostSecretInput('passphrase'));
  $('#btn-clear-key')?.addEventListener('click', clearHostPrivateKey);

  $('#btn-host-add-jump')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleJumpMenu();
  });
  $('#host-jump-chips')?.addEventListener('click', (e) => {
    if (!e.target.closest('.jump-chip')) {
      e.stopPropagation();
      toggleJumpMenu();
    }
  });

  $('#host-sessionlog')?.addEventListener('change', updateSessionLogHint);

  $('#btn-pick-key').addEventListener('click', async () => {
    try {
      const r = await api('dialog:pickKey');
      if (r) {
        state.pickedKey = r;
        $('#key-path').textContent = r.path;
        $('#btn-clear-key')?.classList.remove('hidden');
      }
    } catch (e) {
      toast('读取私钥失败：' + e.message, 'error');
    }
  });

  $('#btn-cloud-fetch').addEventListener('click', cloudFetchAll);
  $('#btn-cloud-import-selected').addEventListener('click', cloudImportSelected);
  $('#btn-cloud-close').addEventListener('click', () => closeModal('#modal-cloud'));
  const jumpToCloudSettings = () => {
    closeModal('#modal-cloud');
    openSettings('cloud');
  };
  $('#btn-cloud-manage-accounts')?.addEventListener('click', jumpToCloudSettings);
  $('#btn-cloud-guide-config')?.addEventListener('click', jumpToCloudSettings);

  bindRightPanel();
  bindHistoryPage();
  bindSettings();
  $('#btn-ai-cancel').addEventListener('click', dismissSettings);
  // 设置窗口任何方式关闭(Esc、遮罩、各分区的取消/保存)都走统一出口:回滚主题预览+丢弃 AI 分区草稿
  setModalDismissHandler('#modal-settings', dismissSettings);
  setModalDismissHandler('#modal-model-picker', closeModelPicker);
  $('#ai-baseurl').addEventListener('input', onAiEndpointChange);
  $('#ai-protocol').addEventListener('change', onAiEndpointChange);
  $('#ai-model-inline').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); addManualAiModel(); } });
  // 点列表框空白处(chip 之间/空态提示)把焦点交给输入框,让整个框看起来可输入
  $('#ai-model-chips').addEventListener('click', (event) => {
    if (!event.target.closest('.model-chip, .model-chips-input')) $('#ai-model-inline').focus();
  });
  $('#btn-ai-save').addEventListener('click', saveAiSettings);
  $('#btn-reveal-ai-apikey')?.addEventListener('click', toggleAiApiKeyVisibility);
  $('#ai-apikey')?.addEventListener('input', onAiApiKeyInput);
  bindAiCredentialPaste();
  $('#btn-ai-test').addEventListener('click', aiTestConnection);
  $('#ai-provider').addEventListener('change', () => fillPreset($('#ai-provider').value));
  $('#btn-ai-fetch-models').addEventListener('click', fetchAiModels);
  $('#btn-model-picker-ok').addEventListener('click', confirmModelPicker);
  $('#btn-model-picker-cancel').addEventListener('click', closeModelPicker);
  $('#btn-model-picker-all').addEventListener('click', () => pickerSelectAll(true));
  $('#btn-model-picker-none').addEventListener('click', () => pickerSelectAll(false));
  $('#model-picker-search').addEventListener('input', (e) => filterModelPicker(e.target.value));
  $('#model-picker-search').addEventListener('keydown', (e) => {
    if (isImeKeydown(e)) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); movePickerSelection(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); movePickerSelection(-1); }
    // 空格切换勾选:多选列表的常规操作,不能像单选那样回车即关闭
    else if (e.key === ' ') { e.preventDefault(); togglePickerFocus(); }
    else if (e.key === 'Enter') { e.preventDefault(); confirmModelPicker(); }
  });

  // 编辑模型能力配置弹窗
  $('#btn-model-config-cancel')?.addEventListener('click', closeModelConfigModal);
  // Esc / 点遮罩 / X 也走 closeModal:统一在 dismiss 闸门里丢弃未保存的显示名草稿
  setModalDismissHandler('#modal-model-config', () => { discardModelConfigDraft(); return true; });
  $('#btn-model-config-save')?.addEventListener('click', saveModelConfigModal);
  $('#btn-model-config-reset')?.addEventListener('click', resetModelConfigModal);
  $('#btn-cfg-add-level')?.addEventListener('click', () => addEditingReasoningLevel());
  $('#cfg-reasoning-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addEditingReasoningLevel(); }
  });
  // 模型选择:触发钮开菜单,菜单项切换,「管理模型」进 AI 设置;
  // 面板外点击/Esc/窗口缩放 关闭。菜单定位 fixed,不随面板滚动。
  $('#ai-model-trigger').addEventListener('click', () => {
    // 0 模型:无可切换项,点击语义变为"去配置"——直达 AI 设置分区
    // (分支放这里:openSettings 在 settings.js,ai.js 反向导入会成环)
    if (!savedAiModelId() && $('#ai-model-menu').classList.contains('hidden')) {
      closeAllOverlays({ kinds: ['popover'], reason: 'open-settings' });
      openSettings('ai');
      return;
    }
    const menu = $('#ai-model-menu');
    if (menu.classList.contains('hidden')) openModelMenu();
    else closeModelMenu();
  });
  $('#ai-model-menu-list').addEventListener('click', (e) => {
    const item = e.target.closest('.ai-model-menu-item');
    if (!item) return;
    closeModelMenu();
    switchModel(item.dataset.model).then(renderModelSwitch).catch(() => {});
  });
  $('#ai-reasoning-slider')?.addEventListener('input', (e) => {
    const current = savedAiModelId() || '';
    const models = state.aiSelected || [];
    const active = models.find((m) => m.id === current);
    const levels = active?.reasoning?.levels || [];
    const val = Number(e.target.value);
    if (levels[val]) {
      const th = activeAiThread();
      if (th) th.reasoningEffort = levels[val];
      // 显示面(当前值 / aria-valuetext / 刻度 aria-current / 滑块行程 / 徽标)
      // 统一在 ai.js 里更新:档位名要按模型级 labels 解析,分散写就会漏掉某处。
      selectAiReasoningEffort(levels[val]);
      return;
    }
    // 档位表还没同步(极端竞态)时至少把可视滑块跟上,别让拇指原地不动
    syncReasoningThumb(val, { animate: true });
  });
  // 只有"按下后确实移动了"才算拖拽:单击轨道/按下不动时保持过渡,值一步跨到
  // 目标档位是平滑滑过去的。pointerdown 就加 .dragging 会让单击也瞬移。
  const reasoningWrap = $('#ai-reasoning-slider-wrap');
  const reasoningSlider = $('#ai-reasoning-slider');
  let reasoningDown = null;
  reasoningSlider?.addEventListener('pointerdown', (e) => {
    reasoningDown = { x: e.clientX, y: e.clientY };
  });
  reasoningSlider?.addEventListener('pointermove', (e) => {
    if (!reasoningDown || reasoningWrap?.classList.contains('dragging')) return;
    if (Math.abs(e.clientX - reasoningDown.x) >= 3 || Math.abs(e.clientY - reasoningDown.y) >= 3) {
      reasoningWrap?.classList.add('dragging');
    }
  });
  const endReasoningDrag = () => { reasoningDown = null; reasoningWrap?.classList.remove('dragging'); };
  window.addEventListener('pointerup', endReasoningDrag);
  window.addEventListener('pointercancel', endReasoningDrag);
  $('#ai-model-reasoning')?.addEventListener('click', (e) => {
    e.stopPropagation();
  });
  $('#ai-model-manage').addEventListener('click', () => { closeModelMenu(); openSettings('ai'); });

  // 会话主机范围选择器: 输入框左下角触发钮开合菜单
  $('#ai-scope-trigger')?.addEventListener('click', () => {
    const menu = $('#ai-scope-menu');
    if (menu?.classList.contains('hidden')) {
      resetExpandedFoldersForMenu();
    }
    const data = getTargetMenuData();
    toggleTargetMenu(data, targetMenuHandlers());
  });
  $('#ai-scope-menu-list')?.addEventListener('keydown', onTargetMenuKeydown);
  $('#ai-scope-menu')?.addEventListener('click', (e) => e.stopPropagation());

  // 执行模式选择器:触发钮开菜单(绑定单点在这里,updateModePicker 不再设 onclick,
  // 否则双绑定一次点击开又关);菜单项切换模式,切 auto 的确认在 ai-agent-run.js;
  // 「?」悬停/聚焦立即展开帮助浮层(原生 title 要停约 1 秒),移进浮层保持展开;
  // 点击不外抛以免关掉菜单。
  $('#ai-mode-trigger').addEventListener('click', () => {
    // 打开前按当前绑定重算一次，头部「主机 · 名称」不依赖上一次状态事件是否到达。
    refreshAgentHostBar();
    toggleModeMenu();
  });
  $('#ai-mode-menu-list').addEventListener('click', (e) => {
    const item = e.target.closest('.ai-mode-menu-item');
    if (!item || item.disabled) return;
    closeModeMenu();
    selectMode(item.dataset.mode);
  });
  $('#ai-mode-menu-list').addEventListener('keydown', onModeMenuKeydown);
  const modeHelp = $('#ai-mode-help');
  modeHelp.addEventListener('click', (e) => { e.stopPropagation(); showModeHelp(); });
  modeHelp.addEventListener('mouseenter', showModeHelp);
  modeHelp.addEventListener('focus', showModeHelp);
  modeHelp.addEventListener('mouseleave', () => hideModeHelp({ delay: 150 }));
  modeHelp.addEventListener('blur', () => hideModeHelp());
  $('#ai-mode-help-pop').addEventListener('mouseenter', showModeHelp);
  $('#ai-mode-help-pop').addEventListener('mouseleave', () => hideModeHelp({ delay: 150 }));
  // 撤销会话授权：菜单保持打开，便于连续撤销多项（撤销会重绘列表，被点的按钮
  // 随即脱离文档，不拦冒泡的话 document 的「点外部关菜单」会误判为点在外面）。
  $('#ai-mode-grants').addEventListener('click', (e) => {
    e.stopPropagation();
    const revoke = e.target.closest('[data-revoke]');
    if (revoke) revokeGrant(Number(revoke.dataset.revoke));
  });
  // 「诊断报错」按钮已移除:入口迁移至终端右键菜单(openTermCtxMenu)。

  setupWorkspaceCommands();
  $('#btn-fw-save').addEventListener('click', saveForwardRule);
  $('#btn-fw-close').addEventListener('click', () => closeModal('#modal-forward'));
  bindBatchUi();
  bindHostLibrary();
  setupTransfer();

  // 文件分屏:窗格内交互(导航/路径/新建/重命名/权限/上传/右键菜单)
  // 全部在 sftp.js buildFilePane 里按窗格闭包绑定;这里只接拖拽上传与任务中心。
  bindFileDrop();

  // 任务中心:事件接入 + 内部拖拽 + 状态栏入口
  bindTransferUi();

  // 上下文窗口指示器交互
  const ctxTrigger = $('#ai-context-trigger');
  const ctxPopover = $('#ai-context-popover');
  ctxTrigger?.addEventListener('mouseenter', () => openContextPopover());
  ctxTrigger?.addEventListener('mouseleave', () => delayCloseContextPopover(200));
  ctxTrigger?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleContextPopover();
  });
  ctxPopover?.addEventListener('mouseenter', () => openContextPopover());
  ctxPopover?.addEventListener('mouseleave', () => delayCloseContextPopover(200));
  // 浮层底部的「立即压缩较早对话」旧入口已下线:压缩走 `/compact` 斜杠指令
  // (浮层选中即执行,或在输入框直接输入 /compact),这里不再挂任何按钮监听。

  // 发送/停止同钮:空闲时发送,流式期间点击中止当前生成。
  $('#ai-send').addEventListener('click', () => (state.aiReq || threadBusy(activeAiThread()) ? stopAiGeneration() : aiSend()));
  bindComposerEvents($('#ai-input'), {
    onInput: () => {
      // 凭据警示条要先复核（用户可能已删掉密钥），再走范围检查。
      refreshSecretGuard();
      syncComposerScopeCheck();
      // 150ms 防抖:连续击键只为最后一帧估算 Token,避免每次按键都重算上下文。
      scheduleAiContextIndicator();
    },
    getScopeHosts: () => getScopeMentionHosts(),
    onOpenScope: () => $('#ai-scope-trigger')?.click(),
    // 动作型斜杠指令:选中即执行(清掉 `/...` 片段),不往输入框填模板。
    onSlashAction: (cmd) => {
      if (cmd?.id === 'compact') runManualCompact();
    },
    // D2-1 入口 3：`@主机:/路径` 二段补全。`@主机` 后敲 `:` 即自动吞空格并拉 sftp:list。
    getHostByLabel: (label) => {
      const key = String(label || '').trim();
      if (!key) return null;
      return (state.hosts || []).find((h) => hostLabelOf(h) === key || h.name === key
        || hostKeyOf(h) === key || h.host === key) || null;
    },
    loadPathRows: async (host, dir) => {
      const key = hostKeyOf(host);
      // 路径补全要走 AI 自己的连接：AI 通道是独立的 ailink- 会话，用户没开终端也连着；
      // 只看 state.sessions 会出现「AI 已连上但补全打不开」。
      const link = aiLinkSession(key);
      if (!link?.sessionId) return null; // 未连接：不开补全，手打路径仍会在发送前走守卫
      const res = await api('sftp:list', { sessionId: link.sessionId, path: dir || '/' });
      if (!res || !Array.isArray(res.entries)) return null;
      const base = String(res.path || dir || '/');
      const items = res.entries.filter((e) => e && e.name && e.name !== '.' && e.name !== '..');
      const paths = items.map((e) => (base === '/' ? '' : base.replace(/\/+$/, '')) + '/' + e.name);
      let policies = [];
      try {
        const guard = await api('ai:guard-path', { paths });
        policies = Array.isArray(guard?.policies) ? guard.policies : [];
      } catch { policies = []; }
      const scope = activeAiThread()?.scope || [];
      return {
        dir: base,
        inScope: scope.includes(key),
        entries: items.map((e, i) => ({
          name: e.name,
          dir: !!e.dir,
          size: e.size ?? null,
          path: paths[i],
          policy: policies[i] || 'allow',
        })),
      };
    },
    pickPathEntry: (entry, ctx) => {
      if (!entry) return;
      // Deny 档（私钥 / shadow / 凭据目录）硬拦截：绝不插进草稿。
      if (entry.policy === 'deny') {
        toast(`「${entry.path}」属于禁止引用的敏感路径`, 'error');
        return;
      }
      const host = ctx?.host || null;
      applyPathPickToComposer(entry, ctx?.hit, $('#ai-input'), {
        hostKey: host ? hostKeyOf(host) : '',
        hostName: host ? (hostLabelOf(host) || host.name || '') : '',
      });
    },
    // 越界主机不静默扩 scope：由浮层底部的显式扩权行触发这里。
    // 扩权走与范围选择器完全相同的 applyScopeSelection（linkHosts + 授权复位 +
    // 禁止 AI 主机拦截 + 落盘），并在这里再拦一次 aiAccess === 'deny' 的主机。
    addScopeForHost: async (host) => {
      const th = activeAiThread();
      const key = host ? hostKeyOf(host) : '';
      if (!th || !key) return false;
      if (host.aiAccess === 'deny') {
        toast(`${hostLabelOf(host) || host.name || key} 已禁止 AI 访问，无法加入范围`, 'warn');
        return false;
      }
      const cur = Array.isArray(th.scope) ? [...th.scope] : [];
      if (cur.includes(key)) return true;
      await applyScopeSelection(th, [...cur, key]);
      if (!Array.isArray(th.scope) || !th.scope.includes(key)) return false;
      th.hostId = th.hostId || key;
      th.hostName = th.hostName || (hostLabelOf(host) || host.name || null);
      scheduleThreadPersist?.(th);
      refreshThreadUi();
      refreshAgentHostBar();
      redrawTargetMenu();
      syncComposerScopeCheck();
      toast(`已把「${hostLabelOf(host) || host.name || key}」加入本会话范围`, 'success');
      return true;
    },
  });
  $('#ai-chip-warn-restore')?.addEventListener('click', () => restoreOutChipsToScope());
  $('#ai-chip-warn-remove')?.addEventListener('click', () => removeOutChipsFromComposer());
  // D2-3 凭据守卫二选一：自动脱敏后发送（推荐）/ 仍按原文发送。
  // 诊断这类非草稿文本会暂存待发内容（takePendingSecretSend），优先按它发送。
  $('#ai-chip-warn-redact')?.addEventListener('click', async () => {
    const pending = takePendingSecretSend();
    hideAiChipWarn();
    if (pending) {
      const r = await redactTextViaIpc(pending.text);
      if (r.count > 0) toast(`已脱敏 ${r.count} 处凭据后发送`, 'info');
      aiSend(r.text, pending.mode, { ...(pending.opts || {}), secretAck: true });
      return;
    }
    const n = await redactComposerDraft();
    if (n > 0) toast(`已脱敏 ${n} 处凭据后发送`, 'info');
    aiSend(null, undefined, { secretAck: true });
  });
  $('#ai-chip-warn-raw')?.addEventListener('click', () => {
    const pending = takePendingSecretSend();
    hideAiChipWarn();
    if (pending) {
      aiSend(pending.text, pending.mode, { ...(pending.opts || {}), secretAck: true });
      return;
    }
    aiSend(null, undefined, { secretAck: true });
  });
  $('#ai-input').addEventListener('keydown', (e) => {
    if (e.isComposing || isComposerComposing()) return;
    if (handleComposerKeydown(e, $('#ai-input'))) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      aiSend();
    }
  });

  // 片段 / 指纹 / 关于
  $('#btn-snippet-add').addEventListener('click', addSnippet);
  $('#snippet-cmd').addEventListener('keydown', (e) => { if (e.key === 'Enter') addSnippet(); });
  // 常用命令过滤:输入即过滤(名称/命令模糊匹配,输入防抖);✕ 一键清空过滤词并还焦点
  bindSnippetSearch();
  $('#btn-fp-close').addEventListener('click', () => closeModal('#modal-fp'));
  $('#btn-about-diagnostics')?.addEventListener('click', () => { void copyDiagnosticsSnapshot(); });
  $('#btn-about-close').addEventListener('click', () => closeModal('#modal-about'));
  $('#btn-snippet-close')?.addEventListener('click', () => closeModal('#modal-snippets'));

  // 终端搜索
  $('#term-search-next').addEventListener('click', () => doTermSearch(false));
  $('#term-search-prev').addEventListener('click', () => doTermSearch(true));
  $('#term-search-close').addEventListener('click', closeTermSearch);
  $('#term-search-input').addEventListener('keydown', (e) => {
    if (isImeKeydown(e)) return;
    if (e.key === 'Enter') { e.preventDefault(); doTermSearch(e.shiftKey); }
    if (e.key === 'Escape') { e.preventDefault(); closeTermSearch(); }
  });

  // Workspace scheduling coalesces frames and ignores unchanged geometry; observing
  // the fixed outer stack (not its rendered children) avoids layout feedback loops.
  // 分屏容量按 #layout-root 的尺寸折算:尺寸变了,分屏 / 新增文件分屏的可用状态也要跟着变
  let commandRefresh = null;
  let effortBadgeTimer = null;
  // 单一 observer 同时看 #term-stack / #layout-root,回调只调度一次 rAF 合帧
  // (布局 + fit + 防抖 resize 同步),不再在回调里同步 fit 一次造成双份开销。
  bindWorkspaceResizeObserver(() => {
    clearTimeout(commandRefresh);
    commandRefresh = setTimeout(refreshCommandStates, 100);
  });

  // AI 面板宽度变化时重算"模型名是否被截断",它决定档位标签能否显示
  // (面板可被拖拽调宽,固定断点猜不准)
  const aiPanelRo = new ResizeObserver(() => {
    if (isLayoutResizing()) {
      clearTimeout(effortBadgeTimer);
      effortBadgeTimer = null;
      scheduleAfterResize(renderModelSwitch);
      return;
    }
    // 拖拽时每帧都触发,节流到停顿后判定,避免每帧强制同步布局
    clearTimeout(effortBadgeTimer);
    effortBadgeTimer = setTimeout(renderModelSwitch, 120);
  });
  aiPanelRo.observe($('#ai-panel'));
}

