import base64
import hashlib
import ipaddress
import os
import re
import shlex
import socket
import tarfile
from pathlib import Path
from threading import BoundedSemaphore
from urllib.parse import urlsplit

import paramiko


BUNDLE = Path(__file__).resolve().parent.parent / "mysql-cmdb-agent.tar.gz"
KNOWN = Path("/run/cmdb-ssh/known_hosts")
REPORT_URL = os.environ.get("CMDB_REPORT_URL", "")
IDENTITY_FILE = os.environ.get("CMDB_SSH_IDENTITY_FILE", "")
IDENTITY_TARGETS = set(os.environ.get("CMDB_SSH_IDENTITY_TARGETS", "").split(","))
SLOT = BoundedSemaphore(1)


class DeployError(Exception):
    pass


def bundle_version():
    try:
        with tarfile.open(BUNDLE, "r:gz") as archive:
            entry = archive.next()
            if entry and entry.name == "VERSION" and entry.isfile() and entry.size <= 32:
                value = archive.extractfile(entry).read().decode("ascii").strip()
                if re.fullmatch(r"\d+\.\d+\.\d+", value):
                    return value
    except (OSError, EOFError, UnicodeError, tarfile.TarError):
        pass
    return None


def check_upgrade(current, target):
    if not target or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", str(current)):
        raise DeployError("无法确认 Agent 版本，请检查安装包和主机上报。")
    if tuple(map(int, current.split("."))) >= tuple(map(int, target.split("."))):
        raise DeployError("主机版本已达到或超过安装包版本。")


def address(value):
    try:
        return str(ipaddress.ip_address(value))
    except (TypeError, ValueError):
        if isinstance(value, str) and len(value) <= 253 and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", value):
            return value.lower()
        raise DeployError("请输入有效的服务器 IP 或主机名。")


def report_url(value):
    if not isinstance(value, str) or len(value) > 240 or re.search(r"[\s\x00-\x1f]", value):
        raise DeployError("请输入有效的 Agent 上报地址。")
    url = urlsplit(value)
    if (url.scheme not in ("http", "https") or not url.hostname or url.username is not None
            or url.path not in ("", "/") or url.query or url.fragment):
        raise DeployError("上报地址需为 HTTP 或 HTTPS 地址，例如 http://10.44.81.164:8081。")
    address(url.hostname)
    if url.port is not None and not 1 <= url.port <= 65535:
        raise DeployError("上报端口不正确。")
    return value.rstrip("/")


def config(url, token):
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,}", token):
        raise DeployError("平台上报令牌格式不适用，请使用字母、数字、下划线或短横线。")
    return "CMDB_URL={}\nCMDB_TOKEN={}\n".format(report_url(url), token)


def fingerprint(key):
    return "SHA256:" + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")


def run(ssh, command, input_text="", timeout=25):
    with ssh.open_session(timeout=8) as channel:
        channel.settimeout(timeout)
        channel.exec_command(command)
        if input_text:
            channel.sendall(input_text.encode())
        channel.shutdown_write()
        # Remote commands emit only short status markers.
        data = channel.makefile("rb").read(8192).decode("utf-8", errors="replace").strip()
        return channel.recv_exit_status(), data


def public_key():
    if IDENTITY_FILE and Path(IDENTITY_FILE).is_file():
        try:
            key = paramiko.PKey.from_path(Path(IDENTITY_FILE))
            return "{} {}".format(key.get_name(), key.get_base64())
        except (OSError, ValueError, TypeError, paramiko.SSHException):
            pass
    if os.environ.get("SSH_AUTH_SOCK"):
        agent = None
        try:
            agent = paramiko.Agent()
            keys = agent.get_keys()
            if keys:
                return "{} {}".format(keys[0].get_name(), keys[0].get_base64())
        except (OSError, paramiko.SSHException):
            pass
        finally:
            if agent is not None:
                agent.close()
    return ""


