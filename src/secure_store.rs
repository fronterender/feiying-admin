//! 本地数据文件的加密读写。
//!
//! 所有结构化数据（祝福配置、模板、历史、缓存、token）都按下面这套写盘：
//! `{"v":"enc1","nonce":"…","ct":"…"}`，密钥复用 `data/.credkey`（AES-256-GCM，0600）。
//! 读的时候兼容历史明文文件：解析出没有 `v=enc1` 就按明文用，下次保存时自动转成密文。

use serde_json::Value;
use std::path::Path;

/// 读原文：密文就解密，旧明文直接返回。
pub fn read_text(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let v: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Some(raw),
    };
    if v.get("v").and_then(|x| x.as_str()) == Some("enc1") {
        let key = crate::credentials::key()?;
        let nonce = v.get("nonce").and_then(|x| x.as_str()).unwrap_or("");
        let ct = v.get("ct").and_then(|x| x.as_str()).unwrap_or("");
        return crate::credentials::decrypt(&key, nonce, ct);
    }
    Some(raw)
}

pub fn read_json(path: &Path) -> Option<Value> {
    read_text(path).and_then(|t| serde_json::from_str(&t).ok())
}

/// 写密文 + 0600；加密失败就退回明文写，保证数据不丢。
pub fn write_text(path: &Path, text: &str) -> bool {
    let body = match crate::credentials::key() {
        Some(k) => match crate::credentials::encrypt(&k, text) {
            Some((nonce, ct)) => {
                serde_json::json!({ "v": "enc1", "nonce": nonce, "ct": ct }).to_string()
            }
            None => text.to_string(),
        },
        None => text.to_string(),
    };
    if std::fs::write(path, body).is_err() {
        return false;
    }
    let pb = path.to_path_buf();
    crate::credentials::restrict(&pb);
    true
}

/// 把一行文本封成密文包（用于追加型日志），失败返回 None。
pub fn seal_line(text: &str) -> Option<String> {
    let k = crate::credentials::key()?;
    let (nonce, ct) = crate::credentials::encrypt(&k, text)?;
    Some(serde_json::json!({ "v": "enc1", "nonce": nonce, "ct": ct }).to_string())
}

/// 解开一行：密文包解出原文，旧明文原样返回。
pub fn open_line(line: &str) -> Option<String> {
    let v: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(_) => return Some(line.to_string()),
    };
    if v.get("v").and_then(|x| x.as_str()) == Some("enc1") {
        let key = crate::credentials::key()?;
        let nonce = v.get("nonce").and_then(|x| x.as_str()).unwrap_or("");
        let ct = v.get("ct").and_then(|x| x.as_str()).unwrap_or("");
        return crate::credentials::decrypt(&key, nonce, ct);
    }
    Some(line.to_string())
}

/// 启动时把历史明文文件就地转成密文（已经加密的直接跳过）。
pub fn migrate_file(path: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return false;
    };
    if serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|v| v.get("v").and_then(|x| x.as_str()).map(|s| s == "enc1"))
        .unwrap_or(false)
    {
        return true; // 已经是密文
    }
    write_text(path, &raw)
}

pub fn write_json(path: &Path, v: &Value) -> bool {
    match serde_json::to_string(v) {
        Ok(t) => write_text(path, &t),
        Err(_) => false,
    }
}
