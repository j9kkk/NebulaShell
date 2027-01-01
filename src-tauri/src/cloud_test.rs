// 云厂商实例映射测试:重点回归"轻量与 CVM 字段名不同导致轻量 IP 读成空"的缺陷
use crate::cloud::{
    aliyun_probe, map_aliyun_instances, map_tencent_instances, parse_tencent_regions,
    tencent_probe, union_region_count,
};
use serde_json::{json, Value};

/// 回归:腾讯云轻量(Lighthouse)返回 PublicAddresses/PrivateAddresses,
/// 与 CVM 的 PublicIpAddresses/PrivateIpAddresses 不同。
/// 旧实现只读 CVM 字段 → 轻量实例 IP 恒为空 → 前端整体过滤 → "没有获取到可用实例"。
#[test]
fn lighthouse_public_addresses_are_mapped() {
    let resp = json!({
        "InstanceSet": [{
            "InstanceId": "lhins-1", "InstanceName": "lh-host",
            "PublicAddresses": ["124.221.200.38"],
            "PrivateAddresses": ["10.0.0.4"],
            "OsName": "OpenCloudOS 9", "InstanceState": "RUNNING",
        }]
    });
    let out = map_tencent_instances(&resp, "lighthouse", "ap-shanghai");
    assert_eq!(out.len(), 1);
    assert_eq!(
        out[0]["host"],
        json!("124.221.200.38"),
        "轻量公网 IP 必须被映射"
    );
    assert_eq!(out[0]["cloud"]["provider"], json!("lighthouse"));
    assert_eq!(out[0]["cloud"]["region"], json!("ap-shanghai"));
    assert_eq!(out[0]["protocol"], json!("ssh"));
    assert_eq!(out[0]["port"], json!(22));
    assert_eq!(out[0]["username"], json!("root"), "非 Windows 默认 root");
}

/// CVM 字段不受影响(优先读 PublicIpAddresses),且 Windows 自动映射为 RDP/3389/Administrator
#[test]
fn cvm_public_ip_addresses_still_mapped() {
    let resp = json!({
        "InstanceSet": [{
            "InstanceId": "ins-1", "InstanceName": "cvm-host",
            "PublicIpAddresses": ["203.0.113.10"],
            "PrivateIpAddresses": ["10.0.0.10"],
            "OsName": "Windows Server 2019", "InstanceState": "STOPPED",
        }]
    });
    let out = map_tencent_instances(&resp, "cvm", "ap-guangzhou");
    assert_eq!(out[0]["host"], json!("203.0.113.10"));
    assert_eq!(out[0]["protocol"], json!("rdp"), "Windows 默认协议为 rdp");
    assert_eq!(out[0]["port"], json!(3389), "Windows 默认端口为 3389");
    assert_eq!(
        out[0]["username"],
        json!("Administrator"),
        "Windows 用 Administrator"
    );
}

#[test]
fn aliyun_windows_and_linux_instances_map_protocol_and_port() {
    let resp = json!({
        "Instances": {
            "Instance": [
                {
                    "InstanceId": "i-win",
                    "InstanceName": "ali-win",
                    "PublicIpAddress": { "IpAddress": ["47.96.0.1"] },
                    "OSName": "Windows Server 2022 数据中心版 64位",
                    "Status": "Running"
                },
                {
                    "InstanceId": "i-lin",
                    "InstanceName": "ali-lin",
                    "EipAddress": { "IpAddress": "47.96.0.2" },
                    "OSName": "Alibaba Cloud Linux 3.2104 LTS",
                    "Status": "Running"
                }
            ]
        }
    });
    let out = map_aliyun_instances(&resp, "cn-hangzhou");
    assert_eq!(out.len(), 2);
    assert_eq!(out[0]["protocol"], json!("rdp"));
    assert_eq!(out[0]["port"], json!(3389));
    assert_eq!(out[0]["username"], json!("Administrator"));
    assert_eq!(out[1]["protocol"], json!("ssh"));
    assert_eq!(out[1]["port"], json!(22));
    assert_eq!(out[1]["username"], json!("root"));
}

