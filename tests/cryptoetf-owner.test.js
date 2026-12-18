// QUI-53 option A: owner-only read gate, ETF route on the session path, and the Worker-origin owner page.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { authorizeOwnerRead, createSessionValue } from '../learning/learning-session.js';
import { handleCryptoEtfRoute } from '../cryptoetf/api.js';
import { handleEtfOwnerPage, OWNER_PAGE_CSP, OWNER_PAGE_HTML } from '../cryptoetf/owner-page.js';
import { ETF_UI_JS, ETF_UI_CSS, ETF_UI_SOURCE } from '../cryptoetf/owner-ui.generated.js';

const ORIGIN = 'https://worker.example';
const API = ORIGIN + '/api/research/cryptoetf';
const env = { STAGE7_ADMIN_TOKEN: 'stage7-secret', OPS_ADMIN_TOKEN: 'ops-secret' };
const cookieFor = async (token = env.STAGE7_ADMIN_TOKEN, now = Date.now()) => `cp_rl_session=${await createSessionValue(token, now)}`;
const req = (headers = {}, url = API) => new Request(url, { headers });
const sessionHeaders = async (extra = {}) => ({ Cookie: await cookieFor(), 'X-CryptoPulse-Research': '1', 'Sec-Fetch-Site': 'same-origin', ...extra });

describe('authorizeOwnerRead', () => {
  it('accepts the configured bearer token exactly as before (OPS_ADMIN_TOKEN first)', async () => {
    expect(await authorizeOwnerRead(env, req({ Authorization: 'Bearer ops-secret' }))).toEqual({ ok: true, via: 'bearer' });
    expect((await authorizeOwnerRead(env, req({ Authorization: 'Bearer stage7-secret' }))).status).toBe(401);
    expect(await authorizeOwnerRead({ STAGE7_ADMIN_TOKEN: 's' }, req({ Authorization: 'Bearer s' }))).toEqual({ ok: true, via: 'bearer' });
    expect((await authorizeOwnerRead(env, req({ Authorization: 'Bearer wrong' }))).status).toBe(401);
  });
  it('accepts a valid session from this origin with the custom header', async () => {
    expect(await authorizeOwnerRead(env, req(await sessionHeaders()))).toEqual({ ok: true, via: 'session' });
    expect(await authorizeOwnerRead(env, req(await sessionHeaders({ Origin: ORIGIN })))).toEqual({ ok: true, via: 'session' });
    const noFetchMeta = await sessionHeaders(); delete noFetchMeta['Sec-Fetch-Site'];
    expect(await authorizeOwnerRead(env, req(noFetchMeta))).toEqual({ ok: true, via: 'session' });
  });
  it('refuses a session without the header, from another site or origin, expired, tampered or signed with another key', async () => {
    const h = await sessionHeaders(); delete h['X-CryptoPulse-Research'];
    expect(await authorizeOwnerRead(env, req(h))).toMatchObject({ ok: false, status: 403, code: 'MISSING_HEADER' });
    expect(await authorizeOwnerRead(env, req(await sessionHeaders({ 'Sec-Fetch-Site': 'cross-site' })))).toMatchObject({ status: 403, code: 'CROSS_SITE' });
    expect(await authorizeOwnerRead(env, req(await sessionHeaders({ 'Sec-Fetch-Site': 'same-site' })))).toMatchObject({ status: 403, code: 'CROSS_SITE' });
    expect(await authorizeOwnerRead(env, req(await sessionHeaders({ Origin: 'https://quiquandon-oss.github.io' })))).toMatchObject({ status: 403, code: 'CROSS_ORIGIN' });
    const day = 24 * 3600 * 1000;
    expect((await authorizeOwnerRead(env, req({ ...(await sessionHeaders()), Cookie: await cookieFor(env.STAGE7_ADMIN_TOKEN, Date.now() - 181 * day) }))).status).toBe(401);
    expect((await authorizeOwnerRead(env, req({ ...(await sessionHeaders()), Cookie: (await cookieFor()).slice(0, -2) + '00' }))).status).toBe(401);
    expect((await authorizeOwnerRead(env, req({ ...(await sessionHeaders()), Cookie: await cookieFor('another-token') }))).status).toBe(401);
    expect((await authorizeOwnerRead(env, req({ 'X-CryptoPulse-Research': '1' }))).status).toBe(401);
  });
  it('fails closed when no admin token is configured', async () => {
    expect(await authorizeOwnerRead({}, req({ Authorization: 'Bearer x' }))).toMatchObject({ ok: false, status: 503, code: 'OWNER_AUTH_DISABLED' });
    expect((await authorizeOwnerRead({ OPS_ADMIN_TOKEN: 'ops' }, req({ Cookie: 'cp_rl_session=v1.1.ab', 'X-CryptoPulse-Research': '1' }))).status).toBe(401);
  });
});

