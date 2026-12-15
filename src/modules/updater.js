// 自动升级前端:#modal-about 的 9 态渲染、IPC 链路(检查/下载/重启/忽略)、
// 启动静默检查与「错过提示」徽标。
//
// 契约与后端 src-tauri 的 updater.rs 1:1 锁定(改动两边必须同时改):
//   updater:status   → 状态快照
//   updater:check    { silent, proxy } → 状态快照
//   updater:download { force } → { blocked, sessions, transfers } | { blocked:false, state:'ready', version }
//   updater:restart  { force } → { blocked, sessions, transfers } | 重启
//   updater:skip     { version } → { skippedVersion }
//   事件 updater:progress → { phase, downloaded, total, percent, bytesPerSec, version }
//
// 唯一事实源是后端返回的 status:这里不做版本比较,也不自己判断能否热更,
// 只把 (state × hotUpdateSupported × installer) 路由成 9 个界面帧。
// 拦截判定同理:活跃会话/传输只认后端 should_block_close 的返回值,
// 前端只在 sessions < 0(后端读锁失败)时回退到本地已连接会话数。
import { $, api, askConfirm, closeModal, openExternalLink, state, toast } from './core.js';
import { refreshCommandStates } from './commands.js';
import { icon } from '../shared/icons.js';

export const RELEASE_PAGE = 'https://github.com/j9kkk/NebulaShell/releases/latest';

/// 安装包形态 → 界面上的包类型标签(未知一律中性文案,不猜)。
const INSTALLER_LABEL = {
  'windows-nsis': 'Windows NSIS',
  'linux-appimage': 'AppImage',
  'linux-pkg': '系统安装包',
  'macos-app': 'macOS 安装包',
  unknown: '安装包',
};

/// 关于弹窗底部操作栏的完整按钮集合(顺序即 DOM 顺序):
/// 左侧次要动作 → .spacer → 关闭 → 右侧主动作。
/// #btn-about-close 永远排在所有主动作之前,且永不带 .primary(见 overlay-system 门禁)。
const ALL_BUTTONS = [
  'btn-about-check', 'btn-about-skip', 'btn-about-download-page-sec',
  'btn-about-later', 'btn-about-close', 'btn-about-update',
  'btn-about-restart', 'btn-about-download-page', 'btn-about-retry',
];

const EMPTY_STATUS = {
  enabled: false,
  platform: null,
  installer: 'unknown',
  hotUpdateSupported: false,
  currentVersion: null,
  releaseDate: null,
  releaseUrl: RELEASE_PAGE,
  state: 'idle',
  update: null,
  skippedVersion: null,
  lastCheckedAt: null,
  error: null,
};

let status = { ...EMPTY_STATUS };
let progress = null;
let loaded = false;       // updater:status 是否已取到(避免每次开窗都打 IPC)
let checking = null;      // 进行中的检查(防重入)
let busy = false;         // 下载/重启链路进行中(防重复点击)
let pendingBadge = false; // 错过 toast 的「有新版本」徽标
let aboutOpener = null;   // entry.js 注入:toast 的「查看更新」走完整 openAbout(带版本号)

/// 由 entry.js 在 boot 时注入,避免 updater ↔ entry 的模块环。
export function setAboutOpener(fn) { aboutOpener = typeof fn === 'function' ? fn : null; }

export function normalizeStatus(data) {
  const base = { ...EMPTY_STATUS, ...(data && typeof data === 'object' ? data : {}) };
  base.update = base.update && typeof base.update === 'object'
    ? { version: '', notes: '', pubDate: null, releaseUrl: '', ...base.update }
    : null;
  base.error = base.error && typeof base.error === 'object'
    ? { summary: '', detail: '', ...base.error }
    : null;
  if (!INSTALLER_LABEL[base.installer]) base.installer = 'unknown';
  return base;
}

export function currentStatus() { return status; }

/// 菜单动态文案与提示点共用这一条判定:有「未忽略的可用新版本」才算有新版本。
export function hasAvailableUpdate() {
  if (pendingBadge) return true;
  if (!['available', 'downloading', 'ready'].includes(status.state)) return false;
  const version = status.update?.version;
  return !version || version !== status.skippedVersion;
}

/* ------------------------------------------------------------------ 视图模型 */

const clampPercent = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
};

