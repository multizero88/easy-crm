use axum::{
    extract::{Query, State},
    http::{HeaderMap, Method, StatusCode},
    response::{Html, IntoResponse},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use crate::gdrive;
use crate::state::SharedState;
use crate::telegram;

pub async fn gdrive_settings(
    State(state): State<SharedState>,
    method: Method,
    body: Option<Json<Value>>,
) -> impl IntoResponse {
    if method == Method::POST {
        let payload = body.map(|b| b.0).unwrap_or_else(|| json!({}));
        let client_id = payload["client_id"].as_str().unwrap_or("").trim();
        let client_secret = payload["client_secret"].as_str().unwrap_or("").trim();
        let sync_interval = payload["sync_interval"].as_str().unwrap_or("Off").trim();
        let rec_raw = payload["recovery_password"].as_str().unwrap_or("RESTORE-CRM").trim();
        let recovery_password = if rec_raw.is_empty() { "RESTORE-CRM" } else { rec_raw };

        gdrive::set_setting(&state.db, "gdrive_client_id", client_id).await;
        gdrive::set_setting(&state.db, "gdrive_client_secret", client_secret).await;
        gdrive::set_setting(&state.db, "gdrive_sync_interval", sync_interval).await;
        gdrive::set_setting(&state.db, "recovery_password", recovery_password).await;

        return Json(json!({ "success": true }));
    }

    let client_id = gdrive::get_setting(&state.db, "gdrive_client_id")
        .await
        .unwrap_or_default();
    let client_secret = gdrive::get_setting(&state.db, "gdrive_client_secret")
        .await
        .unwrap_or_default();
    let sync_interval = gdrive::get_setting(&state.db, "gdrive_sync_interval")
        .await
        .unwrap_or_else(|| "Off".into());
    let recovery_password = gdrive::get_setting(&state.db, "recovery_password")
        .await
        .unwrap_or_else(|| "RESTORE-CRM".into());

    Json(json!({
        "success": true,
        "client_id": client_id,
        "client_secret": client_secret,
        "sync_interval": sync_interval,
        "recovery_password": recovery_password
    }))
}

pub async fn gdrive_status(State(state): State<SharedState>) -> impl IntoResponse {
    let client_id = gdrive::get_setting(&state.db, "gdrive_client_id").await;
    let client_secret = gdrive::get_setting(&state.db, "gdrive_client_secret").await;
    let refresh_token = gdrive::get_setting(&state.db, "gdrive_refresh_token").await;
    let file_id = gdrive::get_setting(&state.db, "gdrive_file_id").await;
    let last_sync = gdrive::get_setting(&state.db, "gdrive_last_sync")
        .await
        .unwrap_or_else(|| "Никогда".into());
    let last_backup = gdrive::get_setting(&state.db, "gdrive_last_backup")
        .await
        .unwrap_or_else(|| "Никогда".into());
    let email = gdrive::get_setting(&state.db, "gdrive_email")
        .await
        .unwrap_or_default();

    let connected = client_id.is_some() && client_secret.is_some() && refresh_token.is_some();
    if !connected {
        return Json(json!({
            "success": true,
            "connected": false,
            "authenticated": false,
            "email": "",
            "last_sync": last_sync,
            "last_backup": last_backup,
            "link": ""
        }));
    }

    let link = file_id
        .map(|fid| format!("https://drive.google.com/file/d/{}/view?usp=sharing", fid))
        .unwrap_or_default();

    Json(json!({
        "success": true,
        "connected": true,
        "authenticated": true,
        "email": email,
        "last_sync": last_sync,
        "last_backup": last_backup,
        "link": link
    }))
}

fn build_redirect_uri(headers: &HeaderMap) -> String {
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get("host"))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("localhost:5000");
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_else(|| {
            if host.starts_with("127.0.0.1") || host.starts_with("localhost") {
                "http"
            } else {
                "https"
            }
        });
    format!("{}://{}/api/gdrive/oauth-callback", proto, host)
}

