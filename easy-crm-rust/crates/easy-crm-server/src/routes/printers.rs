use axum::{
    extract::{Query, State},
    response::IntoResponse,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use crate::state::SharedState;

#[derive(Debug, Deserialize)]
pub struct PrintLabelRequest {
    pub barcode: Option<String>,
    pub name: Option<String>,
    pub price: Option<serde_json::Value>,
    pub count: Option<i32>,
    pub label_size: Option<String>,
    pub printer_name: Option<String>,
    pub barcode_stretch: Option<bool>,
    pub image_base64: Option<String>,
    pub tspl_raw: Option<String>,
    pub receipt_id: Option<String>,
    pub target_station: Option<String>,
    pub is_network: Option<bool>,
    pub sender_name: Option<String>,
    pub from_queue: Option<bool>,
}

fn is_virtual_or_office_printer(name: &str) -> bool {
    let lower = name.trim().to_lowercase();
    if lower.is_empty() {
        return false;
    }
    const EXCLUDED: &[&str] = &[
        "xps",
        "pdf",
        "fax",
        "onenote",
        "anydesk",
        "teamviewer",
        "send to",
        "document writer",
        "microsoft print",
        "epson l",
        "canon",
        "hp laser",
        "hp deskjet",
        "hp ink",
        "brother",
        "virtual",
    ];
    EXCLUDED.iter().any(|k| lower.contains(k))
}

fn is_thermal_printer_name(name: &str) -> bool {
    if name.trim().is_empty() || is_virtual_or_office_printer(name) {
        return false;
    }
    let lower = name.trim().to_lowercase();
    const THERMAL_KEYS: &[&str] = &[
        "xprinter",
        "xp-",
        "xp ",
        "xp2",
        "xp3",
        "xp5",
        "xp8",
        "pos-",
        "pos58",
        "pos80",
        "thermal",
        "tsc",
        "gprinter",
        "gp-",
        "barcode",
        "label",
        "zebra",
        "godex",
        "honeywell",
        "hprt",
        "rongta",
        "bixolon",
        "dymo",
        "sato",
        "vretti",
        "netum",
        "gainscha",
        "sewoo",
        "hoin",
        "zjiang",
        "zj-",
        "58mm",
        "80mm",
        "365b",
        "235b",
        "360b",
        "термо",
        "этикет",
    ];
    THERMAL_KEYS.iter().any(|k| lower.contains(k))
}

pub const PRINT_PRIMARY_HOST_KEY: &str = "print_primary_host";

pub fn get_host_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "EasyCRM".to_string())
}

pub fn host_printer_setting_key(host: &str) -> String {
    format!("printer_name::{}", host.trim().to_ascii_uppercase())
}

pub fn host_server_enabled_key(host: &str) -> String {
    format!("printer_is_server::{}", host.trim().to_ascii_uppercase())
}

#[derive(Debug, Clone, Serialize)]
pub struct PrinterDevice {
    pub name: String,
    pub port_name: String,
    pub is_offline: bool,
    pub is_thermal: bool,
}

#[cfg(target_os = "windows")]
#[link(name = "winspool")]
extern "system" {
    fn OpenPrinterW(
        pPrinterName: *const u16,
        phPrinter: *mut *mut std::ffi::c_void,
        pDefault: *const std::ffi::c_void,
    ) -> i32;

    fn StartDocPrinterW(
        hPrinter: *mut std::ffi::c_void,
        Level: u32,
        pDocInfo: *const DOC_INFO_1W,
    ) -> u32;

    fn StartPagePrinter(hPrinter: *mut std::ffi::c_void) -> i32;

    fn WritePrinter(
        hPrinter: *mut std::ffi::c_void,
        pBuf: *const u8,
        cbBuf: u32,
        pcWritten: *mut u32,
    ) -> i32;

    fn EndPagePrinter(hPrinter: *mut std::ffi::c_void) -> i32;

    fn EndDocPrinter(hPrinter: *mut std::ffi::c_void) -> i32;

    fn ClosePrinter(hPrinter: *mut std::ffi::c_void) -> i32;

    fn EnumPrintersW(
        Flags: u32,
        Name: *const u16,
        Level: u32,
        pPrinterEnum: *mut u8,
        cbBuf: u32,
        pcbNeeded: *mut u32,
        pcReturned: *mut u32,
    ) -> i32;

    fn GetDefaultPrinterW(pszBuffer: *mut u16, pcchBuffer: *mut u32) -> i32;
}

#[cfg(target_os = "windows")]
#[allow(non_snake_case)]
#[repr(C)]
struct DOC_INFO_1W {
    pDocName: *const u16,
    pOutputFile: *const u16,
    pDatatype: *const u16,
}

#[cfg(target_os = "windows")]
#[allow(non_snake_case)]
#[repr(C)]
struct PRINTER_INFO_2W {
    pServerName: *mut u16,
    pPrinterName: *mut u16,
    pShareName: *mut u16,
    pPortName: *mut u16,
    pDriverName: *mut u16,
    pComment: *mut u16,
    pLocation: *mut u16,
    pDevMode: *mut std::ffi::c_void,
    pSepFile: *mut u16,
    pPrintProcessor: *mut u16,
    pDatatype: *mut u16,
    pParameters: *mut u16,
    pSecurityDescriptor: *mut std::ffi::c_void,
    Attributes: u32,
    Priority: u32,
    DefaultPriority: u32,
    StartTime: u32,
    UntilTime: u32,
    Status: u32,
    cJobs: u32,
    AveragePPM: u32,
}

#[cfg(target_os = "windows")]
unsafe fn wide_ptr_to_string(ptr: *const u16) -> String {
    use std::os::windows::ffi::OsStringExt;
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while len < 1024 && *ptr.add(len) != 0 {
        len += 1;
    }
    let slice = std::slice::from_raw_parts(ptr, len);
    std::ffi::OsString::from_wide(slice)
        .to_string_lossy()
        .trim()
        .to_string()
}

