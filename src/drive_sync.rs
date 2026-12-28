//! Local -> Drive sync. Account-scoped user token; association marks persisted locally; read-only cloud compare.
//! `/fs/*` endpoints list local directories for the picker (read-only, same-origin, no deletion, no secret).
//! 文件字节：后端目录扫描流程由服务端按 Entry.abs 直接从本机磁盘读块上传；浏览器句柄流程下仍由前端上传字节作为回退。
use crate::error::ApiResponse;
use axum::{
    body::Bytes,
    extract::{ConnectInfo, Query},
    http::HeaderMap,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    net::SocketAddr,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
const BASE: &str = "https://open.feishu.cn";
const MAX_CHUNK: usize = 8 * 1024 * 1024;
pub async fn capabilities() -> Json<ApiResponse<Value>> {
    ApiResponse::ok(
        json!({"protocol":2,"identity":"user","scoped_session":true,"build":"drive-user-v3","file_associations":true}),
    )
}

// ---- 本机目录浏览（只读）：目录数据由后端返回，前端弹窗只渲染界面 ----
const FS_MAX_ITEMS: usize = 500;
const FS_MAX_DEPTH: usize = 32;
const FS_MAX_ENTRIES: usize = 20_000;
const FS_MAX_FILE_BYTES: u64 = 48 * 1024 * 1024;

/// 去掉 Windows 扩展长度路径前缀（`\\?\` / `\\.\`），返回可展示、可回传的普通路径文本。
#[cfg(windows)]
fn strip_extended_prefix(s: &str) -> &str {
    s.strip_prefix(r"\\?\").or_else(|| s.strip_prefix(r"\\.\")).unwrap_or(s)
}

/// 轻量 kernel32 封装：枚举报已分配盘符的驱动器、识别类型并读取卷标。
/// 网络映射盘（含网盘客户端挂载的云盘）即使暂时未就绪也需要出现在选择器里。
#[cfg(windows)]
#[allow(dead_code)]
mod win {
    pub const DRIVE_REMOVABLE: u32 = 2;
    pub const DRIVE_FIXED: u32 = 3;
    pub const DRIVE_REMOTE: u32 = 4;
    pub const DRIVE_CDROM: u32 = 5;
    pub const DRIVE_RAMDISK: u32 = 6;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetLogicalDrives() -> u32;
        fn GetDriveTypeW(root: *const u16) -> u32;
        fn GetVolumeInformationW(
            root: *const u16,
            label: *mut u16,
            label_len: u32,
            serial: *mut u32,
            comp_len: *mut u32,
            flags: *mut u32,
            fs_name: *mut u16,
            fs_len: u32,
        ) -> i32;
    }

    fn wide(root: &str) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        std::ffi::OsStr::new(root)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    /// 位掩码：第 n 位为 1 表示存在盘符 `A:` + n。
    pub fn drive_mask() -> u32 {
        unsafe { GetLogicalDrives() }
    }

    pub fn drive_type(root: &str) -> u32 {
        let w = wide(root);
        unsafe { GetDriveTypeW(w.as_ptr()) }
    }

    /// 读取卷标（如网盘挂载名 “LUSTER 文档云”）；取不到时返回 None。
    pub fn volume_label(root: &str) -> Option<String> {
        let w = wide(root);
        let mut label = [0u16; 64];
        let ok = unsafe {
            GetVolumeInformationW(
                w.as_ptr(),
                label.as_mut_ptr(),
                label.len() as u32,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
            )
        };
        if ok == 0 {
            return None;
        }
        let end = label.iter().position(|&c| c == 0).unwrap_or(label.len());
        String::from_utf16(&label[..end])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }
}

fn fs_home() -> std::path::PathBuf {
    if let Ok(h) = std::env::var("HOME") {
        if !h.is_empty() {
            return std::path::PathBuf::from(h);
        }
    }
    if let Ok(u) = std::env::var("USERPROFILE") {
        if !u.is_empty() {
            return std::path::PathBuf::from(u);
        }
    }
    std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."))
}

fn fs_resolve(input: &str) -> Result<std::path::PathBuf, String> {
    if input.is_empty() {
        return Ok(fs_home());
    }
    if input.len() > 4096 || input.contains('\0') {
        return Err("目录路径不合法".into());
    }
    let p = if std::path::Path::new(input).is_absolute() {
        std::path::PathBuf::from(input)
    } else {
        fs_home().join(input)
    };
    let canonical = std::fs::canonicalize(&p).map_err(|_| "目录不存在或无法访问".to_string())?;
    if !canonical.is_dir() {
        return Err("所选路径不是目录".into());
    }
    #[cfg(windows)]
    let canonical = std::path::PathBuf::from(strip_extended_prefix(
        canonical.to_string_lossy().as_ref(),
    ));
    Ok(canonical)
}

fn fs_list_dir(dir: &std::path::Path) -> Result<Vec<Value>, String> {
    let mut items = Vec::new();
    let rd = std::fs::read_dir(dir).map_err(|_| "目录无法读取（权限不足或不存在）".to_string())?;
    for e in rd.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if name.is_empty() || name.starts_with('.') {
            continue;
        }
        items.push(json!({"name": name, "path": p.to_string_lossy().to_string()}));
        if items.len() >= FS_MAX_ITEMS {
            break;
        }
    }
    items.sort_by(|a, b| {
        let an = a["name"].as_str().unwrap_or("");
        let bn = b["name"].as_str().unwrap_or("");
        an.cmp(bn)
    });
    Ok(items)
}

#[derive(Deserialize, Default)]
pub struct FsQuery {
    #[serde(default)]
    path: String,
}

/// Windows 的选择器默认从“此电脑”开始，而不是用户主目录。
/// 空路径是前端树中的系统根节点标识；其子项为本机实际可访问的磁盘。
#[cfg(windows)]
fn fs_root_payload() -> Result<Value, String> {
    let mut items = Vec::new();
    let mask = win::drive_mask();
    for letter in b'A'..=b'Z' {
        let bit = 1u32 << (letter - b'A');
        if mask & bit == 0 {
            continue;
        }
        let drive = format!("{}:\\", letter as char);
        let dtype = win::drive_type(&drive);
        let accessible = std::path::PathBuf::from(&drive).is_dir();
        // 网络映射盘（含网盘客户端挂载的云盘）即使暂时未就绪也列出，展开时再按可读与否提示。
        if !accessible && dtype != win::DRIVE_REMOTE {
            continue;
        }
        let fallback = match dtype {
            win::DRIVE_REMOTE => format!("网络磁盘 ({}:)", letter as char),
            win::DRIVE_CDROM => format!("光盘 ({}:)", letter as char),
            _ => format!("本地磁盘 ({}:)", letter as char),
        };
        let name = win::volume_label(&drive).unwrap_or(fallback);
        items.push(json!({
            "name": name,
            "path": drive,
        }));
    }
    if items.is_empty() {
        return Err("未检测到可访问的本机磁盘".into());
    }
    Ok(json!({
        "path": "",
        "name": "此电脑",
        "parent": "",
        "items": items,
    }))
}

#[cfg(not(windows))]
fn fs_root_payload() -> Result<Value, String> {
    // macOS / Linux 从文件系统根目录开始，而不是用户主目录。
    let root = std::path::PathBuf::from("/");
    let items = fs_list_dir(&root)?;
    Ok(json!({
        "path": "/",
        "name": "根目录",
        "parent": "",
        "items": items,
    }))
}

fn fs_dir_name(dir: &std::path::Path) -> String {
    if let Some(name) = dir.file_name().and_then(|n| n.to_str()) {
        return name.to_string();
    }
    #[cfg(windows)]
    {
        let raw = dir
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_string();
        let raw = strip_extended_prefix(&raw);
        if !raw.is_empty() {
            return format!("本地磁盘 ({raw})");
        }
    }
    "根目录".into()
}

/// 磁盘根目录没有普通文件名，上传时使用不含冒号的云盘文件夹名称。
fn fs_upload_root_name(dir: &std::path::Path) -> String {
    if let Some(name) = dir.file_name().and_then(|n| n.to_str()) {
        return name.to_string();
    }
    #[cfg(windows)]
    {
        let raw = dir.to_string_lossy();
        let raw = strip_extended_prefix(raw.as_ref());
        let bytes = raw.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return format!("{} 盘", bytes[0] as char);
        }
    }
    "根目录".into()
}

pub async fn fs_home_dir(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用云盘同步");
    }
    match fs_root_payload() {
        Ok(root) => ApiResponse::ok(root),
        Err(e) => ApiResponse::fail(e),
    }
}