def authenticate(ssh, user, password, host, port, mode="auto"):
    if mode in ("auto", "key"):
        if os.environ.get("SSH_AUTH_SOCK"):
            agent = None
            try:
                agent = paramiko.Agent()
                for key in agent.get_keys():
                    try:
                        ssh.auth_publickey(user, key)
                        if ssh.is_authenticated():
                            break
                    except paramiko.AuthenticationException:
                        continue
            except (OSError, paramiko.SSHException):
                pass
            finally:
                if agent is not None:
                    agent.close()
        if ssh.is_authenticated():
            return "key"
        if IDENTITY_FILE and ("*" in IDENTITY_TARGETS or "{}@{}:{}".format(user, host, port) in IDENTITY_TARGETS):
            try:
                ssh.auth_publickey(user, paramiko.PKey.from_path(Path(IDENTITY_FILE)))
            except (OSError, ValueError, TypeError, paramiko.SSHException):
                pass
            if ssh.is_authenticated():
                return "key"
        if mode == "key":
            return None
    if password:
        try:
            ssh.auth_password(user, password, fallback=True)
        except paramiko.AuthenticationException as error:
            if "timeout" in str(error).lower():
                raise DeployError("SSH 认证超时，请检查目标机 sshd 响应或 DNS 反向解析（UseDNS）。") from None
            return None
        if ssh.is_authenticated():
            return "password"
    return None


def provision(ssh, privilege, contents, url, target_version=None):
    if not BUNDLE.is_file():
        raise DeployError("安装包不可用，请先恢复 CMDB 的 Agent 安装包。")
    code, stage = run(ssh, "mktemp -d /tmp/mysql-cmdb-web.XXXXXXXX")
    if code or not re.fullmatch(r"/tmp/mysql-cmdb-web\.[A-Za-z0-9]+", stage):
        raise DeployError("无法在服务器上创建临时安装目录。")
    target = shlex.quote(stage)
    try:
        with paramiko.SFTPClient.from_transport(ssh) as sftp:
            sftp.get_channel().settimeout(30)
            sftp.put(str(BUNDLE), stage + "/agent.tar.gz")
        if run(ssh, "umask 077; cd " + target + " && tar -xzf agent.tar.gz && chmod 700 bin/mysql-cmdb-agent")[0]:
            raise DeployError("服务器无法解压 Agent 安装包。")
        # The binary verifies both Linux compatibility and CMDB access before installation.
        binary = target + "/bin/mysql-cmdb-agent"
        code, version = run(ssh, binary + " --version")
        if code:
            raise DeployError("目标系统无法运行 Linux x86_64 Agent，请核对系统架构和内核。")
        if target_version and version != "mysql-cmdb-agent " + target_version:
            raise DeployError("安装包与目标版本不一致，已中止升级。")
        if contents and run(ssh, binary + " --check " + shlex.quote(url) + " >/dev/null 2>&1")[0]:
            raise DeployError("服务器无法访问上报地址。请检查路由、防火墙或填写可达的 CMDB 地址。")
        install = """
set -eu
umask 077
cd "$1"
if test "$2" = upgrade; then
  test -s /etc/mysql-cmdb/agent.env
fi
sh install-agent.sh >/dev/null 2>&1
if test "$2" = install; then
env_file=$(mktemp /etc/mysql-cmdb/.agent-env.XXXXXXXX)
trap 'rm -f "$env_file"' EXIT
cat > "$env_file"
if test -f /etc/mysql-cmdb/agent.env; then
  sed -n '/^CMDB_HOST_ID=/p; /^CMDB_MYSQL_CNF=/p; /^CMDB_SLOW_LOG_DIRS=/p; /^CMDB_PROXY_LISTEN=/p; /^CMDB_PROXY_DIR=/p; /^CMDB_BACKUP_/p' /etc/mysql-cmdb/agent.env >> "$env_file"
fi
mv -f "$env_file" /etc/mysql-cmdb/agent.env
fi
systemctl enable mysql-cmdb-agent >/dev/null 2>&1
systemctl restart mysql-cmdb-agent
systemctl is-active --quiet mysql-cmdb-agent
"""
        mode = " install" if contents else " upgrade"
        code, _ = run(ssh, privilege + "sh -c " + shlex.quote(install) + " cmdb " + target + mode, contents, timeout=50)
        if code:
            raise DeployError("安装或启动失败，请在服务器查看 mysql-cmdb-agent 的 systemd 日志。")
    finally:
        run(ssh, "rm -rf -- " + target)


