//! PDF批注、不可变版本与带批注导出。
//! 普通编辑只在前端内存；显式revision保存原PDF副本和独立sidecar，
//! 原版本不覆盖。export快照只读生成带标准注解的PDF。Word维持原流程。

use async_trait::async_trait;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;

use super::{ModuleContext, ModuleError, ModuleMeta, WorkModule};
use crate::error::ApiResponse;
use crate::state::AppState;

#[path = "pdf_remote.rs"]
mod remote;
pub use remote::import_url;

/// 单个 PDF 上限：200MB。够放标书、图纸，也避免误传把磁盘写满。
const MAX_BYTES: usize = 200 * 1024 * 1024;
/// 批注 JSON 上限：20MB。正常一份文档几百条批注也就几十 KB。
const MAX_ANNOT_BYTES: usize = 20 * 1024 * 1024;

pub fn data_dir() -> PathBuf {
    let p = crate::ws_relay::data_root()
        .join(".platform_data")
        .join("pdf");
    let _ = std::fs::create_dir_all(&p);
    p
}

fn index_path() -> PathBuf {
    data_dir().join("index.json")
}

/// 版本号 → 文件路径。v1 沿用老命名，保证已有数据不用迁移。
fn version_path(id: &str, v: u32) -> PathBuf {
    if v <= 1 {
        data_dir().join(format!("{id}.pdf"))
    } else {
        data_dir().join(format!("{id}.v{v}.pdf"))
    }
}

/// 待定版本（上传了但还没确认保存成版本）。
fn pending_path(id: &str) -> PathBuf {
    data_dir().join(format!("{id}.pending.pdf"))
}

fn file_path(id: &str) -> PathBuf {
    version_path(id, 1)
}

/// 批注 sidecar：每个版本一份，v1 沿用老命名。
fn annot_path(id: &str) -> PathBuf {
    data_dir().join(format!("{id}.annots.json"))
}

/// Word 预览里做的删除（本地修订）存在这里：{ rid: [[start, end], ...] }
fn docx_edit_path(id: &str) -> PathBuf {
    data_dir().join(format!("{id}.docx.edit.json"))
}

fn annot_path_v(id: &str, v: u32) -> PathBuf {
    if v <= 1 {
        annot_path(id)
    } else {
        data_dir().join(format!("{id}.v{v}.annots.json"))
    }
}

/// 文档的一个版本。
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PdfVersion {
    #[serde(default)]
    pub v: u32,
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub at: String,
    /// 版本创建时间（与 at 同步保存，便于统一读取；老数据在 load_index 回填）
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub label: String,
    /// 本地模块创建版本时记录的人员、角色与来源
    #[serde(default)]
    pub operator: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub source: String,
}

/// 一份文档：一个 id 下挂多个版本，`current` 是当前生效的版本。
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PdfDoc {
    pub id: String,
    /// SHA-256 of the exact decoded remote URL; no signed URL is persisted here.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_key: String,
    /// 项目名
    pub name: String,
    /// 当前 PDF 的文件名（空 = 项目还没上传文件）
    #[serde(default)]
    pub pdf_name: String,
    /// 文件类型：pdf / docx（老数据为空，按 pdf 处理）
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub size: u64,
    /// 最近一次打开/批注时间（RFC3339）
    pub updated: String,
    #[serde(default)]
    pub annots: u64,
    #[serde(default)]
    pub versions: Vec<PdfVersion>,
    #[serde(default)]
    pub current: u32,
    /// 已上传、待确认的新版本
    #[serde(default)]
    pub pending: Option<PdfVersion>,
}

fn new_id() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let rand = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!("{ms:x}{:04x}", rand % 0xffff)
}

fn now_iso() -> String {
    chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}
fn meta_text(raw: Option<&String>, max_chars: usize) -> String {
    raw.map(|s| {
        s.trim()
            .chars()
            .filter(|c| !c.is_control() && *c != '\u{7f}')
            .take(max_chars)
            .collect::<String>()
    })
    .unwrap_or_default()
}
fn meta_from_query(q: &HashMap<String, String>, default_role: &str) -> (String, String) {
    let operator = meta_text(q.get("operator").or_else(|| q.get("author")), 80);
    let role = meta_text(q.get("role"), 40);
    (
        operator,
        if role.is_empty() {
            default_role.to_string()
        } else {
            role
        },
    )
}

/// 文件名只保留最后一段，去掉路径分隔符与控制字符。
fn clean_name(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("未命名.pdf")
        .trim()
        .to_string();
    let base: String = base
        .chars()
        .filter(|c| !c.is_control() && *c != '\u{7f}')
        .collect();
    let base = base.trim_start_matches('.').to_string();
    if base.is_empty() {
        "未命名.pdf".to_string()
    } else if base.chars().count() > 120 {
        base.chars().take(120).collect()
    } else {
        base
    }
}

fn load_index() -> Vec<PdfDoc> {
    let mut list: Vec<PdfDoc> = std::fs::read_to_string(index_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<PdfDoc>>(&s).ok())
        .unwrap_or_default();
    // 老数据只有一个文件，就地升级成 v1（不搬文件，只补结构）。
    // 注意：新建的空项目 size 为 0、versions 为空，不能被这条补出假版本。
    for d in &mut list {
        // 有待确认文件的（刚上传、还没点保存）不是老数据，别补出假 v1
        if d.versions.is_empty() && d.size > 0 && d.pending.is_none() {
            d.versions.push(PdfVersion {
                v: 1,
                file: format!("{}.pdf", d.id),
                size: d.size,
                at: d.updated.clone(),
                created_at: d.updated.clone(),
                label: String::new(),
                operator: String::new(),
                role: "历史版本".into(),
                source: "local".into(),
            });
        }
        for v in &mut d.versions {
            if v.created_at.is_empty() {
                v.created_at = v.at.clone();
            }
            if v.source.is_empty() {
                v.source = "local".to_string();
            }
            if v.role.is_empty() {
                v.role = if v.v <= 1 || v.label.contains("初始") {
                    "申请人".to_string()
                } else if v.label.contains("AI") {
                    "AI 自动生成".to_string()
                } else {
                    "审核人".to_string()
                };
            }
        }
        if let Some(p) = &mut d.pending {
            if p.created_at.is_empty() {
                p.created_at = p.at.clone();
            }
            if p.source.is_empty() {
                p.source = "local".to_string();
            }
            if p.role.is_empty() {
                p.role = if p.v <= 1 {
                    "申请人".to_string()
                } else {
                    "审核人".to_string()
                };
            }
        }
        if !d.versions.is_empty() && d.current == 0 {
            d.current = d.versions.iter().map(|v| v.v).max().unwrap_or(1);
        }
        // 老数据只有 PDF 名、没有项目名：把文件名同时当成项目名，去掉 .pdf 后缀
        if d.pdf_name.is_empty() && !d.versions.is_empty() {
            d.pdf_name = d.name.clone();
            if let Some(base) = d
                .name
                .strip_suffix(".pdf")
                .or_else(|| d.name.strip_suffix(".PDF"))
            {
                d.name = base.to_string();
            }
        }
    }
    list
}

fn save_index(list: &[PdfDoc]) -> Result<(), String> {
    use std::io::Write;
    let s = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    let tmp = index_path().with_extension("json-writing");
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| format!("写索引失败：{e}"))?;
    f.write_all(s.as_bytes())
        .map_err(|e| format!("写索引失败：{e}"))?;
    f.sync_all().map_err(|e| format!("索引持久化失败：{e}"))?;
    drop(f);
    std::fs::rename(&tmp, index_path()).map_err(|e| format!("索引提交未确认：{e}"))
}

/// 去掉 .pdf / .docx 后缀，拿来当默认项目名。
fn strip_ext(name: &str) -> String {
    for ext in [".pdf", ".PDF", ".docx", ".DOCX"] {
        if let Some(base) = name.strip_suffix(ext) {
            if !base.trim().is_empty() {
                return base.trim().to_string();
            }
        }
    }
    name.to_string()
}

/// 只认 PDF 和 Word（.docx 是 ZIP 包，里面一定有 word/document.xml）。
fn detect_kind(body: &[u8]) -> Option<&'static str> {
    if body.len() >= 5 && &body[..4] == b"%PDF" {
        return Some("pdf");
    }
    if body.len() >= 4 && &body[..4] == b"PK\x03\x04" {
        let needle = b"word/document.xml";
        if body.windows(needle.len()).any(|w| w == needle) {
            return Some("docx");
        }
    }
    None
}

fn checked_document_kind(raw: &[u8]) -> Result<&'static str, String> {
    let kind = detect_kind(raw).ok_or("文件不是PDF或Word（.docx）")?;
    if kind == "pdf" {
        lopdf::Document::load_mem(raw).map_err(|_| "PDF文件无法解析")?;
    } else {
        let mut archive =
            zip::ZipArchive::new(std::io::Cursor::new(raw)).map_err(|_| "Word压缩文件损坏")?;
        let entry = archive
            .by_name("word/document.xml")
            .map_err(|_| "Word缺少正文")?;
        if entry.size() == 0 || entry.size() > 96 * 1024 * 1024 {
            return Err("Word正文为空或超过安全范围".into());
        }
    }
    Ok(kind)
}
fn kind_of(d: &PdfDoc) -> &str {
    if d.kind.is_empty() {
        "pdf"
    } else {
        &d.kind
    }
}

fn kind_label(kind: &str) -> &'static str {
    if kind == "docx" {
        "Word"
    } else {
        "PDF"
    }
}

fn id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}
static UPLOAD_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
fn upload_id(requested: Option<&str>, list: &[PdfDoc]) -> Result<String, String> {
    if let Some(id) = requested {
        if !id_ok(id) {
            return Err("文档 ID 必须为 1–64 位字母、数字、下划线或连字符".into());
        }
        if list.iter().any(|d| d.id == id) {
            return Err("此 ID 已有文档，请刷新并使用上传新版本，不能覆盖旧版本".into());
        }
        return Ok(id.into());
    }
    Ok(new_id())
}

