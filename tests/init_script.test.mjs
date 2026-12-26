// Regression tests for the script injected into the Google Messages page
// (src-tauri/src/init_script.js). Each test loads the script into a fresh
// jsdom page that stands in for messages.google.com, with a fake Tauri IPC
// object that records every command the script sends to Rust.
//
// Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const SCRIPT = readFileSync(new URL('../src-tauri/src/init_script.js', import.meta.url), 'utf8');

const PAGE = `<!DOCTYPE html><html><head><title>Messages</title></head><body>
  <div><a id="avatar" aria-label="Google Account: test" href="#">A</a></div>
  <mws-conversations-list>
    <mws-conversation-list-item id="alice" data-e2e-is-unread="false">
      <span data-e2e-conversation-name>Alice</span><mws-conversation-snippet>hello</mws-conversation-snippet>
    </mws-conversation-list-item>
    <mws-conversation-list-item id="bob" data-e2e-is-unread="false">
      <span data-e2e-conversation-name>Bob</span><mws-conversation-snippet>yo</mws-conversation-snippet>
    </mws-conversation-list-item>
    <mws-conversation-list-item id="carol" data-e2e-is-unread="false">
      <span data-e2e-conversation-name>Carol</span><mws-conversation-snippet>You: ok</mws-conversation-snippet>
    </mws-conversation-list-item>
  </mws-conversations-list>
  <a id="external" href="https://example.com/page" target="_blank">external</a>
  <a id="internal" href="https://messages.google.com/web/calls" target="_blank">calls</a>
</body></html>`;

// Loads the script into a new page. Options:
//   platform       navigator.platform ('MacIntel', 'Linux x86_64', 'Win32')
//   title          initial document title, e.g. '(2) Messages'
//   unread         ids of sidebar rows to mark unread before the script runs
//   notifications  value substituted for the "show notifications" setting
//   webNotification  a window.Notification class present before the script runs
//   nativeEnter    the app can press a real Return key (as on macOS)
//   html           custom HTML document instead of the default paired page
//   url            page URL (default messages.google.com/web/conversations)
//   titlebarMode   value assigned to window.__GM_TITLEBAR_MODE before load
//   darkMedia      mock prefers-color-scheme: dark matchMedia result
//   loadingSignedOutMs  custom fallback threshold (ms) for unpaired loading
function loadPage(options = {}) {
    const dom = new JSDOM(options.html || PAGE, {
        url: options.url || 'https://messages.google.com/web/conversations',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
    });
    const { window } = dom;
    const calls = [];

    window.__TAURI_INTERNALS__ = {
        invoke(cmd, args) {
            // Copy through JSON so the recorded value is a plain object from this
            // realm rather than the page's (deepEqual compares prototypes).
            calls.push({ cmd, args: args === undefined ? null : JSON.parse(JSON.stringify(args)) });
            if (cmd === 'press_enter_key' && options.nativeEnter) {
                const target = window.document.activeElement || window.document.body;
                target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
                return Promise.resolve(true);
            }
            return Promise.resolve(null);
        },
    };
    Object.defineProperty(window.navigator, 'platform', { value: options.platform || 'MacIntel' });
    // jsdom does no layout, so report every element as visible and on screen.
    window.Element.prototype.getBoundingClientRect = () => ({ width: 10, height: 10, top: 10, left: 10 });
    if (options.webNotification) window.Notification = options.webNotification;
    // jsdom has no service workers; the script only needs the prototype to patch.
    window.ServiceWorkerRegistration = function ServiceWorkerRegistration() {};
    if (options.titlebarMode !== undefined) {
        window.__GM_TITLEBAR_MODE = options.titlebarMode;
    }
    if (options.darkMedia !== undefined) {
        const listeners = [];
        window.matchMedia = () => ({
            matches: !!options.darkMedia,
            addEventListener(type, fn) { if (type === 'change') listeners.push(fn); },
            removeEventListener() {},
        });
    }
    if (options.loadingSignedOutMs !== undefined) {
        window.__GM_LOADING_SIGNED_OUT_MS = options.loadingSignedOutMs;
    }
    if (options.title) window.document.title = options.title;
    for (const id of options.unread || []) setUnread(window, id, true);

    window.eval(
        SCRIPT
            .replace('__GM_NOTIFICATIONS_DEFAULT__', String(options.notifications !== false))
            .replace('__GM_KEEP_ALIVE_DEFAULT__', 'true')
    );

    return {
        window,
        document: window.document,
        calls,
        // Every recorded call to the given command, in order.
        sent(cmd) {
            return calls.filter((c) => c.cmd === cmd);
        },
        // Runs the script's own sync pass now, the way the Rust heartbeat does.
        sync() {
            window.__gmHeartbeat(false);
        },
        // Moves the page's clock forward without waiting.
        advanceClock(ms) {
            const realNow = window.Date.now;
            window.Date.now = () => realNow() + ms;
        },
        close() {
            window.close();
        },
    };
}

function setUnread(window, id, unread) {
    window.document.getElementById(id).setAttribute('data-e2e-is-unread', String(unread));
}

function count(page, cmd) {
    return page.sent(cmd).length;
}

function last(page, cmd) {
    const matching = page.sent(cmd);
    return matching.length ? matching[matching.length - 1].args : undefined;
}

function click(window, element, type = 'click') {
    const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, button: type === 'auxclick' ? 1 : 0 });
    element.dispatchEvent(event);
    return event;
}

function pressKey(window, key, modifiers = {}) {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers });
    window.document.dispatchEvent(event);
    return event;
}

// --- Unread badge ---

test('reports the unread count from the title and sidebar on load', (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    assert.deepEqual(last(page, 'set_tray_badge'), { count: 2 });
});

test('reports zero unread without scanning when the title has no count', (t) => {
    const page = loadPage();
    t.after(page.close);
    assert.deepEqual(last(page, 'set_tray_badge'), { count: 0 });
});

test('uses the lower of the title count and the unread sidebar rows', (t) => {
    const page = loadPage({ title: '(3) Messages', unread: ['alice'] });
    t.after(page.close);
    assert.deepEqual(last(page, 'set_tray_badge'), { count: 1 });
});

test('clears a stale title count once the sidebar shows everything read', (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['alice'] });
    t.after(page.close);
    setUnread(page.window, 'alice', false);
    page.sync();
    assert.deepEqual(last(page, 'set_tray_badge'), { count: 0 });
    assert.equal(page.document.title, 'Messages');
});

test('does not count a conversation whose latest message is the user\'s own reply', (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'carol'] });
    t.after(page.close);
    // Carol's snippet is "You: ok", so only Alice's row counts as unread.
    assert.deepEqual(last(page, 'set_tray_badge'), { count: 1 });
});

// --- Notifications ---

test('sends web notifications to the native bridge, keyed by tag', (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['alice'] });
    t.after(page.close);
    new page.window.Notification('Alice', { body: 'hello', tag: 'conv-1' });
    new page.window.Notification('Bob', { body: 'yo' });
    assert.deepEqual(page.sent('send_native_notification').map((c) => c.args), [
        { id: 'conv-1', title: 'Alice', body: 'hello', kind: 'message', canReply: true },
        { id: 'gm-conv-Bob', title: 'Bob', body: 'yo', kind: 'message', canReply: true },
    ]);
});

test('sends nothing when notifications are turned off', (t) => {
    const page = loadPage({ notifications: false });
    t.after(page.close);
    const n = new page.window.Notification('Alice', { body: 'hello' });
    n.close();
    assert.equal(count(page, 'send_native_notification'), 0);
    assert.equal(count(page, 'close_native_notification'), 0);
});

test('closes the native notification when the web app closes its own', (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['alice'] });
    t.after(page.close);
    const n = new page.window.Notification('Alice', { body: 'hello', tag: 'conv-1' });
    n.close();
    assert.deepEqual(last(page, 'close_native_notification'), { id: 'conv-1' });
});

test('a native click runs the web app\'s click handlers exactly once', (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['alice'] });
    t.after(page.close);
    const n = new page.window.Notification('Alice', { body: 'hello', tag: 'conv-1' });
    let onclick = 0;
    let listener = 0;
    n.onclick = () => { onclick++; };
    n.addEventListener('click', () => { listener++; });
    page.window.__gmNativeNotificationClicked('conv-1');
    page.window.__gmNativeNotificationClicked('conv-1');
    page.window.__gmNativeNotificationClicked('unknown-id');
    assert.deepEqual([onclick, listener], [1, 1]);
});

test('keeps a new notification through the grace period, then prunes it once its conversation is read', (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice'] });
    t.after(page.close);
    // Bob's row is still marked read: the notification arrived before the sidebar updated.
    new page.window.Notification('Bob', { body: 'yo' });
    page.sync();
    assert.equal(count(page, 'close_native_notification'), 0, 'closed during the grace period');
    page.advanceClock(6000);
    page.sync();
    assert.deepEqual(last(page, 'close_native_notification'), { id: 'gm-conv-Bob' });
});

test('never prunes a notification whose title matches no sidebar conversation', (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice'] });
    t.after(page.close);
    new page.window.Notification('Someone in a group', { body: 'hi' });
    page.advanceClock(60000);
    page.sync();
    assert.equal(count(page, 'close_native_notification'), 0);
});

test('keeps a notification whose conversation is still unread', (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['alice'] });
    t.after(page.close);
    new page.window.Notification('Alice', { body: 'hello' });
    page.advanceClock(60000);
    page.sync();
    assert.equal(count(page, 'close_native_notification'), 0);
});

test('clears native notifications once when unread drops to zero, not on every sync', (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['alice'] });
    t.after(page.close);
    new page.window.Notification('Alice', { body: 'hello' });
    const before = count(page, 'clear_native_notifications');
    setUnread(page.window, 'alice', false);
    page.document.title = 'Messages';
    page.sync();
    page.sync();
    page.sync();
    assert.equal(count(page, 'clear_native_notifications') - before, 1);
});

