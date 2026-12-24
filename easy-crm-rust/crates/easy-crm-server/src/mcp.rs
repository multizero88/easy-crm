use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse,
    },
    routing::{get, post},
    Json, Router,
};
use futures_util::stream::Stream;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, RwLock};
use crate::state::SharedState;

#[derive(Clone)]
struct McpSseHub {
    db: PgPool,
    sessions: Arc<RwLock<HashMap<String, broadcast::Sender<String>>>>,
}

static MCP_SSE_SESSIONS: RwLock<Option<Arc<RwLock<HashMap<String, broadcast::Sender<String>>>>>> =
    RwLock::const_new(None);

async fn get_sessions_map() -> Arc<RwLock<HashMap<String, broadcast::Sender<String>>>> {
    {
        let r = MCP_SSE_SESSIONS.read().await;
        if let Some(m) = r.as_ref() {
            return m.clone();
        }
    }
    let mut w = MCP_SSE_SESSIONS.write().await;
    if w.is_none() {
        *w = Some(Arc::new(RwLock::new(HashMap::new())));
    }
    w.as_ref().unwrap().clone()
}

fn dec_to_num(d: Decimal) -> f64 {
    d.to_string().parse::<f64>().unwrap_or(0.0)
}

pub async fn get_store_overview(db: &PgPool) -> Value {
    let stock_row = sqlx::query(
        r#"
        SELECT
            COUNT(*)::bigint as total_items,
            COALESCE(SUM(stock), 0)::bigint as total_stock_pieces,
            COALESCE(SUM(stock * COALESCE(cost_price, 0)), 0) as total_cost_value,
            COALESCE(SUM(stock * price), 0) as total_retail_value,
            COUNT(CASE WHEN stock <= 0 THEN 1 END)::bigint as out_of_stock_count,
            COUNT(CASE WHEN stock > 0 AND stock <= 3 THEN 1 END)::bigint as low_stock_count
        FROM products
        WHERE (is_deleted = 0 OR is_deleted IS NULL)
        "#,
    )
    .fetch_one(db)
    .await;

    let inv = match stock_row {
        Ok(r) => json!({
            "total_items": r.try_get::<i64, _>("total_items").unwrap_or(0),
            "total_stock_pieces": r.try_get::<i64, _>("total_stock_pieces").unwrap_or(0),
            "total_cost_value": dec_to_num(r.try_get::<Decimal, _>("total_cost_value").unwrap_or_default()),
            "total_retail_value": dec_to_num(r.try_get::<Decimal, _>("total_retail_value").unwrap_or_default()),
            "out_of_stock_count": r.try_get::<i64, _>("out_of_stock_count").unwrap_or(0),
            "low_stock_count": r.try_get::<i64, _>("low_stock_count").unwrap_or(0),
        }),
        Err(_) => json!({}),
    };

    let shift_row = sqlx::query(
        r#"
        SELECT id, status, opened_by, TO_CHAR(opened_at, 'YYYY-MM-DD HH24:MI') as opened_at
        FROM shifts ORDER BY id DESC LIMIT 1
        "#,
    )
    .fetch_optional(db)
    .await
    .unwrap_or(None);

    let active_shift = match shift_row {
        Some(r) => json!({
            "id": r.try_get::<i32, _>("id").unwrap_or(0),
            "status": r.try_get::<Option<String>, _>("status").unwrap_or(None),
            "opened_by": r.try_get::<Option<String>, _>("opened_by").unwrap_or(None),
            "opened_at": r.try_get::<Option<String>, _>("opened_at").unwrap_or(None),
        }),
        None => json!({ "status": "none" }),
    };

    let now_tashkent = (chrono::Utc::now() + chrono::Duration::hours(5))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();

    json!({
        "inventory": inv,
        "active_shift": active_shift,
        "store_currency": "UZS (сум)",
        "timestamp": now_tashkent
    })
}

