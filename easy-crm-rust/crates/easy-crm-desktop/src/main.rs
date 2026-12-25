#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::mpsc::sync_channel;
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    platform::windows::{IconExtWindows, WindowBuilderExtWindows, WindowExtWindows},
    window::{Icon, WindowBuilder},
};
use wry::WebViewBuilder;

// Embedded Web Frontend Assets
static INDEX_HTML: &[u8] = include_bytes!("../../../../templates/index.html");
static STYLE_CSS: &[u8] = include_bytes!("../../../../static/css/style.css");
static APP_JS: &[u8] = include_bytes!("../../../../static/js/app.js");
static APEXCHARTS_JS: &[u8] = include_bytes!("../../../../static/js/apexcharts.min.js");
static CHART_JS: &[u8] = include_bytes!("../../../../static/js/chart.min.js");
static HTML5_QRCODE_JS: &[u8] = include_bytes!("../../../../static/js/html5-qrcode.min.js");
static JSBARCODE_JS: &[u8] = include_bytes!("../../../../static/js/JsBarcode.all.min.js");
static QRCODE_JS: &[u8] = include_bytes!("../../../../static/js/qrcode.min.js");
static ICON_PNG: &[u8] = include_bytes!("../icon.png");
static APP_ICO: &[u8] = include_bytes!("../app.ico");

fn extract_assets() -> (PathBuf, PathBuf, PathBuf) {
    let base = std::env::temp_dir().join("easy-crm-assets-v323");
    let tpl_dir = base.join("templates");
    let css_dir = base.join("static").join("css");
    let js_dir = base.join("static").join("js");
    let img_dir = base.join("static").join("img");

    let _ = std::fs::create_dir_all(&tpl_dir);
    let _ = std::fs::create_dir_all(&css_dir);
    let _ = std::fs::create_dir_all(&js_dir);
    let _ = std::fs::create_dir_all(&img_dir);

    let ico_path = base.join("app.ico");
    let _ = std::fs::write(&ico_path, APP_ICO);
    let _ = std::fs::write(tpl_dir.join("index.html"), INDEX_HTML);
    let _ = std::fs::write(css_dir.join("style.css"), STYLE_CSS);
    let _ = std::fs::write(js_dir.join("app.js"), APP_JS);
    let _ = std::fs::write(js_dir.join("apexcharts.min.js"), APEXCHARTS_JS);
    let _ = std::fs::write(js_dir.join("chart.min.js"), CHART_JS);
    let _ = std::fs::write(js_dir.join("html5-qrcode.min.js"), HTML5_QRCODE_JS);
    let _ = std::fs::write(js_dir.join("JsBarcode.all.min.js"), JSBARCODE_JS);
    let _ = std::fs::write(js_dir.join("qrcode.min.js"), QRCODE_JS);
    let _ = std::fs::write(img_dir.join("icon.png"), ICON_PNG);
    let _ = std::fs::write(img_dir.join("favicon.ico"), APP_ICO);

    (tpl_dir, base.join("static"), ico_path)
}

#[cfg(target_os = "windows")]
fn init_windows_app_id() {
    #[link(name = "shell32")]
    extern "system" {
        fn SetCurrentProcessExplicitAppUserModelID(AppID: *const u16) -> i32;
    }
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = std::ffi::OsStr::new("alomobile.easycrm.terminal")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    }
}

