use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::Deserialize;
use serde_json::json;
use std::path::PathBuf;
use crate::pdf::{Align, PdfBuilder, PdfCell};
use crate::state::SharedState;
use easy_crm_core::models::{AuditAct, AuditActItem, AuditLog, AuditRevision};

#[derive(Debug, Clone, Deserialize)]
pub struct AuditActItemInput {
    pub id: Option<i32>,
    pub product_id: Option<i32>,
    pub name: Option<String>,
    pub product_name: Option<String>,
    pub barcode: Option<String>,
    pub cost_price: Option<f32>,
    pub price: Option<f32>,
    pub retail_price: Option<f32>,
    pub expected: Option<i32>,
    pub expected_stock: Option<i32>,
    pub stock_qty: Option<i32>,
    pub actual: Option<i32>,
    pub actual_stock: Option<i32>,
    pub actual_qty: Option<i32>,
    pub diff: Option<i32>,
    pub difference: Option<i32>,
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateAuditActRequest {
    #[serde(default)]
    pub items: Vec<AuditActItemInput>,
    #[serde(default)]
    pub adjustments: Vec<AuditActItemInput>,
    pub act_name: Option<String>,
    pub target_group: Option<String>,
    #[serde(default = "default_pending")]
    pub status: String,
    pub notes: Option<String>,
    pub total_checked: Option<i32>,
    pub password: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct ApplyActPayload {
    pub password: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct RevisionPayload {
    pub title: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct PdfActionQuery {
    pub action: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct BulkDiscrepancyRequest {
    #[serde(default)]
    pub ids: Vec<serde_json::Value>,
    pub password: Option<String>,
}

fn hash_password_sha256(password: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(password.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn default_pending() -> String {
    "pending".to_string()
}

#[derive(Debug, Deserialize)]
pub struct AuditLogsQuery {
    #[serde(default = "default_all")]
    pub event_type: String,
    #[serde(default = "default_all")]
    pub period: String,
    #[serde(default)]
    pub search: String,
    pub page: Option<i64>,
    pub limit: Option<i64>,
}

fn default_all() -> String {
    "all".to_string()
}

fn fmt_spaces(val: f64) -> String {
    let rounded = val.round() as i64;
    let sign = if rounded < 0 { "-" } else { "" };
    let digits = rounded.abs().to_string();
    let mut out = String::new();
    for (idx, ch) in digits.chars().rev().enumerate() {
        if idx > 0 && idx % 3 == 0 {
            out.push(' ');
        }
        out.push(ch);
    }
    let formatted: String = out.chars().rev().collect();
    format!("{}{}", sign, formatted)
}

async fn verify_owner_password_if_needed(
    db: &sqlx::PgPool,
    password: &str,
    required_when_set: bool,
) -> Result<(), (StatusCode, Json<serde_json::Value>)> {
    let owner_pwd_row: Option<(String,)> =
        sqlx::query_as("SELECT value FROM settings WHERE key = 'owner_password'")
            .fetch_optional(db)
            .await
            .unwrap_or(None);
    let stored_hash = owner_pwd_row.map(|r| r.0).unwrap_or_default();
    if stored_hash.is_empty() {
        return Ok(());
    }
    let trimmed = password.trim();
    if trimmed.is_empty() {
        if required_when_set {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "success": false,
                    "error": "🔒 Для применения к складу требуется PIN-код владельца!",
                    "message": "🔒 Для применения к складу требуется PIN-код владельца!"
                })),
            ));
        }
        return Ok(());
    }
    let hashed = hash_password_sha256(trimmed);
    if hashed != stored_hash && trimmed != stored_hash {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "success": false,
                "error": "❌ Неверный PIN-код владельца! Применение к складу заблокировано.",
                "message": "❌ Неверный PIN-код владельца! Применение к складу заблокировано."
            })),
        ));
    }
    Ok(())
}

async fn ensure_active_revision_id(db: &sqlx::PgPool) -> i32 {
    let _ = sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS audit_revisions (
            id SERIAL PRIMARY KEY,
            revision_number INTEGER NOT NULL DEFAULT 1,
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT (NOW() AT TIME ZONE 'Asia/Tashkent'),
            closed_at TIMESTAMP WITHOUT TIME ZONE,
            notes TEXT DEFAULT ''
        )
        "#,
    )
    .execute(db)
    .await;

    let rev_id: Option<i32> = sqlx::query_scalar(
        "SELECT id FROM audit_revisions WHERE status = 'active' ORDER BY id DESC LIMIT 1",
    )
    .fetch_optional(db)
    .await
    .unwrap_or(None);

    if let Some(id) = rev_id {
        return id;
    }

    sqlx::query_scalar::<_, i32>(
        "SELECT COALESCE(MAX(id), 1) FROM audit_revisions",
    )
    .fetch_one(db)
    .await
    .unwrap_or(1)
    .max(1)
}

