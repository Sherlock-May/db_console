package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type exporter struct {
	path, binary string
	flags        []string
	process      *exec.Cmd
	done         chan struct{}
	client       *http.Client
}

func newExporter(directory, binary string, flags ...string) *exporter {
	path := filepath.Join(directory, filepath.Base(binary)+".sock")
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}
	return &exporter{path: path, binary: binary, flags: flags, client: &http.Client{Transport: transport, Timeout: 7 * time.Second}}
}

func (e *exporter) running() bool {
	if e.done == nil {
		return false
	}
	select {
	case <-e.done:
		return false
	default:
		return true
	}
}

func (e *exporter) ensure() error {
	if e.running() {
		return nil
	}
	e.client.CloseIdleConnections()
	if err := os.Remove(e.path); err != nil && !os.IsNotExist(err) {
		return err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: e.path, Net: "unix"})
	if err != nil {
		return err
	}
	defer listener.Close()
	listener.SetUnlinkOnClose(false)
	fd, err := listener.File()
	if err != nil {
		return err
	}
	defer fd.Close()
	args := append([]string{"-c", `LISTEN_PID=$$ LISTEN_FDS=1 exec "$@"`, "cmdb-exporter", e.binary, "--web.systemd-socket"}, e.flags...)
	cmd := exec.Command("/bin/sh", args...)
	cmd.ExtraFiles = []*os.File{fd}
	cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan struct{})
	e.process, e.done = cmd, done
	go func() {
		cmd.Wait()
		close(done)
	}()
	return nil
}

func (e *exporter) close() {
	e.client.CloseIdleConnections()
	if !e.running() {
		return
	}
	_ = e.process.Process.Signal(syscall.SIGTERM)
	select {
	case <-e.done:
	case <-time.After(3 * time.Second):
		_ = e.process.Process.Kill()
		<-e.done
	}
}

func (e *exporter) scrape(ctx context.Context, path string) (metrics, error) {
	if !e.running() {
		return nil, errors.New("exporter not running")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", "http://localhost"+path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Prometheus-Scrape-Timeout-Seconds", "6")
	res, err := e.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("exporter HTTP %d", res.StatusCode)
	}
	body := &io.LimitedReader{R: res.Body, N: 8*1024*1024 + 1}
	m, err := parse(body)
	if body.N == 0 {
		return nil, errors.New("exporter response too large")
	}
	return m, err
}

type sample struct {
	labels map[string]string
	value  float64
}

type metrics map[string][]sample

var (
	promSample = regexp.MustCompile(`^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)`)
	promLabel  = regexp.MustCompile(`(\w+)="((?:[^"\\]|\\.)*)"`)
)

func parse(reader io.Reader) (metrics, error) {
	m := metrics{}
	scan := bufio.NewScanner(reader)
	scan.Buffer(make([]byte, 65536), 262144)
	for scan.Scan() {
		line := scan.Text()
		if line == "" || line[0] == '#' {
			continue
		}
		fields := promSample.FindStringSubmatch(line)
		if fields == nil {
			continue
		}
		n, err := strconv.ParseFloat(fields[3], 64)
		if err != nil || !finite(n) {
			continue
		}
		labels := map[string]string{}
		for _, entry := range promLabel.FindAllStringSubmatch(fields[2], -1) {
			val, err := strconv.Unquote("\"" + entry[2] + "\"")
			if err == nil {
				labels[entry[1]] = val
			}
		}
		m[fields[1]] = append(m[fields[1]], sample{labels, n})
	}
	return m, scan.Err()
}

func (m metrics) scalar(name string) float64 {
	if values := m[name]; len(values) > 0 {
		return values[0].value
	}
	return math.NaN()
}

func (m metrics) series(name, label string) map[string]float64 {
	result := map[string]float64{}
	for _, value := range m[name] {
		if key, ok := value.labels[label]; ok {
			result[key] = value.value
		}
	}
	return result
}

func finite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }

func nullable(value float64) any {
	if finite(value) {
		return value
	}
	return nil
}

func percent(part, total float64) any {
	if !finite(part) || total <= 0 || !finite(total) {
		return nil
	}
	return math.Round(part/total*1000) / 10
}

type cpuTotals struct{ total, idle float64 }

