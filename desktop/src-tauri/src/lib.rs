//! sessiontrace for macOS: a menu bar app around the sessiontrace engine.
//!
//! - The engine is the npm package's own `cli.js`, run by a bundled Node.js (no install needed).
//! - `serve` runs on loopback while the app is open; the dashboard window shows it, and it can
//!   also be opened in the browser.
//! - The bundled welcome/settings pages are the only ones that may call the app (capabilities/).
//! - Nothing leaves the Mac except the optional update check against GitHub releases.

mod engine;
mod hooks;
mod settings;
mod summary;

use engine::{Engine, EnginePaths};
use hooks::Provider;
use serde::Serialize;
use settings::Settings;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_opener::OpenerExt as _;

const TRAY_ID: &str = "main";
const REFRESH_EVERY: Duration = Duration::from_secs(60);
const MAX_LIVE_ROWS: usize = 5;
const RELEASES_URL: &str = "https://github.com/aicraft-sdk/sessiontrace/releases/latest";
/// Updates are signed with the key whose public half is compiled in by CI (TAURI_UPDATER_PUBKEY).
/// A build without it (a local build) never checks for updates.
const UPDATER_PUBKEY: Option<&str> = option_env!("TAURI_UPDATER_PUBKEY");
/// The update feed. CI can point a test build at another feed (SESSIONTRACE_UPDATER_ENDPOINT, never for a release)
/// so an update can be tried on a real Mac without publishing a release.
const UPDATER_ENDPOINT: &str = match option_env!("SESSIONTRACE_UPDATER_ENDPOINT") {
    Some(url) => url,
    None => "https://github.com/aicraft-sdk/sessiontrace/releases/latest/download/latest.json",
};
/// How often the app looks again while it keeps running (menu bar apps stay open for weeks).
const RECHECK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
/// The dashboard page asks the app to open Settings by navigating here; the app opens the window instead.
const OPEN_SETTINGS_PATH: &str = "/__app/settings";

struct AppState {
    engine: Arc<Engine>,
    /// Set when the last window was just closed, so the exit request that follows only hides the
    /// app in the menu bar. Any other exit request (Quit in the app menu, the Dock or the tray) quits.
    last_window_closed: std::sync::atomic::AtomicBool,
    settings: Mutex<Settings>,
    config_dir: PathBuf,
    home: PathBuf,
    translocated: bool,
    updates: Mutex<UpdateState>,
    update_loop_started: std::sync::atomic::AtomicBool,
}

/// What the last update check found. Kept so the menu, Settings and the dashboard can offer it.
#[derive(Default)]
struct UpdateState {
    available: Option<tauri_plugin_updater::Update>,
    /// The version the startup/daily check already asked about in this run: it asks once, then waits in the menu.
    asked: Option<String>,
}

