# Userscript development notes

Learned while building a multi-source downloader userscript (Tampermonkey). Grouped by topic; each item says *why*.

## 1. Platform facts
- **`@connect` is a whitelist for `GM_xmlhttpRequest`.** Every host you request (including redirect targets and
  presigned S3/CDN links) must be listed, or Tampermonkey prompts/blocks. Add them as you discover them.
- **`GM_xmlhttpRequest` sends the browser's cookies** (so a human check passed in a tab counts) unless
  `anonymous: true`. Use `anonymous` for signed URLs. `responseType: 'arraybuffer'` + `Range` headers work.
- **`GM_download`** may be disabled in the manager's settings or fail on some links ("not_enabled",
  "not_succeeded"); detect it, remember it's unusable, and fall back. It can't tell you reliably what happened to
  a file handed over elsewhere.
- **Userscripts can't create folders or read the disk.** `<a download>` goes to the browser's default folder.
  Anything "organize into folders" needs a different design (e.g. a zip, or a manifest/modlist file).
- **A download handed to the browser can't be verified.** Model it honestly: "sent", not "done". Only count a
  download as complete when you saw the bytes yourself (ranged/buffered download) or the manager confirmed it.
- **Native hand-off** (hidden `<a href download>` click) lets download managers take over, but a link that isn't a
  certain attachment (`response-content-disposition=attachment`, `Content-Disposition: attachment`, archive
  content-type) may navigate away from the page - probe first.
- **`GM_openInTab`** returns an object with `.closed` / `.close()` -> poll `.closed` to know when the person
  finished in that tab. Popups from `window.open` are blocked unless from a user gesture.
- Metadata that matters for updates: `@version` (bump every release), `@updateURL`/`@downloadURL` (a raw gist URL
  without a revision hash always serves the latest; the file name must end in `.user.js`), `@homepageURL`.
- `@grant` only what you use; granting any GM_* switches the script into the sandbox (use `unsafeWindow` for page
  globals).

## 2. Network patterns
- **Backoff**: exponential with jitter, honour `Retry-After`, share one gate per host so parallel items slow down
  together (sharedBackoff). Distinguish retryable (network, 429, 5xx) from permanent (404, 403 after refresh).
- **Concurrency + batches + pause** as user settings; default small.
- **Ask all providers in parallel, pick by priority**, but only call an item "complete" when every provider has a
  definite answer (ok/missing); retry error/blocked answers later (10 s / 30 s / 60 s).
- **Cache only definite answers** (ok/missing) with a timestamp; never cache errors.
- **Cloudflare managed challenge**: header `cf-mitigated: challenge` (see `snippets/cloudflare-detect.js`).
  Browser-like headers first, human check in a popup/tab second, iframe only if the site permits framing
  (`frame-ancestors`/`X-Frame-Options` forbid it on many). `cf_clearance` is UA-bound.
- **Parallel Range downloads** (see `snippets/parallel-ranged-download.js`): first part alone to learn size/range
  support; validate `Content-Range` start; fixed-size parts keyed by index so resume = "which indices are stored";
  adaptive concurrency; cancel = abort all in-flight requests; retry per part, keep stored parts on failure.
- **Short-lived signed links** (seconds): start the download immediately, skip HEAD probes ("assumeFile").
- **File-host flows** (XFileSharing style): GET page -> wait the countdown (`#countdown[data-total]` + 1 s margin)
  -> POST the hidden form fields -> parse the result page for the direct link. Captcha/password -> stop and open
  the page for the person instead of guessing.
- **Finding things on search sites**: search by a stable ID (Steam workshop ID) rather than titles; take the result
  card whose link contains the exact ID. Title matching is only a fallback.

## 3. Storage patterns
- `GM_setValue` is fine for settings/history/caches (small JSON). Merge into the stored object so separate UI
  parts don't overwrite each other.
