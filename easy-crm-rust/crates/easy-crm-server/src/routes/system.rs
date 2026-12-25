use axum::{
    extract::{Query, State},
    response::{Html, IntoResponse},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::RwLock;
use crate::state::SharedState;

static LATEST_RELEASE_CACHE: RwLock<Option<(std::time::Instant, GitHubReleaseInfo)>> = RwLock::const_new(None);
static UPDATE_PROGRESS: RwLock<UpdateProgressState> = RwLock::const_new(UpdateProgressState::new());
static CANCEL_DOWNLOAD: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GitHubReleaseInfo {
    pub tag: String,
    pub name: String,
    pub download_url: String,
    pub size: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct UpdateProgressState {
    pub status: String, // "idle", "downloading", "completed", "error", "cancelled"
    pub percent: u32,
    pub bytes_downloaded: u64,
    pub total_bytes: u64,
    pub downloaded_mb: String,
    pub total_mb: String,
    pub error: Option<String>,
}

impl UpdateProgressState {
    pub const fn new() -> Self {
        Self {
            status: String::new(),
            percent: 0,
            bytes_downloaded: 0,
            total_bytes: 0,
            downloaded_mb: String::new(),
            total_mb: String::new(),
            error: None,
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct VersionQuery {
    pub force: Option<String>,
}

async fn fetch_latest_release(force: bool) -> Option<GitHubReleaseInfo> {
    if !force {
        let cache = LATEST_RELEASE_CACHE.read().await;
        if let Some((instant, ref info)) = *cache {
            if instant.elapsed().as_secs() < 60 {
                return Some(info.clone());
            }
        }
    }

    let client = match reqwest::Client::builder()
        .user_agent("EasyCRM-Desktop/3.23")
        .timeout(std::time::Duration::from_secs(6))
        .build()
    {
        Ok(c) => c,
        Err(_) => return None,
    };

    let mut gh_info: Option<GitHubReleaseInfo> = None;
    if let Ok(resp) = client
        .get("https://api.github.com/repos/multizero88/easy-crm/releases/latest")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(json_val) = resp.json::<serde_json::Value>().await {
                let tag = json_val["tag_name"]
                    .as_str()
                    .unwrap_or("")
                    .trim_start_matches('v')
                    .to_string();
                let name = json_val["name"].as_str().unwrap_or(&tag).to_string();
                let mut download_url = String::new();
                let mut size = 0u64;

                if let Some(assets) = json_val["assets"].as_array() {
                    for preferred in ["easy-crm-desktop.exe", "easy-crm.exe"] {
                        if let Some(a) = assets.iter().find(|a| a["name"].as_str() == Some(preferred)) {
                            download_url = a["browser_download_url"].as_str().unwrap_or("").to_string();
                            size = a["size"].as_u64().unwrap_or(0);
                            break;
                        }
                    }
                }
                if !tag.is_empty() && !download_url.is_empty() {
                    gh_info = Some(GitHubReleaseInfo { tag, name, download_url, size });
                }
            }
        } else {
            tracing::warn!("GitHub Releases returned {}, falling back to VPS updater", resp.status());
        }
    }

    // Fallback to VPS version endpoint when GitHub API hits 403 rate limit or times out
    let info = match gh_info {
        Some(v) => v,
        None => {
            let vps_resp = client
                .get("http://89.124.92.53/updates/version.txt")
                .send()
                .await
                .ok()?;
            if !vps_resp.status().is_success() {
                return None;
            }
            let tag = vps_resp.text().await.ok()?.trim().trim_start_matches('v').to_string();
            if tag.is_empty() {
                return None;
            }
            GitHubReleaseInfo {
                tag: tag.clone(),
                name: format!("Easy CRM v{}", tag),
                download_url: "http://89.124.92.53/easy-crm-desktop.exe".to_string(),
                size: 26 * 1024 * 1024,
            }
        }
    };

    let mut cache = LATEST_RELEASE_CACHE.write().await;
    *cache = Some((std::time::Instant::now(), info.clone()));

    Some(info)
}

fn is_version_newer(remote: &str, current: &str) -> bool {
    let clean_rem = remote.trim_start_matches('v').trim();
    let clean_cur = current.trim_start_matches('v').trim();
    if clean_rem == clean_cur {
        return false;
    }
    if let (Ok(r), Ok(c)) = (clean_rem.parse::<f64>(), clean_cur.parse::<f64>()) {
        return r > c;
    }
    let rem_parts: Vec<u32> = clean_rem.split('.').filter_map(|s| s.parse().ok()).collect();
    let cur_parts: Vec<u32> = clean_cur.split('.').filter_map(|s| s.parse().ok()).collect();
    if !rem_parts.is_empty() && !cur_parts.is_empty() {
        for (r, c) in rem_parts.iter().zip(cur_parts.iter()) {
            if r > c { return true; }
            if r < c { return false; }
        }
        return rem_parts.len() > cur_parts.len();
    }
    clean_rem != clean_cur
}

pub async fn version(
    State(state): State<SharedState>,
    Query(query): Query<VersionQuery>,
) -> impl IntoResponse {
    let clean_ver = state.version.split_whitespace().next().unwrap_or("3.23");
    let is_server_mode = state.version.contains("Server");
    let force = query.force.as_deref() == Some("1");

    let latest_opt = fetch_latest_release(force).await;

    let (remote_ver, update_available, dl_url) = match latest_opt {
        Some(rel) => {
            let newer = is_version_newer(&rel.tag, clean_ver);
            (rel.tag, newer, rel.download_url)
        }
        None => (clean_ver.to_string(), false, String::new()),
    };

    Json(json!({
        "success": true,
        "version": clean_ver,
        "current_version": clean_ver,
        "remote_version": remote_ver,
        "update_available": update_available,
        "download_url": dl_url,
        "is_frozen": !is_server_mode,
        "server_mode": is_server_mode,
        "platform": "windows",
        "engine": "Rust (Axum 0.7 + Tokio + SQLx)",
        "db": "PostgreSQL 16",
        "performance": "Sub-millisecond latency"
    }))
}

pub async fn update_start(State(_state): State<SharedState>) -> impl IntoResponse {
    let release_info = match fetch_latest_release(false).await {
        Some(r) => r,
        None => {
            return Json(json!({
                "success": false,
                "message": "Не удалось получить информацию о последнем релизе на GitHub"
            }));
        }
    };

    let mut prog = UPDATE_PROGRESS.write().await;
    if prog.status == "downloading" {
        return Json(json!({ "success": true, "message": "Загрузка уже выполняется" }));
    }

    prog.status = "downloading".to_string();
    prog.percent = 0;
    prog.bytes_downloaded = 0;
    prog.total_bytes = release_info.size;
    prog.downloaded_mb = "0,0".to_string();
    prog.total_mb = format!("{:.1}", release_info.size as f64 / (1024.0 * 1024.0)).replace('.', ",");
    prog.error = None;
    CANCEL_DOWNLOAD.store(false, Ordering::SeqCst);

    let url = release_info.download_url.clone();
    let total_expected = release_info.size;

    tokio::spawn(async move {
        let temp_path = std::env::temp_dir().join("easy-crm-desktop-update.tmp");
        let client = match reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(120))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                let mut p = UPDATE_PROGRESS.write().await;
                p.status = "error".to_string();
                p.error = Some(format!("Ошибка инициализации HTTP клиента: {}", e));
                return;
            }
        };

        let mut resp = match client.get(&url).send().await {
            Ok(r) => r,
            Err(e) => {
                let mut p = UPDATE_PROGRESS.write().await;
                p.status = "error".to_string();
                p.error = Some(format!("Ошибка соединения с GitHub: {}", e));
                return;
            }
        };

        if !resp.status().is_success() {
            let mut p = UPDATE_PROGRESS.write().await;
            p.status = "error".to_string();
            p.error = Some(format!("HTTP ошибка скачивания: {}", resp.status()));
            return;
        }

        let mut file = match tokio::fs::File::create(&temp_path).await {
            Ok(f) => f,
            Err(e) => {
                let mut p = UPDATE_PROGRESS.write().await;
                p.status = "error".to_string();
                p.error = Some(format!("Ошибка создания временного файла: {}", e));
                return;
            }
        };

        let mut downloaded: u64 = 0;
        let total = if total_expected > 0 {
            total_expected
        } else {
            resp.content_length().unwrap_or(22 * 1024 * 1024)
        };

        use tokio::io::AsyncWriteExt;
        while let Some(chunk_res) = resp.chunk().await.transpose() {
            if CANCEL_DOWNLOAD.load(Ordering::SeqCst) {
                let mut p = UPDATE_PROGRESS.write().await;
                p.status = "cancelled".to_string();
                let _ = tokio::fs::remove_file(&temp_path).await;
                return;
            }

            let chunk = match chunk_res {
                Ok(c) => c,
                Err(e) => {
                    let mut p = UPDATE_PROGRESS.write().await;
                    p.status = "error".to_string();
                    p.error = Some(format!("Ошибка загрузки потока: {}", e));
                    let _ = tokio::fs::remove_file(&temp_path).await;
                    return;
                }
            };

            if let Err(e) = file.write_all(&chunk).await {
                let mut p = UPDATE_PROGRESS.write().await;
                p.status = "error".to_string();
                p.error = Some(format!("Ошибка записи на диск: {}", e));
                let _ = tokio::fs::remove_file(&temp_path).await;
                return;
            }

            downloaded += chunk.len() as u64;
            let percent = if total > 0 {
                std::cmp::min(100, ((downloaded as f64 / total as f64) * 100.0) as u32)
            } else {
                50
            };

            let mut p = UPDATE_PROGRESS.write().await;
            p.bytes_downloaded = downloaded;
            p.total_bytes = total;
            p.percent = percent;
            p.downloaded_mb = format!("{:.1}", downloaded as f64 / (1024.0 * 1024.0)).replace('.', ",");
            p.total_mb = format!("{:.1}", total as f64 / (1024.0 * 1024.0)).replace('.', ",");
        }

        let _ = file.flush().await;

        let mut p = UPDATE_PROGRESS.write().await;
        p.status = "completed".to_string();
        p.percent = 100;
        p.downloaded_mb = p.total_mb.clone();
        tracing::info!("Update successfully downloaded to {:?}", temp_path);
    });

    Json(json!({ "success": true, "message": "Загрузка обновления начата" }))
}

