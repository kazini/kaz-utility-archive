// Bridge: the main page's requests to a blocked site go through a tab open on that site.
require('fake-indexeddb/auto');
const { JSDOM } = require('jsdom'); const fs = require('fs');
const src = fs.readFileSync('steam-workshop-mirror-downloader.user.js', 'utf8');
let bad = 0; const chk = (c, m) => { if (!c) { bad++; console.log('FAIL', m); } };
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const store = {}; const listeners = [];
function win(url, html, extra) {
  const dom = new JSDOM(html || '<html><body></body></html>', { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window; w.indexedDB = indexedDB; w.IDBKeyRange = IDBKeyRange;
  w.GM_getValue = (k, d) => (k in store ? store[k] : d);
  w.GM_setValue = (k, v) => { const old = store[k]; store[k] = v; listeners.filter(l => l.name === k).forEach(l => setTimeout(() => l.fn(k, old, v, l.owner !== w), 0)); };
  w.GM_deleteValue = (k) => { delete store[k]; };
  w.GM_addValueChangeListener = (name, fn) => { const l = { name, fn, owner: w }; listeners.push(l); return l; };
  w.GM_removeValueChangeListener = (l) => { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); };
  w.GM_openInTab = () => ({ closed: false, close() {} });
  w.navigator.clipboard = { writeText: async () => {} };
  Object.assign(w, extra || {});
  return w;
}
(async () => {
  // the tab on the mirror site: its own fetch works (it is the real page)
  const tab = win('https://beta.skymods.io/search?q=91', '<html><head><title>SkyMods</title></head><body></body></html>', {
    name: 'mirror_bridge_beta.skymods.io',
    fetch: async (url) => ({ status: 200, url, text: async () => '<html><body>from the page: ' + url + '</body></html>', headers: { forEach: (f) => f('content-type', 'text/html') } })
  });
  tab.eval(src);
  await wait(100);
  chk(Date.now() - store['bridge:alive:beta.skymods.io'] < 3000, 'bridge tab reports it is alive');
  chk(/check passed/.test(tab.document.body.textContent), 'bridge tab shows its note');

  // the main page: direct requests to the site are challenged
  const main = win('https://steamcommunity.com/sharedfiles/filedetails/?id=91', '<html><body><div id="sharedfiles_content_ctn"></div><div class="workshopItemTitle">M</div></body></html>', {
    __MIRROR_TEST__: {},
    GM_xmlhttpRequest: (o) => { setTimeout(() => o.onload({ status: 403, responseHeaders: 'cf-mitigated: challenge', responseText: '<title>Just a moment...</title>', finalUrl: o.url }), 0); return { abort() {} }; }
  });
  main.eval(src);
  const r = await main.__MIRROR_TEST__.api.PROVIDERS.skymods && (async () => {
    // use the real request path through the exported helpers
    return main.__MIRROR_TEST__.api.runVerify ? 'api' : 'noapi';
  })();
  // siteRequest isn't exported: drive it through skymodsLocate-like helper
  const out = await main.__MIRROR_TEST__.api.siteRequest({ method: 'GET', url: 'https://beta.skymods.io/search?q=91' }, 'https://beta.skymods.io/search?q=91');
  chk(out && /from the page: https:\/\/beta\.skymods\.io\/search\?q=91/.test(out.responseText), 'request answered through the open tab: ' + (out && out.responseText));
  // a window the person opened themselves (not named by the script) shows no note; neither does modsbase
  const own = win('https://beta.skymods.io/', '<html><head><title>S</title></head><body></body></html>', { fetch: async () => ({}) });
  own.eval(src); await wait(100);
  chk(!/check passed/.test(own.document.body.textContent), 'no note in a window the person opened');
  own.close();
  const mb = win('https://modsbase.com/', '<html><head><title>M</title></head><body></body></html>', { name: 'mirror_bridge_modsbase.com', fetch: async () => ({}) });
  mb.eval(src); await wait(100);
  chk(!/check passed/.test(mb.document.body.textContent), 'no note on modsbase');
  mb.close();
  // one base probe for many simultaneous callers
  let probes = 0;
  const m3 = win('https://steamcommunity.com/sharedfiles/filedetails/?id=94', '<html><body></body></html>', { __MIRROR_TEST__: {}, GM_xmlhttpRequest: (o) => { probes++; setTimeout(() => o.onload({ status: 200, responseText: 'skymods', responseHeaders: '', finalUrl: o.url }), 50); return { abort() {} }; } });
  m3.eval(src);
  await Promise.all([1, 2, 3, 4, 5].map(() => m3.__MIRROR_TEST__.api.skymodsBases()));
  chk(probes === 1, 'one probe for simultaneous callers: ' + probes);
  // when the tab is gone, the challenge shows again
  store['bridge:alive:beta.skymods.io'] = 0;
  let err = null; try { await main.__MIRROR_TEST__.api.siteRequest({ method: 'GET', url: 'https://beta.skymods.io/search?q=91' }); } catch (e) { err = e; }
  chk(err && err.needsVerify, 'without the tab the human check is reported');

  tab.close(); store['bridge:alive:beta.skymods.io'] = 0; listeners.length = 0;
  // requests to one site go one at a time
  let inF = 0, maxF = 0;
  const m4 = win('https://steamcommunity.com/sharedfiles/filedetails/?id=95', '<html><body></body></html>', { __MIRROR_TEST__: {}, GM_xmlhttpRequest: (o) => { inF++; maxF = Math.max(maxF, inF); setTimeout(() => { inF--; o.onload({ status: 200, responseText: 'x', responseHeaders: '', finalUrl: o.url }); }, 30); return { abort() {} }; } });
  m4.eval(src);
  await Promise.all([1, 2, 3, 4].map((i) => m4.__MIRROR_TEST__.api.siteRequest({ method: 'GET', url: 'https://beta.skymods.io/search?q=' + i })));
  chk(maxF === 1, 'site requests are one at a time: ' + maxF);
  // the check page: the box to click is scrolled into the middle
  let scrolled = 0;
  const chal = win('https://beta.skymods.io/', '<html><head><title>Just a moment...</title></head><body><div class="cf-turnstile"></div></body></html>', { name: 'mirror_bridge_beta.skymods.io', fetch: async () => ({}) });
  chal.Element.prototype.scrollIntoView = function () { scrolled++; };
  chal.eval(src); await wait(100);
  chk(scrolled === 1, 'challenge box centered once: ' + scrolled);
  chal.close();
  // single page: after Dismiss the Mirror Downloads box stays
  const page = win('https://steamcommunity.com/sharedfiles/filedetails/?id=92', '<html><body><div id="sharedfiles_content_ctn"></div><div class="workshopItemTitle">M</div></body></html>', {
    GM_xmlhttpRequest: (o) => { const blocked = /skymods|modsbase/.test(o.url); setTimeout(() => o.onload(blocked ? { status: 403, responseHeaders: 'cf-mitigated: challenge', responseText: '<title>Just a moment...</title>', finalUrl: o.url } : { status: 200, responseText: '{"error":"nope"}', responseHeaders: '', finalUrl: o.url }), 0); return { abort() {} }; }
  });
  page.eval(src); await wait(3500);
  const root = page.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  chk(root && root.style.display !== 'none', 'single: box shown while the check is pending');
  root.children[0].children[0].click(); await wait(100);
  const dis = Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Dismiss');
  chk(dis, 'single: Dismiss offered');
  dis.click(); await wait(4000);
  chk(root.style.display !== 'none', 'single: box still there after Dismiss');

  // cookie hand-over: the tab publishes the clearance cookie, then plain requests work without the tab
  store['bridge:alive:beta.skymods.io'] = 0; listeners.length = 0;
  const tab2 = win('https://beta.skymods.io/', '<html><head><title>SkyMods</title></head><body></body></html>', {
    GM_cookie: { list: (d, cb) => cb([{ name: 'cf_clearance', value: 'abc123' }, { name: 'other', value: 'x' }]) },
    fetch: async () => ({ status: 200, url: '', text: async () => '', headers: { forEach() {} } })
  });
  tab2.eval(src); await wait(200);
  chk(store['bridge:cookie:beta.skymods.io'] && store['bridge:cookie:beta.skymods.io'].cookie === 'cf_clearance=abc123', 'tab published only the clearance cookie: ' + JSON.stringify(store['bridge:cookie:beta.skymods.io']));
  tab2.close(); store['bridge:alive:beta.skymods.io'] = 0;
  let seenCookie = '';
  const main2 = win('https://steamcommunity.com/sharedfiles/filedetails/?id=93', '<html><body></body></html>', {
    __MIRROR_TEST__: {},
    GM_xmlhttpRequest: (o) => { seenCookie = o.cookie || ''; setTimeout(() => o.onload(o.cookie ? { status: 200, responseText: 'fine', responseHeaders: '', finalUrl: o.url } : { status: 403, responseHeaders: 'cf-mitigated: challenge', responseText: '<title>Just a moment...</title>', finalUrl: o.url }), 0); return { abort() {} }; }
  });
  main2.eval(src);
  const o2 = await main2.__MIRROR_TEST__.api.siteRequest({ method: 'GET', url: 'https://beta.skymods.io/search?q=93' });
  chk(o2.responseText === 'fine' && seenCookie === 'cf_clearance=abc123', 'main page sends the handed-over cookie: ' + seenCookie);
  console.log(bad ? 'FAILED ' + bad : 'bridge ok'); process.exit(bad ? 1 : 0);
})();
