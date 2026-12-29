//! RDP TLS 证书 TOFU（Trust On First Use）：指纹计算、判定、摘要与用户确认。

use std::time::Duration;

use base64::engine::general_purpose::STANDARD_NO_PAD as B64_NOPAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::{oneshot, watch};
use x509_cert::der::{Decode as _, Encode as _};

use super::{emit_state, unix_millis, wait_cancelled, RdpService};

/// TOFU 证书确认等待上限：超时按「拒绝」处理。
const CERT_CONFIRM_TIMEOUT: Duration = Duration::from_secs(60);

/// RDP TOFU 存储键：`rdp:{host}:{port}`，与 SSH 的 `host:port` 同表不同前缀。
pub fn rdp_tofu_lookup_key(host: &str, port: u16) -> String {
    format!("rdp:{}:{}", host.trim(), port)
}

/// 计算 DER 的 SHA-256 指纹：`("SHA256:<base64-nopad>", "AA:BB:...")`。
pub fn compute_cert_sha256_fingerprints(der_bytes: &[u8]) -> (String, String) {
    let digest = Sha256::digest(der_bytes);
    let b64 = format!("SHA256:{}", B64_NOPAD.encode(digest));
    let hex = digest
        .iter()
        .map(|b| format!("{:02X}", b))
        .collect::<Vec<_>>()
        .join(":");
    (b64, hex)
}

/// TOFU 判定结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TofuVerdict {
    /// 与本地记录一致，直接放行。
    Match,
    /// 首次见到该主机证书，需用户确认后落盘。
    FirstSeen,
    /// 与本地记录不一致：可能是重装，也可能是中间人。
    Mismatch { stored: String, current: String },
}

/// 纯判定：给定本地记录与服务器出示的指纹，得出 TOFU 结论。
pub fn tofu_verdict(stored: Option<&str>, current: &str) -> TofuVerdict {
    match stored {
        None => TofuVerdict::FirstSeen,
        Some(known) if known == current => TofuVerdict::Match,
        Some(known) => TofuVerdict::Mismatch {
            stored: known.to_string(),
            current: current.to_string(),
        },
    }
}

/// 指纹变更错误串，末尾附可机读标记 `[NB-FP key|stored|current]`（与 SSH 前端解析器共用）。
pub fn fingerprint_mismatch_error(key: &str, stored: &str, current: &str) -> String {
    format!(
        "RDP 服务端 TLS 证书指纹与本地记录不一致（该服务器可能更换过证书）。若非本人操作，请警惕中间人风险。[NB-FP {}|{}|{}]",
        key, stored, current
    )
}

/// RDP 服务端 TLS 证书摘要（TOFU 卡片展示用）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RdpCertSummary {
    pub lookup_key: String,
    /// `SHA256:<base64-nopad>`
    pub fingerprint: String,
    /// `AA:BB:...`
    pub sha256_hex: String,
    pub subject: String,
    pub issuer: String,
    pub valid_from: String,
    pub valid_to: String,
}

/// 从服务端证书提取摘要与用于 CredSSP 绑定的服务器公钥。
pub fn extract_cert_summary_and_pubkey(
    cert: &x509_cert::Certificate,
    host: &str,
    port: u16,
) -> Result<(RdpCertSummary, Vec<u8>), String> {
    let der = cert
        .to_der()
        .map_err(|e| format!("编码服务端证书 DER 失败: {e}"))?;
    let (fingerprint, sha256_hex) = compute_cert_sha256_fingerprints(&der);
    let tbs = cert.tbs_certificate();
    let subject = tbs.subject().to_string();
    let issuer = tbs.issuer().to_string();
    let validity = tbs.validity();
    let pub_key = tbs
        .subject_public_key_info()
        .subject_public_key
        .as_bytes()
        .ok_or_else(|| "服务端证书公钥位串未对齐".to_string())?
        .to_vec();

    let summary = RdpCertSummary {
        lookup_key: rdp_tofu_lookup_key(host, port),
        fingerprint,
        sha256_hex,
        subject: if subject.trim().is_empty() {
            host.to_string()
        } else {
            subject
        },
        issuer: if issuer.trim().is_empty() {
            "Self-Signed".to_string()
        } else {
            issuer
        },
        valid_from: validity.not_before.to_string(),
        valid_to: validity.not_after.to_string(),
    };
    Ok((summary, pub_key))
}

impl RdpService {
    /// TOFU：匹配放行；首次见到的证书在 `prompt` 为 false 时直接信任并落盘
    /// （与 SSH 一致：未知主机自动信任，指纹变更才拦截），`prompt` 为 true 时等前端确认；
    /// 指纹变更一律拒绝并返回带 `[NB-FP]` 标记的错误。
    pub(crate) async fn verify_certificate<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        session_id: &str,
        summary: &RdpCertSummary,
        prompt: bool,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let stored = self.store.known_host_fingerprint(&summary.lookup_key);

