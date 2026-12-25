//! Read Excel attachments from a selected IMAP folder without changing mail flags.
use super::{active_account, fetch_envelopes, imap_session, Account};
use crate::error::ApiResponse;
use axum::{
    extract::ConnectInfo,
    http::{header, HeaderMap, HeaderValue},
    response::IntoResponse,
    Json,
};
use calamine::{Data, DataRef, Reader, SheetType, Xls, XlsOptions, Xlsb, Xlsx};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    io::Cursor,
    net::SocketAddr,
};
use tokio::sync::Semaphore;

const MAX_MAIL: u64 = 48 * 1024 * 1024;
const MAX_FILE: usize = 32 * 1024 * 1024;
const MAX_EXPANDED: u64 = 96 * 1024 * 1024;
const MAX_CELLS: usize = 500_000;
const MAX_TEXT: usize = 24 * 1024 * 1024;
const MAX_ISSUES: usize = 100;
static SCAN: Semaphore = Semaphore::const_new(1);

#[derive(Deserialize)]
pub struct CollectRequest {
    account: String,
    #[serde(default)]
    folder: Option<String>,
    #[serde(default = "default_descendants")]
    include_descendants: bool,
}
fn default_descendants() -> bool {
    true
}

// Router has permissive CORS for legacy modules. Do not expose Excel contents through it.
fn from_local_page(peer: SocketAddr, headers: &HeaderMap) -> bool {
    if !peer.ip().is_loopback() {
        return false;
    }
    let Some(host) = headers.get("host").and_then(|h| h.to_str().ok()) else {
        return false;
    };
    let Ok(authority) = host.parse::<axum::http::uri::Authority>() else {
        return false;
    };
    if !matches!(
        authority.host().to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "[::1]"
    ) {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(&format!("http://{authority}")) else {
        return false;
    };
    headers
        .get("origin")
        .is_none_or(|origin| origin == url.origin().ascii_serialization().as_str())
        && headers
            .get("sec-fetch-site")
            .is_none_or(|site| site == "same-origin")
}

pub async fn collect_data(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<CollectRequest>,
) -> impl IntoResponse {
    let response = collect_request(peer, &headers, req).await;
    (
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        response,
    )
}

async fn collect_request(
    peer: SocketAddr,
    headers: &HeaderMap,
    req: CollectRequest,
) -> Json<ApiResponse<Collection>> {
    if !from_local_page(peer, headers) {
        return ApiResponse::fail("请在本机飞鹰服务管理端页面使用数据收集");
    }
    let Some(acc) = active_account() else {
        return ApiResponse::fail("先登录邮箱");
    };
    if acc.id != req.account {
        return ApiResponse::fail("邮箱账号已切换，请刷新后重试");
    }
    if acc.password.is_empty() {
        return ApiResponse::fail("密码没保存，请重新登录");
    }
    let Ok(permit) = SCAN.try_acquire() else {
        return ApiResponse::fail("已有数据收集在运行，请稍后重试");
    };
    let folder = req
        .folder
        .filter(|f| !f.is_empty())
        .unwrap_or_else(|| "INBOX".to_string());
    match tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if req.include_descendants {
            scan_subtree(&acc, &folder)
        } else {
            scan_folder(&acc, &folder)
        }
    })
    .await
    {
        Ok(Ok(mut result)) => {
            result.file_scan_version = 2;
            result.table_scan_version = 1;
            result.table_match_version = 1;
            ApiResponse::ok(result)
        }
        Ok(Err(error)) => ApiResponse::fail(error),
        Err(_) => ApiResponse::fail("数据收集线程异常，请重试"),
    }
}

#[derive(Default, Serialize)]
pub struct Collection {
    file_scan_version: u8,
    scope: Vec<FolderScan>,
    attachment_count: usize,
    attachments: Vec<AttachmentScan>,
    #[serde(skip)]
    current_folder: String,
    matching_mail: usize,
    excel_files: usize,
    parsed_files: usize,
    issue_count: usize,
    issues: Vec<Issue>,
    sources: Vec<Source>,
    sn: Table,
    shipping: Table,
    tables: Table,
    body_tables: Vec<BodyTable>,
    table_scan_version: u8,
    table_match_version: u8,
    #[serde(skip)]
    budget: Budget,
}

#[derive(Serialize)]
struct BodyTable {
    folder: String,
    uid: u32,
    subject: String,
    sent_at: String,
    html: String,
}
#[derive(Serialize)]
struct FolderScan {
    folder: String,
    selectable: bool,
    scanned_mail: usize,
    status: String,
}
#[derive(Serialize)]
struct AttachmentScan {
    folder: String,
    uid: u32,
    subject: String,
    file: String,
    inline: bool,
    status: String,
    message: String,
}
#[derive(Serialize)]
struct Issue {
    folder: String,
    uid: u32,
    subject: String,
    file: String,
    message: String,
}

#[derive(Serialize)]
struct Source {
    folder: String,
    uid: u32,
    subject: String,
    sent_at: String,
    file: String,
    sheet: String,
    delivery_table: bool,
    fields: Vec<String>,
}

