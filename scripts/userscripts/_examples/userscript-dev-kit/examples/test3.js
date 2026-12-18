const { JSDOM } = require('jsdom'); const fs = require('fs');
const src = fs.readFileSync('steam-workshop-mirror-downloader.user.js', 'utf8');
const card = (id, t, h) => `<div><h3><a href="${h}">${t}</a></h3><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}"></a></div>`;
const search = (c) => `<html><head><title>S — Skymods</title></head><body><input name="q">${c}</body></html>`;
const mod = (id, dl) => `<html><head><title>M — Skymods</title></head><body><a href="${dl}" data-umami-event="download">d</a><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}">s</a></body></html>`;
const mbPage = `<html><body><form name="F1"><input type="hidden" name="op" value="download2"><input type="hidden" name="id" value="abc"></form><div id="countdown" data-total="0"></div></body></html>`;
let bad = 0; const chk = (c, m) => { if (!c) { bad++; console.log('FAIL', m); } };
const wait = (ms) => new Promise(r => setTimeout(r, ms));

function boot(pageHtml, url, route, store) {
  const dom = new JSDOM(pageHtml, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window; const reqs = [];
  w.GM_getValue = (k, d) => (store && store[k]) || d; w.GM_setValue = (k, v) => { if (store) store[k] = v; };
  w.GM_openInTab = () => null;
  w.GM_xmlhttpRequest = (o) => { reqs.push(o.url); const r = route(o, reqs); setTimeout(() => o.onload(Object.assign({ status: 200, responseHeaders: '', responseText: '', finalUrl: o.url }, r)), 0); };
  w.navigator.clipboard = { writeText: async (t) => { w.__copied = t; } };
  w.GM_setClipboard = (t) => { w.__copied = t; };
  w.eval(src); return { w, reqs };
}
const okRoute = (o) => {
  if (o.url.startsWith('https://skymods.io')) return { status: 526 };
  const m = o.url.match(/beta\.skymods\.io\/search\?q=(\d+)/);
  if (m) return { responseText: search(card(m[1], 'Mod ' + m[1], '/g/' + m[1])) };
  if (/beta\.skymods\.io\/g\/\d+$/.test(o.url)) return { responseText: mod(o.url.split('/').pop(), 'https://modsbase.com/F' + o.url.split('/').pop() + '/f.zip.html') };
  if (o.url.startsWith('https://modsbase.com')) return { responseText: mbPage };
  if (o.url.includes('ggntw')) return { responseText: JSON.stringify({ download_url: 'https://cdn.ggntw.com/f.zip' }) };
  return { status: 404 };
};
const collPage = `<html><body><div id="sharedfiles_content_ctn"></div>
 <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=11"><div class="workshopItemTitle">A</div></a></div>
 <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=22"><div class="workshopItemTitle">B</div></a></div></body></html>`;

(async () => {
  // ---- collection layout ----
  let { w, reqs } = boot(collPage, 'https://steamcommunity.com/sharedfiles/filedetails/?id=555', okRoute, { settings: { linkAction: 'copy' } });
  await wait(3500);
  const root = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  chk(root.style.display !== 'none', 'root visible');
  const head = root.children[0];
  chk(/^Mirror Downloads/.test(head.children[0].textContent), 'toggle first in header line');
  head.children[0].click(); await wait(100);
  chk(head.children[0].style.background.includes('gradient'), 'toggle turns blue when open');
  const block = root.children[3];
  const lh = block.children[0];
  const lt = lh.children[0].children[0];
  chk(lt.tagName === 'BUTTON' && lt.children.length === 2, 'mod list button has two spans');
  chk(lt.children[0].textContent === '▾ Mod list', 'label ▾ Mod list: ' + lt.children[0].textContent);
  chk(lt.children[1].textContent === '· 2 mods · 2 available', 'summary: ' + lt.children[1].textContent);
  const acts = Array.from(lh.children[1].children).map(b => b.textContent);
  chk(acts[0] === 'Recheck' && acts[1] === 'Copy links' && /^Toggle Select \(2\)$/.test(acts[2]), 'actions order: ' + acts);
  chk(lt.getAttribute('style').includes('display: inline-flex'), 'exact mod list button style');
  const rows = block.children[1].children;
  const r0 = rows[0].children[0];
  const kids = Array.from(r0.children);
  chk(kids.length === 8, 'row has 8 parts: ' + kids.length);
  chk(kids[0].title === 'Download this mod' && kids[0].style.visibility === 'visible', 'download is first');
  chk(kids[2].textContent === '✓', 'availability third');
  chk(kids[5].textContent === '11', 'id after name/progress');
  chk(kids[6].textContent === '🔗' && /mirror site/.test(kids[6].title), 'copy link before checkbox');
  chk(kids[7].type === 'checkbox' && kids[7].style.width === '15px', 'checkbox last and larger');
  chk(kids[6].style.height === '16px', 'copy button slightly smaller');
  kids[6].click(); await wait(100);
  chk(w.__copied === 'https://beta.skymods.io/g/11', 'row copy link copies mirror page: ' + w.__copied);
  // spyglass while checking
  lh.children[1].children[0].click();
  await wait(5);
  chk(/🔍/.test(lt.children[0].textContent), 'spyglass while rechecking: ' + lt.children[0].textContent);
  await wait(2500);
  chk(!/🔍/.test(lt.children[0].textContent), 'spyglass gone afterwards: ' + lt.children[0].textContent);
  chk(!/via /.test(root.textContent), 'no "via" text');

  // ---- partial cache: only GGNetwork cached -> SkyMods still gets checked ----
  const now = Date.now();
  const store = { availability: { 11: { ggnetwork: { s: 'ok', t: now, m: 'https://ggntw.com/' } }, 22: { ggnetwork: { s: 'ok', t: now, m: 'https://ggntw.com/' } } } };
  ({ w, reqs } = boot(collPage, 'https://steamcommunity.com/sharedfiles/filedetails/?id=555', okRoute, store));
  await wait(1800);
  chk(reqs.some(u => /search\?q=11$/.test(u)), 'item with only GGNetwork cached still checks SkyMods: ' + reqs.join(' '));
  const r2 = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  r2.children[0].children[0].click(); await wait(2500);
  chk(reqs.some(u => /search\?q=22$/.test(u)), 'second item checked once list is unfolded');
  chk(copyOfCache(store, '11'), 'skymods answer cached too');

  // ---- single item ----
  ({ w, reqs } = boot(`<html><body><div id="sharedfiles_content_ctn"></div><div class="workshopItemTitle">Solo</div></body></html>`, 'https://steamcommunity.com/sharedfiles/filedetails/?id=33', okRoute, { settings: { linkAction: 'copy' } }));
  await wait(1500);
  const sr = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  const line = sr.children[0];
  chk(sr.style.display !== 'none', 'single visible');
  chk(line.children[1].style.display === 'none' && line.children[4].style.visibility === 'hidden', 'single: cell and gear hidden until Mirror Downloads is clicked');
  chk(line.style.height === '30px', 'single: fixed line height');
  chk(line.children[3].style.width === '34%', 'single: status space is reserved');
  line.children[0].click(); await wait(50);
  chk(line.children[1].style.display !== 'none' && line.children[4].textContent === '⚙' && line.children[4].style.visibility !== 'hidden', 'single: unfolded shows cell and gear');
  const lk = Array.from(line.children);
  chk(/^Mirror Downloads/.test(lk[0].textContent) && lk[1].querySelector('a'), 'single: toggle and cell on one line');
  const cells = Array.from(lk[1].querySelectorAll('button,input,span,a'));
  chk(cells.some(c => c.title === 'Download this mod') && !cells.some(c => c.type === 'checkbox'), 'single cell has row download, no checkbox');
  const cp = cells.find(c => c.textContent === '🔗'); cp.click(); await wait(100);
  chk(w.__copied === 'https://beta.skymods.io/g/33', 'single copy link: ' + w.__copied);

  // ---- link button opens the page by default ----
  ({ w, reqs } = boot(`<html><body><div id="sharedfiles_content_ctn"></div><div class="workshopItemTitle">Solo</div></body></html>`, 'https://steamcommunity.com/sharedfiles/filedetails/?id=34', okRoute, {}));
  const opened = []; w.GM_openInTab = (u) => { opened.push(u); return { close() {} }; };
  await wait(1500);
  const sr3 = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  sr3.children[0].children[0].click(); await wait(50);
  const cp3 = Array.from(sr3.querySelectorAll('button')).find(b => b.textContent === '🔗');
  chk(/^Open/.test(cp3.title), 'default tooltip says open: ' + cp3.title);
  cp3.click(); await wait(50);
  chk(opened[0] === 'https://beta.skymods.io/g/34' && !w.__copied, 'default 🔗 opens the mirror page: ' + opened);
  // merged status button + id link
  const idLink = sr3.querySelector('a[href*="filedetails"]');
  chk(idLink && idLink.textContent === '34', 'id is the Steam link');
  chk(!Array.from(sr3.querySelectorAll('a')).some(a => a.textContent === 'Solo'), 'title is not a link');

  // ---- delayed retry: SkyMods fails 3 times, then works ----
  let fails = 0;
  ({ w, reqs } = boot(`<html><body><div id="sharedfiles_content_ctn"></div><div class="workshopItemTitle">Solo</div></body></html>`, 'https://steamcommunity.com/sharedfiles/filedetails/?id=44',
    (o) => { if (/beta\.skymods\.io\/search/.test(o.url) && fails < 3) { fails++; return { status: 500 }; } return okRoute(o); }, {}));
  await wait(5000);
  // ggnetwork already ok, so the box shows; skymods still failing
  const t0 = Date.now();
  await wait(26000);
  chk(reqs.filter(u => /beta\.skymods\.io\/search\?q=44/.test(u)).length >= 4, 'delayed retry re-asked SkyMods: ' + reqs.filter(u => /search/.test(u)).length);
  const sr2 = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  sr2.children[0].children[0].click(); await wait(30);
  sr2.children[0].children[1].children[0].children[2].click(); // ✓ details
  await wait(50);
  chk(/SkyMods: open the mod page/.test(sr2.textContent), 'SkyMods ended up found after the retry');
  console.log(bad ? 'FAILED ' + bad : 'ui tests ok');
  process.exit(bad ? 1 : 0);
})();
function copyOfCache(store, id) { return !!(store.availability && store.availability[id] && store.availability[id].skymods && store.availability[id].skymods.s === 'ok'); }
