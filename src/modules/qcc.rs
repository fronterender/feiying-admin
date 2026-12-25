//! 企业查询：复用当前浏览器新标签的单次企业搜索，只读页面可见结果，并记录步骤截图。
use super::{
    chromium::{discover_remote_browser, Cdp},
    ModuleContext, ModuleError, ModuleMeta, WorkModule,
};
use crate::{error::ApiResponse, state::AppState};
use async_trait::async_trait;
use axum::{
    extract::{ConnectInfo, State},
    http::HeaderMap,
    Json,
};
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{net::SocketAddr, time::Duration};
use tokio::{
    sync::Semaphore,
    time::{sleep, timeout, Instant},
};

const HOME: &str = "https://www.tianyancha.com/";
const TYC_ORIGINS: &[&str] = &["https://www.tianyancha.com", "https://tianyancha.com"];
const QCC_ORIGINS: &[&str] = &["https://www.qcc.com", "https://qcc.com"];

#[derive(Clone, Copy)]
enum Site {
    Tianyancha,
    Qichacha,
}
impl Site {
    fn origins(self) -> &'static [&'static str] {
        match self {
            Self::Tianyancha => TYC_ORIGINS,
            Self::Qichacha => QCC_ORIGINS,
        }
    }
    fn key(self) -> &'static str {
        match self {
            Self::Tianyancha => "tyc",
            Self::Qichacha => "qcc",
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Tianyancha => "天眼查",
            Self::Qichacha => "企查查",
        }
    }
}
const PROBE: &str = include_str!("qcc_page.js");
static RUN_SLOT: Semaphore = Semaphore::const_new(1);

pub struct QccModule;

#[async_trait]
impl WorkModule for QccModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            key: "qcc".into(),
            title: "企业查询".into(),
            description:
                "在当前浏览器的新标签页按企业名称查询天眼查或企查查，展示网页可见的搜索结果。"
                    .into(),
            icon: "search".into(),
            icon_bg: Some("blue".into()),
            category: Some("企业查询".into()),
            subtitle: Some("Company Search".into()),
            version: "0.1.0".into(),
            ..Default::default()
        }
    }

    async fn run(&self, _: Value, _: &ModuleContext) -> Result<Value, ModuleError> {
        Err(ModuleError::InvalidInput(
            "请从本机的「企业查询」模块执行查询".into(),
        ))
    }
}

#[derive(Deserialize)]
pub struct SearchInput {
    #[serde(default)]
    url: String,
    company: String,
}

fn homepage(input: &str) -> Result<(Url, Site), &'static str> {
    let input = input.trim();
    let url = Url::parse(if input.is_empty() { HOME } else { input })
        .map_err(|_| "请输入完整的官网 HTTPS 地址")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("仅支持天眼查或企查查的 HTTPS 官网首页");
    }
    let origin = url.origin().ascii_serialization();
    let site = if TYC_ORIGINS.contains(&origin.as_str()) {
        Site::Tianyancha
    } else if QCC_ORIGINS.contains(&origin.as_str()) {
        Site::Qichacha
    } else {
        return Err("暂只支持天眼查和企查查官网，其他网站需要单独适配");
    };
    Ok((url, site))
}

fn local_page(peer: SocketAddr, headers: &HeaderMap) -> bool {
    if !peer.ip().is_loopback() {
        return false;
    }
    let Some(host) = headers.get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Ok(authority) = host.parse::<axum::http::uri::Authority>() else {
        return false;
    };
    if !matches!(authority.host(), "localhost" | "127.0.0.1" | "[::1]") {
        return false;
    }
    let Ok(base) = Url::parse(&format!("http://{authority}/")) else {
        return false;
    };
    headers
        .get("origin")
        .is_none_or(|v| v == base.origin().ascii_serialization().as_str())
        && headers
            .get("sec-fetch-site")
            .is_none_or(|v| v == "same-origin")
}

