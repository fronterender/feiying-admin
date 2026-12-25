//! MD 邮箱：账号密码登录（IMAP 收件）+ SMTP 发信（lettre）。
//!
//! 数据落地：`.platform_data/mail/accounts.json`，走 secure_store 加密；
//! 密码只在勾了「记住密码」时才写盘。
//!
//! 普通读写请求独立连接；通知走 IMAP IDLE 长连接与 SSE，按指定子树监听。

use crate::error::ApiResponse;
use crate::modules::{ModuleContext, ModuleError, ModuleMeta, WorkModule};
use async_trait::async_trait;
use axum::extract::Query;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::time::Duration;

#[path = "mail_batch.rs"]
mod batch;
#[path = "mail_collect.rs"]
mod collect;
#[path = "mail_live.rs"]
mod live;
pub use batch::batch_collect;
pub use collect::collect_data;
pub use live::{events, live_status};

fn data_dir() -> PathBuf {
    let p = crate::ws_relay::data_root()
        .join(".platform_data")
        .join("mail");
    let _ = std::fs::create_dir_all(&p);
    p
}

fn accounts_path() -> PathBuf {
    data_dir().join("accounts.json")
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Account {
    pub id: String,
    pub email: String,
    #[serde(default)]
    pub name: String,
    pub imap_host: String,
    pub imap_port: u16,
    pub smtp_host: String,
    pub smtp_port: u16,
    /// true = 直连 TLS（993 / 465），false = 明文（内网自建服务器偶尔这么配）
    #[serde(default)]
    pub ssl: bool,
    /// 收 / 发 各自的加密开关；缺省时跟随 ssl（老数据兼容）
    #[serde(default)]
    pub imap_ssl: Option<bool>,
    #[serde(default)]
    pub smtp_ssl: Option<bool>,
    /// 内网 / 自签证书：跳过证书链与主机名校验（用 IP 直连时必须要开）
    #[serde(default)]
    pub insecure: bool,
    /// 发件加密方式：auto（465 → SSL，其它 → STARTTLS）/ ssl / starttls / none
    #[serde(default)]
    pub smtp_mode: Option<String>,
    #[serde(default)]
    pub remember: bool,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub updated: String,
}

/// 收件走不走 TLS
fn imap_tls(a: &Account) -> bool {
    a.imap_ssl.unwrap_or(a.ssl)
}

/// 发件走不走 TLS（465 直连 TLS，其它端口 STARTTLS）
fn smtp_tls(a: &Account) -> bool {
    a.smtp_ssl.unwrap_or(a.ssl)
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct Store {
    #[serde(default)]
    active: String,
    #[serde(default)]
    accounts: Vec<Account>,
    /// Display-only exact IMAP paths, scoped per account. Missing = no selection.
    #[serde(default)]
    folder_visibility: std::collections::BTreeMap<String, Vec<String>>,
}

fn load_store() -> Store {
    crate::secure_store::read_json(&accounts_path())
        .and_then(|v| serde_json::from_value::<Store>(v).ok())
        .unwrap_or_default()
}

fn save_store(s: &Store) -> bool {
    match serde_json::to_string_pretty(s) {
        Ok(t) => {
            let saved = crate::secure_store::write_text(&accounts_path(), &t);
            if saved {
                live::invalidate();
            }
            saved
        }
        Err(_) => false,
    }
}

fn active_account() -> Option<Account> {
    let s = load_store();
    s.accounts.iter().find(|a| a.id == s.active).cloned()
}

fn account_payload(a: &Account, active_id: &str) -> Value {
    json!({
        "id": a.id,
        "email": a.email,
        "name": a.name,
        "imap_host": a.imap_host,
        "imap_port": a.imap_port,
        "smtp_host": a.smtp_host,
        "smtp_port": a.smtp_port,
        "ssl": a.ssl,
        "imap_ssl": imap_tls(a),
        "smtp_ssl": smtp_tls(a),
        "insecure": a.insecure,
        "smtp_mode": a.smtp_mode.clone().unwrap_or_else(|| "auto".to_string()),
        "remember": a.remember,
        "has_password": !a.password.is_empty(),
        "active": a.id == active_id,
    })
}

fn now_id() -> String {
    format!("{:x}", chrono::Utc::now().timestamp_millis())
}

fn guess_hosts(email: &str) -> (String, String) {
    let domain = email.split('@').nth(1).unwrap_or("").trim().to_lowercase();
    if domain.is_empty() {
        return (String::new(), String::new());
    }
    (format!("imap.{domain}"), format!("smtp.{domain}"))
}

/* ---------------- IMAP ---------------- */

/// TLS 和明文两种流包一层，`imap::Client<T>` 才能统一。
enum Stream {
    Tls(Box<native_tls::TlsStream<TcpStream>>),
    Plain(TcpStream),
    IdCompatible(Box<ImapIdStream<Stream>>),
}

/// imap-proto 0.10 cannot parse RFC 2971 untagged ID replies. Normalize only
/// ID metadata while that command is active; tagged OK/NO/BAD remain untouched.
struct ImapIdStream<T: std::io::Read + std::io::Write> {
    inner: std::io::BufReader<T>,
    active: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pending: std::io::Cursor<Vec<u8>>,
}
impl<T: std::io::Read + std::io::Write> ImapIdStream<T> {
    fn new(inner: T, active: std::sync::Arc<std::sync::atomic::AtomicBool>) -> Self {
        Self {
            inner: std::io::BufReader::new(inner),
            active,
            pending: std::io::Cursor::new(Vec::new()),
        }
    }
    fn id_line(&mut self, budget: &mut usize) -> std::io::Result<Vec<u8>> {
        use std::io::{BufRead, Read};
        let mut line = Vec::new();
        // Bound a line as well as literal metadata; do not buffer a server-sized reply.
        self.inner
            .by_ref()
            .take((*budget + 1) as u64)
            .read_until(b'\n', &mut line)?;
        if line.len() > *budget || !line.ends_with(b"\r\n") {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "invalid or oversized IMAP ID response",
            ));
        }
        *budget -= line.len();
        Ok(line)
    }
}
impl<T: std::io::Read + std::io::Write> std::io::Read for ImapIdStream<T> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.pending.position() < self.pending.get_ref().len() as u64 {
            return self.pending.read(buf);
        }
        if !self.active.load(std::sync::atomic::Ordering::Relaxed) {
            return self.inner.read(buf);
        }
        let mut budget = 64 * 1024;
        let mut line = self.id_line(&mut budget)?;
        if line.len() >= 5 && line[..5].eq_ignore_ascii_case(b"* ID ") {
            // Consume literals with their declared byte length; the following line
            // may contain another literal or terminate the metadata response.
            loop {
                let tail = &line[..line.len() - 2];
                if !tail.ends_with(b"}") {
                    break;
                }
                let Some(open) = tail.iter().rposition(|b| *b == b'{') else {
                    break;
                };
                let size = std::str::from_utf8(&tail[open + 1..tail.len() - 1])
                    .ok()
                    .and_then(|s| s.parse::<usize>().ok())
                    .filter(|n| *n <= budget)
                    .ok_or_else(|| {
                        std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "invalid IMAP ID literal",
                        )
                    })?;
                let mut literal = vec![0u8; size];
                self.inner.read_exact(&mut literal)?;
                budget -= size;
                line = self.id_line(&mut budget)?;
            }
            line = b"* OK ID metadata received\r\n".to_vec();
        }
        self.pending = std::io::Cursor::new(line);
        self.pending.read(buf)
    }
}
impl<T: std::io::Read + std::io::Write> std::io::Write for ImapIdStream<T> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.inner.get_mut().write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.get_mut().flush()
    }
}

impl std::io::Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Stream::Tls(s) => s.read(buf),
            Stream::Plain(s) => s.read(buf),
            Stream::IdCompatible(s) => s.read(buf),
        }
    }
}

impl std::io::Write for Stream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Stream::Tls(s) => s.write(buf),
            Stream::Plain(s) => s.write(buf),
            Stream::IdCompatible(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Stream::Tls(s) => s.flush(),
            Stream::Plain(s) => s.flush(),
            Stream::IdCompatible(s) => s.flush(),
        }
    }
}

type ImapSess = imap::Session<Stream>;

fn imap_session(acc: &Account, pwd: &str) -> Result<ImapSess, String> {
    imap_session_interrupt(acc, pwd, None)
}
fn imap_session_interrupt(
    acc: &Account,
    pwd: &str,
    interrupt: Option<&live::Interrupt>,
) -> Result<ImapSess, String> {
    if acc.imap_host.trim().is_empty() {
        return Err("没填 IMAP 服务器".into());
    }
    let addr = format!("{}:{}", acc.imap_host, acc.imap_port);
    let sock = addr
        .to_socket_addrs()
        .map_err(|e| format!("解析服务器地址失败：{e}"))?
        .next()
        .ok_or_else(|| format!("服务器地址 {addr} 没有解析结果"))?;
    let tcp = TcpStream::connect_timeout(&sock, Duration::from_secs(12))
        .map_err(|e| format!("连不上 {}：{e}", acc.imap_host))?;
    if let Some(interrupt) = interrupt {
        interrupt.register(&tcp)?;
    }
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(30)));

    let id_active = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stream = if imap_tls(acc) {
        let mut tb = native_tls::TlsConnector::builder();
        if acc.insecure {
            // 内网服务器几乎都是自签证书、而且是用 IP 直连，默认校验一定过不去
            tb.danger_accept_invalid_certs(true);
            tb.danger_accept_invalid_hostnames(true);
        }
        let tls = tb.build().map_err(|e| format!("TLS 初始化失败：{e}"))?;
        let stream = tls.connect(&acc.imap_host, tcp).map_err(|e| {
            let s = e.to_string();
            // 0x80090308 / invalid token：对端根本不是 TLS 服务，十有八九是端口填错了
            let not_tls = s.contains("invalid token")
                || s.contains("标志无效")
                || s.contains("-2146893048")
                || s.contains("-2146893053")
                || s.contains("wrong version number")
                || s.contains("closed session")
                || s.contains("unexpected eof");
            let hint = if not_tls {
                "这个端口上好像不是加密服务：要么端口填错了（收件 993 或 143，发件 465 / 587 / 25），要么这台服务器就不支持 SSL —— 把 SSL/TLS 取消勾选再试"
            } else {
                "服务器名 / 端口对不对？内网自签证书要把「跳过证书校验」勾上"
            };
            format!("TLS 握手失败：{s}\n{hint}")
        })?;
        Stream::Tls(Box::new(stream))
    } else {
        Stream::Plain(tcp)
    };
    let mut client = imap::Client::new(Stream::IdCompatible(Box::new(ImapIdStream::new(
        stream,
        id_active.clone(),
    ))));
    client
        .read_greeting()
        .map_err(|e| format!("IMAP 服务器没应答：{e}"))?;
    let mut session = client
        .login(&acc.email, pwd)
        .map_err(|(e, _)| format!("邮箱登录失败：{}", imap_error(e)))?;
    identify_imap_client(&mut session, &id_active)?;
    Ok(session)
}

