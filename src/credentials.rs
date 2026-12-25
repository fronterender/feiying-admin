//! 凭证安全存储：AppID / AppSecret 加密后落在程序同级 `data/` 目录，运行时只在内存里解密使用。
//!
//! - 加密：AES-256-GCM，每条凭证独立随机 nonce；
//! - 密钥：`data/.credkey`（32 字节随机，权限 0600），首次启动自动生成；
//! - 落盘：`data/credentials.json`，里面只有 id / createdAt / nonce / 密文，**没有任何明文**；
//! - 内存：启动后首次访问时整表解密进内存，`secret_for(app_id)` 给长连接、换 token 等场景直接用。

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::{extract::Path as AxumPath, Json};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiResponse;

#[derive(Clone, Default)]
pub struct Item {
    pub id: String,
    pub name: String,
    pub app_id: String,
    pub secret: String,
    pub created_at: i64,
    /// "app"（默认，用 App Secret 换 token）| "tat" | "uat"（直接录 token）
    pub kind: String,
    pub token: String,
    /// token 凭证的过期时间（毫秒时间戳，0 = 未设置）
    pub expire_at: i64,
}

// ---------------- 加解密底座 ----------------

fn data_dir() -> PathBuf {
    crate::ws_relay::event_dir()
}

fn key_path() -> PathBuf {
    data_dir().join(".credkey")
}

fn store_path() -> PathBuf {
    data_dir().join("credentials.json")
}

/// 系统随机数。
///
/// 早先只读 `/dev/urandom`：Windows 上没有这个文件，`random_bytes` 一律返回 None，
/// 于是所有凭证的 id 都变成空串（`cred-` + 空），`find(id === ...)` 永远命中第一条——
/// 表现就是「点第二条凭证的连接，启动的是第一条」；`.credkey` 也生成不了，凭证还存不下。
pub(crate) fn random_bytes(n: usize) -> Option<Vec<u8>> {
    let mut buf = vec![0u8; n];
    let mut ok = false;

    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            ok = f.read_exact(&mut buf).is_ok();
        }
    }
    #[cfg(windows)]
    {
        ok = win_random(&mut buf);
    }

    if !ok {
        // 最后兜底：时间 + 进程号 + 计数器混合。不追求密码学强度，
        // 但绝不会像以前那样整段返回 0 / 空。
        fallback_random(&mut buf);
    }
    Some(buf)
}

/// Windows：直接调系统 BCryptGenRandom（不引新依赖，链接系统 bcrypt.dll）。
#[cfg(windows)]
fn win_random(buf: &mut [u8]) -> bool {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(h: *mut core::ffi::c_void, buf: *mut u8, len: u32, flags: u32) -> i32;
    }
    // BCRYPT_USE_SYSTEM_PREFERRED_RNG
    const FLAG: u32 = 0x0000_0002;
    if buf.is_empty() {
        return true;
    }
    unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            FLAG,
        ) == 0
    }
}

fn fallback_random(buf: &mut [u8]) {
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u64(now);
    h.write_u64(seq);
    h.write_u64(std::process::id() as u64);
    let base = h.finish();
    for (i, b) in buf.iter_mut().enumerate() {
        let mixed = base.rotate_left((i % 63) as u32)
            ^ (now >> ((i % 8) * 8))
            ^ seq
                .wrapping_mul(0x9E37_79B9_7F4A_7C15)
                .wrapping_add(i as u64);
        *b = (mixed ^ (mixed >> 32)) as u8;
    }
}

