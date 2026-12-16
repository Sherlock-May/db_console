package main

import (
	"context"
	"database/sql"
	"fmt"
	"net"
	"regexp"
	"sort"
	"strings"
	"time"
)

func interfaceIPs() []string {
	ips := []string{}
	addrs, _ := net.InterfaceAddrs()
	for _, addr := range addrs {
		if a, ok := addr.(*net.IPNet); ok && a.IP.IsGlobalUnicast() {
			ips = append(ips, a.IP.String())
		}
	}
	sort.Strings(ips)
	return ips
}

func identify(ctx context.Context, config string, ep *endpoints, item object) {
	item["listeners"] = ep.listeners
	if item["error"] != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	profile, err := iniProfile(config, "client."+fmt.Sprint(item["port"]))
	if err != nil {
		return
	}
	db, err := connectEndpoint(ctx, profile, ep)
	if err != nil {
		return
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, `SHOW GLOBAL VARIABLES WHERE Variable_name IN
		('version','server_uuid','datadir','version_compile_machine','character_set_server','socket',
		 'slow_query_log','slow_query_log_file','long_query_time','gtid_mode','innodb_buffer_pool_size')`)
	if err != nil {
		return
	}
	defer rows.Close()
	vars := map[string]string{}
	for rows.Next() {
		var k, v string
		if rows.Scan(&k, &v) == nil {
			vars[strings.ToLower(k)] = v
		}
	}
	for dst, src := range map[string]string{
		"version": "version", "server_uuid": "server_uuid", "datadir": "datadir", "arch": "version_compile_machine",
		"charset": "character_set_server", "socket": "socket", "slow_query_log": "slow_query_log",
		"slow_query_log_file": "slow_query_log_file", "long_query_time": "long_query_time",
		"gtid_mode": "gtid_mode", "buffer_pool_size": "innodb_buffer_pool_size",
	} {
		if v := vars[src]; v != "" && (dst != "version" || item["version"] == nil || item["version"] == "") {
			item[dst] = v
		}
	}
	// Fallback for MySQL <= 8.0.21 where mysqld_exporter's SHOW REPLICA STATUS fails with syntax error 1064.
	if item["replication_error"] != nil {
		if status, err := rowsAsMaps(ctx, db, "SHOW SLAVE STATUS"); err == nil {
			list := make([]object, 0, len(status))
			for _, ch := range status {
				var lag any
				if raw := ch["seconds_behind_master"]; raw != nil && fmt.Sprint(raw) != "" {
					lag = number(raw)
				}
				var port any
				if raw := ch["master_port"]; raw != nil && fmt.Sprint(raw) != "" {
					port = fmt.Sprint(raw)
				}
				list = append(list, object{
					"name":     first(fmt.Sprint(ch["channel_name"]), "default"),
					"source":   fmt.Sprint(ch["master_host"]),
					"uuid":     fmt.Sprint(ch["master_uuid"]),
					"port":     port,
					"io":       ch["slave_io_running"],
					"sql":      ch["slave_sql_running"],
					"lag":      lag,
					"io_errno": number(ch["last_io_errno"]),
					"sql_errno": number(ch["last_sql_errno"]),
				})
			}
			item["replication"] = list
			delete(item, "replication_error")
		}
	}
}

var deadlockID = regexp.MustCompile("(?i)MySQL thread id ([0-9]+)")
var deadlockTrx = regexp.MustCompile("(?m)^TRANSACTION ([0-9]+), ACTIVE ([0-9]+) sec")
var rolledBack = regexp.MustCompile("ROLL BACK TRANSACTION \\(([0-9]+)\\)")

func deadlockSummary(status string) object {
	_, section, ok := strings.Cut(status, "LATEST DETECTED DEADLOCK")
	if !ok {
		return nil
	}
	section, _, _ = strings.Cut(section, "\n------------\nTRANSACTIONS")
	result := object{}
	for _, m := range deadlockID.FindAllStringSubmatch(section, 20) {
		result["threads"] = appendString(result["threads"], m[1])
	}
	for _, m := range deadlockTrx.FindAllStringSubmatch(section, 20) {
		result["transactions"] = appendString(result["transactions"], m[1]+" ("+m[2]+"s)")
	}
	if m := rolledBack.FindStringSubmatch(section); m != nil {
		result["victim"] = m[1]
	}
	if m := regexp.MustCompile("[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:]{8}").FindString(section); m != "" {
		result["time"] = m
	}
	return result
}
func appendString(v any, s string) []string { list, _ := v.([]string); return append(list, s) }