pub async fn get_current_shift(db: &PgPool) -> Value {
    let shift_opt = sqlx::query(
        r#"
        WITH latest_shift AS (
            SELECT id, status, opened_by, closed_by,
                   TO_CHAR(opened_at, 'YYYY-MM-DD HH24:MI') as opened_at,
                   TO_CHAR(closed_at, 'YYYY-MM-DD HH24:MI') as closed_at,
                   cash_start, cash_end, cash_actual, card_actual, transfer_actual
            FROM shifts ORDER BY id DESC LIMIT 1
        )
        SELECT
            s.*,
            COALESCE(sal.sal_count, 0)::bigint as sales_count,
            COALESCE(sal.sal_cash, 0) as sales_cash,
            COALESCE(sal.sal_card, 0) as sales_card,
            COALESCE(sal.sal_transfer, 0) as sales_transfer,
            COALESCE(sal.sal_mix, 0) as sales_mix,
            COALESCE(sal.sal_total, 0) as sales_total,
            COALESCE(srv.srv_cash, 0) as srv_cash,
            COALESCE(srv.srv_card, 0) as srv_card,
            COALESCE(srv.srv_transfer, 0) as srv_transfer,
            COALESCE(srv.srv_total, 0) as srv_total,
            COALESCE(exp.exp_cash, 0) as exp_cash
        FROM latest_shift s
        LEFT JOIN (
            SELECT shift_id, COUNT(*) as sal_count,
                   SUM(CASE WHEN payment_method = 'cash' THEN price_final * quantity WHEN payment_method = 'mix' THEN COALESCE(mix_cash, 0) ELSE 0 END) as sal_cash,
                   SUM(CASE WHEN payment_method = 'card' THEN price_final * quantity WHEN payment_method = 'mix' THEN COALESCE(mix_card, 0) ELSE 0 END) as sal_card,
                   SUM(CASE WHEN payment_method = 'transfer' THEN price_final * quantity ELSE 0 END) as sal_transfer,
                   SUM(CASE WHEN payment_method = 'mix' THEN price_final * quantity ELSE 0 END) as sal_mix,
                   SUM(price_final * quantity) as sal_total
            FROM sales WHERE shift_id = (SELECT id FROM latest_shift) GROUP BY shift_id
        ) sal ON sal.shift_id = s.id
        LEFT JOIN (
            SELECT shift_id,
                   SUM(CASE WHEN payment_method = 'cash' THEN amount ELSE 0 END) as srv_cash,
                   SUM(CASE WHEN payment_method = 'card' THEN amount ELSE 0 END) as srv_card,
                   SUM(CASE WHEN payment_method = 'transfer' THEN amount ELSE 0 END) as srv_transfer,
                   SUM(amount) as srv_total
            FROM services WHERE shift_id = (SELECT id FROM latest_shift) GROUP BY shift_id
        ) srv ON srv.shift_id = s.id
        LEFT JOIN (
            SELECT shift_id, SUM(amount) as exp_cash
            FROM expenses WHERE shift_id = (SELECT id FROM latest_shift) GROUP BY shift_id
        ) exp ON exp.shift_id = s.id
        "#,
    )
    .fetch_optional(db)
    .await
    .unwrap_or(None);

    let r = match shift_opt {
        Some(row) => row,
        None => return json!({ "error": "No shifts found in database" }),
    };

    let shift_id: i32 = r.try_get("id").unwrap_or(0);
    let cash_start = dec_to_num(r.try_get::<Option<Decimal>, _>("cash_start").unwrap_or(None).unwrap_or_default());
    let sales_cash = dec_to_num(r.try_get::<Decimal, _>("sales_cash").unwrap_or_default());
    let sales_card = dec_to_num(r.try_get::<Decimal, _>("sales_card").unwrap_or_default());
    let sales_transfer = dec_to_num(r.try_get::<Decimal, _>("sales_transfer").unwrap_or_default());
    let sales_mix = dec_to_num(r.try_get::<Decimal, _>("sales_mix").unwrap_or_default());
    let sales_total = dec_to_num(r.try_get::<Decimal, _>("sales_total").unwrap_or_default());
    let srv_cash = dec_to_num(r.try_get::<Decimal, _>("srv_cash").unwrap_or_default());
    let srv_card = dec_to_num(r.try_get::<Decimal, _>("srv_card").unwrap_or_default());
    let srv_transfer = dec_to_num(r.try_get::<Decimal, _>("srv_transfer").unwrap_or_default());
    let srv_total = dec_to_num(r.try_get::<Decimal, _>("srv_total").unwrap_or_default());
    let exp_cash = dec_to_num(r.try_get::<Decimal, _>("exp_cash").unwrap_or_default());

    let expected_cash_drawer = (cash_start + sales_cash + srv_cash) - exp_cash;
    let total_revenue = sales_total + srv_total;

    let ops_rows = sqlx::query(
        r#"
        (
            SELECT s.id, 'sale' as kind, COALESCE(p.name, 'Товар') as title,
                   s.quantity, s.price_final * s.quantity as amount,
                   s.payment_method, TO_CHAR(s.sold_at, 'HH24:MI') as time_str,
                   s.sold_at as raw_time, '' as cashier
            FROM sales s
            LEFT JOIN products p ON s.product_id = p.id
            WHERE s.shift_id = $1
        )
        UNION ALL
        (
            SELECT id, 'service' as kind, name as title,
                   1 as quantity, amount,
                   payment_method, TO_CHAR(created_at, 'HH24:MI') as time_str,
                   created_at as raw_time, COALESCE(cashier_name, '') as cashier
            FROM services WHERE shift_id = $1
        )
        UNION ALL
        (
            SELECT id, 'expense' as kind, category as title,
                   1 as quantity, amount,
                   'cash' as payment_method, TO_CHAR(expense_date, 'HH24:MI') as time_str,
                   expense_date as raw_time, COALESCE(cashier_name, '') as cashier
            FROM expenses WHERE shift_id = $1
        )
        ORDER BY raw_time DESC, id DESC
        LIMIT 15
        "#,
    )
    .bind(shift_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let recent_operations: Vec<Value> = ops_rows
        .into_iter()
        .map(|op| {
            json!({
                "id": op.try_get::<i32, _>("id").unwrap_or(0),
                "kind": op.try_get::<String, _>("kind").unwrap_or_default(),
                "title": op.try_get::<String, _>("title").unwrap_or_default(),
                "quantity": op.try_get::<i32, _>("quantity").unwrap_or(1),
                "amount": dec_to_num(op.try_get::<Decimal, _>("amount").unwrap_or_default()),
                "payment_method": op.try_get::<Option<String>, _>("payment_method").unwrap_or(None),
                "time_str": op.try_get::<Option<String>, _>("time_str").unwrap_or(None),
                "cashier": op.try_get::<Option<String>, _>("cashier").unwrap_or(None),
            })
        })
        .collect();

    json!({
        "id": shift_id,
        "status": r.try_get::<Option<String>, _>("status").unwrap_or(None),
        "opened_by": r.try_get::<Option<String>, _>("opened_by").unwrap_or(None),
        "closed_by": r.try_get::<Option<String>, _>("closed_by").unwrap_or(None),
        "opened_at": r.try_get::<Option<String>, _>("opened_at").unwrap_or(None),
        "closed_at": r.try_get::<Option<String>, _>("closed_at").unwrap_or(None),
        "cash_start": cash_start,
        "sales_count": r.try_get::<i64, _>("sales_count").unwrap_or(0),
        "sales_cash": sales_cash,
        "sales_card": sales_card,
        "sales_transfer": sales_transfer,
        "sales_mix": sales_mix,
        "sales_total": sales_total,
        "srv_cash": srv_cash,
        "srv_card": srv_card,
        "srv_transfer": srv_transfer,
        "srv_total": srv_total,
        "exp_cash": exp_cash,
        "expected_cash_drawer": expected_cash_drawer,
        "total_revenue": total_revenue,
        "recent_operations": recent_operations
    })
}

pub async fn search_products(db: &PgPool, query: &str, limit: i64, in_stock_only: bool) -> Value {
    let term = format!("%{}%", query.trim());
    let lim = limit.clamp(1, 100);
    let rows = sqlx::query(
        r#"
        SELECT id, name, barcode, stock, price as retail_price, cost_price,
               supplier, type as category, brand, model
        FROM products
        WHERE (is_deleted = 0 OR is_deleted IS NULL)
          AND (
              name ILIKE $1 OR
              COALESCE(barcode, '') ILIKE $1 OR
              COALESCE(supplier, '') ILIKE $1 OR
              COALESCE(brand, '') ILIKE $1 OR
              COALESCE(model, '') ILIKE $1 OR
              COALESCE(type, '') ILIKE $1
          )
          AND (NOT $2 OR stock > 0)
        ORDER BY stock DESC, name ASC
        LIMIT $3
        "#,
    )
    .bind(&term)
    .bind(in_stock_only)
    .bind(lim)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let list: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.try_get::<i32, _>("id").unwrap_or(0),
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "barcode": r.try_get::<Option<String>, _>("barcode").unwrap_or(None),
                "stock": r.try_get::<i32, _>("stock").unwrap_or(0),
                "retail_price": dec_to_num(r.try_get::<Decimal, _>("retail_price").unwrap_or_default()),
                "cost_price": dec_to_num(r.try_get::<Option<Decimal>, _>("cost_price").unwrap_or(None).unwrap_or_default()),
                "supplier": r.try_get::<Option<String>, _>("supplier").unwrap_or(None),
                "category": r.try_get::<Option<String>, _>("category").unwrap_or(None),
                "brand": r.try_get::<Option<String>, _>("brand").unwrap_or(None),
                "model": r.try_get::<Option<String>, _>("model").unwrap_or(None),
            })
        })
        .collect();
    Value::Array(list)
}

