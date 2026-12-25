//! Execution-scoped read-only IMAP connections. No login-time preload, no mailbox writes.
use super::{active_account, fetch_envelopes, imap_session, inventory_from_raw, ImapSess};
use crate::error::ApiResponse;
use axum::{extract::ConnectInfo, http::HeaderMap, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
struct BatchSession {
    account: String,
    folder: String,
    validity: u32,
    uids: Vec<u32>,
    sizes: HashMap<u32, u64>,
    connection: Option<ImapSess>,
    updated: Instant,
}
fn all() -> &'static Mutex<HashMap<String, Arc<Mutex<BatchSession>>>> {
    static S: OnceLock<Mutex<HashMap<String, Arc<Mutex<BatchSession>>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}
#[derive(Deserialize)]
pub struct Request {
    account: String,
    operation: String,
    #[serde(default)]
    folder: String,
    #[serde(default)]
    session: String,
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    uids: Vec<u32>,
}
fn local(peer: SocketAddr, h: &HeaderMap) -> bool {
    if !peer.ip().is_loopback() {
        return false;
    }
    let Some(host) = h.get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Ok(u) = reqwest::Url::parse(&format!("http://{host}")) else {
        return false;
    };
    matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        && h.get("origin")
            .is_none_or(|v| v == u.origin().ascii_serialization().as_str())
        && h.get("sec-fetch-site").is_none_or(|v| v == "same-origin")
}
fn batch_uids(s: &BatchSession, uids: &[u32]) -> Result<Vec<u32>, String> {
    if uids.is_empty() || uids.len() > 8 {
        return Err("每批内容最多8封邮件".into());
    }
    let mut bytes = 0u64;
    let mut out = Vec::new();
    for uid in uids {
        if *uid == 0 || !s.uids.contains(uid) || out.contains(uid) {
            return Err("UID不在本次目录清单中或重复".into());
        }
        let size = *s.sizes.get(uid).ok_or("尚未读取该邮件信息")?;
        if size == 0 || size > 48 * 1024 * 1024 {
            return Err("邮件大小未知或超过48MiB，未批量读取".into());
        }
        bytes = bytes.saturating_add(size);
        out.push(*uid);
    }
    if bytes > 48 * 1024 * 1024 {
        return Err("邮件内容批次超过48MiB，请缩小批次".into());
    }
    Ok(out)
}
fn execute(q: Request) -> Result<Value, String> {
    let acc = active_account()
        .filter(|a| a.id == q.account && !a.password.is_empty())
        .ok_or("邮箱账号已切换或未登录")?;
    if q.operation == "open" {
        if q.folder.is_empty() || q.folder.contains(['\0', '\r', '\n']) {
            return Err("目录参数无效".into());
        }
        let mut sessions = all().lock().map_err(|_| "批量会话不可用")?;
        sessions.retain(|_, v| {
            v.try_lock()
                .map(|s| s.updated.elapsed() < Duration::from_secs(1800))
                .unwrap_or(true)
        });
        if sessions.len() >= 4 {
            return Err("已有4个目录连接，请等待当前任务结束".into());
        }
        // Reserve slot before connecting; separate directories have independent connections.
        let id = super::now_id()
            + &crate::credentials::random_bytes(8)
                .ok_or("无法生成批量会话")?
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>();
        let state = Arc::new(Mutex::new(BatchSession {
            account: q.account.clone(),
            folder: q.folder.clone(),
            validity: 0,
            uids: vec![],
            sizes: HashMap::new(),
            connection: None,
            updated: Instant::now(),
        }));
        sessions.insert(id.clone(), state.clone());
        drop(sessions);
        let result = (|| {
            let mut connection = imap_session(&acc, &acc.password)?;
            let mailbox = connection
                .examine(&q.folder)
                .map_err(|e| format!("打开目录失败：{e}"))?;
            let mut uids: Vec<u32> = connection
                .uid_search("ALL")
                .map_err(|e| format!("搜索目录失败：{e}"))?
                .into_iter()
                .collect();
            uids.sort_unstable_by(|a, b| b.cmp(a));
            let total = uids.len();
            let mut s = state.lock().map_err(|_| "批量会话不可用")?;
            s.validity = mailbox.uid_validity.unwrap_or(0);
            s.uids = uids;
            s.connection = Some(connection);
            Ok(
                json!({"session":id,"total":total,"uidvalidity":s.validity,"batch_size":200,"connection":"persistent"}),
            )
        })();
        if result.is_err() {
            all().lock().map_err(|_| "会话不可用")?.remove(&id);
        }
        return result;
    }
    let handle = all()
        .lock()
        .map_err(|_| "会话不可用")?
        .get(&q.session)
        .cloned()
        .ok_or("批量连接已结束或过期，请重新执行")?;
    let mut s = handle
        .try_lock()
        .map_err(|_| "此目录有批次正在读取，不允许并发操作同一连接")?;
    if s.account != q.account || s.folder != q.folder {
        return Err("批量连接不属于当前账号或目录".into());
    }
    if q.operation == "close" {
        s.connection.take();
        drop(s);
        all().lock().map_err(|_| "会话不可用")?.remove(&q.session);
        return Ok(json!({"closed":true}));
    }
    if s.updated.elapsed() > Duration::from_secs(1800) {
        s.connection.take();
        return Err("批量连接超时，请重新执行，已解析缓存保留".into());
    }
    s.updated = Instant::now();
    if s.connection.is_none() {
        return Err("IMAP连接已中断，请重新执行；成功缓存保留，不自动重复读取".into());
    }
    let result = (|| match q.operation.as_str() {
        "list" => {
            let end = q.offset.saturating_add(200).min(s.uids.len());
            if q.offset > s.uids.len() {
                return Err("列表分页偏移无效".into());
            }
            let uids = s.uids[q.offset..end]
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(",");
            let rows = if uids.is_empty() {
                vec![]
            } else {
                fetch_envelopes(s.connection.as_mut().unwrap(), &uids)?
            };
            for r in &rows {
                if let (Some(uid), Some(size)) = (r["uid"].as_u64(), r["size"].as_u64()) {
                    s.sizes.insert(uid as u32, size);
                }
            }
            Ok(
                json!({"items":rows,"total":s.uids.len(),"offset":q.offset,"has_more":end<s.uids.len(),"uidvalidity":s.validity}),
            )
        }
        "content" => {
            let uids = batch_uids(&s, &q.uids)?;
            let set = uids
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(",");
            let fetched = s
                .connection
                .as_mut()
                .unwrap()
                .uid_fetch(set, "(UID BODY.PEEK[]<0.50331649>)")
                .map_err(|e| format!("批量读取内容失败：{e}"))?;
            let mut items = Vec::new();
            for uid in uids {
                let result = fetched
                    .iter()
                    .find(|f| f.uid == Some(uid))
                    .and_then(|f| f.body())
                    .ok_or("服务器未返回该邮件内容".to_string())
                    .and_then(|raw| inventory_from_raw(raw, true, false, true));
                match result {
                    Ok(data) => items.push(json!({"uid":uid,"data":data})),
                    Err(e) => items.push(json!({"uid":uid,"error":e})),
                }
            }
            Ok(json!({"items":items,"connection":"persistent"}))
        }
        _ => Err("未知批量操作".into()),
    })();
    if result.is_err() {
        s.connection.take();
    }
    result
}
pub async fn batch_collect(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(q): Json<Request>,
) -> Json<ApiResponse<Value>> {
    if !local(peer, &h) {
        return ApiResponse::fail("请在本机邮箱页面使用批量读取");
    }
    match tokio::task::spawn_blocking(move || execute(q)).await {
        Ok(Ok(v)) => ApiResponse::ok(v),
        Ok(Err(e)) => ApiResponse::fail(e),
        Err(_) => ApiResponse::fail("批量读取线程异常"),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn limits_and_membership() {
        let s = BatchSession {
            account: "a".into(),
            folder: "f".into(),
            validity: 1,
            uids: vec![1, 2],
            sizes: HashMap::from([(1, 20), (2, 40)]),
            connection: None,
            updated: Instant::now(),
        };
        assert_eq!(batch_uids(&s, &[1, 2]).unwrap(), vec![1, 2]);
        assert!(batch_uids(&s, &[3]).is_err());
        assert!(batch_uids(&s, &[1, 1]).is_err());
        assert!(batch_uids(&s, &[]).is_err());
    }
    #[test]
    fn one_connection_batches_headers_and_body_without_research() {
        use std::io::{BufRead, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            write!(stream, "* OK mock\r\n").unwrap();
            let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
            let mut searches = 0;
            let mut fetches = 0;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 {
                    break;
                }
                let tag = line.split_whitespace().next().unwrap();
                let upper = line.to_uppercase();
                if upper.contains("LOGIN") {
                    write!(stream, "{tag} OK login\r\n").unwrap();
                } else if upper.contains("CAPABILITY") {
                    write!(stream, "* CAPABILITY IMAP4rev1\r\n{tag} OK caps\r\n").unwrap();
                } else if upper.contains("EXAMINE") {
                    write!(
                        stream,
                        "* 2 EXISTS\r\n* OK [UIDVALIDITY 42] valid\r\n{tag} OK examine\r\n"
                    )
                    .unwrap();
                } else if upper.contains("UID SEARCH") {
                    searches += 1;
                    write!(stream, "* SEARCH 1 2\r\n{tag} OK search\r\n").unwrap();
                } else if upper.contains("UID FETCH") {
                    fetches += 1;
                    if upper.contains("BODY.PEEK") {
                        for uid in [1, 2] {
                            let body=format!("Subject: Test{uid}\r\nFrom: sender@example.invalid\r\n\r\nno table");
                            write!(
                                stream,
                                "* {uid} FETCH (UID {uid} BODY[] {{{}}}\r\n{})\r\n",
                                body.len(),
                                body
                            )
                            .unwrap();
                        }
                    } else {
                        let ids = if upper.contains("1,2") {
                            vec![1, 2]
                        } else if upper.contains("FETCH 1 ") {
                            vec![1]
                        } else {
                            vec![2]
                        };
                        for uid in ids {
                            write!(stream,"* {uid} FETCH (UID {uid} FLAGS () RFC822.SIZE 100 ENVELOPE (\"Fri, 18 Dec 2026 09:00:00 +0800\" \"Test{uid}\" ((NIL NIL \"sender\" \"example.invalid\")) NIL NIL NIL NIL NIL NIL NIL))\r\n").unwrap();
                        }
                    }
                    write!(stream, "{tag} OK fetch\r\n").unwrap();
                } else if upper.contains("LOGOUT") {
                    write!(stream, "* BYE closing\r\n{tag} OK logout\r\n").unwrap();
                    break;
                } else {
                    panic!("unexpected mock command {line}");
                }
            }
            (searches, fetches)
        });
        let acc = super::super::Account {
            email: "test@example.invalid".into(),
            imap_host: "127.0.0.1".into(),
            imap_port: port,
            ..Default::default()
        };
        let mut s = imap_session(&acc, "mock-password").unwrap();
        let mb = s.examine("test").unwrap();
        assert_eq!(mb.uid_validity, Some(42));
        assert_eq!(s.uid_search("ALL").unwrap().len(), 2);
        assert_eq!(fetch_envelopes(&mut s, "1").unwrap().len(), 1);
        assert_eq!(fetch_envelopes(&mut s, "2").unwrap().len(), 1);
        let fetched = s.uid_fetch("1,2", "(UID BODY.PEEK[]<0.50331649>)").unwrap();
        assert_eq!(fetched.len(), 2);
        for f in fetched.iter() {
            let out = inventory_from_raw(f.body().unwrap(), true, false, true).unwrap();
            assert_eq!(out["files"].as_array().unwrap().len(), 0);
        }
        s.logout().unwrap();
        assert_eq!(server.join().unwrap(), (1, 3));
    }
    #[test]
    fn local_boundary() {
        let mut h = HeaderMap::new();
        h.insert("host", "127.0.0.1:8899".parse().unwrap());
        assert!(local("127.0.0.1:1".parse().unwrap(), &h));
        h.insert("origin", "https://evil.invalid".parse().unwrap());
        assert!(!local("127.0.0.1:1".parse().unwrap(), &h));
    }
}
