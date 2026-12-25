use crate::error::ApiResponse;
use axum::extract::Json;
use serde_json::{json, Value};
use std::time::Duration;

const APPKEY: &str = "86354";
const APPSECRET: &str = "548DB739BF06408F6E1DD4D387C38394";
const CUSTOMER_CODE: &str = "59117326906";
const PLATFORM_FLAG: &str = "B3KDDMA7BKCCVR7N4ORGOYHAPPWGGWJD";
const METHOD: &str = "open.api.openCommon.queryRoute";
const TOKEN_URL: &str = "https://open.ky-express.com/security/token";
const API_URL: &str = "https://open.ky-express.com/router/rest";

pub async fn query(Json(req): Json<Value>) -> Json<ApiResponse<Value>> {
    let waybills = parse_waybills(&req);
    if waybills.is_empty() {
        return ApiResponse::fail("请输入跨越快递单号，例如 KY4001115201407");
    }
    if waybills.len() > 50 {
        return ApiResponse::fail("单次最多查询 50 个快递单号");
    }
    match query_remote(&waybills).await {
        Ok(result) => ApiResponse::ok(json!({"waybill_numbers": waybills, "result": result})),
        Err(e) => ApiResponse::fail(e),
    }
}

fn parse_waybills(req: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |raw: &str| {
        for part in raw.split(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '，' | '；'))
        {
            let v = part.trim().to_ascii_uppercase();
            if v.is_empty() || v.len() > 40 || !v.chars().all(|c| c.is_ascii_alphanumeric()) {
                continue;
            }
            if !out.iter().any(|x| x == &v) {
                out.push(v);
            }
        }
    };
    if let Some(s) = req.get("waybill").and_then(Value::as_str) {
        push(s);
    }
    if let Some(arr) = req.get("waybills").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                push(s);
            }
        }
    }
    out
}

async fn query_remote(waybills: &[String]) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("创建网络客户端失败：{e}"))?;

    let token_payload = format!(
        "{{\"appkey\":\"{}\",\"appsecret\":\"{}\"}}",
        APPKEY, APPSECRET
    );
    let (status, raw) = post_json(
        &client,
        TOKEN_URL,
        &token_payload,
        &[
            ("Content-Type", "application/json"),
            ("X-from", "openapi_ap"),
        ],
    )
    .await?;
    let token_obj: Value = serde_json::from_str(&raw).map_err(|_| {
        format!(
            "获取跨越接口令牌返回非 JSON（HTTP {status}）：{}",
            brief(&raw)
        )
    })?;
    let token = token_obj
        .pointer("/data/token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            format!(
                "获取跨越接口令牌失败（HTTP {status}）：{}",
                error_text(&token_obj, &raw)
            )
        })?;

    let waybill_json = waybills
        .iter()
        .map(|w| serde_json::to_string(w).unwrap_or_else(|_| "\"\"".into()))
        .collect::<Vec<_>>()
        .join(",");
    let body = format!(
        "{{\"customerCode\":\"{}\",\"waybillNumbers\":[{}],\"platformFlag\":\"{}\"}}",
        CUSTOMER_CODE, waybill_json, PLATFORM_FLAG
    );
    let timestamp = chrono::Utc::now().timestamp_millis().to_string();
    let sign = md5_hex(format!("{APPSECRET}{timestamp}{body}").as_bytes()).to_ascii_uppercase();
    let headers = [
        ("Content-Type", "application/json"),
        ("appkey", APPKEY),
        ("method", METHOD),
        ("timestamp", timestamp.as_str()),
        ("format", "json"),
        ("sign", sign.as_str()),
        ("token", token),
    ];
    let (api_status, api_raw) = post_json(&client, API_URL, &body, &headers).await?;
    let api_obj: Value = serde_json::from_str(&api_raw).map_err(|_| {
        format!(
            "跨越接口返回非 JSON（HTTP {api_status}）：{}",
            brief(&api_raw)
        )
    })?;
    if api_status >= 400 {
        return Err(format!(
            "跨越接口请求失败（HTTP {api_status}）：{}",
            error_text(&api_obj, &api_raw)
        ));
    }
    let has_data = api_obj
        .get("data")
        .and_then(|d| d.get("esWaybill"))
        .is_some();
    let ok_code = api_obj
        .get("code")
        .and_then(|c| c.as_i64())
        .map(|n| n == 10000 || n == 0)
        .unwrap_or(false)
        || api_obj
            .get("code")
            .and_then(Value::as_str)
            .map(|s| s == "10000" || s == "0")
            .unwrap_or(false);
    if !ok_code && !has_data {
        return Err(format!(
            "跨越接口返回失败：{}",
            error_text(&api_obj, &api_raw)
        ));
    }
    Ok(api_obj)
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    body: &str,
    headers: &[(&str, &str)],
) -> Result<(u16, String), String> {
    let mut req = client.post(url).body(body.to_string());
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("连接跨越接口失败：{e}"))?;
    let status = resp.status().as_u16();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取跨越接口响应失败：{e}"))?;
    Ok((status, text))
}

