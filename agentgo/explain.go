package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	p "github.com/xwb1989/sqlparser"
)

type source struct {
	ref              tableRef
	alias            string
	shape            planShape
	columns, numeric []string
	meta             object
}
type compiled struct {
	query       string
	params      []any
	sources     []*source
	write, star bool
	offset      int64
}

func asSelect(stmt p.Statement) (*p.Select, bool) {
	switch s := stmt.(type) {
	case *p.Select:
		return s, false
	case *p.Update:
		if s.Where != nil && len(s.Comments) == 0 {
			return &p.Select{SelectExprs: p.SelectExprs{&p.StarExpr{}}, From: s.TableExprs, Where: s.Where, OrderBy: s.OrderBy, Limit: s.Limit}, true
		}
	case *p.Delete:
		if s.Where != nil && len(s.Comments) == 0 && len(s.Partitions) == 0 {
			return &p.Select{SelectExprs: p.SelectExprs{&p.StarExpr{}}, From: s.TableExprs, Where: s.Where, OrderBy: s.OrderBy, Limit: s.Limit}, true
		}
	}
	return nil, false
}

// Rebuild a restricted SELECT. No original SQL, assignment or arbitrary function enters the plan.
func buildPlan(stmt p.Statement, schema string) (compiled, bool) {
	s, write := asSelect(stmt)
	c := compiled{write: write}
	if s == nil || len(s.From) != 1 || s.Lock != "" || s.Distinct != "" || s.Hints != "" || s.Cache != "" || s.Having != nil || len(s.Comments) > 0 {
		return c, false
	}
	aliases := map[string]*source{}
	var collect func(p.TableExpr) bool
	collect = func(expr p.TableExpr) bool {
		switch n := expr.(type) {
		case *p.JoinTableExpr:
			return collect(n.LeftExpr) && collect(n.RightExpr)
		case *p.AliasedTableExpr:
			t, ok := n.Expr.(p.TableName)
			if !ok || n.Hints != nil || len(n.Partitions) > 0 {
				return false
			}
			ref := tableRef{first(t.Qualifier.String(), schema), t.Name.String()}
			alias := first(n.As.String(), ref.Table)
			if ref.Schema == "" || systemSchema(ref.Schema) || aliases[alias] != nil || len(c.sources) >= 6 {
				return false
			}
			src := &source{ref: ref, alias: alias}
			aliases[alias] = src
			c.sources = append(c.sources, src)
			return true
		}
		return false
	}
	if !collect(s.From[0]) {
		return c, false
	}
	valid := true
	unique := func(list *[]string, v string) {
		if !contains(*list, v) {
			*list = append(*list, v)
		}
	}
	col := func(expr p.Expr) (string, *source, string) {
		n, ok := expr.(*p.ColName)
		if !ok || !n.Qualifier.Qualifier.IsEmpty() {
			valid = false
			return "", &source{}, ""
		}
		a := n.Qualifier.Name.String()
		if a == "" && len(c.sources) == 1 {
			a = c.sources[0].alias
		}
		src := aliases[a]
		if src == nil {
			valid = false
			return "", &source{}, ""
		}
		name := n.Name.String()
		return ident(a) + "." + ident(name), src, name
	}
	param := func(expr p.Expr) string {
		v, ok := literal(expr)
		if !ok {
			valid = false
			return ""
		}
		c.params = append(c.params, v)
		return "?"
	}
	var predicate func(p.Expr) string
	predicate = func(expr p.Expr) string {
		switch n := expr.(type) {
		case *p.AndExpr:
			left := predicate(n.Left)
			return left + " AND " + predicate(n.Right)
		case *p.ParenExpr:
			return "(" + predicate(n.Expr) + ")"
		case *p.IsExpr:
			field, src, name := col(n.Expr)
			if n.Operator == p.IsNullStr {
				unique(&src.shape.equal, name)
				return field + " IS NULL"
			}
			if n.Operator == p.IsNotNullStr {
				return field + " IS NOT NULL"
			}
		case *p.RangeCond:
			if n.Operator == p.BetweenStr {
				field, src, name := col(n.Left)
				src.shape.rangeCol = name
				lo := param(n.From)
				return field + " BETWEEN " + lo + " AND " + param(n.To)
			}
		case *p.ComparisonExpr:
			if n.Escape != nil {
				break
			}
			field, src, name := col(n.Left)
			switch n.Operator {
			case p.InStr:
				list, ok := n.Right.(p.ValTuple)
				if !ok || len(list) == 0 || len(list) > 256 {
					valid = false
					return ""
				}
				holders := []string{}
				for _, v := range list {
					holders = append(holders, param(v))
				}
				unique(&src.shape.equal, name)
				return field + " IN (" + strings.Join(holders, ", ") + ")"
			case "=", "<", ">", "<=", ">=":
				if n.Operator == "=" {
					unique(&src.shape.equal, name)
				} else if src.shape.rangeCol == "" {
					src.shape.rangeCol = name
				}
				if _, ok := n.Right.(*p.ColName); ok {
					rhs, other, otherName := col(n.Right)
					if n.Operator == "=" {
						unique(&other.shape.equal, otherName)
					}
					return field + " " + n.Operator + " " + rhs
				}
				if val, ok := n.Right.(*p.SQLVal); ok && (val.Type == p.IntVal || val.Type == p.FloatVal) {
					unique(&src.numeric, name)
				}
				return field + " " + n.Operator + " " + param(n.Right)
			}
		}
		valid = false
		return ""
	}
	var from func(p.TableExpr) string
	from = func(expr p.TableExpr) string {
		if n, ok := expr.(*p.JoinTableExpr); ok {
			switch n.Join {
			case "join", "left join", "right join":
			default:
				valid = false
				return ""
			}
			if n.Condition.On == nil || n.Condition.Using != nil {
				valid = false
				return ""
			}
			lhs := from(n.LeftExpr)
			rhs := from(n.RightExpr)
			return lhs + " " + strings.ToUpper(n.Join) + " " + rhs + " ON " + predicate(n.Condition.On)
		}
		n := expr.(*p.AliasedTableExpr)
		a := first(n.As.String(), n.Expr.(p.TableName).Name.String())
		ref := aliases[a].ref
		return ident(ref.Schema) + "." + ident(ref.Table) + " AS " + ident(a)
	}
	fields := []string{}
	for _, item := range s.SelectExprs {
		switch n := item.(type) {
		case *p.StarExpr:
			c.star = true
			if !n.TableName.Qualifier.IsEmpty() {
				return c, false
			}
			if a := n.TableName.Name.String(); a != "" {
				if aliases[a] == nil {
					return c, false
				}
				fields = append(fields, ident(a)+".*")
			} else {
				fields = append(fields, "*")
			}
		case *p.AliasedExpr:
			var field string
			if f, ok := n.Expr.(*p.FuncExpr); ok {
				name := strings.ToUpper(f.Name.String())
				switch name {
				case "COUNT", "SUM", "MIN", "MAX", "AVG":
				default:
					return c, false
				}
				if !f.Qualifier.IsEmpty() || len(f.Exprs) != 1 || f.Distinct {
					return c, false
				}
				switch arg := f.Exprs[0].(type) {
				case *p.StarExpr:
					if name != "COUNT" {
						return c, false
					}
					field = "COUNT(*)"
				case *p.AliasedExpr:
					v, _, _ := col(arg.Expr)
					field = name + "(" + v + ")"
				default:
					return c, false
				}
			} else {
				v, src, key := col(n.Expr)
				unique(&src.columns, key)
				field = v
			}
			if !n.As.IsEmpty() {
				field += " AS " + ident(n.As.String())
			}
			fields = append(fields, field)
		default:
			return c, false
		}
	}
	c.query = "EXPLAIN FORMAT=JSON SELECT " + strings.Join(fields, ", ") + " FROM " + from(s.From[0])
	if s.Where != nil {
		c.query += " WHERE " + predicate(s.Where.Expr)
	}
	group, order := []string{}, []string{}
	for _, g := range s.GroupBy {
		v, src, key := col(g)
		group = append(group, v)
		if !contains(src.shape.equal, key) {
			unique(&src.shape.order, key)
		}
	}
	if len(group) > 0 {
		c.query += " GROUP BY " + strings.Join(group, ", ")
	}
	dir := ""
	for _, o := range s.OrderBy {
		if o.Direction != "asc" && o.Direction != "desc" {
			return c, false
		}
		v, src, key := col(o.Expr)
		if dir != "" && dir != o.Direction {
			src.shape.mixedSort = true
		}
		dir = o.Direction
		if !contains(src.shape.equal, key) && len(group) == 0 {
			unique(&src.shape.order, key)
		}
		order = append(order, v+" "+dir)
	}
	if len(order) > 0 {
		c.query += " ORDER BY " + strings.Join(order, ", ")
	}
	if s.Limit != nil {
		value, _ := literal(s.Limit.Rowcount)
		limit, ok := value.(int64)
		if !ok || limit < 0 {
			return c, false
		}
		c.query += fmt.Sprintf(" LIMIT %d", limit)
		if s.Limit.Offset != nil {
			v, _ := literal(s.Limit.Offset)
			c.offset, ok = v.(int64)
			if !ok || c.offset < 0 {
				return c, false
			}
			c.query += fmt.Sprintf(" OFFSET %d", c.offset)
		}
	}
	return c, valid
}

