// Parallel, resumable, speed-adaptive download with Range requests (GM_xmlhttpRequest).
// Idea: cut the file into equal parts, fetch the first alone (it tells total size + whether ranges work),
// then fetch the rest with a pool whose size adapts: add a lane while throughput keeps improving, drop one on
// trouble. Write parts to disk at their offset (see opfs-writer.js) so nothing stays in memory.
function rangeRequest(url, from, to, hold) {
  return new Promise((resolve, reject) => {
    const req = GM_xmlhttpRequest({
      method: 'GET', url, headers: { Range: `bytes=${from}-${to}` }, responseType: 'arraybuffer',
      anonymous: true,                         // signed links need no cookies
      onload: (r) => { hold.delete(req); resolve(r); },
      onerror: () => { hold.delete(req); reject(new Error('network')); },
      onabort: () => { hold.delete(req); reject(new Error('cancelled')); }
    });
    hold.add(req);                             // so "cancel" can abort every request in flight
  });
}
// Validate each answer: 206 + Content-Range start must equal the requested start; 200 means "no range support"
// (take it only for part 0); 403/401 = the signed link expired; 404/410 = gone.
// content-range: /bytes\s+(\d+)-(\d+)\/(\d+|\*)/

// Adaptive concurrency (hill climbing), evaluated every ~2.5 s on completed bytes:
let conc = 3, lastTp = 0, lastUp = false, settle = 0, winStart = Date.now(), winBytes = 0;
function tune(bytes, maxConc) {
  winBytes += bytes; const dt = Date.now() - winStart; if (dt < 2500) return;
  const tp = winBytes / dt;
  if (lastUp && lastTp && tp < lastTp * 1.05) { conc = Math.max(1, conc - 1); settle = 4; lastUp = false; } // it didn't help
  else if (settle > 0) { settle--; lastUp = false; }
  else if (conc < maxConc) { conc++; lastUp = true; }
  lastTp = tp; winStart = Date.now(); winBytes = 0;
}
// On a retryable failure: conc = Math.max(1, conc >> 1), retry the part with 500ms*attempt delay, 3 attempts.
