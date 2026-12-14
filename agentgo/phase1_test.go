package main

import (
	"context"
	"database/sql"
	"encoding/json"
	p "github.com/xwb1989/sqlparser"
	"os"
	"strings"
	"testing"
	"time"
)

var workloads = []string{
	"SELECT o.user_id, COUNT(*) FROM orders o JOIN users u ON o.user_id=u.id WHERE o.status IN (1,2) AND u.name IS NULL GROUP BY o.user_id ORDER BY o.user_id",
	"UPDATE orders SET status=99 WHERE user_id=101 AND created_at BETWEEN '2025-01-01' AND '2027-01-01'",
	"DELETE FROM orders WHERE user_id=101 ORDER BY created_at LIMIT 5",
}

func TestReadOnlyPlans(t *testing.T) {
	for _, raw := range workloads {
		stmt, err := p.ParseStrictDDL(raw)
		plan, ok := buildPlan(stmt, "cmdbqa")
		if err != nil || !ok || !strings.HasPrefix(plan.query, "EXPLAIN FORMAT=JSON SELECT ") || strings.Contains(plan.query, "101") || strings.Contains(plan.query, "99") {
			t.Fatalf("unsafe plan: %v %s", err, plan.query)
		}
	}
	rows, sorted, temp := planRows(`{"query_block":{"ordering_operation":{"using_filesort":true,"using_temporary_table":true,"table":{"table_name":"t","attached_condition":"SECRET"}}}}`)
	data, _ := json.Marshal(rows)
	if !sorted || !temp || len(rows) != 1 || strings.Contains(string(data), "SECRET") {
		t.Fatal(string(data))
	}
}
func TestInspectFixture(t *testing.T) {
	dsn := os.Getenv("CMDB_PHASE1_FIXTURE")
	if dsn == "" {
		t.Skip("dedicated isolated fixture only")
	}
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	vars, err := slowVariables(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"overview", "space", "sessions", "locks", "digest"} {
		out := inspect(ctx, db, vars, kind)
		if out["error"] != nil {
			t.Fatal(kind, out["error"])
		}
		for _, note := range out["notes"].([]string) {
			if strings.Contains(note, "失败") {
				t.Error(kind, note)
			}
		}
	}
	for _, raw := range workloads {
		entry := object{}
		evaluatePlan(ctx, db, &digestGroup{example: logRow{raw: raw}, schema: "cmdbqa", count: 1}, entry, false, func(string, string, string) {})
		if entry["plan"] == nil {
			t.Error(raw, entry["plan_note"])
		}
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "SELECT id FROM cmdbqa.orders WHERE id=1 FOR UPDATE"); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		second, e := db.BeginTx(ctx, nil)
		if e == nil {
			_, e = second.ExecContext(ctx, "SELECT id FROM cmdbqa.orders WHERE id=1 FOR UPDATE")
			second.Rollback()
		}
		done <- e
	}()
	blocked := false
	for attempt := 0; attempt < 10; attempt++ {
		time.Sleep(150 * time.Millisecond)
		info := inspect(ctx, db, vars, "locks")
		if waits, _ := info["waits"].([]object); len(waits) > 0 {
			blocked = true
			break
		}
	}
	tx.Rollback()
	if err = <-done; err != nil || !blocked {
		t.Fatal("missing blocking chain", err)
	}
	var n int
	if err = db.QueryRowContext(ctx, "SELECT COUNT(*) FROM cmdbqa.orders WHERE user_id=101 AND status=1").Scan(&n); err != nil || n != 1 {
		t.Fatal("fixture changed", err, n)
	}
}
func TestDiagnosticPrivacy(t *testing.T) {
	for _, raw := range []string{
		"WITH recent AS (SELECT 'secret' name) SELECT * FROM recent;",
		"CALL settle(123, 'secret')", "REPLACE INTO t VALUES (123, 'secret')",
		"CREATE TABLE t (id varchar(20) DEFAULT 'secret')", "INSERT INTO t VALUES (123,'secret')",
		"ALTER USER 'demo'@'%' IDENTIFIED BY 'secret'", "SET PASSWORD = 'secret'",
	} {
		_, text := normalizeSQL(raw, "")
		if strings.Contains(text, "secret") || strings.Contains(text, "123") || text == "" {
			t.Errorf("unsafe: %s", text)
		}
	}
	for _, raw := range []string{"DELETE FROM t", "UPDATE t SET a=1", "SELECT * FROM t WHERE x=sleep(1)", "SELECT * FROM t JOIN mysql.user u ON t.id=u.id"} {
		stmt, _ := p.ParseStrictDDL(raw)
		if _, ok := buildPlan(stmt, "qa"); ok {
			t.Error("unexpected plan", raw)
		}
	}
	dead := deadlockSummary("LATEST DETECTED DEADLOCK\n2026-12-14 08:00:00\nTRANSACTION 23, ACTIVE 10 sec\nMySQL thread id 45, secret\n*** WE ROLL BACK TRANSACTION (1)")
	if dead["victim"] != "1" || dead["threads"].([]string)[0] != "45" {
		t.Fatal(dead)
	}
}
