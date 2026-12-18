// ==UserScript==
// @name         Steam Workshop Mirror Downloader
// @namespace    http://tampermonkey.net/
// @version      11.6
// @description  Download Steam Workshop items and whole collections from mirror sources (SkyMods, GGNetwork). Based on Cerulean's userscript.
// @author       Kazini
// @match        https://steamcommunity.com/sharedfiles/filedetails/*
// @match        https://steamcommunity.com/workshop/filedetails/*
// The mirror sites too: a tab open on them acts as a "bridge" (requests made from inside the site's own
// page carry its cookies, so the human check never gets in the way)
// @match        https://skymods.io/*
// @match        https://beta.skymods.io/*
// @match        https://modsbase.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_openInTab
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_cookie
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @connect      api.ggntw.com
// @connect      cdn.ggntw.com
// @connect      ggntw.com
// @connect      skymods.io
// @connect      beta.skymods.io
// @connect      modsbase.com
// @connect      cloud.ovh.net
// @license      MIT
// @homepageURL  https://gist.github.com/kazini/52d151a408a7ebce32d94b6dc87aa6f3
// @downloadURL  https://gist.githubusercontent.com/kazini/52d151a408a7ebce32d94b6dc87aa6f3/raw/steam-workshop-mirror-downloader.user.js
// @updateURL    https://gist.githubusercontent.com/kazini/52d151a408a7ebce32d94b6dc87aa6f3/raw/steam-workshop-mirror-downloader.user.js
// ==/UserScript==

