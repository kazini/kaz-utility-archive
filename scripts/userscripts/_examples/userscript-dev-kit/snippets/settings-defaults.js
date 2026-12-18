// SNIPPET: Provider prefs / settings with defaults in one place
// Extracted from sample/steam-workshop-mirror-downloader.user.js (lines 1503-1518 when written; search for the function names if they moved).
// Uses helpers defined elsewhere in the sample (el, makeError, hostOf, gmRequest, CONFIG, ...).
// Pattern: defaults in code, user overrides in GM_setValue, UI reacts to a 'mirror-settings' CustomEvent.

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
