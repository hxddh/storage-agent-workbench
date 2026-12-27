#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{menu::Menu, Manager, RunEvent};
#[cfg(target_os = "macos")]
use tauri::WindowEvent;

struct SidecarState(Mutex<Option<Child>>);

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

fn resolve_sidecar_path(app: &tauri::App) -> std::path::PathBuf {
  let exe_dir = std::env::current_exe()
    .ok()
    .and_then(|p| p.parent().map(|d| d.to_path_buf()))
    .unwrap_or_else(|| std::path::PathBuf::from("."));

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
  std::path::PathBuf::from(candidates[0])
}

fn main() {
  let app = tauri::Builder::default()
    .plugin(tauri_plugin_shell::init())
    .manage(SidecarState(Mutex::new(None)))
    .setup(|app| {
      // Native OS menu bar so ⌘C / ⌘V / ⌘A / ⌘Z / ⌘H / ⌘M / ⌘Q work natively
      if let Ok(menu) = Menu::default(app.handle()) {
        let _ = app.set_menu(menu);
      }

      // Show window immediately with serene embedded boot state (zero frozen Dock bounce)
      if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
      }

      let port = pick_free_port();
      let token = generate_token();
      let sidecar = resolve_sidecar_path(app);
      let handle = app.handle().clone();

      // Spawn sidecar and wait asynchronously off the main UI thread
      std::thread::spawn(move || {
        let child = Command::new(sidecar)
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
          .ok();

        if let Some(proc) = child {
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
        // Native macOS convention: red × hides window; clicking Dock icon restores instantaneously
        api.prevent_close();
        if let Some(win) = app_handle.get_webview_window("main") {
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
