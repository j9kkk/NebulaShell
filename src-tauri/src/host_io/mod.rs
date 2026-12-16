//! 主机导入文件的解析与校验。
//!
//! 导入失败必须可解释:用户要能看到「第 X 行、字段 Y、原因 Z」,而不是一句
//! 「导入失败」。这一层只做纯文本/JSON 处理,不碰 Store,方便单测。
//!
//! 三条硬规则:
//! 1. 编码:UTF-8(可带 BOM)/ UTF-16 LE / UTF-16 BE 都能读;其它编码给出明确提示。
//! 2. 上限:单文件 16 MiB、单次 10000 台。超限直接拒绝并说明大小/数量,不做半截导入。
//! 3. 全量回滚:任何一行不合法就整份文件不写盘,并一次性列出所有问题行。

use serde_json::{json, Value};
use std::collections::HashMap;

mod decode;
mod ssh_config;
mod validate;
mod validate_keys;
mod xshell;

pub use decode::*;
pub use ssh_config::*;
pub use validate::*;
pub use validate_keys::*;
pub use xshell::*;

use decode::file_name;
use ssh_config::{assign_ssh_ids, collect_ssh_aliases, parse_ssh_blocks, ssh_blocks_to_hosts};

/// 单次导入文件字节上限(导出 5000 台主机约 2–3 MB,16 MiB 留足余量)。
pub const MAX_IMPORT_BYTES: usize = 16 * 1024 * 1024;
/// 单次导入主机数量上限(与界面方案 D9/F-16 的 5000 台一致)。
pub const MAX_IMPORT_HOSTS: usize = 5_000;

// ===========================================================================
// 第三方配置适配器:~/.ssh/config(OpenSSH)与 Xshell .xsh
//
// 适配器只做「第三方格式 → Nebula v4 主机文档」的转换,转换结果再走同一条
// 预检/落盘管线(validate_items、冲突决策、整批原子回滚全部复用)。因此这里
// 绝不自己写盘、也不自己判断冲突,只负责把配置读成标准主机数组 + 非阻塞提示。
// ===========================================================================

/// 导入来源格式。`format` 会随预检响应回给前端做来源提示。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportFormat {
    Nebula,
    SshConfig,
    Xshell,
}

impl ImportFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            ImportFormat::Nebula => "nebula",
            ImportFormat::SshConfig => "ssh_config",
            ImportFormat::Xshell => "xshell",
        }
    }
}

/// 一次适配的产物:交回给 `inspect_hosts_detailed` / `apply_hosts_with` 的文本、
/// 来源格式、非阻塞提示,以及把预检与落盘钉在一起的指纹。
pub struct AdaptedSource {
    /// 待解析文本:Nebula 备份原样透传;第三方配置是转换后的 v4 文档 JSON。
    pub text: String,
    pub format: ImportFormat,
    pub warnings: Vec<String>,
    pub digest: String,
    pub bytes: usize,
    pub paths: Vec<String>,
    /// 透传(Nebula 备份):口令块与凭据只存在于原始文件里,不能重新序列化。
    pub passthrough: bool,
}

/// 本机 `~/.ssh/config` 的绝对路径;没有这个文件就给出可执行的提示。
pub fn default_ssh_config_path() -> Result<String, String> {
    let home = dirs::home_dir().ok_or("找不到用户主目录,请手动选择 OpenSSH 配置文件")?;
    let p = home.join(".ssh").join("config");
    if !p.is_file() {
        return Err(format!(
            "没有找到本机 OpenSSH 配置:{}(可以用「选择文件」手动指定)",
            p.display()
        ));
    }
    Ok(p.to_string_lossy().to_string())
}

/// 按扩展名 + 内容嗅探判定格式(第三方配置没有统一扩展名)。
pub fn import_format_of(path: &str, text: &str) -> ImportFormat {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".xsh") || lower.ends_with(".xshx") {
        return ImportFormat::Xshell;
    }
    if lower.ends_with(".json") {
        return ImportFormat::Nebula;
    }
    let head = strip_bom(text).trim_start();
    if head.starts_with('{') || head.starts_with('[') {
        ImportFormat::Nebula
    } else {
        ImportFormat::SshConfig
    }
}

