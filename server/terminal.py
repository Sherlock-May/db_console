"""Lightweight MySQL CLI session over HTTP. credentials stay in memory for 30m idle."""
import hashlib
import ipaddress
import json
import os
import re
import secrets
import ssl
import threading
import time

import pymysql


class Denied(ValueError):
    pass


def fingerprint(sql):
    return hashlib.sha256(sql.encode()).hexdigest()


def setup(db):
    db.execute("""CREATE TABLE IF NOT EXISTS sql_audit(
        id INTEGER PRIMARY KEY, created INTEGER, name TEXT, uid TEXT,
        target TEXT, account TEXT, dbname TEXT, statement TEXT, digest TEXT,
        state TEXT, elapsed INTEGER, affected INTEGER, detail TEXT)""")
    db.execute("CREATE INDEX IF NOT EXISTS audit_uid ON sql_audit(uid,id)")
    db.execute("UPDATE sql_audit SET state='结果未知' WHERE state='执行中'")
    db.execute("INSERT OR IGNORE INTO schema_migrations VALUES(2)")

links = {}
guard = threading.Lock()
TTL = 1800
TIMEOUT = 30
LIMIT = 1000


def drop_sessions(keys):
    with guard:
        dead = [links.pop(k) for k, v in list(links.items()) if v.session in keys]
    for link in dead:
        link.abort()


def drop_uids(uids):
    if not uids:
        return
    uid_set = set(uids)
    with guard:
        dead = [links.pop(k) for k, v in list(links.items()) if v.uid in uid_set]
    for link in dead:
        link.abort()


def target_info(db, uid):
    row = db.execute("""SELECT i.endpoint,i.uuid,h.payload,h.seen,m.payload FROM instances i
        JOIN hosts h ON i.host=h.id LEFT JOIN instance_metadata m ON i.uid=m.uid
        WHERE i.uid=? AND i.active=1""", (uid,)).fetchone()
    if not row:
        raise Denied("该实例已不在台账中")
    ep, uuid, payload, seen, meta = row
    host = json.loads(payload)
    ip = json.loads(meta or "{}").get("address") or host.get("ip") or ""
    return ip, ep, uuid, seen


def open_mysql(ip, port, account, password):
    kwargs = dict(host=ip, port=port, user=account, password=password, charset="utf8mb4",
                  autocommit=True, connect_timeout=5, read_timeout=TIMEOUT, write_timeout=5, local_infile=False)
    if os.getenv("CMDB_MYSQL_CA"):
        kwargs["ssl"] = ssl.create_default_context(cafile=os.environ["CMDB_MYSQL_CA"])
    conn = pymysql.connect(**kwargs)
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT CONNECTION_ID(), VERSION(), DATABASE()")
            cid, ver, dbname = cur.fetchone()
        return conn, cid, ver or "", dbname or ""
    except Exception:
        conn.close()
        raise


class Link:
    def __init__(self, uid, host, port, account, conn, dbname):
        self.uid, self.host, self.port, self.account = uid, host, port, account
        self.owner, self.session = "local", ""
        self.conn = conn
        self.dbname = dbname
        self.busy = threading.Lock()
        self.updated = time.monotonic()

    @property
    def target(self):
        return f"{self.host}:{self.port}"

    def abort(self):
        sock = getattr(self.conn, "_sock", None)
        if sock:
            try:
                sock.shutdown(2)
            except OSError:
                pass
            if getattr(self.conn, "_result", None):
                self.conn._result.unbuffered_active = False
            self.conn._force_close()


def cleanup():
    while True:
        time.sleep(30)
        now = time.monotonic()
        with guard:
            for key, link in list(links.items()):
                if now - link.updated > TTL:
                    links.pop(key).abort()


def cell(value):
    if value is None:
        return None
    if isinstance(value, bytes):
        try:
            return value.decode("utf-8")
        except UnicodeDecodeError:
            return "0x" + value[:32768].hex()
    return str(value)[:65536]


def run_query(link, sql):
    cur = link.conn.cursor(pymysql.cursors.SSCursor)
    cur.execute(sql)
    if not cur.description:
        affected = max(0, cur.rowcount)
        cur.close()
        return {"columns": [], "rows": [], "affected": affected, "truncated": False, "closed": not link.conn.open}
    columns = [item[0] for item in cur.description]
    rows, used, truncated = [], 0, False
    for raw in cur:
        if len(rows) == LIMIT:
            truncated = True
            break
        row = [cell(v) for v in raw]
        used += sum(len(v.encode()) for v in row if v is not None)
        if used > 4 * 1024 * 1024:
            truncated = True
            break
        rows.append(row)
    if truncated:
        cur._result.unbuffered_active = False
        link.abort()
        cur._result = None
    else:
        cur.close()
    return {"columns": columns, "rows": rows, "affected": len(rows), "truncated": truncated, "closed": not link.conn.open}


