# TODO

## Unreleased — Tauri 2.13+ & Rust edition 2024 upgrades

Deferred from the 2026-12-24 dependency refresh (Node 26,
`actions/upload-artifact@v7`, `jsdom` 31.3.0, non-Tauri `Cargo.lock` updates,
and Visual Studio 2026 Build Tools).

- [ ] **Upgrade Tauri core & Linux `webkit2gtk` together:** bump `tauri`
  (`2.12.7` → `2.13.1`+) and `tauri-build` (`2.7.6` → `2.8.1`+) along with
  `wry` (`0.57.4` → `0.58.2`+) and `tao` (`0.37.3` → `0.38.0`+). Because
  `tauri 2.13` / `wry 0.58` switched from `webkit2gtk 2.x` to `webkit2gtk ^3`,
  relax `webkit2gtk = "=2.0.2"` in `src-tauri/Cargo.toml` to `"3"` (verifying
  the `v2_38` feature and Linux WebRTC/permission-grant code in
  `src-tauri/src/lib.rs`).
- [ ] **Upgrade `@tauri-apps/cli` & re-audit NSIS template:** bump
  `@tauri-apps/cli` (`2.11.2` → `2.13.1`+) in `package.json` /
  `package-lock.json`. Before bumping, diff
  `src-tauri/windows/nsis/installer.nsi` against the target Tauri version's
  upstream `crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi`
  (+204 / −448 lines between `v2.11.2` and `v2.13.1`), reapply the guarded
  in-place upgrade patch, update the version pin check in
  `tests/release.test.mjs`, and validate in-place upgrade + downgrade block
  on Windows.
- [ ] **Keep Windows crates aligned with Tauri/Wry:** verify `webview2-com`
  (`0.39`) and `windows` (`0.62`) still match what the target `tauri`/`wry`
  release depends on so COM types unify without duplicate compilation
  (`windows 0.101+` on crates.io cannot be bumped independently while
  `wry`/`webview2-com` stay on `0.62`).
- [ ] **Migrate Rust crate to Edition 2024 (`src-tauri/Cargo.toml`):** update
  `edition = "2021"` → `"2024"` and fix edition-breaking constructs across
  all OS `#[cfg]` targets (including `extern "C"` → `unsafe extern "C"`
  blocks in `src-tauri/src/lib.rs` on Unix and Windows), then verify
  `cargo fmt --check`, `cargo test`, and `cargo clippy --all-targets` on
  macOS, Linux, and Windows CI legs.
- [ ] **Track Tauri 3.0 (future major):** currently in alpha
  (`v3.0.0-alpha.7`, no stable release date announced; introduces pluggable
  runtimes `tauri-runtime-wry` / optional `tauri-runtime-cef` and Rust 1.95+
  MSRV). Re-evaluate once Tauri 3 reaches RC/stable.

## Unreleased — Windows installer in-place upgrade

- [x] **Newer NSIS installers replace the existing app without first
  uninstalling:** pinned Tauri `tauri-v2.11.2` installer template skips the
  reinstall choice page only when the installed version is older and the
  install is NSIS-based. Same-version maintenance and legacy WiX migration
  behavior remain intact. `bundle.windows.allowDowngrades: false` retains the
  downgrade guard; installer files are replaced in the existing install
  directory, while app data and WebView profile are outside the install
  directory and untouched.
- [ ] **Windows device check:** install `vN`, set a preference and pair, then
  run `vN+1` setup over it. Confirm there is no “Uninstall before installing”
  page, install path remains the same, app preference and pairing survive.
  Confirm an older setup cannot silently downgrade the installation.
- [ ] **Template maintenance:** before changing `@tauri-apps/cli`, diff
  `src-tauri/windows/nsis/installer.nsi` against that exact version's upstream
  `crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi` and reapply the
  small guarded upgrade change.

## Unreleased — Windows flyout footer layout & Open window control

- [x] **Layout decision (Windows flyout vs macOS menu-bar panel):** on Windows
  (`LOOK === 'win'`), the footer now places the silence control (`#pauseBtn`)
  directly inside `.footer-actions` in the order
  `[status] … [open][silence][mark-all][settings][quit]` with no detached
  `.pause-control` container above a divider, and fixes the CSS cascade
  specificity bug where `.win .menu-item .label { display: none; }` hid the
  pause label (`.win .menu-item.pause-btn .label { display: inline; }` now
  follows and overrides it). Idle displays bell + **Silence**, paused displays
  **Silenced · until HH:MM** (click resumes), and the **1 hour** / **Until
  tomorrow** choice row expands cleanly below the footer row. On macOS
  (`LOOK === 'mac'`), `init()` still moves `#statusBar` into `<header>` and
  wraps `#pauseBtn` + `#pauseChoices` in `#pauseControl` above `.footer-actions`
  so the menu-bar panel stays stacked menu items with unchanged wording
  (**Pause notifications** / **Notifications paused · until HH:MM**).
- [x] **Open window control (`popover_action` `"show"`):** `#openApp` sits in
  `.footer-actions` with icon + `"Open window"` title/aria-label/label at all
  times, and `#openWindowStatus` appears inline inside `#statusBar` beside
  `"Not signed in"` whenever `connection === 'signed-out'` (both LOOKs), reusing
  the existing `"show"` action with no new Rust command.
- [ ] **Device checks:**
  - Windows: footer row reads `[status] … [open][silence][mark-all][settings][quit]`
    with nothing floating above the divider; paused shows `"Silenced · until HH:MM"`
    and click resumes; **Open window** opens the app from the footer and from the
    not-signed-in state.
  - macOS: menu-bar panel keeps status in the header, pause as a stacked footer
    menu item, and **Open window** opens the app from both the menu and the
    not-signed-in status area.

## Unreleased — Single-row "Mark read" href identity & unpaired-page detection

- [x] **Conversation identity by link path (`href`) for single-row `mark_read`:**
  `RecentConversation` carries `href` (the `/web/conversations/<id>` pathname
  from `conversationRowLink`, validated in Rust by `checked_conversation_href`
  to `/web/conversations/…` ≤ 200 chars with no whitespace or control
  characters). `popover_action` and `popover_action_done` accept an optional
  `href: Option<String>` (forwarded to `window.__gmPopoverAction` /
  `window.__gmPopoverActionDone` only when valid, keeping existing 3/4-arg
  callers compatible). `markConversationReadQuietly` resolves by unique `href`
  first (`resolved: 'href'`), falling back to exact title equality
  (`resolved: 'title'`) and returning the same explicit refusal details
  (`resolved: 'refused'`) if still missing or ambiguous. The popover offers
  **✓ Mark read** on unread rows whenever `canReply || href` (so duplicate-name
  rows with distinct links work) and matches in-flight completions on `href`
  even when the title is empty or drifted.
- [x] **Diagnostics observability for `mark_read`:** `popover_action_done`
  writes every `mark_read` outcome to the diagnostics ring via
  `popover_action_done_diagnostic_line` as
  `mark_read: ok=<bool> resolved=<href|title|refused|unknown> <detail>`,
  scrubbing the duplicate-name detail so conversation titles and links are
  never written to `diagnostics.json`.