pub async fn get_low_stock_products(db: &PgPool, threshold: i32, limit: i64, supplier: &str) -> Value {
    let lim = limit.clamp(1, 100);
    let supp = supplier.trim();
    let supp_pat = format!("%{}%", supp);
    let rows = sqlx::query(
        r#"
        SELECT id, name, barcode, stock, price as retail_price, cost_price,
               supplier, type as category
        FROM products
        WHERE (is_deleted = 0 OR is_deleted IS NULL)
          AND stock <= $1
          AND ($2 = '' OR COALESCE(supplier, '') ILIKE $3)
        ORDER BY stock ASC, name ASC
        LIMIT $4
        "#,
    )
    .bind(threshold)
    .bind(supp)
    .bind(&supp_pat)
    .bind(lim)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let list: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.try_get::<i32, _>("id").unwrap_or(0),
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "barcode": r.try_get::<Option<String>, _>("barcode").unwrap_or(None),
                "stock": r.try_get::<i32, _>("stock").unwrap_or(0),
                "retail_price": dec_to_num(r.try_get::<Decimal, _>("retail_price").unwrap_or_default()),
                "cost_price": dec_to_num(r.try_get::<Option<Decimal>, _>("cost_price").unwrap_or(None).unwrap_or_default()),
                "supplier": r.try_get::<Option<String>, _>("supplier").unwrap_or(None),
                "category": r.try_get::<Option<String>, _>("category").unwrap_or(None),
            })
        })
        .collect();
    Value::Array(list)
}