/// Advertise our actual client identity only when the server supports RFC 2971.
/// No impersonation, no credentials/contact data in ID, no retry past an access denial.
fn identify_imap_client<T: std::io::Read + std::io::Write>(
    session: &mut imap::Session<T>,
    active: &std::sync::atomic::AtomicBool,
) -> Result<(), String> {
    let supports_id = session
        .capabilities()
        .map_err(|e| format!("读取 IMAP 能力失败：{}", imap_error(e)))?
        .has_str("ID");
    if supports_id {
        active.store(true, std::sync::atomic::Ordering::Relaxed);
        let result = session.run_command_and_check_ok(format!(
            "ID (\"name\" \"MD Mail\" \"version\" \"{}\" \"os\" \"{}\")",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS
        ));
        active.store(false, std::sync::atomic::Ordering::Relaxed);
        result.map_err(|e| format!("登记邮件客户端失败：{}", imap_error(e)))?;
    }
    Ok(())
}

fn imap_error(error: impl std::fmt::Display) -> String {
    let text = error.to_string();
    if text.to_ascii_lowercase().contains("unsafe login") {
        format!("{text}。服务器拒绝了当前客户端访问，并非文件夹为空；请在 163 网页邮箱确认 IMAP/SMTP 已开启、使用客户端授权码，并完成账号安全验证。仍被拒绝时请联系邮箱服务商，不会改用其他客户端身份绕过限制")
    } else {
        text
    }
}

/// RFC 2047 编码的主题 / 姓名，交给 mail-parser 解；遇到没编码的 8bit 头（GBK/GB18030）再兜一层。
fn decode_header(raw: &[u8]) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let mut buf = b"Subject: ".to_vec();
    buf.extend_from_slice(raw);
    buf.extend_from_slice(b"\r\n\r\n");
    let parsed = mail_parser::MessageParser::new()
        .parse(buf.as_slice())
        .and_then(|m| m.subject().map(|s| s.to_string()));
    let text = match parsed {
        // 解出来干净就直接用
        Some(t) if !t.contains('\u{fffd}') => t,
        // 解出 � 但原始头是纯 ASCII（多半是未知 charset 的 =?..?=），保留解析结果
        Some(t) if raw.iter().all(|b| b.is_ascii()) => t,
        // 剩下的就是没做 RFC2047 编码的 8bit 头：MDaemon / 国内老邮件常见 GBK，
        // 按 UTF-8 → GB18030 → latin1 依次试
        _ => raw_header_text(raw),
    };
    text.replace(['\r', '\n'], " ").trim().to_string()
}

/// 兜底：原始头字节按 UTF-8 → GB18030 → latin1 猜一遍。
fn raw_header_text(raw: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(raw) {
        return s.to_string();
    }
    let (cow, _, _) = encoding_rs::GB18030.decode(raw);
    if !cow.contains('\u{fffd}') {
        return cow.to_string();
    }
    let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(raw);
    if !cow.contains('\u{fffd}') {
        return cow.to_string();
    }
    String::from_utf8_lossy(raw).to_string()
}

/// 从整封原始邮件里抠出某个头的原始值（含续行拼接），再交给 `decode_header`。
/// mail-parser 解析整封邮件时，8bit GBK 主题会被替换成 �，这里用它救回来。
fn trim_cr(b: &[u8]) -> &[u8] {
    if b.last() == Some(&b'\r') {
        &b[..b.len() - 1]
    } else {
        b
    }
}

fn raw_header_value(raw: &[u8], name: &str) -> Option<String> {
    let target = format!("{name}:");
    let lines: Vec<&[u8]> = raw.split(|b| *b == b'\n').collect();
    for (idx, line) in lines.iter().enumerate() {
        let l = trim_cr(line);
        if l.is_empty() {
            break; // 头区结束
        }
        if l.len() >= target.len() && l[..target.len()].eq_ignore_ascii_case(target.as_bytes()) {
            let mut val = l[target.len()..].to_vec();
            for next in lines.iter().skip(idx + 1) {
                let nl = trim_cr(next);
                if nl.first() == Some(&b' ') || nl.first() == Some(&b'\t') {
                    val.push(b' ');
                    val.extend_from_slice(&nl[1..]);
                } else {
                    break;
                }
            }
            return Some(decode_header(&val));
        }
    }
    None
}

fn addr_text(name: Option<&[u8]>, mailbox: Option<&[u8]>, host: Option<&[u8]>) -> String {
    let name = name.map(decode_header).unwrap_or_default();
    let mailbox = mailbox
        .map(|b| String::from_utf8_lossy(b).to_string())
        .unwrap_or_default();
    let host = host
        .map(|b| String::from_utf8_lossy(b).to_string())
        .unwrap_or_default();
    let addr = if mailbox.is_empty() {
        String::new()
    } else if host.is_empty() {
        mailbox
    } else {
        format!("{mailbox}@{host}")
    };
    if name.is_empty() {
        addr
    } else if addr.is_empty() {
        name
    } else {
        format!("{name} <{addr}>")
    }
}

/// 按 UID 集合取信封信息（主题 / 发件人 / 收件人 / 时间 / 已读 / 大小）
fn fetch_envelopes<T: std::io::Read + std::io::Write>(
    s: &mut imap::Session<T>,
    set: &str,
) -> Result<Vec<Value>, String> {
    let fetched = s
        .uid_fetch(set, "(ENVELOPE FLAGS RFC822.SIZE)")
        .map_err(|e| format!("取信件信息失败：{e}"))?;
    let mut items: Vec<Value> = Vec::new();
    for f in fetched.iter() {
        let uid = match f.uid {
            Some(u) => u,
            None => continue,
        };
        let env = f.envelope();
        let subject = env
            .and_then(|e| e.subject)
            .map(decode_header)
            .unwrap_or_else(|| "（无主题）".to_string());
        let from = env
            .and_then(|e| e.from.as_ref())
            .and_then(|v| v.first())
            .map(|a| addr_text(a.name, a.mailbox, a.host))
            .unwrap_or_default();
        let to = env
            .and_then(|e| e.to.as_ref())
            .map(|v| {
                v.iter()
                    .map(|a| addr_text(a.name, a.mailbox, a.host))
                    .collect::<Vec<_>>()
                    .join("，")
            })
            .unwrap_or_default();
        let raw_date = env
            .and_then(|e| e.date)
            .map(|d| String::from_utf8_lossy(d).to_string())
            .unwrap_or_default();
        let seen = f
            .flags()
            .iter()
            .any(|fl| matches!(fl, imap::types::Flag::Seen));
        items.push(json!({
            "uid": uid,
            "subject": subject,
            "from": from,
            "to": to,
            "date": raw_date,
            "time": mail_time_text(&raw_date),
            "seen": seen,
            "size": f.size.unwrap_or(0),
        }));
    }
    Ok(items)
}

/// 列出文件夹内邮件，按 offset/limit 分批返回；`total` 为邮件总量（徽标用）。
/// 返回 `{ items, total, offset, has_more }`。
fn imap_list(
    acc: &Account,
    pwd: &str,
    folder: &str,
    query: &str,
    offset: usize,
    limit: usize,
) -> Result<Value, String> {
    let mut s = imap_session(acc, pwd)?;
    let mailbox = s
        .examine(folder)
        .map_err(|e| format!("只读打开文件夹 {folder} 失败：{}", imap_error(e)))?;
    let initial_total = mailbox.exists;
    let mut uids: Vec<u32> = s
        .uid_search(query)
        .map_err(|e| format!("搜索失败：{e}"))?
        .into_iter()
        .collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    let total_all = uids.len();
    // SEARCH runs after EXAMINE: an unsolicited EXISTS can lag the actual UID set.
    // For ALL, use its exact count (also handles deletions); filtered results only
    // establish a lower bound and must not replace the full mailbox count.
    let folder_total = if query.trim().eq_ignore_ascii_case("ALL") {
        total_all as u64
    } else {
        u64::from(initial_total).max(total_all as u64)
    };
    let limit = limit.max(1);

    if uids.is_empty() {
        let _ = s.logout();
        return Ok(json!({
            "items": [],
            "total": 0,
            "folder_total": folder_total,
            "offset": 0,
            "has_more": false,
        }));
    }

    let start = offset.min(total_all);
    let end = (start + limit).min(total_all);
    let mut items: Vec<Value> = Vec::new();
    if start < end {
        let set = uids[start..end]
            .iter()
            .map(|u| u.to_string())
            .collect::<Vec<_>>()
            .join(",");
        items = fetch_envelopes(&mut s, &set)?;
        items.sort_by(|a, b| b["uid"].as_u64().cmp(&a["uid"].as_u64()));
    }
    let _ = s.logout();
    Ok(json!({
        "items": items,
        "total": total_all,
        "folder_total": folder_total,
        "offset": start,
        "has_more": end < total_all,
    }))
}

/// 把 IMAP 的 `Mon, 15 Dec 2026 16:35:00 +0800` 削成 `12-15 16:35`。
fn mail_time_text(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if let Ok(d) = chrono::DateTime::parse_from_rfc2822(s) {
        return d
            .with_timezone(&chrono::Local)
            .format("%m-%d %H:%M")
            .to_string();
    }
    // 有些服务器给的是 `15-Dec-2026 16:35:00 +0800`
    if let Ok(d) = chrono::NaiveDateTime::parse_from_str(s, "%d-%b-%Y %H:%M:%S %z") {
        return d.format("%m-%d %H:%M").to_string();
    }
    let parts: Vec<&str> = s.split_whitespace().collect();
    if parts.len() >= 4 {
        return format!(
            "{} {}",
            parts[1],
            parts[3].chars().take(5).collect::<String>()
        );
    }
    s.chars().take(24).collect()
}

