// SNIPPET: withDeadline + whenIdle: never stall, never drop a trigger
// Extracted from sample/steam-workshop-mirror-downloader.user.js (lines 1579-1584 when written; search for the function names if they moved).
// Uses helpers defined elsewhere in the sample (el, makeError, hostOf, gmRequest, CONFIG, ...).
// whenIdle lives inside the collection UI closure (search 'function whenIdle').

    // Never let one check hold up the rest
    function withDeadline(promise, ms, message) {
        let timer;
        const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(makeError(message || 'The check took too long', { retryable: true })), ms); });
        return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
    }
        // Starts `fn` once a running check has stopped (it is asked to; a stuck one is given up on)
        function whenIdle(fn, tries) {
            const n = tries || 0;
            if (!checking) { fn(); return; }
            checkAbort = true;
            if (n > 100) { checking = false; fn(); return; }
            setTimeout(() => whenIdle(fn, n + 1), 300);
        }
