use super::*;

#[test]
fn proxy_priority_is_explicit_then_env_then_system() {
    let env = |key: &str| match key {
        "HTTPS_PROXY" => Some("  http://127.0.0.1:7890 ".to_string()),
        "http_proxy" => Some("http://127.0.0.1:1080".to_string()),
        "ALL_PROXY" => Some("socks5://127.0.0.1:1081".to_string()),
        _ => None,
    };
    let system = || Some("10.0.0.9:3128".to_string());

    // 显式入参优先,且规范化掉首尾空白
    let explicit = pick_proxy_choice(Some(" 10.0.0.1:3128 "), "github.com", env, system)
        .unwrap()
        .unwrap();
    assert_eq!(explicit.source, ProxySource::Explicit);
    assert_eq!(explicit.url, "http://10.0.0.1:3128/");

    // 显式入参非法必须报错,不能静默回退到环境变量/系统代理
    let invalid = pick_proxy_choice(Some("http://"), "github.com", env, system);
    assert_eq!(invalid, Err("代理地址无效:http://".to_string()));
    // 显式传入 socks*(reqwest 未启 socks feature,运行期必败) → 明确不支持错误
    let socks = pick_proxy_choice(Some("socks5://127.0.0.1:1080"), "github.com", env, system);
    assert_eq!(
        socks,
        Err("不支持的代理协议（仅支持 http/https）:socks5://127.0.0.1:1080".to_string())
    );

    // 空白显式入参回退环境变量:HTTPS_PROXY 优先于 HTTP_PROXY / ALL_PROXY
    let from_env = pick_proxy_choice(Some("   "), "github.com", env, system)
        .unwrap()
        .unwrap();
    assert_eq!(from_env.source, ProxySource::Env);
    assert_eq!(from_env.url, "http://127.0.0.1:7890/");

    // 小写 http_proxy 与 ALL_PROXY 依次兜底
    let lower = |key: &str| match key {
        "http_proxy" => Some("http://127.0.0.1:1080".to_string()),
        "ALL_PROXY" => Some("socks5://127.0.0.1:1081".to_string()),
        _ => None,
    };
    assert_eq!(
        pick_proxy_choice(None, "github.com", lower, system)
            .unwrap()
            .unwrap()
            .url,
        "http://127.0.0.1:1080/"
    );
    let all_only = |key: &str| (key == "all_proxy").then(|| "127.0.0.1:1081".to_string());
    let all = pick_proxy_choice(None, "github.com", all_only, system)
        .unwrap()
        .unwrap();
    assert_eq!(all.source, ProxySource::Env);
    assert_eq!(all.url, "http://127.0.0.1:1081/");

    // 没有任何环境变量时回退 OS 系统代理
    let from_system = pick_proxy_choice(None, "github.com", |_| None, system)
        .unwrap()
        .unwrap();
    assert_eq!(from_system.source, ProxySource::System);
    assert_eq!(from_system.url, "http://10.0.0.9:3128/");
    assert_eq!(
        pick_proxy_choice(None, "github.com", |_| None, || None).unwrap(),
        None
    );

    // 环境变量值非法时跳过,继续看系统代理
    let bad_env = |key: &str| (key == "HTTPS_PROXY").then(|| "http://".to_string());
    let fallback = pick_proxy_choice(None, "github.com", bad_env, system)
        .unwrap()
        .unwrap();
    assert_eq!(fallback.source, ProxySource::System);
}

