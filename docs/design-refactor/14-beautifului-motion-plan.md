# NebulaShell × BeautifulUI 动效与微交互架构实施计划

> **状态**：架构定稿，供 Batch A / B / C 并行开发与阶段门禁（Stage-Gate）验收。  
> **前置基线**：D0 动效 token（`--dur-1..4`、`--ease-out-expo/in-out/spring`）、D1 浮岛分层、全前端模块 `≤ 600` 行与 `0` 循环依赖、`test:unit` 1,257/1,257、`lint:css --strict` 0/0/0、`token-contrast` 48/48 全部通过。  
> **参考源**：`https://www.beautifului.dev/` 27 组件提取源码（重点转译 `LoadingState`、`ThinkingState`、`ToolChips`、`TaskRows`、`CodeBlock`、`ApprovalExpired`、`SidebarNav`、`SelectionActions`、`CredentialSetup`、`GlideMenu`、`Fold`）为纯原生 ES Modules + CSS Tokens。  
> **范围边界**：本文仅定义技术架构、Token 增量、无冲突并行分工与可量化门禁，不动生产代码。

---

## 0. 全局硬约束与存量测试契约（所有作者必读）

任何批次、任何轨道均不得突破以下红线：

1. **纯原生栈，零外部依赖**：仅使用原生 ES Modules + CSS Custom Properties + 浏览器原生 API（CSS Grid、CSS Animations、Web Animations API `el.animate()`、`ResizeObserver`、`inert`），不引入 React/Framer Motion/Tailwind/任何 npm 运行时依赖。
2. **终端与性能护栏**：
   - 严禁触碰 xterm.js canvas 绘制路径（不对终端加 `filter`/`backdrop-filter`/圆角裁切）。
   - `backdrop-filter` 全站仅允许 `.palette-modal` 使用（`lint-css-contract.mjs` `[no-rogue-backdrop]` 硬拦截）。
   - 常驻面板/高频 hover 仅动合成层属性（`transform`/`opacity`），`nb-fold` 折叠仅作用于低频展开容器（CSS `grid-template-rows: 0fr → 1fr`）。
3. **模块体积与依赖健康**：
   - 每个生产 JS 文件严格 **`≤ 600` 行**；所有新增纯算法（词级 diff、凭据粘贴分类）放 `src/shared/`，所有可复用 DOM/动效原语拆独立子模块，严禁把已接近上限的文件（`ctx-menu.js` 571 行、`turn-dom.js` 569 行、`confirm-cards.js` 560 行、`monitor/charts.js` 550 行、`hosts/sidebar.js` 546 行、`cloud.js` 541 行）撑破 600 行。
   - 全仓 `src/` **0 循环依赖**；自由标识符必须声明/导入或位于 `tests/no-undefined-imports.test.mjs` 的 `GLOBALS` 白名单内（注意 `DOMRect`、`Animation`、`KeyframeEffect` **不在**白名单，使用 `el.getBoundingClientRect()` 和 `el.animate(...)` 即可）。
4. **CSS 静态契约（`node scripts/lint-css-contract.mjs --strict` 必须保持 `error 0 / warn 0 / info 0`）**：
   - **全局唯一 `:root`（`[single-root]`）**：所有新 token 只能追加进 `src/styles/tokens.css` 的 `:root, [data-theme="nebula"]` 并同步在 `[data-theme="light"]` 镜像色值/阴影。
   - **全局唯一 `@media (prefers-reduced-motion: reduce)`（`[single-reduced-motion]`）**：全站唯一兜底块位于 `src/styles/modals-model-config.css:328`。**严禁**在其他 CSS 文件新增第二个 `prefers-reduced-motion` 块！所有新动效降级规则统一追加至该块内。
   - **零字面量**：组件 CSS 禁止写颜色字面量（用 `var(--*)` / `color-mix()`）、字号字面量（用 `var(--fs-*)`）、裸圆角（用 `var(--radius-*)` / `0` / `50%` / `calc(var(--radius-*) - Npx)`）、裸 `z-index`（用 `var(--z-*)` / `0` / `auto`）、裸时长/缓动（用 `var(--dur-*)` / `var(--ease-*)`；仅 `infinite` 动画及 `0s`/`none`/`linear`/`step-*` 豁免）。
   - **JS 写入的 CSS 变量（`[token-undefined]`）**：仅 `--x, --y, --s, --delay, --i, --n` 在未定义时豁免。其他 JS 运行时坐标变量（如 `--glide-y`、`--glide-h`、`--glide-o`、`--seg-x`、`--seg-w`、`--seg-o`）**必须在 CSS 规则中声明默认值**（例如写在 `.nb-glide-layer` / `.nb-seg-thumb` 或 `:root` 内），避免触发 `token-undefined`；且避免在 `transition`/`animation` 属性内对 `var(--x, 180ms)` 写字面时长回落（`lint-css-contract.mjs` 的正则仅剥离无回落的 `var(--name)`）。
   - **Token 对比度（`node scripts/token-contrast.mjs` 必须保持 `48/48 ✓ 全部达标`）**：不得修改既有被体检的基础表面/正文/按钮色值（`--canvas/--bg/--panel/--bg2/--field/--text/--muted/--accent/--danger/--btn-primary-*/--btn-danger-text/--ok-color/--accent2/--warn-text`）。
5. **焦点规范与图标/菜单守卫**：
   - `tests/focus-spec.test.mjs`：任何组件 `:focus`/`:focus-visible` 规则**不得**声明可见 `outline`（仅允许全局 `:where(button, ...):focus-visible` 的内嵌 `2px solid var(--focus-ring, var(--accent)); outline-offset: -2px`）；保留 `.btn.primary`/`.btn.danger` 的 `--focus-ring: color-mix(...)`。
   - `tests/icons-registry.test.mjs`：所有 `icon('name')` 与 `data-icon="name"` 必须注册在 `src/shared/icons.js` 的 `ICONS`（导出 `ICON_NAMES`）。
   - `tests/menu-conventions.test.mjs`：禁止在 `src/modules/**/*.js` 的 `label:` 字面量中出现 `...`（三个点），`…` 仅允许单个且在结尾；`src/index.html` 禁止 `<button>` 嵌套 `<button>`；所有 `data-command` 必须命中已注册命令。
6. **Node VM 单元测试环境的关键陷阱（必须提前规避）**：
   - **`interaction-ux.test.mjs` / `overlay-system.test.mjs` 的同步关闭断言**：VM 假 DOM 没有 CSS 动画引擎，不触发 `animationend`/`transitionend`，无 `el.getAnimations`，且 `interaction-ux.test.mjs` 中 `requestAnimationFrame` 为 `undefined`。因此 **A3 退出动效原语 `runExitTransition` 必须检测真实动画存在性**（仅在 `typeof el.getAnimations === 'function' && !prefersReducedMotion()` 且确实有运行中动画时延迟隐藏/移除；VM 与减弱动态下**同步立即**执行 `.classList.add('hidden')` / `.remove()`）。
   - **`ai-ux.test.mjs` 的 `.hidden === true` 断言**：现有单测直接断言 `foldBody.hidden === true`、`panel.hidden === true`、`#cloud-account-form.classList.contains('hidden')`。因此 **A1 `nb-fold` 必须同时维护原生 `hidden`（或 `.hidden`）与 `inert` 属性，并在 CSS 中以 `.nb-fold[hidden] { display: grid; }` / `.nb-fold.hidden { display: grid !important; }` 覆盖默认 `display: none`**，让 `grid-template-rows: 0fr → 1fr` 动画生效的同时 100% 兼容所有存量布尔断言！
   - **`ai-ux.test.mjs` 的 `.ai-live-steps-label` 精确文案断言**：单测断言 `.ai-live-steps-label.textContent === '正在执行 · 已完成 2 步'`。因此 **B1 的实时耗时计时器必须作为独立兄弟节点 `<span class="ai-live-steps-timer">`**，严禁拼进 `.ai-live-steps-label`。
   - **`p0-contract.test.mjs`**：保留 `.ai-spinner` 与 `ai-pick-spin`（用于范围选择器连接态）；B1 新微加载器使用独立类名 `.nb-pixel-loader`。
   - **`e2e/ui.e2e.mjs:3445`**：存量 E2E 会直接调用 `document.querySelector('#ai-explain-bubble').click()`。B4 将 `#ai-explain-bubble` 升级为含 3 个按钮的工具条 `<div role="toolbar">` 时，**在容器自身监听点击：若 `e.target === bubble` 则默认触发主动作「解释」**，并保留 `.show` 显隐类名。

---

## 1. Batch A：通用原语与弹窗/菜单手感（Universal Primitives & Modal/Menu Feel）

### 1.1 设计规格

#### A1：`nb-fold` CSS Grid 平滑折展原语
借鉴 BeautifulUI `Fold`（`CredentialSetup` / `ThinkingState` / `ToolChips`）：
- **结构约定**：
  ```html
  <div class="... nb-fold" data-open="false" hidden inert>
    <div class="nb-fold-inner">
      <!-- 原有内容（padding / border / margin 全部放内层，保证 0fr 时外层视觉高度严格为 0px） -->
    </div>
  </div>
  ```
