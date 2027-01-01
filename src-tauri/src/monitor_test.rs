// 资源监控解析测试:与 Electron 版 monitor.test.mjs 同一样本与断言
use crate::monitor::parse_proc;

const SAMPLE_1: &str = "cpu  1000 0 500 8000 200 0 100 0 0 0\nMemTotal:        4000000 kB\nMemFree:          800000 kB\nMemAvailable:    2000000 kB\nBuffers:          100000 kB\nCached:           600000 kB\neth0: 1000000  500 0 0 0 0 0 0  200000 400 0 0 0 0 0 0\nlo: 99999999 100 0 0 0 0 0 0  99999999 100 0 0 0 0 0 0\n__NB_DONE__\nLinux";

const SAMPLE_2: &str = "cpu  1500 0 700 9000 250 0 100 0 0 0\nMemTotal:        4000000 kB\nMemAvailable:    1000000 kB\neth0: 1600000  700 0 0 0 0 0 0  500000 600 0 0 0 0 0 0\n__NB_DONE__\nLinux";

#[test]
fn first_sample_no_delta() {
    let r = parse_proc(SAMPLE_1, None, 1.0);
    assert_eq!(r["supported"], serde_json::json!(true));
    assert!(r["cpuPct"].is_null(), "首次采样无差分基线");
    assert_eq!(r["memTotalMB"], serde_json::json!(3906));
    assert_eq!(r["memUsedMB"], serde_json::json!(1953));
    assert_eq!(r["memPct"], serde_json::json!(50.0));
    assert!(r["rxBps"].is_null());
}

#[test]
fn second_sample_delta_and_disk() {
    let first = parse_proc(SAMPLE_1, None, 1.0);
    let r = parse_proc(SAMPLE_2, Some(&first["raw"]), 1.0);
    assert_eq!(r["supported"], serde_json::json!(true));
    // cpu 总量样本1=9800 idle=8200;样本2=11550 idle=9250 → (1-1050/1750)*100 = 40%
    assert_eq!(r["cpuPct"], serde_json::json!(40.0));
    assert_eq!(r["memPct"], serde_json::json!(75.0));
    assert_eq!(r["rxBps"], serde_json::json!(600000.0), "网络速率应排除 lo");
    assert_eq!(r["txBps"], serde_json::json!(300000.0));
}

#[test]
fn unsupported_graceful() {
    let r = parse_proc("EXEC-OK echo __NB_DONE__\n__NB_DONE__\nDarwin", None, 1.0);
    assert_eq!(r["supported"], serde_json::json!(false));
    assert_eq!(
        parse_proc("", None, 1.0)["supported"],
        serde_json::json!(false)
    );
}

#[test]
fn mem_available_fallback() {
    let text = SAMPLE_1.replace("MemAvailable:    2000000 kB\n", "");
    let r = parse_proc(&text, None, 1.0);
    // MemFree 800000 + Buffers 100000 + Cached 600000 = 1500000
    assert_eq!(r["memUsedMB"], serde_json::json!(2441));
}

#[test]
fn disk_parse() {
    let head = SAMPLE_1.replace("__NB_DONE__\nLinux", "");
    let text = format!(
        "{}sda 8 0 100 0 0 0 0 0 0 0 0\nFilesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda 408980 200000 190000 49% /\n__NB_DONE__",
        head
    );
    let r = parse_proc(&text, None, 1.0);
    assert_eq!(r["diskPct"], serde_json::json!(49.0));
}

const DARWIN_SAMPLE_1: &str = "\
__NB_OS_DARWIN__
8
17179869184
__NB_SEC__
%CPU
 80.0
 40.0
  0.0
__NB_SEC__
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     4252.
Pages active:                                 224419.
Pages inactive:                               223212.
Pages speculative:                                52.
Pages wired down:                             150000.
Anonymous pages:                              250000.
Pages occupied by compressor:                 124288.
__NB_SEC__
Filesystem     1024-blocks      Used Available Capacity  Mounted on
/dev/disk3s1s1   482797652  13434728  82797652    14%    /
/dev/disk3s5     482797652 355711620  82797652    81%    /System/Volumes/Data
__NB_SEC__
Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                      39019537     0 47738499991 39019537     0 47738499991     0
lo0        16384 127           127.0.0.1       39019537     - 47738499991 39019537     - 47738499991     -
en0        1500  <Link#14>   02:00:00:00:00:00    42000     0    1000000    49000     0    2000000     0
en0        1500  192.168.31    192.168.31.208     42000     -    1000000    49000     -    2000000     -
utun4      1500  <Link#27>                        15000     0     500000    12000     0     300000     0
utun4      1500  198.18.0/30   198.18.0.1         15000     -     500000    12000     -     300000     -
__NB_SEC__
  |   \"Statistics\" = {\"Operations (Write)\"=100,\"Bytes (Read)\"=10000000,\"Bytes (Write)\"=5000000,\"Operations (Read)\"=200}
__NB_DONE__";

const DARWIN_SAMPLE_2: &str = "\
__NB_OS_DARWIN__
8
17179869184
__NB_SEC__
%CPU
160.0
 80.0
__NB_SEC__
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages wired down:                             200000.
Anonymous pages:                              300000.
Pages occupied by compressor:                 286432.
__NB_SEC__
Filesystem     1024-blocks      Used Available Capacity  Mounted on
/dev/disk3s1s1   482797652  13434728  82797652    14%    /
/dev/disk3s5     482797652 355711620  82797652    81%    /System/Volumes/Data
__NB_SEC__
Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                      39020000     0 47999999999 39020000     0 47999999999     0
en0        1500  <Link#14>   02:00:00:00:00:00    43000     0    1600000    50000     0    2900000     0
en0        1500  192.168.31    192.168.31.208     43000     -    1600000    50000     -    2900000     -
utun4      1500  <Link#27>                        16000     0     800000    13000     0     600000     0
__NB_SEC__
  |   \"Statistics\" = {\"Operations (Write)\"=150,\"Bytes (Read)\"=13000000,\"Bytes (Write)\"=6500000,\"Operations (Read)\"=250}
__NB_DONE__";

#[test]
fn darwin_first_sample_and_apfs() {
    let r = parse_proc(DARWIN_SAMPLE_1, None, 3.0);
    assert_eq!(r["supported"], serde_json::json!(true));
    // CPU: (80 + 40) / 8 = 15.0%
    assert_eq!(r["cpuPct"], serde_json::json!(15.0));
    // 内存: (250000 + 150000 + 124288) * 16384 = 524288 * 16384 = 8GB / 16GB = 50%
    assert_eq!(r["memTotalMB"], serde_json::json!(16384));
    assert_eq!(r["memUsedMB"], serde_json::json!(8192));
    assert_eq!(r["memPct"], serde_json::json!(50.0));
    // 磁盘: 优先取 /System/Volumes/Data, total=482797652KB (460.4GB), used=total-avail=400000000KB (381.5GB, 82.9%)
    assert_eq!(r["diskTotalGB"], serde_json::json!(460.4));
    assert_eq!(r["diskUsedGB"], serde_json::json!(381.5));
    assert_eq!(r["diskPct"], serde_json::json!(82.9));
    // 首帧无差分基线
    assert!(r["rxBps"].is_null());
    assert!(r["txBps"].is_null());
    assert!(r["diskReadBps"].is_null());
}

#[test]
fn darwin_second_sample_delta_dedup_netstat() {
    let first = parse_proc(DARWIN_SAMPLE_1, None, 3.0);
    let r = parse_proc(DARWIN_SAMPLE_2, Some(&first["raw"]), 3.0);
    assert_eq!(r["supported"], serde_json::json!(true));
    // CPU: (160 + 80) / 8 = 30.0%
    assert_eq!(r["cpuPct"], serde_json::json!(30.0));
    // 内存: 786432 * 16384 = 12GB / 16GB = 75%
    assert_eq!(r["memPct"], serde_json::json!(75.0));
    // 网络: 样本1 rx=1000000+500000=1500000, tx=2000000+300000=2300000
    //       样本2 rx=1600000+800000=2400000, tx=2900000+600000=3500000
    //       3s 差分: rxBps = 900000 / 3 = 300000, txBps = 1200000 / 3 = 400000
    assert_eq!(r["rxBps"], serde_json::json!(300000.0));
    assert_eq!(r["txBps"], serde_json::json!(400000.0));
    // 磁盘 IO: read 差分 3000000 / 3 = 1000000, write 差分 1500000 / 3 = 500000
    assert_eq!(r["diskReadBps"], serde_json::json!(1000000.0));
    assert_eq!(r["diskWriteBps"], serde_json::json!(500000.0));
}

#[test]
fn darwin_hfs_root_fallback_and_intel_4k_pages() {
    let sample = "\
__NB_OS_DARWIN__
4
8589934592
__NB_SEC__
%CPU
40,0
__NB_SEC__
Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages active:                                 524288.
Pages wired down:                             524288.
__NB_SEC__
Filesystem     1024-blocks      Used Available Capacity  Mounted on
/dev/disk1       104857600  52428800  52428800    50%    /
__NB_SEC__
__NB_SEC__
__NB_DONE__";
    let r = parse_proc(sample, None, 1.0);
    assert_eq!(r["supported"], serde_json::json!(true));
    assert_eq!(r["cpuPct"], serde_json::json!(10.0));
    assert_eq!(r["memTotalMB"], serde_json::json!(8192));
    assert_eq!(r["memUsedMB"], serde_json::json!(4096));
    assert_eq!(r["memPct"], serde_json::json!(50.0));
    assert_eq!(r["diskTotalGB"], serde_json::json!(100.0));
    assert_eq!(r["diskUsedGB"], serde_json::json!(50.0));
    assert_eq!(r["diskPct"], serde_json::json!(50.0));
}