test('lists and filters active notifications for the service worker API', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['alice'] });
    t.after(page.close);
    const registration = page.window.ServiceWorkerRegistration;
    await registration.prototype.showNotification.call({}, 'Alice', { body: 'hello', tag: 'sw-1' });
    assert.deepEqual(last(page, 'send_native_notification').id, 'sw-1');
    assert.equal((await registration.prototype.getNotifications.call({}, { tag: 'sw-1' })).length, 1);
    assert.equal((await registration.prototype.getNotifications.call({}, { tag: 'other' })).length, 0);
});

test('on Windows, notifications go through the native bridge like other platforms', (t) => {
    // A page Notification class must not be used, even where one exists.
    let constructed = 0;
    class PageNotification {
        static permission = 'default';
        static requestPermission() { return Promise.resolve('denied'); }
        constructor() { constructed += 1; }
    }
    const page = loadPage({ platform: 'Win32', webNotification: PageNotification, title: '(1) Messages', unread: ['alice'] });
    t.after(page.close);
    assert.equal(page.window.Notification.permission, 'granted');
    const n = new page.window.Notification('Alice', { body: 'hello', tag: 'conv-1' });
    assert.equal(constructed, 0);
    assert.equal(last(page, 'send_native_notification').id, 'conv-1');
    n.close();
    assert.equal(last(page, 'close_native_notification').id, 'conv-1');
});

// --- Background animation frames ---

test('cancelAnimationFrame never cancels an unrelated timer', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const { window } = page;
    Object.defineProperty(window.document, 'hidden', { configurable: true, get: () => true });

    const fired = [];
    const cancelled = window.requestAnimationFrame(() => fired.push('cancelled frame'));
    const kept = window.requestAnimationFrame(() => fired.push('kept frame'));
    assert.ok(cancelled < 0 && kept < 0, 'background frames use negative ids');

    const timer = window.setTimeout(() => fired.push('timer'), 20);
    window.cancelAnimationFrame(timer); // a real frame id that happens to equal a timer id
    window.cancelAnimationFrame(cancelled);

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(fired.sort(), ['kept frame', 'timer']);
});

// --- Session takeover ---

function addUseHereBanner(document) {
    const banner = document.createElement('div');
    banner.id = 'banner';
    banner.innerHTML = '<p>Google Messages is open on another computer</p><button>Use here</button>';
    document.body.appendChild(banner);
    return banner;
}

test('yields the session when "open on another computer" appears, and resumes when it clears', (t) => {
    const page = loadPage();
    t.after(page.close);
    const banner = addUseHereBanner(page.document);
    page.sync();
    assert.deepEqual(last(page, 'set_session_yielded'), { yielded: true });
    assert.deepEqual(last(page, 'report_heartbeat'), { healthy: true, reason: 'other-session' });

    banner.remove();
    page.sync();
    assert.deepEqual(last(page, 'set_session_yielded'), { yielded: false });
});

test('the takeover prompt clicks "Use here" when the user accepts', (t) => {
    const page = loadPage();
    t.after(page.close);
    const banner = addUseHereBanner(page.document);
    let useHereClicks = 0;
    banner.querySelector('button').addEventListener('click', () => { useHereClicks++; });
    page.sync();

    page.window.__GM_SHOW_TAKEOVER_PROMPT();
    const modal = page.document.getElementById('gm-takeover-modal');
    assert.ok(modal, 'prompt is shown');
    const accept = [...modal.querySelectorAll('button')].find((b) => b.textContent === 'Move session here');
    click(page.window, accept);
    assert.equal(useHereClicks, 1);
    assert.equal(page.document.getElementById('gm-takeover-modal'), null);
});

test('an ordinary "Use here" button with no takeover text is ignored', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.body.insertAdjacentHTML('beforeend', '<div><button>Use here</button></div>');
    page.sync();
    assert.equal(count(page, 'set_session_yielded'), 0);
});

// --- Takeover prompt: shadow DOM, element types, wording ---

// Google's dialog copy has changed over time. Each variant below must be
// recognised as the takeover prompt when "Use here" sits next to it.
const TAKEOVER_WORDING = [
    ['another computer (v1.3 copy)', 'Google Messages is open on another computer'],
    ['more than one tab', 'Google Messages for web is open in more than one tab'],
    ['more than one window', 'Google Messages for web is open in more than one window'],
    ['more than one browser', 'Google Messages for web is open in more than one browser'],
    ['more than one tab or browser (current copy)', 'Google Messages for web is open in more than one tab or browser'],
    ['open in another', 'Google Messages is open in another place'],
    ['open elsewhere', 'Google Messages is open elsewhere'],
    ['active on another', 'Google Messages is active on another device'],
    ['move the session', 'Move the session to this app?'],
    ['this device', 'Google Messages is open on this device'],
];

for (const [name, copy] of TAKEOVER_WORDING) {
    test(`the takeover prompt is recognised by its "${name}" wording`, (t) => {
        const page = loadPage();
        t.after(page.close);
        page.document.body.insertAdjacentHTML('beforeend', `<div><p>${copy}</p><button>Use here</button></div>`);
        page.sync();
        assert.deepEqual(last(page, 'set_session_yielded'), { yielded: true });
    });
}

test('the takeover prompt is found inside an open shadow root', (t) => {
    const page = loadPage();
    t.after(page.close);
    const host = page.document.createElement('mws-takeover-prompt');
    page.document.body.appendChild(host);
    host.attachShadow({ mode: 'open' }).innerHTML =
        '<div><p>Google Messages for web is open in more than one tab or browser</p><button>Use here</button></div>';
    page.sync();
    assert.deepEqual(last(page, 'set_session_yielded'), { yielded: true });
});

test('"Move session here" clicks the Use here button inside a shadow root', (t) => {
    const page = loadPage();
    t.after(page.close);
    const host = page.document.createElement('mws-takeover-prompt');
    page.document.body.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<div><p>Google Messages for web is open in more than one tab or browser</p><button>Use here</button></div>';
    let clicks = 0;
    root.querySelector('button').addEventListener('click', () => { clicks++; });
    page.sync();
    page.window.__GM_SHOW_TAKEOVER_PROMPT();
    const accept = [...page.document.getElementById('gm-takeover-modal').querySelectorAll('button')]
        .find((b) => b.textContent === 'Move session here');
    click(page.window, accept);
    assert.equal(clicks, 1);
});

const TAKEOVER_ELEMENTS = [
    ['a link', '<a href="#">Use here</a>'],
    ['a role=link element', '<span role="link" tabindex="0">Use here</span>'],
    ['a tabindex element', '<div tabindex="0">Use here</div>'],
];

for (const [name, markup] of TAKEOVER_ELEMENTS) {
    test(`the takeover prompt is accepted as ${name}`, (t) => {
        const page = loadPage();
        t.after(page.close);
        page.document.body.insertAdjacentHTML('beforeend',
            `<div><p>Google Messages for web is open in more than one tab or browser</p>${markup}</div>`);
        page.sync();
        assert.deepEqual(last(page, 'set_session_yielded'), { yielded: true });
    });
}

test('"Use here" in an unrelated link context is not the takeover prompt', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.body.insertAdjacentHTML('beforeend', '<div><p>Choose a SIM card</p><a href="#">Use here</a></div>');
    page.sync();
    assert.equal(count(page, 'set_session_yielded'), 0);
});

test('the takeover wording must be within 10 ancestors of the button', (t) => {
    // The section holding the wording is the button's 10th ancestor here.
    // Nine wrapper divs inside it put it 10th; ten put it 11th.
    const nested = (levels, inner) => `${'<div>'.repeat(levels)}${inner}${'</div>'.repeat(levels)}`;
    const wording = '<p>Google Messages for web is open in more than one tab or browser</p>';
    const pageWith = (levels) => {
        const page = loadPage();
        t.after(page.close);
        page.document.body.insertAdjacentHTML('beforeend',
            `<section>${wording}${nested(levels, '<button>Use here</button>')}</section>`);
        page.sync();
        return page;
    };

    assert.deepEqual(last(pageWith(9), 'set_session_yielded'), { yielded: true }, 'wording 10th ancestor counts');
    assert.equal(count(pageWith(10), 'set_session_yielded'), 0, 'wording 11th ancestor does not');
});

test('takeover wording in a container over 1000 characters does not count', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.body.insertAdjacentHTML('beforeend',
        `<section><p>${'Lorem ipsum '.repeat(90)} Google Messages is open in another computer</p>` +
        '<div><button>Use here</button></div></section>');
    page.sync();
    assert.equal(count(page, 'set_session_yielded'), 0);
});

// --- Diagnostic dump (takeover-dump.json) ---

const NEAR_MISS_PAGE_HTML =
    '<div><p>Google Messages for web is open in more than one tab or browser</p><span class="cta">Use here</span></div>';

test('a near-miss "Use here" is dumped to takeover-dump.json, once per scan-window change', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.body.insertAdjacentHTML('beforeend', NEAR_MISS_PAGE_HTML);
    page.sync();
    assert.equal(count(page, 'set_session_yielded'), 0, 'a span is not a takeover prompt');

    assert.equal(count(page, 'write_takeover_dump'), 1);
    const dump = JSON.parse(last(page, 'write_takeover_dump').json);
    assert.equal(dump.frameUrl, 'https://messages.google.com/web/conversations');
    assert.equal(typeof dump.ts, 'string');
    assert.equal(dump.candidates.length, 1);
    const c = dump.candidates[0];
    assert.equal(c.tag, 'span');
    assert.equal(c.id, '');
    assert.equal(c.class, 'cta');
    assert.equal(c.text, 'Use here');
    assert.equal(c.ariaLabel, '');
    assert.deepEqual(c.inShadowRoot, [], 'light DOM has no host chain');
    assert.ok(c.ancestors.includes('div'), `ancestors: ${c.ancestors}`);
    assert.ok(c.outerHTML.includes('Use here'));
    assert.ok(c.outerHTML.length <= 1500);

    page.sync();
    assert.equal(count(page, 'write_takeover_dump'), 1, 'an unchanged scan is not rewritten');

    page.document.querySelector('.cta').textContent = 'Use here now';
    page.sync();
    assert.equal(count(page, 'write_takeover_dump'), 2, 'a changed scan is rewritten');
});