- **CSS 机制（`src/styles/animations.css`）**：
  - 闭合态：`display: grid; grid-template-rows: 0fr; opacity: 0; visibility: hidden; pointer-events: none;`
  - 展开态（`[data-open="true"]`）：`grid-template-rows: 1fr; opacity: 1; visibility: visible; pointer-events: auto;`
  - 兼容存量 `[hidden]` / `.hidden`：`.nb-fold[hidden], .nb-fold.hidden { display: grid !important; }`（折叠态高度 0、不可见、不可点、`inert` 不可聚焦，且保留 `el.hidden === true` / `el.classList.contains('hidden')` 语义）。
  - 过渡分离（符合 D 方向 P2 规则）：展开用 `grid-template-rows var(--dur-fold) var(--ease-out-expo), opacity var(--dur-fold) var(--ease-out-expo), visibility 0s linear 0s`；收起用 `grid-template-rows var(--dur-fold) var(--ease-in-out), opacity var(--dur-exit) var(--ease-in-out), visibility 0s linear var(--dur-fold)`。
  - `.nb-fold > .nb-fold-inner { min-height: 0; overflow: hidden; }`（内层保留自身 padding，绝不裁切内部控件的焦点环）。
- **JS 原语（`src/modules/core/motion.js` → `core.js` 重导出）**：
  - `setFoldOpen(el, open, { useHiddenClass = false } = {})`：同步设置 `el.dataset.open = open ? 'true' : 'false'`、`el.inert = !open`；若 `useHiddenClass` 为真则同步 `el.classList.toggle('hidden', !open)`，否则同步 `el.hidden = !open`。
- **6 处接入目标**：
  1. **AI 思考折叠块**（`.ai-thinking`）：`src/modules/ai/stream.js` 将 `.ai-thinking-text` 外包 `.nb-fold`（保留 `.ai-thinking-text` 内部节点及选择器，去掉 `display: none/block` 硬切）；`src/styles/ai-chat.css` 迁移边框/内距至内层。
  2. **AI 回合折叠区**（`.ai-turn-fold-body`）：`src/modules/ai/turn-dom.js` 的 `buildTurnFoldFragment` 让 `.ai-turn-fold-body` 挂 `.nb-fold`，汇总行与 `.ai-step-list` 放 `.nb-fold-inner`（`foldBody.querySelector(...)` 与 `foldBody.hidden` 100% 保持）；`src/styles/ai-step-detail.css` 迁移上下分隔线与内距至 `.ai-turn-fold-body > .nb-fold-inner`。
  3. **AI 步骤二级详情面板**（`.ai-step-detail-panel`）：同时覆盖历史回放（`src/modules/ai/turn-dom.js`）与实时步骤（`src/modules/ai-agent-ui/step-adapter.js`），面板自身为 `.nb-fold`，内部 `.nb-fold-inner` 承载卡片底色/描边/内距（外层 `margin` 随 `[data-open="true"]` 展开）；`src/styles/ai-step-detail.css`。
  4. **AI 确认卡主机选择器**（`.ai-confirm-host-pick`）：`src/modules/ai-agent-ui/confirm-cards.js` 使用 `setFoldOpen(hostPickEl, nextOpen)`，`hostPickEl` 内层包 `.nb-fold-inner` 承载 `padding`/`border`/`background`；`src/styles/ai-turn-model.css`。
  5. **监控手动断开分组**（`.mon-manual-group`）：`src/modules/monitor/cards.js` 始终渲染 `<div class="mon-manual-fold nb-fold" data-open="${expanded}" ${expanded ? '' : 'hidden inert'}><div class="nb-fold-inner"><div class="mon-manual-subgrid">...</div></div></div>`（点切换时如仅改变展开态优先原地 `setFoldOpen` 避免整网重建丢失动画，重绘时保持 `data-open` 同步）；`src/styles/right-panel-monitor.css` 同步箭头旋转过渡。
  6. **云账号内联表单**（`#cloud-account-form`）：`src/index.html` 给 `#cloud-account-form` 加 `.nb-fold` 并将内部元素包进 `<div class="nb-fold-inner">`，`src/modules/cloud.js` 改走 `setFoldOpen(form, open, { useHiddenClass: true })`，保持 `.hidden`、`.inline` 与 `parentElement` 为 `.cloud-account-row` 的探针契约（`e2e-ui-probes.js:51-53`）；`src/styles/modals-misc.css` 把 padding/border 移至 `.nb-fold-inner`。

#### A2：`bindGlideHighlight` 单滑块悬停/键盘高亮原语
借鉴 BeautifulUI `GlideMenu`（`SidebarNav` / `ApprovalCard` / `RecordsTable`）：
- **模块**：新建 `src/modules/core/glide.js`（预计 ~130 行），经 `src/modules/core.js` 重导出 `bindGlideHighlight`。
- **API 设计**：
  ```js
  // 返回控制器 { moveTo(itemEl, opts), hide(), sync(), destroy() }
  export function bindGlideHighlight(container, {
    itemSelector,                 // 如 '.ctx-item:not([aria-disabled="true"])'
    activeSelector = null,        // 键盘激活项选择器，如 '.pal-row.active'
    layerClass = 'nb-glide-layer',
    insetX = 0,                   // 左右内缩 px（如侧栏列表 8px）
    trackFocus = true,            // focusin 跟随键盘焦点
    trackHover = true,            // pointerover / mouseover 跟随悬停
    hideOnLeave = true,           // pointerleave 隐藏（列表有 active 项时可回落或隐去）
  } = {})
  ```
- **核心实现要点**：
  - 在 `container` 内懒创建单个 `<div class="nb-glide-layer" aria-hidden="true">`（非 `<button>`，**不污染 `querySelectorAll('button')` 与 `.ctx-item` 计数**），`container` 挂 `.nb-glide-host`（`position: relative`），列表项位于 `z-index: var(--z-base)`，滑块位于 `z-index: 0`、`pointer-events: none`。
  - 使用 `item.offsetTop` / `item.offsetHeight`（相对 `container`，自动适配 `container` 内部滚动 `scrollTop` 而不受 `getBoundingClientRect` 滚动偏移漂移；当 `offsetParent !== container` 时降级用 `rect.top - hostRect.top + container.scrollTop`）。
  - 首次进入（`opacity: 0 → 1`）：先关闭位移过渡（`data-ready="false"`）瞬移到目标项坐标，下一帧（`requestAnimationFrame` 可用时）置 `data-ready="true"` 再淡入，彻底消除「从 `(0,0)` 飞进来」的穿帮；在同容器项之间移动时由 `transform: translateY(var(--glide-y))` + `height: var(--glide-h)` 平滑滑移（`var(--dur-glide) var(--ease-glide)`）。
  - 绑定采用 `WeakMap` 防重复绑定，并兼容 DOM 子节点动态重绘（`render()` 重建列表时若清掉了 `.nb-glide-layer`，下次 `moveTo()`/`sync()` 自动重建；`destroy()` 完整移除监听）。
- **6 处接入目标**：
  1. **`#ctx-menu` / `#ctx-sub`**：`src/modules/core/ctx-menu.js` 对 `.menu-items-host` 绑定 `bindGlideHighlight`（`itemSelector: '.ctx-item:not([aria-disabled="true"])'`，`trackFocus: true`）；`src/styles/workspace-menus.css` 在 `.nb-glide-host` 下关闭项自身 `:hover` 背景（保留 `[aria-expanded="true"]` 与 `.accent` 竖条）。
  2. **`#palette-list`**：`src/modules/palette.js` 在 `bindPalette` 绑定，`render()` / `setActive()` 调用 `glide.sync()` 跟随键盘上下键与 `mousemove`；`src/styles/modals-misc.css` 由滑块承接高亮底色（`.pal-row.active` 仅改字色与高亮层 `--glide-active-bg`）。
  3. **`.ai-mention-pop`**：`src/modules/ai-composer/popovers.js` 绑定，键盘上下与悬停同步滑块；`src/styles/ai-tools.css`。
  4. **`.ai-model-menu` / `.ai-mode-menu`**：`src/modules/ai/models-menu.js`（`#ai-model-menu-list`）与 `src/modules/ai-agent-ui/mode-picker.js`（`#ai-mode-menu-list`）绑定；`src/styles/ai-turn-model.css`。
  5. **`.ai-drawer-list`**：`src/modules/ai/drawer.js` 绑定（`itemSelector: '.ai-drawer-row'`）；`src/styles/right-panel.css` 保持 `.ai-drawer-row.active` 左侧 2px accent 竖条清晰可见。
  6. **`#host-list` hover**：`src/modules/hosts/sidebar.js` 对 `#host-list` 绑定（`itemSelector: '.host-item'`，`insetX: 8`，`layerClass: 'nb-glide-layer host-glide-layer'`）；`src/styles/sidebar.css` 保持 `#host-list::before`（`z-index: var(--z-indicator)`）作为活动主机的左侧蓝条，悬停滑块置于 `z-index: 0`、`.host-item` 位于 `z-index: var(--z-base)`，两者零冲突，且 hover 行尾 `.host-actions` 渐隐背景仍取 `--row-hover`/`--row-active` 与滑块同色。

