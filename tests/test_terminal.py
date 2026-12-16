import sqlite3
import unittest

import terminal
from terminal import Denied


class Terminal(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)")
        terminal.setup(self.db)
        self.uid = "c" * 32
        self.db.execute("CREATE TABLE hosts(id TEXT, payload TEXT, seen INTEGER)")
        self.db.execute("CREATE TABLE instances(uid TEXT, host TEXT, uuid TEXT, active INTEGER, endpoint TEXT)")
        self.db.execute("CREATE TABLE instance_metadata(uid TEXT, payload TEXT)")
        self.db.execute("INSERT INTO hosts VALUES('h', '{\"ip\":\"10.1.2.3\"}', unixepoch())")
        self.db.execute("INSERT INTO instances VALUES(?, 'h', '', 1, '3306')", (self.uid,))
        self.db.commit()

    def test_target_info_and_missing(self):
        ip, ep, _, _ = terminal.target_info(self.db, self.uid)
        self.assertEqual((ip, ep), ("10.1.2.3", "3306"))
        with self.assertRaises(Denied):
            terminal.target_info(self.db, "0" * 32)

    def test_invalid_action_and_connect(self):
        with self.assertRaises(Denied):
            terminal.handle(self.db, {"action": "unknown", "uid": self.uid})
        with self.assertRaises(Denied):
            terminal.handle(self.db, {"action": "connect", "uid": self.uid, "account": "", "password": ""})