/// Rank thermal printer candidates so online USB printers are tried before stale/offline copies.
fn rank_thermal_candidates(devices: &[PrinterDevice], preferred: &str) -> Vec<String> {
    let pref_trimmed = preferred.trim();
    let mut thermals: Vec<&PrinterDevice> = devices.iter().filter(|d| d.is_thermal).collect();
    thermals.sort_by_key(|d| {
        let is_pref = !pref_trimmed.is_empty() && d.name.eq_ignore_ascii_case(pref_trimmed);
        let is_usb = d.port_name.to_ascii_uppercase().starts_with("USB");
        // Lower key = higher priority: online first, then preferred, then USB port
        (d.is_offline, !is_pref, !is_usb)
    });
    let mut out = Vec::new();
    for d in thermals {
        if !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(&d.name)) {
            out.push(d.name.clone());
        }
    }
    out
}

#[cfg(target_os = "windows")]
fn resolve_thermal_printer_candidates(printer: &str) -> Result<Vec<String>, String> {
    let (devices, def) = get_windows_printers_detailed();
    let trimmed = printer.trim();

    if !trimmed.is_empty() && trimmed != "easy_crm_network" && is_virtual_or_office_printer(trimmed) {
        let ranked = rank_thermal_candidates(&devices, "");
        if !ranked.is_empty() {
            return Ok(ranked);
        }
        return Err(format!(
            "Принтер '{}' является виртуальным/офисным и не поддерживает печать термоэтикеток",
            trimmed
        ));
    }

    let preferred = if trimmed == "easy_crm_network" { "" } else { trimmed };
    let mut candidates = rank_thermal_candidates(&devices, preferred);

    // If caller supplied an explicit custom name not matched as thermal, try it only if Windows lists it
    if !preferred.is_empty()
        && !candidates.iter().any(|c| c.eq_ignore_ascii_case(preferred))
        && devices.iter().any(|d| d.name.eq_ignore_ascii_case(preferred))
    {
        candidates.insert(0, preferred.to_string());
    }

    if candidates.is_empty() && !def.is_empty() && !is_virtual_or_office_printer(&def) {
        candidates.push(def);
    }

    if candidates.is_empty() {
        return Err("Целевой термопринтер не найден в Windows".into());
    }
    Ok(candidates)
}

#[cfg(target_os = "windows")]
fn print_raw_bytes_to_device(p_name: &str, data: &[u8]) -> Result<String, String> {
    use std::os::windows::ffi::OsStrExt;

    let wide_name: Vec<u16> = std::ffi::OsStr::new(p_name)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let doc_name: Vec<u16> = std::ffi::OsStr::new("EasyCRM_Direct_TSPL")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let datatype: Vec<u16> = std::ffi::OsStr::new("RAW")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut hprinter: *mut std::ffi::c_void = std::ptr::null_mut();
    unsafe {
        if OpenPrinterW(wide_name.as_ptr(), &mut hprinter, std::ptr::null()) == 0 {
            return Err(format!("Не удалось открыть порт принтера '{}'", p_name));
        }

        let doc_info = DOC_INFO_1W {
            pDocName: doc_name.as_ptr(),
            pOutputFile: std::ptr::null(),
            pDatatype: datatype.as_ptr(),
        };

        let job_id = StartDocPrinterW(hprinter, 1, &doc_info);
        if job_id == 0 {
            ClosePrinter(hprinter);
            return Err(format!("Ошибка StartDocPrinter для '{}': принтер не принимает RAW поток", p_name));
        }

        StartPagePrinter(hprinter);
        let mut written: u32 = 0;
        let res = WritePrinter(hprinter, data.as_ptr(), data.len() as u32, &mut written);
        EndPagePrinter(hprinter);
        EndDocPrinter(hprinter);
        ClosePrinter(hprinter);

        if res == 0 || written == 0 {
            return Err(format!("Ошибка WritePrinter для '{}': данные не переданы", p_name));
        }
    }

    Ok(p_name.to_string())
}

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Query Windows installed printers natively via UTF-16 WinAPI `EnumPrintersW` + `GetDefaultPrinterW`.
/// Avoids PowerShell OEM codepage (CP866) corruption on Cyrillic names like `(копия 1)`.
#[cfg(target_os = "windows")]
pub fn get_windows_printers_detailed() -> (Vec<PrinterDevice>, String) {
    const PRINTER_ENUM_LOCAL: u32 = 0x0000_0002;
    const PRINTER_ENUM_CONNECTIONS: u32 = 0x0000_0004;
    const PRINTER_ATTRIBUTE_WORK_OFFLINE: u32 = 0x0000_0400;
    const PRINTER_STATUS_ERROR: u32 = 0x0000_0002;
    const PRINTER_STATUS_OFFLINE: u32 = 0x0000_0080;
    const PRINTER_STATUS_NOT_AVAILABLE: u32 = 0x0000_1000;
    const PRINTER_STATUS_USER_INTERVENTION: u32 = 0x0010_0000;

    let mut devices = Vec::new();
    let mut default_printer = String::new();

    unsafe {
        let mut needed: u32 = 0;
        let mut returned: u32 = 0;
        let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
        EnumPrintersW(flags, std::ptr::null(), 2, std::ptr::null_mut(), 0, &mut needed, &mut returned);

        if needed > 0 {
            let mut buf: Vec<u8> = vec![0u8; needed as usize];
            if EnumPrintersW(
                flags,
                std::ptr::null(),
                2,
                buf.as_mut_ptr(),
                needed,
                &mut needed,
                &mut returned,
            ) != 0
            {
                let info_slice = std::slice::from_raw_parts(
                    buf.as_ptr() as *const PRINTER_INFO_2W,
                    returned as usize,
                );
                for info in info_slice {
                    let name = wide_ptr_to_string(info.pPrinterName);
                    if name.is_empty() {
                        continue;
                    }
                    let port_name = wide_ptr_to_string(info.pPortName);
                    let is_offline = (info.Attributes & PRINTER_ATTRIBUTE_WORK_OFFLINE) != 0
                        || (info.Status
                            & (PRINTER_STATUS_OFFLINE
                                | PRINTER_STATUS_ERROR
                                | PRINTER_STATUS_NOT_AVAILABLE
                                | PRINTER_STATUS_USER_INTERVENTION))
                            != 0;
                    let is_thermal = is_thermal_printer_name(&name);
                    devices.push(PrinterDevice {
                        name,
                        port_name,
                        is_offline,
                        is_thermal,
                    });
                }
            }
        }

        let mut def_len: u32 = 0;
        GetDefaultPrinterW(std::ptr::null_mut(), &mut def_len);
        if def_len > 0 && def_len < 1024 {
            let mut def_buf = vec![0u16; def_len as usize];
            if GetDefaultPrinterW(def_buf.as_mut_ptr(), &mut def_len) != 0 {
                default_printer = wide_ptr_to_string(def_buf.as_ptr());
            }
        }
    }

    if default_printer.is_empty() {
        if let Some(first) = devices.first() {
            default_printer = first.name.clone();
        }
    }

    (devices, default_printer)
}

