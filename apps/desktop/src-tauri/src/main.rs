#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bounds;
mod downloads;
mod routing;

use bounds::{
  clamp_bounds_to_monitors, load_state, save_state_atomic, update_persisted_theme, MonitorWorkArea,
  WindowState,
};
use downloads::DownloadTracker;
use routing::{is_allowed_external_url, is_audit_report_url, is_local_app_url, probe_health};
use std::fs;
use std::io::Read;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{
  menu::{Menu, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID},
  webview::{DownloadEvent, NewWindowResponse},
  window::Color,
  LogicalPosition, LogicalSize, Manager, RunEvent, Theme, WebviewUrl, WebviewWindowBuilder,
  WindowEvent,
};

const PREFERRED_PORT: u16 = 17420;
const DOCS_URL: &str = "https://github.com/hxddh/storage-agent-workbench#readme";
const ISSUES_URL: &str = "https://github.com/hxddh/storage-agent-workbench/issues";

const DARK_BG: Color = Color(6, 7, 10, 255);
const LIGHT_BG: Color = Color(238, 241, 246, 255);

struct AppState {
  sidecar: Mutex<Option<Child>>,
  sidecar_port: Arc<AtomicU16>,
  boot_error: Mutex<Option<String>>,
  restarting: Mutex<bool>,
  downloads: Arc<Mutex<DownloadTracker>>,
}

#[tauri::command]
fn get_boot_error(state: tauri::State<'_, AppState>) -> Option<String> {
  state.boot_error.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
fn retry_sidecar(app: tauri::AppHandle) {
  spawn_sidecar_async(app);
}

#[tauri::command]
fn is_window_fullscreen(app: tauri::AppHandle) -> bool {
  app
    .get_webview_window("main")
    .and_then(|w| w.is_fullscreen().ok())
    .unwrap_or(false)
}

fn apply_window_theme(win: &tauri::WebviewWindow, dark: bool) {
  let _ = win.set_theme(Some(if dark { Theme::Dark } else { Theme::Light }));
  let _ = win.set_background_color(Some(if dark { DARK_BG } else { LIGHT_BG }));
}

#[tauri::command]
fn set_window_theme(app: tauri::AppHandle, dark: bool) {
  if let Some(win) = app.get_webview_window("main") {
    apply_window_theme(&win, dark);
  }
  if let Some(path) = window_state_path() {
    update_persisted_theme(&path, dark);
  }
}

#[tauri::command]
fn print_window(app: tauri::AppHandle) -> Result<(), String> {
  if let Some(win) = focused_or_main_window(&app) {
    win.print().map_err(|e| e.to_string())
  } else {
    Err("No active window".to_string())
  }
}

#[tauri::command]
fn reveal_in_finder(
  app: tauri::AppHandle,
  state: tauri::State<'_, AppState>,
  path: String,
) -> Result<(), String> {
  let candidate = PathBuf::from(&path);
  let downloads_dir = preferred_downloads_dir(&app);
  let allowed = state
    .downloads
    .lock()
    .map(|tracker| tracker.is_revealable_path(&candidate, downloads_dir.as_deref()))
    .unwrap_or(false);
  if !allowed {
    return Err("Path is not a verified downloaded file".to_string());
  }

  #[cfg(target_os = "macos")]
  {
    Command::new("open")
      .arg("-R")
      .arg(&candidate)
      .spawn()
      .map_err(|e| e.to_string())?;
  }
  #[cfg(target_os = "windows")]
  {
    Command::new("explorer")
      .arg(format!("/select,{}", candidate.display()))
      .spawn()
      .map_err(|e| e.to_string())?;
  }
  #[cfg(all(unix, not(target_os = "macos")))]
  {
    let target = candidate.parent().unwrap_or(candidate.as_path());
    Command::new("xdg-open")
      .arg(target)
      .spawn()
      .map_err(|e| e.to_string())?;
  }
  Ok(())
}

fn open_external_url(url: &str) {
  if !is_allowed_external_url(url) {
    return;
  }
  #[cfg(target_os = "macos")]
  let _ = Command::new("open").arg(url).spawn();
  #[cfg(target_os = "windows")]
  let _ = Command::new("rundll32")
    .args(["url.dll,FileProtocolHandler", url])
    .spawn();
  #[cfg(all(unix, not(target_os = "macos")))]
  let _ = Command::new("xdg-open").arg(url).spawn();
}

fn preferred_downloads_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
  app.path().download_dir().ok().or_else(|| {
    std::env::var_os("HOME")
      .or_else(|| std::env::var_os("USERPROFILE"))
      .map(|h| PathBuf::from(h).join("Downloads"))
  })
}

