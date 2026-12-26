use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    Mutex, OnceLock,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_autostart::ManagerExt;

#[cfg(target_os = "macos")]
use macos_native::{
    clear_notifications as clear_os_notifications, close_notification as close_os_notification,
    send_notification as send_os_notification,
};

// File layout: constants, statics and types first, then every free function
// grouped by feature (shared helpers → settings → windows → keep-alive →
// notifications → tray/badges → menus → permissions → Tauri commands → `run`),
// then the macOS-native module. The injected page script lives in
// `init_script.js`.

// Logs an IPC command invocation to stderr in debug builds only.
macro_rules! ipc_log {
    ($($arg:tt)*) => {
        #[cfg(debug_assertions)]
        eprintln!("[ipc] {}", format_args!($($arg)*));
    };
}

// =============================================================================
// Constants
// =============================================================================

const APP_NAME: &str = "Google Messages";
const MAIN_WINDOW: &str = "main";
const SETTINGS_WINDOW: &str = "settings";
const POPOVER_WINDOW: &str = "popover";
const TRAY_ID: &str = "main";
// Identifier of the "open on another computer" notification.
const TAKEOVER_NOTIFICATION_ID: &str = "gm-takeover";

// Default start URL if the user has not customized it. The canonical web
// entry point: when already paired this lands straight on the (cached)
// conversation list; when not paired it redirects to the QR pairing page on
// its own. Loading the pairing sub-route directly added an extra hop.
const DEFAULT_START_URL: &str = "https://messages.google.com/web/";
const MESSAGES_HOST: &str = "messages.google.com";

// Quick-action emoji offered on message notifications until the user picks
// another (or turns it off) in Settings.
const DEFAULT_QUICK_ACTION: &str = "👍";
// Upper bound on the stored quick action, in bytes: room for any single emoji
// (including multi-part ones), not for arbitrary text.
const MAX_QUICK_ACTION_BYTES: usize = 32;

// Main window geometry (logical pixels): size used until one is remembered,
// and the minimum the window can be resized (or restored) to.
const DEFAULT_MAIN_SIZE: (f64, f64) = (1100.0, 780.0);
const MIN_MAIN_SIZE: (f64, f64) = (400.0, 500.0);

// Tray popover size and its gap from the tray icon and screen edges (logical
// pixels), and how many recent conversations it lists. The height is a
// maximum: the window shrinks to fit its content, down to the minimum.
const POPOVER_SIZE: (f64, f64) = (360.0, 460.0);
const POPOVER_MIN_HEIGHT: f64 = 160.0;
const POPOVER_GAP: f64 = 6.0;
// Corner radius of the macOS popover's material; keep in step with the
// border-radius in popover.html.
#[cfg(target_os = "macos")]
const POPOVER_CORNER_RADIUS: f64 = 12.0;
const MAX_RECENT_CONVERSATIONS: usize = 5;
// Longest contact photo URL passed to the popover (the page scales photos to
// a few KB; keep in step with MAX_PHOTO_CHARS in init_script.js).
const MAX_PHOTO_CHARS: usize = 100_000;
// Connection states the page may report for the popover: connected, open on
// another computer, no internet, can't reach the phone, signed out or not
// paired, and still loading.
const CONNECTION_STATES: [&str; 6] = [
    "connected",
    "elsewhere",
    "offline",
    "phone",
    "signed-out",
    "loading",
];
// The right-button state that opens the popover or tray menu: macOS menus
// open on press, Windows menus on release (the only right-click it reports).
#[cfg(target_os = "macos")]
const TRAY_MENU_BUTTON_STATE: MouseButtonState = MouseButtonState::Down;
#[cfg(windows)]
const TRAY_MENU_BUTTON_STATE: MouseButtonState = MouseButtonState::Up;
// Clicking the tray icon while the popover is open first takes focus from the
// popover, which hides it; a click this soon after that must not reopen it.
const POPOVER_REOPEN_GUARD: Duration = Duration::from_millis(400);

// Minimum gap between watchdog-triggered reloads so auto-reload can never loop.
const AUTO_RELOAD_COOLDOWN_SECS: u64 = 120;

// Notification pause durations and local morning boundary (08:00).
const PAUSE_ONE_HOUR_SECS: i64 = 3_600;
const PAUSE_MORNING_HOUR_SECS: i64 = 8 * 3_600;
const SECS_PER_DAY: i64 = 86_400;

// Bounded diagnostics rings and export filename (in app_data_dir).
const MAX_CONNECTION_HISTORY: usize = 20;
const MAX_DIAGNOSTIC_LOG: usize = 50;
const MAX_DIAGNOSTIC_LINE_CHARS: usize = 300;
const DIAGNOSTICS_FILENAME: &str = "diagnostics.json";

// Compile-time build identity embedded by build.rs (git short SHA + UTC date).
const BUILD_SHA: &str = env!("GIT_SHA");
const BUILD_DATE: &str = env!("BUILD_DATE");

// Update check against the GitHub Releases API. Installing goes through the
// updater plugin (see install_update), which verifies the artifact's minisign
// signature independently of OS code signing.
const LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/ebev/Google-Messages-Desktop/releases/latest";
const RELEASES_LIST_URL: &str =
    "https://api.github.com/repos/ebev/Google-Messages-Desktop/releases?per_page=10";
const UPDATE_CHECK_STARTUP_DELAY: Duration = Duration::from_secs(3);
const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RELEASE_RESPONSE_BYTES: u64 = 256 * 1024;
const UPDATE_CHECK_USER_AGENT: &str =
    concat!("Google-Messages-Desktop/", env!("CARGO_PKG_VERSION"));
// Updater manifests (latest.json, built by CI and attached to every release).
// Stable uses GitHub's static "latest release" asset redirect; prereleases
// have no such alias, so their manifest URL embeds the tag found by the
// channel's release-list walk.
const UPDATER_STABLE_ENDPOINT: &str =
    "https://github.com/ebev/Google-Messages-Desktop/releases/latest/download/latest.json";
const UPDATER_RELEASE_DOWNLOAD_BASE: &str =
    "https://github.com/ebev/Google-Messages-Desktop/releases/download/";
const UPDATER_MANIFEST_NAME: &str = "latest.json";
// Download progress events sent to the Settings window during an install.
const UPDATE_PROGRESS_EVENT: &str = "gm-update-progress";

// What a Windows toast reports back when it is clicked: `launch` for the body,
// and each button's `arguments`. The reply text arrives under the input's id.
#[cfg(any(windows, test))]
const TOAST_ARG_OPEN: &str = "open";
#[cfg(any(windows, test))]
const TOAST_ARG_REPLY: &str = "reply";
#[cfg(any(windows, test))]
const TOAST_ARG_QUICK: &str = "quick";
#[cfg(any(windows, test))]
const TOAST_ARG_READ: &str = "read";
#[cfg(any(windows, test))]
const TOAST_ARG_SWITCH: &str = "switch";
#[cfg(any(windows, test))]
const TOAST_ARG_NO: &str = "no";
#[cfg(any(windows, test))]
const TOAST_ARG_COPY_CODE: &str = "copycode";
#[cfg(any(windows, test))]
const TOAST_REPLY_INPUT: &str = "reply";
// Toast group for the "open on another computer" alert. Message toasts use
// per-conversation hashed groups (`conv-<16 hex>`) or per-id singleton groups
// (`plain-<16 hex>`), so clearing message groups never touches takeover.
#[cfg(any(windows, test))]
const TOAST_GROUP_TAKEOVER: &str = "takeover";

#[cfg(windows)]
const WINDOWS_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
     --disable-background-timer-throttling \
     --disable-renderer-backgrounding \
     --disable-backgrounding-occluded-windows";

// On macOS & Linux the embedded WebKit view's default user-agent omits the
// "Version/… Safari/…" token, so some Google properties (e.g. the Fi calls app)
// reject it as an unsupported browser. Override it to present as Safari, which
// is the engine we actually are.
//
// On Windows we deliberately leave the UA alone: the Chromium-based WebView2
// runtime already sends a complete, always-current Edge UA that these apps
// accept, and hard-coding a version string here would only go stale.
#[cfg(any(target_os = "macos", target_os = "linux"))]
const USER_AGENT: Option<&str> = Some("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Safari/605.1.15");
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
const USER_AGENT: Option<&str> = None;

// Script injected into the main webview on load (including subframes); see the
// header of init_script.js for what it does. The two `__GM_*_DEFAULT__` tokens
// in it are replaced with the persisted settings before injection.
const INIT_SCRIPT: &str = include_str!("init_script.js");

// =============================================================================
// Statics
// =============================================================================

// Tracks the latest unread count so the Dock/taskbar badge can be re-applied
// whenever the main window transitions back from tray-only (Accessory) mode.
static LAST_UNREAD_COUNT: AtomicU32 = AtomicU32::new(0);
// Tracks the last unread count applied to the tray so repeated title mutations
// with the same count don't re-apply icons/tooltips.
static LAST_TRAY_COUNT: AtomicU32 = AtomicU32::new(u32::MAX);

// Cached RGBA buffers for the base and badged tray icons to avoid repeated PNG
// decoding and compositing on every unread count change.
static BASE_TRAY_ICON: OnceLock<IconData> = OnceLock::new();
static BADGED_TRAY_ICON: OnceLock<IconData> = OnceLock::new();

// Tracks the main window's zoom percentage (100 = 1.0x, clamped to 50..=250).
static ZOOM_PERCENT: AtomicU32 = AtomicU32::new(100);

// Tracks the main window's last maximized state on Windows so the custom
// Maximize/Restore titlebar button stays in sync across snaps and shortcuts.
#[cfg(windows)]
static LAST_MAIN_MAXIMIZED: AtomicBool = AtomicBool::new(false);

// Live runtime flags mirrored from Settings and page state:
static SHOW_NOTIFICATIONS: AtomicBool = AtomicBool::new(true);
static BACKGROUND_KEEP_ALIVE: AtomicBool = AtomicBool::new(true);
static TRAY_POPOVER: AtomicBool = AtomicBool::new(true);
static CHECK_UPDATES: AtomicBool = AtomicBool::new(true);
static UPDATE_CHANNEL_PRERELEASE: AtomicBool = AtomicBool::new(false);
// Ensures the automatic startup update check runs at most once per app launch.
static STARTUP_UPDATE_CHECK_DONE: AtomicBool = AtomicBool::new(false);
// In-memory cache of the most recent successful update check result.
static LAST_UPDATE_CHECK: Mutex<Option<UpdateStatus>> = Mutex::new(None);
// True while install_update is downloading or installing, so a second click
// (or a second Settings window) cannot start a parallel install.
static UPDATE_INSTALL_RUNNING: AtomicBool = AtomicBool::new(false);
// Unix-epoch seconds until which message notifications are paused (mirrored
// from Settings::paused_until); None = not paused.
static NOTIFICATIONS_PAUSED_UNTIL: Mutex<Option<i64>> = Mutex::new(None);
// True when "Google Messages is open on another computer" is active and the
// user hasn't switched the session back here; while true, background keep-alive
// and auto-refresh are paused so the OS can sleep the app normally.
static SESSION_YIELDED: AtomicBool = AtomicBool::new(false);
// Watchdog counters for the background heartbeat loop.
static PENDING_HEARTBEAT_PINGS: AtomicU32 = AtomicU32::new(0);
static UNHEALTHY_STREAK: AtomicU32 = AtomicU32::new(0);
static LAST_AUTO_RELOAD_SECS: AtomicU64 = AtomicU64::new(0);

// The latest conversations the page reported for the tray popover, and when
// the popover last hid itself because it lost focus.
static RECENT_CONVERSATIONS: Mutex<Vec<RecentConversation>> = Mutex::new(Vec::new());
// The page's last reported connection state (see CONNECTION_STATES); empty
// until the page reports one. What the popover shows is this combined with
// SESSION_YIELDED by resolve_connection_state.
static CONNECTION_STATE: Mutex<String> = Mutex::new(String::new());
// Bounded rings and session counters for public diagnostics exports.
static CONNECTION_HISTORY: Mutex<VecDeque<ConnectionTransition>> = Mutex::new(VecDeque::new());
static DIAGNOSTIC_LOG: Mutex<VecDeque<DiagnosticEntry>> = Mutex::new(VecDeque::new());
static NOTIFICATIONS_SENT: AtomicU64 = AtomicU64::new(0);
static NOTIFICATIONS_SUPPRESSED: AtomicU64 = AtomicU64::new(0);
static POPOVER_HIDDEN_AT: Mutex<Option<Instant>> = Mutex::new(None);
// The popover's height as its page last asked for (fit to its content), and
// the tray icon it was last opened from, so a new height keeps it anchored.
static POPOVER_HEIGHT: Mutex<f64> = Mutex::new(POPOVER_SIZE.1);
static POPOVER_ANCHOR: Mutex<Option<PopoverAnchor>> = Mutex::new(None);

// The tray menu, attached to the icon only while it is open, so that clicks
// reach the app and right-click can open the popover instead (with a menu
// attached, macOS opens it on a left-click too and the app never sees the
// click). Linux trays report no clicks, so there the menu stays attached.
#[cfg(not(target_os = "linux"))]
static TRAY_MENU: OnceLock<Menu<tauri::Wry>> = OnceLock::new();

// Notifications currently on screen on Linux, by our notification id.
#[cfg(target_os = "linux")]
static LINUX_NOTIFS: OnceLock<std::sync::Mutex<LinuxNotifMap>> = OnceLock::new();

// =============================================================================
// Types
// =============================================================================

#[cfg(target_os = "linux")]
type LinuxNotifMap = std::collections::HashMap<String, notify_rust::NotificationHandle>;

// What an OS notification is for, which decides the buttons it offers.
#[derive(Clone, Debug, PartialEq)]
enum NotificationKind {
    // "Open on another computer": offers to move the session here.
    Takeover,
    // A message from one identifiable conversation: offers a reply field,
    // "mark as read", and the quick-action emoji if one is configured.
    Conversation { quick_action: Option<String> },
    // Anything else: no buttons, clicking opens the window.
    Plain,
}

// A conversation shown in the tray popover, as read from the page's
// conversation list.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct RecentConversation {
    title: String,
    // The sidebar's preview of the latest message ("You: …" when it was the
    // user's own).
    snippet: String,
    // Relative time as the page shows it ("2 min", "Mon"); may be empty.
    time: String,
    unread: bool,
    // False when another conversation has the same name, so a reply could
    // not be routed to the right one.
    can_reply: bool,
    // The contact's photo as a data:image URL (or an https URL), or empty.
    photo: String,
    // The row's Messages conversation link path (e.g. "/web/conversations/<id>"),
    // or empty when the row has no link.
    href: String,
}

// Everything the popover page needs to draw itself.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PopoverState {
    conversations: Vec<RecentConversation>,
    // One of CONNECTION_STATES, or empty if the page hasn't said; see
    // resolve_connection_state.
    connection: String,
    quick_action: String,
    theme: Option<String>,
    // Unix-epoch seconds until which message notifications are paused, or
    // None when not paused (or already expired).
    notifications_paused_until: Option<i64>,
}

// A rectangle in physical pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
struct PxRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

// Where the popover was last opened: the tray icon and its monitor's work
// area (physical pixels), and that monitor's scale factor.
#[derive(Clone, Copy, Debug, PartialEq)]
struct PopoverAnchor {
    icon: PxRect,
    work: PxRect,
    scale: f64,
}

// Something the user did from a conversation notification without opening
// the window.
#[derive(Debug, PartialEq)]
enum NotificationAction {
    // Send this text to the conversation (typed reply or quick-action emoji).
    Reply(String),
    MarkRead,
    // Put this verification code on the clipboard (see `verification_code`).
    CopyCode(String),
}

// The button offered on a message notification whose body has a code.
const COPY_CODE_LABEL: &str = "Copy code";

// Decoded icon pixels: (RGBA bytes, width, height).
type IconData = (Vec<u8>, u32, u32);

#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum UpdateChannel {
    #[default]
    Stable,
    Prerelease,
}

impl<'de> Deserialize<'de> for UpdateChannel {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Option::<String>::deserialize(deserializer)?;
        Ok(match raw.as_deref() {
            Some("prerelease") => Self::Prerelease,
            _ => Self::Stable,
        })
    }
}

// User-facing settings, persisted to settings.json in the app config dir.
// (Launch-at-login is tracked by the autostart plugin's own OS state, so it is
// not duplicated here.)
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
struct Settings {
    /// When true, the app launches with the window hidden (tray only).
    start_in_tray: bool,
    /// URL the main window loads on launch. Defaults to Google Messages.
    start_url: Option<String>,
    /// When true, the app shows native web notifications (the web app's own).
    show_notifications: bool,
    /// When true, keeps the webview active in the background and recovers
    /// stalled connections (automatically pauses if open on another computer).
    background_keep_alive: bool,
    /// UI theme override: "system", "light", or "dark".
    theme: Option<String>,
    /// When true, left-clicking the tray icon shows the recent-messages
    /// popover; when false it shows or hides the main window.
    tray_popover: bool,
    /// Emoji sent by the quick-action button on message notifications; empty
    /// turns the button off.
    quick_action: String,
    /// Remembered window geometry for the main webview.
    main_window_size: Option<WindowSize>,
    /// Mirrored copy of the autostart plugin state so the settings page can show it.
    launch_at_login: bool,
    /// Unix-epoch seconds until which message notifications are paused; None = not paused.
    paused_until: Option<i64>,
    /// When true, checks GitHub Releases once on startup for a newer version.
    check_updates: bool,
    /// When true, Settings offers to download and install an available update
    /// in place (Windows and macOS); when false it only links to the release.
    auto_install_updates: bool,
    /// Release channel checked for updates: "stable" (default) or "prerelease".
    update_channel: UpdateChannel,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            start_in_tray: false,
            start_url: None,
            // Notifications and background keep-alive on by default — also the
            // fallback for settings.json files written before these fields
            // existed (via #[serde(default)]).
            show_notifications: true,
            background_keep_alive: true,
            theme: None,
            tray_popover: true,
            quick_action: DEFAULT_QUICK_ACTION.to_string(),
            main_window_size: None,
            launch_at_login: false,
            paused_until: None,
            check_updates: true,
            auto_install_updates: true,
            update_channel: UpdateChannel::Stable,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ReleaseInfo {
    tag_name: String,
    version: String,
    html_url: String,
    prerelease: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct UpdateStatus {
    current_version: String,
    build_sha: String,
    build_date: String,
    /// One of: "unchecked", "up_to_date", "update_available", "error", or,
    /// after install_update, "installed_restart_pending". ("installing" is
    /// only ever reported through the progress event, never returned.)
    status: String,
    latest_version: Option<String>,
    release_url: Option<String>,
    is_prerelease: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
struct WindowSize {
    width: f64,
    height: f64,
    x: Option<f64>,
    y: Option<f64>,
    maximized: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct ConnectionTransition {
    ts: u64,
    state: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct DiagnosticEntry {
    ts: u64,
    line: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct DiagnosticsSettings {
    start_in_tray: bool,
    launch_at_login: bool,
    show_notifications: bool,
    background_keep_alive: bool,
    tray_popover: bool,
    theme: String,
    quick_action_configured: bool,
    has_custom_start_url: bool,
    has_saved_window_geometry: bool,
    notifications_paused: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct DiagnosticsCounts {
    conversations_reported: usize,
    unread_total: u32,
    notifications_sent: u64,
    notifications_suppressed: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct DiagnosticsReport {
    app_version: String,
    build_sha: String,
    build_date: String,
    build_channel: String,
    os: String,
    os_version: String,
    arch: String,
    exported_at: u64,
    settings: DiagnosticsSettings,
    connection_state: String,
    connection_history: Vec<ConnectionTransition>,
    diagnostic_log: Vec<DiagnosticEntry>,
    counts: DiagnosticsCounts,
}

struct DiagnosticsSnapshot<'a> {
    exported_at: u64,
    os_version: String,
    settings: &'a Settings,
    connection_state: &'a str,
    connection_history: &'a [ConnectionTransition],
    diagnostic_log: &'a [DiagnosticEntry],
    conversations_reported: usize,
    unread_total: u32,
    notifications_sent: u64,
    notifications_suppressed: u64,
}

fn normalize_connection_state(state: &str) -> &'static str {
    CONNECTION_STATES
        .iter()
        .copied()
        .find(|&valid| valid == state)
        .unwrap_or("")
}

fn is_path_segment_delim(ch: char) -> bool {
    matches!(
        ch,
        '/' | '\\' | '\'' | '"' | ',' | ';' | ')' | ']' | '}' | '>'
    ) || ch.is_whitespace()
}

// Replaces `/Users/<name>`, `/home/<name>`, and `<drive>:\Users\<name>` (or
// forward-slash Windows form) with `<redacted>` so OS usernames never leak
// into exported diagnostics.
fn scrub_home_paths(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        let rest = &input[i..];
        let matched_prefix_len = if rest.starts_with("/Users/") {
            Some("/Users/".len())
        } else if rest.starts_with("/home/") {
            Some("/home/".len())
        } else if bytes.len().saturating_sub(i) >= 9
            && bytes[i].is_ascii_alphabetic()
            && bytes[i + 1] == b':'
            && matches!(bytes[i + 2], b'\\' | b'/')
            && bytes[i + 3..i + 8].eq_ignore_ascii_case(b"users")
            && matches!(bytes[i + 8], b'\\' | b'/')
        {
            Some(9)
        } else {
            None
        };

        if let Some(prefix_len) = matched_prefix_len {
            out.push_str(&input[i..i + prefix_len]);
            i += prefix_len;
            let seg_start = i;
            while i < input.len() {
                let ch = input[i..].chars().next().unwrap();
                if is_path_segment_delim(ch) {
                    break;
                }
                i += ch.len_utf8();
            }
            if i > seg_start {
                out.push_str("<redacted>");
            }
        } else {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn sanitize_diagnostic_line(line: &str) -> String {
    let mut single_line = String::with_capacity(line.len());
    for ch in line.chars() {
        if ch.is_control() {
            single_line.push(' ');
        } else {
            single_line.push(ch);
        }
    }
    let scrubbed = scrub_home_paths(single_line.trim());
    truncate_chars(&scrubbed, MAX_DIAGNOSTIC_LINE_CHARS)
}

fn push_connection_transition(ring: &mut VecDeque<ConnectionTransition>, ts: u64, state: &str) {
    let normalized = normalize_connection_state(state);
    if ring.back().is_some_and(|last| last.state == normalized) {
        return;
    }
    if ring.len() >= MAX_CONNECTION_HISTORY {
        ring.pop_front();
    }
    ring.push_back(ConnectionTransition {
        ts,
        state: normalized.to_string(),
    });
}

fn record_connection_transition(state: &str) {
    if let Ok(mut ring) = CONNECTION_HISTORY.lock() {
        push_connection_transition(&mut ring, now_epoch_secs(), state);
    }
}

fn push_diagnostic_line(ring: &mut VecDeque<DiagnosticEntry>, ts: u64, line: &str) {
    let sanitized = sanitize_diagnostic_line(line);
    if sanitized.is_empty() {
        return;
    }
    if ring.len() >= MAX_DIAGNOSTIC_LOG {
        ring.pop_front();
    }
    ring.push_back(DiagnosticEntry {
        ts,
        line: sanitized,
    });
}

fn record_diagnostic_line(line: &str) {
    if let Ok(mut ring) = DIAGNOSTIC_LOG.lock() {
        push_diagnostic_line(&mut ring, now_epoch_secs(), line);
    }
}

#[cfg(any(target_os = "linux", test))]
fn parse_os_release(contents: &str) -> Option<String> {
    let unquote = |v: &str| {
        let v = v.trim();
        v.strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .or_else(|| v.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
            .unwrap_or(v)
            .trim()
            .to_string()
    };
    let mut name = None;
    let mut version_id = None;
    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if let Some(val) = line.strip_prefix("PRETTY_NAME=") {
            let pretty = unquote(val);
            if !pretty.is_empty() {
                return Some(pretty);
            }
        } else if let Some(val) = line.strip_prefix("NAME=") {
            let parsed = unquote(val);
            if !parsed.is_empty() {
                name = Some(parsed);
            }
        } else if let Some(val) = line.strip_prefix("VERSION_ID=") {
            let parsed = unquote(val);
            if !parsed.is_empty() {
                version_id = Some(parsed);
            }
        }
    }
    match (name, version_id) {
        (Some(n), Some(v)) => Some(format!("{n} {v}")),
        (Some(n), None) => Some(n),
        _ => None,
    }
}

fn os_version_string() -> String {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("sw_vers")
            .arg("-productVersion")
            .output()
        {
            if out.status.success() {
                let ver = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !ver.is_empty() {
                    return format!("macOS {ver}");
                }
            }
        }
        "macOS".to_string()
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(contents) = std::fs::read_to_string("/etc/os-release") {
            if let Some(pretty) = parse_os_release(&contents) {
                return pretty;
            }
        }
        if let Ok(kernel) = std::fs::read_to_string("/proc/sys/kernel/osrelease") {
            let k = kernel.trim();
            if !k.is_empty() {
                return format!("Linux {k}");
            }
        }
        "Linux".to_string()
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(out) = std::process::Command::new("cmd")
            .args(["/C", "ver"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            if out.status.success() {
                let ver = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !ver.is_empty() {
                    return ver;
                }
            }
        }
        "Windows".to_string()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        std::env::consts::OS.to_string()
    }
}

fn build_diagnostics_json(snapshot: &DiagnosticsSnapshot<'_>) -> Result<String, serde_json::Error> {
    let build_channel = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    }
    .to_string();

    let theme = match snapshot.settings.theme.as_deref() {
        Some("light") => "light",
        Some("dark") => "dark",
        _ => "system",
    }
    .to_string();

    let now_i64 = snapshot.exported_at.min(i64::MAX as u64) as i64;
    let settings = DiagnosticsSettings {
        start_in_tray: snapshot.settings.start_in_tray,
        launch_at_login: snapshot.settings.launch_at_login,
        show_notifications: snapshot.settings.show_notifications,
        background_keep_alive: snapshot.settings.background_keep_alive,
        tray_popover: snapshot.settings.tray_popover,
        theme,
        quick_action_configured: !snapshot.settings.quick_action.trim().is_empty(),
        has_custom_start_url: snapshot.settings.start_url.is_some(),
        has_saved_window_geometry: snapshot.settings.main_window_size.is_some(),
        notifications_paused: is_paused(snapshot.settings.paused_until, now_i64),
    };

    let history_start = snapshot
        .connection_history
        .len()
        .saturating_sub(MAX_CONNECTION_HISTORY);
    let connection_history = snapshot.connection_history[history_start..]
        .iter()
        .map(|entry| ConnectionTransition {
            ts: entry.ts,
            state: normalize_connection_state(&entry.state).to_string(),
        })
        .collect();

    let log_start = snapshot
        .diagnostic_log
        .len()
        .saturating_sub(MAX_DIAGNOSTIC_LOG);
    let diagnostic_log = snapshot.diagnostic_log[log_start..]
        .iter()
        .map(|entry| DiagnosticEntry {
            ts: entry.ts,
            line: sanitize_diagnostic_line(&entry.line),
        })
        .collect();

    let report = DiagnosticsReport {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        build_sha: BUILD_SHA.to_string(),
        build_date: BUILD_DATE.to_string(),
        build_channel,
        os: std::env::consts::OS.to_string(),
        os_version: snapshot.os_version.clone(),
        arch: std::env::consts::ARCH.to_string(),
        exported_at: snapshot.exported_at,
        settings,
        connection_state: normalize_connection_state(snapshot.connection_state).to_string(),
        connection_history,
        diagnostic_log,
        counts: DiagnosticsCounts {
            conversations_reported: snapshot.conversations_reported,
            unread_total: snapshot.unread_total,
            notifications_sent: snapshot.notifications_sent,
            notifications_suppressed: snapshot.notifications_suppressed,
        },
    };

    serde_json::to_string_pretty(&report)
}

// =============================================================================
// Shared helpers
// =============================================================================

fn main_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window(MAIN_WINDOW)
}

// Runs a script in the main window's page, if the window exists.
fn eval_in_main(app: &tauri::AppHandle, script: &str) {
    if let Some(window) = main_window(app) {
        let _ = window.eval(script);
    }
}

#[cfg(target_os = "macos")] // only the macOS app menu needs this
fn is_main_focused(app: &tauri::AppHandle) -> bool {
    main_window(app).is_some_and(|w| w.is_focused().unwrap_or(false))
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn now_epoch_secs_i64() -> i64 {
    now_epoch_secs().min(i64::MAX as u64) as i64
}

fn current_paused_until() -> Option<i64> {
    NOTIFICATIONS_PAUSED_UNTIL.lock().ok().and_then(|g| *g)
}

fn set_paused_until_state(until: Option<i64>) {
    if let Ok(mut guard) = NOTIFICATIONS_PAUSED_UNTIL.lock() {
        *guard = until;
    }
}

fn pause_until_1h(now_secs: i64) -> i64 {
    now_secs.saturating_add(PAUSE_ONE_HOUR_SECS)
}

// Computes the Unix-epoch timestamp for the next local 08:00 given UTC epoch
// seconds and the local UTC offset in seconds (local - UTC). Before local
// 08:00 this is today at 08:00; at or after 08:00 it is tomorrow at 08:00.
fn pause_until_tomorrow_8am(now_secs: i64, utc_offset_secs: i64) -> i64 {
    let local_secs = now_secs.saturating_add(utc_offset_secs);
    let sec_of_day = local_secs.rem_euclid(SECS_PER_DAY);
    let local_midnight = local_secs - sec_of_day;
    let target_local = if sec_of_day < PAUSE_MORNING_HOUR_SECS {
        local_midnight + PAUSE_MORNING_HOUR_SECS
    } else {
        local_midnight + SECS_PER_DAY + PAUSE_MORNING_HOUR_SECS
    };
    target_local - utc_offset_secs
}

fn is_paused(paused_until: Option<i64>, now_secs: i64) -> bool {
    paused_until.is_some_and(|until| now_secs < until)
}

fn active_paused_until(paused_until: Option<i64>, now_secs: i64) -> Option<i64> {
    paused_until.filter(|&until| is_paused(Some(until), now_secs))
}

// Returns true when a notification of `kind` must be dropped because message
// notifications are paused. Takeover ("open on another computer") is a
// connection event, not a message, so it is never suppressed by a pause.
fn should_suppress_notification(
    kind: &NotificationKind,
    paused_until: Option<i64>,
    now_secs: i64,
) -> bool {
    *kind != NotificationKind::Takeover && is_paused(paused_until, now_secs)
}

fn pause_until_for_duration(duration: &str, now_secs: i64, utc_offset_secs: i64) -> Option<i64> {
    match duration {
        "1h" => Some(pause_until_1h(now_secs)),
        "tomorrow" => Some(pause_until_tomorrow_8am(now_secs, utc_offset_secs)),
        _ => None,
    }
}

fn tm_offset_secs(local: (i32, i32, i32, i32, i32), utc: (i32, i32, i32, i32, i32)) -> i64 {
    let day_diff = if local.0 != utc.0 {
        if local.0 > utc.0 {
            1
        } else {
            -1
        }
    } else {
        local.1 - utc.1
    };
    i64::from(day_diff) * SECS_PER_DAY
        + i64::from(local.2 - utc.2) * 3_600
        + i64::from(local.3 - utc.3) * 60
        + i64::from(local.4 - utc.4)
}

// Local UTC offset (local - UTC, in seconds) at `epoch_secs`, queried via the
// platform C library so no extra date/time crate is required.
#[cfg(unix)]
fn local_utc_offset_secs(epoch_secs: i64) -> i64 {
    use std::ffi::{c_char, c_int, c_long};
    #[repr(C)]
    struct Tm {
        tm_sec: c_int,
        tm_min: c_int,
        tm_hour: c_int,
        tm_mday: c_int,
        tm_mon: c_int,
        tm_year: c_int,
        tm_wday: c_int,
        tm_yday: c_int,
        tm_isdst: c_int,
        tm_gmtoff: c_long,
        tm_zone: *const c_char,
    }
    extern "C" {
        fn localtime_r(timep: *const c_long, result: *mut Tm) -> *mut Tm;
        fn gmtime_r(timep: *const c_long, result: *mut Tm) -> *mut Tm;
    }
    let t = epoch_secs as c_long;
    let mut local = std::mem::MaybeUninit::<Tm>::zeroed();
    let mut utc = std::mem::MaybeUninit::<Tm>::zeroed();
    unsafe {
        if localtime_r(&t, local.as_mut_ptr()).is_null() || gmtime_r(&t, utc.as_mut_ptr()).is_null()
        {
            return 0;
        }
        let local = local.assume_init();
        let utc = utc.assume_init();
        tm_offset_secs(
            (
                local.tm_year,
                local.tm_yday,
                local.tm_hour,
                local.tm_min,
                local.tm_sec,
            ),
            (
                utc.tm_year,
                utc.tm_yday,
                utc.tm_hour,
                utc.tm_min,
                utc.tm_sec,
            ),
        )
    }
}

#[cfg(windows)]
fn local_utc_offset_secs(epoch_secs: i64) -> i64 {
    use std::ffi::c_int;
    #[repr(C)]
    struct Tm {
        tm_sec: c_int,
        tm_min: c_int,
        tm_hour: c_int,
        tm_mday: c_int,
        tm_mon: c_int,
        tm_year: c_int,
        tm_wday: c_int,
        tm_yday: c_int,
        tm_isdst: c_int,
    }
    extern "C" {
        fn _localtime64_s(result: *mut Tm, timep: *const i64) -> c_int;
        fn _gmtime64_s(result: *mut Tm, timep: *const i64) -> c_int;
    }
    let mut local = std::mem::MaybeUninit::<Tm>::zeroed();
    let mut utc = std::mem::MaybeUninit::<Tm>::zeroed();
    unsafe {
        if _localtime64_s(local.as_mut_ptr(), &epoch_secs) != 0
            || _gmtime64_s(utc.as_mut_ptr(), &epoch_secs) != 0
        {
            return 0;
        }
        let local = local.assume_init();
        let utc = utc.assume_init();
        tm_offset_secs(
            (
                local.tm_year,
                local.tm_yday,
                local.tm_hour,
                local.tm_min,
                local.tm_sec,
            ),
            (
                utc.tm_year,
                utc.tm_yday,
                utc.tm_hour,
                utc.tm_min,
                utc.tm_sec,
            ),
        )
    }
}

fn resolve_pause_duration_local(duration: &str, now_secs: i64) -> Option<i64> {
    let now_offset = local_utc_offset_secs(now_secs);
    let until = pause_until_for_duration(duration, now_secs, now_offset)?;
    if duration == "tomorrow" {
        let target_offset = local_utc_offset_secs(until);
        if target_offset != now_offset {
            return Some(until + now_offset - target_offset);
        }
    }
    Some(until)
}

// Unread count as shown in badges and tooltips ("1".."99", then "99+").
fn unread_label(count: u32) -> String {
    if count > 99 {
        "99+".to_string()
    } else {
        count.to_string()
    }
}

// True while the app should actively hold its connection in the background:
// the setting is on and the session has not been yielded to another computer.
fn keep_alive_active() -> bool {
    BACKGROUND_KEEP_ALIVE.load(Ordering::Relaxed) && !SESSION_YIELDED.load(Ordering::Relaxed)
}

fn reset_watchdog_counters() {
    PENDING_HEARTBEAT_PINGS.store(0, Ordering::Relaxed);
    UNHEALTHY_STREAK.store(0, Ordering::Relaxed);
}

// =============================================================================
// Settings persistence
// =============================================================================

fn settings_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("settings.json"))
}

fn load_settings(app: &tauri::AppHandle) -> Settings {
    settings_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_settings(app: &tauri::AppHandle, settings: &Settings) {
    if let Some(path) = settings_path(app) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string_pretty(settings) {
            let _ = std::fs::write(path, json);
        }
    }
}

// Parses a user-supplied start URL, accepting only http(s).
fn parse_start_url(value: &str) -> Option<tauri::Url> {
    value
        .trim()
        .parse::<tauri::Url>()
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
}

fn current_update_channel() -> UpdateChannel {
    if UPDATE_CHANNEL_PRERELEASE.load(Ordering::Relaxed) {
        UpdateChannel::Prerelease
    } else {
        UpdateChannel::Stable
    }
}

fn set_update_channel_flag(channel: UpdateChannel) {
    UPDATE_CHANNEL_PRERELEASE.store(channel == UpdateChannel::Prerelease, Ordering::Relaxed);
}

fn make_update_status(
    current_version: &str,
    status: &str,
    latest_version: Option<String>,
    release_url: Option<String>,
    is_prerelease: bool,
) -> UpdateStatus {
    UpdateStatus {
        current_version: current_version.to_string(),
        build_sha: BUILD_SHA.to_string(),
        build_date: BUILD_DATE.to_string(),
        status: status.to_string(),
        latest_version,
        release_url,
        is_prerelease,
    }
}

// Mirrors the settings that have live runtime flags into their atomics and
// re-syncs the OS keep-alive assertion.
fn apply_runtime_flags(app: &tauri::AppHandle, settings: &Settings) {
    SHOW_NOTIFICATIONS.store(settings.show_notifications, Ordering::Relaxed);
    BACKGROUND_KEEP_ALIVE.store(settings.background_keep_alive, Ordering::Relaxed);
    TRAY_POPOVER.store(settings.tray_popover, Ordering::Relaxed);
    CHECK_UPDATES.store(settings.check_updates, Ordering::Relaxed);
    set_update_channel_flag(settings.update_channel);
    set_paused_until_state(settings.paused_until);
    sync_os_keep_alive(app);
    // The quick-action emoji is part of the registered notification buttons,
    // and turning notifications on may need the permission request.
    #[cfg(target_os = "macos")]
    macos_native::sync_settings(settings);
}

// =============================================================================
// Update check (GitHub Releases API; the release page opens via the opener
// plugin, and in-place install is in the next section)
// =============================================================================

fn update_check_url_for_channel(channel: UpdateChannel) -> &'static str {
    match channel {
        UpdateChannel::Stable => LATEST_RELEASE_URL,
        UpdateChannel::Prerelease => RELEASES_LIST_URL,
    }
}

fn strip_version_prefix(version: &str) -> &str {
    let trimmed = version.trim();
    trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed)
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum PreId {
    Numeric(u64),
    AlphaNum(String),
}

impl Ord for PreId {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::AlphaNum(a), Self::AlphaNum(b)) => a.cmp(b),
            // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower
            // precedence than non-numeric identifiers.
            (Self::Numeric(_), Self::AlphaNum(_)) => std::cmp::Ordering::Less,
            (Self::AlphaNum(_), Self::Numeric(_)) => std::cmp::Ordering::Greater,
        }
    }
}

impl PartialOrd for PreId {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Debug, Eq)]
struct SemVer {
    core: Vec<u64>,
    pre: Vec<PreId>,
}

