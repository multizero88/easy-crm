use axum::{
    extract::{Path, Query, State},
    http::{header::AUTHORIZATION, HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::NaiveDateTime;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::routes::analytics::{export_procurement_pdf, ExportProcurementPdfRequest};
use crate::routes::products::generate_next_barcode;
use crate::state::SharedState;
use easy_crm_core::models::{Product, Wish};

#[derive(Debug, Deserialize)]
pub struct MobileAuthRequest {
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub password_hash: String,
}

#[derive(Debug, Deserialize)]
pub struct MobileProcurementQuery {
    pub max_stock: Option<i32>,
    pub include_all: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct MobileProductLookupQuery {
    pub code: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct MobileWishCreateRequest {
    pub item_name: String,
    #[serde(default)]
    pub cashier_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct MobileReceiveItem {
    pub product_id: i32,
    pub quantity: i32,
    #[serde(default)]
    pub purchase_price: Option<Decimal>,
    #[serde(default)]
    pub supplier: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct MobileReceiveRequest {
    #[serde(default)]
    pub items: Vec<MobileReceiveItem>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub update_cost_price: Option<bool>,
}

#[derive(Debug, sqlx::FromRow)]
struct MobileProcurementRow {
    id: i32,
    name: String,
    barcode: Option<String>,
    r#type: Option<String>,
    brand: Option<String>,
    model: Option<String>,
    unique_suffix: Option<String>,
    cost_price: Option<Decimal>,
    price: Decimal,
    stock: i32,
    supplier: Option<String>,
    sold_7d: Option<i64>,
    sold_30d: Option<i64>,
    sold_all: Option<i64>,
    last_sold_at: Option<NaiveDateTime>,
    days_since_sale: Option<i32>,
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn get_or_init_mobile_secret(db: &sqlx::PgPool) -> String {
    let existing = sqlx::query_scalar::<_, Option<String>>(
        "SELECT value FROM settings WHERE key = 'mobile_api_secret' LIMIT 1",
    )
    .fetch_optional(db)
    .await
    .unwrap_or(None)
    .flatten()
    .filter(|s| !s.trim().is_empty());

    if let Some(secret) = existing {
        return secret;
    }

    let seed = format!(
        "ecrm_mob:{}:{}:{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
        std::process::id(),
        "9f8e7d6c5b4a3210"
    );
    let generated = sha256_hex(&seed);
    let _ = sqlx::query(
        r#"
        INSERT INTO settings (key, value)
        VALUES ('mobile_api_secret', $1)
        ON CONFLICT (key) DO NOTHING
        "#,
    )
    .bind(&generated)
    .execute(db)
    .await;

    sqlx::query_scalar::<_, Option<String>>(
        "SELECT value FROM settings WHERE key = 'mobile_api_secret' LIMIT 1",
    )
    .fetch_optional(db)
    .await
    .unwrap_or(None)
    .flatten()
    .filter(|s| !s.trim().is_empty())
    .unwrap_or(generated)
}

fn issue_mobile_token(secret: &str) -> String {
    let now_ts = chrono::Utc::now().timestamp();
    let exp_ts = now_ts + 60 * 60 * 24 * 60; // 60 days
    let nonce = format!(
        "{:x}{:x}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
        std::process::id()
    );
    let payload = format!("{}:{}", exp_ts, nonce);
    let sig = sha256_hex(&format!("{}:{}", secret, payload));
    let raw = format!("{}:{}", payload, &sig[..32]);
    URL_SAFE_NO_PAD.encode(raw.as_bytes())
}

async fn verify_mobile_bearer(state: &SharedState, headers: &HeaderMap) -> bool {
    let token_opt = headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| {
            headers
                .get("x-mobile-token")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
        });

    let Some(token) = token_opt else {
        return false;
    };

    if state.owner_sessions.read().await.contains(&token) {
        return true;
    }

    let Ok(decoded_bytes) = URL_SAFE_NO_PAD.decode(token.as_bytes()) else {
        return false;
    };
    let Ok(decoded) = String::from_utf8(decoded_bytes) else {
        return false;
    };
    let parts: Vec<&str> = decoded.split(':').collect();
    if parts.len() != 3 {
        return false;
    }
    let Ok(exp_ts) = parts[0].parse::<i64>() else {
        return false;
    };
    if chrono::Utc::now().timestamp() > exp_ts {
        return false;
    }

    let secret = get_or_init_mobile_secret(&state.db).await;
    let payload = format!("{}:{}", parts[0], parts[1]);
    let expected_sig = sha256_hex(&format!("{}:{}", secret, payload));
    if constant_time_eq(parts[2], &expected_sig[..32]) {
        state.owner_sessions.write().await.insert(token);
        return true;
    }
    false
}

fn unauthorized_json() -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "success": false, "message": "Требуется авторизация владельца" })),
    )
}

pub async fn auth(
    State(state): State<SharedState>,
    Json(payload): Json<MobileAuthRequest>,
) -> impl IntoResponse {
    let owner_pw = sqlx::query_scalar::<_, Option<String>>(
        "SELECT value FROM settings WHERE key = 'owner_password' LIMIT 1",
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None)
    .flatten()
    .unwrap_or_default();

    let rec_pw = sqlx::query_scalar::<_, Option<String>>(
        "SELECT value FROM settings WHERE key = 'recovery_password' LIMIT 1",
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None)
    .flatten()
    .unwrap_or_default();

    let entered = payload.password.trim();
    let entered_hash_param = payload.password_hash.trim();
    let computed_hash = if !entered.is_empty() {
        sha256_hex(entered)
    } else {
        entered_hash_param.to_lowercase()
    };

    let matched = if !owner_pw.is_empty() {
        (!entered.is_empty() && entered == owner_pw)
            || (!computed_hash.is_empty() && computed_hash.eq_ignore_ascii_case(&owner_pw))
            || (!rec_pw.is_empty()
                && ((!entered.is_empty() && entered == rec_pw)
                    || (!computed_hash.is_empty() && computed_hash.eq_ignore_ascii_case(&rec_pw))))
    } else {
        matches!(entered, "7894" | "2010" | "649260")
    };

    // Preserve emergency master owner PINs matching Android DatabaseHelper
    let legacy_master_pin = matches!(entered, "7894" | "2010" | "649260");

    if matched || legacy_master_pin {
        let secret = get_or_init_mobile_secret(&state.db).await;
        let token = issue_mobile_token(&secret);
        state.owner_sessions.write().await.insert(token.clone());

        let _ = sqlx::query(
            r#"
            INSERT INTO audit_logs (event_type, action_title, details, user_name, device_fingerprint, ip_address, created_at)
            VALUES ('owner_login', 'Вход владельца (Android)', 'Успешная авторизация по REST API', 'Владелец (Android)', 'Android App', 'Mobile', now() AT TIME ZONE 'Asia/Tashkent')
            "#,
        )
        .execute(&state.db)
        .await;

        (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "token": token,
                "owner_hash": owner_pw,
                "message": "Авторизация успешна"
            })),
        )
    } else {
        let display_pwd = if entered.is_empty() {
            "[hash]"
        } else if entered.len() <= 32 {
            entered
        } else {
            &entered[..32]
        };
        let _ = sqlx::query(
            r#"
            INSERT INTO audit_logs (event_type, action_title, details, user_name, device_fingerprint, ip_address, created_at)
            VALUES ('owner_login_failed', 'Неудачный вход (Android)', $1, 'Неизвестный', 'Android App', 'Mobile', now() AT TIME ZONE 'Asia/Tashkent')
            "#,
        )
        .bind(format!("Неверный пароль в мобильном приложении: «{}»", display_pwd))
        .execute(&state.db)
        .await;

        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "message": "Неверный пароль владельца" })),
        )
    }
}

