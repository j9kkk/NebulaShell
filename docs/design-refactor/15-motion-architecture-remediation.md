# 动效架构修复与设计语言收口规格（Layer A–D）

> 状态：**已落地并接入门禁**。本规格总结 `14-beautifului-motion-plan.md` 落地后的四层结构治理：
> 弹层生命周期解耦（Layer A）、拖拽帧预算闸门（Layer B）、全站三级高亮与触感统一（Layer C）及静态契约守门（Layer D）。

## 1. 四层架构总览

| 层级 | 核心目标 | 关键文件 |
|---|---|---|
| **Layer A** 表面生命周期解耦 | 逻辑关闭 `t=0ms` 瞬时解锁交互与焦点，视觉退场异步收尾，杜绝退场动画污染与无改关闭重绘 | `src/modules/core/motion.js`、`modal-registry.js`、`modal-dialogs.js`、`popover.js`、`overlay-manager.js`、`settings.js`、`theme.js` |
| **Layer B** 拖拽帧预算闸门 | 面板/分屏拖拽期间统一挂起非关键 `ResizeObserver` / 终端 `fit()` / 重阴影重绘，松手单次批处理收口 | `src/modules/core/resize-gate.js`、`entry/resizers.js`、`terminal/panes.js`、`core/glide.js`、`core/motion.js`、`layout-chrome.css` |
| **Layer C** 全站交互与浮层语言统一 | 43 份 CSS 收敛至三级悬停高亮、三档按压缩放、声明式 `data-motion` 浮层进出与单一 `@keyframes` 源 | `src/styles/tokens.css`、`animations.css` 及各业务模块 CSS |
| **Layer D** 静态契约守门 | 4 条零依赖静态规则固化进 `lint-css-contract.mjs --strict`，防止硬切、裸缩放、重复关键帧与低海拔浮层回潮 | `scripts/lint-css-contract.mjs`、`tests/css-contract-lint-design.test.mjs` |

---

## 2. Layer A：表面生命周期与 `isSurfaceOpen` 不变量

1. **单一逻辑打开态谓词 `isSurfaceOpen(el)`**（定义于 `src/modules/core/motion.js`，经 `core.js` 及 `globalThis[Symbol.for('nebula.motion')]` 暴露）：
   - 仅当 `el` 已连接、非 `hidden`、无 `.hidden`、无 `.is-closing` 且 `!el._closing` 时返回 `true`。
   - `topModal()`、`MutationObserver` 保护、设置/命令面板/代码片段/历史/右键菜单/菜单栏状态查询统一走 `isSurfaceOpen`，彻底消除退场期误判。
2. **逻辑关闭 (`t=0`) 与视觉退场解耦**（`modal-dialogs.js`）：
   - `closeModal()` 在启动退场前同步标记 `_closing = true`、`modal.inert = true`、添加 `.is-closing`，**立即**执行 `syncModalScope()`（解除 `#app.inert`、刷新 `body.modal-open`、派发 `nebula:modal-scope` 恢复侧栏命令可用态）并同步归还焦点。
   - `runExitTransition()` 回调 `finalizeVisualClose` 仅负责视觉收尾（清 `_closing`、补 `.hidden`、`dialog.close()`、清内联 `zIndex`、按需移除节点），严禁再次调用 `syncModalScope()` 或抢夺焦点。
   - 退场中途重开同一弹窗时，`openModal()` 调用 `cancelExitTransition(modal)` 取消挂起收尾并复位 `_closing = false`。
3. **无子树污染的退场等待**（`runExitTransition`）：
   - 仅采集显式 `opts.targets` 自身动画（`getAnimations({ subtree: false })`，默认 `[el]`，弹窗为 `[modal, card]`），过滤 `CSSTransition`、`playState === 'finished'` 及 `iterations === Infinity` 的循环动画；超时兜底收紧至 `160ms`（匹配 `120ms --dur-exit` + `40ms` 余量）。
4. **设置窗无改关闭零开销短路**（`settings.js` / `settings/term-font.js` / `theme.js`）：
   - 未改动外观/配色/字体时关闭 `#modal-settings` 直接跳过 `applyTheme`（避免清空 xterm WebGL 纹理图集与原生 IPC）与 `applyTermFontToSessions`。

---

## 3. Layer B：`resize-gate` 帧预算不变量

1. **嵌套计数闸门**（`src/modules/core/resize-gate.js`）：
   - 拖拽开始调用 `beginLayoutResize()`（`resizeDepth++` 并挂 `body.resizing`）；拖拽结束/取消/失捕调用 `endLayoutResize()`，深度归零时移除 `body.resizing`，顺序冲刷 `onLayoutResizeEnd` / `scheduleAfterResize` 队列并派发 `nebula:resize-end`。
2. **拖拽期冻结项**：
   - CSS 层（`layout-chrome.css`）：`body.resizing` 下禁用 `iframe` / `.xterm` 指针命中，对 `#sidebar` / `#main` / `#ai-panel` 降级阴影为发丝框并启用 `contain: layout style`。
   - 控件量测层：`syncSegmentedThumb`（`motion.js`）与 `bindGlideHighlight`（`glide.js`）在 `body.resizing` 期间仅标脏延迟，待 `nebula:resize-end` 后合并于单次 `requestAnimationFrame` 统一复算。
   - 终端与分屏层：`resizers.js` 用单帧 `rAF` 合批写宽度；`panes.js` 经 `scheduleAfterResize` 将终端 `fit()` 与 resize 同步收口到松手后单次执行。

---

## 4. Layer C：三级悬停高亮、三档按压缩放与声明式浮层

### 4.1 三级悬停高亮体系

