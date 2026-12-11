//! 飞书开放平台全局频控。
//!
//! 所有上游 HTTP 请求（云盘、知识库、通讯录、审计、授权…）共用同一个发送槽，
//! 相邻两次请求至少间隔 70ms（约 14 次/秒），整体严格控制在飞书的 15 次/秒以内。
//! 并发线程再多也只是排队，不会同时压到接口上。

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 全局发送槽的下一个可用时刻（进程内唯一，所有模块共用）。
static GLOBAL_SLOT: OnceLock<Mutex<Instant>> = OnceLock::new();

/// 相邻两次请求的最小间隔：70ms ≈ 14.3 次/秒（15 次/秒以内留余量）。
pub const GLOBAL_INTERVAL: Duration = Duration::from_millis(70);

/// 预约一个发送时刻：返回本次允许发送的时间点，并把指针往后推进一个间隔。
pub fn reserve_slot(cell: &'static OnceLock<Mutex<Instant>>, interval: Duration) -> Instant {
    let m = cell.get_or_init(|| Mutex::new(Instant::now()));
    let mut guard = m.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    let at = if *guard > now { *guard } else { now };
    *guard = at + interval;
    at
}

/// 等到预约的发送时刻。
pub async fn wait_slot(at: Instant) {
    let now = Instant::now();
    if at > now {
        tokio::time::sleep(at - now).await;
    }
}

/// 全局槽本身：调用方需要叠加更严的接口频控时，用它和自己那个槽取较晚时刻。
pub fn global_slot() -> &'static OnceLock<Mutex<Instant>> {
    &GLOBAL_SLOT
}

/// 占一个全局槽并等到可发送（普通请求直接用这个）。
pub async fn acquire() {
    wait_slot(reserve_slot(global_slot(), GLOBAL_INTERVAL)).await;
}

/// 命中频控（429 / 99991400）后把全局槽整体后移，避免重试请求叠加超速。
pub fn push_back(delay: Duration) {
    let m = GLOBAL_SLOT.get_or_init(|| Mutex::new(Instant::now()));
    let mut guard = m.lock().unwrap_or_else(|e| e.into_inner());
    let at = Instant::now() + delay;
    if *guard < at {
        *guard = at;
    }
}

#[cfg(test)]
mod tests {
    /// 连续预约 20 个槽应耗时约 19×70ms≈1.33s，证明全局速率被压在 15 次/秒以内。
    #[tokio::test]
    async fn global_slot_rate_is_limited() {
        let t0 = std::time::Instant::now();
        for _ in 0..20 {
            super::acquire().await;
        }
        let ms = t0.elapsed().as_millis();
        assert!(
            (1100..=2200).contains(&ms),
            "20 次预约耗时 {ms}ms，与 70ms 间隔不符"
        );
    }
}
