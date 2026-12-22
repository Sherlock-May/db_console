# DB Console · 自建 MySQL 运维与 CMDB 平台

面向自建多台 MySQL（5.7 / 8.0）服务器的统一运维管理平台。平台端基于 Python 3.11 + SQLite + 原生前端运行于 Docker Compose，被管 Linux 主机通过 systemd 运行静态编译的 Go Agent（内置 `node_exporter` 1.13.1 与 `mysqld_exporter` 0.21.0，零 Python 依赖）。

- **Web 控制台**：仅监听本机 `127.0.0.1:8080`
- **Agent 上报口**：监听 `8081`（Bearer Token 校验）

---

## 核心功能模块

### 概览与资产
- **工作台**：顶部细圆环全局 KPI（在线主机、待处理告警、平均 CPU / 内存负载）+ 快捷入口条 + 实时业务模块卡片矩阵 + 最近告警与资源占用 Top 5。
- **实例管理**：实例 / 主机双视图，支持搜索、筛选、排序与批量维护业务信息；进入单实例可查看：
  - **基本信息**：主机规格（核数/内存）、Buffer Pool、连接数、数据目录、慢日志 `(ON)/(OFF)` 状态与路径、GTID 模式、字符集及主从复制拓扑；
  - **监控指标**：对标阿里云 RDS 的 31 项主机与 MySQL 指标（含死锁、Buffer Pool 刷盘页数），支持多图联动十字准星与自定义时间窗；
  - **慢日志**：阿里云风格「慢日志明细 / 慢日志统计」双页签，支持最近 **3 天**内自定义时间范围、大文件（GB 级）时间戳二分定位与向前 2 MiB 回溯真实 `use <db>;`（辅以唯一表名库名补全，多库同名不猜测）、默认过滤 `monitor` 监控账号噪声、进入自动检测配置、超长行容错，以及 **慢查询优化诊断弹窗**（`EXPLAIN FORMAT=JSON` 支持常见逗号连表及 `!=`/`LIKE`/`NOT LIKE`/`NOT IN`/`REGEXP` 等只读条件、前导通配符/否定条件/跨列 OR/低过滤率 `ORDER BY 主键 LIMIT` 识别、候选索引 DDL 一键复制与表上现有索引对照）；
  - **实时会话 & 锁等待分析**：活跃进程（可隐藏 Sleep）、InnoDB 事务、行锁阻塞链、MDL 元数据锁与最近死锁摘要；
  - **空间分析**：可见库容量、大表 Top 20（含高碎片率高亮）、表结构健康体检（无主键表 / 非 InnoDB 表）、未用二级索引 Top 30（按表索引总大小排序），四大区块支持折叠展开；
  - **参数巡检**：生产参数基线核对（含 `utf8mb4`、`innodb_file_per_table`、`transaction_isolation`、`wait_timeout`、`max_allowed_packet` 等），支持汇总统计与「只看需复核」筛选；
  - **SQL 终端**：极简命令行交互，每次进入需输入数据库账号密码，凭据仅驻留内存、闲置 30 分钟自动失效。