#### A3：模态、浮层、Toast、抽屉平滑退场 + 统一按压反馈 + 双环浮层海拔
- **退场原语 `runExitTransition(el, closingClass, onDone)`**（`src/modules/core/motion.js`）：
  - 防重入：通过 `WeakMap` 记下正在退场的定时/回调；若在退场期间重新打开，立即取消退场并移除 `closingClass`。
  - **浏览器 vs VM 安全分流**：
    - 当 `prefersReducedMotion()` 为真，或 `typeof el.getAnimations !== 'function'`（Node VM 单测环境），或加完 `closingClass` 后 `el.getAnimations({ subtree: true }).length === 0` 时，**同步立即**执行 `el.classList.remove(closingClass); onDone();`。
    - 在真实浏览器且存在运行中的退出动画时，监听 `Promise.allSettled(anims.map((a) => a.finished))`（外加兜底超时 `260ms`）后执行 `onDone()`。
- **模态弹窗**：`src/styles/modals-model-config.css` 已有进入动画（`.modal:not(.hidden)` `fade-in` + `.modal-card` `card-in`），补充 `.modal.is-closing`（`fade-out var(--dur-exit) var(--ease-in-out) forwards`）与 `.modal.is-closing .modal-card`（`card-out var(--dur-exit) var(--ease-in-out) forwards`）；`src/modules/core/modal-dialogs.js` 在 `closeModal` 中先释放焦点/栈状态或按安全分流执行退出动效（注意：若 `openModal` 立刻重开同一 modal，必须先取消其 `is-closing`）。
- **浮层 / Toast / 抽屉退场**：
  - `src/modules/popover.js`（`close` 回调）、`src/modules/core/ctx-menu.js`（`closeCtxMenu`/`closeCtxSubmenu`）、`src/modules/core/base.js`（`toast` 自动/点击关闭）、`src/modules/ai/drawer.js`（`closeAiDrawer`）统一经 `runExitTransition` 驱动 `.is-closing`（`pop-out` / `pop-out-up` / `pop-out-right` / `toast-out` / `drawer-out-right`）。
- **统一 `:active` 按压缩放**：
  - `src/styles/base-controls.css` 与 `src/styles/animations.css`：将 `.btn:active:not(:disabled)` 统一引用 `transform: scale(var(--press-scale))`（`0.97`）；并将相同按压手感统一覆盖到高频触发器与胶囊（`.ai-scope-trigger`、`.ai-model-trigger`、`.ai-mode-trigger`、`.ai-context-trigger`、`.host-group-chip`、`.rp-tab`、`.rp-mon-range-btn`、`.rp-mon-sort-btn`、`.ai-subbar-toggle`、`.ai-subbar-new`、`.ai-ask-pick`、`.ai-notice-act`、`.ai-step-copy-btn`、`.toast-action`、`#btn-newtab`、`#btn-tab-list`），小图标按钮使用 `var(--press-scale-sm)`（`0.94`）。
- **双环浮层海拔（Dual-Ring Popover Elevation）**：
  - 升级 `src/styles/tokens.css` 中的 `--shadow-pop`（所有 `--menu-shadow` / `--shadow-popover` / `--shadow-overlay` 均已指向它），暗色增加 `0 0 0 1px` 极细外环 + `inset 0 1px 0` 顶缘高光，亮色增加 Crisp `0 0 0 1px` 外框环 + 柔阴影，浮层轮廓在深/浅底板上均锐利分层。

### 1.2 Batch A 新增 Token（`src/styles/tokens.css`）

| Token | 暗色（`:root, [data-theme="nebula"]`） | 亮色（`[data-theme="light"]`） | 用途 |
|---|---|---|---|
| `--dur-fold` | `240ms` | *(继承 `:root`)* | `nb-fold` Grid 展开/收起时长 |
| `--dur-glide` | `160ms` | *(继承 `:root`)* | `bindGlideHighlight` 滑块移动时长 |
| `--dur-exit` | `120ms` | *(继承 `:root`)* | 模态/浮层/Toast/抽屉退场时长（快收不拖沓） |
| `--ease-glide` | `cubic-bezier(0.2, 0, 0, 1)` | *(继承 `:root`)* | 滑块顺滑跟随曲线（对齐 BUI `GlideMenu`） |
| `--press-scale` | `0.97` | *(继承 `:root`)* | 按钮/胶囊/触发器统一按压缩放比 |
| `--press-scale-sm` | `0.94` | *(继承 `:root`)* | 22–30px 小型图标按钮按压缩放比 |
| `--glide-bg` | `var(--surface-hover)` | `var(--surface-hover)` | 菜单/列表悬停滑块底色 |
| `--glide-host-bg` | `var(--row-hover)` | `var(--row-hover)` | `#host-list` 悬停滑块底色（与行尾渐变同源） |
| `--glide-active-bg` | `var(--active-bg)` | `var(--active-bg)` | 键盘激活态滑块底色（如命令面板） |
| `--shadow-pop` *(更新)* | `0 0 0 1px rgba(255, 255, 255, 0.09), 0 10px 30px rgba(0, 0, 0, 0.52), 0 2px 6px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.06)` | `0 0 0 1px rgba(31, 35, 40, 0.08), 0 10px 28px rgba(31, 35, 40, 0.12), 0 2px 6px rgba(31, 35, 40, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.7)` | 全站菜单/锚定浮层双环海拔阴影 |

> 注：`.nb-glide-layer` 内部声明 `--glide-y: 0px; --glide-h: 0px; --glide-o: 0;`，以满足 `[token-undefined]` 门禁。

### 1.3 Batch A 文件清单与无冲突并行轨道划分

采用 **两波执行（Wave A0 → Wave A1）**：Wave A0 由 1 名作者先落共享 token 与底座原语；Wave A1 的 3 名作者完全并行，**文件集合严格两两不相交**。

| 波次 / 轨道 | 独占文件（新建 / 修改） | 行数预算校验 |
|---|---|---|
| **Wave A0：`track-a0-core`**（前置底座 + A3） | **新建**：`src/modules/core/motion.js` (~110 行)、`src/modules/core/glide.js` (~140 行)、`tests/motion-primitives.test.mjs`<br>**修改**：`src/styles/tokens.css`、`src/styles/animations.css`、`src/styles/modals-model-config.css`、`src/styles/base-controls.css`、`src/styles/toast.css`、`src/modules/core.js` (8→11 行)、`src/modules/core/base.js` (194→~210 行)、`src/modules/core/modal-dialogs.js` (478→~500 行)、`src/modules/popover.js` (117→~135 行) | 全部 ≤ 500 行 |
| **Wave A1：`track-a1-ai`**（AI 折展 + AI 菜单/抽屉滑块与退场） | **修改 JS**：`src/modules/ai/stream.js` (515→~530 行)、`src/modules/ai/turn-dom.js` (569→~585 行)、`src/modules/ai-agent-ui/step-adapter.js` (478→~490 行)、`src/modules/ai-agent-ui/confirm-cards.js` (560→~570 行)、`src/modules/ai-composer/popovers.js` (340→~355 行)、`src/modules/ai/models-menu.js` (418→~435 行)、`src/modules/ai-agent-ui/mode-picker.js` (308→~325 行)、`src/modules/ai/drawer.js` (372→~395 行)<br>**修改 CSS**：`src/styles/ai-chat.css`、`src/styles/ai-step-detail.css`、`src/styles/ai-tools.css`、`src/styles/ai-turn-model.css`、`src/styles/right-panel.css` | 全部 ≤ 585 行 |
| **Wave A1：`track-a1-menus-hosts`**（右键菜单 + 主机列表滑块） | **修改 JS**：`src/modules/core/ctx-menu.js` (571→~590 行)、`src/modules/hosts/sidebar.js` (546→~562 行)<br>**修改 CSS**：`src/styles/workspace-menus.css`、`src/styles/sidebar.css` | 全部 ≤ 590 行 |
| **Wave A1：`track-a1-modals-mon`**（命令面板 + 云表单 + 监控折展） | **修改 HTML/JS**：`src/index.html`（仅 `#cloud-account-form` 内层 `.nb-fold-inner`）、`src/modules/palette.js` (265→~282 行)、`src/modules/cloud.js` (541→~555 行)、`src/modules/monitor/cards.js` (326→~342 行)<br>**修改 CSS**：`src/styles/modals-misc.css`、`src/styles/right-panel-monitor.css` | 全部 ≤ 555 行 |

### 1.4 Stage-Gate A 验收标准