/// 字节数 → 人读文案(只用于遥测行,不做精度承诺)。
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(unit === 0 || value >= 100 ? 0 : 1)} ${units[unit]}`;
}

const formatRate = (bytesPerSec) => (Number(bytesPerSec) > 0 ? `${formatBytes(bytesPerSec)}/s` : '');

/// 任意日期串(ISO 8601 / 纯日期) → `YYYY-MM-DD`;解析不出返回空串。
export function isoDateOf(value) {
  const match = String(value ?? '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : '';
}

/// 版本号展示的唯一格式:`v{version} · {YYYY-MM-DD}`,没有日期时回退 `v{version}`。
export function versionLabel(version, releaseDate) {
  const clean = String(version ?? '').trim().replace(/^v/i, '');
  if (!clean) return '';
  const date = isoDateOf(releaseDate);
  return date ? `v${clean} · ${date}` : `v${clean}`;
}

/// 后端状态快照 → 9 态视图模型。纯函数:单元测试直接断言这一份。
export function aboutViewOf(snapshot = status, prog = progress) {
  const s = normalizeStatus(snapshot);
  const p = prog && typeof prog === 'object' ? prog : {};
  const version = s.update?.version || p.version || '';
  const pkg = INSTALLER_LABEL[s.installer] || INSTALLER_LABEL.unknown;
  const button = (id, text, extra = {}) => ({ id, text, visible: true, disabled: false, busy: false, ...extra });
  const view = {
    pill: { text: '', tone: '', busy: false },
    box: { visible: false, icon: '', iconTone: '', title: '', titleDanger: false, meta: '', note: '' },
    progress: { visible: false, percent: 0, left: '', right: '' },
    details: { visible: false, label: '更新说明', notes: false, text: '', raw: '' },
    buttons: [],
  };
  const withNotes = () => { view.details = { ...view.details, visible: true, notes: true, text: s.update?.notes || '' }; };

  switch (s.state) {
    case 'checking':
      // 帧 2:检查中,禁用触发钮防重入(关闭不中断后台检查)
      view.pill = { text: '正在检查更新…', tone: 'is-busy', busy: true };
      view.buttons = [button('btn-about-check', '正在检查…', { disabled: true, busy: true }), button('btn-about-close', '关闭')];
      break;

    case 'available': {
      const hot = !!s.hotUpdateSupported;
      const published = isoDateOf(s.update?.pubDate);
      const title = published ? `发现新版本 v${version} · ${published}` : `发现新版本 v${version}`;
      view.pill = { text: `v${version} 可更新`, tone: 'is-accent' };
      view.box = { ...view.box, visible: true, icon: 'arrowUpCircle', title, meta: pkg };
      if (!hot) {
        // 帧 7:非热更包(.deb/.rpm、首发保守 macOS)只给下载页,绝不白下大包
        view.pill = { text: `v${version} 可用`, tone: 'is-accent' };
        view.box = { ...view.box, icon: 'info', note: '当前安装包不支持应用内自动更新' };
        withNotes();
        view.buttons = [button('btn-about-close', '关闭'), button('btn-about-download-page', '前往下载页', { primary: true })];
      } else if (s.installer === 'windows-nsis') {
        // 帧 4:Windows NSIS 装完即退出,主按钮先过 updater:download 的 blocked 判定
        view.box = { ...view.box, note: 'Windows 安装程序启动前将退出应用（不可取消）' };
        withNotes();
        view.buttons = [
          button('btn-about-skip', '忽略此版本'),
          button('btn-about-close', '关闭'),
          button('btn-about-update', '下载并安装（完成后将退出）', { primary: true }),
        ];
      } else {
        // 帧 3:Linux AppImage(及后续开放的 macOS)下载后就绪待重启
        withNotes();
        view.buttons = [
          button('btn-about-skip', '忽略此版本'),
          button('btn-about-close', '关闭'),
          button('btn-about-update', '下载并更新', { primary: true }),
        ];
      }
      break;
    }

    case 'downloading': {
      // 帧 5:3px 进度条 + 等宽遥测(百分比/大小/速率),数字不抖动
      const percent = clampPercent(p.percent);
      const total = Number(p.total) || 0;
      view.pill = { text: `下载中 ${percent}%`, tone: 'is-busy' };
      view.box = {
        ...view.box, visible: true, icon: 'download', title: `正在下载 v${version}`, meta: pkg,
        // NSIS 装完即退出:下载阶段就把「之后会自动退出」讲清楚(SPEC §2.2 帧 5)
        note: s.installer === 'windows-nsis' ? '下载完成后将自动启动安装程序并退出' : '',
      };
      view.progress = {
        visible: true,
        percent,
        left: total > 0 ? `${percent}% · ${formatBytes(p.downloaded)} / ${formatBytes(total)}` : `${percent}%`,
        right: formatRate(p.bytesPerSec),
      };
      view.buttons = [button('btn-about-close', '关闭'), button('btn-about-update', '下载中…', { primary: true, disabled: true, busy: true })];
      break;
    }

    case 'ready':
      // 帧 6a:热更包已就绪,「稍后」保留已下载版本
      view.pill = { text: `v${version} 已就绪`, tone: 'is-ok' };
      view.box = {
        ...view.box, visible: true, icon: 'checkCircle', iconTone: 'is-ok',
        title: `v${version} 已下载就绪，重启后生效`, meta: pkg,
        note: '点「稍后」将保留已下载版本，下次启动时自动应用。',
      };
      view.buttons = [button('btn-about-later', '稍后'), button('btn-about-restart', '立即重启更新', { primary: true })];
      break;

    case 'installing':
      // 帧 6b:安装程序接管,应用正在退出 —— 严禁出现「稍后 / 立即重启」
      view.pill = { text: '安装退出中…', tone: 'is-busy' };
      view.box = {
        ...view.box, visible: true, icon: 'spinner',
        title: '正在启动安装程序并退出…', meta: pkg,
        note: '安装程序已校验完成，应用正在退出以便完成文件替换。',
      };
      view.buttons = [button('btn-about-close', '关闭', { disabled: true, busy: true })];
      break;

    case 'error':
      // 帧 9:危险色摘要 + 可折叠原始详情 + 手工兜底下载页 + 重试
      view.pill = { text: '更新失败', tone: 'is-danger' };
      view.box = {
        ...view.box, visible: true, icon: 'xCircle', iconTone: 'is-danger',
        title: s.error?.summary || '更新失败', titleDanger: true, meta: '',
      };
      view.details = { ...view.details, visible: true, label: '错误详情', notes: false, raw: s.error?.detail || '' };
      view.buttons = [
        button('btn-about-download-page-sec', '前往下载页'),
        button('btn-about-close', '关闭'),
        button('btn-about-retry', '重试', { primary: true }),
      ];
      break;

    case 'disabled':
      // 帧 8:本地/开发构建没有签名公钥 —— 中性灰字,禁止红色错误态与重试钮
      view.pill = { text: '未启用自动更新', tone: '' };
      view.box = {
        ...view.box, visible: true, icon: 'info', iconTone: 'is-muted',
        title: '当前构建未启用自动更新', meta: '本地构建',
        note: '当前为本地/开发构建（未配置发布签名公钥），请通过源码或发布页更新。',
      };
      view.buttons = [button('btn-about-close', '关闭')];
      break;

    case 'idle':
    case 'up-to-date':
    default:
      // 帧 1:默认 / 已是最新
      view.pill = { text: '已是最新', tone: '' };
      view.buttons = [button('btn-about-check', '检查更新'), button('btn-about-close', '关闭')];
      break;
  }
  return view;
}

/* -------------------------------------------------------------------- 渲染 */

const setText = (id, text) => { const el = $(id); if (el) el.textContent = text; };
const show = (id, visible) => { const el = $(id); if (el) el.classList.toggle('hidden', !visible); };

function renderPill(pill) {
  const el = $('#about-update-pill');
  if (!el) return;
  el.className = `about-update-pill${pill.tone ? ' ' + pill.tone : ''}`;
  el.textContent = '';
  if (pill.busy) {
    const spin = document.createElement('span');
    spin.className = 'about-spin';
    spin.innerHTML = icon('spinner', { size: 12 });
    el.appendChild(spin);
  }
  const label = document.createElement('span');
  label.textContent = pill.text;
  el.appendChild(label);
}

function renderBox(box) {
  show('#about-update-box', box.visible);
  if (!box.visible) return;
  const ico = $('#about-update-ico');
  if (ico) {
    ico.className = `about-update-ico${box.iconTone ? ' ' + box.iconTone : ''}`;
    // spinner 必须挂 .about-spin 才会转(SPEC §4 update-spinner:1s linear infinite)
    ico.innerHTML = box.icon === 'spinner'
      ? `<span class="about-spin">${icon('spinner', { size: 14 })}</span>`
      : icon(box.icon, { size: 14 });
  }
  const title = $('#about-update-title');
  if (title) {
    title.className = `about-update-title${box.titleDanger ? ' is-danger' : ''}`;
    title.textContent = box.title;
    title.title = box.title;
  }
  setText('#about-update-meta', box.meta);
  setText('#about-update-note', box.note);
  show('#about-update-note', !!box.note);
}

function renderProgress(progressView) {
  show('#about-update-progress', progressView.visible);
  if (!progressView.visible) return;
  const fill = $('#about-update-fill');
  if (fill) fill.style.width = `${progressView.percent}%`;
  const track = $('#about-update-track');
  if (track) track.setAttribute('aria-valuenow', String(progressView.percent));
  const telemetry = $('#about-update-telemetry');
  if (telemetry) {
    const cells = telemetry.children;
    if (cells?.[0]) cells[0].textContent = progressView.left;
    if (cells?.[1]) cells[1].textContent = progressView.right;
  }
}

/// 更新说明按行渲染成列表(纯文本,不解析 markdown 里的 HTML —— 内容来自 release 页)。
function renderNotes(text) {
  const list = $('#about-notes-list');
  if (!list) return;
  list.textContent = '';
  const lines = String(text || '').split('\n')
    .map((line) => line.replace(/^\s*[-*+]\s+/, '').trim())
    .filter(Boolean);
  for (const line of lines) {
    const li = document.createElement('li');
    li.textContent = line;
    list.appendChild(li);
  }
}

function renderDetails(details) {
  show('#about-update-details', details.visible);
  if (!details.visible) return;
  setText('#about-details-label', details.label);
  show('#about-notes-body', details.notes);
  if (details.notes) renderNotes(details.text);
  const raw = $('#about-error-raw');
  if (raw) {
    raw.textContent = details.raw;
    raw.classList.toggle('hidden', !details.raw);
  }
}

function renderButtons(buttons) {
  const byId = new Map(buttons.map((b) => [b.id, b]));
  for (const id of ALL_BUTTONS) {
    const el = $('#' + id);
    if (!el) continue;
    const spec = byId.get(id);
    if (!spec) { el.classList.add('hidden'); continue; }
    el.classList.remove('hidden');
    el.textContent = spec.text;
    el.disabled = !!spec.disabled;
    el.classList.toggle('primary', !!spec.primary);
    if (spec.busy) el.setAttribute('aria-busy', 'true');
    else el.removeAttribute('aria-busy');
  }
}

export function renderAbout(snapshot = status, prog = progress) {
  const normalized = normalizeStatus(snapshot);
  const view = aboutViewOf(normalized, prog);
  renderPill(view.pill);
  renderBox(view.box);
  renderProgress(view.progress);
  renderDetails(view.details);
  renderButtons(view.buttons);
  // 版本号 + 当前版本发布日期(SSOT 是后端 app:info/updater:status 的 releaseDate)
  const label = versionLabel(normalized.currentVersion, normalized.releaseDate);
  if (label) setText('#about-version', label);
  return view;
}

/* ---------------------------------------------------------------- 徽标同步 */

function syncBadge() {
  const btn = $('#btn-app-menu');
  if (btn) btn.classList.toggle('has-update', pendingBadge);
  // macOS 原生菜单的动态文案走注册表标签,刷新一次让「检查更新 (有新版本)」即时生效
  refreshCommandStates();
}

export function clearUpdateBadge() {
  if (!pendingBadge) return;
  pendingBadge = false;
  syncBadge();
}

/* ------------------------------------------------------------------ IPC 层 */

function messageOf(error) {
  const text = error?.message || String(error || '');
  return text || '未知错误';
}

function setError(summary, error) {
  status = normalizeStatus({ ...status, state: 'error', error: { summary, detail: messageOf(error) } });
  renderAbout();
  syncBadge();
}

export async function refreshStatus() {
  try {
    status = normalizeStatus(await api('updater:status'));
  } catch {
    // 通道不存在(旧后端)或后端拒绝:按「未启用自动更新」处理,不是错误态
    status = normalizeStatus({ ...status, enabled: false, state: 'disabled', error: null });
  }
  loaded = true;
  return status;
}

export async function ensureStatus() {
  if (!loaded) await refreshStatus();
  return status;
}

/// 检查更新。silent=true 时不改界面(启动静默检查),只按结果决定 toast 与徽标。
export function checkForUpdates({ silent = false } = {}) {
  if (checking) return checking;
  if (!silent) {
    status = normalizeStatus({ ...status, state: 'checking', error: null });
    renderAbout();
  }
  checking = (async () => {
    try {
      status = normalizeStatus(await api('updater:check', { silent }));
    } catch (error) {
      status = normalizeStatus({ ...status, state: 'error', error: { summary: '检查更新失败', detail: messageOf(error) } });
    }
    loaded = true;
    if (silent) applyStartupOutcome();
    else { renderAbout(); syncBadge(); }
    return status;
  })().finally(() => { checking = null; });
  return checking;
}

/// 启动静默检查的结果处理:只有「发现未忽略的新版本」才打扰用户一次。
/// SPEC §1.3:available / manualDownload(前端降级帧)/ ready 都算「有新版本」,统一 toast + 提示点。
function applyStartupOutcome() {
  const version = status.update?.version || '';
  const fresh = ['available', 'ready'].includes(status.state) && version && version !== status.skippedVersion;
  pendingBadge = !!fresh;
  syncBadge();
  if (!fresh) return;
  toast(`发现新版本 v${version}`, 'info', {
    action: { label: '查看更新', run: () => aboutOpener?.() },
  });
}

/// 活跃会话/传输的确认文案:只列非 0 项;后端读锁失败(sessions < 0)时回退本地计数。
export function interruptMessage({ lead, sessions = -1, transfers = 0, connector = '并中断当前' }) {
  const live = sessions >= 0 ? sessions : [...state.sessions.values()]
    .filter((s) => ['connected', 'connecting'].includes(s.status)).length;
  const parts = [];
  if (live > 0) parts.push(`${live} 个活跃会话`);
  if (transfers > 0) parts.push(`${transfers} 个文件传输`);
  return parts.length ? `${lead}${connector} ${parts.join(' / ')}，是否继续？` : `${lead}，是否继续？`;
}

export async function runDownload() {
  if (busy) return false;
  busy = true;
  try {
    // 先问后端:blocked 的唯一事实源是 should_block_close
    let result = await api('updater:download', { force: false });
    if (result?.blocked) {
      const ok = await askConfirm(interruptMessage({
        lead: '更新下载完成后将自动退出应用',
        sessions: result.sessions,
        transfers: result.transfers,
      }), {
        title: '确认下载并退出应用', okText: '继续下载并安装', cancelText: '取消',
        danger: true, defaultFocus: 'cancel',
      });
      if (!ok) return false;
      result = await api('updater:download', { force: true });
    }
    if (result?.blocked) return false;
    // 状态推进只允许「向前」:后端在 updater:download 执行期间已通过 updater:progress
    // 把界面推进到 downloading → installing / ready / error,Promise resolve 后绝不能倒退覆写。
    const explicit = result?.state;
    if (explicit === 'ready' || explicit === 'installing' || explicit === 'downloading' || explicit === 'error') {
      status = normalizeStatus({ ...status, state: explicit });
    } else if (!explicit && result?.version) {
      // 老口径:只回 { blocked:false, version } 表示已安装就绪
      status = normalizeStatus({ ...status, state: 'ready', update: status.update || { version: result.version } });
    } else if (!['downloading', 'installing', 'ready', 'error'].includes(status.state)) {
      status = normalizeStatus({ ...status, state: 'downloading' });
    }
    renderAbout();
    return true;
  } catch (error) {
    setError('下载更新失败', error);
    return false;
  } finally {
    busy = false;
  }
}

export async function runRestart() {
  if (busy) return false;
  busy = true;
  try {
    let result = await api('updater:restart', { force: false });
    if (result?.blocked) {
      const version = status.update?.version || '';
      const ok = await askConfirm(interruptMessage({
        lead: `立即重启应用以完成 v${version} 更新`,
        connector: '，将中断当前',
        sessions: result.sessions,
        transfers: result.transfers,
      }), {
        title: '确认重启并更新', okText: '立即重启', cancelText: '取消',
        danger: true, defaultFocus: 'cancel',
      });
      if (!ok) return false;
      result = await api('updater:restart', { force: true });
    }
    return !result?.blocked;
  } catch (error) {
    setError('重启更新失败', error);
    return false;
  } finally {
    busy = false;
  }
}

export async function skipCurrentVersion() {
  const version = status.update?.version || null;
  try {
    const result = await api('updater:skip', { version });
    status = normalizeStatus({
      ...status, state: 'up-to-date', update: null,
      skippedVersion: result?.skippedVersion ?? version,
    });
  } catch (error) {
    setError('忽略版本失败', error);
    return false;
  }
  pendingBadge = false;
  renderAbout();
  syncBadge();
  return true;
}

export function openDownloadPage() {
  openExternalLink(status.update?.releaseUrl || status.releaseUrl || RELEASE_PAGE);
}

/* --------------------------------------------------------------- 事件与装配 */

/// updater:progress 的 error 帧 → { summary, detail }。
/// payload 里可能是 error 字符串 / error 对象 / 平铺的 summary+detail,按序取第一个非空。
function progressErrorOf(payload) {
  const e = payload.error;
  const summary = (typeof e === 'string' ? e : e?.summary) || payload.summary || '';
  const detail = (typeof e === 'object' && e ? e.detail : '') || payload.detail || '';
  return { summary: summary || '更新失败', detail: detail || '' };
}

export function onProgress(payload) {
  if (!payload || typeof payload !== 'object') return;
  progress = { ...(progress || {}), ...payload };
  const version = status.update || (payload.version ? { version: payload.version } : null);
  switch (payload.phase) {
    case 'downloading':
      status = normalizeStatus({ ...status, state: 'downloading', update: version });
      break;
    case 'installing':
      status = normalizeStatus({ ...status, state: 'installing' });
      break;
    case 'ready':
      status = normalizeStatus({ ...status, state: 'ready', update: version });
      pendingBadge = false;
      break;
    case 'error':
      // 错误摘要/详情优先取事件 payload(后端最清楚失败原因),绝不沿用旧 status.error
      status = normalizeStatus({ ...status, state: 'error', error: progressErrorOf(payload) });
      break;
    default:
      return;
  }
  renderAbout();
  syncBadge();
}

/// 打开 #modal-about 时的升级区:先取状态快照渲染,checkUpdate 时再立刻发起一次检查。
export async function openUpdaterSection({ checkUpdate = false } = {}) {
  clearUpdateBadge();
  await ensureStatus();
  renderAbout();
  const busyStates = ['checking', 'downloading', 'installing', 'ready', 'disabled'];
  if (checkUpdate && !busyStates.includes(status.state)) await checkForUpdates({ silent: false });
}

export function bindUpdaterUi() {
  $('#btn-about-check')?.addEventListener('click', () => checkForUpdates({ silent: false }));
  $('#btn-about-retry')?.addEventListener('click', () => checkForUpdates({ silent: false }));
  $('#btn-about-update')?.addEventListener('click', () => runDownload());
  $('#btn-about-restart')?.addEventListener('click', () => runRestart());
  $('#btn-about-skip')?.addEventListener('click', () => skipCurrentVersion());
  $('#btn-about-later')?.addEventListener('click', () => closeModal('#modal-about'));
  $('#btn-about-download-page')?.addEventListener('click', () => openDownloadPage());
  $('#btn-about-download-page-sec')?.addEventListener('click', () => openDownloadPage());
}

/// 启动静默检查:不阻塞启动;没有 Tauri/测试桥时优雅跳过(浏览器直开、单元测试桩)。
export async function startUpdater() {
  if (!window.nebula?.invoke) return;
  window.nebula.on?.('updater:progress', onProgress);
  const snapshot = await ensureStatus();
  if (!snapshot.enabled) return; // 无 pubkey 的本地/开发构建:静默,不打扰
  await checkForUpdates({ silent: true });
}

/// 测试与 e2e 观测口(只读):当前状态机 + 徽标 + 最近一帧进度。
export function updaterSnapshot() {
  return {
    status: { ...status },
    progress: progress ? { ...progress } : null,
    pendingBadge,
    busy,
  };
}

/// 仅供测试/重放:清掉模块内缓存的状态,便于同进程内多次装配。
export function resetUpdaterState() {
  status = { ...EMPTY_STATUS };
  progress = null;
  loaded = false;
  checking = null;
  busy = false;
  pendingBadge = false;
}
