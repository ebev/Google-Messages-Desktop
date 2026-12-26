// Tests for the tray popover page (frontend/popover.html), loaded into jsdom
// with a fake Tauri IPC object that answers get_popover_state and records
// every other command.
//
// Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const HTML = readFileSync(new URL('../frontend/popover.html', import.meta.url), 'utf8');

const CONVERSATIONS = [
    { title: 'Alice', snippet: 'lunch?', time: '2 min', unread: true, canReply: true },
    { title: 'Bob', snippet: 'yo', time: 'Mon', unread: false, canReply: true },
];

async function loadPopover({ conversations = CONVERSATIONS, quickAction = '👍', connection = 'connected', notificationsPausedUntil = null, os } = {}) {
    const calls = [];
    const dom = new JSDOM(HTML, {
        runScripts: 'dangerously',
        pretendToBeVisual: true,
        beforeParse(window) {
            window.matchMedia = () => ({ matches: false, addEventListener() {} });
            if (os) window.__GM_POPOVER_OS = os;
            window.__TAURI_INTERNALS__ = {
                invoke(cmd, args) {
                    calls.push({ cmd, args: args === undefined ? null : JSON.parse(JSON.stringify(args)) });
                    if (cmd === 'get_popover_state') {
                        return Promise.resolve({ conversations, quickAction, connection, theme: null, notificationsPausedUntil });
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
        cards() {
            return [...document.querySelectorAll('.conv')];
        },
        input() {
            return document.querySelector('.reply input');
        },
        type(text) {
            const input = document.querySelector('.reply input');
            input.value = text;
            input.dispatchEvent(new window.Event('input', { bubbles: true }));
        },
        key(key, target) {
            (target || document.activeElement || document.body).dispatchEvent(
                new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        },
        close() {
            window.close();
        },
    };
}

test('lists the conversations with the first one selected and ready to reply', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    const cards = p.cards();
    assert.equal(cards.length, 2);
    assert.equal(cards[0].querySelector('.name').textContent, 'Alice');
    assert.ok(cards[0].classList.contains('selected'));
    assert.ok(cards[0].classList.contains('unread'));
    assert.ok(cards[0].querySelector('.reply input'), 'selected card has the reply box');
    assert.equal(cards[1].querySelector('.reply'), null);
    assert.equal(p.document.activeElement, p.input(), 'reply box has focus');
});

test('Enter sends the typed reply to the selected conversation', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    p.type('  sure  ');
    p.key('Enter', p.input());
    assert.deepEqual(p.sent('popover_action'), [{ title: 'Alice', action: 'reply', text: 'sure' }]);
    assert.ok(p.input().disabled, 'locked while sending');

    p.window.__gmPopoverActionDone('Alice', 'reply', true);
    assert.equal(p.input().value, '', 'sent text is cleared');
    assert.equal(p.document.getElementById('status').textContent, 'Sent to Alice');
});

test('a failed reply keeps the text', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    p.type('running late');
    p.key('Enter', p.input());
    p.window.__gmPopoverActionDone('Alice', 'reply', false);
    assert.equal(p.input().value, 'running late');
    assert.equal(p.document.getElementById('status').className, 'err');
});

test('clicking another conversation moves the reply box and keeps each draft', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    p.type('draft for alice');
    p.cards()[1].dispatchEvent(new p.window.MouseEvent('click', { bubbles: true }));
    assert.ok(p.cards()[1].classList.contains('selected'));
    assert.equal(p.input().value, '');
    p.key('ArrowUp', p.input());
    assert.ok(p.cards()[0].classList.contains('selected'));
    assert.equal(p.input().value, 'draft for alice');
});

test('the quick action and mark as read act on the selected conversation; double-click opens it', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    const labels = () => [...p.document.querySelectorAll('.reply-actions button')].map((b) => b.textContent);
    const button = (label) => [...p.document.querySelectorAll('.reply-actions button')]
        .find((b) => b.textContent === label);
    assert.deepEqual(labels(), ['👍', 'Mark as read'], 'no Open button');
    button('👍').click();
    assert.deepEqual(p.sent('popover_action').at(-1), { title: 'Alice', action: 'reply', text: '👍' });
    p.window.__gmPopoverActionDone('Alice', 'reply', true);
    button('Mark as read').click();
    assert.deepEqual(p.sent('popover_action').at(-1), { title: 'Alice', action: 'read', text: '' });
    p.window.__gmPopoverActionDone('Alice', 'read', true);
    p.cards()[1].dispatchEvent(new p.window.MouseEvent('dblclick', { bubbles: true }));
    assert.deepEqual(p.sent('popover_action').at(-1), { title: 'Bob', action: 'open', text: '' });
});

test('the footer opens settings and quits', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    p.document.getElementById('settingsBtn').click();
    p.document.getElementById('quitBtn').click();
    p.document.getElementById('openApp').click();
    assert.deepEqual(p.sent('popover_action').map((a) => a.action), ['settings', 'quit', 'show']);
});