#[derive(Default, Serialize)]
struct Table {
    fields: Vec<String>,
    rows: Vec<Row>,
    #[serde(skip)]
    columns: HashMap<Column, usize>,
}

#[derive(Serialize)]
struct Row {
    source: usize,
    line: u32,
    cells: Vec<(usize, String)>,
}

// Occurrence keeps duplicate headers separate. Columns without labels only merge by position.
#[derive(PartialEq, Eq, Hash)]
enum Column {
    Named(String, usize),
    Unnamed(u32),
}

#[derive(Clone, Copy, Default)]
struct Budget {
    cells: usize,
    text: usize,
}
impl Budget {
    fn add(&mut self, text: &str) -> Result<(), String> {
        self.cells += 1;
        self.text += text.len();
        if self.cells > MAX_CELLS || self.text > MAX_TEXT {
            return Err("数据量超过单次收集上限，未纳入此附件；可缩小文件夹范围后重试".into());
        }
        Ok(())
    }
}

impl Collection {
    fn issue(&mut self, uid: u32, subject: &str, file: &str, message: impl Into<String>) {
        self.issue_count += 1;
        if self.issues.len() < MAX_ISSUES {
            self.issues.push(Issue {
                folder: self.current_folder.clone(),
                uid,
                subject: subject.into(),
                file: file.into(),
                message: message.into(),
            });
        }
    }
}

