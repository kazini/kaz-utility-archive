require('fake-indexeddb/auto');
const { JSDOM } = require('jsdom'); const fs = require('fs');
const src = fs.readFileSync('steam-workshop-mirror-downloader.user.js', 'utf8');
let bad = 0; const chk = (c, m) => { if (!c) { bad++; console.log('FAIL', m); } };
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const card = (id, t, h) => `<div><h3><a href="${h}">${t}</a></h3><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}"></a></div>`;
const search = (c) => `<html><head><title>S — Skymods</title></head><body><input name="q">${c}</body></html>`;
const mod = (id, dl) => `<html><head><title>M — Skymods</title></head><body><a href="${dl}" data-umami-event="download">d</a><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}">s</a></body></html>`;
const mbPage = `<html><body><form name="F1"><input type="hidden" name="op" value="download2"></form><div id="countdown" data-total="0"></div></body></html>`;
const mbDone = `<html><body><a class="dl2-btn" href="https://s3.example/uploads/f?response-content-disposition=attachment%3B%20filename%3D%22x.zip%22">Download file</a></body></html>`;
const route = (o) => {
  if (o.url.startsWith('https://skymods.io')) return { status: 526 };
  const m = o.url.match(/beta\.skymods\.io\/search\?q=(\d+)/);
  if (m) return { responseText: search(card(m[1], 'Mod ' + m[1], '/g/' + m[1])) };
  if (/beta\.skymods\.io\/g\/\d+$/.test(o.url)) return { responseText: mod(o.url.split('/').pop(), 'https://modsbase.com/F/f.zip.html') };
  if (o.url.startsWith('https://modsbase.com')) return { responseText: o.method === 'POST' ? mbDone : mbPage };
  return { status: 404 };
};
const page = `<html><body><div id="sharedfiles_content_ctn"></div>
 <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=11"><div class="workshopItemTitle">A</div></a></div>
 <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=22"><div class="workshopItemTitle">B</div></a></div></body></html>`;
(async () => {
  // a stored partial for item 11
  const db = await new Promise((res, rej) => { const r = indexedDB.open('mirror-downloader', 1); r.onupgradeneeded = () => { r.result.createObjectStore('meta', { keyPath: 'key' }); r.result.createObjectStore('chunks'); }; r.onsuccess = () => res(r.result); r.onerror = rej; });
  await new Promise((res) => { const tx = db.transaction(['meta', 'chunks'], 'readwrite'); tx.objectStore('meta').put({ key: '11', t: Date.now(), created: Date.now(), received: 10, total: 25, chunks: 1, fileName: 'a.zip' }); tx.objectStore('chunks').put(new ArrayBuffer(10), '11:000000'); tx.oncomplete = res; });

  const dom = new JSDOM(page, { url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=555', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window; w.indexedDB = indexedDB; w.IDBKeyRange = IDBKeyRange; w.__MIRROR_TEST__ = undefined; delete w.__MIRROR_TEST__;
  w.GM_getValue = (k, d) => k === 'settings' ? { downloadMethod: 'script' } : d; w.GM_setValue = () => {}; w.GM_openInTab = () => null;
  w.GM_xmlhttpRequest = (o) => { const r = route(o); setTimeout(() => o.onload(Object.assign({ status: 200, responseHeaders: '', responseText: '', finalUrl: o.url }, r)), 0); return { abort() {} }; };
  let release; const gate = new Promise(r => { release = r; });
  w.GM_download = (o) => { setTimeout(async () => { o.onprogress({ loaded: 4, total: 10 }); await gate; o.onload(); }, 0); return { abort() {} }; };
  w.eval(src); await wait(2000);
  const root = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  root.children[0].children[0].click(); await wait(100);
  // layout: header, banner, config pane, block
  chk(root.children.length === 4, 'header, banner, settings pane, block');
  const gear = root.children[0].children[2]; gear.click(); await wait(20);
  const pane = root.children[2];
  chk(pane.style.display === 'block', 'gear opens the pane right under the header');
  const kids = Array.from(pane.children);
  const hr = kids.findIndex(k => /border-top/.test(k.getAttribute('style') || ''));
  chk(hr > 0 && /Download sources/.test(kids[kids.length - 1].textContent) && hr === kids.length - 2, 'providers at the bottom after a separator line');
  chk(!/Checked \d/.test(root.textContent) && !/Checking availability/.test(root.textContent), 'no "Checked n mods" line');

  const rows = root.children[3].children[1].children;
  const r11 = rows[0].children[0], r22 = rows[1].children[0];
  chk(r11.children[1].textContent === '✕' && /Delete the stored partial/.test(r11.children[1].title), 'status slot shows ✕ for a stored partial');
  chk(/240, 192, 64/.test(r11.children[0].style.background), 'download button is yellow (resume): ' + r11.children[1].style.background);
  chk(!/240, 192, 64/.test(r22.children[0].style.background), 'other row stays blue');

  // percent in the badge while downloading (row 22 has no partial)
  r22.children[0].click(); await wait(3000);
  chk(r22.children[2].textContent === '40%', 'percentage replaces the ✓ while downloading: ' + r22.children[2].textContent);
  release(); await wait(500);
  chk(r22.children[2].textContent === '✓' && r22.children[1].textContent === '💾', 'check mark back and 💾 after: ' + r22.children[2].textContent + r22.children[1].textContent);

  // ✕ deletes the stored partial
  r11.children[1].click(); await wait(300);
  chk(r11.children[1].textContent !== '✕' && !/240, 192, 64/.test(r11.children[0].style.background), 'clicking ✕ clears the partial and the yellow');
  console.log(bad ? 'FAILED ' + bad : 'partial UI ok'); process.exit(bad ? 1 : 0);
})();
