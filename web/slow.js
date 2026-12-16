(() => {
  const date = unix => new Date(unix*1000).toLocaleString('zh-CN',{hour12:false})
  const num = value => typeof value==='number' && Number.isFinite(value) ?
    (value!==0 && Math.abs(value)<.001 ? value.toPrecision(2) : value.toLocaleString('zh-CN',{maximumFractionDigits:3})) : '—'
  const presets = [[900,'15分'],[3600,'1小时'],[21600,'6小时'],[86400,'24小时'],[259200,'3天']]
  const sorts = {
    detail: [['time','执行时间'],['query','执行时长'],['lock','锁等待时长'],['examined','解析行数'],['sent','返回行数']],
    stats: [['total','总执行时长'],['count','执行次数'],['max','最长执行时长'],['avg','平均执行时长'],['lock','总锁等待时长'],['examined','解析行数']]
  }
  const detailKey = {time:0,query:1,lock:2,examined:3,sent:4}
  const enableSQL = 'SET GLOBAL slow_query_log = ON;\nSET GLOBAL long_query_time = 1;'
  const onlineJob = state => state==='running' || state==='queued'
  const kv = pairs => pairs.map(([k,v]) => '<div class="slow-kv"><span>'+k+'</span><b>'+v+'</b></div>').join('')
  const timeInput = epoch => {
    const d = new Date(epoch*1000)
    return new Date(d - d.getTimezoneOffset()*60000).toISOString().slice(0,19)
  }
  let ctx

  async function api(params, request) {
    const response = await fetch('/api/slow'+(params?'?'+new URLSearchParams(params):''),request?{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request)
    }:undefined)
    const data = await response.json()
    if (!response.ok) throw Error(data.error || '读取慢日志失败。')
    return data
  }

  function dispose() {
    if (!ctx) return
    clearTimeout(ctx.timer)
    ctx.root.onclick = ctx.root.onchange = ctx.root.oninput = ctx.root.onsubmit = null
    ctx.report = null
    ctx.view = []
    ctx = null
  }

  function mount(host, item, root) {
    dispose()
    const c = ctx = {host, item, root, tab:'detail', preset:86400, report:null, job:null, view:[], page:0, size:30, sort:{detail:'time',stats:'total'}, timer:0,
      address:String(item.endpoint||item.port||item.ports?.[0]||item.sockets?.[0])}
    const q = s => root.querySelector(s)
    const alive = () => ctx === c

    root.innerHTML = '<section class="panel slow-page">'+
      '<div class="slow-info" id="slow-info"></div>'+
      '<div class="db-navigation"><div class="db-tabs" id="slow-tabs"><button type="button" data-tab="detail" aria-pressed="true">慢日志明细</button>'+
        '<button type="button" data-tab="stats" aria-pressed="false">慢日志统计</button></div></div>'+
      '<form class="slow-bar" id="slow-form">'+
        '<div class="segmented slow-presets" role="group" aria-label="快捷时间">'+
          presets.map(([v,l]) => '<button type="button" data-preset="'+v+'" aria-pressed="'+(v===c.preset)+'">'+l+'</button>').join('')+
        '</div>'+
        '<span class="slow-range-box"><input id="slow-from" type="datetime-local" step="1" required aria-label="开始时间"><span>至</span><input id="slow-to" type="datetime-local" step="1" required aria-label="结束时间"></span>'+
        '<button class="button primary slow-run">查询</button><button class="button" type="button" data-slow="cancel" hidden>取消</button>'+
        '<select id="slow-schema" aria-label="数据库" disabled><option value="">全部数据库</option></select>'+
        '<select id="slow-sort" aria-label="排序"></select>'+
        '<button class="button" type="button" data-slow="csv" disabled>导出 CSV</button></form>'+
      '<div class="slow-progress" role="status" hidden><span></span><progress hidden></progress></div>'+
      '<p class="slow-notes" hidden></p>'+
      '<div id="slow-table" class="scroll"></div>'+
      '<div class="slow-pager" hidden><span id="slow-total"></span><div class="flex"><select id="slow-size" aria-label="每页条数">'+
        [30,50,100].map(n => '<option value="'+n+'">每页 '+n+' 条</option>').join('')+'</select>'+
        '<button class="button" type="button" data-slow="prev">上一页</button><span id="slow-page"></span><button class="button" type="button" data-slow="next">下一页</button></div></div>'+
      '</section>'

    function syncBounds() {
      const now = Math.floor(Date.now()/1000)
      const minVal = timeInput(now - 259200), maxVal = timeInput(now)
      q('#slow-from').min = q('#slow-to').min = minVal
      q('#slow-from').max = q('#slow-to').max = maxVal
      return now
    }

    function applyPreset(span) {
      c.preset = span
      root.querySelectorAll('[data-preset]').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.preset) === span)))
      if (span) {
        const now = syncBounds()
        q('#slow-from').value = timeInput(now - span)
        q('#slow-to').value = timeInput(now)
      }
    }

    function notice(message, tone = '', busy = false) {
      q('.slow-progress').hidden = !message
      q('.slow-progress').dataset.tone = tone
      q('.slow-progress span').textContent = message
      q('.slow-progress progress').hidden = !busy
    }

    function info(cs) {
      const box = q('#slow-info')
      if (!cs) {
        box.innerHTML = '<span class="muted">尚未检测慢日志配置。</span><button class="button" type="button" data-slow="check">检测配置</button>'
        return
      }
      const state = {on:['已启用','ok'],off:['未启用','pause'],unknown:['无法检测','']}[cs.enabled] || ['无法检测','']
      box.innerHTML = badge(state[0],state[1])+'<span>阈值 '+esc(cs.long_query_time ? cs.long_query_time+' 秒' : '—')+'　输出 '+esc(cs.log_output||'—')+
        '　日志时间 '+esc(cs.log_timestamps||'系统时区')+'　路径 <code>'+esc(cs.slow_query_log_file||'—')+'</code></span>'+
        '<button class="button" type="button" data-slow="check">检测配置</button>'+
        (cs.enabled==='off' ? '<span class="slow-off">实例未启用慢日志，无法查询。</span><button class="button" type="button" data-slow="copy-enable">复制开启 SQL</button>' : '')
    }

    function sortOptions() {
      q('#slow-sort').innerHTML = sorts[c.tab].map(([k,l]) => '<option value="'+k+'"'+(k===c.sort[c.tab]?' selected':'')+'>按'+l+'排序</option>').join('')
    }

    function schemas(report) {
      const names = [...new Set([...(report.detail||[]).map(r => r[5]), ...(report.groups||[]).map(g => g.schema)].filter(Boolean))].sort()
      const select = q('#slow-schema')
      select.innerHTML = '<option value="">全部数据库</option>'+names.map(n => '<option>'+esc(n)+'</option>').join('')
      select.disabled = false
    }

    function rows() {
      const report = c.report
      const schema = q('#slow-schema').value
      const key = c.sort[c.tab]
      if (c.tab === 'detail') {
        const list = (report.detail||[]).filter(r => !schema || r[5] === schema)
        const i = detailKey[key]
        return key === 'time' ? list : [...list].sort((a,b) => b[i]-a[i])
      }
      const list = (report.groups||[]).filter(g => !schema || g.schema === schema)
      return [...list].sort((a,b) => b[key]-a[key])
    }

    function paint() {
      const report = c.report
      const holder = q('#slow-table'), pager = q('.slow-pager')
      if (!report || report.error) { holder.innerHTML = report?.error ? '' : '<p class="empty">选择最近 3 天内的时间范围后，点击「查询」获取慢日志。</p>'; pager.hidden = true; return }
      if (report.config?.enabled === 'off') {
        holder.innerHTML = '<p class="empty">当前实例未启用慢日志，无法查询。可点击上方「复制开启 SQL」在 MySQL 中开启。</p>'; pager.hidden = true; return
      }
      if (report.config?.enabled === 'unknown') {
        holder.innerHTML = '<p class="empty">无法确认该实例慢日志配置状态，请先点击「检测配置」。</p>'; pager.hidden = true; return
      }
      if (c.tab === 'detail' && !report.detail) {
        holder.innerHTML = '<p class="empty">该实例 Agent 版本较旧，未返回慢日志明细。请升级 Agent 后重新查询。</p>'; pager.hidden = true; return
      }
      c.view = rows()
      const pages = Math.max(1, Math.ceil(c.view.length/c.size))
      c.page = Math.max(0, Math.min(c.page, pages-1))
      const slice = c.view.slice(c.page*c.size, c.page*c.size+c.size)
      const cell = (text, i) => '<code class="slow-sqlcell" data-i="'+i+'" title="点击展开 / 收起">'+esc(text)+'</code>'+
        '<button type="button" class="slow-copy" data-slow="copy" data-i="'+i+'">复制</button>'
      const optCell = (g, i) => {
        const fs = g.findings || []
        const main = fs.find(f => f.code.includes('索引候选') || f.code === '索引可扩展') || fs.find(f => f.code !== '证据不足') || fs[0]
        const label = main ? main.code : '待诊断'
        const tone = label === '索引较优' ? 'ok' : (g.ddl || g.priority === 'P0') ? 'warn' : (g.priority === 'P1' ? 'pause' : '')
        return '<div class="slow-opt-cell">'+badge(esc(label), tone)+
          '<button type="button" class="slow-copy" data-slow="opt" data-i="'+i+'">查看优化</button></div>'
      }
      holder.innerHTML = !c.view.length ? '<p class="empty">当前时间范围内没有慢 SQL 记录。</p>' : c.tab === 'detail' ?
        table(['执行开始时间','SQL 明细','客户端 IP','数据库名','执行时长（秒）','锁等待时长（秒）','解析行数','返回行数'],
          slice.map((r,n) => [date(r[0]), cell(r[7], c.page*c.size+n), esc(r[6]||'—'), esc(r[5]||'—'), num(r[1]), num(r[2]), num(r[3]), num(r[4])])) :
        table(['最近出现','数据库名','SQL 模板','执行详情','等锁详情','扫描 / 返回行数','优化建议'],
          slice.map((g,n) => [date(g.last), esc(g.schema||'—'), cell(g.sql, c.page*c.size+n),
            kv([['总执行次数',num(g.count)],['总执行时长',num(g.total)+'s'],['最长执行时长',num(g.max)+'s']]),
            kv([['总锁等待',num(g.lock)+'s'],['最长锁等待',num(g.max_lock)+'s']]),
            kv([['总扫描行数',num(g.examined)],['总返回行数',num(g.sent)]]),
            optCell(g, c.page*c.size+n)]))
      pager.hidden = !c.view.length
      q('#slow-total').textContent = '共 '+c.view.length+' 条'
      q('#slow-page').textContent = (c.page+1)+' / '+pages
      q('[data-slow=prev]').disabled = c.page === 0
      q('[data-slow=next]').disabled = c.page >= pages-1
      q('[data-slow=csv]').disabled = !c.view.length
    }

    function showReport(job) {
      const result = job.result
      c.report = result
      c.page = 0
      const notes = q('.slow-notes')
      if (!result || result.error || result.config?.enabled !== 'on') { notes.hidden = true; paint(); return }
      notes.hidden = false
      notes.dataset.tone = result.partial ? 'warn' : ''
      notes.textContent = '来源 '+result.source+' · '+date(job.start)+' 至 '+date(job.end)+' · 共 '+num(result.count)+' 条慢日志'+
        (result.detail_total > (result.detail||[]).length ? '，明细仅展示耗时最长的 '+(result.detail||[]).length+' 条' : '')+
        (result.excluded ? '，排除不可用样本 '+num(result.excluded)+' 条' : '')+'。'+(result.notes||[]).join(' ')
      schemas(result)
      paint()
    }

    function track(job) {
      c.job = job
      clearTimeout(c.timer)
      if (job.result?.config) info(job.result.config)
      const busy = onlineJob(job.state)
      q('[data-slow=cancel]').hidden = !busy || job.kind !== 'start'
      q('.slow-run').disabled = busy
      if (busy) {
        notice(job.stage, '', true)
        c.timer = setTimeout(async () => {
          try {
            const data = await api({id:job.id})
            if (alive() && c.job?.id === job.id) track(data)
          } catch {
            if (alive() && c.job?.id === job.id) { notice('查询任务状态失败，请重新点击查询。', 'error'); q('.slow-run').disabled = false }
          }
        }, 850)
        return
      }
      if (job.kind === 'start') showReport(job)
      const error = job.result?.error
      notice(error || (job.state === 'done' ? (job.result?.config?.enabled === 'unknown' ? '无法确认慢日志状态。' : '') : job.stage),
        error || job.state !== 'done' ? 'error' : '')
    }

    async function submit(action) {
      const request = {action, host:host.id, instance:c.address, uid:item.uid}
      if (action === 'start') {
        const now = syncBounds()
        if (c.preset) {
          request.end = now
          request.start = now - c.preset
          q('#slow-from').value = timeInput(request.start)
          q('#slow-to').value = timeInput(request.end)
        } else {
          request.start = Math.floor(Date.parse(q('#slow-from').value)/1000)
          request.end = Math.floor(Date.parse(q('#slow-to').value)/1000)
          if (!Number.isFinite(request.start) || !Number.isFinite(request.end) || request.end <= request.start ||
              request.start < now - 259200 - 60 || request.end > now + 60) {
            notice('请选择最近 3 天内的有效起止时间。', 'error')
            return
          }
        }
      }
      q('.slow-run').disabled = true
      try {
        const task = await api(null, request)
        if (alive()) track(task)
      } catch (error) {
        if (!alive()) return
        q('.slow-run').disabled = false
        notice(error.message, 'error')
      }
    }

    function csv() {
      const field = v => {
        let s = String(v ?? '')
        if (/^[\s\u0000-\u001f]*[=+@-]/.test(s)) s = "'"+s
        return '"'+s.replaceAll('"','""')+'"'
      }
      const head = c.tab === 'detail' ?
        ['执行开始时间','SQL 明细','客户端 IP','数据库名','执行时长(秒)','锁等待时长(秒)','解析行数','返回行数'] :
        ['最近出现','数据库名','SQL 模板','总执行次数','总执行时长','最长执行时长','总锁等待时长','最长锁等待时长','解析行数总数','最大解析行数','返回行数总数','最大返回行数']
      const body = c.tab === 'detail' ?
        c.view.map(r => [date(r[0]), r[7], r[6], r[5], r[1], r[2], r[3], r[4]]) :
        c.view.map(g => [date(g.last), g.schema, g.sql, g.count, g.total, g.max, g.lock, g.max_lock, g.examined, g.max_examined, g.sent, g.max_sent])
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob(['\ufeff'+[head,...body].map(r => r.map(field).join(',')).join('\r\n')], {type:'text/csv;charset=utf-8'}))
      a.download = 'slow-'+(c.tab === 'detail' ? 'detail' : 'stats')+'-'+Date.now()+'.csv'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    }

    async function copy(text) {
      try { await navigator.clipboard.writeText(text); notice('已复制。') }
      catch { notice('剪贴板不可用，可手动选中文本复制。', 'error') }
    }

    function openOptimize(g) {
      const dialog = document.createElement('dialog')
      dialog.className = 'slow-opt-dialog'
      const prioTone = g.priority === 'P0' ? 'warn' : g.priority === 'P1' ? 'pause' : ''
      const avgExam = g.count ? Math.round(g.examined / g.count) : 0
      const avgSent = g.count ? Math.round(g.sent / g.count) : 0
      const findingsHtml = (g.findings || []).map(f => {
        const tone = f.code === '索引较优' ? 'ok' : f.code === '证据不足' ? '' : (f.code.includes('索引候选') || f.code === '索引可扩展' || f.code === '计划扫描' ? 'warn' : 'pause')
        return '<div class="slow-finding"><div class="slow-finding-head">'+badge(esc(f.code), tone)+
          (f.confidence ? '<span class="muted">'+esc(f.confidence)+'</span>' : '')+'</div>'+
          '<p class="slow-finding-ev"><b>诊断依据：</b>'+esc(f.evidence||'—')+'</p>'+
          '<p class="slow-finding-adv"><b>优化建议：</b>'+esc(f.advice||'—')+'</p></div>'
      }).join('') || '<p class="empty">暂无诊断结论。</p>'
      const ddlHtml = g.ddl ? '<div class="slow-opt-sec"><div class="slow-opt-sec-head"><h4>候选索引 DDL</h4>'+
        '<button type="button" class="button" data-opt="copy-ddl">复制 DDL</button></div>'+
        '<pre class="slow-opt-code">'+esc(g.ddl)+'</pre>'+
        '<p class="muted" style="margin:6px 0 0;font-size:12px">建议先在测试库对比 EXPLAIN 执行计划、写入开销和磁盘空间后再上线。</p></div>' : ''
      const planHtml = (g.plan || []).length ? table(
        ['表 / 别名','访问类型','命中索引','Key Len','预估扫描行','过滤率','覆盖索引'],
        g.plan.map(p => [
          esc(p.table),
          (p.type === 'ALL' || p.type === 'index') ? badge(esc(p.type), 'warn') : badge(esc(p.type||'—'), 'ok'),
          esc(p.key || '未命中'),
          esc(p.key_len ?? '—'),
          num(Number(p.rows)),
          p.filtered != null ? esc(p.filtered)+'%' : '—',
          p.covering ? badge('是', 'ok') : '否'
        ])
      ) : ''
      const idxRows = []
      for (const m of (g.metadata || [])) {
        const tbl = m.definition?.table_name || m.alias || ''
        const map = new Map()
        for (const ix of (m.indexes || [])) {
          const k = ix.index_name || ''
          if (!map.has(k)) map.set(k, {cols: [], unique: ix.non_unique === '0' || ix.non_unique === 0, card: ix.cardinality})
          map.get(k).cols.push(ix.column_name + (ix.sub_part ? '('+ix.sub_part+')' : ''))
        }
        for (const [k, v] of map) idxRows.push([esc(tbl), esc(k), v.unique ? badge('唯一','blue') : '普通', '<code>'+esc(v.cols.join(', '))+'</code>', num(Number(v.card))])
      }
      const idxHtml = idxRows.length ? '<div class="slow-opt-sec"><h4>表上现有索引</h4>'+
        table(['表名','索引名','类型','索引列顺序','首列基数'], idxRows)+'</div>' : ''
      dialog.innerHTML = '<div class="slow-opt-head"><div class="flex"><h3>慢查询优化诊断</h3>'+
        (g.schema ? '<span class="muted">库：'+esc(g.schema)+'</span>' : '')+
        '</div><button type="button" class="button" data-opt="close">关闭</button></div>'+
        '<div class="slow-opt-body">'+
          '<div class="slow-opt-sec"><div class="slow-opt-sec-head"><h4>SQL 模板</h4><button type="button" class="button" data-opt="copy-sql">复制 SQL</button></div>'+
          '<pre class="slow-opt-code">'+esc(g.sql)+'</pre>'+
          '<div class="slow-opt-metrics">'+
            '<span>执行次数 <b>'+num(g.count)+'</b></span><span>总耗时 <b>'+num(g.total)+'s</b></span>'+
            '<span>最长耗时 <b>'+num(g.max)+'s</b></span><span>总等锁 <b>'+num(g.lock)+'s</b></span>'+
            '<span>平均扫描 <b>'+num(avgExam)+'</b> 行</span><span>平均返回 <b>'+num(avgSent)+'</b> 行</span>'+
          '</div></div>'+
          '<div class="slow-opt-sec"><h4>诊断发现与优化建议</h4>'+findingsHtml+'</div>'+
          ddlHtml+
          '<div class="slow-opt-sec"><h4>EXPLAIN 执行计划</h4>'+planHtml+
          (g.plan_note ? '<p class="muted" style="margin:8px 0 0;font-size:12px">'+esc(g.plan_note)+'</p>' : '')+'</div>'+
          idxHtml+
        '</div>'
      dialog.onclick = async e => {
        if (e.target === dialog) { dialog.close(); return }
        const act = e.target.closest('[data-opt]')?.dataset.opt
        if (act === 'close') dialog.close()
        else if (act === 'copy-ddl' && g.ddl) { await copy(g.ddl); e.target.textContent = '已复制' }
        else if (act === 'copy-sql') { await copy(g.sql); e.target.textContent = '已复制' }
      }
      dialog.onclose = () => dialog.remove()
      document.body.append(dialog)
      dialog.showModal()
    }

    root.onsubmit = event => { if (event.target.id === 'slow-form') { event.preventDefault(); submit('start') } }
    root.oninput = event => {
      if (event.target.id === 'slow-from' || event.target.id === 'slow-to') applyPreset(0)
    }
    root.onchange = event => {
      const id = event.target.id
      if (id === 'slow-sort') { c.sort[c.tab] = event.target.value; c.page = 0; paint() }
      else if (id === 'slow-schema') { c.page = 0; paint() }
      else if (id === 'slow-size') { c.size = Number(event.target.value); c.page = 0; paint() }
    }
    root.onclick = async event => {
      const preset = event.target.closest('[data-preset]')?.dataset.preset
      if (preset) { applyPreset(Number(preset)); return }
      const tab = event.target.closest('[data-tab]')?.dataset.tab
      if (tab && tab !== c.tab) {
        c.tab = tab
        c.page = 0
        root.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === tab)))
        sortOptions()
        if (c.report) paint()
        return
      }
      const sqlCell = event.target.closest('.slow-sqlcell')
      if (sqlCell) { sqlCell.classList.toggle('open'); return }
      const action = event.target.closest('[data-slow]')?.dataset.slow
      if (action === 'check') submit('status')
      else if (action === 'next' || action === 'prev') { c.page += action === 'next' ? 1 : -1; paint() }
      else if (action === 'csv') csv()
      else if (action === 'copy-enable') copy(enableSQL)
      else if (action === 'copy') {
        const row = c.view[Number(event.target.closest('[data-i]').dataset.i)]
        if (row) copy(c.tab === 'detail' ? row[7] : row.sql)
      } else if (action === 'opt') {
        const row = c.view[Number(event.target.closest('[data-i]').dataset.i)]
        if (row) openOptimize(row)
      } else if (action === 'cancel' && c.job) {
        try { const job = await api(null, {action:'cancel', id:c.job.id}); if (alive()) track(job) }
        catch (error) { if (alive()) notice(error.message, 'error') }
      }
    }

    info(null)
    applyPreset(c.preset)
    sortOptions()
    paint()
  }

  window.slowLog = {mount, dispose}
})()
