use axum::{
    extract::{Path, State},
    response::IntoResponse,
    Json,
};
use serde_json::json;
use crate::state::SharedState;
use easy_crm_core::dto::CreateExpenseRequest;
use easy_crm_core::models::{Expense, Shift};

pub async fn list(State(state): State<SharedState>) -> impl IntoResponse {
    let expenses = sqlx::query_as::<_, Expense>(
        "SELECT * FROM expenses ORDER BY id DESC LIMIT 100"
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    Json(expenses)
}

pub async fn create(
    State(state): State<SharedState>,
    Json(payload): Json<CreateExpenseRequest>,
) -> impl IntoResponse {
    let active_shift = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let (shift_id, cashier_name) = match active_shift {
        Some(s) => (Some(s.id), s.opened_by),
        None => (None, None),
    };

    let res = sqlx::query(
        r#"
        INSERT INTO expenses (amount, category, description, shift_id, cashier_name, expense_date)
        VALUES ($1, $2, $3, $4, $5, now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(payload.amount)
    .bind(&payload.category)
    .bind(&payload.description)
    .bind(shift_id)
    .bind(cashier_name.as_deref().unwrap_or("Кассир"))
    .execute(&state.db)
    .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Расход успешно сохранен" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}

pub async fn delete(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    let res = sqlx::query("DELETE FROM expenses WHERE id = $1")
        .bind(id)
        .execute(&state.db)
        .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Расход удален" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}
