use axum::{
    extract::{Path, State},
    response::IntoResponse,
    Json,
};
use serde_json::json;
use crate::state::SharedState;

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct PurchaseWithProduct {
    pub id: i32,
    pub product_id: Option<i32>,
    pub product_name: Option<String>,
    pub quantity: i32,
    pub purchase_price: rust_decimal::Decimal,
    pub supplier: Option<String>,
    pub status: Option<String>,
    pub purchase_date: Option<chrono::NaiveDateTime>,
}

pub async fn list(State(state): State<SharedState>) -> impl IntoResponse {
    let rows = sqlx::query_as::<_, PurchaseWithProduct>(
        r#"
        SELECT p.id, p.product_id, COALESCE(pr.name, '[Удаленный товар (ID ' || p.product_id || ')]') as product_name,
               p.quantity, p.purchase_price, p.supplier, p.status, p.purchase_date
        FROM purchases p
        LEFT JOIN products pr ON p.product_id = pr.id
        ORDER BY p.purchase_date DESC
        LIMIT 500
        "#
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    Json(rows)
}

pub async fn pay_debt(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    let res = sqlx::query(
        "UPDATE purchases SET status = 'paid' WHERE id = $1 AND status = 'debt'"
    )
    .bind(id)
    .execute(&state.db)
    .await;

    match res {
        Ok(r) if r.rows_affected() > 0 => {
            let _ = sqlx::query(
                r#"
                INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
                VALUES ('purchase_pay_debt', 'Оплата долга поставщику', $1, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
                "#
            )
            .bind(format!("Закупка #{} | Долг закрыт", id))
            .execute(&state.db)
            .await;

            Json(json!({ "success": true, "message": "Долг перед поставщиком успешно закрыт" }))
        }
        Ok(_) => Json(json!({ "success": true, "message": "Запись уже оплачена" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}
