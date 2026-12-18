package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	slowMaxBytes   = 64 << 20
	slowSampleCap  = 10000
	slowTableLimit = 10000
	slowSQLSize    = 65536
)

type logRow struct {
	at                          int64
	query, lock, examined, sent float64
	schema, raw, client         string
}

type logSample struct {
	rows    []logRow
	source  string
	partial bool
	notes   []string
	bytes   int
}

func (sample *logSample) limited(reason string) {
	sample.partial = true
	for _, note := range sample.notes {
		if note == reason {
			return
		}
	}
	sample.notes = append(sample.notes, reason)
}

func isMonitorClient(client string) bool {
	c := strings.TrimSpace(strings.ToLower(client))
	return c == "monitor" || strings.HasPrefix(c, "monitor[") || strings.HasPrefix(c, "monitor ") || strings.HasPrefix(c, "monitor@")
}

func (sample *logSample) add(row logRow) {
	if isMonitorClient(row.client) {
		return
	}
	if len(sample.rows) >= slowSampleCap {
		sample.limited("超过 10,000 条样本上限。")
		return
	}
	if sample.bytes+len(row.raw) > slowMaxBytes {
		sample.limited("SQL 文本超过总预算。")
		return
	}
	sample.bytes += len(row.raw)
	sample.rows = append(sample.rows, row)
}

func underPath(path, root string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

func permittedLog(path string, roots []string) bool {
	for _, root := range roots {
		if root == "" || !filepath.IsAbs(root) || filepath.Clean(root) == "/" {
			continue
		}
		resolved, err := filepath.EvalSymlinks(root)
		if err == nil && !sensitiveDir(resolved) && !sensitiveDir(filepath.Dir(path)) && underPath(path, resolved) {
			return true
		}
	}
	return false
}

func openSlowFile(path string, roots []string) (*os.File, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return nil, err
	}
	if sensitiveDir(filepath.Dir(path)) || filepath.Clean(path) != resolved || !permittedLog(resolved, roots) {
		return nil, errors.New("慢日志不在允许的目录内。")
	}
	return openLogDescriptor(resolved, roots)
}

func sensitiveDir(dir string) bool {
	clean := filepath.Clean(dir)
	if clean == "/" || !filepath.IsAbs(clean) {
		return true
	}
	for _, blocked := range []string{"/etc", "/proc", "/sys", "/root", "/boot", "/dev", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/run"} {
		if clean == blocked || underPath(clean, blocked) {
			return true
		}
	}
	return false
}

func readSlowFiles(ctx context.Context, vars map[string]string, job slowJob) (logSample, error) {
	result := logSample{source: "FILE"}
	path := vars["slow_query_log_file"]
	if path == "" {
		return result, errors.New("MySQL 未返回慢日志文件路径。")
	}
	datadir := vars["datadir"]
	if !filepath.IsAbs(path) {
		if !filepath.IsAbs(datadir) {
			return result, errors.New("无法安全解析慢日志的相对路径。")
		}
		path = filepath.Join(datadir, path)
	}
	roots := append([]string{datadir, "/var/log/mysql", "/var/log/mariadb"}, filepath.SplitList(os.Getenv("CMDB_SLOW_LOG_DIRS"))...)
	if logDir := filepath.Dir(path); !sensitiveDir(logDir) {
		roots = append(roots, logDir)
	}
	location := time.Local
	if strings.EqualFold(vars["log_timestamps"], "UTC") {
		location = time.UTC
	}
	result.notes = append(result.notes, "FILE 只查当前文件及 .1 至 .10 的轮转文件（含 .gz），已删除或使用其他命名的文件不在范围内。")
	remaining := int64(slowMaxBytes)
	opened := 0
	currentMissing := false
	var paths = []string{path}
	for i := 1; i <= 10; i++ {
		base := path + "." + strconv.Itoa(i)
		paths = append(paths, base, base+".gz")
	}
	for i, candidate := range paths {
		if remaining <= 0 || len(result.rows) >= slowSampleCap {
			result.limited("受日志读取或样本上限限制，部分文件未搜索。")
			break
		}
		file, err := openSlowFile(candidate, roots)
		if err != nil {
			if i == 0 {
				currentMissing = true
			}
			if i == 0 || !os.IsNotExist(err) {
				result.limited("部分日志文件不存在、无权读取或路径不在允许范围。")
			}
			continue
		}
		opened++
		used := scanSlowFile(ctx, file, strings.HasSuffix(candidate, ".gz"), remaining, job, location, &result)
		file.Close()
		remaining -= used
		if err := ctx.Err(); err != nil {
			return result, err
		}
	}
	if opened == 0 || (currentMissing && len(result.rows) == 0) {
		return result, errors.New("无法读取 FILE 慢日志。请核对文件权限、路径及 CMDB_SLOW_LOG_DIRS。")
	}
	return result, nil
}

