package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/xwb1989/sqlparser"
)

func TestSlowMaskAndSafePlan(t *testing.T) {
	first := "SELECT id FROM orders WHERE user_id=101 AND payload->>'$.secret'='TOP_SECRET' /* PRIVATE_COMMENT */;"
	second := "SELECT id FROM orders WHERE user_id=202 AND payload->>'$.other'='ANOTHER_SECRET';"
	kind, mask := normalizeSQL(first, "")
	_, equivalent := normalizeSQL(second, "")
	if kind != "SELECT" || mask != equivalent || strings.Contains(mask, "SECRET") || strings.Contains(mask, "101") || !strings.Contains(mask, "->>") {
		t.Fatalf("unexpected SQL digest: %q / %q", mask, equivalent)
	}
	table := tableRef{"cmdbqa", "orders"}
	input := "SELECT id FROM orders WHERE user_id=101 AND status=1 ORDER BY created_at DESC LIMIT 20"
	stmt, err := sqlparser.ParseStrictDDL(input)
	if err != nil {
		t.Fatal(err)
	}
	plan, ok := buildPlan(stmt, table.Schema)
	if !ok || !strings.HasPrefix(plan.query, "EXPLAIN FORMAT=JSON SELECT ") || strings.Contains(plan.query, "101") || len(plan.params) != 2 {
		t.Fatalf("unexpected compiled plan: %#v", plan)
	}
	for _, query := range []string{"SELECT sleep(30) FROM orders", "SELECT * FROM orders WHERE x=load_file('x')", "DELETE FROM orders", "SELECT * FROM orders FOR UPDATE", "SELECT * FROM orders; DROP TABLE orders"} {
		parsed, err := sqlparser.ParseStrictDDL(query)
		if _, ok := buildPlan(parsed, table.Schema); err == nil && ok {
			t.Fatalf("compiled unsafe SQL %q", query)
		}
	}
}

func TestSlowFileParser(t *testing.T) {
	input := "# Time: 2026-11-23T06:00:00.100000Z\n# User@Host: app[app] @  [10.0.0.5]\n# Query_time: 0.5 Lock_time: 0.1 Rows_sent: 3 Rows_examined: 100\nuse `crm`;\nSELECT id\nFROM orders WHERE id=7;\n# Time: 261123 14:01:00\n# Query_time: 2 Lock_time: 1 Rows_sent: 1 Rows_examined: 3\nSELECT 2;\n"
	loc := time.FixedZone("UTC+8", 8*3600)
	at := logTime("2026-11-23T06:00:00Z", loc)
	log := logSample{}
	recordFile(context.Background(), strings.NewReader(input), slowJob{Start: at - 1, End: at + 100}, loc, &log)
	if len(log.rows) != 2 || log.rows[0].schema != "crm" || log.rows[0].query != .5 || log.rows[1].at != at+60 || !strings.Contains(log.rows[0].raw, "\nFROM") || log.rows[0].client != "app[app] @ [10.0.0.5]" {
		t.Fatalf("unexpected log rows: %+v", log)
	}
	empty := logSample{}
	recordFile(context.Background(), strings.NewReader(input), slowJob{Start: at + 300, End: at + 400}, loc, &empty)
	if empty.partial || len(empty.rows) != 0 {
		t.Fatal("out-of-range input should produce a successful empty report")
	}
	large := logSample{}
	for range slowSampleCap + 1 {
		large.add(log.rows[0])
	}
	if len(large.rows) != slowSampleCap || !large.partial {
		t.Fatal("sample cap must be reported")
	}
}

