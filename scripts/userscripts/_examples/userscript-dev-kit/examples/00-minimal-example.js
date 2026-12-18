// Smallest possible use of the harness. Run: node examples/00-minimal-example.js
const { boot, checker } = require('../harness/gm-harness');
const chk = checker();
const t = boot({
  source: `
    // ==UserScript==
    // @name demo
    // ==/UserScript==
    (function () {
      const b = document.createElement('button'); b.textContent = 'Fetch';
      b.onclick = () => GM_xmlhttpRequest({ method: 'GET', url: 'https://api.example.com/x',
        onload: (r) => { b.textContent = JSON.parse(r.responseText).name; } });
      document.body.appendChild(b);
    })();`,
  html: '<html><body></body></html>',
  route: (req) => ({ responseText: JSON.stringify({ name: 'hello' }) })
});
(async () => {
  const b = t.window.document.querySelector('button');
  b.click(); await t.wait(20);
  chk(b.textContent === 'hello', 'button shows the response');
  chk.done('minimal example ok');
})();
