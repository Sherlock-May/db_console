package main

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	mysqlDriver "github.com/go-sql-driver/mysql"
)

type slowJob struct {
	ID, Kind, Instance, UUID string
	Start, End               int64
}

func slowCall(ctx context.Context, base, token, host, action string, input object) (struct {
	Job  *slowJob
	Stop bool
}, error) {
	var reply struct {
		Job  *slowJob
		Stop bool
	}
	input["host"], input["action"] = host, action
	body, err := json.Marshal(input)
	if err != nil {
		return reply, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(base, "/")+"/api/slow/agent", bytes.NewReader(body))
	if err != nil {
		return reply, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return reply, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return reply, fmt.Errorf("slow endpoint HTTP %d", res.StatusCode)
	}
	return reply, json.NewDecoder(res.Body).Decode(&reply)
}

func slowWorker(ctx context.Context, url, token, host, config string) {
	ticker := time.NewTicker(4 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		reply, err := slowCall(ctx, url, token, host, "poll", object{})
		if err != nil || reply.Job == nil {
			continue
		}
		job := *reply.Job
		work, cancel := context.WithTimeout(ctx, 65*time.Second)
		stage := make(chan string, 2)
		go func() {
			heartbeat := time.NewTicker(2 * time.Second)
			defer heartbeat.Stop()
			current := ""
			for {
				select {
				case <-work.Done():
					return
				case current = <-stage:
				case <-heartbeat.C:
				}
				poll, err := slowCall(work, url, token, host, "progress", object{"id": job.ID, "stage": current})
				if err == nil && poll.Stop {
					cancel()
					return
				}
			}
		}()
		result := safelyAnalyzeSlow(work, config, job, func(s string) { stage <- s })
		if work.Err() != nil {
			result = object{"error": "任务已取消或超过 Agent 分析时限。"}
		}
		cancel()
		if payload, err := json.Marshal(result); err != nil || len(payload) > 4900000 {
			result = object{"error": "报告超过传输预算，请缩短时间区间。"}
		}
		slowCall(ctx, url, token, host, "finish", object{"id": job.ID, "result": result})
	}
}

func safelyAnalyzeSlow(ctx context.Context, config string, job slowJob, progress func(string)) (result object) {
	defer func() {
		if recover() != nil {
			result = object{"error": "此任务遇到无法安全处理的日志记录，采集服务仍在运行。"}
		}
	}()
	return analyzeSlow(ctx, config, job, progress)
}

func iniProfile(path, module string) (map[string]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	section := ""
	profiles := map[string]map[string]string{}
	scan := bufio.NewScanner(f)
	for scan.Scan() {
		line := strings.TrimSpace(scan.Text())
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.TrimSpace(line[1 : len(line)-1])
			profiles[section] = map[string]string{}
		} else if profiles[section] != nil && !strings.HasPrefix(line, "#") && !strings.HasPrefix(line, ";") {
			key, val, ok := strings.Cut(line, "=")
			if ok {
				val = strings.TrimSpace(val)
				if quoted, err := strconv.Unquote(val); err == nil {
					val = quoted
				} else if len(val) >= 2 && val[0] == '\'' && val[len(val)-1] == '\'' {
					val = val[1 : len(val)-1]
				}
				profiles[section][strings.TrimSpace(key)] = val
			}
		}
	}
	if err := scan.Err(); err != nil {
		return nil, err
	}
	if profile := profiles[module]; profile != nil && profile["user"] != "" {
		return profile, nil
	}
	if profile := profiles["client"]; profile != nil && profile["user"] != "" {
		return profile, nil
	}
	return nil, errors.New("缺少 MySQL 监控账号配置。")
}

func slowConnection(ctx context.Context, config, instance string) (*sql.DB, error) {
	list, err := discover(ctx)
	if err != nil {
		return nil, errors.New("无法重新确认本机实例监听地址。")
	}
	var endpoint *endpoints
	for _, item := range list {
		match := item.sockets[instance]
		for _, port := range item.hosts {
			match = match || strconv.Itoa(port) == instance
		}
		if match {
			if endpoint != nil {
				return nil, errors.New("存在同端口实例，无法唯一安全定位。")
			}
			endpoint = item
		}
	}
	if endpoint == nil {
		return nil, errors.New("实例已不在本机发现列表。")
	}
	profile, err := iniProfile(config, "client."+instance)
	if err != nil {
		return nil, errors.New("无法读取 MySQL 监控账号配置。")
	}
	return connectEndpoint(ctx, profile, endpoint)
}
func safePing(ctx context.Context, db *sql.DB) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("MySQL 协议握手异常: %v", r)
		}
	}()
	return db.PingContext(ctx)
}