impl AppState {
    fn update_settings(&self, f: impl FnOnce(&mut Settings)) -> Result<Settings, String> {
        let mut s = self.settings.lock().unwrap();
        f(&mut s);
        settings::save(&self.config_dir, &s).map_err(|e| format!("could not save settings: {e}"))?;
        Ok(s.clone())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UiState {
    version: String,
    dashboard_url: String,
    translocated: bool,
    tools: Vec<hooks::ToolState>,
    open_at_login: bool,
    check_updates: bool,
    updates_supported: bool,
    /// The newer version the last check found, if any.
    latest_version: Option<String>,
    onboarded: bool,
    data_folder: String,
    logs_folder: String,
    /// Set when the engine does not answer: shown on the welcome and settings pages.
    engine_problem: Option<String>,
}

fn ui_state(app: &AppHandle) -> UiState {
    let st = app.state::<AppState>();
    let s = st.settings.lock().unwrap().clone();
    UiState {
        version: app.package_info().version.to_string(),
        dashboard_url: st.engine.base_url(),
        translocated: st.translocated,
        tools: Provider::ALL.iter().map(|p| hooks::status(&st.engine, *p, &st.home)).collect(),
        open_at_login: app.autolaunch().is_enabled().unwrap_or(false),
        check_updates: s.check_updates,
        updates_supported: UPDATER_PUBKEY.is_some(),
        latest_version: available_version(app),
        onboarded: s.onboarded,
        data_folder: format!("~/.cache/{}", data_dir_name(&st.home)),
        logs_folder: app.path().app_log_dir().map(|p| p.display().to_string()).unwrap_or_default(),
        engine_problem: st.engine.failure().or_else(|| {
            st.engine.get("/api/hooks/status?provider=claude&scope=user").err().map(|e| format!("the sessiontrace engine is not answering ({e})"))
        }),
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_state(app: AppHandle) -> Result<UiState, String> {
    blocking(move || ui_state(&app)).await
}

#[tauri::command]
async fn connect(app: AppHandle, tool: String) -> Result<UiState, String> {
    let provider = Provider::parse(&tool)?;
    blocking(move || {
        let st = app.state::<AppState>();
        if st.translocated {
            return Err("Move sessiontrace to your Applications folder first, then open it from there.".to_string());
        }
        hooks::connect(&st.engine, provider)?;
        let cmd = st.engine.paths().hook_command()?;
        st.update_settings(|s| {
            s.connected.set(provider, true);
            s.hook_command = Some(cmd);
        })?;
        Ok(ui_state(&app))
    })
    .await?
}

#[tauri::command]
async fn disconnect(app: AppHandle, tool: String) -> Result<UiState, String> {
    let provider = Provider::parse(&tool)?;
    blocking(move || {
        let st = app.state::<AppState>();
        hooks::disconnect(&st.engine, provider)?;
        st.update_settings(|s| s.connected.set(provider, false))?;
        Ok(ui_state(&app))
    })
    .await?
}

#[tauri::command]
fn set_open_at_login(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let launcher = app.autolaunch();
    if enabled { launcher.enable() } else { launcher.disable() }.map_err(|e| e.to_string())?;
    launcher.is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_check_updates(app: AppHandle, enabled: bool) -> Result<bool, String> {
    app.state::<AppState>().update_settings(|s| s.check_updates = enabled).map(|s| s.check_updates)
}

#[tauri::command]
fn finish_onboarding(app: AppHandle) -> Result<(), String> {
    app.state::<AppState>().update_settings(|s| s.onboarded = true)?;
    // The first update check waits for the welcome screen, where the user saw (and maybe unticked) the box.
    start_update_loop(&app);
    if let Some(w) = app.get_webview_window("welcome") {
        let _ = w.close();
    }
    open_dashboard_window(&app);
    Ok(())
}

/// The engine's cache folder name: `sessiontrace`, or the old `tokentracker` while only that one exists (an engine
/// from before the rename, or one that has not run yet to move it).
fn data_dir_name(home: &std::path::Path) -> &'static str {
    let cache = home.join(".cache");
    if !cache.join("sessiontrace").exists() && cache.join("tokentracker").is_dir() { "tokentracker" } else { "sessiontrace" }
}

#[tauri::command]
fn open_dashboard(app: AppHandle) {
    open_dashboard_window(&app);
}

#[tauri::command]
fn open_in_browser(app: AppHandle) -> Result<(), String> {
    let url = app.state::<AppState>().engine.base_url();
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_data_folder(app: AppHandle) -> Result<(), String> {
    let st = app.state::<AppState>();
    let dir = st.home.join(".cache").join(data_dir_name(&st.home));
    let _ = std::fs::create_dir_all(&dir);
    app.opener().open_path(dir.display().to_string(), None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_logs_folder(app: AppHandle) -> Result<(), String> {
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    let _ = std::fs::create_dir_all(&dir);
    app.opener().open_path(dir.display().to_string(), None::<&str>).map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCheck {
    current: String,
    /// The newer version, or None when this is the latest.
    latest: Option<String>,
}

/// Settings' Check for Updates button: reports in the page, no dialogs.
#[tauri::command]
async fn check_updates(app: AppHandle) -> Result<UpdateCheck, String> {
    let found = find_update(&app).await?;
    Ok(UpdateCheck { current: app.package_info().version.to_string(), latest: found.map(|u| u.version) })
}

/// Settings' Update button: installs the version the last check found and restarts.
#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    let stored = app.state::<AppState>().updates.lock().unwrap().available.clone();
    let update = match stored {
        Some(u) => u,
        None => find_update(&app).await?.ok_or("sessiontrace is up to date.")?,
    };
    install_and_restart(&app, update).await
}

// ── windows ─────────────────────────────────────────────────────────────────

fn show_dock_icon(app: &AppHandle, visible: bool) {
    #[cfg(target_os = "macos")]
    {
        let policy = if visible { tauri::ActivationPolicy::Regular } else { tauri::ActivationPolicy::Accessory };
        let _ = app.set_activation_policy(policy);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, visible);
}

fn focus_or<F: FnOnce() -> tauri::Result<tauri::WebviewWindow>>(app: &AppHandle, label: &str, build: F) {
    show_dock_icon(app, true);
    if let Some(st) = app.try_state::<AppState>() {
        st.last_window_closed.store(false, std::sync::atomic::Ordering::SeqCst);
    }
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    match build() {
        Ok(w) => {
            let _ = w.set_focus();
        }
        Err(e) => eprintln!("could not open the {label} window: {e}"),
    }
}

fn open_dashboard_window(app: &AppHandle) {
    open_dashboard_at(app, "");
}

/// Opens (or focuses) the dashboard at a page, like "#/alerts". A new window starts there; an open one is moved.
/// `hash` is built by the caller from fixed text and ids that `summary::safe_session_id` has checked.
fn open_dashboard_at(app: &AppHandle, hash: &str) {
    let base = app.state::<AppState>().engine.base_url();
    let Ok(url) = format!("{base}/{hash}").parse::<tauri::Url>() else { return };
    if !hash.is_empty() {
        if let Some(w) = app.get_webview_window("dashboard") {
            let _ = w.eval(format!("location.hash = {}", serde_json::to_string(hash).unwrap_or_default()));
        }
    }
    let opener = app.clone();
    let origin = url.origin();
    focus_or(app, "dashboard", || {
        WebviewWindowBuilder::new(app, "dashboard", WebviewUrl::External(url.clone()))
            .title("sessiontrace")
            .inner_size(1280.0, 820.0)
            .min_inner_size(800.0, 500.0)
            // The page cannot call the app (no capabilities); the app tells it what it needs: that it runs in the
            // app's window (so it may ask for Settings) and any update the last check found.
            .on_page_load(|w, payload| {
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                    notify_dashboard(&w.app_handle().clone());
                }
            })
            // The dashboard stays on the local engine; any other link opens in the browser.
            .on_navigation(move |to| {
                if to.origin() == origin && to.path() == OPEN_SETTINGS_PATH {
                    let h = opener.clone();
                    let _ = opener.run_on_main_thread(move || open_settings_window(&h));
                    return false;
                }
                if to.origin() == origin {
                    return true;
                }
                if matches!(to.scheme(), "http" | "https") {
                    let _ = opener.opener().open_url(to.as_str(), None::<&str>);
                }
                false
            })
            .build()
    });
}

fn open_welcome_window(app: &AppHandle) {
    focus_or(app, "welcome", || {
        WebviewWindowBuilder::new(app, "welcome", WebviewUrl::App("welcome.html".into()))
            .title("Welcome to sessiontrace")
            .inner_size(620.0, 720.0)
            .min_inner_size(520.0, 560.0)
            .build()
    });
}

fn open_settings_window(app: &AppHandle) {
    focus_or(app, "settings", || {
        WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
            .title("sessiontrace Settings")
            .inner_size(620.0, 720.0)
            .min_inner_size(520.0, 560.0)
            .build()
    });
}

// ── menu bar ────────────────────────────────────────────────────────────────

fn build_menu(app: &AppHandle, s: Option<&summary::Summary>) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    match s {
        Some(s) => {
            menu.append(&MenuItem::with_id(app, "today", summary::today_line(s), false, None::<&str>)?)?;
            for (id, line) in [("week", summary::week_line(s)), ("month", summary::month_line(s)), ("top", summary::top_line(s))] {
                if let Some(line) = line {
                    menu.append(&MenuItem::with_id(app, id, line, false, None::<&str>)?)?;
                }
            }
            if let Some(line) = summary::alerts_line(s) {
                menu.append(&MenuItem::with_id(app, "open-alerts", line, true, None::<&str>)?)?;
            }
            menu.append(&MenuItem::with_id(app, "live", summary::live_line(s), false, None::<&str>)?)?;
            // A live session with a usable id opens its timeline when clicked; without one the row is plain text.
            for (i, row) in summary::live_rows(s, MAX_LIVE_ROWS).into_iter().enumerate() {
                let id = s.live.sessions.get(i).and_then(|x| summary::safe_session_id(&x.session_id));
                let (menu_id, enabled) = match id {
                    Some(id) => (format!("live:{id}"), true),
                    None => (format!("live-{i}"), false),
                };
                menu.append(&MenuItem::with_id(app, menu_id, format!("    {row}"), enabled, None::<&str>)?)?;
            }
        }
        None => menu.append(&MenuItem::with_id(app, "today", "Loading today's usage…", false, None::<&str>)?)?,
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "open-dashboard", "Open Dashboard", true, Some("CmdOrCtrl+D"))?)?;
    menu.append(&MenuItem::with_id(app, "open-browser", "Open in Browser", true, None::<&str>)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?)?;
    if UPDATER_PUBKEY.is_some() {
        match available_version(app) {
            Some(v) => menu.append(&MenuItem::with_id(app, "install-update", format!("Update to {v}…"), true, None::<&str>)?)?,
            None => menu.append(&MenuItem::with_id(app, "check-updates", "Check for Updates…", true, None::<&str>)?)?,
        }
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "version", version_line(&app.package_info().version.to_string()), false, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Quit sessiontrace", true, Some("CmdOrCtrl+Q"))?)?;
    Ok(menu)
}

/// The macOS app menu (the bar at the top while a window is open). Quit is our own item so it
/// always quits, and Settings and the dashboard are reachable without the menu bar icon.
fn build_app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let about = AboutMetadata {
        name: Some("sessiontrace".into()),
        version: Some(app.package_info().version.to_string()),
        website: Some("https://github.com/aicraft-sdk/sessiontrace".into()),
        website_label: Some("github.com/aicraft-sdk/sessiontrace".into()),
        ..Default::default()
    };
    let app_menu = Submenu::with_items(
        app,
        "sessiontrace",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About sessiontrace"), Some(about))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "app-settings", "Settings…", true, Some("CmdOrCtrl+,"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("Hide sessiontrace"))?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "app-quit", "Quit sessiontrace", true, Some("CmdOrCtrl+Q"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(app, "app-open-dashboard", "Open Dashboard", true, Some("CmdOrCtrl+D"))?,
            &MenuItem::with_id(app, "app-open-browser", "Open in Browser", true, None::<&str>)?,
            &MenuItem::with_id(app, "app-reload", "Reload", true, Some("CmdOrCtrl+R"))?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, Some("Zoom"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &edit, &view, &window])
}

fn on_app_menu(app: &AppHandle, id: &str) {
    match id {
        "app-settings" => open_settings_window(app),
        "app-open-dashboard" => open_dashboard_window(app),
        "app-open-browser" => {
            let _ = open_in_browser(app.clone());
        }
        "app-reload" => {
            for w in app.webview_windows().values() {
                if w.is_focused().unwrap_or(false) {
                    let _ = w.eval("location.reload()");
                }
            }
        }
        "app-quit" => app.exit(0),
        _ => {}
    }
}

fn on_menu(app: &AppHandle, id: &str) {
    match id {
        "open-dashboard" => open_dashboard_window(app),
        "open-alerts" => open_dashboard_at(app, "#/alerts"),
        id if id.starts_with("live:") => {
            if let Some(sid) = summary::safe_session_id(&id["live:".len()..]) {
                open_dashboard_at(app, &format!("#/timeline/{sid}?mode=diagram"));
            }
        }
        "open-browser" => {
            let _ = open_in_browser(app.clone());
        }
        "settings" => open_settings_window(app),
        "check-updates" | "install-update" => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = check_for_update(&app, true).await;
            });
        }
        "quit" => app.exit(0),
        _ => {}
    }
}

fn refresh_tray(app: &AppHandle) {
    let body = app.state::<AppState>().engine.get("/api/app/summary.json");
    let parsed = body.ok().and_then(|b| summary::parse(&b).ok());
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    if let Ok(menu) = build_menu(app, parsed.as_ref()) {
        let _ = tray.set_menu(Some(menu));
    }
    #[cfg(target_os = "macos")]
    let _ = tray.set_title(parsed.as_ref().map(summary::title));
    let tip = parsed.as_ref().map(summary::today_line).unwrap_or_else(|| "sessiontrace".into());
    let _ = tray.set_tooltip(Some(tip));
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
    TrayIconBuilder::with_id(TRAY_ID)
        // Template image: macOS tints it for light and dark menu bars.
        .icon_templated(icon)
        .tooltip("sessiontrace")
        .menu(&build_menu(app, None)?)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .build(app)?;
    let handle = app.clone();
    std::thread::spawn(move || loop {
        refresh_tray(&handle);
        std::thread::sleep(REFRESH_EVERY);
    });
    Ok(())
}

// ── updates ─────────────────────────────────────────────────────────────────

fn version_line(version: &str) -> String {
    format!("sessiontrace {version}")
}

fn available_version(app: &AppHandle) -> Option<String> {
    app.try_state::<AppState>()?.updates.lock().unwrap().available.as_ref().map(|u| u.version.clone())
}

/// Tells an open dashboard window that it runs inside the app, and about a found update (its version badge).
fn notify_dashboard(app: &AppHandle) {
    let Some(w) = app.get_webview_window("dashboard") else { return };
    let latest = serde_json::to_string(&available_version(app)).unwrap_or_else(|_| "null".into());
    let _ = w.eval(format!(
        "window.__ST_APP_WINDOW = true; window.dispatchEvent(new CustomEvent('st-app-update', {{ detail: {{ latest: {latest} }} }}))"
    ));
}

/// Asks the feed for a newer version and remembers the answer for the menu, Settings and the dashboard.
async fn find_update(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri_plugin_updater::UpdaterExt;
    if UPDATER_PUBKEY.is_none() {
        return Err("This build does not check for updates.".into());
    }
    let endpoint: tauri::Url = UPDATER_ENDPOINT.parse().map_err(|e: url::ParseError| e.to_string())?;
    let updater = app.updater_builder().endpoints(vec![endpoint]).map_err(|e| e.to_string())?.build().map_err(|e| e.to_string())?;
    let found = updater.check().await.map_err(|e| e.to_string())?;
    app.state::<AppState>().updates.lock().unwrap().available = found.clone();
    let h = app.clone();
    let _ = blocking(move || {
        refresh_tray(&h);
        notify_dashboard(&h);
    })
    .await;
    Ok(found)
}

async fn install_and_restart(app: &AppHandle, update: tauri_plugin_updater::Update) -> Result<(), String> {
    update.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    app.restart();
}

/// Checks for a newer version; asks before installing it. `interactive` (the menu item) also reports
/// "up to date" and errors; the automatic check stays quiet unless there is a version it has not asked about yet.
async fn check_for_update(app: &AppHandle, interactive: bool) -> Result<String, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let update = match find_update(app).await {
        Ok(u) => u,
        Err(e) => {
            if interactive {
                app.dialog().message(format!("Could not check for updates: {e}")).kind(MessageDialogKind::Warning).title("sessiontrace").show(|_| {});
            }
            return Err(e);
        }
    };
    let Some(update) = update else {
        if interactive {
            app.dialog().message(format!("sessiontrace {} is the latest version.", app.package_info().version)).title("sessiontrace").show(|_| {});
        }
        return Ok("up to date".into());
    };
    let version = update.version.clone();
    if !interactive && !first_ask(app, &version) {
        return Ok(format!("{version} available"));
    }
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .message(format!("sessiontrace {version} is available (you have {}). Install it and restart?\n\nRelease notes: {RELEASES_URL}", app.package_info().version))
        .title("Update available")
        .buttons(MessageDialogButtons::OkCancelCustom("Install and Restart".into(), "Later".into()))
        .show(move |ok| {
            let _ = tx.send(ok);
        });
    let ok = blocking(move || rx.recv().unwrap_or(false)).await?;
    if !ok {
        return Ok(format!("{version} available, not installed"));
    }
    install_and_restart(app, update).await?;
    Ok(String::new())
}