1. **新增单测（`tests/motion-primitives.test.mjs`）**：
   - `setFoldOpen(el, true/false)` 正确同步 `data-open`、`inert`、`hidden`（以及 `useHiddenClass: true` 时的 `.hidden`）。
   - `bindGlideHighlight` 创建单个非 `<button>` 的 `aria-hidden="true"` 滑块节点、在悬停与 `focusin` 间更新 `--glide-y`/`--glide-h`/`--glide-o`、子项重建后自恢复、`destroy()` 清空监听且不泄漏。
   - `runExitTransition` 在 VM 环境（无 `getAnimations`）与 `prefers-reduced-motion: reduce` 下**同步**回调 `onDone()`；在模拟运行中 `Animation` 时等待 `finished` 后回调，重开时取消旧退出。
2. **静态门禁全绿**：
   - `node --experimental-vm-modules --test tests/*.test.mjs src/modules/*.test.mjs src/shared/*.test.mjs e2e/*.test.mjs`：**0 fail**（1,257 + Batch A 新增单测全部通过，含 `overlay-system`、`interaction-ux`、`menu-conventions`、`focus-spec`、`icons-registry`、`no-undefined-imports`、`p0-contract`）。
   - `node scripts/lint-css-contract.mjs --strict`：**error 0 / warn 0 / info 0**。
   - `node scripts/token-contrast.mjs`：**48/48 ✓ 全部达标**。
   - `node build.mjs`：**PASS**；所有被修改/新增 JS 文件行数 **`≤ 600`**。
3. **无头 Chromium CDP 实测（DOM + 计算样式）**：
   - **A1**：点击展开/收起 6 处 `nb-fold` 容器，验证收起态 `getComputedStyle(el).gridTemplateRows === '0px'`、`opacity === '0'`、`el.inert === true`、键盘 `Tab` 无法落入内部控件；展开态 `gridTemplateRows !== '0px'`、`opacity === '1'`、`el.inert === false`。
   - **A2**：在 `#ctx-menu`、`#palette-list`、`.ai-mention-pop`、`.ai-model-menu`、`.ai-mode-menu`、`.ai-drawer-list`、`#host-list` 上依次移动指针与方向键，验证每容器仅存在 **1 个** `.nb-glide-layer` 且 `--glide-y` 随目标项 `offsetTop` 变化，`#host-list::before` 激活竖条仍可见。
   - **A3**：打开并关闭模态/浮层/Toast/AI 抽屉，验证 `--shadow-pop` 含双环 `0 0 0 1px` 阴影、高频按钮 `:active` 计算样式 `transform` 为 `matrix(0.97, ...)`（小图标为 `0.94`）。
4. **`prefers-reduced-motion: reduce` 检查**：启用 CDP `Emulation.setEmulatedMedia({ features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })`，验证所有 `nb-fold`、`nb-glide-layer`、模态/浮层过渡与动画时长降为 `0.01ms`（即时完成），且展开/选中状态完全可见。
5. **焦点环与暗/亮双主题视觉截图**：采集暗色 + 亮色 PNG（右键菜单、命令面板、主机列表悬停、云账号折叠表单展开、AI 折叠回合展开），肉眼核验无双层焦点环、无边框残影、无裁切。

---

## 2. Batch B：AI 核心体验与终端选区工具条（AI Core Experience & Terminal Selection Bar）

### 2.1 设计规格

#### B1：3×3 像素波前微加载器 + `shimmer-text` + 实时 `tabular-nums` 计时器
借鉴 BeautifulUI `LoadingState`（`01-comp_1.tsx`）与 `ThinkingState`（`02-comp_2.tsx`）：
- **微加载器工厂（`src/modules/ai/loader.js`，新建 ~70 行）**：
  - `createPixelLoader({ variant = 'drive' } = {})`：构建 `<span class="nb-pixel-loader" data-variant="drive|dots" aria-hidden="true">`，内含 9 个 `<span>`（3×3 Grid，`grid-template-columns: repeat(3, 3.5px)`，`gap: 1.5px`，总尺寸 ~13.5×13.5px，完美匹配 13–14px 行内图标槽）。
  - **纯 CSS 波前动画**：采用 `chevron` 波前公式 `delay = (col + Math.abs(row - 1)) * 90ms`（写入行内 `--delay` —— 已在 `JS_INLINE_VARS` 白名单内），配合 `@keyframes pixel-on { 0%, 100% { opacity: 0.15; } 18%, 42% { opacity: 1; } 62% { opacity: 0.15; } }`，`animation: pixel-on var(--dur-pixel) var(--ease-in-out) var(--delay) infinite`。
  - `drive` 变体为微圆角方块（`border-radius: calc(var(--radius-xs) - 3px)` = 1px），`dots` 变体为正圆点（`border-radius: 50%`）。
  - 减弱动态下（单一 `prefers-reduced-motion` 块内）：`.nb-pixel-loader > span { animation: none; opacity: 0.55; }`（静置可见，计时器照常走表）。
- **`shimmer-text` 扫光文字（`src/styles/animations.css`）**：
  - `.nb-shimmer-text`：`background-image: linear-gradient(90deg, var(--shimmer-fg) 35%, var(--shimmer-hi) 50%, var(--shimmer-fg) 65%); background-size: 200% 100%; -webkit-background-clip: text; background-clip: text; color: transparent; animation: shimmer-text var(--dur-shimmer) linear infinite;`。
  - `@keyframes shimmer-text { from { background-position: 150% 0; } to { background-position: -50% 0; } }`。
  - 减弱动态下还原为实色文字：`background: none; color: var(--muted); -webkit-text-fill-color: currentColor; animation: none;`。
- **实时 `tabular-nums` 计时器（`src/modules/ai/loader.js`）**：
  - `formatElapsed(ms)`：`< 60s` 格式化为 `0.0s`（0.1s 精度），`≥ 60s` 为 `1m 02.3s`；`startElapsedTimer(el, startedAt)` 以 `100ms` 节拍更新，并在 `el.isConnected === false` 时自动 `clearInterval` 防止定时器泄漏（返回 `stop()` 句柄）。
- **两处接入点**：
  1. **AI Pending 气泡**（`src/modules/ai/stream.js`）：`markBubblePending` 用 `createPixelLoader({ variant: 'drive' })` 替换 `.ai-spinner`，文案 `<span class="ai-pending-label nb-shimmer-text">正在思考…</span>` + 独立 `<span class="ai-pending-timer">`（`font-family: var(--font-mono); font-variant-numeric: tabular-nums;`）；保留对 `AI_PENDING_HINT_AFTER_SEC` 的兼容语义并在 `markBubbleStreaming` / `clearBubbleState` 停表清理；思考胶囊封存时（`.ai-thinking:not(.streaming) .ai-thinking-label`）触发轻 `fade-in` 落定交叉淡入。
  2. **`.ai-live-steps-head`**（`src/modules/ai/live-steps.js`）：将原 `.ai-live-steps-dot` 升级为内嵌 `createPixelLoader({ variant: 'dots' })`（`data-awaiting="true"` 时冻结高亮 `--warn`）；运行中给 `.ai-live-steps-label` 挂 `.nb-shimmer-text`（等待确认时撤掉扫光）；在 `.ai-live-label-short` 后追加独立兄弟 `<span class="ai-live-steps-timer">`，**绝对不改动 `.ai-live-steps-label.textContent`**（保全 `ai-ux.test.mjs:3558-3594`）；回合收口 `.ai-turn-fold-head` 挂 `.is-settled` 类执行轻 `fade-in` 交叉淡入。

#### B2：AI 步骤行图标↔箭头交叉淡入 + `fade-up` 入场 + 左侧时间线轨道 + 多文件编辑 Diff Chips 悬浮预览
借鉴 BeautifulUI `ToolChips`（`07-comp_7.tsx`）与 `ThinkingState`（`02-comp_2.tsx`）：
- **图标 ↔ 箭头交叉淡入**：
  - 在 `src/modules/ai/turn-dom.js`（历史）与 `src/modules/ai-agent-ui/step-adapter.js`（实时）的步骤头左侧 `.ai-step-icon` 槽内叠加工具图标 `.ai-step-ico-tool` 与指示箭头 `.ai-step-ico-chev`（`chevronDown`, 12px，收起时 `rotate(-90deg)`，展开时 `rotate(0deg)`）；行尾旧 `.ai-step-chev` 保留节点以兼容历史选择器但设为仅占位或折叠态退居左侧（注：运行态 `.ai-step-stop` 仍占行尾 18×18 槽位不动）。
  - 交互态（`src/styles/ai-tools.css`）：常态显示工具图标（`opacity: 1`）、箭头隐藏（`opacity: 0`）；当步骤可展开（非 `running`/`pending`）且 `.ai-step-row:hover`、`.ai-step-head:focus-visible` 或 `.ai-step-head[aria-expanded="true"]` 时，工具图标 `opacity: 0`（`--dur-1`）、箭头 `opacity: 1` 并旋转（`--dur-2 var(--ease-out-expo)`）。
