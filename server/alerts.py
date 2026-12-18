"""Built-in alert rules, DingTalk webhook notifications, and platform settings."""
import base64
import hashlib
import hmac
import json
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import closing

import assets

DEFAULTS = {
    "dingtalk_enabled": False,
    "dingtalk_webhook": "",
    "dingtalk_secret": "",
    "offline_minutes": 3,
    "conn_pct": 80,
    "disk_pct": 85,
    "repl_lag_sec": 30,
    "deadlock_delta": 1,
    "consecutive": 2,
    "retention_days": 7,
    "silent_start": "",
    "silent_end": "",
}

RULES = {
    "host_offline": ("主机离线", "critical"),
    "collect_error": ("实例采集失败", "critical"),
    "repl_broken": ("主从复制中断", "critical"),
    "repl_lag": ("主从复制延迟", "warning"),
    "conn_high": ("连接数使用率过高", "warning"),
    "disk_high": ("磁盘使用率过高", "warning"),
    "deadlock_spike": ("InnoDB 死锁新增", "warning"),
}


class AlertError(ValueError):
    pass


def setup(db):
    db.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    db.execute("""CREATE TABLE IF NOT EXISTS alert_states (
        id TEXT PRIMARY KEY, host TEXT NOT NULL, uid TEXT NOT NULL, target TEXT NOT NULL,
        rule TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL, hits INTEGER NOT NULL,
        message TEXT NOT NULL, value TEXT NOT NULL, first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL, resolved_at INTEGER
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS alert_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, created INTEGER NOT NULL, host TEXT NOT NULL,
        uid TEXT NOT NULL, target TEXT NOT NULL, rule TEXT NOT NULL, severity TEXT NOT NULL,
        action TEXT NOT NULL, message TEXT NOT NULL, value TEXT NOT NULL, notified INTEGER NOT NULL
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS alert_events_created ON alert_events(created DESC)")


def get_settings(db):
    row = db.execute("SELECT value FROM settings WHERE key='config'").fetchone()
    cfg = dict(DEFAULTS)
    if row:
        try:
            saved = json.loads(row[0])
            if isinstance(saved, dict):
                cfg.update({k: saved[k] for k in DEFAULTS if k in saved})
        except ValueError:
            pass
    return cfg


def _hhmm(val):
    if val == "":
        return ""
    if not isinstance(val, str) or len(val) != 5 or val[2] != ":":
        raise AlertError("静默时间格式应为 HH:MM，例如 01:00。")
    try:
        h, m = int(val[:2]), int(val[3:])
    except ValueError:
        raise AlertError("静默时间格式应为 HH:MM。") from None
    if not (0 <= h <= 23 and 0 <= m <= 59):
        raise AlertError("静默时间超出范围。")
    return f"{h:02d}:{m:02d}"


def save_settings(db, body):
    cfg = get_settings(db)
    if "dingtalk_enabled" in body:
        cfg["dingtalk_enabled"] = bool(body["dingtalk_enabled"])
    if "dingtalk_webhook" in body:
        url = str(body["dingtalk_webhook"] or "").strip()
        if url and not (url.startswith("https://") or url.startswith("http://")):
            raise AlertError("钉钉 Webhook 必须为 http:// 或 https:// 地址。")
        if len(url) > 512:
            raise AlertError("钉钉 Webhook 地址过长。")
        cfg["dingtalk_webhook"] = url
    if "dingtalk_secret" in body:
        sec = str(body["dingtalk_secret"] or "").strip()
        if len(sec) > 256:
            raise AlertError("钉钉加签密钥过长。")
        cfg["dingtalk_secret"] = sec
    bounds = {
        "offline_minutes": (1, 1440, "离线判定分钟数须在 1~1440 之间。"),
        "conn_pct": (1, 100, "连接数阈值须在 1~100% 之间。"),
        "disk_pct": (1, 100, "磁盘阈值须在 1~100% 之间。"),
        "repl_lag_sec": (1, 86400, "复制延迟阈值须在 1~86400 秒之间。"),
        "deadlock_delta": (1, 10000, "死锁增量阈值须在 1~10000 之间。"),
        "consecutive": (1, 10, "连续命中防抖次数须在 1~10 之间。"),
        "retention_days": (1, 30, "监控样本保留天数须在 1~30 天之间。"),
    }
    for key, (lo, hi, msg) in bounds.items():
        if key in body:
            try:
                val = int(body[key])
            except (TypeError, ValueError):
                raise AlertError(msg) from None
            if not lo <= val <= hi:
                raise AlertError(msg)
            cfg[key] = val
    if "silent_start" in body:
        cfg["silent_start"] = _hhmm(str(body["silent_start"] or "").strip())
    if "silent_end" in body:
        cfg["silent_end"] = _hhmm(str(body["silent_end"] or "").strip())
    db.execute("REPLACE INTO settings VALUES('config', ?)", (json.dumps(cfg, ensure_ascii=False),))
    return cfg


def in_silent_window(cfg, now=None):
    s, e = cfg.get("silent_start", ""), cfg.get("silent_end", "")
    if not s or not e or s == e:
        return False
    cur = time.strftime("%H:%M", time.localtime(now or time.time()))
    return (s <= cur < e) if s < e else (cur >= s or cur < e)


def _signed_url(webhook, secret):
    if not secret:
        return webhook
    ts = str(int(time.time() * 1000))
    string_to_sign = f"{ts}\n{secret}".encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), string_to_sign, hashlib.sha256).digest()
    sign = urllib.parse.quote_plus(base64.b64encode(digest))
    sep = "&" if "?" in webhook else "?"
    return f"{webhook}{sep}timestamp={ts}&sign={sign}"


def send_dingtalk(webhook, secret, title, markdown_text):
    if not webhook:
        raise AlertError("请先填写钉钉机器人 Webhook 地址。")
    url = _signed_url(webhook, secret)
    body = json.dumps({
        "msgtype": "markdown",
        "markdown": {"title": title, "text": markdown_text},
    }, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json; charset=utf-8"})
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.URLError as exc:
        raise AlertError(f"钉钉请求失败：{exc.reason}") from None
    except TimeoutError:
        raise AlertError("钉钉请求超时，请检查容器出网或代理设置。") from None
    try:
        res = json.loads(raw)
    except ValueError:
        raise AlertError(f"钉钉返回非 JSON 响应：{raw[:120]}") from None
    if res.get("errcode") != 0:
        raise AlertError(f"钉钉接口报错（{res.get('errcode')}）：{res.get('errmsg', '未知错误')}")
    return res


def test_dingtalk(db, body):
    cfg = get_settings(db)
    webhook = str(body.get("dingtalk_webhook") or cfg["dingtalk_webhook"]).strip()
    secret = str(body.get("dingtalk_secret") if "dingtalk_secret" in body else cfg["dingtalk_secret"]).strip()
    if not webhook:
        raise AlertError("请先填写钉钉机器人 Webhook 地址。")
    now_str = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
    text = (
        "### DB Console 告警测试\n\n"
        "- **状态**：钉钉通知通道连接正常\n"
        f"- **时间**：{now_str}\n"
        "- **说明**：后续触发或恢复数据库告警时将自动推送到此群。"
    )
    send_dingtalk(webhook, secret, "DB Console 告警测试", text)
    return {"ok": True, "message": "测试消息已发送到钉钉群。"}


def _format_event(ev):
    rule_name = RULES.get(ev["rule"], (ev["rule"], ev["severity"]))[0]
    tag = "【告警触发】" if ev["action"] == "firing" else "【告警恢复】"
    level = "严重" if ev["severity"] == "critical" else "警告"
    ts = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ev["created"]))
    title = f"{tag}{ev['target']} · {rule_name}"
    text = (
        f"### {tag}{rule_name}\n\n"
        f"- **级别**：{level}\n"
        f"- **对象**：{ev['target']}\n"
        f"- **当前值**：{ev['value']}\n"
        f"- **详情**：{ev['message']}\n"
        f"- **时间**：{ts}"
    )
    return title, text


def _dispatch_async(cfg, events):
    if not events or not cfg.get("dingtalk_enabled") or not cfg.get("dingtalk_webhook"):
        return
    if in_silent_window(cfg):
        return
    webhook, secret = cfg["dingtalk_webhook"], cfg.get("dingtalk_secret", "")

    def worker():
        for ev in events:
            try:
                title, text = _format_event(ev)
                send_dingtalk(webhook, secret, title, text)
            except Exception:
                pass

    threading.Thread(target=worker, daemon=True).start()


def _apply_check(db, cfg, now, key, host, uid, target, rule, triggered, message, value):
    severity = RULES[rule][1]
    threshold = max(1, int(cfg.get("consecutive", 2)))
    row = db.execute("SELECT status, hits, first_at FROM alert_states WHERE id=?", (key,)).fetchone()
    prev_status, prev_hits, first_at = row if row else ("ok", 0, now)
    notify_on = bool(cfg.get("dingtalk_enabled") and cfg.get("dingtalk_webhook") and not in_silent_window(cfg, now))
    if triggered:
        hits = prev_hits + 1
        if prev_status == "firing":
            db.execute(
                "UPDATE alert_states SET target=?, message=?, value=?, hits=?, last_at=? WHERE id=?",
                (target, message, value, hits, now, key),
            )
            return None
        if hits >= threshold:
            db.execute(
                "REPLACE INTO alert_states VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)",
                (key, host, uid, target, rule, severity, "firing", hits, message, value, now, now),
            )
            ev = {
                "created": now, "host": host, "uid": uid, "target": target, "rule": rule,
                "severity": severity, "action": "firing", "message": message, "value": value,
                "notified": 1 if notify_on else 0,
            }
            db.execute(
                "INSERT INTO alert_events(created,host,uid,target,rule,severity,action,message,value,notified) "
                "VALUES(?,?,?,?,?,?,?,?,?,?)",
                (ev["created"], host, uid, target, rule, severity, "firing", message, value, ev["notified"]),
            )
            return ev
        db.execute(
            "REPLACE INTO alert_states VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)",
            (key, host, uid, target, rule, severity, "pending", hits, message, value, first_at if row else now, now),
        )
        return None
    if prev_status == "firing":
        db.execute(
            "UPDATE alert_states SET status='ok', hits=0, message=?, value=?, last_at=?, resolved_at=? WHERE id=?",
            (message, value, now, now, key),
        )
        ev = {
            "created": now, "host": host, "uid": uid, "target": target, "rule": rule,
            "severity": severity, "action": "resolved", "message": message, "value": value,
            "notified": 1 if notify_on else 0,
        }
        db.execute(
            "INSERT INTO alert_events(created,host,uid,target,rule,severity,action,message,value,notified) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)",
            (ev["created"], host, uid, target, rule, severity, "resolved", message, value, ev["notified"]),
        )
        return ev
    if row and prev_hits > 0:
        db.execute("UPDATE alert_states SET status='ok', hits=0, last_at=? WHERE id=?", (now, key))
    return None


def evaluate_report(db, report, prev_payload, now):
    cfg = get_settings(db)
    hid = report["id"]
    hname = report.get("hostname") or hid[:8]
    hip = report.get("ip") or ""
    host_label = f"{hname} ({hip})" if hip else hname
    events = []

    # 1. Host online -> clear host_offline if firing
    ev = _apply_check(db, cfg, now, f"host:{hid}:host_offline", hid, "", host_label, "host_offline", False, "主机已恢复上报", "在线")
    if ev:
        events.append(ev)

    # 2. Disk usage (max across disks)
    disks = report.get("disks") or []
    worst_disk = max(disks, key=lambda d: float(d.get("percent") or 0), default=None)
    if worst_disk is not None:
        pct = float(worst_disk.get("percent") or 0)
        path = worst_disk.get("path") or "/"
        trig = pct >= cfg["disk_pct"]
        msg = f"挂载点 {path} 使用率 {pct:.1f}%（阈值 {cfg['disk_pct']}%）"
        ev = _apply_check(db, cfg, now, f"host:{hid}:disk_high", hid, "", host_label, "disk_high", trig, msg, f"{pct:.1f}%")
        if ev:
            events.append(ev)

    prev_map = {}
    if prev_payload:
        try:
            for pi in json.loads(prev_payload).get("instances") or []:
                if pi.get("uid"):
                    prev_map[pi["uid"]] = pi
        except ValueError:
            pass

    active_uids = set()
    for inst in report.get("instances") or []:
        uid = inst.get("uid") or ""
        if uid:
            active_uids.add(uid)
        ep = assets.endpoint(inst) or str(inst.get("port") or "")
        target = f"{hname} ({hip}:{ep})" if hip and ep else (f"{hname}:{ep}" if ep else host_label)
        tkey = uid or f"{hid}:{ep}"

        # 3. Collect error
        err = inst.get("error") or ""
        ev = _apply_check(
            db, cfg, now, f"{tkey}:collect_error", hid, uid, target, "collect_error",
            bool(err), err or "采集已恢复正常", "采集失败" if err else "正常",
        )
        if ev:
            events.append(ev)
        if err:
            continue

        # 4. Connection usage
        st = inst.get("status") or {}
        conn = st.get("Threads_connected")
        max_c = inst.get("max_connections")
        if isinstance(conn, (int, float)) and isinstance(max_c, (int, float)) and max_c > 0:
            pct = 100.0 * conn / max_c
            trig = pct >= cfg["conn_pct"]
            msg = f"当前连接 {int(conn)} / {int(max_c)}（{pct:.1f}%，阈值 {cfg['conn_pct']}%）"
            ev = _apply_check(db, cfg, now, f"{tkey}:conn_high", hid, uid, target, "conn_high", trig, msg, f"{pct:.1f}%")
            if ev:
                events.append(ev)

        # 5. Replication broken / lag
        reps = inst.get("replication") if isinstance(inst.get("replication"), list) else []
        broken = [
            c for c in reps
            if (c.get("io") != "Yes" or c.get("sql") != "Yes")
            and not (c.get("io") == "No" and c.get("sql") == "No"
                     and (c.get("io_errno") in (0, "0", None)) and (c.get("sql_errno") in (0, "0", None)))
        ]
        if broken:
            c0 = broken[0]
            msg = f"通道 {c0.get('name') or 'default'} 异常（IO={c0.get('io')}, SQL={c0.get('sql')}, err={c0.get('io_errno')}/{c0.get('sql_errno')}）"
            ev = _apply_check(db, cfg, now, f"{tkey}:repl_broken", hid, uid, target, "repl_broken", True, msg, "复制中断")
        else:
            ev = _apply_check(db, cfg, now, f"{tkey}:repl_broken", hid, uid, target, "repl_broken", False, "主从复制状态正常", "正常")
        if ev:
            events.append(ev)

        lags = [float(c["lag"]) for c in reps if c.get("io") == "Yes" and c.get("sql") == "Yes" and isinstance(c.get("lag"), (int, float))]
        max_lag = max(lags, default=0.0)
        trig_lag = bool(lags) and max_lag >= cfg["repl_lag_sec"]
        ev = _apply_check(
            db, cfg, now, f"{tkey}:repl_lag", hid, uid, target, "repl_lag",
            trig_lag, f"复制延迟 {int(max_lag)} 秒（阈值 {cfg['repl_lag_sec']} 秒）", f"{int(max_lag)}s",
        )
        if ev:
            events.append(ev)

        # 6. InnoDB deadlocks delta
        cur_dl = st.get("Innodb_deadlocks")
        prev_dl = ((prev_map.get(uid) or {}).get("status") or {}).get("Innodb_deadlocks")
        if isinstance(cur_dl, (int, float)) and isinstance(prev_dl, (int, float)) and cur_dl >= prev_dl:
            delta = int(cur_dl - prev_dl)
            trig_dl = delta >= cfg["deadlock_delta"]
            ev = _apply_check(
                db, cfg, now, f"{tkey}:deadlock_spike", hid, uid, target, "deadlock_spike",
                trig_dl, f"本周期新增死锁 {delta} 次（阈值 {cfg['deadlock_delta']} 次）", f"+{delta}",
            )
            if ev:
                events.append(ev)

    for sid, suid in db.execute("SELECT id, uid FROM alert_states WHERE host=? AND uid!=''", (hid,)).fetchall():
        if suid not in active_uids:
            db.execute("DELETE FROM alert_states WHERE id=?", (sid,))
    db.execute("DELETE FROM alert_events WHERE created < ?", (now - 30 * 86400,))
    return cfg, events


def evaluate_offline(db, now):
    cfg = get_settings(db)
    limit = max(60, int(cfg.get("offline_minutes", 3)) * 60)
    events = []
    alive_hosts = set()
    for hid, seen, raw in db.execute("SELECT id, seen, payload FROM hosts").fetchall():
        alive_hosts.add(hid)
        data = json.loads(raw)
        hname = data.get("hostname") or hid[:8]
        hip = data.get("ip") or ""
        label = f"{hname} ({hip})" if hip else hname
        gap = now - seen
        if gap >= limit:
            mins = gap // 60
            ev = _apply_check(
                db, cfg, now, f"host:{hid}:host_offline", hid, "", label, "host_offline",
                True, f"主机已超过 {mins} 分钟未上报（阈值 {cfg['offline_minutes']} 分钟）", f"{mins} 分钟",
            )
            if ev:
                events.append(ev)
    # Clean states belonging to removed hosts
    for (sid, shost) in db.execute("SELECT id, host FROM alert_states").fetchall():
        if shost not in alive_hosts:
            db.execute("DELETE FROM alert_states WHERE id=?", (sid,))
    return cfg, events


def notify(cfg, events):
    _dispatch_async(cfg, events)


def snapshot(db, now):
    cfg = get_settings(db)
    active = []
    for row in db.execute(
        "SELECT id,host,uid,target,rule,severity,hits,message,value,first_at,last_at "
        "FROM alert_states WHERE status='firing' ORDER BY severity='critical' DESC, first_at DESC"
    ).fetchall():
        rule = row[4]
        active.append({
            "id": row[0], "host": row[1], "uid": row[2], "target": row[3],
            "rule": rule, "rule_name": RULES.get(rule, (rule, row[5]))[0],
            "severity": row[5], "hits": row[6], "message": row[7], "value": row[8],
            "first_at": row[9], "last_at": row[10],
        })
    history = []
    for row in db.execute(
        "SELECT id,created,host,uid,target,rule,severity,action,message,value,notified "
        "FROM alert_events ORDER BY id DESC LIMIT 200"
    ).fetchall():
        rule = row[5]
        history.append({
            "id": row[0], "created": row[1], "host": row[2], "uid": row[3], "target": row[4],
            "rule": rule, "rule_name": RULES.get(rule, (rule, row[6]))[0],
            "severity": row[6], "action": row[7], "message": row[8], "value": row[9],
            "notified": bool(row[10]),
        })
    crit = sum(1 for a in active if a["severity"] == "critical")
    warn = len(active) - crit
    return cfg, [], {
        "active": active,
        "events": history,
        "summary": {"firing": len(active), "critical": crit, "warning": warn},
    }


def offline_loop(db_path):
    while True:
        time.sleep(30)
        try:
            now = int(time.time())
            with closing(sqlite3.connect(db_path)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                cfg, events = evaluate_offline(db, now)
            notify(cfg, events)
        except Exception:
            pass
