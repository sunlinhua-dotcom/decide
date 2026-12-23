"""服务端底座：慢客户端不拖累别人、增量同步、提交可重发、一次定一批、跨站请求拦截、每台设备一个登录令牌。

python3 -m unittest tests.test_core -v        只用标准库；起一个临时 decide 服务，跑完就删。
"""
import http.client
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEY = "test-key-0123456789abcdef0123456789"  # gitleaks:allow (test-only key)
OPTS = [{"id": "a", "label": "发", "rec": True}, {"id": "b", "label": "跳过"}]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Core(unittest.TestCase):
    env_extra = {}

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="decide-core-")
        for n, v in (("key", KEY), ("password", "135790")):
            with open(os.path.join(cls.tmp, n), "w") as f:
                f.write(v)
        cls.port = free_port()
        cls.start()

    @classmethod
    def start(cls):
        env = dict(os.environ, DECIDE_HOME=cls.tmp, DECIDE_PORT=str(cls.port), DECIDE_MEDIA=os.path.join(cls.tmp, "media"),
                   DECIDE_PUBLIC="https://decide.example.com", DECIDE_ASR_URL="", DECIDE_PREWARM="")
        cls.log = open(os.path.join(cls.tmp, "log"), "a")
        cls.p = subprocess.Popen([sys.executable, os.path.join(ROOT, "server", "decide_server.py")], env=env, stderr=cls.log)
        for _ in range(100):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{cls.port}/api/health", timeout=1).read()
                return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError("服务没起来")

    @classmethod
    def tearDownClass(cls):
        cls.p.terminate()
        cls.p.wait(5)
        cls.log.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def call(self, m, path, body=None, headers=None, key=True):
        """返回 (状态码, JSON, Set-Cookie 列表)"""
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        h = {"X-Decide-Key": KEY} if key else {}
        h.update(headers or {})
        data = json.dumps(body).encode() if body is not None else None
        if data:
            h["Content-Type"] = "application/json"
        c.request(m, path, data, h)
        r = c.getresponse()
        out = json.loads(r.read() or b"{}"), [v for k, v in r.getheaders() if k.lower() == "set-cookie"]
        c.close()
        return r.status, *out

    def card(self, title="试一张", project="t1", **kw):
        code, j, _ = self.call("POST", "/api/cards", {"kind": "ask", "title": title, "project": project, "options": OPTS, "allow_dup": True, **kw})
        self.assertEqual(code, 201, j)
        return j["id"]

    def sync(self, since, timeout=1):
        """since=0 当成「手里没有」，要完整的一份"""
        return self.call("GET", f"/api/sync?timeout={timeout}" + (f"&since={since}" if since else ""))[1]

    # ---- 慢客户端 ----
    def test_slow_reader_does_not_block_others(self):
        for i in range(30):
            self.card(f"大卡 {i}", project="big", code="长" * 50000)
        s = socket.socket()
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        s.connect(("127.0.0.1", self.port))
        s.sendall(f"GET /api/state HTTP/1.0\r\nX-Decide-Key: {KEY}\r\n\r\n".encode())  # 要一大份，但一个字节都不收
        time.sleep(0.5)
        t = time.time()
        self.assertEqual(self.call("GET", "/api/cards?limit=1")[0], 200)
        cid = self.card("慢客户端挂着也能推卡")
        self.assertEqual(self.call("POST", f"/api/cards/{cid}/answer", {"choice": ["a"]})[0], 200)
        self.assertLess(time.time() - t, 2)
        s.close()

    # ---- 增量同步 ----
    def test_sync_delta(self):
        a, b = self.card("甲"), self.card("乙")
        full = self.sync(0)
        self.assertTrue(full["full"])
        self.assertLessEqual({a, b}, {c["id"] for c in full["cards"]})
        self.call("POST", f"/api/cards/{a}/answer", {"choice": ["a"]})
        d = self.sync(full["ver"])
        self.assertNotIn("full", d)
        self.assertEqual([c["id"] for c in d["cards"]], [a])
        self.assertEqual(d["cards"][0]["status"], "answered")
        self.assertEqual([p["slug"] for p in d["projects"]], ["t1"])
        # 收走答案（ack）也是变动；没变动时等到超时、什么都不带
        self.call("POST", "/api/ack", {"ids": [a]})
        d2 = self.sync(d["ver"])
        self.assertTrue(d2["cards"][0]["acked"])
        d3 = self.sync(d2["ver"])
        self.assertEqual((d3["cards"], d3["projects"], d3["ver"]), ([], [], d2["ver"]))

    def test_sync_wakes_up(self):
        v, got = self.sync(0)["ver"], []
        t = threading.Thread(target=lambda: got.append((time.time(), self.sync(v, 10))))
        t.start()
        time.sleep(0.4)
        t0, cid = time.time(), self.card("等着的那台马上收到")
        t.join(5)
        self.assertLess(got[0][0] and time.time() - t0, 2)
        self.assertEqual(got[0][1]["cards"][0]["id"], cid)

    def test_sync_version_from_the_future(self):
        self.assertTrue(self.call("GET", "/api/sync")[1]["full"])
        self.assertTrue(self.sync(10 ** 9)["full"])  # 换过库 / 恢复过备份：手里的版本号比库里还新，重给一份完整的

    def test_old_state_still_works(self):
        self.card("老页面")
        j = self.call("GET", "/api/state")[1]
        self.assertTrue(j["cards"] and j["projects"] and isinstance(j["ver"], int))
        self.assertGreaterEqual(self.call("GET", "/api/poll?since=0&timeout=1")[1]["ver"], j["ver"])

    # ---- 提交 ----
    def test_answer_resend_is_idempotent(self):
        cid = self.card("回执丢了会重发")
        body = {"choice": ["a"], "note": "照发", "key": "k-12345678"}
        self.assertEqual(self.call("POST", f"/api/cards/{cid}/answer", body)[0], 200)
        code, j, _ = self.call("POST", f"/api/cards/{cid}/answer", body)
        self.assertEqual((code, j["answer"]["note"], j["rev"]), (200, "照发", 2))
        self.assertEqual(self.call("POST", f"/api/cards/{cid}/answer", {**body, "key": "k-87654321"})[0], 409)
        self.assertEqual(self.call("POST", f"/api/cards/{cid}/answer", {"choice": ["b"]})[0], 409)

    def test_answers_batch(self):
        ids = [self.card(f"同类 {i}", session="sess-b") for i in range(4)]
        self.call("POST", f"/api/cards/{ids[3]}/cancel", {})
        v = self.sync(0)["ver"]
        items = [{"id": ids[0], "choice": ["a"]}, {"id": ids[1], "choice": ["b"], "note": "这条别发"}, {"id": ids[2], "choice": ["zz"]}, {"id": ids[3], "choice": ["a"]}]
        code, j, _ = self.call("POST", "/api/answers", {"items": items, "device": "Mac"})
        self.assertEqual((code, j["ok"], [x["id"] for x in j["bad"]]), (200, ids[:2], ids[2:]))
        self.assertEqual(self.sync(v)["ver"], v + 1)  # 一批只叫醒一次
        got = self.call("GET", "/api/listen?session=sess-b&timeout=1")[1]["cards"]
        self.assertEqual([(c["id"], c["answer"]["note"]) for c in got], [(ids[0], ""), (ids[1], "这条别发")])
        self.assertEqual(self.call("POST", "/api/answers", {"items": []})[0], 400)

    # ---- 归档 ----
    def test_new_card_wakes_archived_project(self):
        self.card("先有一张", project="old-one")
        self.call("POST", "/api/projects", {"slug": "old-one", "archived": True})
        arch = lambda: {p["slug"]: p["archived"] for p in self.sync(0)["projects"]}["old-one"]  # noqa: E731  卡还在这一份里，名字要带上
        self.assertTrue(arch())
        self.card("归档了还推卡", project="old-one")
        self.assertFalse(arch())

    def test_undo_wins_over_late_submit(self):
        """撤回先到、那次提交后到（断网补交、另一个窗口重发）：撤掉的不能又活过来，也不误伤后来的新答案"""
        cid = self.card("撤回赛跑")
        put = lambda k, c: self.call("POST", f"/api/cards/{cid}/answer", {"choice": [c], "key": k})  # noqa: E731
        undo = lambda k=None: self.call("POST", f"/api/cards/{cid}/reopen", {"key": k} if k else {})  # noqa: E731
        self.assertEqual(undo("first-key-1")[:2][0], 200)           # 提交还在路上就撤了
        code, j, _ = put("first-key-1", "a")
        self.assertEqual((code, j["status"]), (200, "pending"))     # 晚到的不算
        self.assertEqual(put("second-key-2", "b")[1]["answer"]["choice"], ["b"])
        self.assertEqual(undo("first-key-1")[1]["status"], "answered")  # 重发的旧撤回碰不到新答案
        self.assertEqual(undo("second-key-2")[1]["status"], "pending")
        self.assertEqual(put("second-key-2", "b")[1]["status"], "pending")
        self.assertEqual(put("third-key-33", "a")[1]["status"], "answered")
        self.assertEqual(undo()[1]["status"], "pending")            # 不带号的老撤回也把那次提交作废
        self.assertEqual(put("third-key-33", "a")[1]["status"], "pending")

    def test_ack_is_for_that_answer(self):
        """正要确认送达时他撤回重选了：新答案不能跟着被标成已送达"""
        cid = self.card("确认送达", session="sess-ack")
        ans = lambda c: self.call("POST", f"/api/cards/{cid}/answer", {"choice": [c]})[1]["answer"]["at"]  # noqa: E731
        old = ans("a")
        self.call("POST", f"/api/cards/{cid}/reopen", {})
        new = ans("b")
        self.assertEqual(self.call("POST", "/api/ack", {"ids": [cid], "at": {cid: old}})[1]["n"], 0)
        self.assertEqual(self.call("GET", "/api/listen?session=sess-ack&timeout=1")[1]["cards"][0]["answer"]["choice"], ["b"])
        self.assertEqual(self.call("POST", "/api/ack", {"ids": [cid], "at": {cid: new}})[1]["n"], 1)
        self.assertEqual(self.call("POST", "/api/ack", {"ids": 5})[0], 400)
        self.assertEqual(self.call("POST", f"/api/cards/{cid}/reopen", {"key": "x"})[0], 400)
        p = self.card("Bash", project="t1", kind="perm")
        self.assertEqual(self.call("POST", f"/api/cards/{p}/reopen", {"key": "perm-key-1"})[0], 409)
        self.assertEqual(self.call("POST", f"/api/cards/{p}/answer", {"choice": ["a"], "key": "perm-key-1"})[1]["status"], "answered")

    def test_new_pictures_are_a_new_card(self):
        """会话推的：标题一样、图换了就是新的一版，不能悄悄并进旧的那张；常驻程序的告警照旧并"""
        ids = {self.card("审片 · 第 3 镜", project="dup", session="sess-dup", allow_dup=False, sub=f"第 {i} 版") for i in range(4)}
        self.assertEqual(len(ids), 4)
        code, j, _ = self.call("POST", "/api/cards", {"kind": "ask", "title": "审片 · 第 3 镜", "project": "dup", "session": "sess-dup", "sub": "第 3 版", "options": OPTS})
        self.assertEqual((code, j.get("dup")), (200, True))  # 一模一样的还是并

    def test_broken_write_leaves_nothing_behind(self):
        """一批写到一半抛错：整批撤掉，不留半截给下一个请求顺手提交"""
        a, b = self.card("批一"), self.card("批二")
        v = self.sync(0)["ver"]
        code, _, _ = self.call("POST", "/api/answers", {"items": [{"id": a, "choice": ["a"]}, {"id": b, "choice": ["note"], "note": 5}]})
        self.assertIn(code, (200, 400))
        self.assertNotEqual(code, 500)
        self.card("后来的")
        self.assertEqual(self.call("GET", f"/api/cards/{b}")[1]["status"], "pending")
        self.assertGreater(self.sync(v)["ver"], v)
        self.assertEqual(self.call("GET", "/api/poll?since=0&timeout=nan")[0], 400)

    def test_paging_same_moment(self):
        """一批一起定的时间一模一样：翻页不漏不重"""
        ids = [self.card(f"翻页 {i}", project="pg") for i in range(7)]
        self.call("POST", "/api/answers", {"items": [{"id": i, "choice": ["a"]} for i in ids]})
        seen, q = [], ""
        for _ in range(5):
            cs = self.call("GET", f"/api/cards?project=pg&status=done&limit=3{q}")[1]["cards"]
            if not cs:
                break
            seen += [c["id"] for c in cs]
            q = f"&before={cs[-1]['updated']}&before_seq={cs[-1]['seq']}"
        self.assertEqual(sorted(seen), sorted(ids))
        self.assertEqual(len(self.call("GET", "/api/cards?ids=" + ",".join(ids))[1]["cards"]), 7)

    def test_ticket_once(self):
        """decide open 的登录票：一分钟内用一次；登录过的设备要不到，用过就作废"""
        t = self.call("POST", "/api/ticket", {})[1]["t"]
        code, _, h = self.call("POST", "/login", {"t": t}, key=False)
        self.assertEqual(code, 200)
        ck = {"Cookie": h[0].split(";")[0]}
        self.assertEqual(self.call("GET", "/api/authcheck", headers=ck, key=False)[0], 200)
        self.assertEqual(self.call("POST", "/login", {"t": t}, key=False)[0], 403)
        self.assertEqual(self.call("POST", "/api/ticket", {}, headers={**ck, "Sec-Fetch-Site": "same-origin"}, key=False)[0], 403)

    # ---- 钩子一趟办完 ----
    def test_hook_one_trip(self):
        a, b = self.card("要在对话里说", session="s-h"), self.card("还等着", session="s-h")
        self.call("POST", "/api/chat", {"ids": [a]})
        j = self.call("POST", "/api/hook", {"session": "s-h", "said": True})[1]
        self.assertEqual((j["heard"], [x["id"] for x in j["unacked"]], [x["id"] for x in j["pending"]], j["listening"]), (1, [a], [b], False))
        self.assertEqual(self.call("POST", "/api/hook", {"session": "s-h"})[1]["heard"], 0)

    def test_cards_filters(self):
        a, b = self.card("没人收", project="f1"), self.card("有会话", project="f1", session="s-f")
        for i in (a, b):
            self.call("POST", f"/api/cards/{i}/answer", {"choice": ["a"]})
        got = self.call("GET", "/api/cards?status=answered&project=f1&unacked=1&nosession=1")[1]["cards"]
        self.assertEqual([c["id"] for c in got], [a])
        got = self.call("GET", "/api/cards?status=done&project=f1&limit=1")[1]["cards"]
        more = self.call("GET", f"/api/cards?status=done&project=f1&before={got[0]['updated']}")[1]["cards"]
        self.assertEqual({got[0]["id"], *[c["id"] for c in more]}, {a, b})

    # ---- 登录与跨站 ----
    def login(self, ua="Mozilla/5.0 (iPhone) Safari/600"):
        code, _, ck = self.call("POST", "/login", {"p": "135790"}, {"User-Agent": ua}, key=False)
        self.assertEqual(code, 200)
        new = next(c for c in ck if c.startswith("__Host-decide="))
        self.assertIn("HttpOnly", new)
        self.assertIn("Secure", new)
        self.assertNotIn(KEY, "".join(ck))
        return new.split(";")[0]

    def test_device_tokens(self):
        a, b = self.login(), self.login("Mozilla/5.0 (Windows NT 10.0) Chrome/140")
        self.assertNotEqual(a, b)
        here = {"Cookie": a, "Sec-Fetch-Site": "same-origin"}
        devs = self.call("GET", "/api/devices", headers=here, key=False)[1]["devices"]
        self.assertEqual((devs[0]["me"], devs[0]["name"]), (True, "iPhone · Safari"))
        with open(os.path.join(self.tmp, "decide.db"), "rb") as f:
            self.assertNotIn(a.split("=")[1].encode(), f.read())  # 库里只有哈希
        other = next(d for d in devs if d["name"].startswith("Windows"))
        self.assertEqual(self.call("GET", "/api/authcheck", headers={"Cookie": b}, key=False)[0], 200)
        self.assertEqual(self.call("POST", f"/api/devices/{other['id']}/drop", {}, here, key=False)[0], 200)
        self.assertEqual(self.call("GET", "/api/authcheck", headers={"Cookie": b}, key=False)[0], 401)
        self.assertEqual(self.call("GET", "/api/authcheck", headers={"Cookie": a}, key=False)[0], 200)
        self.assertEqual(self.call("POST", "/api/logout", {}, here, key=False)[0], 200)
        self.assertEqual(self.call("GET", "/api/authcheck", headers={"Cookie": a}, key=False)[0], 401)

    def test_old_cookie_gets_replaced(self):
        old = {"Cookie": "decide_k=" + KEY, "User-Agent": "Mozilla/5.0 (Macintosh) Safari/600"}
        code, _, ck = self.call("GET", "/api/sync", headers=old, key=False)
        self.assertEqual(code, 200)
        self.assertTrue(any(c.startswith("decide_k=;") and "Max-Age=0" in c for c in ck))
        new = next(c for c in ck if c.startswith("__Host-decide=")).split(";")[0]
        self.assertEqual(self.call("GET", "/api/authcheck", headers={"Cookie": new}, key=False)[0], 200)
        self.assertEqual(self.call("GET", "/api/sync", headers={"Cookie": new}, key=False)[2], [])

    def test_cross_site_write_refused(self):
        ck, cid = self.login(), self.card("别的页面替你点")
        act = f"/api/cards/{cid}/answer"
        for bad in ({"Sec-Fetch-Site": "same-site"}, {"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://evil.example.com"}, {}):
            self.assertEqual(self.call("POST", act, {"choice": ["a"]}, {"Cookie": ck, **bad}, key=False)[0], 403, bad)
        self.assertEqual(self.call("GET", f"/api/cards/{cid}")[1]["status"], "pending")
        for good in ({"Sec-Fetch-Site": "same-origin"}, {"Origin": "https://decide.example.com"}):
            c2 = self.card("自己的页面")
            self.assertEqual(self.call("POST", f"/api/cards/{c2}/answer", {"choice": ["a"]}, {"Cookie": ck, **good}, key=False)[0], 200, good)

    def test_bad_input_is_400_not_500(self):
        for path in ("/api/poll?since=undefined", "/api/sync?since=x", "/api/cards?limit=abc"):
            self.assertEqual(self.call("GET", path)[0], 400, path)
        self.assertEqual(self.call("POST", "/api/ack", [1, 2])[0], 400)