fn hex_enc(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn hex_dec(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if s.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let bytes = s.as_bytes();
    for i in (0..s.len()).step_by(2) {
        let hi = (bytes[i] as char).to_digit(16)?;
        let lo = (bytes[i + 1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
    }
    Some(out)
}

pub(crate) fn restrict(path: &PathBuf) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

/// 取（首次则生成）本机加密密钥。
pub(crate) fn key() -> Option<[u8; 32]> {
    // 读盘时如果从旧目录里捞到了能用的密钥，后续读写一律用它
    if let Some(k) = PICKED.get() {
        return Some(*k);
    }
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    if let Some(k) = KEY.get() {
        return Some(*k);
    }
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = key_path();

    let k: [u8; 32] = if let Ok(text) = std::fs::read_to_string(&path) {
        let bytes = hex_dec(&text)?;
        if bytes.len() != 32 {
            return None;
        }
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&bytes);
        arr
    } else {
        let bytes = random_bytes(32)?;
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&bytes);
        if std::fs::write(&path, hex_enc(&arr)).is_err() {
            return None;
        }
        restrict(&path);
        arr
    };
    let _ = KEY.set(k);
    Some(k)
}

pub(crate) fn encrypt(k: &[u8; 32], plain: &str) -> Option<(String, String)> {
    let cipher = Aes256Gcm::new_from_slice(k).ok()?;
    let nonce_bytes = random_bytes(12)?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher.encrypt(nonce, plain.as_bytes()).ok()?;
    Some((hex_enc(&nonce_bytes), hex_enc(&ct)))
}

pub(crate) fn decrypt(k: &[u8; 32], nonce_hex: &str, ct_hex: &str) -> Option<String> {
    let cipher = Aes256Gcm::new_from_slice(k).ok()?;
    let nb = hex_dec(nonce_hex)?;
    let ct = hex_dec(ct_hex)?;
    let pt = cipher.decrypt(Nonce::from_slice(&nb), ct.as_ref()).ok()?;
    String::from_utf8(pt).ok()
}

// ---------------- 内存表 + 落盘 ----------------

/// 最近一次读盘的结果：凭证页为什么是空的，看这里。
static DIAG: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
/// 实际解出数据的那把密钥（可能是从旧目录里捞回来的）。`key()` 优先用它。
static PICKED: std::sync::OnceLock<[u8; 32]> = std::sync::OnceLock::new();

/// 读盘诊断（给 `/api/credentials` 带回前端）。
pub fn diag() -> Value {
    DIAG.get().cloned().unwrap_or_else(|| json!({}))
}

fn read_key_file(p: &std::path::Path) -> Option<[u8; 32]> {
    let text = std::fs::read_to_string(p).ok()?;
    let bytes = hex_dec(&text)?;
    if bytes.len() != 32 {
        return None;
    }
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Some(arr)
}

fn add_key_file(p: PathBuf, files: &mut Vec<PathBuf>) {
    if p.is_file() && !files.contains(&p) {
        files.push(p);
    }
}

fn scan_key_dir(d: &std::path::Path, files: &mut Vec<PathBuf>) {
    if let Ok(rd) = std::fs::read_dir(d) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_lowercase();
            if name.contains("credkey") {
                let p = e.path();
                if p.is_file() && !files.contains(&p) {
                    files.push(p);
                }
            }
        }
    }
}