pub async fn fs_children(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Query(q): Query<FsQuery>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用云盘同步");
    }
    let result = async {
        if q.path.trim().is_empty() {
            return fs_root_payload();
        }
        let dir = fs_resolve(&q.path)?;
        let parent = dir
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let items = fs_list_dir(&dir)?;
        Ok::<_, String>(json!({
            "path": dir.to_string_lossy().to_string(),
            "name": fs_dir_name(&dir),
            "parent": parent,
            "items": items
        }))
    }
    .await;
    match result {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

/// 计算 dir 相对 base 的各段目录名；dir 不在 base 之下时返回 None（交由调用方回退）。
fn relative_chain(base: &std::path::Path, dir: &std::path::Path) -> Option<Vec<String>> {
    let rel = dir.strip_prefix(base).ok()?;
    let mut chain = Vec::new();
    for seg in rel.components() {
        if let std::path::Component::Normal(s) = seg {
            chain.push(s.to_string_lossy().to_string());
        }
    }
    Some(chain)
}

/// 清洗云盘文件夹名的非法字符（`\ / : * ? " < > |` 替换为下划线），并去掉首尾空格与点。
fn clean_folder_segment(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| {
            if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    s.trim().trim_matches('.').to_string()
}

fn fs_scan_dir(
    dir: &std::path::Path,
    root_name: &str,
    rel_prefix: &str,
    entries: &mut Vec<Entry>,
    depth: usize,
) -> Result<(), String> {
    if depth > FS_MAX_DEPTH {
        return Ok(());
    }
    let rd = std::fs::read_dir(dir).map_err(|_| format!("目录无法读取：{}", dir.display()))?;
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if name.is_empty() || name.starts_with('.') {
            continue;
        }
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let display = format!("{root_name}/{rel}");
        if p.is_dir() {
            entries.push(Entry {
                path: display,
                kind: "folder".into(),
                size: 0,
                modified: 0,
                abs: p.to_string_lossy().to_string(),
            });
            fs_scan_dir(&p, root_name, &rel, entries, depth + 1)?;
        } else {
            let meta = match p.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.len() > FS_MAX_FILE_BYTES {
                continue;
            }
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            entries.push(Entry {
                path: display,
                kind: "file".into(),
                size: meta.len(),
                modified,
                abs: p.to_string_lossy().to_string(),
            });
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct FsScan {
    #[serde(default)]
    paths: Vec<String>,
    /// 当前目录选择器定位到的基准目录（本机绝对路径）；云端以它为根保留其下选中链层级。
    #[serde(default)]
    base: String,
}

pub async fn fs_scan(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<FsScan>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用云盘同步");
    }
    if q.paths.is_empty() {
        return ApiResponse::fail("请先选择本地文件夹");
    }
    let mut entries: Vec<Entry> = Vec::new();
    let result = async {
        // 基准目录（选择器当前定位的那层）：把基准名与其下选中链各段用下划线拼成单个文件夹，
        // 文件统一放进该文件夹；不同本地路径对应不同下划线文件夹名，不再逐级建多级目录。
        let base_dir = if q.base.trim().is_empty() { None } else { fs_resolve(&q.base).ok() };
        for raw in &q.paths {
            let dir = fs_resolve(raw)?;
            let root_prefix = match base_dir.as_ref() {
                Some(b) => match relative_chain(b, &dir) {
                    Some(chain) => {
                        let mut parts: Vec<String> = Vec::new();
                        // 始终以弹窗树形根节点为起点：基准名（普通目录名、盘符根的「X 盘」或系统根「根目录」）一并保留，不跳过盘符段。
                        let bname = clean_folder_segment(&fs_upload_root_name(b));
                        if !bname.is_empty() { parts.push(bname); }
                        for seg in chain { parts.push(clean_folder_segment(&seg)); }
                        let parts: Vec<String> = parts.into_iter().filter(|p| !p.is_empty()).collect();
                        if parts.is_empty() { clean_folder_segment(&fs_upload_root_name(&dir)) } else { parts.join("_") }
                    }
                    // 选中目录不在基准之下（跨盘/跨目录）：回退为只保留选中目录名。
                    None => clean_folder_segment(&fs_upload_root_name(&dir)),
                },
                None => clean_folder_segment(&fs_upload_root_name(&dir)),
            };
            entries.push(Entry {
                path: root_prefix.clone(),
                kind: "folder".into(),
                size: 0,
                modified: 0,
                abs: dir.to_string_lossy().to_string(),
            });
            fs_scan_dir(&dir, &root_prefix, "", &mut entries, 0)?;
        }
        if entries.len() > FS_MAX_ENTRIES {
            return Err("目录条目过多，请缩小所选范围".into());
        }
        Ok::<_, String>(json!({ "entries": entries }))
    }
    .await;
    match result {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
fn operation_label(path: &str) -> &'static str {
    match path {
        "/open-apis/drive/v1/files" => "读取云盘目录",
        "/open-apis/drive/v1/files/create_folder" => "创建云盘文件夹",
        "/open-apis/drive/v1/files/upload_prepare" => "准备文件上传",
        "/open-apis/drive/v1/files/upload_part" => "上传文件分块",
        "/open-apis/drive/v1/files/upload_finish" => "完成文件上传",
        _ => "云盘操作",
    }
}
fn cloud_error(stage: &str, status: u16, v: &Value) -> String {
    let detail = format!(
        "{stage}失败（HTTP {status}，code {}）：{}",
        v["code"],
        v["msg"].as_str().unwrap_or("未知云盘错误")
    );
    if status == 403 || v["code"].as_i64() == Some(1061004) {
        format!("{detail}。当前使用所选凭证的已授权用户；请确认该用户对目标文件夹具有编辑权限，应用已开通并发布此操作的用户身份权限，用户授权包含该权限。不会切换应用身份或自动重试写入")
    } else {
        detail
    }
}
fn local(peer: SocketAddr, h: &HeaderMap) -> bool {
    if !peer.ip().is_loopback() {
        return false;
    }
    let Some(host) = h.get("host").and_then(|x| x.to_str().ok()) else {
        return false;
    };
    let Ok(url) = reqwest::Url::parse(&format!("http://{host}")) else {
        return false;
    };
    if !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
        return false;
    }
    h.get("origin")
        .is_none_or(|v| v == url.origin().ascii_serialization().as_str())
        && h.get("sec-fetch-site").is_none_or(|v| v == "same-origin")
}
fn token_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
fn path_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 4096
        && !s.contains(['\\', '\0', '\r', '\n'])
        && s.split('/')
            .all(|c| !c.is_empty() && c != "." && c != ".." && c.len() <= 250)
}
/// 从本机磁盘读取指定区间的文件块（服务端读盘链路）。offset 为字节偏移，len 为期望字节数。
fn read_file_block(abs: &str, offset: u64, len: u64) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek, SeekFrom};
    if abs.is_empty() {
        return Err("缺少本机文件路径".into());
    }
    let mut f = std::fs::File::open(abs).map_err(|_| format!("无法打开本地文件：{abs}"))?;
    f.seek(SeekFrom::Start(offset))
        .map_err(|_| format!("本地文件定位失败：{abs}"))?;
    let mut buf = vec![0u8; len as usize];
    let mut read = 0usize;
    while read < buf.len() {
        let n = f
            .read(&mut buf[read..])
            .map_err(|_| format!("读取本地文件内容失败：{abs}"))?;
        if n == 0 {
            return Err("本地文件内容不完整，已读到结尾".into());
        }
        read += n;
    }
    Ok(buf)
}
fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|_| "连接初始化失败".into())
}
async fn access(c: &reqwest::Client, id: &str, state: &str) -> Result<String, String> {
    let (_, _, app) = crate::credentials::saved_brief()
        .into_iter()
        .find(|x| x.0 == id)
        .ok_or("请选择已保存密钥的自建应用凭证")?;
    if state.is_empty() {
        return Err(
            "所选凭证尚未设置用户授权，请在凭证管理中完成用户授权后同步；不会使用应用身份".into(),
        );
    }
    crate::http::oauth::scoped_user_token(c, &app, state).await
}
/// 上游写操作类别：文件夹创建与文件上传各自独立 5 QPS 槽，读取核对不占写槽。
#[derive(Clone, Copy, PartialEq)]
enum WriteKind {
    Read,
    Folder,
    File,
}
fn write_slot(kind: WriteKind) -> &'static OnceLock<Mutex<Instant>> {
    static FOLDER: OnceLock<Mutex<Instant>> = OnceLock::new();
    static FILE: OnceLock<Mutex<Instant>> = OnceLock::new();
    match kind {
        WriteKind::Folder => &FOLDER,
        WriteKind::File => &FILE,
        WriteKind::Read => panic!("read 不占用写槽"),
    }
}
/// 每个写槽相邻两次请求至少间隔 200ms（5 QPS）。
const WRITE_INTERVAL: Duration = Duration::from_millis(200);
async fn response(req: reqwest::RequestBuilder, kind: WriteKind) -> Result<Value, String> {
    if kind != WriteKind::Read {
        let at = crate::ratelimit::reserve_slot(write_slot(kind), WRITE_INTERVAL);
        crate::ratelimit::wait_slot(at).await;
    }
    let stage = req
        .try_clone()
        .and_then(|r| r.build().ok())
        .map(|r| operation_label(r.url().path()))
        .unwrap_or("云盘操作");
    let r = req
        .send()
        .await
        .map_err(|_| format!("{stage}请求中断，结果未知，请核对云盘，不要盲目重复上传"))?;
    let status = r.status();
    let v: Value = r
        .json()
        .await
        .map_err(|_| "云盘返回无法解析，结果未知，请核对云端清单")?;
    if !status.is_success() || v["code"].as_i64() != Some(0) {
        return Err(cloud_error(stage, status.as_u16(), &v));
    }
    Ok(v["data"].clone())
}
async fn listing(c: &reqwest::Client, t: &str, folder: &str) -> Result<Vec<Value>, String> {
    listing_at(c, t, folder, BASE).await
}
async fn listing_at(
    c: &reqwest::Client,
    t: &str,
    folder: &str,
    base: &str,
) -> Result<Vec<Value>, String> {
    let mut rows = Vec::new();
    let mut page = String::new();
    let mut seen = HashSet::new();
    loop {
        let mut q = vec![
            ("folder_token", folder.to_string()),
            ("page_size", "200".into()),
        ];
        if !page.is_empty() {
            q.push(("page_token", page.clone()));
        }
        let data = response(
            c.get(format!("{base}/open-apis/drive/v1/files"))
                .bearer_auth(t)
                .query(&q),
            WriteKind::Read,
        )
        .await?;
        rows.extend(
            data["files"]
                .as_array()
                .ok_or("云盘清单缺少 files，未按空目录处理")?
                .iter()
                .cloned(),
        );
        if data["has_more"] != true {
            break;
        }
        page = data["next_page_token"].as_str().unwrap_or("").to_string();
        if page.is_empty() || !seen.insert(page.clone()) {
            return Err("云盘分页中断或重复，清单不完整，未继续同步".into());
        }
    }
    Ok(rows)
}
#[derive(Deserialize)]
pub struct Browse {
    credential: String,
    #[serde(default)]
    state: String,
    folder: String,
}
pub async fn folders(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Browse>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用云盘同步");
    }
    let result=async {if !token_ok(&q.folder){return Err("请输入目标云盘文件夹链接或有效 token".into());}let c=http()?;let t=access(&c,&q.credential,&q.state).await?;let rows=listing(&c,&t,&q.folder).await?;
        Ok::<_,String>(json!({"items":rows.into_iter().filter(|v|v["type"]=="folder").map(|v|json!({"name":v["name"],"token":v["token"],"url":v["url"]})).collect::<Vec<_>>()}))}.await;
    match result {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Entry {
    path: String,
    kind: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    modified: u64,
    /// 本机磁盘绝对路径；后端扫描时填入，供服务端直接读文件块。浏览器句柄流程下为空，仍由前端上传字节。
    #[serde(default)]
    abs: String,
}
#[derive(Deserialize)]
pub struct Start {
    credential: String,
    #[serde(default)]
    state: String,
    folder: String,
    entries: Vec<Entry>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Mark {
    size: u64,
    modified: u64,
    token: String,
    remote_modified: String,
    #[serde(default)]
    credential: String,
    #[serde(default)]
    user: String,
    #[serde(default)]
    root: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    synced_at: i64,
    #[serde(default)]
    verified: bool,
}
fn mark_path() -> std::path::PathBuf {
    crate::ws_relay::event_dir().join("drive-sync.json")
}
fn load_marks_at(path: &std::path::Path) -> Result<HashMap<String, Mark>, String> {
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let v = crate::secure_store::read_json(path)
        .ok_or("本地云盘关联记录不可读或无法解密，未按空记录处理，请核对后再同步")?;
    serde_json::from_value(v).map_err(|_| "本地云盘关联记录格式错误，未重新上传".into())
}
fn load_marks() -> Result<HashMap<String, Mark>, String> {
    load_marks_at(&mark_path())
}
fn store_marks(path: &std::path::Path, marks: &HashMap<String, Mark>) -> Result<(), String> {
    let text = serde_json::to_string(marks).map_err(|_| "关联记录无法序列化")?;
    let body = crate::secure_store::seal_line(&text).ok_or("关联记录加密失败，未写入明文")?;
    write_marks_body(path, &body)
}
fn write_marks_body(path: &std::path::Path, body: &str) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or("关联目录无效")?;
    std::fs::create_dir_all(parent).map_err(|_| "无法创建本地关联目录")?;
    let temp = path.with_extension("tmp");
    let mut f = std::fs::File::create(&temp).map_err(|_| "关联记录暂存文件不可写")?;
    f.write_all(body.as_bytes())
        .and_then(|_| f.sync_all())
        .map_err(|_| "关联记录写入失败")?;
    drop(f);
    crate::credentials::restrict(&temp);
    std::fs::rename(&temp, path).map_err(|_| "关联记录无法原子保存".to_string())
}
fn mark_key(c: &str, user: &str, f: &str, p: &str) -> String {
    json!(["user-v2", c, user, f, p]).to_string()
}

// ---- 同步历史：每次任务一条汇总，本地加密留存最近 1000 次 ----
const HISTORY_LIMIT: usize = 1000;
fn history_path() -> std::path::PathBuf {
    crate::ws_relay::event_dir().join("drive-sync-history.json")
}
fn load_history() -> Vec<Value> {
    let v = crate::secure_store::read_json(&history_path()).unwrap_or(Value::Null);
    match v.as_array() {
        Some(arr) => arr.iter().cloned().collect(),
        None => Vec::new(),
    }
}
fn append_history(record: Value) {
    let mut history = load_history();
    history.insert(0, record);
    history.truncate(HISTORY_LIMIT);
    let _ = crate::secure_store::write_json(&history_path(), &json!(history));
}
fn history_list() -> Value {
    json!(load_history())
}
async fn association_user(c: &reqwest::Client, id: &str, state: &str) -> Result<String, String> {
    let (_, _, app) = crate::credentials::saved_brief()
        .into_iter()
        .find(|x| x.0 == id)
        .ok_or("所选凭证不存在")?;
    crate::http::oauth::scoped_user_identity(c, &app, state).await
}
struct Session {
    credential: String,
    state: String,
    user: String,
    root: String,
    entries: BTreeMap<String, Entry>,
    folders: Mutex<HashMap<String, String>>,
    remote: HashMap<String, Value>,
    plans: Mutex<HashMap<String, String>>,
    uploads: Mutex<HashMap<String, Upload>>,
    completed: Mutex<HashMap<String, Value>>,
    marks_lock: Mutex<()>,
    created: Instant,
    // 后台自驱进度：任务在后端进程内推进，关闭/刷新页面不暂停。
    status: Mutex<String>,
    total: Mutex<usize>,
    done: Mutex<usize>,
    skipped: Mutex<usize>,
    failed: Mutex<usize>,
    started_at: i64,
    finished_at: Mutex<i64>,
    error: Mutex<Option<String>>,
    current_path: Mutex<String>,
    per_path: Mutex<HashMap<String, String>>,
    local_name: String,
    cloud_name: String,
    stop: Mutex<bool>,
    history_written: Mutex<bool>,
    message: Mutex<String>,
}
#[derive(Clone)]
struct Upload {
    id: String,
    blocks: u64,
    block_size: u64,
    next: u64,
    received: u64,
    overwrite: bool,
    previous: String,
}
fn sessions() -> &'static Mutex<HashMap<String, Arc<Session>>> {
    static S: OnceLock<Mutex<HashMap<String, Arc<Session>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}
