fn main() {
    // Asset discovery cannot track files absent during macro expansion.
    println!("cargo:rerun-if-changed=../dist");
    // 发布日期唯一事实源是 CHANGELOG:版本号变更或补写日期后必须重跑本脚本。
    println!("cargo:rerun-if-changed=../CHANGELOG.md");
    println!("cargo:rerun-if-changed=Cargo.toml");
    let changelog = std::fs::read_to_string("../CHANGELOG.md").unwrap_or_default();
    let release_date = release_date_of(&changelog, env!("CARGO_PKG_VERSION"));
    println!("cargo:rustc-env=NEBULA_RELEASE_DATE={release_date}");
    tauri_build::build()
}

/// 从 CHANGELOG 里取 `## [<version>] - YYYY-MM-DD` 的日期;找不到返回空串。
fn release_date_of(changelog: &str, version: &str) -> String {
    let heading = format!("## [{version}]");
    for line in changelog.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix(&heading) else {
            continue;
        };
        let Some((_, date)) = rest.split_once('-') else {
            continue;
        };
        let date = date.trim();
        if is_iso_date(date) {
            return date.to_string();
        }
    }
    String::new()
}

fn is_iso_date(text: &str) -> bool {
    text.len() == 10
        && text.chars().enumerate().all(|(index, ch)| match index {
            4 | 7 => ch == '-',
            _ => ch.is_ascii_digit(),
        })
}