/// 一个邮箱：`名字 <地址>`。
fn mp_mailbox(m: &mail_parser::Mailbox<'_>) -> String {
    let name = m.name().unwrap_or("");
    let addr = m.address().unwrap_or("");
    if name.is_empty() {
        addr.to_string()
    } else if addr.is_empty() {
        name.to_string()
    } else {
        format!("{name} <{addr}>")
    }
}

/// mail-parser 的地址项，可能是单邮箱，也可能是一个「组」。
fn mp_addr(a: &mail_parser::Address<'_>) -> String {
    match a {
        mail_parser::Address::Mailbox(m) => mp_mailbox(m),
        mail_parser::Address::Group(g) => g.name().unwrap_or("组").to_string(),
    }
}

fn imap_read(acc: &Account, pwd: &str, folder: &str, uid: u32) -> Result<Value, String> {
    let mut s = imap_session(acc, pwd)?;
    s.select(folder)
        .map_err(|e| format!("打开文件夹 {folder} 失败：{}", imap_error(e)))?;
    let fetched = s
        .uid_fetch(uid.to_string(), "(RFC822)")
        .map_err(|e| format!("读取邮件失败：{e}"))?;
    let raw = fetched
        .iter()
        .next()
        .and_then(|f| f.body())
        .ok_or_else(|| "服务器没返回这封信的内容".to_string())?
        .to_vec();

    // 读过了就打上 \Seen
    let _ = s.uid_store(uid.to_string(), "+FLAGS (\\Seen)");
    let _ = s.logout();

    let msg = mail_parser::MessageParser::new()
        .parse(raw.as_slice())
        .ok_or_else(|| "这封信解析失败（格式不规范）".to_string())?;
    let html = msg.body_html(0).map(|c| c.to_string()).unwrap_or_default();
    let text = msg.body_text(0).map(|c| c.to_string()).unwrap_or_default();
    let subject = {
        let parsed = msg.subject().unwrap_or("").to_string();
        if parsed.contains('\u{fffd}') {
            // 8bit GBK 主题：mail-parser 解出来是 �，回原始字节重解
            raw_header_value(&raw, "Subject")
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(parsed)
        } else if parsed.trim().is_empty() {
            "（无主题）".to_string()
        } else {
            parsed
        }
    };
    let from = msg
        .from()
        .and_then(|f| f.first())
        .map(|m| mp_mailbox(&m))
        .unwrap_or_default();
    let to = msg
        .to()
        .map(|list| {
            list.iter()
                .map(|a| mp_addr(&a))
                .collect::<Vec<_>>()
                .join("，")
        })
        .unwrap_or_default();
    let date = msg
        .date()
        .map(|d| {
            chrono::DateTime::from_timestamp(d.to_timestamp(), 0)
                .map(|t| {
                    t.with_timezone(&chrono::Local)
                        .format("%Y-%m-%d %H:%M")
                        .to_string()
                })
                .unwrap_or_default()
        })
        .unwrap_or_default();
    let attachments: Vec<Value> = mail_file_parts(&msg)
        .into_iter()
        .enumerate()
        .map(|(index, a)| {
            let mut url =
                reqwest::Url::parse("http://localhost/api/modules/mail/attachment").unwrap();
            url.query_pairs_mut()
                .append_pair("account", &acc.id)
                .append_pair("folder", folder)
                .append_pair("uid", &uid.to_string())
                .append_pair("index", &index.to_string());
            json!({
                "name": a.attachment_name().unwrap_or("附件"),
                "size": a.decoded_len(),
                "inline": a.is_inline(),
                "content_id": a.content_id(),
                "url":format!("{}?{}",url.path(),url.query().unwrap_or("")),
            })
        })
        .collect();

    Ok(json!({
        "uid": uid,
        "subject": subject,
        "from": from,
        "to": to,
        "date": date,
        "html": html,
        "text": text,
        "attachments": attachments,
    }))
}