test('the dump records the shadow host chain of a near-miss', (t) => {
    const page = loadPage();
    t.after(page.close);
    const host = page.document.createElement('mws-takeover-prompt');
    page.document.body.appendChild(host);
    host.attachShadow({ mode: 'open' }).innerHTML =
        '<div><p>Google Messages for web is open in more than one tab or browser</p><span>Use here</span></div>';
    page.sync();
    const c = JSON.parse(last(page, 'write_takeover_dump').json).candidates[0];
    assert.deepEqual(c.inShadowRoot, ['mws-takeover-prompt']);
});

test('a detected takeover also rewrites the dump, with the accepted button listed', (t) => {
    const page = loadPage();
    t.after(page.close);
    addUseHereBanner(page.document);
    page.sync();
    assert.deepEqual(last(page, 'set_session_yielded'), { yielded: true });
    const dump = JSON.parse(last(page, 'write_takeover_dump').json);
    const button = dump.candidates.find((c) => c.tag === 'button');
    assert.ok(button, 'the accepted button is in the dump');
    assert.equal(button.text, 'Use here');
});

test('the dump never includes the text of messages', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.body.insertAdjacentHTML('beforeend',
        '<div><p>Google Messages for web is open in more than one tab or browser</p>' +
        '<span>Use here</span></div>');
    page.document.getElementById('alice').insertAdjacentHTML('beforeend', '<span>SECRET CHAT TEXT</span>');
    page.sync();
    assert.equal(last(page, 'write_takeover_dump').json.includes('SECRET CHAT TEXT'), false);
});

// --- Heartbeat ---

test('reports a healthy heartbeat on an idle page', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.sync();
    assert.deepEqual(last(page, 'report_heartbeat'), { healthy: true, reason: null });
});

test('reports a stalled connection when the reconnect banner is showing', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.body.insertAdjacentHTML('beforeend', '<div role="alert">Trying to reach your phone…</div>');
    page.sync();
    assert.deepEqual(last(page, 'report_heartbeat'), { healthy: false, reason: 'stalled-connection' });
});

test('never asks for a reload while the user is typing a message', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.body.insertAdjacentHTML('beforeend',
        '<div role="alert">Trying to reach your phone…</div><mw-message-compose><textarea>draft</textarea></mw-message-compose>');
    page.sync();
    assert.deepEqual(last(page, 'report_heartbeat'), { healthy: true, reason: 'user-busy' });
});

// --- Link routing ---

test('opens external links in the OS browser instead of the app window', (t) => {
    const page = loadPage();
    t.after(page.close);
    const event = click(page.window, page.document.getElementById('external'));
    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(last(page, 'open_external'), { url: 'https://example.com/page' });
});

test('window.open sends external URLs to the OS browser', (t) => {
    const page = loadPage();
    t.after(page.close);
    assert.equal(page.window.open('https://example.org/x'), null);
    assert.deepEqual(last(page, 'open_external'), { url: 'https://example.org/x' });
});

test('ignores non-http links', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.body.insertAdjacentHTML('beforeend', '<a id="mail" href="mailto:a@example.com" target="_blank">mail</a>');
    click(page.window, page.document.getElementById('mail'));
    assert.equal(count(page, 'open_external'), 0);
});

// --- Keyboard shortcuts ---

test('on Windows and Linux, Ctrl shortcuts open settings and zoom', (t) => {
    const page = loadPage({ platform: 'Win32' });
    t.after(page.close);
    pressKey(page.window, ',', { ctrlKey: true });
    pressKey(page.window, '=', { ctrlKey: true });
    pressKey(page.window, '-', { ctrlKey: true });
    pressKey(page.window, '0', { ctrlKey: true });
    assert.equal(count(page, 'open_settings'), 1);
    assert.deepEqual(page.sent('adjust_zoom').map((c) => c.args.action), ['in', 'out', 'reset']);
});

test('on macOS, settings and zoom shortcuts are left to the native menu', (t) => {
    const page = loadPage({ platform: 'MacIntel' });
    t.after(page.close);
    pressKey(page.window, ',', { metaKey: true });
    pressKey(page.window, '=', { metaKey: true });
    assert.equal(count(page, 'open_settings'), 0);
    assert.equal(count(page, 'adjust_zoom'), 0);
});

// --- Page chrome ---

test('adds the settings gear next to the account avatar and opens settings on click', (t) => {
    const page = loadPage();
    t.after(page.close);
    const gear = page.document.getElementById('gm-app-settings');
    assert.ok(gear, 'gear exists');
    assert.equal(gear.nextElementSibling.id, 'avatar');
    click(page.window, gear);
    assert.equal(count(page, 'open_settings'), 1);
});

test('when signed out, the settings gear sits beside the Sign in button', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const { document } = page;
    // Swap the signed-in corner for the signed-out one, as the welcome page has.
    document.getElementById('gm-app-settings').remove();
    document.getElementById('avatar').remove();
    const switcher = document.createElement('mw-ogbaccountswitcher');
    switcher.innerHTML = '<button id="signin" class="sign-in">Sign in</button>';
    document.body.prepend(switcher);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const gear = document.getElementById('gm-app-settings');
    assert.ok(gear, 'gear exists');
    assert.equal(gear.nextElementSibling.id, 'signin');
});

test('reports passkeys as unavailable', async (t) => {
    const page = loadPage();
    t.after(page.close);
    assert.equal(page.window.PublicKeyCredential, undefined);
});

// --- Quick reply / mark as read from a notification ---

// Adds a message box and send button that behave like the real ones: sending
// records the text against whichever conversation is open and empties the box.
// Clicking a sidebar row "opens" it by marking it selected.
function addConversationUi(page, { sendWorks = true, enterSends = false, hasButton = true } = {}) {
    const { document, window } = page;
    const sentMessages = [];
    for (const row of document.querySelectorAll('mws-conversation-list-item')) {
        row.addEventListener('click', () => {
            for (const other of document.querySelectorAll('mws-conversation-list-item')) other.classList.remove('selected');
            row.classList.add('selected');
        });
    }
    document.body.insertAdjacentHTML('beforeend',
        '<mws-message-compose><textarea placeholder="Text message"></textarea>' +
        '<mws-message-send-button><button data-e2e-send-text-button>Send</button></mws-message-send-button></mws-message-compose>');
    const box = document.querySelector('mws-message-compose textarea');
    document.querySelector('[data-e2e-send-text-button]').addEventListener('click', () => {
        if (!sendWorks) return;
        const open = document.querySelector('mws-conversation-list-item.selected [data-e2e-conversation-name]');
        sentMessages.push({ to: open ? open.textContent : null, text: box.value });
        box.value = '';
    });
    const record = () => {
        const open = document.querySelector('mws-conversation-list-item.selected [data-e2e-conversation-name]');
        sentMessages.push({ to: open ? open.textContent : null, text: box.value });
        box.value = '';
    };
    box.addEventListener('keydown', (event) => {
        if (enterSends && event.key === 'Enter' && box.value) record();
    });
    if (!hasButton) document.querySelector('mws-message-send-button').remove();
    return { box, sentMessages, window };
}

test('a reply from a notification is sent to that conversation', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    const ui = addConversationUi(page);
    const sent = await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'reply', '  on my way  ');
    assert.equal(sent, true);
    assert.deepEqual(ui.sentMessages, [{ to: 'Bob', text: 'on my way' }]);
    assert.equal(count(page, 'focus_main_window'), 0, 'window stays hidden on success');
});

test('a reply switches away from a different open conversation first', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    const ui = addConversationUi(page);
    click(page.window, page.document.getElementById('alice'));
    await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'reply', 'hi');
    assert.deepEqual(ui.sentMessages, [{ to: 'Bob', text: 'hi' }]);
});

test('a reply is not sent when two conversations share the name', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    page.document.getElementById('alice').querySelector('[data-e2e-conversation-name]').textContent = 'Bob';
    const ui = addConversationUi(page);
    const sent = await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'reply', 'hi');
    assert.equal(sent, false);
    assert.deepEqual(ui.sentMessages, []);
    assert.equal(ui.box.value, '');
    assert.equal(count(page, 'focus_main_window'), 1, 'window is shown so the user can reply by hand');
    assert.equal(last(page, 'send_native_notification').title, 'Reply not sent');
});

test('a reply is not sent when the conversation is not in the sidebar', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const ui = addConversationUi(page);
    assert.equal(await page.window.__gmNotificationAction('x', 'Nobody', 'reply', 'hi'), false);
    assert.deepEqual(ui.sentMessages, []);
});

test('a reply never overwrites or sends a draft already in the message box', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    const ui = addConversationUi(page);
    ui.box.value = 'half-written draft';
    assert.equal(await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'reply', 'hi'), false);
    assert.deepEqual(ui.sentMessages, []);
    assert.equal(ui.box.value, 'half-written draft');
});

test('if sending does not go through, the text stays as a draft and the window is shown', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    const ui = addConversationUi(page, { sendWorks: false });
    assert.equal(await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'reply', 'hi'), false);
    assert.equal(ui.box.value, 'hi');
    assert.equal(count(page, 'focus_main_window'), 1);
});

test('a reply falls back to the Enter key when clicking Send does nothing', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    const ui = addConversationUi(page, { sendWorks: false, enterSends: true });
    assert.equal(await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'reply', 'hi'), true);
    assert.deepEqual(ui.sentMessages, [{ to: 'Bob', text: 'hi' }]);
    assert.equal(count(page, 'focus_main_window'), 0);
});

test('a reply is sent with a real Return key press where the app supports it', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'], nativeEnter: true });
    t.after(page.close);
    const ui = addConversationUi(page, { enterSends: true });
    assert.equal(await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'reply', 'hi'), true);
    assert.deepEqual(ui.sentMessages, [{ to: 'Bob', text: 'hi' }]);
    assert.equal(count(page, 'press_enter_key'), 1);
    assert.equal(count(page, 'focus_main_window'), 0);
});

test('a reply is sent with the Enter key when there is no Send button', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    const ui = addConversationUi(page, { hasButton: false, enterSends: true });
    assert.equal(await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'reply', 'hi'), true);
    assert.deepEqual(ui.sentMessages, [{ to: 'Bob', text: 'hi' }]);
});

test('a reply is sent once when both the Send button and Enter work', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    const ui = addConversationUi(page, { enterSends: true });
    assert.equal(await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'reply', 'hi'), true);
    assert.deepEqual(ui.sentMessages, [{ to: 'Bob', text: 'hi' }]);
});

