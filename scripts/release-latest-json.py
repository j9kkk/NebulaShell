#!/usr/bin/env python3
"""NebulaShell 发版收尾聚合脚本（Draft 单次聚合 latest.json + 结构层验签）。

设计要点（对应发版产线守卫，全部为纯函数，可离线单测）：

1. **版本严格递增门禁**：`X.Y.Z` 拆成三段整数元组比较，禁止字符串比较
   （否则 `0.12.10 < 0.12.9` 会误判）。首版（当前无正式 Release）或上游最新版
   尚无 `latest.json`（自动更新上线前的老版本）时显式放行，避免首版死锁。
2. **4 组精确资产白名单**：只用完整文件名，禁止任何前缀/通配匹配，
   杜绝 `NebulaShell_<ver>_x64*` 这类把 macOS `.app.tar.gz` 与 Windows
   `_x64-setup.exe` 混为一谈的错配。
3. **结构层验签（双层验签第 2 层）**：`.sig` 先 base64 解码为 UTF-8 明文，
   断言 `untrusted comment:` 开头且含 `trusted comment:`；`trusted comment:`
   的字段以 **真实 Tab 0x09** 分隔（实测 `t_5a327787`：3 份 bundler 产物均为
   `timestamp:<u64>\tfile:<basename>\tversion:<X.Y.Z>`）。强绑定分两步：
   `url` basename == **Release 资产名**（`NebulaShell_<ver>_<arch>…`），
   `.sig` 的 `file:` == **本地打包名**（Windows/Linux 同前者；macOS 恒为
   `NebulaShell.app.tar.gz`，因为 `tauri-action@v1` 只在远端正名、不重签名），
   `version:` == tag（无 v）、`timestamp:` 为正整数且不早于可配置基准。
   `validate_latest_json` / `verify_release` 与 `build_from_release` 走同一套断言，
   转正式前无法放行旧版本或跨平台错配的 `.sig`。
4. **单次生成 latest.json**：4 平台一次性写全，禁用 tauri-action 的
   `uploadUpdaterJson`（4 平台并发写同一文件会丢 key），上传由工作流用
   `gh release upload --clobber` 幂等覆盖。
5. **草稿保持 draft**：本脚本只产出文件，转正式由人工 `promote-release` 触发。

仅用 Python 3 标准库，零第三方密码学依赖。

用法：::

    python3 scripts/release-latest-json.py gate   --tag v0.12.3 [--latest-tag v0.12.2] [--latest-json-missing]
    python3 scripts/release-latest-json.py build  --tag v0.12.3 --assets-json release-assets.json \\
        --sigs-dir release-sigs --changelog CHANGELOG.md --out latest.json
    python3 scripts/release-latest-json.py verify --tag v0.12.3 --assets-json release-assets.json \\
        [--latest-json latest.json] [--sigs-dir release-sigs]
"""

from __future__ import annotations

import argparse
import base64
import binascii
import datetime
import json
import os
import re
import sys

DEFAULT_REPO = "j9kkk/NebulaShell"

#: 发布资产下载地址统一走 github.com 直链（绕开 api.github.com 匿名限流）。
RELEASE_URL_TEMPLATE = "https://github.com/{repo}/releases/download/v{version}/{asset}"

#: 4 组精确 updater 资产名（顺序即 latest.json 里的写入顺序）。
#: 命名以实测 Release + t_5a327787 实测结果为准，禁止前缀通配。
PLATFORM_ASSETS: tuple[tuple[str, str], ...] = (
    ("darwin-aarch64", "NebulaShell_{version}_aarch64.app.tar.gz"),
    ("darwin-x86_64", "NebulaShell_{version}_x64.app.tar.gz"),
    # windows 资产是 NSIS 安装包（已停发 MSI）。latest.json 的 key 用
    # `windows-x86_64` 而非 `windows-x86_64-nsis`：tauri-plugin-updater 先查
    # `{os}-{arch}-{bundle_type}` 再回退 `{os}-{arch}`，当前只发 NSIS 一种安装包，
    # 回退键即可命中。若未来重新发行 MSI，必须改成带后缀的 key（如
    # `windows-x86_64-nsis`），否则两个安装包会混用同一个签名条目。
    ("windows-x86_64", "NebulaShell_{version}_x64-setup.exe"),
    ("linux-x86_64", "NebulaShell_{version}_amd64.AppImage"),
)