impl SemVer {
    fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }
}

impl PartialEq for SemVer {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == std::cmp::Ordering::Equal
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        let len = self.core.len().max(other.core.len());
        for i in 0..len {
            let a = self.core.get(i).copied().unwrap_or(0);
            let b = other.core.get(i).copied().unwrap_or(0);
            if a != b {
                return a.cmp(&b);
            }
        }
        // SemVer 2.0.0 §11.3–11.4: a pre-release version has lower precedence
        // than a normal version; two pre-release versions compare identifier by
        // identifier (shorter prefix has lower precedence).
        match (self.pre.is_empty(), other.pre.is_empty()) {
            (true, true) => std::cmp::Ordering::Equal,
            (true, false) => std::cmp::Ordering::Greater,
            (false, true) => std::cmp::Ordering::Less,
            (false, false) => self.pre.cmp(&other.pre),
        }
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

// Parses a SemVer string (e.g. "v2.0.0", "1.6.1", "v2.1.0-beta.2+sha.abc"),
// stripping a single leading v/V, preserving pre-release identifiers for
// precedence comparison, and ignoring build metadata ("+...").
fn parse_semver(version: &str) -> Option<SemVer> {
    let stripped = strip_version_prefix(version);
    let without_build = stripped.split('+').next().unwrap_or("");
    let (core_str, pre_str) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    if core_str.is_empty() {
        return None;
    }
    let mut core = Vec::new();
    for segment in core_str.split('.') {
        if segment.is_empty() || !segment.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        core.push(segment.parse::<u64>().ok()?);
    }
    let mut pre = Vec::new();
    if let Some(p) = pre_str {
        if p.is_empty() {
            return None;
        }
        for ident in p.split('.') {
            if ident.is_empty()
                || !ident
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return None;
            }
            if ident.bytes().all(|b| b.is_ascii_digit()) {
                pre.push(PreId::Numeric(ident.parse::<u64>().ok()?));
            } else {
                pre.push(PreId::AlphaNum(ident.to_string()));
            }
        }
    }
    Some(SemVer { core, pre })
}

// Returns true only when `candidate` is strictly newer than `current` by
// SemVer precedence (numeric components first, then pre-release identifiers).
fn is_newer_version(current: &str, candidate: &str) -> bool {
    let (Some(cur), Some(cand)) = (parse_semver(current), parse_semver(candidate)) else {
        return false;
    };
    cand > cur
}

#[derive(Deserialize)]
struct GitHubReleaseAsset {
    name: Option<String>,
}

#[derive(Deserialize)]
struct GitHubRelease {
    tag_name: Option<String>,
    html_url: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubReleaseAsset>,
}

fn has_release_assets(assets: &[GitHubReleaseAsset]) -> bool {
    assets
        .iter()
        .any(|asset| asset.name.as_deref().is_some_and(|n| !n.trim().is_empty()))
}

fn parse_github_release(raw: &GitHubRelease) -> Option<(ReleaseInfo, SemVer)> {
    if raw.draft || !has_release_assets(&raw.assets) {
        return None;
    }
    let tag_name = raw.tag_name.as_deref()?.trim().to_string();
    // Reject non-version tags (e.g. rolling "snapshots").
    let semver = parse_semver(&tag_name)?;
    let version = strip_version_prefix(&tag_name).to_string();
    let html_url = raw.html_url.as_deref()?.trim().to_string();
    let validated_url = html_url
        .parse::<tauri::Url>()
        .ok()
        .filter(|u| u.scheme() == "https" && u.host_str().is_some_and(|h| !h.is_empty()))?;
    let prerelease = raw.prerelease || semver.is_prerelease();
    Some((
        ReleaseInfo {
            tag_name,
            version,
            html_url: validated_url.to_string(),
            prerelease,
        },
        semver,
    ))
}

fn parse_latest_release_json(body: &str) -> Option<ReleaseInfo> {
    let parsed: GitHubRelease = serde_json::from_str(body).ok()?;
    let (info, _) = parse_github_release(&parsed)?;
    if info.prerelease {
        return None;
    }
    Some(info)
}

fn select_release_for_channel(
    releases: &[GitHubRelease],
    channel: UpdateChannel,
) -> Option<ReleaseInfo> {
    releases
        .iter()
        .filter_map(parse_github_release)
        .filter(|(info, _)| match channel {
            UpdateChannel::Stable => !info.prerelease,
            UpdateChannel::Prerelease => true,
        })
        .max_by(|(_, a), (_, b)| a.cmp(b))
        .map(|(info, _)| info)
}

// Parses a GitHub `/releases` JSON array and selects the highest version
// eligible for `channel`. Returns Err on malformed JSON, Ok(None) when valid
// JSON contains no eligible release for `channel`.
fn parse_releases_json(body: &str, channel: UpdateChannel) -> Result<Option<ReleaseInfo>, String> {
    let releases: Vec<GitHubRelease> =
        serde_json::from_str(body).map_err(|_| "unrecognized release response".to_string())?;
    Ok(select_release_for_channel(&releases, channel))
}

fn fetch_release_from(url: &str, channel: UpdateChannel) -> Result<Option<ReleaseInfo>, String> {
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(UPDATE_CHECK_TIMEOUT))
        .user_agent(UPDATE_CHECK_USER_AGENT)
        .build();
    let agent: ureq::Agent = config.into();
    let mut response = agent
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("http error: {e}"))?;
    let body = response
        .body_mut()
        .with_config()
        .limit(MAX_RELEASE_RESPONSE_BYTES)
        .read_to_string()
        .map_err(|e| format!("read error: {e}"))?;
    if body.trim_start().starts_with('[') {
        parse_releases_json(&body, channel)
    } else {
        parse_latest_release_json(&body)
            .map(Some)
            .ok_or_else(|| "unrecognized release response".to_string())
    }
}

// Performs an update check against `url` comparing against `current_version`
// under `channel`. Never fails the app on network or parse errors: logs a
// diagnostic line and returns None.
fn check_update_against(
    url: &str,
    current_version: &str,
    channel: UpdateChannel,
) -> Option<UpdateStatus> {
    match fetch_release_from(url, channel) {
        Ok(Some(info)) => {
            if is_newer_version(current_version, &info.version) {
                Some(make_update_status(
                    current_version,
                    "update_available",
                    Some(info.version),
                    Some(info.html_url),
                    info.prerelease,
                ))
            } else {
                Some(make_update_status(
                    current_version,
                    "up_to_date",
                    Some(info.version),
                    None,
                    info.prerelease,
                ))
            }
        }
        Ok(None) => Some(make_update_status(
            current_version,
            "up_to_date",
            None,
            None,
            false,
        )),
        Err(err) => {
            ipc_log!("update check failed: {err}");
            record_diagnostic_line(&format!("update check failed: {err}"));
            None
        }
    }
}

fn cached_update_status() -> UpdateStatus {
    if let Ok(guard) = LAST_UPDATE_CHECK.lock() {
        if let Some(status) = guard.as_ref() {
            return status.clone();
        }
    }
    make_update_status(env!("CARGO_PKG_VERSION"), "unchecked", None, None, false)
}

// Fire-and-forget startup update check, delayed a few seconds after launch.
// Throttled to at most one automatic check per app launch, and skipped when
// the user disables automatic update checks in Settings.
fn start_startup_update_check() {
    if !CHECK_UPDATES.load(Ordering::Relaxed) {
        return;
    }
    if STARTUP_UPDATE_CHECK_DONE.swap(true, Ordering::AcqRel) {
        return;
    }
    std::thread::spawn(|| {
        std::thread::sleep(UPDATE_CHECK_STARTUP_DELAY);
        if !CHECK_UPDATES.load(Ordering::Relaxed) {
            return;
        }
        let channel = current_update_channel();
        let url = update_check_url_for_channel(channel);
        if let Some(status) = check_update_against(url, env!("CARGO_PKG_VERSION"), channel) {
            if status.status == "update_available" {
                if let Some(ver) = status.latest_version.as_deref() {
                    record_diagnostic_line(&format!("update available: v{ver}"));
                }
            }
            if let Ok(mut guard) = LAST_UPDATE_CHECK.lock() {
                *guard = Some(status);
            }
        }
    });
}

// =============================================================================
// Update install (tauri-plugin-updater; started from Settings)
// =============================================================================

// In-place install is offered on Windows and macOS only. Linux is designed
// (docs/updater-linux.md) but not built: the release manifest has no Linux
// entry, and Settings keeps the release-page link there.
fn update_install_supported() -> bool {
    cfg!(any(windows, target_os = "macos"))
}

// Why install_update will not run, if it will not.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InstallBlocker {
    WrongWindow,
    Unsupported,
    Disabled,
}

impl InstallBlocker {
    fn message(self) -> &'static str {
        match self {
            Self::WrongWindow => "update installs are only available from Settings",
            Self::Unsupported => "in-place update install is not available on this platform",
            Self::Disabled => "automatic update install is turned off in Settings",
        }
    }
}

fn install_update_blocker(
    window_label: &str,
    supported: bool,
    auto_install: bool,
) -> Option<InstallBlocker> {
    if window_label != SETTINGS_WINDOW {
        Some(InstallBlocker::WrongWindow)
    } else if !supported {
        Some(InstallBlocker::Unsupported)
    } else if !auto_install {
        Some(InstallBlocker::Disabled)
    } else {
        None
    }
}

// True when `tag` is safe to splice into a release download URL: a version
// tag such as "v2.1.0-dev.3" made of ASCII letters, digits, '.' and '-'.
fn is_safe_release_tag(tag: &str) -> bool {
    !tag.is_empty()
        && tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        && parse_semver(tag).is_some()
}

// The latest.json the updater fetches for `channel`. Stable is a fixed URL;
// Prerelease is the manifest attached to `prerelease_tag` (the newest release
// the channel's list walk found), or None without a usable tag. The plugin
// still compares the manifest's version with the running one.
fn updater_endpoint_for_channel(
    channel: UpdateChannel,
    prerelease_tag: Option<&str>,
) -> Option<String> {
    match channel {
        UpdateChannel::Stable => Some(UPDATER_STABLE_ENDPOINT.to_string()),
        UpdateChannel::Prerelease => {
            let tag = prerelease_tag?.trim();
            is_safe_release_tag(tag)
                .then(|| format!("{UPDATER_RELEASE_DOWNLOAD_BASE}{tag}/{UPDATER_MANIFEST_NAME}"))
        }
    }
}

// Blocking: for Prerelease, walks the release list (same request and selection
// as check_for_updates) to learn the tag whose manifest to use.
fn resolve_updater_endpoint(channel: UpdateChannel) -> Result<String, String> {
    let tag = match channel {
        UpdateChannel::Stable => None,
        UpdateChannel::Prerelease => {
            let info = fetch_release_from(update_check_url_for_channel(channel), channel)?
                .ok_or_else(|| "no release found for the pre-release channel".to_string())?;
            Some(info.tag_name)
        }
    };
    updater_endpoint_for_channel(channel, tag.as_deref())
        .ok_or_else(|| "release tag cannot be used in a manifest URL".to_string())
}

// Payload of UPDATE_PROGRESS_EVENT. `stage` is "downloading" while bytes
// arrive and "installing" once the download is verified and handed over.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
struct UpdateProgress {
    stage: &'static str,
    received: u64,
    total: Option<u64>,
}

// Coarse progress step used to throttle events: whole percent when the size
// is known, otherwise one step per 512 KiB.
fn update_progress_step(received: u64, total: Option<u64>) -> u64 {
    match total {
        Some(total) if total > 0 => received.min(total).saturating_mul(100) / total,
        _ => received / (512 * 1024),
    }
}

// Clears UPDATE_INSTALL_RUNNING however install_update returns.
struct InstallRunningGuard;

impl Drop for InstallRunningGuard {
    fn drop(&mut self) {
        UPDATE_INSTALL_RUNNING.store(false, Ordering::Release);
    }
}

// Checks the channel's manifest, then downloads, verifies and installs the
// update, reporting progress to the Settings window. On Windows the plugin
// starts the NSIS installer (/UPDATE, /ARGS) and exits the app, so this only
// returns on macOS (and on failure).
async fn run_update_install(
    app: &tauri::AppHandle,
    channel: UpdateChannel,
    current_version: &str,
) -> Result<UpdateStatus, String> {
    use std::sync::Arc;
    use tauri::Emitter;
    use tauri_plugin_updater::UpdaterExt;

    let endpoint = tauri::async_runtime::spawn_blocking(move || resolve_updater_endpoint(channel))
        .await
        .map_err(|e| format!("manifest lookup failed: {e}"))??;
    let url: tauri::Url = endpoint
        .parse()
        .map_err(|e| format!("bad manifest URL: {e}"))?;
    let updater = app
        .updater_builder()
        .endpoints(vec![url])
        .map_err(|e| format!("updater setup failed: {e}"))?
        .build()
        .map_err(|e| format!("updater setup failed: {e}"))?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|e| format!("manifest check failed: {e}"))?
    else {
        return Ok(make_update_status(
            current_version,
            "up_to_date",
            None,
            None,
            false,
        ));
    };

    let version = update.version.clone();
    let is_prerelease = parse_semver(&version).is_some_and(|v| v.is_prerelease());
    let received = Arc::new(AtomicU64::new(0));
    let chunk_received = Arc::clone(&received);
    let chunk_app = app.clone();
    let finish_app = app.clone();
    let mut last_step: Option<u64> = None;
    update
        .download_and_install(
            move |chunk_length, total| {
                let now = chunk_received.fetch_add(chunk_length as u64, Ordering::Relaxed)
                    + chunk_length as u64;
                let step = update_progress_step(now, total);
                if last_step != Some(step) {
                    last_step = Some(step);
                    let _ = chunk_app.emit_to(
                        SETTINGS_WINDOW,
                        UPDATE_PROGRESS_EVENT,
                        UpdateProgress {
                            stage: "downloading",
                            received: now,
                            total,
                        },
                    );
                }
            },
            move || {
                let _ = finish_app.emit_to(
                    SETTINGS_WINDOW,
                    UPDATE_PROGRESS_EVENT,
                    UpdateProgress {
                        stage: "installing",
                        received: received.load(Ordering::Relaxed),
                        total: None,
                    },
                );
            },
        )
        .await
        .map_err(|e| format!("download or install failed: {e}"))?;

    record_diagnostic_line(&format!("update installed: v{version}"));
    Ok(make_update_status(
        current_version,
        "installed_restart_pending",
        Some(version),
        None,
        is_prerelease,
    ))
}

// =============================================================================
// Theme & window construction
// =============================================================================

// Maps the persisted theme string to a Tauri theme override; anything other
// than an explicit "light"/"dark" means "follow the system".
fn parse_theme(theme: Option<&str>) -> Option<tauri::Theme> {
    match theme {
        Some("light") => Some(tauri::Theme::Light),
        Some("dark") => Some(tauri::Theme::Dark),
        _ => None,
    }
}

// Native window background color matching Google Messages' light (#ffffff) and
// dark (#131314) surfaces so cold starts don't flash white in dark mode.
fn theme_bg_color(theme: tauri::Theme) -> tauri::window::Color {
    match theme {
        tauri::Theme::Dark => tauri::window::Color(19, 19, 20, 255),
        _ => tauri::window::Color(255, 255, 255, 255),
    }
}

// Selects the main window's overlay titlebar mode for the current OS.
// Linux keeps native window decorations.
const fn main_window_titlebar_mode() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(windows)]
    {
        "windows"
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        "none"
    }
}

// Builds the main webview initialization script with persisted runtime defaults
// and the top-frame overlay titlebar mode flag.
fn build_main_init_script(
    show_notifications: bool,
    background_keep_alive: bool,
    titlebar_mode: &str,
) -> String {
    let mode_json = serde_json::to_string(titlebar_mode).unwrap_or_else(|_| "\"none\"".to_string());
    let script = INIT_SCRIPT
        .replace(
            "__GM_NOTIFICATIONS_DEFAULT__",
            &show_notifications.to_string(),
        )
        .replace(
            "__GM_KEEP_ALIVE_DEFAULT__",
            &background_keep_alive.to_string(),
        );
    format!("if (window === window.top) {{ window.__GM_TITLEBAR_MODE = {mode_json}; }}\n{script}")
}

// Starts a window builder with everything the main and settings windows share:
// the theme override, a theme-matched background, and (on Windows) the
// WebView2 options. Both windows use one WebView2 userDataFolder environment,
// so `additional_browser_args` and `scroll_bar_style` must be identical.
fn themed_window_builder<'a>(
    app: &'a tauri::AppHandle,
    label: &str,
    url: WebviewUrl,
    theme: Option<tauri::Theme>,
) -> WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle> {
    let builder = WebviewWindowBuilder::new(app, label, url)
        .theme(theme)
        .background_color(theme_bg_color(theme.unwrap_or(tauri::Theme::Dark)));
    #[cfg(windows)]
    let builder = builder
        .scroll_bar_style(tauri::webview::ScrollBarStyle::FluentOverlay)
        .additional_browser_args(WINDOWS_BROWSER_ARGS);
    builder
}

// Checks whether the saved logical window position (x, y) is still visible on
// at least one connected monitor (guarding against unplugged external displays).
fn is_position_on_screen(app: &tauri::AppHandle, x: f64, y: f64, width: f64) -> bool {
    let Ok(monitors) = app.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    for m in monitors {
        let scale = m.scale_factor();
        let pos = m.position().to_logical::<f64>(scale);
        let size = m.size().to_logical::<f64>(scale);
        let mx2 = pos.x + size.width;
        let my2 = pos.y + size.height;
        // Require at least 100px of the window's top edge to lie within the monitor.
        let overlap_x = (x + width).min(mx2) - x.max(pos.x);
        let in_y = y >= pos.y - 20.0 && y + 60.0 <= my2;
        if overlap_x >= 100.0 && in_y {
            return true;
        }
    }
    false
}

// Opens the local settings window, or focuses it if already open.
// Building a new WebView2 window on Windows must happen off the main UI thread
// (otherwise `webview2_com::wait_with_pump` deadlocks inside WebView2 IPC or
// menu callbacks), hence the spawned thread.
fn show_settings_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(SETTINGS_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let theme = parse_theme(load_settings(&app).theme.as_deref());
        let built = themed_window_builder(
            &app,
            SETTINGS_WINDOW,
            WebviewUrl::App("settings.html".into()),
            theme,
        )
        .title("Settings")
        .inner_size(500.0, 580.0)
        .min_inner_size(400.0, 460.0)
        .center()
        // The Updates section offers in-place install only where the
        // updater is wired up (Windows, macOS); see update_install_supported.
        .initialization_script(format!(
            "window.__GM_SETTINGS_OS = {};",
            serde_json::to_string(std::env::consts::OS).unwrap_or_default()
        ))
        .build();
        if let Err(e) = built {
            eprintln!("[show_settings_window] failed to build settings window: {e}");
        }
    });
}

// =============================================================================
// Main window visibility & geometry
// =============================================================================

// Shows, unminimizes, and focuses the main window, restoring the Dock/taskbar icon.
fn show_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(window) = main_window(app) {
        #[cfg(not(target_os = "macos"))]
        let _ = window.set_skip_taskbar(false);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        apply_window_badge(&window, LAST_UNREAD_COUNT.load(Ordering::Relaxed));
    }
}

// Saves geometry and hides the main window to the tray, removing the Dock/taskbar icon.
fn hide_main_window(app: &tauri::AppHandle) {
    save_main_window_size(app);
    if let Some(window) = main_window(app) {
        let _ = window.hide();
        #[cfg(not(target_os = "macos"))]
        let _ = window.set_skip_taskbar(true);
    }
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

// Persists the main window's current logical size, position, and maximized
// state so it can be restored on the next launch. Called when the window hides
// to the tray and on quit.
fn save_main_window_size(app: &tauri::AppHandle) {
    let Some(window) = main_window(app) else {
        return;
    };
    // Minimized or hidden windows can report bogus positions/sizes (such as
    // (-32000, -32000) on Windows); preserve the last valid geometry instead.
    if window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true) {
        return;
    }

    let mut settings = load_settings(app);
    let maximized = window.is_maximized().unwrap_or(false);

    if maximized {
        // Keep the previous unmaximized size/position if we have one so
        // unmaximizing on a future session restores reasonable bounds.
        let mut geom = settings.main_window_size.unwrap_or(WindowSize {
            width: DEFAULT_MAIN_SIZE.0,
            height: DEFAULT_MAIN_SIZE.1,
            x: None,
            y: None,
            maximized: true,
        });
        geom.maximized = true;
        settings.main_window_size = Some(geom);
        save_settings(app, &settings);
    } else if let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) {
        let logical_size = size.to_logical::<f64>(scale);
        let (x, y) = window
            .outer_position()
            .ok()
            .map(|p| {
                let lp = p.to_logical::<f64>(scale);
                (Some(lp.x), Some(lp.y))
            })
            .unwrap_or((None, None));
        settings.main_window_size = Some(WindowSize {
            width: logical_size.width,
            height: logical_size.height,
            x,
            y,
            maximized: false,
        });
        save_settings(app, &settings);
    }
}

// Captures the final window geometry, then exits. The visible window never
// fires CloseRequested on the quit path, so it has to be saved here.
fn quit_app(app: &tauri::AppHandle) {
    save_main_window_size(app);
    // Toasts left behind could not do anything once the app is gone.
    #[cfg(windows)]
    windows_native::remove_all_notifications();
    close_clipboard();
    app.exit(0);
}

// Opens and focuses the main window and asks the user whether to move the
// active Google Messages session back to this computer.
fn open_and_prompt_takeover(app: &tauri::AppHandle) {
    show_main_window(app);
    eval_in_main(
        app,
        "window.__GM_SHOW_TAKEOVER_PROMPT && window.__GM_SHOW_TAKEOVER_PROMPT();",
    );
}

// True for the "open on another computer" notification's identifier.
fn is_takeover_notification(id: &str) -> bool {
    id.starts_with(TAKEOVER_NOTIFICATION_ID)
}

// Carries out a reply or mark-as-read chosen on a notification by handing it
// to the page script, which drives the Messages UI. The window stays where it
// is; the script shows it only if the action cannot be completed.
// "Copy code" is done here in Rust and never touches the window or the page.
fn handle_notification_action(
    app: &tauri::AppHandle,
    id: &str,
    title: &str,
    action: NotificationAction,
) {
    let (name, text) = match action {
        NotificationAction::Reply(text) => ("reply", text),
        NotificationAction::MarkRead => ("read", String::new()),
        NotificationAction::CopyCode(code) => {
            copy_to_clipboard(&code);
            return;
        }
    };
    if let (Ok(id), Ok(title), Ok(text)) = (
        serde_json::to_string(id),
        serde_json::to_string(title),
        serde_json::to_string(&text),
    ) {
        eval_in_main(
            app,
            &format!(
                "window.__gmNotificationAction && window.__gmNotificationAction({id}, {title}, \"{name}\", {text});"
            ),
        );
    }
}

// Handles a click on one of our OS notifications: the takeover notification
// opens the "move session here?" prompt; a message notification shows the
// window and hands the click to the page, which runs the web app's own click
// handler so the conversation opens.
fn handle_notification_click(app: &tauri::AppHandle, id: &str, is_takeover: bool) {
    if is_takeover {
        open_and_prompt_takeover(app);
        return;
    }
    show_main_window(app);
    if let Ok(id) = serde_json::to_string(id) {
        eval_in_main(
            app,
            &format!(
                "window.__gmNativeNotificationClicked && window.__gmNativeNotificationClicked({id});"
            ),
        );
    }
}

// The clipboard handle, opened on first use and kept for the life of the app:
// on Linux the copied text is served by the app that copied it, so it would
// vanish if the handle were dropped straight after copying.
static CLIPBOARD: Mutex<Option<arboard::Clipboard>> = Mutex::new(None);

fn copy_to_clipboard(text: &str) {
    let Ok(mut guard) = CLIPBOARD.lock() else {
        return;
    };
    if guard.is_none() {
        *guard = arboard::Clipboard::new().ok();
    }
    if let Some(clipboard) = guard.as_mut() {
        if let Err(_err) = clipboard.set_text(text) {
            ipc_log!("copy to clipboard failed: {_err}");
        }
    }
}