- **步骤入场 `fade-up` 与左侧垂直时间线轨道**：
  - 新增 `@keyframes fade-up { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }`；实时新挂载的 `.ai-step` 与 `.ai-live-note` 挂 `.ai-step-enter` 播放一次 `fade-up var(--dur-step-in) var(--ease-out-expo) both`（历史回放不挂，避免长历史整页闪烁）。
  - `.ai-step-list` 左侧（对齐 13px 图标中心 `left: 10px`）通过 `::before` 绘制 `1px` 垂直时间线导轨（`background: var(--timeline-rail)`），仅当列表包含 ≥ 2 项时显形（`.ai-step-list:has(> :nth-child(2))::before`），并在 `.ai-step-detail-panel > .nb-fold-inner` 左侧以同色竖线自然延续。
- **多文件编辑 Diff Chips + 悬浮/聚焦 Diff 预览卡（新建 `src/modules/ai/diff-chips.js`，~180 行）**：
  - 数据来源：在 `stepWritten` / `stepEnd`（`edit_file` 成功写入）或历史回放包含 `edit_file` 步骤时，从步骤节点上的 `dataset` / `__diffSummary`（`{ file, path, add, del, lines: [{ kind, ln, text }] }`）聚合本轮修改文件清单，在 `.ai-turn-fold-body > .nb-fold-inner` 底部（以及实时过程视窗收口时）渲染 `.ai-diff-chips` 条（芯片结构：`<button type="button" class="ai-diff-chip" aria-expanded="false">` 展示 `basename` + 绿色 `+add` + 红色 `−del`，均用 `tabular-nums`，入场交错 `var(--stagger-1)`）。
  - **悬浮/聚焦预览 Portal**：`mouseenter` / `focus` 打开挂在 `document.body` 的全局单例 `#ai-diff-preview-pop`（`position: fixed; z-index: var(--z-popover);`），用 `src/shared/overlay-position.js` 的 `computeAnchorPosition` 自动下/上翻面与视口钳制（复用现有纯定位算法，0 重复代码），内含文件名头、`+add −del` 统计与最多 12 行语法着色的精简 diff 预览；`mouseleave`（经 `bindHoverPopover` 防抖桥）/`blur`/`Escape` 关闭，支持键盘 Tab 浏览全部芯片。

#### B3：AI Diff 审阅卡词级高亮 + 3px 绿/斜纹红状态条 + 确认卡键位提示 + 落定胶囊
借鉴 BeautifulUI `CodeBlock`（`21-comp_21.tsx`）与 `ApprovalExpired`（`05-comp_5.tsx`）& `DiffTable`（`14-comp_14.tsx`）：
- **词级 Diff 纯函数（新建 `src/shared/word-diff.js`，~90 行，零 DOM）**：
  - `tokenizeDiffLine(text)`：按空白/标识符/标点切分 token，保证单行 token 数超过上限（200）时安全降级为整行比较（O(1) 兜底，永不卡死主线程）。
  - `diffLineWords(oldText, newText)`：基于 LCS 产出 `{ oldPieces: [{ text, changed }], newPieces: [{ text, changed }] }`；若两行公共 token 占比 `< 25%` 则不拆词高亮（避免整行涂花，保持高信噪比）。
  - `annotateDiffPairs(rows)`：扫描连续的 `del` 块与紧随其后的 `add` 块，按行序一一配对计算词级分段，返回带 `pieces` 的渲染行（且 `.diff-code.textContent` 严格等于原行文本，保全 `tests/ai-edit-diff.test.mjs:242`）。
- **3px 绿 / 斜纹红左侧状态条（`src/styles/ai-step-detail.css`）**：
  - `.diff-line` 设 `position: relative; padding-left: 8px;`。
  - `.diff-line.add::before`：左侧 `3px` 实心绿条（`background: var(--diff-add-bar)`）。
  - `.diff-line.del::before`：左侧 `3px` 45° 红色斜纹条（`background: var(--diff-del-hatch)`，`repeating-linear-gradient(45deg, var(--danger) 0, var(--danger) 1.5px, transparent 1.5px, transparent 3px)` 定义在 `tokens.css`，组件层零字面色）。
  - 词级高亮 `<span class="diff-word-add">` / `<span class="diff-word-del">` 使用 `var(--diff-word-add-bg)` / `var(--diff-word-del-bg)`、`border-radius: calc(var(--radius-xs) - 1px)`、`box-decoration-break: clone`。
- **确认卡键位提示（`Enter` / `Esc`）与落定反馈胶囊**：
  - `src/modules/ai-agent-ui/confirm-cards.js`：
    - 在按钮内附加轻量 `<kbd class="nb-kbd-hint">`（`aria-hidden="true"`）：
      - **安全不变量**：普通档确认卡（`tier === 'normal'`）与 Diff 审阅卡主按钮显示 `↵`（或 `Enter`）、跳过按钮显示 `Esc`，且对应 `aria-keyshortcuts="Enter"` / `"Escape"`；**高危（`danger`）与外联（`egress`）确认卡严禁自动绑定回车执行**，仅在跳过按钮显示 `Esc`（严格遵守原有安全契约 `confirm-cards.js:208`）。
    - **落定胶囊**：`settleCard`（`step-adapter.js:253`）渲染 `.ai-card-done` 时构建 `.nb-settled-pill`（内含 `pop-in` 动画的 14px 状态圆徽 `check` / `x` + 落定文案，区分默认通过绿调与 `muted` 跳过/中止灰调）。

#### B4：终端选区 `#ai-explain-bubble` 升级为 SVG 上下文动作胶囊条
借鉴 BeautifulUI `SelectionActions`（`23-comp_23.tsx`）：
- **模块拆分**：新建 `src/modules/terminal/selection-bar.js`（~140 行），`src/modules/terminal/features.js` 保留并重导出 `bindSelectionExplain` / `releaseSelectionExplain`（行长降至 ~390 行）。
- **DOM 与图标**：
  - `#ai-explain-bubble` 升级为 `<div id="ai-explain-bubble" class="ai-explain-bubble" role="toolbar" aria-label="终端选区操作">`（删除 emoji `🔍`），内含 3 个同心胶囊动作按钮（外胶囊高 32px、`padding: 3px`、`border-radius: var(--radius-pill)`；内按钮高 26px、`border-radius: var(--radius-pill)`，满足同心圆角）：
    1. **解释**（`data-sel-action="explain"`）：`icon('sparkles', { size: 13 })` + `<span>解释</span>` → 沿用 `bindSelectionExplain._aiSend(sel, 'explain', { session })`。
    2. **引用**（`data-sel-action="reference"`）：`icon('quote', { size: 13 })` + `<span>引用</span>` → 调用 `referenceTerminalText(sel, { session })`（已有 `src/modules/ai-reference.js`，零循环依赖检查：若 `terminal → ai-reference` 会经 `ai-composer` 引入环，则采用与 `_aiSend` 相同的回调注入 `bindSelectionExplain._aiRef`，在 `entry.js` 装配，保证 **0 循环依赖**！）。
    3. **复制**（`data-sel-action="copy"`）：`icon('copy', { size: 13 })` + `<span>复制</span>` → 调用 `copyText(sel)`，成功后切换按钮为 `icon('check', { size: 13 })` + `<span>已复制</span>` 停留 900ms 后自动收起。
  - **E2E 向后兼容**：点击 `#ai-explain-bubble` 根元素自身（`e.target === bubble`）时自动委派执行 `explain`。
- **动效细节**：
  - 出现：`pop-in-up var(--dur-2) var(--ease-out-expo) both`；按钮 `:active` 使用 `scale(var(--press-scale))`。
  - **WAAPI 宽度形变（Width Morph）**：点击「复制」切换为「已复制」（或其他宽度变化态）前量测 `prevW = bubble.getBoundingClientRect().width`，DOM 更新后量测 `nextW`，若 `!prefersReducedMotion() && typeof bubble.animate === 'function' && Math.abs(nextW - prevW) > 1`，执行 `bubble.animate([{ width: `${prevW}px` }, { width: `${nextW}px` }], { duration: 240, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' })`，动画结束即清理句柄。
  - **定位升级**：以选区末行坐标为基准，按视口宽度双向钳制 `[8, window.innerWidth - bw - 8]`，顶部空间不足时自动翻至选区下方 `y + 6`。

### 2.2 Batch B 新增 Token（`src/styles/tokens.css`）