pub async fn update_progress() -> impl IntoResponse {
    let prog = UPDATE_PROGRESS.read().await;
    Json(json!({
        "status": if prog.status.is_empty() { "idle" } else { &prog.status },
        "percent": prog.percent,
        "bytes_downloaded": prog.bytes_downloaded,
        "total_bytes": prog.total_bytes,
        "downloaded_mb": prog.downloaded_mb,
        "total_mb": prog.total_mb,
        "error": prog.error
    }))
}

pub async fn update_cancel() -> impl IntoResponse {
    CANCEL_DOWNLOAD.store(true, Ordering::SeqCst);
    let mut p = UPDATE_PROGRESS.write().await;
    p.status = "cancelled".to_string();
    Json(json!({ "success": true, "message": "Загрузка отменена" }))
}

pub async fn update_install() -> impl IntoResponse {
    let prog = UPDATE_PROGRESS.read().await;
    if prog.status != "completed" {
        return Json(json!({
            "success": false,
            "message": "Обновление еще не завершено или произошла ошибка"
        }));
    }

    let temp_update = std::env::temp_dir().join("easy-crm-desktop-update.tmp");
    if !temp_update.exists() {
        return Json(json!({
            "success": false,
            "message": "Временный файл обновления не найден"
        }));
    }

    #[cfg(target_os = "windows")]
    {
        let current_exe = match std::env::current_exe() {
            Ok(p) => p,
            Err(e) => return Json(json!({ "success": false, "message": format!("Не удалось определить путь к exe: {}", e) })),
        };

        let exe_filename = current_exe
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("easy-crm-desktop.exe");
        let bat_path = std::env::temp_dir().join("easy_crm_updater.bat");
        let bat_content = format!(
            r#"@echo off
chcp 65001 > nul
ping -n 3 127.0.0.1 > nul
taskkill /F /IM "{}" > nul 2>&1
ping -n 2 127.0.0.1 > nul
copy /Y "{}" "{}" > nul 2>&1
if errorlevel 1 (
    ping -n 3 127.0.0.1 > nul
    copy /Y "{}" "{}" > nul 2>&1
)
del "{}" > nul 2>&1
start "" "{}"
del "%~f0" > nul 2>&1
exit
"#,
            exe_filename,
            temp_update.to_string_lossy(),
            current_exe.to_string_lossy(),
            temp_update.to_string_lossy(),
            current_exe.to_string_lossy(),
            temp_update.to_string_lossy(),
            current_exe.to_string_lossy()
        );

        if let Err(e) = std::fs::write(&bat_path, bat_content) {
            return Json(json!({ "success": false, "message": format!("Ошибка записи скрипта обновления: {}", e) }));
        }

        // Spawn updater bat in background detached
        let _ = std::process::Command::new("cmd.exe")
            .args(["/C", &bat_path.to_string_lossy()])
            .spawn();

        tokio::spawn(async {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            std::process::exit(0);
        });

        Json(json!({ "success": true, "message": "Обновление устанавливается, перезапуск программы..." }))
    }

    #[cfg(not(target_os = "windows"))]
    {
        Json(json!({ "success": false, "message": "Автообновление доступно только для Windows" }))
    }
}

