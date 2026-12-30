//! `ai:*` / `cloud:*` / `updater:*`（含纯数据入口 `ai_data_invoke` 与 Wry 专属分支）。
use super::{err_msg, ok, string_array, AppState};
use serde_json::{json, Value};

/// AI 会话历史 / 路径守卫 / 凭据脱敏这几条纯数据 IPC 的实现。
///
/// 与 `nebula_invoke` 里的分支一一对应，但不依赖 `AppHandle`：单元测试可以直接
/// 传 `&AppState` 覆盖「写盘/淘汰/清理/脱敏/策略映射」的真实语义，而不必构造
/// Tauri runtime。返回 `None` 表示该命令需要 UI（系统保存对话框），由调用方继续。
pub fn ai_data_invoke(
    state: &AppState,
    channel: &str,
    payload: &Value,
) -> Option<Result<Value, String>> {
    Some(match channel {
        // 列表:顺带把生效上限与保护态信息一起给前端,避免两边各读一份配置算出不同结果。
        "ai:threads" => {
            let max = state.store.ai_max_threads();
            let load_err = state.ai_threads.load_error();
            ok(json!({
                "threads": state.ai_threads.list(),
                "maxThreads": max,
                "degraded": load_err.is_some(),
                "error": load_err,
            }))
        }
        // 保存/更新单条脏会话。evicted 是被上限挤掉的会话 id,前端据此同步内存态。
        "ai:threadsSave" => {
            let thread = payload["thread"].clone();
            if !thread.is_object() {
                return Some(err_msg("缺少会话数据"));
            }
            let max = state.store.ai_max_threads();
            match state.ai_threads.upsert(thread, max) {
                Ok(evicted) => ok(json!({ "saved": true, "evicted": evicted, "maxThreads": max })),
                Err(e) => err_msg(e),
            }
        }
        // 删除单条或批量:ids 为空时不动任何数据(防误清)。
        "ai:threadsDelete" => {
            let ids = string_array(payload, "ids");
            match state.ai_threads.remove(&ids) {
                Ok(removed) => ok(json!({ "removed": removed })),
                Err(e) => err_msg(e),
            }
        }
        // 批量清理:all / unpinned / empty;keepId 为当前活动会话,永不清理。
        "ai:threadsClear" => {
            let mode = payload["mode"].as_str().unwrap_or("all");
            let keep = payload["keepId"].as_str().filter(|s| !s.is_empty());
            match state.ai_threads.clear(mode, keep) {
                Ok(removed) => ok(json!({ "removed": removed })),
                Err(e) => err_msg(e),
            }
        }
        // 导出:空内容直接拒绝;测试模式落 NEBULA_TEST_SAVE_PATH,否则交给调用方弹对话框。
        "ai:threadsExport" => {
            let markdown = payload["markdown"].as_str().unwrap_or("");
            if markdown.is_empty() {
                return Some(err_msg("没有可导出的内容"));
            }
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_SAVE_PATH") {
                    if let Err(e) = std::fs::write(&p, markdown) {
                        return Some(Err(e.to_string()));
                    }
                    return Some(ok(json!({ "path": p })));
                }
            }
            return None;
        }
        // 路径守卫:与工具侧共用 paths::path_policy,前端不再自带一份正则副本。
        // 支持单条 (`path`) 与批量 (`paths`: `@` 补全一次判一屏)。
        "ai:guard-path" => {
            let policy_of = |p: &str| match crate::ai_exec_guard::path_policy(p) {
                crate::ai_exec_guard::PathPolicy::Deny => "deny",
                crate::ai_exec_guard::PathPolicy::Redact => "redact",
                crate::ai_exec_guard::PathPolicy::Allow => "allow",
            };
            if let Some(paths) = payload["paths"].as_array() {
                let out: Vec<Value> = paths
                    .iter()
                    .map(|p| json!(policy_of(p.as_str().unwrap_or(""))))
                    .collect();
                return Some(ok(json!({ "policies": out })));
            }
            let path = payload["path"].as_str().unwrap_or("");
            ok(json!({ "policy": policy_of(path) }))
        }
        // 输入侧凭据检测/脱敏:同一套 redact 规则,count = 0 即未命中。
        "ai:redact" => {
            let text = payload["text"].as_str().unwrap_or("");
            let (clean, count) = crate::ai_exec_guard::redact(text);
            ok(json!({ "text": clean, "count": count }))
        }
        _ => return None,
    })
}

