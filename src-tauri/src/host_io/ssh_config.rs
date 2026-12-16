use serde_json::{json, Value};
use std::collections::HashMap;

/// `IdentityFile ~/.ssh/id_x` 这类值:导入期做一次 `~` 展开校验。
pub fn expand_home(value: &str) -> String {
    if let Some(rest) = value.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().to_string();
        }
    }
    value.to_string()
}

pub(super) fn unquote(value: &str) -> String {
    let v = value.trim();
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        v[1..v.len() - 1].to_string()
    } else {
        v.to_string()
    }
}

/// 去掉 `#` 注释,但保留引号内的 `#`。
fn strip_comment(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut quoted = false;
    for ch in line.chars() {
        match ch {
            '"' => {
                quoted = !quoted;
                out.push(ch);
            }
            '#' if !quoted => break,
            _ => out.push(ch),
        }
    }
    out
}

/// `Key value` 与 `Key=value` 两种写法都要吃。
fn split_kv(line: &str) -> (String, String) {
    let idx = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let key = line[..idx].to_string();
    let rest = line[idx..].trim_start();
    let value = rest.strip_prefix('=').unwrap_or(rest).trim().to_string();
    (key, value)
}

/// 按空白切参数,支持 `"a b"` 引号值。
fn split_args(value: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for ch in value.chars() {
        match ch {
            '"' => {
                quoted = !quoted;
                cur.push(ch);
            }
            c if c.is_whitespace() && !quoted => {
                if !cur.is_empty() {
                    out.push(unquote(&cur));
                    cur.clear();
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(unquote(&cur));
    }
    out
}

fn is_pattern(alias: &str) -> bool {
    alias.contains('*') || alias.contains('?') || alias.starts_with('!')
}

/// OpenSSH 通配符(`*` `?`)匹配,只用于把通配符块的默认值套到具体主机上。
fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    fn walk(p: &[char], t: &[char]) -> bool {
        match (p.first(), t.first()) {
            (None, None) => true,
            (Some('*'), _) => walk(&p[1..], t) || (!t.is_empty() && walk(p, &t[1..])),
            (Some('?'), Some(_)) => walk(&p[1..], &t[1..]),
            (Some(a), Some(b)) if a == b => walk(&p[1..], &t[1..]),
            _ => false,
        }
    }
    walk(&p, &t)
}

pub(super) struct SshBlock {
    patterns: Vec<String>,
    opts: Vec<(String, String)>,
}

/// 私钥文件超过这个大小就不内联读入(正常私钥只有几 KB)。
const MAX_KEY_BYTES: u64 = 64 * 1024;

/// 解析 OpenSSH config 文本成块(不生成主机)。
pub(super) fn parse_ssh_blocks(text: &str) -> (Vec<SshBlock>, Vec<String>) {
    let mut warnings: Vec<String> = Vec::new();
    let mut blocks: Vec<SshBlock> = Vec::new();
    let mut current: Option<SshBlock> = None;
    let mut in_match = false;

    for raw in text.lines() {
        let line = strip_comment(raw);
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let (key, value) = split_kv(line);
        let lower = key.to_ascii_lowercase();
        match lower.as_str() {
            "host" => {
                if let Some(b) = current.take() {
                    blocks.push(b);
                }
                in_match = false;
                let patterns = split_args(&value);
                if patterns.is_empty() {
                    warnings.push("有一行 Host 没有写别名,该块已跳过".to_string());
                    continue;
                }
                current = Some(SshBlock {
                    patterns,
                    opts: Vec::new(),
                });
            }
            "match" => {
                if let Some(b) = current.take() {
                    blocks.push(b);
                }
                in_match = true;
                warnings.push(format!(
                    "Match 条件块(「{}」)只对满足条件的主机生效,导入时已跳过",
                    value.trim()
                ));
            }
            _ if in_match => {}
            _ => match current.as_mut() {
                Some(b) => b.opts.push((lower, value)),
                // 首个 Host 之前的指令等效于 `Host *`。
                None => blocks.push(SshBlock {
                    patterns: vec!["*".to_string()],
                    opts: vec![(lower, value)],
                }),
            },
        }
    }
    if let Some(b) = current.take() {
        blocks.push(b);
    }
    (blocks, warnings)
}

/// 按出现顺序收集具体别名(通配符/否定块不算),用于分配 id。
pub(super) fn collect_ssh_aliases(blocks: &[SshBlock]) -> Vec<String> {
    let mut aliases: Vec<String> = Vec::new();
    for block in blocks {
        for alias in block.patterns.iter().filter(|p| !is_pattern(p)) {
            if !aliases.iter().any(|a| a == alias) {
                aliases.push(alias.clone());
            }
        }
    }
    aliases
}

/// 给别名分配稳定 id(`id_prefix` 在多文件时区分来源)。
pub(super) fn assign_ssh_ids(aliases: &[String], id_prefix: &str) -> HashMap<String, String> {
    let mut id_of: HashMap<String, String> = HashMap::new();
    for (i, alias) in aliases.iter().enumerate() {
        let slug: String = alias
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        let slug = slug.trim_matches('-').to_string();
        let mut id = format!(
            "{}{}",
            id_prefix,
            if slug.is_empty() {
                format!("host{}", i + 1)
            } else {
                slug
            }
        );
        if id_of.values().any(|v| v == &id) {
            id = format!("{}-{}", id, i + 1);
        }
        id_of.insert(alias.clone(), id);
    }
    id_of
}

/// 通配符块被跳过时的非阻塞提示(每个含 `*`/`?` 的模式一条;`!pat` 不算通配符主机)。
fn ssh_block_warnings(blocks: &[SshBlock]) -> Vec<String> {
    let mut warnings = Vec::new();
    for block in blocks {
        for pattern in block
            .patterns
            .iter()
            .filter(|p| p.contains('*') || p.contains('?'))
        {
            warnings.push(format!(
                "通配符块 Host {} 不会作为独立主机导入(其中的 User/Port/IdentityFile 会在匹配主机未指定时继承)",
                pattern
            ));
        }
    }
    warnings
}

/// 单个通配符块是否套用到某个具体别名:任一 `!pat` 命中即整块不匹配,
/// 否则任一正向模式命中即匹配(OpenSSH 语义:first-match-wins 由外层顺序保证)。
fn block_applies(block: &SshBlock, alias: &str) -> bool {
    let mut positive = false;
    for pattern in &block.patterns {
        if let Some(neg) = pattern.strip_prefix('!') {
            if glob_match(neg, alias) {
                return false;
            }
        } else if is_pattern(pattern) && glob_match(pattern, alias) {
            positive = true;
        }
    }
    positive
}

/// 把已解析的块转成标准主机记录。
///
/// `jump_ids` 是本次导入里所有别名的 `alias → id` 汇总表:单文件时就是本文件映射,
/// 多选 OpenSSH 配置时是跨文件全集,因此 `ProxyJump` 的跳板引用可以跨文件接上。
pub(super) fn ssh_blocks_to_hosts(
    blocks: &[SshBlock],
    aliases: &[String],
    id_of: &HashMap<String, String>,
    jump_ids: &HashMap<String, String>,
) -> (Vec<Value>, Vec<String>) {
    let mut warnings = ssh_block_warnings(blocks);

    // 别名 → 它自己的指令(同一别名多次定义按先到先得合并)。
    let mut own: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for block in blocks {
        for alias in block.patterns.iter().filter(|p| !is_pattern(p)) {
            own.entry(alias.clone())
                .or_default()
                .extend(block.opts.iter().cloned());
        }
    }

    let empty: Vec<(String, String)> = Vec::new();
    let mut items: Vec<Value> = Vec::new();
    for alias in aliases {
        let opts = own.get(alias).unwrap_or(&empty);
        let get = |name: &str| -> Option<String> {
            if let Some((_, v)) = opts.iter().find(|(k, _)| k == name) {
                return Some(v.clone());
            }
            // 通配符块按文件顺序第一个命中的生效(OpenSSH 的 first-match-wins)。
            for block in blocks {
                if !block.patterns.iter().any(|p| is_pattern(p)) {
                    continue;
                }
                if !block_applies(block, alias) {
                    continue;
                }
                if let Some((_, v)) = block.opts.iter().find(|(k, _)| k == name) {
                    return Some(v.clone());
                }
            }
            None
        };

        let host_name = get("hostname")
            .map(|v| unquote(&v))
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| alias.clone());
        let port_raw = get("port").map(|v| unquote(&v));
        let port = port_raw
            .as_deref()
            .and_then(|v| v.trim().parse::<i64>().ok())
            .filter(|p| (1..=65535).contains(p));
        if let Some(raw) = port_raw.as_deref() {
            if port.is_none() {
                warnings.push(format!(
                    "主机 {} 的 Port「{}」不是合法端口,已按默认端口导入",
                    alias,
                    raw.trim()
                ));
            }
        }
        let username = get("user")
            .map(|v| unquote(&v))
            .filter(|v| !v.is_empty() && !v.contains(char::is_whitespace));
        let key_path = get("identityfile")
            .map(|v| unquote(&v))
            .filter(|v| !v.is_empty() && !v.eq_ignore_ascii_case("none"));

        // OpenSSH 的认证只认 `privateKey`(见 ssh.rs 的 auth),不按 keyPath 读盘;
        // 因此导入期把本地私钥安全内联进来,`keyPath` 仍保留作为备用定位。
        let mut private_key: Option<String> = None;
        if let Some(kp) = key_path.as_deref() {
            if kp.contains('%') {
                // %d/%h/%r 之类的 token 只有 OpenSSH 自己能展开。
                warnings.push(format!(
                    "主机 {} 的私钥路径 {} 含 OpenSSH 展开标记(%…),导入后请改成绝对路径",
                    alias, kp
                ));
            } else {
                let resolved = expand_home(kp);
                match std::fs::metadata(&resolved) {
                    Ok(meta) if !meta.is_file() => warnings.push(format!(
                        "主机 {} 的私钥 {} 不是一个文件,导入后请确认路径并补填私钥",
                        alias, kp
                    )),
                    Ok(meta) if meta.len() > MAX_KEY_BYTES => warnings.push(format!(
                        "主机 {} 的私钥 {} 超过 {} KiB,已跳过内联导入,请导入后手动补填私钥内容",
                        alias,
                        kp,
                        MAX_KEY_BYTES / 1024
                    )),
                    Ok(_) => match std::fs::read(&resolved) {
                        Ok(bytes) => match String::from_utf8(bytes) {
                            Ok(pem) if !pem.trim().is_empty() => private_key = Some(pem),
                            Ok(_) => warnings.push(format!(
                                "主机 {} 的私钥 {} 是空文件,导入后请补填私钥内容",
                                alias, kp
                            )),
                            Err(_) => warnings.push(format!(
                                "主机 {} 的私钥 {} 不是 UTF-8 文本,导入后请补填私钥内容",
                                alias, kp
                            )),
                        },
                        Err(e) => warnings.push(format!(
                            "主机 {} 的私钥 {} 读取失败({}),导入后请补填私钥内容",
                            alias, kp, e
                        )),
                    },
                    Err(_) => warnings.push(format!(
                        "主机 {} 的私钥 {} 在本机不存在,导入后请确认路径并补填私钥内容",
                        alias, kp
                    )),
                }
            }
        }

        let mut item_jumps: Vec<Value> = Vec::new();
        if let Some(raw_jump) = get("proxyjump") {
            let raw_jump = unquote(&raw_jump);
            if !raw_jump.eq_ignore_ascii_case("none") {
                for hop in raw_jump.split(',') {
                    let hop = hop.trim();
                    if hop.is_empty() {
                        continue;
                    }
                    let host_part = hop.rsplit('@').next().unwrap_or(hop);
                    let alias_part = if host_part.starts_with('[') {
                        host_part
                            .trim_start_matches('[')
                            .split(']')
                            .next()
                            .unwrap_or(host_part)
                    } else {
                        host_part.split(':').next().unwrap_or(host_part)
                    };
                    match jump_ids.get(alias_part) {
                        Some(id) if alias_part != alias => item_jumps.push(json!(id)),
                        _ => warnings.push(format!(
                            "主机 {} 的 ProxyJump 跳板「{}」不在已选配置文件里,导入后请手动补选跳板",
                            alias, hop
                        )),
                    }
                }
            }
        }

        let mut item = json!({
            "id": id_of[alias],
            "name": alias,
            "host": host_name,
            "protocol": "ssh",
        });
        if let Some(p) = port {
            item["port"] = json!(p);
        }
        if let Some(u) = username {
            item["username"] = json!(u);
        }
        if let Some(kp) = key_path {
            item["keyPath"] = json!(kp);
            item["authType"] = json!("key");
        }
        if let Some(pem) = private_key {
            item["privateKey"] = json!(pem);
        }
        if !item_jumps.is_empty() {
            item["jumpIds"] = json!(item_jumps);
        }
        items.push(item);
    }
    (items, warnings)
}

/// OpenSSH config → 标准主机记录。
///
/// 规则:
/// - 具体别名一别名一台主机;同一别名出现多次按 OpenSSH 语义「先到先得」合并。
/// - 通配符块(`Host *`、`*.prod`)不生成主机(记一条非阻塞提示),只在具体主机
///   未指定 User/Port/IdentityFile 时作为默认值继承(按文件顺序第一个匹配的块胜出)。
/// - `Host * !bastion` 这类否定模式命中时整块不套用。
/// - `ProxyJump` 的跳板别名在已选文件里存在时转成 `jumpIds` 链,缺失则提示手动补选。
pub fn ssh_config_hosts(text: &str, id_prefix: &str) -> (Vec<Value>, Vec<String>) {
    let (blocks, mut warnings) = parse_ssh_blocks(text);
    let aliases = collect_ssh_aliases(&blocks);
    let id_of = assign_ssh_ids(&aliases, id_prefix);
    let (items, gen_warnings) = ssh_blocks_to_hosts(&blocks, &aliases, &id_of, &id_of);
    warnings.extend(gen_warnings);
    (items, warnings)
}