(function () {
    'use strict';

    // ---------------------------------------------------------------
    // Defaults (each can also be changed in the ⚙ options; saved choices win)
    // ---------------------------------------------------------------
    const CONFIG = {
        // During "Download all", also open pages in tabs for mods whose download can't be
        // tracked (a file we can't verify). Off: those are marked "manual" and skipped,
        // and you use the mod's own ⬇ button for them.
        autoOpenTabs: false,
        // Experimental: show a site's human check in an in-page frame when the site allows
        // framing (falls back to a small window or a tab when it doesn't).
        // Requests to the mirror sites go one at a time instead of several at once.
        oneRequestAtATime: true,
        iframeCheck: false,
        // How the file is downloaded: 'browser' hands the link to the browser itself (download managers
        // can take it over; completion can't be tracked), 'script' lets the script download and track it.
        downloadMethod: 'browser',
        // Size of one part, in MB, and the most parts fetched at the same time (it starts lower and adapts to the speed).
        // What the 🔗 buttons do: 'open' the mod page on the mirror site, or 'copy' its link.
        linkAction: 'open',
        // Show the 🔗 buttons and "Copy links" (off by default).
        showLinkButtons: false,
        // Fetch several parts of a file at the same time (off: one part after another).
        multipartDownloads: false,
        chunkSizeMB: 8,
        maxParallelParts: 6,
        // Stored parts of an interrupted download are deleted this many minutes after their last new part.
        partialMaxAgeMinutes: 15,
        // Cap for everything stored from interrupted downloads; the oldest download is cleared first.
        chunkStorageMaxGB: 6
    };

    // ---------------------------------------------------------------
    // Configuration
    // ---------------------------------------------------------------

    const UI_LABEL = 'Mirror Downloads';

    const GGNET_API_URL = 'https://api.ggntw.com/steam.request';
    const MODSBASE_URL = 'https://modsbase.com/';

    // SkyMods: the main site is preferred when it is up, otherwise the beta site is used.
    const SKYMODS_BASES = ['https://skymods.io', 'https://beta.skymods.io'];

    /* Old smods.ru catalogues (disabled; SkyMods supersedes it):
    const SMODS_DEDICATED = {
        '255710': 'https://smods.ru/',                   // Cities: Skylines
        '394360': 'https://hearts-of-iron-4.smods.ru/',  // Hearts of Iron IV
        '281990': 'https://stellaris.smods.ru/'          // Stellaris
    };
    const SMODS_SHARED = 'https://catalogue.smods.ru/';
    */

    // Default priority order (highest first). Changeable in the options panel.
    const DEFAULT_PROVIDER_ORDER = ['skymods', 'ggnetwork'];

    // Retry behaviour (exponential backoff with jitter; each source has its own cooldown)
    const RETRY = {
        maxAttempts: 5,       // total tries per mod and source, including the first
        baseDelayMs: 2000,    // 2s, 4s, 8s, 16s ... (randomised) up to maxDelayMs
        maxDelayMs: 60000
    };
    const CHECK_ATTEMPTS = 3;          // fewer tries when only checking availability
    const MIN_REQUEST_GAP_MS = 400;    // minimum spacing between requests to the same source

    const DEFAULT_CONCURRENCY = 1;  // 1 = strictly one after another, in list order
    const MAX_CONCURRENCY = 5;
    const DEFAULT_BATCH_PAUSE_S = 10;

    const CHECK_CONCURRENCY = 2;               // parallel availability checks
    const AVAIL_TTL_MS = 6 * 60 * 60 * 1000;   // how long a check result is remembered
    const BLOCK_TTL_MS = 10 * 60 * 1000;       // how long a bot-check block is assumed to last

    const HISTORY_KEY = 'downloadedMods';
    const AVAIL_KEY = 'availability';
    const SETTINGS_KEY = 'settings';

    const NOT_AVAIL = 'not available from any source';

    const COLORS = {
        info: '#c7d5e0',
        working: '#ffa500',
        ok: '#90ee90',
        error: '#ff6b6b',
        dim: '#8aa4bd'
    };

    let gmDownloadUnusable = false; // set if the userscript manager can't do GM_download at all

    // ---------------------------------------------------------------
    // Generic helpers
    // ---------------------------------------------------------------

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function clamp(n, min, max) {
        return Math.min(max, Math.max(min, n));
    }

    function makeError(message, props) {
        const err = new Error(message);
        if (props) Object.assign(err, props);
        return err;
    }

    // Sleep in short slices so a Cancel press is noticed quickly.
    async function sleepAbortable(ms, shouldAbort) {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (shouldAbort && shouldAbort()) throw makeError('Cancelled', { cancelled: true });
            await sleep(Math.min(250, end - Date.now()));
        }
        if (shouldAbort && shouldAbort()) throw makeError('Cancelled', { cancelled: true });
    }

    function getWorkshopId() {
        return new URLSearchParams(window.location.search).get('id');
    }

    function itemUrl(id) {
        return `https://steamcommunity.com/sharedfiles/filedetails/?id=${id}`;
    }

    // The game's App ID (used to pick the right smods.ru catalogue).
    function getAppId() {
        const tab = document.querySelector('.apphub_sectionTab');
        const href = tab && tab.getAttribute('href');
        const m1 = href && href.match(/\/app\/(\d+)/);
        if (m1) return m1[1];
        const withAttr = document.querySelector('.apphub_OtherSiteInfo a[data-appid]') ||
                         document.querySelector('[data-appid]');
        if (withAttr) return withAttr.getAttribute('data-appid') || '';
        const link = document.querySelector('.apphub_HeaderTop a[href*="/app/"]') ||
                     document.querySelector('a[href*="steamcommunity.com/app/"]');
        const m = link && link.getAttribute('href').match(/\/app\/(\d+)/);
        return m ? m[1] : '';
    }

    function sanitizeName(name, fallback) {
        return (name || '')
            .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 100)
            .replace(/[. ]+$/, '') || fallback || 'file';
    }

    function getExtension(filename) {
        const m = (filename || '').match(/\.[A-Za-z0-9]{1,6}$/);
        return m ? m[0].toLowerCase() : '';
    }

    function filenameFromUrl(url) {
        try {
            const p = new URL(url).pathname;
            return decodeURIComponent(p.substring(p.lastIndexOf('/') + 1));
        } catch (e) {
            return '';
        }
    }

    function hostOf(url) {
        try { return new URL(url).hostname; } catch (e) { return ''; }
    }

    function absUrl(href, base) {
        if (!href) return '';
        try { return new URL(href, base).href; } catch (e) { return ''; }
    }

    function copyText(text) {
        return new Promise((resolve, reject) => {
            if (typeof GM_setClipboard === 'function') {
                try {
                    GM_setClipboard(text, 'text');
                    resolve();
                    return;
                } catch (e) { /* fall through */ }
            }
            navigator.clipboard.writeText(text).then(resolve, reject);
        });
    }

    // Plain browser download of a text file generated by the script.
    function saveTextFile(fileName, text) {
        const blob = new Blob(['﻿' + text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    function el(tag, css, text) {
        const node = document.createElement(tag);
        if (css) node.style.cssText = css;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    // ---------------------------------------------------------------
    // Title matching (for mods that can't be found by their ID)
    // ---------------------------------------------------------------

    function normTitle(s) {
        let t = (s || '').toLowerCase();
        try { t = t.normalize('NFKD').replace(/[̀-ͯ]/g, ''); } catch (e) { /* ignore */ }
        return t.replace(/&/g, ' and ')
            .replace(/[^a-z0-9À-ɏͰ-ϿЀ-ӿ぀-ヿ一-鿿가-힯]+/g, ' ')
            .trim().replace(/\s+/g, ' ');
    }

    function titleTokens(s) {
        const n = normTitle(s);
        return n ? n.split(' ') : [];
    }

    // How well does a search result's title fit the workshop item's title?
    // exact: same after normalisation. ok: close enough to trust when nothing else disagrees.
    function titleScore(want, got) {
        const a = titleTokens(want);
        const b = titleTokens(got);
        if (!a.length || !b.length) return { exact: false, ok: false, dice: 0, extra: 99 };
        if (a.join(' ') === b.join(' ')) return { exact: true, ok: true, dice: 1, extra: 0 };

        const counts = new Map();
        a.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1));
        let common = 0;
        b.forEach((t) => {
            const c = counts.get(t) || 0;
            if (c > 0) { common++; counts.set(t, c - 1); }
        });
        const dice = (2 * common) / (a.length + b.length);
        const allWanted = common === a.length;     // every word of the workshop title is in the result
        const extra = b.length - common;           // words the result adds
        const ok = (allWanted && extra <= 2) || dice >= 0.85;
        return { exact: false, ok: ok, dice: dice, extra: extra };
    }

    // ---------------------------------------------------------------
    // Persistent storage: download history, availability cache, settings
    //
    // Only downloads whose completion was actually verified count as
    // "already downloaded". Older entries without the flag are ignored.
    // ---------------------------------------------------------------

    function readStore(key) {
        try {
            return GM_getValue(key, {}) || {};
        } catch (e) {
            return {};
        }
    }

    function getHistory() {
        return readStore(HISTORY_KEY);
    }

    function isVerified(history, id) {
        const entry = history[id];
        return !!(entry && entry.verified);
    }

    function recordDownload(id, title, file, how, provider, bytes) {
        const history = getHistory();
        history[id] = {
            title: title, file: file || '', time: Date.now(), verified: true,
            how: how || 'download', provider: provider || '', bytes: bytes || 0
        };
        GM_setValue(HISTORY_KEY, history);
    }

    function forgetDownload(id) {
        const history = getHistory();
        delete history[id];
        GM_setValue(HISTORY_KEY, history);
    }

    function clearHistory() {
        GM_setValue(HISTORY_KEY, {});
    }

    // Availability cache: { [modId]: { [providerId]: {s, t, m} } }
    // Only definite answers ('ok' / 'missing') are cached.
    function getAvailCache() {
        return readStore(AVAIL_KEY);
    }

    function getProviderAvail(cache, id, providerId) {
        const entry = cache[id];
        if (!entry || entry.s !== undefined) return null; // entries from older versions are ignored
        const pe = entry[providerId];
        return pe && (Date.now() - pe.t < AVAIL_TTL_MS) ? pe : null;
    }

    // For 'ok' answers the message slot holds the provider's page for the mod.
    function cacheProviderAvail(id, providerId, status, message) {
        const cache = getAvailCache();
        let entry = cache[id];
        if (!entry || entry.s !== undefined) entry = {};
        entry[providerId] = { s: status, t: Date.now(), m: message || '' };
        cache[id] = entry;
        GM_setValue(AVAIL_KEY, cache);
    }

    function clearAvail(ids) {
        const cache = getAvailCache();
        ids.forEach((id) => { delete cache[id]; });
        GM_setValue(AVAIL_KEY, cache);
    }

    function loadSettings() {
        const s = readStore(SETTINGS_KEY);
        return {
            concurrency: clamp(parseInt(s.concurrency, 10) || DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY),
            batchSize: Math.max(0, parseInt(s.batchSize, 10) || 0),
            batchPause: s.batchPause === undefined ? DEFAULT_BATCH_PAUSE_S : Math.max(0, Number(s.batchPause) || 0),
            autoOpenTabs: s.autoOpenTabs === undefined ? CONFIG.autoOpenTabs : !!s.autoOpenTabs,
            iframeCheck: s.iframeCheck === undefined ? CONFIG.iframeCheck : !!s.iframeCheck,
            downloadMethod: ['chunked', 'script', 'browser'].includes(s.downloadMethod) ? s.downloadMethod : CONFIG.downloadMethod,
            linkAction: s.linkAction === 'copy' || s.linkAction === 'open' ? s.linkAction : CONFIG.linkAction,
            showLinkButtons: s.showLinkButtons === undefined ? CONFIG.showLinkButtons : !!s.showLinkButtons,
            multipartDownloads: s.multipartDownloads === undefined ? CONFIG.multipartDownloads : !!s.multipartDownloads,
            chunkSizeMB: clamp(Number(s.chunkSizeMB) || CONFIG.chunkSizeMB, 1, 64),
            maxParallelParts: clamp(parseInt(s.maxParallelParts, 10) || CONFIG.maxParallelParts, 1, 16),
            partialMaxAgeMinutes: Number(s.partialMaxAgeMinutes) > 0 ? Number(s.partialMaxAgeMinutes) : CONFIG.partialMaxAgeMinutes,
            chunkStorageMaxGB: Number(s.chunkStorageMaxGB) > 0 ? Number(s.chunkStorageMaxGB) : CONFIG.chunkStorageMaxGB
        };
    }

    // Merges into the stored settings so different parts of the UI don't overwrite each other.
    function saveSettings(partial) {
        try {
            const s = readStore(SETTINGS_KEY);
            Object.assign(s, partial);
            GM_setValue(SETTINGS_KEY, s);
        } catch (e) { /* ignore */ }
        try { document.dispatchEvent(new Event('mirror-settings')); } catch (e) { /* ignore */ }
    }

    // ---------------------------------------------------------------
    // Retry with exponential backoff
    //
    //  - sharedBackoff errors (a source is overloaded: 429, 5xx, network) put a
    //    cooldown on that source's `gate`, so every parallel worker and every
    //    later batch or list item pauses too, instead of each hammering the
    //    server alone. Each source has its own gate.
    //  - other retryable errors (e.g. one interrupted download) only delay
    //    that one mod.
    // ---------------------------------------------------------------

    function createGate(gap) {
        return {
            gap: gap || MIN_REQUEST_GAP_MS,
            blockedUntil: 0,
            lastStart: 0,

            penalize(ms) {
                this.blockedUntil = Math.max(this.blockedUntil, Date.now() + ms);
            },

            // Resolves when it is this caller's turn to start a request. Start times
            // are spaced by MIN_REQUEST_GAP_MS and held back during a cooldown.
            async wait(shouldAbort) {
                for (;;) {
                    if (shouldAbort && shouldAbort()) throw makeError('Cancelled', { cancelled: true });
                    const now = Date.now();
                    const earliest = Math.max(this.blockedUntil, this.lastStart + this.gap);
                    if (now >= earliest) {
                        this.lastStart = now;
                        return;
                    }
                    await sleep(Math.min(earliest - now, 250));
                }
            }
        };
    }

    const defaultGate = createGate();

    function parseRetryAfter(value) {
        if (!value) return 0;
        const secs = Number(value);
        if (!isNaN(secs)) return Math.min(Math.max(0, secs * 1000), 120000);
        const date = Date.parse(value);
        return isNaN(date) ? 0 : Math.min(Math.max(0, date - Date.now()), 120000);
    }

    function isRetryableStatus(status) {
        return status === 408 || status === 429 || status >= 500;
    }

    // "Equal jitter": half fixed, half random, doubling each attempt.
    function backoffDelay(attempt, retryAfterMs) {
        const exp = Math.min(RETRY.maxDelayMs, RETRY.baseDelayMs * Math.pow(2, attempt));
        const jittered = exp / 2 + Math.random() * (exp / 2);
        return Math.max(jittered, retryAfterMs || 0);
    }

    // task() is retried while it throws errors flagged `retryable`.
    // opts: { gate, maxAttempts, shouldAbort(), onRetry({attempt, max, delayMs, error}) }
    async function withBackoff(task, opts) {
        const o = opts || {};
        const gate = o.gate || defaultGate;
        const maxAttempts = o.maxAttempts || RETRY.maxAttempts;
        let attempt = 0;
        for (;;) {
            await gate.wait(o.shouldAbort);
            try {
                return await task();
            } catch (e) {
                if (!e || e.cancelled) throw e;
                const canRetry = e.retryable && attempt < maxAttempts - 1;
                if (!canRetry) {
                    if (attempt > 0) e.message += ` (gave up after ${attempt + 1} attempts)`;
                    throw e;
                }
                const delay = backoffDelay(attempt, e.retryAfterMs);
                attempt++;
                if (o.onRetry) o.onRetry({ attempt: attempt, max: maxAttempts, delayMs: delay, error: e });
                if (e.sharedBackoff) {
                    gate.penalize(delay); // gate.wait() at the top of the loop does the sleeping
                } else {
                    await sleepAbortable(delay, o.shouldAbort);
                }
            }
        }
    }

    // ---------------------------------------------------------------
    // Work scheduling: simultaneous workers and batches
    //   concurrency 1, batch 0  -> plain list order, one at a time
    //   concurrency N           -> N at once
    //   batch size B            -> process B mods, pause, then the next B
    // ---------------------------------------------------------------

    async function runPool(queue, concurrency, worker, shouldStop) {
        let next = 0;
        const runners = [];
        const count = Math.min(concurrency, queue.length);
        for (let r = 0; r < count; r++) {
            runners.push((async () => {
                while (!shouldStop()) {
                    const idx = next++;
                    if (idx >= queue.length) return;
                    await worker(queue[idx], idx);
                }
            })());
        }
        await Promise.all(runners);
    }

    async function runBatches(queue, cfg, worker) {
        const size = cfg.batchSize > 0 ? cfg.batchSize : queue.length;
        for (let start = 0; start < queue.length && !cfg.shouldStop(); start += size) {
            const slice = queue.slice(start, start + size);
            await runPool(slice, cfg.concurrency, (item, i) => worker(item, start + i), cfg.shouldStop);
            const more = start + size < queue.length;
            if (more && !cfg.shouldStop() && cfg.pauseMs > 0) {
                if (cfg.onPause) cfg.onPause(Math.round(cfg.pauseMs / 1000));
                try {
                    await sleepAbortable(cfg.pauseMs, cfg.shouldStop);
                } catch (e) {
                    if (!e.cancelled) throw e;
                }
            }
        }
    }

    // ---------------------------------------------------------------
    // HTTP helpers
    // ---------------------------------------------------------------

    function headerValue(headers, name) {
        if (!headers) return '';
        const m = headers.match(new RegExp('^' + name + ':\\s*(.*)$', 'im'));
        return m ? m[1].trim() : '';
    }

    // Promise wrapper around GM_xmlhttpRequest. Network failures are flagged retryable.
    function gmRequest(opts) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest(Object.assign({
                timeout: 60000,
                onload: (r) => resolve(r),
                onerror: () => reject(makeError('Network error', { retryable: true, sharedBackoff: true })),
                ontimeout: () => reject(makeError('Request timed out', { retryable: true, sharedBackoff: true }))
            }, opts));
        });
    }

    function httpError(label, r, extra) {
        return makeError(`${label}: HTTP ${r.status}`, Object.assign({
            retryable: isRetryableStatus(r.status),
            sharedBackoff: true,
            retryAfterMs: parseRetryAfter(headerValue(r.responseHeaders, 'retry-after'))
        }, extra || {}));
    }

    // ---------------------------------------------------------------
    // Bot checks (Cloudflare "Just a moment...")
    //
    // A script can't pass these on its own, but the browser can: once you pass the
    // check in a normal tab, the browser keeps the clearance cookie and the script's
    // requests (which carry your browser's cookies and user agent) get through.
    // The script never retries a blocked site blindly: it remembers the block, shows
    // a banner with an "Open check" button, and rechecks after you're done.
    // ---------------------------------------------------------------

    const verifier = {
        blocked: new Map(),     // host -> { host, url, since }
        dismissed: new Set(),   // hosts whose check was dismissed this visit (never stored)
        listeners: new Set(),

        // "Dismiss": stop asking about this site for this page visit; its pages are opened for you instead
        dismiss(host) {
            this.dismissed.add(host);
            this.blocked.delete(host);
            this.emit();
        },
        isDismissed(hosts) { return hosts.some((h) => this.dismissed.has(h)); },

        block(host, url) {
            if (this.dismissed.has(host)) return;
            if (!this.blocked.has(host)) this.blocked.set(host, { host: host, url: url, since: Date.now() });
            this.emit();
        },
        clear(host) {
            if (this.blocked.delete(host)) this.emit();
        },
        get(host) {
            if (this.dismissed.has(host)) return null;
            const e = this.blocked.get(host);
            if (e && Date.now() - e.since > BLOCK_TTL_MS) {
                this.blocked.delete(host);
                return null;
            }
            return e || null;
        },
        list() {
            Array.from(this.blocked.keys()).forEach((h) => this.get(h));
            return Array.from(this.blocked.values());
        },
        onChange(fn) { this.listeners.add(fn); },
        emit() {
            this.listeners.forEach((fn) => { try { fn(); } catch (e) { /* ignore */ } });
        }
    };

    function looksLikeChallenge(r) {
        const body = (r.responseText || '').slice(0, 6000);
        if (/cf-mitigated:\s*challenge/i.test(r.responseHeaders || '')) return true;
        if ((r.status === 403 || r.status === 503) &&
            /just a moment|cf-chl|challenge-platform|attention required/i.test(body)) return true;
        return /<title>\s*just a moment/i.test(body);
    }

    function needsVerifyError(host, url) {
        return makeError(`${host} is asking for a human check`, { needsVerify: true, host: host, verifyUrl: url });
    }

    // Headers a normal page load of the site would carry. Cloudflare's clearance cookie is tied
    // to the browser's user agent, so the real one is sent.
    function browserHeaders(url, extra) {
        let origin = '';
        try { origin = new URL(url).origin; } catch (e) { /* ignore */ }
        return Object.assign({
            'User-Agent': navigator.userAgent,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': navigator.language || 'en-US,en;q=0.9',
            'Referer': origin + '/',
            'Sec-Fetch-Dest': 'document',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Site': 'same-origin',
            'Sec-Fetch-User': '?1',
            'Upgrade-Insecure-Requests': '1'
        }, extra || {});
    }

    // Some browsers don't hand the clearance cookie to the userscript manager's requests (cookie
    // partitioning). Where GM_cookie exists, the cookie is read and sent along explicitly.
    function storedBridgeCookie(url) {
        try {
            const c = GM_getValue('bridge:cookie:' + hostOf(url), null);
            return c && c.cookie && Date.now() - c.t < 6 * 3600 * 1000 ? c.cookie : '';
        } catch (e) {
            return '';
        }
    }

    let gmCookieBroken = false;      // GM_cookie.list never answered: stop asking
    const cookieCache = new Map();   // host -> { t, value }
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

    // Windows kept for the bridge close once nothing has used them for a while
    setInterval(() => {
        bridgeWins.forEach((w, host) => {
            if (!w.alive()) bridgeWins.delete(host);
            else if (Date.now() - (bridgeLastUse[host] || 0) > 90000) { w.close(); bridgeWins.delete(host); }
        });
    }, 10000);

    // The window pages are opened in for you; one window is reused and closed when the run is over
    let pageWin = null;
    function closePageWindow() {
        if (pageWin && pageWin.alive()) pageWin.close();
        pageWin = null;
    }

    // ---------------------------------------------------------------
    // Source: GGNetwork
    // Errors flagged `unavailable` mean GGNetwork answered but has no download for this mod.
    // ---------------------------------------------------------------

    function extractDownloadUrl(data) {
        if (!data) return null;
        let url = data.download_url || data.url || data.link || data.file || data.download;
        if (!url && data.data) {
            url = data.data.download_url || data.data.url || data.data.link || data.data.file;
        }
        return url || null;
    }

    function extractReason(data) {
        if (!data) return '';
        const r = data.error || data.message || data.msg || data.detail ||
                  (data.data && (data.data.error || data.data.message));
        return typeof r === 'string' ? r.slice(0, 120) : '';
    }

    async function ggnetRequest(workshopUrl) {
        const r = await gmRequest({
            method: 'POST',
            url: GGNET_API_URL,
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json, text/plain, */*',
                'Origin': 'https://ggntw.com',
                'Referer': 'https://ggntw.com/'
            },
            data: JSON.stringify({ url: workshopUrl })
        });

        if (r.status !== 200) {
            throw httpError('GGNetwork', r, { unavailable: [400, 404, 410, 422].indexOf(r.status) !== -1 });
        }
        let data;
        try {
            data = JSON.parse(r.responseText);
        } catch (e) {
            console.error('[GGNetwork] Parse error:', e, r.responseText);
            throw makeError('GGNetwork sent an unreadable answer');
        }
        const url = extractDownloadUrl(data);
        if (url) return url;

        console.log('[GGNetwork] response without a download link:', data);
        const reason = extractReason(data);
        if (reason) throw makeError(`GGNetwork: ${reason}`, { unavailable: true });
        // No link and no error: the mod is probably still being prepared. Ask again a few times.
        throw makeError('GGNetwork has no download link yet', { retryable: true });
    }

    // ---------------------------------------------------------------
    // Search by name (reusable by any source)
    //   titleSearchQueries(title)       -> queries to try, most specific first
    //   rankByTitle(title, candidates)  -> candidates ({title, ...}) that fit, best first:
    //                                      exact normalised title, then the fewest extra words
    //   A source still has to confirm a candidate (e.g. by its page) before trusting it.
    // ---------------------------------------------------------------

    function steamIdsIn(html) {
        const ids = new Set();
        const re = /filedetails\/?\?[^"'<>\s]*?\bid=(\d+)/gi;
        let m;
        while ((m = re.exec(html || '')) !== null) ids.add(m[1]);
        return ids;
    }

    function findDownloadHref(doc, base) {
        const anchors = Array.from(doc.querySelectorAll('a[href]'))
            .map((a) => ({ a: a, href: absUrl(a.getAttribute('href'), base) }))
            .filter((x) => /^https?:/i.test(x.href));
        const isModsbase = (x) => /(^|\.)modsbase\.com$/i.test(hostOf(x.href));
        let hit = anchors.find(isModsbase);
        if (!hit) hit = anchors.find((x) => x.a.matches('.skymods-excerpt-btn, a[class*="download"], .download-btn a, a.btn-download'));
        if (!hit) {
            hit = anchors.find((x) => /download|скачать/i.test(x.a.textContent) &&
                !/steamcommunity|steampowered|discord|t\.me|vk\.com|facebook|twitter|youtube/i.test(x.href));
        }
        return hit ? hit.href : '';
    }

    function titleSearchQueries(title) {
        const words = titleTokens(title);
        const queries = [];
        if (words.length) {
            queries.push(words.slice(0, 8).join(' '));
            if (words.length > 4) queries.push(words.slice(0, 4).join(' '));
        }
        return queries;
    }

    function rankByTitle(wantTitle, candidates) {
        return candidates
            .map((c) => ({ c: c, s: titleScore(wantTitle, c.title) }))
            .filter((x) => x.s.ok)
            .sort((x, y) => (Number(y.s.exact) - Number(x.s.exact)) || (y.s.dice - x.s.dice) || (x.s.extra - y.s.extra))
            .map((x) => x.c);
    }

    // ---------------------------------------------------------------
    // Source: SkyMods (beta.skymods.io now, skymods.io when it is up) + modsbase.com
    //
    //   GET <base>/search?q=<steam workshop id>   (the ID is unique and game-independent)
    //   The result card whose "View on Steam Workshop" link carries exactly that ID is the mod;
    //   its page has one download button (a[data-umami-event="download"]) pointing at modsbase.com
    //   (the other modsbase links on the page are older versions).
    //   Collections found the same way give a single "bundled collection" download.
    //
    // Search by name, NOT coded yet (keep for when it is needed):
    //   <base>/search?q=Old%20World%20Blues                          - filter by name among the cards in the "Mods" section
    //   <base>/search?q=Old+World+Blues&game=hearts-of-iron-iv       - same, limited to one game
    //   (use titleSearchQueries() / rankByTitle() above, then confirm on the mod page)
    //
    // A mod only counts as available once a result card with its exact ID and a download button
    // were both found. An unreachable or unreadable site is NOT available.
    // ---------------------------------------------------------------

    function steamIdOfHref(href) {
        const m = (href || '').match(/filedetails\/?\?[^#]*?\bid=(\d+)/i);
        return m ? m[1] : '';
    }

    let skymodsBaseCache = { t: 0, base: '' };

    // Main site if it answers properly, else the beta site.
    let skymodsBaseProbe = null; // the probe in flight: every mod waits for the same one
    async function skymodsBases() {
        const beta = SKYMODS_BASES[1];
        if (skymodsBaseCache.base && Date.now() - skymodsBaseCache.t < 10 * 60 * 1000) {
            return skymodsBaseCache.base === beta ? [beta] : [skymodsBaseCache.base, beta];
        }
        if (!skymodsBaseProbe) {
            skymodsBaseProbe = (async () => {
                let base = beta;
                try {
                    const url = SKYMODS_BASES[0] + '/search?q=0';
                    const opts = { method: 'GET', url: url, headers: browserHeaders(url), anonymous: false, timeout: 15000 };
                    const r = bridgeAlive(hostOf(url)) ? await bridgeRequest(opts) : await gmRequest(opts);
                    if (r.status >= 200 && r.status < 400 && !looksLikeChallenge(r) && /skymods/i.test(r.responseText || '')) base = SKYMODS_BASES[0];
                } catch (e) { /* main site is down */ }
                skymodsBaseCache = { t: Date.now(), base: base };
                return base;
            })();
            skymodsBaseProbe.then(() => { skymodsBaseProbe = null; }, () => { skymodsBaseProbe = null; });
        }
        const base = await skymodsBaseProbe;
        return base === beta ? [beta] : [base, beta];
    }

    function parseSkymodsSearch(html, base, steamId) {
        const doc = new DOMParser().parseFromString(html || '', 'text/html');
        const understood = /skymods/i.test(doc.title || '') || !!doc.querySelector('input[name="q"]');
        let hit = null;
        const anchors = Array.from(doc.querySelectorAll('a[href*="steamcommunity.com/sharedfiles/filedetails"]'));
        for (const a of anchors) {
            if (steamIdOfHref(a.getAttribute('href')) !== steamId) continue;
            let node = a.parentElement;
            for (let up = 0; node && up < 8; up++, node = node.parentElement) {
                const link = node.querySelector('h3 a[href], h2 a[href]');
                if (link) {
                    hit = { title: link.textContent.trim(), href: absUrl(link.getAttribute('href'), base) };
                    break;
                }
            }
            if (hit) break;
        }
        return { hit: hit, understood: understood };
    }

    function parseSkymodsPage(html, base, steamId) {
        const doc = new DOMParser().parseFromString(html || '', 'text/html');
        const btn = doc.querySelector('a[data-umami-event="download"][href]');
        const idOk = !!doc.querySelector(`a[data-umami-event-steam-id="${steamId}"]`) || steamIdsIn(html).has(steamId);
        // A collection page has no download button of its own, only a "Collection items" list
        const members = [];
        doc.querySelectorAll('#items article').forEach((art) => {
            const st = art.querySelector('a[href*="steamcommunity.com/sharedfiles/filedetails"]');
            const id = steamIdOfHref(st && st.getAttribute('href'));
            const link = art.querySelector('h3 a[href], h2 a[href]');
            if (id) members.push({ id: id, title: link ? link.textContent.trim() : '', page: link ? absUrl(link.getAttribute('href'), base) : '' });
        });
        return { idOk: idOk, downloadHref: btn ? absUrl(btn.getAttribute('href'), base) : '', members: members };
    }

    const skymodsInfo = new Map(); // steam id -> { t, info }

    // Resolves { pageUrl, title, downloadHref }, or throws (errors flagged `unavailable` mean "not there").
    async function skymodsLocate(item) {
        const cached = skymodsInfo.get(item.id);
        if (cached && Date.now() - cached.t < 10 * 60 * 1000) return cached.info;

        const bases = await skymodsBases();
        let understood = false;
        let lastErr = null;
        for (const base of bases) {
            try {
                const url = `${base}/search?q=${encodeURIComponent(item.id)}`;
                const r = await siteRequest({ method: 'GET', url: url }, url);
                if (r.status >= 400) throw httpError('SkyMods', r);
                const res = parseSkymodsSearch(r.responseText, base, item.id);
                understood = understood || res.understood;
                if (!res.hit) continue;

                const pr = await siteRequest({ method: 'GET', url: res.hit.href }, res.hit.href);
                if (pr.status >= 400) throw httpError('SkyMods', pr);
                const page = parseSkymodsPage(pr.responseText, base, item.id);
                if (!page.idOk) continue; // the page doesn't confirm this ID: not this mod
                if (!page.downloadHref && !page.members.length) {
                    throw makeError('Found on SkyMods, but its page has no download button', { unavailable: true });
                }
                const info = { pageUrl: res.hit.href, title: res.hit.title, downloadHref: page.downloadHref, members: page.members };
                skymodsInfo.set(item.id, { t: Date.now(), info: info });
                return info;
            } catch (e) {
                if (e && (e.cancelled || e.needsVerify || e.unavailable)) throw e;
                lastErr = e;
            }
        }
        if (lastErr) throw lastErr;
        if (!understood) throw makeError('SkyMods sent a page this script does not understand');
        throw makeError('Not found on SkyMods', { unavailable: true });
    }

    /* ---- Old smods.ru source (disabled; SkyMods supersedes it). To bring it back: restore the
       @connect lines, the SMODS_* constants and the PROVIDERS entry. ----

    function smodsSearchUrl(appId, query) {
        const q = encodeURIComponent(query);
        const dedicated = SMODS_DEDICATED[appId];
        if (dedicated) return `${dedicated}?s=${q}`;
        return `${SMODS_SHARED}?s=${q}` + (appId ? `&app=${encodeURIComponent(appId)}` : '');
    }

    // Steam item IDs mentioned as Workshop links inside some HTML.

    function parseSmodsResults(html, base) {
        const doc = new DOMParser().parseFromString(html || '', 'text/html');
        const items = [];
        const seen = new Set();
        doc.querySelectorAll('article, .post-inner, .type-post, li.post, .search-result').forEach((node) => {
            const a = node.querySelector('h1 a[href], h2 a[href], h3 a[href], .entry-title a[href], .post-title a[href]');
            if (!a) return;
            const href = absUrl(a.getAttribute('href'), base);
            if (!href || seen.has(href) || !/^https?:/i.test(href)) return;
            seen.add(href);
            const btn = node.querySelector('.skymods-excerpt-btn[href]');
            items.push({
                title: a.textContent.trim(),
                href: href,
                html: node.innerHTML,
                btnHref: btn ? absUrl(btn.getAttribute('href'), base) : ''
            });
        });

        const text = (doc.body && doc.body.textContent) || '';
        const emptyMarker = !!doc.querySelector('.no-results, body.search-no-results') ||
            /nothing found|no results|nothing matched|ничего не найдено/i.test(text);
        const isSearchPage = !!doc.querySelector('input[name="s"], form[role="search"], .search-form, body.search');
        return { items: items, understood: items.length > 0 || (emptyMarker && isSearchPage) };
    }

    async function smodsSearch(query) {
        const url = smodsSearchUrl(getAppId(), query);
        const r = await siteRequest({ method: 'GET', url: url, headers: { 'Accept': 'text/html,application/xhtml+xml' } }, url);
        if (r.status >= 400) throw httpError('smods.ru', r);
        return parseSmodsResults(r.responseText, r.finalUrl || url);
    }

    // Finds the download link on a mod page: modsbase first, then anything that looks like a download button.

    // Decide whether a search result is the workshop item. Resolves
    // { level: 'id' | 'title', downloadHref } or null.
    async function smodsConfirm(cand, item, score) {
        // The result already shows the workshop link and a download button
        if (cand.btnHref && steamIdsIn(cand.html).has(item.id)) {
            return { level: 'id', downloadHref: cand.btnHref };
        }

        const r = await siteRequest({ method: 'GET', url: cand.href, headers: { 'Accept': 'text/html' } }, cand.href);
        if (r.status >= 400) throw httpError('smods.ru', r);
        const doc = new DOMParser().parseFromString(r.responseText || '', 'text/html');
        const ids = steamIdsIn(r.responseText);
        const downloadHref = findDownloadHref(doc, r.finalUrl || cand.href) || cand.btnHref || '';

        if (ids.has(item.id)) return { level: 'id', downloadHref: downloadHref };
        if (score && score.exact) return { level: 'title', downloadHref: downloadHref };
        if (score && score.ok && ids.size === 0) return { level: 'title', downloadHref: downloadHref };
        return null;
    }

    const smodsInfo = new Map(); // workshop id -> { t, info }

    // Resolves { postUrl, title, matchedBy: 'id' | 'title', downloadHref }, or throws.
    async function smodsLocate(item) {
        const cached = smodsInfo.get(item.id);
        if (cached && Date.now() - cached.t < 10 * 60 * 1000) return cached.info;

        let understood = false;
        let matchedNoLink = false;
        let found = null;

        const consider = async (cands, titleMode) => {
            let tried = 0;
            for (const cand of cands) {
                if (tried >= 3) break;
                const score = titleScore(item.title, cand.title);
                if (titleMode && !score.ok) continue;
                tried++;
                const res = await smodsConfirm(cand, item, score);
                if (!res) continue;
                if (!res.downloadHref) { matchedNoLink = true; continue; }
                return { postUrl: cand.href, title: cand.title, matchedBy: res.level, downloadHref: res.downloadHref };
            }
            return null;
        };

        const byId = await smodsSearch(item.id);
        understood = understood || byId.understood;
        found = await consider(byId.items, false);

        if (!found && !matchedNoLink) {
            for (const q of titleSearchQueries(item.title)) {
                const res = await smodsSearch(q);
                understood = understood || res.understood;
                found = await consider(rankByTitle(item.title, res.items), true);
                if (found || matchedNoLink) break;
            }
        }

        if (found) {
            smodsInfo.set(item.id, { t: Date.now(), info: found });
            return found;
        }
        if (matchedNoLink) {
            throw makeError('Found on smods.ru, but its page has no download link', { unavailable: true });
        }
        if (!understood) throw makeError('smods.ru sent a page this script does not understand');
        throw makeError('Not found on smods.ru', { unavailable: true });
    }

    ---- end of old smods.ru source ---- */

    // ----- modsbase.com -----
    // A file page: wait a few seconds (a countdown), then the "Create download link" form is posted,
    // and the next page has a "Download file" button with the real link, which only lives a short
    // while. The script walks through these steps itself and starts the download straight away.
    // If a step needs you (captcha, password, unexpected page) it says so, and the page is opened
    // for you instead.

    const MODSBASE_GONE = /file not found|no such file|file (?:was )?(?:removed|deleted)|has been removed/i;

    function parseModsbasePage(html) {
        const doc = new DOMParser().parseFromString(html || '', 'text/html');
        const form = doc.querySelector('form[name="F1"]') || doc.querySelector('form');
        const fields = {};
        if (form) {
            form.querySelectorAll('input[name]').forEach((i) => {
                if ((i.getAttribute('type') || '').toLowerCase() === 'hidden') fields[i.getAttribute('name')] = i.getAttribute('value') || '';
            });
        }
        const cd = doc.querySelector('#countdown[data-total]');
        const seconds = cd ? Math.min(30, Math.max(0, parseInt(cd.getAttribute('data-total'), 10) || 0)) : 5;
        const capBox = doc.querySelector('.dl-captcha');
        const interactive = !!(doc.querySelector('.cf-turnstile, .g-recaptcha, .h-captcha, iframe[src*="captcha"], iframe[src*="turnstile"]') ||
            (capBox && capBox.children.length > 0) || doc.querySelector('input[name="password"]'));
        return { fields: fields, seconds: seconds, interactive: interactive };
    }

    // The real link, on the page that comes after the form is posted.
    function extractModsbaseLink(html, base) {
        const doc = new DOMParser().parseFromString(html || '', 'text/html');
        let a = doc.querySelector('a.dl2-btn[href]');
        if (!a) a = Array.from(doc.querySelectorAll('a[href]')).find((x) => /^\s*download file\s*$/i.test(x.textContent.replace(/\s+/g, ' ').replace(/size:.*$/i, '').trim()));
        const href = a ? absUrl(a.getAttribute('href'), base || MODSBASE_URL) : '';
        // A link back to a modsbase page is not a file
        return /^https?:/i.test(href) && !/\.html?(\?|$)/i.test(href) ? href : '';
    }

    function filenameFromDisposition(url) {
        try {
            const cd = new URL(url).searchParams.get('response-content-disposition') || '';
            const m = cd.match(/filename\*?=(?:utf-8'')?"?([^";]+)"?/i);
            return m ? decodeURIComponent(m[1]) : '';
        } catch (e) {
            return '';
        }
    }

    async function modsbaseFetchPage(fileUrl) {
        const r = await siteRequest({ method: 'GET', url: fileUrl }, fileUrl);
        if (r.status === 404 || r.status === 410) {
            throw makeError('The file is gone from modsbase.com', { unavailable: true });
        }
        if (r.status >= 400) throw httpError('modsbase.com', r);
        if (MODSBASE_GONE.test((r.responseText || '').slice(0, 20000))) {
            throw makeError('The file is gone from modsbase.com', { unavailable: true });
        }
        return parseModsbasePage(r.responseText);
    }

    // For availability: the file page exists and has its download form.
    async function modsbaseFileExists(fileUrl) {
        const info = await modsbaseFetchPage(fileUrl);
        if (!info.fields.op) throw makeError('modsbase.com page looks different than expected');
    }

    // Walks through the modsbase steps. Resolves { url, filename }.
    // Throws an error flagged `needsInteraction` (with pageUrl) when you have to do a step yourself.
    async function modsbaseLink(fileUrl) {
        const info = await modsbaseFetchPage(fileUrl);
        const manual = (why) => makeError(why, { needsInteraction: true, pageUrl: fileUrl });
        if (!info.fields.op) throw manual('modsbase.com page looks different than expected');
        if (info.interactive) throw manual('modsbase.com wants a captcha or password');

        await sleep((info.seconds + 1) * 1000); // the countdown on the page
        const r = await siteRequest({
            method: 'POST',
            url: fileUrl,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': fileUrl, 'Origin': MODSBASE_URL.replace(/\/$/, '') },
            data: new URLSearchParams(info.fields).toString()
        }, fileUrl);
        if (r.status !== 200) throw httpError('modsbase.com', r);
        const url = extractModsbaseLink(r.responseText, fileUrl);
        if (!url) throw manual('modsbase.com did not show a download button');
        return { url: url, filename: filenameFromDisposition(url) };
    }

    const isModsbaseUrl = (u) => /(^|\.)modsbase\.com$/i.test(hostOf(u));

    // ---------------------------------------------------------------
    // Source registry and priority order
    //   check(item)   - throws on failure; errors flagged `unavailable` mean "doesn't have it",
    //                   errors flagged `needsVerify` mean "can't tell until the bot check is passed"
    //   getLink(item) - resolves {url, assumeFile?}
    // ---------------------------------------------------------------

    const inFallback = (provider) => !!(provider.hosts && verifier.isDismissed(provider.hosts));

    const PROVIDERS = {
        skymods: {
            id: 'skymods',
            name: 'SkyMods',
            home: 'https://skymods.io/',
            // After "Dismiss" on a human check of one of these sites, its pages are opened for you instead
            hosts: ['skymods.io', 'beta.skymods.io', 'modsbase.com'],
            fallbackPage: (item) => `https://beta.skymods.io/search?q=${item.id}`,
            gate: createGate(),
            check: async (item) => {
                const info = await skymodsLocate(item);
                if (!info.downloadHref) throw makeError('SkyMods lists this as a collection, not as a mod', { unavailable: true });
                if (isModsbaseUrl(info.downloadHref)) await modsbaseFileExists(info.downloadHref);
                return { page: info.pageUrl };
            },
            // The whole Steam collection, as SkyMods lists it: { page, members: [{id, title, page}] }
            checkBundle: async (coll) => {
                const info = await skymodsLocate(coll);
                if (!info.members || !info.members.length) {
                    throw makeError('SkyMods has no collection item list for this', { unavailable: true });
                }
                return { page: info.pageUrl, members: info.members };
            },
            getLink: async (item) => {
                const info = await skymodsLocate(item);
                if (!info.downloadHref) throw makeError('SkyMods lists this as a collection, not as a mod', { unavailable: true });
                if (isModsbaseUrl(info.downloadHref)) {
                    const l = await modsbaseLink(info.downloadHref);
                    return { url: l.url, filename: l.filename, assumeFile: true, pageUrl: info.downloadHref };
                }
                return { url: info.downloadHref };
            }
        },
        ggnetwork: {
            id: 'ggnetwork',
            name: 'GGNetwork',
            home: 'https://ggntw.com/',
            pageFor: (item) => `https://ggntw.com/steam/${item.id}`,
            gate: createGate(),
            check: async (item) => { await ggnetRequest(item.url); return { page: `https://ggntw.com/steam/${item.id}` }; },
            getLink: async (item) => ({ url: await ggnetRequest(item.url) })
        }
    };

    // [{id, enabled}] in priority order, saved in the settings.
    function loadProviderPrefs() {
        const s = readStore(SETTINGS_KEY);
        const saved = Array.isArray(s.providers) ? s.providers : [];
        const prefs = [];
        const seen = new Set();
        saved.forEach((p) => {
            if (p && PROVIDERS[p.id] && !seen.has(p.id)) {
                seen.add(p.id);
                prefs.push({ id: p.id, enabled: p.enabled !== false });
            }
        });
        DEFAULT_PROVIDER_ORDER.forEach((id) => {
            if (!seen.has(id)) prefs.push({ id: id, enabled: id !== 'ggnetwork' }); // GGNetwork ships disabled
        });
        return prefs;
    }

    const providerPrefs = loadProviderPrefs();

    function saveProviderPrefs() {
        saveSettings({ providers: providerPrefs.map((p) => ({ id: p.id, enabled: p.enabled })) });
    }

    function getEnabledProviders() {
        return providerPrefs.filter((p) => p.enabled).map((p) => PROVIDERS[p.id]);
    }

    // Asks each source in priority order whether it really has a download for the mod
    // (cached definite answers are reused). Stops at the first one that does.
    // Resolves { status: 'ok' | 'missing' | 'blocked' | 'error', message, provider, by: {id: {status, message}} }.
    // 'error' and 'blocked' both mean "nothing to offer right now".
    async function checkItemAvailability(item, opts) {
        const providers = getEnabledProviders();
        if (!providers.length) {
            return { status: 'error', message: 'No download sources are enabled', by: {} };
        }

        // Every enabled source is asked (in parallel); the first one in priority order that has
        // the mod is the one that counts, so a higher-priority source is never skipped.
        const by = {};
        await Promise.all(providers.map(async (provider) => {
            const cached = getProviderAvail(getAvailCache(), item.id, provider.id);
            let r;
            if (cached) {
                r = cached.s === 'ok' ? { status: 'ok', message: '', page: provider.pageFor ? provider.pageFor(item) : (cached.m || provider.home) }
                                      : { status: cached.s, message: cached.m };
            } else if (inFallback(provider)) {
                r = { status: 'ok', message: 'unverified', unverified: true, page: provider.fallbackPage(item) };
            } else {
                try {
                    const out = await withBackoff(() => provider.check(item),
                        Object.assign({ maxAttempts: CHECK_ATTEMPTS }, opts, { gate: provider.gate }));
                    r = { status: 'ok', message: '', page: (out && out.page) || provider.home };
                } catch (e) {
                    if (e && e.cancelled) throw e;
                    if (e && e.needsVerify) r = { status: 'blocked', message: e.message };
                    else if (e && e.unavailable) r = { status: 'missing', message: e.message };
                    else r = { status: 'error', message: (e && e.message) || 'Check failed' };
                }
                if (!r.unverified && (r.status === 'ok' || r.status === 'missing')) {
                    cacheProviderAvail(item.id, provider.id, r.status, r.status === 'ok' ? r.page : r.message);
                }
            }
            by[provider.id] = r;
        }));

        const best = providers.find((p) => by[p.id].status === 'ok');
        if (best) return { status: 'ok', message: '', provider: best.id, by: by };

        const all = providers.map((p) => by[p.id]);
        const message = providers.map((p) => `${p.name}: ${by[p.id].message || by[p.id].status}`).join('; ');
        if (all.some((r) => r.status === 'blocked')) return { status: 'blocked', message: message, by: by };
        if (all.some((r) => r.status === 'error')) return { status: 'error', message: message, by: by };
        return { status: 'missing', message: message, by: by };
    }

    // Never let one check hold up the rest
    function withDeadline(promise, ms, message) {
        let timer;
        const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(makeError(message || 'The check took too long', { retryable: true })), ms); });
        return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
    }

    // Runs `action(provider)` against each enabled source in priority order and returns the
    // first success. A source that fails (after its own retries) hands over to the next one.
    // ctx: shouldAbort, onRetry, onProvider(provider), onProviderResult(provider, status, message)
    async function tryProviders(item, ctx, action, filter) {
        const all = getEnabledProviders().filter((p) => !filter || filter(p));
        // sources whose human check was dismissed only open a page for you: they go last
        const providers = all.filter((p) => !inFallback(p)).concat(all.filter(inFallback));
        if (!providers.length) {
            throw makeError('No download sources are enabled (see the ⚙ options)');
        }

        const cache = getAvailCache();
        const failures = [];
        let allMissing = true;

        for (const provider of providers) {
            if (ctx.shouldAbort && ctx.shouldAbort()) throw makeError('Cancelled', { cancelled: true });

            const cached = getProviderAvail(cache, item.id, provider.id);
            if (cached && cached.s === 'missing') {
                failures.push(`${provider.name}: not available`);
                continue;
            }

            if (ctx.onProvider) ctx.onProvider(provider);
            try {
                const result = await withBackoff(() => action(provider), Object.assign({}, ctx, { gate: provider.gate }));
                result.provider = provider.id;
                return result;
            } catch (e) {
                if (!e || e.cancelled || e.manual) throw e;
                if (e.unavailable) {
                    if (ctx.onProviderResult) ctx.onProviderResult(provider, 'missing', e.message);
                } else {
                    allMissing = false;
                }
                failures.push(`${provider.name}: ${e.message}`);
            }
        }

        throw makeError(failures.join(' | '), { unavailable: allMissing });
    }

    // Does a source list the whole collection? Resolves { provider, page, members } or null.
    async function checkBundle(coll, opts) {
        const key = 'bundle:' + coll.id; // kept apart from the answers about single mods
        let failed = false;
        for (const provider of getEnabledProviders().filter((p) => p.checkBundle && !inFallback(p))) {
            const cached = getProviderAvail(getAvailCache(), key, provider.id);
            if (cached && cached.s === 'missing') continue;
            try {
                const out = await withBackoff(() => provider.checkBundle(coll),
                    Object.assign({ maxAttempts: CHECK_ATTEMPTS }, opts, { gate: provider.gate }));
                return { provider: provider, page: out.page || provider.home, members: out.members };
            } catch (e) {
                if (e && e.cancelled) throw e;
                if (e && e.unavailable) cacheProviderAvail(key, provider.id, 'missing', e.message);
                else failed = true;
            }
        }
        return failed ? { failed: true } : null;
    }

    function getLinkWithProviders(item, ctx) {
        return tryProviders(item, ctx, async (provider) => {
            const link = await provider.getLink(item);
            if (ctx.onProviderResult) ctx.onProviderResult(provider, 'ok', '');
            return { url: link.url };
        });
    }

    function downloadWithProviders(item, ctx) {
        const only = ctx.only;
        return tryProviders(item, ctx, (provider) => attemptDownload(item, provider, ctx),
            only ? (p) => p.id === only : null);
    }

    // ---------------------------------------------------------------
    // Looking at what a download link points to
    // (a real file, or a "pick a server" page)
    // ---------------------------------------------------------------

    function isHtml(contentType) {
        return /text\/html|application\/xhtml/i.test(contentType || '');
    }

    function filenameFromHeaders(headers, url) {
        const cd = headerValue(headers, 'content-disposition');
        let m = cd.match(/filename\*\s*=\s*utf-8''([^;]+)/i);
        if (m) {
            try { return decodeURIComponent(m[1].trim()); } catch (e) { /* ignore */ }
        }
        m = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
        if (m) return m[1].trim();
        return filenameFromUrl(url);
    }

    function fileInfo(headers, url) {
        return {
            kind: 'file', url: url, filename: filenameFromHeaders(headers, url),
            type: headerValue(headers, 'content-type'),
            attachment: /attachment/i.test(headerValue(headers, 'content-disposition'))
        };
    }

    // HEAD request: cheap way to see if the URL is a file. Resolves null if unsure.
    function probeHead(url) {
        return new Promise((resolve) => {
            GM_xmlhttpRequest({
                method: 'HEAD',
                url: url,
                timeout: 30000,
                onload: function (r) {
                    if (r.status >= 200 && r.status < 300) {
                        const ct = headerValue(r.responseHeaders, 'content-type');
                        const finalUrl = r.finalUrl || url;
                        if (ct && !isHtml(ct)) {
                            resolve(fileInfo(r.responseHeaders, finalUrl));
                            return;
                        }
                    }
                    resolve(null);
                },
                onerror: () => resolve(null),
                ontimeout: () => resolve(null)
            });
        });
    }

    // GET request that drops the body as soon as the headers say it's a file.
    function probeGet(url) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const req = GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                timeout: 60000,
                onreadystatechange: function (r) {
                    if (settled || r.readyState < 2) return;
                    const ct = headerValue(r.responseHeaders, 'content-type');
                    if (r.readyState === 2 && r.status >= 200 && r.status < 300 && ct && !isHtml(ct)) {
                        settled = true;
                        const finalUrl = r.finalUrl || url;
                        resolve(fileInfo(r.responseHeaders, finalUrl));
                        try { req.abort(); } catch (e) { /* ignore */ }
                    }
                },
                onload: function (r) {
                    if (settled) return;
                    settled = true;
                    if (r.status >= 400) {
                        reject(makeError(`Server error: ${r.status}`));
                        return;
                    }
                    const ct = headerValue(r.responseHeaders, 'content-type');
                    const finalUrl = r.finalUrl || url;
                    if (ct && !isHtml(ct)) {
                        resolve(fileInfo(r.responseHeaders, finalUrl));
                    } else {
                        resolve({ kind: 'page', url: finalUrl });
                    }
                },
                onerror: function () {
                    if (settled) return;
                    settled = true;
                    reject(makeError('Network error'));
                },
                ontimeout: function () {
                    if (settled) return;
                    settled = true;
                    reject(makeError('Request timed out'));
                },
                onabort: function () {
                    if (settled) return;
                    settled = true;
                    reject(makeError('Request aborted'));
                }
            });
        });
    }

    // {kind:'file', url, filename} | {kind:'page', url} | {kind:'unknown'} (could not look)
    async function resolveLink(url) {
        try {
            const head = await probeHead(url);
            if (head) return head;
            return await probeGet(url);
        } catch (e) {
            return { kind: 'unknown' };
        }
    }

    // ---------------------------------------------------------------
    // Downloading
    //
    //  - If the link is a real file, Tampermonkey's GM_download saves it, and
    //    its completion callback tells us the download truly finished
    //    ("verified").
    //  - Otherwise (a server selection page, a link we couldn't inspect, or a
    //    manager that can't do GM_download) the link opens in a new tab and we
    //    wait for that tab to close. That only shows the download *started*.
    //
    // ctx (all optional): shouldAbort, activeTab, onRetry, onPhase(phase),
    //   onProgress(pct), onProvider(p), onProviderResult(p, status, msg),
    //   registerAbort(fn), registerRelease(fn)
    // ---------------------------------------------------------------

    function describeDownloadError(e) {
        const code = (e && e.error) || 'unknown';
        switch (code) {
            case 'not_whitelisted':
                return 'File type blocked by the userscript manager\'s download whitelist';
            case 'not_enabled':
                return 'Downloads are disabled in the userscript manager settings';
            case 'not_permitted':
                return 'Download not permitted by the userscript manager';
            case 'not_supported':
                return 'Download not supported by the userscript manager';
            case 'not_succeeded':
                return 'Download failed or was interrupted' + (e && e.details ? ` (${e.details})` : '');
            default:
                return 'Download failed' + (e && e.details ? ` (${e.details})` : ` (${code})`);
        }
    }

    function gmDownload(url, name, ctx) {
        return new Promise((resolve, reject) => {
            const fail = (e) => {
                const code = (e && e.error) || 'unknown';
                reject(makeError(describeDownloadError(e), {
                    retryable: code === 'not_succeeded',
                    fallbackToTab: ['not_enabled', 'not_whitelisted', 'not_permitted', 'not_supported'].indexOf(code) !== -1,
                    managerUnusable: ['not_enabled', 'not_permitted', 'not_supported'].indexOf(code) !== -1
                }));
            };

            let handle = null;
            try {
                handle = GM_download({
                    url: url,
                    name: name,
                    saveAs: false,
                    onload: () => resolve(),
                    onerror: fail,
                    ontimeout: () => reject(makeError('Download timed out', { retryable: true })),
                    onprogress: (p) => {
                        if (ctx.onProgress && p && p.total > 0) {
                            ctx.onProgress(Math.round((p.loaded / p.total) * 100));
                        }
                    }
                });
            } catch (e) {
                reject(makeError('Download could not be started: ' + e.message, { fallbackToTab: true, managerUnusable: true }));
                return;
            }

            if (ctx.registerAbort && handle && typeof handle.abort === 'function') {
                ctx.registerAbort(() => {
                    try { handle.abort(); } catch (e) { /* ignore */ }
                    reject(makeError('Cancelled', { cancelled: true }));
                });
            }
        });
    }

    // Opens a page for you (small window first, then a tab) and resolves when it is closed.
    // `active`: in front, for pages that need you; otherwise quietly in the background.
    // Resolves { how: 'closed' | 'released' | 'abort' | 'untracked' }.
    function openPageAndWait(url, ctx, active) {
        return new Promise((resolve, reject) => {
            const win = openCheckWindow(url, active); // same-name popup: reused by the next page
            if (win) pageWin = win;
            if (!win) {
                reject(makeError('Could not open a window or tab'));
                return;
            }
            if (!win.trackable) {
                resolve({ how: 'untracked' });
                return;
            }
            let done = false;
            const finish = (how) => {
                if (done) return;
                done = true;
                clearInterval(timer);
                resolve({ how: how });
            };
            const timer = setInterval(() => {
                if (!win.alive()) finish('closed');
                else if (ctx.shouldAbort && ctx.shouldAbort()) finish('abort');
            }, 500);
            if (ctx.registerRelease) ctx.registerRelease(() => finish('released'));
        });
    }

    // ---------------------------------------------------------------
    // Resumable buffered download (fallback when GM_download doesn't work)
    //
    // The file is fetched in chunks with Range requests and every chunk is stored in the browser's
    // the browser's private file storage (OPFS, written straight to disk - nothing is held in memory),
    // or IndexedDB Blobs when that isn't available. If it breaks half way, the parts stay (until
    // partialMaxAgeMinutes after the last new part) and the next attempt - or the yellow resume
    // button - carries on where it stopped. When all bytes are in, the stored file itself is handed to
    // the browser as a normal download. Everything stored is capped (chunkStorageMaxGB): the oldest
    // stored download is cleared first, never the active one. Finished entries are removed shortly after.
    // ---------------------------------------------------------------

    const BUFFER_CHUNK_BYTES = 8 * 1024 * 1024;
    let idbPromise = null;

    function idbOpen() {
        if (!idbPromise) {
            idbPromise = new Promise((resolve, reject) => {
                try {
                    const req = indexedDB.open('mirror-downloader', 1);
                    req.onupgradeneeded = () => {
                        req.result.createObjectStore('meta', { keyPath: 'key' });
                        req.result.createObjectStore('chunks');
                    };
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error || new Error('IndexedDB error'));
                } catch (e) {
                    reject(e);
                }
            });
            idbPromise.catch(() => { idbPromise = null; });
        }
        return idbPromise;
    }

    // Runs work(stores, tx) in one transaction; resolves with whatever it assigns via `out.v`.
    async function idbRun(mode, work) {
        const db = await idbOpen();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(['meta', 'chunks'], mode);
            const out = { v: undefined };
            tx.oncomplete = () => resolve(out.v);
            tx.onerror = tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction failed'));
            work(tx.objectStore('meta'), tx.objectStore('chunks'), out);
        });
    }

    const partialTtlMs = () => Math.max(1, loadSettings().partialMaxAgeMinutes) * 60 * 1000;
    const chunkKey = (id, i) => `${id}:${String(i).padStart(6, '0')}`;

    const DONE_KEEP_MS = 10 * 60 * 1000; // finished files stay readable a while for the browser's download

    // Origin private file system: parts are written into one file per mod, straight to disk
    async function opfsDir() {
        if (!(navigator.storage && navigator.storage.getDirectory)) return null;
        try {
            const dir = await navigator.storage.getDirectory();
            return typeof dir.getFileHandle === 'function' ? dir : null;
        } catch (e) {
            return null;
        }
    }
    const opfsName = (id) => `mirror-${String(id).replace(/[^\w-]/g, '_')}.part`;

    async function opfsWrite(id, offset, data) {
        const dir = await opfsDir();
        if (!dir) throw new Error('no OPFS');
        const fh = await dir.getFileHandle(opfsName(id), { create: true });
        if (typeof fh.createWritable !== 'function') throw new Error('no OPFS writer');
        const w = await fh.createWritable({ keepExistingData: true });
        try {
            await w.seek(offset);
            await w.write(data);
        } finally {
            await w.close();
        }
    }

    async function opfsRemove(id) {
        try {
            const dir = await opfsDir();
            if (dir) await dir.removeEntry(opfsName(id));
        } catch (e) { /* not there */ }
    }

    async function partialDelete(id) {
        await opfsRemove(id);
        return idbRun('readwrite', (meta, chunks) => {
            meta.delete(String(id));
            chunks.delete(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`));
        });
    }

    async function storedAll() {
        try {
            return (await idbRun('readonly', (meta, chunks, out) => {
                const req = meta.getAll();
                req.onsuccess = () => { out.v = req.result; };
            })) || [];
        } catch (e) {
            return [];
        }
    }

    // Makes room for `need` more bytes without touching `keepId`: clears whole stored downloads,
    // oldest first (finished ones before that). False when even that is not enough.
    async function makeRoom(keepId, need) {
        const cap = Math.max(1, loadSettings().chunkStorageMaxGB) * 1073741824;
        const all = await storedAll();
        let used = all.reduce((n, m) => n + (m.done ? (m.total || m.received) : m.received), 0);
        const others = all.filter((m) => m.key !== String(keepId))
            .sort((a, b) => (b.done ? 1 : 0) - (a.done ? 1 : 0) || a.t - b.t);
        while (used + need > cap && others.length) {
            const o = others.shift();
            used -= o.done ? (o.total || o.received) : o.received;
            await partialDelete(o.key).catch(() => {});
        }
        return used + need <= cap;
    }

    // All stored partial downloads; ones past their maximum age are deleted on the way.
    async function partialList() {
        const all = await storedAll();
        const fresh = [];
        for (const m of all) {
            if (m.done) {
                if (Date.now() - m.t > DONE_KEEP_MS) await partialDelete(m.key).catch(() => {});
            } else if (Date.now() - m.t > partialTtlMs()) await partialDelete(m.key).catch(() => {});
            else fresh.push(m);
        }
        return fresh;
    }

    async function partialGet(id) {
        try {
            return (await partialList()).find((m) => m.key === String(id)) || null;
        } catch (e) {
            return null;
        }
    }

    function fmtBytes(n) {
        if (!n) return '0 MB';
        return n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : (n / 1048576).toFixed(1) + ' MB';
    }

    // One ranged request. Resolves { status, data (ArrayBuffer), headers }.
    function rangeRequest(url, from, to, hold) {
        return new Promise((resolve, reject) => {
            const done = () => { hold.reqs.delete(req); };
            const req = GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                headers: { 'Range': `bytes=${from}-${to}` },
                responseType: 'arraybuffer',
                timeout: 180000,
                anonymous: true, // signed links need no cookies
                onload: (r) => { done(); resolve({ status: r.status, data: r.response, headers: r.responseHeaders || '' }); },
                onerror: () => { done(); reject(makeError('Network error while downloading', { retryable: true })); },
                ontimeout: () => { done(); reject(makeError('The download timed out', { retryable: true })); },
                onabort: () => { done(); reject(makeError('Cancelled', { cancelled: true })); }
            });
            if (req) hold.reqs.add(req);
        });
    }

    async function bufferedDownload(item, url, fileName, ctx) {
        const st = loadSettings();
        let meta = null;
        try { meta = await partialGet(item.id); } catch (e) { /* no storage */ }
        try {
            await idbOpen();
        } catch (e) {
            throw makeError('Browser storage is not available for resumable downloads', { fallbackToTab: true });
        }

        const testCb = window.__MIRROR_CHUNK_BYTES || (window.__MIRROR_TEST__ && window.__MIRROR_TEST__.chunkBytes);
        // The file is cut into equal parts (segments); a stored partial keeps the part size it started with
        let cb = meta ? (meta.cb || testCb || BUFFER_CHUNK_BYTES) : (testCb || (st.multipartDownloads ? Math.round(st.chunkSizeMB * 1048576) : BUFFER_CHUNK_BYTES));
        let total = meta ? meta.total : 0;
        const segs = new Set(meta ? (meta.segs || Array.from({ length: meta.chunks || 0 }, (_, i) => i)) : []);
        let committed = new Set(segs);   // parts that are safely on disk (survive a crash)
        let backend = meta ? meta.backend : ((await opfsDir()) ? 'opfs' : 'idb');
        const created = meta ? meta.created : Date.now();
        const segLen = (i) => Math.min(cb, total - i * cb);
        const sumSegs = (set) => { let n = 0; set.forEach((i) => { n += segLen(i); }); return n; };
        let received = total ? sumSegs(segs) : 0;

        const hold = { reqs: new Set(), aborted: false };
        const abortAll = () => { hold.aborted = true; hold.reqs.forEach((r) => { try { r.abort(); } catch (e) { /* ignore */ } }); };
        if (ctx.registerAbort) ctx.registerAbort(abortAll);
        const progress = () => { if (ctx.onProgress && total) ctx.onProgress(Math.min(100, Math.round((received / total) * 100))); };
        progress();

        const metaNow = () => ({
            key: String(item.id), title: item.title, fileName: fileName, total: total || received, received: received,
            chunks: committed.size, segs: Array.from(committed).sort((x, y) => x - y), cb: cb,
            created: created, t: Date.now(), backend: backend
        });
        const saveMeta = async () => {
            const m = metaNow();
            await idbRun('readwrite', (store) => { store.put(m); });
            item.partial = m;
        };

        // Writes go one at a time through one writer (several writers on one file would overwrite each other)
        let writer = null, wrote = false, pendingBytes = 0, queue = Promise.resolve();
        const CHECKPOINT_BYTES = 256 * 1048576;
        const closeWriter = async () => {
            if (!writer) return;
            const w = writer;
            writer = null;
            await w.close();
            committed = new Set(segs);
            pendingBytes = 0;
        };
        const writeSeg = async (i, data) => {
            const size = data.byteLength;
            if (!(await makeRoom(item.id, size))) {
                throw makeError('The file is bigger than the storage cap for parts; opening its page instead', { fallbackToTab: true });
            }
            if (backend === 'opfs') {
                try {
                    if (!writer) {
                        const dir = await opfsDir();
                        const fh = await dir.getFileHandle(opfsName(item.id), { create: true });
                        writer = await fh.createWritable({ keepExistingData: true });
                    }
                    await writer.seek(i * cb);
                    await writer.write(data);
                    wrote = true;
                } catch (e) {
                    if (wrote || segs.size) throw makeError('Could not write to the browser file storage: ' + e.message, { retryable: true });
                    writer = null;
                    backend = 'idb'; // storage refuses files: keep the parts as IndexedDB Blobs instead
                }
            }
            if (backend === 'idb') {
                await idbRun('readwrite', (m, chunks) => {
                    let value = data;
                    if (!window.__MIRROR_TEST__ && !window.__MIRROR_CHUNK_BYTES) { try { value = new Blob([data]); } catch (e) { /* keep the buffer */ } }
                    chunks.put(value, chunkKey(item.id, i));
                });
            }
            segs.add(i);
            received += size;
            if (backend === 'idb') committed.add(i);
            else {
                pendingBytes += size;
                if (pendingBytes >= CHECKPOINT_BYTES) await closeWriter();
            }
            await saveMeta();
        };
        const storeSeg = (i, data) => {
            const run = queue.then(() => writeSeg(i, data));
            queue = run.catch(() => {});
            return run;
        };

        // One part, checked against what the server says
        const fetchSeg = async (i) => {
            const from = i * cb;
            const to = total ? Math.min(from + cb, total) - 1 : from + cb - 1;
            const r = await rangeRequest(url, from, to, hold);
            let data = r.data;
            if (r.status === 206) {
                const m = headerValue(r.headers, 'content-range').match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
                if (!m || Number(m[1]) !== from) throw makeError('The server answered with the wrong part of the file', { retryable: true });
                const t = m[3] === '*' ? 0 : Number(m[3]);
                if (total && t && t !== total) {
                    await partialDelete(item.id).catch(() => {});
                    segs.clear(); committed.clear(); received = 0;
                    throw makeError('The file changed on the server; starting over', { retryable: true, fatalForRun: true });
                }
                if (t) total = t;
                if (!total) total = from + data.byteLength;
            } else if (r.status === 200) {
                if (from > 0) {
                    await partialDelete(item.id).catch(() => {});
                    segs.clear(); committed.clear(); received = 0;
                    throw makeError('The server does not support resuming; starting over', { retryable: true, fatalForRun: true });
                }
                cb = total = data.byteLength; // the server sent everything at once
            } else if (r.status === 403 || r.status === 401) {
                throw makeError(`The download link was refused (HTTP ${r.status}); it probably expired`, { retryable: true });
            } else if (r.status === 404 || r.status === 410) {
                throw makeError(`The file is gone (HTTP ${r.status})`, { fallbackToTab: true, fatalForRun: true });
            } else {
                throw httpError('Download', { status: r.status, responseHeaders: r.headers });
            }
            if (!data || !data.byteLength) throw makeError('The server sent an empty part', { retryable: true });
            return data;
        };

        // Speed adaption: start with a few parts at once, add one while that keeps paying off
        const maxConc = st.multipartDownloads ? st.maxParallelParts : 1;
        let conc = Math.min(3, maxConc);
        let winStart = Date.now(), winBytes = 0, lastTp = 0, lastUp = false, settle = 0;
        const tune = (bytes) => {
            winBytes += bytes;
            const dt = Date.now() - winStart;
            if (dt < 2500) return;
            const tp = winBytes / dt;
            if (lastUp && lastTp && tp < lastTp * 1.05) { conc = Math.max(1, conc - 1); settle = 4; lastUp = false; }
            else if (settle > 0) { settle--; lastUp = false; }
            else if (conc < maxConc) { conc++; lastUp = true; }
            else lastUp = false;
            lastTp = tp; winStart = Date.now(); winBytes = 0;
        };

        const onePart = async (i) => {
            let err;
            for (let attempt = 1; attempt <= 3; attempt++) {
                if (hold.aborted || (ctx.shouldAbort && ctx.shouldAbort())) throw makeError('Cancelled', { cancelled: true });
                try {
                    const data = await fetchSeg(i);
                    const size = data.byteLength;
                    await storeSeg(i, data);
                    tune(size);
                    progress();
                    return;
                } catch (e) {
                    err = e;
                    if (e.cancelled || !e.retryable || e.fatalForRun) throw e;
                    conc = Math.max(1, Math.floor(conc / 2)); // trouble: back off
                    settle = 4; lastUp = false;
                    await sleep(500 * attempt);
                }
            }
            throw err;
        };

        let failure = null;
        try {
            if (!total) await onePart(0); // the first part tells the size and whether ranges work
            const queueIdx = [];
            for (let i = 0; i * cb < total; i++) if (!segs.has(i)) queueIdx.push(i);
            await new Promise((resolve) => {
                let active = 0;
                const pump = () => {
                    while (!failure && active < conc && queueIdx.length) {
                        const i = queueIdx.shift();
                        active++;
                        onePart(i).then(() => { active--; pump(); }, (e) => { active--; failure = failure || e; pump(); });
                    }
                    if (active === 0) resolve();
                };
                pump();
            });
        } catch (e) {
            failure = e;
        }
        try { await queue; } catch (e) { /* reported by the part that wrote */ }
        try { await closeWriter(); } catch (e) { failure = failure || makeError('Could not finish writing to the browser file storage: ' + e.message, { retryable: true }); }
        if (!failure && !(total && segs.size * 1 >= Math.ceil(total / cb))) failure = makeError('The download ended early', { retryable: true });
        if (failure) {
            if (segs.size && !failure.fatalForRun) { try { await saveMeta(); } catch (e) { /* ignore */ } }
            throw failure;
        }
        const count = Math.ceil(total / cb);
        const offset = total;
        item.lastBytes = total;

        // Everything is in: hand the stored file itself to the browser (no copy in memory)
        let blob;
        if (backend === 'opfs') {
            try {
                const dir = await opfsDir();
                blob = await (await dir.getFileHandle(opfsName(item.id))).getFile();
            } catch (e) {
                await partialDelete(item.id).catch(() => {});
                throw makeError('The stored file was missing; starting over', { retryable: true });
            }
        } else {
            const parts = [];
            for (let i = 0; i < count; i++) {
                const buf = await idbRun('readonly', (m, chunks, out) => {
                    const req = chunks.get(chunkKey(item.id, i));
                    req.onsuccess = () => { out.v = req.result; };
                });
                if (!buf) {
                    await partialDelete(item.id).catch(() => {});
                    throw makeError('A stored part of the download was missing; starting over', { retryable: true });
                }
                parts.push(buf); // Blobs stay on disk where the browser supports it
            }
            blob = new Blob(parts, { type: 'application/octet-stream' });
        }
        const objectUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = fileName;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        // Finished: the chunks no longer count as a partial, and are cleared a few minutes later
        const doneMeta = Object.assign({}, metaNow(), { key: String(item.id), done: true, t: Date.now(), backend: backend, total: offset, received: offset });
        await idbRun('readwrite', (m) => { m.put(doneMeta); }).catch(() => {});
        item.partial = null;
        setTimeout(() => {
            URL.revokeObjectURL(objectUrl);
            storedAll().then((all) => {
                const m = all.find((x) => x.key === String(item.id));
                if (m && m.done) return partialDelete(item.id);
            }).catch(() => {});
        }, DONE_KEEP_MS);
        return fileName;
    }

    // The link goes to the browser as an ordinary download (so download managers can take it over).
    // Only for links that are certain to download rather than show a page, since a page would replace this one.
    function canHandOffToBrowser(resolved) {
        if (/response-content-disposition=attachment/i.test(resolved.url || '')) return true;
        if (resolved.attachment) return true;
        return /zip|rar|7z|octet-stream|compressed|tar|gzip|x-msdownload/i.test(resolved.type || '');
    }

    function nativeDownload(url, name) {
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.rel = 'noopener noreferrer';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    // One full attempt for one mod from one source. A retry starts over with a fresh link,
    // since links expire. The file itself goes: browser download manager (GM_download) ->
    // resumable buffered download -> the page opened for you. Resolves {kind:'verified', file}
    // or {kind:'started', how}.
    async function attemptDownload(item, provider, ctx) {
        // A page the script can't get through by itself is opened for you
        const openPage = async (url, active) => {
            if (ctx.allowTab === false) {
                throw makeError('Needs a manual download (it opens a page). Use this mod\'s own ⬇ button.', { manual: true });
            }
            if (ctx.onPhase) ctx.onPhase('tab');
            const tab = await openPageAndWait(url, ctx, active);
            if (tab.how === 'abort') throw makeError('Cancelled', { cancelled: true });
            return { kind: 'started', how: tab.how };
        };

        if (inFallback(provider)) return openPage(provider.fallbackPage(item), true);

        let link;
        try {
            link = await provider.getLink(item);
        } catch (e) {
            if (e && e.needsInteraction) return openPage(e.pageUrl, true);
            throw e;
        }
        if (ctx.onProviderResult) ctx.onProviderResult(provider, 'ok', '');

        let resolved;
        if (link.assumeFile) {
            // A direct, short-lived link: start the download right away, no probing
            resolved = { kind: 'file', url: link.url, filename: link.filename || filenameFromUrl(link.url) };
        } else {
            if (ctx.onPhase) ctx.onPhase('probing');
            resolved = await resolveLink(link.url);
        }

        if (resolved.kind === 'file') {
            const ext = getExtension(resolved.filename) || '.zip';
            const fileName = `${sanitizeName(item.title, 'mod')} [${item.id}]${ext}`;
            // A stored partial download is carried on with, not started again
            let partial = null;
            try { partial = await partialGet(item.id); } catch (e) { /* no storage */ }

            if (!partial && loadSettings().downloadMethod === 'browser' && canHandOffToBrowser(resolved)) {
                try {
                    nativeDownload(resolved.url, fileName);
                    await sleep(800); // don't hand over a whole list in one burst
                    return { kind: 'started', how: 'browser', file: fileName };
                } catch (e) {
                    console.warn('[Mirror Downloader] could not hand the link to the browser:', e.message);
                }
            }

            if (ctx.onPhase) ctx.onPhase('downloading');

            if (!partial && !gmDownloadUnusable && loadSettings().downloadMethod === 'script') {
                try {
                    await gmDownload(resolved.url, fileName, ctx);
                    return { kind: 'verified', file: fileName };
                } catch (e) {
                    if (e.cancelled) throw e;
                    if (e.managerUnusable) gmDownloadUnusable = true;
                    console.warn('[Mirror Downloader] GM_download failed, using the buffered download:', e.message);
                }
            }

            try {
                return { kind: 'verified', file: await bufferedDownload(item, resolved.url, fileName, ctx) };
            } catch (e) {
                if (e.cancelled || !e.fallbackToTab) throw e;
                console.warn('[Mirror Downloader] buffered download not possible, opening the page:', e.message);
            }
        }

        // Last resort: the page itself. Pages that ask you something go in front.
        return openPage(link.assumeFile ? (link.pageUrl || link.url) : (resolved.url || link.url), resolved.kind === 'page' || !!ctx.activeTab);
    }

    // ---------------------------------------------------------------
    // Mod list (.txt)
    // ---------------------------------------------------------------

    function buildModList(collectionName, collectionId, items) {
        const width = Math.max(3, String(items.length).length);
        const selected = items.filter((i) => i.selected).length;
        const lines = [];
        lines.push(`Collection: ${collectionName}`);
        lines.push(`URL: ${itemUrl(collectionId)}`);
        lines.push(`Generated: ${new Date().toISOString()}`);
        lines.push(`Sources (priority order): ${getEnabledProviders().map((p) => p.name).join(', ') || 'none'}`);
        lines.push(`Mods: ${items.length} (${selected} selected for download)`);
        lines.push('');

        items.forEach((item, i) => {
            const note = item.selected ? '' : ` (skipped - ${item.skipReason || 'unchecked'})`;
            lines.push(`${String(i + 1).padStart(width, '0')}. ${item.title} [${item.id}]${note}`);
        });
        return lines.join('\r\n') + '\r\n';
    }

    // ---------------------------------------------------------------
    // UI helpers
    // ---------------------------------------------------------------

    function smallButton(text, kind) {
        const bg = kind === 'primary' ? '#4a89b8' : kind === 'danger' ? '#7a2e2e' : '#2a475e';
        const hover = kind === 'primary' ? '#5d9ccb' : kind === 'danger' ? '#8f3a3a' : '#3a5768';
        const btn = el('button',
            `background:${bg};color:#dbe6ee;border:none;padding:3px 9px;font-size:12px;border-radius:3px;cursor:pointer;line-height:1.5;`,
            text);
        btn.onmouseover = () => { if (!btn.disabled) btn.style.background = hover; };
        btn.onmouseout = () => { btn.style.background = bg; };
        return btn;
    }

    // The small Steam-blue download button on each mod row.
    const DL_PALETTE = {
        normal: ['linear-gradient(to bottom, #47a9e6 5%, #1b78bd 95%)', 'linear-gradient(to bottom, #66c0f4 5%, #2d8fd5 95%)'],
        resume: ['linear-gradient(to bottom, #f0c040 5%, #c79a1a 95%)', 'linear-gradient(to bottom, #ffd966 5%, #d9ac2a 95%)']
    };

    // Steam-blue; yellow (setMode('resume')) when a stored partial download can be resumed.
    function rowDownloadButton() {
        const btn = el('button',
            'color:#fff;border:none;padding:0 7px;height:18px;font-size:11px;border-radius:2px;cursor:pointer;line-height:18px;flex:none;visibility:hidden;',
            '⬇');
        let mode = 'normal';
        let shown = null; // an emoji showing the download's status instead of the arrow
        let shownFlash = false;
        const SHOWN_BG = 'rgba(255,255,255,0.08)', SHOWN_HOVER = 'rgba(255,255,255,0.18)';
        btn.setMode = (m) => {
            mode = m;
            if (shown) return;
            btn.style.background = DL_PALETTE[mode][0];
            btn.title = mode === 'resume' ? 'Resume the stored partial download' : 'Download this mod';
        };
        // setShown('💾', tip) shows a status; setShown(null) goes back to the arrow
        btn.setShown = (icon, tip, flash) => {
            shown = icon || null;
            btn.textContent = '';
            if (shown) {
                if (flash) {
                    // downloading: yellow like the percentage, and only the symbol flashes
                    const sym = el('span', '', shown);
                    sym.className = 'mirror-flash';
                    btn.appendChild(sym);
                    btn.style.background = DL_PALETTE.resume[0];
                    btn.style.color = '#fff';
                } else {
                    btn.textContent = shown;
                    btn.style.background = SHOWN_BG;
                    btn.style.color = '#c7d5e0';
                }
                btn.title = tip || '';
            } else {
                btn.textContent = '⬇';
                btn.style.color = '#fff';
                btn.setMode(mode);
                if (tip) btn.title += '\n' + tip;
            }
            shownFlash = !!(shown && flash);
        };
        btn.onmouseover = () => { if (!btn.disabled && !shownFlash) btn.style.background = shown ? SHOWN_HOVER : DL_PALETTE[mode][1]; };
        btn.onmouseout = () => { if (!shownFlash) btn.style.background = shown ? SHOWN_BG : DL_PALETTE[mode][0]; };
        btn.setMode('normal');
        return btn;
    }

    // The same yellow for a regular small button
    function setResumeStyle(btn, resume, normalText, resumeText) {
        const bg = resume ? DL_PALETTE.resume[0] : '#3d6c8e';
        const hv = resume ? DL_PALETTE.resume[1] : '#4b7fa3';
        btn.textContent = resume ? resumeText : normalText;
        btn.style.background = bg;
        btn.style.color = resume ? '#1b2838' : '#dbe6ee';
        btn.title = resume ? 'Resume the stored partial download' : '';
        btn.onmouseover = () => { if (!btn.disabled) btn.style.background = hv; };
        btn.onmouseout = () => { btn.style.background = bg; };
    }

    function linkButton(text) {
        return el('button', 'background:none;border:none;color:#8aa4bd;text-decoration:underline;cursor:pointer;font-size:11px;padding:0;', text);
    }

    function makeToggle(text) {
        return el('button', 'background:#2a475e;color:#c7d5e0;border:none;padding:3px 8px;font-size:11px;border-radius:3px;cursor:pointer;', text);
    }

    function setDisabled(btn, disabled) {
        btn.disabled = disabled;
        btn.style.opacity = disabled ? '0.5' : '1';
        btn.style.cursor = disabled ? 'not-allowed' : 'pointer';
    }

    function makeStatus() {
        return el('div', 'display:none;margin-top:6px;font-size:12px;color:' + COLORS.info + ';');
    }

    function setStatus(node, text, color) {
        node.textContent = text || '';
        node.style.display = text ? 'block' : 'none';
        node.style.color = color || COLORS.info;
    }

    function makeNumberField(label, value, min, max, title) {
        const wrap = el('label', 'display:flex;align-items:center;gap:5px;');
        if (title) wrap.title = title;
        const input = document.createElement('input');
        input.type = 'number';
        input.min = String(min);
        if (max !== undefined) input.max = String(max);
        input.value = String(value);
        input.style.cssText = 'width:50px;background:#16202d;color:#c7d5e0;border:1px solid #2a475e;border-radius:3px;padding:1px 3px;font-size:11px;';
        wrap.appendChild(document.createTextNode(label));
        wrap.appendChild(input);
        return { wrap: wrap, input: input };
    }

    // Ordered list of sources with an on/off box and up/down arrows.
    function buildProviderSettings(onChange) {
        const wrap = el('div', 'margin-top:6px;');
        wrap.appendChild(el('div', 'margin-bottom:3px;', 'Download sources (highest priority first):'));
        const listEl = el('div', '');
        wrap.appendChild(listEl);

        function changed() {
            saveProviderPrefs();
            render();
            if (onChange) onChange();
        }

        function render() {
            listEl.textContent = '';
            providerPrefs.forEach((pref, idx) => {
                const row = el('div', 'display:flex;align-items:center;gap:6px;padding:1px 0;');

                const box = document.createElement('input');
                box.type = 'checkbox';
                box.checked = pref.enabled;
                box.style.cssText = 'margin:0;cursor:pointer;';
                box.onchange = () => { pref.enabled = box.checked; changed(); };

                const label = el('span', 'flex:1;', `${idx + 1}. ${PROVIDERS[pref.id].name}`);

                const up = smallButton('▲');
                const down = smallButton('▼');
                up.style.padding = down.style.padding = '0 6px';
                setDisabled(up, idx === 0);
                setDisabled(down, idx === providerPrefs.length - 1);
                up.onclick = () => {
                    providerPrefs.splice(idx - 1, 0, providerPrefs.splice(idx, 1)[0]);
                    changed();
                };
                down.onclick = () => {
                    providerPrefs.splice(idx + 1, 0, providerPrefs.splice(idx, 1)[0]);
                    changed();
                };

                [box, label, up, down].forEach((n) => row.appendChild(n));
                listEl.appendChild(row);
            });
        }

        render();
        return wrap;
    }

    // Orange notice right under the Mirror Downloads button while a site wants a human check.
    // One button: it checks again, and only if the site still blocks us does it show the check
    // (small window, else a tab) and close it by itself once the check is passed.
    // node.runSilent() is meant for a click on the Mirror Downloads button: it tries a background
    // tab first, which often clears the check without bothering you.
    function createVerifyBanner(onVerified, isOpen) {
        const box = el('div', 'display:none;margin-top:6px;padding:6px 8px;background:#4a3210;border:1px solid #d9822b;border-radius:3px;font-size:12px;color:#ffd9a0;');
        const silentTried = new Set();
        const stuck = new Set(); // sites where the check was passed but requests still aren't let through

        function render() {
            box.textContent = '';
            const list = verifier.list();
            // only shown while the Mirror Downloads section is unfolded
            box.style.display = list.length && (!isOpen || isOpen()) ? 'block' : 'none';
            list.forEach((entry) => {
                const row = el('div', 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:2px 0;');
                row.appendChild(el('span', 'flex:1;min-width:220px;',
                    `⚠ ${entry.host} is asking for a human check. Click the button and pass the check in the window that opens. If it stays open afterwards, leave it: the script works through it.` +
                    (stuck.has(entry.host) ? ' The check seems passed, but the script cannot use it (is the Mirror Downloader running in that window? it shows a small note at the bottom right) - or use Dismiss to get its pages opened for you instead.' : '')));
                const btn = smallButton('Check again', 'primary');
                btn.onclick = async () => {
                    setDisabled(btn, true);
                    btn.textContent = 'Checking...';
                    const ok = await runVerify(entry, 'user');
                    if (ok) onVerified(entry.host);
                    else stuck.add(entry.host);
                    render();
                };
                row.appendChild(btn);
                const dismiss = smallButton('Dismiss');
                dismiss.title = 'Stop asking about this site until the page is reloaded; its pages are opened for you instead (not remembered)';
                dismiss.onclick = () => {
                    verifier.dismiss(entry.host);
                    onVerified(entry.host); // checks run again, now answering "unverified" for this site
                };
                row.appendChild(dismiss);
                box.appendChild(row);
            });
        }

        // the check was passed in a tab where the bridge is running: nothing more to do
        setInterval(() => {
            verifier.list().forEach((e) => {
                if (bridgeAlive(e.host)) { verifier.clear(e.host); onVerified(e.host); }
            });
        }, 2000);

        box.render = render;
        box.runSilent = () => {
            verifier.list().forEach((entry) => {
                if (silentTried.has(entry.host)) return;
                silentTried.add(entry.host);
                // quietly in the background first; the window comes to the front by itself if that isn't enough
                runVerify(entry, 'auto').then((ok) => { if (ok) onVerified(entry.host); }, () => {});
            });
        };

        verifier.onChange(render);
        render();
        return box;
    }

    // Put the panel right above the item/collection content.
    function insertAboveContent(node) {
        const ctn = document.getElementById('sharedfiles_content_ctn') ||
                    document.querySelector('.sharedfiles_content_ctn');
        if (ctn && ctn.parentNode) {
            ctn.parentNode.insertBefore(node, ctn);
            return;
        }
        const header = document.querySelector('.workshopItemDetailsHeader') ||
                       document.querySelector('.collectionHeader');
        if (header && header.parentNode) {
            header.parentNode.insertBefore(node, header.nextSibling);
            return;
        }
        const main = document.querySelector('#mainContents') ||
                     document.querySelector('.responsive_page_content') ||
                     document.body;
        main.insertBefore(node, main.firstChild);
    }

    // ---------------------------------------------------------------
    // Page type detection
    // ---------------------------------------------------------------

    function isCollectionPage() {
        return document.querySelector('.collectionItem') !== null;
    }

    function getCollectionName() {
        const titleEl = Array.from(document.querySelectorAll('.workshopItemTitle'))
            .find((node) => !node.closest('.collectionItem'));
        let name = titleEl ? titleEl.textContent.trim() : '';
        if (!name) name = (document.title || '').replace(/^Steam Workshop::/i, '').trim();
        return name || `Collection ${getWorkshopId()}`;
    }

    // ---------------------------------------------------------------
    // Notices: short messages shown next to the "Mod list" line (or the single-item line),
    // each with its emoji, in a fixed order, and gone again after a few seconds.
    // ---------------------------------------------------------------

    const NOTICE_BLUE = '#66c0f4';

    function createNotices(onChange) {
        const ORDER = ['run', 'done', 'copy', 'warn', 'error'];
        const active = new Map();
        const api = {
            set(key, emoji, text, color, ttlMs) {
                const old = active.get(key);
                if (old && old.timer) clearTimeout(old.timer);
                const n = { emoji: emoji, text: text, color: color, timer: null };
                if (ttlMs) n.timer = setTimeout(() => api.clear(key), ttlMs);
                active.set(key, n);
                onChange();
            },
            clear(key) {
                const old = active.get(key);
                if (old && old.timer) clearTimeout(old.timer);
                if (active.delete(key)) onChange();
            },
            list() { return ORDER.filter((k) => active.has(k)).map((k) => active.get(k)); },
            emojis() { return api.list().map((n) => n.emoji).join(' '); }
        };
        return api;
    }

    function makeNotifier(notices) {
        return {
            copy: (t) => notices.set('copy', '🔗', t, NOTICE_BLUE, 4000),
            warn: (t) => notices.set('warn', '⚠', t, COLORS.working, 8000),
            error: (t) => notices.set('error', '❌', t, COLORS.error, 8000)
        };
    }

    function startedTip(result, via) {
        if (result.how === 'browser') return `Handed to the browser (${via}); its completion can't be verified. Click to mark as downloaded.`;
        if (result.how === 'released') return 'You stopped waiting for the page, so the download can\'t be verified. Click to mark as downloaded.';
        if (result.how === 'untracked') return 'Opened for you; your userscript manager can\'t tell when it closes, so this can\'t be verified. Click to mark as downloaded.';
        return `The page (${via}) was closed, so the download probably started, but it can't be verified. Click to mark as downloaded.`;
    }

    function startedNote(result, via) {
        return result.how === 'browser' ? `Handed to the browser (${via})` : `The page (${via}) was closed; can't verify the download`;
    }

    // ---------------------------------------------------------------
    // Shared item cell (used by every row of the list and by the single-item box)
    // ---------------------------------------------------------------

    const STATE_ICONS = {
        pending: '•', waiting: '⏳', downloading: '⬇', complete: '💾', error: '❌', manual: '🖱'
    };

    const STATE_TIPS = {
        waiting: 'Working on it. Click to stop.', downloading: 'Downloading. Click to stop (the parts so far are kept).',
        complete: 'Downloaded. Click to clear this status.', error: 'Failed. Click to clear this status.',
        manual: 'Needs a manual download. Click to clear this status.'
    };

    const AVAIL_BADGES = {
        unknown: { text: '', color: COLORS.dim },
        checking: { text: '…', color: COLORS.working },
        ok: { text: '✓', color: COLORS.ok },
        missing: { text: '✗', color: COLORS.error },
        blocked: { text: '!', color: COLORS.working },
        error: { text: '?', color: COLORS.dim }
    };

    const ALL_ITEMS = [];

    function injectStyle() {
        if (document.getElementById('mirror-dl-style')) return;
        const st = document.createElement('style');
        st.id = 'mirror-dl-style';
        st.textContent = '@keyframes mirror-flash{0%{opacity:1}50%{opacity:0.15}}' +
            '.mirror-flash{animation:mirror-flash 2s steps(1,end) infinite;}';
        (document.head || document.documentElement).appendChild(st);
    }

    function fmtDateTime(ms) {
        const d = new Date(ms);
        const z = (n) => String(n).padStart(2, '0');
        return `${z(d.getDate())}/${z(d.getMonth() + 1)}/${d.getFullYear()} at ${z(d.getHours())}:${z(d.getMinutes())}`;
    }

    function fmtPair(a, b) {
        if (b >= 1073741824) return `${(a / 1073741824).toFixed(2)}/${(b / 1073741824).toFixed(2)} GB`;
        return `${(a / 1048576).toFixed(1)}/${(b / 1048576).toFixed(1)} MB`;
    }

    // The details box starts at the ✓ column, so the lines inside sit under the check mark
    function alignDetails(item) {
        const d = item.detailEl, a = item.availEl;
        if (!d || !a || !item.detailOpen || !d.getBoundingClientRect) return;
        if (item.noAlign) { d.style.marginLeft = '0'; return; } // the single-item box keeps its own layout
        d.style.marginLeft = '0';
        const dx = a.getBoundingClientRect().left - d.getBoundingClientRect().left;
        if (dx > 0) d.style.marginLeft = Math.round(dx + 6) + 'px';
    }
    window.addEventListener('resize', () => ALL_ITEMS.forEach(alignDetails));

    function makeItem(id, title) {
        const item = {
            id: id, title: title, url: itemUrl(id),
            selected: true, skipReason: '',
            state: 'pending',  // pending | waiting | downloading | complete | error | manual
            avail: 'unknown',  // unknown | checking | ok | missing | blocked | error (combined over all sources)
            availBy: {},       // per source: { [providerId]: {status, message, page} }
            detailOpen: false, release: null, abort: null, aborts: [], cancelFlag: false, lastBytes: 0, onClear: null, onPaint: null, onRecheck: null, onPartial: null, partial: null, stateTip: '',
            rowEl: null, detailEl: null, selBox: null, stateEl: null, availEl: null, progEl: null, dlBtn: null, copyBtn: null
        };
        ALL_ITEMS.push(item);
        return item;
    }

    // Availability over all enabled sources: ok if any has it, missing only if all say no.
    function combinedAvail(item) {
        const enabled = getEnabledProviders();
        if (!enabled.length) return 'unknown';
        let allMissing = true;
        let anyBlocked = false;
        let anyError = false;
        for (const p of enabled) {
            const r = item.availBy[p.id];
            if (r && r.status === 'ok') return 'ok';
            if (!r || r.status !== 'missing') allMissing = false;
            if (r && r.status === 'blocked') anyBlocked = true;
            if (r && r.status === 'error') anyError = true;
        }
        if (anyBlocked) return 'blocked';
        if (allMissing) return 'missing';
        return anyError ? 'error' : 'unknown';
    }

    // A mod is only done once every enabled source gave a definite answer (found / not found).
    function isIncomplete(item) {
        return getEnabledProviders().some((p) => {
            const r = item.availBy[p.id];
            return !r || (r.status !== 'ok' && r.status !== 'missing');
        });
    }

    // The mod's page on the mirror site (highest priority source that has it).
    // GGNetwork has no per-mod page, so without another source the Steam link is used.
    function mirrorPageFor(item) {
        for (const p of getEnabledProviders()) {
            const r = item.availBy[p.id];
            if (r && r.status === 'ok' && r.page && r.page !== p.home) return r.page;
        }
        return null;
    }

    function openLink(url) {
        // Same window rules as every other page the script opens (same size, centered, reused)
        if (openCheckWindow(url, true, 'mirror_link')) return;
        window.open(url, '_blank', 'noopener');
    }

    async function copyMirrorLink(item, notify) {
        const page = mirrorPageFor(item);
        if (loadSettings().linkAction === 'open') { openLink(page || item.url); return; }
        try {
            await copyText(page || item.url);
            notify.copy(page ? `Copied the mirror page of "${item.title}"`
                             : `No mirror page for "${item.title}"; copied its Steam link`);
        } catch (e) {
            notify.error('Could not copy to the clipboard');
        }
    }

    // The percentage takes the place of the status badge while a download runs
    function paintProgress(item, pct) {
        item.availEl.textContent = pct + '%';
        item.availEl.style.color = COLORS.working;
        if (item.detailOpen) renderDetails(item);
    }
    // The ✓ column: the sources' badge, or the percentage kept of a stored partial download
    function restoreBadge(item) {
        const pt = item.partial;
        if (pt && pt.total && item.avail !== 'checking' && item.state !== 'complete') {
            item.availEl.textContent = Math.min(99, Math.floor((pt.received / pt.total) * 100)) + '%';
            item.availEl.style.color = COLORS.working;
            return;
        }
        const badge = AVAIL_BADGES[item.avail] || AVAIL_BADGES.unknown;
        item.availEl.textContent = badge.text;
        item.availEl.style.color = badge.color;
    }

    // A stored partial download: yellow resume button, and ✕ (in the status slot) to delete it
    function paintPartial(item) {
        const p = item.partial;
        if (item.dlBtn) {
            item.dlBtn.setMode(p ? 'resume' : 'normal');
            if (item.detailOpen) renderDetails(item);
            item.dlBtn.style.visibility = (p || item.avail === 'ok') ? 'visible' : 'hidden';
        }
        if (item.onPartial) item.onPartial(p);
        paintState(item, item.state, item.stateTip);
    }

    async function syncPartial(item) {
        let m = null;
        try { m = await partialGet(item.id); } catch (e) { /* no storage */ }
        item.partial = m;
        paintPartial(item);
    }

    function paintState(item, state, tip) {
        injectStyle();
        item.state = state;
        item.stateTip = tip;
        item.stateEl.classList.toggle('mirror-flash', state === 'downloading');
        const stale = item.partial && (state === 'pending' || state === 'error' || state === 'manual');
        item.stateEl.textContent = stale ? '✕' : (STATE_ICONS[state] || '');
        item.stateEl.title = stale
            ? `Delete the stored partial download (${fmtBytes(item.partial.received)} of ${fmtBytes(item.partial.total)}). ` +
              `It is removed by itself ${loadSettings().partialMaxAgeMinutes} min after its last part.` + (tip ? `\n${tip}` : '')
            : (tip || '');
        if (state !== 'downloading') restoreBadge(item);
        const clickable = stale || state === 'complete' || state === 'waiting' || state === 'downloading' || state === 'error' || state === 'manual';
        item.stateEl.style.cursor = clickable ? 'pointer' : 'default';
        if (state !== 'downloading' && state !== 'waiting') {
            item.progEl.textContent = '';
            item.progEl.title = '';
        }
        let bg = 'transparent';
        if (state === 'error') bg = 'rgba(255, 107, 107, 0.12)';
        else if (state === 'waiting' || state === 'manual') bg = 'rgba(138, 120, 220, 0.15)';
        else if (state === 'complete') bg = 'rgba(144, 238, 144, 0.08)';
        item.rowEl.style.background = bg;
        if (item.onPaint) item.onPaint();
    }

    // Details unfolded under a mod: where it was found, with links to its page on each source.
    function renderDetails(item) {
        const d = item.detailEl;
        d.textContent = '';
        d.style.display = item.detailOpen ? 'block' : 'none';
        if (!item.detailOpen) return;

        // Top line: Recheck providers | what is stored/downloaded | clear
        const top = el('div', 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-bottom:3px;margin-bottom:3px;border-bottom:1px solid #243447;');
        if (item.onRecheck) {
            const again = linkButton('Recheck providers');
            again.onclick = () => item.onRecheck();
            top.appendChild(again);
        }
        const p = item.partial;
        const h = getHistory()[item.id];
        let bits = null, color = '';
        if (p && p.total && item.state !== 'complete') {
            bits = [`${fmtPair(p.received, p.total)} downloaded`];
            color = COLORS.working;
        } else if (h && h.verified) {
            bits = [];
            if (h.bytes) bits.push(fmtBytes(h.bytes));
            bits.push(`Downloaded on ${fmtDateTime(h.time)}`);
            color = COLORS.ok;
        }
        if (bits) {
            bits.forEach((t) => {
                top.appendChild(el('span', 'color:#8aa4bd;', '|'));
                top.appendChild(el('span', 'color:' + color + ';', t));
            });
            const clear = el('button', 'background:none;border:none;color:#8aa4bd;cursor:pointer;padding:0 3px;font-size:11px;', '✕');
            clear.title = p && item.state !== 'complete' ? 'Delete the stored parts of this download' : 'Clear this download information';
            clear.onclick = () => {
                if (p && item.state !== 'complete') {
                    partialDelete(item.id).catch(() => {}).then(() => { item.partial = null; paintPartial(item); });
                } else {
                    forgetDownload(item.id);
                    if (item.onClear) item.onClear();
                    renderDetails(item);
                }
            };
            top.appendChild(clear);
        }
        d.appendChild(top);

        const enabled = getEnabledProviders();
        if (!enabled.length) d.appendChild(el('div', '', 'No download sources are enabled.'));
        enabled.forEach((pr) => {
            const r = item.availBy[pr.id];
            const line = el('div', 'padding:1px 0;');
            if (r && r.status === 'ok') {
                line.appendChild(el('span', 'color:' + COLORS.ok + ';', `✓ ${pr.name}: `));
                const a = el('a', 'color:#66c0f4;', r.unverified ? 'search its page (unverified)' : 'open the mod page');
                a.href = r.page || (pr.pageFor ? pr.pageFor(item) : pr.home);
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                line.appendChild(a);
            } else {
                const label = !r ? 'not checked yet'
                    : r.status === 'missing' ? 'does not have it'
                    : r.status === 'blocked' ? 'needs a human check' : 'could not be checked';
                line.appendChild(el('span', 'color:' + COLORS.dim + ';',
                    `✗ ${pr.name}: ${label}${r && r.status !== 'ok' && r.message ? ` (${r.message})` : ''}`));
            }
            d.appendChild(line);
        });
        alignDetails(item);
    }

    function paintAvail(item, status) {
        item.avail = status;
        if (item.state !== 'downloading') restoreBadge(item);
        item.availEl.style.cursor = status === 'checking' ? 'default' : 'pointer';
        item.availEl.title = status === 'checking' ? 'Checking sources...' : 'Click for details';
        if (item.dlBtn) item.dlBtn.style.visibility = (status === 'ok' || item.partial || item.state !== 'pending') ? 'visible' : 'hidden';
        item.copyBtn.style.visibility = status === 'ok' ? 'visible' : 'hidden';
        renderDetails(item);
    }

    // One cell. List rows: state, download, status, name, id, copy link, checkbox.
    // The single-item cell has no download button (it sits next to "Mirror Downloads") and no checkbox.
    // o: { list, onState(), onDownload(), onSelect(checked), onCopy() }
    function buildItemRow(item, o) {
        const row = el('div', 'display:flex;align-items:center;gap:6px;padding:3px 6px;border-radius:3px;font-size:12px;');

        const stateEl = el('span', 'width:18px;text-align:center;flex:none;', STATE_ICONS.pending);
        stateEl.onclick = () => {
            const idle = item.state === 'pending' || item.state === 'error' || item.state === 'manual';
            if (item.partial && idle) {
                partialDelete(item.id).catch(() => {}).then(() => { item.partial = null; paintPartial(item); });
                return;
            }
            o.onState();
        };

        let dlBtn = null;
        if (o.list) {
            dlBtn = rowDownloadButton();
            // The button is also the status: pending -> download; anything else -> stop it / clear it
            dlBtn.onclick = () => { if (item.state === 'pending') o.onDownload(); else o.onState(); };
            stateEl.style.display = 'none';
        }

        const availEl = el('span', 'width:30px;text-align:center;flex:none;font-size:11px;');
        availEl.onclick = () => {
            if (item.avail === 'checking') return;
            item.detailOpen = !item.detailOpen;
            renderDetails(item);
            if (o.onDetail) o.onDetail();
            alignDetails(item);
        };

        const titleLink = el('span', 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#c7d5e0;', item.title);
        titleLink.title = item.title;

        const progEl = el('span', 'font-size:11px;min-width:30px;text-align:right;color:#ffa500;flex:none;');
        const idEl = el('a', 'font-size:10px;opacity:0.6;flex:none;color:#8aa4bd;text-decoration:none;margin-left:auto;', item.id);
        idEl.href = item.url;
        idEl.target = '_blank';
        idEl.rel = 'noopener noreferrer';
        idEl.title = 'Open this mod on Steam';
        idEl.onmouseover = () => { idEl.style.opacity = '1'; idEl.style.textDecoration = 'underline'; };
        idEl.onmouseout = () => { idEl.style.opacity = '0.6'; idEl.style.textDecoration = 'none'; };

        const copyBtn = el('button',
            'background:#3b6f99;color:#e6f2fb;border:none;padding:0 4px;height:16px;font-size:11px;border-radius:2px;cursor:pointer;line-height:16px;flex:none;visibility:hidden;',
            '🔗');
        const applyLinkSettings = () => {
            const st = loadSettings();
            copyBtn.style.display = st.showLinkButtons ? '' : 'none';
            copyBtn.title = st.linkAction === 'open' ? 'Open this mod\'s page on the mirror site' : 'Copy the link to this mod\'s page on the mirror site';
        };
        applyLinkSettings();
        document.addEventListener('mirror-settings', applyLinkSettings);
        copyBtn.onmouseover = () => { copyBtn.style.background = '#4d86b5'; };
        copyBtn.onmouseout = () => { copyBtn.style.background = '#3b6f99'; };
        copyBtn.onclick = () => o.onCopy();

        [dlBtn, stateEl, availEl, titleLink, progEl, idEl, copyBtn].forEach((n) => { if (n) row.appendChild(n); });

        let selBox = null;
        if (o.list && o.checkbox !== false) {
            selBox = document.createElement('input');
            selBox.type = 'checkbox';
            selBox.checked = true;
            selBox.style.cssText = 'flex:none;margin:0;cursor:pointer;width:15px;height:15px;';
            selBox.title = 'Include in Download all / Copy links';
            selBox.onchange = () => o.onSelect(selBox.checked);
            row.appendChild(selBox);
        }

        const detail = el('div', 'display:none;padding:2px 8px 6px 0;font-size:11px;color:#8aa4bd;');
        item.onClear = o.onClear || null;
        item.noAlign = o.checkbox === false;
        item.onPaint = () => {
            if (!item.dlBtn) return;
            const st = item.state;
            if (st === 'pending') item.dlBtn.setShown(null, item.stateTip || '');
            else item.dlBtn.setShown(STATE_ICONS[st], (item.stateTip ? item.stateTip + '\n' : '') + (STATE_TIPS[st] || ''), st === 'downloading');
            item.dlBtn.style.visibility = (item.avail === 'ok' || item.partial || st !== 'pending') ? 'visible' : 'hidden';
        };
        Object.assign(item, { rowEl: row, detailEl: detail, selBox: selBox, stateEl: stateEl, availEl: availEl, progEl: progEl, dlBtn: dlBtn, copyBtn: copyBtn });
        return { row: row, detail: detail };
    }

    function styleToggle(btn, open) {
        btn.style.background = open ? 'linear-gradient(to bottom, #47a9e6 5%, #1b78bd 95%)' : '#2a475e';
        btn.style.color = open ? '#fff' : '#c7d5e0';
    }

    function buildFlagSettings() {
        const wrap = el('div', 'margin-top:6px;display:flex;flex-direction:column;gap:3px;');
        const add = (key, label, title) => {
            const row = el('label', 'display:flex;align-items:center;gap:5px;cursor:pointer;');
            row.title = title;
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = !!loadSettings()[key];
            box.style.cssText = 'margin:0;cursor:pointer;';
            box.onchange = () => saveSettings({ [key]: box.checked });
            row.appendChild(box);
            row.appendChild(document.createTextNode(label));
            wrap.appendChild(row);
        };
        add('autoOpenTabs', 'Open download pages in tabs during "Download all"',
            'Off: mods whose download can\'t be tracked are marked "manual" and skipped; use their own ⬇ button.');
        add('iframeCheck', 'Experimental: show human checks in an in-page frame when the site allows it',
            'Falls back to a small window, then a tab, when the site forbids framing.');

        const cur = loadSettings();
        const linkRow = el('label', 'display:flex;align-items:center;gap:6px;');
        linkRow.title = 'What the 🔗 buttons next to each mod do.';
        const linkSel = document.createElement('select');
        linkSel.style.cssText = 'background:#16202d;color:#c7d5e0;border:1px solid #2a475e;border-radius:3px;font-size:11px;padding:1px 3px;';
        [['open', 'Open the mod page'], ['copy', 'Copy the link']].forEach(([v, t]) => {
            const o = document.createElement('option');
            o.value = v;
            o.textContent = t;
            linkSel.appendChild(o);
        });
        linkSel.value = cur.linkAction;
        linkSel.onchange = () => saveSettings({ linkAction: linkSel.value });
        linkRow.appendChild(document.createTextNode('🔗 button does'));
        linkRow.appendChild(linkSel);
        wrap.appendChild(linkRow);
        add('showLinkButtons', '🔗 Show links', 'Shows the 🔗 button of every mod and the Copy links button. Off: they are hidden.');

        const methodRow = el('label', 'display:flex;align-items:center;gap:6px;');
        methodRow.title = 'Parts: the file is fetched in parts, stored on disk, tracked and resumable (several at once if multipart is on). ' +
            'Browser: the link goes straight to the browser, so download managers can take it (completion can\'t be tracked). ' +
            'Script: the userscript manager downloads it, with the parts method as backup.';
        const select = document.createElement('select');
        select.style.cssText = 'background:#16202d;color:#c7d5e0;border:1px solid #2a475e;border-radius:3px;font-size:11px;padding:1px 3px;';
        [['chunked', 'Parts (tracked, resumable)'], ['browser', 'Browser (download managers can take over)'], ['script', 'Script: browser manager first, then parts']].forEach(([v, t]) => {
            const o = document.createElement('option');
            o.value = v;
            o.textContent = t;
            select.appendChild(o);
        });
        select.value = cur.downloadMethod;
        select.onchange = () => saveSettings({ downloadMethod: select.value });
        methodRow.appendChild(document.createTextNode('Download method'));
        methodRow.appendChild(select);
        wrap.appendChild(methodRow);

        add('multipartDownloads', 'Multipart downloads (several parts at once)', 'Off: parts are fetched one after another. On: several at once, adapting to the speed; shows the part size and parallel parts options.');
        const multiFields = el('div', 'display:flex;gap:14px;flex-wrap:wrap;');
        const showMulti = () => { multiFields.style.display = loadSettings().multipartDownloads ? 'flex' : 'none'; };
        showMulti();
        document.addEventListener('mirror-settings', showMulti);
        const nums = el('div', 'display:flex;gap:14px;flex-wrap:wrap;');
        const keep = makeNumberField('Keep stored parts (min)', cur.partialMaxAgeMinutes, 1, undefined,
            'Stored parts of an interrupted download are deleted this long after the last new part arrived.');
        const cap = makeNumberField('Parts storage cap (GB)', cur.chunkStorageMaxGB, 1, undefined,
            'When this is exceeded, the oldest stored download is cleared.');
        keep.input.onchange = () => saveSettings({ partialMaxAgeMinutes: Math.max(1, Number(keep.input.value) || CONFIG.partialMaxAgeMinutes) });
        cap.input.onchange = () => saveSettings({ chunkStorageMaxGB: Math.max(1, Number(cap.input.value) || CONFIG.chunkStorageMaxGB) });
        const part = makeNumberField('Part size (MB)', cur.chunkSizeMB, 1, 64,
            'Size of each part of a fast download. Bigger parts mean fewer requests; smaller ones adapt quicker.');
        const par = makeNumberField('Max parallel parts', cur.maxParallelParts, 1, 16,
            'The most parts fetched at once. It starts with 3 and adds more while that makes the download faster.');
        part.input.onchange = () => saveSettings({ chunkSizeMB: clamp(Number(part.input.value) || CONFIG.chunkSizeMB, 1, 64) });
        par.input.onchange = () => saveSettings({ maxParallelParts: clamp(parseInt(par.input.value, 10) || CONFIG.maxParallelParts, 1, 16) });
        multiFields.appendChild(part.wrap);
        multiFields.appendChild(par.wrap);
        wrap.appendChild(multiFields);
        nums.appendChild(keep.wrap);
        nums.appendChild(cap.wrap);
        wrap.appendChild(nums);
        return wrap;
    }

    // ---------------------------------------------------------------
    // Single item UI:  [Mirror Downloads] [Download] [ cell ]  on one line
    // ---------------------------------------------------------------

    function createSingleItemUI(workshopId) {
        const titleEl = document.querySelector('.workshopItemTitle');
        const item = makeItem(workshopId,
            (titleEl ? titleEl.textContent.trim() : '') || document.title || `Item ${workshopId}`);

        const root = el('div', 'margin:6px 0;display:none;'); // hidden until a source confirms this mod
        // Fixed height, so unfolding doesn't move the page content
        const line = el('div', 'display:flex;align-items:center;gap:6px;height:30px;');
        const toggle = makeToggle(UI_LABEL + ' ▸');
        toggle.style.flex = 'none';
        const cellBox = el('div', 'flex:1;min-width:0;height:30px;box-sizing:border-box;background:#16202d;border-radius:4px;padding:3px;display:none;');
        const spacer = el('div', 'flex:1;');
        // The status line always keeps its space (beside the settings button), so the box never resizes
        const noticeEl = el('div', 'flex:none;width:34%;min-width:0;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;');
        const gearBtn = makeToggle('⚙');
        gearBtn.title = 'Options';
        gearBtn.style.flex = 'none';
        const detailBox = el('div', 'display:none;margin-top:6px;padding:6px 8px;background:#16202d;border:1px solid #2a475e;border-radius:4px;');
        const configPanel = el('div', 'display:none;margin-top:6px;padding:6px 8px;background:#16202d;border:1px solid #2a475e;border-radius:4px;font-size:11px;color:#c7d5e0;');
        configPanel.appendChild(buildFlagSettings());
        configPanel.appendChild(el('div', 'border-top:1px solid #2a475e;margin:8px 0 4px;'));
        configPanel.appendChild(buildProviderSettings(() => item.onRecheck()));

        let open = false;
        let configOpen = false;
        let retryRound = 0;

        const banner = createVerifyBanner(() => runCheck(), () => open);
        const notices = createNotices(() => {
            const list = notices.list().filter((n) => n.text);
            noticeEl.textContent = '';
            list.forEach((n, i) => {
                if (i) noticeEl.appendChild(el('span', 'color:#8aa4bd;', ' | '));
                noticeEl.appendChild(el('span', 'color:' + n.color + ';', `${n.emoji} ${n.text}`));
            });
            noticeEl.title = list.map((n) => `${n.emoji} ${n.text}`).join('\n');
        });
        const notifier = makeNotifier(notices);

        const cell = buildItemRow(item, {
            list: true,
            checkbox: false,
            onState: () => buttonClick(),
            onClear: () => paintState(item, 'pending'),
            onDownload: () => doDownload(),
            onCopy: () => copyMirrorLink(item, notifier),
            onDetail: () => applyVisibility()
        });
        cellBox.appendChild(cell.row);
        cell.detail.style.padding = '0';
        detailBox.appendChild(cell.detail);

        function cancelDownload() {
            item.cancelFlag = true;
            item.aborts.forEach((f) => { try { f(); } catch (e) { /* ignore */ } });
            notices.set('run', '⏹', 'Stopping...', COLORS.working);
        }

        // Clicking an active download stops it (any other status is cleared)
        function buttonClick() {
            const st = item.state;
            if (st === 'waiting' && item.release) { item.release(); return; }
            if (st === 'waiting' || st === 'downloading') { cancelDownload(); return; }
            if (st === 'complete') forgetDownload(item.id);
            paintState(item, 'pending');
        }

        paintAvail(item, 'unknown');
        item.onRecheck = () => {
            if (item.state !== 'waiting' && item.state !== 'downloading') paintState(item, 'pending');
            clearAvail([item.id]); item.availBy = {}; runCheck();
        };
        partialGet(item.id).then((m) => { if (m) { item.partial = m; paintPartial(item); applyVisibility(); } });

        [toggle, cellBox, spacer, noticeEl, gearBtn].forEach((n) => line.appendChild(n));
        root.appendChild(line);
        root.appendChild(banner);
        root.appendChild(detailBox);   // providers first, then the settings
        root.appendChild(configPanel);

        // Nothing but the "Mirror Downloads" button shows until it is unfolded
        function applyVisibility() {
            const hasBlock = verifier.list().length > 0;
            const ok = item.avail === 'ok' || !!item.partial;
            root.style.display = (ok || hasBlock || verifier.dismissed.size) ? '' : 'none';
            const body = open && ok;
            cellBox.style.display = body ? '' : 'none';
            spacer.style.display = body ? 'none' : '';
            gearBtn.style.visibility = open ? 'visible' : 'hidden';
            detailBox.style.display = body && item.detailOpen ? 'block' : 'none';
            configPanel.style.display = open && configOpen ? 'block' : 'none';
            toggle.textContent = UI_LABEL + (hasBlock ? ' ⚠' : '') + (open ? ' ▾' : ' ▸');
            styleToggle(toggle, open);
            alignDetails(item);
            banner.render();
        }
        verifier.onChange(applyVisibility);
        document.addEventListener('mirror-settings', () => applyVisibility());

        toggle.onclick = () => {
            open = !open;
            applyVisibility();
            if (open) banner.runSilent();
        };
        gearBtn.onclick = () => { configOpen = !configOpen; applyVisibility(); };

        async function doDownload() {
            notices.set('run', '⏳', 'Looking for a download...', COLORS.working);
            item.cancelFlag = false;
            item.aborts = [];
            item.lastBytes = 0;
            paintState(item, 'waiting');

            const ctx = {
                activeTab: true,
                allowTab: true,
                shouldAbort: () => item.cancelFlag,
                registerAbort: (fn) => { item.aborts.push(fn); },
                onRetry: (r) => notices.set('run', '↻', `${r.error.message} - retrying in ${Math.round(r.delayMs / 1000)}s (${r.attempt + 1}/${r.max})`, COLORS.working),
                onProvider: (p) => notices.set('run', '⏳', `Requesting a download from ${p.name}...`, COLORS.working),
                onProviderResult: (p, st, msg) => { if (st === 'missing') cacheProviderAvail(workshopId, p.id, st, msg); },
                onPhase: (phase) => {
                    if (phase === 'probing') notices.set('run', '⏳', 'Checking the download link...', COLORS.working);
                    else if (phase === 'downloading') { paintState(item, 'downloading'); notices.set('run', '⬇', 'Downloading...', COLORS.working); }
                    else if (phase === 'tab') {
                        paintState(item, 'waiting', 'Waiting for the page to close.');
                        notices.set('run', '🔗', 'Opened for you - finish the download there', COLORS.working);
                    }
                },
                onProgress: (pct) => paintProgress(item, pct),
                registerRelease: (fn) => { item.release = fn; }
            };

            try {
                const result = await downloadWithProviders(item, ctx);
                const via = PROVIDERS[result.provider] ? PROVIDERS[result.provider].name : '';
                notices.clear('run');
                if (result.kind === 'verified') {
                    recordDownload(item.id, item.title, result.file, 'download', result.provider, item.lastBytes);
                    paintState(item, 'complete', `Download finished via ${via}: ${result.file}.`);
                    notices.set('done', '✅', `Download finished via ${via}`, COLORS.ok, 8000);
                } else {
                    paintState(item, 'pending', startedTip(result, via)); // can't be verified: ready for another go
                    notices.set('done', '↗', startedNote(result, via), COLORS.working, 12000);
                }
            } catch (e) {
                notices.clear('run');
                if (e && e.cancelled) {
                    paintState(item, 'pending');
                    notices.set('done', '⏹', 'Stopped' + (item.partial ? ' - the parts so far are kept, click the yellow ⬇ to resume' : ''), COLORS.info, 8000);
                } else { paintState(item, 'error', e.message); notices.set('error', '❌', e.message, COLORS.error, 15000); }
            } finally {
                item.release = null;
                closePageWindow();
                await syncPartial(item);
                applyVisibility();
            }
        }

        insertAboveContent(root);

        // Only offer anything once a source has confirmed it really has this mod.
        // A source that can't be reached (or can't be verified yet) counts as "no",
        // and a failed check is tried again a little later.
        async function runCheck() {
            paintAvail(item, 'checking');
            let result;
            try {
                result = await checkItemAvailability(item, {});
            } catch (e) {
                result = { status: 'error', message: 'Check failed', by: {} };
            }
            Object.keys(result.by || {}).forEach((pid) => { item.availBy[pid] = result.by[pid]; });
            paintAvail(item, combinedAvail(item));
            applyVisibility();

            const failed = Object.keys(item.availBy).some((pid) => item.availBy[pid].status === 'error');
            if (failed && retryRound < 3) {
                const delay = [10000, 30000, 60000][retryRound++];
                setTimeout(() => {
                    Object.keys(item.availBy).forEach((pid) => { if (item.availBy[pid].status === 'error') delete item.availBy[pid]; });
                    runCheck();
                }, delay);
            }
        }

        applyVisibility();
        runCheck();
    }

    // ---------------------------------------------------------------
    // Collection UI
    // ---------------------------------------------------------------

    function getCollectionItems() {
        const seen = new Set();
        const items = [];
        document.querySelectorAll('.collectionItem').forEach((node) => {
            const link = node.querySelector('a[href*="filedetails/?id="]') ||
                         node.querySelector('a[href*="filedetails/?"]');
            if (!link) return;

            let id = null;
            try {
                id = new URL(link.href).searchParams.get('id');
            } catch (e) { /* ignore */ }
            if (!id || seen.has(id)) return;
            seen.add(id);

            const titleEl = node.querySelector('.workshopItemTitle');
            const title = ((titleEl ? titleEl.textContent : link.textContent) || '').trim() || `Item ${id}`;
            items.push(makeItem(id, title));
        });
        return items;
    }

    function createCollectionUI() {
        const items = getCollectionItems();
        if (!items.length) return;

        const collectionId = getWorkshopId();
        const collectionName = getCollectionName();
        const collItem = { id: collectionId, title: collectionName, url: itemUrl(collectionId) };

        let busy = false;
        let cancelled = false;
        let blockOpen = false;
        let configOpen = false;
        let listOpen = true;      // becomes false when a bundled collection is found (unless the user chose)
        let listTouched = false;
        let restChecked = false;
        let checking = false;
        let checkAbort = false;
        let startingUp = false;
        let bundle = null;        // { provider, page, members } when a source lists the whole collection
        let history = getHistory();
        const settings = loadSettings();
        const activeAborts = new Set();
        let batchTried = null; // ids a running "Download all" has already attempted

        // ----- elements -----

        const root = el('div', 'margin:6px 0;display:none;'); // hidden until a source confirms something
        const headRow = el('div', 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;');
        const toggleBtn = makeToggle(UI_LABEL + ' ▸');
        const bundleBtn = makeToggle('Download Bundled Collection');
        bundleBtn.style.cssText += ';background:#4a89b8;color:#fff;font-weight:600;text-shadow:0 1px 1px rgba(0,0,0,0.35);padding:4px 10px;font-size:12px;display:none;';
        const gearBtn = makeToggle('⚙');
        gearBtn.title = 'Options';
        gearBtn.style.marginLeft = 'auto';
        gearBtn.style.display = 'none';
        [toggleBtn, bundleBtn, gearBtn].forEach((b) => headRow.appendChild(b));

        const banner = createVerifyBanner(() => recheckBlocked(), () => blockOpen);
        const block = el('div', 'display:none;margin-top:6px;padding:4px 10px 8px;background:#1b2838;border-radius:4px;color:#c7d5e0;');

        // "Mod list" line: the fold button with its summary on the left, the list actions on the right
        const listHead = el('div', 'display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;');
        const listToggle = el('button', 'background: none; border: none; color: rgb(199, 213, 224); cursor: pointer; font-size: 12px; padding: 0; margin-top: 8px; display: inline-flex; align-items: baseline; gap: 6px; font-family: inherit;');
        const listLabel = el('span', '', '');
        const listSummary = el('span', 'font-size: 11px; color: rgb(138, 164, 189);', '');
        const noticeEl = el('span', 'font-size:11px;margin-top:8px;margin-left:6px;');
        const notices = createNotices(() => renderListHead());
        const notifier = makeNotifier(notices);
        listToggle.appendChild(listLabel);
        listToggle.appendChild(listSummary);
        const listActions = el('div', 'display:flex;gap:12px;align-items:baseline;margin-top:8px;');
        const recheckBtn = linkButton('Recheck');
        const copyBtn = linkButton('Copy links');
        const toggleSelBtn = linkButton('Toggle Select');
        recheckBtn.title = 'Check every mod on every source again';
        copyBtn.title = 'Copy the mirror-page links of the selected mods';
        [recheckBtn, copyBtn, toggleSelBtn].forEach((b) => listActions.appendChild(b));
        const listLeft = el('div', 'display:flex;align-items:baseline;flex-wrap:wrap;');
        listLeft.appendChild(listToggle);
        listLeft.appendChild(noticeEl);
        listHead.appendChild(listLeft);
        listHead.appendChild(listActions);

        const list = el('div', 'margin-top:4px;max-height:400px;overflow-y:auto;background:#16202d;border-radius:4px;padding:3px;');

        const bottomRow = el('div', 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:8px;');
        const downloadBtn = smallButton('Download all', 'primary');
        const retryBtn = smallButton('Retry failed');
        const cancelBtn = smallButton('Cancel', 'danger');
        retryBtn.style.display = 'none';
        cancelBtn.style.display = 'none';
        [downloadBtn, cancelBtn, retryBtn].forEach((b) => bottomRow.appendChild(b));

        const configPanel = el('div', 'display:none;margin-top:6px;padding:6px 8px;background:#16202d;border:1px solid #2a475e;border-radius:4px;font-size:11px;color:#c7d5e0;');
        const schedRow = el('div', 'display:flex;gap:14px;align-items:center;flex-wrap:wrap;');
        const concField = makeNumberField('Simultaneous', settings.concurrency, 1, MAX_CONCURRENCY,
            '1 = one mod at a time, in list order. Higher = several at once.');
        const batchField = makeNumberField('Batch size', settings.batchSize, 0, undefined,
            '0 = no batching. Otherwise do this many mods, pause, then continue.');
        const pauseField = makeNumberField('Pause between batches (s)', settings.batchPause, 0, undefined,
            'Seconds to wait between batches.');
        [concField, batchField, pauseField].forEach((f) => schedRow.appendChild(f.wrap));
        const forgetBtn = linkButton('Forget download history');
        const configHint = el('div', 'margin-top:5px;opacity:0.65;',
            'Only downloads that were verified as finished count as already downloaded. ' +
            'If a source fails for a mod, the next one in the list is tried.');
        const forgetRow = el('div', 'margin-top:5px;');
        forgetRow.appendChild(forgetBtn);
        configPanel.appendChild(schedRow);
        configPanel.appendChild(buildFlagSettings());
        configPanel.appendChild(forgetRow);
        configPanel.appendChild(configHint);
        configPanel.appendChild(el('div', 'border-top:1px solid #2a475e;margin:8px 0 4px;'));
        configPanel.appendChild(buildProviderSettings(() => recheckAll()));

        [listHead, list, bottomRow].forEach((n) => block.appendChild(n));
        root.appendChild(headRow);
        root.appendChild(banner);
        root.appendChild(configPanel); // opens right under the header line
        root.appendChild(block);

        // ----- state helpers -----

        const selectedItems = () => items.filter((i) => i.selected);
        function readSchedule() {
            return {
                concurrency: clamp(parseInt(concField.input.value, 10) || 1, 1, MAX_CONCURRENCY),
                batchSize: Math.max(0, parseInt(batchField.input.value, 10) || 0),
                batchPause: Math.max(0, parseFloat(pauseField.input.value) || 0)
            };
        }

        // Sources that failed for a reason that may be temporary get another go a little later.
        let retryRound = 0;
        let retryTimer = null;
        let bundleFailed = false;
        function scheduleRetry() {
            if (retryTimer || retryRound >= 3) return;
            const failing = items.filter((i) => Object.keys(i.availBy).some((pid) => i.availBy[pid].status === 'error'));
            if (!failing.length && !bundleFailed) return;
            const delay = [10000, 30000, 60000][retryRound++];
            retryTimer = setTimeout(() => {
                retryTimer = null;
                if (busy || checking || startingUp) { retryRound--; scheduleRetry(); return; }
                failing.forEach((i) => {
                    Object.keys(i.availBy).forEach((pid) => { if (i.availBy[pid].status === 'error') delete i.availBy[pid]; });
                });
                if (bundleFailed) { bundleFailed = false; startup(); }
                runAvailabilityCheck(failing);
            }, delay);
        }

        // The "Mod list" line: arrow, a spyglass while anything is being checked, and the summary
        function renderListHead() {
            const sel = selectedItems().length;
            const okCount = items.filter((i) => i.avail === 'ok').length;
            const working = checking || startingUp || items.some((i) => i.avail === 'checking');
            const emojis = [working ? '🔍' : '', notices.emojis()].filter(Boolean).join(' ');
            listLabel.textContent = `${listOpen ? '▾' : '▸'} ${emojis ? emojis + ' ' : ''}Mod list`;
            noticeEl.textContent = '';
            notices.list().filter((n) => n.text).forEach((n) => {
                noticeEl.appendChild(el('span', 'color:#8aa4bd;', '| '));
                noticeEl.appendChild(el('span', 'color:' + n.color + ';margin-right:6px;', n.text));
            });
            listSummary.textContent = `· ${items.length} mods · ${okCount} available`;
            toggleSelBtn.textContent = `Toggle Select (${sel})`;
            downloadBtn.textContent = `${items.length > 1 ? 'Download all' : 'Download'} (${sel})`;
            const failed = items.filter((i) => i.selected && i.state === 'error').length;
            retryBtn.style.display = failed > 0 ? '' : 'none';
            retryBtn.textContent = `Retry failed (${failed})`;
        }

        // The block only exists once a source has confirmed a mod or the whole collection
        // (or while a human check is waiting to be passed).
        function updateRootVisibility() {
            banner.render();
            const anyOk = items.some((i) => i.avail === 'ok');
            const hasBlock = verifier.list().length > 0;
            root.style.display = (anyOk || bundle || hasBlock || verifier.dismissed.size) ? '' : 'none';
            const showList = anyOk || !!bundle;
            listHead.style.display = showList ? 'flex' : 'none';
            listActions.style.display = showList && listOpen ? 'flex' : 'none';
            list.style.display = showList && listOpen ? '' : 'none';
            bottomRow.style.display = showList && listOpen && anyOk ? 'flex' : 'none';
            bundleBtn.style.display = bundle && blockOpen ? '' : 'none';
            gearBtn.style.display = blockOpen ? '' : 'none';
            copyBtn.style.display = loadSettings().showLinkButtons ? '' : 'none';
            items.forEach(alignDetails);
            configPanel.style.display = blockOpen && configOpen ? 'block' : 'none';
            toggleBtn.textContent = UI_LABEL + (hasBlock ? ' ⚠' : '') + (blockOpen ? ' ▾' : ' ▸');
            styleToggle(toggleBtn, blockOpen);
            renderListHead();
        }
        verifier.onChange(updateRootVisibility);
        document.addEventListener('mirror-settings', () => updateRootVisibility());

        const refreshSummary = updateRootVisibility;

        function setSelected(item, value, reason) {
            item.selected = value;
            item.skipReason = value ? '' : (reason || 'unchecked');
            if (item.selBox) item.selBox.checked = value;
            refreshSummary();
        }

        function setItemState(item, state, tip) {
            paintState(item, state, tip);
            refreshSummary();
        }

        // Shows the badge and the row's download button; mods with no download get unticked
        // (and ticked again if that changes).
        function setAvail(item, status) {
            paintAvail(item, status);
            if ((status === 'missing' || status === 'error') && item.selected) {
                setSelected(item, false, NOT_AVAIL);
            } else if (status === 'ok' && !item.selected && item.skipReason === NOT_AVAIL) {
                setSelected(item, true);
            }
            refreshSummary();
        }

        function refreshAvail(item) {
            if (item.avail === 'checking') return;
            setAvail(item, combinedAvail(item));
        }

        // A single source answered (definite answers are cached for next time).
        function applyProviderResult(item, providerId, status, message) {
            const page = item.availBy[providerId] && item.availBy[providerId].page;
            item.availBy[providerId] = Object.assign({ status: status, message: message || '' }, page ? { page: page } : {});
            if (status === 'missing') cacheProviderAvail(item.id, providerId, status, message);
            item.avail = 'unknown';
            refreshAvail(item);
        }

        function applyCheckResult(item, result) {
            Object.keys(result.by || {}).forEach((pid) => { item.availBy[pid] = result.by[pid]; });
            item.avail = 'unknown';
            refreshAvail(item);
        }

        // Clears a finished/failed status so the mod can be downloaded (again); a running batch picks it up
        function clearItemStatus(item, keepRow) {
            if (item.state === 'waiting' || item.state === 'downloading') return;
            if (item.state === 'complete') {
                forgetDownload(item.id);
                history = getHistory();
            }
            if (item.state !== 'pending' || keepRow) setItemState(item, 'pending');
            if (batchTried) batchTried.delete(item.id);
            const noDl = item.avail === 'missing' || item.avail === 'error';
            setSelected(item, !noDl, noDl ? NOT_AVAIL : '');
        }

        // Status icons of finished/failed downloads go away on a recheck (and aren't restored on a reload);
        // what was downloaded is still remembered, shown in the details, and unchecked here
        function clearStatus(item) {
            if (item.state === 'waiting' || item.state === 'downloading' || item.state === 'pending') return;
            setItemState(item, 'pending');
        }

        function markHad(item) {
            if (item.state === 'downloading' || item.state === 'waiting') return;
            setSelected(item, false, 'already downloaded');
        }

        function setBusy(value) {
            busy = value;
            [retryBtn, bundleBtn].forEach((b) => setDisabled(b, value));
            downloadBtn.style.display = value ? 'none' : '';
            [recheckBtn, copyBtn].forEach((b) => { b.disabled = value; b.style.opacity = value ? '0.5' : '1'; });
            [concField, batchField, pauseField].forEach((f) => { f.input.disabled = value; });
            cancelBtn.style.display = value ? '' : 'none';
        }

        // ----- rows -----

        items.forEach((item) => {
            const cell = buildItemRow(item, {
                list: true,
                onState: () => {
                    if (item.state === 'waiting' && item.release) {
                        item.release(); // stop waiting for this page and move on
                        return;
                    }
                    // Clicking an active download stops just that one
                    if (item.state === 'waiting' || item.state === 'downloading') {
                        if (item.abort) item.abort();
                        return;
                    }
                    clearItemStatus(item);
                },
                onClear: () => clearItemStatus(item, true),
                onDownload: () => { if (!busy) processItems([item], false); },
                onSelect: (checked) => {
                    item.selected = checked;
                    item.skipReason = checked ? '' : 'unchecked';
                    if (checked && batchTried) batchTried.delete(item.id); // checked back in: a running batch picks it up again
                    refreshSummary();
                },
                onCopy: () => copyMirrorLink(item, notifier)
            });
            item.onRecheck = () => {
                if (busy) return;
                clearAvail([item.id]);
                item.availBy = {};
                clearStatus(item);
                setAvail(item, 'unknown');
                whenIdle(() => runAvailabilityCheck([item]));
            };
            const wrap = el('div', 'border-bottom:1px solid #1b2838;');
            wrap.appendChild(cell.row);
            wrap.appendChild(cell.detail);
            list.appendChild(wrap);
        });

        // Remembered definite answers from earlier visits
        const availCache = getAvailCache();
        items.forEach((item) => {
            getEnabledProviders().forEach((p) => {
                const c = getProviderAvail(availCache, item.id, p.id);
                if (c) {
                    item.availBy[p.id] = c.s === 'ok' ? { status: 'ok', message: '', page: p.pageFor ? p.pageFor(item) : (c.m || p.home) }
                                                      : { status: c.s, message: c.m };
                }
            });
            if (Object.keys(item.availBy).length) refreshAvail(item);
            if (isVerified(history, item.id)) markHad(item);
        });

        // Stored partial downloads from earlier visits
        partialList().then((metas) => metas.forEach((m) => {
            const it = items.find((i) => i.id === m.key);
            if (it) { it.partial = m; paintPartial(it); }
        })).catch(() => {});

        // ----- availability checks -----

        async function runAvailabilityCheck(targets) {
            if (busy || checking || !targets.length) return;
            checking = true;
            checkAbort = false;
            refreshSummary();

            const worker = async (item) => {
                if (checkAbort) return;
                if (item.avail !== 'ok') setAvail(item, 'checking');
                try {
                    const r = await withDeadline(checkItemAvailability(item, { shouldAbort: () => checkAbort }), 90000);
                    applyCheckResult(item, r);
                } catch (e) {
                    if (e && e.retryable) applyCheckResult(item, { status: 'error', message: e.message, by: item.availBy || {} });
                    else { item.avail = 'unknown'; refreshAvail(item); }
                }
            };

            await runPool(targets, CHECK_CONCURRENCY, worker, () => checkAbort);
            checking = false;
            refreshSummary();

            scheduleRetry();
        }

        // Only when the list is unfolded do the remaining mods get checked.
        function maybeCheckRest() {
            if (!blockOpen || !listOpen || restChecked) return;
            restChecked = true;
            runAvailabilityCheck(items.filter(isIncomplete));
        }

        // Mods waiting on a human check (or that failed to check) are looked at again once it's passed.
        function recheckBlocked() {
            const targets = items.filter((i) => i.avail === 'blocked' || i.avail === 'error' ||
                Object.keys(i.availBy).some((pid) => i.availBy[pid].status === 'blocked'));
            targets.forEach((i) => {
                Object.keys(i.availBy).forEach((pid) => { if (i.availBy[pid].status !== 'ok') delete i.availBy[pid]; });
                setAvail(i, 'unknown');
            });
            const go = () => {
                if (!bundle && !items.some((i) => i.avail === 'ok')) startup();
                else runAvailabilityCheck(targets);
            };
            whenIdle(go);
        }

        // Starts `fn` once a running check has stopped (it is asked to; a stuck one is given up on)
        function whenIdle(fn, tries) {
            const n = tries || 0;
            if (!checking) { fn(); return; }
            checkAbort = true;
            if (n > 100) { checking = false; fn(); return; }
            setTimeout(() => whenIdle(fn, n + 1), 300);
        }

        // Source list changed: answers may differ now
        function recheckAll() {
            items.forEach((i) => { clearStatus(i); refreshAvail(i); });
            if (!items.some((i) => i.avail === 'ok')) startup();
            else runAvailabilityCheck(items.filter(isIncomplete));
        }

        // The whole collection as one download, then (without one) the first mod that checks out.
        // Cached answers make repeats free. The rest of the list is only checked when it is unfolded.
        async function startup() {
            if (startingUp) return;
            startingUp = true;
            refreshSummary();
            try {
                if (!bundle) {
                    let res = null;
                    try { res = await checkBundle(collItem, {}); } catch (e) { res = null; }
                    bundleFailed = !!(res && res.failed);
                    bundle = res && !res.failed ? res : null;
                    if (bundle) {
                        if (!listTouched) listOpen = false;
                    }
                }
                if (!bundle) {
                    for (const item of items) {
                        if (item.avail === 'ok' && !isIncomplete(item)) break;
                        if (item.avail !== 'ok') setAvail(item, 'checking');
                        let result;
                        try {
                            result = await checkItemAvailability(item, {});
                        } catch (e) {
                            result = { status: 'error', message: 'Check failed', by: {} };
                        }
                        applyCheckResult(item, result);
                        if (result.status === 'ok') break;
                    }
                }
            } finally {
                startingUp = false;
                updateRootVisibility();
                maybeCheckRest();
                scheduleRetry();
            }
        }

        // ----- running downloads -----

        // The collection as SkyMods lists it: every mod of it that is also in this Steam collection.
        function bundleQueue() {
            const ids = new Set(((bundle && bundle.members) || []).map((m) => m.id));
            return items.filter((i) => ids.has(i.id));
        }

        function downloadBundle() {
            if (busy || !bundle) return;
            const queue = bundleQueue();
            if (!queue.length) {
                notifier.error('None of the mods in SkyMods\' list are in this collection.');
                return;
            }
            // Independent of the checkboxes and of "Download all": it takes the mirror's bundle as it lists it
            // (no selection changes, no mod list file)
            processItems(queue, false, { only: bundle.provider.id });
        }

        async function processItems(queue, writeList, opts) {
            if (busy) return;
            if (!queue.length) {
                notifier.error('Nothing selected.');
                return;
            }

            const sched = readSchedule();
            saveSettings(sched);
            const flags = loadSettings();
            const single = queue.length === 1;

            checkAbort = true; // stop background availability checks
            cancelled = false;
            setBusy(true);

            // Mod list first. If it fails, carry on with the downloads regardless.
            let listNote = '';
            if (writeList) {
                try {
                    saveTextFile(`${sanitizeName(collectionName, 'collection')} - modlist.txt`,
                        buildModList(collectionName, collectionId, items));
                    listNote = ' Mod list downloaded.';
                } catch (e) {
                    console.error('Mod list failed:', e);
                    listNote = ` (Mod list could not be created: ${e.message})`;
                }
            }

            queue.forEach((i) => { if (i.state !== 'pending') setItemState(i, 'pending'); });

            const shouldAbort = () => cancelled;
            const dynamic = !!writeList && !(opts && opts.only);
            batchTried = dynamic ? new Set(queue.map((i) => i.id)) : null;
            const run = { total: queue.length, finished: 0, active: 0, verified: 0, started: 0, manual: 0, failed: 0, notice: '' };

            const renderRun = () => {
                notices.set('run', '⏳', `Downloading ${run.finished}/${run.total}` +
                    (run.notice ? ` · ${run.notice}` : ''), COLORS.working);
            };

            const worker = async (item) => {
                if (dynamic && !item.selected) { run.finished++; return; } // unchecked while it waited its turn
                run.active++;
                item.cancelFlag = false;
                item.aborts = [];
                item.lastBytes = 0;
                item.abort = () => {
                    item.cancelFlag = true;
                    item.aborts.forEach((f) => { try { f(); } catch (e) { /* ignore */ } });
                };
                setItemState(item, 'waiting');
                renderRun();

                const firstProvider = getEnabledProviders()[0];
                const ctx = {
                    shouldAbort: () => cancelled || item.cancelFlag,
                    activeTab: single,
                    only: opts && opts.only,
                    // A page that has to be opened can't be tracked or verified: only do that
                    // automatically when asked to (or when it's a single mod you clicked).
                    allowTab: single || flags.autoOpenTabs,
                    onRetry: (r) => {
                        item.progEl.textContent = '↻' + (r.attempt + 1);
                        item.progEl.title = `${r.error.message} - retrying in ${Math.round(r.delayMs / 1000)}s`;
                        run.notice = `retrying "${item.title}" in ${Math.round(r.delayMs / 1000)}s (${r.error.message})`;
                        renderRun();
                    },
                    onProvider: (p) => {
                        if (firstProvider && p.id !== firstProvider.id) {
                            run.notice = `"${item.title}": trying ${p.name}`;
                            renderRun();
                        }
                    },
                    onProviderResult: (p, status, message) => { if (status === 'missing') applyProviderResult(item, p.id, status, message); },
                    onPhase: (phase) => {
                        if (phase === 'downloading') {
                            setItemState(item, 'downloading', 'Downloading...');
                        } else if (phase === 'tab') {
                            setItemState(item, 'waiting',
                                'Waiting for the page to close (finish the download there). Click to stop waiting.');
                            run.notice = `waiting for the page of "${item.title}" to close`;
                            renderRun();
                        }
                    },
                    onProgress: (pct) => paintProgress(item, pct),
                    registerAbort: (fn) => { activeAborts.add(fn); item.aborts.push(fn); },
                    registerRelease: (fn) => { item.release = fn; }
                };

                try {
                    const result = await downloadWithProviders(item, ctx);
                    const via = PROVIDERS[result.provider] ? PROVIDERS[result.provider].name : '';
                    if (result.kind === 'verified') {
                        recordDownload(item.id, item.title, result.file, 'download', result.provider, item.lastBytes);
                        history = getHistory();
                        setItemState(item, 'complete', `Download finished via ${via}: ${result.file}. Click to mark as not downloaded.`);
                        setSelected(item, false, 'already downloaded');
                        run.verified++;
                    } else {
                        setItemState(item, 'pending', startedTip(result, via)); // can't be verified: ready again
                        run.started++;
                    }
                    run.notice = '';
                } catch (e) {
                    if (e && e.cancelled) {
                        setItemState(item, 'pending');
                    } else if (e && e.manual) {
                        setItemState(item, 'manual', e.message);
                        run.manual++;
                    } else {
                        setItemState(item, 'error', e.message);
                        run.failed++;
                    }
                } finally {
                    item.release = null;
                    item.abort = null;
                    await syncPartial(item);
                    run.active--;
                    run.finished++;
                    renderRun();
                }
            };

            const batchCfg = {
                concurrency: sched.concurrency,
                batchSize: sched.batchSize,
                pauseMs: sched.batchPause * 1000,
                shouldStop: shouldAbort,
                onPause: (s) => { run.notice = `pausing ${s}s between batches`; renderRun(); }
            };
            await runBatches(queue, batchCfg, worker);

            // "Download all" is only done once every checked mod that can be downloaded has been:
            // mods checked back in (or whose status was cleared) meanwhile are picked up too.
            while (dynamic && !cancelled) {
                const more = items.filter((i) => i.selected && i.avail === 'ok' && !batchTried.has(i.id) &&
                    i.state !== 'waiting' && i.state !== 'downloading');
                if (!more.length) break;
                more.forEach((i) => { batchTried.add(i.id); if (i.state !== 'pending') setItemState(i, 'pending'); });
                run.total += more.length;
                renderRun();
                await runBatches(more, batchCfg, worker);
            }
            batchTried = null;
            closePageWindow(); // the reused window isn't needed any more

            activeAborts.clear();
            items.forEach((i) => {
                if (i.state === 'downloading' || i.state === 'waiting') setItemState(i, 'pending');
            });

            const parts = [];
            if (run.verified) parts.push(`${run.verified} downloaded and finished`);
            if (run.started) parts.push(`${run.started} sent to the browser or opened (can't be verified; hover ${'•'} for details)`);
            if (run.manual) parts.push(`${run.manual} need a manual download (🖱 - use the ⬇ button on the row)`);
            if (run.failed) parts.push(`${run.failed} failed (hover ❌ for the reason)`);
            const msg = `Done: ${parts.join(', ') || 'nothing downloaded'}.${cancelled ? ' Cancelled.' : ''}${listNote}`;
            const warn = run.failed || run.started || run.manual;
            notices.clear('run');
            notices.set('done', warn ? '⚠' : '✅', msg, warn ? COLORS.working : COLORS.ok, warn ? 20000 : 10000);

            setBusy(false);
            refreshSummary();
        }

        // ----- wiring -----

        function setListOpen(value, byUser) {
            listOpen = value;
            if (byUser) listTouched = true;
            updateRootVisibility();
            maybeCheckRest();
        }

        toggleBtn.onclick = () => {
            blockOpen = !blockOpen;
            block.style.display = blockOpen ? 'block' : 'none';
            updateRootVisibility();
            if (blockOpen) {
                banner.runSilent(); // may clear a human check without bothering you
                maybeCheckRest();
            }
        };
        listToggle.onclick = () => setListOpen(!listOpen, true);
        gearBtn.onclick = () => {
            configOpen = !configOpen;
            updateRootVisibility();
        };
        toggleSelBtn.onclick = () => {
            const pool = items.filter((i) => i.avail !== 'missing' && i.avail !== 'error');
            const allSelected = pool.length > 0 && pool.every((i) => i.selected);
            pool.forEach((i) => {
                if (allSelected && i.selected) setSelected(i, false, 'unchecked');
                else if (!allSelected && !i.selected) setSelected(i, true);
            });
        };
        recheckBtn.onclick = () => {
            if (busy) return;
            clearAvail(items.map((i) => i.id));
            items.forEach((i) => { i.availBy = {}; clearStatus(i); setAvail(i, 'unknown'); });
            whenIdle(() => runAvailabilityCheck(items.slice()));
        };
        copyBtn.onclick = async () => {
            const pool = selectedItems().filter((i) => i.avail === 'ok');
            if (!pool.length) { notifier.error('No selected mod has a mirror page to copy.'); return; }
            const links = pool.map((i) => mirrorPageFor(i) || i.url);
            try {
                await copyText(links.join('\n'));
                notifier.copy(`Copied ${links.length} mirror page link${links.length === 1 ? '' : 's'}`);
            } catch (e) {
                notifier.error('Could not copy to the clipboard.');
            }
        };
        forgetBtn.onclick = () => {
            clearHistory();
            history = {};
            items.forEach((i) => {
                if (i.state === 'complete') {
                    setItemState(i, 'pending');
                    if (i.avail !== 'missing' && i.avail !== 'error') setSelected(i, true);
                }
            });
            refreshSummary();
            notices.set('done', '🗑', 'Download history cleared.', COLORS.info, 4000);
        };
        [concField, batchField, pauseField].forEach((f) => {
            f.input.onchange = () => saveSettings(readSchedule());
        });

        bundleBtn.onclick = () => downloadBundle();
        downloadBtn.onclick = () => processItems(selectedItems(), true);
        retryBtn.onclick = () => processItems(selectedItems().filter((i) => i.state === 'error'), false);
        cancelBtn.onclick = () => {
            cancelled = true;
            activeAborts.forEach((fn) => fn());
            activeAborts.clear();
            notices.set('run', '⏹', 'Cancelling...', COLORS.working);
        };

        refreshSummary();
        insertAboveContent(root);
        startup();
    }

    // ---------------------------------------------------------------
    // Init
    // ---------------------------------------------------------------

    // On a mirror site: only the bridge runs
    if (BRIDGE_HOSTS.includes(location.hostname)) {
        startBridgeWorker();
        return;
    }

    // Test hook: lets a test harness reach the internals without building any UI.
    if (window.__MIRROR_TEST__) {
        window.__MIRROR_TEST__.api = {
            normTitle, titleScore, titleSearchQueries, rankByTitle, steamIdsIn, findDownloadHref,
            parseSkymodsSearch, parseSkymodsPage, skymodsLocate, skymodsBases, checkItemAvailability, checkBundle,
            ggnetRequest, modsbaseLink, extractModsbaseLink, looksLikeChallenge, verifier, PROVIDERS,
            skymodsInfo, getAppId, browserHeaders, runVerify, loadSettings, siteRequest,
            bufferedDownload, partialGet, partialList, partialDelete, attemptDownload
        };
        return;
    }

    // Tells the windows this script opens that a Steam page still wants them (they close themselves otherwise)
    const clientBeat = () => { try { GM_setValue('mirror:client', Date.now()); } catch (e) { /* ignore */ } };
    clientBeat();
    setInterval(clientBeat, 5000);

    function init() {
        if (isCollectionPage()) {
            createCollectionUI();
            return;
        }
        const workshopId = getWorkshopId();
        if (workshopId) createSingleItemUI(workshopId);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
