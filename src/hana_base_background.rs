//! SAP-only job owner. HTTP callers start/observe a job; none drives the batch loop.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

type Shared = Arc<tokio::sync::Mutex<Session>>;
#[derive(Default)]
struct Slot {
    id: String,
    view: Value,
    stop: Arc<AtomicBool>,
}
fn slot() -> &'static Mutex<Slot> {
    static ACTIVE: OnceLock<Mutex<Slot>> = OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}
fn projection(id: &str, s: &Session, running: bool, message: &str) -> Value {
    let mut v = status(id, s);
    v["running"] = json!(running);
    v["unknown"] = json!(!running && s.inflight);
    v["paused"] = json!(s.paused);
    v["ended"] = json!(s.acknowledged);
    v["context"] = json!(s.context);
    v["message"] = json!(message);
    if !running && s.preparing && s.error.is_none() && !s.acknowledged {
        v["error"] = json!("读取源数据时服务已退出，尚未写入；请结束本次任务后重新同步");
    }
    v
}
fn publish(id: &str, s: &Session, running: bool, message: &str) {
    let mut x = slot().lock().unwrap();
    if x.id == id {
        x.view = projection(id, s, running, message);
    }
}
pub(super) fn owns(id: &str) -> bool {
    let x = slot().lock().unwrap();
    !id.is_empty() && x.id == id && x.view["running"] == true
}
fn live(id: &str) -> Option<Value> {
    let x = slot().lock().unwrap();
    if x.id.is_empty() || (!id.is_empty() && x.id != id) || x.view["running"] != true {
        return None;
    }
    let mut v = x.view.clone();
    v["stopping"] = json!(x.stop.load(Ordering::Acquire));
    Some(v)
}
#[derive(Deserialize)]
pub struct Request {
    action: String,
    #[serde(default)]
    session: String,
    #[serde(default)]
    confirm: bool,
    input: Option<Input>,
}
#[derive(Deserialize)]
struct Input {
    #[serde(flatten)]
    target: Target,
    context: Context,
    columns: Vec<Column>,
    index_columns: Vec<String>,
    query: Option<crate::tools::HanaQueryReq>,
    test_rows: Option<Vec<Vec<Value>>>,
}
fn valid_id(id: &str) -> bool {
    valid(id) && !id.starts_with("mail-")
}
async fn get(id: &str) -> Result<Value, String> {
    if let Some(v) = live(id) {
        return Ok(v);
    }
    if id.is_empty() {
        return Ok(Value::Null);
    }
    if !valid_id(id) {
        return Err("不是 SAP 同步任务".into());
    }
    let arc = session(id)?;
    let s = arc.lock().await;
    Ok(projection(id, &s, false, ""))
}
fn admit(id: &str, s: &Session) -> Result<Arc<AtomicBool>, String> {
    let mut x = slot().lock().unwrap();
    if x.view["running"] == true {
        return Err("已有 SAP 同步正在执行，请打开同步进度".into());
    }
    let stop = Arc::new(AtomicBool::new(false));
    *x = Slot {
        id: id.into(),
        view: projection(id, s, true, "任务已接收"),
        stop: stop.clone(),
    };
    Ok(stop)
}
// Credentials for the source database stay in the worker, never in browser storage or job history.
async fn prepare(input: Input, s: &mut Session) -> Result<(), String> {
    let mut cols = input.columns;
    let rows = match (input.query, input.test_rows) {
        (Some(query), None) => {
            let result = crate::tools::hana_query(Json(query)).await.0;
            let mut data = result.data.ok_or(result.message)?;
            if data["ok"] != true {
                return Err(data["error"].as_str().unwrap_or("SAP 查询失败").into());
            }
            if data["truncated"] == true {
                return Err("查询被截断，请调整查询范围".into());
            }
            let names: Vec<String> =
                serde_json::from_value(data["columns"].take()).map_err(|_| "源查询字段缺失")?;
            let mut expected: HashMap<_, _> =
                cols.into_iter().map(|c| (c.name.clone(), c)).collect();
            cols = names
                .into_iter()
                .map(|n| {
                    expected
                        .remove(&n)
                        .ok_or("源表字段已变化，请重新选择表并确认字段映射")
                })
                .collect::<Result<_, _>>()?;
            if !expected.is_empty() {
                return Err("源表字段已变化，请重新确认字段映射".into());
            }
            serde_json::from_value(data["rows"].take()).map_err(|_| "源查询数据格式异常")?
        }
        (None, Some(rows)) => rows,
        _ => return Err("缺少唯一的 SAP 数据来源".into()),
    };
    if rows.is_empty() {
        return Err("当前查询范围没有可同步的数据，未写入目标表".into());
    }
    let c = client()?;
    let t = access(&c, &s.auth).await?;
    let fields = list_all(&c, &t, &fields_url(&s.base, &s.table)).await?;
    let (maps, records, errors, _) = plan_indexed(&cols, &rows, &fields, &s.index_columns, true)?;
    if !errors.is_empty() {
        return Err(errors.join("；"));
    }
    s.index_targets = s
        .index_columns
        .iter()
        .map(|n| {
            maps.iter()
                .find(|m| m.column.name.eq_ignore_ascii_case(n))
                .and_then(|m| m.field["field_name"].as_str())
                .map(String::from)
                .ok_or("缺少目标索引字段")
        })
        .collect::<Result<_, _>>()?;
    s.index_target = s.index_targets.first().cloned().unwrap_or_default();
    s.records = records;
    s.mappings = maps;
    s.preparing = false;
    event(s, "prepared", "已读取源数据并核对字段映射", 0);
    Ok(())
}
async fn run(id: String, arc: Shared, input: Option<Input>, stop: Arc<AtomicBool>) {
    let mut s = arc.lock().await;
    let result: Result<(), String> = async {
        if let Some(input) = input {
            publish(&id, &s, true, "正在读取 SAP 源表并核对目标字段");
            prepare(input, &mut s).await?;
            save(&id, &s)?;
        }
        let c = client()?;
        drive(
            &id,
            &mut s,
            &stop,
            &c,
            BASE,
            |auth| {
                let client = c.clone();
                async move { access(&client, &auth).await }
            },
            |s| save(&id, s),
        )
        .await
    }
    .await;
    if let Err(e) = result {
        event(&mut s, "failed", e.clone(), 0);
        s.error = Some(e);
        let _ = save(&id, &s);
    }
    publish(&id, &s, false, "");
}
// Keep the scheduler independent of an HTTP request (including its cancellation lifetime).
pub(super) async fn drive<F, Fut, P>(
    id: &str,
    s: &mut Session,
    stop: &AtomicBool,
    c: &reqwest::Client,
    api: &str,
    token: F,
    persist: P,
) -> Result<(), String>
where
    F: Fn(Auth) -> Fut,
    Fut: std::future::Future<Output = Result<String, String>>,
    P: Fn(&Session) -> Result<(), String>,
{
    while !s.done {
        if stop.load(Ordering::Acquire) {
            s.paused = true;
            event(s, "paused", "已停止后续批次，已确认的数据保留", 0);
            persist(s)?;
            break;
        }
        publish(id, s, true, "正在核对字段与同步记录");
        let _permit = WRITES.acquire().await.map_err(|_| "写入队列已关闭")?;
        if stop.load(Ordering::Acquire) {
            continue;
        }
        let t = token(s.auth.clone()).await?;
        advance(c, &t, api, s, |snap| {
            persist(snap)?;
            let message = snap
                .events
                .last()
                .map(|e| e.message.as_str())
                .unwrap_or("正在同步");
            publish(id, snap, true, message);
            Ok(())
        })
        .await?;
    }
    Ok(())
}
async fn submit(q: Request) -> Result<Value, String> {
    let id = q.session;
    if !id.is_empty() && !valid_id(&id) {
        return Err("不是 SAP 同步任务".into());
    }
    if q.action == "status" {
        return get(&id).await;
    }
    if id.is_empty() {
        return Err("缺少同步任务标识".into());
    }
    if q.action == "pause" {
        let x = slot().lock().unwrap();
        if x.id != id || x.view["running"] != true {
            return Err("任务当前不在后台运行".into());
        }
        x.stop.store(true, Ordering::Release);
        return Ok(json!({"stopping":true}));
    }
    if !q.confirm || !matches!(q.action.as_str(), "start" | "resume") {
        return Err("请先确认开始同步".into());
    }
    if let Some(v) = live("") {
        return Ok(v);
    }
    let (arc, input) = if q.action == "start" {
        if !id.starts_with("sap-job-") {
            return Err("启动标识无效".into());
        }
        let input = q.input.ok_or("未提供源表与目标表配置")?;
        if !valid(&input.target.base) || !valid(&input.target.table) || input.columns.is_empty() {
            return Err("请先选择源表并确认目标表与字段映射".into());
        }
        let keys = normalize_index_names(&input.index_columns);
        if keys.is_empty() {
            return Err("请先在字段映射中选择联合索引，避免重复新增".into());
        }
        let mut s = Session {
            auth: input.target.auth.clone(),
            base: input.target.base.clone(),
            table: input.target.table.clone(),
            context: input.context.clone(),
            index_column: keys[0].clone(),
            index_columns: keys,
            upsert: true,
            preparing: true,
            started: true,
            created: chrono::Utc::now().timestamp(),
            batch_key: uuid(),
            ..Default::default()
        };
        event(&mut s, "started", "用户确认后台同步", 0);
        let existing = {
            let mut map = sessions().lock().unwrap();
            if map.contains_key(&id) || journal(&id).exists() {
                None
            } else {
                let stop = admit(&id, &s)?;
                if let Err(e) = save(&id, &s) {
                    publish(&id, &s, false, "");
                    return Err(e);
                }
                let arc = Arc::new(tokio::sync::Mutex::new(s));
                map.insert(id.clone(), arc.clone());
                Some((arc, stop))
            }
        };
        let Some((arc, stop)) = existing else {
            return get(&id).await;
        };
        let v = live(&id).ok_or("无法取得任务状态")?;
        tokio::spawn(run(id, arc, Some(input), stop));
        return Ok(v);
    } else {
        (session(&id)?, None)
    };
    let mut s = arc.lock().await;
    if s.done
        || s.acknowledged
        || s.inflight
        || s.error.is_some()
        || s.preparing
        || !s.upsert
        || !s.started
    {
        return Err("当前任务不能续传；请先核对同步状态，不会重新提交旧批次".into());
    }
    let stop = admit(&id, &s)?;
    s.paused = false;
    event(&mut s, "resumed", "从已确认位置继续后台同步", 0);
    if let Err(e) = save(&id, &s) {
        publish(&id, &s, false, "");
        return Err(e);
    }
    let v = live(&id).ok_or("无法取得任务状态")?;
    drop(s);
    tokio::spawn(run(id, arc, input, stop));
    Ok(v)
}
pub async fn handle(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Request>,
) -> Json<ApiResponse<Value>> {
    if !allowed(peer, &h, true) {
        return ApiResponse::fail("请在运行服务的电脑上，使用程序启动时显示的地址打开 SAP 同步页面");
    }
    wrapped(submit(q).await)
}