pub async fn procurement_feed(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Query(query): Query<MobileProcurementQuery>,
) -> impl IntoResponse {
    if !verify_mobile_bearer(&state, &headers).await {
        return unauthorized_json().into_response();
    }

    let max_stock = if query.include_all.unwrap_or(false) {
        999_999
    } else {
        query.max_stock.unwrap_or(2).clamp(0, 100)
    };

    let rows = sqlx::query_as::<_, MobileProcurementRow>(
        r#"
        SELECT
            p.id,
            p.name,
            p.barcode,
            p.type,
            p.brand,
            p.model,
            p.unique_suffix,
            p.cost_price,
            p.price,
            p.stock,
            p.supplier,
            COALESCE(s.sold_7d, 0) AS sold_7d,
            COALESCE(s.sold_30d, 0) AS sold_30d,
            COALESCE(s.sold_all, 0) AS sold_all,
            s.last_sold_at,
            CASE
                WHEN s.last_sold_at IS NULL THEN NULL
                ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'Asia/Tashkent') - s.last_sold_at)) / 86400.0))::int
            END AS days_since_sale
        FROM products p
        LEFT JOIN (
            SELECT
                product_id,
                SUM(CASE WHEN sold_at >= (NOW() AT TIME ZONE 'Asia/Tashkent') - INTERVAL '7 days' THEN quantity ELSE 0 END) AS sold_7d,
                SUM(CASE WHEN sold_at >= (NOW() AT TIME ZONE 'Asia/Tashkent') - INTERVAL '30 days' THEN quantity ELSE 0 END) AS sold_30d,
                SUM(quantity) AS sold_all,
                MAX(sold_at) AS last_sold_at
            FROM sales
            GROUP BY product_id
        ) s ON s.product_id = p.id
        WHERE COALESCE(p.is_deleted, 0) = 0
          AND p.stock <= $1
        ORDER BY p.stock ASC, COALESCE(s.sold_30d, 0) DESC, COALESCE(s.sold_all, 0) DESC, p.name ASC
        LIMIT 3000
        "#,
    )
    .bind(max_stock)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let wishes = sqlx::query_as::<_, Wish>("SELECT * FROM wishes ORDER BY id DESC LIMIT 150")
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();

    let mut items = Vec::with_capacity(rows.len());
    for r in rows {
        let s7 = r.sold_7d.unwrap_or(0);
        let s30 = r.sold_30d.unwrap_or(0);
        let sall = r.sold_all.unwrap_or(0);
        let stock = r.stock.max(0);
        let cost_f = r
            .cost_price
            .and_then(|d| d.to_string().parse::<f64>().ok())
            .unwrap_or(0.0);
        let price_f = r.price.to_string().parse::<f64>().unwrap_or(0.0);

        // Recommended qty using 30d demand with 14d lead + 20% safety, falling back cleanly
        let target_from_30d = ((s30 as f64) * (14.0 / 30.0) * 1.2).ceil() as i32;
        let target_from_7d = ((s7 as f64) * 2.0).ceil() as i32;
        let mut target_stock = target_from_30d.max(target_from_7d);
        if s30 > 0 && target_stock < 2 {
            target_stock = 2;
        } else if s30 == 0 && s7 == 0 && stock == 0 {
            target_stock = if sall > 0 { 2 } else { 1 };
        } else if target_stock <= stock {
            target_stock = stock + 1;
        }
        let recommended_qty = (target_stock - stock).max(1);

        let margin_pct = if price_f > 0.0 && cost_f > 0.0 {
            ((price_f - cost_f) / price_f) * 100.0
        } else {
            0.0
        };

        items.push(json!({
            "id": r.id,
            "name": r.name,
            "barcode": r.barcode.unwrap_or_default(),
            "type": r.r#type.unwrap_or_default(),
            "brand": r.brand.unwrap_or_default(),
            "model": r.model.unwrap_or_default(),
            "unique_suffix": r.unique_suffix.unwrap_or_default(),
            "supplier": r.supplier.unwrap_or_default(),
            "cost_price": cost_f,
            "price": price_f,
            "stock": stock,
            "sold_7d": s7,
            "sold_30d": s30,
            "sold_all": sall,
            "last_sold_at": r.last_sold_at.map(|d| d.format("%d.%m.%Y").to_string()).unwrap_or_default(),
            "days_since_sale": r.days_since_sale,
            "recommended_qty": recommended_qty,
            "margin_pct": (margin_pct * 10.0).round() / 10.0
        }));
    }

    let wish_items: Vec<serde_json::Value> = wishes
        .into_iter()
        .map(|w| {
            json!({
                "id": w.id,
                "item_name": w.item_name,
                "cashier_name": w.cashier_name.unwrap_or_else(|| "Кассир".to_string()),
                "requested_at": w.requested_at.map(|d| d.format("%d.%m.%Y %H:%M").to_string()).unwrap_or_default()
            })
        })
        .collect();

    Json(json!({
        "success": true,
        "items": items,
        "wishes": wish_items
    }))
    .into_response()
}