describe('ETF route with the owner gate', () => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type' };
  it('refuses before any provider call', async () => {
    let calls = 0; const fetchImpl = async () => { calls++; };
    for (const h of [{}, { Authorization: 'Bearer wrong' }, await sessionHeaders({ 'Sec-Fetch-Site': 'cross-site' }), { 'X-CryptoPulse-Research': '1' }]) {
      const r = await handleCryptoEtfRoute(req(h), env, new URL(API), cors, { fetchImpl });
      expect([401, 403]).toContain(r.status);
    }
    expect(calls).toBe(0);
  });
  it('session path: reaches the view (provider key still required) with no Access-Control-* headers', async () => {
    const r = await handleCryptoEtfRoute(req(await sessionHeaders()), env, new URL(API), cors);
    expect(r.status).toBe(503); expect((await r.json()).code).toBe('NOT_CONFIGURED');
    expect([...r.headers.keys()].some((k) => k.startsWith('access-control-'))).toBe(false);
    expect(r.headers.get('Cache-Control')).toBe('private, no-store');
  });
  it('bearer path is unchanged: CORS headers kept', async () => {
    const r = await handleCryptoEtfRoute(req({ Authorization: 'Bearer ops-secret' }), env, new URL(API), cors);
    expect(r.status).toBe(503); expect(r.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});

describe('owner page', () => {
  const page = (path, method = 'GET') => handleEtfOwnerPage(new Request(ORIGIN + path, { method }), new URL(ORIGIN + path));
  it('serves the shell and assets with a strict CSP, noindex and no CORS', async () => {
    for (const [path, type] of [['/research-lab/etf-flows', 'text/html'], ['/research-lab/etf-flows/app.js', 'application/javascript'],
      ['/research-lab/etf-flows/app.css', 'text/css'], ['/research-lab/etf-flows/page.css', 'text/css'], ['/research-lab/etf-flows/boot.js', 'application/javascript']]) {
      const r = page(path);
      expect(r.status).toBe(200); expect(r.headers.get('Content-Type')).toContain(type);
      expect(r.headers.get('Content-Security-Policy')).toBe(OWNER_PAGE_CSP);
      expect(r.headers.get('X-Robots-Tag')).toContain('noindex');
      expect(r.headers.get('Cache-Control')).toBe('no-store');
      expect(r.headers.get('X-Frame-Options')).toBe('DENY');
      expect([...r.headers.keys()].some((k) => k.startsWith('access-control-'))).toBe(false);
    }
    expect(OWNER_PAGE_CSP).toContain("script-src 'self'"); expect(OWNER_PAGE_CSP).not.toContain('unsafe');
    expect(OWNER_PAGE_CSP).toContain("connect-src 'self'"); expect(OWNER_PAGE_CSP).toContain("frame-ancestors 'none'");
  });
  it('the shell has no inline script, no data and no credential', () => {
    expect(OWNER_PAGE_HTML).not.toMatch(/<script>(?!<)/);
    expect([...OWNER_PAGE_HTML.matchAll(/<script\b[^>]*>/g)].every((m) => / src="\/research-lab\/etf-flows\//.test(m[0]))).toBe(true);
    expect(OWNER_PAGE_HTML).not.toMatch(/Bearer|Authorization|ADMIN_TOKEN|localStorage|sessionStorage|style="|\son[a-z]+="/);
  });
  it('the boot script uses the same-origin live source only', async () => {
    const boot = await page('/research-lab/etf-flows/boot.js').text();
    expect(boot).toContain('EtfFlows.liveSource(');
    expect(boot).not.toMatch(/Authorization|Bearer|http/);
  });
  it('unknown sub-paths are 404, non-GET is 405, other paths are not handled', () => {
    expect(page('/research-lab/etf-flows/x.js').status).toBe(404);
    expect(page('/research-lab/etf-flows', 'POST').status).toBe(405);
    expect(page('/research-lab')).toBe(null);
    expect(page('/research-lab/etf-flowsX')).toBe(null);
  });
  it('the vendored module matches its recorded CryptoPulseV2 hashes and carries no credential', () => {
    const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
    expect(ETF_UI_SOURCE.repo).toBe('quiquandon-oss/CryptoPulseV2');
    expect(ETF_UI_SOURCE.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(sha(ETF_UI_JS)).toBe(ETF_UI_SOURCE.js_sha256);
    expect(sha(ETF_UI_CSS)).toBe(ETF_UI_SOURCE.css_sha256);
    expect(ETF_UI_JS).toContain('function liveSource');
    expect(ETF_UI_JS).toContain("credentials: 'same-origin'");
    expect(ETF_UI_JS).not.toMatch(/Authorization|Bearer|localStorage|sessionStorage|ADMIN_TOKEN/);
  });
});
