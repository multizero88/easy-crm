use axum::{
    routing::{delete, get, post, put},
    Router,
};
use crate::state::SharedState;

pub mod ai;
pub mod analytics;
pub mod audit;
pub mod auth;
pub mod expenses;
pub mod mobile;
pub mod printers;
pub mod products;
pub mod purchases;
pub mod sales;
pub mod services;
pub mod settings;
pub mod shifts;
pub mod system;
pub mod wishes;

pub fn create_router(state: SharedState) -> Router {
    Router::new()
        // Web views & System
        .route("/", get(system::index))
        .route("/api/system/version", get(system::version))
        .route("/api/system/update/start", post(system::update_start))
        .route("/api/system/update/progress", get(system::update_progress))
        .route("/api/system/update/cancel", post(system::update_cancel))
        .route("/api/system/update/install", post(system::update_install))
        .route("/api/system/download_apk", get(system::download_apk))
        .route("/api/system/open-file", post(system::open_file))
        .route("/api/system/open-folder", post(system::open_folder))
        .route("/api/app/shutdown", post(system::app_shutdown))

        // Auth
        .route("/api/auth/status", get(auth::status))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/logout", post(auth::logout))
        .route("/api/auth/setup", post(auth::setup))
        .route("/api/auth/change_owner_password", post(auth::change_owner_password))
        .route("/api/auth/cashier_login", post(auth::cashier_login))
        .route("/api/cashiers", get(auth::list_cashiers).post(auth::create_cashier))
        .route("/api/cashiers/:id", delete(auth::delete_cashier))

        // Shifts & Cash Register
        .route("/api/shift/active", get(shifts::active))
        .route("/api/shift/open", post(shifts::open))
        .route("/api/shift/close", post(shifts::close))
        .route("/api/shift/sales", get(shifts::sales))
        .route("/api/shift/preview", get(shifts::preview))
        .route("/api/shifts", get(shifts::history))
        .route("/api/shifts/:id/sales", get(shifts::shift_sales_by_id))

        // Products
        .route("/api/products", get(products::list).post(products::create))
        .route("/api/products/mass-update", post(products::mass_update))
        .route("/api/products/:identifier", get(products::get_by_code_or_id).put(products::update).delete(products::delete))
        .route("/api/products/:identifier/history", get(products::history))
        .route("/api/products/:identifier/restock", post(products::restock))
        .route("/api/products/:identifier/defective", post(products::defective))
        .route("/api/products/:identifier/secret-sell", post(products::secret_sell))

        // Sales & Operations
        .route("/api/sales", post(sales::create))
        .route("/api/sales/:id/refund", post(sales::refund))
        .route("/api/sales/:id/edit", post(sales::edit))

        // Services & Expenses
        .route("/api/shift/services", post(services::create))
        .route("/api/shift/services/:id", delete(services::delete))
        .route("/api/expenses", get(expenses::list).post(expenses::create))
        .route("/api/expenses/:id", delete(expenses::delete))
        .route("/api/shift/expenses", post(expenses::create))
        .route("/api/shift/expenses/:id", delete(expenses::delete))

        // Purchases & Finances
        .route("/api/purchases", get(purchases::list))
        .route("/api/purchases/:id/pay", post(purchases::pay_debt))

        // Analytics & Dashboard & Charts
        .route("/api/dashboard/stats", get(analytics::stats))
        .route("/api/analytics/procurement-list", get(analytics::procurement_list))
        .route("/api/analytics/cases-purchase-matrix", get(analytics::cases_purchase_matrix))
        .route("/api/analytics/purchase-matrix", get(analytics::purchase_matrix))
        .route("/api/analytics/category-inflow", get(analytics::category_inflow))
        .route("/api/procurement/export-pdf", post(analytics::export_procurement_pdf))

        // Audit & Reconciliation
        .route("/api/audit/acts", get(audit::list_acts).post(audit::create_act))
        .route("/api/audit/apply", post(audit::create_act))
        .route("/api/audit/apply-direct", post(audit::apply_direct))
        .route("/api/audit/acts/:id", get(audit::get_act).delete(audit::delete_act))
        .route("/api/audit/acts/:id/apply", post(audit::apply_act))
        .route("/api/audit/acts/:id/reject", post(audit::reject_act))
        .route("/api/audit/monthly-turnover", get(audit::monthly_turnover))
        .route("/api/audit/revisions/new", post(audit::create_revision))
        .route("/api/audit/revisions/:id", put(audit::update_revision))
        .route("/api/audit/revisions/:id/close", post(audit::close_revision))
        .route("/api/audit/discrepancies-report", get(audit::discrepancies_report))
        .route("/api/audit/discrepancies-pdf", get(audit::discrepancies_pdf).post(audit::discrepancies_pdf))
        .route("/api/audit/save-mismatches", post(audit::save_mismatches))
        .route("/api/discrepancies", get(audit::list_discrepancies))
        .route("/api/discrepancies/bulk-apply", post(audit::bulk_apply_discrepancies))
        .route("/api/discrepancies/bulk-delete", post(audit::bulk_delete_discrepancies))
        .route("/api/discrepancies/:id/apply", post(audit::apply_discrepancy))
        .route("/api/discrepancies/:id", delete(audit::delete_discrepancy))
        .route("/api/audit-logs", get(audit::list_logs))
        .route("/api/audit-logs/export", get(audit::export_logs))
        .route("/api/audit-logs/clear", post(audit::clear_logs))

        // AI Analyst
        .route("/api/ai/query", post(ai::query))
        .route("/api/ai/analyze", get(ai::analyze))

        // Settings & Integrations
        .route("/api/gdrive/settings", get(settings::gdrive_settings).post(settings::gdrive_settings))
        .route("/api/gdrive/status", get(settings::gdrive_status))
        .route("/api/gdrive/auth-url", get(settings::gdrive_auth_url))
        .route("/api/gdrive/oauth-callback", get(settings::gdrive_oauth_callback))
        .route("/api/gdrive/backups", get(settings::gdrive_backups))
        .route("/api/gdrive/backup_now", post(settings::gdrive_backup_now))
        .route("/api/gdrive/sync", post(settings::gdrive_sync))
        .route("/api/gdrive/restore", post(settings::gdrive_restore))
        .route("/api/telegram/status", get(settings::telegram_status))
        .route("/api/telegram/save", post(settings::telegram_save))
        .route("/api/telegram/start", post(settings::telegram_start))
        .route("/api/settings/printer", post(settings::save_printer))

        // MCP Server (SSE + JSON-RPC)
        .route("/api/mcp/status", get(crate::mcp::status))
        .route("/api/mcp/start-sse", post(crate::mcp::start_sse))
        .route("/api/mcp/sse", get(crate::mcp::sse_stream))
        .route("/api/mcp/message", post(crate::mcp::sse_message))

        // Wishes
        .route("/api/wishes", get(wishes::list).post(wishes::create))
        .route("/api/wishes/:id", delete(wishes::delete))

        // Mobile Owner API v1
        .route("/api/mobile/v1/auth", post(mobile::auth))
        .route("/api/mobile/v1/procurement", get(mobile::procurement_feed))
        .route("/api/mobile/v1/procurement/receive", post(mobile::receive_procurement))
        .route("/api/mobile/v1/procurement/export-pdf", post(mobile::mobile_export_pdf))
        .route("/api/mobile/v1/products/lookup", get(mobile::product_lookup))
        .route("/api/mobile/v1/wishes", get(mobile::list_wishes).post(mobile::create_wish))
        .route("/api/mobile/v1/wishes/:id", delete(mobile::delete_wish))

        // Printers
        .route("/api/printers", get(printers::list_printers))
        .route("/api/printer/settings", get(printers::list_printers))
        .route("/api/print", post(printers::print_receipt))
        .route("/api/print/test", post(printers::test_print))
        .route("/api/printer/test", post(printers::test_print))
        .route("/api/printer/print-label", post(printers::test_print))
        .route("/api/print/queue/pending", get(printers::get_pending_queue))
        .route("/api/print/queue/done", post(printers::mark_queue_done))
        .route("/api/print/queue/status", get(printers::get_queue_status))
        .route("/api/print/queue/retry", post(printers::retry_queue_job))

        .with_state(state)
}