// Drops the clipboard handle before exit, as arboard asks (on Linux this lets
// a clipboard manager take over the last copied code).
fn close_clipboard() {
    if let Ok(mut guard) = CLIPBOARD.lock() {
        guard.take();
    }
}

// =============================================================================
// Background keep-alive & connection watchdog
// =============================================================================

// Syncs the OS-level background activity assertion (macOS App Nap prevention)
// with the current `BACKGROUND_KEEP_ALIVE` setting and `SESSION_YIELDED` state.
// When the session is yielded to another computer (or keep-alive is disabled),
// the assertion is released so the OS can sleep the app normally.
fn sync_os_keep_alive(app: &tauri::AppHandle) {
    let active = keep_alive_active();
    #[cfg(target_os = "macos")]
    macos_native::set_keep_alive(app, active);
    #[cfg(not(target_os = "macos"))]
    let _ = (app, active);
}

fn try_reload_main_window(app: &tauri::AppHandle, reason: &str) {
    let now = now_epoch_secs();
    let last = LAST_AUTO_RELOAD_SECS.load(Ordering::Relaxed);
    if now.saturating_sub(last) < AUTO_RELOAD_COOLDOWN_SECS {
        record_diagnostic_line(&format!("auto-reload skipped (cooldown): {reason}"));
        return;
    }
    LAST_AUTO_RELOAD_SECS.store(now, Ordering::Relaxed);
    #[cfg(debug_assertions)]
    eprintln!("[watchdog] reloading main window ({reason})");
    record_diagnostic_line(&format!("auto-reload: {reason}"));
    eval_in_main(
        app,
        &format!(
            "if (location.host === '{MESSAGES_HOST}' && navigator.onLine !== false) {{ location.reload(); }}"
        ),
    );
}

// Background listener thread: wakes every 30s to nudge the hidden webview,
// detect sleep/wake jumps, and verify connection health when keep-alive is
// active and the session has not been yielded to another computer.
fn start_background_listener(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut last_tick = now_epoch_secs();
        loop {
            std::thread::sleep(Duration::from_secs(30));
            let now = now_epoch_secs();
            let elapsed = now.saturating_sub(last_tick);
            last_tick = now;

            if !keep_alive_active() {
                reset_watchdog_counters();
                continue;
            }

            // If wall-clock time jumped by >= 90s for a 30s sleep, the machine
            // just woke from OS sleep — give networking 6s to settle first.
            let woke_from_sleep = elapsed >= 90;
            if woke_from_sleep {
                PENDING_HEARTBEAT_PINGS.store(0, Ordering::Relaxed);
                std::thread::sleep(Duration::from_secs(6));
            }

            let pending = PENDING_HEARTBEAT_PINGS.fetch_add(1, Ordering::Relaxed) + 1;
            if pending >= 3 {
                PENDING_HEARTBEAT_PINGS.store(0, Ordering::Relaxed);
                try_reload_main_window(&app, "unresponsive webview");
                continue;
            }

            eval_in_main(
                &app,
                &format!("window.__gmHeartbeat && window.__gmHeartbeat({woke_from_sleep});"),
            );
        }
    });
}

// =============================================================================
// OS notifications
// =============================================================================
// Each platform provides `send_os_notification`, `close_os_notification` and
// `clear_os_notifications`. macOS: `macos_native` (imported above). Linux:
// D-Bus via notify-rust. Windows: native toasts in `windows_native`.

// Single gate before dispatching to the platform notification backend: drops
// message notifications (including unread-increase fallbacks) while paused,
// while letting the takeover ("open on another computer") alert through.
fn deliver_os_notification(
    app: &tauri::AppHandle,
    id: String,
    title: String,
    body: String,
    kind: NotificationKind,
) {
    if should_suppress_notification(&kind, current_paused_until(), now_epoch_secs_i64()) {
        ipc_log!("notification suppressed while paused: id={id}");
        NOTIFICATIONS_SUPPRESSED.fetch_add(1, Ordering::Relaxed);
        record_diagnostic_line("notification suppressed (paused)");
        return;
    }
    NOTIFICATIONS_SENT.fetch_add(1, Ordering::Relaxed);
    send_os_notification(app, id, title, body, kind);
}

// Finds a verification code in a message body, for the "Copy code" button.
// The body is split into tokens: runs of letters and digits, where a single
// `-`, `_`, `.`, `,` or `/` between two of them also joins the run (so
// "555-1234", "1,234.56", "11/23/2026" and "user_4829" are single tokens). A
// token is a code if it is
//   - 4 to 8 ASCII digits ("482913"), or
//   - 1 to 3 uppercase ASCII letters, a hyphen, then 4 to 8 ASCII digits
//     ("G-123456").
// The code returned is the digits only ("G-123456" gives "123456"): that is
// what sign-in forms take. The first code in the body wins.
fn verification_code(body: &str) -> Option<String> {
    let chars: Vec<char> = body.chars().collect();
    let joins = |i: usize| {
        matches!(chars[i], '-' | '_' | '.' | ',' | '/')
            && i > 0
            && chars[i - 1].is_alphanumeric()
            && chars.get(i + 1).is_some_and(|c| c.is_alphanumeric())
    };
    let is_digits = |s: &str| (4..=8).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit());
    let mut i = 0;
    while i < chars.len() {
        if !chars[i].is_alphanumeric() {
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() && (chars[i].is_alphanumeric() || joins(i)) {
            i += 1;
        }
        let token: String = chars[start..i].iter().collect();
        if is_digits(&token) {
            return Some(token);
        }
        if let Some((prefix, digits)) = token.split_once('-') {
            if (1..=3).contains(&prefix.len())
                && prefix.bytes().all(|b| b.is_ascii_uppercase())
                && is_digits(digits)
            {
                return Some(digits.to_string());
            }
        }
    }
    None
}

// The macOS notification categories, registered with UNUserNotificationCenter
// at startup, one per set of buttons. A notification is delivered under the
// category its kind and body call for (`mac_notification_layout`); the
// buttons of each are listed by `mac_category_actions`.
#[cfg(any(target_os = "macos", test))]
const MAC_CATEGORY_CONVERSATION: &str = "gm_conversation";
#[cfg(any(target_os = "macos", test))]
const MAC_CATEGORY_CONVERSATION_CODE: &str = "gm_conversation_code";
#[cfg(any(target_os = "macos", test))]
const MAC_CATEGORY_PLAIN: &str = "gm_plain";
#[cfg(any(target_os = "macos", test))]
const MAC_CATEGORY_PLAIN_CODE: &str = "gm_plain_code";
#[cfg(any(target_os = "macos", test))]
const MAC_CATEGORY_TAKEOVER: &str = "gm_takeover";
#[cfg(any(target_os = "macos", test))]
const MAC_CATEGORIES: [&str; 5] = [
    MAC_CATEGORY_CONVERSATION,
    MAC_CATEGORY_CONVERSATION_CODE,
    MAC_CATEGORY_PLAIN,
    MAC_CATEGORY_PLAIN_CODE,
    MAC_CATEGORY_TAKEOVER,
];

// Identifiers of the buttons on a macOS notification. The quick action
// carries its emoji after the prefix, so handling a press needs no lookup of
// what was configured when the notification was sent.
#[cfg(any(target_os = "macos", test))]
const MAC_ACTION_REPLY: &str = "gm-reply";
#[cfg(any(target_os = "macos", test))]
const MAC_QUICK_ACTION_PREFIX: &str = "gm-quick:";
#[cfg(any(target_os = "macos", test))]
const MAC_ACTION_MARK_READ: &str = "gm-read";
#[cfg(any(target_os = "macos", test))]
const MAC_ACTION_COPY_CODE: &str = "gm-copycode";
#[cfg(any(target_os = "macos", test))]
const MAC_ACTION_SWITCH_HERE: &str = "gm-switch";
#[cfg(any(target_os = "macos", test))]
const MAC_ACTION_NO: &str = "gm-no";

// A button on a macOS notification, as registered in its category.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq)]
enum MacAction {
    CopyCode,
    // The inline text field (a text-input action).
    Reply,
    // Sends this emoji.
    QuickAction(String),
    MarkRead,
    SwitchHere,
    No,
}

#[cfg(any(target_os = "macos", test))]
impl MacAction {
    fn identifier(&self) -> String {
        match self {
            MacAction::CopyCode => MAC_ACTION_COPY_CODE.to_string(),
            MacAction::Reply => MAC_ACTION_REPLY.to_string(),
            MacAction::QuickAction(emoji) => format!("{MAC_QUICK_ACTION_PREFIX}{emoji}"),
            MacAction::MarkRead => MAC_ACTION_MARK_READ.to_string(),
            MacAction::SwitchHere => MAC_ACTION_SWITCH_HERE.to_string(),
            MacAction::No => MAC_ACTION_NO.to_string(),
        }
    }

    fn title(&self) -> String {
        match self {
            MacAction::CopyCode => COPY_CODE_LABEL.to_string(),
            MacAction::Reply => "Reply".to_string(),
            MacAction::QuickAction(emoji) => format!("Send {emoji}"),
            MacAction::MarkRead => "Mark as Read".to_string(),
            MacAction::SwitchHere => "Switch Here".to_string(),
            MacAction::No => "No".to_string(),
        }
    }

    // Whether pressing the button brings the app to the front. Only Switch
    // Here opens the window; the others act without it.
    fn opens_app(&self) -> bool {
        *self == MacAction::SwitchHere
    }
}

// Which category a macOS notification is delivered under, and the code its
// Copy code button copies. Both the deliver path (which puts the code in the
// notification's userInfo) and the response path (which reads it back) go
// through this, so the button and its press cannot disagree.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq)]
struct MacNotificationLayout {
    category: &'static str,
    code: Option<String>,
}

#[cfg(any(target_os = "macos", test))]
fn mac_notification_layout(kind: &NotificationKind, body: &str) -> MacNotificationLayout {
    // Any message notification whose body carries a code offers Copy code,
    // reply-able sender or not; the takeover notification never does,
    // whatever its text says.
    let (plain, with_code) = match kind {
        NotificationKind::Takeover => {
            return MacNotificationLayout {
                category: MAC_CATEGORY_TAKEOVER,
                code: None,
            }
        }
        NotificationKind::Conversation { .. } => {
            (MAC_CATEGORY_CONVERSATION, MAC_CATEGORY_CONVERSATION_CODE)
        }
        NotificationKind::Plain => (MAC_CATEGORY_PLAIN, MAC_CATEGORY_PLAIN_CODE),
    };
    let code = verification_code(body);
    MacNotificationLayout {
        category: if code.is_some() { with_code } else { plain },
        code,
    }
}

// The buttons of a category, in display order, with the configured quick
// action (if any) on the conversation categories.
#[cfg(any(target_os = "macos", test))]
fn mac_category_actions(category: &str, quick_action: Option<&str>) -> Vec<MacAction> {
    if category == MAC_CATEGORY_TAKEOVER {
        return vec![MacAction::SwitchHere, MacAction::No];
    }
    let mut actions = Vec::new();
    if category == MAC_CATEGORY_CONVERSATION_CODE || category == MAC_CATEGORY_PLAIN_CODE {
        actions.push(MacAction::CopyCode);
    }
    if category == MAC_CATEGORY_CONVERSATION || category == MAC_CATEGORY_CONVERSATION_CODE {
        actions.push(MacAction::Reply);
        if let Some(emoji) = quick_action.filter(|emoji| !emoji.is_empty()) {
            actions.push(MacAction::QuickAction(emoji.to_string()));
        }
        actions.push(MacAction::MarkRead);
    }
    actions
}

// What a response to a macOS notification means.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq)]
enum MacResponse {
    // Open the window (or, for the takeover notification, the "move session
    // here?" prompt).
    Click,
    Action(NotificationAction),
    Nothing,
}

// Routes a response by its action identifier: `None` is the body click
// (UNNotificationDefaultActionIdentifier), `user_text` is what was typed in
// the reply field, and `code` is the code the notification was delivered
// with (its layout's).
#[cfg(any(target_os = "macos", test))]
fn mac_response(action: Option<&str>, user_text: Option<&str>, code: Option<&str>) -> MacResponse {
    let Some(action) = action else {
        return MacResponse::Click;
    };
    if let Some(emoji) = action.strip_prefix(MAC_QUICK_ACTION_PREFIX) {
        return MacResponse::Action(NotificationAction::Reply(emoji.to_string()));
    }
    match action {
        MAC_ACTION_SWITCH_HERE => MacResponse::Click,
        MAC_ACTION_REPLY => match user_text {
            Some(text) => MacResponse::Action(NotificationAction::Reply(text.to_string())),
            None => MacResponse::Nothing,
        },
        MAC_ACTION_MARK_READ => MacResponse::Action(NotificationAction::MarkRead),
        MAC_ACTION_COPY_CODE => match code {
            Some(code) => MacResponse::Action(NotificationAction::CopyCode(code.to_string())),
            None => MacResponse::Nothing,
        },
        _ => MacResponse::Nothing,
    }
}

#[cfg(target_os = "linux")]
fn linux_notif_map() -> &'static std::sync::Mutex<LinuxNotifMap> {
    LINUX_NOTIFS.get_or_init(|| std::sync::Mutex::new(LinuxNotifMap::new()))
}

// Closes notifications with a real D-Bus `CloseNotification` call. Off the
// calling thread because notify-rust blocks on the D-Bus round trip.
#[cfg(target_os = "linux")]
fn close_linux_notifications(handles: Vec<notify_rust::NotificationHandle>) {
    if handles.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        for handle in handles {
            handle.close();
        }
    });
}

#[cfg(target_os = "linux")]
fn send_os_notification(
    app: &tauri::AppHandle,
    id: String,
    title: String,
    body: String,
    kind: NotificationKind,
) {
    let app = app.clone();
    std::thread::spawn(move || {
        let mut n = notify_rust::Notification::new();
        n.summary(&title).body(&body).auto_icon();
        // Re-sending an id that is still on screen replaces that notification.
        let replaced_id = linux_notif_map()
            .lock()
            .ok()
            .and_then(|guard| guard.get(&id).map(|handle| handle.id()));
        if let Some(existing_id) = replaced_id {
            n.id(existing_id);
        }
        // Buttons. (The freedesktop spec has no text field, so there is no
        // typed reply here; desktops usually show about three buttons.)
        n.action("default", "Open");
        match &kind {
            NotificationKind::Takeover => {
                n.action("use_here", "Switch Here").action("no", "No");
            }
            NotificationKind::Conversation { quick_action } => {
                if let Some(emoji) = quick_action {
                    n.action("quick", emoji);
                }
                n.action("read", "Mark as read");
            }
            NotificationKind::Plain => {}
        }
        let code = match kind {
            NotificationKind::Takeover => None,
            _ => verification_code(&body),
        };
        if code.is_some() {
            n.action("copycode", COPY_CODE_LABEL);
        }
        let Ok(handle) = n.show() else {
            return;
        };
        // The handle is kept in the map so the notification can be closed
        // later (and because it keeps the D-Bus connection that some desktops
        // need for actions alive).
        let dbus_id = handle.id();
        if let Ok(mut guard) = linux_notif_map().lock() {
            guard.insert(id.clone(), handle);
        }
        // A replaced notification keeps its D-Bus id, and the thread that
        // first showed it is still listening for that id — a second listener
        // would handle each click twice.
        if replaced_id == Some(dbus_id) {
            return;
        }

        // Blocks until the notification is clicked or closed.
        let _ = notify_rust::handle_action(dbus_id, |response: &notify_rust::ActionResponse| {
            if let notify_rust::ActionResponse::Custom(action) = response {
                let quick_action = match &kind {
                    NotificationKind::Conversation { quick_action } => quick_action.clone(),
                    _ => None,
                };
                match *action {
                    "default" | "use_here" => {
                        handle_notification_click(&app, &id, kind == NotificationKind::Takeover)
                    }
                    "quick" => {
                        if let Some(emoji) = quick_action {
                            handle_notification_action(
                                &app,
                                &id,
                                &title,
                                NotificationAction::Reply(emoji),
                            );
                        }
                    }
                    "read" => {
                        handle_notification_action(&app, &id, &title, NotificationAction::MarkRead)
                    }
                    "copycode" => {
                        if let Some(code) = code.clone() {
                            handle_notification_action(
                                &app,
                                &id,
                                &title,
                                NotificationAction::CopyCode(code),
                            );
                        }
                    }
                    _ => {}
                }
            }
        });
        if let Ok(mut guard) = linux_notif_map().lock() {
            if guard.get(&id).is_some_and(|handle| handle.id() == dbus_id) {
                guard.remove(&id);
            }
        }
    });
}

#[cfg(target_os = "linux")]
fn close_os_notification(_app: &tauri::AppHandle, id: &str) {
    let removed = linux_notif_map().lock().ok().and_then(|mut g| g.remove(id));
    close_linux_notifications(removed.into_iter().collect());
}

// Closes every message notification. The takeover notification is left in
// place: it is cleared only when the session comes back.
#[cfg(target_os = "linux")]
fn clear_os_notifications(_app: &tauri::AppHandle) {
    let handles: Vec<notify_rust::NotificationHandle> = linux_notif_map()
        .lock()
        .map(|mut guard| {
            let ids: Vec<String> = guard
                .keys()
                .filter(|id| !is_takeover_notification(id))
                .cloned()
                .collect();
            ids.iter().filter_map(|id| guard.remove(id)).collect()
        })
        .unwrap_or_default();
    close_linux_notifications(handles);
}

#[cfg(windows)]
fn send_os_notification(
    app: &tauri::AppHandle,
    id: String,
    title: String,
    body: String,
    kind: NotificationKind,
) {
    windows_native::send_notification(app, id, title, body, kind);
}

#[cfg(windows)]
fn close_os_notification(_app: &tauri::AppHandle, id: &str) {
    windows_native::close_notification(id);
}

#[cfg(windows)]
fn clear_os_notifications(_app: &tauri::AppHandle) {
    windows_native::clear_notifications();
}

// Escapes text for use inside toast XML (element text or an attribute), and
// drops control characters that XML does not allow at all.
#[cfg(any(windows, test))]
fn xml_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\t' | '\n' | '\r' => out.push(ch),
            ch if ch.is_control() => {}
            ch => out.push(ch),
        }
    }
    out
}

// Builds the XML for a Windows toast. The `arguments` of each button come
// back when it is pressed; see `windows_native::on_activated`.
#[cfg(any(windows, test))]
fn toast_xml(title: &str, body: &str, kind: &NotificationKind) -> String {
    // A toast with a reply field stays on screen until it is answered or
    // dismissed (the "reminder" scenario). Windows otherwise hides it after a
    // fixed time, even while the reply is being typed.
    let duration = match kind {
        NotificationKind::Conversation { .. } => " scenario=\"reminder\"",
        _ => "",
    };
    let mut xml = format!(
        "<toast launch=\"{TOAST_ARG_OPEN}\"{duration}><visual><binding template=\"ToastGeneric\"><text>{}</text>",
        xml_escape(title)
    );
    if !body.is_empty() {
        xml.push_str(&format!("<text>{}</text>", xml_escape(body)));
    }
    xml.push_str("</binding></visual>");
    let button = |label: &str, argument: &str| {
        format!(
            "<action content=\"{}\" arguments=\"{argument}\" activationType=\"foreground\"/>",
            xml_escape(label)
        )
    };
    match kind {
        NotificationKind::Takeover => {
            xml.push_str("<actions>");
            xml.push_str(&button("Switch Here", TOAST_ARG_SWITCH));
            xml.push_str(&button("No", TOAST_ARG_NO));
            xml.push_str("</actions>");
        }
        NotificationKind::Conversation { quick_action } => {
            // A text field with its own Send button, then the extra buttons.
            xml.push_str(&format!(
                "<actions><input id=\"{TOAST_REPLY_INPUT}\" type=\"text\" placeHolderContent=\"Reply…\"/>\
                 <action content=\"Send\" arguments=\"{TOAST_ARG_REPLY}\" activationType=\"foreground\" hint-inputId=\"{TOAST_REPLY_INPUT}\"/>"
            ));
            if let Some(emoji) = quick_action {
                xml.push_str(&button(emoji, TOAST_ARG_QUICK));
            }
            xml.push_str(&button("Mark as read", TOAST_ARG_READ));
            if verification_code(body).is_some() {
                xml.push_str(&button(COPY_CODE_LABEL, TOAST_ARG_COPY_CODE));
            }
            xml.push_str("</actions>");
        }
        NotificationKind::Plain => {
            if verification_code(body).is_some() {
                xml.push_str("<actions>");
                xml.push_str(&button(COPY_CODE_LABEL, TOAST_ARG_COPY_CODE));
                xml.push_str("</actions>");
            }
        }
    }
    xml.push_str("</toast>");
    xml
}

// Short, stable FNV-1a 64-bit hash formatted as 16 lowercase hex chars.
// Windows limits ToastNotification Tag and Group length (64 chars; 16 chars
// before Windows 10 Creators Update / build 15063) and forbids empty strings,
// while our notification ids and conversation titles can be arbitrarily long
// or contain any Unicode characters.
#[cfg(any(windows, test))]
fn toast_hash(value: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

// A short, stable tag for a toast, derived from our notification id.
#[cfg(any(windows, test))]
fn toast_tag_for(id: &str) -> String {
    toast_hash(id)
}

// Computes the Windows Action Center `Group` for a toast:
// - `Takeover`: fixed `"takeover"` group (never cleared by clear-messages).
// - `Conversation` (reply-field toasts and conversation unread-fallbacks) and
//   titled `Plain` message toasts (e.g. short codes, group chats, or fallback
//   notifications when two contacts share a name): stable hashed group derived
//   from the conversation title (`conv-<16 hex>`), so multiple messages from
//   one conversation stack under one group instead of overwriting each other.
// - `Plain` notifications without conversation context (empty title, generic
//   app-level fallback, or reply-failed notices): per-id singleton group
//   (`plain-<16 hex>`).
#[cfg(any(windows, test))]
fn toast_group_for(kind: &NotificationKind, title: &str, id: &str) -> String {
    match kind {
        NotificationKind::Takeover => TOAST_GROUP_TAKEOVER.to_string(),
        NotificationKind::Conversation { .. } => {
            let key = title.trim();
            if key.is_empty() {
                format!("plain-{}", toast_hash(id))
            } else {
                format!("conv-{}", toast_hash(key))
            }
        }
        NotificationKind::Plain => {
            let key = title.trim();
            if key.is_empty()
                || key == APP_NAME
                || id == "gm-unread-fallback"
                || id == "gm-reply-failed"
            {
                format!("plain-{}", toast_hash(id))
            } else {
                format!("conv-{}", toast_hash(key))
            }
        }
    }
}

// Removes every message group from `groups`, leaving `TOAST_GROUP_TAKEOVER`
// untouched, and returns the removed group names so Windows can remove each
// group from `ToastNotificationHistory`.
#[cfg(any(windows, test))]
fn drain_message_toast_groups(
    groups: &mut std::collections::HashMap<String, std::collections::HashSet<String>>,
) -> Vec<String> {
    let message_groups: Vec<String> = groups
        .keys()
        .filter(|group| group.as_str() != TOAST_GROUP_TAKEOVER)
        .cloned()
        .collect();
    for group in &message_groups {
        groups.remove(group);
    }
    message_groups
}

// In-memory bookkeeping of active Windows toasts so `close_notification(id)`
// knows which `(group, tag)` pair to remove via `RemoveGroupedTagWithId`, and
// `clear_notifications()` can enumerate all active message groups without
// touching the takeover group.
#[cfg(any(windows, test))]
#[derive(Default, Debug)]
struct ToastBookkeeping {
    // Our notification id -> (group, tag)
    by_id: std::collections::HashMap<String, (String, String)>,
    // Toast group -> set of active toast tags in that group
    groups: std::collections::HashMap<String, std::collections::HashSet<String>>,
}

#[cfg(any(windows, test))]
impl ToastBookkeeping {
    fn record(&mut self, id: &str, group: String, tag: String) {
        if let Some((old_group, old_tag)) = self.by_id.remove(id) {
            if let Some(tags) = self.groups.get_mut(&old_group) {
                tags.remove(&old_tag);
                if tags.is_empty() {
                    self.groups.remove(&old_group);
                }
            }
        }
        self.groups
            .entry(group.clone())
            .or_default()
            .insert(tag.clone());
        self.by_id.insert(id.to_string(), (group, tag));
    }

    fn remove_by_id(&mut self, id: &str) -> Option<(String, String)> {
        let (group, tag) = self.by_id.remove(id)?;
        if let Some(tags) = self.groups.get_mut(&group) {
            tags.remove(&tag);
            if tags.is_empty() {
                self.groups.remove(&group);
            }
        }
        Some((group, tag))
    }

    fn clear_message_groups(&mut self) -> Vec<String> {
        let removed = drain_message_toast_groups(&mut self.groups);
        self.by_id
            .retain(|_, (group, _)| group == TOAST_GROUP_TAKEOVER);
        removed
    }

    fn contains_id(&self, id: &str) -> bool {
        self.by_id.contains_key(id)
    }

    fn clear_all(&mut self) {
        self.by_id.clear();
        self.groups.clear();
    }
}

// =============================================================================
// Zoom
// =============================================================================

// Adjusts the main webview's native zoom factor ("in", "out", or "reset").
fn apply_zoom_action(app: &tauri::AppHandle, action: &str) {
    let cur = ZOOM_PERCENT.load(Ordering::Relaxed);
    let next = match action {
        "in" => (cur + 10).min(250),
        "out" => cur.saturating_sub(10).max(50),
        "reset" => 100,
        _ => cur,
    };
    ZOOM_PERCENT.store(next, Ordering::Relaxed);
    let factor = next as f64 / 100.0;
    if let Some(window) = main_window(app) {
        let _ = window.set_zoom(factor);
        let _ = window.eval(format!(
            "window.__gmSyncWindowChrome && window.__gmSyncWindowChrome({{ zoom: {factor} }});"
        ));
    }
}

// =============================================================================
// Tray icon & unread badges
// =============================================================================

fn icon_from_data(data: &IconData) -> tauri::image::Image<'static> {
    tauri::image::Image::new_owned(data.0.clone(), data.1, data.2)
}

// Returns the base (no-unread) tray icon for the current platform:
//   - macOS: a monochrome (black-on-transparent) template; the OS recolors
//     it for light/dark menu bars. The full app icon would render as a solid
//     square here, since template mode only uses the alpha channel.
//   - Windows/Linux: a colored bubble. Those platforms don't support
//     template images, so a black icon would be invisible on a dark taskbar.
fn load_base_tray_icon() -> tauri::Result<tauri::image::Image<'static>> {
    if let Some(data) = BASE_TRAY_ICON.get() {
        return Ok(icon_from_data(data));
    }
    #[cfg(target_os = "macos")]
    let img = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-icon.png"))?;
    #[cfg(not(target_os = "macos"))]
    let img = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-icon-color.png"))?;
    let _ = BASE_TRAY_ICON.set((img.rgba().to_vec(), img.width(), img.height()));
    Ok(img)
}

// Composites an unread notification dot onto the top-right corner of the tray
// icon, surrounded by a transparent cutout ring so it separates cleanly from
// the chat bubble glyph.
//  - On Windows/Linux, the dot is Google Red (#EA4335).
//  - On macOS, the dot is opaque black so `icon_as_template(true)` tints it to
//    match the menu bar alongside the bubble silhouette.
fn load_badged_tray_icon() -> tauri::Result<tauri::image::Image<'static>> {
    if let Some(data) = BADGED_TRAY_ICON.get() {
        return Ok(icon_from_data(data));
    }
    let base = load_base_tray_icon()?;
    let width = base.width();
    let height = base.height();
    let mut rgba = base.rgba().to_vec();

    let cx = 102.0_f32;
    let cy = 26.0_f32;
    let r_inner = 20.0_f32;
    let r_outer = 26.0_f32;

    #[cfg(target_os = "macos")]
    let (dot_r, dot_g, dot_b): (u8, u8, u8) = (0, 0, 0);
    #[cfg(not(target_os = "macos"))]
    let (dot_r, dot_g, dot_b): (u8, u8, u8) = (234, 67, 53);

    for y in 0..height {
        for x in 0..width {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist >= r_outer + 1.0 {
                continue;
            }
            let idx = ((y * width + x) * 4) as usize;
            // Clear existing glyph pixels inside the outer cutout halo
            if dist <= r_outer {
                rgba[idx + 3] = 0;
            } else {
                let keep = (dist - r_outer).clamp(0.0, 1.0);
                rgba[idx + 3] = (rgba[idx + 3] as f32 * keep).round() as u8;
            }
            // Draw the solid unread dot inside r_inner
            if dist < r_inner + 1.0 {
                let alpha = (r_inner + 0.5 - dist).clamp(0.0, 1.0);
                let a = (alpha * 255.0).round() as u8;
                if a > 0 {
                    rgba[idx] = dot_r;
                    rgba[idx + 1] = dot_g;
                    rgba[idx + 2] = dot_b;
                    rgba[idx + 3] = a;
                }
            }
        }
    }

    let data = BADGED_TRAY_ICON.get_or_init(|| (rgba, width, height));
    Ok(icon_from_data(data))
}

// Renders a 32x32 red badge overlay with white bitmap digits ("1".."99", "99+")
// for the Windows taskbar button (`set_overlay_icon`).
#[cfg(windows)]
fn render_windows_overlay_badge(count: u32) -> tauri::image::Image<'static> {
    const SIZE: u32 = 32;
    let mut rgba = vec![0u8; (SIZE * SIZE * 4) as usize];
    let cx = 15.5_f32;
    let cy = 15.5_f32;
    let radius = 14.5_f32;

    for y in 0..SIZE {
        for x in 0..SIZE {
            let dx = x as f32 - cx;
            let dy = y as f32 - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist < radius + 0.5 {
                let alpha = (radius + 0.5 - dist).clamp(0.0, 1.0);
                let idx = ((y * SIZE + x) * 4) as usize;
                rgba[idx] = 217; // #D93025
                rgba[idx + 1] = 48;
                rgba[idx + 2] = 37;
                rgba[idx + 3] = (alpha * 255.0).round() as u8;
            }
        }
    }

    // 3x5 pixel font for digits '0'..'9' and '+' (each row is 3 bits, MSB left)
    fn glyph(ch: char) -> [u8; 5] {
        match ch {
            '0' => [0b111, 0b101, 0b101, 0b101, 0b111],
            '1' => [0b010, 0b110, 0b010, 0b010, 0b111],
            '2' => [0b111, 0b001, 0b111, 0b100, 0b111],
            '3' => [0b111, 0b001, 0b111, 0b001, 0b111],
            '4' => [0b101, 0b101, 0b111, 0b001, 0b001],
            '5' => [0b111, 0b100, 0b111, 0b001, 0b111],
            '6' => [0b111, 0b100, 0b111, 0b101, 0b111],
            '7' => [0b111, 0b001, 0b001, 0b010, 0b010],
            '8' => [0b111, 0b101, 0b111, 0b101, 0b111],
            '9' => [0b111, 0b101, 0b111, 0b001, 0b111],
            '+' => [0b000, 0b010, 0b111, 0b010, 0b000],
            _ => [0; 5],
        }
    }

    let chars: Vec<char> = unread_label(count).chars().collect();
    let scale: u32 = 2;
    let char_w = 3 * scale;
    let char_h = 5 * scale;
    let gap = if chars.len() >= 3 { 1 } else { 2 };
    let total_w = chars.len() as u32 * char_w + (chars.len().saturating_sub(1) as u32) * gap;
    let start_x = (SIZE.saturating_sub(total_w)) / 2;
    let start_y = (SIZE.saturating_sub(char_h)) / 2;

    for (i, ch) in chars.into_iter().enumerate() {
        let rows = glyph(ch);
        let ox = start_x + i as u32 * (char_w + gap);
        for (ry, bits) in rows.iter().enumerate() {
            for rx in 0..3u32 {
                if (bits >> (2 - rx)) & 1 == 1 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            let px = ox + rx * scale + sx;
                            let py = start_y + ry as u32 * scale + sy;
                            if px < SIZE && py < SIZE {
                                let idx = ((py * SIZE + px) * 4) as usize;
                                rgba[idx] = 255;
                                rgba[idx + 1] = 255;
                                rgba[idx + 2] = 255;
                                rgba[idx + 3] = 255;
                            }
                        }
                    }
                }
            }
        }
    }

    tauri::image::Image::new_owned(rgba, SIZE, SIZE)
}

