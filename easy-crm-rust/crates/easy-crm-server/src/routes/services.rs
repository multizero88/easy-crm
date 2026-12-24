use axum::{
    extract::{Path, State},
    response::IntoResponse,
    Json,
};
use serde_json::json;
use crate::state::SharedState;
use easy_crm_core::dto::CreateServiceRequest;
use easy_crm_core::models::Shift;

pub async fn create(
    State(state): State<SharedState>,
    Json(payload): Json<CreateServiceRequest>,
) -> impl IntoResponse {
    let active_shift = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let shift = match active_shift {
        Some(s) => s,
        None => return Json(json!({ "success": false, "message": "Смена не открыта" })),
    };

    let res = sqlx::query(
        r#"
        INSERT INTO services (shift_id, name, amount, payment_method, cashier_name, created_at)
        VALUES ($1, $2, $3, $4, $5, now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(shift.id)
    .bind(&payload.name)
    .bind(payload.amount)
    .bind(&payload.payment_method)
    .bind(shift.opened_by.as_deref().unwrap_or("Кассир"))
    .execute(&state.db)
    .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Услуга добавлена" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}

pub async fn delete(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    let res = sqlx::query("DELETE FROM services WHERE id = $1")
        .bind(id)
        .execute(&state.db)
        .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Услуга удалена" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}
