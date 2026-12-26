# NebulaShell 架构基线

> 本文件是 Batch 1 测试安全网收口后落盘的实现基线，Batch 2–4 的模块拆分以这里的
> 「依赖方向 / 循环依赖 / 拆分边界 / 契约」为准，拆分完成后同步更新，不留过期路径。

NebulaShell 是一个 Tauri 2 桌面客户端（Rust 后端 + 原生 ES Module 前端，Tauri
WebView；macOS / Linux / Windows）。SSH、SFTP、端口转发与跨主机文件传输的协议解析及网络传输均在 Rust 侧执行（大文件传输与跨主机流式中继不经过 JS）；交互式终端输入通过业务通道 `ssh:write` 发送、终端输出由 Rust 数据泵经 Tauri 事件 `ssh:data` 推送到前端（经 `terminal/stream.js` 微任务合批后写入 xterm），远程文件在线编辑文本内容通过业务 IPC（`sftp:readText` / `sftp:writeText`）读写，RDP/VNC 画面走二进制 Channel。Tauri 共注册 5 个 command：统一业务 IPC 入口 `nebula_invoke` 以及 4 个窗口/外观/测试专用命令（`nebula_test_result`、`nebula_test_pin_window`、`nebula_set_appearance`、`nebula_bring_all_windows_to_front`）。

## 1. 目录与职责

| 路径 | 职责 |
|---|---|
| `src/index.html`、`src/style.css` | 静态页面壳与全局样式（焦点环/边框/圆角/主题 token 的全局规则所在）；`style.css` 为 46 行 `@import` 入口，43 个域 partial 在 `src/styles/*.css`（单测 `readAllCss` 按入口顺序拼接） |
| `src/app.js`、`src/modules/*.js` | 前端功能模块：terminal / sftp / file-transfer / remote-editor / rdp / desktop-pipeline / ai* / hosts / snippets / keymap / theme / cast-player 等；`entry.js` 为薄装配门面（实现在 `entry/`）、`core.js` / `monitor.js` / `settings.js` / `hosts.js` / `transfer.js` / `terminal.js` / `sftp.js` / `file-transfer.js` / `remote-editor.js` / `rdp.js` / `cast-player.js` / `ai-agent-ui.js` / `ai-agent-run.js` / `ai-composer.js` / `ai-links.js` / `ai.js` 为薄门面（实现分别在 `core/`、`monitor/`、`settings/`、`hosts/`、`transfer/`、`terminal/`、`sftp/`、`file-transfer/`、`remote-editor/`、`rdp/`、`cast-player/`、`ai-agent-ui/`、`ai-agent-run/`、`ai-composer/`、`ai-links/`、`ai/` 子目录） |
| `src/shared/*.js` | 以无 DOM / 无副作用的纯计算工具为主（`format`、`ai-scope`、`ai-thread-store`、`import-plan`、`menu-spec`、`snippet-vars`、`host-util`、`settings-merge`、`sftp-error` 等，可被前端模块与 Node 单测直接 import），另含少量浏览器 DOM 辅助工具（如 `scroll-fade.js`、`drag.js`） |
| `src-tauri/src/main.rs`、`lib.rs` | 进程入口：`lib.rs` 声明模块、`run()` 装配 Tauri Builder / 窗口 / 托盘 / bridge，并注册 5 个 Tauri command：统一业务 IPC 入口 `nebula_invoke` 与 4 个窗口/外观/测试专用命令（`nebula_test_result`、`nebula_test_pin_window`、`nebula_set_appearance`、`nebula_bring_all_windows_to_front`） |
| `src-tauri/src/events.rs` | 事件发射原语：`emit_evt`（事件名 `:` 归一为 `__`；`EventSink` 类型擦除出口），非 AI 模块唯一事件依赖 |
| `src-tauri/src/state.rs` | 共享状态底座：`AppState`、连接生命周期原语（`ConnectionLifecycle` / `RequestRegistration` / `AbortRegistry`）、连接生命周期注册表、会话日志记录桥接（`record_session_*` / 日志目录解析）与 AI 工具取消表 |
| `src-tauri/src/session_meta.rs` | 会话元数据与远端路径纯工具：`Endpoint` / `label_of` / `host_summary_of`、`is_windows_drive_path` / `normalize_sftp_path`（原 `transfer.rs` / `sftp/` re-export 兼容） |
| `src-tauri/src/commands/` | IPC 统一分发目录（Batch 2B-1 由单文件拆出，阶段 4 进一步拆细强类型解析与会话编排）：`mod.rs` 负责前缀路由 + 公开入口（`nebula_invoke` / `nebula_invoke_generic<R>`）、`parse_payload<T>` 反序列化助手与信封助手；领域子模块 `app.rs`（`app/clipboard/local/dialog/plugins/settings`）、`hosts.rs`（`hosts/bookmarks/history/fingerprints` + 导入导出数据层）、`ssh/`（`mod.rs` 薄 IPC 路由 + `session_lifecycle.rs` 连接后置激活/断开协调 + `batch.rs` 批量执行与导出）、`sftp/`（`mod.rs` 路由 + `requests.rs` 强类型请求 + `ops.rs` 自愈操作封装）、`remote_desktop.rs`（`rdp/vnc`）、`logs.rs`（`log/sessionLog` + 录制桥接辅助）、`ai.rs`（`ai/cloud/updater` + `ai_data_invoke`）、`tests.rs`（迁出的内联单测）；`AppState` 等仍在此 `pub use` 兼容既有路径 |
| `src-tauri/src/config/` | 配置与主机库（`Store`，Batch 2B-2 由单文件 `config.rs` 拆出，阶段 4 收紧 `Store.data` 可见性为 `pub(in crate::config)`）：`mod.rs` 负责 `Store` 定义、默认值、`load`/`save`/`flush_*` 与 Batch 0C 异步快照原子落盘/备份清理及公共导出；`domain.rs`（转发规则/指纹/日志/AI/升级跳过版本等领域方法，统一经 `Store::commit` 串行事务提交）；`crypto.rs`（本机 AES 与导出 scrypt/内置密钥）、`history.rs`（命令历史清洗与 CRUD）、`bookmarks.rs`（SFTP 书签 CRUD）、`hosts.rs`（主机 CRUD/批量/字段归一化/merge；调用 `mod.rs` 跳板图校验）、`export.rs`（主机导出）、`import.rs` + `import_apply.rs` + `import_match.rs`（导出解析/预览 diff/导入落盘/匹配索引）、`settings.rs`（设置/云账号/主题/快捷键清洗）、`tests.rs`（迁出的内联单测）；`crate::config::*` 对外签名不变 |
| `src-tauri/src/ssh/` | SSH 会话生命周期（Batch 2C-1 由单文件 `ssh.rs` 拆出）：`mod.rs` 负责 `SshService` 定义、对外公开门面与 `pub` 类型转发导出（`crate::ssh::*` 外部签名不变）；`handler.rs`（`SshHandler`、TOFU 指纹确认、连接错误归一、通道拒绝诊断、`RemoteForward` 远端端口转发回调）；`session.rs`（`Session` / `SessionKind` / `PendingGuard` / 代次 epoch、断开回收与 shell 通道热路径）；`connect.rs`（连接建立、认证、跳板链、直连隧道与 shell 输出泵）；`exec.rs`（`exec` / `ExecChannel` / `BoundedOutput`、UTF-8 流式截断与通道超时收口）；`sftp_pool.rs`（SFTP 通道缓存、协商去重与失效清理）；`probe.rs`（`PingChannel`、配额让路降级、延迟探活与 cwd 探测）；`tests.rs`（lifecycle_tests）与 `tests_probe.rs` + `tests_probe/{fixtures,kind_tests,probe_tests,quota_tests}.rs`（迁出的原尾部 session_kind_tests 内联单测）；每个生产子文件 ≤ 600 行，子模块仅单向依赖基础层（`config` / `events` / `session_meta` / `state`），不反向依赖 `commands` / `transfer` / `sftp`；`RemoteTargets` 保存 R 转发注册表 |
| `src-tauri/src/sftp/` | SFTP 文件操作（Batch 2C-2 由单文件 `sftp.rs` 拆出）：`mod.rs` 负责基础 CRUD（`list`/`mkdir`/`rename`/`remove`/`chmod`）、`parent_sftp_path` 与公开门面导出（`pub use crate::session_meta::{normalize_sftp_path, is_windows_drive_path}` 兼容导出，`crate::sftp::*` 外部签名不变）；`meta.rs`（权限格式化、`stat_meta`/`dir_size` 远端命令构造与输出解析、Windows 盘符探测）；`transfer.rs`（`upload`/`upload_with_policy`、`download` 含 ≥8 MiB 并发分段下载与 `remote.seek(start)`、`ProgressThrottle`）；`download_tree.rs`（`download_tree`/`download_one` 递归目录下载与 `.nbpart` 原子发布，由 `transfer.rs` 超 600 行拆出）；`editor.rs`（在线编辑 `read_text`/`write_text`、二进制探测、EOL 保留与 SHA-256 冲突检测）；`local_open.rs`（`open_remote`/`reveal`/系统程序打开、本机临时打开文件清洗与回收）；`tests.rs`（原 5 处内联测试块）；每个生产子文件 ≤ 600 行，子模块仅向下依赖 `ssh`/`session_meta`/`events`，彼此无循环依赖 |
| `src-tauri/src/transfer/` | 远端到远端流式中继（跨主机复制，Batch 2C-3 由单文件 `transfer.rs` 拆出）：`mod.rs` 负责 `TransferManager` 任务提交/取消/并发信号量、`classify`/`join_remote`/`parent_of`/`free_name`/`alloc_part` 路径与临时文件助手及公开门面（`pub use crate::session_meta::{host_summary_of, label_of, Endpoint}` 兼容导出）；`task.rs`（`Task`/`Counts`/`TaskState`、状态跃迁、终态不可逆守卫与快照构建、计数写入）；`engine.rs`（`copy_top`/`copy_dir`/`copy_file`、冲突决策、有界并发管道 `stream_copy`/`stream_pipe`：8 槽 × 64KB mpsc 双端并发 + 取消检查 + 按阈值/间隔批量落账进度）；`ledger.rs`（`.nbpart-*` 台账：短锁快照 + pid+seq 唯一临时文件 + `tokio::task::spawn_blocking` 原子落盘、断连清理）；`tests.rs`（迁出原内联单测 + 台账并发落盘与管道拷贝/取消单测）；每个生产子文件 ≤ 600 行 |
| `src-tauri/src/forward.rs` | 端口转发：L（本地监听 → `direct-tcpip`）、D（SOCKS5 → `direct_tcpip`）、R（`tcpip-forward` + `remote_targets`），运行态与事件；每条规则用 `ConnTracker` 追踪已建立的转发连接任务，`stop`/`stop_by_session` 取消连接并关闭既有 TCP；`pump` 用 `tokio::join!` 等双向半关闭写完再收尾 |
| `src-tauri/src/session_log/` | 会话录像/日志目录模块（Batch 2D-2 由单文件 `session_log.rs` 拆出）：`mod.rs` 负责 `LogEntry`、`LogFormat`、文件名清洗与安全建档（`sanitize_label` / `next_log_file*` / `open_log_file*` / `friendly_io_error`）及对外门面（`pub use cast::*`，`crate::session_log::*` 公开路径 100% 兼容）；`text_fmt.rs`（`RawFilter`、`TextFormatter`、CSI/OSC 状态机与超长内联图片占位）；`cast.rs`（`CastWriter` asciicast v2 写入、`scan_cast_dir`/`peek_cast`/`read_cast`/`sanitize_cast_name`/`cast_in_log_dir`/`rename_cast`/`delete_cast` 与目录越界校验）；`worker.rs`（后台日志写线程 `Worker::new`/`spawn` 与刷盘循环、`human_size`）；`tests.rs` + `tests_cast.rs`（迁出原 ~830 行内联单测，断言零修改）；每个生产子文件 ≤ 600 行 |
| `src-tauri/src/rdp/` + `rdp_clipboard/`、`src-tauri/src/vnc/`、`src-tauri/src/remote_frame.rs` | RDP / VNC 目录模块（Batch 2D-1 由单文件 `rdp.rs` / `vnc.rs` 拆出）：`rdp/{mod,cert,settings,input,frame_out,session,session_io}.rs`（门面/LocalRuntime、证书 TOFU、主机设置与客户端配置、输入映射与错误分类、帧输出与脏矩形合帧、握手与帧泵、Deactivation-Reactivation 与剪贴板结账）；`vnc/{mod,protocol,framebuffer,input,session}.rs`（`VncService` 与会话主循环/空闲退避、协议认证与连接器、RGB24 离屏帧缓冲与脏瓦片、输入映射、连接建立）；`rdp_clipboard.rs` 的 `pbpaste`/`pbcopy` 轮询与读写仅编译在 macOS（非 macOS 为 noop 句柄与空读写）；每个生产子文件 ≤ 600 行 |
| `src-tauri/src/ai/`、`ai_wire.rs`、`ai_tools/`、`ai_exec_guard/`、`ai_threads.rs` | AI 助手：流式对话编排、工具协议、主机工具执行（runScope 守卫）、命令执行许可判定（词法/规则/网络/脱敏/预览）、会话线程存储。阶段 4 将原 `ai.rs` 拆为 `ai/{mod,config,models,usage,deltas,stream}.rs`（门面与公共类型、请求配置与密钥解析、模型列表发现、用量与结束原因解析、增量事件映射、流式主流程），并引入 `ChatStreamRequest` / `chat_stream_request` 替代 12 参数的 `chat_stream_with_tools`（保留兼容包装）；Batch 2D-3 拆出：`ai_tools/{mod,audit,edit_handler,cmd_builders,exec_handler,edit,files,hostinfo,run}.rs`（门面/范围校验与 `tool_exec`、异步审计、edit/rollback 桥接、命令构造、ExecPolicy/预览/exec；`edit_tests.rs`、`hostinfo_tests.rs`、`tests.rs` 为测试文件；`hostinfo::clear_session_cache` 在 SSH 断连/重连回收时清理两张全局缓存）；`ai_exec_guard/rules/{mod,destructive,git,containers}.rs` 与 `rules_write.rs`/`rules_interp.rs`/`rules_disconnect.rs`/`rules_net.rs`（`rules_net` 保留 `in_exec_dir`/`sensitive_write_location`/`B_*` 兼容导出）；原 `ai.rs` 内联测试已迁至 `ai_test.rs`。**全后端生产 `.rs` 无 >1,000 行文件** |
| `src-tauri/src/host_io/`、`updater/`、`cloud.rs`、`monitor.rs`、`signing.rs`、`bridge.rs`、`term_text.rs`、`traffic_lights.rs`、`win32.rs` | 主机导入导出、自动升级（含验签）、云同步、探活监控、窗口/桥接/终端文本清理、平台适配：`host_io/{mod,decode,validate,validate_keys,ssh_config,xshell}.rs`（Batch 2D-2 拆出：`mod.rs` 负责 `ImportFormat`、`AdaptedSource`、`adapt_paths` 与多格式适配编排及公开门面；`decode.rs` BOM/UTF-16 解码、摘要校验、`ImportSource` 读取与 `json_error_message`；`validate.rs` `ImportIssue`、`format_issues` 与 v4 主机项语义校验 `validate_items`；`validate_keys.rs` 由 `validate.rs` 拆出（保 ≤600 行）的去重键 `endpoint_key`/`duplicate_key`/`cloud_key` 与 JSON 行号扫描 `item_lines`/`hosts_array_start`；`ssh_config.rs` OpenSSH config 解析器；`xshell.rs` Xshell `.xsh` INI 解析器；每个生产子文件 ≤ 600 行）；`updater/{mod,proxy,state}.rs`（Batch 2D-2 拆出：`mod.rs` 负责 IPC `handle`/`check`/`download`/`restart`/`skip`、会话守卫 `session_guard`/`Blocked`、`describe`/`error_detail`/`update_target_host`、`flush_before_plugin_exit`/`cleanup_before_exit` 与公开导出；`proxy.rs` `ProxyChoice`/`ProxySource`/`ProxyUrlError`、NO_PROXY/CIDR、Win 注册表/macOS `scutil` 探测、`resolve_proxy` 阻塞线程池化与错误脱敏；`state.rs` `Installer`、`Phase`、`UpdaterState`、`ProgressEmitter`、`percent_of` 与 `snapshot`；`crate::updater::*` 公开路径 100% 兼容；每个生产子文件 ≤ 600 行） |
| `src-tauri/src/*_test.rs`、`sftp_mock.rs` | 模块级单元测试（`#[cfg(test)]`），含 SFTP/SSH/RDP/VNC/Store/Monitor/Cloud 等测试床 |
| `src-tauri/tests/*.rs` | 集成测试（真实协议 mock sshd + MockRuntime 黑盒 IPC），见 §6 |
| `e2e/helpers/ssh-server.mjs`、`sshd-standalone.mjs` | 真实 `ssh2` 协议 mock sshd：密码/公钥、exec/shell、内存 SFTP（含读延迟）、`direct-tcpip`、`tcpip-forward`；单进程启动器 |
| `e2e/*.mjs` | UI e2e（Playwright / 真实构建）与浏览器级单测 |
| `tests/`、`scripts/` | 前端静态单测、CSS 契约与 token 对比度门禁、架构健康门禁（`scripts/check-arch-guards.mjs`）、发布脚本单测、版本/变更日志工具 |
| `docs/` | 设计/迁移/契约文档（`docs/design-refactor/` 为 UI 重构审计与原型） |

