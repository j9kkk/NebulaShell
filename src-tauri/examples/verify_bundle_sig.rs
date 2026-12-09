//! 构建期密码学验签器:发布流水线在 tauri-action 出包之后、上传之前跑一次,
//! 用「发布配置里的公钥」对真实 bundle 的 `.sig` 做与运行时完全一致的校验。
//!
//! ```bash
//! cargo run --manifest-path src-tauri/Cargo.toml --example verify_bundle_sig -- \
//!   <bundle_path> <sig_path> \
//!   --config src-tauri/tauri.release.conf.json \
//!   [--expected-version <X.Y.Z>]
//! ```
//!
//! 强约束(与 `tauri-plugin-updater 2.9` 的 `verify_signature` 逐行对齐):
//! 1. 公钥唯一事实源是 `--config` 指定文件的 `plugins.updater.pubkey` —— 空值直接
//!    非 0 退出,绝不回退去读 `~/.tauri/*.pub`;
//! 2. 两层解码:pubkey 与 `.sig` 全文都是「外层 base64 → UTF-8 文本」,再交给
//!    `PublicKey::decode` / `Signature::decode`;
//! 3. `verify(bytes, sig, true)`:第三参固定 `true`,运行时同样开启 legacy 兼容;
//! 4. 结构层:首行必须是 `untrusted comment:`、必须含 `trusted comment:`,
//!    并断言 trusted comment 里的 `file:` 等于 bundle 文件名、`version:` 等于期望版本
//!    (防止复用上一轮 `.sig` 或跨平台互换)。
//!
//! trusted comment 的字段分隔符是**真实 Tab(0x09)**,不是字面量 `\t`;
//! `tauri build` 产出的 `.sig` 固定三字段 `timestamp:<u64>\tfile:<basename>\tversion:<X.Y.Z>`。

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use base64::Engine;
use minisign_verify::{PublicKey, Signature};

#[derive(Debug)]
struct Args {
    bundle: PathBuf,
    sig: PathBuf,
    config: PathBuf,
    expected_version: Option<String>,
}

fn usage() -> String {
    "用法: verify_bundle_sig <bundle_path> <sig_path> --config <tauri.release.conf.json> \
     [--expected-version <X.Y.Z>]"
        .to_string()
}

fn parse_args(raw: Vec<String>) -> Result<Args, String> {
    let mut bundle: Option<PathBuf> = None;
    let mut sig: Option<PathBuf> = None;
    let mut config: Option<PathBuf> = None;
    let mut expected_version: Option<String> = None;
    let mut rest = raw.into_iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--config" => {
                config = Some(PathBuf::from(
                    rest.next()
                        .ok_or_else(|| "--config 缺少文件路径".to_string())?,
                ));
            }
            "--expected-version" => {
                let value = rest
                    .next()
                    .ok_or_else(|| "--expected-version 缺少版本号".to_string())?;
                expected_version = Some(normalize_version(&value)?);
            }
            "--help" | "-h" => return Err(usage()),
            other if other.starts_with('-') => {
                return Err(format!("未知参数 {other}\n{}", usage()));
            }
            other => {
                if bundle.is_none() {
                    bundle = Some(PathBuf::from(other));
                } else if sig.is_none() {
                    sig = Some(PathBuf::from(other));
                } else {
                    return Err(format!("多余的参数 {other}\n{}", usage()));
                }
            }
        }
    }
    Ok(Args {
        bundle: bundle.ok_or_else(|| format!("缺少 bundle 路径\n{}", usage()))?,
        sig: sig.ok_or_else(|| format!("缺少 sig 路径\n{}", usage()))?,
        config: config.ok_or_else(|| format!("缺少 --config\n{}", usage()))?,
        expected_version,
    })
}