fn session(id: &str) -> Result<Arc<Session>, String> {
    sessions()
        .lock()
        .map_err(|_| "同步会话不可用")?
        .get(id)
        .cloned()
        .ok_or("同步会话过期，请重新预览".into())
}
static PLAN: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
fn validate_entries(entries: &[Entry]) -> Result<BTreeMap<String, Entry>, String> {
    if entries.is_empty() {
        return Err("请先选择本地文件或文件夹".into());
    }
    let mut out = BTreeMap::new();
    for e in entries {
        if !path_ok(&e.path) || !matches!(e.kind.as_str(), "file" | "folder") {
            return Err(format!("本地条目路径不合法：{}", e.path));
        }
        if out.insert(e.path.clone(), e.clone()).is_some() {
            return Err(format!("本地重复路径：{}", e.path));
        }
    }
    for e in entries {
        if let Some((parent, _)) = e.path.rsplit_once('/') {
            if out.get(parent).is_none_or(|v| v.kind != "folder") {
                return Err(format!("缺少父目录：{parent}"));
            }
        }
    }
    Ok(out)
}
fn action(e: &Entry, r: Option<&Value>, mark: Option<&Mark>) -> String {
    if mark.is_some_and(|m| !m.verified) {
        return "conflict".into();
    }
    let Some(r) = r else {
        return if e.kind == "folder" {
            "create_folder"
        } else {
            "upload"
        }
        .into();
    };
    if r["type"] != e.kind {
        return "conflict".into();
    }
    if e.kind == "folder" {
        return "reuse_folder".into();
    }
    // 云端已存在同名文件：一律跳过，不重复上传，也不覆盖已有文件。
    "skip".into()
}
/// 核对目标云盘目录、构建同步会话并落关联记录；预览与后台启动共用本逻辑。
async fn prepare_session(q: &Start) -> Result<(String, Value), String> {
    if !token_ok(&q.folder) {
        return Err("目标目录 token 无效".into());
    }
    let entries = validate_entries(&q.entries)?;
    let c = http()?;
    let t = access(&c, &q.credential, &q.state).await?;
    let user = association_user(&c, &q.credential, &q.state).await?;
    let local_name = entries
        .keys()
        .next()
        .and_then(|p| p.split('/').next().map(String::from))
        .unwrap_or_default();
    let mut s = Session {
        credential: q.credential.clone(),
        state: q.state.clone(),
        user,
        root: q.folder.clone(),
        entries,
        folders: Mutex::new(HashMap::from([(String::new(), q.folder.clone())])),
        remote: HashMap::new(),
        plans: Mutex::new(HashMap::new()),
        uploads: Mutex::new(HashMap::new()),
        completed: Mutex::new(HashMap::new()),
        marks_lock: Mutex::new(()),
        created: Instant::now(),
        status: Mutex::new("idle".into()),
        total: Mutex::new(0),
        done: Mutex::new(0),
        skipped: Mutex::new(0),
        failed: Mutex::new(0),
        started_at: chrono::Utc::now().timestamp(),
        finished_at: Mutex::new(0),
        error: Mutex::new(None),
        current_path: Mutex::new(String::new()),
        per_path: Mutex::new(HashMap::new()),
        local_name,
        cloud_name: q.folder.clone(),
        stop: Mutex::new(false),
        history_written: Mutex::new(false),
        message: Mutex::new(String::new()),
    };
    let mut marks = load_marks()?;
    let mut plan = Vec::new();
    let mut children = HashMap::<String, Vec<Value>>::new();
    for (path, e) in &s.entries {
        let (parent, name) = path.rsplit_once('/').unwrap_or(("", path.as_str()));
        let mut found = None;
        let mut duplicates = false;
        let parent_token = s.folders.lock().unwrap().get(parent).cloned();
        if let Some(token) = parent_token {
            if !children.contains_key(parent) {
                children.insert(parent.into(), listing(&c, &t, &token).await?);
            }
            let matched: Vec<_> = children[parent]
                .iter()
                .filter(|v| v["name"] == name)
                .cloned()
                .collect();
            duplicates = matched.len() > 1;
            found = matched.into_iter().next();
        }
        let key = mark_key(&s.credential, &s.user, &s.root, path);
        // Migrate only the exact currently selected old session, never another user.
        let old_key = json!(["user", s.credential, s.state, s.root, path]).to_string();
        if !marks.contains_key(&key) {
            if let Some(old) = marks.get(&old_key).cloned() {
                let mut migrated = old;
                migrated.verified = !migrated.remote_modified.is_empty();
                marks.insert(key.clone(), migrated);
            }
        }
        if !duplicates {
            if let (Some(m), Some(r)) = (marks.get_mut(&key), found.as_ref()) {
                if !m.verified && !m.token.is_empty() && r["token"] == m.token && r["type"] == "file" {
                    if let Some(time) = r["modified_time"].as_str().filter(|v| !v.is_empty()) {
                        m.remote_modified = time.into();
                        m.verified = true;
                    }
                }
            }
        }
        let a = if duplicates { "conflict".into() } else { action(e, found.as_ref(), None) };
        if e.kind == "folder" && a == "reuse_folder" {
            let token = found
                .as_ref()
                .and_then(|v| v["token"].as_str())
                .ok_or("云端目录没有 token")?;
            s.folders.lock().unwrap().insert(path.clone(), token.into());
        }
        if let Some(r) = found {
            s.remote.insert(path.clone(), r);
        }
        s.plans.lock().unwrap().insert(path.clone(), a.clone());
        plan.push(json!({"path": path, "kind": e.kind, "size": e.size, "abs": e.abs, "action": a}));
    }
    store_marks(&mark_path(), &marks)?; // Preflight storage and persist exact-session migration before cloud writes.
    let id = crate::credentials::random_bytes(24)
        .ok_or("无法创建安全同步会话")?
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    {
        let mut all = sessions().lock().map_err(|_| "同步会话不可用")?;
        all.retain(|_, v| v.created.elapsed() < Duration::from_secs(7200));
        all.insert(id.clone(), Arc::new(s));
    }
    let skipped = plan.iter().filter(|e| e["action"] == "skip").count();
    let plan_json = json!({"session":id,"items":plan,"skipped_files":skipped,"association":true,"comparison":"实时读取目标云盘目录，仅按文件名比对：同名跳过，其余新增上传；不沿用本地关联缓存，不删除云端文件"});
    Ok((id, plan_json))
}

