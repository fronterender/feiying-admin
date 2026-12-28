//! SAP query snapshots -> selected user's Base. Index-based updates and inserts with verified blank-record cleanup.
use crate::error::ApiResponse;
use aes_gcm::aead::{rand_core::RngCore, OsRng};
use axum::{extract::ConnectInfo, http::HeaderMap, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
#[path = "hana_base_background.rs"]
pub mod background;
const BASE: &str = "https://open.feishu.cn";
const BATCH: usize = 200;
const FIELD_STEP: usize = 5;
fn uuid() -> String {
    let mut b = [0u8; 16];
    OsRng.fill_bytes(&mut b);
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    format!("{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",b[0],b[1],b[2],b[3],b[4],b[5],b[6],b[7],b[8],b[9],b[10],b[11],b[12],b[13],b[14],b[15])
}
fn valid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn local(peer: SocketAddr, h: &HeaderMap) -> bool {
    if !peer.ip().is_loopback() {
        return false;
    }
    let Some(host) = h.get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Ok(url) = reqwest::Url::parse(&format!("http://{host}")) else {
        return false;
    };
    matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        && h.get("origin")
            .is_none_or(|v| v == url.origin().ascii_serialization().as_str())
        && h.get("sec-fetch-site").is_none_or(|v| v == "same-origin")
}
// The address printed/opened by this running server, not a client-supplied address.
static SAP_LOCAL_ENDPOINT: OnceLock<SocketAddr> = OnceLock::new();
pub fn set_local_endpoint(addr: SocketAddr) {
    let _ = SAP_LOCAL_ENDPOINT.set(addr);
}
fn sap_lan_origin(peer: SocketAddr, h: &HeaderMap, endpoint: SocketAddr) -> bool {
    let ip = endpoint.ip();
    if ip.is_unspecified() || ip.is_loopback() || ip.is_multicast() || peer.ip() != ip {
        return false;
    }
    let authority = endpoint.to_string();
    h.get("host").and_then(|v| v.to_str().ok()) == Some(authority.as_str())
        && h.get("origin").and_then(|v| v.to_str().ok()) == Some(format!("http://{authority}").as_str())
        && h.get("sec-fetch-site").is_none_or(|v| v == "same-origin")
}
fn allowed(peer: SocketAddr, h: &HeaderMap, sap: bool) -> bool {
    if local(peer, h) {
        return true;
    }
    let Some(&endpoint) = SAP_LOCAL_ENDPOINT.get().filter(|_| sap) else { return false; };
    if !sap_lan_origin(peer, h, endpoint) {
        return false;
    }
    // The socket must still belong to this host after DHCP/network changes. No datagram is sent.
    std::net::UdpSocket::bind((endpoint.ip(), 0)).is_ok()
}
fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "连接初始化失败".into())
}
#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Auth {
    credential: String,
    state: String,
}
async fn access(c: &reqwest::Client, a: &Auth) -> Result<String, String> {
    let (_, _, app) = crate::credentials::saved_brief()
        .into_iter()
        .find(|x| x.0 == a.credential)
        .ok_or("所选应用凭证不存在或未保存密钥")?;
    crate::http::oauth::scoped_user_token(c, &app, &a.state).await
}
async fn call(req: reqwest::RequestBuilder) -> Result<Value, String> {
    let r = req
        .send()
        .await
        .map_err(|_| "请求中断，写入结果可能未知；请保留本次同步并核对，勿重新追加".to_string())?;
    let status = r.status();
    let v: Value = r
        .json()
        .await
        .map_err(|_| "接口返回无法解析，结果未知，请勿重新追加".to_string())?;
    if !status.is_success() || v["code"].as_i64() != Some(0) {
        return Err(format!(
            "飞书接口失败（HTTP {}，code {}）：{}。检查所选用户与应用的权限，不自动切换身份",
            status.as_u16(),
            v["code"],
            v["msg"].as_str().unwrap_or("未知错误")
        ));
    }
    v.get("data")
        .cloned()
        .ok_or("接口缺少 data，未按空结果处理".into())
}
fn wrapped(r: Result<Value, String>) -> Json<ApiResponse<Value>> {
    match r {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Cursor {
    kind: String,
    #[serde(default)]
    token: String,
    #[serde(default)]
    parent: String,
    #[serde(default)]
    page: String,
    #[serde(default)]
    path: String,
}
#[derive(Deserialize)]
pub struct Discover {
    #[serde(flatten)]
    auth: Auth,
    cursor: Cursor,
}
/// One page per request; caller maintains queue and visited pages, never declares a page as full inventory.
pub async fn discover(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Discover>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面使用SAP同步");
    }
    wrapped(discover_inner(q).await)
}
fn drive_query(x: &Cursor) -> Result<Vec<(&'static str, String)>, String> {
    if x.kind != "drive" {
        return Err("这里只读取用户云盘，不使用搜索或知识库接口，请刷新页面".into());
    }
    if !x.parent.is_empty() || !x.token.is_empty() && !valid(&x.token) {
        return Err("云盘目录游标无效".into());
    }
    if x.page.len() > 4096 || x.page.contains(['\0', '\r', '\n']) {
        return Err("分页游标无效".into());
    }
    let mut query = vec![
        ("page_size", "200".into()),
        ("folder_token", x.token.clone()),
    ];
    if !x.page.is_empty() {
        query.push(("page_token", x.page.clone()));
    }
    Ok(query)
}
async fn discover_inner(q: Discover) -> Result<Value, String> {
    let query = drive_query(&q.cursor)?; // Validate scope BEFORE resolving a user token/network request.
    let c = client()?;
    let t = access(&c, &q.auth).await?;
    let d = call(
        c.get(format!("{BASE}/open-apis/drive/v1/files"))
            .bearer_auth(&t)
            .query(&query),
    )
    .await?;
    drive_page(q.cursor, &d)
}
fn drive_page(x: Cursor, d: &Value) -> Result<Value, String> {
    let rows = d["files"]
        .as_array()
        .ok_or("云盘列表缺少files，未按空目录处理")?;
    let mut items = Vec::new();
    let mut children = Vec::new();
    let mut seen = HashSet::new();
    for v in rows {
        let kind = v["type"].as_str().unwrap_or("");
        if !matches!(kind, "folder" | "bitable") {
            continue;
        }
        let id = v["token"]
            .as_str()
            .filter(|id| valid(id))
            .ok_or("云盘条目缺少有效token，列表未完整")?;
        if !seen.insert((kind, id)) {
            continue;
        }
        let name = v["name"].as_str().unwrap_or("未命名");
        let path = format!("{} / {name}", x.path);
        if kind == "folder" {
            children.push(Cursor {
                kind: "drive".into(),
                token: id.into(),
                parent: String::new(),
                page: String::new(),
                path,
            });
        } else {
            items.push(json!({"token":id,"name":name,"path":path,"url":v["url"]}));
        }
    }
    if d["has_more"] == true {
        let p = d["next_page_token"]
            .as_str()
            .filter(|p| !p.is_empty())
            .ok_or("云盘分页中断，不能认为列表完整")?;
        if p == x.page {
            return Err("云盘分页重复，列表未完整".into());
        }
        children.push(Cursor {
            page: p.into(),
            ..x
        });
    }
    Ok(json!({"items":items,"children":children,"source":"drive"}))
}
#[derive(Deserialize)]
pub struct Target {
    #[serde(default, rename = "module")]
    caller_module: String,
    #[serde(flatten)]
    auth: Auth,
    base: String,
    #[serde(default)]
    table: String,
}
async fn list_all(c: &reqwest::Client, t: &str, url: &str) -> Result<Vec<Value>, String> {
    let mut rows = Vec::new();
    let mut page = String::new();
    let mut seen = HashSet::new();
    loop {
        let mut q = vec![("page_size", "100".to_string())];
        if !page.is_empty() {
            q.push(("page_token", page.clone()));
        }
        let d = call(c.get(url).bearer_auth(t).query(&q)).await?;
        rows.extend(
            d["items"]
                .as_array()
                .ok_or("字段或表清单缺少 items")?
                .iter()
                .cloned(),
        );
        if d["has_more"] != true {
            break;
        }
        page = d["page_token"].as_str().unwrap_or("").into();
        if page.is_empty() || !seen.insert(page.clone()) {
            return Err("字段或表分页不完整".into());
        }
    }
    Ok(rows)
}
fn fields_url(base: &str, table: &str) -> String {
    format!("{BASE}/open-apis/bitable/v1/apps/{base}/tables/{table}/fields")
}
pub async fn tables(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Target>,
) -> Json<ApiResponse<Value>> {
    if !allowed(peer, &h, q.caller_module != "mail") {
        return ApiResponse::fail("请在本机页面使用SAP同步");
    }
    wrapped(
        async {
            if !valid(&q.base) {
                return Err("多维表格标识无效".into());
            }
            let c = client()?;
            let t = access(&c, &q.auth).await?;
            let app = call(
                c.get(format!("{BASE}/open-apis/bitable/v1/apps/{}", q.base))
                    .bearer_auth(&t),
            )
            .await?;
            let items = list_all(
                &c,
                &t,
                &format!("{BASE}/open-apis/bitable/v1/apps/{}/tables", q.base),
            )
            .await?;
            Ok(json!({"items":items,"app":app["app"]}))
        }
        .await,
    )
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Column {
    name: String,
    label: String,
    #[serde(default)]
    hana_type: String,
}
#[derive(Deserialize)]
pub struct Preview {
    #[serde(flatten)]
    target: Target,
    columns: Vec<Column>,
    rows: Vec<Vec<Value>>,
    #[serde(default)]
    simulation: bool,
    #[serde(default)]
    context: Context,
    #[serde(default)]
    module: String,
    #[serde(default)]
    index_column: String,
    #[serde(default)]
    index_columns: Vec<String>,
}
fn text(v: &Value) -> Result<String, String> {
    match v {
        Value::String(s) => Ok(s.clone()),
        Value::Number(n) => Ok(n.to_string()),
        Value::Bool(b) => Ok(b.to_string()),
        _ => Err("源值不是可转换的标量".into()),
    }
}
fn number(s: &str) -> Result<Value, String> {
    let s = s.trim();
    let n = s.parse::<f64>().map_err(|_| "无法转换为数字")?;
    if !n.is_finite() || s.contains([',', '%']) {
        return Err("数字含单位、千分位或非有限值".into());
    }
    if n.abs() > 9_007_199_254_740_991.0
        || (n == 0.0
            && s.split(['e', 'E'])
                .next()
                .unwrap_or("")
                .chars()
                .any(|c| matches!(c, '1'..='9')))
    {
        return Err("数值转换超出安全精度或下溢，请将目标字段改为文本".into());
    }
    let digits = s.chars().filter(|c| c.is_ascii_digit()).count();
    if digits > 15
        || s.trim_start_matches(['+', '-']).starts_with('0')
            && s.trim_start_matches(['+', '-']).len() > 1
            && !s.trim_start_matches(['+', '-']).starts_with("0.")
    {
        return Err("数字转换会丢失前导零或长数字精度，请将目标字段改为文本".into());
    }
    serde_json::Number::from_f64(n)
        .map(Value::Number)
        .ok_or("数字不合法".into())
}
fn date(s: &str) -> Result<Value, String> {
    let s = s.trim();
    if let Ok(t) = chrono::DateTime::parse_from_rfc3339(s) {
        return Ok(json!(t.timestamp_millis()));
    }
    for fmt in ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"] {
        if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(s, fmt) {
            return Ok(json!(dt.and_utc().timestamp_millis() - 8 * 3600 * 1000));
        }
    }
    for fmt in ["%Y-%m-%d", "%Y/%m/%d", "%Y%m%d"] {
        if let Ok(d) = chrono::NaiveDate::parse_from_str(s, fmt) {
            return Ok(json!(
                d.and_hms_opt(0, 0, 0)
                    .ok_or("日期无效")?
                    .and_utc()
                    .timestamp_millis()
                    - 8 * 3600 * 1000
            ));
        }
    }
    Err("日期格式不合法，使用YYYY-MM-DD/ YYYYMMDD或带时区的ISO时间；无时区按UTC+8".into())
}
fn convert(v: &Value, f: &Value) -> Result<Value, String> {
    let kind = f["type"].as_i64().ok_or("目标缺少字段类型")?;
    if !matches!(kind, 1 | 2 | 3 | 4 | 5 | 7 | 13 | 15) {
        return Err("该目标字段为只读/人员/关联/附件等，不能自动从SAP标量转换；请取消该源字段或指定可写字段".into());
    }
    if v.is_null() {
        return Ok(Value::Null);
    }
    let raw = text(v)?;
    if raw.len() > 100000 {
        return Err("单元格文本超过安全长度，未截断或丢弃数据".into());
    }
    if raw.trim().is_empty() && kind != 1 {
        return Ok(Value::Null);
    }
    match kind {
        1 => {
            if f["ui_type"] == "Email"
                && !raw.is_empty()
                && (!raw.contains('@') || raw.contains(char::is_whitespace))
            {
                return Err("邮箱格式无效".into());
            }
            Ok(json!(raw))
        }
        2 => number(&raw),
        5 => date(&raw),
        7 => match raw.trim().to_lowercase().as_str() {
            "true" | "1" | "是" => Ok(json!(true)),
            "false" | "0" | "否" => Ok(json!(false)),
            _ => Err("复选框仅接受true/false、1/0、是/否".into()),
        },
        3 | 4 => {
            let opts = f["property"]["options"]
                .as_array()
                .ok_or("目标选项清单缺失")?;
            let values: Vec<String> = if kind == 4 && raw.trim().starts_with('[') {
                serde_json::from_str(&raw).map_err(|_| "多选值应为JSON字符串数组")?
            } else {
                vec![raw.trim().into()]
            };
            if values.iter().any(|s| !opts.iter().any(|o| o["name"] == *s)) {
                return Err("值不在目标选项中，未擅自新增选项或近似替换".into());
            }
            if kind == 3 {
                Ok(json!(values[0]))
            } else {
                Ok(json!(values))
            }
        }
        13 => {
            let s = raw.trim();
            if s.chars().filter(|c| c.is_ascii_digit()).count() < 5
                || s.chars()
                    .any(|c| !c.is_ascii_digit() && !"+()- ".contains(c))
            {
                return Err("电话格式不合法".into());
            }
            Ok(json!(raw))
        }
        15 => {
            let u = reqwest::Url::parse(raw.trim()).map_err(|_| "超链接格式不合法")?;
            if !matches!(u.scheme(), "http" | "https") {
                return Err("仅支持HTTP(S)超链接".into());
            }
            Ok(json!({"text":raw,"link":u.as_str()}))
        }
        _ => unreachable!(),
    }
}
fn new_field(col: &Column, values: impl Iterator<Item = Value>) -> Value {
    let t = col.hana_type.to_uppercase();
    let identifier = matches!(
        col.name.to_uppercase().as_str(),
        "BELNR"
            | "BUKRS"
            | "BUZEI"
            | "GJAHR"
            | "HKONT"
            | "LIFNR"
            | "MANDT"
            | "MONAT"
            | "AWKEY"
            | "ZUONR"
    );
    let vals: Vec<_> = values
        .filter(|v| !v.is_null() && v.as_str() != Some(""))
        .collect();
    let kind = if !identifier
        && matches!(
            t.as_str(),
            "INTEGER" | "INT" | "SMALLINT" | "TINYINT" | "BIGINT" | "DECIMAL" | "REAL" | "DOUBLE"
        )
        && !vals.is_empty()
        && vals
            .iter()
            .all(|v| text(v).and_then(|s| number(&s)).is_ok())
    {
        2
    } else if !identifier
        && matches!(t.as_str(), "DATE" | "TIMESTAMP" | "SECONDDATE")
        && !vals.is_empty()
        && vals.iter().all(|v| text(v).and_then(|s| date(&s)).is_ok())
    {
        5
    } else if t == "BOOLEAN" {
        7
    } else {
        1
    };
    let mut f = json!({"field_name":col.label,"type":kind});
    if kind == 2 {
        f["property"] = json!({"formatter":if matches!(t.as_str(),"INTEGER"|"INT"|"SMALLINT"|"TINYINT"|"BIGINT"){"0"}else{"0.00"}});
    }
    if kind == 5 {
        f["property"] =
            json!({"date_formatter":if t=="DATE"{"yyyy/MM/dd"}else{"yyyy/MM/dd HH:mm"}});
    }
    f
}
#[derive(Clone, Serialize, Deserialize)]
struct Mapping {
    column: Column,
    field: Value,
    create: bool,
    #[serde(default)]
    index: bool,
    #[serde(default)]
    src: usize,
    #[serde(default)]
    rename: bool,
    #[serde(default)]
    old_name: String,
}
fn plan(
    cols: &[Column],
    rows: &[Vec<Value>],
    fields: &[Value],
) -> Result<(Vec<Mapping>, Vec<Value>, Vec<String>, Vec<String>), String> {
    plan_indexed(cols, rows, fields, &[], false)
}

/// Trim, drop blanks and de-duplicate the chosen index columns case-insensitively.
fn normalize_index_names(index_names: &[String]) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for raw in index_names {
        let name = raw.trim().to_string();
        if name.is_empty() {
            continue;
        }
        if seen.insert(name.to_uppercase()) {
            out.push(name);
        }
    }
    out
}