#[test]
fn no_proxy_bypasses_environment_proxy() {
    let env = |key: &str| match key {
        "HTTPS_PROXY" => Some("http://127.0.0.1:7890".to_string()),
        "NO_PROXY" => Some("localhost, .internal.example.com,*.github.com".to_string()),
        _ => None,
    };
    // 命中 *.github.com → 不走环境代理(这里系统代理也未配置 → 直连)
    assert_eq!(
        pick_proxy_choice(None, "github.com", env, || None).unwrap(),
        None
    );
    assert_eq!(
        pick_proxy_choice(None, "api.github.com", env, || None).unwrap(),
        None
    );
    // 未命中的目标主机仍走环境代理
    assert_eq!(
        pick_proxy_choice(None, "example.org", env, || None)
            .unwrap()
            .unwrap()
            .url,
        "http://127.0.0.1:7890/"
    );
    // 命中 NO_PROXY 时直接直连,即使 OS 系统代理开着也不得回退挂上
    let system =
        pick_proxy_choice(None, "github.com", env, || Some("10.0.0.2:8080".into())).unwrap();
    assert_eq!(system, None, "NO_PROXY 命中 = 用户明确要求直连");
    // 未命中 NO_PROXY 且没有环境代理 → 才回退 OS 系统代理
    let outside: &dyn Fn(&str) -> Option<String> =
        &|key| (key == "NO_PROXY").then(|| "*.internal.example.com".to_string());
    let fallback = pick_proxy_choice(None, "github.com", outside, || Some("10.0.0.2:8080".into()))
        .unwrap()
        .unwrap();
    assert_eq!(fallback.source, ProxySource::System);
    // 小写 no_proxy 与 `*` 全绕过
    let all_bypass = |key: &str| match key {
        "HTTPS_PROXY" => Some("http://127.0.0.1:7890".to_string()),
        "no_proxy" => Some("*".to_string()),
        _ => None,
    };
    assert_eq!(
        pick_proxy_choice(None, "github.com", all_bypass, || None).unwrap(),
        None
    );
    assert!(bypass_matches("intranet", "<local>", &[',']));
    assert!(!bypass_matches("github.com", "<local>", &[',']));
}

#[test]
fn windows_registry_proxy_server_formats() {
    // 裸 host:port → http://host:port
    assert_eq!(
        windows_system_proxy(true, "127.0.0.1:7890", "", "github.com").as_deref(),
        Some("http://127.0.0.1:7890/")
    );
    // 分协议:https 优先于 http / socks
    assert_eq!(
        windows_system_proxy(
            true,
            "https=10.0.0.1:8443;http=10.0.0.1:8080;socks=10.0.0.1:1080",
            "",
            "github.com",
        )
        .as_deref(),
        Some("http://10.0.0.1:8443/")
    );
    // 没有 https 条目时取 http
    assert_eq!(
        windows_system_proxy(
            true,
            "http=10.0.0.1:8080;socks=10.0.0.1:1080",
            "",
            "github.com",
        )
        .as_deref(),
        Some("http://10.0.0.1:8080/")
    );
    // 只有 socks 条目 → reqwest 未启 socks feature,跳过(返回 None 直连,绝不产出必炸的 socks5://)
    assert_eq!(
        windows_system_proxy(true, "socks=10.0.0.1:1080", "", "github.com"),
        None
    );
    assert_eq!(
        parse_windows_proxy_server("socks5=10.0.0.1:1080;socks4=10.0.0.1:1081"),
        None
    );
    // http 与 socks 并存时取 http, socks 条目不参与
    assert_eq!(
        windows_system_proxy(
            true,
            "http=10.0.0.1:8080;socks=10.0.0.1:1080",
            "",
            "github.com"
        )
        .as_deref(),
        Some("http://10.0.0.1:8080/")
    );
    // socks 条目里即使内嵌 socks scheme 也不会透传
    assert_eq!(
        parse_windows_proxy_server("https=socks5://10.0.0.1:1080"),
        None
    );
    // 空白 / 只有空条目 → None
    assert_eq!(windows_system_proxy(true, "  ", "", "github.com"), None);
    assert_eq!(
        windows_system_proxy(true, "https=;http=", "", "github.com"),
        None
    );
    // 大小写协议名与多余空白都认
    assert_eq!(
        parse_windows_proxy_server(" HTTPS = 10.0.0.1:8443 ; HTTP=10.0.0.1:8080 ").as_deref(),
        Some("http://10.0.0.1:8443/")
    );
}

