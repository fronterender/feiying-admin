//! 本地应用配置（第一版内存态，后续可落 JSON 文件）。
use serde::{Deserialize, Serialize};

/// AI 通道配置。provider: "mock" 为本地演示，"openapi" 为 OpenAI 兼容通道。
#[derive(Serialize, Deserialize, Clone)]
pub struct AiConfig {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub api_key: String,
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            provider: "mock".to_string(),
            base_url: String::new(),
            model: String::new(),
            api_key: String::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub struct AppConfig {
    /// 已开通的模块 key 列表
    pub enabled_modules: Vec<String>,
    pub ai: AiConfig,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            // 演示默认开通：应用审计、文件查看、祝福卡片、日志检索、AI 用量查询
            enabled_modules: vec![
                "audit_app".to_string(),
                "file_view".to_string(),
                "blessing".to_string(),
                "log".to_string(),
                "ai_usage".to_string(),
                "light".to_string(),
                "liman_alarm".to_string(),
                "liman".to_string(),
                "lmbus".to_string(),
                "pdf".to_string(),
                "mail".to_string(),
                "qcc".to_string(),
            ],
            ai: AiConfig::default(),
        }
    }
}

impl AppConfig {
    pub fn is_enabled(&self, key: &str) -> bool {
        self.enabled_modules.iter().any(|m| m == key)
    }

    pub fn enable(&mut self, key: &str) {
        if !self.is_enabled(key) {
            self.enabled_modules.push(key.to_string());
        }
    }

    /// 配置落在 .platform_data/config.json，重启后开通状态不会丢
    fn path() -> std::path::PathBuf {
        let dir = crate::ws_relay::data_root().join(".platform_data");
        let _ = std::fs::create_dir_all(&dir);
        dir.join("config.json")
    }

    pub fn load() -> Self {
        let p = Self::path();
        if !p.exists() {
            // 第一次运行：把默认开通项写下来，之后一律以文件为准
            let d = Self::default();
            let _ = d.save();
            return d;
        }
        let raw = std::fs::read_to_string(&p).unwrap_or_default();
        match serde_json::from_str::<AppConfig>(&raw) {
            Ok(mut c) => {
                // Upgrade existing installations without changing other module preferences.
                #[cfg(feature = "qcc")]
                c.enable("qcc");
                #[cfg(feature = "lmbus")]
                c.enable("lmbus");
                #[cfg(feature = "liman_alarm")]
                c.enable("liman_alarm");
                c
            }
            Err(_) => Self::default(),
        }
    }

    pub fn save(&self) -> bool {
        match serde_json::to_string_pretty(self) {
            Ok(t) => std::fs::write(Self::path(), t).is_ok(),
            Err(_) => false,
        }
    }
}
