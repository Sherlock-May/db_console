import json
import sqlite3
import unittest
import assets
import slow


class Assets(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.host = "a" * 32
        self.report = {"id": self.host, "instances": [{"port": 3306}, {"port": 6606}],
                       "features": ["slow_log", "inspect_v2"]}
        self.db.execute("CREATE TABLE hosts (id TEXT PRIMARY KEY, seen INTEGER, payload TEXT)")
        self.db.execute("INSERT INTO hosts VALUES(?,?,?)", (self.host, 100, json.dumps(self.report)))
        assets.setup(self.db)
        assets.setup(self.db)
        slow.setup(self.db)
        self.db.commit()

    def uid(self, port):
        return self.db.execute("SELECT uid FROM instances WHERE endpoint=? AND active=1", (str(port),)).fetchone()[0]

    def test_upgrade_and_replacement(self):
        uid = self.uid(3306)
        assets.update(self.db, {"ids": [uid], "metadata": {"business": "CRM"}})
        self.report["instances"][0]["server_uuid"] = "first"
        assets.register(self.db, self.report, 101)
        self.assertEqual(self.uid(3306), uid)
        self.report["instances"][0]["port"] = 3307
        assets.register(self.db, self.report, 102)
        self.assertEqual(self.uid(3307), uid)
        self.report["instances"][0]["server_uuid"] = "next"
        assets.register(self.db, self.report, 103)
        self.assertNotEqual(self.uid(3307), uid)
        rows = assets.catalog(self.db, [(103, json.dumps(self.report))])
        self.assertEqual(rows[0]["instances"][0]["meta"], {})

    def test_conflict(self):
        for item in self.report["instances"]:
            item["server_uuid"] = "duplicate"
        assets.register(self.db, self.report, 102)
        self.assertTrue(all(i["identity_error"] for i in self.report["instances"]))

    def test_atomic_batch(self):
        with self.assertRaises(assets.AssetError), self.db:
            assets.update(self.db, {"ids": [self.uid(3306), "missing"], "metadata": {"owner": "x"}})
        self.assertEqual(self.db.execute("SELECT count(*) FROM instance_metadata").fetchone()[0], 0)

    def test_target(self):
        job = {"host": self.host, "instance": "6606", "action": "sessions", "uid": self.uid(3306)}
        with self.assertRaises(slow.SlowError):
            slow.requested(self.db, job, 103)
        job["uid"] = self.uid(6606)
        slow.requested(self.db, job, 103)
        claim = slow.agent(self.db, {"action": "poll", "host": self.host}, 104)
        self.assertEqual(claim["job"]["instance"], "6606")

    def test_snapshots_bounded(self):
        uid = self.uid(3306)
        for n in range(4):
            req = {"action": "digest", "host": self.host, "instance": "3306", "uid": uid}
            job = slow.requested(self.db, req, 110+n)
            slow.agent(self.db, {"host": self.host, "action": "poll"}, 110+n)
            slow.agent(self.db, {"host": self.host, "action": "finish", "id": job["id"],
                                 "result": {"n": n}}, 110+n)
        self.assertEqual(self.db.execute("SELECT count(*) FROM slow_jobs").fetchone()[0], 2)

    def test_monitor_evidence(self):
        from evidence import counters
        self.db.execute("CREATE TABLE samples (id TEXT, seen INTEGER, payload TEXT)")
        uid = self.uid(3306)
        for at in [60, 120]:
            data = {"instances": [{"uid": uid, "status": {"Uptime": at,
                    "Innodb_buffer_pool_reads": at, "Innodb_buffer_pool_read_requests": at*100}}]}
            self.db.execute("INSERT INTO samples VALUES(?,?,?)", (self.host, at, json.dumps(data)))
        self.assertEqual(counters(self.db, self.host, uid, 90)["hit"], 99)
        self.assertIsNone(counters(self.db, self.host, "other", 90))