#[cfg(test)]
mod id_tests {
    use super::*;
    #[test]
    fn accepts_safe_business_ids_and_rejects_traversal() {
        for id in ["123", "customer_123", "doc-2026", "1a27e165aafe998"] {
            assert!(id_ok(id), "{id}");
        }
        for id in ["", "../123", "a/b", "a\\b", "a.b", "a\n", " 文档 "] {
            assert!(!id_ok(id), "{id}");
        }
        assert!(!id_ok(&"a".repeat(65)));
    }
    #[test]
    fn new_id_is_exact_and_existing_id_cannot_be_overwritten() {
        let list = vec![PdfDoc {
            id: "existing".into(),
            ..Default::default()
        }];
        assert_eq!(upload_id(Some("123"), &list).unwrap(), "123");
        assert!(upload_id(Some("existing"), &list).is_err());
        assert!(upload_id(Some("../bad"), &list).is_err());
        assert!(id_ok(&upload_id(None, &list).unwrap()));
    }
}

// ---------------- HTTP ----------------

/// 上传：body 直接是 PDF 字节（不走 multipart，前端 `fetch(file)` 即可）。
pub async fn upload(
    State(_state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Json<ApiResponse<Value>> {
    let kind = match detect_kind(&body) {
        Some(k) => k,
        None => return ApiResponse::fail("只支持 PDF 和 Word（.docx）文件"),
    };
    if body.len() > MAX_BYTES {
        return ApiResponse::fail(format!(
            "文件太大（{}MB），上限 {}MB",
            body.len() / 1024 / 1024,
            MAX_BYTES / 1024 / 1024
        ));
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_index();
    let name = clean_name(q.get("name").map(|s| s.as_str()).unwrap_or("未命名.pdf"));
    let id = match upload_id(q.get("id").map(String::as_str), &list) {
        Ok(id) => id,
        Err(e) => return ApiResponse::fail(e),
    };
    if file_path(&id).exists() || pending_path(&id).exists() {
        return ApiResponse::fail("此 ID 已存在文件，未覆盖，请刷新后重试");
    }
    if let Err(e) = std::fs::write(file_path(&id), &body) {
        return ApiResponse::fail(format!("保存文件失败：{e}"));
    }
    let stem = strip_ext(&name);
    let (operator, role) = meta_from_query(&q, "申请人");
    let created = now_iso();
    let doc = PdfDoc {
        id: id.clone(),
        source_key: String::new(),
        name: stem,
        pdf_name: name.clone(),
        kind: kind.to_string(),
        size: body.len() as u64,
        updated: created.clone(),
        annots: 0,
        versions: vec![PdfVersion {
            v: 1,
            file: format!("{id}.pdf"),
            size: body.len() as u64,
            at: created.clone(),
            created_at: created,
            label: "初始版本".into(),
            operator,
            role,
            source: "local".into(),
        }],
        current: 1,
        pending: None,
    };
    list.insert(0, doc);
    if let Err(e) = save_index(&list) {
        return ApiResponse::fail(e);
    }
    ApiResponse::ok(json!({ "id": id, "name": name, "size": body.len(), "v": 1 }))
}

#[derive(Deserialize)]
pub struct ProjectBody {
    #[serde(default)]
    pub name: String,
}

pub async fn create_project(Json(body): Json<ProjectBody>) -> Json<ApiResponse<Value>> {
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let name = body.name.trim().to_string();
    if name.is_empty() {
        return ApiResponse::fail("项目名不能为空");
    }
    if name.chars().count() > 60 {
        return ApiResponse::fail("项目名最多 60 个字");
    }
    if load_index().iter().any(|d| d.name == name) {
        return ApiResponse::fail("已经有同名项目了");
    }
    let id = new_id();
    let doc = PdfDoc {
        id: id.clone(),
        source_key: String::new(),
        name: name.clone(),
        pdf_name: String::new(),
        kind: String::new(),
        size: 0,
        updated: now_iso(),
        annots: 0,
        versions: Vec::new(),
        current: 0,
        pending: None,
    };
    let mut list = load_index();
    list.insert(0, doc);
    if let Err(e) = save_index(&list) {
        return ApiResponse::fail(e);
    }
    ApiResponse::ok(json!({ "id": id, "name": name }))
}

/// 改项目名。
pub async fn rename_project(
    Path(id): Path<String>,
    Json(body): Json<ProjectBody>,
) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let name = body.name.trim().to_string();
    if name.is_empty() {
        return ApiResponse::fail("项目名不能为空");
    }
    if name.chars().count() > 60 {
        return ApiResponse::fail("项目名最多 60 个字");
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_index();
    let Some(d) = list.iter_mut().find(|d| d.id == id) else {
        return ApiResponse::fail("项目不存在或已被删除");
    };
    d.name = name.clone();
    d.updated = now_iso();
    if let Err(e) = save_index(&list) {
        return ApiResponse::fail(e);
    }
    ApiResponse::ok(json!({ "id": id, "name": name }))
}

/// 给项目传 PDF：项目还没有文件时，这一次上传就是 v1。
pub async fn upload_into(
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let kind = match detect_kind(&body) {
        Some(k) => k,
        None => return ApiResponse::fail("只支持 PDF 和 Word（.docx）文件"),
    };
    if body.len() > MAX_BYTES {
        return ApiResponse::fail(format!(
            "文件太大（{}MB），上限 {}MB",
            body.len() / 1024 / 1024,
            MAX_BYTES / 1024 / 1024
        ));
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_index();
    let Some(d) = list.iter_mut().find(|d| d.id == id) else {
        return ApiResponse::fail("项目不存在或已被删除");
    };
    if !d.versions.is_empty() {
        return ApiResponse::fail("这个项目已经有文件了，换文件请用「上传新版本」");
    }
    if !d.kind.is_empty() && d.kind != kind {
        return ApiResponse::fail(format!(
            "这个项目里已经是 {} 文件，不能再放进 {}",
            kind_label(&d.kind),
            kind_label(kind)
        ));
    }
    let name = clean_name(q.get("name").map(|s| s.as_str()).unwrap_or("未命名文件"));
    // 第一份文件也先放待确认位：用户点「保存为 v1」才真正成为一个版本
    let target = pending_path(&id);
    if let Err(e) = std::fs::write(&target, &body) {
        return ApiResponse::fail(format!("保存文件失败：{e}"));
    }
    let at = now_iso();
    let (operator, role) = meta_from_query(&q, "申请人");
    d.pdf_name = name.clone();
    d.kind = kind.to_string();
    d.size = body.len() as u64;
    d.pending = Some(PdfVersion {
        v: 1,
        file: target
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        size: body.len() as u64,
        at: at.clone(),
        created_at: at.clone(),
        label: "初始版本".into(),
        operator,
        role,
        source: "local".into(),
    });
    d.updated = at;
    if let Err(e) = save_index(&list) {
        return ApiResponse::fail(e);
    }
    ApiResponse::ok(
        json!({ "id": id, "pdf_name": name, "size": body.len(), "v": 1, "pending": true }),
    )
}

/// 文档列表（最近打开的在前）。
pub async fn files(
    State(_state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    if q.get("id").is_some_and(|id| !id_ok(id)) {
        return ApiResponse::fail("文档 ID 格式不正确");
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_index();
    if let Some(id) = q.get("id") {
        list.retain(|d| d.id == *id);
    }
    // 索引里有、磁盘上没有的（手工删过文件）直接剔掉；还没上传文件的新项目要留着
    list.retain(|d| d.versions.is_empty() || version_path(&d.id, d.current.max(1)).exists());
    list.sort_by(|a, b| b.updated.cmp(&a.updated));
    ApiResponse::ok(json!({ "files": list }))
}

/// 下载/预览：默认当前版本，`?v=n` 取指定版本，`?v=pending` 取待确认版本。
pub async fn download(
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if !id_ok(&id) {
        return (StatusCode::BAD_REQUEST, "bad id").into_response();
    }
    let doc = load_index().into_iter().find(|d| d.id == id);
    let path = match q.get("v").map(|s| s.as_str()).unwrap_or("") {
        "" | "cur" => match &doc {
            Some(d) => version_path(&id, d.current),
            None => return (StatusCode::NOT_FOUND, "not found").into_response(),
        },
        "pending" => pending_path(&id),
        other => match other.parse::<u32>() {
            Ok(v) => version_path(&id, v),
            Err(_) => return (StatusCode::BAD_REQUEST, "bad version").into_response(),
        },
    };
    let is_word = doc.as_ref().map(|d| kind_of(d) == "docx").unwrap_or(false);
    match std::fs::read(path) {
        Ok(bytes) => {
            let mut res = (StatusCode::OK, bytes).into_response();
            res.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(if is_word {
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                } else {
                    "application/pdf"
                }),
            );
            res.headers_mut().insert(
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("inline"),
            );
            res
        }
        Err(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

/// 删除文档（连同所有版本与批注一起删）。
pub async fn remove(Path(id): Path<String>) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_index();
    let gone = list.iter().find(|d| d.id == id).cloned();
    list.retain(|d| d.id != id);
    if let Err(e) = save_index(&list) {
        return ApiResponse::fail(e);
    }
    if let Some(d) = gone {
        for ver in &d.versions {
            let _ = std::fs::remove_file(data_dir().join(&ver.file));
            let _ = std::fs::remove_file(annot_path_v(&id, ver.v));
        }
    }
    let _ = std::fs::remove_file(file_path(&id));
    let _ = std::fs::remove_file(annot_path(&id));
    let _ = std::fs::remove_file(pending_path(&id));
    let _ = std::fs::remove_file(docx_edit_path(&id));
    ApiResponse::ok(json!({ "removed": id }))
}

/// 读批注：`?v=n` 指定版本，默认当前版本。
pub async fn get_annots(
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let list = load_index();
    let Some(d) = list.iter().find(|d| d.id == id) else {
        return ApiResponse::fail("文档不存在或已被删除");
    };
    let v = match q.get("v") {
        Some(s) => match s.parse::<u32>() {
            Ok(v) if v > 0 => v,
            _ => return ApiResponse::fail("版本号无效"),
        },
        None => d.current.max(1),
    };
    if !d.versions.iter().any(|version| version.v == v)
        && !(d.current == 0 && v == 1 && d.pending.is_some())
    {
        return ApiResponse::fail("指定版本不存在");
    }
    let raw: Value = match std::fs::read_to_string(annot_path_v(&id, v)) {
        Ok(s) => match serde_json::from_str(&s) {
            Ok(v) => v,
            Err(_) => return ApiResponse::fail("已保存批注无法解析，未按空白批注加载"),
        },
        Err(e)
            if e.kind() == std::io::ErrorKind::NotFound
                && !d
                    .versions
                    .iter()
                    .any(|x| x.v == v && x.label == "保存新版本") =>
        {
            json!({})
        }
        Err(_) => return ApiResponse::fail("已保存批注读取失败，请核对版本文件"),
    };
    let annots = raw.get("annots").cloned().unwrap_or_else(|| json!([]));
    // 用户在系统里删掉的文件自带批注（PDF 的 /Annots），导出时按这个名单摘掉
    let file_drop = raw.get("fileDrop").cloned().unwrap_or_else(|| json!([]));
    ApiResponse::ok(
        json!({ "annots": annots, "fileDrop": file_drop, "v": v,"updated":raw.get("updated").cloned().unwrap_or(Value::Null),"currentSaveId":raw.get("currentSaveId").cloned().unwrap_or(Value::Null),"docxEdits":raw.get("docxEdits").cloned().unwrap_or(Value::Null),"docxIns":raw.get("docxIns").cloned().unwrap_or(Value::Null) }),
    )
}

/// 存批注：整份覆盖写。前端每次增删改后调一次，数据量小、逻辑最简单。
pub async fn put_annots(
    Path(id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
    body: Bytes,
) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_index();
    let Some(d) = list.iter_mut().find(|d| d.id == id) else {
        return ApiResponse::fail("文档不存在或已被删除");
    };
    if kind_of(d) == "pdf" {
        return ApiResponse::fail("PDF批注只在点击保存新版本时提交，不允许覆盖已保存版本");
    }
    // Word retains its existing automatic-save path.
    let unsaved = d.current == 0 && d.pending.is_some();
    let v = if d.current == 0 { 1 } else { d.current };
    if let Some(expected) = params.get("v") {
        if expected.parse::<u32>().ok() != Some(v) {
            return ApiResponse::fail("文档版本已改变，未将批注写入其他版本");
        }
    }
    let file_ok = if unsaved {
        pending_path(&id).exists()
    } else {
        version_path(&id, v).exists()
    };
    if !file_ok {
        return ApiResponse::fail("文档不存在或已被删除");
    }
    if body.len() > MAX_ANNOT_BYTES {
        return ApiResponse::fail("批注数据过大");
    }
    let val: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return ApiResponse::fail("批注格式不是合法 JSON"),
    };
    let annots = val.get("annots").cloned().unwrap_or_else(|| json!([]));
    if !annots.is_array() {
        return ApiResponse::fail("annots 必须是数组");
    }
    let count = annots.as_array().map(|a| a.len()).unwrap_or(0) as u64;
    let file_drop = val.get("fileDrop").cloned().unwrap_or_else(|| json!([]));
    if !file_drop.is_array() {
        return ApiResponse::fail("fileDrop 必须是数组");
    }
    let payload = json!({ "annots": annots, "fileDrop": file_drop, "updated": now_iso() });
    if let Err(e) = std::fs::write(annot_path_v(&id, v), payload.to_string()) {
        return ApiResponse::fail(format!("保存批注失败：{e}"));
    }
    d.annots = count;
    d.updated = now_iso();
    let _ = save_index(&list);
    ApiResponse::ok(json!({ "saved": count, "v": v }))
}

/// New immutable PDF revision. Draft edits are supplied in this request only;
/// neither the previous file nor its annotation sidecar is overwritten.
#[derive(Serialize, Deserialize)]
pub struct SaveRevision {
    pub base_version: u32,
    pub request_id: String,
    pub annots: Value,
    #[serde(default)]
    pub file_drop: Vec<String>,
    #[serde(default, alias = "author")]
    pub operator: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub docx_edits: Value,
    #[serde(default)]
    pub docx_ins: Value,
}
fn validate_revision(q: &SaveRevision, raw: &[u8]) -> Result<(), String> {
    if !id_ok(&q.request_id) || q.base_version == 0 {
        return Err("保存请求编号或版本无效".into());
    }
    if checked_document_kind(raw)? == "docx" {
        if (!q.docx_edits.is_null() && !q.docx_edits.is_object())
            || (!q.docx_ins.is_null() && !q.docx_ins.is_object())
        {
            return Err("Word修订数据无效".into());
        }
        if !q.file_drop.is_empty() || q.annots.as_array().is_none() {
            return Err("Word批注参数无效".into());
        }
        for a in q.annots.as_array().unwrap() {
            let start = a["start"].as_u64().ok_or("Word批注起点无效")?;
            let end = a["end"].as_u64().ok_or("Word批注终点无效")?;
            if a["rid"].as_u64().unwrap_or(0) == 0
                || end <= start
                || a["text"].as_str().map(|s| s.len() > 40000).unwrap_or(true)
            {
                return Err("Word批注锚点或内容无效".into());
            }
        }
        return Ok(());
    }
    let annots: Vec<ExpAnnot> =
        serde_json::from_value(q.annots.clone()).map_err(|_| "批注数据格式无效")?;
    let doc = lopdf::Document::load_mem(raw).map_err(|_| "原PDF无法解析，未创建新版本")?;
    let pages = doc.get_pages();
    if q.annots.to_string().len() > MAX_ANNOT_BYTES || q.file_drop.len() > 20000 {
        return Err("批注数据过大".into());
    }
    for a in &annots {
        if !pages.contains_key(&a.page)
            || a.rects.is_empty()
            || a.rects.len() > 200
            || a.note.len() > 40000
            || a.text.len() > 40000
        {
            return Err("批注页码、区域或文字无效".into());
        }
        for r in &a.rects {
            if ![r.x, r.y, r.w, r.h].iter().all(|n| n.is_finite())
                || r.x < 0.0
                || r.y < 0.0
                || r.w <= 0.0
                || r.h <= 0.0
                || r.x + r.w > 1.0 + 1e-9
                || r.y + r.h > 1.0 + 1e-9
            {
                return Err("批注区域越界，未创建版本".into());
            }
        }
    }
    Ok(())
}
fn saved_revision_in(
    dir: &std::path::Path,
    list: &mut Vec<PdfDoc>,
    id: &str,
    q: &SaveRevision,
) -> Result<Value, String> {
    if !id_ok(id) || !id_ok(&q.request_id) {
        return Err("文档或保存请求编号无效".into());
    }
    let index = list
        .iter()
        .position(|d| d.id == id)
        .ok_or("文档不存在或已被删除")?;
    let annot_file = |v: u32| {
        dir.join(if v <= 1 {
            format!("{id}.annots.json")
        } else {
            format!("{id}.v{v}.annots.json")
        })
    };
    for v in &list[index].versions {
        if let Ok(s) = std::fs::read_to_string(annot_file(v.v)) {
            if let Ok(value) = serde_json::from_str::<Value>(&s) {
                if value["saveRequestId"] == q.request_id {
                    if value["baseVersion"] != q.base_version
                        || value["annots"] != q.annots
                        || value["fileDrop"] != json!(q.file_drop)
                        || (!q.docx_edits.is_null() && value["docxEdits"] != q.docx_edits)
                        || (!q.docx_ins.is_null() && value["docxIns"] != q.docx_ins)
                    {
                        return Err("同一保存编号已用于不同内容，请核对原请求".into());
                    }
                    if std::fs::metadata(dir.join(&v.file))
                        .map(|m| m.len() != v.size)
                        .unwrap_or(true)
                    {
                        return Err("已保存版本文件缺失或不完整，请核对，不重复创建".into());
                    }
                    return Ok(
                        json!({"version":v,"current":v.v,"latestCurrent":list[index].current,"saved":true,"requestId":q.request_id,"reused":true}),
                    );
                }
            }
        }
    }
    let d = &list[index];
    if !matches!(kind_of(d), "pdf" | "docx") {
        return Err("仅支持PDF和Word（.docx）版本".into());
    }
    if d.current != q.base_version {
        return Err("版本已改变，请重新打开最新版本；未写入其他版本".into());
    }
    if d.pending.is_some() {
        return Err("请先确认或放弃已上传的待定版本".into());
    }
    let previous = d
        .versions
        .iter()
        .find(|v| v.v == q.base_version)
        .ok_or("指定版本不存在")?;
    if std::path::Path::new(&previous.file)
        .file_name()
        .and_then(|n| n.to_str())
        != Some(previous.file.as_str())
    {
        return Err("原版本路径无效".into());
    }
    let raw = std::fs::read(dir.join(&previous.file)).map_err(|_| "原PDF文件不存在")?;
    validate_revision(q, &raw)?;
    let next = d
        .versions
        .iter()
        .map(|v| v.v)
        .max()
        .unwrap_or(0)
        .checked_add(1)
        .ok_or("版本号过大")?;
    let name = format!("{id}.v{next}.pdf");
    let path = dir.join(&name);
    let side = annot_file(next);
    use std::io::Write;
    // Only a complete, matching interrupted request may be resumed. Partial or
    // unrelated files are never overwritten or guessed to be our revision.
    let recover = if side.exists() {
        let value: Value = serde_json::from_slice(
            &std::fs::read(&side).map_err(|_| "中断保存的批注不可读，请核对")?,
        )
        .map_err(|_| "中断保存的批注不完整，请核对")?;
        if value["saveRequestId"] != q.request_id
            || value["baseVersion"] != q.base_version
            || value["annots"] != q.annots
            || value["fileDrop"] != json!(q.file_drop)
            || (!q.docx_edits.is_null() && value["docxEdits"] != q.docx_edits)
            || (!q.docx_ins.is_null() && value["docxIns"] != q.docx_ins)
        {
            return Err("新版本路径属于不同保存请求，请核对，不覆盖文件".into());
        }
        if std::fs::read(&path).map_err(|_| "中断保存的PDF不可读，请核对")? != raw {
            return Err("中断保存的PDF不完整，请核对，不覆盖文件".into());
        }
        true
    } else {
        false
    };
    if !recover {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|_| "新版本路径已存在或不可写，请核对保存状态，不要重复创建")?;
        file.write_all(&raw)
            .and_then(|_| file.sync_all())
            .map_err(|_| "新版本文件写入未确认，请核对保存状态")?;
        let data = json!({"annots":q.annots,"fileDrop":q.file_drop,"updated":now_iso(),"saveRequestId":q.request_id,"baseVersion":q.base_version,"docxEdits":q.docx_edits,"docxIns":q.docx_ins});
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&side)
            .map_err(|_| "新版本批注路径不可写，保存状态需核对")?;
        file.write_all(data.to_string().as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "批注写入未确认，请核对保存状态")?;
    }
    let created = now_iso();
    let operator = meta_text(Some(&q.operator), 80);
    let role_raw = meta_text(Some(&q.role), 40);
    let ver = PdfVersion {
        v: next,
        file: name,
        size: raw.len() as u64,
        at: created.clone(),
        created_at: created,
        label: "保存新版本".into(),
        operator,
        role: if role_raw.is_empty() {
            "审核人".into()
        } else {
            role_raw
        },
        source: "local".into(),
    };
    let mut updated = list.clone();
    let d = &mut updated[index];
    d.versions.push(ver.clone());
    d.current = next;
    d.size = ver.size;
    d.updated = ver.at.clone();
    d.annots = q.annots.as_array().map(|v| v.len() as u64).unwrap_or(0);
    let temp = dir.join(format!("index-save-{id}-{}.tmp", q.request_id));
    // If a prior attempt left a temp index, validate it and resume only the
    // exact revision; other-document metadata comes from today's locked index.
    let prior_temp = if temp.exists() {
        let pending: Vec<PdfDoc> =
            serde_json::from_slice(&std::fs::read(&temp).map_err(|_| "保存索引不可读，请核对")?)
                .map_err(|_| "保存索引不完整，请核对")?;
        let d = pending
            .iter()
            .find(|d| d.id == id)
            .ok_or("中断保存的索引不匹配，请核对")?;
        let old = d
            .versions
            .iter()
            .find(|v| v.v == next)
            .ok_or("中断保存的版本索引不匹配，请核对")?;
        if !recover || d.current != next || old.file != ver.file || old.size != ver.size {
            return Err("中断保存的版本索引不匹配，请核对".into());
        }
        true
    } else {
        false
    };
    let mut f = std::fs::OpenOptions::new()
        .create_new(!prior_temp)
        .write(true)
        .truncate(prior_temp)
        .open(&temp)
        .map_err(|_| "保存索引不可写，结果需核对")?;
    f.write_all(
        serde_json::to_string_pretty(&updated)
            .map_err(|e| e.to_string())?
            .as_bytes(),
    )
    .and_then(|_| f.sync_all())
    .map_err(|_| "保存索引未确认，结果需核对")?;
    std::fs::rename(&temp, dir.join("index.json"))
        .map_err(|_| "版本索引提交未确认，请核对，不要重复创建")?;
    *list = updated;
    #[cfg(unix)]
    std::fs::File::open(dir)
        .and_then(|f| f.sync_all())
        .map_err(|_| "版本索引持久化结果未确认，请核对后重发同一请求")?;
    Ok(
        json!({"version":ver,"current":next,"latestCurrent":next,"saved":true,"requestId":q.request_id,"reused":false}),
    )
}
/// Explicit same-version save. Only the current sidecar changes; original bytes
/// and all other versions remain untouched. Durable receipts prevent stale retries.
fn saved_current_in(
    dir: &std::path::Path,
    list: &mut Vec<PdfDoc>,
    id: &str,
    q: &SaveRevision,
) -> Result<Value, String> {
    if !id_ok(id) || !id_ok(&q.request_id) {
        return Err("文档或保存请求编号无效".into());
    }
    let index = list.iter().position(|d| d.id == id).ok_or("文档不存在")?;
    let d = &list[index];
    if d.current != q.base_version || d.pending.is_some() {
        return Err("当前版本已改变或存在待定版本，未覆盖其他版本".into());
    }
    let v = d
        .versions
        .iter()
        .find(|v| v.v == q.base_version)
        .ok_or("当前版本不存在")?;
    if std::path::Path::new(&v.file)
        .file_name()
        .and_then(|s| s.to_str())
        != Some(v.file.as_str())
    {
        return Err("版本文件路径无效".into());
    }
    let raw = std::fs::read(dir.join(&v.file)).map_err(|_| "原文件无法读取")?;
    validate_revision(q, &raw)?;
    let side = dir.join(if q.base_version <= 1 {
        format!("{id}.annots.json")
    } else {
        format!("{id}.v{}.annots.json", q.base_version)
    });
    let receipt = dir.join(format!("{id}.current-save-{}.json", q.request_id));
    let payload = json!({"annots":q.annots,"fileDrop":q.file_drop,"docxEdits":q.docx_edits,"docxIns":q.docx_ins,"currentSaveId":q.request_id,"updated":now_iso()});
    let fingerprint = serde_json::to_value(q).map_err(|_| "保存请求无效")?;
    if receipt.exists() {
        let old: Value =
            serde_json::from_slice(&std::fs::read(&receipt).map_err(|_| "保存回执无法读取")?)
                .map_err(|_| "保存回执无法解析")?;
        if old["request"] != fingerprint {
            return Err("同一保存编号对应不同内容，未覆盖".into());
        }
        let saved: Value =
            serde_json::from_slice(&std::fs::read(&side).map_err(|_| "批注保存结果待核对")?)
                .map_err(|_| "批注保存结果待核对")?;
        if saved["annots"] != q.annots
            || saved["fileDrop"] != json!(q.file_drop)
            || saved["docxEdits"] != q.docx_edits
            || saved["docxIns"] != q.docx_ins
        {
            return Err("此保存之后已有更新，未重放旧内容，请重新打开".into());
        }
    } else {
        use std::io::Write;
        let temporary = dir.join(format!("{id}.current-{}.tmp", q.request_id));
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&temporary)
            .map_err(|_| "保存暂存文件不可写")?;
        file.write_all(payload.to_string().as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "保存未确认，请核对")?;
        // Receipt first: a failure afterward requires inspection, never a stale overwrite.
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&receipt)
            .map_err(|_| "保存回执不可写")?;
        file.write_all(json!({"request":fingerprint}).to_string().as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "保存回执未确认")?;
        std::fs::rename(&temporary, &side).map_err(|_| "当前版本保存结果未知，请核对")?;
    }
    list[index].annots = q.annots.as_array().map(|a| a.len() as u64).unwrap_or(0);
    list[index].updated = now_iso();
    let temp = dir.join(format!("index-current-{id}-{}.tmp", q.request_id));
    std::fs::write(
        &temp,
        serde_json::to_vec_pretty(list).map_err(|_| "索引无效")?,
    )
    .map_err(|_| "索引保存未确认")?;
    std::fs::File::open(&temp)
        .and_then(|f| f.sync_all())
        .map_err(|_| "索引持久化未确认")?;
    std::fs::rename(temp, dir.join("index.json")).map_err(|_| "索引提交未确认")?;
    Ok(
        json!({"saved":true,"current":q.base_version,"requestId":q.request_id,"version":list[index].versions.iter().find(|v|v.v==q.base_version),"saveMode":"current"}),
    )
}
/// Establish the dedicated AI review v2 once; reopening never creates v3.
fn ensure_ai_version_in(
    dir: &std::path::Path,
    list: &mut Vec<PdfDoc>,
    id: &str,
) -> Result<Value, String> {
    let d = list.iter().find(|d| d.id == id).ok_or("文档不存在")?;
    if d.pending.is_some() || !matches!(kind_of(d), "pdf" | "docx") {
        return Err("当前文档未就绪，未建立AI批注版本".into());
    }
    if d.current >= 2 {
        let v = d
            .versions
            .iter()
            .find(|v| v.v == d.current)
            .ok_or("当前版本不存在")?;
        return Ok(json!({"saved":true,"created":false,"current":d.current,"version":v}));
    }
    if d.current != 1 {
        return Err("请先完成原文件上传".into());
    }
    let side = dir.join(format!("{id}.annots.json"));
    let value: Value = match std::fs::read(&side) {
        Ok(b) => serde_json::from_slice(&b).map_err(|_| "原版本批注读取失败")?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(_) => return Err("原版本批注不可读".into()),
    };
    let q = SaveRevision {
        base_version: 1,
        request_id: "auto-ai-v2-initial".into(),
        annots: value.get("annots").cloned().unwrap_or(json!([])),
        file_drop: serde_json::from_value(value.get("fileDrop").cloned().unwrap_or(json!([])))
            .map_err(|_| "原版本删除标记无效")?,
        operator: "AI 助手".into(),
        role: "AI 批注版".into(),
        docx_edits: value.get("docxEdits").cloned().unwrap_or(Value::Null),
        docx_ins: value.get("docxIns").cloned().unwrap_or(Value::Null),
    };
    let mut out = saved_revision_in(dir, list, id, &q)?;
    out["created"] = json!(true);
    Ok(out)
}
pub async fn ensure_ai_version(Path(id): Path<String>) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("文档标识无效");
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list: Vec<PdfDoc> = match std::fs::read(index_path())
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
    {
        Some(l) => l,
        None => return ApiResponse::fail("文档索引不可读，未建立版本"),
    };
    match ensure_ai_version_in(&data_dir(), &mut list, &id) {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
pub async fn save_current(Path(id): Path<String>, body: Bytes) -> Json<ApiResponse<Value>> {
    if body.len() > MAX_ANNOT_BYTES {
        return ApiResponse::fail("保存数据过大");
    }
    let q: SaveRevision = match serde_json::from_slice(&body) {
        Ok(q) => q,
        Err(_) => return ApiResponse::fail("保存参数无效"),
    };
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if std::fs::read(index_path())
        .ok()
        .and_then(|raw| serde_json::from_slice::<Vec<PdfDoc>>(&raw).ok())
        .is_none()
    {
        return ApiResponse::fail("文档索引无法读取，未覆盖");
    }
    let mut list = load_index();
    match saved_current_in(&data_dir(), &mut list, &id, &q) {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
pub async fn save_revision(Path(id): Path<String>, body: Bytes) -> Json<ApiResponse<Value>> {
    if body.len() > MAX_ANNOT_BYTES {
        return ApiResponse::fail("保存数据过大");
    }
    let q: SaveRevision = match serde_json::from_slice(&body) {
        Ok(q) => q,
        Err(_) => return ApiResponse::fail("保存参数无效"),
    };
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if std::fs::read(index_path())
        .ok()
        .and_then(|raw| serde_json::from_slice::<Vec<PdfDoc>>(&raw).ok())
        .is_none()
    {
        return ApiResponse::fail("文档索引读取失败，未改写历史版本，请核对文件");
    }
    let mut list = load_index();
    match saved_revision_in(&data_dir(), &mut list, &id, &q) {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
/// Render a draft snapshot for export WITHOUT writing it into any saved version.
pub async fn export_snapshot(Path(id): Path<String>, body: Bytes) -> Response {
    if !id_ok(&id) || body.len() > MAX_ANNOT_BYTES {
        return (StatusCode::BAD_REQUEST, "导出参数无效").into_response();
    }
    let q: SaveRevision = match serde_json::from_slice(&body) {
        Ok(q) => q,
        Err(_) => return (StatusCode::BAD_REQUEST, "导出参数无效").into_response(),
    };
    let result = (|| {
        let list = load_index();
        let d = list.iter().find(|d| d.id == id).ok_or("文档不存在")?;
        if kind_of(d) != "pdf" {
            return Err("请使用Word导出".into());
        }
        let v = d
            .versions
            .iter()
            .find(|v| v.v == q.base_version)
            .ok_or("导出版本不存在")?;
        let raw = std::fs::read(data_dir().join(&v.file)).map_err(|_| "PDF文件不存在")?;
        validate_revision(&q, &raw)?;
        let a: Vec<ExpAnnot> = serde_json::from_value(q.annots).map_err(|_| "批注数据无效")?;
        if a.is_empty() && q.file_drop.is_empty() {
            Ok(raw)
        } else {
            build_annotated_bytes(&id, &raw, &a, &q.file_drop)
        }
    })();
    match result {
        Ok(bytes) => {
            let mut r = (StatusCode::OK, bytes).into_response();
            r.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/pdf"),
            );
            r.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            r.headers_mut().insert(
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            );
            r
        }
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"success":false,"message":e})),
        )
            .into_response(),
    }
}

// ---------------- Word：本地删除（导出时写成 w:del 修订） ----------------

pub async fn get_docx_edit(Path(id): Path<String>) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let raw = std::fs::read_to_string(docx_edit_path(&id)).unwrap_or_default();
    let val: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    ApiResponse::ok(json!({
        "edits": val.get("edits").cloned().unwrap_or_else(|| json!({})),
        "ins": val.get("ins").cloned().unwrap_or_else(|| json!({})),
        "comments": val.get("comments").cloned().unwrap_or_else(|| json!([])),
        "author": val.get("author").cloned().unwrap_or_else(|| json!("")),
        "updated": val.get("updated").cloned().unwrap_or_else(|| json!("")),
        "version":val.get("version").cloned().unwrap_or(Value::Null),
    }))
}

pub async fn put_docx_edit(Path(id): Path<String>, body: Bytes) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let Some(d) = load_index().into_iter().find(|d| d.id == id) else {
        return ApiResponse::fail("文档不存在或已被删除");
    };
    if kind_of(&d) != "docx" {
        return ApiResponse::fail("只有 Word 文档支持下这种修订");
    }
    if body.len() > 4 * 1024 * 1024 {
        return ApiResponse::fail("修订标记过多，存不下");
    }
    let val: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return ApiResponse::fail("数据不是合法 JSON"),
    };
    let edits = val.get("edits").cloned().unwrap_or_else(|| json!({}));
    if val
        .get("version")
        .and_then(Value::as_u64)
        .is_some_and(|v| v != d.current as u64)
    {
        return ApiResponse::fail("Word版本已切换，未写入其他版本");
    }
    if !edits.is_object() {
        return ApiResponse::fail("edits 必须是对象");
    }
    let count = edits.as_object().map(|m| m.len()).unwrap_or(0);
    let ins = val.get("ins").cloned().unwrap_or_else(|| json!({}));
    if !ins.is_object() {
        return ApiResponse::fail("ins 必须是对象");
    }
    let comments = val.get("comments").cloned().unwrap_or_else(|| json!([]));
    if !comments.is_array() {
        return ApiResponse::fail("comments 必须是数组");
    }
    let author = val
        .get("author")
        .and_then(|a| a.as_str())
        .unwrap_or("")
        .to_string();
    let payload = json!({
        "edits": edits,
        "ins": ins,
        "comments": comments,
        "author": author,
        "version":d.current,
        "updated": now_iso(),
    });
    if let Err(e) = std::fs::write(docx_edit_path(&id), payload.to_string()) {
        return ApiResponse::fail(format!("保存失败：{e}"));
    }
    ApiResponse::ok(json!({ "saved": count }))
}