fn inventory_metadata(mail: &mail_parser::Message<'_>) -> Value {
    let cc = mail
        .cc()
        .map(|list| {
            list.mailboxes()
                .map(|a| mp_mailbox(&a))
                .collect::<Vec<_>>()
                .join("，")
        })
        .unwrap_or_default();
    let cc_addresses: Vec<String> = mail
        .cc()
        .map(|list| {
            list.mailboxes()
                .filter_map(|a| a.address().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let to = mail
        .to()
        .map(|list| {
            list.mailboxes()
                .map(|a| mp_mailbox(&a))
                .collect::<Vec<_>>()
                .join("，")
        })
        .unwrap_or_default();
    let to_addresses: Vec<String> = mail
        .to()
        .map(|list| {
            list.mailboxes()
                .filter_map(|a| a.address().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    json!({"business_scan_version":1,"subject":mail.subject().unwrap_or(""),"to":to,"to_addresses":to_addresses,"cc":cc,"cc_addresses":cc_addresses,"body_text":(0..mail.text_body().len()).filter_map(|i|mail.body_text(i)).map(|s|s.into_owned()).collect::<Vec<_>>()})
}
fn inventory_from_raw(
    raw: &[u8],
    tables: bool,
    business: bool,
    blobs: bool,
) -> Result<Value, String> {
    if raw.len() > 48 * 1024 * 1024 {
        return Err("邮件超过48MiB，无法扫描文件".into());
    }
    let mail = mail_parser::MessageParser::new()
        .parse(raw)
        .ok_or("邮件解析失败")?;
    let files:Vec<_>=mail_file_parts(&mail).iter().enumerate().map(|(index,p)|{
        let mut item=json!({"index":index,"name":p.attachment_name().unwrap_or("未命名文件"),"size":p.decoded_len(),"inline":p.is_inline(),"content_id":p.content_id()});
        if blobs{
            if p.decoded_len()<=32*1024*1024{
                let (bytes,problems)=p.decoded_checked();
                if problems.is_empty()&&bytes.len()<=32*1024*1024{item["blob_b64"]=json!(b64_encode(&bytes));}
                else{item["blob_error"]=json!("附件超过 32 MiB 或编码损坏，未包含缓存内容");}
            }else{item["blob_error"]=json!("附件超过 32 MiB，未包含缓存内容");}
        }
        item
    }).collect();
    let bodies: Vec<_> = if tables || business {
        (0..mail.html_body().len())
            .filter_map(|i| mail.body_html(i))
            .filter(|v| business || v.to_ascii_lowercase().contains("<table"))
            .map(|v| v.into_owned())
            .collect()
    } else {
        Vec::new()
    };
    let mut result = json!({"files":files,"file_scan_version":2,"body_html":bodies,"body_table_scan_version":if tables||business{1}else{0}});
    if business {
        let metadata = inventory_metadata(&mail);
        for (key, value) in metadata.as_object().unwrap() {
            result[key] = value.clone();
        }
    }
    Ok(result)
}
fn imap_file_inventory(
    acc: &Account,
    folder: &str,
    uid: u32,
    tables: bool,
    business: bool,
    blobs: bool,
) -> Result<Value, String> {
    let mut session = imap_session(acc, &acc.password)?;
    session.examine(folder).map_err(imap_error)?;
    let fetched = session
        .uid_fetch(uid.to_string(), "(UID BODY.PEEK[]<0.50331649>)")
        .map_err(imap_error)?;
    let raw = fetched
        .iter()
        .find(|f| f.uid == Some(uid))
        .and_then(|f| f.body())
        .ok_or("服务器没有返回邮件内容")?;
    let result = inventory_from_raw(raw, tables, business, blobs);
    let _ = session.logout();
    result
}
#[derive(Deserialize)]
pub struct InventoryQ {
    account: String,
    folder: String,
    uid: u32,
    #[serde(default)]
    tables: bool,
    #[serde(default)]
    business: bool,
    #[serde(default)]
    blobs: bool,
}
pub async fn file_inventory(
    Query(q): Query<InventoryQ>,
    headers: axum::http::HeaderMap,
) -> Json<ApiResponse<Value>> {
    if headers
        .get("sec-fetch-site")
        .is_some_and(|v| v != "same-origin" && v != "none")
    {
        return ApiResponse::fail("请在邮箱页面扫描文件");
    }
    let Some(acc) = active_account().filter(|a| a.id == q.account && !a.password.is_empty()) else {
        return ApiResponse::fail("邮箱账号已切换");
    };
    if q.uid == 0 || q.folder.is_empty() || q.folder.contains(['\r', '\n', '\0']) {
        return ApiResponse::fail("参数不合法");
    }
    match tokio::task::spawn_blocking(move || {
        imap_file_inventory(&acc, &q.folder, q.uid, q.tables, q.business, q.blobs)
    })
    .await
    {
        Ok(Ok(v)) => ApiResponse::ok(v),
        Ok(Err(e)) => ApiResponse::fail(e),
        Err(_) => ApiResponse::fail("文件扫描失败"),
    }
}

#[derive(Deserialize)]
pub struct AttachmentQ {
    account: String,
    folder: String,
    uid: u32,
    index: usize,
}
fn b64_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            T[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}
fn attachment_filename(name: &str) -> String {
    let safe: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("附件")
        .chars()
        .filter(|c| !c.is_control())
        .take(180)
        .collect();
    if safe.trim().is_empty() {
        "附件".into()
    } else {
        safe
    }
}
/// Keep historical attachment indices stable; append real embedded file parts once.
fn mail_file_parts<'a>(mail: &'a mail_parser::Message<'_>) -> Vec<mail_parser::MessagePart<'a>> {
    let mut files: Vec<_> = mail.attachments().collect();
    let mut seen: std::collections::HashSet<_> = files.iter().map(|p| p.id()).collect();
    for part in mail.parts() {
        if seen.contains(&part.id()) || part.is_multipart() || part.is_message() {
            continue;
        }
        let named = part.attachment_name().is_some_and(|s| !s.trim().is_empty());
        let excel = part
            .content_type()
            .and_then(|c| c.subtype())
            .is_some_and(|s| {
                let s = s.to_ascii_lowercase();
                s.contains("spreadsheetml") || s.contains("ms-excel")
            });
        if named || excel || (part.is_inline() && !part.is_text()) {
            seen.insert(part.id());
            files.push(part);
        }
    }
    files
}

fn extract_attachment(raw: &[u8], index: usize) -> Result<(String, Vec<u8>), String> {
    let mail = mail_parser::MessageParser::new()
        .parse(raw)
        .ok_or("邮件格式解析失败")?;
    let files = mail_file_parts(&mail);
    let part = files.get(index).ok_or("附件不存在或已被移除")?;
    if part.decoded_len() > 32 * 1024 * 1024 {
        return Err("附件超过 32 MiB，无法下载".into());
    }
    let (bytes, problems) = part.decoded_checked();
    if !problems.is_empty() {
        return Err("附件编码损坏，未下载".into());
    }
    if bytes.len() > 32 * 1024 * 1024 {
        return Err("附件超过 32 MiB，无法下载".into());
    }
    Ok((
        attachment_filename(part.attachment_name().unwrap_or("附件")),
        bytes.into_owned(),
    ))
}
fn imap_attachment(acc: &Account, q: &AttachmentQ) -> Result<(String, Vec<u8>), String> {
    const MAX_MAIL: usize = 48 * 1024 * 1024;
    let mut session = imap_session(acc, &acc.password)?;
    session.examine(&q.folder).map_err(imap_error)?;
    let fetched = session
        .uid_fetch(
            q.uid.to_string(),
            format!("(UID BODY.PEEK[]<0.{}>)", MAX_MAIL + 1),
        )
        .map_err(imap_error)?;
    let raw = fetched
        .iter()
        .find(|f| f.uid == Some(q.uid))
        .and_then(|f| f.body())
        .ok_or("服务器没有返回邮件内容")?;
    if raw.len() > MAX_MAIL {
        return Err("邮件超过 48 MiB，无法下载附件".into());
    }
    let result = extract_attachment(raw, q.index);
    let _ = session.logout();
    result
}
pub async fn attachment(
    Query(q): Query<AttachmentQ>,
    headers: axum::http::HeaderMap,
) -> axum::response::Response {
    use axum::{
        http::{header, StatusCode},
        response::IntoResponse,
    };
    if headers
        .get("sec-fetch-site")
        .is_some_and(|v| v != "same-origin" && v != "none")
    {
        return (StatusCode::FORBIDDEN, "请从邮箱页面下载附件").into_response();
    }
    let Some(acc) = active_account().filter(|a| a.id == q.account && !a.password.is_empty()) else {
        return (StatusCode::UNAUTHORIZED, "账号已切换，请重新打开邮件").into_response();
    };
    if q.uid == 0 || q.index > 10000 || q.folder.is_empty() || q.folder.contains(['\r', '\n', '\0'])
    {
        return (StatusCode::BAD_REQUEST, "附件参数不正确").into_response();
    }
    let result = tokio::task::spawn_blocking(move || imap_attachment(&acc, &q)).await;
    match result {
        Ok(Ok((name, bytes))) => {
            let encoded: String = name
                .as_bytes()
                .iter()
                .map(|b| format!("%{b:02X}"))
                .collect();
            let mut res = (StatusCode::OK, bytes).into_response();
            res.headers_mut().insert(
                header::CONTENT_TYPE,
                "application/octet-stream".parse().unwrap(),
            );
            res.headers_mut().insert(
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"attachment\"; filename*=UTF-8''{encoded}")
                    .parse()
                    .unwrap(),
            );
            res.headers_mut()
                .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
            res.headers_mut()
                .insert("x-content-type-options", "nosniff".parse().unwrap());
            res
        }
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, e).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "附件下载线程异常，请重试",
        )
            .into_response(),
    }
}
#[cfg(test)]
mod attachment_tests {
    use super::*;
    #[test]
    fn business_inventory_keeps_actual_cc_and_all_text_bodies() {
        let raw="Subject: business\r\nTo: Receiver <to@example.invalid>\r\nCc: Amy <AMYLIANG@tencent.com>, Other <other@example.invalid>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n送货人：张甲\r\nIDC：测试机房";
        let mail = mail_parser::MessageParser::new()
            .parse(raw.as_bytes())
            .unwrap();
        let out = inventory_metadata(&mail);
        assert_eq!(out["to_addresses"][0], "to@example.invalid");
        assert!(out["to"].as_str().unwrap().contains("Receiver"));
        assert_eq!(out["business_scan_version"], 1);
        assert_eq!(out["cc_addresses"][0], "AMYLIANG@tencent.com");
        assert_eq!(out["cc_addresses"].as_array().unwrap().len(), 2);
        assert!(out["body_text"][0].as_str().unwrap().contains("送货人"));
        let none = mail_parser::MessageParser::new()
            .parse(b"Subject: plain\r\n\r\nno cc")
            .unwrap();
        assert!(inventory_metadata(&none)["cc_addresses"]
            .as_array()
            .unwrap()
            .is_empty());
        let grouped = mail_parser::MessageParser::new()
            .parse(b"Cc: team: Amy <amyliang@tencent.com>, other@example.invalid;\r\n\r\nbody")
            .unwrap();
        let info = inventory_metadata(&grouped);
        assert_eq!(info["cc_addresses"].as_array().unwrap().len(), 2);
        assert!(info["cc"]
            .as_str()
            .unwrap()
            .contains("amyliang@tencent.com"));
    }
    #[test]
    fn files_include_embedded_templates_once_and_keep_original_indices() {
        let raw=concat!("MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=x\r\n\r\n",
        "--x\r\nContent-Type: text/html\r\n\r\n<a href=\"cid:template\">模板</a><a href=\"https://example.invalid/out.xlsx\">外部链接</a>\r\n",
        "--x\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=first.xlsx\r\n\r\nfirst\r\n",
        "--x\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.template; name=body.xltx\r\nContent-Disposition: inline; filename=body.xltx\r\nContent-ID: <template>\r\n\r\nsecond\r\n--x--\r\n");
        let mail = mail_parser::MessageParser::new()
            .parse(raw.as_bytes())
            .unwrap();
        let files = mail_file_parts(&mail);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].attachment_name(), Some("first.xlsx"));
        assert_eq!(files[1].attachment_name(), Some("body.xltx"));
        assert!(files[1].is_inline());
        assert_eq!(files[1].content_id(), Some("template"));
        assert_eq!(
            extract_attachment(raw.as_bytes(), 1).unwrap().0,
            "body.xltx"
        );
    }
    #[test]
    fn decodes_original_bytes_and_selects_attachment_by_index() {
        let raw=concat!("MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n",
        "--x\r\nContent-Type: text/plain\r\n\r\nmail\r\n",
        "--x\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"first.xlsx\"\r\nContent-Transfer-Encoding: base64\r\n\r\nUEsDBA==\r\n",
        "--x\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"second.pdf\"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0=\r\n--x--\r\n");
        assert_eq!(
            extract_attachment(raw.as_bytes(), 0).unwrap(),
            ("first.xlsx".into(), b"PK\x03\x04".to_vec())
        );
        assert_eq!(
            extract_attachment(raw.as_bytes(), 1).unwrap(),
            ("second.pdf".into(), b"%PDF-".to_vec())
        );
        assert!(extract_attachment(raw.as_bytes(), 2).is_err());
        assert_eq!(
            attachment_filename("../folder/发货明细.xlsx\r\n"),
            "发货明细.xlsx"
        );
    }
}

#[cfg(test)]
fn list_user_folders<T: std::io::Read + std::io::Write>(
    s: &mut imap::Session<T>,
) -> Result<Vec<Value>, String> {
    use imap::types::{NameAttribute, StatusAttribute, UnsolicitedResponse};
    let mailboxes = s
        .list(None::<&str>, Some("*"))
        .map_err(|e| format!("列出文件夹失败：{e}"))?;
    let mut folders = Vec::new();
    for mb in mailboxes.iter() {
        let name = mb.name();
        // LIST is the authority on what the authenticated user can see. A
        // hierarchy-only parent is useful for navigation but cannot be opened.
        let has_flag = |flag: &str| {
            mb.attributes().iter().any(|a| {
                matches!(a,
            NameAttribute::Custom(v) if v.eq_ignore_ascii_case(flag))
            })
        };
        let selectable = !(mb.attributes().contains(&NameAttribute::NoSelect)
            || has_flag("\\Noselect")
            || has_flag("\\NonExistent"));
        let role = if name.eq_ignore_ascii_case("INBOX") {
            "inbox"
        } else if has_flag("\\Sent") {
            "sent"
        } else {
            ""
        };
        if !selectable {
            folders.push(json!({ "name": name, "count": null, "selectable": false, "role": role }));
            continue;
        }
        // imap 2.4 routes * STATUS to this channel. The returned Mailbox.exists
        // is filled by * EXISTS (SELECT/EXAMINE), not by STATUS MESSAGES.
        s.unsolicited_responses.try_iter().for_each(drop);
        let ok = s.status(name, "(MESSAGES)").is_ok();
        let count = s
            .unsolicited_responses
            .try_iter()
            .filter_map(|response| match response {
                UnsolicitedResponse::Status {
                    mailbox,
                    attributes,
                } if ok && mailbox == name => attributes.into_iter().find_map(|a| match a {
                    StatusAttribute::Messages(n) => Some(n),
                    _ => None,
                }),
                _ => None,
            })
            .last();
        folders.push(json!({ "name": name, "count": count, "selectable": true, "role": role }));
    }
    Ok(folders)
}

#[cfg(test)]
mod folder_tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    #[test]
    fn selected_roots_include_all_descendants_without_siblings() {
        for delimiter in ["/", "."] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let root = "Root";
            let child = format!("Root{delimiter}Child");
            let grand = format!("{child}{delimiter}Deep");
            let (c, g) = (child.clone(), grand.clone());
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                write!(stream, "* OK fixture\r\n").unwrap();
                for (expected,reply) in [
                    ("LOGIN".to_string(),String::new()),
                    ("LIST \"\" \"Root\"".into(),format!("* LIST (\\Noselect) \"{delimiter}\" Root\r\n")),
                    (format!("LIST \"\" \"Root{delimiter}*\""),format!("* LIST () \"{delimiter}\" \"{c}\"\r\n* LIST () \"{delimiter}\" \"{g}\"\r\n* LIST () \"{delimiter}\" RootOther\r\n")),
                    (format!("STATUS \"{c}\" (MESSAGES)"),format!("* STATUS \"{c}\" (MESSAGES 0)\r\n")),
                    (format!("STATUS \"{g}\" (MESSAGES)"),format!("* STATUS \"{g}\" (MESSAGES 3)\r\n")),
                ] {
                    let mut line=String::new();reader.read_line(&mut line).unwrap();
                    let (tag,cmd)=line.trim_end().split_once(' ').unwrap();
                    if expected=="LOGIN" {assert!(cmd.starts_with("LOGIN"))}else{assert_eq!(cmd,expected);}
                    write!(stream,"{reply}{tag} OK done\r\n").unwrap();
                }
            });
            let mut client = imap::Client::new(TcpStream::connect(addr).unwrap());
            client.read_greeting().unwrap();
            let mut session = client
                .login("fixture", "fixture")
                .map_err(|(e, _)| e)
                .unwrap();
            let data = selected_folder_tree(&mut session, &[root.into()]).unwrap();
            assert_eq!(data.len(), 3);
            let r = data.iter().find(|v| v["name"] == root).unwrap();
            assert_eq!(r["selectable"], false);
            let c = data.iter().find(|v| v["name"] == child).unwrap();
            assert_eq!(c["count"], 0);
            assert_eq!(c["depth"], 1);
            let g = data.iter().find(|v| v["name"] == grand).unwrap();
            assert_eq!(g["count"], 3);
            assert_eq!(g["depth"], 2);
            assert_eq!(g["root"], root);
            server.join().unwrap();
        }
    }

    #[test]
    fn manual_folder_lookup_never_lists_all_and_encodes_prefix() {
        assert_eq!(encode_folder_name("发货清单"), "&U9GNJ24FU1U-");
        assert_eq!(
            encode_folder_name("INBOX/&U9GNJ24FU1U-"),
            "INBOX/&U9GNJ24FU1U-"
        );
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            write!(stream, "* OK test\r\n").unwrap();
            for (command, reply) in [
                ("LOGIN", ""),
                ("LIST \"\" \"&U9GNJ24FU1U-\"", ""),
                ("LIST \"\" \"\"", "* LIST (\\Noselect) \"/\" \"\"\r\n"),
                (
                    "LIST \"\" \"INBOX/&U9GNJ24FU1U-\"",
                    "* LIST () \"/\" \"INBOX/&U9GNJ24FU1U-\"\r\n",
                ),
                (
                    "STATUS \"INBOX/&U9GNJ24FU1U-\" (MESSAGES)",
                    "* STATUS \"INBOX/&U9GNJ24FU1U-\" (MESSAGES 0)\r\n",
                ),
            ] {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let (tag, cmd) = line.trim_end().split_once(' ').unwrap();
                if command == "LOGIN" {
                    assert!(cmd.starts_with(command));
                } else {
                    assert_eq!(cmd, command);
                }
                write!(stream, "{reply}{tag} OK done\r\n").unwrap();
            }
        });
        let mut client = imap::Client::new(TcpStream::connect(addr).unwrap());
        client.read_greeting().unwrap();
        let mut session = client
            .login("fixture", "fixture")
            .map_err(|(e, _)| e)
            .unwrap();
        let names = resolve_selected_folders(&mut session, &["发货清单".into()]).unwrap();
        assert_eq!(names, ["INBOX/&U9GNJ24FU1U-"]);
        let counts = selected_folder_counts(&mut session, &names);
        assert_eq!(counts.len(), 1);
        assert_eq!(counts[0]["count"], 0);
        server.join().unwrap();
    }

    #[test]
    fn id_metadata_literals_preserve_final_security_status() {
        use std::io::{Cursor, Read};
        let active = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let input = b"* ID (\"name\" {3}\r\n163 \"version\" \"1\")\r\nA4 NO permission denied\r\n";
        let mut stream = ImapIdStream::new(Cursor::new(input.to_vec()), active);
        let mut buf = [0; 512];
        let len = stream.read(&mut buf).unwrap();
        assert_eq!(&buf[..len], b"* OK ID metadata received\r\n");
        let len = stream.read(&mut buf).unwrap();
        assert_eq!(&buf[..len], b"A4 NO permission denied\r\n");
        // Outside ID, the same text is forwarded unchanged (including mail content).
        let active = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut stream = ImapIdStream::new(Cursor::new(input.to_vec()), active);
        let mut out = Vec::new();
        stream.read_to_end(&mut out).unwrap();
        assert_eq!(out, input);
    }

    #[test]
    fn client_identity_is_sent_only_when_advertised() {
        for supports_id in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                write!(stream, "* OK fixture\r\n").unwrap();
                for (prefix, data) in [
                    ("LOGIN", String::new()),
                    (
                        "CAPABILITY",
                        format!(
                            "* CAPABILITY IMAP4rev1{}\r\n",
                            if supports_id { " ID" } else { "" }
                        ),
                    ),
                ] {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    let (tag, cmd) = line.trim_end().split_once(' ').unwrap();
                    assert!(cmd.starts_with(prefix));
                    write!(stream, "{data}{tag} OK done\r\n").unwrap();
                }
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let (mut tag, mut cmd) = line.trim_end().split_once(' ').unwrap();
                if supports_id {
                    assert_eq!(
                        cmd,
                        format!(
                            "ID (\"name\" \"MD Mail\" \"version\" \"{}\" \"os\" \"{}\")",
                            env!("CARGO_PKG_VERSION"),
                            std::env::consts::OS
                        )
                    );
                    write!(stream, "* ID NIL\r\n{tag} OK done\r\n").unwrap();
                    line.clear();
                    reader.read_line(&mut line).unwrap();
                    (tag, cmd) = line.trim_end().split_once(' ').unwrap();
                }
                assert_eq!(cmd, "EXAMINE \"INBOX\"");
                // A remaining security rejection stays an error; no SELECT fallback.
                write!(stream, "{tag} NO EXAMINE Unsafe Login\r\n").unwrap();
            });
            let active = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let mut client = imap::Client::new(ImapIdStream::new(
                TcpStream::connect(addr).unwrap(),
                active.clone(),
            ));
            client.read_greeting().unwrap();
            let mut s = client
                .login("fixture", "fixture")
                .map_err(|(e, _)| e)
                .unwrap();
            identify_imap_client(&mut s, &active).unwrap();
            let error = imap_error(s.examine("INBOX").unwrap_err());
            assert!(error.contains("并非文件夹为空") && error.contains("服务器拒绝"));
            server.join().unwrap();
        }
    }

    // No account store: every call connects to this ephemeral loopback server.
    #[test]
    fn nested_folder_reads_all_envelopes_in_three_batches() {
        const FOLDER: &str = "INBOX/&U9GNJ24FU1U-";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                write!(stream, "* OK fixture\r\n").unwrap();
                loop {
                    let mut line = String::new();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    let (tag, cmd) = line.trim_end().split_once(' ').unwrap();
                    let mut data = String::new();
                    if cmd.starts_with("LOGIN ") {
                    } else if cmd == "CAPABILITY" {
                        data = "* CAPABILITY IMAP4rev1\r\n".into();
                    } else if cmd == format!("EXAMINE \"{FOLDER}\"") {
                        data = "* 161 EXISTS\r\n".into();
                    } else if cmd == "UID SEARCH ALL" {
                        data = format!(
                            "* SEARCH {}\r\n",
                            (1..=161)
                                .map(|u| u.to_string())
                                .collect::<Vec<_>>()
                                .join(" ")
                        );
                    } else if let Some(fetch) = cmd.strip_prefix("UID FETCH ") {
                        let (uids, _) = fetch.split_once(' ').unwrap();
                        for u in uids.split(',').rev() {
                            data.push_str(&format!(
                                "* {u} FETCH (UID {u} FLAGS () RFC822.SIZE 12)\r\n"
                            ));
                        }
                    } else if cmd == "LOGOUT" {
                        write!(stream, "* BYE done\r\n{tag} OK done\r\n").unwrap();
                        break;
                    } else {
                        panic!("unexpected fixture command: {cmd}");
                    }
                    write!(stream, "{data}{tag} OK done\r\n").unwrap();
                }
            }
        });
        let acc = Account {
            email: "demo@example.invalid".into(),
            imap_host: "127.0.0.1".into(),
            imap_port: port,
            ..Default::default()
        };
        let mut ids = Vec::new();
        for (offset, size, more) in [(0, 80, true), (80, 80, true), (160, 1, false)] {
            let page = imap_list(&acc, "fixture", FOLDER, "ALL", offset, 80).unwrap();
            assert_eq!(page["total"], 161);
            assert_eq!(page["folder_total"], 161);
            assert_eq!(page["has_more"], more);
            let items = page["items"].as_array().unwrap();
            assert_eq!(items.len(), size);
            ids.extend(items.iter().map(|m| m["uid"].as_u64().unwrap()));
        }
        assert_eq!(ids, (1..=161).rev().collect::<Vec<_>>());
        server.join().unwrap();
    }

    #[test]
    fn search_snapshot_corrects_stale_exists_for_additions_and_deletions() {
        for (reported, query, uids, expected) in [
            (3, "ALL", 6, 6),
            (6, "ALL", 3, 3),
            (6, "TEXT \"match\"", 1, 6),
            (3, "TEXT \"match\"", 6, 6),
            (3, "ALL", 0, 0),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                write!(stream, "* OK fixture\r\n").unwrap();
                loop {
                    let mut line = String::new();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    let (tag, cmd) = line.trim_end().split_once(' ').unwrap();
                    let data = if cmd.starts_with("LOGIN ") {
                        String::new()
                    } else if cmd == "CAPABILITY" {
                        "* CAPABILITY IMAP4rev1\r\n".into()
                    } else if cmd == "EXAMINE \"INBOX\"" {
                        format!("* {reported} EXISTS\r\n")
                    } else if cmd == format!("UID SEARCH {query}") {
                        if uids == 0 {
                            "* SEARCH\r\n".into()
                        } else {
                            format!(
                                "* SEARCH {}\r\n",
                                (1..=uids)
                                    .map(|u| u.to_string())
                                    .collect::<Vec<_>>()
                                    .join(" ")
                            )
                        }
                    } else if let Some(fetch) = cmd.strip_prefix("UID FETCH ") {
                        fetch
                            .split_once(' ')
                            .unwrap()
                            .0
                            .split(',')
                            .map(|u| format!("* {u} FETCH (UID {u} FLAGS () RFC822.SIZE 12)\r\n"))
                            .collect::<String>()
                    } else if cmd == "LOGOUT" {
                        write!(stream, "* BYE done\r\n{tag} OK done\r\n").unwrap();
                        break;
                    } else {
                        panic!("unexpected {cmd}")
                    };
                    write!(stream, "{data}{tag} OK done\r\n").unwrap();
                }
            });
            let acc = Account {
                email: "fixture@example.invalid".into(),
                imap_host: "127.0.0.1".into(),
                imap_port: port,
                ..Default::default()
            };
            let page = imap_list(&acc, "fixture", "INBOX", query, 0, 80).unwrap();
            assert_eq!(page["total"], uids);
            assert_eq!(page["folder_total"], expected);
            server.join().unwrap();
        }
    }

    // Exercise the real imap crate, including where it delivers STATUS responses.
    #[test]
    fn folder_listing_keeps_nested_and_unknown_counts() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut input = BufReader::new(stream.try_clone().unwrap());
            write!(stream, "* OK test mailbox\r\n").unwrap();
            for (command, data, status) in [
                ("LOGIN", "", "OK"),
                (
                    "LIST",
                    concat!(
                        "* LIST () \"/\" INBOX\r\n",
                        "* LIST (\\Noselect) \"/\" Root\r\n",
                        "* LIST () \"/\" \"INBOX/Project-Sent\"\r\n",
                        "* LIST () \"/\" Empty\r\n",
                        "* LIST () \"/\" Unknown\r\n",
                        "* LIST () \"/\" Unreported\r\n"
                    ),
                    "OK",
                ),
                (
                    "STATUS \"INBOX\" (MESSAGES)",
                    "* STATUS INBOX (MESSAGES 0)\r\n",
                    "OK",
                ),
                (
                    "STATUS \"INBOX/Project-Sent\" (MESSAGES)",
                    "* STATUS \"INBOX/Project-Sent\" (MESSAGES 12)\r\n",
                    "OK",
                ),
                (
                    "STATUS \"Empty\" (MESSAGES)",
                    "* STATUS Empty (MESSAGES 0)\r\n",
                    "OK",
                ),
                ("STATUS \"Unknown\" (MESSAGES)", "", "NO"),
                (
                    "STATUS \"Unreported\" (MESSAGES)",
                    "* STATUS Other (MESSAGES 0)\r\n",
                    "OK",
                ),
            ] {
                let mut line = String::new();
                input.read_line(&mut line).unwrap();
                let (tag, request) = line.trim_end().split_once(' ').unwrap();
                if command.starts_with("STATUS") {
                    assert_eq!(request, command);
                } else {
                    assert!(request.starts_with(command));
                }
                write!(stream, "{data}{tag} {status} done\r\n").unwrap();
            }
        });
        let mut client = imap::Client::new(TcpStream::connect(addr).unwrap());
        client.read_greeting().unwrap();
        let mut session = client.login("demo", "demo").map_err(|(e, _)| e).unwrap();
        let data = list_user_folders(&mut session).unwrap();
        server.join().unwrap();
        assert_eq!(data.len(), 6);
        assert_eq!(
            data[0],
            json!({"name":"INBOX", "count":0, "role":"inbox", "selectable":true})
        );
        assert_eq!(data[1]["selectable"], false);
        assert_eq!(data[2]["name"], "INBOX/Project-Sent");
        assert_eq!(data[2]["count"], 12);
        assert_eq!(data[3]["name"], "Empty");
        assert_eq!(data[3]["count"], 0);
        assert!(data[4]["count"].is_null() && data[5]["count"].is_null());
    }
}

