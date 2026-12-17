# MySQL CMDB

Windows 上通过 Docker Compose 运行平台，Linux 主机通过 systemd 运行 Agent。页面只监听 Windows 本机的 8080 端口，Agent 上报使用 8081。上报接口使用令牌，监控账号配置仅保存在各 Linux 主机上。

## 启动平台

首次启动时创建项目根目录的 `.env`，设置 `CMDB_TOKEN` 为至少 32 字符的随机值。可用 PowerShell 生成文件（首次执行）。

```powershell
$cmdbToken = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
Set-Content -LiteralPath .env -Encoding ascii -Value "CMDB_TOKEN=$cmdbToken"
docker compose up -d --build --wait
```

打开 http://127.0.0.1:8080。SQLite 数据存放于 Compose 命名卷，采样默认保留 7 天。主机详情的监控看板默认显示最近 30 分钟，可切换预设时段或查询最近 7 天内最长 24 小时的自定义区间。图表时间使用浏览器时区，未采到的区间留空。可在 `.env` 设置 `CMDB_UI_PORT`、`CMDB_AGENT_PORT` 和 `CMDB_AGENT_BIND`。默认上报是 HTTP，适合受信任内网。跨网络上报请使用 VPN，或给上报口配置 HTTPS 反向代理并把 Agent 地址改成 HTTPS。

## 接入 Linux 主机

打开 CMDB 的「接入 Agent」。可以直接下载安装包、复制上报配置，也可以填写服务器地址、SSH 端口和账号，验证后在线安装。首次连接请在服务器控制台运行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 核对 ED25519 指纹；其他密钥类型请核对对应的公钥文件。安装账号需要 root 或免密码 sudo，并能使用 SFTP。远程安装会上传安装包，并用 Go Agent 测试上报地址，测试通过后再配置并启动服务。已有 MySQL 监控账号会保留。

平台通过 `CMDB_REPORT_URL` 设置页面预填的上报地址。运行环境如果为容器提供了 SSH agent 的 Unix Socket，并通过 `SSH_AUTH_SOCK` 指定其容器内路径，页面会尝试使用该 agent 签名。现有的 SSH 主机公钥记录可只读挂载到 `/run/cmdb-ssh/known_hosts`。未连接 SSH agent 或密钥认证未成功时，页面会提示输入 SSH 密码。

也可对指定服务器使用部署私钥。在本机 Compose 覆盖配置中设置 `CMDB_SSH_IDENTITY_FILE`（私钥只读挂载后的容器内路径）及 `CMDB_SSH_IDENTITY_TARGETS`（用逗号分隔的 `账号@地址:端口`）。仅当目标匹配且已通过主机指纹验证，平台才会尝试该私钥。推荐使用只用于部署的密钥。

手动安装步骤如下。

1. 在 Linux 上运行 `curl -fsS --max-time 5 http://10.44.81.164:8081/health`。返回 `{"ok": true}` 表示这台服务器可以访问上报端口。地址使用 Docker 所在电脑的实际内网 IP。若失败，检查服务器路由、VPN 和 Windows 防火墙入站规则。
2. 上传 `mysql-cmdb-agent.tar.gz`，运行 `tar -xzf mysql-cmdb-agent.tar.gz`。安装包包含静态编译的 Linux x86_64 Go Agent、官方 `node_exporter` 1.13.1 和 `mysqld_exporter` 0.21.0。服务器需要 `tar`、`gzip`、`iproute2`（`ss`）和 systemd，无需 Python。
3. 执行 `sudo sh install-agent.sh`，然后编辑 `/etc/mysql-cmdb/agent.env`，填写平台地址和与本机 `.env` 相同的令牌。
4. 给每个实例创建本机监控账号。只通过 Unix Socket 采集时，使用 `localhost` 账号。若实例仅监听 TCP，按 MySQL 实际匹配的来源地址授权。默认一台 Linux 主机上的实例使用同一组只读监控凭据。

```sql
CREATE USER 'cmdb_monitor'@'localhost' IDENTIFIED BY '替换为强密码';
GRANT REPLICATION CLIENT ON *.* TO 'cmdb_monitor'@'localhost';
```

5. 在 `/etc/mysql-cmdb/mysql.cnf` 填写账号和密码。文件权限为 600。执行 `sudo systemctl enable --now mysql-cmdb-agent`，再用 `sudo journalctl -u mysql-cmdb-agent -n 30 --no-pager` 确认返回 HTTP 200。更改配置后用 `sudo systemctl restart mysql-cmdb-agent` 重载。

Agent 每分钟发现本机 `mysqld` / `mariadbd` 的监听端点，并管理两个 exporter 子进程。exporter 用只允许 root 访问的 Unix Socket 对 Agent 提供指标。Agent 从 `node_exporter` 读取 CPU、内存、磁盘、负载、交换空间、网卡和块设备计数，并通过 `mysqld_exporter` 的多目标入口采集实例状态、InnoDB 与复制指标。平台按相邻采样计算 QPS、流量和其他速率。复制线程未运行或延迟值为空时，延迟显示未知。

### Agent 版本与升级

