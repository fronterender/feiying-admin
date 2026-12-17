// Deliberately isolated mocks. Unexpected requests fail instead of touching production.
const API_BASE='';let HANA_DEMO=false,HANA_QUERY_BUSY=false,HANA_LAST_DATA={columns:['BELNR','AMOUNT','HIDDEN'],rows:[['0000000001','12.25','secret'],['0000000002','18.20','secret']],month:'2026-12'},HANA_RESULT_TABLE='ZBSEGAI',HANA_RESULT_MONTH='2026-12';
let HANA_COLUMNS=[{name:'BELNR',type:'NVARCHAR'},{name:'AMOUNT',type:'DECIMAL'}];let month='2026-12',writes=0,previews=0,pages=0,offsets=[],driveCursors=[],failChild=false,missingScope=false,authStarts=0,authScopes=[],failStart=false;
const escapeHtml=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const hanaField=()=>month,hanaFieldVisible=n=>n!=='HIDDEN',hanaColumnLabel=n=>({BELNR:'会计凭证编号',AMOUNT:'金额'}[n]||n);
async function credSync(){return true}function credAll(){return [{id:'fixture',appId:'cli_fixture',name:'测试应用（模拟）',kind:'app',hasSecret:true}]}
async function apiGet(url){if(url.startsWith('/api/auth/oauth/result?')){missingScope=false;return {success:true,data:{status:'ok',state:'new-user-state',name:'模拟用户',auto_refresh:true}};}if(!url.startsWith('/api/auth/oauth/session?'))throw Error('Unexpected real request');return {success:true,data:{status:'ok',state:'mockstate',name:'模拟用户'}}}
async function apiPost(url,body){if(url!=='/api/auth/oauth/start')throw Error('Mock must not write real user');authStarts++;authScopes=body.scopes;if(failStart)return {success:false,message:'模拟授权窗口失败'};return {success:true,data:{state:'new-user-state',url:'https://accounts.feishu.cn/open-apis/authen/v1/authorize?state=mock'}};}
window.fetch=async(url,options)=>{const body=JSON.parse(options.body),path=String(url).split('/').pop();let data;
 if(path==='discover'){if(body.cursor.kind!=='drive')throw Error('不能读取搜索或知识库');pages++;driveCursors.push(body.cursor);if(missingScope)return {ok:true,status:200,json:async()=>({success:false,message:'飞书接口失败 code 99991679 required drive:drive:readonly'})};if(failChild&&body.cursor.token)throw Error('云盘子目录无权限');data={items:[{token:body.cursor.page==='second'?'basefixture2':'basefixture',name:'模拟SAP同步表',path:'用户云盘'}],children:!body.cursor.token&&!body.cursor.page?[{kind:'drive',token:'childfixture',path:'子目录'},{kind:'drive',token:'',page:'second',path:'用户云盘'}]:[]};}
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
 check('只读取用户云盘多维表格并递归子目录，无搜索知识库请求',()=>pages===3&&driveCursors.every(c=>c.kind==='drive')&&driveCursors.some(c=>c.page==='second')&&el('base').options.length===3&&el('identity').textContent.includes('模拟用户')&&writes===0);
 check('移除读取/验证链接入口且选择凭证后自动加载并按token去重',()=>!el('load')&&!el('link')&&!el('add')&&el('inventory').hidden&&el('status').hidden&&el('inventory').textContent===''&&el('status').textContent===''&&el('base').options.length===3);
 failChild=true;await el('credential').onchange();check('子目录缺权保留云盘结果并提示部分完成',()=>!el('inventory').hidden&&el('inventory').textContent.includes('云盘部分读取完成')&&el('inventory').textContent.includes('子目录')&&el('base').options.length===3&&writes===0);failChild=false;
 check('已有后台授权自动复用并隐藏重复授权入口',()=>el('auth').hidden&&el('identity').textContent.includes('无需重复授权'));
 missingScope=true;await el('credential').onchange();check('已有授权缺少云盘scope时显示补授权而非反复开通',()=>!el('auth').hidden&&el('auth').textContent==='补充用户授权'&&el('status').textContent.includes('应用权限已开通')&&authStarts===0);
 const oldOpen=window.open,oldInterval=window.setInterval;let poll;window.open=()=>({close(){},location:{href:''}});window.setInterval=fn=>{poll=fn;return 123456};
 try{failStart=true;await el('auth').onclick();check('补授权发起失败保留原用户授权和读取入口',()=>authStarts===1&&el('status').textContent.includes('原有用户授权未撤销')&&!el('auth').hidden);failStart=false;await el('auth').onclick();await el('auth').onclick();check('补授权请求包含正确scope且不复用旧缺权会话',()=>authStarts===2&&authScopes.includes('drive:drive:readonly')&&!authScopes.includes('drive:drive.metadata:readonly')&&authScopes.includes('offline_access'));
 if(poll)await poll();check('补授权成功重新读取云盘并恢复复用',()=>el('auth').hidden&&!el('base-trigger').disabled&&el('base').options.length===3&&authStarts===2);await el('credential').onchange();check('补授权后正常读取不重复请求授权',()=>authStarts===2&&el('auth').hidden);
 }finally{window.open=oldOpen;window.setInterval=oldInterval;failStart=false;missingScope=false;}
 check('白底自定义列表每项含图标和目录路径',()=>{const rows=el('base-menu').querySelectorAll('[role="option"]');return el('base').hidden&&rows.length===2&&[...rows].every(r=>!!r.querySelector('svg')&&r.querySelector('.hb-base-path').textContent)&&getComputedStyle(el('base-menu')).backgroundColor==='rgb(255, 255, 255)'&&[...rows].every(r=>getComputedStyle(r).backgroundColor==='rgb(255, 255, 255)')});
 el('base-trigger').click();check('点击白底选择框展开列表',()=>!el('base-menu').hidden&&el('base-trigger').getAttribute('aria-expanded')==='true');
 const choice=el('base-menu').querySelector('[data-token="basefixture"]');choice.click();await settle(()=>!el('table').disabled);check('图标列表选中加载数据表且回显名称',()=>el('base').value==='basefixture'&&el('base-menu').hidden&&el('base-trigger').textContent.includes('模拟SAP同步表')&&!!el('base-trigger').querySelector('svg')&&el('base-menu').querySelector('[aria-selected="true"]').dataset.token==='basefixture');
 el('base-trigger').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));const firstFocus=document.activeElement;el('base-menu').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}));check('列表支持键盘选择和Escape关闭',()=>{const rows=[...el('base-menu').querySelectorAll('[role="option"]')],end=document.activeElement;el('base-menu').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return rows.includes(firstFocus)&&end===rows.at(-1)&&el('base-menu').hidden&&document.activeElement===el('base-trigger')});
 el('base-trigger').click();document.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));check('点击无关区域关闭列表不改变选择',()=>el('base-menu').hidden&&el('base').value==='basefixture');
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
 const beforeClear=pages;el('credential').value='';await el('credential').onchange();check('清空凭证清空旧列表并停止读取',()=>pages===beforeClear&&el('base').disabled&&el('base').options.length===1&&el('base-menu').querySelectorAll('[role="option"]').length===0&&el('base-trigger').textContent.includes('请选择应用凭证'));
 const oldCred=credAll,oldGet=apiGet,oldFetch=window.fetch;let releaseOld;
 try{credAll=()=>[...oldCred(),{id:'second',appId:'cli_second',name:'第二凭证',kind:'app',hasSecret:true}];el('credential').add(new Option('第二凭证','second'));apiGet=async url=>({success:true,data:{status:'ok',state:url.includes('cli_second')?'second-state':'old-state',name:url.includes('cli_second')?'第二用户':'旧用户'}});window.fetch=async(url,options)=>{const body=JSON.parse(options.body);if(url.endsWith('/discover')){if(body.credential==='fixture')return await new Promise(resolve=>releaseOld=()=>resolve({ok:true,status:200,json:async()=>({success:false,message:'99991679 旧凭证缺权'})}));return {ok:true,status:200,json:async()=>({success:true,data:{items:[{token:'secondbase',name:'同名表格',path:'第二用户 / 文件夹'}],children:[]}})};}return oldFetch(url,options);};
 el('credential').value='fixture';const oldLoading=el('credential').onchange();await settle(()=>!!releaseOld);check('自动加载期间禁选旧目标并显示加载状态',()=>el('base-trigger').disabled&&el('base-trigger').textContent.includes('正在加载'));
 el('credential').value='second';await el('credential').onchange();releaseOld();await oldLoading;check('快速切换凭证旧请求不污染当前列表和授权提示',()=>el('identity').textContent.includes('第二用户')&&el('auth').hidden&&el('base').options.length===2&&el('base').options[1].value==='secondbase'&&!el('inventory').textContent.includes('旧凭证')&&!el('base-trigger').disabled);
 }finally{credAll=oldCred;apiGet=oldGet;window.fetch=oldFetch;}
 d.close();document.getElementById('summary').textContent=pass+' / '+total+' 项通过';
 }catch(e){document.getElementById('summary').textContent='自测未完成：'+e.message;}
}