// ---------------- 版本管理 ----------------
//
// 一份文档 = 一个 id + 多个版本（v1、v2…）。新上传的文件先落在 pending，
// 只有显式「保存为新版本」才转正；比对期间原件和当前版本都不受影响。

/// 上传一个待确认的新版本。不覆盖当前版本，等用户确认后再提交。
pub async fn upload_version(
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let kind = match detect_kind(&body) {
        Some(k) => k,
        None => return ApiResponse::fail("只支持 PDF 和 Word（.docx）文件"),
    };
    if body.len() > MAX_BYTES {
        return ApiResponse::fail(format!(
            "文件太大（{}MB），上限 {}MB",
            body.len() / 1024 / 1024,
            MAX_BYTES / 1024 / 1024
        ));
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_index();
    let Some(d) = list.iter_mut().find(|d| d.id == id) else {
        return ApiResponse::fail("文档不存在或已被删除");
    };
    if !d.kind.is_empty() && d.kind != kind {
        return ApiResponse::fail(format!(
            "这个项目里是 {} 文件，新版本也得是 {}",
            kind_label(&d.kind),
            kind_label(&d.kind)
        ));
    }
    if let Err(e) = std::fs::write(pending_path(&id), &body) {
        return ApiResponse::fail(format!("保存文件失败：{e}"));
    }
    let next = d
        .versions
        .iter()
        .map(|v| v.v)
        .max()
        .unwrap_or(0)
        .max(d.current)
        + 1;
    let at = now_iso();
    let (operator, role) = meta_from_query(&q, "审核人");
    let ver = PdfVersion {
        v: next,
        file: pending_path(&id)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        size: body.len() as u64,
        at: at.clone(),
        created_at: at,
        label: String::new(),
        operator,
        role,
        source: "local".into(),
    };
    d.pending = Some(ver.clone());
    d.updated = now_iso();
    let doc_name = d.name.clone();
    if let Err(e) = save_index(&list) {
        return ApiResponse::fail(e);
    }
    ApiResponse::ok(json!({ "pending": ver, "name": doc_name }))
}

/// 新版本文件里已经带着修订结果了，旧的修订记录再叠一遍会让正文重复一遍。
/// 提交新版本时清掉 edits/ins，批注（comments）保留——批注不存在文件里。
fn clear_docx_revisions(id: &str) {
    let p = docx_edit_path(id);
    if !p.exists() {
        return;
    }
    let Ok(s) = std::fs::read_to_string(&p) else {
        return;
    };
    let Ok(mut v) = serde_json::from_str::<Value>(&s) else {
        return;
    };
    let Some(o) = v.as_object_mut() else { return };
    o.insert("edits".to_string(), json!({}));
    o.insert("ins".to_string(), json!({}));
    o.insert("updated".to_string(), json!(now_iso()));
    if let Ok(t) = serde_json::to_string_pretty(&v) {
        let _ = std::fs::write(&p, t);
    }
}

/// 把待确认版本提交为新版本（v 号 +1），成为当前版本。
/// `clear` 由前端给：新版本文件本身已经自带 Word 修订（从本系统导出的那份）时传 1，
/// 这时才把系统里记的修订清掉，否则文件里一套、系统里一套，正文会重复。
/// 不传 / 传 0 一律保留——用户随手传个原件上来，不该把他刚做的修订抹掉。
pub async fn commit_version(
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_index();
    let Some(idx) = list.iter().position(|d| d.id == id) else {
        return ApiResponse::fail("文档不存在或已被删除");
    };
    let Some(pending) = list[idx].pending.clone() else {
        return ApiResponse::fail("没有待确认的新版本");
    };
    if !pending_path(&id).exists() {
        return ApiResponse::fail("待确认的文件已丢失，请重新上传");
    }
    let new_v = list[idx]
        .versions
        .iter()
        .map(|v| v.v)
        .max()
        .unwrap_or(0)
        .max(list[idx].current)
        + 1;
    let target = version_path(&id, new_v);
    let old_v = list[idx].current;
    if let Err(e) = std::fs::rename(pending_path(&id), &target) {
        return ApiResponse::fail(format!("保存版本失败：{e}"));
    }
    // 批注跟着版本走：新版本沿用上一版的批注，别让人以为批注丢了。
    // 坐标是归一化的，版式改动不大时位置仍然对得上。
    let prev_annot = annot_path_v(&id, old_v);
    let next_annot = annot_path_v(&id, new_v);
    let mut keep_annots = 0u64;
    // 首版（old_v=0 → v1）时两者是同一个文件：copy 自己到自己会把文件清空，直接跳过
    if prev_annot == next_annot {
        if let Ok(s) = std::fs::read_to_string(&next_annot) {
            keep_annots = serde_json::from_str::<Value>(&s)
                .ok()
                .and_then(|v| {
                    v.get("annots")
                        .and_then(|a| a.as_array().map(|x| x.len() as u64))
                })
                .unwrap_or(0);
        }
    } else if prev_annot.exists() {
        if let Ok(s) = std::fs::read_to_string(&prev_annot) {
            keep_annots = serde_json::from_str::<Value>(&s)
                .ok()
                .and_then(|v| {
                    v.get("annots")
                        .and_then(|a| a.as_array().map(|x| x.len() as u64))
                })
                .unwrap_or(0);
        }
        let _ = std::fs::copy(&prev_annot, annot_path_v(&id, new_v));
    }
    let at = now_iso();
    let (fallback_operator, fallback_role) =
        meta_from_query(&q, if new_v <= 1 { "申请人" } else { "审核人" });
    let operator = if pending.operator.is_empty() {
        fallback_operator
    } else {
        pending.operator.clone()
    };
    let role_input = if pending.role.is_empty() {
        fallback_role
    } else {
        pending.role.clone()
    };
    let role = {
        let r = meta_text(Some(&role_input), 40);
        if r.is_empty() {
            if new_v <= 1 {
                "申请人".to_string()
            } else {
                "审核人".to_string()
            }
        } else {
            r
        }
    };
    let ver = PdfVersion {
        v: new_v,
        file: target
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        size: pending.size,
        at: at.clone(),
        created_at: at.clone(),
        label: pending.label,
        operator,
        role,
        source: "local".into(),
    };
    let d = &mut list[idx];
    d.versions.push(ver.clone());
    d.versions.sort_by_key(|v| v.v);
    d.current = new_v;
    d.size = ver.size;
    d.pending = None;
    d.updated = now_iso();
    d.annots = keep_annots;
    let is_docx = kind_of(&list[idx]) == "docx";
    if let Err(e) = save_index(&list) {
        return ApiResponse::fail(e);
    }
    if is_docx && q.get("clear").map(|v| v.as_str()) == Some("1") {
        clear_docx_revisions(&id);
    }
    ApiResponse::ok(json!({ "version": ver, "current": new_v }))
}

/// 放弃待确认版本（删掉 pending 文件）。
pub async fn discard_version(Path(id): Path<String>) -> Json<ApiResponse<Value>> {
    if !id_ok(&id) {
        return ApiResponse::fail("参数错误：id 不合法");
    }
    let _guard = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_index();
    let Some(d) = list.iter_mut().find(|d| d.id == id) else {
        return ApiResponse::fail("文档不存在或已被删除");
    };
    let _ = std::fs::remove_file(pending_path(&id));
    d.pending = None;
    if d.versions.is_empty() {
        // 还没保存过任何版本：项目退回「待上传」，文件名也清掉
        d.size = 0;
        d.pdf_name = String::new();
        d.updated = now_iso();
    }
    let _ = save_index(&list);
    ApiResponse::ok(json!({ "discarded": id }))
}

// ---------------- 导出带批注的 PDF ----------------
//
// sidecar 里的批注在导出时写成标准 PDF 注解（/Subtype /Highlight）挂到每页的 /Annots，
// 这样 WPS、Adobe、福昕、浏览器内置阅读器打开就能直接看到，不需要再「导入批注」。
// 写的是新文件，原文件不动（已签名的 PDF 重写会失效，不能悄悄改原件）。

/// sidecar 批注里导出需要的字段（缺字段的老数据也能读）。
#[derive(Deserialize, Default)]
struct ExpAnnot {
    #[serde(default)]
    id: String,
    #[serde(default)]
    page: u32,
    #[serde(default)]
    rects: Vec<ExpRect>,
    #[serde(default)]
    text: String,
    #[serde(default)]
    note: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    time: String,
}

#[derive(Deserialize, Default)]
struct ExpRect {
    #[serde(default)]
    x: f64,
    #[serde(default)]
    y: f64,
    #[serde(default)]
    w: f64,
    #[serde(default)]
    h: f64,
}

/// PDF 文本串：中文必须 UTF-16BE + BOM，否则阅读器显示成乱码。
fn pdf_text(s: &str) -> lopdf::Object {
    let mut b = vec![0xFEu8, 0xFF];
    for u in s.encode_utf16() {
        b.extend_from_slice(&u.to_be_bytes());
    }
    lopdf::Object::String(b, lopdf::StringFormat::Hexadecimal)
}

/// ASCII 字符串（日期、名字这类）走 Literal 就够。
fn pdf_ascii(s: &str) -> lopdf::Object {
    lopdf::Object::String(s.as_bytes().to_vec(), lopdf::StringFormat::Literal)
}

fn pdf_nums(v: &[f64]) -> lopdf::Object {
    lopdf::Object::Array(v.iter().map(|n| lopdf::Object::Real(*n)).collect())
}

/// `2026/12/14 22:15` → `D:20261214221500+08'00'`（PDF 日期格式）。
fn pdf_date(t: &str) -> String {
    let mut n = [0i32; 5];
    let mut idx = 0usize;
    let mut cur = String::new();
    for ch in t.chars() {
        if ch.is_ascii_digit() {
            cur.push(ch);
        } else if !cur.is_empty() {
            if idx < 5 {
                n[idx] = cur.parse().unwrap_or(0);
                idx += 1;
            }
            cur.clear();
        }
    }
    if !cur.is_empty() && idx < 5 {
        n[idx] = cur.parse().unwrap_or(0);
    }
    if n[0] < 1900 {
        let now = chrono::Local::now();
        n = [
            chrono::Datelike::year(&now),
            chrono::Datelike::month(&now) as i32,
            chrono::Datelike::day(&now) as i32,
            chrono::Timelike::hour(&now) as i32,
            chrono::Timelike::minute(&now) as i32,
        ];
    }
    let off = chrono::Local::now().offset().local_minus_utc() / 60;
    let sign = if off >= 0 { '+' } else { '-' };
    let off = off.abs();
    format!(
        "D:{:04}{:02}{:02}{:02}{:02}00{}{:02}'{:02}'",
        n[0],
        n[1],
        n[2],
        n[3],
        n[4],
        sign,
        off / 60,
        off % 60
    )
}

/// 间接引用解一层。
fn deref_clone(doc: &lopdf::Document, obj: &lopdf::Object) -> Option<lopdf::Object> {
    match obj {
        lopdf::Object::Reference(id) => doc.get_object(*id).ok().cloned(),
        other => Some(other.clone()),
    }
}

/// Read inheritable page attributes through the page tree, including indirect values.
fn page_attr(doc: &lopdf::Document, mut id: lopdf::ObjectId, key: &[u8]) -> Option<lopdf::Object> {
    let mut visited = std::collections::HashSet::new();
    while visited.insert(id) && visited.len() <= 100 {
        let d = doc.get_dictionary(id).ok()?;
        if let Ok(value) = d.get(key) {
            return deref_clone(doc, value);
        }
        id = d.get(b"Parent").ok()?.as_reference().ok()?;
    }
    None
}
fn rect_attr(
    doc: &lopdf::Document,
    id: lopdf::ObjectId,
    key: &[u8],
) -> Option<(f64, f64, f64, f64)> {
    let lopdf::Object::Array(a) = page_attr(doc, id, key)? else {
        return None;
    };
    if a.len() != 4 {
        return None;
    }
    let v: Vec<f64> = a
        .iter()
        .map(|x| deref_clone(doc, x)?.as_float_f64().ok())
        .collect::<Option<_>>()?;
    if v.iter().all(|n| n.is_finite()) && v[2] > v[0] && v[3] > v[1] {
        Some((v[0], v[1], v[2], v[3]))
    } else {
        None
    }
}
/// PDF.js displays the intersection of CropBox and MediaBox in unrotated user space.
fn page_box(doc: &lopdf::Document, id: lopdf::ObjectId) -> (f64, f64, f64, f64) {
    let media = rect_attr(doc, id, b"MediaBox").unwrap_or((0.0, 0.0, 595.0, 842.0));
    if let Some(crop) = rect_attr(doc, id, b"CropBox") {
        let b = (
            media.0.max(crop.0),
            media.1.max(crop.1),
            media.2.min(crop.2),
            media.3.min(crop.3),
        );
        if b.2 > b.0 && b.3 > b.1 {
            return b;
        }
    }
    media
}
fn page_rotate(doc: &lopdf::Document, id: lopdf::ObjectId) -> i64 {
    match page_attr(doc, id, b"Rotate") {
        Some(lopdf::Object::Integer(i)) => i,
        Some(lopdf::Object::Real(f)) if f.is_finite() => f as i64,
        _ => 0,
    }
}
#[derive(Clone, Copy)]
struct PageGeometry {
    bounds: (f64, f64, f64, f64),
    rotate: i64,
}
impl PageGeometry {
    fn matrix(self) -> [f64; 6] {
        let (x0, y0, x1, y1) = self.bounds;
        match self.rotate {
            90 => [0.0, 1.0, -1.0, 0.0, x1, y0],
            180 => [-1.0, 0.0, 0.0, -1.0, x1, y1],
            270 => [0.0, -1.0, 1.0, 0.0, x0, y1],
            _ => [1.0, 0.0, 0.0, 1.0, x0, y0],
        }
    }
    fn size(self) -> (f64, f64) {
        let (x0, y0, x1, y1) = self.bounds;
        if self.rotate == 90 || self.rotate == 270 {
            (y1 - y0, x1 - x0)
        } else {
            (x1 - x0, y1 - y0)
        }
    }
    fn point(self, x: f64, y: f64) -> (f64, f64) {
        let (w, h) = self.size();
        let [a, b, c, d, e, f] = self.matrix();
        let u = x * w;
        let v = (1.0 - y) * h;
        (a * u + c * v + e, b * u + d * v + f)
    }
}

/// Normalized displayed rectangles are inverse-rotated into PDF user space.
/// QuadPoints use displayed TL,TR,BL,BR order; explicit AP makes the highlight
/// independent of a viewer's choice of quadrilateral winding on rotated pages.
fn highlight_dict(
    a: &ExpAnnot,
    geometry: PageGeometry,
    nm: &str,
) -> Option<(lopdf::Object, (f64, f64, f64, f64))> {
    let mut quads: Vec<f64> = Vec::new();
    let (mut minx, mut miny, mut maxx, mut maxy) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for r in &a.rects {
        if ![r.x, r.y, r.w, r.h].iter().all(|n| n.is_finite())
            || r.x < 0.0
            || r.y < 0.0
            || r.w <= 0.0
            || r.h <= 0.0
            || r.x + r.w > 1.0 + 1e-9
            || r.y + r.h > 1.0 + 1e-9
        {
            continue;
        }
        for (x, y) in [
            (r.x, r.y),
            (r.x + r.w, r.y),
            (r.x, r.y + r.h),
            (r.x + r.w, r.y + r.h),
        ] {
            let (px, py) = geometry.point(x, y);
            quads.extend_from_slice(&[px, py]);
            minx = minx.min(px);
            maxx = maxx.max(px);
            miny = miny.min(py);
            maxy = maxy.max(py);
        }
    }
    if quads.is_empty() {
        return None;
    }
    let mut d = lopdf::Dictionary::new();
    d.set("Type", lopdf::Object::Name(b"Annot".to_vec()));
    d.set("Subtype", lopdf::Object::Name(b"Highlight".to_vec()));
    d.set("Rect", pdf_nums(&[minx, miny, maxx, maxy]));
    d.set("QuadPoints", pdf_nums(&quads));
    d.set("C", pdf_nums(&[1.0, 0.839, 0.0]));
    d.set("CA", lopdf::Object::Real(0.45));
    d.set("F", lopdf::Object::Integer(4));
    d.set(
        "T",
        pdf_text(if a.author.is_empty() {
            "我"
        } else {
            &a.author
        }),
    );
    d.set("M", pdf_ascii(&pdf_date(&a.time)));
    d.set("NM", pdf_ascii(nm));
    let body = if !a.note.is_empty() { &a.note } else { &a.text };
    if !body.is_empty() {
        d.set("Contents", pdf_text(body));
    }
    Some((lopdf::Object::Dictionary(d), (minx, miny, maxx, maxy)))
}
fn highlight_appearance(doc: &mut lopdf::Document, obj: &mut lopdf::Object) {
    let Ok(d) = obj.as_dict_mut() else {
        return;
    };
    let Ok(rect) = d.get(b"Rect").and_then(lopdf::Object::as_array) else {
        return;
    };
    let vals: Vec<f64> = rect.iter().filter_map(|o| o.as_float_f64().ok()).collect();
    if vals.len() != 4 {
        return;
    }
    let Ok(q) = d.get(b"QuadPoints").and_then(lopdf::Object::as_array) else {
        return;
    };
    let quads: Vec<f64> = q.iter().filter_map(|o| o.as_float_f64().ok()).collect();
    let mut content = String::from("q /GS0 gs 1 0.839 0 rg\n");
    for p in quads.chunks_exact(8) {
        content.push_str(&format!(
            "{} {} m {} {} l {} {} l {} {} l h f\n",
            p[0] - vals[0],
            p[1] - vals[1],
            p[2] - vals[0],
            p[3] - vals[1],
            p[6] - vals[0],
            p[7] - vals[1],
            p[4] - vals[0],
            p[5] - vals[1]
        ));
    }
    content.push_str("Q\n");
    let mut gs = lopdf::Dictionary::new();
    gs.set("Type", lopdf::Object::Name(b"ExtGState".to_vec()));
    gs.set("ca", lopdf::Object::Real(0.45));
    gs.set("BM", lopdf::Object::Name(b"Multiply".to_vec()));
    let mut ext = lopdf::Dictionary::new();
    ext.set("GS0", gs);
    let mut resources = lopdf::Dictionary::new();
    resources.set("ExtGState", ext);
    let mut form = lopdf::Dictionary::new();
    form.set("Type", lopdf::Object::Name(b"XObject".to_vec()));
    form.set("Subtype", lopdf::Object::Name(b"Form".to_vec()));
    form.set(
        "BBox",
        pdf_nums(&[0.0, 0.0, vals[2] - vals[0], vals[3] - vals[1]]),
    );
    form.set("Resources", resources);
    let appearance = doc.add_object(lopdf::Stream::new(form, content.into_bytes()));
    let mut ap = lopdf::Dictionary::new();
    ap.set("N", lopdf::Object::Reference(appearance));
    d.set("AP", ap);
}

/// 红色虚线引线的绘制操作符（追加到页面内容流末尾）。
fn line_ops(from: (f64, f64), to: (f64, f64)) -> Vec<u8> {
    format!(
        "0.898 0.224 0.208 RG 1 w [3 2] 0 d {:.2} {:.2} m {:.2} {:.2} l S\n",
        from.0, from.1, to.0, to.1
    )
    .into_bytes()
}

/// 右侧便签图标：画在页面内容流里，是"图形"不是"注释"。
///
/// 早先写成 `/Subtype /Text` 注释，结果 WPS 把它和高亮当成两条批注，
/// 一条批注显示成两个卡片。图形化之后批注面板里只有高亮那一条。
fn note_glyph(x: f64, y: f64) -> Vec<u8> {
    let w = 15.0;
    let h = 11.5;
    let mut s = String::new();
    // 黄底（#FFD600）
    s.push_str(&format!(
        "q 1 0.839 0 rg {x:.2} {y:.2} {w:.2} {h:.2} re f\n"
    ));
    // 三条白色横线，看起来像一张便签
    s.push_str("1 1 1 rg\n");
    s.push_str(&format!("{:.2} {:.2} 9.5 1 re f\n", x + 2.6, y + h - 4.0));
    s.push_str(&format!("{:.2} {:.2} 9.5 1 re f\n", x + 2.6, y + h - 6.2));
    s.push_str(&format!("{:.2} {:.2} 6.0 1 re f\n", x + 2.6, y + h - 8.4));
    s.push_str("Q\n");
    s.into_bytes()
}

/// 文件自带批注的定位键：页号 + /Subtype + /Rect（保留 1 位小数），
/// 和前端 `pdFileAnnotKey()` 生成的字符串逐字一致。
fn annot_drop_key(no: u32, doc: &lopdf::Document, obj: &lopdf::Object) -> Option<String> {
    let dict = match obj {
        lopdf::Object::Reference(id) => doc.get_dictionary(*id).ok()?.clone(),
        lopdf::Object::Dictionary(d) => d.clone(),
        _ => return None,
    };
    let sub = String::from_utf8_lossy(dict.get(b"Subtype").ok()?.as_name().ok()?).to_string();
    let rect_obj = dict.get(b"Rect").ok().cloned()?;
    let rect = match deref_clone(doc, &rect_obj)? {
        lopdf::Object::Array(a) => a,
        _ => return None,
    };
    let mut vals: Vec<f64> = Vec::new();
    for o in rect.iter().take(4) {
        vals.push(o.as_float_f64().ok()?);
    }
    if vals.len() < 4 {
        return None;
    }
    Some(format!(
        "{}|{}|{}",
        no,
        sub,
        vals.iter()
            .map(|v| format!("{v:.1}"))
            .collect::<Vec<_>>()
            .join(",")
    ))
}

fn build_annotated(id: &str, version: Option<u32>) -> Result<Vec<u8>, String> {
    if !id_ok(id) {
        return Err("参数错误：id 不合法".into());
    }
    let doc_meta = load_index().into_iter().find(|d| d.id == id);
    let cur = version.unwrap_or_else(|| doc_meta.as_ref().map(|d| d.current.max(1)).unwrap_or(1));
    if cur == 0
        || doc_meta
            .as_ref()
            .is_some_and(|d| !d.versions.iter().any(|v| v.v == cur))
    {
        return Err("指定版本不存在，未导出其他版本".into());
    }
    let raw =
        std::fs::read(version_path(id, cur)).map_err(|_| "文档不存在或已被删除".to_string())?;
    let sidecar: Value = std::fs::read_to_string(annot_path_v(id, cur))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({}));
    let annots: Vec<ExpAnnot> = sidecar
        .get("annots")
        .cloned()
        .and_then(|v| serde_json::from_value::<Vec<ExpAnnot>>(v).ok())
        .unwrap_or_default();
    // 用户在系统里删掉的文件自带批注：导出时要从每页 /Annots 里摘掉
    let file_drop: Vec<String> = sidecar
        .get("fileDrop")
        .cloned()
        .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
        .unwrap_or_default();
    // No annotations is a valid saved state (e.g. deleting the last sidecar note).
    if annots.is_empty() && file_drop.is_empty() {
        return Ok(raw);
    }
    build_annotated_bytes(id, &raw, &annots, &file_drop)
}
fn build_annotated_bytes(
    id: &str,
    raw: &[u8],
    annots: &[ExpAnnot],
    file_drop: &[String],
) -> Result<Vec<u8>, String> {
    let mut doc = lopdf::Document::load_mem(raw)
        .map_err(|e| format!("解析 PDF 失败：{e}（加密或损坏的文件无法写回批注）"))?;
    let pages = doc.get_pages();

    // Cache inverse viewport transforms; preserve each page's original /Rotate.
    let mut boxes: HashMap<u32, PageGeometry> = HashMap::new();
    for (no, pid) in &pages {
        let rot = page_rotate(&doc, *pid).rem_euclid(360);
        if ![0, 90, 180, 270].contains(&rot) {
            return Err(format!("第 {no} 页旋转角度 {rot} 无效，须为90度的整数倍"));
        }
        boxes.insert(
            *no,
            PageGeometry {
                bounds: page_box(&doc, *pid),
                rotate: rot,
            },
        );
    }

    // 先按 fileDrop 把文件自带的批注从 /Annots 里摘掉（页号 + 类型 + /Rect 定位）
    let mut dropped = 0usize;
    if !file_drop.is_empty() {
        for (no, pid) in &pages {
            let cur = doc
                .get_dictionary(*pid)
                .ok()
                .and_then(|d| d.get(b"Annots").ok().cloned());
            let arr = match cur {
                Some(lopdf::Object::Array(a)) => a,
                Some(lopdf::Object::Reference(rid)) => match doc.get_object(rid) {
                    Ok(lopdf::Object::Array(a)) => a.clone(),
                    _ => continue,
                },
                _ => continue,
            };
            let mut kept: Vec<lopdf::Object> = Vec::with_capacity(arr.len());
            for o in arr {
                let k = annot_drop_key(*no, &doc, &o);
                match k {
                    Some(key) if file_drop.contains(&key) => dropped += 1,
                    _ => kept.push(o),
                }
            }
            if let Ok(d) = doc.get_dictionary_mut(*pid) {
                d.set("Annots", lopdf::Object::Array(kept));
            }
        }
    }

    // 逐条批注生成注解对象：高亮 + 红色虚线引线 + 右侧便签。
    // 按页、按自上而下顺序处理，方便给便签做纵向避让（同一高度不会叠在一起）。
    let mut order: Vec<usize> = (0..annots.len()).collect();
    order.sort_by(|&i, &j| {
        let a = &annots[i];
        let b = &annots[j];
        a.page.cmp(&b.page).then_with(|| {
            let ay = a.rects.first().map(|r| r.y).unwrap_or(0.0);
            let by = b.rects.first().map(|r| r.y).unwrap_or(0.0);
            ay.partial_cmp(&by).unwrap_or(std::cmp::Ordering::Equal)
        })
    });

    let mut by_page: HashMap<u32, Vec<lopdf::ObjectId>> = HashMap::new();
    // 每页已占用的便签底边 y，避免重叠
    let mut used_note_y: HashMap<u32, Vec<f64>> = HashMap::new();
    // 每页要画的引线（内容流操作符），最后一次性追加到页面
    let mut page_ops: HashMap<u32, Vec<u8>> = HashMap::new();
    // Decorations are drawn in the rotated viewport and transformed with the same matrix.
    let mut total = 0usize;
    for &i in &order {
        let a = &annots[i];
        let Some(b) = boxes.get(&a.page).copied() else {
            continue;
        };
        let nm = if a.id.is_empty() {
            format!("pd-{}-{}", id, i + 1)
        } else {
            format!("pd-{}-{}", id, a.id)
        };
        let Some((mut hl, _)) = highlight_dict(a, b, &nm) else {
            continue;
        };
        highlight_appearance(&mut doc, &mut hl);
        let hl_id = doc.add_object(hl);
        by_page.entry(a.page).or_default().push(hl_id);
        total += 1;

        // 便签贴在页面右边缘；高亮本身已顶到右边时退到高亮右侧，再放不下就不画引线。
        let (x1, y1) = b.size();
        let y0 = 0.0;
        let maxx = a.rects.iter().map(|r| (r.x + r.w) * x1).fold(0.0, f64::max);
        let miny = a
            .rects
            .iter()
            .map(|r| (1.0 - r.y - r.h) * y1)
            .fold(f64::MAX, f64::min);
        let maxy = a.rects.iter().map(|r| (1.0 - r.y) * y1).fold(0.0, f64::max);
        let size = 18.0;
        let nx = (x1 - size - 6.0).max(maxx + 12.0);
        if nx + size > x1 - 1.0 {
            continue;
        }
        let mut ny = (miny + maxy) / 2.0 - size / 2.0;
        {
            let occ = used_note_y.entry(a.page).or_default();
            let mut guard = 0;
            while occ.iter().any(|v| (v - ny).abs() < size + 4.0) && guard < 400 {
                ny -= size + 4.0;
                guard += 1;
            }
            if ny < y0 + 6.0 {
                ny = y0 + 6.0;
            }
            occ.push(ny);
        }
        let mid = (miny + maxy) / 2.0;
        {
            let buf = page_ops.entry(a.page).or_insert_with(|| {
                let m = b.matrix();
                format!(
                    "q\n{} {} {} {} {} {} cm\n",
                    m[0], m[1], m[2], m[3], m[4], m[5]
                )
                .into_bytes()
            });
            buf.extend(line_ops((maxx + 1.5, mid), (nx, ny + size / 2.0)));
            // 便签图标压在线端上，看起来是线连到便签
            buf.extend(note_glyph(nx - 1.0, ny + size / 2.0 - 5.75));
        }
    }
    if total == 0 && dropped == 0 {
        if annots.is_empty() {
            // Empty snapshots and already-applied deletion lists are exportable.
            // Returning the original byte stream also avoids a needless PDF rewrite.
            return Ok(raw.to_vec());
        }
        return Err("批注里没有可用的位置信息（rects 为空），无法写回 PDF".into());
    }

    // 挂到每页 /Annots
    for (no, ids) in by_page {
        let Some(pid) = pages.get(&no).copied() else {
            continue;
        };
        let cur = doc
            .get_dictionary(pid)
            .ok()
            .and_then(|d| d.get(b"Annots").ok().cloned());
        let mut arr = match cur {
            Some(lopdf::Object::Array(a)) => a,
            Some(lopdf::Object::Reference(rid)) => match doc.get_object(rid) {
                Ok(lopdf::Object::Array(a)) => a.clone(),
                _ => Vec::new(),
            },
            _ => Vec::new(),
        };
        arr.extend(ids.into_iter().map(lopdf::Object::Reference));
        if let Ok(d) = doc.get_dictionary_mut(pid) {
            d.set("Annots", lopdf::Object::Array(arr));
        }
    }

    // 引线追加到页面内容流末尾（画在正文之上）
    for (no, mut ops) in page_ops {
        ops.extend(b"Q\n");
        if let Some(pid) = pages.get(&no).copied() {
            let old = doc
                .get_dictionary(pid)
                .ok()
                .and_then(|d| d.get(b"Contents").ok().cloned());
            let mut contents = match old {
                Some(lopdf::Object::Array(a)) => a,
                Some(lopdf::Object::Reference(r)) => match doc.get_object(r) {
                    Ok(lopdf::Object::Array(a)) => a.clone(),
                    _ => vec![lopdf::Object::Reference(r)],
                },
                Some(other) => vec![other],
                None => vec![],
            };
            // Isolate original streams instead of guessing their remaining graphics state.
            let before = doc.add_object(lopdf::Stream::new(
                lopdf::Dictionary::new(),
                b"q\n".to_vec(),
            ));
            let after = doc.add_object(lopdf::Stream::new(
                lopdf::Dictionary::new(),
                [b"\nQ\n".as_slice(), ops.as_slice()].concat(),
            ));
            contents.insert(0, lopdf::Object::Reference(before));
            contents.push(lopdf::Object::Reference(after));
            if let Ok(page) = doc.get_dictionary_mut(pid) {
                page.set("Contents", lopdf::Object::Array(contents));
            }
        }
    }

    let mut out: Vec<u8> = Vec::with_capacity(raw.len() + 8192);
    doc.save_to(&mut out)
        .map_err(|e| format!("生成 PDF 失败：{e}"))?;
    Ok(out)
}

