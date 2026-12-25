//! Import a public HTTP(S) PDF without browser CORS dependence. Each redirect
//! destination is checked and DNS answers pinned; never fetch private services.
use super::*;
use std::net::IpAddr;
use std::time::Duration;

#[derive(Deserialize)]
pub struct RemoteInput {
    url: String,
}
fn source_key(url: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(url.as_bytes()))
}
fn existing_source<'a>(list: &'a [PdfDoc], key: &str) -> Result<Option<&'a PdfDoc>, String> {
    let mut matches = list.iter().filter(|d| d.source_key == key);
    let first = matches.next();
    if matches.next().is_some() {
        return Err("同一在线来源关联多个文档，请核对，不猜测打开版本".into());
    }
    Ok(first)
}
fn persist_remote_in(
    dir: &std::path::Path,
    list: &mut Vec<PdfDoc>,
    key: &str,
    name: &str,
    bytes: &[u8],
) -> Result<Value, String> {
    if let Some(doc) = existing_source(list, key)? {
        return Ok(json!({"id":doc.id,"existing":true,"current":doc.current}));
    }
    let kind = checked_document_kind(bytes)?;
    if key.len() != 64
        || !key.bytes().all(|b| b.is_ascii_hexdigit())
        || bytes.len() > MAX_BYTES
        || (kind == "pdf" && lopdf::Document::load_mem(bytes).is_err())
    {
        return Err("在线文档内容或内部来源键无效，未导入".into());
    }
    // An internal source-scoped ID is stable across reloads, independent of every external ID.
    let id = format!("url-{}", &key[..60]);
    if list.iter().any(|d| d.id == id) {
        return Err("内部文档标识冲突，未覆盖已有文档".into());
    }
    let file = format!("{id}.pdf");
    let path = dir.join(&file);
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|_| "来源文件路径已存在或不可写，导入状态需核对，未覆盖文件")?;
    f.write_all(bytes)
        .and_then(|_| f.sync_all())
        .map_err(|_| "在线PDF写入未确认，请核对导入状态")?;
    let at = now_iso();
    let doc = PdfDoc {
        id: id.clone(),
        source_key: key.into(),
        name: strip_ext(name),
        pdf_name: clean_name(name),
        kind: kind.into(),
        size: bytes.len() as u64,
        updated: at.clone(),
        versions: vec![PdfVersion {
            v: 1,
            file,
            size: bytes.len() as u64,
            created_at: at.clone(),
            at,
            label: "初始版本".into(),
            operator: String::new(),
            role: "在线导入".into(),
            source: "local".into(),
        }],
        current: 1,
        ..Default::default()
    };
    let mut updated = list.clone();
    updated.insert(0, doc);
    let temp = dir.join(format!("index-import-{id}.tmp"));
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|_| "导入索引不可写，状态需核对")?;
    f.write_all(
        serde_json::to_string_pretty(&updated)
            .map_err(|e| e.to_string())?
            .as_bytes(),
    )
    .and_then(|_| f.sync_all())
    .map_err(|_| "导入索引写入未确认，请核对")?;
    std::fs::rename(&temp, dir.join("index.json")).map_err(|_| "导入索引提交未确认，请核对")?;
    *list = updated;
    #[cfg(unix)]
    std::fs::File::open(dir)
        .and_then(|f| f.sync_all())
        .map_err(|_| "导入持久化未确认，请核对后重试相同来源")?;
    Ok(json!({"id":id,"existing":false,"current":1}))
}
fn strict_remote_index() -> Result<Vec<PdfDoc>, String> {
    match std::fs::read(index_path()) {
        Ok(raw) => {
            serde_json::from_slice::<Vec<PdfDoc>>(&raw)
                .map_err(|_| "文档索引无法解析，未覆盖历史文档")?;
            Ok(load_index())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(_) => Err("文档索引不可读取，未覆盖历史文档".into()),
    }
}
fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            !(a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 100 && (64..=127).contains(&b))
                || (a == 198 && (b == 18 || b == 19))
                || (a == 192 && b == 0 && (c == 0 || c == 2))
                || (a == 198 && b == 51 && c == 100)
                || (a == 203 && b == 0 && c == 113))
        }
        IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return public_ip(IpAddr::V4(v4));
            }
            let s = v.segments();
            (s[0] & 0xe000) == 0x2000
                && !(s[0] == 0x2001 && (s[1] == 0x0db8 || s[1] < 0x0200))
                && s[0] != 0x2002
        }
    }
}
fn remote_address(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw).map_err(|_| "在线 PDF 地址格式不正确")?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("在线 PDF 只支持不含账号密码的 HTTP(S) 地址".into());
    }
    if !matches!(url.port_or_known_default(), Some(80 | 443)) {
        return Err("在线 PDF 仅允许公共网站的 80/443 端口".into());
    }
    if let Some(host) = url.host_str() {
        if host.eq_ignore_ascii_case("localhost")
            || host.ends_with(".localhost")
            || host.ends_with(".local")
            || host.ends_with(".internal")
        {
            return Err("在线 PDF 不允许本机或内网地址".into());
        }
        if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
            if !public_ip(ip) {
                return Err("在线 PDF 不允许本机或内网地址".into());
            }
        }
    }
    Ok(url)
}
fn login_destination(url: &reqwest::Url) -> bool {
    let host = url.host_str().unwrap_or("");
    let path = url.path().to_ascii_lowercase();
    (host == "accounts.feishu.cn" || host == "accounts.larksuite.com")
        && (path.contains("/login") || path.contains("/signin"))
}
async fn fetch_pdf(raw: &str) -> Result<(String, Vec<u8>), String> {
    let mut url = remote_address(raw)?;
    if login_destination(&url) {
        return Err(
            "PDF地址指向登录页，请在妙搭提供可直接下载的授权链接；本机后端不能共享浏览器登录态"
                .into(),
        );
    }
    for hop in 0..=5 {
        let host = url.host_str().ok_or("PDF 地址缺少主机名")?.to_string();
        let port = url.port_or_known_default().unwrap();
        let addresses: Vec<_> = tokio::time::timeout(
            Duration::from_secs(8),
            tokio::net::lookup_host((host.trim_matches(['[', ']']), port)),
        )
        .await
        .map_err(|_| "PDF 地址解析超时")?
        .map_err(|_| "PDF 地址无法解析")?
        .collect();
        if addresses.is_empty() || addresses.iter().any(|a| !public_ip(a.ip())) {
            return Err("在线 PDF 地址解析到本机、内网或不可用地址，已停止读取".into());
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(45))
            .resolve_to_addrs(&host, &addresses)
            .build()
            .map_err(|_| "PDF 下载连接初始化失败")?;
        let mut response=client.get(url.clone()).header(reqwest::header::ACCEPT,"application/pdf, application/vnd.openxmlformats-officedocument.wordprocessingml.document, application/octet-stream")
            .send().await.map_err(|_|"在线 PDF 下载失败，请确认文件地址可公开访问")?;
        if response.status().is_redirection() {
            if hop == 5 {
                return Err("在线 PDF 重定向次数过多".into());
            }
            let target = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("PDF 重定向缺少目标地址")?;
            url = remote_address(url.join(target).map_err(|_| "PDF 重定向地址无效")?.as_str())?;
            if login_destination(&url) {
                return Err("PDF源地址重定向到飞书登录页，并非PDF下载响应。请在妙搭获取带有效下载授权的文件直链，本机后端不共享浏览器登录态".into());
            }
            continue;
        }
        if !response.status().is_success() {
            return Err(format!(
                "在线 PDF 返回 HTTP {}，未导入",
                response.status().as_u16()
            ));
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_BYTES as u64)
        {
            return Err("在线 PDF 超过 200MB，未导入".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "在线 PDF 下载中断，未导入")?
        {
            if bytes.len() + chunk.len() > MAX_BYTES {
                return Err("在线 PDF 超过 200MB，未导入".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        let kind = checked_document_kind(&bytes)?;
        if kind == "pdf" && lopdf::Document::load_mem(&bytes).is_err() {
            return Err("在线 PDF 文件损坏或格式无法解析，未导入".into());
        }
        let file = url
            .path_segments()
            .and_then(|s| s.filter(|s| !s.is_empty()).next_back())
            .unwrap_or("在线文档.pdf");
        // Decode filename only, not URL parameters: preserve signed URLs exactly.
        let mut name = Vec::new();
        let raw = file.as_bytes();
        let mut i = 0;
        while i < raw.len() {
            if raw[i] == b'%' && i + 2 < raw.len() {
                if let Ok(hex) = std::str::from_utf8(&raw[i + 1..i + 3]) {
                    if let Ok(b) = u8::from_str_radix(hex, 16) {
                        name.push(b);
                        i += 3;
                        continue;
                    }
                }
            }
            name.push(raw[i]);
            i += 1;
        }
        let mut name = clean_name(&String::from_utf8_lossy(&name));
        let ext = if kind == "docx" { ".docx" } else { ".pdf" };
        if !name.to_lowercase().ends_with(ext) {
            if name.to_lowercase().ends_with(".pdf") || name.to_lowercase().ends_with(".docx") {
                if let Some(i) = name.rfind('.') {
                    name.truncate(i);
                }
            }
            name.push_str(ext);
        }
        return Ok((name, bytes));
    }
    Err("在线 PDF 下载未完成".into())
}
pub async fn import_url(
    State(_state): State<AppState>,
    input: Result<Json<RemoteInput>, axum::extract::rejection::JsonRejection>,
) -> Json<ApiResponse<Value>> {
    let input = match input {
        Ok(Json(v)) => v,
        Err(_) => return ApiResponse::fail("PDF导入参数必须是JSON并包含有效url，外部id无需提供"),
    };
    // id/ID fields are intentionally unknown/ignored, never validated or used.
    if let Err(e) = remote_address(&input.url) {
        return ApiResponse::fail(e);
    }
    let key = source_key(&input.url);
    let list = match strict_remote_index() {
        Ok(v) => v,
        Err(e) => return ApiResponse::fail(e),
    };
    match existing_source(&list, &key) {
        Ok(Some(doc)) => {
            return ApiResponse::ok(json!({"id":doc.id,"existing":true,"current":doc.current}))
        }
        Ok(None) => {}
        Err(e) => return ApiResponse::fail(e),
    }
    let (name, bytes) =
        match tokio::time::timeout(Duration::from_secs(60), fetch_pdf(&input.url)).await {
            Ok(Ok(file)) => file,
            Ok(Err(e)) => return ApiResponse::fail(e),
            Err(_) => return ApiResponse::fail("在线 PDF 下载超时，未导入"),
        };
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = match strict_remote_index() {
        Ok(v) => v,
        Err(e) => return ApiResponse::fail(e),
    };
    match persist_remote_in(&data_dir(), &mut list, &key, &name, &bytes) {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (std::path::PathBuf, Vec<u8>) {
        use lopdf::{dictionary, Document, Object};
        let dir = std::env::temp_dir().join(format!(
            "pdf-import-test-{}-{:?}",
            new_id(),
            std::thread::current().id()
        ));
        std::fs::create_dir(&dir).unwrap();
        let mut doc = Document::with_version("1.7");
        let pages = doc.new_object_id();
        let page=doc.add_object(dictionary!{"Type"=>"Page","Parent"=>pages,"MediaBox"=>vec![0.into(),0.into(),600.into(),800.into()]});
        doc.objects.insert(
            pages,
            Object::Dictionary(
                dictionary! {"Type"=>"Pages","Kids"=>vec![Object::Reference(page)],"Count"=>1},
            ),
        );
        let cat = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
        doc.trailer.set("Root", cat);
        let mut bytes = vec![];
        doc.save_to(&mut bytes).unwrap();
        (dir, bytes)
    }
    #[test]
    fn imports_word_without_pdf_restriction() {
        let (dir, _) = fixture();
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        use std::io::Write;
        zip.start_file(
            "word/document.xml",
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored),
        )
        .unwrap();
        zip.write_all(b"<document>test</document>").unwrap();
        let bytes = zip.finish().unwrap().into_inner();
        let mut list = vec![];
        let out = persist_remote_in(
            &dir,
            &mut list,
            &source_key("https://example.com/contract.docx"),
            "contract.docx",
            &bytes,
        )
        .unwrap();
        assert_eq!(out["current"], 1);
        assert_eq!(list[0].kind, "docx");
        assert_eq!(list[0].pdf_name, "contract.docx");
        assert_eq!(
            std::fs::read(dir.join(&list[0].versions[0].file)).unwrap(),
            bytes
        );
    }
    #[test]
    fn ignores_all_external_id_values() {
        for extra in [
            json!({}),
            json!({"id":"../../other","ID":"old"}),
            json!({"id":123,"ID":null}),
            json!({"id":{"x":1}}),
        ] {
            let mut v = extra;
            v["url"] = json!("https://example.com/a.pdf");
            let p: RemoteInput = serde_json::from_value(v).unwrap();
            assert_eq!(p.url, "https://example.com/a.pdf");
        }
    }
    #[test]
    fn source_keys_preserve_signed_urls_and_isolate_sources() {
        let a = "https://example.com/a.pdf?token=a%2Fb%25";
        let key = source_key(a);
        assert_eq!(key.len(), 64);
        assert_eq!(key, source_key(a));
        assert_ne!(key, source_key("https://example.com/a.pdf?token=a/b%"));
        assert_ne!(key, source_key("https://example.com/b.pdf?token=a%2Fb%25"));
    }
    #[test]
    fn import_reload_keeps_latest_version_without_overwriting() {
        let (dir, raw) = fixture();
        let mut list = vec![];
        let key = source_key("https://example.com/a.pdf");
        let first = persist_remote_in(&dir, &mut list, &key, "a.pdf", &raw).unwrap();
        assert_ne!(first["id"], "123456");
        assert_eq!(list[0].current, 1);
        list[0].current = 3;
        list[0].versions.push(PdfVersion {
            v: 3,
            file: "saved.pdf".into(),
            ..Default::default()
        });
        std::fs::write(dir.join("index.json"), serde_json::to_vec(&list).unwrap()).unwrap();
        let mut reloaded: Vec<PdfDoc> =
            serde_json::from_slice(&std::fs::read(dir.join("index.json")).unwrap()).unwrap();
        let before = std::fs::read(dir.join("index.json")).unwrap();
        let again =
            persist_remote_in(&dir, &mut reloaded, &key, "changed.pdf", b"not a pdf").unwrap();
        assert_eq!(again["id"], first["id"]);
        assert_eq!(again["current"], 3);
        assert_eq!(again["existing"], true);
        assert_eq!(std::fs::read(dir.join("index.json")).unwrap(), before);
        assert_eq!(
            std::fs::read(dir.join(format!("{}.pdf", first["id"].as_str().unwrap()))).unwrap(),
            raw
        );
    }
    #[test]
    fn different_sources_and_legacy_documents_are_independent() {
        let (dir, raw) = fixture();
        let mut list = vec![PdfDoc {
            id: "123456".into(),
            current: 4,
            ..Default::default()
        }];
        let first = persist_remote_in(
            &dir,
            &mut list,
            &source_key("https://example.com/a.pdf"),
            "a.pdf",
            &raw,
        )
        .unwrap();
        let second = persist_remote_in(
            &dir,
            &mut list,
            &source_key("https://example.com/b.pdf"),
            "b.pdf",
            &raw,
        )
        .unwrap();
        assert_ne!(first["id"], second["id"]);
        assert_eq!(list.len(), 3);
        assert_eq!(list[2].current, 4);
    }
    #[test]
    fn interrupted_files_and_id_collisions_are_never_overwritten() {
        let (dir, raw) = fixture();
        let key = source_key("https://example.com/a.pdf");
        let id = format!("url-{}", &key[..60]);
        let mut list = vec![PdfDoc {
            id: id.clone(),
            ..Default::default()
        }];
        assert!(persist_remote_in(&dir, &mut list, &key, "a.pdf", &raw).is_err());
        list.clear();
        let path = dir.join(format!("{id}.pdf"));
        std::fs::write(&path, b"partial").unwrap();
        assert!(persist_remote_in(&dir, &mut list, &key, "a.pdf", &raw).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"partial");
        assert!(!dir.join("index.json").exists());
    }
    #[test]
    fn ambiguous_sources_and_invalid_pdf_fail_closed() {
        let key = source_key("https://example.com/a.pdf");
        let list = vec![
            PdfDoc {
                id: "a".into(),
                source_key: key.clone(),
                ..Default::default()
            },
            PdfDoc {
                id: "b".into(),
                source_key: key.clone(),
                ..Default::default()
            },
        ];
        assert!(existing_source(&list, &key).is_err());
        let (dir, _) = fixture();
        let mut list = vec![];
        assert!(persist_remote_in(&dir, &mut list, &key, "a.pdf", b"%PDF-invalid").is_err());
        assert!(!dir.join("index.json").exists());
    }
    #[tokio::test]
    #[ignore = "requires public network; fetch only, never saves user documents"]
    async fn public_pdf_download_is_parseable_without_browser_cors() {
        let (name, bytes) =
            fetch_pdf("https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf")
                .await
                .unwrap();
        assert!(name.ends_with(".pdf"));
        assert!(!lopdf::Document::load_mem(&bytes)
            .unwrap()
            .get_pages()
            .is_empty());
    }
    #[test]
    fn identifies_login_redirects_without_fetching_them() {
        assert!(login_destination(
            &reqwest::Url::parse(
                "https://accounts.feishu.cn/accounts/page/login?redirect_uri=ignored"
            )
            .unwrap()
        ));
        assert!(!login_destination(
            &reqwest::Url::parse("https://example.com/login.pdf").unwrap()
        ));
        assert!(!login_destination(
            &reqwest::Url::parse("https://example.com/contract.pdf").unwrap()
        ));
    }
    #[test]
    fn rejects_nonpublic_destinations_without_network() {
        for address in [
            "file:///tmp/test.pdf",
            "http://127.0.0.1/x",
            "http://10.0.0.1/x",
            "http://[::1]/x",
            "http://localhost/x",
            "https://user:pwd@example.com/x",
            "http://example.com:8899/x",
            "http://169.254.169.254/x",
        ] {
            assert!(remote_address(address).is_err(), "{address}");
        }
        assert!(remote_address("https://example.com/sample.pdf?token=a%2Fb%25").is_ok());
        assert!(!public_ip(IpAddr::V4(std::net::Ipv4Addr::new(
            192, 168, 1, 1
        ))));
        assert!(!public_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(public_ip("8.8.8.8".parse().unwrap()));
    }
}
