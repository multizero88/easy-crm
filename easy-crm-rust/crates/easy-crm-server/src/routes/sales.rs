use axum::{
    extract::{Path, State},
    response::IntoResponse,
    Json,
};
use std::str::FromStr;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::json;
use crate::state::SharedState;
use easy_crm_core::dto::{CreateSaleItemRequest, CreateSaleRequest};
use easy_crm_core::models::{Product, Shift};

fn parse_i32(val: Option<&serde_json::Value>) -> Option<i32> {
    val.and_then(|v| {
        if let Some(n) = v.as_i64() {
            Some(n as i32)
        } else if let Some(s) = v.as_str() {
            s.trim().parse::<i32>().ok()
        } else {
            None
        }
    })
}

fn parse_decimal(val: Option<&serde_json::Value>) -> Option<Decimal> {
    val.and_then(|v| {
        if let Some(n) = v.as_i64() {
            Some(Decimal::from(n))
        } else if let Some(f) = v.as_f64() {
            Decimal::from_f64_retain(f).map(|d| d.round_dp(2))
        } else if let Some(s) = v.as_str() {
            Decimal::from_str(s.trim()).ok()
        } else {
            None
        }
    })
}

#[derive(Debug, Deserialize)]
pub struct EditSaleRequest {
    #[serde(default)]
    pub quantity: Option<i32>,
    #[serde(default)]
    pub discount_percent: Option<Decimal>,
    #[serde(default)]
    pub payment_method: Option<String>,
    #[serde(default)]
    pub price_final: Option<Decimal>,
}

#[derive(Debug, Default, Deserialize)]
pub struct RefundSaleRequest {
    #[serde(default)]
    pub password: Option<String>,
}

