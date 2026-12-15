// Tests for the Settings window (frontend/settings.html), loaded into jsdom
// with a fake Tauri IPC object that answers get_settings and records
// command invocations.
//
// Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const HTML = readFileSync(new URL('../frontend/settings.html', import.meta.url), 'utf8');

// `os` stands in for the __GM_SETTINGS_OS hint Rust injects into the window
// ("macos", "windows", "linux"); leaving it out models a window without it.
// `installUpdate` answers install_update; `emit(event, payload)` delivers a
// Tauri event to every listener the page registered through
// plugin:event|listen.
async function loadSettings({ settings = {}, exportDiagnostics, updateStatus, checkForUpdates, installUpdate, os } = {}) {
    const calls = [];
    const callbacks = new Map();
    const listeners = [];
    let nextCallbackId = 1;
    const dom = new JSDOM(HTML, {
        runScripts: 'dangerously',
        pretendToBeVisual: true,
        beforeParse(window) {
            window.matchMedia = () => ({ matches: false, addEventListener() {} });
            if (os !== undefined) window.__GM_SETTINGS_OS = os;
            window.__TAURI_INTERNALS__ = {
                transformCallback(callback) {
                    const id = nextCallbackId++;
                    callbacks.set(id, callback);
                    return id;
                },
                invoke(cmd, args) {
                    if (cmd === 'plugin:event|listen') {
                        listeners.push({ event: args.event, handler: args.handler });
                        calls.push({ cmd, args: { event: args.event } });
                        return Promise.resolve(listeners.length);
                    }
                    calls.push({ cmd, args: args === undefined ? null : JSON.parse(JSON.stringify(args)) });
                    if (cmd === 'install_update') {
                        if (installUpdate) return installUpdate(args);
                        return Promise.resolve({
                            currentVersion: '2.0.0',
                            status: 'installed_restart_pending',
                            latestVersion: '2.5.0',
                            releaseUrl: null,
                            isPrerelease: false,
                        });
                    }
                    if (cmd === 'get_settings') {
                        return Promise.resolve({
                            start_in_tray: false,
                            start_url: null,
                            show_notifications: true,
                            background_keep_alive: true,
                            theme: 'system',
                            tray_popover: true,
                            quick_action: '👍',
                            launch_at_login: false,
                            check_updates: true,
                            auto_install_updates: true,
                            update_channel: 'stable',
                            ...settings,
                        });
                    }
                    if (cmd === 'plugin:app|version') {
                        return Promise.resolve('2.0.0');
                    }
                    if (cmd === 'export_diagnostics') {
                        if (exportDiagnostics) return exportDiagnostics(args);
                        return Promise.resolve('/tmp/com.googleMessages.app/diagnostics.json');
                    }
                    if (cmd === 'get_update_status') {
                        if (updateStatus) return Promise.resolve(updateStatus);
                        return Promise.resolve({
                            currentVersion: '2.0.0',
                            buildSha: 'abc1234',
                            buildDate: '2026-12-01',
                            status: 'unchecked',
                            latestVersion: null,
                            releaseUrl: null,
                            isPrerelease: false,
                        });
                    }
                    if (cmd === 'check_for_updates') {
                        if (checkForUpdates) return checkForUpdates(args);
                        return Promise.resolve({
                            currentVersion: '2.0.0',
                            buildSha: 'abc1234',
                            buildDate: '2026-12-01',
                            status: 'up_to_date',
                            latestVersion: '2.0.0',
                            releaseUrl: null,
                            isPrerelease: false,
                        });
                    }
                    return Promise.resolve(true);
                },
            };
        },
    });
    const { window } = dom;
    await new Promise((resolve) => window.addEventListener('load', resolve));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const document = window.document;
    return {
        window,
        document,
        calls,
        sent(cmd) {
            return calls.filter((c) => c.cmd === cmd).map((c) => c.args);
        },
        emit(event, payload) {
            listeners
                .filter((l) => l.event === event)
                .forEach((l) => callbacks.get(l.handler)({ event, id: 1, payload }));
        },
        close() {
            window.close();
        },
    };
}