class WaitIds(Core):
    def test_other_cards_do_not_wake_wait(self):
        """decide wait 等一张卡：别的卡进进出出不吵醒它，自己那张一定就马上回"""
        me = self.card("等我")
        v = self.call("GET", f"/api/cards?ids={me}")[1]["ver"]
        got = {}

        def wait():
            t = time.time()
            got["j"] = self.call("GET", f"/api/cards?ids={me}&watch=1&since={v}&timeout=8")[1]
            got["t"] = time.time() - t
        th = threading.Thread(target=wait)
        th.start()
        time.sleep(0.3)
        for i in range(3):
            self.card(f"别的 {i}")
        time.sleep(0.4)
        self.assertNotIn("t", got)
        self.call("POST", f"/api/cards/{me}/answer", {"choice": ["a"]})
        th.join(5)
        self.assertLess(got["t"], 2)
        self.assertEqual(got["j"]["cards"][0]["status"], "answered")


class EmptyDb(Core):
    def test_first_page_waits_instead_of_spinning(self):
        """新装的空库版本号是 0：拿到完整的一份以后，带着 0 来问也要老老实实等，不能马上又给一份（网页会转圈狂拉）"""
        j = self.call("GET", "/api/sync")[1]
        t = time.time()
        d = self.call("GET", f"/api/sync?since={j['ver']}&timeout=1")[1]
        self.assertGreater(time.time() - t, 0.8)
        self.assertNotIn("full", d)