pub async fn get_sales_analytics(db: &PgPool, days: i64) -> Value {
    let d = days.max(1);
    let d_str = d.to_string();

    let s_row = sqlx::query(
        r#"
        SELECT
            COUNT(*)::bigint as sales_transactions,
            COALESCE(SUM(quantity), 0)::bigint as total_units_sold,
            COALESCE(SUM(price_final * quantity), 0) as total_revenue,
            COALESCE(SUM((price_final - COALESCE(cost_price, 0)) * quantity), 0) as gross_profit,
            COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN price_final * quantity WHEN payment_method = 'mix' THEN COALESCE(mix_cash, 0) ELSE 0 END), 0) as cash_total,
            COALESCE(SUM(CASE WHEN payment_method = 'card' THEN price_final * quantity WHEN payment_method = 'mix' THEN COALESCE(mix_card, 0) ELSE 0 END), 0) as card_total,
            COALESCE(SUM(CASE WHEN payment_method = 'transfer' THEN price_final * quantity ELSE 0 END), 0) as transfer_total
        FROM sales
        WHERE sold_at >= (NOW() AT TIME ZONE 'Asia/Tashkent') - ($1 || ' days')::INTERVAL
        "#,
    )
    .bind(&d_str)
    .fetch_one(db)
    .await;

    let (sales_json, gross_profit) = match s_row {
        Ok(r) => {
            let gp = dec_to_num(r.try_get::<Decimal, _>("gross_profit").unwrap_or_default());
            (
                json!({
                    "sales_transactions": r.try_get::<i64, _>("sales_transactions").unwrap_or(0),
                    "total_units_sold": r.try_get::<i64, _>("total_units_sold").unwrap_or(0),
                    "total_revenue": dec_to_num(r.try_get::<Decimal, _>("total_revenue").unwrap_or_default()),
                    "gross_profit": gp,
                    "cash_total": dec_to_num(r.try_get::<Decimal, _>("cash_total").unwrap_or_default()),
                    "card_total": dec_to_num(r.try_get::<Decimal, _>("card_total").unwrap_or_default()),
                    "transfer_total": dec_to_num(r.try_get::<Decimal, _>("transfer_total").unwrap_or_default()),
                }),
                gp,
            )
        }
        Err(_) => (json!({}), 0.0),
    };

    let srv_row = sqlx::query(
        r#"
        SELECT COUNT(*)::bigint as services_count, COALESCE(SUM(amount), 0) as services_total
        FROM services
        WHERE created_at >= (NOW() AT TIME ZONE 'Asia/Tashkent') - ($1 || ' days')::INTERVAL
        "#,
    )
    .bind(&d_str)
    .fetch_one(db)
    .await;
    let (srv_json, srv_rev) = match srv_row {
        Ok(r) => {
            let tot = dec_to_num(r.try_get::<Decimal, _>("services_total").unwrap_or_default());
            (
                json!({
                    "services_count": r.try_get::<i64, _>("services_count").unwrap_or(0),
                    "services_total": tot,
                }),
                tot,
            )
        }
        Err(_) => (json!({}), 0.0),
    };

    let exp_row = sqlx::query(
        r#"
        SELECT COUNT(*)::bigint as expenses_count, COALESCE(SUM(amount), 0) as expenses_total
        FROM expenses
        WHERE expense_date >= (NOW() AT TIME ZONE 'Asia/Tashkent') - ($1 || ' days')::INTERVAL
        "#,
    )
    .bind(&d_str)
    .fetch_one(db)
    .await;
    let (exp_json, exp_amt) = match exp_row {
        Ok(r) => {
            let tot = dec_to_num(r.try_get::<Decimal, _>("expenses_total").unwrap_or_default());
            (
                json!({
                    "expenses_count": r.try_get::<i64, _>("expenses_count").unwrap_or(0),
                    "expenses_total": tot,
                }),
                tot,
            )
        }
        Err(_) => (json!({}), 0.0),
    };

    let top_rows = sqlx::query(
        r#"
        SELECT COALESCE(p.name, 'Товар') as name,
               SUM(s.quantity)::bigint as qty_sold,
               SUM(s.price_final * s.quantity) as revenue,
               SUM((s.price_final - COALESCE(s.cost_price, 0)) * s.quantity) as profit
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        WHERE s.sold_at >= (NOW() AT TIME ZONE 'Asia/Tashkent') - ($1 || ' days')::INTERVAL
        GROUP BY p.name
        ORDER BY revenue DESC
        LIMIT 10
        "#,
    )
    .bind(&d_str)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let top: Vec<Value> = top_rows
        .into_iter()
        .map(|r| {
            json!({
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "qty_sold": r.try_get::<i64, _>("qty_sold").unwrap_or(0),
                "revenue": dec_to_num(r.try_get::<Decimal, _>("revenue").unwrap_or_default()),
                "profit": dec_to_num(r.try_get::<Decimal, _>("profit").unwrap_or_default()),
            })
        })
        .collect();

    json!({
        "period_days": d,
        "sales": sales_json,
        "services": srv_json,
        "expenses": exp_json,
        "net_store_profit": gross_profit + srv_rev - exp_amt,
        "top_selling_products": top
    })
}