test('no reply box is usable when two conversations share the name', async (t) => {
    const p = await loadPopover({
        conversations: [{ title: 'Sam', snippet: 'hey', time: '', unread: false, canReply: false }],
    });
    t.after(p.close);
    assert.ok(p.input().disabled);
    assert.match(p.document.querySelector('.note').textContent, /More than one conversation/);
});

test('updates from the page replace the list and Escape hides the popover', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    p.window.__gmPopoverUpdate([CONVERSATIONS[1]]);
    assert.deepEqual(p.cards().map((c) => c.querySelector('.name').textContent), ['Bob']);
    p.window.__gmPopoverUpdate([]);
    assert.match(p.document.querySelector('.empty').textContent, /No recent messages/);
    p.key('Escape', p.document.body);
    assert.equal(p.sent('hide_popover').length, 1);
});

// --- Connection status ---

function statusText(p) {
    return p.document.getElementById('status').textContent;
}

function useHereButton(p) {
    return p.document.getElementById('useHere');
}

test('the status bar says when Messages is connected', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    assert.equal(statusText(p), 'Connected');
    assert.equal(p.document.getElementById('statusBar').dataset.conn, 'connected');
    assert.ok(useHereButton(p).hidden);
});

test('an action outcome shows for a while, then the connection comes back', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    p.type('hi');
    p.key('Enter', p.input());
    p.window.__gmPopoverActionDone('Alice', 'reply', true);
    assert.equal(statusText(p), 'Sent to Alice');
    await new Promise((resolve) => setTimeout(resolve, 4100));
    assert.equal(statusText(p), 'Connected');
});

test('when open on another computer, "Use here" moves the session and replies wait for it', async (t) => {
    const p = await loadPopover({ connection: 'elsewhere' });
    t.after(p.close);
    assert.equal(statusText(p), 'Not connected');
    assert.ok(!useHereButton(p).hidden);
    assert.ok(p.input().disabled, 'no replying while the session is elsewhere');
    assert.match(p.document.querySelector('.note').textContent, /another computer/);

    useHereButton(p).click();
    assert.deepEqual(p.sent('popover_action').at(-1), { title: '', action: 'use_here', text: '' });
    assert.equal(statusText(p), 'Moving Messages here…');
    assert.ok(useHereButton(p).hidden);

    p.window.__gmPopoverActionDone('', 'use_here', true);
    p.window.__gmPopoverConnection('loading');
    assert.equal(statusText(p), 'Moving Messages here…', 'still waiting while the page reloads');
    p.window.__gmPopoverConnection('connected');
    assert.equal(statusText(p), 'Connected');
    assert.ok(useHereButton(p).hidden);
    assert.ok(!p.input().disabled);
});

test('"Use here" says so when the page could not move the session', async (t) => {
    const p = await loadPopover({ connection: 'elsewhere' });
    t.after(p.close);
    useHereButton(p).click();
    p.window.__gmPopoverActionDone('', 'use_here', false);
    assert.match(statusText(p), /Couldn’t move Messages here/);
    assert.equal(p.document.getElementById('status').className, 'err');
    assert.ok(!useHereButton(p).hidden, 'can try again');
});

test('other connection problems are shown without "Use here"', async (t) => {
    const p = await loadPopover({ connection: 'phone' });
    t.after(p.close);
    assert.equal(statusText(p), 'Can’t reach your phone');
    assert.ok(useHereButton(p).hidden);
    p.window.__gmPopoverConnection('offline');
    assert.equal(statusText(p), 'Offline');
    p.window.__gmPopoverConnection('');
    assert.equal(statusText(p), 'Connecting…');
});

// --- Platform looks ---

test('macOS gets the menu bar panel look with the status by the title', async (t) => {
    const p = await loadPopover({ os: 'macos' });
    t.after(p.close);
    assert.ok(p.document.documentElement.classList.contains('mac'));
    assert.equal(p.document.getElementById('statusBar').parentElement.tagName, 'HEADER');
    p.key(',', p.input());
    assert.equal(p.sent('popover_action').length, 0, 'plain keys are typed');
    p.document.activeElement.dispatchEvent(
        new p.window.KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true, cancelable: true }));
    assert.deepEqual(p.sent('popover_action').at(-1), { title: '', action: 'settings', text: '' });
});

