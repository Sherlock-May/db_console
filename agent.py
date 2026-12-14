#!/usr/bin/env python3
import configparser
import hashlib
import http.client
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, urlopen

from exporters import Exporter, host_metrics, mysql_instance


def discover():
    processes = {}
    for flag in ("-Hltpn", "-Hlxpn"):
        output = subprocess.check_output(("ss", flag), timeout=6).decode("utf-8", errors="replace")
        for row in output.splitlines():
            process = re.search(r'"(?:mysqld|mariadbd)",pid=(\d+)', row)
            if not process:
                continue
            endpoints = processes.setdefault(process[1], {"ports": set(), "sockets": set()})
            address = row.split()[3] if flag == "-Hltpn" else row.split()[4]
            if flag == "-Hlxpn":
                if address.startswith("/") and not address.endswith("mysqlx.sock"):
                    endpoints["sockets"].add(address)
            else:
                address, _, port = address.rpartition(":")
                if port.isdecimal() and int(port) != 33060:
                    address = address.strip("[]")
                    if address in ("*", "::"):
                        for host in ("127.0.0.1", "::1"):
                            endpoints["ports"].add((host, int(port)))
                    else:
                        endpoints["ports"].add(("127.0.0.1" if address == "0.0.0.0" else address, int(port)))
    return processes.values()


def run(node, mysql, mysql_config):
    machine_id = Path("/etc/machine-id")
    machine = machine_id.read_text().strip() if machine_id.exists() else ""
    hostname = socket.gethostname()
    identity = os.environ.get("CMDB_HOST_ID") or "{}:{}".format(machine, hostname)
    host_id = hashlib.sha256(identity.encode()).hexdigest()[:32]
    previous = None
    config_version = None
    modules = set()
    once = "--once" in sys.argv
    dry_run = "--dry-run" in sys.argv
    while True:
        started = time.monotonic()
        payload = {"hostname": hostname, "id": host_id, "instances": [], "exporter": "node_exporter"}
        node.ensure()
        try:
            info = os.stat(mysql_config)
            version = (info.st_ino, info.st_mtime_ns, info.st_size)
            if config_version != version:
                config = configparser.ConfigParser(interpolation=None)
                with open(mysql_config, encoding="utf-8") as file:
                    config.read_file(file)
                if "client" not in config:
                    raise ValueError
                modules = set(config.sections())
                if config_version is not None:
                    mysql.close()
                config_version = version
            mysql.ensure()
        except (OSError, ValueError, configparser.Error):
            payload["mysql_config_error"] = "MySQL 监控账号配置无法读取，请检查 mysql.cnf。"
        try:
            metrics, previous = host_metrics(node.scrape(), previous)
            payload.update(metrics)
        except (OSError, ValueError, http.client.HTTPException) as error:
            payload["host_error"] = "node_exporter: " + str(error)
        try:
            with ThreadPoolExecutor(max_workers=4) as pool:
                payload["instances"] = list(pool.map(lambda endpoints: mysql_instance(mysql, endpoints, modules), discover()))
        except (OSError, subprocess.SubprocessError) as error:
            payload["discovery_error"] = str(error)
        if dry_run:
            print(json.dumps(payload, ensure_ascii=False, allow_nan=False))
            return
        try:
            request = Request(os.environ["CMDB_URL"].rstrip("/") + "/api/report",
                              data=json.dumps(payload, allow_nan=False).encode(),
                              headers={"Authorization": "Bearer " + os.environ["CMDB_TOKEN"],
                                       "Content-Type": "application/json"})
            with urlopen(request, timeout=10) as response:
                print("{}: HTTP {}, {} MySQL instance(s), exporter".format(
                    hostname, response.status, len(payload["instances"])), flush=True)
        except (OSError, ValueError) as error:
            print("上报失败: {}".format(error), file=sys.stderr, flush=True)
            if once:
                sys.exit(1)
        if once:
            return
        time.sleep(max(0, 60 - (time.monotonic() - started)))


def stop(signum, frame):
    sys.exit(0)


if __name__ == "__main__":
    if "--dry-run" not in sys.argv and (not os.environ.get("CMDB_URL") or not os.environ.get("CMDB_TOKEN")):
        sys.exit("请设置 CMDB_URL 和 CMDB_TOKEN")
    signal.signal(signal.SIGTERM, stop)
    with tempfile.TemporaryDirectory(prefix="cmdb-exporters-") as directory:
        mysql_config = os.environ.get("CMDB_MYSQL_CNF", "/etc/mysql-cmdb/mysql.cnf")
        node = Exporter(directory, "node_exporter", "--collector.disable-defaults", "--collector.cpu",
                        "--collector.meminfo", "--collector.filesystem", "--collector.diskstats",
                        "--collector.netdev", "--collector.loadavg", "--log.level=warn")
        mysql = Exporter(directory, "mysqld_exporter",
                         "--config.my-cnf=" + mysql_config,
                         "--collect.info_schema.innodb_metrics", "--log.level=warn")
        try:
            run(node, mysql, mysql_config)
        finally:
            mysql.close()
            node.close()
