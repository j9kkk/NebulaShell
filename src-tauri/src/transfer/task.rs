// 传输任务模型:Task / Counts / TaskState、状态跃迁(终态不可逆守卫)、
// 计数写入与快照构建。

use crate::events::EventSink;
use crate::session_meta::Endpoint;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

use super::TransferManager;

/// 执行循环提前停止的结构化原因:避免以魔术字符串退出再从其他状态猜测原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum StopReason {
    Cancelled,
    Interrupted(String),
    Truncated,
}

/// 任务收尾进入终态推导的统一结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum FinalOutcome {
    Completed,
    Cancelled,
    Truncated,
}

#[derive(Default)]
pub(super) struct Counts {
    pub(super) done: u64,
    pub(super) skipped: u64,
    pub(super) failed: u64,
    pub(super) cancelled: u64,
}

impl Counts {
    pub(super) fn to_json(&self) -> Value {
        json!({ "done": self.done, "skipped": self.skipped, "failed": self.failed, "cancelled": self.cancelled })
    }
}

pub(super) struct TaskState {
    pub(super) stage: &'static str,
    pub(super) bytes: u64,
    pub(super) total: u64,
    pub(super) files: Counts,
    pub(super) dirs: Counts,
    pub(super) current: String,
    pub(super) error: Option<String>,
    /// 触碰深度/条目数上限:未执行范围必须可见,不能悄悄成功
    pub(super) truncated: bool,
}

impl TaskState {
    pub(super) fn new() -> Self {
        TaskState {
            stage: "queued",
            bytes: 0,
            total: 0,
            files: Counts::default(),
            dirs: Counts::default(),
            current: String::new(),
            error: None,
            truncated: false,
        }
    }
}

pub struct Task {
    pub(super) id: String,
    pub(super) batch_id: String,
    pub(super) src: Endpoint,
    pub(super) dst: Endpoint,
    pub(super) src_dir: String,
    pub(super) dst_dir: String,
    pub(super) items: Vec<String>,
    /// "应用到同类冲突"记忆:files→skip/overwrite/rename;dirs→merge/skip/rename
    pub(super) rest_files: Mutex<Option<String>>,
    pub(super) rest_dirs: Mutex<Option<String>>,
    /// 一次只挂起一个冲突;决策经 oneshot 送达执行循环(从不跨 await 持锁)
    pub(super) conflict_slot: Mutex<Option<(String, tokio::sync::oneshot::Sender<Value>)>>,
    pub(super) conflict_seq: AtomicU64,
    pub(super) state: Mutex<TaskState>,
    pub(super) cancel: AtomicBool,
    cancel_tx: watch::Sender<bool>,
    /// 目标端本任务拥有的远端临时文件;发布/清理成功即移出
    pub(super) temps: Mutex<Vec<String>>,
    pub(super) emitter: EventSink,
}

