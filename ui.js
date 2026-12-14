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
})()
