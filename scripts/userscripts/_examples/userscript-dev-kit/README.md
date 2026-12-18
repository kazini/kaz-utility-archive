# Userscript dev kit

Test tools and notes from building the *Steam Workshop Mirror Downloader* userscript, rewritten to be useful for any
Tampermonkey / Violentmonkey project.

- `NOTES.md` - what was learned: APIs, quirks, patterns, with the reasoning.
- `harness/gm-harness.js` - reusable Node harness (jsdom + fake IndexedDB + GM_* fakes). `boot()` runs a userscript
  against HTML you give it and a `route()` function that fakes the network.
- `examples/` - the real tests written for the downloader (they need the script next to them; see `sample/`),
  plus `00-minimal-example.js`, which runs standalone.
- `snippets/` - copy-paste pieces: bridge worker + cookie sharing, check popups, verifier/banner, buffered resumable download, OPFS writer, parallel ranged download, status button, deadlines/idle-runs, settings defaults, Cloudflare detection, notice line.
- `sample/` - the finished userscript, as a worked example of everything in the notes.

Setup: `npm i jsdom fake-indexeddb`, then `node examples/00-minimal-example.js`.
To run the downloader tests: copy `sample/steam-workshop-mirror-downloader.user.js` to the folder the tests run
from (they read it from the current directory), then `node examples/test3.js` etc.

What can NOT be tested this way: real Cloudflare/captcha flows, real browser download behaviour, real OPFS,
cross-origin CSP/framing, Tampermonkey's own permission prompts. Test those by hand in a browser.

Start with `NOTES.md` section 9 (index of techniques) and sections 10-13 (human-check UX, Cloudflare reality, testing recipes, working agreements).
`sh run-all.sh` runs the whole example suite against `sample/`.
