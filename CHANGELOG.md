# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.1.0] - 2026-12-21

### Added
- **In-app update install on Windows and macOS (`tauri-plugin-updater`).**
  When **Check for updates** (or the launch check) finds a newer release,
  Settings → **Updates** now offers **Install update** instead of
  **Download**. It works on both channels: **Stable** reads the manifest at
  `releases/latest/download/latest.json`; **Pre-release** finds the newest
  release tag with the same release-list walk the check uses and reads
  `releases/download/<tag>/latest.json`. The plugin still compares the
  manifest's version with the running one. While it runs, the status line
  shows `Downloading update… N%` and then `Installing…`. On Windows the
  NSIS installer runs in update mode and relaunches the app itself. On macOS
  the app bundle is replaced in place, and the status reads
  `Update installed — quit and reopen to finish.` with a **Restart** button.
  Failures show `Couldn't install the update`, are written to the
  diagnostics log, and leave **Download** available to open the release page.
- **"Automatically install updates" setting** (default on, stored as
  `auto_install_updates` in `settings.json`), directly under **Check for
  updates automatically**. Turning it off restores the previous behavior:
  check, status, and a **Download** button that opens the release page.
  Linux never offers **Install update** (Download stays the action); the
  Linux design is in `docs/updater-linux.md` and is not implemented.
- **Signed updater artifacts and a `latest.json` release asset.** Release
  builds sign each updater artifact with the project's minisign key
  (`TAURI_SIGNING_PRIVATE_KEY` secret; the public key is in
  `tauri.conf.json`), and the app refuses any download whose signature does
  not verify. Every release now carries `<installer>.sig` files, a macOS
  `Google-Messages-<ver>-macos-aarch64-app.tar.gz` (the bundle the updater
  installs; the `.dmg` stays the first-install download), and `latest.json`
  built by `scripts/make-latest-json.mjs` once all packaging legs finish.
  The manifest lists macOS aarch64 and Windows x64/arm64 only.

### Changed
- **The earlier note that true auto-update "requires a signed identity
  chain" is superseded.** The updater's minisign signature check is
  independent of OS code signing, so this release ships in-place updates on
  the same ad-hoc-signed (macOS) and unsigned (Windows) builds.

### Fixed
- **Popover "✓ Mark read" now works for a conversation the window is already
  showing, and for a row that lags behind a read.** A chat left open in the
  (hidden) window can still show unread in its sidebar row after a new
  message; its row menu then offers **Mark as unread** instead of **Mark as
  read**, and **✓ Mark read** failed with "Could not mark as read" — the menu
  had no item to click, was remembered for the rest of the page as not
  offering one (disabling the menu path for every later conversation), and
  the opening fallback did nothing because the page was already on that
  conversation. A row menu offering **Mark as unread** is now taken to mean
  Messages already holds the conversation as read: the menu is closed and
  the row is given a moment to catch up, without latching the menu. When the
  unread row is the open conversation, mark-read now steps to a read
  conversation and opens the row again, since opening is what marks it read.

### Known caveats
- **2.0.1 and older have no updater**, so moving from them to the first
  build with it (2.1.0-dev.1) is one manual download. Updates after that
  install in place.
- **macOS may ask again for notification or microphone permission after an
  update.** Each build is ad-hoc signed with a different signature, and
  macOS can treat the updated app as a new one for privacy permissions.
  This is a known cost of auto-updating unsigned builds; there is no
  workaround in the app.

## [2.0.1] - 2026-12-14

### Fixed
- **Conversations that share a display name no longer block replies from the
  tray popover.** A contact and a group thread can both read as the same name
  in the sidebar, and the popover matched rows by that name alone, so it
  refused to reply and claimed "more than one conversation is named …" even
  though each row carries its own `/web/conversations/<id>` link. Rows are now
  identified by their link wherever one exists: reply, open, mark-read and the
  selection/draft state all resolve to the exact conversation clicked, and the
  name is only a fallback for rows without a link. The notification reply
  button still requires an unambiguous title, since a notification carries no
  link.

## [2.0.0] - 2026-12-02

### Changed
- **Windows NSIS upgrades now replace the installed app in place by default.**
  Running a newer installer over an existing install skips the
  “Uninstall before installing” choice, keeps the same install location, and
  leaves per-user app/WebView data in place. Same-version maintenance behavior
  is unchanged; downgrades remain disabled. The custom 975-line template is
  pinned to Tauri `tauri-v2.11.2` and must be re-audited when the Tauri CLI is
  upgraded.