#[test]
fn windows_registry_proxy_enable_and_override() {
    // ProxyEnable=0:系统代理未启用,即使有 ProxyServer 也直连
    assert_eq!(
        windows_system_proxy(false, "127.0.0.1:7890", "", "github.com"),
        None
    );
    let overrides = "*.github.com;localhost;<local>;10.0.0.1:443";
    // 命中绕过规则 → 直连
    assert_eq!(
        windows_system_proxy(true, "127.0.0.1:7890", overrides, "github.com"),
        None
    );
    assert_eq!(
        windows_system_proxy(
            true,
            "127.0.0.1:7890",
            overrides,
            "objects.githubusercontent.com"
        ),
        Some("http://127.0.0.1:7890/".to_string()),
        "通配符只匹配对应域及其子域"
    );
    assert_eq!(
        windows_system_proxy(true, "127.0.0.1:7890", overrides, "localhost"),
        None
    );
    assert_eq!(
        windows_system_proxy(true, "127.0.0.1:7890", overrides, "printer"),
        None,
        "<local> 匹配无点号的本地主机名"
    );
    assert_eq!(
        windows_system_proxy(true, "127.0.0.1:7890", "github.com:443", "github.com"),
        None,
        "带端口的绕过条目按主机匹配"
    );
    assert_eq!(
        windows_system_proxy(true, "127.0.0.1:7890", "example.com", "github.com"),
        Some("http://127.0.0.1:7890/".to_string()),
        "未命中绕过规则时走系统代理"
    );
}

#[test]
fn macos_scutil_proxy_priority() {
    let scutil = |https: bool, http: bool, socks: bool| {
        format!(
                "<dictionary> {{\n  ExceptionsList : <array> {{\n    0 : *.local\n  }}\n  HTTPEnable : {}\n  HTTPPort : 8080\n  HTTPProxy : 10.0.0.1\n  HTTPSEnable : {}\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n  SOCKSEnable : {}\n  SOCKSPort : 1080\n  SOCKSProxy : 127.0.0.1\n}}\n",
                u8::from(http),
                u8::from(https),
                u8::from(socks),
            )
    };
    assert_eq!(
        parse_scutil_proxy(&scutil(true, true, false), "github.com").as_deref(),
        Some("http://127.0.0.1:7890/"),
        "HTTPS 优先"
    );
    assert_eq!(
        parse_scutil_proxy(&scutil(false, true, false), "github.com").as_deref(),
        Some("http://10.0.0.1:8080/"),
        "HTTPS 关闭时用 HTTP"
    );
    // SOCKS 条目跳过(reqwest 未启 socks feature,不能传出 socks5://)
    assert_eq!(
        parse_scutil_proxy(&scutil(false, false, true), "github.com"),
        None
    );
    assert_eq!(
        parse_scutil_proxy(&scutil(false, false, false), "github.com"),
        None
    );
    assert_eq!(parse_scutil_proxy("", "github.com"), None);

    // IPv6 代理地址必须补方括号才能拼出合法 URL
    let ipv6 = "HTTPEnable : 1\nHTTPProxy : ::1\nHTTPPort : 8080\nHTTPSEnable : 0\n";
    assert_eq!(
        parse_scutil_proxy(ipv6, "github.com").as_deref(),
        Some("http://[::1]:8080/")
    );
    let ipv6_https = "HTTPSEnable : 1\nHTTPSProxy : 2001:db8::1\nHTTPSPort : 7890\n";
    assert_eq!(
        parse_scutil_proxy(ipv6_https, "github.com").as_deref(),
        Some("http://[2001:db8::1]:7890/")
    );
    // 已带方括号的不重复包
    let bracketed = "HTTPSEnable : 1\nHTTPSProxy : [::1]\nHTTPSPort : 7890\n";
    assert_eq!(
        parse_scutil_proxy(bracketed, "github.com").as_deref(),
        Some("http://[::1]:7890/")
    );
}

#[test]
fn macos_scutil_exceptions_list_bypasses_system_proxy() {
    let output = "HTTPEnable : 1\nHTTPProxy : 10.0.0.1\nHTTPPort : 8080\n\
            HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\n\
            ExceptionsList : <array> {\n    0 : *.local\n    1 : *.github.com\n    2 : 169.254/16\n  }\n";
    assert_eq!(
        parse_scutil_proxy(output, "github.com"),
        None,
        "命中 ExceptionsList 通配域 → 直连"
    );
    assert_eq!(
        parse_scutil_proxy(output, "api.github.com"),
        None,
        "子域命中 *.github.com → 直连"
    );
    assert_eq!(
        parse_scutil_proxy(output, "169.254.1.5"),
        None,
        "IPv4 CIDR 例外命中 → 直连"
    );
    assert_eq!(
        parse_scutil_proxy(output, "example.org").as_deref(),
        Some("http://127.0.0.1:7890/"),
        "未命中例外列表 → 走系统 HTTPS 代理"
    );
    // 空数组/无 ExceptionsList 不影响代理选取
    let no_list = "HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\n";
    assert_eq!(
        parse_scutil_proxy(no_list, "github.com").as_deref(),
        Some("http://127.0.0.1:7890/")
    );
}

