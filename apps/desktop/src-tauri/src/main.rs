#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::fs;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{
  menu::{Menu, MenuItemBuilder, SubmenuBuilder, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID},
  webview::{DownloadEvent, NewWindowResponse},
  Manager, PhysicalPosition, PhysicalSize, RunEvent, WebviewWindowBuilder,
};
#[cfg(target_os = "macos")]
use tauri::WindowEvent;

struct SidecarState(Mutex<Option<Child>>);

#[derive(Serialize, Deserialize)]
struct WindowBounds {
  width: u32,
  height: u32,
  x: i32,
  y: i32,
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

fn is_local_app_url(url: &tauri::Url) -> bool {
  match url.scheme() {
    "tauri" | "about" | "blob" | "data" => true,
    "http" | "https" => matches!(
      url.host_str(),
      Some("127.0.0.1") | Some("localhost") | Some("[::1]") | Some("tauri.localhost")
    ),
    _ => false,
  }
}

fn unique_download_path(dir: &Path, raw_name: &str) -> PathBuf {
  let clean_name = Path::new(raw_name)
    .file_name()
    .and_then(|s| s.to_str())
    .filter(|s| !s.is_empty() && *s != "." && *s != "..")
    .unwrap_or("download");
  let first = dir.join(clean_name);
  if !first.exists() {
    return first;
  }
  let p = Path::new(clean_name);
  let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or(clean_name);
  let ext = p.extension().and_then(|s| s.to_str());
  for idx in 1..1000u32 {
    let candidate = match ext {
      Some(e) if !e.is_empty() => dir.join(format!("{} ({}).{}", stem, idx, e)),
      _ => dir.join(format!("{} ({})", stem, idx)),
    };
    if !candidate.exists() {
      return candidate;
    }
  }
  first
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
  if bounds.width >= 960 && bounds.width <= 6000 && bounds.height >= 640 && bounds.height <= 4000 {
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

fn pick_free_port() -> u16 {
  TcpListener::bind("127.0.0.1:0")
    .and_then(|l| l.local_addr())
    .map(|a| a.port())
    .unwrap_or(17420)
}

fn generate_token() -> String {
  let nanos = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or(42);
  let pid = std::process::id() as u128;
  format!("sa_{:x}_{:x}", nanos, pid ^ 0x5a5a_cafe)
}

fn wait_for_port(port: u16, timeout: Duration) -> bool {
  let start = Instant::now();
  while start.elapsed() < timeout {
    if TcpStream::connect(("127.0.0.1", port)).is_ok() {
      return true;
    }
    std::thread::sleep(Duration::from_millis(35));
  }
  false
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

fn resolve_sidecar_path(app: &tauri::App) -> PathBuf {
  let exe_dir = std::env::current_exe()
    .ok()
    .and_then(|p| p.parent().map(|d| d.to_path_buf()))
    .unwrap_or_else(|| PathBuf::from("."));

  let candidates: &[&str] = if cfg!(target_os = "windows") {
    &["sagent.exe", "sagent-x86_64-pc-windows-msvc.exe"]
  } else if cfg!(target_os = "macos") {
    &[
      "sagent",
      "sagent-aarch64-apple-darwin",
      "sagent-x86_64-apple-darwin",
    ]
  } else {
    &["sagent", "sagent-x86_64-unknown-linux-gnu", "sagent-aarch64-unknown-linux-gnu"]
  };

  for name in candidates {
    let direct = exe_dir.join(name);
    if direct.exists() {
      return direct;
    }
  }
  if let Ok(res_dir) = app.path().resource_dir() {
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

  if let (Ok(c), Ok(p), Ok(t1), Ok(t2), Ok(t3), Ok(s), Ok(ai)) = (
    connect,
    palette,
    tab_objects,
    tab_insights,
    tab_governance,
    sidebar,
    copilot,
  ) {
    if let Ok(workspace) = SubmenuBuilder::new(app, "Workspace")
      .item(&c)
      .item(&p)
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

fn create_main_window(app: &tauri::App) -> tauri::Result<tauri::WebviewWindow> {
  let cfg = app
    .config()
    .app
    .windows
    .first()
    .cloned()
    .expect("missing main window config in tauri.conf.json");

  let active_downloads = Arc::new(Mutex::new(std::collections::HashMap::<String, String>::new()));
  let dl_map_ref = Arc::clone(&active_downloads);

  WebviewWindowBuilder::from_config(app, &cfg)?
    .on_navigation(|url| {
      if is_local_app_url(url) {
        true
      } else {
        open_external_url(url.as_str());
        false
      }
    })
    .on_new_window(|url, _features| {
      if !is_local_app_url(&url) {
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
            let target = unique_download_path(&dir, &file_name);
            let final_name = target
              .file_name()
              .and_then(|s| s.to_str())
              .unwrap_or(&file_name)
              .to_string();
            if let Ok(mut guard) = dl_map_ref.lock() {
              guard.insert(url.as_str().to_string(), final_name);
            }
            *destination = target;
          } else if let Ok(mut guard) = dl_map_ref.lock() {
            guard.insert(url.as_str().to_string(), file_name);
          }
          true
        }
        DownloadEvent::Finished { url, path, success } => {
          let tracked = dl_map_ref
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(url.as_str()));
          let resolved_name = path
            .as_ref()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
            .map(|s| s.to_string())
            .or(tracked)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "file".to_string());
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
  let app = tauri::Builder::default()
    .plugin(tauri_plugin_shell::init())
    .manage(SidecarState(Mutex::new(None)))
    .setup(|app| {
      setup_native_menu(app);

      app.on_menu_event(|app_handle, event| {
        let action = match event.id().0.as_str() {
          "sagent-connect" => Some("connect"),
          "sagent-palette" => Some("palette"),
          "sagent-tab-objects" => Some("tab:objects"),
          "sagent-tab-insights" => Some("tab:insights"),
          "sagent-tab-governance" => Some("tab:governance"),
          "sagent-sidebar" => Some("sidebar"),
          "sagent-copilot" => Some("copilot"),
          _ => None,
        };
        if let (Some(act), Some(win)) = (action, app_handle.get_webview_window("main")) {
          let _ = win.show();
          let _ = win.set_focus();
          let js = format!(
            "window.dispatchEvent(new CustomEvent('sagent:menu', {{ detail: '{}' }}));",
            act
          );
          let _ = win.eval(&js);
        }
      });

      // Build main window with native Finder drag-drop, external links & ~/Downloads support
      let win = create_main_window(app)?;
      restore_window_bounds(&win);
      let _ = win.show();
      let _ = win.set_focus();

      let port = pick_free_port();
      let token = generate_token();
      let sidecar = resolve_sidecar_path(app);
      let handle = app.handle().clone();

      // Spawn sidecar and wait asynchronously off the main UI thread
      std::thread::spawn(move || {
        match Command::new(&sidecar)
          .args([
            "--port",
            &port.to_string(),
            "--token",
            &token,
            "--no-open",
          ])
          .stdout(Stdio::null())
          .stderr(Stdio::null())
          .spawn()
        {
          Ok(proc) => {
            if let Ok(mut guard) = handle.state::<SidecarState>().0.lock() {
              *guard = Some(proc);
            }
            if wait_for_port(port, Duration::from_secs(15)) {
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
              report_boot_error(
                &handle,
                "Local Storage Agent engine failed to start within 15 seconds.",
              );
            }
          }
          Err(err) => {
            report_boot_error(
              &handle,
              &format!("Failed to launch local engine ({}): {}", sidecar.display(), err),
            );
          }
        }
      });

      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error building Storage Agent Desktop");

  app.run(|app_handle, event| {
    match event {
      #[cfg(target_os = "macos")]
      RunEvent::WindowEvent {
        label,
        event: WindowEvent::CloseRequested { api, .. },
        ..
      } if label == "main" => {
        // Native macOS convention: persist bounds & hide; Dock click restores instantaneously
        api.prevent_close();
        if let Some(win) = app_handle.get_webview_window("main") {
          save_window_bounds(&win);
          let _ = win.hide();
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
        if let Ok(mut guard) = app_handle.state::<SidecarState>().0.lock() {
          if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
          }
        }
      }
      _ => {}
    }
  });
}