fn focused_or_main_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
  if let Some(report) = app
    .get_webview_window("audit-report")
    .filter(|r| r.is_focused().unwrap_or(false))
  {
    return Some(report);
  }
  app.get_webview_window("main")
}

fn window_state_path() -> Option<PathBuf> {
  let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
  Some(PathBuf::from(home).join(".storage-agent").join("window-state.json"))
}

fn restore_window_bounds_and_theme(win: &tauri::WebviewWindow) {
  let state = window_state_path().and_then(|p| load_state(&p));
  let dark = state.as_ref().and_then(|s| s.dark).unwrap_or(true);
  apply_window_theme(win, dark);

  let Some(state) = state else {
    let _ = win.center();
    return;
  };

  let scale = win.scale_factor().unwrap_or(1.0);
  let monitors: Vec<MonitorWorkArea> = win
    .available_monitors()
    .ok()
    .map(|ms| {
      ms.into_iter()
        .map(|m| {
          let s = m.scale_factor();
          let wa = m.work_area();
          MonitorWorkArea {
            x: f64::from(wa.position.x) / s,
            y: f64::from(wa.position.y) / s,
            width: f64::from(wa.size.width) / s,
            height: f64::from(wa.size.height) / s,
          }
        })
        .collect()
    })
    .unwrap_or_default();

  if let Some(clamped) = clamp_bounds_to_monitors(&state, &monitors, scale) {
    let _ = win.set_size(LogicalSize::new(clamped.width, clamped.height));
    if let (Some(x), Some(y)) = (clamped.x, clamped.y) {
      let _ = win.set_position(LogicalPosition::new(x, y));
    } else {
      let _ = win.center();
    }
  } else {
    let _ = win.center();
  }
}

fn save_window_bounds(win: &tauri::WebviewWindow) {
  if win.is_fullscreen().unwrap_or(false) || win.is_minimized().unwrap_or(false) {
    return;
  }
  let Ok(scale) = win.scale_factor() else {
    return;
  };
  let Ok(phys_size) = win.inner_size() else {
    return;
  };
  let Ok(phys_pos) = win.outer_position() else {
    return;
  };
  let size = phys_size.to_logical::<f64>(scale);
  let pos = phys_pos.to_logical::<f64>(scale);
  if size.width < 640.0 || size.height < 480.0 {
    return;
  }
  let Some(path) = window_state_path() else {
    return;
  };
  let existing_dark = load_state(&path).and_then(|s| s.dark);
  let next = WindowState {
    logical_width: Some(size.width.round()),
    logical_height: Some(size.height.round()),
    logical_x: Some(pos.x.round()),
    logical_y: Some(pos.y.round()),
    dark: existing_dark,
    ..Default::default()
  };
  let _ = save_state_atomic(&path, &next);
}

fn pick_preferred_port() -> u16 {
  if let Ok(addr) = TcpListener::bind(("127.0.0.1", PREFERRED_PORT)).and_then(|l| l.local_addr()) {
    return addr.port();
  }
  TcpListener::bind("127.0.0.1:0")
    .and_then(|l| l.local_addr())
    .map(|a| a.port())
    .unwrap_or(PREFERRED_PORT)
}