pub async fn list_acts(State(state): State<SharedState>) -> impl IntoResponse {
    let acts = sqlx::query_as::<_, AuditAct>(
        r#"
        SELECT id, act_number, created_at, created_by, shift_id, target_group,
               total_items_checked, mismatches_count, shortage_qty, surplus_qty,
               shortage_sum, surplus_sum, status, applied_at, applied_by, notes,
               COALESCE(revision_id, 1) as revision_id
        FROM audit_acts
        ORDER BY id DESC
        LIMIT 5000
        "#,
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut revisions = sqlx::query_as::<_, AuditRevision>(
        "SELECT id, revision_number, title, status, created_at, closed_at, notes FROM audit_revisions ORDER BY revision_number DESC, id DESC",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    if revisions.is_empty() {
        revisions.push(AuditRevision {
            id: 1,
            revision_number: 1,
            title: "Ревизия №1".into(),
            status: "active".into(),
            created_at: None,
            closed_at: None,
            notes: None,
        });
    }

    let total_acts = acts.len();
    let pending_count = acts
        .iter()
        .filter(|a| {
            a.shortage_qty.unwrap_or(0) > 0
                || a.surplus_qty.unwrap_or(0) > 0
                || a.status.as_deref() == Some("diff")
        })
        .count();
    let total_shortage_sum: f64 = acts
        .iter()
        .map(|a| a.shortage_sum.unwrap_or(0.0) as f64)
        .sum();
    let total_surplus_sum: f64 = acts
        .iter()
        .map(|a| a.surplus_sum.unwrap_or(0.0) as f64)
        .sum();

    Json(json!({
        "success": true,
        "acts": acts,
        "revisions": revisions,
        "stats": {
            "total_acts": total_acts,
            "pending_count": pending_count,
            "total_shortage_sum": total_shortage_sum,
            "total_surplus_sum": total_surplus_sum
        }
    }))
}

pub async fn get_act(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    let act = sqlx::query_as::<_, AuditAct>("SELECT * FROM audit_acts WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);

    let act = match act {
        Some(a) => a,
        None => return Json(json!({ "success": false, "message": "Акт не найден" })),
    };

    let items = sqlx::query_as::<_, AuditActItem>(
        "SELECT * FROM audit_act_items WHERE act_id = $1 ORDER BY id ASC",
    )
    .bind(id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    Json(json!({ "success": true, "act": act, "items": items }))
}

struct PreparedActItem {
    product_id: Option<i32>,
    product_name: String,
    barcode: String,
    cost_price: f32,
    retail_price: f32,
    expected_stock: i32,
    actual_stock: i32,
    difference: i32,
    reason: String,
}

async fn insert_audit_act_internal(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    items_in: &[AuditActItemInput],
    target_group: &str,
    total_checked: i32,
    status: &str,
    created_by: &str,
    shift_id: Option<i32>,
    notes: &str,
    revision_id: i32,
) -> Result<(AuditAct, Vec<PreparedActItem>), String> {
    let now_tashkent = chrono::Utc::now() + chrono::Duration::hours(5);
    let today_prefix = format!("АКТ-{}-", now_tashkent.format("%Y%m%d"));
    let cnt_row: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_acts WHERE act_number LIKE $1",
    )
    .bind(format!("{}%", today_prefix))
    .fetch_one(&mut **tx)
    .await
    .unwrap_or(0);
    let act_num = format!("{}{:03}", today_prefix, cnt_row + 1);

    let mut prepared = Vec::with_capacity(items_in.len());
    let mut shortage_q = 0i32;
    let mut surplus_q = 0i32;
    let mut shortage_s = 0.0f32;
    let mut surplus_s = 0.0f32;
    let mut mismatches = 0i32;

    for it in items_in {
        let mut p_id = it.product_id.or(it.id);
        let bc_in = it.barcode.as_deref().unwrap_or("").trim().to_string();
        if p_id.is_none() && !bc_in.is_empty() {
            p_id = sqlx::query_scalar::<_, i32>(
                "SELECT id FROM products WHERE barcode = $1 LIMIT 1",
            )
            .bind(&bc_in)
            .fetch_optional(&mut **tx)
            .await
            .unwrap_or(None);
        }

        let mut p_name = it
            .product_name
            .as_ref()
            .or(it.name.as_ref())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let mut barcode = bc_in;
        let mut cost = it.cost_price.unwrap_or(0.0);
        let mut retail = it.retail_price.or(it.price).unwrap_or(0.0);

        if let Some(pid) = p_id {
            if p_name.is_empty() || retail <= 0.0 {
                if let Ok(Some(row)) = sqlx::query_as::<
                    _,
                    (
                        String,
                        Option<String>,
                        Option<rust_decimal::Decimal>,
                        rust_decimal::Decimal,
                    ),
                >(
                    "SELECT name, barcode, cost_price, price FROM products WHERE id = $1",
                )
                .bind(pid)
                .fetch_optional(&mut **tx)
                .await
                {
                    if p_name.is_empty() {
                        p_name = row.0;
                    }
                    if barcode.is_empty() {
                        barcode = row.1.unwrap_or_default();
                    }
                    if cost <= 0.0 {
                        cost = row
                            .2
                            .and_then(|d| d.to_string().parse::<f32>().ok())
                            .unwrap_or(0.0);
                    }
                    if retail <= 0.0 {
                        retail = row.3.to_string().parse::<f32>().unwrap_or(0.0);
                    }
                }
            }
        }

        let exp = it
            .expected_stock
            .or(it.expected)
            .or(it.stock_qty)
            .unwrap_or(0);
        let act_stk = it
            .actual_stock
            .or(it.actual)
            .or(it.actual_qty)
            .unwrap_or(0);
        let diff = it.difference.or(it.diff).unwrap_or(act_stk - exp);

        if diff != 0 {
            mismatches += 1;
            let unit_val = if retail > 0.0 { retail } else { cost };
            if diff < 0 {
                shortage_q += diff.abs();
                shortage_s += (diff.abs() as f32) * unit_val;
            } else {
                surplus_q += diff;
                surplus_s += (diff as f32) * unit_val;
            }
        }

        prepared.push(PreparedActItem {
            product_id: p_id,
            product_name: if p_name.is_empty() {
                format!("Товар #{}", p_id.unwrap_or(0))
            } else {
                p_name
            },
            barcode,
            cost_price: cost,
            retail_price: retail,
            expected_stock: exp,
            actual_stock: act_stk,
            difference: diff,
            reason: it.reason.clone().unwrap_or_default(),
        });
    }

    let is_apply = status == "applied";
    let stored_status = if is_apply {
        "applied"
    } else if shortage_q > 0 || surplus_q > 0 {
        "diff"
    } else if status == "ok" {
        "ok"
    } else {
        "pending"
    };

    let act = sqlx::query_as::<_, AuditAct>(
        r#"
        INSERT INTO audit_acts (
            act_number, created_at, created_by, shift_id, target_group,
            total_items_checked, mismatches_count, shortage_qty, surplus_qty,
            shortage_sum, surplus_sum, status, applied_at, applied_by, notes, revision_id
        )
        VALUES (
            $1, now() AT TIME ZONE 'Asia/Tashkent', $2, $3, $4,
            $5, $6, $7, $8, $9, $10, $11,
            CASE WHEN $12 THEN now() AT TIME ZONE 'Asia/Tashkent' ELSE NULL END,
            CASE WHEN $12 THEN 'Владелец' ELSE NULL END,
            $13, $14
        )
        RETURNING *
        "#,
    )
    .bind(&act_num)
    .bind(created_by)
    .bind(shift_id)
    .bind(target_group)
    .bind(total_checked.max(prepared.len() as i32))
    .bind(mismatches)
    .bind(shortage_q)
    .bind(surplus_q)
    .bind(shortage_s)
    .bind(surplus_s)
    .bind(stored_status)
    .bind(is_apply)
    .bind(notes)
    .bind(revision_id)
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| format!("Insert act error: {}", e))?;

    for pi in &prepared {
        sqlx::query(
            r#"
            INSERT INTO audit_act_items (
                act_id, product_id, product_name, barcode, cost_price, retail_price,
                expected_stock, actual_stock, difference, is_applied, reason
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            "#,
        )
        .bind(act.id)
        .bind(pi.product_id)
        .bind(&pi.product_name)
        .bind(&pi.barcode)
        .bind(pi.cost_price)
        .bind(pi.retail_price)
        .bind(pi.expected_stock)
        .bind(pi.actual_stock)
        .bind(pi.difference)
        .bind(if is_apply { 1 } else { 0 })
        .bind(&pi.reason)
        .execute(&mut **tx)
        .await
        .map_err(|e| format!("Insert act item error: {}", e))?;
    }

    Ok((act, prepared))
}

pub async fn create_act(
    State(state): State<SharedState>,
    Json(payload): Json<CreateAuditActRequest>,
) -> impl IntoResponse {
    if payload.items.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": "Акт не содержит товаров" })),
        );
    }

    let is_apply = payload.status == "applied";
    if is_apply {
        if let Err(resp) =
            verify_owner_password_if_needed(&state.db, payload.password.as_deref().unwrap_or(""), true)
                .await
        {
            return resp;
        }
    }

    let rev_id = ensure_active_revision_id(&state.db).await;
    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": format!("DB error: {}", e) })),
            )
        }
    };

    let target = payload
        .act_name
        .or(payload.target_group)
        .unwrap_or_else(|| "Ручная ревизия остатков".to_string());
    let notes = payload.notes.unwrap_or_default();
    let total_checked = payload.total_checked.unwrap_or(payload.items.len() as i32);

    let (act, prepared) = match insert_audit_act_internal(
        &mut tx,
        &payload.items,
        &target,
        total_checked,
        &payload.status,
        "Владелец",
        None,
        &notes,
        rev_id,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => {
            let _ = tx.rollback().await;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": e })),
            );
        }
    };

    let mut applied_count = 0usize;
    if is_apply {
        for pi in &prepared {
            if let Some(pid) = pi.product_id {
                let _ = sqlx::query("UPDATE products SET stock = $1 WHERE id = $2")
                    .bind(pi.actual_stock.max(0))
                    .bind(pid)
                    .execute(&mut *tx)
                    .await;
                let _ = sqlx::query("DELETE FROM discrepancies WHERE product_id = $1")
                    .bind(pid)
                    .execute(&mut *tx)
                    .await;
                applied_count += 1;
            }
        }
    }

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('revision', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Акт ревизии #{}", act.act_number))
    .bind(format!(
        "Статус: {}, позиций: {}, обновлено остатков: {}, недостача: {} сум, излишек: {} сум",
        act.status.as_deref().unwrap_or("pending"),
        prepared.len(),
        applied_count,
        act.shortage_sum.unwrap_or(0.0),
        act.surplus_sum.unwrap_or(0.0)
    ))
    .execute(&mut *tx)
    .await;

    if let Err(e) = tx.commit().await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "error": format!("Commit error: {}", e) })),
        );
    }

    crate::gdrive::trigger_report_upload_silent(state.db.clone());

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "message": if is_apply {
                format!("Акт {} сохранен и остатки обновлены!", act.act_number)
            } else {
                format!("Акт {} успешно зафиксирован в архиве!", act.act_number)
            },
            "act_id": act.id,
            "act_number": act.act_number,
            "shortage_sum": act.shortage_sum.unwrap_or(0.0),
            "surplus_sum": act.surplus_sum.unwrap_or(0.0),
            "status": act.status
        })),
    )
}

