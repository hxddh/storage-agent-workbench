#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{menu::Menu, Manager, RunEvent};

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
    std::thread::sleep(Duration::from_millis(40));
  }
  false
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
      // Enable standard macOS/Windows native app menu so ⌘C / ⌘V / ⌘A / ⌘Z / ⌘Q work natively
      if let Ok(menu) = Menu::default(app.handle()) {
        let _ = app.set_menu(menu);
      }

      let port = pick_free_port();
      let token = generate_token();
      let sidecar = resolve_sidecar_path(app);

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
        if let Ok(mut guard) = app.state::<SidecarState>().0.lock() {
          *guard = Some(proc);
        }
        if wait_for_port(port, Duration::from_secs(12)) {
          if let Some(win) = app.get_webview_window("main") {
            let url = format!("http://127.0.0.1:{}/?token={}", port, token);
            if let Ok(parsed) = url.parse() {
              let _ = win.navigate(parsed);
            }
          }
        }
      }

      if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
      }
      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error building Storage Agent Desktop");

  app.run(|app_handle, event| {
    if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
      if let Ok(mut guard) = app_handle.state::<SidecarState>().0.lock() {
        if let Some(mut child) = guard.take() {
          let _ = child.kill();
          let _ = child.wait();
        }
      }
    }
  });
}