- **IndexedDB** for chunks; **OPFS** for large streaming writes (see `snippets/opfs-writer.js`).
- Cap + eviction: oldest stored download is cleared first, never the active one; completed entries are deleted
  later (the browser may still be reading the Blob). Refresh the age timer whenever a new part arrives.

## 4. UI patterns inside someone else's page
- Insert before a stable anchor (`#sharedfiles_content_ctn`), hide your whole block until a source confirms it's
  useful ("hide until found").
- Inline styles + tiny helper `el(tag, css, text)`; inject one `<style>` for keyframes (flashing = opacity
  `steps(1,end)` animation, 2 s cycle).
- Don't let state change layout: fixed line height, reserved width for status text, `display:none` vs
  `visibility` (a visible child inside a hidden parent stays visible).
- One status model, few states, each with an icon; the primary button doubles as the status: arrow -> hourglass ->
  flashing arrow -> floppy; clicking an active one cancels, any other clears. Keep partial progress visible
  (percentage in the badge column, yellow resume button).
- Align expandable detail under the column that opened it by measuring `getBoundingClientRect()` differences
  (and re-measure on show/resize).
- Settings changes broadcast with a custom event (`document.dispatchEvent(new Event('x-settings'))`) so all
  already-built rows update live.
- Batch runners that must finish "when everything checked is done": loop, re-reading the live selection after each
  pass; remember attempted ids; clearing a status or re-checking a box removes the id from the attempted set.

## 5. Testing (see harness/)
- jsdom + a fake `GM_*` layer tests almost all logic and UI structure fast. `route(req)` fakes the network, with
  `delay` for in-flight states and `error` for failures.
- `fake-indexeddb` gives IndexedDB. It can't structured-clone jsdom Blobs (stores `{}`) - keep a test switch that
  stores ArrayBuffers instead. OPFS: fake a directory/file-handle object with `getFileHandle`, `createWritable`
  (`seek/write/close`), `getFile`, `removeEntry`.
- Expose internals through a test hook only when you need unit-level access (`window.__TEST__ = {...}`), but keep
  UI tests on the real entry point; a hook that returns early skips the UI.
- Timing tests: make parts tiny (bytes) and the fake network slow (hundreds of ms) so "waiting"/"downloading"
  states are observable; assert synchronous effects right after `click()` (state changes before the first await).
- Test in this order for UI work: structure (child order/indices), state transitions, then timing-heavy flows.
- Not testable here: real Cloudflare, captchas, real browser download UX, real OPFS, CSP framing, Tampermonkey
  prompts. Say so in your hand-off notes and test those by hand.

## 6. Process lessons
- Implement every item the person lists, then say plainly what you could not do or could not test.
- Do visual/simple work first, storage/protocol changes last; run the whole test suite after each stage.
- Keep a patch script per stage (python string replace with `assert count == 1`) - it fails loudly when the file
  doesn't match what you expect, instead of silently editing the wrong spot.
- Keep user-facing config defaults in one `CONFIG` object at the top of the script, with a comment per option.

## 7. Cookies, human checks and the "bridge" pattern (important)
- A page you can't script (other origin) can't be read from `window.open` handles: same-origin policy, and
  `cf_clearance` is HttpOnly anyway, so `document.cookie` can't see it even on that site.
- `GM_xmlhttpRequest` goes through the userscript manager, not the page. Whether it carries a cookie you just
  earned in a tab depends on the browser/manager (cookie partitioning, container tabs, manager version,
  `anonymous`). When it doesn't, you can't fix it from the requesting side.
- **Bridge**: `@match` the other site too, and run a tiny worker there. Requests made with `fetch()` from inside
  that page are first-party: the site's cookies and passed checks apply automatically. Talk to it from the main
  page with `GM_setValue('job:<host>', {...})` + `GM_addValueChangeListener` (results in `res:<id>`), a heartbeat
  key (`alive:<host>` = Date.now() every 2 s, treated as dead after ~6 s), one job at a time per host, and
  `@noframes`. Needs `@grant GM_addValueChangeListener GM_removeValueChangeListener GM_deleteValue`.
  Only `Accept`/`Content-Type` headers can be set from fetch(); keep the bridge tab open while it's needed.
