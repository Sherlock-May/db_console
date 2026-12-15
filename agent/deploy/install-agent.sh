#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ "$(id -u)" -ne 0 ]; then
    echo '请用 sudo 运行此脚本。' >&2
    exit 1
fi
for command in ss systemctl; do
    command -v "$command" >/dev/null || { echo "缺少命令: $command" >&2; exit 1; }
done
case "$(uname -m)" in
    x86_64) ;;
    *) echo '此安装包只包含 Linux x86_64 exporter。' >&2; exit 1 ;;
esac
for binary in mysql-cmdb-agent node_exporter mysqld_exporter; do
    test -f "bin/$binary" || { echo "安装包缺少 bin/$binary" >&2; exit 1; }
done
umask 077
install -d -m 0750 /opt/mysql-cmdb /etc/mysql-cmdb
install -d -m 0750 /opt/mysql-cmdb/bin
install -m 0750 bin/mysql-cmdb-agent bin/node_exporter bin/mysqld_exporter /opt/mysql-cmdb/bin/
if [ ! -e /etc/mysql-cmdb/agent.env ]; then
    install -m 0600 agent.env.example /etc/mysql-cmdb/agent.env
fi
if [ ! -e /etc/mysql-cmdb/mysql.cnf ]; then
    install -m 0600 mysql.cnf.example /etc/mysql-cmdb/mysql.cnf
fi
install -m 0644 mysql-cmdb-agent.service /etc/systemd/system/mysql-cmdb-agent.service
systemctl daemon-reload
echo '安装完成。请填写 /etc/mysql-cmdb/agent.env 并运行 systemctl enable --now mysql-cmdb-agent，然后在 MySQL 中创建 monitor 监控账户。'
