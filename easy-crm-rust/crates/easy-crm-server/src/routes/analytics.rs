use axum::{
    extract::{Query, State},
    response::IntoResponse,
    Json,
};
use chrono::NaiveDateTime;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::json;
use crate::state::SharedState;

#[derive(Debug, Deserialize)]
pub struct StatsQuery {
    pub start_date: Option<String>,
    pub end_date: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ProcurementQuery {
    pub days: Option<i64>,
    pub category: Option<String>,
    pub brand: Option<String>,
    pub model: Option<String>,
    pub suffix: Option<String>,
    pub supplier: Option<String>,
    pub urgency: Option<String>,
    pub lead_time_days: Option<i64>,
    pub safety_ratio: Option<f64>,
    pub search: Option<String>,
}

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct TopProductRow {
    pub name: Option<String>,
    pub sold_qty: Option<i64>,
    pub revenue: Option<Decimal>,
}

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct TopProductDetailedRow {
    pub name: Option<String>,
    pub barcode: Option<String>,
    pub sold_qty: Option<i64>,
    pub revenue: Option<Decimal>,
    pub profit: Option<Decimal>,
}

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct SalesByTypeRow {
    pub type_name: Option<String>,
    pub sold_qty: Option<i64>,
    pub revenue: Option<Decimal>,
}

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct SalesByModelRow {
    pub phone_model: Option<String>,
    pub sold_qty: Option<i64>,
    pub revenue: Option<Decimal>,
}

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct SalesByDayRow {
    pub date: Option<chrono::NaiveDate>,
    pub revenue: Option<Decimal>,
    pub profit: Option<Decimal>,
    pub items_count: Option<i64>,
}

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct StagnantProductRow {
    pub id: i32,
    pub name: String,
    pub barcode: Option<String>,
    pub stock: i32,
    pub last_sale: Option<NaiveDateTime>,
}

pub async fn stats(
    State(state): State<SharedState>,
    Query(query): Query<StatsQuery>,
) -> impl IntoResponse {
    let res = compute_dashboard_stats(
        &state.db,
        query.start_date.as_deref(),
        query.end_date.as_deref(),
    )
    .await;
    Json(json!({ "success": true, "stats": res }))
}

pub async fn compute_dashboard_stats(
    db: &sqlx::PgPool,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> serde_json::Value {
    // 1. TODAY's stats
    let today_sales = sqlx::query_as::<_, (Option<Decimal>, Option<Decimal>, Option<i64>)>(
        r#"
        SELECT 
            COALESCE(SUM(price_final * quantity), 0),
            COALESCE(SUM((price_final - cost_price) * quantity), 0),
            COALESCE(SUM(quantity), 0)
        FROM sales
        WHERE sold_at::date = ((NOW() AT TIME ZONE 'Asia/Tashkent')::date)
        "#
    )
    .fetch_one(db)
    .await
    .unwrap_or((Some(Decimal::ZERO), Some(Decimal::ZERO), Some(0)));

    let today_revenue = today_sales.0.unwrap_or(Decimal::ZERO);
    let today_profit = today_sales.1.unwrap_or(Decimal::ZERO);
    let today_items_sold = today_sales.2.unwrap_or(0);

    let today_expenses = sqlx::query_scalar::<_, Option<Decimal>>(
        "SELECT COALESCE(SUM(amount), 0) FROM expenses WHERE expense_date::date = ((NOW() AT TIME ZONE 'Asia/Tashkent')::date)"
    )
    .fetch_one(db)
    .await
    .unwrap_or(None)
    .unwrap_or(Decimal::ZERO);

    let today_net_profit = today_profit - today_expenses;

    let today_top_products = sqlx::query_as::<_, TopProductRow>(
        r#"
        SELECT COALESCE(p.name, '[Удаленный товар (ID ' || s.product_id || ')]') as name,
               SUM(s.quantity) as sold_qty, SUM(s.price_final * s.quantity) as revenue
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        WHERE s.sold_at::date = ((NOW() AT TIME ZONE 'Asia/Tashkent')::date)
        GROUP BY s.product_id, p.name
        ORDER BY sold_qty DESC
        LIMIT 5
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let today_sales_list = sqlx::query_as::<_, super::shifts::SaleItemRow>(
        r#"
        SELECT s.id, s.product_id, COALESCE(p.name, '[Удаленный товар (ID ' || s.product_id || ')]') as product_name, 
               COALESCE(p.barcode, '—') as barcode, s.quantity, s.price_original, s.discount_percent, 
               s.price_final, s.cost_price, s.payment_method, s.mix_cash, s.mix_card, s.sold_at,
               COALESCE(p.stock, 0) as current_stock, COALESCE(s.receipt_id, '') as receipt_id
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        WHERE s.sold_at::date = ((NOW() AT TIME ZONE 'Asia/Tashkent')::date)
        ORDER BY s.id DESC
        LIMIT 50
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let today_sales_by_type = sqlx::query_as::<_, SalesByTypeRow>(
        r#"
        SELECT COALESCE(NULLIF(p.type, ''), 'Без категории') as type_name,
               SUM(s.quantity) as sold_qty, SUM(s.price_final * s.quantity) as revenue
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        WHERE s.sold_at::date = ((NOW() AT TIME ZONE 'Asia/Tashkent')::date)
        GROUP BY p.type
        ORDER BY revenue DESC, sold_qty DESC
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let today_sales_by_model = sqlx::query_as::<_, SalesByModelRow>(
        r#"
        SELECT COALESCE(NULLIF(TRIM(COALESCE(p.brand, '') || ' ' || COALESCE(p.model, '')), ''), 'Без модели') as phone_model,
               SUM(s.quantity) as sold_qty, SUM(s.price_final * s.quantity) as revenue
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        WHERE s.sold_at::date = ((NOW() AT TIME ZONE 'Asia/Tashkent')::date)
        GROUP BY 1
        ORDER BY revenue DESC, sold_qty DESC
        LIMIT 20
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let today_top_products_detailed = sqlx::query_as::<_, TopProductDetailedRow>(
        r#"
        SELECT COALESCE(p.name, '[Удаленный товар (ID ' || s.product_id || ')]') as name,
               COALESCE(p.barcode, '—') as barcode,
               SUM(s.quantity) as sold_qty,
               SUM(s.price_final * s.quantity) as revenue,
               SUM((s.price_final - s.cost_price) * s.quantity) as profit
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        WHERE s.sold_at::date = ((NOW() AT TIME ZONE 'Asia/Tashkent')::date)
        GROUP BY s.product_id, p.name, p.barcode
        ORDER BY revenue DESC, sold_qty DESC
        LIMIT 20
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let today_services = sqlx::query_as::<_, easy_crm_core::models::Service>(
        r#"
        SELECT * FROM services
        WHERE created_at::date = ((NOW() AT TIME ZONE 'Asia/Tashkent')::date)
        ORDER BY id DESC
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let today_services_total: Decimal = today_services.iter().map(|s| s.amount).sum();

    // 2. ALL-TIME stats
    let all_sales = sqlx::query_as::<_, (Option<Decimal>, Option<Decimal>, Option<i64>)>(
        r#"
        SELECT 
            COALESCE(SUM(price_final * quantity), 0),
            COALESCE(SUM((price_final - cost_price) * quantity), 0),
            COALESCE(SUM(quantity), 0)
        FROM sales
        "#
    )
    .fetch_one(db)
    .await
    .unwrap_or((Some(Decimal::ZERO), Some(Decimal::ZERO), Some(0)));

    let total_revenue = all_sales.0.unwrap_or(Decimal::ZERO);
    let total_profit = all_sales.1.unwrap_or(Decimal::ZERO);
    let total_items_sold = all_sales.2.unwrap_or(0);

    let total_expenses = sqlx::query_scalar::<_, Option<Decimal>>(
        "SELECT COALESCE(SUM(amount), 0) FROM expenses"
    )
    .fetch_one(db)
    .await
    .unwrap_or(None)
    .unwrap_or(Decimal::ZERO);

    let total_net_profit = total_profit - total_expenses;

    let all_top_products = sqlx::query_as::<_, TopProductRow>(
        r#"
        SELECT COALESCE(p.name, '[Удаленный товар (ID ' || s.product_id || ')]') as name,
               SUM(s.quantity) as sold_qty, SUM(s.price_final * s.quantity) as revenue
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        GROUP BY s.product_id, p.name
        ORDER BY sold_qty DESC
        LIMIT 5
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let all_sales_list = sqlx::query_as::<_, super::shifts::SaleItemRow>(
        r#"
        SELECT s.id, s.product_id, COALESCE(p.name, '[Удаленный товар (ID ' || s.product_id || ')]') as product_name, 
               COALESCE(p.barcode, '—') as barcode, s.quantity, s.price_original, s.discount_percent, 
               s.price_final, s.cost_price, s.payment_method, s.mix_cash, s.mix_card, s.sold_at,
               COALESCE(p.stock, 0) as current_stock, COALESCE(s.receipt_id, '') as receipt_id
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        ORDER BY s.id DESC
        LIMIT 50
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let all_sales_by_type = sqlx::query_as::<_, SalesByTypeRow>(
        r#"
        SELECT COALESCE(NULLIF(p.type, ''), 'Без категории') as type_name,
               SUM(s.quantity) as sold_qty, SUM(s.price_final * s.quantity) as revenue
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        GROUP BY p.type
        ORDER BY revenue DESC, sold_qty DESC
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let all_sales_by_model = sqlx::query_as::<_, SalesByModelRow>(
        r#"
        SELECT COALESCE(NULLIF(TRIM(COALESCE(p.brand, '') || ' ' || COALESCE(p.model, '')), ''), 'Без модели') as phone_model,
               SUM(s.quantity) as sold_qty, SUM(s.price_final * s.quantity) as revenue
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        GROUP BY 1
        ORDER BY revenue DESC, sold_qty DESC
        LIMIT 20
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let all_top_products_detailed = sqlx::query_as::<_, TopProductDetailedRow>(
        r#"
        SELECT COALESCE(p.name, '[Удаленный товар (ID ' || s.product_id || ')]') as name,
               COALESCE(p.barcode, '—') as barcode,
               SUM(s.quantity) as sold_qty,
               SUM(s.price_final * s.quantity) as revenue,
               SUM((s.price_final - s.cost_price) * s.quantity) as profit
        FROM sales s
        LEFT JOIN products p ON s.product_id = p.id
        GROUP BY s.product_id, p.name, p.barcode
        ORDER BY revenue DESC, sold_qty DESC
        LIMIT 20
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let all_services = sqlx::query_as::<_, easy_crm_core::models::Service>(
        "SELECT * FROM services ORDER BY id DESC LIMIT 100"
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let all_services_total: Decimal = all_services.iter().map(|s| s.amount).sum();

    // 3. GLOBAL METRICS
    let gm = sqlx::query_as::<_, (i64, i64, Option<Decimal>, Option<Decimal>)>(
        r#"
        SELECT 
            COUNT(*),
            COALESCE(SUM(CASE WHEN stock = 0 THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(COALESCE(cost_price, 0.0) * stock), 0),
            COALESCE(SUM(COALESCE(price, 0.0) * stock), 0)
        FROM products WHERE is_deleted = 0 OR is_deleted IS NULL
        "#
    )
    .fetch_one(db)
    .await
    .unwrap_or((0, 0, Some(Decimal::ZERO), Some(Decimal::ZERO)));

    let total_products = gm.0;
    let out_of_stock_count = gm.1;
    let inv_cost = gm.2.unwrap_or(Decimal::ZERO);
    let inv_sell = gm.3.unwrap_or(Decimal::ZERO);
    let exp_profit = inv_sell - inv_cost;

    // 4. Sales by day (last 14 days)
    let sales_by_day = sqlx::query_as::<_, SalesByDayRow>(
        r#"
        SELECT sold_at::date as date, 
               SUM(price_final * quantity) as revenue, 
               SUM((price_final - cost_price) * quantity) as profit,
               SUM(quantity) as items_count
        FROM sales
        GROUP BY sold_at::date
        ORDER BY date DESC
        LIMIT 14
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    // 5. Stagnant products
    let stagnant_products = sqlx::query_as::<_, StagnantProductRow>(
        r#"
        SELECT p.id, p.name, p.barcode, p.stock, s.last_sale
        FROM products p
        LEFT JOIN (
            SELECT product_id, MAX(sold_at) as last_sale
            FROM sales
            GROUP BY product_id
        ) s ON p.id = s.product_id
        WHERE (p.is_deleted = 0 OR p.is_deleted IS NULL) AND p.stock > 0
        ORDER BY s.last_sale ASC NULLS FIRST, p.id ASC
        LIMIT 50
        "#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let mut res = json!({
        "today": {
            "revenue": today_revenue,
            "profit": today_profit,
            "expenses": today_expenses,
            "net_profit": today_net_profit,
            "items_sold": today_items_sold,
            "top_products": today_top_products,
            "sales_list": today_sales_list,
            "services_list": today_services,
            "services_total": today_services_total,
            "sales_by_type": today_sales_by_type,
            "sales_by_model": today_sales_by_model,
            "top_products_detailed": today_top_products_detailed
        },
        "all_time": {
            "revenue": total_revenue,
            "profit": total_profit,
            "expenses": total_expenses,
            "net_profit": total_net_profit,
            "items_sold": total_items_sold,
            "top_products": all_top_products,
            "sales_list": all_sales_list,
            "services_list": all_services,
            "services_total": all_services_total,
            "sales_by_type": all_sales_by_type,
            "sales_by_model": all_sales_by_model,
            "top_products_detailed": all_top_products_detailed
        },
        "inventory_value": {
            "cost": inv_cost,
            "selling": inv_sell,
            "expected_profit": exp_profit
        },
        "out_of_stock_count": out_of_stock_count,
        "total_products": total_products,
        "sales_by_day": sales_by_day,
        "stagnant_products": stagnant_products
    });

    // Custom period if dates provided
    if let (Some(s_date), Some(e_date)) = (start_date, end_date) {
        if !s_date.is_empty() && !e_date.is_empty() {
            let p_sales = sqlx::query_as::<_, (Option<Decimal>, Option<Decimal>, Option<i64>)>(
                r#"
                SELECT 
                    COALESCE(SUM(price_final * quantity), 0),
                    COALESCE(SUM((price_final - cost_price) * quantity), 0),
                    COALESCE(SUM(quantity), 0)
                FROM sales
                WHERE sold_at::date >= $1::date AND sold_at::date <= $2::date
                "#
            )
            .bind(s_date)
            .bind(e_date)
            .fetch_one(db)
            .await
            .unwrap_or((Some(Decimal::ZERO), Some(Decimal::ZERO), Some(0)));

            let p_rev = p_sales.0.unwrap_or(Decimal::ZERO);
            let p_prof = p_sales.1.unwrap_or(Decimal::ZERO);
            let p_items = p_sales.2.unwrap_or(0);

            let p_exp = sqlx::query_scalar::<_, Option<Decimal>>(
                "SELECT COALESCE(SUM(amount), 0) FROM expenses WHERE expense_date::date >= $1::date AND expense_date::date <= $2::date"
            )
            .bind(s_date)
            .bind(e_date)
            .fetch_one(db)
            .await
            .unwrap_or(None)
            .unwrap_or(Decimal::ZERO);

            let custom_sales_list = sqlx::query_as::<_, super::shifts::SaleItemRow>(
                r#"
                SELECT s.id, s.product_id, COALESCE(p.name, '[Удаленный товар (ID ' || s.product_id || ')]') as product_name, 
                       COALESCE(p.barcode, '—') as barcode, s.quantity, s.price_original, s.discount_percent, 
                       s.price_final, s.cost_price, s.payment_method, s.mix_cash, s.mix_card, s.sold_at,
                       COALESCE(p.stock, 0) as current_stock, COALESCE(s.receipt_id, '') as receipt_id
                FROM sales s
                LEFT JOIN products p ON s.product_id = p.id
                WHERE s.sold_at::date >= $1::date AND s.sold_at::date <= $2::date
                ORDER BY s.id DESC
                LIMIT 100
                "#
            )
            .bind(s_date)
            .bind(e_date)
            .fetch_all(db)
            .await
            .unwrap_or_default();

            let custom_obj = json!({
                "revenue": p_rev,
                "profit": p_prof,
                "expenses": p_exp,
                "net_profit": p_prof - p_exp,
                "items_sold": p_items,
                "top_products": [],
                "sales_list": custom_sales_list,
                "services_list": [],
                "services_total": 0,
                "sales_by_type": [],
                "sales_by_model": [],
                "top_products_detailed": []
            });
            res["custom"] = custom_obj;
        }
    }

    res
}

#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct ProcurementRow {
    pub id: i32,
    pub name: String,
    pub barcode: Option<String>,
    pub r#type: Option<String>,
    pub brand: Option<String>,
    pub model: Option<String>,
    pub unique_suffix: Option<String>,
    pub cost_price: Option<Decimal>,
    pub price: Decimal,
    pub stock: i32,
    pub supplier: Option<String>,
    pub sold_qty: Option<i64>,
    pub revenue: Option<Decimal>,
    pub last_sold_at: Option<NaiveDateTime>,
    pub last_purchased_at: Option<NaiveDateTime>,
}

pub async fn procurement_list(
    State(state): State<SharedState>,
    Query(query): Query<ProcurementQuery>,
) -> impl IntoResponse {
    let days = query.days.unwrap_or(30).max(1);
    let lead_time_days = query.lead_time_days.unwrap_or(14).max(1) as f64;
    let safety_ratio = query.safety_ratio.unwrap_or(1.2).max(1.0);
    let lead_factor = (lead_time_days / (days as f64)) * safety_ratio;

    let rows = sqlx::query_as::<_, ProcurementRow>(
        r#"
        SELECT 
            p.id, p.name, p.barcode, p.type, p.brand, p.model, p.unique_suffix,
            p.cost_price, p.price, p.stock, p.supplier,
            COALESCE(s.sold_qty, 0) as sold_qty,
            COALESCE(s.revenue, 0.0) as revenue,
            s_last.last_sold_at,
            pu_last.last_purchased_at
        FROM products p
        LEFT JOIN (
            SELECT product_id, SUM(quantity) as sold_qty, SUM(price_final * quantity) as revenue
            FROM sales
            WHERE sold_at >= (NOW() AT TIME ZONE 'Asia/Tashkent') - ($1 || ' days')::interval
            GROUP BY product_id
        ) s ON p.id = s.product_id
        LEFT JOIN (
            SELECT product_id, MAX(sold_at) as last_sold_at FROM sales GROUP BY product_id
        ) s_last ON p.id = s_last.product_id
        LEFT JOIN (
            SELECT product_id, MAX(purchase_date) as last_purchased_at FROM purchases GROUP BY product_id
        ) pu_last ON p.id = pu_last.product_id
        WHERE (p.is_deleted = 0 OR p.is_deleted IS NULL)
        ORDER BY (CASE WHEN p.stock = 0 THEN 0 WHEN p.stock <= 2 THEN 1 WHEN p.stock <= 5 THEN 2 ELSE 3 END) ASC,
                 p.stock ASC,
                 COALESCE(s.sold_qty, 0) DESC,
                 p.name ASC
        LIMIT 500
        "#
    )
    .bind(days.to_string())
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut items = Vec::new();
    let mut total_urgent = 0;
    let mut total_rec_units = 0;
    let mut total_order_cost = Decimal::ZERO;

    for r in rows {
        let sold = r.sold_qty.unwrap_or(0);
        let stock = r.stock;
        let target_stock = ((sold as f64) * lead_factor).ceil() as i32;
        let target_stock = if sold > 0 && target_stock < (sold as i32) {
            sold as i32
        } else if sold == 0 && stock == 0 {
            2
        } else if target_stock == 0 && stock <= 2 {
            3
        } else {
            target_stock
        };

        let rec_qty = (target_stock - stock).max(0);
        let cost = r.cost_price.unwrap_or(Decimal::ZERO);
        let urgency = if stock == 0 {
            total_urgent += 1;
            "out_of_stock"
        } else if stock <= 2 {
            total_urgent += 1;
            "critical"
        } else if rec_qty > 0 {
            "warning"
        } else {
            "normal"
        };

        if rec_qty > 0 {
            total_rec_units += rec_qty;
            total_order_cost += cost * Decimal::from(rec_qty);
        }

        items.push(json!({
            "id": r.id,
            "name": r.name,
            "barcode": r.barcode.unwrap_or_default(),
            "category": r.r#type.clone().unwrap_or_default(),
            "type": r.r#type.unwrap_or_default(),
            "brand": r.brand.unwrap_or_default(),
            "model": r.model.unwrap_or_default(),
            "unique_suffix": r.unique_suffix.unwrap_or_default(),
            "cost_price": cost,
            "price": r.price,
            "stock": stock,
            "supplier": r.supplier.unwrap_or_else(|| "Не указан".to_string()),
            "sold_qty": sold,
            "revenue": r.revenue.unwrap_or(Decimal::ZERO),
            "recommended_qty": rec_qty,
            "target_stock": target_stock,
            "urgency": urgency,
            "last_sold_at": r.last_sold_at,
            "last_purchased_at": r.last_purchased_at
        }));
    }

    Json(json!({
        "success": true,
        "items": items,
        "kpi": {
            "total_urgent": total_urgent,
            "total_recommended_units": total_rec_units,
            "total_order_cost": total_order_cost
        }
    }))
}

#[derive(Debug, Deserialize)]
pub struct PurchaseMatrixQuery {
    pub days: Option<i64>,
    pub category: Option<String>,
    pub brand: Option<String>,
    pub model: Option<String>,
    pub lead_time_days: Option<i64>,
    pub safety_ratio: Option<f64>,
    pub limit: Option<usize>,
}

#[derive(Debug, sqlx::FromRow)]
struct MatrixSalesRow {
    category: String,
    brand: String,
    model: String,
    variation: String,
    sold_qty: Option<i64>,
    total_revenue: Option<Decimal>,
}

#[derive(Debug, sqlx::FromRow)]
struct MatrixStockRow {
    category: String,
    brand: String,
    model: String,
    variation: String,
    current_stock: Option<i64>,
    avg_cost: Option<Decimal>,
    avg_price: Option<Decimal>,
    max_created_at: Option<NaiveDateTime>,
    last_sold_at: Option<NaiveDateTime>,
    last_purchased_at: Option<NaiveDateTime>,
}

struct VariationCellData {
    sold: i64,
    stock: i64,
}

struct ModelMatrixInfo {
    category: String,
    brand: String,
    model: String,
    sold_qty: i64,
    revenue: f64,
    stock: i64,
    initial_qty: i64,
    types: std::collections::HashMap<String, VariationCellData>,
    has_recent_activity: bool,
}

pub async fn purchase_matrix(
    State(state): State<SharedState>,
    Query(query): Query<PurchaseMatrixQuery>,
) -> impl IntoResponse {
    use std::collections::HashMap;

    let days = query.days.unwrap_or(30);
    let cat_f = query.category.as_deref().unwrap_or("all").trim().to_lowercase();
    let brand_f = query.brand.as_deref().unwrap_or("all").trim().to_lowercase();
    let model_f = query.model.as_deref().unwrap_or("all").trim().to_lowercase();
    let lead_time_days = query.lead_time_days.unwrap_or(14).max(1) as f64;
    let safety_ratio = query.safety_ratio.unwrap_or(1.2).max(1.0);
    let model_limit = query.limit.unwrap_or(0);

    let now_tashkent = (chrono::Utc::now() + chrono::Duration::hours(5)).naive_utc();
    let since_opt = if days > 0 {
        Some((now_tashkent - chrono::Duration::days(days)).format("%Y-%m-%d 00:00:00").to_string())
    } else {
        None
    };

    let mut sales_conds = vec!["(p.is_deleted = 0 OR p.is_deleted IS NULL)".to_string()];
    if let Some(ref since) = since_opt {
        sales_conds.push(format!("s.sold_at >= '{}'", since));
    }
    if !cat_f.is_empty() && cat_f != "all" {
        sales_conds.push(format!("LOWER(TRIM(COALESCE(p.type, ''))) = '{}'", cat_f.replace('\'', "''")));
    }
    if !brand_f.is_empty() && brand_f != "all" {
        sales_conds.push(format!("LOWER(TRIM(COALESCE(p.brand, ''))) = '{}'", brand_f.replace('\'', "''")));
    }
    if !model_f.is_empty() && model_f != "all" {
        sales_conds.push(format!("LOWER(TRIM(COALESCE(p.model, ''))) = '{}'", model_f.replace('\'', "''")));
    }

    let sales_sql = format!(
        r#"
        SELECT
            COALESCE(NULLIF(TRIM(p.type), ''), 'Разное') as category,
            COALESCE(NULLIF(TRIM(p.brand), ''), 'other') as brand,
            COALESCE(NULLIF(TRIM(p.model), ''), NULLIF(TRIM(p.name), ''), 'Без названия') as model,
            COALESCE(NULLIF(TRIM(p.unique_suffix), ''), NULLIF(TRIM(p.type), ''), 'Основной') as variation,
            SUM(s.quantity) as sold_qty,
            SUM(s.price_final * s.quantity) as total_revenue
        FROM sales s
        JOIN products p ON s.product_id = p.id
        WHERE {}
        GROUP BY 1, 2, 3, 4
        ORDER BY sold_qty DESC
        "#,
        sales_conds.join(" AND ")
    );
    let sales_rows = sqlx::query_as::<_, MatrixSalesRow>(&sales_sql)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();

    let mut stock_conds = vec!["(p.is_deleted = 0 OR p.is_deleted IS NULL)".to_string()];
    if !cat_f.is_empty() && cat_f != "all" {
        stock_conds.push(format!("LOWER(TRIM(COALESCE(p.type, ''))) = '{}'", cat_f.replace('\'', "''")));
    }
    if !brand_f.is_empty() && brand_f != "all" {
        stock_conds.push(format!("LOWER(TRIM(COALESCE(p.brand, ''))) = '{}'", brand_f.replace('\'', "''")));
    }
    if !model_f.is_empty() && model_f != "all" {
        stock_conds.push(format!("LOWER(TRIM(COALESCE(p.model, ''))) = '{}'", model_f.replace('\'', "''")));
    }

    let stock_sql = format!(
        r#"
        SELECT
            COALESCE(NULLIF(TRIM(p.type), ''), 'Разное') as category,
            COALESCE(NULLIF(TRIM(p.brand), ''), 'other') as brand,
            COALESCE(NULLIF(TRIM(p.model), ''), NULLIF(TRIM(p.name), ''), 'Без названия') as model,
            COALESCE(NULLIF(TRIM(p.unique_suffix), ''), NULLIF(TRIM(p.type), ''), 'Основной') as variation,
            SUM(p.stock)::bigint as current_stock,
            AVG(p.cost_price) as avg_cost,
            AVG(p.price) as avg_price,
            MAX(p.created_at) as max_created_at,
            MAX(s_sub.last_sold_at) as last_sold_at,
            MAX(pu_agg.last_purchased_at) as last_purchased_at
        FROM products p
        LEFT JOIN (SELECT product_id, MAX(sold_at) as last_sold_at FROM sales GROUP BY product_id) s_sub ON p.id = s_sub.product_id
        LEFT JOIN (SELECT product_id, MAX(purchase_date) as last_purchased_at FROM purchases GROUP BY product_id) pu_agg ON p.id = pu_agg.product_id
        WHERE {}
        GROUP BY 1, 2, 3, 4
        "#,
        stock_conds.join(" AND ")
    );
    let stock_rows = sqlx::query_as::<_, MatrixStockRow>(&stock_sql)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();

    let all_categories: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT LOWER(TRIM(type)) FROM products WHERE (is_deleted = 0 OR is_deleted IS NULL) AND type IS NOT NULL AND TRIM(type) != '' ORDER BY 1",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let all_brands: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT LOWER(TRIM(brand)) FROM products WHERE (is_deleted = 0 OR is_deleted IS NULL) AND brand IS NOT NULL AND TRIM(brand) != '' ORDER BY 1",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut m_conds = vec![
        "(is_deleted = 0 OR is_deleted IS NULL)".to_string(),
        "model IS NOT NULL".to_string(),
        "TRIM(model) != ''".to_string(),
    ];
    if !cat_f.is_empty() && cat_f != "all" {
        m_conds.push(format!("LOWER(TRIM(COALESCE(type, ''))) = '{}'", cat_f.replace('\'', "''")));
    }
    if !brand_f.is_empty() && brand_f != "all" {
        m_conds.push(format!("LOWER(TRIM(COALESCE(brand, ''))) = '{}'", brand_f.replace('\'', "''")));
    }
    let all_models: Vec<String> = sqlx::query_scalar(&format!(
        "SELECT DISTINCT LOWER(TRIM(model)) FROM products WHERE {} ORDER BY 1",
        m_conds.join(" AND ")
    ))
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut model_totals: HashMap<String, ModelMatrixInfo> = HashMap::new();
    let mut type_totals: HashMap<String, (i64, i64)> = HashMap::new(); // (sold_qty, stock)

    let mut total_items_sold = 0i64;
    let mut total_items_rev = 0.0f64;

    for r in &sales_rows {
        let qty = r.sold_qty.unwrap_or(0);
        let rev = r
            .total_revenue
            .and_then(|d| d.to_string().parse::<f64>().ok())
            .unwrap_or(0.0);
        total_items_sold += qty;
        total_items_rev += rev;

        let entry = model_totals.entry(r.model.clone()).or_insert_with(|| ModelMatrixInfo {
            category: r.category.clone(),
            brand: r.brand.clone(),
            model: r.model.clone(),
            sold_qty: 0,
            revenue: 0.0,
            stock: 0,
            initial_qty: 0,
            types: HashMap::new(),
            has_recent_activity: false,
        });
        entry.sold_qty += qty;
        entry.revenue += rev;
        let t_entry = entry.types.entry(r.variation.clone()).or_insert(VariationCellData {
            sold: 0,
            stock: 0,
        });
        t_entry.sold += qty;

        let tt = type_totals.entry(r.variation.clone()).or_insert((0, 0));
        tt.0 += qty;
    }

    for r in &stock_rows {
        let stk = r.current_stock.unwrap_or(0);
        let mut is_active = true;
        if stk == 0 {
            let days_since_sold = r.last_sold_at.map(|d| (now_tashkent - d).num_days());
            let days_since_purch = r.last_purchased_at.map(|d| (now_tashkent - d).num_days());
            let days_since_created = r.max_created_at.map(|d| (now_tashkent - d).num_days());

            if let Some(ds) = days_since_sold {
                if ds > 20 && days_since_purch.map(|dp| dp > 20).unwrap_or(true) {
                    is_active = false;
                }
            } else if days_since_purch.map(|dp| dp > 20).unwrap_or(false)
                || (days_since_purch.is_none() && days_since_created.map(|dc| dc > 20).unwrap_or(false))
                || (days_since_purch.is_none() && days_since_created.is_none())
            {
                is_active = false;
            }
        }

        let entry = model_totals.entry(r.model.clone()).or_insert_with(|| ModelMatrixInfo {
            category: r.category.clone(),
            brand: r.brand.clone(),
            model: r.model.clone(),
            sold_qty: 0,
            revenue: 0.0,
            stock: 0,
            initial_qty: 0,
            types: HashMap::new(),
            has_recent_activity: is_active,
        });
        entry.stock += stk;
        if is_active {
            entry.has_recent_activity = true;
        }
        let t_entry = entry.types.entry(r.variation.clone()).or_insert(VariationCellData {
            sold: 0,
            stock: 0,
        });
        t_entry.stock += stk;

        let tt = type_totals.entry(r.variation.clone()).or_insert((0, 0));
        tt.1 += stk;
    }

    let mut active_models: Vec<ModelMatrixInfo> = model_totals
        .into_values()
        .filter(|m| m.stock > 0 || m.has_recent_activity)
        .map(|mut m| {
            m.initial_qty = m.stock + m.sold_qty;
            m
        })
        .collect();

    active_models.sort_by(|a, b| {
        let a_prio = i32::from(a.sold_qty > 0 && a.stock == 0);
        let b_prio = i32::from(b.sold_qty > 0 && b.stock == 0);
        b_prio
            .cmp(&a_prio)
            .then_with(|| b.sold_qty.cmp(&a.sold_qty))
            .then_with(|| b.stock.cmp(&a.stock))
    });
    if model_limit > 0 && active_models.len() > model_limit {
        active_models.truncate(model_limit);
    }

    let mut top_vars: Vec<(String, i64, i64)> = type_totals
        .iter()
        .map(|(k, &(s, st))| (k.clone(), s, st))
        .collect();
    top_vars.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));
    let matrix_columns: Vec<String> = top_vars.into_iter().take(20).map(|(k, _, _)| k).collect();

    let period_days = if days > 0 { days.max(1) as f64 } else { 30.0 };
    let daily_lead_factor = (lead_time_days / period_days) * safety_ratio;

    let mut total_rec_units = 0i64;
    let mut matrix_rows = Vec::with_capacity(active_models.len());

    for m_info in &active_models {
        let mut target_demand = ((m_info.sold_qty as f64) * daily_lead_factor).round() as i64;
        if m_info.sold_qty > 0 && target_demand < m_info.sold_qty {
            target_demand = m_info.sold_qty;
        }
        if m_info.sold_qty == 0 && m_info.stock == 0 {
            target_demand = 2;
        }
        let rec_qty = (target_demand - m_info.stock).max(0);
        total_rec_units += rec_qty;

        let (status, status_text) = if m_info.sold_qty >= 1 && m_info.stock == 0 {
            ("urgent", "🔴 Срочно заказать")
        } else if rec_qty > 0 {
            ("replenish", "🟡 Докупить")
        } else if m_info.stock > 0 && m_info.sold_qty > 0 {
            ("ok", "🟢 В достатке")
        } else {
            ("excess", "⚪ Избыток")
        };

        let mut cells_map = serde_json::Map::new();
        for col_t in &matrix_columns {
            if let Some(td) = m_info.types.get(col_t) {
                cells_map.insert(
                    col_t.clone(),
                    json!({ "sold": td.sold, "stock": td.stock, "existed": true }),
                );
            } else {
                cells_map.insert(
                    col_t.clone(),
                    json!({ "sold": 0, "stock": 0, "existed": false }),
                );
            }
        }

        matrix_rows.push(json!({
            "category": m_info.category,
            "brand": m_info.brand,
            "model": m_info.model,
            "initial_qty": m_info.initial_qty,
            "sold_qty": m_info.sold_qty,
            "revenue": m_info.revenue,
            "stock": m_info.stock,
            "recommended_qty": rec_qty,
            "status": status,
            "status_text": status_text,
            "cells": cells_map
        }));
    }

    let model_colors = [
        "#206bc4", "#4299e1", "#0ca678", "#2fb344", "#f59f00",
        "#f76707", "#d63939", "#ae3ec9", "#7048e8", "#17a2b8",
        "#6610f2", "#e83e8c", "#fd7e14", "#20c997", "#6c757d",
    ];
    let mut inner_donut = Vec::new();
    let mut outer_donut = Vec::new();

    for (idx, m_info) in active_models.iter().take(12).enumerate() {
        if m_info.sold_qty <= 0 {
            continue;
        }
        let color = model_colors[idx % model_colors.len()];
        inner_donut.push(json!({
            "name": m_info.model,
            "value": m_info.sold_qty,
            "color": color
        }));

        let mut subs: Vec<(&String, &VariationCellData)> = m_info.types.iter().collect();
        subs.sort_by(|a, b| b.1.sold.cmp(&a.1.sold));
        for (t_name, t_val) in subs {
            if t_val.sold > 0 {
                outer_donut.push(json!({
                    "name": format!("{} • {}", m_info.model, t_name),
                    "model": m_info.model,
                    "case_type": t_name,
                    "value": t_val.sold
                }));
            }
        }
    }

    let bar_categories: Vec<String> = active_models
        .iter()
        .take(15)
        .filter(|m| m.sold_qty > 0)
        .map(|m| m.model.clone())
        .collect();
    let mut bar_series = Vec::new();
    for t_name in matrix_columns.iter().take(10) {
        let mut series_data = Vec::with_capacity(bar_categories.len());
        let mut has_any = false;
        for m_name in &bar_categories {
            let val = active_models
                .iter()
                .find(|m| &m.model == m_name)
                .and_then(|m| m.types.get(t_name))
                .map(|c| c.sold)
                .unwrap_or(0);
            if val > 0 {
                has_any = true;
            }
            series_data.push(val);
        }
        if has_any {
            bar_series.push(json!({ "name": t_name, "data": series_data }));
        }
    }

    let top_model_name = active_models
        .first()
        .map(|m| m.model.as_str())
        .unwrap_or("Нет данных");
    let top_model_qty = active_models.first().map(|m| m.sold_qty).unwrap_or(0);
    let top_type_name = matrix_columns
        .first()
        .map(|s| s.as_str())
        .unwrap_or("Нет данных");
    let top_type_qty = type_totals.get(top_type_name).map(|t| t.0).unwrap_or(0);

    let mut cats_with_all = vec!["all".to_string()];
    cats_with_all.extend(all_categories);
    let mut brands_with_all = vec!["all".to_string()];
    brands_with_all.extend(all_brands);
    let mut models_with_all = vec!["all".to_string()];
    models_with_all.extend(all_models);

    Json(json!({
        "success": true,
        "kpi": {
            "total_sold": total_items_sold,
            "total_revenue": total_items_rev,
            "top_model": { "name": top_model_name, "qty": top_model_qty },
            "top_type": { "name": top_type_name, "qty": top_type_qty },
            "total_recommended": total_rec_units,
            "models_count": active_models.len()
        },
        "categories": cats_with_all,
        "brands": brands_with_all,
        "models": models_with_all,
        "matrix": {
            "columns": matrix_columns,
            "rows": matrix_rows
        },
        "charts": {
            "nested_donut": {
                "inner": inner_donut,
                "outer": outer_donut
            },
            "stacked_bar": {
                "categories": bar_categories,
                "series": bar_series
            }
        }
    }))
}

pub async fn cases_purchase_matrix(
    State(state): State<SharedState>,
    query: Query<PurchaseMatrixQuery>,
) -> impl IntoResponse {
    purchase_matrix(State(state), query).await
}

#[derive(Debug, sqlx::FromRow)]
struct CategoryInflowProductRow {
    id: i32,
    type_name: String,
    brand: String,
    model: String,
    name: String,
    current_stock: i32,
    cost_price: Option<Decimal>,
    retail_price: Decimal,
    sold_qty: Option<i64>,
    sold_revenue: Option<Decimal>,
    write_off_qty: Option<i64>,
    purchase_qty: Option<i64>,
    purchase_cost: Option<Decimal>,
}

pub async fn category_inflow(State(state): State<SharedState>) -> impl IntoResponse {
    use std::collections::HashMap;

    let rows = sqlx::query_as::<_, CategoryInflowProductRow>(
        r#"
        SELECT
            p.id,
            COALESCE(NULLIF(TRIM(p.type), ''), 'Без типа') as type_name,
            COALESCE(NULLIF(TRIM(p.brand), ''), 'other') as brand,
            COALESCE(NULLIF(TRIM(p.model), ''), '') as model,
            p.name,
            p.stock as current_stock,
            p.cost_price,
            p.price as retail_price,
            COALESCE(s_agg.sold_qty, 0) as sold_qty,
            COALESCE(s_agg.sold_revenue, 0) as sold_revenue,
            COALESCE(w_agg.write_off_qty, 0) as write_off_qty,
            COALESCE(pu_agg.purchase_qty, 0) as purchase_qty,
            COALESCE(pu_agg.purchase_cost, 0) as purchase_cost
        FROM products p
        LEFT JOIN (
            SELECT product_id, SUM(quantity) as sold_qty, SUM(price_final * quantity) as sold_revenue
            FROM sales GROUP BY product_id
        ) s_agg ON p.id = s_agg.product_id
        LEFT JOIN (
            SELECT product_id, SUM(quantity) as write_off_qty
            FROM write_offs GROUP BY product_id
        ) w_agg ON p.id = w_agg.product_id
        LEFT JOIN (
            SELECT product_id, SUM(quantity) as purchase_qty, SUM(quantity * purchase_price) as purchase_cost
            FROM purchases GROUP BY product_id
        ) pu_agg ON p.id = pu_agg.product_id
        WHERE (p.is_deleted = 0 OR p.is_deleted IS NULL)
        "#,
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    struct CatAgg {
        type_name: String,
        unique_skus: i64,
        total_initial_qty: i64,
        total_initial_cost: f64,
        total_sold_qty: i64,
        total_sold_revenue: f64,
        total_write_off_qty: i64,
        current_stock_qty: i64,
        current_stock_cost: f64,
        current_stock_retail: f64,
        items: Vec<serde_json::Value>,
    }

    let mut cats: HashMap<String, CatAgg> = HashMap::new();
    let mut total_store_initial = 0i64;
    let mut total_store_current = 0i64;
    let mut total_store_sold = 0i64;
    let mut total_store_initial_cost = 0.0f64;

    for p in rows {
        let cur_stock = p.current_stock as i64;
        let sold_qty = p.sold_qty.unwrap_or(0);
        let wo_qty = p.write_off_qty.unwrap_or(0);
        let purch_qty = p.purchase_qty.unwrap_or(0);
        let initial_qty = purch_qty.max(cur_stock + sold_qty + wo_qty);

        let cost = p
            .cost_price
            .and_then(|d| d.to_string().parse::<f64>().ok())
            .unwrap_or(0.0);
        let retail = p.retail_price.to_string().parse::<f64>().unwrap_or(0.0);
        let purch_cost = p
            .purchase_cost
            .and_then(|d| d.to_string().parse::<f64>().ok())
            .unwrap_or(0.0);
        let initial_cost = if purch_cost > 0.0 {
            purch_cost
        } else {
            (initial_qty as f64) * cost
        };
        let sold_rev = p
            .sold_revenue
            .and_then(|d| d.to_string().parse::<f64>().ok())
            .unwrap_or(0.0);

        total_store_initial += initial_qty;
        total_store_current += cur_stock;
        total_store_sold += sold_qty;
        total_store_initial_cost += initial_cost;

        let agg = cats.entry(p.type_name.clone()).or_insert_with(|| CatAgg {
            type_name: p.type_name.clone(),
            unique_skus: 0,
            total_initial_qty: 0,
            total_initial_cost: 0.0,
            total_sold_qty: 0,
            total_sold_revenue: 0.0,
            total_write_off_qty: 0,
            current_stock_qty: 0,
            current_stock_cost: 0.0,
            current_stock_retail: 0.0,
            items: Vec::new(),
        });
        agg.unique_skus += 1;
        agg.total_initial_qty += initial_qty;
        agg.total_initial_cost += initial_cost;
        agg.total_sold_qty += sold_qty;
        agg.total_sold_revenue += sold_rev;
        agg.total_write_off_qty += wo_qty;
        agg.current_stock_qty += cur_stock;
        agg.current_stock_cost += (cur_stock as f64) * cost;
        agg.current_stock_retail += (cur_stock as f64) * retail;
        agg.items.push(json!({
            "id": p.id,
            "name": p.name,
            "brand": p.brand,
            "model": p.model,
            "initial_qty": initial_qty,
            "sold_qty": sold_qty,
            "current_stock": cur_stock,
            "cost_price": cost,
            "retail_price": retail
        }));
    }

    let mut cat_vec: Vec<CatAgg> = cats.into_values().collect();
    cat_vec.sort_by(|a, b| b.total_initial_qty.cmp(&a.total_initial_qty));

    let categories_json: Vec<serde_json::Value> = cat_vec
        .into_iter()
        .map(|mut c| {
            c.items.sort_by(|a, b| {
                b["initial_qty"]
                    .as_i64()
                    .unwrap_or(0)
                    .cmp(&a["initial_qty"].as_i64().unwrap_or(0))
            });
            let pct = if c.total_initial_qty > 0 {
                ((c.total_sold_qty as f64 / c.total_initial_qty as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            json!({
                "type_name": c.type_name,
                "unique_skus": c.unique_skus,
                "total_initial_qty": c.total_initial_qty,
                "total_initial_cost": c.total_initial_cost,
                "total_sold_qty": c.total_sold_qty,
                "total_sold_revenue": c.total_sold_revenue,
                "total_write_off_qty": c.total_write_off_qty,
                "current_stock_qty": c.current_stock_qty,
                "current_stock_cost": c.current_stock_cost,
                "current_stock_retail": c.current_stock_retail,
                "sell_through_percent": pct,
                "items": c.items
            })
        })
        .collect();

    let overall_pct = if total_store_initial > 0 {
        ((total_store_sold as f64 / total_store_initial as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    Json(json!({
        "success": true,
        "summary": {
            "total_categories": categories_json.len(),
            "total_initial_qty": total_store_initial,
            "total_current_stock": total_store_current,
            "total_sold_qty": total_store_sold,
            "total_initial_cost": total_store_initial_cost,
            "overall_sell_through": overall_pct
        },
        "categories": categories_json
    }))
}

#[derive(Debug, Deserialize)]
pub struct ExportProcurementPdfRequest {
    #[serde(default)]
    pub items: Vec<serde_json::Value>,
    pub supplier: Option<String>,
    pub page_number: Option<i64>,
    pub start_index: Option<i64>,
}

fn fmt_num_space(val: f64) -> String {
    let r = val.round() as i64;
    let sign = if r < 0 { "-" } else { "" };
    let d = r.abs().to_string();
    let mut s = String::new();
    for (i, ch) in d.chars().rev().enumerate() {
        if i > 0 && i % 3 == 0 {
            s.push(' ');
        }
        s.push(ch);
    }
    let rev: String = s.chars().rev().collect();
    format!("{}{}", sign, rev)
}

#[cfg(target_os = "windows")]
fn get_windows_desktop_dir() -> std::path::PathBuf {
    if let Ok(up) = std::env::var("USERPROFILE") {
        let desktop = std::path::PathBuf::from(&up).join("Desktop");
        if desktop.exists() {
            return desktop;
        }
        let od = std::path::PathBuf::from(&up).join("OneDrive").join("Desktop");
        if od.exists() {
            return od;
        }
    }
    std::env::temp_dir()
}

pub async fn export_procurement_pdf(
    Json(payload): Json<ExportProcurementPdfRequest>,
) -> impl IntoResponse {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    use crate::pdf::{Align, PdfBuilder, PdfCell};

    if payload.items.is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Нет позиций для экспорта в PDF" })),
        );
    }

    let supplier_raw = payload.supplier.as_deref().unwrap_or("all").trim();
    let page_number = payload.page_number.unwrap_or(1).max(1);
    let start_index = payload.start_index.unwrap_or(0).max(0);
    let raw_supp_name = if !supplier_raw.is_empty() && supplier_raw != "all" {
        supplier_raw.to_uppercase()
    } else {
        "СВОДНЫЙ ЗАКАЗ".to_string()
    };
    let supp_clean: String = if !supplier_raw.is_empty() && supplier_raw != "all" {
        supplier_raw
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == ' ' || *c == '_' || *c == '-')
            .collect::<String>()
            .trim()
            .replace(' ', "_")
    } else {
        "all".to_string()
    };

    let now_local = chrono::Utc::now() + chrono::Duration::hours(5);
    let filename = format!(
        "Zakaz_Zakupka_{}_str_{}_{}.pdf",
        if supp_clean.is_empty() { "all" } else { &supp_clean },
        page_number,
        now_local.format("%Y-%m-%d_%H-%M-%S")
    );

    let mut pdf = match PdfBuilder::new(true, 16.0) {
        Ok(p) => p,
        Err(e) => {
            return (
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "message": format!("Ошибка инициализации PDF: {}", e) })),
            )
        }
    };

    pdf.add_paragraph(
        &format!("ВЕДОМОСТЬ ЗАКУПКИ И ДЕФИЦИТА ТОВАРОВ — {} • Страница {}", raw_supp_name, page_number),
        12.5,
        true,
        (0.06, 0.09, 0.16),
        Align::Left,
    );
    pdf.add_paragraph(
        &format!(
            "Сформировано: {} • Поставщик: {} • Страница: {} • Easy CRM",
            now_local.format("%d.%m.%Y %H:%M"),
            raw_supp_name,
            page_number
        ),
        8.5,
        false,
        (0.28, 0.33, 0.41),
        Align::Left,
    );
    pdf.add_spacer(6.0);

    let headers = vec![
        PdfCell::header("№"),
        PdfCell::header("ABC"),
        PdfCell::header("Товар / Артикул / Вариация"),
        PdfCell::header("Категория"),
        PdfCell::header("Поставщик"),
        PdfCell::header("Остаток"),
        PdfCell::header("Продано"),
        PdfCell::header("Запас"),
        PdfCell::header("Закуп (сум)"),
        PdfCell::header("Заказ"),
        PdfCell::header("Сумма (сум)"),
    ];
    let col_widths = [24.0, 26.0, 270.0, 82.0, 80.0, 48.0, 48.0, 44.0, 62.0, 52.0, 73.89];

    let mut total_units = 0i64;
    let mut total_budget = 0.0f64;
    let mut rows = Vec::with_capacity(payload.items.len());

    for (i, item) in payload.items.iter().enumerate() {
        let display_num = start_index + (i as i64) + 1;
        let stock = item.get("stock").and_then(|v| v.as_i64()).unwrap_or(0);
        let sold = item.get("sold_qty").and_then(|v| v.as_i64()).unwrap_or(0);
        let rec_qty = item.get("recommended_qty").and_then(|v| v.as_i64()).unwrap_or(0);
        let days_left = item
            .get("days_left")
            .and_then(|v| v.as_f64().map(|f| format!("{:.0}", f)).or_else(|| v.as_str().map(|s| s.to_string())))
            .unwrap_or_else(|| "0".to_string());
        let cost = item
            .get("effective_cost")
            .or_else(|| item.get("cost_price"))
            .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .unwrap_or(0.0);
        let est_cost = item
            .get("estimated_cost")
            .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .unwrap_or((rec_qty as f64) * cost);
        let abc = item
            .get("abc_class")
            .and_then(|v| v.as_str())
            .unwrap_or("C");

        total_units += rec_qty;
        total_budget += est_cost;

        let p_name = item.get("name").and_then(|v| v.as_str()).unwrap_or("Без названия");
        let p_bc = item.get("barcode").and_then(|v| v.as_str()).unwrap_or("");
        let p_suf = item.get("unique_suffix").and_then(|v| v.as_str()).unwrap_or("");
        let mut name_parts = vec![p_name.to_string()];
        if !p_bc.is_empty() {
            name_parts.push(format!("Арт:{}", p_bc));
        }
        if !p_suf.is_empty() {
            name_parts.push(p_suf.to_string());
        }
        let name_col = name_parts.join(" • ");

        let brand_cat = format!(
            "{} {}",
            item.get("brand").and_then(|v| v.as_str()).unwrap_or("").to_uppercase(),
            item.get("type").and_then(|v| v.as_str()).unwrap_or("")
        )
        .trim()
        .to_string();
        let p_supp = item.get("supplier").and_then(|v| v.as_str()).unwrap_or("—");

        let mut c_num = PdfCell::plain(format!("{}", display_num));
        c_num.align = Align::Center;

        let mut c_abc = PdfCell::bold(abc);
        c_abc.align = Align::Center;
        c_abc.bg_rgb = Some(match abc {
            "A" => (0.86, 0.99, 0.91),
            "B" => (0.86, 0.92, 1.0),
            _ => (0.95, 0.96, 0.98),
        });

        let mut c_cat = PdfCell::plain(if brand_cat.is_empty() { "—" } else { &brand_cat });
        c_cat.align = Align::Center;

        let mut c_sup = PdfCell::plain(if p_supp.is_empty() { "—" } else { p_supp });
        c_sup.align = Align::Center;

        let mut c_stk = PdfCell::bold(format!("{} шт", stock));
        c_stk.align = Align::Center;
        c_stk.bg_rgb = Some(if stock == 0 {
            (0.99, 0.89, 0.89)
        } else if stock <= 2 {
            (1.0, 0.95, 0.78)
        } else {
            (0.86, 0.99, 0.91)
        });

        let mut c_sold = PdfCell::plain(format!("{} шт", sold));
        c_sold.align = Align::Center;

        let mut c_days = PdfCell::plain(format!("{} дн.", days_left));
        c_days.align = Align::Center;

        let mut c_cost = PdfCell::plain(fmt_num_space(cost));
        c_cost.align = Align::Right;

        let mut c_ord = PdfCell::bold(if rec_qty > 0 { format!("{} шт", rec_qty) } else { "0".into() });
        c_ord.align = Align::Center;
        c_ord.bg_rgb = Some((0.88, 0.95, 1.0));

        let mut c_sum = PdfCell::bold(fmt_num_space(est_cost));
        c_sum.align = Align::Right;

        rows.push(vec![
            c_num,
            c_abc,
            PdfCell::plain(name_col),
            c_cat,
            c_sup,
            c_stk,
            c_sold,
            c_days,
            c_cost,
            c_ord,
            c_sum,
        ]);
    }

    pdf.add_table(&col_widths, &headers, &rows, 7.2);
    pdf.add_spacer(8.0);
    pdf.add_paragraph(
        &format!(
            "ИТОГО ПО СТРАНИЦЕ {}: {} позиций • {} шт к заказу    |    СУММА К ЗАКУПКЕ: {} сум",
            page_number,
            payload.items.len(),
            fmt_num_space(total_units as f64),
            fmt_num_space(total_budget)
        ),
        8.5,
        true,
        (0.06, 0.09, 0.16),
        Align::Left,
    );

    let pdf_bytes = pdf.finish();
    let mut saved_paths = Vec::new();

    #[cfg(target_os = "windows")]
    {
        let desktop_dir = get_windows_desktop_dir();
        let p1 = desktop_dir.join(&filename);
        if std::fs::write(&p1, &pdf_bytes).is_ok() {
            saved_paths.push(p1.to_string_lossy().to_string());
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            let dl = std::path::PathBuf::from(home).join("Downloads");
            if dl.exists() && dl != desktop_dir {
                let p2 = dl.join(&filename);
                if std::fs::write(&p2, &pdf_bytes).is_ok() {
                    saved_paths.push(p2.to_string_lossy().to_string());
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let reports_dir = std::env::temp_dir().join("easy-crm-reports");
        let _ = std::fs::create_dir_all(&reports_dir);
        let p = reports_dir.join(&filename);
        if std::fs::write(&p, &pdf_bytes).is_ok() {
            saved_paths.push(p.to_string_lossy().to_string());
        }
    }

    let active_filepath = saved_paths
        .first()
        .cloned()
        .unwrap_or_else(|| filename.clone());
    let pdf_b64 = B64.encode(&pdf_bytes);

    (
        axum::http::StatusCode::OK,
        Json(json!({
            "success": true,
            "filename": filename,
            "filepath": active_filepath,
            "saved_paths": saved_paths,
            "pdf_base64": pdf_b64,
            "page_number": page_number,
            "total_items": payload.items.len(),
            "total_units": total_units,
            "total_budget": total_budget
        })),
    )
}
