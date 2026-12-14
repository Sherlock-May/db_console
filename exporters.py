"""Run and scrape the official Prometheus exporters on private Unix sockets."""
import http.client
import json
import math
import os
import re
import socket
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlencode


BINDIR = Path(os.environ.get("CMDB_EXPORTER_DIR", "/opt/mysql-cmdb/bin"))
SAMPLE = re.compile(r'^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)')
LABEL = re.compile(r'(\w+)="((?:[^"\\]|\\.)*)"')
ACTIVATE = (
    "import os,sys; os.dup2(int(sys.argv[1]),3); os.set_inheritable(3,True); "
    "os.execvpe(sys.argv[2],sys.argv[2:],dict(os.environ,LISTEN_PID=str(os.getpid()),LISTEN_FDS='1'))"
)
STATUS = (
    "Threads_connected", "Threads_running", "Max_used_connections", "Uptime", "Questions",
    "Slow_queries", "Bytes_received", "Bytes_sent", "Innodb_buffer_pool_read_requests",
    "Innodb_buffer_pool_reads", "Connections", "Aborted_connects", "Aborted_clients",
    "Created_tmp_tables", "Created_tmp_disk_tables", "Innodb_row_lock_waits",
    "Innodb_row_lock_time", "Innodb_data_read", "Innodb_data_written", "Innodb_log_waits",
    "Innodb_os_log_written", "Innodb_deadlocks", "Innodb_data_pending_reads", "Innodb_data_pending_writes",
)


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=7)
        self.path = str(path)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


