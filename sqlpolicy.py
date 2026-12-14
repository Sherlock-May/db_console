"""Single-statement policy. MySQL also enforces session read-only and disables multi-statements."""
import hashlib
import logging
import re

import sqlglot
from sqlglot import exp

logging.getLogger("sqlglot").disabled = True


class Denied(ValueError):
    pass


def fingerprint(sql):
    return hashlib.sha256(sql.encode()).hexdigest()


def classify(sql):
    if not sql or len(sql.encode()) > 65536 or "\0" in sql:
        raise Denied("请输入不超过 64 KiB 的单条 SQL")
    if re.search(r"/\*|--\s|#|@@|:=|\b(?:outfile|dumpfile|load_file|sleep|benchmark|get_lock|release_lock|master_pos_wait|wait_for_executed_gtid_set)\b", sql, re.I):
        raise Denied("暂不支持注释、变量赋值、文件或有副作用的函数")
    text = sql.strip().removesuffix(";").strip()
    if ";" in text:
        raise Denied("请只选择一条 SQL 执行")
    if re.fullmatch(r"(?is)USE\s+(?:[\w$]+|`(?:[^`]|\x60\x60)+`)", text):
        name = text.split(None, 1)[1]
        return "USE", "read", name[1:-1].replace("``", "`") if name.startswith("`") else name
    explain = re.match(r"(?is)^EXPLAIN\s+(?:FORMAT\s*=\s*JSON\s+)?(?=SELECT\b)", text)
    if explain:
        text = text[explain.end():]
    replace = re.match(r"(?i)^REPLACE\s+INTO\s+", text)
    if replace:
        text = "INSERT INTO " + text[replace.end():]
    try:
        tree, = sqlglot.parse(text, read="mysql")
    except Exception:
        raise Denied("SQL 解析失败，未执行") from None
    if tree is None or tree.find(exp.Command, exp.Into, exp.Lock):
        raise Denied("不支持该语句、导出文件或锁定读")
    kind = tree.key.upper()
    if isinstance(tree, (exp.Select, exp.Union, exp.Show, exp.Describe)):
        if any(f.name.upper() != "VERSION" or f.expressions or isinstance(f.parent, exp.Dot) for f in tree.find_all(exp.Anonymous)):
            raise Denied("只读语句包含未允许的函数")
        if tree.find(exp.DML, exp.DDL, exp.UserDefinedFunction) or re.search(r"(?i)\bANALYZE\b", text):
            raise Denied("只读语句包含未允许的函数或操作")
        if isinstance(tree, exp.Describe) and not re.fullmatch(r"(?i)DESC(?:RIBE)?\s+[`\w$.]+", text):
            raise Denied("仅允许描述单张表")
        return "EXPLAIN" if explain else kind, "read", ""
    if explain or not re.match(r"(?i)^(INSERT|REPLACE|UPDATE|DELETE|CREATE|DROP|ALTER|TRUNCATE)\s", text):
        raise Denied("不支持账号、权限、事务控制、存储过程或全局配置语句")
    if isinstance(tree, (exp.Update, exp.Delete)):
        return kind, "write" if tree.args.get("where") else "high", ""
    if isinstance(tree, exp.Insert):
        return "REPLACE" if replace else "INSERT", "write", ""
    if isinstance(tree, (exp.Create, exp.Drop, exp.Alter, exp.TruncateTable)) and re.match(
            r"(?i)^(?:CREATE\s+(?:TABLE|(?:UNIQUE\s+)?INDEX)|DROP\s+(?:TABLE|INDEX)|ALTER\s+TABLE|TRUNCATE\s+TABLE)\s", text):
        return kind, "high", ""
    raise Denied("当前仅允许常规查询、表数据变更及受控表和索引 DDL")
