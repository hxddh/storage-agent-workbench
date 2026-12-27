#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{
  menu::{Menu, MenuItemBuilder, SubmenuBuilder, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID},
  webview::{DownloadEvent, NewWindowResponse},
  Manager, PhysicalPosition, PhysicalSize, RunEvent, Theme, WebviewWindowBuilder, WindowEvent,
};

const PREFERRED_PORT: u16 = 17420;

struct AppState {
  sidecar: Mutex<Option<Child>>,
  sidecar_port: Arc<AtomicU16>,
  boot_error: Mutex<Option<String>>,
  restarting: Mutex<bool>,
}

#[derive(Default)]
struct DownloadTracker {
  pending_by_url: HashMap<String, VecDeque<PathBuf>>,
  reserved: HashSet<PathBuf>,
}

#[derive(Serialize, Deserialize)]
struct WindowBounds {
  width: u32,
  height: u32,
  x: i32,
  y: i32,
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
fn set_window_theme(app: tauri::AppHandle, dark: bool) {
  if let Some(win) = app.get_webview_window("main") {
    let _ = win.set_theme(Some(if dark { Theme::Dark } else { Theme::Light }));
  }
}

fn open_external_url(url: &str) {
  if !url.starts_with("http://") && !url.starts_with("https://") {
    return;
  }
  #[cfg(target_os = "macos")]
  let _ = Command::new("open").arg(url).spawn();
  #[cfg(target_os = "windows")]
  let _ = Command::new("cmd").args(["/C", "start", "", url]).spawn();
  #[cfg(all(unix, not(target_os = "macos")))]
  let _ = Command::new("xdg-open").arg(url).spawn();
}

fn is_local_app_url(url: &tauri::Url, sidecar_port: u16) -> bool {
  match url.scheme() {
    "tauri" | "about" | "blob" => true,
    "http" | "https" => match url.host_str() {
      Some("tauri.localhost") => true,
      Some("127.0.0.1") | Some("localhost") | Some("[::1]") => {
        sidecar_port > 0 && url.port() == Some(sidecar_port)
      }
      _ => false,
    },
    _ => false,
  }
}

fn sanitize_download_name(raw_name: &str) -> String {
  let normalized = raw_name.replace('\\', "/");
  let base = Path::new(&normalized)
    .file_name()
    .and_then(|s| s.to_str())
    .unwrap_or("download");
  let clean: String = base.chars().filter(|c| !c.is_control()).collect();
  let trimmed = clean.trim();
  if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
    "download".to_string()
  } else {
    trimmed.to_string()
  }
}

fn unique_download_path(dir: &Path, raw_name: &str, reserved: &HashSet<PathBuf>) -> PathBuf {
  let clean_name = sanitize_download_name(raw_name);
  let first = dir.join(&clean_name);
  if !first.exists() && !reserved.contains(&first) {
    return first;
  }
  let p = Path::new(&clean_name);
  let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or(&clean_name);
  let ext = p.extension().and_then(|s| s.to_str());
  for idx in 1..1000u32 {
    let candidate = match ext {
      Some(e) if !e.is_empty() => dir.join(format!("{} ({}).{}", stem, idx, e)),
      _ => dir.join(format!("{} ({})", stem, idx)),
    };
    if !candidate.exists() && !reserved.contains(&candidate) {
      return candidate;
    }
  }
  let millis = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_millis())
    .unwrap_or(0);
  match ext {
    Some(e) if !e.is_empty() => dir.join(format!("{}-{}.{}", stem, millis, e)),
    _ => dir.join(format!("{}-{}", stem, millis)),
  }
}

fn window_state_path() -> Option<PathBuf> {
  let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
  Some(PathBuf::from(home).join(".storage-agent").join("window-state.json"))
}

fn restore_window_bounds(win: &tauri::WebviewWindow) {
  let Some(path) = window_state_path() else {
    return;
  };
  let Ok(raw) = fs::read_to_string(path) else {
    return;
  };
  let Ok(bounds) = serde_json::from_str::<WindowBounds>(&raw) else {
    return;
  };
  if bounds.width >= 960
    && bounds.width <= 12000
    && bounds.height >= 640
    && bounds.height <= 8000
  {
    let _ = win.set_size(PhysicalSize::new(bounds.width, bounds.height));
  }
  let on_screen = win
    .available_monitors()
    .ok()
    .map(|monitors| {
      monitors.iter().any(|m| {
        let pos = m.position();
        let size = m.size();
        let max_x = pos.x.saturating_add(size.width as i32);
        let max_y = pos.y.saturating_add(size.height as i32);
        bounds.x >= pos.x.saturating_sub(80)
          && bounds.x < max_x.saturating_sub(120)
          && bounds.y >= pos.y.saturating_sub(40)
          && bounds.y < max_y.saturating_sub(120)
      })
    })
    .unwrap_or(false);
  if on_screen {
    let _ = win.set_position(PhysicalPosition::new(bounds.x, bounds.y));
  } else {
    let _ = win.center();
  }
}

