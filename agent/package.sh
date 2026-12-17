#!/bin/sh
# Run on Linux amd64 from agent/. Reuse only exporter binaries and notices from the trusted previous bundle.
set -eu
base=${1:?previous mysql-cmdb-agent.tar.gz required}
output=${2:?output archive required}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pkg="$tmp/package"
mkdir -p "$pkg/bin"
tar -xzf "$base" -C "$pkg" --wildcards './bin/node_exporter*' './bin/mysqld_exporter*'
cp deploy/* "$pkg/"
cp ../README.md "$pkg/"
sed -i 's/\r$//' "$pkg/"*.sh "$pkg/"*.example "$pkg/"*.service
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$pkg/bin/mysql-cmdb-agent" .
"$pkg/bin/mysql-cmdb-agent" --version | sed 's/^mysql-cmdb-agent //' > "$pkg/VERSION"
grep -Ex '[0-9]+\.[0-9]+\.[0-9]+' "$pkg/VERSION"
tar -czf "$output" -C "$pkg" VERSION ./bin ./install-agent.sh ./agent.env.example ./mysql.cnf.example ./mysql-cmdb-agent.service ./README.md
