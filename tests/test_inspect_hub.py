import json
import sqlite3
import unittest

import assets
import inspect_hub
import slow


class InspectHubTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE hosts (id TEXT PRIMARY KEY, seen INTEGER, payload TEXT)")
        assets.setup(self.db)
        slow.setup(self.db)

    def test_summary_aggregates_live_and_snapshots(self):
        now = 10000
        hid = "a" * 32
        report = {
            "id": hid, "hostname": "db-test", "ip": "10.0.0.8",
            "features": ["slow_log", "inspect_v2"],
            "memory": {"total": 8 * 1024**3},
            "instances": [{
                "port": 3306, "server_uuid": "11111111-1111-1111-1111-111111111111",
                "slow_query_log": "OFF", "status": {"Threads_connected": 10},
            }],
        }
        assets.register(self.db, report, now)
        uid = report["instances"][0]["uid"]
        self.db.execute("INSERT INTO hosts VALUES(?,?,?)", (hid, now, json.dumps(report)))
        ov = {"variables": {"character_set_server": "utf8", "binlog_format": "STATEMENT"}}
        sp = {"no_pk": [{"table_name": "t1"}], "non_innodb": [], "unused_indexes": [{"index_name": "idx1"}]}
        for kind, res in (("overview", ov), ("space", sp)):
            jid = f"j-{kind}"
            self.db.execute(
                "INSERT INTO slow_jobs VALUES(?,?,?,?,NULL,NULL,?,?, 'done','已完成',?)",
                (jid, hid, "3306", kind, now, now + 60, json.dumps(res)),
            )
            self.db.execute("INSERT INTO job_targets VALUES(?,?,?)", (jid, uid, "11111111-1111-1111-1111-111111111111"))
        data = inspect_hub.summary(self.db, now=now + 10)
        titles = [f["title"] for f in data["findings"]]
        self.assertIn("慢查询日志未开启", titles)
        self.assertIn("binlog_format 非 ROW", titles)
        self.assertIn("默认字符集非 utf8mb4", titles)
        self.assertIn("存在 1 张无主键表", titles)
        self.assertIn("发现 1 个未用二级索引", titles)
        self.assertEqual(data["summary"]["instances"], 1)
