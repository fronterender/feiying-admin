//! 理文 LMBUS：WebSocket 客户端接入与七张业务表实时展示。
//!
//! 客户端连接 `/api/modules/lmbus/ws` 后，在任意 JSON 消息中携带 `client_name` 完成注册。
//! 页面点击“更新数据”后，服务端广播 `update_request`；客户端用 `table`、`columns`、`rows`
//! 推送结果，最后一份数据保存在内存中并展示到对应页签。服务重启后清空，不写业务数据库。

use async_trait::async_trait;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query,
    },
    response::Response,
    Json,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
};
use tokio::sync::mpsc;

use super::{ModuleContext, ModuleError, ModuleMeta, WorkModule};
use crate::error::ApiResponse;

const MAX_ROWS: usize = 20_000;
const MAX_COLUMNS: usize = 100;
const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;

pub struct LmbusModule;

impl LmbusModule {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl WorkModule for LmbusModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "lmbus".into(),
            title: "理文 LMBUS 系统".into(),
            description: "通过 WebSocket 接收客户端推送，集中展示 Supplier、Freight、Office、Staff Claim、PERN、Sales、DN 七张业务表。".into(),
            icon: "liman".into(),
            version: "0.2.0".into(),
            inputs: Vec::new(),
            has_demo: false,
            subtitle: Some("Lee & Man LMBUS".into()),
            category: Some("办公自动化".into()),
            icon_bg: Some("teal".into()),
            meta_left: Some("7 张数据表".into()),
            meta_right: Some("WebSocket 实时更新".into()),
            status_dot: Some(true),
        }
    }

    async fn run(&self, _input: Value, _ctx: &ModuleContext) -> Result<Value, ModuleError> {
        Err(ModuleError::InvalidInput(
            "请进入模块，通过 WebSocket 客户端更新数据".into(),
        ))
    }
}

struct Client {
    name: String,
    connected_at: i64,
    last_seen: i64,
    /// 页面发给该客户端的待回传请求，用于原始 dataList 未携带 request_id 时关联本次更新。
    pending_requests: HashMap<String, String>,
    tx: mpsc::UnboundedSender<String>,
}

#[derive(Default)]
struct Hub {
    next_id: u64,
    clients: HashMap<u64, Client>,
}

#[derive(Clone)]
struct TableData {
    client_name: String,
    updated_at: i64,
    columns: Vec<String>,
    rows: Vec<Vec<Value>>,
    request_id: String,
    filters: Value,
    query_name: Option<String>,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn hub() -> &'static Mutex<Hub> {
    static HUB: OnceLock<Mutex<Hub>> = OnceLock::new();
    HUB.get_or_init(|| Mutex::new(Hub::default()))
}

fn table_data() -> &'static Mutex<HashMap<String, TableData>> {
    static DATA: OnceLock<Mutex<HashMap<String, TableData>>> = OnceLock::new();
    DATA.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 同时接受旧拼写 Suplier，以及 Staff Claim 的空格、下划线和中划线形式。
fn canonical_table(value: &str) -> Option<&'static str> {
    let key = value
        .trim()
        .to_ascii_lowercase()
        .replace([' ', '_', '-'], "");
    match key.as_str() {
        "supplier" | "suplier" => Some("supplier"),
        "freight" => Some("freight"),
        "office" => Some("office"),
        "staffclaim" => Some("staff_claim"),
        "pern" => Some("pern"),
        "sales" => Some("sales"),
        "dn" => Some("dn"),
        _ => None,
    }
}

fn display_table(key: &str) -> &str {
    match key {
        "supplier" => "Supplier",
        "freight" => "Freight",
        "office" => "Office",
        "staff_claim" => "Staff Claim",
        "pern" => "PERN",
        "sales" => "Sales",
        "dn" => "DN",
        _ => "Unknown",
    }
}

pub async fn ws_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(handle_socket)
}