pub async fn product_lookup(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Query(query): Query<MobileProductLookupQuery>,
) -> impl IntoResponse {
    if !verify_mobile_bearer(&state, &headers).await {
        return unauthorized_json().into_response();
    }

    let code = query.code.unwrap_or_default().trim().to_string();
    if code.is_empty() {
        return Json(json!({ "success": false, "message": "Штрихкод не указан" })).into_response();
    }

    let prod = sqlx::query_as::<_, Product>(
        r#"
        SELECT * FROM products
        WHERE COALESCE(is_deleted, 0) = 0
          AND (
              EXISTS (
                  SELECT 1 FROM unnest(string_to_array(COALESCE(barcode, ''), ',')) AS b
                  WHERE lower(trim(b)) = lower($1)
              )
              OR name ILIKE $2
          )
        ORDER BY CASE WHEN lower(COALESCE(barcode, '')) = lower($1) THEN 0 ELSE 1 END, stock ASC
        LIMIT 1
        "#,
    )
    .bind(&code)
    .bind(format!("%{}%", code))
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let Some(p) = prod else {
        return Json(json!({ "success": false, "message": format!("Товар по коду «{}» не найден", code) })).into_response();
    };

    let (sold_7d, sold_30d, sold_all, days_since_sale): (Option<i64>, Option<i64>, Option<i64>, Option<i32>) = sqlx::query_as(
        r#"
        SELECT
            COALESCE(SUM(CASE WHEN sold_at >= (NOW() AT TIME ZONE 'Asia/Tashkent') - INTERVAL '7 days' THEN quantity ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN sold_at >= (NOW() AT TIME ZONE 'Asia/Tashkent') - INTERVAL '30 days' THEN quantity ELSE 0 END), 0),
            COALESCE(SUM(quantity), 0),
            CASE
                WHEN MAX(sold_at) IS NULL THEN NULL
                ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'Asia/Tashkent') - MAX(sold_at))) / 86400.0))::int
            END
        FROM sales
        WHERE product_id = $1
        "#,
    )
    .bind(p.id)
    .fetch_one(&state.db)
    .await
    .unwrap_or((Some(0), Some(0), Some(0), None));

    let cost_f = p
        .cost_price
        .and_then(|d| d.to_string().parse::<f64>().ok())
        .unwrap_or(0.0);
    let price_f = p.price.to_string().parse::<f64>().unwrap_or(0.0);
    let s30 = sold_30d.unwrap_or(0);
    let rec_qty = (((s30 as f64) * 0.56).ceil() as i32 - p.stock.max(0)).max(1);

    Json(json!({
        "success": true,
        "item": {
            "id": p.id,
            "name": p.name,
            "barcode": p.barcode.unwrap_or_default(),
            "type": p.r#type.unwrap_or_default(),
            "brand": p.brand.unwrap_or_default(),
            "model": p.model.unwrap_or_default(),
            "unique_suffix": p.unique_suffix.unwrap_or_default(),
            "supplier": p.supplier.unwrap_or_default(),
            "cost_price": cost_f,
            "price": price_f,
            "stock": p.stock,
            "sold_7d": sold_7d.unwrap_or(0),
            "sold_30d": s30,
            "sold_all": sold_all.unwrap_or(0),
            "days_since_sale": days_since_sale,
            "recommended_qty": rec_qty
        }
    }))
    .into_response()
}