| 层级 | 适用场景 | 实现机制 | 视觉/时序契约 |
|---|---|---|---|
| **Tier 1 单滑块跟随** | 菜单、导航、主机/片段/历史/线程/作用域等高频列表 | `bindGlideHighlight()` 注入单一 `aria-hidden` `.nb-glide-layer`（容器挂 `.nb-glide-host`） | `--glide-bg` / `--glide-active-bg`；`--dur-glide (160ms)` + `--ease-glide`；行项自身 hover 底色归 `transparent`，首入瞬移不飞入 |
| **Tier 2 非对称过渡行/钮** | 独立交互行、图标按钮、工具条触发器 | 共享基类 `.nb-row-interactive`、`.nb-icon-act`、`.btn` 或组件自身声明基础态 `transition` | 离开慢（基础态 `--dur-2 (140ms) --ease-in-out`），进入快（`:hover` `--dur-1 (80ms) --ease-out-expo`） |
| **Tier 3 静默/状态复位** | 禁用态、锁定态、滚动条、静态数据单元格 | 不参与悬停位移/滑块；锁定或禁用态直接复位色值 | 不产生误导性交互反馈 |

### 4.2 三档按压缩放与折叠原语

| Token | 默认值 | 适用控件 |
|---|---|---|
| `--press-scale-sm` | `0.94` | `22–30px` 小型图标钮（`.nb-icon-act`、`.btn.icon`、关闭/复制/删除钮） |
| `--press-scale` | `0.97` | 标准按钮、胶囊触发器、标签项（`.btn`、`.ai-*-trigger`、`.rp-tab`） |
| `--press-scale-card` | `0.985` | 大卡片与宽行项（`.launch-card`、大块磁贴） |

- 原生 `<details>` 折展统一经 `bindSmoothDetails()` 包装为 `.nb-fold-details > .nb-fold > .nb-fold-inner`（Grid `0fr ↔ 1fr` + `data-open` 同步），沿用 `--dur-fold (240ms)`。

### 4.3 声明式浮层动效（`data-motion`）与海拔阶梯

- `openAnchoredPopover()` 根据 `placement` 自动写入 `data-motion`（`pop-down` / `pop-up` / `pop-right`，侧抽屉/淡入另提供 `drawer-right` / `fade`），由 `animations.css` 统一承接进场（`--dur-2 --ease-out-expo`）与 `.is-closing` 退场（`--dur-exit --ease-in-out` + `pointer-events: none`），消除各模块手工维护选择器白名单。
- 全站浮层（`--z-popover` / `--z-popover-sub` / `--z-menu` / `--z-menu-sub` / `--z-tooltip`）必须使用高海拔阴影阶梯（`--shadow-pop` / `--shadow-panel` / `--menu-shadow` / `--shadow-popover` / `--shadow-overlay`），禁止混用微控件阴影（`--shadow-xs` / `--shadow-sm` / `--floating-shadow`）。
- 通用关键帧（`nb-spin`、`nb-pulse`、`fade-up`、`pop-in*`、`pop-out*`、`drawer-*`、`pixel-on`、`shimmer-text`）单一归口于 `src/styles/animations.css`，业务模块不再定义同名或前缀别名关键帧（历史遗留 `@keyframes pulse` 已清除）。

---

## 5. Layer D：CSS 静态契约守门（`scripts/lint-css-contract.mjs`）

在既有规则基础上新增 4 条 `warn` 级守门规则（`--strict` 下零容忍，均支持 `/* css-contract:allow <rule> — <reason> */` 显式豁免）：

| 规则 ID | 检查契约 | 放行条件 |
|---|---|---|
| `press-scale-token` | 含 `:active` 的规则在 `transform` 中禁止裸写 `scale(0.xx)` 数字字面量 | `var(--press-scale*)`、`scale(1)`、`none`、非 `:active` 类选择器（如 `.active`） |
| `keyframes-single-source` | 禁止跨展开包重复定义同名 `@keyframes`；禁止在 `animations.css` 外定义通用动效关键帧或其别名（如 `*-spin`、`*-pulse`、`*-fade-up`、`*-pop-in`、`ai-anchor-in`、`ai-batch-in`） | `animations.css` 内唯一声明，或模块专属非通用关键帧（如 `rdp-radar`、`io-slide`） |
| `hover-transition` | `:hover` 修改 `background` / `background-color` / `border-color` / `color` 时，目标元素必须具备非 `none` 的**基础态** `transition`（含标准基类 `.btn`、`input`、`select`、`textarea`、`.nb-icon-act`、`.nb-row-interactive` 及祖先控件规则）或纳入 `.nb-glide-host` 体系 | `transparent`/`none`、`::-webkit-scrollbar*`、`:disabled`/`.locked`/`.readonly` 复位、自身声明 `transition` 的 `::before`/`::after`、基础态已声明 `transition` 的 `:not(.nb-glide-host)` 兜底 |
| `overlay-elevation` | 同规则块含 `z-index: var(--z-popover \| --z-popover-sub \| --z-menu \| --z-menu-sub \| --z-tooltip)` 与 `box-shadow` 时，禁止 `--shadow-xs` / `--shadow-sm` / `--floating-shadow` | `--shadow-pop`、`--shadow-panel`、`--menu-shadow`、`--shadow-popover`、`--shadow-overlay`、`none` 及非浮层控件 |

回归验证命令：
- `/home/joker/.local/bin/node scripts/lint-css-contract.mjs --strict` → 真实 `src/style.css` 保持 `error 0 / warn 0 / info 0`
- `/home/joker/.local/bin/node --experimental-vm-modules --test tests/css-contract-lint-design.test.mjs tests/css-guards.test.mjs`