async fn handle_socket(socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let id = {
        let mut hub = hub().lock().unwrap();
        hub.next_id = hub.next_id.saturating_add(1);
        let id = hub.next_id;
        let ts = now();
        hub.clients.insert(
            id,
            Client {
                name: "未命名客户端".into(),
                connected_at: ts,
                last_seen: ts,
                pending_requests: HashMap::new(),
                tx: tx.clone(),
            },
        );
        id
    };
    let _ = tx.send(
        json!({
            "type": "connected",
            "client_id": id,
            "message": "连接成功，请发送 client_name 注册客户端名称"
        })
        .to_string(),
    );

    let writer = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(frame) = stream.next().await {
        let Ok(message) = frame else { break };
        match message {
            Message::Text(text) => {
                if text.len() > MAX_MESSAGE_BYTES {
                    let _ = tx
                        .send(json!({"type":"error","message":"消息超过 32 MB 限制"}).to_string());
                    continue;
                }
                match serde_json::from_str::<Value>(&text) {
                    Ok(value) => receive_json(id, &value, &tx),
                    Err(_) => {
                        let _ = tx
                            .send(json!({"type":"error","message":"消息必须是 JSON"}).to_string());
                    }
                }
            }
            Message::Binary(bytes) => {
                if bytes.len() <= MAX_MESSAGE_BYTES {
                    match serde_json::from_slice::<Value>(&bytes) {
                        Ok(value) => receive_json(id, &value, &tx),
                        Err(_) => {
                            let _ = tx.send(
                                json!({"type":"error","message":"二进制消息必须包含 JSON"})
                                    .to_string(),
                            );
                        }
                    }
                }
            }
            Message::Ping(_) => {}
            Message::Close(_) => break,
            _ => {}
        }
    }

    hub().lock().unwrap().clients.remove(&id);
    writer.abort();
}

