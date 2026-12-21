const byId = id => document.getElementById(id)
const esc = value => String(value ?? '—').replace(/[&<>"']/g, char => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[char])
const pct = value => Number.isFinite(value) ? value + '%' : '—'
const gib = value => Number.isFinite(value) ? (value / 1073741824).toFixed(1) + ' GiB' : '—'
const stamp = timestamp => new Date(timestamp * 1000).toLocaleString('zh-CN', {hour12:false})
const online = host => Date.now() / 1000 - host.seen < 180
const channels = instance => Array.isArray(instance.replication) ? instance.replication : []
const stoppedChannel = channel => channel.io === 'No' && channel.sql === 'No' &&
  [channel.io_errno, channel.sql_errno].every(code => code === 0 || code === '0')
function instanceState(instance) {
  if (instance.identity_error) return ['标识冲突','warn',instance.identity_error]
  if (instance.error) {
    const tip = /无法连接或登录/.test(instance.error)
      ? '采集账号未创建（请在 MySQL 中创建 monitor 监控账户）'
      : instance.error
    return ['采集失败','warn',tip]
  }
  if (instance.replication_error) return ['复制信息不可用','warn',instance.replication_error]
  if (channels(instance).some(c => (c.io !== 'Yes' || c.sql !== 'Yes') && !stoppedChannel(c))) return ['复制异常','warn']
  if (channels(instance).some(stoppedChannel)) return ['复制已停止','pause']
  return ['采集正常','ok']
}
const hasIssue = instance => instanceState(instance)[1] === 'warn'
const hasStopped = instance => instanceState(instance)[1] === 'pause'
const badge = (label, style = '', tip = '') =>
  '<span class="badge '+style+(tip?'" data-tip="'+esc(tip):'')+'">'+label+'</span>'
const hostStatus = host => online(host) ? badge('在线','ok') : badge('离线')
const meter = (value, label) => Number.isFinite(value)
  ? '<span class="meter"><progress'+(value>=90?' class="hot"':'')+' max="100" value="'+value+'" aria-label="'+label+'"></progress><span class="mono">'+pct(value)+'</span></span>'
  : '—'
const table = (headers, rows) => '<table><thead><tr>' + headers.map(h => '<th scope="col">'+h+'</th>').join('') +
  '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map((v,i) => '<td'+(i?' data-label="'+esc(headers[i])+'"':'')+'>'+v+'</td>').join('') + '</tr>').join('') + '</tbody></table>'
let hosts = [], selected = '', filter = 'all', loaded = false
let monitor = null, catalogRequest = null, refreshTimer
let assetView='instances', alertTab='active'
let alertData = {active: [], events: [], summary: {firing: 0, critical: 0, warning: 0}}
let hubResize
let hubMetric = 'cpu', hubWindow = 3600, hubChosen = null, hubSort = 'cpu', hubSeriesReq = null
let inspectFilter = 'all', inspectPollTimer = 0

function instanceId(instance) {
  return instance.uid || instance.server_uuid || String(instance.port || instance.sockets?.join(',') || instance.ports?.join(','))
}
function instanceName(instance) {
  return instance.port || instance.ports?.join(', ') || instance.sockets?.[0] || '本机实例'
}
const inventory=byId('inventory'), detail=byId('detail'), chosen=new Set()
const fields={alias:'实例别名',environment:'环境',business:'业务线',system:'所属系统',owner:'负责人',address:'连接 IP',tags:'标签',notes:'备注'}
const columns=['实例 / 地址','环境','业务线','角色','状态','MySQL','连接 / 上限','CPU','内存','数据盘','负责人','最后上报','操作']
let hidden=new Set([11]), fleet=[], order=-1, direction=1, page=0, lastScroll=0, screen='', inspector
const ep=i=>String(i.endpoint||i.port||i.ports?.[0]||i.sockets?.[0]||'')
const addr=({h,i})=>ep(i).startsWith('/')?h.hostname+' '+ep(i):(i.meta.address||h.ip||h.hostname)+':'+ep(i)
const label=({h,i})=>i.meta.alias||h.hostname
const join=values=>values.filter(Boolean).join(' · ')
const block=(title,html)=>`<section class="panel"><div class="panel-head"><h2>${title}</h2></div>${html}</section>`
const rowsTable=(names,rows)=>rows.length?'<div class="scroll">'+table(names,rows)+'</div>':'<p class="empty">暂无记录</p>'
const kv=values=>'<dl class="kv">'+Object.entries(values).map(([k,v])=>v&&typeof v==='object'&&'rawLabel' in v
  ? `<div><dt>${v.rawLabel}</dt><dd>${esc(v.val||'—')}</dd></div>`
  : `<div><dt>${esc(k)}</dt><dd>${esc(v||'—')}</dd></div>`).join('')+'</dl>'
const btn=(action,name,cls='')=>`<button class="button ${cls}" data-act="${esc(action)}">${name}</button>`
const nodeLink=(r,tab='overview')=>'#instance/'+encodeURIComponent(r.i.uid)+'/'+tab
const toast=document.createElement('div')
toast.className='toast';toast.hidden=true;toast.role='status';document.body.append(toast)
let toastTimer
function say(text){
  toast.textContent=text;toast.hidden=false;clearTimeout(toastTimer)
  toastTimer=setTimeout(()=>toast.hidden=true,3500)
}
async function api(url,body){
  const res=await fetch(url,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})
  const data=await res.json()
  if(!res.ok)throw Error(data.error||'请求失败')
  return data
}
function upstream(c){
  const matches=fleet.filter(({h,i})=>c.uuid&&i.server_uuid?c.uuid===i.server_uuid:
    c.source&&[h.hostname,h.ip,i.meta.address,...(h.addresses||[])].includes(c.source)&&Number(c.port)===Number(ep(i)))
  return matches.length===1?matches[0]:null
}
function catalog(){
  fleet=hosts.flatMap(h=>h.instances.map(i=>{
    const state=online(h)?instanceState(i):['Agent 离线','']
    return {h,i,state,level:({ok:0,pause:1,warn:2}[state[1]]??3),children:[]}
  }))
  for(const r of fleet){
    for(const c of channels(r.i))upstream(c)?.children.push({r,c})
  }
  for(const r of fleet){
    r.role=channels(r.i).length?(r.children.length?'级联中继':'从库'):r.children.length?'主库':
      Array.isArray(r.i.replication)&&!r.i.error?'单机':'角色待确认'
  }
}
function options(id,name,values){
  const el=byId(id),value=el.value
  const html=`<option value="">全部${name}</option>`+[...new Set(values.filter(Boolean))].sort().map(v=>`<option>${esc(v)}</option>`).join('')
  if(el.innerHTML!==html){el.innerHTML=html;el.value=values.includes(value)?value:''}
}
function overview(){
  const counts=[0,1,2,3].map(l=>fleet.filter(r=>r.level===l).length)
  const on=hosts.filter(online).length
  const tiles=[['all','MySQL 实例',fleet.length,'M4 6v12a8 3 0 0 0 16 0V6M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0M4 12a8 3 0 0 0 16 0'],
    ['hosts','在线主机',on+'<small> / '+hosts.length+'</small>','M3 4h18v7H3zM3 14h18v6H3zM7 7h1M7 17h1'],
    ['ok','采集正常',counts[0],'M3 12h4l3-8 4 16 3-8h4'],
    ['issues','需要排查',counts[2],'M12 3 2 20h20L12 3M12 9v4m0 3v.1'],
    ['stopped','复制停止',counts[1],'M9 8v8m6-8v8M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0']]
  tiles.push(['offline','离线实例',counts[3],'M5 5l14 14M9 3a9 9 0 0 1 12 11M3 9a9 9 0 0 0 12 11'])
  const html=tiles.map(([id,name,n,d])=>`<button data-jump="${id}"><svg viewBox="0 0 24 24" class="icon"><path d="${d}"/></svg><span>${name}<strong>${n}</strong></span></button>`).join('')
  if(byId('summary').innerHTML!==html)byId('summary').innerHTML=html
  options('env','环境',fleet.map(r=>r.i.meta.environment))
  options('biz','业务线',fleet.map(r=>r.i.meta.business))
  options('role','角色',fleet.map(r=>r.role))
  showList()
}
function disk({h,i}){
  return h.disks?.filter(d=>i.datadir&&(d.path==='/'||i.datadir.startsWith(d.path+'/'))).sort((a,b)=>b.path.length-a.path.length)[0]?.percent
}
function showList(){
  const hostMode=assetView==='hosts',query=byId('search').value.toLowerCase().trim()
  const level={ok:0,stopped:1,issues:2,offline:3}[filter]
  const match=r=>[r.h.hostname,r.h.ip,addr(r),r.h.hostname+':'+ep(r.i),r.i.version,...Object.values(r.i.meta),...(r.h.addresses||[]),...(r.i.sockets||[])].some(v=>String(v||'').toLowerCase().includes(query))
  const list=fleet.filter(r=>(level==null||r.level===level)&&match(r)&&
    (!byId('env').value||byId('env').value===r.i.meta.environment)&&(!byId('biz').value||byId('biz').value===r.i.meta.business)&&(!byId('role').value||byId('role').value===r.role))
  const key=r=>[label(r),r.i.meta.environment,r.i.meta.business,r.role,r.level,r.i.version,r.i.status?.Threads_connected,r.h.cpu,r.h.memory?.percent,disk(r),r.i.meta.owner,r.h.seen][order]
  const sort=byId('asset-sort').value
  list.sort((a,b)=>(order>=0?direction*String(key(a)??'').localeCompare(String(key(b)??''),'zh-CN',{numeric:true}):sort==='recent'?b.h.seen-a.h.seen:sort==='attention'?b.level-a.level:0)||label(a).localeCompare(label(b)))
  const visible=hostMode?hosts.filter(h=>list.some(r=>r.h===h)||(!h.instances.length&&(!byId('env').value&&!byId('biz').value&&!byId('role').value)&&(level==null||level===3&&!online(h))&&[h.ip,h.hostname].some(v=>v?.toLowerCase().includes(query)))):list
  const pages=Math.max(1,Math.ceil(visible.length/25))
  page=Math.min(page,pages-1)
  const slice=visible.slice(page*25,page*25+25)
  byId('host-title').textContent=hostMode?'数据库主机':'实例列表'
  byId('filters').firstElementChild.textContent=hostMode?'全部主机':'全部实例'
  for(const b of inventory.querySelectorAll('[data-filter]'))b.setAttribute('aria-pressed',b.dataset.filter===filter)
  for(const b of inventory.querySelectorAll('[data-asset-view]'))b.setAttribute('aria-pressed',b.dataset.assetView===assetView)
  for(const id of ['columns','batch','asset-sort'])byId(id).hidden=hostMode
  const cols=columns.map((_,i)=>i).filter(i=>!hidden.has(i))
  const titles=hostMode?['主机名','IP','状态','实例数','CPU','内存','根盘','Agent','最后上报','操作']:cols.map(n=>n===12?'操作':`<button data-order="${n}">${columns[n]} ${n===order?(direction>0?'↑':'↓'):''}</button>`)
  const data=hostMode?slice.map(h=>[`<a href="#host/${encodeURIComponent(h.id)}">${esc(h.hostname)}</a>`,esc(h.ip),hostStatus(h),h.instances.length,meter(h.cpu,'CPU'),meter(h.memory?.percent,'内存'),meter(h.disks?.find(d=>d.path==='/')?.percent,'根盘'),esc(h.agent_version),stamp(h.seen),`<div class="ops">${btn('delhost/'+h.id,'移除')}</div>`]):
    slice.map(r=>{
      const {h,i,state}=r,m=i.meta
      const identity=i.uid?`<input type="checkbox" aria-label="选择 ${esc(addr(r))}" data-uid="${esc(i.uid)}" ${chosen.has(i.uid)?'checked':''}><a href="${nodeLink(r)}"><b>${esc(label(r))}</b><small>${esc(addr(r))}</small></a>`:esc(addr(r))
      const cells=[`<div class="identity">${identity}</div>`,m.environment?badge(esc(m.environment),m.environment==='生产'?'pause':'blue'):'—',esc(m.business||'—'),r.role,badge(...state),esc(i.version),esc(i.status?.Threads_connected)+' / '+esc(i.max_connections),meter(h.cpu,'CPU'),meter(h.memory?.percent,'内存'),meter(disk(r),'数据盘'),esc(m.owner||'—'),stamp(h.seen),i.uid?`<div class="ops"><a href="${nodeLink(r,'monitor')}">监控</a><a href="${nodeLink(r,'slow')}">慢日志</a>${btn('edit/'+i.uid,'编辑')}</div>`:'请核验身份']
      return cols.map(n=>cells[n])
    })
  const html=data.length?table(titles,data):'<p class="empty">'+(hosts.length?'没有符合条件的资产。':'暂无主机，请先接入 Linux Agent。')+'</p>'
  const target=byId('hosts')
  if(target._signature!==html){
    target._signature=html
    target.innerHTML=html
    target.querySelectorAll('tbody tr').forEach(row=>Array.from(row.cells).forEach((td,i)=>td.dataset.label=hostMode?titles[i]:columns[cols[i]]))
  }
  byId('count').innerHTML=`共 ${visible.length} ${hostMode?'台主机':'个实例'} <span>${btn('prev','上一页')}　${page+1} / ${pages}　${btn('next','下一页')}</span>`
  byId('batch').disabled=!chosen.size
  byId('batch').textContent='批量编辑'+(chosen.size?' ('+chosen.size+')':'')
}
function edit(ids){
  const row=fleet.find(r=>r.i.uid===ids[0])
  if(!row)return
  const dialog=document.createElement('dialog')
  const batch=ids.length>1
  dialog.className='meta'
  dialog.innerHTML=`<form><div class="panel-head"><h2>${batch?'批量编辑 '+ids.length+' 个实例':esc(addr(row))}</h2>${btn('close','关闭')}</div>
    <div class="fields">${Object.entries(fields).filter(([k])=>!batch||!['alias','address','notes'].includes(k)).map(([k,v])=>
    `<label>${v}<input name="${k}" value="${esc(batch?'':row.i.meta[k]||'')}" ${k==='environment'?'list="env-list"':''}></label>`).join('')}</div>
    <datalist id="env-list"><option>生产</option><option>测试</option><option>预发布</option><option>开发</option></datalist>
    <div class="panel-head"><span role="status">${batch?'仅更新非空字段':'仅保存到平台台账'}</span><button class="button primary">保存</button></div></form>`
  document.body.append(dialog)
  dialog.querySelector('[data-act]').onclick=e=>{e.preventDefault();dialog.close()}
  dialog.onclose=()=>dialog.remove()
  dialog.querySelector('form').onsubmit=async e=>{
    e.preventDefault()
    const metadata=Object.fromEntries([...new FormData(e.target)].map(([k,v])=>[k,v.trim()]).filter(([,v])=>!batch||v))
    try{await api('/api/metadata',{ids,metadata});chosen.clear();dialog.close();say('已保存业务信息');await load(true)}
    catch(err){dialog.querySelector('[role=status]').textContent=err.message}
  }
  dialog.showModal()
}
const tabs={overview:'基本信息',monitor:'监控指标',slow:'慢日志',sessions:'实时会话',locks:'锁等待分析',space:'空间分析',params:'参数巡检',terminal:'SQL 终端'}
if(document.body.dataset.role==='reader')delete tabs.terminal
const fmt=n=>n==null?'—':Number(n).toLocaleString('zh-CN',{maximumFractionDigits:3})
const size=n=>n==null?'—':Number(n)>=1073741824?gib(Number(n)):fmt(Number(n)/1048576)+' MiB'
function topology(r,errors){
  const causes={1045:'认证失败',1062:'唯一键冲突',1032:'目标行缺失',1236:'源日志读取失败',1146:'表不存在',2003:'连接失败',1213:'死锁'}
  const errorText=code=>!Number(code)?'—':esc(code)+' '+(causes[code]||'请核对实例错误日志')
  const problems=(errors||[]).filter(e=>Number(e.io)||Number(e.sql))
  const summary=problems.length?rowsTable(['快照通道','I/O 错误','SQL 错误'],problems.map(e=>[esc(e.channel||'默认'),errorText(e.io),errorText(e.sql)])):''

  const node=x=>`<a class="node" href="${nodeLink(x)}">${esc(label(x))}<small>${esc(addr(x))}</small></a>`
  const ups=channels(r.i).map(c=>upstream(c)?node(upstream(c)):`<span class="node">${esc(c.source)}:${esc(c.port)}<small>未匹配资产</small></span>`)
  const lines=[...channels(r.i).map(c=>['上游',c,upstream(c)]),...r.children.map(x=>['下游',x.c,x.r])]
  const graph=`<div class="topo"><div>${ups.join('')||'未发现上游'}</div><div>${node(r)}</div><div>${r.children.map(x=>node(x.r)).join('')||'未发现下游'}</div></div>`
  return block('复制拓扑',graph+summary+(lines.length?rowsTable(['方向','节点','通道','I/O','SQL','延迟','错误码'],lines.map(([side,c,x])=>[side,esc(x?addr(x):c.source),esc(c.name),esc(c.io),esc(c.sql),c.io==='Yes'&&c.sql==='Yes'&&c.lag!=null?esc(c.lag)+' 秒':'未知',esc(c.io_errno)+' / '+esc(c.sql_errno)])):'<p class="empty">仅展示已发现的复制关系，未接入的下游可能不可见。</p>'))
}
function basic(r,v={},errors){
  const {h,i}=r
  const bp=Number(v.innodb_buffer_pool_size||i.buffer_pool_size)
  const gtid=v.gtid_mode||i.gtid_mode
  const gtidText=gtid?((gtid==='ON'||gtid==='ON_PERMISSIVE')?'已开启 ('+gtid+')':'未开启 ('+gtid+')'):'—'
  const slowOn=v.slow_query_log||i.slow_query_log
  const slowTag=slowOn?((String(slowOn).toUpperCase()==='ON'||String(slowOn)==='1')
    ?' <span style="color:var(--green);font-weight:600">(ON)</span>'
    :' <span style="color:var(--red);font-weight:600">(OFF)</span>'):''
  const slowFile=v.slow_query_log_file||i.slow_query_log_file
  const slowTime=v.long_query_time||i.long_query_time
  const infoHead=`<div class="panel-head"><h2>实例信息</h2><span class="muted">最近上报 ${esc(stamp(h.seen))}</span></div>`
  return `<section class="panel">${infoHead}${kv({
    '主机名':h.hostname,
    '连接地址':addr(r),
    'MySQL 版本':i.version,
    '实例角色':r.role,
    '主机规格':[h.cpu_cores&&h.cpu_cores+' 核',h.memory?.total&&gib(h.memory.total)].filter(Boolean).join(' / ')||'—',
    'Buffer Pool':bp>0?size(bp):'—',
    '连接数':(i.status?.Threads_connected??'—')+' / '+(i.max_connections??'—'),
    '数据目录':v.datadir||i.datadir,
    '慢日志':{rawLabel:'慢日志'+slowTag,val:slowFile},
    '慢日志阈值':slowTime?Number(slowTime)+' 秒':'—',
    'GTID 模式':gtidText,
    '默认字符集':v.character_set_server||i.charset
  })}</section>`+topology(r,errors)
}
function parameters(r,v,onlyRisk=false){
  const pool=Number(v.innodb_buffer_pool_size),ram=r.h.memory?.total
  const replica=['从库','级联中继'].includes(r.role)
  const iso=v.transaction_isolation||v.tx_isolation
  const packet=Number(v.max_allowed_packet)
  const rules=[
    ['innodb_buffer_pool_size',pool>0?size(pool):v.innodb_buffer_pool_size,ram?pool>ram*.8||r.h.instances.length>1:null,'单实例超过物理内存 80% 或多实例共享时，核对总分配和系统预留'],
    ['innodb_file_per_table',v.innodb_file_per_table,v.innodb_file_per_table!=null?v.innodb_file_per_table!=='ON':null,'建议开启独立表空间，否则 DROP/OPTIMIZE 表无法向系统回收磁盘'],
    ['innodb_flush_log_at_trx_commit',v.innodb_flush_log_at_trx_commit,v.innodb_flush_log_at_trx_commit!=='1','生产通常取 1，其他值需要评估崩溃丢事务风险'],
    ['sync_binlog',v.sync_binlog,v.sync_binlog!=='1','启用 binlog 时建议 1，评估持久性与 I/O 成本'],
    ['character_set_server',v.character_set_server,v.character_set_server!=null?!String(v.character_set_server).toLowerCase().startsWith('utf8mb4'):null,'建议 utf8mb4，避免 4 字节字符（如 Emoji）写入截断或报错'],
    ['transaction_isolation',iso,iso!=null?false:null,'默认 REPEATABLE-READ（含间隙锁）；高并发写热点场景可评估 READ-COMMITTED'],
    ['max_connections',v.max_connections,r.i.status?.Threads_connected>=Number(v.max_connections)*.8,'使用率超过 80% 时复核连接池和内存预算'],
    ['wait_timeout',v.wait_timeout,v.wait_timeout!=null?Number(v.wait_timeout)>28800:null,'空闲连接超时过长易堆积僵尸连接，建议结合应用连接池控制在 600–28800 秒'],
    ['max_allowed_packet',packet>0?size(packet):v.max_allowed_packet,packet>0?packet<16777216:null,'低于 16 MiB 时大批量写入或长 SQL/复制包可能触发 Packet too large'],
    ['long_query_time',v.long_query_time,Number(v.long_query_time)>2,'高于 2 秒可能遗漏短慢查询，结合业务目标调整'],
    ['slow_query_log',v.slow_query_log,v.slow_query_log!=='ON','关闭时无法采集新的慢日志'],
    ['binlog_format',v.binlog_format,v.binlog_format!=='ROW','建议 ROW，结合复制及订阅要求核对'],
    ['binlog_row_image',v.binlog_row_image,v.binlog_row_image!=null?v.binlog_row_image!=='FULL':null,'建议使用 FULL 以保证主从复制、闪回及增量订阅完整性'],
    ['log_bin',v.log_bin,v.log_bin!=='ON','关闭会影响复制和时间点恢复'],
    ...['read_only','super_read_only'].map(k=>[k,v[k],replica&&v[k]!=='ON','从库建议开启，避免业务误写']),
    ['innodb_lock_wait_timeout',v.innodb_lock_wait_timeout,Number(v.innodb_lock_wait_timeout)>50,'超过 50 秒时复核应用等待预算'],
    ['performance_schema',v.performance_schema,v.performance_schema!=='ON','关闭时无法采集 MDL 锁、未用索引审计与部分 8.0 锁等待信息'],
    ['gtid_mode',v.gtid_mode,v.gtid_mode!=='ON','高可用场景核对 GTID 切换要求']]
  const riskCount=rules.filter(([,val,risk])=>val!=null&&risk===true).length
  const okCount=rules.filter(([,val,risk])=>val!=null&&risk===false).length
  const shown=onlyRisk?rules.filter(([,val,risk])=>val!=null&&risk===true):rules
  const head=`<div class="panel-head"><h2>生产参考基线 · 仅供复核</h2><div class="flex">${badge('正常 '+okCount,'ok')} ${riskCount?badge('需复核 '+riskCount,'pause'):''}<label><input id="params-only-risk" type="checkbox"${onlyRisk?' checked':''}> 只看需复核</label></div></div>`
  return `<section class="panel">${head}${shown.length?rowsTable(['参数','当前值','判断','参考依据与影响'],shown.map(([k,val,risk,note])=>[esc(k),esc(val),val==null||risk==null?'未知':risk?badge('需复核','pause'):badge('未见风险','ok'),note])):'<p class="empty">当前未发现需复核的参数项。</p>'}</section>`
}
function space(data){
  const schemas=data.schemas||[],tables=data.tables||[],total=schemas.reduce((n,s)=>n+ +s.data_bytes+ +s.index_bytes,0)
  const fold=(title,meta,body,open=false)=>`<details class="panel space-fold"${open?' open':''}><summary class="panel-head space-fold-head"><h2>${title}</h2><div class="flex">${meta}<span class="space-fold-arrow" aria-hidden="true"></span></div></summary><div class="space-fold-body">${body}</div></details>`
  const fragCell=t=>{
    const free=+t.data_free||0,tot=(+t.data_length||0)+(+t.index_length||0)+free
    const rate=tot?Math.round(100*free/tot):0
    return size(free)+(rate>=30&&free>=104857600?' '+badge('碎片 '+rate+'%','pause'):rate>0?' ('+rate+'%)':'')
  }
  const hasHealth=Array.isArray(data.no_pk)||Array.isArray(data.non_innodb)
  const noPk=data.no_pk||[],nonInno=data.non_innodb||[],unused=data.unused_indexes||[]
  const healthMeta=(noPk.length?badge('无主键表 '+noPk.length,'warn'):badge('无主键表 0','ok'))+' '+(nonInno.length?badge('非 InnoDB 表 '+nonInno.length,'pause'):badge('全部为 InnoDB','ok'))
  const healthBlock=!hasHealth?'':fold(
    '表结构健康体检 · 无主键表与非 InnoDB 表',
    healthMeta,
    (noPk.length?rowsTable(['问题类型','库名','表名','引擎','估算行数','表大小'],noPk.map(t=>[badge('无主键','warn','InnoDB 无主键易引发主从延迟与隐藏行锁竞争'),esc(t.table_schema),esc(t.table_name),esc(t.engine),fmt(t.table_rows),size(t.total_bytes)])):'')+
    (nonInno.length?rowsTable(['问题类型','库名','表名','引擎','估算行数','表大小'],nonInno.map(t=>[badge('非 InnoDB','pause','不支持事务或表级锁，建议评估迁移至 InnoDB'),esc(t.table_schema),esc(t.table_name),esc(t.engine),fmt(t.table_rows),size(t.total_bytes)])):'')+
    (!noPk.length&&!nonInno.length?'<p class="empty">所有业务表均具备主键且使用 InnoDB 引擎。</p>':'')
  )
  const unusedBlock=!Array.isArray(data.unused_indexes)?'':fold(
    '未用二级索引 Top 30 · 启动至今读写均为 0（按表索引大小排序）',
    unused.length?badge('闲置索引 '+unused.length,'pause'):badge('无闲置索引','ok'),
    unused.length
      ? '<p class="muted" style="margin:0 0 8px">以下索引自实例启动以来读写次数均为 0，清理前请核对是否为唯一约束或低频报表查询使用。</p>'+
        rowsTable(['库名','表名','索引名','表估算行数','表数据大小','表索引总大小'],unused.map(u=>[esc(u.object_schema),esc(u.object_name),esc(u.index_name),fmt(u.table_rows),size(u.data_length),size(u.index_length)]))
      : '<p class="empty">未发现完全未使用的闲置二级索引。</p>'
  )
  return fold(
      '可见库合计 '+size(total),
      `<span class="muted">${schemas.length} 个库</span>`,
      rowsTable(['库名','表数','数据','索引','占比'],schemas.map(s=>[esc(s.table_schema),fmt(s.tables_count),size(s.data_bytes),size(s.index_bytes),meter(total?Math.round(1000*(+s.data_bytes+ +s.index_bytes)/total)/10:0,'容量占比')])),
      true
    )+
    fold(
      '大表 Top 20 · 空闲空间可能由表空间共享',
      `<span class="muted">${tables.length} 张表</span>`,
      rowsTable(['库名','表名','引擎','估算行数','数据','索引','空闲 / 碎片率','索引占比'],tables.map(t=>[esc(t.table_schema),esc(t.table_name),esc(t.engine),fmt(t.table_rows),size(t.data_length),size(t.index_length),fragCell(t),pct(Math.round(100*t.index_length/Math.max(1,+t.index_length+ +t.data_length)))]))
    )+
    healthBlock+unusedBlock
}
function sessionData(data,locks){
  const tx=data.transactions||[]
  const grid=(name,list,labels,keys)=>block(name,rowsTable(labels,list.map(row=>keys.map(k=>esc(row[k])))))
  const transactions=grid('活跃事务',tx,['事务','连接','状态','持续 / 秒','锁定行','修改行','SQL'],['trx_id','trx_mysql_thread_id','trx_state','age_seconds','trx_rows_locked','trx_rows_modified','statement_text'])
  if(!locks)return block('当前会话',`<div class="panel-head"><label><input id="awake" type="checkbox" checked> 隐藏 Sleep</label><input type="search" id="session-search" placeholder="用户、来源或 SQL"></div><div id="processes"></div>`)+transactions
  const waits=data.waits||[],dead=data.deadlock
  const trace=(id,visited=[])=>{
    if(visited.includes(id))return '循环等待'
    const t=tx.find(x=>x.trx_id===id),parent=waits.find(w=>w.waiting===id)
    return (parent?trace(parent.blocking,[...visited,id])+' → ':'')+(t?'连接 '+t.trx_mysql_thread_id:'事务 '+id)
  }
  return block('行锁阻塞链 · 阻塞方 → 等待方',rowsTable(['阻塞路径','对象','索引','锁模式'],waits.map(w=>[esc(trace(w.blocking)+' → '+(tx.find(t=>t.trx_id===w.waiting)?.trx_mysql_thread_id||w.waiting)),esc(w.object_name),esc(w.index_name),esc(w.lock_mode)])))+
    grid('元数据锁 · 等待与关联持有者',data.mdl||[],['库','对象','类型','状态','连接'],['object_schema','object_name','lock_type','lock_status','processlist_id'])+
    block('最近一次死锁',dead?kv({'时间':dead.time,'连接':dead.threads?.join(', '),'事务':dead.transactions?.join(', '),'回滚序号':dead.victim}):'<p class="empty">无可用死锁摘要</p>')+transactions
}
function inspectPage(r,tab){
  const kind=tab==='params'?'overview':tab
  const live=['sessions','locks'].includes(tab)
  const allowed=document.body.dataset.role!=='reader'&&online(r.h)&&r.h.features?.includes('inspect_v2')
  const token=inspector={r}
  byId('body').innerHTML=`<div class="inspect"><h2>${tabs[tab]}</h2><span id="inspection-status" role="status"></span>
    ${allowed?(live?'<label><input id="repeat" type="checkbox"> 每 15 秒刷新</label>':'')+btn('inspect','刷新诊断','primary'):document.body.dataset.role==='reader'?'<span>只读账号 · 仅展示快照</span>':'<span>仅展示快照 · 请确认 Agent 2.0 在线</span>'}</div><div id="results"></div>`
  const status=byId('inspection-status'),control=detail.querySelector('[data-act=inspect]')
  function paint(data,prev){
    const target=byId('results')
    const view=token.r
    if(data)status.textContent='快照 '+stamp(data.captured)
    target.innerHTML=(data?.notes||[]).map(n=>`<p class="empty warn">${esc(n)}</p>`).join('')+
      (tab==='overview'?basic(view,data?.variables,data?.replica_errors):!data?'<p class="panel empty">暂无诊断快照。点击刷新诊断，由本机 Agent 执行只读查询。</p>':
      tab==='params'?parameters(view,data.variables,!!token.onlyRisk):tab==='space'?space(data):sessionData(data,tab==='locks'))
    if(!data)return
    if(tab==='params'){
      const box=byId('params-only-risk')
      if(box)box.onchange=()=>{token.onlyRisk=box.checked;paint(data,prev)}
    }
    if(tab==='sessions'){
      const draw=()=>{
        const q=byId('session-search').value.toLowerCase()
        const list=(data.processes||[]).filter(p=>(!byId('awake').checked||p.command!=='Sleep')&&Object.values(p).join(' ').toLowerCase().includes(q))
        byId('processes').innerHTML=rowsTable(['ID','用户','来源','库','命令','秒','状态','SQL'],list.map(p=>['id','user','host','db','command','time','state','statement_text'].map(k=>esc(p[k]))))
      }
      byId('session-search').value=token.search||''
      byId('awake').checked=token.awake??true
      byId('session-search').oninput=byId('awake').onchange=()=>{token.search=byId('session-search').value;token.awake=byId('awake').checked;draw()}
      draw()
    }
  }
  async function read(run){
    if(token.busy||inspector!==token)return
    token.busy=true
    if(control)control.disabled=true
    try{
      if(run){
        const current=token.r
        let job=await api('/api/slow',{action:kind,host:current.h.id,instance:ep(current.i),uid:current.i.uid})
        while(['queued','running'].includes(job.state)){
          status.textContent=job.stage
          await new Promise(resolve=>setTimeout(resolve,950))
          if(inspector!==token)return
          job=await api('/api/slow?id='+job.id)
        }
        if(job.state!=='done')throw Error(job.result?.error||job.stage)
      }
      const {snapshots}=await api('/api/slow?'+new URLSearchParams({snapshot:kind,uid:r.i.uid}))
      if(inspector!==token)return
      token.data=snapshots[0]?.result
      paint(token.data,snapshots[1]?.result)
    }catch(e){status.textContent=e.message}
    finally{token.busy=false;if(control)control.disabled=false}
  }
  if(tab==='overview')token.sync=()=>paint(token.data)
  if(control)control.onclick=()=>read(true)
  if(byId('repeat'))byId('repeat').onchange=e=>{
    clearInterval(token.timer)
    if(e.target.checked){
      read(true)
      token.timer=setInterval(()=>{if(!document.hidden)read(true)},15000)
    }
  }
  paint();read(false)
}
function updateAlertBadge(){
  const badgeEl=byId('alert-badge')
  const count=alertData.summary?.firing||0
  badgeEl.hidden=!count
  badgeEl.textContent=count>99?'99+':String(count)
}
let dashSort='disk', homeExtra={inspect:null,backup:null,ts:0}
function svgRing(percent, colorVar){
  const p=Number.isFinite(percent)?Math.min(100,Math.max(0,percent)):0
  const r=17, circ=2*Math.PI*r, off=circ*(1-p/100)
  return `<span class="ops-ring" aria-hidden="true"><svg viewBox="0 0 44 44"><circle class="track" cx="22" cy="22" r="${r}"/><circle class="arc" cx="22" cy="22" r="${r}" stroke="var(${colorVar})" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}"/></svg></span>`
}
function resourceRow(r){
  const st=r.i.status||{},c=st.Threads_connected,m=r.i.max_connections
  const connPct=Number.isFinite(c)&&Number.isFinite(m)&&m>0?Math.round(1000*c/m)/10:NaN
  const rr=st.Innodb_buffer_pool_read_requests,rd=st.Innodb_buffer_pool_reads
  const hit=Number.isFinite(rr)&&rr>0&&Number.isFinite(rd)?Math.round(10000*(1-rd/rr))/100:NaN
  return {r,cpu:r.h.cpu,mem:r.h.memory?.percent,disk:disk(r),connPct,connText:`${c??'—'} / ${m??'—'}`,run:st.Threads_running,hit}
}
function renderRanks(){
  const metrics={disk:'数据盘',connPct:'连接',mem:'内存',cpu:'CPU'}
  const top=fleet.filter(r=>online(r.h)).map(resourceRow).filter(x=>Number.isFinite(x[dashSort]))
    .sort((a,b)=>b[dashSort]-a[dashSort]).slice(0,5)
  const ranks=top.map(x=>{
    const {r}=x,v=x[dashSort],name=esc(label(r))
    const tone=v>=90?'--red-mark':v>=80?'--warn-mark':'--accent-fill'
    return `<a class="ops-rank-row" href="${r.i.uid?nodeLink(r,'monitor'):'#instances'}">
      <span class="ops-rank-name"><b>${name}</b><small>${esc(addr(r))}</small></span>
      <span class="ops-bar"><i style="width:${Math.min(100,Math.max(0,v))}%;background:var(${tone})"></i></span>
      <span class="ops-rank-val">${pct(v)}</span></a>`
  }).join('')
  const card=byId('resource-top')
  if(!card)return
  card.innerHTML=`<div class="ops-card-head"><h2>资源使用率 <span>TOP 5</span></h2><div class="ops-mini-tabs" aria-label="排行指标">${Object.entries(metrics).map(([k,v])=>`<button type="button" data-rank="${k}" aria-pressed="${k===dashSort}">${v}</button>`).join('')}</div></div>
    ${ranks||'<div class="ops-calm">在线实例暂无该指标</div>'}`
  card.onclick=e=>{
    const key=e.target.dataset.rank
    if(key&&key!==dashSort){dashSort=key;renderRanks();card.querySelector('[aria-pressed=true]')?.focus({preventScroll:true})}
  }
}
function fetchHomeExtra(){
  if(Date.now()-homeExtra.ts<25000)return
  homeExtra.ts=Date.now()
  Promise.allSettled([api('/api/inspect/summary'), api('/api/backup')]).then(([ins,bk])=>{
    let changed=false
    if(ins.status==='fulfilled'&&ins.value){homeExtra.inspect=ins.value;changed=true}
    if(bk.status==='fulfilled'&&bk.value){homeExtra.backup=bk.value;changed=true}
    if(changed&&selected==='home')renderDashboard(true)
  })
}
function renderDashboard(fromExtra=false){
  const box=byId('dashboard')
  const onlineHosts=hosts.filter(online)
  const onlineHostCnt=onlineHosts.length
  const normalInst=fleet.filter(r=>r.state[1]==='ok').length
  const issueInst=fleet.filter(r=>r.level!==0)
  const active=alertData.active||[]
  const firing=active.length, crit=alertData.summary?.critical||0, warn=Math.max(0,firing-crit)
  const onlineRate=hosts.length?Math.round(onlineHostCnt*1000/hosts.length)/10:0
  const cpuVals=onlineHosts.map(h=>h.cpu).filter(Number.isFinite)
  const avgCpu=cpuVals.length?Math.round(cpuVals.reduce((a,b)=>a+b,0)/cpuVals.length*10)/10:NaN
  const totalCores=onlineHosts.reduce((s,h)=>s+(Number(h.cpu_cores)||0),0)
  const allRows=fleet.filter(r=>online(r.h)).map(resourceRow)
  const maxDiskRow=allRows.filter(x=>Number.isFinite(x.disk)).sort((a,b)=>b.disk-a.disk)[0]
  const maxConnRow=allRows.filter(x=>Number.isFinite(x.connPct)).sort((a,b)=>b.connPct-a.connPct)[0]
  const upgradable=hosts.filter(canUpgrade).length

  const kpis=`<div class="ops-kpis">
    <a class="ops-kpi" data-hosts href="#instances">
      <div class="ops-kpi-meta"><span class="ops-kpi-label">主机在线</span><div class="ops-kpi-num"><strong>${onlineHostCnt}/${hosts.length}</strong><span>${hosts.length?onlineRate+'%':'—'}</span></div></div>
      ${svgRing(onlineRate, onlineRate>=100?'--green-mark':'--warn-mark')}
    </a>
    <a class="ops-kpi" href="#alerts">
      <div class="ops-kpi-meta"><span class="ops-kpi-label">当前告警</span><div class="ops-kpi-num"><strong class="${crit?'is-red':firing?'is-warn':''}">${alertData.failed?'—':firing}</strong><span>${alertData.failed?'读取失败':`严重 ${crit} · 警告 ${warn}`}</span></div></div>
      <span class="ops-shield ${crit?'is-red':firing?'':'is-ok'}" aria-hidden="true"><svg class="icon" viewBox="0 0 24 24"><path d="M12 3 4 6v6c0 5 3.5 8.5 8 9 4.5-.5 8-4 8-9V6l-8-3Z"/><path d="${firing?'M12 8v4m0 4h.01':'m9 12 2 2 4-4'}"/></svg></span>
    </a>
    <a class="ops-kpi" href="#monitor-hub">
      <div class="ops-kpi-meta"><span class="ops-kpi-label">集群平均 CPU</span><div class="ops-kpi-num"><strong>${Number.isFinite(avgCpu)?avgCpu+'%':'—'}</strong><span>${totalCores?totalCores+' 核':'在线主机'}</span></div></div>
      ${svgRing(avgCpu, avgCpu>=80?'--red-mark':avgCpu>=60?'--warn-mark':'--accent-fill')}
    </a>
    <a class="ops-kpi" href="${maxDiskRow?.r.i.uid?nodeLink(maxDiskRow.r,'monitor'):'#monitor-hub'}">
      <div class="ops-kpi-meta"><span class="ops-kpi-label">数据盘最高水位</span><div class="ops-kpi-num"><strong class="${(maxDiskRow?.disk||0)>=90?'is-red':(maxDiskRow?.disk||0)>=80?'is-warn':''}">${maxDiskRow?pct(maxDiskRow.disk):'—'}</strong><span>${maxDiskRow?esc(label(maxDiskRow.r)):'暂无数据'}</span></div></div>
      ${svgRing(maxDiskRow?.disk, (maxDiskRow?.disk||0)>=90?'--red-mark':(maxDiskRow?.disk||0)>=80?'--warn-mark':'--accent-fill')}
    </a>
  </div>`

  const quick=`<div class="ops-quick">
    <span class="ops-quick-label">快速操作</span>
    <a href="#instances"><svg class="icon" viewBox="0 0 24 24"><ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12a8 3 0 0 0 16 0V6"/></svg>实例管理</a>
    <a href="#monitor-hub"><svg class="icon" viewBox="0 0 24 24"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg>监控中心</a>
    <a href="#inspect-hub"><svg class="icon" viewBox="0 0 24 24"><path d="M12 3 4 6v6c0 5 3.5 8.5 8 9 4.5-.5 8-4 8-9V6l-8-3Z"/></svg>智能巡检</a>
    <a href="#backup"><svg class="icon" viewBox="0 0 24 24"><path d="M4 7v10c0 2 3.6 3.5 8 3.5s8-1.5 8-3.5V7"/><ellipse cx="12" cy="7" rx="8" ry="3"/></svg>备份管理</a>
    <a href="#agent"><svg class="icon" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="m8 10 2.5 2L8 14m4.5 0H16"/></svg>Agent 管理</a>
    <a href="#settings"><svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>系统设置</a>
  </div>`

  const insSum=homeExtra.inspect?.summary
  const insTotal=insSum?(insSum.critical+insSum.warning+insSum.info):null
  const bkRep=homeExtra.backup?.report
  const bkDone=bkRep?((bkRep.today_success||0)+(bkRep.today_failed||0)):null

  const modules=`<div class="ops-modules">
    <article class="ops-mod">
      <div class="ops-mod-head"><a class="ops-mod-title" href="#instances"><svg class="icon" viewBox="0 0 24 24"><ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12a8 3 0 0 0 16 0V6"/></svg>实例管理</a><span class="ops-mod-stat">${fleet.length} 台实例</span></div>
      <div class="ops-mod-desc">采集正常 ${normalInst} · 需关注 ${issueInst.length} · 离线 ${fleet.filter(r=>!online(r.h)).length}</div>
      <div class="ops-mod-links"><a href="#instances">全部实例</a><a data-hosts href="#instances">主机视图</a><a href="#agent">接入服务器</a></div>
    </article>
    <article class="ops-mod">
      <div class="ops-mod-head"><a class="ops-mod-title" href="#monitor-hub"><svg class="icon" viewBox="0 0 24 24"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg>监控中心</a><span class="ops-mod-stat">${onlineHostCnt} 台在线</span></div>
      <div class="ops-mod-desc">连接最高 ${maxConnRow?pct(maxConnRow.connPct):'—'} · 数据盘最高 ${maxDiskRow?pct(maxDiskRow.disk):'—'}</div>
      <div class="ops-mod-links"><a href="#monitor-hub">多实例对比</a><a href="#monitor-hub">负载排行</a></div>
    </article>
    <article class="ops-mod">
      <div class="ops-mod-head"><a class="ops-mod-title" href="#alerts"><svg class="icon" viewBox="0 0 24 24"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>告警中心</a><span class="ops-mod-stat ${crit?'is-red':firing?'is-alert':''}">${firing?firing+' 条触发':'运行正常'}</span></div>
      <div class="ops-mod-desc">${firing?`严重 ${crit} · 警告 ${warn}`:'当前无活跃告警，7 条内置规则持续评估中'}</div>
      <div class="ops-mod-links"><a href="#alerts">活跃告警</a><a href="#alerts">历史事件</a><a href="#settings">阈值设置</a></div>
    </article>
    <article class="ops-mod">
      <div class="ops-mod-head"><a class="ops-mod-title" href="#inspect-hub"><svg class="icon" viewBox="0 0 24 24"><path d="M12 3 4 6v6c0 5 3.5 8.5 8 9 4.5-.5 8-4 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/></svg>智能巡检</a><span class="ops-mod-stat ${insSum?.critical?'is-red':''}">${insTotal!=null?insTotal+' 项发现':'查看汇总'}</span></div>
      <div class="ops-mod-desc">${insSum?`严重 ${insSum.critical} · 警告 ${insSum.warning} · 建议 ${insSum.info}`:'汇总参数基线、无主键表、未用索引与主从风险'}</div>
      <div class="ops-mod-links"><a href="#inspect-hub">风险清单</a><a href="#inspect-hub">全量巡检</a></div>
    </article>
    <article class="ops-mod">
      <div class="ops-mod-head"><a class="ops-mod-title" href="#backup"><svg class="icon" viewBox="0 0 24 24"><path d="M4 7v10c0 2 3.6 3.5 8 3.5s8-1.5 8-3.5V7"/><ellipse cx="12" cy="7" rx="8" ry="3"/></svg>备份管理</a><span class="ops-mod-stat ${bkRep?.today_failed?'is-red':''}">${bkRep?`今日 ${bkRep.today_success||0}/${bkDone}`:'查看概览'}</span></div>
      <div class="ops-mod-desc">${bkRep?`已启用计划 ${bkRep.enabled_plans||0} · 近 7 天成功率 ${bkRep.success_rate_7d!=null?bkRep.success_rate_7d+'%':'—'}`:'NAS 三道防呆校验 · mysqldump 流式压缩直写'}</div>
      <div class="ops-mod-links"><a href="#backup">备份概览</a><a href="#backup">备份计划</a><a href="#backup">备份日志</a></div>
    </article>
    <article class="ops-mod">
      <div class="ops-mod-head"><a class="ops-mod-title" href="#agent"><svg class="icon" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="m8 10 2.5 2L8 14m4.5 0H16"/></svg>Agent 与平台</a><span class="ops-mod-stat">${agentVersion?'v'+esc(agentVersion):'—'}</span></div>
      <div class="ops-mod-desc">在线 ${onlineHostCnt}/${hosts.length} · ${upgradable?'可升级 '+upgradable+' 台':'全部已为最新版本'}</div>
      <div class="ops-mod-links"><a href="#agent">Agent 管理</a><a href="#settings">系统设置</a><a href="#users">用户管理</a></div>
    </article>
  </div>`

  const alertRows=active.slice(0,5).map(a=>`<a class="ops-alert-row" href="${a.uid?'#instance/'+encodeURIComponent(a.uid)+'/overview':'#alerts'}" title="${esc(stamp(a.first_at))}">
    <span class="ops-alert-main"><b>${esc(a.rule_name)}</b><small>${esc(a.target)} · ${esc(a.value)}</small></span>
    <span class="ops-tag ${a.severity==='critical'?'crit':'warn'}">${a.severity==='critical'?'严重':'警告'}</span></a>`).join('')

  const aside=`<div class="ops-aside">
    <section class="ops-card">
      <div class="ops-card-head"><h2>最近告警事件 <span>(${firing})</span></h2><a href="#alerts">告警中心</a></div>
      ${alertData.failed?'<div class="ops-calm">告警读取失败，请刷新</div>':alertRows||'<div class="ops-calm">暂无触发中的告警</div>'}
    </section>
    <section id="resource-top" class="ops-card"></section>
  </div>`

  box.innerHTML=`<div class="pagehead"><h1>工作台</h1><div class="flex"><a class="button" href="#settings">告警设置</a><a class="button primary" href="#agent">+ 接入服务器</a></div></div>
    ${kpis}${quick}<div class="ops-layout">${modules}${aside}</div>`
  renderRanks()
  box.querySelectorAll('a[href="#instances"]').forEach(a=>a.onclick=()=>{
    reset();assetView=a.hasAttribute('data-hosts')?'hosts':'instances';page=lastScroll=0
  })
  if(!fromExtra)fetchHomeExtra()
}
function renderAlerts(){
  const box=byId('alerts')
  if(alertData.failed){box.innerHTML='<div class="pagehead"><h1>告警中心</h1></div><p class="empty warn">告警读取失败，请刷新</p>';return}
  const {active=[],events=[],summary={firing:0,critical:0,warning:0}}=alertData
  const tabsBar=`<div class="tabs" style="margin-bottom:12px">
    <button type="button" class="tab" data-alert-tab="active" aria-pressed="${alertTab==='active'}">当前活跃告警 (${active.length})</button>
    <button type="button" class="tab" data-alert-tab="events" aria-pressed="${alertTab==='events'}">历史告警记录 (${events.length})</button>
  </div>`
  const body=alertTab==='active'
    ? (active.length
        ? rowsTable(['状态','级别','目标实例','规则','当前值','详情','首次触发','最近命中'],active.map(a=>[
            badge('触发中','warn'),
            badge(a.severity==='critical'?'严重':'警告',a.severity==='critical'?'warn':'pause'),
            a.uid?`<a href="#instance/${esc(a.uid)}/overview">${esc(a.target)}</a>`:esc(a.target),
            esc(a.rule_name),esc(a.value),esc(a.message),esc(stamp(a.first_at)),esc(stamp(a.last_at))
          ]))
        : '<p class="empty">当前没有触发中的告警。</p>')
    : (events.length
        ? rowsTable(['时间','动作','级别','目标实例','规则','当前值','详情','钉钉推送'],events.map(ev=>[
            esc(stamp(ev.created)),
            ev.action==='firing'?badge('触发','warn'):badge('已恢复','ok'),
            badge(ev.severity==='critical'?'严重':'警告',ev.severity==='critical'?'warn':'pause'),
            ev.uid?`<a href="#instance/${esc(ev.uid)}/overview">${esc(ev.target)}</a>`:esc(ev.target),
            esc(ev.rule_name),esc(ev.value),esc(ev.message),
            ev.notified?badge('已发送','ok'):'<span class="muted">未推送</span>'
          ]))
        : '<p class="empty">最近 30 天内暂无历史告警事件。</p>')
  box.innerHTML=`<div class="pagehead"><h1>告警中心</h1><div class="flex">${badge('触发中 '+summary.firing,summary.firing?'warn':'ok')} ${summary.critical?badge('严重 '+summary.critical,'warn'):''} ${summary.warning?badge('警告 '+summary.warning,'pause'):''}<a class="button primary" href="#settings">通知与阈值设置</a></div></div>`+
    `<section class="panel">${tabsBar}${body}</section>`
  box.querySelectorAll('[data-alert-tab]').forEach(btnEl=>{
    btnEl.onclick=()=>{alertTab=btnEl.dataset.alertTab;renderAlerts()}
  })
}
async function renderSettings(force=false){
  const box=byId('settings')
  if(!force&&box.dataset.ready==='1')return
  box.innerHTML='<div class="pagehead"><h1>系统设置</h1></div><section class="panel"><p class="empty">正在读取配置…</p></section>'
  try{
    const cfg=await api('/api/settings')
    box.innerHTML=`<div class="pagehead"><h1>系统设置</h1></div>
    <form id="settings-form" class="settings-grid">
      <section class="panel">
        <div class="panel-head"><h2>钉钉告警通知</h2></div>
        <div class="set-form">
          <label class="set-field full set-check"><input type="checkbox" name="dingtalk_enabled"${cfg.dingtalk_enabled?' checked':''}> 启用钉钉群机器人告警推送</label>
          <label class="set-field full">Webhook 地址<input type="password" autocomplete="off" name="dingtalk_webhook" value="${esc(cfg.dingtalk_webhook||'')}" placeholder="https://oapi.dingtalk.com/robot/send?access_token=..." spellcheck="false"></label>
          <label class="set-field full">加签密钥 Secret（选填，安全设置为“加签”时填写）<input type="password" name="dingtalk_secret" value="${esc(cfg.dingtalk_secret||'')}" placeholder="SEC..." autocomplete="off"></label>
          <label class="set-field">静默开始时间（选填）<input type="text" name="silent_start" value="${esc(cfg.silent_start||'')}" placeholder="01:00" maxlength="5"></label>
          <label class="set-field">静默结束时间（选填）<input type="text" name="silent_end" value="${esc(cfg.silent_end||'')}" placeholder="05:00" maxlength="5"></label>
          <div class="set-field full"><span class="set-hint">仅在告警首次触发或恢复正常时各推送一次，避免刷屏。</span></div>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>内置告警阈值与数据保留</h2></div>
        <div class="set-form">
          <label class="set-field">主机离线判定（分钟）<input type="number" name="offline_minutes" min="1" max="1440" value="${cfg.offline_minutes}" required></label>
          <label class="set-field">连续命中防抖次数<input type="number" name="consecutive" min="1" max="10" value="${cfg.consecutive}" required></label>
          <label class="set-field">连接使用率告警阈值（%）<input type="number" name="conn_pct" min="1" max="100" value="${cfg.conn_pct}" required></label>
          <label class="set-field">磁盘使用率告警阈值（%）<input type="number" name="disk_pct" min="1" max="100" value="${cfg.disk_pct}" required></label>
          <label class="set-field">复制延迟告警阈值（秒）<input type="number" name="repl_lag_sec" min="1" max="86400" value="${cfg.repl_lag_sec}" required></label>
          <label class="set-field">单周期死锁增量阈值（次）<input type="number" name="deadlock_delta" min="1" max="10000" value="${cfg.deadlock_delta}" required></label>
          <label class="set-field full">监控样本保留天数（1–30 天）<input type="number" name="retention_days" min="1" max="30" value="${cfg.retention_days}" required></label>
          <div class="set-field full"><span class="set-hint">内置规则还包括：实例采集失败（严重）、主从复制中断（严重）。</span></div>
        </div>
      </section>
      <div class="panel flex settings-actions">
        <button type="submit" class="button primary">保存设置</button>
        <button type="button" class="button" id="btn-test-dingtalk">发送测试消息</button>
        <span id="settings-status" class="muted" role="status"></span>
      </div>
    </form>`
    box.dataset.ready='1'
    const form=byId('settings-form'), st=byId('settings-status')
    const collect=()=>{
      const fd=new FormData(form)
      return {
        dingtalk_enabled: form.querySelector('[name=dingtalk_enabled]').checked,
        dingtalk_webhook: fd.get('dingtalk_webhook').trim(),
        dingtalk_secret: fd.get('dingtalk_secret').trim(),
        silent_start: fd.get('silent_start').trim(),
        silent_end: fd.get('silent_end').trim(),
        offline_minutes: Number(fd.get('offline_minutes')),
        consecutive: Number(fd.get('consecutive')),
        conn_pct: Number(fd.get('conn_pct')),
        disk_pct: Number(fd.get('disk_pct')),
        repl_lag_sec: Number(fd.get('repl_lag_sec')),
        deadlock_delta: Number(fd.get('deadlock_delta')),
        retention_days: Number(fd.get('retention_days')),
      }
    }
    form.onsubmit=async e=>{
      e.preventDefault()
      st.textContent='正在保存…'
      try{
        await api('/api/settings',collect())
        st.textContent='已保存'
        say('系统设置已保存')
      }catch(err){st.textContent=err.message;say(err.message)}
    }
    byId('btn-test-dingtalk').onclick=async ()=>{
      st.textContent='正在发送测试消息…'
      try{
        const d=collect()
        const res=await api('/api/settings/test-dingtalk',{dingtalk_webhook:d.dingtalk_webhook,dingtalk_secret:d.dingtalk_secret})
        st.textContent=res.message||'发送成功'
        say(res.message||'测试消息已发送')
      }catch(err){st.textContent=err.message;say(err.message)}
    }
  }catch(err){
    box.innerHTML=`<div class="pagehead"><h1>系统设置</h1></div><section class="panel"><p class="empty warn">${esc(err.message)}</p></section>`
  }
}
const HUB_COLORS=['#2563eb','#059669','#7c3aed','#d97706','#0891b2']
const HUB_METRICS={
  cpu:{label:'CPU 使用率',unit:'%',val:(s)=>s.cpu},
  mem:{label:'内存使用率',unit:'%',val:(s)=>s.memory?.percent},
  conn:{label:'总连接数',unit:'',val:(s,inst)=>inst?.status?.Threads_connected},
  qps:{label:'QPS (次/秒)',unit:'/s',rate:(a,b,dt)=>{const x=a?.status?.Questions,y=b?.status?.Questions;return(Number.isFinite(x)&&Number.isFinite(y)&&y>=x&&dt>0)?(y-x)/dt:NaN}},
  io:{label:'磁盘吞吐 (MiB/s)',unit:'MiB/s',rate:(a,b,dt)=>{
    const sum=o=>Object.values(o||{}).reduce((n,v)=>n+(Number(v)||0),0)
    const x=sum(a?.system?.diskRead)+sum(a?.system?.diskWrite),y=sum(b?.system?.diskRead)+sum(b?.system?.diskWrite)
    return(y>=x&&dt>0)?(y-x)/dt/1048576:NaN
  }}
}
function drawHubChart(container,seriesList,metric){
  const W=Math.max(270,container.clientWidth-32),H=260,L=metric.unit==="MiB/s"?90:54,R=24,T=16,B=28,pw=W-L-R,ph=H-T-B
  const allPts=seriesList.flatMap(s=>s.points)
  if(!allPts.length){container.innerHTML='<p class="empty">所选时间范围内暂无可用监控样本。</p>';return}
  let minT=Infinity,maxT=-Infinity,maxV=0
  for(const p of allPts){if(p.t<minT)minT=p.t;if(p.t>maxT)maxT=p.t;if(p.v>maxV)maxV=p.v}
  if(maxT<=minT)maxT=minT+60
  if(metric.unit==='%')maxV=Math.max(5,Math.ceil(maxV/5)*5)
  else maxV=maxV<=0?1:maxV*1.15
  const sx=t=>L+((t-minT)/(maxT-minT))*pw
  const sy=v=>T+ph-(Math.max(0,v)/maxV)*ph
  const grid=[0,0.25,0.5,0.75,1].map(f=>{
    const y=T+ph*(1-f),v=maxV*f
    const lbl=v>=100?Math.round(v):v.toFixed(1)
    return `<line x1="${L}" y1="${y}" x2="${W-R}" y2="${y}" stroke="var(--grid)" stroke-width="1"/><text x="${L-6}" y="${y+4}" text-anchor="end" fill="var(--quiet)" font-size="11">${lbl}${metric.unit}</text>`
  }).join('')
  const xTicks=(W<550?[0,0.5,1]:[0,0.25,0.5,0.75,1]).map(f=>{
    const t=Math.round(minT+(maxT-minT)*f),x=sx(t)
    const lbl=new Date(t*1000).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'})
    return `<text x="${x}" y="${H-6}" text-anchor="middle" fill="var(--quiet)" font-size="11">${lbl}</text>`
  }).join('')
  const lines=seriesList.map(s=>{
    if(s.points.length<2)return ''
    const d=s.points.map((p,idx)=>(idx?'L':'M')+sx(p.t).toFixed(1)+','+sy(p.v).toFixed(1)).join(' ')
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`
  }).join('')
  container.innerHTML=`<div class="hub-chart-wrap"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}${xTicks}${lines}<line id="hub-cross" x1="0" y1="${T}" x2="0" y2="${T+ph}" stroke="var(--accent)" stroke-dasharray="3 3" stroke-width="1" hidden/></svg><div class="hub-tip" id="hub-tip" hidden></div></div>`
  const svg=container.querySelector('svg'),cross=container.querySelector('#hub-cross'),tip=container.querySelector('#hub-tip')
  svg.onmousemove=e=>{
    const rect=svg.getBoundingClientRect()
    const rx=(e.clientX-rect.left)/rect.width*W
    if(rx<L||rx>W-R){cross.setAttribute('hidden','');tip.hidden=true;return}
    const targetT=minT+((rx-L)/pw)*(maxT-minT)
    cross.setAttribute('x1',rx.toFixed(1));cross.setAttribute('x2',rx.toFixed(1));cross.removeAttribute('hidden')
    const rows=seriesList.map(s=>{
      let best=null,dist=Infinity
      for(const p of s.points){const d=Math.abs(p.t-targetT);if(d<dist){dist=d;best=p}}
      const valText=best?(best.v>=100?Math.round(best.v):best.v.toFixed(2))+metric.unit:'—'
      return `<div class="hub-tip-row"><span class="hub-tip-name"><span class="hub-dot" style="background:${s.color}"></span>${esc(s.name)}</span><b>${valText}</b></div>`
    }).join('')
    tip.innerHTML=`<div class="muted">${new Date(targetT*1000).toLocaleTimeString('zh-CN',{hour12:false})}</div>${rows}`
    tip.style.right=rx>W/2?'auto':'12px'
    tip.style.left=rx>W/2?'12px':'auto'
    tip.hidden=false
  }
  svg.onmouseleave=()=>{cross.setAttribute('hidden','');tip.hidden=true}
}
async function loadHubSeries(){
  const chartBox=byId('hub-chart')
  if(!chartBox)return
  const targets=fleet.filter(r=>hubChosen.has(r.i.uid)).slice(0,5)
  if(!targets.length){chartBox.innerHTML='<p class="empty">请至少勾选 1 个实例进行对比。</p>';return}
  chartBox.innerHTML='<p class="empty">正在加载对比曲线…</p>'
  const req=hubSeriesReq={}
  const end=Math.floor(Date.now()/1000),start=end-hubWindow
  const metric=HUB_METRICS[hubMetric]||HUB_METRICS.cpu
  try{
    const byHost=new Map()
    await Promise.all([...new Set(targets.map(r=>r.h.id))].map(async hid=>{
      byHost.set(hid,await api('/api/hosts?'+new URLSearchParams({id:hid,start,end})))
    }))
    if(hubSeriesReq!==req)return
    const series=targets.map((r,idx)=>{
      const samples=byHost.get(r.h.id)||[]
      const pts=[]
      for(let k=0;k<samples.length;k++){
        const cur=samples[k]
        const matchInst=x=>(r.i.uid&&x.uid)?x.uid===r.i.uid:(r.i.port!=null&&String(x.port)===String(r.i.port))
        const inst=(cur.instances||[]).find(matchInst)
        let v=NaN
        if(metric.val)v=metric.val(cur,inst)??NaN
        else if(metric.rate&&k>0){
          const prev=samples[k-1]
          const pinst=(prev.instances||[]).find(matchInst)
          const dt=cur.seen-prev.seen
          v=metric.rate(hubMetric==='io'?prev:pinst,hubMetric==='io'?cur:inst,dt)
        }
        if(Number.isFinite(v)&&v>=0&&cur.seen>=start)pts.push({t:cur.seen,v})
      }
      return {name:label(r),color:HUB_COLORS[idx%HUB_COLORS.length],points:pts}
    })
    if(!chartBox.isConnected)return
    hubResize?.disconnect()
    hubResize=new ResizeObserver(()=>drawHubChart(chartBox,series,metric))
    hubResize.observe(chartBox)
  }catch(e){if(hubSeriesReq===req)chartBox.innerHTML=`<p class="empty warn">${esc(e.message)}</p>`}
}
function renderMonitorHub(){
  hubResize?.disconnect()
  const box=byId('monitor-hub')
  const valid=fleet.filter(r=>r.i.uid)
  if(!hubChosen){hubChosen=new Set(valid.filter(r=>online(r.h)).slice(0,4).map(r=>r.i.uid))}
  hubChosen=new Set(valid.filter(r=>hubChosen.has(r.i.uid)).map(r=>r.i.uid))
  const chosenList=[...hubChosen].map((uid,idx)=>{
    const r=valid.find(x=>x.i.uid===uid)
    return r?`<span class="hub-chip"><i style="background:${HUB_COLORS[idx%HUB_COLORS.length]}"></i><b>${esc(label(r))}</b><button type="button" data-hub-rm="${esc(uid)}" aria-label="移除 ${esc(label(r))}">×</button></span>`:''
  }).join('')
  const metricBtns=Object.entries(HUB_METRICS).map(([k,m])=>`<button type="button" data-hub-metric="${k}" aria-pressed="${k===hubMetric}">${m.label}</button>`).join('')
  const winBtns=[[900,'15分'],[3600,'1小时'],[21600,'6小时'],[86400,'24小时']].map(([v,l])=>`<button type="button" data-hub-win="${v}" aria-pressed="${v===hubWindow}">${l}</button>`).join('')

  const rankRows=valid.map(resourceRow)
  const sortKey={cpu:x=>x.cpu??-1,mem:x=>x.mem??-1,disk:x=>x.disk??-1,conn:x=>x.connPct??-1,run:x=>x.run??-1}[hubSort]||(x=>x.cpu??-1)
  rankRows.sort((a,b)=>sortKey(b)-sortKey(a))
  const sortedValid=[...valid].sort((a,b)=>label(a).localeCompare(label(b)))

  box.innerHTML=`<div class="pagehead"><h1>监控中心</h1><span class="muted">已选 ${hubChosen.size} / 5 个实例叠加对比</span></div>
    <section class="panel" style="margin-bottom:16px">
      <div class="panel-head">
        <div class="segmented" role="group" aria-label="对比指标">${metricBtns}</div>
        <div class="segmented" role="group" aria-label="时间范围">${winBtns}</div>
      </div>
      <div class="hub-picker-bar">
        <div class="hub-chips">${chosenList||'<span class="muted">未选择实例，请从右侧添加或在下方排行勾选</span>'}</div>
        <div class="hub-picker-actions">
          <details class="hub-drop" id="hub-drop">
            <summary class="button">+ 选择实例（${valid.length}）</summary>
            <div class="hub-drop-panel">
              <input type="search" id="hub-drop-q" placeholder="搜索主机名、IP 或端口…" autocomplete="off">
              <div class="hub-drop-list" id="hub-drop-list"></div>
            </div>
          </details>
          <button type="button" class="button" id="hub-top5">选当前 Top 5</button>
          <button type="button" class="button" id="hub-clear"${hubChosen.size?'':' disabled'}>清空</button>
        </div>
      </div>
      <div id="hub-chart"></div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>全量实例负载排行</h2>
        <select id="hub-sort" aria-label="排行维度">
          <option value="cpu"${hubSort==='cpu'?' selected':''}>按 CPU 降序</option>
          <option value="mem"${hubSort==='mem'?' selected':''}>按内存降序</option>
          <option value="disk"${hubSort==='disk'?' selected':''}>按数据盘降序</option>
          <option value="conn"${hubSort==='conn'?' selected':''}>按连接使用率降序</option>
          <option value="run"${hubSort==='run'?' selected':''}>按活跃线程降序</option>
        </select>
      </div>
      ${rowsTable(['实例','地址','状态','CPU','内存','数据盘','连接 / 上限','活跃线程','BP 命中率','操作'],rankRows.map(x=>{
        const picked=hubChosen.has(x.r.i.uid)
        return [
          `<a href="${nodeLink(x.r,'monitor')}"><b>${esc(label(x.r))}</b></a>`,
          esc(addr(x.r)),badge(...x.r.state),meter(x.cpu,'CPU'),meter(x.mem,'内存'),meter(x.disk,'数据盘'),
          `${esc(x.connText)}${Number.isFinite(x.connPct)?' ('+x.connPct+'%)':''}`,
          esc(x.run??'—'),Number.isFinite(x.hit)?x.hit.toFixed(2)+'%':'—',
          `<div class="ops"><button type="button" data-hub-toggle="${esc(x.r.i.uid)}">${picked?'移出对比':'加入对比'}</button><a href="${nodeLink(x.r,'monitor')}">详情</a></div>`
        ]
      }))}
    </section>`

  const renderDropList=(q='')=>{
    const kw=q.trim().toLowerCase()
    const matched=sortedValid.filter(r=>!kw||label(r).toLowerCase().includes(kw)||addr(r).toLowerCase().includes(kw))
    const listEl=byId('hub-drop-list')
    if(!listEl)return
    listEl.innerHTML=matched.length?matched.map(r=>{
      const uid=r.i.uid, checked=hubChosen.has(uid)
      return `<label class="hub-drop-item"><input type="checkbox" data-hub-uid="${esc(uid)}"${checked?' checked':''}><span><b>${esc(label(r))}</b><small>${esc(addr(r))}</small></span>${online(r.h)?'':'<em>离线</em>'}</label>`
    }).join(''):'<div class="ops-calm">无匹配实例</div>'
    listEl.querySelectorAll('[data-hub-uid]').forEach(cb=>cb.onchange=()=>{
      if(cb.checked){
        if(hubChosen.size>=5){cb.checked=false;say('最多同时对比 5 个实例');return}
        hubChosen.add(cb.dataset.hubUid)
      }else hubChosen.delete(cb.dataset.hubUid)
      renderMonitorHub()
    })
  }
  renderDropList()
  const drop=byId('hub-drop'), qInput=byId('hub-drop-q')
  drop.ontoggle=()=>{if(drop.open)setTimeout(()=>qInput?.focus(),0)}
  qInput.oninput=()=>renderDropList(qInput.value)

  box.querySelectorAll('[data-hub-metric]').forEach(b=>b.onclick=()=>{hubMetric=b.dataset.hubMetric;renderMonitorHub()})
  box.querySelectorAll('[data-hub-win]').forEach(b=>b.onclick=()=>{hubWindow=Number(b.dataset.hubWin);renderMonitorHub()})
  box.querySelectorAll('[data-hub-rm]').forEach(b=>b.onclick=()=>{hubChosen.delete(b.dataset.hubRm);renderMonitorHub()})
  box.querySelectorAll('[data-hub-toggle]').forEach(b=>b.onclick=()=>{
    const uid=b.dataset.hubToggle
    if(hubChosen.has(uid))hubChosen.delete(uid)
    else{
      if(hubChosen.size>=5){say('最多同时对比 5 个实例');return}
      hubChosen.add(uid)
    }
    renderMonitorHub()
  })
  byId('hub-top5').onclick=()=>{
    const keyMap={cpu:x=>x.cpu??-1,mem:x=>x.mem??-1,conn:x=>x.connPct??-1,qps:x=>x.run??-1,io:x=>x.disk??-1}
    const fn=keyMap[hubMetric]||sortKey
    const top5=valid.filter(r=>online(r.h)).map(resourceRow).sort((a,b)=>fn(b)-fn(a)).slice(0,5)
    hubChosen=new Set(top5.map(x=>x.r.i.uid))
    renderMonitorHub()
  }
  byId('hub-clear').onclick=()=>{hubChosen.clear();renderMonitorHub()}
  byId('hub-sort').onchange=e=>{hubSort=e.target.value;renderMonitorHub()}
  loadHubSeries()
}
let inspectReqId=0
async function renderInspectHub(){
  clearTimeout(inspectPollTimer)
  const req=++inspectReqId
  const box=byId('inspect-hub')
  try{
    const data=await api('/api/inspect/summary')
    if(req!==inspectReqId||selected.split('/')[0]!=='inspect-hub')return
    const s=data.summary||{instances:0,critical:0,warning:0,info:0}
    const job=data.job||{}
    const list=(data.findings||[]).filter(f=>inspectFilter==='all'||f.severity===inspectFilter)
    const prog=job.running
      ? `<div class="hub-progress"><div>正在排队执行全量巡检（${job.done} / ${job.total}）· 当前：<b>${esc(job.current||'准备中')}</b></div><progress max="${Math.max(1,job.total)}" value="${job.done}"></progress></div>`
      : (job.finished?`<p class="muted" style="margin:0 0 12px;font-size:12.5px">最近一次全量巡检完成于 ${esc(stamp(job.finished))}${job.errors?.length?' · '+job.errors.length+' 项未完成':''}</p>`:'')
    const kpis=`<div class="kpi-bar" style="margin-bottom:16px">
      <div class="kpi-card"><span class="kpi-icon blue"><svg class="icon" viewBox="0 0 24 24"><ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12a8 3 0 0 0 16 0V6"/></svg></span><div><span class="kpi-label">纳入巡检实例</span><strong class="kpi-val">${s.instances}</strong></div></div>
      <div class="kpi-card"><span class="kpi-icon ${s.critical?'red':'green'}"><svg class="icon" viewBox="0 0 24 24"><path d="M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg></span><div><span class="kpi-label">严重风险</span><strong class="kpi-val">${s.critical}</strong></div></div>
      <div class="kpi-card"><span class="kpi-icon ${s.warning?'purple':'green'}"><svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v4m0 4h.01"/></svg></span><div><span class="kpi-label">警告项</span><strong class="kpi-val">${s.warning}</strong></div></div>
      <div class="kpi-card"><span class="kpi-icon green"><svg class="icon" viewBox="0 0 24 24"><path d="M12 3 4 6v6c0 5 3.5 8.5 8 9 4.5-.5 8-4 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/></svg></span><div><span class="kpi-label">优化建议</span><strong class="kpi-val">${s.info}</strong></div></div>
    </div>`
    const filterBar=`<div class="tabs" style="margin-bottom:12px">
      ${[['all','全部 ('+(data.findings||[]).length+')'],['critical','严重 ('+s.critical+')'],['warning','警告 ('+s.warning+')'],['info','建议 ('+s.info+')']].map(([k,l])=>`<button type="button" class="tab" data-if="${k}" aria-pressed="${inspectFilter===k}">${l}</button>`).join('')}
    </div>`
    const sevBadge=sev=>sev==='critical'?badge('严重','warn'):sev==='warning'?badge('警告','pause'):badge('建议','blue')
    box.innerHTML=`<div class="pagehead"><h1>智能巡检</h1><button type="button" class="button primary" id="btn-run-inspect"${job.running?' disabled':''}>${job.running?'巡检进行中…':'一键全量巡检'}</button></div>`+
      kpis+`<section class="panel">${prog}${filterBar}${
        list.length?rowsTable(['级别','分类','目标实例','风险项','说明','操作'],list.map(f=>[
          sevBadge(f.severity),esc(f.category),
          f.uid?`<a href="#instance/${esc(f.uid)}/${esc(f.tab||'overview')}">${esc(f.target)}</a>`:esc(f.target),
          `<b>${esc(f.title)}</b>`,esc(f.detail),
          f.uid?`<a href="#instance/${esc(f.uid)}/${esc(f.tab||'overview')}">查看详情</a>`:'—'
        ])):'<p class="empty">当前筛选条件下未发现风险项。点击右上角「一键全量巡检」可刷新所有在线实例的参数与空间体检快照。</p>'
      }</section>`
    box.querySelectorAll('[data-if]').forEach(b=>b.onclick=()=>{inspectFilter=b.dataset.if;renderInspectHub()})
    byId('btn-run-inspect').onclick=async ()=>{
      try{await api('/api/inspect/run',{});say('已启动全量排队巡检');renderInspectHub()}
      catch(e){say(e.message)}
    }
    clearTimeout(inspectPollTimer)
    if(job.running)inspectPollTimer=setTimeout(renderInspectHub,1500)
  }catch(e){
    if(req!==inspectReqId||selected.split('/')[0]!=='inspect-hub')return
    box.innerHTML=`<div class="pagehead"><h1>智能巡检</h1></div><section class="panel"><p class="empty warn">${esc(e.message)}</p></section>`
  }
}
let agentVersion='', upgrading=false, stopUpgrades=false
const agentSelection=new Set(), upgradeStates=new Map()
function compareAgent(current){
  if(!agentVersion || !/^\d+\.\d+\.\d+$/.test(current))return null
  const from=current.split('.').map(Number), to=agentVersion.split('.').map(Number)
  return from[0]-to[0] || from[1]-to[1] || from[2]-to[2]
}
function canUpgrade(h){
  return h.ip && online(h) && compareAgent(h.agent_version)<0
}
function renderAgentFleet(){
  const box=byId('agent-fleet')
  const list=[...hosts].sort((a,b)=>a.hostname.localeCompare(b.hostname))
  const eligible=list.filter(canUpgrade)
  for(const id of agentSelection)if(!eligible.some(h=>h.id===id))agentSelection.delete(id)
  const selection=eligible.filter(h=>agentSelection.has(h.id))
  const rows=list.map(h=>{
    const v=compareAgent(h.agent_version), state=upgradeStates.get(h.id)
    const status=v===null?badge('版本未知'):v===0?badge('已是最新','ok'):v>0?badge('高于平台版本','blue'):badge('待升级','pause')
    const disabled=upgrading||!canUpgrade(h)?'disabled':''
    return [
      `<input type="checkbox" data-pick="${esc(h.id)}" aria-label="选择 ${esc(h.hostname)}" ${agentSelection.has(h.id)?'checked':''} ${disabled}>`,
      `<b>${esc(h.hostname)}</b><small class="agent-ip">${esc(h.ip)}</small>`,
      hostStatus(h),esc(h.agent_version||'未知'),status,esc(stamp(h.seen)),
      state?badge(state.label,state.tone)+(state.message?`<small class="agent-note">${esc(state.message)}</small>`:''):'—',
      `<button class="button" data-upgrade-host="${esc(h.id)}" ${disabled}>一键升级</button>`
    ]
  })
  const all=eligible.length>0 && selection.length===eligible.length
  const controls=upgrading?`<button class="button" id="agent-stop" ${stopUpgrades?'disabled':''}>${stopUpgrades?'正在停止排队':'停止后续升级'}</button>`:
    `<label><input type="checkbox" id="agent-all" ${all?'checked':''} ${eligible.length?'':'disabled'}>全选可升级</label>
     <button class="button primary" id="agent-batch" ${selection.length?'':'disabled'}>批量升级（${selection.length}）</button>`
  box.innerHTML=`<section class="panel"><div class="panel-head">
    <div class="flex"><h2>已接入主机（${list.length}）</h2>${agentVersion?badge('平台版本 '+esc(agentVersion),'blue'):badge('安装包版本不可用','warn')}<span class="muted">可升级 ${eligible.length} 台</span></div>
    <div class="flex">${controls}</div></div>
    ${rowsTable(['选择','主机 / IP','状态','当前版本','版本对比','最后上报','本次升级','操作'],rows)}</section>`
  box.onchange=e=>{
    const id=e.target.dataset.pick
    if(id)e.target.checked?agentSelection.add(id):agentSelection.delete(id)
    if(e.target.id==='agent-all')eligible.forEach(h=>e.target.checked?agentSelection.add(h.id):agentSelection.delete(h.id))
    renderAgentFleet()
  }
  box.onclick=e=>{
    if(e.target.id==='agent-stop'){stopUpgrades=true;renderAgentFleet();return}
    const id=e.target.dataset.upgradeHost
    if(id||e.target.id==='agent-batch')upgradeAgents(id?eligible.filter(h=>h.id===id):selection)
  }
}
async function upgradeAgents(list){
  if(upgrading||!list.length)return
  const version=agentVersion
  const ok=await confirmModal({
    title:`升级 Agent 至 v${version}`,
    subtitle:`已选 ${list.length} 台主机，逐台升级并检查新版本上报情况`,
    items:list.map(h=>({name:h.hostname,sub:h.ip,from:h.agent_version||'未知',to:version})),
    note:'重启 Agent 会短暂中断采集和代理会话。请避开备份时段，并保持页面打开。升级使用 root SSH 密钥连接 22 端口。',
    confirmText:`开始升级（${list.length} 台）`,
  })
  if(!ok)return
  upgrading=true
  stopUpgrades=false
  const update=(h,label,tone='',message='')=>{
    upgradeStates.set(h.id,{label,tone,message})
    if(selected==='agent')renderAgentFleet()
  }
  let success=0
  try{
    for(const h of list)upgradeStates.set(h.id,{label:'排队中'})
    for(const h of list){
      if(stopUpgrades){update(h,'已取消');continue}
      update(h,'升级中','blue')
      try{
        const res=await api('/api/agent/upgrade',{id:h.id,ip:h.ip,hostname:h.hostname,version})
        if(res.state!=='waiting'||res.version!==version)throw Error('平台未确认目标版本')
        update(h,'等待上报','blue')
        const deadline=Date.now()+120000
        let verified=false
        while(Date.now()<deadline){
          await new Promise(resolve=>setTimeout(resolve,3000))
          const reports=await api('/api/hosts')
          const current=reports.find(r=>r.id===h.id)
          if(current && current.seen>=res.since && current.seen>h.seen && current.agent_version===version){
            const local=hosts.find(r=>r.id===h.id)
            if(local && local.seen<=current.seen)Object.assign(local,current)
            verified=true
            break
          }
        }
        if(verified){
          success++
          agentSelection.delete(h.id)
          update(h,'升级成功','ok')
        }else update(h,'未确认','pause','120 秒内未收到目标版本，请检查上报')
      }catch(err){update(h,'未完成','warn',err.message)}
    }
  }finally{
    upgrading=false
    say(`已核验 ${success} / ${list.length} 台升级成功`)
    if(selected==='agent')load(true)
  }
}
function renderPlaceholder(mode){
  const meta={
    'backup':['备份管理','此模块尚未开放，当前平台不会执行备份任务。']
  }[mode]||['功能规划中','']
  byId('placeholder').innerHTML=`<section class="panel placeholder-box"><h2>${meta[0]}</h2><p>${meta[1]}</p><div class="flex" style="justify-content:center"><a class="button primary" href="#dashboard">返回工作台</a><a class="button" href="#instances">前往实例管理</a></div></section>`
}
function render(force=false){
  const [mode,id,tab='overview']=selected.split('/')
  const view=!mode||mode==='dashboard'?'dashboard':mode
  const sections={
    dashboard:byId('dashboard'),
    instances:inventory,
    'monitor-hub':byId('monitor-hub'),
    alerts:byId('alerts'),
    'inspect-hub':byId('inspect-hub'),
    backup:byId('backup'),
    users:byId('users'),settings:byId('settings'),
    agent:byId('enrollment')
  }
  const isDetail=mode==='instance'||mode==='host'||(mode&&!sections[view])
  for(const sec of [...Object.values(sections),detail,byId('placeholder')].filter(Boolean)){
    sec.hidden=true
  }
  if(isDetail)detail.hidden=false
  else (sections[view]||byId('dashboard')).hidden=false

  const navKey=isDetail?'instances':view
  for(const nav of document.querySelectorAll('.nav-link')){
    nav.dataset.nav===navKey?nav.setAttribute('aria-current','page'):nav.removeAttribute('aria-current')
  }
  const crumbs={
    dashboard:'工作台',instances:'实例管理','monitor-hub':'监控中心',alerts:'告警中心',
    'inspect-hub':'智能巡检',backup:'备份管理',agent:'Agent 管理',users:'用户管理',settings:'系统设置'
  }
  byId('page-crumb').textContent=isDetail?'实例详情':(crumbs[view]||'工作台')
  const hideRefresh=view==='settings'
  byId('updated').hidden=byId('refresh').hidden=hideRefresh
  updateAlertBadge()

  if(view==='agent')return renderAgentFleet()
  if(view==='users')return renderUsers()
  if(view==='settings')return renderSettings(force)
  if(view==='backup')return window.backupUI?.mount(byId('backup'))
  if(view==='monitor-hub')return renderMonitorHub()
  if(view==='inspect-hub')return renderInspectHub()
  if(view==='dashboard')return renderDashboard()
  if(view==='alerts')return renderAlerts()
  if(view==='instances')return overview()

  const back='<a href="#instances" class="back">‹　全部实例</a>'
  if(mode!=='instance'){
    const h=hosts.find(h=>h.id===(id||mode))
    detail.innerHTML=back+(h?block(esc(h.hostname)+'　'+esc(h.ip),rowsTable(['实例','版本','状态','角色'],fleet.filter(r=>r.h===h).map(r=>[r.i.uid?`<a href="${nodeLink(r)}">${esc(addr(r))}</a>`:esc(addr(r)),esc(r.i.version),badge(...r.state),r.role])))+block('挂载点',rowsTable(['路径','已用','可用','使用率'],(h.disks||[]).map(d=>[esc(d.path),gib(d.used),gib(d.free),meter(d.percent,'使用率')]))):'未找到主机')
    return
  }
  const r=fleet.find(x=>x.i.uid===id)
  if(!r||!Object.hasOwn(tabs,tab)){
    dispose();detail.innerHTML=back+'<p class="empty">该实例已不在发现列表中，请核对身份后重新选择。</p>';return
  }
  const {i,h}=r
  const fresh=screen!==selected
  if(fresh){
    screen=selected
    detail.innerHTML=`<div class="work"><aside>${back}${Object.entries(tabs).map(([key,name],j)=>
      ([0,2,5,7].includes(j)?`<small>${({0:'实例管理',2:'性能诊断',5:'实例巡检',7:'数据库操作'})[j]}</small>`:'')+`<a href="${nodeLink(r,key)}" ${key===tab?'aria-current="page"':''}>${name}</a>`).join('')}</aside>
      <div class="work-main"><div id="heading"></div><div id="body"></div></div></div>`
  }
  const header=`<div class="pagehead"><div><div class="flex"><h1>${esc(label(r))}</h1>${badge(...r.state)} ${i.meta.environment?badge(esc(i.meta.environment),i.meta.environment==='生产'?'pause':'blue'):''}</div>
    <p>${esc(join([addr(r),r.role,i.version&&'MySQL '+i.version,h.agent_version&&'Agent '+h.agent_version]))}</p></div>
    <div class="flex"><a class="button primary" href="${nodeLink(r,'terminal')}">登录数据库</a>${btn('copy/'+i.uid,'复制地址')}</div></div>`+
    [i.error,i.replication_error,h.host_error,h.mysql_config_error,!online(h)&&'Agent 离线，显示最后一次上报'].filter(Boolean).map(t=>`<p class="empty warn">${esc(t)}</p>`).join('')
  if(byId('heading').innerHTML!==header)byId('heading').innerHTML=header
  if(tab==='terminal'){
    if(fresh)window.dbTerminal.mount(r,tab)
    return
  }
  if(tab==='monitor'){
    if(!monitor){
      byId('body').innerHTML='<section class="panel monitoring"></section>'
      monitor=mysqlMonitor.mount(detail.querySelector('.monitoring'),h,{instance:id,refresh:()=>load(true),schedule})
    }
    return monitor.sync(h,force)
  }
  if(tab==='slow'){
    if(document.body.dataset.role==='reader'){byId('body').innerHTML='<p class="panel empty">采集慢日志需要运维权限。</p>';return}
    if(fresh)window.slowLog.mount(h,i,byId('body'))
    return
  }
  if(fresh)inspectPage(r,tab)
  else if(inspector){inspector.r=r;inspector.sync?.()}
}
function dispose(){
  hubResize?.disconnect();hubSeriesReq=null
  window.slowLog?.dispose()
  window.dbTerminal?.dispose()
  window.backupUI?.dispose()
  monitor?.destroy();monitor=null
  clearInterval(inspector?.timer);inspector=null;screen=''
  clearTimeout(inspectPollTimer);inspectPollTimer=0
  document.querySelector('.slow-console[open]')?.close()
}
function schedule(){
  clearTimeout(refreshTimer)
  const delay=monitor?monitor.interval():selected==='agent'?15:30
  if(!document.hidden&&delay)refreshTimer=setTimeout(()=>load(),delay*1000)
}
async function load(force=false){
  if(catalogRequest&&!force)return
  const request=catalogRequest={}
  if(force)byId('refresh').setAttribute('aria-busy','true')
  try{
    const [data,al,info]=await Promise.all([api('/api/hosts'),api('/api/alerts').catch(()=>({failed:true})),
      selected==='agent'?api('/api/agent').catch(()=>null):null])
    if(catalogRequest!==request)return
    hosts=data;alertData=al;loaded=true;catalog()
    if(selected==='agent')agentVersion=info?.version||''
    await render(force)
    byId('updated').textContent='更新于 '+new Date().toLocaleTimeString('zh-CN',{hour12:false})
  }catch(e){
    console.error(e)
    byId('updated').textContent='读取失败，请刷新';say('读取失败，请刷新')
    monitor?.failed()
  }finally{
    if(catalogRequest===request){catalogRequest=null;byId('refresh').removeAttribute('aria-busy');schedule()}
  }
}
function route(){
  byId('app-shell').classList.remove('expanded')
  if(selected==='instances')lastScroll=scrollY
  dispose()
  selected=location.hash.slice(1)
  if((!byId('users')&&/^(users|settings)(\/|$)/.test(selected))||(!tabs.terminal&&selected.split('/')[2]==='terminal')){history.replaceState(null,'','/');selected=''}
  if(selected==='agent'){if(loaded)render();load(true)}
  else if(loaded||selected==='settings')render()
  else load()
  scrollTo(0,selected==='instances'?lastScroll:0)
  const [m]=selected.split('/')
  const target=m==='users'?byId('users'):m==='agent'?byId('enrollment'):m==='settings'?byId('settings'):m==='alerts'?byId('alerts'):m==='monitor-hub'?byId('monitor-hub'):m==='inspect-hub'?byId('inspect-hub'):m==='backup'?byId('backup'):m==='instances'?inventory:(!m||m==='dashboard')?byId('dashboard'):detail
  window.workspaceUI.enter(target)
  schedule()
}
function reset(){
  for(const id of ['env','biz','role','search'])byId(id).value=''
  filter='all';order=-1;byId('asset-sort').value='attention';chosen.clear()
}
byId('columns').querySelector('div').innerHTML=columns.slice(1,-1).map((name,n)=>`<label><input type="checkbox" data-col="${n+1}" ${hidden.has(n+1)?'':'checked'}>${name}</label>`).join('')
inventory.addEventListener('input',e=>{
  const el=e.target
  if(el.dataset.uid){
    el.checked?chosen.add(el.dataset.uid):chosen.delete(el.dataset.uid)
    byId('batch').disabled=!chosen.size
    byId('batch').textContent='批量编辑'+(chosen.size?' ('+chosen.size+')':'')
    return
  }
  if(el.dataset.col)el.checked?hidden.delete(+el.dataset.col):hidden.add(+el.dataset.col)
  if(el.id==='asset-sort')order=-1
  page=0;showList()
})
document.addEventListener('click',async e=>{
  if(!byId('columns').contains(e.target))byId('columns').open=false
  const b=e.target.closest('button')
  if(!b)return
  const [action,id]=(b.dataset.act||'').split('/')
  if(action==='edit')return edit([id])
  if(action==='delhost'){
    const h=hosts.find(x=>x.id===id)
    if(!h)return
    const ok=await confirmModal({
      title:'移除主机资产',
      subtitle:`确定从平台移除 ${h.hostname}？`,
      pairs:[['主机名',h.hostname],['IP 地址',h.ip||'无 IP'],['影响范围','清理主机、历史监控、备份策略与活跃终端会话']],
      note:'如果目标机上的 Agent 仍在运行，下次心跳上报会自动重新出现；彻底下线请先停止并卸载目标机 Agent。',
      confirmText:'确认移除',
      danger:true,
    })
    if(!ok)return
    try{
      const r=await fetch('/api/host/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id})})
      const d=await r.json()
      if(!r.ok)throw Error(d.error||'移除失败')
      say('已移除主机 '+h.hostname)
      load(true)
    }catch(err){say(err.message)}
    return
  }
  if(action==='copy'){
    try{await navigator.clipboard.writeText(addr(fleet.find(r=>r.i.uid===id)));say('已复制实例地址')}catch{say('复制失败，请手动复制')}
    return
  }
  if(!inventory.contains(b))return
  if(b.id==='batch')return edit([...chosen])
  if(action==='next')page++
  else if(action==='prev')page=Math.max(0,page-1)
  else page=0
  if(b.id==='reset')reset()
  if(b.dataset.jump){reset();assetView=b.dataset.jump==='hosts'?'hosts':'instances';filter=assetView==='hosts'?'all':b.dataset.jump}
  if(b.dataset.assetView){assetView=b.dataset.assetView;chosen.clear()}
  if(b.dataset.filter)filter=b.dataset.filter
  if(b.dataset.order){const n=+b.dataset.order;direction=order===n?-direction:1;order=n}
  showList()
  window.workspaceUI.enter(byId('hosts'))
})
byId('refresh').onclick=()=>load(true)
if(localStorage.cmdb_rail==='1')byId('app-shell').classList.add('collapsed')
byId('rail-toggle').onclick=()=>{
  if(matchMedia('(max-width:900px)').matches){byId('app-shell').classList.toggle('expanded');return}
  const collapsed=byId('app-shell').classList.toggle('collapsed')
  localStorage.cmdb_rail=collapsed?'1':'0'
}
document.addEventListener('keydown',e=>{
  if(e.key==='Escape')byId('app-shell').classList.remove('expanded')
})
document.addEventListener('click',e=>{
  if(!e.target.closest('#app-rail,#rail-toggle')||e.target.closest('#app-rail a'))byId('app-shell').classList.remove('expanded')
})
window.addEventListener('hashchange',route)
document.addEventListener('visibilitychange',schedule)
window.addEventListener('DOMContentLoaded',route)
