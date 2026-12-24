use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::PgPool;
use std::sync::atomic::Ordering;
use std::time::Duration;
use crate::state::SharedState;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TelegramConfig {
    pub bot_token: String,
    pub owner_password: String,
    pub allowed_chat_ids: Vec<i64>,
    pub auto_report_time: String,
    pub auto_report_enabled: bool,
    pub gemini_api_key: String,
}

impl Default for TelegramConfig {
    fn default() -> Self {
        Self {
            bot_token: String::new(),
            owner_password: "1234".into(),
            allowed_chat_ids: Vec::new(),
            auto_report_time: "22:00".into(),
            auto_report_enabled: true,
            gemini_api_key: String::new(),
        }
    }
}

async fn db_get(db: &PgPool, key: &str) -> Option<String> {
    sqlx::query_scalar::<_, Option<String>>("SELECT value FROM settings WHERE key = $1 LIMIT 1")
        .bind(key)
        .fetch_optional(db)
        .await
        .unwrap_or(None)
        .flatten()
}

async fn db_set(db: &PgPool, key: &str, value: &str) {
    let _ = sqlx::query(
        "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    )
    .bind(key)
    .bind(value)
    .execute(db)
    .await;
}

fn find_json_cfg_path() -> std::path::PathBuf {
    for p in ["telegram_config.json", "../telegram_config.json"] {
        if std::path::Path::new(p).exists() {
            return std::path::PathBuf::from(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join("telegram_config.json");
            if p.exists() {
                return p;
            }
        }
    }
    std::path::PathBuf::from("telegram_config.json")
}

pub async fn seed_from_json_if_missing(db: &PgPool) {
    let p = find_json_cfg_path();
    let Ok(raw) = std::fs::read_to_string(&p) else {
        return;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return;
    };

    if db_get(db, "telegram_bot_token").await.unwrap_or_default().is_empty() {
        if let Some(tok) = val.get("bot_token").and_then(|v| v.as_str()) {
            if !tok.trim().is_empty() {
                db_set(db, "telegram_bot_token", tok.trim()).await;
            }
        }
    }
    if db_get(db, "telegram_owner_password").await.is_none() {
        if let Some(pw) = val.get("owner_password").and_then(|v| v.as_str()) {
            if !pw.trim().is_empty() {
                db_set(db, "telegram_owner_password", pw.trim()).await;
            }
        }
    }
    if db_get(db, "telegram_allowed_chat_ids").await.is_none() {
        if let Some(arr) = val.get("allowed_chat_ids") {
            db_set(db, "telegram_allowed_chat_ids", &arr.to_string()).await;
        }
    }
    if db_get(db, "telegram_auto_report_time").await.is_none() {
        if let Some(t) = val.get("auto_report_time").and_then(|v| v.as_str()) {
            db_set(db, "telegram_auto_report_time", t.trim()).await;
        }
    }
    if db_get(db, "telegram_auto_report_enabled").await.is_none() {
        if let Some(b) = val.get("auto_report_enabled").and_then(|v| v.as_bool()) {
            db_set(db, "telegram_auto_report_enabled", if b { "true" } else { "false" }).await;
        }
    }
    if db_get(db, "gemini_api_key").await.unwrap_or_default().is_empty() {
        if let Some(gk) = val.get("gemini_api_key").and_then(|v| v.as_str()) {
            if !gk.trim().is_empty() {
                db_set(db, "gemini_api_key", gk.trim()).await;
            }
        }
    }
}

pub async fn load_config(db: &PgPool) -> TelegramConfig {
    let mut cfg = TelegramConfig::default();
    if let Some(v) = db_get(db, "telegram_bot_token").await {
        cfg.bot_token = v;
    }
    if let Some(v) = db_get(db, "telegram_owner_password").await {
        if !v.is_empty() {
            cfg.owner_password = v;
        }
    }
    if let Some(v) = db_get(db, "telegram_allowed_chat_ids").await {
        if let Ok(ids) = serde_json::from_str::<Vec<i64>>(&v) {
            cfg.allowed_chat_ids = ids;
        }
    }
    if let Some(v) = db_get(db, "telegram_auto_report_time").await {
        if !v.is_empty() {
            cfg.auto_report_time = v;
        }
    }
    if let Some(v) = db_get(db, "telegram_auto_report_enabled").await {
        cfg.auto_report_enabled = v != "false" && v != "0";
    }
    if let Some(v) = db_get(db, "gemini_api_key").await {
        cfg.gemini_api_key = v;
    }

    // Fallback env vars
    if cfg.bot_token.is_empty() {
        if let Ok(t) = std::env::var("TELEGRAM_BOT_TOKEN") {
            cfg.bot_token = t.trim().to_string();
        }
    }
    if cfg.gemini_api_key.is_empty() {
        if let Ok(g) = std::env::var("GEMINI_API_KEY") {
            cfg.gemini_api_key = g.trim().to_string();
        }
    }
    cfg
}

pub async fn save_config(db: &PgPool, cfg: &TelegramConfig) {
    db_set(db, "telegram_bot_token", &cfg.bot_token).await;
    db_set(db, "telegram_owner_password", &cfg.owner_password).await;
    db_set(
        db,
        "telegram_allowed_chat_ids",
        &serde_json::to_string(&cfg.allowed_chat_ids).unwrap_or_else(|_| "[]".into()),
    )
    .await;
    db_set(db, "telegram_auto_report_time", &cfg.auto_report_time).await;
    db_set(
        db,
        "telegram_auto_report_enabled",
        if cfg.auto_report_enabled { "true" } else { "false" },
    )
    .await;
    db_set(db, "gemini_api_key", &cfg.gemini_api_key).await;

    // Best-effort sync to telegram_config.json if writable
    let p = find_json_cfg_path();
    if let Ok(txt) = serde_json::to_string_pretty(cfg) {
        let _ = std::fs::write(p, txt);
    }
}

fn fmt_money(val: f64) -> String {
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

fn esc_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn main_keyboard() -> Value {
    json!({
        "keyboard": [
            [{"text": "🤖 Спросить AI (Gemini)"}, {"text": "📊 Касса онлайн"}],
            [{"text": "📈 Итоги дня"}, {"text": "📦 Склад и оценка"}],
            [{"text": "⚠️ Дефицит (Заказ)"}, {"text": "🛡️ Журнал аудита"}],
            [{"text": "💡 Заявки клиентов"}, {"text": "🔍 Поиск товара"}],
            [{"text": "⚙️ Статус и помощь"}]
        ],
        "resize_keyboard": true
    })
}

async fn build_shift_message(db: &PgPool) -> String {
    let data = crate::mcp::get_current_shift(db).await;
    if data.get("error").is_some() {
        return "❌ Смены не найдены в базе данных.".into();
    }
    let is_open = data["status"].as_str() == Some("open");
    let icon = if is_open { "🟢" } else { "🔴" };
    let status_txt = if is_open { "ОТКРЫТА" } else { "ЗАКРЫТА" };

    let mut msg = format!(
        "{icon} <b>СМЕНА #{id} ({status_txt})</b>\n\
         👤 Кассир: <b>{cashier}</b>\n\
         ⏱️ Открыта: <b>{opened}</b>\n\
         ────────────────────────\n\
         💵 <b>В кассе (наличные):</b> <code>{exp_cash} сум</code>\n\
         <i>(Утро: {start} + Нал: {sc} + Услуги: {srvc} − Расход: {ex})</i>\n\
         ────────────────────────\n\
         💰 <b>Общая выручка:</b> <code>{tot} сум</code>\n\
         🛒 <b>Продажи товаров:</b> <code>{sal} сум</code> ({cnt} чеков)\n\
         &nbsp;&nbsp;• Наличные: {sc} сум\n\
         &nbsp;&nbsp;• Карта: {sk} сум\n\
         &nbsp;&nbsp;• Перевод: {st} сум\n\
         &nbsp;&nbsp;• Mix: {sm} сум\n\
         🛠️ <b>Услуги кассы:</b> <code>+{srv} сум</code>\n\
         💸 <b>Расходы из кассы:</b> <code>−{ex} сум</code>\n",
        icon = icon,
        id = data["id"].as_i64().unwrap_or(0),
        status_txt = status_txt,
        cashier = esc_html(data["opened_by"].as_str().unwrap_or("—")),
        opened = esc_html(data["opened_at"].as_str().unwrap_or("—")),
        exp_cash = fmt_money(data["expected_cash_drawer"].as_f64().unwrap_or(0.0)),
        start = fmt_money(data["cash_start"].as_f64().unwrap_or(0.0)),
        sc = fmt_money(data["sales_cash"].as_f64().unwrap_or(0.0)),
        srvc = fmt_money(data["srv_cash"].as_f64().unwrap_or(0.0)),
        ex = fmt_money(data["exp_cash"].as_f64().unwrap_or(0.0)),
        tot = fmt_money(data["total_revenue"].as_f64().unwrap_or(0.0)),
        sal = fmt_money(data["sales_total"].as_f64().unwrap_or(0.0)),
        cnt = data["sales_count"].as_i64().unwrap_or(0),
        sk = fmt_money(data["sales_card"].as_f64().unwrap_or(0.0)),
        st = fmt_money(data["sales_transfer"].as_f64().unwrap_or(0.0)),
        sm = fmt_money(data["sales_mix"].as_f64().unwrap_or(0.0)),
        srv = fmt_money(data["srv_total"].as_f64().unwrap_or(0.0)),
    );

    if let Some(ops) = data["recent_operations"].as_array() {
        if !ops.is_empty() {
            msg.push_str("\n<b>📋 Последние операции:</b>\n");
            for op in ops.iter().take(5) {
                let kind = op["kind"].as_str().unwrap_or("sale");
                let badge = match kind {
                    "service" => "🛠️",
                    "expense" => "💸",
                    _ => "🛒",
                };
                let sign = match kind {
                    "service" => "+",
                    "expense" => "−",
                    _ => "",
                };
                msg.push_str(&format!(
                    "{} {} | {} — <b>{}{} сум</b>\n",
                    badge,
                    esc_html(op["time_str"].as_str().unwrap_or("")),
                    esc_html(op["title"].as_str().unwrap_or("")),
                    sign,
                    fmt_money(op["amount"].as_f64().unwrap_or(0.0))
                ));
            }
        }
    }
    msg
}

async fn build_overview_message(db: &PgPool) -> String {
    let data = crate::mcp::get_store_overview(db).await;
    let inv = &data["inventory"];
    let shift = &data["active_shift"];
    let shift_txt = if shift["status"].as_str() == Some("open") {
        "🟢 Открыта"
    } else {
        "🔴 Закрыта"
    };
    let cost_val = inv["total_cost_value"].as_f64().unwrap_or(0.0);
    let ret_val = inv["total_retail_value"].as_f64().unwrap_or(0.0);
    format!(
        "🏬 <b>ОБЗОР СКЛАДА И МАГАЗИНА</b>\n────────────────────────\n\
         📦 Всего наименований: <b>{} шт.</b>\n\
         🔢 Количество на полках: <b>{} шт.</b>\n────────────────────────\n\
         💵 <b>Оценка в себестоимости:</b>\n<code>{} сум</code>\n\
         🏷️ <b>Оценка в розничных ценах:</b>\n<code>{} сум</code>\n\
         📈 <b>Потенциальная маржа:</b>\n<code>+{} сум</code>\n────────────────────────\n\
         ⚠️ Нет в наличии: <b>{} позиций</b>\n\
         ⚡ Заканчивается (1–3 шт): <b>{} позиций</b>\n\
         ⏱️ Текущая смена: <b>{} (#{})</b>\n",
        fmt_money(inv["total_items"].as_f64().unwrap_or(0.0)),
        fmt_money(inv["total_stock_pieces"].as_f64().unwrap_or(0.0)),
        fmt_money(cost_val),
        fmt_money(ret_val),
        fmt_money(ret_val - cost_val),
        inv["out_of_stock_count"].as_i64().unwrap_or(0),
        inv["low_stock_count"].as_i64().unwrap_or(0),
        shift_txt,
        shift["id"].as_i64().unwrap_or(0)
    )
}

async fn build_analytics_message(db: &PgPool, days: i64) -> String {
    let data = crate::mcp::get_sales_analytics(db, days).await;
    let sales = &data["sales"];
    let srv = &data["services"];
    let exp = &data["expenses"];
    let period_title = if days == 1 {
        "СЕГОДНЯ".to_string()
    } else {
        format!("ПОСЛЕДНИЕ {} ДНЕЙ", days)
    };
    let mut msg = format!(
        "📈 <b>ФИНАНСОВЫЙ ОТЧЕТ ({})</b>\n────────────────────────\n\
         💰 <b>Выручка:</b> <code>{} сум</code>\n\
         💵 <b>Валовая прибыль (Маржа):</b> <code>+{} сум</code>\n\
         🛠️ <b>Услуги:</b> <code>+{} сум</code> ({} услуг)\n\
         💸 <b>Расходы:</b> <code>−{} сум</code> ({} записей)\n────────────────────────\n\
         🏆 <b>ЧИСТАЯ ПРИБЫЛЬ МАГАЗИНА:</b>\n<code>+{} сум</code>\n────────────────────────\n\
         📦 Продано единиц товара: <b>{} шт.</b>\n\
         🧾 Количество чеков: <b>{}</b>\n",
        period_title,
        fmt_money(sales["total_revenue"].as_f64().unwrap_or(0.0)),
        fmt_money(sales["gross_profit"].as_f64().unwrap_or(0.0)),
        fmt_money(srv["services_total"].as_f64().unwrap_or(0.0)),
        srv["services_count"].as_i64().unwrap_or(0),
        fmt_money(exp["expenses_total"].as_f64().unwrap_or(0.0)),
        exp["expenses_count"].as_i64().unwrap_or(0),
        fmt_money(data["net_store_profit"].as_f64().unwrap_or(0.0)),
        fmt_money(sales["total_units_sold"].as_f64().unwrap_or(0.0)),
        fmt_money(sales["sales_transactions"].as_f64().unwrap_or(0.0)),
    );
    if let Some(top) = data["top_selling_products"].as_array() {
        if !top.is_empty() {
            msg.push_str("\n🔥 <b>ТОП-5 самых прибыльных товаров:</b>\n");
            for (i, t) in top.iter().take(5).enumerate() {
                msg.push_str(&format!(
                    "{}. <b>{}</b>\n   └ Продано: {} шт. | Выручка: {} сум\n",
                    i + 1,
                    esc_html(t["name"].as_str().unwrap_or("")),
                    t["qty_sold"].as_i64().unwrap_or(0),
                    fmt_money(t["revenue"].as_f64().unwrap_or(0.0))
                ));
            }
        }
    }
    msg
}

async fn build_low_stock_message(db: &PgPool) -> String {
    let val = crate::mcp::get_low_stock_products(db, 2, 20, "").await;
    let arr = val.as_array().cloned().unwrap_or_default();
    if arr.is_empty() {
        return "✅ <b>Отлично!</b> На складе нет товаров с дефицитом (остаток <= 2 шт.).".into();
    }
    let mut msg = format!(
        "⚠️ <b>ДЕФИЦИТ: ТОВАРЫ К ЗАКАЗУ (Остаток ≤ 2 шт.)</b>\nВсего в выборке: {}\n────────────────────────\n",
        arr.len()
    );
    for (i, it) in arr.iter().enumerate() {
        let stk = it["stock"].as_i64().unwrap_or(0);
        let badge = if stk <= 0 {
            "🔴 0 шт.".to_string()
        } else {
            format!("🟡 {} шт.", stk)
        };
        let supp = it["supplier"].as_str().filter(|s| !s.is_empty()).unwrap_or("Без поставщика");
        let cost = fmt_money(it["cost_price"].as_f64().unwrap_or(0.0));
        msg.push_str(&format!(
            "{}. <b>{}</b>\n   └ {} | Закуп: {} сум | Пост: {}\n",
            i + 1,
            esc_html(it["name"].as_str().unwrap_or("")),
            badge,
            cost,
            esc_html(supp)
        ));
    }
    msg.push_str("\n💡 <i>Для поиска конкретного товара просто отправьте его название в чат.</i>");
    msg
}

async fn build_audit_message(db: &PgPool) -> String {
    let val = crate::mcp::get_audit_journal(db, 10, "", "").await;
    let arr = val.as_array().cloned().unwrap_or_default();
    if arr.is_empty() {
        return "📋 Журнал аудита пока пуст.".into();
    }
    let mut msg = String::from("🛡️ <b>ЖУРНАЛ АУДИТА (ПОСЛЕДНИЕ СОБЫТИЯ)</b>\n────────────────────────\n");
    for l in arr.iter().take(10) {
        let ca = l["created_at"].as_str().unwrap_or("");
        let t = ca.get(11..16).unwrap_or("");
        let actor = l["user_name"].as_str().filter(|s| !s.is_empty()).unwrap_or("Владелец");
        let ev = l["event_type"].as_str().unwrap_or("").to_lowercase();
        let badge = if ev.contains("sale") {
            "🛒"
        } else if ev.contains("service") {
            "🛠️"
        } else if ev.contains("expense") {
            "💸"
        } else if ev.contains("login") {
            "🔐"
        } else {
            "📝"
        };
        let det: String = l["details"].as_str().unwrap_or("").chars().take(90).collect();
        msg.push_str(&format!(
            "{} <b>[{}] {}</b>\n   └ 👤 {} | <i>{}</i>\n",
            badge,
            esc_html(t),
            esc_html(l["action_title"].as_str().unwrap_or("")),
            esc_html(actor),
            esc_html(&det)
        ));
    }
    msg
}

async fn build_wishes_message(db: &PgPool) -> String {
    let val = crate::mcp::get_customer_wishes(db, 15).await;
    let arr = val.as_array().cloned().unwrap_or_default();
    if arr.is_empty() {
        return "💡 Заявок покупателей пока нет.\n\nЧтобы добавить новую заявку, отправьте команду:\n<code>/wish Название товара</code>".into();
    }
    let mut msg = String::from("💡 <b>ЗАЯВКИ ПОКУПАТЕЛЕЙ (ТОВАРЫ ПОД ЗАКАЗ)</b>\n────────────────────────\n");
    for (i, w) in arr.iter().enumerate() {
        msg.push_str(&format!(
            "{}. <b>{}</b>\n   └ 📅 {} | Принял: {}\n",
            i + 1,
            esc_html(w["item_name"].as_str().unwrap_or("")),
            esc_html(w["requested_at"].as_str().unwrap_or("")),
            esc_html(w["cashier_name"].as_str().unwrap_or(""))
        ));
    }
    msg.push_str("\n<i>Для добавления заявки отправьте:</i>\n<code>/wish Название товара</code>");
    msg
}

async fn send_tg_message(
    client: &reqwest::Client,
    token: &str,
    chat_id: i64,
    text: &str,
    parse_mode: Option<&str>,
    reply_markup: Option<&Value>,
) {
    let url = format!("https://api.telegram.org/bot{}/sendMessage", token);
    let mut body = json!({
        "chat_id": chat_id,
        "text": text
    });
    if let Some(pm) = parse_mode {
        body["parse_mode"] = Value::String(pm.into());
    }
    if let Some(rm) = reply_markup {
        body["reply_markup"] = rm.clone();
    }
    if let Ok(resp) = client.post(&url).json(&body).send().await {
        if !resp.status().is_success() && parse_mode.is_some() {
            // Retry plain text if HTML/Markdown formatting rejected by Telegram
            let mut plain = json!({ "chat_id": chat_id, "text": text });
            if let Some(rm) = reply_markup {
                plain["reply_markup"] = rm.clone();
            }
            let _ = client.post(&url).json(&plain).send().await;
        }
    }
}

async fn acquire_or_renew_lease(db: &PgPool, state: &SharedState) -> bool {
    let now_epoch = chrono::Utc::now().timestamp();
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "unknown".into());
    let my_tag = if state.is_server_mode {
        format!("server::{}", host)
    } else {
        format!("desktop::{}", host)
    };

    if let Some(cur) = db_get(db, "telegram_poller_lease").await {
        let mut parts = cur.split('|');
        let owner = parts.next().unwrap_or("");
        let ts: i64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        // Server always takes precedence; desktop yields if another active poller seen < 40s ago
        if !state.is_server_mode && owner != my_tag && (now_epoch - ts) < 40 {
            return false;
        }
    }

    db_set(db, "telegram_poller_lease", &format!("{}|{}", my_tag, now_epoch)).await;
    true
}

pub fn spawn_background_worker(state: SharedState) {
    tokio::spawn(async move {
        seed_from_json_if_missing(&state.db).await;
        // Auto-start only if ServerMode (VPS) or if no server poller owns the lease
        let cfg = load_config(&state.db).await;
        if cfg.bot_token.is_empty() {
            return;
        }
        if !state.is_server_mode {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if !acquire_or_renew_lease(&state.db, &state).await {
                tracing::info!("Telegram Bot already hosted by VPS server; skipping local desktop poller.");
                return;
            }
        }
        let _ = ensure_bot_running(state).await;
    });
}

pub async fn ensure_bot_running(state: SharedState) -> (bool, String) {
    if state.tg_running.load(Ordering::Relaxed) {
        return (true, "Telegram бот уже запущен и работает".into());
    }
    let cfg = load_config(&state.db).await;
    if cfg.bot_token.is_empty() {
        return (false, "Токен бота не указан в настройках".into());
    }

    if state
        .tg_running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return (true, "Telegram бот уже запущен и работает".into());
    }

    tokio::spawn(async move {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_default();
        let mut offset: i64 = 0;
        let mut last_report_date = String::new();
        let mut last_lease_ts: i64 = 0;

        tracing::info!("Easy CRM Rust Telegram Bot worker started.");

        loop {
            let cfg = load_config(&state.db).await;
            let token = cfg.bot_token.trim().to_string();
            if token.is_empty() {
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            }

            let now_epoch = chrono::Utc::now().timestamp();
            if now_epoch - last_lease_ts >= 15 {
                if !acquire_or_renew_lease(&state.db, &state).await {
                    tracing::info!("Yielding Telegram polling lease to server instance.");
                    break;
                }
                last_lease_ts = now_epoch;
            }

            // Evening Auto-Report check (Asia/Tashkent UTC+5)
            if cfg.auto_report_enabled && !cfg.allowed_chat_ids.is_empty() {
                let now_t = chrono::Utc::now() + chrono::Duration::hours(5);
                let hhmm = now_t.format("%H:%M").to_string();
                let today_d = now_t.format("%Y-%m-%d").to_string();
                if hhmm == cfg.auto_report_time && last_report_date != today_d {
                    let rep = format!(
                        "🌙 <b>ВЕЧЕРНИЙ АВТО-ОТЧЕТ EASY CRM</b>\n\n{}",
                        build_shift_message(&state.db).await
                    );
                    for &cid in &cfg.allowed_chat_ids {
                        send_tg_message(&client, &token, cid, &rep, Some("HTML"), None).await;
                    }
                    last_report_date = today_d;
                }
            }

            let url = format!(
                "https://api.telegram.org/bot{}/getUpdates?timeout=20&offset={}",
                token, offset
            );
            let resp = match client.get(&url).send().await {
                Ok(r) => r,
                Err(e) => {
                    tracing::warn!("Telegram polling error: {}", e);
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    continue;
                }
            };

            if resp.status().as_u16() == 409 {
                tracing::warn!("Telegram HTTP 409 conflict; backing off 15s.");
                tokio::time::sleep(Duration::from_secs(15)).await;
                continue;
            }
            if !resp.status().is_success() {
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }

            let Ok(val) = resp.json::<Value>().await else {
                tokio::time::sleep(Duration::from_secs(3)).await;
                continue;
            };
            let Some(updates) = val["result"].as_array() else {
                continue;
            };

            for upd in updates {
                if let Some(uid) = upd["update_id"].as_i64() {
                    offset = uid + 1;
                }
                handle_update(&client, &state, &cfg, upd).await;
            }
        }

        state.tg_running.store(false, Ordering::SeqCst);
    });

    (true, "Telegram бот успешно запущен!".into())
}

async fn handle_update(
    client: &reqwest::Client,
    state: &SharedState,
    cfg: &TelegramConfig,
    upd: &Value,
) {
    let token = &cfg.bot_token;

    if let Some(cb) = upd.get("callback_query") {
        let cb_id = cb["id"].as_str().unwrap_or("");
        let data = cb["data"].as_str().unwrap_or("");
        let chat_id = cb["message"]["chat"]["id"].as_i64().unwrap_or(0);
        let msg_id = cb["message"]["message_id"].as_i64().unwrap_or(0);
        if cfg.allowed_chat_ids.contains(&chat_id) && data == "refresh_shift" {
            let txt = build_shift_message(&state.db).await;
            let inline = json!({ "inline_keyboard": [[{"text": "🔄 Обновить кассу", "callback_data": "refresh_shift"}]] });
            let edit_url = format!("https://api.telegram.org/bot{}/editMessageText", token);
            let _ = client
                .post(&edit_url)
                .json(&json!({
                    "chat_id": chat_id,
                    "message_id": msg_id,
                    "text": txt,
                    "parse_mode": "HTML",
                    "reply_markup": inline
                }))
                .send()
                .await;
            let ack_url = format!("https://api.telegram.org/bot{}/answerCallbackQuery", token);
            let _ = client
                .post(&ack_url)
                .json(&json!({ "callback_query_id": cb_id, "text": "Данные кассы обновлены!" }))
                .send()
                .await;
        }
        return;
    }

    let Some(msg) = upd.get("message") else {
        return;
    };
    let chat_id = msg["chat"]["id"].as_i64().unwrap_or(0);
    let text = msg["text"].as_str().unwrap_or("").trim();
    if chat_id == 0 || text.is_empty() {
        return;
    }

    if text.starts_with("/auth") {
        let pwd = text.split_whitespace().nth(1).unwrap_or("");
        if pwd.is_empty() {
            send_tg_message(client, token, chat_id, "Использование: <code>/auth пароль</code>", Some("HTML"), None).await;
            return;
        }
        if pwd == cfg.owner_password {
            let mut next_cfg = cfg.clone();
            if !next_cfg.allowed_chat_ids.contains(&chat_id) {
                next_cfg.allowed_chat_ids.push(chat_id);
                save_config(&state.db, &next_cfg).await;
            }
            let kb = main_keyboard();
            send_tg_message(
                client,
                token,
                chat_id,
                "✅ <b>Авторизация успешна!</b>\nВы подключены как владелец Easy CRM.",
                Some("HTML"),
                Some(&kb),
            )
            .await;
        } else {
            send_tg_message(client, token, chat_id, "❌ Неверный пароль владельца.", Some("HTML"), None).await;
        }
        return;
    }

    if text.starts_with("/start") || text.starts_with("/help") {
        if !cfg.allowed_chat_ids.contains(&chat_id) {
            send_tg_message(
                client,
                token,
                chat_id,
                "🔒 <b>Easy CRM Management Bot</b>\n\nЭтот бот предназначен для владельца магазина.\nДля авторизации отправьте:\n<code>/auth ваш_пароль</code>",
                Some("HTML"),
                None,
            )
            .await;
        } else {
            let kb = main_keyboard();
            send_tg_message(
                client,
                token,
                chat_id,
                "👋 <b>Добро пожаловать в Easy CRM!</b>\n\nВыберите нужный раздел на клавиатуре или просто отправьте название товара / вопрос AI-аналитику.",
                Some("HTML"),
                Some(&kb),
            )
            .await;
        }
        return;
    }

    if !cfg.allowed_chat_ids.contains(&chat_id) {
        send_tg_message(
            client,
            token,
            chat_id,
            "🔒 Доступ закрыт. Авторизуйтесь через <code>/auth пароль</code>",
            Some("HTML"),
            None,
        )
        .await;
        return;
    }

    if text.starts_with("/wish") {
        let item_txt = text.trim_start_matches("/wish").trim();
        if item_txt.is_empty() {
            send_tg_message(client, token, chat_id, "Укажите товар: <code>/wish Чехол iPhone 15 Pro синий</code>", Some("HTML"), None).await;
            return;
        }
        let first_name = msg["from"]["first_name"].as_str().unwrap_or("Владелец");
        let res = crate::mcp::add_customer_wish(
            &state.db,
            item_txt,
            "",
            &format!("Telegram ({})", first_name),
        )
        .await;
        send_tg_message(
            client,
            token,
            chat_id,
            &format!("✅ <b>{}</b>", esc_html(res["message"].as_str().unwrap_or("Заявка принята"))),
            Some("HTML"),
            None,
        )
        .await;
        return;
    }

    let kb = main_keyboard();
    match text {
        "🤖 Спросить AI (Gemini)" => {
            send_tg_message(
                client,
                token,
                chat_id,
                "🤖 <b>AI-Аналитик Google Gemini подключен!</b>\n\nЗадайте любой вопрос о кассе, прибыли, продажах, остатках или закупках прямо в чат:",
                Some("HTML"),
                None,
            )
            .await;
        }
        "/reset" | "/clear" => {
            state.gemini_histories.write().await.remove(&chat_id);
            send_tg_message(client, token, chat_id, "🔄 Контекст диалога с AI очищен.", Some("HTML"), None).await;
        }
        "📊 Касса онлайн" => {
            let msg_txt = build_shift_message(&state.db).await;
            let inline = json!({ "inline_keyboard": [[{"text": "🔄 Обновить кассу", "callback_data": "refresh_shift"}]] });
            send_tg_message(client, token, chat_id, &msg_txt, Some("HTML"), Some(&inline)).await;
        }
        "📈 Итоги дня" => {
            let msg_txt = build_analytics_message(&state.db, 1).await;
            send_tg_message(client, token, chat_id, &msg_txt, Some("HTML"), None).await;
        }
        "📦 Склад и оценка" => {
            let msg_txt = build_overview_message(&state.db).await;
            send_tg_message(client, token, chat_id, &msg_txt, Some("HTML"), None).await;
        }
        "⚠️ Дефицит (Заказ)" => {
            let msg_txt = build_low_stock_message(&state.db).await;
            send_tg_message(client, token, chat_id, &msg_txt, Some("HTML"), None).await;
        }
        "🛡️ Журнал аудита" => {
            let msg_txt = build_audit_message(&state.db).await;
            send_tg_message(client, token, chat_id, &msg_txt, Some("HTML"), None).await;
        }
        "💡 Заявки клиентов" => {
            let msg_txt = build_wishes_message(&state.db).await;
            send_tg_message(client, token, chat_id, &msg_txt, Some("HTML"), None).await;
        }
        "🔍 Поиск товара" => {
            send_tg_message(client, token, chat_id, "🔍 Введите название или штрихкод товара прямо в чат:", Some("HTML"), None).await;
        }
        "⚙️ Статус и помощь" => {
            let ai_st = if !cfg.gemini_api_key.is_empty() {
                "🟢 Подключен (Gemini AI)"
            } else {
                "⚪ Не настроен"
            };
            let msg_txt = format!(
                "⚙️ <b>Информация о системе:</b>\n\
                 • Easy CRM Rust ({})\n\
                 • AI Аналитик: <b>{}</b>\n\
                 • Ваш Chat ID: <code>{}</code>\n\
                 • Авто-отчет: <b>{}</b> ({})",
                esc_html(&state.version),
                ai_st,
                chat_id,
                esc_html(&cfg.auto_report_time),
                if cfg.auto_report_enabled { "Включен" } else { "Выключен" }
            );
            send_tg_message(client, token, chat_id, &msg_txt, Some("HTML"), Some(&kb)).await;
        }
        other => {
            if other.len() >= 8 && other.chars().all(|c| c.is_ascii_digit()) {
                let items = crate::mcp::search_products(&state.db, other, 5, false).await;
                let arr = items.as_array().cloned().unwrap_or_default();
                if arr.is_empty() {
                    send_tg_message(
                        client,
                        token,
                        chat_id,
                        &format!("🔍 По штрихкоду <code>{}</code> товар не найден.", esc_html(other)),
                        Some("HTML"),
                        None,
                    )
                    .await;
                    return;
                }
                let mut msg_txt = String::from("🔍 <b>Найден товар по штрихкоду:</b>\n────────────────────────\n");
                for it in &arr {
                    let stk = it["stock"].as_i64().unwrap_or(0);
                    let badge = if stk <= 0 { "🔴 0 шт.".into() } else { format!("🟢 {} шт.", stk) };
                    msg_txt.push_str(&format!(
                        "📦 <b>{}</b>\n   └ Остаток: <b>{}</b> | Цена: <b>{} сум</b>\n   └ Себест.: {} сум | Код: <code>{}</code>\n\n",
                        esc_html(it["name"].as_str().unwrap_or("")),
                        badge,
                        fmt_money(it["retail_price"].as_f64().unwrap_or(0.0)),
                        fmt_money(it["cost_price"].as_f64().unwrap_or(0.0)),
                        esc_html(it["barcode"].as_str().unwrap_or("—"))
                    ));
                }
                send_tg_message(client, token, chat_id, &msg_txt, Some("HTML"), None).await;
                return;
            }

            if !cfg.gemini_api_key.is_empty() {
                let act_url = format!("https://api.telegram.org/bot{}/sendChatAction", token);
                let _ = client
                    .post(&act_url)
                    .json(&json!({ "chat_id": chat_id, "action": "typing" }))
                    .send()
                    .await;

                if let Some(ai_answer) = crate::routes::ai::ask_gemini(&state.db, &state.gemini_histories, chat_id, other).await {
                    send_tg_message(client, token, chat_id, &ai_answer, Some("Markdown"), None).await;
                    return;
                }
            }

            let items = crate::mcp::search_products(&state.db, other, 8, false).await;
            let arr = items.as_array().cloned().unwrap_or_default();
            if arr.is_empty() {
                send_tg_message(
                    client,
                    token,
                    chat_id,
                    &format!("🔍 По запросу <b>«{}»</b> ничего не найдено.", esc_html(other)),
                    Some("HTML"),
                    None,
                )
                .await;
                return;
            }
            let mut msg_txt = format!("🔍 <b>Найдено товаров ({}):</b>\n────────────────────────\n", arr.len());
            for it in &arr {
                let stk = it["stock"].as_i64().unwrap_or(0);
                let badge = if stk <= 0 { "🔴 0 шт.".into() } else { format!("🟢 {} шт.", stk) };
                msg_txt.push_str(&format!(
                    "📦 <b>{}</b>\n   └ Остаток: <b>{}</b> | Цена: <b>{} сум</b>\n   └ Себест.: {} сум | Код: <code>{}</code>\n\n",
                    esc_html(it["name"].as_str().unwrap_or("")),
                    badge,
                    fmt_money(it["retail_price"].as_f64().unwrap_or(0.0)),
                    fmt_money(it["cost_price"].as_f64().unwrap_or(0.0)),
                    esc_html(it["barcode"].as_str().unwrap_or("—"))
                ));
            }
            send_tg_message(client, token, chat_id, &msg_txt, Some("HTML"), None).await;
        }
    }
}