test('Diagnostics section renders a "Save diagnostics…" button and invokes export_diagnostics on click', async (t) => {
    const s = await loadSettings();
    t.after(s.close);

    const btn = s.document.getElementById('saveDiagnosticsBtn');
    assert.ok(btn, 'Save diagnostics button exists');
    assert.equal(btn.textContent.trim(), 'Save diagnostics…');

    btn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(s.sent('export_diagnostics').length, 1, 'export_diagnostics was invoked once');
    assert.equal(s.document.getElementById('status').className, 'status ok');
    assert.match(s.document.getElementById('status').textContent, /Saved/i);
    const result = s.document.getElementById('diagnosticsResult');
    assert.ok(result && !result.hidden, 'saved path note is shown');
    assert.match(result.textContent, /diagnostics\.json/);
    assert.equal(btn.disabled, false, 'button is re-enabled after save');
});

test('Save diagnostics button reports an error if export_diagnostics fails', async (t) => {
    const s = await loadSettings({
        exportDiagnostics: () => Promise.reject(new Error('disk full')),
    });
    t.after(s.close);

    const btn = s.document.getElementById('saveDiagnosticsBtn');
    assert.ok(btn, 'Save diagnostics button exists');

    btn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(s.sent('export_diagnostics').length, 1);
    assert.equal(s.document.getElementById('status').className, 'status err');
    assert.match(s.document.getElementById('status').textContent, /Failed/i);
    assert.equal(btn.disabled, false, 'button is re-enabled after failure');
});

test('Updates section renders current version and Check for updates wires to check_for_updates', async (t) => {
    const s = await loadSettings();
    t.after(s.close);

    const versionEl = s.document.getElementById('updateCurrentVersion');
    assert.ok(versionEl, 'current version element exists in Updates section');
    assert.equal(versionEl.textContent.trim(), 'Version 2.0.0 · build abc1234 (2026-12-01)');

    const checkBtn = s.document.getElementById('checkUpdatesBtn');
    assert.ok(checkBtn, 'Check for updates button exists');
    assert.equal(checkBtn.textContent.trim(), 'Check for updates');

    const autoCheck = s.document.getElementById('checkUpdates');
    assert.ok(autoCheck, 'Check for updates automatically toggle exists');
    assert.equal(autoCheck.checked, true, 'defaults to checked');

    const downloadBtn = s.document.getElementById('downloadUpdateBtn');
    assert.ok(downloadBtn, 'Download button exists');
    assert.equal(downloadBtn.hidden, true, 'Download button is hidden when up to date / unchecked');

    checkBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(s.sent('check_for_updates').length, 1, 'check_for_updates was invoked once');
    const statusEl = s.document.getElementById('updateStatus');
    assert.ok(statusEl && !statusEl.hidden, 'update status text is visible');
    assert.equal(statusEl.textContent.trim(), "You're up to date");
    assert.equal(downloadBtn.hidden, true, 'Download button stays hidden when up to date');
    assert.equal(checkBtn.disabled, false, 'Check for updates button re-enabled');
});

test('Updates section shows Download button for a newer release and opens its release page', async (t) => {
    const releaseUrl = 'https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.5.0';
    const s = await loadSettings({
        checkForUpdates: () =>
            Promise.resolve({
                currentVersion: '1.6.1',
                status: 'update_available',
                latestVersion: '2.5.0',
                releaseUrl,
            }),
    });
    t.after(s.close);

    const checkBtn = s.document.getElementById('checkUpdatesBtn');
    const downloadBtn = s.document.getElementById('downloadUpdateBtn');
    const statusEl = s.document.getElementById('updateStatus');

    checkBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(s.sent('check_for_updates').length, 1);
    assert.equal(statusEl.hidden, false);
    assert.equal(statusEl.textContent.trim(), 'Update available: v2.5.0');
    assert.equal(downloadBtn.hidden, false, 'Download button is shown when update is available');
    assert.equal(downloadBtn.textContent.trim(), 'Download');

    downloadBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(s.sent('open_external'), [{ url: releaseUrl }]);
});