pub async fn get_audit_journal(db: &PgPool, limit: i64, event_type: &str, search: &str) -> Value {
    let lim = limit.clamp(1, 100);
    let ev_f = event_type.trim();
    let ev_pat = format!("%{}%", ev_f);
    let srch = search.trim();
    let srch_pat = format!("%{}%", srch);

    let rows = sqlx::query(
        r#"
        SELECT id, event_type, action_title, COALESCE(details, '') as details,
               COALESCE(user_name, '') as user_name,
               COALESCE(device_fingerprint, '') as device_fingerprint,
               TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI:SS') as created_at
        FROM audit_logs
        WHERE ($1 = '' OR event_type ILIKE $2)
          AND ($3 = '' OR action_title ILIKE $4 OR details ILIKE $4 OR user_name ILIKE $4)
        ORDER BY created_at DESC, id DESC
        LIMIT $5
        "#,
    )
    .bind(ev_f)
    .bind(&ev_pat)
    .bind(srch)
    .bind(&srch_pat)
    .bind(lim)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let list: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.try_get::<i32, _>("id").unwrap_or(0),
                "event_type": r.try_get::<String, _>("event_type").unwrap_or_default(),
                "action_title": r.try_get::<String, _>("action_title").unwrap_or_default(),
                "details": r.try_get::<String, _>("details").unwrap_or_default(),
                "user_name": r.try_get::<String, _>("user_name").unwrap_or_default(),
                "device_fingerprint": r.try_get::<String, _>("device_fingerprint").unwrap_or_default(),
                "created_at": r.try_get::<Option<String>, _>("created_at").unwrap_or(None),
            })
        })
        .collect();
    Value::Array(list)
}

pub async fn get_suppliers_summary(db: &PgPool) -> Value {
    let rows = sqlx::query(
        r#"
        SELECT
            COALESCE(NULLIF(TRIM(supplier), ''), '[Без поставщика]') as supplier_name,
            COUNT(*)::bigint as unique_products_count,
            COALESCE(SUM(stock), 0)::bigint as total_stock_pieces,
            COALESCE(SUM(stock * COALESCE(cost_price, 0)), 0) as total_stock_cost_value
        FROM products
        WHERE (is_deleted = 0 OR is_deleted IS NULL)
        GROUP BY 1
        ORDER BY total_stock_cost_value DESC
        "#,
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let list: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "supplier_name": r.try_get::<String, _>("supplier_name").unwrap_or_default(),
                "unique_products_count": r.try_get::<i64, _>("unique_products_count").unwrap_or(0),
                "total_stock_pieces": r.try_get::<i64, _>("total_stock_pieces").unwrap_or(0),
                "total_stock_cost_value": dec_to_num(r.try_get::<Decimal, _>("total_stock_cost_value").unwrap_or_default()),
            })
        })
        .collect();
    Value::Array(list)
}

pub async fn add_customer_wish(db: &PgPool, item_name: &str, phone: &str, requested_by: &str) -> Value {
    let trimmed = item_name.trim();
    if trimmed.is_empty() {
        return json!({ "success": false, "message": "Название товара не может быть пустым" });
    }
    let full_name = if phone.trim().is_empty() {
        trimmed.to_string()
    } else {
        format!("{} ({})", trimmed, phone.trim())
    };
    let res = sqlx::query(
        r#"
        INSERT INTO wishes (item_name, cashier_name, requested_at)
        VALUES ($1, $2, now() AT TIME ZONE 'Asia/Tashkent')
        RETURNING id
        "#,
    )
    .bind(&full_name)
    .bind(requested_by)
    .fetch_one(db)
    .await;

    match res {
        Ok(row) => {
            let wid: i32 = row.try_get("id").unwrap_or(0);
            let _ = sqlx::query(
                r#"
                INSERT INTO audit_logs (event_type, action_title, details, user_name, device_fingerprint, ip_address, created_at)
                VALUES ('wish_add', $1, $2, $3, 'MCP Client', '127.0.0.1', now() AT TIME ZONE 'Asia/Tashkent')
                "#,
            )
            .bind(format!("Заявка покупателя: {}", full_name))
            .bind(format!("Добавлено через MCP/Telegram: {}", requested_by))
            .bind(requested_by)
            .execute(db)
            .await;

            json!({
                "success": true,
                "message": format!("Заявка на товар \"{}\" успешно добавлена в CRM", full_name),
                "wish": { "id": wid, "item_name": full_name, "cashier_name": requested_by }
            })
        }
        Err(e) => json!({ "success": false, "message": format!("Ошибка: {}", e) }),
    }
}