fn generate_token() -> String {
  #[cfg(unix)]
  {
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
      let mut bytes = [0u8; 24];
      if f.read_exact(&mut bytes).is_ok() {
        let mut hex = String::with_capacity(3 + bytes.len() * 2);
        hex.push_str("sa_");
        for b in bytes {
          hex.push_str(&format!("{:02x}", b));
        }
        return hex;
      }
    }
  }
  let nanos = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or(42);
  let pid = std::process::id() as u128;
  let addr = (&nanos as *const u128) as u128;
  format!("sa_{:x}_{:x}_{:x}", nanos, pid ^ 0x5a5a_cafe, addr)
}

fn desktop_platform_tag() -> &'static str {
  if cfg!(target_os = "macos") {
    "macos"
  } else if cfg!(target_os = "windows") {
    "windows"
  } else {
    "linux"
  }
}

fn resolve_sidecar_path(handle: &tauri::AppHandle) -> PathBuf {
  let exe_dir = std::env::current_exe()
    .ok()
    .and_then(|p| p.parent().map(|d| d.to_path_buf()))
    .unwrap_or_else(|| PathBuf::from("."));

  let candidates: &[&str] = if cfg!(target_os = "windows") {
    &["sagent.exe", "sagent-x86_64-pc-windows-msvc.exe"]
  } else if cfg!(target_os = "macos") {
    if cfg!(target_arch = "aarch64") {
      &[
        "sagent",
        "sagent-aarch64-apple-darwin",
        "sagent-x86_64-apple-darwin",
      ]
    } else {
      &[
        "sagent",
        "sagent-x86_64-apple-darwin",
        "sagent-aarch64-apple-darwin",
      ]
    }
  } else if cfg!(target_arch = "aarch64") {
    &[
      "sagent",
      "sagent-aarch64-unknown-linux-gnu",
      "sagent-x86_64-unknown-linux-gnu",
    ]
  } else {
    &[
      "sagent",
      "sagent-x86_64-unknown-linux-gnu",
      "sagent-aarch64-unknown-linux-gnu",
    ]
  };

  for name in candidates {
    let direct = exe_dir.join(name);
    if direct.exists() {
      return direct;
    }
  }
  if let Ok(res_dir) = handle.path().resource_dir() {
    for name in candidates {
      let cand = res_dir.join("binaries").join(name);
      if cand.exists() {
        return cand;
      }
    }
  }
  PathBuf::from(candidates[0])
}

