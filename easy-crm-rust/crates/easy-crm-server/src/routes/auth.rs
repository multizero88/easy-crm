use axum::{
    extract::State,
    http::header::{HeaderMap, COOKIE, SET_COOKIE},
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use crate::state::SharedState;
use easy_crm_core::models::Cashier;

fn hash_password(password: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(password.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn generate_session_token() -> String {
    let now = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(format!("{}:{:x}:crm_owner_secret_2026", now, std::process::id()).as_bytes());
    format!("{:x}", hasher.finalize())
}

fn extract_session_token(headers: &HeaderMap) -> Option<String> {
    if let Some(cookie_val) = headers.get(COOKIE).and_then(|v| v.to_str().ok()) {
        for part in cookie_val.split(';') {
            let part = part.trim();
            if let Some(token) = part.strip_prefix("easy_crm_owner_session=") {
                return Some(token.to_string());
            }
        }
    }
    None
}

#[derive(Debug, Deserialize)]
pub struct LoginRequest {
    #[serde(default)]
    pub password: String,
}

#[derive(Debug, Deserialize)]
pub struct ChangePasswordRequest {
    #[serde(default)]
    pub old_password: String,
    #[serde(default)]
    pub new_password: String,
    #[serde(default)]
    pub confirm_password: String,
}

fn deserialize_flexible_opt_i32<'de, D>(deserializer: D) -> Result<Option<i32>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val: Option<serde_json::Value> = Option::deserialize(deserializer)?;
    match val {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::Number(n)) => n
            .as_i64()
            .and_then(|v| i32::try_from(v).ok())
            .map(Some)
            .ok_or_else(|| serde::de::Error::custom("invalid integer cashier_id")),
        Some(serde_json::Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                trimmed
                    .parse::<i32>()
                    .map(Some)
                    .map_err(|_| serde::de::Error::custom("invalid string cashier_id"))
            }
        }
        _ => Err(serde::de::Error::custom("unexpected type for cashier_id")),
    }
}

