use axum::{
    extract::State,
    response::IntoResponse,
    Json,
};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::RwLock;
use crate::state::SharedState;

#[derive(Debug, Deserialize)]
pub struct AiQueryRequest {
    #[serde(default)]
    pub text: String,
}

const SYSTEM_PROMPT: &str = r#"Ты — персональный AI-бизнес-ассистент и главный финансовый аналитик владельца магазина Easy CRM.
У тебя есть доступ к базе данных магазина через инструменты (функции).

Правила ответов:
1. Отвечай вежливо, четко, по делу и профессионально на чистом русском языке.
2. Всегда форматируй денежные суммы красиво с пробелами между тысячами и словом сум (например: 1 250 000 сум).
3. Используй эмодзи для наглядности (📊, 💰, 🛒, ⚠️, 👤, 📈).
4. Если пользователь спрашивает про кассу, продажи, остатки, прибыль или безопасность — ВСЕГДА вызывай подходящий инструмент, чтобы получить точные реальные цифры из базы данных. Никогда не выдумывай цифры!
5. Если владелец просит бизнес-совет (что закупить, как поднять продажи, где риски), опирайся на реальные показатели магазина и давай конкретные практические рекомендации.
6. Ответ оформляй так, чтобы его было удобно читать с экрана телефона или компьютера."#;

fn gemini_tools_schema() -> Value {
    json!([{
        "functionDeclarations": [
            {
                "name": "get_current_shift",
                "description": "Получить статус текущей смены (открыта/закрыта), имя работающего кассира, точную сумму наличных в ящике кассы, сумму по терминалу, выручку и последние операции.",
                "parameters": { "type": "OBJECT", "properties": {} }
            },
            {
                "name": "get_store_overview",
                "description": "Получить глобальный обзор магазина: общее количество позиций и штук на складе, суммарную оценку в себестоимости и рознице, потенциальную прибыль, товары с нулевым остатком.",
                "parameters": { "type": "OBJECT", "properties": {} }
            },
            {
                "name": "get_sales_analytics",
                "description": "Получить финансовую аналитику продаж за период в днях: выручка, валовая прибыль, услуги, расходы, чистая прибыль магазина, топ-10 товаров.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "days": { "type": "INTEGER", "description": "Период в днях (1 - сегодня, 7 - неделя, 30 - месяц)" }
                    }
                }
            },
            {
                "name": "search_products",
                "description": "Поиск конкретных товаров на складе по названию, категории, бренду, модели или штрихкоду.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "query": { "type": "STRING" },
                        "limit": { "type": "INTEGER" }
                    },
                    "required": ["query"]
                }
            },
            {
                "name": "get_low_stock_products",
                "description": "Список товаров с низким или нулевым остатком для планирования закупки.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "threshold": { "type": "INTEGER" },
                        "limit": { "type": "INTEGER" }
                    }
                }
            },
            {
                "name": "get_audit_journal",
                "description": "Журнал безопасности и действий сотрудников: скидки, возвраты, списания, смены, входы.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "limit": { "type": "INTEGER" }
                    }
                }
            },
            {
                "name": "get_suppliers_summary",
                "description": "Список поставщиков и стоимость остатков от каждого поставщика.",
                "parameters": { "type": "OBJECT", "properties": {} }
            },
            {
                "name": "get_customer_wishes",
                "description": "Список товаров под заказ (заявки покупателей).",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "limit": { "type": "INTEGER" }
                    }
                }
            },
            {
                "name": "add_customer_wish",
                "description": "Добавить новую заявку покупателя на товар под заказ.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "item_name": { "type": "STRING" },
                        "phone": { "type": "STRING" }
                    },
                    "required": ["item_name"]
                }
            }
        ]
    }])
}

pub async fn get_gemini_api_key(db: &PgPool) -> String {
    if let Ok(Some(val)) = sqlx::query_scalar::<_, Option<String>>(
        "SELECT value FROM settings WHERE key = 'gemini_api_key' LIMIT 1",
    )
    .fetch_optional(db)
    .await
    {
        if let Some(k) = val {
            if !k.trim().is_empty() {
                return k.trim().to_string();
            }
        }
    }

    for path in ["telegram_config.json", "../telegram_config.json"] {
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(k) = v.get("gemini_api_key").and_then(|x| x.as_str()) {
                    if !k.trim().is_empty() {
                        return k.trim().to_string();
                    }
                }
            }
        }
    }

    std::env::var("GEMINI_API_KEY").unwrap_or_default().trim().to_string()
}