/* ---------------- SMTP ---------------- */

fn smtp_send(
    acc: &Account,
    pwd: &str,
    to: &[String],
    cc: &[String],
    subject: &str,
    body: &str,
    html: bool,
) -> Result<(), String> {
    use lettre::message::header::ContentType;
    use lettre::message::Mailbox;
    use lettre::transport::smtp::authentication::Credentials;
    use lettre::{Message as MailMessage, SmtpTransport, Transport};

    if acc.smtp_host.trim().is_empty() {
        return Err("没填 SMTP 服务器".into());
    }
    if to.is_empty() {
        return Err("收件人不能为空".into());
    }
    let from_addr: lettre::Address = acc
        .email
        .parse()
        .map_err(|e| format!("发件地址不合法：{e}"))?;
    let from_mbox = Mailbox::new(
        if acc.name.trim().is_empty() {
            None
        } else {
            Some(acc.name.clone())
        },
        from_addr,
    );

    let mut builder = MailMessage::builder()
        .from(from_mbox)
        .subject(subject.to_string());
    for one in to {
        builder = builder.to(parse_mbox(one)?);
    }
    for one in cc {
        builder = builder.cc(parse_mbox(one)?);
    }
    let ctype = if html {
        ContentType::TEXT_HTML
    } else {
        ContentType::TEXT_PLAIN
    };
    let mail = builder
        .header(ctype)
        .body(body.to_string())
        .map_err(|e| format!("组信失败：{e}"))?;

    // 加密方式：none 明文 / ssl 直连 TLS（465 这类）/ starttls 先明文再升级（587 这类）/ auto 按端口判
    let mode = match acc.smtp_mode.as_deref().unwrap_or("auto") {
        "none" => "none",
        "ssl" => "ssl",
        "starttls" => "starttls",
        _ => {
            if acc.smtp_port == 465 {
                "ssl"
            } else {
                "starttls"
            }
        }
    };
    let mailer = if !smtp_tls(acc) || mode == "none" {
        // 明文端口（内网中继、本地调试常见 25）
        SmtpTransport::builder_dangerous(&acc.smtp_host)
            .port(acc.smtp_port)
            .credentials(Credentials::new(acc.email.clone(), pwd.to_string()))
            .build()
    } else if acc.insecure {
        // 内网自签证书：跳过证书链与主机名校验
        use lettre::transport::smtp::client::{Tls, TlsParameters};
        // 用纯 IP 直连时，部分 TLS 实现不接受 IP 当 SNI/校验名，会握手失败；
        // 反正证书校验已经关掉，这里给一个合法的占位名即可。
        let is_ip = acc
            .smtp_host
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.');
        let sni = if is_ip {
            "localhost".to_string()
        } else {
            acc.smtp_host.clone()
        };
        let params = TlsParameters::builder(sni)
            .dangerous_accept_invalid_certs(true)
            .dangerous_accept_invalid_hostnames(true)
            .build()
            .map_err(|e| format!("TLS 初始化失败：{e}"))?;
        let tls = if mode == "ssl" {
            Tls::Wrapper(params)
        } else {
            Tls::Required(params)
        };
        SmtpTransport::builder_dangerous(&acc.smtp_host)
            .port(acc.smtp_port)
            .tls(tls)
            .timeout(Some(Duration::from_secs(30)))
            .credentials(Credentials::new(acc.email.clone(), pwd.to_string()))
            .build()
    } else {
        let base = if mode == "ssl" {
            SmtpTransport::relay(&acc.smtp_host)
        } else {
            SmtpTransport::starttls_relay(&acc.smtp_host)
        };
        base.map_err(|e| format!("SMTP 初始化失败：{e}"))?
            .port(acc.smtp_port)
            .credentials(Credentials::new(acc.email.clone(), pwd.to_string()))
            .build()
    };
    mailer.send(&mail).map_err(|e| format!("发送失败：{e}"))?;
    Ok(())
}