// Updates the native taskbar / Dock / launcher unread indicator on the main window.
fn apply_window_badge(window: &tauri::WebviewWindow, count: u32) {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let badge = if count > 0 { Some(count as i64) } else { None };
        let _ = window.set_badge_count(badge);
    }
    #[cfg(windows)]
    {
        let badge = (count > 0).then(|| render_windows_overlay_badge(count));
        let _ = window.set_overlay_icon(badge);
    }
}

// Updates the tray icon, tooltip and (macOS) menu-bar title for an unread count.
fn apply_tray_badge(app: &tauri::AppHandle, count: u32) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let (tooltip, title, icon) = if count > 0 {
        let label = unread_label(count);
        // Badge tooltip so the count is visible on hover
        (
            format!("{APP_NAME} ({label} unread)"),
            label,
            load_badged_tray_icon(),
        )
    } else {
        (APP_NAME.to_string(), String::new(), load_base_tray_icon())
    };
    let _ = tray.set_tooltip(Some(&tooltip));
    if let Ok(icon) = icon {
        let _ = tray.set_icon(Some(icon));
        #[cfg(target_os = "macos")]
        let _ = tray.set_icon_as_template(true);
    }
    #[cfg(target_os = "macos")]
    let _ = tray.set_title(Some(&title));
    #[cfg(not(target_os = "macos"))]
    let _ = title;
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    // The individual toggles (Launch at Login, Start in Tray) live in the
    // settings window now — keeping duplicates here as check items would let
    // their check state drift from settings.json.
    let show = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
    let settings_item = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show,
            &settings_item,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;

    let tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(load_base_tray_icon()?)
        .tooltip(APP_NAME)
        .show_menu_on_left_click(false);

    // Template rendering is a macOS-only concept (light/dark menu-bar tinting).
    #[cfg(target_os = "macos")]
    let tray = tray.icon_as_template(true);
    // The menu is kept aside and shown on right-click (see TRAY_MENU).
    #[cfg(not(target_os = "linux"))]
    let _ = TRAY_MENU.set(menu);
    #[cfg(target_os = "linux")]
    let tray = tray.menu(&menu);

    tray.on_menu_event(|app, event| match event.id().as_ref() {
        "show" => show_main_window(app),
        "settings" => show_settings_window(app),
        "quit" => quit_app(app),
        _ => {}
    })
    .on_tray_icon_event(|tray, event| {
        // Right-click opens the popover too, so it is the one tray menu; the
        // old menu is only for when the popover is turned off.
        #[cfg(not(target_os = "linux"))]
        if let TrayIconEvent::Click {
            button: MouseButton::Right,
            button_state,
            rect,
            position,
            ..
        } = event
        {
            if button_state == TRAY_MENU_BUTTON_STATE {
                if TRAY_POPOVER.load(Ordering::Relaxed) {
                    toggle_popover(tray.app_handle(), rect, position);
                } else {
                    show_tray_menu(tray);
                }
            }
            return;
        }
        // Left-click shows the recent-messages popover, or toggles the main
        // window when the popover is turned off. (Linux trays don't report
        // clicks, only the menu.)
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            rect,
            position,
            ..
        } = event
        {
            let app = tray.app_handle();
            if TRAY_POPOVER.load(Ordering::Relaxed) {
                toggle_popover(app, rect, position);
                return;
            }
            if let Some(window) = main_window(app) {
                if window.is_visible().unwrap_or(false) {
                    hide_main_window(app);
                } else {
                    show_main_window(app);
                }
            }
        }
    })
    .build(app)?;

    Ok(())
}

// Opens the tray menu at the icon (see TRAY_MENU). The menu is attached only
// while it is open: showing it blocks until it closes.
#[cfg(not(target_os = "linux"))]
fn show_tray_menu(tray: &tauri::tray::TrayIcon) {
    let Some(menu) = TRAY_MENU.get().cloned() else {
        return;
    };
    let tray = tray.clone();
    // Off the event handler, which runs on the main thread these calls hop to.
    std::thread::spawn(move || {
        if tray.set_menu(Some(menu)).is_ok() {
            let _ = tray.with_inner_tray_icon(|inner| inner.show_menu());
        }
        let _ = tray.set_menu(None::<Menu<tauri::Wry>>);
    });
}

// =============================================================================
// Tray popover (recent messages with quick reply)
// =============================================================================

// Where to put a `w`×`h` popover for a tray icon at `icon`, inside the
// monitor's work area `work` (all physical pixels): centred on the icon and
// below it when the icon is at the top of the screen (macOS menu bar), above
// it when at the bottom, beside it when the taskbar is on the left or right.
fn popover_position(icon: PxRect, work: PxRect, w: f64, h: f64, gap: f64) -> (f64, f64) {
    fn clamp(value: f64, low: f64, high: f64) -> f64 {
        if high < low {
            low
        } else {
            value.clamp(low, high)
        }
    }
    let (min_x, max_x) = (work.x + gap, work.x + work.w - w - gap);
    let (min_y, max_y) = (work.y + gap, work.y + work.h - h - gap);
    let icon_center_x = icon.x + icon.w / 2.0;
    let icon_center_y = icon.y + icon.h / 2.0;
    if icon.x + icon.w <= work.x {
        return (min_x, clamp(icon_center_y - h / 2.0, min_y, max_y));
    }
    if icon.x >= work.x + work.w {
        return (max_x, clamp(icon_center_y - h / 2.0, min_y, max_y));
    }
    let x = clamp(icon_center_x - w / 2.0, min_x, max_x);
    let y = if icon_center_y < work.y + work.h / 2.0 {
        icon.y + icon.h + gap
    } else {
        icon.y - h - gap
    };
    (x, clamp(y, min_y, max_y))
}

// The popover's size and position for its tray icon, `height` logical pixels
// tall.
fn popover_frame(anchor: PopoverAnchor, height: f64) -> (PhysicalSize<u32>, PhysicalPosition<i32>) {
    let scale = anchor.scale;
    let (w, h) = (POPOVER_SIZE.0 * scale, height * scale);
    let (x, y) = popover_position(anchor.icon, anchor.work, w, h, POPOVER_GAP * scale);
    (
        PhysicalSize::new(w.round() as u32, h.round() as u32),
        PhysicalPosition::new(x.round() as i32, y.round() as i32),
    )
}

// The popover height to use (logical pixels): the last one its page asked
// for, or the maximum until it has.
fn popover_height() -> f64 {
    POPOVER_HEIGHT.lock().map(|h| *h).unwrap_or(POPOVER_SIZE.1)
}

// A popover height the page asked for, kept between the minimum and the
// maximum; None if it isn't a number.
fn clamp_popover_height(height: f64) -> Option<f64> {
    height
        .is_finite()
        .then(|| height.clamp(POPOVER_MIN_HEIGHT, POPOVER_SIZE.1))
}

// Hides the popover and remembers when, for POPOVER_REOPEN_GUARD.
fn hide_popover_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(POPOVER_WINDOW) {
        let _ = window.hide();
    }
    if let Ok(mut hidden_at) = POPOVER_HIDDEN_AT.lock() {
        *hidden_at = Some(Instant::now());
    }
}

// Runs a script in the popover page, if the popover exists.
fn eval_in_popover(app: &tauri::AppHandle, script: &str) {
    if let Some(window) = app.get_webview_window(POPOVER_WINDOW) {
        let _ = window.eval(script);
    }
}

// Opens the popover next to the tray icon, or closes it if it is open.
fn toggle_popover(app: &tauri::AppHandle, rect: tauri::Rect, click: PhysicalPosition<f64>) {
    if let Some(window) = app.get_webview_window(POPOVER_WINDOW) {
        if window.is_visible().unwrap_or(false) {
            hide_popover_window(app);
            return;
        }
    }
    let just_hidden = POPOVER_HIDDEN_AT
        .lock()
        .ok()
        .and_then(|hidden_at| *hidden_at)
        .is_some_and(|at| at.elapsed() < POPOVER_REOPEN_GUARD);
    if just_hidden {
        return;
    }

    let monitor = app
        .monitor_from_point(click.x, click.y)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let work = PxRect {
        x: area.position.x as f64,
        y: area.position.y as f64,
        w: area.size.width as f64,
        h: area.size.height as f64,
    };
    let icon_pos = rect.position.to_physical::<f64>(scale);
    let icon_size = rect.size.to_physical::<f64>(scale);
    let icon = if icon_size.width > 0.0 {
        PxRect {
            x: icon_pos.x,
            y: icon_pos.y,
            w: icon_size.width,
            h: icon_size.height,
        }
    } else {
        PxRect {
            x: click.x,
            y: click.y,
            w: 0.0,
            h: 0.0,
        }
    };
    let anchor = PopoverAnchor { icon, work, scale };
    if let Ok(mut current) = POPOVER_ANCHOR.lock() {
        *current = Some(anchor);
    }
    let (size, position) = popover_frame(anchor, popover_height());

    let place_and_show = move |window: &tauri::WebviewWindow| {
        let _ = window.set_size(size);
        let _ = window.set_position(position);
        let _ = window.show();
        let _ = window.set_focus();
    };
    if let Some(window) = app.get_webview_window(POPOVER_WINDOW) {
        place_and_show(&window);
        let _ = window.eval("window.__gmPopoverShown && window.__gmPopoverShown();");
        return;
    }
    // Built off the main thread, as for the settings window (WebView2).
    let app = app.clone();
    std::thread::spawn(move || {
        let theme = parse_theme(load_settings(&app).theme.as_deref());
        let builder = themed_window_builder(
            &app,
            POPOVER_WINDOW,
            WebviewUrl::App("popover.html".into()),
            theme,
        )
        .title("Recent messages")
        .inner_size(POPOVER_SIZE.0, popover_height())
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        // The page picks its macOS or Windows look from this.
        .initialization_script(format!(
            "window.__GM_POPOVER_OS = {};",
            serde_json::to_string(std::env::consts::OS).unwrap_or_default()
        ));
        // On macOS the window is see-through with the system popover material
        // behind the page, like a menu bar extra, rounded to match its CSS.
        #[cfg(target_os = "macos")]
        let builder = builder
            .transparent(true)
            .background_color(tauri::window::Color(0, 0, 0, 0))
            .effects(
                tauri::window::EffectsBuilder::new()
                    .effect(tauri::window::Effect::Popover)
                    .state(tauri::window::EffectState::Active)
                    .radius(POPOVER_CORNER_RADIUS)
                    .build(),
            );
        let built = builder.build();
        match built {
            Ok(window) => place_and_show(&window),
            Err(e) => eprintln!("[toggle_popover] failed to build popover window: {e}"),
        }
    });
}

// Keeps at most `max` characters of `text`.
fn truncate_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

// =============================================================================
// macOS application menu
// =============================================================================

// Builds the native macOS application menu bar (Google Messages / Edit / View /
// Window) so standard shortcuts like Cmd+, (Settings), Cmd+R (Reload), and
// Cmd+=/Cmd+-/Cmd+0 (Zoom) work natively. Windows and Linux omit a top-of-window
// menu bar strip so the window stays modern and frameless, handling those
// shortcuts directly via keydown listeners.
#[cfg(target_os = "macos")]
fn build_macos_app_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::Submenu;

    let app_settings =
        MenuItem::with_id(app, "app_settings", "Settings…", true, Some("CmdOrCtrl+,"))?;
    let app_quit = MenuItem::with_id(
        app,
        "app_quit",
        format!("Quit {APP_NAME}"),
        true,
        Some("CmdOrCtrl+Q"),
    )?;
    let app_submenu = Submenu::with_items(
        app,
        APP_NAME,
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &app_settings,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &app_quit,
        ],
    )?;

    let edit_submenu = Submenu::with_items(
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

    let view_reload = MenuItem::with_id(app, "view_reload", "Reload", true, Some("CmdOrCtrl+R"))?;
    let view_zoom_reset = MenuItem::with_id(
        app,
        "view_zoom_reset",
        "Actual Size",
        true,
        Some("CmdOrCtrl+0"),
    )?;
    let view_zoom_in =
        MenuItem::with_id(app, "view_zoom_in", "Zoom In", true, Some("CmdOrCtrl+="))?;
    let view_zoom_out =
        MenuItem::with_id(app, "view_zoom_out", "Zoom Out", true, Some("CmdOrCtrl+-"))?;
    let view_submenu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &view_reload,
            &PredefinedMenuItem::separator(app)?,
            &view_zoom_reset,
            &view_zoom_in,
            &view_zoom_out,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;

    let window_submenu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    let menu = Menu::with_items(
        app,
        &[&app_submenu, &edit_submenu, &view_submenu, &window_submenu],
    )?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| match event.id().as_ref() {
        "app_settings" => show_settings_window(app),
        "app_quit" => quit_app(app),
        "view_reload" if is_main_focused(app) => {
            eval_in_main(app, "window.location.reload();");
        }
        "view_zoom_reset" if is_main_focused(app) => apply_zoom_action(app, "reset"),
        "view_zoom_in" if is_main_focused(app) => apply_zoom_action(app, "in"),
        "view_zoom_out" if is_main_focused(app) => apply_zoom_action(app, "out"),
        _ => {}
    });

    Ok(())
}

// =============================================================================
// Media permissions (Windows / Linux)
// =============================================================================

// Auto-allow microphone and camera permission requests in the WebView2 webview
// so calls work without prompting the user every session. (Notifications are
// native toasts sent from Rust, so the page needs no notification permission.) Mirrors the pattern wry uses internally for clipboard.
#[cfg(windows)]
fn grant_media_permissions(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_CAMERA,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::PermissionRequestedEventHandler;

    let _ = window.with_webview(|webview| unsafe {
        let controller = webview.controller();
        if let Ok(core) = controller.CoreWebView2() {
            let mut token = 0i64;
            let _ = core.add_PermissionRequested(
                &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args {
                        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                        args.PermissionKind(&mut kind)?;
                        if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                            || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA
                        {
                            args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                        }
                    }
                    Ok(())
                })),
                &mut token,
            );
        }
    });
}

// Enable WebKitGTK media-stream/WebRTC support (off by default) and auto-allow
// user-media permission requests so voice/video calls work on Linux.
#[cfg(target_os = "linux")]
fn grant_media_permissions(window: &tauri::WebviewWindow) {
    use webkit2gtk::glib::ObjectExt;
    use webkit2gtk::{PermissionRequestExt, SettingsExt, UserMediaPermissionRequest, WebViewExt};

    let _ = window.with_webview(|webview| {
        let wv = webview.inner();
        if let Some(settings) = WebViewExt::settings(&wv) {
            settings.set_enable_media_stream(true);
            settings.set_enable_webrtc(true);
        }
        wv.connect_permission_request(|_, request| {
            if request.is::<UserMediaPermissionRequest>() {
                request.allow();
                return true;
            }
            false
        });
    });
}

// =============================================================================
// Tauri commands (invoked from the injected page script and the settings page)
// =============================================================================
// Adding a command means registering it in three places: `generate_handler!`
// in `run` below, the command list in build.rs, and capabilities/default.json.

// Called by the page whenever its list of recent incoming conversations
// changes; the popover is updated if it exists.
// Keeps a conversation photo only if it is an image data URL or an https URL
// of a sensible size; a cut-off one would be useless.
fn checked_photo(photo: String) -> String {
    let allowed = photo.starts_with("data:image/") || photo.starts_with("https://");
    if allowed && photo.len() <= MAX_PHOTO_CHARS {
        photo
    } else {
        String::new()
    }
}

// Longest Messages conversation link path kept on a RecentConversation or
// forwarded through popover_action / popover_action_done.
const MAX_CONVERSATION_HREF_CHARS: usize = 200;

fn checked_conversation_href(href: String) -> String {
    let trimmed = href.trim();
    if trimmed.starts_with("/web/conversations/")
        && trimmed.len() <= MAX_CONVERSATION_HREF_CHARS
        && !trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        trimmed.to_string()
    } else {
        String::new()
    }
}

#[tauri::command]
fn set_recent_conversations(app: tauri::AppHandle, conversations: Vec<RecentConversation>) {
    let conversations: Vec<RecentConversation> = conversations
        .into_iter()
        .take(MAX_RECENT_CONVERSATIONS)
        .map(|c| RecentConversation {
            title: truncate_chars(&c.title, 200),
            snippet: truncate_chars(&c.snippet, 500),
            time: truncate_chars(&c.time, 40),
            photo: checked_photo(c.photo),
            href: checked_conversation_href(c.href),
            ..c
        })
        .collect();
    ipc_log!("set_recent_conversations: {}", conversations.len());
    if let Ok(json) = serde_json::to_string(&conversations) {
        eval_in_popover(
            &app,
            &format!("window.__gmPopoverUpdate && window.__gmPopoverUpdate({json});"),
        );
    }
    if let Ok(mut recent) = RECENT_CONVERSATIONS.lock() {
        *recent = conversations;
    }
}

// Called by the page when its connection state changes (one of
// CONNECTION_STATES, or empty on other pages); the popover is updated if it
// exists.
#[tauri::command]
fn set_connection_state(app: tauri::AppHandle, state: String) {
    let state = if CONNECTION_STATES.contains(&state.as_str()) {
        state
    } else {
        String::new()
    };
    ipc_log!("set_connection_state: {state}");
    if let Ok(mut current) = CONNECTION_STATE.lock() {
        *current = state;
    }
    push_connection_state(&app);
}

// The connection state the popover shows: the page's last report, except
// that while the session is yielded to another computer (SESSION_YIELDED,
// set by the same page check) it is "elsewhere", so the popover never says
// Connected on a report that predates the takeover banner or outlives it.
// The order matches readConnectionState in init_script.js: the takeover
// beats "connected", "loading", "offline" and "phone", while "signed-out"
// and "" (not a Messages page) pass through, since there is no session on
// the page for "Use here" to move.
fn resolve_connection_state(yielded: bool, page_state: &str) -> String {
    if yielded && !matches!(page_state, "signed-out" | "") {
        "elsewhere".to_string()
    } else {
        page_state.to_string()
    }
}

fn current_connection_state() -> String {
    let page_state = CONNECTION_STATE
        .lock()
        .map(|state| state.clone())
        .unwrap_or_default();
    resolve_connection_state(SESSION_YIELDED.load(Ordering::Relaxed), &page_state)
}

// Tells the popover, if it exists, the resolved connection state, and records
// any state transition in the bounded diagnostics ring.
fn push_connection_state(app: &tauri::AppHandle) {
    let state = current_connection_state();
    record_connection_transition(&state);
    if let Ok(json) = serde_json::to_string(&state) {
        eval_in_popover(
            app,
            &format!("window.__gmPopoverConnection && window.__gmPopoverConnection({json});"),
        );
    }
}

// Tells the popover, if it exists, the current notifications pause deadline.
fn push_paused_until(app: &tauri::AppHandle, until: Option<i64>) {
    if let Ok(json) = serde_json::to_string(&until) {
        eval_in_popover(
            app,
            &format!("window.__gmPopoverPausedUntil && window.__gmPopoverPausedUntil({json});"),
        );
    }
}

#[tauri::command]
fn get_popover_state(app: tauri::AppHandle) -> PopoverState {
    let settings = load_settings(&app);
    let paused_until = active_paused_until(settings.paused_until, now_epoch_secs_i64());
    PopoverState {
        conversations: RECENT_CONVERSATIONS
            .lock()
            .map(|recent| recent.clone())
            .unwrap_or_default(),
        connection: current_connection_state(),
        quick_action: settings.quick_action,
        theme: settings.theme,
        notifications_paused_until: paused_until,
    }
}

// The popover actions the page carries out (see handlePopoverAction in
// init_script.js), as opposed to the ones Rust handles itself.
const POPOVER_PAGE_ACTIONS: [&str; 6] = [
    "reply",
    "read",
    "open",
    "mark_read",
    "mark_all_read",
    "use_here",
];

// Longest detail of an action's outcome passed on to the popover.
const MAX_ACTION_DETAIL_CHARS: usize = 200;

// The script that hands a popover action to the page, or None for an action
// the page does not handle. "open" and "mark_read" act on the row identified
// by href (when present) or title; "mark_all_read" and "use_here" have no
// conversation, so their title is empty.
fn popover_page_action_script(
    title: &str,
    action: &str,
    text: &str,
    href: Option<&str>,
) -> Option<String> {
    if !POPOVER_PAGE_ACTIONS.contains(&action) {
        return None;
    }
    let (Ok(title), Ok(action), Ok(text)) = (
        serde_json::to_string(title),
        serde_json::to_string(action),
        serde_json::to_string(text),
    ) else {
        return None;
    };
    let clean_href = href
        .map(|h| checked_conversation_href(h.to_string()))
        .filter(|h| !h.is_empty());
    match clean_href {
        Some(h) => {
            let Ok(href_json) = serde_json::to_string(&h) else {
                return None;
            };
            Some(format!(
                "window.__gmPopoverAction && window.__gmPopoverAction({title}, {action}, {text}, {href_json});"
            ))
        }
        None => Some(format!(
            "window.__gmPopoverAction && window.__gmPopoverAction({title}, {action}, {text});"
        )),
    }
}

// The script that tells the popover how an action went; the detail (what the
// page did, e.g. "Marked 7 read") is null when the page gave none. When a
// valid conversation href was carried, it is echoed as the 5th argument so
// pending-action matching works even if the title drifted or was empty.
fn popover_action_done_script(
    title: &str,
    action: &str,
    ok: bool,
    detail: Option<&str>,
    href: Option<&str>,
) -> String {
    let detail = detail.map(|detail| truncate_chars(detail, MAX_ACTION_DETAIL_CHARS));
    let title = serde_json::to_string(title).unwrap_or_else(|_| "\"\"".to_string());
    let action = serde_json::to_string(action).unwrap_or_else(|_| "\"\"".to_string());
    let detail = serde_json::to_string(&detail).unwrap_or_else(|_| "null".to_string());
    let clean_href = href
        .map(|h| checked_conversation_href(h.to_string()))
        .filter(|h| !h.is_empty());
    match clean_href.and_then(|h| serde_json::to_string(&h).ok()) {
        Some(href_json) => format!(
            "window.__gmPopoverActionDone && window.__gmPopoverActionDone({title}, {action}, {ok}, {detail}, {href_json});"
        ),
        None => format!(
            "window.__gmPopoverActionDone && window.__gmPopoverActionDone({title}, {action}, {ok}, {detail});"
        ),
    }
}

// Strips any conversation title from a mark_read outcome detail before writing
// it to the public diagnostics ring.
fn sanitize_mark_read_detail(detail: Option<&str>) -> String {
    let raw = detail.unwrap_or("").trim();
    if raw.starts_with("More than one conversation is named ") {
        "More than one conversation with the same name".to_string()
    } else {
        truncate_chars(raw, MAX_ACTION_DETAIL_CHARS)
    }
}

fn format_mark_read_diagnostic(ok: bool, resolved: Option<&str>, detail: Option<&str>) -> String {
    let resolved = match resolved {
        Some("href") => "href",
        Some("title") => "title",
        Some("refused") => "refused",
        _ => "unknown",
    };
    let detail = sanitize_mark_read_detail(detail);
    if detail.is_empty() {
        format!("mark_read: ok={ok} resolved={resolved}")
    } else {
        format!("mark_read: ok={ok} resolved={resolved} {detail}")
    }
}

fn popover_action_done_diagnostic_line(
    action: &str,
    ok: bool,
    resolved: Option<&str>,
    detail: Option<&str>,
) -> Option<String> {
    match action {
        "mark_all_read" => Some(format!("mark_all_read: ok={ok} {}", detail.unwrap_or(""))),
        "mark_read" => Some(format_mark_read_diagnostic(ok, resolved, detail)),
        _ => None,
    }
}

// Something chosen in the popover: "reply" (with text), "read" or "open" a
// conversation, "mark_read" a conversation without leaving the open one
// (carrying an optional conversation href path), or "mark_all_read" every
// unread conversation; or "use_here" to move the session from another
// computer to this app. The page carries those out and reports on them
// through popover_action_done. "pause_notifications" (duration in text: "1h"
// or "tomorrow") or "unpause"; or "show" the main window, open "settings", or
// "quit" are done here. Returns false for an unknown action.
#[tauri::command]
fn popover_action(
    app: tauri::AppHandle,
    title: String,
    action: String,
    text: String,
    href: Option<String>,
) -> bool {
    ipc_log!("popover_action: {action}");
    match action.as_str() {
        "reply" | "read" | "mark_read" | "mark_all_read" | "use_here" => {}
        "open" | "show" => {
            hide_popover_window(&app);
            show_main_window(&app);
            if action == "show" {
                return true;
            }
        }
        "settings" => {
            hide_popover_window(&app);
            show_settings_window(&app);
            return true;
        }
        "quit" => {
            quit_app(&app);
            return true;
        }
        "pause_notifications" => {
            let Some(until) = resolve_pause_duration_local(&text, now_epoch_secs_i64()) else {
                return false;
            };
            let mut settings = load_settings(&app);
            settings.paused_until = Some(until);
            save_settings(&app, &settings);
            set_paused_until_state(Some(until));
            // Clear currently showing message notifications; leaves the
            // takeover notification untouched.
            clear_os_notifications(&app);
            push_paused_until(&app, Some(until));
            return true;
        }
        "unpause" => {
            let mut settings = load_settings(&app);
            settings.paused_until = None;
            save_settings(&app, &settings);
            set_paused_until_state(None);
            push_paused_until(&app, None);
            return true;
        }
        _ => return false,
    }
    if let Some(script) = popover_page_action_script(&title, &action, &text, href.as_deref()) {
        eval_in_main(&app, &script);
    }
    true
}

// Called by the page when a popover action finishes; passes the outcome on,
// with the page's detail of what it did when there is one (the popover may
// have been closed meanwhile, so mark_read and mark_all_read outcomes are
// written to the diagnostics ring too).
#[tauri::command]
fn popover_action_done(
    app: tauri::AppHandle,
    title: String,
    action: String,
    ok: bool,
    detail: Option<String>,
    href: Option<String>,
    resolved: Option<String>,
) {
    ipc_log!(
        "popover_action_done: {action} ok={ok} resolved={} {}",
        resolved.as_deref().unwrap_or("-"),
        detail.as_deref().unwrap_or("")
    );
    // Mark-read and mark-all-read outcomes (never a conversation title or
    // href) go in the diagnostics ring so failures can be checked later.
    if let Some(line) =
        popover_action_done_diagnostic_line(&action, ok, resolved.as_deref(), detail.as_deref())
    {
        record_diagnostic_line(&line);
    }
    eval_in_popover(
        &app,
        &popover_action_done_script(&title, &action, ok, detail.as_deref(), href.as_deref()),
    );
}

// Called by the popover page with the height of its content (logical
// pixels); the window is resized to fit, keeping it anchored to the tray icon
// (on Windows, above the taskbar, its top edge moves).
#[tauri::command]
fn set_popover_height(app: tauri::AppHandle, height: f64) {
    let Some(height) = clamp_popover_height(height) else {
        return;
    };
    if let Ok(mut current) = POPOVER_HEIGHT.lock() {
        if (*current - height).abs() < 0.5 {
            return;
        }
        *current = height;
    }
    let anchor = POPOVER_ANCHOR.lock().ok().and_then(|anchor| *anchor);
    if let (Some(window), Some(anchor)) = (app.get_webview_window(POPOVER_WINDOW), anchor) {
        let (size, position) = popover_frame(anchor, height);
        let _ = window.set_size(size);
        let _ = window.set_position(position);
    }
}

#[tauri::command]
fn hide_popover(app: tauri::AppHandle) {
    hide_popover_window(&app);
}

#[tauri::command]
fn get_settings(app: tauri::AppHandle) -> Settings {
    load_settings(&app)
}

#[tauri::command]
fn set_settings(app: tauri::AppHandle, mut settings: Settings) {
    // The settings page doesn't manage window geometry or notification pause,
    // so its payload carries their defaults — keep the stored values instead
    // of wiping them.
    let stored = load_settings(&app);
    settings.main_window_size = stored.main_window_size;
    settings.paused_until = stored.paused_until;
    // Never persist a start URL the main window could not load.
    settings.start_url = settings
        .start_url
        .filter(|url| parse_start_url(url).is_some());

    settings.quick_action = settings.quick_action.trim().to_string();
    if settings.quick_action.len() > MAX_QUICK_ACTION_BYTES {
        settings.quick_action = DEFAULT_QUICK_ACTION.to_string();
    }

    // Keep the OS autostart entry in sync with the persisted launch-at-login flag.
    let mgr = app.autolaunch();
    let enabled = mgr.is_enabled().unwrap_or(false);
    if settings.launch_at_login && !enabled {
        let _ = mgr.enable();
    } else if !settings.launch_at_login && enabled {
        let _ = mgr.disable();
    }
    save_settings(&app, &settings);
    if settings.update_channel != stored.update_channel {
        if let Ok(mut guard) = LAST_UPDATE_CHECK.lock() {
            *guard = None;
        }
    }

    // Apply what can take effect immediately. (start_url and start_in_tray
    // naturally apply on next launch.)
    apply_runtime_flags(&app, &settings);

    let theme = parse_theme(settings.theme.as_deref());
    for window in app.webview_windows().values() {
        let _ = window.set_theme(theme);
        let effective = theme
            .or_else(|| window.theme().ok())
            .unwrap_or(tauri::Theme::Light);
        let _ = window.set_background_color(Some(theme_bg_color(effective)));
    }
    eval_in_main(
        &app,
        &format!(
            "window.__GM_SHOW_NOTIFICATIONS = {}; window.__GM_BACKGROUND_KEEP_ALIVE = {}; window.__gmSyncTitlebarTheme && window.__gmSyncTitlebarTheme();",
            settings.show_notifications, settings.background_keep_alive
        ),
    );
}

// Opens the settings window; invoked by the gear button injected into the
// Messages web UI (the tray menu calls show_settings_window directly).
#[tauri::command]
async fn open_settings(app: tauri::AppHandle) {
    ipc_log!("open_settings invoked");
    show_settings_window(&app);
}

// Invoked from JS when a desktop notification is clicked so the main window is
// unminimized, unhidden from the tray, and brought to the foreground.
#[tauri::command]
fn focus_main_window(app: tauri::AppHandle) {
    ipc_log!("focus_main_window invoked");
    show_main_window(&app);
}

