# In-place updates on Linux — design only

> **Status: not implemented.** There are no Linux users today. Build this when
> one exists. Until then Linux builds keep the **Download** button (release
> page), and `latest.json` has no Linux entry, so a Linux build that somehow
> reached `install_update` would find no platform and fail back to the
> release page.

## What would change

1. **Manifest.** `scripts/make-latest-json.mjs` adds two keys, both pointing at
   `Google-Messages-<ver>-linux-amd64.deb` with the contents of its `.sig`:
   - `linux-x86_64` (plain lookup)
   - `linux-x86_64-deb` (the plugin tries `{os}-{arch}-{bundle}` first; a
     `.deb` build reports bundle type `deb`)
   No rpm or AppImage entry: the release ships deb and rpm, and the plugin's
   Linux installer handles AppImage and deb. An rpm install keeps the
   Download path.
2. **Signatures.** release.yml already uploads `.deb.sig` when the bundler
   produces one (optional today). Make it required on the Linux leg.
3. **App gate.** `update_install_supported()` in `lib.rs` and
   `installOffered()` in `settings.html` add `linux`, but only when the app
   was installed from the `.deb` (the binary's bundle type is `deb`). Any
   other Linux install keeps Download.
4. **Install path.** The plugin installs a `.deb` with `pkexec dpkg -i`, so
   the user sees the polkit password prompt. Prerequisites to check before
   offering Install: a Debian-derived host (`dpkg` present), `pkexec`
   present, and a polkit agent running (desktop session). If any check fails,
   show Download.
5. **Restart.** Same as macOS: after the install returns, Settings shows
   `Update installed — quit and reopen to finish.` with **Restart**
   (`plugin:process|restart`).

## Device test plan

- Ubuntu LTS, installed from the previous release's `.deb`: Settings shows
  **Install update**; clicking it shows the polkit prompt; entering the
  password installs; **Restart** relaunches into the new version; settings
  and the paired session survive.
- Cancel the polkit prompt: status reads `Couldn't install the update`,
  Download still opens the release page, and the diagnostics log has the
  failure line.
- rpm install (Fedora): Install is never offered.
- Tampered `.deb` (signature mismatch): install refused, nothing changes.
- No polkit agent (headless or minimal WM): Install is not offered.