func probeLogTime(file *os.File, offset int64, loc *time.Location) (int64, bool) {
	if _, err := file.Seek(offset, io.SeekStart); err != nil {
		return 0, false
	}
	reader := bufio.NewReaderSize(file, 64<<10)
	var read int64
	if offset > 0 {
		// Discard the partial line at offset.
		for {
			chunk, isPrefix, err := reader.ReadLine()
			read += int64(len(chunk)) + 1
			if err != nil {
				return 0, false
			}
			if !isPrefix || read > 4<<20 {
				break
			}
		}
	}
	for read < 4<<20 {
		chunk, isPrefix, err := reader.ReadLine()
		read += int64(len(chunk)) + 1
		if err != nil && len(chunk) == 0 {
			return 0, false
		}
		if isPrefix {
			for isPrefix && read < 4<<20 {
				var more []byte
				more, isPrefix, err = reader.ReadLine()
				read += int64(len(more))
				if err != nil {
					return 0, false
				}
			}
			continue
		}
		line := string(chunk)
		if strings.HasPrefix(line, "# Time:") {
			if ts := logTime(strings.TrimPrefix(line, "# Time:"), loc); ts > 0 {
				return ts, true
			}
		} else if m := slowTimestamp.FindStringSubmatch(line); m != nil {
			if ts, err := strconv.ParseInt(m[1], 10, 64); err == nil && ts > 0 {
				return ts, true
			}
		}
	}
	return 0, false
}

func seekSlowWindow(file *os.File, size, targetStart int64, loc *time.Location) (int64, bool) {
	if size <= 0 || targetStart <= 0 {
		return 0, false
	}
	lo, hi, found := int64(0), size, false
	for step := 0; step < 24 && hi-lo > 4096; step++ {
		mid := lo + (hi-lo)/2
		ts, ok := probeLogTime(file, mid, loc)
		if !ok {
			hi = mid
			continue
		}
		found = true
		if ts < targetStart {
			lo = mid
		} else {
			hi = mid
		}
	}
	if !found {
		return 0, false
	}
	if lo > 8192 {
		lo -= 8192
	} else {
		lo = 0
	}
	return lo, true
}

func probePrevSchema(file *os.File, offset int64) string {
	if offset <= 0 {
		return ""
	}
	const lookback = 2 << 20
	start := offset - lookback
	if start < 0 {
		start = 0
	}
	if _, err := file.Seek(start, io.SeekStart); err != nil {
		return ""
	}
	reader := bufio.NewReaderSize(io.LimitReader(file, offset-start), 64<<10)
	if start > 0 {
		// Discard possible partial first line.
		for {
			_, isPrefix, err := reader.ReadLine()
			if err != nil || !isPrefix {
				break
			}
		}
	}
	found := ""
	for {
		chunk, isPrefix, err := reader.ReadLine()
		if isPrefix {
			for isPrefix && err == nil {
				_, isPrefix, err = reader.ReadLine()
			}
			if err != nil {
				break
			}
			continue
		}
		if len(chunk) > 0 {
			line := string(chunk)
			if strings.HasPrefix(line, "#") {
				if match := slowSchema.FindStringSubmatch(line); match != nil {
					found = match[1]
				}
			} else if lower := strings.ToLower(line); strings.HasPrefix(lower, "use ") && strings.HasSuffix(line, ";") {
				s := strings.TrimSpace(strings.TrimSuffix(line[4:], ";"))
				found = strings.ReplaceAll(strings.Trim(s, "`"), "``", "`")
			}
		}
		if err != nil {
			break
		}
	}
	return found
}

