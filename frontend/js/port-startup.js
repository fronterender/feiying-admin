/* Browser prompt for this instance's actual listening port. */
async function platformPortPrompt(){
  if(window.parent!==window)return;
  let response;try{response=await apiGet('/api/startup/status',{cache:'no-store'});}catch{return;}
  const state=response?.success?response.data:null;
  if(!state?.conflict||state.preferred!==8899||!state.canTakeover||document.getElementById('platform-port-prompt'))return;
  const dialog=document.createElement('dialog');dialog.id='platform-port-prompt';
  dialog.style.cssText='width:min(560px,calc(100vw - 32px));border:1px solid #dbe2ee;border-radius:12px;padding:24px;color:#172033;background:white';
  dialog.innerHTML='<h2 style="margin-top:0;font-size:19px">8899端口已被占用</h2><p data-port-info></p><p>关闭占用应用可能导致其未保存内容或正在执行的任务丢失。请先保存其他应用中的工作。</p><p data-port-status role="status" aria-live="polite"></p><div style="display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap"><button class="btn btn-light" type="button" data-keep>继续使用当前端口</button><button class="btn btn-primary" type="button" data-takeover>关闭占用应用并使用8899</button></div>';
  dialog.querySelector('[data-port-info]').textContent='当前程序已使用 '+state.actual+' 端口启动。占用8899的应用：'+(state.owner?.name||'暂未识别，可手动关闭后重试')+'。仅处理该端口的占用应用，不关闭其他程序。';
  document.body.appendChild(dialog);const status=dialog.querySelector('[data-port-status]'),button=dialog.querySelector('[data-takeover]'),keep=dialog.querySelector('[data-keep]');
  keep.onclick=()=>dialog.close();dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  let busy=false;
  dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
  button.onclick=async()=>{
    if(busy)return;
    if(!confirm('将请求关闭占用8899的应用并切换当前程序到8899。未保存内容或执行中任务可能丢失。确认已保存工作并继续？'))return;
    busy=true;button.disabled=keep.disabled=true;status.textContent='正在核对占用应用并切换端口，请勿重复点击…';
    try{
      const r=await apiPost('/api/startup/takeover',{token:state.token,expected_pid:state.owner?.pid??null,confirmed:true},{timeout:20000});
      if(!r?.success||!r.data?.ready||r.data.port!==8899)throw Error(r?.message||'8899启动结果未确认，当前端口仍可使用');
      status.textContent='当前应用已监听8899，正在打开新地址…';
      location.assign('http://127.0.0.1:8899'+location.pathname+location.search+location.hash);
    }catch(e){status.textContent=e.message+'；未强制结束其他进程，当前端口仍保留。';
      try{const fresh=await apiGet('/api/startup/status',{cache:'no-store'});if(fresh?.success)Object.assign(state,fresh.data);}catch{}
    }finally{busy=false;button.disabled=keep.disabled=false;}
  };
  dialog.showModal();
}