## 2. 模块依赖方向（现状）

```
            ┌──────────────────────────────────────────────┐
            │ lib.rs (装配 / 窗口 / 托盘 / bridge / 事件回调) │
            └───────┬───────────────────────────┬──────────┘
                    │                           │
              commands/ (按 channel 前缀分区路由)     │ 直接调用
              │  ├─ mod.rs     (前缀路由 / 信封 / nebula_invoke(_generic))
              │  ├─ app.rs    (app / clipboard / local / dialog / plugins / settings)
              │  ├─ hosts.rs  (hosts / bookmarks / history / fingerprints + 导入导出)
              │  ├─ ssh/      (mod / session_lifecycle / batch: ssh, session:endpoint, forward*, batch)
              │  ├─ sftp/     (mod / requests / ops: sftp + 自愈包装 / transfer)
              │  ├─ remote_desktop.rs (rdp / vnc)
              │  ├─ logs.rs   (log / sessionLog + 录制桥接辅助)
              │  ├─ ai.rs     (ai / cloud / updater + ai_data_invoke)
              │  └─ tests.rs  (内联单测)
              │  ├─ state.rs   (AppState / 生命周期 / 日志桥接 / AI 工具取消表)
              │  │   ├─ config/ (Store / domain / crypto / hosts / import / settings)
              │  │   ├─ session_log/ (mod, text_fmt, cast, worker, tests, tests_cast)
              │  │   └─ ssh/ (mod, handler, session, connect, exec, sftp_pool, probe) / sftp/ (mod, meta, transfer, download_tree, editor, local_open, tests) / transfer/ (mod, task, engine, ledger, tests) / rdp/ (mod, cert, settings, input, frame_out, session, session_io) / vnc/ (mod, protocol, framebuffer, input, session) / forward / ai_threads / updater(UpdaterState)
              │  ├─ config/    (Store: 主机/设置/导入导出/domain 领域写方法)
              │  ├─ ssh/       ──► state.rs(日志桥接), session_meta.rs, events.rs, config/
              │  ├─ sftp/      ──► ssh/, session_meta.rs(re-export), events.rs
              │  ├─ forward.rs ──► ssh/(RemoteTargets/direct_tcpip/tcpip_forward), events.rs
              │  ├─ transfer/ ──► ssh/, session_meta.rs(re-export), events.rs
              │  ├─ session_log/ (独立，仅 std/tokio)
              │  ├─ monitor.rs ─► ssh/, config/
              │  ├─ rdp/ / vnc/ ─► ssh/(隧道), config/, remote_frame.rs, events.rs
              │  ├─ host_io/ ─► config/
              │  ├─ cloud.rs   ─► config/
              │  ├─ ai/        ─► ai_wire.rs, ai_tools/, config/, events.rs (mod, config, models, usage, deltas, stream)
              │  │   └─ ai_tools/ ─► state.rs, ssh/sftp/session_log/ai_exec_guard/session_meta
              │  └─ updater/ ─► state.rs, config/, signing.rs, events.rs
              └──────────────────────────────────────────────┘
```