fn build_native_menu(app: &tauri::App) -> tauri::Result<Menu<tauri::Wry>> {
  let connect = MenuItemBuilder::with_id("sagent-connect", "Connect Cloud Storage...")
    .accelerator("CmdOrCtrl+N")
    .build(app)?;
  let palette = MenuItemBuilder::with_id("sagent-palette", "Command && AI...")
    .accelerator("CmdOrCtrl+K")
    .build(app)?;
  let settings = MenuItemBuilder::with_id("sagent-settings", "Settings...")
    .accelerator("CmdOrCtrl+,")
    .build(app)?;
  let print_item = MenuItemBuilder::with_id("sagent-print", "Print...")
    .accelerator("CmdOrCtrl+P")
    .build(app)?;
  let refresh = MenuItemBuilder::with_id("sagent-refresh", "Refresh View")
    .accelerator("CmdOrCtrl+R")
    .build(app)?;
  let tab_objects = MenuItemBuilder::with_id("sagent-tab-objects", "Objects")
    .accelerator("CmdOrCtrl+1")
    .build(app)?;
  let tab_insights = MenuItemBuilder::with_id("sagent-tab-insights", "Insights")
    .accelerator("CmdOrCtrl+2")
    .build(app)?;
  let tab_governance = MenuItemBuilder::with_id("sagent-tab-governance", "Governance")
    .accelerator("CmdOrCtrl+3")
    .build(app)?;
  let sidebar = MenuItemBuilder::with_id("sagent-sidebar", "Toggle Sidebar")
    .accelerator("CmdOrCtrl+B")
    .build(app)?;
  let agent_panel = MenuItemBuilder::with_id("sagent-agent", "Toggle Agent")
    .accelerator("CmdOrCtrl+L")
    .build(app)?;
  let docs = MenuItemBuilder::with_id("sagent-help-docs", "Storage Agent Documentation")
    .build(app)?;
  let issues = MenuItemBuilder::with_id("sagent-help-issues", "Report an Issue").build(app)?;

  let file_builder = SubmenuBuilder::new(app, "File")
    .item(&connect)
    .item(&palette)
    .separator()
    .item(&print_item)
    .separator()
    .item(&PredefinedMenuItem::close_window(app, None)?);

  #[cfg(not(target_os = "macos"))]
  let file_menu = file_builder
    .separator()
    .item(&settings)
    .separator()
    .item(&PredefinedMenuItem::quit(app, None)?)
    .build()?;

  #[cfg(target_os = "macos")]
  let file_menu = file_builder.build()?;

  let edit_menu = SubmenuBuilder::new(app, "Edit")
    .item(&PredefinedMenuItem::undo(app, None)?)
    .item(&PredefinedMenuItem::redo(app, None)?)
    .separator()
    .item(&PredefinedMenuItem::cut(app, None)?)
    .item(&PredefinedMenuItem::copy(app, None)?)
    .item(&PredefinedMenuItem::paste(app, None)?)
    .item(&PredefinedMenuItem::select_all(app, None)?)
    .build()?;

  let view_builder = SubmenuBuilder::new(app, "View")
    .item(&tab_objects)
    .item(&tab_insights)
    .item(&tab_governance)
    .separator()
    .item(&sidebar)
    .item(&agent_panel)
    .separator()
    .item(&refresh);

  #[cfg(target_os = "macos")]
  let view_menu = view_builder
    .separator()
    .item(&PredefinedMenuItem::fullscreen(app, None)?)
    .build()?;

  #[cfg(not(target_os = "macos"))]
  let view_menu = view_builder.build()?;

  let window_menu = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "Window")
    .item(&PredefinedMenuItem::minimize(app, None)?)
    .item(&PredefinedMenuItem::maximize(app, None)?)
    .separator()
    .item(&PredefinedMenuItem::close_window(app, None)?)
    .build()?;

  let help_menu = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, "Help")
    .item(&docs)
    .item(&issues)
    .build()?;

  #[cfg(target_os = "macos")]
  {
    let app_menu = SubmenuBuilder::new(app, "Storage Agent")
      .item(&PredefinedMenuItem::about(app, None, None)?)
      .separator()
      .item(&settings)
      .separator()
      .item(&PredefinedMenuItem::services(app, None)?)
      .separator()
      .item(&PredefinedMenuItem::hide(app, None)?)
      .item(&PredefinedMenuItem::hide_others(app, None)?)
      .item(&PredefinedMenuItem::show_all(app, None)?)
      .separator()
      .item(&PredefinedMenuItem::quit(app, None)?)
      .build()?;

    Menu::with_items(
      app,
      &[
        &app_menu,
        &file_menu,
        &edit_menu,
        &view_menu,
        &window_menu,
        &help_menu,
      ],
    )
  }

  #[cfg(not(target_os = "macos"))]
  {
    Menu::with_items(
      app,
      &[&file_menu, &edit_menu, &view_menu, &window_menu, &help_menu],
    )
  }
}

fn setup_native_menu(app: &tauri::App) {
  if let Ok(menu) = build_native_menu(app) {
    let _ = app.set_menu(menu);
  }
}

fn report_boot_error(handle: &tauri::AppHandle, msg: &str) {
  if let Ok(mut guard) = handle.state::<AppState>().boot_error.lock() {
    *guard = Some(msg.to_string());
  }
  if let Some(win) = handle.get_webview_window("main") {
    if let Ok(encoded) = serde_json::to_string(msg) {
      let js = format!(
        "window.__SAGENT_BOOT_ERROR__ = {0}; window.dispatchEvent(new CustomEvent('sagent:boot-error', {{ detail: {0} }}));",
        encoded
      );
      let _ = win.eval(&js);
    }
  }
}

