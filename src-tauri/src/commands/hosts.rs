//! `hosts:*` / `bookmarks:*` / `history:*` / `fingerprints:*` 与主机导入导出数据层。
use super::{err_msg, ok, AppState};
use crate::config::Store;
use crate::host_io;
use serde_json::{json, Value};
use std::path::Path;

/// 导出文件一律 0600:里面即使是加密过的凭据,也不该让同机其它用户读到。
fn write_export_file(path: &Path, data: &Value) -> std::io::Result<()> {
    std::fs::write(path, serde_json::to_string_pretty(data).unwrap_or_default())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// 从 IPC payload 里取本次要读的文件路径集合:
/// `source: "ssh_config"` → 本机 `~/.ssh/config`;否则 `paths` 数组优先,其次单个 `path`。
fn configured_import_paths(payload: &Value) -> Result<Vec<String>, String> {
    if payload["source"].as_str() == Some("ssh_config") {
        return crate::host_io::default_ssh_config_path().map(|p| vec![p]);
    }
    let mut out: Vec<String> = Vec::new();
    if let Some(list) = payload["paths"].as_array() {
        for p in list {
            if let Some(s) = p.as_str().filter(|s| !s.is_empty()) {
                out.push(s.to_string());
            }
        }
    }
    if out.is_empty() {
        if let Some(p) = payload["path"].as_str().filter(|s| !s.is_empty()) {
            out.push(p.to_string());
        }
    }
    Ok(out)
}

/// 适配后给导入弹框显示的元信息。第三方配置没有 Nebula 的 version/credentials,
/// 用转换后的主机数替代,`encryption` 恒为 none(离线解不开的凭据在 warnings 里说)。
fn import_file_meta_adapted(src: &host_io::AdaptedSource, first_path: &str) -> Value {
    if src.passthrough {
        return import_file_meta(first_path, &src.text);
    }
    let count = serde_json::from_str::<Value>(&src.text)
        .ok()
        .and_then(|v| v["hosts"].as_array().map(|a| a.len()))
        .unwrap_or(0);
    let name = if src.paths.len() > 1 {
        format!("{} 个配置文件", src.paths.len())
    } else {
        std::path::Path::new(first_path)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| first_path.to_string())
    };
    json!({
        "name": name,
        "bytes": src.bytes,
        "exportedAt": Value::Null,
        "version": 4,
        "encryption": "none",
        "count": count,
    })
}

/// `hosts:importInspect` 的数据层时序:读一次文件 → 适配 → 算指纹 → 预检。
///
/// 抽成函数只是为了让验收用例能驱动真实时序(预检之后文件被换掉),而不是只测
/// 读文件/算指纹两个纯函数 —— TOCTOU 的现场就在这条命令里。
pub fn import_inspect_paths(
    store: &Store,
    paths: &[String],
    passphrase: Option<&str>,
) -> Result<Value, String> {
    let src = host_io::adapt_paths(paths)?;
    let first = paths.first().cloned().unwrap_or_default();
    let base = json!({
        "path": first,
        "paths": src.paths,
        // F-04:落盘时要把这个指纹原样带回来,不一致就拒绝写入。
        "digest": src.digest,
        "bytes": src.bytes,
        // 来源格式与预检提示:nebula | ssh_config | xshell
        "format": src.format.as_str(),
        "warnings": src.warnings,
        "file": import_file_meta_adapted(&src, &first),
    });
    match store.inspect_hosts_detailed(&src.text, passphrase) {
        Ok(inspect) => {
            let mut out = base;
            out["inspect"] = inspect;
            Ok(out)
        }
        // 旧版口令文件:先回信号,让前端在同一张卡里补口令,不要当错误
        Err(e) if e == "NEEDS_PASSPHRASE" => {
            let mut out = base;
            out["needsPassphrase"] = json!(true);
            Ok(out)
        }
        Err(e) => Err(e),
    }
}

