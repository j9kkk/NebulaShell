// 复制执行引擎:copy_top / copy_dir / copy_file、冲突决策与并发管道 stream_copy。

use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

use super::ledger::confirmed_removed_or_not_found;
use super::task::{StopReason, Task};
use super::{
    alloc_part, classify, classify_sftp_error, free_name, join_base, join_remote, parent_of,
    probe_path, FreeNameOutcome, Kind, ProbeOutcome, SftpErrKind, TransferManager, MAX_DEPTH,
    MAX_ENTRIES,
};

const CHUNK: usize = 64 * 1024;
/// 有界并发管道槽位数:reader/writer 两端并发,最多 8 块在途(背压边界)。
const PIPE_SLOTS: usize = 8;
/// 进度批量落账阈值:攒够字节数或时间间隔才写一次 task.state,减少高频锁竞争。
const PROGRESS_FLUSH_BYTES: u64 = 512 * 1024;
const PROGRESS_FLUSH_INTERVAL: Duration = Duration::from_millis(120);
const INTERRUPTED_MSG: &str = "连接已断开或已重连,任务中断";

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

struct FileTarget {
    path: String,
    overwrite: bool,
    renaming: bool,
    /// 下一次自动改名探测的候选序号(1 起,跳过已确认冲突的原名 0),
    /// 竞争重试时单调递增,避免反复从 0 探测的二次方开销。
    next_rename_idx: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum StreamError {
    Cancelled,
    Io(String),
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
    ) -> Result<(), StopReason> {
        let src_path = join_remote(src_dir, name);
        let meta = match sf.symlink_metadata(&src_path).await {
            Ok(m) => m,
            Err(e) => {
                if classify_sftp_error(&e) == SftpErrKind::Disconnected
                    && !self.endpoints_valid(task).await
                {
                    return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
                }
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
                    .await
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_probe_error(
        &self,
        task: &Arc<Task>,
        df: &Arc<russh_sftp::client::SftpSession>,
        outcome: ProbeOutcome,
        is_file: bool,
        part: Option<&str>,
        fail_prefix: &str,
        perm_prefix: &str,
    ) -> Result<(), StopReason> {
        match outcome {
            ProbeOutcome::Disconnected(e) => {
                if !self.endpoints_valid(task).await {
                    return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
                }
                if let Some(p) = part {
                    self.discard_temp(task, df, p).await;
                }
                self.count_fail(task, is_file, &format!("{fail_prefix}: {e}"));
                Ok(())
            }
            ProbeOutcome::PermissionDenied(e) => {
                if let Some(p) = part {
                    self.discard_temp(task, df, p).await;
                }
                self.count_fail(task, is_file, &format!("{perm_prefix}: {e}"));
                Ok(())
            }
            ProbeOutcome::Other(e) => {
                if let Some(p) = part {
                    self.discard_temp(task, df, p).await;
                }
                self.count_fail(task, is_file, &format!("{fail_prefix}: {e}"));
                Ok(())
            }
            ProbeOutcome::Exists(_) | ProbeOutcome::NotFound => Ok(()),
        }
    }

    /// 统一的自动改名候选分配:复用 `probe_path` 只把 `NotFound` 当候选,
    /// 权限/断链按准确原因失败或中断,并随 `*next_index` 单调推进避免从 0 重探。
    #[allow(clippy::too_many_arguments)]
    async fn pick_rename_path(
        &self,
        task: &Arc<Task>,
        df: &Arc<russh_sftp::client::SftpSession>,
        parent: &str,
        base: &str,
        display: &str,
        is_file: bool,
        part: Option<&str>,
        next_index: &mut usize,
    ) -> Result<Option<String>, StopReason> {
        match free_name(df, parent, base, next_index).await {
            FreeNameOutcome::Found(candidate) => Ok(Some(join_remote(parent, &candidate))),
            FreeNameOutcome::Exhausted => {
                if let Some(p) = part {
                    self.discard_temp(task, df, p).await;
                }
                let msg = if is_file {
                    "自动重命名失败:无可名".to_string()
                } else {
                    format!("目录 {display} 重命名失败:无可名")
                };
                self.count_fail(task, is_file, &msg);
                Ok(None)
            }
            FreeNameOutcome::PermissionDenied(e) => {
                if let Some(p) = part {
                    self.discard_temp(task, df, p).await;
                }
                let msg = if is_file {
                    format!("自动重命名 {display} 权限不足: {e}")
                } else {
                    format!("目录 {display} 重命名权限不足: {e}")
                };
                self.count_fail(task, is_file, &msg);
                Ok(None)
            }
            FreeNameOutcome::Disconnected(e) => {
                if !self.endpoints_valid(task).await {
                    return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
                }
                if let Some(p) = part {
                    self.discard_temp(task, df, p).await;
                }
                let msg = if is_file {
                    format!("自动重命名 {display} 连接中断: {e}")
                } else {
                    format!("目录 {display} 重命名连接中断: {e}")
                };
                self.count_fail(task, is_file, &msg);
                Ok(None)
            }
            FreeNameOutcome::Other(e) => {
                if let Some(p) = part {
                    self.discard_temp(task, df, p).await;
                }
                let msg = if is_file {
                    format!("自动重命名 {display} 失败: {e}")
                } else {
                    format!("目录 {display} 重命名失败: {e}")
                };
                self.count_fail(task, is_file, &msg);
                Ok(None)
            }
        }
    }

    async fn prepare_dst_dir(
        &self,
        task: &Arc<Task>,
        df: &Arc<russh_sftp::client::SftpSession>,
        src_dir: &str,
        dst_dir: &str,
        display: &str,
    ) -> Result<Option<String>, StopReason> {
        // 目标目录:不存在直接建;存在(或位置被非目录占用)走目录冲突决策。
        // 整体重命名选名后必须实际 mkdir 并在成功后再计数;同名竞争时顺延候选号重选,非冲突错误直接报告。
        let parent = parent_of(dst_dir);
        let base = join_base(display);
        let mut target_dir = dst_dir.to_string();
        let mut renaming = false;
        let mut next_rename_idx = 1usize;
        loop {
            if task.cancelled() {
                return Err(StopReason::Cancelled);
            }
            if !self.endpoints_valid(task).await {
                return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
            }
            if !renaming {
                match probe_path(df, &target_dir).await {
                    ProbeOutcome::Exists(m) => {
                        let is_dir = m.is_dir();
                        match self
                            .dir_conflict(task, src_dir, &target_dir, &base, is_dir)
                            .await
                        {
                            DirDecision::Merge if is_dir => return Ok(Some(target_dir)),
                            DirDecision::Merge | DirDecision::Skip => {
                                self.count_skip(
                                    task,
                                    false,
                                    &format!("目录 {display} 已存在,已跳过"),
                                );
                                return Ok(None);
                            }
                            DirDecision::Rename => {
                                renaming = true;
                                let Some(next) = self
                                    .pick_rename_path(
                                        task,
                                        df,
                                        &parent,
                                        &base,
                                        display,
                                        false,
                                        None,
                                        &mut next_rename_idx,
                                    )
                                    .await?
                                else {
                                    return Ok(None);
                                };
                                target_dir = next;
                            }
                            DirDecision::Cancelled => {
                                task.request_cancel();
                                self.count_cancel(task, false);
                                return Err(StopReason::Cancelled);
                            }
                        }
                    }
                    ProbeOutcome::NotFound => {}
                    outcome => {
                        self.handle_probe_error(
                            task,
                            df,
                            outcome,
                            false,
                            None,
                            &format!("检查目录 {display} 失败"),
                            &format!("无权访问目录 {display}"),
                        )
                        .await?;
                        return Ok(None);
                    }
                }
            }
            match df.create_dir(&target_dir).await {
                Ok(()) => return Ok(Some(target_dir)),
                Err(err) => {
                    let msg = err.to_string();
                    match classify_sftp_error(&err) {
                        SftpErrKind::Disconnected => {
                            if !self.endpoints_valid(task).await {
                                return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
                            }
                            self.count_fail(
                                task,
                                false,
                                &format!("创建目录 {display} 失败: {msg}"),
                            );
                            return Ok(None);
                        }
                        SftpErrKind::PermissionDenied | SftpErrKind::NotFound => {
                            self.count_fail(
                                task,
                                false,
                                &format!("创建目录 {display} 失败: {msg}"),
                            );
                            return Ok(None);
                        }
                        SftpErrKind::Other => match probe_path(df, &target_dir).await {
                            ProbeOutcome::Exists(_) if renaming => {
                                let Some(next) = self
                                    .pick_rename_path(
                                        task,
                                        df,
                                        &parent,
                                        &base,
                                        display,
                                        false,
                                        None,
                                        &mut next_rename_idx,
                                    )
                                    .await?
                                else {
                                    return Ok(None);
                                };
                                target_dir = next;
                            }
                            ProbeOutcome::Exists(_) => {
                                // 非重命名路径出现并发同名:回到循环开头走目录冲突决策
                            }
                            ProbeOutcome::Disconnected(_) if !self.endpoints_valid(task).await => {
                                return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
                            }
                            _ => {
                                self.count_fail(
                                    task,
                                    false,
                                    &format!("创建目录 {display} 失败: {msg}"),
                                );
                                return Ok(None);
                            }
                        },
                    }
                }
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
    ) -> Result<(), StopReason> {
        if task.cancelled() {
            return Err(StopReason::Cancelled);
        }
        {
            let st = task.state.lock().unwrap();
            if st.truncated {
                return Err(StopReason::Truncated);
            }
        }
        if !self.endpoints_valid(task).await {
            return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
        }
        if depth >= MAX_DEPTH {
            task.state.lock().unwrap().truncated = true;
            self.count_skip(
                task,
                false,
                &format!("{display} 超过最大递归深度 {MAX_DEPTH}"),
            );
            return Err(StopReason::Truncated);
        }
        let Some(dst_dir) = self
            .prepare_dst_dir(task, df, src_dir, dst_dir, display)
            .await?
        else {
            return Ok(());
        };
        task.state.lock().unwrap().dirs.done += 1;
        task.emit_task();
        let entries = match sf.read_dir(src_dir).await {
            Ok(e) => e,
            Err(e) => {
                if classify_sftp_error(&e) == SftpErrKind::Disconnected
                    && !self.endpoints_valid(task).await
                {
                    return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
                }
                self.count_fail(task, false, &format!("读取目录 {display} 失败: {e}"));
                return Ok(());
            }
        };
        for entry in entries {
            if task.cancel.load(Ordering::SeqCst) {
                return Err(StopReason::Cancelled);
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
                    return Err(StopReason::Truncated);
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
                        &join_remote(src_dir, &child),
                        &join_remote(&dst_dir, &child),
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
                        &join_remote(src_dir, &child),
                        &join_remote(&dst_dir, &child),
                        &child,
                    )
                    .await?;
                }
            }
        }
        Ok(())
    }

    async fn discard_temp(
        &self,
        task: &Arc<Task>,
        df: &Arc<russh_sftp::client::SftpSession>,
        part: &str,
    ) {
        if confirmed_removed_or_not_found(df, part).await {
            task.temps.lock().unwrap().retain(|p| p != part);
            if let Err(e) = self.ledger_finish_active(&task.dst.summary, part).await {
                task.append_error(format!("临时文件台账持久化失败: {e}"));
            }
        } else if let Err(e) = self
            .ledger_demote_to_reclaimable(&task.dst.summary, part)
            .await
        {
            task.append_error(format!("临时文件台账持久化失败: {e}"));
        }
    }

    async fn copy_file(
        self: &Arc<Self>,
        task: &Arc<Task>,
        sf: &Arc<russh_sftp::client::SftpSession>,
        df: &Arc<russh_sftp::client::SftpSession>,
        src_path: &str,
        dst_path: &str,
        name: &str,
    ) -> Result<(), StopReason> {
        if task.cancel.load(Ordering::SeqCst) {
            return Err(StopReason::Cancelled);
        }
        if !self.endpoints_valid(task).await {
            return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
        }
        let dir = parent_of(dst_path);
        let src_meta = match sf.symlink_metadata(src_path).await {
            Ok(m) => m,
            Err(e) => {
                if classify_sftp_error(&e) == SftpErrKind::Disconnected
                    && !self.endpoints_valid(task).await
                {
                    return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
                }
                self.count_fail(task, true, &format!("读取源 {name} 失败: {e}"));
                return Ok(());
            }
        };
        let expected_len = src_meta.size;
        {
            let mut st = task.state.lock().unwrap();
            st.total += expected_len.unwrap_or(0);
            st.current = name.to_string();
        }
        task.emit_task();
        let mut target = FileTarget {
            path: dst_path.to_string(),
            overwrite: false,
            renaming: false,
            next_rename_idx: 1,
        };
        match probe_path(df, &target.path).await {
            ProbeOutcome::Exists(existing) => {
                match self
                    .file_conflict(task, src_path, &target.path, name, existing.is_dir())
                    .await
                {
                    FileDecision::Skip => {
                        self.count_skip(task, true, "同名文件已跳过");
                        return Ok(());
                    }
                    FileDecision::Cancel => {
                        task.request_cancel();
                        self.count_cancel(task, true);
                        return Err(StopReason::Cancelled);
                    }
                    FileDecision::Rename => {
                        target.renaming = true;
                        let Some(next) = self
                            .pick_rename_path(
                                task,
                                df,
                                &dir,
                                name,
                                name,
                                true,
                                None,
                                &mut target.next_rename_idx,
                            )
                            .await?
                        else {
                            return Ok(());
                        };
                        target.path = next;
                    }
                    FileDecision::Overwrite => {
                        if existing.is_dir() || existing.is_symlink() {
                            self.count_fail(task, true, "不能覆盖目录或符号链接");
                            return Ok(());
                        }
                        target.overwrite = true;
                    }
                }
            }
            ProbeOutcome::NotFound => {}
            outcome => {
                return self
                    .handle_probe_error(
                        task,
                        df,
                        outcome,
                        true,
                        None,
                        &format!("检查目标 {name} 失败"),
                        &format!("无权访问目标 {name}"),
                    )
                    .await;
            }
        }
        if task.cancelled() {
            self.count_cancel(task, true);
            return Err(StopReason::Cancelled);
        }
        let Some(part) = alloc_part(df, &dir, name, &task.id).await else {
            if !self.endpoints_valid(task).await {
                return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
            }
            self.count_fail(task, true, "无法创建临时文件");
            return Ok(());
        };
        if let Err(e) = self.ledger_mark_active(&task.dst.summary, &part).await {
            task.append_error(format!("临时文件台账持久化失败: {e}"));
        }
        task.temps.lock().unwrap().push(part.clone());
        match stream_copy(sf, src_path, df, &part, expected_len, task).await {
            Err(StreamError::Cancelled) => {
                self.discard_temp(task, df, &part).await;
                self.count_cancel(task, true);
                Err(StopReason::Cancelled)
            }
            Err(StreamError::Io(e)) => {
                if !self.endpoints_valid(task).await {
                    return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
                }
                self.discard_temp(task, df, &part).await;
                self.count_fail(task, true, &format!("传输 {name} 失败: {e}"));
                Ok(())
            }
            Ok(()) => {
                self.publish_file(task, df, src_path, &part, &dir, name, target)
                    .await
            }
        }
    }

    /// 统一调用 `crate::sftp::publish_remote_file`:
    /// 默认使用目标已存在即拒绝的 rename,仅显式覆盖时使用 posix_rename。
    #[allow(clippy::too_many_arguments)]
    async fn publish_file(
        &self,
        task: &Arc<Task>,
        df: &Arc<russh_sftp::client::SftpSession>,
        src_path: &str,
        part: &str,
        dir: &str,
        name: &str,
        mut target: FileTarget,
    ) -> Result<(), StopReason> {
        loop {
            if task.cancelled() {
                self.discard_temp(task, df, part).await;
                self.count_cancel(task, true);
                return Err(StopReason::Cancelled);
            }
            if target.overwrite {
                match probe_path(df, &target.path).await {
                    ProbeOutcome::Exists(m) if m.is_dir() || m.is_symlink() => {
                        self.discard_temp(task, df, part).await;
                        self.count_fail(task, true, "不能覆盖目录或符号链接");
                        return Ok(());
                    }
                    ProbeOutcome::Exists(_) | ProbeOutcome::NotFound => {}
                    outcome => {
                        return self
                            .handle_probe_error(
                                task,
                                df,
                                outcome,
                                true,
                                Some(part),
                                &format!("发布 {name} 失败"),
                                &format!("发布 {name} 权限不足"),
                            )
                            .await;
                    }
                }
            }
            match crate::sftp::publish_remote_file(df, part, &target.path, target.overwrite).await {
                Ok(outcome) => {
                    task.temps.lock().unwrap().retain(|p| p != part);
                    match outcome {
                        crate::sftp::PublishRemoteOutcome::Clean => {
                            if let Err(e) = self.ledger_finish_active(&task.dst.summary, part).await
                            {
                                task.append_error(format!("临时文件台账持久化失败: {e}"));
                            }
                        }
                        crate::sftp::PublishRemoteOutcome::TempLeftover => {
                            // 正式文件已由 hardlink 原子发布，绝不可重试发布；
                            // 将残留临时链接降级为 reclaimable 台账条目待后续连接回收。
                            if let Err(e) = self
                                .ledger_demote_to_reclaimable(&task.dst.summary, part)
                                .await
                            {
                                task.append_error(format!("临时文件台账持久化失败: {e}"));
                            }
                        }
                    }
                    task.state.lock().unwrap().files.done += 1;
                    task.emit_task();
                    return Ok(());
                }
                Err(err) => {
                    if !self
                        .resolve_publish_error(
                            task,
                            df,
                            src_path,
                            part,
                            dir,
                            name,
                            err,
                            &mut target,
                        )
                        .await?
                    {
                        return Ok(());
                    }
                }
            }
        }
    }

    /// 处理发布失败与并发同名冲突:返回 `Ok(true)` 表示调整目标/覆盖标志后继续发布,
    /// `Ok(false)` 表示单文件已结算(跳过/失败),`Err(StopReason)` 表示任务中止。
    #[allow(clippy::too_many_arguments)]
    async fn resolve_publish_error(
        &self,
        task: &Arc<Task>,
        df: &Arc<russh_sftp::client::SftpSession>,
        src_path: &str,
        part: &str,
        dir: &str,
        name: &str,
        err: russh_sftp::client::error::Error,
        target: &mut FileTarget,
    ) -> Result<bool, StopReason> {
        let msg = err.to_string();
        match classify_sftp_error(&err) {
            SftpErrKind::Disconnected => {
                if !self.endpoints_valid(task).await {
                    return Err(StopReason::Interrupted(INTERRUPTED_MSG.into()));
                }
                self.discard_temp(task, df, part).await;
                self.count_fail(task, true, &format!("发布 {name} 失败: {msg}"));
                return Ok(false);
            }
            SftpErrKind::PermissionDenied => {
                self.discard_temp(task, df, part).await;
                self.count_fail(task, true, &format!("发布 {name} 权限不足: {msg}"));
                return Ok(false);
            }
            SftpErrKind::NotFound => {
                self.discard_temp(task, df, part).await;
                self.count_fail(task, true, &format!("发布 {name} 失败: {msg}"));
                return Ok(false);
            }
            SftpErrKind::Other if target.overwrite => {
                self.discard_temp(task, df, part).await;
                self.count_fail(task, true, &format!("发布 {name} 失败: {msg}"));
                return Ok(false);
            }
            SftpErrKind::Other => {}
        }

        // 非覆盖 rename 失败:再次 lstat 确认是否为目标已存在冲突
        let existing = match probe_path(df, &target.path).await {
            ProbeOutcome::Exists(meta) => meta,
            ProbeOutcome::NotFound | ProbeOutcome::Other(_) => {
                self.discard_temp(task, df, part).await;
                self.count_fail(task, true, &format!("发布 {name} 失败: {msg}"));
                return Ok(false);
            }
            outcome => {
                self.handle_probe_error(
                    task,
                    df,
                    outcome,
                    true,
                    Some(part),
                    &format!("发布 {name} 失败"),
                    &format!("发布 {name} 权限不足"),
                )
                .await?;
                return Ok(false);
            }
        };

        let decision = if target.renaming {
            FileDecision::Rename
        } else {
            self.file_conflict(task, src_path, &target.path, name, existing.is_dir())
                .await
        };
        match decision {
            FileDecision::Skip => {
                self.discard_temp(task, df, part).await;
                self.count_skip(task, true, "同名文件已跳过");
                Ok(false)
            }
            FileDecision::Cancel => {
                self.discard_temp(task, df, part).await;
                task.request_cancel();
                self.count_cancel(task, true);
                Err(StopReason::Cancelled)
            }
            FileDecision::Rename => {
                target.renaming = true;
                let Some(next) = self
                    .pick_rename_path(
                        task,
                        df,
                        dir,
                        name,
                        name,
                        true,
                        Some(part),
                        &mut target.next_rename_idx,
                    )
                    .await?
                else {
                    return Ok(false);
                };
                target.path = next;
                Ok(true)
            }
            FileDecision::Overwrite => {
                target.overwrite = true;
                target.renaming = false;
                Ok(true)
            }
        }
    }

    async fn file_conflict(
        &self,
        task: &Arc<Task>,
        src_path: &str,
        dst_path: &str,
        name: &str,
        dst_is_dir: bool,
    ) -> FileDecision {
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
            .ask_conflict(task, "file", src_path, dst_path, name, dst_is_dir)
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

    async fn dir_conflict(
        &self,
        task: &Arc<Task>,
        src_path: &str,
        dst_path: &str,
        name: &str,
        dst_is_dir: bool,
    ) -> DirDecision {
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
            .ask_conflict(task, "dir", src_path, dst_path, name, dst_is_dir)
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

    /// 挂起任务等用户决策;事件带任务与实际冲突完整路径/父目录,前端据此弹共用冲突框。
    /// 先原子占位 conflict_slot 并复核 cancel,再置 waiting 与发射事件,避免 cancel 错过等待槽。
    async fn ask_conflict(
        &self,
        task: &Arc<Task>,
        src_kind: &str,
        src_path: &str,
        dst_path: &str,
        name: &str,
        dst_is_dir: bool,
    ) -> Option<Value> {
        let conflict_id = format!("c-{}", task.conflict_seq.fetch_add(1, Ordering::SeqCst));
        let (tx, rx) = tokio::sync::oneshot::channel::<Value>();
        {
            let mut slot = task.conflict_slot.lock().unwrap();
            if task.cancel.load(Ordering::SeqCst) {
                return None;
            }
            *slot = Some((conflict_id.clone(), tx));
        }
        if task.cancelled() {
            return None;
        }
        task.set_stage("waiting");
        (task.emitter)(
            "transfer:event",
            json!({
                "kind": "conflict",
                "taskId": task.id,
                "conflictId": conflict_id,
                "name": name,
                "srcPath": src_path,
                "dstPath": dst_path,
                "dstDir": parent_of(dst_path),
                "srcKind": src_kind,
                "dstKind": if dst_is_dir { "dir" } else { "file" },
                "taskLabel": format!("{} → {}", task.src.label, task.dst.label),
                "dstLabel": task.dst.label,
            }),
        );
        let decision = rx.await;
        if !task.cancel.load(Ordering::SeqCst) {
            task.set_stage("transferring");
        }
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
/// `expected_len` 保留 Option 语义:`None` 表示远端未提供长度,`Some(0)` 表示明确零字节,
/// `Some(n)` 表示明确长度;已知长度下提前 EOF 或超额读入一律报 `StreamError::Io`,阻止发布。
pub(super) async fn stream_pipe<R, W>(
    mut src: R,
    mut dst: W,
    expected_len: Option<u64>,
    task: &Arc<Task>,
) -> Result<(), StreamError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let (tx, mut rx) = mpsc::channel::<(Vec<u8>, usize)>(PIPE_SLOTS);
    // 有界缓冲池：跨整份文件复用最多 PIPE_SLOTS + 1 块 64 KiB 缓冲，消除大文件每块分配+清零开销。
    let (pool_tx, mut pool_rx) = mpsc::channel::<Vec<u8>>(PIPE_SLOTS + 1);
    let mut allocated_bufs = 0usize;
    let reader = async move {
        let mut read_err: Option<StreamError> = None;
        let mut read_bytes = 0u64;
        loop {
            if task.cancelled() {
                read_err = Some(StreamError::Cancelled);
                break;
            }
            let mut buf = match pool_rx.try_recv() {
                Ok(b) => b,
                Err(_) if allocated_bufs < PIPE_SLOTS + 1 => {
                    allocated_bufs += 1;
                    vec![0u8; CHUNK]
                }
                Err(_) => {
                    tokio::select! {
                        biased;
                        _ = task.wait_cancelled() => {
                            read_err = Some(StreamError::Cancelled);
                            break;
                        }
                        recycled = pool_rx.recv() => match recycled {
                            Some(b) => b,
                            None => break,
                        }
                    }
                }
            };
            let read_res = tokio::select! {
                biased;
                _ = task.wait_cancelled() => {
                    read_err = Some(StreamError::Cancelled);
                    break;
                }
                res = src.read(&mut buf) => res,
            };
            match read_res {
                Ok(0) => break,
                Ok(n) => {
                    read_bytes = read_bytes.saturating_add(n as u64);
                    if let Some(expected) = expected_len {
                        if read_bytes > expected {
                            read_err = Some(StreamError::Io(format!(
                                "传输长度异常: 预期 {expected} 字节, 实际超过 {expected} 字节"
                            )));
                            break;
                        }
                    }
                    let sent = tokio::select! {
                        biased;
                        _ = task.wait_cancelled() => {
                            read_err = Some(StreamError::Cancelled);
                            break;
                        }
                        res = tx.send((buf, n)) => res,
                    };
                    if sent.is_err() {
                        // writer 已退出(写错/取消):错误由 writer 侧负责上报
                        break;
                    }
                }
                Err(e) => {
                    read_err = Some(StreamError::Io(e.to_string()));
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
        let mut write_err: Option<StreamError> = None;
        loop {
            let item = tokio::select! {
                biased;
                _ = task.wait_cancelled() => {
                    write_err = Some(StreamError::Cancelled);
                    break;
                }
                res = rx.recv() => res,
            };
            let Some((buf, n)) = item else {
                break;
            };
            if task.cancelled() {
                write_err = Some(StreamError::Cancelled);
                break;
            }
            let write_res = tokio::select! {
                biased;
                _ = task.wait_cancelled() => {
                    write_err = Some(StreamError::Cancelled);
                    break;
                }
                res = dst.write_all(&buf[..n]) => res,
            };
            if let Err(e) = write_res {
                write_err = Some(StreamError::Io(e.to_string()));
                break;
            }
            let _ = pool_tx.try_send(buf);
            let n = n as u64;
            written += n;
            pending += n;
            let pct = match expected_len {
                Some(total) if total > 0 => ((written.min(total)) * 100 / total) as i64,
                _ => -1,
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
        drop(pool_tx);
        // 收尾:把未落账字节写入 state;取消/出错/长度不符时不伪装成功,也不 shutdown
        flush_progress(task, &mut pending, &mut last_flush);
        let len_ok = expected_len.is_none_or(|expected| written == expected);
        if write_err.is_none() && !task.cancelled() && len_ok {
            if let Err(e) = dst.shutdown().await {
                write_err = Some(StreamError::Io(e.to_string()));
            }
        }
        (write_err, written)
    };
    let (read_err, (write_err, written)) = tokio::join!(reader, writer);
    if let Some(e) = write_err {
        return Err(e);
    }
    if let Some(e) = read_err {
        return Err(e);
    }
    if let Some(expected) = expected_len {
        if written != expected {
            return Err(StreamError::Io(format!(
                "传输长度异常: 预期 {expected} 字节, 实际 {written} 字节"
            )));
        }
    }
    Ok(())
}

async fn stream_copy(
    sf: &Arc<russh_sftp::client::SftpSession>,
    src_path: &str,
    df: &Arc<russh_sftp::client::SftpSession>,
    part_path: &str,
    expected_len: Option<u64>,
    task: &Arc<Task>,
) -> Result<(), StreamError> {
    use russh_sftp::protocol::OpenFlags;
    let src = sf
        .open(src_path)
        .await
        .map_err(|e| StreamError::Io(e.to_string()))?;
    let dst = df
        .open_with_flags(part_path, OpenFlags::WRITE)
        .await
        .map_err(|e| StreamError::Io(e.to_string()))?;
    stream_pipe(src, dst, expected_len, task).await
}