func inspect(ctx context.Context, db *sql.DB, vars map[string]string, kind string) object {
	out := object{"captured": time.Now().Unix(), "uuid": vars["server_uuid"]}
	notes := []string{}
	query := func(name, statement string) []object {
		rows, err := rowsAsMaps(ctx, db, statement)
		if err != nil {
			notes = append(notes, name+" 查询失败，请核对权限、版本和超时。")
			return nil
		}
		if len(rows) >= 150 {
			notes = append(notes, name+" 仅展示前 150 条。")
		}
		for _, row := range rows {
			if raw, ok := row["statement_text"].(string); ok {
				_, row["statement_text"] = normalizeSQL(raw, vars["sql_mode"])
			}
		}
		out[name] = rows
		return rows
	}
	switch kind {
	case "overview":
		out["variables"] = vars
		// SHOW REPLICA/SLAVE STATUS also contains connection details. Send only numeric error codes.
		status, err := rowsAsMaps(ctx, db, "SHOW REPLICA STATUS")
		if err != nil {
			status, err = rowsAsMaps(ctx, db, "SHOW SLAVE STATUS")
		}
		if err == nil {
			states := []object{}
			for _, ch := range status {
				states = append(states, object{"channel": ch["channel_name"], "io": ch["last_io_errno"], "sql": ch["last_sql_errno"]})
			}
			out["replica_errors"] = states
		}
	case "space":
		base := " FROM information_schema.TABLES WHERE TABLE_TYPE='BASE TABLE' AND TABLE_SCHEMA NOT IN ('mysql','sys','information_schema','performance_schema')"
		query("schemas", "SELECT /*+ MAX_EXECUTION_TIME(15000) */ TABLE_SCHEMA, COUNT(*) tables_count,SUM(DATA_LENGTH) data_bytes,SUM(INDEX_LENGTH) index_bytes"+base+" GROUP BY TABLE_SCHEMA ORDER BY SUM(DATA_LENGTH+INDEX_LENGTH) DESC LIMIT 150")
		query("tables", "SELECT /*+ MAX_EXECUTION_TIME(15000) */ TABLE_SCHEMA,TABLE_NAME,ENGINE,TABLE_ROWS,DATA_LENGTH,INDEX_LENGTH,DATA_FREE"+base+" ORDER BY DATA_LENGTH+INDEX_LENGTH DESC LIMIT 20")
		query("no_pk", "SELECT /*+ MAX_EXECUTION_TIME(15000) */ t.TABLE_SCHEMA,t.TABLE_NAME,t.ENGINE,t.TABLE_ROWS,t.DATA_LENGTH+t.INDEX_LENGTH total_bytes FROM information_schema.TABLES t LEFT JOIN information_schema.TABLE_CONSTRAINTS c ON c.TABLE_SCHEMA=t.TABLE_SCHEMA AND c.TABLE_NAME=t.TABLE_NAME AND c.CONSTRAINT_TYPE='PRIMARY KEY' WHERE t.TABLE_TYPE='BASE TABLE' AND t.TABLE_SCHEMA NOT IN ('mysql','sys','information_schema','performance_schema') AND c.CONSTRAINT_NAME IS NULL ORDER BY t.DATA_LENGTH+t.INDEX_LENGTH DESC LIMIT 50")
		query("non_innodb", "SELECT /*+ MAX_EXECUTION_TIME(15000) */ TABLE_SCHEMA,TABLE_NAME,ENGINE,TABLE_ROWS,DATA_LENGTH+INDEX_LENGTH total_bytes"+base+" AND UPPER(IFNULL(ENGINE,''))<>'INNODB' ORDER BY DATA_LENGTH+INDEX_LENGTH DESC LIMIT 50")
		if vars["performance_schema"] == "ON" {
			unused, err := rowsAsMaps(ctx, db, "SELECT /*+ MAX_EXECUTION_TIME(15000) */ OBJECT_SCHEMA,OBJECT_NAME,INDEX_NAME FROM performance_schema.table_io_waits_summary_by_index_usage WHERE INDEX_NAME IS NOT NULL AND INDEX_NAME<>'PRIMARY' AND COUNT_STAR=0 AND OBJECT_SCHEMA NOT IN ('mysql','sys','information_schema','performance_schema') LIMIT 300")
			if err == nil {
				if len(unused) > 0 {
					sizes := map[string]object{}
					if stats, e := rowsAsMaps(ctx, db, "SELECT /*+ MAX_EXECUTION_TIME(15000) */ TABLE_SCHEMA,TABLE_NAME,TABLE_ROWS,DATA_LENGTH,INDEX_LENGTH"+base); e == nil {
						for _, s := range stats {
							sizes[fmt.Sprint(s["table_schema"], "\x00", s["table_name"])] = s
						}
					}
					for _, u := range unused {
						if s := sizes[fmt.Sprint(u["object_schema"], "\x00", u["object_name"])]; s != nil {
							u["table_rows"] = s["table_rows"]
							u["data_length"] = s["data_length"]
							u["index_length"] = s["index_length"]
						}
					}
					sort.SliceStable(unused, func(i, j int) bool {
						return number(unused[i]["index_length"]) > number(unused[j]["index_length"])
					})
					if len(unused) > 30 {
						unused = unused[:30]
					}
				}
				out["unused_indexes"] = unused
			}
		}
	case "sessions", "locks":
		query("transactions", "SELECT trx_id,trx_mysql_thread_id,trx_state,TIMESTAMPDIFF(SECOND,trx_started,NOW()) age_seconds,trx_rows_locked,trx_rows_modified,LEFT(trx_query,4096) statement_text FROM information_schema.INNODB_TRX ORDER BY trx_started LIMIT 150")
		if kind == "sessions" {
			query("processes", "SELECT ID,USER,HOST,DB,COMMAND,TIME,STATE,LEFT(INFO,4096) statement_text FROM information_schema.PROCESSLIST WHERE ID<>CONNECTION_ID() ORDER BY COMMAND='Sleep',TIME DESC LIMIT 150")
			break
		}
		if strings.HasPrefix(vars["version"], "5.7") {
			query("waits", "SELECT w.requesting_trx_id waiting,w.blocking_trx_id blocking,l.lock_table object_name,l.lock_index index_name,l.lock_mode FROM information_schema.INNODB_LOCK_WAITS w JOIN information_schema.INNODB_LOCKS l ON l.lock_id=w.blocking_lock_id LIMIT 150")
		} else {
			query("waits", "SELECT w.requesting_engine_transaction_id waiting,w.blocking_engine_transaction_id blocking,CONCAT(l.object_schema,'.',l.object_name) object_name,l.index_name,l.lock_mode FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l ON l.engine_lock_id=w.blocking_engine_lock_id AND l.engine=w.engine LIMIT 150")
		}
		query("mdl", "SELECT m.object_schema,m.object_name,m.lock_type,m.lock_status,t.processlist_id FROM performance_schema.metadata_locks m LEFT JOIN performance_schema.threads t ON t.thread_id=m.owner_thread_id WHERE m.lock_status='PENDING' OR EXISTS (SELECT 1 FROM performance_schema.metadata_locks p WHERE p.lock_status='PENDING' AND p.object_schema=m.object_schema AND p.object_name=m.object_name) LIMIT 150")
		data, err := rowsAsMaps(ctx, db, "SHOW ENGINE INNODB STATUS")
		if err == nil && len(data) > 0 {
			out["deadlock"] = deadlockSummary(fmt.Sprint(data[0]["status"]))
		} else {
			notes = append(notes, "最近死锁不可读，需 PROCESS 权限。")
		}
	case "digest":
		if vars["performance_schema"] != "ON" {
			return object{"error": "performance_schema 未开启，未修改实例配置。"}
		}
		query("uptime", "SHOW GLOBAL STATUS LIKE 'Uptime'")
		base := "SELECT /*+ MAX_EXECUTION_TIME(1800) */ SCHEMA_NAME,DIGEST,LEFT(DIGEST_TEXT,2048) statement_text,COUNT_STAR,SUM_TIMER_WAIT/1e12 total_s,MAX_TIMER_WAIT/1e12 max_s,SUM_LOCK_TIME/1e12 lock_s,SUM_ROWS_EXAMINED,SUM_ROWS_SENT,SUM_CREATED_TMP_TABLES,SUM_CREATED_TMP_DISK_TABLES,SUM_NO_INDEX_USED FROM performance_schema.events_statements_summary_by_digest WHERE DIGEST IS NOT NULL"
		// Rank the complete digest summary by both latency and frequency.
		leaders := query("digests", base+" ORDER BY SUM_TIMER_WAIT DESC LIMIT 150")
		seen := map[string]bool{}
		key := func(r object) string { return fmt.Sprint(r["schema_name"], "/", r["digest"]) }
		for _, r := range leaders {
			seen[key(r)] = true
		}
		for _, r := range query("frequent", base+" ORDER BY COUNT_STAR DESC LIMIT 150") {
			if !seen[key(r)] {
				leaders = append(leaders, r)
			}
		}
		delete(out, "frequent")
		out["digests"] = leaders
	default:
		return object{"error": "未知诊断类型"}
	}
	out["notes"] = notes
	return out
}
