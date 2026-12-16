// 复制执行引擎:copy_top / copy_dir / copy_file、冲突决策与并发管道 stream_copy。

use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

use super::task::Task;
use super::TransferManager;
use super::{alloc_part, classify, free_name, join_base, join_remote, parent_of, Kind};
use super::{MAX_DEPTH, MAX_ENTRIES};

const CHUNK: usize = 64 * 1024;
/// 有界并发管道槽位数:reader/writer 两端并发,最多 8 块在途(背压边界)。
const PIPE_SLOTS: usize = 8;
/// 进度批量落账阈值:攒够字节数或时间间隔才写一次 task.state,减少高频锁竞争。
const PROGRESS_FLUSH_BYTES: u64 = 512 * 1024;
const PROGRESS_FLUSH_INTERVAL: Duration = Duration::from_millis(120);

enum FileDecision {
    Skip,
    Overwrite,
    Rename,
    Cancel,
}

enum DirDecision {
    Merge,
    Skip,
    Rename,
    Cancelled,
}

impl TransferManager {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn copy_top(
        self: &Arc<Self>,
        task: &Arc<Task>,
        sf: &Arc<russh_sftp::client::SftpSession>,
        df: &Arc<russh_sftp::client::SftpSession>,
        src_dir: &str,
        dst_dir: &str,
        name: &str,
        depth: usize,
    ) -> Result<(), String> {
        let src_path = join_remote(src_dir, name);
        let meta = match sf.symlink_metadata(&src_path).await {
            Ok(m) => m,
            Err(e) => {
                self.count_fail(task, true, &format!("读取源 {name} 失败: {e}"));
                return Ok(());
            }
        };
        match classify(&meta) {
            Kind::Symlink | Kind::Other => {
                self.count_skip(task, true, "符号链接/特殊文件按策略跳过");
                Ok(())
            }
            Kind::Dir => {
                self.copy_dir(
                    task,
                    sf,
                    df,
                    &src_path,
                    &join_remote(dst_dir, name),
                    name,
                    depth,
                )
                .await
            }
            Kind::File => {
                self.copy_file(task, sf, df, &src_path, &join_remote(dst_dir, name), name)
                    .await;
                Ok(())
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn copy_dir(
        self: &Arc<Self>,
        task: &Arc<Task>,
        sf: &Arc<russh_sftp::client::SftpSession>,
        df: &Arc<russh_sftp::client::SftpSession>,
        src_dir: &str,
        dst_dir: &str,
        display: &str,
        depth: usize,
    ) -> Result<(), String> {
        if task.cancel.load(Ordering::SeqCst) {
            return Err("__cancelled__".into());
        }
        {
            let st = task.state.lock().unwrap();
            if st.truncated {
                return Err("__truncated__".into());
            }
        }
        if !self.endpoints_valid(task).await {
            return Err("__interrupted__".into());
        }
        if depth >= MAX_DEPTH {
            task.state.lock().unwrap().truncated = true;
            self.count_skip(
                task,
                false,
                &format!("{display} 超过最大递归深度 {MAX_DEPTH}"),
            );
            return Ok(());
        }
        // 目标目录:不存在直接建;存在(或位置被非目录占用)走目录冲突决策
        let dst_dir = match df.symlink_metadata(dst_dir).await {
            Ok(m) => {
                let is_dir = m.is_dir();
                match self.dir_conflict(task, display, is_dir).await {
                    DirDecision::Merge if is_dir => dst_dir.to_string(),
                    DirDecision::Skip => {
                        self.count_skip(task, false, &format!("目录 {display} 已存在,已跳过"));
                        return Ok(());
                    }
                    DirDecision::Rename => {
                        let parent = parent_of(dst_dir);
                        match free_name(df, &parent, &join_base(display)).await {
                            Some(n) => format!("{parent}/{n}"),
                            None => {
                                self.count_fail(
                                    task,
                                    false,
                                    &format!("目录 {display} 重命名失败:无可名"),
                                );
                                return Ok(());
                            }
                        }
                    }
                    DirDecision::Merge | DirDecision::Cancelled => {
                        return Err("__cancelled__".into())
                    }
                }
            }
            Err(_) => {
                if let Err(e) = df.create_dir(dst_dir).await {
                    self.count_fail(task, false, &format!("创建目录 {display} 失败: {e}"));
                    return Ok(());
                }
                dst_dir.to_string()
            }
        };
        task.state.lock().unwrap().dirs.done += 1;
        task.emit_task();
        let entries = match sf.read_dir(src_dir).await {
            Ok(e) => e,
            Err(e) => {
                self.count_fail(task, false, &format!("读取目录 {display} 失败: {e}"));
                return Ok(());
            }
        };
        for entry in entries {
            if task.cancel.load(Ordering::SeqCst) {
                return Err("__cancelled__".into());
            }
            {
                let mut st = task.state.lock().unwrap();
                if st.files.done
                    + st.files.failed
                    + st.files.skipped
                    + st.files.cancelled
                    + st.dirs.done
                    + st.dirs.skipped
                    + st.dirs.failed
                    >= MAX_ENTRIES as u64
                {
                    st.truncated = true;
                }
                if st.truncated {
                    break;
                }
            }
            let child = entry.file_name();
            if child == "." || child == ".." {
                continue;
            }
            let meta = entry.metadata();
            let child_display = format!("{display}/{child}");
            match classify(&meta) {
                Kind::Symlink | Kind::Other => {
                    self.count_skip(task, true, "符号链接/特殊文件按策略跳过");
                }
                Kind::Dir => {
                    // 递归目录:async fn 递归需要 Box::pin
                    Box::pin(self.copy_dir(
                        task,
                        sf,
                        df,
                        &format!("{src_dir}/{child}"),
                        &format!("{dst_dir}/{child}"),
                        &child_display,
                        depth + 1,
                    ))
                    .await?;
                }
                Kind::File => {
                    self.copy_file(
                        task,
                        sf,
                        df,
                        &format!("{src_dir}/{child}"),
                        &format!("{dst_dir}/{child}"),
                        &child,
                    )
                    .await;
                }
            }
        }
        Ok(())
    }

    async fn copy_file(
        self: &Arc<Self>,
        task: &Arc<Task>,
        sf: &Arc<russh_sftp::client::SftpSession>,
        df: &Arc<russh_sftp::client::SftpSession>,
        src_path: &str,
        dst_path: &str,
        name: &str,
    ) {
        let dir = parent_of(dst_path);
        let src_meta = match sf.symlink_metadata(src_path).await {
            Ok(m) => m,
            Err(e) => return self.count_fail(task, true, &format!("读取源 {name} 失败: {e}")),
        };
        let total = src_meta.size.unwrap_or(0);
        {
            let mut st = task.state.lock().unwrap();
            st.total += total;
            st.current = name.to_string();
        }
        task.emit_task();
        let mut final_dst = dst_path.to_string();
        let mut overwrite = false;
        if let Ok(existing) = df.symlink_metadata(&final_dst).await {
            match self.file_conflict(task, name, existing.is_dir()).await {
                FileDecision::Skip => return self.count_skip(task, true, "同名文件已跳过"),
                FileDecision::Cancel => {
                    task.cancel.store(true, Ordering::SeqCst);
                    return;
                }
                FileDecision::Rename => match free_name(df, &dir, name).await {
                    Some(n) => final_dst = format!("{dir}/{n}"),
                    None => return self.count_fail(task, true, "自动重命名失败:无可名"),
                },
                FileDecision::Overwrite => overwrite = true,
            }
        }
        if task.cancel.load(Ordering::SeqCst) {
            self.count_cancel(task, true);
            return;
        }
        let Some(part) = alloc_part(df, &dir, name, &task.id).await else {
            return self.count_fail(task, true, "无法创建临时文件");
        };
        self.ledger_add(&task.dst.summary, &part).await;
        task.temps.lock().unwrap().push(part.clone());
        match stream_copy(sf, src_path, df, &part, total, task).await {
            Err(e) if e == "__cancelled__" => {
                let _ = df.remove_file(&part).await;
                task.temps.lock().unwrap().retain(|p| *p != part);
                self.ledger_remove(&task.dst.summary, &part).await;
                self.count_cancel(task, true);
            }
            Err(e) => {
                let _ = df.remove_file(&part).await;
                task.temps.lock().unwrap().retain(|p| *p != part);
                self.ledger_remove(&task.dst.summary, &part).await;
                self.count_fail(task, true, &format!("传输 {name} 失败: {e}"));
            }
            Ok(()) => {
                // 发布:独占 rename(OpenSSH = 原子替换)。发布前目标又出现
                // 同名 → 回到冲突决策;覆盖前确认目标不是目录/符号链接。
                loop {
                    let existing = df.symlink_metadata(&final_dst).await.ok();
                    if existing.is_some() && !overwrite {
                        let dst_is_dir = existing.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                        match self.file_conflict(task, name, dst_is_dir).await {
                            FileDecision::Skip => break,
                            FileDecision::Cancel => {
                                task.cancel.store(true, Ordering::SeqCst);
                                break;
                            }
                            FileDecision::Rename => {
                                if let Some(n) = free_name(df, &dir, name).await {
                                    final_dst = format!("{dir}/{n}");
                                    continue;
                                }
                                self.count_fail(task, true, "自动重命名失败:无可名");
                                break;
                            }
                            FileDecision::Overwrite => {
                                overwrite = true;
                                continue;
                            }
                        }
                    }
                    if let Some(m) = &existing {
                        if m.is_dir() || m.is_symlink() {
                            self.count_fail(task, true, "不能覆盖目录或符号链接");
                            break;
                        }
                    }
                    match df.posix_rename(&part, &final_dst).await {
                        Ok(()) => {
                            task.temps.lock().unwrap().retain(|p| *p != part);
                            self.ledger_remove(&task.dst.summary, &part).await;
                            task.state.lock().unwrap().files.done += 1;
                            task.emit_task();
                        }
                        Err(e) => {
                            // rename 失败:目标原文件仍在;临时文件留给清理
                            self.count_fail(task, true, &format!("发布 {name} 失败: {e}"));
                        }
                    }
                    break;
                }
            }
        }
    }

    async fn file_conflict(&self, task: &Arc<Task>, name: &str, dst_is_dir: bool) -> FileDecision {
        if let Some(p) = task.rest_files.lock().unwrap().clone() {
            return match p.as_str() {
                "overwrite" => FileDecision::Overwrite,
                "rename" => FileDecision::Rename,
                _ => FileDecision::Skip,
            };
        }
        if task.cancel.load(Ordering::SeqCst) {
            return FileDecision::Cancel;
        }
        let decision = self
            .ask_conflict(task, "file", name, dst_is_dir)
            .await
            .unwrap_or(json!({ "policy": "cancelRest" }));
        if task.cancel.load(Ordering::SeqCst) {
            return FileDecision::Cancel;
        }
        let policy = decision["policy"].as_str().unwrap_or("skip").to_string();
        if decision["applyToAll"] == json!(true) && policy != "cancelRest" {
            *task.rest_files.lock().unwrap() = Some(policy.clone());
        }
        match policy.as_str() {
            "overwrite" => FileDecision::Overwrite,
            "rename" => FileDecision::Rename,
            "cancelRest" => FileDecision::Cancel,
            _ => FileDecision::Skip,
        }
    }

    async fn dir_conflict(&self, task: &Arc<Task>, name: &str, dst_is_dir: bool) -> DirDecision {
        if let Some(p) = task.rest_dirs.lock().unwrap().clone() {
            return match p.as_str() {
                "rename" => DirDecision::Rename,
                "merge" if dst_is_dir => DirDecision::Merge,
                _ => DirDecision::Skip,
            };
        }
        if task.cancel.load(Ordering::SeqCst) {
            return DirDecision::Cancelled;
        }
        let decision = self
            .ask_conflict(task, "dir", name, dst_is_dir)
            .await
            .unwrap_or(json!({ "policy": "cancelRest" }));
        if task.cancel.load(Ordering::SeqCst) {
            return DirDecision::Cancelled;
        }
        let policy = decision["policy"].as_str().unwrap_or("skip").to_string();
        if decision["applyToAll"] == json!(true) && policy != "cancelRest" {
            *task.rest_dirs.lock().unwrap() = Some(policy.clone());
        }
        match policy.as_str() {
            "merge" if dst_is_dir => DirDecision::Merge,
            "rename" => DirDecision::Rename,
            "cancelRest" => DirDecision::Cancelled,
            // 目标位置被非目录占用时"合并"退化为跳过:不能删目标、不能散落内容
            _ => DirDecision::Skip,
        }
    }

    /// 挂起任务等用户决策;事件带任务与目标身份,前端据此弹共用冲突框
    async fn ask_conflict(
        &self,
        task: &Arc<Task>,
        src_kind: &str,
        name: &str,
        dst_is_dir: bool,
    ) -> Option<Value> {
        task.set_stage("waiting");
        let conflict_id = format!("c-{}", task.conflict_seq.fetch_add(1, Ordering::SeqCst));
        let (tx, rx) = tokio::sync::oneshot::channel::<Value>();
        {
            let mut slot = task.conflict_slot.lock().await;
            *slot = Some((conflict_id.clone(), tx));
        }
        (task.emitter)(
            "transfer:event",
            json!({
                "kind": "conflict",
                "taskId": task.id,
                "conflictId": conflict_id,
                "name": name,
                "srcPath": join_remote(&task.src_dir, name),
                "dstPath": join_remote(&task.dst_dir, name),
                "srcKind": src_kind,
                "dstKind": if dst_is_dir { "dir" } else { "file" },
                "taskLabel": format!("{} → {}", task.src.label, task.dst.label),
                "dstLabel": task.dst.label,
            }),
        );
        let decision = rx.await;
        task.set_stage("transferring");
        decision.ok()
    }
}

/// 把进度字节批量落入 task.state(阈值/间隔触发,收尾必 flush)。
fn flush_progress(task: &Arc<Task>, pending: &mut u64, last_flush: &mut Instant) {
    if *pending == 0 {
        return;
    }
    let delta = std::mem::take(pending);
    task.state.lock().unwrap().bytes += delta;
    *last_flush = Instant::now();
}

/// 有界并发管道拷贝:reader 在独立 future 中并发读源文件,经 mpsc 有界通道
/// (PIPE_SLOTS × CHUNK)送给 writer;两端每个 chunk 都检查 cancel,不依赖默认调度。
pub(super) async fn stream_pipe<R, W>(
    mut src: R,
    mut dst: W,
    total: u64,
    task: &Arc<Task>,
) -> Result<(), String>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(PIPE_SLOTS);
    let reader = async move {
        let mut read_err: Option<String> = None;
        loop {
            if task.cancel.load(Ordering::SeqCst) {
                read_err = Some("__cancelled__".to_string());
                break;
            }
            let mut buf = vec![0u8; CHUNK];
            match src.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    buf.truncate(n);
                    if tx.send(buf).await.is_err() {
                        // writer 已退出(写错/取消):错误由 writer 侧负责上报
                        break;
                    }
                }
                Err(e) => {
                    read_err = Some(e.to_string());
                    break;
                }
            }
        }
        read_err
    };
    let writer = async move {
        let mut written = 0u64;
        let mut last_pct = -1i64;
        let mut pending = 0u64;
        let mut last_flush = Instant::now();
        let mut write_err: Option<String> = None;
        while let Some(buf) = rx.recv().await {
            if task.cancel.load(Ordering::SeqCst) {
                write_err = Some("__cancelled__".to_string());
                break;
            }
            if let Err(e) = dst.write_all(&buf).await {
                write_err = Some(e.to_string());
                break;
            }
            let n = buf.len() as u64;
            written += n;
            pending += n;
            let pct = if total > 0 {
                (written * 100 / total) as i64
            } else {
                -1
            };
            let pct_changed = pct != last_pct;
            if pct_changed {
                last_pct = pct;
            }
            if pending >= PROGRESS_FLUSH_BYTES
                || pct_changed
                || last_flush.elapsed() >= PROGRESS_FLUSH_INTERVAL
            {
                flush_progress(task, &mut pending, &mut last_flush);
                if pct_changed {
                    task.emit_task();
                }
            }
        }
        // 收尾:把未落账字节写入 state;取消/出错时不伪装成功,也不 shutdown
        flush_progress(task, &mut pending, &mut last_flush);
        if write_err.is_none() {
            if let Err(e) = dst.shutdown().await {
                write_err = Some(e.to_string());
            }
        }
        write_err
    };
    let (read_err, write_err) = tokio::join!(reader, writer);
    if let Some(e) = write_err {
        return Err(e);
    }
    if let Some(e) = read_err {
        return Err(e);
    }
    Ok(())
}

async fn stream_copy(
    sf: &Arc<russh_sftp::client::SftpSession>,
    src_path: &str,
    df: &Arc<russh_sftp::client::SftpSession>,
    part_path: &str,
    total: u64,
    task: &Arc<Task>,
) -> Result<(), String> {
    use russh_sftp::protocol::OpenFlags;
    let src = sf.open(src_path).await.map_err(|e| e.to_string())?;
    let dst = df
        .open_with_flags(part_path, OpenFlags::WRITE)
        .await
        .map_err(|e| e.to_string())?;
    stream_pipe(src, dst, total, task).await
}