pub async fn preview(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Start>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用云盘同步");
    }
    let Ok(_permit) = PLAN.try_acquire() else {
        return ApiResponse::fail("另一项同步预览正在运行，请稍候");
    };
    let Ok(_serial) = WRITES.try_acquire() else {
        return ApiResponse::fail("有云盘上传正在进行，请稍候再核对");
    };
    match prepare_session(&q).await {
        Ok((_, v)) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
#[derive(Deserialize)]
pub struct Op {
    session: String,
    path: String,
    operation: String,
    #[serde(default)]
    confirmed_overwrite: bool,
}
static WRITES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
async fn operate(q: Op) -> Result<Value, String> {
    let _permit = WRITES
        .acquire()
        .await
        .map_err(|_| "云盘上传并发许可已满，请稍候，不要重复提交")?;
    let s = session(&q.session)?;
    if s.created.elapsed() > Duration::from_secs(7200) {
        return Err("同步会话已过期".into());
    }
    if let Some(done) = s.completed.lock().unwrap().get(&q.path) {
        if done["association_saved"] == true && done["verified"] == true {
            return Ok(done.clone());
        }
        return Err("此文件已提交完成上传，结果或本地关联尚待核对；不会再次提交上传".into());
    }
    let e = s
        .entries
        .get(&q.path)
        .ok_or("路径不在用户选定清单内")?
        .clone();
    let plan = s
        .plans
        .lock()
        .unwrap()
        .get(&q.path)
        .cloned()
        .ok_or("缺少预览计划")?;
    if plan == "conflict" {
        return Err("云端同名冲突或类型不一致，未上传或覆盖".into());
    }
    if plan == "skip" {
        return Ok(json!({"action":"skipped"}));
    }
    let c = http()?;
    let t = access(&c, &s.credential, &s.state).await?;
    let (parent, name) = q.path.rsplit_once('/').unwrap_or(("", q.path.as_str()));
    let parent_token = s
        .folders
        .lock()
        .unwrap()
        .get(parent)
        .cloned()
        .ok_or("父目录尚未创建或存在冲突")?;
    match q.operation.as_str() {
        "folder" => {
            if e.kind != "folder" {
                return Err("不是目录".into());
            }
            if s.folders.lock().unwrap().contains_key(&q.path) {
                return Ok(json!({"action":"folder_reused"}));
            }
            let current = listing(&c, &t, &parent_token).await?;
            let matches: Vec<_> = current.iter().filter(|v| v["name"] == name).collect();
            let token = if matches.len() == 1 && matches[0]["type"] == "folder" {
                matches[0]["token"]
                    .as_str()
                    .ok_or("目录缺少 token")?
                    .to_string()
            } else if !matches.is_empty() {
                return Err("目录已发生同名冲突，未创建".into());
            } else {
                response(
                    c.post(format!("{BASE}/open-apis/drive/v1/files/create_folder"))
                        .bearer_auth(&t)
                        .json(&json!({"name":name,"folder_token":parent_token})),
                    WriteKind::Folder,
                )
                .await?["token"]
                    .as_str()
                    .ok_or("创建目录结果未知，请核对云端清单")?
                    .to_string()
            };
            s.folders.lock().unwrap().insert(q.path, token);
            Ok(json!({"action":"folder_ready"}))
        }
        "prepare" => {
            if e.kind != "file" || s.uploads.lock().unwrap().contains_key(&q.path) {
                return Err("不是文件或上传已准备，请不要重复提交".into());
            }
            let current = listing(&c, &t, &parent_token).await?;
            let matches: Vec<_> = current.iter().filter(|v| v["name"] == name).collect();
            let previous = s
                .remote
                .get(&q.path)
                .and_then(|v| v["token"].as_str())
                .unwrap_or("")
                .to_string();
            let overwrite = plan == "overwrite";
            if overwrite && name.to_lowercase().ends_with(".md") {
                return Err("原生 Markdown 文件不使用普通文件覆盖接口，未修改云端文件".into());
            }
            if overwrite {
                if !q.confirmed_overwrite {
                    return Err("存在同名文件，需确认覆盖后执行".into());
                }
                if matches.len() != 1
                    || matches[0]["type"] != "file"
                    || matches[0]["token"] != previous
                    || matches[0]["modified_time"] != s.remote[&q.path]["modified_time"]
                {
                    return Err("预览后云端文件已变化或冲突，请重新预览".into());
                }
            } else if !matches.is_empty() {
                return Err("预览后出现同名文件，请重新预览，未上传重复副本".into());
            }
            let mut body = json!({"file_name":name,"parent_type":"explorer","parent_node":parent_token,"size":e.size});
            if overwrite {
                body["file_token"] = json!(previous);
            }
            let d = response(
                c.post(format!("{BASE}/open-apis/drive/v1/files/upload_prepare"))
                    .bearer_auth(&t)
                    .json(&body),
                WriteKind::File,
            )
            .await?;
            let id = d["upload_id"]
                .as_str()
                .ok_or("上传预处理缺少 upload_id")?
                .to_string();
            let blocks = d["block_num"].as_u64().ok_or("上传预处理缺少块数")?;
            let block_size = d["block_size"]
                .as_u64()
                .filter(|n| *n > 0 && *n <= MAX_CHUNK as u64)
                .ok_or("上传分块大小不受支持")?;
            if !token_ok(&id) {
                return Err("上传预处理标识不合法".into());
            }
            if blocks != e.size.div_ceil(block_size) {
                return Err("云端分块数与文件大小不一致，未发送内容".into());
            }
            s.uploads.lock().unwrap().insert(
                q.path,
                Upload {
                    id,
                    blocks,
                    block_size,
                    next: 0,
                    received: 0,
                    overwrite,
                    previous,
                },
            );
            Ok(json!({"block_size":block_size,"block_num":blocks}))
        }
        "finish" => {
            let u = s
                .uploads
                .lock()
                .unwrap()
                .get(&q.path)
                .cloned()
                .ok_or("请先准备上传")?;
            if u.next != u.blocks || u.received != e.size {
                return Err("文件块不完整，未完成上传".into());
            }
            // Another session may have completed the same file since prepare.
            let key = mark_key(&s.credential, &s.user, &s.root, &q.path);
            let existing = {
                let _g = s.marks_lock.lock().unwrap();
                load_marks()?
            };
            if existing.get(&key).is_some_and(|m| !m.verified) {
                return Err("该文件有上次完成上传待核对的关联，不重复提交".into());
            }
            let fresh = listing(&c, &t, &parent_token).await?;
            let matching: Vec<_> = fresh.iter().filter(|v| v["name"] == name).collect();
            if matching.len() == 1 && action(&e, Some(matching[0]), None) == "skip" {
                let result = json!({"action":"skipped","association_saved":true,"verified":true});
                s.completed
                    .lock()
                    .unwrap()
                    .insert(q.path.clone(), result.clone());
                s.uploads.lock().unwrap().remove(&q.path);
                return Ok(result);
            }
            if u.overwrite {
                if matching.len() != 1
                    || matching[0]["token"] != u.previous
                    || matching[0]["modified_time"] != s.remote[&q.path]["modified_time"]
                {
                    return Err("上传过程中云端原文件已变化，未提交覆盖，请重新核对".into());
                }
            } else if !matching.is_empty() {
                return Err("上传过程中已出现同名文件，未再次完成上传，请重新核对".into());
            }
            // Durable intent guards ambiguous finish responses across restarts.
            let intent = Mark {
                size: e.size,
                modified: e.modified,
                token: String::new(),
                remote_modified: String::new(),
                credential: s.credential.clone(),
                user: s.user.clone(),
                root: s.root.clone(),
                path: q.path.clone(),
                synced_at: chrono::Utc::now().timestamp(),
                verified: false,
            };
            {
                let _g = s.marks_lock.lock().unwrap();
                let mut intent_marks = load_marks()?;
                intent_marks.insert(key.clone(), intent);
                store_marks(&mark_path(), &intent_marks)?;
            }
            let upload_id = u.id.clone();
            let blocks = u.blocks;
            let overwrite = u.overwrite;
            let previous = u.previous.clone();
            s.completed.lock().unwrap().insert(
                q.path.clone(),
                json!({"association_saved":false,"verified":false}),
            );
            let d = response(
                c.post(format!("{BASE}/open-apis/drive/v1/files/upload_finish"))
                    .bearer_auth(&t)
                    .json(&json!({"upload_id":upload_id,"block_num":blocks})),
                WriteKind::File,
            )
            .await?;
            let token = d["file_token"]
                .as_str()
                .ok_or("完成上传结果未知，请核对云端清单")?
                .to_string();
            if overwrite && (token != previous || d["version"].is_null()) {
                return Err(
                    "云端未确认原地更新版本，可能未支持覆盖协议，请核对云端，不会删除或自动重试"
                        .into(),
                );
            }
            let action = if overwrite { "overwritten" } else { "uploaded" };
            if !token_ok(&token) {
                return Err("完成上传返回文件标识无效，结果待核对".into());
            }
            let mut mark = Mark {
                size: e.size,
                modified: e.modified,
                token: token.clone(),
                remote_modified: String::new(),
                credential: s.credential.clone(),
                user: s.user.clone(),
                root: s.root.clone(),
                path: q.path.clone(),
                synced_at: chrono::Utc::now().timestamp(),
                verified: false,
            };
            // Save the confirmed token FIRST, even if cloud metadata verification fails.
            // Never silently discard associations after a successful remote write.
            {
                let _g = s.marks_lock.lock().unwrap();
                let mut marks = load_marks()?;
                marks.insert(key.clone(), mark.clone());
                store_marks(&mark_path(), &marks).map_err(|e| {
                    format!(
                        "文件已上传（{token}），但本地关联保存失败：{e}；请核对云盘，不能重复上传"
                    )
                })?;
            }
            let pending = json!({"action":action,"file_token":token,"association_saved":false,"verified":false});
            s.completed
                .lock()
                .unwrap()
                .insert(q.path.clone(), pending.clone());
            let remote=listing(&c,&t,&parent_token).await?.into_iter().find(|v|v["token"]==token).ok_or("文件已上传且关联已保存，但云盘清单尚未返回该文件，请核对后重试（不会重复上传）")?;
            mark.remote_modified = remote["modified_time"].as_str().unwrap_or("").to_string();
            if mark.remote_modified.is_empty() {
                return Err("文件已上传且关联已保存，但云端修改时间未返回，请核对后重试".into());
            }
            mark.verified = true;
            {
                let _g = s.marks_lock.lock().unwrap();
                let mut marks = load_marks()?;
                marks.insert(key, mark);
                store_marks(&mark_path(), &marks)
                    .map_err(|e| format!("文件已上传且初始关联已保存，但核验记录保存失败：{e}"))?;
            }
            let result = json!({"action":action,"file_token":token,"association_saved":true,"verified":true});
            s.completed
                .lock()
                .unwrap()
                .insert(q.path.clone(), result.clone());
            s.uploads.lock().unwrap().remove(&q.path);
            s.plans.lock().unwrap().insert(q.path, "skip".into());
            Ok(result)
        }
        _ => Err("未知同步操作".into()),
    }
}

/// 发送单个文件块：后端目录扫描流程按 Entry.abs 自读磁盘；浏览器句柄流程用回退字节。
/// HTTP 分块接口与后端后台推进任务共用本函数。
async fn send_block(
    s: &Arc<Session>,
    e: &Entry,
    c: &reqwest::Client,
    t: &str,
    path: &str,
    seq: u64,
    fallback: Option<Vec<u8>>,
) -> Result<Value, String> {
    let (id, next, received, block) = {
        let guard = s.uploads.lock().unwrap();
        let u = guard.get(path).ok_or("请先准备上传")?;
        let expected = (e.size - u.received).min(u.block_size);
        if seq != u.next || seq >= u.blocks {
            return Err("文件块序号不正确，未发送".into());
        }
        let block = if !e.abs.is_empty() {
            read_file_block(&e.abs, u.received, expected)?
        } else {
            let body = fallback.ok_or("浏览器句柄缺少文件块字节，后台无法续传")?;
            if body.len() as u64 != expected {
                return Err("文件块大小不一致，未发送".into());
            }
            body
        };
        if block.len() as u64 != expected {
            return Err("文件块大小不一致，未发送".into());
        }
        (u.id.clone(), u.next, u.received, block)
    };
    let boundary = format!("DriveSync{id}");
    let mut bytes = Vec::new();
    for (name, value) in [
        ("upload_id", id.clone()),
        ("seq", seq.to_string()),
        ("size", block.len().to_string()),
    ] {
        bytes.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n")
                .as_bytes(),
        );
    }
    bytes.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"block\"\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes());
    bytes.extend_from_slice(&block);
    bytes.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    response(
        c.post(format!("{BASE}/open-apis/drive/v1/files/upload_part"))
            .bearer_auth(&t)
            .header("Content-Type", format!("multipart/form-data; boundary={boundary}"))
            .body(bytes),
        WriteKind::File,
    )
    .await?;
    let received = received + block.len() as u64;
    if let Some(u) = s.uploads.lock().unwrap().get_mut(path) {
        u.next = next + 1;
        u.received = received;
    }
    Ok(json!({"received": received}))
}
pub async fn operation(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Op>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用云盘同步");
    }
    match operate(q).await {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
#[derive(Deserialize)]
pub struct Part {
    session: String,
    path: String,
    seq: u64,
}
pub async fn part(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Query(q): Query<Part>,
    body: Bytes,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用云盘同步");
    }
    let result=async{let _permit=WRITES.acquire().await.map_err(|_|"云盘上传并发许可已满，请稍候")?;let s=session(&q.session)?;
        if s.created.elapsed()>Duration::from_secs(7200){return Err("同步会话已过期".into());}
        let e=s.entries.get(&q.path).ok_or("文件不在选择范围内")?.clone();let c=http()?;let t=access(&c,&s.credential,&s.state).await?;
        send_block(&s,&e,&c,&t,&q.path,q.seq,Some(body.to_vec())).await}.await;
    match result {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

// ---- 后台自驱同步：任务在后端进程内推进，关闭/刷新页面不暂停 ----

fn now_ts() -> i64 {
    chrono::Utc::now().timestamp()
}

fn label_of(v: &Value) -> String {
    match v["action"].as_str() {
        Some("uploaded") => "已上传".into(),
        Some("overwritten") => "已更新".into(),
        Some("skipped") => "已跳过".into(),
        Some("folder_ready") => "目录已就绪".into(),
        Some("folder_reused") => "目录已复用".into(),
        Some(a) => a.to_string(),
        None => "已处理".into(),
    }
}

fn mark_skip(s: &Session, path: &str) {
    *s.skipped.lock().unwrap() += 1;
    *s.done.lock().unwrap() += 1;
    s.per_path
        .lock()
        .unwrap()
        .insert(path.to_string(), "已跳过".into());
}

fn mark_ok(s: &Session, path: &str, label: String) {
    *s.done.lock().unwrap() += 1;
    s.per_path
        .lock()
        .unwrap()
        .insert(path.to_string(), label);
}

fn mark_fail(s: &Session, path: &str, err: String) {
    *s.failed.lock().unwrap() += 1;
    s.per_path
        .lock()
        .unwrap()
        .insert(path.to_string(), format!("失败：{err}"));
    let mut guard = s.error.lock().unwrap();
    if guard.is_none() {
        *guard = Some(err);
    }
}

fn finalize(s: &Session, id: &str, status: &str, message: String) {
    let mut hw = s.history_written.lock().unwrap();
    if *hw {
        return;
    }
    *hw = true;
    // 回写会话状态与收尾消息，否则进度接口会一直停留在 running，前端卡在“同步中”。
    *s.status.lock().unwrap() = status.to_string();
    *s.message.lock().unwrap() = message.clone();
    *s.finished_at.lock().unwrap() = now_ts();
    let record = json!({
        "id": id,
        "started_at": s.started_at,
        "finished_at": *s.finished_at.lock().unwrap(),
        "status": status,
        "local_name": s.local_name,
        "cloud_name": s.cloud_name,
        "credential": s.credential,
        "user": s.user,
        "total": *s.total.lock().unwrap(),
        "done": *s.done.lock().unwrap(),
        "skipped": *s.skipped.lock().unwrap(),
        "failed": *s.failed.lock().unwrap(),
        "message": message,
    });
    append_history(record);
}

fn finish_with_error(s: &Session, id: &str, err: String) {
    *s.status.lock().unwrap() = "error".into();
    *s.error.lock().unwrap() = Some(err.clone());
    finalize(s, id, "error", format!("同步启动失败：{err}"));
}

/// 后台上传单个文件：prepare → 后端自读块 → finish；浏览器句柄（abs 为空）后台无法续传。
async fn sync_file(
    s: &Arc<Session>,
    c: &reqwest::Client,
    t: &str,
    id: &str,
    path: &str,
    e: &Entry,
    action: &str,
) {
    if action == "skip" {
        mark_skip(s, path);
        return;
    }
    if e.abs.is_empty() {
        mark_fail(s, path, "浏览器句柄文件，后台无法续传，请在页面内重新选择本机目录后同步".into());
        return;
    }
    *s.current_path.lock().unwrap() = path.to_string();
    let prep = match operate(Op {
        session: id.to_string(),
        path: path.to_string(),
        operation: "prepare".into(),
        confirmed_overwrite: true,
    })
    .await
    {
        Ok(v) => v,
        Err(e) => {
            mark_fail(s, path, e);
            return;
        }
    };
    let blocks = prep["block_num"].as_u64().unwrap_or(0);
    for seq in 0..blocks {
        if *s.stop.lock().unwrap() {
            mark_fail(s, path, "已停止，未完成上传".into());
            return;
        }
        if let Err(e) = send_block(s, e, c, t, path, seq, None).await {
            mark_fail(s, path, e);
            return;
        }
    }
    match operate(Op {
        session: id.to_string(),
        path: path.to_string(),
        operation: "finish".into(),
        confirmed_overwrite: true,
    })
    .await
    {
        Ok(v) => mark_ok(s, path, label_of(&v)),
        Err(e) => mark_fail(s, path, e),
    }
}

async fn run_backend_sync(id: String) {
    let s = match session(&id) {
        Ok(v) => v,
        Err(_) => return,
    };
    {
        *s.status.lock().unwrap() = "running".into();
    }
    let c = match http() {
        Ok(v) => v,
        Err(e) => {
            finish_with_error(&s, &id, e);
            return;
        }
    };
    let t = match access(&c, &s.credential, &s.state).await {
        Ok(v) => v,
        Err(e) => {
            finish_with_error(&s, &id, e);
            return;
        }
    };

    let plans: Vec<(String, Entry, String)> = {
        let p = s.plans.lock().unwrap();
        s.entries
            .iter()
            .filter_map(|(path, e)| p.get(path).cloned().map(|a| (path.clone(), e.clone(), a)))
            .collect()
    };
    *s.total.lock().unwrap() = plans.len();

    // 阶段一：目录按深度波次创建，保证父目录先于子项就绪。
    let mut folders: Vec<_> = plans
        .iter()
        .filter(|(_, e, _)| e.kind == "folder")
        .cloned()
        .collect();
    folders.sort_by_key(|(p, _, _)| p.split('/').count());
    for (path, _e, action) in folders {
        if *s.stop.lock().unwrap() {
            break;
        }
        *s.current_path.lock().unwrap() = path.clone();
        if action == "skip" {
            mark_skip(&s, &path);
            continue;
        }
        let op = Op {
            session: id.clone(),
            path: path.clone(),
            operation: "folder".into(),
            confirmed_overwrite: true,
        };
        match operate(op).await {
            Ok(v) => mark_ok(&s, &path, label_of(&v)),
            Err(e) => mark_fail(&s, &path, e),
        }
    }

    // 阶段二：文件最多 4 路并发；单文件内部 prepare → 分块 → finish 串行。
    let files: Vec<_> = plans
        .into_iter()
        .filter(|(_, e, _)| e.kind == "file")
        .collect();
    let sem = Arc::new(tokio::sync::Semaphore::new(4));
    let mut set = tokio::task::JoinSet::new();
    for (path, e, action) in files {
        if *s.stop.lock().unwrap() {
            break;
        }
        let permit = match sem.clone().acquire_owned().await {
            Ok(p) => p,
            Err(_) => break,
        };
        let s2 = s.clone();
        let c2 = c.clone();
        let t2 = t.clone();
        let id2 = id.clone();
        set.spawn(async move {
            let _permit = permit;
            sync_file(&s2, &c2, &t2, &id2, &path, &e, &action).await;
        });
    }
    while let Some(res) = set.join_next().await {
        let _ = res;
    }

    let stopped = *s.stop.lock().unwrap();
    let failed = *s.failed.lock().unwrap();
    let done = *s.done.lock().unwrap();
    let skipped = *s.skipped.lock().unwrap();
    let status = if stopped {
        "stopped"
    } else if failed > 0 {
        "error"
    } else {
        "done"
    };
    let message = match status {
        "done" => format!("同步完成：处理 {done} 项，跳过 {skipped} 个云端同名文件"),
        "stopped" => "已停止后续上传；已完成项及本地关联保留，未完成项请重新核对".into(),
        _ => format!("部分文件失败（{failed} 个），请核对云盘清单后重新同步"),
    };
    finalize(&s, &id, status, message);
}

/// 启动后台同步：核对目标目录后由后端进程内任务推进，页面关闭/刷新不暂停。
pub async fn start(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Start>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用云盘同步");
    }
    // 单一后台任务：已有同步在跑时不再重复启动，保证进度探活与历史记录一一对应。
    {
        let all = match sessions().lock() {
            Ok(v) => v,
            Err(_) => return ApiResponse::fail("同步会话不可用"),
        };
        let busy = all
            .values()
            .any(|v| v.status.lock().unwrap().as_str() == "running");
        if busy {
            return ApiResponse::fail("已有同步在后台进行，请等待完成或先停止后再开始");
        }
    }
    match prepare_session(&q).await {
        Ok((id, plan)) => {
            tokio::spawn(async move {
                run_backend_sync(id).await;
            });
            ApiResponse::ok(json!({"session": plan["session"], "started": true, "items": plan["items"], "skipped_files": plan["skipped_files"], "comparison": plan["comparison"]}))
        }
        Err(e) => ApiResponse::fail(e),
    }
}

#[derive(Deserialize)]
pub struct StatusQuery {
    #[serde(default)]
    session: String,
}

fn status_payload(s: &Session, id: &str) -> Value {
    let status = s.status.lock().unwrap().clone();
    let per_path = s.per_path.lock().unwrap().clone();
    json!({
        "session": id,
        "status": status,
        "running": status.as_str() == "running",
        "total": *s.total.lock().unwrap(),
        "done": *s.done.lock().unwrap(),
        "skipped": *s.skipped.lock().unwrap(),
        "failed": *s.failed.lock().unwrap(),
        "current_path": *s.current_path.lock().unwrap(),
        "error": s.error.lock().unwrap().clone(),
        "message": s.message.lock().unwrap().clone(),
        "started_at": s.started_at,
        "finished_at": *s.finished_at.lock().unwrap(),
        "local_name": s.local_name,
        "cloud_name": s.cloud_name,
        "per_path": per_path,
    })
}

/// 查询进度；不传 session 时返回当前仍在后台运行的任务（供重开页面恢复进度）。
pub async fn status(Query(q): Query<StatusQuery>) -> Json<ApiResponse<Value>> {
    if !q.session.is_empty() {
        match session(&q.session) {
            Ok(s) => ApiResponse::ok(status_payload(&s, &q.session)),
            Err(e) => ApiResponse::fail(e),
        }
    } else {
        let all = match sessions().lock() {
            Ok(v) => v,
            Err(_) => return ApiResponse::fail("同步会话不可用"),
        };
        let active = all
            .iter()
            .find(|(_, v)| v.status.lock().unwrap().as_str() == "running")
            .map(|(id, s)| (id.clone(), s.clone()));
        match active {
            Some((id, s)) => ApiResponse::ok(status_payload(&s, &id)),
            None => ApiResponse::ok(json!({"running": false, "items": history_list()})),
        }
    }
}

/// 最近 1000 次同步汇总记录。
pub async fn history() -> Json<ApiResponse<Value>> {
    ApiResponse::ok(history_list())
}

#[derive(Deserialize)]
pub struct Control {
    session: String,
}

/// 请求停止后续上传：在途文件跑完当前步骤后不再派发新任务，已完成内容保留。
pub async fn stop(Json(q): Json<Control>) -> Json<ApiResponse<Value>> {
    match session(&q.session) {
        Ok(s) => {
            *s.stop.lock().unwrap() = true;
            ApiResponse::ok(json!({"stopped": true}))
        }
        Err(e) => ApiResponse::fail(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_file_block_reads_exact_range_and_reports_truncation() {
        let dir = std::env::temp_dir();
        let path = dir.join(format!("ds-block-test-{}.bin", std::process::id()));
        std::fs::write(&path, b"0123456789").unwrap();
        let abs = path.to_string_lossy().to_string();
        let block = read_file_block(&abs, 4, 3).unwrap();
        assert_eq!(&block, b"456");
        assert!(read_file_block(&abs, 8, 5).is_err(), "越界读到结尾应报错");
        assert!(read_file_block("", 0, 1).is_err(), "空路径应报错");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn relative_chain_keeps_subdir_chain_and_falls_outside() {
        let base = std::path::Path::new("/base/电子专用发票");
        let child = std::path::Path::new("/base/电子专用发票/2026年电子发票/11月电子发票");
        assert_eq!(
            relative_chain(base, child),
            Some(vec!["2026年电子发票".into(), "11月电子发票".into()])
        );
        assert_eq!(relative_chain(base, base), Some(Vec::<String>::new()));
        assert_eq!(relative_chain(base, std::path::Path::new("/other/x")), None);
    }

    #[test]
    fn folder_chain_joined_by_underscore_and_cleaned() {
        let base = std::path::Path::new("/base/电子专用发票");
        let child = std::path::Path::new("/base/电子专用发票/2000元客视界/2026年电子发票/2月电子发票");
        let chain = relative_chain(base, child).unwrap();
        let mut parts = vec![clean_folder_segment(&fs_upload_root_name(base))];
        for seg in chain {
            parts.push(clean_folder_segment(&seg));
        }
        assert_eq!(
            parts.join("_"),
            "电子专用发票_2000元客视界_2026年电子发票_2月电子发票"
        );
        assert_eq!(clean_folder_segment("a/b:c*d?"), "a_b_c_d_");
    }

    #[test]
    fn root_base_keeps_virtual_root_name() {
        let base = std::path::Path::new("/");
        let child = std::path::Path::new("/ShareCache/02 财经管理部/2月电子发票");
        let chain = relative_chain(base, child).unwrap();
        let mut parts = vec![clean_folder_segment(&fs_upload_root_name(base))];
        for seg in chain { parts.push(clean_folder_segment(&seg)); }
        assert_eq!(parts.join("_"), "根目录_ShareCache_02 财经管理部_2月电子发票");
    }

    #[cfg(windows)]
    #[test]
    fn picker_root_lists_drives_instead_of_user_home() {
        let root = fs_root_payload().unwrap();
        assert_eq!(root["path"], "");
        assert_eq!(root["name"], "此电脑");
        let items = root["items"].as_array().unwrap();
        assert!(!items.is_empty());
        assert!(items.iter().all(|item| {
            let path = item["path"].as_str().unwrap_or("");
            path.len() == 3 && path.ends_with(":\\")
        }));
        assert!(fs_dir_name(std::path::Path::new("C:\\")).contains("C:"));
        assert_eq!(
            fs_dir_name(std::path::Path::new(r"\\?\C:\")),
            "本地磁盘 (C:)"
        );
        assert_eq!(fs_upload_root_name(std::path::Path::new("C:\\")), "C 盘");
        assert_eq!(
            fs_upload_root_name(std::path::Path::new(r"\\?\D:\")),
            "D 盘"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn picker_root_lists_filesystem_root_not_home() {
        let root = fs_root_payload().unwrap();
        assert_eq!(root["path"], "/");
        assert_eq!(root["name"], "根目录");
        let items = root["items"].as_array().unwrap();
        assert!(!items.is_empty());
        assert!(
            items.iter().any(|i| i["name"].as_str() == Some("Users")),
            "文件系统根下应能看到顶层 Users 目录"
        );
        assert_eq!(fs_dir_name(std::path::Path::new("/")), "根目录");
        assert_eq!(fs_upload_root_name(std::path::Path::new("/")), "根目录");
    }

    #[test]
    fn forbidden_reports_exact_stage() {
        let e = cloud_error(
            operation_label("/open-apis/drive/v1/files/create_folder"),
            403,
            &json!({"code":1061004,"msg":"forbidden"}),
        );
        assert!(e.contains("创建云盘文件夹"));
        assert!(e.contains("已授权用户"));
        assert!(e.contains("编辑权限"));
    }
    #[test]
    fn selected_paths_stay_inside_manifest() {
        for p in ["/etc/passwd", "a/../b", "a//b", "a\\b", ".", "a/./b"] {
            assert!(!path_ok(p));
        }
        assert!(path_ok("资料/空目录"));
    }
    #[test]
    fn parent_manifest_required() {
        let e = Entry {
            path: "资料/a.pdf".into(),
            kind: "file".into(),
            size: 1,
            modified: 1,
            abs: String::new(),
        };
        assert!(validate_entries(&[e.clone()]).is_err());
        assert!(validate_entries(&[
            Entry {
                path: "资料".into(),
                kind: "folder".into(),
                size: 0,
                modified: 0,
                abs: String::new(),
            },
            e
        ])
        .is_ok());
    }
    #[test]
    fn incremental_and_conflicts() {
        let e = Entry {
            path: "a.pdf".into(),
            kind: "file".into(),
            size: 12,
            modified: 7,
            abs: String::new(),
        };
        let r = json!({"type":"file","token":"x","modified_time":"9"});
        let m = Mark {
            size: 12,
            modified: 7,
            token: "x".into(),
            remote_modified: "9".into(),
            credential: String::new(),
            user: String::new(),
            root: String::new(),
            path: String::new(),
            synced_at: 0,
            verified: true,
        };
        assert_eq!(action(&e, None, None), "upload");
        assert_eq!(action(&e, Some(&r), Some(&m)), "skip");
        assert_eq!(action(&e, Some(&r), None), "skip");
        assert_eq!(
            action(&e, Some(&json!({"type":"folder"})), None),
            "conflict"
        );
    }
    #[test]
    fn association_scope_is_stable_and_isolated() {
        assert_eq!(
            mark_key("app", "same-user", "root", "目录/a.pdf"),
            mark_key("app", "same-user", "root", "目录/a.pdf")
        );
        let key = mark_key("app", "u1", "root", "目录/a.pdf");
        for other in [
            mark_key("app", "u2", "root", "目录/a.pdf"),
            mark_key("app2", "u1", "root", "目录/a.pdf"),
            mark_key("app", "u1", "root2", "目录/a.pdf"),
            mark_key("app", "u1", "root", "目录2/a.pdf"),
        ] {
            assert_ne!(key, other);
        }
    }
    #[test]
    fn switching_root_rebuilds_index_and_does_not_reuse_old_target() {
        let e = Entry {
            path: "a.pdf".into(),
            kind: "file".into(),
            size: 12,
            modified: 7,
            abs: String::new(),
        };
        let old_key = mark_key("app", "u1", "root-old", "a.pdf");
        let mut marks = HashMap::new();
        marks.insert(
            old_key,
            Mark {
                size: 12,
                modified: 7,
                token: "cloud-old".into(),
                remote_modified: "9".into(),
                credential: "app".into(),
                user: "u1".into(),
                root: "root-old".into(),
                path: "a.pdf".into(),
                synced_at: 1,
                verified: true,
            },
        );
        // 切换到新目标目录：键不同，旧目录的已验证关联查不到，不能据此判“未变化跳过”。
        let new_key = mark_key("app", "u1", "root-new", "a.pdf");
        let reused = marks.get(&new_key);
        assert!(reused.is_none());
        // 新目录为空：整份清单都应作为新增上传。
        assert_eq!(action(&e, None, reused), "upload");
        // 新目录存在同名文件：按云端名称跳过；判定不沿用旧目录的已验证关联。
        let same_name = json!({"type":"file","token":"cloud-old","modified_time":"9"});
        assert_eq!(action(&e, Some(&same_name), reused), "skip");
    }
    #[test]
    fn same_name_files_are_skipped_without_overwrite() {
        let e = Entry {
            path: "a.pdf".into(),
            kind: "file".into(),
            size: 12,
            modified: 7,
            abs: String::new(),
        };
        let r = json!({"type":"file","token":"cloud1","modified_time":"9"});
        let m: Mark = serde_json::from_value(
            json!({"size":12,"modified":7,"token":"cloud1","remote_modified":"9","verified":true}),
        )
        .unwrap();
        // 云端同名文件一律跳过，不覆盖；有无本地关联、大小/时间是否一致都不影响。
        assert_eq!(action(&e, Some(&r), Some(&m)), "skip");
        assert_eq!(action(&e, Some(&r), None), "skip");
        let mut m2 = m.clone();
        m2.size = 99;
        assert_eq!(action(&e, Some(&r), Some(&m2)), "skip");
        // 云端无同名：新增上传。
        assert_eq!(action(&e, None, Some(&m)), "upload");
        // 上次上传待核对（关联未核实）：冲突拦截，不自动提交。
        let mut bad = m.clone();
        bad.verified = false;
        assert_eq!(action(&e, Some(&r), Some(&bad)), "conflict");
        assert_eq!(action(&e, None, Some(&bad)), "conflict");
        // 同名但类型不一致：冲突。
        assert_eq!(action(&e, Some(&json!({"type":"folder"})), None), "conflict");
    }
    #[test]
    fn association_persists_and_storage_errors_are_visible() {
        let dir = std::env::temp_dir().join(format!(
            "drive-association-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("marks.json");
        let mark:Mark=serde_json::from_value(json!({"size":12,"modified":7,"token":"cloud1","remote_modified":"9","verified":true,"synced_at":123,"path":"目录/a.pdf"})).unwrap();
        let key = mark_key("app", "user", "root", "目录/a.pdf");
        let mut marks = HashMap::from([(key.clone(), mark)]);
        write_marks_body(&path, &serde_json::to_string(&marks).unwrap()).unwrap();
        assert_eq!(load_marks_at(&path).unwrap()[&key].token, "cloud1");
        marks.get_mut(&key).unwrap().token = "cloud2".into();
        write_marks_body(&path, &serde_json::to_string(&marks).unwrap()).unwrap();
        assert_eq!(load_marks_at(&path).unwrap()[&key].token, "cloud2");
        let blocker = dir.join("not-folder");
        std::fs::write(&blocker, "x").unwrap();
        assert!(write_marks_body(&blocker.join("marks"), "{}").is_err());
        std::fs::write(&path, "broken").unwrap();
        assert!(load_marks_at(&path).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn ambiguous_completion_cannot_be_resent() {
        let code = include_str!("drive_sync.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap();
        let guard = code
            .find("s.completed.lock().unwrap().get(&q.path)")
            .unwrap();
        let network = code
            .find("let c=http()?;let t=access(&c,&s.credential")
            .unwrap();
        assert!(guard < network);
        assert!(code.contains("intent_marks.insert(key.clone(),intent);store_marks"));
        assert!(!code.contains("let _=crate::secure_store::write_json"));
    }
    #[tokio::test]
    async fn listing_paginates_and_rejects_missing_cursor() {
        for invalid in [false, true] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                use std::io::{BufRead, Write};
                for index in 0..if invalid { 1 } else { 2 } {
                    let (mut stream, _) = listener.accept().unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                    let mut first = String::new();
                    reader.read_line(&mut first).unwrap();
                    assert!(first.contains("folder_token=fixture"));
                    if index == 1 {
                        assert!(first.contains("page_token=next"));
                    }
                    loop {
                        let mut line = String::new();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" {
                            break;
                        }
                    }
                    let body=if index==0{json!({"code":0,"data":{"files":[{"type":"folder","token":"a","name":"目录"}],"has_more":true,"next_page_token":if invalid{""}else{"next"}}})}else{json!({"code":0,"data":{"files":[{"type":"file","token":"b","name":"b.txt"}],"has_more":false}})}.to_string();
                    write!(stream,"HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
                }
            });
            let result = listing_at(
                &reqwest::Client::builder()
                    .no_proxy()
                    .timeout(Duration::from_secs(5))
                    .build()
                    .unwrap(),
                "fixture",
                "fixture",
                &format!("http://{addr}"),
            )
            .await;
            if invalid {
                assert!(result.is_err());
            } else {
                assert_eq!(result.unwrap().len(), 2);
            }
            server.join().unwrap();
        }
    }
    #[test]
    fn foreign_pages_cannot_upload() {
        let mut h = HeaderMap::new();
        h.insert("host", "127.0.0.1:8899".parse().unwrap());
        h.insert("origin", "http://evil.invalid".parse().unwrap());
        assert!(!local("127.0.0.1:2".parse().unwrap(), &h));
        h.insert("origin", "http://127.0.0.1:8899".parse().unwrap());
        assert!(local("127.0.0.1:2".parse().unwrap(), &h));
        assert!(!local("10.0.0.2:2".parse().unwrap(), &h));
    }
}
