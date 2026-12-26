// 导入落盘执行体:分类、凭据合并、备份与写盘后换内存(F-05/F-16/Batch 0C 不变量)。
use super::import::{cred_key, fields_identical, preview_row, row_display_name, ParsedExport};
use super::import_match::MatchIndex;
use super::{validate_jump_graph, Store};
use serde_json::{json, Value};

static KEY_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 先将新私钥写入同目录唯一临时文件并收紧 0600 权限，失败立即清理临时文件。
fn stage_key_file_tmp(dir: &std::path::Path, bytes: &[u8]) -> std::io::Result<std::path::PathBuf> {
    std::fs::create_dir_all(dir)?;
    let seq = KEY_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!(".key-{}-{seq}.tmp", std::process::id()));
    if let Err(e) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    Ok(tmp)
}

/// 在同目录下分配一个不存在的唯一备份路径，用于覆盖旧私钥前的零拷贝 `rename` 备份。
fn allocate_key_backup_path(dir: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
    for _ in 0..1024 {
        let seq = KEY_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let candidate = dir.join(format!(".key-{}-{seq}.bak", std::process::id()));
        match std::fs::symlink_metadata(&candidate) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(candidate),
            Ok(_) => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "无法为旧私钥分配唯一备份路径",
    ))
}

/// 原子安装私钥：先将新私钥写入同目录唯一临时文件 `staged_tmp`（0600），
/// 若目标 `dest` 已存在则先同目录 `rename(dest, backup)`（零额外磁盘空间）再 `rename(staged_tmp, dest)`；
/// 后续配置写盘失败时只需 `rename(backup, dest)` 即可零空间无损恢复原私钥。
pub(super) fn install_key_file_with_backup(
    dir: &std::path::Path,
    dest: &std::path::Path,
    bytes: &[u8],
) -> std::io::Result<KeyRollback> {
    let staged_tmp = stage_key_file_tmp(dir, bytes)?;
    match std::fs::symlink_metadata(dest) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                let _ = std::fs::remove_file(&staged_tmp);
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("私钥目标路径不是普通文件，拒绝覆盖：{}", dest.display()),
                ));
            }
            let backup = match allocate_key_backup_path(dir) {
                Ok(p) => p,
                Err(e) => {
                    let _ = std::fs::remove_file(&staged_tmp);
                    return Err(e);
                }
            };
            if let Err(e) = std::fs::rename(dest, &backup) {
                let _ = std::fs::remove_file(&staged_tmp);
                return Err(e);
            }
            if let Err(e) = std::fs::rename(&staged_tmp, dest) {
                let restore_res = std::fs::rename(&backup, dest);
                let _ = std::fs::remove_file(&staged_tmp);
                if let Err(re) = restore_res {
                    return Err(std::io::Error::new(
                        e.kind(),
                        format!("{e}（且恢复原私钥失败：{re}）"),
                    ));
                }
                return Err(e);
            }
            Ok(KeyRollback::Restore {
                dest: dest.to_path_buf(),
                backup,
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if let Err(e) = std::fs::rename(&staged_tmp, dest) {
                let _ = std::fs::remove_file(&staged_tmp);
                return Err(e);
            }
            Ok(KeyRollback::Remove(dest.to_path_buf()))
        }
        Err(e) => {
            let _ = std::fs::remove_file(&staged_tmp);
            Err(e)
        }
    }
}

pub(super) enum KeyRollback {
    Remove(std::path::PathBuf),
    Restore {
        dest: std::path::PathBuf,
        backup: std::path::PathBuf,
    },
}

impl Store {
    /// 本地这台主机是否完全没有凭据(三个字段均严格判定为缺失 `Ok(None)`；
    /// 坏密文 `Err(_)` 不视为空凭据，避免保留式合并/导入静默覆盖损坏凭据)。
    fn local_creds_empty(&self, host: &Value) -> bool {
        ["password", "privateKey", "passphrase"].iter().all(|f| {
            matches!(
                self.dec_checked(host[format!("{}Enc", f)].as_str().unwrap_or("")),
                Ok(None)
            )
        })
    }

