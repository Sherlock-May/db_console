(() => {
  const BACKUP_SQL = [
    "CREATE USER IF NOT EXISTS 'backup'@'localhost' IDENTIFIED BY 'Bk@2026';",
    "CREATE USER IF NOT EXISTS 'backup'@'127.0.0.1' IDENTIFIED BY 'Bk@2026';",
    "GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES, RELOAD, PROCESS, REPLICATION CLIENT ON *.* TO 'backup'@'localhost';",
    "GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES, RELOAD, PROCESS, REPLICATION CLIENT ON *.* TO 'backup'@'127.0.0.1';",
    "-- 若为 MySQL 8.0 且使用物理备份，需额外执行下方 2 行：",
    "-- GRANT BACKUP_ADMIN ON *.* TO 'backup'@'localhost';",
    "-- GRANT BACKUP_ADMIN ON *.* TO 'backup'@'127.0.0.1';",
    'FLUSH PRIVILEGES;'
  ].join('\n')

  let tab = 'overview', todayOnly = false, filterUid = '', filterStatus = '', filterTrigger = '', pollTimer = 0, lastData = null, rootEl = null

  const fmtSize = n => {
    n = Number(n) || 0
    if (n >= 1099511627776) return (n / 1099511627776).toFixed(2) + ' TiB'
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GiB'
    if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MiB'
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KiB'
    return n + ' B'
  }
  const fmtDur = s => {
    s = Number(s) || 0
    if (s < 60) return s + ' 秒'
    const m = Math.floor(s / 60), r = s % 60
    return m + ' 分 ' + r + ' 秒'
  }
  const engineLabel = e => ({mysqldump:'逻辑备份', xtrabackup:'物理备份'}[e] || e || '逻辑备份')
  const statusBadge = st => ({
    success: badge('成功', 'ok'),
    failed: badge('失败', 'warn'),
    running: badge('执行中', 'blue'),
    queued: badge('排队中', 'pause')
  }[st] || badge(esc(st || '—')))

  async function req(url, body) {
    const r = await fetch(url, body ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : undefined)
    const d = await r.json()
    if (!r.ok) throw Error(d.error || '请求失败')
    return d
  }

  function openSqlDialog() {
    const dlg = document.createElement('dialog')
    dlg.className = 'slow-opt-dialog bk-dialog'
    dlg.innerHTML = `<div class="slow-opt-head"><h3>创建备份账号</h3><button type="button" class="button" data-c="close">关闭</button></div>
      <div class="slow-opt-body">
        <p class="muted" style="margin:0">请为每个实例替换示例密码，并同步到目标机的 /etc/mysql-cmdb/backup.cnf。</p>
        <pre class="slow-opt-code">${esc(BACKUP_SQL)}</pre>
        <div class="flex"><button type="button" class="button primary" data-c="copy">复制 SQL</button><span id="bk-sql-tip" class="muted"></span></div>
      </div>`
    dlg.onclick = async e => {
      if (e.target === dlg || e.target.closest('[data-c=close]')) return dlg.close()
      if (e.target.closest('[data-c=copy]')) {
        try { await navigator.clipboard.writeText(BACKUP_SQL); dlg.querySelector('#bk-sql-tip').textContent = '已复制到剪贴板' }
        catch { dlg.querySelector('#bk-sql-tip').textContent = '请手动选中复制' }
      }
    }
    dlg.onclose = () => dlg.remove()
    document.body.append(dlg)
    dlg.showModal()
  }

  function openPolicyDialog(item) {
    const p = item.policy || {}
    const defaultNas = p.nas_dir || '/mnt/smb/backup_mysql'
    const dlg = document.createElement('dialog')
    dlg.className = 'slow-opt-dialog bk-dialog'
    dlg.classList.add("bk-policy")
    dlg.innerHTML = `<div class="slow-opt-head"><h3>配置备份计划</h3><button type="button" class="button" data-c="close">关闭</button></div>
      <form class="slow-opt-body" id="bk-pol-form">
        <div class="bk-context"><b>${esc(item.target)}</b>${nasCell(item)}</div>
        <div class="set-form">
          <label class="set-field full set-check"><input type="checkbox" name="enabled"${p.enabled ? ' checked' : ''}> 每日自动备份（按目标主机时间执行）</label>
          <label class="set-field full">备份方式
            <select name="engine">
              <option value="mysqldump"${(p.engine||'mysqldump')==='mysqldump'?' selected':''}>逻辑备份</option>
              <option value="xtrabackup"${p.engine==='xtrabackup'?' selected':''}>物理备份</option>
            </select>
          </label>
          <div class="set-field full" id="bk-xb-box" hidden></div>
          <label class="set-field">每日执行时间<input type="time" name="schedule_time" value="${esc(p.schedule_time || '02:30')}" placeholder="02:30" maxlength="5" required></label>
          <label class="set-field">保留天数（1–90 天）<input type="number" name="retain_days" min="1" max="90" value="${p.retain_days || 7}" required></label>
          <label class="set-field full">NAS 备份根目录<input maxlength="240" type="text" name="nas_dir" value="${esc(defaultNas)}" placeholder="/mnt/smb/backup_mysql" required spellcheck="false" aria-describedby="bk-dir-error"><span class="bk-error" id="bk-dir-error" role="alert"></span></label>
          <div class="set-field full"><span class="set-hint">目录须位于已挂载的 NFS 或 CIFS 下，剩余空间至少 10 GiB。Agent 执行前会检查挂载点和写入权限。</span></div>
        </div>
        </form>
      <div class="bk-foot"><span id="bk-pol-msg" role="status"></span><button type="button" class="button" data-c="close">取消</button><button form="bk-pol-form" type="submit" class="button primary">保存计划</button></div>`
    dlg.onclick = e => { if (e.target === dlg || e.target.closest('[data-c=close]')) dlg.close() }
    dlg.onclose = () => dlg.remove()
    const form = dlg.querySelector('form')
    const {nas_dir:dir, enabled, engine:engSel} = form.elements
    const xbBox = dlg.querySelector('#bk-xb-box')
    let curCheck = item.xtrabackup_check || null
    let needPwd = false, installing = false, installNote = ''
    function renderXbBox() {
      if (engSel.value !== 'xtrabackup') { xbBox.hidden = true; xbBox.innerHTML = ''; return }
      xbBox.hidden = false
      const c = curCheck || {ok:false, reason:'尚未获取到目标机物理备份工具状态，请先升级 Agent 至最新版或刷新页面。'}
      if (c.ok) {
        xbBox.innerHTML = `<div class="bk-xb-card ok"><div><b>物理备份工具已就绪</b><p>${esc(c.reason)}</p></div></div>`
        return
      }
      const canInstall = item.online && c.package_available && c.package_compatible
      let extra = ''
      if (!item.online) {
        extra = `<p class="bk-xb-warn">目标主机当前离线，无法自动安装。</p>`
      } else if (c.package_warning) {
        extra = `<p class="bk-xb-warn">${esc(c.package_warning)}</p>`
      } else if (!c.package_available && c.required_series) {
        extra = `<p class="bk-xb-warn">平台 packages/ 目录暂未找到 ${esc(c.required_series)} 系列离线安装包。</p>`
      } else if (canInstall) {
        if (needPwd) {
          extra = `<div class="bk-xb-ssh">
            <input type="text" id="bk-xb-user" value="root" placeholder="SSH 用户名" aria-label="SSH 用户名">
            <input type="number" id="bk-xb-port" value="22" min="1" max="65535" placeholder="端口" aria-label="SSH 端口">
            <input type="password" id="bk-xb-pass" placeholder="输入目标机 SSH 密码" aria-label="SSH 密码" autocomplete="off">
            <button type="button" class="button primary" id="bk-xb-go"${installing?' disabled':''}>${installing?'安装中…':'确认安装'}</button>
          </div>`
        } else {
          extra = `<div class="bk-xb-act"><button type="button" class="button primary" id="bk-xb-go"${installing?' disabled':''}>${installing?'正在远程安装…':'一键帮忙安装（'+esc(c.package_version)+'）'}</button></div>`
        }
      }
      xbBox.innerHTML = `<div class="bk-xb-card warn">
        <div><b>物理备份工具检测未通过</b><p>${esc(c.reason)}</p>${extra}${installNote?`<p class="bk-xb-note">${esc(installNote)}</p>`:''}</div>
      </div>`
      const goBtn = xbBox.querySelector('#bk-xb-go')
      if (goBtn) goBtn.onclick = async () => {
        const user = (xbBox.querySelector('#bk-xb-user')?.value || 'root').trim() || 'root'
        const port = Number(xbBox.querySelector('#bk-xb-port')?.value || 22) || 22
        const password = xbBox.querySelector('#bk-xb-pass')?.value || ''
        if (needPwd && !password) { installNote = '请输入目标机 SSH 密码。'; renderXbBox(); return }
        installing = true
        installNote = '正在上传离线包并校验版本，请稍候…'
        renderXbBox()
        try {
          const r = await req('/api/backup/install-xtrabackup', {uid: item.uid, user, port, password})
          if (r.state === 'need_password') {
            needPwd = true
            installNote = r.message || 'SSH 免密未通过，请输入目标机密码继续安装。'
          } else if (r.state === 'installed') {
            const ver = r.version || c.package_version
            curCheck = {...c, ok: true, status: 'ok', installed_version: ver, reason: `已就绪：${ver}（匹配 MySQL ${c.mysql_version}）`}
            item.xtrabackup_check = curCheck
            needPwd = false
            installNote = ''
            say('物理备份工具安装成功（' + ver + '）')
            load()
          }
        } catch (err) {
          installNote = err.message || '远程安装失败'
        } finally {
          installing = false
          renderXbBox()
        }
      }
    }
    engSel.onchange = renderXbBox
    renderXbBox()
    const mounts = (item.nas_mounts || []).map(m => m.path.replace(/\/+$/, ''))
    function checkDir() {
      const path = dir.value.replace(/\/+$/, '')
      let error = ''
      if (!path.startsWith('/') || /[\s\x00-\x1f]/.test(path) || path.slice(1).split('/').some(s => !s || s==='.' || s==='..')) {
        error = '请输入绝对路径，不能包含空白、重复斜杠、. 或 .. 路径段。'
      } else if (!mounts.length) {
        error = '未检测到可写 NAS 挂载点，请挂载后刷新。'
      } else if (mounts.includes(path) || !mounts.some(mp=>path.startsWith(mp+'/'))) {
        error = '请填写挂载点的子目录，例如 '+mounts[0]+'/backup_mysql。'
      }
      const disabling = p.enabled && !enabled.checked && dir.value===p.nas_dir
      dir.setCustomValidity(disabling ? '' : error)
      dir.setAttribute('aria-invalid', String(!dir.validity.valid))
      dlg.querySelector('#bk-dir-error').textContent = disabling && error ? '当前目录不可用，可以关闭定时备份。' : error
    }
    dir.oninput = enabled.onchange = checkDir
    checkDir()
    form.onsubmit = async e => {
      e.preventDefault()
      const fd = new FormData(e.target)
      const msg = dlg.querySelector('#bk-pol-msg')
      const submit = dlg.querySelector('[type=submit]')
      submit.disabled = true
      msg.textContent = '正在保存…'
      try {
        await req('/api/backup/policy', {
          uid: item.uid,
          enabled: e.target.querySelector('[name=enabled]').checked,
          engine: fd.get('engine'),
          schedule_time: fd.get('schedule_time').trim(),
          nas_dir: fd.get('nas_dir'),
          retain_days: Number(fd.get('retain_days'))
        })
        dlg.close()
        say('备份计划已保存，等待 Agent 同步')
        load()
      } catch (err) { msg.textContent = err.message } finally { submit.disabled = false }
    }
    document.body.append(dlg)
    dlg.showModal()
  }

  function openLogDialog(run) {
    const qPath = run.file_path ? run.file_path.replaceAll("'", "'\\''") : ''
    const isPhys = run.engine === 'xtrabackup' || (run.file_path && run.file_path.endsWith('.xbstream.gz'))
    const restoreCmd = run.status==='success' && run.file_path
      ? (isPhys
          ? [
              '# 1. 流式解压到空目录',
              'mkdir -p /data/restore',
              `gzip -dc '${qPath}' | xbstream -x -C /data/restore`,
              '# 2. 应用重做日志（等价于 innobackupex --apply-log）',
              'xtrabackup --prepare --target-dir=/data/restore',
              '# 3. 修正属主后停库替换 datadir 并启动 MySQL',
              'chown -R mysql:mysql /data/restore'
            ].join('\n')
          : `gunzip < '${qPath}' | mysql -h 127.0.0.1 -P ${esc((String(run.target||'').match(/:(\d+)/) || [,'3306'])[1])} -u root -p`)
      : ''
    const dlg = document.createElement('dialog')
    dlg.className = 'slow-opt-dialog bk-dialog'
    dlg.innerHTML = `<div class="slow-opt-head"><div class="flex"><h3>备份执行日志</h3>${statusBadge(run.status)}</div><button type="button" class="button" data-c="close">关闭</button></div>
      <div class="slow-opt-body">
        <div class="slow-opt-metrics">
          <span>实例 <b>${esc(run.target)}</b></span>
          <span>方式 <b>${run.trigger === 'manual' ? '手动' : '定时'} / ${esc(engineLabel(run.engine))}</b></span>
          <span>开始 <b>${esc(stamp(run.started_at))}</b></span>
          <span>耗时 <b>${fmtDur(run.duration)}</b></span>
          <span>大小 <b>${run.file_size ? fmtSize(run.file_size) : '—'}</b></span>
        </div>
        ${run.file_path ? `<div><h4 style="margin:0 0 6px;font-size:13px;color:var(--muted)">备份文件路径</h4><pre class="slow-opt-code">${esc(run.file_path)}</pre></div>` : ''}
        ${run.error ? `<div><h4 style="margin:0 0 6px;font-size:13px;color:var(--red)">失败原因</h4><pre class="slow-opt-code">${esc(run.error)}</pre></div>` : ''}
        <div><h4 style="margin:0 0 6px;font-size:13px;color:var(--muted)">执行输出</h4><pre class="slow-opt-code">${esc(run.log || '无额外输出')}</pre></div>
        ${restoreCmd ? `<div><div class="slow-opt-sec-head"><h4>恢复参考命令（只读展示，请谨慎在目标库执行）</h4><button type="button" class="button" data-c="copy-restore">复制命令</button></div><pre class="slow-opt-code">${esc(restoreCmd)}</pre></div>` : ''}
      </div>`
    dlg.onclick = async e => {
      if (e.target === dlg || e.target.closest('[data-c=close]')) return dlg.close()
      if (e.target.closest('[data-c=copy-restore]') && restoreCmd) {
        try { await navigator.clipboard.writeText(restoreCmd); say('已复制恢复命令') } catch { say('复制失败') }
      }
    }
    dlg.onclose = () => dlg.remove()
    document.body.append(dlg)
    dlg.showModal()
  }

  const pending = r => r.status === 'running' || r.status === 'queued'
  const sub = text => `<small class="bk-sub">${esc(text)}</small>`
  const link = (key, value, text) => `<button class="bk-link" data-bk-${key}="${esc(value)}">${text}</button>`
  const target = it => `<a class="host-link" href="#instance/${esc(it.uid)}/overview">${esc(it.hostname)}</a>${sub([it.ip,it.endpoint].filter(Boolean).join(':'))}`
  const result = run => run ? `${statusBadge(run.status)} ${link('log',run.id,'日志')}` : '<span class="muted">未执行</span>'
  const plan = p => !p ? '<span class="muted">未配置</span>' :
    (p.enabled ? '每日 ' + esc(p.schedule_time) : '定时已关闭') + sub(`${engineLabel(p.engine)} · 保留 ${p.retain_days} 天`)

  function nasAddress(device) {
    // CIFS: //host/share, NFS: host:/export, SSHFS: user@host:/path
    const source = String(device || '').replace(/\\/g, '/')
    const authority = source.startsWith('//') ? source.slice(2).split('/')[0] : source.split(':/')[0]
    const host = authority.slice(authority.lastIndexOf('@') + 1)
    if (/^\[[\da-f:.]+\]$/i.test(host)) return host.slice(1,-1)
    return /^[\w.-]+$/.test(host) || /^[\da-f]*:[\da-f:.]+$/i.test(host) ? host : '地址未知'
  }

  function nasCell(it) {
    if (!it.online) return badge('主机离线')
    if (!it.supports_backup) {
      const version = hosts.find(h=>h.id===it.host)?.agent_version
      const tip = '当前 Agent' + (version ? ' '+version : '') + ' 可采集监控数据，但平台无法下发备份任务。请安装包含备份功能的 Agent。'
      return `<a href="#agent" title="${esc(tip)}">${badge('当前 Agent 不支持备份','pause')}</a>`
    }
    if (!it.nas_mounts?.length) return badge('未挂载 NAS','warn')
    return it.nas_mounts.map(m => `<div class="bk-path"><b>${esc(nasAddress(m.device))}</b>${sub(m.path)}</div>`).join('')
  }

  function summary(r, instances) {
    const days = (r.daily || []).map((d,i,list) => {
      const total = d.success + d.failed
      const date = i === list.length-1 ? '今天' : d.day.slice(5).replace('-','/')
      return `<div title="${esc(d.day)} · 成功 ${d.success} 次，失败 ${d.failed} 次 · ${fmtSize(d.bytes)}">
        <div class="bk-day">${date}<span>${total ? fmtSize(d.bytes) : '—'}</span></div>
        <div class="bk-track">${total ? `<i style="flex:${d.success}"></i><i style="flex:${d.failed}"></i>` : ''}</div>
        <div class="bk-count">${total ? `<span>成功 ${d.success}</span><span>失败 ${d.failed}</span>` : '无完成记录'}</div>
      </div>`
    }).join('')
    const rate = r.success_rate_7d == null ? '—' : r.success_rate_7d+'%'
    const [size,unit] = fmtSize(r.bytes_7d).split(' ')
    const failed = instances.find(it=>it.last_run?.status==='failed')?.last_run
    return `<section class="panel bk-summary">
      <div class="bk-totals">
        <div>定时计划已开启<strong>${r.enabled_plans} <small>/ ${r.total_instances} 实例</small></strong></div>
        <div>今日完成<strong><em>${r.today_success}</em> <small>成功</small> ${r.today_failed ? link("failures","failed",r.today_failed+" 次失败") : "<small>0 失败</small>"}</strong></div>
        <div>近 7 天成功率<strong>${rate}</strong></div>
        <div>近 7 天备份量<strong>${size} <small>${unit}</small></strong></div>
      </div>
      <div class="bk-week">${days}</div>
    </section>
    ${failed ? `<div class="bk-failure"><b>上次备份失败</b><span>${esc(failed.target)}　${esc(stamp(failed.started_at))}</span><span>${esc(failed.error||'未返回错误信息')}</span>${link('log',failed.id,'查看日志')}</div>` : ''}`
  }

  function storageCards(instances) {
    const shares = new Map()
    const seen = new Map(hosts.map(h=>[h.id,h.seen]))
    for (const it of instances) {
      if (!it.online) continue
      for (const m of it.nas_mounts || []) {
        const key = m.device || it.host + ':' + m.path
        const entry = shares.get(key) || {mount:m, seen:0, instances:new Map()}
        if (seen.get(it.host) > entry.seen) {
          entry.mount = m
          entry.seen = seen.get(it.host)
        }
        entry.instances.set(it.uid,it.target)
        shares.set(key,entry)
      }
    }
    if (!shares.size) return '<p class="empty">在线主机尚未检测到可写 NAS 挂载点。</p>'
    const cards = [...shares.values()].sort((a,b)=>b.mount.percent-a.mount.percent).map(({mount:m,instances})=>{
      const usage = m.total>0 && Number.isFinite(m.used) ? Math.min(100,Math.max(0,Math.round(m.used/m.total*1000)/10)) : null
      const tone = usage>=90?'red':usage>=75?'warn':'green'
      const value = n => m.total>0 && Number.isFinite(n) ? fmtSize(n).replace(/(\.\d)0 /,'$1 ') : '—'
      return `<article class="bk-storage" style="--usage:var(--${tone}-mark)">
        <header><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="12" rx="2"/><path d="M7 11h.1m4 0h.1M12 15v5m-7 0h14"/></svg>
          <b>${esc(nasAddress(m.device))}</b><span title="${esc([...instances.values()].join('\n'))}">${instances.size} 个实例</span></header>
        <div class="bk-usage"><div><i style="width:${usage??0}%"></i></div><b>${pct(usage)}</b></div>
        <dl>${[['总量',m.total],['已用',m.used],['可用',m.free]].map(([name,n])=>`<div><dt>${name}</dt><dd>${value(n)}</dd></div>`).join('')}</dl>
      </article>`
    })
    return '<div class="bk-storage-grid">'+cards.join('')+'</div>'
  }

  function backupOverview(instances, runs, report, head) {
    const success = report.today_success, failed = report.today_failed, done = success+failed
    const active = runs.filter(pending).length
    const rate = done ? Number((success/done*100).toFixed(2))+'%' : '—'
    const running = new Set(fleet.filter(r=>online(r.h) && !r.i.error).map(r=>r.i.uid))
    const stats = [
      ['instances','数据库实例',instances.length,'运行中 '+instances.filter(it=>running.has(it.uid)).length,'M4 6v12a8 3 0 0 0 16 0V6M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0M4 12a8 3 0 0 0 16 0'],
      ['plans','备份计划',instances.filter(it=>it.policy).length,'已启用 '+report.enabled_plans,'M3 5h18v16H3zM7 3v4m10-4v4M3 10h18M8 15l3 3 5-5'],
      ['logs','今日备份',success+' <small>/ '+done+'</small>','成功率 '+rate,'M5 3h10l4 4v14H5zM14 3v6h5M8 14l3 3 5-5'],
      ['failed','今日失败',failed,failed?'查看失败记录':'暂无失败记录','M12 7v6m0 4h.01M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0']
    ]
    const cards = stats.map(([key,name,value,note,path])=>
      `<button class="bk-stat" data-summary="${key}"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>
        <span>${name}<strong>${value}</strong><span>${note}</span></span></button>`).join('')
    const recent = runs.slice(0,8).map(r=>{
      const kind = engineLabel(r.engine)
      const note = r.error || ({success:'执行成功',queued:'等待 Agent 接收',running:'正在备份',failed:'执行失败'})[r.status] || '查看详情'
      return [`<b class="bk-path">${esc(r.target)}</b>`,badge(esc(kind),'blue'),esc(stamp(r.started_at)),
        r.finished_at?fmtDur(r.duration):'—',r.file_size?fmtSize(r.file_size):'—',statusBadge(r.status),
        `<button class="bk-link bk-note ${r.error?'bk-error':''}" data-bk-log="${esc(r.id)}" title="查看执行日志">${esc(note)}</button>`]
    })
    return `<div class="bk-stats">${cards}</div>
      <section class="panel">${head('NAS 存储使用率','<button class="button" id="bk-refresh">刷新</button>')}${storageCards(instances)}</section>
      <section class="panel bk-recent">${head('最近执行记录'+(active?'　'+badge(active+' 条进行中','blue'):''),link('all','logs','查看所有日志'))}
        ${recent.length?rowsTable(['实例','类型','开始时间','耗时','大小','状态','详情'],recent):'<p class="empty">暂无执行记录，首次备份后将显示在这里。</p>'}</section>`
  }

  function paint() {
    if (!rootEl || !lastData) return
    const {runs = [], report = {}} = lastData
    const instances = [...lastData.instances].sort((a,b)=>
      (b.last_run?.started_at||0)-(a.last_run?.started_at||0) ||
      Number(!!b.policy)-Number(!!a.policy) || a.target.localeCompare(b.target))
    const tabs = [['overview','概览'],['report','备份报表'],['plans','备份计划'],['logs','备份日志']]
    const nav = tabs.map(([key,name])=>`<button class="tab" data-bk-tab="${key}" aria-pressed="${tab===key}">${name}</button>`).join('')
    const head = (title,actions='') => `<div class="panel-head"><h2>${title}</h2>${actions}</div>`
    let body
    if (tab === 'overview') {
      body = backupOverview(instances,runs,report,head)
    } else if (tab === 'report') {
      body = summary(report,instances) + '<section class="panel">' +
        head('实例备份状态',link('tab','plans','管理计划')) +
        rowsTable(['实例 / 地址','NAS 地址 / 挂载点','定时计划','最近一次成功','最近执行','操作'],instances.map(it=>[
          target(it),nasCell(it),plan(it.policy),
          it.last_success ? esc(stamp(it.last_success.finished_at))+sub(fmtSize(it.last_success.file_size)) : '—',
          result(it.last_run),link('edit',it.uid,'配置计划')
        ])) + '</section>'
    } else if (tab === 'plans') {
      body = '<section class="panel">' + head('备份计划', '<span class="muted">手动备份也需要先配置 NAS 目录</span>') +
        rowsTable(['实例 / 地址','NAS 地址 / 挂载点','定时计划','备份目录','最近执行','操作'],instances.map(it=>{
          const why = !it.online ? '主机离线' : !it.supports_backup ? '请安装包含备份功能的 Agent' :
            !it.nas_mounts?.length ? '请先挂载 NAS' : !it.policy ? '请先配置计划' :
            runs.some(r=>r.host===it.host && pending(r) && Date.now()/1000-r.started_at<14400) ? '主机有任务进行中' : ''
          return [target(it),nasCell(it),plan(it.policy),`<code class="bk-path">${esc(it.policy?.nas_dir)}</code>`,result(it.last_run),
            `<div class="bk-actions">${link('edit',it.uid,'配置计划')}<button class="button" data-bk-run="${esc(it.uid)}"${why?' disabled title="'+why+'"':''}>立即备份</button></div>`]
        })) + '</section>'
    } else {
      const todayDay = report.daily?.at(-1)?.day || new Date(Date.now()+28800000).toISOString().slice(0,10)
      const filtered = runs.filter(r => (!todayOnly || new Date((r.started_at+28800)*1000).toISOString().slice(0,10)===todayDay) && (!filterUid || r.uid === filterUid) &&
        (!filterStatus || r.status === filterStatus) && (!filterTrigger || r.trigger === filterTrigger))
      const select = (id, label, value, opts) => `<select id="bk-f-${id}" aria-label="${label}"><option value="">全部${label}</option>${opts.map(([k,v])=>`<option value="${esc(k)}"${value===k?' selected':''}>${esc(v)}</option>`).join('')}</select>`
      const targets = new Map([...runs,...instances].map(it=>[it.uid,it.target]))
      const bar = '<div class="flex">'+select('uid','实例',filterUid,[...targets])+
        select('status','状态',filterStatus,[['success','成功'],['failed','失败'],['running','执行中'],['queued','排队中']])+
        select('trigger','方式',filterTrigger,[['schedule','定时'],['manual','手动']])+'<button class="button" id="bk-clear">重置</button></div>'
      body = '<section class="panel">' + head((todayOnly?'今日执行记录（':'执行记录（')+filtered.length+'）',bar) +
        (filtered.length ? rowsTable(['目标实例','开始时间','触发方式','大小 / 耗时','状态','文件 / 说明','操作'],filtered.map(r=>[
          `<b class="bk-path">${esc(r.target)}</b>`,esc(stamp(r.started_at)),(r.trigger==='manual'?'手动':'定时')+sub(engineLabel(r.engine)),
          (r.file_size ? fmtSize(r.file_size) : '—') + sub(r.finished_at ? fmtDur(r.duration) : '—'),statusBadge(r.status),
          `<span class="bk-note ${r.error?'bk-error':''}">${esc(r.error || r.file_path?.split('/').pop() || r.log || '—')}</span>`,
          link('log',r.id,'查看日志')
        ])) : '<p class="empty">'+(runs.length?'没有匹配记录，请调整筛选条件。':'暂无执行记录，可在备份计划中配置实例。')+'</p>') + '</section>'
    }

    rootEl.innerHTML = `<div class="pagehead"><h1>备份管理</h1><button class="button" id="bk-show-sql">备份账号 SQL</button></div>
      <div class="tabs">${nav}</div>${body}${runs.length>=200?'<p class="muted">日志列表仅展示最近 200 条记录。</p>':''}`
    const refresh = rootEl.querySelector('#bk-refresh')
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true
      refresh.textContent = '刷新中…'
      await load()
      refresh.disabled = false
      refresh.textContent = '刷新'
    }
    rootEl.querySelectorAll('[data-summary],[data-bk-all]').forEach(button=>button.onclick=()=>{
      const key = button.dataset.summary
      if (key==='instances') { location.hash='instances'; return }
      tab = key==='plans'?'plans':'logs'
      filterUid = filterTrigger = ''
      filterStatus = key==='failed'?'failed':''
      todayOnly = key==='logs' || key==='failed'
      paint()
    })
    const failures = rootEl.querySelector('[data-bk-failures]')
    if (failures) failures.title = '查看所有失败记录'
    failures?.addEventListener('click',()=>{
      filterUid = filterTrigger = ''
      todayOnly = false
      filterStatus = 'failed'
      tab = 'logs'
      paint()
    })
    rootEl.querySelector('#bk-show-sql').onclick = openSqlDialog
    rootEl.querySelectorAll('[data-bk-tab]').forEach(b => b.onclick = () => { tab = b.dataset.bkTab; paint() })
    rootEl.querySelectorAll('[data-bk-edit]').forEach(b => b.onclick = () => {
      const it = instances.find(x => x.uid === b.dataset.bkEdit)
      if (it) openPolicyDialog(it)
    })
    rootEl.querySelectorAll('[data-bk-run]').forEach(b => b.onclick = async () => {
      const item = instances.find(it=>it.uid===b.dataset.bkRun)
      if (!item?.policy) return
      const ok = await confirmModal({
        title: '立即执行' + engineLabel(item.policy.engine),
        subtitle: item.target,
        pairs: [['目标实例', item.target], ['备份方式', engineLabel(item.policy.engine)], ['保存目录', item.policy.nas_dir], ['保留天数', item.policy.retain_days + ' 天']],
        note: '备份将在目标机后台流式压缩直写 NAS，完成后自动清理超期旧备份。',
        confirmText: '立即备份',
      })
      if (!ok) return
      b.disabled = true
      try {
        await req('/api/backup/run', {uid: b.dataset.bkRun})
        say('任务已排队，等待 Agent 接收')
        todayOnly = false
        filterUid = item.uid
        filterStatus = filterTrigger = ''
        tab = 'logs'
        paint()
        load()
      } catch (err) { say(err.message); b.disabled = false }
    })
    rootEl.querySelectorAll('[data-bk-log]').forEach(b => b.onclick = () => {
      const r = runs.find(x => x.id === b.dataset.bkLog)
      if (r) openLogDialog(r)
    })
    const fUid = rootEl.querySelector('#bk-f-uid')
    if (fUid) {
      rootEl.querySelector('#bk-clear').onclick = () => { todayOnly = false; filterUid = filterStatus = filterTrigger = ''; paint() }
      fUid.onchange = e => { filterUid = e.target.value; paint() }
      rootEl.querySelector('#bk-f-status').onchange = e => { filterStatus = e.target.value; paint() }
      rootEl.querySelector('#bk-f-trigger').onchange = e => { filterTrigger = e.target.value; paint() }
    }
  }

  let request = 0
  async function load() {
    clearTimeout(pollTimer)
    if (!rootEl) return
    const id = ++request
    try {
      const data = await req('/api/backup')
      if (id !== request || !rootEl) return
      if (!rootEl.querySelector('.tabs') || JSON.stringify(data)!==JSON.stringify(lastData)) {
        lastData = data
        paint()
      }
      if ((lastData.runs || []).some(pending)) {
        pollTimer = setTimeout(load, 4000)
      }
    } catch (err) {
      if (!rootEl || id !== request) return
      rootEl.innerHTML = `<div class="pagehead"><h1>备份管理</h1></div><section class="panel"><p class="empty warn">${esc(err.message)}</p></section>`
    }
  }

  window.backupUI = {
    mount(el) { rootEl = el; load() },
    dispose() { request++; document.querySelector('.bk-dialog[open]')?.close(); clearTimeout(pollTimer); pollTimer = 0; rootEl = null }
  }
})()