/// 云实例默认名:{云}-{区域}-{IP}。仅在实例没有名字时使用。
fn default_cloud_name(it: &Value) -> Value {
    let provider = it["cloud"]["provider"].as_str().unwrap_or("");
    let vendor = match provider {
        "lighthouse" => "腾讯轻量",
        "tencent" | "cvm" => "腾讯云",
        "aliyun" => "阿里云",
        other => other,
    };
    let region = it["cloud"]["region"].as_str().unwrap_or("");
    let ip = it["host"].as_str().unwrap_or("");
    json!(format!("{}-{}-{}", vendor, region, ip))
}

/// Wry 运行时专属分支：`ai:tool-exec` 与 `updater:*` 依赖具体 `tauri::AppHandle`
/// 签名（ai_tools / updater），在 `nebula_invoke` 入口先行分发；其余通道交给
/// `dispatch` / `nebula_invoke_generic`。信封与业务行为与原实现逐分支一致。
pub(super) async fn dispatch_wry(
    app: &tauri::AppHandle,
    state: &AppState,
    channel: &str,
    payload: &Value,
) -> Option<Result<Value, String>> {
    Some(match channel {
        // AI 主机工具：结果统一放在 data 里，status 字段区分完成/待确认/出错。
        "ai:tool-exec" => ok(crate::ai_tools::tool_exec(app, state, payload).await),
        // 自动升级:状态 / 检查 / 下载安装 / 会话保护重启 / 跳过版本。
        // 业务逻辑全在 updater.rs,这里只做信封包装。
        "updater:status" | "updater:check" | "updater:download" | "updater:restart"
        | "updater:skip" => match crate::updater::handle(app, state, channel, payload).await {
            Ok(data) => ok(data),
            Err(e) => err_msg(e),
        },
        _ => return None,
    })
}

