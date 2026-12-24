use axum::{
    extract::State,
    response::IntoResponse,
    Json,
};
use rust_decimal::Decimal;
use serde_json::json;
use crate::state::SharedState;
use easy_crm_core::dto::{CloseShiftRequest, OpenShiftRequest};
use easy_crm_core::models::{Expense, Service, Shift};

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct SaleItemRow {
    pub id: i32,
    pub product_id: Option<i32>,
    pub product_name: Option<String>,
    pub barcode: Option<String>,
    pub quantity: i32,
    pub price_original: Decimal,
    pub discount_percent: Decimal,
    pub price_final: Decimal,
    pub cost_price: Option<Decimal>,
    pub payment_method: Option<String>,
    pub mix_cash: Option<Decimal>,
    pub mix_card: Option<Decimal>,
    pub sold_at: Option<chrono::NaiveDateTime>,
    pub current_stock: Option<i32>,
    pub receipt_id: Option<String>,
}

pub async fn active(State(state): State<SharedState>) -> impl IntoResponse {
    let shift = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    Json(json!({
        "success": true,
        "shift": shift
    }))
}

async fn compute_shift_totals(db: &sqlx::PgPool, shift_id: i32, cash_start: Decimal) -> serde_json::Value {
    let cash_sales = sqlx::query_scalar::<_, Option<Decimal>>(
        "SELECT SUM(price_final * quantity) FROM sales WHERE shift_id = $1 AND payment_method = 'cash'"
    )
    .bind(shift_id)
    .fetch_one(db)
    .await
    .unwrap_or(None)
    .unwrap_or(Decimal::ZERO);

    let card_sales = sqlx::query_scalar::<_, Option<Decimal>>(
        "SELECT SUM(price_final * quantity) FROM sales WHERE shift_id = $1 AND payment_method = 'card'"
    )
    .bind(shift_id)
    .fetch_one(db)
    .await
    .unwrap_or(None)
    .unwrap_or(Decimal::ZERO);

    let transfer_sales = sqlx::query_scalar::<_, Option<Decimal>>(
        "SELECT SUM(price_final * quantity) FROM sales WHERE shift_id = $1 AND payment_method = 'transfer'"
    )
    .bind(shift_id)
    .fetch_one(db)
    .await
    .unwrap_or(None)
    .unwrap_or(Decimal::ZERO);

    let mix_cash = sqlx::query_scalar::<_, Option<Decimal>>(
        "SELECT SUM(mix_cash) FROM sales WHERE shift_id = $1 AND payment_method = 'mix'"
    )
    .bind(shift_id)
    .fetch_one(db)
    .await
    .unwrap_or(None)
    .unwrap_or(Decimal::ZERO);

    let mix_card = sqlx::query_scalar::<_, Option<Decimal>>(
        "SELECT SUM(mix_card) FROM sales WHERE shift_id = $1 AND payment_method = 'mix'"
    )
    .bind(shift_id)
    .fetch_one(db)
    .await
    .unwrap_or(None)
    .unwrap_or(Decimal::ZERO);

    let service_rows = sqlx::query_as::<_, (Option<String>, Option<Decimal>)>(
        "SELECT payment_method, SUM(amount) FROM services WHERE shift_id = $1 GROUP BY payment_method"
    )
    .bind(shift_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let mut services_cash = Decimal::ZERO;
    let mut services_card = Decimal::ZERO;
    let mut services_transfer = Decimal::ZERO;

    for (method_opt, total_opt) in service_rows {
        let total = total_opt.unwrap_or(Decimal::ZERO);
        match method_opt.as_deref() {
            Some("card") => services_card += total,
            Some("transfer") => services_transfer += total,
            _ => services_cash += total,
        }
    }
    let services_sum = services_cash + services_card + services_transfer;

    let expenses_sum = sqlx::query_scalar::<_, Option<Decimal>>(
        "SELECT SUM(amount) FROM expenses WHERE shift_id = $1"
    )
    .bind(shift_id)
    .fetch_one(db)
    .await
    .unwrap_or(None)
    .unwrap_or(Decimal::ZERO);

    let total_cash_sales = cash_sales + mix_cash;
    let total_card_sales = card_sales + mix_card;
    let total_sales = total_cash_sales + total_card_sales + transfer_sales;
    let gross_revenue = total_sales + services_sum;
    let net_revenue = gross_revenue - expenses_sum;
    let expected_cash = cash_start + total_cash_sales + services_cash - expenses_sum;

    json!({
        "shift_id": shift_id,
        "cash_start": cash_start,
        "cash_actual": total_cash_sales,
        "card_actual": total_card_sales,
        "transfer_actual": transfer_sales,
        "services_cash": services_cash,
        "services_card": services_card,
        "services_transfer": services_transfer,
        "expenses_total": expenses_sum,
        "expected_cash": expected_cash,
        "cash_sales": total_cash_sales,
        "card_sales": total_card_sales,
        "services_sum": services_sum,
        "expenses_sum": expenses_sum,
        "total_sales": total_sales,
        "gross_revenue": gross_revenue,
        "net_revenue": net_revenue
    })
}

pub async fn open(
    State(state): State<SharedState>,
    Json(payload): Json<OpenShiftRequest>,
) -> impl IntoResponse {
    let existing = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts WHERE status = 'open' LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    if let Some(s) = existing {
        return Json(json!({
            "success": false,
            "message": format!("Смена #{} уже открыта!", s.id)
        }));
    }

    let cashier = payload.cashier_name.as_deref().unwrap_or("Кассир");

    let row = sqlx::query_as::<_, Shift>(
        r#"
        INSERT INTO shifts (opened_at, opened_by, cash_start, status)
        VALUES (now() AT TIME ZONE 'Asia/Tashkent', $1, $2, 'open')
        RETURNING *
        "#
    )
    .bind(cashier)
    .bind(payload.cash_start)
    .fetch_one(&state.db)
    .await;

    match row {
        Ok(s) => {
            let _ = sqlx::query(
                r#"
                INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
                VALUES ('shift_open', $1, $2, $3, now() AT TIME ZONE 'Asia/Tashkent')
                "#
            )
            .bind(format!("Открытие смены #{}", s.id))
            .bind(format!("Начальная касса: {} сум | Кассир: {}", payload.cash_start, cashier))
            .bind(cashier)
            .execute(&state.db)
            .await;

            Json(json!({
                "success": true,
                "message": format!("Смена #{} успешно открыта", s.id),
                "shift": s
            }))
        }
        Err(e) => Json(json!({
            "success": false,
            "message": format!("Ошибка открытия смены: {}", e)
        })),
    }
}

pub async fn close(
    State(state): State<SharedState>,
    Json(payload): Json<CloseShiftRequest>,
) -> impl IntoResponse {
    let active_shift = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let shift = match active_shift {
        Some(s) => s,
        None => return Json(json!({ "success": false, "message": "Нет активной открытой смены" })),
    };

    let cash_start = shift.cash_start.unwrap_or(Decimal::ZERO);
    let mut report = compute_shift_totals(&state.db, shift.id, cash_start).await;

    let cash_end = payload.cash_end.unwrap_or(Decimal::ZERO);
    let expected_cash = report["expected_cash"]
        .as_f64()
        .and_then(Decimal::from_f64_retain)
        .unwrap_or(Decimal::ZERO);
    let discrepancy = cash_end - expected_cash;

    let calc_cash_in = report["cash_sales"].as_f64().unwrap_or(0.0)
        + report["services_cash"].as_f64().unwrap_or(0.0);
    let calc_card_in = report["card_sales"].as_f64().unwrap_or(0.0)
        + report["services_card"].as_f64().unwrap_or(0.0);
    let calc_transfer_in = report["transfer_actual"].as_f64().unwrap_or(0.0)
        + report["services_transfer"].as_f64().unwrap_or(0.0);

    let cash_actual = payload
        .cash_actual
        .filter(|v| *v > Decimal::ZERO)
        .or_else(|| Decimal::from_f64_retain(calc_cash_in))
        .unwrap_or(Decimal::ZERO);
    let card_actual = payload
        .card_actual
        .filter(|v| *v > Decimal::ZERO)
        .or_else(|| Decimal::from_f64_retain(calc_card_in))
        .unwrap_or(Decimal::ZERO);
    let transfer_actual = payload
        .transfer_actual
        .filter(|v| *v > Decimal::ZERO)
        .or_else(|| Decimal::from_f64_retain(calc_transfer_in))
        .unwrap_or(Decimal::ZERO);

    let closed_by = shift.opened_by.as_deref().unwrap_or("Кассир");

    let res = sqlx::query(
        r#"
        UPDATE shifts
        SET status = 'closed',
            closed_at = now() AT TIME ZONE 'Asia/Tashkent',
            closed_by = $1,
            cash_end = $2,
            cash_actual = $3,
            card_actual = $4,
            transfer_actual = $5
        WHERE id = $6
        "#
    )
    .bind(closed_by)
    .bind(cash_end)
    .bind(cash_actual)
    .bind(card_actual)
    .bind(transfer_actual)
    .bind(shift.id)
    .execute(&state.db)
    .await;

    match res {
        Ok(_) => {
            if let Some(obj) = report.as_object_mut() {
                obj.insert("cash_end".into(), json!(cash_end));
                obj.insert("discrepancy".into(), json!(discrepancy));
                obj.insert("cash_actual_saved".into(), json!(cash_actual));
                obj.insert("card_actual_saved".into(), json!(card_actual));
                obj.insert("transfer_actual_saved".into(), json!(transfer_actual));
            }

            let gross_rev = report["gross_revenue"].as_f64().unwrap_or(0.0).round() as i64;
            let exp_total = report["expenses_total"].as_f64().unwrap_or(0.0).round() as i64;
            let noncash_total = (calc_card_in + calc_transfer_in).round() as i64;

            let _ = sqlx::query(
                r#"
                INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
                VALUES ('shift_close', $1, $2, $3, now() AT TIME ZONE 'Asia/Tashkent')
                "#
            )
            .bind(format!("Закрытие смены #{}", shift.id))
            .bind(format!(
                "Выручка: {} сум | Безнал: {} сум | Расходы: {} сум | Ожидалось нал: {} сум | Сдано нал: {} сум | Разница: {} сум",
                gross_rev,
                noncash_total,
                exp_total,
                expected_cash.round(),
                cash_end.round(),
                discrepancy.round()
            ))
            .bind(closed_by)
            .execute(&state.db)
            .await;

            Json(json!({
                "success": true,
                "shift_id": shift.id,
                "message": format!("Смена #{} успешно закрыта", shift.id),
                "report": report
            }))
        }
        Err(e) => Json(json!({
            "success": false,
            "message": format!("Ошибка закрытия смены: {}", e)
        })),
    }
}

pub async fn sales(State(state): State<SharedState>) -> impl IntoResponse {
    let shift = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let shift = match shift {
        Some(s) => s,
        None => {
            return Json(json!({
                "success": true,
                "shift": null,
                "sales": [],
                "services": [],
                "expenses": []
            }))
        }
    };

    let shift_id = shift.id;

    let sales = sqlx::query_as::<_, SaleItemRow>(
        r#"
        SELECT s.id, s.product_id, COALESCE(p.name, '[Удаленный товар (ID ' || s.product_id || ')]') as product_name,
               COALESCE(p.barcode, '—') as barcode, s.quantity, s.price_original, s.discount_percent,
               s.price_final, s.cost_price, s.payment_method, s.mix_cash, s.mix_card, s.sold_at,
               COALESCE(p.stock, 0) as current_stock, COALESCE(s.receipt_id, '') as receipt_id
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        WHERE s.shift_id = $1
        ORDER BY s.id DESC
        "#
    )
    .bind(shift_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let services = sqlx::query_as::<_, Service>(
        "SELECT * FROM services WHERE shift_id = $1 ORDER BY id DESC"
    )
    .bind(shift_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let expenses = sqlx::query_as::<_, Expense>(
        "SELECT * FROM expenses WHERE shift_id = $1 ORDER BY id DESC"
    )
    .bind(shift_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    Json(json!({
        "success": true,
        "shift": shift,
        "sales": sales,
        "services": services,
        "expenses": expenses
    }))
}

pub async fn preview(State(state): State<SharedState>) -> impl IntoResponse {
    let shift = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let shift = match shift {
        Some(s) => s,
        None => return Json(json!({ "success": false, "message": "Смена не открыта" })),
    };

    let mut data = compute_shift_totals(&state.db, shift.id, shift.cash_start.unwrap_or(Decimal::ZERO)).await;
    if let Some(obj) = data.as_object_mut() {
        obj.insert("success".into(), json!(true));
    }
    Json(data)
}

pub async fn history(State(state): State<SharedState>) -> impl IntoResponse {
    let shifts = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts ORDER BY id DESC LIMIT 100"
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    Json(json!({ "success": true, "shifts": shifts }))
}

pub async fn shift_sales_by_id(
    State(state): State<SharedState>,
    axum::extract::Path(id): axum::extract::Path<i32>,
) -> impl IntoResponse {
    let shift = sqlx::query_as::<_, Shift>("SELECT * FROM shifts WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);

    let shift = match shift {
        Some(s) => s,
        None => return Json(json!({ "success": false, "message": "Смена не найдена" })),
    };

    let sales = sqlx::query_as::<_, SaleItemRow>(
        r#"
        SELECT s.id, s.product_id, COALESCE(p.name, '[Удаленный товар (ID ' || s.product_id || ')]') as product_name,
               COALESCE(p.barcode, '—') as barcode, s.quantity, s.price_original, s.discount_percent,
               s.price_final, s.cost_price, s.payment_method, s.mix_cash, s.mix_card, s.sold_at,
               COALESCE(p.stock, 0) as current_stock, COALESCE(s.receipt_id, '') as receipt_id
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        WHERE s.shift_id = $1
        ORDER BY s.id DESC
        "#
    )
    .bind(id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let services = sqlx::query_as::<_, Service>(
        "SELECT * FROM services WHERE shift_id = $1 ORDER BY id DESC"
    )
    .bind(id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let expenses = sqlx::query_as::<_, Expense>(
        "SELECT * FROM expenses WHERE shift_id = $1 ORDER BY id DESC"
    )
    .bind(id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut total_items = 0;
    let mut sales_total = Decimal::ZERO;
    let mut cash_sales = Decimal::ZERO;
    let mut card_sales = Decimal::ZERO;
    let mut transfer_sales = Decimal::ZERO;

    for s in &sales {
        let subtotal = s.price_final * Decimal::from(s.quantity);
        total_items += s.quantity;
        sales_total += subtotal;
        match s.payment_method.as_deref() {
            Some("cash") => cash_sales += subtotal,
            Some("card") => card_sales += subtotal,
            Some("transfer") => transfer_sales += subtotal,
            Some("mix") => {
                cash_sales += s.mix_cash.unwrap_or(Decimal::ZERO);
                card_sales += s.mix_card.unwrap_or(Decimal::ZERO);
            }
            _ => cash_sales += subtotal,
        }
    }

    let mut services_total = Decimal::ZERO;
    let mut services_cash = Decimal::ZERO;
    let mut services_card = Decimal::ZERO;
    let mut services_transfer = Decimal::ZERO;

    for srv in &services {
        services_total += srv.amount;
        match srv.payment_method.as_deref() {
            Some("cash") => services_cash += srv.amount,
            Some("card") => services_card += srv.amount,
            Some("transfer") => services_transfer += srv.amount,
            _ => services_cash += srv.amount,
        }
    }

    let expenses_total = expenses.iter().map(|e| e.amount).sum::<Decimal>();
    let net_shift_total = sales_total + services_total - expenses_total;

    Json(json!({
        "success": true,
        "shift": shift,
        "sales": sales,
        "services": services,
        "expenses": expenses,
        "totals": {
            "total_items": total_items,
            "sales_total": sales_total,
            "cash_sales": cash_sales,
            "card_sales": card_sales,
            "transfer_sales": transfer_sales,
            "services_total": services_total,
            "services_cash": services_cash,
            "services_card": services_card,
            "services_transfer": services_transfer,
            "expenses_total": expenses_total,
            "net_shift_total": net_shift_total
        }
    }))
}