test('Windows gets the tray flyout look with the status in the footer', async (t) => {
    const p = await loadPopover({ os: 'windows' });
    t.after(p.close);
    assert.ok(p.document.documentElement.classList.contains('win'));
    assert.equal(p.document.getElementById('statusBar').parentElement.tagName, 'FOOTER');
});

test('avatars show initials, or a person icon for numbers', async (t) => {
    const p = await loadPopover({
        conversations: [
            { title: 'Jamie Moore', snippet: 'hi', time: '', unread: false, canReply: true },
            { title: '73981', snippet: 'code', time: '', unread: false, canReply: true },
        ],
    });
    t.after(p.close);
    const avatars = [...p.document.querySelectorAll('.avatar')];
    assert.equal(avatars[0].textContent, 'JM');
    assert.ok(avatars[1].querySelector('svg'));
});

test('avatars show the contact photo, and initials if it fails to load', async (t) => {
    const photo = 'data:image/png;base64,iVBORw0KGgo=';
    const p = await loadPopover({
        conversations: [
            { title: 'Jamie Moore', snippet: 'hi', time: '', unread: false, canReply: true, photo },
            { title: 'Alex Lin', snippet: 'yo', time: '', unread: false, canReply: true, photo: 'javascript:alert(1)' },
        ],
    });
    t.after(p.close);
    const avatars = [...p.document.querySelectorAll('.avatar')];
    const img = avatars[0].querySelector('img');
    assert.equal(img.getAttribute('src'), photo);
    assert.equal(avatars[1].querySelector('img'), null, 'only image data and https URLs are used');
    assert.equal(avatars[1].textContent, 'AL');
    img.dispatchEvent(new p.window.Event('error'));
    assert.equal(avatars[0].querySelector('img'), null);
    assert.equal(avatars[0].textContent, 'JM');
});

test('an empty list says it is loading until Messages has its conversations', async (t) => {
    const p = await loadPopover({ conversations: [], connection: 'loading' });
    t.after(p.close);
    const emptyText = () => p.document.querySelector('.empty').textContent;
    assert.match(emptyText(), /Loading conversations/);
    p.window.__gmPopoverConnection('signed-out');
    assert.match(emptyText(), /Not signed in/);
    p.window.__gmPopoverConnection('connected');
    assert.match(emptyText(), /No recent messages/);
    p.window.__gmPopoverUpdate(CONVERSATIONS);
    assert.equal(p.cards().length, 2);
});

// --- Pause notifications ---

function futureLocalTimestamp(hours, minutes) {
    const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
    d.setHours(hours, minutes, 0, 0);
    return Math.floor(d.getTime() / 1000);
}

test('footer shows "Pause notifications" when idle and sends 1h / tomorrow pause actions', async (t) => {
    const p = await loadPopover({ os: 'macos' });
    t.after(p.close);
    const pauseBtn = p.document.getElementById('pauseBtn');
    const choices = p.document.getElementById('pauseChoices');
    assert.ok(pauseBtn, 'pause button exists in footer');
    assert.equal(pauseBtn.querySelector('.label').textContent, 'Pause notifications');
    assert.ok(choices.hidden, 'duration choices stay hidden until clicked');

    pauseBtn.click();
    assert.ok(!choices.hidden, 'clicking reveals duration choices');
    const labels = [...choices.querySelectorAll('button')].map((b) => b.textContent);
    assert.deepEqual(labels, ['1 hour', 'Until tomorrow']);

    p.document.getElementById('pause1h').click();
    assert.deepEqual(p.sent('popover_action').at(-1), {
        title: '',
        action: 'pause_notifications',
        text: '1h',
    });
    assert.ok(choices.hidden, 'choosing a duration collapses the choices');

    pauseBtn.click();
    p.document.getElementById('pauseTomorrow').click();
    assert.deepEqual(p.sent('popover_action').at(-1), {
        title: '',
        action: 'pause_notifications',
        text: 'tomorrow',
    });
});

test('footer shows "Notifications paused · until HH:MM" when paused and clicking resumes', async (t) => {
    const until = futureLocalTimestamp(8, 30);
    const p = await loadPopover({ os: 'macos', notificationsPausedUntil: until });
    t.after(p.close);
    const pauseBtn = p.document.getElementById('pauseBtn');
    const choices = p.document.getElementById('pauseChoices');
    assert.equal(pauseBtn.querySelector('.label').textContent, 'Notifications paused · until 08:30');
    assert.ok(choices.hidden);

    pauseBtn.click();
    assert.deepEqual(p.sent('popover_action').at(-1), {
        title: '',
        action: 'unpause',
        text: '',
    });
    assert.ok(choices.hidden, 'clicking while paused resumes instead of opening choices');
});

