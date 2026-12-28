//! HTTP 路由装配。
pub mod ai;
pub mod health;
pub mod logs;
pub mod module;
pub mod oauth;
pub mod static_files;

use axum::{
    http::{header, Method},
    routing::{delete, get, post, put},
    Router,
};
use tower_http::cors::{Any, CorsLayer};

use crate::state::AppState;

pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/api/startup/status", get(crate::port_startup::status))
        .route("/api/startup/takeover", post(crate::port_startup::takeover))
        .route("/api/ping", get(health::ping))
        .route("/api/modules", get(module::list))
        .route("/api/modules/:key/enable", post(module::enable))
        .route("/api/modules/:key/run", post(module::run))
        .route("/api/modules/:key/act", post(module::act))
        .route(
            "/api/credentials",
            get(crate::credentials::list).post(crate::credentials::create),
        )
        .route("/api/credentials/:id", delete(crate::credentials::remove))
        .route("/api/credentials/:id/name", put(crate::credentials::rename))
        .route(
            "/api/credentials/:id/secret",
            put(crate::credentials::set_secret),
        )
        .route(
            "/api/credentials/:id/reveal",
            get(crate::credentials::reveal),
        )
        .route("/api/auth/tenant_token", post(oauth::tenant_token))
        .route("/api/auth/oauth/start", post(oauth::start))
        .route("/api/auth/oauth/cancel", post(oauth::cancel))
        .route("/api/auth/oauth/callback", get(oauth::callback))
        .route("/api/auth/oauth/exchange", post(oauth::exchange))
        .route("/api/auth/oauth/result", get(oauth::result))
        .route("/api/auth/oauth/session", get(oauth::session))
        .route("/api/auth/oauth/sessions", get(oauth::sessions_list))
        .route("/api/auth/oauth/revoke", post(oauth::revoke))
        .route("/api/auth/oauth/persist", post(oauth::persist))
        .route("/api/ws/status", get(crate::ws_relay::status))
        .route("/api/ws/connect", post(crate::ws_relay::connect))
        .route("/api/ws/disconnect", post(crate::ws_relay::disconnect))
        .route("/api/logs/ws", get(logs::query))
        .route("/api/logs/ws/meta", get(logs::meta))
        .route("/api/logs/api_errors", get(logs::api_errors))
        .route("/api/logs/push", get(crate::push::logs))
        .route(
            "/api/tools/drive-sync/capabilities",
            get(crate::drive_sync::capabilities),
        )
        .route(
            "/api/tools/drive-sync/fs/home",
            get(crate::drive_sync::fs_home_dir),
        )
        .route(
            "/api/tools/drive-sync/fs/children",
            get(crate::drive_sync::fs_children),
        )
        .route(
            "/api/tools/drive-sync/fs/scan",
            post(crate::drive_sync::fs_scan),
        )
        .route(
            "/api/tools/drive-sync/folders",
            post(crate::drive_sync::folders),
        )
        .route(
            "/api/tools/drive-sync/preview",
            post(crate::drive_sync::preview),
        )
        .route(
            "/api/tools/drive-sync/operation",
            post(crate::drive_sync::operation),
        )
        .route(
            "/api/tools/drive-sync/part",
            post(crate::drive_sync::part)
                .layer(axum::extract::DefaultBodyLimit::max(8 * 1024 * 1024)),
        )
        .route("/api/tools/drive-sync/start", post(crate::drive_sync::start))
        .route("/api/tools/drive-sync/status", get(crate::drive_sync::status))
        .route("/api/tools/drive-sync/history", get(crate::drive_sync::history))
        .route("/api/tools/drive-sync/stop", post(crate::drive_sync::stop))
        .route("/api/tools/mcp/probe", post(crate::tools::mcp_probe))
        .route(
            "/api/tools/region/contains",
            post(crate::tools::region_contains),
        )
        .route(
            "/api/tools/miaoda/conns",
            get(crate::tools::list_conns).post(crate::tools::save_conn),
        )
        .route(
            "/api/tools/miaoda/conns/:id",
            delete(crate::tools::remove_conn),
        )
        .route("/api/tools/miaoda/test", post(crate::tools::test_conn))
        .route(
            "/api/tools/hana/conns",
            get(crate::tools::hana_list_conns).post(crate::tools::hana_save_conn),
        )
        .route(
            "/api/tools/hana/conns/:id",
            delete(crate::tools::hana_remove_conn),
        )
        .route("/api/tools/hana/test", post(crate::tools::hana_test))
        .route("/api/tools/hana/tables", post(crate::tools::hana_tables))
        .route("/api/tools/hana/columns", post(crate::tools::hana_columns))
        .route("/api/tools/hana/query", post(crate::tools::hana_query))
        .route(
            "/api/tools/hana/base/discover",
            post(crate::hana_base_sync::discover),
        )
        .route(
            "/api/tools/hana/base/tables",
            post(crate::hana_base_sync::tables),
        )
        .route(
            "/api/tools/hana/base/preview",
            post(crate::hana_base_sync::preview)
                .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route(
            "/api/tools/hana/base/job",
            post(crate::hana_base_sync::background::handle)
                .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route(
            "/api/tools/hana/base/execute",
            post(crate::hana_base_sync::execute),
        )
        .route(
            "/api/tools/hana/base/status",
            post(crate::hana_base_sync::check),
        )
        .route(
            "/api/tools/hana/base/history",
            post(crate::hana_base_sync::history),
        )
        .route(
            "/api/tools/hana/base/note",
            post(crate::hana_base_sync::note),
        )
        .route(
            "/api/tools/hana/base/cache",
            post(crate::hana_base_sync::mail_cache)
                .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route(
            "/api/tools/mcp/proxy",
            get(crate::mcp_proxy::get_cfg).post(crate::mcp_proxy::save_cfg),
        )
        .route("/api/tools/mcp/proxy/logs", get(crate::mcp_proxy::logs))
        .route(
            "/api/tools/mcp/test",
            get(crate::test_mcp::list).post(crate::test_mcp::create),
        )
        .route("/api/tools/mcp/test/:id", delete(crate::test_mcp::remove))
        .route(
            "/api/tools/mcp/test/enable",
            axum::routing::post(crate::test_mcp::enable),
        )
        .route(
            "/api/tools/mcp/test/:id/script",
            get(crate::test_mcp::script),
        )
        .route("/api/mcp/test/:id", post(crate::test_mcp::rpc))
        .route(
            "/api/mcp",
            get(crate::mcp_proxy::relay_get)
                .post(crate::mcp_proxy::relay)
                .delete(crate::mcp_proxy::relay_delete),
        )
        .route(
            "/api/push/rules",
            get(crate::push::list_rules).post(crate::push::save_rule),
        )
        .route("/api/push/rules/:id", delete(crate::push::remove_rule))
        .route("/api/push/rules/:id/toggle", post(crate::push::toggle_rule))
        .route("/api/shutdown", post(health::shutdown))
        .route("/api/system/paths", get(health::paths))
        .route("/api/ai/chat", post(ai::chat));

    // 各功能模块的专属路由：按 cargo feature 裁剪，模块不参与打包时这些地址直接 404。
    let api = file_view_routes(api);
    let api = audit_app_routes(api);
    let api = blessing_routes(api);
    let api = light_routes(api);
    let api = liman_alarm_routes(api);
    let api = liman_routes(api);
    let api = lmbus_routes(api);
    let api = pdf_routes(api);
    let api = mail_routes(api);
    #[cfg(feature = "qcc")]
    let api = api.route("/api/modules/qcc/search", post(crate::modules::qcc::search));
    let api = api.with_state(state);

    // 前后端分离：允许本机任意来源（独立端口 / file://）直接调用接口。
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([header::CONTENT_TYPE]);

    static_files::mount(api).layer(cors)
}

// ---------------- 模块路由（feature = 模块名） ----------------

#[cfg(feature = "file_view")]
fn file_view_routes(r: Router<AppState>) -> Router<AppState> {
    r.route(
        "/api/modules/file_view/progress",
        get(module::file_view_progress),
    )
    .route(
        "/api/modules/file_view/abort",
        post(module::file_view_abort),
    )
}

#[cfg(not(feature = "file_view"))]
fn file_view_routes(r: Router<AppState>) -> Router<AppState> {
    r
}

#[cfg(feature = "audit_app")]
fn audit_app_routes(r: Router<AppState>) -> Router<AppState> {
    r.route("/api/modules/audit_app/start", post(module::audit_start))
        .route(
            "/api/modules/audit_app/progress",
            get(module::audit_progress),
        )
        .route("/api/modules/audit_app/cache", get(module::audit_cache))
}

#[cfg(not(feature = "audit_app"))]
fn audit_app_routes(r: Router<AppState>) -> Router<AppState> {
    r
}

#[cfg(feature = "blessing")]
fn blessing_routes(r: Router<AppState>) -> Router<AppState> {
    r.route(
        "/api/modules/blessing/config",
        get(module::blessing_config)
            .put(module::blessing_config_save)
            .post(module::blessing_config_save),
    )
    .route(
        "/api/modules/blessing/template",
        post(module::blessing_template_save),
    )
    .route(
        "/api/modules/blessing/template_defaults",
        get(module::blessing_template_defaults),
    )
    .route("/api/modules/blessing/chats", get(module::blessing_chats))
    .route(
        "/api/modules/blessing/org/departments",
        get(module::blessing_org_departments),
    )
    .route(
        "/api/modules/blessing/org/users",
        get(module::blessing_org_users),
    )
    .route(
        "/api/modules/blessing/org/meta",
        get(module::blessing_org_meta),
    )
    .route(
        "/api/modules/blessing/org/progress",
        get(module::blessing_org_progress),
    )
    .route(
        "/api/modules/blessing/org/dept/members",
        get(module::blessing_dept_members),
    )
    .route(
        "/api/modules/blessing/user_groups",
        get(module::blessing_user_groups),
    )
    .route(
        "/api/modules/blessing/user_group/members",
        get(module::blessing_user_group_members),
    )
    .route(
        "/api/modules/blessing/onboard",
        get(module::blessing_onboard),
    )
    .route(
        "/api/modules/blessing/onboard/clear",
        post(module::blessing_onboard_clear),
    )
    .route(
        "/api/modules/blessing/history",
        get(module::blessing_history),
    )
    .route(
        "/api/modules/blessing/recall",
        post(module::blessing_recall),
    )
}

#[cfg(not(feature = "blessing"))]
fn blessing_routes(r: Router<AppState>) -> Router<AppState> {
    r
}

#[cfg(feature = "liman")]
fn liman_routes(r: Router<AppState>) -> Router<AppState> {
    r.route("/api/liman/mcp", post(crate::modules::liman::mcp))
        .route(
            "/api/modules/liman/demo/login.html",
            get(crate::modules::liman::demo_page),
        )
        .route(
            "/api/modules/liman/demo/login",
            post(crate::modules::liman::demo_login),
        )
        .route(
            "/api/modules/liman/profile",
            get(crate::modules::liman::profile_status),
        )
        .route(
            "/api/modules/liman/run",
            post(crate::modules::liman::run_api),
        )
        .route(
            "/api/modules/liman/ticket",
            post(crate::modules::liman::ticket_api),
        )
        .route(
            "/api/modules/liman/workorder",
            post(crate::modules::liman::workorder_api),
        )
        .route(
            "/api/modules/liman/demo/index.html",
            get(crate::modules::liman::demo_index),
        )
        .route(
            "/api/modules/liman/demo/BasicServiceSupportsSingle.html",
            get(crate::modules::liman::demo_basic_page),
        )
        .route(
            "/api/modules/liman/demo/TaskList.html",
            get(crate::modules::liman::demo_task_page),
        )
        .route(
            "/api/modules/liman/demo/query2",
            get(crate::modules::liman::demo_task_query_get)
                .post(crate::modules::liman::demo_task_query),
        )
        .route(
            "/api/modules/liman/demo/query",
            get(crate::modules::liman::demo_query_get).post(crate::modules::liman::demo_query_form),
        )
}

#[cfg(not(feature = "liman"))]
fn liman_routes(r: Router<AppState>) -> Router<AppState> {
    r
}

#[cfg(feature = "lmbus")]
fn lmbus_routes(r: Router<AppState>) -> Router<AppState> {
    r.route(
        "/api/modules/lmbus/ws",
        get(crate::modules::lmbus::ws_upgrade),
    )
    .route(
        "/api/modules/lmbus/status",
        get(crate::modules::lmbus::status),
    )
    .route("/api/modules/lmbus/data", get(crate::modules::lmbus::data))
    .route(
        "/api/modules/lmbus/update",
        post(crate::modules::lmbus::update),
    )
}

#[cfg(not(feature = "lmbus"))]
fn lmbus_routes(r: Router<AppState>) -> Router<AppState> {
    r
}

#[cfg(feature = "pdf")]
fn pdf_routes(r: Router<AppState>) -> Router<AppState> {
    use axum::extract::DefaultBodyLimit;
    r.route("/api/modules/pdf/upload", post(crate::modules::pdf::upload))
        .route(
            "/api/modules/pdf/import-url",
            post(crate::modules::pdf::import_url),
        )
        .route("/api/modules/pdf/files", get(crate::modules::pdf::files))
        .route(
            "/api/modules/pdf/project",
            post(crate::modules::pdf::create_project),
        )
        .route(
            "/api/modules/pdf/project/:id",
            axum::routing::put(crate::modules::pdf::rename_project),
        )
        .route(
            "/api/modules/pdf/doc/:id/file",
            post(crate::modules::pdf::upload_into),
        )
        .route(
            "/api/modules/pdf/file/:id",
            get(crate::modules::pdf::download).delete(crate::modules::pdf::remove),
        )
        .route(
            "/api/modules/pdf/annots/:id",
            get(crate::modules::pdf::get_annots).put(crate::modules::pdf::put_annots),
        )
        .route(
            "/api/modules/pdf/export/:id",
            get(crate::modules::pdf::export_annotated).post(crate::modules::pdf::export_snapshot),
        )
        .route(
            "/api/modules/pdf/ensure-ai-version/:id",
            post(crate::modules::pdf::ensure_ai_version),
        )
        .route(
            "/api/modules/pdf/save-current/:id",
            post(crate::modules::pdf::save_current),
        )
        .route(
            "/api/modules/pdf/revision/:id",
            post(crate::modules::pdf::save_revision),
        )
        .route(
            "/api/modules/pdf/docx-edit/:id",
            get(crate::modules::pdf::get_docx_edit).put(crate::modules::pdf::put_docx_edit),
        )
        .route(
            "/api/modules/pdf/version/:id",
            post(crate::modules::pdf::upload_version).delete(crate::modules::pdf::discard_version),
        )
        .route(
            "/api/modules/pdf/version/:id/commit",
            post(crate::modules::pdf::commit_version),
        )
        .layer(DefaultBodyLimit::max(200 * 1024 * 1024))
}

#[cfg(not(feature = "pdf"))]
fn pdf_routes(r: Router<AppState>) -> Router<AppState> {
    r
}

#[cfg(feature = "light")]
fn light_routes(r: Router<AppState>) -> Router<AppState> {
    r.route(
        "/api/modules/light/config",
        get(module::light_config).post(module::light_config_save),
    )
    .route("/api/modules/light/cmd", post(module::light_cmd))
    .route("/api/modules/light/logs", get(module::light_logs))
    .route(
        "/api/modules/light/logs/clear",
        post(module::light_logs_clear),
    )
    .route("/api/modules/light/probe", post(module::light_device_probe))
    .route("/api/modules/light/device", post(module::light_device_save))
    .route(
        "/api/modules/light/device/volume",
        post(module::light_device_volume),
    )
    .route(
        "/api/modules/light/vol_check",
        post(module::light_vol_check),
    )
    .route(
        "/api/modules/light/device/delete",
        post(module::light_device_delete),
    )
    .route(
        "/api/modules/light/device/connect",
        post(module::light_device_connect),
    )
    .route(
        "/api/modules/light/device/disconnect",
        post(module::light_device_disconnect),
    )
    .route("/api/modules/light/gdgj", post(module::light_gdgj))
    .route("/api/modules/light/batch", post(module::light_batch))
    .route("/api/modules/light/scan", post(module::light_scan))
    .route(
        "/api/modules/light/base-sync/fields",
        post(crate::modules::light_base_sync::list_fields),
    )
    .route(
        "/api/modules/light/base-sync/tables",
        post(crate::modules::light_base_sync::list_tables),
    )
    .route(
        "/api/modules/light/base-sync/check-fields",
        post(crate::modules::light_base_sync::check_fields),
    )
    .route(
        "/api/modules/light/base-sync/field/delete",
        post(crate::modules::light_base_sync::delete_field),
    )
    .route(
        "/api/modules/light/base-sync/subscribe-status",
        post(crate::modules::light_base_sync::subscribe_status),
    )
    .route(
        "/api/modules/light/region-sync/check-fields",
        post(crate::modules::light_base_sync::check_fields),
    )
    .route(
        "/api/modules/light/region-sync/subscribe-status",
        post(crate::modules::region_base_sync::subscribe_status),
    )
}

#[cfg(not(feature = "light"))]
fn light_routes(r: Router<AppState>) -> Router<AppState> {
    r
}

#[cfg(feature = "liman_alarm")]
fn liman_alarm_routes(r: Router<AppState>) -> Router<AppState> {
    r.route(
        "/api/modules/liman-alarm/config",
        get(crate::modules::liman_alarm::config),
    )
    .route(
        "/api/modules/liman-alarm/subscribe",
        post(crate::modules::liman_alarm::subscribe),
    )
    .route(
        "/api/modules/liman-alarm/area/subscribe",
        post(crate::modules::liman_alarm::subscribe_area),
    )
    .route(
        "/api/modules/liman-alarm/area/reload",
        post(crate::modules::liman_alarm::reload_area),
    )
    .route(
        "/api/modules/liman-alarm/logs",
        get(crate::modules::liman_alarm::logs),
    )
    .route(
        "/api/modules/liman-alarm/matches",
        get(crate::modules::liman_alarm::match_logs),
    )
}

#[cfg(not(feature = "liman_alarm"))]
fn liman_alarm_routes(r: Router<AppState>) -> Router<AppState> {
    r
}

#[cfg(feature = "mail")]
fn mail_routes(r: Router<AppState>) -> Router<AppState> {
    r.route(
        "/api/modules/mail/accounts",
        get(crate::modules::mail::accounts),
    )
    .route("/api/modules/mail/login", post(crate::modules::mail::login))
    .route(
        "/api/modules/mail/logout",
        post(crate::modules::mail::logout),
    )
    .route(
        "/api/modules/mail/remove",
        post(crate::modules::mail::remove),
    )
    .route(
        "/api/modules/mail/activate",
        post(crate::modules::mail::activate),
    )
    .route(
        "/api/modules/mail/events",
        get(crate::modules::mail::events),
    )
    .route(
        "/api/modules/mail/live-status",
        get(crate::modules::mail::live_status),
    )
    .route(
        "/api/modules/mail/batch-collect",
        post(crate::modules::mail::batch_collect),
    )
    .route("/api/modules/mail/list", get(crate::modules::mail::list))
    .route(
        "/api/modules/mail/file-inventory",
        get(crate::modules::mail::file_inventory),
    )
    .route(
        "/api/modules/mail/attachment",
        get(crate::modules::mail::attachment),
    )
    .route("/api/modules/mail/read", get(crate::modules::mail::read))
    .route(
        "/api/modules/mail/collect",
        post(crate::modules::mail::collect_data),
    )
    .route(
        "/api/modules/mail/ky-express/query",
        post(crate::modules::ky_tracking::query),
    )
    .route("/api/modules/mail/send", post(crate::modules::mail::send))
    .route(
        "/api/modules/mail/folder-visibility",
        post(crate::modules::mail::save_folder_visibility),
    )
    .route(
        "/api/modules/mail/folders",
        get(crate::modules::mail::folders),
    )
}

#[cfg(not(feature = "mail"))]
fn mail_routes(r: Router<AppState>) -> Router<AppState> {
    r
}
