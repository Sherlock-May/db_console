const mysqlMonitor = (() => {
  const groups = [['all','全部大盘'],['basic','基本指标'],['db','数据库指标'],['innodb','InnoDB 存储引擎'],['myisam','MyISAM 存储引擎'],['replica','Replication']]
  const palettes = ['blue','violet','green','orange','cyan','red']
  const number = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:3})
  const format = value => Number.isFinite(value) ? number.format(value) : '—'
  const ranges = [[300,'5 分钟'],[900,'15 分钟'],[1800,'30 分钟'],[3600,'1 小时'],[10800,'3 小时'],[21600,'6 小时'],[43200,'12 小时'],[86400,'24 小时']]
  const quickRanges = [[900,'15分'],[1800,'30分'],[3600,'1小时'],[21600,'6小时'],[86400,'24小时']]
  const GAPS = 105 // One normally minute-long sampling interval plus scheduling slack.

  function samples(instance, history) {
    return history.map(row => {
      const item = row.instances.find(candidate => {
        if (instance.uid && candidate.uid) return instance.uid===candidate.uid
        if (instance.server_uuid && candidate.server_uuid) return instance.server_uuid === candidate.server_uuid
        return instanceName(instance) === instanceName(candidate)
      })
      return {seen:row.seen, status:item?.status, channels:item?.replication, max:item?.max_connections}
    })
  }

  function rates(current, previous) {
    if (!current?.status || !previous?.status) return {}
    const interval = current.seen - previous.seen
    const uptime = current.status.Uptime - previous.status.Uptime
    if (!(interval > 0 && interval <= GAPS && uptime > 0 && Math.abs(uptime - interval) <= 40)) return {}
    const diff = (key, label) => {
      const change = label ? current.status[key]?.[label] - previous.status[key]?.[label]
        : current.status[key] - previous.status[key]
      return Number.isFinite(change) && change >= 0 ? change : NaN
    }
    const requests = diff('Innodb_buffer_pool_read_requests')
    const reads = diff('Innodb_buffer_pool_reads')
    const keyReadReq = diff('Key_read_requests'), keyReads = diff('Key_reads')
    const keyWriteReq = diff('Key_write_requests'), keyWrites = diff('Key_writes')
    const commit = diff('Commands','commit'), rollback = diff('Commands','rollback')
    const tps = Number.isFinite(commit) || Number.isFinite(rollback) ? ((Number.isFinite(commit)?commit:0)+(Number.isFinite(rollback)?rollback:0))/interval : NaN
    return {
      qps: diff('Questions') / interval,
      tps,
      slow: diff('Slow_queries') * 60 / interval,
      inbound: diff('Bytes_received') / interval / 1024,
      outbound: diff('Bytes_sent') / interval / 1024,
      hit: requests > 0 && reads <= requests ? 100 * (requests - reads) / requests : NaN,
      bpReadReq: requests / interval,
      bpWriteReq: diff('Innodb_buffer_pool_write_requests') / interval,
      bpFlushed: diff('Innodb_buffer_pool_pages_flushed') / interval,
      attempts: diff('Connections') * 60 / interval,
      aborted: diff('Aborted_connects') * 60 / interval,
      temp: diff('Created_tmp_tables') * 60 / interval,
      tempDisk: diff('Created_tmp_disk_tables') * 60 / interval,
      selectScan: diff('Select_scan') / interval,
      selectFullJoin: diff('Select_full_join') / interval,
      sortRows: diff('Sort_rows') / interval,
      rowWaits: diff('Innodb_row_lock_waits') * 60 / interval,
      rowWaitMs: diff('Innodb_row_lock_time') / interval,
      deadlocks: diff('Innodb_deadlocks') * 60 / interval,
      reads: diff('Innodb_data_read') / interval / 1024,
      writes: diff('Innodb_data_written') / interval / 1024,
      logWrites: diff('Innodb_os_log_written') / interval / 1024,
      logWaits: diff('Innodb_log_waits') * 60 / interval,
      logWriteReq: diff('Innodb_log_write_requests') / interval,
      logFsyncs: diff('Innodb_os_log_fsyncs') / interval,
      logWriteCnt: diff('Innodb_log_writes') / interval,
      myisamReadHit: keyReadReq > 0 && keyReads <= keyReadReq ? 100 * (keyReadReq - keyReads) / keyReadReq : NaN,
      myisamWriteHit: keyWriteReq > 0 && keyWrites <= keyWriteReq ? 100 * (keyWriteReq - keyWrites) / keyWriteReq : NaN,
      myisamReadReq: keyReadReq / interval,
      myisamReads: keyReads / interval,
      myisamWriteReq: keyWriteReq / interval,
      myisamWrites: keyWrites / interval,
      commands: Object.fromEntries(['select','insert','update','delete','replace'].map(key => [key,diff('Commands',key)/interval])),
      rows: Object.fromEntries(['read','inserted','updated','deleted'].map(key => [key,diff('InnoDBRows',key)/interval]))
    }
  }

  function plots(rows, group, rateRows) {
    const status = (label,key) => ({label, values:rows.map(row => row.status?.[key])})
    const rate = (label,key,field) => ({label, values:rateRows.map(row => field ? row[key]?.[field] : row[key])})
    const dirtyRatio = rows.map(row => {
      const p = row.status?.BufferPoolPages
      const total = (p?.data || 0) + (p?.free || 0)
      return total > 0 && Number.isFinite(p?.dirty) ? 100 * p.dirty / total : NaN
    })
    const connUsage = rows.map(row => Number.isFinite(row.status?.Threads_connected) && Number(row.max) > 0 ?
      100 * row.status.Threads_connected / Number(row.max) : NaN)
    const names = [...new Set(rows.flatMap(row => (row.channels || []).map(channel => channel.name)))]
    const channelTitle = label => label === 'default' ? '默认通道' : label
    const channelValues = key => names.map(label => ({label:channelTitle(label),
      values:rows.map(row => {
        const channel = row.channels?.find(item => item.name === label)
        if (key === 'lag' && (channel?.io !== 'Yes' || channel?.sql !== 'Yes')) return null
        return channel?.[key]
      })}))
    if (group === 'replica') return [
      {title:'节点复制延迟', unit:'秒', series:channelValues('lag'),
        empty:names.length ? '复制延迟未知。请检查复制线程状态。' : '所选时段未发现复制通道。'},
      ...names.map(name => ({title:'节点复制线程状态', unit:channelTitle(name), max:1, binary:true, series:
        ['io','sql'].map((key,i) => ({label:i?'SQL 线程':'I/O 线程', values:rows.map(row => {
          const value = row.channels?.find(item => item.name === name)?.[key]
          return value === 'Yes' ? 1 : value === 'No' ? 0 : null
        })}))}))
    ]
    if (group === 'myisam') return [
      {title:'MyISAM Key Buffer 命中率', unit:'%', max:100, series:[rate('读命中率','myisamReadHit'),rate('写命中率','myisamWriteHit')], empty:'该时段无 MyISAM Key Buffer 读写请求。'},
      {title:'MyISAM 读写次数', unit:'次/秒', series:[rate('读请求','myisamReadReq'),rate('物理读','myisamReads'),rate('写请求','myisamWriteReq'),rate('物理写','myisamWrites')]}
    ]
    if (group === 'innodb') return [
      {title:'InnoDB Buffer Pool 命中率与脏页率', unit:'%', max:100, series:[rate('读命中率','hit'),{label:'脏页比例',values:dirtyRatio}], empty:'需要相邻采样，且采样期间有缓冲池读请求。'},
      {title:'InnoDB Buffer Pool 内存页', unit:'页', series:['data','free','dirty'].map((key,i) =>
        ({label:['数据页','空闲页','脏页'][i],values:rows.map(row => row.status?.BufferPoolPages?.[key])}))},
      {title:'InnoDB Buffer Pool 请求速率', unit:'次/秒', series:[rate('读请求','bpReadReq'),rate('写请求','bpWriteReq')]},
      {title:'InnoDB Data 读写吞吐量', unit:'KiB/s', series:[rate('读','reads'),rate('写','writes')]},
      {title:'InnoDB 行锁与死锁', unit:'次/分钟', series:[rate('行锁等待','rowWaits'),rate('死锁','deadlocks')]},
      {title:'InnoDB 行锁等待时长', unit:'毫秒/秒', series:[rate('等待时长','rowWaitMs')]},
      {title:'InnoDB 刷盘页数', unit:'页/秒', series:[rate('刷盘页','bpFlushed')]},
      {title:'每秒排序行数', unit:'行/秒', series:[rate('Sort_rows','sortRows')]},
      {title:'InnoDB Row Operations', unit:'行/秒', series:['read','inserted','updated','deleted'].map((key,i) =>
        rate(['读','插入','更新','删除'][i],'rows',key))},
      {title:'InnoDB Redo 写入量', unit:'KiB/s', series:[rate('写入','logWrites')]},
      {title:'InnoDB Redo 写次数', unit:'次/秒', series:[rate('写请求','logWriteReq'),rate('fsync','logFsyncs'),rate('写日志','logWriteCnt')]}
    ]
    return [
      {title:'会话连接', unit:'个', integer:true, series:[status('当前连接','Threads_connected'),status('启动以来峰值','Max_used_connections')]},
      {title:'连接数利用率', unit:'%', max:100, series:[{label:'连接使用率', values:connUsage}]},
      {title:'TPS / QPS', unit:'次/秒', series:[rate('QPS','qps'),rate('TPS','tps')]},
      {title:'执行次数', unit:'次/秒', series:['select','insert','update','delete','replace'].map(key => rate(key.toUpperCase(),'commands',key))},
      {title:'SelectScan 全表扫描', unit:'次/秒', series:[rate('Select_scan','selectScan'),rate('Select_full_join','selectFullJoin')]},
      {title:'运行线程', unit:'个', integer:true, series:[status('运行线程','Threads_running')]},
      {title:'慢查询', unit:'条/分钟', series:[rate('慢查询','slow')]},
      {title:'预处理语句', unit:'个', integer:true, series:[status('Prepared_stmt_count','Prepared_stmt_count')]},
      {title:'临时表与打开对象', unit:'张/分·个', series:[rate('临时表/分','temp'),rate('磁盘临时表/分','tempDisk'),status('打开表','Open_tables'),status('打开文件','Open_files')]},
      {title:'MySQL 网络流量', unit:'KiB/s', series:[rate('接收','inbound'),rate('发送','outbound')]},
      {title:'连接与中止', unit:'次/分钟', series:[rate('连接尝试','attempts'),rate('中止连接','aborted')]}
    ]
  }

  function hostPlots(rows) {
    const gauge = (label, value) => ({label,values:rows.map(value)})
    const system = (label,key) => gauge(label,row => row.system?.[key])
    const dominant = (key, exclude) => {
      const current = rows.map(row => row.system?.[key]).findLast(Boolean) || {}
      return Object.keys(current).filter(name => !exclude.test(name)).sort((a,b) => current[b]-current[a])[0]
    }
    const rateOf = (label,key,device,scale=1) => ({label,values:rows.map((row,i) => {
      const previous = row.previous || rows[i-1], delta = row.seen - previous?.seen
      const increment = row.system?.[key]?.[device] - previous?.system?.[key]?.[device]
      return delta > 0 && delta <= 180 && increment >= 0 ? increment/delta/scale : null
    })})
    const net = dominant('netRx', /^(lo$|veth|br-|docker|virbr|cni)/)
    const disk = dominant('diskRead', /^(loop|ram)/)
    const mounts = [...new Set(rows.flatMap(r => (r.disks || []).map(d => d.path)))].slice(0, 6)
    return [
      {title:'CPU / 内存利用率', unit:'%', max:100, series:[gauge('CPU',row => row.cpu),gauge('内存',row => row.memory?.percent)]},
      {title:'磁盘利用率', unit:'%', max:100, series:mounts.map(p => gauge(p, row => row.disks?.find(d => d.path === p)?.percent))},
      {title:'磁盘 IOPS', unit:'次/秒', series:disk ? [rateOf(disk+' 读','diskReads',disk,1),rateOf(disk+' 写','diskWrites',disk,1)] : [], empty:'升级到新版 Agent 后采集磁盘 IOPS。'},
      {title:'块设备吞吐', unit:'KiB/s', series:disk ? [rateOf(disk+' 读','diskRead',disk,1024),rateOf(disk+' 写','diskWrite',disk,1024)] : []},
      {title:'主机网络流量', unit:'KiB/s', series:net ? [rateOf(net+' 接收','netRx',net,1024),rateOf(net+' 发送','netTx',net,1024)] : []},
      {title:'系统负载', unit:'任务数', series:[system('1 分钟','load1'),system('5 分钟','load5'),system('15 分钟','load15')]}
    ]
  }

  const abbreviate = value => {
    if (!Number.isFinite(value)) return '—'
    for (const [scale, unit] of [[1e9,'G'],[1e6,'M'],[1e3,'K']]) if (Math.abs(value) >= scale) return format(value/scale)+unit
    return format(value)
  }
  const local = value => new Date(value*1000)
  const clock = (value, seconds = false) => local(value).toLocaleTimeString('zh-CN',{
    hour:'2-digit',minute:'2-digit',second:seconds?'2-digit':undefined,hourCycle:'h23'})
  const precise = value => local(value).toLocaleString('zh-CN',{hour12:false})
  const unitText = (value, unit) => Number.isFinite(value) ? format(value)+(unit ? (unit === '%' ? '%' : ' '+unit) : '') : '—'
  const seriesColor = (label,index) => 'var(--db-'+({
    '当前连接':'blue','启动以来峰值':'violet','运行线程':'green','查询请求':'blue','慢查询':'orange',
    'CPU':'blue','内存':'violet','接收':'blue','发送':'green','I/O 线程':'blue','SQL 线程':'green',
    'SELECT':'blue','INSERT':'green','UPDATE':'violet','DELETE':'orange'
  }[label] || palettes[index%palettes.length])+')'
  const seriesId = (plot, label) => plot.title+'\x00'+plot.unit+'\x00'+label

  function scale(plot, values) {
    if (plot.binary) return [0,1]
    if (plot.max) return [0,plot.max/4,plot.max/2,plot.max*3/4,plot.max]
    const peak = values.reduce((max,value) => Number.isFinite(value) ? Math.max(max,value) : max,0)
    if (!peak) return plot.integer ? [0,1] : [0,0.25,0.5,0.75,1]
    const target = peak / 4
    const base = 10 ** Math.floor(Math.log10(target))
    const step = Math.max(plot.integer ? 1 : 0.001,[1,2,2.5,5,10].map(n => n*base).find(n => n >= target) || 10*base)
    const count = Math.ceil(peak/step)
    return Array.from({length:count+1},(_,i) => i*step)
  }

  function timeTicks(start,end) {
    const span = end-start
    const units = [30,60,120,180,300,600,900,1800,3600,7200,10800,14400,21600,43200]
    const step = units.find(i => i >= span/5) || 43200
    const stamps = []
    for (let ts=Math.ceil(start/step)*step;ts<=end;ts+=step) stamps.push(ts)
    const cross = local(start).toDateString() !== local(end).toDateString()
    return stamps.map(ts => {
      const d = local(ts)
      const date = cross ? String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+' ' : ''
      return {position:(ts-start)/span*100,label: date+clock(ts,span<=300)}
    })
  }

  function segments(series, rows, x, y) {
    const parts = []
    let current = []
    rows.forEach((row,i) => {
      const value = series.values[i]
      if (i && (row.seen-rows[i-1].seen > GAPS || !Number.isFinite(value))) {
        if (current.length) parts.push(current)
        current = []
      }
      if (Number.isFinite(value)) current.push([x(row.seen),y(value)])
    })
    if (current.length) parts.push(current)
    return parts
  }

  function nearest(rows, second) {
    let low = 0, high = rows.length
    while (low < high) {
      const middle = (low+high)>>1
      if (rows[middle].seen < second) low = middle+1
      else high = middle
    }
    if (!rows.length) return -1
    if (low === rows.length) return low-1
    return low && second-rows[low-1].seen < rows[low].seen-second ? low-1 : low
  }

  function toInput(second) {
    const d = local(second)
    return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,19)
  }

  function stats(rows, rateRows) {
    const latest = rows.at(-1)
    const connectionUse = row => Number.isFinite(row.status?.Threads_connected) && Number(row.max)>0 ?
      100*row.status.Threads_connected/Number(row.max) : undefined
    const use = latest ? connectionUse(latest) : undefined
    return [
      ['当前连接数','个','blue',rows.map(row => row.status?.Threads_connected), Number(latest?.max)>0 ? '上限 '+format(Number(latest.max))+' 个' : ''],
      ['运行线程数','个','green',rows.map(row => row.status?.Threads_running),'Threads_running'],
      ['查询速率','次/秒','blue',rateRows.map(row => row.qps),'QPS'],
      ['慢查询速率','条/分钟','orange',rateRows.map(row => row.slow),''],
      ['连接使用率','%','violet',rows.map(connectionUse),use>=90?'高于或等于 90%': use>=80?'高于或等于 80%':'当前连接 / 连接上限',use>=90?'critical':use>=80?'caution':'']
    ].map(([label,unit,color,values,note,tone]) => ({label,unit,color,values,note,tone}))
  }

  function spark(rows,values,color) {
    if (rows.length < 2 || values.filter(Number.isFinite).length < 2) return ''
    const span = rows.at(-1).seen-rows[0].seen
    if (!span) return ''
    const max = values.reduce((a,v) => Number.isFinite(v)?Math.max(a,v):a,0)||1
    return '<svg class="db-spark" viewBox="0 0 140 25" preserveAspectRatio="none" aria-hidden="true">'+
      segments({values},rows,t=>140*(t-rows[0].seen)/span,v=>23-21*v/max).filter(p=>p.length>1)
        .map(p=>'<polyline points="'+p.map(xy=>xy.map(n=>n.toFixed(2)).join(',')).join(' ')+'" stroke="var(--db-'+color+')" fill="none" stroke-width="1.5" vector-effect="non-scaling-stroke"/>').join('')+'</svg>'
  }

  function newPanel(actions, modal = false) {
    const card = document.createElement('article')
    card.className = 'db-panel'
    card.innerHTML = '<header class="db-panel-head"><h3></h3><small class="db-unit"></small>'+
      (modal?'':'<details class="db-menu"><summary aria-label="面板操作">⋯</summary><div><button type="button" data-panel="expand">放大面板</button><button type="button" data-panel="csv">下载 CSV</button></div></details>')+
      '</header><div class="db-visual"><div class="db-axes"><div class="db-y"></div><div class="db-field">'+
      '<svg viewBox="0 0 1000 200" preserveAspectRatio="none" tabindex="0" role="img"><g class="db-gridlines"></g><g class="db-series"></g>'+
      '<rect class="db-brush" y="0" height="200" visibility="hidden"/><line class="db-crosshair" y1="0" y2="200" visibility="hidden"/></svg>'+
      '<div class="db-tooltip" hidden></div></div><div class="db-x"></div></div><div class="db-empty" hidden></div><div class="db-value" hidden></div></div>'+
      '<div class="db-legend" aria-label="序列图例"></div>'
    const find = selector => card.querySelector(selector)
    const field = find('.db-field'), svg = find('svg'), cross = find('.db-crosshair'), brush = find('.db-brush')
    const tooltip = find('.db-tooltip'), legend = find('.db-legend')
    let model, detailIndex = -1, drag = null, frame = 0, chartSignature = ''
    const hide = (broadcast = false) => {
      tooltip.hidden = true
      cross.setAttribute('visibility','hidden')
      if (broadcast && !modal) actions.hover?.(null, card)
    }
    const x = ts => (ts-model.start)/(model.end-model.start)*1000
    const pos = event => Math.min(1,Math.max(0,(event.clientX-svg.getBoundingClientRect().left)/svg.clientWidth))
    const at = ratio => model.start+ratio*(model.end-model.start)

    function tip(index, showPopup = true) {
      if (!model || index < 0 || index >= model.rows.length) return hide(showPopup)
      const row = model.rows[index], coordinate = x(row.seen)
      detailIndex = index
      cross.setAttribute('x1',coordinate)
      cross.setAttribute('x2',coordinate)
      cross.setAttribute('visibility','visible')
      if (!showPopup) { tooltip.hidden = true; return }
      tooltip.innerHTML = '<time>'+precise(row.seen)+'</time>'+model.visible.map(({series,i}) =>
        '<div><span><i class="db-marker" style="--series:'+seriesColor(series.label,i)+'"></i>'+esc(series.label)+'</span><b>'+
        esc(display(series.values[index],model.plot))+'</b></div>').join('')
      tooltip.hidden = false
      const width = tooltip.offsetWidth, target = coordinate/1000*field.clientWidth
      tooltip.style.left = Math.max(0,Math.min(field.clientWidth-width,target+10+(target+width+10>field.clientWidth?-width-20:0)))+'px'
      if (!modal) actions.hover?.(row.seen, card)
    }

    function syncCursor(ts) {
      if (!model || ts == null) return hide(false)
      const index = nearest(model.rows, ts)
      if (index < 0 || Math.abs(ts - model.rows[index].seen) > GAPS / 2) hide(false)
      else tip(index, false)
    }

    svg.addEventListener('pointermove', event => {
      const ratio = pos(event)
      if (drag !== null) {
        brush.setAttribute('x',Math.min(drag,ratio)*1000)
        brush.setAttribute('width',Math.abs(drag-ratio)*1000)
        brush.setAttribute('visibility','visible')
        return
      }
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const time = at(ratio), index = nearest(model.rows,time)
        if (index < 0 || Math.abs(time-model.rows[index].seen)>GAPS/2) hide(true)
        else tip(index, true)
      })
    })
    svg.addEventListener('pointerdown',event => {
      if (event.button !== 0 || event.pointerType === 'touch') return
      drag = pos(event)
      hide(true)
      svg.setPointerCapture(event.pointerId)
    })
    svg.addEventListener('pointerup',event => {
      if (drag === null) return
      const elapsed = pos(event)
      const start = at(Math.min(drag,elapsed)), end = at(Math.max(drag,elapsed))
      if (Math.abs(drag-elapsed)*svg.clientWidth >= 16) actions.zoom(Math.floor(start),Math.ceil(end))
      drag = null
      brush.setAttribute('visibility','hidden')
    })
    svg.addEventListener('pointercancel',() => { drag = null; brush.setAttribute('visibility','hidden'); hide(true) })
    svg.addEventListener('pointerleave',() => { cancelAnimationFrame(frame); if (drag === null) hide(true) })
    svg.addEventListener('blur',() => hide(true))
    svg.addEventListener('keydown',event => {
      if (!['ArrowLeft','ArrowRight','Home','End','Escape'].includes(event.key)) return
      event.preventDefault()
      if (event.key === 'Escape') return hide(true)
      const count = model.rows.length
      const index = detailIndex < 0 ? count-1 : detailIndex
      tip(event.key === 'Home' ? 0 : event.key === 'End' ? count-1 :
        Math.max(0,Math.min(count-1,index+(event.key==='ArrowLeft'?-1:1))), true)
    })
    card.addEventListener('click',event => {
      const control = event.target.closest('button')
      if (!control || !model) return
      if (control.dataset.series !== undefined) actions.toggle(model.plot,Number(control.dataset.series))
      if (control.dataset.panel) {
        find('details').open = false
        actions[control.dataset.panel](model.plot,model.rows)
      }
    })

    function update(plot,rows,start,end,hidden) {
      const visible = plot.series.map((series,i)=>({series,i}))
        .filter(({series})=>!hidden.has(seriesId(plot,series.label)))
      const stamp = rows[detailIndex]?.seen
      model = {plot,rows,start,end,visible}
      const active = visible.flatMap(item=>item.series.values).some(Number.isFinite)
      find('h3').textContent = plot.title
      find('.db-unit').textContent = plot.unit
      card.classList.toggle('db-core',Boolean(plot.core))
      card.classList.toggle('db-compact',Boolean(plot.stat))
      find('.db-axes').hidden = !active || Boolean(plot.stat)
      find('.db-empty').hidden = active || plot.stat
      find('.db-empty').textContent = !visible.length && plot.series.length ? '所有序列已隐藏。' : plot.empty || '所选时段暂无采样'
      find('.db-value').hidden = !plot.stat
      legend.hidden = Boolean(plot.stat) || !plot.series.length
      if (plot.stat) {
        const i = plot.series[0].values.findLastIndex(Number.isFinite)
        find('.db-value').innerHTML = i<0 ? '<span class="muted">暂无采样</span>' :
          '<strong>'+unitText(plot.series[0].values[i],plot.unit)+'</strong><span>采样于 '+precise(rows[i].seen)+'</span>'
      }
      const latest = Math.max(0,rows.length-1)
      const legendData = plot.series.map((s,i) => {
        const values = s.values.filter(Number.isFinite)
        const sum = values.reduce((a,b)=>a+b,0)
        return {label:s.label,index:i,show:!hidden.has(seriesId(plot,s.label)),last:s.values[latest],
          stats:values.length?'最小 '+format(Math.min(...values))+' / 最大 '+format(Math.max(...values))+' / 平均 '+format(sum/values.length):'暂无采样'}
      })
      // Keep the legend buttons in place so refresh and toggles preserve keyboard focus.
      if (legendData.map(v=>v.label).join('\0') !== chartSignature) {
        legend.replaceChildren(...legendData.map(v => {
          const button = document.createElement('button')
          button.type = 'button'
          button.dataset.series = v.index
          button.style.setProperty('--series',seriesColor(v.label,v.index))
          button.innerHTML = '<i class="db-marker"></i><span>'+esc(v.label)+'</span><b></b>'
          return button
        }))
        chartSignature = legendData.map(v=>v.label).join('\0')
      }
      legendData.forEach(v => {
        const button = legend.children[v.index]
        button.setAttribute('aria-pressed',String(v.show))
        button.title = v.stats
        button.querySelector('b').textContent = plot.binary && Number.isFinite(v.last) ? display(v.last,plot) : format(v.last)
      })
      if (!active || plot.stat) return hide()
      const ticks = scale(plot,visible.flatMap(v=>v.series.values))
      const y = n => 193 - Math.max(0,n)/ticks.at(-1)*186
      const xt = timeTicks(start,end)
      find('.db-y').innerHTML = ticks.map((n,i)=>'<span style="top:'+y(n)/2+'%">'+
        (plot.binary ? (i?'运行':'停止') : abbreviate(n))+'</span>').join('')
      find('.db-x').innerHTML = xt.map(t=>'<span style="left:'+t.position+'%">'+t.label+'</span>').join('')
      find('.db-gridlines').innerHTML = ticks.map(n=>'<path d="M0 '+y(n)+'H1000"/>').join('')+
        xt.map(t=>'<path d="M'+(t.position*10)+' 0V200"/>').join('')
      find('.db-series').innerHTML = visible.map(({series,i})=>segments(series,rows,x,y).map(part => {
        const points = part.map(pair=>pair.map(n=>n.toFixed(2)).join(',')).join(' ')
        if (part.length === 1) return '<path class="db-point" stroke="'+seriesColor(series.label,i)+'" d="M'+points+'h.01"/>'
        return (visible.length===1&&!plot.binary?'<polygon fill="'+seriesColor(series.label,i)+'" points="'+part[0][0]+',193 '+points+' '+part.at(-1)[0]+',193"/>':'')+
          '<polyline stroke="'+seriesColor(series.label,i)+'" points="'+points+'"/>'
      }).join('')).join('')
      svg.setAttribute('aria-label',plot.title+'趋势，方向键查看采样')
      detailIndex = stamp === undefined ? -1 : nearest(rows,stamp)
      if (!tooltip.hidden && detailIndex >= 0) tip(detailIndex)
    }
    return {card,update,syncCursor}
  }

  function display(value,plot) {
    if (plot.binary && Number.isFinite(value)) return value===1?'运行中':'未运行'
    return unitText(value,plot.unit)
  }

  function mount(root, host, callbacks) {
    const state = {group:'all', range:1800, refresh:30, cols:3, instance:callbacks.instance || '', custom:null}
    let current = host, history = [], frameRange, request, requestKey = '', lastSeen = 0, lastSuccess = 0
    let plotsNow = new Map(), dialogKey = '', dialogPanel, dialogTrigger
    // The cumulative high-water mark can dwarf the current connection series.
    const hidden = new Set([seriesId({title:'会话连接',unit:'个'},'启动以来峰值')]), panels = new Map()
    root.innerHTML = '<div class="db-toolbar"><div class="db-heading"><h2>标准监控</h2><span id="db-state" role="status"></span></div>'+
      '<div class="db-controls"><label>实例<select id="db-instance"></select></label>'+
      '<div class="segmented db-quick" aria-label="快捷时间">'+quickRanges.map(([s,l])=>'<button type="button" data-quick="'+s+'" aria-pressed="'+(s===state.range)+'">'+l+'</button>').join('')+
      '<button type="button" data-quick="custom" aria-pressed="false">自定义</button></div>'+
      '<label><select id="db-range" aria-label="更多时段">'+ranges.map(([seconds,label])=>'<option value="'+seconds+'">最近 '+label+'</option>').join('')+'<option value="custom">自定义时段</option></select></label>'+
      '<label><select id="db-cols" aria-label="列数"><option value="3" selected>3 列</option><option value="2">2 列</option></select></label>'+
      '<label><select id="db-auto" aria-label="自动刷新"><option value="0">不自动刷新</option><option value="30">30 秒</option><option value="60">1 分钟</option><option value="300">5 分钟</option></select></label>'+
      '<button type="button" class="button" data-db="refresh">刷新</button><button type="button" class="button" data-db="fullscreen">全屏</button></div></div>'+
      '<form class="db-custom" hidden><label>开始<input type="datetime-local" step="1" required></label><label>结束<input type="datetime-local" step="1" required></label><button class="button primary">查询</button><span class="muted">最近 7 天内，最长 24 小时</span></form>'+
      '<div class="db-navigation"><div class="db-tabs" aria-label="指标分类">'+groups.map(([key,label]) =>
        '<button type="button" data-group="'+key+'" aria-pressed="'+(key===state.group)+'">'+label+'</button>').join('')+'</div>'+
      '<time class="db-updated" title="最近一次成功读取"></time></div>'+
      '<div class="db-body"><div class="db-coverage"></div><div class="db-kpis"></div><div class="db-message" role="status" hidden></div>'+
      '<div class="db-charts"></div></div>'+
      '<dialog class="db-dialog"><header><h2></h2><form method="dialog"><button class="button">关闭</button></form></header><div class="db-dialog-panel"></div></dialog>'
    const query = selector => root.querySelector(selector)
    const select = query('#db-instance'), range = query('#db-range'), auto = query('#db-auto'), colsSel = query('#db-cols')
    const custom = query('form.db-custom'), [from,to] = custom.querySelectorAll('input')
    const statsGrid = query('.db-kpis'), grid = query('.db-charts')
    const banner = query('.db-message'), dialog = query('dialog')
    range.value = String(state.range)
    auto.value = String(state.refresh)
    grid.dataset.cols = String(state.cols)

    const keyOf = plot => plot.title+'\0'+plot.unit
    const actions = {
      hover(ts, origin) {
        for (const panel of panels.values()) {
          if (panel.card !== origin) panel.syncCursor(ts)
        }
      },
      toggle(plot,index) {
        const key = seriesId(plot,plot.series[index].label)
        if (hidden.has(key)) hidden.delete(key)
        else hidden.add(key)
        paint()
      },
      zoom(start,end) {
        if (end-start < 60) return
        range.value = 'custom'
        syncQuick('custom')
        from.value = toInput(start)
        to.value = toInput(end)
        custom.hidden = false
        applyCustom()
      },
      expand(plot) {
        dialogKey = keyOf(plot)
        dialogTrigger = panels.get(dialogKey)?.card.querySelector('summary')
        dialogPanel = newPanel(actions,true)
        query('.db-dialog-panel').replaceChildren(dialogPanel.card)
        dialog.querySelector('h2').textContent = plot.title
        dialog.showModal()
        paintDialog()
      },
      csv(plot,rows) {
        const quote = value => {
          const text = String(value ?? '')
          return '"'+(/^[=+\-@\t\r]/.test(text) && typeof value!=='number'?"'":'')+text.replaceAll('"','""')+'"'
        }
        const lines = [['时间 (ISO 8601)',...plot.series.map(s=>s.label+(plot.unit?' ('+plot.unit+')':''))],...rows.map((row,i)=>
          [local(row.seen).toISOString(),...plot.series.map(s=>Number.isFinite(s.values[i])?s.values[i]:'')])]
        const href = URL.createObjectURL(new Blob(['\uFEFF'+lines.map(line=>line.map(quote).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}))
        const link = document.createElement('a')
        link.href = href
        link.download = plot.title+'.csv'
        link.click()
        setTimeout(()=>URL.revokeObjectURL(href),1000)
      }
    }

    function paintDialog() {
      const data = plotsNow.get(dialogKey)
      if (dialog.open && dialogPanel && data) dialogPanel.update(...data,hidden)
    }

    function syncHost(next) {
      current = next
      let instance = next.instances.find(item=>instanceId(item)===state.instance)
      if (!instance) instance = next.instances.find(item=>item.status) || next.instances[0]
      state.instance = instance ? instanceId(instance) : ''
      const options = next.instances.map(item=>'<option value="'+esc(instanceId(item))+'">'+esc(instanceName(item))+
        (item.error?'（采集失败）':'')+'</option>').join('')
      if (select.dataset.options !== options) {
        select.innerHTML = options
        select.dataset.options = options
      }
      select.value = state.instance
      select.disabled = true
      select.closest('label').hidden = true
      const [label,tone] = !online(next) ? ['Agent 离线',''] : instance ? instanceState(instance) : ['未发现 MySQL','']
      query('#db-state').innerHTML = badge(label,tone)
    }

    function message(text, tone = '') {
      banner.hidden = !text
      banner.textContent = text
      banner.dataset.tone = tone
    }

    function syncQuick(val) {
      root.querySelectorAll('[data-quick]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.quick === String(val))))
    }

    function paint() {
      if (!frameRange) return
      const [start,end] = frameRange
      const instance = current.instances.find(i=>instanceId(i)===state.instance)
      const instAll = instance ? samples(instance,history) : []
      const hostRows = [], instRows = [], rateRows = []
      history.forEach((row,i) => {
        if (row.seen>=start && row.seen<=end) hostRows.push({...row, previous:history[i-1]})
      })
      instAll.forEach((row,i) => {
        if (row.seen>=start && row.seen<=end) {
          instRows.push(row)
          rateRows.push(rates(row,instAll[i-1]))
        }
      })
      const valid = state.group==='basic'
        ? hostRows.filter(row=>Number.isFinite(row.memory?.percent) || Number.isFinite(row.cpu))
        : instRows.filter(row=>row.status)
      const gapCount = valid.filter((row,i)=>i>0 && row.seen-valid[i-1].seen>GAPS).length
      const coverage = query('.db-coverage')
      const zoneOffset = -local(end).getTimezoneOffset()
      const zone = 'UTC'+(zoneOffset>=0?'+':'−')+String(Math.floor(Math.abs(zoneOffset)/60)).padStart(2,'0')+':'+String(Math.abs(zoneOffset)%60).padStart(2,'0')
      const partial = valid.length && (valid[0].seen-start>GAPS || end-valid.at(-1).seen>GAPS || gapCount)
      coverage.innerHTML = '<span>'+ (valid.length ? '<b>'+valid.length+' 个有效采样</b>　'+precise(valid[0].seen)+' 至 '+precise(valid.at(-1).seen) : '此时段无有效采样')+
        (partial ? ' <span class="db-coverage-note">未采样区间留空</span>' : '')+'</span><span>'+zone+'　每分钟采集</span>'
      statsGrid.hidden = state.group!=='all' && state.group!=='db'
      if (!statsGrid.hidden) statsGrid.innerHTML = stats(instRows,rateRows).map(kpi =>
        '<article class="db-stat" data-tone="'+(kpi.tone||'')+'"><h3>'+kpi.label+'</h3><div><strong>'+format(kpi.values.at(-1))+
        '</strong><span>'+kpi.unit+'</span></div><small>'+kpi.note+'</small>'+spark(instRows,kpi.values,kpi.color)+'</article>').join('')
      const sections = [
        ['basic','基本指标',()=>hostPlots(hostRows),hostRows],
        ['db','数据库指标',()=>plots(instRows,'db',rateRows),instRows],
        ['innodb','InnoDB 存储引擎',()=>plots(instRows,'innodb',rateRows),instRows],
        ['myisam','MyISAM 存储引擎',()=>plots(instRows,'myisam',rateRows),instRows],
        ['replica','Replication',()=>plots(instRows,'replica',rateRows),instRows]
      ].filter(([k]) => state.group==='all' || state.group===k)
      const listKeys = new Set()
      plotsNow = new Map()
      if (!valid.length && !request) message(instance?.error && state.group!=='basic' ? '该实例采集失败，最近一次状态请见基本信息。' : '所选时段没有可用数据，可切换上方时间范围。')
      const nodes = []
      sections.forEach(([secKey,secTitle,make,rows]) => {
        if (state.group==='all') {
          let heading = grid.querySelector('[data-section-head="'+secKey+'"]')
          if (!heading) {
            heading = document.createElement('h3')
            heading.className = 'db-group-title'
            heading.dataset.sectionHead = secKey
            heading.textContent = secTitle
          }
          nodes.push(heading)
        }
        make().forEach(plot => {
          const key = keyOf(plot)
          listKeys.add(key)
          plotsNow.set(key,[plot,rows,start,end])
          if (!panels.has(key)) panels.set(key,newPanel(actions))
          const panel = panels.get(key)
          nodes.push(panel.card)
          panel.update(plot,rows,start,end,hidden)
        })
      })
      if (dialog.open && !listKeys.has(dialogKey)) dialog.close()
      for (const [key,panel] of panels) if (!listKeys.has(key)) {
        panel.card.remove()
        panels.delete(key)
      }
      grid.querySelectorAll('[data-section-head]').forEach(el => { if (!nodes.includes(el)) el.remove() })
      nodes.forEach((node,i)=>{if(grid.children[i]!==node) grid.insertBefore(node,grid.children[i]||null)})
      paintDialog()
    }

    function limits() {
      if (state.custom) return state.custom
      const end = Math.floor(Date.now()/1000)
      return [end-state.range,end]
    }

    async function refresh(force = false) {
      const [start,end] = limits(), key = start+':'+end
      if (request?.key === key) return request.promise
      if (!force && lastSuccess && (lastSeen===current.seen && end-frameRange?.[1]<30 ||
        state.custom && start===frameRange?.[0] && end===frameRange?.[1] && current.seen>end)) return
      request?.abort.abort()
      const abort = new AbortController()
      const pending = {abort,key,promise:null}
      requestKey = key
      request = pending
      if (!lastSuccess) message('正在读取历史数据…')
      // Re-query the boundary to include late reports and to retain the rate warm-up sample.
      const incremental = !state.custom && frameRange && end-start===frameRange[1]-frameRange[0] &&
        start>=frameRange[0] && end-frameRange[1]<=2*GAPS
      const queryStart = incremental ? Math.max(start,Math.min(end-1,frameRange[1])) : start
      const url = '/api/hosts?'+new URLSearchParams({id:current.id,start:queryStart,end})
      pending.promise = (async () => {
        try {
          const response = await fetch(url,{signal:abort.signal})
          if (!response.ok) {
            const error = await response.json().catch(()=>({}))
            throw Error(error.error || '读取监控数据失败。')
          }
          const data = await response.json()
          if (request!==pending || requestKey!==key || !root.isConnected) return
          if (incremental) {
            const merged = new Map(history.filter(row=>row.seen>=start-GAPS).map(row=>[row.seen,row]))
            data.forEach(row=>merged.set(row.seen,row))
            history = [...merged.values()].sort((a,b)=>a.seen-b.seen)
          } else history = data.sort((a,b)=>a.seen-b.seen)
          frameRange = [start,end]
          lastSeen = current.seen
          lastSuccess = Date.now()/1000
          query('.db-updated').textContent = '成功读取 '+clock(lastSuccess,true)
          message('')
          request = null
          paint()
        } catch(error) {
          if (abort.signal.aborted || !root.isConnected || request!==pending) return
          const detail = error.message === 'Failed to fetch' ? '网络请求失败。' : (error.message || '读取失败。')
          message((lastSuccess?'仍显示上次成功加载的数据。':'')+detail,'error')
        } finally {
          if(request===pending) request = null
        }
      })()
      return pending.promise
    }

    function applyCustom() {
      const start = new Date(from.value).getTime()/1000, end = new Date(to.value).getTime()/1000
      const now = Date.now()/1000
      if (!Number.isFinite(start) || !Number.isFinite(end) || end-start<60 || end-start>86400 ||
        start<now-604800-5 || end>now+5) {
        message('请选择最近 7 天内的有效时段，至少 1 分钟，最长 24 小时。','error')
        return
      }
      state.custom = [Math.floor(start),Math.floor(end)]
      refresh(true)
    }

    auto.addEventListener('change',() => {state.refresh=Number(auto.value); callbacks.schedule()})
    colsSel.addEventListener('change',() => {state.cols=Number(colsSel.value); grid.dataset.cols=String(state.cols)})
    select.addEventListener('change',()=>{ state.instance=select.value; syncHost(current); paint() })
    function pickRange(val) {
      range.value = String(val)
      syncQuick(val)
      custom.hidden = val !== 'custom'
      if (custom.hidden) {
        state.custom = null
        state.range = Number(val)
        refresh(true)
      } else {
        const [start,end] = frameRange || limits()
        from.value=toInput(start)
        to.value=toInput(end)
      }
    }
    range.addEventListener('change',()=>pickRange(range.value))
    custom.addEventListener('submit',event=>{event.preventDefault();applyCustom()})
    root.addEventListener('click',event=>{
      const qbtn = event.target.closest('button[data-quick]')
      if (qbtn) return pickRange(qbtn.dataset.quick)
      const tab=event.target.closest('button[data-group]')
      if (tab) {
        state.group=tab.dataset.group
        root.querySelectorAll('[data-group]').forEach(button=>button.setAttribute('aria-pressed',String(button===tab)))
        syncHost(current)
        paint()
      }
      const action=event.target.closest('button[data-db]')?.dataset.db
      if (action==='refresh') callbacks.refresh()
      if (action==='fullscreen') {
        if (root.classList.contains('db-fullscreen')) {
          root.classList.remove('db-fullscreen')
          fullscreenChange()
        } else if (document.fullscreenElement) document.exitFullscreen()
        else if (root.requestFullscreen) root.requestFullscreen().catch(fallbackFullscreen)
        else fallbackFullscreen()
      }
    })
    function fallbackFullscreen() { root.classList.add('db-fullscreen'); fullscreenChange() }
    function fullscreenChange() {
      query('[data-db=fullscreen]').textContent = document.fullscreenElement===root ||
        root.classList.contains('db-fullscreen')?'退出全屏':'全屏'
    }
    document.addEventListener('fullscreenchange',fullscreenChange)
    dialog.addEventListener('close',()=>{ dialogKey=''; dialogPanel=null; dialogTrigger?.focus() })
    syncHost(host)
    return {interval:()=>state.refresh, sync(next,force=false){syncHost(next);return refresh(force)},
      failed(){message(lastSuccess?'网络不可用，仍显示上次成功加载的数据。':'连接失败，请点击刷新重试。','error')},
      destroy(){request?.abort.abort();request=null;document.removeEventListener('fullscreenchange',fullscreenChange);if(dialog.open)dialog.close()}}
  }
  return {mount,samples,rates}
})()