fn parse_mbox(one: &str) -> Result<lettre::message::Mailbox, String> {
    use lettre::message::Mailbox;
    let t = one.trim();
    if t.is_empty() {
        return Err("收件人里有空地址".into());
    }
    if let Ok(m) = t.parse::<Mailbox>() {
        return Ok(m);
    }
    let addr: lettre::Address = t
        .parse()
        .map_err(|e| format!("收件地址不合法（{t}）：{e}"))?;
    Ok(Mailbox::new(None, addr))
}

/* ---------------- HTTP 接口 ---------------- */

pub async fn accounts() -> Json<ApiResponse<Value>> {
    let s = load_store();
    let list: Vec<Value> = s
        .accounts
        .iter()
        .map(|a| account_payload(a, &s.active))
        .collect();
    ApiResponse::ok(
        json!({ "accounts": list, "active": s.active, "display_folders": s.folder_visibility.get(&s.active) }),
    )
}

pub async fn login(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    let email = body["email"].as_str().unwrap_or("").trim().to_string();
    let pwd = body["password"].as_str().unwrap_or("").to_string();
    if email.is_empty() {
        return ApiResponse::fail("请填邮箱账号");
    }
    if pwd.is_empty() {
        return ApiResponse::fail("请填密码或授权码");
    }
    let (g_imap, g_smtp) = guess_hosts(&email);
    let imap_host = body["imap_host"]
        .as_str()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(g_imap);
    let smtp_host = body["smtp_host"]
        .as_str()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(g_smtp);
    // 老字段 ssl 只用于兼容：没显式给就按两边的开关推
    let ssl = body["ssl"].as_bool().unwrap_or_else(|| {
        body["imap_ssl"].as_bool().unwrap_or(true) && body["smtp_ssl"].as_bool().unwrap_or(true)
    });
    // 收 / 发 各管各的加密方式；没传就跟随 ssl
    let imap_ssl = body["imap_ssl"].as_bool().unwrap_or(ssl);
    let smtp_ssl = body["smtp_ssl"].as_bool().unwrap_or(ssl);
    let imap_port = body["imap_port"]
        .as_u64()
        .filter(|v| *v > 0)
        .unwrap_or(if imap_ssl { 993 } else { 143 }) as u16;
    let smtp_port = body["smtp_port"]
        .as_u64()
        .filter(|v| *v > 0)
        .unwrap_or(if smtp_ssl { 465 } else { 587 }) as u16;
    // 内网 / 自签证书：跳过证书校验（用 IP 直连时几乎必须要开）
    let insecure = body["insecure"].as_bool().unwrap_or(false);
    // 发件加密方式：auto / ssl / starttls / none
    let smtp_mode = body["smtp_mode"]
        .as_str()
        .unwrap_or("auto")
        .trim()
        .to_lowercase();
    let remember = body["remember"].as_bool().unwrap_or(true);
    // 端口和协议对不上的，直接说清楚，别让人去猜 TLS 报错
    if [25u16, 110, 465, 587].contains(&imap_port) {
        return ApiResponse::fail(format!(
            "收件端口 {} 不对：25/465/587 是发件（SMTP）用的，110 是 POP3。收件是 IMAP，一般填 993（勾 SSL）或 143（不勾）",
            imap_port
        ));
    }
    if [110u16, 143, 993].contains(&smtp_port) {
        return ApiResponse::fail(format!(
            "发件端口 {} 不对：110 是 POP3、143/993 是收件（IMAP）用的。发件一般是 465（SSL 直连）、587（STARTTLS）或 25（不加密）",
            smtp_port
        ));
    }
    let name = body["name"].as_str().unwrap_or("").trim().to_string();

    // 账号里没有 @ 就猜不出域名，只能手填服务器地址；这里是「没法继续」的说明，不是格式校验
    if imap_host.is_empty() || smtp_host.is_empty() {
        return ApiResponse::fail(
            "邮箱地址里没有 @，没法按域名猜服务器：请把收件 / 发件服务器地址填上",
        );
    }

    let probe = Account {
        id: String::new(),
        email: email.clone(),
        name: name.clone(),
        imap_host: imap_host.clone(),
        imap_port,
        smtp_host: smtp_host.clone(),
        smtp_port,
        ssl,
        imap_ssl: Some(imap_ssl),
        smtp_ssl: Some(smtp_ssl),
        insecure,
        smtp_mode: Some(smtp_mode.clone()),
        remember,
        password: pwd.clone(),
        updated: String::new(),
    };
    let pwd2 = pwd.clone();
    let check = tokio::task::spawn_blocking(move || {
        let mut s = imap_session(&probe, &pwd2)?;
        let _ = s.logout();
        Ok::<(), String>(())
    })
    .await
    .unwrap_or_else(|e| Err(format!("校验线程异常：{e}")));
    if let Err(e) = check {
        return ApiResponse::fail(e);
    }

    let mut store = load_store();
    let id = match store.accounts.iter().find(|a| a.email == email) {
        Some(a) => a.id.clone(),
        None => now_id(),
    };
    let acc = Account {
        id: id.clone(),
        email: email.clone(),
        name,
        imap_host,
        imap_port,
        smtp_host,
        smtp_port,
        ssl,
        imap_ssl: Some(imap_ssl),
        smtp_ssl: Some(smtp_ssl),
        insecure,
        smtp_mode: Some(smtp_mode.clone()),
        remember,
        password: if remember { pwd } else { String::new() },
        updated: chrono::Local::now().to_rfc3339(),
    };
    store.accounts.retain(|a| a.id != id);
    store.accounts.push(acc.clone());
    store.active = id;
    if !save_store(&store) {
        return ApiResponse::fail("登录成功，但账号没存下来（数据目录不可写？）");
    }
    ApiResponse::ok(json!({ "account": account_payload(&acc, &store.active) }))
}

