//! AI 请求配置、空闲超时边界、端点/密钥绑定解析与进程级共享 HTTP 客户端。
use serde_json::Value;
use std::time::Duration;

/// 空闲超时的三档边界(秒)。语义不变:每个等待阶段单独计时,不是整请求上限 ——
/// 持续吐字的请求可以跑任意久。用户可配,存于 settings.ai.requestTimeoutSec。
pub const AI_TIMEOUT_DEFAULT_SECS: i64 = 180;
pub const AI_TIMEOUT_MIN_SECS: i64 = 30;
pub const AI_TIMEOUT_MAX_SECS: i64 = 900;

/// 把配置里的秒数收敛到合法区间:缺键 / null / 非正数回落默认值。
/// 配置写入端(save_settings)与读取端(commands)都会走它,手改配置文件也逃不掉。
pub fn clamp_timeout_secs(secs: Option<i64>) -> i64 {
    secs.filter(|v| *v > 0)
        .unwrap_or(AI_TIMEOUT_DEFAULT_SECS)
        .clamp(AI_TIMEOUT_MIN_SECS, AI_TIMEOUT_MAX_SECS)
}

pub fn timeout_duration(secs: Option<i64>) -> Duration {
    Duration::from_secs(clamp_timeout_secs(secs) as u64)
}

/// commands.rs 对 models/chat 共用此解析器:空草稿字段不偷偷回退,旧密钥只属于
/// 已保存的协议 + 完整 Base URL(忽略空白和尾部斜杠,不忽略路径/查询/大小写)。
pub struct AiRequestConfig {
    pub protocol: String,
    pub base_url: String,
    pub model: String,
    pub api_key: String,
    pub max_tokens: Option<i64>,
    pub reasoning_params: Option<Value>,
    /// 空闲超时(多久收不到任何字节就判定失败)。只读已保存配置,不读草稿 override ——
    /// 设置页是草稿,保存后才生效,与前端「对话只读已保存配置」的不变量一致。
    pub idle_timeout: Duration,
}

pub fn same_endpoint(a: &Value, b: &Value) -> bool {
    let protocol = |v: &Value| {
        v["protocol"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("openai")
            .to_string()
    };
    let base = |v: &Value| {
        v["baseUrl"]
            .as_str()
            .unwrap_or("")
            .trim()
            .trim_end_matches('/')
            .to_string()
    };
    protocol(a) == protocol(b) && !base(a).is_empty() && base(a) == base(b)
}

pub fn resolve_request_config(
    saved: &Value,
    override_ai: Option<&Value>,
    saved_key: &str,
) -> AiRequestConfig {
    let mut requested = saved.clone();
    if let Some(ov) = override_ai.filter(|v| v.is_object()) {
        for field in ["protocol", "baseUrl", "model"] {
            if let Some(value) = ov.get(field).filter(|v| v.is_string()) {
                requested[field] = value.clone();
            }
        }
    }
    let ov = override_ai.unwrap_or(&Value::Null);
    let explicit_key = ov["apiKey"].as_str().unwrap_or("").trim();
    let clear = ov["clearApiKey"].as_bool().unwrap_or(false);
    let allow_saved = ov["useSavedApiKey"].as_bool().unwrap_or(true);
    let api_key = if clear {
        String::new()
    } else if !explicit_key.is_empty() {
        explicit_key.to_string()
    } else if allow_saved && same_endpoint(saved, &requested) {
        saved_key.to_string()
    } else {
        String::new()
    };
    let max_tokens = ov
        .get("maxTokens")
        .or_else(|| ov.get("max_tokens"))
        .and_then(|v| v.as_i64());
    let reasoning_params = ov
        .get("reasoningParams")
        .or_else(|| ov.get("reasoning_params"))
        .filter(|v| v.is_object())
        .cloned();
    AiRequestConfig {
        protocol: requested["protocol"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("openai")
            .to_string(),
        base_url: requested["baseUrl"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_string(),
        model: requested["model"].as_str().unwrap_or("").trim().to_string(),
        api_key,
        max_tokens,
        reasoning_params,
        idle_timeout: timeout_duration(saved["requestTimeoutSec"].as_i64()),
    }
}

pub(super) fn error_excerpt(text: &str, limit: usize) -> String {
    // HTTP/API 错误可能有汉字,按 byte 切片会在 UTF-8 中间 panic。
    text.chars().take(limit).collect()
}

/// 进程级共享客户端：不跨重定向发送认证头（x-api-key 不享受 Bearer 的跨域剥离规则），
/// 避免每轮模型列表/对话请求重建 TLS 会话与根证书池。
pub(super) fn http_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| format!("初始化 AI HTTP 客户端失败: {e}"))
        })
        .clone()
}
