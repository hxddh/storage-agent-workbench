use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

static STATE_LOCK: Mutex<()> = Mutex::new(());
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

pub const MIN_LOGICAL_WIDTH: f64 = 960.0;
pub const MIN_LOGICAL_HEIGHT: f64 = 640.0;
pub const MAX_LOGICAL_WIDTH: f64 = 6000.0;
pub const MAX_LOGICAL_HEIGHT: f64 = 4000.0;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WindowState {
  /// Logical DPI-independent bounds (preferred in v58.3+)
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub logical_width: Option<f64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub logical_height: Option<f64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub logical_x: Option<f64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub logical_y: Option<f64>,
  /// Persisted UI theme so native window background matches before first show
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub dark: Option<bool>,
  /// Language of the menu before the page has loaded: "zh" or "en"
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub lang: Option<String>,
  /// Zoom of the page, 1.0 when absent
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub zoom: Option<f64>,
  /// Legacy v58.2 physical fields kept read-compatible for smooth upgrades
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub width: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub height: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub x: Option<i32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub y: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MonitorWorkArea {
  pub x: f64,
  pub y: f64,
  pub width: f64,
  pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClampedBounds {
  pub width: f64,
  pub height: f64,
  pub x: Option<f64>,
  pub y: Option<f64>,
}

fn load_state_unlocked(path: &Path) -> Option<WindowState> {
  let raw = fs::read_to_string(path).ok()?;
  serde_json::from_str::<WindowState>(&raw).ok()
}

fn save_state_atomic_unlocked(path: &Path, state: &WindowState) -> std::io::Result<()> {
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent)?;
  }
  let json = serde_json::to_string_pretty(state)
    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
  let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
  let tmp = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), seq));
  fs::write(&tmp, json)?;
  fs::rename(&tmp, path)?;
  Ok(())
}

pub fn load_state(path: &Path) -> Option<WindowState> {
  let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  load_state_unlocked(path)
}

#[cfg(test)]
pub fn save_state_atomic(path: &Path, state: &WindowState) -> std::io::Result<()> {
  let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  save_state_atomic_unlocked(path, state)
}

/// Changes one thing and keeps the rest.
pub fn update_state(path: &Path, change: impl FnOnce(&mut WindowState)) {
  let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let mut state = load_state_unlocked(path).unwrap_or_default();
  change(&mut state);
  let _ = save_state_atomic_unlocked(path, &state);
}