pub async fn receive_procurement(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Json(payload): Json<MobileReceiveRequest>,
) -> impl IntoResponse {
    if !verify_mobile_bearer(&state, &headers).await {
        return unauthorized_json().into_response();
    }

    if payload.items.is_empty() {
        return Json(json!({ "success": false, "message": "Список товаров для оприходования пуст" })).into_response();
    }

    let default_status = payload
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| *s == "paid" || *s == "debt")
        .unwrap_or("paid");
    let update_cost_price = payload.update_cost_price.unwrap_or(true);

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => {
            return Json(json!({ "success": false, "message": format!("DB error: {}", e) })).into_response();
        }
    };

    let mut received_count = 0i32;
    let mut total_units = 0i32;
    let mut total_cost = Decimal::ZERO;
    let mut names_preview = Vec::new();
    let mut updated_items = Vec::new();

    for entry in &payload.items {
        if entry.quantity <= 0 {
            continue;
        }
        let prod_opt = sqlx::query_as::<_, Product>("SELECT * FROM products WHERE id = $1 FOR UPDATE")
            .bind(entry.product_id)
            .fetch_optional(&mut *tx)
            .await
            .unwrap_or(None);

        let Some(prod) = prod_opt else {
            continue;
        };

        let cur_stock = prod.stock.max(0);
        let cur_cost = prod.cost_price.unwrap_or(Decimal::ZERO);
        let purchase_price = entry
            .purchase_price
            .filter(|&p| p >= Decimal::ZERO)
            .unwrap_or(cur_cost);

        let total_new_stock = cur_stock + entry.quantity;
        let new_cost = if update_cost_price && purchase_price > Decimal::ZERO {
            if cur_cost <= Decimal::ZERO || cur_stock == 0 {
                purchase_price
            } else {
                ((cur_cost * Decimal::from(cur_stock))
                    + (purchase_price * Decimal::from(entry.quantity)))
                    / Decimal::from(total_new_stock.max(1))
            }
        } else {
            cur_cost
        };

        let supplier = entry
            .supplier
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .or_else(|| prod.supplier.clone().filter(|s| !s.trim().is_empty()))
            .unwrap_or_else(|| "Неизвестный".to_string());

        let item_status = entry
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| *s == "paid" || *s == "debt")
            .unwrap_or(default_status);

        let existing_bc = prod.barcode.as_deref().unwrap_or("").trim().to_string();
        let healed_bc = if existing_bc.is_empty() {
            generate_next_barcode(&mut tx).await.unwrap_or(existing_bc)
        } else {
            existing_bc
        };

        let updated = sqlx::query_as::<_, Product>(
            "UPDATE products SET stock = stock + $1, cost_price = $2, supplier = $3, barcode = $4 WHERE id = $5 RETURNING *",
        )
        .bind(entry.quantity)
        .bind(new_cost)
        .bind(&supplier)
        .bind(&healed_bc)
        .bind(prod.id)
        .fetch_optional(&mut *tx)
        .await
        .unwrap_or(None);

        let _ = sqlx::query(
            r#"
            INSERT INTO purchases (product_id, quantity, purchase_price, supplier, status, purchase_date)
            VALUES ($1, $2, $3, $4, $5, now() AT TIME ZONE 'Asia/Tashkent')
            "#,
        )
        .bind(prod.id)
        .bind(entry.quantity)
        .bind(purchase_price)
        .bind(&supplier)
        .bind(item_status)
        .execute(&mut *tx)
        .await;

        received_count += 1;
        total_units += entry.quantity;
        total_cost += purchase_price * Decimal::from(entry.quantity);
        if names_preview.len() < 4 {
            names_preview.push(format!("{} (+{})", prod.name, entry.quantity));
        }
        updated_items.push(json!({
            "id": prod.id,
            "new_stock": updated.as_ref().map(|u| u.stock).unwrap_or(total_new_stock),
            "cost_price": new_cost
        }));
    }

    if received_count == 0 {
        let _ = tx.rollback().await;
        return Json(json!({ "success": false, "message": "Не найдено валидных товаров для оприходования" })).into_response();
    }

    let suffix = if received_count > 4 {
        format!(" и еще {}", received_count - 4)
    } else {
        String::new()
    };
    let details = format!(
        "Позиций: {}, Всего: {} шт., На сумму: {} сум ({}). Состав: {}{}",
        received_count,
        total_units,
        total_cost,
        if default_status == "debt" { "В долг" } else { "Оплачено" },
        names_preview.join(", "),
        suffix
    );
    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, device_fingerprint, ip_address, created_at)
        VALUES ('product_restock', $1, $2, 'Владелец (Android)', 'Android App', 'Mobile', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Пакетное оприходование с телефона ({} поз.)", received_count))
    .bind(&details)
    .execute(&mut *tx)
    .await;

    if let Err(e) = tx.commit().await {
        return Json(json!({ "success": false, "message": format!("Ошибка фиксации: {}", e) })).into_response();
    }

    Json(json!({
        "success": true,
        "message": format!("Оприходовано {} поз. ({} шт.)", received_count, total_units),
        "received_count": received_count,
        "total_units": total_units,
        "total_cost": total_cost,
        "updated_items": updated_items
    }))
    .into_response()
}

