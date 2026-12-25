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
            for up in [0usize, 1, 2, 3] {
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
    res.headers_mut()
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-cache, must-revalidate"));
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
        return router
            .fallback(embedded::serve)
            .layer(middleware::from_fn(no_cache));
    }

    #[cfg(not(feature = "embed-frontend"))]
    {
        println!("⚠️ 未找到 frontend/ 目录，界面将无法打开（可用 PLATFORM_FRONTEND 指定）");
        router
            .fallback(no_frontend_page)
            .layer(middleware::from_fn(no_cache))
    }
}

/// 没有 `frontend/` 时页面上直接说清楚：服务是活的，缺的是界面文件。
#[cfg(not(feature = "embed-frontend"))]
async fn no_frontend_page(req: Request) -> Response<Body> {
    use axum::response::IntoResponse;
    let path = req.uri().path().to_string();
    if path.starts_with("/api/") {
        return (axum::http::StatusCode::NOT_FOUND, "not found").into_response();
    }
    let exe = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "（读不到）".to_string());
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.display().to_string()))
        .unwrap_or_else(|| "（读不到）".to_string());
    let env_hint = std::env::var("PLATFORM_FRONTEND").unwrap_or_else(|_| "（未设置）".to_string());
    let html = format!(
        r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>界面文件没找到 · 飞鹰服务管理端</title>
<style>
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f5f6f7;
font:14px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2329}}
.card{{width:640px;background:#fff;border-radius:10px;padding:28px 32px;box-shadow:0 10px 34px rgba(0,0,0,.08);
border-top:4px solid #f0a020}}
h1{{font-size:19px;margin:0 0 6px;color:#1f2329}}
.sub{{color:#646a73;font-size:13px;margin-bottom:18px}}
.row{{margin:9px 0;display:flex;gap:10px}}
.k{{flex:none;width:176px;color:#8f959e}}
.v{{flex:1;word-break:break-all;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}}
ol{{margin:14px 0 0;padding-left:20px}}
li{{margin:7px 0}}
code{{background:#f2f3f5;padding:1px 5px;border-radius:4px;font-size:12.5px}}
.tip{{margin-top:16px;padding:10px 12px;border-radius:7px;background:#f6f8ff;color:#3d5a99;font-size:12.5px}}
</style></head><body><div class="card">
<h1>服务已经在跑，但界面文件没找到</h1>
<div class="sub">当前访问 <code>{path}</code>，后端没有找到 <code>frontend\index.html</code>，所以只能回这张说明页（不是程序崩溃）。</div>
<div class="row"><div class="k">exe 位置</div><div class="v">{exe}</div></div>
<div class="row"><div class="k">exe 所在目录</div><div class="v">{exe_dir}</div></div>
<div class="row"><div class="k">PLATFORM_FRONTEND</div><div class="v">{env_hint}</div></div>
<div class="row"><div class="k">期望文件</div><div class="v">{exe_dir}\frontend\index.html</div></div>
<ol>
<li>把下载的 zip <b>完整解压</b>到一个普通文件夹，再双击 <code>platform.exe</code>；<b>不要在压缩包里直接双击</b>（Windows 只会把 exe 临时解压出来，界面文件夹不会跟过去）。</li>
<li>确认 <code>frontend</code> 文件夹和 <code>platform.exe</code> 在同一层，<code>frontend</code> 里能看到 <code>index.html</code>、<code>js</code>、<code>css</code>。</li>
<li>放在有写权限的目录（桌面、D 盘都行），不要放 <code>C:\Program Files</code>。</li>
<li>界面文件放在别处时，可以先设环境变量：<code>set PLATFORM_FRONTEND=D:\your\frontend</code> 再启动。</li>
</ol>
<div class="tip">想彻底不再依赖 frontend 目录：用单文件模式打包（<code>pack.ps1 light -Single</code>，或 Actions 里 <code>SINGLE_FILE: true</code>），前端会编进 exe。</div>
</div></body></html>"#,
        path = path
    );
    (
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        )],
        Body::from(html),
    )
        .into_response()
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
                [(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static(content_type(key)),
                )],
                Body::from(file.data.into_owned()),
            )
                .into_response(),
            None => (StatusCode::NOT_FOUND, "not found").into_response(),
        }
    }
}
