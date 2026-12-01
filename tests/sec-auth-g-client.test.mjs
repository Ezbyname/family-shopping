// tests/sec-auth-g-client.test.mjs — PROD-AUTH-002 Suite G: client integration.
// Runs the REAL js/api-auth.js with a fake Firebase Auth session and a recording
// fetch, plus static checks that app.js routes every protected-scope call through it.
import { readFileSync } from 'node:fs';
import { makeRunner, captured } from './_sec-harness.mjs';
import { fetchWithProtectedScope, stripProtectedParams, hasProtectedParams, getAuthHeader, sessionUid,
         bodyProtectedIncomplete } from '../js/api-auth.js';

const R = makeRunner('Suite G — Client integration');
const TOK = 'client-id-token-AAAAAAAAAAAAAAAA', TOK2 = 'client-id-token-REFRESHED-BBBBBBB';

function fakeAuth({ uid = 'clientUid000000000000000001', throws = false, signedOut = false } = {}) {
  const calls = [];
  return { calls, currentUser: signedOut ? null : {
    uid, getIdToken: async force => { calls.push(!!force); if (throws) throw new Error('network'); return force ? TOK2 : TOK; } } };
}
function recFetch(statuses) {
  const log = []; let i = 0;
  const f = async (url, init = {}) => {
    log.push({ url, headers: { ...(init.headers || {}) }, body: init.body });
    const status = statuses[Math.min(i++, statuses.length - 1)];
    return { ok: status >= 200 && status < 300, status, json: async () => ({}) };
  };
  f.log = log; return f;
}
const URL_P = '/api/prices?barcode=7290004131074&userId=clientUid000000000000000001&groupId=111111&lat=32&lng=34';
const req = url => ({ protectedReq: { url, init: { signal: 'S' } }, publicReq: { url: stripProtectedParams(url), init: { signal: 'S' } } });
const noTokenInUrls = f => f.log.every(c => !c.url.includes(TOK) && !c.url.includes(TOK2));

