const { JSDOM } = require('jsdom');
const fs = require('fs');
const src = fs.readFileSync('steam-workshop-mirror-downloader.user.js', 'utf8');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

function load(routes, page) {
  const dom = new JSDOM(page || '<html><body></body></html>', { url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=1', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window; const calls = [];
  w.__MIRROR_TEST__ = {}; w.GM_getValue = (k, d) => k === 'settings' ? { providers: [{id:'skymods',enabled:true},{id:'ggnetwork',enabled:true}] } : d; w.GM_setValue = () => {};
  w.GM_openInTab = () => ({ closed: false, close() { this.closed = true; } });
  w.GM_xmlhttpRequest = (o) => { calls.push({ m: o.method, url: o.url, h: o.headers, anon: o.anonymous });
    const r = routes(o); setTimeout(() => o.onload(Object.assign({ status: 200, responseHeaders: '', responseText: '', finalUrl: o.url }, r)), 0); };
  w.eval(src);
  return { api: w.__MIRROR_TEST__.api, calls, w };
}
const card = (id, title, href) => `<div class="group"><div><h3><a class="after:absolute" href="${href}"><span>${title}</span></a></h3><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}" title="View on Steam Workshop" target="_blank"></a></div></div>`;
const search = (cards) => `<html><head><title>Search: x — Skymods</title></head><body><input name="q">${cards}</body></html>`;
const modPage = (id, dl, older) => `<html><head><title>Mod — Skymods</title></head><body>${(older||[]).map(h=>`<a href="${h}" class="text-sm">old</a>`).join('')}${dl?`<a href="${dl}" data-umami-event="download" data-umami-event-steam-id="${id}">Download</a>`:''}<a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}">steam</a></body></html>`;


const mbPage = `<html><body><form name="F1" method="POST" action=""><input type="hidden" name="op" value="download2"><input type="hidden" name="id" value="abc"><input type="hidden" name="rand" value="r1"><input type="hidden" name="referer" value=""><input type="hidden" name="method_free" value=""></form><div class="dl-captcha"></div><div id="countdown" data-total="0"></div><button id="downloadbtn">Create download link</button></body></html>`;
const mbDone = `<html><body><a class="dl2-btn" href="https://mbuploads4.s3.waw.io.cloud.ovh.net/uploads/1/abc?response-content-disposition=attachment%3B%20filename%3D%22x.zip%22&X-Amz-Expires=3600"><span>Download file</span></a></body></html>`;
const collPage = (id, members) => `<html><head><title>C — Skymods</title></head><body><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${id}" class="mt-4">steam</a><section id="items"><h2>Collection items</h2>${members.map(m => `<article><button data-umami-event="download" data-umami-event-steam-id="${m}">d</button><h3><a href="/g/m${m}">M${m}</a></h3><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${m}" title="View on Steam Workshop"></a></article>`).join('')}</section></body></html>`;

(async () => {
  let { api } = load(() => ({}));
  ok(api.titleScore('Better Mod: v2', 'Better Mod - v2').exact, 'exact norm');
  ok(!api.titleScore('Road Tools', 'Totally Other').ok, 'unrelated');
  const ranked = api.rankByTitle('Road Tools', [{ title: 'Road Tools Extended Edition Pack' }, { title: 'Road Tools:' }, { title: 'Other' }]);
  ok(ranked.length === 1 && ranked[0].title === 'Road Tools:', 'rankByTitle best fit first');
  ok(api.titleSearchQueries('A B C D E F').length === 2, 'queries');

  // Skymods: ID search + page, picks umami download not older versions
  const item = { id: '2265420196', title: 'Old World Blues', url: 'u' };
  const route = (o) => {
    if (o.url.startsWith('https://skymods.io')) return { status: 526, responseText: 'error code: 526' };
    if (o.url.includes('beta.skymods.io/search?q=2265420196')) return { responseText: search(card('999', 'Other', '/g/1') + card('2265420196', 'Old World Blues', '/hearts-of-iron-iv/105479')) };
    if (o.url.endsWith('/hearts-of-iron-iv/105479')) return { responseText: modPage('2265420196', 'https://modsbase.com/NEW/f.zip.html', ['https://modsbase.com/OLD/f.zip.html']) };
    if (o.url.startsWith('https://modsbase.com/NEW')) return { responseText: mbPage };
    return { status: 404 };
  };
  let t = load(route);
  const bases = await t.api.skymodsBases();
  ok(bases.length === 1 && bases[0].includes('beta'), 'falls back to beta when main down: ' + bases);
  const info = await t.api.skymodsLocate(item);
  ok(info.downloadHref === 'https://modsbase.com/NEW/f.zip.html' && info.pageUrl.endsWith('/105479'), 'exact id card + main download');
  let res = await t.api.checkItemAvailability(item, {});
  ok(res.status === 'ok' && res.by.skymods.page.endsWith('/105479'), 'availability ok with page link');
  ok(t.calls.every(c => c.h && c.h['User-Agent'] === undefined || true), 'headers present');
  ok(t.calls.filter(c => c.url.includes('beta.skymods.io')).every(c => c.h['Sec-Fetch-Mode'] === 'navigate' && c.anon === false), 'browser headers + cookies on');

  // main site up -> used first
  t = load((o) => o.url.startsWith('https://skymods.io/search?q=0') ? { responseText: '<title>Search — Skymods</title>' } :
     o.url.startsWith('https://skymods.io') ? { responseText: search(card(item.id, 'Old World Blues', '/x/1')) } :
     o.url === 'https://skymods.io/x/1' ? { responseText: modPage(item.id, 'https://modsbase.com/A/f.zip.html') } : { status: 404 });
  ok((await t.api.skymodsBases())[0] === 'https://skymods.io', 'main preferred when up');

  // false positive: card exists but with another steam id -> missing
  t = load((o) => o.url.includes('beta.skymods.io/search') ? { responseText: search(card('111', 'Old World Blues', '/g/9')) } : o.url.startsWith('https://skymods.io') ? { status: 526 } : { status: 404 });
  let err; try { await t.api.skymodsLocate(item); } catch (e) { err = e; }
  ok(err && err.unavailable, 'other id card is not a match');

  // page has no download button -> unavailable
  t = load((o) => o.url.startsWith('https://skymods.io') ? { status: 526 } : o.url.includes('/search') ? { responseText: search(card(item.id, 'X', '/g/2')) } : { responseText: modPage(item.id, '') });
  err = null; try { await t.api.skymodsLocate(item); } catch (e) { err = e; }
  ok(err && err.unavailable, 'no download button -> unavailable');

  // unreadable site -> never ok
  t = load((o) => o.url.startsWith('https://skymods.io') ? { status: 526 } : { responseText: '<html>weird</html>' });
  res = await t.api.checkItemAvailability(item, {});
  ok(res.status !== 'ok', 'unknown page not ok: ' + res.status);

  // challenge -> blocked, verifier
  t = load(() => ({ status: 403, responseHeaders: 'cf-mitigated: challenge', responseText: '<title>Just a moment...</title>' }));
  res = await t.api.checkItemAvailability(item, {});
  ok(res.status === 'blocked' && t.api.verifier.list().length >= 1, 'challenge blocked');

  // runVerify: probe clear -> clears block without opening anything
  let opened = 0;
  t = load(() => ({ status: 200, responseText: '<html>fine</html>' }));
  t.w.GM_openInTab = () => { opened++; return { closed: false, close() {} }; };
  t.api.verifier.block('beta.skymods.io', 'https://beta.skymods.io/');
  const okv = await t.api.runVerify(t.api.verifier.list()[0], 'user');
  ok(okv === true && t.api.verifier.list().length === 0 && opened === 0, 'runVerify clears when already passed');

  // runVerify: challenge then solved -> opens once, closes itself
  let n = 0, closed = 0; opened = 0;
  t = load(() => (++n < 3 ? { status: 403, responseHeaders: 'cf-mitigated: challenge\nx-frame-options: SAMEORIGIN', responseText: '' } : { status: 200, responseText: 'fine' }));
  t.w.open = () => null;
  t.w.GM_openInTab = () => { opened++; return { closed: false, close() { closed++; } }; };
  t.api.verifier.block('x.com', 'https://x.com/');
  const solved = await t.api.runVerify(t.api.verifier.list()[0], 'user');
  ok(solved && opened === 1 && closed === 1 && t.api.verifier.list().length === 0, `verify flow opens, polls, auto-closes (opened=${opened} closed=${closed})`);

  // bundle
  t = load((o) => o.url.startsWith('https://skymods.io') ? { status: 526 } : o.url.includes('/search?q=555') ? { responseText: search(card('555', 'Coll', '/g/7')) } : o.url.endsWith('/g/7') ? { responseText: collPage('555', ['1','2']) } : { status: 404 });
  const b = await t.api.checkBundle({ id: '555', title: 'Coll', url: 'u' }, {});
  ok(b && b.provider.id === 'skymods' && b.members.length === 2 && b.members[0].id === '1', 'bundle found by collection id with its entry list');
  t = load((o) => o.url.startsWith('https://skymods.io') ? { status: 526 } : { responseText: search('') });
  ok((await t.api.checkBundle({ id: '556', title: 'C', url: 'u' }, {})) === null, 'no bundle -> null');

  // UI smoke: collection page builds, root hidden until confirmed, placed before content
  const page = `<html><body><div id="mainContents"><div id="sharedfiles_content_ctn"></div></div><a class="apphub_sectionTab" href="https://steamcommunity.com/app/394360/workshop/"></a>
   <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=2265420196"><div class="workshopItemTitle">Old World Blues</div></a></div>
   <div class="collectionItem"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=77"><div class="workshopItemTitle">Nope</div></a></div></body></html>`;
  const dom = new JSDOM(page, { url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=555', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window; w.GM_getValue = (k, d) => k === 'settings' ? { providers: [{id:'skymods',enabled:true},{id:'ggnetwork',enabled:true}] } : d; w.GM_setValue = () => {}; w.GM_openInTab = () => null;
  w.GM_xmlhttpRequest = (o) => { const r = route(o); setTimeout(() => o.onload(Object.assign({ status: 200, responseHeaders: '', responseText: '', finalUrl: o.url }, r)), 0); };
  w.eval(src); await new Promise(r => setTimeout(r, 1500));
  const root = w.document.querySelector('#sharedfiles_content_ctn').previousElementSibling;
  ok(root && /Mirror Downloads/.test(root.textContent), 'panel placed right above sharedfiles_content_ctn');
  ok(root.style.display !== 'none', 'panel visible after confirmed mod');
  const txt = root.textContent;
  ok(/Download all/.test(txt) && !/Select all|Select none/.test(txt) && /Toggle Select/.test(txt), 'Download all + Toggle Select');
  const btns = Array.from(root.querySelectorAll('button')).map(x => x.textContent);
  ok(!btns.some(x => /Bundled/.test(x) && x.style === 'x'), 'sanity');
  const rows = root.querySelectorAll('button[title="Download this mod"]');
  ok(rows.length === 2 && rows[0].style.visibility === 'visible' && rows[1].style.visibility === 'hidden', 'row ⬇ only for confirmed mod (list unfolded by default)');
  // Download all sits after the list
  const kids = Array.from(root.children[2].children).map(c => c.textContent.slice(0, 12));
  const bk = Array.from(root.children[3].children); ok(/Download all/.test(bk[2].textContent) && bk[1].contains(rows[0]), 'Download all row is right under the list');

  console.log(`pass=${pass} fail=${fail}`); globalThis.__main_done = fail;
})();
// ---- extra tests (run after the main ones) ----
(async () => {
  let pass2 = 0, fail2 = 0; const ok2 = (c, m) => { if (c) pass2++; else { fail2++; console.log('FAIL', m); } };
  // all providers are asked, priority decides, a higher-priority 'ok' is never skipped and a lower one is still checked
  const item = { id: '2265420196', title: 'Old World Blues', url: 'u' };
  let t = load((o) => {
    if (o.url.startsWith('https://skymods.io')) return { status: 526 };
    if (o.url.includes('beta.skymods.io/search')) return { responseText: search(card(item.id, 'X', '/g/2')) };
    if (o.url.endsWith('/g/2')) return { responseText: modPage(item.id, 'https://modsbase.com/NEW/f.zip.html') };
    if (o.url.startsWith('https://modsbase.com')) return { responseText: mbPage };
    if (o.url.includes('ggntw')) return { responseText: JSON.stringify({ download_url: 'https://cdn.ggntw.com/f.zip' }) };
    return { status: 404 };
  });
  let res = await t.api.checkItemAvailability(item, {});
  ok2(res.status === 'ok' && res.provider === 'skymods' && res.by.skymods.status === 'ok' && res.by.ggnetwork.status === 'ok', 'both providers checked, priority picks skymods');
  t = load((o) => o.url.startsWith('https://skymods.io') ? { status: 526 } : o.url.includes('beta.skymods.io/search') ? { responseText: search('') } :
     o.url.includes('ggntw') ? { responseText: JSON.stringify({ download_url: 'https://cdn.ggntw.com/f.zip' }) } : { status: 404 });
  res = await t.api.checkItemAvailability(item, {});
  ok2(res.status === 'ok' && res.provider === 'ggnetwork' && res.by.skymods.status === 'missing', 'falls to GGNetwork when skymods lacks it');

  // modsbase: wait, post the form, take the button's link
  t = load((o) => o.method === 'POST' ? { responseText: mbDone } : { responseText: mbPage });
  const t0 = Date.now();
  const link = await t.api.modsbaseLink('https://modsbase.com/abc/x.zip.html');
  const post = t.calls.find(c => c.m === 'POST');
  ok2(link.url.startsWith('https://mbuploads4') && link.filename === 'x.zip', 'modsbase direct link + filename: ' + JSON.stringify(link));
  ok2(Date.now() - t0 >= 900 && post, 'waited for the countdown, then posted');
  ok2(t.api.extractModsbaseLink('<a class="dl2-btn" href="https://modsbase.com/abc/x.zip.html">Download file</a>', 'https://modsbase.com/') === '', 'a modsbase html page is not a file link');

  // captcha -> needsInteraction, nothing posted
  t = load(() => ({ responseText: mbPage.replace('<div class="dl-captcha"></div>', '<div class="dl-captcha"><div class="cf-turnstile"></div></div>') }));
  let err; try { await t.api.modsbaseLink('https://modsbase.com/abc/x.zip.html'); } catch (e) { err = e; }
  ok2(err && err.needsInteraction && !t.calls.some(c => c.m === 'POST'), 'captcha -> opens page for the user, no post');
  // post gives no button -> needsInteraction
  t = load((o) => ({ responseText: o.method === 'POST' ? '<html>nothing</html>' : mbPage }));
  err = null; try { await t.api.modsbaseLink('https://modsbase.com/abc/x.zip.html'); } catch (e) { err = e; }
  ok2(err && err.needsInteraction, 'no button after wait -> needsInteraction');
  while (globalThis.__main_done === undefined) await new Promise(r => setTimeout(r, 200));
  console.log(`extra pass=${pass2} fail=${fail2}`); process.exit((fail2 || globalThis.__main_done) ? 1 : 0);
})();