/// 读一批文件并适配成统一文档。单文件 Nebula 备份原样透传(与旧行为逐字节一致),
/// 第三方配置可以多选并在一次预检里合并(跳板链跨文件也能接上)。
pub fn adapt_paths(paths: &[String]) -> Result<AdaptedSource, String> {
    if paths.is_empty() {
        return Err("请选择要导入的文件".to_string());
    }
    let mut sources = Vec::new();
    for p in paths {
        sources.push((p.clone(), read_import_source(p)?));
    }
    let formats: Vec<ImportFormat> = sources
        .iter()
        .map(|(p, s)| import_format_of(p, &s.text))
        .collect();
    let bytes: usize = sources.iter().map(|(_, s)| s.bytes_len()).sum();
    let single_digest = if sources.len() == 1 {
        sources[0].1.digest.clone()
    } else {
        let joined: String = sources
            .iter()
            .map(|(p, s)| format!("{}\n{}\n", p, s.digest))
            .collect();
        digest_of(joined.as_bytes())
    };

    // Nebula 备份带加密凭据块,合并不了 —— 也不该悄悄丢掉别人的凭据。
    if formats.contains(&ImportFormat::Nebula) {
        if sources.len() > 1 {
            return Err(
                "Nebula JSON 备份一次只能导入一个文件(凭据块无法合并),请分开导入".to_string(),
            );
        }
        let (path, src) = sources.pop().unwrap();
        return Ok(AdaptedSource {
            text: src.text,
            format: ImportFormat::Nebula,
            warnings: Vec::new(),
            digest: single_digest,
            bytes,
            paths: vec![path],
            passthrough: true,
        });
    }

    let prefix_ids = sources.len() > 1;
    let mut items: Vec<Value> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    // format 取第一个文件的格式(混合多选时前端只按它显示来源标签,文件名/行级
    // 提示仍然逐文件给出)。
    let format = formats[0];
    let push_warn = |w: Vec<String>, warnings: &mut Vec<String>| {
        for line in w {
            if !warnings.iter().any(|x| x == &line) {
                warnings.push(line);
            }
        }
    };

    // Xshell 的 group 来自目录层级:先算所有文件的公共根目录,再取相对目录。
    let xsh_dirs: Vec<std::path::PathBuf> = sources
        .iter()
        .zip(formats.iter())
        .filter(|(_, f)| **f == ImportFormat::Xshell)
        .map(|((p, _), _)| {
            std::path::Path::new(p)
                .parent()
                .map(|d| d.to_path_buf())
                .unwrap_or_default()
        })
        .collect();
    let common = common_dir(&xsh_dirs);
    // 单文件或同目录多选:取直接父目录名(排除 Sessions/Desktop/tmp 等顶层目录);
    // 跨目录多选:取相对公共父目录的层级路径。
    let mut distinct_xsh_dirs: Vec<std::path::PathBuf> = Vec::new();
    for d in xsh_dirs.iter().filter(|d| !d.as_os_str().is_empty()) {
        if !distinct_xsh_dirs.contains(d) {
            distinct_xsh_dirs.push(d.clone());
        }
    }
    let single_xsh_dir = distinct_xsh_dirs.len() <= 1;
    let mut any_xsh = false;

    // 多选 OpenSSH 配置时先把所有文件的 alias → importSourceId 汇总,这样
    // ProxyJump 的跳板引用可以跨文件接上(单文件时就是本文件的映射)。
    let mut ssh_global_ids: HashMap<String, String> = HashMap::new();
    let mut ssh_pre: HashMap<
        usize,
        (
            Vec<SshBlock>,
            Vec<String>,
            Vec<String>,
            HashMap<String, String>,
        ),
    > = HashMap::new();
    for (idx, (path, src)) in sources.iter().enumerate() {
        if import_format_of(path, &src.text) != ImportFormat::SshConfig {
            continue;
        }
        let id_prefix = if prefix_ids {
            format!("f{}-", idx + 1)
        } else {
            String::new()
        };
        let (blocks, parse_w) = parse_ssh_blocks(&src.text);
        let aliases = collect_ssh_aliases(&blocks);
        let id_of = assign_ssh_ids(&aliases, &id_prefix);
        for (alias, id) in &id_of {
            ssh_global_ids
                .entry(alias.clone())
                .or_insert_with(|| id.clone());
        }
        ssh_pre.insert(idx, (blocks, parse_w, aliases, id_of));
    }

    for (idx, (path, src)) in sources.iter().enumerate() {
        let fmt = import_format_of(path, &src.text);
        let id_prefix = if prefix_ids {
            format!("f{}-", idx + 1)
        } else {
            String::new()
        };
        match fmt {
            ImportFormat::Nebula => unreachable!("Nebula 备份已在上面单独处理"),
            ImportFormat::SshConfig => {
                let (blocks, parse_w, aliases, id_of) =
                    ssh_pre.remove(&idx).expect("SshConfig 已在预计算阶段解析");
                let (mut got, gen_w) =
                    ssh_blocks_to_hosts(&blocks, &aliases, &id_of, &ssh_global_ids);
                let mut w = parse_w;
                w.extend(gen_w);
                if got.is_empty() {
                    w.push(format!(
                        "「{}」里没有可直接导入的主机(只含通配符/空块),已跳过",
                        file_name(path)
                    ));
                }
                items.append(&mut got);
                push_warn(w, &mut warnings);
            }
            ImportFormat::Xshell => {
                any_xsh = true;
                let dir = std::path::Path::new(path)
                    .parent()
                    .map(|d| d.to_path_buf())
                    .unwrap_or_default();
                let group = if single_xsh_dir {
                    dir_group_name(&dir)
                } else {
                    group_of(&dir, common.as_deref())
                };
                let (mut got, w) = xsh_hosts(path, &src.text, group.as_deref(), &id_prefix);
                items.append(&mut got);
                push_warn(w, &mut warnings);
            }
        }
    }

    if any_xsh {
        // 需求里点名要有的提示:离线解不开 Xshell 的加密口令。
        warnings.push("Xshell 加密密码与私钥口令无法离线解密，导入后请补填凭据".to_string());
    }
    if items.is_empty() {
        let detail = if warnings.is_empty() {
            String::new()
        } else {
            format!(":{}", warnings.join(";"))
        };
        return Err(format!("没有可导入的主机{}", detail));
    }
    let doc = json!({ "version": 4, "hosts": items });
    Ok(AdaptedSource {
        text: serde_json::to_string(&doc).map_err(|e| format!("生成导入文档失败:{}", e))?,
        format,
        warnings,
        digest: single_digest,
        bytes,
        paths: paths.to_vec(),
        passthrough: false,
    })
}