/// 是否由用户/环境显式指定了数据目录（指定了就别再去 exe 同级翻旧账）。
fn data_root_explicit() -> bool {
    std::env::var("PLATFORM_DATA")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

/// 所有可能放密钥的位置：当前数据目录、同目录的备份、exe 同级的旧目录、数据根下的旧 data/。
fn candidate_keys(dir: &std::path::Path) -> Vec<(PathBuf, [u8; 32])> {
    let mut files: Vec<PathBuf> = Vec::new();
    add_key_file(dir.join(".credkey"), &mut files);
    scan_key_dir(dir, &mut files);
    if let (false, Ok(exe)) = (data_root_explicit(), std::env::current_exe()) {
        if let Some(base) = exe.parent() {
            for d in [
                "data",
                ".data",
                "platform_data",
                ".platform_data",
                "backup",
                "data.bak",
                ".data.bak",
            ] {
                let p = base.join(d);
                add_key_file(p.join(".credkey"), &mut files);
                scan_key_dir(&p, &mut files);
            }
        }
    }
    let root = crate::ws_relay::data_root();
    for d in ["data", ".data"] {
        let p = root.join(d);
        add_key_file(p.join(".credkey"), &mut files);
        scan_key_dir(&p, &mut files);
    }
    files
        .into_iter()
        .filter_map(|p| read_key_file(&p).map(|k| (p, k)))
        .collect()
}

/// 所有可能放凭证文件的位置（当前数据目录优先）。
fn candidate_stores(dir: &std::path::Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = vec![dir.join("credentials.json")];
    if let (false, Ok(exe)) = (data_root_explicit(), std::env::current_exe()) {
        if let Some(base) = exe.parent() {
            for d in ["data", "platform_data", "backup"] {
                out.push(base.join(d).join("credentials.json"));
            }
        }
    }
    let root = crate::ws_relay::data_root();
    for d in ["data", ".data"] {
        out.push(root.join(d).join("credentials.json"));
    }
    let mut seen: Vec<PathBuf> = Vec::new();
    out.into_iter()
        .filter(|p| {
            p.is_file() && {
                if seen.contains(p) {
                    false
                } else {
                    seen.push(p.clone());
                    true
                }
            }
        })
        .collect()
}

fn load_from_disk() -> Vec<Item> {
    let dir = data_dir();
    let cur_store = store_path();
    let cur_key_path = key_path();
    // 先走一遍 key()：首次运行会把 .credkey 生成出来
    let cur_key = key();

    let stores = candidate_stores(&dir);
    let mut keys: Vec<(PathBuf, [u8; 32])> = Vec::new();
    if let Some(k) = cur_key {
        keys.push((cur_key_path.clone(), k));
    }
    for (p, k) in candidate_keys(&dir) {
        if !keys.iter().any(|(_, kk)| kk == &k) {
            keys.push((p, k));
        }
    }

    // 先把所有候选文件读进来（格式化失败也记下来，诊断里要显示）
    let mut parsed: Vec<(PathBuf, Value, usize)> = Vec::new();
    let mut parse_errors: Vec<String> = Vec::new();
    for sp in &stores {
        match std::fs::read_to_string(sp) {
            Ok(t) => match serde_json::from_str::<Value>(&t) {
                Ok(v) => {
                    let n = v["items"].as_array().map(|a| a.len()).unwrap_or(0);
                    parsed.push((sp.clone(), v, n));
                }
                Err(e) => parse_errors.push(format!("{}: {e}", sp.display())),
            },
            Err(e) => parse_errors.push(format!("{}: {e}", sp.display())),
        }
    }
    let max_total = parsed.iter().map(|(_, _, n)| *n).max().unwrap_or(0);

    // 在「文件 × 密钥」里挑解出条数最多的那组
    let mut best_len = 0usize;
    let mut best_items: Vec<Item> = Vec::new();
    let mut best_store = PathBuf::new();
    let mut best_key: Option<(PathBuf, [u8; 32])> = None;
    for (sp, v, _total) in &parsed {
        let Some(arr) = v["items"].as_array() else {
            continue;
        };
        for (kp, k) in &keys {
            let mut out = Vec::new();
            for it in arr {
                let id = it["id"].as_str().unwrap_or("").to_string();
                if id.is_empty() {
                    continue;
                }
                let created_at = it["createdAt"].as_i64().unwrap_or(0);
                let (nonce, ct) = (
                    it["nonce"].as_str().unwrap_or(""),
                    it["ct"].as_str().unwrap_or(""),
                );
                let Some(plain) = decrypt(k, nonce, ct) else {
                    continue;
                };
                let Ok(body) = serde_json::from_str::<Value>(&plain) else {
                    continue;
                };
                out.push(Item {
                    id,
                    name: body["name"].as_str().unwrap_or("").to_string(),
                    app_id: body["appId"].as_str().unwrap_or("").to_string(),
                    secret: body["appSecret"].as_str().unwrap_or("").to_string(),
                    created_at,
                    kind: body["kind"].as_str().unwrap_or("app").to_string(),
                    token: body["token"].as_str().unwrap_or("").to_string(),
                    expire_at: body["expireAt"].as_i64().unwrap_or(0),
                });
            }
            if out.len() > best_len {
                best_len = out.len();
                best_items = out;
                best_store = sp.clone();
                best_key = Some((kp.clone(), *k));
            }
        }
    }

    // 找到了能解的组合：记住这把钥匙，必要时把它写回当前目录，并把旧目录的凭证补过来
    if best_len > 0 {
        if let Some((kp, k)) = &best_key {
            let _ = PICKED.set(*k);
            if kp != &cur_key_path {
                if cur_key_path.exists() {
                    let bak = PathBuf::from(format!(
                        "{}.bak-{}",
                        cur_key_path.display(),
                        chrono::Local::now().format("%Y%m%d%H%M%S")
                    ));
                    let _ = std::fs::copy(&cur_key_path, &bak);
                }
                if let Some(parent) = cur_key_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if std::fs::write(&cur_key_path, hex_enc(&k[..])).is_ok() {
                    restrict(&cur_key_path);
                }
            }
            if best_store != cur_store {
                if cur_store.exists() {
                    let bak = PathBuf::from(format!(
                        "{}.bak-{}",
                        cur_store.display(),
                        chrono::Local::now().format("%Y%m%d%H%M%S")
                    ));
                    let _ = std::fs::copy(&cur_store, &bak);
                }
                let _ = std::fs::copy(&best_store, &cur_store);
            }
        }
    }

    let mut out = best_items;

    // 老版本在 Windows 上取不到系统随机数，凭证 id 全是 "cred-"（hex 为空）。
    // 前端按 id 找凭证时会永远命中第一条——「点第二条的连接，启动的是第一条」就是这么来的。
    // 这里把空 id / 重复 id 换掉，并立刻写回磁盘。
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut fixed = false;
    for it in out.iter_mut() {
        let cur = it.id.clone();
        let usable = cur != "cred-" && !cur.trim().is_empty() && !seen.contains(&cur);
        if usable {
            seen.insert(cur);
        } else {
            let fresh = format!("cred-{}", hex_enc(&random_bytes(6).unwrap_or_default()));
            it.id = fresh.clone();
            seen.insert(fresh);
            fixed = true;
        }
    }
    if fixed {
        save_to_disk(&out);
    }

    // 人话结论：凭证页空着的时候，直接告诉用户是哪种情况
    let root = crate::ws_relay::data_root();
    let hint = if stores.is_empty() {
        format!(
            "没找到凭证文件。当前数据目录是 {}，旧项目的数据如果还在别处，把整个文件夹放到 exe 旁边即可。",
            root.display()
        )
    } else if best_len == 0 {
        if max_total == 0 {
            "找到了凭证文件，但里面是 0 条——旧版本在 Windows 上生成不了密钥，凭证多半根本没存下来，只能重新添加。".to_string()
        } else {
            format!(
                "凭证文件里有 {} 条，但试了 {} 把密钥都解不开：通常是只复制了 credentials.json、没带 .credkey（密钥文件），或者两份来自不同机器。",
                max_total,
                keys.len()
            )
        }
    } else if best_store != cur_store {
        format!(
            "已从旧目录恢复 {} 条凭证：{}",
            best_len,
            best_store.display()
        )
    } else {
        format!("已读取 {} 条凭证", best_len)
    };

    let _ = DIAG.set(json!({
        "dataRoot": root.display().to_string(),
        "store": cur_store.display().to_string(),
        "storeExists": cur_store.is_file(),
        "stores": parsed.iter().map(|(p, _, n)| json!({
            "path": p.display().to_string(),
            "items": n,
        })).collect::<Vec<_>>(),
        "keys": keys.iter().map(|(p, _)| p.display().to_string()).collect::<Vec<_>>(),
        "items": best_len,
        "maxItems": max_total,
        "usedStore": best_store.display().to_string(),
        "usedKey": best_key.as_ref().map(|(p, _)| p.display().to_string()).unwrap_or_default(),
        "recovered": !best_store.as_os_str().is_empty() && best_store != cur_store,
        "parseErrors": parse_errors,
        "hint": hint,
    }));

    out
}

fn save_to_disk(items: &[Item]) {
    let k = match key() {
        Some(k) => k,
        None => return,
    };
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let mut arr = Vec::new();
    for it in items {
        let plain = json!({
            "name": it.name,
            "appId": it.app_id,
            "appSecret": it.secret,
            "kind": it.kind,
            "token": it.token,
            "expireAt": it.expire_at,
        })
        .to_string();
        if let Some((nonce, ct)) = encrypt(&k, &plain) {
            arr.push(json!({
                "id": it.id,
                "createdAt": it.created_at,
                "nonce": nonce,
                "ct": ct,
            }));
        }
    }
    let doc = json!({ "version": 1, "items": arr });
    let path = store_path();
    if std::fs::write(&path, doc.to_string()).is_ok() {
        restrict(&path);
    }
}

fn table() -> &'static Mutex<Vec<Item>> {
    static TABLE: OnceLock<Mutex<Vec<Item>>> = OnceLock::new();
    TABLE.get_or_init(|| Mutex::new(load_from_disk()))
}

