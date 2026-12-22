"""Backup policies, run history, 7-day statistics, and Agent sync/report API."""
import json
import os
import re
import secrets
import threading
import time
from pathlib import Path

import alerts
import assets

PACKAGES_DIR = Path(__file__).resolve().parent.parent / "packages"
_XB_PKG_RE = re.compile(r"^percona-xtrabackup-(\d+)\.(\d+)(?:\.(\d+))?.*\.tar\.gz$")
_VER_RE = re.compile(r"(\d+)\.(\d+)(?:\.(\d+))?")


class BackupError(ValueError):
    pass


def setup(db):
    db.execute("""CREATE TABLE IF NOT EXISTS backup_policies (
        uid TEXT PRIMARY KEY, host TEXT NOT NULL, endpoint TEXT NOT NULL,
        enabled INTEGER NOT NULL, engine TEXT NOT NULL, schedule_time TEXT NOT NULL,
        nas_dir TEXT NOT NULL, retain_days INTEGER NOT NULL, updated INTEGER NOT NULL
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS backup_runs (
        id TEXT PRIMARY KEY, host TEXT NOT NULL, uid TEXT NOT NULL, target TEXT NOT NULL,
        trigger_type TEXT NOT NULL, engine TEXT NOT NULL, status TEXT NOT NULL,
        file_path TEXT NOT NULL, file_size INTEGER NOT NULL, duration INTEGER NOT NULL,
        started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL,
        error TEXT NOT NULL, log TEXT NOT NULL
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS backup_runs_started ON backup_runs(started_at DESC)")
    db.execute("CREATE INDEX IF NOT EXISTS backup_runs_uid ON backup_runs(uid, started_at DESC)")


def _parse_ver(text):
    m = _VER_RE.search(str(text or ""))
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))


def discover_xtrabackup_packages(pkg_dir=None):
    base = Path(pkg_dir or os.environ.get("CMDB_PACKAGES_DIR") or PACKAGES_DIR)
    found = {}
    if not base.is_dir():
        return found
    for entry in sorted(base.iterdir()):
        if not entry.is_file():
            continue
        m = _XB_PKG_RE.match(entry.name)
        if not m:
            continue
        ver_t = (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))
        series = f"{ver_t[0]}.{ver_t[1]}"
        ver_s = f"{ver_t[0]}.{ver_t[1]}.{ver_t[2]}"
        prev = found.get(series)
        if not prev or ver_t > prev["tuple"]:
            found[series] = {"series": series, "version": ver_s, "tuple": ver_t, "path": entry, "name": entry.name}
    return found


def xtrabackup_check(mysql_ver, installed_ver, packages=None):
    pkgs = discover_xtrabackup_packages() if packages is None else packages
    m_t = _parse_ver(mysql_ver)
    m_str = f"{m_t[0]}.{m_t[1]}.{m_t[2]}" if m_t else (str(mysql_ver or "").strip() or "未知")
    req = ""
    if m_t:
        if (m_t[0], m_t[1]) == (5, 7):
            req = "2.4"
        elif (m_t[0], m_t[1]) == (8, 0):
            req = "8.0"
        elif (m_t[0], m_t[1]) == (8, 4):
            req = "8.4"
    pkg = pkgs.get(req) if req else None
    pkg_ok = bool(pkg)
    pkg_warn = ""
    if pkg and req == "8.0" and m_t and pkg["tuple"] < m_t:
        pkg_ok = False
        pkg_warn = (
            f"平台当前 8.0 离线包为 {pkg['version']}，低于实例 MySQL {m_str}（需 ≥ 8.0.{m_t[2]}），"
            "安装后物理备份会被 MySQL 拒绝；请将 packages/ 目录下的 8.0 安装包替换为 8.0.35 以上版本。"
        )
    i_t = _parse_ver(installed_ver)
    i_str = f"{i_t[0]}.{i_t[1]}.{i_t[2]}" if i_t else ""
    if not req:
        ok, status = False, "unsupported"
        reason = f"当前 MySQL 版本（{m_str}）暂不支持自动校验/安装物理备份工具"
    elif not i_t:
        ok, status = False, "missing"
        reason = f"目标机未安装物理备份工具（MySQL {m_str} 需安装 {req} 系列）"
    elif f"{i_t[0]}.{i_t[1]}" != req:
        ok, status = False, "mismatch"
        reason = f"目标机已装 {i_str}，但 MySQL {m_str} 须使用 {req} 系列"
    elif req == "8.0" and i_t < m_t:
        ok, status = False, "too_old"
        reason = f"目标机已装 {i_str} 低于 MySQL {m_str}，须升级至 ≥ 8.0.{m_t[2]}"
    else:
        ok, status = True, "ok"
        reason = f"已就绪：{i_str}（匹配 MySQL {m_str}）"
    return {
        "ok": ok,
        "status": status,
        "reason": reason,
        "mysql_version": m_str,
        "installed_version": i_str,
        "required_series": req,
        "package_available": bool(pkg),
        "package_version": pkg["version"] if pkg else "",
        "package_compatible": pkg_ok,
        "package_warning": pkg_warn,
    }


def prepare_xtrabackup_install(db, body, now=None, pkg_dir=None):
    now = int(now or time.time())
    uid = str(body.get("uid") or "").strip()
    if not re.fullmatch(r"[a-f0-9]{32}", uid):
        raise BackupError("无效的实例标识。")
    host, inst = _find_instance(db, uid)
    if not host or not inst:
        raise BackupError("目标实例不存在或已移除。")
    if now - (host.get("seen") or 0) >= 180:
        raise BackupError("目标主机已离线，无法远程安装。")
    if not host.get("ip"):
        raise BackupError("目标主机缺少 IP 地址，无法通过 SSH 安装。")
    pkgs = discover_xtrabackup_packages(pkg_dir)
    chk = xtrabackup_check(inst.get("version") or "", host.get("xtrabackup_version") or "", pkgs)
    req = chk["required_series"]
    if not req:
        raise BackupError(chk["reason"])
    pkg = pkgs.get(req)
    if not pkg:
        raise BackupError(f"平台 packages/ 目录未找到 {req} 系列离线安装包。")
    if not chk["package_compatible"]:
        raise BackupError(chk["package_warning"])
    return host, inst, pkg, chk


def record_xtrabackup_version(db, host_id, version):
    row = db.execute("SELECT seen, payload FROM hosts WHERE id=?", (host_id,)).fetchone()
    if not row:
        return
    try:
        payload = json.loads(row[1])
    except (TypeError, ValueError):
        return
    payload["xtrabackup_version"] = str(version or "")
    db.execute("UPDATE hosts SET payload=? WHERE id=?", (json.dumps(payload, allow_nan=False), host_id))


def _validate_hhmm(val):
    if not isinstance(val, str) or len(val) != 5 or val[2] != ":":
        raise BackupError("执行时间格式须为 HH:MM，例如 02:30。")
    try:
        h, m = int(val[:2]), int(val[3:])
    except ValueError:
        raise BackupError("执行时间格式须为 HH:MM。") from None
    if not (0 <= h <= 23 and 0 <= m <= 59):
        raise BackupError("执行时间超出有效范围。")
    return f"{h:02d}:{m:02d}"


def _find_instance(db, uid):
    rows = db.execute("SELECT seen, payload FROM hosts ORDER BY seen DESC").fetchall()
    for h in assets.catalog(db, rows):
        for inst in h.get("instances") or []:
            if inst.get("uid") == uid:
                return h, inst
    return None, None


def validate_nas_dir(host, path):
    path = path.rstrip("/")
    if (not path.startswith("/") or len(path) > 240 or re.search(r"[\s\x00-\x1f]", path)
            or any(part in ("", ".", "..") for part in path.split("/")[1:])):
        raise BackupError("请填写绝对路径，不要包含空白、重复斜杠、. 或 .. 路径段。")
    mounts = [m["path"].rstrip("/") for m in host.get("nas_mounts") or [] if m.get("path")]
    if not mounts:
        raise BackupError("未检测到可写 NAS 挂载点，请挂载后刷新。")
    if path in mounts or not any(path.startswith(mp + "/") for mp in mounts):
        raise BackupError("备份目录必须是 NAS 挂载点的子目录。当前挂载点：" + "、".join(mounts))
    return path


def save_policy(db, body, now=None):
    now = int(now or time.time())
    uid = str(body.get("uid") or "").strip()
    if not re.fullmatch(r"[a-f0-9]{32}", uid):
        raise BackupError("无效的实例标识。")
    host, inst = _find_instance(db, uid)
    if not host or not inst:
        raise BackupError("目标实例不存在或已移除。")
    ep = assets.endpoint(inst) or str(inst.get("port") or "")
    engine = str(body.get("engine") or "mysqldump").strip()
    if engine not in ("mysqldump", "xtrabackup"):
        raise BackupError("不支持的备份方式。")
    enabled = 1 if body.get("enabled") else 0
    schedule_time = _validate_hhmm(str(body.get("schedule_time") or "02:30").strip())
    nas_dir = str(body.get("nas_dir", "/mnt/smb/backup_mysql"))
    # An unavailable mount must not prevent disabling an existing schedule.
    disabling = not enabled and db.execute(
        "SELECT 1 FROM backup_policies WHERE uid=? AND enabled=1 AND nas_dir=?", (uid, nas_dir)
    ).fetchone()
    if not disabling:
        nas_dir = validate_nas_dir(host, nas_dir)
    try:
        retain_days = int(body.get("retain_days", 7))
    except (TypeError, ValueError):
        raise BackupError("保留天数须为 1~90 的整数。") from None
    if not 1 <= retain_days <= 90:
        raise BackupError("保留天数须在 1~90 天之间。")
    db.execute(
        "REPLACE INTO backup_policies VALUES(?,?,?,?,?,?,?,?,?)",
        (uid, host["id"], ep, enabled, engine, schedule_time, nas_dir.rstrip("/") or "/", retain_days, now),
    )
    return {
        "uid": uid, "host": host["id"], "endpoint": ep, "enabled": bool(enabled),
        "engine": engine, "schedule_time": schedule_time, "nas_dir": nas_dir.rstrip("/") or "/",
        "retain_days": retain_days, "updated": now,
    }


def trigger_manual(db, body, now=None):
    now = int(now or time.time())
    uid = str(body.get("uid") or "").strip()
    if not re.fullmatch(r"[a-f0-9]{32}", uid):
        raise BackupError("无效的实例标识。")
    host, inst = _find_instance(db, uid)
    if not host or not inst:
        raise BackupError("目标实例不存在或已移除。")
    if now - (host.get("seen") or 0) >= 180:
        raise BackupError("目标主机 Agent 已离线，无法触发备份。")
    if "backup_v1" not in (host.get("features") or []):
        raise BackupError("该主机 Agent 尚未升级到支持备份的版本，请先在「Agent 管理」一键升级。")
    pol = db.execute(
        "SELECT endpoint, engine, nas_dir, retain_days FROM backup_policies WHERE uid=?", (uid,)
    ).fetchone()
    if not pol:
        raise BackupError("请先为该实例配置备份计划（设置 NAS 目录与保留天数）。")
    validate_nas_dir(host, pol[2])
    if db.execute(
        "SELECT 1 FROM backup_runs WHERE host=? AND status IN ('queued','running') AND started_at>?",
        (host["id"], now - 4 * 3600),
    ).fetchone():
        raise BackupError("该主机已有正在排队或执行中的备份任务，请稍后再试。")
    ep, engine, nas_dir, retain_days = pol
    hname = host.get("hostname") or host["id"][:8]
    hip = host.get("ip") or ""
    target = f"{hname} ({hip}:{ep})" if hip else f"{hname}:{ep}"
    run_id = secrets.token_hex(12)
    db.execute(
        "INSERT INTO backup_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (run_id, host["id"], uid, target, "manual", engine, "queued", "", 0, 0, now, 0, "", "等待 Agent 接收任务"),
    )
    return {"id": run_id, "status": "queued", "target": target}


def _notify_failure_async(cfg, target, engine, err_msg, detail):
    if not cfg.get("dingtalk_enabled") or not cfg.get("dingtalk_webhook"):
        return
    if alerts.in_silent_window(cfg):
        return
    webhook, secret = cfg["dingtalk_webhook"], cfg.get("dingtalk_secret", "")
    ts = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
    title = f"【备份失败】{target}"
    text = (
        f"### 【备份失败】{target}\n\n"
        f"- **方式**：{engine}\n"
        f"- **原因**：{err_msg}\n"
        f"- **详情**：{(detail or '无')[:300]}\n"
        f"- **时间**：{ts}"
    )

    def worker():
        try:
            alerts.send_dingtalk(webhook, secret, title, text)
        except Exception:
            pass

    threading.Thread(target=worker, daemon=True).start()


def agent_handle(db, body, now=None):
    now = int(now or time.time())
    host = str(body.get("host") or "")
    action = str(body.get("action") or "")
    if not re.fullmatch(r"[a-f0-9]{32}", host):
        raise BackupError("无效主机标识。")
    if action == "sync":
        # Expire stale queued (>10m) and stuck running (>4h) runs
        db.execute(
            "UPDATE backup_runs SET status='failed', finished_at=?, error='任务等待超时，Agent 未领取' "
            "WHERE host=? AND status='queued' AND started_at<?",
            (now, host, now - 600),
        )
        db.execute(
            "UPDATE backup_runs SET status='failed', finished_at=?, error='备份执行超时或 Agent 意外中断' "
            "WHERE host=? AND status='running' AND started_at<?",
            (now, host, now - 4 * 3600),
        )
        policies = [
            {
                "uid": r[0], "endpoint": r[1], "enabled": bool(r[2]), "engine": r[3],
                "schedule_time": r[4], "nas_dir": r[5], "retain_days": r[6],
            }
            for r in db.execute(
                "SELECT uid,endpoint,enabled,engine,schedule_time,nas_dir,retain_days FROM backup_policies WHERE host=?",
                (host,),
            ).fetchall()
        ]
        trigger = None
        row = db.execute(
            "SELECT r.id, r.uid, p.endpoint, r.trigger_type, r.engine, p.nas_dir, p.retain_days "
            "FROM backup_runs r JOIN backup_policies p ON r.uid=p.uid "
            "WHERE r.host=? AND r.status='queued' ORDER BY r.started_at LIMIT 1",
            (host,),
        ).fetchone()
        if row:
            db.execute("UPDATE backup_runs SET status='running', log='Agent 正在执行备份…' WHERE id=?", (row[0],))
            trigger = {
                "id": row[0], "uid": row[1], "endpoint": row[2], "trigger": row[3],
                "engine": row[4], "nas_dir": row[5], "retain_days": row[6],
            }
        return {"policies": policies, "trigger": trigger}

    if action == "report":
        run_id = str(body.get("id") or secrets.token_hex(12))
        uid = str(body.get("uid") or "")
        target = str(body.get("target") or "")
        trigger_type = str(body.get("trigger") or "schedule")
        engine = str(body.get("engine") or "mysqldump")
        status = str(body.get("status") or "failed")
        file_path = str(body.get("file_path") or "")
        file_size = int(body.get("file_size") or 0)
        duration = int(body.get("duration") or 0)
        started_at = int(body.get("started_at") or now)
        finished_at = int(body.get("finished_at") or now)
        error = str(body.get("error") or "")[:500]
        log_text = str(body.get("log") or "")[:4096]
        db.execute(
            "REPLACE INTO backup_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (run_id, host, uid, target, trigger_type, engine, status, file_path, file_size,
             duration, started_at, finished_at, error, log_text),
        )
        db.execute("DELETE FROM backup_runs WHERE started_at < ?", (now - 90 * 86400,))
        if status == "failed":
            cfg = alerts.get_settings(db)
            _notify_failure_async(cfg, target or uid, engine, error or "备份执行失败", log_text)
        return {"ok": True}

    raise BackupError("未知备份操作。")


def overview(db, now=None):
    now = int(now or time.time())
    rows = db.execute("SELECT seen, payload FROM hosts ORDER BY seen DESC").fetchall()
    hosts = assets.catalog(db, rows)
    pol_map = {
        r[0]: {
            "uid": r[0], "host": r[1], "endpoint": r[2], "enabled": bool(r[3]), "engine": r[4],
            "schedule_time": r[5], "nas_dir": r[6], "retain_days": r[7], "updated": r[8],
        }
        for r in db.execute(
            "SELECT uid,host,endpoint,enabled,engine,schedule_time,nas_dir,retain_days,updated FROM backup_policies"
        ).fetchall()
    }
    def _run_dict(r):
        return {
            "id": r[0], "host": r[1], "uid": r[2], "target": r[3], "trigger": r[4],
            "engine": r[5], "status": r[6], "file_path": r[7], "file_size": r[8],
            "duration": r[9], "started_at": r[10], "finished_at": r[11], "error": r[12], "log": r[13],
        }

    cols = "id,host,uid,target,trigger_type,engine,status,file_path,file_size,duration,started_at,finished_at,error,log"
    run_rows = db.execute(f"SELECT {cols} FROM backup_runs ORDER BY started_at DESC LIMIT 200").fetchall()
    runs = [_run_dict(r) for r in run_rows]
    latest_by_uid = {}
    for r in db.execute(
        f"SELECT b.{cols.replace(',', ',b.')} FROM backup_runs b "
        "JOIN (SELECT uid, MAX(started_at) AS m FROM backup_runs GROUP BY uid) t "
        "ON b.uid=t.uid AND b.started_at=t.m"
    ).fetchall():
        latest_by_uid[r[2]] = _run_dict(r)
    last_ok_by_uid = {}
    for r in db.execute(
        f"SELECT b.{cols.replace(',', ',b.')} FROM backup_runs b "
        "JOIN (SELECT uid, MAX(started_at) AS m FROM backup_runs WHERE status='success' GROUP BY uid) t "
        "ON b.uid=t.uid AND b.started_at=t.m AND b.status='success'"
    ).fetchall():
        last_ok_by_uid[r[2]] = _run_dict(r)

    pkgs = discover_xtrabackup_packages()
    items = []
    for h in hosts:
        is_online = now - (h.get("seen") or 0) < 180
        nas = h.get("nas_mounts") or []
        supports = "backup_v1" in (h.get("features") or [])
        hname = h.get("hostname") or h["id"][:8]
        hip = h.get("ip") or ""
        xb_ver = str(h.get("xtrabackup_version") or "")
        for inst in h.get("instances") or []:
            uid = inst.get("uid") or ""
            if not uid:
                continue
            ep = assets.endpoint(inst) or str(inst.get("port") or "")
            m_ver = str(inst.get("version") or "")
            items.append({
                "uid": uid, "host": h["id"], "hostname": hname, "ip": hip, "endpoint": ep,
                "target": f"{hname} ({hip}:{ep})" if hip else f"{hname}:{ep}",
                "online": is_online, "supports_backup": supports, "nas_mounts": nas,
                "mysql_version": m_ver,
                "xtrabackup_version": xb_ver,
                "xtrabackup_check": xtrabackup_check(m_ver, xb_ver, pkgs),
                "policy": pol_map.get(uid),
                "last_run": latest_by_uid.get(uid),
                "last_success": last_ok_by_uid.get(uid),
            })

    # Calendar days in China Standard Time. Keep statistics independent of the log page limit.
    offset = 8 * 3600
    today = (now + offset) // 86400 * 86400 - offset
    days = [{"day": time.strftime("%Y-%m-%d", time.gmtime(today + offset - n * 86400)),
             "success": 0, "failed": 0, "bytes": 0} for n in range(6, -1, -1)]
    start = today - 6 * 86400
    for day, status, count, size in db.execute("""
            SELECT (started_at - ?) / 86400 AS day, status, count(*), sum(file_size)
            FROM backup_runs WHERE started_at >= ? AND started_at <= ?
              AND status IN ('success', 'failed') GROUP BY day, status""", (start, start, now)):
        days[day][status] = count
        if status == "success":
            days[day]["bytes"] = size
    today_ok, today_fail = days[-1]["success"], days[-1]["failed"]
    ok_7d = sum(d["success"] for d in days)
    fail_7d = sum(d["failed"] for d in days)
    total_bytes_7d = sum(d["bytes"] for d in days)
    enabled_cnt = sum(1 for it in items if (it["policy"] or {}).get("enabled"))
    total_7d = ok_7d + fail_7d
    success_rate = round(100.0 * ok_7d / total_7d, 1) if total_7d else None
    return {
        "instances": items,
        "runs": runs,
        "report": {
            "enabled_plans": enabled_cnt,
            "total_instances": len(items),
            "today_success": today_ok,
            "today_failed": today_fail,
            "success_rate_7d": success_rate,
            "bytes_7d": total_bytes_7d,
            "daily": days,
        },
    }