fn receive_json(id: u64, value: &Value, tx: &mpsc::UnboundedSender<String>) {
    let payload = value
        .get("payload")
        .filter(|v| v.is_object())
        .unwrap_or(value);
    let client_name = value
        .get("client_name")
        .or_else(|| payload.get("client_name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(80)
        .collect::<String>();
    {
        let mut hub = hub().lock().unwrap();
        if let Some(client) = hub.clients.get_mut(&id) {
            client.last_seen = now();
            if !client_name.is_empty() {
                client.name = client_name.clone();
            }
        }
    }

    let message_type = value.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if message_type == "ping" {
        let _ = tx.send(json!({"type":"pong","time":now()}).to_string());
        return;
    }

    // 兼容 LMBUS 接口的原始响应：data.dataList 中每项就是一个完整字段对象。
    // 也接受包装消息中的 dataList，字段名原样展示，不做中文映射。
    let data_list = payload
        .get("data")
        .and_then(|v| v.get("dataList"))
        .or_else(|| payload.get("dataList"))
        .and_then(|v| v.as_array());
    let table = match payload
        .get("table")
        .or_else(|| payload.get("dataset"))
        .and_then(|v| v.as_str())
        .and_then(canonical_table)
    {
        Some(table) => table,
        None if data_list.is_some() => "supplier",
        None => {
            if message_type != "hello" && message_type != "register" {
                let _ = tx.send(
                    json!({"type":"error","message":"缺少有效的 table，或消息类型不受支持"})
                        .to_string(),
                );
            }
            return;
        }
    };
    let (columns, rows): (Vec<String>, Vec<Vec<Value>>) = if let Some(raw_rows) = data_list {
        if raw_rows.len() > MAX_ROWS {
            let _ = tx.send(json!({"type":"error","message":"行数不能超过 20000"}).to_string());
            return;
        }
        let mut columns = Vec::new();
        for row in raw_rows {
            let Some(object) = row.as_object() else {
                let _ = tx.send(
                    json!({"type":"error","message":"dataList 中每条记录都必须是字段对象"})
                        .to_string(),
                );
                return;
            };
            for key in object.keys() {
                if !columns.contains(key) {
                    columns.push(key.clone());
                }
            }
        }
        if columns.is_empty() || columns.len() > MAX_COLUMNS {
            let _ = tx
                .send(json!({"type":"error","message":"dataList 须包含 1–100 个字段"}).to_string());
            return;
        }
        let rows = raw_rows
            .iter()
            .map(|row| {
                let object = row.as_object().unwrap();
                columns
                    .iter()
                    .map(|column| object.get(column).cloned().unwrap_or(Value::Null))
                    .collect()
            })
            .collect();
        (columns, rows)
    } else {
        let Some(columns) = payload.get("columns").and_then(|v| v.as_array()) else {
            let _ = tx.send(
                json!({"type":"error","message":"推送数据缺少 columns 数组或 data.dataList"})
                    .to_string(),
            );
            return;
        };
        let Some(rows) = payload.get("rows").and_then(|v| v.as_array()) else {
            let _ = tx.send(json!({"type":"error","message":"推送数据缺少 rows 数组"}).to_string());
            return;
        };
        if columns.is_empty() || columns.len() > MAX_COLUMNS || rows.len() > MAX_ROWS {
            let _ = tx.send(
                json!({"type":"error","message":"列数须为 1–100，行数不能超过 20000"}).to_string(),
            );
            return;
        }
        let columns: Vec<String> = columns
            .iter()
            .map(|c| match c {
                Value::String(s) => s.trim().to_string(),
                Value::Object(_) => c
                    .get("title")
                    .or_else(|| c.get("name"))
                    .or_else(|| c.get("key"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string(),
                _ => String::new(),
            })
            .collect();
        if columns.iter().any(|c| c.is_empty()) {
            let _ = tx.send(json!({"type":"error","message":"columns 中存在空列名"}).to_string());
            return;
        }
        let rows = rows
            .iter()
            .map(|row| match row {
                Value::Array(values) => values.clone(),
                Value::Object(object) => columns
                    .iter()
                    .map(|column| object.get(column).cloned().unwrap_or(Value::Null))
                    .collect(),
                _ => vec![row.clone()],
            })
            .collect();
        (columns, rows)
    };
    let name = hub()
        .lock()
        .unwrap()
        .clients
        .get(&id)
        .map(|c| c.name.clone())
        .unwrap_or_else(|| "未命名客户端".into());
    let mut request_id = payload
        .get("request_id")
        .or_else(|| value.get("request_id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if request_id.is_empty() {
        request_id = hub()
            .lock()
            .unwrap()
            .clients
            .get(&id)
            .and_then(|client| client.pending_requests.get(table).cloned())
            .unwrap_or_default();
    }
    let filters = payload.get("filters").cloned().unwrap_or_else(|| json!({}));
    let query_name = payload
        .get("query_name")
        .or_else(|| payload.get("queryName"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    table_data().lock().unwrap().insert(
        table.to_string(),
        TableData {
            client_name: name,
            updated_at: now(),
            columns,
            rows,
            request_id: request_id.clone(),
            filters,
            query_name,
        },
    );
    if !request_id.is_empty() {
        if let Some(client) = hub().lock().unwrap().clients.get_mut(&id) {
            client.pending_requests.remove(table);
        }
    }
    let _ = tx.send(
        json!({
            "type": "ack",
            "table": display_table(table),
            "table_key": table,
            "request_id": request_id,
        })
        .to_string(),
    );
}

pub async fn status() -> Json<ApiResponse<Value>> {
    let clients: Vec<Value> = hub()
        .lock()
        .unwrap()
        .clients
        .iter()
        .map(|(id, client)| {
            json!({
                "client_id": id,
                "client_name": client.name,
                "connected_at": client.connected_at,
                "last_seen": client.last_seen,
                "status": "connected",
            })
        })
        .collect();
    let tables: Map<String, Value> = table_data()
        .lock()
        .unwrap()
        .iter()
        .map(|(key, data)| {
            (
                key.clone(),
                json!({
                    "client_name": data.client_name,
                    "updated_at": data.updated_at,
                    "row_count": data.rows.len(),
                    "request_id": data.request_id,
                    "filters": data.filters,
                    "query_name": data.query_name,
                }),
            )
        })
        .collect();
    ApiResponse::ok(json!({
        "server": "running",
        "ws_path": "/api/modules/lmbus/ws",
        "clients": clients,
        "tables": tables,
    }))
}

#[derive(Deserialize)]
pub struct DataQuery {
    table: String,
}

pub async fn data(Query(query): Query<DataQuery>) -> Json<ApiResponse<Value>> {
    let Some(table) = canonical_table(&query.table) else {
        return ApiResponse::fail("未知数据表");
    };
    let data = table_data().lock().unwrap().get(table).cloned();
    let Some(data) = data else {
        return ApiResponse::ok(json!({"table": table, "columns": [], "rows": []}));
    };
    ApiResponse::ok(json!({
        "table": table,
        "table_name": display_table(table),
        "client_name": data.client_name,
        "updated_at": data.updated_at,
        "columns": data.columns,
        "rows": data.rows,
        "request_id": data.request_id,
        "filters": data.filters,
        "query_name": data.query_name,
    }))
}

#[derive(Deserialize)]
pub struct UpdateRequest {
    table: String,
    #[serde(default)]
    filters: Value,
}

pub async fn update(Json(request): Json<UpdateRequest>) -> Json<ApiResponse<Value>> {
    let Some(table) = canonical_table(&request.table) else {
        return ApiResponse::fail("未知数据表");
    };
    let mut filters = request.filters.as_object().cloned().unwrap_or_default();
    if table == "supplier" {
        let approved = filters
            .get("status")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .is_none();
        if approved {
            filters.insert("status".into(), Value::String("approved".into()));
        }
        for key in ["approve_date_from", "approve_date_to"] {
            if let Some(value) = filters.get(key).and_then(|v| v.as_str()) {
                if !value.is_empty()
                    && chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_err()
                {
                    return ApiResponse::fail(format!("{} 日期格式应为 YYYY-MM-DD", key));
                }
            }
        }
    }
    let filters = Value::Object(filters);
    let request_id = format!("lmbus-{}", now());
    let message = json!({
        "type": "update_request",
        "request_id": request_id,
        "table": display_table(table),
        "table_key": table,
        "filters": filters,
    })
    .to_string();
    let targets: Vec<Value> = {
        let mut hub = hub().lock().unwrap();
        hub.clients
            .iter_mut()
            .filter_map(|(id, client)| {
                if client.tx.send(message.clone()).is_err() {
                    return None;
                }
                client
                    .pending_requests
                    .insert(table.to_string(), request_id.clone());
                Some(json!({
                    "client_id": id,
                    "client_name": client.name,
                }))
            })
            .collect()
    };
    if targets.is_empty() {
        return ApiResponse::fail("暂无 WebSocket 客户端连接，无法更新数据");
    }
    ApiResponse::ok(json!({
        "request_id": request_id,
        "table": table,
        "table_name": display_table(table),
        "filters": filters,
        "sent": targets.len(),
        "clients": targets,
    }))
}

#[cfg(test)]
mod tests {
    use super::canonical_table;

    #[test]
    fn table_aliases_are_stable() {
        assert_eq!(canonical_table("Supplier"), Some("supplier"));
        assert_eq!(canonical_table("Suplier"), Some("supplier"));
        assert_eq!(canonical_table("Staff Claim"), Some("staff_claim"));
        assert_eq!(canonical_table("staff-claim"), Some("staff_claim"));
        assert_eq!(canonical_table("unknown"), None);
    }
}