fn kill_existing_sidecar(handle: &tauri::AppHandle) {
  let child_opt = handle
    .state::<AppState>()
    .sidecar
    .lock()
    .ok()
    .and_then(|mut guard| guard.take());

  if let Some(mut child) = child_opt {
    // Drop stdin pipe first so sidecar receives EOF and flushes gracefully before forced kill.
    drop(child.stdin.take());
    let deadline = Instant::now() + Duration::from_millis(500);
    while Instant::now() < deadline {
      match child.try_wait() {
        Ok(Some(_)) => return,
        Ok(None) => std::thread::sleep(Duration::from_millis(25)),
        Err(_) => break,
      }
    }
    let _ = child.kill();
    let _ = child.wait();
  }
}

fn spawn_sidecar_async(handle: tauri::AppHandle) {
  {
    let state = handle.state::<AppState>();
    let Ok(mut restarting) = state.restarting.lock() else {
      return;
    };
    if *restarting {
      return;
    }
    *restarting = true;
    if let Ok(mut err_guard) = state.boot_error.lock() {
      *err_guard = None;
    };
  }

  std::thread::spawn(move || {
    struct ResetGuard(tauri::AppHandle);
    impl Drop for ResetGuard {
      fn drop(&mut self) {
        if let Ok(mut g) = self.0.state::<AppState>().restarting.lock() {
          *g = false;
        }
      }
    }
    let _reset = ResetGuard(handle.clone());

    kill_existing_sidecar(&handle);

    let port = pick_preferred_port();
    handle
      .state::<AppState>()
      .sidecar_port
      .store(port, Ordering::SeqCst);
    let token = generate_token();
    let sidecar = resolve_sidecar_path(&handle);

    let spawned = Command::new(&sidecar)
      .args(["--port", &port.to_string(), "--no-open"])
      .env("SAGENT_TOKEN", &token)
      .env("SAGENT_DESKTOP_PARENT", "1")
      .stdin(Stdio::piped())
      .stdout(Stdio::null())
      .stderr(Stdio::piped())
      .spawn();

    let mut proc = match spawned {
      Ok(p) => p,
      Err(err) => {
        report_boot_error(
          &handle,
          &format!("Failed to launch local engine ({}): {}", sidecar.display(), err),
        );
        return;
      }
    };

    let stderr_tail = Arc::new(Mutex::new(String::new()));
    if let Some(mut stderr) = proc.stderr.take() {
      let tail_ref = Arc::clone(&stderr_tail);
      std::thread::spawn(move || {
        let mut buf = [0u8; 1024];
        loop {
          match stderr.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
              let chunk = String::from_utf8_lossy(&buf[..n]);
              if let Some(mut s) = tail_ref.lock().ok().filter(|s| s.len() < 2048) {
                s.push_str(&chunk);
              }
            }
          }
        }
      });
    }

    if let Ok(mut guard) = handle.state::<AppState>().sidecar.lock() {
      *guard = Some(proc);
    }

    let start = Instant::now();
    let timeout = Duration::from_secs(15);
    let mut ready = false;
    let mut early_exit: Option<String> = None;

    while start.elapsed() < timeout {
      if let Ok(mut guard) = handle.state::<AppState>().sidecar.lock() {
        if let Some(child) = guard.as_mut() {
          if let Ok(Some(status)) = child.try_wait() {
            early_exit = Some(status.to_string());
            break;
          }
        } else {
          break;
        }
      }
      if probe_health(port) {
        ready = true;
        break;
      }
      std::thread::sleep(Duration::from_millis(45));
    }

    if ready {
      if let Some(win) = handle.get_webview_window("main") {
        let url = format!(
          "http://127.0.0.1:{}/?token={}&desktop={}",
          port,
          token,
          desktop_platform_tag()
        );
        if let Ok(parsed) = url.parse() {
          let _ = win.navigate(parsed);
        }
      }
    } else {
      let detail = stderr_tail
        .lock()
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
      let msg = match (early_exit, detail) {
        (Some(code), Some(err)) => {
          format!("Local Storage Agent engine exited ({}): {}", code, err)
        }
        (Some(code), None) => {
          format!("Local Storage Agent engine exited unexpectedly ({}).", code)
        }
        (None, Some(err)) => format!(
          "Local Storage Agent engine did not become ready within 15s: {}",
          err
        ),
        (None, None) => "Local Storage Agent engine failed to start within 15 seconds.".to_string(),
      };
      report_boot_error(&handle, &msg);
    }
  });
}

