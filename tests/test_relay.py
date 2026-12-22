"""补送巡检测试：listen 被杀后，已答未送的卡由 decide relay 经会话收件 socket 敲门，会话跑 decide inbox 取走。

python3 -m unittest discover -s tests -v
只用标准库；起一个临时 decide 服务和一个假的会话收件 socket，跑完就删，不碰 ~/.claude、~/.cache 和生产服务。
"""
import argparse
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stdout
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEY = "test-key-relay-0123456789abcdef0123"  # gitleaks:allow (test-only key)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def load_cli():
    loader = importlib.machinery.SourceFileLoader("decide_cli_relay", os.path.join(ROOT, "bin", "decide"))
    spec = importlib.util.spec_from_loader("decide_cli_relay", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


dc = load_cli()


def card(i, sess="s1", at=0.0, **kw):
    return {"id": f"c{i}", "seq": i, "title": f"卡 {i}", "project": "p", "session": sess, "at": at,
            "choice": ["a"], "said": False, "watched": False, **kw}


class Plan(unittest.TestCase):
    NOW = 1_000_000.0
    LIVE = {"s1": {"status": "idle", "messagingSocketPath": "/tmp/x.sock", "pid": 1}}

    def plan(self, cards, listening=None, live=None, state=None):
        return dc.relay_plan(self.NOW, cards, listening or {}, self.LIVE if live is None else live,
                             {"since": self.NOW - 86000} if state is None else state)

    def test_rings_idle_session_after_age(self):
        rings, stuck, st = self.plan([card(1, at=self.NOW - 130), card(2, at=self.NOW - 30)])
        self.assertEqual([[c["id"] for c in cs] for _, _, cs in rings], [["c1"]])  # 30 秒的先让 listen / 钩子送
        self.assertEqual(stuck, [])
        self.assertEqual(st["since"], self.NOW - 86000)

    def test_skips(self):
        old = self.NOW - 600
        cases = {
            "listening": dict(cards=[card(1, at=old)], listening={"s1": True}),
            "busy": dict(cards=[card(1, at=old)], live={"s1": {**self.LIVE["s1"], "status": "busy"}}),
            "watched": dict(cards=[card(1, at=old, watched=True)]),
            "chat only": dict(cards=[card(1, at=old, choice=["chat"])]),
            "before install": dict(cards=[card(1, at=old)], state={"since": self.NOW - 60}),
            "too old": dict(cards=[card(1, at=self.NOW - 90000)], state={"since": 1}),
        }
        for name, kw in cases.items():
            rings, stuck, _ = self.plan(**kw)
            self.assertEqual((rings, stuck), ([], []), name)

    def test_first_run_sets_baseline(self):
        rings, _, st = self.plan([card(1, at=self.NOW - 600)], state={})
        self.assertEqual(rings, [])
        self.assertEqual(st["since"], self.NOW)

    def test_retry_interval_and_fresh_card(self):
        st = {"since": 1, "rung": {f"c1@{int(self.NOW - 400)}": [self.NOW - 300]}}
        rings, _, _ = self.plan([card(1, at=self.NOW - 400)], state=st)
        self.assertEqual(rings, [])  # 5 分钟前刚敲过
        rings, _, nxt = self.plan([card(1, at=self.NOW - 400), card(2, at=self.NOW - 200)], state=st)
        self.assertEqual([c["id"] for c in rings[0][2]], ["c2"])  # 新答的卡不等间隔；冷却中的旧卡不跟着耗次数
        self.assertEqual(nxt["rung"][f"c1@{int(self.NOW - 400)}"], [self.NOW - 300])
        rings, _, _ = self.plan([card(1, at=self.NOW - 900)], state={"since": 1, "rung": {f"c1@{int(self.NOW - 900)}": [self.NOW - 700]}})
        self.assertEqual(len(rings), 1)

    def test_stuck_after_three_rings(self):
        k = f"c1@{int(self.NOW - 2100)}"
        st = {"since": 1, "rung": {k: [self.NOW - 2000, self.NOW - 1300, self.NOW - 650]}}
        rings, stuck, nxt = self.plan([card(1, at=self.NOW - 2100)], state=st)
        self.assertEqual(rings, [])
        self.assertEqual([x["id"] for x in stuck], ["c1"])
        self.assertIn("3 次", stuck[0]["why"])
        self.assertEqual(nxt["rung"][k], st["rung"][k])
        # 撤回后重答：新答案不继承上一次的次数
        rings, stuck, _ = self.plan([card(1, at=self.NOW - 150)], state=st)
        self.assertEqual(([c["id"] for c in rings[0][2]], stuck), (["c1"], []))

    def test_per_card_stuck(self):
        # 同一会话：旧卡敲满三次交给催办，新卡照敲，不被旧卡拖住
        st = {"since": 1, "rung": {f"c1@{int(self.NOW - 2100)}": [self.NOW - 2000, self.NOW - 1300, self.NOW - 650]}}
        rings, stuck, _ = self.plan([card(1, at=self.NOW - 2100), card(2, at=self.NOW - 150)], state=st)
        self.assertEqual([c["id"] for c in rings[0][2]], ["c2"])
        self.assertEqual([x["id"] for x in stuck], ["c1"])
        # 没开着的会话：只有答满 20 分钟的那张进催办，各记各的时间
        rings, stuck, _ = self.plan([card(1, sess="gone", at=self.NOW - 1800), card(2, sess="gone", at=self.NOW - 120)])
        self.assertEqual(rings, [])
        self.assertEqual([(x["id"], x["since"]) for x in stuck], [("c1", int((self.NOW - 1800) * 1000))])

    def test_offline_session(self):
        rings, stuck, _ = self.plan([card(1, sess="gone", at=self.NOW - 300)])
        self.assertEqual((rings, stuck), ([], []))  # 刚答 5 分钟：先不提醒，会话可能马上开
        rings, stuck, _ = self.plan([card(1, sess="gone", at=self.NOW - 1300)])
        self.assertEqual(rings, [])
        self.assertEqual((stuck[0]["id"], stuck[0]["why"]), ("c1", "会话没开着"))

    def test_watched_keeps_ring_history(self):
        k = f"c1@{int(self.NOW - 1600)}"
        st = {"since": 1, "rung": {k: [self.NOW - 1500, self.NOW - 800]}}
        rings, _, nxt = self.plan([card(1, at=self.NOW - 1600, watched=True)], state=st)
        self.assertEqual(rings, [])
        self.assertEqual(nxt["rung"][k], st["rung"][k])  # wait 盯着时不敲，但敲过几次照记

    def test_relay_ring_recognition(self):
        self.assertTrue(dc.is_relay_ring(dc.relay_text([card(1)])))
        self.assertFalse(dc.is_relay_ring("你刚才那条【decide 补送】是什么？07 返修"))
        self.assertFalse(dc.is_relay_ring(dc.relay_text([card(1)]) + "\n我的意见：07 返修"))

    def test_rung_history_dropped_once_delivered(self):
        _, _, nxt = self.plan([], state={"since": 1, "rung": {"c9": [self.NOW - 100]}})
        self.assertEqual(nxt["rung"], {})


class HookHeard(unittest.TestCase):
    """补送巡检敲的门会触发 UserPromptSubmit 钩子：照常补送答案，但不能当成用户说话去停「在对话里说」的提醒。"""

    def run_hook(self, prompt, old=False):
        calls = []

        def fake_http(c, method, path, body=None, timeout=70, **kw):
            calls.append((method, path, body))
            if path == "/api/hook" and old:
                raise dc.ApiError(404, "没有这个接口")
            if path in ("/api/hook",) or path.startswith("/api/session"):
                return {"now": 100.0, "listening": False, "pending": [], "unacked": []}
            return {}
        stdin = io.StringIO(json.dumps({"session_id": "s-hook", "prompt": prompt}))
        with mock.patch.object(dc, "http", fake_http), mock.patch.object(dc, "hook_conf", lambda: {"key": "k", "base": "x"}), \
                mock.patch.object(dc.sys, "stdin", stdin), redirect_stdout(io.StringIO()):
            dc.cmd_hook(argparse.Namespace(event="prompt"))
        return calls

    def test_relay_ring_does_not_mark_heard(self):
        said = lambda text: [b["said"] for _, p, b in self.run_hook(text) if p == "/api/hook"]  # noqa: E731
        self.assertEqual(said(dc.relay_text([card(7, title="N7")])), [False])
        self.assertEqual(said("【decide 补送】那条我看到了，07 返修"), [True])
        self.assertEqual(said("07 返修，字再大一点"), [True])

    def test_one_trip_and_old_server(self):
        """新服务端一趟办完；服务端还是旧版就退回两趟，一样不误标"""
        self.assertEqual(len(self.run_hook("07 返修")), 1)
        paths = lambda text: [p for _, p, _ in self.run_hook(text, old=True)]  # noqa: E731
        self.assertEqual(paths("07 返修"), ["/api/hook", "/api/heard", "/api/session?session=s-hook"])
        self.assertEqual(paths(dc.relay_text([card(7)])), ["/api/hook", "/api/session?session=s-hook"])


class SaidFirst(unittest.TestCase):
    """他写了话的，输出里话在前、点的选项在后，并提醒以话为准"""

    def test_words_before_option(self):
        c = lambda **a: {"id": "x1", "seq": 7, "title": "这版能不能发", "status": "answered", "updated": 1.0, "answer": {"at": 1.0, **a}}  # noqa: E731
        both = dc.fmt_card(c(choice=["o1"], labels=["就用这版"], note="动作不对\n重做"))
        self.assertLess(both.index("动作不对 / 重做"), both.index("就用这版"))
        only = dc.fmt_card(c(choice=["note"], labels=["写了意见"], note="再看看"))
        self.assertIn("他写的：「再看看」", only)
        self.assertNotIn("点了", only)
        plain = c(choice=["o1"], labels=["就用这版"], note="")
        self.assertIn("→  就用这版", dc.fmt_card(plain))
        self.assertEqual(dc.said_note([plain]), [])
        self.assertIn("以话为准", dc.answers_text([c(choice=["o1"], labels=["A"], note="不对")], "t"))


class Inbox:
    """假的会话收件 socket：收下每条连接的全部内容。"""

    def __init__(self, path):
        self.path, self.got = path, []
        self.srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.srv.bind(path)
        self.srv.listen(4)
        threading.Thread(target=self.loop, daemon=True).start()

    def loop(self):
        while True:
            try:
                conn, _ = self.srv.accept()
            except OSError:
                return
            buf = b""
            with conn:
                while True:
                    b = conn.recv(65536)
                    if not b:
                        break
                    buf += b
            self.got.append(buf.decode())

    def close(self):
        self.srv.close()


class Live(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="dr-", dir="/tmp")  # socket 路径要短
        with open(os.path.join(cls.tmp, "key"), "w") as f:
            f.write(KEY)
        cls.port = free_port()
        cls.base = f"http://127.0.0.1:{cls.port}"
        env = dict(os.environ, DECIDE_HOME=cls.tmp, DECIDE_PORT=str(cls.port), DECIDE_KEY=KEY,
                   DECIDE_KEY_FILE=os.path.join(cls.tmp, "key"), DECIDE_MEDIA=os.path.join(cls.tmp, "media"),
                   DECIDE_CONFIG=os.path.join(cls.tmp, "none.json"), DECIDE_INTAKE_CONF=os.path.join(cls.tmp, "no-intake.json"))
        cls.proc = subprocess.Popen([sys.executable, os.path.join(ROOT, "server", "decide_server.py")], env=env,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                urllib.request.urlopen(cls.base + "/api/health", timeout=1)
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("服务没起来")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait(5)
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def req(self, path, method="GET", body=None):
        h = {"X-Decide-Key": KEY}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        r = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(r, timeout=10) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read() or b"{}")

    def card(self, sess, title="挑一版", kind="choose"):
        body = {"project": "rl", "kind": kind, "title": title, "session": sess,
                "options": [{"id": "a", "label": "A 版"}, {"id": "b", "label": "B 版"}]}
        code, j = self.req("/api/cards", "POST", body)
        self.assertEqual(code, 201, j)
        return j["id"]

    def test_undelivered_endpoint(self):
        a = self.card("ud-1", "要送的")
        b = self.card("ud-1", "还待定")
        c = self.card("", "没会话的")
        d = self.card("ud-2", "已经送过的")
        for x in (a, c, d):
            self.assertEqual(self.req(f"/api/cards/{x}/answer", "POST", {"choice": ["a"], "note": "好"})[0], 200)
        self.req("/api/ack", "POST", {"ids": [d]})
        code, perm = self.req("/api/cards", "POST", {"project": "rl", "kind": "perm", "title": "允许 ls？", "session": "ud-1"})
        if code == 201:
            _, pc = self.req(f"/api/cards/{perm['id']}")
            self.req(f"/api/cards/{perm['id']}/answer", "POST", {"choice": [pc["options"][0]["id"]]})
        code, j = self.req("/api/undelivered")
        self.assertEqual(code, 200, j)
        mine = [x for x in j["cards"] if x["session"] in ("ud-1", "ud-2", "")]
        self.assertEqual([x["id"] for x in mine], [a])
        self.assertEqual((mine[0]["choice"], mine[0]["watched"]), (["a"], False))
        self.assertFalse(j["listening"]["ud-1"])
        self.req(f"/api/cards?ids={a}&watch=1")  # decide wait 在等这张
        self.req("/api/listen?session=ud-1&timeout=1")
        j = self.req("/api/undelivered")[1]
        mine = [x for x in j["cards"] if x["id"] == a][0]
        self.assertTrue(mine["watched"])
        self.assertTrue(j["listening"]["ud-1"])
        self.req("/api/ack", "POST", {"ids": [a]})

    def test_relay_rings_then_inbox_acks(self):
        sess = "relay-sess-1"
        cid = self.card(sess, "N23 浴室远景")
        self.assertEqual(self.req(f"/api/cards/{cid}/answer", "POST", {"choice": ["b"], "note": "字再大一点"})[0], 200)
        home = tempfile.mkdtemp(prefix="dh-", dir="/tmp")
        sessdir, cache = os.path.join(home, "s"), os.path.join(home, "c")
        os.makedirs(sessdir)
        os.makedirs(cache)
        sock = os.path.join(home, "in.sock")
        inbox = Inbox(sock)
        with open(os.path.join(sessdir, f"{os.getpid()}.json"), "w") as f:
            json.dump({"pid": os.getpid(), "sessionId": sess, "messagingSocketPath": sock, "status": "idle",
                       "name": "测试会话", "updatedAt": 1}, f)
        stale = os.path.join(sessdir, "999999.json")  # 进程早没了的登记不算
        with open(stale, "w") as f:
            json.dump({"pid": 999999, "sessionId": sess, "messagingSocketPath": sock, "status": "idle", "updatedAt": 9}, f)
        conf = {"base": self.base, "key": KEY}
        args = argparse.Namespace(dry_run=False, install=False, uninstall=False, status=False)
        patches = [mock.patch.object(dc, n, v) for n, v in (
            ("SESS_DIR", sessdir), ("LOCK_DIR", cache), ("RELAY_STATE", os.path.join(cache, "relay.json")),
            ("RELAY_STUCK", os.path.join(cache, "stuck.json")), ("RELAY_LOG", os.path.join(cache, "relay.log")),
            ("conf", lambda: conf))]
        for p in patches:
            p.start()
        try:
            for i, bad in enumerate([{"pid": os.getpid(), "sessionId": ["x"], "messagingSocketPath": sock},
                                     {"pid": 10 ** 30, "sessionId": "big", "messagingSocketPath": sock},
                                     {"pid": os.getpid(), "sessionId": sess, "messagingSocketPath": {"p": 1}},
                                     {"pid": os.getpid(), "sessionId": sess, "messagingSocketPath": sock, "updatedAt": "x"},
                                     [1, 2]]):
                with open(os.path.join(sessdir, f"bad{i}.json"), "w") as f:
                    json.dump(bad, f)
            with open(os.path.join(sessdir, "broken.json"), "w") as f:
                f.write("{")
            self.assertEqual(dc.live_sessions()[sess]["pid"], os.getpid())
            # 登记的启动时间对不上（pid 被复用、socket 残留）：不算开着
            with mock.patch.object(dc, "proc_starts", lambda pids: {os.getpid(): "Thu Jan  1 00:00:00 2026"}):
                with open(os.path.join(sessdir, "reused.json"), "w") as f:
                    json.dump({"pid": os.getpid(), "sessionId": "reused", "messagingSocketPath": sock, "status": "idle",
                               "procStart": "Sat Dec 19 12:36:53 2026"}, f)
                self.assertNotIn("reused", dc.live_sessions())
                self.assertIn(sess, dc.live_sessions())  # 没写启动时间的照旧
            starts = dc.proc_starts([os.getpid()])
            self.assertRegex(starts[os.getpid()], r"^\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$")
            with open(dc.RELAY_STATE, "w") as f:
                json.dump({"since": time.time() - 3600}, f)
            t0 = time.time()
            with mock.patch.object(dc.time, "time", lambda: t0 + 200):
                self.assertEqual(dc.cmd_relay(args), 0)
            for _ in range(50):
                if inbox.got:
                    break
                time.sleep(0.05)
            self.assertEqual(len(inbox.got), 1)
            msg = json.loads(inbox.got[0].strip())
            self.assertEqual((msg["type"], msg["message"]["role"]), ("user", "user"))
            self.assertIn("decide inbox", msg["message"]["content"])
            self.assertIn("N23 浴室远景", msg["message"]["content"])
            with open(dc.RELAY_STATE) as f:
                rung = json.load(f)["rung"]
            self.assertEqual([len(v) for k, v in rung.items() if k.startswith(cid + "@")], [1])
            # 下一轮：刚敲过，不重复敲
            with mock.patch.object(dc.time, "time", lambda: t0 + 260):
                dc.cmd_relay(args)
            time.sleep(0.2)
            self.assertEqual(len(inbox.got), 1)
            # 会话照消息跑 decide inbox：拿到答案并 ack
            out = io.StringIO()
            with mock.patch.object(dc, "SESSION", sess), redirect_stdout(out):
                self.assertEqual(dc.cmd_inbox(argparse.Namespace()), 0)
            self.assertIn("B 版", out.getvalue())
            self.assertIn("字再大一点", out.getvalue())
            self.assertNotIn(cid, [x["id"] for x in self.req("/api/undelivered")[1]["cards"]])
            out = io.StringIO()
            with mock.patch.object(dc, "SESSION", sess), redirect_stdout(out):
                dc.cmd_inbox(argparse.Namespace())
            self.assertIn("没有待送的答案", out.getvalue())
            # 送到之后：敲门记录清掉，stuck 为空
            with mock.patch.object(dc.time, "time", lambda: t0 + 900):
                dc.cmd_relay(args)
            with open(dc.RELAY_STATE) as f:
                self.assertEqual(json.load(f)["rung"], {})
            with open(dc.RELAY_STUCK) as f:
                self.assertEqual(json.load(f), [])
        finally:
            for p in patches:
                p.stop()
            inbox.close()
            shutil.rmtree(home, ignore_errors=True)

    # ---------- 「在对话里说」切到会话 ----------
    APP = {"url": "claude://claude.ai/epitaxy/local_90e90b59-e3a0-49d1-86e7-1f55b86c9cc7", "t": "测试会话"}

    def app_card(self, sess, title, app=True):
        if not app:
            return self.card(sess, title)
        code, j = self.req("/api/cards", "POST", {"project": "rl", "session": sess, "kind": "ask", "title": title, "app": self.APP})
        self.assertEqual(code, 201, j)
        return j["id"]

    def chat(self, ids, **kw):
        code, j = self.req("/api/chat", "POST", dict({"ids": ids, "device": "Windows"}, **kw))
        self.assertEqual(code, 200)
        return j

    def answer(self, cid):
        return [x for x in self.req(f"/api/cards?ids={cid}")[1]["cards"] if x["id"] == cid][0]["answer"]

    def test_chat_page_opens_only_when_nobody_hears(self):
        cid = self.app_card("jump-none", "没人在听")
        j = self.chat([cid], device="Mac", can_open=True)
        self.assertTrue(j["open"])
        self.assertTrue(self.answer(cid)["opened"])
        self.assertTrue([x for x in self.req("/api/undelivered")[1]["cards"] if x["id"] == cid][0]["opened"])
        # 有 listen 连着：交给它切，网页不动手
        cid = self.app_card("jump-live", "有人在听")
        got = []
        t = threading.Thread(target=lambda: got.append(self.req("/api/listen?session=jump-live&timeout=20")[1]))
        t.start()
        time.sleep(0.5)
        j = self.chat([cid], device="Mac", can_open=True)
        t.join(10)
        self.assertEqual((j["open"], j["hearing"]), (False, True))
        self.assertEqual([x["id"] for x in got[0]["cards"]], [cid])
        self.assertNotIn("opened", self.answer(cid))
        # listen 刚拿着上一张走了：这一刻没人在等，网页自己开
        cid = self.app_card("jump-live", "监听刚走")
        self.assertTrue(self.chat([cid], device="Mac", can_open=True)["open"])
        # 同一组里新旧卡混着：整组由网页打开，旧卡不留给巡检再切一次
        a, b = self.app_card("jump-mix", "新卡"), self.app_card("jump-mix", "旧卡没链接", app=False)
        self.assertTrue(self.chat([a, b], device="Mac", can_open=True)["open"])
        self.assertEqual([self.answer(i).get("opened") for i in (a, b)], [True, True])
        # 副屏打不开 app；没有会话链接的卡也不叫网页开
        self.assertFalse(self.chat([self.app_card("jump-win", "副屏点的")])["open"])
        self.assertFalse(self.chat([self.app_card("jump-noapp", "没链接的", app=False)], device="Mac", can_open=True)["open"])

    def test_listen_opens_session_before_grace(self):
        cid = self.app_card("jump-listen", "监听切会话")
        self.chat([cid])
        opened, home = [], tempfile.mkdtemp(prefix="dj-", dir="/tmp")
        run = lambda cmd, **kw: opened.append(cmd) or subprocess.CompletedProcess(cmd, 0)
        with mock.patch.object(dc, "SESSION", "jump-listen"), mock.patch.object(dc, "LOCK_DIR", home), \
                mock.patch.object(dc, "JUMPED", os.path.join(home, "j.json")), \
                mock.patch.object(dc, "conf", lambda: {"base": self.base, "key": KEY}), \
                mock.patch.object(dc.sys, "platform", "darwin"), mock.patch.object(dc.subprocess, "run", run), \
                mock.patch.dict(os.environ), redirect_stdout(io.StringIO()) as out:
            os.environ.pop("DECIDE_NO_JUMP", None)
            self.assertEqual(dc.cmd_listen(argparse.Namespace(timeout=20, grace=1)), 0)
        shutil.rmtree(home, ignore_errors=True)
        self.assertEqual(opened, [["/usr/bin/open", self.APP["url"]]])
        self.assertIn("在对话里说", out.getvalue())

    def test_one_click_opens_once_across_processes(self):
        cid = self.app_card("jump-relay", "巡检切会话")
        self.chat([cid])
        other = dict(self.APP, url=self.APP["url"][:-1] + "0")
        opened, home = [], tempfile.mkdtemp(prefix="dj-", dir="/tmp")
        run = lambda cmd, **kw: opened.append(cmd[1]) or subprocess.CompletedProcess(cmd, 0)
        cards = [x for x in self.req("/api/undelivered")[1]["cards"] if x["id"] == cid]
        with mock.patch.object(dc, "JUMPED", os.path.join(home, "sub", "j.json")), \
                mock.patch.object(dc.sys, "platform", "darwin"), mock.patch.object(dc.subprocess, "run", run), \
                mock.patch.dict(os.environ):
            os.environ.pop("DECIDE_NO_JUMP", None)
            # 先点了没人听的另一个会话、再点这个：监听先切到这个，下一轮巡检看到早点的那张也不跳回去
            early = dict(cards[0], id="early", app=other, at=cards[0]["at"] - 10)
            self.assertEqual(dc.jump_to_chat(cards), self.APP["url"])
            self.assertIsNone(dc.jump_to_chat(cards + [early]))
            self.assertIsNone(dc.jump_to_chat([early]))
            self.assertEqual(opened, [self.APP["url"]])
            # 网页自己打开过更晚点的：记下来，之后早点的单独来也不切
            t = cards[0]["at"]
            self.assertIsNone(dc.jump_to_chat([dict(cards[0], at=t + 0.5, opened=True)]))
            self.assertIsNone(dc.jump_to_chat([dict(cards[0], at=t + 0.4)]))
            self.assertEqual(opened, [self.APP["url"]])
            # 撤回后重新点「在对话里说」是另一次点击
            self.assertEqual(dc.jump_to_chat([dict(cards[0], at=cards[0]["at"] + 1)]), self.APP["url"])
            # open 失败不记账，下一轮再试
            with mock.patch.object(dc.subprocess, "run", lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1)):
                self.assertIsNone(dc.jump_to_chat([dict(cards[0], at=cards[0]["at"] + 2)]))
            self.assertEqual(dc.jump_to_chat([dict(cards[0], at=cards[0]["at"] + 2)]), self.APP["url"])
            os.environ["DECIDE_NO_JUMP"] = "1"
            self.assertIsNone(dc.jump_to_chat([dict(cards[0], at=cards[0]["at"] + 3)]))
            os.environ.pop("DECIDE_NO_JUMP")
            with open(dc.JUMPED, "w") as f:  # 记录坏了（或钟跳到将来）照样能切
                f.write("{")
            self.assertEqual(dc.jump_to_chat([dict(cards[0], at=cards[0]["at"] + 3)]), self.APP["url"])
            with open(dc.JUMPED, "w") as f:
                f.write("99999999999")
            self.assertEqual(dc.jump_to_chat([dict(cards[0], at=cards[0]["at"] + 3)]), self.APP["url"])
        shutil.rmtree(home, ignore_errors=True)
        self.req("/api/ack", "POST", {"ids": [cid]})

    def test_jump_target_picks_fresh_board_clicks(self):
        now, url = 10_000.0, self.APP["url"]
        c = lambda i, at, **a: {"id": i, "app": self.APP, "answer": dict({"choice": ["chat"], "chat": True, "at": at}, **a)}
        self.assertEqual(dc.jump_target([c("a", now - 30), c("b", now - 5)], now), (url, now - 5))
        self.assertIsNone(dc.jump_target([c("a", now - 30), c("b", now - 5)], now, last=now - 5))  # 切过了，更早的也作废
        self.assertIsNone(dc.jump_target([c("old", now - 121)], now))                       # 点了超过 2 分钟
        self.assertIsNone(dc.jump_target([c("page", now - 5, opened=True)], now))           # 网页自己开了
        self.assertIsNone(dc.jump_target([dict(c("ack", now - 5), acked=True)], now))       # 对话里清的卡
        self.assertIsNone(dc.jump_target([c("a", now - 30), c("page", now - 5, opened=True)], now))  # 早点的也不抢回来
        self.assertIsNone(dc.jump_target([c("ok", now - 5, chat=False)], now))              # 不是「在对话里说」，只是选项编号叫 chat
        self.assertIsNone(dc.jump_target([dict(c("x", now - 5), app={"url": "https://e.com"})], now))
        with mock.patch.object(dc, "SESS_DIR", "/nonexistent"):
            self.assertIsNone(dc.jump_target([{"id": "n", "session": "s", "answer": {"choice": ["chat"], "chat": True, "at": now}}], now))

    def test_session_app_from_registry_or_env(self):
        home = tempfile.mkdtemp(prefix="dj-", dir="/tmp")
        a, b = "local_" + "a" * 8 + "-1111-2222-3333-" + "a" * 12, "local_" + "b" * 8 + "-1111-2222-3333-" + "b" * 12
        for i, (lid, at) in enumerate([(a, 1), (b, 2)]):
            with open(os.path.join(home, f"{i}.json"), "w") as f:
                json.dump({"sessionId": "s1", "hostSessionId": lid, "name": " 会话名 ", "updatedAt": at}, f)
        with open(os.path.join(home, "bad.json"), "w") as f:
            json.dump({"sessionId": "s2", "hostSessionId": "local_1"}, f)
        with mock.patch.object(dc, "SESS_DIR", home), mock.patch.object(dc.sys, "platform", "darwin"), \
                mock.patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": "s3", "CLAUDE_CODE_HOST_SESSION_ID": a}):
            self.assertEqual(dc.session_app("s1"), {"url": dc.APP_LINK + b, "t": "会话名"})
            self.assertIsNone(dc.session_app("s2"))
            self.assertEqual(dc.session_app("s3")["url"], dc.APP_LINK + a)
            self.assertIsNone(dc.session_app("别的会话"))
        with mock.patch.object(dc.sys, "platform", "linux"):
            self.assertIsNone(dc.session_app("s1"))
        shutil.rmtree(home, ignore_errors=True)

    def test_corrupt_state_keeps_baseline(self):
        home = tempfile.mkdtemp(prefix="dc-", dir="/tmp")
        st = os.path.join(home, "relay.json")
        with open(st, "w") as f:
            f.write("{坏了")
        args = argparse.Namespace(dry_run=False, install=False, uninstall=False, status=False)
        with mock.patch.object(dc, "RELAY_STATE", st), mock.patch.object(dc, "RELAY_LOG", os.path.join(home, "l")), \
                mock.patch.object(dc, "conf", lambda: {"base": self.base, "key": KEY}):
            self.assertEqual(dc.relay_once(args), 0)
        with open(st) as f:
            self.assertEqual(f.read(), "{坏了")  # 没被现在的时刻覆盖
        shutil.rmtree(home, ignore_errors=True)

    def test_relay_offline_session_goes_stuck(self):
        sess = "relay-gone"
        cid = self.card(sess, "没开着的会话")
        self.req(f"/api/cards/{cid}/answer", "POST", {"choice": ["a"]})
        home = tempfile.mkdtemp(prefix="dg-", dir="/tmp")
        sessdir, cache = os.path.join(home, "s"), os.path.join(home, "c")
        os.makedirs(sessdir)
        os.makedirs(cache)
        conf = {"base": self.base, "key": KEY}
        args = argparse.Namespace(dry_run=False, install=False, uninstall=False, status=False)
        patches = [mock.patch.object(dc, n, v) for n, v in (
            ("SESS_DIR", sessdir), ("LOCK_DIR", cache), ("RELAY_STATE", os.path.join(cache, "relay.json")),
            ("RELAY_STUCK", os.path.join(cache, "stuck.json")), ("RELAY_LOG", os.path.join(cache, "relay.log")),
            ("conf", lambda: conf))]
        for p in patches:
            p.start()
        try:
            with open(dc.RELAY_STATE, "w") as f:
                json.dump({"since": time.time() - 3600}, f)
            t0 = time.time()
            with mock.patch.object(dc.time, "time", lambda: t0 + 1300):
                dc.cmd_relay(args)
            with open(dc.RELAY_STUCK) as f:
                stuck = [x for x in json.load(f) if x["id"] == cid]
            self.assertEqual(stuck[0]["why"], "会话没开着")
            self.assertIn("送不进去", open(dc.RELAY_LOG).read())
        finally:
            for p in patches:
                p.stop()
            self.req("/api/ack", "POST", {"ids": [cid]})
            shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
