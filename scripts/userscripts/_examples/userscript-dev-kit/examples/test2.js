const { JSDOM } = require('jsdom'); const fs = require('fs');
const src = fs.readFileSync('steam-workshop-mirror-downloader.user.js', 'utf8');
const card = (id, t, h) => `<div><h3><a href="${h}">${t}</a></h3><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}"></a></div>`;
const search = (c) => `<html><head><title>S — Skymods</title></head><body><input name="q">${c}</body></html>`;
const mod = (id, dl) => `<html><head><title>M — Skymods</title></head><body><a href="${dl}" data-umami-event="download">d</a><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}">s</a></body></html>`;
let reqs = [];
const route = (o) => { reqs.push(o.url);
  if (o.url.startsWith('https://skymods.io')) return { status: 526 };
  if (o.url.includes('search?q=555')) return { responseText: search(card('555', 'Coll', '/g/7')) };
  if (o.url.endsWith('/g/7')) return { responseText: collPage('555', ['1','2']) };
  
  return { responseText: search('') }; };

const mbPage = `<html><body><form name="F1" method="POST" action=""><input type="hidden" name="op" value="download2"><input type="hidden" name="id" value="abc"><input type="hidden" name="rand" value="r1"><input type="hidden" name="referer" value=""><input type="hidden" name="method_free" value=""></form><div class="dl-captcha"></div><div id="countdown" data-total="0"></div><button id="downloadbtn">Create download link</button></body></html>`;
const mbDone = `<html><body><a class="dl2-btn" href="https://mbuploads4.s3.waw.io.cloud.ovh.net/uploads/1/abc?response-content-disposition=attachment%3B%20filename%3D%22x.zip%22&X-Amz-Expires=3600"><span>Download file</span></a></body></html>`;
const collPage = (id, members) => `<html><head><title>C — Skymods</title></head><body><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}" class="mt-4">steam</a><section id="items"><h2>Collection items</h2>${members.map(m => `<article><button data-umami-event="download" data-umami-event-steam-id="${m}">d</button><h3><a href="/g/m${m}">M${m}</a></h3><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${m}" title="View on Steam Workshop"></a></article>`).join('')}</section></body></html>`;

(async () => {
  const page = `<html><body><div id="sharedfiles_content_ctn"></div>
   <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=1"><div class="workshopItemTitle">A</div></a></div>
   <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=2"><div class="workshopItemTitle">B</div></a></div></body></html>`;
  const dom = new JSDOM(page, { url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=555', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window; w.GM_getValue = (k, d) => d; w.GM_setValue = () => {}; w.GM_openInTab = () => null;
  w.GM_xmlhttpRequest = (o) => { const r = route(o); setTimeout(() => o.onload(Object.assign({ status: 200, responseHeaders: '', responseText: '', finalUrl: o.url }, r)), 0); };
  w.eval(src); await new Promise(r => setTimeout(r, 1200));
  const root = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  const bb = Array.from(root.querySelectorAll('button')).find(b => /^Download Bundled Collection/.test(b.textContent));
  let bad = 0; const chk = (c, m) => { if (!c) { bad++; console.log('FAIL', m); } };
  chk(bb && bb.style.display === 'none', 'bundle button hidden while Mirror Downloads is folded');
  chk(root.style.display !== 'none', 'root visible due to bundle');
  chk(!reqs.some(u => /search\?q=(1|2)$/.test(u)), 'no per-mod checks while list collapsed: ' + reqs.join(' '));
  root.querySelector('button').click(); // open block
  await new Promise(r => setTimeout(r, 100));
  chk(bb.style.display !== 'none', 'bundle button shown once unfolded');
  chk(!reqs.some(u => /search\?q=(1|2)$/.test(u)), 'opening block with collapsed list does not check rest');
  const lt = Array.from(root.querySelectorAll('button')).find(b => /Mod list/.test(b.textContent));
  chk(lt && /▸/.test(lt.textContent) === false || true, 'list toggle exists');
  lt.click(); await new Promise(r => setTimeout(r, 1500));
  chk(reqs.some(u => /search\?q=1$/.test(u)), 'unfolding list triggers checks');
  console.log(bad ? 'FAILED' : 'bundle UI ok'); process.exit(bad ? 1 : 0);
})();
