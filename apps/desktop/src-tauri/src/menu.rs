//! The native menu.
//!
//! The contract with the page is in `web/src/desktop.ts`:
//! - the page calls `set_language("zh" | "en")` and `set_menu_state({ enabled, open })`,
//! - a click on an item the shell does not handle itself reaches the page as the window event
//!   `sagent:menu`, whose `detail` is the id of the item.

use serde::Deserialize;
use std::sync::Mutex;
use tauri::{
  menu::{
    Menu, MenuItem, MenuItemBuilder, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID,
    WINDOW_SUBMENU_ID,
  },
  AppHandle, Wry,
};

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub enum Lang {
  /// What the page starts with too.
  #[default]
  Zh,
  En,
}

impl Lang {
  pub fn parse(text: &str) -> Self {
    if text == "en" {
      Self::En
    } else {
      Self::Zh
    }
  }

  pub fn code(self) -> &'static str {
    self.pick("zh", "en")
  }

  pub fn pick<'a>(self, zh: &'a str, en: &'a str) -> &'a str {
    match self {
      Self::Zh => zh,
      Self::En => en,
    }
  }
}

/// What the page says about the menu.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct MenuState {
  /// The page items that do something now. All others are grey.
  pub enabled: Vec<String>,
  /// The panels that are open, so that the menu offers to hide them.
  #[serde(default)]
  pub open: Vec<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum When {
  /// The shell does it, or it always works.
  Always,
  /// Until the page has said what is enabled, and then as the page says.
  FromStart,
  /// Only when the page has said so.
  Told,
}
use When::{Always, FromStart, Told};

struct Item {
  id: &'static str,
  zh: &'static str,
  en: &'static str,
  /// Shortcut on a Mac. There the page sees a key first, and the menu gets what the page leaves.
  mac: &'static str,
  /// Shortcut elsewhere. There the menu comes first, so keys that edit text must not be here.
  other: &'static str,
  when: When,
}

const fn item(
  id: &'static str,
  (zh, en): (&'static str, &'static str),
  (mac, other): (&'static str, &'static str),
  when: When,
) -> Item {
  Item { id, zh, en, mac, other, when }
}

const fn both(key: &'static str) -> (&'static str, &'static str) {
  (key, key)
}

type OwnItems = Vec<(&'static Item, MenuItem<Wry>)>;
type BuiltMenu = (Menu<Wry>, OwnItems);

/// A panel is shown or hidden: the zh and en names follow "显示"/"Show" or "隐藏"/"Hide".
const PANELS: [&str; 3] = ["sidebar", "inspector", "agent"];

const ITEMS: &[Item] = &[
  item("settings", ("设置…", "Settings…"), both("CmdOrCtrl+,"), FromStart),
  item("check-updates", ("检查更新…", "Check for Updates…"), both(""), Told),
  item("quit", ("退出 Storage Agent", "Quit Storage Agent"), both("CmdOrCtrl+Q"), Always),
  item("connect", ("连接云存储…", "Connect Storage…"), both("CmdOrCtrl+N"), FromStart),
  item("new-folder", ("新建目录…", "New Folder…"), both("CmdOrCtrl+Shift+N"), Told),
  item("upload", ("上传…", "Upload…"), both("CmdOrCtrl+U"), Told),
  item("download", ("下载", "Download"), both(""), Told),
  item("delete", ("删除…", "Delete…"), ("Cmd+Backspace", ""), Told),
  item("print", ("打印…", "Print…"), both("CmdOrCtrl+P"), Always),
  item("select-all", ("全选", "Select All"), both("CmdOrCtrl+A"), Always),
  item("find", ("查找…", "Find…"), both("CmdOrCtrl+F"), Told),
  item("tab:home", ("首页", "Home"), both("CmdOrCtrl+1"), FromStart),
  item("tab:objects", ("文件", "Files"), both("CmdOrCtrl+2"), FromStart),
  item("tab:insights", ("洞察", "Insights"), both("CmdOrCtrl+3"), FromStart),
  item("tab:governance", ("治理", "Governance"), both("CmdOrCtrl+4"), FromStart),
  item("sidebar", ("侧边栏", "Sidebar"), both("CmdOrCtrl+B"), FromStart),
  item("inspector", ("检查器", "Inspector"), both("CmdOrCtrl+Alt+I"), Told),
  // With the space that Chinese puts next to a Latin word.
  item("agent", (" Agent", "Agent"), both("CmdOrCtrl+L"), FromStart),
  item("zoom-in", ("放大", "Zoom In"), both("CmdOrCtrl+="), Always),
  item("zoom-out", ("缩小", "Zoom Out"), both("CmdOrCtrl+-"), Always),
  item("zoom-reset", ("实际大小", "Actual Size"), both("CmdOrCtrl+0"), Always),
  item("refresh", ("刷新", "Refresh"), both("CmdOrCtrl+R"), FromStart),
  item("back", ("后退", "Back"), ("Cmd+[", "Alt+ArrowLeft"), Told),
  item("forward", ("前进", "Forward"), ("Cmd+]", "Alt+ArrowRight"), Told),
  item("up", ("上层目录", "Enclosing Folder"), ("Cmd+ArrowUp", "Alt+ArrowUp"), Told),
  // The same place as tab:home, from the menu that says where to go.
  item("home", ("首页", "Home"), both("CmdOrCtrl+Shift+H"), FromStart),
  item("palette", ("命令 / 问 Agent…", "Command / Ask Agent…"), both("CmdOrCtrl+K"), FromStart),
  item("help-docs", ("Storage Agent 文档", "Storage Agent Documentation"), both(""), Always),
  item("help-issues", ("反馈问题", "Report an Issue"), both(""), Always),
];

fn spec(id: &str) -> &'static Item {
  ITEMS.iter().find(|i| i.id == id).expect("a menu id of ITEMS")
}