- [x] **Unpaired-page detection & 15 s markup-proof fallback:**
  `detectPairingScreen` reuses `deepElements()` (light DOM + open shadow roots,
  skipping `<script>`/`<style>`/metadata tags) when `!hasMainUi()` to match
  `mw-qr-code, mws-qr-code, [data-e2e-qr-code]` and short visible labels/text
  in `PAIRING_WORDING`. If a page with no main UI still falls through to
  `loading` for `LOADING_SIGNED_OUT_FALLBACK_MS` (15 s; injectable via
  `window.__GM_LOADING_SIGNED_OUT_MS` for tests), `readConnectionState` reports
  `signed-out` (also scheduled via a timer so a static page transitions without
  waiting for the 30 s heartbeat) and stays `signed-out` without oscillating;
  leaving `loading` (offline, takeover, phone error, main UI, or explicit pairing
  markup) resets the timer.
- [ ] **Device checks:**
  - Single-row **✓ Mark read** on a named contact, on a phone-number row, and
    with two same-name conversations listed (marks the right one; `diagnostics.json`
    logs `mark_read: ok=true resolved=href …`).
  - Unpaired launch shows the signed-out state ("Not signed in") instead of
    "Connecting…", and pairing again returns to "Connected".
## Unreleased — Build identity in UI + update channel (Stable / Pre-release)

- [x] **Compile-time build identity (`GIT_SHA`, `BUILD_DATE`):**
  `src-tauri/build.rs` reads `git rev-parse --short HEAD` (falling back to
  `unknown` when git is unavailable) and the UTC build date (`YYYY-MM-DD`,
  honouring `SOURCE_DATE_EPOCH` if set) and embeds them via `cargo:rustc-env`.
  Settings → **Updates** renders `Version <CARGO_PKG_VERSION> · build <GIT_SHA> (<BUILD_DATE>)`,
  and `diagnostics.json` includes `build_sha` and `build_date` next to
  `app_version`.
- [x] **Update channel (Stable / Pre-release) & SemVer comparison:**
  `settings.json` persists `update_channel: "stable" | "prerelease"` (serde
  default `"stable"`). **Stable** queries `releases/latest` (ignoring
  pre-releases); **Pre-release** queries `releases?per_page=10` and picks the
  highest SemVer version across stable releases and `-alpha`/`-beta`/`-rc`
  pre-releases (numeric triple first, pre-releases sorting before their final
  release, numeric identifiers compared numerically). Settings renders a
  **Pre-release** badge alongside `Update available: vX.Y.Z` when the found
  release is a pre-release, and clears stale status when switching channels.
- [x] **In-place auto-updater (v2.1, `tauri-plugin-updater`):** no longer
  waits on OS signing. The updater verifies a minisign signature
  (`plugins.updater.pubkey` in `tauri.conf.json`; private key in the
  `TAURI_SIGNING_PRIVATE_KEY` secret), independent of Developer ID or
  Authenticode. `install_update` follows the selected channel (Stable:
  `releases/latest/download/latest.json`; Pre-release: the newest tag's
  `releases/download/<tag>/latest.json`), gated by **Automatically install
  updates** (`auto_install_updates`, default on). Windows and macOS only;
  Linux is spec-only in [`docs/updater-linux.md`](docs/updater-linux.md).
- [ ] **Device checks:**
  - Open **Settings** → **Updates** → header line shows
    `Version 2.0.0 · build <sha> (<date>)`; **Save diagnostics…** writes
    matching `build_sha` and `build_date` next to `app_version`.
  - With a newer pre-release published on GitHub (e.g. `v2.1.0-beta.1`) while
    running `2.0.0`: **Stable** reports `"You're up to date"` (ignores the
    pre-release).
  - Switch **Update channel** to **Pre-release** and click **Check for updates**
    → reports `"Update available: v2.1.0-beta.1"` with the **Pre-release** tag
    and **Download** button opening the release page; switching back to
    **Stable** clears the stale status and ignores the pre-release again.

## v2.0 — Mark read / Mark all read from the tray popover

