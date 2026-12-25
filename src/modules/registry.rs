//! 模块注册表：启动时静态注册，新模块在此追加一行即可。
//!
//! 每个模块由同名 cargo feature 控制（见 Cargo.toml）。打包时用
//! `--no-default-features --features light` 这类参数，只有被选中的模块会
//! 出现在模块广场里，其余模块的路由也不挂载。
#[cfg(feature = "ai_usage")]
use super::ai_usage::AiUsageModule;
#[cfg(feature = "audit_app")]
use super::audit_app::AuditAppModule;
#[cfg(feature = "blessing")]
use super::blessing::BlessingModule;
#[cfg(feature = "file_view")]
use super::file_view::FileViewModule;
#[cfg(feature = "light")]
use super::light::LightModule;
#[cfg(feature = "liman")]
use super::liman::LimanModule;
#[cfg(feature = "liman_alarm")]
use super::liman_alarm::LimanAlarmModule;
#[cfg(feature = "lmbus")]
use super::lmbus::LmbusModule;
#[cfg(feature = "logs")]
use super::logs::LogModule;
#[cfg(feature = "mail")]
use super::mail::MailModule;
#[cfg(feature = "pdf")]
use super::pdf::PdfModule;
#[cfg(feature = "stubs")]
use super::stub::{meta as stub_meta, StubModule};
use super::WorkModule;

pub struct Registry {
    modules: Vec<Box<dyn WorkModule>>,
}

impl Registry {
    pub fn new() -> Self {
        #[allow(unused_mut)]
        let mut modules: Vec<Box<dyn WorkModule>> = Vec::new();

        // 真实接入：应用审计
        #[cfg(feature = "audit_app")]
        modules.push(Box::new(AuditAppModule::new()));

        // 真实接入：文件查看（默认已开通）
        #[cfg(feature = "file_view")]
        modules.push(Box::new(FileViewModule::new()));

        // 真实接入：祝福卡片（默认已开通）
        #[cfg(feature = "blessing")]
        modules.push(Box::new(BlessingModule::new()));

        // 真实接入：AI 用量查询（默认已开通）
        #[cfg(feature = "ai_usage")]
        modules.push(Box::new(AiUsageModule::new()));

        // 真实接入：飞书灯控（默认已开通）
        #[cfg(feature = "light")]
        modules.push(Box::new(LightModule::new()));

        // 真实接入：理文告警灯（独立 feature，可单独打包）
        #[cfg(feature = "liman_alarm")]
        modules.push(Box::new(LimanAlarmModule::new()));

        // 真实接入：理文提单（LM 账号自动登录 + MCP 服务）
        #[cfg(feature = "liman")]
        modules.push(Box::new(LimanModule::new()));

        // 理文 LMBUS：WebSocket 客户端推送 + 七张业务表实时更新
        #[cfg(feature = "lmbus")]
        modules.push(Box::new(LmbusModule::new()));

        // 真实接入：PDF 批注（仿 WPS 的划词高亮 + 引线卡片）
        #[cfg(feature = "pdf")]
        modules.push(Box::new(PdfModule::new()));

        // 真实接入：MD 邮箱（IMAP 收件 + SMTP 发信）
        #[cfg(feature = "mail")]
        modules.push(Box::new(MailModule::new()));

        #[cfg(feature = "qcc")]
        modules.push(Box::new(super::qcc::QccModule));

        // 占位：可开通模块
        #[cfg(feature = "stubs")]
        {
            modules.push(Box::new(StubModule::new(stub_meta(
                "report",
                "数据报表",
                "Data Report",
                "多维度统计与可视化报表，支持导出经营数据。",
                "chart",
                "purple",
                Some("数据分析"),
                None,
                None,
                None,
            ))));
            modules.push(Box::new(StubModule::new(stub_meta(
                "permission",
                "权限管理",
                "Permission",
                "管理成员角色与访问权限，保障账号与数据安全。",
                "lock",
                "cyan",
                Some("账户安全"),
                None,
                None,
                None,
            ))));
            modules.push(Box::new(StubModule::new(stub_meta(
                "notify",
                "消息通知",
                "Notification",
                "配置告警通知渠道，异常情况第一时间触达。",
                "bell",
                "pink",
                Some("运维告警"),
                None,
                None,
                None,
            ))));
            modules.push(Box::new(StubModule::new(stub_meta(
                "debugger",
                "接口调试",
                "API Debugger",
                "在线测试平台开放接口，查看请求与响应详情。",
                "code",
                "green",
                Some("开发工具"),
                None,
                None,
                None,
            ))));
        }

        // 真实接入：日志检索（长连接事件留痕）
        #[cfg(feature = "logs")]
        modules.push(Box::new(LogModule::new()));

        Self { modules }
    }

    pub fn list(&self) -> &[Box<dyn WorkModule>] {
        &self.modules
    }

    pub fn get(&self, key: &str) -> Option<&dyn WorkModule> {
        self.modules
            .iter()
            .find(|m| m.meta().key == key)
            .map(|m| m.as_ref())
    }
}
