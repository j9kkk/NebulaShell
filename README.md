<div align="center">

# NebulaShell 星云终端

**跨平台 SSH 客户端 · 内置 AI 助手 · 云主机自动发现**

[![CI](https://github.com/j9kkk/NebulaShell/actions/workflows/ci.yml/badge.svg)](https://github.com/j9kkk/NebulaShell/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/j9kkk/NebulaShell?include_prereleases)](https://github.com/j9kkk/NebulaShell/releases)
[![License](https://img.shields.io/github/license/j9kkk/NebulaShell)](LICENSE)
[![Rust](https://img.shields.io/badge/rust-1.80%2B-orange)](https://www.rust-lang.org/)

**产品介绍页** — https://j9kkk.github.io/NebulaShell/

</div>

基于 **Tauri 2 + Rust** 构建的现代 SSH 客户端。安装包仅 **5.7 MB**，无 Electron/Chromium 运行时依赖，
使用系统 WebView 渲染，启动快、分发轻。

---

## ✨ 功能特性

### 终端与多会话
- **分屏**：按窗口尺寸自动布局、拖拽调宽、单窗格放大（⌘D / ⌘⇧↵），窗口尺寸变化自动同步远端 PTY
- **多标签**：多会话并行，⌘1..9 快速切换；＋ 紧跟最后一个标签（标签多时停在行尾），标签放不下时滚轮横向滚动、活动标签自动滚入视野，「全部标签」列表一键切换；未连接时标签行最左显示 Home 图标
- **广播输入**：一条命令同步下发到多个会话，可按当前标签 / 全部会话 / 自定义选择范围；入口在状态栏，广播中在窗格右键菜单里随时加入或退出
- **就近操作**：标签行只有「标签 + ＋」；分屏与布局（分屏 / 新增文件分屏 / 整理 / 平铺 / 放大 / 关闭当前窗格）在标签右键的「分屏与布局 ▸」二级菜单，广播、端口转发、断开/重连在标签右键一级菜单；窗格右上角只在分屏时出现「关闭这一格 / 放大这一格」；会话类动作（日志、只读、清屏、重连）在状态栏，终端右键只剩光标下这一格的动作，侧栏「管理」放导入导出、指纹与端口转发规则
- **终端能力**：xterm.js 渲染、Cmd/Ctrl+F 搜索、链接可点击、只读模式、清屏、命令历史采集与回填（只记录在提示符后回显过的命令，密码等不回显的输入不会进历史）
- **标题栏与菜单栏**：顶层标题栏放主机侧栏开关、一级菜单（Windows / Linux 在标题栏内，macOS 用系统菜单栏，两边同一份定义）、右侧工具栏开关和窗口按钮；标签行、侧栏、右侧工具栏都在其下，只有标题栏能拖动窗口
- **右侧工具栏**：标题栏右侧的面板按钮（`⌥⌘B` / `Ctrl+Shift+Alt+B`）打开，「AI 助手 / 命令历史 / 常用命令」三个页签，不遮挡终端，切换页签各页状态保留
- **设置**：`⌘,` / `Ctrl+,` 打开，终端、AI、会话日志、快捷键四个分区集中在一个窗口
- **命令面板**：`⌘⇧P` / `Ctrl+Shift+P` 打开，全部命令、已打开的标签和主机都能检索（中文名、英文别名、拼音首字母），输入 `user@host:port` 直接快速连接；菜单栏同样列出全部命令

### 连接与认证
- **多协议**：SSH（密码 / 私钥 / keyboard-interactive）、本地 Shell
- **跳板链**：多级 ProxyJump，逐级 `direct-tcpip` 串联
- **主机指纹 TOFU**：首次信任并记录，指纹变更拒绝连接，支持指纹管理
- **凭据加密**：AES-256-GCM 本地加密（密钥由机器标识派生），与配置同迁
- **快速连接**：`user@host:port` 即连，不入库

### 文件传输
- **下载保护**　先写入同目录临时文件，完成后再发布。保留已有文件的策略需要目标盘支持硬链接。若目标盘不支持，请换用支持硬链接的位置。取消批量下载时，已完成的文件会保留。
- **远程编辑**　保存时优先原子替换。服务端不支持时，可另存为新文件，或明确确认后原位覆盖。原位写入中断可能导致原文件不完整。
- **SFTP 面板**：浏览 / 新建目录 / 上传 / 下载 / 重命名 / 权限（八进制）/ 删除，列表含大小与修改时间；窗格变窄时低频按钮收进 ⋯
- **传输任务中心**：进度条、已传 / 总量、速度、剩余时间，⏹ 取消；下载完成后可在文件夹中显示或直接打开，「打开最近下载位置」随时回到上次的下载
- **目录书签**：★ 收藏当前目录，▾ 下拉切换，「管理书签…」改别名、排序、删除；拖拽上传

### 网络隧道
- **端口转发**：本地（L）/ 远程（R）/ 动态 SOCKS5（D）三类规则
- **规则持久化**：可选随会话自动建立（autoStart）

### 运维能力
- **资源监控**：CPU / 内存 / 磁盘（容量 + IO）/ 网络速率，免服务端插件（解析 `/proc`），迷你趋势图，非 Linux 优雅降级
- **批量执行**　多主机并行执行命令并汇总结果。每批保留的输出最多 16 MiB，按目标数均分，单机最多 1 MiB。结果会标明截断，复制和导出也仅包含保留的部分。
- **会话日志**：记录屏幕上显示的内容（命令回显后进入日志；密码等不回显的输入不落盘）。默认纯文本：每行行首 `[hh:mm:ss]`、控制字符已还原/去除、全屏程序折叠，可用编辑器直接阅读、grep 搜索；也可在设置里选原始终端流（`cat` 回放）。可配置目录 / 格式 / 时间戳 / 自动记录（全局 + 按主机），断线自动暂停、重连续录同一个文件，保存后一键在文件夹中显示；录制中的窗格有内描边呼吸 + 右下角录制图标（入口统一在状态栏）；默认目录 `~/NebulaShell-logs`

### AI 助手
- **双协议**：OpenAI 兼容 与 Anthropic
- **模型管理**：一键拉取 `/v1/models`，候选含名称与属性（归属 / 创建时间），多选弹框勾选启用，支持搜索过滤
- **流式对话**：等待态 / 流式光标，助手消息按 Markdown 渲染（安全转义），每条消息一键复制
- **能力**：对话、解释选中内容、诊断终端报错（自动附带最后一次命令及其输出）

### 云主机导入
- **腾讯云**：CVM 与轻量应用服务器（TC3-HMAC-SHA256 签名）
- **阿里云**：ECS（RPC V1 / HMAC-SHA1 签名）
- 实例列表勾选导入，按 `provider + instanceId` 幂等去重

---

## 📦 安装

### 下载预编译包

前往 [Releases](https://github.com/j9kkk/NebulaShell/releases) 下载对应平台安装包：

| 平台 | 文件 | 大小 |
| --- | --- | --- |
| macOS (Apple Silicon) | `NebulaShell_0.21.12_aarch64.dmg` | 7.2 MB |
| macOS (Intel) | `NebulaShell_0.21.12_x64.dmg` | 8.0 MB |
| Windows (64 位) | `NebulaShell_0.21.12_x64-setup.exe` | 6.0 MB |
| Linux (AppImage) | `NebulaShell_0.21.12_amd64.AppImage` | 82.4 MB |
| Linux (deb / rpm) | `NebulaShell_0.21.12_amd64.deb` / `-1.x86_64.rpm` | 8.3 MB |

> **Windows 安装包说明**：旧版 `.msi` 已停发，曾安装过 `.msi` 的用户请先卸载旧版，
> 再安装本页的 `NebulaShell_*_x64-setup.exe`。

> 所有平台均由 GitHub Actions 在打 tag 时自动构建发布，见
> [.github/workflows/release.yml](.github/workflows/release.yml)。
>
> **首次运行提示**：应用未做代码签名与公证，系统可能拦截 ——
> macOS：若提示"已损坏，无法打开"，先在终端执行
> `sudo xattr -rd com.apple.quarantine /Applications/NebulaShell.app`
> （或将 DMG 里的 .app 拖进"应用程序"后对该 .app 执行），再正常打开；
> 也可右键 App 选「打开」（旧版 macOS）。Windows 在 SmartScreen 提示中选「仍要运行」；
> Linux AppImage 需先 `chmod +x`。

### 从源码构建

**前置要求**
- [Rust](https://rustup.rs/) 1.80+
- Node.js 18+
- 系统依赖：macOS 需 Xcode Command Line Tools；Linux 需 `libwebkit2gtk-4.1-dev` 等（见 [Tauri 前置要求](https://tauri.app/start/prerequisites/)）

```bash
git clone https://github.com/j9kkk/NebulaShell.git
cd NebulaShell
npm install
npm run build          # 构建当前平台安装包
npm run dev            # 开发模式（热重载）
```

构建产物位于 `src-tauri/target/release/bundle/`。

---

## 🚀 快速上手

1. **添加主机**：点击「＋ 新建主机」，填写地址、端口、用户名与凭据
2. **连接**：点击主机项（按住 `⌘` / `Ctrl` 点击在新标签打开）
3. **分屏**：连上后按 `⌘D` / `Ctrl+Shift+D`，自动按窗口尺寸选择最优布局
4. **配置 AI**：点标题栏右侧的面板按钮打开右侧工具栏，在 AI 页点 ⚙ 填写 Base URL / API Key，点「拉取模型」选择模型
5. **导入云主机**：点击「☁ 导入云主机」，填写云厂商密钥（弹窗内有获取指引）

### 快捷键

Windows / Linux 的应用快捷键统一为 `Ctrl+Shift+字母`，`Ctrl+字母` 留给 shell（如 `Ctrl+W` 删词、`Ctrl+D` 结束输入）；macOS 用 `⌘`，`Ctrl` 组合全部留给 shell。

| 操作 | macOS | Windows | Linux |
| --- | --- | --- | --- |
| 新建标签 | `⌘T` | `Ctrl+Shift+T` | `Ctrl+Shift+T` |
| 关闭当前窗格或标签 | `⌘W` | `Ctrl+Shift+W` | `Ctrl+Shift+W` |
| 分屏 | `⌘D` | `Ctrl+Shift+D` | `Ctrl+Shift+D` |
| 放大 / 还原窗格 | `⌘⇧↵` | `Ctrl+Shift+Enter` | `Ctrl+Shift+Enter` |
| 在终端中查找 | `⌘F` | `Ctrl+Shift+F` | `Ctrl+Shift+F` |
| 切换到第 N 个标签 | `⌘1..9` | `Ctrl+1..9` | `Ctrl+1..9` |
| 复制 | `⌘C` | `Ctrl+Shift+C`；有选区时 `Ctrl+C` | `Ctrl+Shift+C`；有选区时 `Ctrl+C` |
| 粘贴 | `⌘V` | `Ctrl+V` 或 `Ctrl+Shift+V` | `Ctrl+Shift+V` |
| 终端全选 | `⌘A` | `Ctrl+Shift+A` | `Ctrl+Shift+A` |
| 命令面板 | `⌘⇧P` | `Ctrl+Shift+P` | `Ctrl+Shift+P` |
| 设置 | `⌘,` | `Ctrl+,` | `Ctrl+,` |
| 主机侧栏 | `⌘B` | `Ctrl+Shift+B` | `Ctrl+Shift+B` |
| 右侧工具栏 | `⌥⌘B` | `Ctrl+Shift+Alt+B` | `Ctrl+Shift+Alt+B` |
| 全屏 | `⌃⌘F`（系统「进入全屏」） | `F11` | `F11` |
| 清屏 | `⌘K` | — | — |
| 关闭窗口 | `⌘⇧W` | 窗口 ✕ / `Alt+F4` | 窗口 ✕ |
| 退出 | `⌘Q` | 窗口 ✕ | 窗口 ✕ |
| 新建主机 | `⌘⇧N` | `Ctrl+Shift+Alt+N` | `Ctrl+Shift+Alt+N` |
| 新建 AI 对话 | `⌘N` | `Ctrl+Shift+N` | `Ctrl+Shift+N` |
| 重命名标签 | `F2` | `F2` | `F2` |
| 新增文件分屏 | `⌘⇧E` | `Ctrl+Shift+E` | `Ctrl+Shift+E` |
| 全部标签 | `⌥⌘L` | `Ctrl+Shift+Alt+L` | `Ctrl+Shift+Alt+L` |
| 标签平铺 | `⌥⌘T` | `Ctrl+Shift+Alt+T` | `Ctrl+Shift+Alt+T` |
| 整理当前标签分屏 | `⌥⌘R` | `Ctrl+Shift+Alt+R` | `Ctrl+Shift+Alt+R` |
| 重连当前会话 | `⌘⇧R` | `Ctrl+Shift+R` | `Ctrl+Shift+R` |
| 只读模式 | `⌘⇧L` | `Ctrl+Shift+L` | `Ctrl+Shift+L` |
| 记录会话日志 | `⌘⇧J` | `Ctrl+Shift+J` | `Ctrl+Shift+J` |
| AI 诊断报错 | `⌥⌘D` | `Ctrl+Shift+Alt+D` | `Ctrl+Shift+Alt+D` |
| 广播输入 | `⌘⇧G` | `Ctrl+Shift+G` | `Ctrl+Shift+G` |
| 端口转发 | `⌥⌘F` | `Ctrl+Shift+Alt+F` | `Ctrl+Shift+Alt+F` |
| 命令历史 | `⌘⇧H` | `Ctrl+Shift+H` | `Ctrl+Shift+H` |
| 常用命令 | `⌘⇧S` | `Ctrl+Shift+S` | `Ctrl+Shift+S` |

macOS 上 `Ctrl+C` 始终发送中断信号（SIGINT），不会复制选区。

**以上键位都可以改**：设置 › 快捷键里点某一行的键位开始录制，按下新组合即生效；`Esc` 取消、`Backspace` 恢复默认。与其它操作冲突时该行会标红并禁止保存。自定义值存在配置文件里（只存与默认不同的项），按钮提示、命令面板和两种菜单栏会同步更新。

命令面板里：`↑` / `↓` 选择，`↵` 执行（主机为连接，已连接的直接切过去），`⌘↵` / `Ctrl+↵` 在新标签连接主机，`Esc` 关闭。不可用的命令会显示原因。

关闭窗口或退出时，如果还有已连接的会话或未完成的传输，会先弹一次确认（默认焦点在「取消」）。从 Dock 退出或注销关机时不弹确认，但设置改动和会话日志仍会保存。

---

## 🏗 技术架构

```
├── src/                     # 前端(xterm.js 终端 UI)
│   ├── app.js               # 入口(装配模块 + 引入全局样式),约 10 行
│   ├── modules/             # 按域拆分的实现(见下)
│   ├── index.html           # 界面结构
│   ├── style.css            # 样式
│   ├── nebula-shim.js       # IPC 适配层(前端 ↔ Rust 后端)
│   └── shared/              # 无 DOM 依赖的共享模块(AI 预设、图标、命令行模型等)
├── src-tauri/               # Rust 后端 + Tauri 配置(官方约定的 Rust 侧目录)
│   ├── src/
│   │   ├── lib.rs           # 应用入口 / 状态管理 / 监控任务
│   │   ├── main.rs          # 二进制入口
│   │   ├── commands.rs      # IPC 分发(统一 {ok, data|error} 信封)
│   │   ├── config.rs        # 配置存储 + AES-256-GCM 凭据加密
│   │   ├── ssh.rs           # SSH 会话(russh):认证/跳板/数据泵/转发
│   │   ├── sftp.rs          # SFTP 操作(列目录/上传/下载/权限)
│   │   ├── forward.rs       # 端口转发(L/R/D)
│   │   ├── monitor.rs       # /proc 资源采集解析
│   │   ├── ai.rs            # AI 流式对话(双协议)+ 模型发现
│   │   ├── cloud.rs         # 腾讯云 / 阿里云实例查询
│   │   ├── signing.rs       # 云厂商签名算法
│   │   ├── bridge.rs        # 测试桥(NEBULA_TEST 时启用)
│   │   └── *_test.rs        # 单元测试(与业务文件同目录,独立文件)
│   └── tests/               # Rust 集成测试(真实 SSH 协议)
├── e2e/                     # 前端 UI e2e(Node)+ mock 服务(mock sshd / 云 API / AI)
└── docs/                    # 需求文档 / 原型 / 迁移报告
```

**前端模块划分**(`src/modules/`,按域拆分):

| 模块 | 职责 |
| --- | --- |
| `core.js` | 共享底座:DOM 查询、IPC 封装、全局状态、通用弹窗/toast、标签与窗格访问器 |
| `terminal.js` | 终端会话:连接、标签与窗格、分屏、搜索、广播输入、只读、日志 |
| `hosts.js` | 主机列表、主机编辑弹窗、指纹管理 |
| `cloud.js` | 云主机导入:多账号凭据 + 全区域一键拉取 |
| `ai.js` | AI 助手:流式对话、模型切换、AI 设置表单、诊断 |
| `monitor.js` | 资源监控:指标采集与监控条;常用命令 |
| `sftp.js` | SFTP 文件面板:列目录、上传下载、权限、书签 |
| `file-transfer.js` | 传输任务中心、跨主机复制、内部拖拽、冲突决策 |
| `settings.js` | 设置窗口:终端 / AI / 会话日志 / 快捷键四个分区;终端与日志设置的保存应用,快捷键的录制、冲突校验与保存 |
| `right-panel.js` | 右侧工具栏:AI / 命令历史 / 常用命令页签的开关与切换 |
| `menubar.js` | Windows / Linux 标题栏里的一级菜单栏(macOS 用 `native-menu.js` 生成系统菜单栏) |
| `window-controls.js` | Windows / Linux 窗口按钮、全屏切换 |
| `tools.js` | 批量执行、命令历史、端口转发 |
| `entry.js` | 应用入口:右键菜单、事件绑定、启动 |

一级菜单的条目表 `src/shared/menu-spec.js` 由两个平台的菜单栏共用;文件大小、修改时间、
传输速度与剩余时间的格式化在 `src/shared/format.js`。命令历史采集的两个纯函数模块也在 `src/shared/`:`cmdline.js` 是命令行模型(从按键还原提交的命令),
`term-text.js` 去终端控制序列、从 xterm 缓冲区读回命令;回显校验与判定时机在 `terminal.js`。

> **关于两个 `src/`**:`src/` 是前端(web 侧)、`src-tauri/` 是 Rust 侧,这是
> [Tauri 官方约定的项目结构](https://v2.tauri.app/start/project-structure/),
> 并非历史遗留。前端源码经 `build.mjs`(esbuild)打包到 `dist/`,再由
> `tauri.conf.json` 的 `frontendDist` 引用并在编译期内嵌进二进制 ——
> **改了前端必须重新打包 + `cargo build`**,否则跑的是旧前端。
> 顶层 `e2e/` 与 `src-tauri/tests/` 分工不同:前者是 Node 驱动的 UI 端到端,
> 后者是 Rust 集成测试(通过 `../e2e/helpers/` 复用同一批 mock 服务)。

**技术选型**

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 应用框架 | Tauri 2 | 系统 WebView，无浏览器引擎打包 |
| SSH/SFTP | russh + russh-sftp | 纯 Rust 实现，无 OpenSSL 依赖 |
| 终端渲染 | xterm.js | 成熟的终端模拟器 |
| HTTP | reqwest + rustls | HTTPS 与云 API |
| 凭据加密 | aes-gcm | 密钥由机器标识派生 |

> **关于体积与内存**：安装包 5.7 MB（macOS Apple Silicon，对比典型 Electron 应用约 250 MB），
> 因为不打包浏览器引擎、动态链接系统 WebKit。但**运行时内存与 Electron 相当**（约 220 MB，
> 含系统 WebKit 的 WebContent/GPU/Networking 子进程）—— 体积收益不等于内存收益，详见
> [docs/tauri-migration.md](docs/tauri-migration.md)。

---

## 🧪 测试

```bash
npm test                 # 无 GUI 检查（前端门禁、构建、Rust 全目标测试）
npm run check:frontend   # 前端单测、架构、严格样式检查和主题对比度
npm run test:rust        # Rust 单元 + 集成测试
npm run test:web         # UI 端到端测试(驱动真实窗口)
npm run test:unit        # 前端单测
npm run lint:css         # 样式契约(零依赖,见 docs/ui-layout-contract.md)
```

样式改动的定点验证（每批只跑自己改动的那块，不跑全量 e2e）：

```bash
npm run ui:check -- up --build                       # 起真实窗口(测试桥就绪即返回)
npm run ui:check -- scene import-preview             # 驱动到可复现场景
npm run ui:check -- ab bN --scene import-preview      # 基线 CSS vs 现状:计算样式 + 像素净差异
npm run ui:check -- shot after-bN                    # 出稳定态截图
```

净差异非 0 时退出码为 2，可直接进 CI；用法与坑见 `docs/design-refactor/README.md`。

测试分层：

| 层次 | 覆盖内容 |
| --- | --- |
| 前端单测 | 终端布局、远程桌面输入、凭据隔离、文件交互、AI 会话与渲染 |
| Rust 单元与回归测试 | 云厂商签名、云凭据校验、主机指纹兼容、`/proc` 解析、配置导入与持久化 |
| Rust 集成测试 | 通过模拟 SSH 服务验证认证、命令执行、终端尺寸、SFTP、跨主机传输与端口转发 |
| UI e2e | 在真实窗口验证主机连接、分屏、文件操作、AI 交互和云导入 |

---

## 🔄 持续集成

| 工作流 | 触发 | 内容 |
| --- | --- | --- |
| [ci.yml](.github/workflows/ci.yml) | push / PR / 手动 | 前端门禁、发布脚本单测、Rust 测试、格式与 Clippy 检查、构建验证。macOS 窗口测试仅手动触发 |
| [release.yml](.github/workflows/release.yml) | 打 tag `v*` | 四平台并行构建并发布到 Release(macOS arm64/x64、Windows、Linux) |

发布新版本：

```bash
git tag v0.1.0 && git push origin v0.1.0
```

## 🤝 贡献

欢迎提交 Issue 与 PR。请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 了解开发流程与代码规范。

## 📄 许可

[MIT](LICENSE) © 2026 NebulaShell Contributors

## 🙏 致谢

[russh](https://github.com/Eugeny/russh) · [Tauri](https://tauri.app/) · [xterm.js](https://xtermjs.org/)