func TestSlowDetailRows(t *testing.T) {
	client := "app[app] @ [10.0.0.5]"
	rows := []logRow{
		{at: 100, query: 2, lock: .5, examined: 10, sent: 1, schema: "crm", client: client, raw: "SELECT * FROM t WHERE id=7;"},
		{at: 200, query: 5, lock: 1, examined: 30, sent: 3, schema: "crm", client: client, raw: "SELECT * FROM t WHERE id=8;"},
		{at: 300, query: 1, schema: "crm", raw: "CREATE USER 'x'@'%' IDENTIFIED BY 'pw123';"},
	}
	out := aggregateSlow(context.Background(), nil, map[string]string{}, slowJob{End: 400}, rows)
	detail := out["detail"].([][]any)
	if len(detail) != 3 || detail[0][0] != int64(300) || strings.Contains(fmt.Sprint(detail[0][7]), "pw123") || detail[1][6] != client || detail[1][7] != "SELECT * FROM t WHERE id=8;" {
		t.Fatalf("unexpected detail rows: %v", detail)
	}
	g := out["groups"].([]object)[0]
	if g["count"] != 2 || g["max_lock"] != 1.0 || g["max_examined"] != 30.0 || g["max_sent"] != 3.0 || g["plan"] != nil {
		t.Fatalf("unexpected group: %v", g)
	}
	if got := clip(strings.Repeat("中", 400), 1024); len(got) > 1030 || !utf8.ValidString(got) {
		t.Fatal("clip must stay on a rune boundary")
	}
}

func TestIndexLeftPrefix(t *testing.T) {
	shape := planShape{equal: []string{"user_id", "status"}, order: []string{"created_at"}}
	metadata := object{"columns": []object{
		{"column_name": "user_id", "data_type": "int"},
		{"column_name": "status", "data_type": "tinyint"},
		{"column_name": "created_at", "data_type": "datetime"},
		{"column_name": "order_no", "data_type": "varchar", "column_type": "varchar(64)"},
	}}
	table := tableRef{"qa", "orders"}
	if ddl, _ := indexCandidate(table, metadata, shape); !strings.Contains(ddl, "(`user_id`, `status`, `created_at`)") {
		t.Fatalf("unexpected candidate %q", ddl)
	}
	metadata["indexes"] = []object{
		{"index_name": "idx_user", "index_type": "BTREE", "column_name": "user_id"},
	}
	if ddl, hint := indexCandidate(table, metadata, shape); ddl == "" || !strings.Contains(hint, "idx_user") {
		t.Fatalf("expected extendable index hint, got ddl=%q hint=%q", ddl, hint)
	}
	if ddl, _ := indexCandidate(table, metadata, planShape{equal: []string{"order_no"}}); !strings.Contains(ddl, "(`order_no`)") {
		t.Fatalf("expected varchar index candidate, got %q", ddl)
	}
	metadata["indexes"] = []object{
		{"index_name": "cover", "index_type": "BTREE", "column_name": "status"},
		{"index_name": "cover", "index_type": "BTREE", "column_name": "user_id"},
		{"index_name": "cover", "index_type": "BTREE", "column_name": "created_at"},
	}
	if ddl, _ := indexCandidate(table, metadata, shape); ddl != "" {
		t.Fatalf("generated redundant candidate %q", ddl)
	}
}

func TestNormalizeDMLDDLAndTransactions(t *testing.T) {
	if kind, mask := normalizeSQL("COMMIT;", ""); kind != "事务" || !strings.EqualFold(mask, "commit") {
		t.Fatalf("commit should be visible: %q / %q", kind, mask)
	}
	if kind, mask := normalizeSQL("ALTER TABLE orders ADD COLUMN note VARCHAR(64) DEFAULT 'secret';", ""); kind != "DDL" || strings.Contains(mask, "secret") || !strings.Contains(mask, "?") {
		t.Fatalf("ddl should be visible and redacted: %q / %q", kind, mask)
	}
	if kind, mask := normalizeSQL("GRANT ALL ON *.* TO 'app'@'%' IDENTIFIED BY 'pw123';", ""); kind != "其他" || !strings.Contains(mask, "已隐藏") || strings.Contains(mask, "pw123") {
		t.Fatalf("grant must stay hidden: %q / %q", kind, mask)
	}
	if kind, mask := normalizeSQL("CREATE USER 'u'@'localhost' IDENTIFIED BY 'pw123';", ""); !strings.Contains(mask, "已隐藏") || strings.Contains(mask, "pw123") {
		t.Fatalf("create user must stay hidden: %q / %q", kind, mask)
	}
	stmt, err := sqlparser.ParseStrictDDL("SELECT o.id FROM orders o WHERE o.status IN (1, 2) AND o.deleted_at IS NULL AND o.created_at >= '2026-01-01'")
	if err != nil {
		t.Fatal(err)
	}
	plan, ok := buildPlan(stmt, "qa")
	if !ok || !strings.Contains(plan.query, "IN (?, ?)") || !strings.Contains(plan.query, "IS NULL") || plan.sources[0].shape.rangeCol != "created_at" {
		t.Fatalf("expected alias/IN/IS NULL/range plan, got ok=%v %#v", ok, plan)
	}
}

