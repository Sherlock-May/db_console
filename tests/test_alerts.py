import json
import sqlite3
import unittest

import alerts


class AlertsTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE hosts (id TEXT PRIMARY KEY, seen INTEGER, payload TEXT)")
        alerts.setup(self.db)

    def test_settings_validation_and_persistence(self):
        cfg = alerts.save_settings(self.db, {
            "dingtalk_enabled": True,
            "dingtalk_webhook": "https://oapi.dingtalk.com/robot/send?access_token=abc",
            "dingtalk_secret": "SEC123",
            "conn_pct": 75,
            "disk_pct": 90,
            "consecutive": 2,
            "silent_start": "01:00",
            "silent_end": "05:00",
        })
        self.assertTrue(cfg["dingtalk_enabled"])
        self.assertEqual(alerts.get_settings(self.db)["conn_pct"], 75)
        with self.assertRaises(alerts.AlertError):
            alerts.save_settings(self.db, {"dingtalk_webhook": "ftp://bad"})
        with self.assertRaises(alerts.AlertError):
            alerts.save_settings(self.db, {"silent_start": "25:99"})

    def test_debounce_firing_and_recovery(self):
        alerts.save_settings(self.db, {"conn_pct": 80, "disk_pct": 85, "consecutive": 2})
        hid = "a" * 32
        report_high = {
            "id": hid, "hostname": "db-01", "ip": "10.0.0.1",
            "disks": [{"path": "/", "percent": 90.0}],
            "instances": [{"uid": "u1", "port": 3306, "max_connections": 100,
                           "status": {"Threads_connected": 85, "Innodb_deadlocks": 0}}],
        }
        # First hit: pending only (consecutive=2)
        _, ev1 = alerts.evaluate_report(self.db, report_high, None, 1000)
        self.assertEqual(ev1, [])
        # Second hit: firing
        _, ev2 = alerts.evaluate_report(self.db, report_high, json.dumps(report_high), 1060)
        rules = {e["rule"] for e in ev2}
        self.assertEqual(rules, {"disk_high", "conn_high"})
        self.assertTrue(all(e["action"] == "firing" for e in ev2))
        # Third hit while firing: no duplicate notification
        _, ev3 = alerts.evaluate_report(self.db, report_high, json.dumps(report_high), 1120)
        self.assertEqual(ev3, [])
        # Recovery
        report_ok = {
            "id": hid, "hostname": "db-01", "ip": "10.0.0.1",
            "disks": [{"path": "/", "percent": 50.0}],
            "instances": [{"uid": "u1", "port": 3306, "max_connections": 100,
                           "status": {"Threads_connected": 20, "Innodb_deadlocks": 0}}],
        }
        _, ev4 = alerts.evaluate_report(self.db, report_ok, json.dumps(report_high), 1180)
        self.assertEqual({e["rule"] for e in ev4}, {"disk_high", "conn_high"})
        self.assertTrue(all(e["action"] == "resolved" for e in ev4))

    def test_offline_detection(self):
        alerts.save_settings(self.db, {"offline_minutes": 3, "consecutive": 2})
        hid = "b" * 32
        self.db.execute("INSERT INTO hosts VALUES(?,?,?)", (hid, 1000, json.dumps({"hostname": "db-02", "ip": "10.0.0.2"})))
        # Repeated read-only snapshot calls must not advance debounce hits
        for _ in range(3):
            _, evs0, snap0 = alerts.snapshot(self.db, 1300)
            self.assertEqual(evs0, [])
            self.assertEqual(snap0["summary"]["firing"], 0)
        # Background offline_loop calls evaluate_offline twice -> fires on 2nd hit
        _, evs1 = alerts.evaluate_offline(self.db, 1300)
        self.assertEqual(evs1, [])
        _, evs2 = alerts.evaluate_offline(self.db, 1330)
        self.assertEqual(len(evs2), 1)
        self.assertEqual(evs2[0]["rule"], "host_offline")
        _, _, snap = alerts.snapshot(self.db, 1330)
        self.assertEqual(snap["summary"]["firing"], 1)

    def test_signed_url(self):
        url = alerts._signed_url("https://oapi.dingtalk.com/robot/send?access_token=tok", "SECtest")
        self.assertIn("&timestamp=", url)
        self.assertIn("&sign=", url)