    /// 导入执行体。dry_run = 只分类、不落盘(预检)。
    /// `allow_partial` = 用户已明确「跳过问题行,只导入有效行」;默认 false 整份拒绝。
    pub(super) fn import_run(
        &self,
        text: &str,
        passphrase: Option<&str>,
        decisions: Option<&Value>,
        dry_run: bool,
        allow_partial: bool,
    ) -> Result<Value, String> {
        // 预检必须能看见问题行,所以 dry_run 一律按「允许坏行」解析;写盘时才看
        // allow_partial。文件级错误(空文件/超上限)在两条路径上都会 Err。
        let parsed = self.parse_export(text, passphrase, dry_run || allow_partial)?;
        let ParsedExport {
            version,
            items,
            creds,
            legacy_plaintext,
            issues,
            invalid,
        } = parsed;
        let invalid_rows: Vec<Value> = issues
            .iter()
            .map(|issue| {
                let name = invalid
                    .get(&issue.record.saturating_sub(1))
                    .and_then(|_| items.get(issue.record.saturating_sub(1)))
                    .map(row_display_name)
                    .unwrap_or_default();
                issue.to_json(&name)
            })
            .collect();

        // 落盘模式先取 write_lock 再取 data，遵循全库统一锁序 write_lock → data，
        // 与 commit / save / save_async 串行协调，防止并发导入或后台刷盘交错覆盖。
        let _write = (!dry_run).then(|| self.write_lock.lock().unwrap_or_else(|e| e.into_inner()));
        if !dry_run {
            self.ensure_writable()?;
        }
        let mut data = self.data.lock().unwrap();
        let mut staged = data["hosts"].as_array().ok_or("主机列表损坏")?.clone();
        let mut remap: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
        let mut claimed = std::collections::HashSet::new();
        let mut plans: Vec<(usize, usize, bool, String, String, bool)> = Vec::new(); // item_idx, idx, is_new, key, kind, overwrite
        let mut rows = Vec::new();
        let mut added = 0usize;
        // 结果行在循环里按文件顺序累积(含 result=invalid 的坏行),所以先声明。
        let mut result_rows: Vec<Value> = Vec::new();
        let mut invalid_count = 0usize;
        // 匹配索引建一次:预检(dry_run)与落盘共用同一套语义,不再每台扫全表(F-16)。
        let mut match_idx = MatchIndex::build(&staged);

        let decision_of = |key: &str| -> String {
            decisions
                .and_then(|d| d.get(key))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };

        for (item_idx, item) in items.iter().enumerate() {
            // 坏行:预检里作为「问题行」展示(kind=invalid,不可勾选),写盘时跳过并
            // 在结果行里记 result=invalid。跳板/凭据都不碰它。
            if let Some(errs) = invalid.get(&item_idx) {
                let key = item["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| cred_key(item));
                let name = row_display_name(item);
                if dry_run {
                    rows.push(json!({
                        "key": key,
                        "name": name,
                        "host": item["host"], "port": item["port"], "username": item["username"],
                        "group": item["group"],
                        "kind": "invalid",
                        "local": null,
                        "diff": [],
                        "hasCredentials": false,
                        "errors": errs.iter().map(|e| e.to_json(&row_display_name(item))).collect::<Vec<_>>(),
                    }));
                } else {
                    invalid_count += 1;
                    result_rows.push(json!({
                        "key": key,
                        "name": name,
                        "result": "invalid",
                        "reason": errs.first().map(|e| e.reason.clone()).unwrap_or_default(),
                    }));
                }
                continue;
            }

            let source = item["id"].as_str().filter(|id| !id.is_empty());
            let key = source
                .map(|s| s.to_string())
                .unwrap_or_else(|| cred_key(item));

            let by_source = source.and_then(|id| match_idx.by_source(id));
            let by_cloud = if by_source.is_some() {
                None
            } else {
                match_idx.by_cloud(&staged, &item["cloud"])?
            };
            let by_endpoint = if claimed.len() < staged.len() {
                match_idx.by_endpoint(item, &staged, &claimed)
            } else {
                None
            };
            let matched = if claimed.len() < staged.len() {
                by_source.or(by_cloud).or(by_endpoint)
            } else {
                by_source.or(by_cloud)
            };
            let matched = match matched {
                Some(i) if claimed.contains(&i) => None,
                other => other,
            };

            // 文件里这台主机是否带凭据
            let file_cred = {
                let ckey = if version >= 3 {
                    source.unwrap_or("").to_string()
                } else {
                    cred_key(item)
                };
                let block = creds.get(&ckey);
                let inline = ["password", "privateKey", "passphrase"]
                    .iter()
                    .any(|f| item[f].as_str().filter(|s| !s.is_empty()).is_some());
                inline
                    || block
                        .map(|c| {
                            ["password", "privateKey", "passphrase"]
                                .iter()
                                .any(|f| c[f].as_str().filter(|s| !s.is_empty()).is_some())
                        })
                        .unwrap_or(false)
            };

            let kind = match matched {
                None => "add",
                Some(i) => {
                    if !fields_identical(&staged[i], item) {
                        "conflict"
                    } else if self.local_creds_empty(&staged[i]) && file_cred {
                        "credOnly"
                    } else {
                        "identical"
                    }
                }
            };
            let decision = decision_of(&key);
            let overwrite = kind == "conflict" && decision == "overwrite";

            // 逐行排除(设计 D7):预览里取消勾选的新主机不创建。
            // 已存在的主机在写循环里按 decision == "skip" 跳过;新主机必须在建之前拦下,
            // 否则它已经被 push 进 staged,再 skip 也删不掉。
            if !dry_run && matched.is_none() && decision == "skip" {
                plans.push((item_idx, usize::MAX, true, key, kind.to_string(), false));
                continue;
            }

            let (idx, is_new) = match matched {
                Some(i) => {
                    claimed.insert(i);
                    (i, false)
                }
                None => {
                    if dry_run {
                        (usize::MAX, true)
                    } else {
                        let i = staged.len();
                        let mut payload = item.clone();
                        payload["id"] = json!(uuid::Uuid::new_v4().to_string());
                        payload["jumpIds"] = json!([]);
                        payload.as_object_mut().unwrap().remove("clearSecrets");
                        for f in ["password", "privateKey", "passphrase"] {
                            payload.as_object_mut().unwrap().remove(f);
                        }
                        let mut host = self.merge_host(&payload, None, false)?;
                        if let Some(src) = source {
                            host["importSourceId"] = json!(src);
                        }
                        staged.push(host);
                        // 新主机也要登记进索引:同一份文件里后续行可能要靠身份/端点
                        // 匹配到它(旧实现靠全表扫描天然看见)。
                        match_idx.add(i, &staged[i]);
                        added += 1;
                        (i, true)
                    }
                }
            };

            // 新主机也要占住 idx:同端点/同凭据的第二条不能被端点兜底误判成同一台,
            // 否则 plans 里两行指向同一个 staged 索引 → 导入图重复 ID。
            if !dry_run {
                claimed.insert(idx);
            }

            if dry_run {
                rows.push(preview_row(&key, item, kind, file_cred, matched, &staged));
                continue;
            }

            // 来源身份记录:即使第一次导入匹配到本地主机,也要记住文件里的 id,
            // 以后用户改 IP/用户名再导入凭据时不会再建一台新主机。
            if let Some(src) = source {
                remap.insert(src.to_owned(), staged[idx]["id"].clone());
                if staged[idx]["importSourceIds"].is_null() {
                    staged[idx]["importSourceIds"] = json!([]);
                }
                let ids = staged[idx]["importSourceIds"]
                    .as_array_mut()
                    .ok_or("导入身份记录损坏")?;
                if !ids.iter().any(|id| id == src) {
                    ids.push(json!(src));
                }
            }
            plans.push((item_idx, idx, is_new, key, kind.to_string(), overwrite));
        }

        if dry_run {
            let count = |k: &str| rows.iter().filter(|r| r["kind"] == k).count();
            return Ok(json!({
                "version": version,
                "legacyPlaintext": legacy_plaintext,
                "counts": {
                    "add": count("add"),
                    "credOnly": count("credOnly"),
                    "conflict": count("conflict"),
                    "identical": count("identical"),
                    "invalid": count("invalid"),
                },
                "rows": rows,
                // F-04/F-09:整份拒绝时调用方仍要能拿到结构化问题行,前端才可
                // 勾选「只导有效行」;没有问题时这两个字段分别是 false / []。
                "rejected": !issues.is_empty(),
                "code": if issues.is_empty() { Value::Null } else { json!("E_INVALID_PRESENT") },
                "message": if issues.is_empty() { Value::Null } else { json!(crate::host_io::format_issues(&issues)) },
                "invalidRows": invalid_rows,
            }));
        }

        let mut updated_hosts = std::collections::HashSet::new();
        let mut credential_hosts = std::collections::HashSet::new();
        let mut credentials_filled = 0;
        let mut overwritten = 0usize;
        let mut imported_graph = Vec::new();
        // 延迟安装的私钥文件列表：(result_rows 下标, staged 下标, 文件名, 私钥正文)。
        // 必须在整批条目校验与全部凭据 enc()? 全部成功后才落盘私钥，避免后项失败留下前项孤儿私钥文件。
        let mut pending_key_installs: Vec<(usize, usize, String, String)> = Vec::new();
        // allowPartial 时,坏行里的 id 不在 remap 里;被别的行当跳板引用时要给出
        // 「那一行本身校验失败」,而不是含糊的「悬空跳板机」。
        let invalid_ids: std::collections::HashSet<&str> = invalid
            .keys()
            .filter_map(|i| items.get(*i)?.get("id")?.as_str())
            .collect();

        for (item_idx, idx, is_new, key, kind, overwrite) in plans {
            let item = &items[item_idx];
            let decision = decision_of(&key);
            let skip = decision == "skip";
            // 本行在落盘阶段的告警(私钥安装阶段回填),随行进结果(F-15)。
            let warnings: Vec<String> = Vec::new();

            // 预览里被取消勾选的新主机:规划阶段就没有建,这里只记一条「跳过」
            if is_new && idx == usize::MAX {
                result_rows.push(json!({
                    "key": key,
                    "name": item["name"],
                    "result": "skipped",
                }));
                continue;
            }

            let mut jumps = Vec::new();
            if !item["jumpIds"].is_null() {
                for jump in item["jumpIds"].as_array().ok_or("跳板机列表格式不正确")? {
                    let src = jump.as_str().ok_or("跳板机 ID 无效")?;
                    let id = match remap.get(src) {
                        Some(id) => id.clone(),
                        None if invalid_ids.contains(src) => {
                            return Err(format!("跳板机 {} 所在的行校验失败,不能作为跳板导入", src))
                        }
                        None => return Err(format!("导入文件含悬空跳板机: {}", src)),
                    };
                    jumps.push(id);
                }
            }

            if overwrite {
                let merged = self.merge_host(item, Some(&staged[idx]), false)?;
                staged[idx] = merged;
                overwritten += 1;
            }
            if is_new || overwrite || kind == "conflict" {
                if !skip {
                    staged[idx]["jumpIds"] = json!(jumps);
                }
            } else if is_new {
                staged[idx]["jumpIds"] = json!(jumps);
            }

            let mut graph_host = staged[idx].clone();
            graph_host["jumpIds"] = json!(jumps);
            imported_graph.push(graph_host);

            let ckey = if version >= 3 {
                item["id"].as_str().unwrap_or("").to_owned()
            } else {
                cred_key(item)
            };
            let block = creds.get(&ckey);
            let mut wrote_cred = false;
            for field in ["password", "privateKey", "passphrase"] {
                let inline = item[field].as_str().filter(|s| !s.is_empty());
                let plain = inline
                    .or_else(|| block.and_then(|c| c[field].as_str()))
                    .unwrap_or("");
                if plain.is_empty() || skip {
                    continue;
                }
                let cipher = format!("{}Enc", field);
                let local_missing = matches!(
                    self.dec_checked(staged[idx][&cipher].as_str().unwrap_or("")),
                    Ok(None)
                );
                if is_new || overwrite || local_missing {
                    staged[idx][&cipher] = json!(self.enc(plain)?);
                    wrote_cred = true;
                    credential_hosts.insert(idx);
                    if !is_new {
                        // 计数口径沿用旧版:按「补齐的字段数」而不是主机数
                        credentials_filled += 1;
                    }
                }
            }
            // 私钥文件：先记录待安装项，等整批加密与跳板图校验全部通过后再统一落盘。
            let row_idx = result_rows.len();
            if !skip {
                if let Some(kf) = block.and_then(|c| c.get("keyFile")) {
                    let local_key_empty = staged[idx]["keyPath"]
                        .as_str()
                        .unwrap_or("")
                        .trim()
                        .is_empty();
                    if is_new || overwrite || local_key_empty {
                        if let Some(content) = kf["content"].as_str() {
                            let raw = kf["name"].as_str().unwrap_or("id_key");
                            let name: String = raw.replace(['/', '\\'], "_");
                            pending_key_installs.push((row_idx, idx, name, content.to_string()));
                        }
                    }
                }
            }
            if wrote_cred && !is_new {
                updated_hosts.insert(idx);
            }

            result_rows.push(json!({
                "key": key,
                "name": staged[idx]["name"],
                "result": if skip { "skipped" }
                          else if is_new { "written" }
                          else if overwrite { "overwritten" }
                          else if wrote_cred { "filled" }
                          else { "unchanged" },
                "warnings": warnings,
            }));
        }

        validate_jump_graph(&imported_graph)?;
        validate_jump_graph(&staged)?;

        // 全部条目校验与凭据加密完成后再统一安装私钥文件；
        // 每个已有目标路径在覆写前先同目录 `rename` 至唯一备份路径（零数据块拷贝），
        // 若最终配置写盘失败则精确回滚：新建的删除、覆盖的 `rename` 恢复原路径（零额外空间），绝不丢失已有私钥。
        let mut key_rollbacks: Vec<KeyRollback> = Vec::new();
        if !pending_key_installs.is_empty() {
            let dir = self.dir.join("keys");
            for (row_idx, idx, name, content) in pending_key_installs {
                let file = dir.join(format!(
                    "{}-{}",
                    staged[idx]["id"].as_str().unwrap_or("key"),
                    name
                ));
                match install_key_file_with_backup(&dir, &file, content.as_bytes()) {
                    Ok(rollback) => {
                        staged[idx]["keyPath"] = json!(file.to_string_lossy());
                        key_rollbacks.push(rollback);
                    }
                    Err(e) => {
                        if let Some(w) = result_rows
                            .get_mut(row_idx)
                            .and_then(|r| r["warnings"].as_array_mut())
                        {
                            w.push(json!(format!("私钥写入失败：{}({})", e, name)));
                        }
                    }
                }
            }
        }

        // 写盘前备份当前主机库(明文密码/私钥/口令置空,但保留 *Enc 密文——恢复时凭据还能用)。
        let backup = {
            let dir = self.dir.join("backup");
            let _ = std::fs::create_dir_all(&dir);
            let path = dir.join(format!(
                "nebulashell-backup-{}.json",
                chrono::Local::now().format("%Y%m%d-%H%M%S")
            ));
            let snapshot = json!({
                "app": "nebulashell", "version": 4,
                "exportedAt": chrono::Utc::now().to_rfc3339(),
                "hosts": data["hosts"],
            });
            std::fs::write(
                &path,
                serde_json::to_string_pretty(&snapshot).unwrap_or_default(),
            )
            .ok()
            .map(|_| path.to_string_lossy().to_string())
        };
        // 备份不封顶会一直涨:本次备份确实落盘了,再删最旧的几份,只留最近 20 份。
        // 备份写失败时不清理——那正是最需要旧备份兜底的时候。
        let pruned = if backup.is_some() {
            self.prune_backups(Self::BACKUP_KEEP)
        } else {
            0
        };

        // F-05:先写盘成功再换内存。此前是「改内存 → save()?」,save 失败时
        // 磁盘没变但进程内已是导入后的状态,下一次任何 save() 都会把它落盘 -
        // 界面说的「本次没有写入任何主机」就不成立了。
        // 写盘与换内存都留在锁内:否则两个并发导入会各自基于同一旧快照规划,
        // 后写的一方把先写的一方覆盖掉(concurrent_import_of_same_file_creates_no_duplicates)。
        let next = {
            let mut d = (*data).clone();
            d["hosts"] = json!(staged);
            d
        };
        #[cfg(test)]
        Self::fire_hook(&self.before_disk_write_hook);
        if let Err(e) = Self::write_data_at(&self.dir, &next) {
            // 配置写盘失败时零额外空间精确回滚本次私钥变更：
            // 新建的删除、覆盖的原私钥直接同目录 rename 归位；任何回滚失败一律并入返回错误。
            let mut rollback_errs: Vec<String> = Vec::new();
            for rb in key_rollbacks.into_iter().rev() {
                match rb {
                    KeyRollback::Remove(dest) => {
                        if let Err(re) = std::fs::remove_file(&dest) {
                            if re.kind() != std::io::ErrorKind::NotFound {
                                rollback_errs
                                    .push(format!("删除新建私钥 {} 失败：{re}", dest.display()));
                            }
                        }
                    }
                    KeyRollback::Restore { dest, backup } => {
                        if let Err(re) = std::fs::rename(&backup, &dest) {
                            rollback_errs.push(format!(
                                "恢复原私钥 {}（备份 {}）失败：{re}",
                                dest.display(),
                                backup.display()
                            ));
                        }
                    }
                }
            }
            if !rollback_errs.is_empty() {
                return Err(format!("{e}；私钥回滚失败：{}", rollback_errs.join("；")));
            }
            return Err(e);
        }
        *data = next;
        // 配置已成功落盘，清理旧私钥临时备份。
        for rb in key_rollbacks {
            if let KeyRollback::Restore { backup, .. } = rb {
                let _ = std::fs::remove_file(&backup);
            }
        }

        Ok(json!({
            "added": added,
            "updated": updated_hosts.len(),
            "invalid": invalid_count,
            "skipped": items
                .len()
                .saturating_sub(added + updated_hosts.len() + overwritten.saturating_sub(updated_hosts.len()) + invalid_count),
            "withCredentials": credential_hosts.len(),
            "credentialsFilled": credentials_filled,
            "overwritten": overwritten,
            "legacyPlaintext": legacy_plaintext,
            "backup": backup,
            "backupPruned": pruned,
            "rows": result_rows,
        }))
    }
}