def ssh_action(data, token, upgrade=None):
    action = data.get("action")
    if action not in ("check", "install"):
        raise DeployError("无效操作。")
    host = address(data.get("host"))
    port = data.get("port", 22)
    user = data.get("user", "")
    password = data.get("password", "")
    if type(port) is not int or not 1 <= port <= 65535:
        raise DeployError("SSH 端口必须在 1 到 65535 之间。")
    if not isinstance(user, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.@-]{0,63}", user):
        raise DeployError("请输入有效的 SSH 用户名。")
    if not isinstance(password, str) or len(password) > 512:
        raise DeployError("SSH 密码格式不正确。")
    mode = data.get("auth_mode", "auto")
    if mode not in ("auto", "password", "key"):
        raise DeployError("无效的认证方式。")
    if mode == "password" and not password:
        raise DeployError("请输入 SSH 密码。")
    url = "" if upgrade else report_url(data.get("report_url", REPORT_URL))
    if not SLOT.acquire(blocking=False):
        raise DeployError("正在处理另一条 SSH 请求，请稍后重试。")
    try:
        with socket.create_connection((host, port), timeout=8) as connection, paramiko.Transport(connection) as ssh:
            ssh.banner_timeout = 10
            ssh.auth_timeout = 25
            ssh.start_client(timeout=8)
            key = ssh.get_remote_server_key()
            known = paramiko.HostKeys(str(KNOWN)) if KNOWN.is_file() else paramiko.HostKeys()
            name = host if port == 22 else "[{}]:{}".format(host, port)
            entries = known.lookup(name)
            if entries and not known.check(name, key):
                raise DeployError("服务器密钥与本机 SSH 记录不符，请先核对服务器身份。")
            method = authenticate(ssh, user, password, host, port, mode)
            if not method:
                if mode == "key":
                    pub = public_key()
                    return {"state": "need_pubkey", "pubkey": pub,
                            "message": "密钥登录未通过。请先将下方公钥添加到目标服务器 ~/.ssh/authorized_keys 后再验证。" if pub
                            else "平台未配置部署私钥，请改用账号密码连接。"}
                return {"state": "password", "message": "SSH 账号或密码未通过认证。"}
            code, uid = run(ssh, "id -u")
            if code:
                raise DeployError("已登录，但无法识别服务器账号权限。")
            privilege = "" if uid == "0" else "sudo -n "
            if privilege and run(ssh, "sudo -n true")[0]:
                raise DeployError("已登录。安装需要 root 或允许免密码 sudo 的 SSH 账号。")
            code, system = run(ssh, "uname -sm")
            if code or system != "Linux x86_64":
                raise DeployError("目前安装包仅支持 Linux x86_64。")
            _, missing = run(ssh, "for cmd in tar gzip ss systemctl; do command -v \"$cmd\" >/dev/null 2>&1 || echo \"$cmd\"; done")
            if missing:
                raise DeployError("服务器缺少命令：" + "、".join(missing.splitlines()) + "。")
            _, hostname = run(ssh, "hostname")
            if action == "install":
                if upgrade and hostname != upgrade["hostname"]:
                    raise DeployError("SSH 主机名与选中的主机不一致，已中止升级。")
                provision(ssh, privilege, "" if upgrade else config(url, token), url,
                          upgrade["version"] if upgrade else bundle_version())
            return {"state": "installed" if action == "install" else "ready",
                    "hostname": hostname, "method": method}
    except (OSError, EOFError, paramiko.SSHException):
        raise DeployError("无法完成 SSH 操作，请检查服务器地址、端口、网络和 SSH/SFTP 服务。") from None
    finally:
        SLOT.release()