SIGNATURE_SUFFIX = ".sig"
LATEST_JSON_ASSET = "latest.json"

#: `.sig` 内 `trusted comment` 的 `file:` 期望值（**本地打包名**，不是 Release 资产名）。
#:
#: Windows / Linux 的本地打包名与 Release 资产名一致（都含版本号与架构）；
#: macOS 由 `tauri-bundler` 产出并签名的本地文件**恒为**
#: `src-tauri/target/<triple>/release/bundle/macos/NebulaShell.app.tar.gz`
#: （不含版本号与架构），`tauri-action@v1` 只在**上传**时把它重命名为
#: `NebulaShell_<ver>_{aarch64,x64}.app.tar.gz`，且**不会重新签名** ——
#: 所以 macOS 的 `.sig` 里 `file:` 永远是 `NebulaShell.app.tar.gz`。
#:
#: 因此本层分两步断言：`url` basename == Release 资产名（见 `asset_name`），
#: `.sig` 的 `file:` == 本地打包名（见本表）。跨平台错配（macOS 的 `.sig`
#: 塞给 Windows/Linux 或反之）依然 100% 判败；两个 macOS 键之间的包体区分
#: 由第 1 层构建期密码学验签负责（结构层无法从 `file:` 区分 aarch64 / x64），
#: 这里另用 `assert_distinct_signatures` 兜底「同一份 .sig 被写进两个键」。
SIG_FILE_NAMES: dict[str, str] = {
    "darwin-aarch64": "NebulaShell.app.tar.gz",
    "darwin-x86_64": "NebulaShell.app.tar.gz",
}

_VERSION_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")


class GateError(RuntimeError):
    """版本门禁不通过（回滚 / 同版本重发 / 倒序补发）。"""


class SigFormatError(ValueError):
    """`.sig` 结构不合法（非 base64 / 缺 untrusted comment / 缺 trusted comment）。"""


class SigBindingError(ValueError):
    """`.sig` 结构与平台/版本/资产名强绑定不符。"""


class AssetError(RuntimeError):
    """Release 资产缺失或大小为 0。"""


# --------------------------------------------------------------------------
# 版本
# --------------------------------------------------------------------------


def normalize_version(raw: str) -> str:
    """把 `v0.12.3` / `0.12.3` 归一成不带 `v` 的三段语义化版本。"""
    if raw is None:
        raise ValueError("版本号为空")
    match = _VERSION_RE.match(str(raw).strip())
    if not match:
        raise ValueError(f"版本号必须是 X.Y.Z（可带 v 前缀）：{raw!r}")
    return "{}.{}.{}".format(*match.groups())


def version_tuple(raw: str) -> tuple[int, int, int]:
    """`0.12.10` -> `(0, 12, 10)`；用于数值比较，禁止字符串比较。"""
    match = _VERSION_RE.match(str(raw).strip())
    if not match:
        raise ValueError(f"版本号必须是 X.Y.Z（可带 v 前缀）：{raw!r}")
    major, minor, patch = (int(part) for part in match.groups())
    return (major, minor, patch)


def is_strictly_increasing(current_tag: str, latest_tag: str) -> bool:
    return version_tuple(current_tag) > version_tuple(latest_tag)