### 监控与运维
- **监控中心**：支持搜索下拉多选（适配百台规模）、一键「选当前 Top 5」及排行表直接加入/移出对比，最多 5 台实例同图叠加对比（CPU / 内存 / 活跃连接 / QPS / 磁盘吞吐）与全量实例负载排行。
- **告警中心**：内置 7 条规则（主机离线、采集失败、复制中断、复制延迟、连接数过高、磁盘过高、死锁新增），支持连续命中防抖、仅在触发/恢复时推送一次、30 天历史事件记录。
- **智能巡检**：汇总全部实例的参数基线、无主键表、非 InnoDB 表、未用索引、慢日志开关与复制异常，支持一键排队全量巡检。
- **备份管理**（三页签：**备份报表 / 备份计划 / 备份日志**）：
  - **三道 NAS 防呆校验**：执行前解析真实路径并校验 `/proc/mounts` 最深挂载点必须为非只读 NFS/CIFS 网络存储（`Statfs` 3 秒超时防卡死心跳）、剩余空间 ≥ 10 GiB、5 秒写探针可写，未挂 NAS 绝不落本机盘；
  - **逻辑备份与物理备份**：单机串行队列执行不丢任务，支持逻辑备份（`mysqldump` 流式 `.sql.gz`）与物理备份（Percona XtraBackup，5.7 配 2.4 / 8.0 配 8.0 且小版本 ≥ 实例版本，自动合并原 `my.cnf` 参数并流式 `--stream=xbstream --parallel=2` 直写 `.xbstream.gz`），本机 0 临时文件，写盘中断自动终止子进程防死锁，成功后按前缀自动清理超期旧备份；配置物理备份时自动检测目标机工具版本，未安装或不匹配支持从 `packages/` 目录动态扫描对应离线包并通过 SSH 一键远程安装；日志页按备份类型自动生成逻辑/物理恢复参考命令；
  - **本地调度 + 报表与告警**：策略持久化至目标机 `/etc/mysql-cmdb/backup.json`，平台重启不漏备；近 7 天备份报表按北京时间自然日全量聚合统计；备份失败自动推送钉钉群；日志页提供恢复参考命令一键复制。

### 平台管理
- **Agent 管理**：支持账号密码或 SSH 密钥在线安装 Agent，展示全部已接入主机版本并支持一键/批量升级。
- **系统设置**：配置钉钉群机器人 Webhook（支持加签 Secret 与测试发送）、静默时段、内置告警阈值及监控样本保留天数（1–30 天）。

---

## 目录结构

```text
.
├── server/                 # Python 3.11 后端
│   ├── server.py           # HTTP 入口（8080 UI / 8081 Agent 上报）
│   ├── assets.py           # 主机与实例台账、拓扑元数据
│   ├── alerts.py           # 告警规则评估、系统设置与钉钉推送
│   ├── inspect_hub.py      # 全量智能巡检汇总与排队调度
│   ├── backup.py           # 备份策略、7 天报表、日志与 Agent 同步
│   ├── slow.py             # 慢日志与诊断任务队列
│   ├── terminal.py         # 极简 SQL 终端会话（30 分钟内存失效）
│   └── deploy.py           # SSH 检查、Agent 安装与版本发布校验
├── web/                    # 原生 HTML / CSS / JS 前端（无构建步骤）
├── agent/                  # Go 1.23 Linux x86_64 Agent
│   ├── main.go             # 进程发现（兼容新旧 iproute2 ss）与上报主循环
│   ├── exporters.go        # node_exporter / mysqld_exporter 指标采集
│   ├── inspect.go          # 只读诊断、空间体检与 MySQL <= 8.0.21 复制回退
│   ├── slow*.go, explain.go# 慢日志二分定位解析、EXPLAIN 与索引优化引擎
│   ├── backup*.go          # NAS 挂载探测、三道防呆与 mysqldump 流式备份
│   ├── package.sh          # 生成带 VERSION 的新版 Agent 安装包
│   └── deploy/             # install-agent.sh、systemd unit 与配置模板
├── tests/                  # Python 单元测试
├── Dockerfile              # 基于 python:3.11-slim-bookworm
└── compose.yaml
```

---

## 快速启动

1. 首次启动在项目根目录创建 `.env`（`CMDB_TOKEN` 不少于 32 字符）：

```powershell
$cmdbToken = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
Set-Content -LiteralPath .env -Encoding ascii -Value "CMDB_TOKEN=$cmdbToken"
docker compose up -d --build --wait
```

2. 浏览器访问 `http://127.0.0.1:8080`。
3. 可选环境变量（`.env`）：`CMDB_UI_PORT`（默认 `8080`）、`CMDB_AGENT_PORT`（默认 `8081`）、`CMDB_REPORT_URL`、`CMDB_SSH_IDENTITY_FILE`、`CMDB_SSH_IDENTITY_TARGETS`。

---

## 首次登录与用户管理