pub async fn search(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<SearchInput>,
) -> Json<ApiResponse<Value>> {
    if !local_page(peer, &headers) {
        return ApiResponse::fail("请从本机服务管理端打开企业查询模块");
    }
    if !state.config.read().unwrap().is_enabled("qcc") {
        return ApiResponse::fail("请先在模块广场开通企业查询");
    }
    let company = input.company.trim();
    if company.is_empty() || company.chars().count() > 120 || company.chars().any(char::is_control)
    {
        return ApiResponse::fail("请输入有效的企业名称（1–120 个字符）");
    }
    let (url, site) = match homepage(&input.url) {
        Ok(url) => url,
        Err(message) => return ApiResponse::fail(message),
    };
    let Ok(permit) = RUN_SLOT.try_acquire() else {
        return ApiResponse::fail("已有企业查询正在运行，请稍后重试");
    };
    let remote = match discover_remote_browser().await {
        Ok(remote) => remote,
        Err(message) => return ApiResponse::fail(message),
    };
    let mut browser_cdp = match remote.attach_browser().await {
        Ok(cdp) => cdp,
        Err(message) => return ApiResponse::fail(message),
    };
    let target_id = match browser_cdp.create_target("about:blank").await {
        Ok(id) => id,
        Err(message) => return ApiResponse::fail(message),
    };
    let started = Instant::now();
    let mut shots: Vec<Value> = Vec::new();
    let result = timeout(Duration::from_secs(55), async {
        let mut cdp = Cdp::attach_target(remote.port, &target_id)
            .await
            .map_err(|_| "无法连接本机浏览器的新标签页".to_string())?;
        cdp.call("Page.enable", json!({}))
            .await
            .map_err(|_| "无法初始化标签页".to_string())?;
        cdp.call("Page.bringToFront", json!({}))
            .await
            .map_err(|e| format!("无法激活查询标签页：{e}"))?;
        let out = search_page(
            &mut cdp,
            &url,
            company,
            site,
            site.origins(),
            remote.port,
            &mut shots,
        )
        .await?;
        Ok::<Value, String>(out)
    })
    .await;
    let _ = browser_cdp.close_target(&target_id).await;
    let _ = permit;
    match result {
        Ok(Ok(mut result)) => {
            result["screenshots"] = json!(shots);
            result["site"] = json!(site.name());
            result["company"] = json!(company);
            result["elapsed_ms"] = json!(started.elapsed().as_millis());
            ApiResponse::ok(result)
        }
        Ok(Err(message)) => ApiResponse::ok(
            json!({"status":"error","message":message,"screenshots":shots,"site":site.name(),"company":company}),
        ),
        Err(_) => ApiResponse::ok(
            json!({"status":"error","message":"自动查询超时，不能据此判定网站无法打开；请查看截图或在浏览器中核对。","screenshots":shots}),
        ),
    }
}

async fn observe(
    cdp: &mut Cdp,
    phase: &str,
    origins: &[&str],
    site: Site,
) -> Result<Value, String> {
    let expr = format!(
        "({PROBE})({},{},{})",
        json!(phase),
        json!(origins),
        json!(site.key())
    );
    cdp.eval(&expr).await
}

async fn click(cdp: &mut Cdp, info: &Value) -> Result<(), String> {
    let x = info["point"]["x"]
        .as_f64()
        .filter(|x| x.is_finite())
        .ok_or("未找到可点击控件")?;
    let y = info["point"]["y"]
        .as_f64()
        .filter(|y| y.is_finite())
        .ok_or("未找到可点击控件")?;
    for kind in ["mousePressed", "mouseReleased"] {
        cdp.call(
            "Input.dispatchMouseEvent",
            json!({"type":kind,"x":x,"y":y,"button":"left","clickCount":1}),
        )
        .await?;
    }
    Ok(())
}

async fn key(
    cdp: &mut Cdp,
    key: &str,
    code: &str,
    virtual_code: u32,
    modifiers: u32,
) -> Result<(), String> {
    for kind in ["rawKeyDown", "keyUp"] {
        cdp.call("Input.dispatchKeyEvent", json!({"type":kind,"key":key,"code":code,"windowsVirtualKeyCode":virtual_code,"modifiers":modifiers})).await?;
    }
    Ok(())
}

