// tests/sec-auth-f-backend-down.test.mjs — PROD-AUTH-002 Suite F: service-account auth unavailable
// (simulates the observed Production state: OAuth token exchange → HTTP 400).
import { reset, state, call, bearer, TOKEN, UID, GROUP_A, BC_OFFICIAL, BC_OTHER, BC_MANUAL, makeRunner,
         syntheticVerifier, protectedDataReads, unauthProtectedAttempts } from './_sec-harness.mjs';
import { __resetAdminTokenForTests, ADMIN_TOKEN_FAILURE_BACKOFF_MS, getAdminToken } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests } from '../api/_auth.js';
import prices, { _resetStoreCache } from '../api/prices.js';
import basket from '../api/basket-compare.js';

const R = makeRunner('Suite F — Backend (service-account) authentication unavailable');
const down = () => { reset({ oauthMode: 'fail400' }); __resetAdminTokenForTests(); _resetStoreCache(); __setIdTokenVerifierForTests(syntheticVerifier); };

await R.t('F-01', 'public barcode lookup still works (unauthenticated public reads)', async () => {
  down(); const r = await call(prices, { query: { barcode: BC_OFFICIAL } });
  return { ok: r.status === 200 && r.body.prices.length === 2 && !('protectedStatus' in r.body) && protectedDataReads().length === 0 };
});
await R.t('F-02', 'public name search still works', async () => {
  down(); const r = await call(prices, { query: { q: 'milk' } });
  return { ok: r.status === 200 && r.body.results.length >= 1 && r.body.results[0].prices.length === 1 && !('protectedStatus' in r.body) };
});
await R.t('F-03', 'public basket comparison still works', async () => {
  down(); const r = await call(basket, { method: 'POST', body: { items: [{ barcode: BC_OFFICIAL, quantity: 1 }, { barcode: BC_OTHER, quantity: 1 }] } });
  return { ok: r.status === 200 && r.body.results.length === 2 && r.body.results[0].total === 13 };
});
await R.t('F-04', 'protected override read fails closed: no unauthenticated attempt, status unavailable, not complete', async () => {
  down();
  const r = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.alice }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 200 && unauthProtectedAttempts().length === 0 && protectedDataReads().length === 0 &&
               r.body.protectedStatus.overrides === 'unavailable' && r.body.protectedComplete === false &&
               r.body.prices.every(p => p.override === null) && r.body.prices.length === 2 };
});
await R.t('F-05', 'protected family layer fails closed: no membership/manual attempt, prices not presented as complete', async () => {
  down();
  const r = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_A, userId: UID.alice }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 200 && unauthProtectedAttempts().length === 0 &&
               r.body.protectedStatus.manual === 'unavailable' && r.body.protectedStatus.overrides === 'unavailable' &&
               r.body.protectedComplete === false && r.body.source === 'none',
           detail: JSON.stringify(r.body.protectedStatus) };
});
await R.t('F-06', 'search mode with protected scope while backend down → results returned, protectedComplete false', async () => {
  down();
  const r = await call(prices, { query: { q: 'milk', userId: UID.alice }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 200 && r.body.results.length >= 1 && r.body.protectedComplete === false &&
               unauthProtectedAttempts().length === 0 };
});
await R.t('F-07', 'no token-refresh storm: 10 requests (many reads each) → exactly 1 OAuth exchange within the backoff window', async () => {
  down();
  for (let i = 0; i < 5; i++) await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.alice }, headers: bearer(TOKEN.alice) });
  for (let i = 0; i < 5; i++) await call(basket, { method: 'POST', body: { items: [{ barcode: BC_OFFICIAL }, { barcode: BC_OTHER }] } });
  return { ok: state.oauthCalls === 1, detail: `oauthCalls=${state.oauthCalls}` };
});
await R.t('F-08', 'after the backoff window the exchange is retried once (recovery possible, still bounded)', async () => {
  down();
  await getAdminToken(); await getAdminToken();
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + ADMIN_TOKEN_FAILURE_BACKOFF_MS + 1_000;
    state.oauthMode = 'ok';
    const t1 = await getAdminToken(); const t2 = await getAdminToken();
    return { ok: state.oauthCalls === 2 && t1 === state.adminToken && t2 === state.adminToken, detail: `oauthCalls=${state.oauthCalls}` };
  } finally { Date.now = realNow; }
});
await R.t('F-09', 'OAuth exchange throwing (network error) is handled the same way: bounded, fail closed', async () => {
  reset({ oauthMode: 'throw' }); __resetAdminTokenForTests(); _resetStoreCache();
  const r1 = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.alice }, headers: bearer(TOKEN.alice) });
  const r2 = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.alice }, headers: bearer(TOKEN.alice) });
  return { ok: r1.status === 200 && r2.status === 200 && r1.body.protectedComplete === false &&
               state.oauthCalls === 1 && unauthProtectedAttempts().length === 0 };
});

R.finish();
