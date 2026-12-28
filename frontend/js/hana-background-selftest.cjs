// Reload the actual SAP job controller in fresh JS contexts. No network, credentials or user storage.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const src=fs.readFileSync(__dirname+'/hana-base-sync.js','utf8');
let handle='',remote=null,starts=0,notes=0,failStatus=false;
async function request(path,q){
 if(path==='note'){notes++;remote.ended=true;return {};}
 assert.equal(path,'job');
 if(q.action==='start'){starts++;remote={session:q.session,started:true,running:true,synced:0,total:501,context:{source:'SAP.T',table_name:'目标表'}};return {...remote};}
 assert.equal(q.action,'status');if(failStatus)throw Error(failStatus===true?'offline':failStatus);return remote&&(q.session||remote.running)?{...remote}:null;
}
function tab(){let jobs=new Map(),n=0,closed=false,locked=false;const nodes=new Map();const el=k=>{if(!nodes.has(k))nodes.set(k,{style:{},removeAttribute(){},querySelectorAll(){return [];}});return nodes.get(k);};
 const c=vm.createContext({location:{pathname:'/'},crypto:require('node:crypto').webcrypto,confirm:()=>true,setTimeout:f=>{jobs.set(++n,f);return n;},clearTimeout:i=>jobs.delete(i)});
 vm.runInContext(src,c);const ui=c.hanaSapJobForm({el,request,lock:on=>{locked=on;},text:(k,v)=>el(k).textContent=v,block:on=>el('start').disabled=on,ready(){},closed:()=>closed,remember:id=>handle=id,forget:id=>{if(id===handle)handle='';},pending:()=>handle});
 return {el,ui,locked:()=>locked,close:()=>{closed=true;ui.detach();assert.equal(jobs.size,0);},async tick(){const [key,f]=[...jobs][0];jobs.delete(key);await f();}};
}
(async()=>{
 const first=tab();await first.ui.restore();await first.ui.start({});assert.equal(starts,1);assert.equal(first.locked(),true);first.close();
 remote.synced=200;const second=tab();await second.ui.restore();assert.match(second.el('status').textContent,/200 \/ 501/);assert.equal(second.el('start').disabled,true);assert.equal(starts,1);
 failStatus=true;await second.tick();assert.match(second.el('status').textContent,/未重新提交/);failStatus=false;remote.synced=400;await second.tick();assert.match(second.el('status').textContent,/已确认 400 \/ 501 行/);assert.doesNotMatch(src,/data-job-progress/);second.close();
 remote.running=false;remote.done=true;remote.synced=501;const third=tab();await third.ui.restore();assert.match(third.el('status').textContent,/同步完成.*501 \/ 501/);assert.equal(handle,'');assert.equal(third.el('start').disabled,false);third.close();
 remote={session:'legacy',unknown:true,started:true,synced:0,total:11,error:'回执不明'};handle='legacy';const legacy=tab();await legacy.ui.restore();const btn=legacy.el('job-action');await legacy.ui.restore();assert.equal(legacy.el('job-action'),btn);assert.match(btn.textContent,/已核对/);assert.equal(starts,1);await btn.onclick();assert.equal(notes,1);assert.equal(handle,'');legacy.close();
 failStatus='请在本机页面使用 SAP 同步';remote=null;const denied=tab();await denied.ui.restore();assert.equal(denied.el('start').disabled,true);assert.match(denied.el('status').textContent,/未通过 SAP 本机访问校验/);assert.equal(denied.el('job-action').textContent,'重新检查访问状态');failStatus=false;await denied.el('job-action').onclick();assert.equal(denied.el('start').disabled,false);assert.equal(denied.el('job-actions').hidden,true);assert.equal(starts,1);denied.close();
 console.log('SAP job UI: close/reload, monotonic confirmed rows, disconnect/reconnect, completed without a tab, access denied/recheck, single acknowledgement and no repeated submission: passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