fn blocked(status: &str) -> Option<Value> {
    let message = match status {
        "login" => "所选网站要求登录，已停止自动操作。请在当前浏览器中完成登录后重新查询。",
        "verification" => "所选网站要求安全验证或限制了当前访问。已停止，请在官网手动处理。",
        "restricted" => "当前结果要求会员权限，已停止。请在官网查看可用结果。",
        "outside" => "页面跳转到了非本模块支持的地址，已停止操作。",
        _ => return None,
    };
    Some(json!({"status":status,"message":message,"firms":[]}))
}

/// 采集一张步骤截图，最多保留 8 张；截图只随本次响应返回，不落盘。
async fn take_shot(cdp: &mut Cdp, shots: &mut Vec<Value>, step: &str, started: Instant) {
    if shots.len() >= 8 {
        return;
    }
    if let Some(image) = cdp.screenshot().await {
        let ms = started.elapsed().as_millis() as u64;
        shots.push(json!({ "step": step, "ms": ms, "image": image }));
    }
}

fn navigation_error(result: &Value) -> Option<&str> {
    result
        .get("errorText")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|e| !e.is_empty())
}

async fn search_page(
    cdp: &mut Cdp,
    url: &Url,
    company: &str,
    site: Site,
    origins: &[&str],
    port: u16,
    shots: &mut Vec<Value>,
) -> Result<Value, String> {
    let started = Instant::now();
    let nav = cdp.call("Page.navigate", json!({"url":url.as_str()})).await;
    // A cancelled navigation may already have committed via a redirect. Inspect
    // the current page before deciding; null/empty errorText is not a failure.
    let error = match &nav {
        Ok(v) => navigation_error(v).map(str::to_owned),
        Err(e) => Some(format!("浏览器自动化打开指令失败：{e}")),
    };
    if let Some(error) = error {
        let mut loaded = false;
        for _ in 0..8 {
            if let Ok(page) = cdp.eval("({url:location.href,ready:document.readyState,body:!!document.body && document.body.innerText.trim().length>0})").await {
                loaded = page["url"].as_str().and_then(|u|Url::parse(u).ok())
                    .is_some_and(|u| origins.contains(&u.origin().ascii_serialization().as_str())) && page["body"] == true;
                if loaded { break; }
            }
            sleep(Duration::from_millis(350)).await;
        }
        if !loaded {
            take_shot(cdp, shots, "打开网站异常（保留现场）", started).await;
            return Err(format!(
                "自动打开未完成：{error}。这不等于网站无法手动打开，请查看现场截图。"
            ));
        }
    }
    sleep(Duration::from_millis(600)).await;
    take_shot(cdp, shots, "打开网站首页", started).await;
    let original = cdp.call("Target.getTargetInfo", json!({})).await?["targetInfo"]["targetId"]
        .as_str()
        .ok_or("无法识别搜索标签页")?
        .to_owned();
    let mut result_tab = false;
    let mut phase = "input";
    let mut closed = 0;
    let mut covered = false;
    let deadline = Instant::now() + Duration::from_secs(45);
    while Instant::now() < deadline {
        if phase == "results" && !result_tab {
            if let Ok(targets) = cdp.call("Target.getTargets", json!({})).await {
                if let Some(tabs) = targets["targetInfos"].as_array() {
                    if let Some(tab) = tabs.iter().find(|t| {
                        t["type"] == "page"
                            && t["openerId"] == original
                            && t["url"]
                                .as_str()
                                .and_then(|s| Url::parse(s).ok())
                                .is_some_and(|u| {
                                    u.path().contains("search")
                                        && origins
                                            .contains(&u.origin().ascii_serialization().as_str())
                                })
                    }) {
                        if let Some(id) = tab["targetId"].as_str() {
                            *cdp = Cdp::attach_target(port, id)
                                .await
                                .map_err(|_| "无法打开搜索结果标签页")?;
                            result_tab = true;
                        }
                    }
                }
            }
        }
        let snapshot = observe(cdp, phase, origins, site).await;
        let Ok(state) = snapshot else {
            sleep(Duration::from_millis(350)).await;
            continue;
        };
        let status = state["status"].as_str().unwrap_or_default();
        if let Some(value) = blocked(status) {
            take_shot(cdp, shots, "页面被拦截", started).await;
            return Ok(value);
        }
        match status {
            "promo" if closed < 3 => {
                click(cdp, &state)
                    .await
                    .map_err(|_| "无法关闭网站促销弹窗")?;
                closed += 1;
            }
            "promo" => return Err("网站促销弹窗仍然遮挡页面，请在官网手动查询".into()),
            "covered" => covered = true,
            "input" if phase == "input" => {
                click(cdp, &state).await.map_err(|_| "无法聚焦企业搜索框")?;
                take_shot(cdp, shots, "聚焦搜索框（输入前）", started).await;
                // Select within the observed search box before inserting, independent of OS shortcuts.
                let selection = observe(cdp, "select", origins, site).await?;
                let selection_status = selection["status"].as_str().unwrap_or_default();
                if let Some(value) = blocked(selection_status) {
                    take_shot(cdp, shots, "页面被拦截", started).await;
                    return Ok(value);
                }
                if selection_status != "selected" {
                    sleep(Duration::from_millis(350)).await;
                    continue;
                }
                cdp.call("Input.insertText", json!({"text":company}))
                    .await
                    .map_err(|_| "无法填写企业名称")?;
                take_shot(cdp, shots, "填写企业名称（提交前）", started).await;
                phase = "submit";
                covered = false;
            }
            "submit" | "enter" if phase == "submit" => {
                if state["value"].as_str() != Some(company) {
                    return Err("搜索框中的企业名称与输入不一致，已停止提交".into());
                }
                if status == "submit" {
                    click(cdp, &state)
                        .await
                        .map_err(|_| "未能点击网站搜索按钮")?;
                } else {
                    key(cdp, "Enter", "Enter", 13, 0)
                        .await
                        .map_err(|_| "未能提交网站搜索")?;
                }
                phase = "results";
                covered = false;
            }
            "done" => {
                take_shot(cdp, shots, "搜索结果页", started).await;
                return Ok(json!({"status":"ok","firms":state["firms"],"closed_ads":closed}));
            }
            "empty" => {
                take_shot(cdp, shots, "搜索结果页（无匹配）", started).await;
                return Ok(
                    json!({"status":"empty","firms":[],"message":"查询页面未找到匹配的企业。","closed_ads":closed}),
                );
            }
            _ => {}
        }
        sleep(Duration::from_millis(350)).await;
    }
    take_shot(cdp, shots, "自动识别未完成（保留现场）", started).await;
    let page = cdp.eval("({url:location.href,title:document.title,ready:document.readyState,textLength:(document.body?.innerText||'').trim().length})").await.unwrap_or(Value::Null);
    let address = page["url"].as_str().unwrap_or("未知地址");
    if address == "about:blank" || page["textLength"] == 0 {
        return Err(format!("自动查询标签页尚未加载网站内容（地址：{address}，状态：{}）。官网可手动打开，但本机浏览器自动化标签未正常完成导航，请查看截图。", page["ready"].as_str().unwrap_or("未知")));
    }
    Err(match (phase, covered) {
        (_, true) => "查询页面控件被弹窗遮挡，未强行关闭。请在官网手动查询。",
        ("results", _) => "未能识别网站结果列表，可能页面结构有变化，请到官网核对。",
        _ => "未找到网站的企业搜索框，请检查网址或在官网手动查询。",
    }
    .into())
}