- 事件通道统一由 `events::emit_evt<R: Runtime, E: Emitter<R>>` 发出，事件名把 `:` 换成
  `__`（如 `transfer:event` → `transfer__event`、`forward:state` → `forward__state`）；
  非 AI 模块不再依赖 `ai/`。
- `AppHandle` 在底层原语（`ssh/` / `sftp/` / `forward.rs` / `transfer/` /
  `session_log.rs` / `rdp/` / `vnc/` / `commands/*` 的多数助手）均为泛型
  `R: tauri::Runtime`；仅 `ai_tools::tool_exec` 与 `updater::handle` 仍绑定具体
  Wry `tauri::AppHandle`。

### 已解环（Batch 2A）与剩余耦合热点（Batch 2–4 的清理对象）

> Batch 2A 已落地：`events.rs` / `session_meta.rs` / `state.rs` 三个共享底座上线，
> 下面第 1、2 条循环依赖已解除；剩余工作继续按 Batch 2–4 推进。

1. **`commands ↔ ai_tools / updater`（已解环）**：`AppState` 与日志记录桥接移入
   `state.rs`，`ai_tools/` 与 `updater.rs` 只依赖 `crate::state`（以及 `events.rs`），
   不再依赖 `crate::commands`；`commands/ai.rs` 单向调用 `ai_tools::tool_exec` /
   `updater::handle`。
2. **`ssh ↔ transfer` / `ssh ↔ sftp`（已解环）**：`Endpoint` / `label_of` /
   `host_summary_of` 与 `normalize_sftp_path` / `is_windows_drive_path` 移入
   `session_meta.rs`，`ssh/` 不再引用 `crate::transfer` / `crate::sftp`；
   `transfer/mod.rs` 与 `sftp/mod.rs` 保留 re-export 兼容。
3. **`commands/` 目录模块（Batch 2B-1 拆完、阶段 4 进一步细化）**：原 ~3.3k 行 `commands.rs` 巨型 `match`
   已拆为 `commands/{mod.rs,app.rs,hosts.rs,ssh/,sftp/,remote_desktop.rs,logs.rs,ai.rs,tests.rs}`（其中
   `ssh/{mod.rs,session_lifecycle.rs,batch.rs}` 分离薄 IPC 路由与会话生命周期编排/批量执行，
   `sftp/{mod.rs,requests.rs,ops.rs}` 分离强类型请求解析与自愈操作封装），每个生产子文件 ≤ 600 行；
   `mod.rs` 只按 `前缀:` 分发，各领域子模块只向下调用 `state` / `events` / 各领域服务（子模块间为单向 DAG，
   唯一横向边 `ssh/session_lifecycle.rs → logs.rs` 复用「连接即录」辅助，无反向依赖）。
4. **`ssh/` 目录模块（Batch 2C-1 已拆完）**：原 ~4.1k 行 `ssh.rs`（含 ~1.6k 行内联测试）已拆为
   `ssh/{mod.rs,auth.rs,handler.rs,session.rs,connect.rs,exec.rs,sftp_pool.rs,probe.rs,page.rs,tests.rs,tests_probe.rs,tests_probe/}`，
   每个生产子文件 ≤ 600 行；`mod.rs` 保留 `SshService` 定义与对外公开门面，`crate::ssh::*` 外部签名
   100% 兼容。Batch 0A 确立的 `sessions → sftp_sessions` 锁序与锁外 `sftp.close().await` 完整保留；
   依赖方向严格单向（`ssh/*` 只依赖 `config` / `events` / `session_meta` / `state` 等基础层，
   不反向依赖 `commands` / `transfer` / `sftp`）。
   - `auth.rs`（密码/私钥认证与键盘交互降级）与 `page.rs`（主文档租约凭据 `PageAuth` / `PageBinding`、
     按视图实例代次的同步撤销登记与上一代 AI 会话/元数据回收）是随「P0 SSH 资源回收」新增的两个
     子文件；`tests_probe/reclaim_tests.rs` 为对应的进程内 mock sshd 回收用例组。
   - **`Session.handle` 是 `Arc<tokio::sync::RwLock<Handle<SshHandler>>>`**：开通道 / exec / 子系统 /
     探活全部走读锁（并发常态），只有 `tcpip_forward` 走写锁。以前用互斥锁时，一条在途的
     `channel_open_session`（服务端不确认）会把关闭路径、其他页面的 exec 与探活一起堵死。
   - **所有可能无界的往返都有常量预算**（`CONNECT_BUDGET` / `OPEN_CHANNEL_TIMEOUT` /
     `HANDLE_LOCK_WAIT` / `FORWARD_REQUEST_TIMEOUT` / `TRANSPORT_DISCONNECT_TIMEOUT` /
     `SFTP_NEGOTIATE_TIMEOUT` / `SFTP_CLOSE_TIMEOUT` / `EXEC_OPEN_BUDGET`）。
5. **`config/` 目录模块（Batch 2B-2 已拆完）**：原 ~3.6k 行 `config.rs` 已拆为
   `config/{mod.rs,crypto.rs,history.rs,bookmarks.rs,hosts.rs,export.rs,import.rs,import_apply.rs,import_match.rs,settings.rs,tests.rs}`，
   每个生产子文件 ≤ 600 行。`mod.rs` 保留 `Store` 唯一 `data: Mutex` 锁、`load`/`save`/`snapshot`/
   `write_data_at`/`flush_*` 与公共导出；Batch 0C 的短锁快照 + 唯一 `.tmp` 原子写 + 历史锁内过滤截断
   优化 100% 保留；`crate::config::*` 对外公开导出签名不变（`encrypt_with_passphrase` / `clean_command` /
   `clean_history` / `HISTORY_*` 由 `mod.rs` 重导出）。子模块间单向分层：`crypto`/`history`/`bookmarks` 只依赖
   `mod.rs` 的 `Store`；`settings` 依赖 `mod.rs`（`Store`、`normalize_exec_mode`）；`hosts` 依赖 `mod.rs`
   （`Store`、`protocol_defaults`、`validate_jump_graph`）；`export` 依赖 `crypto` + `mod.rs`（`Store`、
   `validate_jump_graph`）；`import` 依赖 `crypto` + `mod.rs`（`Store`、`protocol_defaults`）；`import_match` 依赖
   `import::cred_key` 与 `hosts::cloud_same_instance`；`import_apply` 依赖 `import` + `import_match` + `mod.rs`
   （`Store`、`validate_jump_graph`）。`validate_jump_graph` 与 `normalize_exec_mode` 唯一定义在 `mod.rs`。
6. **`sftp/` 目录模块（Batch 2C-2 已拆完）**：原 ~2.2k 行 `sftp.rs` 已拆为
   `sftp/{mod.rs,meta.rs,transfer.rs,download_tree.rs,editor.rs,local_open.rs,tests.rs}`，
   每个生产子文件 ≤ 600 行。`mod.rs` 保留基础 CRUD 与对外公开门面（`crate::sftp::*` 外部签名、
   `normalize_sftp_path`/`is_windows_drive_path` re-export 100% 兼容）；Batch 0A 确立的 ≥8 MiB
   分段下载 `remote.seek(start)`、失败/取消先 drop 本地句柄再删半成品、串行 `.await remove_file`
   与上传独占 `.nbpart` 原子发布契约完整保留；依赖方向严格单向（`sftp/*` 只依赖
   `ssh` / `session_meta` / `events`，子模块间无循环依赖）。`transfer.rs` 聚合 upload/download
   超过 600 行上限，故将 `download_tree`/`download_one` 独立为 `download_tree.rs`。
7. **`transfer/` 目录模块（Batch 2C-3 已拆完）**：原 ~1.25k 行 `transfer.rs` 已拆为
   `transfer/{mod.rs,task.rs,engine.rs,ledger.rs,tests.rs}`，每个生产子文件 ≤ 600 行。
   `mod.rs` 保留 `TransferManager` 公开门面与 `session_meta` re-export 兼容，`GLOBAL_CONCURRENCY=2`、
   按 `sessionId` 排序锁序、`conflictId` `c-0/c-1`、终态不可逆（`Task::set_stage`/`settle`/
   `settle_final` 守卫）、`epoch` 校验全部不变。两项并发/吞吐修复：① 台账 `ledger_add`/`ledger_remove`
   改为短锁改内存 + `ledger_io` 闸内取快照 + pid+seq 唯一 `.tmp` + `spawn_blocking` 原子落盘
   （修复固定 `.tmp` 竞态与阻塞 Tokio worker）；② `stream_copy` 升级为 8 槽 × 64KB
   `mpsc::channel` 有界并发 reader/writer 管道（`stream_pipe`），按 512KiB / 120ms 阈值批量落账
   `task.state.bytes`，两端每 chunk 响应 cancel。`tests/transfer_relay.rs` 零修改仍通过。

8. **`rdp/` 与 `vnc/` 目录模块（Batch 2D-1 已拆完）**：原 2.2k 行 `rdp.rs` 与 1.2k 行 `vnc.rs`
   拆为 `rdp/{mod,cert,settings,input,frame_out,session,session_io}.rs` 与
   `vnc/{mod,protocol,framebuffer,input,session}.rs`，每个生产子文件 ≤ 600 行，`mod.rs` 保留
   `crate::rdp::*` / `crate::vnc::*` 既有公开路径与签名（含 `remote_frame` re-export 与
   `FrameOut` / `PointerState` / `RdpTlsStream` / `IdleBackoff`）。子模块只单向依赖基础层
   （`config` / `events` / `ssh` / `remote_frame` / `rdp_clipboard`），不反向依赖 `commands` /
   `transfer` / `sftp`。Batch 0A 的 `encode_frame_packet_rgb24_mode` 压缩开关分支、Batch 0C 的
   RDP pinned `interval` 剪贴板节拍与 VNC 空闲渐进退避（`IdleBackoff`）全部原样保留。
   `rdp_clipboard.rs` 的 `pbpaste`/`pbcopy` 读写与 1.2s 轮询线程以 `#[cfg(target_os = "macos")]`
   限定，非 macOS 只返回立即退出的 noop 线程句柄且读写为空，不再 fork 失败进程。
   `rdp_test.rs`、`vnc_test.rs`、`rdp_clipboard/tests.rs` 零修改通过。