/// 按 AppID 取密钥（明文只在内存里流转）。多个同名 AppID 时取第一条。
pub fn secret_for(app_id: &str) -> Option<String> {
    let app_id = app_id.trim();
    if app_id.is_empty() {
        return None;
    }
    let t = table().lock().ok()?;
    t.iter()
        .find(|it| it.app_id == app_id && !it.secret.is_empty())
        .map(|it| it.secret.clone())
}

/// 按凭证 id 精确取密钥：同一个 AppID 下有多条凭证时，各用各的密钥，不串台。
/// 顺带校验这条凭证确实属于该 AppID，防止前端传错 id 拿到别的应用的密钥。
pub fn secret_for_cred(cred_id: &str, app_id: &str) -> Option<String> {
    let id = cred_id.trim();
    let a = app_id.trim();
    if id.is_empty() || a.is_empty() {
        return None;
    }
    let t = table().lock().ok()?;
    t.iter()
        .find(|it| it.id == id && it.app_id == a && !it.secret.is_empty())
        .map(|it| it.secret.clone())
}

/// 启动时用：已保存凭证的 (id, 名称, AppID)，配合 secret_for 恢复长连接。
pub fn saved_brief() -> Vec<(String, String, String)> {
    table()
        .lock()
        .map(|t| {
            t.iter()
                .filter(|x| !x.app_id.is_empty() && !x.secret.is_empty())
                .map(|x| (x.id.clone(), x.name.clone(), x.app_id.clone()))
                .collect()
        })
        .unwrap_or_default()
}

