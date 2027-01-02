#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bounds;
mod downloads;
mod engine;
mod menu;
mod quit;
mod routing;

use bounds::{clamp_bounds_to_monitors, load_state, update_state, MonitorWorkArea};
use downloads::DownloadTracker;
use engine::{push_tail, random_hex, sha256_hex, RestartBudget};
use menu::{is_about_selection, page_id, AppMenu, Lang, MenuState};
use quit::Quit;
use routing::{
  is_allowed_external_url, is_audit_report_url, is_local_app_url, probe_health, running_changes,
};
use std::io::Read;
use std::net::TcpListener;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{
  webview::{DownloadEvent, NewWindowResponse, PageLoadEvent},
  window::{Color, ProgressBarState, ProgressBarStatus},
  LogicalPosition, LogicalSize, Manager, RunEvent, Theme, WebviewUrl, WebviewWindowBuilder,
  WindowEvent,
};
use tauri_plugin_notification::NotificationExt;

const PREFERRED_PORT: u16 = 17420;
const DOCS_URL: &str = "https://github.com/hxddh/storage-agent-workbench#readme";
const ISSUES_URL: &str = "https://github.com/hxddh/storage-agent-workbench/issues";

const DARK_BG: Color = Color(6, 7, 10, 255);
const LIGHT_BG: Color = Color(238, 241, 246, 255);

struct AppState {
  sidecar: Mutex<Option<Child>>,
  sidecar_port: Arc<AtomicU16>,
  /// What the running engine asks of its callers.
  token: Mutex<String>,
  boot_error: Mutex<Option<String>>,
  /// True while an engine is being started; cleared once it is running or has failed.
  starting: AtomicBool,
  /// Address of the bundled boot page, to return to when the engine cannot be recovered.
  boot_url: Mutex<Option<tauri::Url>>,
  downloads: Arc<Mutex<DownloadTracker>>,
  menu: AppMenu,
  /// The page shows progress of something that runs, or has edits that are not saved.
  page_busy: AtomicBool,
  /// Quit was chosen and is being looked into.
  quitting: AtomicBool,
  /// The page has put the question of `request_quit` on the screen.
  quit_asked: AtomicBool,
}

