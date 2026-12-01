// tests/sec-auth-b-personal.test.mjs — PROD-AUTH-002 Suite B: personal override isolation (D1).
import { reset, state, call, bearer, TOKEN, UID, BC_OFFICIAL, makeRunner, syntheticVerifier,
         protectedDataReads, membershipReads, unauthProtectedAttempts } from './_sec-harness.mjs';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests } from '../api/_auth.js';
import prices, { _resetStoreCache } from '../api/prices.js';

const R = makeRunner('Suite B — Personal data isolation (D1)');
const fresh = () => { reset(); __resetAdminTokenForTests(); _resetStoreCache(); __setIdTokenVerifierForTests(syntheticVerifier); };
const zero = () => protectedDataReads().length === 0 && membershipReads().length === 0 && state.writes.length === 0;
const bodyText = r => JSON.stringify(r.body);

await R.t('B-01', 'authenticated user reads OWN overrides (exactly one authed read of own path)', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.alice }, headers: bearer(TOKEN.alice) });
  const reads = protectedDataReads();
  return { ok: r.status === 200 && r.body.prices.find(p => p._key === '1_1')?.displayPrice === 8.5 &&
               reads.length === 1 && reads[0].path === `userPriceOverrides/${UID.alice}/${BC_OFFICIAL}` && reads[0].authed };
});
await R.t('B-02', 'user A requests user B overrides → 403, ZERO protected reads, no B data', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.bob }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 403 && r.body.error === 'forbidden' && zero() && !bodyText(r).includes('1.11') &&
               !bodyText(r).includes('BOB-PRIVATE') };
});
// Option B (Owner, 2026-11-26): was 401; now public-only 200 with no B data.
await R.t('B-03', 'unauthenticated request with userId (no header) → public-only, ZERO protected reads, no B data', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.bob } });
  return { ok: r.status === 200 && r.body.protectedComplete === false && r.body.protectedStatus?.overrides === 'public_only' &&
               !bodyText(r).includes('BOB-PRIVATE') && r.body.prices.every(p => p.override === null && p.displayPrice === p.price) &&
               zero() && unauthProtectedAttempts().length === 0 };
});
await R.t('B-04', 'invalid userId formats → 400 before authentication, zero reads', async () => {
  fresh();
  const bad = ['a b', 'x'.repeat(129), 'abc$', 'abc#1', 'abc[0]', 'a.b', ['a', 'b']];
  const rs = [];
  for (const userId of bad) rs.push(await call(prices, { query: { barcode: BC_OFFICIAL, userId }, headers: bearer(TOKEN.alice) }));
  return { ok: rs.every(r => r.status === 400 && r.body.error === 'invalid_identifier') && zero() && state.verifyCalls === 0,
           detail: rs.map(r => r.status).join(',') };
});
await R.t('B-05', 'path-separator userId (bob/x, %2F) → 400, zero reads', async () => {
  fresh();
  const rs = [await call(prices, { query: { barcode: BC_OFFICIAL, userId: `${UID.bob}/${BC_OFFICIAL}` }, headers: bearer(TOKEN.alice) }),
              await call(prices, { query: { barcode: BC_OFFICIAL, userId: `${UID.bob}%2F1` }, headers: bearer(TOKEN.alice) })];
  return { ok: rs.every(r => r.status === 400) && zero() };
});
await R.t('B-06', 'path-traversal userId (../userPriceOverrides/<bob>) → 400, zero reads, nothing outside own path', async () => {
  fresh();
  const rs = [];
  for (const userId of [`../userPriceOverrides/${UID.bob}`, '..', '%2e%2e', `..%2F${UID.bob}`, '..\\x'])
    rs.push(await call(prices, { query: { barcode: BC_OFFICIAL, userId }, headers: bearer(TOKEN.alice) }));
  return { ok: rs.every(r => r.status === 400) && zero(), detail: rs.map(r => r.status).join(',') };
});
await R.t('B-07', 'search mode (?q=) with another user\'s userId → 403, ZERO protected reads (no OFF call)', async () => {
  fresh();
  const r = await call(prices, { query: { q: 'milk', userId: UID.bob }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 403 && zero() && state.offCalls === 0 };
});
await R.t('B-08', 'search mode with own userId → authed own-path reads only', async () => {
  fresh();
  const r = await call(prices, { query: { q: 'milk', userId: UID.alice }, headers: bearer(TOKEN.alice) });
  const reads = protectedDataReads();
  return { ok: r.status === 200 && reads.length >= 1 &&
               reads.every(x => x.authed && x.path.startsWith(`userPriceOverrides/${UID.alice}/`)) &&
               r.body.protectedComplete === true,
           detail: reads.map(x => x.path).join(';') };
});
await R.t('B-09', 'override in response is allowlisted: {overridePrice, updatedAt} only — no reason/createdAt/raw record', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.alice }, headers: bearer(TOKEN.alice) });
  const ov = r.body.prices.find(p => p._key === '1_1')?.override;
  return { ok: ov && Object.keys(ov).sort().join(',') === 'overridePrice,updatedAt' &&
               !bodyText(r).includes('ALICE-PRIVATE-REASON'),
           detail: JSON.stringify(ov) };
});
await R.t('B-10', 'array-valued userId (?userId=a&userId=b) → 400, zero reads', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_OFFICIAL, userId: [UID.alice, UID.bob] }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 400 && zero() };
});

R.finish();