class Exporter:
    def __init__(self, directory, name, *flags):
        self.path = Path(directory, name + ".sock")
        self.name = name
        self.flags = flags
        self.process = None

    def ensure(self):
        if self.process is not None and self.process.poll() is None:
            return
        if self.path.exists():
            self.path.unlink()
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
            listener.bind(str(self.path))
            listener.listen(32)
            fd = listener.fileno()
            self.process = subprocess.Popen(
                [sys.executable, "-c", ACTIVATE, str(fd), str(BINDIR / self.name),
                 "--web.systemd-socket", *self.flags],
                pass_fds=(fd,),
            )

    def close(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()

    def scrape(self, path="/metrics"):
        if self.process is None or self.process.poll() is not None:
            raise OSError(self.name + " 未运行")
        connection = UnixHTTP(self.path)
        try:
            connection.request("GET", path, headers={"X-Prometheus-Scrape-Timeout-Seconds": "6"})
            response = connection.getresponse()
            if response.status != 200:
                raise OSError(self.name + " HTTP " + str(response.status))
            raw = response.read(8 * 1024 * 1024 + 1)
            if len(raw) > 8 * 1024 * 1024:
                raise OSError(self.name + " 返回数据过大")
            return parse(raw.decode("utf-8", errors="replace"))
        finally:
            connection.close()


def parse(text):
    metrics = {}
    for line in text.splitlines():
        match = SAMPLE.match(line)
        if not match:
            continue
        name, raw_labels, raw_value = match.groups()
        value = float(raw_value)
        if not math.isfinite(value):
            continue
        labels = {key: json.loads('"' + val + '"') for key, val in LABEL.findall(raw_labels or "")}
        metrics.setdefault(name, []).append((labels, value))
    return metrics


def scalar(metrics, name):
    return metrics.get(name, [({}, None)])[0][1]


def series(metrics, name, label):
    return {labels[label]: value for labels, value in metrics.get(name, []) if label in labels}


def host_metrics(metrics, previous):
    value = lambda name: scalar(metrics, name)
    modes = metrics.get("node_cpu_seconds_total", [])
    totals = (sum(v for _, v in modes), sum(v for labels, v in modes if labels.get("mode") in ("idle", "iowait")))
    delta = totals[0] - previous[0] if previous else 0
    idle_delta = totals[1] - previous[1] if previous else 0
    capacity = value("node_memory_MemTotal_bytes")
    memory = value("node_memory_MemAvailable_bytes")
    if memory is None:
        memory = sum(value("node_memory_" + key + "_bytes") or 0 for key in ("MemFree", "Buffers", "Cached", "SReclaimable"))
    swap = value("node_memory_SwapTotal_bytes")
    swap_free = value("node_memory_SwapFree_bytes")
    available = series(metrics, "node_filesystem_avail_bytes", "mountpoint")
    free = series(metrics, "node_filesystem_free_bytes", "mountpoint")
    disks = []
    for labels, total in metrics.get("node_filesystem_size_bytes", []):
        path = labels["mountpoint"]
        if not total or path not in free or path not in available:
            continue
        if path != "/" and not labels.get("device", "").startswith("/dev/"):
            continue
        used = max(0, total - free[path])
        denom = used + available[path]
        disks.append({"path": path, "total": total, "used": used, "free": available[path],
                      "percent": round(100 * used / denom, 1) if denom else None})
    result = {"cpu": round(100 * (1 - idle_delta / delta), 1) if delta > 0 and 0 <= idle_delta <= delta else None,
              "memory": {"total": capacity, "used": max(0, capacity - memory) if capacity else None,
                         "percent": round(100 * max(0, capacity - memory) / capacity, 1) if capacity else None},
              "disks": sorted(disks, key=lambda disk: disk["path"]),
              "system": {"load1": value("node_load1"), "load5": value("node_load5"),
                         "load15": value("node_load15"), "swap": 100 * (swap - swap_free) / swap if swap and swap_free is not None else None,
                         "netRx": series(metrics, "node_network_receive_bytes_total", "device"),
                         "netTx": series(metrics, "node_network_transmit_bytes_total", "device"),
                         "diskRead": series(metrics, "node_disk_read_bytes_total", "device"),
                         "diskWrite": series(metrics, "node_disk_written_bytes_total", "device")}}
    return result, totals


def replication(metrics):
    groups = {}
    for name, rows in metrics.items():
        if not name.startswith("mysql_slave_status_"):
            continue
        for labels, value in rows:
            group = (labels.get("channel_name") or labels.get("connection_name") or "default",
                     labels.get("master_host"), labels.get("master_uuid"))
            groups.setdefault(group, {})[name[len("mysql_slave_status_"):]] = value

    def thread(value):
        return "Yes" if value == 1 else "No" if value == 0 else None

    channels = []
    for (name, source, uuid), fields in groups.items():
        port = fields.get("source_port", fields.get("master_port"))
        lag = fields.get("seconds_behind_source", fields.get("seconds_behind_master"))
        channels.append({
            "name": name, "source": source, "uuid": uuid, "port": str(int(port)) if port else None,
            "io": thread(fields.get("replica_io_running", fields.get("slave_io_running"))),
            "sql": thread(fields.get("replica_sql_running", fields.get("slave_sql_running"))),
            "lag": int(lag) if lag is not None and lag >= 0 else None,
            "io_errno": int(fields["last_io_errno"]) if "last_io_errno" in fields else None,
            "sql_errno": int(fields["last_sql_errno"]) if "last_sql_errno" in fields else None,
        })
    return channels


def mysql_metrics(metrics):
    value = lambda name: scalar(metrics, name)
    status = {field: value("mysql_global_status_" + field.lower()) for field in STATUS}
    status = {key: int(val) for key, val in status.items() if val is not None}
    status["Commands"] = series(metrics, "mysql_global_status_commands_total", "command")
    status["InnoDBRows"] = series(metrics, "mysql_global_status_innodb_row_ops_total", "operation")
    status["BufferPoolPages"] = series(metrics, "mysql_global_status_buffer_pool_pages", "state")
    dirty = value("mysql_global_status_buffer_pool_dirty_pages")
    if dirty is not None:
        status["BufferPoolPages"]["dirty"] = dirty
    version = metrics.get("mysql_version_info", [({}, None)])[0][0].get("version")
    scrape_errors = [labels.get("collector", "") for labels, result in
                     metrics.get("mysql_exporter_collector_success", []) if result == 0]
    replica_error = any("slave_status" in name for name in scrape_errors)
    return {"status": status, "version": version, "collectors_failed": scrape_errors,
            "port": int(value("mysql_global_variables_port") or 0) or None,
            "max_connections": value("mysql_global_variables_max_connections"),
            "server_id": value("mysql_global_variables_server_id"),
            "read_only": value("mysql_global_variables_read_only"),
            "replication": None if replica_error else replication(metrics),
            "replication_error": "mysqld_exporter 复制采集失败" if replica_error else None}


def mysql_instance(exporter, endpoints, modules):
    ports = sorted(endpoints["ports"])
    sockets = sorted(endpoints["sockets"])
    item = {"ports": sorted({port for _, port in ports}), "sockets": sockets, "exporter": "mysqld_exporter"}
    module = next(("client." + str(port) for port in item["ports"] if "client." + str(port) in modules), "client")
    targets = ["unix://" + path for path in sockets if os.path.exists(path)]
    targets += [("[{}]:{}" if ":" in host else "{}:{}").format(host, port) for host, port in ports]
    error = "未找到本机连接端点"
    for target in targets:
        try:
            metrics = exporter.scrape("/probe?" + urlencode({"target": target, "auth_module": module}))
        except (OSError, ValueError, http.client.HTTPException):
            if error != "MySQL 无法连接或登录":
                error = "mysqld_exporter 抓取失败或超时"
            continue
        if scalar(metrics, "mysql_up") == 1:
            item.update(mysql_metrics(metrics))
            return item
        error = "MySQL 无法连接或登录"
    item["error"] = error
    return item