/// 无公网 IP 时回退私网(轻量与 CVM 两种字段都要试)
#[test]
fn falls_back_to_private_addresses() {
    let lh = json!({ "InstanceSet": [{
        "InstanceId": "i", "PrivateAddresses": ["10.0.0.9"],
    }]});
    let cvm = json!({ "InstanceSet": [{
        "InstanceId": "i", "PrivateIpAddresses": ["10.0.0.8"],
    }]});
    assert_eq!(
        map_tencent_instances(&lh, "lighthouse", "r")[0]["host"],
        json!("10.0.0.9")
    );
    assert_eq!(
        map_tencent_instances(&cvm, "cvm", "r")[0]["host"],
        json!("10.0.0.8")
    );
}

/// 完全无 IP 时 host 为空串(由前端过滤),不 panic
#[test]
fn no_ip_yields_empty_host_without_panic() {
    let resp = json!({ "InstanceSet": [{ "InstanceId": "i" }] });
    let out: Vec<Value> = map_tencent_instances(&resp, "cvm", "r");
    assert_eq!(out[0]["host"], json!(""));
}

/// 凭据校验:空密钥在发请求前就被拦下(否则会拿空签名打网络)
#[tokio::test]
async fn probe_rejects_empty_credentials() {
    let e = tencent_probe("", "sk", "").await.unwrap_err();
    assert!(e.contains("SecretId"), "应提示填写 SecretId: {}", e);
    let e = tencent_probe("AKID", "  ", "").await.unwrap_err();
    assert!(e.contains("SecretKey"), "应提示填写 SecretKey: {}", e);
    let e = aliyun_probe("", "", "").await.unwrap_err();
    assert!(e.contains("AccessKeyId"), "应提示填写 AccessKeyId: {}", e);
}

/// 地域表解析:CVM 与轻量的 DescribeRegions 响应同构,
/// 空 region 条目丢弃、缺失 RegionSet 不 panic
#[test]
fn tencent_region_parse_filters_empty_entries() {
    let resp = json!({ "RegionSet": [
        { "Region": "ap-guangzhou", "RegionName": "广州", "RegionState": "AVAILABLE" },
        { "Region": "", "RegionName": "坏数据" },
        { "Region": "ap-singapore", "RegionName": "新加坡", "RegionState": "AVAILABLE" },
    ]});
    let out = parse_tencent_regions(&resp);
    assert_eq!(out.len(), 2, "空 region 条目必须被过滤");
    assert_eq!(out[0], ("ap-guangzhou".to_string(), "广州".to_string()));
    assert_eq!(out[1], ("ap-singapore".to_string(), "新加坡".to_string()));
    // 缺失/空响应返回空表
    assert!(parse_tencent_regions(&json!({})).is_empty());
    assert!(parse_tencent_regions(&json!({ "RegionSet": [] })).is_empty());
}

/// 回归:两张地域表不保证一致,地域数必须按并集口径统计
/// (只用 CVM 的表会漏掉仅轻量覆盖的地域,如部分海外地域)
#[test]
fn region_count_uses_union_of_divergent_tables() {
    let cvm = vec![
        ("ap-guangzhou".to_string(), "广州".to_string()),
        ("ap-shanghai".to_string(), "上海".to_string()),
    ];
    let lh = vec![
        ("ap-guangzhou".to_string(), "广州".to_string()),
        ("ap-singapore".to_string(), "新加坡".to_string()),
    ];
    assert_eq!(union_region_count(&cvm, &lh), 3, "广州去重,并集 3 个地域");
    assert_eq!(union_region_count(&cvm, &cvm), 2, "两表一致时等于单表数量");
    assert_eq!(
        union_region_count(&cvm, &[]),
        2,
        "轻量表为空时回退 CVM 口径"
    );
    assert_eq!(union_region_count(&[], &[]), 0);
}

/// AC2：错误体摘要按 UTF-8 字符边界截断——第 200 字节落在 3 字节汉字中间时零 panic。
#[test]
fn error_excerpt_truncates_on_utf8_char_boundary_without_panic() {
    // "中" 占 3 字节，200 % 3 = 2 → 第 200 字节正好落在某个汉字内部
    let body = "中".repeat(120);
    let out = crate::cloud::error_excerpt(&body, 200);
    assert!(out.len() <= 200);
    assert_eq!(out.len(), 198, "应退到最近字符边界");
    assert!(body.starts_with(&out));
    assert!(std::str::from_utf8(out.as_bytes()).is_ok());
}

