//! MD 邮箱：账号密码登录（IMAP 收件）+ SMTP 发信（lettre）。
//!
//! 数据落地：`.platform_data/mail/accounts.json`，走 secure_store 加密；
//! 密码只在勾了「记住密码」时才写盘。
//!
//! 收发都现连一次 IMAP —— 不维护长连接，简单可靠，代价是每次操作多 1~2 秒。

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

#[path = "mail_collect.rs"]
mod collect;
pub use collect::collect_data;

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
}

fn load_store() -> Store {
    crate::secure_store::read_json(&accounts_path())
        .and_then(|v| serde_json::from_value::<Store>(v).ok())
        .unwrap_or_default()
}

fn save_store(s: &Store) -> bool {
    match serde_json::to_string_pretty(s) {
        Ok(t) => crate::secure_store::write_text(&accounts_path(), &t),
        Err(_) => false,
    }
}

fn active_account() -> Option<Account> {
    let s = load_store();
    s.accounts.iter().find(|a| a.id == s.active).cloned()
}

/* ---------------- 邮件分组（按发件人和邮箱后缀归类） ---------------- */

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct MailGroup {
    pub id: String,
    pub name: String,
    /// 规则：邮箱后缀（已归一化，小写、去掉开头的 @），匹配发件人地址
    #[serde(default)]
    pub rules: Vec<String>,
    #[serde(default)]
    pub senders: Vec<String>,
    #[serde(default)]
    pub match_any: bool,
    /// 属于哪个账号（account id）
    #[serde(default)]
    pub account: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct GroupStore {
    #[serde(default)]
    groups: Vec<MailGroup>,
}

fn groups_path() -> PathBuf {
    data_dir().join("groups.json")
}

fn load_groups() -> GroupStore {
    crate::secure_store::read_json(&groups_path())
        .and_then(|v| serde_json::from_value::<GroupStore>(v).ok())
        .unwrap_or_default()
}

fn save_groups(g: &GroupStore) -> bool {
    match serde_json::to_string_pretty(g) {
        Ok(t) => crate::secure_store::write_text(&groups_path(), &t),
        Err(_) => false,
    }
}

/// 邮箱后缀归一化：去空白、去开头的 @ / .、转小写
fn normalize_suffix(s: &str) -> String {
    s.trim()
        .trim_start_matches('@')
        .trim()
        .trim_start_matches('.')
        .trim()
        .to_lowercase()
}

/// 规则输入：字符串（逗号 / 分号 / 换行分隔）或字符串数组
fn parse_rules(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |raw: &str| {
        let s = normalize_suffix(raw);
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    };
    match v {
        Some(Value::String(s)) => {
            for part in s.split([',', '，', ';', '；', '\n', ' ', '\t', '、']) {
                push(part);
            }
        }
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
}

/// 归一化人名 / 邮箱本地名：转小写并去掉点号、空格、引号等非字母数字字符，
/// 这样 `BenjaminBJ.Teng` 与 `BenjaminBJ Teng` 能互相匹配。
fn norm_name(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

/// 解析发件人串，返回 `(邮箱, 域名, 邮箱本地名, 显示名)`。
/// 兼容 `名字 <a@b.com>`、`a@b.com (名字)`、`a@b.com "名字"` 以及裸邮箱。
fn split_from(from: &str) -> (String, String, String, String) {
    let s = from.trim();
    let mut addr = String::new();
    let mut display = String::new();

    if let (Some(i), Some(j)) = (s.rfind('<'), s.rfind('>')) {
        if i < j {
            addr = s[i + 1..j].trim().to_lowercase();
            display = s[..i].trim().trim_matches('"').trim().to_string();
        }
    }

    if addr.is_empty() {
        if let Some(at) = s.find('@') {
            let after = &s[at + 1..];
            let host_end = after
                .find(|c: char| c == ' ' || c == '(' || c == '"')
                .unwrap_or(after.len());
            let before = &s[..at];
            let local_start = before
                .rfind(|c: char| c == ' ' || c == '(' || c == '"')
                .map(|p| p + 1)
                .unwrap_or(0);
            let local = before[local_start..].trim();
            addr = format!("{}@{}", local, &after[..host_end]).to_lowercase();
            display = after[host_end..]
                .trim()
                .trim_matches(|c: char| c == '(' || c == ')' || c == '"' || c == ' ')
                .to_string();
        } else {
            display = s.trim_matches('"').trim().to_string();
        }
    }

    let (domain, local) = addr
        .rsplit_once('@')
        .map(|(l, h)| (h.to_string(), l.to_string()))
        .unwrap_or_default();
    (addr, domain, local, display)
}

/// 从 `名字 <a@b.com>` / `a@b.com` 里取出邮件地址（小写）
fn addr_of(from: &str) -> String {
    split_from(from).0
}

/// 不按空格拆分发件人，保留诸如 Jane Doe 的显示名。
fn parse_senders(value: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |raw: &str| {
        for part in raw.split([',', '，', ';', '；', '\n', '、']) {
            let name = part.trim().trim_matches('"').trim();
            if !name.is_empty() && !out.iter().any(|s: &String| s.to_lowercase() == name.to_lowercase()) {
                out.push(name.to_owned());
            }
        }
    };
    match value {
        Value::String(s) => push(s),
        Value::Array(items) => items.iter().filter_map(Value::as_str).for_each(push),
        _ => {}
    }
    out
}

impl MailGroup {
    fn payload(&self) -> Value {
        json!({"id": self.id, "name": self.name, "rules": self.rules,
               "senders": self.senders, "match_any": self.match_any})
    }

    fn matches_from(&self, from: &str) -> bool {
        let (addr, domain, local, display) = split_from(from);
        let sender_hit = self.senders.iter().any(|raw| {
            let key = addr_of(raw);
            if key.contains('@') { return key == addr; }
            let kw = norm_name(raw);
            if kw.is_empty() { return false; }
            let d = norm_name(&display);
            let l = norm_name(&local);
            d.contains(&kw) || l.contains(&kw)
        });
        let suffix_hit = !domain.is_empty()
            && self.rules.iter().any(|r| normalize_suffix(r) == domain);
        match (self.senders.is_empty(), self.rules.is_empty()) {
            (true, true) => false,
            (true, false) => suffix_hit,
            (false, true) => sender_hit,
            (false, false) if self.match_any => sender_hit || suffix_hit,
            (false, false) => sender_hit && suffix_hit,
        }
    }
}

#[cfg(test)]
mod group_rule_tests {
    use super::*;

    #[test]
    fn sender_list_keeps_names_and_deduplicates() {
        assert_eq!(
            parse_senders(&json!(" 张三，Jane Doe\nALICE@example.com;alice@example.com、李四 ")),
            vec!["张三", "Jane Doe", "ALICE@example.com", "李四"]
        );
    }

    #[test]
    fn matches_senders_or_domains_according_to_mode() {
        let mut group = MailGroup {
            senders: parse_senders(&json!(["Jane Doe", "alice@example.com"])),
            rules: parse_rules(Some(&json!("@EXAMPLE.com，@example.org"))),
            ..MailGroup::default()
        };
        assert!(group.matches_from("\"Jane Doe\" <jane@example.org>"));
        assert!(group.matches_from("Team <ALICE@example.com>"));
        assert!(!group.matches_from("Jane Doe <jane@other.org>"));
        assert!(!group.matches_from("HR <hr@example.com>"));
        assert!(!group.matches_from("Jane Doe <jane@fakeexample.com>"));
        group.match_any = true;
        assert!(group.matches_from("Jane Doe <jane@other.org>"));
        assert!(group.matches_from("HR <hr@example.com>"));
        // 名称为模糊包含：Jane Doe II 也能命中关键字 Jane Doe
        assert!(group.matches_from("Jane Doe II <jane@other.org>"));
        group.rules.clear();
        assert!(group.matches_from("Alice <alice@example.com>"));
        assert!(!group.matches_from("Alice <alice@example.com.evil.test>"));
    }

    #[test]
    fn legacy_domain_only_group_remains_compatible() {
        let group: MailGroup = serde_json::from_value(json!({
            "id": "legacy", "name": "旧分组", "rules": ["example.com"]
        })).unwrap();
        assert!(group.senders.is_empty());
        assert!(!group.match_any);
        assert!(group.matches_from("Member <member@EXAMPLE.COM>"));
        assert!(!group.matches_from("Member <member@notexample.com>"));
    }

    #[test]
    fn matches_localpart_and_parenthesized_display() {
        // 规则填邮箱本地名（带点号），显示名带空格；归一化去点 / 去空格后应命中
        let group = MailGroup {
            senders: parse_senders(&json!(["BenjaminBJ.Teng"])),
            rules: vec![],
            ..MailGroup::default()
        };
        assert!(group.matches_from("\"BenjaminBJ Teng\" <benjaminbj.teng@coherent.com>"));
        // Outlook 变体：邮箱在前、括号显示名在后
        assert!(group.matches_from("benjaminbj.teng@coherent.com (BenjaminBJ Teng)"));
        assert!(!group.matches_from("Other <other@coherent.com>"));

        // 后缀规则在括号变体下也能正确剥离域名
        let domain_only = MailGroup {
            rules: parse_rules(Some(&json!("@coherent.com"))),
            ..MailGroup::default()
        };
        assert!(domain_only.matches_from("benjaminbj.teng@coherent.com (BenjaminBJ Teng)"));
        assert!(!domain_only.matches_from("benjaminbj.teng@notcoherent.com (BenjaminBJ Teng)"));
    }

    #[test]
    fn date_range_closed_bounds() {
        let from = chrono::NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
        let to = chrono::NaiveDate::from_ymd_opt(2026, 12, 15).unwrap();
        assert!(in_date_range("Mon, 14 Dec 2026 10:00:00 +0800", &Some(from), &Some(to)));
        assert!(in_date_range("Tue, 15 Dec 2026 23:59:00 +0800", &Some(from), &Some(to)));
        assert!(!in_date_range("Wed, 16 Dec 2026 00:10:00 +0800", &Some(from), &Some(to)));
        assert!(!in_date_range("Sun, 13 Dec 2026 23:00:00 +0800", &Some(from), &Some(to)));
        // 解析不出日期时放行，不误删
        assert!(in_date_range("", &Some(from), &Some(to)));
        // 未设边界时全部放行
        assert!(in_date_range("Mon, 14 Dec 2026 10:00:00 +0800", &None, &None));
    }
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
}

impl std::io::Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Stream::Tls(s) => s.read(buf),
            Stream::Plain(s) => s.read(buf),
        }
    }
}