test('Updates section shows cached startup update result on load and persists auto-check toggle', async (t) => {
    const releaseUrl = 'https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0';
    const s = await loadSettings({
        updateStatus: {
            currentVersion: '1.6.1',
            status: 'update_available',
            latestVersion: '2.1.0',
            releaseUrl,
        },
    });
    t.after(s.close);

    assert.equal(s.sent('get_update_status').length, 1, 'reads cached update status on load');
    assert.equal(s.sent('check_for_updates').length, 0, 'does not trigger a network check on load');
    assert.equal(s.document.getElementById('updateStatus').textContent.trim(), 'Update available: v2.1.0');
    assert.equal(s.document.getElementById('downloadUpdateBtn').hidden, false);

    const autoCheck = s.document.getElementById('checkUpdates');
    autoCheck.checked = false;
    autoCheck.dispatchEvent(new s.window.Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const saved = s.sent('set_settings');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].settings.check_updates, false);
});

test('Updates section handles network errors quietly', async (t) => {
    const s = await loadSettings({
        checkForUpdates: () =>
            Promise.resolve({
                currentVersion: '1.6.1',
                status: 'error',
                latestVersion: null,
                releaseUrl: null,
            }),
    });
    t.after(s.close);

    const checkBtn = s.document.getElementById('checkUpdatesBtn');
    checkBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(s.sent('check_for_updates').length, 1);
    assert.equal(s.document.getElementById('updateStatus').hidden, false);
    assert.match(s.document.getElementById('updateStatus').textContent, /couldn't check/i);
    assert.equal(s.document.getElementById('downloadUpdateBtn').hidden, true);
    assert.equal(checkBtn.disabled, false);
});

test('Updates section shows build identity even when plugin:app|version resolves after get_update_status', async (t) => {
    let resolveVersion;
    const dom = new JSDOM(HTML, {
        runScripts: 'dangerously',
        pretendToBeVisual: true,
        beforeParse(window) {
            window.matchMedia = () => ({ matches: false, addEventListener() {} });
            window.__TAURI_INTERNALS__ = {
                invoke(cmd) {
                    if (cmd === 'get_settings') {
                        return Promise.resolve({
                            start_in_tray: false,
                            start_url: null,
                            show_notifications: true,
                            background_keep_alive: true,
                            theme: 'system',
                            tray_popover: true,
                            quick_action: '👍',
                            launch_at_login: false,
                            check_updates: true,
                            update_channel: 'stable',
                        });
                    }
                    if (cmd === 'plugin:app|version') {
                        return new Promise((resolve) => {
                            resolveVersion = resolve;
                        });
                    }
                    if (cmd === 'get_update_status') {
                        return Promise.resolve({
                            currentVersion: '2.0.0',
                            buildSha: '9f8e7d6',
                            buildDate: '2026-12-01',
                            status: 'unchecked',
                            latestVersion: null,
                            releaseUrl: null,
                            isPrerelease: false,
                        });
                    }
                    return Promise.resolve(true);
                },
            };
        },
    });
    const { window } = dom;
    t.after(() => window.close());
    await new Promise((resolve) => window.addEventListener('load', resolve));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const versionEl = window.document.getElementById('updateCurrentVersion');
    assert.equal(versionEl.textContent.trim(), 'Version 2.0.0 · build 9f8e7d6 (2026-12-01)');

    resolveVersion('2.0.0');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(
        versionEl.textContent.trim(),
        'Version 2.0.0 · build 9f8e7d6 (2026-12-01)',
        'late plugin:app|version resolution must not strip build SHA/date'
    );
});

test('Updates section channel selector defaults to Stable, persists switches, and clears stale update status', async (t) => {
    const releaseUrl = 'https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0';
    const s = await loadSettings({
        updateStatus: {
            currentVersion: '2.0.0',
            buildSha: 'abc1234',
            buildDate: '2026-12-01',
            status: 'update_available',
            latestVersion: '2.1.0',
            releaseUrl,
            isPrerelease: false,
        },
    });
    t.after(s.close);

    const stableBtn = s.document.querySelector('[data-channel-val="stable"]');
    const preBtn = s.document.querySelector('[data-channel-val="prerelease"]');
    assert.ok(stableBtn, 'Stable channel option exists');
    assert.ok(preBtn, 'Pre-release channel option exists');
    assert.equal(stableBtn.classList.contains('active'), true, 'Stable is active by default');
    assert.equal(stableBtn.getAttribute('aria-checked'), 'true');
    assert.equal(preBtn.classList.contains('active'), false);
    assert.equal(preBtn.getAttribute('aria-checked'), 'false');

    // Switch to Pre-release: persists update_channel and clears stale status/download
    preBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(preBtn.classList.contains('active'), true);
    assert.equal(preBtn.getAttribute('aria-checked'), 'true');
    assert.equal(stableBtn.classList.contains('active'), false);
    assert.equal(stableBtn.getAttribute('aria-checked'), 'false');
    const saved = s.sent('set_settings');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].settings.update_channel, 'prerelease');
    assert.equal(s.document.getElementById('updateStatus').hidden, true, 'stale status cleared on channel switch');
    assert.equal(s.document.getElementById('downloadUpdateBtn').hidden, true, 'stale download button hidden on channel switch');

    // Switch back to Stable
    stableBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const saved2 = s.sent('set_settings');
    assert.equal(saved2.length, 2);
    assert.equal(saved2[1].settings.update_channel, 'stable');
});