9. **`session_log/`、`updater/`、`host_io/` 目录模块（Batch 2D-2 已拆完）**：原 2,375 行
   `session_log.rs`、1,905 行 `updater.rs`、1,899 行 `host_io.rs` 分别拆为
   `session_log/{mod,text_fmt,cast,worker,tests,tests_cast}.rs`、
   `updater/{mod,proxy,state,tests,tests_proxy}.rs`、
   `host_io/{mod,decode,validate,validate_keys,ssh_config,xshell}.rs`，每个生产子文件 ≤ 600 行；
   `crate::{session_log,updater,host_io}::*` 公开导出 100% 兼容。Batch 0A VNC 升级守卫
   （`updater::live_counts` 计入 `vnc.active_sessions()`）与 Batch 0C `scutil`/`install`
   `spawn_blocking` 完整保留；`host_io/validate.rs`（`ImportIssue` + `validate_items` + `format_issues`）
   本身接近 600 行，故把去重键与 `item_lines`/`hosts_array_start` 行号扫描拆到同目录
   `validate_keys.rs`（`pub use validate_keys::*` 保持路径不变）。`host_io_test.rs`、
   `import_export_acceptance.rs`、`commands_ipc_contract.rs` 与迁出内联测试零修改通过。

10. **`ai_tools/`、`ai_exec_guard/` 目录模块（Batch 2D-3 已拆完）**：`ai_tools/mod.rs`（1,215 行）与
   `ai_exec_guard` 的 `rules.rs`（1,385 行）/`rules_net.rs`（1,523 行）、`ai_tools/edit.rs`（1,060 行）
   拆分为 `ai_tools/{mod,audit,edit_handler,cmd_builders,exec_handler,edit,files,hostinfo,run}.rs`
   与 `ai_exec_guard/rules/{mod,destructive,git,containers}.rs` + `rules_write.rs`/`rules_interp.rs`/
   `rules_disconnect.rs`/`rules_net.rs`，`ai.rs` 尾部测试迁至 `ai_test.rs`、`edit.rs` 内联测试迁至
   `edit_tests.rs`；本次拆出的 `ai_tools/` 与 `ai_exec_guard/` 生产子文件均 ≤ 600 行，全后端生产
   `.rs` 均 ≤ 800 行（本次未触及的 `ai.rs` / `grant.rs` 为 765 / 771 行）；全部安全规则判定语义与 IPC 契约不变（`rules_net`
   保留 `in_exec_dir`/`sensitive_write_location`/`B_*` 兼容导出，既有 `tests_*` 与 `ai_tools/tests.rs`
   零修改通过）。两项资源泄漏收尾：`hostinfo::clear_session_cache(sid)` 在 `ssh:disconnect`、
   `PendingGuard` 回收、延迟探活 `reclaim_session` 与重连替换时清理主机信息/cwd 两张全局缓存
   （`hostinfo_tests.rs` 覆盖 IPC 路径）；`ForwardService` 用 `ConnTracker` 追踪每条规则已建立的
   L/D 转发连接，`stop` 与 `stop_by_session` 同步取消活跃连接并释放 TCP，`pump` 改为双向
   `tokio::join!` 半关闭刷完后自然收尾（`forward.rs` 新增连接断开回归测试）。至此 Batch 2
   后端拆分的 >1,000 行生产 `.rs` 文件清零（仅剩测试/测试支撑文件不受限）。

11. **前端底座解环与拆分（Batch 3A 已完成）**：`src/shared/host-util.js` 承接
   `PROVIDER_LABEL` / `DEFAULT_GROUP` / `escapeHtml` / `groupOf` / `hostAddressLabel`（原
   `core.js` / `hosts.js` 定义），`hosts.js` 保留 re-export；`terminal` / `monitor` / `sftp` /
   `tools` / `transfer` / `cloud` / `file-transfer` / `host-library` / `rail-cards` / `ai` / `rdp`
   改为直接引用该纯函数库，`hosts.js` 不再收到 9 个无关模块仅为 `escapeHtml` 的依赖，
   `terminal ↔ hosts` 循环已消除。`src/modules/snippets.js`（440 行）承接原寄居在
   `monitor.js` 的常用命令/填参弹窗/收藏逻辑，`monitor.js` 不再引用 `terminal.js`
   （仅保留单向 `terminal → monitor` 读取指标面板），`terminal ↔ monitor` 循环已消除。
   `core.js` 由 1,541 行拆为 8 行 re-export 门面 + `core/{state,base,modal-registry,modal-dialogs,
   ctx-menu,menu-controls,help-tips}.js`（最大 `ctx-menu.js` 571 行）；`entry.js` 由 2,372 行拆为
   109 行装配门面 + `entry/{about-modal,command-registry,context-menus,dom-bindings,e2e-probes,
   e2e-ui-probes,ipc-listeners,resizers}.js`（最大 `dom-bindings.js` 501 行）。既有导出路径/签名
   不变，Batch 0B 的单一 rAF `ResizeObserver` 合帧与弹窗观察器原样保留。测试侧
   `tests/helpers/entry-wiring.mjs` 改为用 VM synthetic 模块直接执行真实
   `entry/command-registry.js` / `context-menus.js`，`interaction-ux` / `updater` /
   `menu-conventions` / `palette-match` 不再对 `entry.js` 做函数体正则切片；其余源码断言
   指向各自新子模块（全量 `npm run test:unit` 1,191/1,191 通过）。

12. **`monitor/`、`settings/` 目录模块（Batch 3C-1 已完成）**：`src/modules/monitor.js`（1,962 行）
   拆为 17 行薄门面 + `monitor/{format,store,charts-series,charts,cards,l2,drawer}.js`（阶段 4 将
   `charts.js` 进一步拆为纯计算无 DOM 的 `charts-series.js` 246 行 + 悬停与绘制交互 `charts.js` 419 行）：
   `format.js` 数值/时间格式化与 spark/latClass；`store.js` 三层时序桶、多主机聚合与
   `monitorDotHosts` 轻量摘要；`charts-series.js` 无 DOM 纯计算（时间对齐、保极值降采样、
   `buildSmoothPath` 贝塞尔平滑、网络量程上限、二分定位与浮层布局/文案）；`charts.js` 承接
   L1/L2 SVG/DOM rAF 合帧悬停交互并封装 `seriesSnapshots`/悬停态（同时 re-export 兼容原有导出）；`cards.js` L1 迷你波形卡与
   主机卡 HTML + `renderL1` 装配；`l2.js` 诊断卡、L2 折线图（`renderTrendCharts`/`plotTimeSeries`/
   时间轴）与顶栏主机快切；`drawer.js` `renderMonitorDrawer` 路由（Batch 0B 隐藏态早退 +
   `#rp-mon-dot` 轻量同步 + 悬停清场）、空态/红点/交互与 `renderMonitorBar` 底栏遥测。
   `src/modules/settings.js`（1,223 行）拆为 275 行门面 + `settings/{keymap-ui,term-draft,term-font,term-theme}.js`
   （最大 `term-theme.js` 517 行）：`keymap-ui.js` 快捷键录制/冲突检测/冲突表与保存；`term-draft.js`
   草稿态与派生助手（`termDraft`/`savedTerminal`/`draftColors`/`mark*Dirty`）；`term-font.js` 字体/字号
   实时预览与套用（由 `term-theme.js` 拆出以满足 ≤600 行）；`term-theme.js` 应用外观/实时预览/
   10 套预设/16 色编辑器/导入导出。全部子文件 ≤ 600 行，依赖单向（`monitor.js`/`settings.js` 只做
   re-export；原 `settings` 门面与 `l2` 需要的回滚/重绘用 `configureKeymapUI` / `bindMonitorRedraw`
   在模块初始化注入回调消环）。`tests/monitor.test.mjs` 改用 `vm-module-loader` 递归加载真实子模块；
   `settings-general-ai-default` / `terminal-settings-v017` 静态契约改为对门面 + `settings/*.js`
   源码合集断言（断言一条不弱化）。前端全量门禁 1,192/1,192 通过。

13. **`hosts/`、`transfer/` 目录模块 + 主机列表性能（Batch 3C-2 已完成）**：`src/modules/hosts.js`
   （1,860 行）拆为 24 行薄门面 + `hosts/{prefs,refresh,status,sidebar,modal-state,protocols,
   modal-errors,modal-badges,modal-form,modal-save,modal,fingerprints}.js`（最大 `sidebar.js` 546 行）；
   `src/modules/transfer.js`（1,369 行）拆为 283 行门面（事件装配） + `transfer/{state,host-export,
   host-import,host-import-run}.js`（最大 `host-import.js` 440 行）。全部子文件 ≤ 600 行，两处门面
   逐名 re-export 原对外 API（`hosts.js` 仍保留 `host-util` 兼容导出）。依赖方向单向：
   `prefs → refresh / status / modal-state → protocols → modal-errors / modal-badges → modal-form
   → modal-save → modal`，`sidebar` 依赖 `prefs / status / modal / refresh`；`transfer` 子模块只向下
   依赖 `state.js` / `hosts.js` / 既有共享工具，`host-import-run` 导出预检与口令校验（`inspect` /
   `schedulePassCheck` / `checkPassNow` / `reportText` / `runApply`）供门面装配。
   性能：`sidebar.js` 侧栏渲染将分组条计数改为单趟遍历 `state.hosts` 同时产出 `groupSet` /
   `groupCounts` / `favCount`（消除按分组名重复 `.filter` 的 O(G×H)），列表按 `buckets` 分桶后经
   `DocumentFragment` 一次挂载，渲染前 `disconnect()` 暂停 `hostIndObserver`、末尾统一
   `syncHostIndicator()` 并让空态同样归零（消除重绘 childList 触发的二次量测与残留指示条）；
   `#host-search`、`#hl-search`、`#snippet-search` 输入边界加 120ms 防抖（`entry/host-search.js`、
   `host-library/view.js`、`snippets.js`），清空/回车立即刷新。
   测试：`host-modal-v2` / `host-group-strip` / `e2e/host_cloud_ux` 手写 loader 改用
   `vm-module-loader` 递归加载真实子模块（域外 stub 不变）；`group-order` 直读 `hosts/prefs.js`；
   `v0181-ui-followups` 源码断言指向 `hosts/fingerprints.js`；`host-library-behavior` 推进假定时器
   收敛防抖；新增 `tests/hosts-split-perf.test.mjs` 覆盖分组条单趟计数与 `#host-search` 防抖/清空/
   回车。前端全量门禁 1,196/1,196 通过（`lint:css --strict` 0/0/0、`token-contrast` 达标、`build:web`
   通过）。