- Test it with two jsdom windows sharing one fake value store (see examples/test8.js).

## 8. Bugs worth remembering (all found the hard way)
- **Coalesce shared probes.** A "which mirror is up?" probe run by N parallel workers before the first answer is
  cached becomes N simultaneous requests - exactly the burst that makes bot protection react. Keep the in-flight
  promise and let everyone await it.
- **Never drop a trigger because a job is "still running".** `if (checking) return;` plus a stuck job = a recheck
  that silently does nothing forever. Use "run when idle" (ask the job to stop, poll, give up after a limit) and put
  a hard deadline (`Promise.race`) on every unit of work so one hung request can't hold a pool slot.
- **Cap the cost of optional helpers.** A cookie lookup (`GM_cookie.list`) whose callback never fires added seconds
  to every request; cache per host, short timeout, and stop asking after the first miss.
- **Cross-tab coordination** through the shared value store: a lock key with `{owner, t}` refreshed while working
  (others wait or reuse), a heartbeat key per helper window, and a "client alive" heartbeat so helper windows close
  themselves when the page that wanted them is gone (allow minutes: background tabs throttle timers).
- Helper UI (notes inside windows you opened) should only appear where the script opened the window - name the window
  (`window.open(url, 'mirror_bridge_host')`) and check `window.name`, not just the URL.