/// 版本号统一成无 `v` 前缀的 `X.Y.Z`;`v0.12.3` 与 `0.12.3` 都接受。
fn normalize_version(value: &str) -> Result<String, String> {
    let trimmed = value.trim().trim_start_matches('v');
    if trimmed.is_empty() {
        return Err("版本号不能为空".to_string());
    }
    if !trimmed.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return Err(format!("版本号格式非法: {value}"));
    }
    Ok(trimmed.to_string())
}

/// 外层 base64 → UTF-8 文本(`tauri` 的 `.sig` 与 pubkey 都是这种两层编码)。
fn base64_to_text(encoded: &str) -> Result<String, String> {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|error| format!("base64 解码失败: {error}"))?;
    String::from_utf8(decoded).map_err(|error| format!("解码结果不是 UTF-8 文本: {error}"))
}

/// 从发布配置里取公钥(唯一事实源)。
fn read_pubkey(config_path: &Path) -> Result<String, String> {
    let raw = std::fs::read_to_string(config_path)
        .map_err(|error| format!("读取配置 {} 失败: {error}", config_path.display()))?;
    let config: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|error| format!("解析配置 {} 失败: {error}", config_path.display()))?;
    let pubkey = config["plugins"]["updater"]["pubkey"]
        .as_str()
        .map(str::trim)
        .unwrap_or("");
    if pubkey.is_empty() {
        return Err(format!(
            "{} 里 plugins.updater.pubkey 为空:没有可信公钥就无法验签(填发布公钥后再跑)",
            config_path.display()
        ));
    }
    Ok(pubkey.to_string())
}

/// trusted comment 的结构化视图(三字段:timestamp / file / version)。
#[derive(Debug, Clone, PartialEq, Eq)]
struct TrustedComment {
    timestamp: Option<u64>,
    file: Option<String>,
    version: Option<String>,
}

/// 解析解码后的 `.sig` 文本:
/// - 首行必须 `untrusted comment:` 开头;
/// - 必须含 `trusted comment:` 行;
/// - trusted comment 按真实 Tab(0x09)切分 `key:value`。
fn parse_trusted_comment(sig_text: &str) -> Result<TrustedComment, String> {
    let first = sig_text
        .lines()
        .next()
        .ok_or_else(|| "签名文件为空".to_string())?;
    if !first.starts_with("untrusted comment:") {
        return Err(format!("签名首行不是 untrusted comment: {first}"));
    }
    let comment = sig_text
        .lines()
        .find_map(|line| line.strip_prefix("trusted comment:"))
        .ok_or_else(|| "签名缺少 trusted comment 行".to_string())?
        .trim_start();
    let mut parsed = TrustedComment {
        timestamp: None,
        file: None,
        version: None,
    };
    for field in comment.split('\t').map(str::trim).filter(|f| !f.is_empty()) {
        let (key, value) = field
            .split_once(':')
            .ok_or_else(|| format!("trusted comment 字段格式非法: {field}"))?;
        match key {
            "timestamp" => {
                parsed.timestamp = Some(
                    value
                        .parse::<u64>()
                        .map_err(|_| format!("timestamp 不是整数: {value}"))?,
                );
            }
            "file" => parsed.file = Some(value.to_string()),
            "version" => parsed.version = Some(value.to_string()),
            // 其它字段(将来 bundler 追加)只忽略,不判死
            _ => {}
        }
    }
    Ok(parsed)
}

/// 断言 trusted comment 与「本次要发的文件 / 版本」严格绑定。
fn check_binding(
    comment: &TrustedComment,
    bundle: &Path,
    expected_version: Option<&str>,
) -> Result<(), String> {
    let basename = bundle
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .ok_or_else(|| format!("bundle 路径没有文件名: {}", bundle.display()))?;
    match comment.file.as_deref() {
        Some(file) if file == basename => {}
        Some(file) => {
            return Err(format!(
                "签名绑定的文件名是 {file},与实际 bundle {basename} 不一致(疑似复用了上一轮的 .sig)"
            ))
        }
        None => return Err("trusted comment 缺少 file 字段".to_string()),
    }
    if let Some(expected) = expected_version {
        match comment.version.as_deref() {
            Some(version) if version == expected => {}
            Some(version) => {
                return Err(format!(
                    "签名里的 version 是 {version},与期望版本 {expected} 不一致"
                ))
            }
            None => {
                return Err(format!(
                    "trusted comment 缺少 version 字段,无法断言期望版本 {expected}"
                ))
            }
        }
    }
    Ok(())
}

