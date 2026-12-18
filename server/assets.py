"""Stable local identities and operator-owned metadata, separate from agent reports."""
import ipaddress
import json
import re
import secrets
import sqlite3
import time


class AssetError(ValueError):
    pass


def setup(db):
    db.execute("""CREATE TABLE IF NOT EXISTS instances(
        uid TEXT PRIMARY KEY, host TEXT NOT NULL, endpoint TEXT NOT NULL,
        uuid TEXT NOT NULL, active INTEGER NOT NULL, seen INTEGER NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS instance_host ON instances(host,active)")
    db.execute("""CREATE TABLE IF NOT EXISTS instance_metadata(
        uid TEXT PRIMARY KEY, payload TEXT NOT NULL, updated INTEGER NOT NULL)""")
    db.execute("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY)")
    if not db.execute("SELECT 1 FROM schema_migrations WHERE version=1").fetchone():
        for seen, payload in db.execute("SELECT seen,payload FROM hosts").fetchall():
            report = json.loads(payload)
            register(db, report, seen)
            db.execute("UPDATE hosts SET payload=? WHERE id=?", (json.dumps(report), report["id"]))
        db.execute("INSERT INTO schema_migrations VALUES(1)")


def endpoint(item):
    return str(item.get("endpoint") or item.get("port") or (item.get("ports") or item.get("sockets") or [""])[0])


def register(db, report, seen):
    host = report["id"]
    items = report["instances"]
    if any(not isinstance(i, dict) or not isinstance(i.get("ports", []), list)
           or not isinstance(i.get("sockets", []), list)
           or not isinstance(i.get("endpoint", ""), str) for i in items):
        raise AssetError("实例格式错误")
    old = db.execute("SELECT uid,endpoint,uuid,active FROM instances WHERE host=?", (host,)).fetchall()
    db.execute("UPDATE instances SET active=0 WHERE host=?", (host,))
    endpoints = [endpoint(i) for i in items]
    uuids = [str(i.get("server_uuid") or "").lower() for i in items]
    used = set()
    for item, ep, uuid in zip(items, endpoints, uuids):
        item.pop("meta", None)
        item.pop("identity_error", None)
        candidates = [r for r in old if uuid and r[2] == uuid]
        if not candidates:
            candidates = [r for r in old if r[1] == ep and r[3] and (not uuid or not r[2])]
        if not ep or endpoints.count(ep) > 1 or (uuid and uuids.count(uuid) > 1) or len(candidates) > 1:
            item["identity_error"] = "实例标识冲突，请核对 UUID 与监听端点"
            item.pop("uid", None)
            continue
        if candidates and candidates[0][0] not in used and not (
                not uuid and candidates[0][2] and candidates[0][2] in uuids):
            uid, _, prior, _ = candidates[0]
            uuid = uuid or prior
        else:
            uid = secrets.token_hex(16)
        used.add(uid)
        item["uid"] = uid
        db.execute("INSERT OR REPLACE INTO instances VALUES(?,?,?,?,1,?)", (uid, host, ep, uuid, seen))


def catalog(db, rows):
    metadata = {uid: json.loads(payload) for uid, payload in db.execute("SELECT uid,payload FROM instance_metadata")}
    hosts = []
    for seen, payload in rows:
        host = dict(json.loads(payload), seen=seen)
        for i in host["instances"]:
            i["meta"] = metadata.get(i.get("uid"), {})
        hosts.append(host)
    return hosts


FIELDS = {"alias": 80, "environment": 24, "business": 80, "system": 80, "owner": 80,
          "address": 64, "tags": 160, "notes": 1000}


def update(db, request):
    ids, patch = request.get("ids"), request.get("metadata")
    if not isinstance(ids, list) or not 1 <= len(ids) <= 500 or not isinstance(patch, dict) or not patch:
        raise AssetError("请选择实例和需要更新的字段")
    for k, v in patch.items():
        if k not in FIELDS or not isinstance(v, str) or len(v) > FIELDS[k]:
            raise AssetError("字段名称或长度不正确")
        if k == "address" and v:
            try:
                ipaddress.ip_address(v)
            except ValueError:
                raise AssetError("请输入有效的连接 IP") from None
    db.execute("BEGIN IMMEDIATE")
    for uid in ids:
        if not isinstance(uid, str) or not db.execute(
                "SELECT 1 FROM instances WHERE uid=? AND active=1", (uid,)).fetchone():
            raise AssetError("实例标识已变化，请刷新后重新选择")
        row = db.execute("SELECT payload FROM instance_metadata WHERE uid=?", (uid,)).fetchone()
        value = json.loads(row[0]) if row else {}
        value.update(patch)
        db.execute("INSERT OR REPLACE INTO instance_metadata VALUES(?,?,?)",
                   (uid, json.dumps(value), int(time.time())))
    return {"updated": len(ids)}


def remove_host(db, host_id):
    if not isinstance(host_id, str) or not re.fullmatch(r"[a-f0-9]{32}", host_id):
        raise AssetError("无效主机标识")
    db.execute("BEGIN IMMEDIATE")
    if not db.execute("SELECT 1 FROM hosts WHERE id=?", (host_id,)).fetchone():
        raise AssetError("主机不存在或已被移除")
    uids = [r[0] for r in db.execute("SELECT uid FROM instances WHERE host=?", (host_id,)).fetchall()]
    for table, col in (
        ("hosts", "id"), ("samples", "id"), ("slow_jobs", "host"), ("instances", "host"),
        ("backup_policies", "host"), ("backup_runs", "host"), ("alert_states", "host"),
    ):
        try:
            db.execute(f"DELETE FROM {table} WHERE {col}=?", (host_id,))
        except sqlite3.OperationalError:
            pass
    for uid in uids:
        for table in ("instance_metadata", "sql_audit", "terminal_targets", "db_credentials", "instance_permissions", "job_targets"):
            try:
                db.execute(f"DELETE FROM {table} WHERE uid=?", (uid,))
            except sqlite3.OperationalError:
                pass
    try:
        import terminal
        terminal.drop_uids(uids)
    except Exception:
        pass
    return {"removed": host_id}