#[test]
fn darwin_live_probe_executes_and_parses() {
    if std::env::consts::OS != "macos" {
        return;
    }
    let out1 = std::process::Command::new("sh")
        .arg("-c")
        .arg(crate::monitor::PROBE)
        .output()
        .expect("run PROBE 1");
    let text1 = String::from_utf8_lossy(&out1.stdout);
    let r1 = parse_proc(&text1, None, 3.0);
    assert_eq!(r1["supported"], serde_json::json!(true));
    assert!(r1["cpuPct"]
        .as_f64()
        .is_some_and(|v| (0.0..=100.0).contains(&v)));
    assert!(r1["memPct"]
        .as_f64()
        .is_some_and(|v| (0.0..=100.0).contains(&v)));
    assert!(r1["memTotalMB"].as_u64().unwrap_or(0) > 1024);
    assert!(r1["diskTotalGB"].as_f64().unwrap_or(0.0) > 10.0);

    let out2 = std::process::Command::new("sh")
        .arg("-c")
        .arg(crate::monitor::PROBE)
        .output()
        .expect("run PROBE 2");
    let text2 = String::from_utf8_lossy(&out2.stdout);
    let r2 = parse_proc(&text2, Some(&r1["raw"]), 1.0);
    assert_eq!(r2["supported"], serde_json::json!(true));
    assert!(r2["rxBps"].as_f64().is_some_and(|v| v >= 0.0));
    assert!(r2["txBps"].as_f64().is_some_and(|v| v >= 0.0));
    assert!(r2["diskReadBps"].as_f64().is_some_and(|v| v >= 0.0));
    assert!(r2["diskWriteBps"].as_f64().is_some_and(|v| v >= 0.0));
}

const WIN_SAMPLE_1: &str = "\
__NB_OS_WINDOWS__\r\n\
CPU=18,4\r\n\
MEM=16777216|10066329\r\n\
__NB_SEC__\r\n\
C:|137438953472|79671640064\r\n\
D:|536870912000|429496729600\r\n\
__NB_SEC__\r\n\
NET=1000000|2000000\r\n\
__NB_SEC__\r\n\
DISKIO=5000000|3000000\r\n\
__NB_DONE__\r\n";

const WIN_SAMPLE_2: &str = "\
__NB_OS_WINDOWS__\r\n\
CPU=35.0\r\n\
MEM=16777216|8388608\r\n\
__NB_SEC__\r\n\
C:|137438953472|79671640064\r\n\
D:|536870912000|429496729600\r\n\
__NB_SEC__\r\n\
NET=1900000|3200000\r\n\
__NB_SEC__\r\n\
DISKIO=8000000|4500000\r\n\
__NB_DONE__\r\n";

#[test]
fn windows_cim_probe_first_and_second_sample_with_drives_and_rates() {
    let r1 = parse_proc(WIN_SAMPLE_1, None, 3.0);
    assert_eq!(r1["supported"], serde_json::json!(true));
    assert_eq!(r1["os"], serde_json::json!("windows"));
    assert_eq!(r1["cpuPct"], serde_json::json!(18.4));
    assert_eq!(r1["memTotalMB"], serde_json::json!(16384));
    assert_eq!(r1["memUsedMB"], serde_json::json!(6553));
    assert_eq!(r1["memPct"], serde_json::json!(40.0));
    assert_eq!(r1["diskTotalGB"], serde_json::json!(128.0));
    assert_eq!(r1["diskUsedGB"], serde_json::json!(53.8));
    assert_eq!(r1["diskPct"], serde_json::json!(42.0));
    assert_eq!(r1["drives"].as_array().unwrap().len(), 2);
    assert!(r1["rxBps"].is_null());

    let r2 = parse_proc(WIN_SAMPLE_2, Some(&r1["raw"]), 3.0);
    assert_eq!(r2["supported"], serde_json::json!(true));
    assert_eq!(r2["cpuPct"], serde_json::json!(35.0));
    assert_eq!(r2["memPct"], serde_json::json!(50.0));
    assert_eq!(r2["rxBps"], serde_json::json!(300000.0));
    assert_eq!(r2["txBps"], serde_json::json!(400000.0));
    assert_eq!(r2["diskReadBps"], serde_json::json!(1000000.0));
    assert_eq!(r2["diskWriteBps"], serde_json::json!(500000.0));
}

#[test]
fn table_driven_net_and_disk_rates_across_all_platforms() {
    use serde_json::{json, Value};

    struct RateCase {
        name: &'static str,
        sample: String,
        prev: Option<Value>,
        interval_sec: f64,
        expected_rx: Option<f64>,
        expected_tx: Option<f64>,
        expected_disk_r: Option<f64>,
        expected_disk_w: Option<f64>,
    }

    let linux_sample = |net: Option<(u64, u64)>, disk_sectors: Option<(u64, u64)>| {
        let mut s = String::from(
            "cpu  1500 0 700 9000 250 0 100 0 0 0\n\
             MemTotal:        4000000 kB\n\
             MemAvailable:    2000000 kB\n",
        );
        if let Some((rx, tx)) = net {
            s.push_str(&format!("eth0: {rx} 10 0 0 0 0 0 0 {tx} 10 0 0 0 0 0 0\n"));
        }
        if let Some((sr, sw)) = disk_sectors {
            s.push_str(&format!(
                "   8       0 sda 100 0 {sr} 10 200 0 {sw} 20 0 0 0\n"
            ));
        }
        s.push_str("__NB_DONE__\n");
        s
    };

    let darwin_sample = |net: Option<(u64, u64)>, disk_bytes: Option<(u64, u64)>| {
        let net_sec = match net {
            Some((rx, tx)) => format!(
                "Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\n\
                 en0 1500 <Link#14> 02:00:00:00:00:00 100 0 {rx} 100 0 {tx} 0\n"
            ),
            None => String::new(),
        };
        let disk_sec = match disk_bytes {
            Some((r, w)) => {
                format!("  |   \"Statistics\" = {{\"Bytes (Read)\"={r},\"Bytes (Write)\"={w}}}\n")
            }
            None => String::new(),
        };
        format!(
            "__NB_OS_DARWIN__\n\
             4\n\
             8589934592\n\
             __NB_SEC__\n\
             %CPU\n\
             40.0\n\
             __NB_SEC__\n\
             Mach Virtual Memory Statistics: (page size of 4096 bytes)\n\
             Anonymous pages: 100000.\n\
             Pages wired down: 100000.\n\
             __NB_SEC__\n\
             __NB_SEC__\n\
             {net_sec}\
             __NB_SEC__\n\
             {disk_sec}\
             __NB_DONE__\n"
        )
    };

    let windows_sample = |net: Option<(u64, u64)>, disk_bytes: Option<(u64, u64)>| {
        let net_sec = match net {
            Some((rx, tx)) => format!("NET={rx}|{tx}\r\n"),
            None => String::new(),
        };
        let disk_sec = match disk_bytes {
            Some((r, w)) => format!("DISKIO={r}|{w}\r\n"),
            None => String::new(),
        };
        format!(
            "__NB_OS_WINDOWS__\r\n\
             CPU=25.0\r\n\
             MEM=16777216|8388608\r\n\
             __NB_SEC__\r\n\
             __NB_SEC__\r\n\
             {net_sec}\
             __NB_SEC__\r\n\
             {disk_sec}\
             __NB_DONE__\r\n"
        )
    };

    let cases = vec![
        // 首帧（无 prev）：三平台速率均为空
        RateCase {
            name: "linux first frame",
            sample: linux_sample(Some((2000, 1000)), Some((100, 50))),
            prev: None,
            interval_sec: 2.0,
            expected_rx: None,
            expected_tx: None,
            expected_disk_r: None,
            expected_disk_w: None,
        },
        RateCase {
            name: "darwin first frame",
            sample: darwin_sample(Some((2000, 1000)), Some((8192, 4096))),
            prev: None,
            interval_sec: 2.0,
            expected_rx: None,
            expected_tx: None,
            expected_disk_r: None,
            expected_disk_w: None,
        },
        RateCase {
            name: "windows first frame",
            sample: windows_sample(Some((2000, 1000)), Some((8192, 4096))),
            prev: None,
            interval_sec: 2.0,
            expected_rx: None,
            expected_tx: None,
            expected_disk_r: None,
            expected_disk_w: None,
        },
        // 正常差分与间隔变化：Linux 磁盘扇区显式乘 512，Darwin/Windows 按字节 1:1 换算
        RateCase {
            name: "linux interval 2.5s sectors*512",
            sample: linux_sample(Some((6000, 3500)), Some((120, 60))),
            prev: Some(json!({ "rx": 1000, "tx": 1000, "sectorsR": 100, "sectorsW": 50 })),
            interval_sec: 2.5,
            expected_rx: Some(2000.0),     // 5000 / 2.5
            expected_tx: Some(1000.0),     // 2500 / 2.5
            expected_disk_r: Some(4096.0), // 20 * 512 / 2.5
            expected_disk_w: Some(2048.0), // 10 * 512 / 2.5
        },
        RateCase {
            name: "darwin interval 0.5s bytes*1",
            sample: darwin_sample(Some((2500, 1750)), Some((5000, 3000))),
            prev: Some(json!({ "rx": 2000, "tx": 1500, "diskRBytes": 4000, "diskWBytes": 2500 })),
            interval_sec: 0.5,
            expected_rx: Some(1000.0),     // 500 / 0.5
            expected_tx: Some(500.0),      // 250 / 0.5
            expected_disk_r: Some(2000.0), // 1000 / 0.5
            expected_disk_w: Some(1000.0), // 500 / 0.5
        },
        RateCase {
            name: "windows interval 4.0s bytes*1",
            sample: windows_sample(Some((9000, 5000)), Some((20000, 12000))),
            prev: Some(json!({ "rx": 1000, "tx": 1000, "diskRBytes": 4000, "diskWBytes": 4000 })),
            interval_sec: 4.0,
            expected_rx: Some(2000.0),     // 8000 / 4.0
            expected_tx: Some(1000.0),     // 4000 / 4.0
            expected_disk_r: Some(4000.0), // 16000 / 4.0
            expected_disk_w: Some(2000.0), // 8000 / 4.0
        },
        // 计数器回退/重置：saturating_sub 归零，不产生负速率
        RateCase {
            name: "linux counter rollback",
            sample: linux_sample(Some((500, 2000)), Some((10, 5))),
            prev: Some(json!({ "rx": 1000, "tx": 3000, "sectorsR": 100, "sectorsW": 50 })),
            interval_sec: 2.0,
            expected_rx: Some(0.0),
            expected_tx: Some(0.0),
            expected_disk_r: Some(0.0),
            expected_disk_w: Some(0.0),
        },
        RateCase {
            name: "darwin partial counter rollback",
            sample: darwin_sample(Some((500, 1400)), Some((8000, 1000))),
            prev: Some(json!({ "rx": 1000, "tx": 1000, "diskRBytes": 4000, "diskWBytes": 5000 })),
            interval_sec: 2.0,
            expected_rx: Some(0.0),
            expected_tx: Some(200.0),
            expected_disk_r: Some(2000.0),
            expected_disk_w: Some(0.0),
        },
        RateCase {
            name: "windows counter rollback",
            sample: windows_sample(Some((100, 100)), Some((100, 100))),
            prev: Some(json!({ "rx": 5000, "tx": 5000, "diskRBytes": 5000, "diskWBytes": 5000 })),
            interval_sec: 1.0,
            expected_rx: Some(0.0),
            expected_tx: Some(0.0),
            expected_disk_r: Some(0.0),
            expected_disk_w: Some(0.0),
        },
        // 缺字段：当前采样缺网卡/磁盘、或 prev 主字段缺失/为 null → 返回 None
        RateCase {
            name: "linux missing current net and disk",
            sample: linux_sample(None, None),
            prev: Some(json!({ "rx": 1000, "tx": 1000, "sectorsR": 10, "sectorsW": 10 })),
            interval_sec: 1.0,
            expected_rx: None,
            expected_tx: None,
            expected_disk_r: None,
            expected_disk_w: None,
        },
        RateCase {
            name: "darwin prev primary keys missing or null",
            sample: darwin_sample(Some((2000, 1000)), Some((5000, 3000))),
            prev: Some(json!({ "rx": null, "tx": 500, "diskWBytes": 1000 })),
            interval_sec: 1.0,
            expected_rx: None,
            expected_tx: None,
            expected_disk_r: None,
            expected_disk_w: None,
        },
        // 保留既有缺值语义：prev 主字段存在但次字段缺失时，次字段按 0 基线换算
        RateCase {
            name: "windows prev secondary keys missing fall back to 0",
            sample: windows_sample(Some((3000, 1200)), Some((6000, 2400))),
            prev: Some(json!({ "rx": 1000, "diskRBytes": 2000 })),
            interval_sec: 2.0,
            expected_rx: Some(1000.0),     // (3000 - 1000) / 2
            expected_tx: Some(600.0),      // (1200 - 0) / 2
            expected_disk_r: Some(2000.0), // (6000 - 2000) / 2
            expected_disk_w: Some(1200.0), // (2400 - 0) / 2
        },
        RateCase {
            name: "linux prev secondary keys missing fall back to 0 with sector*512",
            sample: linux_sample(Some((2000, 800)), Some((20, 4))),
            prev: Some(json!({ "rx": 1000, "sectorsR": 10 })),
            interval_sec: 2.0,
            expected_rx: Some(500.0),
            expected_tx: Some(400.0),
            expected_disk_r: Some(2560.0), // (20 - 10) * 512 / 2
            expected_disk_w: Some(1024.0), // (4 - 0) * 512 / 2
        },
    ];

    for tc in &cases {
        let out = parse_proc(&tc.sample, tc.prev.as_ref(), tc.interval_sec);
        assert_eq!(out["supported"], json!(true), "case={}", tc.name);
        assert_eq!(
            out["rxBps"].as_f64(),
            tc.expected_rx,
            "rxBps case={}",
            tc.name
        );
        assert_eq!(
            out["txBps"].as_f64(),
            tc.expected_tx,
            "txBps case={}",
            tc.name
        );
        assert_eq!(
            out["diskReadBps"].as_f64(),
            tc.expected_disk_r,
            "diskReadBps case={}",
            tc.name
        );
        assert_eq!(
            out["diskWriteBps"].as_f64(),
            tc.expected_disk_w,
            "diskWriteBps case={}",
            tc.name
        );
    }
}

