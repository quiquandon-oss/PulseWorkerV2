// QUI-53 option A: the owner-only ETF Flows page, served from this Worker's own origin.
//
// GET /research-lab/etf-flows            HTML shell (no data in it)
// GET /research-lab/etf-flows/app.js     the vendored CryptoPulseV2 module (cryptoetf/owner-ui.generated.js)
// GET /research-lab/etf-flows/app.css    the vendored CryptoPulseV2 stylesheet
// GET /research-lab/etf-flows/page.css   page chrome
// GET /research-lab/etf-flows/boot.js    starts the module with its same-origin live source
//
// The page holds no data and no credential. Its script reads GET /api/research/cryptoetf with the HttpOnly Research Lab
// session cookie and the X-CryptoPulse-Research header (cryptoetf/api.js -> authorizeOwnerRead). Signed out, the API
// answers 401 and the page shows a sign-in link. Every script is served from this origin (script-src 'self'), so no
// cross-origin code ever runs with the session. Nothing here writes anything.
import { ETF_UI_JS, ETF_UI_CSS, ETF_UI_SOURCE } from './owner-ui.generated.js';

export const OWNER_PAGE_PATH = '/research-lab/etf-flows';

export const OWNER_PAGE_CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "img-src 'self' data:",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': OWNER_PAGE_CSP,
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

const PAGE_CSS = `html,body{margin:0;background:#0B0E14;color:#F5F7FF;font:14px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1080px;margin:0 auto;padding:20px 16px 48px}
.top{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:baseline;justify-content:space-between}
.eyebrow{margin:0;color:#9399B8;font-size:12px;letter-spacing:.04em;text-transform:uppercase}
h1{margin:2px 0 0;font-size:24px;font-weight:700}
nav a{color:#93C5FD;margin-right:14px;font-size:13px}
`;

const BOOT_JS = `(function () {
  var el = document.getElementById('etfRoot');
  if (!el || !window.EtfFlows) return;
  window.EtfFlows.bind(el);
  window.EtfFlows.load(el, { source: window.EtfFlows.liveSource(window.fetch.bind(window)) });
})();
`;

export const OWNER_PAGE_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>ETF Flows (owner)</title>
<link rel="stylesheet" href="${OWNER_PAGE_PATH}/page.css">
<link rel="stylesheet" href="${OWNER_PAGE_PATH}/app.css">
</head>
<body><main>
<div class="top">
  <div><p class="eyebrow">Research only · owner-only · not used by any forecast</p><h1>ETF Flows</h1></div>
  <nav><a href="/research-lab">Research Lab</a><a href="https://quiquandon-oss.github.io/CryptoPulseV2/">CryptoPulse app</a><a href="/research-lab/signout">Sign out</a></nav>
</div>
<div id="view-etf"><div class="etf-wrap"><div id="etfRoot" aria-live="polite"></div></div></div>
</main>
<script src="${OWNER_PAGE_PATH}/app.js"></script>
<script src="${OWNER_PAGE_PATH}/boot.js"></script>
</body></html>`;

const ASSETS = {
  '': ['text/html; charset=utf-8', OWNER_PAGE_HTML],
  '/app.js': ['application/javascript; charset=utf-8', ETF_UI_JS],
  '/app.css': ['text/css; charset=utf-8', ETF_UI_CSS],
  '/page.css': ['text/css; charset=utf-8', PAGE_CSS],
  '/boot.js': ['application/javascript; charset=utf-8', BOOT_JS],
};

// Returns a Response for the owner page and its assets, or null for any other path. GET/HEAD only. No CORS headers.
export function handleEtfOwnerPage(request, url) {
  if (url.pathname !== OWNER_PAGE_PATH && !url.pathname.startsWith(OWNER_PAGE_PATH + '/')) return null;
  const asset = ASSETS[url.pathname.slice(OWNER_PAGE_PATH.length)];
  if (!asset) return new Response('Not found', { status: 404, headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { ...SECURITY_HEADERS, Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  return new Response(request.method === 'HEAD' ? null : asset[1], { headers: { ...SECURITY_HEADERS, 'Content-Type': asset[0], 'X-ETF-UI-Source': ETF_UI_SOURCE.commit } });
}
