//! 占位模块：用于还原模块广场的卡片列表，暂未接入真实业务。
//!
//! 已开通的占位模块进入工作台后提示「开发中」；未开通模块仅用于展示开通流程。
use async_trait::async_trait;

use super::{ModuleMeta, ModuleContext, ModuleError, WorkModule};

/// 由元数据构造的占位模块。
pub struct StubModule {
    meta: ModuleMeta,
}

impl StubModule {
    pub fn new(meta: ModuleMeta) -> Self {
        Self { meta }
    }
}

#[async_trait]
impl WorkModule for StubModule {
    fn meta(&self) -> ModuleMeta {
        self.meta.clone()
    }

    async fn run(
        &self,
        _input: serde_json::Value,
        _ctx: &ModuleContext,
    ) -> Result<serde_json::Value, ModuleError> {
        Err(ModuleError::Upstream(format!(
            "「{}」模块正在开发中，暂不支持执行",
            self.meta.title
        )))
    }
}

/// 构造一个占位模块元数据。
#[allow(clippy::too_many_arguments)]
pub fn meta(
    key: &str,
    title: &str,
    subtitle: &str,
    description: &str,
    icon: &str,
    icon_bg: &str,
    category: Option<&str>,
    meta_left: Option<&str>,
    meta_right: Option<&str>,
    status_dot: Option<bool>,
) -> ModuleMeta {
    ModuleMeta {
        key: key.to_string(),
        title: title.to_string(),
        description: description.to_string(),
        icon: icon.to_string(),
        version: "0.1.0".to_string(),
        inputs: vec![],
        has_demo: false,
        subtitle: Some(subtitle.to_string()),
        category: category.map(|s| s.to_string()),
        icon_bg: Some(icon_bg.to_string()),
        meta_left: meta_left.map(|s| s.to_string()),
        meta_right: meta_right.map(|s| s.to_string()),
        status_dot,
    }
}
