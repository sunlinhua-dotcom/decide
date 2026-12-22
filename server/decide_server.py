#!/usr/bin/env python3
"""decide 决策板后端。

存卡片、记答案、长轮询推送；默认也直接出网页和媒体文件（带 Range），一个进程就能用。
纯标准库，SQLite 一个文件。前面挂 Caddy / nginx 做 HTTPS 时，见 deploy/ 里的示例。
所有配置走环境变量，见 .env.example。

请求处理的约定：每个接口方法「算出结果就返回」(状态码, 对象[, 响应头])，由 H.route 统一往外发。
锁里绝不发数据——一台收不动数据的设备曾经能把全站卡住。
"""
import array
import base64
import collections
import glob
import hashlib
import hmac
import io
import json
import mimetypes
import os
import re
import secrets
import shutil
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
import difflib
import math
import subprocess
import tempfile
import unicodedata
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlparse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOST = os.environ.get("DECIDE_HOST", "127.0.0.1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from store import Store, project_rows, ver_of  # noqa: E402

PORT = int(os.environ.get("DECIDE_PORT", "8796"))
HOME = os.path.abspath(os.path.expanduser(os.environ.get("DECIDE_HOME", os.path.join(ROOT, "data"))))
DB_PATH = os.environ.get("DECIDE_DB", os.path.join(HOME, "decide.db"))
KEY_FILE = os.environ.get("DECIDE_KEY_FILE", os.path.join(HOME, "key"))
PASS_FILE = os.environ.get("DECIDE_PASS_FILE", os.path.join(HOME, "password"))
MEDIA_ROOT = os.path.abspath(os.path.expanduser(os.environ.get("DECIDE_MEDIA", os.path.join(HOME, "media"))))
WEB_ROOT = os.path.abspath(os.environ.get("DECIDE_WEB", os.path.join(ROOT, "web")))
_local = HOST if HOST not in ("0.0.0.0", "::", "") else "127.0.0.1"
PUBLIC_BASE = os.environ.get("DECIDE_PUBLIC", f"http://{_local}:{PORT}").rstrip("/")
SERVE_STATIC = os.environ.get("DECIDE_SERVE_STATIC", "1") != "0"  # 0 = 网页和媒体交给反代出
TRUST_PROXY = os.environ.get("DECIDE_TRUST_PROXY", "0") == "1"    # 1 = 信任反代给的 CF-Connecting-IP / X-Forwarded-For
# 登录 cookie：每台设备一个随机令牌，库里只存哈希，能单独下线。原来 cookie 里直接放总密钥，
# 一台设备的 cookie 漏了就等于命令行密钥漏了，而且只能全体重登。__Host- 前缀：同域名下别的子域页面覆盖不了它。
HTTPS = os.environ.get("DECIDE_COOKIE_SECURE", "1" if PUBLIC_BASE.startswith("https://") else "0") == "1"
COOKIE = "__Host-decide" if HTTPS else "decide_s"
OLD_COOKIE = "decide_k"          # 以前版本发的（值 = 总密钥）：还认，页面一打开就换成新令牌
OLD_COOKIE_UNTIL = 1801411200    # 2027-02-01 起不再认老 cookie
COOKIE_MAX_AGE = 400 * 24 * 3600
MAX_UPLOAD = 300 * 1024 * 1024
# 按住说话：OpenAI 兼容的转写接口（/v1/audio/transcriptions），没配就不显示话筒。
# 地址以 /chat/completions 结尾：按对话接口送音频（input_audio），热词放 system——Qwen3-ASR 这类模型就这么给上下文
# 逗号隔开可写几个：前一个连不上 / 报错就换下一个，刚失败的 60 秒内先跳过（主机临时停了转写，备机顶上）
ASR_URLS = [u.strip() for u in os.environ.get("DECIDE_ASR_URL", "").split(",") if u.strip()]
ASR_URL = ASR_URLS[0] if ASR_URLS else ""
ASR_MODEL = os.environ.get("DECIDE_ASR_MODEL", "whisper-1")
ASR_DOWN = {}  # 地址 -> 这个时刻之前先不找它
# 热词：中英混说时英文专名常被写成同音中文（「Opus 5.5」→「OPPOs五点五」），给一份热词表就认得对。
# 手填的（逗号 / 顿号分隔）+ 板上近 30 天卡片里常见的英文词
ASR_HOTWORDS = [w.strip() for w in re.split(r"[,，、\n]", os.environ.get("DECIDE_ASR_HOTWORDS", "")) if w.strip()]
VOICE_MAX = 8 << 20
CHAT_WAIT = 900  # 板上点「在对话里说」后，多久没在对话里说就提醒
# 已定搜索「按意思找」：OpenAI 兼容的对话接口；key 只从文件读，不进代码。没配就只有模糊搜索
LLM_URL = os.environ.get("DECIDE_LLM_URL", "")
LLM_MODEL = os.environ.get("DECIDE_LLM_MODEL", "")
LLM_KEY_FILE = os.environ.get("DECIDE_LLM_KEY_FILE", "")
PUBLIC_FILES = {"/icon.svg", "/icon-180.png", "/icon-512.png", "/manifest.webmanifest", "/robots.txt"}

os.makedirs(HOME, exist_ok=True)
# 密钥：命令行和网页 cookie 用的凭据。DECIDE_KEY 优先；没有就读 key 文件；第一次启动自动生成。
KEY = os.environ.get("DECIDE_KEY", "").strip()
KEY_CREATED = False
if not KEY:
    if not os.path.exists(KEY_FILE):
        fd = os.open(KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.write(fd, (secrets.token_hex(16) + "\n").encode())
        os.close(fd)
        KEY_CREATED = True
    with open(KEY_FILE) as f:
        KEY = f.read().strip()
if len(KEY) < 24:
    sys.exit("decide：密钥太短，至少 24 个字符")
# 网页登录密码（可选）：设了就能在手机上只输密码登录；不设就用密钥登录（decide open 会自动带上）。
# 每次登录现读密码文件：改密码不用重启服务。不做「连错 N 次锁几分钟」：输错只慢 1.5 秒，访问日志照常记 403。


def current_password():
    pw = os.environ.get("DECIDE_PASSWORD", "").strip()
    if pw:
        return pw
    try:
        with open(PASS_FILE) as f:
            return f.read().strip()
    except OSError:
        return ""


PALETTE = ["#2f6fdf", "#0f9d8a", "#c2410c", "#7c3aed", "#be185d",
           "#15803d", "#b45309", "#0369a1", "#9f1239", "#4d7c0f"]
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
ID_RE = re.compile(r"^[a-z0-9]{4,16}$")
OPT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,24}$")
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$")
KINDS = {"review", "choose", "ask", "perm"}  # perm：本机 Claude 钩子在等的授权 / 提问 / 计划 / 开新会话
STYLES = {"", "good", "bad"}

st = Store(DB_PATH)
# 写数据：with lock: db.execute(…)；bump()。读数据：with st.read() as rdb: …（不排队）
lock, cond, db, VER, bump = st.lock, st.cond, st.db, st.ver, st.bump
LISTENERS = {}  # session -> 最近一次 /api/listen 的时间
HEARING = {}    # session -> [此刻连着的 /api/listen 数, 最近一次空手返回的时间]：判断「这一刻真有人在等」，比 LISTENERS 准
WAITERS = {}  # 卡片 id -> 最近一次 decide wait 来查它的时间
LIVE = 120  # 这么多秒内来过算「有人在听」（listen / wait 最长 55 秒一轮）


class Bad(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code
        self.msg = msg


def s(v, n, field):
    if v is None:
        return ""
    if not isinstance(v, str):
        raise Bad(400, f"{field} 必须是字符串")
    if len(v) > n:
        raise Bad(400, f"{field} 超过 {n} 字")
    return v


CSP_PAGE = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; "
            "connect-src 'self'; worker-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
CSP_LOGIN = ("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; "
             "manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
_web = [0.0, ""]


def web_version():
    """网页目录的内容哈希，最多两秒算一次。100- 开头：以前的老页面只认数字版本号，看到变大了会自己刷新"""
    if time.time() - _web[0] > 2:
        x, d = hashlib.sha256(), os.path.join(WEB_ROOT, "app")
        for n in sorted(os.listdir(d)):
            if os.path.isfile(os.path.join(d, n)) and not n.startswith("."):
                with open(os.path.join(d, n), "rb") as fh:
                    x.update(n.encode() + fh.read())
        _web[:] = [time.time(), "100-" + x.hexdigest()[:10]]
    return _web[1]


def safe_join(base, rel):
    """base 下的真实路径；跳出 base（../、软链接）返回 None。"""
    base = os.path.realpath(base)
    f = os.path.realpath(os.path.join(base, rel))
    return f if f == base or f.startswith(base + os.sep) else None


mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("image/svg+xml", ".svg")


def media_path_ok(p):
    return isinstance(p, str) and p.startswith("/media/") and ".." not in p and len(p) < 300


def clean_pic(m):
    """选项卡上的配图：{src, thumb?, w?, h?}，路径只许 /media/ 下。"""
    if not isinstance(m, dict) or not media_path_ok(m.get("src")):
        return None
    pic = {"src": m["src"]}
    if m.get("thumb") and media_path_ok(m["thumb"]):
        pic["thumb"] = m["thumb"]
    for dim in ("w", "h"):
        if isinstance(m.get(dim), int):
            pic[dim] = m[dim]
    return pic


def clean_plan(raw):
    """方案图拆出来的结构：标题 + 若干小节（标题、颜色、几行字、配图），网页用原生文字排，字号清楚。"""
    if not isinstance(raw, dict):
        return None
    secs = raw.get("secs") or []
    lines = raw.get("lines") or []
    if not isinstance(secs, list) or len(secs) > 12 or not isinstance(lines, list) or len(lines) > 40:
        raise Bad(400, "plan 至多 12 节、40 行")
    # 一节至多 80 行、全卡 240 行
    if sum(len(x["lines"]) for x in secs if isinstance(x, dict) and isinstance(x.get("lines"), list)) > 240:
        raise Bad(400, "plan 各节合计至多 240 行")
    plan = {"title": s(raw.get("title"), 200, "plan.title"), "sub": s(raw.get("sub"), 600, "plan.sub"),
            "lines": [s(x, 400, "plan.lines") for x in lines if isinstance(x, str)],
            "foot": [s(x, 400, "plan.foot") for x in (raw.get("foot") if isinstance(raw.get("foot"), list) else [])[:8] if isinstance(x, str)], "secs": []}
    for x in secs:
        if not isinstance(x, dict):
            raise Bad(400, "plan.secs 每项是对象")
        raw_lines = x.get("lines") if isinstance(x.get("lines"), list) else []
        keep = [i for i, y in enumerate(raw_lines[:80]) if isinstance(y, str)]
        sec = {"t": s(x.get("t"), 80, "plan.t"), "lines": [s(raw_lines[i], 400, "plan.line") for i in keep]}
        # 哪几行是加粗的条目名（b）、哪几行是条目上面的小组名（g），网页排成「条目名 + 说明」；
        # 下标按过滤后的行重新编号（混进非字符串的行被丢掉时不错位）
        new = {old: n for n, old in enumerate(keep)}
        for k in ("b", "g"):
            ix = x.get(k)
            if isinstance(ix, list):
                ix = sorted({new[i] for i in ix if isinstance(i, int) and not isinstance(i, bool) and i in new})
                if ix:
                    sec[k] = ix
        color = x.get("color")
        if isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{3,8}", color):
            sec["color"] = color
        if x.get("gen"):
            sec["gen"] = True
        pic = clean_pic(x.get("pic"))
        if pic:
            sec["pic"] = pic
        plan["secs"].append(sec)
    return plan if plan["secs"] or plan["lines"] else None


DOC_ROLES = ("h", "s", "lead", "p", "say", "n")


def clean_doc(raw):
    """选项自带的一整篇文字（剧本、文案稿）：{title, lines: [[角色, 字], …]}。
    板上按一稿一屏的阅读器排，大字可读；角色 h 标题 / s 镜头小标题 / lead 一句话梗概 / p 正文 / say 台词字幕 / n 注。"""
    if not isinstance(raw, dict):
        return None
    lines = raw.get("lines") or []
    if not isinstance(lines, list) or len(lines) > 240:
        raise Bad(400, "doc 至多 240 行")
    doc = {"title": s(raw.get("title"), 200, "doc.title"), "lines": []}
    for x in lines:
        if not (isinstance(x, (list, tuple)) and len(x) == 2 and x[0] in DOC_ROLES):
            raise Bad(400, "doc.lines 每行是 [角色, 字]，角色是 " + " / ".join(DOC_ROLES))
        t = s(x[1], 1200, "doc.line").strip()
        if t:
            doc["lines"].append([x[0], t])
    return doc if doc["lines"] else None


def clean_links(raw):
    """卡上可点的链接（完成卡里做完的站点、版本页等）：[{t, url}]，只收 http / https。"""
    if raw in (None, []):
        return []
    if not isinstance(raw, list) or len(raw) > 12:
        raise Bad(400, "links 至多 12 条")
    out = []
    for x in raw:
        if not isinstance(x, dict):
            raise Bad(400, "links 每条是 {t, url}")
        url = s(x.get("url"), 2000, "link.url").strip()
        if not re.match(r"https?://[^\s<>\"']+$", url):
            raise Bad(400, "link.url 只能是 http(s) 网址")
        if url not in {o["url"] for o in out}:
            out.append({"t": s(x.get("t"), 60, "link.t").strip(), "url": url})
    return out


APP_URL_RE = re.compile(r"claude://claude\.ai/epitaxy/local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def clean_app(raw):
    """卡片来自桌面 app 的哪个会话：{url, t}。只收这台 Mac 上 Claude 会话的深链接。"""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise Bad(400, "app 是 {url, t}")
    url = s(raw.get("url"), 200, "app.url").strip()
    if not APP_URL_RE.match(url):
        raise Bad(400, "app.url 只能是 claude://claude.ai/epitaxy/local_… 会话链接")
    return {"url": url, "t": s(raw.get("t"), 80, "app.t").strip()}


def clean_spec(raw):
    if not isinstance(raw, dict):
        raise Bad(400, "卡片必须是 JSON 对象")
    kind = raw.get("kind") or "review"
    if kind not in KINDS:
        raise Bad(400, "kind 只能是 review / choose / ask / perm")
    spec = {
        "kind": kind,
        "title": s(raw.get("title"), 200, "title").strip(),
        "sub": s(raw.get("sub"), 600, "sub"),
        "multi": bool(raw.get("multi")),
        "note": raw.get("note", True) is not False,
        "note_hint": s(raw.get("note_hint"), 120, "note_hint"),
        "priority": int(raw.get("priority") or 0),
        # 等宽文本框：完整命令、改动摘要、计划全文（太长的网页上折叠）
        "code": s(raw.get("code"), 60000, "code"),
    }
    exp = raw.get("expires")
    if isinstance(exp, (int, float)) and exp > 0:
        spec["expires"] = float(exp)
    if not spec["title"]:
        raise Bad(400, "缺 title")
    facts = raw.get("facts") or []
    if not isinstance(facts, list) or len(facts) > 24:
        raise Bad(400, "facts 至多 24 条")
    spec["facts"] = []
    for it in facts:
        if isinstance(it, dict):
            k, v = it.get("k"), it.get("v")
        elif isinstance(it, (list, tuple)) and len(it) == 2:
            k, v = it
        else:
            raise Bad(400, "facts 每条是 [键, 值]")
        spec["facts"].append([s(k, 40, "fact 键"), s(v, 2000, "fact 值")])
    media = raw.get("media") or []
    if not isinstance(media, list) or len(media) > 16:
        raise Bad(400, "media 至多 16 个")
    spec["media"] = []
    for m in media:
        if not isinstance(m, dict) or not media_path_ok(m.get("src")):
            raise Bad(400, "media.src 必须是 /media/ 开头的路径")
        mk = m.get("kind") or "img"
        if mk not in ("img", "video"):
            raise Bad(400, "media.kind 只能是 img / video")
        item = {"kind": mk, "src": m["src"],
                "label": s(m.get("label"), 40, "media.label"),
                "caption": s(m.get("caption"), 400, "media.caption")}
        for extra in ("thumb", "orig", "poster"):
            if m.get(extra):
                if not media_path_ok(m[extra]):
                    raise Bad(400, f"media.{extra} 路径不对")
                item[extra] = m[extra]
        for dim in ("w", "h"):
            if isinstance(m.get(dim), int):
                item[dim] = m[dim]
        if m.get("role") == "src":
            item["role"] = "src"  # 已拆成 plan 的原图：不当示意图排，只在「看原图」里打开
        spec["media"].append(item)
    app = clean_app(raw.get("app"))
    if app:
        spec["app"] = app
    opts = raw.get("options") or []
    if not opts:
        opts = [{"id": "ok", "label": "通过", "style": "good"},
                {"id": "redo", "label": "返修", "style": "bad"}]
    if not isinstance(opts, list) or len(opts) > 12:
        raise Bad(400, "options 至多 12 个")
    seen = set()
    spec["options"] = []
    for o in opts:
        if not isinstance(o, dict):
            raise Bad(400, "options 每项是对象")
        oid = o.get("id")
        if not isinstance(oid, str) or not OPT_ID_RE.match(oid) or oid in seen:
            raise Bad(400, f"option id 不合法或重复：{oid}")
        seen.add(oid)
        style = o.get("style") or ""
        if style not in STYLES:
            raise Bad(400, "option style 只能是 good / bad / 空")
        item = {"id": oid, "label": s(o.get("label"), 80, "option.label") or oid,
                "desc": s(o.get("desc"), 400, "option.desc"), "style": style}
        if isinstance(o.get("media"), int) and 0 <= o["media"] < len(spec["media"]):
            item["media"] = o["media"]
        if o.get("rec"):
            item["rec"] = True
        if o.get("jump") is True and app:
            item["jump"] = True  # 点了这个选项就跳回 app 里的那个会话（如提议卡的「知道了」）
        if o.get("gen"):
            item["gen"] = True  # 后台正在出这个选项的配图，网页先画占位
        pic = clean_pic(o.get("pic"))
        if pic:
            item["pic"] = pic
        doc = clean_doc(o.get("doc"))
        if doc:
            item["doc"] = doc
        spec["options"].append(item)
    plan = clean_plan(raw.get("plan"))
    if plan:
        spec["plan"] = plan
    links = clean_links(raw.get("links"))
    if links:
        spec["links"] = links
    return spec


# 入口预热：服务器上行慢、前面又有一层带缓存的入口（CDN / 云主机反代）时，设 DECIDE_PREWARM=<入口地址>，
# 新卡一推上来就在后台把它的图和视频经入口拉一遍，你打开时就是命中。只拉一份，按顺序一个个拉，不占满上行。
PREWARM_BASE = os.environ.get("DECIDE_PREWARM", "").rstrip("/")
PREWARM_Q = []
PREWARM_CV = threading.Condition()


def media_srcs(obj, out=None):
    out = [] if out is None else out
    if isinstance(obj, dict):
        for v in obj.values():
            media_srcs(v, out)
    elif isinstance(obj, list):
        for v in obj:
            media_srcs(v, out)
    elif isinstance(obj, str) and obj.startswith("/media/") and obj not in out:
        out.append(obj)
    return out


def prewarm(spec):
    if not PREWARM_BASE:
        return
    srcs = media_srcs(spec)
    srcs.sort(key=lambda x: 0 if re.search(r"\.(mp4|m4v|mov|webm)$", x, re.I) else 1)  # 视频先拉
    with PREWARM_CV:
        PREWARM_Q.extend(x for x in srcs if x not in PREWARM_Q)
        PREWARM_CV.notify()


def prewarm_worker():
    while True:
        with PREWARM_CV:
            while not PREWARM_Q:
                PREWARM_CV.wait()
            src = PREWARM_Q.pop(0)
        try:
            req = urllib.request.Request(PREWARM_BASE + src, headers={"Cookie": f"{COOKIE}={PREWARM_TOKEN}", "User-Agent": "decide-prewarm"})
            with urllib.request.urlopen(req, timeout=900) as r:
                while r.read(1 << 20):
                    pass
        except Exception as e:  # noqa: BLE001
            sys.stderr.write(f"prewarm {src}: {e!r}\n")


def spec_sig(spec):
    """判断两张卡是不是同一张：标题、说明、选项、信息栏、图都一样。"""
    return json.dumps([spec.get("kind"), spec.get("title"), spec.get("sub"), [o.get("label") for o in spec.get("options") or []],
                       spec.get("facts"), [m.get("src") if isinstance(m, dict) else m for m in spec.get("media") or []]],
                      ensure_ascii=False, sort_keys=True)


def find_dup(slug, session, spec):
    """板上已经有同样一张待定卡就返回它。
    完全一样的直接并。常驻程序推的（没有会话），标题一样、说明不同的（比如带了时间）已经有两张在等，第三张起也并进最新那张。
    会话推的不这么宽：标题一样、图或选项变了就是新的一版，并掉的话用户看到的是旧图、会话还以为推上去了。授权卡不并。"""
    if spec.get("kind") == "perm":
        return None
    rows = db.execute("SELECT * FROM cards WHERE project=? AND status='pending' AND COALESCE(session,'')=? ORDER BY created DESC",
                      (slug, session or "")).fetchall()
    same = [r for r in rows if (lambda x: x.get("title") == spec.get("title") and x.get("kind") == spec.get("kind"))(json.loads(r["spec"]))]
    sig = spec_sig(spec)
    return next((r for r in same if spec_sig(json.loads(r["spec"])) == sig), None) or (same[0] if len(same) >= 2 and not session else None)


def ensure_project(slug, name=None, wake=False):
    """没有就建，有就更新时间。wake：来了新卡，归档着的项目自动恢复——
    以前推到已归档的项目，卡建成了、网页上却整个看不见。"""
    r = db.execute("SELECT archived FROM projects WHERE slug=?", (slug,)).fetchone()
    now = time.time()
    if r:
        db.execute("UPDATE projects SET name=COALESCE(?,name), updated=?, archived=? WHERE slug=?",
                   (name or None, now, 0 if wake else r["archived"], slug))
        return
    color = PALETTE[sum(slug.encode()) % len(PALETTE)]
    db.execute("INSERT INTO projects(slug,name,color,created,updated) VALUES(?,?,?,?,?)",
               (slug, name or slug, color, now, now))


IDLE_DAYS = 30


def archive_idle():
    """30 天没动静、又没有待定卡的项目自动归档（攒到过 300 多个，已定页的项目清单没法看）。来新卡自动恢复。"""
    with lock:
        n = db.execute("UPDATE projects SET archived=1 WHERE archived=0 AND updated<?"
                       " AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.project=projects.slug AND (c.status='pending' OR c.updated>=?))",
                       (time.time() - IDLE_DAYS * 86400, time.time() - IDLE_DAYS * 86400)).rowcount
        if n:
            bump()
    return n


def save_spec(cid, spec, now=None):
    """改了卡面内容：落库、rev +1、叫醒网页。调用方持锁。"""
    db.execute("UPDATE cards SET spec=?, updated=?, rev=rev+1 WHERE id=?",
               (json.dumps(spec, ensure_ascii=False), now or time.time(), cid))
    bump()


def card_json(r):
    d = json.loads(r["spec"])
    d.update({"id": r["id"], "project": r["project"], "status": r["status"],
              "created": r["created"], "updated": r["updated"], "rev": r["rev"],
              "source": r["source"], "batch": r["batch"], "seq": r["seq"],
              "session": r["session"], "acked": bool(r["acked"]),
              "answer": json.loads(r["answer"]) if r["answer"] else None})
    return d


# ---------------- 按住说话 ----------------
def multipart(fields, files):
    b = "----decide" + secrets.token_hex(8)
    out = []
    for k, v in fields.items():
        out.append(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    for k, (name, ctype, data) in files.items():
        out.append(f'--{b}\r\nContent-Disposition: form-data; name="{k}"; filename="{name}"\r\nContent-Type: {ctype}\r\n\r\n'.encode())
        out.append(data + b"\r\n")
    out.append(f"--{b}--\r\n".encode())
    return b"".join(out), f"multipart/form-data; boundary={b}"


HOT_RE = re.compile(r"(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]*(?:[.+-][A-Za-z0-9]+)*(?: \d+(?:\.\d+)+)?")
HOT_SKIP = set("""a an and are as at be but by can do for from has have how if in into is it its me my no not of on or our so
that the then this to up us was we what when which who why will with you your all any new one two yes ok id url http https
www com top png jpg jpeg svg mp4 mov gif webp pdf html css js json md txt zip px dpi fps sec min ver kb mb gb tb""".split())
HOT_PATH = re.compile(r"\S*[/\\]\S*")      # 路径、网址整段不算：目录名没人会念
HOT_VER = re.compile(r"\d\.\d")             # 带版本号的（「Opus 5.5」）排在最前：表一长，排后面的模型会写成「五点五」
HOT_CACHE = {"at": 0.0, "words": []}


def hotwords():
    """热词表：手填的在前，再补板上近 30 天卡片（标题、说明、选项、意见）里至少两张卡说过的英文词，
    带版本号的排前、其余按出现的卡数排，整串不超过 600 字。十分钟算一次。"""
    if time.time() - HOT_CACHE["at"] < 600:
        return HOT_CACHE["words"]
    cnt, shape = {}, {}
    with st.read() as rdb:
        rows = rdb.execute("SELECT spec, answer FROM cards WHERE updated > ? ORDER BY updated DESC LIMIT 3000",
                           (time.time() - 30 * 86400,)).fetchall()
    for spec, answer in rows:
        try:
            s, a = json.loads(spec or "{}"), json.loads(answer or "{}") or {}
        except ValueError:
            continue
        text = " ".join([s.get("title") or "", s.get("sub") or "", str(a.get("note") or "")]
                        + [f"{o.get('label', '')} {o.get('desc', '')}" for o in s.get("options") or [] if isinstance(o, dict)])
        seen = set()
        for m in HOT_RE.finditer(HOT_PATH.sub(" ", text)):
            w = m.group(0)
            if w[0].islower() and " " in w:  # 版本号只跟专名走（「Opus 5.5」），「seed 3」这种不算
                w = w.split(" ")[0]
            k = w.lower()
            if len(w) < 2 or k in HOT_SKIP or k in seen or k.isdigit() or re.fullmatch(r"v\d+(?:\.\d+)*", k):
                continue
            seen.add(k)
            cnt[k] = cnt.get(k, 0) + 1
            shape.setdefault(k, {})[w] = shape.get(k, {}).get(w, 0) + 1
    words, have, size = [], set(), 0
    auto = [max(shape[k], key=shape[k].get) for k in sorted(cnt, key=lambda k: -cnt[k]) if cnt[k] >= 2]
    for w in ASR_HOTWORDS + [w for w in auto if HOT_VER.search(w)] + [w for w in auto if not HOT_VER.search(w)]:
        if w.lower() in have or size + len(w) > 600:
            continue
        have.add(w.lower())
        words.append(w)
        size += len(w) + 1
    HOT_CACHE.update(at=time.time(), words=words)
    return words


def wav_level(data):
    """16 位单声道 wav 的时长、峰值、均方根（dBFS）。读不了就返回 None。ffmpeg 写的头里带 LIST 块，不能按 44 字节切"""
    try:
        with wave.open(io.BytesIO(data)) as w:
            if w.getsampwidth() != 2:
                return None
            rate, frames = w.getframerate(), w.readframes(w.getnframes())
    except (wave.Error, EOFError):
        return None
    pcm = array.array("h", frames[:len(frames) // 2 * 2])
    if sys.byteorder != "little":
        pcm.byteswap()
    if not pcm:
        return 0.0, -120.0, -120.0
    peak = max(abs(min(pcm)), max(pcm)) or 1
    rms = math.sqrt(sum(x * x for x in pcm[::4]) / len(pcm[::4])) or 1
    return len(pcm) / rate, 20 * math.log10(peak / 32768), 20 * math.log10(rms / 32768)


def transcribe(raw, ctype):
    """浏览器录的一段音（webm / mp4 / ogg）→ ffmpeg 转 16k 单声道 wav → 转写接口 → 文字。临时文件转完即删。
    录进去的是静音（话筒被占、输入设备选错）直接报，不送去转写：不带上下文的模型对着静音会编出一整句话。"""
    name, data = "voice.wav", None
    with tempfile.TemporaryDirectory(prefix="decide-voice-") as td:
        src, wav = os.path.join(td, "in"), os.path.join(td, "in.wav")
        with open(src, "wb") as f:
            f.write(raw)
        try:
            subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", src, "-t", "65", "-ar", "16000", "-ac", "1", wav],
                           check=True, timeout=30, stdin=subprocess.DEVNULL, capture_output=True)
            with open(wav, "rb") as f:
                data = f.read()
        except FileNotFoundError:  # 没装 ffmpeg：原样送，能不能认看转写服务
            name, data = "voice." + (ctype.split("/")[-1].split(";")[0] or "webm"), raw
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            raise Bad(400, "这段录音读不了，再说一次")
    lv = wav_level(data) if name.endswith(".wav") else None
    if lv and lv[1] < -50:
        sys.stderr.write(f"voice {lv[0]:.1f}s 峰值 {lv[1]:.0f} dB：静音，没送转写\n")
        raise Bad(422, "没录到声音：话筒可能被别的程序占着，或者系统里选错了输入设备")
    ctx = "、".join(hotwords())
    t0 = time.time()

    def ask(url, timeout):
        if url.rstrip("/").endswith("/chat/completions"):
            audio = {"type": "input_audio", "input_audio": {"data": base64.b64encode(data).decode(), "format": "wav" if name.endswith(".wav") else name.rsplit(".", 1)[-1]}}
            body = json.dumps({"model": ASR_MODEL, "temperature": 0, "max_tokens": 1024,
                               "messages": ([{"role": "system", "content": ctx}] if ctx else []) + [{"role": "user", "content": [audio]}]}).encode()
            ct = "application/json"
        else:  # 标准转写接口：热词走 prompt（Whisper 一类就是这么给词表的）
            body, ct = multipart({"model": ASR_MODEL, "response_format": "json", "temperature": "0", **({"prompt": ctx} if ctx else {})},
                                 {"file": (name, "audio/wav" if name.endswith(".wav") else ctype, data)})
        req = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": ct})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            j = json.loads(r.read() or b"{}")
        return str((j.get("choices") or [{}])[0].get("message", {}).get("content") or "") if "choices" in j else str(j.get("text") or "")

    now, out, used = time.time(), None, ""
    order = [u for u in ASR_URLS if ASR_DOWN.get(u, 0) <= now] or ASR_URLS
    for i, url in enumerate(order):
        try:
            out = ask(url, 20 if i < len(order) - 1 else 45)  # 后面还有备机就别等满 45 秒
            ASR_DOWN.pop(url, None)
            used = urlparse(url).netloc
            break
        except (urllib.error.URLError, OSError, ValueError) as e:
            ASR_DOWN[url] = time.time() + 60
            sys.stderr.write(f"ASR 失败（{urlparse(url).netloc}）：{e!r}\n")
    if out is None:
        raise Bad(502, "识别服务没响应，稍后再试")
    m = re.match(r"^\s*language\s+([^<\n]*)<asr_text>\s*", out, flags=re.I)
    lang = m.group(1).strip() if m else ""
    text = out[m.end():].strip() if m else out.strip()
    if ctx and text.strip(" 。.") == ctx:  # 有的模型对着几乎没声的录音把热词原样念回来
        text = ""
    sys.stderr.write(f"voice {lv[0] if lv else 0:.1f}s 峰值 {lv[1] if lv else 0:.0f} dB → {lang or '?'} {len(text)} 字，{time.time() - t0:.1f} s（{used}）\n")
    return text


# ---------------- 已定搜索 ----------------
CJK_RE = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]+")
WORD_RE = re.compile(r"[a-z0-9]+(?:[._-][a-z0-9]+)*")
SEARCH_CACHE = {}  # card id -> (rev, acked, doc)
SEARCH_LOCK = threading.Lock()


def norm(t):
    return unicodedata.normalize("NFKC", str(t or "")).lower()


def terms_of(t):
    """中文切成两字一片（单字成词的保留单字），英文数字按词；用来比对和打分。"""
    t = norm(t)
    out = set(WORD_RE.findall(t))
    for run in CJK_RE.findall(t):
        out.update(run[i:i + 2] for i in range(len(run) - 1)) if len(run) > 1 else out.add(run)
    return out


def search_doc(r):
    hit = SEARCH_CACHE.get(r["id"])
    if hit and hit[0] == r["rev"] and hit[1] == r["acked"]:
        return hit[2]
    c = card_json(r)
    a = c.get("answer") or {}
    prev = a.get("prev") or {}
    opts = c.get("options") or []
    fields = {
        "title": c.get("title") or "",
        "answer": " ".join((a.get("labels") or []) + (prev.get("labels") or [])),
        "note": " ".join(x for x in (a.get("note"), prev.get("note")) if x),
        "opts": " ".join(f"{o.get('label', '')} {o.get('desc', '')}" for o in opts),
        "project": c.get("project") or "",
        "more": " ".join([c.get("sub") or ""] + [f"{k} {v}" for k, v in (c.get("facts") or []) if not str(k).startswith(("文件", "路径"))]
                         + [l.get("t") or "" for l in (c.get("links") or [])]),
    }
    doc = {"c": c, "seq": c.get("seq") or 0, "f": {k: norm(v) for k, v in fields.items()},
           "t": {k: terms_of(v) for k, v in fields.items()}}
    doc["all"] = set().union(*doc["t"].values())
    doc["words"] = {w for w in doc["all"] if w.isascii()}
    SEARCH_CACHE[r["id"]] = (r["rev"], r["acked"], doc)
    return doc


def search_docs():
    """最近 3000 张已定卡的检索目录。拆好的留在内存里，下次只补变了的；不占数据库的写锁。"""
    with st.read() as rdb:
        rows = rdb.execute("SELECT * FROM cards WHERE status!='pending' ORDER BY updated DESC LIMIT 3000").fetchall()
    with SEARCH_LOCK:
        docs = [search_doc(r) for r in rows]
        if len(SEARCH_CACHE) > 4000:  # 掉出目录的旧卡别一直占着
            keep = {r["id"] for r in rows}
            for k in [k for k in SEARCH_CACHE if k not in keep]:
                del SEARCH_CACHE[k]
    return docs


FIELD_W = {"title": 3.0, "answer": 2.0, "note": 2.0, "project": 2.0, "opts": 1.4, "more": 1.0}


def lexical(docs, q):
    """模糊搜：两字片 + 英文词（拼错一两个字母也算）+ 整句命中加分 + 编号直达；按 idf 加权，新卡略靠前。"""
    qn = norm(q).strip()
    qt = terms_of(qn)
    num = qn.lstrip("#").isdigit() and int(qn.lstrip("#"))
    if not qt and not num:
        return []
    n = len(docs) or 1
    df = {t: sum(1 for d in docs if t in d["all"]) for t in qt}
    idf = {t: math.log(1 + n / (1 + df[t])) for t in qt}
    units = max(1, len({t for t in qt if t.isascii()} | {ch for t in qt if not t.isascii() for ch in t}))
    now = time.time()
    out = []
    for d in docs:
        score, hits = 0.0, set()
        for t in qt:
            best = 0.0
            for k, ts in d["t"].items():
                if t in ts:
                    best = max(best, FIELD_W[k])
            if not best and t.isascii() and len(t) >= 4 and not t.isdigit():
                m = difflib.get_close_matches(t, d["words"], n=1, cutoff=0.8)
                if m:
                    best, t2 = 0.7, m[0]
                    hits.add(t2)
            if best:
                score += best * idf[t]
                hits.add(t)
        # 覆盖率按字算：「顶栏颜色」只命中「顶栏」也算盖住一半，不按两字片算成 1/3 被筛掉
        got = set()
        for t in qt:
            if t in hits:
                got.update([t] if t.isascii() else t)
        cover = len(got) / units
        if num and d["seq"] == num:
            score += 100
        if len(qn) >= 2 and qn in d["f"]["title"]:
            score += 6
        if not score or (cover < 0.34 and not (num and d["seq"] == num)):
            continue
        score *= 0.5 + cover
        score += 0.3 * max(0.0, 1 - (now - d["c"]["updated"]) / (90 * 86400))
        out.append((score, d, sorted(hits, key=len, reverse=True)))
    out.sort(key=lambda x: -x[0])
    return out


def llm_key():
    if not (LLM_URL and LLM_MODEL and LLM_KEY_FILE):
        return ""
    try:
        with open(LLM_KEY_FILE) as f:
            return f.read().strip()
    except OSError:
        return ""


def llm_rank(docs, q):
    """按意思找：把已定卡的目录（编号 | 项目 | 日期 | 标题 | 结论 | 意见摘要）连同问题交给对话模型，回最相关的编号。
    目录按编号升序排在前、问题放最后，前缀稳定，服务商的上下文缓存能命中。只发文字摘要，不发图和视频。"""
    key = llm_key()
    if not key:
        raise Bad(404, "按意思找没开")
    cut = lambda t, k: re.sub(r"\s+", " ", str(t or ""))[:k]
    lines = []
    docs = sorted(docs, key=lambda d: d["seq"])[-1500:]  # 目录封顶，一次请求控制在几万 token 内
    for d in docs:
        c, a = d["c"], d["c"].get("answer") or {}
        day = time.strftime("%m-%d", time.localtime(c["updated"]))
        lines.append(f"{d['seq']}|{c['project']}|{day}|{cut(c.get('title'), 48)}|{cut('、'.join(a.get('labels') or []) or ('已撤销' if c['status'] == 'cancelled' else ''), 18)}|{cut(a.get('note'), 36)}")
    sys_p = ("你是决策板的检索助手。下面是已经定过的卡片目录，每行：编号|项目|日期(月-日)|标题|结论|意见摘要。\n"
             "用户会用口语描述想找的卡（可能是同义词、只记得大意、说「昨天」「上周」）。按意思判断，"
             "从目录里挑出最相关的编号，从最相关到较相关排，最多 20 个；实在没有就回空数组。"
             "只输出 JSON：{\"seqs\": [编号, ...]}。\n\n目录：\n" + "\n".join(lines))
    user_p = f"今天是 {time.strftime('%Y-%m-%d')}。要找：{q}"
    body = json.dumps({"model": LLM_MODEL, "messages": [{"role": "system", "content": sys_p}, {"role": "user", "content": user_p}],
                       "temperature": 0, "max_tokens": 400, "response_format": {"type": "json_object"}}).encode()
    req = urllib.request.Request(LLM_URL, data=body, method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            j = json.loads(r.read())
        txt = j["choices"][0]["message"].get("content") or ""
        seqs = json.loads(re.search(r"\{.*\}", txt, re.S).group(0)).get("seqs") or []
    except Exception as e:  # noqa: BLE001
        sys.stderr.write(f"按意思找失败：{e!r}\n")
        raise Bad(502, "按意思找没成功，先看模糊搜索的结果")
    by = {d["seq"]: d for d in docs}
    out, seen = [], set()
    for x in seqs:
        try:
            x = int(x)
        except (TypeError, ValueError):
            continue
        if x in by and x not in seen:
            seen.add(x)
            out.append(by[x])
    return out


def get_card(cid, rdb=None):
    r = (rdb or db).execute("SELECT * FROM cards WHERE id=?", (cid,)).fetchone()
    if not r:
        raise Bad(404, "没有这张卡")
    return r


# ---------------- 派活入口：网页上交文字 + 附件，转给分拣台 ----------------
INTAKE_CONF = os.environ.get("DECIDE_INTAKE_CONF", os.path.join(HOME, "intake.json"))
INTAKE_UP = os.environ.get("DECIDE_INTAKE_UP", os.path.join(HOME, "intake-up"))
INTAKE_MAX = 95 * 1024 * 1024  # 浏览器经 Cloudflare 上传，免费档单个请求上限 100 MB
INTAKE_FILES = 30
FID_RE = re.compile(r"^u[0-9a-f]{16}$")
IK_RE = re.compile(r"^[0-9a-f]{16}$")


def intake_conf():
    """每次现读，改配置不用重启。两种去处：
    {"gateway": "http://…", "token": "…", "capability": "route.intake"}：交给任务网关（POST /v1/files 传附件、POST /v1/jobs 交件，见 README）；
    {"dir": "/path"}：直接写进本机目录，每件一个子目录（item.json + files/）。都没有就不开放派活入口。"""
    try:
        with open(INTAKE_CONF) as f:
            c = json.load(f)
    except (OSError, ValueError):
        return None
    if (c.get("gateway") and c.get("token")) or c.get("dir"):
        return c
    return None


def safe_name(name, i=0):
    b = os.path.basename(str(name or "")).strip()
    b = re.sub(r"[\x00-\x1f/\\]", "_", b).lstrip(".")[:120]
    return b or f"file_{i + 1}"


def intake_json(r):
    return {"id": r["id"], "created": r["created"], "updated": r["updated"], "status": r["status"],
            "text": r["text"][:300], "chat": r["chat"], "note": r["note"],
            "files": [{"name": f["name"], "size": f["size"]} for f in json.loads(r["files"] or "[]")],
            "ref": r["ref"], "error": r["error"]}


def sweep_intake_up():
    """浏览器传上来、两天还没交出去的附件清掉。"""
    try:
        cut = time.time() - 2 * 86400
        for n in os.listdir(INTAKE_UP):
            fp = os.path.join(INTAKE_UP, n)
            if os.path.getmtime(fp) < cut:
                os.remove(fp)
    except OSError:
        pass


def gw_call(c, method, path, body=None, data=None, headers=None, timeout=60):
    h = {"Authorization": "Bearer " + c["token"], "User-Agent": "decide-intake/1"}
    h.update(headers or {})
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode()
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(c["gateway"].rstrip("/") + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get("error") or str(e)
        except Exception:  # noqa: BLE001
            msg = str(e)
        raise RuntimeError(f"网关返回 {e.code}：{msg}")
    except (urllib.error.URLError, OSError) as e:
        raise RuntimeError(f"连不上网关：{e}")


def intake_forward(c, row):
    """返回 (status, ref)：queued = 已进分拣台收件箱（ref 是件号）；submitted = 网关受理了还没跑完（ref 是任务号）。失败抛 RuntimeError。"""
    files = json.loads(row["files"] or "[]")
    params = {k: row[k] for k in ("text", "chat", "note") if row[k]}
    if c.get("gateway"):
        fids = []
        for f in files:
            fp = os.path.join(INTAKE_UP, f["id"])
            if not os.path.exists(fp):
                raise RuntimeError(f"附件 {f['name']} 已过期，请重新添加")
            with open(fp, "rb") as fh:
                r = gw_call(c, "POST", "/v1/files", data=fh, timeout=600,
                            headers={"X-Filename": quote(f["name"]), "Content-Type": "application/octet-stream",
                                     "Content-Length": str(os.path.getsize(fp))})
            fids.append(r["file_id"])
        job = gw_call(c, "POST", "/v1/jobs", {"capability": c.get("capability") or "route.intake", "params": params,
                                              "inputs": {"files": fids} if fids else {},
                                              "idempotency_key": "decide-" + row["id"]})
        jid = job.get("job_id") or ""
        end = time.time() + 40
        while True:
            st = job.get("status")
            if st == "done":
                res = job.get("result") or {}
                return "queued", str(res.get("inbox_id") or jid)
            if st in ("failed", "rejected", "expired", "cancelled", "interrupted"):
                raise RuntimeError(f"网关任务{st}：{job.get('error') or job.get('hint') or ''}".strip("："))
            if time.time() > end or not jid:
                return "submitted", jid
            job = gw_call(c, "GET", f"/v1/jobs/{jid}?wait=15", timeout=30)
    d = c["dir"]
    os.makedirs(d, exist_ok=True)
    name = time.strftime("%Y%m%dT%H%M%S") + "-" + row["id"]
    tmp, dst = os.path.join(d, ".tmp-" + name), os.path.join(d, name)
    os.makedirs(os.path.join(tmp, "files"), exist_ok=True)
    names = []
    for i, f in enumerate(files):
        fp = os.path.join(INTAKE_UP, f["id"])
        if not os.path.exists(fp):
            shutil.rmtree(tmp, ignore_errors=True)
            raise RuntimeError(f"附件 {f['name']} 已过期，请重新添加")
        n = f"{i + 1:02d}-{safe_name(f['name'], i)}"
        shutil.copyfile(fp, os.path.join(tmp, "files", n))
        names.append(n)
    with open(os.path.join(tmp, "item.json"), "w", encoding="utf-8") as fh:
        json.dump({"via": "decide", "job": row["id"], "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "chat": row["chat"],
                   "text": row["text"], "note": row["note"], "files": names}, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, dst)  # 整件写完再改名，收件方不会读到半截
    return "queued", name


def intake_run(c, iid):
    """后台线程里转发一件；附件只在交出去以后才删，失败留着好重试。"""
    with st.read() as rdb:
        row = rdb.execute("SELECT * FROM intakes WHERE id=?", (iid,)).fetchone()
    try:
        status, ref = intake_forward(c, row)
        err = ""
    except Exception as e:  # noqa: BLE001
        status, ref, err = "failed", "", str(e)[:300]
    with lock:
        db.execute("UPDATE intakes SET status=?, ref=?, error=?, updated=? WHERE id=?", (status, ref, err, time.time(), iid))
        db.commit()
    if status != "failed":
        for f in json.loads(row["files"] or "[]"):
            for ext in ("", ".json"):
                try:
                    os.remove(os.path.join(INTAKE_UP, f["id"] + ext))
                except OSError:
                    pass


INTAKE_CHECKING = set()


def intake_check(c, iid, jid):
    try:
        job = gw_call(c, "GET", f"/v1/jobs/{jid}", timeout=15)
        st = job.get("status")
        if st == "done":
            upd = ("queued", str((job.get("result") or {}).get("inbox_id") or jid), "")
        elif st in ("failed", "rejected", "expired", "cancelled", "interrupted"):
            upd = ("failed", jid, f"网关任务{st}：{job.get('error') or ''}".rstrip("："))
        else:
            upd = None
        if upd:
            with lock:
                db.execute("UPDATE intakes SET status=?, ref=?, error=?, updated=? WHERE id=? AND status='submitted'",
                           upd + (time.time(), iid))
                db.commit()
    except Exception:  # noqa: BLE001
        pass
    finally:
        INTAKE_CHECKING.discard(iid)


def intake_refresh(c):
    """看列表时顺手收尾：网关还在跑的去问一下；服务重启丢了线程、一直卡在「交件中」的标成失败。"""
    now = time.time()
    with lock:
        db.execute("UPDATE intakes SET status='failed', error='交件中断（服务重启），请重试', updated=? "
                   "WHERE status='sending' AND updated<?", (now, now - 900))
        db.commit()
        rows = db.execute("SELECT id, ref FROM intakes WHERE status='submitted' AND ref!='' AND created>?",
                          (now - 7 * 86400,)).fetchall()
    if not (c and c.get("gateway")):
        return
    for r in rows:
        if r["id"] not in INTAKE_CHECKING:
            INTAKE_CHECKING.add(r["id"])
            threading.Thread(target=intake_check, args=(c, r["id"], r["ref"]), daemon=True).start()


def sweep_expired():
    """钩子被强杀时卡片没人撤：过了 expires 的待定卡自动撤销。"""
    now = time.time()
    with st.read() as rdb:
        rows = rdb.execute("SELECT id, rev, spec FROM cards WHERE status='pending' AND spec LIKE '%\"expires\"%'").fetchall()
    dead = []
    for r in rows:
        exp = json.loads(r["spec"]).get("expires")
        if isinstance(exp, (int, float)) and exp < now:
            dead.append((now, r["id"], r["rev"]))
    if dead:
        with lock:
            n = sum(db.execute("UPDATE cards SET status='cancelled', updated=?, rev=rev+1, acked=1 WHERE id=? AND rev=? AND status='pending'",
                               x).rowcount for x in dead)
            if n:
                bump()


# ---------------- 登录过的设备 ----------------
DEVICES = {}            # 令牌哈希 -> {id, name, created, seen, ip}；和 devices 表一致，免得每个请求查库
LOGIN_GATE = threading.Semaphore(3)   # 同时最多核对 3 个密码
WRONG = collections.deque(maxlen=500)  # 最近输错的时刻
GUESS_ALERT = 30        # 一小时错这么多次，就在板上提醒换密码
UA_NAMES = ((r"iPad", "iPad"), (r"iPhone", "iPhone"), (r"Android", "Android"), (r"Windows", "Windows"), (r"Macintosh|Mac OS X", "Mac"),
            (r"Linux", "Linux"))
UA_APPS = ((r"MicroMessenger", "微信"), (r"Edg/", "Edge"), (r"Firefox/", "Firefox"), (r"Chrome/|CriOS/", "Chrome"), (r"Safari/", "Safari"))


def tok_hash(t):
    return hashlib.sha256(t.encode()).hexdigest()


def ua_name(ua):
    dev = next((n for p, n in UA_NAMES if re.search(p, ua or "")), "设备")
    app = next((n for p, n in UA_APPS if re.search(p, ua or "")), "")
    return f"{dev} · {app}" if app else dev


def load_devices():
    """库里的设备整份换进内存。握着写锁读、一次换掉：不会把刚下线的那台又带回来，核对登录的人也不会撞见空的一瞬间"""
    global DEVICES
    with lock:
        DEVICES = {r["hash"]: {k: r[k] for k in ("id", "name", "created", "seen", "ip")} for r in db.execute("SELECT * FROM devices")}


def add_device(name, ip="", did=None):
    """登记一台设备，返回令牌明文（只在这一刻有，库里只存哈希）。给了 did 就顶掉同名的旧令牌（入口预热用）。"""
    token, now = secrets.token_urlsafe(32), time.time()
    did = did or secrets.token_hex(4)
    with lock:
        db.execute("DELETE FROM devices WHERE id=?", (did,))
        db.execute("INSERT INTO devices(id,hash,name,created,seen,ip) VALUES(?,?,?,?,?,?)", (did, tok_hash(token), name[:60], now, now, ip[:60]))
        db.commit()
        load_devices()
    return token


def drop_device(did):
    with lock:
        n = db.execute("DELETE FROM devices WHERE id=?", (did,)).rowcount
        db.commit()
        load_devices()
    return n


def touch_device(h, ip):
    d = DEVICES.get(h)
    if d and time.time() - d["seen"] > 600:
        d.update(seen=time.time(), ip=ip[:60])
        with lock:
            db.execute("UPDATE devices SET seen=?, ip=? WHERE hash=?", (d["seen"], d["ip"], h))
            db.commit()


def wrong_password():
    """记一次输错，返回这次要慢多久。不锁人、不提示次数：只是一小时里错得越多，每次越慢，
    六位数字按最慢那档挨个试要半个月以上。错得太多就在板上推一张提醒，换掉密码就断了。"""
    now = time.time()
    WRONG.append(now)
    n = sum(1 for t in list(WRONG) if now - t < 3600)
    if n >= GUESS_ALERT and now - ALERTED[0] > 6 * 3600:
        ALERTED[0] = now
        self_alert("login", f"有人在试 decide 的登录密码：一小时错了 {n} 次",
                   "要是这不是你自己在输，把密码换长一点（服务端的 password 文件或 DECIDE_PASSWORD，八位以上），已登录的设备不受影响。")
    return 6.0 if n > GUESS_ALERT else 1.5


ALERTED = [0.0, 0.0]  # 上次提醒的时间：有人试密码、备份停了
SELF = "decide-server"  # 服务端自己推的提醒卡：答了就算送达，不等谁来收


TICKETS = {}  # 一次性登录票：哈希 → 到期时间


def self_alert(kind, title, sub):
    """服务端自己有话要说：板上推一张，同一件事没点掉之前不重复推"""
    spec = clean_spec({"kind": "ask", "title": title, "sub": sub, "options": [{"id": "seen", "label": "知道了"}], "note": False, "priority": 9})
    with lock:
        if not db.execute("SELECT 1 FROM cards WHERE source=? AND batch=? AND status='pending'", (SELF, kind)).fetchone():
            insert_card(secrets.token_hex(4), "decide", spec, source=SELF, batch=kind, pname="decide 自己")
            bump()


BACKUP_DIR = os.environ.get("DECIDE_BACKUP_DIR", "")


def check_backup(now):
    """备份停了没人知道才是真丢：超过一天没有新快照就在板上说，每天最多一次"""
    if not BACKUP_DIR or now - ALERTED[1] < 86400:
        return
    snaps = glob.glob(os.path.join(BACKUP_DIR, "hourly", "*.db.gz"))
    last = max((os.path.getmtime(p) for p in snaps), default=0)
    if now - last > 26 * 3600:
        ALERTED[1] = now
        ago = f"上一份是 {int((now - last) / 3600)} 小时前的" if last else "一份都没有"
        self_alert("backup", "decide 的数据库备份停了", f"{ago}。去服务器上看备份的定时任务；板子照常能用。")


def insert_card(cid, slug, spec, source="", batch="", session="", pname=None):
    """落一张新卡，返回编号。调用方持锁，之后自己 bump。"""
    now = time.time()
    ensure_project(slug, pname, wake=True)
    r = db.execute("SELECT v FROM meta WHERE k='seq'").fetchone()
    seq = (int(r["v"]) if r else 0) + 1
    db.execute("INSERT OR REPLACE INTO meta(k,v) VALUES('seq',?)", (str(seq),))
    db.execute("INSERT INTO cards(id,project,status,created,updated,rev,spec,source,batch,seq,session)"
               " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
               (cid, slug, "pending", now, now, 1, json.dumps(spec, ensure_ascii=False), source, batch, seq, session))
    return seq


def janitor():
    """杂活线程：过期卡每 15 秒扫一遍；每小时归档闲置项目、清掉早就没用的记账。以前这些夹在每个请求里、握着锁做。"""
    last = 0.0
    while True:
        try:
            sweep_expired()
            now = time.time()
            if now - last > 3600:
                last = now
                archive_idle()
                check_backup(now)
                with lock:
                    for d in (LISTENERS, WAITERS):
                        for k in [k for k, t in list(d.items()) if now - t > 86400]:
                            d.pop(k, None)
                    for k in [k for k, (n, t) in HEARING.items() if not n and now - t > 86400]:
                        HEARING.pop(k, None)
                    db.execute("DELETE FROM prompts WHERE at<?", (now - 90 * 86400,))
                    db.execute("DELETE FROM keys WHERE at<?", (now - 7 * 86400,))
                    db.execute("DELETE FROM devices WHERE seen<?", (now - COOKIE_MAX_AGE,))
                    db.commit()
                    load_devices()
        except Exception:  # noqa: BLE001
            sys.stderr.write("janitor 出错：" + traceback.format_exc())
        time.sleep(15)


def state_conf():
    return {"intake": bool(intake_conf()), "chat_wait": CHAT_WAIT, "voice": bool(ASR_URL), "search_ai": bool(llm_key())}


class H(BaseHTTPRequestHandler):
    server_version = "decide/2"
    sys_version = ""
    timeout = 120  # 对方两分钟收不动 / 发不来一个字节就断开，不让死连接占着线程

    def log_message(self, fmt, *args):
        if re.search(r"/api/(poll|sync|listen|authcheck|hook)|/wait", getattr(self, "path", "")):
            return
        sys.stderr.write("%s %s\n" % (self.ip(), fmt % args))

    # ---------- 工具 ----------
    def ip(self):
        hd = getattr(self, "headers", None)
        fwd = (hd.get("CF-Connecting-IP") or (hd.get("X-Forwarded-For") or "").split(",")[0].strip()) if hd and TRUST_PROXY else ""
        return fwd or self.client_address[0]

    def reply(self, code, obj=None, headers=None):
        body = json.dumps(obj if obj is not None else {}, ensure_ascii=False, separators=(",", ":")).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (headers or []):
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def body_len(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise Bad(400, "Content-Length 不对")
        if n < 0:
            raise Bad(400, "Content-Length 不对")
        return n

    def body_json(self):
        n = self.body_len()
        if n > 2 * 1024 * 1024:
            raise Bad(413, "请求太大")
        raw = self.rfile.read(n) if n else b"{}"
        try:
            obj = json.loads(raw or b"{}")
        except ValueError:
            raise Bad(400, "不是合法 JSON")
        if not isinstance(obj, dict):
            raise Bad(400, "请求体要是 JSON 对象")
        return obj

    def body_to(self, path, n):
        """请求体边收边写进文件，收全了才改名；中断不留半截。"""
        tmp, left = f"{path}.{secrets.token_hex(4)}.part", n  # 同一个文件同时传两遍，各写各的
        try:
            with open(tmp, "wb") as f:
                while left > 0:
                    chunk = self.rfile.read(min(left, 1 << 20))
                    if not chunk:
                        raise Bad(400, "上传中断")
                    f.write(chunk)
                    left -= len(chunk)
            os.replace(tmp, path)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)

    def cookies(self):
        out = {}
        for part in (self.headers.get("Cookie") or "").split(";"):
            name, _, val = part.strip().partition("=")
            out.setdefault(name, val)
        return out

    def who(self):
        """是谁在请求：'key' 命令行和常驻程序；'dev' 登录过的设备；'old' 手里还是老 cookie 的设备；'' 没登录。"""
        k = self.headers.get("X-Decide-Key") or ""
        if k:
            return "key" if hmac.compare_digest(k.encode(), KEY.encode()) else ""
        ck = self.cookies()
        tok = ck.get(COOKIE) or ""
        if tok:
            h = tok_hash(tok)
            if h in DEVICES:
                self.dev = h
                touch_device(h, self.ip())
                return "dev"
        if time.time() < OLD_COOKIE_UNTIL and hmac.compare_digest((ck.get(OLD_COOKIE) or "").encode(), KEY.encode()):
            return "old"
        return ""

    def same_site(self):
        """浏览器带 cookie 来改东西时，只认板子自己的页面发的。同一个主域名下可能还有别的页面，
        它们和这里算「同站」，SameSite 拦不住；没有这一步，那些页面能替你点「允许」。"""
        sfs = self.headers.get("Sec-Fetch-Site")
        if sfs:
            return sfs in ("same-origin", "none")
        host = urlparse(self.headers.get("Origin") or "").netloc
        return bool(host) and host in {self.headers.get("Host"), self.headers.get("X-Forwarded-Host"), urlparse(PUBLIC_BASE).netloc}

    def set_cookie(self, token, age=COOKIE_MAX_AGE):
        tail = f"Path=/; Max-Age={age}; HttpOnly; SameSite=Lax" + ("; Secure" if HTTPS else "")
        return ("Set-Cookie", f"{COOKIE}={token}; {tail}")

    def new_login(self):
        """给这台设备发新令牌，顺手清掉老 cookie。"""
        token = add_device(ua_name(self.headers.get("User-Agent")), self.ip())
        return [self.set_cookie(token), ("Set-Cookie", f"{OLD_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax")]

    def q(self):
        return {k: v[-1] for k, v in parse_qs(urlparse(self.path).query).items()}

    def qnum(self, q, k, dflt, lo, hi, kind=int):
        try:
            v = kind(q.get(k) or dflt)
            if v != v:  # nan 跟谁比都是假，会让等待永远到不了点
                raise ValueError
        except ValueError:
            raise Bad(400, f"{k} 要是数字") from None
        return min(max(v, lo), hi)

    def route(self, method):
        path = urlparse(self.path).path.rstrip("/") or "/"
        self.dev = ""
        try:
            try:
                out = self.dispatch(method, path)
            except Exception as e:
                if not isinstance(e, Bad):  # 改到一半的在放锁前就撤掉了（store.Tx）
                    raise
                out = (e.code, {"error": e.msg})
            if out is not None:  # 网页和媒体在 static() 里自己发完了
                self.reply(*out)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
        except Exception as e:  # noqa: BLE001
            sys.stderr.write(f"ERR {method} {path}: {e!r}\n{traceback.format_exc()}")
            try:
                self.reply(500, {"error": "服务内部错误"})
            except OSError:
                self.close_connection = True

    def do_GET(self):
        self.route("GET")

    def do_HEAD(self):
        self.route("HEAD")

    def do_POST(self):
        self.route("POST")

    def do_PUT(self):
        self.route("PUT")

    # ---------- 路由 ----------
    def dispatch(self, m, path):
        if path == "/api/health":
            return 200, {"ok": True, "ver": VER[0]}
        if path == "/login" and m == "POST":
            return self.login()
        if SERVE_STATIC and m in ("GET", "HEAD") and path != "/api" and not path.startswith("/api/"):
            return self.static(path)
        who = self.who()
        if not who:
            raise Bad(401, "未登录")
        if m != "GET" and who != "key" and not self.same_site():
            raise Bad(403, "这个请求不是从决策板页面发出的")
        self.by = who
        parts = path.split("/")[1:]  # ['api', ...]
        if parts[:1] != ["api"]:
            raise Bad(404, "没有这个地址")
        p = parts[1:]
        if p == ["authcheck"]:  # Caddy 发页面和图之前、带缓存的入口取图之前，先来这里核对登录
            return 200, {"ok": True}
        plain = self.ROUTES.get((m, "/".join(p)))
        if plain:
            return plain(self)
        if m == "POST" and len(p) == 3 and p[0] == "intake" and IK_RE.match(p[1]) and p[2] == "retry":
            return self.intake_retry(p[1])
        if m == "POST" and len(p) == 3 and p[0] == "devices" and ID_RE.match(p[1]) and p[2] == "drop":
            return self.device_drop(p[1])
        if len(p) >= 2 and p[0] == "cards" and ID_RE.match(p[1]):
            cid = p[1]
            if len(p) == 2 and m == "GET":
                with st.read() as rdb:
                    return 200, card_json(get_card(cid, rdb))
            if len(p) == 3 and m == "POST":
                if p[2] in ("answer", "reopen", "cancel", "redo"):
                    return self.card_action(cid, p[2])
                fix = {"pic": self.set_pic, "plan": self.set_plan, "docs": self.set_docs, "links": self.set_links}.get(p[2])
                if fix:
                    return fix(cid)
        if len(p) == 4 and p[0] == "media" and m == "PUT":
            return self.upload(p[1], p[2], p[3])
        raise Bad(404, "没有这个地址")

    # ---------- 网页与媒体（DECIDE_SERVE_STATIC=1 时） ----------
    def static(self, path):
        pub = os.path.join(WEB_ROOT, "public")
        if path in PUBLIC_FILES:
            return self.send_file(os.path.join(pub, path[1:]), cache="public, max-age=3600")
        if path.startswith("/fonts/"):
            f = safe_join(os.path.join(WEB_ROOT, "fonts"), unquote(path[len("/fonts/"):]))
            if not f or not os.path.isfile(f):
                raise Bad(404, "没有这个文件")
            return self.send_file(f, cache="public, max-age=31536000, immutable")
        if not self.who():
            if path.startswith("/media/") or re.search(r"\.(js|css)$", path):
                raise Bad(401, "未登录")  # 别把登录页当成脚本或图片发出去，会被浏览器存下来
            return self.send_file(os.path.join(pub, "locked.html"), cache="no-store", csp=CSP_LOGIN)
        if path.startswith("/media/"):
            f = safe_join(MEDIA_ROOT, unquote(path[len("/media/"):]))
            if not f or not os.path.isfile(f):
                raise Bad(404, "没有这个文件")
            return self.send_file(f, cache="private, max-age=31536000, immutable", media=True)
        app = os.path.join(WEB_ROOT, "app")
        rel = unquote(path.lstrip("/"))
        for cand in (rel, rel + ".html"):
            f = safe_join(app, cand) if cand and cand != ".html" else None
            if f and os.path.isfile(f):
                ver = re.search(r"\.(js|css)$", f) and self.q().get("v")
                return self.send_file(f, cache="private, max-age=31536000, immutable" if ver else "no-cache", csp=CSP_PAGE)
        return self.send_file(os.path.join(app, "index.html"), cache="no-cache", csp=CSP_PAGE)

    def send_file(self, f, cache, media=False, csp=""):
        page = None
        if f.endswith(".html"):  # ?v=dev 换成内容哈希：改了网页，开着的页面一分钟内自己换新版
            with open(f, "rb") as fh:
                page = fh.read().replace(b"?v=dev", b"?v=" + web_version().encode())
        size = os.path.getsize(f) if page is None else len(page)
        ctype = mimetypes.guess_type(f)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("image/svg+xml", "application/manifest+json"):
            ctype += "; charset=utf-8"
        start, end, code = 0, size - 1, 200
        m = media and re.match(r"bytes=(\d*)-(\d*)$", (self.headers.get("Range") or "").strip())
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
            else:
                start = max(0, size - int(m.group(2)))
            if start > end or start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            code = 206
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        self.send_header("X-Content-Type-Options", "nosniff")
        if csp:
            self.send_header("Content-Security-Policy", csp)
            self.send_header("Referrer-Policy", "same-origin")
        if media:
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Security-Policy", "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; "
                                                        "font-src data:; media-src 'self'; sandbox")
            if code == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if self.command == "HEAD":
            return
        if page is not None:
            self.wfile.write(page)
            return
        with open(f, "rb") as fh:
            fh.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = fh.read(min(left, 1 << 20))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)

    def login(self):
        raw = self.body_json()
        pw, k, t = raw.get("p"), raw.get("k"), raw.get("t")
        if isinstance(t, str) and TICKETS.pop(tok_hash(t), 0) > time.time():
            return 200, {"ok": True}, self.new_login()
        with LOGIN_GATE:
            password = current_password()
            ok = (isinstance(pw, str) and password and hmac.compare_digest(pw.strip().encode(), password.encode())) or \
                 (isinstance(k, str) and hmac.compare_digest(k.strip().encode(), KEY.encode()))
            if not ok:
                sys.stderr.write(f"登录密码不对 {self.ip()}\n")
                time.sleep(wrong_password())
                raise Bad(403, "密码不对")
        return 200, {"ok": True}, self.new_login()

    def ticket(self):
        """decide open 用：一分钟内有效、只能用一次的登录票。以前直接把总密钥写进网址，会留在浏览器历史里。"""
        if self.by != "key":
            raise Bad(403, "只给命令行用")
        now, t = time.time(), secrets.token_urlsafe(24)
        for h in [h for h, end in list(TICKETS.items()) if end < now]:
            TICKETS.pop(h, None)
        TICKETS[tok_hash(t)] = now + 60
        return 200, {"t": t}

    def logout(self):
        if self.dev:
            drop_device(DEVICES.get(self.dev, {}).get("id", ""))
        return 200, {"ok": True}, [self.set_cookie("", 0), ("Set-Cookie", f"{OLD_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax")]

    def devices(self):
        """登录过的设备清单（不含入口预热用的机器令牌）。"""
        rows = [{**d, "me": h == self.dev} for h, d in DEVICES.items() if d["id"] != PREWARM_ID]
        return 200, {"now": time.time(), "devices": sorted(rows, key=lambda d: (not d["me"], -d["seen"]))}

    def device_drop(self, did):
        if did == PREWARM_ID or not drop_device(did):
            raise Bad(404, "没有这台设备")
        return 200, {"ok": True}

    # ---------- 同步 ----------
    def state(self):
        """老接口：整份状态。新网页走 /api/sync；还开着老页面的设备、别的程序照旧能用。"""
        with st.read() as rdb:
            pending = rdb.execute("SELECT * FROM cards WHERE status='pending' ORDER BY created").fetchall()
            done = rdb.execute("SELECT * FROM cards WHERE status!='pending' ORDER BY updated DESC LIMIT 400").fetchall()
            out = {"ver": ver_of(rdb), "now": time.time(), "projects": project_rows(rdb)}
        out.update(state_conf(), listeners={}, cards=[card_json(r) for r in pending + done])
        return 200, out, self.new_login() if self.by == "old" else None

    def sync(self):
        """网页的主接口：since=手里的版本号。有变动立刻回，只给变了的卡和项目；没变动就等到 timeout。
        手里没有（不带 since）、版本号对不上（换过库）、或攒了太多没拉，给一份完整的：全部待定 + 最近定的。"""
        q = self.q()
        since = self.qnum(q, "since", 0, 0, 1 << 53) if q.get("since") else -1
        if since == VER[0]:
            self.hold(since, self.qnum(q, "timeout", 25, 1, 55, float))
        with st.read() as rdb:
            v = ver_of(rdb)
            now = time.time()
            if 0 <= since <= v:
                rows = rdb.execute("SELECT * FROM cards WHERE ver>? ORDER BY ver LIMIT 301", (since,)).fetchall()
                if len(rows) <= 300:
                    projects = project_rows(rdb, "WHERE p.ver>?", (since,)) if v != since else []
                    return 200, {"ver": v, "now": now, "projects": projects, "cards": [card_json(r) for r in rows], **state_conf()}, \
                        self.new_login() if self.by == "old" else None
            rows = rdb.execute("SELECT * FROM cards WHERE status='pending' ORDER BY created").fetchall()
            rows += rdb.execute("SELECT * FROM cards WHERE status!='pending' ORDER BY updated DESC LIMIT 60").fetchall()
            slugs = sorted({r["project"] for r in rows})  # 已归档的项目，卡还在这一份里就把名字也带上
            projects = project_rows(rdb, f"WHERE p.archived=0 OR p.slug IN ({','.join('?' * len(slugs))})", slugs)
        out = {"full": True, "ver": v, "now": now, "projects": projects, "cards": [card_json(r) for r in rows], **state_conf()}
        return 200, out, self.new_login() if self.by == "old" else None

    @staticmethod
    def hold(since, timeout):
        end = time.time() + timeout
        with cond:
            while VER[0] <= since:
                rem = end - time.time()
                if rem <= 0:
                    break
                cond.wait(rem)
            return VER[0]

    @staticmethod
    def hold_ids(ids, since, timeout):
        end = time.time() + timeout
        while time.time() < end:  # 别的卡一直在动也得按点回去
            seen = VER[0]
            with st.read() as rdb:
                if (rdb.execute(f"SELECT MAX(ver) FROM cards WHERE id IN ({','.join('?' * len(ids))})", ids).fetchone()[0] or 0) > since:
                    return
            with cond:
                while VER[0] == seen:
                    rem = end - time.time()
                    if rem <= 0:
                        return
                    cond.wait(rem)

    def poll(self):
        q = self.q()
        return 200, {"ver": self.hold(self.qnum(q, "since", 0, 0, 1 << 53), self.qnum(q, "timeout", 25, 1, 55, float))}

    def listen(self):
        """Claude 会话的后台监听：本会话推的卡片里，有定了但还没交给 Claude 的就立刻返回。"""
        q = self.q()
        sess = q.get("session") or ""
        if not sess:
            raise Bad(400, "缺 session")
        end = time.time() + self.qnum(q, "timeout", 50, 1, 55, float)
        sql = "SELECT * FROM cards WHERE session=? AND status='answered' AND acked=0 ORDER BY seq"
        with cond:
            hear, rows = HEARING.setdefault(sess, [0, 0]), None
            hear[0] += 1
            try:
                while True:
                    LISTENERS[sess] = time.time()
                    rows = db.execute(sql, (sess,)).fetchall()
                    rem = end - time.time()
                    if rows or rem <= 0:
                        break
                    cond.wait(min(rem, 20))
            finally:
                hear[0] -= 1
                hear[1] = 0 if rows else time.time()  # 拿到卡就要去处理了；空手的马上会再连上来
            v = VER[0]
        return 200, {"ver": v, "cards": [card_json(r) for r in rows]}

    @staticmethod
    def hearing(sess):
        n, idle = HEARING.get(sess, (0, 0))
        return n > 0 or time.time() - idle < 5

    def ack(self):
        raw = self.body_json()
        ids, at, n = raw.get("ids") or [], raw.get("at") or {}, 0
        if not isinstance(ids, list) or not isinstance(at, dict):
            raise Bad(400, "ids 要是列表")
        ids = [i for i in ids if isinstance(i, str) and ID_RE.match(i)][:200]
        if ids:
            with lock:
                # at = {卡号: 收到的那次答案的时刻}：刚要确认时他撤回重选了，新答案不能跟着被标成已送达
                rows = db.execute("SELECT id, answer FROM cards WHERE status!='pending' AND acked=0 AND id IN (%s)" % ",".join("?" * len(ids)), ids).fetchall()
                hit = [r["id"] for r in rows if r["id"] not in at or (json.loads(r["answer"] or "{}")).get("at") == at[r["id"]]]
                for i in hit:
                    n += db.execute("UPDATE cards SET acked=1, acked_at=? WHERE id=?", (time.time(), i)).rowcount
                if n:
                    bump()
        return 200, {"ok": True, "n": n}

    def session_cards(self, sess):
        """本会话还有哪些待定卡、哪些答了还没送到会话、有没有监听在跑。
        会话说「在等你定」时其实已经答了，多半是监听死了或刚答完；钩子据此补送、提醒重挂。"""
        now = time.time()
        with st.read() as rdb:
            rows = rdb.execute("SELECT * FROM cards WHERE session=? AND (status='pending' OR (status='answered' AND acked=0))"
                               " ORDER BY seq", (sess,)).fetchall()
        listening = now - LISTENERS.get(sess, 0) < LIVE
        out = {"now": now, "listening": listening, "pending": [], "unacked": []}
        for r in rows:
            c = card_json(r)
            if c.get("kind") == "perm":  # 授权卡由权限钩子自己收，不归会话
                continue
            if r["status"] == "pending":
                out["pending"].append({"id": c["id"], "seq": c["seq"], "title": c.get("title", ""), "project": c["project"],
                                       "created": c["created"], "watched": listening or now - WAITERS.get(c["id"], 0) < LIVE})
            else:
                out["unacked"].append(c)
        return out

    def session_state(self):
        sess = self.q().get("session") or ""
        if not sess:
            raise Bad(400, "缺 session")
        return 200, self.session_cards(sess)

    def hook(self):
        """Claude Code 钩子一趟办完：用户说话了就停表（said），再给本会话的待定 / 未送达。
        以前是两三趟请求，每句话都要多等一秒左右。"""
        raw = self.body_json()
        sess = raw.get("session")
        if not isinstance(sess, str) or not sess:
            raise Bad(400, "缺 session")
        sess = sess[:80]
        n = self.mark_said(sess) if raw.get("said") is True else 0
        return 200, {**self.session_cards(sess), "heard": n}

    def undelivered(self):
        """本机补送巡检用：所有会话里答了还没送到的卡，只带巡检要的几个字段。
        切号 / app 重启会杀掉会话的后台 listen，答案就停在这里；巡检据此把答案敲进空闲的会话。"""
        now = time.time()
        with st.read() as rdb:
            rows = rdb.execute("SELECT * FROM cards WHERE status='answered' AND acked=0 AND session!=''"
                               " AND json_extract(spec, '$.kind') IS NOT 'perm' ORDER BY seq LIMIT 500").fetchall()
        cards, sessions = [], set()
        for r in rows:
            c = card_json(r)
            if c.get("kind") == "perm":  # 授权卡由权限钩子自己收
                continue
            a = c.get("answer") or {}
            cards.append({"id": c["id"], "seq": c["seq"], "title": c.get("title", ""), "project": c["project"],
                          "session": c["session"], "at": a.get("at") or c["updated"],
                          "choice": a.get("choice") or [], "said": bool(a.get("said")),
                          "app": c.get("app"), "chat": bool(a.get("chat")), "opened": bool(a.get("opened")),
                          # decide wait 还在等这张（多张一起等时，先答的那张会一直没 ack）
                          "watched": now - WAITERS.get(c["id"], 0) < LIVE})
            sessions.add(c["session"])
        return 200, {"now": now, "cards": cards, "listening": {x: now - LISTENERS.get(x, 0) < LIVE for x in sessions}}

    # ---------- 卡片 ----------
    def list_cards(self):
        """条件可叠加：ids / project / seq / status（done = 定过或撤了）/ unacked=1（还没送达）/ nosession=1（常驻程序推的）/
        before= / after=<时间戳>（按最近变动的时间截一段，往前翻页用）。
        ids 加 since=<上次回的 ver>&timeout=：这几张里有变动才回，别的卡再忙也不吵醒 decide wait。"""
        q, limit = self.q(), 50
        sql, args = "SELECT * FROM cards WHERE 1=1", []
        if q.get("ids"):
            ids = [i for i in q["ids"].split(",") if ID_RE.match(i)][:200]
            sql += " AND id IN (%s)" % ",".join("?" * len(ids))
            args += ids
            limit = len(ids) or 1
            if q.get("watch"):  # decide wait 在等这几张：会话停下时钩子据此判断「有人在听」
                now = time.time()
                for i in ids:
                    WAITERS[i] = now
            if q.get("since") and ids:
                self.hold_ids(ids, self.qnum(q, "since", 0, 0, 1 << 53), self.qnum(q, "timeout", 25, 1, 55, float))
        if q.get("project"):
            sql += " AND project=?"
            args.append(q["project"])
        if q.get("seq"):
            sql += " AND seq=?"
            args.append(self.qnum(q, "seq", 0, 0, 1 << 53))
        st_ = q.get("status") or "all"
        if st_ == "done":
            sql += " AND status!='pending'"
        elif st_ != "all":
            sql += " AND status=?"
            args.append(st_)
        if q.get("unacked") == "1":
            sql += " AND acked=0 AND status!='pending'"
        if q.get("nosession") == "1":
            sql += " AND session=''"
        if q.get("after"):
            sql += " AND updated>?"
            args.append(self.qnum(q, "after", 0, 0, 1e12, float))
        if q.get("before"):  # 一批一起定的时间一模一样：带上编号接着翻，才不会在两页之间漏掉几张
            t = self.qnum(q, "before", 0, 0, 1e12, float)
            sql += " AND (updated<? OR (updated=? AND seq<?))"
            args += [t, t, self.qnum(q, "before_seq", 0, 0, 1 << 53)]
        sql += " ORDER BY updated DESC, seq DESC LIMIT ?"
        args.append(self.qnum(q, "limit", limit, 1, 500))
        with st.read() as rdb:
            rows, v = rdb.execute(sql, args).fetchall(), ver_of(rdb)
        return 200, {"ver": v, "cards": [card_json(r) for r in rows]}

    def create_card(self):
        raw = self.body_json()
        slug = raw.get("project")
        if not isinstance(slug, str) or not SLUG_RE.match(slug):
            raise Bad(400, "project 只能是小写字母数字和连字符")
        cid = raw.get("id") or secrets.token_hex(4)
        if not isinstance(cid, str) or not ID_RE.match(cid):
            raise Bad(400, "id 只能是 4–16 位小写字母数字")
        spec = clean_spec(raw)
        pname = raw.get("project_name")
        pname = pname if isinstance(pname, str) and pname.strip() else None
        sess, source, batch = (s(raw.get(k), 80, k) for k in ("session", "source", "batch"))
        with lock:
            if db.execute("SELECT 1 FROM cards WHERE id=?", (cid,)).fetchone():
                raise Bad(409, "id 已存在")
            dup = None if raw.get("allow_dup") else find_dup(slug, sess, spec)  # 命令行会自带卡号（传图要用），带号也照样查重
            if dup:  # 同样一张还在板上没定：不另起，记一次「又推了」，答案照常回到原来那张
                old, now = json.loads(dup["spec"]), time.time()
                old["repeat"] = int(old.get("repeat") or 1) + 1
                old["repeat_at"] = now
                save_spec(dup["id"], old, now)
                return 200, {"id": dup["id"], "seq": dup["seq"], "dup": True, "repeat": old["repeat"],
                             "url": f"{PUBLIC_BASE}/p/{slug}#c-{dup['id']}"}
            seq = insert_card(cid, slug, spec, source, batch, sess, pname)
            bump()
        prewarm(spec)
        return 201, {"id": cid, "seq": seq, "url": f"{PUBLIC_BASE}/p/{slug}#c-{cid}"}

    @staticmethod
    def submit_key(raw):
        k = raw.get("key")
        if k in (None, ""):
            return ""
        if not isinstance(k, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", k):
            raise Bad(400, "提交号不对")  # 当成没带的话，「只撤这一次」会变成见谁撤谁
        return k

    def write_answer(self, r, raw, now):
        """把一张待定卡写成已定（调用方持锁，之后自己 bump）。返回 False = 没动：同一次提交的重发，或这次提交已经撤回了。"""
        spec, key, note = json.loads(r["spec"]), self.submit_key(raw), s(raw.get("note"), 4000, "note")
        if key and db.execute("SELECT 1 FROM keys WHERE key=? AND card=?", (key, r["id"])).fetchone():
            return False  # 撤回先到、这次提交后到：以撤回为准
        if r["status"] != "pending":
            # 网不好时网页会重发同一次提交：第一次其实已经记上、只是回执丢了，别回「已经定过」吓人
            if key and r["answer"] and json.loads(r["answer"]).get("key") == key:
                return False
            raise Bad(409, "这张卡已经定过或撤销了")
        choice = raw.get("choice") or []
        if isinstance(choice, str):
            choice = [choice]
        if not isinstance(choice, list) or not all(isinstance(c, str) for c in choice):
            raise Bad(400, "选项不对")
        valid = {o["id"] for o in spec["options"]}
        note_only = choice == ["note"] and "note" not in valid  # 不选选项、直接在板上写全部意见
        if note_only and not note.strip():
            raise Bad(400, "意见是空的")
        if not note_only and (not choice or any(c not in valid for c in choice)):
            raise Bad(400, "选项不对")
        if not spec.get("multi") and len(choice) != 1:
            raise Bad(400, "这张卡只能选一个")
        ans = {"choice": choice,
               "labels": ["写了意见"] if note_only else [o["label"] for o in spec["options"] if o["id"] in choice],
               "note": note, "at": now, "device": s(raw.get("device"), 80, "device")}
        if key:
            ans["key"] = key
        db.execute("UPDATE cards SET status='answered', answer=?, updated=?, rev=rev+1, acked=? WHERE id=?",
                   (json.dumps(ans, ensure_ascii=False), now, 1 if raw.get("ack") or r["source"] == SELF else 0, r["id"]))
        db.execute("UPDATE projects SET updated=? WHERE slug=?", (now, r["project"]))
        return True

    def answers(self):
        """一次定一批（同类卡一起定，12-22）：{items: [{id, choice, note, key}], device}。能定的都定，定不了的逐张说原因。"""
        raw = self.body_json()
        items = raw.get("items")
        if not isinstance(items, list) or not items or len(items) > 100:
            raise Bad(400, "items 要 1–100 条")
        ok, bad, sessions, wrote = [], [], set(), False
        with lock:
            now = time.time()
            for it in items:
                cid = it.get("id") if isinstance(it, dict) else None
                try:
                    if not isinstance(cid, str) or not ID_RE.match(cid):
                        raise Bad(400, "卡号不对")
                    r = get_card(cid)
                    wrote |= self.write_answer(r, {**it, "device": raw.get("device"), "ack": False}, now)
                    ok.append(cid)
                    if r["session"]:
                        sessions.add(r["session"])
                except Bad as e:
                    bad.append({"id": cid, "error": e.msg})
            if wrote:
                bump()
        return 200, {"ok": ok, "bad": bad, "listening": any(now - LISTENERS.get(x, 0) < 75 for x in sessions)}

    def card_action(self, cid, act):
        raw = self.body_json()
        with lock:
            r = get_card(cid)
            spec = json.loads(r["spec"])
            now = time.time()
            if act == "answer":
                if self.write_answer(r, raw, now):
                    bump()
            else:
                if act == "reopen":
                    # 带 key = 只撤那一次提交：它还没到的，记下来，晚到了也不算；已经被别的答案盖过的，不动
                    if spec.get("kind") == "perm":
                        raise Bad(409, "授权卡答完 Claude 就继续了，撤回不了")
                    key, was = self.submit_key(raw), (json.loads(r["answer"]) if r["answer"] else {}).get("key") or ""
                    for k in {key, "" if key else was} - {""}:
                        db.execute("INSERT OR IGNORE INTO keys(key,card,at) VALUES(?,?,?)", (k, cid, now))
                    if key and (r["status"] == "pending" or was != key):
                        return 200, card_json(r)
                    if r["status"] == "pending":
                        raise Bad(409, "这张卡本来就在待定")
                    db.execute("UPDATE cards SET status='pending', answer=NULL, updated=?, rev=rev+1, acked=0 WHERE id=?",
                               (now, cid))
                elif act == "redo":
                    # 已定历史里点「返修」：卡记成「返修 + 意见」，原答案留底，重新交给推卡的会话
                    if r["status"] == "pending":
                        raise Bad(409, "这张卡还在待定，直接在板上定")
                    if spec.get("kind") == "perm":
                        raise Bad(409, "授权卡答完 Claude 就继续了，返修不了")
                    note = s(raw.get("note"), 4000, "note").strip()
                    if not note:
                        raise Bad(400, "返修要写哪里要改")
                    old = json.loads(r["answer"]) if r["answer"] else {}
                    if old.get("key"):  # 原来那次的回执要是还没到网页，补交上来也不能把返修盖掉
                        db.execute("INSERT OR IGNORE INTO keys(key,card,at) VALUES(?,?,?)", (old["key"], cid, now))
                    # 只留上一次的答案，不套娃：连着返修两次，prev 是上一次返修
                    prev = {k: old[k] for k in ("choice", "labels", "note", "at") if k in old} or None
                    ans = {"choice": ["redo"], "labels": ["返修"], "note": note, "at": now,
                           "device": s(raw.get("device"), 80, "device"), "redo": True,
                           "prev": prev, "prev_status": r["status"]}
                    db.execute("UPDATE cards SET status='answered', answer=?, updated=?, rev=rev+1, acked=0 WHERE id=?",
                               (json.dumps(ans, ensure_ascii=False), now, cid))
                else:
                    if r["status"] != "pending":
                        raise Bad(409, "只能撤销待定的卡")
                    db.execute("UPDATE cards SET status='cancelled', updated=?, rev=rev+1, acked=1 WHERE id=?", (now, cid))
                ensure_project(r["project"], wake=act == "reopen")
                bump()
            out = card_json(get_card(cid))
        out["listening"] = bool(r["session"]) and time.time() - LISTENERS.get(r["session"], 0) < 75
        return 200, out

    def edit_spec(self, cid, change):
        """改一张卡的内容：change(spec) 就地改，抛 Bad 就不落库。"""
        with lock:
            spec = json.loads(get_card(cid)["spec"])
            change(spec)
            save_spec(cid, spec)
            return 200, card_json(get_card(cid))

    def set_pic(self, cid):
        """后台出图补进选项卡：{oid, pic:{src,thumb,w,h}}；出图失败传 {oid, failed:true} 去掉占位。"""
        raw = self.body_json()

        def change(spec):
            secs = (spec.get("plan") or {}).get("secs") or []
            if isinstance(raw.get("sec"), int) and 0 <= raw["sec"] < len(secs):
                x = secs[raw["sec"]]  # 方案小节的配图
            else:
                x = next((o for o in spec["options"] if o["id"] == raw.get("oid")), None)
            if not x:
                raise Bad(400, "没有这个选项")
            pic = clean_pic(raw.get("pic"))
            if not pic and not raw.get("failed"):
                raise Bad(400, "pic.src 必须是 /media/ 开头的路径")
            x.pop("gen", None)
            if pic:
                x["pic"] = pic
        return self.edit_spec(cid, change)

    def set_docs(self, cid):
        """已经上板的卡给选项补全文（decide replan 用）：{docs: {选项 id: doc}}。"""
        docs = self.body_json().get("docs")
        if not isinstance(docs, dict) or not docs:
            raise Bad(400, "docs 是空的")

        def change(spec):
            n = 0
            for o in spec.get("options") or []:
                d = clean_doc(docs.get(o["id"]))
                if d:
                    o["doc"] = d
                    n += 1
            if not n:
                raise Bad(400, "docs 里没有对得上的选项")
        return self.edit_spec(cid, change)

    def set_plan(self, cid):
        """已经上板的卡补一份 plan（decide replan 用）：{plan, src: 原图在 media 里的下标}。"""
        raw = self.body_json()
        plan = clean_plan(raw.get("plan"))
        if not plan:
            raise Bad(400, "plan 是空的")

        def change(spec):
            spec["plan"] = plan
            i = raw.get("src")
            if isinstance(i, int) and 0 <= i < len(spec["media"]):
                spec["media"][i]["role"] = "src"
        return self.edit_spec(cid, change)

    def set_links(self, cid):
        """已经上板的卡补 / 换链接（decide link 用）：{links: [{t, url}]}，空列表清掉。"""
        links = clean_links(self.body_json().get("links"))

        def change(spec):
            if links:
                spec["links"] = links
            else:
                spec.pop("links", None)
        return self.edit_spec(cid, change)

    # ---------- 手机工作台 ----------
    # ---------- 在对话里说 ----------
    def to_chat(self):
        """用户说「这些我在对话里说」：把指定卡片（或某会话全部待定）标成已定、选项为「在对话里说」。"""
        raw = self.body_json()
        ids = [i for i in (raw.get("ids") or []) if isinstance(i, str) and ID_RE.match(i)]
        sess = raw.get("session") if isinstance(raw.get("session"), str) else ""
        now = time.time()
        with lock:
            if ids:
                rows = db.execute("SELECT * FROM cards WHERE status='pending' AND id IN (%s)" % ",".join("?" * len(ids)), ids).fetchall()
            elif sess:
                rows = db.execute("SELECT * FROM cards WHERE status='pending' AND session=? ORDER BY seq", (sess,)).fetchall()
            else:
                raise Bad(400, "要给 ids 或 session")
            # 板上点的才计时提醒（wait）；Claude 在对话里清卡（ack）说明用户已经在对话里说了。
            # 卡片弹出后用户在那个会话里发过消息（prompt 钩子记的时间），也算已经说了，不计时
            said = []
            opened = (raw.get("can_open") is True and not any(self.hearing(r["session"]) for r in rows)
                      and any(json.loads(r["spec"]).get("app") for r in rows))
            for r in rows:
                ans = {"choice": ["chat"], "labels": ["在对话里说"], "note": "", "at": now,
                       "device": s(raw.get("device"), 80, "device"), "chat": True}
                # 切到推卡的会话只让一处动手：有 listen 在等就由它切（Mac 上也是，省得浏览器弹「要打开 Claude 吗」）；
                # 没人在等、板又开在 Mac 上（can_open），才让网页自己用深链接打开，整组都记 opened，巡检看到就不再切
                if opened:
                    ans["opened"] = True
                p = None if raw.get("ack") or not r["session"] else \
                    db.execute("SELECT at FROM prompts WHERE session=?", (r["session"],)).fetchone()
                if raw.get("ack"):
                    ans["heard"] = now
                elif p and p["at"] >= r["created"]:
                    ans.update({"heard": now, "said": p["at"]})
                    said.append(r["seq"])
                else:
                    ans["wait"] = True
                db.execute("UPDATE cards SET status='answered', answer=?, updated=?, rev=rev+1, acked=? WHERE id=?",
                           (json.dumps(ans, ensure_ascii=False), now, 1 if raw.get("ack") else 0, r["id"]))
            if rows:
                bump()
        sessions = {r["session"] for r in rows if r["session"]}
        return 200, {"ids": [r["id"] for r in rows], "seqs": [r["seq"] for r in rows], "said": said,
                     "open": opened, "hearing": any(self.hearing(x) for x in sessions),
                     "listening": any(now - LISTENERS.get(x, 0) < 75 for x in sessions)}

    @staticmethod
    def chat_mark(rows, act):
        """「在对话里说」的卡：heard = 用户在对话里说了（停表）；snooze = 再等 CHAT_WAIT 秒再提醒。调用方持锁。"""
        now, n = time.time(), 0
        for r in rows:
            a = json.loads(r["answer"]) if r["answer"] else {}
            if r["status"] != "answered" or not a.get("chat") or not a.get("wait") or a.get("heard"):
                continue
            if act == "snooze":
                a["remind_at"] = now + CHAT_WAIT
            else:
                a["heard"] = now
            db.execute("UPDATE cards SET answer=? WHERE id=?", (json.dumps(a, ensure_ascii=False), r["id"]))
            n += 1
        if n:
            bump()
        return n

    def mark_said(self, sess):
        """用户在这个会话里发了消息：记下时刻，这个会话「在对话里说」的卡全部停表。"""
        with lock:
            db.execute("INSERT OR REPLACE INTO prompts(session, at) VALUES(?,?)", (sess, time.time()))
            rows = db.execute("SELECT * FROM cards WHERE session=? AND status='answered' AND answer LIKE ?",
                              (sess, '%"wait": true%')).fetchall()
            n = self.chat_mark(rows, "heard")
            db.commit()
        return n

    def heard(self):
        sess = self.body_json().get("session")
        if not isinstance(sess, str) or not sess:
            raise Bad(400, "要给 session")
        return 200, {"heard": self.mark_said(sess)}

    def chat_wait(self):
        """板上提醒条的按钮：done = 我去说（停表），snooze = 再等 15 分钟。"""
        raw = self.body_json()
        ids = [i for i in (raw.get("ids") or []) if isinstance(i, str) and ID_RE.match(i)]
        act = raw.get("act")
        if not ids or act not in ("done", "snooze"):
            raise Bad(400, "要给 ids 和 act（done / snooze）")
        with lock:
            rows = db.execute("SELECT * FROM cards WHERE id IN (%s)" % ",".join("?" * len(ids)), ids).fetchall()
            n = self.chat_mark(rows, act)
        return 200, {"n": n, "wait": CHAT_WAIT}

    # ---------- 项目 / 上传 ----------
    def projects(self):
        with st.read() as rdb:
            return 200, {"projects": project_rows(rdb)}

    def upsert_project(self):
        raw = self.body_json()
        slug = raw.get("slug")
        if not isinstance(slug, str) or not SLUG_RE.match(slug):
            raise Bad(400, "slug 只能是小写字母数字和连字符")
        with lock:
            name = raw.get("name")
            ensure_project(slug, name.strip() if isinstance(name, str) and name.strip() else None)
            if isinstance(raw.get("color"), str) and re.match(r"^#[0-9a-fA-F]{6}$", raw["color"]):
                db.execute("UPDATE projects SET color=? WHERE slug=?", (raw["color"], slug))
            if "note" in raw:
                db.execute("UPDATE projects SET note=? WHERE slug=?", (s(raw["note"], 400, "note"), slug))
            if "archived" in raw:
                db.execute("UPDATE projects SET archived=? WHERE slug=?", (1 if raw["archived"] else 0, slug))
            bump()
        return self.projects()

    def upload(self, slug, cid, name):
        if not SLUG_RE.match(slug) or not ID_RE.match(cid) or not NAME_RE.match(name):
            raise Bad(400, "上传路径不合法")
        n = self.body_len()
        if n <= 0 or n > MAX_UPLOAD:
            raise Bad(413, "文件为空或太大")
        d = os.path.join(MEDIA_ROOT, slug, cid)
        os.makedirs(d, exist_ok=True)
        self.body_to(os.path.join(d, name), n)
        return 201, {"src": f"/media/{slug}/{cid}/{name}"}

    # ---------- 语音 / 搜索 ----------
    def voice(self):
        if not ASR_URL:
            raise Bad(404, "语音识别没开")
        n = self.body_len()
        if n <= 0:
            raise Bad(400, "录音是空的")
        if n > VOICE_MAX:
            raise Bad(413, "录音太长了，一次说一分钟以内")
        raw = self.rfile.read(n)
        if len(raw) < n:
            raise Bad(400, "上传中断")
        return 200, {"text": transcribe(raw, self.headers.get("Content-Type") or "audio/webm")}

    def search(self):
        q = self.q()
        text = (q.get("q") or "").strip()[:200]
        limit = self.qnum(q, "limit", 60, 1, 200)
        if not text:
            return 200, {"q": text, "ai": False, "cards": []}
        docs = search_docs()
        if q.get("ai") == "1":
            return 200, {"q": text, "ai": True, "cards": [dict(d["c"], hits=[]) for d in llm_rank(docs, text)[:limit]]}
        got = lexical(docs, text)
        return 200, {"q": text, "ai": False, "total": len(got),
                     "cards": [dict(d["c"], hits=h[:12]) for _, d, h in got[:limit]]}

    # ---------- 派活入口 ----------
    def intake_info(self):
        c = intake_conf()
        intake_refresh(c)
        with st.read() as rdb:
            rows = rdb.execute("SELECT * FROM intakes ORDER BY created DESC LIMIT 20").fetchall()
        return 200, {"enabled": bool(c), "via": ("gateway" if c.get("gateway") else "dir") if c else "",
                     "max_bytes": INTAKE_MAX, "max_files": INTAKE_FILES, "recent": [intake_json(r) for r in rows]}

    def intake_file(self):
        if not intake_conf():
            raise Bad(404, "派活入口没开")
        n = self.body_len()
        if n <= 0:
            raise Bad(400, "文件是空的")
        if n > INTAKE_MAX:
            raise Bad(413, f"单个文件不能超过 {INTAKE_MAX >> 20} MB")
        name = safe_name(unquote(self.headers.get("X-Filename") or ""))
        os.makedirs(INTAKE_UP, exist_ok=True)
        sweep_intake_up()
        fid = "u" + secrets.token_hex(8)
        fp = os.path.join(INTAKE_UP, fid)
        self.body_to(fp, n)
        with open(fp + ".json", "w", encoding="utf-8") as f:
            json.dump({"name": name, "size": n}, f, ensure_ascii=False)
        return 201, {"id": fid, "name": name, "size": n}

    def intake_submit(self):
        c = intake_conf()
        if not c:
            raise Bad(404, "派活入口没开")
        raw = self.body_json()
        key = str(raw.get("key") or "")
        iid = key if IK_RE.match(key) else secrets.token_hex(8)
        text, chat, note = (str(raw.get(k) or "").strip()[:n] for k, n in (("text", 20000), ("chat", 120), ("note", 2000)))
        if not isinstance(raw.get("files") or [], list):
            raise Bad(400, "files 要是列表")
        files = []
        for fid in (raw.get("files") or [])[:INTAKE_FILES]:
            if not isinstance(fid, str) or not FID_RE.match(fid):
                raise Bad(400, "附件编号不对")
            try:
                with open(os.path.join(INTAKE_UP, fid + ".json"), encoding="utf-8") as f:
                    meta = json.load(f)
            except (OSError, ValueError):
                meta = None
            files.append({"id": fid, "name": meta["name"], "size": meta["size"]} if meta else None)
        now = time.time()
        with lock:
            old = db.execute("SELECT * FROM intakes WHERE id=?", (iid,)).fetchone()
            if old and old["status"] != "failed":  # 同一次提交重发：原样返回，不重复交件
                return 200, intake_json(old)
            if None in files:
                raise Bad(400, "有附件已过期，请删掉重新添加")
            if not text and not files:
                raise Bad(400, "文字和附件至少给一样")
            db.execute("INSERT OR REPLACE INTO intakes(id,created,updated,status,text,chat,note,files) VALUES(?,?,?,?,?,?,?,?)",
                       (iid, now, now, "sending", text, chat, note, json.dumps(files, ensure_ascii=False)))
            db.commit()
            row = db.execute("SELECT * FROM intakes WHERE id=?", (iid,)).fetchone()
        threading.Thread(target=intake_run, args=(c, iid), daemon=True).start()
        return 200, intake_json(row)

    def intake_retry(self, iid):
        c = intake_conf()
        if not c:
            raise Bad(404, "派活入口没开")
        with lock:
            r = db.execute("SELECT * FROM intakes WHERE id=?", (iid,)).fetchone()
            if not r:
                raise Bad(404, "没有这一件")
            if r["status"] != "failed":
                return 200, intake_json(r)
            db.execute("UPDATE intakes SET status='sending', error='', updated=? WHERE id=?", (time.time(), iid))
            db.commit()
            row = db.execute("SELECT * FROM intakes WHERE id=?", (iid,)).fetchone()
        threading.Thread(target=intake_run, args=(c, iid), daemon=True).start()
        return 200, intake_json(row)

    ROUTES = {("GET", "state"): state, ("GET", "sync"): sync, ("GET", "poll"): poll, ("GET", "listen"): listen,
              ("GET", "session"): session_state, ("POST", "hook"): hook, ("GET", "undelivered"): undelivered,
              ("GET", "cards"): list_cards, ("POST", "cards"): create_card, ("POST", "answers"): answers,
              ("POST", "ack"): ack, ("POST", "chat"): to_chat, ("POST", "heard"): heard, ("POST", "chatwait"): chat_wait,
              ("GET", "projects"): projects, ("POST", "projects"): upsert_project,
              ("GET", "devices"): devices, ("POST", "logout"): logout, ("POST", "ticket"): ticket,
              ("POST", "voice"): voice, ("GET", "search"): search,
              ("GET", "intake"): intake_info, ("POST", "intake"): intake_submit, ("POST", "intake/file"): intake_file}


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128


PREWARM_ID, PREWARM_TOKEN = "prewarm", ""
load_devices()


if __name__ == "__main__":
    os.makedirs(MEDIA_ROOT, exist_ok=True)
    if PREWARM_BASE:
        PREWARM_TOKEN = add_device("入口预热", did=PREWARM_ID)
        threading.Thread(target=prewarm_worker, daemon=True).start()
    threading.Thread(target=janitor, daemon=True).start()
    threading.Thread(target=search_docs, daemon=True).start()  # 先把搜索目录建好，第一次搜不用等
    srv = Server((HOST, PORT), H)
    sys.stderr.write(f"decide 已启动 {PUBLIC_BASE}（监听 {HOST}:{PORT}，数据在 {HOME}，ver={VER[0]}）\n")
    if KEY_CREATED:
        sys.stderr.write(f"第一次启动，已生成密钥 {KEY_FILE}；同一台机器上的 bin/decide 会自动读它\n")
    if sys.stderr.isatty():
        t = secrets.token_urlsafe(24)
        TICKETS[tok_hash(t)] = time.time() + 600
        sys.stderr.write(f"浏览器打开（十分钟内、只能用一次的登录链接）：{PUBLIC_BASE}/?auth=1#t={t}\n")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
