import json
import sqlite3
import unittest

import alerts
import assets
import backup


class BackupTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE hosts (id TEXT PRIMARY KEY, seen INTEGER, payload TEXT)")
        assets.setup(self.db)
        alerts.setup(self.db)
        backup.setup(self.db)
        self.now = 1797400000
        self.hid = "a" * 32
        report = {
            "id": self.hid, "hostname": "db-bk", "ip": "10.0.30.220",
            "features": ["slow_log", "inspect_v2", "backup_v1"],
            "nas_mounts": [{"path": "/mnt/smb", "fstype": "cifs", "free": 100 << 30, "total": 200 << 30}],
            "instances": [{"port": 3306, "server_uuid": "22222222-2222-2222-2222-222222222222"}],
        }
        assets.register(self.db, report, self.now)
        self.uid = report["instances"][0]["uid"]
        self.db.execute("INSERT INTO hosts VALUES(?,?,?)", (self.hid, self.now, json.dumps(report)))

    def test_policy_validation_and_xtrabackup_engine(self):
        with self.assertRaises(backup.BackupError):
            backup.save_policy(self.db, {"uid": self.uid, "engine": "unknown_engine", "nas_dir": "/mnt/smb/bk"}, self.now)
        with self.assertRaises(backup.BackupError):
            backup.save_policy(self.db, {"uid": self.uid, "nas_dir": "relative/path"}, self.now)
        xb = backup.save_policy(self.db, {
            "uid": self.uid, "enabled": True, "engine": "xtrabackup",
            "schedule_time": "03:00", "nas_dir": "/mnt/smb/mysql-backup/", "retain_days": 7,
        }, self.now)
        self.assertEqual(xb["engine"], "xtrabackup")
        pol = backup.save_policy(self.db, {
            "uid": self.uid, "enabled": True, "engine": "mysqldump",
            "schedule_time": "02:30", "nas_dir": "/mnt/smb/mysql-backup/", "retain_days": 7,
        }, self.now)
        self.assertEqual(pol["nas_dir"], "/mnt/smb/mysql-backup")
        self.assertTrue(pol["enabled"])

    def test_nas_subdirectory(self):
        pol = backup.save_policy(self.db, {"uid": self.uid, "enabled": True}, self.now)
        self.assertEqual(pol["nas_dir"], "/mnt/smb/backup_mysql")
        for path in ("/mnt/smb", "/mnt/smb/", "/mnt/smb2/data", "/mnt/smb/../tmp", "/mnt/smb/.", "/tmp"):
            with self.subTest(path=path), self.assertRaises(backup.BackupError):
                backup.save_policy(self.db, {"uid": self.uid, "nas_dir": path}, self.now)
        mounts = {"nas_mounts": [{"path": "/mnt/smb"}, {"path": "/mnt/nas2"}]}
        self.assertEqual(backup.validate_nas_dir(mounts, "/mnt/nas2/data/"), "/mnt/nas2/data")
        report = json.loads(self.db.execute("SELECT payload FROM hosts").fetchone()[0])
        report["nas_mounts"] = []
        self.db.execute("UPDATE hosts SET payload=?", (json.dumps(report),))
        with self.assertRaises(backup.BackupError):
            backup.trigger_manual(self.db, {"uid": self.uid}, self.now)
        pol["enabled"] = False
        self.assertFalse(backup.save_policy(self.db, pol, self.now)["enabled"])

    def test_manual_trigger_sync_report_and_overview(self):
        backup.save_policy(self.db, {
            "uid": self.uid, "enabled": True, "schedule_time": "02:30",
            "nas_dir": "/mnt/smb/mysql-backup", "retain_days": 7,
        }, self.now)
        run = backup.trigger_manual(self.db, {"uid": self.uid}, self.now)
        self.assertEqual(run["status"], "queued")
        sync = backup.agent_handle(self.db, {"host": self.hid, "action": "sync"}, self.now + 5)
        self.assertEqual(len(sync["policies"]), 1)
        self.assertIsNotNone(sync["trigger"])
        self.assertEqual(sync["trigger"]["id"], run["id"])
        backup.agent_handle(self.db, {
            "host": self.hid, "action": "report", "id": run["id"], "uid": self.uid,
            "target": "db-bk (10.0.30.220:3306)", "trigger": "manual", "engine": "mysqldump",
            "status": "success", "file_path": "/mnt/smb/mysql-backup/db-bk_10.0.30.220_3306/a.sql.gz",
            "file_size": 1048576, "duration": 12, "started_at": self.now, "finished_at": self.now + 12,
        }, self.now + 12)
        ov = backup.overview(self.db, self.now + 15)
        self.assertEqual(ov["report"]["enabled_plans"], 1)
        self.assertEqual(ov["report"]["today_success"], 1)
        self.assertEqual(ov["report"]["success_rate_7d"], 100.0)
        self.assertEqual(ov["report"]["bytes_7d"], 1048576)

    def test_summary_counts_all_runs_since_midnight(self):
        midnight = (self.now + 28800) // 86400 * 86400 - 28800
        self.db.executemany(
            "INSERT INTO backup_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [(str(i), self.hid, self.uid, 'db-bk', 'manual', 'mysqldump', 'success',
              '', 10, 1, midnight + i, midnight + i + 1, '', '') for i in range(-1, 205)])
        data = backup.overview(self.db, midnight + 300)
        self.assertEqual(len(data['runs']), 200)
        self.assertEqual(data['report']['today_success'], 205)
        self.assertEqual(data['report']['daily'][-2]['success'], 1)
        self.assertEqual(data['report']['bytes_7d'], 2060)


    def test_xtrabackup_version_strict_check(self):
        pkgs = {
            "2.4": {"series": "2.4", "version": "2.4.29", "tuple": (2, 4, 29), "name": "percona-xtrabackup-2.4.29.tar.gz"},
            "8.0": {"series": "8.0", "version": "8.0.14", "tuple": (8, 0, 14), "name": "percona-xtrabackup-8.0.14.tar.gz"},
        }
        c57 = backup.xtrabackup_check("5.7.30-log", "", pkgs)
        self.assertFalse(c57["ok"])
        self.assertEqual(c57["required_series"], "2.4")
        self.assertTrue(c57["package_compatible"])

        c57_ok = backup.xtrabackup_check("5.7.30-log", "2.4.29", pkgs)
        self.assertTrue(c57_ok["ok"])

        c80_old_pkg = backup.xtrabackup_check("8.0.18", "", pkgs)
        self.assertFalse(c80_old_pkg["ok"])
        self.assertEqual(c80_old_pkg["required_series"], "8.0")
        self.assertFalse(c80_old_pkg["package_compatible"])
        self.assertIn("8.0.14", c80_old_pkg["package_warning"])

        pkgs_new = dict(pkgs, **{"8.0": {"series": "8.0", "version": "8.0.35", "tuple": (8, 0, 35), "name": "percona-xtrabackup-8.0.35.tar.gz"}})
        c80_new = backup.xtrabackup_check("8.0.18", "", pkgs_new)
        self.assertTrue(c80_new["package_compatible"])

        c80_mismatch = backup.xtrabackup_check("8.0.18", "2.4.29", pkgs_new)
        self.assertFalse(c80_mismatch["ok"])
        self.assertEqual(c80_mismatch["status"], "mismatch")
