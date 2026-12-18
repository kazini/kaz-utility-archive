// SNIPPET: Bridge: share a site's cookies/clearance through a helper window on that site
// Extracted from sample/steam-workshop-mirror-downloader.user.js (lines 635-821 when written; search for the function names if they moved).
// Uses helpers defined elsewhere in the sample (el, makeError, hostOf, gmRequest, CONFIG, ...).
// startBridgeWorker runs on the OTHER site's pages; siteRequest/bridgeRequest (main page) send jobs over GM_setValue + value-change listeners; clearanceCookie via GM_cookie is the fallback.

    async function clearanceCookie(url) {
        try {
            if (gmCookieBroken || typeof GM_cookie === 'undefined' || !GM_cookie || !GM_cookie.list) return storedBridgeCookie(url);
            const hit = cookieCache.get(hostOf(url));
            if (hit && Date.now() - hit.t < 60000) return hit.value || storedBridgeCookie(url);
            let answered = false;
            const list = await new Promise((resolve) => {
                const t = setTimeout(() => resolve([]), 1000);
                try {
                    GM_cookie.list({ url: url }, (c, err) => { answered = true; clearTimeout(t); resolve(err ? [] : (c || [])); });
                } catch (e) { clearTimeout(t); resolve([]); }
            });
            if (!answered) gmCookieBroken = true;
            const value = list.filter((c) => /^(cf_clearance|__cf_bm|cf_chl)/.test(c.name)).map((c) => `${c.name}=${c.value}`).join('; ');
            cookieCache.set(hostOf(url), { t: Date.now(), value: value });
            return value || storedBridgeCookie(url);
        } catch (e) {
            return storedBridgeCookie(url);
        }
    }

    // ---------------------------------------------------------------
    // Bridge: the script also runs inside a tab open on the mirror site (see startBridgeWorker).
    // That copy makes requests from within the site's own page, so the site's cookies (the passed
    // human check included) are used no matter what the browser does with the manager's requests.
    // The two copies talk through GM_setValue / GM_addValueChangeListener.
    // ---------------------------------------------------------------

    const BRIDGE_HOSTS = ['skymods.io', 'beta.skymods.io', 'modsbase.com'];
    const BRIDGE_STALE_MS = 6000;

    function bridgeAlive(host) {
        try {
            return Date.now() - Number(GM_getValue('bridge:alive:' + host, 0)) < BRIDGE_STALE_MS;
        } catch (e) {
            return false;
        }
    }

    const bridgeQueues = new Map();
    const bridgeLastUse = {};

    // One job at a time per site; resolves like a GM_xmlhttpRequest answer
    function bridgeRequest(opts) {
        const host = hostOf(opts.url);
        bridgeLastUse[host] = Date.now();
        const prev = bridgeQueues.get(host) || Promise.resolve();
        const run = prev.catch(() => {}).then(() => new Promise((resolve, reject) => {
            const id = Date.now() + '-' + Math.random().toString(36).slice(2);
            let done = false, listener = null;
            const finish = (fn) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                try { if (listener !== null) GM_removeValueChangeListener(listener); } catch (e) { /* ignore */ }
                try { GM_deleteValue('bridge:res:' + id); } catch (e) { /* ignore */ }
                fn();
            };
            const timer = setTimeout(() => finish(() => reject(makeError(`The open ${host} tab did not answer`, { retryable: true }))), 20000);
            listener = GM_addValueChangeListener('bridge:res:' + id, (name, oldV, v) => {
                if (!v) return;
                finish(() => (v.error ? reject(makeError('Bridge tab: ' + v.error, { retryable: true })) : resolve(v)));
            });
            GM_setValue('bridge:job:' + host, { id: id, host: host, method: opts.method || 'GET', url: opts.url, headers: opts.headers || {}, data: opts.data });
        }));
        bridgeQueues.set(host, run.catch(() => {}));
        return run;
    }

    // Runs inside a tab on a mirror site: answers the main page's jobs with fetch() from this page
    function startBridgeWorker() {
        const host = location.hostname;
        const onChallenge = () => /just a moment/i.test(document.title || '') || !!document.querySelector('#challenge-form, .cf-turnstile, #cf-challenge-running');
        const beat = () => { if (!onChallenge()) GM_setValue('bridge:alive:' + host, Date.now()); };
        const badge = el('div', 'position:fixed;right:10px;bottom:10px;z-index:2147483647;background:#1b2838;color:#c7d5e0;border:1px solid #2a475e;border-radius:4px;padding:4px 8px;font:11px sans-serif;opacity:0.85;');
        badge.textContent = '✓ Mirror Downloader: check passed. You can minimize this window, or close it and press "Check again".';
        // The note is only for windows the script opened itself (named like that), and not on ModsBase
        const ours = /^mirror_bridge_/.test(window.name || '');
        const wantBadge = ours && window === window.top && host !== 'modsbase.com';
        const showBadge = () => { if (wantBadge && document.body && !badge.parentNode) document.body.appendChild(badge); };
        // Once the check is passed here, hand the clearance cookie to the main page: then this tab can close
        let lastCookie = '', lastPub = 0;
        const publishCookie = () => {
            if (onChallenge() || typeof GM_cookie === 'undefined' || !GM_cookie || !GM_cookie.list) return;
            if (Date.now() - lastPub < 5000) return;
            lastPub = Date.now();
            try {
                GM_cookie.list({ url: location.href }, (list, err) => {
                    if (err || !list) return;
                    const ck = list.filter((c) => /^(cf_clearance|__cf_bm|cf_chl)/.test(c.name)).map((c) => `${c.name}=${c.value}`).join('; ');
                    if (ck && ck !== lastCookie) {
                        lastCookie = ck;
                        GM_setValue('bridge:cookie:' + host, { cookie: ck, t: Date.now() });
                    }
                });
            } catch (e) { /* no GM_cookie */ }
        };
        // On the check page: scroll the box to click into the middle of the (small) window
        let centered = null;
        const centerChallenge = () => {
            const box = document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile, #challenge-stage');
            if (!box || box === centered) return;
            centered = box;
            try { box.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
        };
        const tick = () => { beat(); if (onChallenge()) centerChallenge(); else centered = null; publishCookie(); showBadge(); badge.style.display = onChallenge() ? 'none' : 'block'; };
        tick();
        setInterval(tick, 2000);
        // A window the script opened closes itself once no Steam page is asking for it any more (tab closed, asleep...)
        if (ours) {
            const born = Date.now();
            setInterval(() => {
                let last = 0;
                try { last = Number(GM_getValue('mirror:client', 0)); } catch (e) { /* ignore */ }
                if (Date.now() - Math.max(last, born) > 180000) { try { window.close(); } catch (e) { /* ignore */ } }
            }, 10000);
        }
        window.addEventListener('beforeunload', () => { try { GM_setValue('bridge:alive:' + host, 0); } catch (e) { /* ignore */ } });
        GM_addValueChangeListener('bridge:job:' + host, async (name, oldV, job, remote) => {
            if (!remote || !job || job.host !== host) return;
            let res;
            try {
                const headers = {};
                Object.keys(job.headers || {}).forEach((k) => { if (/^(accept|content-type)$/i.test(k)) headers[k] = job.headers[k]; });
                const r = await fetch(job.url, { method: job.method || 'GET', headers: headers, body: job.data, credentials: 'include', redirect: 'follow' });
                const text = await r.text();
                const hs = [];
                r.headers.forEach((v, k) => hs.push(`${k}: ${v}`));
                res = { status: r.status, responseText: text, responseHeaders: hs.join('\r\n'), finalUrl: r.url };
            } catch (e) {
                res = { error: String((e && e.message) || e) };
            }
            GM_setValue('bridge:res:' + job.id, res);
        });
    }

    // A request to a site that may be behind a bot check. `pageUrl` is what the
    // "check" button should open for this request.
    // One request at a time per site (the next starts when the previous has answered, plus the usual
    // spacing): bursts of simultaneous requests are what makes sites ask for a human check
    const hostChains = new Map();
    function siteRequest(opts, pageUrl) {
        if (!CONFIG.oneRequestAtATime) return siteRequestNow(opts, pageUrl);
        const host = hostOf(opts.url);
        const prev = hostChains.get(host) || Promise.resolve();
        const run = prev.catch(() => {}).then(() => siteRequestNow(Object.assign({ timeout: 25000 }, opts), pageUrl));
        hostChains.set(host, run.catch(() => {}));
        return run;
    }

    async function siteRequestNow(opts, pageUrl) {
        const host = hostOf(opts.url);
        // A tab open on the site: ask it (its cookies are the ones that count)
        if (bridgeAlive(host) && BRIDGE_HOSTS.includes(host)) {
            verifier.clear(host);
            const br = await bridgeRequest(opts);
            if (!looksLikeChallenge(br)) return br;
        }
        const known = verifier.get(host);
        if (known) throw needsVerifyError(host, known.url);

        const full = Object.assign({}, opts, { headers: browserHeaders(opts.url, opts.headers), anonymous: false });
        const ck = await clearanceCookie(opts.url);
        if (ck) full.cookie = ck;
        const r = await gmRequest(full);
        if (looksLikeChallenge(r)) {
            const url = pageUrl || opts.url;
            verifier.block(host, url);
            throw needsVerifyError(host, url);
        }
        return r;
    }

    // True when the site answers a plain page request without a challenge.
    async function probeHost(url) {
        try {
            const req = { method: 'GET', url: url, headers: browserHeaders(url), anonymous: false, timeout: 20000 };
            const ck = await clearanceCookie(url);
            if (ck) req.cookie = ck;
            const r = await gmRequest(req);
            return !looksLikeChallenge(r);
        } catch (e) {
            return false;
        }
    }

    // A window or tab (or in-page frame) the user can pass the check in.
