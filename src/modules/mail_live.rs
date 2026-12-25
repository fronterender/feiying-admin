//! Current-account IMAP IDLE notifications. Shared per account/configuration;
//! SSE heartbeats and IDLE renewal never query mailboxes on a timer.
use super::*;
use axum::{
    extract::Query,
    response::{
        sse::{Event, KeepAlive},
        Sse,
    },
};
use std::{
    collections::BTreeMap,
    convert::Infallible,
    net::Shutdown,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tokio::sync::broadcast;

pub(super) struct Interrupt {
    stopped: AtomicBool,
    socket: Mutex<Option<TcpStream>>,
}
impl Interrupt {
    fn new() -> Self {
        Self {
            stopped: AtomicBool::new(false),
            socket: Mutex::new(None),
        }
    }
    pub(super) fn register(&self, socket: &TcpStream) -> Result<(), String> {
        let mut slot = self.socket.lock().unwrap();
        if self.stopped.load(Ordering::SeqCst) {
            return Err("监听已停止".into());
        }
        *slot = Some(
            socket
                .try_clone()
                .map_err(|e| format!("监听连接初始化失败：{e}"))?,
        );
        Ok(())
    }
    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(s) = self.socket.lock().unwrap().as_ref() {
            let _ = s.shutdown(Shutdown::Both);
        }
    }
    fn stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }
    fn clear(&self) {
        self.socket.lock().unwrap().take();
    }
}
struct Hub {
    key: String,
    tx: broadcast::Sender<Value>,
    stopped: AtomicBool,
    workers: Mutex<BTreeMap<String, Arc<Interrupt>>>,
    states: Mutex<BTreeMap<String, Value>>,
    bootstrap: Arc<Interrupt>,
}
static HUB: OnceLock<Mutex<Option<Arc<Hub>>>> = OnceLock::new();
fn slot() -> &'static Mutex<Option<Arc<Hub>>> {
    HUB.get_or_init(|| Mutex::new(None))
}
fn signature(acc: &Account, roots: &[String]) -> String {
    // Kept only in process memory, never returned or logged. Includes credential
    // changes even when two logins happen in the same timestamp resolution.
    serde_json::to_string(&(
        acc.id.as_str(),
        acc.updated.as_str(),
        acc.imap_host.as_str(),
        acc.imap_port,
        imap_tls(acc),
        acc.password.as_str(),
        roots,
    ))
    .unwrap_or_default()
}
impl Hub {
    fn emit(&self, value: Value) {
        if !self.stopped.load(Ordering::SeqCst) {
            let _ = self.tx.send(value);
        }
    }
    fn state(&self, folder: &str, status: &str, message: &str) {
        let value = json!({"folder":folder,"status":status,"message":message});
        self.states
            .lock()
            .unwrap()
            .insert(folder.into(), value.clone());
        self.emit(json!({"type":"status","state":value}));
    }
    fn snapshot(&self) -> Value {
        json!({"type":"snapshot","states":self.states.lock().unwrap().values().cloned().collect::<Vec<_>>()})
    }
    fn stop(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self
            .tx
            .send(json!({"type":"reset","message":"账号或目录配置已改变，请重新连接"}));
        self.bootstrap.stop();
        for w in self.workers.lock().unwrap().values() {
            w.stop();
        }
    }
}
pub(super) fn invalidate() {
    if let Some(hub) = slot().lock().unwrap().take() {
        hub.stop();
    }
}
fn ensure(acc: Account, roots: Vec<String>) -> Arc<Hub> {
    let key = signature(&acc, &roots);
    let mut guard = slot().lock().unwrap();
    if let Some(hub) = guard
        .as_ref()
        .filter(|h| h.key == key && !h.stopped.load(Ordering::SeqCst))
    {
        return hub.clone();
    }
    if let Some(old) = guard.take() {
        old.stop();
    }
    let (tx, _) = broadcast::channel(256);
    let hub = Arc::new(Hub {
        key,
        tx,
        stopped: AtomicBool::new(false),
        workers: Mutex::new(BTreeMap::new()),
        states: Mutex::new(BTreeMap::new()),
        bootstrap: Arc::new(Interrupt::new()),
    });
    *guard = Some(hub.clone());
    let h = hub.clone();
    if roots.is_empty() {
        hub.state("", "empty", "未指定文件夹，不连接邮箱");
        return hub;
    }
    hub.state("", "connecting", "正在建立 IMAP IDLE 长连接");
    std::thread::spawn(move || {
        let result = (|| {
            let mut session = imap_session_interrupt(&acc, &acc.password, Some(&h.bootstrap))?;
            if !session.capabilities().map_err(imap_error)?.has_str("IDLE") {
                return Err("邮箱服务器不支持 IMAP IDLE；未启用定时轮询，请使用手动刷新".into());
            }
            let tree = selected_folder_tree(&mut session, &roots);
            let _ = session.logout();
            h.bootstrap.clear();
            tree
        })();
        if h.stopped.load(Ordering::SeqCst) {
            return;
        }
        match result {
            Ok(tree) => {
                reconcile(&h, &acc, &tree);
                h.emit(json!({"type":"change","reason":"initial-sync"}));
            }
            Err(e) => h.state("", "error", &e),
        }
    });
    hub
}
fn reconcile(hub: &Arc<Hub>, acc: &Account, tree: &[Value]) {
    if hub.stopped.load(Ordering::SeqCst) {
        return;
    }
    let names: Vec<String> = tree
        .iter()
        .filter(|v| v["selectable"] == true)
        .filter_map(|v| v["name"].as_str().map(str::to_string))
        .collect();
    // Never silently omit folders or fall back to polling when the resource bound
    // is exceeded. The UI reports that full push coverage wasn't established.
    if names.len() > 32 {
        for (_, w) in std::mem::take(&mut *hub.workers.lock().unwrap()) {
            w.stop();
        }
        hub.states.lock().unwrap().clear();
        hub.state(
            "",
            "error",
            "指定目录超过 32 个可收信文件夹，未建立完整推送监听；请缩小目录范围或使用手动刷新",
        );
        return;
    }
    let mut workers = hub.workers.lock().unwrap();
    let removed: Vec<_> = workers
        .keys()
        .filter(|n| !names.contains(n))
        .cloned()
        .collect();
    for name in removed {
        if let Some(w) = workers.remove(&name) {
            w.stop();
        }
        hub.states.lock().unwrap().remove(&name);
    }
    hub.states.lock().unwrap().remove("");
    for folder in names {
        if workers.contains_key(&folder) {
            continue;
        }
        let stop = Arc::new(Interrupt::new());
        workers.insert(folder.clone(), stop.clone());
        hub.state(&folder, "connecting", "正在连接");
        let h = hub.clone();
        let a = acc.clone();
        std::thread::spawn(move || watch(h, a, folder, stop));
    }
}
pub(super) fn observe_tree(acc: &Account, roots: &[String], tree: &[Value]) {
    let h = slot()
        .lock()
        .unwrap()
        .as_ref()
        .filter(|h| h.key == signature(acc, roots))
        .cloned();
    if let Some(h) = h {
        reconcile(&h, acc, tree);
    }
}
#[derive(Default)]
struct NewMailCursor {
    initialized: bool,
    validity: Option<u32>,
    highest: u32,
}
impl NewMailCursor {
    fn update(&mut self, validity: Option<u32>, uids: &[u32]) -> Vec<u32> {
        let same = self.initialized && self.validity == validity;
        self.initialized = true;
        let new = if same {
            uids.iter().copied().filter(|u| *u > self.highest).collect()
        } else {
            Vec::new()
        };
        self.validity = validity;
        self.highest = if same {
            self.highest.max(uids.iter().copied().max().unwrap_or(0))
        } else {
            uids.iter().copied().max().unwrap_or(0)
        };
        new
    }
}
fn watch(hub: Arc<Hub>, acc: Account, folder: String, stop: Arc<Interrupt>) {
    let mut cursor = NewMailCursor::default();
    let mut retry = 2u64;
    while !stop.stopped() && !hub.stopped.load(Ordering::SeqCst) {
        let result: Result<(), String> = (|| {
            let mut session = imap_session_interrupt(&acc, &acc.password, Some(&stop))?;
            if !session.capabilities().map_err(imap_error)?.has_str("IDLE") {
                return Err("服务器不支持 IMAP IDLE；未启用轮询".into());
            }
            let mailbox = session.examine(&folder).map_err(imap_error)?;
            let validity = mailbox.uid_validity;
            let uids: Vec<u32> = session
                .uid_search("ALL")
                .map_err(imap_error)?
                .into_iter()
                .collect();
            let new = cursor.update(validity, &uids);
            publish_new_mail(&hub, &mut session, &folder, validity, &new)?;
            retry = 2;
            let mut first = true;
            loop {
                if stop.stopped() || hub.stopped.load(Ordering::SeqCst) {
                    return Ok(());
                }
                let idle = session.idle().map_err(imap_error)?;
                if first {
                    hub.state(&folder, "watching", "IMAP IDLE 已连接");
                    hub.emit(json!({"type":"change","folder":folder,"reason":"connected-resync"}));
                    first = false;
                }
                match idle
                    .wait_with_timeout(Duration::from_secs(25 * 60))
                    .map_err(imap_error)?
                {
                    imap::extensions::idle::WaitOutcome::MailboxChanged => {
                        let uids: Vec<u32> = session
                            .uid_search("ALL")
                            .map_err(imap_error)?
                            .into_iter()
                            .collect();
                        let new = cursor.update(validity, &uids);
                        publish_new_mail(&hub, &mut session, &folder, validity, &new)?;
                        hub.emit(json!({"type":"change","folder":folder,"reason":"imap-idle"}));
                    }
                    imap::extensions::idle::WaitOutcome::TimedOut => {} // renew IDLE, do NOT fetch mail
                }
            }
        })();
        stop.clear();
        if stop.stopped() || hub.stopped.load(Ordering::SeqCst) {
            break;
        }
        if let Err(message) = result {
            if message.contains("不支持 IMAP IDLE")
                || message.to_lowercase().contains("authorization")
                || message.to_lowercase().contains("unsafe login")
            {
                hub.state(&folder, "error", &message);
                break;
            }
            hub.state(
                &folder,
                "reconnecting",
                &format!("连接中断，将重连：{message}"),
            );
        }
        // Only reconnect failed transports; no mailbox queries while healthy.
        for _ in 0..retry * 10 {
            if stop.stopped() || hub.stopped.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        retry = (retry * 2).min(60);
    }
}
fn publish_new_mail(
    hub: &Hub,
    session: &mut ImapSess,
    folder: &str,
    validity: Option<u32>,
    new: &[u32],
) -> Result<(), String> {
    if new.is_empty() {
        return Ok(());
    }
    let mut latest = new.to_vec();
    latest.sort_unstable_by(|a, b| b.cmp(a));
    let set = latest
        .iter()
        .take(80)
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let items = fetch_envelopes(session, &set)?;
    hub.emit(json!({"type":"new-mail","folder":folder,"uid_validity":validity,"count":new.len(),"items":items}));
    Ok(())
}
impl imap::extensions::idle::SetReadTimeout for Stream {
    fn set_read_timeout(&mut self, timeout: Option<Duration>) -> imap::error::Result<()> {
        match self {
            Stream::Plain(s) => {
                TcpStream::set_read_timeout(s, timeout).map_err(imap::error::Error::Io)
            }
            Stream::Tls(s) => s
                .get_ref()
                .set_read_timeout(timeout)
                .map_err(imap::error::Error::Io),
            Stream::IdCompatible(s) => {
                imap::extensions::idle::SetReadTimeout::set_read_timeout(s.inner.get_mut(), timeout)
            }
        }
    }
}
#[derive(Deserialize)]
pub struct EventsQ {
    account: String,
}
pub async fn events(
    Query(q): Query<EventsQ>,
) -> Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>> {
    let store = load_store();
    let acc = store
        .accounts
        .iter()
        .find(|a| a.id == store.active && a.id == q.account && !a.password.is_empty())
        .cloned();
    let (hub, rx, initial) = if let Some(acc) = acc {
        let roots = store
            .folder_visibility
            .get(&acc.id)
            .cloned()
            .unwrap_or_default();
        let hub = ensure(acc, roots);
        let rx = hub.tx.subscribe();
        let initial = hub.snapshot();
        (Some(hub), rx, initial)
    } else {
        let (tx, rx) = broadcast::channel(1);
        drop(tx);
        (
            None,
            rx,
            json!({"type":"fatal","message":"邮箱账号已切换或未登录"}),
        )
    };
    let stream = futures_util::stream::unfold(
        (hub, rx, Some(initial)),
        |(hub, mut rx, mut initial)| async move {
            let value = if let Some(v) = initial.take() {
                v
            } else {
                match rx.recv().await {
                    Ok(v) => v,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        json!({"type":"change","reason":"missed-events-resync"})
                    }
                    Err(broadcast::error::RecvError::Closed) => return None,
                }
            };
            let event = Event::default().data(value.to_string());
            Some((Ok(event), (hub, rx, initial)))
        },
    );
    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(20))
            .text("mail-connection-alive"),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    #[test]
    fn mail_idle_delivers_event_without_polling_and_can_be_cancelled() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = Arc::new(Interrupt::new());
        let (tx, mut rx) = broadcast::channel(64);
        let hub = Arc::new(Hub {
            key: "fixture".into(),
            tx,
            stopped: AtomicBool::new(false),
            workers: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            bootstrap: Arc::new(Interrupt::new()),
        });
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (push_tx, push_rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            write!(stream, "* OK fixture\r\n").unwrap();
            for prefix in ["LOGIN", "CAPABILITY", "CAPABILITY", "EXAMINE", "UID SEARCH"] {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let (tag, cmd) = line.trim_end().split_once(' ').unwrap();
                assert!(cmd.starts_with(prefix), "{cmd}");
                let data = if prefix == "CAPABILITY" {
                    "* CAPABILITY IMAP4rev1 IDLE\r\n"
                } else if prefix == "EXAMINE" {
                    "* 1 EXISTS\r\n"
                } else if prefix == "UID SEARCH" {
                    "* SEARCH 1\r\n"
                } else {
                    ""
                };
                write!(stream, "{data}{tag} OK done\r\n").unwrap();
            }
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let (tag, cmd) = line.trim_end().split_once(' ').unwrap();
            assert_eq!(cmd, "IDLE");
            let tag = tag.to_string();
            write!(stream, "+ idling\r\n").unwrap();
            ready_tx.send(()).unwrap();
            // No client requests before server-generated notification.
            stream
                .set_read_timeout(Some(Duration::from_millis(150)))
                .unwrap();
            let mut none = String::new();
            assert!(reader.read_line(&mut none).is_err());
            push_rx.recv_timeout(Duration::from_secs(3)).unwrap();
            write!(stream, "* 2 EXISTS\r\n").unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim_end(), "DONE");
            write!(stream, "{tag} OK idle completed\r\n").unwrap();
            line.clear();
            reader.read_line(&mut line).unwrap();
            let (search_tag, search_cmd) = line.trim_end().split_once(' ').unwrap();
            assert_eq!(search_cmd, "UID SEARCH ALL");
            write!(stream, "* SEARCH 1 2\r\n{search_tag} OK done\r\n").unwrap();
            line.clear();
            reader.read_line(&mut line).unwrap();
            let (fetch_tag, fetch_cmd) = line.trim_end().split_once(' ').unwrap();
            assert_eq!(fetch_cmd, "UID FETCH 2 (ENVELOPE FLAGS RFC822.SIZE)");
            write!(
                stream,
                "* 2 FETCH (UID 2 FLAGS () RFC822.SIZE 12)\r\n{fetch_tag} OK done\r\n"
            )
            .unwrap();
            line.clear();
            reader.read_line(&mut line).unwrap();
            assert!(line.trim_end().ends_with(" IDLE"));
            write!(stream, "+ idling\r\n").unwrap();
            line.clear();
            let _ = reader.read_line(&mut line); // cancellation closes the socket
        });
        let h = hub.clone();
        let st = stop.clone();
        let acc = Account {
            email: "fixture@example.invalid".into(),
            password: "fixture".into(),
            imap_host: "127.0.0.1".into(),
            imap_port: port,
            ..Default::default()
        };
        let worker = std::thread::spawn(move || watch(h, acc, "Root/Child".into(), st));
        ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let initial: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert!(!initial.iter().any(|v| v["reason"] == "imap-idle"));
        push_tx.send(()).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let mut found = false;
        let mut alerted = false;
        while std::time::Instant::now() < deadline {
            if let Ok(v) = rx.try_recv() {
                if v["type"] == "new-mail" {
                    assert_eq!(v["count"], 1);
                    assert_eq!(v["items"][0]["uid"], 2);
                    alerted = true;
                }
                if v["reason"] == "imap-idle" {
                    found = true;
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(alerted, "new-mail alert not delivered");
        assert!(found, "server event not delivered");
        stop.stop();
        worker.join().unwrap();
        server.join().unwrap();
    }
    #[test]
    fn new_mail_cursor_ignores_existing_flags_deletes_and_uid_resets() {
        let mut c = NewMailCursor::default();
        assert!(c.update(Some(10), &[1, 2, 3]).is_empty());
        assert!(c.update(Some(10), &[1, 2, 3]).is_empty());
        assert!(c.update(Some(10), &[1, 3]).is_empty());
        assert_eq!(c.update(Some(10), &[1, 3, 4]), vec![4]);
        assert!(c.update(Some(10), &[1, 3, 4]).is_empty());
        assert!(c.update(Some(11), &[1, 2, 3, 4, 5]).is_empty());
        assert_eq!(c.update(Some(11), &[1, 2, 3, 4, 5, 6]), vec![6]);
    }
    #[test]
    fn account_configuration_changes_invalidate_signature() {
        let mut acc = Account {
            id: "fixture".into(),
            password: "old".into(),
            ..Default::default()
        };
        let old = signature(&acc, &["Root".into()]);
        acc.password = "new".into();
        assert_ne!(old, signature(&acc, &["Root".into()]));
        assert_ne!(
            signature(&acc, &["Root".into()]),
            signature(&acc, &["Other".into()])
        );
    }
}

pub async fn live_status() -> Json<ApiResponse<Value>> {
    let hub = slot().lock().unwrap().clone();
    ApiResponse::ok(
        hub.map(|h| h.snapshot())
            .unwrap_or(json!({"type":"snapshot","states":[]})),
    )
}