/// 当前还存在的所有凭证 AppID（含 TAT / UAT），用来判断配置里绑定的凭证有没有被删。
pub fn all_app_ids() -> Vec<String> {
    table()
        .lock()
        .map(|t| {
            let mut seen = std::collections::HashSet::new();
            t.iter()
                .map(|x| x.app_id.trim().to_string())
                .filter(|a| !a.is_empty() && seen.insert(a.clone()))
                .collect()
        })
        .unwrap_or_default()
}

/// 直接录 token 的凭证（TAT / UAT）：这类凭证不刷新，到期只能由人手动更新。
/// `cred_id` 为空时按 AppID 兜底找第一条。命中返回 (token, expire_at)；过期直接给可读错误。
pub fn direct_token(cred_id: &str, app_id: &str) -> Result<Option<(String, i64)>, String> {
    let t = match table().lock() {
        Ok(x) => x,
        Err(_) => return Err("内部状态异常".to_string()),
    };
    let cid = cred_id.trim();
    let aid = app_id.trim();
    let pick = |x: &Item| (x.kind == "tat" || x.kind == "uat") && !x.token.is_empty();
    let found = if !cid.is_empty() {
        t.iter().find(|x| x.id == cid && pick(x))
    } else if !aid.is_empty() {
        t.iter().find(|x| x.app_id == aid && pick(x))
    } else {
        None
    };
    let Some(it) = found else {
        return Ok(None);
    };
    if it.expire_at > 0 && chrono::Utc::now().timestamp_millis() > it.expire_at {
        return Err(format!(
            "「{}」这条 {} 凭证已过期：它不是自动刷新的，请到凭证管理更新 token",
            it.name,
            if it.kind == "uat" { "UAT" } else { "TAT" }
        ));
    }
    Ok(Some((it.token.clone(), it.expire_at)))
}

fn item_json(it: &Item) -> Value {
    json!({
        "id": it.id,
        "name": it.name,
        "appId": it.app_id,
        "createdAt": it.created_at,
        "hasSecret": !it.secret.is_empty(),
        "kind": if it.kind.is_empty() { "app" } else { it.kind.as_str() },
        "tokenType": if it.kind == "tat" || it.kind == "uat" { it.kind.as_str() } else { "" },
        "hasToken": !it.token.is_empty(),
        "expireAt": it.expire_at,
        "expired": it.expire_at > 0 && chrono::Utc::now().timestamp_millis() > it.expire_at,
    })
}