2.2.0 包含 NAS 备份功能。平台读取下载包内的 VERSION 作为目标版本，与各主机最近上报的版本比较。旧包缺少 VERSION 时不开放一键升级。版本号只代表软件版本，备份还要求 Agent 支持备份并挂载可用的 NAS。

在「Agent 管理」中先选一台测试主机验证，然后勾选其余待升级主机。使用平台 SSH 密钥以 root 连接 22 端口，保留原有 agent.env、MySQL 凭据和备份配置，重启 Agent。请避开备份和 SQL 代理会话。批量升级由当前页面逐台执行，保持标签页打开。平台只在同一主机重新上报目标版本后确认成功。等待超过 120 秒时请检查主机上报和 systemd 日志，超时不等于安装失败。

发布新版本时先修改 `agent/main.go` 的版本，在 Linux x86_64 环境进入 agent 目录，运行 `sh package.sh /path/to/previous.tar.gz /tmp/mysql-cmdb-agent.tar.gz`。脚本从可信旧包复用 exporter，根据新二进制的 `--version` 生成 VERSION。将验证后的新包放到仓库根目录并重新创建平台容器。安装包被 Git 忽略，需要单独分发。

新版直接抓取 exporter，不需要 MySQL 客户端。InnoDB 额外采集项可能需要 `PROCESS` 权限，基础指标和标准异步复制依各版本的权限提供。已有 Prometheus 或 exporter 可以继续独立运行。

`mysql.cnf` 的 `[client]` 是默认采集账号。如果某个实例使用不同的账号，可添加 `[client.3306]` 等端口配置并填入该实例的 `user` 和 `password`。Agent 会在下一轮采集自动读取变更。修改 `agent.env` 后仍需重启服务。

## DB Console 2.0 · Phase 1

- 资产中心按实例维护环境、业务线、系统、负责人、连接 IP、别名、标签及备注。勾选多行可批量更新非空字段。连接 IP 仅作台账记录，发现 IP 不保证能直连。
- 首次升级自动备份到数据卷内 /data/cmdb.sqlite.before-v2。原 hosts、samples、slow_jobs 保留。实例身份优先按主机和 server_uuid 匹配，缺 UUID 时按连续上报端点暂配。重复或冲突会提示核对。旧 Agent 无法识别同端口原地重装，请手工核对业务信息。
- 新平台兼容旧 Agent。旧版仅支持原有采集和慢日志能力。升级主机请使用新版安装包，执行 install-agent.sh 后重启 mysql-cmdb-agent。安装脚本保留已有 agent.env 和 mysql.cnf。升级前备份原安装目录与配置。无需重启 MySQL。
- Agent 每分钟在本机采集，同时使用监控账号查询 UUID、字符集、架构、数据目录和 Socket。实例页打开时只读取平台快照。刷新诊断、检测配置及开始分析才发送新任务。实时会话与锁页可主动选择每 15 秒刷新，离开时停止调度。每主机同时一个任务，平台同时最多四个。实时快照每类保留最近两次成功结果，任务及慢日志报告最多保留七天。
- 库表空间采用 information_schema 估算，结果受账号可见范围影响，DATA_FREE 可能属于共享表空间。每次最多展示 150 个库、20 张大表。角色是基于已接入复制关系的推断。参数巡检只作参考，不修改实例。
- 查看所有会话、事务及 InnoDB 死锁通常需要 PROCESS。锁与 Top SQL 需要相应 performance_schema 表的 SELECT 权限和已启用的采集项。5.7 使用 INNODB_LOCK_WAITS，8.0 使用 data_lock_waits。最近死锁仅保留时间、连接、事务和回滚序号。监控账号缺权限时可能只能看到自己的会话。
- Top SQL 从当前 Performance Schema 全局指纹统计分别按总耗时、频率取前 150 合并。区间以最近两次快照共有指纹计算，不累计已淘汰或计数回退的项。重置、驱逐、关闭采集都会影响覆盖率。此功能不要求开启慢日志。

## 慢日志与智能诊断

- FILE 自动识别 slow_query_log_file，读取当前文件与 .1 至 .10（含 .gz）。拒绝软链及敏感目录。文件不可用且 TABLE 输出已启用时回退到 mysql.slow_log，需要该表 SELECT 权限。不会修改日志设置。
- 单次受 64 MiB、10,000 条、单条 64 KiB 限制。TABLE 在查询时按时间过滤并设置超时，超限或缺失会给出说明。任务最长 65 秒，传输预算约 4.9 MB，过大请缩短时间段。排行展示总耗时前 150 组及其他维度靠前的指纹。
- 合格的高耗时 SELECT、UPDATE、DELETE 最多 20 组，以最慢样本参数和当前表统计信息取得 EXPLAIN FORMAT=JSON。需要目标表 SELECT 权限。仅允许验证过的基础表与有限表达式，最多六个表引用。写操作只构造等效筛选的 SELECT 近似访问计划，不能反映实际持锁与写入成本。DDL、事务、CALL、CTE 等保留可安全脱敏的统计，不直接执行。解析失败时不会回放原文。
- 只保留计划白名单字段，不上传原始条件、密码、死锁原文或样本绑定参数。索引建议仅供复制验证。同期监控基于样本附近的连续同实例采样，无法凭此确认因果关系。
- 仍为本机单用户管理入口。不要把 Web 端口直接开放给其他人，Agent 跨网使用受信 VPN 或 HTTPS。终端权限仅覆盖 SQL 终端及审计，资产、SSH 接入等功能仍依赖本机访问控制。