/// What the page calls this item.
pub fn page_id(id: &str) -> &str {
  if id == "home" {
    "tab:home"
  } else {
    id
  }
}

fn is_enabled(item: &Item, state: Option<&MenuState>) -> bool {
  match (item.when, state) {
    (Always, _) | (FromStart, None) => true,
    (Told, None) => false,
    (_, Some(state)) => state.enabled.iter().any(|id| id == page_id(item.id)),
  }
}

fn label(item: &Item, lang: Lang, state: Option<&MenuState>) -> String {
  let name = lang.pick(item.zh, item.en);
  if PANELS.contains(&item.id) {
    // Before the page has spoken only the sidebar is known to be there.
    let open = state.map_or(item.id == "sidebar", |s| s.open.iter().any(|id| id == item.id));
    match (lang, open) {
      (Lang::Zh, true) => format!("隐藏{name}"),
      (Lang::Zh, false) => format!("显示{name}"),
      (Lang::En, true) => format!("Hide {name}"),
      (Lang::En, false) => format!("Show {name}"),
    }
  } else {
    name.to_string()
  }
}

/// The page does these to its own selection or place, so they are not for another window in front.
pub fn is_about_selection(id: &str) -> bool {
  matches!(
    id,
    "new-folder"
      | "upload"
      | "download"
      | "delete"
      | "select-all"
      | "find"
      | "inspector"
      | "back"
      | "forward"
      | "up"
  )
}

#[derive(Default)]
struct Shown {
  lang: Lang,
  state: Option<MenuState>,
  items: OwnItems,
}

#[derive(Default)]
pub struct AppMenu(Mutex<Shown>);

impl AppMenu {
  pub fn lang(&self) -> Lang {
    self.0.lock().map(|shown| shown.lang).unwrap_or_default()
  }

  /// Builds the menu in this language. Clicks still pending on the old one have the same ids.
  pub fn show(&self, app: &AppHandle, lang: Lang) -> tauri::Result<()> {
    let state = self.0.lock().ok().and_then(|shown| shown.state.clone());
    let builder = Builder { app, lang, state: state.as_ref(), items: Vec::new() };
    let (menu, items) = builder.build()?;
    app.set_menu(menu)?;
    if let Ok(mut shown) = self.0.lock() {
      *shown = Shown { lang, state, items };
    }
    Ok(())
  }

  /// `None` when a new page loads, which has not said anything yet.
  pub fn apply(&self, state: Option<MenuState>) {
    // The items are changed on the main thread, so do not hold the lock meanwhile.
    let (lang, items) = {
      let Ok(mut shown) = self.0.lock() else {
        return;
      };
      if shown.state == state {
        return;
      }
      shown.state = state.clone();
      (shown.lang, shown.items.clone())
    };
    for (item, handle) in items.iter().filter(|(item, _)| item.when != Always) {
      let _ = handle.set_enabled(is_enabled(item, state.as_ref()));
      if PANELS.contains(&item.id) {
        let _ = handle.set_text(label(item, lang, state.as_ref()));
      }
    }
  }
}