def audit_log(db, link, kind, digest, state, elapsed, affected, detail=""):
    db.execute("""INSERT INTO sql_audit(created,name,uid,target,account,dbname,statement,digest,state,elapsed,affected,detail)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
               (int(time.time()), link.owner, link.uid, link.target, link.account, link.dbname,
                kind, digest, state, elapsed, affected, detail[:240]))
    db.commit()


def execute(db, link, raw_sql):
    if not isinstance(raw_sql, str) or not raw_sql.strip():
        return {"columns": [], "rows": [], "affected": 0, "elapsed": 0, "database": link.dbname}
    text = raw_sql.strip()
    vertical = False
    if text.endswith("\\G"):
        vertical = True
        text = text[:-2].rstrip()
    elif text.endswith("\\g"):
        text = text[:-2].rstrip()
    text = text.rstrip(";").strip()
    if not text:
        return {"columns": [], "rows": [], "affected": 0, "elapsed": 0, "database": link.dbname}
    kind = text.split(None, 1)[0].upper()[:24]
    digest = fingerprint(text)
    start = time.monotonic()
    try:
        m = re.fullmatch(r"(?is)USE\s+(?:([\w$-]+)|`((?:[^`]|``)+)`)", text)
        if m:
            db_name = m.group(1) or m.group(2).replace("``", "`")
            link.conn.select_db(db_name)
            link.dbname = db_name
            elapsed = round((time.monotonic() - start) * 1000)
            audit_log(db, link, "USE", digest, "成功", elapsed, 0)
            return {"database": db_name, "message": "Database changed", "columns": [], "rows": [], "affected": 0, "elapsed": elapsed}
        res = run_query(link, text)
        res["vertical"] = vertical
        res["database"] = link.dbname
        res["elapsed"] = round((time.monotonic() - start) * 1000)
        state = "已截断" if res.get("truncated") else "成功"
        audit_log(db, link, kind, digest, state, res["elapsed"], res["affected"])
        return res
    except pymysql.MySQLError as err:
        elapsed = round((time.monotonic() - start) * 1000)
        code = err.args[0] if err.args and isinstance(err.args[0], int) else 0
        msg = err.args[1] if len(err.args) > 1 else str(err)
        cli_err = f"ERROR {code}: {msg}" if code else f"ERROR: {msg}"
        audit_log(db, link, kind, digest, "失败", elapsed, 0, cli_err)
        return {"error": cli_err, "elapsed": elapsed, "database": link.dbname, "closed": not link.conn.open}


def handle(db, req, token="", owner="local", session=""):
    action, uid = req.get("action"), req.get("uid")
    if not isinstance(uid, str) or not re.fullmatch("[a-f0-9]{32}", uid):
        raise Denied("无效实例")
    if action == "status":
        ip, ep, _, _ = target_info(db, uid)
        return {"ip": ip, "port": ep if ep.isdigit() else "", "ttl": TTL}
    if action == "history":
        rows = db.execute("""SELECT created,name,target,account,dbname,statement,substr(digest,1,12),
            state,elapsed,affected,detail FROM sql_audit WHERE uid=? ORDER BY id DESC LIMIT 200""", (uid,)).fetchall()
        return {"records": rows}
    if action == "connect":
        default_ip, default_ep, _, _ = target_info(db, uid)
        host = str(req.get("host") or default_ip).strip()
        port_raw = str(req.get("port") or default_ep).strip()
        account = req.get("account", "")
        password = req.get("password", "")
        try:
            ip = ipaddress.ip_address(host)
        except ValueError:
            raise Denied("请输入有效的数据库 IP 地址") from None
        if not any(ip in ipaddress.ip_network(c) for c in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "fc00::/7")):
            raise Denied("仅允许连接内网或本机数据库 IP")
        if not port_raw.isdigit() or not 1 <= int(port_raw) <= 65535:
            raise Denied("请输入有效的数据库端口")
        if not isinstance(account, str) or not 0 < len(account) <= 64 or not isinstance(password, str) or len(password) > 1024:
            raise Denied("请输入有效的数据库账号和密码")
        with guard:
            if len(links) >= 32:
                raise Denied("终端连接数已达上限，请先断开不用的会话")
        conn, cid, ver, dbname = open_mysql(str(ip), int(port_raw), account, password)
        key = secrets.token_urlsafe(24)
        with guard:
            links[key] = Link(uid, str(ip), int(port_raw), account, conn, dbname)
            links[key].owner, links[key].session = owner, session
        return {"link": key, "account": account, "host": str(ip), "port": int(port_raw),
                "connection_id": cid, "version": ver, "database": dbname, "ttl": TTL}
    key = req.get("link")
    with guard:
        link = links.get(key)
        if not link or link.uid != uid or link.session != session:
            raise Denied("会话已断开或过期，请重新输入账号密码连接")
        if action == "disconnect" or time.monotonic() - link.updated > TTL:
            links.pop(key).abort()
            if action != "disconnect":
                raise Denied("连接已超过 30 分钟无操作，已自动断开")
            return {}
    if not link.busy.acquire(False):
        raise Denied("上一条命令仍在执行中")
    try:
        link.updated = time.monotonic()
        timer = threading.Timer(TIMEOUT, link.abort)
        timer.daemon = True
        timer.start()
        try:
            if action == "execute":
                return execute(db, link, req.get("sql", ""))
            raise Denied("未知操作")
        finally:
            timer.cancel()
    finally:
        link.busy.release()
        if not link.conn.open:
            with guard:
                links.pop(key, None)