14. **前端大文件治理终态（Batch 4A/4B/4C 已完成）**：前端目录按域收敛为
   `terminal/`（16 个子模块：激活、剪贴板、功能、hub、inline、布局、日志、分屏、选择器、
   会话、共享状态、split、状态栏、流、标签、WebGL）、`sftp/`（bookmarks/list/ops/pane/state）、
   `file-transfer/`（dnd/popover/store）、`remote-editor/`（cm-setup/state/view）、`rdp/`
   （input/pane/session）、`desktop-pipeline`（帧管线纯函数）、`ai-agent-ui/`、`ai-agent-run/`
   （bridge/chat/runner/scope-controller/sessions）、`ai-composer/`，全部保留原薄门面
   （`*.js` 逐名 re-export）与既有导出签名。本批最后收口 `src/modules/ai.js`（6,368 行）为
   102 行门面 + `ai/` 23 个域子模块：`config.js`（配置/密钥草稿）、`turn-dom.js` + `turn-end.js`
   （实时步骤/折叠回合 DOM）、`threads.js` + `thread-ui.js` + `thread-empty.js` + `thread-scope.js`
   （线程持久化/CRUD/空态/范围）、`drawer.js` + `drawer-rows.js`（会话抽屉/筛选/批量/导出）、
   `message-dom.js` + `stream.js` + `request.js`（消息体/流式渲染/请求状态机）、`send.js` +
   `compact-guard.js`（历史压缩/凭据守卫/发送主流程）、`models-modal.js` + `models-config.js`
   （连通性/模型拉取与配置弹窗）、`models-menu.js` + `context-meter.js` + `settings-panel.js`、
   `live-steps.js`、`confirm-anchor.js`、`bridge.js`（4B-1 注入的 `ai-agent-run` 桥）、
   `debounce.js`（输入 Token 估算与抽屉搜索共用的防抖工具）。Batch 4 拆分完成时所有 `ai/` 子文件均
   ≤ 600 行（当时最大 583 行），全前端 `src/` 保持 0 静态循环依赖；跨模块单赋值状态改走访问器（`isAiPinned()`、
   `nextThreadSeq()`），桥调用（`aiBridge.*`）只在运行时取值，避免 ESM 静态边成环。

   长会话性能：① `src/shared/markdown.js` 新增 `createMarkdownBlockStream` /
   `renderMarkdownBlocksCached`，流式帧只重解析末尾活跃块；只有硬边界后的已密封块（含其代码块
   HTML）直接复用——表格、有序/无序列表在分片未完成时不冻结，避免提前封块导致表格退化为段落、
   列表被拆散，非追加式重写自动回退全量，终态与一次性 `renderMarkdownBlocks` 字节级一致；② `#ai-input`
   的 Token 估算走 150ms 防抖（`src/modules/ai/debounce.js`），`#ai-context-popover` 隐藏时跳过
   15+ 内部节点写入，打开浮层立即补刷；③ `#ai-drawer-search` 120ms 防抖、清空立即刷新；
   ④ `bindAiScroll` 复用 `ResizeObserver` 并在重绑前 `disconnect()`，避免持有已移除节点。
   源码级契约测试（`brand-assets` / `keymap` / `p0-contract` / `settings-general-ai-default`）
   改为读取门面 + `ai/*.js` 源码合集（`tests/helpers/ai-source.mjs`），断言不弱化；新增
   `tests/ai-perf.test.mjs` 8 例覆盖流式代码块复用/逐前缀一致性、真实 `ai.js` 运行时
   `setAiBody` 增量 DOM 与全量一致、Token/抽屉搜索防抖与浮层隐藏跳过/打开补刷。
   前端全量门禁 1,228/1,228 通过。

15. **`host-library/` 目录模块 + 全仓漏导入静态守卫（Batch 4 收尾已完成）**：`src/modules/host-library.js`
   （1,006 行）拆为 146 行薄门面 + `host-library/{state,view,editing,actions}.js`（最大 `view.js` 421 行）：
   `state.js` 共享选中/活动分组/搜索词/拖拽时间戳/原地编辑会话与 `groupModel` / `validateGroupName` /
   `filterRows` 派生；`view.js` 分组左栏、主机表格、空态与批量条渲染及搜索防抖；`editing.js` 分组原地
   新建/重命名/删除状态机；`actions.js` 行/分组拖拽排序、批量移动/删除/打标签与星标。`openHostLibrary` /
   `bindHostLibrary` 两个导出签名不变，子模块依赖单向，渲染与编辑入口由门面经
   `configureHostLibraryEditing` / `configureHostLibraryActions` 注入回调（editing/actions 不反向 import
   view，避免成环）。同时修复 Batch 3C-2 拆分遗留缺陷：`hosts/sidebar.js` 的 `cloneThis` / `delThis`
   调用 `refreshHosts` 却未从 `./refresh.js` 导入（全量 E2E T7「克隆主机」超时的根因），补齐具名导入并在
   `tests/hosts-split-perf.test.mjs` 新增侧栏右键克隆/删除的刷新链路用例；新增
   `tests/helpers/js-free-identifiers.mjs`（轻量词法作用域扫描）与 `tests/no-undefined-imports.test.mjs`，
   对 `src/modules/**` + `src/shared/**` 做自由标识符扫描，要求全部未声明引用命中显式浏览器/内建全局
   白名单，杜绝拆分子模块漏 import 在运行时抛 `ReferenceError` 的同类回归。全仓 `src/` 非测试
   `.js`/`.css` 已无 >1,000 行文件（最大 834 行）。前端全量门禁 1,232/1,232 通过。

16. **AI 连接池 `ai-links/` 目录模块与生命周期修复（P0）**：`src/modules/ai-links.js`（旧 532 行）拆为
   171 行薄门面 + `ai-links/{pool,operations}.js`（298 / 618 行）：`pool.js` 承担条目形状/owners 身份集合/
   代次与可撤销 pending 意图/每主机串行队列/统一建链限流与失败清理台账；`operations.js` 承担
   `linkHost`/`linkHosts`/`reviveLink`/`unlinkHost`/`clearThreadLinks`/`ensureScopeOwners` 与超时撤销；
   门面保留 `handleLinkSessionStatus`/`setLinkLatency`/`probeLinkLatency`/`probeConnectedLinks` 与全部原导出签名。
   修复：① 普通/强制/自动恢复共享每主机在途 connectOp，等待旧 SID 断开后才建新链，过期成功只补断自身
   SID；② 范围替换用 `beginThreadScopeChange` 推进代次，首连期间清空/删除/批量后续任务不会把迟到成功写回
   `thread.scope`，最后 owner 离开后 pending 与连接均归零；③ `runner` 的自动恢复与工具重试前后复核当前
   run/线程/取消/实时范围，已移除主机绝不被自动连回，停止时 `activeRuns` 取消全部活跃工具（不再只取消最后
   一个）；④ 失败断开保留可重试清理，下一次建链前先补清理，避免新旧 SID 叠加。同时把 runner 的
   run 守卫/工具重试收口抽为 `ai-agent-run/run-guard.js`（67 行）、单台重连语义抽为
   `ai-agent-run/reconnect.js`（34 行），三个被改的生产文件（`ai-agent.js` 599 行、`runner.js` 594 行、
   `scope-controller.js` 600 行）均控制在 ≤600 行。
   **R1 返修（reviewer #405）**：⑤ `recoverGoneTarget` 在首个工具 IPC 之前、revive 等待之后各复核一次
   `hostStillAllowed`，被停止/换轮/移除后不再发第 2 次 IPC、不写 SID/索引、不误断共享 owner；⑥ 回合预检改走
   `ensureScopeOwners`：范围内健康共享 SID 也先登记本对话 owner（SID 复用绝不当作范围复用），历史共享范围
   真实调用路径 refs 2→1→0 不误断，idle 主机仍走限流 revive；⑦ 单选连续切换在第一次 await 前取代次
   （token）并撤销旧 pending，旧选择返回后不得覆盖最新选择；⑧ `applyScopeSelection` 把授权复位
   （清授权/下载污点/full 档降级/清 sendBlocked/落盘）排到 `clearThreadLinks` 之前，清空范围与新增共享主机
   都会真实复位。新增 `tests/ai-links.test.mjs`（真实模块 VM + 可挂起/可失败的独立后端 SID 桩 +
   `ensureScopeOwners` 用例）、`tests/ai-links-lifecycle.test.mjs`（真实 scope-controller 范围替换/首连清空/
   单选竞态/清空复位/共享主机复位时序）、`tests/ai-run-guard.test.mjs`（自动恢复前后范围/取消复核、
   revive 期间停止/换轮不重试不写索引与 untilAbort）与 `tests/ai-agent.test.mjs` 多工具同时取消用例；
   `tests/p0-contract.test.mjs` 改读门面+子模块源码合集并加 owners/代次/范围外拒绝断言。
   前端全量门禁 1,253/1,253 通过。

