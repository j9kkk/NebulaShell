// 入口:「关于 NebulaShell」弹窗。
import { $, api, openModal, PLATFORM } from '../core.js';
import { openUpdaterSection, versionLabel } from '../updater.js';

/// 关于弹窗:版本号的正式归宿(此前挤在侧边栏左下角,只能读不能看)。
/// 自动升级区(检查/下载/就绪/降级/失败)由 updater.js 渲染 —— 这里只负责
/// 版本号与平台行,以及「打开即刷新状态;菜单进来就顺手检查一次」。
export async function openAbout({ checkUpdate = false } = {}) {
  const set = (id, txt) => { const el = $(id); if (el) el.textContent = txt; };
  try {
    const info = await api('app:info');
    set('#about-version', versionLabel(info.version, info.releaseDate) || '未知');
    set('#about-platform', PLATFORM_LABEL[info.platform] || info.platform);
  } catch {
    set('#about-version', '未知');
    set('#about-platform', PLATFORM_LABEL[PLATFORM] || PLATFORM);
  }
  openModal('#modal-about');
  await openUpdaterSection({ checkUpdate });
}

/// 平台显示名。两个来源的平台串不一致,都要认:
/// 后端 app:info 用 std::env::consts::OS(→ "macos"/"windows"/"linux"),
/// shim 的 window.nebula.platform 由 UA 推导(→ "darwin")。
const PLATFORM_LABEL = { darwin: 'macOS', macos: 'macOS', windows: 'Windows', linux: 'Linux' };