fn scan_subtree(account: &Account, root: &str) -> Result<Collection, String> {
    let mut session = imap_session(account, &account.password)?;
    let tree = super::selected_folder_tree(&mut session, &[root.into()])?;
    scan_tree_with(&mut session, &tree)
}
fn scan_tree_with<T: std::io::Read + std::io::Write>(
    session: &mut imap::Session<T>,
    tree: &[serde_json::Value],
) -> Result<Collection, String> {
    let mut result = Collection::default();
    for node in tree {
        let folder = node["name"].as_str().ok_or("目录缺少路径，未收集")?;
        result.current_folder = folder.into();
        let selectable = node["selectable"] != false;
        let before = result.matching_mail;
        let status = if !selectable {
            "container".to_string()
        } else {
            match scan_session(session, folder, &mut result) {
                Ok(()) => "scanned".into(),
                Err(e) => {
                    result.issue(0, "", "", e);
                    "failed".into()
                }
            }
        };
        result.scope.push(FolderScan {
            folder: folder.into(),
            selectable,
            scanned_mail: result.matching_mail - before,
            status,
        });
    }
    let _ = session.logout();
    Ok(result)
}
fn scan_folder(account: &Account, folder: &str) -> Result<Collection, String> {
    let mut session = imap_session(account, &account.password)?;
    let mut result = Collection {
        current_folder: folder.into(),
        ..Default::default()
    };
    scan_session(&mut session, folder, &mut result)?;
    result.scope.push(FolderScan {
        folder: folder.into(),
        selectable: true,
        scanned_mail: result.matching_mail,
        status: "scanned".into(),
    });
    let _ = session.logout();
    Ok(result)
}
fn scan_session<T: std::io::Read + std::io::Write>(
    session: &mut imap::Session<T>,
    folder: &str,
    result: &mut Collection,
) -> Result<(), String> {
    session
        .examine(folder)
        .map_err(|e| format!("只读打开文件夹「{folder}」失败：{}", super::imap_error(e)))?;
    let mut uids: Vec<_> = session
        .uid_search("ALL")
        .map_err(|e| format!("扫描文件夹「{folder}」失败：{e}"))?
        .into_iter()
        .collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    for chunk in uids.chunks(100) {
        let uid_set = chunk
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let mut envelopes = match fetch_envelopes(session, &uid_set) {
            Ok(v) => v,
            Err(e) => {
                result.issue(
                    chunk[0],
                    "",
                    "",
                    format!("有一批邮件未能扫描（{} 封）：{e}", chunk.len()),
                );
                continue;
            }
        };
        if envelopes.len() < chunk.len() {
            result.issue(
                chunk[0],
                "",
                "",
                format!(
                    "服务器未返回 {} 封邮件的信封，可能已移走",
                    chunk.len() - envelopes.len()
                ),
            );
        }
        envelopes.sort_unstable_by_key(|e| std::cmp::Reverse(e["uid"].as_u64()));
        for e in envelopes {
            let Some(uid) = e["uid"].as_u64().and_then(|n| u32::try_from(n).ok()) else {
                continue;
            };
            result.matching_mail += 1;
            let subject = e["subject"].as_str().unwrap_or_default();
            if e["size"].as_u64().unwrap_or_default() > MAX_MAIL {
                result.issue(uid, subject, "", "邮件超过 48 MiB，未读取附件");
                continue;
            }
            // Request a bounded literal even when the server did not send RFC822.SIZE.
            let fetch = format!("(UID BODY.PEEK[]<0.{}>)", MAX_MAIL + 1);
            match session.uid_fetch(uid.to_string(), fetch) {
                Ok(fetched) => match fetched
                    .iter()
                    .find(|f| f.uid == Some(uid))
                    .and_then(|f| f.body())
                {
                    Some(raw) if raw.len() as u64 <= MAX_MAIL => {
                        let envelope_date = e["date"].as_str().unwrap_or_default();
                        collect_message(result, uid, subject, envelope_date, raw)
                    }
                    Some(_) => result.issue(uid, subject, "", "邮件超过 48 MiB，未读取附件"),
                    None => result.issue(uid, subject, "", "服务器未返回邮件正文，可能已移走"),
                },
                Err(e) => result.issue(uid, subject, "", format!("读取邮件附件失败：{e}")),
            }
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Excel {
    Xls,
    Xlsx,
    Xlsb,
}
impl Excel {
    fn detect(name: &str, part: &mail_parser::MessagePart<'_>) -> Option<Self> {
        match name
            .rsplit_once('.')
            .map(|(_, ext)| ext.to_ascii_lowercase())
            .as_deref()
        {
            Some("xls") => return Some(Self::Xls),
            Some("xlsx" | "xlsm" | "xltx" | "xltm") => return Some(Self::Xlsx),
            Some("xlsb") => return Some(Self::Xlsb),
            _ => {}
        }
        match part
            .content_type()?
            .subtype()?
            .to_ascii_lowercase()
            .as_str()
        {
            "vnd.ms-excel" => Some(Self::Xls),
            "vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            | "vnd.openxmlformats-officedocument.spreadsheetml.template"
            | "vnd.ms-excel.template.macroenabled.12"
            | "vnd.ms-excel.sheet.macroenabled.12" => Some(Self::Xlsx),
            "vnd.ms-excel.sheet.binary.macroenabled.12" => Some(Self::Xlsb),
            _ => None,
        }
    }
}

fn collect_message(
    result: &mut Collection,
    uid: u32,
    subject: &str,
    envelope_date: &str,
    raw: &[u8],
) {
    let Some(mail) = mail_parser::MessageParser::new().parse(raw) else {
        result.issue(uid, subject, "", "无法解析邮件格式");
        return;
    };
    // Use the sender's Date header, not the receipt time or scan time.
    let sent_at = mail
        .date()
        .and_then(|date| chrono::DateTime::from_timestamp(date.to_timestamp(), 0))
        .or_else(|| {
            chrono::DateTime::parse_from_rfc2822(envelope_date.trim())
                .ok()
                .map(|date| date.to_utc())
        })
        .map(|date| {
            date.with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M")
                .to_string()
        })
        .unwrap_or_default();
    for index in 0..mail.html_body().len() {
        if let Some(html) = mail.body_html(index) {
            if html.to_ascii_lowercase().contains("<table") {
                if let Err(e) = result.budget.add(&html) {
                    result.issue(uid, subject, "正文表格", e);
                } else {
                    result.body_tables.push(BodyTable {
                        folder: result.current_folder.clone(),
                        uid,
                        subject: subject.into(),
                        sent_at: sent_at.clone(),
                        html: html.into_owned(),
                    });
                }
            }
        }
    }
    for (index, part) in super::mail_file_parts(&mail).into_iter().enumerate() {
        let name = part.attachment_name().unwrap_or("未命名附件");
        result.attachment_count += 1;
        result.attachments.push(AttachmentScan {
            folder: result.current_folder.clone(),
            uid,
            subject: subject.into(),
            file: name.into(),
            inline: part.is_inline(),
            status: "scanning".into(),
            message: String::new(),
        });
        let scan = result.attachments.len() - 1;
        let Some(format) = Excel::detect(name.trim(), &part) else {
            result.attachments[scan].status = "unsupported".into();
            result.attachments[scan].message = format!(
                "已扫描第 {} 个附件，非支持的 Excel 格式，不纳入 SN/发货汇总",
                index + 1
            );
            continue;
        };
        result.excel_files += 1;
        if part.decoded_len() > MAX_FILE {
            let message = "附件超过 32 MiB，未收集";
            result.attachments[scan].status = "failed".into();
            result.attachments[scan].message = message.into();
            result.issue(uid, subject, name, message);
            continue;
        }
        let (bytes, problems) = part.decoded_checked();
        if !problems.is_empty() || bytes.len() > MAX_FILE {
            let message = "附件编码损坏或超过 32 MiB，未收集";
            result.attachments[scan].status = "failed".into();
            result.attachments[scan].message = message.into();
            result.issue(uid, subject, name, message);
            continue;
        }
        let mut budget = result.budget;
        match parse_workbook(format, &bytes, &mut budget) {
            Ok(sheets) if !sheets.is_empty() => {
                result.budget = budget;
                result.parsed_files += 1;
                // Classify the whole workbook; keep companion sheets in the same tab.
                let is_sn = sheets.iter().any(Sheet::has_sn);
                result.attachments[scan].status = "parsed".into();
                result.attachments[scan].message = format!(
                    "成功读取 {} 个工作表，归入{}",
                    sheets.len(),
                    if is_sn {
                        "SN 汇总表"
                    } else {
                        "发货清单总表"
                    }
                );
                let table = if is_sn {
                    &mut result.sn
                } else {
                    &mut result.shipping
                };
                for sheet in sheets {
                    let id = result.sources.len();
                    result.sources.push(Source {
                        folder: result.current_folder.clone(),
                        uid,
                        subject: subject.into(),
                        sent_at: sent_at.clone(),
                        file: name.into(),
                        sheet: sheet.name.clone(),
                        delivery_table: sheet.delivery_header().is_some(),
                        fields: sheet
                            .rows
                            .get(&sheet.delivery_header().unwrap_or(sheet.header))
                            .map(|cells| cells.values().cloned().collect())
                            .unwrap_or_default(),
                    });
                    let mut all = sheet.clone();
                    if let Some(header) = all.delivery_header() {
                        all.header = header;
                        all.rows.retain(|row, _| *row >= header);
                    }
                    result.tables.append(id, all);
                    table.append(id, sheet);
                }
            }
            Ok(_) => {
                result.parsed_files += 1;
                result.attachments[scan].status = "empty".into();
                result.attachments[scan].message = "Excel 可读，但没有非空工作表数据".into();
            }
            Err(e) => {
                result.attachments[scan].status = "failed".into();
                result.attachments[scan].message = e.clone();
                result.issue(uid, subject, name, e);
            }
        }
    }
}

type SheetRows = BTreeMap<u32, BTreeMap<u32, String>>;
#[derive(Clone)]
struct Sheet {
    name: String,
    rows: SheetRows,
    header: u32,
}

fn add_cell(
    rows: &mut SheetRows,
    pos: (u32, u32),
    text: String,
    budget: &mut Budget,
) -> Result<(), String> {
    if !text.is_empty() {
        budget.add(&text)?;
        rows.entry(pos.0).or_default().insert(pos.1, text);
    }
    Ok(())
}

fn date_text(value: &calamine::ExcelDateTime) -> String {
    if value.is_duration() {
        return value
            .as_duration()
            .map(|d| d.to_string())
            .unwrap_or_else(|| value.to_string());
    }
    value
        .as_datetime()
        .map(|d| {
            if d.time() == chrono::NaiveTime::MIN {
                d.date().to_string()
            } else {
                d.to_string()
            }
        })
        .unwrap_or_else(|| value.to_string())
}

fn cell_text(value: &DataRef<'_>) -> String {
    match value {
        DataRef::Empty => String::new(),
        DataRef::String(s) | DataRef::DateTimeIso(s) | DataRef::DurationIso(s) => s.clone(),
        DataRef::SharedString(s) => (*s).into(),
        DataRef::Int(n) => n.to_string(),
        DataRef::Float(n) => n.to_string(),
        DataRef::Bool(n) => if *n { "TRUE" } else { "FALSE" }.into(),
        DataRef::Error(e) => e.to_string(),
        DataRef::DateTime(d) => date_text(d),
    }
}

fn excel_error(e: impl std::fmt::Display) -> String {
    format!("无法读取 Excel：{e}")
}

fn verify_archive_size(bytes: &[u8]) -> Result<(), String> {
    use std::io::Read;
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(excel_error)?;
    if archive.len() > 10_000
        || archive
            .decompressed_size()
            .is_some_and(|n| n > MAX_EXPANDED as u128)
    {
        return Err("Excel 解压后的内容过大，未收集".into());
    }
    // Data-descriptor archives report None even when perfectly valid. Stream all
    // members through a byte budget instead of treating unknown as oversized.
    let mut expanded = 0u64;
    let mut buffer = [0u8; 32 * 1024];
    for index in 0..archive.len() {
        let member = archive.by_index(index).map_err(excel_error)?;
        if member.size() > MAX_EXPANDED - expanded {
            return Err("Excel 解压后的内容过大，未收集".into());
        }
        let mut limited = member.take(MAX_EXPANDED - expanded + 1);
        loop {
            let n = limited.read(&mut buffer).map_err(excel_error)?;
            if n == 0 {
                break;
            }
            expanded += n as u64;
            if expanded > MAX_EXPANDED {
                return Err("Excel 解压后的内容过大，未收集".into());
            }
        }
    }
    Ok(())
}

fn parse_workbook(format: Excel, bytes: &[u8], budget: &mut Budget) -> Result<Vec<Sheet>, String> {
    if !matches!(format, Excel::Xls) {
        verify_archive_size(bytes)?;
    }
    let mut out = Vec::new();
    match format {
        Excel::Xls => {
            let mut options = XlsOptions::default();
            options.max_cells = MAX_CELLS;
            let mut book =
                Xls::new_with_options(Cursor::new(bytes), options).map_err(excel_error)?;
            for name in worksheet_names(&book) {
                let mut rows = SheetRows::new();
                let data = book.worksheet_range(&name).map_err(excel_error)?;
                let (r0, c0) = data.start().unwrap_or_default();
                for (r, c, v) in data.used_cells() {
                    let text = match v {
                        Data::DateTime(d) => date_text(d),
                        Data::Bool(v) => if *v { "TRUE" } else { "FALSE" }.into(),
                        _ => v.to_string(),
                    };
                    add_cell(&mut rows, (r0 + r as u32, c0 + c as u32), text, budget)?;
                }
                let formulas = book.worksheet_formula(&name).map_err(excel_error)?;
                let (r0, c0) = formulas.start().unwrap_or_default();
                for (r, c, f) in formulas.used_cells() {
                    let pos = (r0 + r as u32, c0 + c as u32);
                    if data.get_value(pos).is_none_or(|v| matches!(v, Data::Empty)) {
                        add_cell(&mut rows, pos, format!("={f}"), budget)?;
                    }
                }
                if let Some(sheet) = Sheet::new(name, rows) {
                    out.push(sheet);
                }
            }
        }
        Excel::Xlsx => {
            let mut book = Xlsx::new(Cursor::new(bytes)).map_err(excel_error)?;
            for name in worksheet_names(&book) {
                let mut rows = SheetRows::new();
                let mut reader = book.worksheet_cells_reader(&name).map_err(excel_error)?;
                while let Some(cell) = reader.next_cell_with_formula().map_err(excel_error)? {
                    let text = if matches!(cell.value, DataRef::Empty) {
                        cell.formula
                            .filter(|s| !s.is_empty())
                            .map(|f| format!("={f}"))
                            .unwrap_or_default()
                    } else {
                        cell_text(&cell.value)
                    };
                    add_cell(&mut rows, cell.pos, text, budget)?;
                }
                if let Some(sheet) = Sheet::new(name, rows) {
                    out.push(sheet);
                }
            }
        }
        Excel::Xlsb => {
            let mut book = Xlsb::new(Cursor::new(bytes)).map_err(excel_error)?;
            for name in worksheet_names(&book) {
                let mut rows = SheetRows::new();
                let mut reader = book.worksheet_cells_reader(&name).map_err(excel_error)?;
                while let Some(cell) = reader.next_cell().map_err(excel_error)? {
                    add_cell(
                        &mut rows,
                        cell.get_position(),
                        cell_text(cell.get_value()),
                        budget,
                    )?;
                }
                if let Some(sheet) = Sheet::new(name, rows) {
                    out.push(sheet);
                }
            }
        }
    }
    Ok(out)
}

fn worksheet_names<R: std::io::Read + std::io::Seek>(book: &impl Reader<R>) -> Vec<String> {
    book.sheets_metadata()
        .iter()
        .filter(|s| s.typ == SheetType::WorkSheet)
        .map(|s| s.name.clone())
        .collect()
}

fn label_key(label: &str) -> String {
    label
        .chars()
        .map(|ch| match ch {
            '\u{3000}' => ' ',
            '\u{ff01}'..='\u{ff5e}' => char::from_u32(ch as u32 - 0xfee0).unwrap_or(ch),
            _ => ch,
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn is_sn_field(s: &str) -> bool {
    let normalized = label_key(s);
    let label: String = normalized.chars().filter(|c| c.is_alphanumeric()).collect();
    matches!(
        label.as_str(),
        "sn" | "sn码"
            | "sn号"
            | "sn编码"
            | "sn序列号"
            | "snno"
            | "sncode"
            | "snnumber"
            | "序列号"
            | "产品序列号"
            | "设备序列号"
            | "机器序列号"
            | "整机序列号"
            | "产品sn"
            | "设备sn"
            | "机器sn"
            | "整机sn"
            | "serial"
            | "serialno"
            | "serialnum"
            | "serialnumber"
            | "序列号sn"
            | "序列号serialnumber"
    )
}

impl Sheet {
    fn delivery_header(&self) -> Option<u32> {
        self.rows
            .iter()
            .find(|(_, cells)| {
                cells.values().any(|value| {
                    value
                        .chars()
                        .filter(|c| !c.is_whitespace())
                        .collect::<String>()
                        == "送货单号"
                })
            })
            .map(|(r, _)| *r)
    }
    fn new(name: String, rows: SheetRows) -> Option<Self> {
        // Look for a populated SN column near the top (title/notes may precede it).
        // Preserve those preceding rows; only the identified header row becomes fields.
        let mut candidates = rows.iter();
        let (&first, first_row) = candidates.next()?;
        if let Some((&header, _)) = rows
            .iter()
            .take(20)
            .find(|(idx, row)| Self::row_has_sn(&rows, **idx, row))
        {
            return Some(Self { name, rows, header });
        }
        let mut header = first;
        let single = first_row
            .values()
            .next()
            .map(String::as_str)
            .unwrap_or_default();
        if first_row.len() == 1 && !is_sn_field(single) {
            if let Some((&idx, row)) = candidates.next() {
                if row.len() > 1
                    && row.values().all(|v| {
                        v.chars().any(char::is_alphabetic)
                            && !v.chars().any(|ch| ch.is_ascii_digit())
                    })
                {
                    header = idx;
                }
            }
        }
        debug_assert!(header >= first);
        Some(Self { name, rows, header })
    }

    fn has_sn(&self) -> bool {
        Self::row_has_sn(&self.rows, self.header, &self.rows[&self.header])
    }

    fn row_has_sn(rows: &SheetRows, header: u32, fields: &BTreeMap<u32, String>) -> bool {
        fields
            .iter()
            .filter(|(_, name)| is_sn_field(name))
            .any(|(col, label)| {
                rows.range(header.saturating_add(1)..).any(|(_, row)| {
                    row.get(col).is_some_and(|value| {
                        let v = value.trim();
                        !v.is_empty()
                            && !is_sn_field(v)
                            && label_key(v) != label_key(label)
                            && !matches!(
                                v.to_ascii_lowercase().as_str(),
                                "-" | "—" | "n/a" | "na" | "无" | "不适用"
                            )
                            && !v.starts_with(['#', '='])
                    })
                })
            })
    }
}

impl Table {
    fn append(&mut self, source: usize, mut sheet: Sheet) {
        let header = sheet.rows.remove(&sheet.header).unwrap_or_default();
        let mut cols = header
            .keys()
            .copied()
            .chain(sheet.rows.values().flat_map(|row| row.keys().copied()))
            .collect::<Vec<_>>();
        cols.sort_unstable();
        cols.dedup();
        let mut occurrences = HashMap::new();
        let mut mapping = HashMap::new();
        for col in cols {
            let label = header.get(&col).map(String::as_str).unwrap_or_default();
            let norm = label_key(label);
            let key = if norm.is_empty() {
                Column::Unnamed(col)
            } else {
                let index = occurrences.entry(norm.clone()).or_insert(0usize);
                *index += 1;
                Column::Named(norm, *index)
            };
            let global = *self.columns.entry(key).or_insert_with(|| {
                let id = self.fields.len();
                self.fields.push(if label.trim().is_empty() {
                    format!("未命名列 {}", col + 1)
                } else {
                    label.into()
                });
                id
            });
            mapping.insert(col, global);
        }
        self.rows
            .extend(sheet.rows.into_iter().map(|(line, cells)| {
                Row {
                    source,
                    line: line + 1,
                    cells: cells
                        .into_iter()
                        .map(|(col, val)| (mapping[&col], val))
                        .collect(),
                }
            }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delivery_header_is_exact_and_original_table_unchanged() {
        let source = sheet(&[
            (0, 0, "说明"),
            (25, 0, "送货单号"),
            (25, 1, "备注"),
            (26, 0, "000001"),
            (26, 1, "  原值  "),
        ]);
        assert_eq!(source.delivery_header(), Some(25));
        let mut all = source.clone();
        let header = all.delivery_header().unwrap();
        all.header = header;
        all.rows.retain(|r, _| *r >= header);
        let mut table = Table::default();
        table.append(0, all);
        assert_eq!(table.fields[0], "送货单号");
        assert_eq!(table.rows.len(), 1);
        assert_eq!(table.rows[0].cells[0].1, "000001");
        assert!(source.rows.contains_key(&0));
        let other = sheet(&[(0, 0, "运单号"), (1, 0, "000002")]);
        assert_eq!(other.delivery_header(), None);
    }
    #[test]
    fn body_tables_retained_without_attachment_or_seen_changes() {
        let raw=b"From: fixture@example.invalid\r\nContent-Type: text/html; charset=utf-8\r\nMIME-Version: 1.0\r\n\r\n<table><tr><th>Code</th></tr><tr><td>00001</td></tr></table>";
        let mut result = Collection::default();
        result.current_folder = "Root/Child".into();
        collect_message(&mut result, 1, "table", "", raw);
        assert_eq!(result.body_tables.len(), 1);
        assert_eq!(result.body_tables[0].folder, "Root/Child");
        assert!(result.body_tables[0].html.contains("00001"));
        assert_eq!(result.attachment_count, 0);
    }
    #[test]
    fn all_tables_preserve_both_classifications_and_extra_fields() {
        let sheet = sheet(&[
            (0, 0, "SN码"),
            (0, 1, "额外字段"),
            (1, 0, "000001"),
            (1, 1, "  原值  "),
        ]);
        let mut aggregate = Table::default();
        let mut original = Table::default();
        aggregate.append(0, sheet.clone());
        original.append(0, sheet);
        assert_eq!(aggregate.fields, original.fields);
        assert_eq!(aggregate.rows[0].cells, original.rows[0].cells);
        assert_eq!(aggregate.rows[0].cells[1].1, "  原值  ");
    }
    #[test]
    fn xltx_templates_are_detected_by_extension_and_mime_for_inline_and_attachment() {
        for disposition in ["inline", "attachment"] {
            let raw=format!("MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\nContent-Type: text/plain\r\n\r\nbody\r\n--x\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.template; name=template.XLTX\r\nContent-Disposition: {disposition}; filename=template.XLTX\r\n\r\nbroken\r\n--x--\r\n");
            let mut result = Collection::default();
            collect_message(&mut result, 1, "test", "", raw.as_bytes());
            assert_eq!(result.attachment_count, 1);
            assert_eq!(result.excel_files, 1);
            assert_eq!(result.issue_count, 1);
            assert_eq!(result.attachments[0].inline, disposition == "inline");
            let mail = mail_parser::MessageParser::new()
                .parse(raw.as_bytes())
                .unwrap();
            let files = super::super::mail_file_parts(&mail);
            assert!(matches!(
                Excel::detect("no-extension", &files[0]),
                Some(Excel::Xlsx)
            ));
            assert!(matches!(
                Excel::detect("a.xltm", &files[0]),
                Some(Excel::Xlsx)
            ));
        }
    }

    #[test]
    fn data_descriptor_archive_is_unknown_not_oversized() {
        fn zip_bytes(declared: u32) -> Vec<u8> {
            let mut bytes = Vec::new();
            fn u16le(b: &mut Vec<u8>, v: u16) {
                b.extend_from_slice(&v.to_le_bytes());
            }
            fn u32le(b: &mut Vec<u8>, v: u32) {
                b.extend_from_slice(&v.to_le_bytes());
            }
            let name = b"test.xml";
            let data = b"abc";
            let crc = 0x352441c2;
            u32le(&mut bytes, 0x04034b50);
            for v in [20, 8, 0, 0, 0] {
                u16le(&mut bytes, v);
            }
            for v in [0, 0, 0] {
                u32le(&mut bytes, v);
            }
            u16le(&mut bytes, name.len() as u16);
            u16le(&mut bytes, 0);
            bytes.extend_from_slice(name);
            bytes.extend_from_slice(data);
            for v in [0x08074b50, crc, 3, declared] {
                u32le(&mut bytes, v);
            }
            let start = bytes.len() as u32;
            u32le(&mut bytes, 0x02014b50);
            for v in [20, 20, 8, 0, 0, 0] {
                u16le(&mut bytes, v);
            }
            for v in [crc, 3, declared] {
                u32le(&mut bytes, v);
            }
            for v in [name.len() as u16, 0, 0, 0, 0] {
                u16le(&mut bytes, v);
            }
            for v in [0, 0] {
                u32le(&mut bytes, v);
            }
            bytes.extend_from_slice(name);
            let size = bytes.len() as u32 - start;
            u32le(&mut bytes, 0x06054b50);
            for v in [0, 0, 1, 1] {
                u16le(&mut bytes, v);
            }
            u32le(&mut bytes, size);
            u32le(&mut bytes, start);
            u16le(&mut bytes, 0);
            bytes
        }
        let bytes = zip_bytes(3);
        let zip = zip::ZipArchive::new(Cursor::new(&bytes)).unwrap();
        assert!(zip.decompressed_size().is_none());
        verify_archive_size(&bytes).unwrap();
        assert!(verify_archive_size(&zip_bytes(MAX_EXPANDED as u32 + 1)).is_err());
    }

    #[tokio::test]
    #[ignore = "reads two user-authorized attachment downloads from existing local service; no file writes"]
    async fn user_attachments_parse_with_real_byte_budget() {
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(120))
            .build()
            .unwrap();
        let base = "http://127.0.0.1:8899";
        let accounts: serde_json::Value = http
            .get(format!("{base}/api/modules/mail/accounts"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let account = accounts["data"]["active"].as_str().unwrap();
        let tree: serde_json::Value = http
            .get(format!("{base}/api/modules/mail/folders"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let folder = tree["data"]["folders"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["depth"].as_u64().unwrap_or(0) > 0 && f["selectable"] != false)
            .unwrap()["name"]
            .as_str()
            .unwrap();
        for index in [0, 1] {
            let r = http
                .get(format!("{base}/api/modules/mail/attachment"))
                .query(&[
                    ("account", account.to_string()),
                    ("folder", folder.to_string()),
                    ("uid", "109".into()),
                    ("index", index.to_string()),
                ])
                .send()
                .await
                .unwrap();
            assert!(r.status().is_success());
            let bytes = r.bytes().await.unwrap();
            let archive = zip::ZipArchive::new(Cursor::new(&bytes)).unwrap();
            let unknown = archive.decompressed_size().is_none();
            let mut budget = Budget::default();
            let sheets = parse_workbook(Excel::Xlsx, &bytes, &mut budget).unwrap();
            assert!(!sheets.is_empty());
            let sn = sheets.iter().any(Sheet::has_sn);
            let rows: usize = sheets.iter().map(|s| s.rows.len().saturating_sub(1)).sum();
            println!(
                "附件 {}：{} 字节，描述符大小未知={}，{} 个工作表，{} 行，SN={}",
                index + 1,
                bytes.len(),
                unknown,
                sheets.len(),
                rows,
                sn
            );
        }
    }

    #[test]
    fn scans_same_uid_in_each_folder_and_keeps_attachment_diagnostics() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::{TcpListener, TcpStream};
        let raw=b"From: fixture@example.invalid\r\nSubject: attachments\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=test\r\n\r\n--test\r\nContent-Type: text/plain\r\n\r\nbody\r\n--test\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=one.xlsx\r\n\r\nbroken-excel\r\n--test\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=two.pdf\r\n\r\n%PDF-1.4\r\n--test--\r\n";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            write!(stream, "* OK fixture\r\n").unwrap();
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                let (tag, cmd) = line.trim_end().split_once(' ').unwrap();
                if cmd.starts_with("LOGIN ") {
                    write!(stream, "{tag} OK login\r\n").unwrap();
                } else if cmd.starts_with("EXAMINE ") {
                    assert!(!cmd.contains("Container"));
                    write!(stream, "* 1 EXISTS\r\n{tag} OK selected\r\n").unwrap();
                } else if cmd == "UID SEARCH ALL" {
                    write!(stream, "* SEARCH 1\r\n{tag} OK searched\r\n").unwrap();
                } else if cmd == "UID FETCH 1 (ENVELOPE FLAGS RFC822.SIZE)" {
                    write!(
                        stream,
                        "* 1 FETCH (UID 1 FLAGS () RFC822.SIZE {})\r\n{tag} OK metadata\r\n",
                        raw.len()
                    )
                    .unwrap();
                } else if cmd.starts_with("UID FETCH 1 (UID BODY.PEEK[]<0.") {
                    write!(stream, "* 1 FETCH (UID 1 BODY[] {{{}}}\r\n", raw.len()).unwrap();
                    stream.write_all(raw).unwrap();
                    write!(stream, ")\r\n{tag} OK body\r\n").unwrap();
                } else if cmd == "LOGOUT" {
                    write!(stream, "* BYE done\r\n{tag} OK logout\r\n").unwrap();
                    break;
                } else {
                    panic!("Unexpected command {cmd}");
                }
            }
        });
        let mut client = imap::Client::new(TcpStream::connect(addr).unwrap());
        client.read_greeting().unwrap();
        let mut session = client
            .login("fixture", "fixture")
            .map_err(|(e, _)| e)
            .unwrap();
        let tree = vec![
            serde_json::json!({"name":"Container","selectable":false}),
            serde_json::json!({"name":"Root","selectable":true}),
            serde_json::json!({"name":"Root/Child","selectable":true}),
        ];
        let result = scan_tree_with(&mut session, &tree).unwrap();
        assert_eq!(result.scope.len(), 3);
        assert_eq!(result.matching_mail, 2);
        assert_eq!(result.attachment_count, 4);
        assert_eq!(result.excel_files, 2);
        assert_eq!(result.issue_count, 2);
        assert_eq!(result.attachments[0].uid, 1);
        assert_eq!(result.attachments[2].uid, 1);
        assert_eq!(result.attachments[0].folder, "Root");
        assert_eq!(result.attachments[2].folder, "Root/Child");
        assert_eq!(result.attachments[0].status, "failed");
        assert_eq!(result.attachments[1].status, "unsupported");
        server.join().unwrap();
    }
    #[test]
    fn recursion_defaults_on_but_compatibility_can_scan_one_folder() {
        let root: CollectRequest =
            serde_json::from_value(serde_json::json!({"account":"fixture","folder":"Root"}))
                .unwrap();
        assert!(root.include_descendants);
        let single: CollectRequest = serde_json::from_value(
            serde_json::json!({"account":"fixture","folder":"Root","include_descendants":false}),
        )
        .unwrap();
        assert!(!single.include_descendants);
    }

    fn sheet(entries: &[(u32, u32, &str)]) -> Sheet {
        let mut rows = SheetRows::new();
        for &(r, c, value) in entries {
            rows.entry(r).or_default().insert(c, value.into());
        }
        Sheet::new("明细".into(), rows).unwrap()
    }

    #[test]
    fn classifies_serials_by_data_not_just_by_header() {
        assert!(sheet(&[(0, 0, "交付记录"), (4, 3, "Ｓ／Ｎ 码"), (5, 3, "0000123")]).has_sn());
        assert!(!sheet(&[
            (0, 0, "商品"),
            (0, 1, "序列号"),
            (1, 0, "配件"),
            (1, 1, "无")
        ])
        .has_sn());
        assert!(!sheet(&[
            (0, 0, "商品"),
            (0, 1, "is_sn_required"),
            (1, 0, "配件"),
            (1, 1, "YES")
        ])
        .has_sn());
    }

    #[test]
    fn aligns_reordered_headers_and_keeps_new_blank_and_duplicate_fields() {
        let mut table = Table::default();
        table.append(
            0,
            sheet(&[(0, 0, "物料"), (0, 1, "数量"), (1, 0, "A"), (1, 1, "6")]),
        );
        table.append(
            1,
            sheet(&[
                (0, 0, "数量"),
                (0, 1, "物料"),
                (0, 2, "数量"),
                (0, 4, "地址"),
                (1, 0, "7"),
                (1, 1, "B"),
                (1, 2, "8"),
                (1, 3, "备注值"),
                (1, 4, "苏州"),
            ]),
        );
        assert_eq!(table.fields, ["物料", "数量", "数量", "未命名列 4", "地址"]);
        assert_eq!(
            table.rows[1].cells,
            [
                (1, "7".into()),
                (0, "B".into()),
                (2, "8".into()),
                (3, "备注值".into()),
                (4, "苏州".into())
            ]
        );
        assert_eq!(table.rows[1].source, 1);
    }

    #[test]
    fn blocks_cross_origin_and_lan_requests() {
        let local = "127.0.0.1:80".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("host", "localhost:8899".parse().unwrap());
        headers.insert("origin", "http://localhost:8899".parse().unwrap());
        assert!(from_local_page(local, &headers));
        assert!(!from_local_page(
            "192.168.1.2:80".parse().unwrap(),
            &headers
        ));
        headers.insert("origin", "http://127.0.0.1:8899".parse().unwrap());
        assert!(!from_local_page(local, &headers));
    }
}