fn save_window_bounds(win: &tauri::WebviewWindow) {
  if win.is_fullscreen().unwrap_or(false) || win.is_minimized().unwrap_or(false) {
    return;
  }
  let Ok(size) = win.inner_size() else {
    return;
  };
  let Ok(pos) = win.outer_position() else {
    return;
  };
  if size.width < 640 || size.height < 480 {
    return;
  }
  let Some(path) = window_state_path() else {
    return;
  };
  if let Some(parent) = path.parent() {
    let _ = fs::create_dir_all(parent);
  }
  let bounds = WindowBounds {
    width: size.width,
    height: size.height,
    x: pos.x,
    y: pos.y,
  };
  if let Ok(json) = serde_json::to_string_pretty(&bounds) {
    let _ = fs::write(path, json);
  }
}

fn pick_preferred_port() -> u16 {
  if let Ok(listener) = TcpListener::bind(("127.0.0.1", PREFERRED_PORT)) {
    if let Ok(addr) = listener.local_addr() {
      return addr.port();
    }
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

fn probe_health(port: u16) -> bool {
  let addr = SocketAddr::from(([127, 0, 0, 1], port));
  let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
    return false;
  };
  let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
  let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
  if stream
    .write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
    .is_err()
  {
    return false;
  }
  let mut buf = [0u8; 64];
  let Ok(n) = stream.read(&mut buf) else {
    return false;
  };
  let head = String::from_utf8_lossy(&buf[..n]);
  head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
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

fn setup_native_menu(app: &tauri::App) {
  let Ok(menu) = Menu::default(app.handle()) else {
    return;
  };
  let connect = MenuItemBuilder::with_id("sagent-connect", "Connect Cloud Storage...")
    .accelerator("CmdOrCtrl+N")
    .build(app);
  let palette = MenuItemBuilder::with_id("sagent-palette", "Command && AI...")
    .accelerator("CmdOrCtrl+K")
    .build(app);
  let settings = MenuItemBuilder::with_id("sagent-settings", "AI Model Settings...")
    .accelerator("CmdOrCtrl+,")
    .build(app);
  let refresh = MenuItemBuilder::with_id("sagent-refresh", "Refresh View")
    .accelerator("CmdOrCtrl+R")
    .build(app);
  let tab_objects = MenuItemBuilder::with_id("sagent-tab-objects", "Objects")
    .accelerator("CmdOrCtrl+1")
    .build(app);
  let tab_insights = MenuItemBuilder::with_id("sagent-tab-insights", "Insights")
    .accelerator("CmdOrCtrl+2")
    .build(app);
  let tab_governance = MenuItemBuilder::with_id("sagent-tab-governance", "Governance")
    .accelerator("CmdOrCtrl+3")
    .build(app);
  let sidebar = MenuItemBuilder::with_id("sagent-sidebar", "Toggle Sidebar")
    .accelerator("CmdOrCtrl+B")
    .build(app);
  let copilot = MenuItemBuilder::with_id("sagent-copilot", "Toggle Copilot")
    .accelerator("CmdOrCtrl+L")
    .build(app);

  if let (Ok(c), Ok(p), Ok(cfg), Ok(ref_it), Ok(t1), Ok(t2), Ok(t3), Ok(s), Ok(ai)) = (
    connect,
    palette,
    settings,
    refresh,
    tab_objects,
    tab_insights,
    tab_governance,
    sidebar,
    copilot,
  ) {
    if let Ok(workspace) = SubmenuBuilder::new(app, "Workspace")
      .item(&c)
      .item(&p)
      .item(&cfg)
      .item(&ref_it)
      .separator()
      .item(&t1)
      .item(&t2)
      .item(&t3)
      .separator()
      .item(&s)
      .item(&ai)
      .build()
    {
      let insert_pos = menu.items().ok().and_then(|items| {
        items
          .iter()
          .position(|it| {
            let id = it.id().0.as_str();
            id == WINDOW_SUBMENU_ID || id == HELP_SUBMENU_ID
          })
          .or_else(|| Some(items.len().saturating_sub(2)))
      });
      if let Some(pos) = insert_pos {
        let _ = menu.insert(&workspace, pos);
      } else {
        let _ = menu.append(&workspace);
      }
    }
  }
  let _ = app.set_menu(menu);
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
  if let Ok(mut guard) = handle.state::<AppState>().sidecar.lock() {
    if let Some(mut child) = guard.take() {
      let _ = child.kill();
      let _ = child.wait();
    }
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
              if let Ok(mut s) = tail_ref.lock() {
                if s.len() < 2048 {
                  s.push_str(&chunk);
                }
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
      if probe_health(port) {
        ready = true;
        break;
      }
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

fn create_main_window(
  app: &tauri::App,
  sidecar_port: Arc<AtomicU16>,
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
  let downloads = Arc::new(Mutex::new(DownloadTracker::default()));
  let dl_ref = Arc::clone(&downloads);

  WebviewWindowBuilder::from_config(app, &cfg)?
    .on_navigation(move |url| {
      if is_local_app_url(url, nav_port.load(Ordering::SeqCst)) {
        true
      } else {
        open_external_url(url.as_str());
        false
      }
    })
    .on_new_window(move |url, _features| {
      let port = popup_port.load(Ordering::SeqCst);
      if is_local_app_url(&url, port) && url.path().starts_with("/api/audit/report.html") {
        return NewWindowResponse::Allow;
      }
      if !is_local_app_url(&url, port) {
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
          let downloads_dir = webview
            .app_handle()
            .path()
            .download_dir()
            .ok()
            .or_else(|| {
              std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(|h| PathBuf::from(h).join("Downloads"))
            });
          if let Some(dir) = downloads_dir {
            let _ = fs::create_dir_all(&dir);
            if let Ok(mut guard) = dl_ref.lock() {
              let target = unique_download_path(&dir, &file_name, &guard.reserved);
              guard.reserved.insert(target.clone());
              guard
                .pending_by_url
                .entry(url.as_str().to_string())
                .or_default()
                .push_back(target.clone());
              *destination = target;
            }
          } else if let Ok(mut guard) = dl_ref.lock() {
            let fallback = PathBuf::from(sanitize_download_name(&file_name));
            guard
              .pending_by_url
              .entry(url.as_str().to_string())
              .or_default()
              .push_back(fallback);
          }
          true
        }
        DownloadEvent::Finished { url, path, success } => {
          let tracked = dl_ref.lock().ok().and_then(|mut guard| {
            let entry = guard
              .pending_by_url
              .get_mut(url.as_str())
              .and_then(|q| q.pop_front());
            if let Some(ref p) = entry {
              guard.reserved.remove(p);
            }
            if guard
              .pending_by_url
              .get(url.as_str())
              .is_some_and(|q| q.is_empty())
            {
              guard.pending_by_url.remove(url.as_str());
            }
            entry
          });
          let resolved_name = path
            .as_ref()
            .or(tracked.as_ref())
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("file")
            .to_string();
          if let Ok(encoded) = serde_json::to_string(&resolved_name) {
            let js = format!(
              "window.dispatchEvent(new CustomEvent('sagent:download-done', {{ detail: {{ ok: {}, fileName: {} }} }}));",
              if success { "true" } else { "false" },
              encoded
            );
            let _ = webview.eval(&js);
          }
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
  let last_fullscreen = Arc::new(AtomicBool::new(false));
  let fs_state = Arc::clone(&last_fullscreen);

  let app = tauri::Builder::default()
    .manage(AppState {
      sidecar: Mutex::new(None),
      sidecar_port,
      boot_error: Mutex::new(None),
      restarting: Mutex::new(false),
    })
    .invoke_handler(tauri::generate_handler![
      get_boot_error,
      retry_sidecar,
      set_window_theme
    ])
    .setup(move |app| {
      setup_native_menu(app);

      app.on_menu_event(|app_handle, event| {
        let action = match event.id().0.as_str() {
          "sagent-connect" => Some("connect"),
          "sagent-palette" => Some("palette"),
          "sagent-settings" => Some("settings"),
          "sagent-refresh" => Some("refresh"),
          "sagent-tab-objects" => Some("tab:objects"),
          "sagent-tab-insights" => Some("tab:insights"),
          "sagent-tab-governance" => Some("tab:governance"),
          "sagent-sidebar" => Some("sidebar"),
          "sagent-copilot" => Some("copilot"),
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
      });

      // Build main window with native macOS traffic-light alignment, external link routing & ~/Downloads
      let win = create_main_window(app, Arc::clone(&window_port))?;
      restore_window_bounds(&win);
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
        // Native macOS convention: exit fullscreen if needed, persist bounds & hide; Dock click restores instantaneously
        api.prevent_close();
        if let Some(win) = app_handle.get_webview_window("main") {
          if win.is_fullscreen().unwrap_or(false) {
            let _ = win.set_fullscreen(false);
          } else {
            save_window_bounds(&win);
          }
          let _ = win.hide();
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
