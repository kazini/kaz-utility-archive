require('fake-indexeddb/auto');
const { JSDOM } = require('jsdom'); const fs = require('fs');
const src = fs.readFileSync('steam-workshop-mirror-downloader.user.js', 'utf8');
let bad = 0; const chk = (c, m) => { if (!c) { bad++; console.log('FAIL', m); } };
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const FILE = Buffer.alloc(40); for (let i = 0; i < 40; i++) FILE[i] = i;
function boot(pageHtml, url, store, delay) {
  const dom = new JSDOM(pageHtml, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window; w.__MIRROR_CHUNK_BYTES = 5; w.indexedDB = indexedDB; w.IDBKeyRange = IDBKeyRange;
  w.GM_getValue = (k, d) => k === 'settings' ? Object.assign({ providers: [{id:'skymods',enabled:true},{id:'ggnetwork',enabled:true}] }, store && store.settings) : ((store && store[k]) || d); w.GM_setValue = (k, v) => { if (store) store[k] = v; };
  w.GM_openInTab = () => null; w.dl = [];
  w.URL.createObjectURL = () => 'blob:x'; w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () { w.dl.push(this.download); };
  w.GM_xmlhttpRequest = (o) => {
    let r;
    if (/skymods\.io/.test(o.url)) r = o.url.startsWith('https://skymods.io') ? { status: 526 } : { responseText: '<html><head><title>S — Skymods</title></head><body><input name="q"></body></html>' };
    else if (/ggntw\.com/.test(o.url) && !/cdn\.ggntw/.test(o.url)) r = { responseText: JSON.stringify({ download_url: 'https://cdn.ggntw.com/f.zip' }) };
    else if (/cdn\.ggntw\.com/.test(o.url) && o.headers && o.headers.Range) {
      const m = o.headers.Range.match(/bytes=(\d+)-(\d+)/); const a = +m[1], b = Math.min(+m[2], FILE.length - 1);
      r = { status: 206, responseHeaders: `Content-Range: bytes ${a}-${b}/${FILE.length}`, response: FILE.subarray(a, b + 1).buffer.slice(FILE.byteOffset + a, FILE.byteOffset + b + 1) };
    } else if (/cdn\.ggntw\.com/.test(o.url)) r = { responseHeaders: 'content-type: application/zip\r\ncontent-disposition: attachment; filename="f.zip"\r\ncontent-length: 40' };
    else r = { status: 404 };
    const t = setTimeout(() => o.onload(Object.assign({ status: 200, responseHeaders: '', responseText: '', finalUrl: o.url }, r)), /cdn/.test(o.url) && o.headers && o.headers.Range ? delay : 0);
    return { abort() { clearTimeout(t); o.onabort && o.onabort(); } };
  };
  w.navigator.clipboard = { writeText: async () => {} }; w.GM_setClipboard = () => {};
  w.eval(src); return w;
}
(async () => {
  // ---- single item: merged status button, cancel, resume, details top line ----
  let store = { settings: { multipartDownloads: true, downloadMethod: 'chunked' } };
  let w = boot(`<html><body><div id="sharedfiles_content_ctn"></div><div class="workshopItemTitle">Solo</div></body></html>`, 'https://steamcommunity.com/sharedfiles/filedetails/?id=61', store, 600);
  await wait(1500);
  const sr = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  sr.children[0].children[0].click(); await wait(50);
  const dl = Array.from(sr.querySelectorAll('button')).find(b => b.title && /Download this mod/.test(b.title));
  chk(dl && dl.textContent === '⬇', 'plain download arrow at first');
  dl.click();
  chk(dl.textContent === '⏳', 'waiting shows the hourglass: ' + dl.textContent);
  await wait(800);
  chk(dl.textContent === '⬇' && dl.querySelector('.mirror-flash') && !dl.classList.contains('mirror-flash') && /240, 192, 64/.test(dl.style.background), 'downloading: yellow button, only the symbol flashes: ' + dl.innerHTML);
  chk(!sr.querySelector('span[style*="width: 18px"]') || sr.querySelector('span[style*="width: 18px"]').style.display === 'none', 'status icon hidden in single');
  await wait(1000);
  dl.click(); await wait(500);   // cancel (some parts are stored by now)
  chk(dl.textContent === '⬇' && !dl.querySelector('.mirror-flash'), 'cancelled: back to the arrow: ' + dl.textContent);
  chk(/240, 192, 64/.test(dl.style.background), 'yellow resume button after cancel: ' + dl.style.background);
  const avail = Array.from(sr.querySelectorAll('span')).find(x => /^\d+%$/.test(x.textContent));
  chk(avail, 'partial percentage kept in the ✓ column');
  avail.click(); await wait(50);
  const top = Array.from(sr.querySelectorAll('div')).find(d => /Recheck providers/.test(d.textContent) && d.querySelector('button'));
  chk(top && /downloaded/.test(top.textContent) && /\//.test(top.textContent), 'details top line: recheck + partial size: ' + (top && top.textContent));
  dl.click(); await wait(5000);   // resume
  chk(dl.textContent === '💾', 'complete shows the floppy: ' + dl.textContent);
  chk(w.dl[0] === 'Solo [61].zip', 'file saved: ' + w.dl);
  const top2 = Array.from(sr.querySelectorAll('div')).find(d => /Recheck providers/.test(d.textContent) && d.querySelector('button'));
  chk(top2 && /Downloaded on \d\d\/\d\d\/\d{4} at \d\d:\d\d/.test(top2.textContent) && /40\.0 B|MB|KB|B /.test(top2.textContent) || /Downloaded on/.test(top2.textContent), 'details: Downloaded on date: ' + (top2 && top2.textContent));
  dl.click(); await wait(50);
  chk(dl.textContent === '⬇', 'clicking the floppy clears it: ' + dl.textContent);

  // ---- link buttons can be hidden ----
  store = { settings: { showLinkButtons: false, downloadMethod: 'chunked' } };
  w = boot(`<html><body><div id="sharedfiles_content_ctn"></div><div class="workshopItemTitle">Solo</div></body></html>`, 'https://steamcommunity.com/sharedfiles/filedetails/?id=62', store, 0);
  await wait(1500);
  const sr2 = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  const lb = Array.from(sr2.querySelectorAll('button')).find(b => b.textContent === '🔗');
  chk(lb && lb.style.display === 'none', '🔗 hidden when disabled');

  // ---- list: Cancel replaces Download all; checked-back mods are picked up by the running batch ----
  const coll = `<html><body><div id="sharedfiles_content_ctn"></div>
   <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=71"><div class="workshopItemTitle">A</div></a></div>
   <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=72"><div class="workshopItemTitle">B</div></a></div></body></html>`;
  w = boot(coll, 'https://steamcommunity.com/sharedfiles/filedetails/?id=777', { settings: { downloadMethod: 'chunked' } }, 200);
  await wait(2500);
  const root = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  root.children[0].children[0].click(); await wait(100);
  const btns = Array.from(root.querySelectorAll('button'));
  const downAll = btns.find(b => /^Download all/.test(b.textContent)), cancel = btns.find(b => b.textContent === 'Cancel');
  const rows = Array.from(root.querySelectorAll('input[type=checkbox]'));
  rows[1].click(); // uncheck B
  downAll.click(); await wait(80);
  chk(downAll.style.display === 'none' && cancel.style.display !== 'none', 'Cancel replaces Download all while running');
  rows[1].click(); // check B back in while the batch runs
  await wait(6000);
  chk(w.dl.some(n => /\[71\]/.test(n)) && w.dl.some(n => /\[72\]/.test(n)), 'batch picked up the mod checked back in: ' + w.dl);
  chk(downAll.style.display !== 'none' && cancel.style.display === 'none', 'Download all is back afterwards');
  console.log(bad ? 'FAILED ' + bad : 'ui6 ok'); process.exit(bad ? 1 : 0);
})();