#[cfg(test)]
mod tests {
    use super::super::chromium::Browser;
    use super::*;

    #[test]
    fn navigation_checks_nonempty_error_text_only() {
        for value in [
            json!({}),
            json!({"errorText": null}),
            json!({"errorText": ""}),
            json!({"errorText": "  "}),
        ] {
            assert_eq!(navigation_error(&value), None);
        }
        assert_eq!(
            navigation_error(&json!({"errorText":"net::ERR_ABORTED"})),
            Some("net::ERR_ABORTED")
        );
    }

    #[test]
    fn restricts_start_to_official_homepage() {
        assert_eq!(homepage("").unwrap().0.as_str(), HOME);
        for input in [
            "https://www.tianyancha.com/",
            "https://tianyancha.com/",
            "https://www.qcc.com/",
            "https://qcc.com",
        ] {
            assert!(homepage(input).is_ok(), "{input}");
        }
        for input in [
            "http://www.qcc.com",
            "https://www.qcc.com.example.test",
            "https://tianyancha.com.example.test",
            "https://127.0.0.1/",
            "https://qcc.com@a.test",
            "https://qcc.com:8443",
            "https://qcc.com/login",
            "https://qcc.com/?id=test",
            "file:///tmp/index.html",
        ] {
            assert!(homepage(input).is_err(), "{input}");
        }
    }