#[test]
fn run_command_stdout_with_timeout_handles_success_failure_and_hang() {
    use std::process::Command;
    use std::time::{Duration, Instant};

    // 1) 正常快速返回 stdout
    #[cfg(unix)]
    let mut ok_cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", "printf 'HTTPSEnable : 1\\n'"]);
        c
    };
    #[cfg(windows)]
    let mut ok_cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "echo HTTPSEnable : 1"]);
        c
    };
    let out = run_command_stdout_with_timeout(&mut ok_cmd, Duration::from_secs(2))
        .expect("快速命令应返回 stdout");
    assert!(out.contains("HTTPSEnable : 1"), "got {out:?}");

    // 2) 非零退出码降级返回 None
    #[cfg(unix)]
    let mut fail_cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", "exit 7"]);
        c
    };
    #[cfg(windows)]
    let mut fail_cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "exit /B 7"]);
        c
    };
    assert_eq!(
        run_command_stdout_with_timeout(&mut fail_cmd, Duration::from_secs(2)),
        None
    );

    // 3) 挂起子进程必须在超时后被强杀回收并降级返回 None
    #[cfg(unix)]
    let mut hang_cmd = {
        let mut c = Command::new("sleep");
        c.arg("10");
        c
    };
    #[cfg(windows)]
    let mut hang_cmd = {
        let mut c = Command::new("powershell");
        c.args(["-NoProfile", "-Command", "Start-Sleep -Seconds 10"]);
        c
    };
    let started = Instant::now();
    assert_eq!(
        run_command_stdout_with_timeout(&mut hang_cmd, Duration::from_millis(80)),
        None
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "挂起探测进程必须在超时后迅速返回，实际耗时 {:?}",
        started.elapsed()
    );

    // 4) 父进程成功退出但孙进程继承了 stdout 管道：stdout 读完同样受同一 deadline 约束，不得绕过超时
    #[cfg(unix)]
    {
        let mut inherited_pipe_cmd = Command::new("sh");
        inherited_pipe_cmd.args(["-c", "printf 'HTTPSEnable : 1\\n'; sleep 2 &"]);
        let t0 = Instant::now();
        assert_eq!(
            run_command_stdout_with_timeout(&mut inherited_pipe_cmd, Duration::from_millis(80)),
            None
        );
        assert!(
            t0.elapsed() < Duration::from_millis(600),
            "继承 stdout 的后代进程不得拖长超时，实际耗时 {:?}",
            t0.elapsed()
        );
    }
}

#[test]
fn socks_proxies_are_skipped_or_rejected_and_never_reach_reqwest() {
    // 显式 socks → 明确不支持错误
    let explicit = pick_proxy_choice(
        Some("socks5://127.0.0.1:1080"),
        "github.com",
        |_| None,
        || None,
    );
    assert!(explicit
        .unwrap_err()
        .contains("不支持的代理协议（仅支持 http/https）"));
    for raw in ["socks4://127.0.0.1:1080", "socks5h://127.0.0.1:1080"] {
        assert_eq!(
            normalize_proxy_url(raw),
            None,
            "socks scheme 不得规范化成可透传 URL: {raw}"
        );
    }
    // 环境变量只有 socks:ALL_PROXY=socks5 被跳过,无其它来源 → 直连
    let socks_only =
        |key: &str| (key == "ALL_PROXY").then(|| "socks5://127.0.0.1:1080".to_string());
    assert_eq!(
        pick_proxy_choice(None, "github.com", socks_only, || None).unwrap(),
        None
    );
    // HTTPS_PROXY=socks5 被跳过,降级到 HTTP_PROXY=http
    let mixed = |key: &str| match key {
        "HTTPS_PROXY" => Some("socks5://127.0.0.1:1080".to_string()),
        "HTTP_PROXY" => Some("http://127.0.0.1:7890".to_string()),
        _ => None,
    };
    let picked = pick_proxy_choice(None, "github.com", mixed, || None)
        .unwrap()
        .unwrap();
    assert_eq!(picked.url, "http://127.0.0.1:7890/");
    // 系统代理若回传 socks(异常实现)也会被拒绝,不会透传
    let weird_system = pick_proxy_choice(
        None,
        "github.com",
        |_| None,
        || Some("socks5://127.0.0.1:1080".into()),
    );
    assert_eq!(weird_system.unwrap(), None);
}

