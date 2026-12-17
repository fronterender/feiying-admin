//! Import a public HTTP(S) PDF without browser CORS dependence. Each redirect
//! destination is checked and DNS answers pinned; never fetch private services.
use super::*;
use std::net::IpAddr;
use std::time::Duration;

#[derive(Deserialize)]
pub struct RemoteInput { id: String, url: String }
fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a,b,c,_]=v.octets();
            !(a==0 || a==10 || a==127 || a>=224 || (a==169&&b==254) || (a==172&&(16..=31).contains(&b)) ||
              (a==192&&b==168) || (a==100&&(64..=127).contains(&b)) || (a==198&&(b==18||b==19)) ||
              (a==192&&b==0&&(c==0||c==2)) || (a==198&&b==51&&c==100) || (a==203&&b==0&&c==113))
        },
        IpAddr::V6(v) => {
            if let Some(v4)=v.to_ipv4_mapped(){return public_ip(IpAddr::V4(v4));}
            let s=v.segments();
            (s[0]&0xe000)==0x2000 && !(s[0]==0x2001 && (s[1]==0x0db8 || s[1]<0x0200)) && s[0]!=0x2002
        }
    }
}
fn remote_address(raw:&str) -> Result<reqwest::Url,String> {
    let url=reqwest::Url::parse(raw).map_err(|_|"在线 PDF 地址格式不正确")?;
    if !matches!(url.scheme(),"https"|"http") || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() {
        return Err("在线 PDF 只支持不含账号密码的 HTTP(S) 地址".into());
    }
    if !matches!(url.port_or_known_default(),Some(80|443)) {return Err("在线 PDF 仅允许公共网站的 80/443 端口".into());}
    if let Some(host)=url.host_str() {
        if host.eq_ignore_ascii_case("localhost") || host.ends_with(".localhost") || host.ends_with(".local") || host.ends_with(".internal") {
            return Err("在线 PDF 不允许本机或内网地址".into());
        }
        if let Ok(ip)=host.trim_matches(['[',']']).parse::<IpAddr>() {if !public_ip(ip){return Err("在线 PDF 不允许本机或内网地址".into());}}
    }
    Ok(url)
}
async fn fetch_pdf(raw:&str) -> Result<(String,Vec<u8>),String> {
    let mut url=remote_address(raw)?;
    for hop in 0..=5 {
        let host=url.host_str().ok_or("PDF 地址缺少主机名")?.to_string();
        let port=url.port_or_known_default().unwrap();
        let addresses:Vec<_>=tokio::time::timeout(Duration::from_secs(8),tokio::net::lookup_host((host.trim_matches(['[',']']),port)))
            .await.map_err(|_|"PDF 地址解析超时")?.map_err(|_|"PDF 地址无法解析")?.collect();
        if addresses.is_empty() || addresses.iter().any(|a|!public_ip(a.ip())) {return Err("在线 PDF 地址解析到本机、内网或不可用地址，已停止读取".into());}
        let client=reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(12)).timeout(Duration::from_secs(45))
            .resolve_to_addrs(&host,&addresses).build().map_err(|_|"PDF 下载连接初始化失败")?;
        let mut response=client.get(url.clone()).header(reqwest::header::ACCEPT,"application/pdf")
            .send().await.map_err(|_|"在线 PDF 下载失败，请确认文件地址可公开访问")?;
        if response.status().is_redirection() {
            if hop==5 {return Err("在线 PDF 重定向次数过多".into());}
            let target=response.headers().get(reqwest::header::LOCATION).and_then(|v|v.to_str().ok()).ok_or("PDF 重定向缺少目标地址")?;
            url=remote_address(url.join(target).map_err(|_|"PDF 重定向地址无效")?.as_str())?;
            continue;
        }
        if !response.status().is_success(){return Err(format!("在线 PDF 返回 HTTP {}，未导入",response.status().as_u16()));}
        if response.content_length().is_some_and(|n|n>MAX_BYTES as u64){return Err("在线 PDF 超过 200MB，未导入".into());}
        let mut bytes=Vec::new();
        while let Some(chunk)=response.chunk().await.map_err(|_|"在线 PDF 下载中断，未导入")? {
            if bytes.len()+chunk.len()>MAX_BYTES {return Err("在线 PDF 超过 200MB，未导入".into());}
            bytes.extend_from_slice(&chunk);
        }
        if detect_kind(&bytes)!=Some("pdf") {return Err("该地址返回的不是 PDF 文件（可能是登录页或网页），未导入".into());}
        if lopdf::Document::load_mem(&bytes).is_err(){return Err("在线 PDF 文件损坏或格式无法解析，未导入".into());}
        let file=url.path_segments().and_then(|s|s.filter(|s|!s.is_empty()).next_back()).unwrap_or("在线文档.pdf");
        // Decode filename only, not URL parameters: preserve signed URLs exactly.
        let mut name=Vec::new();let raw=file.as_bytes();let mut i=0;
        while i<raw.len(){if raw[i]==b'%'&&i+2<raw.len(){if let Ok(hex)=std::str::from_utf8(&raw[i+1..i+3]){if let Ok(b)=u8::from_str_radix(hex,16){name.push(b);i+=3;continue;}}}name.push(raw[i]);i+=1;}
        let mut name=clean_name(&String::from_utf8_lossy(&name));
        if !name.to_lowercase().ends_with(".pdf"){name.push_str(".pdf");}
        return Ok((name,bytes));
    }
    Err("在线 PDF 下载未完成".into())
}
pub async fn import_url(State(state):State<AppState>,Json(input):Json<RemoteInput>) -> Json<ApiResponse<Value>> {
    if !id_ok(&input.id){return ApiResponse::fail("自动加载在线 PDF 需要有效的 id 参数");}
    let existing=load_index().into_iter().find(|d|d.id==input.id);
    if existing.as_ref().is_some_and(|d|!d.versions.is_empty()||d.pending.is_some()) {
        return ApiResponse::ok(json!({"id":input.id,"existing":true}));
    }
    let (name,bytes)=match tokio::time::timeout(Duration::from_secs(60),fetch_pdf(&input.url)).await {
        Ok(Ok(file))=>file,Ok(Err(e))=>return ApiResponse::fail(e),Err(_)=>return ApiResponse::fail("在线 PDF 下载超时，未导入"),
    };
    // Recheck after downloading so another upload cannot be overwritten.
    if load_index().iter().any(|d|d.id==input.id && (!d.versions.is_empty()||d.pending.is_some())) {
        return ApiResponse::ok(json!({"id":input.id,"existing":true}));
    }
    let mut q=HashMap::new();q.insert("name".into(),name);q.insert("id".into(),input.id.clone());
    if existing.is_some() { upload_into(Path(input.id),Query(q),Bytes::from(bytes)).await }
    else { upload(State(state),Query(q),Bytes::from(bytes)).await }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "requires public network; fetch only, never saves user documents"]
    async fn public_pdf_download_is_parseable_without_browser_cors() {
        let (name,bytes)=fetch_pdf("https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf").await.unwrap();
        assert!(name.ends_with(".pdf"));
        assert!(!lopdf::Document::load_mem(&bytes).unwrap().get_pages().is_empty());
    }
    #[test]
    fn rejects_nonpublic_destinations_without_network() {
        for address in ["file:///tmp/test.pdf","http://127.0.0.1/x","http://10.0.0.1/x","http://[::1]/x","http://localhost/x","https://user:pwd@example.com/x","http://example.com:8899/x","http://169.254.169.254/x"]{assert!(remote_address(address).is_err(),"{address}");}
        assert!(remote_address("https://example.com/sample.pdf?token=a%2Fb%25").is_ok());
        assert!(!public_ip(IpAddr::V4(std::net::Ipv4Addr::new(192,168,1,1))));
        assert!(!public_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(public_ip("8.8.8.8".parse().unwrap()));
    }
}
