// SNIPPET: Verification state (blocked/dismissed) feeding a banner with Check again / Dismiss
// Extracted from sample/steam-workshop-mirror-downloader.user.js (lines 552-590 when written; search for the function names if they moved).
// Uses helpers defined elsewhere in the sample (el, makeError, hostOf, gmRequest, CONFIG, ...).
// The banner UI is createVerifyBanner in the sample.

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
