import json
import sqlite3
import unittest

import slow


class SlowJobs(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE hosts (id TEXT PRIMARY KEY, seen INTEGER, payload TEXT)")
        slow.setup(self.db)
        self.now = 1795400000
        self.host = "a" * 32
        self.db.execute("INSERT INTO hosts VALUES (?,?,?)", (
            self.host, self.now, json.dumps({"features": ["slow_log"], "instances": [{"port": 6606}]})))

    def start(self, action="start"):
        return slow.requested(self.db, {"action": action, "host": self.host, "instance": "6606",
                                       "start": self.now - 60, "end": self.now}, self.now)

    def test_status_separate_from_analysis_and_cached(self):
        status = self.start("status")
        self.assertEqual(self.start("status")["id"], status["id"])
        with self.assertRaises(slow.SlowError):
            self.start()
        claimed = slow.agent(self.db, {"action": "poll", "host": self.host}, self.now)
        self.assertEqual(claimed["job"]["kind"], "status")
        slow.agent(self.db, {"action": "finish", "host": self.host, "id": status["id"],
                            "result": {"config": {"enabled": "off"}}}, self.now)
        self.assertEqual(slow.public(self.db, status["id"])["state"], "done")
        self.assertEqual(self.start()["kind"], "start")

    def test_host_binding_cancel_timeout(self):
        job = self.start()
        other = "b" * 32
        self.assertIsNone(slow.agent(self.db, {"action": "poll", "host": other}, self.now)["job"])
        slow.agent(self.db, {"action": "poll", "host": self.host}, self.now)
        self.assertTrue(slow.agent(self.db, {"action": "finish", "host": other,
                                            "id": job["id"], "result": {}}, self.now)["stop"])
        cancelled = slow.requested(self.db, {"action": "cancel", "id": job["id"]}, self.now)
        self.assertEqual(cancelled["state"], "cancelled")
        self.assertTrue(slow.agent(self.db, {"action": "finish", "host": self.host,
                                            "id": job["id"], "result": {}}, self.now)["stop"])
        delayed = self.start()
        slow.expire(self.db, self.now + 86)
        self.assertEqual(slow.public(self.db, delayed["id"])["state"], "timeout")

    def test_enforces_target_and_time_scope(self):
        for start, instance in [(self.now + 5, "6606"), (self.now - 60, "3306"),
                                (self.now - 9 * 86400, "6606")]:
            with self.assertRaises(slow.SlowError):
                slow.requested(self.db, {"action": "start", "host": self.host, "instance": instance,
                                         "start": start, "end": self.now}, self.now)


if __name__ == "__main__":
    unittest.main()