test('Updates section restores saved Pre-release channel on load and renders Pre-release tag on prerelease updates', async (t) => {
    const releaseUrl = 'https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.1.0-beta.2';
    const s = await loadSettings({
        settings: { update_channel: 'prerelease' },
        checkForUpdates: () =>
            Promise.resolve({
                currentVersion: '2.0.0',
                buildSha: 'abc1234',
                buildDate: '2026-12-01',
                status: 'update_available',
                latestVersion: '2.1.0-beta.2',
                releaseUrl,
                isPrerelease: true,
            }),
    });
    t.after(s.close);

    const stableBtn = s.document.querySelector('[data-channel-val="stable"]');
    const preBtn = s.document.querySelector('[data-channel-val="prerelease"]');
    assert.equal(preBtn.classList.contains('active'), true, 'Pre-release restored on load');
    assert.equal(stableBtn.classList.contains('active'), false);

    s.document.getElementById('checkUpdatesBtn').click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const statusEl = s.document.getElementById('updateStatus');
    assert.equal(statusEl.hidden, false);
    assert.match(statusEl.textContent, /Update available: v2\.1\.0-beta\.2/);
    const tag = statusEl.querySelector('.prerelease-tag');
    assert.ok(tag, 'Pre-release badge tag rendered for prerelease update');
    assert.equal(tag.textContent.trim(), 'Pre-release');

    const downloadBtn = s.document.getElementById('downloadUpdateBtn');
    assert.equal(downloadBtn.hidden, false);
    downloadBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(s.sent('open_external'), [{ url: releaseUrl }]);
});

test('Updates section renders -dev.N prerelease version, Pre-release badge, and opens its release download link', async (t) => {
    const releaseUrl = 'https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.0.1-dev.1';
    const s = await loadSettings({
        settings: { update_channel: 'prerelease' },
        checkForUpdates: () =>
            Promise.resolve({
                currentVersion: '2.0.0',
                buildSha: 'abc1234',
                buildDate: '2026-12-01',
                status: 'update_available',
                latestVersion: '2.0.1-dev.1',
                releaseUrl,
                isPrerelease: true,
            }),
    });
    t.after(s.close);

    s.document.getElementById('checkUpdatesBtn').click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const statusEl = s.document.getElementById('updateStatus');
    assert.equal(statusEl.hidden, false);
    assert.match(statusEl.textContent, /Update available: v2\.0\.1-dev\.1/);
    const tag = statusEl.querySelector('.prerelease-tag');
    assert.ok(tag, 'Pre-release badge rendered for -dev.N update');
    assert.equal(tag.textContent.trim(), 'Pre-release');

    const downloadBtn = s.document.getElementById('downloadUpdateBtn');
    assert.equal(downloadBtn.hidden, false);
    assert.equal(downloadBtn.textContent.trim(), 'Download');
    downloadBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(s.sent('open_external'), [{ url: releaseUrl }]);
});


// --- In-app update install ---

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const AVAILABLE_UPDATE = {
    currentVersion: '2.0.0',
    buildSha: 'abc1234',
    buildDate: '2026-12-01',
    status: 'update_available',
    latestVersion: '2.5.0',
    releaseUrl: 'https://github.com/ebev/Google-Messages-Desktop/releases/tag/v2.5.0',
    isPrerelease: false,
};