## 验证与回退

- 进入 agentgo 执行 go test ./...。Linux 专用文件测试需要在 Linux 跑。Python 3.11 执行 python -m unittest discover -s tests -v。CMDB_ISOLATED_HTTP=1 只用于隔离环境，会在 8080/8081 启动临时服务。CMDB_PHASE1_FIXTURE 和 CMDB_TEST_MYSQL_DSN 只允许指向一次性测试库，前者会在测试表上创建短时行锁。
- 构建使用 CGO_ENABLED=0 GOOS=linux GOARCH=amd64，产物替换安装包 bin/mysql-cmdb-agent，保留两套 exporter 和许可证。执行 docker compose up -d --build --wait 并检查 /health。
- 回退时保留现有卷，先停止新平台，再切回旧版应用与安装包。旧版不依赖新增表。需要恢复迁移前备份时先另存当前数据库及 WAL，备份不含升级后新增采样，禁止在运行中覆盖数据库。

## DB Console 2.1 · SQL 终端

1. 在本机实例页点「登录数据库」，首次由可信操作员创建终端管理员，密码至少 10 位。终端用户独立于 MySQL 用户，管理员可创建只读用户或 DBA，逐实例授权。页面刷新需重新登录。离开终端会断开连接，闲置约 15 分钟失效。
2. 在「连接目标与实例授权」核对内网 IP、端口或 Socket 并绑定。重绑将断开该实例终端会话并删除已存凭据。主机 180 秒没有新上报时会暂停新操作。上报有 UUID 时，连接后会校验数据库身份。
3. 使用独立且最小授权的数据库账号，测试连接后再连接。默认只在本次连接使用。可在 .env 配置 CMDB_MASTER_KEY（32 字节随机值的标准 Base64 编码），重建平台后可按账号和实例用 AES-256-GCM 保存密码。请与数据卷分开安全备份主密钥，丢失或修改后须重新填写。没有有效主密钥时只允许临时凭据。
4. 通过下拉框或 USE 切库。展开库并点表查看字段、索引、建表语句。Ctrl+Enter 执行选区或全文，每次一条 SQL。查询标签共享同一连接和当前库。结果每页 50 行，最多返回 1000 行、约 4 MiB，超限可能断开连接。CSV 仅导出已返回的数据，疑似公式的值会加单引号。
5. 默认只读。切换可写后，每条变更都需要在 60 秒内确认。无 WHERE 的 UPDATE、DELETE 和支持的表或索引 DDL 还需输入目标地址。自动提交，不支持显式事务、多语句、注释、账号管理、存储过程及部分函数或复杂语法。请先在测试库验证。30 秒超时或取消会关闭客户端连接，服务器仍可能完成变更，重试前请核实实际结果。
6. 本连接可回填最近 30 条成功 SQL，断开即清除。执行审计保存在 SQLite 的 sql_audit，记录时间、目标、用户、库、语句类型、SHA256、状态、耗时和行数，不记录 SQL 正文。管理员可看本实例全部用户，普通用户只看自己，页面显示最近 200 条。

### 连接路径

- 默认由平台容器直接连接数据库内网 TCP 地址，不依赖新版 Agent。未配置 CA 时直连不启用 TLS，仅限可信网络。将数据库 CA 放到 proxy-certs/mysql-ca.crt，在 .env 设置 CMDB_MYSQL_CA=/run/cmdb-proxy/mysql-ca.crt 后重建，服务器证书需覆盖目标 IP。
- 仅本机监听时可部署 2.1.0 Agent。代理默认关闭，需要平台能访问主机指定内网 IP 的 TCP 9443。使用专用 CA 签发两端证书，平台 proxy-certs 目录放 ca.crt、client.crt、client.key，客户端证书须包含 DNS SAN cmdb-platform 和客户端认证用途。主机 /etc/mysql-cmdb/proxy 放 ca.crt、server.crt、server.key，服务端证书须包含目标 IP SAN 和服务端认证用途。限制私钥权限，CA 私钥不放两端。
- 在 /etc/mysql-cmdb/agent.env 配置 CMDB_PROXY_LISTEN=主机内网IP:9443，重启 Agent，防火墙仅允许平台来源。绑定时选 Agent 双向 TLS。代理校验证书后仅转发本机发现的 MySQL 端点，优先使用 Socket。MySQL 需允许对应的本机来源登录。该模式不通过上报队列传输凭据。

### 开发与验证

编辑器已离线打包，正常部署无需 Node.js。重建时运行 npm ci 和 npm run build:editor。第三方许可见 editor-licenses.txt。终端集成测试需要专用一次性 MySQL 实例，CMDB_TERMINAL_FIXTURE 设置为测试库内网 IP，按 tests/test_terminal.py 准备 lab 库及临时账号，禁止指向业务库。