/// `hosts:importApply` 的数据层时序(设计 §10.3 第 1 步):
/// 先真的再读一次文件(前端缓存的内容永远不信任),再核对指纹,
/// 最后在 Store 里按决策落盘。指纹不符 → `E_FILE_CHANGED`,库一个字节都不动。
pub fn import_apply_paths(
    store: &Store,
    paths: &[String],
    passphrase: Option<&str>,
    decisions: &Value,
    allow_partial: bool,
    digest: Option<&str>,
) -> Result<Value, String> {
    let src = host_io::adapt_paths(paths)?;
    host_io::verify_digest_value(digest, &src.digest)?;
    let first = paths.first().cloned().unwrap_or_default();
    match store.apply_hosts_with(&src.text, passphrase, decisions, allow_partial) {
        Ok(r) => Ok(json!({
            "path": first,
            "paths": src.paths,
            "format": src.format.as_str(),
            "warnings": src.warnings,
            "result": r,
        })),
        Err(e) if e == "NEEDS_PASSPHRASE" => Ok(json!({ "needsPassphrase": true, "path": first })),
        Err(e) => Err(e),
    }
}

/// 单文件入口(保持既有验收用例与调用方签名不变)。
pub fn import_inspect_path(
    store: &Store,
    path: &str,
    passphrase: Option<&str>,
) -> Result<Value, String> {
    import_inspect_paths(store, &[path.to_string()], passphrase)
}

/// 单文件落盘入口(同上)。
pub fn import_apply_path(
    store: &Store,
    path: &str,
    passphrase: Option<&str>,
    decisions: &Value,
    allow_partial: bool,
    digest: Option<&str>,
) -> Result<Value, String> {
    import_apply_paths(
        store,
        &[path.to_string()],
        passphrase,
        decisions,
        allow_partial,
        digest,
    )
}

/// 导入弹框显示用的文件元信息(不读进内存之外的东西)。
fn import_file_meta(path: &str, text: &str) -> Value {
    let parsed: Value =
        serde_json::from_str(host_io::strip_bom(text)).unwrap_or_else(|_| json!({}));
    let encrypted = if parsed["credentials"]["alg"].as_str() == Some("passphrase-scrypt/v1") {
        "passphrase"
    } else if parsed["credentials"]["alg"].as_str().is_some() {
        "builtin"
    } else if parsed["credentials"].as_str().is_some() {
        "passphrase"
    } else {
        "none"
    };
    json!({
        "name": std::path::Path::new(path)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        "bytes": text.len(),
        "exportedAt": parsed["exportedAt"],
        "version": parsed["version"].as_u64().unwrap_or(1),
        "encryption": encrypted,
        "count": parsed["hosts"]
            .as_array()
            .or_else(|| parsed.as_array())
            .map(|a| a.len())
            .unwrap_or(0),
    })
}

