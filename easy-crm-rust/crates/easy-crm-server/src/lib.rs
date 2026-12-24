pub mod gdrive;
pub mod mcp;
pub mod pdf;
pub mod routes;
pub mod state;
pub mod telegram;

use sqlx::postgres::PgPoolOptions;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::RwLock;
use tower_http::compression::CompressionLayer;
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;

pub use state::AppState;

pub async fn run_server(
    db_url: &str,
    listener: tokio::net::TcpListener,
    templates_dir: String,
    static_dir: String,
    version: String,
) -> anyhow::Result<()> {
    tracing::info!("Connecting to PostgreSQL database: {}...", db_url);
    let pool = PgPoolOptions::new()
        .max_connections(15)
        .connect(db_url)
        .await?;
    tracing::info!("Connected to PostgreSQL successfully!");

    let is_server_mode = version.contains("Server") || !version.contains("Desktop");

    let app_state = Arc::new(AppState {
        db: pool,
        version,
        templates_dir: templates_dir.clone(),
        static_dir: static_dir.clone(),
        owner_sessions: Arc::new(RwLock::new(HashSet::new())),
        is_server_mode,
        tg_running: Arc::new(AtomicBool::new(false)),
        mcp_sse_running: Arc::new(AtomicBool::new(false)),
        gemini_histories: Arc::new(RwLock::new(HashMap::new())),
    });

    telegram::spawn_background_worker(app_state.clone());
    gdrive::spawn_sync_loop(app_state.clone());
    routes::printers::spawn_background_print_worker(app_state.clone());

    let app = routes::create_router(app_state)
        .nest_service("/static", ServeDir::new(&static_dir))
        .layer(CorsLayer::permissive())
        .layer(CompressionLayer::new());

    axum::serve(listener, app).await?;
    Ok(())
}