test('mark as read opens the conversation without sending anything', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    const ui = addConversationUi(page);
    assert.equal(await page.window.__gmNotificationAction('gm-conv-Bob', 'Bob', 'read', ''), true);
    assert.ok(page.document.getElementById('bob').classList.contains('selected'));
    assert.deepEqual(ui.sentMessages, []);
});

test('reply buttons are only offered when the title matches exactly one conversation', (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    new page.window.Notification('Bob', { body: 'yo' });
    assert.equal(last(page, 'send_native_notification').canReply, true);
    new page.window.Notification('Someone in a group', { body: 'hi' });
    assert.equal(last(page, 'send_native_notification').canReply, false);
});

// --- Tray popover ---

test('the popover gets the recent conversations in sidebar order, including the user\'s own last messages', (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    page.sync();
    assert.deepEqual(last(page, 'set_recent_conversations'), {
        conversations: [
            { title: 'Alice', snippet: 'hello', photo: '', time: '', unread: false, canReply: true, href: '' },
            { title: 'Bob', snippet: 'yo', photo: '', time: '', unread: true, canReply: true, href: '' },
            { title: 'Carol', snippet: 'You: ok', photo: '', time: '', unread: false, canReply: true, href: '' },
        ],
    });
});

test('the popover list is only sent again when it changes', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.sync();
    const before = count(page, 'set_recent_conversations');
    assert.ok(before >= 1);
    page.sync();
    assert.equal(count(page, 'set_recent_conversations'), before, 'unchanged list is not resent');
    page.document.querySelector('#bob mws-conversation-snippet').textContent = 'You: sure';
    page.sync();
    assert.equal(count(page, 'set_recent_conversations'), before + 1);
    assert.deepEqual(last(page, 'set_recent_conversations').conversations.map((c) => c.snippet),
        ['hello', 'You: sure', 'You: ok']);
});

test('the popover does not offer a reply when two conversations share a name', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.querySelector('#carol [data-e2e-conversation-name]').textContent = 'Alice';
    page.sync();
    const alice = last(page, 'set_recent_conversations').conversations.filter((c) => c.title === 'Alice');
    assert.equal(alice.length, 2);
    assert.ok(alice.every((c) => c.canReply === false));
});

test('the popover offers a reply on same-name rows that carry distinct links', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.querySelector('#carol [data-e2e-conversation-name]').textContent = 'Alice';
    addConversationLinks(page);
    page.sync();
    const alice = last(page, 'set_recent_conversations').conversations.filter((c) => c.title === 'Alice');
    assert.deepEqual(alice.map((c) => c.href), ['/web/conversations/alice', '/web/conversations/carol']);
    assert.ok(alice.every((c) => c.canReply === true), 'each row is identified by its own link');
});

test('a popover reply resolves by href when two conversations share a title', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'carol'] });
    t.after(page.close);
    page.document.querySelector('#carol [data-e2e-conversation-name]').textContent = 'Alice';
    addConversationLinks(page);
    addConversationUi(page);
    const sent = await page.window.__gmPopoverAction('Alice', 'reply', 'see you', '/web/conversations/carol');
    assert.equal(sent, true);
    assert.equal(selectedId(page), 'carol', 'the href-matched conversation received the reply');
});

test('a reply from the popover is sent and its outcome reported back', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const ui = addConversationUi(page);
    const sent = await page.window.__gmPopoverAction('Bob', 'reply', 'be there soon');
    assert.equal(sent, true);
    assert.deepEqual(ui.sentMessages, [{ to: 'Bob', text: 'be there soon' }]);
    assert.deepEqual(last(page, 'popover_action_done'), { title: 'Bob', action: 'reply', ok: true });
});

test('opening a conversation from the popover selects it in the page', async (t) => {
    const page = loadPage();
    t.after(page.close);
    addConversationUi(page);
    const opened = await page.window.__gmPopoverAction('Alice', 'open', '');
    assert.equal(opened, true);
    assert.ok(page.document.getElementById('alice').classList.contains('selected'));
    assert.deepEqual(last(page, 'popover_action_done'), { title: 'Alice', action: 'open', ok: true });
});

test('opening one of two identically named conversations by href selects the matching row', async (t) => {
    const html = '<!DOCTYPE html><html><head><title>Messages</title></head><body>' +
        '<mws-conversations-list>' +
        '<mws-conversation-list-item id="sam1" data-e2e-is-unread="false">' +
        '<a href="/web/conversations/1"><span data-e2e-conversation-name>Sam</span></a>' +
        '</mws-conversation-list-item>' +
        '<mws-conversation-list-item id="sam2" data-e2e-is-unread="false">' +
        '<a href="/web/conversations/2"><span data-e2e-conversation-name>Sam</span></a>' +
        '</mws-conversation-list-item>' +
        '</mws-conversations-list></body></html>';
    const page = loadPage({ html });
    t.after(page.close);
    for (const a of page.document.querySelectorAll('a')) {
        a.addEventListener('click', (e) => e.preventDefault());
    }
    addConversationUi(page);
    const opened = await page.window.__gmPopoverAction('Sam', 'open', '', '/web/conversations/2');
    assert.equal(opened, true);
    assert.equal(page.document.getElementById('sam1').classList.contains('selected'), false);
    assert.ok(page.document.getElementById('sam2').classList.contains('selected'));
    assert.deepEqual(last(page, 'popover_action_done'), {
        title: 'Sam',
        action: 'open',
        ok: true,
        href: '/web/conversations/2',
    });
});

test('a popover action for an unknown conversation reports failure', async (t) => {
    const page = loadPage();
    t.after(page.close);
    addConversationUi(page);
    const sent = await page.window.__gmPopoverAction('Nobody', 'reply', 'hello?');
    assert.equal(sent, false);
    assert.deepEqual(last(page, 'popover_action_done'), { title: 'Nobody', action: 'reply', ok: false });
});

// --- Connection state for the popover ---

test('the popover is told the page is connected, once', (t) => {
    const page = loadPage();
    t.after(page.close);
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'connected' });
    page.sync();
    assert.equal(count(page, 'set_connection_state'), 1);
});

test('the popover is told when Messages is open on another computer, and "Use here" moves it back', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const banner = addUseHereBanner(page.document);
    let clicks = 0;
    // The page drops the banner once it takes over.
    banner.querySelector('button').addEventListener('click', () => { clicks++; banner.remove(); });
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'elsewhere' });

    const moved = await page.window.__gmPopoverAction('', 'use_here', '');
    assert.equal(moved, true);
    assert.equal(clicks, 1);
    assert.deepEqual(last(page, 'popover_action_done'), { title: '', action: 'use_here', ok: true });
    assert.deepEqual(last(page, 'set_session_yielded'), { yielded: false });
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'connected' });
});

test('"Use here" from the popover fails when the page offers no such button', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const moved = await page.window.__gmPopoverAction('', 'use_here', '');
    assert.equal(moved, false);
    assert.deepEqual(last(page, 'popover_action_done'), { title: '', action: 'use_here', ok: false });
});

test('the popover is told when the computer is offline or the phone is unreachable', (t) => {
    const page = loadPage();
    t.after(page.close);
    const banner = page.document.createElement('mws-connection-banner');
    banner.textContent = 'Trying to reach your phone…';
    page.document.body.appendChild(banner);
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'phone' });
    Object.defineProperty(page.window.navigator, 'onLine', { value: false, configurable: true });
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'offline' });
});

test('the popover is told Messages is still loading until its main UI appears', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.querySelector('mws-conversations-list').remove();
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' });
});

test('only the top-level frame reports the connection state', (t) => {
    // The script runs in every frame; a subframe showing a conversation list
    // must not report "connected" over the top frame's "elsewhere", since Rust
    // keeps one state for the whole page.
    const page = loadPage();
    t.after(page.close);
    const before = count(page, 'set_connection_state');
    const frame = page.document.createElement('iframe');
    page.document.body.appendChild(frame);
    const sub = frame.contentWindow;
    sub.__TAURI_INTERNALS__ = page.window.__TAURI_INTERNALS__;
    sub.Element.prototype.getBoundingClientRect = page.window.Element.prototype.getBoundingClientRect;
    sub.document.body.innerHTML = page.document.body.innerHTML;
    sub.eval(SCRIPT.replace('__GM_NOTIFICATIONS_DEFAULT__', 'true').replace('__GM_KEEP_ALIVE_DEFAULT__', 'true'));
    assert.equal(sub.__gmHeartbeat, undefined, 'the subframe installs no heartbeat');
    assert.equal(count(page, 'set_connection_state'), before);
    assert.equal(count(page, 'set_session_yielded'), 0);
});

// --- Contact photos for the popover ---

function addPhoto(page, rowId, src, inside) {
    const img = page.document.createElement('img');
    img.src = src;
    (inside ? page.document.querySelector('#' + rowId + ' ' + inside) : page.document.getElementById(rowId)).appendChild(img);
}

function photoOf(page, title) {
    return last(page, 'set_recent_conversations').conversations.find((c) => c.title === title).photo;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// Waits until `check()` is truthy (photos load through async reads whose
// timing varies), failing after a second.
async function waitFor(check) {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
}

test('the popover gets contact photos from the sidebar, and none for rows without one', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const photo = 'data:image/png;base64,iVBORw0KGgo=';
    addPhoto(page, 'alice', photo);
    page.sync();
    await tick();
    assert.equal(photoOf(page, 'Alice'), photo);
    assert.equal(photoOf(page, 'Bob'), '');
});

test('photos the popover cannot load itself are read into small data URLs', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const fetched = [];
    page.window.fetch = (url) => {
        fetched.push(url);
        return Promise.resolve({ ok: true, blob: () => Promise.resolve(new page.window.Blob(['x'], { type: 'image/png' })) });
    };
    addPhoto(page, 'bob', 'blob:https://messages.google.com/1234');
    page.sync();
    await waitFor(() => photoOf(page, 'Bob'));
    assert.deepEqual(fetched, ['blob:https://messages.google.com/1234']);
    assert.equal(photoOf(page, 'Bob'), 'data:image/png;base64,eA==');
    page.sync();
    assert.equal(fetched.length, 1, 'each photo is read once');
});

