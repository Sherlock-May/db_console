import hmac
import json
import os
import re
import shutil
import sqlite3
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

from deploy import BUNDLE, REPORT_URL, DeployError, bundle_version, check_upgrade, config, install_xtrabackup, ssh_action
import auth
import alerts
import backup
import inspect_hub
import slow
import assets
import terminal
import pymysql
from terminal import Denied


TOKEN = os.environ["CMDB_TOKEN"].encode()
if len(TOKEN) < 32:
    raise SystemExit("CMDB_TOKEN must have at least 32 characters")
DB = os.environ.get("CMDB_DB", "/data/cmdb.sqlite")
WEB = Path(__file__).resolve().parent.parent / "web"
PAGE = (WEB / "index.html").read_bytes()
MONITOR_JS = (WEB / "monitor.js").read_bytes()
MONITOR_CSS = (WEB / "monitor.css").read_bytes()
ENROLL_JS = (WEB / "enroll.js").read_bytes()
SLOW_JS = (WEB / "slow.js").read_bytes()
SLOW_CSS = (WEB / "slow.css").read_bytes()
UI_CSS = (WEB / "ui.css").read_bytes()
UI_JS = (WEB / "ui.js").read_bytes()
WORKSPACE = (WEB / "workspace.js").read_bytes()
LOGIN_HERO = (WEB / "login-hero.jpg").read_bytes()
RETENTION = 7 * 86400


def upgrade_agent(data):
    target = bundle_version()
    if not target or target != data.get("version"):
        raise DeployError("安装包已变化或没有版本信息，请刷新后重试。")
    host_id = data.get("id")
    now = int(time.time())
    with closing(sqlite3.connect(DB)) as db:
        row = db.execute("SELECT seen,payload FROM hosts WHERE id=?", (host_id,)).fetchone()
        if not row or now - row[0] >= 180:
            raise DeployError("主机不存在或已离线。")
        host = json.loads(row[1])
        if not host.get("ip") or host["ip"] != data.get("ip") or host["hostname"] != data.get("hostname"):
            raise DeployError("主机地址或名称有变化，请刷新后核对。")
        check_upgrade(host.get("agent_version"), target)
        if db.execute("SELECT 1 FROM backup_runs WHERE host=? AND status IN ('running','queued') AND started_at>?",
                      (host_id, now-14400)).fetchone() or db.execute(
                "SELECT 1 FROM slow_jobs WHERE host=? AND state IN ('running','queued') AND expires>?",
                (host_id, now)).fetchone():
            raise DeployError("主机有备份或诊断任务，请稍后再试。")
    result = ssh_action({"action": "install", "host": host["ip"], "user": "root", "auth_mode": "key"},
                        TOKEN.decode(), upgrade={"hostname": host["hostname"], "version": target})
    if result["state"] != "installed":
        raise DeployError("SSH 密钥登录失败，请检查 root 密钥或使用下方 SSH 安装表单。")
    return {"state": "waiting", "version": target, "since": now}


