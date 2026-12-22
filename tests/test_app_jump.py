"""跳回原会话：卡上带桌面 app 会话的深链接，点「知道了」这类 jump 选项后跳过去。

python3 -m unittest tests.test_app_jump -v
只校验服务端怎么收 app / jump 两个字段，不起服务。
"""
import os
import sys
import unittest

import tempfile

_home = tempfile.mkdtemp(prefix="decide-jump-")
with open(os.path.join(_home, "key"), "w") as f:
    f.write("test-key-0123456789abcdef0123456789")  # gitleaks:allow (test-only key)
os.environ.setdefault("DECIDE_HOME", _home)
os.environ.setdefault("DECIDE_KEY_FILE", os.path.join(_home, "key"))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server"))
import decide_server as ds  # noqa: E402

URL = "claude://claude.ai/epitaxy/local_90e90b59-e3a0-49d1-86e7-1f55b86c9cc7"
OPTS = [{"id": "seen", "label": "知道了", "jump": True}, {"id": "drop", "label": "不要", "style": "bad"}]


class AppJump(unittest.TestCase):
    def test_link_and_jump_kept(self):
        spec = ds.clean_spec({"kind": "perm", "title": "去 app 里点开始 · 试", "app": {"url": URL, "t": "原会话"}, "options": OPTS})
        self.assertEqual(spec["app"], {"url": URL, "t": "原会话"})
        self.assertTrue(spec["options"][0]["jump"])
        self.assertNotIn("jump", spec["options"][1])

    def test_jump_must_be_true(self):
        opts = [{"id": "seen", "label": "知道了", "jump": "false"}, {"id": "drop", "label": "不要", "jump": 1}]
        spec = ds.clean_spec({"kind": "perm", "title": "去 app 里点开始 · 试", "app": {"url": URL}, "options": opts})
        self.assertFalse(any("jump" in o for o in spec["options"]))

    def test_jump_without_link_dropped(self):
        spec = ds.clean_spec({"kind": "perm", "title": "去 app 里点开始 · 试", "options": OPTS})
        self.assertNotIn("app", spec)
        self.assertNotIn("jump", spec["options"][0])

    def test_only_desktop_session_links(self):
        for bad in ("https://example.com/x", "claude://claude.ai/epitaxy/local_1", "javascript:alert(1)",
                    URL + "?x=1", "claude://evil/epitaxy/local_90e90b59-e3a0-49d1-86e7-1f55b86c9cc7"):
            with self.assertRaises(ds.Bad, msg=bad):
                ds.clean_spec({"kind": "ask", "title": "试 · 链接", "app": {"url": bad}, "options": OPTS})
        for bad in ({}, [], False, "x"):
            with self.assertRaises(ds.Bad, msg=repr(bad)):
                ds.clean_spec({"kind": "ask", "title": "试 · 链接", "app": bad, "options": OPTS})


if __name__ == "__main__":
    unittest.main()