test('an https photo that cannot be read is passed on as its URL; images in the snippet are not photos', async (t) => {
    const page = loadPage();
    t.after(page.close);
    page.window.fetch = () => Promise.reject(new TypeError('CORS'));
    addPhoto(page, 'carol', 'https://lh3.googleusercontent.com/a/carol=s64');
    addPhoto(page, 'bob', 'https://example.com/sticker.png', 'mws-conversation-snippet');
    page.sync();
    await waitFor(() => photoOf(page, 'Carol'));
    assert.equal(photoOf(page, 'Carol'), 'https://lh3.googleusercontent.com/a/carol=s64');
    assert.equal(photoOf(page, 'Bob'), '');
});

// Adds Messages' canvas avatar to a row. jsdom can't draw, so the canvas
// reports `alpha` at its centre and returns `url` (or throws, if tainted).
function addCanvasAvatar(page, rowId, { alpha = 255, url = 'data:image/png;base64,Y2FudmFz', tainted = false } = {}) {
    const container = page.document.createElement('div');
    container.className = 'avatar-container';
    container.innerHTML = '<mws-avatar class="avatar"><canvas class="canvas-avatar" width="80" height="80"></canvas></mws-avatar>';
    page.document.getElementById(rowId).prepend(container);
    const canvas = container.querySelector('canvas');
    canvas.getContext = () => ({ getImageData: () => ({ data: [0, 0, 0, alpha] }) });
    canvas.toDataURL = () => {
        if (tainted) throw new page.window.DOMException('Tainted canvases may not be exported.', 'SecurityError');
        return url;
    };
    return canvas;
}

test('the popover gets the avatar Messages draws on its canvas, once it is drawn', (t) => {
    const page = loadPage();
    t.after(page.close);
    const canvas = addCanvasAvatar(page, 'alice', { alpha: 0 });
    page.sync();
    assert.equal(photoOf(page, 'Alice'), '', 'not drawn yet');
    canvas.getContext = () => ({ getImageData: () => ({ data: [0, 0, 0, 255] }) });
    page.sync();
    assert.equal(photoOf(page, 'Alice'), 'data:image/png;base64,Y2FudmFz');
});

test('an unreadable canvas avatar is left out', (t) => {
    const page = loadPage();
    t.after(page.close);
    addCanvasAvatar(page, 'bob', { tainted: true });
    page.sync();
    assert.equal(photoOf(page, 'Bob'), '');
});

test('the popover hears "loading" until the conversations show, and gets the list first', (t) => {
    const page = loadPage();
    t.after(page.close);
    const list = page.document.querySelector('mws-conversations-list');
    const rows = [...list.children];
    rows.forEach((row) => row.remove());
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' });
    rows.forEach((row) => list.appendChild(row));
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'connected' });
    const order = page.calls.map((c) => c.cmd).filter((cmd) => cmd === 'set_recent_conversations' || cmd === 'set_connection_state');
    assert.deepEqual(order.slice(-2), ['set_recent_conversations', 'set_connection_state']);
    assert.equal(last(page, 'set_recent_conversations').conversations.length, 3);
});

test('with no conversations at all, the popover hears "connected" after a grace period', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.querySelectorAll('mws-conversation-list-item').forEach((row) => row.remove());
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' });
    page.advanceClock(6000);
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'connected' });
});

test('the popover gets only the form of a timestamp the page shows', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.getElementById('alice').insertAdjacentHTML('beforeend',
        '<mws-relative-timestamp><div aria-label="Saturday">' +
        '<span class="full">Saturday</span><span class="short" style="display:none">Sat</span>' +
        '</div></mws-relative-timestamp>');
    page.document.getElementById('bob').insertAdjacentHTML('beforeend',
        '<mws-relative-timestamp><div aria-label="8 min ago"> 8 min </div></mws-relative-timestamp>');
    page.sync();
    const time = (title) => last(page, 'set_recent_conversations').conversations.find((c) => c.title === title).time;
    assert.equal(time('Alice'), 'Saturday');
    assert.equal(time('Bob'), '8 min');
});

test('timestamp text kept for screen readers, or a long form beside its short one, is left out', (t) => {
    const page = loadPage();
    t.after(page.close);
    page.document.getElementById('alice').insertAdjacentHTML('beforeend',
        '<mws-relative-timestamp><span class="cdk-visually-hidden">Saturday</span>' +
        '<div aria-hidden="true">Sat</div></mws-relative-timestamp>');
    page.document.getElementById('bob').insertAdjacentHTML('beforeend',
        '<mws-relative-timestamp><span style="position:absolute;width:1px;height:1px;clip:rect(0 0 0 0)">Friday</span>' +
        '<span>Fri</span></mws-relative-timestamp>');
    page.document.getElementById('carol').insertAdjacentHTML('beforeend',
        '<mws-relative-timestamp><span>Saturday</span><span>Sat</span></mws-relative-timestamp>');
    page.sync();
    const time = (title) => last(page, 'set_recent_conversations').conversations.find((c) => c.title === title).time;
    assert.equal(time('Alice'), 'Sat');
    assert.equal(time('Bob'), 'Fri');
    assert.equal(time('Carol'), 'Sat');
});


// --- Drag cursor feedback ---

// Dispatches a dragover on the page body carrying a stand-in dataTransfer
// (jsdom has no DataTransfer or DragEvent). Records what the page's own
// bubble-phase listener saw, so the test can check the event reached it.
function dragOver(window, types) {
    const dataTransfer = { types, dropEffect: 'none' };
    const event = new window.Event('dragover', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    let pageSaw = null;
    const pageListener = (e) => { pageSaw = { dropEffect: e.dataTransfer.dropEffect }; };
    window.document.body.addEventListener('dragover', pageListener);
    window.document.body.dispatchEvent(event);
    window.document.body.removeEventListener('dragover', pageListener);
    return { event, dataTransfer, pageSaw };
}

test('a file drag over the page asks for the copy cursor', (t) => {
    const page = loadPage();
    t.after(() => page.close());
    const { dataTransfer, pageSaw } = dragOver(page.window, ['Files']);
    assert.equal(dataTransfer.dropEffect, 'copy');
    // Set in the capture phase, so the page's own handler already sees it.
    assert.deepEqual(pageSaw, { dropEffect: 'copy' });
});

test('a text drag over the page is left alone', (t) => {
    const page = loadPage();
    t.after(() => page.close());
    assert.equal(dragOver(page.window, ['text/plain']).dataTransfer.dropEffect, 'none');
});

test('the drag cursor listener never cancels or stops the drag', (t) => {
    const page = loadPage();
    t.after(() => page.close());
    const { event, pageSaw } = dragOver(page.window, ['Files', 'text/uri-list']);
    assert.equal(event.defaultPrevented, false);
    // Reached the page's own listener, so propagation was not stopped.
    assert.notEqual(pageSaw, null);
});


// --- Mark read from the tray popover ---
// Messages marks a conversation read when it is opened; its sidebar rows also
// have an options menu ("⋮"), which on some builds offers "Mark as read". The
// script tries that menu first, since it leaves the open conversation alone,
// and otherwise opens the conversation and goes back to the one that was open.

// Gives each sidebar row the options menu, as Messages renders it: a
// `button.menu-button` in the row that opens a menu of `role="menuitem"`
// buttons in an overlay. "Mark as read" flips the row's unread attribute (and
// is only offered when `markReadItem` is true, as on builds that have it);
// `markUnreadItem` renders "Mark as unread" instead — the menu of a
// conversation Messages already holds as read, its sidebar row stale — and
// `onMenuOpen` runs as the menu opens, standing in for the state refresh that
// click pulls. "Delete" removes the row, so a wrong click would show up in
// the assertions. Escape closes the menu. Returns the ids of the rows whose
// menu was opened.
function addRowMenus(page, { markReadItem = true, markUnreadItem = false, onMarkRead = null, onMenuOpen = null } = {}) {
    const { document } = page;
    const opened = [];
    for (const row of document.querySelectorAll('mws-conversation-list-item')) {
        const btn = document.createElement('button');
        btn.className = 'menu-button';
        btn.setAttribute('aria-label', 'Conversation options');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            opened.push(row.id);
            const overlay = document.createElement('div');
            overlay.className = 'cdk-overlay-container';
            overlay.innerHTML = '<div role="menu">' +
                '<button role="menuitem">Archive</button>' +
                (markReadItem
                    ? '<button role="menuitem"> Mark as read </button>'
                    : (markUnreadItem ? '<button role="menuitem">Mark as unread</button>' : '')) +
                '<button role="menuitem">Delete</button></div>';
            document.body.appendChild(overlay);
            if (onMenuOpen) onMenuOpen(row.id);
            const close = () => overlay.remove();
            overlay.querySelectorAll('[role="menuitem"]').forEach((item) => {
                item.addEventListener('click', () => {
                    const label = item.textContent.trim();
                    if (label === 'Mark as read') {
                        setUnread(page.window, row.id, false);
                        if (onMarkRead) onMarkRead(row.id);
                    }
                    if (label === 'Delete') row.remove();
                    close();
                });
            });
            document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') close(); }, { once: true });
        });
        row.appendChild(btn);
    }
    return { opened };
}

// Gives each row Messages' link, so that opening one changes the address (the
// way the page does, with pushState) and going back in history re-selects the
// row for that address, or none for the bare list. Opening a row marks it read.
function addConversationLinks(page) {
    const { document, window } = page;
    const rows = [...document.querySelectorAll('mws-conversation-list-item')];
    const opens = [];
    const select = (path) => {
        for (const row of rows) {
            const link = row.querySelector('a');
            row.classList.toggle('selected', link.getAttribute('href') === path);
        }
    };
    for (const row of rows) {
        const link = document.createElement('a');
        link.href = '/web/conversations/' + row.id;
        link.textContent = 'open';
        link.addEventListener('click', (e) => {
            e.preventDefault();
            opens.push(row.id);
            window.history.pushState(null, '', link.getAttribute('href'));
            select(link.getAttribute('href'));
            setUnread(window, row.id, false);
        });
        row.appendChild(link);
    }
    window.addEventListener('popstate', () => select(window.location.pathname));
    return { opens };
}