func scanSlowFile(ctx context.Context, file *os.File, zipped bool, budget int64, job slowJob, loc *time.Location, sample *logSample) int64 {
	var reader io.Reader = file
	initSchema := ""
	if zipped {
		archive, err := gzip.NewReader(io.LimitReader(file, budget))
		if err != nil {
			sample.limited("部分压缩轮转文件无法读取。")
			return 0
		}
		defer archive.Close()
		reader = archive
	} else if info, err := file.Stat(); err == nil && info.Size() > 0 {
		var seekOffset int64
		if info.Size() > 1<<20 && job.Start > 0 {
			if offset, ok := seekSlowWindow(file, info.Size(), job.Start, loc); ok {
				seekOffset = offset
			} else if info.Size() > budget {
				seekOffset = info.Size() - budget
				sample.limited("文件超过读取上限，只检查了最新的部分字节。")
			}
		} else if info.Size() > budget {
			seekOffset = info.Size() - budget
			sample.limited("文件超过读取上限，只检查了最新的部分字节。")
		}
		if seekOffset > 0 {
			initSchema = probePrevSchema(file, seekOffset)
		}
		if _, err := file.Seek(seekOffset, io.SeekStart); err != nil {
			sample.limited("无法定位大日志文件，已跳过。")
			return 0
		}
	}
	limited := &io.LimitedReader{R: reader, N: budget}
	recordFileWithSchema(ctx, limited, job, loc, sample, initSchema)
	if limited.N == 0 {
		sample.limited("FILE 读取达到 64 MiB 上限。")
	}
	return budget - limited.N
}

var slowHeader = regexp.MustCompile(`(?i)^#\s*Query_time:\s*([0-9.]+)\s+Lock_time:\s*([0-9.]+)\s+Rows_sent:\s*([0-9]+)\s+Rows_examined:\s*([0-9]+)`)
var slowSchema = regexp.MustCompile(`(?i)\bSchema:[ \t]+([^\s:]+)(?:[ \t]|$)`)
var slowTimestamp = regexp.MustCompile(`(?i)^SET\s+timestamp\s*=\s*([0-9]+)(?:\.[0-9]+)?;`)

func logTime(value string, loc *time.Location) int64 {
	value = strings.TrimSpace(value)
	if t, err := time.Parse(time.RFC3339Nano, value); err == nil {
		return t.Unix()
	}
	for _, layout := range []string{"060102 15:04:05", "2006-01-02 15:04:05", "2006-01-02T15:04:05.999999"} {
		if t, err := time.ParseInLocation(layout, strings.Join(strings.Fields(value), " "), loc); err == nil {
			return t.Unix()
		}
	}
	return 0
}

func recordFile(ctx context.Context, input io.Reader, job slowJob, loc *time.Location, result *logSample) {
	recordFileWithSchema(ctx, input, job, loc, result, "")
}