pub async fn ask_gemini(
    db: &PgPool,
    histories: &Arc<RwLock<HashMap<i64, Vec<Value>>>>,
    chat_id: i64,
    user_message: &str,
) -> Option<String> {
    let api_key = get_gemini_api_key(db).await;
    if api_key.is_empty() {
        return None;
    }

    let mut history_snapshot = {
        let mut guard = histories.write().await;
        let entry = guard.entry(chat_id).or_default();
        entry.push(json!({
            "role": "user",
            "parts": [{ "text": user_message }]
        }));
        if entry.len() > 14 {
            let drain_n = entry.len() - 14;
            entry.drain(0..drain_n);
        }
        entry.clone()
    };

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .ok()?;

    let models = [
        "gemini-2.5-flash",
        "gemini-3.5-flash",
        "gemini-3.1-flash-lite",
        "gemini-2.0-flash",
    ];
    let tools = gemini_tools_schema();

    for model in models {
        let mut local_hist = history_snapshot.clone();
        let mut model_failed = false;

        for _turn in 0..4 {
            let url = format!(
                "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent?key={}",
                model, api_key
            );
            let payload = json!({
                "contents": local_hist,
                "tools": tools,
                "systemInstruction": {
                    "parts": [{ "text": SYSTEM_PROMPT }]
                }
            });

            let resp = match client.post(&url).json(&payload).send().await {
                Ok(r) => r,
                Err(e) => {
                    tracing::warn!("Gemini request error ({}): {}", model, e);
                    model_failed = true;
                    break;
                }
            };

            if !resp.status().is_success() {
                let code = resp.status();
                let txt = resp.text().await.unwrap_or_default();
                tracing::warn!("Gemini HTTP {} ({}): {}", code, model, txt);
                model_failed = true;
                break;
            }

            let data: Value = match resp.json().await {
                Ok(v) => v,
                Err(_) => {
                    model_failed = true;
                    break;
                }
            };

            let content = data["candidates"]
                .get(0)
                .and_then(|c| c.get("content"))
                .cloned()
                .unwrap_or(Value::Null);
            let parts = content["parts"].as_array().cloned().unwrap_or_default();
            if parts.is_empty() {
                break;
            }

            local_hist.push(content.clone());

            let fn_calls: Vec<Value> = parts
                .iter()
                .filter_map(|p| p.get("functionCall").cloned())
                .collect();

            if fn_calls.is_empty() {
                let text_reply = parts
                    .iter()
                    .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n")
                    .trim()
                    .to_string();
                if !text_reply.is_empty() {
                    let mut guard = histories.write().await;
                    guard.insert(chat_id, local_hist);
                    return Some(text_reply);
                }
                break;
            }

            let mut response_parts = Vec::with_capacity(fn_calls.len());
            for fc in fn_calls {
                let fn_name = fc.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let fn_args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                let fn_id = fc.get("id").and_then(|v| v.as_str()).map(|s| s.to_string());

                let res_data = crate::mcp::execute_tool(db, fn_name, &fn_args).await;
                let mut part_obj = json!({
                    "functionResponse": {
                        "name": fn_name,
                        "response": { "result": res_data }
                    }
                });
                if let Some(id_val) = fn_id {
                    part_obj["functionResponse"]["id"] = Value::String(id_val);
                }
                response_parts.push(part_obj);
            }

            local_hist.push(json!({
                "role": "user",
                "parts": response_parts
            }));
        }

        if !model_failed {
            history_snapshot = local_hist;
        }
    }

    None
}