#[cfg(target_os = "windows")]
fn ensure_single_instance_or_focus() -> bool {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(
            lpMutexAttributes: *const std::ffi::c_void,
            bInitialOwner: i32,
            lpName: *const u16,
        ) -> *mut std::ffi::c_void;
        fn GetLastError() -> u32;
    }
    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(lpClassName: *const u16, lpWindowName: *const u16) -> *mut std::ffi::c_void;
        fn ShowWindow(hWnd: *mut std::ffi::c_void, nCmdShow: i32) -> i32;
        fn SetForegroundWindow(hWnd: *mut std::ffi::c_void) -> i32;
    }

    const ERROR_ALREADY_EXISTS: u32 = 183;
    const SW_RESTORE: i32 = 9;

    let mutex_name: Vec<u16> = std::ffi::OsStr::new("Local\\EasyCRM_Desktop_SingleInstance_v3")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 1, mutex_name.as_ptr());
        if !handle.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
            let win_title: Vec<u16> = std::ffi::OsStr::new("Easy CRM")
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let hwnd = FindWindowW(std::ptr::null(), win_title.as_ptr());
            if !hwnd.is_null() {
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
            // Keep mutex handle leaked intentionally if continuing; here we exit cleanly.
            return false;
        }
        // Keep handle alive for process lifetime by leaking it intentionally
        let _ = handle;
    }
    true
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().any(|a| a == "--mcp") {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?;
        let db_url = std::env::var("DATABASE_URL").unwrap_or_else(|_| {
            "postgres://easy_crm_user:CHANGE_ME_DB_PASSWORD@89.124.92.53:5432/easy_crm".into()
        });
        rt.block_on(easy_crm_server::mcp::run_stdio_server_from_url(&db_url))?;
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        init_windows_app_id();
        if !ensure_single_instance_or_focus() {
            return Ok(());
        }
    }

    // 1. Prepare assets in local temp directory
    let (tpl_dir, static_dir, ico_path) = extract_assets();

    // 2. Spawn embedded Axum server on localhost in background thread
    let (port_tx, port_rx) = sync_channel(1);
    let tpl_str = tpl_dir.to_string_lossy().to_string();
    let static_str = static_dir.to_string_lossy().to_string();

    std::thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
        {
            Ok(r) => r,
            Err(e) => {
                eprintln!("Failed to create Tokio runtime: {}", e);
                return;
            }
        };

        rt.block_on(async move {
            let db_url = std::env::var("DATABASE_URL").unwrap_or_else(|_| {
                "postgres://easy_crm_user:CHANGE_ME_DB_PASSWORD@89.124.92.53:5432/easy_crm".into()
            });

            // Bind to dynamic free local port
            let addr = SocketAddr::from(([127, 0, 0, 1], 0));
            let listener = match tokio::net::TcpListener::bind(addr).await {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("Failed to bind local listener: {}", e);
                    return;
                }
            };

            let port = listener.local_addr().unwrap().port();
            let _ = port_tx.send(port);

            if let Err(e) = easy_crm_server::run_server(
                &db_url,
                listener,
                tpl_str,
                static_str,
                "3.23 (Rust Desktop Native)".into(),
            )
            .await
            {
                eprintln!("Server error: {}", e);
            }
        });
    });

    let port = port_rx
        .recv()
        .map_err(|e| format!("Failed to receive local server port: {}", e))?;

    // Brief wait for local socket to accept connections
    std::thread::sleep(std::time::Duration::from_millis(80));

    // 3. Create Desktop Native Window with Application Icon
    let event_loop = EventLoop::new();

    let icon_res = Icon::from_resource(1, None)
        .or_else(|_| Icon::from_path(&ico_path, None))
        .ok();

    let mut window_builder = WindowBuilder::new()
        .with_title("Easy CRM")
        .with_inner_size(LogicalSize::new(1366.0, 850.0))
        .with_min_inner_size(LogicalSize::new(1024.0, 600.0))
        .with_maximized(true)
        .with_resizable(true);

    if let Some(ref ico) = icon_res {
        window_builder = window_builder
            .with_window_icon(Some(ico.clone()))
            .with_taskbar_icon(Some(ico.clone()));
    }

    let window = window_builder.build(&event_loop)?;

    if let Some(ref ico) = icon_res {
        window.set_window_icon(Some(ico.clone()));
        window.set_taskbar_icon(Some(ico.clone()));
    }

    #[cfg(target_os = "windows")]
    unsafe {
        let hwnd = window.hwnd() as *mut std::ffi::c_void;
        #[link(name = "user32")]
        extern "system" {
            fn SendMessageW(hWnd: *mut std::ffi::c_void, Msg: u32, wParam: usize, lParam: isize) -> isize;
            fn SetClassLongPtrW(hWnd: *mut std::ffi::c_void, nIndex: i32, dwNewLong: isize) -> isize;
            fn LoadImageW(
                hInst: *mut std::ffi::c_void,
                name: *const u16,
                r#type: u32,
                cx: i32,
                cy: i32,
                fuLoad: u32,
            ) -> *mut std::ffi::c_void;
            fn GetSystemMetrics(nIndex: i32) -> i32;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetModuleHandleW(lpModuleName: *const u16) -> *mut std::ffi::c_void;
        }

        let hinst = GetModuleHandleW(std::ptr::null());
        let sm_cx = GetSystemMetrics(49 /* SM_CXSMICON */);
        let sm_cy = GetSystemMetrics(50 /* SM_CYSMICON */);
        let lg_cx = GetSystemMetrics(11 /* SM_CXICON */);
        let lg_cy = GetSystemMetrics(12 /* SM_CYICON */);

        let hicon_sm = LoadImageW(hinst, 1 as *const u16, 1 /* IMAGE_ICON */, sm_cx, sm_cy, 0);
        let hicon_lg = LoadImageW(hinst, 1 as *const u16, 1 /* IMAGE_ICON */, lg_cx, lg_cy, 0);

        if !hicon_sm.is_null() {
            SendMessageW(hwnd, 0x0080 /* WM_SETICON */, 0 /* ICON_SMALL */, hicon_sm as isize);
            SetClassLongPtrW(hwnd, -34 /* GCLP_HICONSM */, hicon_sm as isize);
        }
        if !hicon_lg.is_null() {
            SendMessageW(hwnd, 0x0080 /* WM_SETICON */, 1 /* ICON_BIG */, hicon_lg as isize);
            SetClassLongPtrW(hwnd, -14 /* GCLP_HICON */, hicon_lg as isize);
        }
    }

    let local_url = format!("http://127.0.0.1:{}", port);

    let _webview = WebViewBuilder::new(&window)
        .with_url(&local_url)
        .with_devtools(true)
        .with_clipboard(true)
        .with_background_color((15, 23, 42, 255)) // #0f172a dark slate theme
        .build()?;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        if let Event::WindowEvent {
            event: WindowEvent::CloseRequested,
            ..
        } = event
        {
            *control_flow = ControlFlow::Exit;
            std::process::exit(0);
        }
    });
}
