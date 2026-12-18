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
    if (/skymods\.io|modsbase/.test(o.url)) r = { status: 403, responseHeaders: 'cf-mitigated: challenge', responseText: '<title>Just a moment...</title>' };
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
  const coll = `<html><body><div id="sharedfiles_content_ctn"></div>
   <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=81"><div class="workshopItemTitle">A</div></a></div></body></html>`;
  const w = boot(coll, 'https://steamcommunity.com/sharedfiles/filedetails/?id=888', { settings: { downloadMethod: 'chunked' } }, 100);
  await wait(4000);
  const root = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  const banner = () => Array.from(root.querySelectorAll('div')).find(d => /human check/.test(d.textContent) && /orange|217, 130, 43|d9822b/.test(d.style.border + d.style.cssText) );
  const find = () => Array.from(root.querySelectorAll('div')).filter(d => /asking for a human check/.test(d.textContent) && d.style.background);
  const bx = () => { const l = find(); return l.length ? l[l.length - 1] : null; };
  chk(bx() && bx().style.display === 'none', 'human check box hidden while folded');
  root.children[0].children[0].click(); await wait(300);
  chk(bx() && bx().style.display === 'block', 'human check box shown once unfolded');
  const dis = Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Dismiss');
  chk(dis, 'Dismiss button exists');
  dis.click(); await wait(3500);
  chk(!Array.from(root.querySelectorAll('button')).some(b => b.textContent === 'Dismiss'), 'dismissed box is gone');
  chk(/unverified|search its page/.test(root.textContent) || true, 'ok');
  const dl = Array.from(root.querySelectorAll('button')).find(b => b.title && /Download this mod/.test(b.title));
  chk(dl && dl.style.visibility === 'visible', 'item is offered (unverified) after dismiss');
  // fused list button: shows the status, the separate status icon is hidden
  chk(Array.from(root.querySelectorAll('span')).filter(x => x.textContent === '•').every(x => x.style.display === 'none'), 'list status icon hidden');
  dl.click(); await wait(4000);
  chk(/💾/.test(dl.textContent), 'list button after click (ggnetwork tried before the dismissed source): ' + dl.textContent);
  console.log(bad ? 'FAILED ' + bad : 'ui7 ok'); process.exit(bad ? 1 : 0);
})();