pub async fn gdrive_auth_url(
    State(state): State<SharedState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let Some(client_id) = gdrive::get_setting(&state.db, "gdrive_client_id").await else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Сначала введите Google Client ID в настройках" })),
        );
    };

    let redirect_uri = build_redirect_uri(&headers);
    let scopes = "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email";
    let auth_url = format!(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri={}&response_type=code&scope={}&access_type=offline&prompt=consent",
        urlencoding::encode(&client_id),
        urlencoding::encode(&redirect_uri),
        urlencoding::encode(scopes)
    );

    (StatusCode::OK, Json(json!({ "success": true, "url": auth_url })))
}

#[derive(Debug, Deserialize)]
pub struct OAuthCallbackQuery {
    pub code: Option<String>,
}

pub async fn gdrive_oauth_callback(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Query(q): Query<OAuthCallbackQuery>,
) -> impl IntoResponse {
    let Some(code) = q.code.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return (StatusCode::BAD_REQUEST, Html("Ошибка: Не удалось получить код авторизации от Google.".to_string()));
    };

    let client_id = gdrive::get_setting(&state.db, "gdrive_client_id")
        .await
        .unwrap_or_default();
    let client_secret = gdrive::get_setting(&state.db, "gdrive_client_secret")
        .await
        .unwrap_or_default();
    if client_id.is_empty() || client_secret.is_empty() {
        return (StatusCode::BAD_REQUEST, Html("Ошибка: Google Client ID и Secret не найдены в базе.".to_string()));
    }

    let redirect_uri = build_redirect_uri(&headers);
    let client = reqwest::Client::new();
    let body = format!(
        "client_id={}&client_secret={}&code={}&grant_type=authorization_code&redirect_uri={}",
        urlencoding::encode(&client_id),
        urlencoding::encode(&client_secret),
        urlencoding::encode(code),
        urlencoding::encode(&redirect_uri),
    );

    let resp = match client
        .post("https://oauth2.googleapis.com/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, Html(format!("Ошибка при обмене токенами: {}", e))),
    };

    let Ok(token_data) = resp.json::<Value>().await else {
        return (StatusCode::INTERNAL_SERVER_ERROR, Html("Некорректный ответ OAuth от Google".to_string()));
    };
    let Some(access_token) = token_data["access_token"].as_str() else {
        return (StatusCode::BAD_REQUEST, Html(format!("Google OAuth ошибка: {}", token_data)));
    };
    if let Some(refresh_token) = token_data["refresh_token"].as_str() {
        gdrive::set_setting(&state.db, "gdrive_refresh_token", refresh_token).await;
    }

    let mut email = "Пользователь Google".to_string();
    if let Ok(u_resp) = client
        .get("https://www.googleapis.com/oauth2/v3/userinfo")
        .bearer_auth(access_token)
        .send()
        .await
    {
        if let Ok(u_json) = u_resp.json::<Value>().await {
            if let Some(em) = u_json["email"].as_str() {
                email = em.to_string();
            }
        }
    }
    gdrive::set_setting(&state.db, "gdrive_email", &email).await;
    gdrive::trigger_report_upload_silent(state.db.clone());

    (
        StatusCode::OK,
        Html(r#"<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><title>Авторизация успешна</title></head><body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center;"><div><h2 style="color:#00e676;">✅ Google Диск успешно подключён!</h2><p>Можете закрыть эту вкладку и вернуться в Easy CRM.</p></div></body></html>"#.to_string()),
    )
}

pub async fn gdrive_backups(State(state): State<SharedState>) -> impl IntoResponse {
    let last_backup = gdrive::get_setting(&state.db, "gdrive_last_backup")
        .await
        .unwrap_or_else(|| "Никогда".into());
    let has_creds = gdrive::get_setting(&state.db, "gdrive_refresh_token").await.is_some();
    if !has_creds {
        return (
            StatusCode::OK,
            Json(json!({ "success": true, "backups": [], "last_backup": last_backup, "configured": false })),
        );
    }

    match gdrive::list_backups(&state.db).await {
        Ok(files) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "backups": files,
                "last_backup": last_backup,
                "configured": true
            })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка загрузки списка резервных копий: {}", e) })),
        ),
    }
}

