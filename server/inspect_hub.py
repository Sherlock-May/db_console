"""Fleet-wide inspection summary and sequential background runner."""
import json
import sqlite3
import threading
import time
from contextlib import closing

import assets
import slow

_lock = threading.Lock()
_state = {"running": False, "total": 0, "done": 0, "current": "", "started": 0, "finished": 0, "errors": []}


def _latest_snapshots(db, uid):
    out = {}
    for kind in ("overview", "space"):
        row = db.execute(
            """SELECT j.created, j.result FROM slow_jobs j JOIN job_targets t ON j.id=t.id
               WHERE t.uid=? AND j.kind=? AND j.state='done' ORDER BY j.created DESC LIMIT 1""",
            (uid, kind),
        ).fetchone()
        if row and row[1]:
            try:
                out[kind] = (row[0], json.loads(row[1]))
            except ValueError:
                pass
    return out


def _param_findings(host, inst, v, target):
    items = []
    uid = inst.get("uid") or ""
    ram = (host.get("memory") or {}).get("total") or 0
    pool = float(v.get("innodb_buffer_pool_size") or 0)
    if ram and pool > ram * 0.8:
        items.append(("warning", "参数基线", "Buffer Pool 占比过高", f"当前分配超过物理内存 80%，请核对系统预留内存", "params"))
    if v.get("innodb_file_per_table") and v.get("innodb_file_per_table") != "ON":
        items.append(("warning", "参数基线", "未开启独立表空间", "innodb_file_per_table=OFF，删表无法回收磁盘", "params"))
    if v.get("innodb_flush_log_at_trx_commit") not in (None, "1"):
        items.append(("warning", "参数基线", "刷盘策略非双 1", f"innodb_flush_log_at_trx_commit={v.get('innodb_flush_log_at_trx_commit')}，崩溃可能丢事务", "params"))
    if v.get("sync_binlog") not in (None, "1"):
        items.append(("info", "参数基线", "sync_binlog 非 1", f"当前值 {v.get('sync_binlog')}，请结合持久性与 I/O 评估", "params"))
    cs = str(v.get("character_set_server") or "")
    if cs and not cs.lower().startswith("utf8mb4"):
        items.append(("info", "参数基线", "默认字符集非 utf8mb4", f"character_set_server={cs}，可能无法存储 4 字节字符", "params"))
    if v.get("binlog_format") and v.get("binlog_format") != "ROW":
        items.append(("warning", "参数基线", "binlog_format 非 ROW", f"当前值 {v.get('binlog_format')}，建议改为 ROW", "params"))
    if v.get("performance_schema") and v.get("performance_schema") != "ON":
        items.append(("info", "参数基线", "performance_schema 未开启", "无法采集 MDL 锁等待与未用索引审计", "params"))
    return [
        {"uid": uid, "target": target, "severity": sev, "category": cat, "title": title, "detail": detail, "tab": tab}
        for sev, cat, title, detail, tab in items
    ]


