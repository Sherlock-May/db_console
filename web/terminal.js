window.dbTerminal=(()=>{
  let active
  const IDLE_MS = 1800000

  function dispose(){
    if(!active) return
    const old = active
    active = null
    clearTimeout(old.timer)
    if(old.link) old.call('disconnect').catch(()=>{})
  }

  function asciiTable(columns, rows){
    const text = v => v === null ? 'NULL' : String(v)
    const widths = columns.map((c, i) => Math.max(c.length, ...rows.map(r => text(r[i]).length)))
    const border = '+' + widths.map(w => '-'.repeat(w + 2)).join('+') + '+'
    const line = vals => '| ' + vals.map((v, i) => v + ' '.repeat(Math.max(0, widths[i] - v.length))).join(' | ') + ' |'
    return [border, line(columns), border, ...rows.map(r => line(r.map(text))), border].join('\n')
  }

  function verticalTable(columns, rows){
    const width = Math.max(...columns.map(c => c.length), 1)
    return rows.map((row, idx) =>
      `*************************** ${idx + 1}. row ***************************\n` +
      columns.map((c, i) => `${c.padStart(width, ' ')}: ${row[i] === null ? 'NULL' : row[i]}`).join('\n')
    ).join('\n')
  }

  function sec(ms){ return ((ms || 0) / 1000).toFixed(2) }

  async function mount(r, tab, notice=''){
    dispose()
    const root = byId('body')
    const ctx = active = {link: '', r, call}
    const q = s => root.querySelector(s)
    let dbname = '', busy = false, hist = [], histPos = -1, draft = ''

    function resetIdle(){
      clearTimeout(ctx.timer)
      if(!ctx.link) return
      ctx.timer = setTimeout(() => {
        if(active !== ctx) return
        const old = ctx.link
        ctx.link = ''
        call('disconnect', {link: old}).catch(()=>{})
        mount(r, 'terminal', '已超过 30 分钟无操作，连接已自动断开，请重新登录。')
      }, IDLE_MS)
    }

    async function call(action, options={}){
      const res = await fetch('/api/terminal', {
        method: 'POST',
        keepalive: action === 'disconnect',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({action, uid: r.i.uid, link: ctx.link, ...options})
      })
      const data = await res.json()
      if(!res.ok) throw Error(data.error || '终端请求失败')
      if(active === ctx && ctx.link) resetIdle()
      return data
    }

    if(tab === 'history'){
      root.innerHTML = `<section class="panel terminal"><div class="panel-head"><h2>执行历史 · 最近 200 条</h2></div><div class="cli-pad"><p class="empty">正在读取…</p></div></section>`
      try{
        const data = await call('history')
        if(active !== ctx) return
        root.innerHTML = `<section class="panel terminal"><div class="panel-head"><h2>执行历史 · 最近 200 条</h2></div>${
          rowsTable(['执行时间','用户','目标','账号','库','语句','摘要','状态','耗时 ms','行数','详情'],
            data.records.map(([ts, ...cols]) => [stamp(ts), ...cols.map(esc)]))}</section>`
      }catch(e){
        if(active === ctx) root.innerHTML = `<section class="panel terminal"><p class="empty warn">${esc(e.message)}</p></section>`
      }
      return
    }

    let info = {ip: r.h.ip || '', port: String(r.i.port || r.i.ports?.[0] || '')}
    try{ info = await call('status') }catch{}
    if(active !== ctx) return

    root.innerHTML = `<section class="panel terminal">
      <div class="panel-head"><h2>MySQL 终端</h2><span class="muted">闲置 30 分钟自动断开</span></div>
      <div role="status" class="term-note bad" ${notice ? '' : 'hidden'}>${esc(notice)}</div>
      <div class="gate">
        <form id="cli-login">
          <div class="cli-addr">
            <label>数据库 IP<input name="host" required value="${esc(info.ip)}" placeholder="10.0.30.138" autocomplete="off"></label>
            <label>端口<input name="port" required value="${esc(info.port)}" placeholder="3306" autocomplete="off"></label>
          </div>
          <label>MySQL 账号<input name="account" required maxlength="64" placeholder="例如 dba / root" autocomplete="off"></label>
          <label>MySQL 密码<input name="password" type="password" maxlength="1024" autocomplete="off"></label>
          <button class="button primary" type="submit">连接终端</button>
        </form>
      </div>
    </section>`

    const loginForm = q('#cli-login')
    loginForm.elements.account.focus()
    loginForm.onsubmit = async e => {
      e.preventDefault()
      const note = q('.term-note')
      const btn = loginForm.querySelector('button')
      const values = Object.fromEntries(new FormData(loginForm))
      btn.disabled = true
      note.hidden = true
      try{
        const data = await call('connect', values)
        if(active !== ctx){ call('disconnect', {link: data.link}).catch(()=>{}); return }
        ctx.link = data.link
        dbname = data.database || ''
        resetIdle()
        openShell(data)
      }catch(err){
        if(active !== ctx) return
        note.textContent = err.message
        note.hidden = false
        btn.disabled = false
      }
    }

    function openShell(meta){
      const banner = [
        `Welcome to the MySQL monitor.  Commands end with ; or \\G.`,
        `Your MySQL connection id is ${meta.connection_id}`,
        `Server version: ${meta.version}`,
        ``,
        `Type 'clear' to clear screen, 'exit' or 'quit' to disconnect. (Shift+Enter 换行，↑/↓ 翻历史)`
      ].join('\n')

      root.innerHTML = `<section class="panel terminal">
        <div class="panel-head cli-bar">
          <div class="flex"><strong class="mono">${esc(meta.account)}@${esc(meta.host)}:${esc(meta.port)}</strong><span class="muted">闲置 30 分钟自动断开</span></div>
          <div class="flex"><button type="button" class="button" data-cli="clear">清屏</button><button type="button" class="button" data-cli="disconnect">断开连接</button></div>
        </div>
        <div class="cli-screen" id="cli-screen">
          <pre class="cli-out" id="cli-out">${esc(banner)}</pre>
          <div class="cli-input-row">
            <span class="cli-prompt" id="cli-prompt">${esc(promptText())}</span>
            <textarea id="cli-cmd" rows="1" spellcheck="false" autocomplete="off" autocapitalize="off" aria-label="MySQL 命令行输入"></textarea>
          </div>
        </div>
      </section>`

      const screen = q('#cli-screen')
      const out = q('#cli-out')
      const prompt = q('#cli-prompt')
      const cmd = q('#cli-cmd')

      function promptText(){ return dbname ? `mysql [${dbname}]>` : 'mysql>' }
      function append(text, cls=''){
        if(!text) return
        const span = document.createElement('span')
        if(cls) span.className = cls
        span.textContent = '\n' + text
        out.append(span)
        screen.scrollTop = screen.scrollHeight
      }
      function resize(){
        cmd.style.height = 'auto'
        cmd.style.height = Math.min(cmd.scrollHeight, 160) + 'px'
      }

      root.querySelector('[data-cli=clear]').onclick = () => { out.textContent = ''; cmd.focus() }
      root.querySelector('[data-cli=disconnect]').onclick = async () => {
        const old = ctx.link
        ctx.link = ''
        clearTimeout(ctx.timer)
        if(old) await call('disconnect', {link: old}).catch(()=>{})
        if(active === ctx) mount(r, 'terminal')
      }
      screen.onclick = () => { if(!window.getSelection()?.toString()) cmd.focus() }
      cmd.oninput = resize

      async function submitCommand(){
        if(busy || !ctx.link) return
        const raw = cmd.value.trim()
        cmd.value = ''
        resize()
        if(!raw){ append(promptText()); return }
        hist.push(raw)
        if(hist.length > 200) hist.shift()
        histPos = hist.length
        draft = ''
        append(`${promptText()} ${raw}`, 'cli-echo')
        const lower = raw.replace(/;+$/, '').trim().toLowerCase()
        if(lower === 'clear' || lower === '\\! clear'){ out.textContent = ''; return }
        if(lower === 'exit' || lower === 'quit' || lower === '\\q'){
          append('Bye', 'cli-meta')
          const old = ctx.link
          ctx.link = ''
          clearTimeout(ctx.timer)
          await call('disconnect', {link: old}).catch(()=>{})
          if(active === ctx) setTimeout(() => { if(active === ctx) mount(r, 'terminal') }, 350)
          return
        }
        busy = true
        cmd.disabled = true
        try{
          const res = await call('execute', {sql: raw})
          if(active !== ctx) return
          if(res.database !== undefined){
            dbname = res.database
            prompt.textContent = promptText()
          }
          if(res.error){
            append(res.error, 'cli-err')
          }else if(res.message){
            append(res.message, 'cli-meta')
          }else if(res.columns && res.columns.length){
            if(res.rows.length){
              append(res.vertical ? verticalTable(res.columns, res.rows) : asciiTable(res.columns, res.rows))
              append(`${res.rows.length} ${res.rows.length === 1 ? 'row' : 'rows'} in set (${sec(res.elapsed)} sec)${res.truncated ? ' [结果超 1000 行/4 MiB 已截断]' : ''}`, 'cli-meta')
            }else{
              append(`Empty set (${sec(res.elapsed)} sec)`, 'cli-meta')
            }
          }else{
            append(`Query OK, ${res.affected} ${res.affected === 1 ? 'row' : 'rows'} affected (${sec(res.elapsed)} sec)`, 'cli-meta')
          }
          if(res.closed){
            ctx.link = ''
            clearTimeout(ctx.timer)
            append('Connection closed. 请点右上角「断开连接」重新登录。', 'cli-err')
          }
        }catch(err){
          if(active !== ctx) return
          append(err.message, 'cli-err')
          if(err.message.includes('过期') || err.message.includes('断开')){
            ctx.link = ''
            clearTimeout(ctx.timer)
          }
        }finally{
          busy = false
          if(active === ctx && q('#cli-cmd')){
            cmd.disabled = !ctx.link
            if(ctx.link) cmd.focus()
          }
        }
      }

      cmd.onkeydown = e => {
        if(e.key === 'Enter' && !e.shiftKey){
          e.preventDefault()
          submitCommand()
        }else if(e.key === 'l' && e.ctrlKey){
          e.preventDefault()
          out.textContent = ''
        }else if(e.key === 'ArrowUp' && cmd.selectionStart === 0){
          if(!hist.length) return
          e.preventDefault()
          if(histPos === hist.length) draft = cmd.value
          if(histPos > 0) histPos--
          cmd.value = hist[histPos]
          resize()
        }else if(e.key === 'ArrowDown' && cmd.selectionStart === cmd.value.length){
          if(histPos >= hist.length) return
          e.preventDefault()
          histPos++
          cmd.value = histPos === hist.length ? draft : hist[histPos]
          resize()
        }
      }
      cmd.focus()
    }
  }

  window.addEventListener('pagehide', dispose)
  return {mount, dispose}
})()
