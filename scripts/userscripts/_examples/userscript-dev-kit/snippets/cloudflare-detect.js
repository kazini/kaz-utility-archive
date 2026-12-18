// Detecting Cloudflare's managed challenge from GM_xmlhttpRequest answers
function looksLikeChallenge(r) {
  const h = r.responseHeaders || '';
  return /cf-mitigated:\s*challenge/i.test(h) ||                         // the reliable header
         (r.status === 403 || r.status === 503) && /just a moment|challenge-platform|cf-chl/i.test(r.responseText || '');
}
// What worked: send browser-like headers (real UA, Accept, Sec-Fetch-*) so cheap sites don't challenge at all;
// when challenged, open the site in a popup/tab so the person passes it ONCE (cf_clearance cookie is bound to the
// UA and lasts a while), then re-request. GM_xmlhttpRequest sends the browser's cookies unless anonymous:true.
// An <iframe> only works if the site allows framing (CSP frame-ancestors / X-Frame-Options) - many don't.
// Fail fast per host: remember "blocked" for a few minutes instead of retrying every item.
