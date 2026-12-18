(() => {
  const channel = new BroadcastChannel('cmdb-account')
  channel.onmessage=()=>location.reload()
  function signedOut(){
    channel.postMessage('logout')
    history.replaceState(null,'','/')
    location.reload()
  }
  const fetchPage = window.fetch.bind(window)
  window.fetch = async (...args) => {
    const response = await fetchPage(...args)
    if (response.status === 401) location.reload()
    return response
  }
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
  let last = 0
  function activity(){
    if (Date.now()-last < 30000) return
    last = Date.now()
    api('/api/activity',{}).catch(()=>{last=0})
  }
  for (const type of ['pointerdown','keydown','wheel']) document.addEventListener(type,activity,{passive:true})
  const menu = byId('account-menu')
  document.addEventListener('pointerdown',e=>{if(!menu.contains(e.target))menu.open=false})
  byId('sign-out').onclick = async ()=>{
    try {
      await api('/api/logout',{})
      signedOut()
    } catch(e){say(e.message)}
  }
  window.accountDialog = (action,name,done)=>{
    menu.open=false
    const title = {create:'新建用户',reset:'重置密码',password:'修改密码'}[action]
    const dialog=document.createElement('dialog')
    dialog.className='meta account-dialog'
    dialog.setAttribute('aria-label',title)
    dialog.innerHTML=`<form method="dialog"><div class="panel-head"><h2>${title}</h2></div>
      <div class="fields">
      <label>账号<input name="name" autocomplete="off" value="${esc(name)}" ${action==='create'?'required maxlength="32" placeholder="小写字母开头，例如 ops01"':'readonly'}></label>
      ${action==='create'?`<label>账号权限<select name="role"><option value="reader">只读</option><option value="operator">运维</option></select></label>`:''}
      ${action==='password'?'<label>当前密码<input name="old" type="password" required autocomplete="current-password"></label>':''}
      <label>新密码<input name="password" type="password" required minlength="12" maxlength="128" autocomplete="new-password" placeholder="至少 12 位"></label>
      <label>确认密码<input name="repeat" type="password" required autocomplete="new-password"></label>
      </div><div class="panel-head"><span role="status"></span><button type="button" class="button">取消</button><button class="button primary">确认</button></div></form>`
    dialog.onclose=()=>dialog.remove()
    dialog.querySelector('[type=button]').onclick=()=>dialog.close()
    dialog.querySelector('form').onsubmit=async e=>{
      e.preventDefault()
      const msg=dialog.querySelector('[role=status]')
      const {repeat,...values}=Object.fromEntries(new FormData(e.target))
      if(repeat!==values.password){msg.textContent='两次密码不一致';return}
      const button=dialog.querySelector('.primary')
      button.disabled=true
      try{
        await api(action==='password'?'/api/password':'/api/users',{action,...values})
        dialog.close()
        if(action==='password'){signedOut();return}
        say(title+'成功')
        done()
      }catch(err){msg.textContent=err.message;button.disabled=false}
    }
    document.body.append(dialog)
    dialog.showModal()
  }
  byId('change-password').onclick=()=>accountDialog('password',document.body.dataset.user)
})()
