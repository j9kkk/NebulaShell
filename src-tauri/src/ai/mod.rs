//! AI 助手模块门面：OpenAI 兼容 / Anthropic 双协议流式客户端（SSE）+ 模型列表发现。
//!
//! 职责拆分：
//! - `config`：空闲超时钳制、请求配置与密钥归属解析、共享 HTTP 客户端与错误截断；
//! - `models`：多协议 `/models` 拉取与条目字段归一；
//! - `usage`：双协议 token 用量、缓存统计、结束原因归一与 `ai:done` 载荷构造；
//! - `deltas`：双协议 SSE 单帧事件解析与增量广播；
//! - `stream`：`ChatStreamRequest`、可取消等待与 SSE 流式会话主流程。
mod config;
mod deltas;
mod models;
mod stream;
mod usage;

#[allow(unused_imports)]
pub use config::{
    clamp_timeout_secs, resolve_request_config, same_endpoint, timeout_duration, AiRequestConfig,
    AI_TIMEOUT_DEFAULT_SECS, AI_TIMEOUT_MAX_SECS, AI_TIMEOUT_MIN_SECS,
};
#[allow(unused_imports)]
pub use models::{list_models, parse_model_entries};
#[allow(unused_imports)]
pub use stream::{
    chat_stream_request, chat_stream_with_tools, ChatStreamRequest, TOOLS_UNSUPPORTED,
};

#[cfg(test)]
pub use stream::chat_stream;
#[cfg(test)]
use {
    config::error_excerpt,
    serde_json::{json, Value},
    std::sync::atomic::{AtomicBool, Ordering},
    std::time::{Duration, Instant},
    stream::{wait_cancellable, wait_cancellable_token},
    usage::{collect_usage, done_payload, Usage},
};

#[cfg(test)]
#[path = "../ai_test.rs"]
mod ai_test;