fn common_dir(dirs: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    let mut iter = dirs.iter().filter(|d| !d.as_os_str().is_empty());
    let first = iter.next()?.clone();
    let mut common: Vec<std::ffi::OsString> = first
        .components()
        .map(|c| c.as_os_str().to_os_string())
        .collect();
    for dir in iter {
        let parts: Vec<std::ffi::OsString> = dir
            .components()
            .map(|c| c.as_os_str().to_os_string())
            .collect();
        let keep = common
            .iter()
            .zip(parts.iter())
            .take_while(|(a, b)| a == b)
            .count();
        common.truncate(keep);
    }
    if common.is_empty() {
        return None;
    }
    let mut out = std::path::PathBuf::new();
    for part in common {
        out.push(part);
    }
    Some(out)
}

/// 目录相对公共根的那一段就是分组(顶层文件没有分组 → None)。
fn group_of(dir: &std::path::Path, common: Option<&std::path::Path>) -> Option<String> {
    let base = common?;
    let rel = dir.strip_prefix(base).ok()?;
    let text = rel.to_string_lossy().replace('\\', "/");
    let text = text.trim_matches('/').to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// 单文件/同目录多选 Xshell 导入时的分组:取直接父目录名,
/// 但 Sessions/Desktop/Downloads/tmp 这类顶层/临时/盘根目录不算分组。
fn dir_group_name(dir: &std::path::Path) -> Option<String> {
    let name = dir.file_name()?.to_string_lossy().to_string();
    let lower = name.to_ascii_lowercase();
    const EXCLUDED: &[&str] = &["sessions", "desktop", "downloads", "tmp", "temp"];
    if name.is_empty() || EXCLUDED.contains(&lower.as_str()) {
        None
    } else {
        Some(name)
    }
}