fn verify(args: &Args) -> Result<String, String> {
    let pubkey = read_pubkey(&args.config)?;
    let sig_raw = std::fs::read_to_string(&args.sig)
        .map_err(|error| format!("读取签名 {} 失败: {error}", args.sig.display()))?;
    let bundle = std::fs::read(&args.bundle)
        .map_err(|error| format!("读取 bundle {} 失败: {error}", args.bundle.display()))?;
    if bundle.is_empty() {
        return Err(format!("bundle {} 是空文件", args.bundle.display()));
    }

    // 与运行时完全一致的两层解码
    let pub_text = base64_to_text(&pubkey)?;
    let sig_text = base64_to_text(&sig_raw)?;

    // 结构层:先判文件名/版本绑定,再跑密码学校验(错误信息更具体)
    let comment = parse_trusted_comment(&sig_text)?;
    check_binding(&comment, &args.bundle, args.expected_version.as_deref())?;

    let public_key = PublicKey::decode(&pub_text).map_err(|error| {
        format!("公钥解析失败(plugins.updater.pubkey 不是有效的 minisign 公钥): {error}")
    })?;
    let signature =
        Signature::decode(&sig_text).map_err(|error| format!("签名解析失败: {error}"))?;
    public_key
        .verify(&bundle, &signature, true)
        .map_err(|error| format!("签名校验失败: {error}"))?;

    Ok(format!(
        "VERDICT=PASS file={} version={} bytes={}",
        args.bundle
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default(),
        comment.version.as_deref().unwrap_or("-"),
        bundle.len()
    ))
}