#[test]
fn reqwest_without_socks_feature_rejects_socks_proxy_at_runtime() {
    // 回归依据:当前 reqwest 未启 socks feature,把 socks5:// 交给 builder.proxy
    // 会在运行期直接失败(unsupported scheme socks5),所以上面必须在上游拒绝。
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let error = runtime.block_on(async {
        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all("socks5://127.0.0.1:1").unwrap())
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        client
            .get("http://127.0.0.1:1/latest.json")
            .send()
            .await
            .unwrap_err()
    });
    let mut chain = format!("{error}");
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        chain.push_str("\n  caused by: ");
        chain.push_str(&cause.to_string());
        source = cause.source();
    }
    assert!(
        chain.contains("unsupported scheme") || chain.contains("socks"),
        "reqwest 当前配置无法使用 socks5 代理: {chain}"
    );
}

#[test]
fn pending_proxy_lives_and_dies_with_the_pending_update() {
    let choice = ProxyChoice {
        url: "http://127.0.0.1:7890/".to_string(),
        source: ProxySource::Env,
    };
    // 取走更新时一并取出并清空代理记录
    let mut pending = Some("update");
    let mut proxy = Some(choice.clone());
    let (taken, taken_proxy) = take_pending_slot(&mut pending, &mut proxy).unwrap();
    assert_eq!(taken, "update");
    assert_eq!(taken_proxy, Some(choice.clone()));
    assert!(pending.is_none() && proxy.is_none());

    // 没有待安装更新时也清掉残留记录,不把旧代理带到下一次失败日志
    let mut pending: Option<&str> = None;
    let mut proxy = Some(choice.clone());
    assert!(take_pending_slot(&mut pending, &mut proxy).is_none());
    assert!(proxy.is_none());

    // up-to-date 结算清空代理缓存
    let updater = UpdaterState::default();
    updater.with(|inner| inner.pending_proxy = Some(choice));
    updater.settle_up_to_date();
    assert_eq!(updater.with(|inner| inner.pending_proxy.clone()), None);
}

#[derive(Debug)]
struct ChainError {
    message: &'static str,
    source: Option<Box<dyn std::error::Error>>,
}

impl std::fmt::Display for ChainError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message)
    }
}

impl std::error::Error for ChainError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.source
            .as_deref()
            .map(|err| err as &(dyn std::error::Error + 'static))
    }
}

#[test]
fn error_detail_expands_source_chain_and_redacts_proxy_credentials() {
    let top = ChainError {
            message: "error sending request for url (https://github.com/j9kkk/NebulaShell/releases/latest/download/latest.json)",
            source: Some(Box::new(ChainError {
                message: "client error (Connect)",
                source: Some(Box::new(ChainError {
                    message: "tcp connect error: Connection refused (os error 111)",
                    source: None,
                })),
            })),
        };
    let proxy = ProxyChoice {
        url: "http://alice:s3cr3t@127.0.0.1:7890/".to_string(),
        source: ProxySource::System,
    };
    let detail = error_detail(&top, Some(&proxy));
    assert!(detail.contains("error sending request for url"), "{detail}");
    assert!(
        detail.contains("caused by: client error (Connect)"),
        "{detail}"
    );
    assert!(
        detail.contains("caused by: tcp connect error: Connection refused (os error 111)"),
        "{detail}"
    );
    assert!(
        detail.contains("代理: http://127.0.0.1:7890 (system)"),
        "{detail}"
    );
    assert!(!detail.contains("alice"), "不得泄露代理账号: {detail}");
    assert!(!detail.contains("s3cr3t"), "不得泄露代理密码: {detail}");

    let direct = error_detail(&top, None);
    assert!(direct.contains("代理: 直连"), "{direct}");

    // 错误原文里若自带带凭据的代理 URL,同样会被脱敏
    let leaked = "proxy connect http://bob:hunter2@proxy.corp:8080/ failed";
    assert_eq!(
        redact_credentials(leaked),
        "proxy connect http://proxy.corp:8080/ failed"
    );
    assert_eq!(
        proxy_display("socks5://user:pass@10.0.0.1:1080"),
        "socks5://10.0.0.1:1080"
    );
}