pub async fn create(
    State(state): State<SharedState>,
    Json(payload): Json<CreateSaleRequest>,
) -> impl IntoResponse {
    let active_shift = sqlx::query_as::<_, Shift>(
        "SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let shift = match active_shift {
        Some(s) => s,
        None => {
            return Json(json!({
                "success": false,
                "message": "Смена не открыта! Пожалуйста, откройте смену в кассе для проведения продаж."
            }))
        }
    };

    let items = match payload.items {
        Some(its) if !its.is_empty() => its,
        _ => {
            if payload.barcode.is_some() || payload.product_id.is_some() {
                vec![CreateSaleItemRequest {
                    id: payload.product_id,
                    product_id: payload.product_id,
                    barcode: payload.barcode,
                    quantity: payload.quantity.unwrap_or(1),
                    price: None,
                    discount: payload.discount_percent.unwrap_or(Decimal::ZERO),
                    final_price: None,
                }]
            } else {
                vec![]
            }
        }
    };

    if items.is_empty() {
        return Json(json!({
            "success": false,
            "message": "Корзина пуста! Отсканируйте товары."
        }));
    }

    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => return Json(json!({ "success": false, "message": format!("DB Error: {}", e) })),
    };

    let receipt_id = format!(
        "R{}_{}_{:06x}",
        shift.id,
        chrono::Utc::now().timestamp(),
        chrono::Utc::now().timestamp_subsec_micros()
    );

    let payment_method = match payload.payment_method.trim() {
        "cash" | "card" | "transfer" | "mix" => payload.payment_method.trim().to_string(),
        _ => "cash".to_string(),
    };
    let mix_cash = payload.mix_cash.unwrap_or(Decimal::ZERO);
    let mix_card = payload.mix_card.unwrap_or(Decimal::ZERO);

    struct ResolvedItem {
        product: Product,
        item_qty: i32,
        discount_percent: Decimal,
        price_original: Decimal,
        price_final: Decimal,
        subtotal: Decimal,
        cost_price: Decimal,
    }

    let mut resolved_items = Vec::new();
    let mut total_order_sum = Decimal::ZERO;

    for item in &items {
        let item_qty = item.quantity;
        if item_qty <= 0 {
            let _ = tx.rollback().await;
            return Json(json!({
                "success": false,
                "message": "Количество товара должно быть больше 0"
            }));
        }

        let item_discount = item.discount;
        if item_discount < Decimal::ZERO || item_discount > Decimal::from(100) {
            let _ = tx.rollback().await;
            return Json(json!({
                "success": false,
                "message": "Скидка должна быть от 0% до 100%"
            }));
        }

        let clean_bc = item.barcode.as_deref().unwrap_or("").trim();
        let pid_opt = item.product_id.or(item.id);

        let mut product_opt: Option<Product> = None;

        if !clean_bc.is_empty() {
            // 1. Exact match on barcode
            product_opt = sqlx::query_as::<_, Product>(
                "SELECT * FROM products WHERE barcode = $1 AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1 FOR UPDATE"
            )
            .bind(clean_bc)
            .fetch_optional(&mut *tx)
            .await
            .unwrap_or(None);

            // 2. Barcode in comma-separated list
            if product_opt.is_none() {
                product_opt = sqlx::query_as::<_, Product>(
                    r#"
                    SELECT * FROM products 
                    WHERE (barcode LIKE $1 OR barcode LIKE $2 OR barcode LIKE $3 OR barcode LIKE $4)
                      AND (is_deleted = 0 OR is_deleted IS NULL)
                    LIMIT 1 FOR UPDATE
                    "#
                )
                .bind(format!("{},%", clean_bc))
                .bind(format!("%, {},%", clean_bc))
                .bind(format!("%, {}", clean_bc))
                .bind(format!("%,{}", clean_bc))
                .fetch_optional(&mut *tx)
                .await
                .unwrap_or(None);
            }

            // 3. Barcode might be the product ID (if numeric)
            if product_opt.is_none() {
                if let Ok(num_id) = clean_bc.parse::<i32>() {
                    product_opt = sqlx::query_as::<_, Product>(
                        "SELECT * FROM products WHERE id = $1 AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1 FOR UPDATE"
                    )
                    .bind(num_id)
                    .fetch_optional(&mut *tx)
                    .await
                    .unwrap_or(None);
                }
            }
        }

        // 4. Try by product ID if not found
        if product_opt.is_none() {
            if let Some(pid) = pid_opt {
                product_opt = sqlx::query_as::<_, Product>(
                    "SELECT * FROM products WHERE id = $1 AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1 FOR UPDATE"
                )
                .bind(pid)
                .fetch_optional(&mut *tx)
                .await
                .unwrap_or(None);
            }
        }

        let product = match product_opt {
            Some(p) => p,
            None => {
                let _ = tx.rollback().await;
                let id_text = if !clean_bc.is_empty() { clean_bc } else { "не указан" };
                return Json(json!({
                    "success": false,
                    "message": format!("Товар со штрихкодом '{}' не найден", id_text)
                }));
            }
        };

        if product.stock < item_qty {
            let _ = tx.rollback().await;
            return Json(json!({
                "success": false,
                "message": format!("Недостаточно товара '{}' на складе. В наличии: {}", product.name, product.stock)
            }));
        }

        let price_original = product.price;
        let disc_factor = Decimal::ONE - (item_discount / Decimal::from(100));
        let price_final = if let Some(fp) = item.final_price {
            if fp > Decimal::ZERO { fp } else { (price_original * disc_factor).round() }
        } else {
            (price_original * disc_factor).round()
        };
        let subtotal = price_final * Decimal::from(item_qty);
        let cost_price = product.cost_price.unwrap_or(Decimal::ZERO);

        total_order_sum += subtotal;

        resolved_items.push(ResolvedItem {
            product,
            item_qty,
            discount_percent: item_discount,
            price_original,
            price_final,
            subtotal,
            cost_price,
        });
    }

    let num_items = resolved_items.len();
    let mut accumulated_mix_cash = Decimal::ZERO;
    let mut accumulated_mix_card = Decimal::ZERO;
    let mut sales_records = Vec::new();

    for (idx, r_item) in resolved_items.into_iter().enumerate() {
        let upd_res = sqlx::query(
            "UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1"
        )
        .bind(r_item.item_qty)
        .bind(r_item.product.id)
        .execute(&mut *tx)
        .await;

        if let Err(e) = upd_res {
            let _ = tx.rollback().await;
            return Json(json!({
                "success": false,
                "message": format!("Ошибка списания остатков товара #{}: {}", r_item.product.id, e)
            }));
        }

        let (item_mix_cash, item_mix_card) = if payment_method == "mix" && total_order_sum > Decimal::ZERO {
            if idx == num_items - 1 {
                (mix_cash - accumulated_mix_cash, mix_card - accumulated_mix_card)
            } else {
                let ratio = r_item.subtotal / total_order_sum;
                let c = (mix_cash * ratio).round_dp(2);
                let d = (mix_card * ratio).round_dp(2);
                accumulated_mix_cash += c;
                accumulated_mix_card += d;
                (c, d)
            }
        } else {
            (Decimal::ZERO, Decimal::ZERO)
        };

        let insert_res = sqlx::query_scalar::<_, i32>(
            r#"
            INSERT INTO sales (
                product_id, quantity, price_original, discount_percent,
                price_final, cost_price, shift_id, payment_method,
                mix_cash, mix_card, sold_at, receipt_id
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() AT TIME ZONE 'Asia/Tashkent', $11)
            RETURNING id
            "#
        )
        .bind(r_item.product.id)
        .bind(r_item.item_qty)
        .bind(r_item.price_original)
        .bind(r_item.discount_percent)
        .bind(r_item.price_final)
        .bind(r_item.cost_price)
        .bind(shift.id)
        .bind(&payment_method)
        .bind(item_mix_cash)
        .bind(item_mix_card)
        .bind(&receipt_id)
        .fetch_one(&mut *tx)
        .await;

        let sale_id = match insert_res {
            Ok(id) => id,
            Err(e) => {
                let _ = tx.rollback().await;
                return Json(json!({
                    "success": false,
                    "message": format!("Ошибка записи продажи: {}", e)
                }));
            }
        };

        sales_records.push(json!({
            "id": sale_id,
            "product_id": r_item.product.id,
            "product_name": r_item.product.name,
            "barcode": r_item.product.barcode.clone().unwrap_or_default(),
            "quantity": r_item.item_qty,
            "price_original": r_item.price_original,
            "discount_percent": r_item.discount_percent,
            "price_final": r_item.price_final,
            "payment_method": &payment_method,
            "mix_cash": item_mix_cash,
            "mix_card": item_mix_card,
            "sold_at": (chrono::Utc::now() + chrono::Duration::hours(5)).format("%Y-%m-%d %H:%M:%S").to_string(),
            "current_stock": (r_item.product.stock - r_item.item_qty).max(0),
            "receipt_id": &receipt_id
        }));
    }

    let audit_details = format!(
        "Чек {}: {} поз. на сумму {} сум | Оплата: {}",
        receipt_id,
        sales_records.len(),
        total_order_sum,
        payment_method
    );
    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('sale', 'Продажа товаров', $1, 'Кассир', now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(audit_details)
    .execute(&mut *tx)
    .await;

    if let Err(e) = tx.commit().await {
        return Json(json!({
            "success": false,
            "message": format!("Ошибка фиксации транзакции: {}", e)
        }));
    }

    Json(json!({
        "success": true,
        "message": "Продажа успешно оформлена",
        "receipt_id": receipt_id,
        "total": total_order_sum,
        "sales": sales_records,
        "sale": sales_records.first().cloned()
    }))
}