fn main() -> ExitCode {
    let args = match parse_args(std::env::args().skip(1).collect()) {
        Ok(args) => args,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    match verify(&args) {
        Ok(line) => {
            println!("{line}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("VERDICT=FAIL {message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 端到端夹具(只含公钥与签名,**不含任何私钥**;私钥在生成夹具后即销毁):
    /// `tauri signer sign --app-version 0.12.3` 对下面这 58 字节样例包的真实签名,
    /// trusted comment = `timestamp:1796828964\tfile:NebulaShell_0.12.3_amd64.AppImage\tversion:0.12.3`。
    /// 有了它,`cargo test --all-targets` 就能在无人值守下证明:
    /// 正常样例通过、同名原地篡改 1 字节失败、换错公钥失败 —— 而不是只测结构解析。
    const FIXTURE_BUNDLE: &[u8] = b"NebulaShell updater fixture\nversion 0.12.3\npayload-line-3\n";
    const FIXTURE_BUNDLE_NAME: &str = "NebulaShell_0.12.3_amd64.AppImage";
    const FIXTURE_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEU1NjczMUI3ODMwMjY2QkEKUldTNlpnS0R0ekZuNVpUSm5YQnJ1cUIrVTFpZHFyZlJGb2NqSHZCMWdFNlQ4WkN6SUVtcmVOakcK";
    const FIXTURE_SIG: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTNlpnS0R0ekZuNVpXbjM0V3lmc3V5THhuTFF1aDB5cW41ZXJwTDAzVmNjdi9weXpsbXZNRTFWOGE4aVZEbjRDUlVqY3F0cGUvODR4L3FlN25hTnRxNlZ4aUc2OUt0U3dNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2ODI4OTY0CWZpbGU6TmVidWxhU2hlbGxfMC4xMi4zX2FtZDY0LkFwcEltYWdlCXZlcnNpb246MC4xMi4zCmFlczdINWlZZi9UUHk2cXNMdUlBSmhNUlUzVHIyV09iOEpqVmI4NmdPeVJKY1pPQnpGaGdCQVo2WWVlVkhXOVUwY2Y5MkV3b1FLUVRlSHN6aHRaT0R3PT0K";
    /// 另一把**合法** minisign 公钥(不是签名者):证明校验走的是密码学,不是结构比对。
    const OTHER_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDE0MTdBQUFFNEFGMTlDN0EKUldSNm5QRktycW9YRkdOTG5mekMxTTNXdzI4T2dGQm94TXVRR2cvTG9LVkkrTm95SEJIb2NPSWwK";

    /// 一次性的临时目录夹具:bundle 用固定文件名(trusted comment 绑定的是 basename)、
    /// 发布配置里只放公钥、签名文件按 tauri 产物命名 `<bundle>.sig`。
    struct Fixture {
        dir: PathBuf,
        bundle: PathBuf,
        sig: PathBuf,
        config: PathBuf,
    }

    impl Fixture {
        fn new(tag: &str, pubkey: &str, bundle_bytes: &[u8], sig: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nebula-verify-sig-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let bundle = dir.join(FIXTURE_BUNDLE_NAME);
            std::fs::write(&bundle, bundle_bytes).unwrap();
            let sig_path = dir.join(format!("{FIXTURE_BUNDLE_NAME}.sig"));
            std::fs::write(&sig_path, sig).unwrap();
            let config = dir.join("tauri.release.conf.json");
            std::fs::write(
                &config,
                serde_json::json!({
                    "plugins": { "updater": { "pubkey": pubkey, "endpoints": [] } }
                })
                .to_string(),
            )
            .unwrap();
            Self {
                dir,
                bundle,
                sig: sig_path,
                config,
            }
        }

        fn args(&self) -> Args {
            Args {
                bundle: self.bundle.clone(),
                sig: self.sig.clone(),
                config: self.config.clone(),
                expected_version: Some("0.12.3".to_string()),
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn fixture_signature_is_a_real_three_field_minisign_signature() {
        let sig_text = base64_to_text(FIXTURE_SIG).unwrap();
        let comment = parse_trusted_comment(&sig_text).unwrap();
        assert_eq!(comment.file.as_deref(), Some(FIXTURE_BUNDLE_NAME));
        assert_eq!(comment.version.as_deref(), Some("0.12.3"));
        assert_eq!(comment.timestamp, Some(1796828964));
        // 公钥也必须能按运行时同一路径解码
        let pub_text = base64_to_text(FIXTURE_PUBKEY).unwrap();
        assert!(PublicKey::decode(&pub_text).is_ok());
        assert!(PublicKey::decode(&base64_to_text(OTHER_PUBKEY).unwrap()).is_ok());
    }

    #[test]
    fn verifies_a_real_signed_bundle_end_to_end() {
        let fixture = Fixture::new("pass", FIXTURE_PUBKEY, FIXTURE_BUNDLE, FIXTURE_SIG);
        let verdict = verify(&fixture.args()).expect("真实夹具必须验签通过");
        assert!(verdict.starts_with("VERDICT=PASS"), "{verdict}");
        assert!(verdict.contains("version=0.12.3"), "{verdict}");
        assert!(
            verdict.contains(&format!("bytes={}", FIXTURE_BUNDLE.len())),
            "{verdict}"
        );
        // 不传 --expected-version 时仍要验密码学 + 文件名绑定
        let mut args = fixture.args();
        args.expected_version = None;
        assert!(verify(&args).is_ok());
    }

    #[test]
    fn one_byte_tamper_in_place_fails_the_signature() {
        // 同名原地篡改 1 字节:file 绑定仍然成立,所以被挡下的只能是密码学校验
        let mut tampered = FIXTURE_BUNDLE.to_vec();
        tampered[10] ^= 0xFF;
        assert_ne!(tampered.as_slice(), FIXTURE_BUNDLE);
        let fixture = Fixture::new("tamper", FIXTURE_PUBKEY, &tampered, FIXTURE_SIG);
        let error = verify(&fixture.args()).expect_err("篡改 1 字节必须验签失败");
        assert!(
            error.contains("签名校验失败"),
            "必须命中密码学校验,实际: {error}"
        );
        assert!(
            !error.contains("文件名") && !error.contains("version"),
            "不能是靠结构层挡下的: {error}"
        );
    }

    #[test]
    fn wrong_public_key_fails_the_signature() {
        // 公钥合法但不是签名者:结构层全过,密码学必须失败
        let fixture = Fixture::new("wrongkey", OTHER_PUBKEY, FIXTURE_BUNDLE, FIXTURE_SIG);
        let error = verify(&fixture.args()).expect_err("换错公钥必须验签失败");
        assert!(
            error.contains("签名校验失败"),
            "必须命中密码学校验,实际: {error}"
        );
    }

    #[test]
    fn wrong_expected_version_is_rejected_before_crypto() {
        let fixture = Fixture::new("wrongver", FIXTURE_PUBKEY, FIXTURE_BUNDLE, FIXTURE_SIG);
        let mut args = fixture.args();
        args.expected_version = Some("0.12.2".to_string());
        let error = verify(&args).expect_err("版本不一致必须失败");
        assert!(error.contains("0.12.2"), "{error}");
    }

    /// 造一份「解码后」的 .sig 文本:真实签名段是占位 base64,这里只测结构层。
    fn sig_text(trusted: &str) -> String {
        format!(
            "untrusted comment: signature from tauri secret key\n\
             AAAA{}\n\
             trusted comment: {trusted}\n\
             AAAA{}\n",
            "A".repeat(64),
            "B".repeat(64)
        )
    }

    #[test]
    fn decodes_two_layer_base64() {
        let inner = "untrusted comment: k\ntrusted comment: timestamp:1\tfile:a\n";
        let encoded = base64::engine::general_purpose::STANDARD.encode(inner);
        assert_eq!(base64_to_text(&encoded).unwrap(), inner);
        assert!(base64_to_text("not base64!!").is_err());
    }

    #[test]
    fn parses_three_field_trusted_comment_with_real_tabs() {
        let text = sig_text(
            "timestamp:1796823612\tfile:NebulaShell_0.12.2_amd64.AppImage\tversion:0.12.2",
        );
        let comment = parse_trusted_comment(&text).unwrap();
        assert_eq!(comment.timestamp, Some(1796823612));
        assert_eq!(
            comment.file.as_deref(),
            Some("NebulaShell_0.12.2_amd64.AppImage")
        );
        assert_eq!(comment.version.as_deref(), Some("0.12.2"));
    }

    #[test]
    fn rejects_literal_backslash_t_separator() {
        // 字面量 \t 不是真实 Tab:整段会落进 timestamp 字段,解析必须失败
        let text = sig_text("timestamp:1\\tfile:a\\tversion:1.0.0");
        assert!(parse_trusted_comment(&text).is_err());
    }

    #[test]
    fn rejects_missing_or_wrong_structure() {
        let no_untrusted = "trusted comment: timestamp:1\tfile:a\nAAAA\n";
        assert!(parse_trusted_comment(no_untrusted).is_err());
        let no_trusted = "untrusted comment: x\nAAAA\n";
        assert!(parse_trusted_comment(no_trusted).is_err());
        let bad_timestamp = sig_text("timestamp:abc\tfile:a");
        assert!(parse_trusted_comment(&bad_timestamp).is_err());
    }

    #[test]
    fn binding_rejects_wrong_file_and_version() {
        let bundle = Path::new("/tmp/out/NebulaShell_0.12.3_amd64.AppImage");
        let ok = TrustedComment {
            timestamp: Some(1),
            file: Some("NebulaShell_0.12.3_amd64.AppImage".to_string()),
            version: Some("0.12.3".to_string()),
        };
        assert!(check_binding(&ok, bundle, Some("0.12.3")).is_ok());
        // 无 --expected-version 时不看版本
        assert!(check_binding(&ok, bundle, None).is_ok());

        // 跨平台互换 / 复用旧 .sig:文件名必须精确相等
        let wrong_file = TrustedComment {
            file: Some("NebulaShell_0.12.3_x64-setup.exe".to_string()),
            ..ok.clone()
        };
        assert!(check_binding(&wrong_file, bundle, None).is_err());

        let wrong_version = TrustedComment {
            version: Some("0.12.2".to_string()),
            ..ok.clone()
        };
        assert!(check_binding(&wrong_version, bundle, Some("0.12.3")).is_err());

        let missing_version = TrustedComment {
            version: None,
            ..ok.clone()
        };
        assert!(check_binding(&missing_version, bundle, Some("0.12.3")).is_err());

        let missing_file = TrustedComment { file: None, ..ok };
        assert!(check_binding(&missing_file, bundle, None).is_err());
    }

    #[test]
    fn binding_covers_the_four_release_assets() {
        // 发布流水线只上传这四类资产;trusted comment 的 file: 必须与其中每一个精确对上,
        // 且不能跨资产复用同一份 .sig(否则等于把 Windows 的签名发给 Linux 包)。
        let canonical = [
            "NebulaShell_0.12.3_aarch64.app.tar.gz",
            "NebulaShell_0.12.3_x64.app.tar.gz",
            "NebulaShell_0.12.3_x64-setup.exe",
            "NebulaShell_0.12.3_amd64.AppImage",
        ];
        for name in canonical {
            let comment = TrustedComment {
                timestamp: Some(1796823612),
                file: Some(name.to_string()),
                version: Some("0.12.3".to_string()),
            };
            let path = Path::new("/tmp/bundle").join(name);
            assert!(
                check_binding(&comment, &path, Some("0.12.3")).is_ok(),
                "{name} 应通过"
            );
            for other in canonical.iter().filter(|other| **other != name) {
                let reused = Path::new("/tmp/bundle").join(other);
                assert!(
                    check_binding(&comment, &reused, Some("0.12.3")).is_err(),
                    "{name} 的 .sig 复用到 {other} 必须失败"
                );
            }
        }
    }

    #[test]
    fn version_normalization_strips_v_prefix() {
        assert_eq!(normalize_version("v0.12.3").unwrap(), "0.12.3");
        assert_eq!(normalize_version(" 0.12.3 ").unwrap(), "0.12.3");
        assert!(normalize_version("").is_err());
        assert!(normalize_version("0.12.3-rc1").is_err());
    }

    #[test]
    fn args_require_config_and_two_paths() {
        let err = parse_args(vec!["a".into(), "b".into()]).unwrap_err();
        assert!(err.contains("--config"), "{err}");
        let args = parse_args(vec![
            "a".into(),
            "b".into(),
            "--config".into(),
            "c.json".into(),
            "--expected-version".into(),
            "v0.12.3".into(),
        ])
        .unwrap();
        assert_eq!(args.bundle, PathBuf::from("a"));
        assert_eq!(args.sig, PathBuf::from("b"));
        assert_eq!(args.config, PathBuf::from("c.json"));
        assert_eq!(args.expected_version.as_deref(), Some("0.12.3"));
    }

    #[test]
    fn empty_pubkey_in_config_is_a_hard_error() {
        let dir = std::env::temp_dir().join(format!(
            "nebula-verify-sig-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tauri.release.conf.json");
        std::fs::write(
            &path,
            r#"{"plugins":{"updater":{"pubkey":"  ","endpoints":[]}}}"#,
        )
        .unwrap();
        let err = read_pubkey(&path).unwrap_err();
        assert!(err.contains("pubkey 为空"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
