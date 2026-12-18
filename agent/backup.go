package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	backupDefaultUser = "backup"
	backupDefaultPass = "Bk@2026"
	backupMinFree     = uint64(10) << 30 // 10 GiB
	backupPolicyFile  = "/etc/mysql-cmdb/backup.json"
)

type backupPolicy struct {
	UID          string `json:"uid"`
	Endpoint     string `json:"endpoint"`
	Enabled      bool   `json:"enabled"`
	Engine       string `json:"engine"`
	ScheduleTime string `json:"schedule_time"`
	NASDir       string `json:"nas_dir"`
	RetainDays   int    `json:"retain_days"`
}

type backupTask struct {
	ID         string `json:"id"`
	UID        string `json:"uid"`
	Endpoint   string `json:"endpoint"`
	Trigger    string `json:"trigger"`
	Engine     string `json:"engine"`
	NASDir     string `json:"nas_dir"`
	RetainDays int    `json:"retain_days"`
}

var backupMu sync.Mutex

func loadLocalPolicies() []backupPolicy {
	raw, err := os.ReadFile(backupPolicyFile)
	if err != nil {
		return nil
	}
	var list []backupPolicy
	if json.Unmarshal(raw, &list) != nil {
		return nil
	}
	return list
}

func saveLocalPolicies(list []backupPolicy) {
	raw, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(backupPolicyFile), 0750)
	tmp := backupPolicyFile + ".tmp"
	if os.WriteFile(tmp, raw, 0600) == nil {
		_ = os.Rename(tmp, backupPolicyFile)
	}
}

func backupCredentials() (string, string) {
	cnf := env("CMDB_BACKUP_CNF", "/etc/mysql-cmdb/backup.cnf")
	if prof, err := iniProfile(cnf, "client"); err == nil && prof["user"] != "" {
		return prof["user"], prof["password"]
	}
	return env("CMDB_BACKUP_USER", backupDefaultUser), env("CMDB_BACKUP_PASSWORD", backupDefaultPass)
}

func probeWritable(dir string) error {
	done := make(chan error, 1)
	go func() {
		if err := os.MkdirAll(dir, 0750); err != nil {
			done <- fmt.Errorf("无法创建备份目录 %s: %w", dir, err)
			return
		}
		probe := filepath.Join(dir, fmt.Sprintf(".cmdb-probe-%d", time.Now().UnixNano()))
		if err := os.WriteFile(probe, []byte("ok"), 0600); err != nil {
			done <- fmt.Errorf("NAS 目录不可写: %w", err)
			return
		}
		_ = os.Remove(probe)
		done <- nil
	}()
	select {
	case err := <-done:
		return err
	case <-time.After(5 * time.Second):
		return errors.New("NAS 写入探针超时（5秒），疑似网络存储卡死，已中止备份")
	}
}

func findMysqldump(basedir string) (string, error) {
	candidates := []string{}
	if basedir != "" {
		candidates = append(candidates, filepath.Join(basedir, "bin", "mysqldump"))
	}
	candidates = append(candidates, "/usr/local/mysql/bin/mysqldump", "/usr/bin/mysqldump", "/usr/local/bin/mysqldump")
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0111 != 0 {
			return p, nil
		}
	}
	if p, err := exec.LookPath("mysqldump"); err == nil {
		return p, nil
	}
	return "", errors.New("未在本机找到 mysqldump 可执行程序，请确认 MySQL 客户端路径")
}

func backupTag(hostName, ip, endpoint string) string {
	clean := func(s string) string {
		s = strings.TrimSpace(s)
		var b strings.Builder
		for _, r := range s {
			if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '-' || r == '_' {
				b.WriteRune(r)
			} else {
				b.WriteByte('_')
			}
		}
		return strings.Trim(b.String(), "_")
	}
	parts := []string{clean(hostName)}
	if ip != "" {
		parts = append(parts, clean(ip))
	}
	if endpoint != "" {
		parts = append(parts, clean(filepath.Base(endpoint)))
	}
	return strings.Join(parts, "_")
}