test('an expired notificationsPausedUntil timestamp renders as idle', async (t) => {
    const past = Math.floor(Date.now() / 1000) - 60;
    const p = await loadPopover({ os: 'macos', notificationsPausedUntil: past });
    t.after(p.close);
    assert.equal(
        p.document.getElementById('pauseBtn').querySelector('.label').textContent,
        'Pause notifications',
    );
});

test('__gmPopoverPausedUntil updates the footer pause state live', async (t) => {
    const p = await loadPopover({ os: 'macos' });
    t.after(p.close);
    const label = () => p.document.getElementById('pauseBtn').querySelector('.label').textContent;
    assert.equal(label(), 'Pause notifications');

    p.window.__gmPopoverPausedUntil(futureLocalTimestamp(14, 5));
    assert.equal(label(), 'Notifications paused · until 14:05');

    p.window.__gmPopoverPausedUntil(null);
    assert.equal(label(), 'Pause notifications');
});

test('Windows flyout puts Silence inside the footer action row as an icon-only control with dynamic accessible state', async (t) => {
    const p = await loadPopover({ os: 'windows' });
    t.after(p.close);
    const footer = p.document.querySelector('footer');
    const actions = footer.querySelector('.footer-actions');
    const pauseBtn = p.document.getElementById('pauseBtn');
    const choices = p.document.getElementById('pauseChoices');

    assert.equal(p.document.getElementById('pauseControl'), null, 'no detached pause container above a divider');
    assert.equal(pauseBtn.parentElement, actions, 'pause control lives inside the footer action row');
    assert.deepEqual(
        [...actions.children].map((el) => el.id),
        ['openApp', 'pauseBtn', 'markAllBtn', 'settingsBtn', 'quitBtn'],
        'Windows footer row order is [open][silence][mark-all][settings][quit]',
    );
    // Every Windows footer action button — including Silence — is icon-only (no visible inline label).
    for (const btn of actions.children) {
        assert.ok(btn.querySelector('svg'), `${btn.id} has an icon`);
        const label = btn.querySelector('.label');
        assert.ok(label, `${btn.id} retains semantic .label span`);
        assert.equal(
            p.window.getComputedStyle(label).display,
            'none',
            `${btn.id} inline label is hidden on Windows so all footer controls are icon-only`,
        );
    }
    assert.equal(pauseBtn.title, 'Silence notifications');
    assert.equal(pauseBtn.getAttribute('aria-label'), 'Silence notifications');
    assert.ok(choices.hidden);

    pauseBtn.click();
    assert.ok(!choices.hidden, 'clicking Silence reveals duration choices');
    assert.deepEqual(
        [...choices.querySelectorAll('button')].map((b) => b.textContent),
        ['1 hour', 'Until tomorrow'],
    );
    p.document.getElementById('pause1h').click();
    assert.deepEqual(p.sent('popover_action').at(-1), {
        title: '',
        action: 'pause_notifications',
        text: '1h',
    });
    assert.ok(choices.hidden);

    pauseBtn.click();
    p.document.getElementById('pauseTomorrow').click();
    assert.deepEqual(p.sent('popover_action').at(-1), {
        title: '',
        action: 'pause_notifications',
        text: 'tomorrow',
    });
    assert.ok(choices.hidden);
});

test('Windows flyout keeps Silence icon-only when paused while tooltip/aria-label communicate silenced and resume states', async (t) => {
    const until = futureLocalTimestamp(8, 30);
    const p = await loadPopover({ os: 'windows', notificationsPausedUntil: until });
    t.after(p.close);
    const actions = p.document.querySelector('footer .footer-actions');
    const pauseBtn = p.document.getElementById('pauseBtn');
    const pauseLabel = pauseBtn.querySelector('.label');
    const choices = p.document.getElementById('pauseChoices');

    assert.equal(pauseBtn.parentElement, actions);
    assert.ok(pauseBtn.classList.contains('paused'));
    assert.equal(p.window.getComputedStyle(pauseLabel).display, 'none', 'Windows Silence remains icon-only when silenced');
    assert.equal(pauseBtn.title, 'Silenced · until 08:30 (click to resume)');
    assert.equal(pauseBtn.getAttribute('aria-label'), 'Silenced · until 08:30. Click to resume');
    assert.ok(choices.hidden);

    pauseBtn.click();
    assert.deepEqual(p.sent('popover_action').at(-1), {
        title: '',
        action: 'unpause',
        text: '',
    });
    assert.ok(choices.hidden);

    p.window.__gmPopoverPausedUntil(futureLocalTimestamp(14, 5));
    assert.equal(p.window.getComputedStyle(pauseLabel).display, 'none');
    assert.equal(pauseBtn.title, 'Silenced · until 14:05 (click to resume)');
    assert.equal(pauseBtn.getAttribute('aria-label'), 'Silenced · until 14:05. Click to resume');

    p.window.__gmPopoverPausedUntil(Math.floor(Date.now() / 1000) - 60);
    assert.equal(p.window.getComputedStyle(pauseLabel).display, 'none');
    assert.equal(pauseBtn.title, 'Silence notifications');
    assert.equal(pauseBtn.getAttribute('aria-label'), 'Silence notifications');
    assert.ok(!pauseBtn.classList.contains('paused'));
});

