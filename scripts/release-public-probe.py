#!/usr/bin/env python3
"""NebulaShell 发布后匿名退避复检（promote-release 最后一步）。

为什么要单独一个脚本：

* 转正式的 Release 走的是 **匿名** 下载路由，客户端（tauri-plugin-updater）
  也是匿名拉 `latest.json`，所以复检必须**严格不带 `Authorization` 头**，
  否则测出来的是带 token 的私有路径，公开链路坏了也发现不了。
* `github.com/.../releases/download/...` 会 302 到签名后的对象存储地址，
  必须跟随跳转并断言**最终**响应是 `200` 且 `content-length > 0`；
  只看 302 等于什么都没验。
* GitHub 的 Release 路由在转正式后有秒级延迟，`404`/`5xx` 要退避重试；
  但 `401`/`403` 是仓库变私有或权限异常，重试 60 秒毫无意义，必须立刻判死。

顺序（先 tag 路由，再 latest 路由）:
  1. https://github.com/<repo>/releases/download/<tag>/latest.json + 4 个 bundle
  2. https://github.com/<repo>/releases/latest/download/latest.json + 4 个 bundle

仅用 Python 3 标准库；HTTP 抓取与 sleep 都可注入，便于本地 stub 单测。

用法：:

    python3 scripts/release-public-probe.py --tag v0.12.3 [--repo j9kkk/NebulaShell] \\
        [--attempts 6] [--delay 10] [--timeout 30]
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_REPO = "j9kkk/NebulaShell"
DEFAULT_BASE_URL = "https://github.com"
DEFAULT_ATTEMPTS = 6
DEFAULT_DELAY = 10.0
USER_AGENT = "NebulaShell-release-probe/1.0"


class ProbeFatal(RuntimeError):
    """不可重试的失败（401/403：仓库私有或权限异常）。"""


class ProbeFailed(RuntimeError):
    """重试用尽或内容不符合要求。"""


def _load_aggregator():
    """复用聚合脚本里的 4 组精确资产名，避免两处白名单漂移。"""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "release-latest-json.py")
    spec = importlib.util.spec_from_file_location("_nebula_release_latest_json", path)
    if spec is None or spec.loader is None:  # pragma: no cover - 环境异常
        raise RuntimeError(f"无法加载聚合脚本：{path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_AGG = _load_aggregator()
latest_json_asset = _AGG.LATEST_JSON_ASSET
asset_name = _AGG.asset_name
normalize_version = _AGG.normalize_version


def load_opener() -> urllib.request.OpenerDirector:
    """匿名 opener：显式不带任何 Authorization 头。"""
    return urllib.request.build_opener()


def fetch_once(
    url: str,
    opener: urllib.request.OpenerDirector,
    timeout: float = 30.0,
) -> tuple[int, dict[str, str], int]:
    """抓一次（跟随后续 302），返回 (最终状态码, 小写响应头, 读到的字节数)。

    只读 1 字节就关闭响应：AppImage 有 100MB+，复检不需要整包下载。
    """
    request = urllib.request.Request(
        url,
        method="GET",
        headers={"User-Agent": USER_AGENT, "Cache-Control": "no-cache"},
    )
    # 断言式自检：一旦有人给请求加了凭据，匿名复检就失去意义。
    if request.get_header("Authorization"):
        raise ProbeFatal("匿名复检禁止携带 Authorization 头")
    try:
        response = opener.open(request, timeout=timeout)
    except urllib.error.HTTPError as exc:  # 4xx / 5xx
        headers = {key.lower(): value for key, value in (exc.headers or {}).items()}
        exc.close()
        return int(exc.code), headers, 0
    except urllib.error.URLError as exc:
        raise ProbeFailed(f"{url} → 网络错误：{exc.reason}") from exc

    try:
        status = int(getattr(response, "status", None) or response.getcode())
        headers = {key.lower(): value for key, value in (response.headers or {}).items()}
        body = response.read(1)
    finally:
        response.close()
    return status, headers, len(body)


def _content_length(headers: dict[str, str], fallback: int) -> int:
    raw = headers.get("content-length")
    if raw is None:
        return fallback
    try:
        return int(raw)
    except ValueError:
        return fallback


def probe_url(
    url: str,
    opener: urllib.request.OpenerDirector | None = None,
    attempts: int = DEFAULT_ATTEMPTS,
    delay: float = DEFAULT_DELAY,
    timeout: float = 30.0,
    sleep=time.sleep,
    log=print,
) -> dict:
    """退避复检单个 URL；成功返回结果字典，失败抛 ProbeFailed / ProbeFatal。"""
    opener = opener or load_opener()
    attempts = max(1, int(attempts))
    last_status: int | None = None

    for attempt in range(1, attempts + 1):
        status, headers, body_bytes = fetch_once(url, opener, timeout)

        if status in (401, 403):
            raise ProbeFatal(
                f"{url} → HTTP {status}：仓库可能已转私有或权限异常，立判失败（不重试）"
            )

        if status == 200:
            length = _content_length(headers, body_bytes)
            if length <= 0:
                raise ProbeFailed(
                    f"{url} → 最终 HTTP 200 但 content-length={length}（空响应，等同于不可下载）"
                )
            return {
                "url": url,
                "status": status,
                "content_length": length,
                "attempts": attempt,
            }

        last_status = status
        retryable = status == 404 or 500 <= status < 600 or status in (408, 429) or 300 <= status < 400
        if not retryable:
            raise ProbeFailed(f"{url} → HTTP {status}（不可重试）")
        if attempt < attempts:
            log(f"  [{attempt}/{attempts}] {url} → HTTP {status}，{delay:g}s 后重试")
            sleep(delay)

    raise ProbeFailed(f"{url} → 连续 {attempts} 次失败（最后一次 HTTP {last_status}）")


def probe_urls(
    urls: list[str],
    opener: urllib.request.OpenerDirector | None = None,
    attempts: int = DEFAULT_ATTEMPTS,
    delay: float = DEFAULT_DELAY,
    timeout: float = 30.0,
    sleep=time.sleep,
    log=print,
) -> list[dict]:
    results = []
    for url in urls:
        result = probe_url(
            url,
            opener=opener,
            attempts=attempts,
            delay=delay,
            timeout=timeout,
            sleep=sleep,
            log=log,
        )
        log(f"  ✓ HTTP {result['status']} {result['content_length']:>12d} B  {url}")
        results.append(result)
    return results


def build_urls(tag: str, repo: str = DEFAULT_REPO, base_url: str = DEFAULT_BASE_URL) -> list[str]:
    """生成复检 URL 序列：先 tag 路由，再 latest 路由。"""
    version = normalize_version(tag)
    tag = tag if tag.startswith("v") else f"v{version}"
    assets = [latest_json_asset] + [asset_name(key, version) for key, _ in _AGG.PLATFORM_ASSETS]
    tag_route = [f"{base_url.rstrip('/')}/{repo}/releases/download/{tag}/{asset}" for asset in assets]
    latest_route = [
        f"{base_url.rstrip('/')}/{repo}/releases/latest/download/{asset}" for asset in assets
    ]
    return tag_route + latest_route


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="NebulaShell 发布后匿名退避复检")
    parser.add_argument("--tag", required=True, help="刚转正式的 tag，如 v0.12.3")
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", DEFAULT_REPO))
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--attempts", type=int, default=DEFAULT_ATTEMPTS)
    parser.add_argument("--delay", type=float, default=DEFAULT_DELAY, help="重试间隔秒数")
    parser.add_argument("--timeout", type=float, default=30.0)
    args = parser.parse_args(argv)

    urls = build_urls(args.tag, args.repo, args.base_url)
    print(f"[probe] 匿名复检 {len(urls)} 个 URL（先 tag 路由，再 latest 路由，共 {args.attempts} 次 × {args.delay:g}s）")
    try:
        results = probe_urls(
            urls,
            attempts=args.attempts,
            delay=args.delay,
            timeout=args.timeout,
        )
    except ProbeFatal as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1
    except ProbeFailed as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1
    print(f"[probe] 全部通过：{len(results)} 个 URL 最终 200 且 content-length > 0")
    return 0


if __name__ == "__main__":
    sys.exit(main())