def gate(
    current_tag: str,
    latest_tag: str | None = None,
    latest_json_missing: bool = False,
) -> str:
    """版本数值严格递增门禁；返回放行原因，失败抛 GateError。

    首版显式放行分支：`releases/latest` 不存在（尚无正式版）或上游最新版
    还没有 `latest.json` 资产（自动更新上线前的老版本）时直接放行，
    否则首个带自动更新的版本会被自己卡死。
    """
    normalize_version(current_tag)  # 先校验 tag 格式
    if not latest_tag:
        return "首版放行：当前没有任何已发布的正式 Release"
    if latest_json_missing:
        return (
            f"首版放行：上游最新正式版 {latest_tag} 没有 {LATEST_JSON_ASSET}"
            "（自动更新上线前的旧版本），无版本基准可比"
        )
    if not is_strictly_increasing(current_tag, latest_tag):
        raise GateError(
            f"版本必须严格大于当前最新正式版：current={current_tag} latest={latest_tag}；"
            "拒绝回滚/同版本重发/倒序补发旧版（版本保持 draft）"
        )
    return (
        f"版本递增通过：{current_tag} > {latest_tag}"
        f"（数值比较 {version_tuple(current_tag)} > {version_tuple(latest_tag)}）"
    )


# --------------------------------------------------------------------------
# 资产白名单
# --------------------------------------------------------------------------


def asset_name(platform_key: str, version: str) -> str:
    """平台 key -> 精确资产文件名（`NebulaShell_<ver>_<arch>...`）。"""
    ver = normalize_version(version)
    for key, template in PLATFORM_ASSETS:
        if key == platform_key:
            return template.format(version=ver)
    raise KeyError(f"未知平台 key：{platform_key}")


def expected_assets(version: str) -> dict[str, str]:
    """返回 {platform_key: 精确 bundle 文件名}。"""
    return {key: asset_name(key, version) for key, _ in PLATFORM_ASSETS}


def sig_file_name(platform_key: str, version: str) -> str:
    """`.sig` 内 `trusted comment` 的 `file:` 期望值（本地打包名，见 `SIG_FILE_NAMES`）。"""
    if platform_key in SIG_FILE_NAMES:
        return SIG_FILE_NAMES[platform_key]
    return asset_name(platform_key, version)


def sig_name(bundle_asset: str) -> str:
    return bundle_asset + SIGNATURE_SUFFIX


def release_url(repo: str, version: str, asset: str) -> str:
    return RELEASE_URL_TEMPLATE.format(repo=repo, version=normalize_version(version), asset=asset)


# --------------------------------------------------------------------------
# .sig 结构层验签
# --------------------------------------------------------------------------


def decode_sig(sig_b64: str) -> dict[str, str]:
    """base64 解码 `.sig` 并解析 trusted comment，返回 {timestamp,file,version}。

    实测格式（t_5a327787）：`.sig` 原文是**单行 base64、无结尾换行、无 CR**，
    解码后 4 行明文::

        untrusted comment: <任意说明>
        <base64 签名体>
        trusted comment: timestamp:1796823612\tfile:NebulaShell_0.12.2_amd64.AppImage\tversion:0.12.2
        <base64 全局签名体>

    字段分隔符是**真实 Tab 0x09**，不是字面量 `\\t`。
    """
    raw = (sig_b64 or "").strip()
    if not raw:
        raise SigFormatError(".sig 内容为空")
    try:
        decoded = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise SigFormatError(f".sig 不是合法 base64：{exc}") from exc
    try:
        text = decoded.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise SigFormatError(f".sig base64 解码后不是 UTF-8 文本：{exc}") from exc

    lines = text.splitlines()
    if not lines or not lines[0].startswith("untrusted comment:"):
        raise SigFormatError("base64 解码后首行不是 `untrusted comment:`")
    trusted_lines = [line for line in lines if line.startswith("trusted comment:")]
    if not trusted_lines:
        raise SigFormatError("base64 解码后缺少 `trusted comment:` 行")

    payload = trusted_lines[0][len("trusted comment:") :]
    fields: dict[str, str] = {}
    for part in payload.split("\t"):  # 真实 Tab，见 docstring
        part = part.strip()
        if not part:
            continue
        if ":" not in part:
            raise SigFormatError(f"trusted comment 字段缺少 `key:value` 形式：{part!r}")
        key, value = part.split(":", 1)
        fields[key.strip()] = value.strip()

    for required in ("file", "version", "timestamp"):
        if required not in fields:
            raise SigFormatError(f"trusted comment 缺少 `{required}:` 字段（实际字段：{sorted(fields)}）")

    raw_ts = fields["timestamp"]
    if not raw_ts.isdigit() or int(raw_ts) <= 0:
        raise SigFormatError(f"timestamp 必须是正整数：{raw_ts!r}")
    normalize_version(fields["version"])  # version 字段必须是 X.Y.Z
    return fields