test('Automatically install updates toggle exists under the auto-check toggle, defaults on, and round-trips', async (t) => {
    const s = await loadSettings({ settings: { auto_install_updates: undefined } });
    t.after(s.close);

    const toggle = s.document.getElementById('autoInstallUpdates');
    assert.ok(toggle, 'auto-install toggle exists');
    assert.equal(toggle.checked, true, 'defaults to on when the setting is missing');

    const rows = [...s.document.querySelectorAll('.row[data-toggle-for]')].map((r) => r.getAttribute('data-toggle-for'));
    assert.equal(rows[rows.indexOf('checkUpdates') + 1], 'autoInstallUpdates', 'sits directly under Check for updates automatically');
    const row = s.document.querySelector('.row[data-toggle-for="autoInstallUpdates"]');
    assert.match(row.textContent, /Automatically install updates/);

    toggle.checked = false;
    toggle.dispatchEvent(new s.window.Event('change', { bubbles: true }));
    await tick();
    const saved = s.sent('set_settings');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].settings.auto_install_updates, false);
    assert.equal(saved[0].settings.check_updates, true, 'auto-check is a separate setting');
    assert.equal(toggle.checked, false, 'applyForm keeps the saved off state');

    const off = await loadSettings({ settings: { auto_install_updates: false } });
    t.after(off.close);
    assert.equal(off.document.getElementById('autoInstallUpdates').checked, false, 'a saved off value loads as off');
});

test('Available update with auto-install on (macOS) offers Install update and hides Download', async (t) => {
    const s = await loadSettings({ os: 'macos', updateStatus: AVAILABLE_UPDATE });
    t.after(s.close);

    const installBtn = s.document.getElementById('installUpdateBtn');
    const downloadBtn = s.document.getElementById('downloadUpdateBtn');
    assert.ok(installBtn, 'Install update button exists');
    assert.equal(installBtn.hidden, false, 'Install update is offered');
    assert.equal(installBtn.textContent.trim(), 'Install update');
    assert.equal(downloadBtn.hidden, true, 'Download is hidden while Install is offered');
    assert.equal(s.document.getElementById('updateStatus').textContent.trim(), 'Update available: v2.5.0');

    const win = await loadSettings({ os: 'windows', updateStatus: AVAILABLE_UPDATE });
    t.after(win.close);
    assert.equal(win.document.getElementById('installUpdateBtn').hidden, false, 'Windows offers Install too');
    assert.equal(win.document.getElementById('downloadUpdateBtn').hidden, true);
});

test('Install update invokes install_update, shows download progress, then a restart prompt on macOS', async (t) => {
    let finishInstall;
    const s = await loadSettings({
        os: 'macos',
        updateStatus: AVAILABLE_UPDATE,
        installUpdate: () =>
            new Promise((resolve) => {
                finishInstall = resolve;
            }),
    });
    t.after(s.close);

    const installBtn = s.document.getElementById('installUpdateBtn');
    const checkBtn = s.document.getElementById('checkUpdatesBtn');
    const restartBtn = s.document.getElementById('restartUpdateBtn');
    const statusEl = s.document.getElementById('updateStatus');
    assert.ok(restartBtn, 'Restart button exists');
    assert.equal(restartBtn.hidden, true, 'Restart is hidden before an install');

    installBtn.click();
    await tick();

    assert.equal(s.sent('install_update').length, 1, 'install_update was invoked once');
    assert.deepEqual(s.sent('plugin:event|listen'), [{ event: 'gm-update-progress' }], 'listens for progress events');
    assert.equal(installBtn.disabled, true, 'Install is disabled while running');
    assert.equal(checkBtn.disabled, true, 'Check for updates is disabled while running');
    assert.match(statusEl.textContent, /Downloading update…/);

    s.emit('gm-update-progress', { stage: 'downloading', received: 420, total: 1000 });
    assert.match(statusEl.textContent, /42%/, 'shows the download percentage');

    s.emit('gm-update-progress', { stage: 'installing', received: 1000, total: null });
    assert.match(statusEl.textContent, /Installing…/);

    finishInstall({
        currentVersion: '2.0.0',
        status: 'installed_restart_pending',
        latestVersion: '2.5.0',
        releaseUrl: null,
        isPrerelease: false,
    });
    await tick();

    assert.equal(statusEl.textContent.trim(), 'Update installed — quit and reopen to finish.');
    assert.equal(restartBtn.hidden, false, 'Restart is offered on macOS');
    assert.equal(installBtn.hidden, true, 'Install is gone once installed');
    assert.equal(checkBtn.disabled, false, 'Check for updates is re-enabled');

    restartBtn.click();
    await tick();
    assert.equal(s.sent('plugin:process|restart').length, 1, 'Restart calls the process plugin');
});

