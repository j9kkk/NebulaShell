//! 原生入口信号判定与响应改写：可信入口 URL、主文档请求分类、凭据注入、AiLink 识别。

use super::*;
use tauri::http::{HeaderMap, HeaderValue, Response, StatusCode};
use tauri::Url;

/// 本地可信顶层入口：三端入口形态（`tauri://localhost[/index.html]`、
/// `http(s)://tauri.localhost[/index.html]`），仅入口路径。
pub fn is_trusted_entry_url(url: &Url) -> bool {
    if url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let origin_ok = match url.scheme() {
        "tauri" => host == "localhost",
        "http" | "https" => host == "tauri.localhost",
        _ => false,
    };
    origin_ok && matches!(url.path(), "" | "/" | "/index.html")
}

/// 判定一次 `tauri` 协议请求是不是「入口主文档导航请求」。
///
/// - 仅 `GET` 且路径是入口路径才算候选；
/// - 有 `Sec-Fetch-Dest`（Chromium/WebView2）时必须是 `document`；
/// - 没有 `Sec-Fetch-*`（WebKit 系）时要求 `Upgrade-Insecure-Requests` 存在 ——
///   这是 Fetch 规范的 forbidden header，页面 JS 伪造不了（fetch 即使伪造 Accept 也没有它）。
pub fn classify_entry_request(method: &str, path: &str, headers: &HeaderMap) -> EntryRequest {
    if !method.eq_ignore_ascii_case("GET") {
        return EntryRequest::NotEntry;
    }
    if !matches!(path, "" | "/" | "/index.html") {
        return EntryRequest::NotEntry;
    }
    if let Some(dest) = header_text(headers, "sec-fetch-dest") {
        return if dest.eq_ignore_ascii_case("document") {
            EntryRequest::Document
        } else {
            EntryRequest::NonDocument
        };
    }
    if headers.contains_key("upgrade-insecure-requests") {
        EntryRequest::Document
    } else {
        EntryRequest::NonDocument
    }
}

/// 有 `Sec-Fetch-Dest` 且不是 `document` ⇒ 子框架/子资源请求（Chromium/WebView2 语义）。
/// 这类请求即使落在入口路径上也不得交付凭据，原生侧直接拒绝。
pub fn is_subframe_request(headers: &HeaderMap) -> bool {
    header_text(headers, "sec-fetch-dest")
        .is_some_and(|dest| !dest.eq_ignore_ascii_case("document"))
}

/// 原生 `on_web_resource_request` 的完整策略（装配层直接调用）：
/// - 子资源（非入口路径）：原样放行；
/// - 入口路径的子框架/子资源请求：403，不注入；
/// - 入口主文档导航请求：交付该代凭据（注入 meta + 子框架封锁 CSP + no-store）；
///   没有可交付的代、响应不是 UTF-8 HTML、注入失败：一律 403 fail-closed。
pub fn apply_entry_response(
    lease: &DocumentLease,
    view: &ViewRef,
    method: &str,
    path: &str,
    headers: &HeaderMap,
    response: &mut Response<std::borrow::Cow<'static, [u8]>>,
) {
    match classify_entry_request(method, path, headers) {
        EntryRequest::NotEntry => {}
        EntryRequest::NonDocument => {
            if is_subframe_request(headers) {
                *response = forbidden_document();
            } else {
                response.headers_mut().insert(
                    "cache-control",
                    HeaderValue::from_static(ENTRY_DOCUMENT_CACHE_CONTROL),
                );
            }
        }
        EntryRequest::Document => {
            let html = match (
                is_html_response(response),
                std::str::from_utf8(response.body()),
            ) {
                (true, Ok(html)) => html.to_string(),
                _ => {
                    *response = forbidden_document();
                    return;
                }
            };
            match lease.deliver_document(view) {
                Delivery::Issued { nonce, .. } => match inject_page_nonce(&html, &nonce) {
                    Some(injected) => {
                        *response.body_mut() = std::borrow::Cow::Owned(injected.into_bytes());
                        let out = response.headers_mut();
                        out.insert(
                            "content-security-policy",
                            HeaderValue::from_static(FRAME_BLOCK_CSP),
                        );
                        out.insert(
                            "cache-control",
                            HeaderValue::from_static(ENTRY_DOCUMENT_CACHE_CONTROL),
                        );
                    }
                    None => *response = forbidden_document(),
                },
                Delivery::Refused(_) => *response = forbidden_document(),
            }
        }
    }
}

fn is_html_response(response: &Response<std::borrow::Cow<'static, [u8]>>) -> bool {
    response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|ct| ct.trim().to_ascii_lowercase().starts_with("text/html"))
}

fn forbidden_document() -> Response<std::borrow::Cow<'static, [u8]>> {
    let body = b"<!doctype html><meta charset=\"utf-8\"><title>403</title><body>document credential refused</body>".to_vec();
    let mut response = Response::new(std::borrow::Cow::Owned(body));
    *response.status_mut() = StatusCode::FORBIDDEN;
    let headers = response.headers_mut();
    headers.insert(
        "content-type",
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(
        "cache-control",
        HeaderValue::from_static(ENTRY_DOCUMENT_CACHE_CONTROL),
    );
    headers.insert(
        "content-security-policy",
        HeaderValue::from_static(FRAME_BLOCK_CSP),
    );
    response
}

fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(|text| text.trim().to_string())
}

/// 把凭据 meta 注入主文档 `<head>` 之后（保证先于任何脚本可读）。
/// 凭据只允许 `[A-Za-z0-9_-]`；没有 `<head>` 时不注入（调用方按 fail-closed 处理）。
pub fn inject_page_nonce(html: &str, nonce: &str) -> Option<String> {
    if nonce.is_empty()
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let lower = html.to_ascii_lowercase();
    let head_start = lower.find("<head")?;
    let head_end = head_start + lower[head_start..].find('>')? + 1;
    let meta = format!(
        "<meta name=\"{}\" content=\"{}\" />",
        PAGE_NONCE_META, nonce
    );
    let mut out = String::with_capacity(html.len() + meta.len() + 2);
    out.push_str(&html[..head_end]);
    out.push('\n');
    out.push_str(&meta);
    out.push_str(&html[head_end..]);
    Some(out)
}

/// AiLink 请求识别：只有 AI 连接池的 SSH 建连/断开需要文档租约，其它通道不等。
pub fn is_ai_link_request(channel: &str, payload: &serde_json::Value) -> bool {
    if !matches!(
        channel,
        "ssh:connect" | "ssh:connectQuick" | "ssh:disconnect"
    ) {
        return false;
    }
    if payload.get("kind").and_then(|v| v.as_str()) == Some("ailink") {
        return true;
    }
    payload
        .get("sessionId")
        .and_then(|v| v.as_str())
        .is_some_and(|session_id| session_id.starts_with("ailink-"))
}