func hostMetrics(result object, m metrics, previous *cpuTotals) *cpuTotals {
	current := &cpuTotals{}
	for _, value := range m["node_cpu_seconds_total"] {
		current.total += value.value
		if mode := value.labels["mode"]; mode == "idle" || mode == "iowait" {
			current.idle += value.value
		}
	}
	result["cpu"] = nil
	result["cpu_cores"] = runtime.NumCPU()
	if previous != nil {
		delta, idle := current.total-previous.total, current.idle-previous.idle
		if delta > 0 && idle >= 0 && idle <= delta {
			result["cpu"] = percent(delta-idle, delta)
		}
	}
	total := m.scalar("node_memory_MemTotal_bytes")
	available := m.scalar("node_memory_MemAvailable_bytes")
	if !finite(available) {
		available = 0
		for _, key := range []string{"MemFree", "Buffers", "Cached", "SReclaimable"} {
			if n := m.scalar("node_memory_" + key + "_bytes"); finite(n) {
				available += n
			}
		}
	}
	used := math.Max(0, total-available)
	result["memory"] = object{"total": nullable(total), "used": nullable(used), "percent": percent(used, total)}
	avail := m.series("node_filesystem_avail_bytes", "mountpoint")
	free := m.series("node_filesystem_free_bytes", "mountpoint")
	disks := make([]object, 0)
	for _, disk := range m["node_filesystem_size_bytes"] {
		path := disk.labels["mountpoint"]
		spare, hasAvail := avail[path]
		remaining, hasFree := free[path]
		if disk.value <= 0 || !hasAvail || !hasFree || (path != "/" && !strings.HasPrefix(disk.labels["device"], "/dev/")) {
			continue
		}
		used := math.Max(0, disk.value-remaining)
		disks = append(disks, object{"path": path, "total": disk.value, "used": used, "free": spare,
			"percent": percent(used, used+spare)})
	}
	sort.Slice(disks, func(i, j int) bool { return disks[i]["path"].(string) < disks[j]["path"].(string) })
	result["disks"] = disks
	swap := m.scalar("node_memory_SwapTotal_bytes")
	result["system"] = object{
		"load1": nullable(m.scalar("node_load1")), "load5": nullable(m.scalar("node_load5")),
		"load15": nullable(m.scalar("node_load15")), "swap": percent(swap-m.scalar("node_memory_SwapFree_bytes"), swap),
		"netRx": m.series("node_network_receive_bytes_total", "device"), "netTx": m.series("node_network_transmit_bytes_total", "device"),
		"diskRead": m.series("node_disk_read_bytes_total", "device"), "diskWrite": m.series("node_disk_written_bytes_total", "device"),
		"diskReads": m.series("node_disk_reads_completed_total", "device"), "diskWrites": m.series("node_disk_writes_completed_total", "device"),
	}
	return current
}

var statusFields = strings.Fields(`Threads_connected Threads_running Max_used_connections Uptime Questions
Slow_queries Bytes_received Bytes_sent Innodb_buffer_pool_read_requests Innodb_buffer_pool_reads
Innodb_buffer_pool_write_requests Innodb_buffer_pool_pages_flushed
Connections Aborted_connects Aborted_clients Created_tmp_tables Created_tmp_disk_tables Innodb_row_lock_waits
Innodb_row_lock_time Innodb_data_read Innodb_data_written Innodb_log_waits Innodb_os_log_written
Innodb_log_write_requests Innodb_os_log_fsyncs Innodb_log_writes
Innodb_deadlocks Innodb_data_pending_reads Innodb_data_pending_writes
Select_scan Select_full_join Prepared_stmt_count Sort_rows Open_tables Open_files Innodb_num_open_files
Key_read_requests Key_reads Key_write_requests Key_writes`)