func recordFileWithSchema(ctx context.Context, input io.Reader, job slowJob, loc *time.Location, result *logSample, initSchema string) {
	reader := bufio.NewReaderSize(input, 32<<10)
	var sqlText bytes.Buffer
	var record logRow
	gotHeader, tooLong := false, false
	var inheritedTime int64
	schema := initSchema
	finish := func() {
		if record.at <= 0 {
			record.at = inheritedTime
		}
		if gotHeader && record.at >= job.Start && record.at <= job.End {
			if tooLong {
				result.limited("超过 64 KiB 的 SQL 样本已忽略。")
			} else if statement := strings.TrimSpace(sqlText.String()); strings.HasSuffix(statement, ";") {
				record.raw = statement
				if record.schema == "" {
					record.schema = schema
				}
				result.add(record)
			} else {
				result.limited("遇到无正文或不完整的日志记录。")
			}
		} else if gotHeader && record.at == 0 {
			result.limited("遇到无法解析时间戳的慢日志。")
		}
		record = logRow{}
		gotHeader, tooLong = false, false
		sqlText.Reset()
	}
	readLine := func() (string, bool, error) {
		var buf bytes.Buffer
		overflow := false
		for {
			chunk, isPrefix, err := reader.ReadLine()
			if err != nil {
				if err == io.EOF && buf.Len() > 0 {
					return buf.String(), overflow, nil
				}
				return "", overflow, err
			}
			if !overflow {
				if buf.Len()+len(chunk) > 128<<10 {
					overflow = true
				} else {
					buf.Write(chunk)
				}
			}
			if !isPrefix {
				return buf.String(), overflow, nil
			}
		}
	}
	for {
		if ctx.Err() != nil || len(result.rows) >= slowSampleCap {
			result.limited("慢日志读取停止于任务时限或记录上限。")
			return
		}
		line, overflow, err := readLine()
		if err != nil {
			if err != io.EOF {
				result.limited("部分日志记录过长或文件读取中断。")
				return
			}
			break
		}
		if overflow {
			if gotHeader {
				tooLong = true
			}
			continue
		}
		switch {
		case strings.HasPrefix(line, "# Time:"):
			finish()
			inheritedTime = logTime(strings.TrimPrefix(line, "# Time:"), loc)
			if job.End > 0 && inheritedTime > job.End+300 {
				return
			}
		case strings.HasPrefix(line, "# User@Host:"):
			if gotHeader {
				finish()
			}
			record.client = strings.Join(strings.Fields(strings.TrimPrefix(line, "# User@Host:")), " ")
		case strings.HasPrefix(line, "# administrator command:") && sqlText.Len() == 0:
			gotHeader = false // MySQL may log Quit and other non-SQL protocol commands.
			record = logRow{}
		case strings.HasPrefix(line, "#") && sqlText.Len() == 0:
			if match := slowSchema.FindStringSubmatch(line); match != nil && record.schema == "" {
				record.schema = match[1]
			}
			if m := slowHeader.FindStringSubmatch(line); m != nil {
				gotHeader = true
				record.query, _ = strconv.ParseFloat(m[1], 64)
				record.lock, _ = strconv.ParseFloat(m[2], 64)
				record.sent, _ = strconv.ParseFloat(m[3], 64)
				record.examined, _ = strconv.ParseFloat(m[4], 64)
			}
		case gotHeader:
			if sqlText.Len() == 0 {
				if m := slowTimestamp.FindStringSubmatch(line); m != nil {
					record.at, _ = strconv.ParseInt(m[1], 10, 64)
					continue
				}
				if lower := strings.ToLower(line); strings.HasPrefix(lower, "use ") && strings.HasSuffix(line, ";") {
					schema = strings.TrimSpace(strings.TrimSuffix(line[4:], ";"))
					schema = strings.ReplaceAll(strings.Trim(schema, "`"), "``", "`")
					record.schema = schema
					continue
				}
			}
			if sqlText.Len()+len(line)+1 > slowSQLSize {
				tooLong = true
			} else if !tooLong {
				sqlText.WriteString(line)
				sqlText.WriteByte('\n')
			}
		}
	}
	finish()
}

func readSlowTable(ctx context.Context, db *sql.DB, job slowJob) (logSample, error) {
	result := logSample{source: "TABLE"}
	read, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	rows, err := db.QueryContext(read, fmt.Sprintf(`SELECT /*+ MAX_EXECUTION_TIME(5000) */ UNIX_TIMESTAMP(start_time),
	    TIME_TO_SEC(query_time), TIME_TO_SEC(lock_time), rows_examined, rows_sent,
	    IFNULL(db,''), LEFT(sql_text,%d), IFNULL(user_host,'') FROM mysql.slow_log WHERE start_time>=FROM_UNIXTIME(?) AND start_time<FROM_UNIXTIME(?) LIMIT %d`, slowSQLSize+1, slowTableLimit+1), job.Start, job.End+1)
	if err != nil {
		return result, errors.New("TABLE 慢日志不可读，请确认监控账号可 SELECT mysql.slow_log，或使用 FILE。")
	}
	defer rows.Close()
	scanned := 0
	for rows.Next() {
		scanned++
		if scanned > slowTableLimit {
			result.limited("TABLE 在选定时间内仅读取前 10,000 行，时间范围内可能还有未检查的记录。")
			break
		}
		var row logRow
		var when float64
		if err := rows.Scan(&when, &row.query, &row.lock, &row.examined, &row.sent, &row.schema, &row.raw, &row.client); err != nil {
			result.limited("TABLE 有字段无法解析，部分记录未计入。")
			continue
		}
		row.at = int64(when)
		if row.at < job.Start || row.at > job.End {
			continue
		}
		if len(row.raw) > slowSQLSize {
			result.limited("超过 64 KiB 的 SQL 样本已忽略。")
			continue
		}
		result.add(row)
	}
	if rows.Err() != nil {
		if scanned == 0 {
			return result, errors.New("读取 TABLE 慢日志失败或超时，请检查权限和数据库负载。")
		}
		result.limited("TABLE 读取超时或中断，已保留成功读取的部分。")
	}
	return result, nil
}
