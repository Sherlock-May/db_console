"""Local console accounts. Only the fixed dba account can administer users."""
import hmac
import os
import re
import secrets
import threading
import time
from http.cookies import SimpleCookie, CookieError
from pathlib import Path

from cryptography.exceptions import InvalidKey
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id

TTL = 1800
COOKIE = "cmdb_session"
sessions = {}
failures = {}
lock = threading.RLock()


class Error(Exception):
    def __init__(self, message, status=400):
        self.status = status
        super().__init__(message)


def setup(db, path):
    global code_file
    code_file = Path(path).with_name("dba-init-code")
    db.execute("""CREATE TABLE IF NOT EXISTS console_users(
        name TEXT PRIMARY KEY, password_hash TEXT NOT NULL, role TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, last_login INTEGER)""")
    if not initialized(db) and not code_file.exists():
        with os.fdopen(os.open(code_file, os.O_WRONLY | os.O_EXCL | os.O_CREAT, 0o600), "w") as f:
            print(secrets.token_urlsafe(24), file=f)


def initialized(db):
    return bool(db.execute("SELECT 1 FROM console_users WHERE name='dba'").fetchone())


def encode(password):
    if not isinstance(password, str) or not 12 <= len(password) <= 128 or not password.strip():
        raise Error("密码长度须为 12 至 128 个字符，不能全为空格。")
    return Argon2id(salt=secrets.token_bytes(16), length=32, iterations=3,
                    lanes=1, memory_cost=65536).derive_phc_encoded(password.encode())


def verify(password, encoded):
    if not isinstance(password, str) or len(password) > 128:
        return False
    try:
        Argon2id.verify_phc_encoded(password.encode(), encoded)
        return True
    except (InvalidKey, ValueError):
        return False


def session(cookie):
    try:
        item = SimpleCookie(cookie or "").get(COOKIE)
    except CookieError:
        return None
    with lock:
        now = time.monotonic()
        for key, user in list(sessions.items()):
            if user["until"] <= now:
                del sessions[key]
        return sessions.get(item.value) if item else None


def revoke(name):
    keys = [key for key, user in sessions.items() if user["name"] == name]
    for key in keys:
        del sessions[key]
    return keys


def login(db, data, ip):
    with lock:
        now = time.monotonic()
        attempts = failures[ip] = [t for t in failures.get(ip, []) if t > now-60]
        if len(attempts) >= 5:
            raise Error("尝试次数过多，请稍后再登录。", 429)
        attempts.append(now)
        name = data.get("name")
        password = data.get("password")
        if not isinstance(name, str):
            raise Error("请输入账号。")
        if not initialized(db):
            code = data.get("code")
            if name != "dba" or not isinstance(code, str) or not hmac.compare_digest(
                    code.strip().encode(), code_file.read_bytes().strip()):
                raise Error("请核对本机初始化码。", 403)
            db.execute("INSERT INTO console_users(name,password_hash,role) VALUES('dba',?,'dba')",
                       (encode(password),))
        row = db.execute("SELECT password_hash,role,enabled FROM console_users WHERE name=?", (name,)).fetchone()
        if not row or not row[2] or not verify(password, row[0]):
            raise Error("账号或密码错误，或账号已停用。", 401)
        db.execute("UPDATE console_users SET last_login=? WHERE name=?", (int(time.time()),name))
        db.commit()
        code_file.unlink(missing_ok=True)
        attempts.pop()
        key = secrets.token_urlsafe(32)
        sessions[key] = dict(name=name, role=row[1], until=now+TTL, key=key)
        return key


def users(db):
    rows = db.execute("SELECT name,role,enabled,last_login FROM console_users ORDER BY name!='dba',name")
    return [dict(name=n,role=r,enabled=bool(e),last_login=t) for n,r,e,t in rows]


def change(db, user, data):
    with lock:
        if sessions.get(user["key"]) is not user:
            raise Error("登录已过期", 401)
        action = data.get("action")
        name = data.get("name")
        if action == "password":
            name = user["name"]
            row = db.execute("SELECT password_hash FROM console_users WHERE name=?", (name,)).fetchone()
            if not verify(data.get("old"), row[0]):
                raise Error("当前密码错误。")
        elif user["name"] != "dba" or name == "dba":
            raise Error("无权执行此操作。", 403)
        if not isinstance(name,str) or not re.fullmatch("[a-z][a-z0-9_.-]{1,31}", name):
            raise Error("账号由 2 至 32 位小写字母、数字、点、横线或下划线组成，以字母开头。")
        if action == "create":
            role = data.get("role")
            if role not in ("reader", "operator"):
                raise Error("请选择权限。")
            if db.execute("SELECT 1 FROM console_users WHERE name=?", (name,)).fetchone():
                raise Error("账号已存在。")
            db.execute("INSERT INTO console_users(name,password_hash,role) VALUES(?,?,?)",
                       (name,encode(data.get("password")),role))
        elif action in ("reset","password"):
            db.execute("UPDATE console_users SET password_hash=? WHERE name=?", (encode(data.get("password")),name))
        elif action in ("enable","disable"):
            db.execute("UPDATE console_users SET enabled=? WHERE name=?", (action=="enable",name))
        elif action != "revoke":
            raise Error("无效操作。")
        db.commit()
        return revoke(name)
