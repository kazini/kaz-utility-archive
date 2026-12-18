// SNIPPET: Human-check popups: quiet tiny window -> big centered one, reuse by name, cross-tab lock
// Extracted from sample/steam-workshop-mirror-downloader.user.js (lines 821-1000 when written; search for the function names if they moved).
// Uses helpers defined elsewhere in the sample (el, makeError, hostOf, gmRequest, CONFIG, ...).
// openCheckWindow (popup first, tab fallback), runVerify (auto/user modes, lock, bridge reuse, idle close).

    // A window or tab (or in-page frame) the user can pass the check in.
    // Handle: { close(), alive() }
    // Popup first (same-name popups are reused, so later pages load in the same window); a tab only when
    // popups are blocked. `active` false keeps it in the background; front() brings it forward when you
    // have to interact. Handle: { trackable, popup, close(), alive(), front() }
    function openCheckWindow(url, active, name) {
        try {
            // Quiet: as small as the browser allows, in a corner. Active: a normal window in the middle.
            const features = active
                ? 'popup=yes,width=420,height=560,left=' + Math.max(0, Math.round((screen.width - 420) / 2)) + ',top=' + Math.max(0, Math.round((screen.height - 560) / 2))
                : 'popup=yes,width=100,height=100,left=' + Math.max(0, screen.width - 110) + ',top=' + Math.max(0, screen.height - 160);
            const w = window.open(url, name || 'mirror_check', features);
            if (w) {
                if (!active) { try { w.blur(); window.focus(); } catch (e) { /* ignore */ } }
                return {
                    trackable: true, popup: true, big: !!active,
                    close() { try { w.close(); } catch (e) { /* ignore */ } },
                    alive() { return !w.closed; },
                    front() { try { w.focus(); } catch (e) { /* ignore */ } }
                };
            }
        } catch (e) { /* blocked: fall back to a tab */ }
        try {
            const tab = GM_openInTab(url, { active: !!active, insert: true, setParent: true });
            return {
                trackable: !!tab && typeof tab.closed !== 'undefined', popup: false, big: !!active,
                close() { try { tab.close(); } catch (e) { /* ignore */ } },
                alive() { return !tab || typeof tab.closed === 'undefined' ? true : !tab.closed; },
                front() { /* a tab can't be brought forward; the caller reopens it active */ }
            };
        } catch (e) {
            return null;
        }
    }

    // Only works when the site doesn't forbid being framed (Cloudflare challenge pages usually do).
    // The copy of the script inside the frame acts as the bridge (it runs on the site, in the frame). Starts
    // off-screen so nothing gets in the way; front() slides it into view for the person to interact.
    async function openCheckFrame(url, visible) {
        let r;
        try {
            r = await gmRequest({ method: 'GET', url: url, headers: browserHeaders(url), anonymous: false, timeout: 20000 });
        } catch (e) {
            return null;
        }
        const xfo = headerValue(r.responseHeaders, 'x-frame-options');
        const csp = headerValue(r.responseHeaders, 'content-security-policy');
        if (/deny|sameorigin/i.test(xfo) || /frame-ancestors\s+('none'|'self')/i.test(csp)) return null;

        const SHOWN = 'position:fixed;right:16px;bottom:16px;z-index:99999;width:400px;max-width:calc(100vw - 32px);background:#1b2838;border:1px solid #2a475e;border-radius:4px;box-shadow:0 4px 18px rgba(0,0,0,.6);';
        const HIDDEN = 'position:fixed;left:-10000px;top:0;width:400px;background:#1b2838;';
        const box = el('div', visible ? SHOWN : HIDDEN);
        const bar = el('div', 'display:flex;justify-content:space-between;align-items:center;padding:3px 8px;font-size:11px;color:#c7d5e0;', `Human check: ${hostOf(url)}`);
        const closeBtn = smallButton('✕');
        bar.appendChild(closeBtn);
        const frame = document.createElement('iframe');
        frame.src = url;
        frame.style.cssText = 'width:100%;height:380px;border:0;background:#fff;';
        box.appendChild(bar);
        box.appendChild(frame);
        document.body.appendChild(box);
        let open = true;
        closeBtn.onclick = () => { open = false; box.remove(); };
        return {
            trackable: true, popup: false, frame: true,
            close() { open = false; box.remove(); },
            alive() { return open; },
            front() { box.style.cssText = SHOWN; }
        };
    }

    const INSTANCE = Math.random().toString(36).slice(2); // this page, among possibly several Steam tabs
    const verifyRuns = new Map();
    const verifyWins = new Map();   // host -> the window of a running check
    const bridgeWins = new Map();   // host -> window kept open because the bridge is all that works

    // The site's front page: the check applies to the whole site, no need to sit on one mod's page
    function siteRoot(url) {
        try { return new URL(url).origin + '/'; } catch (e) { return url; }
    }

    // Bring a check window forward; a background tab can't be, so it is reopened active
    function bringToFront(host, url, win) {
        if (win.frame || win.big) { win.front(); return win; }
        // the quiet one hangs: close it and open the visible one for the person
        win.close();
        const nw = openCheckWindow(siteRoot(url), true, 'mirror_bridge_' + host) || win;
        verifyWins.set(host, nw);
        return nw;
    }

    // Checks whether the site lets us through, and if not, gets the human check passed.
    // Quietly first: a background popup (or tab) that browsers often pass by themselves; if that doesn't do
    // it within a few seconds the same window comes to the front for you. It closes by itself once plain
    // requests work (the cookie is handed over by the copy of the script running in it); it stays only while
    // the bridge is all that works, and is closed when it has been idle for a while.
    // mode 'user' (the Check button) fronts the window right away. Resolves true once requests get through.
    function runVerify(entry, mode) {
        const host = entry.host;
        if (verifyRuns.has(host)) {
            const w = verifyWins.get(host);
            if (mode === 'user' && w) verifyWins.set(host, bringToFront(host, entry.url, w));
            return verifyRuns.get(host);
        }
        const run = (async () => {
            if (await probeHost(entry.url)) {
                verifier.clear(host);
                return true;
            }
            // A window on that site is already open (maybe from another Steam tab): it serves everyone
            if (bridgeAlive(host)) {
                await sleep(1500);
                verifier.clear(host);
                return true;
            }
            // Another Steam tab is already getting this check passed: wait for it instead of opening a second window
            const lockKey = 'verify:lock:' + host;
            const heldByOther = () => {
                try {
                    const l = GM_getValue(lockKey, null);
                    return l && l.owner !== INSTANCE && Date.now() - l.t < 15000;
                } catch (e) { return false; }
            };
            const waitUntil = Date.now() + 5 * 60 * 1000;
            while (heldByOther() && Date.now() < waitUntil) {
                await sleep(2500);
                if (await probeHost(entry.url) || bridgeAlive(host)) { verifier.clear(host); return true; }
            }
            const touchLock = () => { try { GM_setValue(lockKey, { owner: INSTANCE, t: Date.now() }); } catch (e) { /* ignore */ } };
            touchLock();
            // An in-page frame first (when the site allows framing), else a popup; both start out of the way
            let win = null;
            if (loadSettings().iframeCheck) win = await openCheckFrame(entry.url, mode === 'user');
            if (!win) win = openCheckWindow(siteRoot(entry.url), mode === 'user', 'mirror_bridge_' + host);
            if (!win) return false;
            verifyWins.set(host, win);

            const start = Date.now();
            const limit = start + 5 * 60 * 1000;
            let fronted = mode === 'user';
            let frontedAt = fronted ? start : 0;
            let solved = false, keepOpen = false;
            while (Date.now() < limit) {
                await sleep(2500);
                touchLock();
                win = verifyWins.get(host) || win;
                if (await probeHost(entry.url)) { solved = true; break; }
                // the script's copy inside that window is running: give it a moment to hand over the cookie,
                // then close the window once plain requests work; keep it only when the bridge is all that works
                if (bridgeAlive(host)) {
                    await sleep(3000);
                    if (!(await probeHost(entry.url))) keepOpen = true;
                    solved = true;
                    break;
                }
                if (!win.alive()) { solved = await probeHost(entry.url); break; }
                if (!fronted && Date.now() - start > 12000) { // quiet attempt didn't work: the person has to do it
                    fronted = true;
                    frontedAt = Date.now();
                    win = bringToFront(host, entry.url, win);
                }
                // the frame didn't get anywhere even in view: a real window may behave better
                if (win.frame && fronted && Date.now() - frontedAt > 45000) {
                    win.close();
                    win = openCheckWindow(siteRoot(entry.url), true, 'mirror_bridge_' + host) || win;
                    verifyWins.set(host, win);
                    frontedAt = Date.now() + 10 * 60 * 1000;
                }
            }
            verifyWins.delete(host);
            try { GM_deleteValue(lockKey); } catch (e) { /* ignore */ }
            if (keepOpen) { bridgeWins.set(host, win); bridgeLastUse[host] = Date.now(); }
            else win.close();
            if (solved) verifier.clear(host);
            return solved;
        })();
        verifyRuns.set(host, run);
        run.then(() => verifyRuns.delete(host), () => verifyRuns.delete(host));
        return run;
    }