#[cfg(not(target_os = "windows"))]
pub fn get_windows_printers_detailed() -> (Vec<PrinterDevice>, String) {
    (Vec::new(), String::new())
}

pub async fn list_printers(State(state): State<SharedState>) -> impl IntoResponse {
    let is_desktop_windows = cfg!(target_os = "windows") && !state.is_server_mode;
    let current_host = if is_desktop_windows { get_host_name() } else { String::new() };

    let (devices, default_printer) = if is_desktop_windows {
        get_windows_printers_detailed()
    } else {
        (Vec::new(), String::new())
    };
    let system_printers: Vec<String> = devices.iter().map(|d| d.name.clone()).collect();

    let primary_print_host = crate::gdrive::get_setting(&state.db, PRINT_PRIMARY_HOST_KEY)
        .await
        .unwrap_or_default()
        .trim()
        .to_string();

    let is_this_primary_host = is_desktop_windows
        && !current_host.is_empty()
        && !primary_print_host.is_empty()
        && current_host.eq_ignore_ascii_case(&primary_print_host);

    let host_server_pref = if is_desktop_windows && !current_host.is_empty() {
        crate::gdrive::get_setting(&state.db, &host_server_enabled_key(&current_host))
            .await
            .unwrap_or_default()
    } else {
        String::new()
    };

    let host_saved_printer = if is_desktop_windows && !current_host.is_empty() {
        crate::gdrive::get_setting(&state.db, &host_printer_setting_key(&current_host))
            .await
            .unwrap_or_default()
    } else {
        String::new()
    };

    let global_saved_printer = crate::gdrive::get_setting(&state.db, "printer_name")
        .await
        .unwrap_or_default();

    let saved_printer = if !host_saved_printer.is_empty() {
        host_saved_printer
    } else {
        global_saved_printer
    };

    let saved_label_size = crate::gdrive::get_setting(&state.db, "printer_label_size")
        .await
        .unwrap_or_else(|| "30x20".to_string());

    let saved_stretch = crate::gdrive::get_setting(&state.db, "printer_barcode_stretch")
        .await
        .map(|v| v != "0")
        .unwrap_or(true);

    let ranked_thermals = rank_thermal_candidates(&devices, &saved_printer);
    let local_thermal = ranked_thermals.first().cloned();

    let saved_device_is_offline = devices
        .iter()
        .find(|d| d.name.eq_ignore_ascii_case(&saved_printer))
        .map(|d| d.is_offline)
        .unwrap_or(false);
    let best_is_online = local_thermal
        .as_ref()
        .and_then(|name| devices.iter().find(|d| d.name.eq_ignore_ascii_case(name)))
        .map(|d| !d.is_offline)
        .unwrap_or(false);

    // Smart auto-selection:
    // - If another machine is explicitly marked as "Эта касса с принтером", default to network queue.
    // - On the cashier/primary machine (or when unassigned & local thermal exists), default to best online thermal printer.
    let selected = if !is_desktop_windows {
        "easy_crm_network".to_string()
    } else if !primary_print_host.is_empty() && !is_this_primary_host {
        "easy_crm_network".to_string()
    } else if let Some(ref therm) = local_thermal {
        if !saved_printer.is_empty()
            && saved_printer != "easy_crm_network"
            && system_printers.iter().any(|p| p.eq_ignore_ascii_case(&saved_printer))
            && !is_virtual_or_office_printer(&saved_printer)
            && !(saved_device_is_offline && best_is_online)
        {
            saved_printer.clone()
        } else {
            therm.clone()
        }
    } else if !saved_printer.is_empty()
        && saved_printer != "easy_crm_network"
        && system_printers.iter().any(|p| p.eq_ignore_ascii_case(&saved_printer))
        && !is_virtual_or_office_printer(&saved_printer)
    {
        saved_printer.clone()
    } else {
        "easy_crm_network".to_string()
    };

    let is_print_server_enabled = if !primary_print_host.is_empty() {
        is_this_primary_host
    } else if host_server_pref == "false" {
        false
    } else {
        local_thermal.is_some()
    };

    Json(json!({
        "success": true,
        "printers": system_printers,
        "printers_detailed": devices,
        "default_printer": default_printer,
        "selected_printer": selected,
        "thermal_printer": local_thermal,
        "has_thermal_printer": local_thermal.is_some(),
        "host_name": current_host,
        "primary_print_host": primary_print_host,
        "is_this_primary_host": is_this_primary_host,
        "is_print_server_enabled": is_print_server_enabled,
        "native_print_worker": is_desktop_windows,
        "label_size": saved_label_size,
        "barcode_stretch": saved_stretch
    }))
}

