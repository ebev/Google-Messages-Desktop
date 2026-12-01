# Google Messages for Desktop

A lightweight, cross-platform desktop wrapper for [Google Messages](https://messages.google.com)
built with [Tauri](https://tauri.app) — it uses the OS-native webview instead of
bundling Chromium, so the app stays small.

> Unofficial — not affiliated with or endorsed by Google. "Google Messages" is a
> trademark of Google LLC.

Every desktop Google Messages wrapper I could find was either a bundled-Chromium
Electron app (heavy, most unmaintained) or a bare webview window with no
notifications or tray behavior. This one aims at the gap in between: small,
native-feeling, and complete as a desktop citizen.

## Features

- Native window wrapping `messages.google.com`
- System tray popover — clicking or right-clicking the tray icon opens a
  recent-messages panel (unread conversations, an inline reply box per
  conversation that sends on Enter, the quick-action emoji, Mark as read,
  a **✓ Mark read** on each unread row and **Mark all read** in the footer
  (both leave the page on the conversation it was showing; Mark all read is
  bounded to 20 conversations / 20 s and stops if the session moves to
  another computer, the computer goes offline or you start typing), and
  Settings/Quit in the footer; native popover look on macOS, tray
  flyout on Windows). The **Recent messages from the tray** setting
  switches back to the old show/hide click and right-click menu; Linux
  trays don't report clicks and keep the attached menu
- Settings window (tray menu → **Settings…**, `Ctrl+,` / `Cmd+,`, or the
  floating gear in the app): **Launch at Login**, **Start in system tray**,
  **Show desktop notifications**, **Keep connected in background**, theme
  override (System / Light / Dark), a custom start URL, and a **Diagnostics**
  section with **Save diagnostics…**
- **Save diagnostics…** in Settings for public issue reports: exports a
  sanitized `diagnostics.json` to the app data directory (and reveals it in the
  file manager) with version, build SHA/date, OS, non-identifying settings,
  recent connection transitions, bounded diagnostic log lines, and session
  counts — never messages, contacts, phone numbers, tokens, or user-identifying
  paths
- **Update check & build identity** in Settings: displays the exact version,
  git short SHA, and build date (`Version X.Y.Z · build <sha> (<date>)`),
  lets you choose the **Stable** (default) or **Pre-release** update channel
  (semver-aware comparison, showing a **Pre-release** tag when the available
  release is a pre-release), checks `api.github.com` once on launch and on
  demand via **Check for updates**, and opens the release page via **Download**
  (no in-place install while builds are ad-hoc signed; sends no identifiers
  beyond standard HTTP client headers and can be turned off with **Check for
  updates automatically**)
- **Windows installer upgrades:** running a newer NSIS installer over an
  existing install now replaces the app files in the same install directory
  without the prior uninstall-choice page. User settings and WebView profile
  data are left in place. Downgrades remain disabled. The custom NSIS template
  is pinned to Tauri v2.11.2 and must be re-audited if `@tauri-apps/cli` is
  upgraded; validate the no-uninstall upgrade path on Windows before release.
- Closes to tray instead of quitting (hiding the macOS Dock icon and
  Windows/Linux taskbar presence while in the tray); single-instance enforced;
  window size, position, and maximized state remembered across launches
- Background listener & connection watchdog that prevents OS/WebView
  throttling while in the tray and silently recovers stalled connections after
  sleep or network drops
- Protection for **"Google Messages is open on another computer"**: pauses
  background refresh, pops a native notification, and lets you choose whether
  to move the session here or let the OS sleep the app
- Native OS notifications across macOS, Windows, and Linux (including an
  unread-increase fallback when hidden) — clicking a notification unminimizes,
  unhides, and focuses the main window
- **Pause notifications** from the tray popover (**1 hour** or **Until
  tomorrow** at local 08:00): clears active message notifications and silences
  incoming messages and unread-increase fallbacks until expiry or resume,
  persisted across restarts, while still allowing the "open on another computer"
  alert
- **Reply from notifications:** macOS notifications carry a reply field (sent
  through the page only after the open conversation is confirmed to match,
  otherwise a "Reply not sent" notification keeps the text), a configurable
  **Quick action** emoji (Off / 👍 / ❤️ / 🙂, or pick any from Settings),
  and **Mark as read**. Windows notifications are native toasts with the
  same fields (the WebView2 web-notification path was removed); messages from
  the same conversation stack under a per-conversation group in the Action
  Center instead of replacing one another, and a toast with a reply box stays
  on screen until answered or dismissed
- **Drag and drop files:** drop files (one or several) from Finder or
  Explorer onto an open chat to attach them, as in the browser
- **Copy verification codes from the notification:** when a message
  notification carries a code (`482913`, or `G-123456`, which copies
  `123456`), it gets a **Copy code** button that puts the code on the
  clipboard without opening the window (macOS, Windows, Linux)
- Follows the system light/dark theme (or force light/dark in Settings) with a
  theme-matched cold-start background to prevent white flashes
- Unread count surfaced via a native Windows taskbar overlay badge, macOS
  Dock / Linux launcher badge, system tray unread indicator dot, and tray
  tooltip
- Desktop keyboard shortcuts (`Ctrl` on Windows/Linux, `Cmd` on macOS):
  `Mod+,` (Settings), `Mod+N` (new chat), `Mod+F` / `Mod+K` (search),
  `Mod+1`–`9` (jump to conversation), `Mod+=` / `Mod+-` / `Mod+0` (zoom), and
  `Mod+R` / `F5` (reload)
- Google Fi **Calls** / **Voicemail** tabs work in-window (handled around their
  `target="_blank"` links), with a Safari user-agent so they aren't rejected as
  an unsupported browser
- Microphone/camera access for calls (macOS via embedded `Info.plist`; Windows
  via WebView2 permission auto-grant; Linux via WebKitGTK media-stream/WebRTC
  and permission auto-grant)

## Prerequisites

- [Rust](https://rustup.rs)
- [Node.js](https://nodejs.org)
- Platform build tools (Xcode CLT on macOS, C++ Build Tools + WebView2 on
  Windows, WebKitGTK + build deps on Linux)

### Automated setup

One-shot scripts install everything above and run `npm install` (idempotent —
safe to re-run):

```bash
# macOS / Linux
./scripts/setup-dev.sh
```

```powershell
# Windows (run from an elevated PowerShell)
powershell -ExecutionPolicy Bypass -File .\scripts\setup-dev.ps1
```

## Development

```bash
npm install   # if you didn't use the setup script
npm run dev
```

## Tests

```bash
npm test                      # injected page script (jsdom)
cd src-tauri && cargo test    # Rust unit tests, incl. command-list sync check
```

## Build

For a native (host-architecture) build:

```bash
npm run build
```

The bundled app is written to `src-tauri/target/release/bundle/`.

### Cross-architecture builds

`scripts/build.sh` (macOS/Linux) and `scripts/build.ps1` (Windows) build for a
specific architecture, cross-compiling where needed. Run `scripts/setup-dev.*`
first — it installs the extra Rust targets and, on Linux, the cross toolchain.
Each script only builds for the OS it runs on (there's no cross-OS build; e.g.
Windows `.msi`/`.exe` bundles are built on Windows):

```bash
# macOS (Apple Silicon only — no x86_64-apple-darwin build)
./scripts/build.sh

# Linux — defaults to the host architecture; pass a target to cross-compile
./scripts/build.sh                              # native
./scripts/build.sh x86_64-unknown-linux-gnu
./scripts/build.sh aarch64-unknown-linux-gnu
```

```powershell
# Windows — defaults to the host architecture
.\scripts\build.ps1
.\scripts\build.ps1 -Target x64
.\scripts\build.ps1 -Target arm64
```

Bundles land in `src-tauri/target/<target-triple>/release/bundle/`.

## Releases

Releases are automated on GitHub via `semantic-release` after the full CI gate
(`script-tests`, `Rust (macos-latest)`, `Rust (ubuntu-latest)`, and
`Rust (windows)`) succeeds on pushes to `main` or `dev`:

- **`main`** — stable releases (`v2.0.0`, `v2.0.1`, `v2.1.0`, …).
- **`dev`** — prereleases (`v2.0.1-dev.1`, `v2.0.1-dev.2`, …) built with full
  platform packages (macOS `.dmg`, Windows x64/ARM64 NSIS `.exe`, Linux
  `.deb`/`.rpm`). Users on the **Pre-release** update channel in Settings see
  `-dev.N` updates once platform assets finish uploading. Test `dev` packages
  before merging into `main` to cut a stable release.

### Conventional Commits

Release versions and notes are driven by
[Conventional Commits](https://www.conventionalcommits.org/) (`preset: "conventionalcommits"`).
Arbitrary prose commit subjects do **not** trigger a release:

| Commit prefix / footer | Release bump | Example after `v2.0.0` (`dev` → `main`) |
| --- | --- | --- |
| `fix:` | Patch | `v2.0.1-dev.1` → `v2.0.1` |
| `feat:` | Minor | `v2.1.0-dev.1` → `v2.1.0` |
| `feat!:` / `fix!:` / `BREAKING CHANGE:` | Major | `v3.0.0-dev.1` → `v3.0.0` |
| `docs:`, `chore:`, `refactor:`, `test:`, `ci:` | None | No release |

### SemVer ordering & baseline safety gate

- **SemVer prerelease ordering:** `v2.0.0-dev.1` sorts *below* stable `v2.0.0`,
  so an installed `2.0.0` app will never offer `v2.0.0-dev.1` as an update.
  Once `v2.0.0` is tagged, the next `dev` fix or feature naturally resolves to
  `v2.0.1-dev.1` or `v2.1.0-dev.1`.
- **First-release safety gate:** Automated `semantic-release` is gated on the
  presence of the owner-authorized baseline tag `v2.0.0` in `HEAD` ancestry.
  Until `v2.0.0` is tagged manually by the owner, `semantic-release` cleanly
  no-ops on both `main` and `dev`.
- **Rolling snapshots retired:** Automatic rolling publication to the
  `snapshots` GitHub Release has been replaced by versioned `dev` prereleases.
  The historical `snapshots` release is kept untouched; `build-artifacts.yml`
  is manual (`workflow_dispatch`) only and uploads run-scoped Actions artifacts
  without modifying any GitHub Release.

## Platform notes

- **macOS / Linux** present a Safari user-agent; **Windows** keeps WebView2's
  native Edge user-agent.
- **Linux** calls require a working PipeWire/PulseAudio stack at runtime.

## License

[MIT](LICENSE).