async fn keyword_fallback_reply(db: &PgPool, text_raw: &str) -> String {
    let text = text_raw.to_lowercase().trim().to_string();

    let counts = sqlx::query_as::<_, (i64, Option<i64>)>(
        "SELECT COUNT(*), SUM(stock) FROM products WHERE is_deleted = 0 OR is_deleted IS NULL",
    )
    .fetch_one(db)
    .await
    .unwrap_or((0, Some(0)));

    let total_sku = counts.0;
    let total_stock = counts.1.unwrap_or(0);

    let vals = sqlx::query_as::<_, (Option<Decimal>, Option<Decimal>)>(
        "SELECT SUM(COALESCE(cost_price, 0) * stock), SUM(COALESCE(price, 0) * stock) FROM products WHERE is_deleted = 0 OR is_deleted IS NULL",
    )
    .fetch_one(db)
    .await
    .unwrap_or((Some(Decimal::ZERO), Some(Decimal::ZERO)));

    let cost_val = vals.0.unwrap_or(Decimal::ZERO);
    let sell_val = vals.1.unwrap_or(Decimal::ZERO);

    if text.contains("закуп") || text.contains("докупить") || text.contains("дефицит") || text.contains("мало") {
        let low_stock = sqlx::query_as::<_, (String, i32)>(
            "SELECT name, stock FROM products WHERE stock <= 2 AND stock > 0 AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY stock ASC LIMIT 10",
        )
        .fetch_all(db)
        .await
        .unwrap_or_default();

        if low_stock.is_empty() {
            "ИИ-Анализ: На складе нет товаров с критическим остатком (<= 2 шт.). Склад укомплектован!".to_string()
        } else {
            let list = low_stock
                .into_iter()
                .map(|(n, s)| format!("«{}» ({} шт.)", n, s))
                .collect::<Vec<_>>()
                .join(", ");
            format!("ИИ-Анализ: Рекомендую срочно докупить товары с низким остатком: {}.", list)
        }
    } else if text.contains("деньг") || text.contains("денег") || text.contains("стоимость") || text.contains("оценка") || text.contains("капитал") {
        format!(
            "ИИ-Анализ: На складе сейчас {} позиций (всего {} единиц). Себестоимость склада: {} сум. Оценка в рознице: {} сум. Ожидаемая прибыль при продаже: {} сум.",
            total_sku, total_stock, cost_val, sell_val, sell_val - cost_val
        )
    } else if text.contains("неликвид") || text.contains("стагн") || text.contains("не продает") || text.contains("леж") {
        let stagnant = sqlx::query_as::<_, (String, i32)>(
            r#"
            SELECT p.name, p.stock
            FROM products p
            LEFT JOIN sales s ON p.id = s.product_id
            WHERE (p.is_deleted = 0 OR p.is_deleted IS NULL) AND p.stock > 0 AND s.id IS NULL
            LIMIT 5
            "#,
        )
        .fetch_all(db)
        .await
        .unwrap_or_default();

        if stagnant.is_empty() {
            "ИИ-Анализ: У вас отличная оборачиваемость! Нет замороженных товаров без продаж.".to_string()
        } else {
            let list = stagnant
                .into_iter()
                .map(|(n, s)| format!("«{}» ({} шт.)", n, s))
                .collect::<Vec<_>>()
                .join(", ");
            format!("ИИ-Анализ: Товары без движения на складе: {}. Рекомендуется запустить акцию или снизить цену.", list)
        }
    } else {
        format!(
            "ИИ-Ассистент: На складе {} SKU ({} шт.). Оценка товара: {} сум. Задайте вопрос, например: «Что докупить?» или «Какая прибыль за неделю?».",
            total_sku, total_stock, sell_val
        )
    }
}

pub async fn query(
    State(state): State<SharedState>,
    Json(payload): Json<AiQueryRequest>,
) -> impl IntoResponse {
    let text = payload.text.trim();
    if text.is_empty() {
        return Json(json!({ "success": false, "message": "Пустой запрос" }));
    }

    let reply = match ask_gemini(&state.db, &state.gemini_histories, 0, text).await {
        Some(gemini_text) => gemini_text,
        None => keyword_fallback_reply(&state.db, text).await,
    };

    Json(json!({
        "success": true,
        "speech": reply,
        "reply": reply
    }))
}