在部署目录执行下方命令获取一次性初始化码。打开控制台，以固定账号 **dba** 输入初始化码，自设 12 至 128 位密码。成功后初始化码失效。升级已有数据卷也需首次设置，无默认密码。

```powershell
docker compose exec -T cmdb cat /data/dba-init-code
```

- 只有 dba 可以进入「用户管理」新建账号、重置密码、停用、启用或强制退出。系统设置、Agent 部署升级和主机移除也限 dba。
- 新建账号默认为只读，可查看资产、监控、告警、备份记录及已有诊断快照。运维账号另可编辑资产、执行巡检、采集慢日志、管理备份和连接 SQL 终端。数据库权限由 MySQL 账号决定。
- 右上角账号菜单可改密或退出。密码用 Argon2id 哈希后存入 SQLite。会话闲置 30 分钟或服务重启后失效，同一来源 1 分钟内登录失败 5 次后限流。
- 当前 Web 仅支持本机 HTTP，远程使用请走 SSH 隧道，勿直接对外开放。8081 仍使用独立 Agent 令牌，请限制上报来源。

## 接入服务器与账号授权

1. 打开左侧 **「Agent 管理」**，填写目标 Linux 服务器地址，选择「账号密码」或「密钥登录」，验证通过后点击安装；
2. 安装完成后在目标 MySQL 执行监控账号建号 SQL（Agent 已内置 `monitor / Mo@2026`，建好后 1 分钟内自动开始采集）：

```sql
CREATE USER IF NOT EXISTS 'monitor'@'localhost' IDENTIFIED BY 'Mo@2026';
CREATE USER IF NOT EXISTS 'monitor'@'127.0.0.1' IDENTIFIED BY 'Mo@2026';
GRANT PROCESS, REPLICATION CLIENT, SELECT ON *.* TO 'monitor'@'localhost';
GRANT PROCESS, REPLICATION CLIENT, SELECT ON *.* TO 'monitor'@'127.0.0.1';
FLUSH PRIVILEGES;
```

3. 如需开启 **备份管理**，在对应 MySQL 执行独立备份账号建号 SQL（方案 A，权限隔离）：

```sql
CREATE USER IF NOT EXISTS 'backup'@'localhost' IDENTIFIED BY 'Bk@2026';
CREATE USER IF NOT EXISTS 'backup'@'127.0.0.1' IDENTIFIED BY 'Bk@2026';
GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES, RELOAD, PROCESS, REPLICATION CLIENT ON *.* TO 'backup'@'localhost';
GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES, RELOAD, PROCESS, REPLICATION CLIENT ON *.* TO 'backup'@'127.0.0.1';
FLUSH PRIVILEGES;
```

---

## Agent 打包与升级

安装包 `mysql-cmdb-agent.tar.gz` 已被 `.gitignore` 忽略，不包含在 Git 仓库中。发布新版本 Agent 时：

1. 更新 `agent/main.go` 中的 `version` 常量；
2. 在 Linux x86_64 环境（或 `golang:1.23-bookworm` 容器）进入 `agent/` 执行：

```bash
sh package.sh /path/to/previous-mysql-cmdb-agent.tar.gz /path/to/mysql-cmdb-agent.tar.gz
```

3. 将生成的 `mysql-cmdb-agent.tar.gz` 放回仓库根目录，重启平台容器后，即可在 **「Agent 管理」** 中按版本勾选主机执行一键/批量升级（自动保留原有 `agent.env`、`mysql.cnf` 与 `backup.json`）。

---

## 开发与测试

```powershell
# Python 单元测试
docker run --rm -e PYTHONPATH=/work/server -v "${PWD}:/work" -w /work mysql-cmdb-cmdb:latest python -m unittest discover -s tests -v

# Go Agent 单元测试与静态检查
docker run --rm -v "${PWD}:/work" -w /work/agent golang:1.23-bookworm sh -ec "go vet ./... && go test ./..."

# 前端 JS 语法检查
docker run --rm -v "${PWD}:/work" -w /work node:20-alpine sh -ec "for f in web/*.js; do node --check \"\$f\"; done"
```
