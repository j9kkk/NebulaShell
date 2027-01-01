// 主机模块薄门面:对外导出与拆分前 hosts.js 逐名一致,实现分布在 hosts/ 子模块。
// 依赖方向(单向):prefs -> refresh / status / modal-state -> modal-errors / modal-badges
//   -> modal-form -> modal-save -> modal;sidebar 依赖 prefs / status / modal / refresh。
export { DEFAULT_GROUP, escapeHtml, groupOf, hostAddressLabel } from '../shared/host-util.js';
export { STAR_NOTE, uiPrefs, sortGroupsByPref, saveUiPrefs, isCloudGroup, filterHosts } from './hosts/prefs.js';
export { refreshHosts } from './hosts/refresh.js';
export {
  regionLabel, bindHostAiAction, bindHostGroupStrip, renderHosts, syncHostIndicator, renderWelcomeLaunchpad,
} from './hosts/sidebar.js';
export { renderRailStatus, isActiveHost } from './hosts/status.js';
export { MASKED_SECRET, secretMask, syncProtocolCards, toggleProtocolRows,
  setHostProtocol, setVncAuthMode, syncAuthSliderUI, setHostAuthMode, toggleAuthRows,
  getAllHostTags, renderHostTagChips, addHostTag, removeHostTag, renderTagMenu, toggleTagMenu,
  updateSessionLogHint, toggleHostSecret, onHostSecretInput, clearHostPrivateKey,
  invalidateHostSecretReveal, resetHostModalSecrets, dismissHostModal,
  renderJumpChips, toggleJumpMenu,
} from './hosts/modal-form.js';
export { HOST_PROTOCOLS, normalizeProtocol } from './hosts/protocols.js';
export { openHostModal, bindHostModalExtras } from './hosts/modal.js';
export { syncHostAccordionBadges } from './hosts/modal-badges.js';
export {
  VNC_ARD_MAX_BYTES, utf8ByteLength, vncArdCredentialErrors, clearHostFormErrors, showHostFormErrors,
} from './hosts/modal-errors.js';
export { collectVncPayload, saveHostModal } from './hosts/modal-save.js';
export { openFingerprints } from './hosts/fingerprints.js';