| Token | 暗色（`:root, [data-theme="nebula"]`） | 亮色（`[data-theme="light"]`） | 用途 |
|---|---|---|---|
| `--dur-pixel` | `650ms` | *(继承 `:root`)* | 3×3 像素波前微加载器单周期 |
| `--dur-shimmer` | `1400ms` | *(继承 `:root`)* | `shimmer-text` 扫光周期 |
| `--dur-step-in` | `260ms` | *(继承 `:root`)* | 步骤行 `fade-up` 入场时长 |
| `--dur-morph` | `240ms` | *(继承 `:root`)* | 选区胶囊 WAAPI 宽度形变参考时长 |
| `--shimmer-fg` | `var(--muted)` | `var(--muted)` | 扫光文字基底色 |
| `--shimmer-hi` | `var(--text)` | `var(--text)` | 扫光文字高光峰值色 |
| `--timeline-rail` | `color-mix(in srgb, var(--border) 75%, transparent)` | `color-mix(in srgb, var(--border) 85%, transparent)` | AI 步骤列表左侧 1px 垂直时间线 |
| `--diff-add-bar` | `var(--accent2)` | `var(--accent2)` | Diff 新增行 3px 实心绿条 |
| `--diff-del-hatch` | `repeating-linear-gradient(45deg, var(--danger) 0, var(--danger) 1.5px, transparent 1.5px, transparent 3px)` | `repeating-linear-gradient(45deg, var(--danger) 0, var(--danger) 1.5px, transparent 1.5px, transparent 3px)` | Diff 删除行 3px 斜纹红条 |
| `--diff-word-add-bg` | `color-mix(in srgb, var(--accent2) 26%, transparent)` | `color-mix(in srgb, var(--accent2) 22%, transparent)` | 词级 Diff 新增片段高亮底色 |
| `--diff-word-del-bg` | `color-mix(in srgb, var(--danger) 28%, transparent)` | `color-mix(in srgb, var(--danger) 22%, transparent)` | 词级 Diff 删除片段高亮底色 |
| `--kbd-bg` | `var(--surface-inset)` | `var(--surface-inset)` | 确认卡键位提示徽章底色 |
| `--kbd-border` | `var(--border-subtle)` | `var(--border)` | 确认卡键位提示徽章边框 |
| `--settled-ok-bg` | `color-mix(in srgb, var(--accent2) 12%, transparent)` | `color-mix(in srgb, var(--accent2) 12%, transparent)` | 确认落定胶囊（已批准）底色 |
| `--settled-muted-bg` | `var(--surface-inset-dim)` | `var(--surface-inset-dim)` | 确认落定胶囊（已跳过/中止）底色 |

### 2.3 Batch B 文件清单与无冲突并行轨道划分

采用 **两波执行（Wave B0 → Wave B1）**；Wave B0 同步移除 `ai-chat.css` 中 12 行旧 `.ai-explain-bubble` 样式，使 Wave B1 三个轨道 **100% 零文件重叠**。

| 波次 / 轨道 | 独占文件（新建 / 修改） | 行数预算校验 |
|---|---|---|
| **Wave B0：`track-b0-shared`**（Tokens + 图标 + 纯工具） | **新建**：`src/shared/word-diff.js` (~90 行)、`src/modules/ai/loader.js` (~70 行)<br>**修改**：`src/styles/tokens.css`、`src/styles/animations.css`、`src/styles/modals-model-config.css`（更新唯一 `prefers-reduced-motion` 块）、`src/shared/icons.js`（新增 `quote` 图标，167→~170 行）、`src/styles/ai-chat.css`（仅移除第 10–23 行旧 `.ai-explain-bubble` 规则） | 全部 ≤ 170 行 |
| **Wave B1：`track-b1-timeline`**（B1 加载器/扫光/计时器 + B2 图标交叉淡入/轨道/Diff Chips） | **新建**：`src/modules/ai/diff-chips.js` (~180 行)、`tests/ai-motion-timeline.test.mjs`<br>**修改 JS**：`src/modules/ai/stream.js` (≤555 行)、`src/modules/ai/live-steps.js` (174→~220 行)、`src/modules/ai/turn-dom.js` (≤595 行)、`src/modules/ai/turn-end.js` (206→~225 行)、`src/modules/ai-agent-ui/step-adapter.js` (490→~540 行)<br>**修改 CSS**：`src/styles/ai-chat.css`、`src/styles/ai-tools.css` | 全部 ≤ 595 行 |
| **Wave B1：`track-b1-diff-confirm`**（B3 词级 Diff + 3px 状态条 + 键位提示 + 落定胶囊） | **新建**：`tests/ai-diff-confirm-motion.test.mjs`<br>**修改 JS**：`src/modules/ai-agent-ui/confirm-cards.js` (570→~595 行，词级算法全部外置 `word-diff.js`)<br>**修改 CSS**：`src/styles/ai-step-detail.css`、`src/styles/ai-turn-model.css` | ≤ 595 行 |
| **Wave B1：`track-b1-selection-bar`**（B4 终端选区 SVG 胶囊条 + WAAPI 形变） | **新建**：`src/modules/terminal/selection-bar.js` (~145 行)、`tests/terminal-selection-bar.test.mjs`<br>**修改 JS**：`src/modules/terminal/features.js` (443→~380 行，委托 `selection-bar.js`)、`src/modules/entry.js` (109→~112 行，注入 `_aiRef` 避免环)<br>**修改 CSS**：`src/styles/terminal-search.css`（位于 `style.css` 第 29 行，承接 `.ai-explain-bubble` 胶囊条样式） | 全部 ≤ 380 行 |

### 2.4 Stage-Gate B 验收标准

1. **新增单测**：
   - `tests/ai-motion-timeline.test.mjs`：验证 `createPixelLoader` 生成 9 个带 `chevron` `--delay` 的单元、`formatElapsed` 格式正确与断连停表、`.ai-live-steps-label` 文案不变且 `.ai-live-steps-timer` 独立递增、步骤行含工具图标与箭头双槽、`diff-chips.js` 聚合多文件增删行数并正确定位/关闭预览 Portal。
   - `tests/ai-diff-confirm-motion.test.mjs`：验证 `diffLineWords` / `annotateDiffPairs` 精确标出变更词、低相似度行自动降级不涂花、超长行有上限保护、`.diff-code.textContent` 完整保留原文本、高危/外联确认卡不渲染 `Enter` 快捷键提示、落定胶囊按通过/跳过区分样式。
   - `tests/terminal-selection-bar.test.mjs`：验证 `#ai-explain-bubble` 无 emoji `🔍`、包含 3 个已注册 SVG 图标的按钮（`解释`/`引用`/`复制`）、点击根元素向后兼容触发 `explain`、点击 `复制` 切换已复制反馈并触发 WAAPI `animate`（减弱动态下跳过 `animate`）。
2. **静态门禁全绿**：
   - 全量 `test:unit` **0 fail**（重点核验 `ai-ux`、`ai-edit-diff`、`ai-agent-ui`、`p0-contract`、`icons-registry`、`no-undefined-imports`）。
   - `lint-css-contract.mjs --strict`：**0/0/0**；`token-contrast.mjs`：**48/48**；`build.mjs`：**PASS**；全部 JS 模块 **`≤ 600` 行**、**0 循环依赖**。
3. **无头 Chromium CDP 实测（DOM + 计算样式）**：
   - **B1**：触发 AI pending 状态，验证 `.nb-pixel-loader` 有 9 个子节点且计算 `animationName === 'pixel-on'`、`.nb-shimmer-text` 计算 `animationName === 'shimmer-text'`、计时器 `fontVariantNumeric` 含 `tabular-nums` 且随时间推进。
   - **B2**：悬停与展开 `.ai-step-row`，验证工具图标 `opacity` 从 `1 → 0`、箭头从 `0 → 1` 并旋转；多步列表存在左侧时间线；悬停与键盘聚焦 `.ai-diff-chip` 时 `document.body` 下出现 `#ai-diff-preview-pop` 且完全位于视口内。
   - **B3**：渲染 Diff 审阅卡，验证 `.diff-line.add::before` 背景色为绿、`.diff-line.del::before` 背景含 `repeating-linear-gradient`、词级 `<span class="diff-word-add|del">` 渲染且对比度清晰；审批后 `.nb-settled-pill` 出现。
   - **B4**：模拟终端选区，验证 `#ai-explain-bubble.show` 包含 3 个 SVG 按钮且不含 `🔍`，点击「复制」后按钮文案切换并触发平滑过渡，窗口右边缘选区不被视口裁切。
4. **`prefers-reduced-motion: reduce` 检查**：像素加载器静置可见（`animationName === 'none'`）、扫光文字回退可读实色（`color !== 'rgba(0, 0, 0, 0)'`）、步骤入场与胶囊形变瞬时完成。
5. **暗/亮双主题视觉截图**：AI pending/执行中视窗、展开步骤 + Diff Chips 悬浮预览、Diff 审阅卡 + 确认卡键位提示、终端选区胶囊条暗/亮双套截图核验。

---

## 3. Batch C：表单、监控、传输与侧栏打磨（Forms, Monitoring, Transfers & Sidebar Polish）

### 3.1 设计规格

