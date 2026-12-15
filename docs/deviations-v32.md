# v32 deviations log (v2.1 auto-update install)

One line per judgment call made while implementing the brief.

- Cargo.lock is NOT updated for `tauri-plugin-updater` / `tauri-plugin-process`: the crates are not in the offline registry and network fetches were out of scope (`cargo metadata --offline` fails with "no matching package"). No workflow builds with `--locked`, so CI resolves them on first build; commit the regenerated lock from the first green run (or run `cargo update -p tauri-plugin-updater -p tauri-plugin-process` with network).
- Plugin API (`updater_builder().endpoints(Vec<Url>) -> Result`, `Update::download_and_install(FnMut(usize, Option<u64>), FnOnce())`, `Builder::new().build()`, `tauri_plugin_process::init()`) was written from the plugin's documented v2 shape, not compiled locally (crate source unavailable offline). `cargo test`/`clippy` in CI is the first compile.
- `process:allow-restart` lives in a NEW capability file `src-tauri/capabilities/settings-updater.json` (window `settings`, local only) instead of `default.json`, because `default.json` also applies to the remote messages.google.com origin and would let that page restart the app.
- Platform signal for Settings: settings.html had none, so the settings window now gets `window.__GM_SETTINGS_OS` via `initialization_script`, the same mechanism the popover uses for `__GM_POPOVER_OS`. Missing/unknown value = Linux behavior (Download only), so a non-Tauri load or an old window never offers Install.
- Window-guard test: no existing test exercises a command's window guard (commands need a live `WebviewWindow`), so the guard is a pure helper `install_update_blocker(label, supported, auto_install)` with unit tests; `install_update` calls it first.
- `install_update` also refuses (status `"error"` + diagnostic line) when the setting is off or the OS is unsupported, and when an install is already running (`UPDATE_INSTALL_RUNNING`), so the UI gate is not the only gate.
- `"installing"` is never a returned status (a command returns once): it is sent as `stage: "installing"` in the `gm-update-progress` payload when the plugin's download-finished callback fires. Payload is `{ stage, received, total }` — a superset of the brief's `{ received, total }`.
- Progress events are throttled to one per whole percent (or per 512 KiB when the size is unknown) to avoid one IPC message per network chunk.
- A successful macOS install caches `installed_restart_pending` in `LAST_UPDATE_CHECK`, so reopening Settings still shows the Restart prompt.
