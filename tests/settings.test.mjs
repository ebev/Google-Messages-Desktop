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

async function loadSettings({ settings = {}, exportDiagnostics, updateStatus, checkForUpdates } = {}) {
    const calls = [];
    const dom = new JSDOM(HTML, {
        runScripts: 'dangerously',
        pretendToBeVisual: true,
        beforeParse(window) {
            window.matchMedia = () => ({ matches: false, addEventListener() {} });
            window.__TAURI_INTERNALS__ = {
                invoke(cmd, args) {
                    calls.push({ cmd, args: args === undefined ? null : JSON.parse(JSON.stringify(args)) });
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
                            ...settings,
                        });
                    }
                    if (cmd === 'plugin:app|version') {
                        return Promise.resolve('1.6.1');
                    }
                    if (cmd === 'export_diagnostics') {
                        if (exportDiagnostics) return exportDiagnostics(args);
                        return Promise.resolve('/tmp/com.googleMessages.app/diagnostics.json');
                    }
                    if (cmd === 'get_update_status') {
                        if (updateStatus) return Promise.resolve(updateStatus);
                        return Promise.resolve({
                            currentVersion: '1.6.1',
                            status: 'unchecked',
                            latestVersion: null,
                            releaseUrl: null,
                        });
                    }
                    if (cmd === 'check_for_updates') {
                        if (checkForUpdates) return checkForUpdates(args);
                        return Promise.resolve({
                            currentVersion: '1.6.1',
                            status: 'up_to_date',
                            latestVersion: '1.6.1',
                            releaseUrl: null,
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
    assert.match(versionEl.textContent, /v1\.6\.1/);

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