pub async fn refund(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
    _payload: Option<Json<RefundSaleRequest>>,
) -> impl IntoResponse {
    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => return Json(json!({ "success": false, "message": format!("DB Error: {}", e) })),
    };

    // Find the sale
    let sale_opt = sqlx::query_as::<_, easy_crm_core::models::Sale>(
        "SELECT * FROM sales WHERE id = $1 FOR UPDATE"
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .unwrap_or(None);

    let sale = match sale_opt {
        Some(s) => s,
        None => {
            let _ = tx.rollback().await;
            return Json(json!({ "success": false, "message": "Продажа не найдена" }));
        }
    };

    // Restore stock
    if let Some(pid) = sale.product_id {
        let _ = sqlx::query("UPDATE products SET stock = stock + $1 WHERE id = $2")
            .bind(sale.quantity)
            .bind(pid)
            .execute(&mut *tx)
            .await;
    }

    // Delete sale
    let del_res = sqlx::query("DELETE FROM sales WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await;

    if let Err(e) = del_res {
        let _ = tx.rollback().await;
        return Json(json!({ "success": false, "message": format!("Ошибка возврата: {}", e) }));
    }

    let _ = tx.commit().await;

    Json(json!({ "success": true, "message": "Возврат оформлен, товар возвращен на склад" }))
}

pub async fn edit(
    State(state): State<SharedState>,
    Path(id): Path<i32>,
    Json(payload): Json<serde_json::Value>,
) -> impl IntoResponse {
    let mut tx = match state.db.begin().await {
        Ok(t) => t,
        Err(e) => return Json(json!({ "success": false, "message": format!("DB Error: {}", e) })),
    };

    let old_sale = sqlx::query_as::<_, easy_crm_core::models::Sale>(
        "SELECT * FROM sales WHERE id = $1 FOR UPDATE"
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .unwrap_or(None);

    let old = match old_sale {
        Some(s) => s,
        None => {
            let _ = tx.rollback().await;
            return Json(json!({ "success": false, "message": "Продажа не найдена" }));
        }
    };

    let new_qty = parse_i32(payload.get("quantity")).unwrap_or(old.quantity);
    let qty_diff = new_qty - old.quantity;

    if let Some(pid) = old.product_id {
        if qty_diff != 0 {
            if qty_diff > 0 {
                let stock = sqlx::query_scalar::<_, i32>("SELECT stock FROM products WHERE id = $1")
                    .bind(pid)
                    .fetch_optional(&mut *tx)
                    .await
                    .unwrap_or(None)
                    .unwrap_or(0);
                if stock < qty_diff {
                    let _ = tx.rollback().await;
                    return Json(json!({
                        "success": false,
                        "message": format!("Недостаточно товара на складе! Доступно: {}", stock)
                    }));
                }
            }
            let _ = sqlx::query("UPDATE products SET stock = stock - $1 WHERE id = $2")
                .bind(qty_diff)
                .bind(pid)
                .execute(&mut *tx)
                .await;
        }
    }

    let new_discount = parse_decimal(payload.get("discount_percent")).unwrap_or(old.discount_percent);
    let new_price_final = if let Some(fp) = parse_decimal(payload.get("price_final")) {
        fp
    } else {
        let disc_factor = Decimal::ONE - (new_discount / Decimal::from(100));
        (old.price_original * disc_factor).round()
    };

    let new_payment = payload.get("payment_method")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| old.payment_method.unwrap_or_else(|| "cash".into()));

    let total_sale_sum = new_price_final * Decimal::from(new_qty);

    let (mix_cash, mix_card) = if new_payment == "mix" {
        let mc = parse_decimal(payload.get("mix_cash")).unwrap_or(Decimal::ZERO);
        let mcard = parse_decimal(payload.get("mix_card")).unwrap_or_else(|| {
            (total_sale_sum - mc).max(Decimal::ZERO)
        });
        (mc, mcard)
    } else {
        (Decimal::ZERO, Decimal::ZERO)
    };

    let res = sqlx::query(
        "UPDATE sales SET quantity = $1, discount_percent = $2, price_final = $3, payment_method = $4, mix_cash = $5, mix_card = $6 WHERE id = $7"
    )
    .bind(new_qty)
    .bind(new_discount)
    .bind(new_price_final)
    .bind(&new_payment)
    .bind(mix_cash)
    .bind(mix_card)
    .bind(id)
    .execute(&mut *tx)
    .await;

    if let Err(e) = res {
        let _ = tx.rollback().await;
        return Json(json!({ "success": false, "message": format!("Ошибка обновления: {}", e) }));
    }

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('sale_edit', $1, $2, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .bind(format!("Редактирование чека #{}", id))
    .bind(format!(
        "Новое кол-во: {} шт., скидка: {}%, итог: {} сум, оплата: {}{}",
        new_qty,
        new_discount,
        new_price_final,
        new_payment,
        if new_payment == "mix" {
            format!(" (нал: {}, карта: {})", mix_cash, mix_card)
        } else {
            "".to_string()
        }
    ))
    .execute(&mut *tx)
    .await;

    let _ = tx.commit().await;

    Json(json!({
        "success": true,
        "message": "Запись продажи успешно обновлена",
        "sale": {
            "id": id,
            "quantity": new_qty,
            "discount_percent": new_discount,
            "price_final": new_price_final,
            "payment_method": new_payment,
            "mix_cash": mix_cash,
            "mix_card": mix_card
        }
    }))
}
