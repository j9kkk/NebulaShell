use super::*;
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Default)]
struct MemIo {
    files: Mutex<HashMap<String, (Vec<u8>, Option<u32>)>>,
    /// 模拟不支持覆盖式 rename 的 SFTP 服务端（write_atomic 应回落直接写）。
    no_rename: bool,
}

impl MemIo {
    fn without_rename() -> Self {
        Self {
            no_rename: true,
            ..Default::default()
        }
    }
    fn put(&self, path: &str, text: &str, mode: u32) {
        self.files
            .lock()
            .unwrap()
            .insert(path.to_string(), (text.as_bytes().to_vec(), Some(mode)));
    }
    fn get(&self, path: &str) -> Option<(Vec<u8>, Option<u32>)> {
        self.files.lock().unwrap().get(path).cloned()
    }
    fn set_raw(&self, path: &str, bytes: &[u8]) {
        if let Some((b, _)) = self.files.lock().unwrap().get_mut(path) {
            *b = bytes.to_vec();
        }
    }
    fn paths(&self) -> Vec<String> {
        self.files.lock().unwrap().keys().cloned().collect()
    }
}

#[async_trait]
impl EditIo for MemIo {
    async fn stat(&self, path: &str) -> Result<FileMeta, String> {
        let (b, mode) = self
            .get(path)
            .ok_or_else(|| format!("no such file {path}"))?;
        Ok(FileMeta {
            size: b.len() as u64,
            is_dir: false,
            mode,
        })
    }
    async fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        Ok(self
            .get(path)
            .ok_or_else(|| format!("no such file {path}"))?
            .0)
    }
    async fn write(&self, path: &str, data: &[u8], mode: Option<u32>) -> Result<(), String> {
        self.files
            .lock()
            .unwrap()
            .insert(path.to_string(), (data.to_vec(), mode));
        Ok(())
    }
    async fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        if self.no_rename {
            return Err("rename unsupported by server".to_string());
        }
        let mut files = self.files.lock().unwrap();
        let v = files
            .remove(from)
            .ok_or_else(|| format!("no such file {from}"))?;
        files.insert(to.to_string(), v);
        Ok(())
    }
    async fn remove(&self, path: &str) -> Result<(), String> {
        self.files.lock().unwrap().remove(path);
        Ok(())
    }
}

const CONF: &str =
    "user nginx;\nworker_processes auto;\nevents {\n    worker_connections  1024;\n}\n";

fn text_spec() -> EditSpec {
    EditSpec {
        search: Some("worker_connections  1024;".to_string()),
        replace: Some("worker_connections  4096;".to_string()),
        ..Default::default()
    }
}

#[test]
fn text_replace_produces_numbered_diff_and_shas() {
    let spec = text_spec();
    let change = compute_change(CONF, &spec).unwrap();
    assert!(change.new_text.contains("4096"));
    assert_eq!(change.added, 1);
    assert_eq!(change.removed, 1);
    let del = change.rows.iter().find(|r| r.kind == "del").unwrap();
    assert_eq!(del.ln, 4, "worker_connections 在第 4 行");
    assert!(del.text.contains("1024"));
    let add = change.rows.iter().find(|r| r.kind == "add").unwrap();
    assert_eq!(add.ln, 4);
    assert!(add.text.contains("4096"));
    let text = diff_text("/etc/nginx/nginx.conf", &change);
    assert!(text.contains("@@ -4,1 +4,1 @@"), "{text}");
    assert!(text.contains("-    worker_connections  1024;"));
    assert!(text.contains("+    worker_connections  4096;"));
}