enum Entry {
  Own(&'static str),
  System(PredefinedMenuItem<Wry>),
  Line,
}
use Entry::{Line, Own, System};

struct Builder<'a> {
  app: &'a AppHandle,
  lang: Lang,
  state: Option<&'a MenuState>,
  items: OwnItems,
}

impl Builder<'_> {
  fn own(&mut self, id: &str) -> tauri::Result<MenuItem<Wry>> {
    let item = spec(id);
    let mut builder = MenuItemBuilder::with_id(item.id, label(item, self.lang, self.state))
      .enabled(is_enabled(item, self.state));
    let key = if cfg!(target_os = "macos") { item.mac } else { item.other };
    if !key.is_empty() {
      builder = builder.accelerator(key);
    }
    let built = builder.build(self.app)?;
    self.items.push((item, built.clone()));
    Ok(built)
  }

  fn fill(&mut self, menu: Submenu<Wry>, entries: Vec<Entry>) -> tauri::Result<Submenu<Wry>> {
    for entry in entries {
      match entry {
        Own(id) => menu.append(&self.own(id)?)?,
        System(item) => menu.append(&item)?,
        Line => menu.append(&PredefinedMenuItem::separator(self.app)?)?,
      }
    }
    Ok(menu)
  }

  fn build(mut self) -> tauri::Result<BuiltMenu> {
    let (app, lang) = (self.app, self.lang);
    let mac = cfg!(target_os = "macos");
    let t = |zh: &'static str, en: &'static str| Some(lang.pick(zh, en));
    let menu = Menu::new(app)?;

    if mac {
      let entries = vec![
        System(PredefinedMenuItem::about(
          app,
          t("关于 Storage Agent", "About Storage Agent"),
          None,
        )?),
        Own("check-updates"),
        Line,
        Own("settings"),
        Line,
        System(PredefinedMenuItem::services(app, t("服务", "Services"))?),
        Line,
        System(PredefinedMenuItem::hide(app, t("隐藏 Storage Agent", "Hide Storage Agent"))?),
        System(PredefinedMenuItem::hide_others(app, t("隐藏其他", "Hide Others"))?),
        System(PredefinedMenuItem::show_all(app, t("全部显示", "Show All"))?),
        Line,
        Own("quit"),
      ];
      menu.append(&self.fill(Submenu::new(app, "Storage Agent", true)?, entries)?)?;
    }

    let mut entries = vec![
      Own("connect"),
      Line,
      Own("new-folder"),
      Own("upload"),
      Line,
      Own("download"),
      Own("delete"),
      Line,
      Own("print"),
      Line,
      System(PredefinedMenuItem::close_window(app, t("关闭窗口", "Close Window"))?),
    ];
    if !mac {
      entries.extend([Line, Own("settings"), Own("check-updates"), Line, Own("quit")]);
    }
    menu.append(&self.fill(Submenu::new(app, lang.pick("文件", "File"), true)?, entries)?)?;

    // These act on the text field or the selected text. Only on a Mac does a key reach the page
    // before the menu, so only there can the item also select files.
    let select_all = if mac {
      Own("select-all")
    } else {
      System(PredefinedMenuItem::select_all(app, t("全选", "Select All"))?)
    };
    let entries = vec![
      System(PredefinedMenuItem::undo(app, t("撤销", "Undo"))?),
      System(PredefinedMenuItem::redo(app, t("重做", "Redo"))?),
      Line,
      System(PredefinedMenuItem::cut(app, t("剪切", "Cut"))?),
      System(PredefinedMenuItem::copy(app, t("拷贝", "Copy"))?),
      System(PredefinedMenuItem::paste(app, t("粘贴", "Paste"))?),
      select_all,
      Line,
      Own("find"),
    ];
    menu.append(&self.fill(Submenu::new(app, lang.pick("编辑", "Edit"), true)?, entries)?)?;

    let mut entries = vec![
      Own("tab:home"),
      Own("tab:objects"),
      Own("tab:insights"),
      Own("tab:governance"),
      Line,
      Own("sidebar"),
      Own("inspector"),
      Own("agent"),
      Line,
      Own("zoom-in"),
      Own("zoom-out"),
      Own("zoom-reset"),
      Line,
      Own("refresh"),
    ];
    if mac {
      let full_screen = PredefinedMenuItem::fullscreen(app, t("进入全屏幕", "Enter Full Screen"))?;
      entries.extend([Line, System(full_screen)]);
    }
    menu.append(&self.fill(Submenu::new(app, lang.pick("显示", "View"), true)?, entries)?)?;

    let entries =
      vec![Own("back"), Own("forward"), Own("up"), Line, Own("home"), Line, Own("palette")];
    menu.append(&self.fill(Submenu::new(app, lang.pick("前往", "Go"), true)?, entries)?)?;

    let mut entries = vec![
      System(PredefinedMenuItem::minimize(app, t("最小化", "Minimize"))?),
      System(PredefinedMenuItem::maximize(app, t("缩放", "Zoom"))?),
    ];
    if mac {
      let front =
        PredefinedMenuItem::bring_all_to_front(app, t("前置全部窗口", "Bring All to Front"))?;
      entries.extend([Line, System(front)]);
    }
    // With these ids macOS adds its own parts: the open windows, and a search field.
    let window = Submenu::with_id(app, WINDOW_SUBMENU_ID, lang.pick("窗口", "Window"), true)?;
    menu.append(&self.fill(window, entries)?)?;
    let help = Submenu::with_id(app, HELP_SUBMENU_ID, lang.pick("帮助", "Help"), true)?;
    menu.append(&self.fill(help, vec![Own("help-docs"), Own("help-issues")])?)?;

    Ok((menu, self.items))
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::collections::HashSet;

  fn state(enabled: &[&str], open: &[&str]) -> MenuState {
    let owned = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect();
    MenuState { enabled: owned(enabled), open: owned(open) }
  }

  #[test]
  fn ids_and_shortcuts_are_unique() {
    let mut ids = HashSet::new();
    let (mut mac, mut other) = (HashSet::new(), HashSet::new());
    for item in ITEMS {
      assert!(ids.insert(item.id), "{}", item.id);
      assert!(item.mac.is_empty() || mac.insert(item.mac), "{}", item.mac);
      assert!(item.other.is_empty() || other.insert(item.other), "{}", item.other);
    }
  }

  #[test]
  fn the_page_decides_what_is_grey() {
    let on = |id: &str, s: Option<&MenuState>| is_enabled(spec(id), s);
    // Nothing said yet: what needs a place or a selection is grey.
    assert!(on("connect", None) && on("quit", None));
    assert!(!on("delete", None) && !on("up", None));

    let files = state(&["delete", "up"], &[]);
    assert!(on("delete", Some(&files)) && on("up", Some(&files)));
    assert!(!on("connect", Some(&files)) && !on("download", Some(&files)));
    // Never up to the page.
    assert!(on("quit", Some(&files)) && on("zoom-in", Some(&files)));
    // Two items, one place.
    assert!(on("home", Some(&state(&["tab:home"], &[]))));
  }

  #[test]
  fn panels_say_what_a_click_will_do() {
    let text = |id: &str, lang, s: &MenuState| label(spec(id), lang, Some(s));
    let s = state(&[], &["inspector"]);
    assert_eq!(text("inspector", Lang::En, &s), "Hide Inspector");
    assert_eq!(text("sidebar", Lang::En, &s), "Show Sidebar");
    assert_eq!(text("inspector", Lang::Zh, &s), "隐藏检查器");
    assert_eq!(label(spec("sidebar"), Lang::Zh, None), "隐藏侧边栏");
  }

  #[test]
  fn reads_what_the_page_sends() {
    let sent: MenuState = serde_json::from_str(r#"{"enabled":["up"]}"#).unwrap();
    assert_eq!(sent, state(&["up"], &[]));
    assert_eq!((Lang::parse("en"), Lang::parse("zh")), (Lang::En, Lang::Zh));
  }

  #[test]
  fn another_window_in_front_is_safe_from_keys_about_files() {
    for id in ["delete", "upload", "back", "select-all"] {
      assert!(is_about_selection(id), "{id}");
    }
    for id in ["settings", "tab:insights", "sidebar"] {
      assert!(!is_about_selection(id), "{id}");
    }
  }
}