func connectEndpoint(ctx context.Context, profile map[string]string, endpoint *endpoints) (*sql.DB, error) {
	for _, address := range append(keys(endpoint.sockets), keys(endpoint.hosts)...) {
		if strings.Contains(strings.ToLower(address), "mysqlx") {
			continue
		}
		cfg := mysqlDriver.NewConfig()
		cfg.User, cfg.Passwd = profile["user"], profile["password"]
		cfg.Net, cfg.Addr = "tcp", address
		if strings.HasPrefix(address, "/") {
			cfg.Net = "unix"
		}
		cfg.Timeout, cfg.ReadTimeout, cfg.WriteTimeout = 2*time.Second, 5*time.Second, 3*time.Second
		connector, err := mysqlDriver.NewConnector(cfg)
		if err != nil {
			continue
		}
		db := sql.OpenDB(connector)
		db.SetMaxOpenConns(1)
		check, cancel := context.WithTimeout(ctx, 3*time.Second)
		err = safePing(check, db)
		cancel()
		if err == nil {
			return db, nil
		}
		db.Close()
	}
	return nil, errors.New("MySQL 连接或监控账号认证失败。")
}

func slowVariables(ctx context.Context, db *sql.DB) (map[string]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	rows, err := db.QueryContext(ctx, `SHOW GLOBAL VARIABLES WHERE Variable_name IN
	  ('slow_query_log','slow_query_log_file','long_query_time','log_output','min_examined_row_limit',
	   'log_timestamps','datadir','sql_mode','version','hostname','port','server_uuid','server_id','socket',
	   'version_compile_machine','character_set_server','collation_server','innodb_buffer_pool_size',
	   'innodb_flush_log_at_trx_commit','sync_binlog','max_connections','binlog_format','binlog_row_image',
	   'log_bin','read_only','super_read_only','innodb_lock_wait_timeout','performance_schema','gtid_mode',
	   'log_bin_basename','innodb_file_per_table','transaction_isolation','tx_isolation','wait_timeout',
	   'max_allowed_packet','innodb_buffer_pool_instances')`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	values := map[string]string{}
	for rows.Next() {
		var key, val string
		if err := rows.Scan(&key, &val); err != nil {
			return nil, err
		}
		values[strings.ToLower(key)] = val
	}
	return values, rows.Err()
}

func analyzeSlow(ctx context.Context, config string, job slowJob, progress func(string)) object {
	db, err := slowConnection(ctx, config, job.Instance)
	if err != nil {
		return object{"error": err.Error()}
	}
	defer db.Close()
	vars, err := slowVariables(ctx, db)
	if err != nil {
		return object{"error": "无法读取慢日志配置，请检查 MySQL 连接和查询权限。"}
	}
	if job.UUID != "" && !strings.EqualFold(job.UUID, vars["server_uuid"]) {
		return object{"error": "目标实例 UUID 已变化，已停止诊断"}
	}
	if job.Kind != "status" && job.Kind != "start" {
		return inspect(ctx, db, vars, job.Kind)
	}
	enabled := "unknown"
	switch strings.ToUpper(vars["slow_query_log"]) {
	case "ON", "1":
		enabled = "on"
	case "OFF", "0":
		enabled = "off"
	}
	info := object{"enabled": enabled}
	for _, key := range []string{"slow_query_log_file", "long_query_time", "log_output", "min_examined_row_limit", "log_timestamps", "version", "hostname", "port"} {
		info[key] = vars[key]
	}
	result := object{"config": info}
	if job.Kind == "status" || enabled != "on" {
		return result
	}
	if job.Kind != "start" || job.Start < time.Now().Unix()-3*86400-3600 || job.End > time.Now().Unix()+3600 ||
		job.End <= job.Start || job.End-job.Start > 3*86400 {
		return object{"error": "无效的慢日志分析时段。"}
	}
	progress("source")
	var input logSample
	output := strings.Split(strings.ToUpper(vars["log_output"]), ",")
	file, table := false, false
	for _, value := range output {
		file = file || strings.TrimSpace(value) == "FILE"
		table = table || strings.TrimSpace(value) == "TABLE"
	}
	if file {
		input, err = readSlowFiles(ctx, vars, job)
	}
	if table && (!file || err != nil) {
		input, err = readSlowTable(ctx, db, job)
		if file {
			input.notes = append(input.notes, "FILE 不可用，已回退至 TABLE。")
		}
	}
	if !file && !table {
		err = errors.New("没有启用 FILE 或 TABLE 慢日志输出。")
	}
	if err != nil {
		result["error"] = err.Error()
		return result
	}
	result["source"], result["partial"], result["notes"] = input.source, input.partial, input.notes
	progress("diagnose")
	for key, value := range aggregateSlow(ctx, db, vars, job, input.rows) {
		result[key] = value
	}
	return result
}