17. **阶段 4 前端结构治理与自动化架构门禁（已完成）**：
   - **`cast-player/` 目录模块**：原 834 行前端最大超标业务文件 `src/modules/cast-player.js` 拆为
     22 行薄门面 + `cast-player/{timeline,playback,library,index}.js`（181 / 328 / 221 / 162 行，全部 ≤ 350 行，零新增循环依赖）：
     `timeline.js`（无 DOM 纯函数：时间轴压缩、二分查找、操作合批编译、倍速推进、格式化、文件名清洗、列表过滤与快捷键/重命名/删除规则）、
     `playback.js`（xterm 创建、串行重放队列、播放/暂停/跳转循环与资源清理、`__castPlayerTestHooks`）、
     `library.js`（录像列表加载、选择、右键菜单、重命名、在文件夹中显示与删除）、
     `index.js`（弹窗生命周期、主题同步、UI 事件装配与统一 re-export）。
     同时将 `revealLocalPath` 下沉至 `core/base.js`（`core.js` 再导出），消除 `cast-player` 对 `file-transfer.js`
     的反向动态导入，使前端动态导入循环依赖集合从 18 个模块收紧至 17 个模块。
   - **`monitor/charts-series.js` + `monitor/charts.js` 职责拆分**：原 627 行 `src/modules/monitor/charts.js`
     拆分为无 DOM 纯计算模块 `src/modules/monitor/charts-series.js`（246 行：时间对齐序列、保极值降采样、
     Catmull-Rom 平滑路径、网络量程天花板、有序二分吸附、稀疏悬停区间守卫与 L1/L2 浮层文案/布局计算）与
     `src/modules/monitor/charts.js`（419 行：SVG/DOM 悬停合帧交互并完整 re-export 兼容原有导出），两文件均 ≤ 450 行。
   - **前端全局状态 6 大业务域边界收拢（`src/modules/core/state.js`）**：100% 向后兼容全部存量读取方，
     按 6 大业务域（工作区与终端 `workspace`、连接与会话 `session`、主机库与配置 `hostConfig`、文件传输 `transfer`、
     AI 助手 `ai`、监控 `monitor`）组织 JSDoc 契约定义与 `STATE_DOMAIN_KEYS` / `stateDomains` 实时零拷贝域视图，
     提供受控领域写/重置助手（`updateHostState`、`updateSettingsState`、`updateMonitorState`、`updateWorkspaceState`、
     `updateAiState`、`resetSessionTransientState`，经 `core.js` 再导出）。
   - **生产态 E2E 探针全量裁剪与自动化门禁 `scripts/check-arch-guards.mjs`**：补齐 `terminal/session.js`、
     `terminal/webgl.js`、`ui-contract.js` 中剩余 `__NB_E2E__` 分支的构建期 `globalThis.__NB_BUILD_E2E_PROBES__ !== false`
     门控，并在 `build.mjs` 导出共享配置构造器 `createAppEsbuildConfig`（`includeE2EProbes: false` 时启用 `minifySyntax: true`
     彻底裁剪死分支）；新增 `scripts/check-arch-guards.mjs` 复用同一真实配置（仅覆写 `write: false, metafile: true`，零磁盘写入）并接入
     `npm run check:arch`，自动校验 4 项架构不变量并由 `tests/cast-player-timeline.test.mjs`、`tests/monitor-charts-series.test.mjs`、
     `tests/arch-guards-and-state.test.mjs` 守护。

### Batch 2–4 目标拆分边界（不改变外部契约）

| 批次 | 范围 | 不变量 |
|---|---|---|
| Batch 2 | 拆 `commands.rs`：Batch 2A 已抽出 `state.rs`（`AppState`、`ConnectionLifecycle`、`RequestRegistration`、`AbortRegistry`、日志桥接、AI 工具取消表）与 `events.rs` / `session_meta.rs`；Batch 2B-1 已完成按领域拆为 `commands/` 目录模块（`mod.rs` 纯前缀路由，`nebula_invoke_generic<R>` 入口签名保留） | 所有 IPC channel 名、`{ok,data|error}` 信封与错误文案不变；`tests/commands_ipc_contract.rs` 不改一行仍通过 |
| Batch 3 | `sftp/` 目录模块已在 Batch 2C-2 拆完（CRUD / 元信息 / 传输 / 下载树 / 编辑器 / 本机打开边界；`ssh/` 已在 Batch 2C-1 拆完；`transfer/` 已在 Batch 2C-3 拆完（`mod/task/engine/ledger/tests`，含台账并发落盘与并发管道拷贝修复）；`rdp/` 与 `vnc/` 已在 Batch 2D-1 拆完（`rdp/{mod,cert,settings,input,frame_out,session,session_io}`、`vnc/{mod,protocol,framebuffer,input,session}`，非 macOS 剪贴板轮询下线）；`Endpoint` 等共享类型已在 Batch 2A 移入 `session_meta`） | `tests/resource_lifecycle.rs`、`slow_download.rs`、`ssh_forward_lifecycle.rs`、`transfer_relay.rs`、`rdp_test.rs`、`vnc_test.rs`、`rdp_clipboard/tests.rs` 不改一行仍通过 |
| Batch 4 | 历史拆分里程碑（已完成）：将前端 `src/modules` 大文件按域拆分为 `terminal/`、`sftp/`、`file-transfer/`、`remote-editor/`、`rdp/`、`ai-agent-ui/`、`ai-agent-run/`、`ai-composer/`、`ai-links/`、`ai/`、`host-library/` 与 `cast-player/` 并保留薄门面（`session_log.rs` 已在 Batch 2D-2 拆为 `session_log/`、`config.rs` 已在 Batch 2B-2 拆为 `config/`）。阶段 4 进一步将 `cast-player.js`（834 行）拆为 `cast-player/{timeline,playback,library,index}.js`（均 ≤350 行）、将 `monitor/charts.js`（627 行）拆为 `charts-series.js`（246 行）+ `charts.js`（419 行），全仓 `src/` 生产 JS/CSS 无 >1,000 行文件（由 `npm run check:arch` 持续门控） | `tests/*.test.mjs` 静态守卫、`npm run check:arch` 与 `npm run test:web` 不改语义；全前端 0 静态循环依赖 |

## 3. 核心 IPC 契约

- 注册的 Tauri command（共 5 个，见 `src-tauri/src/lib.rs`）：
  - 统一业务 IPC 入口：`#[tauri::command] async fn nebula_invoke(app, webview, state, lease, channel, payload, page_nonce)`；
  - 窗口与外观专用命令：`nebula_set_appearance`、`nebula_bring_all_windows_to_front`（独立于 `nebula_invoke` 巨型 `match`，避免窗口 drop glue 触发 macOS objc2 trait 递归上限 E0275）；
  - 测试模式专用命令：`nebula_test_result`、`nebula_test_pin_window`，二者均强制校验 `state.test_mode`（非测试模式返回拒绝）。
- 信封：所有普通业务通道（含 `sftp:statMeta`、`sftp:dirSize`）成功统一返回 `{ "ok": true, "data": <Value> }`；可预期失败返回 `{ "ok": false, "error": "<中文可读文案>" }`。
  少数需要让 JS `try/catch` 感知的硬错误（如录像目录越界、录像文件不存在）直接返回
  `Err(String)`（Tauri promise reject）。未知 channel 一律
  `{ok:false, error:"IPC 通道未授权: <channel>"}`。
- 前端事件订阅契约（`src/nebula-shim.js` `window.nebula.on`）：异步 `tauri.event.listen` 完成前若调用方已触发注销，内部置 `cancelled` 标志并在 `listen` resolve 后立即自动执行真实 `unlisten`，且注销函数幂等、吞并注册/注销异常避免未处理拒绝。
- 入口拆分（Batch 1C 测试接缝 + 主文档租约收口，行为与拆分前逐分支一致）：
  - `commands::nebula_invoke`（Wry 专用薄包装）：归一 `null` payload → `{}`；先通过 `ai::dispatch_wry`
    分发 Wry-only 分支 `ai:tool-exec`、`updater:{status,check,download,restart,skip}`；其余全部
    委托给 `nebula_invoke_with_page`（携带已验签的 `Option<ssh::PageAuth>`）。
  - `commands::nebula_invoke_generic<R: tauri::Runtime + 'static>(app: AppHandle<R>, state: &AppState, channel: String, payload: Value)`：
    以 `page = None` 委托给 `nebula_invoke_with_page`，集成测试用 `tauri::test::MockRuntime`
    直接黑盒调用，与生产入口共同汇入 `nebula_invoke_with_page<R>` 同一份前缀分发实现。
- channel 分组（以 `commands/*.rs` 及 `commands/{ssh,sftp}/` 各领域子模块的 match 分支为准，`mod.rs` 按 `前缀:`
  路由）：`app:*`、`clipboard:readText`、`local:reveal`、`hosts:*`、`sessionLog:*`、
  `ssh:*`（连接/断连/输入/只读/探活）、`session:endpoint`、`sftp:*`、`rdp:*`、`vnc:*`、
  `forward:*` + `forwards:*`、`transfer:*`、`log:*`、`ai:*`、`batch:*`、`cloud:*`、
  `bookmarks:*`、`history:*`、`fingerprints:*`、`dialog:*`、`plugins:info`、`updater:*`、
  `settings:*`。变更 channel 名/分支顺序前先跑 `tests/commands_ipc_contract.rs` 与
  `commands/tests.rs` 内联单测。
- 测试模式与生产态 E2E 探针门控：`NEBULA_TEST=1`、`NEBULA_USER_DATA`、`NEBULA_TEST_SAVE_PATH`；`test_mode`
  下日志目录隔离、`local:*` 不派生外部进程、`nebula_test_result`/`nebula_test_pin_window` 放行。集成测试需要真实扫描目录时用
  `test_mode=false` + `settings.sessionLog.dir=<绝对临时目录>` 隔离。
  - **构建期门控**：`build.mjs` 通过 `NEBULA_INCLUDE_E2E_PROBES`（设为 `0` 时置 `globalThis.__NB_BUILD_E2E_PROBES__ = false`）控制是否在发布产物中裁剪 E2E 探针代码。
  - **运行期门控**：`src/nebula-shim.js` 不再无条件置位 `window.__NB_E2E__`；仅 Rust 侧在 `test_mode=true` 时通过页面加载脚本注入 `window.__NB_E2E__ = true` 并派发 `nebula:e2e-enable` 事件触发 `entry.js` 幂等装配；`ui-contract.js` 常规生产态不安装 `MutationObserver`，仅在测试模式或开发者显式开启（`__NB_UI_CONTRACT__` / `?ui-contract` / `localStorage['nb.uiContract']='1'`）时启用。