pub async fn save_mismatches(
    State(state): State<SharedState>,
    Json(payload): Json<CreateAuditActRequest>,
) -> impl IntoResponse {
    let source_items = if !payload.adjustments.is_empty() {
        payload.adjustments
    } else {
        payload.items
    };
    let target_group = payload
        .target_group
        .or(payload.act_name)
        .unwrap_or_else(|| "Сверка склада".to_string());
    let notes = payload.notes.unwrap_or_default();
    let total_checked = payload.total_checked.unwrap_or(source_items.len() as i32);

    let shift_row: Option<(i32, Option<String>)> = sqlx::query_as(
        "SELECT id, opened_by FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1",
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let (shift_id, created_by) = match shift_row {
        Some((id, name)) => (Some(id), name.unwrap_or_else(|| "Кассир".to_string())),
        None => (None, "Кассир".to_string()),
    };

    let rev_id = ensure_active_revision_id(&state.db).await;
    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("DB error: {}", e) })),
            )
        }
    };

    let (act, prepared) = match insert_audit_act_internal(
        &mut tx,
        &source_items,
        &target_group,
        total_checked,
        "pending",
        &created_by,
        shift_id,
        &notes,
        rev_id,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => {
            let _ = tx.rollback().await;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": e })),
            );
        }
    };

    let mut inserted_count = 0usize;
    for pi in &prepared {
        if pi.difference != 0 {
            if let Some(pid) = pi.product_id {
                let _ = sqlx::query(
                    r#"
                    INSERT INTO discrepancies (product_id, expected_stock, actual_stock, difference, created_at)
                    VALUES ($1, $2, $3, $4, now() AT TIME ZONE 'Asia/Tashkent')
                    "#,
                )
                .bind(pid)
                .bind(pi.expected_stock)
                .bind(pi.actual_stock)
                .bind(pi.difference)
                .execute(&mut *tx)
                .await;
                inserted_count += 1;
            }
        }
    }

    let short_s = act.shortage_sum.unwrap_or(0.0) as f64;
    let sur_s = act.surplus_sum.unwrap_or(0.0) as f64;
    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('revision', $1, $2, $3, now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Акт расхождений #{}", act.act_number))
    .bind(format!(
        "Зафиксированы расхождения: {} позиций (недостача: {} сум, излишек: {} сум, проверено: {} шт.)",
        inserted_count,
        fmt_spaces(short_s),
        fmt_spaces(sur_s),
        total_checked
    ))
    .bind(&created_by)
    .execute(&mut *tx)
    .await;

    if let Err(e) = tx.commit().await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Commit error: {}", e) })),
        );
    }

    crate::gdrive::trigger_report_upload_silent(state.db.clone());

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "act_id": act.id,
            "act_number": act.act_number,
            "shortage_sum": short_s,
            "surplus_sum": sur_s,
            "message": format!(
                "Акт инвентаризации {} успешно сформирован и сохранен в архив ({} расхождений)!",
                act.act_number, inserted_count
            )
        })),
    )
}

