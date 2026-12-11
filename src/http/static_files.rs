//! 静态前端服务：直接以文件系统方式提供 `frontend/` 目录。
//!
//! 前后端分离：前端是可独立部署的纯静态目录，后端不内嵌任何前端代码，
//! 只负责 `/api/*`；本地运行时为图省事由后端顺带托管这份目录。
//!
//! 前端目录查找顺序：
//! 1. 环境变量 `PLATFORM_FRONTEND`
//! 2. 可执行文件同级的 `frontend/`（发布包分发布局）
//! 3. 可执行文件上两级 / 三级目录下的 `frontend/`（target/debug 调试布局）
//! 4. 源码根目录下的 `frontend/`
//!
//! 都找不到时：启用 `embed-frontend` feature 则用编进二进制的副本（单文件 exe 就靠它），
//! 否则界面 404。磁盘上有 `frontend/` 时永远优先用磁盘，改完刷新即生效。
//!
//! 静态资源一律带 `Cache-Control: no-cache, must-revalidate`：这是本地单机工具，
//! 改完前端重新打开就该看到最新版本，不能让浏览器拿旧的 js/css 顶替。

use std::path::PathBuf;

use axum::{
    body::Body,
    extract::Request,
    http::{header, HeaderValue, Response},
    middleware::{self, Next},
    routing::get_service,
    Router,
};
use tower_http::services::{ServeDir, ServeFile};

/// 定位前端目录；磁盘上找不到返回 `None`（交给内嵌资源处理）。
pub fn frontend_dir() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("PLATFORM_FRONTEND") {
        let dir = PathBuf::from(p);
        if dir.join("index.html").exists() {
            return Some(dir);
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(base) = exe.parent() {
            for up in [0usize, 2, 3] {
                if let Some(dir) = base.ancestors().nth(up) {
                    let cand = dir.join("frontend");
                    if cand.join("index.html").exists() {
                        return Some(cand);
                    }
                }
            }
        }
    }

    let src = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("frontend");
    if src.join("index.html").exists() {
        return Some(src);
    }
    None
}

async fn no_cache(req: Request, next: Next) -> Response<Body> {
    let mut res = next.run(req).await;
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, must-revalidate"),
    );
    res
}

/// 把静态目录服务挂到路由上：`/` 出首页，`/css/*`、`/js/*` 等按相对路径取文件。
pub fn mount(router: Router) -> Router {
    if let Some(dir) = frontend_dir() {
        println!("📁 前端目录: {}", dir.display());
        return router
            .route("/", get_service(ServeFile::new(dir.join("index.html"))))
            .fallback_service(ServeDir::new(dir))
            .layer(middleware::from_fn(no_cache));
    }

    #[cfg(feature = "embed-frontend")]
    {
        println!("📦 前端目录: 已编进二进制（内嵌）");
        return router.fallback(embedded::serve).layer(middleware::from_fn(no_cache));
    }

    #[cfg(not(feature = "embed-frontend"))]
    {
        println!("⚠️ 未找到 frontend/ 目录，界面将无法打开（可用 PLATFORM_FRONTEND 指定）");
        router
    }
}

/// 内嵌前端：单文件发布时从二进制里取页面与资源。
#[cfg(feature = "embed-frontend")]
mod embedded {
    use axum::{
        body::Body,
        extract::Request,
        http::{header, HeaderValue, StatusCode},
        response::{IntoResponse, Response},
    };
    use rust_embed::RustEmbed;

    #[derive(RustEmbed)]
    #[folder = "frontend/"]
    struct Assets;

    fn content_type(path: &str) -> &'static str {
        let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        match ext.as_str() {
            "html" => "text/html; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "js" | "mjs" => "text/javascript; charset=utf-8",
            "json" => "application/json; charset=utf-8",
            "md" => "text/markdown; charset=utf-8",
            "svg" => "image/svg+xml",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "ico" => "image/x-icon",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            "ttf" => "font/ttf",
            _ => "application/octet-stream",
        }
    }

    pub async fn serve(req: Request) -> Response {
        let raw = req.uri().path().trim_start_matches('/');
        let key = if raw.is_empty() { "index.html" } else { raw };
        match Assets::get(key) {
            Some(file) => (
                [(header::CONTENT_TYPE, HeaderValue::from_static(content_type(key)))],
                Body::from(file.data.into_owned()),
            )
                .into_response(),
            None => (StatusCode::NOT_FOUND, "not found").into_response(),
        }
    }
}
