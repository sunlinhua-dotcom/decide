#!/usr/bin/env python3
"""本地开发 / 验收用的一站式服务：起一份临时后端，再在前面做 Caddy 那一层（登录核对、静态文件、版本戳、图片）。

  python3 tests/dev.py [--port 8898] [--home 数据目录] [--auto]     打开 http://localhost:8898/
  --auto  不用登录（自动带内部密钥）；不给就走真实登录流程，密码见数据目录里的 password
运行中能模拟坏线路：
  curl 'localhost:8898/__net?kbps=30'     限速     curl 'localhost:8898/__net?down=1'   断线（全部 502）
  curl 'localhost:8898/__net?cut=1'       接口只回半截     curl 'localhost:8898/__net?kbps=0&down=0&cut=0'  恢复
"""
import argparse
import hashlib
import http.client
import http.server
import mimetypes
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(HERE, "web")
NET = {"kbps": 0, "down": 0, "cut": 0}
mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("application/manifest+json", ".webmanifest")


def policies():
    """页面的内容安全策略直接用服务端那一份：配错了在这里就会露出来。依次是登录页、媒体、页面"""
    with open(os.path.join(WEB, "..", "server", "decide_server.py"), encoding="utf-8") as f:
        t = f.read()
    one = lambda a: "".join(re.findall(r'"([^"]*)"', t[t.index(a):t.index("\n", t.index("base-uri", t.index(a)))]))  # noqa: E731
    return one("CSP_LOGIN = ("), "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'; sandbox", one("CSP_PAGE = (")


def stamp():
    """和 deploy.sh 一样：内容变了版本号才变。"""
    x = hashlib.sha256()
    for root, _, files in sorted(os.walk(os.path.join(WEB, "app"))):
        for f in sorted(files):
            x.update(open(os.path.join(root, f), "rb").read())
    return x.hexdigest()[:10]


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def put(self, code, body, headers):
        self.send_response(code)
        for k, v in headers:
            if k.lower() not in ("content-length", "connection", "transfer-encoding", "server", "date"):
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        k = NET["kbps"]
        try:
            for i in range(0, len(body), 4096):
                self.wfile.write(body[i:i + 4096])
                if k:
                    time.sleep(4 / k)
        except OSError:
            pass

    def up(self, method, path, body=None):
        c = http.client.HTTPConnection("127.0.0.1", ARGS.back, timeout=100)
        hd = {k: v for k, v in self.headers.items() if k.lower() not in ("connection", "accept-encoding")}
        if ARGS.auto:
            hd["X-Decide-Key"] = KEY
        c.request(method, path, body, hd)
        r = c.getresponse()
        out = r.status, r.read(), r.getheaders()
        c.close()
        return out

    def handle_any(self):
        u = urlparse(self.path)
        p = u.path
        if p == "/__net":
            NET.update({k: float(v[-1]) for k, v in parse_qs(u.query).items() if k in NET})
            return self.put(200, repr(NET).encode(), [])
        if NET["down"]:
            return self.put(502, b"<h1>502 Bad Gateway</h1>", [("Content-Type", "text/html")])
        if p.startswith("/api/mail/"):
            return self.put(404, b"{}", [("Content-Type", "application/json")])
        if p.startswith("/api/") or p == "/login":
            n = int(self.headers.get("Content-Length") or 0)
            code, body, hd = self.up(self.command, self.path, self.rfile.read(n) if n else None)
            if NET["cut"] and p == "/api/sync":
                body = body[:len(body) // 2]
            return self.put(code, body, hd)
        pub = os.path.join(WEB, "public", p.lstrip("/"))
        if p.startswith("/fonts/"):
            return self.file(os.path.join(WEB, p.lstrip("/")), "max-age=31536000")
        if p != "/" and p != "/locked.html" and os.path.isfile(pub):
            return self.file(pub)
        if not ARGS.auto and self.up("GET", "/api/authcheck")[0] != 200:
            return self.file(os.path.join(WEB, "public", "locked.html"), "no-store")
        if p.startswith("/media/"):
            return self.file(os.path.join(ARGS.home, p.lstrip("/")), "private, max-age=31536000")
        f = os.path.join(WEB, "app", p.lstrip("/"))
        f = next((x for x in (f, f + ".html") if os.path.isfile(x)), os.path.join(WEB, "app", "index.html"))
        return self.file(f, "no-cache")

    def file(self, f, cache="no-cache"):
        if ".." in f or not os.path.isfile(f):
            return self.put(404, b"", [])
        body = open(f, "rb").read()
        if f.endswith(".html"):
            body = re.sub(rb"\?v=dev", b"?v=" + stamp().encode(), body)
        t = mimetypes.guess_type(f)[0] or "application/octet-stream"
        login, media, page = policies()
        csp = login if f.endswith("locked.html") else media if "/media/" in f else page
        self.put(200, body, [("Content-Type", t + ("; charset=utf-8" if t.startswith("text/") else "")), ("Cache-Control", cache), ("Content-Security-Policy", csp)])

    do_GET = do_POST = do_PUT = handle_any


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8898)
    ap.add_argument("--home", default="")
    ap.add_argument("--auto", action="store_true")
    ARGS = ap.parse_args()
    ARGS.back = ARGS.port + 1000
    ARGS.home = os.path.abspath(ARGS.home or tempfile.mkdtemp(prefix="decide-dev-"))
    for n, v in (("key", "dev-key-0123456789abcdef0123456789"), ("password", "123456")):  # gitleaks:allow
        if not os.path.exists(os.path.join(ARGS.home, n)):
            with open(os.path.join(ARGS.home, n), "w") as fh:
                fh.write(v)
    KEY = open(os.path.join(ARGS.home, "key")).read().strip()
    env = dict(os.environ, DECIDE_HOME=ARGS.home, DECIDE_PORT=str(ARGS.back), DECIDE_MEDIA=os.path.join(ARGS.home, "media"),
               DECIDE_PUBLIC=f"http://localhost:{ARGS.port}", DECIDE_ASR_URL=os.environ.get("DECIDE_ASR_URL", "http://127.0.0.1:9/v1/audio/transcriptions"))
    signal.signal(signal.SIGTERM, lambda *a: sys.exit(0))  # 被 kill 时把后端也带走，别留一个占着端口
    back = subprocess.Popen([sys.executable, os.path.join(HERE, "server", "decide_server.py")], env=env)
    try:
        print(f"http://localhost:{ARGS.port}/  数据在 {ARGS.home}", flush=True)
        http.server.ThreadingHTTPServer(("127.0.0.1", ARGS.port), H).serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        back.terminate()
