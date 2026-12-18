async function renderUsers(){
  const box=byId('users')
  try {
    const accounts=await api('/api/users')
    const roles={dba:'管理员',operator:'运维',reader:'只读'}
    const labels={reset:'重置密码',enable:'启用',disable:'停用',revoke:'强制退出'}
    const rows=accounts.map(u=>[
      '<b>'+esc(u.name)+'</b>',roles[u.role],u.enabled?badge('正常','ok'):badge('停用','warn'),
      u.last_login?stamp(u.last_login):'尚未登录',
      u.name==='dba'?'当前账号':`<div class="flex">${['reset',u.enabled?'disable':'enable','revoke'].map(k=>`<button class="button" data-action="${k}" data-name="${esc(u.name)}">${labels[k]}</button>`).join('')}</div>`
    ])
    box.innerHTML=`<div class="pagehead"><h1>用户管理</h1><button class="button primary" id="new-user">＋ 新建用户</button></div>
      <section class="panel"><div class="panel-head"><h2>平台账号（${accounts.length}）</h2></div>
      ${rowsTable(['账号','权限','状态','最近登录','操作'],rows)}</section>
      <section class="panel"><div class="panel-head"><h2>权限说明</h2></div>
      <p class="hint">只读账号可查看监控、资产、备份记录和已有诊断结果。运维账号还可编辑资产、运行巡检、管理备份及使用 SQL 终端。</p>
      <p class="hint">仅 dba 可管理用户、设置通知、部署 Agent 或移除主机。停用账号或重置密码后，该用户需要重新登录。</p></section>`
    byId('new-user').onclick=()=>accountDialog('create','',renderUsers)
    box.onclick=async e=>{
      const {action,name}=e.target.dataset
      if(!action)return
      if(action==='reset')return accountDialog(action,name,renderUsers)
      if(!await confirmModal({title:labels[action],subtitle:'账号 '+name,confirmText:labels[action],danger:action!=='enable'}))return
      try{await api('/api/users',{action,name});await renderUsers()}catch(err){say(err.message)}
    }
  }catch(err){box.textContent=err.message}
}