def validate_sig_binding(
    platform_key: str,
    version: str,
    sig_b64: str,
    url: str,
    min_timestamp: int = 0,
) -> dict[str, str]:
    """强绑定断言：url basename == Release 资产名、.sig 的 file: == 本地打包名、
    version: == tag、timestamp 合理。"""
    ver = normalize_version(version)
    fields = decode_sig(sig_b64)
    expected_release_asset = asset_name(platform_key, ver)
    expected_sig_file = sig_file_name(platform_key, ver)

    basename = url.rsplit("/", 1)[-1]
    if basename != expected_release_asset:
        raise SigBindingError(
            f"[{platform_key}] url basename 与平台精确 Release 资产名不符："
            f"url={basename} 期望={expected_release_asset}"
        )
    if fields["file"] != expected_sig_file:
        raise SigBindingError(
            f"[{platform_key}] .sig 的 file: 与该平台本地打包名不符："
            f"sig={fields['file']} 期望={expected_sig_file}"
            f"（Windows/Linux 与 Release 资产名一致；macOS 恒为 NebulaShell.app.tar.gz）"
        )
    if fields["version"] != ver:
        raise SigBindingError(
            f"[{platform_key}] .sig 的 version: 与当前 tag 不符：sig={fields['version']} tag={ver}"
        )
    if int(fields["timestamp"]) < int(min_timestamp):
        raise SigBindingError(
            f"[{platform_key}] .sig timestamp 早于允许窗口：{fields['timestamp']} < {int(min_timestamp)}"
        )
    return fields


def assert_distinct_signatures(signatures: dict[str, str]) -> None:
    """两个 macOS 键的 `.sig` 必须互不相同。

    macOS 本地打包名不含架构，结构层无法从 `file:` 区分 aarch64 / x64；
    若同一条 `.sig` 被同时写进两个键（上传环节把两份包弄成同一份），
    Intel 机器会装到 arm64 包。这里用「签名体必须不同」做最后兜底。
    """
    aarch64 = signatures.get("darwin-aarch64")
    x86_64 = signatures.get("darwin-x86_64")
    if aarch64 and x86_64 and aarch64.strip() == x86_64.strip():
        raise SigBindingError(
            "darwin-aarch64 与 darwin-x86_64 的 signature 完全相同："
            "疑似同一份 macOS 包被复用到两个键（Intel 用户会装到 arm64 包）"
        )


def iso_utc(timestamp: int) -> str:
    return datetime.datetime.fromtimestamp(int(timestamp), datetime.timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )


# --------------------------------------------------------------------------
# latest.json
# --------------------------------------------------------------------------


def build_latest_json(
    version: str,
    notes: str,
    pub_date: str,
    signatures: dict[str, str],
    repo: str = DEFAULT_REPO,
) -> dict:
    """按规范 Schema 生成 latest.json（4 平台一次写全）。"""
    ver = normalize_version(version)
    missing = [key for key, _ in PLATFORM_ASSETS if key not in signatures]
    if missing:
        raise AssetError(f"latest.json 缺少平台签名：{missing}")
    assert_distinct_signatures(signatures)
    platforms: dict[str, dict[str, str]] = {}
    for key, _ in PLATFORM_ASSETS:
        asset = asset_name(key, ver)
        platforms[key] = {
            "signature": signatures[key].strip(),
            "url": release_url(repo, ver, asset),
        }
    return {
        "version": ver,  # 不带 v 前缀
        "notes": notes,
        "pub_date": pub_date,
        "platforms": platforms,
    }