pub async fn gdrive_backup_now(State(state): State<SharedState>) -> impl IntoResponse {
    match gdrive::run_gdrive_backup(&state.db).await {
        Ok(filename) => {
            let _ = sqlx::query(
                "INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at) VALUES ('backup_create', 'Создана резервная копия БД', $1, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')",
            )
            .bind(format!("Резервная копия '{}' выгружена на Google Диск", filename))
            .execute(&state.db)
            .await;

            let last_backup = gdrive::get_setting(&state.db, "gdrive_last_backup")
                .await
                .unwrap_or_else(|| "Только что".into());
            (
                StatusCode::OK,
                Json(json!({
                    "success": true,
                    "message": "Резервная копия успешно создана и сохранена на Google Диск.",
                    "last_backup": last_backup
                })),
            )
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка резервного копирования: {}", e) })),
        ),
    }
}

pub async fn gdrive_sync(State(state): State<SharedState>) -> impl IntoResponse {
    match gdrive::upload_report_to_gdrive(&state.db).await {
        Ok(file_id) => {
            let link = format!("https://drive.google.com/file/d/{}/view?usp=sharing", file_id);
            Json(json!({ "success": true, "link": link, "message": "Синхронизация отчета завершена" }))
        }
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка синхронизации: {}", e) })),
    }
}

#[derive(Debug, Deserialize)]
pub struct RestoreBackupRequest {
    pub file_id: Option<String>,
    pub password: Option<String>,
}

pub async fn gdrive_restore(
    State(state): State<SharedState>,
    Json(payload): Json<RestoreBackupRequest>,
) -> impl IntoResponse {
    let file_id = payload.file_id.as_deref().unwrap_or("").trim();
    if file_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Не выбран файл для восстановления" })),
        );
    }

    let expected = gdrive::get_setting(&state.db, "recovery_password")
        .await
        .unwrap_or_else(|| "RESTORE-CRM".into());
    let pw = payload.password.as_deref().unwrap_or("").trim();
    if pw != expected {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "message": "Неверный пароль восстановления!" })),
        );
    }

    match gdrive::restore_backup(&state.db, file_id).await {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({ "success": true, "message": "База данных успешно восстановлена! Страница будет перезагружена." })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка во время восстановления: {}", e) })),
        ),
    }
}

pub async fn telegram_status(State(state): State<SharedState>) -> impl IntoResponse {
    telegram::seed_from_json_if_missing(&state.db).await;
    let cfg = telegram::load_config(&state.db).await;
    let mut is_running = state.tg_running.load(Ordering::Relaxed);
    if !is_running {
        // Also detect if VPS owns an active lease (< 35s)
        if let Some(lease) = gdrive::get_setting(&state.db, "telegram_poller_lease").await {
            if let Some(ts_str) = lease.split('|').nth(1) {
                if let Ok(ts) = ts_str.parse::<i64>() {
                    if chrono::Utc::now().timestamp() - ts < 35 {
                        is_running = true;
                    }
                }
            }
        }
    }

    Json(json!({
        "success": true,
        "is_running": is_running,
        "running": is_running,
        "configured": !cfg.bot_token.is_empty(),
        "bot_token": cfg.bot_token,
        "owner_password": cfg.owner_password,
        "allowed_chat_ids": cfg.allowed_chat_ids,
        "auto_report_time": cfg.auto_report_time,
        "auto_report_enabled": cfg.auto_report_enabled,
        "gemini_api_key": cfg.gemini_api_key
    }))
}

