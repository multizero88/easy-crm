use sqlx::PgPool;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::RwLock;

#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub version: String,
    pub templates_dir: String,
    pub static_dir: String,
    pub owner_sessions: Arc<RwLock<HashSet<String>>>,
    pub is_server_mode: bool,
    pub tg_running: Arc<AtomicBool>,
    pub mcp_sse_running: Arc<AtomicBool>,
    pub gemini_histories: Arc<RwLock<HashMap<i64, Vec<serde_json::Value>>>>,
}

pub type SharedState = Arc<AppState>;