#### C1：智能粘贴自动路由（`CredentialSetup` 模式）+ `nb-fold` 引导提示 + `shimmer-text` 校验态
借鉴 BeautifulUI `CredentialSetup`（`26-comp_26.tsx`）：
- **纯分类器（新建 `src/shared/credential-paste.js`，~90 行，零 DOM）**：
  - `classifyCloudCredential(raw, vendor)`：
    - 识别 SecretId/AccessKeyId：`/^AKID[A-Za-z0-9]{16,}$/`（腾讯云，若当前厂商为 `aliyun` 可附带厂商提醒）或 `/^LTAI[A-Za-z0-9]{12,}$/`（阿里云） → `target: 'keyId'`。
    - 识别 SecretKey/AccessKeySecret：当内容不含空白、不匹配 `AKID`/`LTAI` 且符合 30–64 位高熵凭据形态（`/^[A-Za-z0-9+/=_-]{28,64}$/`）在用户误贴到 `keyId` 框时 → `target: 'secret'`。
    - 同时支持「一次粘贴两行 `AKID...\nSecret...`」智能拆填两框（可选加分：若两行分别命中 `keyId` 与 `secret` 则同时填入并提示）。
  - `classifyAiCredential(raw)`：
    - 识别 Base URL：`/^https?:\/\/[^\s]+$/i` → `target: 'baseUrl'`。
    - 识别 API Key：`/^(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9_-]{16,})$/` → `target: 'apiKey'`。
  - 返回 `{ target, cleaned, note }`；若与当前输入框字段相同或无法可靠判定则返回 `null`（绝不误拦正常粘贴）。
- **两处表单接入**：
  1. **云账号表单**（`src/modules/cloud.js` + `src/index.html`）：
     - 在 `#cloud-form-keyid` 与 `#cloud-form-secret` 监听 `paste`：若 `classifyCloudCredential` 判定应归属另一字段，`e.preventDefault()` 写入目标输入框、派发 `input` 事件（触发掩码/草稿同步）、聚焦目标框（`focus({ preventScroll: true })`），并通过 `setFoldOpen(#cloud-paste-note, true)` 展开 `aria-live="polite"` 的 `nb-fold` 提示条（如「检测到 SecretId（AKID…），已自动填入上方字段」）；下次手动输入或关闭表单自动折叠收起。
     - **校验扫光态**：`.ca-test` 测试云账号时，给 `.cloud-card-test-result` 正在探测的文本加 `.nb-shimmer-text`（成功/失败落定时移除并淡入结果）。
  2. **AI 设置面板**（`src/modules/ai/settings-panel.js` + `src/modules/ai/models-modal.js` + `src/index.html`）：
     - 在 `#ai-baseurl` 与 `#ai-apikey` 监听 `paste`：粘贴 `https://...` 到 Key 框自动转入 Base URL 并触发 `onAiEndpointChange()`；粘贴 `sk-...` 到 Base URL 框自动转入 API Key 并触发 `onAiApiKeyInput()`，通过 `setFoldOpen(#ai-paste-note, true)` 展示折叠提示。
     - **校验扫光态**：`aiTestConnection()` 执行期间，给 `#btn-ai-test` 内层文案 `<span class="nb-shimmer-text">测试中…</span>`（或紧邻状态标签），结束时还原纯文本「测试连接」。

#### C2：滑动分段胶囊滑块（Segmented Pill Thumbs）+ 侧栏收起文案位移淡出
借鉴 BeautifulUI `SidebarNav`（`17-comp_17.tsx`）与分段控件：
- **通用分段滑块同步原语 `syncSegmentedThumb(groupEl, activeEl)`**（定义在 Batch A 的 `src/modules/core/motion.js`，Batch C 直接复用）：
  - 在 `groupEl`（挂 `.nb-seg-group`，`position: relative`）内懒创建单个 `<span class="nb-seg-thumb" aria-hidden="true">`，置于 `z-index: 0`，子按钮置于 `z-index: var(--z-base)`。
  - 量测 `activeEl.offsetLeft` 与 `activeEl.offsetWidth`（为 0 时隐藏，如面板不可见；可见时经 `ResizeObserver` / 切换回调复算），写入 `--seg-x`、`--seg-w`、`--seg-o: 1`；首次定位无过渡，就绪后挂 `data-seg="ready"` 由 `transform: translateX(var(--seg-x))` + `width: var(--seg-w)` 顺滑滑移（`var(--dur-3) var(--ease-out-expo)`）。
  - 保留子按钮原有的 `aria-pressed="true"` / `aria-selected="true"` 语义，仅在 `[data-seg="ready"]` 时把按钮自身激活背景让位于滑块（无 JS/隐藏首帧仍有背景兜底）。
- **3 处分段器接入**：
  1. **监控排序分段**（`.rp-mon-sort-group`）：`src/modules/monitor/cards.js` 在 `syncSortButtons` 调用 `syncSegmentedThumb`。
  2. **监控时间范围分段**（`#rp-mon-l1-range`、`#rp-mon-l2-range`，类 `.rp-mon-range-group`）：`src/modules/monitor/l2.js` 的 `syncRangeButtons` 与 `cards.js` 同步滑块。
  3. **右侧面板页签**（`.rp-tabs`）：`src/modules/right-panel.js` 在 `selectTab` 与抽屉由隐转显时调用 `syncSegmentedThumb`（`--seg-thumb-bg` 与页签激活色保持高对比度，且极窄纯图标档 `<210px` 自动随 `ResizeObserver` 重新贴合按钮宽度）。
- **侧栏收起文案位移淡出（`src/styles/sidebar.css`、`src/styles/sidebar-rail.css`、`src/modules/entry/resizers.js`）**：
  - 遵循 BUI `SidebarNav` 节奏：收起时 `.side-panel` 内部文案区（`.side-header`、`.host-group-strip-wrap`、`.side-body`）先于外框完成左移淡出（`opacity: 0; transform: translateX(calc(var(--sidebar-copy-offset) * -1))`，时长 `--dur-sidebar-copy: 160ms`）；展开时随宽度撑开顺滑右移淡入。
  - **严格守住 E2E T63f（`#sidebar.collapsed` 宽 `≤ 44px`）与 `layout-audit.mjs`（零越界/零残留点击）**：
    - `.side-panel` 内部用固定最小内容宽包装避免收窄过程中文字折行抖动；收起态设置 `sidePanel.inert = true`，CSS 中 `#sidebar.collapsed .side-panel` 设为 `width: 0; flex: 0 0 0; opacity: 0; visibility: hidden; pointer-events: none; overflow: hidden;`（过渡完毕 `getBoundingClientRect().width === 0`），并在 `prefers-reduced-motion: reduce` 下瞬时切换。

#### C3：SFTP 传输任务落定动效 + 可展开任务详情 + 监控图表悬停打磨
借鉴 BeautifulUI `TaskRows`（`08-comp_8.tsx`）与 `InsightCards`（`20-comp_20.tsx`）：
- **SFTP 传输任务状态落定 + 可展开详情（`src/modules/file-transfer/popover.js` + `src/styles/sftp-transfers.css`）**：
  - **落定徽章 `pop-in`**：在 `updateTaskRow` 记录上一次 `r.stage`；当任务从非终态（`queued`/`transferring`/`waiting`/`cancelling`）首次跃迁到终态（`done` → `ok`、`failed`/`interrupted` → `bad`、`partial` → `warn`）时，给 `r.dot` 添加 `.is-settled` 触发一次 `pop-in var(--dur-3) var(--ease-spring) both`（复用现有弹簧只用于出现/落定原则；仅在状态跃迁触发，150ms 进度刷新绝不重播）。
  - **可展开任务详情（`nb-fold`）**：
    - 每条任务行头 `.fp-task-actions` 旁新增轻量展开切换钮 `<button type="button" class="btn icon fp-task-btn fp-task-expand" aria-expanded="false" aria-label="展开传输详情">`（使用已注册图标 `chevronDown`，展开时旋转 180°；点击 `e.stopPropagation()`，**完全不影响行本身的冲突处理点击语义**）。
    - 行底挂 `.fp-task-detail.nb-fold`（默认折叠，`inert = true`），`.nb-fold-inner` 内以等宽键值行展示：完整本地/远端路径（不再被单行省略号截断）、文件计数（完成/跳过/失败）、累计字节与峰值/平均速率、开始/耗时时间、或完整失败原因。展开/收起后同步调用 `positionTaskPopover()` 重新贴合左轨锚点。
- **监控图表悬停打磨（`src/modules/monitor/charts.js` + `src/styles/right-panel-charts.css`）**：
  - L1 迷你波形（`.mon-mini-crosshair` / `.mon-mini-hdot` / `.mon-mini-tt`）与 L2 趋势折线图（`.rp-mon-crosshair` / `.rp-mon-hover-dot` / `.rp-mon-tooltip`）：
    - 悬停进出时，高亮点 `.rp-mon-hover-dot` / `.mon-mini-hdot` 增加 `scale(0.6) → scale(1)` 轻弹显形（`--dur-2 var(--ease-spring)`），配 `--chart-hover-ring` 外光晕；
    - 引导准星使用 `--chart-crosshair` token，在点位切换间对 `left` 保持平滑跟手（避免生硬跳变，同时在首次入图/离开/换主机时 `data-hover-ready` 防飞入）；
    - 明细卡 `.rp-mon-tooltip` / `.mon-mini-tt` 显隐带 `translateY(3px) → 0` + `opacity`（`--dur-1 var(--ease-out-expo)`），并继承双环 `--shadow-pop`；
    - 保持既有 `clearMonitorHover()` / `clearChartHover()` 隐藏态早退与 0 泄漏契约不变。

### 3.2 Batch C 新增 Token（`src/styles/tokens.css`）