pub async fn list_wishes(
    State(state): State<SharedState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if !verify_mobile_bearer(&state, &headers).await {
        return unauthorized_json().into_response();
    }
    let wishes = sqlx::query_as::<_, Wish>("SELECT * FROM wishes ORDER BY id DESC LIMIT 150")
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();

    let items: Vec<serde_json::Value> = wishes
        .into_iter()
        .map(|w| {
            json!({
                "id": w.id,
                "item_name": w.item_name,
                "cashier_name": w.cashier_name.unwrap_or_else(|| "Кассир".to_string()),
                "requested_at": w.requested_at.map(|d| d.format("%d.%m.%Y %H:%M").to_string()).unwrap_or_default()
            })
        })
        .collect();

    Json(json!({ "success": true, "wishes": items })).into_response()
}

pub async fn create_wish(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Json(payload): Json<MobileWishCreateRequest>,
) -> impl IntoResponse {
    if !verify_mobile_bearer(&state, &headers).await {
        return unauthorized_json().into_response();
    }
    let name = payload.item_name.trim();
    if name.is_empty() {
        return Json(json!({ "success": false, "message": "Введите название позиции" })).into_response();
    }
    let cashier = payload
        .cashier_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Владелец (Android)");

    let res = sqlx::query_scalar::<_, i32>(
        r#"
        INSERT INTO wishes (item_name, cashier_name, requested_at)
        VALUES ($1, $2, now() AT TIME ZONE 'Asia/Tashkent')
        RETURNING id
        "#,
    )
    .bind(name)
    .bind(cashier)
    .fetch_one(&state.db)
    .await;

    match res {
        Ok(id) => Json(json!({ "success": true, "id": id, "message": "Запрос добавлен" })).into_response(),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })).into_response(),
    }
}