func cleanupOldBackups(dir, tag string, retainDays int, keepName string) int {
	if retainDays <= 0 {
		return 0
	}
	cutoff := time.Now().Add(-time.Duration(retainDays) * 24 * time.Hour)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	prefix := tag + "_"
	removed := 0
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || name == keepName || !strings.HasSuffix(name, ".sql.gz") || (tag != "" && !strings.HasPrefix(name, prefix)) {
			continue
		}
		info, err := e.Info()
		if err == nil && info.ModTime().Before(cutoff) {
			if os.Remove(filepath.Join(dir, name)) == nil {
				removed++
			}
		}
	}
	return removed
}

func runBackup(ctx context.Context, task backupTask, hostName, ip string) object {
	started := time.Now().Unix()
	target := fmt.Sprintf("%s (%s:%s)", hostName, ip, task.Endpoint)
	if ip == "" {
		target = fmt.Sprintf("%s:%s", hostName, task.Endpoint)
	}
	res := object{
		"id": task.ID, "uid": task.UID, "target": target, "trigger": task.Trigger,
		"engine": first(task.Engine, "mysqldump"), "status": "failed",
		"file_path": "", "file_size": int64(0), "duration": int64(0),
		"started_at": started, "finished_at": started, "error": "", "log": "",
	}
	fail := func(errMsg, detail string) object {
		now := time.Now().Unix()
		res["finished_at"] = now
		res["duration"] = now - started
		res["error"] = errMsg
		res["log"] = detail
		return res
	}

	if !backupMu.TryLock() {
		return fail("本机已有正在执行的备份任务，本次已跳过", "单机备份互斥保护生效")
	}
	defer backupMu.Unlock()

	if task.Engine != "" && task.Engine != "mysqldump" {
		return fail("物理热备 (xtrabackup) 暂未开放，请选用逻辑备份 (mysqldump)", "")
	}
	if strings.TrimSpace(task.NASDir) == "" {
		return fail("未配置 NAS 备份目录", "")
	}

	// Gate 1: /proc/mounts network filesystem check
	mnt, ok := matchNASMount(task.NASDir)
	if !ok {
		return fail("目标目录未挂载 NAS（NFS/CIFS），已中止备份以防撑爆本机磁盘", "检查目录: "+task.NASDir)
	}
	// Gate 2: free space >= 10 GiB
	if mnt.Free < backupMinFree {
		return fail(fmt.Sprintf("NAS 挂载点 %s 剩余空间不足（当前 %.1f GiB，要求 ≥ 10 GiB）", mnt.Path, float64(mnt.Free)/(1<<30)), "")
	}
	// Gate 3: 5s writable probe on target subdir
	tag := backupTag(hostName, ip, task.Endpoint)
	subDir := filepath.Join(filepath.Clean(task.NASDir), tag)
	if err := probeWritable(subDir); err != nil {
		return fail(err.Error(), "目标目录: "+subDir)
	}

	// Connect MySQL with backup account to detect basedir, log_bin and endpoint
	user, pass := backupCredentials()
	discovered, err := discover(ctx)
	if err != nil {
		return fail("发现本机 MySQL 进程失败: "+err.Error(), "")
	}
	var matchedEP *endpoints
	for _, ep := range discovered {
		if strings.HasPrefix(task.Endpoint, "/") {
			if ep.sockets[task.Endpoint] {
				matchedEP = ep
				break
			}
		} else if p, err := strconv.Atoi(task.Endpoint); err == nil {
			for _, port := range ep.hosts {
				if port == p {
					matchedEP = ep
					break
				}
			}
		}
		if matchedEP != nil {
			break
		}
	}
	if matchedEP == nil {
		return fail("未找到端口/Socket 对应的本地 MySQL 实例: "+task.Endpoint, "")
	}

	prof := map[string]string{"user": user, "password": pass}
	connCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	db, err := connectEndpoint(connCtx, prof, matchedEP)
	cancel()
	if err != nil {
		return fail("备份账号 (backup) 登录 MySQL 失败，请确认已执行建号与授权 SQL", err.Error())
	}
	var basedir, logBin, sockVar string
	_ = db.QueryRowContext(ctx, "SELECT @@basedir, @@log_bin, @@socket").Scan(&basedir, &logBin, &sockVar)
	db.Close()

	dumpBin, err := findMysqldump(basedir)
	if err != nil {
		return fail(err.Error(), "basedir="+basedir)
	}

	// Create 0600 temporary defaults-extra-file so password never appears in ps -ef
	cnfFile, err := os.CreateTemp("/tmp", "cmdb-bk-*.cnf")
	if err != nil {
		return fail("无法创建临时凭据文件", err.Error())
	}
	cnfPath := cnfFile.Name()
	defer os.Remove(cnfPath)
	_ = cnfFile.Chmod(0600)
	_, _ = fmt.Fprintf(cnfFile, "[client]\nuser=%s\npassword=%q\n", user, pass)
	_ = cnfFile.Close()

	args := []string{"--defaults-extra-file=" + cnfPath}
	if sockVar != "" {
		if _, err := os.Stat(sockVar); err == nil {
			args = append(args, "--socket="+sockVar)
		}
	}
	if len(args) == 1 {
		if strings.HasPrefix(task.Endpoint, "/") {
			args = append(args, "--socket="+task.Endpoint)
		} else {
			args = append(args, "-h", "127.0.0.1", "-P", task.Endpoint)
		}
	}
	args = append(args, "--single-transaction", "--quick")
	if logBin == "1" || strings.EqualFold(logBin, "ON") {
		args = append(args, "--master-data=2")
	}
	args = append(args, "--hex-blob", "--max-allowed-packet=64M", "--all-databases")

	stamp := time.Now().Format("20060102_150405")
	finalPath := filepath.Join(subDir, fmt.Sprintf("%s_%s.sql.gz", tag, stamp))
	tmpPath := finalPath + ".tmp"
	outFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0640)
	if err != nil {
		return fail("无法在 NAS 上创建备份文件", err.Error())
	}

	runCtx, runCancel := context.WithTimeout(ctx, 4*time.Hour)
	defer runCancel()
	cmd := exec.CommandContext(runCtx, dumpBin, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		outFile.Close()
		_ = os.Remove(tmpPath)
		return fail("无法创建 mysqldump 输出管道", err.Error())
	}
	var stderr bytes.Buffer
	cmd.Stderr = &limitedWriter{buf: &stderr, max: 8192}

	if err := cmd.Start(); err != nil {
		outFile.Close()
		_ = os.Remove(tmpPath)
		return fail("启动 mysqldump 失败: "+err.Error(), "")
	}

	gz, _ := gzip.NewWriterLevel(outFile, gzip.BestSpeed)
	_, copyErr := io.Copy(gz, stdout)
	gzErr := gz.Close()
	closeErr := outFile.Close()
	if copyErr != nil || gzErr != nil || closeErr != nil {
		runCancel()
		_ = stdout.Close()
	}
	waitErr := cmd.Wait()

	if copyErr != nil || gzErr != nil || closeErr != nil || waitErr != nil {
		_ = os.Remove(tmpPath)
		errText := strings.TrimSpace(stderr.String())
		if errText == "" {
			for _, e := range []error{waitErr, copyErr, gzErr, closeErr} {
				if e != nil {
					errText = e.Error()
					break
				}
			}
		}
		return fail("mysqldump 执行失败", errText)
	}

	info, err := os.Stat(tmpPath)
	if err != nil || info.Size() == 0 {
		_ = os.Remove(tmpPath)
		return fail("备份文件为空，已清理临时文件", strings.TrimSpace(stderr.String()))
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return fail("无法重命名备份文件: "+err.Error(), "")
	}

	removed := cleanupOldBackups(subDir, tag, task.RetainDays, filepath.Base(finalPath))
	now := time.Now().Unix()
	note := fmt.Sprintf("NAS 挂载点 %s (%s) · 命令: %s · 清理过期备份 %d 份", mnt.Path, mnt.FSType, filepath.Base(dumpBin), removed)
	if warn := strings.TrimSpace(stderr.String()); warn != "" {
		note += "\n" + warn
	}
	res["status"] = "success"
	res["file_path"] = finalPath
	res["file_size"] = info.Size()
	res["finished_at"] = now
	res["duration"] = now - started
	res["log"] = note
	return res
}

