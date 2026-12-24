use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::{json, Value};
use sqlx::{Column, PgPool, Row, TypeInfo};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::time::Duration;
use crate::state::SharedState;

pub async fn get_setting(db: &PgPool, key: &str) -> Option<String> {
    sqlx::query_scalar::<_, Option<String>>("SELECT value FROM settings WHERE key = $1 LIMIT 1")
        .bind(key)
        .fetch_optional(db)
        .await
        .unwrap_or(None)
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub async fn set_setting(db: &PgPool, key: &str, value: &str) {
    let _ = sqlx::query(
        "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    )
    .bind(key)
    .bind(value)
    .execute(db)
    .await;
}

pub async fn delete_setting(db: &PgPool, key: &str) {
    let _ = sqlx::query("DELETE FROM settings WHERE key = $1")
        .bind(key)
        .execute(db)
        .await;
}

async fn refresh_access_token(db: &PgPool) -> Result<String, String> {
    let client_id = get_setting(db, "gdrive_client_id")
        .await
        .ok_or_else(|| "Google Client ID не настроен".to_string())?;
    let client_secret = get_setting(db, "gdrive_client_secret")
        .await
        .ok_or_else(|| "Google Client Secret не настроен".to_string())?;
    let refresh_token = get_setting(db, "gdrive_refresh_token")
        .await
        .ok_or_else(|| "Google Диск не авторизован (нет refresh_token)".to_string())?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;

    let body = format!(
        "client_id={}&client_secret={}&refresh_token={}&grant_type=refresh_token",
        urlencoding::encode(&client_id),
        urlencoding::encode(&client_secret),
        urlencoding::encode(&refresh_token),
    );

    let resp = client
        .post("https://oauth2.googleapis.com/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Ошибка OAuth запроса: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let err_txt = resp.text().await.unwrap_or_default();
        return Err(format!("Google OAuth ({}): {}", status, err_txt));
    }

    let data: Value = resp.json().await.map_err(|e| e.to_string())?;
    data["access_token"]
        .as_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "В ответе Google OAuth отсутствует access_token".to_string())
}

async fn get_or_create_folder(client: &reqwest::Client, access_token: &str, name: &str) -> Result<String, String> {
    let query = format!(
        "name='{}' and mimeType='application/vnd.google-apps.folder' and trashed=false",
        name.replace('\'', "\\'")
    );
    let url = format!(
        "https://www.googleapis.com/drive/v3/files?q={}",
        urlencoding::encode(&query)
    );

    if let Ok(resp) = client.get(&url).bearer_auth(access_token).send().await {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(id) = val["files"].get(0).and_then(|f| f["id"].as_str()) {
                    return Ok(id.to_string());
                }
            }
        }
    }

    let create_resp = client
        .post("https://www.googleapis.com/drive/v3/files")
        .bearer_auth(access_token)
        .json(&json!({
            "name": name,
            "mimeType": "application/vnd.google-apps.folder"
        }))
        .send()
        .await
        .map_err(|e| format!("Ошибка создания папки Google Drive: {}", e))?;

    if !create_resp.status().is_success() {
        let txt = create_resp.text().await.unwrap_or_default();
        return Err(format!("Не удалось создать папку '{}': {}", name, txt));
    }

    let created: Value = create_resp.json().await.map_err(|e| e.to_string())?;
    created["id"]
        .as_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "Google Drive не вернул id папки".to_string())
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
        .replace('"', "&quot;")
}

