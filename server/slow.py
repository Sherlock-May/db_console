import json
import re
import secrets
import time
from contextlib import closing
from assets import endpoint
from evidence import correlate


INSPECTIONS = ("overview", "space", "sessions", "locks", "digest")


class SlowError(Exception):
    pass


def setup(db):
    db.execute("""CREATE TABLE IF NOT EXISTS slow_jobs (
        id TEXT PRIMARY KEY, host TEXT NOT NULL, instance TEXT NOT NULL, kind TEXT NOT NULL,
        start INTEGER, end INTEGER, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        state TEXT NOT NULL, stage TEXT NOT NULL, result TEXT
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS job_targets(
        id TEXT PRIMARY KEY, uid TEXT NOT NULL, uuid TEXT NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS job_uid ON job_targets(uid)")
    db.execute("CREATE INDEX IF NOT EXISTS slow_jobs_host ON slow_jobs(host, state, created)")


def expire(db, now):
    db.execute("""UPDATE slow_jobs SET state='timeout',stage='任务超时，可重新分析'
                  WHERE expires<=? AND state IN ('queued','running')""", (now,))
    db.execute("DELETE FROM slow_jobs WHERE created<?", (now - 7 * 86400,))
    db.execute("DELETE FROM slow_jobs WHERE kind='start' AND state NOT IN ('queued','running') AND created<?", (now - 600,))
    db.execute("DELETE FROM job_targets WHERE id NOT IN (SELECT id FROM slow_jobs)")


def public(db, task):
    row = db.execute("""SELECT id, host, instance, kind, start, end, created, state, stage, result
                         FROM slow_jobs WHERE id=?""", (task,)).fetchone()
    if not row:
        raise SlowError("任务不存在或已过期。")
    data = dict(zip(("id", "host", "instance", "kind", "start", "end", "created", "state", "stage", "result"), row))
    if data["result"]:
        data["result"] = json.loads(data["result"])
    return data


def requested(db, request, now):
    action = request.get("action")
    expire(db, now)
    if action == "cancel":
        task = request.get("id")
        public(db, task)
        db.execute("""UPDATE slow_jobs SET state='cancelled',stage='任务已取消'
                       WHERE id=? AND state IN ('queued','running')""", (task,))
        return public(db, task)
    if action not in ("status", "start", *INSPECTIONS):
        raise SlowError("请求类型无效。")
    host, instance = request.get("host"), request.get("instance")
    if not isinstance(host, str) or not re.fullmatch(r"[a-f0-9]{32}", host) or not isinstance(instance, str):
        raise SlowError("请选择有效的主机和实例。")
    row = db.execute("SELECT seen,payload FROM hosts WHERE id=?", (host,)).fetchone()
    if not row or now - row[0] >= 180:
        raise SlowError("该主机未在线，请在 Agent 恢复上报后重试。")
    source = json.loads(row[1])
    if "slow_log" not in (source.get("features") or []):
        raise SlowError("该主机尚未升级到支持慢日志分析的 Agent。")
    matches = [i for i in source["instances"] if endpoint(i) == instance]
    if len(matches) != 1 or matches[0].get("identity_error"):
        raise SlowError("无法唯一识别实例")
    item = matches[0]
    uid = item.get("uid", "")
    if request.get("uid", uid) != uid:
        raise SlowError("目标实例已变化，请刷新后重试")
    if action in INSPECTIONS and "inspect_v2" not in source["features"]:
        raise SlowError("请先升级此主机的 Agent 至 2.0")
    start, end = request.get("start"), request.get("end")
    if action == "start":
        if (type(start) is not int or type(end) is not int or not 0 < end - start <= 3 * 86400
                or end > now + 60 or start < now - 3 * 86400 - 60):
            raise SlowError("请选择最近 3 天内的有效起止时间。")
    elif action == "status":
        start = end = None
        cached = db.execute("""SELECT id FROM slow_jobs WHERE host=? AND instance=? AND kind='status'
                                AND id IN (SELECT id FROM job_targets WHERE uid=?) AND created>? AND state IN ('queued','running','done') ORDER BY created DESC LIMIT 1""",
                            (host, instance, uid, now - 30)).fetchone()
        if cached:
            return public(db, cached[0])
    else:
        start = end = None
    if db.execute("SELECT 1 FROM slow_jobs WHERE host=? AND state IN ('queued','running')", (host,)).fetchone():
        raise SlowError("该主机正处理诊断任务，请等待或取消后再试。")
    if db.execute("SELECT count(*) FROM slow_jobs WHERE state IN ('queued','running')").fetchone()[0] >= 4:
        raise SlowError("当前已有多个任务，请稍后重试。")
    task = secrets.token_hex(16)
    db.execute("INSERT INTO slow_jobs VALUES (?,?,?,?,?,?,?,?,?,?,NULL)",
               (task, host, instance, action, start, end, now, now + (25 if action == "status" else 85),
                "queued", "等待 Agent 接收"))
    uuid = item.get("server_uuid") or ""
    if not uuid and uid:
        known = db.execute("SELECT uuid FROM instances WHERE uid=?", (uid,)).fetchone()
        uuid = known[0] if known else ""
    db.execute("INSERT INTO job_targets VALUES(?,?,?)", (task, uid, uuid))
    return public(db, task)


def agent(db, body, now):
    host, action = body.get("host"), body.get("action")
    if not isinstance(host, str) or not re.fullmatch(r"[a-f0-9]{32}", host):
        raise SlowError("无效 Agent。")
    if action == "poll":
        # Claim using a single write transaction; idle polling does not touch SQLite.
        task = db.execute("""SELECT id FROM slow_jobs WHERE host=? AND state='queued' AND expires>?
                              ORDER BY created LIMIT 1""", (host, now)).fetchone()
        if task and db.execute("""UPDATE slow_jobs SET state='running',stage='检查 MySQL 配置'
                                  WHERE id=? AND state='queued' AND expires>?""", (task[0], now)).rowcount:
            result = public(db, task[0])
            target = db.execute("SELECT uuid FROM job_targets WHERE id=?", task).fetchone()
            job = {key: result[key] for key in ("id", "kind", "instance", "start", "end")}
            job["uuid"] = target[0] if target else ""
            return {"job": job}
        return {"job": None}
    task = body.get("id")
    row = db.execute("SELECT state,expires FROM slow_jobs WHERE id=? AND host=?", (task, host)).fetchone()
    if not row or row[0] != "running" or row[1] <= now:
        return {"stop": True}
    if action == "progress":
        stage = {"source": "检查日志源并提取样本", "diagnose": "检查表结构、索引和执行计划"}.get(body.get("stage"))
        if stage:
            db.execute("UPDATE slow_jobs SET stage=? WHERE id=? AND state='running' AND stage<>?", (stage, task, stage))
    elif action == "finish":
        result = body.get("result")
        if not isinstance(result, dict):
            raise SlowError("无效报告。")
        if result.get("groups"):
            target = db.execute("SELECT uid FROM job_targets WHERE id=?", (task,)).fetchone()
            if target:
                correlate(db, host, target[0], result)
        state = "failed" if result.get("error") else "done"
        db.execute("UPDATE slow_jobs SET state=?,stage=?,result=? WHERE id=? AND state='running'",
                   (state, "分析未完成" if state == "failed" else "已完成", json.dumps(result, allow_nan=False), task))
        if state == "done":
            db.execute("""DELETE FROM slow_jobs WHERE id IN
                (SELECT older.id FROM job_targets older JOIN job_targets current ON current.uid=older.uid
                 JOIN slow_jobs j ON j.id=older.id WHERE current.id=? AND j.state='done' AND j.kind IN ('sessions','locks','digest','space','overview')
                 AND j.kind=(SELECT kind FROM slow_jobs WHERE id=?) ORDER BY j.created DESC LIMIT -1 OFFSET 2)""", (task,task))
    else:
        raise SlowError("无效操作。")
    return {"stop": False}


def handle(connect, query=None, request=None, reporter=False, audit=None):
    now = int(time.time())
    with closing(connect()) as db, db:
        if reporter:
            return agent(db, request, now)
        if request is not None:
            # Serialize acceptance and concurrency checks across web requests.
            db.execute("BEGIN IMMEDIATE")
            result = requested(db, request, now)
            if audit:
                audit(result, request.get("action"))
            return result
        expire(db, now)
        if "id" in query:
            data = public(db, query["id"][0])
            if data["kind"] == "start" and data["state"] not in ("queued", "running"):
                db.execute("DELETE FROM slow_jobs WHERE id=?", (data["id"],))
                db.execute("DELETE FROM job_targets WHERE id=?", (data["id"],))
            return data
        if "snapshot" in query:
            kind = query["snapshot"][0]
            if kind not in INSPECTIONS:
                raise SlowError("未知诊断类型")
            rows = db.execute("""SELECT j.id FROM slow_jobs j JOIN job_targets t ON j.id=t.id
                                 WHERE t.uid=? AND j.kind=? AND j.state='done'
                                 ORDER BY j.created DESC LIMIT 2""", (query.get("uid", [""])[0], kind))
            return {"snapshots": [public(db, row[0]) for row in rows]}
        host = query.get("host", [""])[0]
        instance = query.get("instance", [""])[0]
        return {"jobs": [{"id": row[0], "start": row[1], "end": row[2], "state": row[3], "created": row[4]}
                          for row in db.execute("""SELECT id,start,end,state,created FROM slow_jobs
                                                   WHERE host=? AND instance=? AND kind='start' AND (id NOT IN (SELECT id FROM job_targets) OR id IN (SELECT id FROM job_targets WHERE uid=?)) ORDER BY created DESC LIMIT 12""",
                                                (host, instance, query.get("uid", [""])[0]))]}
