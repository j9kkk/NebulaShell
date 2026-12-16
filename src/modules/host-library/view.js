// 主机库视图:分组左栏（含原地编辑行）、主机表格、空态与批量操作条渲染。
import { $, api, askConfirm, showCtxMenu, toast } from '../core.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { icon } from '../../shared/icons.js';
import { DEFAULT_GROUP, escapeHtml, groupOf } from '../../shared/host-util.js';
import { STAR_NOTE, openHostModal, refreshHosts, uiPrefs } from '../hosts.js';
import { openImportDialog } from '../transfer.js';
import { favSet, filterRows, groupModel, hosts, lib } from './state.js';
import { commitEditByKey, deleteGroup, finishBlur, startCreate, startRename } from './editing.js';
import { bindGroupDrag, bindRowDrag, toggleFavorite } from './actions.js';

/// 搜索框输入防抖:连续快速输入合并为一次过滤渲染;清空/回车立即刷新。
const SEARCH_DEBOUNCE_MS = 120;
let searchTimer = null;

export function cancelSearchDebounce() {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
}

export function flushSearchRender() {
  cancelSearchDebounce();
  renderLibrary();
}

export function scheduleSearchRender() {
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    renderLibrary();
  }, SEARCH_DEBOUNCE_MS);
}

function updateBatchBar() {
  // 勾选只影响「导出主机」的默认范围(设计 D2),不再有独立的导出按钮;
  // 状态在 renderLibrary → updateBatchBar 一处算,避免出现第二份勾选口径。
  const empty = $('#hl-batch-empty');
  const active = $('#hl-batch-active');
  const hasSel = lib.selected.size > 0;
  empty?.classList.toggle('hidden', hasSel);
  active?.classList.toggle('hidden', !hasSel);
  const n = $('#hl-sel-count');
  if (n) n.textContent = `已选 ${lib.selected.size} 台`;
  const sum = $('#hl-summary');
  if (sum) {
    const total = hosts().length;
    // 「全部」且无关键词 = 未筛选,直接报总数;否则报「显示 M / N 台」
    const filtered = !!lib.activeGroup || !!lib.keyword.trim();
    sum.textContent = filtered ? `显示 ${filterRows().length} / ${total} 台` : `共 ${total} 台`;
  }
}

function groupItem({ name, label, count, icon: ic, fav = false, cloud = false, droppable, editable = false, draggable = false, title = '' }) {
  const el = document.createElement('div');
  el.className = 'hl-group'
    + (lib.activeGroup === name ? ' on' : '')
    + (fav ? ' fav' : '')
    + (cloud ? ' cloud' : '')
    + (editable ? ' editable' : '');
  el.dataset.group = name;
  el.dataset.droppable = String(droppable);
  if (draggable) el.dataset.draggable = 'true';
  if (title) el.title = title;
  el.innerHTML = `${icon(ic, { size: 12 })}<span class="hlg-name">${escapeHtml(label)}</span><span class="hlg-n">${count}</span>`;
  el.addEventListener('click', () => {
    // 拖拽结束的余波不算点击(否则拖完顺手换掉当前筛选)
    if (Date.now() - lib.groupDragEndedAt < 300) return;
    if (lib.activeGroup === name) return; // 已是当前视图,不重绘
    lib.activeGroup = name;
    renderLibrary();
  });
  if (editable) bindGroupActions(el, name);
  if (draggable) bindGroupDrag(el, name);
  return el;
}

/// 可编辑分组的 ✎/🗑 悬停动作、右键菜单与双击重命名
function bindGroupActions(el, name) {
  const acts = document.createElement('span');
  acts.className = 'hlg-acts';
  const mk = (act, cls, ic, tip) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'hlg-act' + (cls ? ` ${cls}` : '');
    b.dataset.act = act;
    b.title = tip;
    b.setAttribute('aria-label', `${tip}：${name}`);
    b.innerHTML = icon(ic, { size: 12 });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (act === 'rename') startRename(name);
      else deleteGroup(name);
    });
    acts.appendChild(b);
  };
  mk('rename', '', 'pencil', '重命名分组');
  mk('delete', 'del', 'trash', '删除分组');
  el.appendChild(acts);
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    // 别让窗口级 contextmenu 处理器把刚弹出的菜单立刻关掉
    e.stopPropagation();
    // 分组只有两个动作:重命名(常用编辑) → 删除(危险)。走 ctxSections 统一补组间
    // 分隔线,与其余右键菜单同一套 5 组分节规则(空组省略、组间 SEP、危险项置底)。
    showCtxMenu(e.clientX, e.clientY, ctxSections([
      [
        { label: '重命名分组…', icon: 'pencil', tooltip: '改这个分组的名字', keywords: ['rename','cmm','chongmingming'], run: () => startRename(name) },
      ],
      [
        { label: '删除分组', icon: 'trash', danger: true, tooltip: '删除分组(组内主机不会被删除)', keywords: ['delete','remove','sc','shanchu'], run: () => deleteGroup(name) },
      ],
    ]), { trigger: el, label: '分组' });
  });
  el.addEventListener('dblclick', () => startRename(name));
}