- [x] **Research (what Messages for web offers):** there is no read API. Each
  sidebar row (`mws-conversation-list-item`) has an options menu button
  (`button.menu-button`) whose menu (`[role="menuitem"]` / `.mat-mdc-menu-item`
  in a CDK overlay) offers Archive, Delete, Block and a read-state toggle.
  Two projects that automate the live page disagree on the toggle:
  [google-messages-hax](https://github.com/kevmoo/google-messages-hax) drives
  `button.menu-button` → an item whose text is exactly `Mark as read` /
  `Mark as unread` (its `doctor` command audits `mws-conversation-list-item
  button.menu-button` as a zero-click required selector), while
  [KaSH](https://github.com/KodeinKoders/KaSH)'s Messages plugin says the menu
  only has "Mark as unread" and marks read **by opening** the conversation,
  then `history.back()` — which it verified returns within the same document.
  No keyboard shortcut exists (Messages for web has none). The attribute that
  tells read state is `data-e2e-is-unread` on the row's `<a>`, which this app
  already reads. This environment has no paired phone, so neither claim could
  be checked against the live page here; see the device checks below.
- [x] **Mechanism chosen (menu first, open-and-restore fallback):**
  `markRowRead` in `init_script.js` opens the row's menu and clicks only an
  item labelled exactly "Mark as read" (icon text excluded), waits for the row
  to show read, and closes the menu again (Escape, then the overlay backdrop).
  If the menu opens without that item, that is remembered for the page
  (`rowMenuMarkReadUnavailable`) and the row is opened instead — the path the
  notification "Mark as read" has always used — then the conversation that was
  open before is restored by clicking its row again (found by address, then
  title), or with one `history.back()` per opening when none was open. A
  conversation counts as marked only once its row shows read; a row that is
  not unread is never touched; nothing is opened while `isUserBusy()`.
- [x] **Bounds and aborts:** `MARK_ALL_READ_LIMIT = 20`,
  `MARK_ALL_READ_BUDGET_MS = 20000`; before each conversation the run stops on
  takeover (`localSessionYielded` / the "Use here" banner), `navigator.onLine
  === false`, or `isUserBusy()`, restores the open conversation, and reports
  `Marked N read, then stopped: <reason>`. One run at a time. The popover waits
  up to 30 s (`MARK_ALL_TIMEOUT_MS`) for the report; the run itself continues
  if the popover closes, and its outcome goes to the diagnostics ring.
- [ ] **Limits to keep in mind:**
  - The menu item is matched by its English label; on a non-English UI the
    open-and-restore path is used every time.
  - Opening a conversation marks it read only if Messages treats the hidden
    window as reading it (the notification "Mark as read" relies on the same;
    confirm on each OS).
  - If the conversation that was open gets a new message while mark-all runs,
    restoring it marks that message read too (Messages would have, with the
    conversation open).
  - Only rows the sidebar has rendered are seen; conversations further down a
    long list are not marked.
  - `button.menu-button` is a class name, not a `data-e2e-*` attribute; if
    Google renames it the menu path silently falls back to opening.
- [ ] **Device checks:**
  - Popover rows show **✓ Mark read** only when unread (and not for a title
    shared by two conversations); the footer **Mark all read** is disabled with
    nothing unread.
  - Clicking **✓ Mark read** marks the conversation read in Messages (row
    flips, badge drops) and dismisses that conversation's notification; the
    page is still on the conversation it was showing. Note in the diagnostics
    whether the menu path or the opening path was used (`mark_all_read:` line;
    `rowMenuMarkReadUnavailable` in a dev console).
  - **Mark all read** reports "Marked N read" and the page returns to the same
    conversation (and to the bare list when none was open).
  - With Messages taken over by another computer, both actions refuse
    ("Messages is open on another computer") and touch nothing.
## v2.0 — Windows: per-conversation toast grouping in the Action Center

- [x] **Grouping scheme (`toast_tag_for` / `toast_group_for` in `lib.rs`):**
  - `ToastNotification.Tag` = 16-char lowercase hex FNV-1a 64-bit hash of our
    notification `id` (`toast_tag_for`, unchanged from the previous `toast_tag`).
  - `ToastNotification.Group` (`toast_group_for`):
    - `NotificationKind::Takeover` → `"takeover"` (`TOAST_GROUP_TAKEOVER`,
      unchanged; never touched by clear-messages).
    - `NotificationKind::Conversation` (reply-field toasts and conversation
      unread-increase fallbacks) and titled `NotificationKind::Plain` messages
      (e.g. short codes, group chats, or duplicate-name fallbacks) →
      `"conv-<16 hex>"` (21 chars) derived from FNV-1a of the trimmed
      conversation title, so multiple messages from one sender stack under one
      group instead of overwriting each other.
    - `NotificationKind::Plain` without conversation context (empty title,
      generic `"Google Messages"` fallback, or `"Reply not sent"` failure
      notice) → `"plain-<16 hex>"` (22 chars), a per-id singleton group.
  - Verified against `windows` 0.61.3 (`Windows.UI.Notifications`):
    `ToastNotification::SetTag` / `SetGroup` / `Group` (`IToastNotification2`)
    and `ToastNotificationHistory::RemoveGroupedTagWithId`,
    `RemoveGroupWithId`, `GetHistoryWithId` (`IToastNotificationHistory2`), and
    `ClearWithId`. Windows caps `Tag` and `Group` at 64 characters starting
    with Windows 10 Creators Update (1703, build 15063; 16 chars on earlier
    builds) and rejects empty strings.
- [x] **Bookkeeping (`ToastBookkeeping` / `drain_message_toast_groups`):**
  tracks `by_id: id -> (group, tag)` and `groups: group -> {tags}` alongside
  live `ToastNotification` handles in `windows_native::ToastStore`.
  - Closing one notification by `id` removes only that `(tag, group)` via
    `RemoveGroupedTagWithId` (leaving other stacked messages in the same
    conversation and all other conversations intact; takeover falls back to its
    fixed `"takeover"` group even if not in memory).
  - Clearing all message notifications drains every non-takeover group from
    `ToastBookkeeping`, drops only message handles (keeping the takeover
    `ToastNotification` object alive so its `Activated` handler still fires),
    and invokes `RemoveGroupWithId` for each message group.
- [ ] **Known limits:**
  - **In-memory group enumeration:** `close_notification(id)` only knows the
    per-conversation group for notifications tracked in the current process
    run (takeover is the exception because its group is fixed). On clean quit
    `quit_app` calls `ClearWithId`, so leftovers only happen after an unclean
    exit; `clear_notifications()` also does a best-effort sweep via
    `GetHistoryWithId(app_id)` to catch any leftover non-takeover groups,
    falling back quietly to the in-memory group list if Windows rejects
    `GetHistoryWithId` for an unpackaged AUMID.
  - **Logical grouping vs. XML `<header>`:** `ToastNotification.Group` governs
    replacement/stacking and per-group history removal; it does not by itself
    render a custom visual section header in Action Center (that would require
    a `<header>` XML element, left for follow-up after Windows device testing).
  - **Web `Notification.tag` replacement:** if the Messages web page sends two
    notifications with the exact same `tag`, `init_script.js` assigns the same
    `id` (same `Tag` + `Group`), preserving Web Notification replacement
    semantics; distinct notification ids for the same conversation stack.
- [ ] **Device checks (Windows):**
  - Two messages from one sender → two toasts under one group (neither replaces
    the other).
  - Reading the conversation on the phone clears both toasts.
  - A third conversation's toast stays unaffected.
  - Takeover alert stays in its own group, survives clearing message toasts,
    and is cleared only by its own path (session moving back / No / quit).

## v2.0 — Update check (check-only; release-page link)

- [x] **Check-only implementation:** queries
  `GET https://api.github.com/repos/ebev/Google-Messages-Desktop/releases/latest`
  (unauthenticated, with `User-Agent: Google-Messages-Desktop/<version>`) via
  `ureq` (`rustls` + `ring` + `webpki-roots`; no system OpenSSL or CMake build
  dependencies). Strips leading `v`, parses numeric semver components (ignoring
  pre-release/build suffixes), and flags only strictly newer versions. Network
  or parse failures are silent no-ops (diagnostic line only).
- [x] **Timing, cache, and privacy:** runs at most once per app launch in a
  fire-and-forget thread 3 seconds after startup (gated by `check_updates: bool`
  in `settings.json`, serde default `true`) and on demand from Settings via
  `check_for_updates` (`get_update_status` reads the in-memory cache without
  hitting the network). This is the app's first outbound request outside the
  Messages page itself: it contacts `api.github.com` only, sends no identifiers
  beyond standard HTTP headers, and can be turned off in Settings.
- [x] **Settings UI:** new **Updates** section displays current version,
  **Check for updates**, status text ("You're up to date" / "Update available:
  vX.Y.Z"), **Download** button (opens `html_url` via `open_external` /
  `tauri-plugin-opener`), and the **Check for updates automatically** toggle.
  Not surfaced in the tray popover footer in this batch.
- [x] **True in-place auto-updater:** done in v2.1 with
  `tauri-plugin-updater` on the existing ad-hoc-signed (macOS) and unsigned
  NSIS (Windows) builds; the minisign signature on each updater artifact is
  what the app trusts. CI signs the artifacts and publishes `latest.json`
  (`scripts/make-latest-json.mjs`, release.yml `updater-manifest` job).
  Linux design (not built): [`docs/updater-linux.md`](docs/updater-linux.md).
  Device checks still to run: Windows x64 and arm64 install + relaunch,
  macOS install + **Restart**, failure path showing **Download**, and the
  first manual hop from 2.0.1 (which has no updater).
- [ ] **Device checks:**
  - Open **Settings** → **Updates** → current version is displayed (e.g.
    `v2.0.0` once bumped) and **Check for updates automatically** is enabled.
  - Click **Check for updates** against the real repo → reports `"You're up to
    date"` when running the latest released version.
  - Canned test with a fabricated newer tag shows `"Update available: vX.Y.Z"`
    and the **Download** button, which opens the release page.

## v2.1 — Auto-update install (both channels, minisign-verified)

- [x] **Implementation:** `tauri-plugin-updater` + `tauri-plugin-process`;
  `install_update` command (settings window only, refuses when the setting is
  off, the platform is Linux, or an install is already running); per-channel
  endpoint resolution (stable → `releases/latest/download/latest.json`,
  pre-release → tag-resolved `releases/download/<tag>/latest.json`);
  `auto_install_updates` setting (default on); progress events
  (`gm-update-progress`) rendered in Settings; macOS restart via a
  settings-window-scoped `process:allow-restart` capability. CI signs updater
  artifacts (`TAURI_SIGNING_PRIVATE_KEY` secret) and publishes `latest.json`
  (`scripts/make-latest-json.mjs`, release.yml `updater-manifest` job).
  Gate: 71/71 Rust, JS suite green, fmt clean (runner `v32d`, `94dfc52`).
  Dependency note: this batch moved the tree to tauri 2.12, which required
  bumping our direct `webview2-com` (0.38 → 0.39) and `windows`
  (0.61 → 0.62) to keep the COM/WinRT types unified.
- [x] **First manual hop done:** `2.1.0-dev.2` installed on the owner's
  machine (the pre-updater → updater-era download, once).
- [x] **In-app install passed on real hardware:** from `2.1.0-dev.2`,
  Settings → Updates → **Install update** fetched `latest.json`, verified the
  minisign signature, downloaded and installed in place, and relaunched into
  `2.1.0-dev.3` — no manual download, no "Uninstall before installing" page.
- [ ] **Device checks (Windows x64 and arm64):**
  - With a newer release published and auto-install on: **Install update**
    shown, **Download** hidden.
  - Install runs in place over the existing copy (no "Uninstall before
    installing" page, same install dir, user data preserved) and the app
    relaunches at the new version.
  - A manifest with an older version reports "You're up to date" (downgrade
    blocked).
- [ ] **Device checks (macOS):**
  - Install → progress → "Update installed — quit and reopen to finish." →
    **Restart** relaunches at the new version.
  - Note whether macOS re-prompts notification permission after the update
    (ad-hoc signature changed between builds) — if it does, record it as a
    known caveat, not a bug.
- [ ] **Device checks (both):**
  - Auto-install toggle off → **Install** hidden, **Download** opens the
    release page (v2.0 behavior preserved).
  - Forced install failure (bad signature in the manifest) → "Couldn't
    install the update" and **Download** still available.
  - Pre-release channel selected → installs the newest prerelease, not
    stable.
  - A 2.0.1 copy shows no updater at all — the first hop to the updater era
    is one manual download, by design.


## v2.0 — Diagnostics export ("Save diagnostics…" for public issue reports)

- [x] **UI & save flow:** Settings (`frontend/settings.html`) has a
  **Diagnostics** section with a **Save diagnostics…** button that invokes the
  Rust `export_diagnostics` command (registered in `lib.rs`, `build.rs`, and
  `capabilities/default.json`, and restricted to the `settings` window). Because
  `tauri-plugin-dialog` is not a dependency, the export follows the existing
  app-data pattern (mirroring `write_takeover_dump`): Rust writes
  `diagnostics.json` into `app_data_dir()` (macOS:
  `~/Library/Application Support/com.googleMessages.app/diagnostics.json`;
  Windows: `%APPDATA%\com.googleMessages.app\diagnostics.json`; Linux:
  `~/.local/share/com.googleMessages.app/diagnostics.json`), reveals the file
  in the OS file manager via `tauri-plugin-opener`, and displays the saved path
  in the Settings window.
- [x] **What `diagnostics.json` contains:**
  - `app_version` (from `CARGO_PKG_VERSION`), `build_channel` (`debug` /
    `release`), `os`, `os_version` (e.g. `sw_vers`, `/etc/os-release`, or
    `cmd /C ver` — no hostname), `arch`, and `exported_at` (Unix epoch secs).
  - Effective non-identifying `settings`: `start_in_tray`, `launch_at_login`,
    `show_notifications`, `background_keep_alive`, `tray_popover`, `theme`
    (`system` / `light` / `dark`), `quick_action_configured` (presence only),
    `has_custom_start_url` (presence only), `has_saved_window_geometry`
    (presence only), and `notifications_paused`.
  - Current `connection_state` and `connection_history`: bounded ring of the
    last 20 deduplicated `{ ts, state }` transitions (validated against
    `CONNECTION_STATES`).
  - `diagnostic_log`: bounded ring of the last 50 `{ ts, line }` entries from
    `log_page_diagnostic`, notification-suppressed markers (paused/disabled —
    never notification IDs or titles), and watchdog auto-reload events, with
    control characters flattened and user home-directory paths redacted
    (`/Users/<redacted>`, `/home/<redacted>`, `C:\Users\<redacted>`).
  - Session `counts` only: `conversations_reported`, `unread_total`,
    `notifications_sent`, and `notifications_suppressed`.
- [x] **What `diagnostics.json` deliberately excludes:** message text/snippets,
  contact names, phone numbers, conversation titles, contact photos, custom
  `start_url` values, custom `quick_action` emoji values, window geometry
  coordinates/sizes, `takeover-dump.json` (kept as a separate file), auth
  tokens, and any file paths containing the OS username.
- [ ] **Device checks:**
  - Open **Settings** → **Diagnostics** → click **Save diagnostics…** →
    `diagnostics.json` is written in the app data directory and revealed in the
    file manager.
  - Open `diagnostics.json` → valid JSON containing `app_version`, `os_version`,
    `settings`, `connection_history`, `diagnostic_log`, and `counts`.
  - Grep `diagnostics.json` for known contact names, phone numbers, recent
    message text, custom URLs, and OS username → zero matches.

## v2.0 — Pause notifications from the tray popover

- [x] **Controls & persistence:** tray popover footer offers **Pause
  notifications** (**1 hour** or **Until tomorrow** = next local 08:00) via
  `popover_action` (`"pause_notifications"` / `"unpause"`); while paused the
  entry reads `"Notifications paused · until HH:MM"` and clicking resumes.
  Stored as `paused_until: Option<i64>` (Unix-epoch seconds) in `settings.json`
  with `#[serde(default)]` so older configs load with defaults, and preserved
  across `set_settings` saves from the Settings window.
- [x] **Enforcement point & takeover exception:** enforced at a single Rust
  gate (`deliver_os_notification` → `should_suppress_notification`) right before
  platform `send_os_notification`. While `now < paused_until`, all message
  notifications (`NotificationKind::Conversation` and `NotificationKind::Plain`,
  covering both direct messages and the unread-increase fallback) are dropped
  before dispatch; expiry is automatic by timestamp comparison with no timer.
  `NotificationKind::Takeover` ("open on another computer") is explicitly exempt
  because it is a connection event, not a message. Starting a pause reuses
  `clear_os_notifications` to dismiss active message notifications while leaving
  any takeover alert alone. Unread badges, the connection watchdog, the popover
  conversation list, and replies from already-posted notifications are
  unaffected.
- [ ] **Device checks:**
  - Pause 1 hour → an incoming message produces no toast and no unread-increase
    fallback; unread badges and popover conversation list still update.
  - While paused, open Messages on another computer → the takeover alert still
    fires.
  - Footer reads `"Notifications paused · until HH:MM"`; clicking resumes and
    subsequent messages notify again.
  - Pause **Until tomorrow** → restart the app → pause remains active in the
    footer and continues suppressing message notifications until local 08:00.

## v2.0 — macOS notifications on the UserNotifications framework

Goal: drop the deprecated `NSUserNotification` API, whose single visible slot
forced Copy code to displace the reply field and pushed the quick-action
emoji and Mark as Read into the "Show ▾" menu. `UNUserNotificationCenter`
categories carry several actions plus a text-input action, so every button
can be visible at once.

- [x] **Framework plumbing (`macos_native` in `lib.rs`):**
  `UNUserNotificationCenter::currentNotificationCenter()`; delegate set at
  startup and kept in a static (the center holds it weakly); permission
  requested with `.alert | .sound` (no badges — the app draws its own) when
  "Show desktop notifications" is on, at startup or when the setting is turned
  on later; a refusal is logged once and notifications are dropped until the
  user allows them in System Settings. Delivery is
  `UNMutableNotificationContent` + `UNNotificationRequest` with our
  notification id as the identifier, so re-sending an id replaces the toast;
  close is `removeDeliveredNotificationsWithIdentifiers` (plus the pending
  list); clear removes the message ids from `DELIVERED_NOTIFS` (now a set of
  ids) and also enumerates the center's delivered notifications, so
  leftovers from an earlier run go too, while the takeover alert stays.
- [x] **Categories, registered once at startup and again whenever Settings
  are saved** (the quick-action emoji is part of a button title):
  `gm_conversation` = Reply (text input) · Send 👍 · Mark as Read;
  `gm_conversation_code` = Copy code · Reply · Send 👍 · Mark as Read;
  `gm_plain` = no buttons; `gm_plain_code` = Copy code; `gm_takeover` =
  Switch Here (foreground) · No. Action ids keep the `gm-quick:<emoji>` /
  `gm-read` pattern, plus `gm-reply`, `gm-copycode`, `gm-switch`, `gm-no`.
  The code for Copy code travels in the notification's `userInfo`
  (`gm-code`), put there from `verification_code` at delivery and read back
  on the press, so builder and press cannot disagree and a press on a
  notification left from an earlier run still copies.
- [x] **Pure layer, unit-tested on Linux** (`cfg(any(target_os = "macos",
  test))`): `mac_notification_layout(kind, body) → {category, code}`,
  `mac_category_actions(category, quick_action)`, `mac_response(action,
  user_text, code) → Click | Action(NotificationAction) | Nothing`.
  Replaces `MacNotificationButtons` / `mac_copy_code` /
  `mac_action_button_action` and their one-slot tests.
- [x] **Threading:** delegate callbacks arrive on the framework's queue. The
  delegate is `AnyThread`; `didReceiveNotificationResponse` reads id, title,
  code, action id and reply text there, then runs the routing
  (`handle_notification_click` / `handle_notification_action`) through
  `run_on_main_thread`. `willPresentNotification` answers Banner | List |
  Sound so a notification shows while the app is frontmost, as before.
- [x] **Dependencies:** `objc2-user-notifications` 0.3 (already in
  `Cargo.lock` via `objc2-ui-kit`; default features off, the UN* features we
  use plus `block2`) and `block2` 0.6 (already in the lock) added as direct
  macOS deps. `mac-notification-sys` and the `NSUserNotification` /
  `NSAttributedString` features of `objc2-foundation` removed; `NSBundle`,
  `NSDictionary`, `NSError`, `NSSet` added. No new crate versions.
- [x] **Leftovers, deliberately:** nothing of `NSUserNotification` is kept
  (no `#[allow(deprecated)]` remains in `lib.rs`). `mac-notification-sys`
  still appears in `Cargo.lock` only as notify-rust's own macOS dependency.
  `Alert` presentation option (deprecated, pre-macOS 11) is not passed, so
  on macOS 10.14/10.15 a notification arriving while the app is frontmost
  is not shown as a banner; `tauri.conf.json` sets no
  `minimumSystemVersion` (the framework itself needs 10.14).
- [ ] **Known limits / open questions:**
  - `UNUserNotificationCenter` aborts a process that is not in an app bundle,
    so `npm run dev` / `cargo run` now get no macOS notifications at all (the
    code checks `NSBundle.mainBundle.bundleIdentifier` and logs once). The
    old `mac_notification_sys::set_application("com.apple.Terminal")` dev
    hack is gone with it. Test from `npm run build` (ad-hoc signed).
  - A refusal is remembered for the run; allowing notifications later in
    System Settings takes effect after a restart (no `getNotificationSettings`
    re-check).
  - How macOS lays out several actions is the OS's choice (one button plus an
    "Options ▾" menu on some versions). The framework exposes them all; the
    device check records what the owner's macOS shows.
- [ ] **Device checks (macOS, bundled build):**
  - First run: the system permission prompt appears; Allow → notifications
    work; Don't Allow → one log line, no notifications, no crash.
  - Buttons visible for every action type: conversation (Reply field, Send 👍,
    Mark as Read); conversation with code (Copy code too); plain with code
    (Copy code only); plain (none); takeover (Switch Here / No).
  - Reply from the notification sends; Send 👍 sends the emoji; Mark as read
    marks; Copy code on an MFA text from a reply-able sender copies the digits
    with the reply field visible at the same time; the window stays hidden
    for all four.
  - Takeover alert: Switch Here opens the "move session here?" prompt; No
    dismisses; clearing message notifications (read on the phone) leaves the
    takeover alert.
  - Changing the quick-action emoji in Settings changes the button title on
    the next notification.

## v1.6.x — Popover said "Connected" while the session was open elsewhere

Reported on macOS: Google's page showed its "Use here" prompt while the tray
popover's footer still said Connected.

- [x] **Mechanism, ruled out:** the per-frame race (the init script runs in
  every frame, but it returns before any session wiring in non-top frames, and
  the Rust heartbeat evals only into the main window — pinned by the "only the
  top-level frame reports the connection state" test); and the yielded-state
  pause (the heartbeat runs `checkSessionState` before its yielded early-return,
  and the body MutationObserver keeps running checks while Rust skips ticks).
  With a working detector, no code path produces a steady `connected` during
  a takeover. The remaining candidate is a detection miss in
  `findUseHereButton` (element not `button`/`[role=button]`, wording not
  matching `another (computer|window|tab|browser)`, ancestor text ≥600 chars
  or >6 levels). Not confirmable without the live page; see device check.
- [x] **Fix (Rust single writer):** `resolve_connection_state(yielded, page)`
  combines the page's last report with `SESSION_YIELDED`. `get_popover_state`
  and every push to the popover go through it, and `set_session_yielded`
  pushes when the flag flips. **Precedence** mirrors `readConnectionState`'s
  own order: the takeover beats `connected`, `loading`, `offline` and `phone`;
  `signed-out` and `""` (not a Messages page) pass through, since there is no
  session on the page for "Use here" to move. Pinned by three unit tests.
  Note this covers a stale/early `connected` report, not a detector miss:
  the flag comes from the same detector.
- [x] **Detector history:** v1.3 shipped the takeover detector against the
  markup of that time, and it worked then. Google's UI has since drifted. The
  owner's copy on 2026-11-30 reads "Google Messages for web is open in more
  than one tab or browser", which the old `another (computer|window|tab|browser)`
  regex rejected. The old scan also used a light-DOM-only `querySelectorAll`,
  so it could not see a prompt in an open shadow root. Whether Google's prompt
  sits in one is unverified until the device check or the dump confirms it.
- [x] **Deep scan:** `scanUseHere` walks the light DOM and open shadow roots
  (at most 8000 elements and 6 shadow levels per scan). Candidates are
  `button, [role="button"], a, [role="link"], [tabindex]`. The "Use here" text
  must sit in an element of at most 200 characters, and a takeover wording
  phrase must sit in an ancestor within 10 levels and 1000 characters. Phrases
  are pinned in `TAKEOVER_WORDING` and by tests. Closed shadow roots cannot be
  read from outside and are still invisible.
- [ ] **Evidence if it still misses:** `takeover-dump.json` in the app data
  folder (macOS: `~/Library/Application Support/<bundle identifier>/`).
  It holds the "Use here" elements the scan saw: tag, id, class, aria label,
  text (≤400), up to 6 ancestors, shadow host chain and outer HTML (≤1500). It is
  rewritten only when that set changes, and also when the prompt is detected.
  It holds no chat text, because elements over 200 characters are skipped.
  If the prompt appears without the notification, send this file.
- [ ] **Device check (macOS):** open Messages on another computer → the "Move
  Google Messages here?" prompt and takeover notification appear, and the
  popover shows "Not connected" + Use here; choose Use here → back to
  Connected; phone-offline and signed-out unchanged. If the prompt is missing
  and the popover still says Connected, send `takeover-dump.json`.

## v1.6 — Node upgrade, copy-on-demand codes, drag-and-drop attachments

Goal: modernise the toolchain (the CI pins Node 22, two LTS lines behind 24/26),
match Texty's copy-on-demand verification codes from notifications, and accept
files dropped onto the window.

Status: scoped 2026-11-24; implemented, not yet run on a device or in CI on
Node 24. Each item ends with its own device check.

### 1. Node upgrade (CI, then local)
- [x] **Bump the test runner:** `actions/setup-node@v4` + `node-version: 22` →
  `@v7` + `24` in `ci.yml`. 24 is the mature LTS; 26 went LTS 2026-10-28 and is
  a month old — revisit after 26.1. Also `actions/checkout@v4` → `@v7` on all
  workflows (that v4 pin is what emits the "Node.js 20 deprecated" warning —
  it is the action's own runtime, not ours).
- [ ] **Prove the suites on 24:** page-script tests + packaging legs green in CI.
- [ ] **Local runtime (22.23.4 on this box) is a host decision** — not changed
  by this item; bump separately if wanted (dnf/nodejs-24).
- [x] Update README "Prerequisites" if it names a Node version. (It only
  links Node.js — no version named, left unchanged.)

### 2. Auto code copy (copy-on-demand)
- [x] **Detection:** match verification codes in notification bodies — bare
  4–8-digit codes and `G-123456`-style prefixed codes (confirm patterns against
  real sign-in texts). Lives in Rust beside the notification builders.
  Done as `verification_code` in `lib.rs`. Rule: tokens are letter/digit runs
  (a single `- _ . , /` between two of them joins the run); a token is a code
  if it is 4–8 ASCII digits, or 1–3 uppercase letters + `-` + 4–8 digits. The
  copied text is the digits only (`G-123456` → `123456`); first code wins.
  Still to do: confirm against real sign-in texts.
- [x] **Action:** a "Copy code" button on the native notification when a code
  matches — macOS NSUserNotification action button (the app uses
  NSUserNotification, not UNNotification), Windows toast button
  (`copycode`), Linux notify-rust action (`copycode`). Offered on message
  notifications (conversation and plain), never on the takeover one.
  Routed through `NotificationAction::CopyCode` in
  `handle_notification_action`, which copies without showing the window.
- [x] **macOS visible button (owner decision 2026-11-30, correcting the
  2026-11-24 narrowing):** on EVERY code-bearing message notification,
  reply-able sender or not, "Copy code" is the NSUserNotification action
  button (`setHasActionButton` + `setActionButtonTitle`); `ActionButtonClicked`
  copies without opening the window, `ContentsClicked` still opens the chat.
  Because NSUserNotification gives the action button and the inline reply
  field one slot, a code-bearing conversation notification is sent WITHOUT
  `setHasReplyButton` (the body click opens the chat, so a reply is one tap
  away); its quick-action emoji and Mark as Read stay in the menu next to the
  button. Conversations without a code keep their reply field; the takeover
  alert keeps Switch Here / No. Decided by `mac_notification_buttons` /
  `mac_copy_code` / `mac_action_button_action`, which re-read the code from
  the delivered notification's own text (no extra state), so the builder and
  the click can't disagree. The 1.6.1 rule (code + reply field → Copy code in
  the menu) was wrong: the owner's real MFA code came from a reply-able
  contact and landed in the menu. The menu form (`gm-copycode:<code>`) is
  gone. The trade of the reply field is a framework limit; the
  UserNotifications migration (UNNotificationCategory actions, several
  visible buttons plus a text-input action) on the roadmap removes it.
  **Superseded by the v2.0 UserNotifications migration above:** the
  NSUserNotification path and `mac_notification_buttons` are gone; Copy code
  now sits next to the reply field (see "macOS notifications on the
  UserNotifications framework").
- [x] **Clipboard:** `arboard` 3 (default features off, text only), not
  `tauri-plugin-clipboard-manager`: the plugin wraps arboard anyway and would
  add plugin registration and a capability for a Rust-only call. One handle
  is kept for the app's life (Linux serves the copied text from the app) and
  dropped in `quit_app`. Adds 6 crates to Cargo.lock (arboard, clipboard-win,
  error-code, gethostname, x11rb, x11rb-protocol). Linux uses X11 (XWayland
  on Wayland); the `wayland-data-control` feature is not enabled.
- [x] **Tests:** detector unit tests; a notification test asserting the action
  appears only when a code matches, and that the copied text is the code alone.
  (Toast-XML test covers the Windows button; the `mac_*` tests cover the macOS
  button layout and click routing; the copied text is pinned by the detector
  tests. The Linux builder and the clipboard write have no unit test.)
- [x] Device check (macOS, 2026-11-23): copy a real sign-in code from the toast — done; Windows pending.

### 3. Drag-and-drop attachments
- [x] **Mechanism gate — probe first:** probed by the owner: a plain browser
  attaches a dropped file; in the app the page shows its "+" drop overlay but
  the drop never attaches, because Tauri's drag-drop handler takes the drop.
  **Mechanism (done):** the main window is built in code, not in
  `tauri.conf.json` (`"windows": []`), so this is a builder call, not a config
  line: `.disable_drag_drop_handler()` in `build_main_window` (tauri 2.11.2;
  the builder has no `drag_drop_enabled(bool)`). In wry 0.55.1 with no
  handler, macOS passes the drop to WKWebView's own `performDragOperation`,
  Windows registers no drop target over WebView2, and WebKitGTK keeps its
  default — the page does the work. No `DragDropEvent` handling in Rust;
  settings and popover windows unchanged.
- [ ] **Multi-file drops** accepted (the page handles them; device check
  below). Mechanism documented above.
- [ ] **Drag cursor feedback (next version):** 1.6.0 device test on macOS:
  drops attach, but the "+" cursor badge was gone. In 1.5 it came from
  Tauri's handler, which forces `NSDragOperation::Copy` only because it
  consumes the drop. Tauri 2.11.2 offers no non-consuming handler (its wry
  handler always returns `true`; `on_window_event`/`on_webview_event` only
  observe, and only while that handler is on), so the fix is page-side: a
  capture-phase `dragover` listener in `init_script.js`
  (`showCopyCursorForFiles`) sets `dataTransfer.dropEffect = 'copy'` for
  drags whose types include `Files`, with no `preventDefault` or
  `stopPropagation`. WebKit reports that drop effect back to wry, which
  draws the cursor. Device check: "+" shows while dragging a file over the
  window (macOS; copy cursor on Windows), the drop attaches, dragging away
  clears it. **Fallback** if the badge still doesn't show (e.g. Messages
  sets its own `dropEffect` after ours): a page-side "Drop to attach"
  overlay with `pointer-events: none`, driven by dragenter/dragleave/drop.
- [ ] Device check: Finder drop → attaches (macOS), Explorer drop → attaches
  (Windows), and a drop while the window is in the tray behaves sanely.

---

## v1.5 — Native Windows Toasts & Quick Reply (Windows side) — IMPLEMENTED, NOT YET RUN ON WINDOWS

Goal: replace WebView2's web `Notification` on Windows with native toast
notifications sent from Rust, so Windows gets the same reply field, quick-action
emoji and "Mark as read" button that the macOS/Linux prototype has, and so all
three platforms go through one notification path.

Status: the code is written (`windows_native` in `lib.rs`) and type-checks and
passes clippy for the Windows target, but it has never been run on Windows.
Ticked items are implemented, not verified. Items marked **(confirm)** are
from memory and still need checking on a real machine.

Type-checking for Windows on the Mac works with a stand-in `llvm-rc` on `PATH`
(a script that only creates the output file given after `/fo`), then
`cargo check --target x86_64-pc-windows-msvc`. It cannot link or run.

### 1. Rust toast backend (`cfg(windows)`)
- [x] **Implement the three platform functions natively:** `send_os_notification`, `close_os_notification` and `clear_os_notifications` in `lib.rs` currently eval into the page (`__gmShowWebviewNotification` etc.). Replace them with a `windows_native` module, mirroring `macos_native`.
- [x] **Choose the API:** use the `windows` crate directly (`Windows.UI.Notifications` + `Windows.Data.Xml.Dom`) and build the toast XML by hand. `tauri-winrt-notification` is already in `Cargo.lock` (via `notify-rust`) and would be less code, but it is not known to support text input **(confirm)**; the reply field is the reason for this work, so do not depend on it unless it does.
- [x] **Pin the `windows` crate to the version Tauri already pulls in** (0.61 in the current lockfile) so it is not compiled twice, and enable only the features needed (`UI_Notifications`, `Data_Xml_Dom`, `Foundation`, `Foundation_Collections`, plus registry access for item 2).
- [x] **Keep sent toasts in a map** keyed by our notification id (like `DELIVERED_NOTIFS` / `LINUX_NOTIFS`). The `Activated` handlers only fire while the `ToastNotification` object is alive **(confirm)**, and the map is also what `close` uses.
- [x] **Replace, close, clear:** set `Tag` (a hash of our id, since tags are length-limited **(confirm: 64 chars)**) and `Group` (`messages` or `takeover`). Re-sending the same id replaces the toast. Close with `ToastNotificationManager::History().Remove(tag, group, aumid)`. Clear message toasts with `RemoveGroup("messages", aumid)`, which leaves the takeover toast alone (same rule as macOS/Linux).
- [x] **Clear our toasts on quit** (`quit_app`): toasts left in the notification center after the app exits cannot do anything when clicked, because no COM activator is registered (see item 2).

### 2. App identity (AUMID)
- [x] **Register an AppUserModelID at startup:** an unpackaged app needs one for toasts to show with the right name and icon, and for buttons to work. Write `HKCU\Software\Classes\AppUserModelId\<aumid>` with `DisplayName` and `IconUri` **(confirm this is enough without a Start Menu shortcut on Windows 10 and 11)**. Doing it at startup covers `npm run dev` as well as installed builds.
- [ ] **Use the bundle identifier (`com.googleMessages.app`) as the AUMID** and check it matches what the NSIS/MSI installer assigns to its Start Menu shortcut **(confirm)**, so toasts and the taskbar button belong to the same app.
- [x] **No background (COM) activation:** not needed, because the app is always running in the tray when a notification fires. Decide explicitly rather than by omission; revisit only if toasts must work after the app has exited.

### 3. Toast content and buttons
- [x] **Map `NotificationKind` to toast XML:**
  - `Plain`: title + body, click opens the window.
  - `Takeover`: title + body, buttons "Switch Here" and "No" (same as macOS).
  - `Conversation { quick_action }`: title + body, a text `<input>` with placeholder "Reply…", a "Send" button bound to that input (`hint-inputId`), the quick-action emoji button if configured, and "Mark as read". Toasts allow up to five actions **(confirm)**, so all of these fit.
- [x] **Escape title, body and emoji for XML** before building the document; these come from message content.
- [x] **Sound and Focus Assist:** use the default toast sound; let Windows apply Focus Assist / Do Not Disturb. No custom handling.
- [ ] **Out of scope for the first version:** contact avatars and inline images (per-conversation grouping is implemented in v2.0 above).

### 4. Handling clicks, replies and buttons
- [x] **Subscribe to `Activated` on each toast** and cast the args to `ToastActivatedEventArgs`: `Arguments()` identifies the button, `UserInput()` carries the reply text. `UserInput` needs Windows 10 version 1903 or later **(confirm)**; on older builds send the toast without the reply field.
- [x] **Route to the existing handlers,** so the page-side logic is shared with macOS/Linux:
  - body click → `handle_notification_click` (extend its `cfg` to Windows)
  - reply text / quick emoji → `handle_notification_action(.., NotificationAction::Reply(text))`
  - "Mark as read" → `NotificationAction::MarkRead`
  - takeover "Switch Here" → `open_and_prompt_takeover`
- [x] **Threading:** the handler runs on a WinRT thread, not the UI thread. `eval_in_main` is safe from there; anything touching windows goes through `run_on_main_thread`.
- [ ] **Bringing the window forward:** check that `show_main_window` from a toast click actually takes focus. Windows restricts background focus changes, though a toast click normally grants the right **(confirm on a real machine)**.
- [x] **`Dismissed` is deliberately not handled:** it also fires when a banner times out into the notification center, where the toast must stay clickable, so toasts stay in the map until they are closed, cleared or clicked.
- [ ] **Real Enter key for replies:** the page ignores simulated keys, so the send uses WebView2's DevTools protocol (`Input.dispatchKeyEvent`). Check it sends with the window hidden in the tray; if the page needs focus, the fallback shows the window and presses again **(confirm on a real machine)**.

### 5. Page script and cleanup
- [x] **Remove the WebView2 notification path from `init_script.js`:** `useWebviewNotification`, `OrigNotification`, `requestWebviewNotificationPermission`, the `webviewNotif` branch of `dispatchNotification`, `showWebviewNotification` / `closeWebviewNotification` / `clearWebviewNotifications`, the `fromBackend` guard, and the three `window.__gm*WebviewNotification*` entry points. After this every platform sends `send_native_notification`.
- [x] **Stop auto-granting `COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS`** in `grant_media_permissions`; keep microphone and camera.
- [x] **`GMNotification.permission` / `requestPermission`** can then always report `granted`.
- [x] **Update the tests:** delete the three "on Windows" WebView2 tests in `tests/init_script.test.mjs` and add one asserting Windows now uses the native bridge.

### 6. Verification
- [ ] **CI:** the `windows-latest` job must compile and pass `cargo test`. This is the only build check available without a Windows machine.
- [ ] **Manual, on Windows 10 and 11, in dev and from an installed build:**
  - toast shows the app name and icon
  - a second message in the same conversation replaces the first toast
  - reading the conversation on the phone removes its toast; the takeover toast survives a clear
  - body click opens the right conversation
  - a typed reply, the emoji button and "Mark as read" each work with the window hidden in the tray
  - "Show desktop notifications" off sends nothing
  - quitting the app removes its toasts from the notification center
- [x] **macOS prototype check:** typed reply and the quick-action emoji were confirmed against the real Messages page on macOS; "Mark as read" was not.

---

## v1.3 — Background Listener, Notification Reliability & Session Takeover Protection

### 1. Background Listener & Anti-Throttling Keep-Alive — DONE
- [x] **Disable WebView Background Throttling:** Configure `BackgroundThrottlingPolicy::Disabled` on the main window and pass Chromium `--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows` flags on Windows WebView2 so background timers and WebSockets stay active when hidden in the tray.
- [x] **macOS App Nap Control:** Hold an `NSProcessInfo` `UserInitiatedAllowingIdleSystemSleep` activity assertion while background keep-alive is active, and release it automatically if the user disables keep-alive or yields the session to another computer.
- [x] **Smart Rust Heartbeat & Watchdog (`start_background_listener`):** Run a 30-second native background heartbeat thread that detects OS sleep/wake jumps, pings the webview (`window.__gmHeartbeat`), inspects connection banners (`"Trying to reach your phone"`, `"No internet connection"`), and performs a silent auto-reload (with a 120s cooldown) only when the page is disconnected or frozen.
- [x] **"Keep connected in background" Setting:** Add `background_keep_alive` (default `true`) to `settings.json` and the Settings UI (`#backgroundKeepAlive`).

### 2. Native Notification Reliability & Unread Fallback — DONE
- [x] **Replace `tauri-plugin-notification` with Native Bridge:** Remove `tauri-plugin-notification` (whose `init-iife.js` overwrote `window.Notification` with a non-EventTarget stub and dropped desktop click handlers) and implement `send_native_notification` using `NSUserNotificationCenter` + a persistent `GmNotificationDelegate` on macOS, `notify-rust` action handlers on Linux, and WebView2's native `Notification` with `COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS` auto-granted on Windows.
- [x] **Full `EventTarget` `GMNotification` Wrapper:** Expose a spec-compliant `window.Notification` wrapper supporting `.onclick`, `.addEventListener('click', ...)`, and `.close()`, plus automatic main-window restore/focus on click.
- [x] **Unread-Count Increase Fallback Notification:** If the unread badge count increases while the window is unfocused/hidden in the tray and Google Messages did not fire a Web `Notification` within 1.5s, synthesize a fallback native notification so background messages are never missed.

### 3. "Google Messages is open on another computer" Protection — DONE
- [x] **Other-Computer Session Detection:** Detect the `"Google Messages is open on another computer"` state (`"Use here"` prompt) in `INIT_SCRIPT`, immediately pause background auto-refresh, and notify the Rust backend (`report_heartbeat` with `other_session: true`).
- [x] **Native Takeover Alert & Modal Prompt:** Fire a native OS notification when another computer takes over the session; clicking the notification (or clicking `"Use here"` in the macOS notification banner) restores the main window and opens an in-app confirmation modal (`"Move session here"` vs. `"No, let app sleep"`).
- [x] **Graceful OS Sleep When Ignored or Declined:** If the user ignores the notification or clicks `"No, let app sleep"`, mark the session yielded (`set_session_yielded(true)`), keep background refresh paused, and release the OS App Nap / anti-sleep assertion so the OS can sleep the app normally until the user returns and resumes.

---

## v1.2 — Native Desktop Polish (Cross-Platform: Windows / macOS / Linux)

### Batch 1: Unread Badges on Taskbar, Dock & System Tray — DONE
- [x] **Windows Taskbar Overlay:** Render a 32×32 red unread badge with bitmap digits (`1`–`99`, `99+`) via `window.set_overlay_icon()` when `count > 0` and clear when `0`.
- [x] **macOS Dock & Linux Launcher Badge:** Set `window.set_badge_count()` and re-apply the cached unread count when restoring the window from tray-only (`Accessory`) mode.
- [x] **System Tray Unread Indicator:** Dynamically composite a top-right unread dot with a cutout halo onto the tray icon (`#EA4335` red on Windows/Linux; template silhouette + menu-bar count title on macOS).

### Batch 2: Notification Click → Restore & Focus Window — DONE
- [x] **Focus Command (`focus_main_window`):** Expose a Tauri command (registered in `build.rs` and `capabilities/default.json`) that calls `unminimize()`, `show()`, and `set_focus()` on the main window (plus restores `ActivationPolicy::Regular` on macOS).
- [x] **Hook `Notification` Click Events:** In `INIT_SCRIPT`, attach a `click` listener to every constructed `Notification` instance so clicking a desktop notification while minimized or hidden in the tray brings the app to the front.

### Batch 3: Full Window State Persistence & Cold-Start Polish — DONE
- [x] **Remember Position (`x`, `y`) & Maximized State:** Extend `WindowSize` in `settings.json` to persist `x`, `y`, and `maximized` alongside `width` and `height`.
- [x] **Multi-Monitor Bounds Validation:** On startup, verify the saved `(x, y)` intersects an active monitor in `app.available_monitors()` before restoring position (falling back to `.center()` if a monitor was unplugged), and restore `.maximized(true)` if it was maximized.
- [x] **Taskbar Cleanup When Hidden:** Call `window.set_skip_taskbar(true)` when hiding to tray (and on startup when `start_in_tray` is enabled) and `window.set_skip_taskbar(false)` when showing on Windows/Linux.
- [x] **Eliminate Dark-Mode White Flash on Cold Start:** Set the native window `.background_color()` before loading `messages.google.com` (`#131314` for Dark, `#ffffff` for Light) so WebView2/WebKit doesn't flash white while initializing.

### Batch 4: Windows WebView2 & Cross-Platform "Web-Feel" Cleanup — DONE
- [x] **Windows WebView2 Polish:** Enable Windows 11 `ScrollBarStyle::FluentOverlay` and suppress browser-only accelerator keys with the injected `keydown` handler in `init_script.js` (Edge `Ctrl+P` print, `F3` find bar, `F7` caret browsing prompt, `Ctrl+J` downloads popup). `browser_accelerator_keys(false)` is not used.
- [x] **Native New-Window & Link Guard (`on_new_window` + Shadow-DOM link routing):** Intercept native new-window requests across all frames (including cross-origin iframes) and route non-Messages links (including links without `target="_blank"` or middle-clicks) to the OS default browser.
- [x] **CSS / DOM Web-Feel Cleanup:** Inject styles/handlers in `INIT_SCRIPT` to disable viewport rubber-band overscroll (`overscroll-behavior: none`) and prevent ghost-dragging of UI images/links.

### Batch 5: Cross-Platform Keyboard Shortcuts (`Ctrl` on Windows/Linux, `Cmd` on macOS) — DONE
- [x] **`Ctrl+,` / `Cmd+,`:** Open the Settings window (plus native macOS App menu bar entry on macOS, without adding a classic Win32 menu bar strip on Windows/Linux).
- [x] **`Ctrl+N` / `Cmd+N`:** Start a new chat (triggers the Google Messages "Start chat" button).
- [x] **`Ctrl+F` or `Ctrl+K` / `Cmd+F` or `Cmd+K`:** Focus the conversation search input.
- [x] **`Ctrl+1`–`9` / `Cmd+1`–`9`:** Jump to the 1st–9th conversation in the sidebar.
- [x] **`Ctrl+=` / `Ctrl+-` / `Ctrl+0` (and `Cmd`):** Zoom in, zoom out, and reset zoom level.
- [x] **`Ctrl+R` or `F5` / `Cmd+R`:** Reload the main window.
- [x] **`Esc` in Settings:** Close the Settings window.

---

## Platform Runtime Verification (Windows / Linux)

### Linux: runtime verification
- DONE: `webkit2gtk` (`=2.0.2`, matching `wry` 0.55) added as a Linux-only
  dependency in `src-tauri/Cargo.toml`; `grant_media_permissions` in
  `src-tauri/src/lib.rs` (`cfg(target_os = "linux")`) enables
  `media-stream` + `webrtc` settings and auto-allows `UserMediaPermissionRequest`.
- STILL TODO: compile and verify mic/camera in a live call on a Linux machine
  with a working PipeWire/PulseAudio stack.

### Windows: runtime verification
- DONE: auto-grant of WebView2 microphone/camera `PermissionRequested`
  (`grant_media_permissions` in `src-tauri/src/lib.rs`, `cfg(windows)`).
- DONE: compiles & links on Windows (ARM64, `aarch64-pc-windows-msvc`) via
  `npm run dev`.
- STILL TODO: confirm mic/camera actually work in a call on Windows at runtime
  (requires *Settings → Privacy → Microphone → "Let desktop apps access your
  microphone"* enabled) and verify taskbar behavior when the window is hidden
  to the tray.