fn error_text(obj: &Value, raw: &str) -> String {
    obj.get("msg")
        .or_else(|| obj.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| brief(raw))
}

fn brief(s: &str) -> String {
    let t = s.trim();
    if t.chars().count() <= 200 {
        t.to_string()
    } else {
        t.chars().take(200).collect::<String>() + "…"
    }
}

fn md5_hex(input: &[u8]) -> String {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        3614090360, 3905402710, 606105819, 3250441966, 4118548399, 1200080426, 2821735955,
        4249261313, 1770035416, 2336552879, 4294925233, 2304563134, 1804603682, 4254626195,
        2792965006, 1236535329, 4129170786, 3225465664, 643717713, 3921069994, 3593408605,
        38016083, 3634488961, 3889429448, 568446438, 3275163606, 4107603335, 1163531501,
        2850285829, 4243563512, 1735328473, 2368359562, 4294588738, 2272392833, 1839030562,
        4259657740, 2763975236, 1272893353, 4139469664, 3200236656, 681279174, 3936430074,
        3572445317, 76029189, 3654602809, 3873151461, 530742520, 3299628645, 4096336452,
        1126891415, 2878612391, 4237533241, 1700485571, 2399980690, 4293915773, 2240044497,
        1873313359, 4264355552, 2734768916, 1309151649, 4149444226, 3174756917, 718787259,
        3951481745,
    ];
    let mut msg = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());
    let (mut a0, mut b0, mut c0, mut d0) =
        (0x67452301u32, 0xefcdab89u32, 0x98badcfeu32, 0x10325476u32);
    for chunk in msg.chunks_exact(64) {
        let mut m = [0u32; 16];
        for (i, word) in m.iter_mut().enumerate() {
            *word = u32::from_le_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let tmp = d;
            d = c;
            c = b;
            let x = a.wrapping_add(f).wrapping_add(K[i]).wrapping_add(m[g]);
            b = b.wrapping_add(x.rotate_left(S[i]));
            a = tmp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let out = [a0, b0, c0, d0];
    let mut hex = String::with_capacity(32);
    for word in out {
        for byte in word.to_le_bytes() {
            hex.push_str(&format!("{byte:02x}"));
        }
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn md5_vectors_and_sign() {
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(md5_hex("548DB739BF06408F6E1DD4D387C383941700000000000{\"customerCode\":\"59117326906\",\"waybillNumbers\":[\"KY4001115201407\"],\"platformFlag\":\"B3KDDMA7BKCCVR7N4ORGOYHAPPWGGWJD\"}".as_bytes()), "a1e89f109bf08a6fc9c7fb94823f10c3");
    }
    #[test]
    fn parse_waybill_inputs() {
        assert_eq!(
            parse_waybills(&json!({"waybill":"ky4001115201407"})),
            vec!["KY4001115201407"]
        );
        assert_eq!(
            parse_waybills(&json!({"waybill":"KY1, KY1\nKY2"})),
            vec!["KY1", "KY2"]
        );
        assert!(parse_waybills(&json!({"waybill":"   "})).is_empty());
    }
}