pub async fn get_customer_wishes(db: &PgPool, limit: i64) -> Value {
    let lim = limit.clamp(1, 100);
    let rows = sqlx::query(
        r#"
        SELECT id, item_name, COALESCE(cashier_name, 'Кассир') as cashier_name,
               TO_CHAR(requested_at, 'YYYY-MM-DD HH24:MI') as requested_at
        FROM wishes
        ORDER BY id DESC
        LIMIT $1
        "#,
    )
    .bind(lim)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let list: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.try_get::<i32, _>("id").unwrap_or(0),
                "item_name": r.try_get::<String, _>("item_name").unwrap_or_default(),
                "cashier_name": r.try_get::<String, _>("cashier_name").unwrap_or_default(),
                "requested_at": r.try_get::<Option<String>, _>("requested_at").unwrap_or(None),
            })
        })
        .collect();
    Value::Array(list)
}

pub async fn execute_tool(db: &PgPool, name: &str, args: &Value) -> Value {
    match name {
        "get_store_overview" => get_store_overview(db).await,
        "get_current_shift" => get_current_shift(db).await,
        "search_products" => {
            let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(20);
            let in_stock = args.get("in_stock_only").and_then(|v| v.as_bool()).unwrap_or(false);
            search_products(db, q, limit, in_stock).await
        }
        "get_low_stock_products" => {
            let th = args.get("threshold").and_then(|v| v.as_i64()).unwrap_or(3) as i32;
            let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(50);
            let supp = args.get("supplier").and_then(|v| v.as_str()).unwrap_or("");
            get_low_stock_products(db, th, limit, supp).await
        }
        "get_sales_analytics" => {
            let days = args.get("days").and_then(|v| v.as_i64()).unwrap_or(7);
            get_sales_analytics(db, days).await
        }
        "get_audit_journal" => {
            let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(30);
            let ev = args.get("event_type").and_then(|v| v.as_str()).unwrap_or("");
            let s = args.get("search").and_then(|v| v.as_str()).unwrap_or("");
            get_audit_journal(db, limit, ev, s).await
        }
        "get_suppliers_summary" => get_suppliers_summary(db).await,
        "add_customer_wish" => {
            let item = args.get("item_name").and_then(|v| v.as_str()).unwrap_or("");
            let phone = args.get("phone").and_then(|v| v.as_str()).unwrap_or("");
            let by = args.get("requested_by").and_then(|v| v.as_str()).unwrap_or("AI Ассистент");
            add_customer_wish(db, item, phone, by).await
        }
        "get_customer_wishes" => {
            let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(20);
            get_customer_wishes(db, limit).await
        }
        _ => json!({ "error": format!("Неизвестная функция: {}", name) }),
    }
}

pub fn mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "get_store_overview",
            "description": "High-level store summary: SKU count, total stock pieces, cost & retail valuation, out-of-stock/low-stock counts, and shift status.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "get_current_shift",
            "description": "Real-time current cash shift details: cashier, cash drawer expected, sales breakdown, services, expenses, recent operations.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "search_products",
            "description": "Search catalog products by name, barcode, supplier, brand, model, or category.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "limit": { "type": "integer", "default": 20 },
                    "in_stock_only": { "type": "boolean", "default": false }
                },
                "required": ["query"]
            }
        },
        {
            "name": "get_low_stock_products",
            "description": "List products that are out of stock or low in stock (stock <= threshold).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threshold": { "type": "integer", "default": 3 },
                    "limit": { "type": "integer", "default": 50 },
                    "supplier": { "type": "string", "default": "" }
                }
            }
        },
        {
            "name": "get_sales_analytics",
            "description": "Financial & sales analytics over the last N days: revenue, gross/net profit, payment methods, services, expenses, top-10 products.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "days": { "type": "integer", "default": 7 }
                }
            }
        },
        {
            "name": "get_audit_journal",
            "description": "Fetch security & staff audit logs filtered optionally by event_type or search.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "default": 30 },
                    "event_type": { "type": "string", "default": "" },
                    "search": { "type": "string", "default": "" }
                }
            }
        },
        {
            "name": "get_suppliers_summary",
            "description": "Summary of all suppliers with product counts, stock pieces, and inventory cost.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "add_customer_wish",
            "description": "Register a new customer product request/wish.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "item_name": { "type": "string" },
                    "phone": { "type": "string", "default": "" },
                    "requested_by": { "type": "string", "default": "AI Ассистент" }
                },
                "required": ["item_name"]
            }
        },
        {
            "name": "get_customer_wishes",
            "description": "Fetch recent customer wishes.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "default": 20 }
                }
            }
        }
    ])
}