## 9. Index of reusable techniques (where to look in `sample/` and `snippets/`)
| Technique | What it solves | Look at |
|---|---|---|
| Bridge worker | Use a site's cookies / passed human check from another page's script | `snippets/bridge-worker-and-requests.js`, tests: `examples/test8.js` |
| Check popups | Open a tiny quiet window first; if the check doesn't pass by itself, reopen a centered 420x560 one; reuse windows by name; close when no longer needed | `snippets/check-window-and-verify.js` |
| Verifier + banner | Remember which hosts are blocked, show "Check again"/"Dismiss", poll until the bridge works; Dismiss = degrade to "open the page for me" without storing anything | `snippets/verifier-and-banner.js`, `examples/test7.js` |
| Serialized per-host requests | One request at a time per host (promise chain) so bot protection doesn't see bursts; coalesced probes | `siteRequest`, `hostChains`, `skymodsBaseProbe` |
| Resumable buffered download | Range parts, OPFS streaming writer (IDB Blob fallback), checkpointing, size cap with oldest-first eviction, expiry, resume button | `snippets/buffered-download.js`, `opfs-writer.js`, `examples/test4.js`, `test5.js` |
| Parallel/adaptive parts | Hill-climbing concurrency for ranged downloads (off by default: it did not help in practice) | `snippets/parallel-ranged-download.js` |
| Browser hand-off download | Hidden `<a download>` when the link is certainly an attachment, so the browser / download managers take over (completion can't be verified: state stays "pending" + tip) | `downloadMethod` in the sample |
| Deadlines and idle-runs | `withDeadline` on every unit of work; `whenIdle` instead of `if (busy) return` | `snippets/deadline-and-idle.js` |
| Status-in-button | One state machine (`pending/waiting/downloading/complete/error/manual`) painted into a single button: icon + tooltip + flash only on the inner span | `snippets/status-button.js`, `examples/test6.js` |
| Notice line | A one-line `| emoji text` status area that never shifts layout (fixed height / reserved width) | `snippets/notice-line.js` |
| Collapsible panel injected into a host page | Panel above an existing element, header toggle, boxed settings pane, live settings event | `createPanel`-style code in the sample, `examples/test3.js` |
| Provider abstraction | Ordered providers, per-provider enable flags, availability cache, `tryProviders` fallthrough, per-provider `fallbackPage` | `loadProviderPrefs`, `tryProviders` |
| Batch with a dynamic queue | "Download all" keeps picking up items checked back in during the run (`batchTried` set), Cancel replaces the start button while running | `examples/test6.js` |
| Self-updating userscript | `@updateURL/@downloadURL` pointing at a raw gist, `.user.js` naming | header of the sample |

## 10. Human-check window UX rules (learned from the user's feedback)
- Preferred order: popup (never a tab unless popups are blocked) -> quiet (tiny, corner, blurred) first -> if the check
  doesn't pass by itself within ~12 s, close it and open a visible, **centered** window and tell the user.
- Scroll the challenge widget to the middle of the window (the worker looks for
  `iframe[src*="challenges.cloudflare.com"], .cf-turnstile, #challenge-stage`), so the click target is where the eyes are.
- Open `siteRoot(url)`, not the specific page, and reuse the same named window (`mirror_bridge_<host>`) for
  later needs. If a bridge for that host is already alive, open nothing.
- Close the window as soon as the cookie works or the job is done; otherwise let it idle-close (90 s). Also let it
  close itself when the requesting page stopped sending a `client` heartbeat (~180 s; background timers are throttled).
- A note inside the window ("check passed, you can minimize/close") only in windows the script named itself.
- Browsers close a window that ends in a file download; you cannot prevent it. Plan for the next page to reopen it.
- One code path (`openCheckWindow`) must size every window the script opens (including "open link" buttons);
  differences should be arguments (`active`, `name`), never separate code.
- Always give a "Dismiss" that switches the feature to "open the page for me" for the rest of the visit, without
  hiding the rest of the UI (components stay visible when something was dismissed).

## 11. Cloudflare reality check (what is and isn't controllable)
- A script cannot solve a managed challenge. It can (a) avoid triggering it (serial requests, no probe bursts,
  realistic headers, reuse cookies), (b) get the human to pass it once, (c) reuse the result via the bridge.
- `cf_clearance` is bound to the user agent (and sometimes IP / partition); `GM_xmlhttpRequest` may or may not send it.
  Try `GM_cookie.list` + the request's `cookie` option; if it's still blocked, use the bridge.
- Detection: status 403/429/503 with `cf-mitigated: challenge` or a body containing `Just a moment` /
  `challenges.cloudflare.com` (`snippets/cloudflare-detect.js`).
- Whether a site challenges is decided per request and per moment; "it worked before" is not evidence that the
  code is wrong now.

## 12. Testing recipes
- `harness/gm-harness.js` boots a script in jsdom with fake `GM_*`, fake IndexedDB, a `route()` network fake, and a
  shared value store (so two windows can talk, as in test8).
- The script exposes a test hook: if `window.__MIRROR_TEST__` is set it returns early with an `api` object of
  internals (good for unit tests); tests that need the full UI use other hooks (e.g. `window.__MIRROR_CHUNK_BYTES`
  to make parts tiny). Add equivalent hooks in new scripts from day one.
- Timers: periodic `setInterval`s keep node alive; end tests with `process.exit`. Heartbeat intervals of a closed
  fake tab must be stopped, or later cases see a "live" bridge.
- jsdom lacks `window.open`, layout, `scrollIntoView` unless stubbed: stub and assert on calls.
- fake-indexeddb structured-clones jsdom `Blob` as `{}`: store ArrayBuffers/Uint8Arrays in tests or stub.
- Run the whole suite after each stage (`run-all.sh`). Update layout tests deliberately when the UI order changes.
- Never trust tests for: real Cloudflare, popup size/position/blur, real downloads, OPFS, Tampermonkey prompts.
  Say so in the hand-off message.

## 13. Working agreements with this user (carry them to new projects)
- Implement every listed item; report honestly what could not be built or verified.
- After each round: `node --check`, send the file FIRST, then run tests.
- Visual/simple work first, storage/protocol work last. Keep a patch script per stage with `assert count == 1`;
  when slicing with `s.index(marker)` pass the start index (`s.index(marker, a)`) or an earlier duplicate corrupts the file.
- Use one shared function for anything that must look/behave the same in single and list modes; check both.