        match tofu_verdict(stored.as_deref(), &summary.fingerprint) {
            TofuVerdict::Match => Ok(()),
            TofuVerdict::Mismatch { stored, current } => Err(fingerprint_mismatch_error(
                &summary.lookup_key,
                &stored,
                &current,
            )),
            TofuVerdict::FirstSeen => {
                if !prompt {
                    return self.commit_first_seen_cert(app, session_id, summary);
                }

                let request_id = format!("{session_id}:{}", unix_millis());
                let (tx, rx) = oneshot::channel();
                self.cert_waiters
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(request_id.clone(), tx);

                // 外层 select! 若因取消直接丢弃 handshake Future，Drop 守卫确保 cert_waiters 必清理。
                struct CertWaiterGuard<'a> {
                    waiters: &'a std::sync::Mutex<
                        std::collections::HashMap<String, oneshot::Sender<bool>>,
                    >,
                    request_id: String,
                }
                impl Drop for CertWaiterGuard<'_> {
                    fn drop(&mut self) {
                        self.waiters
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&self.request_id);
                    }
                }
                let _guard = CertWaiterGuard {
                    waiters: &self.cert_waiters,
                    request_id: request_id.clone(),
                };

                crate::events::emit_evt(
                    app,
                    "rdp:cert_confirm",
                    json!({
                        "requestId": request_id,
                        "sessionId": session_id,
                        "host": summary.lookup_key,
                        "fingerprint": summary.fingerprint,
                        "sha256Hex": summary.sha256_hex,
                        "subject": summary.subject,
                        "issuer": summary.issuer,
                        "validFrom": summary.valid_from,
                        "validTo": summary.valid_to,
                    }),
                );
                emit_state(
                    app,
                    json!({
                        "sessionId": session_id,
                        "state": "cert-confirm",
                        "requestId": request_id,
                        "fingerprint": summary.fingerprint,
                    }),
                );

                let mut cancel = cancel_rx;
                let accept = tokio::select! {
                    res = tokio::time::timeout(CERT_CONFIRM_TIMEOUT, rx) => {
                        matches!(res, Ok(Ok(true)))
                    }
                    _ = wait_cancelled(&mut cancel) => false,
                };
                drop(_guard);

                if !accept {
                    return Err("用户未信任该远程桌面证书，连接已取消".to_string());
                }
                // 用户确认返回后在 write_lock 内原子复核当前 knownHosts[key] 仍为空（或与本次一致），
                // 防止确认等待期间并发连接已写入不同指纹被覆盖。
                self.commit_first_seen_cert(app, session_id, summary)
            }
        }
    }

    fn commit_first_seen_cert<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        session_id: &str,
        summary: &RdpCertSummary,
    ) -> Result<(), String> {
        match self.store.record_known_host_if_unchanged(
            &summary.lookup_key,
            None,
            &summary.fingerprint,
        ) {
            crate::config::KnownHostRecord::Persisted => Ok(()),
            crate::config::KnownHostRecord::SavedInMemoryOnly(e) => {
                eprintln!(
                    "[rdp] 保存证书指纹失败（已在本进程中信任，写盘失败，将稍后重试） host={}: {}",
                    summary.lookup_key, e
                );
                let warning =
                    format!("保存 RDP 证书指纹失败（已在本进程中信任，写盘失败，将稍后重试）: {e}");
                emit_state(
                    app,
                    json!({
                        "sessionId": session_id,
                        "state": "cert-warning",
                        "host": summary.lookup_key,
                        "warning": warning,
                    }),
                );
                Ok(())
            }
            crate::config::KnownHostRecord::Conflict { current } => Err(
                fingerprint_mismatch_error(&summary.lookup_key, &current, &summary.fingerprint),
            ),
        }
    }

    /// 落盘 TOFU 记录（首次信任，CAS 语义：仅在原记录为空或已相同时写入，绝不覆盖并发写入的不同指纹）。
    /// 若写盘失败则保留进程内存信任、置脏待重试并返回 `Err`。
    pub fn record_certificate(&self, lookup_key: &str, fingerprint: &str) -> Result<(), String> {
        match self
            .store
            .record_known_host_if_unchanged(lookup_key, None, fingerprint)
        {
            crate::config::KnownHostRecord::Persisted => Ok(()),
            crate::config::KnownHostRecord::SavedInMemoryOnly(e) => {
                eprintln!(
                    "[rdp] 保存证书指纹失败（已在本进程中信任，写盘失败，将稍后重试） host={}: {}",
                    lookup_key, e
                );
                Err(format!(
                    "保存 RDP 证书指纹失败（已在本进程中信任，写盘失败，将稍后重试）: {e}"
                ))
            }
            crate::config::KnownHostRecord::Conflict { current } => Err(
                fingerprint_mismatch_error(lookup_key, &current, fingerprint),
            ),
        }
    }
}

// ───────────────────────────── 测试夹具辅助 ─────────────────────────────

/// 解析 DER 证书并返回 SHA-256 指纹（测试用）。
pub fn fingerprint_of_der(der: &[u8]) -> Option<String> {
    let cert = x509_cert::Certificate::from_der(der).ok()?;
    let der = cert.to_der().ok()?;
    Some(compute_cert_sha256_fingerprints(&der).0)
}

/// 从 DER 证书提取摘要（测试用）。
pub fn summary_of_der(der: &[u8], host: &str, port: u16) -> Option<RdpCertSummary> {
    let cert = x509_cert::Certificate::from_der(der).ok()?;
    extract_cert_summary_and_pubkey(&cert, host, port)
        .ok()
        .map(|(s, _)| s)
}
