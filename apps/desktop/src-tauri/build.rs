/// The page comes from the local engine, which Tauri treats as a remote address: it may only call
/// what capabilities/default.json allows, and a permission exists only for the commands named here.
const COMMANDS: &[&str] = &[
  "get_boot_error",
  "retry_sidecar",
  "set_window_theme",
  "is_window_fullscreen",
  "reveal_in_finder",
  "set_language",
  "set_menu_state",
  "set_progress",
  "set_badge",
  "notify",
  "zoom_page",
  "quit_asked",
  "quit_now",
];

fn main() {
  let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
  tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
    .expect("the Tauri build step failed")
}