pub async fn apply_direct(
    State(state): State<SharedState>,
    Json(mut payload): Json<CreateAuditActRequest>,
) -> impl IntoResponse {
    if payload.items.is_empty() && !payload.adjustments.is_empty() {
        payload.items = payload.adjustments.clone();
    }
    if payload.items.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Нет позиций для обновления остатков" })),
        );
    }

    if let Err(resp) =
        verify_owner_password_if_needed(&state.db, payload.password.as_deref().unwrap_or(""), true)
            .await
    {
        return resp;
    }

    let rev_id = ensure_active_revision_id(&state.db).await;
    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("DB error: {}", e) })),
            )
        }
    };

    let target_group = payload
        .target_group
        .or(payload.act_name)
        .unwrap_or_else(|| "Прямая сверка склада".to_string());
    let notes = payload
        .notes
        .unwrap_or_else(|| "Применено владельцем напрямую".to_string());
    let total_checked = payload.total_checked.unwrap_or(payload.items.len() as i32);

    let (act, prepared) = match insert_audit_act_internal(
        &mut tx,
        &payload.items,
        &target_group,
        total_checked,
        "applied",
        "Владелец",
        None,
        &notes,
        rev_id,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => {
            let _ = tx.rollback().await;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": e })),
            );
        }
    };

    let mut applied_count = 0usize;
    for pi in &prepared {
        if let Some(pid) = pi.product_id {
            let _ = sqlx::query("UPDATE products SET stock = $1 WHERE id = $2")
                .bind(pi.actual_stock.max(0))
                .bind(pid)
                .execute(&mut *tx)
                .await;
            let _ = sqlx::query("DELETE FROM discrepancies WHERE product_id = $1")
                .bind(pid)
                .execute(&mut *tx)
                .await;
            applied_count += 1;
        }
    }

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('revision', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Применение ревизии: акт #{}", act.act_number))
    .bind(format!(
        "Сверка остатков: обновлено позиций: {} шт., группа: '{}', примечание: '{}'",
        applied_count, target_group, notes
    ))
    .execute(&mut *tx)
    .await;

    if let Err(e) = tx.commit().await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка сохранения: {}", e) })),
        );
    }

    crate::gdrive::trigger_report_upload_silent(state.db.clone());

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "act_id": act.id,
            "act_number": act.act_number,
            "shortage_sum": act.shortage_sum.unwrap_or(0.0),
            "surplus_sum": act.surplus_sum.unwrap_or(0.0),
            "message": format!("Остатки успешно обновлены в базе ({} поз.). Сформирован Акт {}!", applied_count, act.act_number)
        })),
    )
}

pub async fn apply_act(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
    payload: Option<Json<ApplyActPayload>>,
) -> impl IntoResponse {
    let pwd = payload
        .and_then(|p| p.0.password)
        .unwrap_or_default()
        .trim()
        .to_string();
    if let Err((_, err_json)) = verify_owner_password_if_needed(&state.db, &pwd, true).await {
        return err_json;
    }

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => return Json(json!({ "success": false, "message": format!("DB error: {}", e) })),
    };

    let items = sqlx::query_as::<_, AuditActItem>("SELECT * FROM audit_act_items WHERE act_id = $1")
        .bind(id)
        .fetch_all(&mut *tx)
        .await
        .unwrap_or_default();

    for it in &items {
        let actual = it.actual_stock.unwrap_or(0);
        if let Some(pid) = it.product_id {
            let _ = sqlx::query("UPDATE products SET stock = $1 WHERE id = $2")
                .bind(actual)
                .bind(pid)
                .execute(&mut *tx)
                .await;
            let _ = sqlx::query("DELETE FROM discrepancies WHERE product_id = $1")
                .bind(pid)
                .execute(&mut *tx)
                .await;
        } else if let Some(ref bc) = it.barcode {
            if !bc.is_empty() {
                let _ = sqlx::query("UPDATE products SET stock = $1 WHERE barcode = $2")
                    .bind(actual)
                    .bind(bc)
                    .execute(&mut *tx)
                    .await;
            }
        }
    }

    let _ = sqlx::query(
        r#"
        UPDATE audit_acts
        SET status = 'applied', applied_at = now() AT TIME ZONE 'Asia/Tashkent', applied_by = 'Владелец'
        WHERE id = $1
        "#,
    )
    .bind(id)
    .execute(&mut *tx)
    .await;

    let _ = sqlx::query("UPDATE audit_act_items SET is_applied = 1 WHERE act_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await;

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('audit_applied', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Применение акта #{}", id))
    .bind(format!("Остатки обновлены для {} позиций", items.len()))
    .execute(&mut *tx)
    .await;

    if let Err(e) = tx.commit().await {
        return Json(json!({ "success": false, "message": format!("Commit error: {}", e) }));
    }

    Json(json!({ "success": true, "message": "Акт успешно применен, остатки обновлены!" }))
}

pub async fn reject_act(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    let res = sqlx::query("UPDATE audit_acts SET status = 'rejected' WHERE id = $1")
        .bind(id)
        .execute(&state.db)
        .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Акт отклонен" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}

pub async fn delete_act(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    let _ = sqlx::query("DELETE FROM audit_act_items WHERE act_id = $1")
        .bind(id)
        .execute(&state.db)
        .await;

    let res = sqlx::query("DELETE FROM audit_acts WHERE id = $1")
        .bind(id)
        .execute(&state.db)
        .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Акт удален из архива" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}

pub async fn monthly_turnover(State(state): State<SharedState>) -> impl IntoResponse {
    let val: Option<rust_decimal::Decimal> = sqlx::query_scalar(
        "SELECT COALESCE(SUM(price_final * quantity), 0) FROM sales WHERE sold_at >= (NOW() AT TIME ZONE 'Asia/Tashkent') - INTERVAL '30 days'",
    )
    .fetch_one(&state.db)
    .await
    .unwrap_or(None);

    Json(json!({
        "success": true,
        "monthly_turnover": val.unwrap_or_default()
    }))
}

pub async fn create_revision(
    State(state): State<SharedState>,
    Json(payload): Json<RevisionPayload>,
) -> impl IntoResponse {
    let _ = ensure_active_revision_id(&state.db).await;

    let _ = sqlx::query(
        "UPDATE audit_revisions SET status = 'closed', closed_at = now() AT TIME ZONE 'Asia/Tashkent' WHERE status = 'active'",
    )
    .execute(&state.db)
    .await;

    let cur_max: i32 = sqlx::query_scalar("SELECT COALESCE(MAX(revision_number), 0) FROM audit_revisions")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let next_num = cur_max + 1;
    let title = payload
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("Ревизия №{}", next_num));

    let res = sqlx::query_scalar::<_, i32>(
        r#"
        INSERT INTO audit_revisions (revision_number, title, status, created_at)
        VALUES ($1, $2, 'active', now() AT TIME ZONE 'Asia/Tashkent')
        RETURNING id
        "#,
    )
    .bind(next_num)
    .bind(&title)
    .fetch_one(&state.db)
    .await;

    match res {
        Ok(rev_id) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "id": rev_id,
                "revision_number": next_num,
                "message": format!("Открыта новая {}!", title)
            })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
        ),
    }
}

