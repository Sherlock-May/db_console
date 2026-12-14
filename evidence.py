"""Correlate a representative slow query with nearby historical counters."""
import json


def correlate(db, host, uid, result):
    cache = {}
    for group in result.get("groups", [])[:20]:
        at = group.get("representative_at")
        if type(at) is not int or not uid:
            continue
        if at not in cache:
            cache[at] = counters(db, host, uid, at)
        group["resources"] = cache[at]


def counters(db, host, uid, at):
    rows = []
    for seen, payload in db.execute(
            "SELECT seen,payload FROM samples WHERE id=? AND seen BETWEEN ? AND ? ORDER BY seen",
            (host, at - 105, at + 105)):
        sample = json.loads(payload)
        item = next((i for i in sample["instances"] if i.get("uid") == uid), None)
        if item and item.get("status"):
            rows.append((seen, sample, item["status"]))
    for (start, _, before), (end, sample, after) in zip(rows, rows[1:]):
        if not start <= at <= end or end - start > 105:
            continue

        def change(key):
            a, b = before.get(key), after.get(key)
            if isinstance(a, (int, float)) and isinstance(b, (int, float)) and b >= a:
                return b - a

        if not change("Uptime"):
            continue
        data = {"start": start, "end": end, "cpu": sample.get("cpu"),
                "wait_ms": change("Innodb_row_lock_time"), "redo_waits": change("Innodb_log_waits"),
                "running": after.get("Threads_running")}
        requests = change("Innodb_buffer_pool_read_requests")
        reads = change("Innodb_buffer_pool_reads")
        if requests and reads is not None and reads <= requests:
            data["hit"] = round(100 * (1 - reads / requests), 3)
        return data
    return None