// ---------------- 接口 ----------------

pub async fn list() -> Json<ApiResponse<Value>> {
    let t = table().lock().map(|x| x.clone()).unwrap_or_default();
    ApiResponse::ok(json!({
        "items": t.iter().map(item_json).collect::<Vec<_>>(),
        "dir": data_dir().display().to_string(),
        // 读盘诊断：为什么没有凭证，前端直接照着说人话
        "diag": diag(),
    }))
}

#[derive(Deserialize)]
pub struct CreateReq {
    #[serde(default)]
    pub name: String,
    #[serde(default, rename = "appId")]
    pub app_id: String,
    #[serde(default, rename = "appSecret")]
    pub app_secret: String,
    /// "tat" / "uat" 表示直接录 token，不填则是应用凭证
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub token: String,
    #[serde(default, rename = "expireAt")]
    pub expire_at: i64,
}

pub async fn create(Json(req): Json<CreateReq>) -> Json<ApiResponse<Value>> {
    let app_id = req.app_id.trim().to_string();
    if app_id.is_empty() {
        return ApiResponse::fail("缺少 App ID");
    }
    let kind = req.kind.trim().to_lowercase();
    // 直接录 token 的凭证：不碰密钥、不覆盖同 AppID 的应用凭证，也不影响 token 缓存
    if kind == "tat" || kind == "uat" {
        let token = req.token.trim().to_string();
        if token.is_empty() {
            return ApiResponse::fail("缺少 Access Token");
        }
        let item = Item {
            id: format!("cred-{}", hex_enc(&random_bytes(6).unwrap_or_default())),
            name: if req.name.trim().is_empty() {
                format!("{} · {}", kind.to_uppercase(), app_id)
            } else {
                req.name.trim().to_string()
            },
            app_id,
            secret: String::new(),
            created_at: chrono::Utc::now().timestamp_millis(),
            kind,
            token,
            expire_at: req.expire_at,
        };
        if let Ok(mut t) = table().lock() {
            // 同一条 token 重复导入就不再存一份
            if let Some(old) = t
                .iter()
                .find(|x| x.kind == item.kind && x.app_id == item.app_id && x.token == item.token)
                .cloned()
            {
                let mut v = item_json(&old);
                v["duplicate"] = json!(true);
                return ApiResponse::ok(v);
            }
            t.insert(0, item.clone());
            save_to_disk(&t);
        }
        return ApiResponse::ok(item_json(&item));
    }
    let secret = req.app_secret.trim().to_string();
    if secret.is_empty() {
        return ApiResponse::fail("缺少 App Secret");
    }
    let custom_name = req.name.trim().to_string();
    if custom_name.is_empty() {
        return ApiResponse::fail("请填写凭证名称");
    }
    if custom_name.chars().count() > 40 {
        return ApiResponse::fail("凭证名称最多 40 个字符");
    }
    let mut item = Item {
        id: format!("cred-{}", hex_enc(&random_bytes(6).unwrap_or_default())),
        name: custom_name,
        app_id,
        secret,
        created_at: chrono::Utc::now().timestamp_millis(),
        kind: "app".to_string(),
        token: String::new(),
        expire_at: 0,
    };
    if let Ok(mut t) = table().lock() {
        // 新增应用凭证只以 App ID 标识：重复添加就是更新密钥和名称，保留原 id。
        if let Some(idx) = t
            .iter()
            .position(|x| x.kind == "app" && x.app_id == item.app_id)
        {
            item.id = t[idx].id.clone();
            item.created_at = t[idx].created_at;
            t[idx] = item.clone();
        } else {
            t.insert(0, item.clone());
        }
        save_to_disk(&t);
    }
    // 存了密钥就顺手换一次 token 缓存起来，省得第一次用的时候再等
    crate::token_cache::invalidate(&item.app_id);
    if !item.secret.is_empty() {
        let (app_id, secret) = (item.app_id.clone(), item.secret.clone());
        tokio::spawn(async move {
            let base = std::env::var("FEISHU_OPEN_BASE")
                .unwrap_or_else(|_| "https://open.feishu.cn".to_string());
            if let Ok(client) = reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(20))
                .build()
            {
                let _ = crate::token_cache::tenant_token(&client, &app_id, &secret, &base).await;
            }
            // 长连接一律手动点「连接」才建，保存凭证不自动连
        });
    }
    ApiResponse::ok(item_json(&item))
}