pub async fn telegram_save(
    State(state): State<SharedState>,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    let mut cfg = telegram::load_config(&state.db).await;
    if let Some(v) = payload.get("bot_token").and_then(|x| x.as_str()) {
        cfg.bot_token = v.trim().to_string();
    }
    if let Some(v) = payload.get("owner_password").and_then(|x| x.as_str()) {
        let p = v.trim();
        if !p.is_empty() {
            cfg.owner_password = p.to_string();
        }
    }
    if let Some(v) = payload.get("auto_report_time").and_then(|x| x.as_str()) {
        let t = v.trim();
        if !t.is_empty() {
            cfg.auto_report_time = t.to_string();
        }
    }
    if let Some(v) = payload.get("auto_report_enabled").and_then(|x| x.as_bool()) {
        cfg.auto_report_enabled = v;
    }
    if let Some(v) = payload.get("gemini_api_key").and_then(|x| x.as_str()) {
        cfg.gemini_api_key = v.trim().to_string();
    }

    telegram::save_config(&state.db, &cfg).await;

    if !cfg.bot_token.is_empty() && state.is_server_mode {
        let _ = telegram::ensure_bot_running(state.clone()).await;
    }

    let running = state.tg_running.load(Ordering::Relaxed);
    Json(json!({
        "success": true,
        "message": "Настройки Telegram бота сохранены",
        "is_running": running
    }))
}

pub async fn telegram_start(State(state): State<SharedState>) -> impl IntoResponse {
    let (ok, msg) = telegram::ensure_bot_running(state.clone()).await;
    let running = state.tg_running.load(Ordering::Relaxed);
    Json(json!({
        "success": ok,
        "message": msg,
        "is_running": running
    }))
}

pub async fn save_printer(
    State(state): State<SharedState>,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    let is_desktop_windows = cfg!(target_os = "windows") && !state.is_server_mode;
    let payload_host = payload
        .get("host_name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let effective_host = if is_desktop_windows {
        crate::routes::printers::get_host_name()
    } else {
        payload_host
    };

    if let Some(name) = payload.get("printer_name").and_then(|v| v.as_str()) {
        let clean = name.trim();
        if clean != "easy_crm_network" {
            if !effective_host.is_empty() {
                gdrive::set_setting(
                    &state.db,
                    &crate::routes::printers::host_printer_setting_key(&effective_host),
                    clean,
                )
                .await;
            }
            if payload.get("is_print_server").and_then(|v| v.as_bool()) == Some(true) || effective_host.is_empty() {
                gdrive::set_setting(&state.db, "printer_name", clean).await;
            }
        }
    }
    if let Some(size) = payload.get("label_size").and_then(|v| v.as_str()) {
        gdrive::set_setting(&state.db, "printer_label_size", size).await;
    }
    if let Some(stretch) = payload.get("barcode_stretch").and_then(|v| v.as_bool()) {
        gdrive::set_setting(&state.db, "printer_barcode_stretch", if stretch { "1" } else { "0" }).await;
    }

    if let Some(is_server) = payload.get("is_print_server").and_then(|v| v.as_bool()) {
        if !effective_host.is_empty() {
            gdrive::set_setting(
                &state.db,
                &crate::routes::printers::host_server_enabled_key(&effective_host),
                if is_server { "true" } else { "false" },
            )
            .await;

            let current_primary = gdrive::get_setting(&state.db, crate::routes::printers::PRINT_PRIMARY_HOST_KEY)
                .await
                .unwrap_or_default()
                .trim()
                .to_string();

            if is_server {
                gdrive::set_setting(&state.db, crate::routes::printers::PRINT_PRIMARY_HOST_KEY, &effective_host).await;
            } else if current_primary.eq_ignore_ascii_case(&effective_host) {
                gdrive::set_setting(&state.db, crate::routes::printers::PRINT_PRIMARY_HOST_KEY, "").await;
            }
        }
    }

    let updated_primary = gdrive::get_setting(&state.db, crate::routes::printers::PRINT_PRIMARY_HOST_KEY)
        .await
        .unwrap_or_default();
    let is_this_primary = !effective_host.is_empty()
        && !updated_primary.is_empty()
        && effective_host.eq_ignore_ascii_case(&updated_primary);

    Json(json!({
        "success": true,
        "message": "Настройки принтера сохранены",
        "primary_print_host": updated_primary,
        "is_this_primary_host": is_this_primary
    }))
}
