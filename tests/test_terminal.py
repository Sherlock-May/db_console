import base64
import json
import os
import sqlite3
import unittest
from unittest.mock import patch

import auth
import terminal
from sqlpolicy import classify, Denied


class Terminal(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)")
        auth.setup(self.db)
        self.uid = "c"*32
        self.db.execute("CREATE TABLE hosts(id TEXT, payload TEXT, seen INTEGER)")
        self.db.execute("CREATE TABLE instances(uid TEXT, host TEXT, uuid TEXT, active INTEGER, endpoint TEXT)")
        self.db.execute("CREATE TABLE instance_metadata(uid TEXT,payload TEXT)")
        self.db.execute("INSERT INTO hosts VALUES('h','{}',unixepoch())")
        self.db.execute("INSERT INTO instances VALUES(?,'h','',1,'3306')", (self.uid,))
        self.db.commit()
        self.token = self.call("init", name="admin", secret="fixture-long")["token"]
        self.addCleanup(self.close_links)

    def close_links(self):
        for key, link in list(terminal.links.items()):
            if link.uid == self.uid:
                terminal.links.pop(key).abort()

    def call(self, action, **data):
        return terminal.handle(self.db, dict(action=action,uid=self.uid,**data), getattr(self, "token", ""))

    def test_classification(self):
        for sql in ["SELECT VERSION(), DATABASE()", "SELECT 1", "WITH a AS (SELECT 1) SELECT * FROM a", "SHOW TABLES", "USE lab",
                    "EXPLAIN SELECT * FROM t", "SELECT COUNT(*) FROM t"]:
            self.assertEqual(classify(sql)[1],"read",sql)
        for sql in ["DELETE FROM t","UPDATE t SET v=2","ALTER TABLE t ADD n INT", "DROP TABLE t","TRUNCATE TABLE t"]:
            self.assertEqual(classify(sql)[1],"high",sql)
        for sql in ["REPLACE INTO t VALUES(2)","DELETE FROM t WHERE id=1","UPDATE t SET v=2 WHERE id=1"]:
            self.assertEqual(classify(sql)[1],"write",sql)
        for sql in ["SET GLOBAL a=1","EXPLAIN ANALYZE SELECT 1","DROP DATABASE lab","CALL proc()",
                    "SELECT 1;DELETE FROM t","SELECT * FROM t FOR UPDATE","SELECT SLEEP(1)",
                    "SELECT 1 INTO OUTFILE 'x'", "GRANT ALL ON *.* TO x", "SELECT 1 /*! INTO OUTFILE 'x' */"]:
            with self.assertRaises(Denied, msg=sql):
                classify(sql)

    def test_binding_and_session(self):
        for ip in ["127.0.0.1", "169.254.169.254", "8.8.8.8", "::ffff:127.0.0.1"]:
            with self.assertRaises(Denied):
                self.call("bind", ip=ip, route="direct")
        self.call("bind", ip="10.1.2.3", route="direct")
        self.db.execute("UPDATE hosts SET seen=unixepoch()-181")
        with self.assertRaises(Denied):
            terminal.target(self.db,self.uid)
        self.call("logout")
        with self.assertRaises(Denied):
            self.call("status")

    def test_access(self):
        self.call("create",name="reader",role="reader",secret="reader-fixture")
        admin=self.token
        self.token=self.call("login",name="reader",secret="reader-fixture")["token"]
        with self.assertRaises(Denied):
            self.call("history")
        with self.assertRaises(Denied):
            self.call("grant",name="reader")
        reader=self.token
        self.token=admin
        self.call("grant",name="reader")
        self.token=reader
        self.assertEqual(self.call("history")["records"],[])

    @patch.dict(os.environ, CMDB_MASTER_KEY=base64.b64encode(bytes(range(32))).decode())
    def test_encryption(self):
        user,pw,blob=auth.credential(self.db,"u",self.uid,("a",),dict(account="test",password="not-cleartext",save=True))
        self.assertNotIn(pw.encode(),blob)
        self.db.execute("INSERT INTO db_credentials VALUES(?,?,?,?)",("u",self.uid,user,blob))
        self.assertEqual(auth.credential(self.db,"u",self.uid,("a",),dict(saved=True))[1],pw)
        with self.assertRaises(Denied):
            auth.credential(self.db,"u",self.uid,("b",),dict(saved=True))

    @unittest.skipUnless(os.getenv("CMDB_TERMINAL_FIXTURE"), "requires disposable lab")
    def test_mysql(self):
        self.call("bind", ip=os.environ["CMDB_TERMINAL_FIXTURE"],route=os.getenv("QA_ROUTE","direct"))
        args=dict(account="fixture",password="fixture-only")
        self.call("test",**args)
        link=self.call("connect",**args)["link"]
        def run(sql,**kw):
            return self.call("execute",link=link,sql=sql,**kw)
        self.assertTrue(self.call("tree",level="databases",link=link)["rows"])
        run("USE lab")
        self.assertEqual(run("SELECT DATABASE()")["rows"],[["lab"]])
        sql="CREATE TABLE IF NOT EXISTS qa(id INT PRIMARY KEY, v VARCHAR(60))"
        with self.assertRaises(Denied):
            run(sql)
        self.call("mode",link=link,write=True)
        challenge=run(sql)
        with self.assertRaises(Denied):
            run("DELETE FROM qa",confirm=challenge["confirm"],typed=challenge["target"])
        for statement in [sql,"REPLACE INTO qa VALUES(1,'confidential')","UPDATE qa SET v='test' WHERE id=1"]:
            c=run(statement)
            run(statement,confirm=c["confirm"],typed=c["target"])
            with self.assertRaises(Denied):
                run(statement,confirm=c["confirm"],typed=c["target"])
        self.assertTrue(self.call("tree",level="tables",schema="lab",link=link)["rows"])
        self.assertIn("CREATE TABLE",self.call("tree",level="structure",schema="lab",table="qa",link=link)["ddl"]["rows"][0][1])
        self.call("mode",link=link,write=False)
        self.assertEqual(run("SELECT v FROM qa")["rows"],[["test"]])
        records=self.call("history")["records"]
        self.assertNotIn("confidential",json.dumps(records))
        self.assertIn("已拒绝",[r[7] for r in records])
        result=run("SELECT a.table_name FROM information_schema.columns a CROSS JOIN information_schema.columns b")
        self.assertTrue(result["truncated"])
        self.assertEqual(run("SELECT 1")["rows"], [["1"]])
        result=run("SELECT a.table_name FROM information_schema.columns a CROSS JOIN information_schema.columns b LIMIT 1050")
        self.assertEqual(len(result["rows"]),1000)
        self.assertTrue(result["truncated"])
