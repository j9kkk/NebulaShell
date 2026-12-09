#!/usr/bin/env python3
"""发版产线脚本的自动化单测（`scripts/release-latest-json.py`、`scripts/release-public-probe.py`）。

覆盖范围（对应发版卡验收门禁）：

1. `X.Y.Z` 数值比较（`0.12.10 > 0.12.9`、`0.12.2 <= 0.12.2` 拒发、首版 / 无 latest.json 放行）；
2. 4 组完整文件名白名单（`_x64` 跨平台错配必败，禁止前缀匹配）；
3. `.sig` base64 双层解析（对齐 t_5a327787 实测：真实 Tab 分隔、三字段、单行 base64）：
   `file:` 不符必败、`version:` 不符必败、非 base64 必败、缺 `untrusted comment:` 必败；
4. `latest.json` 生成结构（4 平台 key、url 格式、无 v 前缀、signature 原文 base64）；
5. 匿名复检退避（本地 HTTP stub）：先 tag 路由再 latest 路由、404/503 重试后成功、
   连续 6 次 404 判败、401/403 第一次即判死不重试、302 但最终 content-length 为 0 判败、
   最终 200 + content-length > 0 通过、全程不带 Authorization 头；
6. `release.yml` 的 YAML 语法、无重复 key、if 守卫覆盖 tag / workflow_dispatch 两种模式。

运行：`python3 -m unittest -v tests/release_scripts.test.py`
（同目录 `tests/release_scripts/test.py` 是转发入口，把带点的文件名映射成
`tests.release_scripts.test` 这个可导入模块，避免测试正文写两份。）
"""

import base64
import contextlib
import importlib.util
import io
import json
import os
import pathlib
import shutil
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = pathlib.Path(__file__).resolve().parent.parent
AGGREGATOR_PATH = ROOT / "scripts" / "release-latest-json.py"
PROBE_PATH = ROOT / "scripts" / "release-public-probe.py"
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "release.yml"


