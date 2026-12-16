//! Read Excel attachments from one virtual inbox group without changing mail flags.
use super::{active_account, fetch_envelopes, imap_session, load_groups, Account, MailGroup};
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
    group: String,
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
    let Some(group) = load_groups()
        .groups
        .into_iter()
        .find(|g| g.id == req.group && (g.account.is_empty() || g.account == acc.id))
    else {
        return ApiResponse::fail("分组不存在，请刷新后重新选择");
    };
    let Ok(permit) = SCAN.try_acquire() else {
        return ApiResponse::fail("已有数据收集在运行，请稍后重试");
    };
    match tokio::task::spawn_blocking(move || {
        let _permit = permit;
        scan_group(&acc, &group)
    })
    .await
    {
        Ok(Ok(result)) => ApiResponse::ok(result),
        Ok(Err(error)) => ApiResponse::fail(error),
        Err(_) => ApiResponse::fail("数据收集线程异常，请重试"),
    }
}

#[derive(Default, Serialize)]
pub struct Collection {
    matching_mail: usize,
    excel_files: usize,
    parsed_files: usize,
    issue_count: usize,
    issues: Vec<Issue>,
    sources: Vec<Source>,
    sn: Table,
    shipping: Table,
    #[serde(skip)]
    budget: Budget,
}

#[derive(Serialize)]
struct Issue {
    uid: u32,
    subject: String,
    file: String,
    message: String,
}

#[derive(Serialize)]
struct Source {
    uid: u32,
    subject: String,
    sent_at: String,
    file: String,
    sheet: String,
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
            return Err("数据量超过单次收集上限，未纳入此附件；可缩小分组范围后重试".into());
        }
        Ok(())
    }
}

impl Collection {
    fn issue(&mut self, uid: u32, subject: &str, file: &str, message: impl Into<String>) {
        self.issue_count += 1;
        if self.issues.len() < MAX_ISSUES {
            self.issues.push(Issue {
                uid,
                subject: subject.into(),
                file: file.into(),
                message: message.into(),
            });
        }
    }
}

fn scan_group(account: &Account, group: &MailGroup) -> Result<Collection, String> {
    let mut session = imap_session(account, &account.password)?;
    session
        .examine("INBOX")
        .map_err(|e| format!("只读打开收件箱失败：{e}"))?;
    let mut uids: Vec<_> = session
        .uid_search("ALL")
        .map_err(|e| format!("扫描收件箱失败：{e}"))?
        .into_iter()
        .collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    let mut result = Collection::default();
    for chunk in uids.chunks(100) {
        let uid_set = chunk
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let mut envelopes = match fetch_envelopes(&mut session, &uid_set) {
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
            if !group.matches_from(e["from"].as_str().unwrap_or_default()) {
                continue;
            }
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
                        collect_message(&mut result, uid, subject, envelope_date, raw)
                    }
                    Some(_) => result.issue(uid, subject, "", "邮件超过 48 MiB，未读取附件"),
                    None => result.issue(uid, subject, "", "服务器未返回邮件正文，可能已移走"),
                },
                Err(e) => result.issue(uid, subject, "", format!("读取邮件附件失败：{e}")),
            }
        }
    }
    let _ = session.logout();
    Ok(result)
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
            Some("xlsx" | "xlsm") => return Some(Self::Xlsx),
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
    for part in mail.attachments() {
        let name = part.attachment_name().unwrap_or("未命名 Excel");
        let Some(format) = Excel::detect(name.trim(), &part) else {
            continue;
        };
        result.excel_files += 1;
        if part.decoded_len() > MAX_FILE {
            result.issue(uid, subject, name, "附件超过 32 MiB，未收集");
            continue;
        }
        let (bytes, problems) = part.decoded_checked();
        if !problems.is_empty() || bytes.len() > MAX_FILE {
            result.issue(uid, subject, name, "附件编码损坏或超过 32 MiB，未收集");
            continue;
        }
        let mut budget = result.budget;
        match parse_workbook(format, &bytes, &mut budget) {
            Ok(sheets) if !sheets.is_empty() => {
                result.budget = budget;
                result.parsed_files += 1;
                // Classify the whole workbook; keep companion sheets in the same tab.
                let is_sn = sheets.iter().any(Sheet::has_sn);
                let table = if is_sn {
                    &mut result.sn
                } else {
                    &mut result.shipping
                };
                for sheet in sheets {
                    let id = result.sources.len();
                    result.sources.push(Source {
                        uid,
                        subject: subject.into(),
                        sent_at: sent_at.clone(),
                        file: name.into(),
                        sheet: sheet.name.clone(),
                    });
                    table.append(id, sheet);
                }
            }
            Ok(_) => {
                result.parsed_files += 1;
            }
            Err(e) => result.issue(uid, subject, name, e),
        }
    }
}

type SheetRows = BTreeMap<u32, BTreeMap<u32, String>>;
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

fn parse_workbook(format: Excel, bytes: &[u8], budget: &mut Budget) -> Result<Vec<Sheet>, String> {
    let cursor = Cursor::new(bytes);
    if !matches!(format, Excel::Xls) {
        let archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(excel_error)?;
        // Bound declared decompressed data (including shared strings), even before opening sheets.
        if archive.len() > 10_000
            || archive
                .decompressed_size()
                .is_none_or(|n| n > MAX_EXPANDED as u128)
        {
            return Err("Excel 解压后的内容过大，未收集".into());
        }
    }
    let mut out = Vec::new();
    match format {
        Excel::Xls => {
            let mut options = XlsOptions::default();
            options.max_cells = MAX_CELLS;
            let mut book = Xls::new_with_options(cursor, options).map_err(excel_error)?;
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
            let mut book = Xlsx::new(cursor).map_err(excel_error)?;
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
            let mut book = Xlsb::new(cursor).map_err(excel_error)?;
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