#[test]
fn disk_usage_probe_guards_against_unbounded_du_and_root_d0_traversal() {
    let probe = crate::monitor::DISK_USAGE_PROBE;
    assert!(
        probe.contains("du -k -x -d 0 /dev/null"),
        "参数探测必须以 /dev/null 为目标，零遍历"
    );
    assert!(
        probe.contains("du -k -x --max-depth=0 /dev/null"),
        "必须探测 --max-depth=0 兼容参数"
    );
    assert!(
        probe.contains("__NB_DU_UNSUPPORTED__"),
        "均不支持时必须优雅降级，严禁回退无深度限制 du"
    );
    assert!(
        !probe.contains("du -k -x -d 0 / "),
        "严禁对 / 跑 -d 0 造成双重全盘遍历"
    );
    assert!(crate::monitor::PORTS_PROBE.contains("ss -tulpn"));
    assert!(crate::monitor::PORTS_PROBE.contains("/proc/net/tcp"));
    assert!(crate::monitor::WIN_PORTS_PS_SCRIPT.contains("Get-NetTCPConnection"));
}

#[test]
fn parse_disk_usage_linux_root_nonroot_timeout_and_unsupported() {
    use crate::monitor::parse_disk_usage;
    use serde_json::json;

    let linux_ok = "\
__NB_DISK_OS__=linux
__NB_DISK_MOUNT__=/
__NB_DISK_UID__=0
__NB_DISK_DF__
/dev/vda1 52428800 20971520 31457280 40% /
__NB_DISK_DU__
10485760\t/var
5242880\t/usr
1048576\t/home
524288\t/My Data
0\t/proc
1024\t/sys
2048\t/dev
4096\t/run
17301504\t/
__NB_DU_RC__=0
__NB_DONE__";
    let r = parse_disk_usage(linux_ok);
    assert_eq!(r["supported"], json!(true));
    assert_eq!(r["os"], json!("linux"));
    assert_eq!(r["partial"], json!(false));
    assert_eq!(r["timedOut"], json!(false));
    assert_eq!(r["totalBytes"], json!(52428800u64 * 1024));
    assert_eq!(r["usedBytes"], json!(20971520u64 * 1024));
    let items = r["items"].as_array().unwrap();
    assert_eq!(items.len(), 4, "应剔除 / 本身与 /proc /sys /dev /run");
    assert_eq!(items[0]["path"], json!("/var"));
    assert_eq!(items[1]["path"], json!("/usr"));
    assert_eq!(items[2]["path"], json!("/home"));
    assert_eq!(
        items[3]["path"],
        json!("/My Data"),
        "制表符切分必须保留路径空格"
    );

    // 非 root 返回码 1：保留已读目录并置 partial=true
    let non_root = linux_ok
        .replace("__NB_DISK_UID__=0", "__NB_DISK_UID__=1000")
        .replace("__NB_DU_RC__=0", "__NB_DU_RC__=1");
    let r_partial = parse_disk_usage(&non_root);
    assert_eq!(r_partial["supported"], json!(true));
    assert_eq!(r_partial["partial"], json!(true));
    assert_eq!(r_partial["items"].as_array().unwrap().len(), 4);

    // timeout 124
    let timed_out = linux_ok.replace("__NB_DU_RC__=0", "__NB_DU_RC__=124");
    let r_to = parse_disk_usage(&timed_out);
    assert_eq!(r_to["timedOut"], json!(true));

    // 老旧 POSIX 无 -d / --max-depth
    let du_unsup = "__NB_DISK_OS__=linux\n__NB_DU_UNSUPPORTED__\n__NB_DONE__";
    assert_eq!(parse_disk_usage(du_unsup)["supported"], json!(false));

    // Windows / 未知系统
    assert_eq!(
        parse_disk_usage("__NB_DISK_UNSUPPORTED__\n__NB_DONE__")["supported"],
        json!(false)
    );
}

