//! SAP query snapshots -> selected user's Base. No database writes, no overwrite/delete.
use axum::{extract::ConnectInfo, http::HeaderMap, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, net::SocketAddr, sync::{Arc, Mutex, OnceLock}, time::Duration};
use aes_gcm::aead::{rand_core::RngCore, OsRng};
use crate::error::ApiResponse;
const BASE:&str="https://open.feishu.cn";
const BATCH:usize=200;
fn uuid()->String{let mut b=[0u8;16];OsRng.fill_bytes(&mut b);b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;format!("{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",b[0],b[1],b[2],b[3],b[4],b[5],b[6],b[7],b[8],b[9],b[10],b[11],b[12],b[13],b[14],b[15])}
fn valid(s:&str)->bool{!s.is_empty()&&s.len()<=256&&s.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')}
fn local(peer:SocketAddr,h:&HeaderMap)->bool{
    if !peer.ip().is_loopback(){return false;}
    let Some(host)=h.get("host").and_then(|v|v.to_str().ok()) else{return false;};
    let Ok(url)=reqwest::Url::parse(&format!("http://{host}")) else{return false;};
    matches!(url.host_str(),Some("127.0.0.1"|"localhost"|"[::1]"))&&h.get("origin").is_none_or(|v|v==url.origin().ascii_serialization().as_str())&&h.get("sec-fetch-site").is_none_or(|v|v=="same-origin")
}
fn client()->Result<reqwest::Client,String>{reqwest::Client::builder().timeout(Duration::from_secs(60)).redirect(reqwest::redirect::Policy::none()).build().map_err(|_|"连接初始化失败".into())}
#[derive(Clone,Deserialize,Serialize)]
pub struct Auth{credential:String,state:String}
async fn access(c:&reqwest::Client,a:&Auth)->Result<String,String>{
    let (_,_,app)=crate::credentials::saved_brief().into_iter().find(|x|x.0==a.credential).ok_or("所选应用凭证不存在或未保存密钥")?;
    crate::http::oauth::scoped_user_token(c,&app,&a.state).await
}
async fn call(req:reqwest::RequestBuilder)->Result<Value,String>{
    let r=req.send().await.map_err(|_|"请求中断，写入结果可能未知；请保留本次同步并核对，勿重新追加".to_string())?;
    let status=r.status();let v:Value=r.json().await.map_err(|_|"接口返回无法解析，结果未知，请勿重新追加".to_string())?;
    if !status.is_success()||v["code"].as_i64()!=Some(0){return Err(format!("飞书接口失败（HTTP {}，code {}）：{}。检查所选用户与应用的权限，不自动切换身份",status.as_u16(),v["code"],v["msg"].as_str().unwrap_or("未知错误")));}
    v.get("data").cloned().ok_or("接口缺少 data，未按空结果处理".into())
}
fn wrapped(r:Result<Value,String>)->Json<ApiResponse<Value>>{match r{Ok(v)=>ApiResponse::ok(v),Err(e)=>ApiResponse::fail(e)}}
#[derive(Clone,Serialize,Deserialize)]
pub struct Cursor{kind:String,#[serde(default)]token:String,#[serde(default)]parent:String,#[serde(default)]page:String,#[serde(default)]path:String}
#[derive(Deserialize)]
pub struct Discover{#[serde(flatten)]auth:Auth,cursor:Cursor}
/// One page per request; caller maintains queue and visited pages, never declares a page as full inventory.
pub async fn discover(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Discover>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用SAP同步");}
    wrapped(discover_inner(q).await)
}
async fn discover_inner(q:Discover)->Result<Value,String>{
    let c=client()?;let t=access(&c,&q.auth).await?;let x=q.cursor;
    for s in [&x.token,&x.parent]{if !s.is_empty()&&!valid(s){return Err("目录游标无效".into());}}
    if x.page.len()>4096||x.page.contains(['\0','\r','\n']){return Err("分页游标无效".into());}
    if x.kind=="search"{
        tokio::time::sleep(Duration::from_millis(650)).await;
        let mut body=json!({"query":"","doc_filter":{},"wiki_filter":{},"page_size":20});if !x.page.is_empty(){body["page_token"]=json!(x.page);}
        let d=call(c.post(format!("{BASE}/open-apis/search/v2/doc_wiki/search")).bearer_auth(&t).json(&body)).await?;
        let rows=d["res_units"].as_array().ok_or("搜索清单缺少 res_units，未按空结果处理")?;
        let mut items=Vec::new();for v in rows{
            let meta=&v["result_meta"];if let Some(u)=meta["url"].as_str(){if let Ok(url)=reqwest::Url::parse(u){let seg:Vec<_>=url.path_segments().into_iter().flatten().collect();
                if seg.len()>=2&&matches!(seg[0],"base"|"bitable")&&valid(seg[1]){items.push(json!({"token":seg[1],"name":v["title_highlighted"].as_str().unwrap_or("未命名").replace("<h>","").replace("</h>",""),"path":"用户可见搜索","url":u}));}
            }}
        }
        let mut children=Vec::new();if d["has_more"]==true{let p=d["page_token"].as_str().filter(|p|!p.is_empty()&&*p!=x.page).ok_or("可见表格搜索分页中断，未声明全部可见")?;children.push(Cursor{page:p.into(),..x});}
        return Ok(json!({"items":items,"children":children}));
    }
    let mut query=vec![("page_size","100".to_string())];if !x.page.is_empty(){query.push(("page_token",x.page.clone()));}
    let (url,key)=match x.kind.as_str(){
        "drive"=>{query[0].1="200".into();query.push(("folder_token",x.token.clone()));(format!("{BASE}/open-apis/drive/v1/files"),"files")},
        "spaces"=>(format!("{BASE}/open-apis/wiki/v2/spaces"),"items"),
        "wiki"=>{if !valid(&x.token){return Err("知识空间无效".into());}if !x.parent.is_empty(){query.push(("parent_node_token",x.parent.clone()));}(format!("{BASE}/open-apis/wiki/v2/spaces/{}/nodes",x.token),"items")},
        _=>return Err("不支持的目录类型".into())
    };
    let d=call(c.get(url).bearer_auth(&t).query(&query)).await?;
    let rows=d[key].as_array().ok_or("目录列表缺少条目，未按空目录处理")?;
    let mut items=Vec::new();let mut children=Vec::new();
    for v in rows{
        let name=v[if x.kind=="wiki"{"title"}else{"name"}].as_str().unwrap_or("未命名");let path=format!("{} / {name}",x.path);
        match x.kind.as_str(){
            "spaces"=>{if let Some(id)=v["space_id"].as_str(){children.push(Cursor{kind:"wiki".into(),token:id.into(),parent:String::new(),page:String::new(),path});}},
            "drive"=>{let id=v["token"].as_str().ok_or("云盘条目没有 token")?;
                if v["type"]=="folder"{children.push(Cursor{kind:"drive".into(),token:id.into(),parent:String::new(),page:String::new(),path});}
                else if v["type"]=="bitable"{items.push(json!({"token":id,"name":name,"path":path,"url":v["url"]}));}},
            "wiki"=>{if v["obj_type"]=="bitable"{items.push(json!({"token":v["obj_token"],"name":name,"path":path}));}
                if v["has_child"]==true{let id=v["node_token"].as_str().ok_or("知识节点没有 token")?;children.push(Cursor{kind:"wiki".into(),token:x.token.clone(),parent:id.into(),page:String::new(),path});}},
            _=>{}
        }
    }
    if d["has_more"]==true{let p=d[if x.kind=="drive"{"next_page_token"}else{"page_token"}].as_str().filter(|p|!p.is_empty()).ok_or("目录分页中断，不能认为列表完整")?;if p==x.page{return Err("目录分页重复，列表未完整".into());}children.push(Cursor{page:p.into(),..x});}
    Ok(json!({"items":items,"children":children}))
}
#[derive(Deserialize)]
pub struct Target{#[serde(flatten)]auth:Auth,base:String,#[serde(default)]table:String}
async fn list_all(c:&reqwest::Client,t:&str,url:&str)->Result<Vec<Value>,String>{
    let mut rows=Vec::new();let mut page=String::new();let mut seen=HashSet::new();
    loop{let mut q=vec![("page_size","100".to_string())];if !page.is_empty(){q.push(("page_token",page.clone()));}
        let d=call(c.get(url).bearer_auth(t).query(&q)).await?;rows.extend(d["items"].as_array().ok_or("字段或表清单缺少 items")?.iter().cloned());
        if d["has_more"]!=true{break;}page=d["page_token"].as_str().unwrap_or("").into();if page.is_empty()||!seen.insert(page.clone()){return Err("字段或表分页不完整".into());}}
    Ok(rows)
}
fn fields_url(base:&str,table:&str)->String{format!("{BASE}/open-apis/bitable/v1/apps/{base}/tables/{table}/fields")}
pub async fn tables(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Target>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用SAP同步");}
    wrapped(async{if !valid(&q.base){return Err("多维表格标识无效".into());}let c=client()?;let t=access(&c,&q.auth).await?;
        let app=call(c.get(format!("{BASE}/open-apis/bitable/v1/apps/{}",q.base)).bearer_auth(&t)).await?;
        let items=list_all(&c,&t,&format!("{BASE}/open-apis/bitable/v1/apps/{}/tables",q.base)).await?;
        Ok(json!({"items":items,"app":app["app"]}))}.await)
}
#[derive(Clone,Serialize,Deserialize)]
pub struct Column{name:String,label:String,#[serde(default)]hana_type:String}
#[derive(Deserialize)]
pub struct Preview{#[serde(flatten)]target:Target,columns:Vec<Column>,rows:Vec<Vec<Value>>,#[serde(default)]simulation:bool,#[serde(default)]context:Context,#[serde(default)]module:String}
fn text(v:&Value)->Result<String,String>{match v{Value::String(s)=>Ok(s.clone()),Value::Number(n)=>Ok(n.to_string()),Value::Bool(b)=>Ok(b.to_string()),_=>Err("源值不是可转换的标量".into())}}
fn number(s:&str)->Result<Value,String>{
    let s=s.trim();let n=s.parse::<f64>().map_err(|_|"无法转换为数字")?;
    if !n.is_finite()||s.contains([',','%']){return Err("数字含单位、千分位或非有限值".into());}
    if n.abs()>9_007_199_254_740_991.0 || (n==0.0&&s.split(['e','E']).next().unwrap_or("").chars().any(|c|matches!(c,'1'..='9'))){return Err("数值转换超出安全精度或下溢，请将目标字段改为文本".into());}
    let digits=s.chars().filter(|c|c.is_ascii_digit()).count();
    if digits>15||s.trim_start_matches(['+','-']).starts_with('0')&&s.trim_start_matches(['+','-']).len()>1&&!s.trim_start_matches(['+','-']).starts_with("0."){return Err("数字转换会丢失前导零或长数字精度，请将目标字段改为文本".into());}
    serde_json::Number::from_f64(n).map(Value::Number).ok_or("数字不合法".into())
}
fn date(s:&str)->Result<Value,String>{
    let s=s.trim();if let Ok(t)=chrono::DateTime::parse_from_rfc3339(s){return Ok(json!(t.timestamp_millis()));}
    for fmt in ["%Y-%m-%d %H:%M:%S%.f","%Y-%m-%dT%H:%M:%S%.f"]{if let Ok(dt)=chrono::NaiveDateTime::parse_from_str(s,fmt){return Ok(json!(dt.and_utc().timestamp_millis()-8*3600*1000));}}
    for fmt in ["%Y-%m-%d","%Y/%m/%d","%Y%m%d"]{if let Ok(d)=chrono::NaiveDate::parse_from_str(s,fmt){return Ok(json!(d.and_hms_opt(0,0,0).ok_or("日期无效")?.and_utc().timestamp_millis()-8*3600*1000));}}
    Err("日期格式不合法，使用YYYY-MM-DD/ YYYYMMDD或带时区的ISO时间；无时区按UTC+8".into())
}
fn convert(v:&Value,f:&Value)->Result<Value,String>{
    let kind=f["type"].as_i64().ok_or("目标缺少字段类型")?;
    if !matches!(kind,1|2|3|4|5|7|13|15){return Err("该目标字段为只读/人员/关联/附件等，不能自动从SAP标量转换；请取消该源字段或指定可写字段".into());}
    if v.is_null(){return Ok(Value::Null);}let raw=text(v)?;if raw.len()>100000{return Err("单元格文本超过安全长度，未截断或丢弃数据".into());}if raw.trim().is_empty()&&kind!=1{return Ok(Value::Null);}
    match kind{
        1=>{if f["ui_type"]=="Email"&&!raw.is_empty()&&(!raw.contains('@')||raw.contains(char::is_whitespace)){return Err("邮箱格式无效".into());}Ok(json!(raw))},
        2=>number(&raw),5=>date(&raw),7=>match raw.trim().to_lowercase().as_str(){"true"|"1"|"是"=>Ok(json!(true)),"false"|"0"|"否"=>Ok(json!(false)),_=>Err("复选框仅接受true/false、1/0、是/否".into())},
        3|4=>{let opts=f["property"]["options"].as_array().ok_or("目标选项清单缺失")?;let values:Vec<String>=if kind==4&&raw.trim().starts_with('['){serde_json::from_str(&raw).map_err(|_|"多选值应为JSON字符串数组")?}else{vec![raw.trim().into()]};
            if values.iter().any(|s|!opts.iter().any(|o|o["name"]==*s)){return Err("值不在目标选项中，未擅自新增选项或近似替换".into());}
            if kind==3{Ok(json!(values[0]))}else{Ok(json!(values))}},
        13=>{let s=raw.trim();if s.chars().filter(|c|c.is_ascii_digit()).count()<5||s.chars().any(|c|!c.is_ascii_digit()&&!"+()- ".contains(c)){return Err("电话格式不合法".into());}Ok(json!(raw))},
        15=>{let u=reqwest::Url::parse(raw.trim()).map_err(|_|"超链接格式不合法")?;if !matches!(u.scheme(),"http"|"https"){return Err("仅支持HTTP(S)超链接".into());}Ok(json!({"text":raw,"link":u.as_str()}))},_=>unreachable!()
    }
}
fn new_field(col:&Column,values:impl Iterator<Item=Value>)->Value{
    let t=col.hana_type.to_uppercase();let identifier=matches!(col.name.to_uppercase().as_str(),"BELNR"|"BUKRS"|"BUZEI"|"GJAHR"|"HKONT"|"LIFNR"|"MANDT"|"MONAT"|"AWKEY"|"ZUONR");
    let vals:Vec<_>=values.filter(|v|!v.is_null()&&v.as_str()!=Some("")).collect();
    let kind=if !identifier&&matches!(t.as_str(),"INTEGER"|"INT"|"SMALLINT"|"TINYINT"|"BIGINT"|"DECIMAL"|"REAL"|"DOUBLE")&&!vals.is_empty()&&vals.iter().all(|v|text(v).and_then(|s|number(&s)).is_ok()){2}
        else if !identifier&&matches!(t.as_str(),"DATE"|"TIMESTAMP"|"SECONDDATE")&&!vals.is_empty()&&vals.iter().all(|v|text(v).and_then(|s|date(&s)).is_ok()){5}
        else if t=="BOOLEAN"{7}else{1};
    let mut f=json!({"field_name":col.label,"type":kind});if kind==2{f["property"]=json!({"formatter":if matches!(t.as_str(),"INTEGER"|"INT"|"SMALLINT"|"TINYINT"|"BIGINT"){"0"}else{"0.00"}});}if kind==5{f["property"]=json!({"date_formatter":if t=="DATE"{"yyyy/MM/dd"}else{"yyyy/MM/dd HH:mm"}});}f
}
#[derive(Clone,Serialize,Deserialize)]
struct Mapping{column:Column,field:Value,create:bool}
fn plan(cols:&[Column],rows:&[Vec<Value>],fields:&[Value])->Result<(Vec<Mapping>,Vec<Value>,Vec<String>),String>{
    if cols.is_empty()||rows.is_empty(){return Err("没有选中的查询数据或字段".into());}
    if rows.iter().any(|r|r.len()!=cols.len()){return Err("源数据列数与字段不一致".into());}
    let mut mappings=Vec::new();let mut errors=Vec::new();let mut names=HashSet::new();
    for (i,col) in cols.iter().enumerate(){if col.label.trim()!=col.label||col.label.is_empty()||col.label.chars().count()>100||col.label.contains(['\0','\r','\n']){return Err("源字段别名为空或格式无效".into());}
        let matches:Vec<_>=fields.iter().filter(|f|f["field_name"]==col.label||f["field_name"]==col.name).collect();
        if matches.len()>1{errors.push(format!("{}：原字段名与显示别名匹配多个目标字段，请调整别名",col.name));continue;}
        let (field,create)=if let Some(f)=matches.first(){((*f).clone(),false)}else{(new_field(col,rows.iter().map(|r|r[i].clone())),true)};
        let name=field["field_name"].as_str().ok_or("目标缺少字段名称")?;if !names.insert(name.to_string()){errors.push(format!("多个源字段映射到同一目标字段 {name}"));}
        mappings.push(Mapping{column:col.clone(),field,create});
    }
    if mappings.len()!=cols.len(){return Ok((mappings,Vec::new(),errors));}
    let mut records=Vec::new();for (r,row) in rows.iter().enumerate(){let mut out=serde_json::Map::new();for (i,m) in mappings.iter().enumerate(){match convert(&row[i],&m.field){Ok(v)=>{out.insert(m.field["field_name"].as_str().ok_or("目标字段名称无效")?.into(),v);},Err(e)=>{if errors.len()<100{errors.push(format!("第{}行 · {}：{e}",r+1,m.column.label));}}}}
        records.push(json!({"fields":out}));}
    Ok((mappings,records,errors))
}
#[derive(Clone,Serialize,Deserialize)]
struct Event{at:i64,kind:String,message:String,rows:usize,synced:usize}
#[derive(Clone,Default,Serialize,Deserialize)]
struct Context{#[serde(default)]credential_name:String,#[serde(default)]base_name:String,#[serde(default)]table_name:String,#[serde(default)]source:String}
#[derive(Serialize,Deserialize)]
struct Session{auth:Auth,base:String,table:String,mappings:Vec<Mapping>,records:Vec<Value>,created:i64,next:usize,new_fields:usize,started:bool,done:bool,inflight:bool,batch_key:String,error:Option<String>,ids:Vec<String>,#[serde(default)]events:Vec<Event>,#[serde(default)]context:Context,#[serde(default)]updated:i64,#[serde(default)]paused:bool,#[serde(default)]acknowledged:bool}
fn event(s:&mut Session,kind:&str,message:impl Into<String>,rows:usize){s.updated=chrono::Utc::now().timestamp();s.events.push(Event{at:s.updated,kind:kind.into(),message:message.into(),rows,synced:s.next});}
fn summary(id:&str,s:&Session)->Value{
    let state=if s.acknowledged{"ended"}else if s.done{"completed"}else if s.inflight{"unknown"}else if s.error.is_some(){if s.next>0{"partial_failed"}else{"failed"}}else if s.paused{"paused"}else if s.started{"in_progress"}else{"preview"};
    json!({"session":id,"created":s.created,"updated":if s.updated>0{s.updated}else{s.created},"base":s.base,"table":s.table,"context":s.context,"state":state,"total":s.records.len(),"synced":s.next,"remaining":s.records.len().saturating_sub(s.next),"new_fields":s.new_fields,"error":s.error,"unknown":s.inflight,"event_count":s.events.len()})
}
fn sessions()->&'static Mutex<HashMap<String,Arc<tokio::sync::Mutex<Session>>>>{static S:OnceLock<Mutex<HashMap<String,Arc<tokio::sync::Mutex<Session>>>>>=OnceLock::new();S.get_or_init(||Mutex::new(HashMap::new()))}
fn journal(id:&str)->std::path::PathBuf{crate::ws_relay::event_dir().join(if id.starts_with("mail-"){"mail-base-sync"}else{"hana-base-sync"}).join(format!("{id}.json"))}
fn save(id:&str,s:&Session)->Result<(),String>{
    // Fail closed: never fall back to plaintext SAP data/token material.
    let body=crate::secure_store::seal_line(&serde_json::to_string(s).map_err(|_|"同步日志序列化失败")?).ok_or("无法加密同步日志，未开始写入")?;
    let path=journal(id);std::fs::create_dir_all(path.parent().ok_or("日志路径无效")?).map_err(|_|"无法创建同步日志目录")?;
    let temp=path.with_extension("tmp");std::fs::write(&temp,body).map_err(|_|"无法保存同步日志，未继续写入")?;crate::credentials::restrict(&temp);std::fs::rename(&temp,&path).map_err(|_|"无法保存同步日志，未继续写入")?;Ok(())
}
fn session(id:&str)->Result<Arc<tokio::sync::Mutex<Session>>,String>{
    if !valid(id){return Err("同步会话无效".into());}let mut map=sessions().lock().map_err(|_|"同步会话不可用")?;if let Some(s)=map.get(id){return Ok(s.clone());}
    let raw=std::fs::read_to_string(journal(id)).map_err(|_|"同步会话不存在，请重新预览")?;
    let body=crate::secure_store::open_line(&raw).ok_or("同步日志无法解密")?;let mut s:Session=serde_json::from_str(&body).map_err(|_|"同步日志无法读取")?;
    if s.inflight{s.error=Some("服务在写入中中断，结果未知，请核对目标表，不能重新追加同一批".into());event(&mut s,"interrupted","服务中断时写入未确认，需人工核对目标表",0);}
    let s=Arc::new(tokio::sync::Mutex::new(s));map.insert(id.into(),s.clone());Ok(s)
}
pub async fn preview(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Preview>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用SAP同步");}
    wrapped(async{if q.simulation{return Err("模拟数据禁止写入真实多维表格".into());}if !valid(&q.target.base)||!valid(&q.target.table){return Err("请先选择多维表格和数据表".into());}
        let c=client()?;let t=access(&c,&q.target.auth).await?;let fields=list_all(&c,&t,&fields_url(&q.target.base,&q.target.table)).await?;
        let (mappings,records,errors)=plan(&q.columns,&q.rows,&fields)?;
        let response_maps:Vec<_>=mappings.iter().map(|m|json!({"source":m.column.name,"label":m.column.label,"target":m.field["field_name"],"type":m.field["type"],"action":if m.create{"create"}else{"match"}})).collect();
        if !errors.is_empty(){return Ok(json!({"ready":false,"mappings":response_maps,"errors":errors,"row_count":q.rows.len()}));}
        let id=if q.module=="mail"{format!("mail-{}",uuid())}else{uuid()};let sample:Vec<_>=records.iter().take(5).cloned().collect();let new_fields=mappings.iter().filter(|m|m.create).count();
        let mut s=Session{auth:q.target.auth,base:q.target.base,table:q.target.table,mappings,records,created:chrono::Utc::now().timestamp(),next:0,new_fields:0,started:false,done:false,inflight:false,batch_key:uuid(),error:None,ids:Vec::new(),events:Vec::new(),context:q.context,updated:0,paused:false,acknowledged:false};
        event(&mut s,"preview","字段匹配和格式转换通过，等待用户开始同步（未写入）",0);
        save(&id,&s)?;sessions().lock().map_err(|_|"会话不可用")?.insert(id.clone(),Arc::new(tokio::sync::Mutex::new(s)));
        Ok(json!({"ready":true,"session":id,"mappings":response_maps,"sample":sample,"row_count":q.rows.len(),"new_fields":new_fields,"batch_size":BATCH}))}.await)
}
#[derive(Deserialize)]
pub struct Step{session:String,#[serde(default)]offset:usize,#[serde(default)]confirm:bool}
static WRITES:tokio::sync::Semaphore=tokio::sync::Semaphore::const_new(1);
fn status(id:&str,s:&Session)->Value{json!({"session":id,"synced":s.next,"total":s.records.len(),"new_fields":s.new_fields,"done":s.done,"error":s.error,"unknown":s.inflight,"started":s.started})}
async fn advance<F:Fn(&Session)->Result<(),String>>(c:&reqwest::Client,t:&str,api:&str,s:&mut Session,persist:F)->Result<(),String>{
    let url=format!("{api}/open-apis/bitable/v1/apps/{}/tables/{}/fields",s.base,s.table);
    let fields=list_all(c,t,&url).await?;
    // Validate every existing field before the first schema mutation, preserving UI subtype too.
    for m in &s.mappings{let name=m.field["field_name"].as_str().ok_or("目标字段无名称")?;
        let existing:Vec<_>=fields.iter().filter(|f|f["field_name"]==name).collect();
        if existing.len()>1{return Err(format!("目标字段 {name} 重名，不能自动选择"));}
        if let Some(f)=existing.first(){if f["type"]!=m.field["type"]||f["property"]!=m.field["property"]||(!m.create&&(f["field_id"]!=m.field["field_id"]||f["ui_type"]!=m.field["ui_type"])){return Err(format!("目标字段 {name} 已改变，请重新预览；未更改目标字段类型"));}}
        else if !m.create{return Err(format!("目标字段 {name} 已被删除，未自动重建已有字段"));}
    }
    for i in 0..s.mappings.len(){let m=s.mappings[i].clone();if !m.create{continue;}
        if let Some(f)=fields.iter().find(|f|f["field_name"]==m.field["field_name"]){s.mappings[i].field=f.clone();s.mappings[i].create=false;continue;}
        s.started=true;s.inflight=true;event(s,"field_start",format!("开始新增字段：{}",m.field["field_name"].as_str().unwrap_or("")),0);persist(s)?;
        let d=call(c.post(&url).bearer_auth(t).query(&[("client_token",s.batch_key.clone())]).json(&m.field)).await?;
        if d["field"]["field_name"]!=m.field["field_name"]||d["field"]["type"]!=m.field["type"]||d["field"]["field_id"].as_str().is_none(){return Err("新增字段结果不明确，请核对目标表".into());}
        s.mappings[i].field=d["field"].clone();s.mappings[i].create=false;s.new_fields+=1;s.batch_key=uuid();s.inflight=false;event(s,"field_created",format!("字段已新增：{}",m.field["field_name"].as_str().unwrap_or("")),0);persist(s)?;tokio::time::sleep(Duration::from_millis(160)).await;
    }
    let end=(s.next+BATCH).min(s.records.len());s.started=true;s.inflight=true;event(s,"batch_start",format!("开始追加第{}–{}行（尚未确认写入）",s.next+1,end),end-s.next);persist(s)?;
    let d=call(c.post(format!("{api}/open-apis/bitable/v1/apps/{}/tables/{}/records/batch_create",s.base,s.table)).bearer_auth(t).query(&[("client_token",s.batch_key.clone())]).json(&json!({"records":s.records[s.next..end]}))).await?;
    let records=d["records"].as_array().ok_or("新增记录结果缺失，结果未知")?;
    let mut batch_ids=HashSet::new();if records.len()!=end-s.next||records.iter().any(|r|r["record_id"].as_str().is_none_or(|id|s.ids.iter().any(|old|old==id)||!batch_ids.insert(id.to_string()))){return Err("新增记录数量或标识不完整，结果未知，未继续追加".into());}
    let count=end-s.next;s.ids.extend(batch_ids);s.next=end;s.done=end==s.records.len();s.inflight=false;s.batch_key=uuid();event(s,"batch_completed",format!("本批确认追加{count}行，累计{}行",s.next),count);if s.done{event(s,"completed","同步完成",0);}persist(s)?;Ok(())
}
pub async fn execute(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Step>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用SAP同步");}
    let Ok(_permit)=WRITES.try_acquire() else{return ApiResponse::fail("已有同步写入正在执行，请稍候，不要重复点击");};
    wrapped(async{if !q.confirm{return Err("请先确认预览后点击开始同步".into());}let arc=session(&q.session)?;let mut s=arc.lock().await;
        if s.done||s.acknowledged||q.offset<s.next||s.error.is_some()||s.inflight{return Ok(status(&q.session,&s));}
        if q.offset!=s.next{return Err("同步位置不匹配，请检查本次同步状态".into());}
        if chrono::Utc::now().timestamp()-s.created>3600{let e="预览已过期，未继续写入；请核对已同步数量后重新预览未完成数据";s.error=Some(e.into());event(&mut s,"expired",e,0);save(&q.session,&s)?;return Ok(status(&q.session,&s));}
        if s.paused{event(&mut s,"resumed","继续未完成批次",0);}else if !s.started{event(&mut s,"started","用户确认开始同步",0);}s.paused=false;s.started=true;save(&q.session,&s)?;
        let c=client()?;let t=match access(&c,&s.auth).await{Ok(t)=>t,Err(e)=>{event(&mut s,"authorization_error","授权暂不可用，未发起本批写入，保留状态可继续",0);save(&q.session,&s)?;return Err(e);}};
        let run=advance(&c,&t,BASE,&mut s,|s|save(&q.session,s)).await;
        if let Err(e)=run{event(&mut s,"failed",e.clone(),0);s.error=Some(e);let _=save(&q.session,&s);}
        Ok(status(&q.session,&s))}.await)
}
pub async fn check(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Step>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用SAP同步");}wrapped(async{let arc=session(&q.session)?;let s=arc.lock().await;Ok(status(&q.session,&s))}.await)
}
#[derive(Deserialize)]
pub struct HistoryQuery{#[serde(default)]offset:usize,#[serde(default)]credential:String,#[serde(default)]session:String,#[serde(default)]module:String}
fn history_rows(mut rows:Vec<Value>,offset:usize)->Value{
    rows.sort_by(|a,b|b["created"].as_i64().cmp(&a["created"].as_i64()).then_with(||a["session"].as_str().cmp(&b["session"].as_str())));
    let total=rows.len();let items:Vec<_>=rows.into_iter().skip(offset).take(20).collect();let next=offset+items.len();json!({"items":items,"total":total,"next_offset":next,"has_more":next<total})
}
/// Read only local encrypted journals. Does not need to authorize or contact Feishu.
pub async fn history(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<HistoryQuery>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面查看SAP同步历史");}
    wrapped(async{
        let mail=q.module=="mail";
        if !q.session.is_empty(){if q.session.starts_with("mail-")!=mail{return Err("同步历史不属于当前模块".into());}let arc=session(&q.session)?;let s=arc.lock().await;return Ok(json!({"item":summary(&q.session,&s),"events":s.events}));}
        let mut ids:HashSet<String>=sessions().lock().map_err(|_|"同步历史不可用")?.keys().cloned().collect();
        let dir=crate::ws_relay::event_dir().join(if mail{"mail-base-sync"}else{"hana-base-sync"});
        match std::fs::read_dir(&dir){Ok(entries)=>{for entry in entries{let path=entry.map_err(|_|"历史目录读取失败")?.path();if path.extension().and_then(|x|x.to_str())==Some("json"){if let Some(id)=path.file_stem().and_then(|x|x.to_str()).filter(|s|valid(s)){ids.insert(id.into());}}}},Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},Err(_)=>return Err("历史目录不可读取，未按空历史处理".into())}
        let mut rows=Vec::new();let mut unreadable=0;
        for id in ids{if id.starts_with("mail-")!=mail{continue;}match session(&id){Ok(arc)=>{let s=arc.lock().await;if q.credential.is_empty()||s.auth.credential==q.credential{rows.push(summary(&id,&s));}},Err(_)=>unreadable+=1}}
        let mut data=history_rows(rows,q.offset);data["unreadable"]=json!(unreadable);Ok(data)
    }.await)
}
#[derive(Deserialize)]
pub struct Note{session:String,action:String}
pub async fn note(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Note>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用SAP同步");}
    wrapped(async{let arc=session(&q.session)?;let mut s=arc.lock().await;
        match q.action.as_str(){"paused" if !s.done&&!s.acknowledged&&!s.inflight=>{s.paused=true;event(&mut s,"paused","用户停止后续批次，成功数据保留",0);},"acknowledged"=>{s.acknowledged=true;event(&mut s,"ended","用户已核对并结束此次同步（不删除或回滚云端数据）",0);},_=>return Err("当前同步状态不支持该操作".into())}
        save(&q.session,&s)?;Ok(status(&q.session,&s))}.await)
}
#[derive(Deserialize)]
pub struct MailCache{key:String,#[serde(default)]value:Option<Value>}
pub async fn mail_cache(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<MailCache>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面读取邮件同步缓存");}
    wrapped((||{if !valid(&q.key){return Err("邮件缓存标识无效".into());}
        let dir=crate::ws_relay::event_dir().join("mail-base-sync").join("cache");let path=dir.join(format!("{}.json",q.key));
        if let Some(value)=q.value{let text=serde_json::to_string(&value).map_err(|_|"缓存数据无效")?;if text.len()>32*1024*1024{return Err("缓存超过32MiB，未截断或覆盖".into());}
            let encrypted=crate::secure_store::seal_line(&text).ok_or("邮件缓存加密失败，未写明文")?;
            std::fs::create_dir_all(&dir).map_err(|_|"无法创建邮件同步缓存目录")?;let temp=path.with_extension("tmp");std::fs::write(&temp,encrypted).map_err(|_|"缓存写入失败")?;crate::credentials::restrict(&temp);std::fs::rename(&temp,&path).map_err(|_|"缓存保存失败")?;
            Ok(json!({"saved":true,"directory":dir}))
        }else{match std::fs::read_to_string(&path){Ok(raw)=>{let text=crate::secure_store::open_line(&raw).ok_or("缓存无法解密")?;let value:Value=serde_json::from_str(&text).map_err(|_|"缓存无法解析")?;Ok(json!({"value":value,"directory":dir}))},Err(e)if e.kind()==std::io::ErrorKind::NotFound=>Ok(json!({"value":null,"directory":dir})),Err(_)=>Err("缓存读取失败，未按空缓存处理".into())}}})())
}
#[cfg(test)]mod tests{
    use super::*;
    fn col(n:&str,l:&str,t:&str)->Column{Column{name:n.into(),label:l.into(),hana_type:t.into()}}
    #[test]fn identifiers_preserved(){assert_eq!(new_field(&col("BELNR","凭证编号","BIGINT"),[json!("0000123")].into_iter())["type"],1);assert_eq!(convert(&json!("0000123"),&json!({"type":1})).unwrap(),"0000123");assert!(number("000123").is_err());assert!(number("1234567890123456789").is_err());}
    #[test]fn numeric_and_checkbox(){assert_eq!(number("-12.25").unwrap(),-12.25);assert!(number("1,000").is_err());assert!(number("NaN").is_err());assert_eq!(convert(&json!("是"),&json!({"type":7})).unwrap(),true);assert!(convert(&json!("maybe"),&json!({"type":7})).is_err());}
    #[test]fn date_strict_timezone(){assert_eq!(date("20261217").unwrap(),date("2026-12-17T00:00:00+08:00").unwrap());assert_eq!(date("2026/12/17").unwrap(),date("2026-12-17").unwrap());assert!(date("2026-02-30").is_err());}
    #[test]fn select_exact(){let f=json!({"type":3,"property":{"options":[{"name":"完成"}]}});assert!(convert(&json!("完成了"),&f).is_err());assert_eq!(convert(&json!("完成"),&f).unwrap(),"完成");}
    #[test]fn readonly_and_complex_blocked(){for kind in [11,17,18,19,20,21,22,23,1001,1002,1003,1004,1005]{assert!(convert(&Value::Null,&json!({"type":kind})).is_err());}}
    #[test]fn mapping_conflicts(){let cols=[col("A","甲","NVARCHAR"),col("B","甲","NVARCHAR")];assert!(!plan(&cols,&[vec![json!(1),json!(2)]],&[]).unwrap().2.is_empty());let f=[json!({"field_name":"A","type":1}),json!({"field_name":"甲","type":1})];assert!(!plan(&cols[..1],&[vec![json!(1)]],&f).unwrap().2.is_empty());}
    #[test]fn preview_full_rows_and_null(){let cols=[col("A","甲","NVARCHAR")];let rows:Vec<_>=(0..501).map(|i|vec![if i==0{Value::Null}else{json!(i.to_string())}]).collect();let (maps,records,errors)=plan(&cols,&rows,&[]).unwrap();assert!(errors.is_empty());assert_eq!(records.len(),501);assert!(maps[0].create);assert!(records[0]["fields"]["甲"].is_null());}
    #[tokio::test]async fn fields_and_501_records_are_serial_and_exact(){
        use axum::{routing::{get,post},Router,extract::State};
        #[derive(Default)]struct Mock{fields:Vec<Value>,batches:Vec<usize>,keys:HashSet<String>,count:usize}
        let shared=Arc::new(Mutex::new(Mock::default()));
        async fn fields(State(s):State<Arc<Mutex<Mock>>>)->Json<Value>{Json(json!({"code":0,"data":{"items":s.lock().unwrap().fields,"has_more":false}}))}
        async fn create(State(s):State<Arc<Mutex<Mock>>>,axum::extract::Query(q):axum::extract::Query<HashMap<String,String>>,Json(mut f):Json<Value>)->Json<Value>{let mut s=s.lock().unwrap();assert!(s.batches.is_empty());assert!(s.keys.insert(q["client_token"].clone()));f["field_id"]=json!(format!("fld{}",s.fields.len()));s.fields.push(f.clone());Json(json!({"code":0,"data":{"field":f}}))}
        async fn batch(State(s):State<Arc<Mutex<Mock>>>,axum::extract::Query(q):axum::extract::Query<HashMap<String,String>>,Json(body):Json<Value>)->Json<Value>{let mut s=s.lock().unwrap();assert_eq!(s.fields.len(),2);assert!(s.keys.insert(q["client_token"].clone()));let rows=body["records"].as_array().unwrap();s.batches.push(rows.len());let mut records=Vec::new();for r in rows{assert_eq!(r["fields"]["编号"],format!("{:08}",s.count));records.push(json!({"record_id":format!("rec{}",s.count),"fields":r["fields"]}));s.count+=1;}Json(json!({"code":0,"data":{"records":records}}))}
        let app=Router::new().route("/open-apis/bitable/v1/apps/base/tables/table/fields",get(fields).post(create)).route("/open-apis/bitable/v1/apps/base/tables/table/records/batch_create",post(batch)).with_state(shared.clone());
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();let addr=listener.local_addr().unwrap();let task=tokio::spawn(async move{axum::serve(listener,app).await.unwrap()});
        let cols=[col("BELNR","编号","NVARCHAR"),col("AMOUNT","金额","DECIMAL")];let rows:Vec<_>=(0..501).map(|i|vec![json!(format!("{i:08}")),json!("12.25")]).collect();let (mappings,records,errors)=plan(&cols,&rows,&[]).unwrap();assert!(errors.is_empty());
        let mut s=Session{auth:Auth{credential:"mock".into(),state:"mock".into()},base:"base".into(),table:"table".into(),mappings,records,created:0,next:0,new_fields:0,started:false,done:false,inflight:false,batch_key:uuid(),error:None,ids:Vec::new(),events:Vec::new(),context:Context::default(),updated:0,paused:false,acknowledged:false};
        let c=reqwest::Client::builder().no_proxy().build().unwrap();while !s.done{advance(&c,"mock",&format!("http://{addr}"),&mut s,|_|Ok(())).await.unwrap();}
        assert_eq!(shared.lock().unwrap().batches,vec![200,200,101]);assert_eq!(s.next,501);assert_eq!(s.ids.len(),501);assert_eq!(s.new_fields,2);assert_eq!(s.events.iter().filter(|e|e.kind=="field_created").count(),2);assert_eq!(s.events.iter().filter(|e|e.kind=="batch_completed").map(|e|e.rows).sum::<usize>(),501);assert_eq!(s.events.last().unwrap().kind,"completed");assert_eq!(summary("fixture",&s)["state"],"completed");task.abort();
    }
    #[tokio::test]async fn schema_drift_prevents_any_writes(){
        use axum::{routing::{get,post},Router,extract::State};let writes=Arc::new(std::sync::atomic::AtomicUsize::new(0));
        async fn fields()->Json<Value>{Json(json!({"code":0,"data":{"items":[{"field_name":"既有字段","type":2,"field_id":"fldA"}],"has_more":false}}))}
        async fn write(State(n):State<Arc<std::sync::atomic::AtomicUsize>>)->Json<Value>{n.fetch_add(1,std::sync::atomic::Ordering::SeqCst);Json(json!({"code":0,"data":{}}))}
        let app=Router::new().route("/open-apis/bitable/v1/apps/base/tables/table/fields",get(fields).post(write)).route("/open-apis/bitable/v1/apps/base/tables/table/records/batch_create",post(write)).with_state(writes.clone());
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();let addr=listener.local_addr().unwrap();let task=tokio::spawn(async move{axum::serve(listener,app).await.unwrap()});
        let cols=[col("NEW","新字段","NVARCHAR"),col("A","既有字段","NVARCHAR")];let fields=[json!({"field_name":"既有字段","type":1,"field_id":"fldA"})];let (mappings,records,_)=plan(&cols,&[vec![json!("x"),json!("y")]],&fields).unwrap();
        let mut s=Session{auth:Auth{credential:"mock".into(),state:"mock".into()},base:"base".into(),table:"table".into(),mappings,records,created:0,next:0,new_fields:0,started:false,done:false,inflight:false,batch_key:uuid(),error:None,ids:Vec::new(),events:Vec::new(),context:Context::default(),updated:0,paused:false,acknowledged:false};
        assert!(advance(&reqwest::Client::builder().no_proxy().build().unwrap(),"mock",&format!("http://{addr}"),&mut s,|_|Ok(())).await.is_err());assert_eq!(writes.load(std::sync::atomic::Ordering::SeqCst),0);assert_eq!(s.next,0);task.abort();
    }
    #[test]fn history_paging_and_summary_do_not_expose_records(){
        let rows:Vec<_>=(0..25).map(|i|json!({"session":format!("fixture{i}"),"created":i})).collect();let page=history_rows(rows.clone(),0);assert_eq!(page["items"].as_array().unwrap().len(),20);assert_eq!(page["items"][0]["created"],24);assert_eq!(page["total"],25);assert_eq!(page["has_more"],true);let page2=history_rows(rows,20);assert_eq!(page2["items"].as_array().unwrap().len(),5);assert_eq!(page2["has_more"],false);
        let s=Session{auth:Auth{credential:"mock".into(),state:"private-state".into()},base:"base".into(),table:"table".into(),mappings:vec![],records:vec![json!({"sensitive":"never-return"})],created:1,next:0,new_fields:0,started:true,done:false,inflight:true,batch_key:uuid(),error:None,ids:vec![],events:vec![],context:Context::default(),updated:0,paused:false,acknowledged:false};let row=summary("fixture",&s);assert_eq!(row["state"],"unknown");assert_eq!(row["synced"],0);assert_eq!(row["remaining"],1);assert!(!row.to_string().contains("never-return"));assert!(!row.to_string().contains("private-state"));
        let mut old=serde_json::to_value(&s).unwrap();for name in ["events","context","updated","paused","acknowledged"]{old.as_object_mut().unwrap().remove(name);}let restored:Session=serde_json::from_value(old).unwrap();assert!(restored.events.is_empty());assert_eq!(restored.next,0);
    }
    #[test]fn mail_and_sap_journals_are_separate(){let mail=journal("mail-fixture");let sap=journal("fixture");assert_eq!(mail.parent().unwrap().file_name().unwrap(),"mail-base-sync");assert_eq!(sap.parent().unwrap().file_name().unwrap(),"hana-base-sync");assert!(valid("mail-fixture"));assert!(!valid("../../escape"));}
    #[test]fn mail_scalar_fields_preserve_ids_and_extra_columns(){let cols=[col("送货单号","送货单号","NVARCHAR"),col("电话","电话","NVARCHAR"),col("地址","地址","NVARCHAR")];let rows=[vec![json!("00001"),json!("13800000001"),json!(" 原始地址\n第二行")]];let(m,r,e)=plan(&cols,&rows,&[]).unwrap();assert!(e.is_empty());assert!(m.iter().all(|x|x.field["type"]==1));assert_eq!(r[0]["fields"]["送货单号"],"00001");assert_eq!(r[0]["fields"]["地址"]," 原始地址\n第二行");}
    #[test]fn no_network_or_malicious_targets(){assert!(!valid("a/../../x"));assert!(!valid(""));let mut h=HeaderMap::new();h.insert("host","127.0.0.1:8899".parse().unwrap());assert!(local("127.0.0.1:1".parse().unwrap(),&h));h.insert("origin","https://evil.example".parse().unwrap());assert!(!local("127.0.0.1:1".parse().unwrap(),&h));}
}
