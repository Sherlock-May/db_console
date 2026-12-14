"""Local terminal principals. Session tokens and confirmation challenges never enter SQLite."""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from sqlpolicy import Denied

sessions = {}
lock = threading.Lock()
failures = []
TTL = 900


def setup(db):
    for definition in (
        "users(name TEXT PRIMARY KEY, salt BLOB, verifier BLOB, role TEXT)",
        "instance_permissions(name TEXT, uid TEXT, PRIMARY KEY(name,uid))",
        "terminal_targets(uid TEXT PRIMARY KEY, ip TEXT, endpoint TEXT, uuid TEXT, route TEXT)",
        "db_credentials(name TEXT, uid TEXT, account TEXT, cipher BLOB, PRIMARY KEY(name,uid))",
        """sql_audit(id INTEGER PRIMARY KEY, created INTEGER, name TEXT, uid TEXT,
        target TEXT, account TEXT, dbname TEXT, statement TEXT, digest TEXT,
        state TEXT, elapsed INTEGER, affected INTEGER, detail TEXT)""",
    ):
        db.execute("CREATE TABLE IF NOT EXISTS " + definition)
    db.execute("CREATE INDEX IF NOT EXISTS audit_uid ON sql_audit(uid,id)")
    db.execute("UPDATE sql_audit SET state='结果未知' WHERE state='执行中'")
    db.execute("INSERT OR IGNORE INTO schema_migrations VALUES(2)")


def master():
    try:
        raw = base64.b64decode(os.getenv("CMDB_MASTER_KEY", ""), validate=True)
    except ValueError:
        return None
    return AESGCM(raw) if len(raw) == 32 else None


def credential(db, name, uid, target, request):
    account = request.get("account", "")
    password = request.get("password", "")
    key = master()
    if request.get("saved"):
        row = db.execute("SELECT account,cipher FROM db_credentials WHERE name=? AND uid=?", (name, uid)).fetchone()
        if not row or key is None:
            raise Denied("没有可用的加密凭据")
        account, blob = row
        aad = json.dumps([name, uid, target, account]).encode()
        try:
            password = key.decrypt(blob[:12], blob[12:], aad).decode()
        except InvalidTag:
            raise Denied("目标或主密钥已变化，请重新输入凭据") from None
    if not isinstance(account, str) or not 0 < len(account) <= 64 or not isinstance(password, str) or len(password) > 1024:
        raise Denied("请输入有效的数据库账号和密码")
    blob = None
    if request.get("save"):
        if key is None:
            raise Denied("未配置有效的 CMDB_MASTER_KEY，请使用仅本次会话")
        nonce = secrets.token_bytes(12)
        aad = json.dumps([name, uid, target, account]).encode()
        blob = nonce + key.encrypt(nonce, password.encode(), aad)
    return account, password, blob


def derive(password, salt):
    if not isinstance(password, str) or not 10 <= len(password) <= 256:
        raise Denied("平台密码需要 10 至 256 个字符")
    return hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1)


def create(db, request, first=False):
    name, role = request.get("name"), "admin" if first else request.get("role")
    if not isinstance(name, str) or not re.fullmatch(r"[\w.-]{1,64}", name) or role not in ("admin", "reader", "dba"):
        raise Denied("平台用户名或角色不合法")
    salt = secrets.token_bytes(16)
    verifier = derive(request.get("secret"), salt)
    db.execute("BEGIN IMMEDIATE")
    if first and db.execute("SELECT 1 FROM users").fetchone():
        raise Denied("管理员已初始化")
    if not db.execute("INSERT OR IGNORE INTO users VALUES(?,?,?,?)", (name, salt, verifier, role)).rowcount:
        raise Denied("用户名已存在")
    db.commit()


def login(db, request):
    with lock:
        now = time.monotonic()
        failures[:] = [x for x in failures if now-x < 60]
        if len(failures) >= 8:
            raise Denied("登录尝试过多，请稍后重试")
        failures.append(now)
        name = request.get("name")
        row = db.execute("SELECT salt,verifier FROM users WHERE name=?", (name,)).fetchone()
        if not row or not hmac.compare_digest(derive(request.get("secret"), row[0]), row[1]):
            raise Denied("平台账号或密码不正确")
        failures.pop()
        token = secrets.token_urlsafe(32)
        sessions[token] = (name, now)
        return token


def user(db, token, uid=None):
    with lock:
        name, last = sessions.get(token, (None, 0))
        if not name or time.monotonic()-last > TTL:
            raise Denied("请重新登录终端")
        sessions[token] = (name, time.monotonic())
    role = db.execute("SELECT role FROM users WHERE name=?", (name,)).fetchone()[0]
    if uid and role != "admin" and not db.execute(
            "SELECT 1 FROM instance_permissions WHERE name=? AND uid=?", (name, uid)).fetchone():
        raise Denied("未获此实例终端权限")
    return name, role