pub async fn update_revision(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
    Json(payload): Json<RevisionPayload>,
) -> impl IntoResponse {
    let _ = ensure_active_revision_id(&state.db).await;
    let title = payload.title.as_deref().unwrap_or("").trim().to_string();
    if title.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Название не может быть пустым" })),
        );
    }

    let res = sqlx::query("UPDATE audit_revisions SET title = $1 WHERE id = $2")
        .bind(&title)
        .bind(id)
        .execute(&state.db)
        .await;

    match res {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({ "success": true, "message": "Название ревизии сохранено" })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
        ),
    }
}

pub async fn close_revision(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    let row = sqlx::query_as::<_, (i32, String, String)>(
        "SELECT id, title, status FROM audit_revisions WHERE id = $1 LIMIT 1",
    )
    .bind(id)
    .fetch_optional(&state.db)
    .await;

    let (rev_id, title, status) = match row {
        Ok(Some(r)) => r,
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "success": false, "message": "Ревизия не найдена" })),
            );
        }
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
            );
        }
    };

    if status == "closed" {
        return (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "id": rev_id,
                "status": "closed",
                "message": format!("«{}» уже завершена", title)
            })),
        );
    }

    let acts_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_acts WHERE COALESCE(revision_id, 1) = $1",
    )
    .bind(rev_id)
    .fetch_one(&state.db)
    .await
    .unwrap_or(0);

    let res = sqlx::query(
        "UPDATE audit_revisions SET status = 'closed', closed_at = now() AT TIME ZONE 'Asia/Tashkent' WHERE id = $1",
    )
    .bind(rev_id)
    .execute(&state.db)
    .await;

    match res {
        Ok(_) => {
            let _ = sqlx::query(
                "INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at) VALUES ('audit_revision_close', 'Завершена ревизия', $1, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')",
            )
            .bind(format!("Завершена «{}» ({} актов)", title, acts_count))
            .execute(&state.db)
            .await;

            (
                StatusCode::OK,
                Json(json!({
                    "success": true,
                    "id": rev_id,
                    "status": "closed",
                    "message": format!("Ревизия «{}» успешно завершена!", title)
                })),
            )
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
        ),
    }
}

#[derive(Debug, sqlx::FromRow)]
struct JoinedDiscrepancyReportRow {
    id: i32,
    act_id: Option<i32>,
    act_number: String,
    created_at: Option<chrono::NaiveDateTime>,
    target_group: Option<String>,
    created_by: Option<String>,
    product_id: Option<i32>,
    product_name: Option<String>,
    barcode: Option<String>,
    cost_price: Option<f32>,
    retail_price: Option<f32>,
    expected_stock: Option<i32>,
    actual_stock: Option<i32>,
    difference: Option<i32>,
}

