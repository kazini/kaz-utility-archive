require('fake-indexeddb/auto');
const { JSDOM } = require('jsdom'); const fs = require('fs');
const src = fs.readFileSync('steam-workshop-mirror-downloader.user.js', 'utf8');
let bad = 0; const chk = (c, m) => { if (!c) { bad++; console.log('FAIL', m); } };
const FILE = Buffer.alloc(25, 7); for (let i = 0; i < 25; i++) FILE[i] = i;
function boot(handler) {
  const dom = new JSDOM('<html><body></body></html>', { url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=1', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window; w.__MIRROR_TEST__ = { chunkBytes: 10 };
  w.indexedDB = indexedDB; w.IDBKeyRange = IDBKeyRange;
  w.GM_getValue = (k, d) => k === 'settings' ? { downloadMethod: 'script' } : d; w.GM_setValue = () => {}; w.GM_openInTab = () => ({ closed: false, close() {} });
  w.__saved = null; w.URL.createObjectURL = (b) => { w.__saved = b; return 'blob:x'; }; w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () { w.__clicked = this.download; };
  w.GM_xmlhttpRequest = (o) => { const r = handler(o, w); setTimeout(() => (r.error ? o.onerror() : o.onload(Object.assign({ status: 206, responseHeaders: '', finalUrl: o.url }, r))), 0); return { abort() {} }; };
  w.eval(src); return w;
}
const range = (o) => { const m = o.headers.Range.match(/bytes=(\d+)-(\d+)/); const a = +m[1], b = Math.min(+m[2], FILE.length - 1);
  return { status: 206, responseHeaders: `Content-Range: bytes ${a}-${b}/${FILE.length}`, response: FILE.subarray(a, b + 1).buffer.slice(FILE.byteOffset + a, FILE.byteOffset + b + 1) }; };
(async () => {
  // 1. interrupted download keeps its parts and resumes from there
  let calls = 0;
  let w = boot((o) => { calls++; return calls >= 3 ? { error: true } : range(o); });
  const api = () => w.__MIRROR_TEST__.api;
  const item = { id: '9', title: 'T', partial: null };
  let err; try { await api().bufferedDownload(item, 'https://x/f', 'T [9].zip', {}); } catch (e) { err = e; }
  chk(err && err.retryable, 'network error mid-way is retryable');
  let meta = await api().partialGet('9');
  chk(meta && meta.received === 20 && meta.total === 25 && meta.chunks === 2, 'two chunks stored: ' + JSON.stringify(meta));
  const seen = [];
  w.GM_xmlhttpRequest = (o) => { seen.push(o.headers.Range); const r = range(o); setTimeout(() => o.onload(Object.assign({ status: 206, finalUrl: o.url }, r)), 0); return { abort() {} }; };
  const name = await api().bufferedDownload(item, 'https://x/f', 'T [9].zip', { onProgress: (p) => seen.push('p' + p) });
  chk(seen[1] === 'bytes=20-24', 'resumed from stored offset: ' + seen.join(','));
  chk(w.__clicked === 'T [9].zip' && w.__saved && w.__saved.size === 25, 'file assembled and saved: ' + (w.__saved && w.__saved.size));
  const back = Buffer.from(await w.__saved.arrayBuffer ? await w.__saved.arrayBuffer() : new ArrayBuffer(0));
  chk(back.length === 25 && back.equals(FILE), 'bytes identical');
  chk(!(await api().partialGet('9')), 'stored parts deleted afterwards');

  // 2. expired partials are deleted
  w = boot(() => ({ error: true }));
  await w.eval('1');
  const a2 = w.__MIRROR_TEST__.api;
  // store one with an old timestamp straight through the same db
  const db = await new Promise((res, rej) => { const r = indexedDB.open('mirror-downloader', 1); r.onupgradeneeded = () => { r.result.createObjectStore('meta', { keyPath: 'key' }); r.result.createObjectStore('chunks'); }; r.onsuccess = () => res(r.result); r.onerror = rej; });
  await new Promise((res) => { const tx = db.transaction('meta', 'readwrite'); tx.objectStore('meta').put({ key: '77', t: Date.now() - 48 * 3600 * 1000, received: 5, total: 9, chunks: 1 }); tx.oncomplete = res; });
  chk((await a2.partialList()).every(m => m.key !== '77'), 'partial older than the maximum age is removed');

  // 3. attempt chain: GM_download fails -> buffered; buffered not possible -> page opened
  const link = { url: 'https://s3.example/f?x', assumeFile: true, filename: 'x.zip', pageUrl: 'https://modsbase.com/abc/x.zip.html' };
  const provider = { id: 'p', name: 'P', getLink: async () => link };
  w = boot((o) => range(o));
  w.GM_download = (o) => { setTimeout(() => o.onerror({ error: 'not_succeeded' }), 0); return {}; };
  let r = await w.__MIRROR_TEST__.api.attemptDownload({ id: '5', title: 'M' }, provider, { allowTab: true });
  chk(r.kind === 'verified' && w.__clicked === 'M [5].zip', 'GM_download failure falls back to the buffered download');

  let opened = [];
  w = boot((o) => ({ status: 404, responseHeaders: '', response: new ArrayBuffer(0) }));
  w.GM_download = (o) => { setTimeout(() => o.onerror({ error: 'not_enabled' }), 0); return {}; };
  w.open = (u) => { opened.push(u); return { closed: true, close() {} }; };
  w.GM_openInTab = (u) => { opened.push(u); return { closed: true, close() {} }; };
  r = await w.__MIRROR_TEST__.api.attemptDownload({ id: '6', title: 'M' }, provider, { allowTab: true });
  chk(r.kind === 'started' && opened[0] === 'https://modsbase.com/abc/x.zip.html', 'file gone -> opens the modsbase page: ' + JSON.stringify(opened));
  // batch with auto-tabs off -> manual
  err = null; w = boot((o) => ({ status: 404, responseHeaders: '', response: new ArrayBuffer(0) }));
  w.GM_download = (o) => { setTimeout(() => o.onerror({ error: 'not_enabled' }), 0); return {}; };
  try { await w.__MIRROR_TEST__.api.attemptDownload({ id: '7', title: 'M' }, provider, { allowTab: false }); } catch (e) { err = e; }
  chk(err && err.manual, 'no auto tabs -> marked manual');

  // 4. OPFS backend: parts go to a (fake) disk file, assembled file is the stored one
  const files = {};
  const fakeDir = { getFileHandle: async (n, o) => { if (!files[n] && !(o && o.create)) throw new Error('nf'); files[n] = files[n] || { buf: Buffer.alloc(0) };
      return { createWritable: async () => { let pos = 0; return { seek: async (p) => { pos = p; }, write: async (d) => { const b = Buffer.from(d); const nb = Buffer.alloc(Math.max(files[n].buf.length, pos + b.length)); files[n].buf.copy(nb); b.copy(nb, pos); files[n].buf = nb; pos += b.length; }, close: async () => {} }; },
        getFile: async () => new w.Blob([files[n].buf]) }; },
    removeEntry: async (n) => { delete files[n]; } };
  w = boot((o) => range(o));
  Object.defineProperty(w.navigator, 'storage', { value: { getDirectory: async () => fakeDir }, configurable: true });
  await w.__MIRROR_TEST__.api.bufferedDownload({ id: '31', title: 'O' }, 'https://x/f', 'O [31].zip', {});
  chk(w.__saved && w.__saved.size === 25 && w.__clicked === 'O [31].zip', 'OPFS: file handed over');
  chk(files['mirror-31.part'] && Buffer.from(files['mirror-31.part'].buf).equals(FILE), 'OPFS: bytes written to the disk file');
  chk(!(await w.__MIRROR_TEST__.api.partialGet('31')), 'finished download is no partial any more');

  // 5. cap: the oldest stored download is cleared to make room for the active one
  w = boot((o) => range(o));
  const a5 = w.__MIRROR_TEST__.api;
  const putMeta = (m) => new Promise((res) => { const rq = indexedDB.open('mirror-downloader', 1); rq.onsuccess = () => { const tx = rq.result.transaction('meta', 'readwrite'); tx.objectStore('meta').put(m); tx.oncomplete = res; }; });
  w.GM_getValue = (k, d) => k === 'settings' ? { downloadMethod: 'script', chunkStorageMaxGB: 1 } : d;
  const GB = 1073741824;
  await a5.partialList();
  await putMeta({ key: 'old', t: Date.now() - 5000, received: GB - 10, total: GB, chunks: 1 });
  await putMeta({ key: 'newer', t: Date.now() - 1000, received: 5, total: 9, chunks: 1 });
  await a5.bufferedDownload({ id: '41', title: 'C' }, 'https://x/f', 'C [41].zip', {});
  const left = (await a5.partialList()).map(m => m.key);
  chk(!left.includes('old') && left.includes('newer'), 'cap: oldest stored download cleared first, newer kept: ' + left);

  // 6. browser hand-off: attachment link goes to an anchor, no script download
  w = boot((o) => range(o));
  w.GM_getValue = (k, d) => k === 'settings' ? { downloadMethod: 'browser' } : d;
  let gm = 0; w.GM_download = () => { gm++; return {}; };
  r = await w.__MIRROR_TEST__.api.attemptDownload({ id: '51', title: 'M' }, { id: 'p', name: 'P', getLink: async () => ({ url: 'https://s3.example/f?response-content-disposition=attachment', assumeFile: true, filename: 'x.zip' }) }, { allowTab: true });
  chk(r.kind === 'started' && r.how === 'browser' && w.__clicked === 'M [51].zip' && gm === 0, 'browser hand-off: ' + JSON.stringify(r));

  // 7. parallel parts: out-of-order arrival, several in flight, bytes identical (OPFS fake, random-offset writes)
  const multiSettings = { downloadMethod: 'script', multipartDownloads: true };
  const BIG = Buffer.alloc(137); for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 7) & 255;
  w = boot(() => ({}));
  w.GM_getValue = (k, d) => k === 'settings' ? multiSettings : d;
  w.__MIRROR_TEST__.chunkBytes = 10;
  Object.defineProperty(w.navigator, 'storage', { value: { getDirectory: async () => fakeDir }, configurable: true });
  let inflight = 0, maxIn = 0;
  w.GM_xmlhttpRequest = (o) => { const m = o.headers.Range.match(/bytes=(\d+)-(\d+)/); const a = +m[1], b = Math.min(+m[2], BIG.length - 1);
    inflight++; maxIn = Math.max(maxIn, inflight);
    setTimeout(() => { inflight--; o.onload({ status: 206, finalUrl: o.url, responseHeaders: `Content-Range: bytes ${a}-${b}/${BIG.length}`, response: BIG.subarray(a, b + 1).buffer.slice(BIG.byteOffset + a, BIG.byteOffset + b + 1) }); }, 30 - (a % 3) * 10);
    return { abort() {} }; };
  const pr = [];
  await w.__MIRROR_TEST__.api.bufferedDownload({ id: '71', title: 'P' }, 'https://x/f', 'P [71].zip', { onProgress: (p) => pr.push(p) });
  chk(maxIn > 1, 'several parts in flight at once: ' + maxIn);
  chk(w.__saved && w.__saved.size === BIG.length, 'parallel: size ' + (w.__saved && w.__saved.size));
  chk(files['mirror-71.part'] && Buffer.from(files['mirror-71.part'].buf).equals(BIG), 'parallel: bytes identical');
  chk(pr[pr.length - 1] === 100, 'progress reaches 100: ' + pr.slice(-3));
  console.log(bad ? 'FAILED ' + bad : 'download tests ok'); process.exit(bad ? 1 : 0);
})();
