package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const version = "2.2.7"

type object = map[string]any

var (
	processName = regexp.MustCompile(`"(?:mysqld|mariadbd)",(?:pid=)?(\d+)`)
	sectionName = regexp.MustCompile(`(?m)^\s*\[([^\]\r\n]+)\]\s*$`)
	client      = &http.Client{Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
)

type endpoints struct {
	sockets   map[string]bool
	hosts     map[string]int
	listeners []string
}

func discover(ctx context.Context) ([]*endpoints, error) {
	processes := map[string]*endpoints{}
	var result []*endpoints
	for _, flag := range []string{"-ltpn", "-lxpn"} {
		scan, cancel := context.WithTimeout(ctx, 6*time.Second)
		output, err := exec.CommandContext(scan, "ss", flag).Output()
		cancel()
		if err != nil {
			return nil, fmt.Errorf("ss %s: %w", flag, err)
		}
		for _, line := range strings.Split(string(output), "\n") {
			match, fields := processName.FindStringSubmatch(line), strings.Fields(line)
			if match == nil || len(fields) < 5 {
				continue
			}
			entry := processes[match[1]]
			if entry == nil {
				entry = &endpoints{sockets: map[string]bool{}, hosts: map[string]int{}}
				processes[match[1]] = entry
				result = append(result, entry)
			}
			if flag == "-lxpn" {
				path := fields[4]
				if strings.HasPrefix(path, "/") && !strings.HasSuffix(path, "mysqlx.sock") {
					entry.sockets[path] = true
				}
				continue
			}
			host, port := listenEndpoint(fields[3])
			if port == 0 || port == 33060 {
				continue
			}
			entry.listeners = append(entry.listeners, fields[3])
			portText := strconv.Itoa(port)
			switch host {
			case "*", "::":
				entry.hosts[net.JoinHostPort("127.0.0.1", portText)] = port
				entry.hosts[net.JoinHostPort("::1", portText)] = port
			case "0.0.0.0":
				entry.hosts[net.JoinHostPort("127.0.0.1", portText)] = port
			default:
				entry.hosts[net.JoinHostPort(host, portText)] = port
			}
		}
	}
	return result, nil
}

func listenEndpoint(address string) (string, int) {
	host, portText, err := net.SplitHostPort(address)
	if err != nil {
		// Older iproute2 prints IPv6 listeners as :::3306.
		index := strings.LastIndexByte(address, ':')
		if index < 0 {
			return "", 0
		}
		host, portText = address[:index], address[index+1:]
		ip := strings.SplitN(host, "%", 2)[0]
		if !strings.Contains(ip, ":") || net.ParseIP(ip) == nil {
			return "", 0
		}
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return "", 0
	}
	return host, port
}

func env(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func check(ctx context.Context, url string) error {
	request, err := http.NewRequestWithContext(ctx, "GET", strings.TrimRight(url, "/")+"/health", nil)
	if err != nil {
		return err
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	var health struct{ OK bool }
	if response.StatusCode != http.StatusOK || json.NewDecoder(response.Body).Decode(&health) != nil || !health.OK {
		return errors.New("CMDB /health 未返回成功状态")
	}
	return nil
}

func post(ctx context.Context, url, token string, payload object) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(url, "/")+"/api/report", bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("CMDB HTTP %d", response.StatusCode)
	}
	return nil
}

func hostIP(reportURL string) string {
	if u, err := url.Parse(reportURL); err == nil && u.Host != "" {
		addr := u.Host
		if !strings.Contains(addr, ":") {
			addr += ":80"
		}
		if conn, err := net.DialTimeout("udp", addr, time.Second); err == nil {
			defer conn.Close()
			if local, ok := conn.LocalAddr().(*net.UDPAddr); ok && local.IP != nil && !local.IP.IsLoopback() {
				return local.IP.String()
			}
		}
	}
	if addrs, err := net.InterfaceAddrs(); err == nil {
		for _, a := range addrs {
			if ipNet, ok := a.(*net.IPNet); ok && !ipNet.IP.IsLoopback() {
				if v4 := ipNet.IP.To4(); v4 != nil {
					return v4.String()
				}
			}
		}
	}
	return ""
}

func run(ctx context.Context, once, dry bool) error {
	url, token := os.Getenv("CMDB_URL"), os.Getenv("CMDB_TOKEN")
	if !dry && (url == "" || token == "") {
		return errors.New("请设置 CMDB_URL 和 CMDB_TOKEN")
	}
	directory, err := os.MkdirTemp("/tmp", "cmdb-go-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(directory)
	bin := env("CMDB_EXPORTER_DIR", "/opt/mysql-cmdb/bin")
	config := env("CMDB_MYSQL_CNF", "/etc/mysql-cmdb/mysql.cnf")
	node := newExporter(directory, filepath.Join(bin, "node_exporter"), "--collector.disable-defaults", "--collector.cpu",
		"--collector.meminfo", "--collector.filesystem", "--collector.diskstats", "--collector.netdev", "--collector.loadavg", "--log.level=warn")
	defer node.close()
	mysql := newExporter(directory, filepath.Join(bin, "mysqld_exporter"), "--config.my-cnf="+config, "--collect.info_schema.innodb_metrics", "--log.level=warn")
	defer mysql.close()
	host, err := os.Hostname()
	if err != nil {
		return err
	}
	machine, _ := os.ReadFile("/etc/machine-id")
	identity := env("CMDB_HOST_ID", strings.TrimSpace(string(machine))+":"+host)
	id := fmt.Sprintf("%x", sha256.Sum256([]byte(identity)))[:32]
	if !once && !dry {
		go slowWorker(ctx, url, token, id, config)
		go backupWorker(ctx, url, token, id, host)
		if listen := os.Getenv("CMDB_PROXY_LISTEN"); listen != "" {
			go func() {
				if err := serveProxy(ctx, listen); err != nil && ctx.Err() == nil {
					log.Printf("MySQL proxy unavailable: %v", err)
				}
			}()
		}
	}
	var previous *cpuTotals
	var configVersion [32]byte
	modules := map[string]bool{}
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		payload := object{"hostname": host, "ip": hostIP(url), "id": id, "exporter": "node_exporter", "agent_runtime": "go", "agent_version": version,
			"features": []string{"slow_log", "inspect_v2", "backup_v1"}, "addresses": interfaceIPs(), "nas_mounts": detectNASMounts(), "xtrabackup_version": detectXtrabackup(ctx)}
		if err := node.ensure(); err != nil {
			payload["host_error"] = "node_exporter 无法启动"
		} else if metrics, err := node.scrape(ctx, "/metrics"); err != nil {
			payload["host_error"] = "node_exporter 无法采集"
		} else {
			previous = hostMetrics(payload, metrics, previous)
		}
		content, err := os.ReadFile(config)
		if err == nil {
			sum := sha256.Sum256(content)
			if sum != configVersion {
				updated := map[string]bool{}
				for _, match := range sectionName.FindAllStringSubmatch(string(content), -1) {
					updated[strings.TrimSpace(match[1])] = true
				}
				if updated["client"] {
					mysql.close()
					modules, configVersion = updated, sum
				} else {
					err = errors.New("client section missing")
				}
			}
		}
		if err != nil {
			payload["mysql_config_error"] = "MySQL 监控账号配置无法读取，请检查 mysql.cnf。"
		} else if err := mysql.ensure(); err != nil {
			payload["mysql_config_error"] = "mysqld_exporter 无法启动。"
		}
		discovered, err := discover(ctx)
		instances := make([]object, len(discovered))
		if err != nil {
			payload["discovery_error"] = err.Error()
		} else {
			var workers sync.WaitGroup
			for offset := 0; offset < 4 && offset < len(discovered); offset++ {
				workers.Add(1)
				go func(offset int) {
					defer workers.Done()
					for i := offset; i < len(discovered); i += 4 {
						instances[i] = mysqlInstance(ctx, mysql, discovered[i], modules)
						identify(ctx, config, discovered[i], instances[i])
					}
				}(offset)
			}
			workers.Wait()
		}
		payload["instances"] = instances
		if dry {
			return json.NewEncoder(os.Stdout).Encode(payload)
		}
		if err := post(ctx, url, token, payload); err != nil {
			log.Printf("上报失败: %v", err)
			if once {
				return err
			}
		} else {
			log.Printf("%s: HTTP 200, %d MySQL instance(s), Go Agent", host, len(instances))
		}
		if once {
			return nil
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

func main() {
	showVersion := flag.Bool("version", false, "print version")
	health := flag.String("check", "", "test CMDB URL")
	once := flag.Bool("once", false, "run one report")
	dry := flag.Bool("dry-run", false, "print diagnostics without posting")
	flag.Parse()
	if *showVersion {
		fmt.Println("mysql-cmdb-agent", version)
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	var err error
	if *health != "" {
		err = check(ctx, *health)
	} else {
		err = run(ctx, *once, *dry)
	}
	if err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func keys[V any](values map[string]V) []string {
	result := make([]string, 0, len(values))
	for key := range values {
		result = append(result, key)
	}
	sort.Strings(result)
	return result
}
