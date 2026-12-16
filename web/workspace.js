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
let assetView='instances'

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
const btn=(action,name,cls='')=>`<button class="button ${cls}" data-act="${action}">${name}</button>`
const nodeLink=(r,tab='overview')=>'#instance/'+r.i.uid+'/'+tab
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
  const data=hostMode?slice.map(h=>[`<a href="#host/${h.id}">${esc(h.hostname)}</a>`,esc(h.ip),hostStatus(h),h.instances.length,meter(h.cpu,'CPU'),meter(h.memory?.percent,'内存'),meter(h.disks?.find(d=>d.path==='/')?.percent,'根盘'),esc(h.agent_version),stamp(h.seen),`<div class="ops">${btn('delhost/'+h.id,'移除')}</div>`]):
    slice.map(r=>{
      const {h,i,state}=r,m=i.meta
      const identity=i.uid?`<input type="checkbox" aria-label="选择 ${esc(addr(r))}" data-uid="${i.uid}" ${chosen.has(i.uid)?'checked':''}><a href="${nodeLink(r)}"><b>${esc(label(r))}</b><small>${esc(addr(r))}</small></a>`:esc(addr(r))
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
  const allowed=online(r.h)&&r.h.features?.includes('inspect_v2')
  const token=inspector={r}
  byId('body').innerHTML=`<div class="inspect"><h2>${tabs[tab]}</h2><span id="inspection-status" role="status"></span>
    ${allowed?(live?'<label><input id="repeat" type="checkbox"> 每 15 秒刷新</label>':'')+btn('inspect','刷新诊断','primary'):'<span>仅展示快照 · 请确认 Agent 2.0 在线</span>'}</div><div id="results"></div>`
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
function render(force=false){
  const [mode,id,tab='overview']=selected.split('/')
  const enroll=mode==='agent'
  byId('enrollment').hidden=!enroll
  inventory.hidden=!!selected
  detail.hidden=!selected||enroll
  byId('updated').hidden=byId('refresh').hidden=enroll
  for(const nav of document.querySelectorAll('.nav-link'))nav.id===(enroll?'nav-agent':'nav-assets')?nav.setAttribute('aria-current','page'):nav.removeAttribute('aria-current')
  if(enroll)return
  if(!selected)return overview()
  const back='<a href="#" class="back">‹　全部实例</a>'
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
    if(fresh)window.slowLog.mount(h,i,byId('body'))
    return
  }
  if(fresh)inspectPage(r,tab)
  else if(inspector){inspector.r=r;inspector.sync?.()}
}
function dispose(){
  window.slowLog?.dispose()
  window.dbTerminal?.dispose()
  monitor?.destroy();monitor=null
  clearInterval(inspector?.timer);inspector=null;screen=''
  document.querySelector('.slow-console[open]')?.close()
}
function schedule(){
  clearTimeout(refreshTimer)
  const delay=monitor?monitor.interval():30
  if(!document.hidden&&selected!=='agent'&&delay)refreshTimer=setTimeout(()=>load(),delay*1000)
}
async function load(force=false){
  if(catalogRequest&&!force)return
  const request=catalogRequest={}
  if(force)byId('refresh').setAttribute('aria-busy','true')
  try{
    const data=await api('/api/hosts')
    if(catalogRequest!==request)return
    hosts=data;loaded=true;catalog()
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
  if(!selected)lastScroll=scrollY
  dispose()
  selected=location.hash.slice(1)
  if(loaded||selected==='agent')render()
  else load()
  scrollTo(0,selected?0:lastScroll)
  window.workspaceUI.enter(selected==='agent'?byId('enrollment'):selected?detail:inventory)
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
    if(!h||!confirm(`确定从平台移除主机 ${h.hostname}（${h.ip||'无 IP'}）及其全部历史监控数据？\n（如果目标机 Agent 仍在运行，下次上报会自动重新出现）`))return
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
window.addEventListener('hashchange',route)
document.addEventListener('visibilitychange',schedule)
window.addEventListener('DOMContentLoaded',route)