    #[tokio::test]
    #[ignore = "requires locally installed Chrome or Edge"]
    async fn headless_search_fixture() {
        use axum::{response::Html, routing::get, Router};

        let app = Router::new()
            .route("/", get(|| async { Html(r#"<!doctype html><meta charset="utf-8">
              <form class="search-box" action="/search" target="_blank"><input name="key" class="_cc76e _7c380 _03321" placeholder="请输入公司名称、老板姓名、品牌名称等" value="旧内容"><button class="btn-search">天眼一下</button></form>
              <div role="dialog" style="position:fixed;inset:0;background:white">升级SVIP
                <button aria-label="关闭" onclick="this.parentNode.remove()">×</button></div>"#) }))
            .route("/search", get(|axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String,String>>| async move {
                if q.get("key").is_some_and(|v| v == "样例公司") {
                    Html("<meta charset=utf-8><main><article class=company-card><a href=/company/123456>样例公司</a><p>存续 · 样例地址</p></article></main>")
                } else { Html("<meta charset=utf-8>没有搜索到企业") }
            }))
            .route("/blocked", get(|| async { Html(r#"<meta charset="utf-8"><div role="dialog">请先登录<button aria-label="关闭">×</button></div><input type="search">"#) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let browser = tokio::task::spawn_blocking(Browser::launch_qcc)
            .await
            .unwrap()
            .unwrap();
        let mut cdp = Cdp::attach(browser.port).await.unwrap();
        cdp.call("Page.enable", json!({})).await.unwrap();
        let url = Url::parse(&origin).unwrap();
        let mut shots = Vec::new();
        let result = search_page(
            &mut cdp,
            &url,
            "样例公司",
            Site::Tianyancha,
            &[&origin],
            browser.port,
            &mut shots,
        )
        .await
        .unwrap();
        assert_eq!(result["status"], "ok", "{result}");
        assert_eq!(result["closed_ads"], 1);
        assert_eq!(result["firms"][0]["name"], "样例公司");
        assert!(result["firms"][0]["details"]
            .as_str()
            .unwrap()
            .contains("样例地址"));
        let mut shots2 = Vec::new();
        let result = search_page(
            &mut cdp,
            &url.join("/blocked").unwrap(),
            "样例公司",
            Site::Tianyancha,
            &[&origin],
            browser.port,
            &mut shots2,
        )
        .await
        .unwrap();
        assert_eq!(result["status"], "login");
        assert_eq!(
            cdp.eval("document.querySelector('input').value")
                .await
                .unwrap(),
            ""
        );
        server.abort();
    }

    #[test]
    fn requires_local_same_origin() {
        let mut h = HeaderMap::new();
        h.insert("host", "127.0.0.1:8899".parse().unwrap());
        h.insert("origin", "http://127.0.0.1:8899".parse().unwrap());
        assert!(local_page("127.0.0.1:2000".parse().unwrap(), &h));
        h.insert("origin", "https://qcc.com".parse().unwrap());
        assert!(!local_page("127.0.0.1:2000".parse().unwrap(), &h));
        assert!(!local_page("192.168.1.1:2000".parse().unwrap(), &h));
    }
}
