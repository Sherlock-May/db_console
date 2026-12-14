import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(os.getenv("CMDB_ISOLATED_HTTP") == "1", "requires isolated network namespace")
class HttpIntegration(unittest.TestCase):
    def test_legacy_upgrade_and_jobs(self):
        token = secrets.token_hex(32)
        ui = "http://127.0.0.1:8080"
        agent = "http://127.0.0.1:8081"

        def call(url, body=None):
            headers = {"Content-Type": "application/json", "Origin": ui}
            if url.startswith(agent):
                headers["Authorization"] = "Bearer " + token
            req = Request(url, json.dumps(body).encode() if body else None, headers)
            with urlopen(req, timeout=4) as response:
                return json.load(response)

        with tempfile.TemporaryDirectory() as directory:
            path = directory + "/cmdb.sqlite"
            host = "b" * 32
            report = {"id": host, "hostname": "fixture", "instances": [{"port": 6606}]}
            db = sqlite3.connect(path)
            now = int(time.time())
            for table in ["hosts", "samples"]:
                key = "id" if table == "hosts" else "id,seen"
                db.execute(f"CREATE TABLE {table}(id TEXT,seen INTEGER,payload TEXT,PRIMARY KEY({key}))")
                db.execute(f"INSERT INTO {table} VALUES(?,?,?)", (host, now-60, json.dumps(report)))
            db.commit()
            db.close()
            proc = subprocess.Popen([sys.executable, "server.py"], cwd=ROOT,
                                    env=dict(os.environ, CMDB_TOKEN=token, CMDB_DB=path))
            try:
                for _ in range(80):
                    try:
                        if call(ui+"/health")["ok"]:
                            break
                    except OSError:
                        time.sleep(.1)
                self.assertIsNone(proc.poll())
                self.assertTrue(Path(path+".before-v2").exists())
                uid = call(ui+"/api/hosts")[0]["instances"][0]["uid"]
                call(ui+"/api/metadata", {"ids": [uid], "metadata": {"business": "CRM"}})
                call(agent+"/api/report", report)
                report.update(features=["slow_log", "inspect_v2"])
                report["instances"][0]["server_uuid"] = "verified"
                call(agent+"/api/report", report)
                item = call(ui+"/api/hosts")[0]["instances"][0]
                self.assertEqual(item["meta"]["business"], "CRM")
                self.assertEqual(item["uid"], uid)
                self.assertGreaterEqual(len(call(ui+"/api/hosts?id="+host)), 2)
                for kind in ["overview", "space", "sessions", "locks", "digest"]:
                    job = call(ui+"/api/slow", {"action": kind, "host": host, "instance": "6606", "uid": uid})
                    claim = call(agent+"/api/slow/agent", {"host": host, "action": "poll"})["job"]
                    self.assertEqual(claim["uuid"], "verified")
                    call(agent+"/api/slow/agent", {"host": host, "action": "finish",
                                                "id": job["id"], "result": {"captured": now}})
                    latest = call(ui+"/api/slow?snapshot="+kind+"&uid="+uid)["snapshots"]
                    self.assertEqual(latest[0]["id"], job["id"])
            finally:
                proc.terminate()
                proc.wait(timeout=8)