- 主文档身份租约（`document_lease.rs`，不依赖 `ssh` / `commands` / `AppState`）：
  - 窗口装配：`tauri.conf.json` / `tauri.macos.conf.json` 的主窗口 `create:false`；`lib.rs`
    的 `setup` 用 `WebviewWindowBuilder::from_config` 先装 `on_navigation` /
    `on_web_resource_request` 再 `build`（首载响应与后续导航同受约束），窗口销毁事件 →
    `destroy_view`。每次本地可信顶层入口导航同步撤销该视图前代并预留唯一导航票据，
    凭据随该代主 HTML 响应交付（`<meta name="nebula-page-nonce">`），不按 URL / 到达顺序 /
    Finished / 事后 eval 认领。
  - `nebula_invoke` 实际签名：`nebula_invoke(app, webview, state, lease, channel, payload,
    page_nonce)`；`page_nonce: Option<String>` 是**顶层**可选参数（`src/nebula-shim.js` 从
    meta 读取后附加），不混入业务 `payload`；`commands::nebula_invoke_generic<R>` 与
    `{ok,data|error}` 信封不变。
  - 只有 AiLink 建连/断开（`ssh:connect` / `ssh:connectQuick` / `ssh:disconnect`，`sessionId` 以
    `ailink-` 开头或 `kind == "ailink"`）校验租约：入口 `commands::authorize_page` 取
    `lease.verify(&view_for_label(webview.label()), nonce)` 并把 `(Arc<DocumentLease>, PageLease)`
    包成 `ssh::PageAuth` 经 `nebula_invoke_with_page` → `commands::ssh::dispatch` 下沉到
    `SshService::connect_verified` / `disconnect_page`；缺证/过时/未知视图返回
    `{ok:false,error:"… (document_lease_missing|stale|unknown_view)"}` 有界失败。旧文档即使此前
    零业务 IPC、在 Started 之后迟到抵达也因 nonce 已换代在入口被拒；其它通道（终端/batch/settings/
    hosts）不查租约、零等待，`commands::nebula_invoke_generic<R>` 与信封不变。
  - **发布屏障与回收（页面租约 → SSH 生命周期）**：
    - `SshService::connect_inner` 在首个 `await` 前登记生命周期 token 并按 `PageBinding{instance,
      generation}` 写入 `page_bindings: Mutex<PageRegistry>`（同步短锁，不跨 await）；`PageAuth::
      with_current` 在 `connect_pending` 持有 `sessions` 锁的同一同步短临界区内复验当前文档，过时
      连接绝不入表、不发 `connected`、不写 `log_hosts`、不留 pending/探活，返回有界取消错误并交
      异步有界清理。
    - 文档换代/窗口销毁的租约失效订阅由 `state::install_document_reclaimer` 安装：回调同步调用
      `revoke_page(instance, generation)`（取消该视图该代在途 token、把已发布会话标记 `alive=false`
      并强关 fd 副本，不持异步锁），随后 `spawn` 异步 `cleanup_revoked` 按子代次/`SID`+`epoch`
      定向摘会话、pending、SFTP 缓存与轻量探活；仅当 `!has_live_or_pending(sid)` 时才清理
      `log_hosts` / `stop_monitor` / `forwards.stop_by_session`，避免旧代回收误伤同 SID 新代。
    - `ssh:disconnect` 的 AiLink 分支凭 `PageAuth` 复验后走 `disconnect_page(&sid, binding)`；AiLink
      成功建连不写终端 `log_hosts`（仅非 AiLink 写），终端/batch 行为不变。
  - 原生入口信号（锁版 tauri 2.11.6 / wry 0.55.1）：三端 `on_navigation` 只给 URL（无导航 id /
    主框架标记）；`on_web_resource_request` 只在 `tauri` 自定义协议生效、三端都可改写响应体与
    响应头；主文档请求判据 = `Sec-Fetch-Dest: document`（Chromium/WebView2）或
    `Upgrade-Insecure-Requests`（WebKit 系，Fetch forbidden header，JS 不可伪造）；交付的入口
    文档响应带 `Content-Security-Policy: frame-src 'none'; child-src 'none'`（子框架在引擎层
    被拦，不会触发原生入口换代）与 `Cache-Control: no-store`。
  - 三端入口信号证据（锁版源码 `wry 0.55.1` / `tauri 2.11.6`）：
    - Linux WebKitGTK 2.50.6（**实测**：真窗口 + wkprobe 1–4）：`on_navigation` = `decide-policy`（只给 URI，可取消）；`on_web_resource_request` 可读 method/headers、可改 body 与响应头；主文档判据 `Upgrade-Insecure-Requests`（fetch 无此头，JS 伪造 `Accept` 无效）。
    - Windows WebView2（仅源码，**未实测**）：`NavigationStarting` + `SetCancel`（`wry/webview2/mod.rs:675`）；`WebResourceRequested` 带 headers 迭代器（`:955`/`:1056`）；主文档判据 `Sec-Fetch-Dest: document`。
    - macOS WKWebView（仅源码，**未实测**）：`decidePolicyForNavigationAction`；`WKURLSchemeHandler` 把 `allHTTPHeaderFields` 传入请求、响应头全量回写（`wry/wkwebview/class/url_scheme_handler.rs:125-248`）；WK 无 `Sec-Fetch-*` → 走 URI 头判据。
    - 未实测端复跑：`npm run build:web` → `cargo tauri build`（或 `tauri dev`）→ DevTools 取 `<meta name="nebula-page-nonce">` → `location.reload()` 后旧值应得 `document_lease_stale`；`window.open('index.html')` 应为 `null`；`iframe` 应被 CSP 拦。

## 4. 共享状态与并发契约（`AppState`，定义于 `state.rs`）

| 字段 | 职责与并发规则 |
|---|---|
| `store: Arc<Store>` | 主机库与设置唯一读写口；在 `write_lock` 下分别访问 `data: Mutex<Value>` 与叶子锁 `load_error`（锁序分别为 `write_lock` → `data` 与 `write_lock` → `load_error`，叶子锁内不再取其它锁），全部同步/异步/导入/退出落盘经 `write_lock` 串行取最新快照并原子写盘（杜绝旧快照覆盖新快照）；显式保存失败必须向上返回不得静默吞没；配置读取或 JSON 解析损坏时进入损坏保护态（`load_error`），禁止常规写盘与退出 `flush_*` 自动覆盖磁盘原文件，须经 `backup_corrupt_and_unlock` 备份为 `nebulashell-config.json.corrupt.<ts>[.<n>].bak` 后解锁；凭据加密 `Store::enc` 失败直接返回 `Err` 禁止降级写入可逆 `plain:`（读取侧仅保留历史 `plain:` 的只读兼容解密） |
| `ssh: Arc<SshService>` | 会话表 `sessions: AsyncMutex<HashMap<String, Arc<Session>>>`；`connect` 用 pending token 取消旧连接；`disconnect` 顺序：摘 pending → cancel token → 摘 session → `alive=false` → 停探活 → `forget_sftp` → `shut_down_session`；`page_bindings: Mutex<PageRegistry>`（同步短锁）登记已验签 AI 连接与视图代次，供租约失效回调同步撤销（`revoke_page`）后异步定点清理（`cleanup_revoked`） |
| `forwards: ForwardService` | `running: Mutex<HashMap<ruleId, RunningEntry>>` + `conns: Mutex<HashMap<ruleId, Arc<ConnTracker>>>`；`entry_is_running` 对 `kind=='R'` 视为仍在运行（远端监听靠 `RemoteForward` 句柄）；`stop_by_session` 在 `ssh:disconnect` 内调用，停止监听同时取消既有活跃连接 |
| `transfers: Arc<TransferManager>` + `transfer_aborts` | 任务台账 `GLOBAL_CONCURRENCY=2`（`transfer/mod.rs` 唯一并发信号量），锁按 `sessionId` 排序防死锁；临时文件 `.nbpart-*` 记 `temps`，清理台账落盘走 `ledger_io` 串行闸 + pid/seq 唯一 `.tmp` + `spawn_blocking`；`epoch` 在 submit 时校验，重连后旧操作被拒 |
| `logs: Mutex<HashMap<sid, LogEntry>>` + `log_hosts` | 活跃录制表；`LogEntry::active()` 为真时 `sessionLog:renameCast` / `deleteCast` 返回 `该录像正在录制中，请先停止录制`；断开不停录（日志跟会话走）；**AiLink 临时无 PTY 会话不拥有终端录制元数据**：`log:start` / `log:stop` / `log:status` 在 `logs/guard.rs` 按 `SessionKind::from_session_id`（sessionId 前缀，不信 payload 类型声明、不查当前 epoch）在任何录制副作用之前隔离 `ailink-` 目标并返回 `AI 临时会话不支持终端录制`，不得仅凭 sid 新建、覆盖或删除其 `log_hosts`；AiLink 成功建连也不写 `log_hosts`，页面回收仅在无同 SID 存活/在途会话时清其 `log_hosts`/monitor/forward；终端（启动/停止/断开不停录）与 batch 行为不变 |
| `monitors: Mutex<HashMap<sid, JoinHandle>>` | 会话探活任务，重复 `start_monitor` 先 abort 旧任务（见 `tests/monitor_lifecycle.rs`） |
| `connection_lifecycle(sid)` | 进程级 `OnceLock` 弱引用表；`activation: tokio::sync::Mutex<()>` 串行化连接/断连，`begin()` 生成新 token 并使旧 token 置位 |
| `ai_aborts` / `batch_aborts` / `ai_threads` / `updater` / `test_results` / `force_exit` | 按流/按批取消注册表、AI 线程存储（`AiThreads` 与 `Store` 对齐：在 `write_lock` 下直接检查叶子锁 `load_error`，线程表与脱敏缓存另按 `write_lock` → `inner.threads` → `inner.clean_cache` 锁序串行事务提交，防旧快照反超及损坏覆写，经 `backup_corrupt_and_unlock` 备份恢复）、升级状态机、测试模式结果、强制退出标志 |

约定：跨 await 不得持有 `std::sync::MutexGuard`；请求级取消登记优先使用 `RequestRegistration`
（`Drop` 仅在槽位仍指向自身时移除，防误删替代请求；AI 工具执行目前另有独立的 `RunGuard` 与
`state::ai_tool_runs` 取消表）；任何「替换式」资源（连接、探活任务、转发 listener）必须先撤销旧的再发布新的。

## 5. 流式与文件数据路径不变量

- **句柄移交与会话发布同一临界区**：`connect_pending` 在 `sessions` 锁内移交 SetupHandles 并登记
  会话，二者之间没有 `await`。同 SID 替换在释放发布屏障前强关旧代 TCP，独立任务按代次清理旧 SFTP
  缓存和协商闸门；发布者取消不影响旧代收尾。
- **开通道时取消**：独立任务负责接收迟到的通道确认，回执携带关闭守卫；确认到期未返回，或无法发送
  CHANNEL_CLOSE 时，通过 fd 副本结束对应代次的 transport。SFTP stream 移交缓存前也有强关守卫。
- **断开上限**：整段优雅断开预算 250 ms；调用被取消或超时时，fd 副本仍执行 `shutdown(Both)`，
  无需等待 russh 的句柄读写锁。**主文档发布屏障**：`connect_pending` 在 `sessions` 锁内通过
  `PageAuth::with_current` 同步复验租约后才移交句柄与入表（闭包内零 await）；租约失效回调只用同步
  `PageRegistry` 撤销在途 token / 强关已发布会话 fd，再 `spawn` 异步按代次清理，旧代绝不误伤同 SID
  新代；页面换代后旧文档的迟到建连/断开在入口与发布点双重被拒。