/// True the first time the automatic check finds `version` in this run (it asks once, then the menu offers it).
fn first_ask(app: &AppHandle, version: &str) -> bool {
    let state = app.state::<AppState>();
    let mut st = state.updates.lock().unwrap();
    if st.asked.as_deref() == Some(version) {
        return false;
    }
    st.asked = Some(version.to_string());
    true
}

/// The automatic check: once the welcome screen is done, shortly after launch and then daily, while the
/// setting is on. Started once per run, from startup (already set up) or from the welcome screen's button.
fn start_update_loop(app: &AppHandle) {
    if UPDATER_PUBKEY.is_none() {
        return;
    }
    let st = app.state::<AppState>();
    if st.update_loop_started.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(10));
        loop {
            let s = handle.state::<AppState>().settings.lock().unwrap().clone();
            if should_check_automatically(s.onboarded, s.check_updates) {
                tauri::async_runtime::block_on(async { let _ = check_for_update(&handle, false).await; });
            }
            std::thread::sleep(RECHECK_EVERY);
        }
    });
}

/// No network call before the welcome screen is done, and none at all with the setting off.
fn should_check_automatically(onboarded: bool, check_updates: bool) -> bool {
    onboarded && check_updates
}

// ── startup ─────────────────────────────────────────────────────────────────

