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

async function loadSettings({ settings = {}, exportDiagnostics } = {}) {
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