#[derive(Deserialize)]
pub struct SecretReq {
    #[serde(default, rename = "appSecret")]
    pub app_secret: String,
}

pub async fn set_secret(
    AxumPath(id): AxumPath<String>,
    Json(req): Json<SecretReq>,
) -> Json<ApiResponse<Value>> {
    let secret = req.app_secret.trim().to_string();
    if secret.is_empty() {
        return ApiResponse::fail("缺少 App Secret");
    }
    let mut found = None;
    if let Ok(mut t) = table().lock() {
        if let Some(it) = t.iter_mut().find(|x| x.id == id) {
            it.secret = secret;
            found = Some(it.clone());
            save_to_disk(&t);
        }
    }
    match found {
        Some(it) => {
            // 密钥变了，旧 token 不再可信
            crate::token_cache::invalidate(&it.app_id);
            ApiResponse::ok(item_json(&it))
        }
        None => ApiResponse::fail("没有这条凭证"),
    }
}

#[derive(Deserialize)]
pub struct RenameReq {
    #[serde(default)]
    pub name: String,
}

/// 只修改显示名称，不改变凭证 ID、App ID、密钥或已保存的绑定关系。
pub async fn rename(
    AxumPath(id): AxumPath<String>,
    Json(req): Json<RenameReq>,
) -> Json<ApiResponse<Value>> {
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return ApiResponse::fail("凭证名称不能为空");
    }
    if name.chars().count() > 40 {
        return ApiResponse::fail("凭证名称最多 40 个字符");
    }
    let mut found = None;
    if let Ok(mut t) = table().lock() {
        if let Some(it) = t.iter_mut().find(|x| x.id == id) {
            it.name = name.clone();
            found = Some(it.clone());
            save_to_disk(&t);
        }
    }
    match found {
        Some(it) => {
            crate::ws_relay::rename_credential(&id, &name);
            ApiResponse::ok(item_json(&it))
        }
        None => ApiResponse::fail("没有这条凭证"),
    }
}

pub async fn remove(AxumPath(id): AxumPath<String>) -> Json<ApiResponse<Value>> {
    let mut app_id = String::new();
    let mut disconnect = false;
    if let Ok(mut t) = table().lock() {
        if let Some(pos) = t.iter().position(|x| x.id == id) {
            app_id = t.remove(pos).app_id;
            save_to_disk(&t);
            // 同一 AppID 下还有带密钥的凭证时，长连接继续用，别因为删了条 token 凭证就断掉
            disconnect = !t.iter().any(|x| x.app_id == app_id && !x.secret.is_empty());
        }
    }
    if !app_id.is_empty() && disconnect {
        crate::ws_relay::disconnect_app(&app_id);
    }
    ApiResponse::ok(json!({ "id": id }))
}

/// 取单条明文密钥（仅本机前端用，比如加密复制到剪贴板；不写日志、不落盘）。
pub async fn reveal(AxumPath(id): AxumPath<String>) -> Json<ApiResponse<Value>> {
    let t = table().lock().map(|x| x.clone()).unwrap_or_default();
    match t.iter().find(|x| x.id == id) {
        Some(it) => ApiResponse::ok(json!({
            "id": it.id,
            "kind": if it.kind.is_empty() { "app" } else { it.kind.as_str() },
            "appSecret": it.secret,
            "token": it.token,
            "expireAt": it.expire_at,
        })),
        None => ApiResponse::fail("没有这条凭证"),
    }
}

#[cfg(test)]
mod rnd_tests {
    #[test]
    fn random_bytes_varies() {
        let a = super::random_bytes(16).unwrap();
        let b = super::random_bytes(16).unwrap();
        println!("a={:02x?}", a);
        println!("b={:02x?}", b);
        assert_ne!(a, b, "两次随机数相同");
    }
}
