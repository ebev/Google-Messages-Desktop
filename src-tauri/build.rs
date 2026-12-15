// Converts days since Unix epoch (1970-01-01) to a UTC (year, month, day) triple.
// Algorithm from Howard Hinnant's civil_from_days.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

fn current_utc_date() -> String {
    let secs = std::env::var("SOURCE_DATE_EPOCH")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
                .map(|d| d.as_secs())
        });
    match secs {
        Some(s) => {
            let days = (s / 86_400) as i64;
            let (y, m, d) = civil_from_days(days);
            format!("{y:04}-{m:02}-{d:02}")
        }
        None => "unknown".to_string(),
    }
}

fn git_short_sha() -> String {
    let output = std::process::Command::new("git")
        .args(["rev-parse", "--short", "HEAD"])
        .output();
    match output {
        Ok(out) if out.status.success() => {
            let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if sha.is_empty() {
                "unknown".to_string()
            } else {
                sha
            }
        }
        _ => "unknown".to_string(),
    }
}

fn git_commit_date() -> Option<String> {
    let output = std::process::Command::new("git")
        .args(["log", "-1", "--format=%cs", "HEAD"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let date = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let b = date.as_bytes();
    if b.len() == 10 && b[4] == b'-' && b[7] == b'-' {
        Some(date)
    } else {
        None
    }
}

fn emit_build_identity() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=SOURCE_DATE_EPOCH");

    // Re-run build.rs when HEAD or its target ref moves (works in both regular
    // checkouts and git worktrees).
    let git_path = |name: &str| -> Option<String> {
        let out = std::process::Command::new("git")
            .args(["rev-parse", "--git-path", name])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if path.is_empty() {
            None
        } else {
            Some(path)
        }
    };

    if let Some(head_path) = git_path("HEAD") {
        if std::path::Path::new(&head_path).exists() {
            println!("cargo:rerun-if-changed={head_path}");
        }
        if let Ok(head_contents) = std::fs::read_to_string(&head_path) {
            if let Some(ref_name) = head_contents.trim().strip_prefix("ref:") {
                if let Some(ref_path) = git_path(ref_name.trim()) {
                    if std::path::Path::new(&ref_path).exists() {
                        println!("cargo:rerun-if-changed={ref_path}");
                    }
                }
            }
        }
    }
    if let Some(packed_refs) = git_path("packed-refs") {
        if std::path::Path::new(&packed_refs).exists() {
            println!("cargo:rerun-if-changed={packed_refs}");
        }
    }

    println!("cargo:rustc-env=GIT_SHA={}", git_short_sha());
    println!(
        "cargo:rustc-env=BUILD_DATE={}",
        git_commit_date().unwrap_or_else(current_utc_date)
    );
}

fn main() {
    emit_build_identity();

    // Embed Info.plist directly into the executable on macOS.
    //
    // `tauri dev` (and a bare `cargo run`) produce a plain executable with no
    // .app bundle, so the bundle's Info.plist — and its mic/camera usage
    // strings — never apply, and macOS silently denies audio/video capture.
    // Linking the plist into the binary's __TEXT,__info_plist section makes the
    // usage strings present even for the unbundled dev binary, so calls work in
    // `npm run dev` using the same WebKit data store (i.e. the same paired
    // session) as before — no need to switch to the bundled app.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let plist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("Info.plist");
        println!("cargo:rerun-if-changed=Info.plist");
        println!(
            "cargo:rustc-link-arg-bins=-Wl,-sectcreate,__TEXT,__info_plist,{}",
            plist.display()
        );
    }

    // Declare the app's own commands in the ACL manifest. Without this, invoke
    // calls from remote origins (the Messages page itself) are rejected with
    // "not allowed. Plugin not found" even when the origin is granted in
    // capabilities/default.json — commands must exist in the manifest before a
    // capability can allow them. Generates the allow-* permissions referenced
    // in the capability file.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "set_tray_badge",
            "open_external",
            "get_settings",
            "set_settings",
            "open_settings",
            "focus_main_window",
            "adjust_zoom",
            "send_native_notification",
            "close_native_notification",
            "clear_native_notifications",
            "report_heartbeat",
            "set_session_yielded",
            "write_takeover_dump",
            "prompt_takeover_session",
            "press_enter_key",
            "log_page_diagnostic",
            "export_diagnostics",
            "get_update_status",
            "check_for_updates",
            "install_update",
            "set_recent_conversations",
            "set_connection_state",
            "get_popover_state",
            "popover_action",
            "popover_action_done",
            "hide_popover",
            "set_popover_height",
        ]),
    ))
    .expect("failed to run tauri-build");
}