// Presses the Return key in the main window's page as a real key press, so
// the page sends the message a notification reply has typed into its message
// box. The page ignores key presses and clicks simulated from script. Returns
// false where this is not implemented, and the page falls back to simulating.
#[tauri::command]
fn press_enter_key(app: tauri::AppHandle) -> bool {
    ipc_log!("press_enter_key invoked");
    #[cfg(target_os = "macos")]
    {
        main_window(&app).is_some_and(|window| macos_native::press_return(&window))
    }
    #[cfg(windows)]
    {
        main_window(&app).is_some_and(|window| windows_native::press_return(&window))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = app;
        false
    }
}

// Lets the page script write a line to the debug log and the bounded
// diagnostics ring.
#[tauri::command]
fn log_page_diagnostic(message: String) {
    ipc_log!("page: {message}");
    record_diagnostic_line(&format!("page: {message}"));
}

// Writes a sanitized, issue-safe diagnostics JSON file to the app data
// directory (next to takeover-dump.json) and reveals it in the OS file
// manager. Returns the saved file path for display in the Settings window
// (never included inside the JSON itself).
#[tauri::command]
fn export_diagnostics(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<String, String> {
    if window.label() != SETTINGS_WINDOW {
        return Err("diagnostics export is only available from Settings".to_string());
    }
    ipc_log!("export_diagnostics invoked");
    let settings = load_settings(&app);
    let connection_state = current_connection_state();
    let connection_history: Vec<ConnectionTransition> = CONNECTION_HISTORY
        .lock()
        .map(|ring| ring.iter().cloned().collect())
        .unwrap_or_default();
    let diagnostic_log: Vec<DiagnosticEntry> = DIAGNOSTIC_LOG
        .lock()
        .map(|ring| ring.iter().cloned().collect())
        .unwrap_or_default();
    let conversations_reported = RECENT_CONVERSATIONS
        .lock()
        .map(|recent| recent.len())
        .unwrap_or(0);
    let snapshot = DiagnosticsSnapshot {
        exported_at: now_epoch_secs(),
        os_version: os_version_string(),
        settings: &settings,
        connection_state: &connection_state,
        connection_history: &connection_history,
        diagnostic_log: &diagnostic_log,
        conversations_reported,
        unread_total: LAST_UNREAD_COUNT.load(Ordering::Relaxed),
        notifications_sent: NOTIFICATIONS_SENT.load(Ordering::Relaxed),
        notifications_suppressed: NOTIFICATIONS_SUPPRESSED.load(Ordering::Relaxed),
    };
    let json = build_diagnostics_json(&snapshot)
        .map_err(|e| format!("failed to serialize diagnostics: {e}"))?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app data directory: {e}"))?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("failed to create app data directory: {e}"))?;
    let path = dir.join(DIAGNOSTICS_FILENAME);
    std::fs::write(&path, json).map_err(|e| format!("failed to write diagnostics file: {e}"))?;
    use tauri_plugin_opener::OpenerExt;
    let _ = app.opener().reveal_item_in_dir(&path);
    Ok(path.display().to_string())
}

// Returns the cached in-memory update check status without making a network
// request (restricted to the Settings window).
#[tauri::command]
fn get_update_status(window: tauri::WebviewWindow) -> Result<UpdateStatus, String> {
    if window.label() != SETTINGS_WINDOW {
        return Err("update status is only available from Settings".to_string());
    }
    ipc_log!("get_update_status invoked");
    Ok(cached_update_status())
}

// Performs an on-demand update check from Settings against GitHub Releases,
// updating the in-memory cache on success. Never fails the app on network
// errors; returns status "error" quietly instead.
#[tauri::command]
async fn check_for_updates(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<UpdateStatus, String> {
    if window.label() != SETTINGS_WINDOW {
        return Err("update checks are only available from Settings".to_string());
    }
    ipc_log!("check_for_updates invoked");
    let channel = load_settings(&app).update_channel;
    set_update_channel_flag(channel);
    let url = update_check_url_for_channel(channel);
    let result = tauri::async_runtime::spawn_blocking(move || {
        check_update_against(url, env!("CARGO_PKG_VERSION"), channel)
    })
    .await
    .ok()
    .flatten();
    if let Some(status) = result {
        if let Ok(mut guard) = LAST_UPDATE_CHECK.lock() {
            *guard = Some(status.clone());
        }
        return Ok(status);
    }
    Ok(make_update_status(
        env!("CARGO_PKG_VERSION"),
        "error",
        None,
        None,
        false,
    ))
}

// Downloads and installs the update for the selected channel (restricted to
// the Settings window, Windows/macOS, and the "Automatically install updates"
// setting). Progress arrives as UPDATE_PROGRESS_EVENT. Failures are recorded
// in the diagnostics log and returned as status "error", never as a hard
// error, so Settings can keep offering the release page.
#[tauri::command]
async fn install_update(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<UpdateStatus, String> {
    let current = env!("CARGO_PKG_VERSION");
    let settings = load_settings(&app);
    match install_update_blocker(
        window.label(),
        update_install_supported(),
        settings.auto_install_updates,
    ) {
        Some(InstallBlocker::WrongWindow) => {
            return Err(InstallBlocker::WrongWindow.message().to_string());
        }
        Some(blocker) => {
            record_diagnostic_line(&format!("update install skipped: {}", blocker.message()));
            return Ok(make_update_status(current, "error", None, None, false));
        }
        None => {}
    }
    ipc_log!("install_update invoked");
    if UPDATE_INSTALL_RUNNING.swap(true, Ordering::AcqRel) {
        record_diagnostic_line("update install skipped: an install is already running");
        return Ok(make_update_status(current, "error", None, None, false));
    }
    let _running = InstallRunningGuard;
    let channel = settings.update_channel;
    set_update_channel_flag(channel);
    match run_update_install(&app, channel, current).await {
        Ok(status) => {
            if status.status == "installed_restart_pending" {
                if let Ok(mut guard) = LAST_UPDATE_CHECK.lock() {
                    *guard = Some(status.clone());
                }
            }
            Ok(status)
        }
        Err(err) => {
            ipc_log!("update install failed: {err}");
            record_diagnostic_line(&format!("update install failed: {err}"));
            Ok(make_update_status(current, "error", None, None, false))
        }
    }
}

#[tauri::command]
fn prompt_takeover_session(app: tauri::AppHandle) {
    ipc_log!("prompt_takeover_session invoked");
    open_and_prompt_takeover(&app);
}

// Writes the page's takeover diagnostic to takeover-dump.json in the app data
// directory (on macOS: ~/Library/Application Support/<bundle identifier>/).
// The page sends it when its "Use here" scan finds an element, and only when
// that set changes. Release builds have no debug log, so this file is the
// evidence for a detector miss.
#[tauri::command]
fn write_takeover_dump(app: tauri::AppHandle, json: String) {
    const MAX_DUMP_BYTES: usize = 64 * 1024;
    if json.len() > MAX_DUMP_BYTES {
        return;
    }
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    if std::fs::create_dir_all(&dir).is_ok() {
        let _ = std::fs::write(dir.join("takeover-dump.json"), json);
    }
}

// Called from JS when "Google Messages is open on another computer" appears or
// clears. When `yielded` becomes true, we pause background keep-alive/reloads
// (allowing OS sleep) and pop a single notification offering to switch back.
#[tauri::command]
fn set_session_yielded(app: tauri::AppHandle, yielded: bool) {
    ipc_log!("set_session_yielded({yielded})");

    let was_yielded = SESSION_YIELDED.swap(yielded, Ordering::Relaxed);
    sync_os_keep_alive(&app);
    // The flag changes what the popover shows (see resolve_connection_state).
    if was_yielded != yielded {
        push_connection_state(&app);
    }

    if yielded {
        reset_watchdog_counters();
        // Only on the transition into the yielded state, so it pops once.
        if !was_yielded {
            let main_focused = main_window(&app).is_some_and(|w| {
                w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false)
            });
            if !main_focused {
                if SHOW_NOTIFICATIONS.load(Ordering::Relaxed) {
                    deliver_os_notification(
                        &app,
                        TAKEOVER_NOTIFICATION_ID.to_string(),
                        format!("{APP_NAME} is open on another computer"),
                        "Click to open and move the session here, or ignore to let the app sleep."
                            .to_string(),
                        NotificationKind::Takeover,
                    );
                } else {
                    NOTIFICATIONS_SUPPRESSED.fetch_add(1, Ordering::Relaxed);
                    record_diagnostic_line("notification suppressed (disabled)");
                }
            }
        }
    } else {
        close_os_notification(&app, TAKEOVER_NOTIFICATION_ID);
    }
}

#[tauri::command]
fn send_native_notification(
    app: tauri::AppHandle,
    id: String,
    title: String,
    body: String,
    kind: String,
    can_reply: Option<bool>,
) {
    ipc_log!(
        "send_native_notification(id={id}, kind={kind}, can_reply={can_reply:?}, title={title})"
    );
    if !SHOW_NOTIFICATIONS.load(Ordering::Relaxed) {
        NOTIFICATIONS_SUPPRESSED.fetch_add(1, Ordering::Relaxed);
        record_diagnostic_line("notification suppressed (disabled)");
        return;
    }
    let kind = if kind == "takeover" {
        NotificationKind::Takeover
    } else if can_reply == Some(true) {
        let quick_action = Some(load_settings(&app).quick_action).filter(|emoji| !emoji.is_empty());
        NotificationKind::Conversation { quick_action }
    } else {
        NotificationKind::Plain
    };
    deliver_os_notification(&app, id, title, body, kind);
}

#[tauri::command]
fn close_native_notification(app: tauri::AppHandle, id: String) {
    ipc_log!("close_native_notification({id})");
    close_os_notification(&app, &id);
}

#[tauri::command]
fn clear_native_notifications(app: tauri::AppHandle) {
    ipc_log!("clear_native_notifications");
    clear_os_notifications(&app);
}

#[tauri::command]
fn report_heartbeat(app: tauri::AppHandle, healthy: bool, reason: Option<String>) {
    ipc_log!("report_heartbeat(healthy={healthy}, reason={reason:?})");

    PENDING_HEARTBEAT_PINGS.store(0, Ordering::Relaxed);
    if healthy || reason.as_deref() == Some("offline") || !keep_alive_active() {
        UNHEALTHY_STREAK.store(0, Ordering::Relaxed);
        return;
    }

    let streak = UNHEALTHY_STREAK.fetch_add(1, Ordering::Relaxed) + 1;
    if streak >= 2 {
        UNHEALTHY_STREAK.store(0, Ordering::Relaxed);
        try_reload_main_window(&app, "stalled connection");
    }
}

#[tauri::command]
fn adjust_zoom(app: tauri::AppHandle, action: String) {
    ipc_log!("adjust_zoom({action})");
    apply_zoom_action(&app, &action);
}

// Opens an external (non-Messages) URL in the OS default browser. Used for links
// like the Google Fi account page that point outside messages.google.com — those
// open with target="_blank" and would otherwise be dropped by the webview.
#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) {
    use tauri_plugin_opener::OpenerExt;
    if url.starts_with("https://") || url.starts_with("http://") {
        if let Err(e) = app.opener().open_url(&url, None::<&str>) {
            eprintln!("[open_external] failed to open {url}: {e}");
        }
    }
}

// Called from JS when the unread count changes
#[tauri::command]
fn set_tray_badge(app: tauri::AppHandle, count: u32) {
    // Fires on page load via the injected title observer, so its presence in
    // dev stderr doubles as proof that IPC from the remote origin works.
    ipc_log!("set_tray_badge({count})");

    LAST_UNREAD_COUNT.store(count, Ordering::Relaxed);
    if LAST_TRAY_COUNT.swap(count, Ordering::Relaxed) == count {
        return;
    }

    if let Some(window) = main_window(&app) {
        apply_window_badge(&window, count);
    }
    apply_tray_badge(&app, count);
}

// =============================================================================
// App entry point
// =============================================================================

// Builds the main window pointing at Google Messages (hidden if the user chose
// "Start in Tray"), restoring the remembered geometry.
fn build_main_window(
    app: &tauri::AppHandle,
    settings: &Settings,
) -> Result<tauri::WebviewWindow, Box<dyn std::error::Error>> {
    // A missing or unusable start URL (e.g. a hand-edited settings.json) falls
    // back to the default instead of failing startup.
    let start_url = match settings.start_url.as_deref().and_then(parse_start_url) {
        Some(url) => url,
        None => DEFAULT_START_URL.parse()?,
    };
    // Restore the remembered window size, clamped to the window minimum in
    // case the persisted file was edited or corrupted.
    let saved_geom = settings.main_window_size.as_ref();
    let (width, height) = saved_geom
        .map(|s| (s.width.max(MIN_MAIN_SIZE.0), s.height.max(MIN_MAIN_SIZE.1)))
        .unwrap_or(DEFAULT_MAIN_SIZE);
    let init_script = build_main_init_script(
        settings.show_notifications,
        settings.background_keep_alive,
        main_window_titlebar_mode(),
    );
    let explicit_theme = parse_theme(settings.theme.as_deref());

    let mut builder = themed_window_builder(
        app,
        MAIN_WINDOW,
        WebviewUrl::External(start_url),
        explicit_theme,
    )
    .title(APP_NAME)
    .inner_size(width, height)
    .min_inner_size(MIN_MAIN_SIZE.0, MIN_MAIN_SIZE.1)
    .visible(!settings.start_in_tray)
    .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
    // Files dropped on the window go to the page, which attaches them to the
    // open chat. Tauri's own drag-drop handler would take the drop and the
    // page would only ever see the drag, never the files.
    .disable_drag_drop_handler()
    .initialization_script_for_all_frames(&init_script);
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }
    #[cfg(windows)]
    {
        builder = builder.decorations(false).shadow(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.skip_taskbar(settings.start_in_tray);
    }

    builder = builder.on_page_load(|window, payload| {
        if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
            let zoom = ZOOM_PERCENT.load(Ordering::Relaxed) as f64 / 100.0;
            let maximized = window.is_maximized().unwrap_or(false);
            #[cfg(windows)]
            LAST_MAIN_MAXIMIZED.store(maximized, Ordering::Relaxed);
            let _ = window.eval(format!(
                "window.__gmSyncWindowChrome && window.__gmSyncWindowChrome({{ zoom: {zoom}, maximized: {maximized} }});"
            ));
        }
    });

    // Native new-window requests (all frames): Messages links navigate the
    // main window, other http(s) links open in the OS default browser.
    let new_win_app = app.clone();
    builder = builder.on_new_window(move |url, _features| {
        let scheme = url.scheme();
        if scheme == "https" || scheme == "http" {
            if url.host_str() == Some(MESSAGES_HOST) {
                if let Some(main) = main_window(&new_win_app) {
                    let _ = main.navigate(url);
                }
            } else {
                open_external(new_win_app.clone(), url.to_string());
            }
        }
        tauri::webview::NewWindowResponse::Deny
    });

    // Restore the saved position only if it is still on a connected monitor.
    let saved_position = saved_geom
        .and_then(|g| g.x.zip(g.y))
        .filter(|&(x, y)| is_position_on_screen(app, x, y, width));
    builder = match saved_position {
        Some((x, y)) => builder.position(x, y),
        None => builder.center(),
    };
    if saved_geom.is_some_and(|g| g.maximized) {
        builder = builder.maximized(true);
    }
    if let Some(ua) = USER_AGENT {
        builder = builder.user_agent(ua);
    }

    let window = builder.build()?;
    #[cfg(windows)]
    LAST_MAIN_MAXIMIZED.store(window.is_maximized().unwrap_or(false), Ordering::Relaxed);
    if explicit_theme.is_none() {
        if let Ok(os_theme) = window.theme() {
            let _ = window.set_background_color(Some(theme_bg_color(os_theme)));
        }
    }
    Ok(window)
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // If a second instance is launched, focus the existing window
            show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        // Endpoints are set per channel in install_update; the pubkey comes
        // from plugins.updater in tauri.conf.json.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(|app| {
            let handle = app.handle().clone();
            let mut settings = load_settings(&handle);
            // Keep the persisted launch-at-login flag in sync with the OS/plugin.
            settings.launch_at_login = app.autolaunch().is_enabled().unwrap_or(false);
            save_settings(&handle, &settings);

            SHOW_NOTIFICATIONS.store(settings.show_notifications, Ordering::Relaxed);
            BACKGROUND_KEEP_ALIVE.store(settings.background_keep_alive, Ordering::Relaxed);
            TRAY_POPOVER.store(settings.tray_popover, Ordering::Relaxed);
            CHECK_UPDATES.store(settings.check_updates, Ordering::Relaxed);
            set_update_channel_flag(settings.update_channel);
            set_paused_until_state(settings.paused_until);
            #[cfg(target_os = "macos")]
            macos_native::init_notifications(&handle, &settings);
            #[cfg(windows)]
            windows_native::init_notifications(&handle);
            sync_os_keep_alive(&handle);

            #[allow(unused_variables)]
            let window = build_main_window(&handle, &settings)?;

            // On Windows & Linux, auto-grant mic/camera so calls don't prompt
            // every session (or fail outright on Linux where media-stream is
            // disabled by default). macOS is handled by wry (auto-grant) +
            // Info.plist.
            #[cfg(any(windows, target_os = "linux"))]
            grant_media_permissions(&window);

            build_tray(app)?;
            #[cfg(target_os = "macos")]
            build_macos_app_menu(app)?;
            #[cfg(target_os = "macos")]
            if settings.start_in_tray {
                let _ = handle.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            start_background_listener(handle);
            start_startup_update_check();
            Ok(())
        })
        // Close the main window to tray instead of quitting; other windows
        // (Settings, Calls, Voicemail) close normally.
        .on_window_event(|window, event| {
            // The popover closes when it loses focus, like a menu.
            if window.label() == POPOVER_WINDOW {
                if let tauri::WindowEvent::Focused(false) = event {
                    hide_popover_window(window.app_handle());
                }
                return;
            }
            if window.label() == MAIN_WINDOW {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        hide_main_window(window.app_handle());
                        api.prevent_close();
                    }
                    tauri::WindowEvent::ThemeChanged(theme) => {
                        if let Some(main) = main_window(window.app_handle()) {
                            let _ = main.set_background_color(Some(theme_bg_color(*theme)));
                        }
                        eval_in_main(
                            window.app_handle(),
                            "window.__gmSyncTitlebarTheme && window.__gmSyncTitlebarTheme();",
                        );
                    }
                    #[cfg(windows)]
                    tauri::WindowEvent::Resized(_) => {
                        let maximized = window.is_maximized().unwrap_or(false);
                        if LAST_MAIN_MAXIMIZED.swap(maximized, Ordering::Relaxed) != maximized {
                            eval_in_main(
                                window.app_handle(),
                                &format!(
                                    "window.__gmSyncWindowChrome && window.__gmSyncWindowChrome({{ maximized: {maximized} }});"
                                ),
                            );
                        }
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            set_tray_badge,
            open_external,
            get_settings,
            set_settings,
            open_settings,
            focus_main_window,
            adjust_zoom,
            send_native_notification,
            close_native_notification,
            clear_native_notifications,
            report_heartbeat,
            set_session_yielded,
            write_takeover_dump,
            prompt_takeover_session,
            press_enter_key,
            log_page_diagnostic,
            export_diagnostics,
            get_update_status,
            check_for_updates,
            install_update,
            set_recent_conversations,
            set_connection_state,
            get_popover_state,
            popover_action,
            popover_action_done,
            hide_popover,
            set_popover_height
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

// =============================================================================
// macOS-native notifications & App Nap control
// =============================================================================

#[cfg(target_os = "macos")]
mod macos_native {
    use std::cell::RefCell;
    use std::collections::BTreeSet;
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
    use std::sync::{Mutex, OnceLock};

    use block2::{DynBlock, RcBlock};
    use objc2::{
        class, define_class, msg_send,
        rc::Retained,
        runtime::{AnyObject, Bool, ProtocolObject},
        AnyThread, DefinedClass,
    };
    use objc2_foundation::{
        ns_string, NSActivityOptions, NSArray, NSBundle, NSDictionary, NSError, NSObject,
        NSObjectProtocol, NSPoint, NSProcessInfo, NSSet, NSString,
    };
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationAction,
        UNNotificationActionOptions, UNNotificationCategory, UNNotificationCategoryOptions,
        UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions,
        UNNotificationRequest, UNNotificationResponse, UNNotificationSound,
        UNTextInputNotificationAction, UNTextInputNotificationResponse, UNUserNotificationCenter,
        UNUserNotificationCenterDelegate,
    };

    use crate::{MacAction, MacResponse, NotificationKind, Settings};

    // Whether the user has allowed notifications, as the framework last
    // reported. Asked once per run; the first time macOS shows its prompt.
    const AUTH_NOT_ASKED: u8 = 0;
    const AUTH_PENDING: u8 = 1;
    const AUTH_GRANTED: u8 = 2;
    const AUTH_DENIED: u8 = 3;
    static AUTHORIZATION: AtomicU8 = AtomicU8::new(AUTH_NOT_ASKED);
    // False when the process is not running from an app bundle (`cargo run`,
    // `npm run dev`): UNUserNotificationCenter aborts the process there, so
    // the whole path is skipped and nothing is shown.
    static BUNDLED: AtomicBool = AtomicBool::new(false);
    // The delegate, kept alive here because the center only holds it weakly.
    static NOTIF_DELEGATE: OnceLock<Retained<GmNotificationDelegate>> = OnceLock::new();
    // Identifiers of the notifications we have delivered and not yet closed,
    // the bookkeeping for close and clear. The framework itself replaces a
    // delivered notification when another is added with the same identifier.
    static DELIVERED_NOTIFS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

    // userInfo key under which a code-bearing notification carries the code
    // its Copy code button copies (see `mac_notification_layout`).
    fn code_key() -> &'static NSString {
        ns_string!("gm-code")
    }

    struct GmNotificationDelegateIvars {
        app: tauri::AppHandle,
    }

    define_class!(
        // Not main-thread-only: the framework calls the delegate on its own
        // queue, and anything touching windows is sent to the main thread.
        #[unsafe(super(NSObject))]
        #[ivars = GmNotificationDelegateIvars]
        struct GmNotificationDelegate;

        unsafe impl NSObjectProtocol for GmNotificationDelegate {}

        unsafe impl UNUserNotificationCenterDelegate for GmNotificationDelegate {
            // Called when a notification arrives while the app is in the
            // foreground: show it anyway, as the page's own notifications
            // always did.
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                completion_handler: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                completion_handler.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound,));
            }

            // The user clicked the notification, pressed one of its buttons,
            // or sent a reply from it. Everything needed is read from the
            // response here (on the framework's thread); the handling runs on
            // the main thread.
            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion_handler: &DynBlock<dyn Fn()>,
            ) {
                let request = response.notification().request();
                let id = request.identifier().to_string();
                let content = request.content();
                let title = content.title().to_string();
                let code = content
                    .userInfo()
                    .objectForKey(code_key())
                    .and_then(|value| value.downcast::<NSString>().ok())
                    .map(|code| code.to_string());
                let action_id = response.actionIdentifier();
                // SAFETY: reading a framework constant.
                let is_click = unsafe { &*action_id == UNNotificationDefaultActionIdentifier };
                let action = (!is_click).then(|| action_id.to_string());
                let user_text = response
                    .downcast_ref::<UNTextInputNotificationResponse>()
                    .map(|reply| reply.userText().to_string());
                ipc_log!("notification response: id={id} action={action:?}");
                if let Ok(mut delivered) = DELIVERED_NOTIFS.lock() {
                    delivered.remove(&id);
                }

                let outcome =
                    crate::mac_response(action.as_deref(), user_text.as_deref(), code.as_deref());
                let app = self.ivars().app.clone();
                let _ = self.ivars().app.run_on_main_thread(move || match outcome {
                    MacResponse::Click => {
                        let is_takeover = crate::is_takeover_notification(&id);
                        crate::handle_notification_click(&app, &id, is_takeover);
                    }
                    MacResponse::Action(action) => {
                        crate::handle_notification_action(&app, &id, &title, action);
                    }
                    MacResponse::Nothing => {}
                });
                completion_handler.call(());
            }
        }
    );

    impl GmNotificationDelegate {
        fn new(app: tauri::AppHandle) -> Retained<Self> {
            let this = Self::alloc().set_ivars(GmNotificationDelegateIvars { app });
            unsafe { msg_send![super(this), init] }
        }
    }

    thread_local! {
        static ACTIVITY_TOKEN: RefCell<Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>> =
            const { RefCell::new(None) };
    }

    // Sets up the notification center: the delegate, the categories, and
    // (when notifications are on) the permission request. Must run before
    // any notification is sent.
    pub fn init_notifications(app: &tauri::AppHandle, settings: &Settings) {
        let bundled = NSBundle::mainBundle().bundleIdentifier().is_some();
        BUNDLED.store(bundled, Ordering::Relaxed);
        if !bundled {
            eprintln!(
                "[notifications] not running from an app bundle; macOS notifications are off \
                 (UNUserNotificationCenter needs the bundled app)"
            );
            return;
        }
        let delegate = NOTIF_DELEGATE.get_or_init(|| GmNotificationDelegate::new(app.clone()));
        UNUserNotificationCenter::currentNotificationCenter()
            .setDelegate(Some(ProtocolObject::from_ref(&**delegate)));
        sync_settings(settings);
    }

    // Applies the settings that concern the notification center: the
    // categories are registered again so the quick-action button shows the
    // configured emoji, and permission is asked for once notifications are
    // on (a no-op after the first time).
    pub fn sync_settings(settings: &Settings) {
        if !BUNDLED.load(Ordering::Relaxed) {
            return;
        }
        register_categories(Some(settings.quick_action.as_str()));
        if settings.show_notifications {
            request_authorization();
        }
    }

    // Registers one category per button layout (see `MAC_CATEGORIES`); a
    // notification names the one it wants in its content.
    fn register_categories(quick_action: Option<&str>) {
        let no_intents = NSArray::<NSString>::new();
        let categories: Vec<Retained<UNNotificationCategory>> = crate::MAC_CATEGORIES
            .iter()
            .map(|category| {
                let actions: Vec<Retained<UNNotificationAction>> =
                    crate::mac_category_actions(category, quick_action)
                        .iter()
                        .map(notification_action)
                        .collect();
                UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
                    &NSString::from_str(category),
                    &NSArray::from_retained_slice(&actions),
                    &no_intents,
                    UNNotificationCategoryOptions::empty(),
                )
            })
            .collect();
        UNUserNotificationCenter::currentNotificationCenter()
            .setNotificationCategories(&NSSet::from_retained_slice(&categories));
    }

    // A button of a category. Reply is the inline text field; Switch Here is
    // the only button that brings the app forward.
    fn notification_action(action: &MacAction) -> Retained<UNNotificationAction> {
        let identifier = NSString::from_str(&action.identifier());
        let title = NSString::from_str(&action.title());
        let options = if action.opens_app() {
            UNNotificationActionOptions::Foreground
        } else {
            UNNotificationActionOptions::empty()
        };
        if *action == MacAction::Reply {
            return UNTextInputNotificationAction::actionWithIdentifier_title_options_textInputButtonTitle_textInputPlaceholder(
                &identifier,
                &title,
                options,
                ns_string!("Send"),
                ns_string!("Reply…"),
            )
            .into_super();
        }
        UNNotificationAction::actionWithIdentifier_title_options(&identifier, &title, options)
    }

    // Asks the user for permission to show alerts with sound (not badges:
    // the app manages its own). The first request shows macOS's prompt;
    // later ones return the standing answer. A refusal is logged once, and
    // notifications are then dropped until it is allowed in System Settings.
    fn request_authorization() {
        if AUTHORIZATION
            .compare_exchange(
                AUTH_NOT_ASKED,
                AUTH_PENDING,
                Ordering::Relaxed,
                Ordering::Relaxed,
            )
            .is_err()
        {
            return;
        }
        let handler = RcBlock::new(|granted: Bool, error: *mut NSError| {
            if granted.as_bool() {
                AUTHORIZATION.store(AUTH_GRANTED, Ordering::Relaxed);
                return;
            }
            AUTHORIZATION.store(AUTH_DENIED, Ordering::Relaxed);
            // SAFETY: the framework passes either null or a valid NSError.
            let reason = unsafe { error.as_ref() }
                .map(|error| error.localizedDescription().to_string())
                .unwrap_or_else(|| "not allowed by the user".to_string());
            eprintln!(
                "[notifications] macOS notification permission not granted ({reason}); \
                 notifications stay off until allowed in System Settings > Notifications"
            );
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
                &handler,
            );
    }

    pub fn set_keep_alive(app: &tauri::AppHandle, enabled: bool) {
        let _ = app.run_on_main_thread(move || {
            ACTIVITY_TOKEN.with(|slot| {
                let mut guard = slot.borrow_mut();
                if enabled && guard.is_none() {
                    let info = NSProcessInfo::processInfo();
                    let token = info.beginActivityWithOptions_reason(
                        NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                        ns_string!("Keep Google Messages connected in background"),
                    );
                    *guard = Some(token);
                } else if !enabled {
                    if let Some(token) = guard.take() {
                        let info = NSProcessInfo::processInfo();
                        unsafe { info.endActivity(&token) };
                    }
                }
            });
        });
    }

    // Delivers a notification under the category its kind and body call for
    // (`mac_notification_layout`); the code, if any, travels in userInfo for
    // the Copy code button. Re-sending an id that is still on screen replaces
    // that notification. The center is thread-safe, so this runs on the
    // calling thread.
    pub fn send_notification(
        _app: &tauri::AppHandle,
        id: String,
        title: String,
        body: String,
        kind: NotificationKind,
    ) {
        if !BUNDLED.load(Ordering::Relaxed) {
            return;
        }
        match AUTHORIZATION.load(Ordering::Relaxed) {
            AUTH_DENIED => {
                ipc_log!("notification dropped, permission not granted: id={id}");
                return;
            }
            // Notifications were turned on after startup without a request
            // yet; the request is made now and this one may be refused while
            // the prompt is up.
            AUTH_NOT_ASKED => request_authorization(),
            _ => {}
        }

        let layout = crate::mac_notification_layout(&kind, &body);
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&title));
        content.setBody(&NSString::from_str(&body));
        content.setCategoryIdentifier(&NSString::from_str(layout.category));
        let sound = UNNotificationSound::defaultSound();
        content.setSound(Some(&*sound));
        if let Some(code) = &layout.code {
            let code = NSString::from_str(code);
            let user_info = NSDictionary::from_slices(&[code_key()], &[&*code]);
            // SAFETY: userInfo takes a dictionary of property-list objects;
            // this one holds a single NSString under an NSString key.
            let _: () = unsafe { msg_send![&*content, setUserInfo: &*user_info] };
        }
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&id),
            &content,
            None,
        );
        if let Ok(mut delivered) = DELIVERED_NOTIFS.lock() {
            delivered.insert(id.clone());
        }
        let handler = RcBlock::new(move |error: *mut NSError| log_delivery_error(&id, error));
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&request, Some(&*handler));
    }

    // Debug builds log a notification the framework refused (for example
    // while the permission prompt is still up).
    #[cfg(debug_assertions)]
    fn log_delivery_error(id: &str, error: *mut NSError) {
        // SAFETY: the framework passes either null or a valid NSError.
        if let Some(error) = unsafe { error.as_ref() } {
            eprintln!(
                "[ipc] notification not delivered: id={id} error={}",
                error.localizedDescription()
            );
        }
    }

    #[cfg(not(debug_assertions))]
    fn log_delivery_error(_id: &str, _error: *mut NSError) {}

    // Removes notifications by identifier, whether delivered or still pending.
    fn remove_notifications(ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        let ids: Vec<Retained<NSString>> = ids.iter().map(|id| NSString::from_str(id)).collect();
        let ids = NSArray::from_retained_slice(&ids);
        let center = UNUserNotificationCenter::currentNotificationCenter();
        center.removePendingNotificationRequestsWithIdentifiers(&ids);
        center.removeDeliveredNotificationsWithIdentifiers(&ids);
    }

    pub fn close_notification(_app: &tauri::AppHandle, id: &str) {
        if !BUNDLED.load(Ordering::Relaxed) {
            return;
        }
        if let Ok(mut delivered) = DELIVERED_NOTIFS.lock() {
            delivered.remove(id);
        }
        remove_notifications(&[id.to_string()]);
    }

    // Removes every delivered message notification, including any left from
    // an earlier run. The takeover notification is left in place: it is
    // cleared only when the session comes back.
    pub fn clear_notifications(_app: &tauri::AppHandle) {
        if !BUNDLED.load(Ordering::Relaxed) {
            return;
        }
        let ours: Vec<String> = DELIVERED_NOTIFS
            .lock()
            .map(|mut delivered| {
                let ids: Vec<String> = delivered
                    .iter()
                    .filter(|id| !crate::is_takeover_notification(id))
                    .cloned()
                    .collect();
                delivered.retain(|id| crate::is_takeover_notification(id));
                ids
            })
            .unwrap_or_default();
        remove_notifications(&ours);
        // Delivered notifications outlive the process that sent them, so the
        // center is asked for the rest.
        let handler = RcBlock::new(|notifications: NonNull<NSArray<UNNotification>>| {
            // SAFETY: the framework passes a valid array for the call.
            let notifications = unsafe { notifications.as_ref() };
            let ids: Vec<String> = notifications
                .iter()
                .map(|notification| notification.request().identifier().to_string())
                .filter(|id| !crate::is_takeover_notification(id))
                .collect();
            remove_notifications(&ids);
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .getDeliveredNotificationsWithCompletionHandler(&handler);
    }

    const KEY_DOWN: usize = 10; // NSEventTypeKeyDown
    const KEY_UP: usize = 11; // NSEventTypeKeyUp
    const RETURN_KEY_CODE: u16 = 36;

    // Builds a Return key event (KEY_DOWN or KEY_UP) for the given window.
    pub(crate) fn return_key_event(
        kind: usize,
        window_number: isize,
    ) -> Option<Retained<AnyObject>> {
        let characters = ns_string!("\r");
        unsafe {
            msg_send![
                class!(NSEvent),
                keyEventWithType: kind,
                location: NSPoint::new(0.0, 0.0),
                modifierFlags: 0usize,
                timestamp: NSProcessInfo::processInfo().systemUptime(),
                windowNumber: window_number,
                context: std::ptr::null::<AnyObject>(),
                characters: characters,
                charactersIgnoringModifiers: characters,
                isARepeat: false,
                keyCode: RETURN_KEY_CODE,
            ]
        }
    }

    // Sends a Return key press (down, then up) to the window's web view, as
    // if typed on the keyboard. Returns whether the press was queued.
    pub fn press_return(window: &tauri::WebviewWindow) -> bool {
        window
            .with_webview(|webview| unsafe {
                let view = webview.inner() as *mut AnyObject;
                let ns_window = webview.ns_window() as *mut AnyObject;
                if view.is_null() || ns_window.is_null() {
                    return;
                }
                let _: bool = msg_send![ns_window, makeFirstResponder: view];
                let window_number: isize = msg_send![ns_window, windowNumber];
                if let Some(event) = return_key_event(KEY_DOWN, window_number) {
                    let _: () = msg_send![view, keyDown: &*event];
                }
                if let Some(event) = return_key_event(KEY_UP, window_number) {
                    let _: () = msg_send![view, keyUp: &*event];
                }
            })
            .is_ok()
    }
}

// =============================================================================
// Windows native toasts
// =============================================================================

#[cfg(windows)]
mod windows_native {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    use tauri::Manager;
    use windows::core::{IInspectable, Interface, HSTRING};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::{IPropertyValue, TypedEventHandler};
    use windows::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
    use windows::UI::Notifications::{
        ToastActivatedEventArgs, ToastNotification, ToastNotificationManager,
    };

    use crate::{NotificationAction, NotificationKind};

    // Shown next to the app name on toasts.
    const TOAST_ICON: &[u8] = include_bytes!("../icons/128x128.png");

    // The AppUserModelID toasts are sent under; set once at startup.
    static APP_ID: OnceLock<HSTRING> = OnceLock::new();

    #[derive(Default)]
    struct ToastStore {
        // Toasts we have shown, by our notification id. A toast only reports
        // clicks while its object is alive, so they are kept until closed.
        handles: HashMap<String, ToastNotification>,
        // Active id -> (group, tag) and group -> tags bookkeeping so close and
        // clear-messages can remove the exact per-conversation groups without
        // touching the takeover toast.
        bookkeeping: crate::ToastBookkeeping,
    }

    static TOASTS: OnceLock<Mutex<ToastStore>> = OnceLock::new();

    fn toasts() -> &'static Mutex<ToastStore> {
        TOASTS.get_or_init(|| Mutex::new(ToastStore::default()))
    }

    fn set_registry_string(key: &str, name: &str, value: &str) {
        let data: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let _ = RegSetKeyValueW(
                HKEY_CURRENT_USER,
                &HSTRING::from(key),
                &HSTRING::from(name),
                REG_SZ.0,
                Some(data.as_ptr().cast()),
                (data.len() * std::mem::size_of::<u16>()) as u32,
            );
        }
    }

    // Registers the app's identity for toasts. An app that is not installed
    // from a package needs its AppUserModelID described in the registry for
    // toasts to carry its name and icon; doing it at startup covers dev runs
    // as well as installed builds (whose Start Menu shortcut uses the same id).
    pub fn init_notifications(app: &tauri::AppHandle) {
        let app_id = app.config().identifier.clone();
        let key = format!("Software\\Classes\\AppUserModelId\\{app_id}");
        set_registry_string(&key, "DisplayName", crate::APP_NAME);
        if let Ok(dir) = app.path().app_local_data_dir() {
            let icon = dir.join("toast-icon.png");
            let written =
                std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&icon, TOAST_ICON));
            if let (Ok(()), Some(path)) = (written, icon.to_str()) {
                set_registry_string(&key, "IconUri", path);
            }
        }
        let _ = APP_ID.set(HSTRING::from(app_id));
    }

    pub fn send_notification(
        app: &tauri::AppHandle,
        id: String,
        title: String,
        body: String,
        kind: NotificationKind,
    ) {
        if let Err(_err) = show_toast(app, id, title, &body, kind) {
            ipc_log!("toast failed: {_err}");
        }
    }

    fn show_toast(
        app: &tauri::AppHandle,
        id: String,
        title: String,
        body: &str,
        kind: NotificationKind,
    ) -> windows::core::Result<()> {
        let Some(app_id) = APP_ID.get() else {
            return Ok(());
        };
        let document = XmlDocument::new()?;
        document.LoadXml(&HSTRING::from(crate::toast_xml(&title, body, &kind)))?;
        let toast = ToastNotification::CreateToastNotification(&document)?;
        let tag = crate::toast_tag_for(&id);
        let group = crate::toast_group_for(&kind, &title, &id);
        // Same (Tag, Group) replaces an existing toast; distinct Tags in the
        // same Group stack under that conversation's group in the Action Center.
        toast.SetTag(&HSTRING::from(&tag))?;
        toast.SetGroup(&HSTRING::from(&group))?;

        let handler_app = app.clone();
        let handler_id = id.clone();
        // The code the Copy code button copies; `toast_xml` shows the button
        // exactly when this is found.
        let code = match kind {
            NotificationKind::Takeover => None,
            _ => crate::verification_code(body),
        };
        toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
            move |_, args| {
                let activated = args
                    .as_ref()
                    .and_then(|args| args.cast::<ToastActivatedEventArgs>().ok());
                let argument = activated
                    .as_ref()
                    .and_then(|args| args.Arguments().ok())
                    .map(|argument| argument.to_string())
                    .unwrap_or_default();
                // Text typed into the reply field (Windows 10 1903 and later).
                let reply = activated
                    .as_ref()
                    .and_then(|args| args.UserInput().ok())
                    .and_then(|input| input.Lookup(&HSTRING::from(crate::TOAST_REPLY_INPUT)).ok())
                    .and_then(|value| value.cast::<IPropertyValue>().ok())
                    .and_then(|value| value.GetString().ok())
                    .map(|text| text.to_string())
                    .unwrap_or_default();
                on_activated(
                    &handler_app,
                    &handler_id,
                    &title,
                    &kind,
                    code.as_deref(),
                    &argument,
                    reply,
                );
                Ok(())
            },
        ))?;

        ToastNotificationManager::CreateToastNotifierWithId(app_id)?.Show(&toast)?;
        if let Ok(mut store) = toasts().lock() {
            store.bookkeeping.record(&id, group, tag);
            store.handles.insert(id, toast);
        }
        Ok(())
    }

    // Runs when a toast's body or one of its buttons is clicked. This is
    // called on a Windows thread pool thread, not the UI thread.
    fn on_activated(
        app: &tauri::AppHandle,
        id: &str,
        title: &str,
        kind: &NotificationKind,
        code: Option<&str>,
        argument: &str,
        reply: String,
    ) {
        close_notification(id);
        let quick_action = match kind {
            NotificationKind::Conversation { quick_action } => quick_action.clone(),
            _ => None,
        };
        let is_conversation = matches!(kind, NotificationKind::Conversation { .. });
        let is_takeover = *kind == NotificationKind::Takeover;
        let action = match argument {
            crate::TOAST_ARG_NO if is_takeover => return,
            crate::TOAST_ARG_REPLY if is_conversation && !reply.trim().is_empty() => {
                Some(NotificationAction::Reply(reply))
            }
            crate::TOAST_ARG_QUICK if is_conversation => {
                quick_action.map(NotificationAction::Reply)
            }
            crate::TOAST_ARG_READ if is_conversation => Some(NotificationAction::MarkRead),
            crate::TOAST_ARG_COPY_CODE if code.is_some() => {
                code.map(|code| NotificationAction::CopyCode(code.to_string()))
            }
            _ => None,
        };
        match action {
            Some(action) => crate::handle_notification_action(app, id, title, action),
            None => crate::handle_notification_click(app, id, is_takeover),
        }
    }

    pub fn close_notification(id: &str) {
        let target = toasts()
            .lock()
            .ok()
            .and_then(|mut store| {
                store.handles.remove(id);
                store.bookkeeping.remove_by_id(id)
            })
            .or_else(|| {
                // Allow closing the takeover alert even if it wasn't recorded
                // in this run's map.
                crate::is_takeover_notification(id).then(|| {
                    (
                        crate::TOAST_GROUP_TAKEOVER.to_string(),
                        crate::toast_tag_for(id),
                    )
                })
            });
        let Some((group, tag)) = target else {
            return;
        };
        let Some(app_id) = APP_ID.get() else {
            return;
        };
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.RemoveGroupedTagWithId(
                &HSTRING::from(&tag),
                &HSTRING::from(&group),
                app_id,
            );
        }
    }

    // Removes every message toast across all conversation and plain groups.
    // The takeover toast lives in its own group and is left in place: it is
    // cleared only when the session comes back.
    pub fn clear_notifications() {
        let mut groups: Vec<String> = toasts()
            .lock()
            .map(|mut guard| {
                let store = &mut *guard;
                let removed = store.bookkeeping.clear_message_groups();
                store
                    .handles
                    .retain(|id, _| store.bookkeeping.contains_id(id));
                removed
            })
            .unwrap_or_default();
        let Some(app_id) = APP_ID.get() else {
            return;
        };
        if let Ok(history) = ToastNotificationManager::History() {
            // Also sweep any non-takeover groups still present in Action Center
            // (e.g. left behind after an unclean exit), if the OS lets us query
            // history for our AUMID.
            if let Ok(existing) = history.GetHistoryWithId(app_id) {
                let count = existing.Size().unwrap_or(0);
                for i in 0..count {
                    if let Ok(group) = existing.GetAt(i).and_then(|toast| toast.Group()) {
                        let group = group.to_string();
                        if !group.is_empty()
                            && group != crate::TOAST_GROUP_TAKEOVER
                            && !groups.contains(&group)
                        {
                            groups.push(group);
                        }
                    }
                }
            }
            for group in &groups {
                let _ = history.RemoveGroupWithId(&HSTRING::from(group), app_id);
            }
        }
    }

    // Removes all of the app's toasts, including the takeover one (on quit).
    pub fn remove_all_notifications() {
        if let Ok(mut store) = toasts().lock() {
            store.handles.clear();
            store.bookkeeping.clear_all();
        }
        let Some(app_id) = APP_ID.get() else {
            return;
        };
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.ClearWithId(app_id);
        }
    }

    // Sends a Return key press (down, then up) to the page through WebView2's
    // DevTools protocol, which the page treats as a real key press. Returns
    // whether the press was queued.
    pub fn press_return(window: &tauri::WebviewWindow) -> bool {
        use webview2_com::CallDevToolsProtocolMethodCompletedHandler;

        window
            .with_webview(|webview| unsafe {
                let Ok(core) = webview.controller().CoreWebView2() else {
                    return;
                };
                let method = HSTRING::from("Input.dispatchKeyEvent");
                for params in [
                    r#"{"type":"keyDown","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13,"text":"\r","unmodifiedText":"\r"}"#,
                    r#"{"type":"keyUp","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13}"#,
                ] {
                    let _ = core.CallDevToolsProtocolMethod(
                        &method,
                        &HSTRING::from(params),
                        &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(()))),
                    );
                }
            })
            .is_ok()
    }
}

