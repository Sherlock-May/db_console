(() => {
  const root = document.documentElement
  const system = matchMedia('(prefers-color-scheme: dark)')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const modes = {system:'跟随系统',light:'浅色',dark:'深色'}
  const read = key => { try { return localStorage.getItem(key) } catch { return null } }
  const save = (key,value) => { try { localStorage.setItem(key,value) } catch {} }
  let mode = read('cmdb-theme')
  if (!Object.hasOwn(modes,mode)) mode = 'system'
  function apply() {
    root.dataset.theme = mode === 'system' ? (system.matches ? 'dark' : 'light') : mode
    const label = document.querySelector('#theme-menu summary span')
    if (label) label.textContent = modes[mode]
    document.querySelectorAll('[data-theme-choice]').forEach(control =>
      control.setAttribute('aria-pressed',String(control.dataset.themeChoice===mode)))
  }
  apply()
  system.addEventListener('change',apply)

  function init() {
    const theme = document.querySelector('#theme-menu')
    theme.addEventListener('click',event=>{
      const value = event.target.closest('[data-theme-choice]')?.dataset.themeChoice
      if (!Object.hasOwn(modes,value)) return
      mode = value
      save('cmdb-theme',mode)
      apply()
      theme.open = false
      theme.querySelector('summary').focus()
    })
    document.addEventListener('pointerdown',event=>{
      if (theme.open && !theme.contains(event.target)) theme.open=false
    })
    theme.addEventListener('keydown',event=>{
      if (event.key === 'Escape' && theme.open) {
        theme.open = false
        theme.querySelector('summary').focus()
      }
    })
    apply()
  }
  document.addEventListener('DOMContentLoaded',init,{once:true})
  let routeAnimation
  window.workspaceUI = {enter(node) {
    routeAnimation?.cancel()
    if (reduced.matches || !node?.animate) return
    const style = getComputedStyle(root)
    const duration = parseFloat(style.getPropertyValue('--motion-page'))
    if (!duration) return
    routeAnimation = node.animate([{opacity:.76,transform:'translateY(5px)'},{opacity:1,transform:'translateY(0)'}],
      {duration,easing:style.getPropertyValue('--ease-out').trim()})
  }}

  const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
  window.confirmModal = ({title='确认操作', subtitle='', items=[], pairs=[], note='', confirmText='确认', cancelText='取消', danger=false}) =>
    new Promise(resolve => {
      const dialog = document.createElement('dialog')
      dialog.className = 'cm-dialog' + (danger ? ' cm-danger' : '')
      dialog.setAttribute('aria-label', title)
      const iconPath = danger
        ? 'M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z'
        : 'M12 15V3m-5 5 5-5 5 5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2'
      const listHtml = items.length
        ? `<div class="cm-list">${items.map(it =>
            typeof it === 'string'
              ? `<div class="cm-item"><b>${escHtml(it)}</b></div>`
              : `<div class="cm-item"><div><b>${escHtml(it.name)}</b>${it.sub ? `<span>${escHtml(it.sub)}</span>` : ''}</div>
                ${it.to ? `<code>${escHtml(it.from)} → <strong>${escHtml(it.to)}</strong></code>` : ''}</div>`
          ).join('')}</div>`
        : ''
      const pairsHtml = pairs.length
        ? `<dl class="cm-pairs">${pairs.map(([k,v]) => `<div><dt>${escHtml(k)}</dt><dd>${escHtml(v)}</dd></div>`).join('')}</dl>`
        : ''
      const noteHtml = note ? `<p class="cm-note">${escHtml(note)}</p>` : ''
      dialog.innerHTML =
        `<div class="cm-head">
          <div class="cm-title-wrap">
            <span class="cm-icon"><svg class="icon" viewBox="0 0 24 24"><path d="${iconPath}"/></svg></span>
            <div><h3>${escHtml(title)}</h3>${subtitle ? `<p class="cm-sub">${escHtml(subtitle)}</p>` : ''}</div>
          </div>
          <button type="button" class="cm-x" data-cm="cancel" aria-label="关闭">×</button>
        </div>
        <div class="cm-body">${pairsHtml}${listHtml}${noteHtml}</div>
        <div class="cm-foot">
          <button type="button" class="button" data-cm="cancel">${escHtml(cancelText)}</button>
          <button type="button" class="button ${danger ? 'danger' : 'primary'}" data-cm="ok">${escHtml(confirmText)}</button>
        </div>`
      let done = false
      const finish = ok => {
        if (done) return
        done = true
        dialog.close()
        dialog.remove()
        resolve(ok)
      }
      dialog.addEventListener('cancel', e => { e.preventDefault(); finish(false) })
      dialog.addEventListener('click', e => {
        if (e.target === dialog) { finish(false); return }
        const act = e.target.closest('[data-cm]')?.dataset.cm
        if (act === 'ok') finish(true)
        else if (act === 'cancel') finish(false)
      })
      document.body.append(dialog)
      dialog.showModal()
      dialog.querySelector(danger ? '.cm-foot [data-cm="cancel"]' : '[data-cm="ok"]').focus()
    })
})()
