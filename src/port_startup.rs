//! Local browser port-conflict handling. No process is stopped during startup.
use axum::{extract::{ConnectInfo,Json},http::HeaderMap};
use serde::Deserialize;
use serde_json::{json,Value};
use std::{net::SocketAddr,sync::{OnceLock,Mutex,atomic::{AtomicBool,Ordering}},time::Duration};
use tokio::{net::TcpListener,sync::{mpsc,oneshot}};
use crate::error::ApiResponse;

pub type Handoff=(TcpListener,oneshot::Sender<()>);
struct Control {host:String,preferred:u16,initial:u16,actual:Mutex<u16>,token:String,busy:AtomicBool,sender:mpsc::Sender<Handoff>}
static CONTROL:OnceLock<Control>=OnceLock::new();
pub fn initialize(host:String,preferred:u16,actual:u16,sender:mpsc::Sender<Handoff>){
    let _=CONTROL.set(Control{host,preferred,initial:actual,actual:Mutex::new(actual),token:crate::credentials::random_bytes(32).expect("系统随机数不可用").iter().map(|b|format!("{b:02x}")).collect(),busy:AtomicBool::new(false),sender});
}
fn local(peer:SocketAddr,h:&HeaderMap,c:&Control,write:bool)->bool{
    if !peer.ip().is_loopback(){return false;}
    let host=h.get("host").and_then(|v|v.to_str().ok()).unwrap_or("");
    let port=*c.actual.lock().unwrap();
    if ![format!("127.0.0.1:{port}"),format!("localhost:{port}"),format!("127.0.0.1:{}",c.initial),format!("localhost:{}",c.initial),format!("127.0.0.1:{}",c.preferred),format!("localhost:{}",c.preferred)].contains(&host.to_string()){return false;}
    if let Some(origin)=h.get("origin") {if origin.to_str().ok()!=Some(format!("http://{host}").as_str()){return false;}}
    else if write{return false;}
    if h.get("sec-fetch-site").and_then(|v|v.to_str().ok())==Some("cross-site"){return false;}
    true
}
fn owner(port:u16)->Option<(u32,String)>{let pid=crate::listener_pid(port)?;let exe=crate::process_exe(pid)?;Some((pid,exe))}
fn owner_name(exe:&str)->String{std::path::Path::new(exe).file_name().and_then(|s|s.to_str()).unwrap_or("未知应用").to_string()}
pub async fn status(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap)->Json<ApiResponse<Value>>{
    let Some(c)=CONTROL.get()else{return ApiResponse::fail("启动状态尚未初始化")};
    if !local(peer,&h,c,false){return ApiResponse::fail("端口管理仅限本机同源浏览器")}
    let actual=*c.actual.lock().unwrap();
    let found=if actual!=c.preferred{tokio::task::spawn_blocking(move||owner(c.preferred)).await.ok().flatten()}else{None};
    ApiResponse::ok(json!({"preferred":c.preferred,"actual":actual,"conflict":actual!=c.preferred,"canTakeover":actual!=c.preferred&&c.preferred==8899,"busy":c.busy.load(Ordering::SeqCst),"token":c.token,"owner":found.map(|(pid,exe)|json!({"pid":pid,"name":owner_name(&exe)}))}))
}
#[derive(Deserialize)]pub struct Takeover{token:String,expected_pid:Option<u32>,confirmed:bool}
struct BusyGuard(&'static AtomicBool);
impl Drop for BusyGuard{fn drop(&mut self){self.0.store(false,Ordering::SeqCst);}}
async fn reserve(c:&Control)->Result<TcpListener,std::io::Error>{TcpListener::bind(format!("{}:{}",c.host,c.preferred)).await}
pub async fn takeover(ConnectInfo(peer):ConnectInfo<SocketAddr>,h:HeaderMap,Json(q):Json<Takeover>)->Json<ApiResponse<Value>>{
    let Some(c)=CONTROL.get()else{return ApiResponse::fail("启动状态尚未初始化")};
    if !local(peer,&h,c,true)||q.token!=c.token||!q.confirmed{return ApiResponse::fail("必须从本机浏览器明确确认端口切换")}
    if c.preferred!=8899{return ApiResponse::fail("仅支持接管默认8899端口")}
    if c.busy.swap(true,Ordering::SeqCst){return ApiResponse::fail("正在处理端口切换，请勿重复点击")}
    let _guard=BusyGuard(&c.busy);
    if *c.actual.lock().unwrap()==8899{return ApiResponse::ok(json!({"ready":true,"port":8899,"url":"http://127.0.0.1:8899/"}))}
    let result=async{
        let listener=match reserve(c).await{
            Ok(l)=>l,
            Err(e) if e.kind()==std::io::ErrorKind::AddrInUse=>{
                let captured=tokio::task::spawn_blocking(||owner(8899)).await.map_err(|_|"无法核对占用程序")?.ok_or("无法唯一识别占用应用，请手动关闭后再试")?;
                if !safe_owner(q.expected_pid,&captured){return Err("占用应用已变化或不可安全识别，请刷新提示后重新确认".to_string())}
                // Check again immediately before sending the graceful termination request.
                let verified=captured.clone();
                let stopped=tokio::task::spawn_blocking(move||{
                    if owner(8899).as_ref()!=Some(&verified){return Err("占用应用已变化，未关闭任何进程".to_string())}
                    close_owner(verified.0)
                }).await.map_err(|_|"关闭应用请求未完成")?;stopped?;
                let mut bound=None;
                for _ in 0..40{tokio::time::sleep(Duration::from_millis(150)).await;match reserve(c).await{Ok(l)=>{bound=Some(l);break},Err(e)if e.kind()==std::io::ErrorKind::AddrInUse=>{},Err(e)=>return Err(format!("绑定8899失败：{e}"))}}
                bound.ok_or("占用应用尚未退出，未强制关闭；请保存其内容并手动关闭后重试")?
            },
            Err(e)=>return Err(format!("绑定8899失败：{e}")),
        };
        let (tx,rx)=oneshot::channel();
        c.sender.send((listener,tx)).await.map_err(|_|"端口已释放，但当前程序未能启用8899；备用端口服务仍保留")?;
        rx.await.map_err(|_|"8899服务启动结果未确认；请检查当前程序")?;
        *c.actual.lock().unwrap()=8899;
        Ok::<_,String>(json!({"ready":true,"port":8899,"url":"http://127.0.0.1:8899/"}))
    }.await;
    match result{Ok(v)=>ApiResponse::ok(v),Err(e)=>ApiResponse::fail(e)}
}
fn safe_owner(expected:Option<u32>,found:&(u32,String))->bool{expected==Some(found.0)&&found.0>1&&found.0!=std::process::id()&&!found.1.trim().is_empty()}
fn close_owner(pid:u32)->Result<(),String>{
    // No forced termination, process-tree kill or broad process-name matching.
    #[cfg(target_os="windows")]
    let mut command={let mut c=std::process::Command::new(crate::win_sys("taskkill.exe"));c.args(["/PID",&pid.to_string()]);c};
    #[cfg(not(target_os="windows"))]
    let mut command={let mut c=std::process::Command::new(crate::resolve_cmd(&["/bin/kill".to_string(),"/usr/bin/kill".to_string(),"kill".to_string()]));c.args(["-TERM",&pid.to_string()]);c};
    let output=command.output().map_err(|e|format!("无法请求关闭应用：{e}"))?;
    if output.status.success(){Ok(())}else{Err(format!("占用应用未关闭：{}；请手动保存并关闭应用后重试",String::from_utf8_lossy(&output.stderr).trim()))}
}
#[cfg(test)]mod tests{
    use super::*;
    fn fixture()->Control{let(tx,_)=mpsc::channel(1);Control{host:"127.0.0.1".into(),preferred:8899,initial:8900,actual:Mutex::new(8900),token:"test".into(),busy:AtomicBool::new(false),sender:tx}}
    #[test]fn local_write_boundary(){let c=fixture();let mut h=HeaderMap::new();h.insert("host","127.0.0.1:8900".parse().unwrap());assert!(local("127.0.0.1:10".parse().unwrap(),&h,&c,false));assert!(!local("127.0.0.1:10".parse().unwrap(),&h,&c,true));h.insert("origin","http://127.0.0.1:8900".parse().unwrap());assert!(local("127.0.0.1:10".parse().unwrap(),&h,&c,true));assert!(!local("10.0.0.1:10".parse().unwrap(),&h,&c,true));h.insert("origin","https://evil.invalid".parse().unwrap());assert!(!local("127.0.0.1:10".parse().unwrap(),&h,&c,true));}
    #[test]fn pid_must_match_and_never_self(){assert!(!safe_owner(None,&(10,"app".into())));assert!(!safe_owner(Some(20),&(10,"app".into())));assert!(!safe_owner(Some(1),&(1,"app".into())));assert!(!safe_owner(Some(std::process::id()),&(std::process::id(),"app".into())));assert!(safe_owner(Some(u32::MAX),&(u32::MAX,"app".into())));}
    #[test]fn busy_guard_releases(){let flag=Box::leak(Box::new(AtomicBool::new(true)));{let _g=BusyGuard(flag);}assert!(!flag.load(Ordering::SeqCst));}
}