pub async fn generate_report_html(db: &PgPool) -> String {
    let stats = crate::routes::analytics::compute_dashboard_stats(db, None, None).await;
    let sales_by_day_json = stats["sales_by_day"].to_string();
    let today_sales_by_type_json = stats["today"]["sales_by_type"].to_string();

    let mut stagnant_rows = String::new();
    if let Some(arr) = stats["stagnant_products"].as_array() {
        for p in arr {
            let bc = esc_html(p["barcode"].as_str().unwrap_or("—"));
            let name = esc_html(p["name"].as_str().unwrap_or(""));
            let stock = p["stock"].as_i64().unwrap_or(0);
            let last_sale = p["last_sale"]
                .as_str()
                .map(esc_html)
                .unwrap_or_else(|| "Нет продаж".into());
            stagnant_rows.push_str(&format!(
                r#"<tr><td style="padding:12px;border-bottom:1px solid rgba(255,255,255,0.06);font-family:monospace;">{}</td><td style="padding:12px;border-bottom:1px solid rgba(255,255,255,0.06);font-weight:500;">{}</td><td style="padding:12px;border-bottom:1px solid rgba(255,255,255,0.06);text-align:center;">{} шт.</td><td style="padding:12px;border-bottom:1px solid rgba(255,255,255,0.06);text-align:right;color:var(--text-secondary);font-size:0.85rem;">{}</td></tr>"#,
                bc, name, stock, last_sale
            ));
        }
    }
    if stagnant_rows.is_empty() {
        stagnant_rows = "<tr><td colspan='4' style='text-align:center;color:var(--text-secondary);padding:20px;'>Все товары активно продаются!</td></tr>".into();
    }

    let mut today_sales_rows = String::new();
    if let Some(arr) = stats["today"]["sales_list"].as_array() {
        for s in arr {
            let sold_at = s["sold_at"].as_str().unwrap_or("");
            let time_part = sold_at.split('T').nth(1).or_else(|| sold_at.split(' ').nth(1)).unwrap_or(sold_at);
            let short_t = &time_part[..time_part.len().min(8)];
            let pname = esc_html(s["product_name"].as_str().unwrap_or(""));
            let qty = s["quantity"].as_i64().unwrap_or(1) as f64;
            let pfinal = s["price_final"].as_f64().unwrap_or(0.0);
            let disc = s["discount_percent"].as_f64().unwrap_or(0.0);
            let disc_badge = if disc > 0.0 {
                format!("<span style='background:rgba(255,61,0,0.15);color:#ff3d00;padding:2px 6px;border-radius:4px;font-size:0.75rem;margin-right:6px;'>-{:.0}%</span>", disc)
            } else {
                String::new()
            };
            today_sales_rows.push_str(&format!(
                r#"<tr><td style="padding:12px;border-bottom:1px solid rgba(255,255,255,0.06);color:var(--text-secondary);font-size:0.85rem;">{}</td><td style="padding:12px;border-bottom:1px solid rgba(255,255,255,0.06);font-weight:500;">{}</td><td style="padding:12px;border-bottom:1px solid rgba(255,255,255,0.06);text-align:center;">{} шт.</td><td style="padding:12px;border-bottom:1px solid rgba(255,255,255,0.06);text-align:right;font-weight:bold;color:var(--color-success);">{} сум<br><small>{}</small></td></tr>"#,
                esc_html(short_t), pname, qty as i64, fmt_money(pfinal * qty), disc_badge
            ));
        }
    }
    if today_sales_rows.is_empty() {
        today_sales_rows = "<tr><td colspan='4' style='text-align:center;color:var(--text-secondary);padding:20px;'>Продаж сегодня еще не было</td></tr>".into();
    }

    let now_str = (chrono::Utc::now() + chrono::Duration::hours(5))
        .format("%d.%m.%Y %H:%M:%S")
        .to_string();

    let today_rev = stats["today"]["revenue"].as_f64().unwrap_or(0.0);
    let today_prof = stats["today"]["profit"].as_f64().unwrap_or(0.0);
    let all_rev = stats["all_time"]["revenue"].as_f64().unwrap_or(0.0);
    let all_prof = stats["all_time"]["profit"].as_f64().unwrap_or(0.0);
    let inv_cost = stats["inventory_value"]["cost"].as_f64().unwrap_or(0.0);
    let inv_sell = stats["inventory_value"]["selling"].as_f64().unwrap_or(0.0);
    let exp_prof = stats["inventory_value"]["expected_profit"].as_f64().unwrap_or(0.0);

    format!(
        r#"<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Easy CRM - Аналитический отчет</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
<style>
:root {{ --bg-color:#090a0f; --panel-bg:rgba(18,20,32,0.7); --border-color:rgba(255,255,255,0.08); --text-primary:#fff; --text-secondary:#a0aec0; --color-primary:#7c4dff; --color-success:#00e676; }}
* {{ box-sizing:border-box; margin:0; padding:0; }}
body {{ background-color:var(--bg-color); color:var(--text-primary); font-family:system-ui,-apple-system,sans-serif; padding:20px; }}
.container {{ max-width:800px; margin:0 auto; }}
header {{ margin-bottom:25px; border-bottom:1px solid var(--border-color); padding-bottom:15px; }}
h1 {{ font-size:1.8rem; font-weight:800; color:#7c4dff; }}
.timestamp {{ font-size:0.85rem; color:var(--text-secondary); }}
.widgets-grid {{ display:grid; grid-template-columns:repeat(2,1fr); gap:15px; margin-bottom:25px; }}
.widget-card {{ background:var(--panel-bg); border:1px solid var(--border-color); border-radius:16px; padding:15px 20px; }}
.widget-title {{ font-size:0.8rem; color:var(--text-secondary); display:block; margin-bottom:4px; text-transform:uppercase; }}
.widget-value {{ font-size:1.35rem; font-weight:800; }}
.card {{ background:var(--panel-bg); border:1px solid var(--border-color); border-radius:20px; padding:20px; margin-bottom:25px; }}
h2 {{ font-size:1.15rem; margin-bottom:15px; border-left:4px solid var(--color-primary); padding-left:10px; }}
.chart-container {{ position:relative; height:240px; width:100%; }}
table {{ width:100%; border-collapse:collapse; font-size:0.9rem; }}
th {{ text-align:left; padding:10px 12px; color:var(--text-secondary); border-bottom:2px solid var(--border-color); }}
</style>
</head>
<body>
<div class="container">
<header><h1>Easy CRM Analytics</h1><div class="timestamp">Отчет обновлен: {now_str}</div></header>
<div class="widgets-grid">
<div class="widget-card"><span class="widget-title">Выручка за сегодня</span><span class="widget-value">{today_rev} сум</span></div>
<div class="widget-card"><span class="widget-title">Прибыль за сегодня</span><span class="widget-value" style="color:var(--color-success);">{today_prof} сум</span></div>
<div class="widget-card"><span class="widget-title">Выручка за все время</span><span class="widget-value">{all_rev} сум</span></div>
<div class="widget-card"><span class="widget-title">Прибыль за все время</span><span class="widget-value" style="color:var(--color-success);">{all_prof} сум</span></div>
</div>
<div class="card"><h2>Оценка склада и ресурсов</h2>
<div style="display:flex;flex-direction:column;gap:8px;">
<div style="display:flex;justify-content:space-between;"><span style="color:var(--text-secondary);">Оценка по себестоимости:</span><strong>{inv_cost} сум</strong></div>
<div style="display:flex;justify-content:space-between;"><span style="color:var(--text-secondary);">Оценка по цене продажи:</span><strong>{inv_sell} сум</strong></div>
<div style="display:flex;justify-content:space-between;color:var(--color-success);"><span>Ожидаемая чистая прибыль:</span><strong>{exp_prof} сум</strong></div>
</div></div>
<div class="card"><h2>Динамика выручки (последние 14 дней)</h2><div class="chart-container"><canvas id="salesChart"></canvas></div></div>
<div class="card"><h2>Распределение продаж за сегодня</h2><div class="chart-container" style="height:210px;"><canvas id="categoryChart"></canvas></div></div>
<div class="card"><h2>Продажи за смену (сегодня)</h2><table><thead><tr><th>Время</th><th>Товар</th><th style="text-align:center;">Кол-во</th><th style="text-align:right;">Сумма</th></tr></thead><tbody>{today_sales_rows}</tbody></table></div>
<div class="card"><h2>Залежавшиеся товары</h2><table><thead><tr><th>Код</th><th>Товар</th><th style="text-align:center;">Остаток</th><th style="text-align:right;">Последняя продажа</th></tr></thead><tbody>{stagnant_rows}</tbody></table></div>
</div>
<script>
const salesByDay = {sales_by_day_json};
const salesByType = {today_sales_by_type_json};
new Chart(document.getElementById('salesChart'), {{
  type:'line',
  data:{{ labels: salesByDay.map(d=>d.date).reverse(), datasets:[{{ label:'Выручка (сум)', data:salesByDay.map(d=>d.revenue).reverse(), borderColor:'#7c4dff', tension:0.3 }}, {{ label:'Прибыль (сум)', data:salesByDay.map(d=>d.profit).reverse(), borderColor:'#00e676', tension:0.3 }}] }},
  options:{{ responsive:true, maintainAspectRatio:false }}
}});
if (salesByType.length > 0) {{
  new Chart(document.getElementById('categoryChart'), {{
    type:'doughnut',
    data:{{ labels: salesByType.map(t=>t.type_name), datasets:[{{ data: salesByType.map(t=>t.revenue), backgroundColor:['#7c4dff','#00e676','#ffb300','#00e5ff','#ff1744','#d500f9'] }}] }},
    options:{{ responsive:true, maintainAspectRatio:false }}
  }});
}}
</script>
</body></html>"#,
        now_str = now_str,
        today_rev = fmt_money(today_rev),
        today_prof = fmt_money(today_prof),
        all_rev = fmt_money(all_rev),
        all_prof = fmt_money(all_prof),
        inv_cost = fmt_money(inv_cost),
        inv_sell = fmt_money(inv_sell),
        exp_prof = fmt_money(exp_prof),
        today_sales_rows = today_sales_rows,
        stagnant_rows = stagnant_rows,
        sales_by_day_json = sales_by_day_json,
        today_sales_by_type_json = today_sales_by_type_json,
    )
}

pub async fn upload_report_to_gdrive(db: &PgPool) -> Result<String, String> {
    let access_token = refresh_access_token(db).await?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;

    let html = generate_report_html(db).await;
    let mut file_id = get_setting(db, "gdrive_file_id").await;

    if file_id.is_none() {
        let search_url = format!(
            "https://www.googleapis.com/drive/v3/files?q={}",
            urlencoding::encode("name='CRM_Analytics.html' and trashed=false")
        );
        if let Ok(resp) = client.get(&search_url).bearer_auth(&access_token).send().await {
            if let Ok(v) = resp.json::<Value>().await {
                if let Some(id) = v["files"].get(0).and_then(|f| f["id"].as_str()) {
                    file_id = Some(id.to_string());
                    set_setting(db, "gdrive_file_id", id).await;
                }
            }
        }
    }

    let active_id = if let Some(fid) = file_id {
        fid
    } else {
        let create_resp = client
            .post("https://www.googleapis.com/drive/v3/files")
            .bearer_auth(&access_token)
            .json(&json!({ "name": "CRM_Analytics.html", "mimeType": "text/html" }))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let created: Value = create_resp.json().await.map_err(|e| e.to_string())?;
        let new_id = created["id"]
            .as_str()
            .ok_or_else(|| "Не удалось создать CRM_Analytics.html на Google Drive".to_string())?
            .to_string();
        set_setting(db, "gdrive_file_id", &new_id).await;

        let _ = client
            .post(format!(
                "https://www.googleapis.com/drive/v3/files/{}/permissions",
                new_id
            ))
            .bearer_auth(&access_token)
            .json(&json!({ "role": "reader", "type": "anyone" }))
            .send()
            .await;

        new_id
    };

    let patch_url = format!(
        "https://www.googleapis.com/upload/drive/v3/files/{}?uploadType=media",
        active_id
    );
    let patch_resp = client
        .patch(&patch_url)
        .bearer_auth(&access_token)
        .header("Content-Type", "text/html; charset=utf-8")
        .body(html.into_bytes())
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if patch_resp.status().as_u16() == 404 {
        delete_setting(db, "gdrive_file_id").await;
        return Box::pin(upload_report_to_gdrive(db)).await;
    }
    if !patch_resp.status().is_success() {
        let txt = patch_resp.text().await.unwrap_or_default();
        return Err(format!("Ошибка загрузки HTML отчета: {}", txt));
    }

    let now_str = (chrono::Utc::now() + chrono::Duration::hours(5))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    set_setting(db, "gdrive_last_sync", &now_str).await;
    Ok(active_id)
}

pub fn trigger_report_upload_silent(db: PgPool) {
    tokio::spawn(async move {
        if get_setting(&db, "gdrive_refresh_token").await.is_some() {
            if let Err(e) = upload_report_to_gdrive(&db).await {
                tracing::debug!("Silent GDrive sync skipped/failed: {}", e);
            }
        }
    });
}

const BACKUP_TABLES: &[&str] = &[
    "settings",
    "cashiers",
    "products",
    "shifts",
    "sales",
    "services",
    "expenses",
    "purchases",
    "wishes",
    "write_offs",
    "discrepancies",
    "audit_revisions",
    "audit_acts",
    "audit_act_items",
    "audit_logs",
];

fn pg_row_to_json(row: &sqlx::postgres::PgRow) -> serde_json::Map<String, Value> {
    let mut map = serde_json::Map::new();
    for (idx, col) in row.columns().iter().enumerate() {
        let name = col.name().to_string();
        let tname = col.type_info().name();
        let val = match tname {
            "INT4" | "SERIAL" => row
                .try_get::<Option<i32>, _>(idx)
                .ok()
                .flatten()
                .map(|v| json!(v))
                .unwrap_or(Value::Null),
            "INT8" | "BIGSERIAL" => row
                .try_get::<Option<i64>, _>(idx)
                .ok()
                .flatten()
                .map(|v| json!(v))
                .unwrap_or(Value::Null),
            "FLOAT4" | "REAL" => row
                .try_get::<Option<f32>, _>(idx)
                .ok()
                .flatten()
                .map(|v| json!(v))
                .unwrap_or(Value::Null),
            "FLOAT8" => row
                .try_get::<Option<f64>, _>(idx)
                .ok()
                .flatten()
                .map(|v| json!(v))
                .unwrap_or(Value::Null),
            "NUMERIC" => row
                .try_get::<Option<rust_decimal::Decimal>, _>(idx)
                .ok()
                .flatten()
                .map(|d| json!(d.to_string()))
                .unwrap_or(Value::Null),
            "BOOL" => row
                .try_get::<Option<bool>, _>(idx)
                .ok()
                .flatten()
                .map(|v| json!(v))
                .unwrap_or(Value::Null),
            "TIMESTAMP" => row
                .try_get::<Option<chrono::NaiveDateTime>, _>(idx)
                .ok()
                .flatten()
                .map(|dt| json!(dt.format("%Y-%m-%d %H:%M:%S%.f").to_string()))
                .unwrap_or(Value::Null),
            "TIMESTAMPTZ" => row
                .try_get::<Option<chrono::DateTime<chrono::Utc>>, _>(idx)
                .ok()
                .flatten()
                .map(|dt| json!(dt.to_rfc3339()))
                .unwrap_or(Value::Null),
            _ => row
                .try_get::<Option<String>, _>(idx)
                .ok()
                .flatten()
                .map(|s| json!(s))
                .unwrap_or(Value::Null),
        };
        map.insert(name, val);
    }
    map
}

pub async fn run_gdrive_backup(db: &PgPool) -> Result<String, String> {
    let access_token = refresh_access_token(db).await?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;

    let folder_id = get_or_create_folder(&client, &access_token, "backup data").await?;

    let mut tables_obj = serde_json::Map::new();
    for &tbl in BACKUP_TABLES {
        let query = format!("SELECT * FROM {}", tbl);
        if let Ok(rows) = sqlx::query(&query).fetch_all(db).await {
            let arr: Vec<Value> = rows.iter().map(|r| Value::Object(pg_row_to_json(r))).collect();
            tables_obj.insert(tbl.to_string(), Value::Array(arr));
        }
    }

    let now_local = chrono::Utc::now() + chrono::Duration::hours(5);
    let snapshot = json!({
        "format": "easy_crm_pg_snapshot_v1",
        "created_at": now_local.format("%Y-%m-%d %H:%M:%S").to_string(),
        "tables": tables_obj
    });

    let raw_json = serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?;
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(&raw_json).map_err(|e| e.to_string())?;
    let gz_bytes = gz.finish().map_err(|e| e.to_string())?;

    let filename = format!(
        "easy_crm_backup_{}.json.gz",
        now_local.format("%Y-%m-%d_%H-%M-%S")
    );
    let boundary = "-------easycrmbackupboundaryrust";
    let metadata = json!({ "name": filename, "parents": [folder_id] }).to_string();

    let mut body = Vec::with_capacity(gz_bytes.len() + 512);
    body.extend_from_slice(format!("--{}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{}\r\n", boundary, metadata).as_bytes());
    body.extend_from_slice(format!("--{}\r\nContent-Type: application/gzip\r\n\r\n", boundary).as_bytes());
    body.extend_from_slice(&gz_bytes);
    body.extend_from_slice(format!("\r\n--{}--", boundary).as_bytes());

    let upload_resp = client
        .post("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart")
        .bearer_auth(&access_token)
        .header(
            "Content-Type",
            format!("multipart/related; boundary={}", boundary),
        )
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Ошибка выгрузки бэкапа: {}", e))?;

    if !upload_resp.status().is_success() {
        let txt = upload_resp.text().await.unwrap_or_default();
        return Err(format!("Google Drive отказал в загрузке: {}", txt));
    }

    let now_str = now_local.format("%Y-%m-%d %H:%M:%S").to_string();
    set_setting(db, "gdrive_last_backup", &now_str).await;
    Ok(filename)
}

pub async fn list_backups(db: &PgPool) -> Result<Vec<Value>, String> {
    let access_token = refresh_access_token(db).await?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|e| e.to_string())?;

    let folder_id = get_or_create_folder(&client, &access_token, "backup data").await?;
    let q = format!(
        "'{}' in parents and name contains 'easy_crm_backup_' and trashed=false",
        folder_id
    );
    let url = format!(
        "https://www.googleapis.com/drive/v3/files?q={}&fields={}&orderBy={}",
        urlencoding::encode(&q),
        urlencoding::encode("files(id,name,createdTime,size)"),
        urlencoding::encode("name desc")
    );

    let resp = client
        .get(&url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Ошибка запроса к Google Drive: {}", e))?;

    if !resp.status().is_success() {
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("Google Drive ({}): {}", "list", txt));
    }

    let val: Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(val["files"].as_array().cloned().unwrap_or_default())
}

pub async fn restore_backup(db: &PgPool, file_id: &str) -> Result<(), String> {
    let access_token = refresh_access_token(db).await?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())?;

    let url = format!("https://www.googleapis.com/drive/v3/files/{}?alt=media", file_id);
    let resp = client
        .get(&url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Ошибка скачивания бэкапа: {}", e))?;

    if !resp.status().is_success() {
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("Не удалось скачать файл: {}", txt));
    }

    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if bytes.starts_with(b"SQLite format 3") {
        return Err("Выбран устаревший SQLite (.db) файл. Для PostgreSQL выберите снимок `.json.gz`, созданный версией v3.20+.".to_string());
    }

    let raw_json_bytes = if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut dec = GzDecoder::new(&bytes[..]);
        let mut out = Vec::new();
        dec.read_to_end(&mut out)
            .map_err(|e| format!("Ошибка распаковки архива бэкапа: {}", e))?;
        out
    } else {
        bytes.to_vec()
    };

    let snapshot: Value = serde_json::from_slice(&raw_json_bytes)
        .map_err(|e| format!("Поврежденный формат снимка JSON: {}", e))?;
    let tables = snapshot["tables"]
        .as_object()
        .ok_or_else(|| "В файле бэкапа отсутствует секция tables".to_string())?;

    if !tables.contains_key("products") {
        return Err("В снимке отсутствует таблица products".to_string());
    }

    let mut tx = db.begin().await.map_err(|e| e.to_string())?;

    for &tbl in BACKUP_TABLES.iter().rev() {
        if tables.contains_key(tbl) {
            let trunc = format!("TRUNCATE TABLE {} RESTART IDENTITY CASCADE", tbl);
            sqlx::query(&trunc)
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Ошибка очистки {}: {}", tbl, e))?;
        }
    }

    for &tbl in BACKUP_TABLES {
        let Some(arr) = tables.get(tbl).and_then(|v| v.as_array()) else {
            continue;
        };
        if arr.is_empty() {
            continue;
        }
        // Inspect target column types from Postgres information_schema
        let col_types: HashMap<String, String> = sqlx::query_as::<_, (String, String)>(
            "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
        )
        .bind(tbl)
        .fetch_all(&mut *tx)
        .await
        .unwrap_or_default()
        .into_iter()
        .collect();

        for row_val in arr {
            let Some(obj) = row_val.as_object() else {
                continue;
            };
            let mut cols = Vec::new();
            let mut vals = Vec::new();
            for (k, v) in obj {
                let Some(dtype) = col_types.get(k) else {
                    continue;
                };
                cols.push(format!("\"{}\"", k));
                vals.push(json_value_to_sql_literal(v, dtype));
            }
            if cols.is_empty() {
                continue;
            }
            let ins_sql = format!(
                "INSERT INTO {} ({}) VALUES ({})",
                tbl,
                cols.join(", "),
                vals.join(", ")
            );
            sqlx::query(&ins_sql)
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Ошибка восстановления строки в {}: {}", tbl, e))?;
        }

        if col_types.contains_key("id") {
            let seq_sql = format!(
                "SELECT setval(pg_get_serial_sequence('{}', 'id'), COALESCE((SELECT MAX(id) FROM {}), 1), true)",
                tbl, tbl
            );
            let _ = sqlx::query(&seq_sql).execute(&mut *tx).await;
        }
    }

    let _ = sqlx::query(
        "INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at) VALUES ('backup_restore', 'Восстановление базы данных', $1, 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')",
    )
    .bind(format!("База данных восстановлена из снимка Google Drive ({})", file_id))
    .execute(&mut *tx)
    .await;

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}

fn json_value_to_sql_literal(v: &Value, dtype: &str) -> String {
    match v {
        Value::Null => "NULL".into(),
        Value::Bool(b) => if *b { "TRUE".into() } else { "FALSE".into() },
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            let escaped = s.replace('\'', "''");
            if dtype.contains("timestamp") {
                format!("'{}'::timestamp", escaped)
            } else if dtype == "numeric" {
                if escaped.trim().is_empty() {
                    "0".into()
                } else {
                    escaped
                }
            } else {
                format!("'{}'", escaped)
            }
        }
        other => format!("'{}'", other.to_string().replace('\'', "''")),
    }
}

