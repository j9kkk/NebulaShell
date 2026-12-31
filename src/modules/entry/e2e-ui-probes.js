// 入口:E2E 命令面板/设置/布局探针(由 e2e-probes.js 展开进 window.__nbTest)。
import { $, activeTab, state } from '../core.js';
import { commandMenuItem, commandState, executeCommand, listCommands } from '../commands.js';
import { focusedPaneId } from '../terminal.js';
import { renderMonitorBar } from '../monitor.js';
import { filePaneBookmarks, filePaneFromEl, focusedFilePane } from '../sftp.js';
import { isPaletteOpen, paletteInput, paletteSnapshot } from '../palette.js';
import { nativeMenuSnapshot } from '../native-menu.js';
import { menubarSnapshot } from '../menubar.js';
import { requestWindowClose } from './command-registry.js';

export function createUiProbes() {
  return {
      /// 命令面板(T90 系列):打开、查询、执行当前项、快照
      palette: () => paletteSnapshot(),
      paletteOpen: () => isPaletteOpen(),
      paletteQuery: (q) => { paletteInput(q); return paletteSnapshot(); },
      paletteKey: (key, mods = {}) => {
        const input = $('#palette-input');
        const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, metaKey: !!mods.meta, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift });
        input.dispatchEvent(ev);
        return ev.defaultPrevented;
      },
      /// 命令注册表:全部命令及当前状态
      commands: () => listCommands(),
      commandState: (id) => commandState(id),
      runCommand: (id) => executeCommand(id),
      /// macOS 菜单栏:规格覆盖的命令 + 最近一次写入原生菜单的状态
      nativeMenu: () => nativeMenuSnapshot(),
      menubar: () => menubarSnapshot(),
      /// 关闭拦截:与红灯/✕ 同一条路(窗口 close() → Rust CloseRequested)
      requestWindowClose: () => requestWindowClose(),
      paneCount: () => state.panes.size,
      // 标签/窗格状态:供 e2e 断言"同主机可多开标签且互不干扰"
      tabState: () => ({
        tabs: state.tabs.size,
        activeTab: state.activeTabId,
        panes: state.panes.size,
        // 每个会话的窗格是否仍挂载在 DOM 上(用于回归"新会话顶掉旧会话终端")
        sessions: [...state.sessions.values()].map((s) => ({
          id: s.sessionId,
          host: s.host.id,
          tabId: s.tabId,
          mounted: !!(s.pane && s.pane.isConnected),
          hasText: (() => { try { return s.term.buffer.active.length > 0; } catch { return false; } })(),
        })),
      }),
      broadcastCount: () => (state.broadcast ? state.broadcast.size : 0),
      // 云账号凭据表单:供 e2e 驱动"一次性填写 + 测试连接"链路
      cloudForm: () => ({
        open: !$('#cloud-account-form').classList.contains('hidden'),
        inline: $('#cloud-account-form').classList.contains('inline'),
        hostRow: $('#cloud-account-form').parentElement?.classList?.contains('cloud-account-row') || false,
        editingId: state.cloudEditing ? state.cloudEditing.id : null,
        keyIdLabel: $('#cloud-form-keyid-label').textContent,
        secretLabel: $('#cloud-form-secret').placeholder,
        secretValue: $('#cloud-form-secret').value,
        eyeHidden: $('#btn-reveal-cloud-secret').classList.contains('hidden'),
        focused: document.activeElement?.id || null,
        hasFormTestBtn: !!document.querySelector('#btn-cloud-test'),
        accountCount: state.cloudAccounts.length,
        helpHtml: $('#cloud-form-help').innerHTML,
      }),
      cloudFormFill: (o) => {
        // 派发真实 input/change 事件,与用户敲键盘走完全相同的路径
        // (否则"改动后清空校验结论"这类绑定在测试里不会被触发)
        const setVal = (sel, v, evt) => {
          const el = $(sel);
          el.value = v;
          el.dispatchEvent(new Event(evt, { bubbles: true }));
        };
        if (o.vendor !== undefined) setVal('#cloud-form-vendor', o.vendor, 'change');
        if (o.label !== undefined) setVal('#cloud-form-label', o.label, 'input');
        if (o.keyId !== undefined) setVal('#cloud-form-keyid', o.keyId, 'input');
        if (o.secret !== undefined) setVal('#cloud-form-secret', o.secret, 'input');
        if (o.endpoint !== undefined) setVal('#cloud-form-endpoint', o.endpoint, 'input');
      },
      cloudFormSave: () => $('#btn-cloud-form-save').click(),
      // 文件面板状态:供 e2e 断言"面板标识的目标 = 当前会话",以及切换后是否跟随
      sidebar: () => ({
        open: !$('#sidebar').classList.contains('collapsed'),
        resizerOpen: !$('#sidebar-resizer').classList.contains('hidden'),
        btnActive: $('#rail-hosts').classList.contains('active'),
        mainW: Math.round($('#main').getBoundingClientRect().width),
      }),
      /// 文件分屏探针:index 选择可见文件分屏(0 = 第一个),返回该屏内容状态。
      filePanel: (index = 0) => {
        const elp = [...document.querySelectorAll('.term-pane.file-pane')][index];
        if (!elp) return null;
        const pane = filePaneFromEl(elp);
        const g = (sel) => elp.querySelector(sel);
        return {
          paneId: elp.dataset.pane,
          mounted: elp.isConnected,
          focused: elp.classList.contains('focused'),
          cwd: pane?.cwd ?? null,
          loading: !!pane?.loading,
          stale: !!pane?.stale,
          // 最近一次操作使用的传输通道(同主机内可能随提交切换)
          sessionId: pane?.lastSessionId ?? null,
          histLen: pane?.hist?.length ?? 0,
          histIdx: pane?.histIdx ?? -1,
          selections: pane?.selectedNames ?? [],
          // 路径栏是输入框:textContent 恒空,断言读 value;nav 是导航三连的可用态
          pathValue: g('.file-path')?.value ?? '',
          nav: {
            back: !g('.fp-back')?.disabled,
            forward: !g('.fp-forward')?.disabled,
            up: !g('.fp-up')?.disabled,
          },
          // 底部状态栏已移除:状态文案读窗格数据(statusText),不再读 DOM
          status: pane?.statusText ?? '',
          lastOpen: pane?.lastOpen ?? null,
          rows: elp.querySelectorAll('.file-list .file-row').length,
          names: [...elp.querySelectorAll('.file-list .file-row .f-name')].map((e) => e.textContent),
          toolbar: [...elp.querySelectorAll('.file-toolbar .btn')].map((b) => ({
            cls: b.className, text: b.textContent.trim(), title: b.title,
          })),
          // 书签读缓存(下拉与管理对话框的数据源);bookmarked = 当前目录的 ★ 是否实心
          bookmarks: filePaneBookmarks(pane).paths,
          bookmarked: filePaneBookmarks(pane).marked,
          // 状态:加载中的输入行可见性(重命名/新建共用)
          mkdirRowOpen: !g('.fp-mkdir-row')?.classList.contains('hidden'),
          chmodRowOpen: !g('.fp-chmod-row')?.classList.contains('hidden'),
        };
      },
      /// 文件分屏结构探针:所有标签的文件分屏状态(多屏回归用)
      filePanes: () => ({
        focusedPaneId: focusedFilePane()?.id ?? null,
        panes: [...state.tabs.values()].flatMap((tab) => [...tab.panes.values()]
          .filter((p) => p.kind === 'file')
          .map((p) => ({
            paneId: p.id, tabId: tab.id, mounted: p.el.isConnected,
            cwd: p.cwd, loading: !!p.loading, stale: !!p.stale,
            histLen: p.hist?.length ?? 0, histIdx: p.histIdx ?? -1,
            selections: p.selectedNames ?? [],
          }))),
      }),
      /// 任务中心探针(DOM 渲染结果,不暴露内部存储)
      fileTasks: () => ({
        badge: $('#rail-transfer-badge')?.textContent ?? null,
        badgeVisible: !$('#rail-transfer-badge')?.classList.contains('hidden'),
        popoverOpen: !$('#file-task-popover')?.classList.contains('hidden'),
        statusBarBtn: !$('#rail-transfers')?.classList.contains('hidden'),
        tasks: [...document.querySelectorAll('#file-task-list .fp-task')].map((row) => ({
          label: row.querySelector('.fp-task-label')?.textContent ?? '',
          // 状态文字在行首图标的 title;sub = 信息行(进度/速度/剩余,完成后大小/用时/位置)
          stage: row.querySelector('.fp-task-dot')?.title ?? '',
          dot: row.querySelector('.fp-task-dot')?.className.replace('fp-task-dot', '').trim() ?? '',
          sub: row.querySelector('.fp-task-info')?.textContent ?? '',
          subTitle: row.querySelector('.fp-task-info')?.title ?? '',
          bar: (() => {
            const fill = row.querySelector('.fp-task-bar:not(.hidden) > i');
            return fill ? (fill.dataset.pct || fill.style.width || null) : null;
          })(),
          actions: [...row.querySelectorAll('.fp-task-actions button')].map((b) => b.dataset.action + (b.disabled ? ':disabled' : '')),
        })),
      }),
      /// 任务中心操作:按标签(精确,其次包含)找任务行。'行' = 点整行;
      /// 取消/显示/打开/清除 = 点行尾对应按钮
      fileTaskClick: (label, action) => {
        const rows = [...document.querySelectorAll('#file-task-list .fp-task')];
        const text = (r) => r.querySelector('.fp-task-label')?.textContent ?? '';
        const row = rows.find((r) => text(r) === label) || rows.find((r) => text(r).includes(label));
        if (!row) return false;
        if (action === '行') { row.click(); return true; }
        const cls = { 取消: 'cancel', 显示: 'reveal', 打开: 'open', 清除: 'clear' }[action];
        const btn = cls && row.querySelector('.fp-task-' + cls);
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      },
      /// 内部拖拽(应用内复制):从 fromName 行按下,移动到 toName 目录行或
      /// 'pane:<index>'(第 N 个可见文件分屏空白处),松开 —— 完整走 pointer 事件链。
      fileDragTo: (fromName, toSpec) => {
        const paneRows = '.term-pane.file-pane .file-row';
        const fromRow = [...document.querySelectorAll(paneRows)]
          .find((r) => r.querySelector('.f-name')?.textContent === fromName);
        if (!fromRow) return { ok: false, why: 'no-source' };
        let target, tRect;
        if (typeof toSpec === 'string' && toSpec.startsWith('pane:')) {
          target = [...document.querySelectorAll('.term-pane.file-pane')][Number(toSpec.slice(5))];
        } else {
          target = [...document.querySelectorAll(paneRows)]
            .find((r) => r.querySelector('.f-name')?.textContent === toSpec);
        }
        if (!target) return { ok: false, why: 'no-target' };
        tRect = target.getBoundingClientRect();
        const r = fromRow.getBoundingClientRect();
        const sx = r.left + 20, sy = r.top + 6;
        const tx = tRect.left + Math.min(40, tRect.width / 2), ty = tRect.top + Math.min(12, tRect.height / 2);
        const pe = (type, x, y) => new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 7, pointerType: 'mouse', isPrimary: true, buttons: 1 });
        fromRow.dispatchEvent(pe('pointerdown', sx, sy));
        document.dispatchEvent(pe('pointermove', sx + 4, sy + 4));
        document.dispatchEvent(pe('pointermove', (sx + tx) / 2, (sy + ty) / 2));
        document.dispatchEvent(pe('pointermove', tx, ty));
        const ghostOk = !document.querySelector('.file-drag-ghost.deny');
        document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, pointerId: 7, pointerType: 'mouse', isPrimary: true }));
        return { ok: true, ghostOk };
      },
      /// 多选语义探针:直接驱动 selectEntries(与行 click 同一函数),
      /// 渲染结果经 .selected 类名断言 —— DOM dispatch 在长链路实例上偶发挂起,
      /// 语义测试不必依赖事件派发路径。index 省略 = 焦点分屏,否则第 N 个可见分屏。
      fileSelect: (idx, mods, paneIndex = null) => {
        import('../sftp.js').then((m) => {
          const elp = paneIndex == null
            ? document.querySelector('.term-pane.file-pane.focused') || document.querySelector('.term-pane.file-pane')
            : [...document.querySelectorAll('.term-pane.file-pane')][paneIndex];
          const pane = elp ? m.filePaneFromEl(elp) : null;
          const en = pane && pane.entries[idx];
          if (!pane || !en) return;
          m.selectEntries(pane, en, idx, mods || {});
        });
        return true;
      },
      /// 文件行右键菜单:按名字在列表里找行并派发真实 contextmenu 事件
      fileCtxMenu: (name) => {
        const rows = [...document.querySelectorAll('.term-pane.file-pane .file-row')];
        const row = rows.find((r) => r.querySelector('.f-name').textContent === name);
        if (!row) return null;
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 6 }));
        return [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => ({ label: b.querySelector('.ctx-label').textContent, disabled: b.disabled }));
      },
      ctxItemClick: (label) => {
        const btn = [...document.querySelectorAll('#ctx-menu .ctx-item')].find((b) => b.querySelector('.ctx-label').textContent === label);
        if (!btn) return false;
        btn.click();
        return true;
      },
      ctxMenuOpen: () => !$('#ctx-menu').classList.contains('hidden'),
      /// 注入 Tauri 拖放事件(与真机走同一条 onDragDropEvent 通道)。
      /// 用 event.emit 触发 webview 已注册的监听器 —— 测试因此覆盖的是真实链路,
      /// 而不是"手工调用上传函数"这种绕开事件绑定的假通过。
      fireDragDrop: (type, paths, pos) => {
        const payload = { position: pos || null };
        if (paths) payload.paths = paths;
        return window.__TAURI__.event.emit('tauri://drag-' + type, payload);
      },
      /// 拖拽上传提示条是否可见(拖到文件分屏上方时应出现)
      dropHintVisible: () => !!document.querySelector('.file-drop-hint:not(.hidden)'),
      // 关于弹窗:版本号的新家
      about: () => ({
        open: !$('#modal-about').classList.contains('hidden'),
        version: $('#about-version').textContent,
        platform: $('#about-platform').textContent,
      }),
      // 快捷键提示:断言按平台渲染(mac ⌘ / win·linux Ctrl)
      accelTitles: () => ({
        platform: window.nebula.platform,
        newtab: $('#btn-newtab').title,
        split: commandMenuItem('pane.split').key,
        // 关闭窗格的快捷键提示改在终端右键等菜单里显示,取同一份渲染结果
        closePane: commandMenuItem('workspace.close').key,
        hasDirectionMenus: !!$('#btn-split-left-right') || !!$('#btn-split-top-bottom'),
        zoom: (document.querySelector('.pane-zoom-btn') || {}).title || '',
      }),
      // 侧边栏底部:版本号与导入/导出均已移除(分别移入关于弹窗与侧栏「管理」菜单)
      footer: () => ({
        version: $('#app-version') ? $('#app-version').textContent : null,
        hasVersion: !!$('#app-version'),
        hasFingerprintBtn: !!$('#btn-fingerprints') && $('#btn-fingerprints').closest('.side-footer') !== null,
        // .side-footer 元素已整体移除:底部只剩快捷连接框
        text: document.querySelector('.side-footer') ? document.querySelector('.side-footer').textContent.trim() : '',
      }),
      // 顶层标题栏:各控件矩形、带拖拽属性的元素(须全在标题栏子树)、与二级区是否重叠
      titlebar: () => {
        const box = (el) => {
          if (!el || !el.getClientRects().length) return null;
          const r = el.getBoundingClientRect();
          return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) };
        };
        const bar = $('#titlebar');
        const hit = (a, b) => !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        const self = box(bar);
        const secondary = { tabbar: box($('#tabbar')), sidebar: box($('#sidebar')), aiHeader: box($('.ai-header')), statusbar: box($('#statusbar')) };
        return {
          bar: self,
          railHosts: box($('#rail-hosts')), railAi: box($('#rail-ai')), railMonitor: box($('#rail-monitor')),
          brand: box(bar.querySelector('.tb-brand')), traffic: box(bar.querySelector('.tb-traffic')),
          menubar: box($('#menubar')), winControls: box($('#win-controls')),
          dragRegions: [...document.querySelectorAll('[data-tauri-drag-region]')].map((el) => ({
            sel: el.id ? '#' + el.id : '.' + String(el.className).split(' ')[0], value: el.getAttribute('data-tauri-drag-region'), inTitlebar: bar.contains(el) })),
          overlaps: Object.entries(secondary).filter(([, r]) => hit(self, r)).map(([name]) => name),
          fullscreen: document.body.classList.contains('is-fullscreen'),
        };
      },
      // 窗格几何网格:用于断言"新增分屏后自动整理为均衡网格"
      paneGrid: () => {
        const panes = [...document.querySelectorAll('.term-pane')].map((p) => {
          const r = p.getBoundingClientRect();
          return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
        });
        const tops = [...new Set(panes.map((p) => p[1]))].sort((a, b) => a - b);
        const rows = tops.map((t) => panes.filter((p) => p[1] === t).length);
        const widths = panes.map((p) => p[2]);
        const heights = panes.map((p) => p[3]);
        // 逐行明细:同一行内的窗格应等宽、各行应等高(等分网格的判据)。
        // 注意"最后一行只放 1 个窗格"时它会占满整行 —— 宽度自然与上一行不同,
        // 这是 tmux 式 2+1 的常态,不是缺陷。
        const rowDetail = tops.map((t) => {
          const inRow = panes.filter((p) => p[1] === t);
          const ws = inRow.map((p) => p[2]);
          return { count: inRow.length, minW: Math.min(...ws), maxW: Math.max(...ws), h: inRow[0][3] };
        });
        return {
          count: panes.length,
          rows,
          cols: rows.length ? Math.max(...rows) : 0,
          rowDetail,
          // 行内等宽 / 行间等高;以及"最窄窗格"是否仍可用
          withinRowWidthSpread: rowDetail.length ? Math.max(...rowDetail.map((r) => r.maxW - r.minW)) : 0,
          acrossRowHeightSpread: rowDetail.length ? Math.max(...rowDetail.map((r) => r.h)) - Math.min(...rowDetail.map((r) => r.h)) : 0,
          minW: widths.length ? Math.min(...widths) : 0,
          minH: heights.length ? Math.min(...heights) : 0,
          widthSpread: widths.length ? Math.max(...widths) - Math.min(...widths) : 0,
          heightSpread: heights.length ? Math.max(...heights) - Math.min(...heights) : 0,
        };
      },
      // 终端缓冲状态:供 e2e 断言(回滚上限是否生效、内容是否送达)
      termBuffer: () => {
        const s = state.sessions.get(state.activeId);
        if (!s) return null;
        const b = s.term.buffer.active;
        return {
          scrollback: Number(s.term.options.scrollback),
          length: b.length,
          baseY: b.baseY,
        };
      },
      // 资源监控条:用给定采样值驱动**真实**渲染路径,并回报各元素几何。
      // 用于回归"数据不定长导致布局抖动" —— 断言不同取值下每个元素的 left/width 恒定。
      // 同时回报渲染文本:测试据此确认"值确实变了",否则几何不变可能只是没渲染出来的假通过。
      monitorProbe: (samples) => {
        const s = state.sessions.get(state.activeId);
        if (!s) return null;
        const ids = ['#mon-lat', '#mon-cpu', '#mon-mem-det', '#mon-disk-det', '#mon-rx', '#mon-tx', '#mon-spark-cpu', '#mon-note', '#mon-cpu-bar', '#mon-mem-bar'];
        const prev = state.metrics.get(state.activeId);
        const history = state.metricHistory.get(state.activeId);
        const out = [];
        for (const sample of samples) {
          state.metrics.set(state.activeId, { supported: true, sessionId: state.activeId, ...sample });
          // 固定历史:sparkline 方格数随采样增长会独立改变自身宽度,先隔离这一变量
          state.metricHistory.set(state.activeId, new Array(16).fill(sample.cpuPct == null ? 0 : sample.cpuPct));
          renderMonitorBar();
          const geo = {};
          for (const id of ids) {
            const el = document.querySelector(id);
            if (!el) continue;
            const r = el.getBoundingClientRect();
            geo[id] = [Math.round(r.left * 10) / 10, Math.round(r.width * 10) / 10];
          }
          // 状态栏(监控块的容器)几何:高度变化说明整行折了;行尾按钮的位置
          // 更能说明"监控是否把按钮挤走"——监控数据变化绝不该推动按钮。
          const bar = document.querySelector('#monitor-bar');
          const br = bar.getBoundingClientRect();
          const sb = document.querySelector('#statusbar');
          const btns = ['#btn-session-more', '#btn-disconnect', '#btn-reconnect']
            .map((id) => document.querySelector(id))
            .filter((e) => e && !e.classList.contains('hidden'))
            .map((e) => Math.round(e.getBoundingClientRect().right * 10) / 10);
          geo.__bar = [
            Math.round(sb.getBoundingClientRect().height * 10) / 10,
            sb.scrollWidth - sb.clientWidth,
            Math.round(br.width * 10) / 10,
            btns,
          ];
          // 渲染文本:证明这次采样真的反映到了界面上
          geo.__text = { cpu: $('#mon-cpu').textContent, mem: $('#mon-mem-det').textContent, disk: $('#mon-disk-det').textContent, rx: $('#mon-rx').textContent, tx: $('#mon-tx').textContent, lat: $('#mon-lat').textContent, note: $('#mon-note').textContent };
          out.push(geo);
        }
        if (prev === undefined) state.metrics.delete(state.activeId); else state.metrics.set(state.activeId, prev);
        if (history === undefined) state.metricHistory.delete(state.activeId); else state.metricHistory.set(state.activeId, history);
        return out;
      },
  };
}