#[cfg(target_os = "windows")]
fn print_image_file(printer: &str, file_path: &str, copies: i32, label_size: &str) -> Result<(), String> {
    let clean_printer = printer.replace('\'', "''");
    let clean_path = file_path.replace('\\', "/").replace('\'', "''");

    // Target dimensions in hundredths of an inch (1 inch = 25.4 mm)
    let (target_w, target_h) = match label_size {
        "40x25" => (157, 98),
        "58x30" => (228, 118),
        "58x40" => (228, 157),
        _ => (118, 79), // Default 30x20mm: 1.18" x 0.79"
    };

    let script = format!(
        r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
$doc = New-Object System.Drawing.Printing.PrintDocument
$pName = '{clean_printer}'
if (![string]::IsNullOrWhiteSpace($pName)) {{
    $doc.PrinterSettings.PrinterName = $pName
}}
$doc.PrinterSettings.Copies = {copies}

# Set exact PaperSize to match label dimensions and prevent feeding extra blank labels
$targetW = {target_w}
$targetH = {target_h}
$matchedSize = $null
foreach ($ps in $doc.PrinterSettings.PaperSizes) {{
    if ([Math]::Abs($ps.Width - $targetW) -le 10 -and [Math]::Abs($ps.Height - $targetH) -le 10) {{
        $matchedSize = $ps
        break
    }}
}}
if ($matchedSize -ne $null) {{
    $doc.DefaultPageSettings.PaperSize = $matchedSize
}} else {{
    $doc.DefaultPageSettings.PaperSize = New-Object System.Drawing.Printing.PaperSize("CRM_Label", $targetW, $targetH)
}}

$doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)
$doc.OriginAtMargins = $true

$img = [System.Drawing.Image]::FromFile('{clean_path}')
$doc.add_PrintPage({{
    param($sender, $ev)
    # NearestNeighbor keeps thermal barcode lines razor-sharp without grey anti-aliasing
    $ev.Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
    $ev.Graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
    $ev.Graphics.DrawImage($img, $ev.PageBounds)
    $ev.HasMorePages = $false
}})
$doc.Print()
$img.Dispose()
$doc.Dispose()
"#
    );

    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Не удалось запустить службу печати PowerShell: {}", e))?;

    if !output.status.success() {
        let err_text = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Ошибка драйвера принтера Windows: {}", err_text.trim()));
    }

    Ok(())
}

#[cfg(target_os = "windows")]
fn print_test_label(printer: &str, label_size: &str) -> Result<(), String> {
    let clean_printer = printer.replace('\'', "''");
    let script = format!(
        r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
$doc = New-Object System.Drawing.Printing.PrintDocument
$pName = '{clean_printer}'
if (![string]::IsNullOrWhiteSpace($pName)) {{
    $doc.PrinterSettings.PrinterName = $pName
}}
$doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)
$doc.add_PrintPage({{
    param($sender, $ev)
    $g = $ev.Graphics
    $g.Clear([System.Drawing.Color]::White)
    $fTitle = New-Object System.Drawing.Font('Arial', 12, [System.Drawing.FontStyle]::Bold)
    $fBody = New-Object System.Drawing.Font('Arial', 9, [System.Drawing.FontStyle]::Regular)
    $fSmall = New-Object System.Drawing.Font('Arial', 8, [System.Drawing.FontStyle]::Regular)
    $brush = [System.Drawing.Brushes]::Black
    $g.DrawString('Easy CRM - ТЕСТ ПРИНТЕРА', $fTitle, $brush, 8, 8)
    $g.DrawString('Принтер настроен и готов к работе!', $fBody, $brush, 8, 38)
    $g.DrawString('Размер: {label_size}', $fSmall, $brush, 8, 58)
    $g.DrawString((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $fSmall, $brush, 8, 76)
    $ev.HasMorePages = $false
}})
$doc.Print()
$doc.Dispose()
"#
    );

    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Не удалось запустить службу печати: {}", e))?;

    if !output.status.success() {
        let err_text = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Ошибка тестовой печати: {}", err_text.trim()));
    }

    Ok(())
}

async fn queue_network_print_job(
    state: &SharedState,
    payload: &PrintLabelRequest,
    copies: i32,
    is_test: bool,
) -> axum::response::Response {
    let target_station = payload.target_station.clone().unwrap_or_else(|| "cashier".into());
    let default_price = if is_test { 45000.0 } else { 0.0 };
    let price_num: f64 = match payload.price {
        Some(serde_json::Value::Number(ref n)) => n.as_f64().unwrap_or(default_price),
        Some(serde_json::Value::String(ref s)) => s.parse().unwrap_or(default_price),
        _ => default_price,
    };
    let decimal_price = rust_decimal::Decimal::from_f64_retain(price_num).unwrap_or_default();
    let bcode = payload
        .barcode
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(if is_test { "71803" } else { "" });
    let pname = payload
        .name
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(if is_test { "Чехол Samsung A27 книжка (Образец)" } else { "Товар" });

    let res = sqlx::query_scalar::<_, i32>(
        r#"
        INSERT INTO print_queue (target_station, barcode, product_name, price, label_size, count, tspl_raw, image_base64, status, sender_name)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
        RETURNING id
        "#,
    )
    .bind(&target_station)
    .bind(bcode)
    .bind(pname)
    .bind(decimal_price)
    .bind(payload.label_size.as_deref().unwrap_or("30x20"))
    .bind(copies)
    .bind(&payload.tspl_raw)
    .bind(&payload.image_base64)
    .bind(payload.sender_name.as_deref().unwrap_or("Сотрудник"))
    .fetch_one(&state.db)
    .await;

    match res {
        Ok(job_id) => {
            tracing::info!("Print job #{} queued for station '{}' successfully!", job_id, target_station);
            Json(json!({
                "success": true,
                "queued": true,
                "job_id": job_id,
                "message": "Задание печати отправлено на кассовый принтер (сетевая очередь Easy CRM)"
            }))
            .into_response()
        }
        Err(e) => {
            tracing::error!("Failed to queue print job: {}", e);
            Json(json!({
                "success": false,
                "message": format!("Ошибка добавления в сетевую очередь: {}", e)
            }))
            .into_response()
        }
    }
}

