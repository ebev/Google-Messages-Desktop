// Injected into the main webview on load (including subframes) via
// `initialization_script_for_all_frames`; embedded into the binary with
// `include_str!` in lib.rs. Two placeholder tokens in the "State" section are
// replaced with the persisted settings before injection.
//
// What it does:
//  - Disables WebAuthn/passkeys so Google Sign-In skips broken embedded-webview
//    passkey prompts and goes straight to "Approve on another device" / password
//  - Observes the page title + conversation list for unread changes and calls
//    set_tray_badge
//  - Adds a gear button that opens the app settings window
//  - Routes target="_blank" links (in-window for Messages, OS browser otherwise)
//  - Wraps the Notification API (native bridge, "Show notifications" setting)
//  - Detects "open on another computer", reports the connection state to the
//    tray popover, and runs the background heartbeat
//
// Layout: every function is declared first (grouped by feature), then shared
// state, then the startup code that wires everything together.
(function () {
    // =====================================================================
    // Functions
    // =====================================================================

    // --- IPC & generic helpers ---
    function invoke(cmd, args) {
        if (window.__TAURI_INTERNALS__) {
            return window.__TAURI_INTERNALS__.invoke(cmd, args);
        }
        return Promise.reject(new Error('Tauri IPC unavailable'));
    }

    // Fire-and-forget invoke for commands whose failure is not actionable.
    function send(cmd, args) {
        invoke(cmd, args).catch(function () {});
    }

    function onMessagesHost() {
        return location.host === MESSAGES_HOST;
    }

    function isInAppHost(host) {
        return host === MESSAGES_HOST || host === 'accounts.google.com';
    }

    function onTrustedOrigin() {
        return isInAppHost(location.host);
    }

    function isElementVisible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        return !!(r && r.width > 0 && r.height > 0);
    }

    // Returns the first element matched by any selector (tried in order) that
    // also passes the optional predicate. Only the first match of each
    // selector is considered.
    function queryFirst(selectors, predicate) {
        for (let i = 0; i < selectors.length; i++) {
            const el = document.querySelector(selectors[i]);
            if (el && (!predicate || predicate(el))) return el;
        }
        return null;
    }

    function childText(el, selector) {
        if (!el) return '';
        const child = el.querySelector(selector);
        return child && child.textContent ? child.textContent.trim() : '';
    }

    function styledElement(tag, css, text) {
        const el = document.createElement(tag);
        el.style.cssText = css;
        if (text) el.textContent = text;
        return el;
    }

    // --- Disable WebAuthn / Passkeys (runs in every frame) ---
    // Embedded webviews (WKWebView on macOS, WebKitGTK on Linux, WebView2 on
    // Windows) cannot satisfy third-party Relying Party / Associated Domain
    // attestation for google.com, so passkey challenges fail after the user
    // enters their email. By reporting that platform authenticators and
    // PublicKeyCredential are unavailable in every frame, accounts.google.com
    // skips the broken passkey step and goes directly to "Approve on another
    // device" (Google Prompt) or password sign-in.
    function resolveFalse() {
        return Promise.resolve(false);
    }

    function rejectPublicKeyRequests(method) {
        const orig = navigator.credentials[method];
        if (!orig) return;
        navigator.credentials[method] = function (options) {
            if (options && options.publicKey) {
                return Promise.reject(
                    new DOMException('Passkeys are not supported in this embedded webview.', 'NotSupportedError')
                );
            }
            return orig.apply(navigator.credentials, arguments);
        };
    }

    function disablePasskeys() {
        try {
            const pkc = window.PublicKeyCredential;
            if (pkc) {
                if (typeof pkc.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
                    pkc.isUserVerifyingPlatformAuthenticatorAvailable = resolveFalse;
                }
                if (typeof pkc.isConditionalMediationAvailable === 'function') {
                    pkc.isConditionalMediationAvailable = resolveFalse;
                }
                if (typeof pkc.getClientCapabilities === 'function') {
                    pkc.getClientCapabilities = function () {
                        return Promise.resolve({
                            conditionalCreate: false,
                            conditionalGet: false,
                            hybridTransport: false,
                            passkeyPlatformAuthenticator: false,
                            relatedOrigins: false,
                            signalAllAcceptedCredentials: false,
                            signalCurrentUserDetails: false,
                            signalUnknownCredential: false,
                            userVerifyingPlatformAuthenticator: false,
                        });
                    };
                }
            }
            try {
                delete window.PublicKeyCredential;
            } catch (_) {
                Object.defineProperty(window, 'PublicKeyCredential', {
                    value: undefined,
                    configurable: true,
                    writable: true,
                });
            }
            if (navigator.credentials) {
                rejectPublicKeyRequests('get');
                rejectPublicKeyRequests('create');
            }
        } catch (_) {}
    }

    // --- Unread badge & notification sync (title + DOM conversation list) ---
    function parseUnread(title) {
        const m = (title || '').match(/\((\d+)\)/);
        return m ? parseInt(m[1], 10) : 0;
    }

    function getConversationTitle(el) {
        return childText(el, '[data-e2e-conversation-name], .name, h2, h3');
    }

    function getConversationSnippet(el) {
        return childText(el, 'mws-conversation-snippet, [data-e2e-conversation-snippet], .snippet');
    }

    // Outgoing replies ("You: ...") mean the user already replied (e.g. from phone).
    function isOutgoingSnippet(snippet) {
        return /^You\s*:/i.test(snippet);
    }

    function isConversationRowSelected(el) {
        return !!(
            el.classList && el.classList.contains('selected') ||
            el.getAttribute('aria-selected') === 'true' ||
            el.querySelector('.selected, [aria-selected="true"]')
        );
    }

    function isConversationItemUnread(el) {
        if (!el) return false;
        if (isOutgoingSnippet(getConversationSnippet(el))) {
            return false;
        }
        const e2eAttr = el.getAttribute('data-e2e-is-unread');
        if (e2eAttr === 'true') return true;
        if (e2eAttr === 'false') return false;
        if (el.querySelector('[data-e2e-is-unread="true"]')) return true;
        if (el.querySelector('[data-e2e-is-unread="false"]')) return false;
        if (el.classList && el.classList.contains('unread')) return true;
        if (el.querySelector('.unread, .unread-badge, [data-e2e-unread-badge]')) return true;

        const ariaNodes = el.querySelectorAll('[aria-label]');
        let aria = el.getAttribute('aria-label') || '';
        for (let i = 0; i < ariaNodes.length; i++) {
            aria += ' ' + (ariaNodes[i].getAttribute('aria-label') || '');
        }
        if (/\bunread\b/i.test(aria)) return true;

        const textEl = el.querySelector('[data-e2e-conversation-snippet], mws-conversation-snippet, [data-e2e-conversation-name], .name');
        if (textEl && window.getComputedStyle) {
            const fw = parseInt(window.getComputedStyle(textEl).fontWeight, 10);
            if (fw >= 600) return true;
        }
        return false;
    }

    function inspectDomConversations() {
        const items = document.querySelectorAll('mws-conversation-list-item');
        const allTitles = new Set();
        const unreadTitles = new Set();
        let firstPreview = null;
        let topOrSelectedRepliedByYou = false;

        for (let i = 0; i < items.length; i++) {
            const el = items[i];
            const title = getConversationTitle(el);
            const snip = getConversationSnippet(el);
            if (title) allTitles.add(title);
            const isSelected = isConversationRowSelected(el);
            if ((i === 0 || isSelected) && isOutgoingSnippet(snip)) {
                topOrSelectedRepliedByYou = true;
            }
            if (isConversationItemUnread(el)) {
                if (title) unreadTitles.add(title);
                if (!firstPreview && (title || snip)) {
                    firstPreview = {
                        title: title || APP_TITLE,
                        body: snip || 'New unread message'
                    };
                }
            }
        }
        return {
            totalItems: items.length,
            unreadCount: unreadTitles.size,
            allTitles: allTitles,
            unreadTitles: unreadTitles,
            firstPreview: firstPreview,
            topOrSelectedRepliedByYou: topOrSelectedRepliedByYou
        };
    }

    function resetUnreadTracking() {
        lastTitleRawCount = 0;
        sawDomUnread = false;
        notifClosedByAppSinceIncrease = false;
    }

    function computeEffectiveUnread(titleCount, domInfo) {
        if (titleCount === 0) {
            resetUnreadTracking();
            return 0;
        }

        if (titleCount > lastTitleRawCount) {
            lastTitleRawCount = titleCount;
            notifClosedByAppSinceIncrease = false;
            if (domInfo.unreadCount > 0) {
                sawDomUnread = true;
            }
        }

        if (domInfo.totalItems > 0) {
            if (domInfo.unreadCount > 0) {
                sawDomUnread = true;
                return Math.min(titleCount, domInfo.unreadCount);
            }
            // All sidebar items are now read in the DOM, or the user replied on
            // their phone, or Google Messages closed its notification: clear the
            // stale unfocused (N) title count.
            if (sawDomUnread || notifClosedByAppSinceIncrease || domInfo.topOrSelectedRepliedByYou) {
                if (/^\(\d+\)\s*/.test(document.title)) {
                    document.title = document.title.replace(/^\(\d+\)\s*/, '');
                }
                resetUnreadTracking();
                return 0;
            }
        } else if (notifClosedByAppSinceIncrease) {
            return 0;
        }

        return titleCount;
    }

    function closeNotificationEntry(entry, notifyBackend) {
        if (!entry) return;
        activeNotifications.delete(entry.id);
        if (notifyBackend) {
            send('close_native_notification', { id: entry.id });
        }
    }

    // Closes every tracked message (non-takeover) notification that passes the
    // optional predicate.
    function closeMessageNotifications(predicate, notifyBackend) {
        const toClose = [];
        activeNotifications.forEach(function (entry) {
            if (entry.kind !== 'takeover' && (!predicate || predicate(entry))) {
                toClose.push(entry);
            }
        });
        for (let i = 0; i < toClose.length; i++) {
            closeNotificationEntry(toClose[i], notifyBackend);
        }
    }

    function hasMessageNotifications() {
        let found = false;
        activeNotifications.forEach(function (entry) {
            if (entry.kind !== 'takeover') found = true;
        });
        return found;
    }

    function clearAllMessageNotifications() {
        if (pendingFallbackTimer) {
            clearTimeout(pendingFallbackTimer);
            pendingFallbackTimer = null;
        }
        closeMessageNotifications(null, false);
        send('clear_native_notifications');
    }

    // Closes notifications for conversations the sidebar now shows as read.
    // Only acts on a positive signal: the notification's title must match a
    // sidebar conversation that is present and not unread. A title with no
    // matching row (group chats titled by sender, rows not rendered yet) is
    // left alone, and so is anything newer than the grace period, because the
    // notification can arrive before the sidebar row flips to unread.
    function pruneReadConversationNotifications(domInfo) {
        const now = Date.now();
        closeMessageNotifications(function (entry) {
            return now - entry.createdAt >= PRUNE_GRACE_MS &&
                domInfo.allTitles.has(entry.title) &&
                !domInfo.unreadTitles.has(entry.title);
        }, true);
    }

    // Safety-net notification for an unread increase that the web app did not
    // announce with its own Notification.
    function showUnreadFallbackNotification(count) {
        pendingFallbackTimer = null;
        if (Date.now() - lastWebNotifAt < 3000) return;
        if (lastUnreadCount === 0 || notifClosedByAppSinceIncrease) return;
        if (detectOtherSession()) return;
        const preview = inspectDomConversations().firstPreview;
        const title = preview ? preview.title : APP_TITLE;
        const body = preview
            ? preview.body
            : (count === 1 ? 'You have 1 unread message' : 'You have ' + count + ' unread messages');
        dispatchNotification(title, body, 'message', {
            tag: preview && preview.title ? ('gm-conv-' + preview.title) : 'gm-unread-fallback'
        });
    }

    function syncBadge() {
        syncRecentConversations();
        // The sidebar scan is the expensive part and is only needed while the
        // title reports unread messages, so skip it in the common idle case.
        const titleCount = parseUnread(document.title);
        const domInfo = titleCount > 0 ? inspectDomConversations() : null;
        const count = computeEffectiveUnread(titleCount, domInfo);

        const changed = count !== lastUnreadCount;

        if (count === 0) {
            // Clear once when the count drops to 0, and afterwards only if a
            // message notification slipped in without the count changing.
            // (A takeover notification alone must not trigger this.)
            if (changed || hasMessageNotifications()) {
                clearAllMessageNotifications();
            }
        } else if (domInfo.unreadCount > 0) {
            pruneReadConversationNotifications(domInfo);
        }

        if (!changed) return;
        const prev = lastUnreadCount;
        lastUnreadCount = count;
        send('set_tray_badge', { count });
        if (count === 0) return;

        // Only when the unread count increased while the window is
        // unfocused/hidden; the 1.5s delay gives the web app time to fire its
        // own Notification first.
        if (prev !== null && count > prev && window.__GM_SHOW_NOTIFICATIONS !== false && !document.hasFocus()) {
            if (pendingFallbackTimer) clearTimeout(pendingFallbackTimer);
            pendingFallbackTimer = setTimeout(function () {
                showUnreadFallbackNotification(count);
            }, 1500);
        }
    }

    function scheduleBadgeSync() {
        if (badgeSyncTimer) return;
        badgeSyncTimer = setTimeout(function () {
            badgeSyncTimer = null;
            syncBadge();
        }, 120);
    }

    function syncBadgeOnFocus() {
        syncBadge();
        setTimeout(syncBadge, 350);
        setTimeout(syncBadge, 1000);
    }

    function observeTitle() {
        const titleEl = document.querySelector('title');
        if (titleEl && titleEl !== observedTitleEl) {
            observedTitleEl = titleEl;
            titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
            syncBadge();
        } else if (!titleEl) {
            setTimeout(observeTitle, 500);
        }
        if (document.head) {
            titleObserver.observe(document.head, { childList: true });
        }
        if (document.body) {
            convObserver.observe(document.body, {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: ['data-e2e-is-unread', 'class', 'aria-label']
            });
        }
    }

    // --- Settings gear, docked left of the Google account avatar ---
    // The avatar is looked up by stable-ish attributes and re-checked as the
    // SPA re-renders; if it can't be found, fall back to a fixed position
    // near where it normally sits (top-right, left of the avatar).
    function openSettings() {
        invoke('open_settings').catch(function (err) {
            console.error('[gm] open_settings failed:', err);
        });
    }

    function setGearHover(btn, hovered) {
        btn.style.opacity = hovered ? '1' : '.82';
        btn.style.setProperty('background', hovered ? 'rgba(128,128,128,.32)' : 'rgba(128,128,128,.2)', 'important');
    }

    function makeGear() {
        const btn = document.createElement('button');
        btn.id = GEAR_ID;
        btn.type = 'button';
        btn.title = 'App settings';
        btn.setAttribute('aria-label', 'App settings');

        const svgNs = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNs, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '22');
        svg.setAttribute('height', '22');
        svg.setAttribute('fill', 'currentColor');
        svg.setAttribute('aria-hidden', 'true');
        svg.style.cssText =
            'width:22px !important;height:22px !important;min-width:22px !important;min-height:22px !important;' +
            'display:block !important;flex-shrink:0 !important;pointer-events:none !important;';

        const path = document.createElementNS(svgNs, 'path');
        path.setAttribute('d', GEAR_ICON_PATH);
        svg.appendChild(path);
        btn.appendChild(svg);

        btn.addEventListener('mouseenter', function () { setGearHover(btn, true); });
        btn.addEventListener('mouseleave', function () { setGearHover(btn, false); });
        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            openSettings();
        });
        return btn;
    }

    function findAvatar() {
        const els = document.querySelectorAll(
            'a[aria-label*="Google Account"], a[href*="accounts.google.com"], a[href*="SignOutOptions"], ' +
            // Signed out, the same corner holds a "Sign in" button instead.
            'mw-ogbaccountswitcher button, button.sign-in');
        for (let i = 0; i < els.length; i++) {
            const r = els[i].getBoundingClientRect();
            if (r.width > 0 && r.top >= 0 && r.top < 150) return els[i];
        }
        return null;
    }

    // Cheap when already anchored (three property checks), so calling it on
    // every body mutation is fine — it keeps the gear alive across SPA
    // re-renders.
    function placeGear() {
        let btn = document.getElementById(GEAR_ID);
        if (btn && btn.isConnected && btn.dataset.anchored === '1') return;
        if (!btn) btn = makeGear();
        const avatar = findAvatar();
        if (avatar && avatar.parentElement) {
            btn.style.cssText = GEAR_BASE_CSS +
                'vertical-align:middle;align-self:center;margin:0 8px;';
            avatar.parentElement.insertBefore(btn, avatar);
            btn.dataset.anchored = '1';
        } else if (!btn.isConnected) {
            btn.style.cssText = GEAR_BASE_CSS +
                'position:fixed;top:calc(var(--gm-titlebar-h, 0px) + 14px);right:64px;z-index:2147483645;';
            btn.dataset.anchored = '0';
            document.body.appendChild(btn);
        }
    }

    // --- Desktop UI polish: suppress browser overscroll & ghost-dragging ---
    function injectDesktopStyles() {
        if (document.getElementById('gm-desktop-polish')) return;
        const style = document.createElement('style');
        style.id = 'gm-desktop-polish';
        style.textContent =
            'html, body { overscroll-behavior: none !important; }' +
            'img, button, [role="tab"], [role="menuitem"] {' +
            '  -webkit-user-drag: none; user-select: none;' +
            '}' +
            'a, [role="button"] {' +
            '  -webkit-user-drag: none;' +
            '}';
        (document.head || document.documentElement).appendChild(style);
    }

    // --- Overlay titlebar (drag strip + Windows caption buttons) ---
    function makeSvgIcon(buildChildren) {
        const svgNs = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNs, 'svg');
        svg.setAttribute('viewBox', '0 0 10 10');
        svg.setAttribute('aria-hidden', 'true');
        buildChildren(svg, svgNs);
        return svg;
    }

    function makeTitlebarButton(id, className, label, iconFactory, onClick) {
        const btn = document.createElement('button');
        btn.id = id;
        btn.type = 'button';
        btn.className = className;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.setAttribute('data-tauri-drag-region', 'false');
        if (iconFactory) {
            btn.appendChild(iconFactory());
        }
        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            onClick();
        });
        return btn;
    }

    function makeMinimizeIcon() {
        return makeSvgIcon(function (svg, ns) {
            const line = document.createElementNS(ns, 'line');
            line.setAttribute('x1', '0');
            line.setAttribute('y1', '5');
            line.setAttribute('x2', '10');
            line.setAttribute('y2', '5');
            line.setAttribute('stroke', 'currentColor');
            line.setAttribute('stroke-width', '1');
            svg.appendChild(line);
        });
    }

    function makeMaximizeIcon() {
        const svg = makeSvgIcon(function (el, ns) {
            const rect = document.createElementNS(ns, 'rect');
            rect.setAttribute('x', '0.5');
            rect.setAttribute('y', '0.5');
            rect.setAttribute('width', '9');
            rect.setAttribute('height', '9');
            rect.setAttribute('fill', 'none');
            rect.setAttribute('stroke', 'currentColor');
            rect.setAttribute('stroke-width', '1');
            el.appendChild(rect);
        });
        svg.dataset.icon = 'maximize';
        return svg;
    }

    function makeRestoreIcon() {
        const svg = makeSvgIcon(function (el, ns) {
            const back = document.createElementNS(ns, 'path');
            back.setAttribute('d', 'M2.5 2.5V0.5H9.5V7.5H7.5');
            back.setAttribute('fill', 'none');
            back.setAttribute('stroke', 'currentColor');
            back.setAttribute('stroke-width', '1');
            el.appendChild(back);
            const front = document.createElementNS(ns, 'rect');
            front.setAttribute('x', '0.5');
            front.setAttribute('y', '2.5');
            front.setAttribute('width', '7');
            front.setAttribute('height', '7');
            front.setAttribute('fill', 'none');
            front.setAttribute('stroke', 'currentColor');
            front.setAttribute('stroke-width', '1');
            el.appendChild(front);
        });
        svg.dataset.icon = 'restore';
        return svg;
    }

    function makeCloseIcon() {
        return makeSvgIcon(function (svg, ns) {
            const path = document.createElementNS(ns, 'path');
            path.setAttribute('d', 'M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5');
            path.setAttribute('stroke', 'currentColor');
            path.setAttribute('stroke-width', '1.1');
            svg.appendChild(path);
        });
    }

    function updateMaximizeButton() {
        const btn = document.getElementById('gm-tb-maximize');
        if (!btn) return;
        const label = titlebarMaximized ? 'Restore' : 'Maximize';
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.dataset.state = titlebarMaximized ? 'maximized' : 'normal';
        const maxSvg = btn.querySelector('svg[data-icon="maximize"]');
        const restoreSvg = btn.querySelector('svg[data-icon="restore"]');
        if (maxSvg) maxSvg.style.display = titlebarMaximized ? 'none' : 'block';
        if (restoreSvg) restoreSvg.style.display = titlebarMaximized ? 'block' : 'none';
    }

    function injectTitlebarStyles() {
        if (!hasOverlayTitlebar) return;
        const root = document.documentElement;
        if (root) {
            root.classList.add('gm-overlay-titlebar');
            root.classList.add(titlebarMode === 'macos' ? 'gm-overlay-macos' : 'gm-overlay-windows');
            if (onMessagesHost()) {
                root.classList.add('gm-messages-host');
            }
            root.style.setProperty('--gm-zoom', String(titlebarZoom));
        }
        if (document.getElementById(TITLEBAR_STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = TITLEBAR_STYLE_ID;
        style.textContent =
            'html.gm-overlay-macos { --gm-titlebar-base-h: ' + TITLEBAR_HEIGHT_MAC + 'px; }' +
            'html.gm-overlay-windows { --gm-titlebar-base-h: ' + TITLEBAR_HEIGHT_WIN + 'px; }' +
            'html.gm-overlay-titlebar {' +
            '  --gm-titlebar-h: calc(var(--gm-titlebar-base-h) / var(--gm-zoom, 1));' +
            '  box-sizing: border-box !important;' +
            '  padding-top: var(--gm-titlebar-h) !important;' +
            '}' +
            'html.gm-overlay-titlebar > body {' +
            '  margin-top: 0 !important;' +
            '  box-sizing: border-box !important;' +
            '}' +
            'html.gm-overlay-titlebar.gm-messages-host {' +
            '  height: 100% !important;' +
            '}' +
            'html.gm-overlay-titlebar.gm-messages-host > body {' +
            '  height: 100% !important;' +
            '  max-height: 100% !important;' +
            '}' +
            'html.gm-overlay-titlebar mw-app, html.gm-overlay-titlebar mws-app {' +
            '  height: 100% !important;' +
            '  max-height: calc(100vh - var(--gm-titlebar-h)) !important;' +
            '}' +
            '#' + TITLEBAR_ID + ' {' +
            '  position: fixed;' +
            '  top: 0;' +
            '  left: 0;' +
            '  right: 0;' +
            '  height: var(--gm-titlebar-h);' +
            '  z-index: 2147483646;' +
            '  display: flex;' +
            '  align-items: stretch;' +
            '  justify-content: flex-end;' +
            '  background: var(--gm-tb-bg, #ffffff);' +
            '  color: var(--gm-tb-fg, #1f1f1f);' +
            '  user-select: none;' +
            '  -webkit-user-select: none;' +
            '  box-sizing: border-box;' +
            '}' +
            '#gm-titlebar-drag {' +
            '  flex: 1 1 auto;' +
            '  height: 100%;' +
            '  min-width: 0;' +
            '  cursor: default;' +
            '}' +
            '#gm-titlebar-controls {' +
            '  display: flex;' +
            '  align-items: stretch;' +
            '  height: 100%;' +
            '  flex-shrink: 0;' +
            '}' +
            '#gm-titlebar-controls button.gm-tb-btn {' +
            '  width: calc(46px / var(--gm-zoom, 1));' +
            '  min-width: 0;' +
            '  height: 100%;' +
            '  min-height: 0;' +
            '  margin: 0;' +
            '  padding: 0;' +
            '  border: none;' +
            '  border-radius: 0;' +
            '  outline: none;' +
            '  background: transparent;' +
            '  color: inherit;' +
            '  display: inline-flex;' +
            '  align-items: center;' +
            '  justify-content: center;' +
            '  cursor: default;' +
            '  box-sizing: border-box;' +
            '  transition: background-color .1s ease;' +
            '}' +
            '#gm-titlebar-controls button.gm-tb-btn:hover {' +
            '  background: var(--gm-tb-hover, rgba(0, 0, 0, .06));' +
            '}' +
            '#gm-titlebar-controls button.gm-tb-btn:active {' +
            '  background: var(--gm-tb-active, rgba(0, 0, 0, .12));' +
            '}' +
            '#gm-titlebar-controls button.gm-tb-btn.gm-tb-close:hover {' +
            '  background: #c42b1c !important;' +
            '  color: #ffffff !important;' +
            '}' +
            '#gm-titlebar-controls button.gm-tb-btn.gm-tb-close:active {' +
            '  background: #b2271a !important;' +
            '  color: #ffffff !important;' +
            '}' +
            '#gm-titlebar-controls button.gm-tb-btn svg {' +
            '  width: calc(10px / var(--gm-zoom, 1));' +
            '  height: calc(10px / var(--gm-zoom, 1));' +
            '  display: block;' +
            '  flex-shrink: 0;' +
            '  pointer-events: none;' +
            '}';
        (document.head || document.documentElement).appendChild(style);
    }

    function parseOpaqueColor(css) {
        if (!css || typeof css !== 'string') return null;
        const m = css.match(
            /^rgba?\(\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+%?))?|\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?)\s*\)$/i
        );
        if (!m) return null;
        const r = Number(m[1]);
        const g = Number(m[2] !== undefined ? m[2] : m[5]);
        const b = Number(m[3] !== undefined ? m[3] : m[6]);
        const rawA = m[4] !== undefined ? m[4] : m[7];
        let a = 1;
        if (rawA !== undefined) {
            a = rawA.endsWith('%') ? Number(rawA.slice(0, -1)) / 100 : Number(rawA);
        }
        if (isNaN(r) || isNaN(g) || isNaN(b) || isNaN(a) || a < 0.9) return null;
        const cr = Math.max(0, Math.min(255, Math.round(r)));
        const cg = Math.max(0, Math.min(255, Math.round(g)));
        const cb = Math.max(0, Math.min(255, Math.round(b)));
        return { r: cr, g: cg, b: cb, css: 'rgb(' + cr + ', ' + cg + ', ' + cb + ')' };
    }

    function isColorDark(c) {
        return (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255 < 0.5;
    }

    function hasDarkHint(el) {
        if (!el) return false;
        if (el.classList && (el.classList.contains('dark-mode') || el.classList.contains('dark'))) {
            return true;
        }
        const theme = el.getAttribute && (el.getAttribute('theme') || el.getAttribute('data-theme'));
        return theme ? /^dark$/i.test(theme.trim()) : false;
    }

    function hasLightHint(el) {
        if (!el) return false;
        if (el.classList && el.classList.contains('light-mode')) {
            return true;
        }
        const theme = el.getAttribute && (el.getAttribute('theme') || el.getAttribute('data-theme'));
        return theme ? /^light$/i.test(theme.trim()) : false;
    }

    function detectDarkThemeHint() {
        if (hasDarkHint(document.body) || hasDarkHint(document.documentElement)) return true;
        if (hasLightHint(document.body) || hasLightHint(document.documentElement)) return false;
        return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    }

    function sampleOpaqueAt(x, y) {
        if (typeof document.elementsFromPoint !== 'function' || !window.getComputedStyle) {
            return null;
        }
        let stack;
        try {
            stack = document.elementsFromPoint(x, y);
        } catch (_) {
            return null;
        }
        if (!stack) return null;
        const skipTags = {
            BUTTON: true, A: true, IMG: true, SVG: true, PATH: true,
            INPUT: true, TEXTAREA: true, CANVAS: true, VIDEO: true, IFRAME: true,
        };
        for (let i = 0; i < stack.length; i++) {
            const el = stack[i];
            if (!el || el.nodeType !== 1) continue;
            if (el.id === TITLEBAR_ID || el.id === TAKEOVER_MODAL_ID || el.id === GEAR_ID) continue;
            if (el.closest && el.closest('#' + TITLEBAR_ID + ', #' + TAKEOVER_MODAL_ID + ', #' + GEAR_ID + ', .cdk-overlay-container')) {
                continue;
            }
            if (skipTags[el.tagName]) continue;
            const role = el.getAttribute && el.getAttribute('role');
            if (role === 'button' || role === 'alert' || role === 'status') continue;
            if (el !== document.body && el !== document.documentElement) {
                const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                if (!r || r.width < 120 || r.height < 36) continue;
            }
            const parsed = parseOpaqueColor(window.getComputedStyle(el).backgroundColor);
            if (parsed) return parsed;
        }
        return null;
    }

    function sampleBaseBackground() {
        if (window.getComputedStyle) {
            const candidates = [
                document.querySelector('mw-app'),
                document.querySelector('mws-app'),
                document.body,
                document.documentElement,
            ];
            for (let i = 0; i < candidates.length; i++) {
                const el = candidates[i];
                if (!el) continue;
                const parsed = parseOpaqueColor(window.getComputedStyle(el).backgroundColor);
                if (parsed) return parsed;
            }
        }
        return detectDarkThemeHint() ? DARK_FALLBACK_COLOR : LIGHT_FALLBACK_COLOR;
    }

    function syncTitlebarTheme() {
        if (!hasOverlayTitlebar) return;
        const bar = document.getElementById(TITLEBAR_ID);
        if (!bar) return;

        const winW = window.innerWidth || 800;
        const barH = (titlebarMode === 'macos' ? TITLEBAR_HEIGHT_MAC : TITLEBAR_HEIGHT_WIN) / (titlebarZoom || 1);
        const sampleY = Math.round(barH + 6);
        let bgCss = null;
        let dark = false;

        if (onMessagesHost() && typeof document.elementsFromPoint === 'function' && winW >= 500) {
            const sidebar = document.querySelector('mw-main-nav, mws-conversations-list');
            const rect = sidebar && sidebar.getBoundingClientRect ? sidebar.getBoundingClientRect() : null;
            if (rect && rect.left <= 8 && rect.right >= 160 && rect.right <= winW - 160 && rect.top <= sampleY + 40) {
                const splitX = Math.round(rect.right);
                const leftColor = sampleOpaqueAt(Math.max(8, Math.min(splitX - 8, 24)), sampleY);
                const rightColor = sampleOpaqueAt(Math.min(winW - 8, splitX + 24), sampleY);
                if (leftColor && rightColor && leftColor.css !== rightColor.css && isColorDark(leftColor) === isColorDark(rightColor)) {
                    bgCss = 'linear-gradient(to right, ' + leftColor.css + ' 0, ' + leftColor.css + ' ' + splitX + 'px, ' +
                        rightColor.css + ' ' + splitX + 'px, ' + rightColor.css + ' 100%)';
                    dark = isColorDark(rightColor);
                }
            }
        }

        if (!bgCss) {
            const bg = sampleOpaqueAt(Math.max(16, Math.floor(winW / 2)), sampleY) || sampleBaseBackground();
            bgCss = bg.css;
            dark = isColorDark(bg);
        }

        bar.style.setProperty('--gm-tb-bg', bgCss);
        bar.style.setProperty('--gm-tb-fg', dark ? '#e3e3e3' : '#1f1f1f');
        bar.style.setProperty('--gm-tb-hover', dark ? 'rgba(255, 255, 255, .08)' : 'rgba(0, 0, 0, .06)');
        bar.style.setProperty('--gm-tb-active', dark ? 'rgba(255, 255, 255, .14)' : 'rgba(0, 0, 0, .12)');
        bar.setAttribute('data-theme', dark ? 'dark' : 'light');
    }

    function scheduleTitlebarThemeSync() {
        if (!hasOverlayTitlebar || titlebarThemeTimer) return;
        titlebarThemeTimer = setTimeout(function () {
            titlebarThemeTimer = null;
            syncTitlebarTheme();
        }, 80);
    }

    function scheduleTitlebarThemeResize() {
        if (!hasOverlayTitlebar || titlebarResizeRaf) return;
        const schedule = typeof window.requestAnimationFrame === 'function'
            ? window.requestAnimationFrame.bind(window)
            : function (cb) { return setTimeout(cb, 16); };
        titlebarResizeRaf = schedule(function () {
            titlebarResizeRaf = null;
            syncTitlebarTheme();
        });
    }

    function ensureTitlebar() {
        if (!hasOverlayTitlebar || !document.body) return;
        const existing = document.getElementById(TITLEBAR_ID);
        if (existing && existing.isConnected) return;
        if (existing) existing.remove();

        const bar = document.createElement('div');
        bar.id = TITLEBAR_ID;
        bar.setAttribute('data-os', titlebarMode);

        const drag = document.createElement('div');
        drag.id = 'gm-titlebar-drag';
        drag.setAttribute('data-tauri-drag-region', 'deep');
        bar.appendChild(drag);

        if (titlebarMode === 'windows') {
            const controls = document.createElement('div');
            controls.id = 'gm-titlebar-controls';
            controls.setAttribute('data-tauri-drag-region', 'false');

            const minBtn = makeTitlebarButton(
                'gm-tb-minimize',
                'gm-tb-btn',
                'Minimize',
                makeMinimizeIcon,
                function () { send('plugin:window|minimize'); }
            );
            const maxBtn = makeTitlebarButton(
                'gm-tb-maximize',
                'gm-tb-btn',
                'Maximize',
                null,
                function () {
                    invoke('plugin:window|toggle_maximize')
                        .then(function () { return invoke('plugin:window|is_maximized'); })
                        .then(function (max) {
                            if (typeof max === 'boolean') syncWindowChrome({ maximized: max });
                        })
                        .catch(function () {});
                }
            );
            maxBtn.appendChild(makeMaximizeIcon());
            maxBtn.appendChild(makeRestoreIcon());
            const closeBtn = makeTitlebarButton(
                'gm-tb-close',
                'gm-tb-btn gm-tb-close',
                'Close',
                makeCloseIcon,
                function () { send('plugin:window|close'); }
            );

            controls.appendChild(minBtn);
            controls.appendChild(maxBtn);
            controls.appendChild(closeBtn);
            bar.appendChild(controls);
        }

        document.body.appendChild(bar);
        updateMaximizeButton();
        syncTitlebarTheme();
    }

    function syncWindowChrome(state) {
        if (!state || typeof state !== 'object') return;
        let zoomChanged = false;
        if (typeof state.zoom === 'number' && isFinite(state.zoom) && state.zoom > 0) {
            zoomChanged = state.zoom !== titlebarZoom;
            titlebarZoom = state.zoom;
            if (document.documentElement) {
                document.documentElement.style.setProperty('--gm-zoom', String(titlebarZoom));
            }
        }
        if (typeof state.maximized === 'boolean') {
            titlebarMaximized = state.maximized;
            updateMaximizeButton();
        }
        if (zoomChanged && hasOverlayTitlebar) {
            syncTitlebarTheme();
        }
    }

    function preventGhostDrag(e) {
        const t = e.target;
        if (t && (t.tagName === 'IMG' || t.tagName === 'A' || (t.closest && t.closest('a, button, [role="button"]')))) {
            e.preventDefault();
        }
    }

    // --- Drag cursor feedback for file drops ---
    // The app turns off Tauri's drag-drop handler so dropped files reach the
    // page. Without it, WebKit reports the page's drop effect back to wry,
    // and that decides the drag cursor (the "+" copy badge on macOS). Asking
    // for "copy" on file drags brings the badge back. No preventDefault and
    // no stopPropagation: the page's own dragover handling and the native
    // drop must run exactly as before.
    function showCopyCursorForFiles(e) {
        const dt = e.dataTransfer;
        if (dt && dt.types && Array.prototype.indexOf.call(dt.types, 'Files') !== -1) {
            dt.dropEffect = 'copy';
        }
    }

    // --- Route external & target="_blank" / window.open links ---
    // Handle link navigations so the main window stays on Google Messages:
    //   - messages.google.com (Messages / Calls / Voicemail) -> navigate in the
    //     same window, so they behave like tabs.
    //   - any other non-auth site (e.g. fi.google.com/account or links inside
    //     messages) -> open in the OS default browser via open_external, even if
    //     the anchor omits target="_blank" or sits inside a Shadow DOM.
    function parseUrl(url) {
        try {
            return new URL(url, location.href);
        } catch (e) {
            return null;
        }
    }

    function isHttpUrl(u) {
        return !!u && (u.protocol === 'https:' || u.protocol === 'http:');
    }

    function openExternal(href) {
        invoke('open_external', { url: href })
            .catch(function (e) { console.error('[gm] open_external failed:', e); });
    }

    // Returns true if the link was handled here.
    function route(u) {
        if (!isHttpUrl(u)) {
            return false;
        }
        if (u.host === MESSAGES_HOST) {
            window.location.assign(u.href);
        } else {
            openExternal(u.href);
        }
        return true;
    }

    function findAnchor(e) {
        if (e.target && e.target.closest) {
            const direct = e.target.closest('a[href]');
            if (direct) return direct;
        }
        const path = e.composedPath ? e.composedPath() : [];
        for (let i = 0; i < path.length; i++) {
            const el = path[i];
            if (el && el.tagName === 'A' && el.getAttribute && el.getAttribute('href')) {
                return el;
            }
        }
        return null;
    }

    function handleLinkClick(e) {
        if (!onTrustedOrigin()) return;
        if (e.type === 'auxclick' && e.button !== 1) return;
        const a = findAnchor(e);
        if (!a) return;
        const rawHref = a.getAttribute('href');
        if (!rawHref || rawHref.startsWith('#')) {
            if (e.type === 'auxclick') {
                e.preventDefault();
            }
            return;
        }
        const u = parseUrl(a.href);
        if (!isHttpUrl(u)) return;
        if (e.type === 'auxclick' && isInAppHost(u.host) && a.target !== '_blank') {
            e.preventDefault();
            return;
        }
        if (a.target === '_blank' || e.type === 'auxclick' || !isInAppHost(u.host)) {
            if (route(u)) {
                e.preventDefault();
                e.stopPropagation();
            }
        }
    }

    function routedWindowOpen(url) {
        if (onTrustedOrigin()) {
            const u = url ? parseUrl(url) : null;
            if (u && route(u)) {
                return null;
            }
        }
        return origOpen.apply(window, arguments);
    }

    // --- Cross-platform desktop keyboard shortcuts ---
    // Uses Cmd on macOS and Ctrl on Windows/Linux:
    //   Mod + ,        -> Open Settings window
    //   Mod + N        -> Start a new chat
    //   Mod + F / K    -> Focus conversation search
    //   Mod + 1..9     -> Switch to 1st..9th conversation in sidebar
    //   Mod + = / - / 0 -> Zoom in / out / reset
    //   Mod + R / F5   -> Reload
    function startNewChat() {
        const el = queryFirst(NEW_CHAT_SELECTORS);
        if (!el) return false;
        el.click();
        return true;
    }

    function focusAndSelect(input) {
        input.focus();
        if (input.select) input.select();
    }

    function focusSearch() {
        const visibleInput = queryFirst(SEARCH_INPUT_SELECTORS, function (inp) {
            return inp.offsetParent !== null;
        });
        if (visibleInput) {
            focusAndSelect(visibleInput);
            return true;
        }
        const btn = queryFirst(SEARCH_BUTTON_SELECTORS);
        if (!btn) return false;
        btn.click();
        setTimeout(function () {
            const inp = queryFirst(SEARCH_INPUT_SELECTORS);
            if (inp) focusAndSelect(inp);
        }, 50);
        return true;
    }

    function selectConversationByIndex(idx) {
        let items = document.querySelectorAll(
            'mws-conversation-list-item a, mws-conversation-list-item [role="listitem"], mws-conversation-list-item'
        );
        if (!items || items.length === 0) {
            items = document.querySelectorAll('a[href*="/web/conversations/"]:not([href$="/new"])');
        }
        if (items && items[idx]) {
            const el = items[idx];
            const target = el.querySelector ? (el.querySelector('a') || el) : el;
            target.click();
            return true;
        }
        return false;
    }

    function adjustZoom(action) {
        send('adjust_zoom', { action: action });
    }

    function handleKeydown(e) {
        if (e.key === 'F5' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            window.location.reload();
            return;
        }
        // Suppress browser-only function keys on Windows/Linux (F3 find bar, F7 caret browsing)
        if (!isMac && (e.key === 'F3' || e.key === 'F7')) {
            e.preventDefault();
            return;
        }
        const mod = isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
        if (!mod || e.altKey) return;

        const key = e.key;
        if ((key === 'n' || key === 'N') && !e.shiftKey) {
            if (startNewChat()) {
                e.preventDefault();
            }
        } else if ((key === 'f' || key === 'F' || key === 'k' || key === 'K') && !e.shiftKey) {
            if (focusSearch()) {
                e.preventDefault();
            }
        } else if (!e.shiftKey && key >= '1' && key <= '9') {
            const idx = key.charCodeAt(0) - 49;
            if (selectConversationByIndex(idx)) {
                e.preventDefault();
            }
        } else if (!isMac) {
            // macOS handles Settings, Zoom, and Reload via the native app menu bar;
            // handling them here as well would fire them twice.
            if (key === ',' && !e.shiftKey) {
                e.preventDefault();
                send('open_settings');
            } else if (key === '=' || key === '+') {
                e.preventDefault();
                adjustZoom('in');
            } else if (key === '-' || key === '_') {
                e.preventDefault();
                adjustZoom('out');
            } else if (key === '0' && !e.shiftKey) {
                e.preventDefault();
                adjustZoom('reset');
            } else if ((key === 'r' || key === 'R') && !e.shiftKey) {
                e.preventDefault();
                window.location.reload();
            } else if (/^[pjuosgPJUOSG]$/.test(key)) {
                // Suppress Edge WebView2 print (Ctrl+P), downloads (Ctrl+J),
                // view-source (Ctrl+U), open/save file (Ctrl+O/S), find-next (Ctrl+G)
                e.preventDefault();
            }
        }
    }

    // --- Notifications ---
    function focusAppWindow() {
        send('focus_main_window');
    }

    // Minimal Notification-like object handed back to the web app so its
    // .onclick / addEventListener / .close() calls keep working.
    function createNotificationStub(onAppClose, tag, title, body) {
        const listeners = {};
        return {
            title: String(title || ''),
            body: String(body || ''),
            tag: String(tag || ''),
            onclick: null,
            onshow: null,
            onclose: null,
            onerror: null,
            close: function () {
                if (typeof onAppClose === 'function') {
                    try { onAppClose(); } catch (_) {}
                }
                if (typeof this.onclose === 'function') {
                    try { this.onclose(); } catch (_) {}
                }
                this.dispatchEvent({ type: 'close' });
            },
            addEventListener: function (type, fn) {
                if (!listeners[type]) listeners[type] = [];
                listeners[type].push(fn);
            },
            removeEventListener: function (type, fn) {
                if (!listeners[type]) return;
                listeners[type] = listeners[type].filter(function (f) { return f !== fn; });
            },
            dispatchEvent: function (evt) {
                const list = (evt && listeners[evt.type]) || [];
                for (let i = 0; i < list.length; i++) {
                    try { list[i](evt); } catch (_) {}
                }
                return true;
            }
        };
    }

    // Runs the web app's own click handlers for a notification (they open the
    // conversation), and stops tracking it since the OS dismisses it on click.
    function fireNotificationClick(entry, evt) {
        activeNotifications.delete(entry.id);
        const stub = entry.stub;
        if (typeof stub.onclick === 'function') {
            try { stub.onclick(evt); } catch (_) {}
        }
        stub.dispatchEvent(evt || { type: 'click' });
    }

    // Called from Rust (macOS / Linux) when a native notification is clicked.
    function nativeNotificationClicked(id) {
        const entry = activeNotifications.get(id);
        if (!entry) return;
        fireNotificationClick(entry, { type: 'click', target: entry.stub, preventDefault: function () {} });
    }

    function dispatchNotification(title, body, kind, options) {
        const opts = options || {};
        const normTitle = String(title || APP_TITLE).trim();
        const normBody = String(body || '');
        const effKind = kind || 'message';
        const tag = opts.tag
            ? String(opts.tag)
            : (effKind === 'takeover' ? 'gm-takeover' : ('gm-conv-' + normTitle));
        const id = tag;

        if (window.__GM_SHOW_NOTIFICATIONS === false) {
            return createNotificationStub(null, tag, normTitle, normBody);
        }
        if (effKind === 'message') {
            lastWebNotifAt = Date.now();
        }

        if (activeNotifications.has(id)) {
            closeNotificationEntry(activeNotifications.get(id), true);
        }

        const entry = {
            id: id,
            tag: tag,
            title: normTitle,
            kind: effKind,
            createdAt: Date.now(),
            stub: null
        };

        const stub = createNotificationStub(function () {
            // Invoked when Google Messages Web explicitly calls notification.close()
            // (e.g., when a message is read or replied to on the phone).
            closeNotificationEntry(entry, true);
            if (effKind === 'message') {
                notifClosedByAppSinceIncrease = true;
                scheduleBadgeSync();
                setTimeout(syncBadge, 400);
            }
        }, tag, normTitle, normBody);
        entry.stub = stub;

        activeNotifications.set(id, entry);
        send('send_native_notification', {
            id: id,
            title: normTitle,
            body: normBody,
            kind: effKind,
            // Reply / quick action / mark-as-read buttons are only offered when
            // the title identifies exactly one conversation in the sidebar.
            canReply: effKind === 'message' && findConversationRows(normTitle).length === 1
        });
        return stub;
    }

    // Shared by `new Notification(...)` and `registration.showNotification(...)`.
    function showMessageNotification(title, options) {
        const opts = options || {};
        return dispatchNotification(title, opts.body || '', 'message', opts);
    }

    // Replacement for window.Notification.
    function GMNotification(title, options) {
        return showMessageNotification(title, options);
    }

    function gmRequestPermission() {
        return Promise.resolve('granted');
    }

    function gmPermission() {
        return 'granted';
    }

    function swShowNotification(title, options) {
        showMessageNotification(title, options);
        return Promise.resolve();
    }

    function swGetNotifications(filter) {
        const tagFilter = filter && filter.tag ? String(filter.tag) : null;
        const list = [];
        activeNotifications.forEach(function (entry) {
            if (!tagFilter || entry.tag === tagFilter) {
                list.push(entry.stub);
            }
        });
        return Promise.resolve(list);
    }

    function installNotificationBridge() {
        GMNotification.requestPermission = gmRequestPermission;
        Object.defineProperty(GMNotification, 'permission', { get: gmPermission });
        window.Notification = GMNotification;

        if (typeof window.ServiceWorkerRegistration === 'function' && window.ServiceWorkerRegistration.prototype) {
            window.ServiceWorkerRegistration.prototype.showNotification = swShowNotification;
            window.ServiceWorkerRegistration.prototype.getNotifications = swGetNotifications;
        }
    }

    // --- Quick reply / mark as read from a notification ---
    // Google Messages has no API for this, so these drive the page: open the
    // conversation, then type and send. Nothing is typed until the open
    // conversation is confirmed to be the one the notification was for; on
    // any doubt the action is abandoned and the window is shown instead.
    function waitFor(check, timeoutMs) {
        return new Promise(function (resolve) {
            const deadline = Date.now() + timeoutMs;
            (function poll() {
                let result = null;
                try { result = check(); } catch (_) {}
                if (result) return resolve(result);
                if (Date.now() >= deadline) return resolve(null);
                setTimeout(poll, 100);
            })();
        });
    }

    function findConversationRows(title) {
        const rows = [];
        if (!title) return rows;
        const items = document.querySelectorAll('mws-conversation-list-item');
        for (let i = 0; i < items.length; i++) {
            if (getConversationTitle(items[i]) === title) rows.push(items[i]);
        }
        return rows;
    }

    function conversationRowLink(row) {
        return row.querySelector('a[href*="/web/conversations/"]');
    }

    function normalizeConversationHref(raw) {
        if (!raw || typeof raw !== 'string') return '';
        const trimmed = raw.trim();
        if (!trimmed) return '';
        const u = parseUrl(trimmed);
        if (u && u.host === MESSAGES_HOST && u.pathname.indexOf('/web/conversations/') === 0) {
            return u.pathname;
        }
        return trimmed.indexOf('/web/conversations/') === 0 ? trimmed : '';
    }

    function getConversationHref(row) {
        const link = conversationRowLink(row);
        return link ? normalizeConversationHref(link.getAttribute('href')) : '';
    }

    // True once the page is showing this row's conversation: the URL matches
    // the row's link, or the row is marked selected.
    function isConversationOpen(row) {
        const link = conversationRowLink(row);
        if (link) {
            const u = parseUrl(link.getAttribute('href'));
            if (u && u.pathname === location.pathname) return true;
        }
        return isConversationRowSelected(row);
    }

    function findComposeBox() {
        return queryFirst(COMPOSE_BOX_SELECTORS, isElementVisible);
    }

    function composeText(box) {
        return (box.value !== undefined ? box.value : box.textContent) || '';
    }

    // Sets the text the way typing would, so the page's framework notices.
    function setComposeText(box, text) {
        box.focus();
        if (box.value !== undefined) {
            const proto = box.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
            setter.call(box, text);
        } else {
            box.textContent = text;
        }
        const input = typeof window.InputEvent === 'function'
            ? new window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })
            : new Event('input', { bubbles: true });
        box.dispatchEvent(input);
        box.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Presses Enter in the message box, which is how the page sends by keyboard.
    function pressEnter(box) {
        box.focus();
        ['keydown', 'keypress', 'keyup'].forEach(function (type) {
            box.dispatchEvent(new KeyboardEvent(type, {
                key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
            }));
        });
    }

    // Resolves to true once the page has emptied the box, which it does when
    // it has taken the message.
    function waitForSent(box, timeoutMs) {
        return waitFor(function () { return !composeText(box).trim(); }, timeoutMs);
    }

    // Asks the app for a real Return key press in this window, which the page
    // treats exactly like the user's own. Resolves to false where the app
    // cannot do that.
    function pressEnterNatively(box) {
        box.focus();
        return invoke('press_enter_key').then(
            function (pressed) { return pressed === true; },
            function () { return false; }
        );
    }

    // Sends what is in the message box, trying one way after another until the
    // page empties the box: a real Return key press, the Send button, a
    // simulated Return, and last a real Return with the window showing. Each
    // attempt runs only while the box still holds the text, so the message
    // cannot go out twice.
    function sendComposedMessage(box) {
        const attempts = [
            function () { return pressEnterNatively(box); },
            function () {
                return waitFor(function () { return findSendButton(box); }, SEND_STEP_TIMEOUT_MS).then(function (btn) {
                    if (btn) btn.click();
                    return !!btn;
                });
            },
            function () { pressEnter(box); return true; },
            function () {
                focusAppWindow();
                return waitFor(function () { return document.hasFocus(); }, SEND_STEP_TIMEOUT_MS).then(function () {
                    return pressEnterNatively(box);
                });
            }
        ];
        function attempt(i) {
            if (!composeText(box).trim()) return Promise.resolve(true);
            if (i >= attempts.length) return Promise.resolve(false);
            return Promise.resolve(attempts[i]()).then(function (tried) {
                if (!tried) return attempt(i + 1);
                return waitForSent(box, SEND_STEP_TIMEOUT_MS).then(function (sent) {
                    return sent ? true : attempt(i + 1);
                });
            });
        }
        return attempt(0);
    }

    // A short description of the message box and the buttons around it, for
    // the app's debug log. It carries no message text.
    function describeComposeArea(box) {
        const scope = (box.closest && box.closest('mws-message-compose, mw-message-compose')) || document;
        const buttons = [];
        const found = scope.querySelectorAll('button');
        for (let i = 0; i < found.length && i < 12; i++) {
            const b = found[i];
            buttons.push('<button aria-label="' + (b.getAttribute('aria-label') || '') + '" class="' + (b.className || '') + '"' +
                (b.disabled || b.getAttribute('aria-disabled') === 'true' ? ' disabled' : '') + '>');
        }
        return ('send failed: box=' + box.tagName + ' focused=' + (document.activeElement === box) +
            ' pageFocus=' + document.hasFocus() + ' visibility=' + document.visibilityState +
            ' scope=' + (scope === document ? 'document' : scope.tagName) + ' buttons=' + buttons.join(' ')).slice(0, 1500);
    }

    function findSendButton(box) {
        const scope = (box.closest && box.closest('mws-message-compose, mw-message-compose')) || document;
        for (let i = 0; i < SEND_BUTTON_SELECTORS.length; i++) {
            const btn = scope.querySelector(SEND_BUTTON_SELECTORS[i]);
            if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') return btn;
        }
        return null;
    }

    // Opens the one conversation with this title and resolves to its sidebar
    // row once the page is showing it, or to null if that cannot be confirmed
    // (no row, several rows with the same name, or the page never switched).
    function openConversationByTitle(title) {
        const rows = findConversationRows(title);
        if (rows.length !== 1) return Promise.resolve(null);
        return openConversationRow(rows[0], title);
    }

    // Opens the one sidebar row whose link has this address. Unlike the title
    // lookup above this stays correct when two conversations (say a 1:1 chat
    // and a group thread) display the same name.
    function openConversationByHref(href) {
        const row = findConversationRowByHref(href);
        if (!row) return Promise.resolve(null);
        return openConversationRow(row, '');
    }

    // The row's link identifies the conversation; the title is only a fallback
    // for rows that carry no link.
    function openConversation(title, href) {
        return href ? openConversationByHref(href) : openConversationByTitle(title);
    }

    // Opens this sidebar row's conversation (clicking it, as the user would)
    // and resolves to the row once the page is showing it, or to null if that
    // cannot be confirmed within the timeout. With a title, the row must
    // still carry it, since the list can re-render while we wait. Resolves at
    // once if the conversation is already open.
    function openConversationRow(row, title) {
        if (!isConversationOpen(row)) {
            (conversationRowLink(row) || row).click();
        }
        return waitFor(function () {
            return isConversationOpen(row) && (!title || getConversationTitle(row) === title) ? row : null;
        }, ACTION_TIMEOUT_MS);
    }

    // Tells the user an action from a notification did not go through: shows
    // the window and posts a notification carrying the unsent text.
    function reportActionFailure(title, text, reason) {
        console.warn('[gm] notification action failed:', reason);
        focusAppWindow();
        if (text) {
            dispatchNotification('Reply not sent', 'To ' + title + ': ' + text, 'message', { tag: 'gm-reply-failed' });
        }
        return false;
    }

    // Resolves to true if the message was sent.
    function replyToConversation(title, text, href) {
        const message = String(text || '').trim();
        if (!message) return Promise.resolve(false);
        return openConversation(title, href).then(function (row) {
            if (!row) return reportActionFailure(title, message, 'conversation not found or not confirmed');
            return waitFor(findComposeBox, ACTION_TIMEOUT_MS).then(function (box) {
                if (!box) return reportActionFailure(title, message, 'no message box');
                // Never overwrite or send a draft the user already started.
                if (composeText(box).trim()) return reportActionFailure(title, message, 'message box already has a draft');
                setComposeText(box, message);
                return sendComposedMessage(box).then(function (sent) {
                    if (sent) return true;
                    // The text stays in the box as a draft; the window is
                    // already showing from the last attempt.
                    console.warn('[gm] notification action failed: message box did not clear after send');
                    send('log_page_diagnostic', { message: describeComposeArea(box) });
                    return false;
                });
            });
        });
    }

    // Opening the conversation is what marks it read. Resolves to true if it opened.
    function markConversationRead(title, href) {
        return openConversation(title, href).then(function (row) {
            if (!row) return reportActionFailure(title, '', 'conversation not found or not confirmed');
            scheduleBadgeSync();
            return true;
        });
    }

    // Called from Rust when a notification's reply field or action button is
    // used. `action` is 'reply' (with text) or 'read'.
    function handleNotificationAction(id, title, action, text) {
        activeNotifications.delete(id);
        if (action === 'reply') return replyToConversation(title, text);
        if (action === 'read') return markConversationRead(title);
        return Promise.resolve(false);
    }

    // --- Mark read from the tray popover ---
    // Messages has no API for this either, and marking read must not leave
    // the page on another conversation. Each sidebar row has an options menu
    // (the "⋮" button, `button.menu-button`), which on some builds offers
    // "Mark as read": that is tried first, since it leaves the open
    // conversation alone. Where the menu has no such item (other builds only
    // offer "Mark as unread"), the conversation is opened, which marks it
    // read, and the conversation that was open before is put back afterwards.
    // A conversation counts as marked only once its row shows read, and one
    // that is not unread is never touched.

    // The sidebar row whose conversation the page is showing, if any.
    function findOpenConversationRow() {
        const items = document.querySelectorAll('mws-conversation-list-item');
        for (let i = 0; i < items.length; i++) {
            if (isConversationOpen(items[i])) return items[i];
        }
        return null;
    }

    // Every sidebar row whose conversation link matches this path.
    function findConversationRowsByHref(href) {
        const target = normalizeConversationHref(href);
        const rows = [];
        if (!target) return rows;
        const items = document.querySelectorAll('mws-conversation-list-item');
        for (let i = 0; i < items.length; i++) {
            if (getConversationHref(items[i]) === target) rows.push(items[i]);
        }
        return rows;
    }

    // The unique sidebar row whose link has this address.
    function findConversationRowByHref(href) {
        const rows = findConversationRowsByHref(href);
        return rows.length === 1 ? rows[0] : null;
    }

    // Where the page is before marking: the open conversation's row, with
    // its title and address to find it again, and the page's address.
    function snapshotOpenConversation() {
        const row = findOpenConversationRow();
        const link = row ? conversationRowLink(row) : null;
        return {
            row: row,
            title: row ? getConversationTitle(row) : '',
            href: link ? link.getAttribute('href') : '',
            path: location.pathname
        };
    }

    // The visible items of an open menu.
    function visibleMenuItems() {
        const items = document.querySelectorAll(MENU_ITEM_SELECTOR);
        const visible = [];
        for (let i = 0; i < items.length; i++) {
            if (isElementVisible(items[i])) visible.push(items[i]);
        }
        return visible;
    }

    // A menu item's label: its text without any icon's.
    function menuItemLabel(el) {
        let text = '';
        const walk = function (node) {
            if (node.nodeType === 3) { text += node.nodeValue; return; }
            if (node.nodeType !== 1) return;
            if (node.matches && node.matches('mat-icon, svg, [aria-hidden="true"]')) return;
            for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i]);
        };
        walk(el);
        return text.replace(/\s+/g, ' ').trim();
    }

    // Closes a menu the page has open, as the user would (Escape, then the
    // overlay backdrop if one is left). Resolves to true once no item shows.
    function closeOpenMenu() {
        if (!visibleMenuItems().length) return Promise.resolve(true);
        const target = document.activeElement || document.body;
        target.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true
        }));
        const backdrop = document.querySelector('.cdk-overlay-backdrop');
        if (backdrop) backdrop.click();
        return waitFor(function () {
            return visibleMenuItems().length === 0;
        }, MENU_STEP_TIMEOUT_MS).then(function (closed) { return !!closed; });
    }

    // Marks this unread row read through its options menu. Resolves to true
    // once the row shows read; to false when the row has no menu button,
    // another menu is already open (left to the user), the menu has no
    // "Mark as read" (remembered for this page, so no further menus are
    // opened for nothing), or the row did not flip. The menu is closed again
    // whatever happens. Only an item labelled exactly "Mark as read" is ever
    // clicked. A menu that offers "Mark as unread" instead says Messages
    // already holds the conversation as read (it was read on another device
    // and this row is stale): the menu is closed, the row gets a moment to
    // catch up on the state the menu just pulled, and the menu is not
    // remembered as lacking the item.
    function markRowReadViaMenu(row) {
        if (rowMenuMarkReadUnavailable) return Promise.resolve(false);
        let button = null;
        for (let i = 0; i < ROW_MENU_BUTTON_SELECTORS.length && !button; i++) {
            button = row.querySelector(ROW_MENU_BUTTON_SELECTORS[i]);
        }
        if (!button) return Promise.resolve(false);
        if (visibleMenuItems().length) return Promise.resolve(false);
        button.click();
        let itemsSeenAt = 0;
        return waitFor(function () {
            const items = visibleMenuItems();
            if (!items.length) return null;
            const matches = items.filter(function (el) { return MARK_READ_ITEM_RE.test(menuItemLabel(el)); });
            if (matches.length === 1) return matches[0];
            // A menu that offers "Mark as unread" says Messages already holds
            // the conversation as read: the sidebar row lagged behind a read
            // on another device. Opening the menu pulled the fresh state, so
            // close it and let the row follow — not a menu without the item.
            const stale = items.filter(function (el) { return MARK_UNREAD_ITEM_RE.test(menuItemLabel(el)); });
            if (stale.length === 1) return 'already-read';
            // The menu is open without the item; give it a moment to finish
            // rendering before taking that as the answer.
            if (!itemsSeenAt) itemsSeenAt = Date.now();
            return Date.now() - itemsSeenAt >= MENU_RENDER_GRACE_MS ? 'no-item' : null;
        }, MENU_STEP_TIMEOUT_MS).then(function (found) {
            if (found === 'already-read') {
                return closeOpenMenu().then(function () {
                    return waitFor(function () {
                        return isConversationItemUnread(row) ? null : true;
                    }, ACTION_TIMEOUT_MS);
                }).then(function (read) { return !!read; });
            }
            if (!found || found === 'no-item') {
                if (found === 'no-item') rowMenuMarkReadUnavailable = true;
                return closeOpenMenu().then(function () { return false; });
            }
            found.click();
            return waitFor(function () {
                return isConversationItemUnread(row) ? null : true;
            }, ACTION_TIMEOUT_MS).then(function (read) {
                return closeOpenMenu().then(function () { return !!read; });
            });
        });
    }

    // The page already showing this row's conversation does not count as
    // having opened it, and such a row can still read unread (a message came
    // while the window was hidden, and Messages' own row menu then offers
    // "Mark as unread"). Step to a conversation that is already read, so
    // that coming back to this row is an opening that marks it read; a read
    // conversation changes nothing when opened.
    function leaveOpenConversation(row) {
        if (!isConversationOpen(row)) return Promise.resolve(false);
        const items = document.querySelectorAll('mws-conversation-list-item');
        let other = null;
        for (let i = 0; i < items.length && !other; i++) {
            if (items[i] !== row && !isConversationItemUnread(items[i])) other = items[i];
        }
        if (!other) return Promise.resolve(false);
        return openConversationRow(other, null).then(function (opened) { return !!opened; });
    }

    // Marks this unread row read by opening its conversation. Resolves to
    // true once the row shows read.
    function markRowReadByOpening(row) {
        return leaveOpenConversation(row).then(function () {
            return openConversationRow(row, null);
        }).then(function (opened) {
            if (!opened) return false;
            return waitFor(function () {
                return isConversationItemUnread(row) ? null : true;
            }, ACTION_TIMEOUT_MS).then(function (read) { return !!read; });
        });
    }

    // Marks this unread row read, through its menu if that works and else by
    // opening it. Resolves to { read, opened }: whether the row shows read,
    // and how many conversations were opened to get there (0 or 1). Nothing
    // is opened while the user is typing.
    function markRowRead(row) {
        return markRowReadViaMenu(row).then(function (read) {
            if (read) return { read: true, opened: 0 };
            if (isUserBusy()) return { read: false, opened: 0 };
            return markRowReadByOpening(row).then(function (read) {
                return { read: read, opened: 1 };
            });
        });
    }

    // Puts the page back where it was before `opened` conversations were
    // opened to mark them read. The conversation that was open is clicked
    // again (its row found by address, then title); when none was open, each
    // opening is undone with history.back(), one at a time, until the address
    // is what it was. Resolves to true once the page is back.
    function restoreOpenConversation(before, opened) {
        if (!opened) return Promise.resolve(true);
        if (location.pathname === before.path && (!before.row || isConversationOpen(before.row))) {
            return Promise.resolve(true);
        }
        if (before.row) {
            let row = findConversationRowByHref(before.href);
            if (!row && before.title) {
                const rows = findConversationRows(before.title);
                if (rows.length === 1) row = rows[0];
            }
            if (!row && before.row.isConnected) row = before.row;
            if (!row) return Promise.resolve(false);
            return openConversationRow(row, null).then(function (back) { return !!back; });
        }
        return stepBackTo(before.path, opened);
    }

    function stepBackTo(path, steps) {
        if (location.pathname === path) return Promise.resolve(true);
        if (steps <= 0) return Promise.resolve(false);
        const from = location.pathname;
        history.back();
        return waitFor(function () {
            return location.pathname !== from ? true : null;
        }, ACTION_TIMEOUT_MS).then(function (moved) {
            return moved ? stepBackTo(path, steps - 1) : false;
        });
    }

    // Why marking read must not run now ('elsewhere', 'offline', 'busy'), or
    // null: driving the page while the session is on another computer or the
    // computer is offline would do nothing useful, and opening conversations
    // while the user types would take the message box from under them.
    function markReadBlocker() {
        if (localSessionYielded || detectOtherSession()) return 'elsewhere';
        if (navigator.onLine === false) return 'offline';
        if (isUserBusy()) return 'busy';
        return null;
    }

    // Closes our notifications for this conversation, as reading it on the
    // phone would.
    function dismissConversationNotifications(title) {
        if (!title) return;
        closeMessageNotifications(function (entry) { return entry.title === title; }, true);
    }

    // Resolves a sidebar row for mark_read: unique href match first, falling
    // back to exact title equality. Returns { row, resolved } or { row: null,
    // resolved: 'refused', detail }.
    function resolveConversationRowForMarkRead(title, href) {
        if (href) {
            const byHref = findConversationRowsByHref(href);
            if (byHref.length === 1) return { row: byHref[0], resolved: 'href' };
            if (byHref.length > 1) {
                return {
                    row: null,
                    resolved: 'refused',
                    detail: 'More than one conversation is named "' + (title || href) + '"'
                };
            }
        }
        const rows = findConversationRows(title);
        if (!rows.length) {
            return { row: null, resolved: 'refused', detail: 'Conversation not found' };
        }
        if (rows.length > 1) {
            return {
                row: null,
                resolved: 'refused',
                detail: 'More than one conversation is named "' + title + '"'
            };
        }
        return { row: rows[0], resolved: 'title' };
    }

    // Marks one conversation read, for the popover. Resolves by href first
    // (unique), falling back to exact title equality. Resolves to { ok, detail,
    // resolved }, where detail is what the popover shows and resolved is
    // 'href' | 'title' | 'refused' for diagnostics.
    function markConversationReadQuietly(title, href) {
        const target = resolveConversationRowForMarkRead(title, href);
        if (!target.row) {
            return Promise.resolve({ ok: false, detail: target.detail, resolved: target.resolved });
        }
        const row = target.row;
        const resolved = target.resolved;
        if (!isConversationItemUnread(row)) {
            return Promise.resolve({ ok: true, detail: 'Already read', resolved: resolved });
        }
        checkSessionState();
        const blocker = markReadBlocker();
        if (blocker) {
            return Promise.resolve({ ok: false, detail: MARK_READ_BLOCKED_TEXT[blocker], resolved: resolved });
        }
        const before = snapshotOpenConversation();
        return markRowRead(row).then(function (result) {
            return restoreOpenConversation(before, result.opened).then(function (restored) {
                if (result.read) {
                    const rowTitle = getConversationTitle(row);
                    dismissConversationNotifications(rowTitle || title);
                    if (title && rowTitle && title !== rowTitle) {
                        dismissConversationNotifications(title);
                    }
                }
                scheduleBadgeSync();
                if (!result.read) return { ok: false, detail: 'Could not mark as read', resolved: resolved };
                if (!restored) {
                    return {
                        ok: false,
                        detail: 'Marked as read, but could not go back to the open conversation',
                        resolved: resolved
                    };
                }
                return { ok: true, detail: 'Marked as read', resolved: resolved };
            });
        });
    }

    // Marks every unread conversation in the sidebar read, for the popover:
    // at most MARK_ALL_READ_LIMIT of them within MARK_ALL_READ_BUDGET_MS,
    // one at a time, stopping early if the session moves to another
    // computer, the computer goes offline or the user starts typing. The
    // conversation that was open before is put back at the end whatever
    // happened. Resolves to { ok, detail }, the detail saying how many were
    // marked and, when it stopped early, why. One run at a time.
    function markAllConversationsRead() {
        if (markAllReadRunning) return Promise.resolve({ ok: false, detail: 'Already marking all read' });
        markAllReadRunning = true;
        checkSessionState();
        const before = snapshotOpenConversation();
        const deadline = Date.now() + MARK_ALL_READ_BUDGET_MS;
        const handled = [];
        let marked = 0;
        let opened = 0;
        let stopped = null;

        function nextUnreadRow() {
            const items = document.querySelectorAll('mws-conversation-list-item');
            for (let i = 0; i < items.length; i++) {
                if (handled.indexOf(items[i]) === -1 && isConversationItemUnread(items[i])) return items[i];
            }
            return null;
        }

        function step() {
            if (handled.length >= MARK_ALL_READ_LIMIT) return Promise.resolve();
            if (Date.now() >= deadline) { stopped = 'out of time'; return Promise.resolve(); }
            const blocker = markReadBlocker();
            if (blocker) { stopped = MARK_ALL_STOPPED_TEXT[blocker]; return Promise.resolve(); }
            const row = nextUnreadRow();
            if (!row) return Promise.resolve();
            handled.push(row);
            return markRowRead(row).then(function (result) {
                opened += result.opened;
                if (result.read) {
                    marked++;
                    dismissConversationNotifications(getConversationTitle(row));
                }
                return step();
            });
        }

        function finish(restored) {
            markAllReadRunning = false;
            scheduleBadgeSync();
            let detail;
            if (stopped) detail = 'Marked ' + marked + ' read, then stopped: ' + stopped;
            else if (!handled.length) detail = 'Nothing unread';
            else detail = 'Marked ' + marked + ' read';
            const failed = handled.length - marked;
            if (failed > 0 && !stopped) detail += '; ' + failed + ' could not be marked';
            if (!restored) detail += '; could not go back to the open conversation';
            return { ok: !stopped && restored && failed === 0, detail: detail };
        }

        return step().then(function () {
            return restoreOpenConversation(before, opened);
        }).then(finish, function (err) {
            console.warn('[gm] mark all read failed:', err);
            stopped = 'something went wrong';
            return restoreOpenConversation(before, opened).then(finish, function () { return finish(false); });
        });
    }

    // --- Recent conversations for the tray popover ---
    // The popover lists the most recent conversations, read from the sidebar
    // in its order (including ones where the user sent the last message).
    // Rust keeps the latest list, so it is only sent when it changes.
    function readRecentConversations() {
        const items = document.querySelectorAll('mws-conversation-list-item');
        const titleCounts = new Map();
        const hrefCounts = new Map();
        for (let i = 0; i < items.length; i++) {
            const title = getConversationTitle(items[i]);
            if (title) titleCounts.set(title, (titleCounts.get(title) || 0) + 1);
            const href = getConversationHref(items[i]);
            if (href) hrefCounts.set(href, (hrefCounts.get(href) || 0) + 1);
        }
        const list = [];
        for (let i = 0; i < items.length && list.length < RECENT_CONVERSATION_LIMIT; i++) {
            const el = items[i];
            const title = getConversationTitle(el);
            const snippet = getConversationSnippet(el);
            if (!title) continue;
            const href = getConversationHref(el);
            list.push({
                title: title,
                snippet: snippet,
                photo: getConversationPhoto(el),
                time: getConversationTime(el),
                unread: isConversationItemUnread(el),
                // A row whose link is unique is acted on by link, so a group
                // thread that shows the same name as a 1:1 chat no longer
                // blocks replying to that person. Rows without a link still
                // need the title to be unique.
                canReply: href ? hrefCounts.get(href) === 1 : titleCounts.get(title) === 1,
                href: href
            });
        }
        return list;
    }

    // The sidebar row's avatar as the popover should show it. Messages draws
    // avatars (photo or coloured letter) on a canvas; an <img> is handled too
    // in case that changes.
    function getConversationPhoto(el) {
        const canvas = el.querySelector('mws-avatar canvas, .avatar-container canvas');
        if (canvas) return canvasPhoto(canvas);
        return conversationPhoto(getConversationPhotoSrc(el));
    }

    // The canvas as a PNG data URL, read on every sync since a redraw can't
    // be observed. '' before it is drawn (clear in the middle) or if a
    // cross-origin photo has made it unreadable.
    function canvasPhoto(canvas) {
        if (!canvas.width || !canvas.height) return '';
        try {
            const ctx = canvas.getContext('2d');
            if (ctx && ctx.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[3] === 0) return '';
            const url = canvas.toDataURL('image/png');
            return typeof url === 'string' && url.length <= MAX_PHOTO_CHARS ? url : '';
        } catch (e) {
            return '';
        }
    }

    // The avatar <img>'s address, if the row has one.
    function getConversationPhotoSrc(el) {
        const imgs = el.querySelectorAll('img');
        for (let i = 0; i < imgs.length; i++) {
            const img = imgs[i];
            if (img.closest('mws-conversation-snippet, [data-e2e-conversation-snippet]')) continue;
            const src = img.currentSrc || img.src || '';
            if (/^(https:|data:image\/|blob:)/.test(src)) return src;
        }
        return '';
    }

    // The photo as something the popover can show: a small data URL (its
    // page can't read the Messages page's blob: URLs or cookies), else the
    // https URL itself. '' while it loads in the background, which sends the
    // list again when done.
    function conversationPhoto(src) {
        if (!src) return '';
        if (photoCache.has(src)) return photoCache.get(src);
        if (photoCache.size >= PHOTO_CACHE_LIMIT) photoCache.clear();
        photoCache.set(src, '');
        loadPhoto(src).then(function (photo) {
            if (!photo || photoCache.get(src) !== '') return;
            photoCache.set(src, photo);
            syncRecentConversations();
        });
        return '';
    }

    function loadPhoto(src) {
        if (/^data:image\//.test(src) && src.length <= MAX_PHOTO_CHARS) return Promise.resolve(src);
        const fallback = /^https:/.test(src) ? src : '';
        if (typeof fetch !== 'function') return Promise.resolve(fallback);
        return fetch(src, { mode: 'cors', credentials: 'omit' })
            .then(function (response) {
                if (!response.ok) throw new Error('HTTP ' + response.status);
                return response.blob();
            })
            .then(shrinkPhoto)
            .then(function (photo) { return photo || fallback; }, function () { return fallback; });
    }

    // Square-crops and scales the image to PHOTO_SIZE pixels; if that isn't
    // possible, uses the file as is when it is small enough.
    function shrinkPhoto(blob) {
        const asIs = function () { return blobToDataUrl(blob); };
        if (typeof createImageBitmap !== 'function') return asIs();
        return createImageBitmap(blob).then(function (bitmap) {
            const canvas = document.createElement('canvas');
            canvas.width = PHOTO_SIZE;
            canvas.height = PHOTO_SIZE;
            const side = Math.min(bitmap.width, bitmap.height);
            canvas.getContext('2d').drawImage(bitmap,
                (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side,
                0, 0, PHOTO_SIZE, PHOTO_SIZE);
            const url = canvas.toDataURL('image/png');
            return url.length <= MAX_PHOTO_CHARS ? url : '';
        }).catch(asIs);
    }

    function blobToDataUrl(blob) {
        if (!/^image\//.test(blob.type) || blob.size * 1.4 > MAX_PHOTO_CHARS) return Promise.resolve('');
        return new Promise(function (resolve) {
            const reader = new FileReader();
            reader.onload = function () { resolve(String(reader.result || '')); };
            reader.onerror = function () { resolve(''); };
            reader.readAsDataURL(blob);
        });
    }

    // The row's time as shown ("8 min", "Sat"). The timestamp holds more than
    // one form (e.g. "Saturday" for screen readers and "Sat" on screen), so
    // text hidden by style or kept for screen readers only is skipped; layout
    // can't be relied on since the window is usually hidden in the tray. If a
    // long and short form of the same word are both left, the short one (the
    // sidebar's style) is kept.
    function getConversationTime(el) {
        const stamp = el.querySelector('mws-relative-timestamp, [data-e2e-conversation-timestamp]');
        if (!stamp) return '';
        const walker = document.createTreeWalker(stamp, NodeFilter.SHOW_TEXT);
        const parts = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = node.nodeValue.trim();
            if (text && !isHiddenByStyle(node.parentElement, stamp)) parts.push(text);
        }
        const shown = parts.filter(function (part) {
            const lower = part.toLowerCase();
            return !parts.some(function (other) {
                return other.length < part.length && lower.indexOf(other.toLowerCase()) === 0;
            });
        });
        return shown.join(' ') || (stamp.textContent || '').trim();
    }

    // Whether `el` or an ancestor up to `root` is hidden (display:none,
    // visibility:hidden) or only there for screen readers (the usual
    // "visually hidden" class, or a clipped box of a pixel or less).
    function isHiddenByStyle(el, root) {
        for (let cur = el; cur; cur = cur.parentElement) {
            const style = getComputedStyle(cur);
            if (style.display === 'none' || style.visibility === 'hidden') return true;
            if (cur.classList && /(^|\s)(cdk-visually-hidden|visually-hidden|sr-only)(\s|$)/.test(cur.className)) return true;
            const clipped = (style.clip && style.clip !== 'auto') || /inset|polygon/.test(style.clipPath || '');
            if (clipped && (style.position === 'absolute' || style.position === 'fixed') &&
                (parseFloat(style.width) <= 1 || parseFloat(style.height) <= 1)) {
                return true;
            }
            if (cur === root) break;
        }
        return false;
    }

    function syncRecentConversations() {
        const list = readRecentConversations();
        const json = JSON.stringify(list);
        if (json === lastRecentConversationsJson) return;
        lastRecentConversationsJson = json;
        send('set_recent_conversations', { conversations: list });
    }

    // Called from Rust when something is chosen in the popover: 'reply' (with
    // text), 'read', 'open' (Rust has already shown the window), 'mark_read'
    // (without leaving the open conversation), 'mark_all_read' (title is
    // empty), or 'use_here' (move the session here; title is empty). Reports
    // the outcome back so the popover can say whether it worked, with a
    // detail of what was done for the actions that have one.
    function handlePopoverAction(title, action, text, href) {
        let done;
        if (action === 'reply') done = replyToConversation(title, text, href);
        else if (action === 'read') done = markConversationRead(title, href);
        else if (action === 'open') done = openConversation(title, href).then(function (row) { return !!row; });
        else if (action === 'mark_read') done = markConversationReadQuietly(title, href);
        else if (action === 'mark_all_read') done = markAllConversationsRead();
        else if (action === 'use_here') done = Promise.resolve(useSessionHere());
        else done = Promise.resolve(false);
        return done.then(function (result) {
            if (result && typeof result === 'object') {
                return {
                    ok: !!result.ok,
                    detail: String(result.detail || ''),
                    resolved: result.resolved ? String(result.resolved) : ''
                };
            }
            return { ok: !!result, detail: '', resolved: '' };
        }, function () {
            return { ok: false, detail: '', resolved: '' };
        }).then(function (result) {
            const report = { title: title, action: action, ok: result.ok };
            if (result.detail) report.detail = result.detail;
            if (href) report.href = href;
            if (result.resolved) report.resolved = result.resolved;
            send('popover_action_done', report);
            syncRecentConversations();
            return result.ok;
        });
    }

    // --- Background requestAnimationFrame ---
    // Keep requestAnimationFrame progressing at a low rate when hidden in the
    // tray so Angular / Google Messages flushes DOM and <title> updates when
    // messages are read or replied to on the phone.
    //
    // Timer-backed frames get their own negative ids (real frame ids are
    // positive), so cancelling can tell the two apart: a real frame id is never
    // passed to clearTimeout, where it could cancel an unrelated timer.
    function backgroundRequestAnimationFrame(cb) {
        if (document.hidden && window.__GM_BACKGROUND_KEEP_ALIVE !== false) {
            const id = nextBackgroundFrameId--;
            backgroundFrameTimers.set(id, window.setTimeout(function () {
                backgroundFrameTimers.delete(id);
                cb(performance.now());
            }, 50));
            return id;
        }
        return origRAF.call(window, cb);
    }

    function backgroundCancelAnimationFrame(id) {
        if (backgroundFrameTimers.has(id)) {
            window.clearTimeout(backgroundFrameTimers.get(id));
            backgroundFrameTimers.delete(id);
        } else if (typeof origCAF === 'function') {
            try { origCAF.call(window, id); } catch (_) {}
        }
    }

    function installBackgroundAnimationFrame() {
        if (typeof origRAF === 'function') {
            window.requestAnimationFrame = backgroundRequestAnimationFrame;
            window.cancelAnimationFrame = backgroundCancelAnimationFrame;
        }
    }

    // --- "Google Messages is open on another computer" protection ---
    // Google's Lit app can put the takeover prompt inside an open shadow root,
    // and the prompt need not be a <button>. The scan therefore walks light
    // DOM and open shadow roots, with caps on work. Closed shadow roots cannot
    // be read from outside, so a prompt inside one stays invisible.
    const USE_HERE_RE = /\buse here\b/i;
    const USE_HERE_CANDIDATE_SELECTOR = 'button, [role="button"], a, [role="link"], [tabindex]';
    // Lower-case phrases from the takeover copy, matched against the text of
    // an ancestor of the "Use here" element. Google has changed its wording, so
    // each phrase is pinned by a test.
    const TAKEOVER_WORDING = [
        'another computer', 'another window', 'another tab', 'another browser',
        'more than one tab', 'more than one window', 'more than one browser',
        'more than one tab or browser',
        'open in another', 'open on another', 'open elsewhere',
        'active on another', 'move the session', 'this device'
    ];
    const USE_HERE_LABEL_MAX = 200;      // longest text of a "Use here" element
    const USE_HERE_ANCESTOR_DEPTH = 10;  // ancestors checked for the wording
    const USE_HERE_TEXT_WINDOW = 1000;   // longest ancestor text checked
    const DEEP_SCAN_MAX_ELEMENTS = 8000;
    const DEEP_SCAN_MAX_SHADOW_DEPTH = 6;
    const DUMP_MAX_CANDIDATES = 8;

    function normalizeText(s) {
        return (s || '').replace(/\s+/g, ' ').trim();
    }

    function ownText(el) {
        let out = '';
        for (let n = el.firstChild; n; n = n.nextSibling) {
            if (n.nodeType === 3) out += n.nodeValue;
        }
        return normalizeText(out);
    }

    // Every element in the light DOM and in open shadow roots, with the chain
    // of shadow hosts each one sits under (outermost first).
    function deepElements() {
        const out = [];
        const roots = [{ root: document, hosts: [] }];
        for (let q = 0; q < roots.length; q++) {
            const entry = roots[q];
            const all = entry.root.querySelectorAll('*');
            for (let i = 0; i < all.length; i++) {
                if (out.length >= DEEP_SCAN_MAX_ELEMENTS) return out;
                const el = all[i];
                out.push({ el: el, hosts: entry.hosts });
                if (el.shadowRoot && entry.hosts.length < DEEP_SCAN_MAX_SHADOW_DEPTH) {
                    roots.push({ root: el.shadowRoot, hosts: entry.hosts.concat([el]) });
                }
            }
        }
        return out;
    }

    // The parent, or the shadow host when the element is a shadow root's child.
    function parentAcrossShadow(el) {
        if (el.parentElement) return el.parentElement;
        const root = el.getRootNode ? el.getRootNode() : null;
        return root && root.host ? root.host : null;
    }

    function describeElement(el) {
        const classes = (el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 4);
        return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
            (classes.length ? '.' + classes.join('.') : '');
    }

    // The "Use here" element is accepted only when an ancestor within reach
    // mentions the takeover wording. Returns that ancestor, or null.
    function confirmingAncestor(el) {
        let cur = parentAcrossShadow(el);
        for (let depth = 0; cur && depth < USE_HERE_ANCESTOR_DEPTH; depth++, cur = parentAcrossShadow(cur)) {
            const txt = normalizeText(cur.textContent).toLowerCase();
            // Ancestors only grow going up, so the first one over the window ends the search.
            if (txt.length > USE_HERE_TEXT_WINDOW) break;
            if (TAKEOVER_WORDING.some(function (phrase) { return txt.indexOf(phrase) !== -1; })) {
                return cur;
            }
        }
        return null;
    }

    // One pass over the page. `button` is the accepted prompt element (or null).
    // `labelled` lists every element whose own text or aria label says "use
    // here", accepted or not. The dump is built from `labelled`.
    function scanUseHere() {
        const scan = { button: null, labelled: [] };
        if (!onMessagesHost()) return scan;
        const entries = deepElements();
        for (let i = 0; i < entries.length; i++) {
            const el = entries[i].el;
            const hosts = entries[i].hosts;
            const isCandidate = el.matches(USE_HERE_CANDIDATE_SELECTOR);
            // A candidate nested in another candidate is reported through its outer one.
            if (!isCandidate && el.parentElement && el.parentElement.closest(USE_HERE_CANDIDATE_SELECTOR)) continue;
            const aria = normalizeText((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('aria-description') || ''));
            const text = normalizeText(isCandidate ? el.textContent : ownText(el));
            if (!USE_HERE_RE.test(text) && !USE_HERE_RE.test(aria)) continue;
            // Only short elements are inspected, so the dump never holds chat text.
            if (normalizeText(el.textContent).length > USE_HERE_LABEL_MAX) continue;

            const accepted = isCandidate && isElementVisible(el) && !!confirmingAncestor(el);
            if (accepted && !scan.button) scan.button = el;
            if (scan.labelled.length < DUMP_MAX_CANDIDATES) scan.labelled.push({ el: el, hosts: hosts });
        }
        return scan;
    }

    function findUseHereButton() {
        return scanUseHere().button;
    }

    function detectOtherSession() {
        return !!findUseHereButton();
    }

    // --- takeover-dump.json: the evidence channel for a detector miss ---
    // Release builds have no debug log, so the page writes what it sees about the
    // "Use here" elements into the app data dir. Only UI chrome is included:
    // elements with short text, their ancestors' tags/ids/classes, and their
    // own markup. The file is rewritten only when the set of labelled elements changes.
    let lastTakeoverDumpKey = null;

    function describeTakeoverCandidate(entry) {
        const el = entry.el;
        const ancestors = [];
        for (let cur = parentAcrossShadow(el); cur && ancestors.length < 6; cur = parentAcrossShadow(cur)) {
            ancestors.push(describeElement(cur));
        }
        return {
            tag: el.tagName.toLowerCase(),
            id: el.id || '',
            class: el.getAttribute('class') || '',
            ariaLabel: (el.getAttribute('aria-label') || '').slice(0, 400),
            text: normalizeText(el.textContent).slice(0, 400),
            ancestors: ancestors,
            inShadowRoot: entry.hosts.map(describeElement),
            outerHTML: (el.outerHTML || '').slice(0, 1500),
        };
    }

    function recordTakeoverScan(scan) {
        if (!scan.labelled.length) return;
        const candidates = scan.labelled.map(describeTakeoverCandidate);
        const key = JSON.stringify(candidates);
        if (key === lastTakeoverDumpKey) return;
        lastTakeoverDumpKey = key;
        send('write_takeover_dump', {
            json: JSON.stringify({
                ts: new Date().toISOString(),
                frameUrl: location.origin + location.pathname,
                candidates: candidates,
            }),
        });
    }

    function syncSessionYielded(yielded) {
        if (yielded === localSessionYielded) return;
        localSessionYielded = yielded;
        send('set_session_yielded', { yielded: yielded });
        if (!yielded) {
            const modal = document.getElementById(TAKEOVER_MODAL_ID);
            if (modal) modal.remove();
        }
    }

    function showTakeoverPrompt() {
        if (document.getElementById(TAKEOVER_MODAL_ID)) return;
        if (!findUseHereButton()) return;

        const overlay = styledElement('div',
            'position:fixed;top:var(--gm-titlebar-h, 0px);left:0;right:0;bottom:0;z-index:2147483647;background:rgba(0,0,0,.55);' +
            'display:flex;align-items:center;justify-content:center;font-family:inherit;');
        overlay.id = TAKEOVER_MODAL_ID;

        const card = styledElement('div',
            'background:#1e1f20;color:#e3e3e3;border:1px solid #3c4043;border-radius:12px;' +
            'max-width:380px;width:90%;padding:20px 22px;box-shadow:0 12px 32px rgba(0,0,0,.45);');

        const title = styledElement('div',
            'font-size:16px;font-weight:600;margin-bottom:8px;',
            'Move Google Messages here?');

        const desc = styledElement('div',
            'font-size:13px;line-height:1.45;color:#9aa0a6;margin-bottom:18px;',
            'Google Messages is open on another computer. Move the active session to this app, or choose No to let this app sleep in the background.');

        const actions = styledElement('div', 'display:flex;justify-content:flex-end;gap:10px;');

        const noBtn = styledElement('button',
            'padding:8px 14px;border-radius:18px;border:1px solid #5f6368;background:transparent;' +
            'color:#e3e3e3;font:inherit;font-size:13px;cursor:pointer;',
            'No, let app sleep');
        noBtn.type = 'button';

        const yesBtn = styledElement('button',
            'padding:8px 16px;border-radius:18px;border:none;background:#8ab4f8;' +
            'color:#131314;font:inherit;font-size:13px;font-weight:600;cursor:pointer;',
            'Move session here');
        yesBtn.type = 'button';

        function decline() {
            overlay.remove();
            syncSessionYielded(true);
        }

        noBtn.addEventListener('click', decline);
        yesBtn.addEventListener('click', function () {
            overlay.remove();
            const btn = findUseHereButton();
            if (btn) btn.click();
            syncSessionYielded(false);
        });
        overlay.addEventListener('click', function (e) {
            if (e.target === overlay) decline();
        });

        actions.appendChild(noBtn);
        actions.appendChild(yesBtn);
        card.appendChild(title);
        card.appendChild(desc);
        card.appendChild(actions);
        overlay.appendChild(card);
        document.body.appendChild(overlay);
    }

    function hasMainUi() {
        return !!document.querySelector('mws-conversations-list, mw-main-nav, [data-e2e-conversation-list]');
    }

    function checkSessionState() {
        const scan = scanUseHere();
        recordTakeoverScan(scan);
        const other = !!scan.button;
        syncConnectionState(other);
        if (!onMessagesHost()) return;
        if (other) {
            syncSessionYielded(true);
        } else if (localSessionYielded && hasMainUi()) {
            syncSessionYielded(false);
        }
    }

    // Clicks the page's own "Use here" button, moving the session from the
    // other computer to this app. False when the button isn't showing.
    function useSessionHere() {
        const btn = findUseHereButton();
        if (!btn) return false;
        const modal = document.getElementById(TAKEOVER_MODAL_ID);
        if (modal) modal.remove();
        btn.click();
        syncSessionYielded(false);
        return true;
    }

    // --- Connection state for the tray popover ---
    // 'connected'; 'elsewhere' (open on another computer, which "Use here"
    // undoes); 'offline'; 'phone' (the page can't reach the phone);
    // 'signed-out' (Google sign-in or the pairing page); 'loading' (Messages
    // before its conversations show, so the popover doesn't call the list
    // empty while it fills); or '' on any other page. Rust keeps the latest
    // state, so it is only sent when it changes.
    const PAIRING_QR_SELECTOR = 'mw-qr-code, mws-qr-code, [data-e2e-qr-code]';
    // Lower-case phrases from Google Messages' pairing / QR screens, matched
    // against short visible UI elements (and aria-label / alt / title) when no
    // main UI is showing. Kept small and pinned by tests.
    const PAIRING_WORDING = [
        'pair with qr code',
        'scan qr code',
        'scan the qr code',
        'qr code',
        'pair your phone',
        'pair a device',
        'device pairing',
        'link your phone'
    ];
    const PAIRING_LABEL_MAX = 200;
    const PAIRING_SKIP_TAGS = {
        SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1,
        HEAD: 1, META: 1, LINK: 1, TITLE: 1
    };

    function matchesPairingWording(lowerText) {
        return PAIRING_WORDING.some(function (phrase) {
            return lowerText.indexOf(phrase) !== -1;
        });
    }

    function pairingElementText(el) {
        let text = '';
        const walk = function (node) {
            if (text.length > PAIRING_LABEL_MAX + 1) return;
            if (node.nodeType === 3) { text += node.nodeValue; return; }
            if (node.nodeType !== 1) return;
            if (PAIRING_SKIP_TAGS[node.tagName]) return;
            for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i]);
        };
        walk(el);
        return normalizeText(text).toLowerCase();
    }

    // Walks light DOM and open shadow roots for QR / phone-pairing affordances.
    // Only called when no main UI is present.
    function detectPairingScreen() {
        const entries = deepElements();
        for (let i = 0; i < entries.length; i++) {
            const el = entries[i].el;
            if (el.matches && el.matches(PAIRING_QR_SELECTOR)) return true;
            if (PAIRING_SKIP_TAGS[el.tagName]) continue;
            if (!isElementVisible(el)) continue;
            const label = normalizeText(
                (el.getAttribute('aria-label') || '') + ' ' +
                (el.getAttribute('alt') || '') + ' ' +
                (el.getAttribute('title') || '')
            ).toLowerCase();
            if (label && label.length <= PAIRING_LABEL_MAX && matchesPairingWording(label)) {
                return true;
            }
            const text = pairingElementText(el);
            if (text && text.length <= PAIRING_LABEL_MAX && matchesPairingWording(text)) {
                return true;
            }
        }
        return false;
    }

    function resetLoadingFallback() {
        loadingWithoutMainUiSince = 0;
        if (loadingFallbackTimer) {
            clearTimeout(loadingFallbackTimer);
            loadingFallbackTimer = null;
        }
    }

    function scheduleLoadingFallback(remainingMs) {
        if (loadingFallbackTimer) return;
        loadingFallbackTimer = setTimeout(function () {
            loadingFallbackTimer = null;
            checkSessionState();
        }, Math.max(0, remainingMs));
    }

    function readConnectionState(otherSession) {
        if (location.host === 'accounts.google.com') {
            resetLoadingFallback();
            return 'signed-out';
        }
        if (!onMessagesHost()) {
            resetLoadingFallback();
            return '';
        }
        if (otherSession) {
            resetLoadingFallback();
            return 'elsewhere';
        }
        if (navigator.onLine === false) {
            resetLoadingFallback();
            return 'offline';
        }
        if (detectConnectionProblem()) {
            resetLoadingFallback();
            return 'phone';
        }
        if (hasMainUi()) {
            resetLoadingFallback();
            if (!mainUiSeenAt) mainUiSeenAt = Date.now();
            if (document.querySelector('mws-conversation-list-item') ||
                Date.now() - mainUiSeenAt >= EMPTY_LIST_GRACE_MS) {
                return 'connected';
            }
            return 'loading';
        }
        mainUiSeenAt = 0;
        if (location.pathname.indexOf('/authentication') !== -1 || detectPairingScreen()) {
            resetLoadingFallback();
            return 'signed-out';
        }
        const now = Date.now();
        if (!loadingWithoutMainUiSince) loadingWithoutMainUiSince = now;
        const elapsed = now - loadingWithoutMainUiSince;
        if (elapsed >= LOADING_SIGNED_OUT_FALLBACK_MS) {
            if (loadingFallbackTimer) {
                clearTimeout(loadingFallbackTimer);
                loadingFallbackTimer = null;
            }
            return 'signed-out';
        }
        scheduleLoadingFallback(LOADING_SIGNED_OUT_FALLBACK_MS - elapsed);
        return 'loading';
    }

    function syncConnectionState(otherSession) {
        const state = readConnectionState(otherSession);
        if (state === lastConnectionState) return;
        lastConnectionState = state;
        // The popover gets the list before hearing it is connected.
        if (state === 'connected') syncRecentConversations();
        send('set_connection_state', { state: state });
    }

    // --- Background Heartbeat & Connection Watchdog ---
    function isUserBusy() {
        if (location.pathname.indexOf('/calls') !== -1) return true;
        if (document.querySelector('button[aria-label*="End call" i], button[aria-label*="Leave call" i], [data-e2e-end-call-button]')) {
            return true;
        }
        const active = document.activeElement;
        if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.isContentEditable)) {
            const val = (active.value || active.textContent || '').trim();
            if (val.length > 0) return true;
        }
        const compose = document.querySelector('mw-message-compose textarea, [data-e2e-message-input-box], textarea[placeholder*="message" i]');
        if (compose && ((compose.value || compose.textContent || '').trim().length > 0)) {
            return true;
        }
        return false;
    }

    function detectConnectionProblem() {
        if (navigator.onLine === false) return 'offline';
        const banners = document.querySelectorAll(
            'mws-connection-banner, mw-connection-banner, [data-e2e-connection-error], [role="alert"], [role="status"]'
        );
        for (let i = 0; i < banners.length; i++) {
            const el = banners[i];
            if (!isElementVisible(el)) continue;
            if (el.closest && el.closest('mws-message-wrapper, mws-conversation-list-item')) continue;
            const txt = (el.textContent || '').trim();
            if (txt.length > 0 && txt.length < 240 &&
                /trying to reach your phone|unable to reach your phone|couldn['’]t connect|no internet|waiting for network|reconnecting/i.test(txt)) {
                return 'stalled-connection';
            }
        }
        return null;
    }

    function reportHeartbeat(healthy, reason) {
        send('report_heartbeat', { healthy: healthy, reason: reason });
    }

    // Called from the Rust background listener every 30s.
    function heartbeat(wokeFromSleep) {
        if (!onMessagesHost()) {
            reportHeartbeat(true, 'non-messages-host');
            return;
        }
        checkSessionState();
        if (localSessionYielded) {
            reportHeartbeat(true, 'other-session');
            return;
        }
        syncBadge();
        if (isUserBusy()) {
            reportHeartbeat(true, 'user-busy');
            return;
        }
        const problem = detectConnectionProblem();
        if (problem) {
            reportHeartbeat(false, problem);
        } else if (wokeFromSleep) {
            // Prod a lightweight fetch to verify the session socket/network after sleep
            fetch(location.origin + '/web/', { method: 'HEAD', cache: 'no-store' })
                .then(function () { reportHeartbeat(true, null); })
                .catch(function () { reportHeartbeat(false, 'wake-fetch-failed'); });
        } else {
            reportHeartbeat(true, null);
        }
    }

    function reloadIfStalledAfterReconnect() {
        if (!onMessagesHost()) return;
        setTimeout(function () {
            if (window.__GM_BACKGROUND_KEEP_ALIVE === false || localSessionYielded || isUserBusy()) return;
            if (detectConnectionProblem() === 'stalled-connection') {
                window.location.reload();
            }
        }, 6000);
    }

    // --- Startup wiring ---
    // Single body observer for the cheap per-mutation checks.
    // placeGear is cheap enough to run on every mutation. The session check
    // scans every button and reads layout, so it runs at most once per
    // SESSION_CHECK_DELAY_MS, after the burst of mutations settles.
    function scheduleSessionCheck() {
        if (sessionCheckTimer) return;
        sessionCheckTimer = setTimeout(function () {
            sessionCheckTimer = null;
            checkSessionState();
        }, SESSION_CHECK_DELAY_MS);
    }

    function onBodyMutation() {
        placeGear();
        if (hasOverlayTitlebar) {
            ensureTitlebar();
            scheduleTitlebarThemeSync();
        }
        scheduleSessionCheck();
    }

    function onReady() {
        injectDesktopStyles();
        injectTitlebarStyles();
        ensureTitlebar();
        observeTitle();
        placeGear();
        checkSessionState();
        bodyObserver.observe(document.body, { childList: true, subtree: true });
        if (hasOverlayTitlebar) {
            if (!titlebarAttrObserver) {
                titlebarAttrObserver = new MutationObserver(scheduleTitlebarThemeSync);
                const opts = { attributes: true, attributeFilter: ['class', 'style', 'theme', 'data-theme'] };
                if (document.documentElement) titlebarAttrObserver.observe(document.documentElement, opts);
                if (document.body) titlebarAttrObserver.observe(document.body, opts);
            }
            if (!titlebarMediaBound && window.matchMedia) {
                const mq = window.matchMedia('(prefers-color-scheme: dark)');
                if (mq) {
                    if (typeof mq.addEventListener === 'function') {
                        mq.addEventListener('change', scheduleTitlebarThemeSync);
                    } else if (typeof mq.addListener === 'function') {
                        mq.addListener(scheduleTitlebarThemeSync);
                    }
                    titlebarMediaBound = true;
                }
            }
            window.addEventListener('load', scheduleTitlebarThemeSync);
            window.addEventListener('resize', scheduleTitlebarThemeResize);
            setTimeout(syncTitlebarTheme, 300);
            setTimeout(syncTitlebarTheme, 1200);
            if (titlebarMode === 'windows') {
                invoke('plugin:window|is_maximized')
                    .then(function (max) {
                        if (typeof max === 'boolean') syncWindowChrome({ maximized: max });
                    })
                    .catch(function () {});
            }
        }
    }

    // =====================================================================
    // Startup: all frames
    // =====================================================================
    const MESSAGES_HOST = 'messages.google.com';

    disablePasskeys();

    // The remaining hooks (unread badge, settings gear, link routing,
    // Notification wrapper) only belong in the top-level frame.
    if (window !== window.top) {
        return;
    }

    // =====================================================================
    // Constants & state (top-level frame only)
    // =====================================================================
    const APP_TITLE = 'Google Messages';
    const GEAR_ID = 'gm-app-settings';
    const TAKEOVER_MODAL_ID = 'gm-takeover-modal';
    const GEAR_BASE_CSS =
        'width:34px !important;height:34px !important;min-width:34px !important;min-height:34px !important;' +
        'padding:0 !important;border:none !important;border-radius:50% !important;' +
        'background:rgba(128,128,128,.2) !important;color:inherit !important;' +
        'display:inline-flex !important;align-items:center !important;justify-content:center !important;' +
        'cursor:pointer !important;opacity:.82;box-sizing:border-box !important;flex-shrink:0 !important;' +
        'transition:opacity .15s ease,background-color .15s ease;';
    const GEAR_ICON_PATH =
        'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z';
    const NEW_CHAT_SELECTORS = [
        'a[href*="/web/conversations/new"]',
        'mws-fab a',
        'mws-fab button',
        '[data-e2e-start-button]',
        'button[aria-label*="Start chat" i]',
        'a[aria-label*="Start chat" i]',
        '.start-chat button',
        '.fab-label'
    ];
    const SEARCH_INPUT_SELECTORS = [
        'input[placeholder*="Search" i]',
        'input[aria-label*="Search" i]',
        'mws-search-box input',
        'input[type="search"]'
    ];
    const COMPOSE_BOX_SELECTORS = [
        'mws-message-compose textarea',
        'mw-message-compose textarea',
        '[data-e2e-message-input-box]',
        'textarea[placeholder*="message" i]'
    ];
    const SEND_BUTTON_SELECTORS = [
        '[data-e2e-send-text-button]',
        'mws-message-send-button button',
        'button[aria-label*="Send" i]'
    ];
    // How long each step of a notification action may take before giving up.
    const ACTION_TIMEOUT_MS = 3000;
    // How long each way of sending gets before the next one is tried.
    const SEND_STEP_TIMEOUT_MS = 1500;
    // Marking read from the popover: a sidebar row's options menu button, the
    // items of the menu it opens, and the one item that may ever be clicked.
    const ROW_MENU_BUTTON_SELECTORS = [
        'button.menu-button',
        '[data-e2e-conversation-menu-button]',
        'button[aria-haspopup="menu"]'
    ];
    const MENU_ITEM_SELECTOR = '[role="menuitem"], .mat-mdc-menu-item, .mat-menu-item';
    const MARK_READ_ITEM_RE = /^mark as read$/i;
    // The item a conversation Messages already holds as read offers instead:
    // the sidebar row lagged behind a read that happened on another device.
    const MARK_UNREAD_ITEM_RE = /^mark as unread$/i;
    // How long the menu gets to open or close, and how long an open menu gets
    // to finish rendering before it is taken to lack "Mark as read".
    const MENU_STEP_TIMEOUT_MS = 1500;
    const MENU_RENDER_GRACE_MS = 300;
    // Mark all read handles at most this many conversations, within this time.
    const MARK_ALL_READ_LIMIT = 20;
    const MARK_ALL_READ_BUDGET_MS = 20000;
    // What the popover is told when marking read cannot run, or had to stop.
    const MARK_READ_BLOCKED_TEXT = {
        elsewhere: 'Messages is open on another computer',
        offline: 'Offline',
        busy: 'Not while you are typing'
    };
    const MARK_ALL_STOPPED_TEXT = {
        elsewhere: 'Messages is open on another computer',
        offline: 'offline',
        busy: 'you started typing'
    };
    const SEARCH_BUTTON_SELECTORS = [
        'button[aria-label*="Search" i]',
        '[data-e2e-search-button]',
        'mws-search-box button'
    ];

    const isMac = /Mac|iPod|iPhone|iPad/.test(navigator.platform || '');
    const isWin = /^Win/i.test(navigator.platform || '');
    const TITLEBAR_ID = 'gm-titlebar';
    const TITLEBAR_STYLE_ID = 'gm-titlebar-styles';
    const TITLEBAR_HEIGHT_MAC = 28;
    const TITLEBAR_HEIGHT_WIN = 32;
    const DARK_FALLBACK_COLOR = { r: 19, g: 19, b: 20, css: 'rgb(19, 19, 20)' };
    const LIGHT_FALLBACK_COLOR = { r: 255, g: 255, b: 255, css: 'rgb(255, 255, 255)' };
    const titlebarMode = typeof window.__GM_TITLEBAR_MODE === 'string'
        ? window.__GM_TITLEBAR_MODE
        : (isMac ? 'macos' : isWin ? 'windows' : 'none');
    const hasOverlayTitlebar = titlebarMode === 'macos' || titlebarMode === 'windows';
    let titlebarZoom = 1;
    let titlebarMaximized = false;
    let titlebarThemeTimer = null;
    let titlebarResizeRaf = null;
    let titlebarAttrObserver = null;
    let titlebarMediaBound = false;
    const origOpen = window.open;
    const origRAF = window.requestAnimationFrame;
    const origCAF = window.cancelAnimationFrame;

    // Unread / notification tracking
    let lastUnreadCount = null;
    let lastTitleRawCount = 0;
    let sawDomUnread = false;
    let notifClosedByAppSinceIncrease = false;
    let lastWebNotifAt = 0;
    let pendingFallbackTimer = null;
    let badgeSyncTimer = null;
    const activeNotifications = new Map();
    // Tray popover: how many conversations it lists, and the last list sent.
    const RECENT_CONVERSATION_LIMIT = 5;
    let lastRecentConversationsJson = null;
    // Contact photos for the popover from <img> avatars: src -> what to send
    // ('' while loading or unreadable). Photos are scaled to PHOTO_SIZE pixels square
    // (twice the popover's largest avatar); keep MAX_PHOTO_CHARS in step with
    // MAX_PHOTO_CHARS in lib.rs.
    const photoCache = new Map();
    const PHOTO_CACHE_LIMIT = 50;
    const PHOTO_SIZE = 64;
    const MAX_PHOTO_CHARS = 100000;
    // How long a new notification is exempt from read-conversation pruning.
    const PRUNE_GRACE_MS = 5000;
    // Marking read from the popover: whether this page's row menus have been
    // found to lack "Mark as read" (then conversations are opened instead),
    // and whether a mark-all-read run is going.
    let rowMenuMarkReadUnavailable = false;
    let markAllReadRunning = false;

    // Timer-backed animation frames requested while hidden: frame id -> timer id.
    const backgroundFrameTimers = new Map();
    let nextBackgroundFrameId = -1;

    // Session-takeover tracking
    let localSessionYielded = false;
    let sessionCheckTimer = null;
    // The connection state last sent to Rust for the tray popover, and when
    // the main UI first showed; with no conversations after the grace period
    // the list really is empty.
    let lastConnectionState = null;
    let mainUiSeenAt = 0;
    let loadingWithoutMainUiSince = 0;
    let loadingFallbackTimer = null;
    const EMPTY_LIST_GRACE_MS = 5000;
    // Markup-proof fallback: if the page stays in 'loading' with no main UI
    // for this long continuously, report 'signed-out' so an unpaired page with
    // unfamiliar markup never sits at "Connecting…" forever.
    const LOADING_SIGNED_OUT_FALLBACK_MS =
        typeof window.__GM_LOADING_SIGNED_OUT_MS === 'number' && window.__GM_LOADING_SIGNED_OUT_MS >= 0
            ? window.__GM_LOADING_SIGNED_OUT_MS
            : 15000;
    const SESSION_CHECK_DELAY_MS = 150;

    // Observers
    let observedTitleEl = null;
    const titleObserver = new MutationObserver(syncBadge);
    const convObserver = new MutationObserver(scheduleBadgeSync);
    const bodyObserver = new MutationObserver(onBodyMutation);

    // =====================================================================
    // Startup: top-level frame
    // =====================================================================
    // Live settings mirrored from Rust (set_settings re-evals these).
    window.__GM_SHOW_NOTIFICATIONS = __GM_NOTIFICATIONS_DEFAULT__;
    window.__GM_BACKGROUND_KEEP_ALIVE = __GM_KEEP_ALIVE_DEFAULT__;

    // Entry points called from Rust via eval.
    window.__gmNativeNotificationClicked = nativeNotificationClicked;
    window.__gmNotificationAction = handleNotificationAction;
    window.__gmPopoverAction = handlePopoverAction;
    window.__GM_SHOW_TAKEOVER_PROMPT = showTakeoverPrompt;
    window.__gmHeartbeat = heartbeat;
    window.__gmSyncTitlebarTheme = syncTitlebarTheme;
    window.__gmSyncWindowChrome = syncWindowChrome;

    // Browser API overrides.
    window.open = routedWindowOpen;
    installNotificationBridge();
    installBackgroundAnimationFrame();

    // Event listeners. Link clicks and keys use the capture phase so we beat
    // the app's own handlers.
    document.addEventListener('dragstart', preventGhostDrag, true);
    document.addEventListener('dragover', showCopyCursorForFiles, true);
    document.addEventListener('click', handleLinkClick, true);
    document.addEventListener('auxclick', handleLinkClick, true);
    document.addEventListener('keydown', handleKeydown, true);
    window.addEventListener('focus', syncBadgeOnFocus);
    window.addEventListener('online', reloadIfStalledAfterReconnect);
    window.addEventListener('online', scheduleSessionCheck);
    window.addEventListener('offline', scheduleSessionCheck);
    setInterval(syncBadge, 2500);

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', onReady);
    } else {
        onReady();
    }
})();