pub async fn handle_jsonrpc(db: &PgPool, req: Value) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or(json!({}));

    // Notifications without id don't expect a JSON-RPC response body
    if id.is_none() || id.as_ref() == Some(&Value::Null) {
        if method == "notifications/initialized" || method.starts_with("notifications/") {
            return None;
        }
    }

    let req_id = id.unwrap_or(Value::Null);
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {
                "tools": { "listChanged": false },
                "resources": { "subscribe": false, "listChanged": false },
                "prompts": { "listChanged": false }
            },
            "serverInfo": {
                "name": "easy-crm-rust-mcp",
                "version": "3.20"
            },
            "instructions": "Easy CRM Rust MCP Server: inventory, shifts, sales analytics, wishes, suppliers, and audit journal (UZS / сум)."
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": mcp_tool_definitions() }),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let res_val = execute_tool(db, name, &args).await;
            let text_out = serde_json::to_string_pretty(&res_val).unwrap_or_else(|_| res_val.to_string());
            json!({
                "content": [{ "type": "text", "text": text_out }],
                "isError": false
            })
        }
        "resources/list" => json!({
            "resources": [
                { "uri": "crm://store/overview", "name": "Store Overview", "mimeType": "application/json" },
                { "uri": "crm://shift/current", "name": "Current Cash Shift", "mimeType": "application/json" },
                { "uri": "crm://stock/out_of_stock", "name": "Out Of Stock Products", "mimeType": "application/json" }
            ]
        }),
        "resources/read" => {
            let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("");
            let payload = match uri {
                "crm://store/overview" => get_store_overview(db).await,
                "crm://shift/current" => get_current_shift(db).await,
                "crm://stock/out_of_stock" => get_low_stock_products(db, 0, 100, "").await,
                _ => json!({ "error": "Unknown resource" }),
            };
            json!({
                "contents": [{
                    "uri": uri,
                    "mimeType": "application/json",
                    "text": serde_json::to_string_pretty(&payload).unwrap_or_default()
                }]
            })
        }
        "prompts/list" => json!({
            "prompts": [
                { "name": "daily_financial_summary", "description": "Управленческий финансовый отчет смены и недели" },
                { "name": "procurement_plan", "description": "План закупки дефицитных товаров и заявок" },
                { "name": "security_audit", "description": "Аудит кассовой дисциплины и событий" }
            ]
        }),
        "prompts/get" => {
            let pname = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let prompt_txt = match pname {
                "daily_financial_summary" => "Сформируй краткий управленческий отчет Easy CRM: вызови get_current_shift и get_sales_analytics(days=7).",
                "procurement_plan" => "Вызови get_low_stock_products(threshold=2) и get_customer_wishes(), сгруппируй по поставщикам и посчитай бюджет.",
                "security_audit" => "Вызови get_audit_journal(limit=30) и проверь списания, возвраты и входы.",
                _ => "Помоги проанализировать данные магазина Easy CRM.",
            };
            json!({
                "messages": [{
                    "role": "user",
                    "content": { "type": "text", "text": prompt_txt }
                }]
            })
        }
        _ => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32601, "message": format!("Method not found: {}", method) }
            }))
        }
    };

    Some(json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "result": result
    }))
}

pub async fn run_stdio_server_from_url(db_url: &str) -> anyhow::Result<()> {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(5)
        .connect(db_url)
        .await?;
    run_stdio_server(pool).await
}

pub async fn run_stdio_server(db: PgPool) -> anyhow::Result<()> {
    let stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut reader = BufReader::new(stdin).lines();
    while let Ok(Some(line)) = reader.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(req) = serde_json::from_str::<Value>(trimmed) {
            if let Some(resp) = handle_jsonrpc(&db, req).await {
                let mut out = serde_json::to_string(&resp)?;
                out.push('\n');
                stdout.write_all(out.as_bytes()).await?;
                stdout.flush().await?;
            }
        }
    }
    Ok(())
}

// --- HTTP/SSE Routes inside Axum ---

#[derive(Debug, Deserialize)]
pub struct SessionQuery {
    pub session_id: Option<String>,
}

