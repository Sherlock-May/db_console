package main

import (
	"compress/gzip"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSlowRotationAndPath(t *testing.T) {
	data := t.TempDir()
	main := filepath.Join(data, "mysql-slow.log")
	if err := os.WriteFile(main, nil, 0600); err != nil {
		t.Fatal(err)
	}
	z, err := os.Create(main + ".1.gz")
	if err != nil {
		t.Fatal(err)
	}
	out := gzip.NewWriter(z)
	_, err = out.Write([]byte("# Time: 2026-11-23T06:00:00Z\n# Query_time: 2 Lock_time: 0 Rows_sent: 1 Rows_examined: 10\nSELECT 1;\n"))
	if err != nil || out.Close() != nil || z.Close() != nil {
		t.Fatal("failed to write test rotation")
	}
	at := logTime("2026-11-23T06:00:00Z", time.UTC)
	found, err := readSlowFiles(context.Background(), map[string]string{"datadir": data, "slow_query_log_file": main, "log_timestamps": "UTC"}, slowJob{Start: at - 1, End: at + 1})
	if err != nil || len(found.rows) != 1 || found.partial {
		t.Fatalf("failed to read compressed rotation: %+v %v", found, err)
	}
	outside := filepath.Join(t.TempDir(), "not-allowed.log")
	if err := os.WriteFile(outside, []byte("restricted"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(data, "redirect.log")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if f, err := openSlowFile(link, []string{data}); err == nil {
		f.Close()
		t.Fatal("accepted a symlink to outside the permitted directories")
	}
	if !sensitiveDir("/etc/mysql") || !sensitiveDir("/") || sensitiveDir("/data/mysql/logs") {
		t.Fatal("unexpected sensitiveDir classification")
	}
}