/// percent-encode（只用于 Content-Disposition 里的中文文件名）。
fn pct(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(b) {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// 导出「带批注的 PDF」：WPS / Adobe 打开即见高亮，无需导入。
pub async fn export_annotated(
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let version = match q.get("v") {
        Some(v) => match v.parse::<u32>() {
            Ok(n) if n > 0 => Some(n),
            _ => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"success":false,"message":"导出版本号不合法"})),
                )
                    .into_response()
            }
        },
        None => None,
    };
    let doc = load_index().into_iter().find(|d| d.id == id);
    if doc.as_ref().map(|d| kind_of(d) == "docx").unwrap_or(false) {
        // Word 的批注写在 docx 里，导出成 PDF 是另一条链路，这里先明确不支持
        return (StatusCode::BAD_REQUEST, "Word 文档暂不支持导出带批注的 PDF").into_response();
    }
    let name = doc
        .map(|d| d.name)
        .unwrap_or_else(|| "未命名.pdf".to_string());
    match build_annotated(&id, version) {
        Ok(bytes) => {
            let stem = name.trim_end_matches(".pdf").trim_end_matches(".PDF");
            let fname = format!("{stem}-带批注.pdf");
            let mut res = (StatusCode::OK, bytes).into_response();
            res.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            res.headers_mut().insert(
                header::HeaderName::from_static("x-content-type-options"),
                HeaderValue::from_static("nosniff"),
            );
            res.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/pdf"),
            );
            if let Ok(v) = HeaderValue::from_str(&format!(
                "attachment; filename=\"annotated.pdf\"; filename*=UTF-8''{}",
                pct(&fname)
            )) {
                res.headers_mut().insert(header::CONTENT_DISPOSITION, v);
            }
            res
        }
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": msg })),
        )
            .into_response(),
    }
}