def _load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:  # pragma: no cover - 环境异常
        raise RuntimeError(f"无法加载模块：{path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


AGG = _load_module("nebula_release_latest_json", AGGREGATOR_PATH)
PROBE = _load_module("nebula_release_public_probe", PROBE_PATH)

VERSION = "0.12.3"
TAG = "v0.12.3"
TS = 1796823612


def make_sig(asset, version=VERSION, timestamp=TS, sep="\t", first_line="untrusted comment: signature from minisign secret key"):
    """构造与 `tauri build` 实测格式一致的 .sig（单行 base64，无结尾换行）。"""
    body = "RWS6yY000000000000000000000000000000000000000000000000000000000000"
    global_sig = "AAAA0000"
    trusted = f"trusted comment: timestamp:{timestamp}{sep}file:{asset}{sep}version:{version}"
    text = f"{first_line}\n{body}\n{trusted}\n{global_sig}\n"
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def assets_json(version=VERSION, mutate=None):
    """模拟 `gh release view --json assets` 的输出（4 bundle + 4 sig）。"""
    assets = []
    for key, _ in AGG.PLATFORM_ASSETS:
        name = AGG.asset_name(key, version)
        assets.append({"name": name, "size": 1024, "state": "uploaded"})
        assets.append({"name": name + ".sig", "size": 444, "state": "uploaded"})
    payload = {"assets": assets}
    if mutate:
        mutate(payload["assets"])
    return payload


class TempDirMixin(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="nb-release-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def write_sigs(self, version=VERSION, sig_factory=None, subdir="sigs", only=None):
        sig_dir = os.path.join(self.tmp, subdir)
        os.makedirs(sig_dir, exist_ok=True)
        for key, _ in AGG.PLATFORM_ASSETS:
            if only is not None and key not in only:
                continue
            name = AGG.asset_name(key, version) + ".sig"
            text = (sig_factory or (lambda bundle: make_sig(bundle)))(AGG.asset_name(key, version))
            with open(os.path.join(sig_dir, name), "w", encoding="utf-8") as handle:
                handle.write(text)
        return sig_dir

    def path(self, *parts):
        return os.path.join(self.tmp, *parts)


# --------------------------------------------------------------------------
# 1. 版本门禁
# --------------------------------------------------------------------------


class VersionGateTests(unittest.TestCase):
    def test_numeric_compare_beats_string_compare(self):
        # 字符串比较会得出 "0.12.10" < "0.12.9"，这正是必须拆整数元组的原因。
        self.assertLess("0.12.10", "0.12.9")
        self.assertTrue(AGG.is_strictly_increasing("0.12.10", "0.12.9"))
        self.assertEqual(AGG.version_tuple("0.12.10"), (0, 12, 10))

    def test_same_version_rejected(self):
        with self.assertRaises(AGG.GateError):
            AGG.gate("v0.12.2", "v0.12.2")

    def test_older_version_rejected(self):
        with self.assertRaises(AGG.GateError):
            AGG.gate("v0.12.1", "v0.12.2")

    def test_greater_version_allowed(self):
        reason = AGG.gate("v0.12.3", "v0.12.2")
        self.assertIn("版本递增通过", reason)

    def test_first_release_allowed_without_latest(self):
        self.assertIn("首版放行", AGG.gate("v0.12.3", ""))
        self.assertIn("首版放行", AGG.gate("v0.12.3", None))

    def test_first_release_allowed_when_latest_json_missing(self):
        # 上游最新正式版还没有 latest.json（自动更新上线前的老版本）→ 无基准可比
        self.assertIn("首版放行", AGG.gate("v0.12.3", "v0.12.2", latest_json_missing=True))

    def test_invalid_version_rejected(self):
        for bad in ("0.12", "0.12.3.4", "v0.x.3", "", "0.12.3-rc1"):
            with self.assertRaises(ValueError, msg=bad):
                AGG.normalize_version(bad)

    def test_gate_cli_exit_codes(self):
        self.assertEqual(AGG.main(["gate", "--tag", TAG, "--latest-tag", "v0.12.2"]), 0)
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(AGG.main(["gate", "--tag", TAG, "--latest-tag", TAG]), 1)


# --------------------------------------------------------------------------
# 2. 4 组精确资产白名单
# --------------------------------------------------------------------------


class AssetWhitelistTests(unittest.TestCase):
    def test_exact_asset_names(self):
        self.assertEqual(
            AGG.expected_assets(VERSION),
            {
                "darwin-aarch64": "NebulaShell_0.12.3_aarch64.app.tar.gz",
                "darwin-x86_64": "NebulaShell_0.12.3_x64.app.tar.gz",
                "windows-x86_64": "NebulaShell_0.12.3_x64-setup.exe",
                "linux-x86_64": "NebulaShell_0.12.3_amd64.AppImage",
            },
        )

    def test_unknown_platform_key(self):
        with self.assertRaises(KeyError):
            AGG.asset_name("windows-x86_64-nsis", VERSION)

    def test_cross_platform_sig_rejected(self):
        # macOS 的 .app.tar.gz.sig 塞给 Windows：完整文件名不同，必须失败
        mac_sig = make_sig("NebulaShell_0.12.3_x64.app.tar.gz")
        with self.assertRaises(AGG.SigBindingError):
            AGG.validate_sig_binding(
                "windows-x86_64",
                VERSION,
                mac_sig,
                AGG.release_url(AGG.DEFAULT_REPO, VERSION, "NebulaShell_0.12.3_x64-setup.exe"),
            )

    def test_prefix_confusion_rejected(self):
        # Windows 用 NSIS，前缀 `_x64` 与 macOS 相同，只有完整扩展名能区分
        win_sig = make_sig("NebulaShell_0.12.3_x64-setup.exe")
        with self.assertRaises(AGG.SigBindingError):
            AGG.validate_sig_binding(
                "windows-x86_64",
                VERSION,
                win_sig,
                AGG.release_url(AGG.DEFAULT_REPO, VERSION, "NebulaShell_0.12.3_x64.app.tar.gz"),
            )

    def test_require_bundles_rejects_prefix_lookalikes(self):
        def mutate(assets):
            assets[:] = [a for a in assets if a["name"] != "NebulaShell_0.12.3_amd64.AppImage"]
            assets.append({"name": "NebulaShell_0.12.3_amd64.AppImage.blockmap", "size": 10})

        assets = AGG.assets_by_name(assets_json(mutate=mutate))
        with self.assertRaises(AGG.AssetError):
            AGG.require_bundles(assets, VERSION)

    def test_require_bundles_rejects_zero_size(self):
        def mutate(assets):
            for asset in assets:
                if asset["name"] == "NebulaShell_0.12.3_amd64.AppImage":
                    asset["size"] = 0

        assets = AGG.assets_by_name(assets_json(mutate=mutate))
        with self.assertRaises(AGG.AssetError):
            AGG.require_bundles(assets, VERSION)


# --------------------------------------------------------------------------
# 3. .sig 结构层解析（对齐 t_5a327787 实测格式）
# --------------------------------------------------------------------------


class SigStructureTests(unittest.TestCase):
    def test_parse_real_tab_separated_signature(self):
        fields = AGG.decode_sig(make_sig("NebulaShell_0.12.3_amd64.AppImage"))
        self.assertEqual(fields["file"], "NebulaShell_0.12.3_amd64.AppImage")
        self.assertEqual(fields["version"], VERSION)
        self.assertEqual(fields["timestamp"], str(TS))

    def test_literal_backslash_t_separator_rejected(self):
        # 卡片硬约束：分隔符是真实 Tab 0x09，不是字面量 "\t"
        bad = make_sig("NebulaShell_0.12.3_amd64.AppImage", sep="\\t")
        with self.assertRaises(AGG.SigFormatError):
            AGG.decode_sig(bad)

    def test_missing_untrusted_comment_rejected(self):
        bad = make_sig("NebulaShell_0.12.3_amd64.AppImage", first_line="comment: nope")
        with self.assertRaises(AGG.SigFormatError):
            AGG.decode_sig(bad)

    def test_not_base64_rejected(self):
        with self.assertRaises(AGG.SigFormatError):
            AGG.decode_sig("!!!not base64!!!")

    def test_missing_trusted_comment_rejected(self):
        text = "untrusted comment: x\nQUJD\ntrailing line\n"
        with self.assertRaises(AGG.SigFormatError):
            AGG.decode_sig(base64.b64encode(text.encode()).decode())

    def test_empty_signature_rejected(self):
        with self.assertRaises(AGG.SigFormatError):
            AGG.decode_sig("   ")

    def test_non_positive_timestamp_rejected(self):
        bad = make_sig("NebulaShell_0.12.3_amd64.AppImage", timestamp=0)
        with self.assertRaises(AGG.SigFormatError):
            AGG.decode_sig(bad)

    def test_version_mismatch_rejected(self):
        sig = make_sig("NebulaShell_0.12.3_amd64.AppImage", version="0.12.2")
        with self.assertRaises(AGG.SigBindingError):
            AGG.validate_sig_binding(
                "linux-x86_64",
                VERSION,
                sig,
                AGG.release_url(AGG.DEFAULT_REPO, VERSION, "NebulaShell_0.12.3_amd64.AppImage"),
            )

    def test_file_mismatch_rejected(self):
        sig = make_sig("NebulaShell_0.12.2_amd64.AppImage")
        with self.assertRaises(AGG.SigBindingError):
            AGG.validate_sig_binding(
                "linux-x86_64",
                VERSION,
                sig,
                AGG.release_url(AGG.DEFAULT_REPO, VERSION, "NebulaShell_0.12.3_amd64.AppImage"),
            )

    def test_url_basename_mismatch_rejected(self):
        sig = make_sig("NebulaShell_0.12.3_amd64.AppImage")
        with self.assertRaises(AGG.SigBindingError):
            AGG.validate_sig_binding(
                "linux-x86_64",
                VERSION,
                sig,
                "https://example.com/v0.12.3/NebulaShell_0.12.3_amd64.deb",
            )

    def test_timestamp_before_baseline_rejected(self):
        sig = make_sig("NebulaShell_0.12.3_amd64.AppImage", timestamp=100)
        with self.assertRaises(AGG.SigBindingError):
            AGG.validate_sig_binding(
                "linux-x86_64",
                VERSION,
                sig,
                AGG.release_url(AGG.DEFAULT_REPO, VERSION, "NebulaShell_0.12.3_amd64.AppImage"),
                min_timestamp=TS,
            )

    def test_signature_with_trailing_newline_tolerated(self):
        sig = make_sig("NebulaShell_0.12.3_amd64.AppImage") + "\n"
        fields = AGG.decode_sig(sig)
        self.assertEqual(fields["version"], VERSION)


# --------------------------------------------------------------------------
# 4. latest.json 结构
# --------------------------------------------------------------------------


class LatestJsonTests(unittest.TestCase):
    def signatures(self, version=VERSION):
        return {
            key: make_sig(AGG.asset_name(key, version))
            for key, _ in AGG.PLATFORM_ASSETS
        }

    def test_build_structure(self):
        payload = AGG.build_latest_json(VERSION, "notes", "2026-12-09T12:00:00Z", self.signatures())
        self.assertEqual(list(payload), ["version", "notes", "pub_date", "platforms"])
        self.assertEqual(payload["version"], VERSION)  # 无 v 前缀
        self.assertEqual(
            sorted(payload["platforms"]),
            ["darwin-aarch64", "darwin-x86_64", "linux-x86_64", "windows-x86_64"],
        )
        self.assertEqual(
            payload["platforms"]["windows-x86_64"]["url"],
            "https://github.com/j9kkk/NebulaShell/releases/download/v0.12.3/NebulaShell_0.12.3_x64-setup.exe",
        )
        # signature 是 .sig 原文（单行 base64），不做任何再编码
        self.assertEqual(
            payload["platforms"]["darwin-aarch64"]["signature"],
            self.signatures()["darwin-aarch64"],
        )
        AGG.validate_latest_json(payload, VERSION)

    def test_missing_platform_rejected(self):
        signatures = self.signatures()
        signatures.pop("linux-x86_64")
        with self.assertRaises(AGG.AssetError):
            AGG.build_latest_json(VERSION, "notes", "2026-12-09T12:00:00Z", signatures)

    def test_version_with_v_prefix_rejected(self):
        payload = AGG.build_latest_json(VERSION, "notes", "2026-12-09T12:00:00Z", self.signatures())
        payload["version"] = "v0.12.3"
        with self.assertRaises(AGG.AssetError):
            AGG.validate_latest_json(payload, VERSION)

    def test_wrong_url_rejected(self):
        payload = AGG.build_latest_json(VERSION, "notes", "2026-12-09T12:00:00Z", self.signatures())
        payload["platforms"]["linux-x86_64"]["url"] = payload["platforms"]["linux-x86_64"]["url"].replace(
            "v0.12.3", "v0.12.2"
        )
        with self.assertRaises(AGG.AssetError):
            AGG.validate_latest_json(payload, VERSION)

    def test_extra_platform_key_rejected(self):
        # 若未来重发 MSI 又误留 `windows-x86_64`，这里会挡住双安装包混同
        payload = AGG.build_latest_json(VERSION, "notes", "2026-12-09T12:00:00Z", self.signatures())
        payload["platforms"]["windows-x86_64-nsis"] = payload["platforms"]["windows-x86_64"]
        with self.assertRaises(AGG.AssetError):
            AGG.validate_latest_json(payload, VERSION)

    def test_empty_signature_rejected(self):
        payload = AGG.build_latest_json(VERSION, "notes", "2026-12-09T12:00:00Z", self.signatures())
        payload["platforms"]["darwin-x86_64"]["signature"] = "  "
        with self.assertRaises(AGG.AssetError):
            AGG.validate_latest_json(payload, VERSION)

    def test_pub_date_must_be_utc_iso(self):
        payload = AGG.build_latest_json(VERSION, "notes", "2026-12-09 12:00:00", self.signatures())
        with self.assertRaises(AGG.AssetError):
            AGG.validate_latest_json(payload, VERSION)

    def test_changelog_section_extracted(self):
        changelog = (
            "# 更新日志\n\n## [0.12.3] - 2026-12-09\n\n一条主线：自动更新。\n\n- 条目 A\n\n"
            "## [0.12.2] - 2026-12-09\n\n旧版本。\n"
        )
        section = AGG.extract_changelog_section(changelog, VERSION)
        self.assertIn("一条主线：自动更新。", section)
        self.assertIn("- 条目 A", section)
        self.assertNotIn("旧版本", section)
        self.assertEqual(AGG.extract_changelog_section(changelog, "9.9.9"), "")


# --------------------------------------------------------------------------
# 5. 聚合 / 复核全流程（文件系统夹具）
# --------------------------------------------------------------------------


class FinalizeFlowTests(TempDirMixin):
    def test_build_from_release_ok(self):
        sigs = self.write_sigs()
        payload = AGG.build_from_release(
            TAG,
            assets_json(),
            sigs,
            "## [0.12.3] - 2026-12-09\n\n一条主线：自动更新。\n",
        )
        self.assertEqual(payload["version"], VERSION)
        self.assertIn("一条主线：自动更新。", payload["notes"])
        self.assertEqual(payload["pub_date"], AGG.iso_utc(TS))
        AGG.validate_latest_json(payload, VERSION)

    def test_build_from_release_missing_asset(self):
        def mutate(assets):
            assets[:] = [a for a in assets if a["name"] != "NebulaShell_0.12.3_x64-setup.exe"]

        sigs = self.write_sigs()
        with self.assertRaises(AGG.AssetError):
            AGG.build_from_release(TAG, assets_json(mutate=mutate), sigs, "")

    def test_build_from_release_missing_sig_file(self):
        sigs = self.write_sigs(only={"darwin-aarch64"})
        with self.assertRaises(AGG.AssetError):
            AGG.build_from_release(TAG, assets_json(), sigs, "")

    def test_verify_release_ok(self):
        sigs = self.write_sigs()
        payload = AGG.build_from_release(TAG, assets_json(), sigs, "## [0.12.3]\n\n正文\n")
        assets = assets_json()
        assets["assets"].append({"name": "latest.json", "size": 900})
        summary = AGG.verify_release(TAG, assets, payload, sigs)
        self.assertIn("结构校验通过", summary["latest_json"])

    def test_verify_release_missing_latest_json(self):
        sigs = self.write_sigs()
        payload = AGG.build_from_release(TAG, assets_json(), sigs, "")
        with self.assertRaises(AGG.AssetError):
            AGG.verify_release(TAG, assets_json(), payload)

    def test_verify_detects_stale_latest_json(self):
        sigs = self.write_sigs()
        payload = AGG.build_from_release(TAG, assets_json(), sigs, "")
        payload["platforms"]["linux-x86_64"]["signature"] = make_sig(
            "NebulaShell_0.12.3_amd64.AppImage", timestamp=TS - 1
        )
        assets = assets_json()
        assets["assets"].append({"name": "latest.json", "size": 900})
        with self.assertRaises(AGG.AssetError):
            AGG.verify_release(TAG, assets, payload, sigs)

    def test_build_cli_writes_file(self):
        sigs = self.write_sigs()
        assets_path = self.path("release-assets.json")
        with open(assets_path, "w", encoding="utf-8") as handle:
            json.dump(assets_json(), handle)
        changelog = self.path("CHANGELOG.md")
        with open(changelog, "w", encoding="utf-8") as handle:
            handle.write("## [0.12.3] - 2026-12-09\n\n一条主线。\n")
        out = self.path("latest.json")
        code = AGG.main(
            [
                "build",
                "--tag",
                TAG,
                "--assets-json",
                assets_path,
                "--sigs-dir",
                sigs,
                "--changelog",
                changelog,
                "--out",
                out,
                "--min-sig-timestamp",
                str(TS),
            ]
        )
        self.assertEqual(code, 0)
        with open(out, encoding="utf-8") as handle:
            payload = json.load(handle)
        self.assertEqual(payload["version"], VERSION)
        self.assertEqual(len(payload["platforms"]), 4)

    def test_build_cli_fails_on_version_rollback(self):
        sigs = self.write_sigs()
        assets_path = self.path("release-assets.json")
        with open(assets_path, "w", encoding="utf-8") as handle:
            json.dump(assets_json(), handle)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            code = AGG.main(
                [
                    "build",
                    "--tag",
                    TAG,
                    "--latest-tag",
                    "v0.12.3",
                    "--assets-json",
                    assets_path,
                    "--sigs-dir",
                    sigs,
                    "--out",
                    self.path("latest.json"),
                ]
            )
        self.assertEqual(code, 1)
        self.assertFalse(os.path.exists(self.path("latest.json")))


# --------------------------------------------------------------------------
# 6. 匿名复检（本地 HTTP stub，真实 urllib + 真实 socket）
# --------------------------------------------------------------------------


class _StubServer:
    """按路径脚本化返回响应的本地 HTTP 服务，用于复检脚本的行为测试。"""

    def __init__(self):
        self.routes = {}  # type: dict[str, list[tuple]]
        self.calls = []  # type: list[dict]
        routes, calls = self.routes, self.calls

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format, *args):  # noqa: A002 - 静音
                pass

            def do_GET(self):  # noqa: N802
                calls.append(
                    {
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                    }
                )
                sequence = routes.get(self.path)
                if not sequence:
                    self._send(404, {}, b"")
                    return
                status, headers, body = sequence.pop(0) if len(sequence) > 1 else sequence[0]
                self._send(status, headers, body)

            def _send(self, status, headers, body):
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                if "Content-Length" not in headers:
                    self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if body:
                    self.wfile.write(body)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(5)


class PublicProbeTests(unittest.TestCase):
    def setUp(self):
        self.server = _StubServer()
        self.addCleanup(self.server.stop)
        # 测试里禁用代理（本机有 http_proxy 环境变量，会把 127.0.0.1 也送去代理）
        import urllib.request

        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.sleeps = []

    def sleep(self, seconds):
        self.sleeps.append(seconds)

    def path_of(self, url):
        return urllib.parse.urlsplit(url).path

    def test_url_order_tag_route_before_latest_route(self):
        urls = PROBE.build_urls(TAG, "j9kkk/NebulaShell", self.server.base)
        self.assertEqual(len(urls), 10)
        for url in urls:
            self.server.routes[self.path_of(url)] = [(200, {"Content-Length": "12"}, b"x" * 12)]
        PROBE.probe_urls(urls, opener=self.opener, attempts=1, delay=0, sleep=self.sleep)
        called = [call["path"] for call in self.server.calls]
        self.assertEqual(called, [self.path_of(url) for url in urls])
        self.assertIn("/releases/download/v0.12.3/latest.json", called[0])
        self.assertIn("/releases/latest/download/latest.json", called[5])
        self.assertEqual(len(called), 10)

    def test_retry_on_404_then_success(self):
        url = f"{self.server.base}/a"
        self.server.routes["/a"] = [(404, {}, b""), (200, {"Content-Length": "5"}, b"hello")]
        result = PROBE.probe_url(
            url, opener=self.opener, attempts=3, delay=10, sleep=self.sleep
        )
        self.assertEqual(result["status"], 200)
        self.assertEqual(result["attempts"], 2)
        self.assertEqual(self.sleeps, [10])
        self.assertEqual(len(self.server.calls), 2)

    def test_retry_on_503_then_success(self):
        url = f"{self.server.base}/b"
        self.server.routes["/b"] = [(503, {}, b""), (503, {}, b""), (200, {"Content-Length": "9"}, b"x" * 9)]
        result = PROBE.probe_url(url, opener=self.opener, attempts=6, delay=1, sleep=self.sleep)
        self.assertEqual(result["attempts"], 3)
        self.assertEqual(len(self.sleeps), 2)

    def test_six_404_fail(self):
        url = f"{self.server.base}/c"
        self.server.routes["/c"] = [(404, {}, b"")]
        with self.assertRaises(PROBE.ProbeFailed):
            PROBE.probe_url(url, opener=self.opener, attempts=6, delay=0, sleep=self.sleep)
        self.assertEqual(len(self.server.calls), 6)

    def test_401_fails_fast_without_retry(self):
        url = f"{self.server.base}/d"
        self.server.routes["/d"] = [(401, {}, b"")]
        with self.assertRaises(PROBE.ProbeFatal):
            PROBE.probe_url(url, opener=self.opener, attempts=6, delay=10, sleep=self.sleep)
        self.assertEqual(len(self.server.calls), 1)
        self.assertEqual(self.sleeps, [])

    def test_403_fails_fast_without_retry(self):
        url = f"{self.server.base}/e"
        self.server.routes["/e"] = [(403, {}, b"")]
        with self.assertRaises(PROBE.ProbeFatal):
            PROBE.probe_url(url, opener=self.opener, attempts=6, delay=10, sleep=self.sleep)
        self.assertEqual(len(self.server.calls), 1)
        self.assertEqual(self.sleeps, [])

    def test_redirect_to_empty_body_fails(self):
        # 只看 302 会误判成功；跟随后最终 content-length=0 必须判败
        self.server.routes["/f"] = [(302, {"Location": f"{self.server.base}/f-final", "Content-Length": "0"}, b"")]
        self.server.routes["/f-final"] = [(200, {"Content-Length": "0"}, b"")]
        with self.assertRaises(PROBE.ProbeFailed):
            PROBE.probe_url(f"{self.server.base}/f", opener=self.opener, attempts=1, delay=0, sleep=self.sleep)

    def test_redirect_to_real_body_passes(self):
        self.server.routes["/g"] = [(302, {"Location": f"{self.server.base}/g-final", "Content-Length": "0"}, b"")]
        self.server.routes["/g-final"] = [(200, {"Content-Length": "7"}, b"payload")]
        result = PROBE.probe_url(f"{self.server.base}/g", opener=self.opener, attempts=1, delay=0, sleep=self.sleep)
        self.assertEqual(result["content_length"], 7)

    def test_200_with_body_passes(self):
        url = f"{self.server.base}/h"
        self.server.routes["/h"] = [(200, {"Content-Length": "3"}, b"abc")]
        result = PROBE.probe_url(url, opener=self.opener, attempts=1, delay=0, sleep=self.sleep)
        self.assertEqual(result["status"], 200)
        self.assertEqual(result["content_length"], 3)

    def test_200_with_zero_length_fails(self):
        url = f"{self.server.base}/i"
        self.server.routes["/i"] = [(200, {"Content-Length": "0"}, b"")]
        with self.assertRaises(PROBE.ProbeFailed):
            PROBE.probe_url(url, opener=self.opener, attempts=1, delay=0, sleep=self.sleep)

    def test_content_length_falls_back_to_body_bytes_when_header_absent(self):
        self.assertEqual(PROBE._content_length({}, 7), 7)
        self.assertEqual(PROBE._content_length({"content-length": "12"}, 7), 12)
        self.assertEqual(PROBE._content_length({"content-length": "garbage"}, 7), 7)

    def test_no_authorization_header_sent(self):
        urls = PROBE.build_urls(TAG, "j9kkk/NebulaShell", self.server.base)
        for url in urls:
            self.server.routes[self.path_of(url)] = [(200, {"Content-Length": "4"}, b"sinj")]
        PROBE.probe_urls(urls, opener=self.opener, attempts=1, delay=0, sleep=self.sleep)
        for call in self.server.calls:
            self.assertNotIn("authorization", {key.lower() for key in call["headers"]})

    def test_probe_cli_returns_nonzero_on_failure(self):
        self.server.routes["/releases/download/v0.12.3/latest.json"] = [(403, {}, b"")]
        argv = ["--tag", TAG, "--repo", "j9kkk/NebulaShell", "--base-url", self.server.base, "--attempts", "1"]
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(PROBE.main(argv), 1)

    def test_probe_cli_returns_zero_on_success(self):
        urls = PROBE.build_urls(TAG, "j9kkk/NebulaShell", self.server.base)
        for url in urls:
            self.server.routes[self.path_of(url)] = [(200, {"Content-Length": "4"}, b"sinj")]
        argv = [
            "--tag",
            TAG,
            "--repo",
            "j9kkk/NebulaShell",
            "--base-url",
            self.server.base,
            "--attempts",
            "1",
        ]
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(PROBE.main(argv), 0)


# --------------------------------------------------------------------------
# 7. release.yml 静态检查
# --------------------------------------------------------------------------


def _load_yaml(path):
    """优先 PyYAML（带重复 key 检测），退化到 ruamel.yaml；都没有则直接失败。"""
    text = pathlib.Path(path).read_text(encoding="utf-8")

    class _DupKey(AssertionError):
        pass

    try:
        import yaml  # type: ignore

        class UniqueKeyLoader(yaml.SafeLoader):
            pass

        def _construct_mapping(loader, node, deep=False):
            mapping = {}
            for key_node, value_node in node.value:
                key = loader.construct_object(key_node, deep=deep)
                if key in mapping:
                    raise _DupKey(f"重复的 YAML key：{key!r}（第 {key_node.start_mark.line + 1} 行）")
                mapping[key] = loader.construct_object(value_node, deep=deep)
            return mapping

        UniqueKeyLoader.add_constructor(
            yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_mapping
        )
        data = yaml.load(text, Loader=UniqueKeyLoader)
        # PyYAML 按 YAML 1.1 把裸 on/off 解析成布尔值，这里归一化回字符串键
        if True in data and "on" not in data:
            data["on"] = data.pop(True)
        return data
    except ImportError:
        pass

    from ruamel.yaml import YAML  # type: ignore

    yaml_rt = YAML(typ="safe")
    yaml_rt.allow_duplicate_keys = False  # 重复 key 直接抛 DuplicateKeyError
    return yaml_rt.load(text)


class WorkflowYamlTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.doc = _load_yaml(WORKFLOW_PATH)
        cls.jobs = cls.doc["jobs"]

    def steps(self, job):
        return self.jobs[job]["steps"]

    def step_by_name(self, job, needle):
        for step in self.steps(job):
            if needle in str(step.get("name", "")):
                return step
        raise AssertionError(f"{job} 里找不到名字含 {needle!r} 的 step")

    def run_text(self, job):
        return "\n".join(
            str(step.get("run", "")) for step in self.steps(job) if "run" in step
        )

    def test_yaml_parses_and_jobs_are_exactly_three(self):
        self.assertEqual(sorted(self.jobs), ["finalize-draft", "promote-release", "publish"])

    def test_triggers_cover_tag_and_dispatch(self):
        triggers = self.doc["on"]
        self.assertIn("push", triggers)
        self.assertEqual(triggers["push"]["tags"], ["v*"])
        self.assertIn("workflow_dispatch", triggers)
        self.assertIn("promote_tag", triggers["workflow_dispatch"]["inputs"])

    def test_publish_matrix_stops_msi_and_names_exact_assets(self):
        matrix = self.jobs["publish"]["strategy"]["matrix"]["include"]
        self.assertEqual(len(matrix), 4)
        by_label = {entry["label"]: entry for entry in matrix}
        self.assertEqual(by_label["windows-x64"]["bundler_args"], "--bundles nsis")
        self.assertEqual(by_label["macOS-arm64"]["target_triple"], "aarch64-apple-darwin")
        self.assertEqual(by_label["macOS-x64"]["target_triple"], "x86_64-apple-darwin")
        self.assertEqual(
            {entry["updater_asset"] for entry in matrix},
            {
                "NebulaShell_VERSION_aarch64.app.tar.gz",
                "NebulaShell_VERSION_x64.app.tar.gz",
                "NebulaShell_VERSION_x64-setup.exe",
                "NebulaShell_VERSION_amd64.AppImage",
            },
        )
        self.assertNotIn("msi", json.dumps(matrix, ensure_ascii=False).lower())

    def test_publish_job_guard_covers_both_modes(self):
        condition = self.jobs["publish"]["if"]
        self.assertIn("github.ref_type == 'tag'", condition)
        self.assertIn("inputs.promote_tag == ''", condition)

    def test_appimage_extract_and_run_env_present(self):
        self.assertEqual(self.doc["env"]["APPIMAGE_EXTRACT_AND_RUN"], "1")

    def test_tauri_action_flags(self):
        step = self.step_by_name("publish", "构建并发布草稿")
        self.assertEqual(step["uses"], "tauri-apps/tauri-action@v1")
        self.assertIs(step["with"]["releaseDraft"], True)
        self.assertIs(step["with"]["uploadUpdaterJson"], False)
        secrets = {key: str(value) for key, value in step["env"].items()}
        self.assertIn("secrets.TAURI_SIGNING_PRIVATE_KEY", secrets["TAURI_SIGNING_PRIVATE_KEY"])
        self.assertIn(
            "secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
            secrets["TAURI_SIGNING_PRIVATE_KEY_PASSWORD"],
        )
        self.assertIn("secrets.GITHUB_TOKEN", secrets["GITHUB_TOKEN"])
        self.assertIn("--config src-tauri/tauri.release.conf.json", str(step["with"]["args"]))
        self.assertIn("github.ref_type == 'tag'", str(step["with"]["args"]))

    def test_release_body_msi_guidance(self):
        body = str(self.step_by_name("publish", "构建并发布草稿")["with"]["releaseBody"])
        self.assertIn("v0.12.2", body)
        self.assertIn("先卸载旧版", body)
        self.assertIn("*_x64-setup.exe", body)
        self.assertIn("*_amd64.AppImage", body)
        # 安装说明里不得再列 .msi
        install_rows = [line for line in body.splitlines() if line.strip().startswith("| Windows")]
        self.assertTrue(install_rows)
        self.assertNotIn(".msi", " ".join(install_rows))

    def test_layer1_signature_step(self):
        step = self.step_by_name("publish", "第 1 层")
        self.assertEqual(step["if"], "github.ref_type == 'tag'")
        run = str(step["run"])
        self.assertIn("verify_bundle_sig", run)
        self.assertIn("--config", run)
        self.assertIn("--expected-version", run)
        self.assertIn("${GITHUB_REF_NAME#v}", run)
        # 禁止按 mtime 猜最新产物
        self.assertNotIn("ls target", run)
        self.assertNotIn("| tail", run)

    def test_finalize_job_shape(self):
        job = self.jobs["finalize-draft"]
        self.assertEqual(job["needs"], "publish")
        self.assertEqual(job["if"], "github.ref_type == 'tag'")
        self.assertEqual(job["runs-on"], "ubuntu-22.04")
        self.assertEqual(job["permissions"]["contents"], "write")

    def test_finalize_steps_enforce_all_gates(self):
        run = self.run_text("finalize-draft")
        self.assertIn("release-latest-json.py gate", run)
        self.assertIn("--latest-json-missing", run)
        self.assertIn("gh release download", run)
        self.assertIn("release-latest-json.py build", run)
        self.assertIn("gh release upload", run)
        self.assertIn("--clobber", run)
        self.assertIn("release-latest-json.py verify", run)
        self.assertIn("GITHUB_STEP_SUMMARY", run)
        # 门禁与聚合共用同一份最新版本信息，避免 build 里的二次门禁退化成「首版放行」
        build_step = self.step_by_name("finalize-draft", "结构层验签")
        self.assertIn("steps.gate.outputs.latest_tag", str(build_step["env"]["LATEST_TAG"]))
        self.assertIn(
            "steps.gate.outputs.latest_json_missing", str(build_step["env"]["LATEST_JSON_MISSING"])
        )
        # 草稿闸门：不得出现直接把 draft 转正式的命令
        self.assertNotIn("--draft=false", run)

    def test_promote_job_guard_and_probe(self):
        job = self.jobs["promote-release"]
        self.assertEqual(
            job["if"], "github.event_name == 'workflow_dispatch' && inputs.promote_tag != ''"
        )
        run = self.run_text("promote-release")
        self.assertIn('gh release edit "$TAG" --draft=false', run)
        self.assertIn("release-public-probe.py", run)
        self.assertIn("--attempts 6", run)
        self.assertIn("--delay 10", run)
        self.assertIn("release-latest-json.py verify", run)

    def test_no_mtime_based_bundle_discovery_anywhere(self):
        for job in self.jobs:
            for step in self.steps(job):
                run = str(step.get("run", ""))
                self.assertNotIn("ls -t", run)
                self.assertNotIn("find .* -newer", run)

    def test_workflow_files_scope_untouched(self):
        # 本卡的改动范围：只允许 release.yml + 两个脚本 + 单测
        for forbidden in ("ci.yml", "pages.yml"):
            path = ROOT / ".github" / "workflows" / forbidden
            self.assertTrue(path.exists(), f"{path} 不应被删除")
        self.assertEqual((ROOT / "src-tauri" / "tauri.conf.json").exists(), True)


if __name__ == "__main__":
    unittest.main(verbosity=2)