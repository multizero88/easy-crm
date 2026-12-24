use easy_crm_server::run_server;
use std::net::SocketAddr;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();

    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "easy_crm_server=info,tower_http=info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let db_url = std::env::var("DATABASE_URL").unwrap_or_else(|_| {
        "postgres://easy_crm_user:CHANGE_ME_DB_PASSWORD@127.0.0.1:5432/easy_crm".into()
    });

    let port: u16 = std::env::var("PORT")
        .unwrap_or_else(|_| "5000".into())
        .parse()
        .unwrap_or(5000);

    let static_dir = std::env::var("STATIC_DIR").unwrap_or_else(|_| "./static".into());
    let templates_dir = std::env::var("TEMPLATES_DIR").unwrap_or_else(|_| "./templates".into());
    let version = std::env::var("APP_VERSION").unwrap_or_else(|_| "3.22 (Rust Server)".into());

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("🚀 Easy CRM Rust Server listening on http://{}", addr);

    run_server(&db_url, listener, templates_dir, static_dir, version).await?;
    Ok(())
}