// Extract only safe plan fields. MySQL embeds raw constants in attached_condition and messages.
func planRows(raw string) ([]object, bool, bool) {
	var root any
	if json.Unmarshal([]byte(raw), &root) != nil {
		return nil, false, false
	}
	var rows []object
	var filesort, temp bool
	var visit func(any)
	visit = func(v any) {
		switch n := v.(type) {
		case []any:
			for _, child := range n {
				visit(child)
			}
		case map[string]any:
			filesort = filesort || n["using_filesort"] == true
			temp = temp || n["using_temporary_table"] == true
			if name, ok := n["table_name"].(string); ok {
				rows = append(rows, object{"table": name, "type": n["access_type"], "key": n["key"], "possible_keys": n["possible_keys"], "key_len": n["key_length"], "rows": n["rows_examined_per_scan"], "filtered": n["filtered"], "parts": n["used_key_parts"], "covering": n["using_index"] == true, "produced": n["rows_produced_per_join"]})
			}
			for _, child := range n {
				visit(child)
			}
		}
	}
	visit(root)
	return rows, filesort, temp
}

func number(v any) float64 { n, _ := strconv.ParseFloat(fmt.Sprint(v), 64); return n }

func evaluatePlan(ctx context.Context, db *sql.DB, g *digestGroup, entry object, locked bool, add func(string, string, string)) {
	entry["plan_note"] = "无法安全重建此语句，未请求执行计划。"
	if strings.Contains(g.example.raw, "/*!") {
		return
	}
	stmt, err := p.ParseStrictDDL(g.example.raw)
	if err != nil {
		return
	}
	sel, _ := asSelect(stmt)
	if sel == nil && (g.kind == "UPDATE" || g.kind == "DELETE") {
		add("写入范围待核验", "当前写入未能重建安全过滤条件。", "核对是否缺少 WHERE，预估写入范围，避免长事务。")
	}
	if sel != nil && sel.Where != nil {
		p.Walk(func(node p.SQLNode) (bool, error) {
			if f, ok := node.(*p.FuncExpr); ok && len(f.Exprs) > 0 {
				if arg, ok := f.Exprs[0].(*p.AliasedExpr); ok {
					if col, ok := arg.Expr.(*p.ColName); ok {
						add("过滤列函数", f.Name.String()+"("+col.Name.String()+")", "核对列索引，优先将函数移至常量侧，日期条件可改为半开区间。")
					}
				}
			}
			return true, nil
		}, sel.Where)
	}
	c, safe := buildPlan(stmt, g.schema)
	if c.star && !c.write {
		add("SELECT *", "返回全部字段。", "缩小投影，减少网络流量及回表。")
	}
	if c.offset >= 10000 {
		add("深度分页", fmt.Sprintf("OFFSET %d", c.offset), "使用唯一且有序的游标列翻页。")
	}
	if !safe {
		return
	}
	var metadata []object
	for _, src := range c.sources {
		src.meta = tableMetadata(ctx, db, src.ref)
		src.meta["alias"] = src.alias
		metadata = append(metadata, src.meta)
		entry["metadata"] = metadata
		def, _ := src.meta["definition"].(object)
		if def["table_type"] != "BASE TABLE" || src.meta["error"] != nil {
			entry["plan_note"] = "字段、索引或基础表身份无法完整确认，跳过计划。"
			return
		}
		for _, column := range src.meta["columns"].([]object) {
			name := fmt.Sprint(column["column_name"])
			if contains(src.numeric, name) && (column["data_type"] == "varchar" || column["data_type"] == "char") {
				add("隐式类型转换", name+" 是字符列却使用数值条件。", "绑定字符串参数并对比访问路径。")
				src.shape = planShape{}
			}
		}
	}
	rows, err := rowsAsMaps(ctx, db, c.query, c.params...)
	if err != nil || len(rows) != 1 {
		entry["plan_note"] = "JSON 计划不可用，请核对 SELECT 权限、版本与超时。"
		return
	}
	plan, sortUsed, temp := planRows(fmt.Sprint(rows[0]["explain"]))
	if len(plan) == 0 {
		entry["plan_note"] = "计划未返回基础表访问节点，无法判断索引。"
		return
	}
	entry["plan"] = plan
	entry["plan_note"] = "EXPLAIN FORMAT=JSON · 当前统计信息与本机样本参数，行数为估算值。"
	if c.write {
		entry["plan_note"] = "写语句仅重建 SELECT 获取近似访问计划，不反映实际写入代价及锁范围。"
	}
	if sortUsed {
		add("额外排序", "using_filesort = true", "检查排序列与等值前缀，减少排序输入行数。")
	}
	if temp {
		add("临时表", "using_temporary_table = true", "核对分组列、去重及临时表落盘比例。")
	}
	optimal := !sortUsed && !temp
	ddls := []string{}
	for _, row := range plan {
		scan := row["type"] == "ALL" || row["type"] == "index"
		if scan || row["key"] == nil {
			optimal = false
		}
		if scan {
			add("计划扫描", fmt.Sprintf("%v · %v，预计每次扫描 %v 行", row["table"], row["type"], row["rows"]), "结合表大小和过滤比例判断扫描是否合理。")
		}
		for _, src := range c.sources {
			if src.alias != row["table"] {
				continue
			}
			if !c.star && row["key"] != nil && row["covering"] != true && len(src.columns) > 0 && len(src.columns) <= 3 && g.examined/float64(g.count) > 1000 {
				add("覆盖索引机会", fmt.Sprintf("%s 未显示覆盖访问，投影 %s", src.alias, strings.Join(src.columns, ", ")), "评估把所需窄列放到索引末尾，比较写入成本和回表收益。")
			}
			if locked || (!scan && !((sortUsed || temp) && len(c.sources) == 1)) {
				continue
			}
			def := src.meta["definition"].(object)
			size := number(def["table_rows"])
			cardinality := map[string]float64{}
			for _, ix := range src.meta["indexes"].([]object) {
				if number(ix["seq_in_index"]) == 1 && ix["sub_part"] == nil {
					key := fmt.Sprint(ix["column_name"])
					cardinality[key] = max(cardinality[key], number(ix["cardinality"]))
				}
			}
			fields := src.shape.equal
			sort.SliceStable(fields, func(i, j int) bool { return cardinality[fields[i]] > cardinality[fields[j]] })
			if len(fields) == 1 && src.shape.rangeCol == "" && len(src.shape.order) == 0 && size > 0 && cardinality[fields[0]] > 0 && cardinality[fields[0]]/size < 0.001 {
				add("选择性待核验", "前导列基数相对表行数较低。", "检查热点值分布，再判断单列索引收益。")
				continue
			}
			ddl, hint := indexCandidate(src.ref, src.meta, src.shape)
			if ddl == "" || contains(ddls, ddl) {
				continue
			}
			ddls = append(ddls, ddl)
			label := "索引候选"
			if hint != "" {
				label = "索引可扩展"
			}
			evidence := fmt.Sprintf("%s · 表估算 %.0f 行，访问类型 %v。", src.ref.Table, size, row["type"])
			for _, f := range fields {
				if cardinality[f] > 0 {
					evidence += fmt.Sprintf(" %s 首列基数 %.0f。", f, cardinality[f])
				}
			}
			add(label, evidence, "等值和连接列优先，再考虑范围或排序列。"+hint+"先在测试库对比计划、写入开销和磁盘成本。")
		}
	}
	if len(ddls) > 0 {
		entry["ddl"] = strings.Join(ddls, "\n")
	}
	if optimal {
		if locked {
			add("已走索引但锁等待", "计划已命中索引且锁耗时占比较高。", "优先检查阻塞链和长事务。")
		} else if g.examined/float64(g.count) >= 1000 {
			add("已走索引仍扫行多", "无全表扫描，但实际平均扫描超过千行。", "收窄过滤范围，核对回表成本。")
		} else {
			add("索引较优", "各访问节点均使用索引，无全表扫描、额外排序或临时表。", "当前索引已较优，无需盲目加索引。核对同期缓冲池命中率、磁盘延迟和返回数据量。")
		}
	}
}
