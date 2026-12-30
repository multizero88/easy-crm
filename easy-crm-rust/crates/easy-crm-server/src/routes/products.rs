use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::json;
use crate::state::SharedState;
use easy_crm_core::models::Product;

#[derive(Debug, Deserialize)]
pub struct ProductQuery {
    pub q: Option<String>,
    pub limit: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct ProductStats {
    cnt: i64,
    max_id: i32,
    sum_stock: i64,
    hash_sum: i64,
}

#[derive(Debug, Deserialize)]
pub struct CreateProductRequest {
    #[serde(default)]
    pub name: String,
    pub price: Decimal,
    #[serde(default)]
    pub stock: i32,
    pub barcode: Option<String>,
    pub cost_price: Option<Decimal>,
    pub supplier: Option<String>,
    pub r#type: Option<String>,
    pub brand: Option<String>,
    pub model: Option<String>,
    #[serde(alias = "suffix")]
    pub unique_suffix: Option<String>,
    pub further_spec: Option<String>,
    pub note: Option<String>,
}

fn build_product_name(
    explicit_name: &str,
    p_type: &str,
    brand: &str,
    model: &str,
    suffix: &str,
    further: &str,
) -> String {
    let trimmed = explicit_name.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    [p_type, brand, model, suffix, further]
        .into_iter()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn product_display_name(p: &Product) -> String {
    if !p.name.trim().is_empty() {
        return p.name.trim().to_string();
    }
    let assembled = build_product_name(
        "",
        p.r#type.as_deref().unwrap_or(""),
        p.brand.as_deref().unwrap_or(""),
        p.model.as_deref().unwrap_or(""),
        p.unique_suffix.as_deref().unwrap_or(""),
        p.further_spec.as_deref().unwrap_or(""),
    );
    if assembled.is_empty() {
        "Товар".to_string()
    } else {
        assembled
    }
}

async fn find_barcode_conflict(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    barcode_input: &str,
    exclude_id: i32,
) -> Option<(i32, String, String)> {
    for raw_bc in barcode_input.split(',') {
        let candidate = raw_bc.trim();
        if candidate.is_empty() {
            continue;
        }
        let found = sqlx::query_as::<_, Product>(
            r#"
            SELECT * FROM products
            WHERE (is_deleted = 0 OR is_deleted IS NULL)
              AND ($2 < 0 OR id != $2)
              AND EXISTS (
                  SELECT 1
                  FROM unnest(string_to_array(COALESCE(barcode, ''), ',')) AS b
                  WHERE trim(b) = $1
              )
            LIMIT 1
            "#,
        )
        .bind(candidate)
        .bind(exclude_id)
        .fetch_optional(&mut **tx)
        .await
        .unwrap_or(None);

        if let Some(p) = found {
            return Some((p.id, product_display_name(&p), candidate.to_string()));
        }
    }
    None
}

pub(crate) async fn generate_next_barcode(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<String, sqlx::Error> {
    // Serialize auto-barcode assignment across concurrent requests so two PCs never get the same number
    sqlx::query("SELECT pg_advisory_xact_lock(80001)")
        .execute(&mut **tx)
        .await?;

    let max_existing: i64 = sqlx::query_scalar(
        r#"
        SELECT COALESCE(MAX(t.token::bigint), 80000)
        FROM products,
             LATERAL unnest(string_to_array(COALESCE(barcode, ''), ',')) AS raw_token(val),
             LATERAL (SELECT trim(raw_token.val) AS token) t
        WHERE t.token ~ '^[0-9]{5,6}$'
          AND t.token::bigint >= 80000
          AND t.token::bigint < 1000000
        "#,
    )
    .fetch_one(&mut **tx)
    .await?;

    let mut num = std::cmp::max(80001, max_existing + 1);
    loop {
        let candidate = num.to_string();
        let exists: Option<i32> = sqlx::query_scalar(
            r#"
            SELECT id FROM products
            WHERE EXISTS (
                SELECT 1
                FROM unnest(string_to_array(COALESCE(barcode, ''), ',')) AS b
                WHERE trim(b) = $1
            )
            LIMIT 1
            "#,
        )
        .bind(&candidate)
        .fetch_optional(&mut **tx)
        .await?;

        if exists.is_none() {
            return Ok(candidate);
        }
        num += 1;
    }
}

pub async fn list(
    headers: HeaderMap,
    State(state): State<SharedState>,
    Query(query): Query<ProductQuery>,
) -> impl IntoResponse {
    if query.q.is_none() && query.limit.is_none() {
        let stats: Option<ProductStats> = sqlx::query_as::<_, ProductStats>(
            r#"
            SELECT 
                COUNT(*) as cnt,
                COALESCE(MAX(id), 0) as max_id,
                COALESCE(SUM(stock), 0) as sum_stock,
                COALESCE(SUM(hashtext(name || COALESCE(barcode, '') || price::text || stock::text || COALESCE(unique_suffix, '') || COALESCE(type, ''))), 0) as hash_sum
            FROM products 
            WHERE is_deleted = 0 OR is_deleted IS NULL
            "#
        )
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);

        let etag = if let Some(s) = stats {
            format!("\"prod-{}-{}-{}-{}\"", s.cnt, s.max_id, s.sum_stock, s.hash_sum)
        } else {
            "\"prod-0\"".to_string()
        };

        if let Some(if_none_match) = headers.get(header::IF_NONE_MATCH) {
            if let Ok(client_etag) = if_none_match.to_str() {
                let clean_client = client_etag.trim().trim_start_matches("W/");
                let clean_etag = etag.trim().trim_start_matches("W/");
                if clean_client == clean_etag {
                    return (
                        StatusCode::NOT_MODIFIED,
                        [(header::ETAG, etag)],
                    ).into_response();
                }
            }
        }

        let products = sqlx::query_as::<_, Product>(
            r#"
            SELECT * FROM products 
            WHERE is_deleted = 0 OR is_deleted IS NULL
            ORDER BY stock DESC, name ASC
            "#
        )
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();

        return (
            StatusCode::OK,
            [(header::ETAG, etag)],
            Json(products),
        ).into_response();
    }

    let products = if let Some(q) = query.q {
        let pattern = format!("%{}%", q.trim());
        let limit = query.limit.unwrap_or(200);
        sqlx::query_as::<_, Product>(
            r#"
            SELECT * FROM products 
            WHERE (is_deleted = 0 OR is_deleted IS NULL)
              AND (name ILIKE $1 OR barcode ILIKE $1 OR model ILIKE $1 OR brand ILIKE $1)
            ORDER BY stock DESC, name ASC
            LIMIT $2
            "#
        )
        .bind(pattern)
        .bind(limit)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default()
    } else if let Some(limit) = query.limit {
        sqlx::query_as::<_, Product>(
            r#"
            SELECT * FROM products 
            WHERE is_deleted = 0 OR is_deleted IS NULL
            ORDER BY stock DESC, name ASC
            LIMIT $1
            "#
        )
        .bind(limit)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default()
    } else {
        vec![]
    };

    (StatusCode::OK, Json(products)).into_response()
}

pub async fn get_by_code_or_id(
    State(state): State<SharedState>,
    Path(identifier): Path<String>,
) -> impl IntoResponse {
    let code = identifier.trim();
    
    // First try by exact barcode
    let mut product = sqlx::query_as::<_, Product>(
        "SELECT * FROM products WHERE barcode = $1 AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1"
    )
    .bind(code)
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    // If not found and code is numeric, try by product ID
    if product.is_none() {
        if let Ok(id) = code.parse::<i32>() {
            product = sqlx::query_as::<_, Product>(
                "SELECT * FROM products WHERE id = $1 AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1"
            )
            .bind(id)
            .fetch_optional(&state.db)
            .await
            .unwrap_or(None);
        }
    }

    match product {
        Some(p) => Json(json!({ "success": true, "product": p })),
        None => Json(json!({ "success": false, "message": "Товар не найден" })),
    }
}

pub async fn create(
    State(state): State<SharedState>,
    Json(payload): Json<CreateProductRequest>,
) -> impl IntoResponse {
    let clean_type = payload.r#type.as_deref().unwrap_or("").trim();
    let clean_brand = payload.brand.as_deref().unwrap_or("").trim();
    let clean_model = payload.model.as_deref().unwrap_or("").trim();
    let clean_suffix = payload.unique_suffix.as_deref().unwrap_or("").trim();
    let clean_further = payload.further_spec.as_deref().unwrap_or("").trim();
    let clean_note = payload.note.as_deref().unwrap_or("").trim();
    let clean_supplier = payload.supplier.as_deref().unwrap_or("").trim();
    let cost_price = payload.cost_price.unwrap_or(Decimal::ZERO);

    let final_name = build_product_name(
        &payload.name,
        clean_type,
        clean_brand,
        clean_model,
        clean_suffix,
        clean_further,
    );

    if final_name.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Название товара обязательно (заполните хотя бы тип, фирму или модель)" })),
        )
            .into_response();
    }
    if payload.price < Decimal::ZERO {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Некорректная цена продажи товара" })),
        )
            .into_response();
    }
    if cost_price < Decimal::ZERO {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Некорректная себестоимость товара" })),
        )
            .into_response();
    }
    if payload.stock < 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Некорректное количество на складе" })),
        )
            .into_response();
    }

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("Ошибка БД: {}", e) })),
            )
                .into_response();
        }
    };

    let barcode_input = payload.barcode.as_deref().unwrap_or("").trim();
    if !barcode_input.is_empty() {
        if let Some((dup_id, dup_name, conflict_bc)) = find_barcode_conflict(&mut tx, barcode_input, -1).await {
            let _ = tx.rollback().await;
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "success": false,
                    "is_duplicate": true,
                    "product_id": dup_id,
                    "product_name": dup_name,
                    "message": format!("Штрихкод '{}' уже зарегистрирован за товаром '{}'.", conflict_bc, dup_name)
                })),
            )
                .into_response();
        }
    }

    // Check duplicate by structured attributes (or exact name when structured fields are empty)
    let has_structured = !clean_brand.is_empty() || !clean_model.is_empty() || !clean_suffix.is_empty() || !clean_further.is_empty();
    let existing_dup = if has_structured {
        sqlx::query_as::<_, Product>(
            r#"
            SELECT * FROM products
            WHERE (is_deleted = 0 OR is_deleted IS NULL)
              AND LOWER(COALESCE(type, '')) = LOWER($1)
              AND LOWER(COALESCE(brand, '')) = LOWER($2)
              AND LOWER(COALESCE(model, '')) = LOWER($3)
              AND LOWER(COALESCE(unique_suffix, '')) = LOWER($4)
              AND LOWER(COALESCE(further_spec, '')) = LOWER($5)
              AND LOWER(COALESCE(note, '')) = LOWER($6)
            LIMIT 1
            "#,
        )
        .bind(clean_type)
        .bind(clean_brand)
        .bind(clean_model)
        .bind(clean_suffix)
        .bind(clean_further)
        .bind(clean_note)
        .fetch_optional(&mut *tx)
        .await
        .unwrap_or(None)
    } else {
        sqlx::query_as::<_, Product>(
            r#"
            SELECT * FROM products
            WHERE (is_deleted = 0 OR is_deleted IS NULL)
              AND LOWER(COALESCE(type, '')) = LOWER($1)
              AND LOWER(COALESCE(name, '')) = LOWER($2)
            LIMIT 1
            "#,
        )
        .bind(clean_type)
        .bind(&final_name)
        .fetch_optional(&mut *tx)
        .await
        .unwrap_or(None)
    };

    if let Some(dup) = existing_dup {
        let dup_name = product_display_name(&dup);
        let _ = tx.rollback().await;
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "success": false,
                "is_duplicate": true,
                "product_id": dup.id,
                "product_name": dup_name,
                "message": format!("Товар '{}' уже существует на складе.", dup_name)
            })),
        )
            .into_response();
    }

    let final_barcode = if barcode_input.is_empty() {
        match generate_next_barcode(&mut tx).await {
            Ok(bc) => bc,
            Err(e) => {
                let _ = tx.rollback().await;
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "success": false, "message": format!("Ошибка генерации штрихкода: {}", e) })),
                )
                    .into_response();
            }
        }
    } else {
        barcode_input
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", ")
    };

    let created = match sqlx::query_as::<_, Product>(
        r#"
        INSERT INTO products (name, price, stock, barcode, cost_price, supplier, type, brand, model, unique_suffix, further_spec, note, is_deleted)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 0)
        RETURNING *
        "#,
    )
    .bind(&final_name)
    .bind(payload.price)
    .bind(payload.stock)
    .bind(&final_barcode)
    .bind(cost_price)
    .bind(clean_supplier)
    .bind(clean_type)
    .bind(clean_brand)
    .bind(clean_model)
    .bind(clean_suffix)
    .bind(clean_further)
    .bind(clean_note)
    .fetch_one(&mut *tx)
    .await
    {
        Ok(p) => p,
        Err(e) => {
            let _ = tx.rollback().await;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("Ошибка добавления товара: {}", e) })),
            )
                .into_response();
        }
    };

    if payload.stock > 0 {
        let sup_val = if clean_supplier.is_empty() { "Не указан" } else { clean_supplier };
        let _ = sqlx::query(
            r#"
            INSERT INTO purchases (product_id, quantity, purchase_price, supplier, status, purchase_date)
            VALUES ($1, $2, $3, $4, 'paid', now() AT TIME ZONE 'Asia/Tashkent')
            "#,
        )
        .bind(created.id)
        .bind(payload.stock)
        .bind(cost_price)
        .bind(sup_val)
        .execute(&mut *tx)
        .await;
    }

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('product_create', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Новый товар: {}", final_name))
    .bind(format!(
        "Создан товар: '{}' (арт. {}), кол-во: {} шт., закуп: {} сум, продажа: {} сум, поставщик: '{}'",
        final_name,
        final_barcode,
        payload.stock,
        cost_price,
        payload.price,
        if clean_supplier.is_empty() { "Не указан" } else { clean_supplier }
    ))
    .execute(&mut *tx)
    .await;

    if let Err(e) = tx.commit().await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка сохранения: {}", e) })),
        )
            .into_response();
    }

    (
        StatusCode::OK,
        Json(json!({ "success": true, "message": "Товар создан", "product": created })),
    )
        .into_response()
}