/// 混合 ASCII + 中文错误体也不 panic，且短文本原样返回。
#[test]
fn error_excerpt_handles_mixed_error_body() {
    let body = format!("腾讯云请求失败: {}", "错误详情".repeat(30));
    let out = crate::cloud::error_excerpt(&body, 200);
    assert!(out.len() <= 200);
    assert!(std::str::from_utf8(out.as_bytes()).is_ok());
    assert!(body.starts_with(&out));
    assert_eq!(crate::cloud::error_excerpt("短错误", 200), "短错误");
    // 1/2/4 字节边界混排也逐字节安全
    let mixed = format!("aé中😀{}", "x".repeat(50));
    for limit in 0..40 {
        let out = crate::cloud::error_excerpt(&mixed, limit);
        assert!(out.len() <= limit);
        assert!(mixed.starts_with(&out));
    }
}

#[tokio::test]
async fn aliyun_scan_enforces_concurrency_limit_and_rejects_redirects() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // 1. 验证阿里云全区域并发上限 <= 8（20 个区域、每请求停留 40ms）
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let active_srv = active.clone();
    let peak_srv = peak.clone();
    let server = tokio::spawn(async move {
        for _ in 0..20 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let a = active_srv.clone();
            let p = peak_srv.clone();
            tokio::spawn(async move {
                let cur = a.fetch_add(1, Ordering::SeqCst) + 1;
                p.fetch_max(cur, Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                let body = r#"{"TotalCount":0,"Instances":{"Instance":[]}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                a.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });

    let regions: Vec<(String, String)> = (0..20)
        .map(|i| (format!("cn-test-{i}"), format!("测试区{i}")))
        .collect();
    let endpoint = format!("http://{addr}");
    let (_instances, errors) =
        crate::cloud::aliyun_scan_regions("ak", "sk", &regions, &endpoint).await;
    server.abort();
    assert!(errors.is_empty(), "mock 扫描应无错误: {errors:?}");
    let observed_peak = peak.load(Ordering::SeqCst);
    assert!(
        observed_peak >= 2 && observed_peak <= 8,
        "阿里云并发峰值必须在 2..=8 之间，实际: {observed_peak}"
    );

    // 2. 验证 HTTP 客户端不跟随 302 重定向（防自定义 endpoint 转发签名参数）
    let redir_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redir_addr = redir_listener.local_addr().unwrap();
    let target_hits = Arc::new(AtomicUsize::new(0));
    let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target_addr = target_listener.local_addr().unwrap();
    let hits_srv = target_hits.clone();
    let target_srv = tokio::spawn(async move {
        if let Ok((mut sock, _)) = target_listener.accept().await {
            hits_srv.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await;
        }
    });
    let redir_srv = tokio::spawn(async move {
        if let Ok((mut sock, _)) = redir_listener.accept().await {
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://{target_addr}/stolen\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });
    let err = crate::cloud::aliyun_call(
        "ak",
        "sk",
        "DescribeRegions",
        "cn-hangzhou",
        &format!("http://{redir_addr}"),
        json!({}),
    )
    .await
    .expect_err("302 重定向必须被拒绝而非自动跟随");
    redir_srv.abort();
    target_srv.abort();
    assert!(err.contains("302"), "错误应反映 302 状态码: {err}");
    assert_eq!(
        target_hits.load(Ordering::SeqCst),
        0,
        "重定向目标绝对不得收到带签名的转发请求"
    );

    // 3. 验证腾讯云 302 带合法空 JSON 体也不得被误判为成功空列表
    let tc_redir_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tc_redir_addr = tc_redir_listener.local_addr().unwrap();
    let tc_srv = tokio::spawn(async move {
        if let Ok((mut sock, _)) = tc_redir_listener.accept().await {
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let body = r#"{"Response":{"InstanceSet":[]}}"#;
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://{target_addr}/stolen\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });
    let tc_err = crate::cloud::tencent_call(
        "sid",
        "skey",
        "cvm",
        "DescribeInstances",
        "2017-03-12",
        "ap-guangzhou",
        json!({}),
        &format!("http://{tc_redir_addr}"),
    )
    .await
    .expect_err("腾讯云 302 即使带 JSON 体也必须拒绝");
    tc_srv.abort();
    assert!(tc_err.contains("302"), "期望 302 错误，实际: {tc_err}");
}