/// 原地编辑行:文件夹图标 + 单行输入框(错误态类由状态决定)
function buildEditorRow() {
  const row = document.createElement('div');
  row.className = 'hl-group hl-group-edit';
  row.innerHTML = `${icon('folder', { size: 12 })}<input class="hlg-input${lib.editing.error ? ' invalid' : ''}" type="text" maxlength="40" placeholder="分组名称" aria-label="分组名称" />`;
  const input = row.querySelector('input');
  input.value = lib.editing.draft;
  input.addEventListener('input', () => {
    lib.editing.draft = input.value;
    // 一旦重新输入就撤掉错误提示,不打断打字
    if (lib.editing.error) {
      lib.editing.error = null;
      input.classList.remove('invalid');
      input.closest('#hl-groups')?.querySelector('.hlg-err')?.remove();
    }
  });
  input.addEventListener('keydown', (e) => {
    // Enter 提交;Esc 由 document 捕获层的弹窗 Esc 钩子接管(core.js)
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      commitEditByKey();
    }
  });
  input.addEventListener('blur', () => {
    // 延迟到 click 之后:点行内按钮(新建/重命名/删除)时先让点击走完
    const entry = lib.editing;
    setTimeout(() => {
      // 重绘换掉了输入框(isConnected=false)或编辑会话已切换 → 不是用户失焦
      if (!input.isConnected || lib.editing !== entry) return;
      finishBlur(entry);
    }, 0);
  });
  return row;
}

export function renderGroups() {
  const box = $('#hl-groups');
  if (!box) return;
  // 重绘会清空 DOM:拖拽排序/改名后不要把左栏滚回顶部
  const keepTop = box.scrollTop;
  box.innerHTML = '';
  const fav = favSet();
  const model = groupModel();
  const countOf = (g) => hosts().filter((h) => groupOf(h) === g).length;

  // 视图区:全部 / ☆常用。是筛选不是目录,一律不可落点。
  box.appendChild(groupItem({ name: '', label: '全部', count: hosts().length, icon: 'listChecks', droppable: false }));
  // 常用是星标集合(favoriteHostIds),不是目录:必须禁用落点,
  // 否则拖入会写入 h.group='⭐ 常用',列表出现第二个同名「常用」目录。
  box.appendChild(groupItem({ name: STAR_NOTE, label: '常用', count: fav.size, icon: 'star', fav: true, droppable: false }));

  // 「分组」段:真实目录,全部可落点;除默认组外可重命名/删除
  const sec1 = document.createElement('div');
  sec1.className = 'hlg-sec hlg-sec-first';
  sec1.textContent = '分组';
  box.appendChild(sec1);
  for (const g of model.real) {
    if (lib.editing?.mode === 'rename' && lib.editing.from === g) {
      box.appendChild(buildEditorRow());
      if (lib.editing.error) box.appendChild(errNode());
      continue;
    }
    box.appendChild(groupItem({
      name: g,
      label: g,
      count: countOf(g),
      icon: 'folder',
      droppable: true,
      editable: g !== DEFAULT_GROUP,
      // 默认组是收件箱桶,位置由模型钉在段尾,拖动它只会"拖了没反应",禁用
      draggable: g !== DEFAULT_GROUP,
      title: g === DEFAULT_GROUP ? '默认分组:未指定分组的主机' : '拖动可调整分组顺序',
    }));
  }

  // 「＋ 新建分组」常驻行:点击(或拖入)进入原地输入,可携带待移入主机
  if (lib.editing?.mode === 'create') {
    box.appendChild(buildEditorRow());
    if (lib.editing.error) box.appendChild(errNode());
  } else {
    const newEl = document.createElement('div');
    newEl.className = 'hl-group hl-group-new';
    newEl.dataset.group = '__new__';
    newEl.dataset.droppable = 'true';
    newEl.title = '新建自建分组，或直接拖拽选中主机到此处';
    newEl.innerHTML = `${icon('plus', { size: 12 })}<span class="hlg-name">新建分组</span>`;
    newEl.addEventListener('click', () => startCreate(null));
    box.appendChild(newEl);
  }

  // 「云厂商」段:按导入来源自动归类,可点选筛选,不可落点/改名/删除
  if (model.cloud.length) {
    const sec2 = document.createElement('div');
    sec2.className = 'hlg-sec';
    sec2.innerHTML = '云厂商<span class="hlg-sec-note">自动归类</span>';
    box.appendChild(sec2);
    for (const g of model.cloud) {
      box.appendChild(groupItem({
        name: g,
        label: g,
        count: countOf(g),
        icon: 'cloud',
        cloud: true,
        droppable: false,
        title: '云厂商分组:按导入来源自动归类,不能拖入;把主机拖到上方分组即可自定义归属',
      }));
    }
  }

  // 重绘后恢复滚动位置(拖拽排序后列表不应跳回顶部)
  box.scrollTop = keepTop;

  // 重绘后恢复编辑焦点(草稿在 editing 里);重命名首次聚焦时全选旧名
  if (lib.editing) {
    const inp = box.querySelector('input.hlg-input');
    if (inp) {
      inp.focus();
      if (!lib.editing._focused) {
        if (lib.editing.mode === 'rename') inp.select();
        lib.editing._focused = true;
      }
    }
  }
}