fn open_managed_audit_report(app_handle: tauri::AppHandle, url: tauri::Url) {
  std::thread::spawn(move || {
    if let Some(existing) = app_handle.get_webview_window("audit-report") {
      let _ = existing.navigate(url);
      let _ = existing.unminimize();
      let _ = existing.show();
      let _ = existing.set_focus();
      return;
    }
    let _ = WebviewWindowBuilder::new(&app_handle, "audit-report", WebviewUrl::External(url))
      .title("Security Audit Report — Storage Agent")
      .inner_size(1040.0, 820.0)
      .min_inner_size(720.0, 520.0)
      .center()
      .build();
  });
}

fn create_main_window(
  app: &tauri::App,
  sidecar_port: Arc<AtomicU16>,
  downloads: Arc<Mutex<DownloadTracker>>,
) -> tauri::Result<tauri::WebviewWindow> {
  let cfg = app
    .config()
    .app
    .windows
    .first()
    .cloned()
    .expect("missing main window config in tauri.conf.json");

  let nav_port = Arc::clone(&sidecar_port);
  let popup_port = Arc::clone(&sidecar_port);
  let popup_handle = app.handle().clone();
  let dl_ref = Arc::clone(&downloads);

  WebviewWindowBuilder::from_config(app, &cfg)?
    .on_navigation(move |url| {
      if is_local_app_url(url.as_str(), nav_port.load(Ordering::SeqCst)) {
        true
      } else {
        open_external_url(url.as_str());
        false
      }
    })
    .on_new_window(move |url, _features| {
      let port = popup_port.load(Ordering::SeqCst);
      if is_audit_report_url(url.as_str(), port) {
        open_managed_audit_report(popup_handle.clone(), url);
        return NewWindowResponse::Deny;
      }
      if !is_local_app_url(url.as_str(), port) {
        open_external_url(url.as_str());
      }
      NewWindowResponse::Deny
    })
    .on_download(move |webview, event| {
      match event {
        DownloadEvent::Requested { url, destination } => {
          let file_name = destination
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("download")
            .to_string();
          let downloads_dir = preferred_downloads_dir(webview.app_handle());
          if let Ok(mut guard) = dl_ref.lock() {
            let target = guard.begin_download(url.as_str(), &file_name, downloads_dir.as_deref());
            *destination = target;
          }
          true
        }
        DownloadEvent::Finished { url, path, success } => {
          let finished = dl_ref.lock().ok().map(|mut guard| {
            guard.finish_download(url.as_str(), path.as_deref(), success)
          });
          let (ok, file_name, saved_path) = match finished {
            Some(f) => (
              f.ok,
              f.file_name,
              f.saved_path.map(|p| p.to_string_lossy().to_string()),
            ),
            None => (
              success,
              path
                .as_ref()
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("file")
                .to_string(),
              if success {
                path.map(|p| p.to_string_lossy().to_string())
              } else {
                None
              },
            ),
          };
          let payload = serde_json::json!({
            "ok": ok,
            "fileName": file_name,
            "savedPath": saved_path,
          });
          let js = format!(
            "window.dispatchEvent(new CustomEvent('sagent:download-done', {{ detail: {} }}));",
            payload
          );
          let _ = webview.eval(&js);
          true
        }
        _ => true,
      }
    })
    .build()
}

