//! AI 用量查询：管理端 AI 用量统计（T-1，`ai_usage_detail/query`）与用量日志（准实时，`ai_usage_log/query`）。
//!
//! 应用身份（tenant_access_token）+ 应用权限 `admin:ai_usage_detail:read` / `admin:ai_usage_log:read`。
//! 上游限 1 QPS，翻页参数走 query string，其余（含 `subjects`）走 JSON body。

use async_trait::async_trait;
use chrono::{Local, NaiveDate, TimeZone};
use serde_json::{json, Value};

use super::{ModuleContext, ModuleError, ModuleMeta, WorkModule};

const BASE: &str = "https://open.feishu.cn";

pub struct AiUsageModule;

impl AiUsageModule {
    pub fn new() -> Self {
        Self
    }

    /// 起止时间：数字按 Unix 秒；`YYYY-MM-DD` 按本地时区取当天 00:00:00 / 23:59:59。
    fn ts(v: Option<&Value>, end_of_day: bool) -> Result<i64, ModuleError> {
        let Some(v) = v else {
            return Err(ModuleError::InvalidInput("缺少查询日期".to_string()));
        };
        if let Some(n) = v.as_i64() {
            return Ok(n);
        }
        if let Some(f) = v.as_f64() {
            return Ok(f as i64);
        }
        let s = v.as_str().unwrap_or("").trim();
        if s.is_empty() {
            return Err(ModuleError::InvalidInput("缺少查询日期".to_string()));
        }
        if let Ok(n) = s.parse::<i64>() {
            return Ok(n);
        }
        let d = NaiveDate::parse_from_str(s, "%Y-%m-%d")
            .map_err(|_| ModuleError::InvalidInput(format!("日期格式应为 YYYY-MM-DD，收到 {s}")))?;
        let (h, m, sec) = if end_of_day {
            (23u32, 59u32, 59u32)
        } else {
            (0u32, 0u32, 0u32)
        };
        let nd = d
            .and_hms_opt(h, m, sec)
            .ok_or_else(|| ModuleError::InvalidInput("日期不合法".to_string()))?;
        Local
            .from_local_datetime(&nd)
            .single()
            .map(|t| t.timestamp())
            .ok_or_else(|| ModuleError::InvalidInput("日期无法换算成时间戳".to_string()))
    }

    /// 主体维度允许的 entity_type：1 人 / 2 部门 / 3 应用。
    /// 日志接口的 `subject_type` 只有 1（人）与 3（应用），部门维度仅统计接口支持。
    fn check_entity_type(
        mode: &str,
        subject_type: i64,
        entity_type: i64,
    ) -> Result<(), ModuleError> {
        let allowed: &[i64] = match subject_type {
            1 => &[1, 2, 4],
            2 => &[1],
            3 => &[5, 6, 7, 8, 10, 13],
            _ => {
                return Err(ModuleError::InvalidInput(
                    "subject_type 只能是 1（成员）/ 2（部门）/ 3（应用）".to_string(),
                ))
            }
        };
        if mode == "log" && subject_type == 2 {
            return Err(ModuleError::InvalidInput(
                "用量日志接口不支持部门维度，请按成员或应用查询".to_string(),
            ));
        }
        if allowed.contains(&entity_type) {
            Ok(())
        } else {
            Err(ModuleError::InvalidInput(format!(
                "subject_type={subject_type} 时 entity_type 只能是 {allowed:?}，收到 {entity_type}"
            )))
        }
    }

    /// entity_type 与 user_id_type 的对应关系（人维度）。
    fn user_id_type_of(entity_type: i64) -> Option<&'static str> {
        match entity_type {
            1 => Some("user_id"),
            2 => Some("open_id"),
            4 => Some("union_id"),
            _ => None,
        }
    }
}