impl Task {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        id: String,
        batch_id: String,
        src: Endpoint,
        dst: Endpoint,
        src_dir: String,
        dst_dir: String,
        items: Vec<String>,
        auto_rename: bool,
        emitter: EventSink,
    ) -> Self {
        let rest = if auto_rename {
            Some("rename".into())
        } else {
            None
        };
        let (cancel_tx, _) = watch::channel(false);
        Task {
            id,
            batch_id,
            src,
            dst,
            src_dir,
            dst_dir,
            items,
            rest_files: Mutex::new(rest.clone()),
            rest_dirs: Mutex::new(rest),
            conflict_slot: Mutex::new(None),
            conflict_seq: AtomicU64::new(0),
            state: Mutex::new(TaskState::new()),
            cancel: AtomicBool::new(false),
            cancel_tx,
            temps: Mutex::new(Vec::new()),
            emitter,
        }
    }

    pub(super) fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    pub(super) fn request_cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        let _ = self.cancel_tx.send(true);
    }

    pub(super) async fn wait_cancelled(&self) {
        let mut rx = self.cancel_tx.subscribe();
        if self.cancelled() || *rx.borrow_and_update() {
            return;
        }
        let _ = rx.wait_for(|&cancelled| cancelled).await;
    }

    pub(super) fn snapshot(&self) -> Value {
        let st = self.state.lock().unwrap();
        json!({
            "taskId": self.id,
            "batchId": self.batch_id,
            "src": { "sessionId": self.src.session_id, "label": self.src.label, "summary": self.src.summary },
            "dst": { "sessionId": self.dst.session_id, "label": self.dst.label, "summary": self.dst.summary },
            "srcDir": self.src_dir,
            "dstDir": self.dst_dir,
            "items": self.items,
            "stage": st.stage,
            "bytes": st.bytes,
            "total": st.total,
            "files": st.files.to_json(),
            "dirs": st.dirs.to_json(),
            "current": st.current,
            "error": st.error,
            "truncated": st.truncated,
        })
    }

    pub(super) fn stage(&self) -> String {
        self.state.lock().unwrap().stage.to_string()
    }

    pub(super) fn emit_task(&self) {
        (self.emitter)(
            "transfer:event",
            json!({ "kind": "task", "task": self.snapshot() }),
        );
    }

    /// 状态跃迁:已处于终态时拒绝任何后续改写(终态不可逆守卫);已进入 cancelling
    /// 后也不回退到非终态活跃阶段(waiting/transferring/queued)。
    pub(super) fn set_stage(&self, stage: &'static str) {
        {
            let mut st = self.state.lock().unwrap();
            if is_terminal_stage(st.stage) {
                return;
            }
            if st.stage == "cancelling" && stage != "cancelling" {
                return;
            }
            st.stage = stage;
        }
        self.emit_task();
    }

    /// 仅更新终态与错误文案(不发事件),供外层在任务注册表锁内与归档原子完成。
    pub(super) fn settle_state(&self, stage: &'static str, error: Option<String>) -> bool {
        let mut st = self.state.lock().unwrap();
        if is_terminal_stage(st.stage) {
            return false;
        }
        st.stage = stage;
        if let Some(e) = error {
            st.error = Some(e);
        }
        true
    }

    /// 落定终态并附错误文案;已终态则不再覆盖,返回是否真的发生了跃迁。
    #[cfg(test)]
    pub(super) fn settle(&self, stage: &'static str, error: Option<String>) -> bool {
        if !self.settle_state(stage, error) {
            return false;
        }
        self.emit_task();
        true
    }

    /// 追加或记录任务级错误文案,避免收尾清理覆盖先前的失败/中断原因。
    pub(super) fn append_error(&self, msg: String) {
        let mut st = self.state.lock().unwrap();
        match &mut st.error {
            Some(existing) if !existing.is_empty() => {
                existing.push_str("; ");
                existing.push_str(&msg);
            }
            slot => *slot = Some(msg),
        }
    }

    /// 按执行循环结束原因与计数推导终态(不发事件),供外层与归档原子完成。
    pub(super) fn settle_final_state(&self, outcome: FinalOutcome) -> bool {
        let mut st = self.state.lock().unwrap();
        if is_terminal_stage(st.stage) {
            return false;
        }
        st.stage = match outcome {
            FinalOutcome::Cancelled => "cancelled",
            FinalOutcome::Truncated => {
                st.truncated = true;
                if st.files.failed + st.dirs.failed > 0 {
                    "partial"
                } else {
                    "done-partial"
                }
            }
            FinalOutcome::Completed => {
                if st.files.failed + st.dirs.failed > 0 {
                    "partial"
                } else if st.truncated || st.files.skipped + st.dirs.skipped > 0 {
                    "done-partial"
                } else {
                    "done"
                }
            }
        };
        true
    }

    /// 按执行循环结束原因与计数统一推导并落定终态(done/done-partial/partial/cancelled)。
    #[cfg(test)]
    pub(super) fn settle_final(&self, outcome: FinalOutcome) {
        if self.settle_final_state(outcome) {
            self.emit_task();
        }
    }

    pub(super) fn is_terminal(&self) -> bool {
        is_terminal_stage(self.stage().as_str())
    }

    #[cfg(test)]
    pub(super) fn for_test(id: &str) -> Self {
        let endpoint = Endpoint {
            session_id: "test-session".into(),
            epoch: 1,
            label: "test-host".into(),
            summary: "tester@127.0.0.1:22".into(),
        };
        let (cancel_tx, _) = watch::channel(false);
        Task {
            id: id.to_string(),
            batch_id: "test-batch".into(),
            src: endpoint.clone(),
            dst: endpoint,
            src_dir: "/src".into(),
            dst_dir: "/dst".into(),
            items: Vec::new(),
            rest_files: Mutex::new(None),
            rest_dirs: Mutex::new(None),
            conflict_slot: Mutex::new(None),
            conflict_seq: AtomicU64::new(0),
            state: Mutex::new(TaskState::new()),
            cancel: AtomicBool::new(false),
            cancel_tx,
            temps: Mutex::new(Vec::new()),
            emitter: Arc::new(|_, _| {}),
        }
    }
}

pub(super) fn is_terminal_stage(stage: &str) -> bool {
    matches!(
        stage,
        "done" | "done-partial" | "partial" | "failed" | "cancelled" | "interrupted"
    )
}

impl TransferManager {
    pub(super) fn count_skip(&self, task: &Arc<Task>, file: bool, _why: &str) {
        {
            let mut st = task.state.lock().unwrap();
            if file {
                st.files.skipped += 1;
            } else {
                st.dirs.skipped += 1;
            }
        }
        task.emit_task();
    }

    pub(super) fn count_fail(&self, task: &Arc<Task>, file: bool, why: &str) {
        {
            let mut st = task.state.lock().unwrap();
            if file {
                st.files.failed += 1;
            } else {
                st.dirs.failed += 1;
            }
            st.error = Some(why.to_string());
        }
        task.emit_task();
    }

    pub(super) fn count_cancel(&self, task: &Arc<Task>, file: bool) {
        let mut st = task.state.lock().unwrap();
        if file {
            st.files.cancelled += 1;
        } else {
            st.dirs.cancelled += 1;
        }
    }
}
