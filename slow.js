(() => {
  const date = unix => new Date(unix*1000).toLocaleString('zh-CN',{hour12:false})
  const num = value => typeof value==='number' && Number.isFinite(value) ?
    (value!==0 && Math.abs(value)<.001 ? value.toPrecision(2) : value.toLocaleString('zh-CN',{maximumFractionDigits:3})) : '—'
  const ranges = [[900,'最近 15 分钟'],[3600,'最近 1 小时'],[21600,'最近 6 小时'],[86400,'最近 24 小时'],[604800,'最近 7 天'],['custom','自定义']]
  const sorts = {
    detail: [['time','执行时间'],['query','执行时长'],['lock','锁等待时长'],['examined','解析行数'],['sent','返回行数']],
    stats: [['total','总执行时长'],['count','执行次数'],['max','最长执行时长'],['avg','平均执行时长'],['lock','总锁等待时长'],['examined','解析行数']]
  }
  const detailKey = {time:0,query:1,lock:2,examined:3,sent:4}
  const enableSQL = 'SET GLOBAL slow_query_log = ON;\nSET GLOBAL long_query_time = 1;'
  const onlineJob = state => state==='running' || state==='queued'
  const stateName = {queued:'排队中',running:'运行中',done:'完成',failed:'失败',timeout:'超时',cancelled:'已取消'}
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
    ctx.root.onclick = ctx.root.onchange = ctx.root.onsubmit = null
    ctx = null
  }

  function mount(host, item, root) {
    dispose()
    const c = ctx = {host, item, root, tab:'detail', report:null, job:null, view:[], page:0, size:30, sort:{detail:'time',stats:'total'}, timer:0,
      address:String(item.endpoint||item.port||item.ports?.[0]||item.sockets?.[0])}
    const q = s => root.querySelector(s)
    const alive = () => ctx === c

    root.innerHTML = '<section class="panel slow-page">'+
      '<div class="slow-info" id="slow-info"></div>'+
      '<div class="db-navigation"><div class="db-tabs" id="slow-tabs"><button type="button" data-tab="detail" aria-pressed="true">慢日志明细</button>'+
        '<button type="button" data-tab="stats" aria-pressed="false">慢日志统计</button></div></div>'+
      '<form class="slow-bar" id="slow-form"><select id="slow-range" aria-label="时间范围">'+
        ranges.map(([v,l]) => '<option value="'+v+'"'+(v===86400?' selected':'')+'>'+l+'</option>').join('')+'</select>'+
        '<span class="slow-custom" hidden><input id="slow-from" type="datetime-local" step="1" aria-label="开始时间"> 至 <input id="slow-to" type="datetime-local" step="1" aria-label="结束时间"></span>'+
        '<button class="button primary slow-run">查询</button><button class="button" type="button" data-slow="cancel" hidden>取消</button>'+
        '<select id="slow-schema" aria-label="数据库" disabled><option value="">全部数据库</option></select>'+
        '<select id="slow-sort" aria-label="排序"></select>'+
        '<button class="button" type="button" data-slow="csv" disabled>导出 CSV</button>'+
        '<select id="slow-hist" aria-label="以往报告"><option value="">以往报告</option></select></form>'+
      '<div class="slow-progress" role="status" hidden><span></span><progress hidden></progress></div>'+
      '<p class="slow-notes" hidden></p>'+
      '<div id="slow-table" class="scroll"></div>'+
      '<div class="slow-pager" hidden><span id="slow-total"></span><div class="flex"><select id="slow-size" aria-label="每页条数">'+
        [30,50,100].map(n => '<option value="'+n+'">每页 '+n+' 条</option>').join('')+'</select>'+
        '<button class="button" type="button" data-slow="prev">上一页</button><span id="slow-page"></span><button class="button" type="button" data-slow="next">下一页</button></div></div>'+
      '</section>'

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
      if (!report) { holder.innerHTML = '<p class="empty">选择时间范围后点击「查询」，或在「以往报告」中打开历史结果。</p>'; pager.hidden = true; return }
      if (c.tab === 'detail' && !report.detail) {
        holder.innerHTML = '<p class="empty">该报告由旧版 Agent 生成，没有慢日志明细。请升级 Agent 后重新查询。</p>'; pager.hidden = true; return
      }
      c.view = rows()
      const pages = Math.max(1, Math.ceil(c.view.length/c.size))
      c.page = Math.max(0, Math.min(c.page, pages-1))
      const slice = c.view.slice(c.page*c.size, c.page*c.size+c.size)
      const cell = (text, i) => '<code class="slow-sqlcell" data-i="'+i+'" title="点击展开 / 收起">'+esc(text)+'</code>'+
        '<button type="button" class="slow-copy" data-slow="copy" data-i="'+i+'">复制</button>'
      holder.innerHTML = !c.view.length ? '<p class="empty">当前时间范围内没有慢 SQL 记录。</p>' : c.tab === 'detail' ?
        table(['执行开始时间','SQL 明细','客户端 IP','数据库名','执行时长（秒）','锁等待时长（秒）','解析行数','返回行数'],
          slice.map((r,n) => [date(r[0]), cell(r[7], c.page*c.size+n), esc(r[6]||'—'), esc(r[5]||'—'), num(r[1]), num(r[2]), num(r[3]), num(r[4])])) :
        table(['最近出现','数据库名','SQL 模板','执行详情','等锁详情','扫描行数','返回行数'],
          slice.map((g,n) => [date(g.last), esc(g.schema||'—'), cell(g.sql, c.page*c.size+n),
            kv([['总执行次数',num(g.count)],['总执行时长',num(g.total)],['最长执行时长',num(g.max)]]),
            kv([['总锁等待时长',num(g.lock)],['最长锁等待时长',num(g.max_lock)]]),
            kv([['解析行数总数',num(g.examined)],['最大解析行数',num(g.max_examined)]]),
            kv([['返回行数总数',num(g.sent)],['最大返回行数',num(g.max_sent)]])]))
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

    async function history() {
      const {jobs} = await api({host:host.id, instance:c.address, uid:item.uid})
      if (!alive()) return null
      q('#slow-hist').innerHTML = '<option value="">以往报告</option>'+jobs.map(j =>
        '<option value="'+esc(j.id)+'">'+date(j.created)+' · '+(stateName[j.state]||esc(j.state))+'</option>').join('')
      return jobs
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
            if (alive() && c.job?.id === job.id) { notice('查询任务状态失败，可在「以往报告」中重新打开。', 'error'); q('.slow-run').disabled = false }
          }
        }, 850)
        return
      }
      if (job.kind === 'start') { showReport(job); history().catch(() => {}) }
      const error = job.result?.error
      notice(error || (job.state === 'done' ? (job.result?.config?.enabled === 'unknown' ? '无法确认慢日志状态。' : '') : job.stage),
        error || job.state !== 'done' ? 'error' : '')
    }

    async function submit(action) {
      q('.slow-run').disabled = true
      const request = {action, host:host.id, instance:c.address, uid:item.uid}
      if (action === 'start') {
        const span = q('#slow-range').value
        request.end = Math.floor(Date.now()/1000)
        request.start = request.end-Number(span)
        if (span === 'custom') {
          request.start = Math.floor(Date.parse(q('#slow-from').value)/1000)
          request.end = Math.floor(Date.parse(q('#slow-to').value)/1000)
        }
      }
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

    root.onsubmit = event => { if (event.target.id === 'slow-form') { event.preventDefault(); submit('start') } }
    root.onchange = async event => {
      const id = event.target.id
      if (id === 'slow-range') {
        const custom = event.target.value === 'custom'
        q('.slow-custom').hidden = !custom
        if (custom) {
          const now = Math.floor(Date.now()/1000)
          q('#slow-from').value = timeInput(now-3600)
          q('#slow-to').value = timeInput(now)
        }
      } else if (id === 'slow-sort') { c.sort[c.tab] = event.target.value; c.page = 0; paint() }
      else if (id === 'slow-schema') { c.page = 0; paint() }
      else if (id === 'slow-size') { c.size = Number(event.target.value); c.page = 0; paint() }
      else if (id === 'slow-hist' && event.target.value) {
        try { const job = await api({id:event.target.value}); if (alive()) track(job) }
        catch (error) { if (alive()) notice(error.message, 'error') }
      }
    }
    root.onclick = async event => {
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
      } else if (action === 'cancel' && c.job) {
        try { const job = await api(null, {action:'cancel', id:c.job.id}); if (alive()) track(job) }
        catch (error) { if (alive()) notice(error.message, 'error') }
      }
    }

    info(null)
    sortOptions()
    paint()
    // Open the newest finished report so the page is not empty on entry.
    history().then(async jobs => {
      const last = jobs?.find(j => j.state === 'done')
      if (last && alive() && !c.report) {
        const job = await api({id:last.id})
        if (alive() && !c.report) track(job)
      }
    }).catch(() => {})
  }

  window.slowLog = {mount, dispose}
})()