fn plan_indexed(
    cols: &[Column],
    rows: &[Vec<Value>],
    fields: &[Value],
    index_names: &[String],
    _require_alias: bool,
) -> Result<(Vec<Mapping>, Vec<Value>, Vec<String>, Vec<String>), String> {
    if cols.is_empty() || rows.is_empty() {
        return Err("没有选中的查询数据或字段".into());
    }
    if rows.iter().any(|r| r.len() != cols.len()) {
        return Err("源数据列数与字段不一致".into());
    }
    let index_names = normalize_index_names(index_names);
    let mut index_positions: Vec<usize> = Vec::new();
    for name in &index_names {
        let found: Vec<usize> = cols
            .iter()
            .enumerate()
            .filter(|(_, c)| c.name == *name || c.name.eq_ignore_ascii_case(name))
            .map(|(i, _)| i)
            .collect();
        if found.len() != 1 {
            return Err("索引列不在当前字段映射中，请重新选择".into());
        }
        if index_positions.contains(&found[0]) {
            return Err("索引字段重复设置，请取消重复选择".into());
        }
        index_positions.push(found[0]);
    }
    let index_set: HashSet<usize> = index_positions.iter().copied().collect();
    // The target primary field (first column) stays system-generated; every synced
    // field, including index fields, is matched-or-created as an ordinary extra column.
    let mut mappings = Vec::new();
    let mut errors = Vec::new();
    let mut skipped = Vec::new();
    let mut names = HashSet::new();
    for (i, col) in cols.iter().enumerate() {
        // 未设置别名时回退原字段名作为目标列名；所有查询到的字段都进入映射，不再跳过。
        let effective_label = if col.label.trim().is_empty() {
            col.name.trim().to_string()
        } else {
            col.label.trim().to_string()
        };
        if effective_label.chars().count() > 100 || effective_label.contains(['\0', '\r', '\n']) {
            return Err("源字段别名格式无效".into());
        }
        let is_index = index_set.contains(&i);
        let has_alias = !effective_label.eq_ignore_ascii_case(col.name.trim());
        // 优先按显示别名匹配已有目标列；别名列不存在时回退到原字段名，兼容历史上按原名建过的列。
        let label_matches: Vec<_> = fields
            .iter()
            .filter(|f| f["field_name"] == effective_label)
            .collect();
        let name_matches: Vec<_> = if label_matches.is_empty() && has_alias {
            fields.iter().filter(|f| f["field_name"] == col.name).collect()
        } else {
            Vec::new()
        };
        if label_matches.len() > 1 || name_matches.len() > 1 {
            errors.push(format!(
                "{}：显示别名（或原字段名）匹配到多个目标字段，请调整别名",
                col.name
            ));
            continue;
        }
        let (mut field, create, rename, old_name) =
            if let Some(f) = label_matches.first() {
                ((*f).clone(), false, false, String::new())
            } else if let Some(f) = name_matches.first() {
                // 旧原名列仍在、本次已设置别名：标记为改名迁移，重命名该列并保留历史数据。
                ((*f).clone(), false, true, col.name.clone())
            } else {
                (new_field(col, rows.iter().map(|r| r[i].clone())), true, false, String::new())
            };
        if let Some(obj) = field.as_object_mut() {
            obj.insert("field_name".into(), json!(effective_label));
        }
        let name = field["field_name"].as_str().ok_or("目标缺少字段名称")?;
        if !names.insert(name.to_string()) {
            errors.push(format!("多个源字段映射到同一目标字段 {name}"));
        }
        mappings.push(Mapping {
            column: col.clone(),
            field,
            create,
            index: is_index,
            src: i,
            rename,
            old_name,
        });
    }
    // 被选为联合索引的字段必须已进入映射（未别名时用原名匹配列），否则无法作为匹配列写入。
    for &pos in &index_positions {
        if !mappings.iter().any(|m| m.src == pos) {
            errors.push(format!(
                "索引字段 {} 未进入字段映射，不能作为索引列，请先在字段映射中补全",
                cols[pos].name
            ));
        }
    }
    if mappings.is_empty() {
        return Ok((mappings, Vec::new(), errors, skipped));
    }
    let mut records = Vec::new();
    let mut blank_rows = 0usize;
    for (r, row) in rows.iter().enumerate() {
        // Ignore empty source rows before validating SAP index values or assigning a primary code.
        if row.iter().all(sync_cell_is_blank) {
            blank_rows += 1;
            continue;
        }
        let mut out = serde_json::Map::new();
        let mut empty_indexes = Vec::new();
        for m in mappings.iter() {
            let field_name = match m.field["field_name"].as_str() {
                Some(n) => n,
                None => return Err("目标字段名称无效".into()),
            };
            match convert(&row[m.src], &m.field) {
                Ok(v) => {
                    if m.index && sync_cell_is_blank(&v) {
                        empty_indexes.push(&m.column.label);
                    }
                    out.insert(field_name.into(), v);
                }
                Err(e) => {
                    if errors.len() < 100 {
                        errors.push(format!("第{}行 · {}：{e}", r + 1, m.column.label));
                    }
                }
            }
        }
        if out.values().all(sync_cell_is_blank) {
            blank_rows += 1;
            continue;
        }
        for label in empty_indexes {
            if errors.len() >= 100 { break; }
            errors.push(format!("第{}行 · {}：索引列值为空，无法判定是否已存在", r + 1, label));
        }
        records.push(json!({"fields":out}));
    }
    if blank_rows > 0 {
        skipped.push(format!("{blank_rows} 行无有效数据，已跳过"));
    }
    Ok((mappings, records, errors, skipped))
}
fn index_placeholder_empty(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => s.trim().is_empty(),
        _ => false,
    }
}
fn sync_cell_is_blank(v: &Value) -> bool {
    index_placeholder_empty(v) || v.as_array().is_some_and(Vec::is_empty)
}
/// Only a complete, unprojected fields map can identify a blank target record.
fn target_record_is_blank(rec: &Value) -> bool {
    rec.get("fields").and_then(Value::as_object).is_some_and(|fields| {
        fields.values().all(sync_cell_is_blank) // 0, false, objects and nonempty lists are data.
    })
}
async fn scan_blank_targets(c: &reqwest::Client, t: &str, url: &str) -> Result<Vec<String>, String> {
    let mut ids = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_pages = HashSet::new();
    let mut page = String::new();
    loop {
        // No view, field projection or index filter: a hidden/unmapped value protects its row.
        let mut q = vec![("page_size", "500")];
        if !page.is_empty() { q.push(("page_token", page.as_str())); }
        let d = call(c.get(url).bearer_auth(t).query(&q)).await?;
        let more = d["has_more"].as_bool().ok_or("目标表分页状态不完整，未清理空记录")?;
        if let Some(items) = d["items"].as_array() {
            for rec in items {
                let id = rec["record_id"].as_str().filter(|id| valid(id)).ok_or("目标表记录标识不完整，未清理空记录")?;
                if !seen_ids.insert(id.to_string()) {return Err("目标表分页出现重复记录，未清理空记录".into());}
                if target_record_is_blank(rec) { ids.push(id.to_string()); }
            }
        } else if more || d.get("total").and_then(Value::as_u64) != Some(0) || !seen_ids.is_empty() {
            return Err("未能读完整目标表记录，未清理空记录".into());
        }
        if !more { return Ok(ids); }
        page = d["page_token"].as_str().filter(|p| !p.is_empty() && seen_pages.insert(p.to_string())).ok_or("目标表分页标识不完整，未清理空记录")?.to_string();
    }
}
async fn cleanup_blank_targets<F: Fn(&Session) -> Result<(), String>>(
    c: &reqwest::Client, t: &str, api: &str, s: &mut Session, persist: &F,
) -> Result<(), String> {
    let url = format!("{api}/open-apis/bitable/v1/apps/{}/tables/{}/records", s.base, s.table);
    let candidates = scan_blank_targets(c, t, &url).await?;
    for group in candidates.chunks(100) {
        // Recheck by record ID immediately before each write. Missing/inaccessible rows are not proof of emptiness.
        let d = call(c.post(format!("{url}/batch_get")).bearer_auth(t).json(&json!({"record_ids":group}))).await?;
        let records = d["records"].as_array().ok_or("空记录复核回执不完整，未清理本批")?;
        let requested: HashSet<&str> = group.iter().map(String::as_str).collect();
        let mut checked = HashSet::new();
        let mut confirmed = Vec::new();
        for rec in records {
            let id = rec["record_id"].as_str().filter(|id| requested.contains(id) && checked.insert(*id)).ok_or("空记录复核标识不匹配，未清理本批")?;
            if target_record_is_blank(rec) { confirmed.push(id); }
        }
        if checked != requested {return Err("部分候选记录不可读取或已变化，未清理本批；请核对目标表权限或重试".into());}
        if confirmed.is_empty() { continue; }
        s.inflight = true;
        event(s, "blank_records_start", format!("开始清理 {} 条全空记录（等待回执）", confirmed.len()), 0);
        persist(s)?;
        let d = call(c.post(format!("{url}/batch_delete")).bearer_auth(t).json(&json!({"records":confirmed}))).await?;
        let deleted = d["records"].as_array().ok_or("空记录清理结果未确认，请核对目标表")?;
        let expected: HashSet<&str> = confirmed.iter().copied().collect();
        let actual: HashSet<&str> = deleted.iter().filter(|r| r["deleted"] == true).filter_map(|r| r["record_id"].as_str()).collect();
        if deleted.len() != expected.len() || actual != expected {
            return Err("空记录清理回执不完整，请核对目标表；未继续写入".into());
        }
        s.inflight = false;
        event(s, "blank_records_cleaned", format!("已清理 {} 条全空记录", confirmed.len()), 0);
        persist(s)?;
    }
    s.blank_records_checked = true;
    persist(s)
}
fn index_value_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Array(a) => a.iter().map(index_value_text).collect(),
        Value::Object(o) => o
            .get("text")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
    }
}
/// Primary field (the home/first column) name in the target table. Only a field
/// explicitly marked primary is treated as the index column; ordinary business
/// columns must never be overwritten.
fn primary_field_name(fields: &[Value]) -> Option<String> {
    fields
        .iter()
        .find(|f| f["is_primary"] == true)
        .and_then(|f| f["field_name"].as_str().map(String::from))
}