pub fn clamp_bounds_to_monitors(
  state: &WindowState,
  monitors: &[MonitorWorkArea],
  primary_scale_factor: f64,
) -> Option<ClampedBounds> {
  let scale = if primary_scale_factor.is_finite() && primary_scale_factor > 0.0 {
    primary_scale_factor
  } else {
    1.0
  };

  let raw_w = state
    .logical_width
    .or_else(|| state.width.map(|w| f64::from(w) / scale))?;
  let raw_h = state
    .logical_height
    .or_else(|| state.height.map(|h| f64::from(h) / scale))?;

  if !raw_w.is_finite()
    || !raw_h.is_finite()
    || raw_w < MIN_LOGICAL_WIDTH
    || raw_w > MAX_LOGICAL_WIDTH
    || raw_h < MIN_LOGICAL_HEIGHT
    || raw_h > MAX_LOGICAL_HEIGHT
  {
    return None;
  }

  let raw_x = state
    .logical_x
    .or_else(|| state.x.map(|x| f64::from(x) / scale));
  let raw_y = state
    .logical_y
    .or_else(|| state.y.map(|y| f64::from(y) / scale));

  if let Some((x, y)) = raw_x.zip(raw_y).filter(|(x, y)| x.is_finite() && y.is_finite()) {
    // Find monitor whose work area contains at least the titlebar anchor.
    if let Some(m) = monitors.iter().find(|m| {
      x >= m.x - 80.0
        && x < m.x + m.width - 120.0
        && y >= m.y - 20.0
        && y < m.y + m.height - 120.0
    }) {
      let clamped_w = raw_w.min(m.width).max(MIN_LOGICAL_WIDTH.min(m.width));
      let clamped_h = raw_h.min(m.height).max(MIN_LOGICAL_HEIGHT.min(m.height));
      let max_x = (m.x + m.width - clamped_w).max(m.x);
      let max_y = (m.y + m.height - clamped_h).max(m.y);
      return Some(ClampedBounds {
        width: clamped_w,
        height: clamped_h,
        x: Some(x.clamp(m.x, max_x)),
        y: Some(y.clamp(m.y, max_y)),
      });
    }
  }

  // Off-screen (e.g. disconnected external monitor): preserve clamped size and center window.
  let (w, h) = if let Some(first) = monitors.first() {
    (
      raw_w.min(first.width).max(MIN_LOGICAL_WIDTH.min(first.width)),
      raw_h.min(first.height).max(MIN_LOGICAL_HEIGHT.min(first.height)),
    )
  } else {
    (raw_w, raw_h)
  };
  Some(ClampedBounds {
    width: w,
    height: h,
    x: None,
    y: None,
  })
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::time::{SystemTime, UNIX_EPOCH};

  #[test]
  fn clamps_retina_logical_bounds_within_work_area() {
    let monitors = [MonitorWorkArea {
      x: 0.0,
      y: 25.0, // macOS menu bar height
      width: 1512.0,
      height: 920.0,
    }];

    // Valid logical bounds partially overflowing right edge
    let st = WindowState {
      logical_width: Some(1360.0),
      logical_height: Some(860.0),
      logical_x: Some(400.0),
      logical_y: Some(40.0),
      dark: Some(false),
      ..Default::default()
    };
    let clamped = clamp_bounds_to_monitors(&st, &monitors, 2.0).unwrap();
    assert_eq!(clamped.width, 1360.0);
    assert_eq!(clamped.height, 860.0);
    assert_eq!(clamped.x, Some(152.0)); // clamped to 1512 - 1360
    assert_eq!(clamped.y, Some(40.0));

    // Disconnected external monitor -> centers (x/y None)
    let offscreen = WindowState {
      logical_width: Some(1280.0),
      logical_height: Some(800.0),
      logical_x: Some(2600.0),
      logical_y: Some(100.0),
      ..Default::default()
    };
    let centered = clamp_bounds_to_monitors(&offscreen, &monitors, 2.0).unwrap();
    assert_eq!(centered.width, 1280.0);
    assert_eq!(centered.height, 800.0);
    assert!(centered.x.is_none());
    assert!(centered.y.is_none());

    // Legacy v58.2 physical coordinates on 2x Retina display
    let legacy = WindowState {
      width: Some(2720),
      height: Some(1720),
      x: Some(100),
      y: Some(120),
      ..Default::default()
    };
    let migrated = clamp_bounds_to_monitors(&legacy, &monitors, 2.0).unwrap();
    assert_eq!(migrated.width, 1360.0);
    assert_eq!(migrated.height, 860.0);
    assert_eq!(migrated.x, Some(50.0));
    assert_eq!(migrated.y, Some(60.0));
  }

  #[test]
  fn update_keeps_everything_else() {
    let nanos = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .map(|d| d.as_nanos())
      .unwrap_or(0);
    let path = std::env::temp_dir()
      .join(format!("sagent-bounds-test-{}-{}", std::process::id(), nanos))
      .join("window-state.json");

    let initial = WindowState {
      logical_width: Some(1400.0),
      logical_height: Some(880.0),
      logical_x: Some(80.0),
      logical_y: Some(60.0),
      dark: Some(true),
      ..Default::default()
    };
    save_state_atomic(&path, &initial).unwrap();
    update_state(&path, |s| s.dark = Some(false));
    update_state(&path, |s| s.lang = Some("en".to_string()));

    let loaded = load_state(&path).unwrap();
    assert_eq!(loaded.dark, Some(false));
    assert_eq!(loaded.lang.as_deref(), Some("en"));
    assert_eq!(loaded.logical_width, Some(1400.0));
    assert_eq!(loaded.logical_x, Some(80.0));

    if let Some(parent) = path.parent() {
      let _ = fs::remove_dir_all(parent);
    }
  }
}