- **Windows tray flyout footer layout and Open window control:** moved the
  notification-silence control directly into the Windows flyout's footer action
  row (`[status] … [open][silence][mark-all][settings][quit]`) as an icon-only
  bell button with dynamic tooltip/aria-label (`Silence notifications` /
  `Silenced · until HH:MM`, clicking to resume; expanding **1 hour** / **Until
  tomorrow** choices below the row) so nothing floats detached above a divider.
  Added an explicit **Open window** control in the footer action row
  (accessible label `"Open window"`, reusing `popover_action` `"show"`) and an
  inline **Open window** button beside the **Not signed in** status text so
  users can always reach the main window, especially when unpaired. The macOS
  menu-bar panel keeps status in the title and the pause entry as a stacked
  footer menu item.

### Fixed
- **Single-row "✓ Mark read" in the tray popover now identifies conversations by
  link path and logs every outcome.** `RecentConversation` now carries each
  sidebar row's `/web/conversations/<id>` path (`href`), which the popover sends
  with `mark_read` via an optional `href` argument on `popover_action` (echoed
  back on `popover_action_done`). `markConversationReadQuietly` resolves the row
  by unique `href` first and falls back to exact title equality only when no
  link matches, so duplicate display names, phone-number rows, and titles that
  drift or get truncated still mark the right row; the popover also offers
  **✓ Mark read** on duplicate-name rows that carry a link and matches pending
  completions by `href` even when the title is empty or changed. Every
  `mark_read` outcome (`ok`, `resolved=href|title|refused`, and sanitized detail
  with conversation titles and links excluded) is now written to the diagnostics
  ring (`diagnostics.json`), just like `mark_all_read`.
- **An unpaired Messages page no longer sits at "Connecting…" forever.**
  `readConnectionState` now walks both the light DOM and open shadow roots for
  QR elements and phone-pairing affordances (reusing the shadow-aware scan from
  the takeover detector) so unpaired pages report `signed-out` immediately. As a
  markup-proof fallback, if the page stays in `loading` with no main UI for 15
  continuous seconds, it reports `signed-out` instead, resetting the timer
  whenever the state leaves `loading` and returning to `connected` once paired.

### Added
- **Build identity shown in Settings and diagnostics:** `src-tauri/build.rs`
  now embeds the git short SHA (`GIT_SHA`) and UTC build date (`BUILD_DATE`)
  at compile time (emitting `unknown` when git is unavailable). Settings →
  **Updates** displays `Version <version> · build <sha> (<date>)` so snapshot
  and local builds of the same version self-identify, and exported
  `diagnostics.json` files include `build_sha` and `build_date` next to
  `app_version`.
- **Update channel selector (Stable / Pre-release) and semver-aware update
  checks:** Settings → **Updates** adds an **Update channel** selector
  (**Stable** by default, or **Pre-release**), persisted in `settings.json` as
  `update_channel: "stable" | "prerelease"`. **Stable** checks GitHub
  `releases/latest` (excluding pre-releases); **Pre-release** walks
  `GET /releases?per_page=10` and picks the highest version including
  `-alpha` / `-beta` / `-rc` suffixes using SemVer 2.0.0 precedence (numeric
  triple first, pre-releases sorting before their final release, numeric
  pre-release identifiers compared numerically). When the newest available
  build is a pre-release with attached assets, Settings shows a **Pre-release**
  tag alongside `Update available: vX.Y.Z` and the **Download** link to its
  release page.
- **Mark read and Mark all read from the tray popover:** every unread row in
  the popover has a **✓ Mark read** button, and the footer a **Mark all read**
  item (enabled while something listed is unread). Both are carried out by the
  page script (`popover_action` `mark_read` / `mark_all_read` →
  `handlePopoverAction` in `init_script.js`) without leaving the conversation
  the page is showing: a row's own options menu ("⋮" → an item labelled
  exactly "Mark as read") is used when Messages offers it; otherwise the
  conversation is opened, which is what marks it read, and the conversation
  that was open before is restored (its row is clicked again, or `history.back()`
  undoes each opening when none was open). A conversation counts as marked only
  once its sidebar row shows read, conversations that are not unread are never
  touched, and the matching message notification is dismissed. **Mark all
  read** handles at most 20 conversations within 20 s, one at a time, and stops
  early while Messages is open on another computer, the computer is offline or
  the user starts typing; it keeps running if the popover closes, and reports
  what it did ("Marked 7 read", or "Marked 3 read, then stopped: offline") via
  `popover_action_done`, which now carries an optional `detail`. The outcome of
  a mark-all run is also written to the diagnostics ring (count and reason
  only).