class OldDb(Core):
    """拿 12-22 之前的库直接升级：旧列、旧数据都在，旧版程序的 INSERT 写法也照样能用（出事能换回旧版）。"""
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="decide-old-")
        with open(os.path.join(cls.tmp, "key"), "w") as f:
            f.write(KEY)
        db = sqlite3.connect(os.path.join(cls.tmp, "decide.db"))
        db.executescript("""
        CREATE TABLE projects(slug TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
          archived INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL, updated REAL NOT NULL);
        CREATE TABLE cards(id TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, created REAL NOT NULL, updated REAL NOT NULL,
          rev INTEGER NOT NULL, spec TEXT NOT NULL, answer TEXT, source TEXT NOT NULL DEFAULT '', batch TEXT NOT NULL DEFAULT '', seq INTEGER,
          session TEXT NOT NULL DEFAULT '', acked INTEGER NOT NULL DEFAULT 0, acked_at REAL);
        CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
        INSERT INTO meta VALUES('ver','500'),('seq','7');""")
        now = time.time()
        spec = json.dumps({"kind": "ask", "title": "老卡", "options": OPTS, "media": [], "facts": []})
        db.executemany("INSERT INTO projects VALUES(?,?,'#000','',0,?,?)", [("t0", "老项目", now, now), ("idle", "闲置", now - 90 * 86400, now - 90 * 86400)])
        db.execute("INSERT INTO cards(id,project,status,created,updated,rev,spec,seq) VALUES('old1','t0','pending',?,?,1,?,7)", (now, now, spec))
        db.commit()
        db.close()
        cls.port = free_port()
        cls.start()

    def test_upgrade(self):
        j = self.sync(0)
        self.assertEqual((j["cards"][0]["id"], j["cards"][0]["seq"]), ("old1", 7))
        self.assertGreaterEqual(j["ver"], 500)
        for _ in range(40):
            if "idle" not in [p["slug"] for p in self.sync(0)["projects"]]:
                break
            time.sleep(0.05)
        self.assertNotIn("idle", [p["slug"] for p in self.sync(0)["projects"]])  # 90 天没动静的自动归档
        db = sqlite3.connect(os.path.join(self.tmp, "decide.db"), timeout=10)
        db.execute("INSERT INTO cards(id,project,status,created,updated,rev,spec,source,batch,seq,session) VALUES('ext1','t0','pending',1,1,1,'{\"title\":\"外部写入\",\"options\":[]}','','',99,'')")
        db.commit()
        db.close()
        d = self.sync(j["ver"], 1)
        cid = self.card("叫醒一下")
        d = self.sync(j["ver"], 1)
        self.assertLessEqual({"ext1", cid}, {c["id"] for c in d["cards"]})


for name in [n for n in dir(Core) if n.startswith("test_")]:  # 这两个只跑自己那条
    setattr(OldDb, name, None)
    setattr(EmptyDb, name, None)
    setattr(WaitIds, name, None)


if __name__ == "__main__":
    unittest.main()