fn main() {
  let sidecar_port = Arc::new(AtomicU16::new(0));
  let window_port = Arc::clone(&sidecar_port);
  let downloads = Arc::new(Mutex::new(DownloadTracker::default()));
  let window_downloads = Arc::clone(&downloads);
  let last_fullscreen = Arc::new(AtomicBool::new(false));
  let fs_state = Arc::clone(&last_fullscreen);
  #[cfg(target_os = "macos")]
  let hide_after_fs_exit = Arc::new(AtomicBool::new(false));
  #[cfg(target_os = "macos")]
  let hide_after_fs_ref = Arc::clone(&hide_after_fs_exit);

  let app = tauri::Builder::default()
    .manage(AppState {
      sidecar: Mutex::new(None),
      sidecar_port,
      boot_error: Mutex::new(None),
      restarting: Mutex::new(false),
      downloads,
    })
    .invoke_handler(tauri::generate_handler![
      get_boot_error,
      retry_sidecar,
      set_window_theme,
      is_window_fullscreen,
      reveal_in_finder,
      print_window
    ])
    .setup(move |app| {
      setup_native_menu(app);

      app.on_menu_event(|app_handle, event| match event.id().0.as_str() {
        "sagent-print" => {
          if let Some(win) = focused_or_main_window(app_handle) {
            let _ = win.print();
          }
        }
        "sagent-help-docs" => open_external_url(DOCS_URL),
        "sagent-help-issues" => open_external_url(ISSUES_URL),
        id => {
          let action = match id {
            "sagent-connect" => Some("connect"),
            "sagent-palette" => Some("palette"),
            "sagent-settings" => Some("settings"),
            "sagent-refresh" => Some("refresh"),
            "sagent-tab-objects" => Some("tab:objects"),
            "sagent-tab-insights" => Some("tab:insights"),
            "sagent-tab-governance" => Some("tab:governance"),
            "sagent-sidebar" => Some("sidebar"),
            "sagent-agent" => Some("agent"),
            _ => None,
          };
          if let (Some(act), Some(win)) = (action, app_handle.get_webview_window("main")) {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            let js = format!(
              "window.dispatchEvent(new CustomEvent('sagent:menu', {{ detail: '{}' }}));",
              act
            );
            let _ = win.eval(&js);
          }
        }
      });

      let win = create_main_window(app, Arc::clone(&window_port), Arc::clone(&window_downloads))?;
      restore_window_bounds_and_theme(&win);
      let _ = win.show();
      let _ = win.set_focus();

      spawn_sidecar_async(app.handle().clone());

      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error building Storage Agent Desktop");

  app.run(move |app_handle, event| match event {
    RunEvent::WindowEvent {
      label,
      event: WindowEvent::Resized(_),
      ..
    } if label == "main" => {
      if let Some(win) = app_handle.get_webview_window("main") {
        let is_fs = win.is_fullscreen().unwrap_or(false);
        if fs_state.swap(is_fs, Ordering::SeqCst) != is_fs {
          let js = format!(
            "window.dispatchEvent(new CustomEvent('sagent:fullscreen', {{ detail: {} }}));",
            if is_fs { "true" } else { "false" }
          );
          let _ = win.eval(&js);
          #[cfg(target_os = "macos")]
          if !is_fs && hide_after_fs_ref.swap(false, Ordering::SeqCst) {
            let _ = win.hide();
          }
        }
      }
    }
    RunEvent::WindowEvent {
      label,
      event: WindowEvent::CloseRequested { api, .. },
      ..
    } if label == "main" => {
      #[cfg(target_os = "macos")]
      {
        api.prevent_close();
        if let Some(win) = app_handle.get_webview_window("main") {
          if win.is_fullscreen().unwrap_or(false) {
            hide_after_fs_ref.store(true, Ordering::SeqCst);
            let _ = win.set_fullscreen(false);
          } else {
            save_window_bounds(&win);
            let _ = win.hide();
          }
        }
      }
      #[cfg(not(target_os = "macos"))]
      {
        let _ = api;
        if let Some(win) = app_handle.get_webview_window("main") {
          save_window_bounds(&win);
        }
      }
    }
    #[cfg(target_os = "macos")]
    RunEvent::Reopen { .. } => {
      hide_after_fs_ref.store(false, Ordering::SeqCst);
      if let Some(win) = app_handle.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
      }
    }
    RunEvent::Exit => {
      if let Some(win) = app_handle.get_webview_window("main") {
        save_window_bounds(&win);
      }
      kill_existing_sidecar(app_handle);
    }
    _ => {}
  });
}