def install_xtrabackup(data, pkg_path, series, expected_hostname=None):
    pkg = Path(pkg_path)
    if not pkg.is_file():
        raise DeployError("平台离线安装包不存在，请检查 packages/ 目录。")
    host = address(data.get("host"))
    port = data.get("port", 22)
    user = data.get("user", "root") or "root"
    password = data.get("password", "") or ""
    if type(port) is not int or not 1 <= port <= 65535:
        raise DeployError("SSH 端口必须在 1 到 65535 之间。")
    if not isinstance(user, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.@-]{0,63}", user):
        raise DeployError("请输入有效的 SSH 用户名。")
    if not isinstance(password, str) or len(password) > 512:
        raise DeployError("SSH 密码格式不正确。")
    mode = "password" if password else "auto"
    if not SLOT.acquire(blocking=False):
        raise DeployError("正在处理另一条 SSH 请求，请稍后重试。")
    try:
        with socket.create_connection((host, port), timeout=8) as connection, paramiko.Transport(connection) as ssh:
            ssh.banner_timeout = 10
            ssh.auth_timeout = 25
            ssh.start_client(timeout=8)
            key = ssh.get_remote_server_key()
            known = paramiko.HostKeys(str(KNOWN)) if KNOWN.is_file() else paramiko.HostKeys()
            name = host if port == 22 else "[{}]:{}".format(host, port)
            entries = known.lookup(name)
            if entries and not known.check(name, key):
                raise DeployError("服务器密钥与本机 SSH 记录不符，请先核对服务器身份。")
            method = authenticate(ssh, user, password, host, port, mode)
            if not method:
                return {"state": "need_password", "message": "SSH 密钥免密未通过，请输入目标机 SSH 密码以继续安装。"}
            code, uid = run(ssh, "id -u")
            if code:
                raise DeployError("已登录，但无法识别服务器账号权限。")
            privilege = "" if uid == "0" else "sudo -n "
            if privilege and run(ssh, "sudo -n true")[0]:
                raise DeployError("安装需要 root 或允许免密码 sudo 的 SSH 账号。")
            code, system = run(ssh, "uname -sm")
            if code or system != "Linux x86_64":
                raise DeployError("离线包仅支持 Linux x86_64 服务器。")
            _, hostname = run(ssh, "hostname")
            if expected_hostname and hostname and hostname != expected_hostname:
                raise DeployError(f"SSH 主机名（{hostname}）与目标实例主机（{expected_hostname}）不一致，已中止安装。")
            code, stage = run(ssh, "mktemp -d /tmp/cmdb-xb.XXXXXXXX")
            if code or not re.fullmatch(r"/tmp/cmdb-xb\.[A-Za-z0-9]+", stage):
                raise DeployError("无法在目标机创建临时安装目录。")
            q_stage = shlex.quote(stage)
            install_dir = f"/usr/local/percona-xtrabackup-{series}"
            try:
                with paramiko.SFTPClient.from_transport(ssh) as sftp:
                    sftp.get_channel().settimeout(90)
                    sftp.put(str(pkg), stage + "/xb.tar.gz")
                script = """
set -eu
STAGE="$1"
DEST="$2"
mkdir -p "$STAGE/unpack"
tar -xzf "$STAGE/xb.tar.gz" -C "$STAGE/unpack"
TOP=$(find "$STAGE/unpack" -mindepth 1 -maxdepth 1 -type d | head -n 1)
test -n "$TOP"
test -x "$TOP/bin/xtrabackup"
rm -rf "$DEST.new"
mv "$TOP" "$DEST.new"
rm -rf "$DEST"
mv "$DEST.new" "$DEST"
ln -sf "$DEST/bin/xtrabackup" /usr/bin/xtrabackup
if test -x "$DEST/bin/xbstream"; then
  ln -sf "$DEST/bin/xbstream" /usr/bin/xbstream
fi
/usr/bin/xtrabackup --version 2>&1 | grep -i version | head -n 1
"""
                code, out = run(
                    ssh,
                    privilege + "sh -c " + shlex.quote(script) + " cmdb " + q_stage + " " + shlex.quote(install_dir),
                    timeout=90,
                )
                if code:
                    detail = out.strip() or "解压或运行校验失败（可能是目标机 glibc 版本不兼容）"
                    raise DeployError("远程安装物理备份工具失败：" + detail[:240])
                m = re.search(r"(?i)version\s+(\d+\.\d+(?:\.\d+)?)", out)
                installed_ver = m.group(1) if m else ""
                return {"state": "installed", "version": installed_ver, "output": out.strip(), "method": method}
            finally:
                run(ssh, "rm -rf -- " + q_stage)
    except (OSError, EOFError, paramiko.SSHException):
        raise DeployError("无法完成 SSH 安装，请检查目标机网络、端口和 SSH/SFTP 服务。") from None
    finally:
        SLOT.release()