function errNode() {
  const err = document.createElement('div');
  err.className = 'hlg-err';
  err.textContent = lib.editing.error || '';
  return err;
}

export function renderLibrary() {
  const tbody = $('#hl-tbody');
  if (!tbody) return;
  const fav = favSet();
  const rows = filterRows();
  const keepTop = $('#hl-table-wrap')?.scrollTop || 0;

  const countEl = $('#hl-count');
  if (countEl) countEl.textContent = `${hosts().length} 台`;
  renderGroups();

  // 全选状态:只看当前筛选结果(与批量执行的"隐藏已选"语义一致)
  const box = $('#hl-check-all');
  if (box) {
    const all = rows.length > 0 && rows.every((h) => lib.selected.has(h.id));
    const some = rows.some((h) => lib.selected.has(h.id));
    box.classList.toggle('on', all);
    box.classList.toggle('part', !all && some);
    // on 必须有对钩(纯实心块读不出"已勾选"),与行内复选框同一套视觉
    box.innerHTML = all ? icon('check', { size: 9 }) : '';
  }

  tbody.innerHTML = '';
  const tableWrap = $('#hl-table-wrap');
  const emptyBox = $('#hl-empty');
  tableWrap?.classList.toggle('is-empty', !rows.length);
  if (!rows.length) {
    emptyBox?.classList.remove('hidden');
    fillEmptyState();
    // 空态恢复滚动位置无意义(内容高度为 0),但仍归零,避免下次进入时停在半截
    if (tableWrap) tableWrap.scrollTop = 0;
    updateBatchBar();
    return;
  }
  emptyBox?.classList.add('hidden');

  for (const h of rows) {
    const tr = document.createElement('tr');
    tr.dataset.id = h.id;
    if (lib.selected.has(h.id)) tr.classList.add('sel');
    const isFav = fav.has(h.id);
    const needCred = !h.hasPassword && !h.hasKey;
    const port = Number(h.port) || 22;
    // VNC 密码模式没有用户名:显示 - 而不是误标成 root
    const userLabel = h.username || (h.protocol === 'vnc' ? '-' : 'root');
    const tags = (h.tags || []).map((t) => `<span class="hl-tag">${escapeHtml(t)}</span>`).join('');
    tr.innerHTML = `
      <td class="hl-c-h"><span class="hl-grip" title="拖动调整顺序">${icon('gripVertical', { size: 12 })}</span></td>
      <td class="hl-c-chk"><span class="hl-box${lib.selected.has(h.id) ? ' on' : ''}">${
        lib.selected.has(h.id) ? icon('check', { size: 9 }) : ''
      }</span></td>
      <td class="hl-c-name" title="${escapeHtml(h.name || '')}">${escapeHtml(h.name || h.host)}${h.protocol === 'rdp' ? '<span class="proto-badge rdp">RDP</span>' : ''}${h.protocol === 'vnc' ? '<span class="proto-badge vnc">VNC</span>' : ''}</td>
      <td class="hl-c-user">${escapeHtml(userLabel)}</td>
      <td class="hl-c-addr" title="${escapeHtml(h.host)}:${port}">${escapeHtml(h.host)}<span class="hl-port">:${port}</span></td>
      <td class="hl-c-grp" title="${escapeHtml(groupOf(h))}">${escapeHtml(groupOf(h))}</td>
      <td class="hl-c-tags">${tags}</td>
      <td class="hl-c-cred${needCred ? ' warn' : ''}">${needCred ? '待补全' : '已存'}</td>
      <td class="hl-c-act"><div class="hl-acts">
        <button class="hl-fav${isFav ? ' on' : ''}" data-act="fav" title="${isFav ? '取消常用' : '设为常用'}" aria-pressed="${isFav}">${icon('star', { size: 12 })}</button>
        <button data-act="edit" title="编辑">${icon('pencil', { size: 12 })}</button>
        <button data-act="clone" title="复制">${icon('copy', { size: 12 })}</button>
        <button class="del" data-act="del" title="删除">${icon('trash', { size: 12 })}</button>
      </div></td>`;

    // 行点击 = 选中切换;操作列与拖拽把手各自 stopPropagation;拖动刚结束时防误触
    tr.addEventListener('click', (e) => {
      if (Date.now() - lib.dragEndedAt < 300) return;
      if (e.target.closest('.hl-acts') || e.target.closest('.hl-grip')) return;
      // Chromium 里 click 先于 blur 的 setTimeout 执行:先了结编辑会话再重绘,
      // 否则这里的整库重绘会换掉输入框,失焦提交被 isConnected 守卫误判放弃
      if (lib.editing) finishBlur(lib.editing);
      if (lib.selected.has(h.id)) lib.selected.delete(h.id); else lib.selected.add(h.id);
      renderLibrary();
    });
    tr.querySelector('[data-act="fav"]').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleFavorite(h.id);
    });
    tr.querySelector('[data-act="edit"]').addEventListener('click', (e) => {
      e.stopPropagation();
      openHostModal(h);
    });
    tr.querySelector('[data-act="clone"]').addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api('hosts:clone', { id: h.id });
        toast('已复制主机', 'success');
        await refreshHosts();
        renderLibrary();
      } catch (err) {
        toast('复制失败：' + err.message, 'error');
      }
    });
    tr.querySelector('[data-act="del"]').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!(await askConfirm(`确定删除主机「${h.name}」吗？此操作不可撤销。`, { title: '删除主机', okText: '删除' }))) return;
      try {
        await api('hosts:delete', { id: h.id });
        lib.selected.delete(h.id);
        toast('已删除', 'success');
        await refreshHosts();
        renderLibrary();
      } catch (err) {
        toast('删除失败：' + err.message, 'error');
      }
    });

    bindRowDrag(tr, h);
    tbody.appendChild(tr);
  }

  const wrap = $('#hl-table-wrap');
  if (wrap) wrap.scrollTop = keepTop;
  updateBatchBar();
}

