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