/// Read both unpadded sequence numbers and legacy zero-padded numbers.
fn parse_code_seq(code: &str) -> Option<u64> {
    code.trim().split('-').last()?.trim().parse::<u64>().ok()
}

fn format_primary_code(date: &str, seq: u64) -> String {
    format!("{date}-{seq}")
}

fn today_date_cn() -> String {
    (chrono::Utc::now() + chrono::Duration::hours(8)).format("%Y-%m-%d").to_string()
}

/// Largest existing sequence suffix in the primary field, so new codes stay globally increasing.
async fn max_primary_seq(
    c: &reqwest::Client,
    t: &str,
    api: &str,
    base: &str,
    table: &str,
    primary: &str,
) -> Result<u64, String> {
    let url = format!("{api}/open-apis/bitable/v1/apps/{base}/tables/{table}/records");
    let mut max = 0u64;
    let mut page = String::new();
    loop {
        let mut q = vec![
            ("page_size", "500".to_string()),
            ("field_names", json!([primary]).to_string()),
        ];
        if !page.is_empty() {
            q.push(("page_token", page.clone()));
        }
        // 取不到历史编号时降级从 0 开始，不阻断本次同步（极端情况下序号可能跳号，不会重复写入）。
        let d = match call(c.get(&url).bearer_auth(t).query(&q)).await {
            Ok(v) => v,
            Err(_) => break,
        };
        let items: Vec<Value> = match d["items"].as_array() {
            Some(v) => v.clone(),
            None => Vec::new(),
        };
        for it in &items {
            if let Some(fields) = it["fields"].as_object() {
                let text = index_value_text(fields.get(primary).unwrap_or(&Value::Null));
                if let Some(n) = parse_code_seq(&text) {
                    max = max.max(n);
                }
            }
        }
        if d["has_more"] != true {
            break;
        }
        page = d["page_token"].as_str().unwrap_or("").into();
        if page.is_empty() {
            break;
        }
    }
    Ok(max)
}