// Rows without links: clicking one selects it, which is how the page shows it
// open, and marks it read.
function addOpenMarksRead(page) {
    const opens = [];
    for (const row of page.document.querySelectorAll('mws-conversation-list-item')) {
        row.addEventListener('click', () => {
            opens.push(row.id);
            setUnread(page.window, row.id, false);
        });
    }
    return { opens };
}

function selectedId(page) {
    const row = page.document.querySelector('mws-conversation-list-item.selected');
    return row ? row.id : null;
}

test('the popover marks one conversation read through the row menu, leaving the open conversation alone', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    addConversationUi(page);
    const menus = addRowMenus(page);
    click(page.window, page.document.getElementById('alice'));
    new page.window.Notification('Bob', { body: 'yo' });

    const ok = await page.window.__gmPopoverAction('Bob', 'mark_read', '');
    assert.equal(ok, true);
    assert.deepEqual(menus.opened, ['bob'], 'only Bob\'s menu was opened');
    assert.equal(page.document.getElementById('bob').getAttribute('data-e2e-is-unread'), 'false');
    assert.equal(selectedId(page), 'alice', 'the open conversation did not change');
    assert.equal(page.document.getElementById('carol') !== null, true, 'no row was deleted');
    assert.equal(page.document.querySelector('[role="menu"]'), null, 'the menu is closed');
    assert.deepEqual(last(page, 'popover_action_done'), { title: 'Bob', action: 'mark_read', ok: true, detail: 'Marked as read', resolved: 'title' });
    assert.deepEqual(last(page, 'close_native_notification'), { id: 'gm-conv-Bob' }, 'its notification is dismissed');
});

test('when the row menu has no "Mark as read", the conversation is opened and the previous one restored', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    addConversationUi(page);
    const opened = addOpenMarksRead(page);
    const menus = addRowMenus(page, { markReadItem: false });
    click(page.window, page.document.getElementById('alice'));
    opened.opens.length = 0;

    const ok = await page.window.__gmPopoverAction('Bob', 'mark_read', '');
    assert.equal(ok, true);
    assert.deepEqual(menus.opened, ['bob']);
    assert.equal(page.document.querySelector('[role="menu"]'), null, 'the useless menu was closed');
    assert.deepEqual(opened.opens, ['bob', 'alice'], 'Bob was opened, then Alice again');
    assert.equal(page.document.getElementById('bob').getAttribute('data-e2e-is-unread'), 'false');
    assert.equal(selectedId(page), 'alice');
    assert.deepEqual(last(page, 'popover_action_done'), { title: 'Bob', action: 'mark_read', ok: true, detail: 'Marked as read', resolved: 'title' });
});

test('a conversation that is already read is left alone', async (t) => {
    const page = loadPage();
    t.after(page.close);
    addConversationUi(page);
    const opened = addOpenMarksRead(page);
    const menus = addRowMenus(page);
    const ok = await page.window.__gmPopoverAction('Alice', 'mark_read', '');
    assert.equal(ok, true);
    assert.deepEqual(menus.opened, []);
    assert.deepEqual(opened.opens, []);
    assert.deepEqual(last(page, 'popover_action_done'), { title: 'Alice', action: 'mark_read', ok: true, detail: 'Already read', resolved: 'title' });
});

test('a stale unread row whose menu offers "Mark as unread" is read once the menu pulls the state, without latching the menu', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    addConversationUi(page);
    const opened = addOpenMarksRead(page);
    click(page.window, page.document.getElementById('alice'));
    opened.opens.length = 0;
    // Messages already holds Bob as read (it was read on the phone); the
    // sidebar row is stale. Opening the menu is what refreshes it.
    const menus = addRowMenus(page, {
        markReadItem: false,
        markUnreadItem: true,
        onMenuOpen(id) { setUnread(page.window, id, false); },
    });

    assert.equal(await page.window.__gmPopoverAction('Bob', 'mark_read', ''), true);
    assert.deepEqual(menus.opened, ['bob']);
    assert.deepEqual(opened.opens, [], 'nothing was opened');
    assert.equal(page.document.getElementById('bob').getAttribute('data-e2e-is-unread'), 'false');
    assert.equal(selectedId(page), 'alice');
    assert.deepEqual(last(page, 'popover_action_done'), { title: 'Bob', action: 'mark_read', ok: true, detail: 'Marked as read', resolved: 'title' });

    // That menu did not count as lacking the item: another unread row still
    // goes through its own menu.
    setUnread(page.window, 'alice', true);
    assert.equal(await page.window.__gmPopoverAction('Alice', 'mark_read', ''), true);
    assert.deepEqual(menus.opened, ['bob', 'alice']);
});

test('an unread conversation the window already shows is stepped away from and opened again to mark it read', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const links = addConversationLinks(page);
    addRowMenus(page, { markReadItem: false });
    // The window is on Alice when a message arrives while it is hidden: the
    // page still shows Alice, while her row is unread (and her row menu, as
    // the page holds her open conversation as read, offers "Mark as unread").
    click(page.window, page.document.querySelector('#alice a'));
    setUnread(page.window, 'alice', true);
    links.opens.length = 0;

    assert.equal(await page.window.__gmPopoverAction('Alice', 'mark_read', ''), true);
    assert.deepEqual(links.opens, ['bob', 'alice'], 'stepped to a read conversation, then opened Alice again');
    assert.equal(page.window.location.pathname, '/web/conversations/alice');
    assert.equal(selectedId(page), 'alice');
    assert.equal(page.document.getElementById('alice').getAttribute('data-e2e-is-unread'), 'false');
    assert.deepEqual(last(page, 'popover_action_done'), { title: 'Alice', action: 'mark_read', ok: true, detail: 'Marked as read', resolved: 'title' });
});

test('mark read refuses a title shared by two conversations, and an unknown one', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'carol'] });
    t.after(page.close);
    page.document.querySelector('#carol [data-e2e-conversation-name]').textContent = 'Alice';
    page.document.querySelector('#carol mws-conversation-snippet').textContent = 'hi';
    addConversationUi(page);
    const menus = addRowMenus(page);
    assert.equal(await page.window.__gmPopoverAction('Alice', 'mark_read', ''), false);
    assert.deepEqual(menus.opened, []);
    assert.equal(selectedId(page), null);
    assert.match(last(page, 'popover_action_done').detail, /More than one conversation/);
    assert.equal(last(page, 'popover_action_done').resolved, 'refused');
    assert.equal(await page.window.__gmPopoverAction('Nobody', 'mark_read', ''), false);
    assert.equal(last(page, 'popover_action_done').detail, 'Conversation not found');
    assert.equal(last(page, 'popover_action_done').resolved, 'refused');
});

test('mark all read marks only the unread rows, through their menus, and says how many', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    addConversationUi(page);
    const opened = addOpenMarksRead(page);
    const menus = addRowMenus(page);
    new page.window.Notification('Alice', { body: 'hello' });

    const ok = await page.window.__gmPopoverAction('', 'mark_all_read', '');
    assert.equal(ok, true);
    assert.deepEqual(menus.opened, ['alice', 'bob'], 'Carol (read) was not touched');
    assert.deepEqual(opened.opens, [], 'nothing was opened');
    assert.equal(selectedId(page), null);
    assert.equal(page.document.getElementById('alice').getAttribute('data-e2e-is-unread'), 'false');
    assert.equal(page.document.getElementById('bob').getAttribute('data-e2e-is-unread'), 'false');
    assert.deepEqual(last(page, 'popover_action_done'), { title: '', action: 'mark_all_read', ok: true, detail: 'Marked 2 read' });
    assert.ok(page.sent('close_native_notification').some((c) => c.args.id === 'gm-conv-Alice'));
});

test('mark all read with nothing unread does nothing and says so', async (t) => {
    const page = loadPage();
    t.after(page.close);
    const menus = addRowMenus(page);
    assert.equal(await page.window.__gmPopoverAction('', 'mark_all_read', ''), true);
    assert.deepEqual(menus.opened, []);
    assert.equal(last(page, 'popover_action_done').detail, 'Nothing unread');
});

test('mark all read by opening goes back to the conversation that was open', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    addConversationUi(page);
    const opened = addOpenMarksRead(page);
    addRowMenus(page, { markReadItem: false });
    click(page.window, page.document.getElementById('carol'));
    opened.opens.length = 0;

    assert.equal(await page.window.__gmPopoverAction('', 'mark_all_read', ''), true);
    assert.deepEqual(opened.opens, ['alice', 'bob', 'carol']);
    assert.equal(selectedId(page), 'carol');
    assert.equal(last(page, 'popover_action_done').detail, 'Marked 2 read');
});

test('mark all read by opening goes back to the bare list when no conversation was open', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    const links = addConversationLinks(page);
    // A page without the row menu at all.
    assert.equal(page.window.location.pathname, '/web/conversations');

    assert.equal(await page.window.__gmPopoverAction('', 'mark_all_read', ''), true);
    assert.deepEqual(links.opens, ['alice', 'bob']);
    assert.equal(page.window.location.pathname, '/web/conversations', 'back where it started');
    assert.equal(selectedId(page), null);
    assert.equal(last(page, 'popover_action_done').detail, 'Marked 2 read');
});

test('mark all read stops before touching anything while Messages is open on another computer', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    const menus = addRowMenus(page);
    addUseHereBanner(page.document);
    page.sync();
    assert.equal(await page.window.__gmPopoverAction('', 'mark_all_read', ''), false);
    assert.deepEqual(menus.opened, []);
    assert.deepEqual(last(page, 'popover_action_done'),
        { title: '', action: 'mark_all_read', ok: false, detail: 'Marked 0 read, then stopped: Messages is open on another computer' });
});

test('mark all read stops when the computer is offline', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    const menus = addRowMenus(page);
    Object.defineProperty(page.window.navigator, 'onLine', { value: false, configurable: true });
    assert.equal(await page.window.__gmPopoverAction('', 'mark_all_read', ''), false);
    assert.deepEqual(menus.opened, []);
    assert.equal(last(page, 'popover_action_done').detail, 'Marked 0 read, then stopped: offline');
});