- 终端与编辑数据路径：SSH 网络协议处理在 Rust `ssh/connect.rs`，终端输入走 `ssh:write`、输出经 Rust shell 数据泵发 `ssh:data` 事件到前端并由 `terminal/stream.js` 微任务合批写入 xterm（不经 SFTP/文件接口）；远程文件在线编辑内容走业务 IPC（`sftp:readText` / `sftp:writeText`）；RDP/VNC 画面走二进制 Channel。
- SFTP 通道自愈与操作语义分离（`commands/sftp/`：`ops.rs` / `mod.rs`）：
  - 只读操作（`sftp_readonly_op`：`list` / `download` / `downloadTree` / `openRemote` / `readText`）绑定 `(epoch, sftp)`，命中死通道（`Timeout` / `session closed` / `UnexpectedEof`）时按 `(epoch, Arc::ptr_eq)` 条件清理缓存，仅在会话仍处于同一 `epoch` 时重开 SFTP 重试 1 次；重试失败时同时保留首次与重试两次失败原因。
  - 非幂等变更操作禁止超时/断链后自动重放：
    - `mkdir` / `rename` / `chmod` / `upload` / `writeText` 经 `sftp_mutate_op` 执行，命中死通道时仅按原 `(epoch, Arc::ptr_eq)` 清理缓存并直接返回失败信封；
    - `sftp:remove` 不经 `sftp_mutate_op`，直接调用 `crate::sftp::remove_checked`，同样禁止自动重放，并依据结构化 `err.channel_dead` 按 `(epoch, Arc::ptr_eq)` 清理缓存；递归删除汇总目录 `remove_dir` 失败，不再忽略目录删除错误而报虚假成功；上传下载默认不覆盖、`EXCLUDE` 独占创建、发布用 rename。
- `ai_tools` 范围与会话绑定（fail-closed）：`ai:tool-exec` 与 `ai:rollback-edit` 共用 `validate_tool_scope` / `validate_tool_session`，强制要求合法非空 `runScope`、目标 `hostKey` 与 `linkedSessions` 白名单（缺项或类型非法一律拒绝，不再静默放行），并在执行前一次性校验目标 `sid` 活跃会话的真实主机键与请求 `hostKey` 一致且绑定当前连接 `epoch`（`ValidatedToolSession`），杜绝多主机错位或重连换代后跨会话执行。
- `transfer/` 编排全在 Rust：`CHUNK=64KiB`、`PIPE_SLOTS=8`（`stream_pipe` 有界并发管道）、`MAX_DEPTH=128`、`MAX_ENTRIES=100_000`、
  `RENAME_ATTEMPTS=1000`、`MAX_RETAINED=100`；终态（`done/done-partial/partial/failed/
  cancelled/interrupted`）不可回退，冲突决策通过 `resolve_conflict(taskId, conflictId, {policy, applyToAll})`
  送达（`conflictId` 按任务内序号 `c-0`、`c-1`…）。
- 无关功能不得引入对旧形态的兼容层；价格/额度/上限类业务参数落配置不写死。

## 6. 测试安全网地图

| 测试 | 保护对象 | 方式 |
|---|---|---|
| `src-tauri/tests/commands_ipc_contract.rs` | IPC 分发契约：未知 channel 信封、`hosts:*`/`settings:*`/`sessionLog:*` CRUD 与校验失败信封、只读不改状态、活跃录制护栏、本地路径/外链守卫 | `MockRuntime` + `nebula_invoke_generic` 黑盒 |
| `src-tauri/src/commands/tests.rs` `active_recording_rejects_rename_and_delete_through_ipc` | 活跃录制时 `renameCast`/`deleteCast` 拒绝（替代旧 `include_str!` 源码自读） | 真实 IPC 调用 + 真实临时录像目录 |
| `src-tauri/tests/transfer_relay.rs` | 跨主机单文件/嵌套目录字节一致、冲突策略 skip/rename/overwrite/目录 merge/applyToAll、取消清理 `.nbpart`、终态不可逆、epoch 过期拒绝 | 两台真实协议 mock sshd（内存 SFTP） |
| `src-tauri/src/transfer/tests.rs` | 类型位分类/远端路径助手、终态不可逆守卫、台账双并发 `ledger_add`/`ledger_remove` 原子落盘无 `.tmp` 残留、1.5MB 管道字节逐字节一致、中途 cancel 无死锁及时退出 | 纯 Rust 单测（含 4 worker 多线程 runtime 与 duplex 慢源） |
| `src-tauri/tests/ssh_forward_lifecycle.rs` | L 本地转发与 D SOCKS5（IPv4/域名编码）真实转发、停止后端口关闭、`ssh:disconnect` 回收转发与会话状态 | 真实协议 mock sshd + 回环 echo |
| `src-tauri/tests/resource_lifecycle.rs` | 连接/通道不泄漏（russh `Handle::drop` 回归） | 计数型 mock sshd |
| `src-tauri/src/ssh/tests_probe/reclaim_tests.rs` | 建连取消/页面换代/通道超时/迟到发布/跳板清理的资源回收：真实 TCP 连接计数（服务端 accept→会话结束、Linux 客户端 `/proc/net/tcp` ESTABLISHED，排除 TIME_WAIT）、`Observed.active` 在收到 `CHANNEL_CLOSE` 或连接结束后回落、100 轮同目标独立 AI SID 顺序重连活跃恒为 1；同址重载旧文档凭据被拒、新文档正例、在途 AI 建连被同步撤销、旧代清理迟到不误删同 SID 新代会话/探活；`commands/tests_page_lease.rs` 的 `page_*` 三项走 IPC 覆盖旧页零前置 IPC 迟到拒绝、换代替换不发 `connected`/不入表/不写 `log_hosts`、多 WebView 隔离与终端/batch 不受影响 | 进程内 russh mock sshd（`port: 0`）+ 动态回环 + MockRuntime IPC |
| `src-tauri/tests/slow_download.rs` | 慢链路大文件下载与自愈 | mock sshd SFTP 读延迟 |
| `src-tauri/tests/monitor_lifecycle.rs` | 重复 `start_monitor` 不累积探活任务 | MockRuntime |
| `src-tauri/tests/{ai_threads_ipc,credential_roundtrip,host_config_ux,import_export_acceptance,integration,latency_probe,ops_note_field,persistence_across_restart,sftp_editor}.rs` | AI 线程 IPC、凭据往返、主机配置/导入导出、SFTP 编辑器、持久化等 | 单元/集成混合 |
| `src-tauri/src/*_test.rs` | 模块级单元测试（Store、SSH、SFTP、RDP、VNC、Monitor、Cloud、AI guard 等）；`rdp_test.rs` / `vnc_test.rs` / `rdp_clipboard/tests.rs` 仍经 `crate::rdp::*` / `crate::vnc::*` 门面路径导入，目录拆分后零修改通过 | 纯 Rust |
| 前端 `tests/*.test.mjs`、`src/modules/*.test.mjs`、`src/shared/*.test.mjs`、`e2e/*.test.mjs` | UI 契约与核心行为：焦点环、图标注册、菜单约定、CSS 守卫、AI 作用域、主题、覆盖层、终端、`nebula-shim` 取消竞态与 E2E 探针门控（`tests/nebula-shim-and-probes.test.mjs`）、阶段 2 一致性与范围守卫（`tests/s2-consistency-and-scope.test.mjs`）、回放纯时间轴（`tests/cast-player-timeline.test.mjs`）、监控图表纯序列计算（`tests/monitor-charts-series.test.mjs`）、架构健康门禁与状态域收拢（`tests/arch-guards-and-state.test.mjs`）等 | `node --test`（`npm run test:unit`） |
| `e2e/ui.e2e.mjs`、`e2e/layout.e2e.mjs` | 真实构建 UI e2e 与布局审计 | `npm run test:web` / `node scripts/ui-check.mjs` |

所有集成测试端口均为动态（mock sshd `port: 0`、转发 `bindPort: 0`、回环 echo
`127.0.0.1:0`），mock sshd 需本机 `node`；不写死端口，不依赖外部网络。

## 7. 静态门禁与验证命令

```bash
# 前端/静态单测 + 全量 CSS 门禁 + 自动化架构健康门禁 + 构建
npm run test:unit && npm run lint:css:all && npm run check:arch && npm run build:web

# 发布脚本单测
python3 -m unittest discover -s tests -p 'release_scripts.test.py'

# Rust 门禁(容器 nebula-buildenv:1,容器内 CARGO_HOME=/cargo, CARGO_TARGET_DIR=/target)
cargo fmt --check
cargo test --all-targets
```

- 自动化架构健康门禁 `npm run check:arch`（`scripts/check-arch-guards.mjs`，仅使用仓内 `esbuild` 与 Node 内置模块，全程 `write: false` 内存打包、零磁盘写入副作用）强制校验 4 项基线：
  1. 前端生产 ESM 静态循环依赖 === 0；
  2. 含动态导入的跨领域循环依赖集合规模 ≤ 17 个模块（阶段 4 将 `cast-player` 解耦出环后自 18 收紧至 17）；
  3. `NEBULA_INCLUDE_E2E_PROBES=0` 真实构建配置内存打包产物中绝对不包含 `window.__nbTest`、`__NB_E2E__`、`__NB_TERM_OPTIONS__`、`__NB_TERM_TEXT__`、`__NB_TERM_CELL__` 全部 5 项测试探针；
  4. 重点拆分业务文件（`cast-player.js` 及 `cast-player/*.js`、`monitor/charts.js`、`monitor/charts-series.js`）均 ≤ 500 行，且全仓 `src/` 生产 JS/CSS 无任何文件超过 1,000 行。
- 三项 UI 静态守卫（`tests/focus-spec.test.mjs`、`tests/icons-registry.test.mjs`、
  `tests/menu-conventions.test.mjs`）与 CSS 契约 `scripts/lint-css-contract.mjs --strict`
  约束任何新 UI 控件；焦点环/边框/圆角遵循全局规则，不做组件级变体。
- CI（`.github/workflows/ci.yml`）在 ubuntu/macos/windows 上跑 `cargo test --all-targets`
  与前端门禁；worktree 内跑 Cargo 前需保证 `<worktree>/dist` 存在（`tauri.conf.json`
  的 `frontendDist` 指向 `../dist`）。
- 全量 e2e（`npm run test:web`）只在发布前或明确要求时跑；日常改动用定向集成测试 +
  静态门禁即可，但提交/发版前必须全绿。