await R.t('G-01', 'valid session → ID token attached ONLY as Authorization: Bearer; one request; URL has no token', async () => {
  const auth = fakeAuth(), f = recFetch([200]);
  const r = await fetchWithProtectedScope({ fetchImpl: f, auth, ...req(URL_P) });
  return { ok: f.log.length === 1 && f.log[0].headers.Authorization === `Bearer ${TOK}` && f.log[0].url === URL_P &&
               noTokenInUrls(f) && r.protectedIncomplete === false && auth.calls.join() === 'false' };
});
await R.t('G-02', 'no signed-in user → public request (userId/groupId stripped), marked incomplete, no header', async () => {
  const auth = fakeAuth({ signedOut: true }), f = recFetch([200]);
  const r = await fetchWithProtectedScope({ fetchImpl: f, auth, ...req(URL_P) });
  return { ok: f.log.length === 1 && !f.log[0].headers.Authorization && !/userId|groupId/.test(f.log[0].url) &&
               f.log[0].url.includes('barcode=7290004131074') && f.log[0].url.includes('lat=32') &&
               r.protectedIncomplete === true && r.reason === 'no_session' };
});
await R.t('G-03', '401 → exactly one forced token refresh + retry; success is complete (2 requests)', async () => {
  const auth = fakeAuth(), f = recFetch([401, 200]);
  const r = await fetchWithProtectedScope({ fetchImpl: f, auth, ...req(URL_P) });
  return { ok: f.log.length === 2 && auth.calls.join() === 'false,true' && f.log[1].headers.Authorization === `Bearer ${TOK2}` &&
               r.protectedIncomplete === false && noTokenInUrls(f) };
});
await R.t('G-04', 'persistent 401 → public fallback; bounded at 3 requests; no loop', async () => {
  const auth = fakeAuth(), f = recFetch([401, 401, 200]);
  const r = await fetchWithProtectedScope({ fetchImpl: f, auth, ...req(URL_P) });
  return { ok: f.log.length === 3 && !f.log[2].headers.Authorization && !/userId|groupId/.test(f.log[2].url) &&
               r.protectedIncomplete === true && r.reason === 'auth_failed' };
});
await R.t('G-05', '403 (not owner / not member) → public fallback, no token refresh, 2 requests', async () => {
  const auth = fakeAuth(), f = recFetch([403, 200]);
  const r = await fetchWithProtectedScope({ fetchImpl: f, auth, ...req(URL_P) });
  return { ok: f.log.length === 2 && auth.calls.join() === 'false' && r.reason === 'forbidden' && r.protectedIncomplete === true };
});
await R.t('G-06', 'backend unavailable (5xx) → returned as-is, no retry; body protectedComplete:false detected', async () => {
  const auth = fakeAuth(), f = recFetch([503]);
  const r = await fetchWithProtectedScope({ fetchImpl: f, auth, ...req(URL_P) });
  return { ok: f.log.length === 1 && r.response.status === 503 &&
               bodyProtectedIncomplete({ protectedComplete: false }) === true &&
               bodyProtectedIncomplete({ protectedComplete: true }) === false && bodyProtectedIncomplete({}) === false };
});
await R.t('G-07', 'getIdToken failure → public fallback, no header sent', async () => {
  const auth = fakeAuth({ throws: true }), f = recFetch([200]);
  const r = await fetchWithProtectedScope({ fetchImpl: f, auth, ...req(URL_P) });
  return { ok: f.log.length === 1 && !f.log[0].headers.Authorization && r.protectedIncomplete === true };
});
await R.t('G-08', 'basket POST: Content-Type preserved, Bearer added; public fallback body has no groupId', async () => {
  const auth = fakeAuth(), f = recFetch([403, 200]);
  const payload = { items: [{ barcode: '7290004131074' }], groupId: '111111' };
  const { groupId: _g, ...pub } = payload;
  const mk = b => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  await fetchWithProtectedScope({ fetchImpl: f, auth,
    protectedReq: { url: '/api/basket-compare', init: mk(payload) }, publicReq: { url: '/api/basket-compare', init: mk(pub) } });
  return { ok: f.log[0].headers['Content-Type'] === 'application/json' && f.log[0].headers.Authorization === `Bearer ${TOK}` &&
               JSON.parse(f.log[0].body).groupId === '111111' && !('groupId' in JSON.parse(f.log[1].body)) &&
               !f.log[1].headers.Authorization };
});
await R.t('G-09', 'identity comes from the active Firebase session (sessionUid / getAuthHeader)', async () => {
  const a = fakeAuth({ uid: 'sessionUidXYZ' });
  return { ok: sessionUid(a) === 'sessionUidXYZ' && sessionUid(fakeAuth({ signedOut: true })) === '' &&
               (await getAuthHeader(fakeAuth({ signedOut: true }))) === null &&
               hasProtectedParams(URL_P) && !hasProtectedParams('/api/prices?q=milk') &&
               stripProtectedParams('/api/prices?barcode=1&userId=u&groupId=g') === '/api/prices?barcode=1' };
});
await R.t('G-10', 'module emits no diagnostics containing tokens', async () => {
  return { ok: !captured.some(l => l.includes(TOK) || l.includes(TOK2)) };
});

// ── Static wiring checks on the real app.js / sw.js ──────────────────────────
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const sw  = readFileSync(new URL('../sw.js',  import.meta.url), 'utf8');
await R.t('G-11', 'app.js: every protected-scope call goes through fetchWithProtectedScope (3 call sites)', async () => {
  const n = (app.match(/fetchWithProtectedScope\(\{/g) || []).length;
  const rawUserId = /userId=\$\{encodeURIComponent\(myId\)\}/.test(app);
  // BC-23D: the family argument is famGroup = groupId unless a confirmed denial is in effect.
  const pdUsesSession = /_radiusExplicitlySet, _nearbyRadius, sessionUid\(auth\), (groupId|famGroup)\b/.test(app) &&
    (!/sessionUid\(auth\), famGroup/.test(app) ||
     /const famGroup = \(groupId && membershipState\(auth, groupId\) !== 'denied'\) \? groupId : '';/.test(app));
  const rawBasketWithGroup = /fetch\('\/api\/basket-compare'[\s\S]{0,200}JSON\.stringify\(payload\)/.test(app);
  return { ok: n === 3 && !rawUserId && pdUsesSession && !rawBasketWithGroup, detail: `sites=${n}` };
});
await R.t('G-12', 'app.js: no ID token placed in a URL or logged; public search calls unchanged', async () => {
  const tokenInUrl = /[?&](idToken|access_token|token)=\$\{/.test(app);
  const logsToken  = /console\.\w+\([^)]*(getIdToken|idToken)/.test(app);
  const publicSearchPlain = app.includes('const res  = await fetch(`/api/prices?q=${encodeURIComponent(q)}`);');
  return { ok: !tokenInUrl && !logsToken && publicSearchPlain };
});
await R.t('G-13', 'sw.js precaches /js/api-auth.js (offline module import keeps working)', async () => {
  return { ok: sw.includes("'/js/api-auth.js'") };
});

R.finish();
