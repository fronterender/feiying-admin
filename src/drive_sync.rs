//! Browser-selected files only. No server filesystem reads, no deletion, no secret in responses.
use axum::{body::Bytes, extract::{ConnectInfo, Query}, http::HeaderMap, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, HashMap, HashSet}, net::SocketAddr, sync::{Arc, Mutex, OnceLock}, time::{Duration, Instant}};
use crate::error::ApiResponse;
const BASE: &str = "https://open.feishu.cn";
const MAX_CHUNK: usize = 8*1024*1024;
pub async fn capabilities()->Json<ApiResponse<Value>>{ApiResponse::ok(json!({"protocol":2,"identity":"user","scoped_session":true,"build":"drive-user-v2"}))}
fn operation_label(path:&str)->&'static str{match path{
    "/open-apis/drive/v1/files"=>"读取云盘目录",
    "/open-apis/drive/v1/files/create_folder"=>"创建云盘文件夹",
    "/open-apis/drive/v1/files/upload_prepare"=>"准备文件上传",
    "/open-apis/drive/v1/files/upload_part"=>"上传文件分块",
    "/open-apis/drive/v1/files/upload_finish"=>"完成文件上传",
    _=>"云盘操作"
}}
fn cloud_error(stage:&str,status:u16,v:&Value)->String{
    let detail=format!("{stage}失败（HTTP {status}，code {}）：{}",v["code"],v["msg"].as_str().unwrap_or("未知云盘错误"));
    if status==403||v["code"].as_i64()==Some(1061004){format!("{detail}。当前使用所选凭证的已授权用户；请确认该用户对目标文件夹具有编辑权限，应用已开通并发布此操作的用户身份权限，用户授权包含该权限。不会切换应用身份或自动重试写入")}
    else{detail}
}
fn local(peer:SocketAddr,h:&HeaderMap)->bool {
    if !peer.ip().is_loopback(){return false;}
    let Some(host)=h.get("host").and_then(|x|x.to_str().ok()) else{return false;};
    let Ok(url)=reqwest::Url::parse(&format!("http://{host}")) else{return false;};
    if !matches!(url.host_str(),Some("localhost"|"127.0.0.1"|"[::1]")){return false;}
    h.get("origin").is_none_or(|v|v==url.origin().ascii_serialization().as_str()) && h.get("sec-fetch-site").is_none_or(|v|v=="same-origin")
}
fn token_ok(s:&str)->bool{!s.is_empty()&&s.len()<=256&&s.bytes().all(|c|c.is_ascii_alphanumeric()||c==b'_'||c==b'-')}
fn path_ok(s:&str)->bool{!s.is_empty()&&s.len()<=4096&&!s.contains(['\\','\0','\r','\n'])&&s.split('/').all(|c|!c.is_empty()&&c!="."&&c!=".."&&c.len()<=250)}
fn http()->Result<reqwest::Client,String>{reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(90)).build().map_err(|_|"连接初始化失败".into())}
async fn access(c:&reqwest::Client,id:&str,state:&str)->Result<String,String>{
    let (_,_,app)=crate::credentials::saved_brief().into_iter().find(|x|x.0==id).ok_or("请选择已保存密钥的自建应用凭证")?;
    if state.is_empty(){return Err("所选凭证尚未设置用户授权，请在凭证管理中完成用户授权后同步；不会使用应用身份".into());}
    crate::http::oauth::scoped_user_token(c,&app,state).await
}
async fn response(req:reqwest::RequestBuilder)->Result<Value,String>{
    // Only pace active transfer requests, never poll cloud contents in the background.
    static LAST:OnceLock<tokio::sync::Mutex<Option<Instant>>>=OnceLock::new();
    {let mut last=LAST.get_or_init(||tokio::sync::Mutex::new(None)).lock().await;
     if let Some(at)=*last {let gap=Duration::from_millis(250).saturating_sub(at.elapsed());if !gap.is_zero(){tokio::time::sleep(gap).await;}}
     *last=Some(Instant::now());}
    let stage=req.try_clone().and_then(|r|r.build().ok()).map(|r|operation_label(r.url().path())).unwrap_or("云盘操作");
    let r=req.send().await.map_err(|_|format!("{stage}请求中断，结果未知，请核对云盘，不要盲目重复上传"))?;
    let status=r.status();let v:Value=r.json().await.map_err(|_|"云盘返回无法解析，结果未知，请核对云端清单")?;
    if !status.is_success()||v["code"].as_i64()!=Some(0){return Err(cloud_error(stage,status.as_u16(),&v));}
    Ok(v["data"].clone())
}
async fn listing(c:&reqwest::Client,t:&str,folder:&str)->Result<Vec<Value>,String>{listing_at(c,t,folder,BASE).await}
async fn listing_at(c:&reqwest::Client,t:&str,folder:&str,base:&str)->Result<Vec<Value>,String>{
    let mut rows=Vec::new();let mut page=String::new();let mut seen=HashSet::new();
    loop {
        let mut q=vec![("folder_token",folder.to_string()),("page_size","200".into())];if !page.is_empty(){q.push(("page_token",page.clone()));}
        let data=response(c.get(format!("{base}/open-apis/drive/v1/files")).bearer_auth(t).query(&q)).await?;
        rows.extend(data["files"].as_array().ok_or("云盘清单缺少 files，未按空目录处理")?.iter().cloned());
        if data["has_more"]!=true{break;}
        page=data["next_page_token"].as_str().unwrap_or("").to_string();if page.is_empty()||!seen.insert(page.clone()){return Err("云盘分页中断或重复，清单不完整，未继续同步".into());}
    }Ok(rows)
}
#[derive(Deserialize)]
pub struct Browse {credential:String,#[serde(default)]state:String,folder:String}
pub async fn folders(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Browse>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用云盘同步");}
    let result=async {if !token_ok(&q.folder){return Err("请输入目标云盘文件夹链接或有效 token".into());}let c=http()?;let t=access(&c,&q.credential,&q.state).await?;let rows=listing(&c,&t,&q.folder).await?;
        Ok::<_,String>(json!({"items":rows.into_iter().filter(|v|v["type"]=="folder").map(|v|json!({"name":v["name"],"token":v["token"],"url":v["url"]})).collect::<Vec<_>>()}))}.await;
    match result{Ok(v)=>ApiResponse::ok(v),Err(e)=>ApiResponse::fail(e)}
}
#[derive(Clone,Deserialize)]
pub struct Entry {path:String,kind:String,#[serde(default)]size:u64,#[serde(default)]modified:u64}
#[derive(Deserialize)]
pub struct Start {credential:String,#[serde(default)]state:String,folder:String,entries:Vec<Entry>}
#[derive(Clone,Serialize,Deserialize)]
struct Mark {size:u64,modified:u64,token:String,remote_modified:String}
fn mark_path()->std::path::PathBuf{crate::ws_relay::event_dir().join("drive-sync.json")}
fn load_marks()->HashMap<String,Mark>{crate::secure_store::read_json(&mark_path()).and_then(|v|serde_json::from_value(v).ok()).unwrap_or_default()}
fn mark_key(c:&str,state:&str,f:&str,p:&str)->String{json!(["user",c,state,f,p]).to_string()}
struct Session {credential:String,state:String,root:String,entries:BTreeMap<String,Entry>,folders:HashMap<String,String>,remote:HashMap<String,Value>,plans:HashMap<String,String>,uploads:HashMap<String,Upload>,created:Instant}
struct Upload {id:String,blocks:u64,block_size:u64,next:u64,received:u64,overwrite:bool,previous:String}
fn sessions()->&'static Mutex<HashMap<String,Arc<tokio::sync::Mutex<Session>>>>{static S:OnceLock<Mutex<HashMap<String,Arc<tokio::sync::Mutex<Session>>>>>=OnceLock::new();S.get_or_init(||Mutex::new(HashMap::new()))}
fn session(id:&str)->Result<Arc<tokio::sync::Mutex<Session>>,String>{sessions().lock().map_err(|_|"同步会话不可用")?.get(id).cloned().ok_or("同步会话过期，请重新预览".into())}
static PLAN:tokio::sync::Semaphore=tokio::sync::Semaphore::const_new(1);
fn validate_entries(entries:&[Entry])->Result<BTreeMap<String,Entry>,String>{
    if entries.is_empty(){return Err("请先选择本地文件或文件夹".into());}
    let mut out=BTreeMap::new();for e in entries {if !path_ok(&e.path)||!matches!(e.kind.as_str(),"file"|"folder"){return Err(format!("本地条目路径不合法：{}",e.path));}if out.insert(e.path.clone(),e.clone()).is_some(){return Err(format!("本地重复路径：{}",e.path));}}
    for e in entries {if let Some((parent,_))=e.path.rsplit_once('/'){if out.get(parent).is_none_or(|v|v.kind!="folder"){return Err(format!("缺少父目录：{parent}"));}}}
    Ok(out)
}
fn action(e:&Entry,r:Option<&Value>,mark:Option<&Mark>)->String{
    let Some(r)=r else{return if e.kind=="folder"{"create_folder"}else{"upload"}.into();};
    if r["type"]!=e.kind{return "conflict".into();}
    if e.kind=="folder"{return "reuse_folder".into();}
    if mark.is_some_and(|m|m.size==e.size&&m.modified==e.modified&&r["token"]==m.token&&r["modified_time"]==m.remote_modified){"skip"}else{"overwrite"}.into()
}
pub async fn preview(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Start>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用云盘同步");}
    let Ok(_permit)=PLAN.try_acquire() else{return ApiResponse::fail("另一项同步预览正在运行，请稍候");};
    let result=async{
        if !token_ok(&q.folder){return Err("目标目录 token 无效".into());}let entries=validate_entries(&q.entries)?;let c=http()?;let t=access(&c,&q.credential,&q.state).await?;
        let mut s=Session{credential:q.credential,state:q.state,root:q.folder.clone(),entries,folders:HashMap::from([(String::new(),q.folder)]),remote:HashMap::new(),plans:HashMap::new(),uploads:HashMap::new(),created:Instant::now()};
        let marks=load_marks();let mut plan=Vec::new();let mut children=HashMap::<String,Vec<Value>>::new();
        for (path,e) in &s.entries{
            let (parent,name)=path.rsplit_once('/').unwrap_or(("",path.as_str()));
            let mut found=None;let mut duplicates=false;
            if let Some(token)=s.folders.get(parent){
                if !children.contains_key(parent){children.insert(parent.into(),listing(&c,&t,token).await?);}
                let matched:Vec<_>=children[parent].iter().filter(|v|v["name"]==name).cloned().collect();duplicates=matched.len()>1;found=matched.into_iter().next();
            }
            let a=if duplicates{"conflict".into()}else{action(e,found.as_ref(),marks.get(&mark_key(&s.credential,&s.state,&s.root,path)))};
            if e.kind=="folder"&&a=="reuse_folder"{let token=found.as_ref().and_then(|v|v["token"].as_str()).ok_or("云端目录没有 token")?;s.folders.insert(path.clone(),token.into());}
            if let Some(r)=found{s.remote.insert(path.clone(),r);}
            s.plans.insert(path.clone(),a.clone());plan.push(json!({"path":path,"kind":e.kind,"size":e.size,"action":a}));
        }
        let id=crate::credentials::random_bytes(24).ok_or("无法创建安全同步会话")?.iter().map(|b|format!("{b:02x}")).collect::<String>();
        let mut all=sessions().lock().map_err(|_|"同步会话不可用")?;all.retain(|_,v|v.try_lock().map(|s|s.created.elapsed()<Duration::from_secs(7200)).unwrap_or(true));all.insert(id.clone(),Arc::new(tokio::sync::Mutex::new(s)));
        Ok::<_,String>(json!({"session":id,"items":plan,"comparison":"已同步记录按大小和修改时间比较；不删除云端文件"}))
    }.await;match result{Ok(v)=>ApiResponse::ok(v),Err(e)=>ApiResponse::fail(e)}
}
#[derive(Deserialize)]
pub struct Op {session:String,path:String,operation:String,#[serde(default)]confirmed_overwrite:bool}
static WRITES:tokio::sync::Semaphore=tokio::sync::Semaphore::const_new(1);
async fn operate(q:Op)->Result<Value,String>{
    let _serial=WRITES.try_acquire().map_err(|_|"另一项云盘操作正在执行，请等待，不要重复提交")?;
    let handle=session(&q.session)?;let mut s=handle.try_lock().map_err(|_|"该同步有操作正在执行，请勿重复提交")?;
    if s.created.elapsed()>Duration::from_secs(7200){return Err("同步会话已过期".into());}
    let e=s.entries.get(&q.path).ok_or("路径不在用户选定清单内")?.clone();let plan=s.plans.get(&q.path).cloned().ok_or("缺少预览计划")?;
    if plan=="conflict"{return Err("云端同名冲突或类型不一致，未上传或覆盖".into());}
    if plan=="skip"{return Ok(json!({"action":"skipped"}));}
    let c=http()?;let t=access(&c,&s.credential,&s.state).await?;
    let (parent,name)=q.path.rsplit_once('/').unwrap_or(("",q.path.as_str()));let parent_token=s.folders.get(parent).cloned().ok_or("父目录尚未创建或存在冲突")?;
    match q.operation.as_str(){
        "folder"=>{
            if e.kind!="folder"{return Err("不是目录".into());}
            if s.folders.contains_key(&q.path){return Ok(json!({"action":"folder_reused"}));}
            let current=listing(&c,&t,&parent_token).await?;let matches:Vec<_>=current.iter().filter(|v|v["name"]==name).collect();
            let token=if matches.len()==1&&matches[0]["type"]=="folder"{matches[0]["token"].as_str().ok_or("目录缺少 token")?.to_string()}
            else if !matches.is_empty(){return Err("目录已发生同名冲突，未创建".into());}
            else {response(c.post(format!("{BASE}/open-apis/drive/v1/files/create_folder")).bearer_auth(&t).json(&json!({"name":name,"folder_token":parent_token}))).await?["token"].as_str().ok_or("创建目录结果未知，请核对云端清单")?.to_string()};
            s.folders.insert(q.path,token);Ok(json!({"action":"folder_ready"}))
        },
        "prepare"=>{
            if e.kind!="file"||s.uploads.contains_key(&q.path){return Err("不是文件或上传已准备，请不要重复提交".into());}
            let current=listing(&c,&t,&parent_token).await?;let matches:Vec<_>=current.iter().filter(|v|v["name"]==name).collect();
            let previous=s.remote.get(&q.path).and_then(|v|v["token"].as_str()).unwrap_or("").to_string();
            let overwrite=plan=="overwrite";
            if overwrite && name.to_lowercase().ends_with(".md") {return Err("原生 Markdown 文件不使用普通文件覆盖接口，未修改云端文件".into());}
            if overwrite {if !q.confirmed_overwrite{return Err("存在同名文件，需确认覆盖后执行".into());}if matches.len()!=1||matches[0]["type"]!="file"||matches[0]["token"]!=previous||matches[0]["modified_time"]!=s.remote[&q.path]["modified_time"]{return Err("预览后云端文件已变化或冲突，请重新预览".into());}}
            else if !matches.is_empty(){return Err("预览后出现同名文件，请重新预览，未上传重复副本".into());}
            let mut body=json!({"file_name":name,"parent_type":"explorer","parent_node":parent_token,"size":e.size});if overwrite{body["file_token"]=json!(previous);}
            let d=response(c.post(format!("{BASE}/open-apis/drive/v1/files/upload_prepare")).bearer_auth(&t).json(&body)).await?;
            let id=d["upload_id"].as_str().ok_or("上传预处理缺少 upload_id")?.to_string();let blocks=d["block_num"].as_u64().ok_or("上传预处理缺少块数")?;let block_size=d["block_size"].as_u64().filter(|n|*n>0&&*n<=MAX_CHUNK as u64).ok_or("上传分块大小不受支持")?;
        if !token_ok(&id){return Err("上传预处理标识不合法".into());}
        if blocks!=e.size.div_ceil(block_size){return Err("云端分块数与文件大小不一致，未发送内容".into());}
            s.uploads.insert(q.path,Upload{id,blocks,block_size,next:0,received:0,overwrite,previous});Ok(json!({"block_size":block_size,"block_num":blocks}))
        },
        "finish"=>{
            let u=s.uploads.get(&q.path).ok_or("请先准备上传")?;if u.next!=u.blocks||u.received!=e.size{return Err("文件块不完整，未完成上传".into());}
            let d=response(c.post(format!("{BASE}/open-apis/drive/v1/files/upload_finish")).bearer_auth(&t).json(&json!({"upload_id":u.id,"block_num":u.blocks}))).await?;
            let token=d["file_token"].as_str().ok_or("完成上传结果未知，请核对云端清单")?.to_string();
            if u.overwrite && (token!=u.previous || d["version"].is_null()) {return Err("云端未确认原地更新版本，可能未支持覆盖协议，请核对云端，不会删除或自动重试".into());}
            let action=if u.overwrite{"overwritten"}else{"uploaded"};
            let mark=listing(&c,&t,&parent_token).await.ok().and_then(|v|v.into_iter().find(|v|v["token"]==token));
            if let Some(remote)=mark{let mut marks=load_marks();marks.insert(mark_key(&s.credential,&s.state,&s.root,&q.path),Mark{size:e.size,modified:e.modified,token,remote_modified:remote["modified_time"].as_str().unwrap_or("").into()});let _=crate::secure_store::write_json(&mark_path(),&serde_json::to_value(marks).unwrap());}
            s.uploads.remove(&q.path);s.plans.insert(q.path,"skip".into());Ok(json!({"action":action}))
        },_=>Err("未知同步操作".into())
    }
}
pub async fn operation(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Op>)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用云盘同步");}match operate(q).await{Ok(v)=>ApiResponse::ok(v),Err(e)=>ApiResponse::fail(e)}
}
#[derive(Deserialize)]
pub struct Part {session:String,path:String,seq:u64}
pub async fn part(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Query(q):Query<Part>,body:Bytes)->Json<ApiResponse<Value>>{
    if !local(peer,&h){return ApiResponse::fail("请在本机页面使用云盘同步");}
    let result=async{let _serial=WRITES.try_acquire().map_err(|_|"另一项云盘操作正在执行，请等待")?;let handle=session(&q.session)?;let mut s=handle.try_lock().map_err(|_|"有文件块正在上传，请勿并发")?;
        if s.created.elapsed()>Duration::from_secs(7200){return Err("同步会话已过期".into());}
        let e=s.entries.get(&q.path).ok_or("文件不在选择范围内")?.clone();let c=http()?;let t=access(&c,&s.credential,&s.state).await?;
        let u=s.uploads.get_mut(&q.path).ok_or("请先准备上传")?;
        let expected=(e.size-u.received).min(u.block_size);if q.seq!=u.next||q.seq>=u.blocks||body.len()as u64!=expected{return Err("文件块序号或大小不一致，未发送".into());}
        let boundary=format!("DriveSync{}",u.id);let mut bytes=Vec::new();
        for (name,value) in [("upload_id",u.id.clone()),("seq",q.seq.to_string()),("size",body.len().to_string())]{bytes.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes());}
        bytes.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"block\"\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes());bytes.extend_from_slice(&body);bytes.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        response(c.post(format!("{BASE}/open-apis/drive/v1/files/upload_part")).bearer_auth(&t).header("Content-Type",format!("multipart/form-data; boundary={boundary}")).body(bytes)).await?;
        u.next+=1;u.received+=body.len()as u64;Ok::<_,String>(json!({"received":u.received}))}.await;match result{Ok(v)=>ApiResponse::ok(v),Err(e)=>ApiResponse::fail(e)}
}
#[cfg(test)]
mod tests {
 use super::*;
 #[test]fn forbidden_reports_exact_stage(){let e=cloud_error(operation_label("/open-apis/drive/v1/files/create_folder"),403,&json!({"code":1061004,"msg":"forbidden"}));assert!(e.contains("创建云盘文件夹"));assert!(e.contains("已授权用户"));assert!(e.contains("编辑权限"));}
 #[test]fn selected_paths_stay_inside_manifest(){for p in ["/etc/passwd","a/../b","a//b","a\\b",".","a/./b"]{assert!(!path_ok(p));}assert!(path_ok("资料/空目录"));}
 #[test]fn parent_manifest_required(){let e=Entry{path:"资料/a.pdf".into(),kind:"file".into(),size:1,modified:1};assert!(validate_entries(&[e.clone()]).is_err());assert!(validate_entries(&[Entry{path:"资料".into(),kind:"folder".into(),size:0,modified:0},e]).is_ok());}
 #[test]fn incremental_and_conflicts(){let e=Entry{path:"a.pdf".into(),kind:"file".into(),size:12,modified:7};let r=json!({"type":"file","token":"x","modified_time":"9"});let m=Mark{size:12,modified:7,token:"x".into(),remote_modified:"9".into()};assert_eq!(action(&e,None,None),"upload");assert_eq!(action(&e,Some(&r),Some(&m)),"skip");assert_eq!(action(&e,Some(&r),None),"overwrite");assert_eq!(action(&e,Some(&json!({"type":"folder"})),None),"conflict");}
 #[tokio::test]async fn listing_paginates_and_rejects_missing_cursor(){
  for invalid in [false,true]{
   let listener=std::net::TcpListener::bind("127.0.0.1:0").unwrap();let addr=listener.local_addr().unwrap();
   let server=std::thread::spawn(move||{use std::io::{BufRead,Write};for index in 0..if invalid{1}else{2}{let(mut stream,_)=listener.accept().unwrap();stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();let mut reader=std::io::BufReader::new(stream.try_clone().unwrap());let mut first=String::new();reader.read_line(&mut first).unwrap();assert!(first.contains("folder_token=fixture"));if index==1{assert!(first.contains("page_token=next"));}loop{let mut line=String::new();reader.read_line(&mut line).unwrap();if line=="\r\n"{break;}}
    let body=if index==0{json!({"code":0,"data":{"files":[{"type":"folder","token":"a","name":"目录"}],"has_more":true,"next_page_token":if invalid{""}else{"next"}}})}else{json!({"code":0,"data":{"files":[{"type":"file","token":"b","name":"b.txt"}],"has_more":false}})}.to_string();write!(stream,"HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();}});
   let result=listing_at(&reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap(),"fixture","fixture",&format!("http://{addr}")).await;if invalid{assert!(result.is_err());}else{assert_eq!(result.unwrap().len(),2);}server.join().unwrap();
  }
 }
 #[test]fn foreign_pages_cannot_upload(){let mut h=HeaderMap::new();h.insert("host","127.0.0.1:8899".parse().unwrap());h.insert("origin","http://evil.invalid".parse().unwrap());assert!(!local("127.0.0.1:2".parse().unwrap(),&h));h.insert("origin","http://127.0.0.1:8899".parse().unwrap());assert!(local("127.0.0.1:2".parse().unwrap(),&h));assert!(!local("10.0.0.2:2".parse().unwrap(),&h));}
}