pub async fn discrepancies_report(State(state): State<SharedState>) -> impl IntoResponse {
    let raw_items = sqlx::query_as::<_, JoinedDiscrepancyReportRow>(
        r#"
        SELECT
            i.id, i.act_id, a.act_number, a.created_at, a.target_group, a.created_by,
            i.product_id, i.product_name, i.barcode, i.cost_price, i.retail_price,
            i.expected_stock, i.actual_stock, i.difference
        FROM audit_act_items i
        JOIN audit_acts a ON i.act_id = a.id
        WHERE i.difference != 0
        ORDER BY a.id DESC, i.id ASC
        LIMIT 500
        "#,
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut total_shortage_qty = 0i64;
    let mut total_shortage_sum = 0.0f64;
    let mut total_surplus_qty = 0i64;
    let mut total_surplus_sum = 0.0f64;

    let mut items_json = Vec::with_capacity(raw_items.len());
    for r in raw_items {
        let diff = r.difference.unwrap_or(0);
        let price = r.retail_price.unwrap_or(0.0) as f64;
        let diff_sum = (diff as f64) * price;

        let (typ, typ_label) = if diff < 0 {
            total_shortage_qty += diff.unsigned_abs() as i64;
            total_shortage_sum += diff_sum.abs();
            ("shortage", "Недостача")
        } else {
            total_surplus_qty += diff as i64;
            total_surplus_sum += diff_sum;
            ("surplus", "Излишек")
        };

        let created_str = r
            .created_at
            .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
            .unwrap_or_default();

        items_json.push(json!({
            "id": r.id,
            "act_id": r.act_id,
            "act_number": r.act_number,
            "created_at": created_str,
            "target_group": r.target_group,
            "created_by": r.created_by,
            "product_id": r.product_id,
            "product_name": r.product_name.unwrap_or_default(),
            "barcode": r.barcode.unwrap_or_default(),
            "cost_price": r.cost_price.unwrap_or(0.0),
            "retail_price": price,
            "expected_stock": r.expected_stock.unwrap_or(0),
            "actual_stock": r.actual_stock.unwrap_or(0),
            "difference": diff,
            "diff_sum": diff_sum,
            "type": typ,
            "type_label": typ_label
        }));
    }

    Json(json!({
        "success": true,
        "items": items_json,
        "summary": {
            "total_items": items_json.len(),
            "total_shortage_qty": total_shortage_qty,
            "total_shortage_sum": total_shortage_sum,
            "total_surplus_qty": total_surplus_qty,
            "total_surplus_sum": total_surplus_sum,
            "net_balance_sum": total_surplus_sum - total_shortage_sum
        }
    }))
}

pub async fn discrepancies_pdf(
    State(state): State<SharedState>,
    Query(query): Query<PdfActionQuery>,
) -> impl IntoResponse {
    let raw_items = sqlx::query_as::<_, JoinedDiscrepancyReportRow>(
        r#"
        SELECT
            i.id, i.act_id, a.act_number, a.created_at, a.target_group, a.created_by,
            i.product_id, i.product_name, i.barcode, i.cost_price, i.retail_price,
            i.expected_stock, i.actual_stock, i.difference
        FROM audit_act_items i
        JOIN audit_acts a ON i.act_id = a.id
        WHERE i.difference != 0
        ORDER BY a.id DESC, i.id ASC
        LIMIT 1000
        "#,
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut pdf = match PdfBuilder::new(false, 25.0) {
        Ok(p) => p,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("Ошибка шрифта PDF: {}", e) })),
            )
                .into_response()
        }
    };

    let now_local = chrono::Utc::now() + chrono::Duration::hours(5);
    pdf.add_paragraph(
        "СВОДНАЯ ВЕДОМОСТЬ РАСХОЖДЕНИЙ ПО ИНВЕНТАРИЗАЦИИ",
        13.0,
        true,
        (0.06, 0.09, 0.16),
        Align::Center,
    );
    pdf.add_paragraph(
        &format!(
            "CRM Склад & Продажи | Сформировано: {} | Всего позиций с расхождениями: {}",
            now_local.format("%d.%m.%Y %H:%M"),
            raw_items.len()
        ),
        8.5,
        false,
        (0.28, 0.33, 0.41),
        Align::Center,
    );
    pdf.add_spacer(10.0);

    let headers = vec![
        PdfCell::header("№"),
        PdfCell::header("Штрихкод"),
        PdfCell::header("Наименование товара"),
        PdfCell::header("№ Акта / Дата"),
        PdfCell::header("Учет"),
        PdfCell::header("Факт"),
        PdfCell::header("Разница"),
        PdfCell::header("Цена"),
        PdfCell::header("Сумма разн."),
    ];
    let col_widths = [24.0, 56.0, 170.0, 95.0, 35.0, 35.0, 44.0, 45.0, 41.28];

    let mut tot_short_qty = 0i64;
    let mut tot_short_sum = 0.0f64;
    let mut tot_surp_qty = 0i64;
    let mut tot_surp_sum = 0.0f64;

    let mut table_rows = Vec::with_capacity(raw_items.len());
    for (idx, r) in raw_items.iter().enumerate() {
        let diff = r.difference.unwrap_or(0);
        let price = r.retail_price.unwrap_or(0.0) as f64;
        let dsum = (diff as f64) * price;

        let (diff_txt, sum_txt, tint) = if diff < 0 {
            tot_short_qty += diff.unsigned_abs() as i64;
            tot_short_sum += dsum.abs();
            (
                format!("{} шт", diff),
                fmt_spaces(dsum),
                (0.86, 0.15, 0.15),
            )
        } else {
            tot_surp_qty += diff as i64;
            tot_surp_sum += dsum;
            (
                format!("+{} шт", diff),
                format!("+{}", fmt_spaces(dsum)),
                (0.85, 0.47, 0.02),
            )
        };

        let created_short = r
            .created_at
            .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
            .unwrap_or_default();
        let act_col = format!("{}\n{}", r.act_number, created_short);

        let mut c_diff = PdfCell::bold(diff_txt);
        c_diff.text_rgb = tint;
        c_diff.align = Align::Center;

        let mut c_sum = PdfCell::bold(sum_txt);
        c_sum.text_rgb = tint;
        c_sum.align = Align::Right;

        let mut c_num = PdfCell::plain(format!("{}", idx + 1));
        c_num.align = Align::Center;

        let mut c_exp = PdfCell::plain(format!("{}", r.expected_stock.unwrap_or(0)));
        c_exp.align = Align::Center;

        let mut c_act = PdfCell::bold(format!("{}", r.actual_stock.unwrap_or(0)));
        c_act.align = Align::Center;

        let mut c_price = PdfCell::plain(fmt_spaces(price));
        c_price.align = Align::Right;

        table_rows.push(vec![
            c_num,
            PdfCell::plain(r.barcode.as_deref().unwrap_or("—")),
            PdfCell::plain(r.product_name.as_deref().unwrap_or("")),
            PdfCell::plain(act_col),
            c_exp,
            c_act,
            c_diff,
            c_price,
            c_sum,
        ]);
    }

    pdf.add_table(&col_widths, &headers, &table_rows, 7.6);
    pdf.add_spacer(10.0);

    let net_bal = tot_surp_sum - tot_short_sum;
    let bal_sign = if net_bal > 0.0 { "+" } else { "" };
    pdf.add_paragraph(
        &format!(
            "Итого расхождений: Недостача: -{} шт. (-{} сум) | Излишек: +{} шт. (+{} сум) | Сальдо: {}{} сум",
            tot_short_qty,
            fmt_spaces(tot_short_sum),
            tot_surp_qty,
            fmt_spaces(tot_surp_sum),
            bal_sign,
            fmt_spaces(net_bal)
        ),
        8.5,
        true,
        (0.06, 0.09, 0.16),
        Align::Left,
    );
    pdf.add_spacer(14.0);
    pdf.add_paragraph(
        "Ответственный за ревизию: _____________________    |    Владелец / Руководитель: _____________________",
        8.2,
        false,
        (0.20, 0.25, 0.35),
        Align::Left,
    );

    let pdf_bytes = pdf.finish();
    let reports_dir = PathBuf::from(std::env::temp_dir()).join("easy-crm-reports");
    let _ = std::fs::create_dir_all(&reports_dir);
    let filename = format!("Vedomost_Rashozhdeniy_{}.pdf", now_local.format("%Y%m%d_%H%M%S"));
    let pdf_path = reports_dir.join(&filename);
    let _ = std::fs::write(&pdf_path, &pdf_bytes);
    let pdf_path_str = pdf_path.to_string_lossy().to_string();

    let action = query.action.as_deref().unwrap_or("open");
    if action == "download" {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/pdf")
            .header(
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{}\"", filename),
            )
            .body(axum::body::Body::from(pdf_bytes))
            .unwrap()
            .into_response();
    }

    #[cfg(target_os = "windows")]
    {
        if action == "print" {
            let _ = std::process::Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    &format!("Start-Process -FilePath '{}' -Verb Print", pdf_path_str.replace('\'', "''")),
                ])
                .spawn();
            return Json(json!({
                "success": true,
                "message": "Задание отправлено на принтер по умолчанию",
                "file_path": pdf_path_str
            }))
            .into_response();
        } else {
            let _ = std::process::Command::new("cmd.exe")
                .args(["/C", "start", "", &pdf_path_str])
                .spawn();
        }
    }

    let pdf_b64 = B64.encode(&pdf_bytes);
    Json(json!({
        "success": true,
        "message": "PDF ведомость сформирована и открыта",
        "file_path": pdf_path_str,
        "filename": filename,
        "pdf_base64": pdf_b64
    }))
    .into_response()
}

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
struct DiscrepancyListRow {
    id: i32,
    product_id: i32,
    expected_stock: i32,
    actual_stock: i32,
    difference: i32,
    created_at: Option<chrono::NaiveDateTime>,
    product_name: Option<String>,
    product_barcode: Option<String>,
}