#[cfg(target_os = "windows")]
fn execute_local_label_print(
    target_printer: &str,
    payload: &PrintLabelRequest,
    copies: i32,
    is_test: bool,
) -> serde_json::Value {
    let from_queue = payload.from_queue.unwrap_or(false);
    let candidates = match resolve_thermal_printer_candidates(target_printer) {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "success": false,
                "message": e
            });
        }
    };

    let primary_candidate = candidates.first().cloned().unwrap_or_default();

    // 1. Direct RAW TSPL printing (Direct to hardware, NO Windows GDI, NO PowerShell)
    if let Some(ref tspl_b64) = payload.tspl_raw {
        use base64::prelude::*;
        let clean_tspl = if let Some(idx) = tspl_b64.find("base64,") {
            &tspl_b64[idx + 7..]
        } else {
            tspl_b64.as_str()
        }
        .trim();

        if !clean_tspl.is_empty() {
            if let Ok(raw_bytes) = BASE64_STANDARD.decode(clean_tspl) {
                let mut last_err = String::new();
                for cand in &candidates {
                    if is_virtual_or_office_printer(cand) {
                        continue;
                    }
                    match print_raw_bytes_to_device(cand, &raw_bytes) {
                        Ok(actual_printer) => {
                            tracing::info!(
                                "Label printed via Direct RAW TSPL to '{}' ({} bytes)",
                                actual_printer,
                                raw_bytes.len()
                            );
                            return json!({
                                "success": true,
                                "direct_raw": true,
                                "printed_to": actual_printer,
                                "message": format!("Этикетка отправлена на принтер '{}' (RAW TSPL)", actual_printer)
                            });
                        }
                        Err(e) => {
                            tracing::warn!("Direct RAW TSPL print failed on '{}': {}", cand, e);
                            last_err = e;
                        }
                    }
                }
                if from_queue && !last_err.is_empty() {
                    return json!({
                        "success": false,
                        "printed_to": primary_candidate,
                        "message": last_err
                    });
                }
            }
        }
    }

    if let Some(ref img_base64) = payload.image_base64 {
        let clean_b64 = if let Some(idx) = img_base64.find("base64,") {
            &img_base64[idx + 7..]
        } else {
            img_base64.as_str()
        }
        .trim();

        use base64::prelude::*;
        if !clean_b64.is_empty() {
            let image_bytes = match BASE64_STANDARD.decode(clean_b64) {
                Ok(b) => b,
                Err(e) => {
                    return json!({
                        "success": false,
                        "message": format!("Не удалось декодировать изображение этикетки: {}", e)
                    });
                }
            };

            let temp_path = std::env::temp_dir().join(format!(
                "easy_crm_label_{}_{}.png",
                chrono::Utc::now().timestamp(),
                chrono::Utc::now().timestamp_subsec_micros()
            ));

            if let Err(e) = std::fs::write(&temp_path, &image_bytes) {
                return json!({
                    "success": false,
                    "message": format!("Не удалось сохранить временный файл этикетки: {}", e)
                });
            }

            let label_size = payload.label_size.as_deref().unwrap_or("30x20");
            let img_copies = if is_test { 1 } else { copies };
            let mut last_err = String::new();
            let mut printed_ok = None;
            for cand in &candidates {
                if is_virtual_or_office_printer(cand) {
                    continue;
                }
                match print_image_file(cand, &temp_path.to_string_lossy(), img_copies, label_size) {
                    Ok(_) => {
                        printed_ok = Some(cand.clone());
                        break;
                    }
                    Err(err) => {
                        tracing::warn!("GDI image print failed on '{}': {}", cand, err);
                        last_err = err;
                    }
                }
            }
            let _ = std::fs::remove_file(&temp_path);

            return match printed_ok {
                Some(printer_used) => json!({
                    "success": true,
                    "printed_to": printer_used,
                    "message": "Этикетка успешно отправлена на принтер"
                }),
                None => json!({
                    "success": false,
                    "printed_to": primary_candidate,
                    "message": if last_err.is_empty() { "Нет доступного термопринтера для печати".to_string() } else { last_err }
                }),
            };
        }
    }

    let label_size = payload.label_size.as_deref().unwrap_or("30x20");
    let mut last_err = String::new();
    for cand in &candidates {
        if is_virtual_or_office_printer(cand) {
            continue;
        }
        match print_test_label(cand, label_size) {
            Ok(_) => {
                return json!({
                    "success": true,
                    "printed_to": cand,
                    "message": "Пробная этикетка отправлена на принтер"
                });
            }
            Err(e) => {
                last_err = e;
            }
        }
    }

    json!({
        "success": false,
        "printed_to": primary_candidate,
        "message": if last_err.is_empty() { "Целевой термопринтер не найден в Windows".to_string() } else { last_err }
    })
}

async fn should_route_to_network_queue(
    state: &SharedState,
    payload: &PrintLabelRequest,
    target_printer: &str,
) -> bool {
    if payload.from_queue.unwrap_or(false) {
        return false;
    }
    if target_printer == "easy_crm_network"
        || target_printer.starts_with("network:")
        || payload.is_network == Some(true)
    {
        return true;
    }

    let primary_host = crate::gdrive::get_setting(&state.db, PRINT_PRIMARY_HOST_KEY)
        .await
        .unwrap_or_default()
        .trim()
        .to_string();

    if state.is_server_mode || !cfg!(target_os = "windows") {
        // Cloud web mode: queue automatically when a primary host or online station exists and user didn't force browser mode
        if payload.is_network == Some(false) {
            return false;
        }
        if !primary_host.is_empty() {
            return true;
        }
        let has_online_station: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM print_stations WHERE is_thermal = TRUE AND last_seen >= CURRENT_TIMESTAMP - INTERVAL '60 seconds')"
        )
        .fetch_one(&state.db)
        .await
        .unwrap_or(false);
        return has_online_station;
    }

    // Desktop Windows mode:
    let current_host = get_host_name();
    let (devices, _) = get_windows_printers_detailed();
    let has_local_thermal = devices.iter().any(|d| d.is_thermal);
    let target_is_local = !target_printer.is_empty()
        && devices.iter().any(|d| d.name.eq_ignore_ascii_case(target_printer));

    // If another PC is configured as the designated cashier print station and caller didn't pick a local printer on this PC
    if !primary_host.is_empty()
        && !primary_host.eq_ignore_ascii_case(&current_host)
        && !target_is_local
    {
        return true;
    }

    // If this PC has no local thermal printer at all and didn't explicitly pick a valid local device
    if !has_local_thermal && !target_is_local {
        return true;
    }

    false
}

