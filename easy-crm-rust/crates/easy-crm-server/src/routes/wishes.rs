use axum::{
    extract::{Path, State},
    response::IntoResponse,
    Json,
};
use serde_json::json;
use crate::state::SharedState;
use easy_crm_core::dto::CreateWishRequest;
use easy_crm_core::models::{Shift, Wish};

pub async fn list(State(state): State<SharedState>) -> impl IntoResponse {
    let wishes = sqlx::query_as::<_, Wish>(
        "SELECT * FROM wishes ORDER BY id DESC LIMIT 100"
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    Json(json!({ "success": true, "wishes": wishes }))
}

pub async fn create(
    State(state): State<SharedState>,
    Json(payload): Json<CreateWishRequest>,
) -> impl IntoResponse {
    let active_shift = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let cashier_name = active_shift.and_then(|s| s.opened_by).unwrap_or_else(|| "Кассир".into());

    let res = sqlx::query(
        r#"
        INSERT INTO wishes (item_name, cashier_name, requested_at)
        VALUES ($1, $2, now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(&payload.item_name)
    .bind(&cashier_name)
    .execute(&state.db)
    .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Пожелание клиента записано" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}

pub async fn delete(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    let res = sqlx::query("DELETE FROM wishes WHERE id = $1")
        .bind(id)
        .execute(&state.db)
        .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Пожелание удалено" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}