- **Update check in Settings (check-only, with release-page link):** Settings
  now includes an **Updates** section showing the current version, a **Check
  for updates** button, status text ("You're up to date" or "Update available:
  vX.Y.Z" with a **Download** button that opens the GitHub release page via
  the OS browser), and a **Check for updates automatically** toggle (default
  on, stored as `check_updates` in `settings.json`). When enabled, the app
  checks `https://api.github.com/repos/ebev/Google-Messages-Desktop/releases/latest`
  once shortly after launch (unauthenticated; sends no identifiers beyond
  standard HTTP client headers including a `User-Agent`), caches the answer in
  memory only, and stays quiet on network errors (logging a diagnostic line
  only). No downloading or in-place installation is performed yet — true
  auto-update requires a signed identity chain (ad-hoc signed builds cannot
  use the Tauri updater). *(Superseded: see [Unreleased] → Changed. The
  updater's minisign check does not depend on OS code signing.)*
- **"Save diagnostics…" in Settings for issue reports:** Settings now includes
  a **Diagnostics** section with a **Save diagnostics…** button that writes
  `diagnostics.json` into the app data directory (next to `takeover-dump.json`)
  and reveals it in the OS file manager so it can be attached to a public bug
  report. The file contains the app version, build channel, OS/version/arch,
  non-identifying effective settings (booleans/enums and presence flags only),
  the last 20 connection-state transitions, the last 50 sanitized diagnostic
  log lines (page diagnostics, notification-suppressed markers, auto-reload
  events), and session counts only (conversations reported, unread total,
  notifications sent/suppressed). Message text, contact names, phone numbers,
  conversation titles, custom start URLs, custom quick-action emoji values,
  window coordinates, tokens, the takeover dump, and user home-directory paths
  are never written.
- **Pause notifications (1 hour / until tomorrow) from the tray popover:** the
  popover footer now offers **Pause notifications** for **1 hour** or **Until
  tomorrow** (local 08:00, or the next day at 08:00 once past 08:00). Starting a
  pause clears currently showing message notifications and drops new message
  notifications and unread-increase fallbacks until expiry, while still
  allowing the "open on another computer" takeover alert. While paused, the
  footer shows "Notifications paused · until HH:MM" and clicking it resumes
  immediately; `paused_until` is persisted in `settings.json` so pauses survive
  restarts.

### Changed
- **Windows: messages from the same conversation stack in the Action Center
  instead of replacing one another.** Native Windows toasts now assign each
  conversation a stable hashed `Group` (derived from the conversation title,
  shared by reply-field toasts and conversation unread-increase fallbacks)
  while keeping `Tag` unique per notification id, so multiple messages from one
  sender keep their own stacked entries instead of overwriting each other.
  Clearing message notifications removes every active message group while
  leaving the "open on another computer" takeover alert in its own untouched
  group.
- **macOS notifications now use the UserNotifications framework**
  (`UNUserNotificationCenter`) instead of the deprecated `NSUserNotification`.
  Each notification is delivered under a registered category, so Copy code,
  the quick-action emoji and Mark as Read are buttons alongside the reply
  field, all at once, instead of sharing one slot (Copy code used to replace
  the reply field, and the emoji and Mark as Read lived in the "Show ▾"
  menu). The takeover alert keeps Switch Here / No; clicking a notification
  body still opens the chat. On first launch macOS asks whether Google
  Messages may send notifications (alerts and sounds; the app keeps managing
  its own badges); if that is declined, the app logs it once and shows no
  notifications until they are allowed in System Settings > Notifications.
  Notifications are only available from the bundled app, not from `npm run
  dev`, because the framework requires an app bundle.

### Fixed
- **macOS: "Copy code" is the visible button on every code-bearing
  notification, including ones from reply-able senders.** 1.6.1 left Copy
  code in the "Reply ▾" menu whenever the notification had a reply field, so
  a real MFA code from a contact was two clicks away. Now any message
  notification whose text carries a code shows Copy code as its action
  button. With the UserNotifications migration above, that notification
  keeps its reply field as well; clicking the body still opens the chat.
  Messages without a code keep their reply field, and the takeover alert is
  unchanged.
- **The popover no longer says Connected while Messages is open on another
  computer.** Its connection state is now resolved from the page's last report
  together with the app's own takeover flag, so a "connected" report that
  arrived before the takeover banner, or outlived it, can no longer win. While
  the session is elsewhere the footer shows "Not connected" with "Use here";
  once the session moves back it returns to Connected. The takeover takes
  precedence over connected, loading, offline and phone; signed-out and
  non-Messages pages are shown as before.
- **The "open on another computer" state is recognised again.** Google moved
  its takeover wording to "open in more than one tab or browser", which the
  detector did not match. The detector now also searches open shadow roots
  (the prompt may sit there) and accepts links and tabindex elements as the
  "Use here" control. The shadow-DOM placement is not yet confirmed on a live page. Takeover notification, "Move Google Messages here?"
  prompt, and the popover's elsewhere state follow from that. If the prompt
  still does not show, the app writes `takeover-dump.json` to its data folder
  (on macOS: `~/Library/Application Support/<bundle identifier>/`).

## [1.6.1] - 2026-11-23

### Fixed
- **Drag cursor feedback is back:** dragging files over the window shows the
  "copy" cursor again (the "+" badge on macOS), which 1.6.0 lost when Tauri's
  drag-drop handler was turned off. Drops keep attaching files as in 1.6.0.

### Changed
- **macOS: "Copy code" is the notification's visible button.** On a
  code-bearing message notification without a reply field, the copy button
  is now the notification's action button instead of an item in the
  "Show ▾" menu; clicking the banner body still opens the chat. Notifications
  with a reply field keep Copy code in the menu, because macOS puts the
  Reply button in the action button's place.

## [1.6.0] - 2026-11-23

### Added
- **Copy verification codes from the notification:** a message notification
  whose text carries a code (a standalone 4–8 digit number, or a prefixed code
  like `G-123456`) gets a "Copy code" button on macOS, Windows and Linux.
  Pressing it copies the digits (`123456` for `G-123456`) to the clipboard
  without opening the window.
- **Drag files onto the window to attach them:** files dropped on an open
  chat now reach the Messages page, which attaches them to the composer.
  Tauri's own drag-drop handler is turned off for the main window; before,
  it took the drop and the page only saw the drag.

### Changed
- CI runs the page-script tests on Node 24 (was 22), and the workflows use
  `actions/checkout@v7` / `actions/setup-node@v7`, which drops the
  "Node.js 20 deprecated" warning.

## [1.5.0] - 2026-11-23

### Added
- **Quick reply from notifications (prototype):** message notifications can
  offer a reply field (macOS), a configurable quick-action emoji and "Mark as
  read" (macOS, Linux). The reply is typed and sent through the Messages page
  only after the open conversation is confirmed to match the notification;
  otherwise the window is shown and a "Reply not sent" notification keeps the
  text.
  On macOS the message is sent with a real Return key press from the app,
  because the page ignores clicks and key presses simulated from script; this
  only works in the bundled app, not `npm run dev`. Linux still relies on the
  simulated path and is untested.
- **Recent messages popover (prototype):** left-clicking the tray icon opens
  a small window by the icon listing your five most recent conversations,
  read from the Messages sidebar (including ones where you sent the last
  message or reaction), with their contact photos. The selected
  one has a reply box (Enter sends), the quick-action emoji and "Mark as
  read"; double-click a conversation to open it. The arrow keys move between conversations and Escape or
  clicking elsewhere closes it. Its footer has Settings and Quit buttons. Replies go through the same path as
  notification replies. Right-click opens it too, so it replaces the old tray
  menu; a new "Recent messages from the tray" setting switches back to the
  old show/hide click and right-click menu. macOS and Windows; Linux trays don't report clicks.
  It looks native on each system: a menu bar panel over the system material
  on macOS (with the footer as menu items and ⌘O, ⌘, and ⌘Q), and a
  Windows 11 tray flyout on Windows. It also shows whether Messages is
  connected; when Messages is open on another computer it says "Not
  connected" and offers "Use here" to move the session to this one, and
  replies wait until then. It also shows when you're offline, the phone
  can't be reached, or you aren't signed in. The window fits its content, and says it is loading
  until Messages has shown your conversations.
- **Quick action** setting (Off / 👍 / ❤️ / 🙂) in Settings, with a "+" button
  that opens an emoji picker for any other emoji (pick from a grid, or type
  or paste one).
- **Native Windows toasts (untested on Windows):** Windows notifications are
  now native toasts sent from Rust, with the same reply field, quick-action
  emoji and "Mark as read" button, and "Switch Here" / "No" on the "open on
  another computer" alert. The app registers its AppUserModelID in the
  registry at startup so toasts carry its name and icon, and removes its
  toasts when it quits. Toasts with a reply field stay on screen until
  answered or dismissed. Replies are sent with a real Enter key press through
  WebView2's DevTools protocol.

### Fixed
- The settings gear no longer overlaps the "Sign in" button on the signed-out
  welcome page; it now sits beside it, as it does beside the account avatar.

### Removed
- The WebView2 web-notification path on Windows, and the automatic grant of
  the WebView2 notification permission (microphone and camera are still
  granted for calls).

## [1.4.0] - 2026-11-14

### Fixed
- `cancelAnimationFrame` could cancel an unrelated timer in the page while the
  app was hidden in the tray.
- Clearing message notifications also dismissed the "open on another computer"
  alert on macOS and Linux.
- A new notification could be dismissed almost immediately when another
  conversation was already unread.
- Notifications were cleared several times per read, and repeatedly on Windows
  while the session was open on another computer.
- On Windows, a failed WebView2 notification could loop between the page and
  the backend.
- An invalid start URL in `settings.json` prevented the app from starting; it
  now falls back to the default.
- On macOS and Linux, clicking a notification now opens that conversation
  instead of only focusing the window.
- Linux notifications are closed with a D-Bus `CloseNotification` call instead
  of a replacement notification.

### Changed
- The injected page script moved from a string in `lib.rs` to
  `src-tauri/src/init_script.js`; `lib.rs` and `settings.html` were reorganized
  and duplicated code merged.
- The sidebar is only scanned while the title reports unread messages, and the
  "open on another computer" check is debounced.
- The Settings version badge is read from the app at runtime, and
  `tauri.conf.json` takes its version from `Cargo.toml`.
- Removed the unused `frontend/index.html` and `@tauri-apps/api` dependency;
  generated `src-tauri/gen/schemas` files are no longer tracked.

### Added
- Tests: `npm test` runs regression tests for the injected script, and
  `cargo test` covers settings, URL validation and a check that the command
  list in `lib.rs`, `build.rs` and `capabilities/default.json` stays in sync.
- GitHub Actions workflow that runs both test suites and compiles the app on
  macOS, Windows and Linux.

## [1.3.1] - 2026-11-14

### Fixed
- **Clear desktop notifications & unread badges when read or replied to on phone:**
  - Observes both `<title>` and sidebar `mws-conversation-list-item` DOM state
    (including outgoing `"You: ..."` snippets) so stale `(N)` title counts and
    tray/taskbar/Dock badges clear immediately when messages are read or replied
    to from your phone while the desktop window is unfocused or in the tray.
  - Tracks active notifications by conversation tag/ID (including
    `ServiceWorkerRegistration.showNotification` / `getNotifications`) and
    dismisses OS notifications on Windows (`OrigNotification.close()`), macOS
    (`removeDeliveredNotification` / `removeAllDeliveredNotifications`), and
    Linux D-Bus (`CloseNotification`) when `.close()` is called, a conversation
    is read, or unread count reaches `0`.
  - Adds a low-rate `setTimeout` fallback for `requestAnimationFrame` when
    `document.hidden` is true so Angular flushes phone sync updates while
    hidden in the tray.

## [1.3.0] - 2026-11-12

### Added
- **Background listener & anti-throttling keep-alive:**
  - Disables WebView background throttling (`BackgroundThrottlingPolicy::Disabled`)
    and passes Chromium background timer/renderer flags on Windows WebView2 so
    connections and notifications stay alive when hidden in the tray.
  - Holds a macOS `NSProcessInfo` `UserInitiatedAllowingIdleSystemSleep`
    activity assertion while background keep-alive is active to prevent App Nap
    suspension without blocking idle system sleep.
  - Runs a 30-second Rust heartbeat & connection watchdog
    (`start_background_listener`) that detects OS sleep/wake jumps, monitors
    connection banners, and silently reloads stalled/unresponsive pages (with a
    120-second cooldown, skipping reloads while composing or on a call).
  - Adds a **Keep connected in background** toggle (`background_keep_alive`,
    enabled by default) in Settings.
- **Native notification bridge & unread fallback:**
  - Replaces `tauri-plugin-notification` with a direct OS notification bridge
    (`send_native_notification`): `NSUserNotificationCenter` + persistent
    delegate on macOS, `notify-rust` action listener on Linux, and WebView2
    native `Notification` with `COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS`
    auto-granted on Windows.
  - Exposes a full `EventTarget`-compliant `window.Notification` wrapper with
    reliable click-to-restore-and-focus behavior.
  - Dispatches a fallback native notification if the unread count increases
    while the app is unfocused/hidden and no web `Notification` fires within
    1.5 seconds.
- **"Google Messages is open on another computer" protection:**
  - Detects when another computer takes over the active Google Messages session
    (`"Use here"` prompt), immediately pauses background auto-refresh, and
    releases the macOS App Nap assertion.
  - Pops a native notification alerting the user; clicking it restores the main
    window and opens a confirmation modal (**Move session here** vs. **No, let
    app sleep**). Ignoring the notification or choosing **No** lets the OS sleep
    the app normally.
- **Redesigned Settings UI & larger SVG gear button:**
  - Replaced the flat Settings page with a native-style grouped card layout
    featuring category icon badges, a segmented **System / Light / Dark** theme
    control, auto-save on toggle/theme change, and a sticky footer bar.
  - Replaced the tiny Unicode `⚙` gear button with a crisp 22×22 Material SVG
    cog inside a 34×34 circular button.

### Fixed
- **Windows build & Settings window deadlock:** removed the unsupported
  `browser_accelerator_keys` builder call (suppressing browser-only shortcuts in
  `INIT_SCRIPT` instead), fixed `set_overlay_icon(Some(badge))` ownership,
  matched `WINDOWS_BROWSER_ARGS` across windows sharing the WebView2
  `userDataFolder`, and spawned `show_settings_window` off the UI thread so
  opening Settings never deadlocks WebView2.

## [1.2.0] - 2026-10-26

### Added
- **Unread badges across Taskbar, Dock, and System Tray:**
  - **Windows:** renders a 32×32 red taskbar overlay icon (`set_overlay_icon`)
    with white bitmap digits (`1`–`99`, `99+`) when unread messages exist.
  - **macOS & Linux:** sets the native numeric Dock / launcher badge
    (`set_badge_count`), re-applying the cached unread count when restoring the
    window from tray-only (`Accessory`) mode.
  - **System Tray (all OSes):** dynamically composites a top-right unread dot
    with a cutout halo onto the tray icon (`#EA4335` red on Windows/Linux;
    template silhouette + menu-bar count title on macOS).
- **Click notification to restore & focus:** clicking a desktop notification
  unminimizes, unhides from the tray, and focuses the main window via a new
  `focus_main_window` command.
- **Full window state persistence & cold-start polish:**
  - Persists window `(x, y)` position and `maximized` state alongside
    `(width, height)`, validating on startup that the saved position still
    overlaps an active monitor before restoring.
  - Sets `skip_taskbar(true/false)` on Windows and Linux when hiding/showing to
    the tray.
  - Sets a theme-matched native window background color (`#131314` dark /
    `#ffffff` light) to prevent a white flash while `messages.google.com` loads.
- **Windows WebView2 & cross-platform web-feel cleanup:**
  - Enables Windows 11 `ScrollBarStyle::FluentOverlay` and disables Edge browser
    accelerator keys (`browser_accelerator_keys(false)` to suppress `Ctrl+P`,
    `F3`, `F7`, and `Ctrl+J`).
  - Adds a native `.on_new_window()` handler across all frames and upgrades the
    JS link router to pierce Shadow DOM, handle middle-clicks (`auxclick`), and
    route external non-Google links to the OS browser even without
    `target="_blank"`.
  - Disables viewport rubber-band overscroll (`overscroll-behavior: none`) and
    ghost-dragging of UI links, buttons, and images.
- **Cross-platform keyboard shortcuts (`Ctrl` on Windows/Linux, `Cmd` on macOS):**
  - `Mod+,` opens Settings; `Mod+N` starts a new chat; `Mod+F` / `Mod+K`
    focuses conversation search; `Mod+1`–`9` switches to the 1st–9th
    conversation; `Mod+=` / `Mod+-` / `Mod+0` adjusts native WebView zoom
    (`50%`–`250%`); `Mod+R` / `F5` reloads; `Esc` / `Mod+W` closes Settings and
    `Enter` / `Mod+S` saves Settings.
  - Adds a native macOS Application Menu bar (**Google Messages / Edit / View /
    Window**) while keeping Windows and Linux free of a classic Win32 menu bar.

## [1.1.0] - 2026-10-24

### Added
- **Linux call audio/video support:** added `webkit2gtk` (`cfg(target_os = "linux")`)
  and implemented `grant_media_permissions` to enable WebKitGTK's
  `enable-media-stream` and `enable-webrtc` settings and auto-allow
  `UserMediaPermissionRequest` prompts.
- **macOS Dock icon hiding when in tray:** switches `tauri::ActivationPolicy` to
  `Accessory` whenever the main window is hidden (closing to tray, left-clicking
  the tray icon to hide, or launching with **Start in Tray** enabled) and back
  to `Regular` when the window is shown again.

### Fixed
- **Google Sign-In passkey failure in embedded webview:** disabled WebAuthn /
  `PublicKeyCredential` capability advertisement across all frames so
  `accounts.google.com` skips the unsupported embedded-webview passkey prompt
  and goes directly to "Approve on another device" (Google Prompt) or password
  sign-in.

## [1.0.0] - 2026-07-06

### Added
- Per-architecture build scripts: `scripts/build.sh` (macOS Apple Silicon;
  Linux x86_64/aarch64, cross-compiling as needed) and `scripts/build.ps1`
  (Windows x64/ARM64, cross-compiling via the MSVC toolchain). Each targets
  the architectures relevant to its OS — macOS ships Apple Silicon only,
  Windows and Linux ship both x86_64 and aarch64.
- `scripts/setup-dev.sh`/`.ps1` now also install what those build scripts
  need: the extra Rust targets, both MSVC VC++ Tools toolsets on Windows, and
  (best-effort, apt-based distros only) the Linux cross C toolchain +
  target-arch WebKitGTK dev libraries.

### Fixed
- IPC from the Messages page itself had **never worked**: every `invoke` from
  the main window was rejected with `"not allowed. Plugin not found"`, so the
  tray unread badge and the external-link handoff were silently dead (the root
  cause the earlier click/link diagnostics were chasing). Two things were
  required:
  - the app's own commands must be declared in the ACL manifest
    (`tauri_build::AppManifest::commands` in `build.rs`) and granted as
    `allow-*` permissions in `capabilities/default.json`;
  - `https://messages.google.com/*` must be listed as a `remote` origin there
    — Tauri denies IPC from remote domains by default (note: an origin without
    the `/*` path wildcard does not match).
- Debug builds now log command invocations (`[ipc] …`) to stderr so a broken
  IPC path is visible in `npm run dev` instead of failing silently.

### Added
- Dedicated **Settings window** (local `frontend/settings.html`, opened from the
  tray menu or the new floating gear button injected into the Messages web UI):
  - **Launch at Login** and **Start in Tray** (moved out of the tray menu).
  - **Show notifications** toggle — the injected `Notification` wrapper now
    honors it (an inert stand-in is returned when off), applied live on save.
  - **Theme** override (System / Light / Dark) — applied live to all windows
    and on startup.
  - **Start URL** override with http(s) validation.
- Main window **size memory**: the window's size is saved when it closes to
  tray or the app quits, and restored on next launch.

### Changed
- Tray menu simplified to **Show / Settings… / Quit**; the checkable
  "Launch at Login" / "Start in Tray" items were replaced by the settings
  window so their check state can't drift from `settings.json`.
- `show_notifications` now defaults to **on** for fresh installs and for
  `settings.json` files written before the field existed.

### Removed
- Temporary click/link diagnostics from the injected script and
  `open_external` (added while tracking down the Account-button behavior).
- Invalid `commands` block in `capabilities/default.json` (not part of the
  capability schema; app commands aren't ACL-gated and it was silently
  ignored).

## [0.4.1] - 2026-05-31

### Added
- External links (e.g. the Google Fi account button → `fi.google.com/account`)
  now open in the OS default browser instead of being silently dropped. Links to
  `messages.google.com` still navigate in-window; everything else is handed off
  via `tauri-plugin-opener`.

### Changed
- Replaced the deprecated `tauri-plugin-shell` open path with
  `tauri-plugin-opener`.

### Fixed
- Tray icon is now visible on Windows/Linux dark taskbars: those platforms don't
  support macOS-style template icons, so the black silhouette was invisible on a
  dark taskbar. They now use a colored bubble glyph; macOS keeps the monochrome
  template that tints for light/dark menu bars.
- `scripts/setup-dev.ps1` now detects the actual MSVC C++ toolset via `vswhere`
  and adds the "Desktop development with C++" workload when missing, instead of
  skipping it whenever the Build Tools package merely exists. This was the cause
  of `error: linker 'link.exe' not found` on Windows.

### Changed
- Setup scripts now end with a verification pass: print tool versions and, on
  Windows, confirm the MSVC linker matching the active Rust host triple is
  present (ARM64 vs x64 are separate components) — surfacing a missing toolset
  before the first build instead of as a cryptic linker error.

## [0.4.0] - 2026-05-31

### Added
- Tray settings as checkable menu items:
  - **Launch at Login** — toggles the OS login item via `tauri-plugin-autostart`.
  - **Start in Tray** — launches with the window hidden; persisted to
    `settings.json` in the app config dir.
- `Settings` struct + JSON load/save helpers for user preferences.
- Project docs: `README.md`, `CHANGELOG.md`, and `TODO.md` (tracks the Linux
  audio work, Windows build verification, and a future proper settings window).
- Developer environment setup scripts: `scripts/setup-dev.sh` (macOS/Linux) and
  `scripts/setup-dev.ps1` (Windows) — install Rust, Node.js, and the platform
  build prerequisites, then run `npm install`.

### Changed
- Load `messages.google.com/web/` directly (the canonical entry) instead of the
  `/web/authentication` pairing sub-route — when already paired this lands on the
  cached conversation list and skips an extra redirect on startup.
- Real app icon (blue chat bubble) replacing the blank blue square, regenerated
  for all platforms. The menu-bar tray now uses a dedicated transparent bubble
  glyph so `icon_as_template` renders a proper silhouette instead of a solid
  square. Removed the stale, unused root `icons/` directory.

### Notes
- Cold-start "reloads everything" is the Messages SPA re-initializing and
  re-syncing with the phone, not a missing cache — the HTTP `NetworkCache` and
  service-worker registration already persist. Close-to-tray keeps the process
  warm so reopening is instant; "Start in Tray" + "Launch at Login" minimize
  cold starts in daily use.

## [0.3.0] - 2026-05-31

### Added
- Microphone/camera support for calls:
  - **macOS:** `NSMicrophoneUsageDescription` / `NSCameraUsageDescription` in
    `Info.plist`, plus the plist embedded directly into the binary
    (`__TEXT,__info_plist` via `build.rs`) so capture also works under
    `tauri dev` / the unbundled binary. `Entitlements.plist` added for
    hardened-runtime release signing.
  - **Windows:** auto-grant of WebView2 microphone/camera `PermissionRequested`
    events so calls aren't prompted every session (`cfg(windows)`).

### Notes
- WebKit (macOS/Linux) already auto-grants the page's media request via `wry`;
  the blocker was the OS-level usage descriptions.
- Linux call audio still requires work — see `TODO.md`.

## [0.2.0] - 2026-05-31

### Added
- Google Fi **Calls** and **Voicemail** support: their `target="_blank"` links
  (and `window.open`) to `messages.google.com` are intercepted and navigated
  in the same window, so they behave as tabs instead of being dropped.

### Changed
- Present a Safari user-agent on macOS/Linux (the embedded WebKit UA omits the
  `Version/… Safari/…` token, which made the Fi calls app reject it as an
  unsupported browser). Windows keeps WebView2's native, always-current Edge UA.

## [0.1.0] - 2026-05-31

### Added
- Initial Tauri-based, non-Electron desktop wrapper for Google Messages.
- Native window loading `messages.google.com`.
- System tray icon: left-click toggles the window, right-click menu with
  **Show / Quit**.
- Close-to-tray instead of quitting; single-instance enforcement.
- System notifications, even when the window is hidden.
- Follows the system light/dark theme.
- Unread-count surfaced via the tray tooltip.

### Fixed
- Startup crash (`SIGABRT` in `did_finish_launching`) caused by a duplicate
  `main` window declared in both `tauri.conf.json` and code.
- Two tray icons / unresponsive right-click, caused by the tray being declared
  in both `tauri.conf.json` and code.