test('macOS menu-bar panel keeps pause as a textual footer menu item above the other actions', async (t) => {
    const p = await loadPopover({ os: 'macos' });
    t.after(p.close);
    const footer = p.document.querySelector('footer');
    const pauseControl = p.document.getElementById('pauseControl');
    const pauseBtn = p.document.getElementById('pauseBtn');
    const pauseLabel = pauseBtn.querySelector('.label');
    const choices = p.document.getElementById('pauseChoices');
    const actions = footer.querySelector('.footer-actions');

    assert.equal(p.document.getElementById('statusBar').parentElement.tagName, 'HEADER');
    assert.ok(pauseControl && pauseControl.parentElement === footer, 'pauseControl wraps the macOS pause menu item');
    assert.equal(footer.firstElementChild, pauseControl);
    assert.equal(pauseBtn.parentElement, pauseControl);
    assert.equal(choices.parentElement, pauseControl);
    assert.deepEqual(
        [...actions.children].map((el) => el.id),
        ['openApp', 'markAllBtn', 'settingsBtn', 'quitBtn'],
    );
    assert.equal(pauseLabel.textContent, 'Pause notifications');
    assert.notEqual(
        p.window.getComputedStyle(pauseLabel).display,
        'none',
        'macOS keeps the textual pause menu item label visible',
    );
    assert.equal(p.document.getElementById('openApp').querySelector('.label').textContent, 'Open window');

    p.window.__gmPopoverPausedUntil(futureLocalTimestamp(9, 15));
    assert.equal(pauseLabel.textContent, 'Notifications paused · until 09:15');
    assert.notEqual(p.window.getComputedStyle(pauseLabel).display, 'none');
});

test('Open window control exists in the footer row in both LOOKs and sends "show"', async (t) => {
    for (const os of ['windows', 'macos']) {
        const p = await loadPopover({ os, conversations: [], connection: 'loading' });
        t.after(p.close);
        const openBtn = p.document.getElementById('openApp');
        assert.equal(openBtn.parentElement, p.document.querySelector('footer .footer-actions'), os);
        assert.ok(!openBtn.hidden && !openBtn.disabled, `${os}: always available`);
        assert.ok(openBtn.querySelector('svg'), `${os}: has icon`);
        assert.equal(openBtn.getAttribute('aria-label'), 'Open window', os);
        assert.equal(openBtn.title, 'Open window', os);
        assert.equal(openBtn.querySelector('.label').textContent, 'Open window', os);

        openBtn.click();
        assert.deepEqual(
            p.sent('popover_action').at(-1),
            { title: '', action: 'show', text: '' },
            `${os}: sends show`,
        );
    }
});

test('signed-out state shows an inline "Open window" button in the status area in both LOOKs and sends "show"', async (t) => {
    for (const os of ['windows', 'macos']) {
        const p = await loadPopover({ os, conversations: [], connection: 'connected' });
        t.after(p.close);
        const statusBar = p.document.getElementById('statusBar');
        const inlineOpen = p.document.getElementById('openWindowStatus');
        assert.ok(inlineOpen, `${os}: inline Open window button exists`);
        assert.equal(inlineOpen.parentElement, statusBar, `${os}: sits inside statusBar`);
        assert.equal(inlineOpen.textContent, 'Open window', os);
        assert.ok(inlineOpen.hidden, `${os}: hidden while connected`);

        p.window.__gmPopoverConnection('signed-out');
        assert.equal(statusText(p), 'Not signed in', os);
        assert.ok(!inlineOpen.hidden, `${os}: visible beside "Not signed in"`);

        inlineOpen.click();
        assert.deepEqual(
            p.sent('popover_action').at(-1),
            { title: '', action: 'show', text: '' },
            `${os}: inline Open window sends show`,
        );

        p.window.__gmPopoverConnection('connected');
        assert.ok(inlineOpen.hidden, `${os}: hides again once connected`);
    }
});