impl std::io::Write for Stream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Stream::Tls(s) => s.write(buf),
            Stream::Plain(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Stream::Tls(s) => s.flush(),
            Stream::Plain(s) => s.flush(),
        }
    }
}

type ImapSess = imap::Session<Stream>;

fn imap_session(acc: &Account, pwd: &str) -> Result<ImapSess, String> {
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
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(30)));

    let mut client = if imap_tls(acc) {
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
        imap::Client::new(Stream::Tls(Box::new(stream)))
    } else {
        imap::Client::new(Stream::Plain(tcp))
    };
    client
        .read_greeting()
        .map_err(|e| format!("IMAP 服务器没应答：{e}"))?;
    client
        .login(&acc.email, pwd)
        .map_err(|(e, _)| format!("账号或密码不对：{e}"))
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
fn fetch_envelopes(s: &mut ImapSess, set: &str) -> Result<Vec<Value>, String> {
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
/// `group` 为 Some 时，只保留符合分组条件的邮件。
/// `exclude` 中的分组用于收件箱视图：命中其中任意一个分组的邮件不再出现在收件箱。
/// 返回 `{ items, total, offset, has_more }`；分组未扫完时 total 为 null。
fn imap_list(
    acc: &Account,
    pwd: &str,
    folder: &str,
    query: &str,
    offset: usize,
    limit: usize,
    group: Option<&MailGroup>,
    exclude: &[MailGroup],
    date_from: Option<chrono::NaiveDate>,
    date_to: Option<chrono::NaiveDate>,
) -> Result<Value, String> {
    let mut s = imap_session(acc, pwd)?;
    s.select(folder)
        .map_err(|e| format!("打开文件夹 {folder} 失败：{e}"))?;
    let mut uids: Vec<u32> = s
        .uid_search(query)
        .map_err(|e| format!("搜索失败：{e}"))?
        .into_iter()
        .collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    let total_all = uids.len();
    let limit = limit.max(1);

    if uids.is_empty() {
        let _ = s.logout();
        return Ok(json!({
            "items": [],
            "total": 0,
            "offset": 0,
            "has_more": false,
        }));
    }

    // 普通文件夹：按 offset/limit 分批，total 始终给文件夹邮件总量
    let Some(group) = group else {
        if folder == "INBOX" && !exclude.is_empty() {
            // 收件箱：命中任意分组规则的邮件归入对应分组，其余按批保留
            const CHUNK: usize = 100;
            let mut items: Vec<Value> = Vec::new();
            let mut kept = 0usize;
            let mut has_more = false;
            let mut idx = 0usize;
            'outer: while idx < uids.len() {
                let end = (idx + CHUNK).min(uids.len());
                let set = uids[idx..end]
                    .iter()
                    .map(|u| u.to_string())
                    .collect::<Vec<_>>()
                    .join(",");
                let mut chunk_items = fetch_envelopes(&mut s, &set)?;
                chunk_items.sort_by(|a, b| b["uid"].as_u64().cmp(&a["uid"].as_u64()));
                for it in chunk_items {
                    let from = it["from"].as_str().unwrap_or("");
                    if exclude.iter().any(|g| g.matches_from(from)) {
                        continue;
                    }
                    if !in_date_range(it["date"].as_str().unwrap_or(""), &date_from, &date_to) {
                        continue;
                    }
                    if kept >= offset {
                        if items.len() < limit {
                            items.push(it);
                        } else {
                            has_more = true;
                            break 'outer;
                        }
                    }
                    kept += 1;
                }
                idx = end;
            }
            let _ = s.logout();
            return Ok(json!({
                "items": items,
                "total": total_all,
                "offset": offset,
                "has_more": has_more,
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
            items.retain(|it| in_date_range(it["date"].as_str().unwrap_or(""), &date_from, &date_to));
            items.sort_by(|a, b| b["uid"].as_u64().cmp(&a["uid"].as_u64()));
        }
        let _ = s.logout();
        return Ok(json!({
            "items": items,
            "total": total_all,
            "offset": start,
            "has_more": end < total_all,
        }));
    };

    // 分组：分块取信封，按批保留匹配邮件
    const CHUNK: usize = 100;
    let mut items: Vec<Value> = Vec::new();
    let mut matched = 0usize;
    let mut has_more = false;
    let mut scanned_all = true;
    let mut idx = 0usize;
    'outer: while idx < uids.len() {
        let end = (idx + CHUNK).min(uids.len());
        let set = uids[idx..end]
            .iter()
            .map(|u| u.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let mut chunk_items = fetch_envelopes(&mut s, &set)?;
        chunk_items.sort_by(|a, b| b["uid"].as_u64().cmp(&a["uid"].as_u64()));
        for it in chunk_items {
            let from = it["from"].as_str().unwrap_or("");
            if !group.matches_from(from) {
                continue;
            }
            if !in_date_range(it["date"].as_str().unwrap_or(""), &date_from, &date_to) {
                continue;
            }
            if matched >= offset {
                if items.len() < limit {
                    items.push(it);
                } else {
                    has_more = true;
                    scanned_all = false;
                    break 'outer;
                }
            }
            matched += 1;
        }
        idx = end;
    }
    let _ = s.logout();
    Ok(json!({
        "items": items,
        "total": if scanned_all { json!(matched) } else { Value::Null },
        "offset": offset,
        "has_more": has_more,
    }))
}

/// 把 YYYY-MM-DD 起止日期转成 IMAP SINCE / BEFORE 条件（含结束当天）。
fn date_criteria(from: &Option<String>, to: &Option<String>) -> Vec<String> {
    let mut out = Vec::new();
    let fmt = |d: chrono::NaiveDate| d.format("%e-%b-%Y").to_string().trim().to_string();
    if let Some(f) = from.as_ref().filter(|s| !s.trim().is_empty()) {
        if let Ok(d) = chrono::NaiveDate::parse_from_str(f.trim(), "%Y-%m-%d") {
            out.push(format!("SINCE {}", fmt(d)));
        }
    }
    if let Some(t) = to.as_ref().filter(|s| !s.trim().is_empty()) {
        if let Ok(d) = chrono::NaiveDate::parse_from_str(t.trim(), "%Y-%m-%d") {
            let next = d + chrono::Duration::days(1);
            out.push(format!("BEFORE {}", fmt(next)));
        }
    }
    out
}

/// 把信封原始日期解析成本地日期（解析失败返回 None）。
fn mail_local_date(raw: &str) -> Option<chrono::NaiveDate> {
    let s = raw.trim();
    if let Ok(d) = chrono::DateTime::parse_from_rfc2822(s) {
        return Some(d.with_timezone(&chrono::Local).date().naive_local());
    }
    if let Ok(nd) = chrono::NaiveDateTime::parse_from_str(s, "%d-%b-%Y %H:%M:%S %z") {
        return Some(nd.date());
    }
    chrono::NaiveDate::parse_from_str(s, "%d-%b-%Y").ok()
}

/// 信封日期是否落在 [from, to] 闭区间；解析不出日期时放行，避免误删。
fn in_date_range(raw: &str, from: &Option<chrono::NaiveDate>, to: &Option<chrono::NaiveDate>) -> bool {
    match mail_local_date(raw) {
        Some(d) => {
            if let Some(f) = from {
                if &d < f { return false; }
            }
            if let Some(t) = to {
                if &d > t { return false; }
            }
            true
        }
        None => true,
    }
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
        return format!("{} {}", parts[1], parts[3].chars().take(5).collect::<String>());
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
        .map_err(|e| format!("打开文件夹 {folder} 失败：{e}"))?;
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
        .map(|list| list.iter().map(|a| mp_addr(&a)).collect::<Vec<_>>().join("，"))
        .unwrap_or_default();
    let date = msg
        .date()
        .map(|d| {
            chrono::DateTime::from_timestamp(d.to_timestamp(), 0)
                .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_default()
        })
        .unwrap_or_default();
    let attachments: Vec<Value> = msg
        .attachments()
        .map(|a| {
            json!({
                "name": a.attachment_name().unwrap_or("附件"),
                "size": a.decoded_len(),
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
        let is_ip = acc.smtp_host.chars().all(|c| c.is_ascii_digit() || c == '.');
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
    mailer
        .send(&mail)
        .map_err(|e| format!("发送失败：{e}"))?;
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
    ApiResponse::ok(json!({ "accounts": list, "active": s.active }))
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
        return ApiResponse::fail("邮箱地址里没有 @，没法按域名猜服务器：请把收件 / 发件服务器地址填上");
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

pub async fn groups() -> Json<ApiResponse<Value>> {
    let Some(acc) = active_account() else {
        return ApiResponse::fail("先登录邮箱");
    };
    let g = load_groups();
    let list: Vec<Value> = g
        .groups
        .iter()
        .filter(|x| x.account.is_empty() || x.account == acc.id)
        .map(MailGroup::payload)
        .collect();
    ApiResponse::ok(json!({ "groups": list }))
}

pub async fn group_save(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    let Some(acc) = active_account() else {
        return ApiResponse::fail("先登录邮箱");
    };
    let id = body["id"].as_str().unwrap_or("").trim().to_string();
    let name = body["name"].as_str().unwrap_or("").trim().to_string();
    if name.is_empty() {
        return ApiResponse::fail("请填分组名称");
    }
    let rules = parse_rules(body.get("rules"));
    let mut g = load_groups();
    let existing = g.groups.iter().find(|x| x.id == id && (x.account.is_empty() || x.account == acc.id));
    if !id.is_empty() && existing.is_none() {
        return ApiResponse::fail("找不到当前账号的分组");
    }
    let senders = body.get("senders").map(parse_senders)
        .unwrap_or_else(|| existing.map(|x| x.senders.clone()).unwrap_or_default());
    let match_any = body["match_any"].as_bool()
        .unwrap_or_else(|| existing.is_some_and(|x| x.match_any));
    if rules.is_empty() && senders.is_empty() {
        return ApiResponse::fail("请至少填写一项：发件人或邮箱后缀");
    }
    // 同一个账号下不允许重名
    if g.groups
        .iter()
        .any(|x| x.id != id && x.account == acc.id && x.name.eq_ignore_ascii_case(&name))
    {
        return ApiResponse::fail(format!("已经有叫「{name}」的分组了"));
    }
    let gid = if id.is_empty() { now_id() } else { id };
    let grp = MailGroup {
        id: gid.clone(),
        name,
        rules,
        senders,
        match_any,
        account: acc.id.clone(),
    };
    match g.groups.iter_mut().find(|x| x.id == gid) {
        Some(old) => *old = grp.clone(),
        None => g.groups.push(grp.clone()),
    }
    if !save_groups(&g) {
        return ApiResponse::fail("保存失败：数据目录不可写");
    }
    ApiResponse::ok(json!({ "group": grp.payload() }))
}

pub async fn group_remove(Json(body): Json<Value>) -> Json<ApiResponse<Value>> {
    let id = body["id"].as_str().unwrap_or("").trim().to_string();
    if id.is_empty() {
        return ApiResponse::fail("缺少分组 id");
    }
    let mut g = load_groups();
    let before = g.groups.len();
    g.groups.retain(|x| x.id != id);
    if g.groups.len() == before {
        return ApiResponse::fail("没有这个分组");
    }
    if !save_groups(&g) {
        return ApiResponse::fail("删除失败：数据目录不可写");
    }
    ApiResponse::ok(json!({ "ok": true }))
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
    /// 选中邮件分组时传分组 id，按分组规则筛收件箱
    #[serde(default)]
    group: Option<String>,
    /// 时间范围：起止日期（YYYY-MM-DD，含当天）
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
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
    let date_from = q.from.as_ref().and_then(|s| chrono::NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok());
    let date_to = q.to.as_ref().and_then(|s| chrono::NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok());
    let kw = q.q.unwrap_or_default().trim().to_string();
    let mut criteria: Vec<String> = Vec::new();
    if !kw.is_empty() {
        criteria.push(format!("TEXT \"{}\"", kw.replace('"', " ")));
    }
    criteria.extend(date_criteria(&q.from, &q.to));
    let query = if criteria.is_empty() { "ALL".to_string() } else { criteria.join(" ") };

    // 分组：按发件人和邮箱后缀规则过滤收件箱，一次返回全部匹配邮件
    let group_id = q.group.unwrap_or_default().trim().to_string();
    // 当前账号下的全部分组：收件箱视图用它排除已归类的邮件
    let all_groups: Vec<MailGroup> = load_groups()
        .groups
        .into_iter()
        .filter(|x| x.account.is_empty() || x.account == acc.id)
        .collect();
    if !group_id.is_empty() {
        let Some(grp) = all_groups
            .into_iter()
            .find(|x| x.id == group_id)
        else {
            return ApiResponse::fail("分组不存在，可能已被删除");
        };
        let pwd = acc.password.clone();
        let r = tokio::task::spawn_blocking(move || {
            let mut v = imap_list(&acc, &pwd, "INBOX", &query, offset, limit, Some(&grp), &[], date_from, date_to)?;
            v["group"] = json!(grp.name);
            Ok::<Value, String>(v)
        })
        .await
        .unwrap_or_else(|e| Err(format!("取信线程异常：{e}")));
        return match r {
            Ok(v) => ApiResponse::ok(v),
            Err(e) => ApiResponse::fail(e),
        };
    }

    let folder = q
        .folder
        .map(|f| f.trim().to_string())
        .filter(|f| !f.is_empty())
        .unwrap_or_else(|| "INBOX".to_string());
    let pwd = acc.password.clone();
    let r = tokio::task::spawn_blocking(move || {
        imap_list(&acc, &pwd, &folder, &query, offset, limit, None, &all_groups, date_from, date_to)
    })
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
    let r = tokio::task::spawn_blocking(move || {
        smtp_send(&acc, &pwd, &to, &cc, &subject, &text, html)
    })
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

    async fn run(
        &self,
        _input: Value,
        _ctx: &ModuleContext,
    ) -> Result<Value, ModuleError> {
        Err(ModuleError::InvalidInput(
            "邮箱模块走专属界面，不走通用表单".into(),
        ))
    }
}
