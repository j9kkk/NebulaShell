// SSH 认证:密码(含键盘交互降级)与私钥两种方式。
// 拆出来只为让 `connect.rs` 守住「生产子文件 ≤ 600 行」的架构约束,逻辑不变。
use russh::client::Handle;
use serde_json::Value;
use std::sync::Arc;

use super::{SshHandler, SshService};

impl SshService {
    pub(super) async fn auth(
        handle: &mut Handle<SshHandler>,
        user: &str,
        host: &Value,
    ) -> Result<(), String> {
        let auth_type = host["authType"].as_str().unwrap_or("password");
        let password = host["password"].as_str().unwrap_or("");
        if auth_type == "key" {
            let pem = host["privateKey"].as_str().unwrap_or("");
            if pem.is_empty() {
                return Err("未配置私钥,请编辑主机补全".into());
            }
            let pem = if !pem.contains('\n') && pem.contains("\\n") {
                pem.replace("\\n", "\n")
            } else {
                pem.to_string()
            };
            let passphrase = host["passphrase"].as_str().filter(|s| !s.is_empty());
            let key = russh::keys::decode_secret_key(&pem, passphrase)
                .map_err(|e| format!("私钥解析失败: {}", e))?;
            let ok = handle
                .authenticate_publickey(user, Arc::new(key))
                .await
                .map_err(|e| e.to_string())?;
            if !ok {
                return Err("私钥认证失败".into());
            }
            Ok(())
        } else {
            if password.is_empty() {
                return Err("未配置密码,请编辑主机补全".into());
            }
            let ok = handle
                .authenticate_password(user, password)
                .await
                .map_err(|e| e.to_string())?;
            if !ok {
                // 退化到键盘交互(与 Electron 版 keyboard-interactive 自动应答一致)
                use russh::client::KeyboardInteractiveAuthResponse as Kir;
                const MAX_KI_ROUNDS: usize = 16;
                let mut r = handle
                    .authenticate_keyboard_interactive_start(user, None)
                    .await
                    .map_err(|e| e.to_string())?;
                let mut rounds = 0usize;
                loop {
                    match r {
                        Kir::InfoRequest { prompts, .. } => {
                            rounds += 1;
                            if rounds > MAX_KI_ROUNDS {
                                return Err("键盘交互认证超过最大轮次".into());
                            }
                            let answers = vec![password.to_string(); prompts.len()];
                            r = handle
                                .authenticate_keyboard_interactive_respond(answers)
                                .await
                                .map_err(|e| e.to_string())?;
                        }
                        Kir::Success => break,
                        Kir::Failure => {
                            return Err("All configured authentication methods failed".into())
                        }
                    }
                }
            }
            Ok(())
        }
    }
}