#[cfg(test)]
#[path = "pdf_revision_tests.rs"]
mod pdf_revision_tests;

#[cfg(test)]
#[path = "pdf_export_tests.rs"]
mod pdf_export_tests;

// ---------------- 模块 ----------------

pub struct PdfModule;

impl PdfModule {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl WorkModule for PdfModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "pdf".into(),
            title: "PDF 批注".into(),
            description:
                "仿 WPS 的原位审阅：PDF 划词高亮、贴批注；Word 直接改字留修订（删除线 / 下划线），\
                          也能选中文字加批注。批注和修订统一列在右侧审阅栏，可按关键字筛选，\
                          多版本还能左右比对，导出的文件在 WPS 里显示一致。"
                    .into(),
            icon: "doc".into(),
            version: "0.1.0".into(),
            inputs: vec![],
            has_demo: true,
            subtitle: Some("PDF & Word Review".into()),
            category: Some("文档处理".into()),
            icon_bg: Some("orange".into()),
            meta_left: Some("本地保存，批注不进原文件".into()),
            meta_right: None,
            status_dot: Some(true),
        }
    }

    async fn run(&self, _input: Value, _ctx: &ModuleContext) -> Result<Value, ModuleError> {
        let list = load_index();
        let annots: u64 = list.iter().map(|d| d.annots).sum();
        Ok(json!({
            "files": list.len(),
            "annots": annots,
            "dir": data_dir().display().to_string(),
        }))
    }
}