#[derive(Debug, Deserialize)]
pub struct CashierLoginRequest {
    #[serde(default, deserialize_with = "deserialize_flexible_opt_i32")]
    pub cashier_id: Option<i32>,
    #[serde(default)]
    pub password: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateCashierRequest {
    pub name: String,
    pub email: String,
    pub password: String,
}

pub async fn status(
    State(state): State<SharedState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let row = sqlx::query_scalar::<_, Option<String>>(
        "SELECT value FROM settings WHERE key = 'owner_password' LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None)
    .flatten();

    let setup_complete = row.map(|v| !v.trim().is_empty()).unwrap_or(false);

    let logged_in = if let Some(token) = extract_session_token(&headers) {
        state.owner_sessions.read().await.contains(&token)
    } else {
        false
    };

    Json(json!({
        "setup_complete": setup_complete,
        "logged_in": logged_in
    }))
}

pub async fn login(
    State(state): State<SharedState>,
    Json(payload): Json<LoginRequest>,
) -> impl IntoResponse {
    let owner_pw = sqlx::query_scalar::<_, Option<String>>(
        "SELECT value FROM settings WHERE key = 'owner_password' LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None)
    .flatten()
    .unwrap_or_default();

    let rec_pw = sqlx::query_scalar::<_, Option<String>>(
        "SELECT value FROM settings WHERE key = 'recovery_password' LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None)
    .flatten()
    .unwrap_or_default();

    let entered = payload.password.trim();
    let hashed = hash_password(entered);

    if !owner_pw.is_empty() && (entered == owner_pw || hashed == owner_pw || (!rec_pw.is_empty() && entered == rec_pw)) {
        let token = generate_session_token();
        state.owner_sessions.write().await.insert(token.clone());

        // Audit log
        let _ = sqlx::query(
            r#"
            INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
            VALUES ('owner_login', 'Вход в панель владельца', 'Успешная авторизация в панели владельца', 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
            "#
        )
        .execute(&state.db)
        .await;

        let mut headers = HeaderMap::new();
        let cookie = format!("easy_crm_owner_session={}; Path=/; HttpOnly; SameSite=Lax", token);
        if let Ok(val) = cookie.parse() {
            headers.insert(SET_COOKIE, val);
        }

        (headers, Json(json!({ "success": true, "message": "Вход выполнен успешно" }))).into_response()
    } else {
        let display_pwd = if entered.len() <= 64 { entered.to_string() } else { format!("{}...", &entered[..64]) };
        let _ = sqlx::query(
            r#"
            INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
            VALUES ('owner_login_failed', 'Неудачная попытка входа', $1, 'Неизвестный', now() AT TIME ZONE 'Asia/Tashkent')
            "#
        )
        .bind(format!("Введен неверный пароль владельца: «{}»", display_pwd))
        .execute(&state.db)
        .await;

        (
            HeaderMap::new(),
            Json(json!({ "success": false, "message": "Неверный пароль владельца" }))
        ).into_response()
    }
}

pub async fn logout(
    State(state): State<SharedState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(token) = extract_session_token(&headers) {
        state.owner_sessions.write().await.remove(&token);
    }

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('owner_logout', 'Выход из панели владельца', 'Сеанс работы владельца завершен', 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .execute(&state.db)
    .await;

    let mut resp_headers = HeaderMap::new();
    if let Ok(val) = "easy_crm_owner_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax".parse() {
        resp_headers.insert(SET_COOKIE, val);
    }

    (resp_headers, Json(json!({ "success": true, "message": "Вы вышли из системы" }))).into_response()
}

pub async fn change_owner_password(
    State(state): State<SharedState>,
    Json(payload): Json<ChangePasswordRequest>,
) -> impl IntoResponse {
    let old_pw = payload.old_password.trim();
    let new_pw = payload.new_password.trim();
    let conf_pw = payload.confirm_password.trim();

    if old_pw.is_empty() || new_pw.is_empty() || conf_pw.is_empty() {
        return Json(json!({ "success": false, "message": "Все поля обязательны" }));
    }
    if new_pw != conf_pw {
        return Json(json!({ "success": false, "message": "Новые пароли не совпадают" }));
    }
    if new_pw.len() < 4 {
        return Json(json!({ "success": false, "message": "Новый пароль должен содержать минимум 4 символа" }));
    }

    let owner_pw = sqlx::query_scalar::<_, Option<String>>(
        "SELECT value FROM settings WHERE key = 'owner_password' LIMIT 1"
    )
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None)
    .flatten()
    .unwrap_or_default();

    let old_hashed = hash_password(old_pw);
    if !owner_pw.is_empty() && owner_pw != old_pw && owner_pw != old_hashed {
        return Json(json!({ "success": false, "message": "Неверный текущий пароль владельца" }));
    }

    let new_hashed = hash_password(new_pw);
    let _ = sqlx::query(
        "INSERT INTO settings (key, value) VALUES ('owner_password', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
    )
    .bind(&new_hashed)
    .execute(&state.db)
    .await;

    let _ = sqlx::query(
        r#"
        INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
        VALUES ('owner_password_change', 'Смена пароля владельца', 'Пароль учетной записи владельца успешно изменен', 'Владелец', now() AT TIME ZONE 'Asia/Tashkent')
        "#
    )
    .execute(&state.db)
    .await;

    Json(json!({ "success": true, "message": "Пароль владельца успешно обновлен" }))
}

pub async fn setup(
    State(state): State<SharedState>,
    Json(payload): Json<LoginRequest>,
) -> impl IntoResponse {
    let pw = payload.password.trim();
    if pw.len() < 4 {
        return (HeaderMap::new(), Json(json!({ "success": false, "message": "Пароль должен содержать минимум 4 символа" }))).into_response();
    }
    let hashed = hash_password(pw);
    let _ = sqlx::query(
        "INSERT INTO settings (key, value) VALUES ('owner_password', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
    )
    .bind(hashed)
    .execute(&state.db)
    .await;

    let token = generate_session_token();
    state.owner_sessions.write().await.insert(token.clone());

    let mut headers = HeaderMap::new();
    let cookie = format!("easy_crm_owner_session={}; Path=/; HttpOnly; SameSite=Lax", token);
    if let Ok(val) = cookie.parse() {
        headers.insert(SET_COOKIE, val);
    }

    (headers, Json(json!({ "success": true, "message": "Пароль владельца успешно установлен" }))).into_response()
}

pub async fn cashier_login(
    State(state): State<SharedState>,
    Json(payload): Json<CashierLoginRequest>,
) -> impl IntoResponse {
    let Some(cashier_id) = payload.cashier_id else {
        return Json(json!({ "success": false, "message": "Выберите кассира из списка" }));
    };

    let cashier = sqlx::query_as::<_, Cashier>(
        "SELECT * FROM cashiers WHERE id = $1 LIMIT 1"
    )
    .bind(cashier_id)
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);

    match cashier {
        Some(c) => {
            let pass_input = payload.password.trim();
            let pass_hashed = hash_password(pass_input);
            let stored = c.password.as_deref().unwrap_or("").trim();
            if stored == pass_input || stored == pass_hashed {
                let _ = sqlx::query(
                    r#"
                    INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
                    VALUES ('cashier_login', $1, $2, $3, now() AT TIME ZONE 'Asia/Tashkent')
                    "#
                )
                .bind(format!("Вход кассира: {}", c.name))
                .bind(format!("Успешный вход кассира '{}' (ID {})", c.name, c.id))
                .bind(&c.name)
                .execute(&state.db)
                .await;

                Json(json!({
                    "success": true,
                    "message": format!("Добро пожаловать, {}!", c.name),
                    "cashier": { "id": c.id, "name": c.name, "email": c.email }
                }))
            } else {
                let _ = sqlx::query(
                    r#"
                    INSERT INTO audit_logs (event_type, action_title, details, user_name, created_at)
                    VALUES ('cashier_login_failed', $1, $2, 'Неизвестный', now() AT TIME ZONE 'Asia/Tashkent')
                    "#
                )
                .bind(format!("Ошибка входа кассира: {}", c.name))
                .bind(format!("Введен неверный пароль для кассира '{}' (ID {})", c.name, c.id))
                .execute(&state.db)
                .await;

                Json(json!({ "success": false, "message": "Неверный пароль кассира" }))
            }
        }
        None => Json(json!({ "success": false, "message": "Кассир не найден" })),
    }
}

pub async fn list_cashiers(State(state): State<SharedState>) -> impl IntoResponse {
    let cashiers = sqlx::query_as::<_, Cashier>(
        "SELECT id, name, email, NULL as password, created_at FROM cashiers ORDER BY id ASC"
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    Json(cashiers)
}

pub async fn create_cashier(
    State(state): State<SharedState>,
    Json(payload): Json<CreateCashierRequest>,
) -> impl IntoResponse {
    let hashed = hash_password(payload.password.trim());
    let res = sqlx::query(
        "INSERT INTO cashiers (name, email, password) VALUES ($1, $2, $3)"
    )
    .bind(&payload.name)
    .bind(&payload.email)
    .bind(&hashed)
    .execute(&state.db)
    .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Кассир успешно добавлен" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}

pub async fn delete_cashier(
    State(state): State<SharedState>,
    axum::extract::Path(id): axum::extract::Path<i32>,
) -> impl IntoResponse {
    let res = sqlx::query("DELETE FROM cashiers WHERE id = $1")
        .bind(id)
        .execute(&state.db)
        .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Кассир удален" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cashier_login_request_accepts_string_int_and_empty_cashier_id() {
        let req_str: CashierLoginRequest = serde_json::from_str(r#"{"cashier_id":"3","password":"0000"}"#).unwrap();
        assert_eq!(req_str.cashier_id, Some(3));
        assert_eq!(req_str.password, "0000");

        let req_int: CashierLoginRequest = serde_json::from_str(r#"{"cashier_id":1,"password":"123"}"#).unwrap();
        assert_eq!(req_int.cashier_id, Some(1));

        let req_empty: CashierLoginRequest = serde_json::from_str(r#"{"cashier_id":"","password":"0000"}"#).unwrap();
        assert_eq!(req_empty.cashier_id, None);
    }
}
