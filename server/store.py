"""decide 的存储层：一个 SQLite 文件，一个写连接（排队），若干只读连接（并发）。

三条规矩：
1. 改数据走 `with st.lock:` + `st.db`，改完 `st.bump()`。中途抛错整段撤掉再放锁，半截改动不会被下一个人顺手提交。
   锁里只做数据库的事，不往网络上写一个字节——
   12-22 复现过：握着锁给一台收不动数据的设备发 800 KB，全站所有请求都停住，直到那台设备断开。
2. 读数据走 `with st.read() as db:`，拿到的是同一时刻的一致快照，不排队，也不挡写。
3. 每张卡、每个项目带 ver = 最后一次变动时的全局版本号，由触发器写（谁改、从哪改都漏不掉）。
   网页只取 ver 大于自己手里版本的那几行，不再每次变动都整份重拉。
"""
import queue
import sqlite3
import threading
from contextlib import contextmanager

SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS projects(
  slug TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '', archived INTEGER NOT NULL DEFAULT 0,
  created REAL NOT NULL, updated REAL NOT NULL);
CREATE TABLE IF NOT EXISTS cards(
  id TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL,
  created REAL NOT NULL, updated REAL NOT NULL, rev INTEGER NOT NULL,
  spec TEXT NOT NULL, answer TEXT, source TEXT NOT NULL DEFAULT '',
  batch TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS cards_status ON cards(status);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS intakes(
  id TEXT PRIMARY KEY, created REAL NOT NULL, updated REAL NOT NULL, status TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '', chat TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  files TEXT NOT NULL DEFAULT '[]', ref TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS prompts(session TEXT PRIMARY KEY, at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS devices(
  id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
  created REAL NOT NULL, seen REAL NOT NULL, ip TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS keys(key TEXT NOT NULL, card TEXT NOT NULL, at REAL NOT NULL, PRIMARY KEY(key, card));
"""

# 列只加不删、不改名：换回旧版程序也能照常读写这个库
COLUMNS = {
    "cards": (("seq", "INTEGER"), ("session", "TEXT NOT NULL DEFAULT ''"), ("acked", "INTEGER NOT NULL DEFAULT 0"),
              ("acked_at", "REAL"), ("ver", "INTEGER NOT NULL DEFAULT 0")),
    "projects": (("ver", "INTEGER NOT NULL DEFAULT 0"),),
}

INDEXES = """
CREATE INDEX IF NOT EXISTS cards_ver ON cards(ver);
CREATE INDEX IF NOT EXISTS cards_seq ON cards(seq);
CREATE INDEX IF NOT EXISTS cards_updated ON cards(updated);
CREATE INDEX IF NOT EXISTS cards_session ON cards(session, status, acked);
CREATE INDEX IF NOT EXISTS cards_tally ON cards(project, status, updated);
CREATE INDEX IF NOT EXISTS projects_ver ON projects(ver);
DROP INDEX IF EXISTS cards_project;
"""

# 触发器里写的是「下一个版本号」：改动和随后的 bump() 在同一把锁里，bump 完它正好等于当前版本。
# 内层 UPDATE 改了 ver，WHEN 条件不再成立，不会自己套自己。
_NEXT = "(SELECT CAST(v AS INTEGER) + 1 FROM meta WHERE k = 'ver')"
TRIGGERS = f"""
DROP TRIGGER IF EXISTS cards_ins; DROP TRIGGER IF EXISTS cards_upd; DROP TRIGGER IF EXISTS projects_upd; DROP TRIGGER IF EXISTS projects_ins;
CREATE TRIGGER cards_ins AFTER INSERT ON cards BEGIN
  UPDATE cards SET ver = {_NEXT} WHERE id = NEW.id;
  UPDATE projects SET ver = {_NEXT} WHERE slug = NEW.project;
END;
CREATE TRIGGER cards_upd AFTER UPDATE ON cards WHEN NEW.ver IS OLD.ver BEGIN
  UPDATE cards SET ver = {_NEXT} WHERE id = NEW.id;
  UPDATE projects SET ver = {_NEXT} WHERE slug IN (NEW.project, OLD.project);
END;
CREATE TRIGGER projects_ins AFTER INSERT ON projects BEGIN
  UPDATE projects SET ver = {_NEXT} WHERE slug = NEW.slug;
END;
CREATE TRIGGER projects_upd AFTER UPDATE ON projects WHEN NEW.ver IS OLD.ver BEGIN
  UPDATE projects SET ver = {_NEXT} WHERE slug = NEW.slug;
END;
"""


class Tx:
    """写锁 + 事务：正常出来就提交，抛错就在放锁之前整段撤掉。可以套着用，最外层说了算。"""

    def __init__(self, rlock, db):
        self._l, self._db, self._deep = rlock, db, 0

    def __enter__(self):
        self._l.acquire()
        self._deep += 1
        return self._db

    def __exit__(self, et, ev, tb):
        self._deep -= 1
        try:
            if not self._deep and self._db.in_transaction:
                try:
                    self._db.rollback() if et else self._db.commit()
                except sqlite3.Error:  # 磁盘满之类提交不下去：也撤干净再放锁
                    self._db.rollback()
                    raise
        finally:
            self._l.release()


class Store:
    def __init__(self, path, readers=8):
        self.path = path
        rl = threading.RLock()
        self.cond = threading.Condition(rl)
        self.db = sqlite3.connect(path, check_same_thread=False, timeout=15)
        self.db.row_factory = sqlite3.Row
        self.lock = Tx(rl, self.db)
        self._idle = queue.LifoQueue(maxsize=readers)
        self._migrate()
        self.ver = [int(self.db.execute("SELECT v FROM meta WHERE k='ver'").fetchone()[0])]

    def _migrate(self):
        db = self.db
        db.executescript(SCHEMA)
        for table, cols in COLUMNS.items():
            have = {r["name"] for r in db.execute(f"PRAGMA table_info({table})")}
            for col, ddl in cols:
                if col not in have:
                    db.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")
        db.execute("INSERT OR IGNORE INTO meta(k,v) VALUES('ver','0')")
        if db.execute("SELECT 1 FROM cards WHERE seq IS NULL LIMIT 1").fetchone():  # 只给没号的补号，已经叫出去的号不动
            r = db.execute("SELECT v FROM meta WHERE k='seq'").fetchone()
            n = max(int(r["v"]) if r else 0, db.execute("SELECT COALESCE(MAX(seq), 0) FROM cards").fetchone()[0])
            for r in db.execute("SELECT id FROM cards WHERE seq IS NULL ORDER BY created").fetchall():
                n += 1
                db.execute("UPDATE cards SET seq=? WHERE id=?", (n, r["id"]))
            db.execute("INSERT OR REPLACE INTO meta(k,v) VALUES('seq',?)", (str(n),))
        db.commit()
        db.executescript(INDEXES + TRIGGERS)
        db.commit()

    def bump(self):
        """改了会显示在板上的东西就调：版本号 +1、落盘、叫醒所有长轮询。调用方须持有 lock。"""
        n = self.ver[0] + 1
        self.db.execute("INSERT OR REPLACE INTO meta(k,v) VALUES('ver',?)", (str(n),))
        self.db.commit()
        self.ver[0] = n  # 真落了盘才算数：磁盘满提交失败时，内存里的号不能跑到库前面去
        self.cond.notify_all()

    def _open(self):
        c = sqlite3.connect(self.path, check_same_thread=False, timeout=15, isolation_level=None)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA query_only=1")
        return c

    @contextmanager
    def read(self):
        """一致快照。用完还回池子，池子满了就关掉。"""
        try:
            c = self._idle.get_nowait()
        except queue.Empty:
            c = self._open()
        try:
            c.execute("BEGIN")
            yield c
        except BaseException:
            c.close()
            raise
        c.execute("ROLLBACK")
        try:
            self._idle.put_nowait(c)
        except queue.Full:
            c.close()


def ver_of(db):
    """这个快照对应的版本号（和内存里的 ver 可能差一步，按快照的算才不会漏）。"""
    return int(db.execute("SELECT v FROM meta WHERE k='ver'").fetchone()[0])


_TALLY = """SELECT p.*,
  (SELECT COUNT(*) FROM cards c WHERE c.project = p.slug AND c.status = 'pending') AS pending,
  (SELECT COUNT(*) FROM cards c WHERE c.project = p.slug AND c.status = 'answered') AS answered,
  (SELECT MAX(updated) FROM cards c WHERE c.project = p.slug) AS last
  FROM projects p """


def project_rows(db, where="", args=()):
    """项目清单带待定 / 已定数。where 例：'WHERE p.ver > ?'。"""
    return [{"slug": p["slug"], "name": p["name"], "color": p["color"], "note": p["note"],
             "archived": bool(p["archived"]), "created": p["created"],
             "pending": p["pending"], "answered": p["answered"], "last": p["last"] or p["updated"]}
            for p in db.execute(_TALLY + where + " ORDER BY p.updated DESC", args)]