/// 空表按语境给出口径与下一步动作,而不是一句通用的「没有匹配」。
/// 填的是表格外的状态节点(见 index.html #hl-empty),不占数据行槽位 ——
/// 否则行级装饰(分隔线/hover)会落到"非数据"上,且要对抗 td 的省略号与垂直对齐。
function fillEmptyState() {
  const box = $('#hl-empty');
  if (!box) return;
  const title = $('#hl-empty-title');
  const hint = $('#hl-empty-hint');
  const action = $('#hl-empty-action');
  const importBtn = $('#hl-empty-import');
  title.textContent = '还没有主机';
  hint.textContent = '';
  hint.classList.add('hidden');
  action.classList.add('hidden');
  // 「从文件导入」只在空库语境出现:它是「新建主机」的替代路径,不是常驻入口
  importBtn?.classList.add('hidden');
  if (importBtn) importBtn.onclick = null;
  // 每次重绘重设回调,避免沿用上一个空态语境的处理器
  action.onclick = null;
  const setAction = (label, run) => {
    action.textContent = label;
    action.onclick = run;
    action.classList.remove('hidden');
  };
  const setHint = (text) => {
    hint.textContent = text;
    hint.classList.remove('hidden');
  };
  if (!hosts().length) {
    setAction('新建主机', () => openHostModal(null));
    if (importBtn) {
      importBtn.classList.remove('hidden');
      importBtn.onclick = () => openImportDialog();
    }
  } else if (lib.keyword.trim()) {
    title.textContent = `没有匹配「${lib.keyword.trim()}」的主机`;
    setAction('清空搜索', () => {
      lib.keyword = '';
      cancelSearchDebounce();
      const inp = $('#hl-search');
      if (inp) { inp.value = ''; inp.focus(); }
      renderLibrary();
    });
  } else if (lib.activeGroup === STAR_NOTE) {
    title.textContent = '还没有常用主机';
    setHint('点击行尾 ☆ 即可标记常用');
  } else if (lib.activeGroup) {
    title.textContent = `分组「${lib.activeGroup}」还没有主机`;
    setHint('在「全部」里勾选主机后点「移动到…」,或把行首 ⋮⋮ 拖到左侧分组');
    setAction('查看全部', () => {
      lib.activeGroup = '';
      renderLibrary();
    });
  }
}