async fn resolve_request_target_printer(state: &SharedState, payload: &PrintLabelRequest) -> String {
    if let Some(explicit) = payload
        .printer_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return explicit.to_string();
    }

    if cfg!(target_os = "windows") && !state.is_server_mode {
        let host = get_host_name();
        if let Some(host_saved) = crate::gdrive::get_setting(&state.db, &host_printer_setting_key(&host)).await {
            if !host_saved.trim().is_empty() {
                return host_saved;
            }
        }
    }

    crate::gdrive::get_setting(&state.db, "printer_name")
        .await
        .unwrap_or_default()
}

async fn handle_label_print_request(
    state: SharedState,
    payload: PrintLabelRequest,
    is_test: bool,
) -> axum::response::Response {
    let copies = payload.count.unwrap_or(1).clamp(1, 999);
    let target_printer = resolve_request_target_printer(&state, &payload).await;

    if should_route_to_network_queue(&state, &payload, &target_printer).await {
        return queue_network_print_job(&state, &payload, copies, is_test).await;
    }

    #[cfg(target_os = "windows")]
    {
        let print_copies = if is_test { 1 } else { copies };
        let res = tokio::task::spawn_blocking(move || {
            execute_local_label_print(&target_printer, &payload, print_copies, is_test)
        })
        .await
        .unwrap_or_else(|e| json!({ "success": false, "message": format!("Ошибка потока печати: {}", e) }));
        Json(res).into_response()
    }

    #[cfg(not(target_os = "windows"))]
    {
        let msg = if is_test {
            "Облачный режим (печать через браузер)"
        } else {
            "Печать через встроенный просмотр браузера"
        };
        Json(json!({
            "success": true,
            "use_browser_print": true,
            "message": msg
        }))
        .into_response()
    }
}

pub async fn print_receipt(
    State(state): State<SharedState>,
    Json(payload): Json<PrintLabelRequest>,
) -> impl IntoResponse {
    handle_label_print_request(state, payload, false).await
}

pub async fn test_print(
    State(state): State<SharedState>,
    Json(payload): Json<PrintLabelRequest>,
) -> impl IntoResponse {
    handle_label_print_request(state, payload, true).await
}

#[derive(Debug, Deserialize)]
pub struct QueuePollQuery {
    pub target: Option<String>,
    pub printer: Option<String>,
    pub host: Option<String>,
    pub ver: Option<String>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct PrintQueueItem {
    pub id: i32,
    pub target_station: Option<String>,
    pub barcode: String,
    pub product_name: Option<String>,
    pub price: Option<rust_decimal::Decimal>,
    pub label_size: Option<String>,
    pub count: Option<i32>,
    pub tspl_raw: Option<String>,
    pub image_base64: Option<String>,
    pub sender_name: Option<String>,
}

async fn upsert_print_station(
    db: &sqlx::PgPool,
    target: &str,
    printer_name: &str,
    host_name: &str,
    app_version: &str,
    is_thermal: bool,
) {
    let host_part = if host_name.trim().is_empty() { "cashier" } else { host_name.trim() };
    let station_key = format!("{}::{}", host_part, printer_name.trim());
    let safe_key: String = station_key.chars().take(64).collect();
    let _ = sqlx::query(
        r#"
        INSERT INTO print_stations (station_key, target_station, printer_name, host_name, app_version, is_thermal, last_seen)
        VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
        ON CONFLICT (station_key) DO UPDATE SET
            target_station = EXCLUDED.target_station,
            printer_name = EXCLUDED.printer_name,
            host_name = EXCLUDED.host_name,
            app_version = EXCLUDED.app_version,
            is_thermal = EXCLUDED.is_thermal,
            last_seen = CURRENT_TIMESTAMP
        "#,
    )
    .bind(&safe_key)
    .bind(target)
    .bind(printer_name.trim())
    .bind(host_part)
    .bind(app_version.trim())
    .bind(is_thermal)
    .execute(db)
    .await;
}

async fn claim_pending_print_jobs(db: &sqlx::PgPool, target: &str) -> Vec<PrintQueueItem> {
    // Reclaim any stalled 'processing' jobs older than 25 seconds back to 'pending'
    let _ = sqlx::query(
        "UPDATE print_queue SET status = 'pending', printed_at = NULL WHERE target_station = $1 AND status = 'processing' AND printed_at < CURRENT_TIMESTAMP - INTERVAL '25 seconds'"
    )
    .bind(target)
    .execute(db)
    .await;

    // Atomically claim pending jobs so multiple tabs/windows never double-print the same label
    sqlx::query_as::<_, PrintQueueItem>(
        r#"
        WITH next_jobs AS (
            SELECT id
            FROM print_queue
            WHERE target_station = $1 AND status = 'pending'
            ORDER BY id ASC
            LIMIT 5
            FOR UPDATE SKIP LOCKED
        )
        UPDATE print_queue q
        SET status = 'processing', printed_at = CURRENT_TIMESTAMP
        FROM next_jobs
        WHERE q.id = next_jobs.id
        RETURNING q.id, q.target_station, q.barcode, q.product_name, q.price, q.label_size, q.count, q.tspl_raw, q.image_base64, q.sender_name
        "#,
    )
    .bind(target)
    .fetch_all(db)
    .await
    .unwrap_or_default()
}

async fn complete_print_queue_job(
    db: &sqlx::PgPool,
    job_id: i32,
    err_msg: Option<&str>,
    executed_by: &str,
    executed_printer: &str,
) {
    let clean_err = err_msg.map(str::trim).filter(|s| !s.is_empty());
    let status = if clean_err.is_some() { "failed" } else { "printed" };
    let _ = sqlx::query(
        r#"
        UPDATE print_queue
        SET status = $1,
            printed_at = CURRENT_TIMESTAMP,
            executed_by = COALESCE(NULLIF($2, ''), executed_by),
            executed_printer = COALESCE(NULLIF($3, ''), executed_printer),
            error_message = COALESCE($4, '')
        WHERE id = $5
        "#,
    )
    .bind(status)
    .bind(executed_by)
    .bind(executed_printer)
    .bind(clean_err.unwrap_or(""))
    .bind(job_id)
    .execute(db)
    .await;
}

pub async fn get_pending_queue(
    State(state): State<SharedState>,
    Query(params): Query<QueuePollQuery>,
) -> impl IntoResponse {
    let target = params.target.unwrap_or_else(|| "cashier".into());
    let printer_param = params.printer.as_deref().unwrap_or("").trim();
    let host_param = params.host.as_deref().unwrap_or("").trim();
    let ver_param = params.ver.as_deref().unwrap_or("").trim();

    let caller_is_verified_thermal = !printer_param.is_empty() && is_thermal_printer_name(printer_param);
    if !printer_param.is_empty() && !caller_is_verified_thermal {
        // Explicit non-thermal printer MUST NEVER consume cashier thermal jobs
        return Json(json!({
            "success": true,
            "jobs": [],
            "rejected": "non_thermal_printer"
        }));
    }

    // If a primary cashier host is configured, reject polling from any other machine
    let primary_host = crate::gdrive::get_setting(&state.db, PRINT_PRIMARY_HOST_KEY)
        .await
        .unwrap_or_default()
        .trim()
        .to_string();
    if !primary_host.is_empty() && !host_param.eq_ignore_ascii_case(&primary_host) {
        return Json(json!({
            "success": true,
            "jobs": [],
            "rejected": "not_primary_host",
            "primary_print_host": primary_host
        }));
    }

    if caller_is_verified_thermal {
        upsert_print_station(&state.db, &target, printer_param, host_param, ver_param, true).await;
    } else {
        // Legacy client (e.g. un-updated v3.15) polling without ?printer=...
        // If a verified v3.19+ thermal cashier station is active right now, prevent old v3.15 laptops from stealing jobs!
        let has_verified_active: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM print_stations WHERE target_station = $1 AND is_thermal = TRUE AND last_seen >= CURRENT_TIMESTAMP - INTERVAL '20 seconds')"
        )
        .bind(&target)
        .fetch_one(&state.db)
        .await
        .unwrap_or(false);