| Token | 暗色（`:root, [data-theme="nebula"]`） | 亮色（`[data-theme="light"]`） | 用途 |
|---|---|---|---|
| `--dur-sidebar-copy` | `160ms` | *(继承 `:root`)* | 侧栏收起/展开时文案位移与淡出时长 |
| `--sidebar-copy-offset` | `8px` | *(继承 `:root`)* | 侧栏收起时文案水平位移量 |
| `--seg-thumb-bg` | `var(--active-bg)` | `var(--bg2)` | 分段器滑动胶囊拇指底色 |
| `--seg-thumb-border` | `color-mix(in srgb, var(--accent) 34%, transparent)` | `color-mix(in srgb, var(--border-hover) 55%, transparent)` | 分段器滑动胶囊细描边 |
| `--seg-thumb-shadow` | `var(--shadow-xs)` | `var(--shadow-xs)` | 分段器滑动胶囊轻抬升阴影 |
| `--chart-crosshair` | `color-mix(in srgb, var(--text) 28%, transparent)` | `color-mix(in srgb, var(--text) 26%, transparent)` | 监控折线图悬停垂直引导线 |
| `--chart-hover-ring` | `color-mix(in srgb, var(--bg2) 85%, transparent)` | `var(--bg2)` | 监控折线图悬停圆点隔离环 |

> 注：`.nb-seg-thumb` 内部声明 `--seg-x: 0px; --seg-w: 0px; --seg-o: 0;`，以满足 `[token-undefined]` 门禁。

### 3.3 Batch C 文件清单与无冲突并行轨道划分

采用 **两波执行（Wave C0 → Wave C1）**，Wave C1 三个轨道 **100% 零文件重叠**。

| 波次 / 轨道 | 独占文件（新建 / 修改） | 行数预算校验 |
|---|---|---|
| **Wave C0：`track-c0-shared`**（Tokens + 分段 CSS + 凭据纯分类器） | **新建**：`src/shared/credential-paste.js` (~90 行)、`tests/credential-paste.test.mjs`<br>**修改**：`src/styles/tokens.css`、`src/styles/animations.css`、`src/styles/modals-model-config.css`（更新唯一 `prefers-reduced-motion` 块） | ≤ 90 行 |
| **Wave C1：`track-c1-credentials`**（C1 云账号 & AI 设置智能粘贴 + 扫光测试态） | **新建**：`tests/credential-paste-ui.test.mjs`<br>**修改 HTML/JS**：`src/index.html`（仅 `#cloud-paste-note`、`#ai-paste-note`）、`src/modules/cloud.js` (555→~585 行)、`src/modules/ai/models-modal.js` (529→~545 行)、`src/modules/ai/settings-panel.js` (190→~235 行)、`src/modules/entry/dom-bindings.js` (501→~512 行)<br>**修改 CSS**：`src/styles/modals-misc.css`、`src/styles/modals.css` | 全部 ≤ 585 行 |
| **Wave C1：`track-c1-seg-sidebar`**（C2 监控/页签滑动分段拇指 + 侧栏收起文案动效） | **新建**：`tests/segmented-sidebar-motion.test.mjs`<br>**修改 JS**：`src/modules/monitor/cards.js` (342→~360 行)、`src/modules/monitor/l2.js` (457→~475 行)、`src/modules/right-panel.js` (137→~160 行)、`src/modules/entry/resizers.js` (102→~120 行)<br>**修改 CSS**：`src/styles/right-panel-monitor.css`、`src/styles/right-panel.css`、`src/styles/sidebar.css`、`src/styles/sidebar-rail.css` | 全部 ≤ 475 行 |
| **Wave C1：`track-c1-transfers-charts`**（C3 SFTP 落定徽章/展开详情 + 监控图表悬停打磨） | **新建**：`tests/transfer-chart-motion.test.mjs`<br>**修改 JS**：`src/modules/file-transfer/popover.js` (400→~485 行)、`src/modules/monitor/charts.js` (550→~572 行)<br>**修改 CSS**：`src/styles/sftp-transfers.css`、`src/styles/right-panel-charts.css` | 全部 ≤ 572 行 |

### 3.4 Stage-Gate C 验收标准

1. **新增单测**：
   - `tests/credential-paste.test.mjs`：覆盖 `AKID*`/`LTAI*` 错贴到 SecretKey 框自动路由、`SecretKey` 错贴到 SecretId 框自动路由、双行凭据拆分、AI `https://...` 错贴到 API Key 框与 `sk-...` 错贴到 Base URL 框自动路由、无关普通文本返回 `null` 不误拦。
   - `tests/credential-paste-ui.test.mjs`：验证云账号与 AI 设置面板 `paste` 事件触发值迁移、焦点转移、`nb-fold` 提示展开、再次手输自动折叠、测试中进入 `.nb-shimmer-text` 且结束后还原。
   - `tests/segmented-sidebar-motion.test.mjs`：验证 `.rp-mon-sort-group`、`.rp-mon-range-group`、`.rp-tabs` 创建单个 `.nb-seg-thumb` 并在切换 `aria-pressed`/`aria-selected` 时更新 `--seg-x`/`--seg-w`；验证 `toggleSidebar()` 收起时 `.side-panel.inert === true`、展开时恢复 `false`。
   - `tests/transfer-chart-motion.test.mjs`：验证传输任务从 `transferring → done/failed` 仅在跃迁帧添加 `.is-settled`（进度刷新不重播）、展开详情按钮切 `aria-expanded` 与 `nb-fold` 且不误触发冲突弹窗；验证图表悬停切换与清场零残留。
2. **静态门禁全绿**：
   - 全量 `test:unit` **0 fail**；`lint-css-contract.mjs --strict` **0/0/0**；`token-contrast.mjs` **48/48**；`build.mjs` **PASS**；全部 JS 模块 **`≤ 600` 行**、**0 循环依赖**。
3. **无头 Chromium CDP 实测（DOM + 计算样式）**：
   - **C1**：向 `#cloud-form-secret` 派发包含 `AKID...` 的粘贴事件，验证值落入 `#cloud-form-keyid`、`#cloud-paste-note[data-open="true"]` 展开；向 `#ai-baseurl` 粘贴 `sk-...` 验证落入 `#ai-apikey` 且 `#ai-paste-note[data-open="true"]`。
   - **C2**：切换 `.rp-tabs`、`.rp-mon-range-group`、`.rp-mon-sort-group`，验证 `.nb-seg-thumb` 的 `--seg-x` 与激活按钮 `offsetLeft` 误差 `≤ 1px`；收起侧栏后验证 `#sidebar.getBoundingClientRect().width <= 44` 且 `.side-panel` 宽度为 `0`、`inert === true`。
   - **C3**：模拟传输任务完成与失败，验证 `.fp-task-dot.is-settled` 命中 `pop-in`、点击展开钮显示完整路径详情；在监控图上移动指针，验证准星/高亮点/明细卡跟随平滑且离开后 `opacity === '0'`。
4. **`prefers-reduced-motion: reduce` 检查**：验证分段拇指、侧栏文案、传输落定徽章、扫光测试态、图表悬停全部降级为瞬时无位移动效且功能完好。
5. **全量视觉验收报告（暗/亮双主题）**：汇总 Batch A + B + C 全套真实 Chromium 暗/亮 PNG 截图，抽检 980×640 最小窗口与宽屏布局零溢出、焦点环唯一内嵌无双框。

---

## 4. 批次依赖与验证流水线总览

```mermaid
flowchart LR
  A0["Wave A0: Tokens + nb-fold + glide + A3"] --> A1["Wave A1: 3 并行轨道"]
  A1 --> GA["Gate A: 静态+单测+CDP+截图"]
  GA --> B0["Wave B0: Tokens + word-diff + loader + quote图标"]
  B0 --> B1["Wave B1: 3 并行轨道"]
  B1 --> GB["Gate B: 静态+单测+CDP+截图"]
  GB --> C0["Wave C0: Tokens + credential-paste + seg CSS"]
  C0 --> C1["Wave C1: 3 并行轨道"]
  C1 --> GC["Gate C: 全量验收+暗亮视觉报告"]
```

- **单批门禁必跑命令集（Node 路径：`/home/joker/.local/bin/node`）**：
  1. `node --experimental-vm-modules --test tests/*.test.mjs src/modules/*.test.mjs src/shared/*.test.mjs e2e/*.test.mjs`
  2. `node scripts/lint-css-contract.mjs --strict`
  3. `node scripts/token-contrast.mjs`
  4. `node build.mjs`
  5. 模块行数与循环依赖检查（确保 `src/modules/**/*.js` 与 `src/shared/**/*.js` 全部 `≤ 600` 行且 0 环）
  6. 真实无头 Chromium 159 CDP 脚本（加载 `dist/` + `window.nebula` mock）执行 DOM/计算样式/`prefers-reduced-motion`/暗亮截图校验
- **门禁铁律**：任一阶段 Gate 未 100% 转绿，不得进入下一批次；返修直接回到对应独占轨道作者修复，严禁跨轨道编辑他人文件。