func mysqlMetrics(item object, m metrics) {
	status := object{}
	for _, field := range statusFields {
		if n := m.scalar("mysql_global_status_" + strings.ToLower(field)); finite(n) {
			status[field] = n
		}
	}
	if _, ok := status["Innodb_deadlocks"]; !ok {
		if n := m.scalar("mysql_info_schema_innodb_metrics_lock_lock_deadlocks_total"); finite(n) {
			status["Innodb_deadlocks"] = n
		}
	}
	if _, ok := status["Innodb_buffer_pool_pages_flushed"]; !ok {
		if n, exists := m.series("mysql_global_status_buffer_pool_page_changes_total", "operation")["flushed"]; exists && finite(n) {
			status["Innodb_buffer_pool_pages_flushed"] = n
		}
	}
	status["Commands"] = m.series("mysql_global_status_commands_total", "command")
	status["InnoDBRows"] = m.series("mysql_global_status_innodb_row_ops_total", "operation")
	buffer := m.series("mysql_global_status_buffer_pool_pages", "state")
	if n := m.scalar("mysql_global_status_buffer_pool_dirty_pages"); finite(n) {
		buffer["dirty"] = n
	}
	status["BufferPoolPages"] = buffer
	item["status"] = status
	if versions := m["mysql_version_info"]; len(versions) > 0 {
		item["version"] = versions[0].labels["version"]
	}
	for _, variable := range []string{"port", "max_connections", "server_id", "read_only"} {
		item[variable] = nullable(m.scalar("mysql_global_variables_" + variable))
	}
	var failed []string
	replicaError := false
	for _, collector := range m["mysql_exporter_collector_success"] {
		if collector.value == 0 {
			name := collector.labels["collector"]
			failed = append(failed, name)
			replicaError = replicaError || strings.Contains(name, "slave_status") || strings.Contains(name, "replica_status")
		}
	}
	item["collectors_failed"] = failed
	if replicaError {
		item["replication"], item["replication_error"] = nil, "mysqld_exporter 复制采集失败"
	} else {
		item["replication"] = replication(m)
	}
}

func replication(m metrics) []object {
	type channel struct{ name, source, uuid string }
	grouped := map[channel]map[string]float64{}
	for metric, rows := range m {
		field := strings.TrimPrefix(strings.TrimPrefix(metric, "mysql_slave_status_"), "mysql_replica_status_")
		if field == metric {
			continue
		}
		for _, row := range rows {
			name := first(row.labels["channel_name"], row.labels["connection_name"], "default")
			key := channel{name, first(row.labels["master_host"], row.labels["source_host"]), first(row.labels["master_uuid"], row.labels["source_uuid"])}
			if grouped[key] == nil {
				grouped[key] = map[string]float64{}
			}
			grouped[key][field] = row.value
		}
	}
	result := make([]object, 0, len(grouped))
	for ch, fields := range grouped {
		get := func(names ...string) float64 {
			for _, key := range names {
				if value, ok := fields[key]; ok {
					return value
				}
			}
			return math.NaN()
		}
		var port, lag any
		if n := get("source_port", "master_port"); n > 0 {
			port = strconv.Itoa(int(n))
		}
		if n := get("seconds_behind_source", "seconds_behind_master"); n >= 0 {
			lag = n
		}
		result = append(result, object{"name": ch.name, "source": ch.source, "uuid": ch.uuid, "port": port,
			"io": thread(get("replica_io_running", "slave_io_running")), "sql": thread(get("replica_sql_running", "slave_sql_running")),
			"lag": lag, "io_errno": nullable(get("last_io_errno")), "sql_errno": nullable(get("last_sql_errno"))})
	}
	sort.Slice(result, func(i, j int) bool { return result[i]["name"].(string) < result[j]["name"].(string) })
	return result
}

func first(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func thread(value float64) any {
	switch value {
	case 1:
		return "Yes"
	case 0:
		return "No"
	default:
		return nil
	}
}

func mysqlInstance(ctx context.Context, exporter *exporter, endpoint *endpoints, modules map[string]bool) object {
	sockets := keys(endpoint.sockets)
	portSet := map[int]bool{}
	for _, port := range endpoint.hosts {
		portSet[port] = true
	}
	ports := make([]int, 0, len(portSet))
	for port := range portSet {
		ports = append(ports, port)
	}
	sort.Ints(ports)
	item := object{"ports": ports, "sockets": sockets, "exporter": "mysqld_exporter"}
	module := "client"
	for _, port := range ports {
		if name := "client." + strconv.Itoa(port); modules[name] {
			module = name
			break
		}
	}
	var targets []string
	for _, socket := range sockets {
		if _, err := os.Stat(socket); err == nil {
			targets = append(targets, "unix://"+socket)
		}
	}
	targets = append(targets, keys(endpoint.hosts)...)
	issue := "未找到本机连接端点"
	for _, target := range targets {
		query := url.Values{"target": {target}, "auth_module": {module}}
		values, err := exporter.scrape(ctx, "/probe?"+query.Encode())
		if err != nil {
			if issue != "MySQL 无法连接或登录" {
				issue = "mysqld_exporter 抓取失败或超时"
			}
		} else if values.scalar("mysql_up") == 1 {
			mysqlMetrics(item, values)
			if len(ports) == 0 && len(sockets) > 0 {
				item["endpoint"] = sockets[0]
			}
			return item
		} else {
			issue = "MySQL 无法连接或登录"
		}
	}
	item["error"] = issue
	return item
}