type limitedWriter struct {
	buf *bytes.Buffer
	max int
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	if w.buf.Len() < w.max {
		remain := w.max - w.buf.Len()
		if len(p) > remain {
			w.buf.Write(p[:remain])
		} else {
			w.buf.Write(p)
		}
	}
	return len(p), nil
}

func backupAPI(ctx context.Context, reportURL, token string, body object, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(reportURL, "/")+"/api/backup/agent", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

func randomID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func backupWorker(ctx context.Context, reportURL, token, hostID, hostName string) {
	policies := loadLocalPolicies()
	lastRunDay := map[string]string{}
	syncTicker := time.NewTicker(15 * time.Second)
	schedTicker := time.NewTicker(30 * time.Second)
	defer syncTicker.Stop()
	defer schedTicker.Stop()

	execute := func(task backupTask) {
		started := time.Now().Unix()
		defer func() {
			if r := recover(); r != nil {
				log.Printf("备份执行发生异常 panic task=%s: %v", task.ID, r)
				_ = backupAPI(ctx, reportURL, token, object{
					"action": "report", "host": hostID,
					"id": task.ID, "uid": task.UID, "trigger": task.Trigger,
					"engine": first(task.Engine, "mysqldump"), "status": "failed",
					"file_path": "", "file_size": int64(0),
					"duration":   int64(time.Now().Unix() - started),
					"started_at": started, "finished_at": time.Now().Unix(),
					"error": fmt.Sprintf("Agent 内部异常: %v", r), "log": "",
				}, nil)
			}
		}()
		ip := hostIP(reportURL)
		log.Printf("开始执行备份 task=%s uid=%s trigger=%s", task.ID, task.UID, task.Trigger)
		result := runBackup(ctx, task, hostName, ip)
		result["action"] = "report"
		result["host"] = hostID
		if err := backupAPI(ctx, reportURL, token, result, nil); err != nil {
			log.Printf("上报备份结果失败: %v", err)
		} else {
			log.Printf("备份结束 task=%s status=%v size=%v", task.ID, result["status"], result["file_size"])
		}
	}

	queue := make(chan backupTask, 16)
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case task := <-queue:
				execute(task)
			}
		}
	}()
	enqueue := func(task backupTask) {
		select {
		case queue <- task:
		default:
			log.Printf("备份队列已满，跳过 task=%s uid=%s", task.ID, task.UID)
		}
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-syncTicker.C:
			var reply struct {
				Policies []backupPolicy `json:"policies"`
				Trigger  *backupTask    `json:"trigger"`
			}
			if err := backupAPI(ctx, reportURL, token, object{"action": "sync", "host": hostID}, &reply); err == nil {
				if reply.Policies != nil {
					policies = reply.Policies
					saveLocalPolicies(policies)
				}
				if reply.Trigger != nil {
					enqueue(*reply.Trigger)
				}
			}
		case <-schedTicker.C:
			now := time.Now()
			hhmm := now.Format("15:04")
			day := now.Format("2006-01-02")
			for _, pol := range policies {
				if !pol.Enabled || pol.ScheduleTime != hhmm || lastRunDay[pol.UID] == day {
					continue
				}
				lastRunDay[pol.UID] = day
				task := backupTask{
					ID: randomID(), UID: pol.UID, Endpoint: pol.Endpoint,
					Trigger: "schedule", Engine: first(pol.Engine, "mysqldump"),
					NASDir: pol.NASDir, RetainDays: pol.RetainDays,
				}
				enqueue(task)
			}
		}
	}
}