// =============================================================================
// Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    // Returns the text between the first `open` and the next `close` after it.
    fn between<'a>(text: &'a str, open: &str, close: &str) -> &'a str {
        let start = text.find(open).expect("opening marker not found") + open.len();
        let len = text[start..].find(close).expect("closing marker not found");
        &text[start..start + len]
    }

    // Commands registered with the invoke handler in `run`.
    fn handler_commands() -> BTreeSet<String> {
        // Built with concat! so this test's own source does not match first.
        let marker = concat!("generate_handler", "![");
        between(include_str!("lib.rs"), marker, "]")
            .split(',')
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty())
            .collect()
    }

    // Commands declared in the ACL manifest by build.rs.
    fn manifest_commands() -> BTreeSet<String> {
        between(include_str!("../build.rs"), ".commands(&[", "])")
            .split(',')
            .map(|name| name.trim().trim_matches('"').to_string())
            .filter(|name| !name.is_empty())
            .collect()
    }

    // Commands allowed by capabilities/default.json ("allow-foo-bar" -> "foo_bar").
    fn capability_commands() -> BTreeSet<String> {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("capabilities/default.json is valid JSON");
        capability["permissions"]
            .as_array()
            .expect("permissions is an array")
            .iter()
            .filter_map(|permission| permission.as_str()?.strip_prefix("allow-"))
            .map(|name| name.replace('-', "_"))
            .collect()
    }

    // Building the event checks the Objective-C call's argument types, which
    // are only verified at run time.
    #[cfg(target_os = "macos")]
    #[test]
    fn return_key_event_is_a_return_key_press() {
        use objc2::msg_send;
        let event = macos_native::return_key_event(10, 0).expect("event is created");
        let key_code: u16 = unsafe { msg_send![&*event, keyCode] };
        assert_eq!(key_code, 36);
    }

    // A command has to be listed in three places to be callable from the page.
    // This fails as soon as one of them is missed.
    #[test]
    fn command_lists_agree() {
        let handler = handler_commands();
        assert!(
            !handler.is_empty(),
            "no commands found in generate_handler!"
        );
        assert_eq!(
            handler,
            manifest_commands(),
            "generate_handler! in lib.rs and .commands(..) in build.rs differ"
        );
        assert_eq!(
            handler,
            capability_commands(),
            "generate_handler! in lib.rs and capabilities/default.json differ"
        );
    }

    // The settings placeholders are substituted by plain string replacement,
    // so each must appear exactly once in the injected script.
    #[test]
    fn popover_shows_elsewhere_while_the_session_is_yielded() {
        // The page's last report may be stale or from before the takeover
        // banner rendered; the takeover flag wins over "all is well".
        assert_eq!(resolve_connection_state(true, "connected"), "elsewhere");
        assert_eq!(resolve_connection_state(true, "loading"), "elsewhere");
        assert_eq!(resolve_connection_state(true, "elsewhere"), "elsewhere");
    }

    #[test]
    fn popover_shows_the_page_state_once_the_session_is_back() {
        for state in CONNECTION_STATES.iter().chain([""].iter()) {
            assert_eq!(resolve_connection_state(false, state), *state);
        }
    }

    #[test]
    fn takeover_precedence_follows_the_pages_own_order() {
        // readConnectionState checks the takeover banner before the network
        // and phone, but after sign-in and the host; Rust keeps that order so
        // the popover sees one answer whichever side reported last.
        assert_eq!(resolve_connection_state(true, "offline"), "elsewhere");
        assert_eq!(resolve_connection_state(true, "phone"), "elsewhere");
        assert_eq!(resolve_connection_state(true, "signed-out"), "signed-out");
        assert_eq!(resolve_connection_state(true, ""), "");
    }

    // Actions the page carries out are handed to it with the conversation
    // title; "mark_all_read" has no conversation, so its title is empty.
    #[test]
    fn popover_mark_read_is_handed_to_the_page_with_its_title() {
        let script = popover_page_action_script("Al \"ice\"", "mark_read", "", None)
            .expect("mark_read is a page action");
        assert_eq!(
            script,
            "window.__gmPopoverAction && window.__gmPopoverAction(\"Al \\\"ice\\\"\", \"mark_read\", \"\");"
        );
    }

    #[test]
    fn popover_mark_all_read_is_handed_to_the_page_without_a_title() {
        assert_eq!(
            popover_page_action_script("", "mark_all_read", "", None).as_deref(),
            Some("window.__gmPopoverAction && window.__gmPopoverAction(\"\", \"mark_all_read\", \"\");")
        );
        // The popover sends no title; one would be ignored by the page, but
        // the script must not be built differently because of it.
        assert!(popover_page_action_script("Alice", "mark_all_read", "", None).is_some());
    }

    #[test]
    fn popover_page_actions_are_exactly_the_ones_the_page_handles() {
        for action in [
            "reply",
            "read",
            "open",
            "mark_read",
            "mark_all_read",
            "use_here",
        ] {
            assert!(
                popover_page_action_script("x", action, "", None).is_some(),
                "{action}"
            );
        }
        for action in [
            "show",
            "settings",
            "quit",
            "pause_notifications",
            "unpause",
            "",
            "delete",
        ] {
            assert!(
                popover_page_action_script("x", action, "", None).is_none(),
                "{action}"
            );
        }
    }

    // The page's report of an action carries an optional detail ("Marked 7
    // read"), passed on to the popover as a string or null, cut to a sane
    // length.
    #[test]
    fn popover_action_done_passes_the_detail_on() {
        assert_eq!(
            popover_action_done_script("Bob", "mark_read", true, Some("Marked as read"), None),
            "window.__gmPopoverActionDone && window.__gmPopoverActionDone(\"Bob\", \"mark_read\", true, \"Marked as read\");"
        );
        assert_eq!(
            popover_action_done_script("Bob", "reply", false, None, None),
            "window.__gmPopoverActionDone && window.__gmPopoverActionDone(\"Bob\", \"reply\", false, null);"
        );
        let long = "x".repeat(MAX_ACTION_DETAIL_CHARS + 50);
        let script = popover_action_done_script("", "mark_all_read", true, Some(&long), None);
        assert!(script.contains(&"x".repeat(MAX_ACTION_DETAIL_CHARS)));
        assert!(!script.contains(&"x".repeat(MAX_ACTION_DETAIL_CHARS + 1)));
    }

    #[test]
    fn recent_conversation_href_accepts_only_messages_conversation_paths() {
        assert_eq!(
            checked_conversation_href("/web/conversations/12345".to_string()),
            "/web/conversations/12345"
        );
        assert_eq!(
            checked_conversation_href("  /web/conversations/abc  ".to_string()),
            "/web/conversations/abc"
        );
        for bad in [
            "",
            "/web/welcome",
            "https://messages.google.com/web/conversations/1",
            "javascript:alert(1)",
            "/web/conversations/1\n2",
            "/web/conversations/a b",
            &format!(
                "/web/conversations/{}",
                "x".repeat(MAX_CONVERSATION_HREF_CHARS)
            ),
        ] {
            assert_eq!(
                checked_conversation_href(bad.to_string()),
                "",
                "must reject {bad:?}"
            );
        }
    }

    #[test]
    fn popover_page_action_script_passes_valid_href_when_present() {
        assert_eq!(
            popover_page_action_script(
                "Alice",
                "mark_read",
                "",
                Some("/web/conversations/42"),
            )
            .as_deref(),
            Some("window.__gmPopoverAction && window.__gmPopoverAction(\"Alice\", \"mark_read\", \"\", \"/web/conversations/42\");")
        );
        // Invalid or empty href is ignored and falls back to the 3-arg call.
        assert_eq!(
            popover_page_action_script("Alice", "mark_read", "", Some("javascript:alert(1)"))
                .as_deref(),
            Some("window.__gmPopoverAction && window.__gmPopoverAction(\"Alice\", \"mark_read\", \"\");")
        );
        // "open" routes through the same href-aware 4-arg / 3-arg contract.
        assert_eq!(
            popover_page_action_script("Alice", "open", "", Some("/web/conversations/42"))
                .as_deref(),
            Some("window.__gmPopoverAction && window.__gmPopoverAction(\"Alice\", \"open\", \"\", \"/web/conversations/42\");")
        );
        assert_eq!(
            popover_page_action_script("Alice", "open", "", None).as_deref(),
            Some(
                "window.__gmPopoverAction && window.__gmPopoverAction(\"Alice\", \"open\", \"\");"
            )
        );
    }

    #[test]
    fn popover_action_done_script_passes_href_when_present() {
        assert_eq!(
            popover_action_done_script(
                "Bob",
                "mark_read",
                true,
                Some("Marked as read"),
                Some("/web/conversations/9"),
            ),
            "window.__gmPopoverActionDone && window.__gmPopoverActionDone(\"Bob\", \"mark_read\", true, \"Marked as read\", \"/web/conversations/9\");"
        );
        assert_eq!(
            popover_action_done_script(
                "Bob",
                "mark_read",
                true,
                Some("Marked as read"),
                Some("https://evil.example/x"),
            ),
            "window.__gmPopoverActionDone && window.__gmPopoverActionDone(\"Bob\", \"mark_read\", true, \"Marked as read\");"
        );
    }

    #[test]
    fn mark_read_diagnostic_records_outcome_and_resolution_without_leaking_titles() {
        assert_eq!(
            popover_action_done_diagnostic_line(
                "mark_read",
                true,
                Some("href"),
                Some("Marked as read"),
            )
            .as_deref(),
            Some("mark_read: ok=true resolved=href Marked as read")
        );
        assert_eq!(
            popover_action_done_diagnostic_line(
                "mark_read",
                true,
                Some("title"),
                Some("Already read"),
            )
            .as_deref(),
            Some("mark_read: ok=true resolved=title Already read")
        );
        let dup = popover_action_done_diagnostic_line(
            "mark_read",
            false,
            Some("refused"),
            Some("More than one conversation is named \"Alice Secret\""),
        )
        .expect("mark_read writes a diagnostic line");
        assert_eq!(
            dup,
            "mark_read: ok=false resolved=refused More than one conversation with the same name"
        );
        assert!(!dup.contains("Alice Secret"));
        assert_eq!(
            popover_action_done_diagnostic_line(
                "mark_read",
                false,
                Some("refused"),
                Some("Conversation not found"),
            )
            .as_deref(),
            Some("mark_read: ok=false resolved=refused Conversation not found")
        );
        assert_eq!(
            popover_action_done_diagnostic_line("mark_read", false, None, None).as_deref(),
            Some("mark_read: ok=false resolved=unknown")
        );
        assert_eq!(
            popover_action_done_diagnostic_line(
                "mark_all_read",
                true,
                None,
                Some("Marked 3 read"),
            )
            .as_deref(),
            Some("mark_all_read: ok=true Marked 3 read")
        );
        assert_eq!(
            popover_action_done_diagnostic_line("reply", true, None, None),
            None
        );
    }

    #[test]
    fn init_script_has_each_placeholder_once() {
        for token in ["__GM_NOTIFICATIONS_DEFAULT__", "__GM_KEEP_ALIVE_DEFAULT__"] {
            assert_eq!(INIT_SCRIPT.matches(token).count(), 1, "{token}");
        }
    }

    #[test]
    fn unread_label_caps_at_99() {
        assert_eq!(unread_label(1), "1");
        assert_eq!(unread_label(99), "99");
        assert_eq!(unread_label(100), "99+");
    }

    #[test]
    fn parse_theme_only_accepts_explicit_light_or_dark() {
        assert_eq!(parse_theme(Some("light")), Some(tauri::Theme::Light));
        assert_eq!(parse_theme(Some("dark")), Some(tauri::Theme::Dark));
        assert_eq!(parse_theme(Some("system")), None);
        assert_eq!(parse_theme(None), None);
    }

    #[test]
    fn parse_start_url_accepts_only_http_and_https() {
        assert!(parse_start_url(DEFAULT_START_URL).is_some());
        assert!(parse_start_url("  http://example.com/x  ").is_some());
        assert!(parse_start_url("ftp://example.com").is_none());
        assert!(parse_start_url("javascript:alert(1)").is_none());
        assert!(parse_start_url("not a url").is_none());
        assert!(parse_start_url("").is_none());
    }

    // settings.json files written by older versions lack the newer fields.
    #[test]
    fn settings_from_older_versions_get_defaults() {
        let settings: Settings = serde_json::from_str(r#"{"start_in_tray": true}"#).unwrap();
        assert!(settings.start_in_tray);
        assert!(settings.show_notifications);
        assert!(settings.background_keep_alive);
        assert!(settings.start_url.is_none());
        assert!(settings.main_window_size.is_none());
        assert_eq!(settings.quick_action, DEFAULT_QUICK_ACTION);
        assert!(settings.tray_popover);
        assert!(settings.paused_until.is_none());
    }

    const WORK: PxRect = PxRect {
        x: 0.0,
        y: 50.0,
        w: 2000.0,
        h: 1000.0,
    };

    #[test]
    fn popover_opens_below_a_menu_bar_icon() {
        let icon = PxRect {
            x: 1500.0,
            y: 0.0,
            w: 40.0,
            h: 44.0,
        };
        assert_eq!(
            popover_position(icon, WORK, 360.0, 460.0, 6.0),
            (1340.0, 56.0)
        );
    }

    #[test]
    fn popover_opens_above_a_bottom_taskbar_icon_and_stays_on_screen() {
        let work = PxRect {
            x: 0.0,
            y: 0.0,
            w: 2000.0,
            h: 1000.0,
        };
        let icon = PxRect {
            x: 1980.0,
            y: 1010.0,
            w: 40.0,
            h: 40.0,
        };
        assert_eq!(
            popover_position(icon, work, 360.0, 460.0, 6.0),
            (1634.0, 534.0)
        );
    }

    #[test]
    fn popover_opens_beside_a_side_taskbar_icon() {
        let work = PxRect {
            x: 100.0,
            y: 0.0,
            w: 1900.0,
            h: 1000.0,
        };
        let icon = PxRect {
            x: 30.0,
            y: 900.0,
            w: 40.0,
            h: 40.0,
        };
        assert_eq!(
            popover_position(icon, work, 360.0, 460.0, 6.0),
            (106.0, 534.0)
        );
        let work = PxRect {
            x: 0.0,
            y: 0.0,
            w: 1900.0,
            h: 1000.0,
        };
        let icon = PxRect {
            x: 1930.0,
            y: 20.0,
            w: 40.0,
            h: 40.0,
        };
        assert_eq!(
            popover_position(icon, work, 360.0, 460.0, 6.0),
            (1534.0, 6.0)
        );
    }

    #[test]
    fn settings_round_trip_keeps_window_geometry() {
        let settings = Settings {
            main_window_size: Some(WindowSize {
                width: 900.0,
                height: 700.0,
                x: Some(10.0),
                y: None,
                maximized: true,
            }),
            ..Settings::default()
        };
        let json = serde_json::to_string(&settings).unwrap();
        let geometry = serde_json::from_str::<Settings>(&json)
            .unwrap()
            .main_window_size
            .unwrap();
        assert_eq!((geometry.width, geometry.height), (900.0, 700.0));
        assert_eq!((geometry.x, geometry.y), (Some(10.0), None));
        assert!(geometry.maximized);
    }

    #[test]
    fn toast_text_is_escaped_for_xml() {
        assert_eq!(
            xml_escape("<b> & \"it's\" \u{1}ok"),
            "&lt;b&gt; &amp; &quot;it&apos;s&quot; ok"
        );
        let xml = toast_xml("A & B", "1 < 2", &NotificationKind::Plain);
        assert!(xml.contains("<text>A &amp; B</text><text>1 &lt; 2</text>"));
        assert!(!xml.contains("<actions>"));
        assert!(!xml.contains("scenario="));
    }

    #[test]
    fn conversation_toast_has_reply_field_and_buttons() {
        let kind = NotificationKind::Conversation {
            quick_action: Some("👍".to_string()),
        };
        let xml = toast_xml("Bob", "hi", &kind);
        assert!(xml.starts_with("<toast launch=\"open\" scenario=\"reminder\">"));
        assert!(xml.contains("<input id=\"reply\" type=\"text\""));
        assert!(xml
            .contains("arguments=\"reply\" activationType=\"foreground\" hint-inputId=\"reply\""));
        assert!(xml.contains("content=\"👍\" arguments=\"quick\""));
        assert!(xml.contains("content=\"Mark as read\" arguments=\"read\""));

        let without_emoji = toast_xml(
            "Bob",
            "hi",
            &NotificationKind::Conversation { quick_action: None },
        );
        assert!(!without_emoji.contains("arguments=\"quick\""));
        // "hi" carries no code, so there is no Copy code button.
        assert!(!xml.contains("arguments=\"copycode\""));
    }

    #[test]
    fn bare_digit_codes_are_detected() {
        assert_eq!(
            verification_code("Your code is 482913"),
            Some("482913".to_string())
        );
        assert_eq!(
            verification_code("482913 is your verification code."),
            Some("482913".to_string())
        );
        assert_eq!(verification_code("PIN: 1234"), Some("1234".to_string()));
        assert_eq!(
            verification_code("Code (12345678), valid 10 minutes"),
            Some("12345678".to_string())
        );
        // The first code in the body wins.
        assert_eq!(
            verification_code("Use 2468 or 1357"),
            Some("2468".to_string())
        );
    }

    #[test]
    fn prefixed_codes_copy_only_their_digits() {
        assert_eq!(
            verification_code("G-123456 is your Google verification code."),
            Some("123456".to_string())
        );
        assert_eq!(
            verification_code("Your code: AB-9876"),
            Some("9876".to_string())
        );
    }

    #[test]
    fn digits_inside_longer_tokens_are_not_codes() {
        for body in [
            "",
            "See you at 5",
            "Call 123",
            "Ref 123456789",
            "Order ABC123456 shipped",
            "Tracking 123456XYZ",
            "user_482913 joined",
            "Call 555-1234 now",
            "Meet at 12:30",
            "Paid $1,234.56",
            "Due 11/23/2026",
            "Version 1.2345",
            "page-1234",
            "ABCD-123456",
            "G-123",
            "G-123456789",
            "код123456",
            "G-",
        ] {
            assert_eq!(verification_code(body), None, "{body:?}");
        }
    }

    #[test]
    fn toasts_offer_copy_code_only_when_the_body_has_a_code() {
        let conversation = NotificationKind::Conversation {
            quick_action: Some("👍".to_string()),
        };
        let with_code = toast_xml("Google", "G-482913 is your code", &conversation);
        assert!(with_code.contains("content=\"Copy code\" arguments=\"copycode\""));
        // The existing buttons stay, and Copy code comes after them.
        assert!(with_code.contains("content=\"👍\" arguments=\"quick\""));
        assert!(with_code.contains("content=\"Mark as read\" arguments=\"read\""));
        assert!(
            with_code.find("arguments=\"read\"").unwrap()
                < with_code.find("arguments=\"copycode\"").unwrap()
        );
        // The copied text is the code alone, so it is not put in the XML.
        assert!(!with_code.contains("arguments=\"copycode:"));

        let plain = toast_xml("22000", "Your code is 1234", &NotificationKind::Plain);
        assert!(plain.contains("<actions><action content=\"Copy code\" arguments=\"copycode\""));

        assert!(!toast_xml("Bob", "see you at 5", &conversation).contains("copycode"));
        assert!(!toast_xml("Bob", "Call 555-1234", &NotificationKind::Plain).contains("<actions>"));
        // The takeover notification is not a message.
        assert!(
            !toast_xml("Open elsewhere", "Code 1234", &NotificationKind::Takeover)
                .contains("copycode")
        );
    }

    // A reply-able sender: the conversation notification, with its quick
    // action configured.
    fn mac_conversation() -> NotificationKind {
        NotificationKind::Conversation {
            quick_action: Some("👍".to_string()),
        }
    }

    fn mac_layout(category: &'static str, code: Option<&str>) -> MacNotificationLayout {
        MacNotificationLayout {
            category,
            code: code.map(str::to_string),
        }
    }

    #[test]
    fn mac_code_bearing_notifications_show_copy_code_first_and_keep_their_reply_field() {
        // A reply-able sender's code: Copy code AND the reply field, quick
        // action and Mark as Read, all at once. (NSUserNotification gave the
        // button and the field one slot; UserNotifications does not.)
        assert_eq!(
            mac_notification_layout(&mac_conversation(), "Your code is 1234"),
            mac_layout(MAC_CATEGORY_CONVERSATION_CODE, Some("1234"))
        );
        assert_eq!(
            mac_category_actions(MAC_CATEGORY_CONVERSATION_CODE, Some("👍")),
            vec![
                MacAction::CopyCode,
                MacAction::Reply,
                MacAction::QuickAction("👍".to_string()),
                MacAction::MarkRead,
            ]
        );
        // The code the button carries is the one `verification_code` finds.
        assert_eq!(
            mac_notification_layout(&NotificationKind::Plain, "G-482913 is your code"),
            mac_layout(MAC_CATEGORY_PLAIN_CODE, Some("482913"))
        );
        assert_eq!(
            mac_category_actions(MAC_CATEGORY_PLAIN_CODE, Some("👍")),
            vec![MacAction::CopyCode]
        );
    }

    #[test]
    fn mac_conversations_without_a_code_offer_reply_quick_action_and_mark_read() {
        assert_eq!(
            mac_notification_layout(&mac_conversation(), "see you at 5"),
            mac_layout(MAC_CATEGORY_CONVERSATION, None)
        );
        // A phone number is not a code.
        assert_eq!(
            mac_notification_layout(&mac_conversation(), "Call 555-1234"),
            mac_layout(MAC_CATEGORY_CONVERSATION, None)
        );
        assert_eq!(
            mac_category_actions(MAC_CATEGORY_CONVERSATION, Some("👍")),
            vec![
                MacAction::Reply,
                MacAction::QuickAction("👍".to_string()),
                MacAction::MarkRead,
            ]
        );
        // The quick action is off when Settings has no emoji.
        assert_eq!(
            mac_category_actions(MAC_CATEGORY_CONVERSATION, None),
            vec![MacAction::Reply, MacAction::MarkRead]
        );
        assert_eq!(
            mac_category_actions(MAC_CATEGORY_CONVERSATION, Some("")),
            vec![MacAction::Reply, MacAction::MarkRead]
        );
        // Plain without a code has no buttons, as it always was.
        assert_eq!(
            mac_notification_layout(&NotificationKind::Plain, "see you at 5"),
            mac_layout(MAC_CATEGORY_PLAIN, None)
        );
        assert_eq!(mac_category_actions(MAC_CATEGORY_PLAIN, Some("👍")), vec![]);
    }

    #[test]
    fn mac_takeover_notification_keeps_switch_here_and_no() {
        let takeover = mac_layout(MAC_CATEGORY_TAKEOVER, None);
        assert_eq!(
            mac_notification_layout(&NotificationKind::Takeover, ""),
            takeover
        );
        // Even when its text happens to contain digits: no Copy code.
        assert_eq!(
            mac_notification_layout(&NotificationKind::Takeover, "Code 1234"),
            takeover
        );
        assert_eq!(
            mac_category_actions(MAC_CATEGORY_TAKEOVER, Some("👍")),
            vec![MacAction::SwitchHere, MacAction::No]
        );
        assert_eq!(MacAction::SwitchHere.title(), "Switch Here");
        assert_eq!(MacAction::No.title(), "No");
        // Only Switch Here brings the window forward.
        assert!(MacAction::SwitchHere.opens_app());
        for action in [
            MacAction::No,
            MacAction::CopyCode,
            MacAction::Reply,
            MacAction::QuickAction("👍".to_string()),
            MacAction::MarkRead,
        ] {
            assert!(!action.opens_app(), "{action:?}");
        }
    }

    #[test]
    fn mac_categories_have_distinct_actions_and_reply_only_where_the_reply_field_was() {
        for quick_action in [Some("👍"), None] {
            for category in MAC_CATEGORIES {
                let actions = mac_category_actions(category, quick_action);
                let ids: Vec<String> = actions.iter().map(MacAction::identifier).collect();
                let distinct: BTreeSet<&String> = ids.iter().collect();
                assert_eq!(distinct.len(), ids.len(), "{category}: {ids:?}");
                for action in &actions {
                    assert!(!action.identifier().is_empty(), "{category}: {action:?}");
                    assert!(!action.title().is_empty(), "{category}: {action:?}");
                }
                // The reply field is on conversation notifications only, as
                // before; Copy code on the code-bearing categories only.
                let is_conversation = category.starts_with("gm_conversation");
                assert_eq!(
                    actions.contains(&MacAction::Reply),
                    is_conversation,
                    "{category}"
                );
                assert_eq!(
                    actions.contains(&MacAction::MarkRead),
                    is_conversation,
                    "{category}"
                );
                assert_eq!(
                    actions.contains(&MacAction::CopyCode),
                    category.ends_with("_code"),
                    "{category}"
                );
                assert_eq!(
                    actions.contains(&MacAction::QuickAction("👍".to_string())),
                    is_conversation && quick_action.is_some(),
                    "{category}"
                );
            }
        }
        // The identifiers the response path parses.
        assert_eq!(
            MacAction::QuickAction("👍".to_string()).identifier(),
            "gm-quick:👍"
        );
        assert_eq!(MacAction::QuickAction("👍".to_string()).title(), "Send 👍");
        assert_eq!(MacAction::MarkRead.identifier(), "gm-read");
        assert_eq!(MacAction::MarkRead.title(), "Mark as Read");
        assert_eq!(MacAction::CopyCode.identifier(), "gm-copycode");
        assert_eq!(MacAction::CopyCode.title(), COPY_CODE_LABEL);
        assert_eq!(MacAction::Reply.identifier(), "gm-reply");
        assert_eq!(MacAction::Reply.title(), "Reply");
    }

    #[test]
    fn mac_responses_route_to_the_shared_handlers() {
        // The body click, and Switch Here, open the window (the takeover
        // notification's click opens its prompt instead; the caller decides
        // by the notification id).
        assert_eq!(mac_response(None, None, None), MacResponse::Click);
        assert_eq!(
            mac_response(Some(MAC_ACTION_SWITCH_HERE), None, None),
            MacResponse::Click
        );
        assert_eq!(
            mac_response(Some(MAC_ACTION_NO), None, None),
            MacResponse::Nothing
        );
        // The reply field sends its text; nothing is sent without text.
        assert_eq!(
            mac_response(Some(MAC_ACTION_REPLY), Some("on my way"), None),
            MacResponse::Action(NotificationAction::Reply("on my way".to_string()))
        );
        assert_eq!(
            mac_response(Some(MAC_ACTION_REPLY), None, None),
            MacResponse::Nothing
        );
        assert_eq!(
            mac_response(Some("gm-quick:👍"), None, None),
            MacResponse::Action(NotificationAction::Reply("👍".to_string()))
        );
        assert_eq!(
            mac_response(Some(MAC_ACTION_MARK_READ), None, None),
            MacResponse::Action(NotificationAction::MarkRead)
        );
        // Copy code copies the code the notification was delivered with and
        // never opens the window; with no code there is nothing to copy.
        assert_eq!(
            mac_response(Some(MAC_ACTION_COPY_CODE), None, Some("482913")),
            MacResponse::Action(NotificationAction::CopyCode("482913".to_string()))
        );
        assert_eq!(
            mac_response(Some(MAC_ACTION_COPY_CODE), None, None),
            MacResponse::Nothing
        );
        assert_eq!(
            mac_response(Some("something-else"), None, None),
            MacResponse::Nothing
        );
    }

    #[test]
    fn mac_copy_code_press_copies_the_code_that_placed_the_button() {
        // The response path copies the layout's code, the same value the
        // deliver path put in the notification, so a reply-able sender's
        // code copies exactly when Copy code was shown.
        for (kind, body) in [
            (mac_conversation(), "Your Acme code is 482913."),
            (
                NotificationKind::Plain,
                "G-123456 is your Google verification code",
            ),
        ] {
            let layout = mac_notification_layout(&kind, body);
            let code = layout.code.clone().expect("the body has a code");
            assert!(mac_category_actions(layout.category, None).contains(&MacAction::CopyCode));
            assert_eq!(
                mac_response(Some(MAC_ACTION_COPY_CODE), None, layout.code.as_deref()),
                MacResponse::Action(NotificationAction::CopyCode(code))
            );
        }
        // No code, no Copy code button, and the body click opens the window.
        let layout = mac_notification_layout(&mac_conversation(), "see you at 5");
        assert_eq!(layout.code, None);
        assert!(!mac_category_actions(layout.category, None).contains(&MacAction::CopyCode));
        assert_eq!(
            mac_response(None, None, layout.code.as_deref()),
            MacResponse::Click
        );
    }

    #[test]
    fn takeover_toast_offers_switch_and_no() {
        let xml = toast_xml("Open elsewhere", "", &NotificationKind::Takeover);
        assert!(xml.contains("content=\"Switch Here\" arguments=\"switch\""));
        assert!(xml.contains("content=\"No\" arguments=\"no\""));
        assert!(!xml.contains("<input"));
    }

    #[test]
    fn toast_tags_are_short_stable_and_distinct() {
        let tag = toast_tag_for("gm-conv-Some very long conversation title with emoji 🎉");
        assert_eq!(tag.len(), 16);
        assert_eq!(
            tag,
            toast_tag_for("gm-conv-Some very long conversation title with emoji 🎉")
        );
        assert_ne!(tag, toast_tag_for("gm-conv-Bob"));
        // Unchanged FNV-1a 64-bit semantics.
        assert_eq!(toast_tag_for("gm-conv-Bob"), "7c044fff7bcbf04c");
        assert_eq!(toast_tag_for(""), "cbf29ce484222325");
    }

    #[test]
    fn toast_group_for_conversations_is_stable_length_capped_and_per_conversation() {
        const MAX_WINDOWS_GROUP_LEN: usize = 64;
        let conv_with_emoji = NotificationKind::Conversation {
            quick_action: Some("👍".into()),
        };
        let conv_plain = NotificationKind::Conversation { quick_action: None };

        // Two messages in the same conversation share one group while keeping
        // distinct tags so they stack in the Action Center.
        let g1 = toast_group_for(&conv_with_emoji, "Alice", "msg-1");
        let g2 = toast_group_for(&conv_plain, "Alice", "msg-2");
        assert_eq!(g1, g2);
        assert_ne!(toast_tag_for("msg-1"), toast_tag_for("msg-2"));

        // Unread-fallback notification for Alice joins the same conversation group.
        let fallback_conv = toast_group_for(&conv_plain, "Alice", "gm-conv-Alice");
        let fallback_plain = toast_group_for(&NotificationKind::Plain, "Alice", "gm-conv-Alice");
        assert_eq!(g1, fallback_conv);
        assert_eq!(g1, fallback_plain);

        // Distinct conversations get distinct groups, never colliding with takeover.
        let g_bob = toast_group_for(&conv_with_emoji, "Bob", "msg-3");
        assert_ne!(g1, g_bob);
        assert_ne!(g1, TOAST_GROUP_TAKEOVER);
        assert_ne!(g_bob, TOAST_GROUP_TAKEOVER);

        // Very long Unicode/emoji titles stay non-empty and within Windows' 64-char limit.
        let long_title = "Some very long conversation title with emoji 🎉 ".repeat(10);
        let g_long = toast_group_for(&conv_with_emoji, &long_title, "msg-4");
        assert!(!g_long.is_empty());
        assert!(g_long.len() <= MAX_WINDOWS_GROUP_LEN);
        assert_eq!(g_long, toast_group_for(&conv_plain, &long_title, "msg-5"));
    }

    #[test]
    fn toast_group_for_plain_and_takeover_keeps_separate_groups() {
        const MAX_WINDOWS_GROUP_LEN: usize = 64;

        // Takeover stays in its own fixed group regardless of title/id.
        let takeover = toast_group_for(
            &NotificationKind::Takeover,
            "Google Messages is open on another computer",
            TAKEOVER_NOTIFICATION_ID,
        );
        assert_eq!(takeover, TOAST_GROUP_TAKEOVER);
        assert!(takeover.len() <= MAX_WINDOWS_GROUP_LEN);

        // Plain notifications without conversation context get per-id singleton groups.
        let plain_empty_1 = toast_group_for(&NotificationKind::Plain, "", "notice-1");
        let plain_empty_2 = toast_group_for(&NotificationKind::Plain, "", "notice-2");
        assert!(!plain_empty_1.is_empty());
        assert!(plain_empty_1.len() <= MAX_WINDOWS_GROUP_LEN);
        assert_ne!(plain_empty_1, plain_empty_2);
        assert_ne!(plain_empty_1, TOAST_GROUP_TAKEOVER);

        let generic_fallback =
            toast_group_for(&NotificationKind::Plain, APP_NAME, "gm-unread-fallback");
        let reply_failed = toast_group_for(
            &NotificationKind::Plain,
            "Reply not sent",
            "gm-reply-failed",
        );
        assert_ne!(generic_fallback, reply_failed);
        assert_ne!(generic_fallback, TOAST_GROUP_TAKEOVER);
        assert_ne!(reply_failed, TOAST_GROUP_TAKEOVER);

        // Plain notifications from a real sender (e.g. short code without reply box)
        // still group by that sender's title.
        let shortcode_1 = toast_group_for(&NotificationKind::Plain, "22000", "otp-1");
        let shortcode_2 = toast_group_for(&NotificationKind::Plain, "22000", "otp-2");
        assert_eq!(shortcode_1, shortcode_2);
        assert_ne!(shortcode_1, generic_fallback);
    }

    #[test]
    fn drain_message_toast_groups_removes_all_message_groups_and_leaves_takeover() {
        use std::collections::{HashMap, HashSet};

        let alice_group = toast_group_for(
            &NotificationKind::Conversation { quick_action: None },
            "Alice",
            "m1",
        );
        let bob_group = toast_group_for(
            &NotificationKind::Conversation { quick_action: None },
            "Bob",
            "m3",
        );
        let plain_group = toast_group_for(&NotificationKind::Plain, "", "notice-1");

        let mut groups: HashMap<String, HashSet<String>> = HashMap::new();
        groups.insert(
            alice_group.clone(),
            HashSet::from([toast_tag_for("m1"), toast_tag_for("m2")]),
        );
        groups.insert(bob_group.clone(), HashSet::from([toast_tag_for("m3")]));
        groups.insert(
            plain_group.clone(),
            HashSet::from([toast_tag_for("notice-1")]),
        );
        groups.insert(
            TOAST_GROUP_TAKEOVER.to_string(),
            HashSet::from([toast_tag_for(TAKEOVER_NOTIFICATION_ID)]),
        );

        let removed: HashSet<String> = drain_message_toast_groups(&mut groups)
            .into_iter()
            .collect();
        assert_eq!(
            removed,
            HashSet::from([alice_group, bob_group, plain_group])
        );
        assert!(!removed.contains(TOAST_GROUP_TAKEOVER));

        // Only the takeover group and its tag remain in the map.
        assert_eq!(groups.len(), 1);
        assert_eq!(
            groups.get(TOAST_GROUP_TAKEOVER),
            Some(&HashSet::from([toast_tag_for(TAKEOVER_NOTIFICATION_ID)]))
        );
    }

    #[test]
    fn toast_bookkeeping_tracks_close_and_clear_without_touching_takeover() {
        use std::collections::HashSet;

        let conv = NotificationKind::Conversation { quick_action: None };
        let g_alice = toast_group_for(&conv, "Alice", "m1");
        let g_bob = toast_group_for(&conv, "Bob", "m3");
        let g_plain = toast_group_for(&NotificationKind::Plain, APP_NAME, "gm-unread-fallback");
        let g_takeover = toast_group_for(
            &NotificationKind::Takeover,
            "Open elsewhere",
            TAKEOVER_NOTIFICATION_ID,
        );

        let mut book = ToastBookkeeping::default();
        book.record("m1", g_alice.clone(), toast_tag_for("m1"));
        book.record("m2", g_alice.clone(), toast_tag_for("m2"));
        book.record("m3", g_bob.clone(), toast_tag_for("m3"));
        book.record(
            "gm-unread-fallback",
            g_plain.clone(),
            toast_tag_for("gm-unread-fallback"),
        );
        book.record(
            TAKEOVER_NOTIFICATION_ID,
            g_takeover.clone(),
            toast_tag_for(TAKEOVER_NOTIFICATION_ID),
        );

        // Closing one message from Alice removes only that toast; Alice's second
        // message, Bob, plain, and takeover remain.
        assert_eq!(
            book.remove_by_id("m1"),
            Some((g_alice.clone(), toast_tag_for("m1")))
        );
        assert!(!book.contains_id("m1"));
        assert!(book.contains_id("m2"));
        assert!(book.contains_id("m3"));
        assert!(book.contains_id(TAKEOVER_NOTIFICATION_ID));

        // Closing Alice's second message empties Alice's group while keeping Bob.
        assert_eq!(
            book.remove_by_id("m2"),
            Some((g_alice.clone(), toast_tag_for("m2")))
        );
        assert!(!book.contains_id("m2"));
        assert_eq!(book.remove_by_id("m2"), None);

        // Re-recording the same id replaces its entry cleanly without leaving stale groups.
        book.record("m4", g_alice.clone(), toast_tag_for("m4"));
        book.record("m4", g_alice.clone(), toast_tag_for("m4"));
        // Clearing messages removes Bob + plain + Alice, leaving takeover.
        let cleared: HashSet<String> = book.clear_message_groups().into_iter().collect();
        assert_eq!(cleared, HashSet::from([g_alice, g_bob, g_plain]));
        assert!(!book.contains_id("m3"));
        assert!(!book.contains_id("m4"));
        assert!(!book.contains_id("gm-unread-fallback"));
        assert!(book.contains_id(TAKEOVER_NOTIFICATION_ID));

        // Quit clears everything, including takeover.
        book.clear_all();
        assert!(!book.contains_id(TAKEOVER_NOTIFICATION_ID));
    }

    #[test]
    fn popover_heights_are_kept_between_the_minimum_and_maximum() {
        assert_eq!(clamp_popover_height(300.0), Some(300.0));
        assert_eq!(clamp_popover_height(20.0), Some(POPOVER_MIN_HEIGHT));
        assert_eq!(clamp_popover_height(5000.0), Some(POPOVER_SIZE.1));
        assert_eq!(clamp_popover_height(f64::NAN), None);
    }

    #[test]
    fn a_shorter_popover_above_the_taskbar_keeps_its_bottom_edge() {
        let anchor = PopoverAnchor {
            icon: PxRect {
                x: 1800.0,
                y: 1040.0,
                w: 24.0,
                h: 24.0,
            },
            work: PxRect {
                x: 0.0,
                y: 0.0,
                w: 1920.0,
                h: 1032.0,
            },
            scale: 1.0,
        };
        let (tall_size, tall_pos) = popover_frame(anchor, 460.0);
        let (short_size, short_pos) = popover_frame(anchor, 300.0);
        assert_eq!(short_size.height, 300);
        assert_eq!(
            tall_pos.y + tall_size.height as i32,
            short_pos.y + short_size.height as i32
        );
    }

    #[test]
    fn conversation_photos_are_limited_to_images_of_a_sensible_size() {
        let data = "data:image/png;base64,iVBORw0KGgo=".to_string();
        assert_eq!(checked_photo(data.clone()), data);
        let https = "https://lh3.googleusercontent.com/a/photo=s64".to_string();
        assert_eq!(checked_photo(https.clone()), https);
        assert_eq!(checked_photo("javascript:alert(1)".to_string()), "");
        assert_eq!(checked_photo("http://example.com/a.png".to_string()), "");
        assert_eq!(
            checked_photo("blob:https://messages.google.com/x".to_string()),
            ""
        );
        let huge = format!("data:image/png;base64,{}", "A".repeat(MAX_PHOTO_CHARS));
        assert_eq!(checked_photo(huge), "");
    }

    #[test]
    fn takeover_notification_ids_are_recognized() {
        assert!(is_takeover_notification(TAKEOVER_NOTIFICATION_ID));
        assert!(!is_takeover_notification("gm-conv-Alice"));
    }

    #[test]
    fn pause_until_1h_adds_3600_seconds() {
        assert_eq!(pause_until_1h(1_700_000_000), 1_700_003_600);
        assert_eq!(pause_until_1h(0), 3600);
    }

    #[test]
    fn pause_until_tomorrow_8am_handles_before_and_after_0800() {
        // 2026-11-30 00:00:00 UTC (exact midnight: 20787 * 86400).
        let day0: i64 = 20_787 * 86_400;
        let h = 3_600;
        let m = 60;

        // UTC (offset 0): before 08:00 -> same day 08:00.
        assert_eq!(
            pause_until_tomorrow_8am(day0 + 7 * h + 30 * m, 0),
            day0 + 8 * h
        );
        assert_eq!(pause_until_tomorrow_8am(day0 + 8 * h - 1, 0), day0 + 8 * h);
        // At or after 08:00 -> next day 08:00.
        assert_eq!(
            pause_until_tomorrow_8am(day0 + 8 * h, 0),
            day0 + 86_400 + 8 * h
        );
        assert_eq!(
            pause_until_tomorrow_8am(day0 + 17 * h + 45 * m, 0),
            day0 + 86_400 + 8 * h
        );

        // Negative UTC offset (UTC-6 = -21600):
        // Local 23:00 on day0 (UTC 05:00 on day1) -> next local day 08:00 (+9h).
        let utc_minus_6 = -6 * h;
        let local_2300 = day0 + 23 * h - utc_minus_6;
        assert_eq!(
            pause_until_tomorrow_8am(local_2300, utc_minus_6),
            local_2300 + 9 * h
        );
        // Local 02:00 on day1 -> same local day 08:00 (+6h).
        let local_0200 = day0 + 86_400 + 2 * h - utc_minus_6;
        assert_eq!(
            pause_until_tomorrow_8am(local_0200, utc_minus_6),
            local_0200 + 6 * h
        );

        // Positive UTC offset (UTC+9 = +32400):
        // Local 06:00 -> same local day 08:00 (+2h).
        let utc_plus_9 = 9 * h;
        let local_0600 = day0 + 6 * h - utc_plus_9;
        assert_eq!(
            pause_until_tomorrow_8am(local_0600, utc_plus_9),
            local_0600 + 2 * h
        );
        // Local 10:00 -> next local day 08:00 (+22h).
        let local_1000 = day0 + 10 * h - utc_plus_9;
        assert_eq!(
            pause_until_tomorrow_8am(local_1000, utc_plus_9),
            local_1000 + 22 * h
        );
    }

    #[test]
    fn is_paused_checks_now_against_paused_until() {
        assert!(!is_paused(None, 1_000));
        assert!(is_paused(Some(2_000), 1_999));
        assert!(!is_paused(Some(2_000), 2_000));
        assert!(!is_paused(Some(2_000), 2_001));
    }

    #[test]
    fn notification_gate_suppresses_messages_when_paused_but_allows_takeover_and_expired() {
        let conv = NotificationKind::Conversation {
            quick_action: Some("👍".to_string()),
        };
        let plain = NotificationKind::Plain;
        let takeover = NotificationKind::Takeover;

        // While paused (now < paused_until): message & fallback suppressed, takeover allowed.
        assert!(should_suppress_notification(&conv, Some(2_000), 1_500));
        assert!(should_suppress_notification(&plain, Some(2_000), 1_500));
        assert!(!should_suppress_notification(&takeover, Some(2_000), 1_500));

        // Expired (now >= paused_until): nothing suppressed.
        assert!(!should_suppress_notification(&conv, Some(2_000), 2_000));
        assert!(!should_suppress_notification(&plain, Some(2_000), 2_000));
        assert!(!should_suppress_notification(&takeover, Some(2_000), 2_000));
        assert!(!should_suppress_notification(&conv, Some(2_000), 2_500));

        // Not paused: nothing suppressed.
        assert!(!should_suppress_notification(&conv, None, 1_500));
        assert!(!should_suppress_notification(&plain, None, 1_500));
        assert!(!should_suppress_notification(&takeover, None, 1_500));
    }

    #[test]
    fn active_paused_until_and_duration_helper() {
        let day0: i64 = 20_787 * 86_400;
        assert_eq!(active_paused_until(Some(2_000), 1_500), Some(2_000));
        assert_eq!(active_paused_until(Some(2_000), 2_000), None);
        assert_eq!(active_paused_until(None, 1_500), None);

        assert_eq!(
            pause_until_for_duration("1h", day0 + 3600, 0),
            Some(day0 + 7200)
        );
        assert_eq!(
            pause_until_for_duration("tomorrow", day0 + 3600, 0),
            Some(day0 + 8 * 3600)
        );
        assert_eq!(pause_until_for_duration("invalid", day0, 0), None);
    }

    #[test]
    fn settings_round_trip_preserves_paused_until_and_defaults_when_missing() {
        let legacy: Settings = serde_json::from_str(r#"{"start_in_tray": false}"#).unwrap();
        assert_eq!(legacy.paused_until, None);

        let paused = Settings {
            paused_until: Some(1_800_000_000),
            ..Settings::default()
        };
        let json = serde_json::to_string(&paused).unwrap();
        let decoded: Settings = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded.paused_until, Some(1_800_000_000));
    }

    #[test]
    fn tm_offset_handles_year_boundaries_and_fractional_timezones() {
        // Same day, UTC-6.
        assert_eq!(
            tm_offset_secs((126, 333, 17, 0, 0), (126, 333, 23, 0, 0)),
            -6 * 3_600
        );
        // Year boundary, UTC-6: local Dec 31 20:00 vs UTC Jan 1 02:00.
        assert_eq!(
            tm_offset_secs((126, 364, 20, 0, 0), (127, 0, 2, 0, 0)),
            -6 * 3_600
        );
        // Year boundary, UTC+14: local Jan 1 02:00 vs UTC Dec 31 12:00.
        assert_eq!(
            tm_offset_secs((127, 0, 2, 0, 0), (126, 364, 12, 0, 0)),
            14 * 3_600
        );
        // Fractional offset, UTC+5:30 across midnight.
        assert_eq!(
            tm_offset_secs((126, 334, 1, 30, 0), (126, 333, 20, 0, 0)),
            5 * 3_600 + 30 * 60
        );
        // Platform lookup produces a plausible offset within [-12h, +14h].
        let offset = local_utc_offset_secs(now_epoch_secs_i64());
        assert!(
            (-12 * 3_600..=14 * 3_600).contains(&offset),
            "offset={offset}"
        );
    }

    #[test]
    fn diagnostics_report_serializes_expected_keys_and_excludes_secrets() {
        // Synthetic state packed with planted secrets that must never appear in
        // the exported public issue-report JSON.
        let settings = Settings {
            start_in_tray: true,
            start_url: Some(
                "https://corp.internal.example/messages?token=secret-token-xyz".to_string(),
            ),
            show_notifications: true,
            background_keep_alive: false,
            theme: Some("dark".to_string()),
            tray_popover: true,
            quick_action: "🦄".to_string(),
            main_window_size: Some(WindowSize {
                width: 1111.0,
                height: 777.0,
                x: Some(1234.5),
                y: Some(678.9),
                maximized: false,
            }),
            launch_at_login: true,
            paused_until: Some(2_000_000_000),
            check_updates: true,
            auto_install_updates: true,
            update_channel: UpdateChannel::Stable,
        };
        let synthetic_conversations = [RecentConversation {
            title: "Alice SecretName".to_string(),
            snippet: "Meet me at the secret vault, call +1-555-867-5309".to_string(),
            time: "2 min".to_string(),
            unread: true,
            can_reply: true,
            photo: "https://lh3.googleusercontent.com/secret-avatar".to_string(),
            href: "/web/conversations/secret-conv-999".to_string(),
        }];
        let history = vec![
            ConnectionTransition {
                ts: 1_700_000_001,
                state: "loading".to_string(),
            },
            ConnectionTransition {
                ts: 1_700_000_005,
                state: "connected".to_string(),
            },
        ];
        let logs = vec![
            DiagnosticEntry {
                ts: 1_700_000_010,
                line: "page: send failed: box=TEXTAREA path=/Users/secretuser/Library/Application Support/com.googleMessages.app".to_string(),
            },
            DiagnosticEntry {
                ts: 1_700_000_020,
                line: r"auto-reload: stalled connection (C:\Users\winsecret\AppData\Roaming\gm)".to_string(),
            },
            DiagnosticEntry {
                ts: 1_700_000_030,
                line: "notification suppressed (paused)".to_string(),
            },
        ];
        let snapshot = DiagnosticsSnapshot {
            exported_at: 1_700_000_100,
            os_version: "TestOS 1.0".to_string(),
            settings: &settings,
            connection_state: "connected",
            connection_history: &history,
            diagnostic_log: &logs,
            conversations_reported: synthetic_conversations.len(),
            unread_total: 4,
            notifications_sent: 12,
            notifications_suppressed: 3,
        };

        let json = build_diagnostics_json(&snapshot).expect("diagnostics serializes");
        let parsed: serde_json::Value = serde_json::from_str(&json).expect("valid JSON");

        // Expected metadata & top-level keys.
        assert_eq!(parsed["app_version"], env!("CARGO_PKG_VERSION"));
        assert!(
            parsed["build_sha"].as_str().is_some_and(|s| !s.is_empty()),
            "diagnostics JSON must include non-empty build_sha"
        );
        assert!(
            parsed["build_date"].as_str().is_some_and(|s| !s.is_empty()),
            "diagnostics JSON must include non-empty build_date"
        );
        assert!(matches!(
            parsed["build_channel"].as_str(),
            Some("debug" | "release")
        ));
        assert_eq!(parsed["os"], std::env::consts::OS);
        assert_eq!(parsed["os_version"], "TestOS 1.0");
        assert_eq!(parsed["arch"], std::env::consts::ARCH);
        assert_eq!(parsed["exported_at"], 1_700_000_100);
        assert_eq!(parsed["connection_state"], "connected");

        // Effective non-identifying settings (booleans/enums & presence flags only).
        let s = &parsed["settings"];
        assert_eq!(s["start_in_tray"], true);
        assert_eq!(s["launch_at_login"], true);
        assert_eq!(s["show_notifications"], true);
        assert_eq!(s["background_keep_alive"], false);
        assert_eq!(s["tray_popover"], true);
        assert_eq!(s["theme"], "dark");
        assert_eq!(s["quick_action_configured"], true);
        assert_eq!(s["has_custom_start_url"], true);
        assert_eq!(s["has_saved_window_geometry"], true);
        assert_eq!(s["notifications_paused"], true);

        // History, logs, and counts.
        assert_eq!(parsed["connection_history"].as_array().unwrap().len(), 2);
        assert_eq!(parsed["connection_history"][0]["state"], "loading");
        assert_eq!(parsed["connection_history"][1]["ts"], 1_700_000_005);
        assert_eq!(parsed["diagnostic_log"].as_array().unwrap().len(), 3);
        assert_eq!(parsed["counts"]["conversations_reported"], 1);
        assert_eq!(parsed["counts"]["unread_total"], 4);
        assert_eq!(parsed["counts"]["notifications_sent"], 12);
        assert_eq!(parsed["counts"]["notifications_suppressed"], 3);

        // Planted secrets must NEVER appear anywhere in the output.
        for forbidden in [
            "Alice SecretName",
            "Meet me at the secret vault",
            "555-867-5309",
            "867-5309",
            "secret-avatar",
            "secret-conv-999",
            "secret-token-xyz",
            "corp.internal",
            "🦄",
            "1234.5",
            "678.9",
            "1111",
            "777",
            "secretuser",
            "winsecret",
            "takeover-dump",
        ] {
            assert!(
                !json.contains(forbidden),
                "diagnostics JSON must never contain {forbidden:?}; got:\n{json}"
            );
        }
    }

    #[test]
    fn diagnostics_rings_enforce_bounds_deduplicate_and_scrub_paths() {
        // Connection ring: deduplicates consecutive states, normalizes unknown, caps at 20.
        let mut conn = VecDeque::new();
        push_connection_transition(&mut conn, 1, "loading");
        push_connection_transition(&mut conn, 2, "loading");
        assert_eq!(conn.len(), 1);
        push_connection_transition(&mut conn, 3, "not-a-valid-state");
        assert_eq!(conn.back().unwrap().state, "");
        for i in 0..25u64 {
            let state = if i % 2 == 0 { "connected" } else { "offline" };
            push_connection_transition(&mut conn, 10 + i, state);
        }
        assert_eq!(conn.len(), MAX_CONNECTION_HISTORY);
        assert_eq!(conn.front().unwrap().ts, 15);
        assert_eq!(conn.back().unwrap().ts, 34);

        // Diagnostic log ring: caps at 50, scrubs user home paths, strips newlines.
        let mut logs = VecDeque::new();
        push_diagnostic_line(
            &mut logs,
            1,
            "page: err at /Users/alice/foo and /home/bob/bar and C:\\Users\\carol\\baz\nnext",
        );
        assert_eq!(logs.len(), 1);
        let line = &logs[0].line;
        assert!(!line.contains("alice"), "macOS user leaked: {line}");
        assert!(!line.contains("bob"), "Linux user leaked: {line}");
        assert!(!line.contains("carol"), "Windows user leaked: {line}");
        assert!(!line.contains('\n'), "newline not stripped: {line}");
        assert!(line.contains("/Users/<redacted>/foo"));
        assert!(line.contains("/home/<redacted>/bar"));
        assert!(line.contains(r"C:\Users\<redacted>\baz"));

        for i in 0..60u64 {
            push_diagnostic_line(&mut logs, 100 + i, &format!("event-{i}"));
        }
        assert_eq!(logs.len(), MAX_DIAGNOSTIC_LOG);
        assert_eq!(logs.front().unwrap().line, "event-10");
        assert_eq!(logs.back().unwrap().line, "event-59");
    }

    #[test]
    fn diagnostics_os_release_parser_extracts_pretty_name_without_host_info() {
        let fedora = "NAME=\"Fedora Linux\"\nVERSION_ID=41\nPRETTY_NAME=\"Fedora Linux 41 (Workstation Edition)\"\n";
        assert_eq!(
            parse_os_release(fedora).as_deref(),
            Some("Fedora Linux 41 (Workstation Edition)")
        );
        let fallback = "NAME=\"Alpine Linux\"\nVERSION_ID=3.20\n";
        assert_eq!(
            parse_os_release(fallback).as_deref(),
            Some("Alpine Linux 3.20")
        );
        assert_eq!(parse_os_release(""), None);
    }

    #[test]
    fn update_version_compare_handles_older_equal_newer_v_prefix_and_prerelease() {
        // Older -> false
        assert!(!is_newer_version("2.0.0", "1.6.1"));
        assert!(!is_newer_version("2.0.0", "v1.9.9"));
        assert!(!is_newer_version("1.10.0", "v1.9.9"));

        // Equal -> false
        assert!(!is_newer_version("2.0.0", "2.0.0"));
        assert!(!is_newer_version("2.0.0", "v2.0.0"));
        assert!(!is_newer_version("2.0.0", "V2.0.0"));
        assert!(!is_newer_version("2.0.0", "v2.0"));

        // Strictly newer -> true
        assert!(is_newer_version("1.6.1", "2.0.0"));
        assert!(is_newer_version("1.6.1", "v2.0.0"));
        assert!(is_newer_version("1.9.9", "v1.10.0"));
        assert!(is_newer_version("2.0.0", "v2.0.1"));
        assert!(is_newer_version("2.0", "v2.0.1"));

        // Pre-release sorts before its release; build metadata ignored
        assert!(!is_newer_version("2.0.0", "v2.0.0-rc.1"));
        assert!(is_newer_version("2.0.0-beta.1", "v2.0.0"));
        assert!(is_newer_version("1.6.1", "v2.0.0-rc.1"));
        assert!(is_newer_version("2.0.0", "v2.1.0-alpha.2+build.9"));

        // Non-version tags rejected cleanly
        assert!(!is_newer_version("1.6.1", "snapshots"));
        assert!(!is_newer_version("1.6.1", ""));
        assert!(!is_newer_version("1.6.1", "v"));
        assert!(!is_newer_version("1.6.1", "vv2.0.0"));
    }

    #[test]
    fn update_version_compare_semver_prerelease_precedence() {
        // Exhaustive SemVer 2.0.0 precedence chain (strictly ascending).
        let chain = [
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta",
            "1.0.0-beta.2",
            "1.0.0-beta.11",
            "1.0.0-rc.1",
            "1.0.0",
            "2.0.0-alpha.1",
            "2.0.0-beta.1",
            "2.0.0-beta.2",
            "2.0.0-beta.10",
            "2.0.0-rc.1",
            "2.0.0",
            "2.1.0-1",
            "2.1.0-alpha",
            "2.1.0-beta.1",
            "2.1.0-beta.2",
            "2.1.0-beta.10",
            "2.1.0-rc.1",
            "2.1.0",
        ];
        for (i, &a) in chain.iter().enumerate() {
            for (j, &b) in chain.iter().enumerate() {
                let expected = i < j;
                assert_eq!(
                    is_newer_version(a, b),
                    expected,
                    "is_newer_version({a:?}, {b:?}) should be {expected}"
                );
                // Leading 'v' prefix on candidate must not change precedence.
                let vb = format!("v{b}");
                assert_eq!(
                    is_newer_version(a, &vb),
                    expected,
                    "is_newer_version({a:?}, {vb:?}) should be {expected}"
                );
            }
        }

        // Build metadata is ignored for precedence.
        assert!(!is_newer_version("2.1.0+build.1", "2.1.0+build.2"));
        assert!(!is_newer_version("2.1.0+build.1", "2.1.0"));
        assert!(!is_newer_version("2.1.0", "2.1.0+build.1"));
        assert!(!is_newer_version(
            "2.1.0-beta.1+sha.abc",
            "2.1.0-beta.1+sha.def"
        ));
        assert!(is_newer_version(
            "2.1.0-beta.1+sha.zzz",
            "2.1.0-beta.2+sha.aaa"
        ));
        assert!(is_newer_version("2.1.0-beta.2+sha.999", "2.1.0+build.1"));

        // Malformed pre-release tags are rejected cleanly.
        assert!(!is_newer_version("2.0.0", "2.1.0-"));
        assert!(!is_newer_version("2.0.0", "2.1.0-alpha..1"));
        assert!(!is_newer_version("2.0.0", "2.1.0-.alpha"));
        assert!(!is_newer_version("2.0.0", "2.1.0-beta 1"));
    }

    #[test]
    fn update_release_json_parser_extracts_tag_name_and_html_url() {
        let canned = r#"{
            "url": "https://api.github.com/repos/ebev/Google-Messages-Desktop/releases/12345",
            "html_url": "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.0",
            "tag_name": "v2.0.0",
            "name": "v2.0.0",
            "draft": false,
            "prerelease": false,
            "assets": [{"name": "Google-Messages-2.0.0-macos-aarch64.dmg"}]
        }"#;
        let info = parse_latest_release_json(canned).expect("valid release JSON parses");
        assert_eq!(info.tag_name, "v2.0.0");
        assert_eq!(info.version, "2.0.0");
        assert_eq!(
            info.html_url,
            "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.0"
        );

        // Non-version tag is ignored
        let rolling = r#"{"tag_name":"snapshots","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/snapshots"}"#;
        assert_eq!(parse_latest_release_json(rolling), None);

        // Non-HTTPS release URL is rejected
        let insecure = r#"{"tag_name":"v2.0.0","html_url":"javascript:alert(1)"}"#;
        assert_eq!(parse_latest_release_json(insecure), None);
        let http_only = r#"{"tag_name":"v2.0.0","html_url":"http://example.com/release"}"#;
        assert_eq!(parse_latest_release_json(http_only), None);

        // Missing or malformed JSON returns None
        assert_eq!(parse_latest_release_json("{}"), None);
        assert_eq!(parse_latest_release_json("not json"), None);
    }

    #[test]
    fn update_check_network_failure_is_a_silent_noop_and_canned_server_detects_newer() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        // 1. Connection refused (closed port): silent no-op, returns None, logs diagnostic.
        let closed = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let closed_port = closed.local_addr().unwrap().port();
        drop(closed);
        let dead_url = format!("http://127.0.0.1:{closed_port}/releases/latest");
        assert_eq!(
            check_update_against(&dead_url, "1.6.1", UpdateChannel::Stable),
            None
        );
        let has_diag = DIAGNOSTIC_LOG
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.line.contains("update check failed"));
        assert!(has_diag, "network failure logs a diagnostic line");

        // 2. HTTP 500 server error: silent no-op, returns None.
        let err_listener = TcpListener::bind("127.0.0.1:0").expect("bind err server");
        let err_port = err_listener.local_addr().unwrap().port();
        let err_handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = err_listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
            }
        });
        let err_url = format!("http://127.0.0.1:{err_port}/releases/latest");
        assert_eq!(
            check_update_against(&err_url, "1.6.1", UpdateChannel::Stable),
            None
        );
        let _ = err_handle.join();

        // 3. Canned 200 OK with a fabricated newer tag: returns update_available + User-Agent sent.
        let ok_listener = TcpListener::bind("127.0.0.1:0").expect("bind ok server");
        let ok_port = ok_listener.local_addr().unwrap().port();
        let ok_handle = std::thread::spawn(move || {
            let mut req_text = String::new();
            if let Ok((mut stream, _)) = ok_listener.accept() {
                let mut buf = [0u8; 2048];
                if let Ok(n) = stream.read(&mut buf) {
                    req_text = String::from_utf8_lossy(&buf[..n]).to_string();
                }
                let body = r#"{"tag_name":"v9.9.9","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v9.9.9","assets":[{"name":"Google-Messages-9.9.9-macos-aarch64.dmg"}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
            req_text
        });
        let ok_url = format!("http://127.0.0.1:{ok_port}/releases/latest");
        let status = check_update_against(&ok_url, "1.6.1", UpdateChannel::Stable)
            .expect("newer tag detected");
        assert_eq!(status.current_version, "1.6.1");
        assert_eq!(status.build_sha, BUILD_SHA);
        assert_eq!(status.build_date, BUILD_DATE);
        assert_eq!(status.status, "update_available");
        assert_eq!(status.latest_version.as_deref(), Some("9.9.9"));
        assert!(!status.is_prerelease);
        assert_eq!(
            status.release_url.as_deref(),
            Some("https://github.com/ebev/Google-Messages-Desktop/releases/tag/v9.9.9")
        );
        let captured_req = ok_handle.join().unwrap().to_ascii_lowercase();
        assert!(
            captured_req.contains("user-agent: google-messages-desktop/"),
            "request must send a User-Agent header; got:\n{captured_req}"
        );
    }

    #[test]
    fn settings_check_updates_defaults_to_true_and_round_trips() {
        let older: Settings = serde_json::from_str("{}").expect("empty settings loads");
        assert!(older.check_updates, "check_updates defaults to true");

        let disabled = Settings {
            check_updates: false,
            ..Settings::default()
        };
        let json = serde_json::to_string(&disabled).expect("serializes");
        let loaded: Settings = serde_json::from_str(&json).expect("deserializes");
        assert!(!loaded.check_updates);
    }

    #[test]
    fn settings_auto_install_updates_defaults_to_true_and_round_trips() {
        let older: Settings = serde_json::from_str("{}").expect("empty settings loads");
        assert!(
            older.auto_install_updates,
            "auto_install_updates defaults to true"
        );
        let pre_feature: Settings =
            serde_json::from_str(r#"{"check_updates":false,"update_channel":"prerelease"}"#)
                .expect("settings written before the field existed load");
        assert!(pre_feature.auto_install_updates);
        assert!(!pre_feature.check_updates);

        let disabled = Settings {
            auto_install_updates: false,
            ..Settings::default()
        };
        let json = serde_json::to_string(&disabled).expect("serializes");
        let value: serde_json::Value = serde_json::from_str(&json).expect("valid JSON");
        assert_eq!(value["auto_install_updates"], false);
        let loaded: Settings = serde_json::from_str(&json).expect("deserializes");
        assert!(!loaded.auto_install_updates);
        assert!(loaded.check_updates, "other update settings are untouched");
    }

    #[test]
    fn stable_updater_endpoint_is_the_latest_release_manifest() {
        assert_eq!(
            updater_endpoint_for_channel(UpdateChannel::Stable, None).as_deref(),
            Some("https://github.com/ebev/Google-Messages-Desktop/releases/latest/download/latest.json")
        );
        // A tag is irrelevant for Stable; GitHub's latest alias picks it.
        assert_eq!(
            updater_endpoint_for_channel(UpdateChannel::Stable, Some("v9.9.9-dev.1")).as_deref(),
            Some(UPDATER_STABLE_ENDPOINT)
        );
    }

    #[test]
    fn prerelease_updater_endpoint_embeds_the_chosen_tag() {
        assert_eq!(
            updater_endpoint_for_channel(UpdateChannel::Prerelease, Some("v2.1.0-dev.3"))
                .as_deref(),
            Some("https://github.com/ebev/Google-Messages-Desktop/releases/download/v2.1.0-dev.3/latest.json")
        );
        // The list walk can pick a stable release as the newest; its manifest works too.
        assert_eq!(
            updater_endpoint_for_channel(UpdateChannel::Prerelease, Some(" v2.1.0 ")).as_deref(),
            Some("https://github.com/ebev/Google-Messages-Desktop/releases/download/v2.1.0/latest.json")
        );
    }

    #[test]
    fn prerelease_updater_endpoint_needs_a_safe_version_tag() {
        for tag in [
            None,
            Some(""),
            Some("snapshots"),
            Some("v2.1.0/../../evil"),
            Some("v2.1.0?x=1"),
            Some("v2.1.0 dev"),
            Some("v2.1.0+build.1"),
        ] {
            assert_eq!(
                updater_endpoint_for_channel(UpdateChannel::Prerelease, tag),
                None,
                "{tag:?}"
            );
        }
    }

    #[test]
    fn install_update_runs_only_from_settings_with_the_setting_on_a_supported_os() {
        assert_eq!(install_update_blocker(SETTINGS_WINDOW, true, true), None);
        for label in [MAIN_WINDOW, POPOVER_WINDOW, "", "Settings"] {
            assert_eq!(
                install_update_blocker(label, true, true),
                Some(InstallBlocker::WrongWindow),
                "{label:?}"
            );
        }
        // The window check comes first, so other windows always get a hard error.
        assert_eq!(
            install_update_blocker(MAIN_WINDOW, false, false),
            Some(InstallBlocker::WrongWindow)
        );
        assert_eq!(
            install_update_blocker(SETTINGS_WINDOW, false, true),
            Some(InstallBlocker::Unsupported)
        );
        assert_eq!(
            install_update_blocker(SETTINGS_WINDOW, true, false),
            Some(InstallBlocker::Disabled)
        );
    }

    #[test]
    fn update_install_is_supported_on_windows_and_macos_only() {
        assert_eq!(
            update_install_supported(),
            cfg!(any(windows, target_os = "macos"))
        );
        #[cfg(target_os = "linux")]
        assert!(!update_install_supported());
    }

    #[test]
    fn update_progress_steps_by_percent_or_by_half_mebibyte() {
        assert_eq!(update_progress_step(0, Some(1000)), 0);
        assert_eq!(update_progress_step(505, Some(1000)), 50);
        assert_eq!(update_progress_step(1000, Some(1000)), 100);
        assert_eq!(update_progress_step(5000, Some(1000)), 100, "clamped");
        assert_eq!(update_progress_step(1_048_576, None), 2);
        assert_eq!(update_progress_step(10, Some(0)), 0);
    }

    #[test]
    fn updater_config_carries_the_pubkey_and_no_static_endpoints() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid JSON");
        assert_eq!(conf["bundle"]["createUpdaterArtifacts"], true);
        let updater = &conf["plugins"]["updater"];
        assert!(updater["pubkey"]
            .as_str()
            .is_some_and(|k| !k.trim().is_empty()));
        assert_eq!(updater["endpoints"], serde_json::json!([]));
    }

    #[test]
    fn settings_update_channel_defaults_to_stable_and_round_trips() {
        let older: Settings = serde_json::from_str("{}").expect("empty settings loads");
        let older_val: serde_json::Value =
            serde_json::to_value(&older).expect("settings serializes");
        assert_eq!(older_val["update_channel"], "stable");

        let pre: Settings =
            serde_json::from_str(r#"{"update_channel":"prerelease"}"#).expect("loads prerelease");
        let pre_val: serde_json::Value = serde_json::to_value(&pre).expect("serializes prerelease");
        assert_eq!(pre_val["update_channel"], "prerelease");

        // Unknown values gracefully fall back to stable without dropping other settings.
        let bogus: Settings =
            serde_json::from_str(r#"{"update_channel":"nightly","start_in_tray":true}"#)
                .expect("unknown channel falls back");
        assert!(bogus.start_in_tray);
        let bogus_val: serde_json::Value = serde_json::to_value(&bogus).expect("serializes");
        assert_eq!(bogus_val["update_channel"], "stable");
    }

    #[test]
    fn build_identity_is_embedded_in_diagnostics_and_update_status() {
        assert_eq!(BUILD_SHA, env!("GIT_SHA"));
        assert_eq!(BUILD_DATE, env!("BUILD_DATE"));
        assert!(!BUILD_SHA.is_empty());
        assert!(!BUILD_DATE.is_empty());
        // In a git checkout, BUILD_SHA is a short hex hash (not "unknown") and
        // BUILD_DATE is YYYY-MM-DD.
        assert_ne!(BUILD_SHA, "unknown");
        assert!(
            BUILD_SHA.chars().all(|c| c.is_ascii_hexdigit()),
            "expected short git hex sha, got {BUILD_SHA:?}"
        );
        assert_eq!(
            BUILD_DATE.len(),
            10,
            "expected YYYY-MM-DD, got {BUILD_DATE:?}"
        );
        assert_eq!(&BUILD_DATE[4..5], "-");
        assert_eq!(&BUILD_DATE[7..8], "-");

        let status = make_update_status("2.0.0", "unchecked", None, None, false);
        assert_eq!(status.build_sha, BUILD_SHA);
        assert_eq!(status.build_date, BUILD_DATE);
    }

    #[test]
    fn update_channel_filtering_against_canned_releases_json() {
        // Mixed canned /releases payload:
        // - older maintenance stable listed first (must NOT beat newer version by array order)
        // - draft v3.0.0 (always skipped)
        // - non-semver rolling "snapshots" tag (always skipped)
        // - non-https release URL v9.9.9 (always skipped)
        // - prereleases v2.1.0-beta.2, v2.1.0-beta.10, v2.1.0-rc.1 (skipped on stable, compared numerically on prerelease)
        // - stable v2.0.0
        let canned = r#"[
            {"tag_name":"v1.6.2","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v1.6.2","draft":false,"prerelease":false,"assets":[{"name":"app.dmg"}]},
            {"tag_name":"v3.0.0","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v3.0.0","draft":true,"prerelease":false,"assets":[{"name":"app.dmg"}]},
            {"tag_name":"snapshots","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/snapshots","draft":false,"prerelease":true,"assets":[{"name":"app.dmg"}]},
            {"tag_name":"v9.9.9","html_url":"http://insecure.example/release","draft":false,"prerelease":false,"assets":[{"name":"app.dmg"}]},
            {"tag_name":"v2.1.0-beta.2","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0-beta.2","draft":false,"prerelease":true,"assets":[{"name":"app.dmg"}]},
            {"tag_name":"v2.1.0-beta.10","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0-beta.10","draft":false,"prerelease":true,"assets":[{"name":"app.dmg"}]},
            {"tag_name":"v2.1.0-rc.1","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0-rc.1","draft":false,"prerelease":true,"assets":[{"name":"app.dmg"}]},
            {"tag_name":"v2.0.0","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.0","draft":false,"prerelease":false,"assets":[{"name":"app.dmg"}]}
        ]"#;

        // Stable skips all prereleases and picks the highest non-prerelease (v2.0.0).
        let stable = parse_releases_json(canned, UpdateChannel::Stable)
            .expect("valid JSON")
            .expect("stable release found");
        assert_eq!(stable.version, "2.0.0");
        assert!(!stable.prerelease);
        assert_eq!(
            stable.html_url,
            "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.0"
        );

        // Pre-release sees prereleases too and picks the highest by semver (v2.1.0-rc.1).
        let pre = parse_releases_json(canned, UpdateChannel::Prerelease)
            .expect("valid JSON")
            .expect("prerelease found");
        assert_eq!(pre.version, "2.1.0-rc.1");
        assert!(pre.prerelease);
        assert_eq!(
            pre.html_url,
            "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0-rc.1"
        );

        // When final v2.1.0 ships alongside v2.1.0-rc.1, Pre-release picks v2.1.0 (not prerelease).
        let with_final = r#"[
            {"tag_name":"v2.1.0-rc.1","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0-rc.1","draft":false,"prerelease":true,"assets":[{"name":"app.dmg"}]},
            {"tag_name":"v2.1.0","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0","draft":false,"prerelease":false,"assets":[{"name":"app.dmg"}]}
        ]"#;
        let pre_final = parse_releases_json(with_final, UpdateChannel::Prerelease)
            .expect("valid JSON")
            .expect("final release beats rc");
        assert_eq!(pre_final.version, "2.1.0");
        assert!(!pre_final.prerelease);

        // A release whose tag carries a prerelease suffix is treated as prerelease even if the
        // GitHub `prerelease` boolean is false.
        let untagged_pre = r#"[
            {"tag_name":"v2.1.0-beta.1","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0-beta.1","draft":false,"prerelease":false,"assets":[{"name":"app.dmg"}]}
        ]"#;
        assert_eq!(
            parse_releases_json(untagged_pre, UpdateChannel::Stable).expect("valid JSON"),
            None,
            "stable skips semver prerelease tags even when GitHub flag is false"
        );
        let picked = parse_releases_json(untagged_pre, UpdateChannel::Prerelease)
            .expect("valid JSON")
            .expect("prerelease channel picks it");
        assert_eq!(picked.version, "2.1.0-beta.1");
        assert!(picked.prerelease);

        // Malformed JSON errors cleanly.
        assert!(parse_releases_json("not json", UpdateChannel::Prerelease).is_err());
    }

    #[test]
    fn update_check_server_channel_filtering_stable_vs_prerelease() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let body = r#"[
            {"tag_name":"v2.1.0-beta.2","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0-beta.2","draft":false,"prerelease":true,"assets":[{"name":"app.dmg"}]},
            {"tag_name":"v2.0.0","html_url":"https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.0","draft":false,"prerelease":false,"assets":[{"name":"app.dmg"}]}
        ]"#;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
        let port = listener.local_addr().unwrap().port();
        let body_owned = body.to_string();
        let handle = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 2048];
                    let _ = stream.read(&mut buf);
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_owned.len(),
                        body_owned
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
            }
        });
        let url = format!("http://127.0.0.1:{port}/releases?per_page=10");

        // On Stable, running 2.0.0 ignores newer v2.1.0-beta.2 -> up_to_date.
        let stable_status = check_update_against(&url, "2.0.0", UpdateChannel::Stable)
            .expect("stable check succeeds");
        assert_eq!(stable_status.status, "up_to_date");
        assert_eq!(stable_status.latest_version.as_deref(), Some("2.0.0"));
        assert!(!stable_status.is_prerelease);
        assert_eq!(stable_status.release_url, None);

        // On Pre-release, running 2.0.0 sees v2.1.0-beta.2 -> update_available with is_prerelease=true.
        let pre_status = check_update_against(&url, "2.0.0", UpdateChannel::Prerelease)
            .expect("prerelease check succeeds");
        assert_eq!(pre_status.status, "update_available");
        assert_eq!(pre_status.latest_version.as_deref(), Some("2.1.0-beta.2"));
        assert!(pre_status.is_prerelease);
        assert_eq!(
            pre_status.release_url.as_deref(),
            Some("https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0-beta.2")
        );

        let _ = handle.join();
    }

    #[test]
    fn dev_prerelease_requires_assets_and_respects_semver_baseline() {
        // SemVer constraint: 2.0.0-dev.1 sorts below stable 2.0.0 and must not
        // offer an upgrade to a 2.0.0 installation; 2.0.1-dev.1 -> 2.0.1-dev.2 -> 2.0.1 do.
        assert!(!is_newer_version("2.0.0", "2.0.0-dev.1"));
        assert!(is_newer_version("2.0.0", "2.0.1-dev.1"));
        assert!(is_newer_version("2.0.1-dev.1", "2.0.1-dev.2"));
        assert!(is_newer_version("2.0.1-dev.2", "2.0.1"));
        assert!(!is_newer_version("2.0.1", "2.0.1-dev.2"));

        // Before release-packages uploads assets, semantic-release's newly created
        // v2.0.1-dev.1 release has `"assets": []` and must NOT be selected yet.
        let before_assets = r#"[
            {
                "tag_name": "v2.0.1-dev.1",
                "html_url": "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.1-dev.1",
                "draft": false,
                "prerelease": true,
                "assets": []
            },
            {
                "tag_name": "v2.0.0",
                "html_url": "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.0",
                "draft": false,
                "prerelease": false,
                "assets": [{"name": "Google-Messages-2.0.0-windows-x64-setup.exe"}]
            }
        ]"#;
        let pre_before = parse_releases_json(before_assets, UpdateChannel::Prerelease)
            .expect("valid JSON")
            .expect("falls back to v2.0.0 which has assets");
        assert_eq!(pre_before.version, "2.0.0");
        assert!(!pre_before.prerelease);

        // Once platform assets exist on v2.0.1-dev.1, Pre-release selects it with
        // prerelease=true and its release download URL, while Stable still skips it.
        let after_assets = r#"[
            {
                "tag_name": "v2.0.1-dev.1",
                "html_url": "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.1-dev.1",
                "draft": false,
                "prerelease": true,
                "assets": [{"name": "Google-Messages-2.0.1-dev.1-windows-x64-setup.exe"}]
            },
            {
                "tag_name": "v2.0.0",
                "html_url": "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.0",
                "draft": false,
                "prerelease": false,
                "assets": [{"name": "Google-Messages-2.0.0-windows-x64-setup.exe"}]
            }
        ]"#;
        let pre_after = parse_releases_json(after_assets, UpdateChannel::Prerelease)
            .expect("valid JSON")
            .expect("selects v2.0.1-dev.1 once assets exist");
        assert_eq!(pre_after.version, "2.0.1-dev.1");
        assert!(pre_after.prerelease);
        assert_eq!(
            pre_after.html_url,
            "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.1-dev.1"
        );

        let stable_after = parse_releases_json(after_assets, UpdateChannel::Stable)
            .expect("valid JSON")
            .expect("stable keeps v2.0.0");
        assert_eq!(stable_after.version, "2.0.0");
        assert!(!stable_after.prerelease);

        // Assetless latest stable release is also skipped until assets are attached.
        let empty_latest = r#"{
            "tag_name": "v2.0.1",
            "html_url": "https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.1",
            "draft": false,
            "prerelease": false,
            "assets": []
        }"#;
        assert_eq!(parse_latest_release_json(empty_latest), None);
    }

    #[test]
    fn main_window_titlebar_mode_matches_target_os() {
        let expected = if cfg!(target_os = "macos") {
            "macos"
        } else if cfg!(windows) {
            "windows"
        } else {
            "none"
        };
        assert_eq!(main_window_titlebar_mode(), expected);
    }

    #[test]
    fn build_main_init_script_sets_mode_and_replaces_placeholders() {
        let script = build_main_init_script(false, true, "windows");
        assert!(
            script.starts_with(
                "if (window === window.top) { window.__GM_TITLEBAR_MODE = \"windows\"; }\n"
            ),
            "expected top-frame titlebar mode prefix"
        );
        assert!(!script.contains("__GM_NOTIFICATIONS_DEFAULT__"));
        assert!(!script.contains("__GM_KEEP_ALIVE_DEFAULT__"));
        assert!(script.contains("window.__GM_SHOW_NOTIFICATIONS = false;"));
        assert!(script.contains("window.__GM_BACKGROUND_KEEP_ALIVE = true;"));
    }

    #[test]
    fn capabilities_allow_overlay_window_controls() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("capabilities/default.json is valid JSON");
        let perms = capability["permissions"]
            .as_array()
            .expect("permissions is an array");
        for needed in [
            "core:window:allow-start-dragging",
            "core:window:allow-minimize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-close",
        ] {
            assert!(
                perms.iter().any(|p| p.as_str() == Some(needed)),
                "missing capability permission {needed}"
            );
        }
    }
}
