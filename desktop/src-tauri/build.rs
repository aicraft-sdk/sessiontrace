fn main() {
    // Declaring the app's commands makes them permission-gated: only the capabilities in
    // capabilities/ can call them, and those name the bundled welcome/settings windows only.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_state",
            "connect",
            "disconnect",
            "set_open_at_login",
            "set_check_updates",
            "finish_onboarding",
            "open_dashboard",
            "open_in_browser",
            "open_data_folder",
            "open_logs_folder",
            "check_updates",
            "install_update",
        ]),
    ))
    .expect("failed to run tauri-build");
}