pub(super) async fn dispatch<R: tauri::Runtime + 'static>(
    _app: tauri::AppHandle<R>,
    state: &AppState,
    channel: &str,
    payload: Value,
) -> Result<Value, String> {
    match channel {
        "hosts:list" => ok(json!(state.store.list_hosts())),
        "hosts:save" => match state.store.save_host(&payload) {
            Ok(h) => ok(h),
            Err(e) => err_msg(e),
        },
        "hosts:delete" => match state
            .store
            .delete_host(payload["id"].as_str().unwrap_or(""))
        {
            Ok(n) => ok(json!(n)),
            Err(e) => err_msg(e),
        },
        "hosts:clone" => match state.store.clone_host(payload["id"].as_str().unwrap_or("")) {
            Ok(h) => ok(h),
            Err(e) => err_msg(e),
        },
        // 批量与排序:一次加锁一次落盘。循环调 hosts:save 会为每台主机全量重写
        // 整份配置(含全部加密凭据),100 台即 100 次全量写。
        "hosts:reorder" => {
            let ids: Vec<String> = payload["orderedIds"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() {
                return err_msg("orderedIds 不能为空");
            }
            match state.store.reorder_hosts(&ids) {
                Ok(n) => ok(json!({ "count": n })),
                Err(e) => err_msg(e),
            }
        }
        "hosts:bulkUpdate" => {
            let ids: Vec<String> = payload["ids"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() {
                return err_msg("请先选择主机");
            }
            match state.store.bulk_update_hosts(&ids, &payload["patch"]) {
                Ok(v) => ok(v),
                Err(e) => err_msg(e),
            }
        }
        "hosts:bulkDelete" => {
            let ids: Vec<String> = payload["ids"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() {
                return err_msg("请先选择主机");
            }
            match state.store.delete_hosts(&ids) {
                Ok(v) => ok(v),
                Err(e) => err_msg(e),
            }
        }
        "hosts:revealSecret" => {
            let id = payload["id"].as_str().unwrap_or("");
            let field = payload["field"].as_str().unwrap_or("password");
            if !matches!(field, "password" | "passphrase") {
                return err_msg("不支持的凭据字段");
            }
            match state.store.host_full(id) {
                Ok(h) => {
                    let secret = h[field].as_str().unwrap_or("");
                    ok(json!({ "field": field, "value": secret }))
                }
                Err(e) => err_msg(e),
            }
        }
        "hosts:exportFile" => {
            // v4:凭据由内置密钥自动加密,不再需要用户口令。
            // scope 缺省 = 全量;主机库的两个导出按钮只决定传 all 还是 ids。
            let scope = if payload["scope"].is_null() {
                json!({ "mode": "all" })
            } else {
                payload["scope"].clone()
            };
            // 两个开关互相独立:密码进 credentials 块,密钥路径进 hosts[].keyPath。
            // 缺省都是关 —— 老前端不传这两个键时得到的是"纯结构备份",不是"悄悄带上密码"。
            let with_passwords = payload["withPasswords"] == json!(true);
            let with_key_paths = payload["withKeyPaths"] == json!(true);
            let pass = if with_passwords {
                payload["passphrase"]
                    .as_str()
                    .filter(|p| !p.trim().is_empty())
            } else {
                None
            };
            let store = state.store.clone();
            let scope_for_export = scope.clone();
            let pass_owned = pass.map(str::to_string);
            let data = match tokio::task::spawn_blocking(move || {
                store.export_hosts_with(
                    &scope_for_export,
                    pass_owned.as_deref(),
                    with_passwords,
                    with_key_paths,
                )
            })
            .await
            {
                Ok(Ok(d)) => d,
                Ok(Err(e)) => return err_msg(e),
                Err(e) => return err_msg(format!("导出失败：{e}")),
            };
            let included_jumps = data["includedJumps"].as_u64().unwrap_or(0);
            let count = data["hosts"].as_array().map(|a| a.len()).unwrap_or(0);
            let default_name = payload["filename"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    format!(
                        "nebulashell-hosts-{}.json",
                        chrono::Local::now().format("%Y-%m-%d")
                    )
                });
            // 新界面:dir 字段存在(可为空串)= 直接写到该目录(空串 = 下载文件夹),
            // 不再弹系统保存框 —— 用户要确认的"数量与路径"已经在那张小卡片里确认过了。
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_SAVE_PATH") {
                    let body = serde_json::to_string_pretty(&data).unwrap_or_default();
                    let write_path = p.clone();
                    let _ = tokio::task::spawn_blocking(move || std::fs::write(&write_path, body))
                        .await;
                    return ok(
                        json!({ "path": p, "count": count, "includedJumps": included_jumps,
                             "passwordsIncluded": with_passwords, "keyPathsIncluded": with_key_paths }),
                    );
                }
            }
            if let Some(dir) = payload.get("dir").and_then(|v| v.as_str()) {
                let raw = dir.trim().to_string();
                let write_name = default_name.clone();
                let write_data = data.clone();
                let written = tokio::task::spawn_blocking(move || -> Result<String, String> {
                    let base = if raw.is_empty() {
                        dirs::download_dir()
                            .or_else(dirs::home_dir)
                            .unwrap_or_else(|| std::path::PathBuf::from("."))
                    } else if let Some(rest) = raw.strip_prefix("~/") {
                        // 用户手打的 ~/... 也要能用
                        dirs::home_dir()
                            .unwrap_or_else(|| std::path::PathBuf::from("."))
                            .join(rest)
                    } else {
                        std::path::PathBuf::from(&raw)
                    };
                    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
                    let (stem, ext) = match write_name.rsplit_once('.') {
                        Some((a, b)) => (a.to_string(), b.to_string()),
                        None => (write_name.clone(), "json".to_string()),
                    };
                    let mut path = base.join(&write_name);
                    let mut n = 2;
                    while path.exists() {
                        path = base.join(format!("{}-{}.{}", stem, n, ext));
                        n += 1;
                    }
                    let path_str = path.to_string_lossy().to_string();
                    write_export_file(&path, &write_data).map_err(|e| e.to_string())?;
                    Ok(path_str)
                })
                .await;
                return match written {
                    Ok(Ok(path_str)) => ok(
                        json!({ "path": path_str, "count": count, "includedJumps": included_jumps,
                             "passwordsIncluded": with_passwords, "keyPathsIncluded": with_key_paths }),
                    ),
                    Ok(Err(e)) => err_msg(e),
                    Err(e) => err_msg(format!("导出失败：{e}")),
                };
            }
            let file = rfd::AsyncFileDialog::new()
                .set_file_name(&default_name)
                .add_filter("JSON", &["json"])
                .save_file()
                .await;
            match file {
                Some(f) => {
                    let path = f.path().to_string_lossy().to_string();
                    let write_path = path.clone();
                    let write_data = data.clone();
                    let write_res = tokio::task::spawn_blocking(move || {
                        write_export_file(std::path::Path::new(&write_path), &write_data)
                    })
                    .await;
                    match write_res {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => return err_msg(e.to_string()),
                        Err(e) => return err_msg(format!("导出失败：{e}")),
                    }
                    ok(
                        json!({ "path": path, "count": count, "includedJumps": included_jumps,
                             "passwordsIncluded": with_passwords, "keyPathsIncluded": with_key_paths }),
                    )
                }
                None => ok(json!(null)),
            }
        }
        // 预检:选文件 + 解析 + 分类,不写盘。v4 不需要口令;v2/v3 需要。
        // 来源三选一:path(单文件)/ paths(多文件)/ source="ssh_config"(本机 ~/.ssh/config)。
        // 第三方配置(.xsh / OpenSSH config)由 host_io 适配器转成 v4 文档后再走同一条管线。
        "hosts:importInspect" => {
            let pass = payload["passphrase"].as_str().filter(|s| !s.is_empty());
            let mut paths = match configured_import_paths(&payload) {
                Ok(p) => p,
                Err(e) => return err_msg(e),
            };
            // 没有指定路径时:测试模式读环境变量,否则弹系统选择框(单选/多选)。
            if paths.is_empty() {
                if state.test_mode {
                    if let Ok(p) = std::env::var("NEBULA_TEST_IMPORT_PATH") {
                        paths = vec![p];
                    }
                } else if payload["multi"] == json!(true) {
                    let picked = rfd::AsyncFileDialog::new()
                        .add_filter(
                            "主机配置",
                            &["json", "xsh", "xshx", "ini", "config", "conf", "txt"],
                        )
                        .add_filter("全部文件", &["*"])
                        .pick_files()
                        .await
                        .unwrap_or_default();
                    paths = picked
                        .iter()
                        .map(|f| f.path().to_string_lossy().to_string())
                        .collect();
                } else {
                    paths = rfd::AsyncFileDialog::new()
                        .add_filter(
                            "主机配置",
                            &["json", "xsh", "xshx", "ini", "config", "conf", "txt"],
                        )
                        .add_filter("全部文件", &["*"])
                        .pick_file()
                        .await
                        .map(|f| vec![f.path().to_string_lossy().to_string()])
                        .unwrap_or_default();
                }
            }
            if paths.is_empty() {
                return ok(json!(null));
            }
            let store = state.store.clone();
            let paths_for_import = paths.clone();
            let pass_owned = pass.map(str::to_string);
            let inspect_result = tokio::task::spawn_blocking(move || {
                import_inspect_paths(&store, &paths_for_import, pass_owned.as_deref())
            })
            .await;
            match inspect_result {
                Ok(Ok(v)) => ok(v),
                Ok(Err(e)) => err_msg(e),
                Err(e) => err_msg(format!("导入预检失败：{e}")),
            }
        }
        // 按决策落盘:decisions = { "<row key>": "skip" | "overwrite" }
        // digest 必填:预检时用户确认的那份文件必须就是这里读到的那份(F-04)。
        "hosts:importApply" => {
            let paths = match configured_import_paths(&payload) {
                Ok(p) => p,
                Err(e) => return err_msg(e),
            };
            if paths.is_empty() {
                return err_msg("缺少文件路径");
            }
            let pass = payload["passphrase"].as_str().filter(|s| !s.is_empty());
            let decisions = if payload["decisions"].is_null() {
                json!({})
            } else {
                payload["decisions"].clone()
            };
            let allow_partial = payload["allowPartial"] == json!(true);
            let digest = payload["digest"].as_str();
            let store = state.store.clone();
            let paths_for_import = paths.clone();
            let pass_owned = pass.map(str::to_string);
            let decisions_for_import = decisions.clone();
            let digest_owned = digest.map(str::to_string);
            let apply_result = tokio::task::spawn_blocking(move || {
                import_apply_paths(
                    &store,
                    &paths_for_import,
                    pass_owned.as_deref(),
                    &decisions_for_import,
                    allow_partial,
                    digest_owned.as_deref(),
                )
            })
            .await;
            match apply_result {
                Ok(Ok(v)) => ok(v),
                Ok(Err(e)) => err_msg(e),
                Err(e) => err_msg(format!("导入落盘失败：{e}")),
            }
        }
        "history:add" => {
            // 入库前清洗(去控制序列);每敲一条命令都全量重写配置文件的代价过高
            // (含加密凭据的整份 JSON),只改内存并标记脏位,由后台去抖任务合并落盘。
            state.store.add_history(
                payload["hostId"].clone(),
                payload["host"].clone(),
                payload["cmd"].as_str().unwrap_or(""),
            );
            ok(json!(null))
        }
        "history:list" => {
            // hostId 非空 = 只看该主机(命令历史按主机隔离);limit 默认 200,上限 500。
            let kw = payload["kw"].as_str().unwrap_or("").to_lowercase();
            let host_id = payload["hostId"].as_str().unwrap_or("");
            let limit = payload["limit"].as_u64().unwrap_or(200).clamp(1, 500) as usize;
            let list = state.store.history_list(host_id, &kw, limit);
            ok(json!(list))
        }
        "history:clear" => {
            // hostId 非空时只清该主机;缺省清空全部。
            state
                .store
                .history_clear(payload["hostId"].as_str().unwrap_or(""));
            ok(json!(null))
        }
        "fingerprints:list" => {
            let data = state.store.data.lock().unwrap();
            let list: Vec<Value> = data["knownHosts"]
                .as_object()
                .map(|m| m.iter().map(|(k, v)| json!({ "id": k, "fp": v })).collect())
                .unwrap_or_default();
            ok(json!(list))
        }
        "fingerprints:delete" => {
            {
                let mut data = state.store.data.lock().unwrap();
                if let Some(m) = data["knownHosts"].as_object_mut() {
                    m.remove(payload["id"].as_str().unwrap_or(""));
                }
            }
            state.store.save().ok();
            ok(json!(null))
        }
        "bookmarks:list" => {
            let data = state.store.data.lock().unwrap();
            ok(data["bookmarks"].clone())
        }
        "bookmarks:add" => {
            state.store.add_bookmark(
                payload["hostId"].as_str().unwrap_or(""),
                payload["path"].as_str().unwrap_or(""),
            );
            ok(json!(null))
        }
        "bookmarks:remove" => {
            state.store.remove_bookmark(
                payload["hostId"].as_str().unwrap_or(""),
                payload["path"].as_str().unwrap_or(""),
            );
            ok(json!(null))
        }
        // 书签别名(空串清除);返回是否找到该书签
        "bookmarks:update" => ok(json!(state.store.update_bookmark(
            payload["hostId"].as_str().unwrap_or(""),
            payload["path"].as_str().unwrap_or(""),
            payload["name"].as_str().unwrap_or(""),
        ))),
        // 重排某主机的书签(只动该主机的条目)
        "bookmarks:reorder" => {
            let paths: Vec<String> = payload["paths"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|p| p.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            state
                .store
                .reorder_bookmarks(payload["hostId"].as_str().unwrap_or(""), &paths);
            ok(json!(null))
        }
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}
