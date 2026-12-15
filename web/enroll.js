(() => {
  const el = id => document.getElementById(id)
  const form = el('ssh-form')
  const password = el('ssh-password')
  const install = el('ssh-install')
  const status = el('ssh-status')
  const pubBox = el('ssh-pubkey-box')
  const pubText = el('ssh-pubkey')
  const sqlBox = el('ssh-monitor-sql-box')
  const sqlText = el('ssh-monitor-sql')
  const MONITOR_SQL = [
    "CREATE USER IF NOT EXISTS 'monitor'@'localhost' IDENTIFIED BY 'Mo@2026';",
    "CREATE USER IF NOT EXISTS 'monitor'@'127.0.0.1' IDENTIFIED BY 'Mo@2026';",
    "GRANT PROCESS, REPLICATION CLIENT, SELECT ON *.* TO 'monitor'@'localhost';",
    "GRANT PROCESS, REPLICATION CLIENT, SELECT ON *.* TO 'monitor'@'127.0.0.1';",
    'FLUSH PRIVILEGES;'
  ].join('\n')
  let authMode = 'password', pending = false

  function show(text, tone = '') {
    status.hidden = false
    status.textContent = text
    status.dataset.tone = tone
  }

  function setMode(mode) {
    authMode = mode
    el('ssh-auth-mode').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.authMode === mode)))
    el('ssh-password-field').hidden = mode !== 'password'
    password.required = mode === 'password'
    if (mode !== 'password') password.value = ''
    install.hidden = true
    pubBox.hidden = true
    sqlBox.hidden = true
    status.hidden = true
  }

  async function post(path, data) {
    const response = await fetch(path, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)})
    const result = await response.json()
    if (!response.ok) throw Error(result.error || '请求未完成。')
    return result
  }

  async function connect(action) {
    if (pending || !form.reportValidity()) return
    pending = true
    form.dataset.pending = action
    for (const field of form.querySelectorAll('button,input')) field.disabled = true
    pubBox.hidden = true
    sqlBox.hidden = true
    show(action === 'install' ? '正在上传 Agent、检查上报地址并启动服务…' : '正在验证 SSH 连接…')
    try {
      const result = await post('/api/agent/ssh', {
        action, auth_mode: authMode,
        host: el('ssh-host').value.trim(), port: Number(el('ssh-port').value),
        user: el('ssh-user').value.trim(), password: authMode === 'password' ? password.value : '',
        report_url: el('ssh-url').value.trim()
      })
      install.hidden = result.state !== 'ready'
      if (result.state === 'need_pubkey') {
        show(result.message, 'warn')
        if (result.pubkey) {
          pubText.value = result.pubkey
          pubBox.hidden = false
        }
      } else if (result.state === 'password') {
        show(result.message, 'warn')
      } else if (result.state === 'ready') {
        show('已通过' + (result.method === 'key' ? '密钥' : '密码') + '登录 ' + result.hostname + '。确认后将安装并启动 Agent。', 'ok')
      } else if (result.state === 'installed') {
        password.value = ''
        show('已安装并启动 ' + result.hostname + ' 的 Agent。请在目标 MySQL 中执行下方 SQL 创建监控账户，创建后平台会自动发现并开始采集。', 'ok')
        sqlText.value = MONITOR_SQL
        sqlBox.hidden = false
        el('copy-monitor-sql-status').textContent = ''
      }
    } catch (error) {
      show(error.message, 'warn')
    } finally {
      for (const field of form.querySelectorAll('button,input')) field.disabled = false
      pending = false
      delete form.dataset.pending
    }
  }

  el('ssh-auth-mode').addEventListener('click', event => {
    const btn = event.target.closest('button[data-auth-mode]')
    if (btn && !pending) setMode(btn.dataset.authMode)
  })
  form.addEventListener('submit', event => { event.preventDefault(); connect('check') })
  install.addEventListener('click', () => connect('install'))
  for (const id of ['ssh-host', 'ssh-port', 'ssh-user', 'ssh-url', 'ssh-password']) el(id).addEventListener('input', () => {
    install.hidden = true
    if (id !== 'ssh-password') {
      pubBox.hidden = true
      sqlBox.hidden = true
      status.hidden = true
    }
  })
  el('copy-pubkey').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(pubText.value)
      el('copy-pubkey-status').textContent = '公钥已复制'
    } catch {
      pubText.select()
      el('copy-pubkey-status').textContent = '请手动复制上方选中的公钥'
    }
  })
  el('copy-monitor-sql').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(sqlText.value)
      el('copy-monitor-sql-status').textContent = 'SQL 已复制'
    } catch {
      sqlText.select()
      el('copy-monitor-sql-status').textContent = '请手动复制上方选中的 SQL'
    }
  })
  window.addEventListener('hashchange', () => {
    if (location.hash !== '#agent') {
      password.value = ''
      install.hidden = pubBox.hidden = sqlBox.hidden = status.hidden = true
      el('manual-agent-config').value = ''
      el('manual-agent-config').hidden = true
    }
  })
  setMode('password')
  fetch('/api/agent').then(r => r.json()).then(info => {
    if (!el('ssh-url').value) el('ssh-url').value = info.report_url
  }).catch(() => {})
  el('copy-agent-config').addEventListener('click', async () => {
    const note = el('copy-agent-status'), field = el('manual-agent-config')
    try {
      const result = await post('/api/agent/config', {report_url: el('ssh-url').value.trim()})
      try {
        await navigator.clipboard.writeText(result.config)
        note.textContent = '已复制。请仅粘贴到目标服务器的 Agent 配置中。'
      } catch {
        field.value = result.config
        field.hidden = false
        field.select()
        note.textContent = '请复制已选中的上报配置。'
      }
    } catch (error) { note.textContent = error.message }
  })
})()