#[tauri::command]
fn get_boot_error(state: tauri::State<'_, AppState>) -> Option<String> {
  state.boot_error.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
fn retry_sidecar(app: tauri::AppHandle) -> bool {
  run_engine_async(app)
}

#[tauri::command]
fn is_window_fullscreen(app: tauri::AppHandle) -> bool {
  app
    .get_webview_window("main")
    .and_then(|w| w.is_fullscreen().ok())
    .unwrap_or(false)
}

/// Without a choice of the person the window follows the system.
fn apply_window_theme(win: &tauri::WebviewWindow, chosen: Option<bool>) {
  let _ = win.set_theme(chosen.map(|dark| if dark { Theme::Dark } else { Theme::Light }));
  let dark = chosen.unwrap_or_else(|| matches!(win.theme(), Ok(Theme::Dark)));
  let _ = win.set_background_color(Some(if dark { DARK_BG } else { LIGHT_BG }));
}

#[tauri::command]
fn set_window_theme(app: tauri::AppHandle, dark: bool, follow: bool) {
  let chosen = (!follow).then_some(dark);
  if let Some(win) = app.get_webview_window("main") {
    apply_window_theme(&win, chosen);
  }
  if let Some(path) = window_state_path() {
    update_state(&path, |s| s.dark = chosen);
  }
}

#[tauri::command]
fn set_language(app: tauri::AppHandle, state: tauri::State<'_, AppState>, lang: String) {
  let lang = Lang::parse(&lang);
  if lang == state.menu.lang() {
    return;
  }
  let _ = state.menu.show(&app, lang);
  if let Some(path) = window_state_path() {
    update_state(&path, |s| s.lang = Some(lang.code().to_string()));
  }
}

#[tauri::command]
fn set_menu_state(state: tauri::State<'_, AppState>, menu: MenuState) {
  state.menu.apply(Some(menu));
}

/// The bar on the Dock or taskbar icon, from 0 to 1. `None` takes it away. `held`: something would
/// be lost by quitting, such as edits that are not saved.
#[tauri::command]
fn set_progress(
  app: tauri::AppHandle,
  state: tauri::State<'_, AppState>,
  fraction: Option<f64>,
  held: bool,
) {
  state.page_busy.store(held || fraction.is_some(), Ordering::SeqCst);
  if let Some(win) = app.get_webview_window("main") {
    let _ = win.set_progress_bar(ProgressBarState {
      status: Some(match fraction {
        Some(_) => ProgressBarStatus::Normal,
        None => ProgressBarStatus::None,
      }),
      progress: fraction.map(|f| (f.clamp(0.0, 1.0) * 100.0).round() as u64),
    });
  }
}

#[tauri::command]
fn set_badge(app: tauri::AppHandle, count: Option<i64>) {
  if let Some(win) = app.get_webview_window("main") {
    let _ = win.set_badge_count(count.filter(|n| *n > 0));
  }
}

/// Nobody needs to be told about what they are looking at. macOS asks for permission by itself when
/// the first notification comes.
#[tauri::command]
fn notify(app: tauri::AppHandle, title: String, body: String) {
  let seen = app
    .get_webview_window("main")
    .is_some_and(|w| w.is_focused().unwrap_or(false));
  if !seen {
    let _ = app.notification().builder().title(title).body(body).show();
  }
}

const ZOOMS: [f64; 6] = [0.8, 0.9, 1.0, 1.1, 1.25, 1.5];

/// One step larger or smaller than `now`; 0 is the normal size.
fn next_zoom(now: f64, step: i32) -> f64 {
  match step {
    0 => 1.0,
    1.. => ZOOMS.into_iter().find(|z| *z > now + 0.01).unwrap_or(ZOOMS[5]),
    _ => ZOOMS.into_iter().rev().find(|z| *z < now - 0.01).unwrap_or(ZOOMS[0]),
  }
}

fn saved_zoom() -> f64 {
  window_state_path()
    .and_then(|p| load_state(&p))
    .and_then(|s| s.zoom)
    .filter(|z| (ZOOMS[0]..=ZOOMS[5]).contains(z))
    .unwrap_or(1.0)
}

/// Returns the zoom that is now in effect. Without a step it only tells.
#[tauri::command]
fn zoom_page(app: tauri::AppHandle, step: Option<i32>) -> f64 {
  let now = saved_zoom();
  let Some(step) = step else {
    return now;
  };
  let next = next_zoom(now, step);
  if let Some(win) = focused_or_main_window(&app) {
    let _ = win.set_zoom(next);
    if win.label() == "main" {
      send_to_page(&win, "sagent:zoom", next);
    }
  }
  if let Some(path) = window_state_path() {
    update_state(&path, |s| s.zoom = Some(next));
  }
  next
}

#[tauri::command]
fn quit_asked(state: tauri::State<'_, AppState>) {
  state.quit_asked.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn quit_now(app: tauri::AppHandle) {
  app.exit(0);
}

#[tauri::command]
fn reveal_in_finder(
  state: tauri::State<'_, AppState>,
  path: String,
) -> Result<(), String> {
  let candidate = PathBuf::from(&path);
  let allowed = state
    .downloads
    .lock()
    .map(|tracker| tracker.is_revealable_path(&candidate))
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

/// A window event in the page, with `detail` as its JSON.
fn send_to_page(win: &tauri::WebviewWindow, name: &str, detail: impl serde::Serialize) {
  if let Ok(detail) = serde_json::to_string(&detail) {
    let _ = win.eval(format!(
      "window.dispatchEvent(new CustomEvent('{name}', {{ detail: {detail} }}));"
    ));
  }
}

fn bring_to_front(win: &tauri::WebviewWindow) {
  let _ = win.unminimize();
  let _ = win.show();
  let _ = win.set_focus();
}

fn on_menu_click(app: &tauri::AppHandle, id: &str) {
  match id {
    "print" => {
      if let Some(win) = focused_or_main_window(app) {
        let _ = win.print();
      }
    }
    "help-docs" => open_external_url(DOCS_URL),
    "help-issues" => open_external_url(ISSUES_URL),
    "zoom-in" => drop(zoom_page(app.clone(), Some(1))),
    "zoom-out" => drop(zoom_page(app.clone(), Some(-1))),
    "zoom-reset" => drop(zoom_page(app.clone(), Some(0))),
    "quit" => request_quit(app),
    _ => {
      let Some(win) = focused_or_main_window(app) else {
        return;
      };
      if win.label() != "main" && is_about_selection(id) {
        if id == "select-all" {
          let _ = win.eval("document.execCommand('selectAll')");
        }
        return;
      }
      if let Some(main) = app.get_webview_window("main") {
        bring_to_front(&main);
        send_to_page(&main, "sagent:menu", page_id(id));
      }
    }
  }
}

/// Quits, but asks first while something is being written. Quitting from the Dock menu and logging
/// out do not come here: tao has no hook for `applicationShouldTerminate`.
fn request_quit(app: &tauri::AppHandle) {
  let state = app.state::<AppState>();
  if state.quitting.swap(true, Ordering::SeqCst) {
    return;
  }
  let app = app.clone();
  std::thread::spawn(move || {
    let state = app.state::<AppState>();
    let engine_up = !state.starting.load(Ordering::SeqCst)
      && state
        .sidecar
        .lock()
        .ok()
        .and_then(|mut child| child.as_mut().map(|c| matches!(c.try_wait(), Ok(None))))
        .unwrap_or(false);
    let token = state.token.lock().map(|t| t.clone()).unwrap_or_default();
    let running = engine_up
      .then(|| running_changes(state.sidecar_port.load(Ordering::SeqCst), &token))
      .flatten();
    let ask = quit::decide(engine_up, running, state.page_busy.load(Ordering::SeqCst)) == Quit::Ask;
    if !(ask && ask_in_page(&app)) {
      app.exit(0);
    }
    state.quitting.store(false, Ordering::SeqCst);
  });
}

/// Returns false when the page does not react, which would leave no way to quit.
fn ask_in_page(app: &tauri::AppHandle) -> bool {
  let state = app.state::<AppState>();
  let Some(win) = app.get_webview_window("main") else {
    return false;
  };
  state.quit_asked.store(false, Ordering::SeqCst);
  bring_to_front(&win);
  send_to_page(&win, "sagent:quit", ());
  let asked_at = Instant::now();
  while asked_at.elapsed() < Duration::from_secs(5) {
    if state.quit_asked.load(Ordering::SeqCst) {
      return true;
    }
    std::thread::sleep(Duration::from_millis(50));
  }
  false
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
  if let Some(own) = std::env::var_os("SAGENT_HOME").filter(|v| !v.is_empty()) {
    return Some(PathBuf::from(own).join("window-state.json"));
  }
  let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
  Some(PathBuf::from(home).join(".storage-agent").join("window-state.json"))
}

fn restore_window_bounds_and_theme(win: &tauri::WebviewWindow) {
  let state = window_state_path().and_then(|p| load_state(&p));
  apply_window_theme(win, state.as_ref().and_then(|s| s.dark));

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
  update_state(&path, |s| {
    s.logical_width = Some(size.width.round());
    s.logical_height = Some(size.height.round());
    s.logical_x = Some(pos.x.round());
    s.logical_y = Some(pos.y.round());
  });
}

fn pick_preferred_port(force_ephemeral: bool) -> u16 {
  if let Some(addr) = (!force_ephemeral)
    .then(|| {
      TcpListener::bind(("127.0.0.1", PREFERRED_PORT))
        .and_then(|l| l.local_addr())
        .ok()
    })
    .flatten()
  {
    return addr.port();
  }
  TcpListener::bind("127.0.0.1:0")
    .and_then(|l| l.local_addr())
    .map(|a| a.port())
    .unwrap_or(PREFERRED_PORT)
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
      &["sagent", "sagent-aarch64-apple-darwin", "sagent-x86_64-apple-darwin"]
    } else {
      &["sagent", "sagent-x86_64-apple-darwin", "sagent-aarch64-apple-darwin"]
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
    #[cfg(unix)]
    let pid = child.id();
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
    #[cfg(unix)]
    {
      let _ = Command::new("kill")
        .args(["-KILL", &format!("-{pid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    }
    let _ = child.kill();
    let _ = child.wait();
  }
}

/// Starts one engine and waits until it answers its health check with our nonce.
/// On success returns its process id, start time, stderr tail and the URL to open.
fn start_engine(
  handle: &tauri::AppHandle,
  force_ephemeral: bool,
) -> Result<RunningEngine, String> {
  kill_existing_sidecar(handle);

  let port = pick_preferred_port(force_ephemeral);
  handle
    .state::<AppState>()
    .sidecar_port
    .store(port, Ordering::SeqCst);
  let token = format!("sa_{}", random_hex()?);
  let nonce = random_hex()?;
  let instance = sha256_hex(&nonce);
  let sidecar = resolve_sidecar_path(handle);
  if let Ok(mut kept) = handle.state::<AppState>().token.lock() {
    kept.clone_from(&token);
  }

  let mut cmd = Command::new(&sidecar);
  cmd
    .args(["--port", &port.to_string(), "--no-open"])
    .env("SAGENT_TOKEN", &token)
    .env("SAGENT_INSTANCE_NONCE", &nonce)
    .env("SAGENT_DESKTOP_PARENT", "1")
    .stdin(Stdio::piped())
    .stdout(Stdio::null())
    .stderr(Stdio::piped());
  #[cfg(unix)]
  cmd.process_group(0);
  let mut proc = cmd
    .spawn()
    .map_err(|err| format!("Failed to launch local engine ({}): {}", sidecar.display(), err))?;

  let stderr_tail = Arc::new(Mutex::new(Vec::new()));
  if let Some(mut stderr) = proc.stderr.take() {
    let tail_ref = Arc::clone(&stderr_tail);
    std::thread::spawn(move || {
      let mut buf = [0u8; 1024];
      while let Ok(n @ 1..) = stderr.read(&mut buf) {
        if let Ok(mut tail) = tail_ref.lock() {
          push_tail(&mut tail, &buf[..n], 2048);
        }
      }
    });
  }

  let engine = RunningEngine {
    pid: proc.id(),
    started: Instant::now(),
    stderr_tail,
    url: format!(
      "http://127.0.0.1:{}/?token={}&desktop={}",
      port,
      token,
      desktop_platform_tag()
    ),
  };
  if let Ok(mut guard) = handle.state::<AppState>().sidecar.lock() {
    *guard = Some(proc);
  }

  while engine.started.elapsed() < Duration::from_secs(15) {
    match engine.exit_status(handle) {
      EngineStatus::Running => {}
      EngineStatus::Exited(status) => return Err(engine.exit_message(&status)),
      EngineStatus::Replaced => return Err("Local Storage Agent engine was stopped.".to_string()),
    }
    if probe_health(port, &instance) {
      return Ok(engine);
    }
    std::thread::sleep(Duration::from_millis(45));
  }
  let msg = engine.with_stderr("Local Storage Agent engine did not become ready within 15 seconds");
  kill_existing_sidecar(handle);
  Err(msg)
}

struct RunningEngine {
  pid: u32,
  started: Instant,
  stderr_tail: Arc<Mutex<Vec<u8>>>,
  url: String,
}

enum EngineStatus {
  Running,
  Exited(String),
  /// Stopped on purpose: the app is quitting or another engine took its place.
  Replaced,
}

impl RunningEngine {
  fn exit_status(&self, handle: &tauri::AppHandle) -> EngineStatus {
    let state = handle.state::<AppState>();
    let Ok(mut guard) = state.sidecar.lock() else {
      return EngineStatus::Replaced;
    };
    match guard.as_mut().filter(|child| child.id() == self.pid) {
      None => EngineStatus::Replaced,
      Some(child) => match child.try_wait() {
        Ok(None) => EngineStatus::Running,
        Ok(Some(status)) => EngineStatus::Exited(status.to_string()),
        Err(err) => EngineStatus::Exited(err.to_string()),
      },
    }
  }

  fn exit_message(&self, status: &str) -> String {
    // Give the reader thread a moment to collect the last lines.
    std::thread::sleep(Duration::from_millis(50));
    self.with_stderr(&format!("Local Storage Agent engine exited ({status})"))
  }

  fn with_stderr(&self, msg: &str) -> String {
    let detail = self
      .stderr_tail
      .lock()
      .map(|tail| String::from_utf8_lossy(&tail).trim().to_string())
      .unwrap_or_default();
    if detail.is_empty() {
      format!("{msg}.")
    } else {
      format!("{msg}: {detail}")
    }
  }
}

/// Claims the right to start an engine. Released on drop.
struct StartGuard(tauri::AppHandle);

impl StartGuard {
  fn claim(handle: &tauri::AppHandle) -> Option<Self> {
    let was_starting = handle
      .state::<AppState>()
      .starting
      .swap(true, Ordering::SeqCst);
    (!was_starting).then(|| Self(handle.clone()))
  }
}

impl Drop for StartGuard {
  fn drop(&mut self) {
    self
      .0
      .state::<AppState>()
      .starting
      .store(false, Ordering::SeqCst);
  }
}

/// Starts the engine and watches it for as long as it is the current one. If it dies it is
/// restarted a bounded number of times, then the boot-error screen is shown.
fn run_engine_async(handle: tauri::AppHandle) -> bool {
  let Some(first_claim) = StartGuard::claim(&handle) else {
    return false;
  };
  if let Ok(mut err) = handle.state::<AppState>().boot_error.lock() {
    *err = None;
  }

  std::thread::spawn(move || {
    let mut claim = Some(first_claim);
    let mut budget = RestartBudget::default();
    let mut has_run = false;
    let mut force_ephemeral = false;
    let mut retried_port = false;
    loop {
      let (error, uptime) = match start_engine(&handle, force_ephemeral) {
        Ok(engine) => {
          has_run = true;
          force_ephemeral = false;
          if let (Some(win), Ok(url)) = (handle.get_webview_window("main"), engine.url.parse()) {
            let _ = win.navigate(url);
          }
          drop(claim.take());
          let status = loop {
            std::thread::sleep(Duration::from_millis(500));
            match engine.exit_status(&handle) {
              EngineStatus::Running => {}
              EngineStatus::Exited(status) => break status,
              EngineStatus::Replaced => return,
            }
          };
          let uptime = engine.started.elapsed();
          // Someone asked for a new engine at the same moment: leave it to them.
          claim = StartGuard::claim(&handle);
          if claim.is_none() {
            return;
          }
          (engine.exit_message(&status), uptime)
        }
        Err(error) => (error, Duration::ZERO),
      };
      // If first start failed on the preferred port (e.g., port raced between probe and bind),
      // retry once immediately on an OS-assigned ephemeral port before showing the boot error.
      if !has_run && !retried_port {
        retried_port = true;
        force_ephemeral = true;
        continue;
      }
      // A failed first start goes straight to the error screen, which has a retry button.
      if !has_run || !budget.allow(uptime) {
        show_boot_error_page(&handle, &error);
        return;
      }
      std::thread::sleep(Duration::from_secs(1));
    }
  });
  true
}

/// Records the error and shows it on the bundled boot page. The workbench page itself was served
/// by the dead engine, so go back to the bundled page when the window has left it.
fn show_boot_error_page(handle: &tauri::AppHandle, msg: &str) {
  report_boot_error(handle, msg);
  let boot_url = handle
    .state::<AppState>()
    .boot_url
    .lock()
    .ok()
    .and_then(|url| url.clone());
  if let (Some(win), Some(boot_url)) = (handle.get_webview_window("main"), boot_url) {
    let left = win.url().is_ok_and(|current| {
      current.scheme() != boot_url.scheme() || current.host_str() != boot_url.host_str()
    });
    if left {
      let _ = win.navigate(boot_url);
    }
  }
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
    let state = app_handle.state::<AppState>();
    let lang = state.menu.lang();
    let nav_port = Arc::clone(&state.sidecar_port);
    let popup_port = Arc::clone(&state.sidecar_port);
    let _ = WebviewWindowBuilder::new(&app_handle, "audit-report", WebviewUrl::External(url))
      .title(lang.pick("安全审计报告 — Storage Agent", "Security Audit Report — Storage Agent"))
      .inner_size(1040.0, 820.0)
      .min_inner_size(720.0, 520.0)
      .center()
      .on_navigation(move |target| {
        let port = nav_port.load(Ordering::SeqCst);
        if is_audit_report_url(target.as_str(), port)
          || target.as_str().eq_ignore_ascii_case("about:blank")
        {
          true
        } else {
          open_external_url(target.as_str());
          false
        }
      })
      .on_new_window(move |target, _features| {
        let port = popup_port.load(Ordering::SeqCst);
        if !is_local_app_url(target.as_str(), port) {
          open_external_url(target.as_str());
        }
        NewWindowResponse::Deny
      })
      .on_download(|_, _| false)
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
    // Hidden in the title bar, but Mission Control and the Window menu show it.
    .on_document_title_changed(|win, title| {
      if !title.is_empty() {
        let _ = win.set_title(&title);
      }
    })
    .on_page_load(|win, load| {
      // The new page has not said anything yet.
      if load.event() == PageLoadEvent::Started {
        let app = win.app_handle();
        let state = app.state::<AppState>();
        state.menu.apply(None);
        set_progress(app.clone(), state, None, false);
        set_badge(app.clone(), None);
      }
    })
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
      token: Mutex::default(),
      boot_error: Mutex::new(None),
      starting: AtomicBool::new(false),
      boot_url: Mutex::new(None),
      downloads,
      menu: AppMenu::default(),
      page_busy: AtomicBool::new(false),
      quitting: AtomicBool::new(false),
      quit_asked: AtomicBool::new(false),
    })
    .plugin(tauri_plugin_notification::init())
    .invoke_handler(tauri::generate_handler![
      get_boot_error,
      retry_sidecar,
      set_window_theme,
      is_window_fullscreen,
      reveal_in_finder,
      set_language,
      set_menu_state,
      set_progress,
      set_badge,
      notify,
      zoom_page,
      quit_asked,
      quit_now
    ])
    .setup(move |app| {
      let saved = window_state_path().and_then(|p| load_state(&p));
      let lang = saved.and_then(|s| s.lang).map(|l| Lang::parse(&l)).unwrap_or_default();
      let _ = app.state::<AppState>().menu.show(app.handle(), lang);
      app.on_menu_event(|app, event| on_menu_click(app, event.id().as_ref()));

      let win = create_main_window(app, Arc::clone(&window_port), Arc::clone(&window_downloads))?;
      restore_window_bounds_and_theme(&win);
      let _ = win.set_zoom(saved_zoom());
      let _ = win.show();
      let _ = win.set_focus();

      if let Ok(mut boot_url) = app.state::<AppState>().boot_url.lock() {
        *boot_url = win.url().ok();
      }
      let _ = run_engine_async(app.handle().clone());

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
      // Here closing the window quits.
      #[cfg(not(target_os = "macos"))]
      {
        api.prevent_close();
        request_quit(app_handle);
      }
    }
    #[cfg(target_os = "macos")]
    RunEvent::Reopen { .. } => {
      hide_after_fs_ref.store(false, Ordering::SeqCst);
      if let Some(win) = app_handle.get_webview_window("main") {
        bring_to_front(&win);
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

#[cfg(test)]
mod tests {
  use super::*;

  /// A command missing in one of the three places is refused, and the page cannot tell.
  #[test]
  fn the_page_may_call_every_command() {
    let source = include_str!("main.rs");
    let handlers = source.split("generate_handler![").nth(1).unwrap();
    let handlers = handlers.split(']').next().unwrap();
    let capability = include_str!("../capabilities/default.json");
    for command in handlers.split(',').map(str::trim) {
      let named = format!("\"{command}\",");
      assert!(include_str!("../build.rs").contains(&named), "build.rs: {command}");
      let allowed = format!("\"allow-{}\"", command.replace('_', "-"));
      assert!(capability.contains(&allowed), "capabilities: {command}");
    }
  }

  #[test]
  fn zoom_goes_in_steps_and_stops_at_the_ends() {
    assert_eq!(next_zoom(1.0, 1), 1.1);
    assert_eq!(next_zoom(1.0, -1), 0.9);
    assert_eq!(next_zoom(1.5, 1), 1.5);
    assert_eq!(next_zoom(0.8, -1), 0.8);
    assert_eq!(next_zoom(1.25, 0), 1.0);
  }
}
