// Deliberately isolated mocks. Unexpected requests fail instead of touching production.
const API_BASE='';let HANA_DEMO=false,HANA_QUERY_BUSY=false,HANA_LAST_DATA={columns:['BELNR','AMOUNT','HIDDEN'],rows:[['0000000001','12.25','secret'],['0000000002','18.20','secret']],month:'2026-12'},HANA_RESULT_TABLE='ZBSEGAI',HANA_RESULT_MONTH='2026-12';
let HANA_COLUMNS=[{name:'BELNR',type:'NVARCHAR'},{name:'AMOUNT',type:'DECIMAL'}];let month='2026-12',writes=0,previews=0,pages=0,offsets=[];
const escapeHtml=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const hanaField=()=>month,hanaFieldVisible=n=>n!=='HIDDEN',hanaColumnLabel=n=>({BELNR:'会计凭证编号',AMOUNT:'金额'}[n]||n);
async function credSync(){return true}function credAll(){return [{id:'fixture',appId:'cli_fixture',name:'测试应用（模拟）',kind:'app',hasSecret:true}]}
async function apiGet(url){if(!url.startsWith('/api/auth/oauth/session?'))throw Error('Unexpected real request');return {success:true,data:{status:'ok',state:'mockstate',name:'模拟用户'}}}
async function apiPost(){throw Error('Mock must not authorize real user')}
window.fetch=async(url,options)=>{const body=JSON.parse(options.body),path=String(url).split('/').pop();let data;
 if(path==='discover'){pages++;data={items:body.cursor.kind==='drive'?[{token:'basefixture',name:'模拟SAP同步表',path:'我的云空间'}]:[],children:body.cursor.kind==='drive'&&!body.cursor.token?[{kind:'drive',token:'childfixture',path:'子目录'}]:[]};}
 else if(path==='tables')data={items:[{table_id:'tblfixture',name:'账务数据'}],app:{name:'模拟SAP同步表'}};
 else if(path==='preview'){previews++;if(body.columns.length!==2||body.rows[0][0]!=='0000000001'||body.rows[0].length!==2)throw Error('Snapshot lost leading zero or selected columns');data={ready:true,session:'fixture-session',row_count:2,new_fields:1,mappings:[{source:'BELNR',label:'会计凭证编号',target:'会计凭证编号',type:1,action:'match'},{source:'AMOUNT',label:'金额',target:'金额',type:2,action:'create'}],sample:[{fields:{会计凭证编号:'0000000001',金额:12.25}}]};}
 else if(path==='execute'){writes++;offsets.push(body.offset);data={synced:body.offset+1,total:2,new_fields:1,done:body.offset===1};}
 else if(path==='history')data=body.session?{item:{context:{base_name:'模拟SAP同步表',table_name:'账务数据'},synced:2,total:2,new_fields:1},events:[{at:1700000000,kind:'started',message:'用户确认开始同步',rows:0,synced:0},{at:1700000001,kind:'batch_completed',message:'本批确认追加2行',rows:2,synced:2}]}:{items:[{session:'historyfixture',created:1700000000,context:{base_name:'模拟SAP同步表',table_name:'账务数据',credential_name:'测试应用'},state:'completed',total:2,synced:2,remaining:0,new_fields:1}],total:1,next_offset:1,has_more:false,unreadable:0};
 else if(path==='note')data={ok:true};
 else throw Error('Unexpected real request '+path);
 return {ok:true,status:200,json:async()=>({success:true,data})};};
async function runHanaBaseSelftest(){
 let pass=0,total=0;function check(name,fn){total++;const li=document.createElement('li');try{if(!fn())throw Error('assertion failed');pass++;li.className='pass';li.textContent='通过 · '+name;}catch(e){li.className='fail';li.textContent='失败 · '+name+'：'+e.message;}document.getElementById('results').append(li);}
 const settle=async pred=>{for(let i=0;i<100;i++){if(pred())return;await new Promise(r=>setTimeout(r,10));}throw Error('Test timeout')};
 try{
 check('快照只包括显示字段并保留编号前导零',()=>{const s=hanaBaseSnapshot();return s.columns.length===2&&s.rows.length===2&&s.rows[0][0]==='0000000001'});
 HANA_DEMO=true;check('模拟数据禁止写入',()=>{try{hanaBaseSnapshot();return false}catch{return true}});HANA_DEMO=false;
 month='2026-11';check('月份改变必须重新查询',()=>{try{hanaBaseSnapshot();return false}catch{return true}});month='2026-12';
 check('飞书链接解析不接受外部网站',()=>{try{hanaBaseToken('https://evil.example/base/foo');return false}catch{return hanaBaseToken('https://example.feishu.cn/base/basefixture?table=x')==='basefixture'}});
 await hanaBaseOpen();const d=document.querySelector('.hana-base-dialog'),el=s=>d.querySelector('[data-'+s+']');
 check('点击入口显示凭证下拉，未授权不能写入',()=>el('credential').options.length===2&&el('start').disabled&&writes===0);
 el('credential').value='fixture';await el('credential').onchange();
 check('选凭证读取用户可见表格并递归子目录',()=>pages===5&&el('base').options.length===2&&el('identity').textContent.includes('模拟用户')&&writes===0);
 check('已有后台授权自动复用并隐藏重复授权入口',()=>el('auth').hidden&&el('identity').textContent.includes('无需重复授权'));
 el('base').value='basefixture';el('base').onchange();await settle(()=>!el('table').disabled);
 check('多维表格内必须选择目标数据表',()=>el('table').options.length===2&&el('start').disabled);
 el('table').value='tblfixture';el('table').onchange();await el('preview-button').onclick();
 check('预览匹配已有字段、展示新增字段，不自动写入',()=>previews===1&&writes===0&&!el('start').disabled&&el('preview').textContent.includes('新增字段'));
 check('转换后样例保留编号并显示数字',()=>el('preview').textContent.includes('0000000001')&&el('preview').textContent.includes('12.25'));
 await el('start').onclick();check('确认后串行追加并更新进度',()=>writes===2&&JSON.stringify(offsets)==='[0,1]'&&el('status').textContent.includes('同步完成')&&el('status').textContent.includes('2 / 2'));
 check('结束后禁止重复点击同一同步',()=>el('start').disabled);
 check('弹窗有同步数据和同步历史两个页签',()=>!!el('tab-history')&&el('history-panel').hidden&&!el('sync-panel').hidden);
 await el('tab-history').onclick();
 check('历史展示事件目标、状态和数据量',()=>!el('history-panel').hidden&&el('sync-panel').hidden&&el('history-list').textContent.includes('模拟SAP同步表')&&el('history-list').textContent.includes('已确认 2 行')&&el('history-list').textContent.includes('新增字段 1 个'));
 await el('history-list').querySelector('button').onclick();
 check('可查看同步事件和每次确认的数据量',()=>el('history-detail').textContent.includes('用户确认开始同步')&&el('history-detail').textContent.includes('本事件 2 行')&&el('history-detail').textContent.includes('累计 2 行'));
 el('tab-sync').onclick();check('切回同步页保留原目标与表单',()=>!el('sync-panel').hidden&&el('history-panel').hidden&&el('table').value==='tblfixture'&&writes===2);
 d.close();document.getElementById('summary').textContent=pass+' / '+total+' 项通过';
 }catch(e){document.getElementById('summary').textContent='自测未完成：'+e.message;}
}
