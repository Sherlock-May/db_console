package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/xwb1989/sqlparser"
)

const slowOptimize = true

const (
	detailLimit = 2000
	detailBytes = 1024
)

var secretSQL = regexp.MustCompile(`(?i)\bidentified\b|\bmaster_password\b|\bpassword\s*\(|\bset\s+password\b|\bpassword\s*=`)

func clip(text string, limit int) string {
	text = strings.TrimSpace(text)
	if len(text) <= limit {
		return text
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit] + " …"
}

func ident(value string) string { return "`" + strings.ReplaceAll(value, "`", "``") + "`" }

// Use the MySQL lexer so quoted literals, escapes, JSON paths and comments are never sent as samples.
func normalizeSQL(raw, mode string) (string, string) {
	if strings.Contains(raw, "/*!") || strings.Contains(raw, "/*M!") {
		return "其他", "[含可执行注释，SQL 已隐藏]"
	}
	if strings.Contains(mode, "NO_BACKSLASH_ESCAPES") && strings.Contains(raw, "\\") {
		return "其他", "[当前 SQL 模式下无法安全脱敏]"
	}
	lexer := sqlparser.NewStringTokenizer(raw)
	var tokens []string
	kind := "其他"
	firstWord := ""
	terminated := false
	for n := 0; n <= slowSQLSize; n++ {
		token, data := lexer.Scan()
		if token == 0 {
			break
		}
		if token == sqlparser.COMMENT {
			continue
		}
		if token == ';' {
			terminated = true
			continue
		}
		if terminated {
			return "其他", "[多语句样本已隐藏]"
		}
		if token == sqlparser.LEX_ERROR {
			return kind, "[语法未能安全脱敏]"
		}
		if len(tokens) == 0 {
			word := strings.ToUpper(string(data))
			if word == "" && token == '(' {
				word = "("
			}
			firstWord = word
			switch word {
			case "SELECT", "INSERT", "UPDATE", "DELETE", "REPLACE", "WITH", "CALL":
				kind = word
			case "(":
				kind = "SELECT"
			case "ALTER", "CREATE", "DROP", "TRUNCATE", "RENAME", "OPTIMIZE", "ANALYZE":
				kind = "DDL"
			case "COMMIT", "ROLLBACK", "BEGIN", "START", "SAVEPOINT", "RELEASE":
				kind = "事务"
			case "SET", "SHOW", "LOCK", "UNLOCK", "FLUSH", "EXPLAIN", "DESC", "DESCRIBE":
				kind = "其他"
			case "GRANT", "REVOKE", "CHANGE":
				return "其他", "[账号权限语句已隐藏]"
			default:
				return "其他", "[其他语句已隐藏]"
			}
		} else if len(tokens) == 1 {
			second := strings.ToUpper(string(data))
			if firstWord == "SET" && (second == "ROLE" || second == "DEFAULT") {
				return "其他", "[账号权限语句已隐藏]"
			}
			if (firstWord == "CREATE" || firstWord == "ALTER" || firstWord == "DROP" || firstWord == "RENAME") && (second == "USER" || second == "ROLE") ||
				firstWord == "SET" && second == "PASSWORD" {
				return "其他", "[账号权限语句已隐藏]"
			}
		}
		switch token {
		case sqlparser.STRING, sqlparser.INTEGRAL, sqlparser.FLOAT, sqlparser.HEXNUM, sqlparser.BIT_LITERAL,
			sqlparser.HEX, sqlparser.VALUE_ARG, sqlparser.LIST_ARG, sqlparser.TRUE, sqlparser.FALSE:
			tokens = append(tokens, "?")
		case sqlparser.ID:
			tokens = append(tokens, ident(string(data)))
		default:
			value := string(data)
			if value == "" {
				operators := map[int]string{sqlparser.JSON_EXTRACT_OP: "->", sqlparser.JSON_UNQUOTE_EXTRACT_OP: "->>",
					sqlparser.NE: "!=", sqlparser.LE: "<=", sqlparser.GE: ">=", sqlparser.NULL_SAFE_EQUAL: "<=>",
					sqlparser.AND: "and", sqlparser.OR: "or", sqlparser.SHIFT_LEFT: "<<", sqlparser.SHIFT_RIGHT: ">>"}
				value = operators[token]
				if value == "" && token > 0 && token < 128 {
					value = string(rune(token))
				}
				if value == "" {
					return kind, "[语法未能安全脱敏]"
				}
			}
			tokens = append(tokens, value)
		}
	}
	mask := strings.NewReplacer(" . ", ".", " ,", ",", "( ", "(", " )", ")").Replace(strings.Join(tokens, " "))
	if len(mask) > slowSQLSize*2 {
		return kind, "[SQL 指纹过长，已隐藏]"
	}
	return kind, mask
}