        if has_verified_active {
            return Json(json!({
                "success": true,
                "jobs": []
            }));
        }
    }

    let items = claim_pending_print_jobs(&state.db, &target).await;

    Json(json!({
        "success": true,
        "jobs": items
    }))
}

#[derive(Debug, Deserialize)]
pub struct MarkQueueDoneRequest {
    pub id: i32,
    pub error: Option<String>,
    pub executed_by: Option<String>,
    pub executed_printer: Option<String>,
}

pub async fn mark_queue_done(
    State(state): State<SharedState>,
    Json(payload): Json<MarkQueueDoneRequest>,
) -> impl IntoResponse {
    complete_print_queue_job(
        &state.db,
        payload.id,
        payload.error.as_deref(),
        payload.executed_by.as_deref().unwrap_or(""),
        payload.executed_printer.as_deref().unwrap_or(""),
    )
    .await;

    Json(json!({ "success": true }))
}

#[derive(Debug, Serialize, sqlx::FromRow)]
struct PrintStationRow {
    pub station_key: String,
    pub target_station: String,
    pub printer_name: String,
    pub host_name: Option<String>,
    pub app_version: Option<String>,
    pub last_seen: chrono::NaiveDateTime,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
struct PrintQueueStatusRow {
    pub id: i32,
    pub barcode: String,
    pub product_name: Option<String>,
    pub count: Option<i32>,
    pub status: Option<String>,
    pub sender_name: Option<String>,
    pub executed_by: Option<String>,
    pub executed_printer: Option<String>,
    pub error_message: Option<String>,
    pub created_at: Option<chrono::NaiveDateTime>,
    pub printed_at: Option<chrono::NaiveDateTime>,
}

pub async fn get_queue_status(State(state): State<SharedState>) -> impl IntoResponse {
    let primary_print_host = crate::gdrive::get_setting(&state.db, PRINT_PRIMARY_HOST_KEY)
        .await
        .unwrap_or_default()
        .trim()
        .to_string();

    let stations = sqlx::query_as::<_, PrintStationRow>(
        r#"
        SELECT station_key, target_station, printer_name, host_name, app_version, last_seen
        FROM print_stations
        WHERE is_thermal = TRUE AND last_seen >= CURRENT_TIMESTAMP - INTERVAL '30 seconds'
        ORDER BY (CASE WHEN LOWER(COALESCE(host_name, '')) = LOWER($1) THEN 0 ELSE 1 END), last_seen DESC
        "#
    )
    .bind(&primary_print_host)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let primary_host_online_no_printer: bool = if !primary_print_host.is_empty() && stations.is_empty() {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM print_stations WHERE LOWER(COALESCE(host_name, '')) = LOWER($1) AND is_thermal = FALSE AND last_seen >= CURRENT_TIMESTAMP - INTERVAL '30 seconds')"
        )
        .bind(&primary_print_host)
        .fetch_one(&state.db)
        .await
        .unwrap_or(false)
    } else {
        false
    };

    let pending_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM print_queue WHERE status IN ('pending', 'processing')"
    )
    .fetch_one(&state.db)
    .await
    .unwrap_or(0);

    let failed_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM print_queue WHERE status = 'failed' AND created_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours'"
    )
    .fetch_one(&state.db)
    .await
    .unwrap_or(0);

    let recent_jobs = sqlx::query_as::<_, PrintQueueStatusRow>(
        r#"
        SELECT id, barcode, product_name, count, status, sender_name, executed_by, executed_printer, error_message, created_at, printed_at
        FROM print_queue
        ORDER BY id DESC
        LIMIT 8
        "#
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    Json(json!({
        "success": true,
        "primary_print_host": primary_print_host,
        "primary_host_online_no_printer": primary_host_online_no_printer,
        "pending_count": pending_count,
        "failed_count": failed_count,
        "stations": stations,
        "recent_jobs": recent_jobs
    }))
}