// --- Mark read / Mark all read ---

function markReadButton(card) {
    return card.querySelector('.conv-head button.mark-read');
}

test('unread rows get a "Mark read" button; read rows do not', async (t) => {
    const p = await loadPopover({
        conversations: [
            { title: 'Alice', snippet: 'lunch?', time: '2 min', unread: true, canReply: true },
            { title: 'Bob', snippet: 'yo', time: 'Mon', unread: true, canReply: true },
            { title: 'Carol', snippet: 'You: ok', time: 'Sun', unread: false, canReply: true },
        ],
    });
    t.after(p.close);
    const cards = p.cards();
    assert.equal(markReadButton(cards[0]).textContent, '✓ Mark read');
    assert.equal(markReadButton(cards[1]).textContent, '✓ Mark read');
    assert.equal(markReadButton(cards[2]), null, 'Carol is already read');

    // Marking Bob read from his row does not select his row.
    markReadButton(cards[1]).click();
    assert.deepEqual(p.sent('popover_action').at(-1), { title: 'Bob', action: 'mark_read', text: '' });
    assert.ok(p.cards()[0].classList.contains('selected'), 'Alice stays selected');
    assert.equal(statusText(p), 'Marking Bob as read…');
    assert.ok(markReadButton(p.cards()[0]).disabled, 'one at a time');

    p.window.__gmPopoverActionDone('Bob', 'mark_read', true, 'Marked as read');
    assert.equal(statusText(p), 'Marked as read');
    assert.equal(p.document.getElementById('status').className, 'ok');
    assert.ok(!markReadButton(p.cards()[0]).disabled);
});

test('a failed "Mark read" shows the page\'s reason', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    markReadButton(p.cards()[0]).click();
    p.window.__gmPopoverActionDone('Alice', 'mark_read', false, 'Not while you are typing');
    assert.equal(statusText(p), 'Not while you are typing');
    assert.equal(p.document.getElementById('status').className, 'err');
});

test('"Mark read" is not offered while the session is elsewhere or the name is shared', async (t) => {
    const p = await loadPopover({
        connection: 'elsewhere',
        conversations: [{ title: 'Alice', snippet: 'hi', time: '', unread: true, canReply: true }],
    });
    t.after(p.close);
    assert.ok(markReadButton(p.cards()[0]).disabled, 'disabled while Messages is on another computer');
    p.window.__gmPopoverConnection('connected');
    assert.ok(!markReadButton(p.cards()[0]).disabled);
    p.window.__gmPopoverUpdate([{ title: 'Sam', snippet: 'hey', time: '', unread: true, canReply: false }]);
    assert.equal(markReadButton(p.cards()[0]), null, 'no button when the title could pick the wrong conversation');
});

test('"Mark all read" in the footer asks the page and shows what it did', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    const btn = p.document.getElementById('markAllBtn');
    assert.ok(!btn.disabled, 'enabled while something is unread');
    btn.click();
    assert.deepEqual(p.sent('popover_action').at(-1), { title: '', action: 'mark_all_read', text: '' });
    assert.equal(statusText(p), 'Marking all read…');
    assert.ok(btn.disabled, 'not twice at once');
    btn.click();
    assert.equal(p.sent('popover_action').filter((a) => a.action === 'mark_all_read').length, 1);

    p.window.__gmPopoverActionDone('', 'mark_all_read', true, 'Marked 2 read');
    assert.equal(statusText(p), 'Marked 2 read');
    assert.equal(p.document.getElementById('status').className, 'ok');
});

test('a stopped "Mark all read" says how far it got', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    p.document.getElementById('markAllBtn').click();
    p.window.__gmPopoverActionDone('', 'mark_all_read', false, 'Marked 1 read, then stopped: offline');
    assert.equal(statusText(p), 'Marked 1 read, then stopped: offline');
    assert.equal(p.document.getElementById('status').className, 'err');
    assert.ok(!p.document.getElementById('markAllBtn').disabled, 'can try again');
});

test('"Mark all read" is disabled when nothing listed is unread, or the session is elsewhere', async (t) => {
    const p = await loadPopover({ conversations: [CONVERSATIONS[1]] });
    t.after(p.close);
    assert.ok(p.document.getElementById('markAllBtn').disabled);
    p.window.__gmPopoverUpdate(CONVERSATIONS);
    assert.ok(!p.document.getElementById('markAllBtn').disabled);
    p.window.__gmPopoverConnection('elsewhere');
    assert.ok(p.document.getElementById('markAllBtn').disabled);
});