func TestSlowMySQLIntegration(t *testing.T) {
	dsn := os.Getenv("CMDB_TEST_MYSQL_DSN")
	if dsn == "" {
		t.Skip("requires isolated MySQL fixture")
	}
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	vars, err := slowVariables(ctx, db)
	if err != nil || !strings.EqualFold(vars["slow_query_log"], "ON") {
		t.Fatalf("slow variables not available: %v", err)
	}
	job := slowJob{Start: time.Now().Unix() - 900, End: time.Now().Unix() + 5}
	for _, source := range []string{"FILE", "TABLE"} {
		var result logSample
		if source == "FILE" {
			result, err = readSlowFiles(ctx, vars, job)
		} else {
			result, err = readSlowTable(ctx, db, job)
		}
		if err != nil || len(result.rows) == 0 {
			t.Fatalf("%s has no real slow logs: %v", source, err)
		}
		var matching []logRow
		for _, row := range result.rows {
			if strings.HasSuffix(strings.TrimSuffix(strings.TrimSpace(row.raw), ";"), "ORDER BY created_at DESC LIMIT 20") {
				matching = append(matching, row)
			}
		}
		if len(matching) < 2 {
			t.Fatalf("%s did not extract both slow fixture queries", source)
		}
		analysis := aggregateSlow(ctx, db, vars, job, matching)
		group := analysis["groups"].([]object)[0]
		j, _ := json.Marshal(group)
		if analysis["digests"].(int) != 1 || group["plan"] == nil || !strings.Contains(fmt.Sprint(group["ddl"]), "ADD INDEX") ||
			strings.Contains(string(j), "fixture_secret") {
			t.Fatalf("%s digest, plan, candidate or redaction did not pass: %s", source, j)
		}
		if path := os.Getenv("CMDB_TEST_REPORT"); source == "FILE" && path != "" {
			analysis["config"] = object{"enabled": "on", "version": vars["version"], "long_query_time": vars["long_query_time"],
				"log_output": vars["log_output"], "slow_query_log_file": vars["slow_query_log_file"]}
			analysis["source"], analysis["partial"], analysis["notes"] = result.source, result.partial, result.notes
			data, err := json.Marshal(analysis)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestSeekSlowWindow(t *testing.T) {
	f, err := os.CreateTemp(t.TempDir(), "slow-*.log")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	base := int64(1700000000)
	// Write ~2 MiB of synthetic slow log spanning 20,000 seconds.
	for i := int64(0); i < 20000; i += 2 {
		ts := base + i
		fmt.Fprintf(f, "# Time: %s\n# User@Host: app[app] @ [10.0.0.1]\n# Query_time: 1.500000  Lock_time: 0.000100 Rows_sent: 1  Rows_examined: 100\nSET timestamp=%d;\nSELECT * FROM t WHERE id=%d;\n",
			time.Unix(ts, 0).UTC().Format(time.RFC3339Nano), ts, i)
	}
	info, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	targetStart, targetEnd := base+10000, base+10020
	offset, ok := seekSlowWindow(f, info.Size(), targetStart, time.UTC)
	if !ok || offset <= 0 {
		t.Fatalf("expected positive seek offset, got offset=%d ok=%v", offset, ok)
	}
	sample := logSample{source: "FILE"}
	used := scanSlowFile(context.Background(), f, false, 1<<20, slowJob{Start: targetStart, End: targetEnd}, time.UTC, &sample)
	if len(sample.rows) != 11 {
		t.Fatalf("expected 11 rows in [%d,%d], got %d (used=%d bytes)", targetStart, targetEnd, len(sample.rows), used)
	}
	if used >= 200<<10 {
		t.Fatalf("expected early stop after job.End+300, but read %d bytes", used)
	}
}

func TestProbePrevSchemaAndUniqueInfer(t *testing.T) {
	f, err := os.CreateTemp(t.TempDir(), "slow-schema-*.log")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	base := int64(1700000000)
	fmt.Fprintf(f, "# Time: %s\n# User@Host: app[app] @ [10.0.0.1]\n# Query_time: 1.500000  Lock_time: 0.000100 Rows_sent: 1  Rows_examined: 100\nuse `fanwei`;\nSET timestamp=%d;\nSELECT * FROM hrmresource WHERE id=1;\n",
		time.Unix(base, 0).UTC().Format(time.RFC3339Nano), base)
	for i := int64(2); i < 12000; i += 2 {
		ts := base + i
		fmt.Fprintf(f, "# Time: %s\n# User@Host: app[app] @ [10.0.0.1]\n# Query_time: 1.500000  Lock_time: 0.000100 Rows_sent: 1  Rows_examined: 100\nSET timestamp=%d;\nSELECT * FROM hrmresource WHERE id=%d;\n",
			time.Unix(ts, 0).UTC().Format(time.RFC3339Nano), ts, i)
	}
	sample := logSample{source: "FILE"}
	scanSlowFile(context.Background(), f, false, 1<<20, slowJob{Start: base + 10000, End: base + 10010}, time.UTC, &sample)
	if len(sample.rows) == 0 || sample.rows[0].schema != "fanwei" {
		t.Fatalf("expected looked-back schema 'fanwei', got rows=%d schema=%q", len(sample.rows), func() string {
			if len(sample.rows) > 0 {
				return sample.rows[0].schema
			}
			return ""
		}())
	}

	tableSchemas := map[string][]string{
		"hrmresource": {"fanwei"},
		"orders":      {"db_a", "db_b"},
		"a":           {"other_db_1", "other_db_2"},
	}
	if s, amb := inferUniqueSchema("select a.*, 0 as isAdmin from `hrmresource` a order by a.id asc;", tableSchemas); s != "fanwei" || amb {
		t.Fatalf("expected unique schema fanwei ignoring alias 'a', got s=%q amb=%v", s, amb)
	}
	if s, amb := inferUniqueSchema("select * from orders where id = 1;", tableSchemas); s != "" || !amb {
		t.Fatalf("expected ambiguous for duplicate table orders, got s=%q amb=%v", s, amb)
	}
	if m := slowSchema.FindStringSubmatch("# Thread_id: 123  Schema:   Last_errno: 0"); m != nil {
		t.Fatalf("expected empty Schema not to capture Last_errno:, got %v", m)
	}
	filtered := logSample{source: "FILE"}
	filtered.add(logRow{client: "monitor[monitor] @ localhost [] Id: 1", raw: "SELECT 1;"})
	filtered.add(logRow{client: "monitoring[monitoring] @ [10.0.0.2]", raw: "SELECT 2;"})
	if len(filtered.rows) != 1 || filtered.rows[0].raw != "SELECT 2;" {
		t.Fatalf("expected only monitor user filtered, got %+v", filtered.rows)
	}
}

func TestBuildPlanCommaJoinAndNegationOps(t *testing.T) {
	raw := "select a.mobile_phone from `ds-crm-master-3`.member_account a, `ds-crm-master-3`.customer c " +
		"where a.code = c.code and c.name regexp '^[0-9]' and a.grade_code = 'G1' and c.id_card_type != 1 " +
		"and c.id_card_number not like '%00%' and a.created_on < '2026-12-01' order by c.first_check_in_time limit 3"
	stmt, err := sqlparser.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	plan, ok := buildPlan(stmt, "ds-crm-master-0")
	if !ok {
		t.Fatalf("expected comma join + !=/not like/regexp to build safe EXPLAIN plan")
	}
	if len(plan.sources) != 2 {
		t.Fatalf("expected 2 sources, got %d", len(plan.sources))
	}
	if !contains(plan.sources[0].shape.equal, "code") || !contains(plan.sources[0].shape.equal, "grade_code") {
		t.Fatalf("expected positive equal cols on member_account, got %v", plan.sources[0].shape.equal)
	}
	if contains(plan.sources[1].shape.equal, "id_card_type") || contains(plan.sources[1].shape.equal, "name") {
		t.Fatalf("negation/regexp cols must not enter shape.equal: %v", plan.sources[1].shape.equal)
	}
}