/// Computes how many units should be recorded as a restock when editing product stock.
fn compute_edit_restock_delta(prev_stock: i32, new_stock: i32) -> Option<i32> {
    let base = prev_stock.max(0);
    if new_stock > base {
        Some(new_stock - base)
    } else {
        None
    }
}

pub async fn update(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
    Json(payload): Json<CreateProductRequest>,
) -> impl IntoResponse {
    let clean_type = payload.r#type.as_deref().unwrap_or("").trim();
    let clean_brand = payload.brand.as_deref().unwrap_or("").trim();
    let clean_model = payload.model.as_deref().unwrap_or("").trim();
    let clean_suffix = payload.unique_suffix.as_deref().unwrap_or("").trim();
    let clean_further = payload.further_spec.as_deref().unwrap_or("").trim();
    let clean_note = payload.note.as_deref().unwrap_or("").trim();
    let clean_supplier = payload.supplier.as_deref().unwrap_or("").trim();
    let cost_price = payload.cost_price.unwrap_or(Decimal::ZERO);

    let final_name = build_product_name(
        &payload.name,
        clean_type,
        clean_brand,
        clean_model,
        clean_suffix,
        clean_further,
    );

    if final_name.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Название товара обязательно" })),
        )
            .into_response();
    }
    if payload.price < Decimal::ZERO || cost_price < Decimal::ZERO || payload.stock < 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Цена, себестоимость и количество не могут быть отрицательными" })),
        )
            .into_response();
    }

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("Ошибка БД: {}", e) })),
            )
                .into_response();
        }
    };

    let prev_row = sqlx::query_as::<_, (i32, Option<Decimal>, Option<String>)>(
        "SELECT stock, cost_price, supplier FROM products WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await;

    let (prev_stock, prev_cost, prev_supplier) = match prev_row {
        Ok(Some(r)) => r,
        Ok(None) => {
            let _ = tx.rollback().await;
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "success": false, "message": "Товар не найден" })),
            )
                .into_response();
        }
        Err(e) => {
            let _ = tx.rollback().await;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("Ошибка БД: {}", e) })),
            )
                .into_response();
        }
    };

    let barcode_input = payload.barcode.as_deref().unwrap_or("").trim();
    if !barcode_input.is_empty() {
        if let Some((dup_id, dup_name, conflict_bc)) = find_barcode_conflict(&mut tx, barcode_input, id).await {
            let _ = tx.rollback().await;
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "success": false,
                    "is_duplicate": true,
                    "product_id": dup_id,
                    "product_name": dup_name,
                    "message": format!("Штрихкод '{}' уже зарегистрирован за другим товаром '{}'.", conflict_bc, dup_name)
                })),
            )
                .into_response();
        }
    }

    let final_barcode = if barcode_input.is_empty() {
        match generate_next_barcode(&mut tx).await {
            Ok(bc) => bc,
            Err(e) => {
                let _ = tx.rollback().await;
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "success": false, "message": format!("Ошибка генерации штрихкода: {}", e) })),
                )
                    .into_response();
            }
        }
    } else {
        barcode_input
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", ")
    };

    let updated = match sqlx::query_as::<_, Product>(
        r#"
        UPDATE products 
        SET name = $1, price = $2, stock = $3, barcode = $4, cost_price = $5,
            supplier = $6, type = $7, brand = $8, model = $9, unique_suffix = $10,
            further_spec = $11, note = $12
        WHERE id = $13
        RETURNING *
        "#,
    )
    .bind(&final_name)
    .bind(payload.price)
    .bind(payload.stock)
    .bind(&final_barcode)
    .bind(cost_price)
    .bind(clean_supplier)
    .bind(clean_type)
    .bind(clean_brand)
    .bind(clean_model)
    .bind(clean_suffix)
    .bind(clean_further)
    .bind(clean_note)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    {
        Ok(Some(p)) => p,
        Ok(None) => {
            let _ = tx.rollback().await;
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "success": false, "message": "Товар не найден" })),
            )
                .into_response();
        }
        Err(e) => {
            let _ = tx.rollback().await;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("Ошибка обновления: {}", e) })),
            )
                .into_response();
        }
    };

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('product_edit', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#,
    )
    .bind(format!("Изменение товара: {}", final_name))
    .bind(format!(
        "Арт.: {} | Цена: {} сум | Себестоимость: {} сум | Остаток: {} шт. | Поставщик: '{}'",
        final_barcode, payload.price, cost_price, payload.stock, clean_supplier
    ))
    .execute(&mut *tx)
    .await;

    let added_qty_opt = compute_edit_restock_delta(prev_stock, payload.stock);
    if let Some(added_qty) = added_qty_opt {
        let purchase_price = if cost_price > Decimal::ZERO {
            cost_price
        } else {
            prev_cost.unwrap_or(Decimal::ZERO)
        };
        let purchase_supplier = if !clean_supplier.is_empty() {
            clean_supplier
        } else {
            prev_supplier
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Неизвестный")
        };

        let _ = sqlx::query(
            r#"
            INSERT INTO purchases (product_id, quantity, purchase_price, supplier, status, purchase_date)
            VALUES ($1, $2, $3, $4, 'paid', now() AT TIME ZONE 'Asia/Tashkent')
            "#,
        )
        .bind(id)
        .bind(added_qty)
        .bind(purchase_price)
        .bind(purchase_supplier)
        .execute(&mut *tx)
        .await;

        let _ = sqlx::query(
            r#"
            INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
            VALUES ('product_restock', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
            "#,
        )
        .bind(format!("Оприходование товара: {}", final_name))
        .bind(format!(
            "Поступило при редактировании: +{} шт. ({} -> {}) по цене {} сум (Поставщик: {})",
            added_qty, prev_stock, payload.stock, purchase_price, purchase_supplier
        ))
        .execute(&mut *tx)
        .await;
    }

    if let Err(e) = tx.commit().await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Ошибка сохранения: {}", e) })),
        )
            .into_response();
    }

    let msg = match added_qty_opt {
        Some(q) => format!("Товар обновлен (+{} шт. оформлено как пополнение)", q),
        None => "Товар обновлен".to_string(),
    };

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "message": msg,
            "restock_recorded": added_qty_opt.is_some(),
            "restocked_quantity": added_qty_opt.unwrap_or(0),
            "product": updated
        })),
    )
        .into_response()
}

