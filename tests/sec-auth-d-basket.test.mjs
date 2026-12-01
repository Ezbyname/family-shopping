// tests/sec-auth-d-basket.test.mjs — PROD-AUTH-002 Suite D: basket comparison authorization (D3).
import { reset, state, call, bearer, TOKEN, GROUP_A, GROUP_B, BC_OFFICIAL, BC_OTHER, BC_MANUAL, makeRunner,
         syntheticVerifier, protectedDataReads, membershipReads, unauthProtectedAttempts } from './_sec-harness.mjs';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests } from '../api/_auth.js';
import basket from '../api/basket-compare.js';

const R = makeRunner('Suite D — Basket comparison (D3)');
const fresh = (opts) => { reset(opts); __resetAdminTokenForTests(); __setIdTokenVerifierForTests(syntheticVerifier); };
const items = [
  { barcode: BC_OFFICIAL, name: 'Milk',   quantity: 2 },
  { barcode: BC_OTHER,    name: 'Bread',  quantity: 1 },
  { barcode: BC_MANUAL,   name: 'Cheese', quantity: 1 },
];
const post = (body, headers = {}) => call(basket, { method: 'POST', body, headers });
const manualReads = () => protectedDataReads().filter(r => r.path.startsWith('manualPrices'));
const priceReads  = () => state.reads.filter(r => r.path.startsWith('prices/'));

await R.t('D-01', 'public comparison without groupId: 200, no token needed, zero protected reads, correct totals/ranking', async () => {
  fresh();
  const r = await post({ items });
  const [first, second] = r.body.results;
  return { ok: r.status === 200 && state.verifyCalls === 0 && protectedDataReads().length === 0 &&
               membershipReads().length === 0 && !('protectedStatus' in r.body) &&
               r.body.results.length === 2 &&
               first.chainId === '1' && first.total === 23 && first.availableItems === 2 &&     // 2×10 + 3
               first.missingItems.length === 1 && first.missingItems[0].barcode === BC_MANUAL &&
               second.chainId === '2' && second.total === 24 && second.availableItems === 1 && second.missingItems.length === 2 &&
               r.body.itemsRequested === 3 && first.completeness === 67,
           detail: r.body.results.map(s => `${s.chainId}:${s.total}/${s.availableItems}`).join(' ') };
});
await R.t('D-02', 'authorized member comparison: membership first, manual read authed, manual item included', async () => {
  fresh();
  const r = await post({ items, groupId: GROUP_A }, bearer(TOKEN.alice));
  const manualStore = r.body.results.find(s => s.items.some(i => i.source === 'manual'));
  return { ok: r.status === 200 && membershipReads().length === 1 &&
               manualReads().length === 3 && manualReads().every(x => x.authed && x.path.startsWith(`manualPrices/${GROUP_A}/`)) &&
               r.body.protectedComplete === true && r.body.protectedStatus.manual === 'ok' && !!manualStore,
           detail: `manualReads=${manualReads().length}` };
});
await R.t('D-03', 'unauthorized (non-member) group comparison → 403 BEFORE any price read', async () => {
  fresh();
  const r = await post({ items, groupId: GROUP_B }, bearer(TOKEN.alice));
  return { ok: r.status === 403 && manualReads().length === 0 && priceReads().length === 0 && state.writes.length === 0 };
});
// Option B (Owner, 2026-11-26): was 401; now the PUBLIC comparison is returned
// (identical to a no-groupId request) with zero membership / manual reads.
await R.t('D-04', 'group comparison with absent header → public comparison, zero membership/manual reads', async () => {
  fresh();
  const pub = await post({ items });
  fresh();
  const r = await post({ items, groupId: GROUP_A });
  const strip = b => JSON.stringify({ ...b, protectedStatus: undefined, protectedComplete: undefined });
  return { ok: r.status === 200 && r.body.protectedComplete === false && r.body.protectedStatus?.manual === 'public_only' &&
               strip(r.body) === strip(pub.body) && manualReads().length === 0 &&
               state.reads.filter(x => x.path.startsWith('groups')).length === 0 &&
               state.writes.length === 0 && state.verifyCalls === 0 };
});
await R.t('D-05', 'invalid group identifiers → 400, zero reads', async () => {
  fresh();
  const rs = [];
  for (const groupId of ['../111111', '111111/members', 111111, 'abc', '1111111', { x: 1 }])
    rs.push(await post({ items, groupId }, bearer(TOKEN.alice)));
  return { ok: rs.every(r => r.status === 400) && state.reads.length === 0, detail: rs.map(r => r.status).join(',') };
});
await R.t('D-06', 'invalid barcodes are dropped; all-invalid basket → 400 with zero reads', async () => {
  fresh();
  const r1 = await post({ items: [{ barcode: '12' }, { barcode: '../x' }, { barcode: '0000000000000' }] });
  const n1 = state.reads.length;
  const r2 = await post({ items: [{ barcode: BC_OFFICIAL }, { barcode: '../evil' }] });
  return { ok: r1.status === 400 && n1 === 0 && r2.status === 200 && r2.body.itemsRequested === 1 &&
               state.reads.every(x => !x.path.includes('..') && !x.path.includes('evil')) };
});
await R.t('D-07', 'expired token with groupId → 401, zero reads', async () => {
  fresh();
  const r = await post({ items, groupId: GROUP_A }, bearer(TOKEN.expired));
  return { ok: r.status === 401 && state.reads.length === 0 };
});
await R.t('D-08', 'backend unavailable for member: public basket still computed, manual NOT read, reported incomplete', async () => {
  fresh({ oauthMode: 'fail400' });
  const r = await post({ items, groupId: GROUP_A }, bearer(TOKEN.alice));
  return { ok: r.status === 200 && r.body.results.length === 2 && r.body.results[0].total === 23 &&
               r.body.protectedComplete === false && r.body.protectedStatus.manual === 'unavailable' &&
               manualReads().length === 0 && unauthProtectedAttempts().length === 0 };
});
await R.t('D-09', 'partial basket counts and ordering unchanged vs public result for authorized member w/o manual data', async () => {
  fresh();
  delete state.db.manualPrices;
  const pub = await post({ items });
  const auth = await post({ items, groupId: GROUP_A }, bearer(TOKEN.alice));
  const strip = b => JSON.stringify(b.results);
  return { ok: pub.status === 200 && auth.status === 200 && strip(pub.body) === strip(auth.body) &&
               JSON.stringify(pub.body.summary) === JSON.stringify(auth.body.summary) };
});

R.finish();