pub async fn download_apk() -> impl IntoResponse {
    let fallback = "https://github.com/multizero88/easy-crm/releases/latest/download/easy-crm-owner.apk";
    axum::response::Redirect::temporary(fallback)
}

pub async fn index(State(state): State<SharedState>) -> impl IntoResponse {
    let index_path = Path::new(&state.templates_dir).join("index.html");
    let clean_ver = state.version.split_whitespace().next().unwrap_or("3.23");

    match tokio::fs::read_to_string(&index_path).await {
        Ok(content) => {
            let html = content
                .replace("{{ app_version }}", clean_ver)
                .replace("{{app_version}}", clean_ver)
                .replace("{{ version }}", clean_ver)
                .replace("{{version}}", clean_ver);
            Html(html).into_response()
        }
        Err(e) => {
            Html(format!("<h1>Easy CRM Rust Server</h1><p>Error reading template: {}</p>", e)).into_response()
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct FilePathRequest {
    #[serde(default)]
    pub filepath: String,
}

pub async fn open_file(Json(payload): Json<FilePathRequest>) -> impl IntoResponse {
    let fp = payload.filepath.trim().to_string();
    if fp.is_empty() || !Path::new(&fp).exists() {
        return (
            axum::http::StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": "Файл не найден на диске" })),
        );
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let launched = std::process::Command::new("cmd.exe")
            .args(["/C", "start", "", &fp])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
        if launched.is_err() {
            let _ = std::process::Command::new("explorer.exe")
                .args([&format!("/select,{}", fp)])
                .spawn();
        }
        return (axum::http::StatusCode::OK, Json(json!({ "success": true })));
    }

    #[cfg(not(target_os = "windows"))]
    {
        (
            axum::http::StatusCode::OK,
            Json(json!({ "success": true, "message": "Файл сформирован на сервере" })),
        )
    }
}

pub async fn open_folder(Json(payload): Json<FilePathRequest>) -> impl IntoResponse {
    let fp = payload.filepath.trim().to_string();
    if fp.is_empty() {
        return (
            axum::http::StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": "Папка или файл не найдены" })),
        );
    }

    #[cfg(target_os = "windows")]
    {
        let p = Path::new(&fp);
        if p.exists() {
            let _ = std::process::Command::new("explorer.exe")
                .arg(format!("/select,{}", fp))
                .spawn();
            return (axum::http::StatusCode::OK, Json(json!({ "success": true })));
        } else if let Some(parent) = p.parent() {
            if parent.exists() {
                let _ = std::process::Command::new("explorer.exe")
                    .arg(parent.as_os_str())
                    .spawn();
                return (axum::http::StatusCode::OK, Json(json!({ "success": true })));
            }
        }
        return (
            axum::http::StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": "Папка или файл не найдены" })),
        );
    }

    #[cfg(not(target_os = "windows"))]
    {
        (
            axum::http::StatusCode::OK,
            Json(json!({ "success": true, "message": "Открытие проводника доступно только на Windows" })),
        )
    }
}

pub async fn app_shutdown(State(state): State<SharedState>) -> impl IntoResponse {
    if state.is_server_mode {
        return (
            axum::http::StatusCode::FORBIDDEN,
            Json(json!({
                "success": false,
                "message": "Выключение веб-сервера из браузера запрещено"
            })),
        );
    }

    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        std::process::exit(0);
    });

    (
        axum::http::StatusCode::OK,
        Json(json!({
            "success": true,
            "message": "Приложение успешно выключено. Вы можете закрыть эту вкладку."
        })),
    )
}