/// Delete non-primary columns that are not in the current mapping. Keeps the primary
/// field and every mapped target column; returns the removed column names.
async fn cleanup_unmapped_columns(
    c: &reqwest::Client,
    t: &str,
    api: &str,
    base: &str,
    table: &str,
    fields: &[Value],
    keep: &HashSet<String>,
) -> Result<Vec<String>, String> {
    let mut removed = Vec::new();
    for f in fields {
        if f["is_primary"] == true {
            continue;
        }
        let name = f["field_name"].as_str().unwrap_or("").to_string();
        if name.is_empty() || keep.contains(&name) {
            continue;
        }
        let fid = f["field_id"].as_str().ok_or("字段缺少 field_id，无法清理")?;
        let url = format!("{api}/open-apis/bitable/v1/apps/{base}/tables/{table}/fields/{fid}");
        call(c.delete(&url).bearer_auth(t)).await?;
        removed.push(name);
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    Ok(removed)
}

/// Join the normalized index column values into one composite unique key.
/// Returns None when any index part is blank, so the row cannot be matched.
fn composite_key(fields: &serde_json::Map<String, Value>, targets: &[String]) -> Option<String> {
    let mut parts = Vec::with_capacity(targets.len());
    for t in targets {
        let v = fields.get(t).unwrap_or(&Value::Null);
        if index_placeholder_empty(v) {
            return None;
        }
        parts.push(index_value_text(v).trim().to_string());
    }
    Some(parts.join("\u{1F}"))
}
#[derive(Clone, Serialize, Deserialize)]
struct Event {
    at: i64,
    kind: String,
    message: String,
    rows: usize,
    synced: usize,
}
#[derive(Clone, Default, Serialize, Deserialize)]
struct Context {
    #[serde(default)]
    credential_name: String,
    #[serde(default)]
    base_name: String,
    #[serde(default)]
    table_name: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    query_limit: usize,
    #[serde(default)]
    date_filter: Option<Value>,
}
#[derive(Default, Serialize, Deserialize)]
struct Session {
    auth: Auth,
    base: String,
    table: String,
    mappings: Vec<Mapping>,
    records: Vec<Value>,
    created: i64,
    next: usize,
    new_fields: usize,
    started: bool,
    done: bool,
    inflight: bool,
    batch_key: String,
    error: Option<String>,
    ids: Vec<String>,
    #[serde(default)]
    events: Vec<Event>,
    #[serde(default)]
    context: Context,
    #[serde(default)]
    updated: i64,
    #[serde(default)]
    paused: bool,
    #[serde(default)]
    acknowledged: bool,
    #[serde(default)]
    index_column: String,
    #[serde(default)]
    index_target: String,
    #[serde(default)]
    index_columns: Vec<String>,
    #[serde(default)]
    index_targets: Vec<String>,
    #[serde(default)]
    filtered: bool,
    #[serde(default)]
    index_skipped: usize,
    #[serde(default)]
    index_total: usize,
    #[serde(default)]
    upsert: bool,
    #[serde(default)]
    inserted_rows: usize,
    #[serde(default)]
    updated_rows: usize,
    #[serde(default)]
    primary_name: String,
    #[serde(default)]
    next_seq: u64,
    #[serde(default)]
    seq_ready: bool,
    #[serde(default)]
    columns_cleaned: bool,
    #[serde(default)]
    removed_fields: usize,
    #[serde(default)]
    preparing: bool, // No executable snapshot yet if the service exits during the source query.
    #[serde(default)]
    blank_records_checked: bool,
}
fn event(s: &mut Session, kind: &str, message: impl Into<String>, rows: usize) {
    s.updated = chrono::Utc::now().timestamp();
    s.events.push(Event {
        at: s.updated,
        kind: kind.into(),
        message: message.into(),
        rows,
        synced: s.next,
    });
}
/// Resolve index target field names, falling back to the legacy single-target journal.
fn session_index_targets(s: &Session) -> Vec<String> {
    if !s.index_targets.is_empty() {
        s.index_targets.clone()
    } else if !s.index_target.is_empty() {
        vec![s.index_target.clone()]
    } else {
        Vec::new()
    }
}
/// Resolve index source column names, falling back to the legacy single-column journal.
fn session_index_columns(s: &Session) -> Vec<String> {
    if !s.index_columns.is_empty() {
        s.index_columns.clone()
    } else if !s.index_column.is_empty() {
        vec![s.index_column.clone()]
    } else {
        Vec::new()
    }
}
fn summary(id: &str, s: &Session) -> Value {
    let state = if s.acknowledged {
        "ended"
    } else if s.done {
        "completed"
    } else if s.inflight {
        "unknown"
    } else if s.error.is_some() {
        if s.next > 0 {
            "partial_failed"
        } else {
            "failed"
        }
    } else if s.paused {
        "paused"
    } else if s.started {
        "in_progress"
    } else {
        "preview"
    };
    let sync_at = s
        .events
        .iter()
        .find(|e| e.kind == "started")
        .map(|e| e.at)
        .unwrap_or(s.created);
    json!({"session":id,"created":s.created,"sync_at":sync_at,"updated":if s.updated>0{s.updated}else{s.created},"base":s.base,"table":s.table,"context":s.context,"state":state,"total":s.records.len(),"synced":s.next,"remaining":s.records.len().saturating_sub(s.next),"new_fields":s.new_fields,"error":s.error,"unknown":s.inflight,"event_count":s.events.len(),"index_column":s.index_column,"index_target":s.index_target,"index_columns":session_index_columns(s),"index_targets":session_index_targets(s),"existing_skipped":s.index_skipped,"index_total":s.index_total,"inserted_rows":s.inserted_rows,"updated_rows":s.updated_rows,"upsert":s.upsert})
}
fn sessions() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<Session>>>> {
    static S: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<Session>>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}
fn journal(id: &str) -> std::path::PathBuf {
    crate::ws_relay::event_dir()
        .join(if id.starts_with("mail-") {
            "mail-base-sync"
        } else {
            "hana-base-sync"
        })
        .join(format!("{id}.json"))
}
fn save(id: &str, s: &Session) -> Result<(), String> {
    // Fail closed: never fall back to plaintext SAP data/token material.
    let body = crate::secure_store::seal_line(
        &serde_json::to_string(s).map_err(|_| "同步日志序列化失败")?,
    )
    .ok_or("无法加密同步日志，未开始写入")?;
    let path = journal(id);
    std::fs::create_dir_all(path.parent().ok_or("日志路径无效")?)
        .map_err(|_| "无法创建同步日志目录")?;
    let temp = path.with_extension("tmp");
    std::fs::write(&temp, body).map_err(|_| "无法保存同步日志，未继续写入")?;
    crate::credentials::restrict(&temp);
    std::fs::rename(&temp, &path).map_err(|_| "无法保存同步日志，未继续写入")?;
    Ok(())
}
fn session(id: &str) -> Result<Arc<tokio::sync::Mutex<Session>>, String> {
    if !valid(id) {
        return Err("同步会话无效".into());
    }
    let mut map = sessions().lock().map_err(|_| "同步会话不可用")?;
    if let Some(s) = map.get(id) {
        return Ok(s.clone());
    }
    let raw = std::fs::read_to_string(journal(id)).map_err(|_| "同步会话不存在，请重新预览")?;
    let body = crate::secure_store::open_line(&raw).ok_or("同步日志无法解密")?;
    let mut s: Session = serde_json::from_str(&body).map_err(|_| "同步日志无法读取")?;
    if s.inflight {
        s.error = Some("服务在写入中中断，结果未知，请核对目标表，不能重新追加同一批".into());
        event(
            &mut s,
            "interrupted",
            "服务中断时写入未确认，需人工核对目标表",
            0,
        );
    }
    let s = Arc::new(tokio::sync::Mutex::new(s));
    map.insert(id.into(), s.clone());
    Ok(s)
}
pub async fn preview(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Preview>,
) -> Json<ApiResponse<Value>> {
    if !allowed(peer, &h, q.module != "mail") {
        return ApiResponse::fail("请在本机页面使用SAP同步");
    }
    wrapped(async{if q.simulation{return Err("模拟数据禁止写入真实多维表格".into());}if !valid(&q.target.base)||!valid(&q.target.table){return Err("请先选择多维表格和数据表".into());}
        let c=client()?;let t=access(&c,&q.target.auth).await?;let fields=list_all(&c,&t,&fields_url(&q.target.base,&q.target.table)).await?;
        let index_columns=if q.module=="mail"{Vec::new()}else{
            let raw:Vec<String>=if !q.index_columns.is_empty(){q.index_columns.clone()}else if !q.index_column.trim().is_empty(){vec![q.index_column.trim().to_string()]}else{Vec::new()};
            normalize_index_names(&raw)
        };
        if q.module!="mail"&&index_columns.is_empty(){return Err("请先在当前SAP表的字段映射中选择一个或多个索引字段，避免重复新增记录".into());}
        let (mappings,records,errors,skipped)=plan_indexed(&q.columns,&q.rows,&fields,&index_columns,q.module!="mail")?;
        let index_targets:Vec<String>=index_columns.iter().filter_map(|n|{
            mappings.iter().find(|m|m.column.name.eq_ignore_ascii_case(n)).and_then(|m|m.field["field_name"].as_str()).map(String::from)
        }).collect();
        let index_target=index_targets.first().cloned().unwrap_or_default();
        let index_column=index_columns.first().cloned().unwrap_or_default();
        // The target primary field is left system-generated; no primary rename is performed.
        let index_rename=false;
        let response_maps:Vec<_>=mappings.iter().map(|m|json!({"source":m.column.name,"label":m.column.label,"target":m.field["field_name"],"type":m.field["type"],"action":if m.rename{"rename"}else if m.create{"create"}else if m.index{"index"}else{"match"},"index":m.index,"rename":m.rename})).collect();
        if !errors.is_empty(){return Ok(json!({"ready":false,"mappings":response_maps,"errors":errors,"skipped":skipped,"row_count":q.rows.len(),"index_column":index_column,"index_target":index_target,"index_columns":index_columns,"index_targets":index_targets,"index_rename":index_rename}));}
        let id=if q.module=="mail"{format!("mail-{}",uuid())}else{uuid()};let sample:Vec<_>=records.iter().take(5).cloned().collect();let new_fields=mappings.iter().filter(|m|m.create).count();
        let mut s=Session{auth:q.target.auth,base:q.target.base,table:q.target.table,mappings,records,created:chrono::Utc::now().timestamp(),next:0,new_fields:0,started:false,done:false,inflight:false,batch_key:uuid(),error:None,ids:Vec::new(),events:Vec::new(),context:q.context,updated:0,paused:false,acknowledged:false,index_column,index_target,index_columns:index_columns.clone(),index_targets:index_targets.clone(),filtered:false,index_skipped:0,index_total:0,upsert:q.module!="mail",inserted_rows:0,updated_rows:0,primary_name:String::new(),next_seq:0,seq_ready:false,columns_cleaned:false,removed_fields:0,preparing:false,blank_records_checked:false};
        event(&mut s,"preview","字段匹配和格式转换通过，等待用户开始同步（未写入）",0);
        let reply_index_column=s.index_column.clone();let reply_index_target=s.index_target.clone();let reply_index_columns=s.index_columns.clone();let reply_index_targets=s.index_targets.clone();
        save(&id,&s)?;sessions().lock().map_err(|_|"会话不可用")?.insert(id.clone(),Arc::new(tokio::sync::Mutex::new(s)));
        Ok(json!({"ready":true,"session":id,"mappings":response_maps,"sample":sample,"row_count":q.rows.len(),"new_fields":new_fields,"batch_size":BATCH,"index_column":reply_index_column,"index_target":reply_index_target,"index_columns":reply_index_columns,"index_targets":reply_index_targets,"index_rename":index_rename,"skipped":skipped}))}.await)
}
#[derive(Deserialize)]
pub struct Step {
    session: String,
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    confirm: bool,
}
static WRITES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
fn status(id: &str, s: &Session) -> Value {
    json!({"session":id,"synced":s.next,"total":s.records.len(),"new_fields":s.new_fields,"done":s.done,"error":s.error,"unknown":s.inflight,"started":s.started,"existing_skipped":s.index_skipped,"index_target":s.index_target,"index_targets":session_index_targets(s),"index_total":s.index_total,"inserted_rows":s.inserted_rows,"updated_rows":s.updated_rows,"upsert":s.upsert})
}
async fn list_index_records(
    c: &reqwest::Client,
    t: &str,
    api: &str,
    base: &str,
    table: &str,
    targets: &[String],
) -> Result<HashMap<String, String>, String> {
    let url = format!("{api}/open-apis/bitable/v1/apps/{base}/tables/{table}/records");
    let label = targets.join("+");
    let mut keys = HashMap::new();
    let mut page = String::new();
    let mut seen = HashSet::new();
    loop {
        let mut q = vec![
            ("page_size", "500".to_string()),
            ("field_names", json!(targets).to_string()),
        ];
        if !page.is_empty() {
            q.push(("page_token", page.clone()));
        }
        let d = call(c.get(&url).bearer_auth(t).query(&q)).await?;
        let empty_shape = d["items"].is_null()
            && d["has_more"].as_bool() != Some(true)
            && d.get("total").and_then(|v| v.as_u64()) == Some(0);
        let items: Vec<Value> = match d["items"].as_array() {
            Some(v) => v.clone(),
            None if empty_shape => Vec::new(),
            None => return Err("多维表格记录列表缺少items，未按空表处理".into()),
        };
        for rec in items.iter() {
            let fields = rec["fields"].as_object().cloned().unwrap_or_default();
            let key = composite_key(&fields, targets);
            if let Some(key) = key {
                let id = rec["record_id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or("目标索引记录缺少record_id，未新增或更新")?;
                if keys.insert(key.clone(), id.to_string()).is_some() {
                    return Err(format!(
                        "目标索引列「{label}」有重复组合值「{key}」，不能唯一更新，未新增记录"
                    ));
                }
            }
        }
        if d["has_more"] != true {
            break;
        }
        page = d["page_token"].as_str().unwrap_or("").into();
        if page.is_empty() || !seen.insert(page.clone()) {
            return Err("多维表格记录分页不完整，未更新".into());
        }
    }
    Ok(keys)
}

fn indexed_records(
    records: &[Value],
    targets: &[String],
    known: &HashMap<String, String>,
) -> Result<(Vec<Value>, usize), String> {
    let label = targets.join("+");
    let mut output = Vec::new();
    let mut seen = HashMap::<String, Value>::new();
    let mut duplicates = 0;
    for rec in records {
        let fields = rec["fields"].as_object().cloned().unwrap_or_default();
        let key = composite_key(&fields, targets);
        let key = match key {
            Some(key) if !key.is_empty() => key,
            _ => return Err(format!("索引列「{label}」存在空值，未新增或更新")),
        };
        if let Some(previous) = seen.get(&key) {
            if previous != &rec["fields"] {
                return Err(format!(
                    "源索引值「{key}」对应多条不同数据，无法确定更新值，未写入记录"
                ));
            }
            duplicates += 1;
            continue;
        }
        seen.insert(key.clone(), rec["fields"].clone());
        let mut row = json!({"fields":rec["fields"]});
        if let Some(id) = known.get(&key) {
            row["record_id"] = json!(id);
        }
        output.push(row);
    }
    Ok((output, duplicates))
}
async fn advance<F: Fn(&Session) -> Result<(), String>>(
    c: &reqwest::Client,
    t: &str,
    api: &str,
    s: &mut Session,
    persist: F,
) -> Result<(), String> {
    let url = format!(
        "{api}/open-apis/bitable/v1/apps/{}/tables/{}/fields",
        s.base, s.table
    );
    let mut fields = list_all(c, t, &url).await?;
    // 改名迁移：旧原名列仍在、本次已设置别名时，重命名旧列为别名列，保留列内历史数据；
    // 旧列已被删除则降级为新建别名列。先收集计划，再逐个执行，避免长持有可变借用。
    let rename_plan: Vec<(usize, String, String)> = s
        .mappings
        .iter()
        .enumerate()
        .filter(|(_, m)| m.rename)
        .map(|(i, m)| {
            (
                i,
                m.old_name.clone(),
                m.field["field_name"].as_str().unwrap_or_default().to_string(),
            )
        })
        .collect();
    for (idx, old_name, target_name) in rename_plan {
        let Some(old) = fields.iter().find(|f| f["field_name"] == old_name).cloned() else {
            let m = &mut s.mappings[idx];
            m.rename = false;
            m.create = true;
            continue;
        };
        if fields.iter().any(|f| f["field_name"] == target_name) {
            return Err(format!("目标字段 {target_name} 已存在，无法由 {old_name} 改名"));
        }
        let fid = old["field_id"].as_str().ok_or("旧字段缺少 field_id，无法改名")?;
        let mut body = old.clone();
        if let Some(obj) = body.as_object_mut() {
            obj.insert("field_name".into(), json!(target_name));
            obj.remove("field_id");
            obj.remove("is_primary");
        }
        persist(s)?;
        let rename_url = format!(
            "{api}/open-apis/bitable/v1/apps/{}/tables/{}/fields/{}",
            s.base, s.table, fid
        );
        let d = call(c.put(&rename_url).bearer_auth(t).json(&body)).await?;
        if d["field"]["field_name"] != target_name || d["field"]["field_id"].as_str().is_none() {
            return Err("字段改名结果不明确，请核对目标表".into());
        }
        if let Some(slot) = fields.iter_mut().find(|f| f["field_id"] == fid) {
            *slot = d["field"].clone();
        }
        event(
            s,
            "field_renamed",
            format!("字段已改名：{old_name} → {target_name}"),
            0,
        );
        let m = &mut s.mappings[idx];
        m.field = d["field"].clone();
        m.create = false;
        m.rename = false;
        tokio::time::sleep(Duration::from_millis(160)).await;
    }
    // Validate every mapping before any schema mutation; index fields are ordinary extra columns.
    for m in &s.mappings {
        let name = m.field["field_name"].as_str().ok_or("目标字段无名称")?;
        let existing: Vec<_> = fields.iter().filter(|f| f["field_name"] == name).collect();
        if existing.len() > 1 {
            return Err(format!("目标字段 {name} 重名，不能自动选择"));
        }
        if let Some(f) = existing.first() {
            if f["type"] != m.field["type"]
                || f["property"] != m.field["property"]
                || (!m.create
                    && (f["field_id"] != m.field["field_id"] || f["ui_type"] != m.field["ui_type"]))
            {
                return Err(format!(
                    "目标字段 {name} 已改变，请重新预览；未更改目标字段类型"
                ));
            }
        } else if !m.create && m.index {
            return Err(format!("目标索引字段 {name} 已被删除，无法匹配记录"));
        }
    }
    // Validate every existing field, preserving UI subtype too.
    for m in &s.mappings {
        let name = m.field["field_name"].as_str().ok_or("目标字段无名称")?;
        let existing: Vec<_> = fields.iter().filter(|f| f["field_name"] == name).collect();
        if existing.len() > 1 {
            return Err(format!("目标字段 {name} 重名，不能自动选择"));
        }
        if let Some(f) = existing.first() {
            if f["type"] != m.field["type"]
                || f["property"] != m.field["property"]
                || (!m.create
                    && (f["field_id"] != m.field["field_id"] || f["ui_type"] != m.field["ui_type"]))
            {
                return Err(format!(
                    "目标字段 {name} 已改变，请重新预览；未更改目标字段类型"
                ));
            }
        } else if !m.create && m.index {
            return Err(format!("目标索引字段 {name} 已被删除，无法匹配记录"));
        }
    }
    // Missing fields (including fields removed after preview) are rebuilt from the mapping.
    for m in s.mappings.iter_mut() {
        if !fields
            .iter()
            .any(|f| f["field_name"] == m.field["field_name"])
        {
            m.create = true;
        }
    }
    let mut created_now = 0usize;
    for i in 0..s.mappings.len() {
        let m = s.mappings[i].clone();
        if !m.create {
            continue;
        }
        if let Some(f) = fields
            .iter()
            .find(|f| f["field_name"] == m.field["field_name"])
        {
            s.mappings[i].field = f.clone();
            s.mappings[i].create = false;
            continue;
        }
        if created_now >= FIELD_STEP {
            break;
        }
        s.started = true;
        s.inflight = true;
        event(
            s,
            "field_start",
            format!(
                "开始新增字段：{}",
                m.field["field_name"].as_str().unwrap_or("")
            ),
            0,
        );
        let mut create_body = m.field.clone();
        if let Some(obj) = create_body.as_object_mut() {
            obj.remove("field_id");
            obj.remove("is_primary");
        }
        persist(s)?;
        let d = call(
            c.post(&url)
                .bearer_auth(t)
                .query(&[("client_token", s.batch_key.clone())])
                .json(&create_body),
        )
        .await?;
        if d["field"]["field_name"] != m.field["field_name"]
            || d["field"]["type"] != m.field["type"]
            || d["field"]["field_id"].as_str().is_none()
        {
            return Err("新增字段结果不明确，请核对目标表".into());
        }
        s.mappings[i].field = d["field"].clone();
        s.mappings[i].create = false;
        s.new_fields += 1;
        fields.push(d["field"].clone());
        s.batch_key = uuid();
        s.inflight = false;
        created_now += 1;
        event(
            s,
            "field_created",
            format!(
                "字段已新增：{}",
                m.field["field_name"].as_str().unwrap_or("")
            ),
            0,
        );
        tokio::time::sleep(Duration::from_millis(160)).await;
    }
    let remaining_fields = s.mappings.iter().filter(|m| m.create).count();
    if remaining_fields > 0 {
        let msg = format!(
            "已新增 {} 个字段，累计 {} 个，剩余 {} 个字段待新增",
            created_now, s.new_fields, remaining_fields
        );
        event(s, "field_progress", msg, 0);
        persist(s)?;
        return Ok(());
    }
    if created_now > 0 {
        persist(s)?;
    }
    let index_targets = session_index_targets(s);
    if !index_targets.is_empty() {
        if !s.filtered {
            let known = list_index_records(c, t, api, &s.base, &s.table, &index_targets).await?;
            let (rows, duplicates) = indexed_records(&s.records, &index_targets, &known)?;
            s.index_total = s.records.len();
            s.index_skipped = duplicates;
            s.records = rows;
            s.filtered = true;
            let update = s
                .records
                .iter()
                .filter(|r| r.get("record_id").is_some())
                .count();
            event(
                s,
                "index_matched",
                format!(
                    "索引匹配完成：待更新 {update} 行，待新增 {} 行，合并源重复 {duplicates} 行",
                    s.records.len() - update
                ),
                0,
            );
            persist(s)?;
        }
    }
    // Validate the upsert plan first; check full rows before pruning columns, while
    // old/unmapped cell values are still visible. Do not touch rows for append-only jobs.
    if s.upsert && !s.records.is_empty() && !index_targets.is_empty() && !s.blank_records_checked {
        cleanup_blank_targets(c, t, api, s, &persist).await?;
    }
    // SAP 模块：列结构收敛到本次映射字段 + 首页索引列；清理未映射的历史遗留列。
    if s.upsert && !s.columns_cleaned {
        let keep: HashSet<String> = s.mappings.iter()
            .filter_map(|m| m.field["field_name"].as_str().map(String::from)).collect();
        let removed = cleanup_unmapped_columns(c, t, api, &s.base, &s.table, &fields, &keep).await?;
        s.removed_fields = removed.len();
        if !removed.is_empty() {
            event(s, "columns_cleaned", format!("已清理未映射遗留列：{}", removed.join("、")), 0);
        }
        s.columns_cleaned = true;
        persist(s)?;
    }
    // SAP 模块：首页索引列写入「当天日期-全局递增序号」，仅新增记录分配，更新记录保留原编号。
    if s.upsert && !s.seq_ready {
        match primary_field_name(&fields) {
            Some(primary) => {
                s.primary_name = primary.clone();
                s.next_seq = max_primary_seq(c, t, api, &s.base, &s.table, &primary).await?;
                let date = today_date_cn();
                let mut assigned = 0usize;
                for rec in &mut s.records {
                    if rec.get("record_id").is_some() {
                        continue;
                    }
                    let next = s.next_seq + 1;
                    s.next_seq = next;
                    let code = format_primary_code(&date, next);
                    if let Some(rec_fields) = rec["fields"].as_object_mut() {
                        rec_fields.insert(primary.clone(), json!(code));
                    }
                    assigned += 1;
                }
                if assigned > 0 {
                    event(
                        s,
                        "primary_coded",
                        format!("已为 {assigned} 条新增记录生成首页索引编号（{date}-序号）"),
                        0,
                    );
                }
            }
            None => {
                event(s, "primary_missing", "目标表未识别到首页索引列，跳过编号生成", 0);
            }
        }
        s.seq_ready = true;
        persist(s)?;
    }
    if s.records.is_empty() {
        s.started = true;
        s.done = true;
        s.inflight = false;
        event(s, "completed", "没有需要同步的记录", 0);
        persist(s)?;
        return Ok(());
    }
    let start = s.next;
    let updating = s.records[start].get("record_id").is_some();
    let mut end = (start + BATCH).min(s.records.len());
    if let Some(pos) = s.records[start..end]
        .iter()
        .position(|r| r.get("record_id").is_some() != updating)
    {
        end = start + pos;
    }
    if s.upsert && s.records[start..end].iter().any(|record| {
        !record["fields"].as_object().is_some_and(|fields| {
            fields.iter().any(|(name, value)| name != &s.primary_name && !sync_cell_is_blank(value))
        })
    }) {
        return Err("同步批次包含全空业务记录，已阻止写入".into());
    }
    let operation = if updating {
        "batch_update"
    } else {
        "batch_create"
    };
    let verb = if updating { "更新" } else { "新增" };
    s.started = true;
    s.inflight = true;
    event(
        s,
        "batch_start",
        format!("开始{verb}第{}–{}行（尚未确认写入）", start + 1, end),
        end - start,
    );
    persist(s)?;
    let mut request = c
        .post(format!(
            "{api}/open-apis/bitable/v1/apps/{}/tables/{}/records/{operation}",
            s.base, s.table
        ))
        .bearer_auth(t);
    if !updating {
        request = request.query(&[("client_token", s.batch_key.clone())]);
    }
    let d = call(request.json(&json!({"records":s.records[start..end]}))).await?;
    let records = d["records"]
        .as_array()
        .ok_or("写入记录结果缺失，结果未知")?;
    let mut batch_ids = HashSet::new();
    if records.len() != end - start
        || records.iter().any(|r| {
            r["record_id"].as_str().is_none_or(|id| {
                s.ids.iter().any(|old| old == id) || !batch_ids.insert(id.to_string())
            })
        })
    {
        return Err("写入记录数量或标识不完整，结果未知，未继续写入".into());
    }
    if updating {
        let expected: HashSet<_> = s.records[start..end]
            .iter()
            .filter_map(|r| r["record_id"].as_str())
            .map(str::to_string)
            .collect();
        if expected != batch_ids {
            return Err("更新回执与原记录标识不一致，未计入成功".into());
        }
    }
    let count = end - start;
    if updating {
        s.updated_rows += count;
    } else {
        s.inserted_rows += count;
    }
    s.ids.extend(batch_ids);
    s.next = end;
    s.done = end == s.records.len();
    s.inflight = false;
    s.batch_key = uuid();
    event(
        s,
        "batch_completed",
        format!("本批确认{verb}{count}行，累计{}行", s.next),
        count,
    );
    if s.done {
        event(s, "completed", "同步完成", 0);
    }
    persist(s)?;
    Ok(())
}
pub async fn execute(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Step>,
) -> Json<ApiResponse<Value>> {
    if !allowed(peer, &h, !q.session.starts_with("mail-")) {
        return ApiResponse::fail("请在本机页面使用SAP同步");
    }
    if q.session.starts_with("sap-job-") || background::owns(&q.session) {
        return ApiResponse::fail("该 SAP 任务由后台执行，请查看同步进度，不要再次执行批次");
    }
    let Ok(_permit) = WRITES.try_acquire() else {
        return ApiResponse::fail("已有同步写入正在执行，请稍候，不要重复点击");
    };
    wrapped(
        async {
            if !q.confirm {
                return Err("请先确认预览后点击开始同步".into());
            }
            let arc = session(&q.session)?;
            let mut s = arc.lock().await;
            if q.session.starts_with("mail-") && !s.index_column.is_empty() {
                return Err(
                    "这是旧版邮件索引同步任务，请核对后结束；新任务使用发货清单追加模式".into(),
                );
            }
            if !s.upsert && !s.index_column.is_empty() {
                return Err("这是旧版只新增同步会话，请核对旧任务后重新发起按索引更新同步".into());
            }
            if s.done || s.acknowledged || q.offset < s.next || s.error.is_some() || s.inflight {
                return Ok(status(&q.session, &s));
            }
            if q.offset != s.next {
                return Err("同步位置不匹配，请检查本次同步状态".into());
            }
            if chrono::Utc::now().timestamp() - s.created > 3600 {
                let e = "预览已过期，未继续写入；请核对已同步数量后重新预览未完成数据";
                s.error = Some(e.into());
                event(&mut s, "expired", e, 0);
                save(&q.session, &s)?;
                return Ok(status(&q.session, &s));
            }
            if s.paused {
                event(&mut s, "resumed", "继续未完成批次", 0);
            } else if !s.started {
                event(&mut s, "started", "用户确认开始同步", 0);
            }
            s.paused = false;
            s.started = true;
            save(&q.session, &s)?;
            let c = client()?;
            let t = match access(&c, &s.auth).await {
                Ok(t) => t,
                Err(e) => {
                    event(
                        &mut s,
                        "authorization_error",
                        "授权暂不可用，未发起本批写入，保留状态可继续",
                        0,
                    );
                    save(&q.session, &s)?;
                    return Err(e);
                }
            };
            let run = advance(&c, &t, BASE, &mut s, |s| save(&q.session, s)).await;
            if let Err(e) = run {
                event(&mut s, "failed", e.clone(), 0);
                s.error = Some(e);
                let _ = save(&q.session, &s);
            }
            Ok(status(&q.session, &s))
        }
        .await,
    )
}
pub async fn check(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Step>,
) -> Json<ApiResponse<Value>> {
    if !allowed(peer, &h, !q.session.starts_with("mail-")) {
        return ApiResponse::fail("请在本机页面使用SAP同步");
    }
    wrapped(
        async {
            let arc = session(&q.session)?;
            let s = arc.lock().await;
            Ok(status(&q.session, &s))
        }
        .await,
    )
}
#[derive(Deserialize)]
pub struct HistoryQuery {
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    credential: String,
    #[serde(default)]
    session: String,
    #[serde(default)]
    module: String,
}
fn history_rows(mut rows: Vec<Value>, offset: usize) -> Value {
    rows.sort_by(|a, b| {
        b["created"]
            .as_i64()
            .cmp(&a["created"].as_i64())
            .then_with(|| a["session"].as_str().cmp(&b["session"].as_str()))
    });
    let total = rows.len();
    let items: Vec<_> = rows.into_iter().skip(offset).take(20).collect();
    let next = offset + items.len();
    json!({"items":items,"total":total,"next_offset":next,"has_more":next<total})
}
/// Read only local encrypted journals. Does not need to authorize or contact Feishu.
pub async fn history(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<HistoryQuery>,
) -> Json<ApiResponse<Value>> {
    if !allowed(peer, &h, q.module != "mail" && !q.session.starts_with("mail-")) {
        return ApiResponse::fail("请在本机页面查看SAP同步历史");
    }
    wrapped(
        async {
            let mail = q.module == "mail";
            if !q.session.is_empty() {
                if q.session.starts_with("mail-") != mail {
                    return Err("同步历史不属于当前模块".into());
                }
                let arc = session(&q.session)?;
                let s = arc.lock().await;
                return Ok(json!({"item":summary(&q.session,&s),"events":s.events}));
            }
            let mut ids: HashSet<String> = sessions()
                .lock()
                .map_err(|_| "同步历史不可用")?
                .keys()
                .cloned()
                .collect();
            let dir = crate::ws_relay::event_dir().join(if mail {
                "mail-base-sync"
            } else {
                "hana-base-sync"
            });
            match std::fs::read_dir(&dir) {
                Ok(entries) => {
                    for entry in entries {
                        let path = entry.map_err(|_| "历史目录读取失败")?.path();
                        if path.extension().and_then(|x| x.to_str()) == Some("json") {
                            if let Some(id) = path
                                .file_stem()
                                .and_then(|x| x.to_str())
                                .filter(|s| valid(s))
                            {
                                ids.insert(id.into());
                            }
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err("历史目录不可读取，未按空历史处理".into()),
            }
            let mut rows = Vec::new();
            let mut unreadable = 0;
            for id in ids {
                if id.starts_with("mail-") != mail {
                    continue;
                }
                match session(&id) {
                    Ok(arc) => {
                        let s = arc.lock().await;
                        if !s.started
                            && !s.done
                            && s.next == 0
                            && s.error.is_none()
                            && !s.acknowledged
                        {
                            continue;
                        }
                        if q.credential.is_empty() || s.auth.credential == q.credential {
                            rows.push(summary(&id, &s));
                        }
                    }
                    Err(_) => unreadable += 1,
                }
            }
            let mut data = history_rows(rows, q.offset);
            data["unreadable"] = json!(unreadable);
            Ok(data)
        }
        .await,
    )
}
#[derive(Deserialize)]
pub struct Note {
    session: String,
    action: String,
}
pub async fn note(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Note>,
) -> Json<ApiResponse<Value>> {
    if !allowed(peer, &h, !q.session.starts_with("mail-")) {
        return ApiResponse::fail("请在本机页面使用SAP同步");
    }
    wrapped(
        async {
            if background::owns(&q.session) {return Err("后台同步仍在运行，请先停止后续批次".into());}
            let arc = session(&q.session)?;
            let mut s = arc.lock().await;
            match q.action.as_str() {
                "paused" if !s.done && !s.acknowledged && !s.inflight => {
                    s.paused = true;
                    event(&mut s, "paused", "用户停止后续批次，成功数据保留", 0);
                }
                "acknowledged" => {
                    s.acknowledged = true;
                    event(
                        &mut s,
                        "ended",
                        "用户已核对并结束此次同步（不删除或回滚云端数据）",
                        0,
                    );
                }
                _ => return Err("当前同步状态不支持该操作".into()),
            }
            save(&q.session, &s)?;
            Ok(status(&q.session, &s))
        }
        .await,
    )
}
#[derive(Deserialize)]
pub struct MailCache {
    key: String,
    #[serde(default)]
    value: Option<Value>,
}
pub async fn mail_cache(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<MailCache>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机页面读取邮件同步缓存");
    }
    wrapped((|| {
        if !valid(&q.key) {
            return Err("邮件缓存标识无效".into());
        }
        let dir = crate::ws_relay::event_dir()
            .join("mail-base-sync")
            .join("cache");
        let path = dir.join(format!("{}.json", q.key));
        if let Some(value) = q.value {
            let text = serde_json::to_string(&value).map_err(|_| "缓存数据无效")?;
            if text.len() > 32 * 1024 * 1024 {
                return Err("缓存超过32MiB，未截断或覆盖".into());
            }
            let encrypted =
                crate::secure_store::seal_line(&text).ok_or("邮件缓存加密失败，未写明文")?;
            std::fs::create_dir_all(&dir).map_err(|_| "无法创建邮件同步缓存目录")?;
            let temp = path.with_extension("tmp");
            std::fs::write(&temp, encrypted).map_err(|_| "缓存写入失败")?;
            crate::credentials::restrict(&temp);
            std::fs::rename(&temp, &path).map_err(|_| "缓存保存失败")?;
            Ok(json!({"saved":true,"directory":dir}))
        } else {
            match std::fs::read_to_string(&path) {
                Ok(raw) => {
                    let text = crate::secure_store::open_line(&raw).ok_or("缓存无法解密")?;
                    let value: Value = serde_json::from_str(&text).map_err(|_| "缓存无法解析")?;
                    Ok(json!({"value":value,"directory":dir}))
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    Ok(json!({"value":null,"directory":dir}))
                }
                Err(_) => Err("缓存读取失败，未按空缓存处理".into()),
            }
        }
    })())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sap_own_lan_origin_is_local_but_other_devices_and_origins_are_not() {
        let endpoint = "192.168.1.18:8899".parse().unwrap();
        let browser = "192.168.1.18:52000".parse().unwrap();
        let mut h = HeaderMap::new();
        h.insert("host", "192.168.1.18:8899".parse().unwrap());
        h.insert("origin", "http://192.168.1.18:8899".parse().unwrap());
        assert!(sap_lan_origin(browser, &h, endpoint)); // LAN HTTP can omit Sec-Fetch-Site.
        assert!(!sap_lan_origin("192.168.1.19:52000".parse().unwrap(), &h, endpoint));
        assert!(!sap_lan_origin(browser, &h, "192.168.1.18:8900".parse().unwrap()));
        h.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(!sap_lan_origin(browser, &h, endpoint));
        h.remove("sec-fetch-site");
        h.insert("origin", "http://localhost:3000".parse().unwrap());
        assert!(!sap_lan_origin(browser, &h, endpoint));
        h.remove("origin");
        assert!(!sap_lan_origin(browser, &h, endpoint));
    }
    #[tokio::test]
    async fn sap_job_idle_on_this_hosts_advertised_lan_address() {
        let ip: std::net::IpAddr = crate::test_mcp::lan_ip().parse().unwrap();
        let endpoint = SocketAddr::new(ip,8899);
        set_local_endpoint(endpoint);
        let mut h = HeaderMap::new();
        h.insert("host", endpoint.to_string().parse().unwrap());
        h.insert("origin", format!("http://{endpoint}").parse().unwrap());
        let peer=SocketAddr::new(ip,52000);
        if !ip.is_loopback(){assert!(!allowed(peer,&h,false));}
        let q=serde_json::from_value(json!({"action":"status"})).unwrap();
        let res=background::handle(ConnectInfo(peer), h, Json(q)).await.0;
        assert!(res.success,"{}",res.message);
    }
    fn col(n: &str, l: &str, t: &str) -> Column {
        Column {
            name: n.into(),
            label: l.into(),
            hana_type: t.into(),
        }
    }
    #[test]
    fn drive_only_query_and_page() {
        let root = Cursor {
            kind: "drive".into(),
            token: String::new(),
            parent: String::new(),
            page: String::new(),
            path: "用户云盘".into(),
        };
        let q = drive_query(&root).unwrap();
        assert!(q.contains(&("folder_token", String::new())));
        assert!(q.contains(&("page_size", "200".into())));
        for kind in ["search", "spaces", "wiki"] {
            assert!(drive_query(&Cursor {
                kind: kind.into(),
                ..root.clone()
            })
            .is_err());
        }
        let r=drive_page(root.clone(),&json!({"files":[{"token":"folder1","name":"子目录","type":"folder"},{"token":"base1","name":"目标","type":"bitable","url":"https://fixture.feishu.cn/base/base1"},{"token":"base1","name":"目标重复","type":"bitable"},{"token":"sheet1","type":"sheet"}],"has_more":true,"next_page_token":"next"})).unwrap();
        assert_eq!(r["items"].as_array().unwrap().len(), 1);
        assert_eq!(r["items"][0]["token"], "base1");
        assert_eq!(r["children"].as_array().unwrap().len(), 2);
        assert!(r["children"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["kind"] == "drive"));
        let next = Cursor {
            page: "next".into(),
            ..root.clone()
        };
        assert!(drive_query(&next)
            .unwrap()
            .contains(&("page_token", "next".into())));
        assert!(drive_page(
            next,
            &json!({"files":[],"has_more":true,"next_page_token":"next"})
        )
        .is_err());
        assert!(drive_page(root, &json!({"files":[],"has_more":true})).is_err());
    }
    #[test]
    fn identifiers_preserved() {
        assert_eq!(
            new_field(
                &col("BELNR", "凭证编号", "BIGINT"),
                [json!("0000123")].into_iter()
            )["type"],
            1
        );
        assert_eq!(
            convert(&json!("0000123"), &json!({"type":1})).unwrap(),
            "0000123"
        );
        assert!(number("000123").is_err());
        assert!(number("1234567890123456789").is_err());
    }
    #[test]
    fn numeric_and_checkbox() {
        assert_eq!(number("-12.25").unwrap(), -12.25);
        assert!(number("1,000").is_err());
        assert!(number("NaN").is_err());
        assert_eq!(convert(&json!("是"), &json!({"type":7})).unwrap(), true);
        assert!(convert(&json!("maybe"), &json!({"type":7})).is_err());
    }
    #[test]
    fn primary_sequence_is_unpadded_and_legacy_numbers_still_count() {
        assert_eq!(format_primary_code("2026-12-28", 1), "2026-12-28-1");
        assert_eq!(format_primary_code("2026-12-28", 10), "2026-12-28-10");
        let previous = parse_code_seq("2026-12-27-0011").unwrap();
        assert_eq!(format_primary_code("2026-12-28", previous + 1), "2026-12-28-12");
        assert_eq!(parse_code_seq("2026-12-28-12"), Some(12));
    }
    #[test]
    fn date_strict_timezone() {
        assert_eq!(
            date("20261217").unwrap(),
            date("2026-12-17T00:00:00+08:00").unwrap()
        );
        assert_eq!(date("2026/12/17").unwrap(), date("2026-12-17").unwrap());
        assert!(date("2026-02-30").is_err());
    }
    #[test]
    fn select_exact() {
        let f = json!({"type":3,"property":{"options":[{"name":"完成"}]}});
        assert!(convert(&json!("完成了"), &f).is_err());
        assert_eq!(convert(&json!("完成"), &f).unwrap(), "完成");
    }
    #[test]
    fn readonly_and_complex_blocked() {
        for kind in [11, 17, 18, 19, 20, 21, 22, 23, 1001, 1002, 1003, 1004, 1005] {
            assert!(convert(&Value::Null, &json!({"type":kind})).is_err());
        }
    }
    #[test]
    fn mapping_conflicts() {
        let cols = [col("A", "甲", "NVARCHAR"), col("B", "甲", "NVARCHAR")];
        assert!(!plan(&cols, &[vec![json!(1), json!(2)]], &[])
            .unwrap()
            .2
            .is_empty());
        // 别名列与历史原名列并存：优先采用别名列，不判为歧义。
        let f = [
            json!({"field_name":"A","type":1}),
            json!({"field_name":"甲","type":1}),
        ];
        let (maps, _, errors, _) = plan(&cols[..1], &[vec![json!(1)]], &f).unwrap();
        assert!(errors.is_empty());
        assert_eq!(maps[0].field["field_name"], "甲");
        // 别名组内出现两个同名列，仍判定歧义。
        let f2 = [
            json!({"field_name":"甲","type":1}),
            json!({"field_name":"甲","type":1}),
        ];
        assert!(!plan(&cols[..1], &[vec![json!(1)]], &f2)
            .unwrap()
            .2
            .is_empty());
    }
    #[test]
    fn unaliased_column_falls_back_to_original_name() {
        let cols = [
            col("BELNR", "会计凭证编号", "NVARCHAR"),
            col("HIDDEN", "HIDDEN", "NVARCHAR"),
        ];
        let rows = [vec![json!("001"), json!("x")]];
        let (maps, records, errors, skipped) =
            plan_indexed(&cols, &rows, &[], &[], true).unwrap();
        assert!(errors.is_empty());
        // 未设别名的字段不再跳过，回退原字段名写入。
        assert_eq!(maps.len(), 2);
        assert_eq!(maps[0].field["field_name"], "会计凭证编号");
        assert_eq!(maps[1].field["field_name"], "HIDDEN");
        assert!(skipped.is_empty());
        assert_eq!(records[0]["fields"]["HIDDEN"], json!("x"));
    }
    #[test]
    fn renamed_column_matches_old_name_and_marks_rename() {
        // 上次按原名 HIDDEN 建列，本次设置别名「隐藏列」：应命中旧列并标记改名迁移。
        let cols = [col("HIDDEN", "隐藏列", "NVARCHAR")];
        let rows = [vec![json!("x")]];
        let fields = [json!({"field_name":"HIDDEN","type":1,"field_id":"f1"})];
        let (maps, _, errors, _) = plan_indexed(&cols, &rows, &fields, &[], true).unwrap();
        assert!(errors.is_empty());
        assert_eq!(maps.len(), 1);
        assert!(maps[0].rename);
        assert_eq!(maps[0].old_name, "HIDDEN");
        assert_eq!(maps[0].field["field_name"], "隐藏列");
        assert_eq!(maps[0].field["field_id"], "f1");
    }
    #[test]
    fn preview_full_rows_and_null() {
        let cols = [col("A", "甲", "NVARCHAR")];
        let rows: Vec<_> = (0..501)
            .map(|i| {
                vec![if i == 0 {
                    Value::Null
                } else {
                    json!(i.to_string())
                }]
            })
            .collect();
        let (maps, records, errors, skipped) = plan(&cols, &rows, &[]).unwrap();
        assert!(errors.is_empty());
        // 首行整行为空（Null）不生成记录，其余 500 行保留。
        assert_eq!(records.len(), 500);
        assert!(maps[0].create);
        assert_eq!(records[0]["fields"]["甲"], json!("1"));
        assert!(skipped.iter().any(|s| s.contains("无有效数据")));
    }
    #[test]
    fn blank_rows_are_skipped_without_empty_records() {
        let cols = [col("A", "甲", "NVARCHAR"), col("B", "乙", "NVARCHAR")];
        let rows = vec![
            vec![Value::Null, Value::Null],
            vec![json!("abc"), json!("")],
            vec![json!(""), json!("")],
            vec![json!(""), Value::Null],
        ];
        let (_, records, errors, skipped) = plan(&cols, &rows, &[]).unwrap();
        assert!(errors.is_empty());
        // 只有第二行（A 有值 abc）保留；其余整行空白均被跳过。
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["fields"]["甲"], json!("abc"));
        assert!(skipped.iter().any(|s| s.contains("3 行无有效数据")));
    }
    #[test]
    fn sap_first_sync_skips_blank_source_rows_before_index_validation() {
        let cols = [col("A", "编号", "NVARCHAR"), col("B", "状态", "NVARCHAR")];
        let fields = [json!({"field_name":"状态","type":4,"field_id":"fld2","property":{"options":[]}})];
        let rows = vec![vec![Value::Null,json!("[]")],vec![json!("  "),Value::Null],vec![json!("001"),Value::Null]];
        let (_, records, errors, skipped) = plan_indexed(&cols,&rows,&fields,&["A".into()],true).unwrap();
        assert!(errors.is_empty());
        assert_eq!(records.len(),1);
        assert_eq!(records[0]["fields"]["编号"],"001");
        assert!(skipped.iter().any(|s|s.contains("2 行无有效数据")));
    }
    #[tokio::test]
    async fn fields_and_501_records_are_serial_and_exact() {
        use axum::{
            extract::State,
            routing::{get, post},
            Router,
        };
        #[derive(Default)]
        struct Mock {
            fields: Vec<Value>,
            batches: Vec<usize>,
            keys: HashSet<String>,
            count: usize,
        }
        let shared = Arc::new(Mutex::new(Mock::default()));
        async fn fields(State(s): State<Arc<Mutex<Mock>>>) -> Json<Value> {
            Json(json!({"code":0,"data":{"items":s.lock().unwrap().fields,"has_more":false}}))
        }
        async fn create(
            State(s): State<Arc<Mutex<Mock>>>,
            axum::extract::Query(q): axum::extract::Query<HashMap<String, String>>,
            Json(mut f): Json<Value>,
        ) -> Json<Value> {
            let mut s = s.lock().unwrap();
            assert!(s.batches.is_empty());
            assert!(s.keys.insert(q["client_token"].clone()));
            f["field_id"] = json!(format!("fld{}", s.fields.len()));
            s.fields.push(f.clone());
            Json(json!({"code":0,"data":{"field":f}}))
        }
        async fn batch(
            State(s): State<Arc<Mutex<Mock>>>,
            axum::extract::Query(q): axum::extract::Query<HashMap<String, String>>,
            Json(body): Json<Value>,
        ) -> Json<Value> {
            let mut s = s.lock().unwrap();
            assert_eq!(s.fields.len(), 2);
            assert!(s.keys.insert(q["client_token"].clone()));
            let rows = body["records"].as_array().unwrap();
            s.batches.push(rows.len());
            let mut records = Vec::new();
            for r in rows {
                assert_eq!(r["fields"]["编号"], format!("{:08}", s.count % 501));
                records.push(json!({"record_id":format!("rec{}",s.count),"fields":r["fields"]}));
                s.count += 1;
            }
            Json(json!({"code":0,"data":{"records":records}}))
        }
        let app = Router::new()
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/fields",
                get(fields).post(create),
            )
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/records/batch_create",
                post(batch),
            )
            .with_state(shared.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let cols = [
            col("BELNR", "编号", "NVARCHAR"),
            col("AMOUNT", "金额", "DECIMAL"),
        ];
        let rows: Vec<_> = (0..501)
            .map(|i| vec![json!(format!("{i:08}")), json!("12.25")])
            .collect();
        let (mappings, records, errors, _) = plan(&cols, &rows, &[]).unwrap();
        assert!(errors.is_empty());
        let mut s = Session {
            auth: Auth {
                credential: "mock".into(),
                state: "mock".into(),
            },
            base: "base".into(),
            table: "table".into(),
            mappings,
            records,
            created: 0,
            next: 0,
            new_fields: 0,
            started: false,
            done: false,
            inflight: false,
            batch_key: uuid(),
            error: None,
            ids: Vec::new(),
            events: Vec::new(),
            context: Context::default(),
            updated: 0,
            paused: false,
            acknowledged: false,
            index_column: String::new(),
            index_target: String::new(),
            index_columns: Vec::new(),
            index_targets: Vec::new(),
            filtered: false,
            index_skipped: 0,
            index_total: 0,
            upsert: true,
            inserted_rows: 0,
            updated_rows: 0,
            ..Default::default()
        };
        let c = reqwest::Client::builder().no_proxy().build().unwrap();
        // Drop the initiating task handle before any batches run (no browser polling).
        let (finished, result) = tokio::sync::oneshot::channel();
        let worker_client=c.clone();
        drop(tokio::spawn(async move {
            background::drive("mock-background", &mut s, &std::sync::atomic::AtomicBool::new(false), &worker_client, &format!("http://{addr}"), |_| async { Ok("mock".to_string()) }, |_| Ok(())).await.unwrap();
            let _=finished.send(s);
        }));
        let s=tokio::time::timeout(Duration::from_secs(15),result).await.unwrap().unwrap();
        assert!(s.done);
        assert_eq!(shared.lock().unwrap().batches, vec![200, 200, 101]);
        assert_eq!(s.next, 501);
        assert_eq!(s.ids.len(), 501);
        assert_eq!(s.new_fields, 2);
        assert_eq!(
            s.events
                .iter()
                .filter(|e| e.kind == "field_created")
                .count(),
            2
        );
        assert_eq!(
            s.events
                .iter()
                .filter(|e| e.kind == "batch_completed")
                .map(|e| e.rows)
                .sum::<usize>(),
            501
        );
        assert_eq!(s.events.last().unwrap().kind, "completed");
        assert_eq!(summary("fixture", &s)["state"], "completed");
        // A fresh append session repeats every source row without reading/deleting existing records.
        let mut second: Session =
            serde_json::from_value(serde_json::to_value(&s).unwrap()).unwrap();
        second.next = 0;
        second.started = false;
        second.done = false;
        second.ids.clear();
        second.events.clear();
        second.inserted_rows = 0;
        second.updated_rows = 0;
        second.upsert = false;
        second.batch_key = uuid();
        while !second.done {
            advance(&c, "mock", &format!("http://{addr}"), &mut second, |_| {
                Ok(())
            })
            .await
            .unwrap();
        }
        assert_eq!(
            shared.lock().unwrap().batches,
            vec![200, 200, 101, 200, 200, 101]
        );
        assert_eq!(second.inserted_rows, 501);
        assert_eq!(second.updated_rows, 0);
        assert_eq!(shared.lock().unwrap().count, 1002);
        task.abort();
    }
    #[tokio::test]
    async fn schema_drift_prevents_any_writes() {
        use axum::{
            extract::State,
            routing::{get, post},
            Router,
        };
        let writes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        async fn fields() -> Json<Value> {
            Json(
                json!({"code":0,"data":{"items":[{"field_name":"既有字段","type":2,"field_id":"fldA"}],"has_more":false}}),
            )
        }
        async fn write(State(n): State<Arc<std::sync::atomic::AtomicUsize>>) -> Json<Value> {
            n.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Json(json!({"code":0,"data":{}}))
        }
        let app = Router::new()
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/fields",
                get(fields).post(write),
            )
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/records/batch_create",
                post(write),
            )
            .with_state(writes.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let cols = [
            col("NEW", "新字段", "NVARCHAR"),
            col("A", "既有字段", "NVARCHAR"),
        ];
        let fields = [json!({"field_name":"既有字段","type":1,"field_id":"fldA"})];
        let (mappings, records, _, _) = plan(&cols, &[vec![json!("x"), json!("y")]], &fields).unwrap();
        let mut s = Session {
            auth: Auth {
                credential: "mock".into(),
                state: "mock".into(),
            },
            base: "base".into(),
            table: "table".into(),
            mappings,
            records,
            created: 0,
            next: 0,
            new_fields: 0,
            started: false,
            done: false,
            inflight: false,
            batch_key: uuid(),
            error: None,
            ids: Vec::new(),
            events: Vec::new(),
            context: Context::default(),
            updated: 0,
            paused: false,
            acknowledged: false,
            index_column: String::new(),
            index_target: String::new(),
            index_columns: Vec::new(),
            index_targets: Vec::new(),
            filtered: false,
            index_skipped: 0,
            index_total: 0,
            upsert: true,
            inserted_rows: 0,
            updated_rows: 0,
            ..Default::default()
        };
        assert!(advance(
            &reqwest::Client::builder().no_proxy().build().unwrap(),
            "mock",
            &format!("http://{addr}"),
            &mut s,
            |_| Ok(())
        )
        .await
        .is_err());
        assert_eq!(writes.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(s.next, 0);
        task.abort();
    }
    #[test]
    fn history_paging_and_summary_do_not_expose_records() {
        let rows: Vec<_> = (0..25)
            .map(|i| json!({"session":format!("fixture{i}"),"created":i}))
            .collect();
        let page = history_rows(rows.clone(), 0);
        assert_eq!(page["items"].as_array().unwrap().len(), 20);
        assert_eq!(page["items"][0]["created"], 24);
        assert_eq!(page["total"], 25);
        assert_eq!(page["has_more"], true);
        let page2 = history_rows(rows, 20);
        assert_eq!(page2["items"].as_array().unwrap().len(), 5);
        assert_eq!(page2["has_more"], false);
        let s = Session {
            auth: Auth {
                credential: "mock".into(),
                state: "private-state".into(),
            },
            base: "base".into(),
            table: "table".into(),
            mappings: vec![],
            records: vec![json!({"sensitive":"never-return"})],
            created: 1,
            next: 0,
            new_fields: 0,
            started: true,
            done: false,
            inflight: true,
            batch_key: uuid(),
            error: None,
            ids: vec![],
            events: vec![],
            context: Context::default(),
            updated: 0,
            paused: false,
            acknowledged: false,
            index_column: String::new(),
            index_target: String::new(),
            index_columns: Vec::new(),
            index_targets: Vec::new(),
            filtered: false,
            index_skipped: 0,
            index_total: 0,
            upsert: true,
            inserted_rows: 0,
            updated_rows: 0,
            ..Default::default()
        };
        let row = summary("fixture", &s);
        assert_eq!(row["state"], "unknown");
        assert_eq!(row["synced"], 0);
        assert_eq!(row["remaining"], 1);
        assert!(!row.to_string().contains("never-return"));
        assert!(!row.to_string().contains("private-state"));
        let mut old = serde_json::to_value(&s).unwrap();
        for name in ["events", "context", "updated", "paused", "acknowledged"] {
            old.as_object_mut().unwrap().remove(name);
        }
        let restored: Session = serde_json::from_value(old).unwrap();
        assert!(restored.events.is_empty());
        assert_eq!(restored.next, 0);
    }
    #[test]
    fn mail_and_sap_journals_are_separate() {
        let mail = journal("mail-fixture");
        let sap = journal("fixture");
        assert_eq!(
            mail.parent().unwrap().file_name().unwrap(),
            "mail-base-sync"
        );
        assert_eq!(sap.parent().unwrap().file_name().unwrap(), "hana-base-sync");
        assert!(valid("mail-fixture"));
        assert!(!valid("../../escape"));
    }
    #[test]
    fn mail_scalar_fields_preserve_ids_and_extra_columns() {
        let cols = [
            col("送货单号", "送货单号", "NVARCHAR"),
            col("电话", "电话", "NVARCHAR"),
            col("地址", "地址", "NVARCHAR"),
        ];
        let rows = [vec![
            json!("00001"),
            json!("13800000001"),
            json!(" 原始地址\n第二行"),
        ]];
        let (m, r, e, _) = plan(&cols, &rows, &[]).unwrap();
        assert!(e.is_empty());
        assert!(m.iter().all(|x| x.field["type"] == 1));
        assert_eq!(r[0]["fields"]["送货单号"], "00001");
        assert_eq!(r[0]["fields"]["地址"], " 原始地址\n第二行");
    }
    #[test]
    fn no_network_or_malicious_targets() {
        assert!(!valid("a/../../x"));
        assert!(!valid(""));
        let mut h = HeaderMap::new();
        h.insert("host", "127.0.0.1:8899".parse().unwrap());
        assert!(local("127.0.0.1:1".parse().unwrap(), &h));
        h.insert("origin", "https://evil.example".parse().unwrap());
        assert!(!local("127.0.0.1:1".parse().unwrap(), &h));
    }
    #[tokio::test]
    async fn target_blank_cleanup_checks_all_pages_and_rechecks_before_deleting() {
        use axum::{extract::{Query, State}, routing::{get, post}, Router};
        async fn list(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
            assert!(!q.contains_key("view_id") && !q.contains_key("field_names"));
            let next = q.contains_key("page_token");
            let items = if next {json!([
                {"record_id":"rec2","fields":{"索引":"  ","其他":[]}},
                {"record_id":"rec_false","fields":{"复选框":false}},
                {"record_id":"rec_unknown"}
            ])} else {json!([
                {"record_id":"rec1","fields":{}},
                {"record_id":"rec_changed","fields":{"索引":null}},
                {"record_id":"rec_hidden","fields":{"未映射字段":"保留"}},
                {"record_id":"rec_zero","fields":{"数字":0}}
            ])};
            Json(json!({"code":0,"data":{"items":items,"has_more":!next,"page_token":"next"}}))
        }
        async fn recheck(Json(q): Json<Value>) -> Json<Value> {
            assert_eq!(q["record_ids"], json!(["rec1","rec_changed","rec2"]));
            Json(json!({"code":0,"data":{"records":[
                {"record_id":"rec1","fields":{}},
                {"record_id":"rec_changed","fields":{"后来填入":"保留"}},
                {"record_id":"rec2","fields":{"索引":" "}}
            ]}}))
        }
        async fn delete(State(bad): State<bool>, Json(q): Json<Value>) -> Json<Value> {
            assert_eq!(q["records"], json!(["rec1","rec2"]));
            Json(json!({"code":0,"data":{"records":[{"record_id":"rec1","deleted":true},{"record_id":"rec2","deleted":!bad}]}}))
        }
        const RECORDS: &str = "/open-apis/bitable/v1/apps/base/tables/table/records";
        for bad in [false, true] {
            let app = Router::new().route(RECORDS, get(list))
                .route(&format!("{RECORDS}/batch_get"), post(recheck))
                .route(&format!("{RECORDS}/batch_delete"), post(delete)).with_state(bad);
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let api = format!("http://{}",listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener,app).await.unwrap() });
            let mut s = Session{base:"base".into(), table:"table".into(), ..Default::default()};
            let persisted=Mutex::new(Vec::new());
            let result=cleanup_blank_targets(&reqwest::Client::builder().no_proxy().build().unwrap(), "mock", &api, &mut s, &|s| {
                persisted.lock().unwrap().push(s.inflight);
                Ok(())
            }).await;
            assert_eq!(result.is_err(),bad);
            assert_eq!(s.inflight,bad);
            assert_eq!(s.blank_records_checked,!bad);
            assert!(persisted.lock().unwrap()[0]);
            assert_eq!(s.events.iter().filter(|e| e.kind=="blank_records_cleaned").count(), usize::from(!bad));
            assert_eq!(s.next,0); // cleanup is not a synced business row
            server.abort();
        }
    }
    #[test]
    fn target_empty_detector_does_not_treat_unknown_shapes_as_blank() {
        assert!(!target_record_is_blank(&json!({"fields":null})));
        assert!(!target_record_is_blank(&json!({"fields":{"标题":[{"text":"链接","link":"https://example.test"}]}})));
        assert!(!target_record_is_blank(&json!({"fields":{"编号":"2026-12-28-0001"}})));
        assert!(target_record_is_blank(&json!({"fields":{"索引":" \t ","文本":null,"列表":[]}})));
    }
    #[tokio::test]
    async fn index_fields_map_as_ordinary_columns_and_primary_is_kept() {
        use axum::{
            extract::State,
            routing::{get, post},
            Router,
        };
        #[derive(Default)]
        struct Mock {
            added: Vec<Value>,
            updated: Vec<Value>,
            blanks_deleted: usize,
        }
        let shared = Arc::new(Mutex::new(Mock::default()));
        async fn fields(State(_s): State<Arc<Mutex<Mock>>>) -> Json<Value> {
            Json(
                json!({"code":0,"data":{"items":[
                    {"field_name":"默认索引","field_id":"fld0","type":1,"ui_type":"Text","property":null,"is_primary":true},
                    {"field_name":"编号","field_id":"fld1","type":1,"ui_type":"Text","property":null},
                ],"has_more":false}}),
            )
        }
        async fn records_get(State(s): State<Arc<Mutex<Mock>>>) -> Json<Value> {
            let mut items=Vec::new();
            if s.lock().unwrap().blanks_deleted==0 {
                items.extend((0..5).map(|i|json!({"record_id":format!("blank{i}"),"fields":{}})));
            }
            items.extend([json!({"record_id":"r1","fields":{"编号":"001"}}),json!({"record_id":"r2","fields":{"编号":"003"}})]);
            Json(json!({"code":0,"data":{"items":items,"has_more":false}}))
        }
        async fn blank_get(Json(q):Json<Value>)->Json<Value>{
            let records:Vec<_>=q["record_ids"].as_array().unwrap().iter().map(|id|json!({"record_id":id,"fields":{}})).collect();
            Json(json!({"code":0,"data":{"records":records}}))
        }
        async fn blank_delete(State(s):State<Arc<Mutex<Mock>>>,Json(q):Json<Value>)->Json<Value>{
            let mut m=s.lock().unwrap();
            assert_eq!(m.blanks_deleted,0);
            assert_eq!(q["records"],json!(["blank0","blank1","blank2","blank3","blank4"]));
            m.blanks_deleted=5;
            let records:Vec<_>=q["records"].as_array().unwrap().iter().map(|id|json!({"record_id":id,"deleted":true})).collect();
            Json(json!({"code":0,"data":{"records":records}}))
        }
        async fn batch(State(s): State<Arc<Mutex<Mock>>>, Json(body): Json<Value>) -> Json<Value> {
            let mut m = s.lock().unwrap();
            assert_eq!(m.blanks_deleted, 5, "clean placeholders before the first write");
            let rows = body["records"].as_array().unwrap().clone();
            assert_eq!(rows.len(), 1);
            assert!(rows[0]["fields"]["编号"].as_str().is_some_and(|key| !key.trim().is_empty()));
            assert!(rows[0]["fields"]["默认索引"].as_str().is_some_and(|code| !code.is_empty()));
            m.added.extend(rows.clone());
            let out:Vec<_>=rows.iter().map(|r|json!({"record_id":format!("new{}",r["fields"]["编号"].as_str().unwrap()),"fields":r["fields"]})).collect();
            Json(json!({"code":0,"data":{"records":out}}))
        }
        async fn update(State(s): State<Arc<Mutex<Mock>>>, Json(body): Json<Value>) -> Json<Value> {
            let mut m = s.lock().unwrap();
            assert_eq!(m.blanks_deleted, 5, "clean placeholders before updating existing records");
            let rows = body["records"].as_array().unwrap().clone();
            assert_eq!(rows.len(), 1);
            assert!(rows[0]["record_id"] == "r1" || rows[0]["record_id"] == "r2");
            m.updated.extend(rows.clone());
            Json(json!({"code":0,"data":{"records":rows}}))
        }
        let app = Router::new()
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/fields",
                get(fields),
            )
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/records",
                get(records_get),
            )
            .route("/open-apis/bitable/v1/apps/base/tables/table/records/batch_get",post(blank_get))
            .route("/open-apis/bitable/v1/apps/base/tables/table/records/batch_delete",post(blank_delete))
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/records/batch_create",
                post(batch),
            )
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/records/batch_update",
                post(update),
            )
            .with_state(shared.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let cols = [col("BELNR", "编号", "NVARCHAR")];
        let rows = [
            vec![json!("001")],
            vec![json!("002")],
            vec![json!("002")],
            vec![json!("003")],
            vec![json!("004")],
        ];
        let fields = [
            json!({"field_name":"默认索引","field_id":"fld0","type":1,"ui_type":"Text","property":null,"is_primary":true}),
            json!({"field_name":"编号","field_id":"fld1","type":1,"ui_type":"Text","property":null}),
        ];
        let (mappings, records, errors, _) = plan_indexed(&cols, &rows, &fields, &["BELNR".to_string()], false).unwrap();
        assert!(errors.is_empty());
        assert!(mappings[0].index);
        assert_eq!(mappings[0].field["field_name"], "编号");
        // The index field matches an existing ordinary column; the primary field is not renamed.
        assert!(!mappings[0].create);
        let mut s = Session {
            auth: Auth {
                credential: "mock".into(),
                state: "mock".into(),
            },
            base: "base".into(),
            table: "table".into(),
            mappings,
            records,
            created: 0,
            next: 0,
            new_fields: 0,
            started: false,
            done: false,
            inflight: false,
            batch_key: uuid(),
            error: None,
            ids: Vec::new(),
            events: Vec::new(),
            context: Context::default(),
            updated: 0,
            paused: false,
            acknowledged: false,
            index_column: "BELNR".into(),
            index_target: "编号".into(),
            index_columns: vec!["BELNR".into()],
            index_targets: vec!["编号".into()],
            filtered: false,
            index_skipped: 0,
            index_total: 0,
            upsert: true,
            inserted_rows: 0,
            updated_rows: 0,
            ..Default::default()
        };
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        while !s.done {
            advance(&client, "mock", &format!("http://{addr}"), &mut s, |_| {
                Ok(())
            })
            .await
            .unwrap();
        }
        let m = shared.lock().unwrap();
        assert_eq!(m.blanks_deleted, 5);
        assert_eq!(m.added.len(), 2);
        assert_eq!(m.updated.len(), 2);
        drop(m);
        assert!(s.done);
        assert_eq!(s.next, 4);
        assert_eq!(s.index_total, 5);
        assert_eq!(s.index_skipped, 1);
        assert_eq!(s.ids.len(), 4);
        assert_eq!(s.updated_rows, 2);
        assert_eq!(s.inserted_rows, 2);
        task.abort();
    }
    #[test]
    fn indexed_records_reject_conflicting_source_values() {
        let known = HashMap::from([("001".into(), "rec1".into())]);
        let rows = vec![
            json!({"fields":{"编号":"001","内容":"new"}}),
            json!({"fields":{"编号":"002","内容":"second"}}),
            json!({"fields":{"编号":"002","内容":"second"}}),
        ];
        let targets = vec!["编号".to_string()];
        let (result, duplicates) = indexed_records(&rows, &targets, &known).unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(duplicates, 1);
        assert_eq!(result[0]["record_id"], "rec1");
        assert!(result[1].get("record_id").is_none());
        assert!(indexed_records(
            &[
                rows[0].clone(),
                json!({"fields":{"编号":"001","内容":"different"}})
            ],
            &targets,
            &known
        )
        .is_err());
        assert!(indexed_records(&[json!({"fields":{"编号":""}})], &targets, &known).is_err());
    }
    #[test]
    fn composite_key_matches_on_multiple_index_fields() {
        let targets = vec!["公司".to_string(), "单号".to_string()];
        let known = HashMap::from([("A\u{1F}001".into(), "rec1".into())]);
        let rows = vec![
            json!({"fields":{"公司":"A","单号":"001","内容":"hit"}}),
            json!({"fields":{"公司":"A","单号":"002","内容":"new"}}),
            json!({"fields":{"公司":"B","单号":"001","内容":"other"}}),
        ];
        let (result, duplicates) = indexed_records(&rows, &targets, &known).unwrap();
        assert_eq!(result.len(), 3);
        assert_eq!(duplicates, 0);
        assert_eq!(result[0]["record_id"], "rec1");
        assert!(result[1].get("record_id").is_none());
        assert!(result[2].get("record_id").is_none());
        // A shared single value must not match when the other composite part differs.
        assert!(indexed_records(
            &[json!({"fields":{"公司":"A","单号":""}})],
            &targets,
            &known
        )
        .is_err());
    }
    #[tokio::test]
    async fn missing_mapping_fields_are_added_before_existing_rows_update_and_repeat_does_not_insert(
    ) {
        use axum::{
            extract::State,
            routing::{get, post},
            Router,
        };
        struct Mock {
            fields: Vec<Value>,
            record: Value,
            created: usize,
            updates: usize,
            order: Vec<String>,
        }
        let shared = Arc::new(Mutex::new(Mock {
            fields: vec![json!({"field_id":"fld0","field_name":"编号","type":1,"is_primary":true})],
            record: json!({"record_id":"rec1","fields":{"编号":"001","非映射字段":"保留"}}),
            created: 0,
            updates: 0,
            order: vec![],
        }));
        async fn fields(State(s): State<Arc<Mutex<Mock>>>) -> Json<Value> {
            Json(json!({"code":0,"data":{"items":s.lock().unwrap().fields,"has_more":false}}))
        }
        async fn create(
            State(s): State<Arc<Mutex<Mock>>>,
            Json(mut body): Json<Value>,
        ) -> Json<Value> {
            let mut m = s.lock().unwrap();
            assert!(body.get("field_id").is_none());
            body["field_id"] = json!(format!("fld{}", m.fields.len()));
            m.fields.push(body.clone());
            m.order.push("field".into());
            Json(json!({"code":0,"data":{"field":body}}))
        }
        async fn list(State(s): State<Arc<Mutex<Mock>>>) -> Json<Value> {
            let m = s.lock().unwrap();
            Json(json!({"code":0,"data":{"items":[m.record],"has_more":false}}))
        }
        async fn update(State(s): State<Arc<Mutex<Mock>>>, Json(body): Json<Value>) -> Json<Value> {
            let mut m = s.lock().unwrap();
            assert_eq!(m.fields.len(), 2);
            assert_eq!(body["records"][0]["record_id"], "rec1");
            assert_eq!(body["records"][0]["fields"]["内容"], "更新内容");
            m.updates += 1;
            m.order.push("update".into());
            for (k, v) in body["records"][0]["fields"].as_object().unwrap() {
                m.record["fields"][k] = v.clone();
            }
            Json(json!({"code":0,"data":{"records":[m.record]}}))
        }
        async fn insert(State(s): State<Arc<Mutex<Mock>>>) -> Json<Value> {
            s.lock().unwrap().created += 1;
            Json(json!({"code":1,"msg":"unexpected insert"}))
        }
        let app = Router::new()
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/fields",
                get(fields).post(create),
            )
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/records",
                get(list),
            )
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/records/batch_update",
                post(update),
            )
            .route(
                "/open-apis/bitable/v1/apps/base/tables/table/records/batch_create",
                post(insert),
            )
            .with_state(shared.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let cols = [
            col("ID", "编号", "NVARCHAR"),
            col("VALUE", "内容", "NVARCHAR"),
        ];
        let rows = [vec![json!("001"), json!("更新内容")]];
        // Snapshot said the field existed, but it has since been removed: must recreate.
        let prior_fields = vec![
            json!({"field_id":"fld0","field_name":"编号","type":1,"is_primary":true}),
            json!({"field_id":"old","field_name":"内容","type":1}),
        ];
        let c = reqwest::Client::builder().no_proxy().build().unwrap();
        for round in 0..2 {
            let fs = if round == 0 {
                prior_fields.clone()
            } else {
                shared.lock().unwrap().fields.clone()
            };
            let (mappings, records, errors, _) = plan_indexed(&cols, &rows, &fs, &["ID".to_string()], false).unwrap();
            assert!(errors.is_empty());
            let mut s = Session {
                auth: Auth {
                    credential: "mock".into(),
                    state: "mock".into(),
                },
                base: "base".into(),
                table: "table".into(),
                mappings,
                records,
                created: 0,
                next: 0,
                new_fields: 0,
                started: false,
                done: false,
                inflight: false,
                batch_key: uuid(),
                error: None,
                ids: vec![],
                events: vec![],
                context: Context::default(),
                updated: 0,
                paused: false,
                acknowledged: false,
                index_column: "ID".into(),
                index_target: "编号".into(),
                index_columns: vec!["ID".into()],
                index_targets: vec!["编号".into()],
                filtered: false,
                index_skipped: 0,
                index_total: 0,
                upsert: true,
                inserted_rows: 0,
                updated_rows: 0,
                ..Default::default()
            };
            while !s.done {
                advance(&c, "mock", &format!("http://{addr}"), &mut s, |_| Ok(()))
                    .await
                    .unwrap();
            }
            assert_eq!(s.updated_rows, 1);
            assert_eq!(s.inserted_rows, 0);
            assert_eq!(s.new_fields, if round == 0 { 1 } else { 0 });
            assert_eq!(s.ids, vec!["rec1"]);
        }
        let m = shared.lock().unwrap();
        assert_eq!(m.created, 0);
        assert_eq!(m.updates, 2);
        assert_eq!(m.fields.len(), 2);
        assert_eq!(m.record["fields"]["非映射字段"], "保留");
        assert_eq!(m.order, vec!["field", "update", "update"]);
        drop(m);
        task.abort();
    }
    #[tokio::test]
    async fn duplicate_remote_index_stops_writes() {
        use axum::{routing::get, Router};
        async fn records() -> Json<Value> {
            Json(
                json!({"code":0,"data":{"items":[{"record_id":"r1","fields":{"编号":"001"}},{"record_id":"r2","fields":{"编号":"001"}}],"has_more":false}}),
            )
        }
        let app = Router::new().route(
            "/open-apis/bitable/v1/apps/base/tables/table/records",
            get(records),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let result = list_index_records(
            &reqwest::Client::builder().no_proxy().build().unwrap(),
            "mock",
            &format!("http://{addr}"),
            "base",
            "table",
            &["编号".to_string()],
        )
        .await;
        assert!(result.unwrap_err().contains("重复"));
        task.abort();
    }
    #[tokio::test]
    async fn empty_record_list_without_items_is_treated_as_empty() {
        use axum::{routing::get, Router};
        async fn records_get() -> Json<Value> {
            Json(json!({"code":0,"data":{"has_more":false,"total":0}}))
        }
        let app = Router::new().route(
            "/open-apis/bitable/v1/apps/base/tables/table/records",
            get(records_get),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let keys = list_index_records(
            &reqwest::Client::builder().no_proxy().build().unwrap(),
            "mock",
            &format!("http://{addr}"),
            "base",
            "table",
            &["会计凭证编号".to_string()],
        )
        .await
        .unwrap();
        assert!(keys.is_empty());
        task.abort();
    }
}