type digestGroup struct {
	id, kind, masked, schema string
	ambiguousSchema          bool
	example                  logRow
	count                    int
	total, maximum, lock     float64
	examined, sent           float64
	maxLock, maxExamined     float64
	maxSent                  float64
	first, last              int64
	times                    []float64
	samples                  []object
}

func loadTableSchemas(ctx context.Context, db *sql.DB) map[string][]string {
	if db == nil {
		return nil
	}
	local, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	rows, err := db.QueryContext(local, `SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES
		WHERE TABLE_TYPE IN ('BASE TABLE','VIEW')
		  AND TABLE_SCHEMA NOT IN ('mysql','information_schema','performance_schema','sys')`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	out := map[string][]string{}
	for rows.Next() {
		var s, t string
		if err := rows.Scan(&s, &t); err != nil {
			continue
		}
		key := strings.ToLower(t)
		if !contains(out[key], s) {
			out[key] = append(out[key], s)
		}
	}
	return out
}

func inferUniqueSchema(rawSQL string, tableSchemas map[string][]string) (string, bool) {
	if len(tableSchemas) == 0 {
		return "", false
	}
	stmt, err := sqlparser.Parse(strings.TrimSuffix(strings.TrimSpace(rawSQL), ";"))
	if err != nil {
		return "", false
	}
	candidate := ""
	ambiguous := false
	_ = sqlparser.Walk(func(node sqlparser.SQLNode) (bool, error) {
		var tn sqlparser.TableName
		switch n := node.(type) {
		case *sqlparser.AliasedTableExpr:
			t, ok := n.Expr.(sqlparser.TableName)
			if !ok {
				return true, nil
			}
			tn = t
		case *sqlparser.Insert:
			tn = n.Table
		default:
			return true, nil
		}
		if tn.IsEmpty() || !tn.Qualifier.IsEmpty() {
			return true, nil
		}
		schemas := tableSchemas[strings.ToLower(tn.Name.String())]
		if len(schemas) > 1 {
			ambiguous = true
			return false, nil
		}
		if len(schemas) == 1 {
			if candidate == "" {
				candidate = schemas[0]
			} else if !strings.EqualFold(candidate, schemas[0]) {
				ambiguous = true
				return false, nil
			}
		}
		return true, nil
	}, stmt)
	if ambiguous {
		return "", true
	}
	return candidate, false
}

func aggregateSlow(ctx context.Context, db *sql.DB, vars map[string]string, job slowJob, rows []logRow) object {
	var tableSchemas map[string][]string
	if db != nil {
		for _, r := range rows {
			if r.schema == "" {
				tableSchemas = loadTableSchemas(ctx, db)
				break
			}
		}
	}
	grouped := map[string]*digestGroup{}
	step := int64(60)
	if job.End-job.Start > 6*3600 {
		step = 3600
	} else if job.End-job.Start > 2*3600 {
		step = 300
	}
	buckets := map[int64]object{}
	total, worst := 0., 0.
	types := map[string]int{}
	excluded := 0
	type detailRow struct {
		row logRow
		sql string
	}
	var details []detailRow
	for _, row := range rows {
		if !finite(row.query) || !finite(row.lock) || !finite(row.examined) || !finite(row.sent) || row.query < 0 || row.lock < 0 {
			excluded++
			continue
		}
		ambiguous := false
		if row.schema == "" && len(tableSchemas) > 0 {
			if inferred, amb := inferUniqueSchema(row.raw, tableSchemas); inferred != "" {
				row.schema = inferred
			} else if amb {
				ambiguous = true
			}
		}
		kind, masked := normalizeSQL(row.raw, vars["sql_mode"])
		text := clip(row.raw, detailBytes)
		if secretSQL.MatchString(row.raw) || strings.HasPrefix(masked, "[账号权限") {
			text = "[含凭据语句已隐藏]"
		}
		details = append(details, detailRow{row, text})
		hash := fmt.Sprintf("%x", sha256.Sum256([]byte(row.schema+"\x00"+masked)))[:20]
		g := grouped[hash]
		if g == nil {
			g = &digestGroup{id: hash, kind: kind, masked: masked, schema: row.schema, ambiguousSchema: ambiguous, example: row, first: row.at}
			grouped[hash] = g
		} else if ambiguous {
			g.ambiguousSchema = true
		}
		if row.query > g.maximum {
			g.example = row
		}
		g.count++
		g.total += row.query
		g.maximum = math.Max(g.maximum, row.query)
		g.lock += row.lock
		g.examined += row.examined
		g.sent += row.sent
		g.maxLock, g.maxExamined, g.maxSent = math.Max(g.maxLock, row.lock), math.Max(g.maxExamined, row.examined), math.Max(g.maxSent, row.sent)
		g.first, g.last = min(g.first, row.at), max(g.last, row.at)
		g.times = append(g.times, row.query)
		if len(g.samples) < 3 {
			g.samples = append(g.samples, object{"at": row.at, "query": row.query, "lock": row.lock, "examined": row.examined, "sent": row.sent})
		}
		total += row.query
		worst = math.Max(worst, row.query)
		types[kind]++
		bucket := row.at / step * step
		if buckets[bucket] == nil {
			buckets[bucket] = object{"at": bucket, "count": 0, "total": 0.}
		}
		b := buckets[bucket]
		b["count"] = b["count"].(int) + 1
		b["total"] = b["total"].(float64) + row.query
	}
	groups := make([]*digestGroup, 0, len(grouped))
	for _, g := range grouped {
		groups = append(groups, g)
	}
	sort.Slice(groups, func(i, j int) bool {
		if groups[i].total == groups[j].total {
			return groups[i].id < groups[j].id
		}
		return groups[i].total > groups[j].total
	})
	// Keep the leaders of each ranking as well as the top groups by cumulative time.
	selected := map[string]bool{}
	for _, g := range groups[:min(150, len(groups))] {
		selected[g.id] = true
	}
	for _, score := range []func(*digestGroup) float64{
		func(g *digestGroup) float64 { return g.total / float64(g.count) }, func(g *digestGroup) float64 { return g.maximum },
		func(g *digestGroup) float64 { return float64(g.count) }, func(g *digestGroup) float64 { return g.examined },
		func(g *digestGroup) float64 { return g.lock },
	} {
		order := append([]*digestGroup(nil), groups...)
		sort.SliceStable(order, func(i, j int) bool { return score(order[i]) > score(order[j]) })
		for _, g := range order[:min(10, len(order))] {
			selected[g.id] = true
		}
	}
	result := make([]object, 0, len(selected))
	indexIssues, high, diagnosed := 0, 0, 0
	distribution := map[string]int{}
	for _, g := range groups {
		if !selected[g.id] {
			continue
		}
		count := float64(g.count)
		sort.Float64s(g.times)
		entry := object{"id": g.id, "kind": g.kind, "sql": g.masked, "schema": g.schema, "count": g.count,
			"total": g.total, "avg": g.total / count, "max": g.maximum, "p95": g.times[int(math.Ceil(.95*count))-1],
			"sent": g.sent, "examined": g.examined, "avg_examined": g.examined / count, "avg_sent": g.sent / count,
			"ratio": nil, "lock": g.lock, "max_lock": g.maxLock, "max_examined": g.maxExamined, "max_sent": g.maxSent,
			"representative_at": g.example.at, "first": g.first, "last": g.last, "share": 0., "samples": g.samples}
		if g.sent > 0 {
			entry["ratio"] = g.examined / g.sent
		}
		if total > 0 {
			entry["share"] = g.total / total * 100
		}
		canExamine := (g.kind == "SELECT" || g.kind == "UPDATE" || g.kind == "DELETE") && !strings.HasPrefix(g.masked, "[")
		examine := slowOptimize && db != nil && canExamine && diagnosed < 20 && ctx.Err() == nil
		if examine {
			diagnosed++
		}
		diagnoseSlow(ctx, db, vars, g, entry, examine)
		for _, finding := range entry["findings"].([]object) {
			code := finding["code"].(string)
			distribution[code]++
			if code == "索引候选" || code == "索引可扩展" {
				indexIssues++
			}
		}
		if entry["priority"] == "P0" {
			high++
		}
		result = append(result, entry)
	}
	trend := make([]object, 0, len(buckets))
	for _, b := range buckets {
		b["avg"] = b["total"].(float64) / float64(b["count"].(int))
		trend = append(trend, b)
	}
	sort.Slice(trend, func(i, j int) bool { return trend[i]["at"].(int64) < trend[j]["at"].(int64) })
	// Keep the slowest records for the detail view, shown newest first like the RDS console.
	sort.SliceStable(details, func(i, j int) bool { return details[i].row.query > details[j].row.query })
	detailTotal := len(details)
	details = details[:min(detailLimit, len(details))]
	sort.SliceStable(details, func(i, j int) bool { return details[i].row.at > details[j].row.at })
	detail := make([][]any, len(details))
	for i, d := range details {
		detail[i] = []any{d.row.at, d.row.query, d.row.lock, d.row.examined, d.row.sent, d.row.schema, d.row.client, d.sql}
	}
	return object{"count": len(rows) - excluded, "excluded": excluded, "digests": len(groups), "total": total,
		"max": worst, "index_issues": indexIssues, "high": high, "types": types, "findings": distribution,
		"step": step, "trend": trend, "groups": result, "diagnosed_limit": 20, "detail": detail, "detail_total": detailTotal}
}

type tableRef struct{ Schema, Table string }

func rowsAsMaps(ctx context.Context, db *sql.DB, query string, args ...any) ([]object, error) {
	local, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	rows, err := db.QueryContext(local, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	values := make([]sql.NullString, len(names))
	fields := make([]any, len(names))
	for i := range values {
		fields[i] = &values[i]
	}
	result := make([]object, 0)
	for rows.Next() && len(result) < 150 {
		if err := rows.Scan(fields...); err != nil {
			return nil, err
		}
		row := object{}
		for i, name := range names {
			if values[i].Valid {
				row[strings.ToLower(name)] = values[i].String
			} else {
				row[strings.ToLower(name)] = nil
			}
		}
		result = append(result, row)
	}
	return result, rows.Err()
}

func tableMetadata(ctx context.Context, db *sql.DB, table tableRef) object {
	out := object{"schema": table.Schema, "table": table.Table}
	if systemSchema(table.Schema) {
		out["error"] = "系统库未执行结构诊断。"
		return out
	}
	args := []any{table.Schema, table.Table}
	info, err := rowsAsMaps(ctx, db, `SELECT TABLE_TYPE, TABLE_ROWS, ENGINE FROM information_schema.TABLES
		WHERE TABLE_SCHEMA=? AND TABLE_NAME=?`, args...)
	if err != nil || len(info) == 0 {
		out["error"] = "当前监控账号无法查看表元数据。"
		return out
	}
	out["definition"] = info[0]
	columns, err := rowsAsMaps(ctx, db, `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, CHARACTER_OCTET_LENGTH
		FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION LIMIT 151`, args...)
	if err != nil {
		out["error"] = "字段元数据不可读。"
	}
	out["columns"] = columns
	base := `SELECT INDEX_NAME,NON_UNIQUE,INDEX_TYPE,SEQ_IN_INDEX,COLUMN_NAME,SUB_PART,CARDINALITY,COLLATION`
	query := ` FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY INDEX_NAME,SEQ_IN_INDEX LIMIT 151`
	indexes, err := rowsAsMaps(ctx, db, base+",IS_VISIBLE"+query, args...)
	if err != nil {
		indexes, err = rowsAsMaps(ctx, db, base+query, args...)
	}
	if err != nil || len(indexes) >= 150 || len(columns) >= 150 {
		out["error"] = "索引或字段列表不可读或超过分析上限。"
	}
	out["indexes"] = indexes
	return out
}

func systemSchema(schema string) bool {
	switch strings.ToLower(schema) {
	case "mysql", "sys", "performance_schema", "information_schema":
		return true
	}
	return false
}

type planShape struct {
	equal    []string
	rangeCol string
	order    []string

	mixedSort bool
}

func literal(expr sqlparser.Expr) (any, bool) {
	switch n := expr.(type) {
	case sqlparser.BoolVal:
		return bool(n), true
	case *sqlparser.SQLVal:
		switch n.Type {
		case sqlparser.StrVal:
			return string(n.Val), true
		case sqlparser.IntVal:
			v, err := strconv.ParseInt(string(n.Val), 10, 64)
			return v, err == nil
		case sqlparser.FloatVal:
			v, err := strconv.ParseFloat(string(n.Val), 64)
			return v, err == nil && finite(v)
		}
	}
	return nil, false
}

func contains(list []string, value string) bool {
	for _, item := range list {
		if strings.EqualFold(item, value) {
			return true
		}
	}
	return false
}

func covers(columns []string, equal, tail []string) bool {
	if len(columns) < len(equal)+len(tail) {
		return false
	}
	for _, col := range equal {
		if !contains(columns[:len(equal)], col) {
			return false
		}
	}
	for i, col := range tail {
		if !strings.EqualFold(col, columns[len(equal)+i]) {
			return false
		}
	}
	return true
}

func indexableColumn(col object) bool {
	switch col["data_type"] {
	case "int", "tinyint", "smallint", "mediumint", "bigint", "date", "datetime", "timestamp", "decimal", "binary":
		return true
	case "varchar", "char":
		// Skip oversized string columns to avoid exceeding InnoDB index key prefix limits.
		ct := strings.ToLower(fmt.Sprint(col["column_type"]))
		start, end := strings.IndexByte(ct, '('), strings.IndexByte(ct, ')')
		if start > 0 && end > start {
			n, err := strconv.Atoi(ct[start+1 : end])
			return err == nil && n > 0 && n <= 255
		}
		return false
	}
	return false
}

func indexCandidate(table tableRef, metadata object, shape planShape) (string, string) {
	if metadata["error"] != nil {
		return "", ""
	}
	tail := []string{}
	if len(shape.order) > 0 && !shape.mixedSort && shape.rangeCol == "" {
		tail = shape.order
	} else if shape.rangeCol != "" {
		tail = []string{shape.rangeCol}
	}
	fields := append(append([]string(nil), shape.equal...), tail...)
	for j, field := range fields {
		if contains(fields[:j], field) {
			return "", ""
		}
	}
	if len(fields) == 0 || len(fields) > 4 {
		return "", ""
	}
	indexes, _ := metadata["indexes"].([]object)
	groups := map[string][]string{}
	uniqueIndex := map[string]bool{}
	existing := map[string]bool{}
	for _, ix := range indexes {
		name := fmt.Sprint(ix["index_name"])
		existing[name] = true
		if ix["non_unique"] == "0" {
			uniqueIndex[name] = true
		}
		if fmt.Sprint(ix["index_type"]) != "BTREE" || strings.EqualFold(fmt.Sprint(ix["is_visible"]), "NO") {
			continue
		}
		col := ""
		if ix["sub_part"] == nil && ix["column_name"] != nil {
			col = fmt.Sprint(ix["column_name"])
		}
		groups[name] = append(groups[name], col)
	}
	extendable := ""
	for ixName, cols := range groups {
		if covers(cols, shape.equal, tail) {
			return "", ""
		}
		if ixName != "PRIMARY" && !uniqueIndex[ixName] && len(cols) > 0 && len(cols) < len(fields) && covers(fields, nil, cols) {
			extendable = ixName
		}
	}
	columns, _ := metadata["columns"].([]object)
	quoted := make([]string, 0, len(fields))
	keyBytes := 0
	for _, field := range fields {
		suitable := false
		for _, col := range columns {
			if strings.EqualFold(fmt.Sprint(col["column_name"]), field) && indexableColumn(col) {
				keyBytes += max(8, int(number(col["character_octet_length"])))
				suitable = true
				break
			}
		}
		if !suitable || keyBytes > 3072 {
			return "", ""
		}
		quoted = append(quoted, ident(field))
	}
	name := fmt.Sprintf("idx_cmdb_%x", sha256.Sum256([]byte(strings.Join(fields, ","))))[:20]
	if existing[name] {
		return "", ""
	}
	ddl := "ALTER TABLE " + ident(table.Schema) + "." + ident(table.Table) +
		" ADD INDEX " + ident(name) + " (" + strings.Join(quoted, ", ") + ");"
	hint := ""
	if extendable != "" {
		hint = fmt.Sprintf("现有索引 %s 已覆盖前导列，创建新联合索引并验证后可评估删除 %s 以减少写入维护开销。", extendable, extendable)
	}
	return ddl, hint
}

func diagnoseSlow(ctx context.Context, db *sql.DB, vars map[string]string, g *digestGroup, entry object, examine bool) {
	findings := make([]object, 0)
	add := func(code, evidence, advice string) {
		confidence := "已确认"
		switch code {
		case "索引候选", "索引可扩展", "覆盖索引机会", "隐式类型转换", "索引较优", "选择性待核验":
			confidence = "待验证"
		}
		findings = append(findings, object{"code": code, "evidence": evidence, "advice": advice, "confidence": confidence})
	}
	avgExamined := g.examined / float64(g.count)
	large := avgExamined >= 1000 && g.examined >= 20*math.Max(1, g.sent)
	locked := g.lock >= 0.5 && g.total > 0 && g.lock/g.total >= .3
	if large {
		add("大量扫描", fmt.Sprintf("平均扫描 %.0f 行，平均返回 %.0f 行。", avgExamined, g.sent/float64(g.count)),
			"核对过滤选择性、实际访问路径及返回列。仅凭扫描比不能认定缺索引。")
	}
	if locked {
		add("锁等待", fmt.Sprintf("累计锁等待 %.3f 秒，占该组累计执行时间 %.1f%%。", g.lock, 100*g.lock/g.total),
			"优先检查长事务、热点行和事务提交时机，索引不一定是主要瓶颈。")
	}
	if g.kind == "事务" && strings.HasPrefix(strings.ToLower(g.masked), "commit") {
		add("事务提交慢", fmt.Sprintf("COMMIT 记录 %d 次，累计 %.3f 秒，平均 %.3f 秒。", g.count, g.total, g.total/float64(g.count)),
			"优先排查磁盘 I/O 与刷盘策略（innodb_flush_log_at_trx_commit、sync_binlog）、大事务写 binlog 或半同步复制等待。")
	}
	if g.kind == "DDL" {
		add("DDL 耗时", fmt.Sprintf("DDL 语句累计 %.3f 秒，最慢 %.3f 秒。", g.total, g.maximum),
			"核对是否触发 MDL 元数据锁阻塞；大表变更优先确认 ALGORITHM=INPLACE/INSTANT 或使用在线变更工具。")
	}
	if (g.kind == "INSERT" || g.kind == "REPLACE") && (g.total >= 5 || g.maximum >= 1) {
		add("写入耗时", fmt.Sprintf("%s 记录 %d 次，累计 %.3f 秒，平均 %.3f 秒。", g.kind, g.count, g.total, g.total/float64(g.count)),
			"核对单批写入行数、二级索引维护成本、唯一键/自增锁竞争，以及磁盘刷盘与事务提交延迟。")
	}
	if (g.kind == "UPDATE" || g.kind == "DELETE") && avgExamined >= 500 {
		add("写语句大量扫描", fmt.Sprintf("%s 平均扫描 %.0f 行。", g.kind, avgExamined),
			"核对 WHERE 条件是否命中高选择性索引，避免大范围扫描放大行锁与间隙锁并阻塞并发事务。")
	}
	if g.count >= 10 && g.total >= 10 {
		add("高频累计", fmt.Sprintf("慢日志内记录 %d 次，累计 %.3f 秒。", g.count, g.total), "按总耗时优先，复核调用频率与重复查询。")
	}
	if g.maximum >= 10 {
		add("单次严重", fmt.Sprintf("最慢样本 %.3f 秒。", g.maximum), "核对最慢时段是否有锁等待、热点或资源争用。")
	}
	entry["priority"] = "P2"
	entry["plan_note"] = "证据不足，未获取计划。仅对累计耗时靠前的最多 20 组可分析 DML 进行结构诊断。"
	if examine {
		evaluatePlan(ctx, db, g, entry, locked, add)
		if g.ambiguousSchema && entry["plan_note"] == "无法安全重建此语句，未请求执行计划。" {
			entry["plan_note"] = "多个库存在同名表，无法自动确定所属库，未请求执行计划。"
		}
	}
	if len(findings) == 0 {
		findings = append(findings, object{"code": "证据不足", "confidence": "证据不足", "evidence": entry["plan_note"], "advice": "核对样本范围、执行计划可用性及监控账号权限，暂不生成索引。"})
	}
	if g.maximum >= 30 || g.total >= 60 && (large || locked || g.count >= 10) {
		entry["priority"] = "P0"
	} else if findings[0]["code"] != "证据不足" && findings[0]["code"] != "索引较优" {
		entry["priority"] = "P1"
	}
	entry["findings"] = findings
}