pub async fn list_discrepancies(State(state): State<SharedState>) -> impl IntoResponse {
    let rows = sqlx::query_as::<_, DiscrepancyListRow>(
        r#"
        SELECT d.id, d.product_id, d.expected_stock, d.actual_stock, d.difference, d.created_at,
               p.name as product_name, p.barcode as product_barcode
        FROM discrepancies d
        JOIN products p ON d.product_id = p.id
        ORDER BY d.id DESC
        "#,
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    Json(json!({ "success": true, "discrepancies": rows }))
}

pub async fn apply_discrepancy(
    State(state): State<SharedState>,
    Path(item_id): Path<i32>,
    payload: Option<Json<ApplyActPayload>>,
) -> impl IntoResponse {
    let pwd = payload.and_then(|p| p.0.password).unwrap_or_default();
    if let Err(resp) = verify_owner_password_if_needed(&state.db, &pwd, false).await {
        return resp;
    }

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("DB error: {}", e) })),
            )
        }
    };

    let disc: Option<(i32, i32, i32, i32)> = sqlx::query_as(
        "SELECT product_id, expected_stock, actual_stock, difference FROM discrepancies WHERE id = $1",
    )
    .bind(item_id)
    .fetch_optional(&mut *tx)
    .await
    .unwrap_or(None);

    let (product_id, expected_stk, actual_stk, diff) = match disc {
        Some(v) => v,
        None => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "success": false, "message": "Несоответствие не найдено" })),
            )
        }
    };

    let p_info: Option<(String, Option<String>)> =
        sqlx::query_as("SELECT name, barcode FROM products WHERE id = $1")
            .bind(product_id)
            .fetch_optional(&mut *tx)
            .await
            .unwrap_or(None);

    let _ = sqlx::query("UPDATE products SET stock = $1 WHERE id = $2")
        .bind(actual_stk.max(0))
        .bind(product_id)
        .execute(&mut *tx)
        .await;
    let _ = sqlx::query("DELETE FROM discrepancies WHERE id = $1")
        .bind(item_id)
        .execute(&mut *tx)
        .await;

    let (p_name, p_bc) = p_info.unwrap_or((format!("ID {}", item_id), None));
    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('discrepancy_apply', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Сверка остатка: {}", p_name))
    .bind(format!(
        "Остаток скорректирован с {} до {} шт. (разница: {:+} шт., штрихкод: {})",
        expected_stk,
        actual_stk,
        diff,
        p_bc.unwrap_or_default()
    ))
    .execute(&mut *tx)
    .await;

    if let Err(e) = tx.commit().await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
        );
    }

    crate::gdrive::trigger_report_upload_silent(state.db.clone());
    (
        StatusCode::OK,
        Json(json!({ "success": true, "message": "Остаток товара успешно обновлен в соответствии со сверкой!" })),
    )
}

pub async fn delete_discrepancy(
    State(state): State<SharedState>,
    Path(item_id): Path<i32>,
) -> impl IntoResponse {
    let p_name: Option<String> = sqlx::query_scalar(
        "SELECT p.name FROM discrepancies d LEFT JOIN products p ON d.product_id = p.id WHERE d.id = $1",
    )
    .bind(item_id)
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let _ = sqlx::query("DELETE FROM discrepancies WHERE id = $1")
        .bind(item_id)
        .execute(&state.db)
        .await;

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('discrepancy_delete', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!(
        "Отклонено расхождение: {}",
        p_name.unwrap_or_else(|| format!("ID {}", item_id))
    ))
    .bind(format!("Расхождение #{} удалено без изменения остатков", item_id))
    .execute(&state.db)
    .await;

    Json(json!({ "success": true, "message": "Несоответствие удалено из списка." }))
}

fn parse_ids_list(raw: &[serde_json::Value]) -> Vec<i32> {
    raw.iter()
        .filter_map(|v| {
            v.as_i64()
                .map(|n| n as i32)
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i32>().ok()))
        })
        .collect()
}