class Handler(BaseHTTPRequestHandler):
    def log_request(self, code="-", size="-"):
        if self.path in ("/api/slow/agent", "/api/backup/agent") and code == 200:
            return
        super().log_request(code, size)

    def local_host(self):
        return self.headers.get("Host", "").partition(":")[0] in ("127.0.0.1", "localhost")

    def reply(self, status, value, content_type="application/json; charset=utf-8"):
        body = value if isinstance(value, bytes) else json.dumps(value, allow_nan=False).encode()
        self.send_response(status)
        if getattr(self, "cookie", None):
            self.send_header("Set-Cookie", self.cookie)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def console_user(self):
        self.user = auth.session(self.headers.get("Cookie"))
        return self.user

    def account_action(self):
        try:
            self.connection.settimeout(8)
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4096:
                raise ValueError
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError
            with closing(sqlite3.connect(DB)) as db, db:
                if self.path == "/api/login":
                    key = auth.login(db, data, self.client_address[0])
                    self.cookie = f"{auth.COOKIE}={key}; HttpOnly; SameSite=Strict; Path=/"
                elif self.path == "/api/logout":
                    with auth.lock:
                        auth.sessions.pop(self.user["key"], None)
                    terminal.drop_sessions([self.user["key"]])
                    self.cookie = f"{auth.COOKIE}=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/"
                elif self.path == "/api/activity":
                    self.user["until"] = time.monotonic() + auth.TTL
                else:
                    if self.path == "/api/password":
                        data["action"] = "password"
                    terminal.drop_sessions(auth.change(db, self.user, data))
            return self.reply(200, {"ok": True})
        except auth.Error as error:
            return self.reply(error.status, {"error": str(error)})
        except (ValueError, TypeError, TimeoutError):
            return self.reply(400, {"error": "无效请求"})

    def do_GET(self):
        target = urlsplit(self.path)
        if target.path == "/health":
            return self.reply(200, {"ok": True})
        if self.server.server_port != 8080:
            return self.reply(404, {"error": "not found"})
        if not self.local_host():
            return self.reply(403, {"error": "invalid host"})
        user = self.console_user()
        if target.path == "/":
            if not user:
                with closing(sqlite3.connect(DB)) as db:
                    setup = not auth.initialized(db)
                html = (WEB / "login.html").read_bytes().replace(b"__SETUP__", b"true" if setup else b"false")
            else:
                html = PAGE.replace(b"__USER__", user["name"].encode()).replace(b"__ROLE__", user["role"].encode())
                if user["name"] != "dba":
                    html = re.sub(b"<!--dba-->.*?<!--/dba-->", b"", html, flags=re.S)
            return self.reply(200, html, "text/html; charset=utf-8")
        if target.path == "/login-hero.jpg":
            return self.reply(200, LOGIN_HERO, "image/jpeg")
        if not user:
            return self.reply(401, {"error": "请先登录"})
        if target.path in ("/api/users", "/api/settings", "/users.js") and user["name"] != "dba":
            return self.reply(403, {"error": "仅 dba 可访问"})
        if target.path == "/api/users":
            with closing(sqlite3.connect(DB)) as db:
                return self.reply(200, auth.users(db))
        if target.path in ("/account.js", "/users.js"):
            return self.reply(200, (WEB / target.path[1:]).read_bytes(), "text/javascript; charset=utf-8")
        if target.path in ("/terminal.js", "/terminal.css", "/backup.js"):
            mime = "text/css" if target.path.endswith("css") else "text/javascript"
            return self.reply(200, (WEB / target.path[1:]).read_bytes(), mime+"; charset=utf-8")
        if target.path == "/workspace.js":
            return self.reply(200, WORKSPACE, "text/javascript; charset=utf-8")
        if target.path == "/ui.css":
            return self.reply(200, UI_CSS, "text/css; charset=utf-8")
        if target.path == "/ui.js":
            return self.reply(200, UI_JS, "text/javascript; charset=utf-8")
        if target.path == "/monitor.js":
            return self.reply(200, MONITOR_JS, "text/javascript; charset=utf-8")
        if target.path == "/monitor.css":
            return self.reply(200, MONITOR_CSS, "text/css; charset=utf-8")
        if target.path == "/enroll.js":
            return self.reply(200, ENROLL_JS, "text/javascript; charset=utf-8")
        if target.path == "/slow.js":
            return self.reply(200, SLOW_JS, "text/javascript; charset=utf-8")
        if target.path == "/slow.css":
            return self.reply(200, SLOW_CSS, "text/css; charset=utf-8")
        if target.path == "/api/slow":
            return self.slow_action(query=parse_qs(target.query))
        if target.path == "/api/alerts":
            with closing(sqlite3.connect(DB)) as db:
                _, _, data = alerts.snapshot(db, int(time.time()))
            return self.reply(200, data)
        if target.path == "/api/settings":
            with closing(sqlite3.connect(DB)) as db:
                return self.reply(200, alerts.get_settings(db))
        if target.path == "/api/inspect/summary":
            with closing(sqlite3.connect(DB)) as db:
                return self.reply(200, inspect_hub.summary(db))
        if target.path == "/api/backup":
            with closing(sqlite3.connect(DB)) as db:
                return self.reply(200, backup.overview(db))
        if target.path == "/api/agent":
            return self.reply(200, {"report_url": REPORT_URL, "download": BUNDLE.is_file(), "version": bundle_version()})
        if target.path == "/downloads/mysql-cmdb-agent.tar.gz":
            if not BUNDLE.is_file():
                return self.reply(404, {"error": "安装包不可用"})
            with BUNDLE.open("rb") as bundle:
                self.send_response(200)
                self.send_header("Content-Type", "application/gzip")
                self.send_header("Content-Length", str(os.fstat(bundle.fileno()).st_size))
                self.send_header("Content-Disposition", 'attachment; filename="mysql-cmdb-agent.tar.gz"')
                self.end_headers()
                try:
                    shutil.copyfileobj(bundle, self.wfile, 65536)
                except (BrokenPipeError, ConnectionResetError):
                    pass
            return
        if target.path != "/api/hosts":
            return self.reply(404, {"error": "not found"})
        query = parse_qs(target.query)
        host = query.get("id", [None])[0]
        now = int(time.time())
        try:
            end = int(query.get("end", [now])[0])
            start = int(query.get("start", [end - 86400])[0])
            if not 0 < end - start <= 86400 or end > now + 60 or start < now - RETENTION - 60:
                raise ValueError
        except ValueError:
            return self.reply(400, {"error": "请选择最近 7 天内、不超过 24 小时的时间范围。"})
        with closing(sqlite3.connect(DB)) as db:
            if host:
                rows = db.execute(
                    "SELECT seen, payload FROM samples WHERE id=? AND seen BETWEEN ? AND ? ORDER BY seen",
                    (host, start - (180 if "start" in query else 0), end),
                ).fetchall()
            else:
                rows = db.execute("SELECT seen, payload FROM hosts ORDER BY seen DESC").fetchall()
            data = [dict(json.loads(payload), seen=seen) for seen, payload in rows] if host else assets.catalog(db, rows)
        self.reply(200, data)

    def do_POST(self):
        self.close_connection = True
        if self.server.server_port == 8080:
            if (not self.local_host() or self.headers.get("Origin") != "http://" + self.headers.get("Host", "")
                    or self.headers.get_content_type() != "application/json"):
                return self.reply(403, {"error": "请从本机控制台操作。"})
            user = self.console_user()
            if self.path == "/api/login":
                return self.account_action()
            if not user:
                return self.reply(401, {"error": "请先登录"})
            if self.path in ("/api/logout", "/api/activity", "/api/password"):
                return self.account_action()
            if user["name"] != "dba" and (user["role"] == "reader" or self.path.startswith(
                    ("/api/users", "/api/agent/", "/api/settings", "/api/host/delete"))):
                return self.reply(403, {"error": "当前账号无权执行此操作。"})
            if self.path == "/api/users":
                return self.account_action()
        if self.server.server_port == 8080 and self.path == "/api/terminal":
            return self.terminal_action()
        if self.server.server_port == 8080 and self.path == "/api/slow":
            return self.slow_action()
        if self.server.server_port == 8081 and self.path == "/api/slow/agent":
            return self.slow_action(reporter=True)
        if self.server.server_port == 8081 and self.path == "/api/backup/agent":
            return self.backup_agent_action()
        if self.server.server_port == 8080 and self.path in (
                "/api/agent/ssh", "/api/agent/upgrade", "/api/agent/config", "/api/metadata", "/api/host/delete",
                "/api/settings", "/api/settings/test-dingtalk", "/api/inspect/run",
                "/api/backup/policy", "/api/backup/run", "/api/backup/install-xtrabackup"):
            return self.agent_action()
        if self.server.server_port != 8081 or self.path != "/api/report":
            return self.reply(404, {"error": "not found"})
        bearer = self.headers.get("Authorization", "").encode()
        if not hmac.compare_digest(bearer, b"Bearer " + TOKEN):
            return self.reply(401, {"error": "invalid token"})
        self.connection.settimeout(10)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 262144:
                return self.reply(413, {"error": "invalid body size"})
            report = json.loads(self.rfile.read(length))
            if not isinstance(report, dict) or not re.fullmatch(r"[a-f0-9]{32}", report.get("id", "")):
                raise ValueError
            if not isinstance(report.get("hostname"), str) or not isinstance(report.get("instances"), list):
                raise ValueError
            payload = json.dumps(report, allow_nan=False)
        except (ValueError, TypeError, TimeoutError):
            return self.reply(400, {"error": "invalid report"})
        seen = int(time.time())
        alert_cfg, alert_events = None, []
        with closing(sqlite3.connect(DB)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            prev = db.execute("SELECT payload FROM hosts WHERE id=?", (report["id"],)).fetchone()
            try:
                assets.register(db, report, seen)
            except assets.AssetError:
                db.rollback()
                return self.reply(400, {"error": "invalid instance"})
            payload = json.dumps(report, allow_nan=False)
            db.execute("REPLACE INTO hosts VALUES (?, ?, ?)", (report["id"], seen, payload))
            db.execute("REPLACE INTO samples VALUES (?, ?, ?)", (report["id"], seen, payload))
            alert_cfg, alert_events = alerts.evaluate_report(db, report, prev[0] if prev else None, seen)
            keep = int(alert_cfg.get("retention_days", 7)) * 86400
            db.execute("DELETE FROM samples WHERE seen < ?", (seen - keep,))
        if alert_cfg:
            alerts.notify(alert_cfg, alert_events)
        self.reply(200, {"ok": True})

    def slow_action(self, query=None, reporter=False):
        if reporter:
            if not hmac.compare_digest(self.headers.get("Authorization", "").encode(), b"Bearer " + TOKEN):
                return self.reply(401, {"error": "invalid token"})
        elif not self.local_host() or (query is None and (
                self.headers.get("Origin") != "http://" + self.headers.get("Host", "")
                or self.headers.get_content_type() != "application/json")):
            return self.reply(403, {"error": "请从本机 CMDB 页面操作。"})
        try:
            request = None
            if query is None:
                self.connection.settimeout(10)
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= (5 * 1024 * 1024 if reporter else 4096):
                    raise ValueError
                request = json.loads(self.rfile.read(length))
                if not isinstance(request, dict):
                    raise ValueError
            def audit(job, action):
                self.log_message("slow-log %s job=%s host=%s", action, job["id"], job["host"])
            result = slow.handle(lambda: sqlite3.connect(DB), query, request, reporter, audit)
        except slow.SlowError as error:
            return self.reply(422, {"error": str(error)})
        except (ValueError, TypeError, TimeoutError, sqlite3.InterfaceError, sqlite3.ProgrammingError):
            return self.reply(400, {"error": "慢日志请求参数不正确。"})
        self.reply(200, result)

    def terminal_action(self):
        if (not self.local_host() or self.headers.get("Origin") != "http://" + self.headers.get("Host", "")
                or self.headers.get_content_type() != "application/json"):
            return self.reply(403, {"error": "仅允许本机控制台访问"})
        self.connection.settimeout(10)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 262144:
                raise Denied("请求大小无效")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise Denied("请求格式无效")
            token = self.headers.get("Authorization", "").removeprefix("Bearer ")
            with closing(sqlite3.connect(DB)) as db, db:
                result = terminal.handle(db, body, token, self.user["name"], self.user["key"])
        except Denied as error:
            return self.reply(422, {"error": str(error)})
        except pymysql.MySQLError as error:
            code = error.args[0] if error.args and isinstance(error.args[0], int) else 0
            note = {1045:"数据库认证失败",1044:"无库访问权限",1142:"操作权限不足",1064:"SQL 语法错误",
                    1146:"表不存在",1062:"唯一键冲突",3024:"查询超时",1205:"锁等待超时",1213:"死锁"}.get(code,
                    "操作失败或连接中断，变更请核对实际结果后再试")
            return self.reply(422, {"error": f"MySQL {code} · {note}"})
        except (OSError, EOFError, RuntimeError, AttributeError):
            return self.reply(422, {"error": "连接或证书异常，请重新连接。写入结果需核实"})
        except (TypeError, ValueError, KeyError, sqlite3.Error):
            return self.reply(400, {"error": "参数或终端存储异常"})
        self.reply(200, result)

    def agent_action(self):
        if (not self.local_host() or self.headers.get("Origin") != "http://" + self.headers.get("Host", "")
                or self.headers.get_content_type() != "application/json"):
            return self.reply(403, {"error": "请从本机 CMDB 页面操作。"})
        self.connection.settimeout(10)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= (32768 if self.path == "/api/metadata" else 4096):
                raise ValueError
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise ValueError
            if self.path == "/api/metadata":
                with closing(sqlite3.connect(DB)) as db, db:
                    result = assets.update(db, data)
            elif self.path == "/api/host/delete":
                with closing(sqlite3.connect(DB)) as db, db:
                    result = assets.remove_host(db, data.get("id"))
            elif self.path == "/api/settings":
                with closing(sqlite3.connect(DB)) as db, db:
                    db.execute("BEGIN IMMEDIATE")
                    result = alerts.save_settings(db, data)
            elif self.path == "/api/settings/test-dingtalk":
                with closing(sqlite3.connect(DB)) as db:
                    result = alerts.test_dingtalk(db, data)
            elif self.path == "/api/inspect/run":
                result = inspect_hub.start_batch(DB)
            elif self.path == "/api/backup/policy":
                with closing(sqlite3.connect(DB)) as db, db:
                    db.execute("BEGIN IMMEDIATE")
                    result = backup.save_policy(db, data)
            elif self.path == "/api/backup/run":
                with closing(sqlite3.connect(DB)) as db, db:
                    db.execute("BEGIN IMMEDIATE")
                    result = backup.trigger_manual(db, data)
            elif self.path == "/api/backup/install-xtrabackup":
                with closing(sqlite3.connect(DB)) as db:
                    host_obj, _, pkg, _ = backup.prepare_xtrabackup_install(db, data)
                ssh_req = {
                    "host": host_obj["ip"],
                    "port": int(data.get("port") or 22),
                    "user": str(data.get("user") or "root").strip() or "root",
                    "password": str(data.get("password") or ""),
                }
                result = install_xtrabackup(ssh_req, pkg["path"], pkg["series"], expected_hostname=host_obj.get("hostname"))
                if result.get("state") == "installed":
                    with closing(sqlite3.connect(DB)) as db, db:
                        db.execute("BEGIN IMMEDIATE")
                        backup.record_xtrabackup_version(db, host_obj["id"], result.get("version") or pkg["version"])
            elif self.path == "/api/agent/config":
                result = {"config": config(data.get("report_url", REPORT_URL), TOKEN.decode())}
            elif self.path == "/api/agent/upgrade":
                result = upgrade_agent(data)
            else:
                result = ssh_action(data, TOKEN.decode())
        except (DeployError, assets.AssetError, alerts.AlertError, backup.BackupError) as error:
            return self.reply(422, {"error": str(error)})
        except (ValueError, TypeError, TimeoutError):
            return self.reply(400, {"error": "请求参数不正确。"})
        self.reply(200, result)

    def backup_agent_action(self):
        if not hmac.compare_digest(self.headers.get("Authorization", "").encode(), b"Bearer " + TOKEN):
            return self.reply(401, {"error": "invalid token"})
        self.connection.settimeout(10)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 65536:
                raise ValueError
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError
            with closing(sqlite3.connect(DB)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                result = backup.agent_handle(db, body)
        except backup.BackupError as error:
            return self.reply(422, {"error": str(error)})
        except (ValueError, TypeError, TimeoutError):
            return self.reply(400, {"error": "invalid backup payload"})
        self.reply(200, result)


if __name__ == "__main__":
    with closing(sqlite3.connect(DB)) as db, db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE IF NOT EXISTS hosts (id TEXT PRIMARY KEY, seen INTEGER, payload TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS samples (id TEXT, seen INTEGER, payload TEXT, PRIMARY KEY (id, seen))")
        db.execute("CREATE INDEX IF NOT EXISTS samples_seen ON samples(seen)")
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").fetchone():
            with closing(sqlite3.connect(DB + ".before-v2")) as snapshot:
                db.backup(snapshot)
        db.execute("BEGIN IMMEDIATE")
        auth.setup(db, DB)
        assets.setup(db)
        slow.setup(db)
        terminal.setup(db)
        alerts.setup(db)
        backup.setup(db)
    Thread(target=terminal.cleanup, daemon=True).start()
    Thread(target=alerts.offline_loop, args=(DB,), daemon=True).start()
    with ThreadingHTTPServer(("", 8080), Handler) as ui, ThreadingHTTPServer(("", 8081), Handler) as ingest:
        Thread(target=ingest.serve_forever, daemon=True).start()
        ui.serve_forever()