pub fn spawn_sync_loop(state: SharedState) {
    if !state.is_server_mode {
        return;
    }
    tokio::spawn(async move {
        let host = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "vps-server".into());
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            if get_setting(&state.db, "gdrive_refresh_token").await.is_none() {
                continue;
            }
            let interval = get_setting(&state.db, "gdrive_sync_interval")
                .await
                .unwrap_or_else(|| "Off".into());
            if interval == "Off" {
                continue;
            }

            let now_epoch = chrono::Utc::now().timestamp();
            let lease_val = format!("{}::{}", host, now_epoch);
            set_setting(&state.db, "gdrive_sync_lease", &lease_val).await;

            if let Ok(mins) = interval.parse::<i64>() {
                let last_sync = get_setting(&state.db, "gdrive_last_sync").await;
                let due = match last_sync {
                    None => true,
                    Some(s) => {
                        let clean = s.split('.').next().unwrap_or(&s);
                        chrono::NaiveDateTime::parse_from_str(clean, "%Y-%m-%d %H:%M:%S")
                            .map(|dt| {
                                let now_t = (chrono::Utc::now() + chrono::Duration::hours(5)).naive_utc();
                                (now_t - dt).num_seconds() >= mins * 60
                            })
                            .unwrap_or(true)
                    }
                };
                if due {
                    let _ = upload_report_to_gdrive(&state.db).await;
                }
            }

            let last_bk = get_setting(&state.db, "gdrive_last_backup").await;
            let bk_due = match last_bk {
                None => true,
                Some(s) => {
                    let clean = s.split('.').next().unwrap_or(&s);
                    chrono::NaiveDateTime::parse_from_str(clean, "%Y-%m-%d %H:%M:%S")
                        .map(|dt| {
                            let now_t = (chrono::Utc::now() + chrono::Duration::hours(5)).naive_utc();
                            (now_t - dt).num_seconds() >= 3600
                        })
                        .unwrap_or(true)
                }
            };
            if bk_due {
                let _ = run_gdrive_backup(&state.db).await;
            }
        }
    });
}