test('mark all read stops as soon as the user starts typing, keeping the count so far', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    const ui = addConversationUi(page);
    const menus = addRowMenus(page, { onMarkRead() { ui.box.value = 'typing a repl'; } });
    assert.equal(await page.window.__gmPopoverAction('', 'mark_all_read', ''), false);
    assert.deepEqual(menus.opened, ['alice'], 'Bob was left for later');
    assert.equal(page.document.getElementById('bob').getAttribute('data-e2e-is-unread'), 'true');
    assert.equal(last(page, 'popover_action_done').detail, 'Marked 1 read, then stopped: you started typing');
});

test('mark all read stops when its time runs out, saying how many it marked', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    const menus = addRowMenus(page, { onMarkRead() { page.advanceClock(21000); } });
    assert.equal(await page.window.__gmPopoverAction('', 'mark_all_read', ''), false);
    assert.deepEqual(menus.opened, ['alice']);
    assert.equal(last(page, 'popover_action_done').detail, 'Marked 1 read, then stopped: out of time');
});

test('mark all read handles at most 20 conversations in one go', async (t) => {
    const page = loadPage({ title: '(25) Messages' });
    t.after(page.close);
    const list = page.document.querySelector('mws-conversations-list');
    for (let i = 0; i < 22; i++) {
        list.insertAdjacentHTML('beforeend',
            `<mws-conversation-list-item id="extra${i}" data-e2e-is-unread="true">` +
            `<span data-e2e-conversation-name>Extra ${i}</span><mws-conversation-snippet>hi</mws-conversation-snippet></mws-conversation-list-item>`);
    }
    const menus = addRowMenus(page);
    assert.equal(await page.window.__gmPopoverAction('', 'mark_all_read', ''), true);
    assert.equal(menus.opened.length, 20);
    assert.equal(last(page, 'popover_action_done').detail, 'Marked 20 read');
});

test('a second mark all read while one is running is refused', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    addRowMenus(page);
    const first = page.window.__gmPopoverAction('', 'mark_all_read', '');
    const second = await page.window.__gmPopoverAction('', 'mark_all_read', '');
    assert.equal(second, false);
    assert.equal(last(page, 'popover_action_done').detail, 'Already marking all read');
    assert.equal(await first, true);
});

// --- Mark read identity by href & observability ---

test('the popover recent conversations include each row\'s conversation link path', (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    addConversationLinks(page);
    page.sync();
    assert.deepEqual(
        last(page, 'set_recent_conversations').conversations.map((c) => ({ title: c.title, href: c.href })),
        [
            { title: 'Alice', href: '/web/conversations/alice' },
            { title: 'Bob', href: '/web/conversations/bob' },
            { title: 'Carol', href: '/web/conversations/carol' },
        ]
    );
});

test('mark read resolves by href first when two conversations share a title', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'carol'] });
    t.after(page.close);
    page.document.querySelector('#carol [data-e2e-conversation-name]').textContent = 'Alice';
    page.document.querySelector('#carol mws-conversation-snippet').textContent = 'hi';
    addConversationLinks(page);
    const menus = addRowMenus(page);

    const ok = await page.window.__gmPopoverAction('Alice', 'mark_read', '', '/web/conversations/carol');
    assert.equal(ok, true);
    assert.deepEqual(menus.opened, ['carol'], 'only the href-matched row is touched');
    assert.equal(page.document.getElementById('carol').getAttribute('data-e2e-is-unread'), 'false');
    assert.equal(page.document.getElementById('alice').getAttribute('data-e2e-is-unread'), 'true', 'same-name sibling stays unread');
    assert.deepEqual(last(page, 'popover_action_done'), {
        title: 'Alice',
        action: 'mark_read',
        ok: true,
        detail: 'Marked as read',
        href: '/web/conversations/carol',
        resolved: 'href',
    });
});

test('mark read resolves by href even when the row title drifted or the passed title is empty', async (t) => {
    const page = loadPage({ title: '(2) Messages', unread: ['alice', 'bob'] });
    t.after(page.close);
    addConversationLinks(page);
    const menus = addRowMenus(page);
    page.document.querySelector('#bob [data-e2e-conversation-name]').textContent = 'Bob (Mobile)';

    const okDrifted = await page.window.__gmPopoverAction('Bob', 'mark_read', '', '/web/conversations/bob');
    assert.equal(okDrifted, true);
    assert.equal(page.document.getElementById('bob').getAttribute('data-e2e-is-unread'), 'false');
    assert.deepEqual(last(page, 'popover_action_done'), {
        title: 'Bob',
        action: 'mark_read',
        ok: true,
        detail: 'Marked as read',
        href: '/web/conversations/bob',
        resolved: 'href',
    });

    const okEmpty = await page.window.__gmPopoverAction('', 'mark_read', '', '/web/conversations/alice');
    assert.equal(okEmpty, true);
    assert.equal(page.document.getElementById('alice').getAttribute('data-e2e-is-unread'), 'false');
    assert.deepEqual(last(page, 'popover_action_done'), {
        title: '',
        action: 'mark_read',
        ok: true,
        detail: 'Marked as read',
        href: '/web/conversations/alice',
        resolved: 'href',
    });
    assert.deepEqual(menus.opened, ['bob', 'alice']);
});

test('mark read falls back to title equality when href is missing or stale, and reports resolved', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    addConversationLinks(page);
    addRowMenus(page);

    const okFallback = await page.window.__gmPopoverAction('Bob', 'mark_read', '', '/web/conversations/stale-id');
    assert.equal(okFallback, true);
    assert.equal(page.document.getElementById('bob').getAttribute('data-e2e-is-unread'), 'false');
    assert.deepEqual(last(page, 'popover_action_done'), {
        title: 'Bob',
        action: 'mark_read',
        ok: true,
        detail: 'Marked as read',
        href: '/web/conversations/stale-id',
        resolved: 'title',
    });

    const okMissing = await page.window.__gmPopoverAction('Nobody', 'mark_read', '', '/web/conversations/stale-id');
    assert.equal(okMissing, false);
    assert.deepEqual(last(page, 'popover_action_done'), {
        title: 'Nobody',
        action: 'mark_read',
        ok: false,
        detail: 'Conversation not found',
        href: '/web/conversations/stale-id',
        resolved: 'refused',
    });
});

test('mark read works on a phone-number conversation row via href', async (t) => {
    const page = loadPage({ title: '(1) Messages', unread: ['bob'] });
    t.after(page.close);
    page.document.querySelector('#bob [data-e2e-conversation-name]').textContent = '+1 (555) 234-5678';
    addConversationLinks(page);
    addRowMenus(page);

    const ok = await page.window.__gmPopoverAction('+1 (555) 234-5678', 'mark_read', '', '/web/conversations/bob');
    assert.equal(ok, true);
    assert.equal(page.document.getElementById('bob').getAttribute('data-e2e-is-unread'), 'false');
    assert.equal(last(page, 'popover_action_done').resolved, 'href');
});

// --- Unpaired page detection (shadow-aware pairing + 15 s fallback) ---

const UNPAIRED_SHELL = '<!DOCTYPE html><html><head><title>Messages</title></head><body><main id="shell"></main></body></html>';

test('a QR element in light DOM or inside an open shadow root reports signed-out immediately', (t) => {
    const light = loadPage({ html: UNPAIRED_SHELL });
    t.after(light.close);
    assert.deepEqual(last(light, 'set_connection_state'), { state: 'loading' });
    light.document.getElementById('shell').innerHTML = '<mw-qr-code></mw-qr-code>';
    light.sync();
    assert.deepEqual(last(light, 'set_connection_state'), { state: 'signed-out' });

    const shadow = loadPage({ html: UNPAIRED_SHELL });
    t.after(shadow.close);
    assert.deepEqual(last(shadow, 'set_connection_state'), { state: 'loading' });
    const host = shadow.document.createElement('mws-pairing-shell');
    shadow.document.getElementById('shell').appendChild(host);
    host.attachShadow({ mode: 'open' }).innerHTML = '<div class="qr"><mw-qr-code></mw-qr-code></div>';
    shadow.sync();
    assert.deepEqual(last(shadow, 'set_connection_state'), { state: 'signed-out' });
});

const PAIRING_VARIANTS = [
    ['Pair with QR code button', '<button>Pair with QR code</button>'],
    ['Scan the QR code copy', '<p>Open Messages on your phone to scan the QR code</p>'],
    ['Pair your phone heading', '<h2>Pair your phone</h2>'],
    ['Pair a device button', '<a href="#">Pair a device</a>'],
    ['Device pairing heading', '<div role="heading">Device pairing</div>'],
    ['Link your phone copy', '<p>Link your phone to start texting</p>'],
    ['QR code aria-label on canvas', '<canvas role="img" aria-label="QR code"></canvas>'],
];

for (const [name, markup] of PAIRING_VARIANTS) {
    test(`pairing affordance (${name}) inside an open shadow root reports signed-out immediately`, (t) => {
        const page = loadPage({ html: UNPAIRED_SHELL });
        t.after(page.close);
        assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' });
        const host = page.document.createElement('mws-auth-view');
        page.document.getElementById('shell').appendChild(host);
        host.attachShadow({ mode: 'open' }).innerHTML = markup;
        page.sync();
        assert.deepEqual(last(page, 'set_connection_state'), { state: 'signed-out' });
    });
}

test('loading with no main UI stays loading under 15 s, becomes signed-out at 15 s+, and recovers when paired', (t) => {
    const page = loadPage({ html: UNPAIRED_SHELL });
    t.after(page.close);
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' });

    page.advanceClock(14000);
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' }, 'stays loading under 15 s');

    page.advanceClock(1500);
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'signed-out' }, 'becomes signed-out at 15 s');

    page.advanceClock(5000);
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'signed-out' }, 'does not oscillate back to loading');

    // User pairs and the main UI appears.
    page.document.getElementById('shell').innerHTML =
        '<mws-conversations-list><mws-conversation-list-item id="a"><span data-e2e-conversation-name>Alice</span></mws-conversation-list-item></mws-conversations-list>';
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'connected' });
});