pub async fn logout() -> Json<ApiResponse<Value>> {
    let mut s = load_store();
    // 只看不留：清掉记住的密码，账号本身保留，下次直接填密码即可
    if let Some(a) = s.accounts.iter_mut().find(|a| a.id == s.active) {
        a.password.clear();
        a.remember = false;
    }
    let _ = save_store(&s);
    ApiResponse::ok(json!({ "ok": true }))
}

pub async fn remove(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    let id = body["id"].as_str().unwrap_or("").to_string();
    if id.is_empty() {
        return ApiResponse::fail("缺少账号 id");
    }
    let mut s = load_store();
    s.accounts.retain(|a| a.id != id);
    if s.active == id {
        s.active = String::new();
    }
    if !save_store(&s) {
        return ApiResponse::fail("删除失败：数据目录不可写");
    }
    ApiResponse::ok(json!({ "ok": true }))
}

pub async fn activate(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    let id = body["id"].as_str().unwrap_or("").to_string();
    let mut s = load_store();
    if !s.accounts.iter().any(|a| a.id == id) {
        return ApiResponse::fail("没有这个账号");
    }
    s.active = id;
    let _ = save_store(&s);
    ApiResponse::ok(json!({ "ok": true }))
}

// Encode non-ASCII mailbox names using IMAP modified UTF-7, without altering
// ASCII server paths (including previously saved encoded names).
fn encode_folder_name(name: &str) -> String {
    let mut out = String::new();
    let mut bytes = Vec::new();
    fn flush(bytes: &mut Vec<u8>, out: &mut String) {
        if bytes.is_empty() {
            return;
        }
        const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+,";
        out.push('&');
        for c in bytes.chunks(3) {
            let v = ((c[0] as u32) << 16)
                | ((c.get(1).copied().unwrap_or(0) as u32) << 8)
                | c.get(2).copied().unwrap_or(0) as u32;
            out.push(ALPHABET[((v >> 18) & 63) as usize] as char);
            out.push(ALPHABET[((v >> 12) & 63) as usize] as char);
            if c.len() > 1 {
                out.push(ALPHABET[((v >> 6) & 63) as usize] as char);
            }
            if c.len() > 2 {
                out.push(ALPHABET[(v & 63) as usize] as char);
            }
        }
        out.push('-');
        bytes.clear();
    }
    for ch in name.chars() {
        if ch.is_ascii() {
            flush(&mut bytes, &mut out);
            out.push(ch);
        } else {
            for n in ch.encode_utf16(&mut [0u16; 2]).iter() {
                bytes.extend_from_slice(&n.to_be_bytes());
            }
        }
    }
    flush(&mut bytes, &mut out);
    out
}
fn exact_folder<T: std::io::Read + std::io::Write>(
    s: &mut imap::Session<T>,
    name: &str,
) -> Result<bool, String> {
    let pattern = format!("\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\""));
    let found = s
        .list(None::<&str>, Some(&pattern))
        .map_err(|e| format!("验证指定文件夹失败：{}", imap_error(e)))?;
    Ok(found.iter().any(|mb| mb.name() == name)) // A hierarchy-only root may contain selectable descendants.
}
fn resolve_selected_folders<T: std::io::Read + std::io::Write>(
    s: &mut imap::Session<T>,
    inputs: &[String],
) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for input in inputs {
        let name = if input == "收件箱" || input.eq_ignore_ascii_case("INBOX") {
            "INBOX".to_string()
        } else {
            encode_folder_name(input)
        };
        if exact_folder(s, &name)? {
            names.push(name);
            continue;
        }
        if !name.to_uppercase().starts_with("INBOX") {
            // LIST "" "" asks only for root delimiter metadata, never all mailboxes.
            let delimiter = s
                .list(None::<&str>, Some("\"\""))
                .map_err(|e| format!("获取目录分隔符失败：{}", imap_error(e)))?
                .iter()
                .find_map(|mb| mb.delimiter().map(str::to_string))
                .unwrap_or_else(|| "/".into());
            let prefixed = format!("INBOX{delimiter}{name}");
            if exact_folder(s, &prefixed)? {
                names.push(prefixed);
                continue;
            }
        }
        return Err(format!("未找到指定文件夹「{input}」，请填写完整目录路径"));
    }
    names.sort();
    names.dedup();
    Ok(names)
}
fn selected_folder_counts<T: std::io::Read + std::io::Write>(
    s: &mut imap::Session<T>,
    names: &[String],
) -> Vec<Value> {
    use imap::types::{StatusAttribute, UnsolicitedResponse};
    names.iter().map(|name| {
        s.unsolicited_responses.try_iter().for_each(drop);
        let ok = s.status(name, "(MESSAGES)").is_ok();
        let count = s.unsolicited_responses.try_iter().filter_map(|r| match r {
            UnsolicitedResponse::Status { mailbox, attributes } if ok && mailbox == *name => attributes.into_iter().find_map(|a| match a { StatusAttribute::Messages(n) => Some(n), _ => None }),
            _ => None,
        }).last();
        json!({"name": name, "count": count, "selectable": true, "role": if name.eq_ignore_ascii_case("INBOX") {"inbox"} else {""}})
    }).collect()
}

fn folder_pattern(name: &str) -> String {
    format!("\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\""))
}

