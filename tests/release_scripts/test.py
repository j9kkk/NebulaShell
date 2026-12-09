"""转发入口：`python3 -m unittest tests/release_scripts.test.py` 的导入垫片。

unittest 会把命令行里的 `tests/release_scripts.test.py` 归一成模块名
`tests.release_scripts.test` 再导入，而真实测试正文放在同级的
`tests/release_scripts.test.py`（文件名带点，正是发版卡里约定的路径）。
这里按路径加载真实文件并把其中的 TestCase 暴露到当前模块，避免测试正文
维护两份实现。
"""

import importlib.util
import pathlib
import unittest

_FLAT = pathlib.Path(__file__).resolve().parent.parent / "release_scripts.test.py"

_spec = importlib.util.spec_from_file_location("_release_scripts_flat", _FLAT)
if _spec is None or _spec.loader is None:  # pragma: no cover - 环境异常
    raise RuntimeError(f"无法加载测试正文：{_FLAT}")
_module = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_module)


def load_tests(loader, standard_tests, pattern):
    """标准 load_tests 协议：把真实模块里的用例交给 unittest。"""
    return loader.loadTestsFromModule(_module)


for _name, _value in vars(_module).items():
    if isinstance(_value, type) and issubclass(_value, unittest.TestCase):
        globals()[_name] = _value