pub(super) async fn dispatch<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: &str,
    payload: Value,
) -> Result<Value, String> {
    match channel {
        // 云账号 SecretKey 明文按需揭示:编辑器默认只显示实际长度的 • 掩码,
        // 用户点眼睛才单取明文(与主机弹窗 hosts:revealSecret 同一语义)
        "cloud:revealSecret" => match state
            .store
            .cloud_account_creds(payload["id"].as_str().unwrap_or(""))
        {
            Ok((_key, secret, _endpoint, _vendor)) => ok(json!({ "value": secret })),
            Err(e) => err_msg(e),
        },
        "cloud:accounts" => ok(json!({
            "accounts": state.store.get_settings()["cloudAccounts"]
        })),
        "cloud:saveAccount" => {
            let r = state.store.save_cloud_account(
                payload["id"].as_str().unwrap_or(""),
                payload["label"].as_str().unwrap_or(""),
                payload["vendor"].as_str().unwrap_or("tencent"),
                payload["keyId"].as_str().unwrap_or(""),
                payload["secret"].as_str().unwrap_or(""),
                payload["endpoint"].as_str().unwrap_or(""),
            );
            match r {
                Ok(id) => ok(id),
                Err(e) => err_msg(e),
            }
        }
        "cloud:deleteAccount" => match state
            .store
            .delete_cloud_account(payload["id"].as_str().unwrap_or(""))
        {
            Ok(n) => ok(json!({ "removed": n })),
            Err(e) => err_msg(e),
        },
        // 凭据校验:保存前做一次与"拉取全部"同路径的全量只读扫描(不落库),
        // 报出的地域数/实例数即真实拉取结果;个别地域失败不阻断,附 errorCount。
        // keyId/secret 留空时回退到已保存账号的值(编辑场景无需重输密钥)。
        "cloud:testAccount" => {
            let id = payload["id"].as_str().unwrap_or("");
            let mut vendor = payload["vendor"].as_str().unwrap_or("tencent").to_string();
            let mut key = payload["keyId"].as_str().unwrap_or("").trim().to_string();
            let mut secret = payload["secret"].as_str().unwrap_or("").trim().to_string();
            let mut endpoint = payload["endpoint"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_string();
            if !id.is_empty() && (key.is_empty() || secret.is_empty()) {
                match state.store.cloud_account_creds(id) {
                    Ok((k, s, ep, v)) => {
                        if key.is_empty() {
                            key = k;
                        }
                        if secret.is_empty() {
                            secret = s;
                        }
                        if endpoint.is_empty() {
                            endpoint = ep;
                        }
                        if payload["vendor"].as_str().unwrap_or("").is_empty() {
                            vendor = v;
                        }
                    }
                    Err(e) => return err_msg(e),
                }
            }
            let r = if vendor == "aliyun" {
                crate::cloud::aliyun_probe(&key, &secret, &endpoint).await
            } else {
                crate::cloud::tencent_probe(&key, &secret, &endpoint).await
            };
            match r {
                Ok((regions, instances, services, error_count)) => ok(json!({
                    "regionCount": regions,
                    "instanceCount": instances,
                    "services": services,
                    "errorCount": error_count,
                })),
                Err(e) => err_msg(e),
            }
        }
        // 一键拉取:按账号(可多个)全区域探测并拉取实例。
        // 腾讯云一次拉 CVM+轻量;单账号/单区域失败不阻断,错误汇总返回。
        "cloud:fetchAll" => {
            let ids = string_array(&payload, "accountIds");
            if ids.is_empty() {
                return err_msg("请先添加云账号");
            }
            let mut instances: Vec<Value> = Vec::new();
            let mut errors: Vec<String> = Vec::new();
            for id in &ids {
                let (key, secret, endpoint, vendor) = match state.store.cloud_account_creds(id) {
                    Ok(c) => c,
                    Err(e) => {
                        errors.push(e);
                        continue;
                    }
                };
                let r = if vendor == "aliyun" {
                    crate::cloud::aliyun_fetch_all(&key, &secret, &endpoint).await
                } else {
                    crate::cloud::tencent_fetch_all(&key, &secret, &endpoint).await
                };
                match r {
                    Ok((mut list, mut errs)) => {
                        // 默认名 {云}-{区域}-{IP};已命名的实例保留原名
                        for it in list.iter_mut() {
                            it["cloud"]["accountId"] = json!(id);
                            if it["name"]
                                .as_str()
                                .map(|s| s.trim().is_empty())
                                .unwrap_or(true)
                            {
                                it["name"] = default_cloud_name(it);
                            }
                        }
                        instances.append(&mut list);
                        errors.append(&mut errs);
                    }
                    Err(e) => errors.push(e),
                }
            }
            ok(json!({ "instances": instances, "errors": errors }))
        }
        "ai:revealApiKey" => match state.store.reveal_ai_api_key() {
            Ok(key) => ok(json!({ "apiKey": key.unwrap_or_default() })),
            Err(e) => err_msg(e),
        },
        "ai:models" => {
            let (saved, saved_key) = state.store.ai_saved_config_and_key();
            let config = crate::ai::resolve_request_config(&saved, Some(&payload), &saved_key);
            match crate::ai::list_models(
                &config.protocol,
                &config.base_url,
                &config.api_key,
                config.idle_timeout,
            )
            .await
            {
                Ok(ids) => ok(json!(ids)),
                Err(e) => err_msg(e),
            }
        }
        "ai:chat" => {
            let request_id = payload["requestId"].as_str().unwrap_or("").to_string();
            if request_id.is_empty() {
                return err_msg("缺少 AI 请求标识");
            }
            let (saved, saved_key) = state.store.ai_saved_config_and_key();
            let config = crate::ai::resolve_request_config(
                &saved,
                payload.get("ai").filter(|value| value.is_object()),
                &saved_key,
            );
            if config.base_url.is_empty() {
                return err_msg("未配置 API Base URL,请先在 AI 设置中填写");
            }
            let registration = match crate::state::CancelRegistration::new(
                state.ai_aborts.clone(),
                request_id.clone(),
                "AI 请求标识已存在",
            ) {
                Ok(registration) => registration,
                Err(error) => return err_msg(error),
            };
            let token = registration.token.clone();
            let request_id2 = request_id.clone();
            let app_err = app.clone();
            tokio::spawn(async move {
                // 流式任务与前端之间只有事件一条通道:Err 若在这里被吞掉,
                // 前端会永远停在"生成中…"(表现为"配置后对话无响应"),必须转成 ai:error。
                if let Err(e) = crate::ai::chat_stream_request(
                    app.clone(),
                    crate::ai::ChatStreamRequest {
                        request_id: request_id2.clone(),
                        protocol: config.protocol,
                        base_url: config.base_url,
                        api_key: config.api_key,
                        model: config.model,
                        messages: payload["messages"].clone(),
                        tools: payload["tools"].clone(),
                        max_tokens: config.max_tokens,
                        reasoning_params: config.reasoning_params,
                        idle_timeout: config.idle_timeout,
                        abort_flag: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                        abort_token: Some(token),
                    },
                )
                .await
                {
                    let (code, message) = match e.strip_prefix(crate::ai::TOOLS_UNSUPPORTED) {
                        Some(rest) => (json!("tools_unsupported"), rest.to_string()),
                        None => (Value::Null, e),
                    };
                    crate::events::emit_evt(
                        &app_err,
                        "ai:error",
                        json!({ "requestId": request_id2.clone(), "message": message, "code": code }),
                    );
                }
                drop(registration);
            });
            ok(json!({ "requestId": request_id }))
        }
        "ai:abort" => {
            let rid = payload["requestId"].as_str().unwrap_or("").to_string();
            if let Some(token) = state
                .ai_aborts
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&rid)
            {
                token.cancel();
            }
            ok(json!(null))
        }
        // AI 主机工具：结果统一放在 data 里，status 字段区分完成/待确认/出错。
        // (`ai:tool-exec` 需要具体 runtime 的 AppHandle,在 nebula_invoke 包装层分发)
        "ai:tool-cancel" => ok(crate::ai_tools::tool_cancel(&payload)),
        "ai:tool-audit" => ok(crate::ai_tools::tool_audit(&state, &payload).await),
        "ai:rollback-edit" => ok(crate::ai_tools::rollback_edit(&state, &payload).await),
        "ai:guard-classify" => ok(crate::ai_tools::guard_classify(&payload)),
        // ---- AI 会话历史写入（事务式先落盘再发布内存，下放阻塞线程池避免占 tokio worker） ----
        "ai:threadsSave" => {
            let thread = payload["thread"].clone();
            if !thread.is_object() {
                return err_msg("缺少会话数据");
            }
            let max = state.store.ai_max_threads();
            let threads = state.ai_threads.clone();
            match tokio::task::spawn_blocking(move || threads.upsert(thread, max)).await {
                Ok(Ok(evicted)) => {
                    ok(json!({ "saved": true, "evicted": evicted, "maxThreads": max }))
                }
                Ok(Err(e)) => err_msg(e),
                Err(e) => err_msg(format!("保存会话历史失败: {e}")),
            }
        }
        "ai:threadsDelete" => {
            let ids = string_array(&payload, "ids");
            let threads = state.ai_threads.clone();
            match tokio::task::spawn_blocking(move || threads.remove(&ids)).await {
                Ok(Ok(removed)) => ok(json!({ "removed": removed })),
                Ok(Err(e)) => err_msg(e),
                Err(e) => err_msg(format!("删除会话历史失败: {e}")),
            }
        }
        "ai:threadsClear" => {
            let mode = payload["mode"].as_str().unwrap_or("all").to_string();
            let keep = payload["keepId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let threads = state.ai_threads.clone();
            match tokio::task::spawn_blocking(move || threads.clear(&mode, keep.as_deref())).await {
                Ok(Ok(removed)) => ok(json!({ "removed": removed })),
                Ok(Err(e)) => err_msg(e),
                Err(e) => err_msg(format!("清理会话历史失败: {e}")),
            }
        }
        // ---- AI 会话列表 / 路径守卫 / 凭据脱敏 ----
        // 这几条是纯数据分支（不碰 app / 窗口 / 对话框），统一走 ai_data_invoke ——
        // 单元测试可以直接传 &AppState 覆盖，不必构造 Tauri runtime。
        "ai:threads" | "ai:guard-path" | "ai:redact" => ai_data_invoke(state, channel, &payload)
            .unwrap_or_else(|| err_msg("未知的 AI 数据命令")),
        // 导出 Markdown:测试模式落 NEBULA_TEST_SAVE_PATH(由 ai_data_invoke 处理)，
        // 否则走系统保存对话框。
        "ai:threadsExport" => {
            if let Some(res) = ai_data_invoke(state, channel, &payload) {
                return res;
            }
            let markdown = payload["markdown"].as_str().unwrap_or("");
            let name = payload["defaultName"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| "ai-thread.md".to_string());
            match rfd::AsyncFileDialog::new()
                .set_file_name(&name)
                .add_filter("Markdown", &["md"])
                .save_file()
                .await
            {
                Some(f) => {
                    let path = f.path().to_string_lossy().to_string();
                    std::fs::write(&path, markdown).map_err(|e| e.to_string())?;
                    ok(json!({ "path": path }))
                }
                None => ok(json!(null)),
            }
        }
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}