#[test]
fn network_failure_detail_keeps_reqwest_cause_chain_and_proxy_mode() {
    // 离线可复现的真实网络失败:代理指向 127.0.0.1:1(立即 ECONNREFUSED),
    // 断言 reqwest 的底层 cause 链与代理命中状态都进了 detail。
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let request_error = runtime.block_on(async {
        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all("http://127.0.0.1:1").unwrap())
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        client
            .get("https://github.com/j9kkk/NebulaShell/releases/latest/download/latest.json")
            .send()
            .await
            .unwrap_err()
    });
    let error = tauri_plugin_updater::Error::Reqwest(request_error);
    let proxy = ProxyChoice {
        url: "http://127.0.0.1:1/".to_string(),
        source: ProxySource::System,
    };
    let (summary, detail) = describe(&error, Some(&proxy));
    assert_eq!(summary, "无法连接更新服务器（请检查网络或代理设置）");
    assert!(
        detail.contains("caused by:"),
        "必须展开底层 cause 链: {detail}"
    );
    assert!(
        detail.contains("代理: http://127.0.0.1:1 (system)"),
        "必须附带代理命中状态: {detail}"
    );
}

#[test]
fn release_date_is_injected_from_changelog() {
    let date = env!("NEBULA_RELEASE_DATE");
    let bytes = date.as_bytes();
    assert!(
        bytes.len() == 10 && bytes[4] == b'-' && bytes[7] == b'-',
        "build.rs 应从 CHANGELOG 注入 YYYY-MM-DD,实际: {date:?}"
    );
    let changelog = std::fs::read_to_string("../CHANGELOG.md").expect("读 CHANGELOG.md");
    let heading = format!("## [{}]", env!("CARGO_PKG_VERSION"));
    let line = changelog
        .lines()
        .find(|line| line.trim().starts_with(&heading))
        .expect("CHANGELOG 缺少当前版本条目");
    assert!(
        line.contains(date),
        "注入的发布日期应与 CHANGELOG 对应版本一致: {line}"
    );
}

#[test]
fn percent_is_none_without_content_length() {
    assert_eq!(percent_of(0, None), None);
    assert_eq!(percent_of(5, Some(0)), None);
    assert_eq!(percent_of(0, Some(200)), Some(0.0));
    assert_eq!(percent_of(50, Some(200)), Some(25.0));
    assert_eq!(percent_of(400, Some(200)), Some(100.0), "越界收敛到 100");
}

#[test]
fn skipped_version_round_trips_through_store() {
    let dir = std::env::temp_dir().join(format!(
        "nebula-updater-skip-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let store = crate::config::Store::load_plain(dir.clone());
    assert_eq!(skipped_version(&store), None);

    set_skipped_version(&store, Some("0.12.3")).unwrap();
    assert_eq!(skipped_version(&store).as_deref(), Some("0.12.3"));
    // 已落盘:重新读一遍配置文件
    let reloaded = crate::config::Store::load_plain(dir.clone());
    assert_eq!(
        skipped_version(&reloaded).as_deref(),
        Some("0.12.3"),
        "skip 必须立即落盘"
    );

    set_skipped_version(&store, None).unwrap();
    assert_eq!(skipped_version(&store), None);
    let cleared = crate::config::Store::load_plain(dir.clone());
    assert_eq!(skipped_version(&cleared), None, "清除也要落盘");

    let _ = std::fs::remove_dir_all(&dir);
}