test('the old "Mark as read" outcome still shows without a detail', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    [...p.document.querySelectorAll('.reply-actions button')].find((b) => b.textContent === 'Mark as read').click();
    p.window.__gmPopoverActionDone('Alice', 'read', true);
    assert.equal(statusText(p), 'Marked as read');
});

test('"Mark read" sends href when available and is offered on duplicate-name rows that have distinct hrefs', async (t) => {
    const p = await loadPopover({
        conversations: [
            { title: 'Sam', snippet: 'first', time: '2 min', unread: true, canReply: false, href: '/web/conversations/1' },
            { title: 'Sam', snippet: 'second', time: '5 min', unread: true, canReply: false, href: '/web/conversations/2' },
        ],
    });
    t.after(p.close);
    const cards = p.cards();
    assert.ok(markReadButton(cards[0]), 'first duplicate-name row gets Mark read when href is present');
    assert.ok(markReadButton(cards[1]), 'second duplicate-name row gets Mark read when href is present');

    markReadButton(cards[1]).click();
    assert.deepEqual(p.sent('popover_action').at(-1), {
        title: 'Sam',
        action: 'mark_read',
        text: '',
        href: '/web/conversations/2',
    });

    p.window.__gmPopoverActionDone('Sam', 'mark_read', true, 'Marked as read', '/web/conversations/2');
    assert.equal(statusText(p), 'Marked as read');
    assert.equal(p.document.getElementById('status').className, 'ok');
});

test('pending mark_read completion matches on href despite empty or drifted title, and ignores another href', async (t) => {
    const p = await loadPopover({
        conversations: [
            { title: 'Alice', snippet: 'hi', time: '1 min', unread: true, canReply: true, href: '/web/conversations/alice' },
            { title: 'Bob (old)', snippet: 'yo', time: '2 min', unread: true, canReply: true, href: '/web/conversations/bob' },
        ],
    });
    t.after(p.close);

    markReadButton(p.cards()[0]).click();
    // Completion carrying a different href must be ignored even if the title matches.
    p.window.__gmPopoverActionDone('Alice', 'mark_read', true, 'Wrong row', '/web/conversations/other');
    assert.equal(statusText(p), 'Marking Alice as read…');
    // Completion with empty title and matching href resolves the pending action.
    p.window.__gmPopoverActionDone('', 'mark_read', true, 'Marked as read', '/web/conversations/alice');
    assert.equal(statusText(p), 'Marked as read');
    assert.equal(p.document.getElementById('status').className, 'ok');

    markReadButton(p.cards()[1]).click();
    // Completion with a drifted title and matching href resolves the pending action.
    p.window.__gmPopoverActionDone('Bob (renamed)', 'mark_read', true, 'Marked as read', '/web/conversations/bob');
    assert.equal(statusText(p), 'Marked as read');
    assert.equal(p.document.getElementById('status').className, 'ok');
});

test('a reply to one of two identically named conversations carries that row href', async (t) => {
    const p = await loadPopover({
        conversations: [
            { title: 'Aylin', snippet: 'one', time: '1 min', unread: false, canReply: true, href: '/web/conversations/dm' },
            { title: 'Aylin', snippet: 'group', time: '2 min', unread: false, canReply: true, href: '/web/conversations/group' },
        ],
    });
    t.after(p.close);
    assert.equal(p.cards()[0].querySelector('.note'), null,
        'no ambiguity note when each row carries its own link');
    p.cards()[1].dispatchEvent(new p.window.MouseEvent('click', { bubbles: true }));
    p.type('see you');
    p.key('Enter', p.input());
    assert.deepEqual(p.sent('popover_action').at(-1), {
        title: 'Aylin',
        action: 'reply',
        text: 'see you',
        href: '/web/conversations/group',
    });
});

// --- Double-clicking a thread to open it in Messages ---

function clickEvent(p, target, init = {}) {
    const evt = new p.window.MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
        detail: 1,
        screenX: 120,
        screenY: 155,
        ...init,
    });
    target.dispatchEvent(evt);
    return evt;
}