#[test]
fn text_replace_requires_unique_match() {
    let spec = EditSpec {
        search: Some("nginx;".to_string()),
        replace: Some("nginx2;".to_string()),
        ..Default::default()
    };
    let err = compute_change("a nginx;\nb nginx;\n", &spec).unwrap_err();
    assert!(matches!(err, EditError::Invalid(_)));
    assert!(err.message().contains("2 次"), "{}", err.message());
    let missing = compute_change(
        CONF,
        &EditSpec {
            search: Some("listen 80;".into()),
            replace: Some("listen 8080;".into()),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(missing.message().contains("不存在"));
}

#[test]
fn line_range_replace_and_delete() {
    let replace = EditSpec {
        start_line: Some(2),
        end_line: Some(2),
        content: Some("worker_processes 4;".to_string()),
        ..Default::default()
    };
    let change = compute_change(CONF, &replace).unwrap();
    assert_eq!(change.added, 1);
    assert_eq!(change.removed, 1);
    assert!(change.new_text.contains("worker_processes 4;"));
    assert!(!change.new_text.contains("auto"));

    let del = EditSpec {
        start_line: Some(4),
        end_line: Some(4),
        content: Some(String::new()),
        ..Default::default()
    };
    let change = compute_change(CONF, &del).unwrap();
    assert_eq!(change.removed, 1);
    assert_eq!(change.added, 0);
    assert!(!change.new_text.contains("worker_connections"));
}

#[test]
fn spec_rejects_mixed_or_missing_modes() {
    let both = EditSpec::from_args(&serde_json::json!({
        "search": "a", "replace": "b", "startLine": 1, "endLine": 2, "content": "x"
    }))
    .unwrap_err();
    assert!(both.message().contains("二选一"));
    let none = EditSpec::from_args(&serde_json::json!({ "path": "/etc/x" })).unwrap_err();
    assert!(none.message().contains("缺少修改方式"));
    let only_start =
        EditSpec::from_args(&serde_json::json!({ "startLine": 3, "content": "x" })).unwrap_err();
    assert!(only_start.message().contains("startLine"));
}

#[tokio::test]
async fn preview_reports_mode_and_detects_binary_and_oversize() {
    let io = MemIo::default();
    io.put("/etc/nginx/nginx.conf", CONF, 0o644);
    let pv = preview(&io, "/etc/nginx/nginx.conf", &text_spec())
        .await
        .unwrap();
    assert_eq!(mode_display(pv.mode), "0644");
    assert_eq!(pv.old_sha.len(), 64);
    assert_eq!(pv.new_sha.len(), 64);
    assert_ne!(pv.old_sha, pv.new_sha);
    assert_eq!(pv.backup, "/etc/nginx/nginx.conf.bak");

    io.put("/etc/blob.bin", "abc\0\0def", 0o600);
    let err = preview(&io, "/etc/blob.bin", &text_spec())
        .await
        .unwrap_err();
    assert!(matches!(err, EditError::Binary(_)));

    let big = "x".repeat(EDIT_MAX + 8);
    io.put("/etc/big.conf", &big, 0o644);
    let err = preview(&io, "/etc/big.conf", &text_spec())
        .await
        .unwrap_err();
    assert!(matches!(err, EditError::TooLarge(_)), "{err:?}");
}

#[test]
fn deny_paths_are_rejected_before_any_io() {
    // 密钥/凭据类路径：连 stat 都不做就该拒绝。
    for p in [
        "/root/.ssh/id_rsa",
        "~/.ssh/config",
        "/home/u/.aws/credentials",
    ] {
        assert!(matches!(guard_path(p), Err(EditError::Denied(_))), "{p}");
    }
    assert!(guard_path("/etc/nginx/nginx.conf").is_ok());
}

#[tokio::test]
async fn apply_writes_bak_then_new_content_with_mode() {
    let io = MemIo::default();
    io.put("/etc/nginx/nginx.conf", CONF, 0o640);
    let spec = text_spec();
    let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
    let done = apply(
        &io,
        "/etc/nginx/nginx.conf",
        &spec,
        &pv.old_sha,
        &pv.new_sha,
    )
    .await
    .unwrap();
    assert_eq!(done.written_sha, pv.new_sha);
    assert_eq!(done.previous_sha, pv.old_sha);
    assert_eq!(mode_display(done.mode), "0640");
    let (bak, bak_mode) = io.get("/etc/nginx/nginx.conf.bak").expect(".bak 必须生成");
    assert_eq!(String::from_utf8(bak).unwrap(), CONF);
    assert_eq!(bak_mode, Some(0o640), "备份保留原权限");
    let (now, mode) = io.get("/etc/nginx/nginx.conf").unwrap();
    assert!(String::from_utf8(now).unwrap().contains("4096"));
    assert_eq!(mode, Some(0o640), "写入后保留原权限");
}

#[tokio::test]
async fn apply_refuses_when_file_changed_after_preview() {
    let io = MemIo::default();
    io.put("/etc/nginx/nginx.conf", CONF, 0o644);
    let spec = text_spec();
    let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
    // 预演之后另一个管理员改了文件 → 当前 SHA 不再等于预览值。
    io.set_raw("/etc/nginx/nginx.conf", b"user nobody;\n");
    let err = apply(
        &io,
        "/etc/nginx/nginx.conf",
        &spec,
        &pv.old_sha,
        &pv.new_sha,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, EditError::Conflict(_)), "{err:?}");
    assert!(err.message().contains("已被修改"));
    assert!(
        !io.paths().iter().any(|p| p.ends_with(".bak")),
        "竞态拒绝时不得留下 .bak"
    );
    assert_eq!(
        String::from_utf8(io.get("/etc/nginx/nginx.conf").unwrap().0).unwrap(),
        "user nobody;\n",
        "拒绝写入时原文件必须原样保留"
    );
}

#[tokio::test]
async fn apply_requires_preview_shas() {
    let io = MemIo::default();
    io.put("/etc/nginx/nginx.conf", CONF, 0o644);
    let err = apply(&io, "/etc/nginx/nginx.conf", &text_spec(), "", "")
        .await
        .unwrap_err();
    assert!(matches!(err, EditError::Invalid(_)));
}

#[tokio::test]
async fn rollback_restores_original_bytes_and_mode() {
    let io = MemIo::default();
    io.put("/etc/nginx/nginx.conf", CONF, 0o640);
    let spec = text_spec();
    let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
    let done = apply(
        &io,
        "/etc/nginx/nginx.conf",
        &spec,
        &pv.old_sha,
        &pv.new_sha,
    )
    .await
    .unwrap();
    let back = rollback(&io, "/etc/nginx/nginx.conf", &done.written_sha)
        .await
        .unwrap();
    assert_eq!(back.restored_sha, pv.old_sha);
    assert_eq!(mode_display(back.mode), "0640");
    let (now, mode) = io.get("/etc/nginx/nginx.conf").unwrap();
    assert_eq!(
        String::from_utf8(now).unwrap(),
        CONF,
        "回滚必须恢复原文件内容"
    );
    assert_eq!(mode, Some(0o640), "回滚必须恢复原权限");
}

#[tokio::test]
async fn rollback_refuses_after_external_modification() {
    let io = MemIo::default();
    io.put("/etc/nginx/nginx.conf", CONF, 0o644);
    let spec = text_spec();
    let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
    let done = apply(
        &io,
        "/etc/nginx/nginx.conf",
        &spec,
        &pv.old_sha,
        &pv.new_sha,
    )
    .await
    .unwrap();
    io.set_raw("/etc/nginx/nginx.conf", b"# someone else edited\n");
    let err = rollback(&io, "/etc/nginx/nginx.conf", &done.written_sha)
        .await
        .unwrap_err();
    assert!(matches!(err, EditError::Modified(_)), "{err:?}");
    assert!(err.message().contains("拒绝回滚"));
    assert_eq!(
        String::from_utf8(io.get("/etc/nginx/nginx.conf").unwrap().0).unwrap(),
        "# someone else edited\n",
        "外部改动不能被静默覆盖"
    );
}

#[test]
fn text_replace_whole_line_ending_with_newline_does_not_swallow_next_line() {
    // 整行删除：search 带末尾换行符，replace 为空。diff 只能删除那一行，
    // 不能把下一行（events { …）也算成被删除。
    let spec = EditSpec {
        search: Some("worker_processes auto;\n".to_string()),
        replace: Some(String::new()),
        ..Default::default()
    };
    let change = compute_change(CONF, &spec).unwrap();
    assert_eq!(change.removed, 1, "只删 1 行");
    assert_eq!(change.added, 0, "删除整行不产生新增行");
    assert!(!change.new_text.contains("worker_processes"));
    assert!(change.new_text.contains("events {"), "下一行必须原样保留");
    let dels: Vec<&str> = change
        .rows
        .iter()
        .filter(|r| r.kind == "del")
        .map(|r| r.text.as_str())
        .collect();
    assert_eq!(dels, vec!["worker_processes auto;"], "diff 不得吞掉下一行");
    assert_eq!(change.rows.len(), 1, "没有新增/多删行");
    assert_eq!(change.rows[0].ln, 2, "行号按真实文件行号");
    let text = diff_text("/etc/nginx/nginx.conf", &change);
    assert!(text.contains("@@ -2,1 +2,0 @@"), "{text}");
    assert!(!text.contains("events {"), "{text}");
}

#[test]
fn text_replace_multiline_search_ending_with_newline_stops_at_boundary() {
    // 两行整体替换成一行：search 以换行结尾时不能把第三行也拉进 diff。
    let old = "a1\na2\na3\na4\n";
    let spec = EditSpec {
        search: Some("a2\na3\n".to_string()),
        replace: Some("b2\n".to_string()),
        ..Default::default()
    };
    let change = compute_change(old, &spec).unwrap();
    assert_eq!(change.new_text, "a1\nb2\na4\n");
    let dels: Vec<&str> = change
        .rows
        .iter()
        .filter(|r| r.kind == "del")
        .map(|r| r.text.as_str())
        .collect();
    let adds: Vec<&str> = change
        .rows
        .iter()
        .filter(|r| r.kind == "add")
        .map(|r| r.text.as_str())
        .collect();
    assert_eq!(dels, vec!["a2", "a3"]);
    assert_eq!(adds, vec!["b2"]);
    assert_eq!(change.removed, 2);
    assert_eq!(change.added, 1);
}

#[test]
fn perm_bits_drops_file_type_bits() {
    // SFTP 的 stat 会带回 S_IFREG（0o100644）：写回时只能传 0o644。
    assert_eq!(perm_bits(Some(0o100644)), Some(0o644));
    assert_eq!(perm_bits(Some(0o644)), Some(0o644));
    assert_eq!(perm_bits(Some(0o100600)), Some(0o600));
    assert_eq!(perm_bits(None), None);
}

#[tokio::test]
async fn apply_writes_through_temp_file_and_keeps_no_residue() {
    let io = MemIo::default();
    io.put("/etc/nginx/nginx.conf", CONF, 0o640);
    let spec = text_spec();
    let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
    let done = apply(
        &io,
        "/etc/nginx/nginx.conf",
        &spec,
        &pv.old_sha,
        &pv.new_sha,
    )
    .await
    .unwrap();
    assert_eq!(done.written_sha, pv.new_sha);
    let residue: Vec<String> = io
        .paths()
        .into_iter()
        .filter(|p| p.ends_with(".tmp"))
        .collect();
    assert!(
        residue.is_empty(),
        "原子写入后不能留下临时文件：{residue:?}"
    );
    let (bak, bak_mode) = io.get("/etc/nginx/nginx.conf.bak").expect(".bak 必须生成");
    assert_eq!(String::from_utf8(bak).unwrap(), CONF);
    assert_eq!(bak_mode, Some(0o640));
}

#[tokio::test]
async fn apply_and_rollback_fall_back_when_server_cannot_rename() {
    // 不支持覆盖式 rename 的服务端：回落直接覆盖写，内容与权限仍然正确，
    // 临时文件被清理，回滚同样可用。
    let io = MemIo::without_rename();
    io.put("/etc/nginx/nginx.conf", CONF, 0o640);
    let spec = text_spec();
    let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
    let done = apply(
        &io,
        "/etc/nginx/nginx.conf",
        &spec,
        &pv.old_sha,
        &pv.new_sha,
    )
    .await
    .unwrap();
    let (now, mode) = io.get("/etc/nginx/nginx.conf").unwrap();
    assert!(String::from_utf8(now).unwrap().contains("4096"));
    assert_eq!(mode, Some(0o640), "回落路径也要保留原权限");
    assert!(
        !io.paths().iter().any(|p| p.ends_with(".tmp")),
        "回落路径必须清理临时文件"
    );
    let back = rollback(&io, "/etc/nginx/nginx.conf", &done.written_sha)
        .await
        .unwrap();
    assert_eq!(back.restored_sha, pv.old_sha);
    assert_eq!(
        String::from_utf8(io.get("/etc/nginx/nginx.conf").unwrap().0).unwrap(),
        CONF
    );
}