def summary(db, now=None):
    now = int(now or time.time())
    rows = db.execute("SELECT seen, payload FROM hosts ORDER BY seen DESC").fetchall()
    hosts = assets.catalog(db, rows)
    findings = []
    coverage = []
    for h in hosts:
        is_online = now - (h.get("seen") or 0) < 180
        hname = h.get("hostname") or h["id"][:8]
        hip = h.get("ip") or ""
        if not is_online:
            findings.append({
                "uid": "", "host": h["id"], "target": f"{hname} ({hip})" if hip else hname,
                "severity": "critical", "category": "运行状态", "title": "主机 Agent 离线",
                "detail": f"最近上报已超过 {(now - (h.get('seen') or 0)) // 60} 分钟", "tab": "overview",
            })
        for inst in h.get("instances") or []:
            uid = inst.get("uid") or ""
            ep = assets.endpoint(inst) or str(inst.get("port") or "")
            target = f"{hname} ({hip}:{ep})" if hip and ep else (f"{hname}:{ep}" if ep else hname)
            snaps = _latest_snapshots(db, uid) if uid else {}
            ov_at, ov_data = snaps.get("overview", (0, None))
            sp_at, sp_data = snaps.get("space", (0, None))
            coverage.append({
                "uid": uid, "host": h["id"], "target": target, "online": is_online,
                "overview_at": ov_at, "space_at": sp_at,
            })
            if inst.get("error"):
                findings.append({
                    "uid": uid, "target": target, "severity": "critical", "category": "运行状态",
                    "title": "实例采集失败", "detail": inst["error"], "tab": "overview",
                })
                continue
            if inst.get("replication_error"):
                findings.append({
                    "uid": uid, "target": target, "severity": "critical", "category": "主从复制",
                    "title": "复制状态不可用", "detail": inst["replication_error"], "tab": "overview",
                })
            for ch in (inst.get("replication") or []):
                stopped = (ch.get("io") == "No" and ch.get("sql") == "No"
                           and ch.get("io_errno") in (0, "0", None) and ch.get("sql_errno") in (0, "0", None))
                if (ch.get("io") != "Yes" or ch.get("sql") != "Yes") and not stopped:
                    findings.append({
                        "uid": uid, "target": target, "severity": "critical", "category": "主从复制",
                        "title": "复制线程中断", "detail": f"IO={ch.get('io')} / SQL={ch.get('sql')}，错误码 {ch.get('io_errno')}/{ch.get('sql_errno')}", "tab": "overview",
                    })
            slow_on = str((ov_data or {}).get("variables", {}).get("slow_query_log") or inst.get("slow_query_log") or "").upper()
            if slow_on in ("OFF", "0"):
                findings.append({
                    "uid": uid, "target": target, "severity": "warning", "category": "慢日志",
                    "title": "慢查询日志未开启", "detail": "slow_query_log=OFF，无法追踪慢 SQL 性能瓶颈", "tab": "slow",
                })
            if ov_data and isinstance(ov_data.get("variables"), dict):
                findings.extend(_param_findings(h, inst, ov_data["variables"], target))
            if sp_data:
                no_pk = sp_data.get("no_pk") or []
                non_inno = sp_data.get("non_innodb") or []
                unused = sp_data.get("unused_indexes") or []
                if len(no_pk) > 0:
                    findings.append({
                        "uid": uid, "target": target, "severity": "warning", "category": "表结构健康",
                        "title": f"存在 {len(no_pk)} 张无主键表",
                        "detail": "InnoDB 无主键表易引起主从延迟和隐藏行锁竞争", "tab": "space",
                    })
                if len(non_inno) > 0:
                    findings.append({
                        "uid": uid, "target": target, "severity": "warning", "category": "表结构健康",
                        "title": f"存在 {len(non_inno)} 张非 InnoDB 表",
                        "detail": "非 InnoDB 引擎不支持事务或仅表级锁，建议评估迁移", "tab": "space",
                    })
                if len(unused) > 0:
                    findings.append({
                        "uid": uid, "target": target, "severity": "info", "category": "索引健康",
                        "title": f"发现 {len(unused)} 个未用二级索引",
                        "detail": "自实例启动至今读写次数均为 0，可评估清理以降低写入开销", "tab": "space",
                    })
    rank = {"critical": 0, "warning": 1, "info": 2}
    findings.sort(key=lambda f: (rank.get(f["severity"], 9), f["target"], f["category"]))
    with _lock:
        job = dict(_state)
    return {
        "findings": findings,
        "coverage": coverage,
        "summary": {
            "instances": len(coverage),
            "critical": sum(1 for f in findings if f["severity"] == "critical"),
            "warning": sum(1 for f in findings if f["severity"] == "warning"),
            "info": sum(1 for f in findings if f["severity"] == "info"),
        },
        "job": job,
    }


def start_batch(db_path):
    now = int(time.time())
    with _lock:
        if _state["running"]:
            return dict(_state)
        _state.update({
            "running": True, "total": 0, "done": 0,
            "current": "正在准备巡检队列…", "started": now, "finished": 0, "errors": [],
        })
    targets = []
    try:
        with closing(sqlite3.connect(db_path)) as db:
            rows = db.execute("SELECT seen, payload FROM hosts ORDER BY seen DESC").fetchall()
            for h in assets.catalog(db, rows):
                if now - (h.get("seen") or 0) >= 180 or "inspect_v2" not in (h.get("features") or []):
                    continue
                for inst in h.get("instances") or []:
                    if inst.get("uid") and not inst.get("error"):
                        ep = assets.endpoint(inst)
                        if ep:
                            targets.append((h["id"], h.get("hostname") or h["id"][:8], ep, inst["uid"]))
    except Exception:
        with _lock:
            _state["running"] = False
            _state["current"] = ""
            _state["finished"] = int(time.time())
        raise
    with _lock:
        _state.update({
            "running": bool(targets), "total": len(targets) * 2, "done": 0,
            "current": "", "started": now, "finished": 0 if targets else now, "errors": [],
        })
        snap = dict(_state)
    if not targets:
        return snap

    def worker():
        try:
            for hid, hname, ep, uid in targets:
                for kind in ("overview", "space"):
                    with _lock:
                        _state["current"] = f"{hname}:{ep} ({'参数巡检' if kind == 'overview' else '空间体检'})"
                    try:
                        task = slow.handle(
                            lambda: sqlite3.connect(db_path),
                            request={"action": kind, "host": hid, "instance": ep, "uid": uid},
                        )
                        deadline = time.time() + 45
                        while task.get("state") in ("queued", "running") and time.time() < deadline:
                            time.sleep(0.8)
                            task = slow.handle(lambda: sqlite3.connect(db_path), query={"id": [task["id"]]})
                        if task.get("state") in ("queued", "running"):
                            try:
                                slow.handle(
                                    lambda: sqlite3.connect(db_path),
                                    request={"action": "cancel", "id": task["id"]},
                                )
                            except Exception:
                                pass
                        if task.get("state") != "done":
                            with _lock:
                                _state["errors"].append(f"{hname}:{ep} {kind} 未完成")
                    except Exception as exc:
                        with _lock:
                            _state["errors"].append(f"{hname}:{ep} {kind}: {exc}")
                    with _lock:
                        _state["done"] += 1
        finally:
            with _lock:
                _state["running"] = False
                _state["current"] = ""
                _state["finished"] = int(time.time())

    threading.Thread(target=worker, daemon=True).start()
    return snap
