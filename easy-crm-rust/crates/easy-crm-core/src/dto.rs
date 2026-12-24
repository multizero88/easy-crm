use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
pub struct CreateSaleItemRequest {
    #[serde(default)]
    pub id: Option<i32>,
    #[serde(default)]
    pub product_id: Option<i32>,
    #[serde(default)]
    pub barcode: Option<String>,
    #[serde(default = "default_qty")]
    pub quantity: i32,
    #[serde(default)]
    pub price: Option<Decimal>,
    #[serde(default, alias = "discount_percent", alias = "discount")]
    pub discount: Decimal,
    #[serde(default)]
    pub final_price: Option<Decimal>,
}

fn default_qty() -> i32 {
    1
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateSaleRequest {
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default = "default_payment_method")]
    pub payment_method: String,
    #[serde(default)]
    pub mix_cash: Option<Decimal>,
    #[serde(default)]
    pub mix_card: Option<Decimal>,
    #[serde(default)]
    pub items: Option<Vec<CreateSaleItemRequest>>,

    // Fallback single item
    #[serde(default)]
    pub barcode: Option<String>,
    #[serde(default)]
    pub product_id: Option<i32>,
    #[serde(default)]
    pub quantity: Option<i32>,
    #[serde(default)]
    pub discount_percent: Option<Decimal>,
}

fn default_payment_method() -> String {
    "cash".to_string()
}

#[derive(Debug, Clone, Serialize)]
pub struct CreateSaleResponse {
    pub success: bool,
    pub message: String,
    pub receipt_id: Option<String>,
    pub total: Decimal,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OpenShiftRequest {
    #[serde(default)]
    pub cash_start: Decimal,
    #[serde(default)]
    pub cashier_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CloseShiftRequest {
    #[serde(default)]
    pub cash_end: Option<Decimal>,
    #[serde(default)]
    pub cash_actual: Option<Decimal>,
    #[serde(default)]
    pub card_actual: Option<Decimal>,
    #[serde(default)]
    pub transfer_actual: Option<Decimal>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateServiceRequest {
    pub name: String,
    pub amount: Decimal,
    #[serde(default = "default_cash_payment")]
    pub payment_method: String,
}

fn default_cash_payment() -> String {
    "cash".to_string()
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateExpenseRequest {
    pub category: String,
    pub amount: Decimal,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateWishRequest {
    pub item_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApiResponse<T> {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
}

impl<T> ApiResponse<T> {
    pub fn ok(data: T) -> Self {
        Self {
            success: true,
            message: None,
            data: Some(data),
        }
    }

    pub fn ok_msg(msg: impl Into<String>, data: T) -> Self {
        Self {
            success: true,
            message: Some(msg.into()),
            data: Some(data),
        }
    }

    pub fn error(msg: impl Into<String>) -> ApiResponse<()> {
        ApiResponse {
            success: false,
            message: Some(msg.into()),
            data: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_deserialize_frontend_sale_request() {
        let json_data = r#"{
            "request_id": "req_1731341234_abc123",
            "payment_method": "cash",
            "mix_cash": 0,
            "mix_card": 0,
            "items": [
                {
                    "barcode": "2413",
                    "quantity": 1,
                    "discount_percent": 11
                },
                {
                    "barcode": "1420",
                    "quantity": 1,
                    "discount_percent": 1
                }
            ]
        }"#;

        let req: CreateSaleRequest = serde_json::from_str(json_data).expect("Should deserialize sale request cleanly");
        assert_eq!(req.payment_method, "cash");
        let items = req.items.expect("Items should be present");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].barcode.as_deref(), Some("2413"));
        assert_eq!(items[0].quantity, 1);
        assert_eq!(items[0].discount, Decimal::from(11));
        assert_eq!(items[1].barcode.as_deref(), Some("1420"));
        assert_eq!(items[1].discount, Decimal::from(1));
    }

    #[test]
    fn test_deserialize_single_item_fallback() {
        let json_data = r#"{
            "payment_method": "card",
            "barcode": "5555",
            "quantity": 2,
            "discount_percent": 5
        }"#;

        let req: CreateSaleRequest = serde_json::from_str(json_data).expect("Should deserialize single sale request cleanly");
        assert_eq!(req.payment_method, "card");
        assert_eq!(req.barcode.as_deref(), Some("5555"));
        assert_eq!(req.quantity, Some(2));
        assert_eq!(req.discount_percent, Some(Decimal::from(5)));
    }
}