test('Restart prompt stays hidden on Windows, where the installer relaunches the app', async (t) => {
    const s = await loadSettings({ os: 'windows', updateStatus: AVAILABLE_UPDATE });
    t.after(s.close);

    s.document.getElementById('installUpdateBtn').click();
    await tick();
    assert.equal(s.sent('install_update').length, 1);
    assert.equal(s.document.getElementById('restartUpdateBtn').hidden, true);
});

test('Auto-install off keeps the Download flow exactly as before', async (t) => {
    const s = await loadSettings({
        os: 'macos',
        settings: { auto_install_updates: false },
        updateStatus: AVAILABLE_UPDATE,
    });
    t.after(s.close);

    const installBtn = s.document.getElementById('installUpdateBtn');
    const downloadBtn = s.document.getElementById('downloadUpdateBtn');
    assert.equal(installBtn.hidden, true, 'Install is not offered');
    assert.equal(downloadBtn.hidden, false, 'Download is the action');
    assert.equal(downloadBtn.textContent.trim(), 'Download');

    downloadBtn.click();
    await tick();
    assert.deepEqual(s.sent('open_external'), [{ url: AVAILABLE_UPDATE.releaseUrl }]);
    assert.equal(s.sent('install_update').length, 0);

    // Turning the toggle on re-offers Install for the update already shown.
    const toggle = s.document.getElementById('autoInstallUpdates');
    toggle.checked = true;
    toggle.dispatchEvent(new s.window.Event('change', { bubbles: true }));
    await tick();
    assert.equal(installBtn.hidden, false);
    assert.equal(downloadBtn.hidden, true);
});

test('Install failure says so and leaves Download available to open the release page', async (t) => {
    for (const installUpdate of [
        () => Promise.resolve({ currentVersion: '2.0.0', status: 'error', latestVersion: null, releaseUrl: null, isPrerelease: false }),
        () => Promise.reject(new Error('ipc failed')),
    ]) {
        const s = await loadSettings({ os: 'macos', updateStatus: AVAILABLE_UPDATE, installUpdate });
        t.after(s.close);

        s.document.getElementById('installUpdateBtn').click();
        await tick();

        const statusEl = s.document.getElementById('updateStatus');
        const downloadBtn = s.document.getElementById('downloadUpdateBtn');
        assert.equal(statusEl.hidden, false);
        assert.equal(statusEl.textContent.trim(), "Couldn't install the update");
        assert.equal(downloadBtn.hidden, false, 'Download stays available');
        assert.equal(s.document.getElementById('restartUpdateBtn').hidden, true);
        assert.equal(s.document.getElementById('checkUpdatesBtn').disabled, false);

        downloadBtn.click();
        await tick();
        assert.deepEqual(s.sent('open_external'), [{ url: AVAILABLE_UPDATE.releaseUrl }]);
    }
});

test('Linux (or no platform hint) never offers Install; Download stays the action', async (t) => {
    for (const os of ['linux', undefined]) {
        const s = await loadSettings({ os, updateStatus: AVAILABLE_UPDATE });
        t.after(s.close);

        assert.equal(s.document.getElementById('autoInstallUpdates').checked, true, 'setting is on');
        assert.equal(s.document.getElementById('installUpdateBtn').hidden, true, `no Install on ${os}`);
        assert.equal(s.document.getElementById('downloadUpdateBtn').hidden, false, `Download on ${os}`);
    }
});