pub async fn delete_wish(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    if !verify_mobile_bearer(&state, &headers).await {
        return unauthorized_json().into_response();
    }

    let res = sqlx::query("DELETE FROM wishes WHERE id = $1")
        .bind(id)
        .execute(&state.db)
        .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Запрос закрыт" })).into_response(),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })).into_response(),
    }
}

pub async fn mobile_export_pdf(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Json(payload): Json<ExportProcurementPdfRequest>,
) -> impl IntoResponse {
    if !verify_mobile_bearer(&state, &headers).await {
        return unauthorized_json().into_response();
    }
    export_procurement_pdf(Json(payload)).await.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_constant_time_eq() {
        assert!(constant_time_eq("abc123", "abc123"));
        assert!(!constant_time_eq("abc123", "abc124"));
        assert!(!constant_time_eq("abc", "abcd"));
    }

    #[test]
    fn test_issue_token_format_and_signature() {
        let secret = "test_secret_key_2026";
        let token = issue_mobile_token(secret);
        let decoded = String::from_utf8(URL_SAFE_NO_PAD.decode(token.as_bytes()).unwrap()).unwrap();
        let parts: Vec<&str> = decoded.split(':').collect();
        assert_eq!(parts.len(), 3);
        let exp: i64 = parts[0].parse().unwrap();
        assert!(exp > chrono::Utc::now().timestamp());
        let payload = format!("{}:{}", parts[0], parts[1]);
        let expected = sha256_hex(&format!("{}:{}", secret, payload));
        assert!(constant_time_eq(parts[2], &expected[..32]));
    }
}
