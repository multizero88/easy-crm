use chrono::NaiveDateTime;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Product {
    pub id: i32,
    pub barcode: Option<String>,
    pub name: String,
    pub price: Decimal,
    pub stock: i32,
    pub cost_price: Option<Decimal>,
    pub supplier: Option<String>,
    pub r#type: Option<String>,
    pub brand: Option<String>,
    pub model: Option<String>,
    pub unique_suffix: Option<String>,
    pub further_spec: Option<String>,
    pub note: Option<String>,
    pub is_deleted: Option<i32>,
    pub created_at: Option<NaiveDateTime>,
    pub image: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Shift {
    pub id: i32,
    pub opened_at: Option<NaiveDateTime>,
    pub closed_at: Option<NaiveDateTime>,
    pub opened_by: Option<String>,
    pub closed_by: Option<String>,
    pub cash_start: Option<Decimal>,
    pub cash_end: Option<Decimal>,
    pub cash_actual: Option<Decimal>,
    pub card_actual: Option<Decimal>,
    pub transfer_actual: Option<Decimal>,
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Sale {
    pub id: i32,
    pub product_id: Option<i32>,
    pub quantity: i32,
    pub price_original: Decimal,
    pub discount_percent: Decimal,
    pub price_final: Decimal,
    pub cost_price: Option<Decimal>,
    pub shift_id: Option<i32>,
    pub payment_method: Option<String>,
    pub sold_at: Option<NaiveDateTime>,
    pub mix_cash: Option<Decimal>,
    pub mix_card: Option<Decimal>,
    pub receipt_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct SaleWithProduct {
    pub id: i32,
    pub product_id: Option<i32>,
    pub product_name: Option<String>,
    pub barcode: Option<String>,
    pub quantity: i32,
    pub price_original: Decimal,
    pub discount_percent: Decimal,
    pub price_final: Decimal,
    pub cost_price: Option<Decimal>,
    pub shift_id: Option<i32>,
    pub payment_method: Option<String>,
    pub sold_at: Option<NaiveDateTime>,
    pub mix_cash: Option<Decimal>,
    pub mix_card: Option<Decimal>,
    pub receipt_id: Option<String>,
    pub stock_remaining: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Service {
    pub id: i32,
    pub shift_id: Option<i32>,
    pub name: String,
    pub amount: Decimal,
    pub payment_method: Option<String>,
    pub cashier_name: Option<String>,
    pub created_at: Option<NaiveDateTime>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Expense {
    pub id: i32,
    pub amount: Decimal,
    pub category: String,
    pub description: Option<String>,
    pub shift_id: Option<i32>,
    pub cashier_name: Option<String>,
    pub expense_date: Option<NaiveDateTime>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Cashier {
    pub id: i32,
    pub name: String,
    pub email: String,
    #[serde(skip_serializing)]
    pub password: Option<String>,
    pub created_at: Option<NaiveDateTime>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Wish {
    pub id: i32,
    pub item_name: String,
    pub cashier_name: Option<String>,
    pub requested_at: Option<NaiveDateTime>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct AuditLog {
    pub id: i32,
    pub event_type: String,
    pub action_title: String,
    pub details: Option<String>,
    pub user_name: Option<String>,
    pub device_fingerprint: Option<String>,
    pub ip_address: Option<String>,
    pub created_at: Option<NaiveDateTime>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Setting {
    pub key: String,
    pub value: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Purchase {
    pub id: i32,
    pub product_id: Option<i32>,
    pub quantity: i32,
    pub purchase_price: Decimal,
    pub supplier: Option<String>,
    pub status: Option<String>,
    pub purchase_date: Option<NaiveDateTime>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct AuditAct {
    pub id: i32,
    pub act_number: String,
    pub created_at: Option<NaiveDateTime>,
    pub created_by: Option<String>,
    pub shift_id: Option<i32>,
    pub target_group: Option<String>,
    pub total_items_checked: Option<i32>,
    pub mismatches_count: Option<i32>,
    pub shortage_qty: Option<i32>,
    pub surplus_qty: Option<i32>,
    pub shortage_sum: Option<f32>,
    pub surplus_sum: Option<f32>,
    pub status: Option<String>,
    pub applied_at: Option<NaiveDateTime>,
    pub applied_by: Option<String>,
    pub notes: Option<String>,
    pub revision_id: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct AuditActItem {
    pub id: i32,
    pub act_id: Option<i32>,
    pub product_id: Option<i32>,
    pub product_name: Option<String>,
    pub barcode: Option<String>,
    pub cost_price: Option<f32>,
    pub retail_price: Option<f32>,
    pub expected_stock: Option<i32>,
    pub actual_stock: Option<i32>,
    pub difference: Option<i32>,
    pub is_applied: Option<i32>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct WriteOff {
    pub id: i32,
    pub product_id: Option<i32>,
    pub quantity: i32,
    pub reason: Option<String>,
    pub created_at: Option<NaiveDateTime>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct AuditRevision {
    pub id: i32,
    pub revision_number: i32,
    pub title: String,
    pub status: String,
    pub created_at: Option<NaiveDateTime>,
    pub closed_at: Option<NaiveDateTime>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Discrepancy {
    pub id: i32,
    pub product_id: i32,
    pub expected_stock: i32,
    pub actual_stock: i32,
    pub difference: i32,
    pub created_at: Option<NaiveDateTime>,
}
