// ==UserScript==
// @name         Android Double Pinch to Fullscreen
// @namespace    https://gist.github.com/Kazini
// @version      2.4.3
// @author       Kazini
// @description  Toggle fullscreen with two zoom-out gestures started within 2s (works even when already fully zoomed out); remembers the state per base site. Never blocks zoom. Includes a draggable floating Back button in fullscreen.
// @match        *://*/*
// @updateURL    https://gist.github.com/kazini/a5317adea4e6dcb716554e5e1698d4d3/raw/f2a6526a3aeb0569af3e725883c04f6cab05b2df/android-double-pinch-to-fullscreen.user.js
// @downloadURL  https://gist.github.com/kazini/a5317adea4e6dcb716554e5e1698d4d3/raw/f2a6526a3aeb0569af3e725883c04f6cab05b2df/android-double-pinch-to-fullscreen.user.js
// @noframes
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==


(function () {
    'use strict';

    // ---- Tuning ---------------------------------------------------------
    const MAX_START_GAP_MS = 2000;  // 2nd gesture must START within this of the 1st START
    const MIN_ZOOM_CHANGE  = 1.08;  // zoom must shrink by at least this factor (1/1.08)
    const UNCHANGED_EPS    = 0.015; // |factor-1| below this = "zoom did not change"
    const MIN_CONTACT_MS   = 100;   // two fingers must stay down at least this long
    const MIN_MOVE_PX      = 40;    // if touch events flow: fingers must have moved this much
    const SETTLE_MS        = 300;   // wait after fingers lift / zoom stops changing
    const SETTLE_CANCEL_MS = 600;   // same, when the browser cancelled the touch events
    const HARD_TIMEOUT_MS  = 4000;  // give up on a single gesture after this

    // Floating Back button tuning
    const BTN_SIZE             = 34;
    const EDGE_MARGIN          = 12;
    const DRAG_THRESHOLD_PX    = 6;
    const DISMISS_OVERHANG_PX  = Math.round(BTN_SIZE * 0.35); // ~35% past any edge
    // ---------------------------------------------------------------------

    const SITES_KEY        = 'fullscreenSites';
    const SETTINGS_KEY     = 'settings';
    const BACK_BTN_POS_KEY = 'backBtnPos';

    // ---- Settings (userscript menu) ---------------------------------------
    function loadSettings() {
        try {
            const s = GM_getValue(SETTINGS_KEY, {}) || {};
            return { debug: s.debug === true };
        } catch (e) {
            return { debug: false };
        }
    }
    function saveSettings() {
        try { GM_setValue(SETTINGS_KEY, settings); } catch (e) {}
    }
    let settings = loadSettings();

    // ---- Toast -------------------------------------------------------------
    let toastEl = null, toastTimer = null;
    function toast(msg, force) {
        if (!settings.debug && !force) return;
        try {
            if (!toastEl) {
                toastEl = document.createElement('div');
                toastEl.style.cssText =
                    'position:fixed;left:8px;right:8px;bottom:8px;z-index:2147483647;' +
                    'background:rgba(0,0,0,.85);color:#fff;font:12px/1.3 monospace;' +
                    'padding:6px 8px;border-radius:6px;pointer-events:none;white-space:pre-wrap;';
            }
            toastEl.textContent = msg;
            const parent = getFullscreenTarget() || document.body || document.documentElement;
            if (parent && (!toastEl.isConnected || toastEl.parentElement !== parent)) {
                parent.appendChild(toastEl);
            }
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => toastEl && toastEl.remove(), 3500);
        } catch (e) {}
    }

    // ---- Per-base-site storage -----------------------------------------
    function baseDomain(host) {
        if (/^[\d.]+$/.test(host) || host.includes(':')) return host;
        const p = host.split('.');
        if (p.length <= 2) return host;
        const second = ['co', 'com', 'org', 'net', 'gov', 'edu', 'ac'];
        const n = (p[p.length - 1].length === 2 &&
                   second.includes(p[p.length - 2])) ? 3 : 2;
        return p.slice(-n).join('.');
    }
    const SITE = baseDomain(location.hostname);

    function loadSites() {
        try { return GM_getValue(SITES_KEY, {}) || {}; } catch (e) { return {}; }
    }
    function isSaved() { return loadSites()[SITE] === true; }
    function setSaved(on) {
        const sites = loadSites();
        if (on) sites[SITE] = true; else delete sites[SITE];
        try { GM_setValue(SITES_KEY, sites); } catch (e) {}
    }

    // ---- Fullscreen helpers --------------------------------------------
    function getFullscreenElement() {
        return document.fullscreenElement ||
               document.webkitFullscreenElement ||
               null;
    }
    function isFullscreen() {
        return !!getFullscreenElement();
    }
    function getFullscreenTarget() {
        const fsEl = getFullscreenElement();
        if (!fsEl) return null;
        // Void elements cannot host children; use body/documentElement if a media element is fullscreen
        const voidTags = ['VIDEO', 'IMG', 'INPUT', 'HR', 'BR', 'EMBED', 'IFRAME'];
        if (voidTags.includes(fsEl.tagName)) {
            return document.body || document.documentElement;
        }
        return fsEl;
    }
    function enterFullscreen() {
        if (isFullscreen()) return;
        const el = document.documentElement;
        try {
            const r = el.requestFullscreen
                ? el.requestFullscreen()
                : (el.webkitRequestFullscreen && el.webkitRequestFullscreen());
            if (r && r.catch) {
                // If the browser refuses (no user activation), the saved state
                // stays on and the next tap enters fullscreen.
                r.catch(() => toast('Fullscreen blocked - tap screen to enter', true));
            }
        } catch (e) {
            toast('Fullscreen blocked - tap screen to enter', true);
        }
    }
    function exitFullscreen() {
        if (!isFullscreen()) return;
        try {
            const r = document.exitFullscreen
                ? document.exitFullscreen()
                : (document.webkitExitFullscreen && document.webkitExitFullscreen());
            if (r && r.catch) r.catch(() => {});
        } catch (e) {}
    }
    function toggleFullscreen() {
        if (isFullscreen()) { setSaved(false); exitFullscreen(); }
        else { setSaved(true); enterFullscreen(); }
    }
    function restoreIfSaved() {
        if (isSaved() && !isFullscreen()) enterFullscreen();
    }

    // ---- Floating Fullscreen Back Button ---------------------------------
    const vv = window.visualViewport;
    let backBtnEl = null;
    let dismissedThisSession = false;
    let wasFullscreen = false;
    let currentPos = null; // { x, y } in viewport px
    let dragState = null;

    function getViewportSize() {
        const w = (vv && vv.width) ? vv.width : window.innerWidth;
        const h = (vv && vv.height) ? vv.height : window.innerHeight;
        return {
            w: Math.max(BTN_SIZE + EDGE_MARGIN * 2, Math.round(w)),
            h: Math.max(BTN_SIZE + EDGE_MARGIN * 2, Math.round(h))
        };
    }

    // Default position: bottom-right corner
    function getDefaultPos() {
        const { w, h } = getViewportSize();
        return {
            x: Math.max(EDGE_MARGIN, w - BTN_SIZE - EDGE_MARGIN),
            y: Math.max(EDGE_MARGIN, h - BTN_SIZE - EDGE_MARGIN)
        };
    }

    function clampPos(pos) {
        const { w, h } = getViewportSize();
        const maxX = Math.max(EDGE_MARGIN, w - BTN_SIZE - EDGE_MARGIN);
        const maxY = Math.max(EDGE_MARGIN, h - BTN_SIZE - EDGE_MARGIN);
        return {
            x: Math.min(maxX, Math.max(EDGE_MARGIN, Math.round(pos.x))),
            y: Math.min(maxY, Math.max(EDGE_MARGIN, Math.round(pos.y)))
        };
    }

    function loadSavedPos() {
        try {
            const raw = GM_getValue(BACK_BTN_POS_KEY, null);
            if (!raw || typeof raw.x !== 'number' || typeof raw.y !== 'number') {
                return null;
            }
            if (!Number.isFinite(raw.x) || !Number.isFinite(raw.y)) return null;
            return { x: raw.x, y: raw.y };
        } catch (e) {
            return null;
        }
    }

    function savePos(pos) {
        try {
            GM_setValue(BACK_BTN_POS_KEY, { x: Math.round(pos.x), y: Math.round(pos.y) });
        } catch (e) {}
    }

    function clearSavedPos() {
        try { GM_setValue(BACK_BTN_POS_KEY, null); } catch (e) {}
        currentPos = getDefaultPos();
        if (backBtnEl) {
            applyBtnPosition(currentPos, 1);
        }
        toast('Back button position reset', true);
    }

    function applyBtnPosition(pos, opacity) {
        if (!backBtnEl) return;
        backBtnEl.style.left = pos.x + 'px';
        backBtnEl.style.top = pos.y + 'px';
        if (typeof opacity === 'number') {
            backBtnEl.style.opacity = String(opacity);
        }
    }

    function getDismissProgress(pos) {
        const { w, h } = getViewportSize();
        const overhangLeft   = Math.max(0, -pos.x);
        const overhangRight  = Math.max(0, (pos.x + BTN_SIZE) - w);
        const overhangTop    = Math.max(0, -pos.y);
        const overhangBottom = Math.max(0, (pos.y + BTN_SIZE) - h);
        const maxOverhang    = Math.max(overhangLeft, overhangRight, overhangTop, overhangBottom);
        if (maxOverhang <= 0) return { dismissed: false, opacity: 1 };
        const ratio = Math.min(1, maxOverhang / DISMISS_OVERHANG_PX);
        return {
            dismissed: maxOverhang >= DISMISS_OVERHANG_PX,
            opacity: Math.max(0.2, 1 - ratio * 0.8)
        };
    }

    function stopEvent(e) {
        e.stopPropagation();
    }

    function createBackButton() {
        if (backBtnEl) return backBtnEl;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('aria-label', 'Back');
        btn.title = 'Back (drag to move, drag past edge to hide)';
        btn.style.cssText =
            'position:fixed;right:12px;bottom:12px;width:' + BTN_SIZE + 'px;height:' + BTN_SIZE + 'px;' +
            'z-index:2147483647;display:flex;align-items:center;justify-content:center;' +
            'padding:0;margin:0;border-radius:999px;' +
            'background:rgba(24,24,28,0.68);color:rgba(255,255,255,0.94);' +
            'border:1px solid rgba(255,255,255,0.24);' +
            'backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);' +
            'box-shadow:0 2px 10px rgba(0,0,0,0.35);' +
            'touch-action:none;user-select:none;-webkit-user-select:none;' +
            '-webkit-touch-callout:none;cursor:pointer;outline:none;' +
            'transition:opacity 120ms ease;opacity:1;';

        btn.innerHTML =
            '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" ' +
            'stroke="currentColor" stroke-width="2.2" stroke-linecap="round" ' +
            'stroke-linejoin="round" aria-hidden="true">' +
            '<polyline points="15 18 9 12 15 6"></polyline>' +
            '</svg>';

        // Isolate events from two-finger zoom detector and page handlers
        ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown'].forEach((evt) => {
            btn.addEventListener(evt, stopEvent, { capture: true });
        });

        btn.addEventListener('touchstart', (e) => {
            e.stopPropagation();
            if (e.touches.length !== 1) return;
            const t = e.touches[0];
            const base = currentPos || getDefaultPos();
            dragState = {
                startX: t.clientX,
                startY: t.clientY,
                originX: base.x,
                originY: base.y,
                dragging: false
            };
        }, { passive: false, capture: true });

        btn.addEventListener('touchmove', (e) => {
            e.stopPropagation();
            if (!dragState || e.touches.length !== 1) return;
            const t = e.touches[0];
            const dx = t.clientX - dragState.startX;
            const dy = t.clientY - dragState.startY;
            if (!dragState.dragging && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
                dragState.dragging = true;
                dropGesture();
                lastGestureStart = 0;
            }
            if (dragState.dragging) {
                e.preventDefault();
                const rawPos = {
                    x: dragState.originX + dx,
                    y: dragState.originY + dy
                };
                const { opacity } = getDismissProgress(rawPos);
                applyBtnPosition(rawPos, opacity);
            }
        }, { passive: false, capture: true });

        btn.addEventListener('touchend', (e) => {
            e.stopPropagation();
            if (!dragState) return;
            const wasDragging = dragState.dragging;
            const startX = dragState.startX;
            const startY = dragState.startY;
            dragState = null;

            if (!wasDragging) {
                e.preventDefault();
                history.back();
                return;
            }

            const changed = e.changedTouches && e.changedTouches[0];
            const endX = changed ? changed.clientX : startX;
            const endY = changed ? changed.clientY : startY;
            const rawPos = {
                x: (currentPos ? currentPos.x : getDefaultPos().x) + (endX - startX),
                y: (currentPos ? currentPos.y : getDefaultPos().y) + (endY - startY)
            };
            const { dismissed } = getDismissProgress(rawPos);
            if (dismissed) {
                dismissedThisSession = true;
                destroyBackButton();
                toast('Back button hidden for this fullscreen session');
                return;
            }

            const clamped = clampPos(rawPos);
            currentPos = clamped;
            savePos(clamped);
            applyBtnPosition(clamped, 1);
        }, { passive: false, capture: true });

        btn.addEventListener('touchcancel', (e) => {
            e.stopPropagation();
            dragState = null;
            if (currentPos) applyBtnPosition(currentPos, 1);
        }, { passive: true, capture: true });

        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (e.detail === 0) history.back();
        }, { capture: true });

        backBtnEl = btn;
        return btn;
    }

    function destroyBackButton() {
        dragState = null;
        if (backBtnEl && backBtnEl.isConnected) {
            backBtnEl.remove();
        }
        backBtnEl = null;
    }

    function syncBackButtonVisibility() {
        const fs = isFullscreen();
        if (fs && !wasFullscreen) {
            dismissedThisSession = false;
        }
        wasFullscreen = fs;

        if (!fs || dismissedThisSession || leaving) {
            destroyBackButton();
            return;
        }

        const target = getFullscreenTarget() || document.body || document.documentElement;
        if (!target) return;

        const btn = createBackButton();
        const saved = loadSavedPos();
        currentPos = clampPos(saved || getDefaultPos());
        btn.style.right = 'auto';
        btn.style.bottom = 'auto';
        applyBtnPosition(currentPos, 1);

        if (!btn.isConnected || btn.parentElement !== target) {
            target.appendChild(btn);
        }
    }

    // Leaving fullscreen yourself (swipe/back) clears the saved state,
    // unless we're just navigating away.
    let leaving = false;
    window.addEventListener('pagehide', () => {
        leaving = true;
        destroyBackButton();
    }, true);
    window.addEventListener('beforeunload', () => {
        leaving = true;
        destroyBackButton();
    }, true);
    window.addEventListener('pageshow', () => {
        leaving = false;
        settings = loadSettings();
        syncBackButtonVisibility();
    }, true);
    window.addEventListener('popstate', () => {
        leaving = false;
        syncBackButtonVisibility();
    }, true);
    window.addEventListener('hashchange', () => {
        leaving = false;
        syncBackButtonVisibility();
    }, true);
    window.addEventListener('yt-navigate-finish', () => {
        leaving = false;
        restoreIfSaved();
        syncBackButtonVisibility();
    }, true);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            settings = loadSettings();
            syncBackButtonVisibility();
        }
    });
    document.addEventListener('fullscreenchange', () => {
        if (!isFullscreen() && !leaving) setSaved(false);
        syncBackButtonVisibility();
    });
    document.addEventListener('webkitfullscreenchange', () => {
        if (!isFullscreen() && !leaving) setSaved(false);
        syncBackButtonVisibility();
    });
    window.addEventListener('resize', () => {
        if (!isFullscreen() || dismissedThisSession || !backBtnEl) return;
        currentPos = clampPos(currentPos || loadSavedPos() || getDefaultPos());
        applyBtnPosition(currentPos, 1);
    }, { passive: true });

    // Light check for SPA / dynamic top-layer fullscreen changes that bypass standard events
    setInterval(() => {
        if (leaving) return;
        const fs = isFullscreen();
        const fsEl = getFullscreenTarget();
        const wrongParent = fs && backBtnEl && fsEl && backBtnEl.parentElement !== fsEl;
        if (fs !== wasFullscreen || (fs && !backBtnEl && !dismissedThisSession) || wrongParent) {
            syncBackButtonVisibility();
        }
    }, 500);

    // ---- Menu commands ---------------------------------------------------
    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('Toggle debug toast', () => {
            settings = loadSettings();
            settings.debug = !settings.debug;
            saveSettings();
            toast('Debug toast: ' + (settings.debug ? 'ON' : 'OFF'), true);
        });
        GM_registerMenuCommand('Reset fullscreen state for this site', () => {
            setSaved(false);
            exitFullscreen();
            toast('Fullscreen state cleared for ' + SITE, true);
        });
        GM_registerMenuCommand('Reset Back button position', () => {
            clearSavedPos();
        });
    }

    // ---- Zoom-out detection -------------------------------------------------
    // A "zoom-out gesture" is a two-finger gesture where either:
    //  A) the page zoom level went DOWN, or
    //  B) the page was already at its minimum zoom, the zoom level did not
    //     change, and the browser clearly saw a two-finger gesture (it cancelled
    //     the touch events, or the fingers visibly moved). At minimum zoom the
    //     only pinch that leaves the zoom unchanged is the zoom-out one, since
    //     a zoom-in would have changed it.
    // Zoom is never blocked.
    const getScale = () => (vv ? vv.scale : 1);

    // Lowest zoom level seen on this page = our estimate of "fully zoomed out".
    let minSeen = getScale();
    function noteScale() { minSeen = Math.min(minSeen, getScale()); }
    if (vv) vv.addEventListener('resize', noteScale);

    let g = null;             // current gesture
    let lastGestureStart = 0; // start time of the previous valid gesture

    function dist(t) {
        return Math.hypot(t[0].clientX - t[1].clientX,
                          t[0].clientY - t[1].clientY);
    }

    function dropGesture() {
        if (g) { clearInterval(g.timer); g = null; }
    }

    function startGesture(touches) {
        if (g) finishGesture('new gesture');
        const s = getScale(), now = Date.now();
        minSeen = Math.min(minSeen, s);
        const d = dist(touches);
        g = {
            start: now, d0: d, d1: d, s0: s, s1: s,
            atMin: s <= minSeen * 1.01 + 0.005,
            moves: 0, ended: false, cancelled: false,
            endedAt: 0, lastChange: now,
            timer: setInterval(poll, 40)
        };
    }

    function poll() {
        if (!g) return;
        const now = Date.now(), s = getScale();
        if (Math.abs(s - g.s1) > 0.002) { g.s1 = s; g.lastChange = now; noteScale(); }

        if (g.ended) {
            const wait = g.cancelled ? SETTLE_CANCEL_MS : SETTLE_MS;
            if (now - Math.max(g.endedAt, g.lastChange) >= wait) {
                finishGesture('settled');
                return;
            }
        }
        if (now - g.start > HARD_TIMEOUT_MS) finishGesture('timeout');
    }

    // Returns true if this gesture completed the double zoom-out.
    function finishGesture(why) {
        if (!g) return false;
        const x = g;
        dropGesture();
        x.s1 = getScale();

        const factor   = x.s0 > 0 ? x.s1 / x.s0 : 1;
        const duration = (x.endedAt || Date.now()) - x.start;
        const moved    = Math.abs(x.d1 - x.d0);

        const zoomedOut = factor <= 1 / MIN_ZOOM_CHANGE;                    // A
        const noChange  = Math.abs(factor - 1) <= UNCHANGED_EPS;
        const evidence  = x.cancelled || (x.moves > 0 && moved >= MIN_MOVE_PX);
        const atLimit   = x.atMin && noChange &&
                          duration >= MIN_CONTACT_MS && evidence;           // B
        const valid = zoomedOut || atLimit;

        const info = 'zoom ' + x.s0.toFixed(2) + '→' + x.s1.toFixed(2) +
                     ' (x' + factor.toFixed(2) + ') atMin=' + (x.atMin ? 'yes' : 'no') +
                     '\nmoves ' + x.moves + ' (' + Math.round(moved) + 'px)' +
                     (x.cancelled ? ', cancelled' : '') + ', ' + duration + 'ms [' + why + ']';

        if (!valid) {
            lastGestureStart = 0;
            toast(info + '\nNOT a zoom-out');
            return false;
        }

        const kind = zoomedOut ? 'zoom-out' : 'zoom-out at limit';
        if (lastGestureStart && (x.start - lastGestureStart) <= MAX_START_GAP_MS) {
            lastGestureStart = 0;
            toast(info + '\n' + kind + ' #2 → toggling fullscreen');
            toggleFullscreen();
            return true;
        }
        lastGestureStart = x.start;
        toast(info + '\n' + kind + ' #1 (do a 2nd within 2s)');
        return false;
    }

    const opts = { passive: true, capture: true };

    document.addEventListener('touchstart', (e) => {
        if (e.touches.length === 2) {
            startGesture(e.touches);          // always re-init: no stale state
        } else if (e.touches.length > 2) {
            dropGesture();                    // 3+ fingers: not our gesture
            lastGestureStart = 0;
        }
    }, opts);

    document.addEventListener('touchmove', (e) => {
        if (g && !g.ended && e.touches.length === 2) {
            g.d1 = dist(e.touches);
            g.moves++;
        }
    }, opts);

    document.addEventListener('touchend', (e) => {
        if (g && !g.ended && e.touches.length < 2) {
            g.ended = true;
            g.endedAt = Date.now();
        }
        if (e.touches.length === 0) {
            restoreIfSaved(); // touchend counts as a user gesture
        }
    }, opts);

    // Firefox sends this when it takes over a pinch for native zoom.
    document.addEventListener('touchcancel', () => {
        if (g && !g.ended) {
            g.ended = true;
            g.cancelled = true;
            g.endedAt = Date.now();
            toast('touchcancel: browser took over, watching zoom…');
        }
    }, opts);

    document.addEventListener('click', restoreIfSaved, opts);

    window.addEventListener('DOMContentLoaded', () => {
        noteScale();
        toast('Double zoom-out script loaded (' + SITE + ')');
        restoreIfSaved();
        syncBackButtonVisibility();
    }, { once: true });
})();