fn engine_paths(app: &AppHandle) -> Result<EnginePaths, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("no executable directory")?;
    let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
    let logs = app.path().app_log_dir().map_err(|e| e.to_string())?;
    Ok(EnginePaths {
        node: dir.join("sessiontrace-node"),
        cli: resources.join("engine").join("sessiontrace").join("cli.js"),
        log: logs.join("engine.log"),
    })
}

/// If the app moved since its hooks were written, point them at the new place, so Claude Code and
/// Cursor never call a path that no longer exists.
fn repair_hooks(app: &AppHandle) {
    let st = app.state::<AppState>();
    if st.translocated {
        return;
    }
    let Ok(cmd) = st.engine.paths().hook_command() else { return };
    let s = st.settings.lock().unwrap().clone();
    if s.hook_command.as_deref() == Some(cmd.as_str()) {
        return;
    }
    let mut ok = true;
    for (provider, on) in [(Provider::Claude, s.connected.claude), (Provider::Cursor, s.connected.cursor)] {
        if on && hooks::connect(&st.engine, provider).is_err() {
            ok = false;
        }
    }
    if ok && (s.connected.claude || s.connected.cursor) {
        let _ = st.update_settings(|s| s.hook_command = Some(cmd));
    }
}

fn start(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);

    let paths = engine_paths(app)?;
    let engine = Engine::new(paths);
    engine.start()?;
    let config_dir = app.path().app_config_dir()?;
    let home = app.path().home_dir()?;
    let exe = std::env::current_exe()?;
    app.manage(AppState {
        engine: Arc::clone(&engine),
        last_window_closed: std::sync::atomic::AtomicBool::new(false),
        settings: Mutex::new(settings::load(&config_dir)),
        config_dir,
        home,
        translocated: hooks::is_translocated(&exe),
        updates: Mutex::new(UpdateState::default()),
        update_loop_started: std::sync::atomic::AtomicBool::new(false),
    });
    setup_tray(app)?;

    let handle = app.clone();
    std::thread::spawn(move || {
        let ready = handle.state::<AppState>().engine.wait_ready();
        if ready {
            repair_hooks(&handle);
            refresh_tray(&handle);
        }
        let st = handle.state::<AppState>();
        let s = st.settings.lock().unwrap().clone();
        // Real hook status, so hooks added with the CLI count too.
        let any_connected = ready && Provider::ALL.iter().any(|p| hooks::status(&st.engine, *p, &st.home).connected);
        let first = first_window(s.onboarded, st.translocated, ready, any_connected);
        let h = handle.clone();
        let _ = handle.run_on_main_thread(move || match first {
            FirstWindow::Dashboard => open_dashboard_window(&h),
            FirstWindow::Welcome => open_welcome_window(&h),
        });
        if s.onboarded {
            start_update_loop(&handle);
        }
    });
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FirstWindow {
    Welcome,
    Dashboard,
}