#[derive(Debug, Deserialize)]
pub struct RetryQueueRequest {
    pub id: i32,
}

pub async fn retry_queue_job(
    State(state): State<SharedState>,
    Json(payload): Json<RetryQueueRequest>,
) -> impl IntoResponse {
    let res = sqlx::query(
        "UPDATE print_queue SET status = 'pending', error_message = '', printed_at = NULL WHERE id = $1"
    )
    .bind(payload.id)
    .execute(&state.db)
    .await;

    match res {
        Ok(_) => Json(json!({ "success": true, "message": "Задание повторно отправлено в очередь" })),
        Err(e) => Json(json!({ "success": false, "message": format!("Ошибка: {}", e) })),
    }
}

/// Native background print worker embedded inside Easy CRM Windows Desktop.
/// Runs independently of the UI tab/window state so remote print jobs succeed even when minimized
/// or on the login screen, strictly honoring `print_primary_host` when set.
pub fn spawn_background_print_worker(state: SharedState) {
    if !cfg!(target_os = "windows") || state.is_server_mode {
        return;
    }

    tokio::spawn(async move {
        let host_name = get_host_name();
        #[allow(unused_variables)]
        let app_ver = state.version.split_whitespace().next().unwrap_or("3.21").to_string();
        tracing::info!("🖨️ Native background print worker started on host '{}'", host_name);

        loop {
            tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
            #[cfg(target_os = "windows")]
            {
                let primary_host = crate::gdrive::get_setting(&state.db, PRINT_PRIMARY_HOST_KEY)
                    .await
                    .unwrap_or_default()
                    .trim()
                    .to_string();

                let explicit_pref = crate::gdrive::get_setting(&state.db, &host_printer_setting_key(&host_name))
                    .await
                    .unwrap_or_default();
                let server_toggle = crate::gdrive::get_setting(&state.db, &host_server_enabled_key(&host_name))
                    .await
                    .unwrap_or_default();

                let devices = tokio::task::spawn_blocking(|| get_windows_printers_detailed().0)
                    .await
                    .unwrap_or_default();
                let ranked = rank_thermal_candidates(&devices, &explicit_pref);
                let best_printer = ranked.first().cloned();

                let is_designated_host = !primary_host.is_empty() && host_name.eq_ignore_ascii_case(&primary_host);
                let is_eligible = if !primary_host.is_empty() {
                    is_designated_host
                } else {
                    server_toggle != "false" && best_printer.is_some()
                };

                if !is_eligible {
                    continue;
                }

                let Some(printer_name) = best_printer else {
                    if is_designated_host {
                        upsert_print_station(&state.db, "cashier", "USB-термопринтер не найден", &host_name, &app_ver, false).await;
                    }
                    continue;
                };

                upsert_print_station(&state.db, "cashier", &printer_name, &host_name, &app_ver, true).await;

                let jobs = claim_pending_print_jobs(&state.db, "cashier").await;
                for job in jobs {
                    let target_printer = printer_name.clone();
                    let copies = job.count.unwrap_or(1).clamp(1, 999);
                    let req = PrintLabelRequest {
                        barcode: Some(job.barcode.clone()),
                        name: job.product_name.clone(),
                        price: job.price.map(|p| serde_json::Value::String(p.to_string())),
                        count: Some(copies),
                        label_size: job.label_size.clone(),
                        printer_name: Some(target_printer.clone()),
                        barcode_stretch: Some(true),
                        image_base64: job.image_base64.clone(),
                        tspl_raw: job.tspl_raw.clone(),
                        receipt_id: None,
                        target_station: job.target_station.clone(),
                        is_network: Some(false),
                        sender_name: job.sender_name.clone(),
                        from_queue: Some(true),
                    };

                    let res = tokio::task::spawn_blocking(move || {
                        execute_local_label_print(&target_printer, &req, copies, false)
                    })
                    .await
                    .unwrap_or_else(|e| json!({ "success": false, "message": format!("Ошибка потока печати: {}", e) }));

                    let ok = res["success"].as_bool().unwrap_or(false);
                    let used_printer = res["printed_to"].as_str().unwrap_or(&printer_name);
                    let err_opt = if ok {
                        None
                    } else {
                        Some(res["message"].as_str().unwrap_or("Ошибка печати"))
                    };

                    complete_print_queue_job(&state.db, job.id, err_opt, &host_name, used_printer).await;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rank_prefers_online_usb_printer_over_offline_copy() {
        let devices = vec![
            PrinterDevice {
                name: "Xprinter XP-Q371U".into(),
                port_name: "USB001".into(),
                is_offline: true,
                is_thermal: true,
            },
            PrinterDevice {
                name: "Xprinter XP-Q371U (копия 1)".into(),
                port_name: "USB002".into(),
                is_offline: false,
                is_thermal: true,
            },
            PrinterDevice {
                name: "Microsoft Print to PDF".into(),
                port_name: "PORTPROMPT:".into(),
                is_offline: false,
                is_thermal: false,
            },
        ];

        let ranked = rank_thermal_candidates(&devices, "Xprinter XP-Q371U");
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0], "Xprinter XP-Q371U (копия 1)");
        assert_eq!(ranked[1], "Xprinter XP-Q371U");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn enum_printers_w_returns_valid_utf8_on_windows() {
        let (devices, _def) = get_windows_printers_detailed();
        assert!(!devices.is_empty(), "Expected at least default Windows virtual printers");
        for d in &devices {
            assert!(!d.name.contains('\u{FFFD}'), "Printer name corrupted: {}", d.name);
        }
    }
}