test('double-clicking an unselected row opens it even when click #2 lands on a shifted control', async (t) => {
    const p = await loadPopover({
        conversations: [
            { title: 'Alice', snippet: 'hi', time: '1 min', unread: true, canReply: true, href: '/web/conversations/alice' },
            { title: 'Bob', snippet: 'yo', time: '2 min', unread: false, canReply: true, href: '/web/conversations/bob' },
        ],
    });
    t.after(p.close);
    // Click #1 selects Bob and rebuilds #list synchronously.
    clickEvent(p, p.cards()[1], { detail: 1, screenX: 120, screenY: 155 });
    assert.ok(p.cards()[1].classList.contains('selected'));
    // Click #2 lands on a shifted button (e.g. quick action) or input at the same screen coords.
    const quickBtn = [...p.document.querySelectorAll('.reply-actions button')].find((b) => b.textContent === '👍');
    const second = clickEvent(p, quickBtn, { detail: 2, screenX: 120, screenY: 155 });
    assert.equal(second.defaultPrevented, true);
    assert.deepEqual(p.sent('popover_action'), [
        { title: 'Bob', action: 'open', text: '', href: '/web/conversations/bob' },
    ]);
});

test('double-clicking an unselected row does not switch selection or fire a shifted row', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    clickEvent(p, p.cards()[1], { detail: 1, screenX: 120, screenY: 155 });
    assert.ok(p.cards()[1].classList.contains('selected'));
    clickEvent(p, p.cards()[0], { detail: 2, screenX: 120, screenY: 155 });
    assert.ok(p.cards()[1].classList.contains('selected'));
    assert.deepEqual(p.sent('popover_action'), [
        { title: 'Bob', action: 'open', text: '' },
    ]);
});

test('fast second click with detail 1 at the same coordinates opens the clicked row once', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    clickEvent(p, p.cards()[1], { detail: 1, screenX: 120, screenY: 155 });
    clickEvent(p, p.input(), { detail: 1, screenX: 120, screenY: 155 });
    // A subsequent native dblclick must be deduplicated.
    p.cards()[1].dispatchEvent(new p.window.MouseEvent('dblclick', { bubbles: true }));
    assert.deepEqual(p.sent('popover_action'), [
        { title: 'Bob', action: 'open', text: '' },
    ]);
});

test('double-clicking an already-selected row header sends open once across click(detail:2) and dblclick', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    const name = p.cards()[0].querySelector('.name');
    clickEvent(p, name, { detail: 1, screenX: 90, screenY: 45 });
    clickEvent(p, name, { detail: 2, screenX: 90, screenY: 45 });
    name.dispatchEvent(new p.window.MouseEvent('dblclick', { bubbles: true }));
    assert.deepEqual(p.sent('popover_action'), [
        { title: 'Alice', action: 'open', text: '' },
    ]);
});

test('double-clicking inside the reply input or buttons does not open the conversation', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    const input = p.input();
    clickEvent(p, input, { detail: 1, screenX: 100, screenY: 100 });
    clickEvent(p, input, { detail: 2, screenX: 100, screenY: 100 });
    input.dispatchEvent(new p.window.MouseEvent('dblclick', { bubbles: true }));

    const quickBtn = [...p.document.querySelectorAll('.reply-actions button')].find((b) => b.textContent === '👍');
    quickBtn.dispatchEvent(new p.window.MouseEvent('dblclick', { bubbles: true }));

    assert.deepEqual(p.sent('popover_action'), []);
});

test('clicking two different rows quickly at different coordinates selects the second row without opening', async (t) => {
    const p = await loadPopover();
    t.after(p.close);
    clickEvent(p, p.cards()[1], { detail: 1, screenX: 120, screenY: 155 });
    assert.ok(p.cards()[1].classList.contains('selected'));
    clickEvent(p, p.cards()[0], { detail: 1, screenX: 120, screenY: 40 });
    assert.ok(p.cards()[0].classList.contains('selected'));
    assert.deepEqual(p.sent('popover_action'), []);
});

test('double-clicking one of two identically named conversations sends that row href', async (t) => {
    const p = await loadPopover({
        conversations: [
            { title: 'Aylin', snippet: 'one', time: '1 min', unread: false, canReply: true, href: '/web/conversations/dm' },
            { title: 'Aylin', snippet: 'group', time: '2 min', unread: false, canReply: true, href: '/web/conversations/group' },
        ],
    });
    t.after(p.close);
    clickEvent(p, p.cards()[1], { detail: 1, screenX: 120, screenY: 155 });
    clickEvent(p, p.cards()[1].querySelector('.name'), { detail: 2, screenX: 120, screenY: 155 });
    assert.deepEqual(p.sent('popover_action'), [
        { title: 'Aylin', action: 'open', text: '', href: '/web/conversations/group' },
    ]);
});