async fn sse_connect_with_hub(
    hub: McpSseHub,
    message_base_path: &str,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let sid = format!(
        "mcp_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );
    let (tx, rx) = broadcast::channel::<String>(64);
    {
        let mut map = hub.sessions.write().await;
        map.insert(sid.clone(), tx);
    }
    let endpoint_url = format!("{}?session_id={}", message_base_path, sid);

    let stream = async_stream_channel(endpoint_url, rx);
    Sse::new(stream).keep_alive(KeepAlive::default())
}

fn async_stream_channel(
    endpoint_url: String,
    mut rx_broadcast: broadcast::Receiver<String>,
) -> impl Stream<Item = Result<Event, Infallible>> {
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(32);
    tokio::spawn(async move {
        if tx
            .send(Ok(Event::default().event("endpoint").data(endpoint_url)))
            .await
            .is_err()
        {
            return;
        }
        loop {
            match rx_broadcast.recv().await {
                Ok(msg) => {
                    if tx
                        .send(Ok(Event::default().event("message").data(msg)))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    futures_util::stream::unfold(rx, |mut r| async move {
        r.recv().await.map(|item| (item, r))
    })
}

pub async fn sse_stream(
    State(state): State<SharedState>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let hub = McpSseHub {
        db: state.db.clone(),
        sessions: get_sessions_map().await,
    };
    sse_connect_with_hub(hub, "/api/mcp/message").await
}

pub async fn sse_message(
    State(state): State<SharedState>,
    Query(q): Query<SessionQuery>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let sessions = get_sessions_map().await;
    let resp_opt = handle_jsonrpc(&state.db, body).await;
    if let Some(resp) = resp_opt {
        if let Some(sid) = q.session_id.as_deref() {
            let map = sessions.read().await;
            if let Some(tx) = map.get(sid) {
                let _ = tx.send(resp.to_string());
                return (StatusCode::ACCEPTED, Json(resp));
            }
        }
        return (StatusCode::OK, Json(resp));
    }
    (StatusCode::ACCEPTED, Json(json!({ "ok": true })))
}

async fn standalone_sse(
    State(hub): State<McpSseHub>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    sse_connect_with_hub(hub, "/messages").await
}

async fn standalone_messages(
    State(hub): State<McpSseHub>,
    Query(q): Query<SessionQuery>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let resp_opt = handle_jsonrpc(&hub.db, body).await;
    if let Some(resp) = resp_opt {
        if let Some(sid) = q.session_id.as_deref() {
            let map = hub.sessions.read().await;
            if let Some(tx) = map.get(sid) {
                let _ = tx.send(resp.to_string());
                return (StatusCode::ACCEPTED, Json(resp));
            }
        }
        return (StatusCode::OK, Json(resp));
    }
    (StatusCode::ACCEPTED, Json(json!({ "ok": true })))
}

pub async fn status(State(state): State<SharedState>) -> impl IntoResponse {
    let exe_path = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "easy-crm-desktop.exe".to_string());

    let tools = json!([
        {"name": "get_store_overview", "desc": "Общая статистика магазина: каталог, количество штук, себестоимость и розничная оценка, дефицит"},
        {"name": "get_current_shift", "desc": "Текущая кассовая смена: кассир, продажи (нал/карта/перевод/mix), услуги, расходы, сумма в кассе"},
        {"name": "search_products", "desc": "Поиск товаров по названию, штрихкоду, категории, бренду, модели, поставщику"},
        {"name": "get_low_stock_products", "desc": "Список заканчивающихся и отсутствующих товаров для планирования закупки"},
        {"name": "get_sales_analytics", "desc": "Финансовая аналитика за период: чистая прибыль, выручка, топ-10 товаров"},
        {"name": "get_audit_journal", "desc": "Журнал аудита действий персонала, возвратов, списаний, изменений цен"},
        {"name": "get_suppliers_summary", "desc": "Сводка по всем поставщикам и объемам поставок"},
        {"name": "add_customer_wish", "desc": "Добавление заявки покупателя на товар под заказ"},
        {"name": "get_customer_wishes", "desc": "Просмотр списка ожидаемых товаров по заявкам покупателей"}
    ]);

    let claude_cfg = json!({
        "mcpServers": {
            "easy-crm": {
                "command": exe_path,
                "args": ["--mcp"]
            }
        }
    });

    Json(json!({
        "success": true,
        "mcp_installed": true,
        "engine": "Rust Native MCP",
        "sse_running": state.mcp_sse_running.load(Ordering::Relaxed),
        "sse_url": "http://127.0.0.1:8765/sse",
        "script_path": exe_path,
        "tools": tools,
        "claude_config": claude_cfg
    }))
}

pub async fn start_sse(State(state): State<SharedState>) -> impl IntoResponse {
    if state.mcp_sse_running.load(Ordering::Relaxed) {
        return Json(json!({
            "success": true,
            "message": "MCP SSE сервер (Rust) уже работает на http://127.0.0.1:8765/sse",
            "sse_url": "http://127.0.0.1:8765/sse"
        }));
    }

    let listener = match tokio::net::TcpListener::bind("127.0.0.1:8765").await {
        Ok(l) => l,
        Err(e) => {
            return Json(json!({
                "success": false,
                "message": format!("Не удалось открыть порт 8765 (возможно уже занят): {}", e),
                "sse_url": "http://127.0.0.1:8765/sse"
            }))
        }
    };

    state.mcp_sse_running.store(true, Ordering::Relaxed);
    let hub = McpSseHub {
        db: state.db.clone(),
        sessions: get_sessions_map().await,
    };
    let flag = state.mcp_sse_running.clone();

    tokio::spawn(async move {
        let app = Router::new()
            .route("/sse", get(standalone_sse))
            .route("/messages", post(standalone_messages))
            .with_state(hub);
        if let Err(e) = axum::serve(listener, app).await {
            tracing::error!("Rust MCP SSE error: {}", e);
        }
        flag.store(false, Ordering::Relaxed);
    });

    Json(json!({
        "success": true,
        "message": "MCP SSE сервер (Rust) успешно запущен на http://127.0.0.1:8765/sse",
        "sse_url": "http://127.0.0.1:8765/sse"
    }))
}