test('the 15 s loading fallback timer resets whenever the state leaves loading', (t) => {
    const page = loadPage({ html: UNPAIRED_SHELL });
    t.after(page.close);
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' });

    page.advanceClock(10000);
    Object.defineProperty(page.window.navigator, 'onLine', { value: false, configurable: true });
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'offline' });

    Object.defineProperty(page.window.navigator, 'onLine', { value: true, configurable: true });
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' });

    page.advanceClock(10000);
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' }, 'timer reset when leaving loading');

    page.advanceClock(5000);
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'signed-out' }, 'fires after continuous 15 s');
});

test('the loading fallback fires automatically after the injectable threshold without a manual sync', async (t) => {
    const page = loadPage({ html: UNPAIRED_SHELL, loadingSignedOutMs: 40 });
    t.after(page.close);
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' });
    await waitFor(() => last(page, 'set_connection_state')?.state === 'signed-out');
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'signed-out' });
});

test('connected pages are unaffected by the 15 s loading fallback', (t) => {
    const page = loadPage();
    t.after(page.close);
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'connected' });
    page.advanceClock(30000);
    page.sync();
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'connected' });
});

test('pairing wording inside script or style tags does not trigger signed-out early', (t) => {
    const html = '<!DOCTYPE html><html><head><title>Messages</title><style>/* qr code */</style></head>' +
        '<body><script>const s = "Pair with QR code";</script><main id="shell"></main></body></html>';
    const page = loadPage({ html });
    t.after(page.close);
    assert.deepEqual(last(page, 'set_connection_state'), { state: 'loading' });
});

// --- Overlay titlebar ---

test('macOS overlay mode adds a drag strip without Windows caption buttons', (t) => {
    const page = loadPage({ platform: 'MacIntel', titlebarMode: 'macos' });
    t.after(page.close);
    const { document } = page;
    const root = document.documentElement;
    assert.ok(root.classList.contains('gm-overlay-titlebar'));
    assert.ok(root.classList.contains('gm-overlay-macos'));
    assert.ok(root.classList.contains('gm-messages-host'));

    const bar = document.getElementById('gm-titlebar');
    assert.ok(bar, 'titlebar exists');
    assert.equal(bar.getAttribute('data-os'), 'macos');
    assert.equal(document.getElementById('gm-titlebar-drag').getAttribute('data-tauri-drag-region'), 'deep');
    assert.equal(document.getElementById('gm-titlebar-controls'), null);
    assert.equal(document.getElementById('gm-tb-minimize'), null);
    assert.equal(document.getElementById('gm-tb-maximize'), null);
    assert.equal(document.getElementById('gm-tb-close'), null);
});

test('Windows overlay mode adds drag strip and caption buttons that invoke window commands', (t) => {
    const page = loadPage({ platform: 'Win32', titlebarMode: 'windows' });
    t.after(page.close);
    const { document, window } = page;
    const root = document.documentElement;
    assert.ok(root.classList.contains('gm-overlay-titlebar'));
    assert.ok(root.classList.contains('gm-overlay-windows'));

    const controls = document.getElementById('gm-titlebar-controls');
    assert.ok(controls, 'controls container exists');
    assert.equal(controls.getAttribute('data-tauri-drag-region'), 'false');

    const minBtn = document.getElementById('gm-tb-minimize');
    const maxBtn = document.getElementById('gm-tb-maximize');
    const closeBtn = document.getElementById('gm-tb-close');
    for (const btn of [minBtn, maxBtn, closeBtn]) {
        assert.ok(btn);
        assert.equal(btn.getAttribute('data-tauri-drag-region'), 'false');
        assert.equal(btn.textContent, '', 'icon-only buttons carry no text');
    }

    click(window, minBtn);
    click(window, maxBtn);
    click(window, closeBtn);
    assert.equal(count(page, 'plugin:window|minimize'), 1);
    assert.equal(count(page, 'plugin:window|toggle_maximize'), 1);
    assert.equal(count(page, 'plugin:window|close'), 1);
});

test('Linux keeps native window chrome without injecting the overlay titlebar', (t) => {
    const page = loadPage({ platform: 'Linux x86_64' });
    t.after(page.close);
    const { document } = page;
    assert.equal(document.getElementById('gm-titlebar'), null);
    assert.equal(document.documentElement.classList.contains('gm-overlay-titlebar'), false);
    assert.equal(document.getElementById('gm-titlebar-styles'), null);

    const explicitNone = loadPage({ platform: 'MacIntel', titlebarMode: 'none' });
    t.after(explicitNone.close);
    assert.equal(explicitNone.document.getElementById('gm-titlebar'), null);
    assert.equal(explicitNone.document.documentElement.classList.contains('gm-overlay-titlebar'), false);
});

test('syncWindowChrome toggles Maximize/Restore button state and updates --gm-zoom', (t) => {
    const page = loadPage({ platform: 'Win32', titlebarMode: 'windows' });
    t.after(page.close);
    const { document, window } = page;
    const maxBtn = document.getElementById('gm-tb-maximize');
    const maxSvg = maxBtn.querySelector('svg[data-icon="maximize"]');
    const restoreSvg = maxBtn.querySelector('svg[data-icon="restore"]');

    window.__gmSyncWindowChrome({ maximized: true, zoom: 1.5 });
    assert.equal(maxBtn.getAttribute('aria-label'), 'Restore');
    assert.equal(maxBtn.dataset.state, 'maximized');
    assert.equal(maxSvg.style.display, 'none');
    assert.equal(restoreSvg.style.display, 'block');
    assert.equal(document.documentElement.style.getPropertyValue('--gm-zoom'), '1.5');

    window.__gmSyncWindowChrome({ maximized: false, zoom: 1 });
    assert.equal(maxBtn.getAttribute('aria-label'), 'Maximize');
    assert.equal(maxBtn.dataset.state, 'normal');
    assert.equal(maxSvg.style.display, 'block');
    assert.equal(restoreSvg.style.display, 'none');
    assert.equal(document.documentElement.style.getPropertyValue('--gm-zoom'), '1');
});

test('titlebar theme matches opaque light and dark backgrounds and reacts to body mutations', async (t) => {
    const page = loadPage({ platform: 'MacIntel', titlebarMode: 'macos' });
    t.after(page.close);
    const { document, window } = page;
    const bar = document.getElementById('gm-titlebar');

    document.body.style.backgroundColor = 'rgb(248, 250, 253)';
    window.__gmSyncTitlebarTheme();
    assert.equal(bar.style.getPropertyValue('--gm-tb-bg'), 'rgb(248, 250, 253)');
    assert.equal(bar.getAttribute('data-theme'), 'light');
    assert.equal(bar.style.getPropertyValue('--gm-tb-fg'), '#1f1f1f');

    document.body.style.backgroundColor = 'rgb(19, 19, 20)';
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(bar.style.getPropertyValue('--gm-tb-bg'), 'rgb(19, 19, 20)');
    assert.equal(bar.getAttribute('data-theme'), 'dark');
    assert.equal(bar.style.getPropertyValue('--gm-tb-fg'), '#e3e3e3');

    // Transparent backgrounds fall back to dark-mode class, then prefers-color-scheme.
    document.body.style.backgroundColor = 'transparent';
    document.body.classList.add('dark-mode');
    window.__gmSyncTitlebarTheme();
    assert.equal(bar.style.getPropertyValue('--gm-tb-bg'), 'rgb(19, 19, 20)');
    assert.equal(bar.getAttribute('data-theme'), 'dark');

    const darkMediaPage = loadPage({ platform: 'MacIntel', titlebarMode: 'macos', darkMedia: true });
    t.after(darkMediaPage.close);
    const darkBar = darkMediaPage.document.getElementById('gm-titlebar');
    assert.equal(darkBar.style.getPropertyValue('--gm-tb-bg'), 'rgb(19, 19, 20)');
    assert.equal(darkBar.getAttribute('data-theme'), 'dark');
});

test('titlebar uses a split gradient when two-pane sidebar and main pane share theme polarity', (t) => {
    const html = '<!DOCTYPE html><html><head><title>Messages</title></head><body>' +
        '<mw-main-nav id="nav" style="background-color: rgb(240, 244, 249);"></mw-main-nav>' +
        '<main id="pane" style="background-color: rgb(255, 255, 255);"></main>' +
        '</body></html>';
    const page = loadPage({ platform: 'MacIntel', titlebarMode: 'macos', html });
    t.after(page.close);
    const { document, window } = page;
    Object.defineProperty(window, 'innerWidth', { value: 1100, configurable: true });
    const nav = document.getElementById('nav');
    const pane = document.getElementById('pane');
    nav.getBoundingClientRect = () => ({ left: 0, right: 320, top: 28, bottom: 780, width: 320, height: 752 });
    pane.getBoundingClientRect = () => ({ left: 320, right: 1100, top: 28, bottom: 780, width: 780, height: 752 });
    document.elementsFromPoint = (x) => (x < 320 ? [nav, document.body] : [pane, document.body]);

    window.__gmSyncTitlebarTheme();
    const bar = document.getElementById('gm-titlebar');
    assert.equal(
        bar.style.getPropertyValue('--gm-tb-bg'),
        'linear-gradient(to right, rgb(240, 244, 249) 0, rgb(240, 244, 249) 320px, rgb(255, 255, 255) 320px, rgb(255, 255, 255) 100%)'
    );
    assert.equal(bar.getAttribute('data-theme'), 'light');
});

test('titlebar works on accounts.google.com without gm-messages-host and re-attaches if removed', async (t) => {
    const page = loadPage({
        platform: 'Windows',
        titlebarMode: 'windows',
        url: 'https://accounts.google.com/signin',
        html: '<!DOCTYPE html><html><head><title>Sign in</title></head><body><main>Sign in</main></body></html>',
    });
    t.after(page.close);
    const { document } = page;
    assert.ok(document.documentElement.classList.contains('gm-overlay-titlebar'));
    assert.equal(document.documentElement.classList.contains('gm-messages-host'), false);
    assert.ok(document.getElementById('gm-titlebar'));

    document.getElementById('gm-titlebar').remove();
    const extra = document.createElement('div');
    document.body.appendChild(extra);
    await waitFor(() => !!document.getElementById('gm-titlebar'));
    assert.ok(document.getElementById('gm-titlebar'));
});