pub async fn analyze(State(state): State<SharedState>) -> impl IntoResponse {
    let vals = sqlx::query_as::<_, (Option<Decimal>, Option<Decimal>)>(
        "SELECT COALESCE(SUM(COALESCE(cost_price, 0) * stock), 0), COALESCE(SUM(COALESCE(price, 0) * stock), 0) FROM products WHERE is_deleted = 0 OR is_deleted IS NULL",
    )
    .fetch_one(&state.db)
    .await
    .unwrap_or((Some(Decimal::ZERO), Some(Decimal::ZERO)));

    let val_cost = vals
        .0
        .and_then(|d| d.to_string().parse::<f64>().ok())
        .unwrap_or(0.0);
    let val_retail = vals
        .1
        .and_then(|d| d.to_string().parse::<f64>().ok())
        .unwrap_or(0.0);
    let expected_profit = val_retail - val_cost;
    let avg_markup = if val_cost > 0.0 {
        (expected_profit / val_cost) * 100.0
    } else {
        0.0
    };

    let shortage_rows = sqlx::query_as::<_, (String, i32, Option<i64>)>(
        r#"
        SELECT p.name, p.stock, COALESCE(SUM(s.quantity), 0)::bigint as sold_count
        FROM products p
        JOIN sales s ON s.product_id = p.id
        WHERE (p.is_deleted = 0 OR p.is_deleted IS NULL) AND p.stock > 0 AND p.stock <= 2
        GROUP BY p.id, p.name, p.stock
        ORDER BY sold_count DESC
        LIMIT 10
        "#,
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let procurement: Vec<Value> = shortage_rows
        .into_iter()
        .map(|(name, stock, _)| {
            json!({
                "name": name,
                "stock": stock,
                "recommend": (5 - stock).max(1)
            })
        })
        .collect();

    let dead_rows = sqlx::query_as::<_, (String, i32, Option<Decimal>)>(
        r#"
        SELECT p.name, p.stock, p.cost_price
        FROM products p
        WHERE (p.is_deleted = 0 OR p.is_deleted IS NULL)
          AND p.stock > 0
          AND p.id NOT IN (SELECT DISTINCT product_id FROM sales WHERE product_id IS NOT NULL)
        ORDER BY p.stock DESC
        LIMIT 10
        "#,
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut dead_valuation = 0.0f64;
    let mut dead_stock = Vec::new();
    for (name, stock, cost_dec) in dead_rows {
        let c = cost_dec
            .and_then(|d| d.to_string().parse::<f64>().ok())
            .unwrap_or(0.0);
        dead_valuation += c * (stock as f64);
        dead_stock.push(json!({ "name": name, "stock": stock, "cost_price": c }));
    }

    let best_row: Option<(Option<String>, Option<i64>, Option<Decimal>)> = sqlx::query_as(
        r#"
        SELECT p.type, SUM(s.quantity)::bigint, SUM(s.price_final * s.quantity)
        FROM sales s
        JOIN products p ON s.product_id = p.id
        GROUP BY p.type
        ORDER BY 3 DESC NULLS LAST
        LIMIT 1
        "#,
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    let (best_type, best_rev) = match best_row {
        Some((t, _, r)) => (
            t.filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Не определено".into()),
            r.and_then(|d| d.to_string().parse::<f64>().ok())
                .unwrap_or(0.0),
        ),
        None => ("Не определено".into(), 0.0),
    };

    let insights = format!(
        "🧠 **ИИ-Консультант приветствует вас!** Представляю вам экспресс-аудит состояния склада:\n\n\
        1. 📊 **Финансовая эффективность**: Общий объем капитала на складе составляет **{:.0} сум** по себестоимости. При розничной реализации выручка составит **{:.0} сум**, чистая потенциальная прибыль — **{:.0} сум** (средняя наценка **{:.1}%**).\n\n\
        2. ⚠️ **Критические риски (Дефицит)**: Найдено **{} ходовых товаров**, запас которых упал до 2 шт. или ниже.\n\n\
        3. 📉 **Скрытые потери (Неликвид)**: Выявлено товаров без продаж на сумму **{:.0} сум** по себестоимости.\n\n\
        4. 💡 **Стратегическая рекомендация**: Локомотивом продаж является категория **\"{}\"** с выручкой **{:.0} сум**.",
        val_cost, val_retail, expected_profit, avg_markup, procurement.len(), dead_valuation, best_type, best_rev
    );

    Json(json!({
        "success": true,
        "val_cost": val_cost,
        "val_retail": val_retail,
        "shortage_count": procurement.len(),
        "dead_valuation": dead_valuation,
        "procurement": procurement,
        "dead_stock": dead_stock,
        "insights": insights
    }))
}
