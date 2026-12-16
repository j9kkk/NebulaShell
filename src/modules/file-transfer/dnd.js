import { state, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { escapeHtml } from '../../shared/host-util.js';
import { filePaneFromEl, paneSession } from '../sftp/state.js';
import { submitCopyTask } from './store.js';

let lastDragEnd = 0;
let dragActive = false;

export function wasRecentDrag() {
  return Date.now() - lastDragEnd < 350 || dragActive;
}

function markDragEnd() {
  lastDragEnd = Date.now();
  dragActive = false;
}

export function bindInternalDrag() {
  let press = null;
  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const row = e.target.closest?.('.file-pane .file-row');
    if (!row || row.dataset.name === '..') return;
    const pane = filePaneFromEl(row);
    if (!pane || !pane.cwd || pane.loading || pane.stale || !paneSession(pane)) return;
    press = {
      x: e.clientX, y: e.clientY, row,
      pane,
      name: row.dataset.name,
      isDir: row.dataset.dir === '1',
      ghost: null, targets: null, hit: null,
      pointerId: e.pointerId,
    };
  }, true);
  document.addEventListener('pointermove', (e) => {
    if (!press) return;
    const dx = e.clientX - press.x;
    const dy = e.clientY - press.y;
    if (!dragActive) {
      if (dx * dx + dy * dy < 36) return;
      startDrag(press);
    }
    moveDrag(press, e.clientX, e.clientY);
    e.preventDefault();
  }, true);
  const end = (e) => {
    if (!press) return;
    const p = press;
    press = null;
    if (dragActive) {
      dropDrag(p);
      e.preventDefault();
    }
  };
  document.addEventListener('pointerup', end, true);
  document.addEventListener('pointercancel', end, true);
  document.addEventListener('keydown', (e) => {
    if (dragActive && e.key === 'Escape') {
      if (press) { cleanupDragVisuals(press); press = null; }
      markDragEnd();
      e.preventDefault();
    }
  }, true);
}

function startDrag(press) {
  dragActive = true;
  const ghost = document.createElement('div');
  ghost.className = 'file-drag-ghost';
  ghost.innerHTML = `${icon(press.isDir ? 'folder' : 'file')} ${escapeHtml(press.name)}`;
  document.body.appendChild(ghost);
  press.ghost = ghost;
  // 收集合法落点:所有可见文件分屏的空白(=该屏 cwd)+ 目录行(=进入该目录)。
  // 同标签并排(同主机复制)与跨平铺标签(跨主机复制)统一处理。
  const targets = [];
  for (const paneEl of document.querySelectorAll('.term-pane.file-pane')) {
    const pane = filePaneFromEl(paneEl);
    if (!pane || !pane.cwd || pane.loading || pane.stale || !paneSession(pane)) continue;
    targets.push({ type: 'cwd', pane, path: pane.cwd, rect: paneEl.getBoundingClientRect(), el: paneEl });
    for (const row of paneEl.querySelectorAll('.file-row')) {
      if (row.dataset.dir !== '1' || row.dataset.name === '..') continue;
      targets.push({
        type: 'dir', pane,
        path: (pane.cwd === '/' ? '' : pane.cwd) + '/' + row.dataset.name,
        rect: row.getBoundingClientRect(), el: row,
      });
    }
  }
  press.targets = targets;
  // D2-1 入口 2：AI 输入区也是合法落点（SFTP 走自定义指针拖拽 + press.targets 命中检测，
  // 不是 HTML5 DnD，所以这里手动把 .ai-composer 注册成目标）。
  // 抽屉展开时 `#ai-drawer` 整面覆盖 `#rp-ai`，此时草稿区在视觉与命中上都不可达，
  // 必须跳过，否则拖拽会误命中被盖住的底层输入区。
  const aiDrawer = document.querySelector?.('#ai-drawer');
  const aiDrawerOpen = !!aiDrawer && !aiDrawer.classList?.contains?.('hidden');
  const composerEl = aiDrawerOpen ? null : document.querySelector?.('.ai-composer');
  if (composerEl) {
    const rect = composerEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      targets.push({ type: 'ai', pane: press.pane, path: '', rect, el: composerEl });
    }
  }
  document.body.classList.add('file-dragging');
}

function moveDrag(press, x, y) {
  if (press.ghost) {
    press.ghost.style.left = x + 10 + 'px';
    press.ghost.style.top = y + 8 + 'px';
  }
  let hit = null;
  for (const t of press.targets) {
    const r = t.rect;
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      if (!isValidDrop(press, t)) continue;
      hit = t;
      break;
    }
  }
  if (press.hit && press.hit.el.classList.contains('drop-ok')) press.hit.el.classList.remove('drop-ok');
  if (press.hit && press.hit.el.classList.contains('drop-ok-pane')) press.hit.el.classList.remove('drop-ok-pane');
  if (press.hit && press.hit.el.classList.contains('drop-active')) press.hit.el.classList.remove('drop-active');
  press.hit = hit;
  if (hit) {
    // AI 落点用整块虚线高亮（.ai-composer.drop-active），文件分屏沿用原来的绿色落点样式。
    hit.el.classList.add(hit.type === 'ai' ? 'drop-active' : (hit.type === 'dir' ? 'drop-ok' : 'drop-ok-pane'));
  }
  if (press.ghost) press.ghost.classList.toggle('deny', !hit);
}

function isValidDrop(press, t) {
  // AI 输入区任何文件/目录都能引用（只传路径，不搬文件）
  if (t.type === 'ai') return true;
  // 同窗格同目录 = 自复制,拒绝;目录拖进自身子树,拒绝
  if (t.pane === press.pane && t.path === press.pane.cwd) return false;
  if (press.isDir) {
    const srcRoot = (press.pane.cwd === '/' ? '' : press.pane.cwd) + '/' + press.name;
    if (t.path === srcRoot || t.path.startsWith(srcRoot + '/')) return false;
  }
  return true;
}

function dropDrag(press) {
  const hit = press.hit;
  cleanupDragVisuals(press);
  markDragEnd();
  if (!hit) return;
  // AI 落点：只引用路径（不传输文件）。越界主机由 ai.js 的 scope 守卫弹 #ai-chip-warn。
  if (hit.type === 'ai') {
    const host = paneSession(press.pane)?.host;
    if (!host) return toast('连接不可用，无法引用', 'error');
    const bridge = state.aiReference;
    if (!bridge?.paths) return toast('AI 助手未就绪，请稍后重试', 'error');
    const path = (press.pane.cwd === '/' ? '' : press.pane.cwd) + '/' + press.name;
    bridge.paths({ host, paths: [{ path, kind: press.isDir ? 'dir' : 'file' }] });
    return;
  }
  // 源/目标会话在松手时快照:通道是"提交时解析"的(重连/切换无感知)
  const srcSession = paneSession(press.pane);
  const dstSession = paneSession(hit.pane);
  if (!srcSession || !dstSession) return toast('连接不可用,复制未执行', 'error');
  submitCopyTask({
    srcSessionId: srcSession.sessionId,
    srcDir: press.pane.cwd,
    srcPaneId: press.pane.id,
    dstSessionId: dstSession.sessionId,
    dstDir: hit.path,
    dstPaneId: hit.pane.id,
    items: [{ name: press.name, isDir: press.isDir }],
  }).catch(() => {});
}

function cleanupDragVisuals(press) {
  document.body.classList.remove('file-dragging');
  press.ghost?.remove();
  for (const t of press.targets || []) {
    t.el.classList.remove('drop-ok', 'drop-ok-pane', 'drop-active');
  }
}

/* ---------------- 启动绑定 ---------------- */
