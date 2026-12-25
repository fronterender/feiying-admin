//! 全局共享状态。
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, RwLock};

use crate::config::AppConfig;
use crate::modules::registry::Registry;

#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<Registry>,
    pub config: Arc<RwLock<AppConfig>>,
    pub http: Arc<reqwest::Client>,
    pub last_ping: Arc<AtomicI64>,
}

impl AppState {
    pub fn new(config: AppConfig) -> Self {
        // 超时兜底：上游接口一旦挂住，请求不能无限等待（此前“查询中”卡死的直接原因之一）。
        let http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(8))
            .timeout(std::time::Duration::from_secs(25))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            registry: Arc::new(Registry::new()),
            config: Arc::new(RwLock::new(config)),
            http: Arc::new(http),
            last_ping: Arc::new(AtomicI64::new(0)),
        }
    }

    pub fn touch_ping(&self) {
        self.last_ping
            .store(chrono::Utc::now().timestamp(), Ordering::SeqCst);
    }

    /// 距上次心跳超过阈值（秒）则认为前端已关闭。
    pub fn is_timeout(&self, threshold_secs: i64) -> bool {
        let last = self.last_ping.load(Ordering::SeqCst);
        if last == 0 {
            return false; // 尚未有心跳，不退出
        }
        chrono::Utc::now().timestamp() - last > threshold_secs
    }
}