// Enumerate only root + root<delimiter>*, never LIST "" "*".
fn selected_folder_tree<T: std::io::Read + std::io::Write>(
    s: &mut imap::Session<T>,
    roots: &[String],
) -> Result<Vec<Value>, String> {
    use imap::types::NameAttribute;
    let mut folders = std::collections::BTreeMap::<String, Value>::new();
    for root in roots {
        if root.is_empty() || root.contains(['*', '%', '\r', '\n', '\0']) {
            return Err("指定根目录格式不正确".into());
        }
        let exact = s
            .list(None::<&str>, Some(&folder_pattern(root)))
            .map_err(|e| format!("读取指定根目录失败：{}", imap_error(e)))?;
        let mb = exact
            .iter()
            .find(|mb| mb.name() == root)
            .ok_or_else(|| format!("指定文件夹已不存在：{root}"))?;
        let delimiter = mb.delimiter().map(str::to_string);
        let mut append = |mb: &imap::types::Name| {
            let name = mb.name();
            let relative = if name == root {
                ""
            } else if let Some(d) = delimiter.as_ref().filter(|d| !d.is_empty()) {
                let Some(relative) = name.strip_prefix(&format!("{root}{d}")) else {
                    return;
                };
                relative
            } else {
                return;
            };
            let custom = |flag: &str| {
                mb.attributes()
                    .iter()
                    .any(|a| matches!(a, NameAttribute::Custom(v) if v.eq_ignore_ascii_case(flag)))
            };
            let selectable = !(mb.attributes().contains(&NameAttribute::NoSelect)
                || custom("\\Noselect")
                || custom("\\NonExistent"));
            let depth = if relative.is_empty() {
                0
            } else {
                1 + delimiter
                    .as_ref()
                    .map(|d| relative.matches(d.as_str()).count())
                    .unwrap_or(0)
            };
            let parent = delimiter
                .as_ref()
                .and_then(|d| name.rsplit_once(d.as_str()).map(|(p, _)| p))
                .unwrap_or("");
            let value = json!({"name":name,"root":root,"delimiter":delimiter,"parent":parent,"depth":depth,"selectable":selectable,"role":if name.eq_ignore_ascii_case("INBOX") {"inbox"} else if custom("\\Sent") {"sent"} else {""},"count":null});
            // An overlapping explicitly chosen child is its own root, not duplicated.
            if !folders.contains_key(name) || name == root {
                folders.insert(name.to_string(), value);
            }
        };
        append(mb);
        if let Some(d) = delimiter.as_ref().filter(|d| !d.is_empty()) {
            let pattern = folder_pattern(&format!("{root}{d}*"));
            let descendants = s
                .list(None::<&str>, Some(&pattern))
                .map_err(|e| format!("读取子文件夹失败：{}", imap_error(e)))?;
            for mb in descendants.iter() {
                append(mb);
            }
        }
    }
    let selectable: Vec<String> = folders
        .values()
        .filter(|f| f["selectable"] == true)
        .filter_map(|f| f["name"].as_str().map(str::to_string))
        .collect();
    for count in selected_folder_counts(s, &selectable) {
        if let Some(folder) = count["name"]
            .as_str()
            .and_then(|name| folders.get_mut(name))
        {
            folder["count"] = count["count"].clone();
        }
    }
    Ok(folders.into_values().collect())
}

pub async fn folders() -> Json<ApiResponse<Value>> {
    let Some(acc) = active_account() else {
        return ApiResponse::fail("先登录邮箱");
    };
    if acc.password.is_empty() {
        return ApiResponse::fail("密码没保存，请重新登录");
    }
    let display_folders = load_store().folder_visibility.get(&acc.id).cloned();
    let names = display_folders.clone().unwrap_or_default();
    if names.is_empty() {
        return ApiResponse::ok(json!({"folders": [], "display_folders": display_folders}));
    }
    let pwd = acc.password.clone();
    let r = tokio::task::spawn_blocking(move || {
        let mut s = imap_session(&acc, &pwd)?;
        let counts = selected_folder_tree(&mut s, &names);
        let _ = s.logout();
        if let Ok(tree) = &counts {
            live::observe_tree(&acc, &names, tree);
        }
        counts
    })
    .await
    .unwrap_or_else(|e| Err(format!("取文件夹线程异常：{e}")));
    match r {
        Ok(v) => ApiResponse::ok(json!({ "folders": v, "display_folders": display_folders })),
        Err(e) => ApiResponse::fail(e),
    }
}

#[derive(Deserialize)]
pub struct FolderVisibilityRequest {
    account: String,
    folders: Option<Vec<String>>,
}

pub async fn save_folder_visibility(
    Json(req): Json<FolderVisibilityRequest>,
) -> Json<ApiResponse<Value>> {
    let mut store = load_store();
    if req.account.is_empty()
        || store.active != req.account
        || !store.accounts.iter().any(|a| a.id == req.account)
    {
        return ApiResponse::fail("邮箱账号已切换，请刷新后重新设置");
    }
    let mut folders = req.folders;
    if let Some(names) = &mut folders {
        if names.len() > 500
            || names
                .iter()
                .any(|s| s.is_empty() || s.len() > 4096 || s.contains(['\r', '\n', '\0', '*', '%']))
        {
            return ApiResponse::fail("文件夹名单格式不正确");
        }
        names.sort();
        names.dedup();
        if !names.is_empty() {
            let Some(acc) = store.accounts.iter().find(|a| a.id == req.account).cloned() else {
                return ApiResponse::fail("请先登录邮箱");
            };
            let inputs = names.clone();
            let check = tokio::task::spawn_blocking(move || {
                let mut s = imap_session(&acc, &acc.password)?;
                let result = resolve_selected_folders(&mut s, &inputs);
                let _ = s.logout();
                result
            })
            .await
            .unwrap_or_else(|e| Err(format!("验证文件夹线程异常：{e}")));
            *names = match check {
                Ok(v) => v,
                Err(e) => return ApiResponse::fail(e),
            };
        }
        // Re-read after network validation so concurrent login changes aren't overwritten.
        store = load_store();
        if store.active != req.account {
            return ApiResponse::fail("邮箱账号已切换，请重新设置");
        }
        store.folder_visibility.insert(req.account, names.clone());
    } else {
        store.folder_visibility.remove(&req.account);
    }
    if !save_store(&store) {
        return ApiResponse::fail("显示设置保存失败：数据目录不可写");
    }
    ApiResponse::ok(json!({ "display_folders": folders }))
}

#[derive(Deserialize)]
pub struct ListQ {
    #[serde(default)]
    folder: Option<String>,
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    /// 分页起点（按 UID 倒序，最新在前）；滚动加载更多时传已加载的条数
    #[serde(default)]
    offset: Option<usize>,
}

pub async fn list(Query(q): Query<ListQ>) -> Json<ApiResponse<Value>> {
    let Some(acc) = active_account() else {
        return ApiResponse::fail("先登录邮箱");
    };
    if acc.password.is_empty() {
        return ApiResponse::fail("密码没保存，请重新登录");
    }
    let limit = q.limit.unwrap_or(80).clamp(1, 200);
    let offset = q.offset.unwrap_or(0);
    let kw = q.q.unwrap_or_default().trim().to_string();
    let query = if kw.is_empty() {
        "ALL".to_string()
    } else {
        format!("TEXT \"{}\"", kw.replace('"', " "))
    };

    let folder = q
        .folder
        .filter(|f| !f.is_empty())
        .unwrap_or_else(|| "INBOX".to_string());
    let pwd = acc.password.clone();
    let r =
        tokio::task::spawn_blocking(move || imap_list(&acc, &pwd, &folder, &query, offset, limit))
            .await
            .unwrap_or_else(|e| Err(format!("取信线程异常：{e}")));
    match r {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

#[derive(Deserialize)]
pub struct ReadQ {
    uid: u32,
    #[serde(default)]
    folder: Option<String>,
}

pub async fn read(Query(q): Query<ReadQ>) -> Json<ApiResponse<Value>> {
    let Some(acc) = active_account() else {
        return ApiResponse::fail("先登录邮箱");
    };
    if acc.password.is_empty() {
        return ApiResponse::fail("密码没保存，请重新登录");
    }
    let folder = q
        .folder
        .filter(|f| !f.trim().is_empty())
        .unwrap_or_else(|| "INBOX".to_string());
    let pwd = acc.password.clone();
    let uid = q.uid;
    let r = tokio::task::spawn_blocking(move || imap_read(&acc, &pwd, &folder, uid))
        .await
        .unwrap_or_else(|e| Err(format!("读信线程异常：{e}")));
    match r {
        Ok(v) => ApiResponse::ok(v),
        Err(e) => ApiResponse::fail(e),
    }
}

pub async fn send(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    let Some(acc) = active_account() else {
        return ApiResponse::fail("先登录邮箱");
    };
    if let Some(account) = body.get("account").and_then(Value::as_str) {
        if account != acc.id {
            return ApiResponse::fail("邮箱账号已变化，未发送草稿");
        }
    }
    if acc.password.is_empty() {
        return ApiResponse::fail("密码没保存，请重新登录");
    }
    let subject = body["subject"].as_str().unwrap_or("").trim().to_string();
    let text = body["body"].as_str().unwrap_or("").to_string();
    if text.trim().is_empty() {
        return ApiResponse::fail("正文是空的");
    }
    let split = |v: Option<&Value>| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut push = |s: &str| {
            for t in s.split([',', ';', '，', '；', '\n']) {
                let t = t.trim();
                if !t.is_empty() {
                    out.push(t.to_string());
                }
            }
        };
        match v {
            Some(Value::String(s)) => push(s),
            Some(Value::Array(a)) => {
                for it in a {
                    if let Some(s) = it.as_str() {
                        push(s);
                    }
                }
            }
            _ => {}
        }
        out
    };
    let to = split(body.get("to"));
    let cc = split(body.get("cc"));
    if to.is_empty() {
        return ApiResponse::fail("收件人不能为空");
    }
    let html = body["html"].as_bool().unwrap_or(false);
    let subject = if subject.is_empty() {
        "（无主题）".to_string()
    } else {
        subject
    };
    let pwd = acc.password.clone();
    let r =
        tokio::task::spawn_blocking(move || smtp_send(&acc, &pwd, &to, &cc, &subject, &text, html))
            .await
            .unwrap_or_else(|e| Err(format!("发信线程异常：{e}")));
    match r {
        Ok(_) => ApiResponse::ok(json!({ "ok": true })),
        Err(e) => ApiResponse::fail(e),
    }
}

/* ---------------- 模块元数据 ---------------- */

pub struct MailModule;

impl MailModule {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl WorkModule for MailModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "mail".into(),
            title: "MD 邮箱".into(),
            description: "用邮箱账号密码登录，直接在系统里收发信：收件箱按关键字搜、点开读全文、\
                          写完就发。IMAP 收、SMTP 发的服务器地址和端口登录时自己填，收件发件各管\
                          各的加密方式。账号密码只存在本机。"
                .into(),
            icon: "mail".into(),
            version: "0.1.0".into(),
            inputs: vec![],
            has_demo: false,
            subtitle: Some("MD Mail".into()),
            category: Some("沟通协作".into()),
            icon_bg: Some("cyan".into()),
            meta_left: Some("本地保存账号，密码可选记住".into()),
            meta_right: None,
            status_dot: Some(true),
        }
    }

    async fn run(&self, _input: Value, _ctx: &ModuleContext) -> Result<Value, ModuleError> {
        Err(ModuleError::InvalidInput(
            "邮箱模块走专属界面，不走通用表单".into(),
        ))
    }
}