#[async_trait]
impl WorkModule for AiUsageModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "ai_usage".to_string(),
            title: "AI 用量查询".to_string(),
            description: "按成员、部门、应用维度查询 AI 同事的用量统计与用量日志，数据来自管理端 AI 用量 OpenAPI。"
                .to_string(),
            icon: "chart".to_string(),
            version: "1.0.0".to_string(),
            inputs: Vec::new(),
            has_demo: false,
            subtitle: Some("AI Usage".to_string()),
            category: Some("数据分析".to_string()),
            icon_bg: Some("purple".to_string()),
            meta_left: Some("用量统计 T-1".to_string()),
            meta_right: Some("限流 1 QPS".to_string()),
            status_dot: None,
        }
    }

    async fn run(&self, input: Value, ctx: &ModuleContext) -> Result<Value, ModuleError> {
        let app_id = input
            .get("app_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if app_id.is_empty() {
            return Err(ModuleError::InvalidInput("请先选择一条凭证".to_string()));
        }
        // 先看有没有直接录的 TAT/UAT（这类凭证不刷新，过期只能手动更新）
        let cred_id = input
            .get("cred_id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let direct = crate::credentials::direct_token(cred_id, &app_id)
            .map_err(ModuleError::InvalidInput)?;
        let secret = crate::credentials::secret_for(&app_id).or_else(|| {
            input
                .get("app_secret")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
        if direct.is_none() && secret.is_none() {
            return Err(ModuleError::InvalidInput(format!(
                "凭证 {app_id} 既没有可直接用的 token，也没有保存密钥，请到「凭证管理」补全"
            )));
        }

        let mode = match input
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("detail")
        {
            "log" => "log",
            _ => "detail",
        };

        let subject_type = input
            .get("subject_type")
            .and_then(Value::as_i64)
            .unwrap_or(1);
        let entity_type = input
            .get("entity_type")
            .and_then(Value::as_i64)
            .ok_or_else(|| {
                ModuleError::InvalidInput("请选择主体类型（entity_type）".to_string())
            })?;
        Self::check_entity_type(mode, subject_type, entity_type)?;

        let mut entity_ids: Vec<String> = Vec::new();
        match input.get("entity_ids") {
            Some(Value::Array(a)) => {
                for x in a {
                    let s = x
                        .as_str()
                        .map(|v| v.to_string())
                        .or_else(|| x.as_i64().map(|v| v.to_string()))
                        .unwrap_or_default();
                    let s = s.trim().to_string();
                    if !s.is_empty() {
                        entity_ids.push(s);
                    }
                }
            }
            Some(Value::String(s)) => {
                for part in s.split([',', ' ', '\n', '\t']) {
                    let p = part.trim();
                    if !p.is_empty() {
                        entity_ids.push(p.to_string());
                    }
                }
            }
            _ => {}
        }
        if entity_ids.is_empty() {
            return Err(ModuleError::InvalidInput(
                "请填写主体 ID（entity_ids），例如成员 open_id".to_string(),
            ));
        }
        if entity_ids.len() > 100 {
            return Err(ModuleError::InvalidInput(format!(
                "subjects 一次最多 100 个主体，当前 {} 个",
                entity_ids.len()
            )));
        }
        if subject_type == 2 && entity_ids.len() > 1 {
            return Err(ModuleError::InvalidInput(
                "部门维度一次只能查一个部门（entity_ids 仅 1 个）".to_string(),
            ));
        }

        let date_start = Self::ts(input.get("date_start"), false)?;
        let date_end = Self::ts(input.get("date_end"), true)?;
        if date_end < date_start {
            return Err(ModuleError::InvalidInput(
                "结束日期早于开始日期".to_string(),
            ));
        }

        let page_size = input
            .get("page_size")
            .and_then(Value::as_i64)
            .unwrap_or(50)
            .clamp(1, 100);
        let page_token = input
            .get("page_token")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let mut body = json!({
            "date_start": date_start,
            "date_end": date_end,
            "subject_type": subject_type,
            "subjects": [{ "entity_type": entity_type, "entity_ids": entity_ids }],
        });

        // 可选筛选：功能（1~8）、额度类型（1 企业付费 / 2 试用免费）
        let mut filters = serde_json::Map::new();
        if let Some(v) = input.get("feature_key") {
            let keys: Vec<i64> = match v {
                Value::Array(a) => a.iter().filter_map(Value::as_i64).collect(),
                _ => v.as_i64().into_iter().collect(),
            };
            if !keys.is_empty() {
                filters.insert("feature_key".to_string(), json!(keys));
            }
        }
        if let Some(u) = input.get("usage_type").and_then(Value::as_i64) {
            if u == 1 || u == 2 {
                filters.insert("usage_type".to_string(), json!(u));
            }
        }
        if !filters.is_empty() {
            body["filters"] = Value::Object(filters);
        }

        // 日志接口必填 locale；统计接口无此字段
        if mode == "log" {
            body["locale"] = json!(input
                .get("locale")
                .and_then(Value::as_str)
                .unwrap_or("zh-CN"));
        }

        let token = if let Some((tok, _exp)) = direct {
            tok
        } else {
            let secret = secret.unwrap_or_default();
            crate::token_cache::tenant_token(&ctx.http, &app_id, &secret, BASE)
                .await
                .map_err(ModuleError::UpstreamAuth)?
                .token
        };

        let path = if mode == "log" {
            "/open-apis/admin/v1/ai_usage_log/query"
        } else {
            "/open-apis/admin/v1/ai_usage_detail/query"
        };
        let url = format!("{BASE}{path}");

        // 分页与 ID 类型：entity_ids 按 entity_type 解释，部门根节点（0）需要 department_id 类型
        let mut params: Vec<(String, String)> =
            vec![("page_size".to_string(), page_size.to_string())];
        if !page_token.is_empty() {
            params.push(("page_token".to_string(), page_token.clone()));
        }
        if let Some(t) = Self::user_id_type_of(entity_type) {
            params.push(("user_id_type".to_string(), t.to_string()));
        }
        if subject_type == 2 {
            let root = entity_ids.iter().any(|id| id == "0");
            params.push((
                "department_id_type".to_string(),
                if root {
                    "department_id"
                } else {
                    "open_department_id"
                }
                .to_string(),
            ));
        }
        let rb = ctx
            .http
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .query(&params);

        let started = std::time::Instant::now();
        let Some((status, text)) =
            crate::api_log::send("AI 用量", rb.json(&body), Some(body.clone())).await
        else {
            return Err(ModuleError::Network("请求没有发出去".to_string()));
        };

        let v: Value = serde_json::from_str(&text).map_err(|e| {
            ModuleError::Upstream(format!("响应不是合法 JSON（HTTP {status}）：{e}"))
        })?;
        let code = v.get("code").and_then(Value::as_i64).unwrap_or(0);
        if code != 0 {
            let msg = v
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            // 上游 msg 常带整段引导链接，页面只展示精炼提示；完整响应已落 api-errors 日志
            let scope = msg
                .find('[')
                .and_then(|a| msg[a..].find(']').map(|b| msg[a + 1..a + b].to_string()))
                .unwrap_or_default();
            return Err(ModuleError::Upstream(match code {
                99991672 | 99991679 | 99991664 => format!(
                    "应用缺少权限 {}，请在开放平台给该应用申请后发布版本（code {code}）",
                    if scope.is_empty() {
                        "admin:ai_usage_detail:read / admin:ai_usage_log:read"
                    } else {
                        scope.as_str()
                    }
                ),
                99991663 | 99991668 => {
                    format!("应用身份校验失败，请检查凭证的 AppID 与密钥（code {code}）")
                }
                _ => {
                    let brief: String = msg.chars().take(80).collect();
                    format!("{brief}（code {code}，HTTP {status}）")
                }
            }));
        }

        let data = v.get("data").cloned().unwrap_or(Value::Null);
        Ok(json!({
            "mode": mode,
            "data": data,
            "elapsed_ms": started.elapsed().as_millis() as u64,
            "request": body,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_string_uses_local_midnight() {
        let start = AiUsageModule::ts(Some(&json!("2025-12-01")), false).unwrap();
        let end = AiUsageModule::ts(Some(&json!("2025-12-01")), true).unwrap();
        assert_eq!(end - start, 86_399);
        // 2025-12-01 00:00:00 CST = 1764518400
        assert_eq!(start, 1_764_518_400);
    }

    #[test]
    fn numeric_timestamp_passes_through() {
        assert_eq!(
            AiUsageModule::ts(Some(&json!(1796054400i64)), false).unwrap(),
            1_796_054_400
        );
        assert_eq!(
            AiUsageModule::ts(Some(&json!("1796054400")), false).unwrap(),
            1_796_054_400
        );
    }

    #[test]
    fn entity_type_must_match_subject_type() {
        assert!(AiUsageModule::check_entity_type("detail", 1, 2).is_ok());
        assert!(AiUsageModule::check_entity_type("detail", 1, 5).is_err());
        assert!(AiUsageModule::check_entity_type("detail", 2, 1).is_ok());
        assert!(AiUsageModule::check_entity_type("detail", 2, 2).is_err());
        assert!(AiUsageModule::check_entity_type("detail", 3, 6).is_ok());
        assert!(AiUsageModule::check_entity_type("detail", 3, 1).is_err());
        assert!(AiUsageModule::check_entity_type("detail", 9, 1).is_err());
        // 日志接口没有部门维度
        assert!(AiUsageModule::check_entity_type("log", 2, 1).is_err());
        assert!(AiUsageModule::check_entity_type("log", 1, 2).is_ok());
    }
}