def validate_latest_json(obj: dict, version: str, repo: str = DEFAULT_REPO) -> None:
    """结构校验 latest.json：4 平台 key、url 格式、无 v 前缀、signature 原文 base64。"""
    if not isinstance(obj, dict):
        raise AssetError("latest.json 顶层必须是对象")
    ver = normalize_version(version)
    if obj.get("version") != ver:
        raise AssetError(f"latest.json version 必须是 `{ver}`（不带 v）：{obj.get('version')!r}")
    if not isinstance(obj.get("notes"), str):
        raise AssetError("latest.json notes 必须是字符串")
    pub = obj.get("pub_date")
    if not isinstance(pub, str) or not pub.endswith("Z"):
        raise AssetError(f"latest.json pub_date 必须是 UTC ISO8601：{pub!r}")
    try:
        datetime.datetime.strptime(pub, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError as exc:
        raise AssetError(f"latest.json pub_date 无法解析：{pub!r}") from exc

    platforms = obj.get("platforms")
    if not isinstance(platforms, dict):
        raise AssetError("latest.json platforms 必须是对象")
    expected_keys = [key for key, _ in PLATFORM_ASSETS]
    if sorted(platforms) != sorted(expected_keys):
        raise AssetError(
            f"latest.json platforms key 必须是 {expected_keys}，实际 {sorted(platforms)}"
        )
    for key in expected_keys:
        entry = platforms[key]
        if not isinstance(entry, dict):
            raise AssetError(f"platforms[{key}] 必须是对象")
        sig = entry.get("signature")
        if not isinstance(sig, str) or not sig.strip():
            raise AssetError(f"platforms[{key}].signature 缺失")
        expected_url = release_url(repo, ver, asset_name(key, ver))
        if entry.get("url") != expected_url:
            raise AssetError(
                f"platforms[{key}].url 必须精确为 {expected_url}，实际 {entry.get('url')!r}"
            )
        # signature 必须是 .sig 原文（单行 base64），且与平台 / 当前 tag 强绑定：
        # 只做 decode_sig 会让「旧版本 .sig」或「跨平台错配 .sig」在转正式前蒙混过关。
        try:
            validate_sig_binding(key, ver, sig, expected_url)
        except SigBindingError as exc:
            raise AssetError(f"latest.json 结构校验失败：{exc}") from exc

    assert_distinct_signatures({key: platforms[key]["signature"] for key in expected_keys})


def extract_changelog_section(changelog: str, version: str) -> str:
    """从 CHANGELOG 提取 `## [X.Y.Z]` 段落正文（不含标题行）。"""
    ver = normalize_version(version)
    lines = changelog.splitlines()
    start = None
    for index, line in enumerate(lines):
        if line.startswith(f"## [{ver}]"):
            start = index + 1
            break
    if start is None:
        return ""
    body: list[str] = []
    for line in lines[start:]:
        if line.startswith("## ["):
            break
        body.append(line)
    return "\n".join(body).strip()


# --------------------------------------------------------------------------
# 资产核对 / 聚合
# --------------------------------------------------------------------------


def assets_by_name(assets_json: dict) -> dict[str, dict]:
    assets = assets_json.get("assets") if isinstance(assets_json, dict) else None
    if not isinstance(assets, list):
        raise AssetError("release JSON 里没有 assets 列表")
    result: dict[str, dict] = {}
    for asset in assets:
        name = asset.get("name")
        if not isinstance(name, str):
            raise AssetError(f"资产缺少 name 字段：{asset!r}")
        result[name] = asset
    return result


def require_bundles(assets: dict[str, dict], version: str) -> dict[str, str]:
    """按 4 组精确完整文件名核对 bundle 存在且 size > 0。"""
    ver = normalize_version(version)
    found: dict[str, str] = {}
    for key, _ in PLATFORM_ASSETS:
        name = asset_name(key, ver)
        asset = assets.get(name)
        if asset is None:
            raise AssetError(f"[{key}] draft 缺少精确资产 {name}（禁止前缀匹配兜底）")
        size = int(asset.get("size") or 0)
        if size <= 0:
            raise AssetError(f"[{key}] 资产 {name} 大小为 0")
        found[key] = name
    return found


def require_signatures(assets: dict[str, dict], version: str) -> dict[str, str]:
    ver = normalize_version(version)
    found: dict[str, str] = {}
    for key, _ in PLATFORM_ASSETS:
        name = sig_name(asset_name(key, ver))
        asset = assets.get(name)
        if asset is None:
            raise AssetError(f"[{key}] draft 缺少签名资产 {name}")
        if int(asset.get("size") or 0) <= 0:
            raise AssetError(f"[{key}] 签名资产 {name} 大小为 0")
        found[key] = name
    return found


def read_sig_file(sigs_dir: str, name: str) -> str:
    path = os.path.join(sigs_dir, name)
    if not os.path.isfile(path):
        raise AssetError(f"未下载到签名文件 {path}")
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read().strip()


def build_from_release(
    tag: str,
    assets_json: dict,
    sigs_dir: str,
    changelog_text: str = "",
    min_timestamp: int = 0,
    repo: str = DEFAULT_REPO,
) -> dict:
    """收尾聚合主流程：白名单核对 -> 结构层验签 -> 生成 latest.json。"""
    ver = normalize_version(tag)
    assets = assets_by_name(assets_json)
    require_bundles(assets, ver)
    require_signatures(assets, ver)

    signatures: dict[str, str] = {}
    timestamps: list[int] = []
    for key, _ in PLATFORM_ASSETS:
        name = sig_name(asset_name(key, ver))
        sig_text = read_sig_file(sigs_dir, name)
        fields = validate_sig_binding(
            key, ver, sig_text, release_url(repo, ver, asset_name(key, ver)), min_timestamp
        )
        timestamps.append(int(fields["timestamp"]))
        signatures[key] = sig_text

    notes = extract_changelog_section(changelog_text, ver)
    if not notes:
        # 说明段落缺失不阻断发版（与 extract-changelog.mjs 口径一致），但要显式留痕。
        notes = f"NebulaShell {ver}"
        print(f"::warning::CHANGELOG 中未找到 {ver} 的段落，latest.json notes 使用占位文案", file=sys.stderr)

    return build_latest_json(ver, notes, iso_utc(max(timestamps)), signatures, repo)


def verify_release(
    tag: str,
    assets_json: dict,
    latest_json_obj: dict | None = None,
    sigs_dir: str | None = None,
    repo: str = DEFAULT_REPO,
) -> dict:
    """转正式前复核：4 组 bundle + 4 组 .sig + latest.json 齐全且互相一致。"""
    ver = normalize_version(tag)
    assets = assets_by_name(assets_json)
    require_bundles(assets, ver)
    require_signatures(assets, ver)

    if LATEST_JSON_ASSET not in assets or int(assets[LATEST_JSON_ASSET].get("size") or 0) <= 0:
        raise AssetError(f"draft 缺少非空 {LATEST_JSON_ASSET}")

    if latest_json_obj is None:
        return {"version": ver, "latest_json": "仅核对资产存在（未提供内容）"}

    validate_latest_json(latest_json_obj, ver, repo)

    if sigs_dir:
        for key, _ in PLATFORM_ASSETS:
            name = sig_name(asset_name(key, ver))
            on_disk = read_sig_file(sigs_dir, name)
            recorded = latest_json_obj["platforms"][key]["signature"].strip()
            if recorded != on_disk:
                raise AssetError(
                    f"[{key}] latest.json 记录的 signature 与资产 {name} 不一致（可能是上一轮的旧 json）"
                )
    return {"version": ver, "latest_json": "结构校验通过，签名与资产逐字节一致"}


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------


def _read_json(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def cmd_gate(args: argparse.Namespace) -> int:
    reason = gate(args.tag, args.latest_tag, args.latest_json_missing)
    print(f"[gate] {reason}")
    return 0


def cmd_build(args: argparse.Namespace) -> int:
    reason = gate(args.tag, args.latest_tag, args.latest_json_missing)
    print(f"[gate] {reason}")
    changelog = ""
    if args.changelog and os.path.isfile(args.changelog):
        with open(args.changelog, "r", encoding="utf-8") as handle:
            changelog = handle.read()
    payload = build_from_release(
        args.tag,
        _read_json(args.assets_json),
        args.sigs_dir,
        changelog,
        args.min_sig_timestamp,
        args.repo,
    )
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    print(f"[build] 已写出 {args.out}：version={payload['version']} pub_date={payload['pub_date']}")
    for key, entry in payload["platforms"].items():
        print(f"  {key:16s} {entry['url'].rsplit('/', 1)[-1]}")
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    latest_obj = _read_json(args.latest_json) if args.latest_json else None
    summary = verify_release(
        args.tag, _read_json(args.assets_json), latest_obj, args.sigs_dir, args.repo
    )
    print(f"[verify] {summary['version']}：{summary['latest_json']}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    # --repo 放在子命令上（用 parents 共享），这样 `gate --repo x`、`build --repo x` 都成立；
    # 默认值取 GITHUB_REPOSITORY，本地跑时也可显式指定。
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", DEFAULT_REPO))

    parser = argparse.ArgumentParser(description="NebulaShell 发版聚合与结构层验签")
    sub = parser.add_subparsers(dest="command", required=True)

    def add_gate_flags(target: argparse.ArgumentParser) -> None:
        target.add_argument("--tag", required=True, help="当前发布的 tag，如 v0.12.3")
        target.add_argument("--latest-tag", default="", help="当前 releases/latest 的 tag（可为空=首版）")
        target.add_argument(
            "--latest-json-missing",
            action="store_true",
            help="上游最新正式版没有 latest.json（自动更新上线前的旧版本）",
        )

    p_gate = sub.add_parser("gate", help="版本数值严格递增门禁", parents=[common])
    add_gate_flags(p_gate)
    p_gate.set_defaults(func=cmd_gate)

    p_build = sub.add_parser(
        "build", help="核对 draft 资产 + 结构层验签 + 生成 latest.json", parents=[common]
    )
    add_gate_flags(p_build)
    p_build.add_argument("--assets-json", required=True, help="gh release view --json assets 的输出")
    p_build.add_argument("--sigs-dir", required=True, help="gh release download 下来的 .sig 目录")
    p_build.add_argument("--changelog", default="CHANGELOG.md")
    p_build.add_argument("--out", default="latest.json")
    p_build.add_argument(
        "--min-sig-timestamp",
        type=int,
        default=0,
        help="允许的最早签名时间戳（秒），用于拒绝复用旧 .sig",
    )
    p_build.set_defaults(func=cmd_build)

    p_verify = sub.add_parser(
        "verify", help="转正式前复核资产与 latest.json 一致性", parents=[common]
    )
    p_verify.add_argument("--tag", required=True)
    p_verify.add_argument("--assets-json", required=True)
    p_verify.add_argument("--latest-json", default="")
    p_verify.add_argument("--sigs-dir", default="")
    p_verify.set_defaults(func=cmd_verify)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return int(args.func(args))
    except (GateError, SigFormatError, SigBindingError, AssetError, ValueError) as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())