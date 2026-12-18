// Generic harness for testing a Tampermonkey/Violentmonkey userscript in Node with jsdom.
//   npm i jsdom fake-indexeddb
//   const { boot } = require('./gm-harness');
//   const t = boot({ script: 'my.user.js', html: '<body>..</body>', url: 'https://example.com/x',
//                    route: (req) => ({ status: 200, responseText: '...' }), store: { settings: {} } });
//   await t.wait(500); t.window.document.querySelector(...).click();
//
// What it fakes: GM_getValue/GM_setValue (plain object), GM_xmlhttpRequest (your `route` function decides the
// answer; return {delay} to make it slow, {error:true} for onerror), GM_download, GM_openInTab, GM_setClipboard,
// GM_addStyle, navigator.clipboard, indexedDB (fake-indexeddb), URL.createObjectURL and <a download> clicks.
require('fake-indexeddb/auto');
const { JSDOM } = require('jsdom');
const fs = require('fs');

function boot(o) {
  const src = o.source || fs.readFileSync(o.script, 'utf8');
  const dom = new JSDOM(o.html || '<html><body></body></html>', {
    url: o.url || 'https://example.com/', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  const store = o.store || {};
  const log = { requests: [], downloads: [], opened: [], clipboard: [], anchors: [] };

  w.indexedDB = indexedDB; w.IDBKeyRange = IDBKeyRange;
  w.GM_getValue = (k, d) => (k in store ? store[k] : d);
  w.GM_setValue = (k, v) => { store[k] = v; };
  w.GM_deleteValue = (k) => { delete store[k]; };
  w.GM_addStyle = (css) => { const s = w.document.createElement('style'); s.textContent = css; w.document.head.appendChild(s); return s; };
  w.GM_openInTab = (u, opt) => { log.opened.push(u); return { closed: false, close() { this.closed = true; } }; };
  w.GM_setClipboard = (t) => { log.clipboard.push(t); };
  w.navigator.clipboard = { writeText: async (t) => { log.clipboard.push(t); } };
  w.GM_download = (d) => {
    log.downloads.push(d);
    setTimeout(() => (o.downloadFails ? d.onerror && d.onerror({ error: 'not_succeeded' }) : d.onload && d.onload()), 0);
    return { abort() {} };
  };
  // <a download> clicks and blob URLs (what "save a Blob" code does)
  w.URL.createObjectURL = (b) => { log.lastBlob = b; return 'blob:test'; };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () { log.anchors.push({ href: this.href, download: this.download }); };

  w.GM_xmlhttpRequest = (d) => {
    log.requests.push(d);
    const r = (o.route ? o.route(d, log) : null) || { status: 200 };
    const timer = setTimeout(() => {
      if (r.error) return d.onerror && d.onerror({});
      const res = Object.assign({ status: 200, responseHeaders: '', responseText: '', finalUrl: d.url }, r);
      if (d.onload) d.onload(res);
    }, r.delay || 0);
    return { abort() { clearTimeout(timer); d.onabort && d.onabort(); } };
  };

  // GM_info + unsafeWindow, as most scripts touch them
  w.GM_info = { script: { name: 'test', version: '0' } };
  w.unsafeWindow = w;
  if (o.before) o.before(w, log);
  w.eval(src);
  return { window: w, log, store, wait: (ms) => new Promise((r) => setTimeout(r, ms)) };
}

// tiny assertion helper that counts failures
function checker() {
  let bad = 0;
  const chk = (cond, msg) => { if (!cond) { bad++; console.log('FAIL', msg); } };
  chk.done = (label) => { console.log(bad ? 'FAILED ' + bad : (label || 'all ok')); process.exit(bad ? 1 : 0); };
  return chk;
}

module.exports = { boot, checker };