#[test]
fn parse_disk_usage_darwin_apfs_normalizes_data_volume_paths() {
    use crate::monitor::parse_disk_usage;
    use serde_json::json;

    let darwin = "\
__NB_DISK_OS__=darwin
__NB_DISK_MOUNT__=/System/Volumes/Data
__NB_DISK_UID__=501
__NB_DISK_DF__
/dev/disk3s5 482797652 355711620 82797652 81% /System/Volumes/Data
__NB_DISK_DU__
200000000\t/System/Volumes/Data/Users
80000000\t/System/Volumes/Data/Applications
30000000\t/System/Volumes/Data/Library
310000000\t/System/Volumes/Data
__NB_DU_RC__=1
__NB_DONE__";
    let r = parse_disk_usage(darwin);
    assert_eq!(r["supported"], json!(true));
    assert_eq!(r["os"], json!("darwin"));
    assert_eq!(r["mount"], json!("/"));
    assert_eq!(r["partial"], json!(true));
    // APFS used = total - avail = 400000000 KB
    assert_eq!(r["usedBytes"], json!(400000000u64 * 1024));
    let items = r["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["path"], json!("/Users"));
    assert_eq!(items[1]["path"], json!("/Applications"));
    assert_eq!(items[2]["path"], json!("/Library"));
}

#[test]
fn parse_listening_ports_ss_dedup_dual_stack_and_nonroot() {
    use crate::monitor::parse_listening_ports;
    use serde_json::json;

    let ss_out = "\
__NB_PORTS_OS__=linux
__NB_PORTS_UID__=1000
__NB_PORTS_SS__
Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
tcp   LISTEN 0      128    0.0.0.0:22         0.0.0.0:*
tcp   LISTEN 0      128    [::]:22            [::]:*
tcp   LISTEN 0      511    0.0.0.0:80         0.0.0.0:*         users:((\"nginx\",pid=101,fd=6),(\"nginx\",pid=102,fd=6))
tcp   LISTEN 0      511    0.0.0.0:80         0.0.0.0:*         users:((\"nginx\",pid=103,fd=6))
tcp   LISTEN 0      511    [::]:80            [::]:*            users:((\"nginx\",pid=101,fd=7))
tcp   LISTEN 0      128    127.0.0.1:5432     0.0.0.0:*         users:((\"postgres\",pid=200,fd=5))
tcp   LISTEN 0      128    [::1]:5432         [::]:*            users:((\"postgres\",pid=200,fd=6))
tcp   LISTEN 0      128    [::]:8080          [::]:*            users:((\"caddy\",pid=300,fd=8))
udp   UNCONN 0      0      127.0.0.53%lo:53   0.0.0.0:*         users:((\"systemd-resolve\",pid=55,fd=12))
tcp   ESTAB  0      0      10.0.0.1:443       1.2.3.4:55555     users:((\"nginx\",pid=101,fd=9))
__NB_DONE__";

    let r = parse_listening_ports(ss_out);
    assert_eq!(r["supported"], json!(true));
    assert_eq!(r["source"], json!("ss"));
    assert_eq!(
        r["limitedPermission"],
        json!(true),
        "非 root 且 port 22 缺进程名"
    );
    let items = r["items"].as_array().unwrap();
    // 22 (dual-stack), 53 (udp), 80 (dual-stack, 3 pids), 5432 (dual-stack loopback), 8080 (single-stack tcp6)
    assert_eq!(items.len(), 5);
    assert_eq!(items[0]["port"], json!(22));
    assert_eq!(items[0]["dualStack"], json!(true));
    assert_eq!(items[0]["addr"], json!("0.0.0.0 / ::"));
    assert!(items[0]["process"].is_null());

    assert_eq!(items[1]["port"], json!(53));
    assert_eq!(items[1]["proto"], json!("udp"));
    assert_eq!(items[1]["addr"], json!("127.0.0.53"));
    assert_eq!(items[1]["scope"], json!("local"));

    assert_eq!(items[2]["port"], json!(80));
    assert_eq!(items[2]["dualStack"], json!(true));
    assert_eq!(items[2]["process"], json!("nginx"));
    assert_eq!(items[2]["pid"], json!(101));
    assert_eq!(items[2]["pidCount"], json!(3));

    assert_eq!(items[3]["port"], json!(5432));
    assert_eq!(items[3]["dualStack"], json!(true));
    assert_eq!(items[3]["addr"], json!("127.0.0.1 / ::1"));
    assert_eq!(items[3]["scope"], json!("local"));

    assert_eq!(items[4]["port"], json!(8080));
    assert_eq!(items[4]["dualStack"], json!(false));
    assert_eq!(items[4]["proto"], json!("tcp6"));
    assert_eq!(items[4]["addr"], json!("::"));
}

#[test]
fn parse_listening_ports_netstat_udp_missing_state_and_proc_endianness() {
    use crate::monitor::parse_listening_ports;
    use serde_json::json;

    // B3: Linux/BusyBox netstat -tulpn 中 UDP 行缺失 State 列，PID/Program 直接位于第 6 列
    let netstat_out = "\
__NB_PORTS_OS__=linux
__NB_PORTS_UID__=0
__NB_PORTS_NETSTAT__
Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name
tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN      888/sshd: /usr/sbin
udp        0      0 0.0.0.0:68              0.0.0.0:*                           412/dhclient
udp6       0      0 :::5353                 :::*                                510/avahi-daemon
tcp        0      0 10.0.0.1:22             10.0.0.2:55555          ESTABLISHED 999/sshd
__NB_DONE__";
    let r = parse_listening_ports(netstat_out);
    assert_eq!(r["source"], json!("netstat"));
    assert_eq!(r["limitedPermission"], json!(false));
    let items = r["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["port"], json!(22));
    assert_eq!(items[0]["process"], json!("sshd"));
    assert_eq!(items[1]["port"], json!(68));
    assert_eq!(items[1]["proto"], json!("udp"));
    assert_eq!(items[1]["process"], json!("dhclient"));
    assert_eq!(items[1]["pid"], json!(412));
    assert_eq!(items[2]["port"], json!(5353));
    assert_eq!(items[2]["proto"], json!("udp6"));
    assert_eq!(items[2]["addr"], json!("::"));
    assert_eq!(items[2]["process"], json!("avahi-daemon"));

    // B3: /proc/net/tcp & tcp6 4x32-bit 主机序解码验证
    let proc_out = "\
__NB_PORTS_OS__=linux
__NB_PORTS_UID__=0
__NB_PROC_ENDIAN__=le
__NB_PORTS_PROC__
__NB_PROC_TCP__
  sl  local_address rem_address   st tx_queue rx_queue
   0: 0100007F:0016 00000000:0000 0A 00000000:00000000
   1: 0100007F:1234 0100007F:9999 01 00000000:00000000
__NB_PROC_TCP6__
  sl  local_address                         remote_address                        st
   0: 00000000000000000000000001000000:0050 00000000000000000000000000000000:0000 0A
   1: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 0A
__NB_PROC_UDP__
  sl  local_address rem_address   st
   0: 00000000:0035 00000000:0000 07
__NB_PROC_UDP6__
__NB_DONE__";
    let rp = parse_listening_ports(proc_out);
    assert_eq!(rp["source"], json!("proc"));
    assert_eq!(
        rp["limitedPermission"],
        json!(true),
        "/proc/net 无法解析进程名须置 limitedPermission"
    );
    let pitems = rp["items"].as_array().unwrap();
    assert_eq!(pitems.len(), 4);
    assert_eq!(pitems[0]["port"], json!(22));
    assert_eq!(pitems[0]["addr"], json!("127.0.0.1"));
    assert_eq!(pitems[1]["port"], json!(53));
    assert_eq!(pitems[1]["proto"], json!("udp"));
    assert_eq!(pitems[2]["port"], json!(80));
    assert_eq!(pitems[2]["proto"], json!("tcp6"));
    assert_eq!(pitems[2]["addr"], json!("::1"));
    assert_eq!(pitems[3]["port"], json!(8080));
    assert_eq!(pitems[3]["addr"], json!("::ffff:127.0.0.1"));
}

#[test]
fn parse_listening_ports_darwin_lsof_windows_and_truncation() {
    use crate::monitor::parse_listening_ports;
    use serde_json::json;

    let lsof_out = "\
__NB_PORTS_OS__=darwin
__NB_PORTS_UID__=501
__NB_PORTS_LSOF__
COMMAND     PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
ControlCe   410 user   11u  IPv4 0x1234      0t0  TCP *:5000 (LISTEN)
node       1234 user   22u  IPv6 0x5678      0t0  TCP [::1]:3000 (LISTEN)
__NB_PORTS_LSOF_UDP__
mDNSRespo   180 user   10u  IPv4 0x9999      0t0  UDP *:5353
Chrome      900 user   30u  IPv4 0xaaaa      0t0  UDP 192.168.1.2:55123->8.8.8.8:443
__NB_DONE__";
    let rd = parse_listening_ports(lsof_out);
    assert_eq!(rd["source"], json!("lsof"));
    let ditems = rd["items"].as_array().unwrap();
    assert_eq!(ditems.len(), 3, "UDP 已连接流(->)必须被过滤");
    assert_eq!(ditems[0]["port"], json!(3000));
    assert_eq!(ditems[0]["proto"], json!("tcp6"));
    assert_eq!(ditems[0]["addr"], json!("::1"));
    assert_eq!(ditems[1]["port"], json!(5000));
    assert_eq!(ditems[2]["port"], json!(5353));
    assert_eq!(ditems[2]["proto"], json!("udp"));

    let win_out = "\
__NB_PORTS_OS__=windows\r\n\
__NB_PORTS_WIN__\r\n\
tcp|0.0.0.0|3389|1020|svchost\r\n\
tcp|::|3389|1020|svchost\r\n\
udp|127.0.0.1|5353|2040|chrome\r\n\
__NB_DONE__\r\n";
    let rw = parse_listening_ports(win_out);
    assert_eq!(rw["source"], json!("win_ps"));
    let witems = rw["items"].as_array().unwrap();
    assert_eq!(witems.len(), 2);
    assert_eq!(witems[0]["port"], json!(3389));
    assert_eq!(witems[0]["dualStack"], json!(true));
    assert_eq!(witems[0]["process"], json!("svchost"));

    // >200 端口上限截断
    let mut big = String::from("__NB_PORTS_OS__=linux\n__NB_PORTS_UID__=0\n__NB_PORTS_SS__\n");
    for p in 1000..1250 {
        big.push_str(&format!(
            "tcp LISTEN 0 128 0.0.0.0:{p} 0.0.0.0:* users:((\"svc\",pid=1,fd=3))\n"
        ));
    }
    big.push_str("__NB_DONE__\n");
    let rb = parse_listening_ports(&big);
    assert_eq!(rb["totalCount"], json!(250));
    assert_eq!(rb["truncated"], json!(true));
    assert_eq!(rb["items"].as_array().unwrap().len(), 200);
}

#[test]
fn monitor_extras_cache_clears_entries_cleanly() {
    let dir = std::env::temp_dir().join(format!("nb-mon-cache-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let store = std::sync::Arc::new(crate::config::Store::load_plain(dir.clone()));
    let ssh = std::sync::Arc::new(crate::ssh::SshService::new(store, Default::default()));
    assert_eq!(crate::monitor::cache::cache_entry_count_for_test(&ssh), 0);
    crate::monitor::clear_session_cache(&ssh, "nonexistent");
    assert_eq!(crate::monitor::cache::cache_entry_count_for_test(&ssh), 0);
    assert!(
        crate::monitor::cache::test_failure_cooldown_blocks_retry(),
        "P1 #6: 超时/失败结果必须受短冷却约束，但换代 epoch 立即失效"
    );
    let expired = std::time::Instant::now()
        .checked_sub(std::time::Duration::from_secs(1))
        .unwrap_or_else(std::time::Instant::now);
    assert!(
        crate::monitor::cache::remaining_budget(expired).is_none(),
        "P1 #8: 共享总预算耗尽后不得再发起二次探测"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn round1_sol_regression_disk_watchdog_incomplete_ports_fallthrough_endian_and_ipv6_zone() {
    use crate::monitor::{
        parse_disk_usage, parse_listening_ports, parse_listening_ports_with_truncation,
        DISK_USAGE_PROBE, PORTS_PROBE, WIN_PORTS_PS_SCRIPT,
    };
    use serde_json::json;

    // P1 #6: 无 timeout 时 POSIX 看门狗兜底 + RC 143(SIGTERM) 判超时
    assert!(DISK_USAGE_PROBE.contains("kill -TERM"));
    assert!(DISK_USAGE_PROBE.contains("kill -KILL"));
    assert!(DISK_USAGE_PROBE.contains("return 124"));
    let term_disk = "__NB_DISK_OS__=linux\n__NB_DISK_MOUNT__=/\n__NB_DU_RC__=143\n__NB_DONE__";
    assert_eq!(parse_disk_usage(term_disk)["timedOut"], json!(true));

    // P1 #8: 缺少 __NB_DONE__ 的截断磁盘输出绝不伪装为完整结果
    let cut_disk = "__NB_DISK_OS__=linux\n__NB_DISK_DU__\n100\t/var\n";
    assert_eq!(parse_disk_usage(cut_disk)["incomplete"], json!(true));

    // P1 #7: 端口探测失败自动回退下一级（Linux ss/netstat/proc，macOS TCP+UDP，Windows try/catch -> netstat -ano）
    assert!(PORTS_PROBE.contains("if [ $? -eq 0 ]; then"));
    assert!(PORTS_PROBE.contains("netstat -an -p udp"));
    assert!(WIN_PORTS_PS_SCRIPT.contains("try {"));
    assert!(WIN_PORTS_PS_SCRIPT.contains("netstat -ano"));

    // P1 #7: macOS bsd_netstat 同时解析 TCP LISTEN 与未连接 UDP (*.*)
    let bsd_ns = "\
__NB_PORTS_OS__=darwin
__NB_PORTS_UID__=501
__NB_PORTS_BSD_NETSTAT__
tcp4       0      0  *.22                   *.*                    LISTEN
udp4       0      0  *.5353                 *.*
udp4       0      0  192.168.1.5.55123      8.8.8.8.443
__NB_DONE__";
    let r_bsd = parse_listening_ports(bsd_ns);
    assert_eq!(r_bsd["source"], json!("bsd_netstat"));
    let bitems = r_bsd["items"].as_array().unwrap();
    assert_eq!(
        bitems.len(),
        2,
        "BSD netstat 必须包含 TCP LISTEN 与未连接 UDP，过滤已连接 UDP"
    );
    assert_eq!(bitems[0]["port"], json!(22));
    assert_eq!(bitems[1]["port"], json!(5353));
    assert_eq!(bitems[1]["proto"], json!("udp"));

    // P1 #8: SSH 截断标记传播与缺失 __NB_DONE__ 判不完整
    let incomplete_ports =
        "__NB_PORTS_OS__=linux\n__NB_PORTS_SS__\ntcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n";
    assert_eq!(
        parse_listening_ports_with_truncation(incomplete_ports, false)["incomplete"],
        json!(true),
        "非截断但缺 __NB_DONE__ 不得当作合法空列表"
    );
    let truncated_ports = "__NB_PORTS_OS__=linux\n__NB_PORTS_SS__\ntcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\ntcp LISTEN 0 128 0.0.0.0:80";
    let r_tr = parse_listening_ports_with_truncation(truncated_ports, true);
    assert_eq!(
        r_tr["truncated"],
        json!(true),
        "SSH 字节截断必须向上游透传 truncated=true"
    );
    assert_eq!(
        r_tr["items"].as_array().unwrap().len(),
        1,
        "截断末尾残行(port 80)必须丢弃"
    );

    // P1 #9: /proc/net 大小端自动适配 + 非 ASCII 畸形十六进制安全拒绝不 panic
    assert!(PORTS_PROBE.contains("__NB_PROC_ENDIAN__="));
    let proc_be = "\
__NB_PORTS_OS__=linux
__NB_PORTS_UID__=0
__NB_PROC_ENDIAN__=be
__NB_PORTS_PROC__
__NB_PROC_TCP__
  sl  local_address rem_address   st
   0: 7F000001:0016 00000000:0000 0A
   1: 非法汉字:0050 00000000:0000 0A
__NB_PROC_TCP6__
  sl  local_address                         remote_address                        st
   0: 00000000000000000000000000000001:0050 00000000000000000000000000000000:0000 0A
   1: 中文字符不会导致字节切片崩溃测试数据:01BB 00000000000000000000000000000000:0000 0A
__NB_DONE__";
    let r_be = parse_listening_ports(proc_be);
    let be_items = r_be["items"].as_array().unwrap();
    assert_eq!(be_items.len(), 2);
    assert_eq!(
        be_items[0]["addr"],
        json!("127.0.0.1"),
        "大端 IPv4 7F000001 -> 127.0.0.1"
    );
    assert_eq!(be_items[0]["port"], json!(22));
    assert_eq!(be_items[1]["addr"], json!("::1"), "大端 IPv6 -> ::1");
    assert_eq!(be_items[1]["port"], json!(80));

    // P2 #11: IPv6 保留 %iface 作用域（如 [fe80::1%eth0]:80）
    let ss_zone = "\
__NB_PORTS_OS__=linux
__NB_PORTS_UID__=0
__NB_PORTS_SS__
tcp LISTEN 0 128 [fe80::1%eth0]:80 [::]:* users:((\"nginx\",pid=42,fd=6))
__NB_DONE__";
    let r_zone = parse_listening_ports(ss_zone);
    let z_item = &r_zone["items"][0];
    assert_eq!(z_item["addr"], json!("fe80::1%eth0"));
    assert_eq!(z_item["copyAddr"], json!("fe80::1%eth0"));
    assert_eq!(z_item["proto"], json!("tcp6"));
}

#[test]
fn round2_sol_regression_windows_fallback_darwin_per_proto_timeout_k_and_endian_probe() {
    use crate::monitor::cache::{
        resolve_windows_fallback_outcome, should_try_windows_ports_fallback,
    };
    use crate::monitor::{
        parse_listening_ports, parse_listening_ports_with_truncation, DISK_USAGE_PROBE, PORTS_PROBE,
    };
    use serde_json::json;

    // P1 #1: Windows cmd.exe 拒绝 POSIX 语法（缺 __NB_PORTS_OS__= 与 __NB_DONE__）必须触发 WIN_PORTS_PROBE 回退，
    // 且 Windows 超时/不完整不得被 POSIX 假结果吞掉；真正的 Linux 截断输出不得误切 Windows 探针。
    let cmd_err = "'OS' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n";
    let parsed_cmd = parse_listening_ports_with_truncation(cmd_err, false);
    assert!(
        should_try_windows_ports_fallback(cmd_err, false, &parsed_cmd),
        "cmd.exe 语法报错必须进入 WIN_PORTS_PROBE 回退"
    );
    let linux_cut =
        "__NB_PORTS_OS__=linux\n__NB_PORTS_SS__\ntcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n";
    let parsed_linux_cut = parse_listening_ports_with_truncation(linux_cut, false);
    assert!(
        !should_try_windows_ports_fallback(linux_cut, false, &parsed_linux_cut),
        "已识别 Linux 的不完整输出不得误切 Windows 探针"
    );
    let (win_ok_res, remember_ok) = resolve_windows_fallback_outcome(
        parsed_cmd.clone(),
        true,
        Some(Ok(
            json!({ "supported": true, "incomplete": false, "items": [] }),
        )),
    );
    assert!(
        win_ok_res.is_ok() && remember_ok,
        "Windows 成功必须记住 use_win_probe"
    );
    let (win_err_res, remember_err) = resolve_windows_fallback_outcome(
        parsed_cmd.clone(),
        true,
        Some(Err("命令执行超时".to_string())),
    );
    let win_err_val = win_err_res.expect("Windows 超时应返回结构化可重试超时结果");
    assert_eq!(win_err_val["supported"], json!(true));
    assert_eq!(win_err_val["timedOut"], json!(true));
    assert_eq!(win_err_val["incomplete"], json!(true));
    assert!(!remember_err);
    let (win_inc_res, _) = resolve_windows_fallback_outcome(
        parsed_cmd.clone(),
        true,
        Some(Ok(
            json!({ "supported": true, "incomplete": true, "error": "不完整" }),
        )),
    );
    assert_eq!(win_inc_res.unwrap()["incomplete"], json!(true));
    let (win_budget_out, _) = resolve_windows_fallback_outcome(parsed_cmd, true, None);
    let budget_val = win_budget_out.expect("预算耗尽应返回结构化可重试超时结果");
    assert_eq!(budget_val["supported"], json!(true));
    assert_eq!(budget_val["timedOut"], json!(true));
    assert_eq!(budget_val["incomplete"], json!(true));

    // P1 #2: macOS 按 TCP/UDP 独立探测与回退（lsof TCP + bsd_netstat UDP 混拼），任一协议失败标 incomplete
    assert!(PORTS_PROBE.contains("TCP_OK=0; UDP_OK=0;"));
    assert!(PORTS_PROBE.contains("__NB_PORTS_LSOF_TCP__"));
    assert!(PORTS_PROBE.contains("__NB_PORTS_BSD_NETSTAT_UDP__"));
    assert!(PORTS_PROBE.contains("__NB_PORTS_INCOMPLETE__=darwin_partial"));
    let darwin_mixed = "\
__NB_PORTS_OS__=darwin
__NB_PORTS_UID__=501
__NB_PORTS_LSOF_TCP__
COMMAND     PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
nginx       100 user   10u  IPv4 0x1234      0t0  TCP *:80 (LISTEN)
__NB_PORTS_BSD_NETSTAT_UDP__
udp4       0      0  *.5353                 *.*
udp4       0      0  192.168.1.5.55123      8.8.8.8.443
__NB_DONE__";
    let r_mix = parse_listening_ports(darwin_mixed);
    assert_eq!(r_mix["source"], json!("lsof+bsd_netstat"));
    assert_eq!(r_mix["incomplete"], json!(false));
    let mitems = r_mix["items"].as_array().unwrap();
    assert_eq!(
        mitems.len(),
        2,
        "TCP(lsof) + 未连接 UDP(bsd_netstat) 必须同时保留"
    );
    assert_eq!(mitems[0]["port"], json!(80));
    assert_eq!(mitems[0]["process"], json!("nginx"));
    assert_eq!(mitems[1]["port"], json!(5353));
    assert_eq!(mitems[1]["proto"], json!("udp"));

    let darwin_partial = "\
__NB_PORTS_OS__=darwin
__NB_PORTS_LSOF_TCP__
nginx 100 user 10u IPv4 0x1 0t0 TCP *:80 (LISTEN)
__NB_PORTS_INCOMPLETE__=darwin_partial
__NB_DONE__";
    assert_eq!(
        parse_listening_ports(darwin_partial)["incomplete"],
        json!(true),
        "macOS 任一协议采集失败必须返回 incomplete，绝不静默遗漏"
    );

    // P1 #6: 原生 timeout 分支必须探测并启用 `-k 1`（TERM 后 1s 升级 KILL），不支持时回退看门狗
    assert!(DISK_USAGE_PROBE.contains("timeout -k 1 1 true"));
    assert!(DISK_USAGE_PROBE.contains("timeout -k 1 \"$SEC\" du"));
    assert!(!DISK_USAGE_PROBE.contains("timeout 12 du"));

    // P1 #7: 未知或缺失 /proc/net 字节序必须判 incomplete（绝不静默按小端解码破坏大端地址）
    let proc_unknown = "\
__NB_PORTS_OS__=linux
__NB_PORTS_UID__=0
__NB_PROC_ENDIAN__=unknown
__NB_PORTS_PROC__
__NB_PROC_TCP__
  sl  local_address rem_address   st
   0: 7F000001:0016 00000000:0000 0A
__NB_DONE__";
    assert_eq!(
        parse_listening_ports(proc_unknown)["incomplete"],
        json!(true),
        "unknown 字节序必须拒绝解析并返回 incomplete"
    );

    // P1 #7 实测 shell 字节序探测：模拟 od 失败 + uname -m 返回 s390x 时必须回退输出 be（而非默认 le）
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let fake_bin = std::env::temp_dir().join(format!("nb-endian-s390x-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&fake_bin);
        std::fs::create_dir_all(&fake_bin).unwrap();
        let fake_od = fake_bin.join("od");
        std::fs::write(&fake_od, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&fake_od, std::fs::Permissions::from_mode(0o755)).unwrap();
        let fake_uname = fake_bin.join("uname");
        std::fs::write(
            &fake_uname,
            "#!/bin/sh\nif [ \"$1\" = \"-m\" ]; then echo s390x; else echo Linux; fi\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_uname, std::fs::Permissions::from_mode(0o755)).unwrap();
        let script = r#"
ENDIAN="unknown";
if command -v od >/dev/null 2>&1 && command -v awk >/dev/null 2>&1; then
  V=$(printf '\1\0' | od -tu2 2>/dev/null | awk 'NR==1 && $2 ~ /^[0-9]+$/ {print $2+0}');
  if [ "$V" = "1" ]; then ENDIAN="le";
  elif [ "$V" = "256" ]; then ENDIAN="be"; fi;
fi;
if [ "$ENDIAN" = "unknown" ]; then
  case "$(uname -m 2>/dev/null)" in
    s390*|ppc|ppc64|sparc*|mips|mips64|m68k|hppa*|parisc*) ENDIAN="be";;
    x86_64|amd64|i?86|aarch64|arm*|ppc64le|mips*el|riscv*|loongarch*) ENDIAN="le";;
  esac;
fi;
echo "$ENDIAN"
"#;
        let orig_path = std::env::var("PATH").unwrap_or_default();
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .env("PATH", format!("{}:{}", fake_bin.display(), orig_path))
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(&fake_bin);
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            "be",
            "od 失败 + s390x 架构必须识别为 be，绝不静默退回 le"
        );
    }
}

#[test]
fn round3_sol_regression_win_encoded_cmd_darwin_double_fail_and_mips_ambiguous() {
    use crate::monitor::{
        parse_listening_ports, win_ports_probe_cmd, PORTS_PROBE, WIN_PORTS_PS_SCRIPT,
    };
    use base64::Engine as _;
    use serde_json::json;

    // P1 #1: Windows 探针走 -EncodedCommand（UTF-16LE Base64），免受外层 PowerShell 变量展开，
    // 且解码还原后与 WIN_PORTS_PS_SCRIPT 逐字一致；双失败返回 __NB_PORTS_INCOMPLETE__=windows_failed
    let cmd = win_ports_probe_cmd();
    let prefix = "powershell -NoLogo -NoProfile -NonInteractive -EncodedCommand ";
    assert!(
        cmd.starts_with(prefix),
        "Windows 探针必须走 -EncodedCommand"
    );
    let b64 = &cmd[prefix.len()..];
    assert!(
        !b64.contains('$') && !b64.contains('"'),
        "EncodedCommand 负载不得含未编码 shell 元字符"
    );
    let raw_bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .expect("valid base64");
    assert_eq!(raw_bytes.len() % 2, 0, "UTF-16LE 字节数必须为偶数");
    let u16s: Vec<u16> = raw_bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let decoded = String::from_utf16(&u16s).expect("valid utf-16le");
    assert_eq!(decoded, WIN_PORTS_PS_SCRIPT);
    assert!(decoded.contains("__NB_PORTS_INCOMPLETE__=windows_failed"));

    let win_both_failed = "\
__NB_PORTS_OS__=windows\r\n\
__NB_PORTS_INCOMPLETE__=windows_failed\r\n\
__NB_DONE__\r\n";
    let r_win_fail = parse_listening_ports(win_both_failed);
    assert_eq!(r_win_fail["supported"], json!(true));
    assert_eq!(r_win_fail["os"], json!("windows"));
    assert_eq!(r_win_fail["incomplete"], json!(true));

    // Round 4 P1 #1: MSYS (POSIX supported=false) + Windows windows_failed -> 保留可重试的 supported=true, incomplete=true
    let (msys_res, msys_remember) = crate::monitor::cache::resolve_windows_fallback_outcome(
        json!({ "supported": false }),
        false,
        Some(Ok(r_win_fail.clone())),
    );
    let msys_val = msys_res.expect("MSYS windows_failed 应返回可重试结构");
    assert_eq!(msys_val["supported"], json!(true));
    assert_eq!(msys_val["incomplete"], json!(true));
    assert!(msys_remember, "已识别为 Windows 应记住 use_win_probe");

    // 对比：真正的非 Windows（如 FreeBSD 无 powershell，未识别 os=windows）仍回落 POSIX supported=false
    let (bsd_res, bsd_remember) = crate::monitor::cache::resolve_windows_fallback_outcome(
        json!({ "supported": false }),
        false,
        Some(Ok(
            json!({ "supported": true, "incomplete": true, "error": "powershell: not found" }),
        )),
    );
    assert_eq!(bsd_res.unwrap()["supported"], json!(false));
    assert!(!bsd_remember);

    // P1 #2: macOS TCP 与 UDP 双失败输出 __NB_PORTS_INCOMPLETE__=darwin_failed（保持 supported=true, incomplete=true 可重试）
    assert!(PORTS_PROBE.contains("__NB_PORTS_INCOMPLETE__=darwin_failed"));
    let darwin_both_failed = "\
__NB_PORTS_OS__=darwin
__NB_PORTS_UID__=501
__NB_PORTS_INCOMPLETE__=darwin_failed
__NB_DONE__";
    let r_mac_fail = parse_listening_ports(darwin_both_failed);
    assert_eq!(r_mac_fail["supported"], json!(true));
    assert_eq!(r_mac_fail["incomplete"], json!(true));

    // Round 4 P2 #4 + Round 3 P1 #5: 直接执行生产级 PORTS_PROBE（PATH 垫片屏蔽 ss/netstat/od 并伪造 uname -m=mips64），
    // 验证真实探针在 od 失败 + mips64 下输出 __NB_PROC_ENDIAN__=unknown 并被解析器判 incomplete=true。
    #[cfg(target_os = "linux")]
    if std::path::Path::new("/proc/net/tcp").exists() {
        use std::os::unix::fs::PermissionsExt;
        let fake_bin =
            std::env::temp_dir().join(format!("nb-ports-probe-mips64-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&fake_bin);
        std::fs::create_dir_all(&fake_bin).unwrap();
        let write_shim = |name: &str, body: &str| {
            let p = fake_bin.join(name);
            std::fs::write(&p, body).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        write_shim("ss", "#!/bin/sh\nexit 1\n");
        write_shim("netstat", "#!/bin/sh\nexit 1\n");
        write_shim("od", "#!/bin/sh\nexit 1\n");
        write_shim(
            "uname",
            "#!/bin/sh\nif [ \"$1\" = \"-m\" ]; then echo mips64; else echo Linux; fi\n",
        );
        let orig_path = std::env::var("PATH").unwrap_or_default();
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(PORTS_PROBE)
            .env("PATH", format!("{}:{}", fake_bin.display(), orig_path))
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(&fake_bin);
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            stdout.contains("__NB_PROC_ENDIAN__=unknown"),
            "真实 PORTS_PROBE 在 mips64 + od 失败时必须输出 unknown，实际输出: {stdout}"
        );
        let parsed = parse_listening_ports(&stdout);
        assert_eq!(parsed["supported"], json!(true));
        assert_eq!(
            parsed["incomplete"],
            json!(true),
            "mips64 + od 失败必须判 incomplete"
        );
    }

    // Round 5 P1 #1 & #2: 缺 __NB_DONE__ 时保留已识别 os="windows"；win_probe_epoch 跨不完整重试持久化；
    // failed df (supported=true, usedBytes=null) 走 10s 失败短冷却绝不入 300s 成功缓存。
    let cut_win = crate::monitor::parse_listening_ports_with_truncation(
        "__NB_PORTS_OS__=windows\r\n__NB_PORTS_WIN__\r\n",
        false,
    );
    assert_eq!(cut_win["supported"], json!(true));
    assert_eq!(cut_win["os"], json!("windows"));
    assert_eq!(cut_win["incomplete"], json!(true));
    assert!(
        crate::monitor::cache::test_round5_win_probe_epoch_and_null_used_bytes_cooldown(),
        "Round 5: MSYS win_probe_epoch 须跨不完整重试保持且 usedBytes=null 须走短冷却而非 300s TTL"
    );

    // Round 6 P1 #1: MSYS/MINGW/CYGWIN 识别 __NB_PORTS_OS__=windows，首次 Windows 回退超时须返回可重试
    // supported=true, timedOut=true, incomplete=true 并记住 win_probe_epoch，绝不退回 POSIX supported=false；
    // 而真正的 FreeBSD（非 Windows 且 powershell 立即返回非超时错误）仍返回 POSIX supported=false。
    assert!(PORTS_PROBE.contains("MINGW*|MSYS*|CYGWIN*)"));
    let msys_posix =
        parse_listening_ports("__NB_PORTS_OS__=windows\n__NB_PORTS_UNSUPPORTED__\n__NB_DONE__\n");
    assert_eq!(msys_posix["supported"], json!(false));
    assert_eq!(msys_posix["os"], json!("windows"));
    let (msys_to, msys_to_rem) = crate::monitor::cache::resolve_windows_fallback_outcome(
        msys_posix,
        false,
        Some(Err("命令执行超时".to_string())),
    );
    let msys_to_val = msys_to.expect("MSYS 首次 Windows 超时须返回可重试结构");
    assert_eq!(msys_to_val["supported"], json!(true));
    assert_eq!(msys_to_val["timedOut"], json!(true));
    assert_eq!(msys_to_val["incomplete"], json!(true));
    assert!(msys_to_rem, "MSYS 已识别 Windows，应记住 win_probe_epoch");

    let (freebsd_not_found, freebsd_rem) = crate::monitor::cache::resolve_windows_fallback_outcome(
        json!({ "supported": false, "os": null }),
        false,
        Some(Err("powershell: command not found (exit 127)".to_string())),
    );
    assert_eq!(freebsd_not_found.unwrap()["supported"], json!(false));
    assert!(!freebsd_rem);

    // Round 7 P1 #1 & P2 #2: WIN_PROBE 也走 -EncodedCommand 解码一致，且端口超时/不完整保留结构化负载并受 3s 冷却约束
    let metrics_cmd = crate::monitor::win_probe_cmd();
    assert!(
        metrics_cmd.starts_with(prefix),
        "WIN_PROBE 也应走 -EncodedCommand 兼容 MSYS/PowerShell"
    );
    let m_raw = base64::engine::general_purpose::STANDARD
        .decode(&metrics_cmd[prefix.len()..])
        .expect("valid base64");
    let m_u16: Vec<u16> = m_raw
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    assert_eq!(
        String::from_utf16(&m_u16).unwrap(),
        crate::monitor::WIN_PROBE_SCRIPT
    );
    assert!(
        crate::monitor::cache::test_ports_incomplete_preserves_structured_payload_under_cooldown(),
        "Round 7 P2: 端口超时/不完整必须保留 supported=true, timedOut=true, incomplete=true 且受短冷却约束"
    );

    // Carbon Final P1 #2: Windows cmd.exe/PowerShell 拒绝 POSIX 磁盘探针（非零退出 + 非空报错 + 无协议标记）
    // 必须返回 supported=false；而 0 字节骤断或已输出 __NB_DISK_OS__= 的截断必须保留 incomplete=true。
    let win_disk_reject = crate::monitor::cache::classify_disk_exec_output(
        1,
        "'run_du' is not recognized as an internal or external command.\r\n",
        false,
    );
    assert_eq!(win_disk_reject["supported"], json!(false));
    let empty_drop = crate::monitor::cache::classify_disk_exec_output(1, "", false);
    assert_eq!(empty_drop["supported"], json!(true));
    assert_eq!(empty_drop["incomplete"], json!(true));
    let partial_linux = crate::monitor::cache::classify_disk_exec_output(
        1,
        "__NB_DISK_OS__=linux\n__NB_DISK_DU__\n",
        false,
    );
    assert_eq!(partial_linux["supported"], json!(true));
    assert_eq!(partial_linux["incomplete"], json!(true));
}

#[test]
fn issue1_disk_probe_mountinfo_isolation_partial_timeout_and_dynamic_ttl() {
    use crate::monitor::{parse_disk_usage, DISK_USAGE_PROBE};
    use serde_json::json;

    // 1) 探针必须弃用 ionice -c 3、使用 mountinfo 剔除子挂载点、包含隐藏目录枚举与闭合 fd 看门狗；
    //    且纯字符串过滤（$MNTS/伪目录/PASS）与不跟随软链的 [ -L "$d" ] 必须早于 [ -d "$d" ] 防止假死挂载点阻塞 stat()
    assert!(!DISK_USAGE_PROBE.contains("ionice -c 3"));
    assert!(DISK_USAGE_PROBE.contains("ionice -c 2 -n 7"));
    assert!(DISK_USAGE_PROBE.contains("/proc/self/mountinfo"));
    assert!(DISK_USAGE_PROBE.contains(".[!.]*"));
    assert!(DISK_USAGE_PROBE.contains("mnt|media|Users|Library|Applications|Volumes"));
    assert!(DISK_USAGE_PROBE.contains("__NB_DU_TIMEOUT_DIR__="));
    assert!(DISK_USAGE_PROBE.contains("</dev/null >/dev/null 2>&1"));
    let pos_mnts = DISK_USAGE_PROBE
        .find("case \"${NL}${MNTS}${NL}\"")
        .expect("MNTS filter present");
    let pos_link = DISK_USAGE_PROBE
        .find("[ -L \"$d\" ] && continue;")
        .expect("-L check present");
    let pos_dir = DISK_USAGE_PROBE
        .find("[ -d \"$d\" ] || continue;")
        .expect("-d check present");
    assert!(
        pos_mnts < pos_link && pos_link < pos_dir,
        "必须先完成 $MNTS 字符串过滤、再 lstat(-L) 跳软链、最后才 stat(-d)"
    );

    // 1b) Linux 实机执行 scan_root_dirs（依赖宿主机 /proc/self/mountinfo 或 /proc/mounts，故仅在 Linux 运行）：
    //     验证隐藏 .snapshots 被扫、软链与慢目录后置、$MNTS 子挂载点零遍历
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::symlink;
        let tmp = std::env::temp_dir().join(format!("nb-disk-scan-linux-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("etc")).unwrap();
        std::fs::create_dir_all(tmp.join(".snapshots")).unwrap();
        std::fs::create_dir_all(tmp.join("var")).unwrap();
        std::fs::create_dir_all(tmp.join("nas")).unwrap();
        std::fs::write(tmp.join("etc/a"), vec![0u8; 4096]).unwrap();
        std::fs::write(tmp.join(".snapshots/b"), vec![0u8; 4096]).unwrap();
        std::fs::write(tmp.join("var/c"), vec![0u8; 4096]).unwrap();
        std::fs::write(tmp.join("nas/d"), vec![0u8; 4096]).unwrap();
        symlink(tmp.join("var"), tmp.join("bin_link")).unwrap();

        let defs_end = DISK_USAGE_PROBE
            .find("OS=$(uname -s")
            .expect("probe helper defs");
        let helper_defs = &DISK_USAGE_PROBE[..defs_end];
        let tmp_str = tmp.to_string_lossy();
        let script = format!(
            "{helper_defs}\nDU_OPT='-s'; PFX='';\n\
             awk() {{ printf '%s\\n' \"{tmp_str}/nas\"; }}\n\
             run_du_dir() {{ printf '4\\t%s\\n' \"$2\"; return 0; }}\n\
             scan_root_dirs \"{tmp_str}\" \"linux\"\n"
        );
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(&script)
            .output()
            .expect("run sh scan test");
        let stdout = String::from_utf8_lossy(&out.stdout);
        let scanned: Vec<&str> = stdout
            .lines()
            .filter_map(|l| {
                l.split_once('\t')
                    .map(|(_, p)| p.rsplit('/').next().unwrap_or(p))
            })
            .collect();
        assert!(scanned.contains(&"etc"), "常规快目录须被扫描: {stdout}");
        assert!(
            scanned.contains(&".snapshots"),
            "隐藏目录须被扫描: {stdout}"
        );
        assert!(scanned.contains(&"var"), "慢目录须被扫描: {stdout}");
        assert!(
            !scanned.contains(&"nas"),
            "MNTS 子挂载点绝不得被扫描: {stdout}"
        );
        assert!(
            !scanned.contains(&"bin_link"),
            "顶级软链绝不得被扫描: {stdout}"
        );
        let idx_etc = scanned.iter().position(|&x| x == "etc").unwrap();
        let idx_var = scanned.iter().position(|&x| x == "var").unwrap();
        assert!(
            idx_etc < idx_var,
            "快目录 etc 必须在慢目录 var 之前扫描: {scanned:?}"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    // 1c) 跨 Unix（含 macOS）实机执行 scan_root_dirs darwin 分支：通过 stat() 桩验证不同设备号子挂载点与软链跳过
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let tmp = std::env::temp_dir().join(format!("nb-disk-scan-darwin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("etc")).unwrap();
        std::fs::create_dir_all(tmp.join(".snapshots")).unwrap();
        std::fs::create_dir_all(tmp.join("Users")).unwrap();
        std::fs::create_dir_all(tmp.join("ext_vol")).unwrap();
        symlink(tmp.join("Users"), tmp.join("user_link")).unwrap();

        let defs_end = DISK_USAGE_PROBE
            .find("OS=$(uname -s")
            .expect("probe helper defs");
        let helper_defs = &DISK_USAGE_PROBE[..defs_end];
        let tmp_str = tmp.to_string_lossy();
        let script = format!(
            "{helper_defs}\nDU_OPT='-s'; PFX='';\n\
             stat() {{ if [ \"$3\" = \"{tmp_str}/ext_vol\" ]; then echo 999; else echo 100; fi; }}\n\
             run_du_dir() {{ printf '4\\t%s\\n' \"$2\"; return 0; }}\n\
             scan_root_dirs \"{tmp_str}\" \"darwin\"\n"
        );
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(&script)
            .output()
            .expect("run sh darwin scan test");
        let stdout = String::from_utf8_lossy(&out.stdout);
        let scanned: Vec<&str> = stdout
            .lines()
            .filter_map(|l| {
                l.split_once('\t')
                    .map(|(_, p)| p.rsplit('/').next().unwrap_or(p))
            })
            .collect();
        assert!(scanned.contains(&"etc"), "darwin 快目录须被扫描: {stdout}");
        assert!(
            scanned.contains(&".snapshots"),
            "darwin 隐藏目录须被扫描: {stdout}"
        );
        assert!(
            scanned.contains(&"Users"),
            "darwin 慢目录须被扫描: {stdout}"
        );
        assert!(
            !scanned.contains(&"ext_vol"),
            "darwin 异设备子挂载点绝不得被扫描: {stdout}"
        );
        assert!(
            !scanned.contains(&"user_link"),
            "darwin 顶级软链绝不得被扫描: {stdout}"
        );
        let idx_etc = scanned.iter().position(|&x| x == "etc").unwrap();
        let idx_users = scanned.iter().position(|&x| x == "Users").unwrap();
        assert!(
            idx_etc < idx_users,
            "快目录 etc 必须在慢目录 Users 之前扫描: {scanned:?}"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    // 2) 单目录超时（/var）时保留其余已扫目录（含隐藏 /.snapshots），返回 timedOut=false、ttlMs=60000
    let partial_timeout = "\
__NB_DISK_OS__=linux
__NB_DISK_MOUNT__=/
__NB_DISK_UID__=0
__NB_DISK_DF__
/dev/vda1 104857600 62914560 41943040 60% /
__NB_DISK_DU__
10485760\t/usr
5242880\t/home
2097152\t/.snapshots
__NB_DU_TIMEOUT_DIR__=/var
__NB_DU_RC__=0
__NB_DONE__";
    let r = parse_disk_usage(partial_timeout);
    assert_eq!(r["supported"], json!(true));
    assert_eq!(r["timedOut"], json!(false));
    assert_eq!(r["partial"], json!(true));
    assert_eq!(r["ttlMs"], json!(60_000));
    assert_eq!(r["timedOutDirs"], json!(["/var"]));
    let paths: Vec<&str> = r["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| it["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, vec!["/usr", "/home", "/.snapshots"]);

    // 3) 完整成功返回 ttlMs=300000 且 timedOutDirs 为空
    let full_ok = "\
__NB_DISK_OS__=linux
__NB_DISK_MOUNT__=/
__NB_DISK_UID__=0
__NB_DISK_DF__
/dev/vda1 104857600 20971520 83886080 20% /
__NB_DISK_DU__
10485760\t/usr
__NB_DU_RC__=0
__NB_DONE__";
    let ok = parse_disk_usage(full_ok);
    assert_eq!(ok["timedOut"], json!(false));
    assert_eq!(ok["ttlMs"], json!(300_000));
    assert_eq!(ok["timedOutDirs"], json!([]));

    // 4) 全部目录超时且 0 有效目录产出时必须返回 timedOut=true
    let all_timeout = "\
__NB_DISK_OS__=linux
__NB_DISK_MOUNT__=/
__NB_DISK_UID__=0
__NB_DISK_DF__
/dev/vda1 104857600 62914560 41943040 60% /
__NB_DISK_DU__
__NB_DU_TIMEOUT_DIR__=/var
__NB_DU_TIMEOUT_DIR__=/home
__NB_DU_RC__=0
__NB_DONE__";
    let bad = parse_disk_usage(all_timeout);
    assert_eq!(bad["timedOut"], json!(true));
    assert_eq!(bad["timedOutDirs"], json!(["/home", "/var"]));
}

#[test]
fn issue2_ports_docker_container_nonroot_ranges_dualstack_and_isolation() {
    use crate::monitor::{parse_listening_ports, PORTS_PROBE};
    use serde_json::json;

    // 探针包含 2s 硬限时容器采集段且兼容 docker/podman 与 head -n 300 限长
    assert!(PORTS_PROBE.contains("__NB_PORTS_CONTAINERS__"));
    assert!(PORTS_PROBE.contains("head -n 300"));
    assert!(PORTS_PROBE.contains("podman ps"));

    // 覆盖：
    // - 非 root (UID=1000) 下 ss 无 users:(...) 仍能通过容器映射识别且不误报 limitedPermission；
    // - 1:1 端口段 6000-6005 (含 ::: 无方括号 IPv6) 双栈合并；
    // - N:1 端口段 8000-8002->80/tcp 正确算得 containerPort=80；
    // - 超大端口段 1-65535 O(1) 不展开爆内存；
    // - 容器 A 绑 127.0.0.1:8080、容器 B 绑 [::1]:8080 不发生错误双栈合并；
    // - 纯 EXPOSE 22/tcp 不误绑宿主机原生 sshd；
    let sample = "\
__NB_PORTS_OS__=linux
__NB_PORTS_UID__=1000
__NB_PORTS_SS__
tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:((\"sshd\",pid=875,fd=3))
tcp LISTEN 0 4096 0.0.0.0:6002 0.0.0.0:*
tcp LISTEN 0 4096 [::]:6002 [::]:*
tcp LISTEN 0 4096 0.0.0.0:8001 0.0.0.0:* users:((\"docker-proxy\",pid=2001,fd=4))
tcp LISTEN 0 4096 127.0.0.1:8080 0.0.0.0:* users:((\"docker-proxy\",pid=2002,fd=4))
tcp LISTEN 0 4096 [::1]:8080 [::]:* users:((\"docker-proxy\",pid=2003,fd=4))
udp UNCONN 0 0 0.0.0.0:45000 0.0.0.0:* users:((\"rootlesskit\",pid=2004,fd=5))
__NB_PORTS_CONTAINERS__
relay-node\tghcr.io/org/relay:v2\t0.0.0.0:6000-6005->6000-6005/tcp, :::6000-6005->6000-6005/tcp, 22/tcp
edge-gw\tnginx:alpine\t0.0.0.0:8000-8002->80/tcp
app-v4\tapp:v4\t127.0.0.1:8080->3000/tcp
app-v6\tapp:v6\t[::1]:8080->4000/tcp
media-rtc\tlivekit:latest\t0.0.0.0:1-65535->1-65535/udp
__NB_DONE__";

    let res = parse_listening_ports(sample);
    assert_eq!(res["supported"], json!(true));
    assert_eq!(res["incomplete"], json!(false));
    assert_eq!(
        res["limitedPermission"],
        json!(false),
        "所有无进程名行已由容器识别，不应误报 limitedPermission"
    );

    let items = res["items"].as_array().unwrap();
    // port 22 原生 sshd 不得被纯 EXPOSE 22/tcp 污染
    let p22 = items.iter().find(|it| it["port"] == json!(22)).unwrap();
    assert_eq!(p22["process"], json!("sshd"));
    assert!(p22.get("containerName").is_none());

    // port 6002: 非 root 无 process，但双栈正确合并且识别为 relay-node:6002
    let p6002 = items.iter().find(|it| it["port"] == json!(6002)).unwrap();
    assert_eq!(p6002["dualStack"], json!(true));
    assert_eq!(p6002["addr"], json!("0.0.0.0 / ::"));
    assert_eq!(p6002["containerName"], json!("relay-node"));
    assert_eq!(p6002["containerPort"], json!(6002));
    assert_eq!(p6002["containerImage"], json!("ghcr.io/org/relay:v2"));

    // port 8001: N:1 映射 8000-8002->80/tcp，containerPort 必须为 80 而非 81
    let p8001 = items.iter().find(|it| it["port"] == json!(8001)).unwrap();
    assert_eq!(p8001["containerName"], json!("edge-gw"));
    assert_eq!(p8001["containerPort"], json!(80));

    // port 8080: 两个不同容器分绑 127.0.0.1 与 ::1，绝不能误合并为双栈
    let p8080s: Vec<&serde_json::Value> = items
        .iter()
        .filter(|it| it["port"] == json!(8080))
        .collect();
    assert_eq!(p8080s.len(), 2);
    assert!(p8080s.iter().all(|it| it["dualStack"] == json!(false)));
    assert!(p8080s.iter().any(|it| it["addr"] == json!("127.0.0.1")
        && it["containerName"] == json!("app-v4")
        && it["containerPort"] == json!(3000)));
    assert!(p8080s.iter().any(|it| it["addr"] == json!("::1")
        && it["containerName"] == json!("app-v6")
        && it["containerPort"] == json!(4000)));

    // port 45000: 超大 1-65535 UDP 段 + rootlesskit 代理进程准确识别
    let p45000 = items.iter().find(|it| it["port"] == json!(45000)).unwrap();
    assert_eq!(p45000["containerName"], json!("media-rtc"));
    assert_eq!(p45000["containerPort"], json!(45000));
}