pub async fn delete(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
) -> impl IntoResponse {
    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => return Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    };

    let prod = sqlx::query_as::<_, Product>("SELECT * FROM products WHERE id = $1 FOR UPDATE")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .unwrap_or(None);

    let Some(prod) = prod else {
        let _ = tx.rollback().await;
        return Json(json!({ "success": false, "message": "Товар не найден" }));
    };

    let already_deleted = prod.is_deleted.unwrap_or(0) != 0;

    if let Err(e) = sqlx::query("UPDATE products SET is_deleted = 1 WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
    {
        let _ = tx.rollback().await;
        return Json(json!({ "success": false, "message": format!("Ошибка: {}", e) }));
    }

    if !already_deleted {
        let disp_name = product_display_name(&prod);
        let bc = prod.barcode.as_deref().unwrap_or("").trim();
        let bc_disp = if bc.is_empty() { "—" } else { bc };
        let _ = sqlx::query(
            r#"
            INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
            VALUES ('product_delete', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
            "#,
        )
        .bind(format!("Удаление товара: {}", disp_name))
        .bind(format!(
            "Товар '{}' (арт. {}) удален со склада. Остаток: {} шт. | Цена: {} сум",
            disp_name, bc_disp, prod.stock, prod.price
        ))
        .execute(&mut *tx)
        .await;
    }

    if let Err(e) = tx.commit().await {
        return Json(json!({ "success": false, "message": format!("Ошибка: {}", e) }));
    }

    Json(json!({ "success": true, "message": "Товар удален" }))
}

#[derive(Debug, serde::Serialize)]
pub struct ProductHistoryEvent {
    pub r#type: String,
    pub date: Option<chrono::NaiveDateTime>,
    pub title: String,
    pub details: String,
}

pub async fn history(
    State(state): State<SharedState>,
    Path(identifier): Path<String>,
) -> impl IntoResponse {
    let clean_id = identifier.trim();
    let mut product = None;

    if let Ok(id) = clean_id.parse::<i32>() {
        product = sqlx::query_as::<_, Product>(
            "SELECT * FROM products WHERE id = $1 LIMIT 1"
        )
        .bind(id)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);
    }

    if product.is_none() {
        product = sqlx::query_as::<_, Product>(
            "SELECT * FROM products WHERE barcode = $1 LIMIT 1"
        )
        .bind(clean_id)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);
    }

    let prod = match product {
        Some(p) => p,
        None => return Json(json!({ "success": false, "message": "Товар не найден" })),
    };

    let p_id = prod.id;

    let purchases = sqlx::query_as::<_, easy_crm_core::models::Purchase>(
        "SELECT * FROM purchases WHERE product_id = $1 ORDER BY purchase_date DESC"
    )
    .bind(p_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let sales = sqlx::query_as::<_, easy_crm_core::models::Sale>(
        "SELECT * FROM sales WHERE product_id = $1 ORDER BY sold_at DESC"
    )
    .bind(p_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let write_offs = sqlx::query_as::<_, easy_crm_core::models::WriteOff>(
        "SELECT * FROM write_offs WHERE product_id = $1 ORDER BY created_at DESC"
    )
    .bind(p_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut events = Vec::new();

    if let Some(dt) = prod.created_at {
        events.push(ProductHistoryEvent {
            r#type: "creation".into(),
            date: Some(dt),
            title: "Товар внесен в базу данных".into(),
            details: format!("Начальный остаток: {} шт., Цена продажи: {} сум", prod.stock, prod.price),
        });
    }

    for p in purchases {
        events.push(ProductHistoryEvent {
            r#type: "purchase".into(),
            date: p.purchase_date,
            title: format!("Поступление товара (+{} шт.)", p.quantity),
            details: format!("Количество: {} шт., Закуп: {} сум, Поставщик: {}, Статус: {}",
                p.quantity, p.purchase_price, p.supplier.as_deref().unwrap_or("—"),
                if p.status.as_deref() == Some("paid") { "Оплачено" } else { "Долг" }),
        });
    }

    for s in sales {
        let pm = match s.payment_method.as_deref() {
            Some("cash") => "Наличные",
            Some("card") => "Карта",
            Some("transfer") => "Перевод",
            _ => "Другое",
        };
        events.push(ProductHistoryEvent {
            r#type: "sale".into(),
            date: s.sold_at,
            title: format!("Продажа товара (-{} шт.) (Смена №{})", s.quantity, s.shift_id.unwrap_or(0)),
            details: format!("Количество: {} шт., Сумма: {} сум (Скидка {}%), Оплата: {}",
                s.quantity, s.price_final, s.discount_percent, pm),
        });
    }

    for w in write_offs {
        events.push(ProductHistoryEvent {
            r#type: "write_off".into(),
            date: w.created_at,
            title: format!("Списание товара (-{} шт.)", w.quantity),
            details: format!("Количество: {} шт., Причина: {}", w.quantity, w.reason.as_deref().unwrap_or("—")),
        });
    }

    events.sort_by(|a, b| b.date.cmp(&a.date));

    Json(json!({
        "success": true,
        "product": prod,
        "events": events,
        "history": events
    }))
}

#[derive(Debug, Deserialize)]
pub struct RestockRequest {
    pub quantity: i32,
    #[serde(default)]
    pub purchase_price: Option<Decimal>,
    #[serde(default)]
    pub supplier: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

pub async fn restock(
    State(state): State<SharedState>,
    Path(identifier): Path<String>,
    Json(payload): Json<RestockRequest>,
) -> impl IntoResponse {
    let p_id = match identifier.parse::<i32>() {
        Ok(id) => id,
        Err(_) => {
            let id_opt = sqlx::query_scalar::<_, i32>(
                "SELECT id FROM products WHERE barcode = $1 LIMIT 1"
            )
            .bind(&identifier)
            .fetch_optional(&state.db)
            .await
            .unwrap_or(None);

            match id_opt {
                Some(i) => i,
                None => return Json(json!({ "success": false, "message": "Товар не найден" })),
            }
        }
    };

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => return Json(json!({ "success": false, "message": format!("DB Error: {}", e) })),
    };

    let prod = sqlx::query_as::<_, Product>("SELECT * FROM products WHERE id = $1 FOR UPDATE")
        .bind(p_id)
        .fetch_optional(&mut *tx)
        .await
        .unwrap_or(None);

    let prod = match prod {
        Some(p) => p,
        None => {
            let _ = tx.rollback().await;
            return Json(json!({ "success": false, "message": "Товар не найден" }));
        }
    };

    let purchase_price = payload.purchase_price.unwrap_or(prod.cost_price.unwrap_or(Decimal::ZERO));
    let cur_stock = prod.stock.max(0);
    let cur_cost = prod.cost_price.unwrap_or(Decimal::ZERO);
    let total_new_stock = cur_stock + payload.quantity;

    let new_cost = if total_new_stock > 0 {
        ((cur_cost * Decimal::from(cur_stock)) + (purchase_price * Decimal::from(payload.quantity))) / Decimal::from(total_new_stock)
    } else {
        purchase_price
    };

    let supplier = payload.supplier.or(prod.supplier.clone()).unwrap_or_else(|| "Неизвестный".into());
    let status_str = payload.status.unwrap_or_else(|| "paid".into());

    // Self-heal missing barcode or name if restocking an unbarcoded item
    let healed_name = product_display_name(&prod);
    let existing_bc = prod.barcode.as_deref().unwrap_or("").trim().to_string();
    let healed_barcode = if existing_bc.is_empty() {
        generate_next_barcode(&mut tx).await.unwrap_or(existing_bc)
    } else {
        existing_bc
    };

    let updated_prod = sqlx::query_as::<_, Product>(
        "UPDATE products SET stock = stock + $1, cost_price = $2, supplier = $3, name = $4, barcode = $5 WHERE id = $6 RETURNING *"
    )
    .bind(payload.quantity)
    .bind(new_cost)
    .bind(&supplier)
    .bind(&healed_name)
    .bind(&healed_barcode)
    .bind(p_id)
    .fetch_optional(&mut *tx)
    .await
    .unwrap_or(None);

    let _ = sqlx::query(
        r#"
        INSERT INTO purchases (product_id, quantity, purchase_price, supplier, status, purchase_date)
        VALUES ($1, $2, $3, $4, $5, now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(p_id)
    .bind(payload.quantity)
    .bind(purchase_price)
    .bind(&supplier)
    .bind(&status_str)
    .execute(&mut *tx)
    .await;

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('product_restock', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(format!("Оприходование товара: {}", healed_name))
    .bind(format!("Поступило: {} шт. по цене {} сум (Поставщик: {})", payload.quantity, purchase_price, supplier))
    .execute(&mut *tx)
    .await;

    let _ = tx.commit().await;

    Json(json!({
        "success": true,
        "message": "Товар успешно оприходован, остаток увеличен!",
        "product": updated_prod
    }))
}

#[derive(Debug, Deserialize)]
pub struct DefectiveRequest {
    pub quantity: i32,
    #[serde(default)]
    pub reason: Option<String>,
}

pub async fn defective(
    State(state): State<SharedState>,
    Path(identifier): Path<String>,
    Json(payload): Json<DefectiveRequest>,
) -> impl IntoResponse {
    let p_id = match identifier.parse::<i32>() {
        Ok(id) => id,
        Err(_) => {
            let id_opt = sqlx::query_scalar::<_, i32>(
                "SELECT id FROM products WHERE barcode = $1 LIMIT 1"
            )
            .bind(&identifier)
            .fetch_optional(&state.db)
            .await
            .unwrap_or(None);

            match id_opt {
                Some(i) => i,
                None => return Json(json!({ "success": false, "message": "Товар не найден" })),
            }
        }
    };

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => return Json(json!({ "success": false, "message": format!("DB Error: {}", e) })),
    };

    let prod = sqlx::query_as::<_, Product>("SELECT * FROM products WHERE id = $1 FOR UPDATE")
        .bind(p_id)
        .fetch_optional(&mut *tx)
        .await
        .unwrap_or(None);

    let prod = match prod {
        Some(p) => p,
        None => {
            let _ = tx.rollback().await;
            return Json(json!({ "success": false, "message": "Товар не найден" }));
        }
    };

    if prod.stock < payload.quantity {
        let _ = tx.rollback().await;
        return Json(json!({ "success": false, "message": format!("На складе недостаточно товара! Доступно: {}", prod.stock) }));
    }

    let reason = payload.reason.unwrap_or_else(|| "Брак / Дефект".into());

    let _ = sqlx::query("UPDATE products SET stock = stock - $1 WHERE id = $2")
        .bind(payload.quantity)
        .bind(p_id)
        .execute(&mut *tx)
        .await;

    let _ = sqlx::query(
        r#"
        INSERT INTO write_offs (product_id, quantity, reason, created_at)
        VALUES ($1, $2, $3, now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(p_id)
    .bind(payload.quantity)
    .bind(&reason)
    .execute(&mut *tx)
    .await;

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('product_defective', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(format!("Списание брака: {}", prod.name))
    .bind(format!("Списано: {} шт., Причина: {}", payload.quantity, reason))
    .execute(&mut *tx)
    .await;

    let _ = tx.commit().await;

    Json(json!({ "success": true, "message": "Товар успешно списан!" }))
}

#[derive(Debug, Deserialize)]
pub struct SecretSellRequest {
    pub quantity: i32,
    #[serde(default)]
    pub price: Option<Decimal>,
}

pub async fn secret_sell(
    State(state): State<SharedState>,
    Path(identifier): Path<String>,
    Json(payload): Json<SecretSellRequest>,
) -> impl IntoResponse {
    let p_id = match identifier.parse::<i32>() {
        Ok(id) => id,
        Err(_) => {
            let id_opt = sqlx::query_scalar::<_, i32>(
                "SELECT id FROM products WHERE barcode = $1 LIMIT 1"
            )
            .bind(&identifier)
            .fetch_optional(&state.db)
            .await
            .unwrap_or(None);

            match id_opt {
                Some(i) => i,
                None => return Json(json!({ "success": false, "message": "Товар не найден" })),
            }
        }
    };

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => return Json(json!({ "success": false, "message": format!("DB Error: {}", e) })),
    };

    let prod = sqlx::query_as::<_, Product>("SELECT * FROM products WHERE id = $1 FOR UPDATE")
        .bind(p_id)
        .fetch_optional(&mut *tx)
        .await
        .unwrap_or(None);

    let prod = match prod {
        Some(p) => p,
        None => {
            let _ = tx.rollback().await;
            return Json(json!({ "success": false, "message": "Товар не найден" }));
        }
    };

    let price = payload.price.unwrap_or(prod.price);
    let cost = prod.cost_price.unwrap_or(Decimal::ZERO);

    let _ = sqlx::query("UPDATE products SET stock = stock - $1 WHERE id = $2")
        .bind(payload.quantity)
        .bind(p_id)
        .execute(&mut *tx)
        .await;

    let _ = sqlx::query(
        r#"
        INSERT INTO sales (product_id, quantity, price_original, discount_percent, price_final, cost_price, payment_method, sold_at)
        VALUES ($1, $2, $3, 0, $3, $4, 'cash', now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(p_id)
    .bind(payload.quantity)
    .bind(price)
    .bind(cost)
    .execute(&mut *tx)
    .await;

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('product_secret_sell', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(format!("Спец-продажа: {}", prod.name))
    .bind(format!("Продано: {} шт. на сумму {}", payload.quantity, price * Decimal::from(payload.quantity)))
    .execute(&mut *tx)
    .await;

    let _ = tx.commit().await;

    Json(json!({ "success": true, "message": "Продажа оформлена" }))
}

pub async fn mass_update(
    State(state): State<SharedState>,
    Json(payload): Json<serde_json::Value>,
) -> impl IntoResponse {
    let prods = payload.get("products").and_then(|v| v.as_array());
    if let Some(list) = prods {
        for p in list {
            if let Some(id) = p.get("id").and_then(|v| v.as_i64()) {
                if let Some(price) = p.get("price").and_then(|v| v.as_f64()) {
                    let _ = sqlx::query("UPDATE products SET price = $1 WHERE id = $2")
                        .bind(Decimal::try_from(price).unwrap_or(Decimal::ZERO))
                        .bind(id as i32)
                        .execute(&state.db)
                        .await;
                }
            }
        }
    }
    Json(json!({ "success": true, "message": "Товары массово обновлены" }))
}

#[cfg(test)]
mod tests {
    use super::compute_edit_restock_delta;

    #[test]
    fn compute_edit_restock_delta_records_only_increases() {
        assert_eq!(compute_edit_restock_delta(0, 10), Some(10));
        assert_eq!(compute_edit_restock_delta(5, 8), Some(3));
        assert_eq!(compute_edit_restock_delta(-2, 4), Some(4));
        assert_eq!(compute_edit_restock_delta(5, 5), None);
        assert_eq!(compute_edit_restock_delta(5, 2), None);
    }
}