pub async fn bulk_apply_discrepancies(
    State(state): State<SharedState>,
    Json(payload): Json<BulkDiscrepancyRequest>,
) -> impl IntoResponse {
    let ids = parse_ids_list(&payload.ids);
    if ids.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Не выбраны позиции для применения" })),
        );
    }

    if let Err(resp) =
        verify_owner_password_if_needed(&state.db, payload.password.as_deref().unwrap_or(""), true)
            .await
    {
        return resp;
    }

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("DB error: {}", e) })),
            )
        }
    };

    let mut applied_count = 0usize;
    for disc_id in ids {
        if let Ok(Some((product_id, actual_stock))) = sqlx::query_as::<_, (i32, i32)>(
            "SELECT product_id, actual_stock FROM discrepancies WHERE id = $1",
        )
        .bind(disc_id)
        .fetch_optional(&mut *tx)
        .await
        {
            let _ = sqlx::query("UPDATE products SET stock = $1 WHERE id = $2")
                .bind(actual_stock.max(0))
                .bind(product_id)
                .execute(&mut *tx)
                .await;
            let _ = sqlx::query("DELETE FROM discrepancies WHERE id = $1")
                .bind(disc_id)
                .execute(&mut *tx)
                .await;
            applied_count += 1;
        }
    }

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('discrepancies_bulk_apply', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Массовая сверка остатков ({} поз.)", applied_count))
    .bind(format!(
        "Применены расхождения и обновлены остатки на складе по {} позициям",
        applied_count
    ))
    .execute(&mut *tx)
    .await;

    if let Err(e) = tx.commit().await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
        );
    }

    crate::gdrive::trigger_report_upload_silent(state.db.clone());
    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "message": format!("Остатки на складе успешно обновлены по {} позициям!", applied_count)
        })),
    )
}

pub async fn bulk_delete_discrepancies(
    State(state): State<SharedState>,
    Json(payload): Json<BulkDiscrepancyRequest>,
) -> impl IntoResponse {
    let ids = parse_ids_list(&payload.ids);
    if ids.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Не выбраны позиции для удаления" })),
        );
    }

    let mut deleted_count = 0u64;
    for disc_id in ids {
        if let Ok(r) = sqlx::query("DELETE FROM discrepancies WHERE id = $1")
            .bind(disc_id)
            .execute(&state.db)
            .await
        {
            deleted_count += r.rows_affected();
        }
    }

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('discrepancies_bulk_delete', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Удаление расхождений ({} поз.)", deleted_count))
    .bind(format!(
        "Очищено {} записей о расхождениях без изменения остатков",
        deleted_count
    ))
    .execute(&state.db)
    .await;

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "message": format!("Удалено {} расхождений из списка.", deleted_count)
        })),
    )
}

pub async fn list_logs(
    State(state): State<SharedState>,
    Query(params): Query<AuditLogsQuery>,
) -> impl IntoResponse {
    let page = params.page.unwrap_or(1).max(1);
    let limit = params.limit.unwrap_or(50).clamp(10, 200);
    let offset = (page - 1) * limit;

    let mut sql = "SELECT * FROM audit_logs WHERE 1=1".to_string();
    let mut count_sql = "SELECT COUNT(*) FROM audit_logs WHERE 1=1".to_string();

    if params.event_type != "all" {
        let condition = match params.event_type.as_str() {
            "sale" => " AND event_type IN ('sale', 'sale_refund', 'sale_edit', 'service_add', 'service_delete')",
            "auth" => " AND event_type IN ('owner_login', 'owner_login_failed', 'owner_logout', 'cashier_login', 'cashier_login_failed', 'owner_password_change')",
            "warehouse" => " AND event_type IN ('product_create', 'product_update', 'product_edit', 'product_delete', 'product_restock', 'product_defective', 'product_secret_sell', 'inventory_adjusted', 'revision')",
            "shift" => " AND event_type IN ('shift_open', 'shift_close', 'expense_add', 'expense_delete')",
            _ => "",
        };
        sql.push_str(condition);
        count_sql.push_str(condition);
    }

    if params.period == "today" {
        let period_cond = " AND created_at::date = ((NOW() AT TIME ZONE 'Asia/Tashkent')::date)";
        sql.push_str(period_cond);
        count_sql.push_str(period_cond);
    } else if params.period == "7days" {
        let period_cond = " AND created_at >= ((NOW() AT TIME ZONE 'Asia/Tashkent') - INTERVAL '7 days')";
        sql.push_str(period_cond);
        count_sql.push_str(period_cond);
    } else if params.period == "30days" {
        let period_cond = " AND created_at >= ((NOW() AT TIME ZONE 'Asia/Tashkent') - INTERVAL '30 days')";
        sql.push_str(period_cond);
        count_sql.push_str(period_cond);
    }

    if !params.search.trim().is_empty() {
        let s = format!("'%{}%'", params.search.trim().replace('\'', "''"));
        let search_cond = format!(
            " AND (action_title ILIKE {} OR details ILIKE {} OR user_name ILIKE {})",
            s, s, s
        );
        sql.push_str(&search_cond);
        count_sql.push_str(&search_cond);
    }

    sql.push_str(&format!(" ORDER BY id DESC LIMIT {} OFFSET {}", limit, offset));

    let total: i64 = sqlx::query_scalar(&count_sql)
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);

    let logs = sqlx::query_as::<_, AuditLog>(&sql)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();

    let pages = ((total as f64) / (limit as f64)).ceil() as i64;

    Json(json!({
        "success": true,
        "logs": logs,
        "total": total,
        "page": page,
        "pages": pages.max(1),
        "limit": limit
    }))
}

pub async fn export_logs(State(state): State<SharedState>) -> impl IntoResponse {
    let logs = sqlx::query_as::<_, AuditLog>("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 5000")
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();

    let mut csv = String::from(
        "\u{FEFF}ID;Дата и время;Тип события;Действие;Подробности;Пользователь;Отпечаток;IP адрес\n",
    );
    for l in logs {
        let dt = l
            .created_at
            .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
            .unwrap_or_default();
        let details = l.details.unwrap_or_default().replace(';', ",");
        let title = l.action_title.replace(';', ",");
        let user = l.user_name.unwrap_or_default();
        let dev = l.device_fingerprint.unwrap_or_default();
        let ip = l.ip_address.unwrap_or_default();
        csv.push_str(&format!(
            "{};{};{};{};{};{};{};{}\n",
            l.id, dt, l.event_type, title, details, user, dev, ip
        ));
    }

    Response::builder()
        .header("Content-Type", "text/csv; charset=utf-8")
        .header("Content-Disposition", "attachment; filename=\"audit_logs.csv\"")
        .body(csv)
        .unwrap()
}

pub async fn clear_logs(State(state): State<SharedState>) -> impl IntoResponse {
    let _ = sqlx::query("DELETE FROM audit_logs").execute(&state.db).await;
    Json(json!({ "success": true, "message": "Журнал аудита очищен" }))
}