/// The window the app opens at launch: the dashboard only once the welcome steps are done and
/// something is actually connected; otherwise the welcome screen, which explains what is missing.
fn first_window(onboarded: bool, translocated: bool, engine_ready: bool, any_connected: bool) -> FirstWindow {
    if onboarded && !translocated && engine_ready && any_connected {
        FirstWindow::Dashboard
    } else {
        FirstWindow::Welcome
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        // First: a second launch focuses this one instead of starting a second engine.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| open_dashboard_window(app)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    if let Some(key) = UPDATER_PUBKEY {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().pubkey(key).build());
    }
    let app = builder
        .invoke_handler(tauri::generate_handler![
            get_state,
            connect,
            disconnect,
            set_open_at_login,
            set_check_updates,
            finish_onboarding,
            open_dashboard,
            open_in_browser,
            open_data_folder,
            open_logs_folder,
            check_updates,
            install_update,
        ])
        .setup(|app| {
            start(app.handle())?;
            app.set_menu(build_app_menu(app.handle())?)?;
            Ok(())
        })
        .on_menu_event(|app, event| on_app_menu(app, event.id().as_ref()))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                // Back to a menu bar-only app once the last window closes.
                if app.webview_windows().keys().all(|l| l == window.label()) {
                    if let Some(st) = app.try_state::<AppState>() {
                        st.last_window_closed.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    show_dock_icon(app, false);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building sessiontrace");

    app.run(|app, event| match event {
        // Closing the last window keeps the app in the menu bar. Every other exit request quits:
        // Quit in the app menu or the tray (exit with a code), and Quit from the Dock.
        RunEvent::ExitRequested { api, code: None, .. } => {
            let closed_last = app
                .try_state::<AppState>()
                .map(|st| st.last_window_closed.swap(false, std::sync::atomic::Ordering::SeqCst))
                .unwrap_or(false);
            if closed_last {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            if let Some(st) = app.try_state::<AppState>() {
                st.engine.stop();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_the_dashboard_only_when_set_up_and_connected() {
        assert_eq!(first_window(true, false, true, true), FirstWindow::Dashboard);
        // Nothing connected yet (or disconnected later): the welcome screen explains Connect.
        assert_eq!(first_window(true, false, true, false), FirstWindow::Welcome);
        assert_eq!(first_window(false, false, true, true), FirstWindow::Welcome);
        // Running from the disk image or Downloads quarantine: the welcome screen says to move it.
        assert_eq!(first_window(true, true, true, true), FirstWindow::Welcome);
        // Engine not answering: the welcome screen shows the problem.
        assert_eq!(first_window(true, false, false, false), FirstWindow::Welcome);
    }

    #[test]
    fn no_automatic_update_check_before_the_welcome_screen_or_when_off() {
        assert!(!should_check_automatically(false, true));
        assert!(!should_check_automatically(true, false));
        assert!(should_check_automatically(true, true));
    }

    #[test]
    fn the_menu_shows_the_version() {
        assert_eq!(version_line("0.5.0"), "sessiontrace 0.5.0");
    }

    #[test]
    fn data_folder_follows_the_rename() {
        let home = std::env::temp_dir().join(format!("st-ddn-{}", std::process::id()));
        let cache = home.join(".cache");
        std::fs::create_dir_all(&cache).unwrap();
        assert_eq!(data_dir_name(&home), "sessiontrace"); // fresh install
        std::fs::create_dir_all(cache.join("tokentracker")).unwrap();
        assert_eq!(data_dir_name(&home), "tokentracker"); // not moved yet
        std::fs::create_dir_all(cache.join("sessiontrace")).unwrap();
        assert_eq!(data_dir_name(&home), "sessiontrace"); // moved (the old path is a link) or both present
        let _ = std::fs::remove_dir_all(&home);
    }
}
