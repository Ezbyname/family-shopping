// tests/sec-auth-c-group.test.mjs — PROD-AUTH-002 Suite C: family manual-price isolation (D2).
import { reset, state, call, bearer, TOKEN, UID, GROUP_A, GROUP_B, BC_MANUAL, BC_OFFICIAL, makeRunner,
         syntheticVerifier, protectedDataReads, membershipReads, baseDb } from './_sec-harness.mjs';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests } from '../api/_auth.js';
import prices, { _resetStoreCache } from '../api/prices.js';

const R = makeRunner('Suite C — Group isolation (D2)');
const fresh = (opts) => { reset(opts); __resetAdminTokenForTests(); _resetStoreCache(); __setIdTokenVerifierForTests(syntheticVerifier); };
const manualReads = () => protectedDataReads().filter(r => r.path.startsWith('manualPrices'));
const bodyText = r => JSON.stringify(r.body);

await R.t('C-01', 'verified member reads group manual prices (membership checked first, then one authed read)', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_A }, headers: bearer(TOKEN.alice) });
  const order = state.reads.filter(x => /^(groups|manualPrices)/.test(x.path)).map(x => x.path.split('/')[0]);
  return { ok: r.status === 200 && r.body.source === 'manual' && r.body.prices[0]?.displayPrice === 21.5 &&
               membershipReads().length === 1 && membershipReads()[0].path === `groups/${GROUP_A}/members/${UID.alice}` &&
               manualReads().length === 1 && manualReads()[0].path === `manualPrices/${GROUP_A}/${BC_MANUAL}` &&
               manualReads()[0].authed && order[0] === 'groups' && r.body.protectedComplete === true,
           detail: order.join('>') };
});
await R.t('C-02', 'verified NON-member requests another group → 403, ZERO manualPrices reads, no data', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_B }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 403 && r.body.error === 'forbidden' && manualReads().length === 0 &&
               membershipReads().length === 1 && state.writes.length === 0 && !bodyText(r).includes('Bob Shop') };
});
// Option B (Owner, 2026-11-26): was 401; now public-only 200 — still zero membership
// and zero manual reads, and the group's manual row is NOT returned.
await R.t('C-03', 'absent header with groupId → public-only, zero membership and zero manual reads, no group data', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_A } });
  return { ok: r.status === 200 && r.body.protectedComplete === false && r.body.protectedStatus?.manual === 'public_only' &&
               r.body.prices.length === 0 && !bodyText(r).includes('Corner Shop') &&
               manualReads().length === 0 && membershipReads().length === 0 && state.writes.length === 0 };
});
await R.t('C-04', 'invalid groupId formats → 400 before auth, zero reads', async () => {
  fresh();
  const bad = ['12345', '1234567', 'abcdef', '../111111', '111111/x', '11111.', '%2e%2e', 'test-group', ['111111', '222222']];
  const rs = [];
  for (const groupId of bad) rs.push(await call(prices, { query: { barcode: BC_MANUAL, groupId }, headers: bearer(TOKEN.alice) }));
  return { ok: rs.every(r => r.status === 400 && r.body.error === 'invalid_identifier') &&
               manualReads().length === 0 && membershipReads().length === 0 && state.verifyCalls === 0,
           detail: rs.map(r => r.status).join(',') };
});
await R.t('C-05', 'membership lookup cannot be performed (no service-account token) → manual NOT read, unavailable', async () => {
  fresh({ oauthMode: 'fail400' });
  const r = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_A }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 200 && r.body.protectedComplete === false && r.body.protectedStatus.manual === 'unavailable' &&
               manualReads().length === 0 && r.body.prices.length === 0 && state.reads.every(x => !x.path.startsWith('groups')),
           detail: JSON.stringify(r.body.protectedStatus) };
});
await R.t('C-06', 'membership lookup error (HTTP 500) → fail closed: manual NOT read, reported unavailable', async () => {
  fresh({ failPaths: ['groups/'] });
  const r = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_A }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 200 && r.body.protectedStatus.manual === 'unavailable' && manualReads().length === 0 &&
               r.body.protectedComplete === false };
});
await R.t('C-07', 'membership removed before a subsequent request → second request 403, no manual read (no caching)', async () => {
  fresh();
  const r1 = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_A }, headers: bearer(TOKEN.alice) });
  const firstManual = manualReads().length;
  delete state.db.groups[GROUP_A].members[UID.alice];
  const before = manualReads().length;
  const r2 = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_A }, headers: bearer(TOKEN.alice) });
  return { ok: r1.status === 200 && firstManual === 1 && r2.status === 403 && manualReads().length === before,
           detail: `${r1.status}->${r2.status}` };
});
await R.t('C-08', 'manual rows are allowlisted: no submittedByUserId/groupId/note/avatar fields', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_A }, headers: bearer(TOKEN.alice) });
  const row = r.body.prices[0] || {};
  const forbidden = ['submittedByUserId', 'groupId', 'note', 'submittedByAvatarValue', 'userId', 'submittedBy'];
  return { ok: row.price === 21.5 && forbidden.every(k => !(k in row)) && !bodyText(r).includes('GROUP-A-PRIVATE-NOTE') &&
               !bodyText(r).includes(UID.alice) && row.submittedByDisplayName === 'Alice',
           detail: Object.keys(row).join(',') };
});
await R.t('C-09', 'manual layer not consulted when official prices exist (status not_needed, zero manual reads)', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_OFFICIAL, groupId: GROUP_A }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 200 && r.body.protectedStatus.manual === 'not_needed' && manualReads().length === 0 &&
               r.body.protectedComplete === true };
});
await R.t('C-10', 'search mode with a non-member groupId → 403 before OFF search and before any read', async () => {
  fresh();
  const r = await call(prices, { query: { q: 'milk', groupId: GROUP_B }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 403 && manualReads().length === 0 && state.offCalls === 0 };
});
await R.t('C-11', 'member manual read fails (HTTP 500) → reported unavailable, not presented as complete', async () => {
  fresh({ failPaths: ['manualPrices/'] });
  const r = await call(prices, { query: { barcode: BC_MANUAL, groupId: GROUP_A }, headers: bearer(TOKEN.alice) });
  return { ok: r.status === 200 && r.body.protectedStatus.manual === 'unavailable' && r.body.protectedComplete === false };
});

R.finish();
