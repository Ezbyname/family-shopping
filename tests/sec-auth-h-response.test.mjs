// tests/sec-auth-h-response.test.mjs — PROD-AUTH-002 Suite H: security response validation.
import { readFileSync } from 'node:fs';
import { reset, state, call, bearer, TOKEN, UID, GROUP_A, GROUP_B, BC_OFFICIAL, BC_MANUAL, BC_OTHER, makeRunner,
         syntheticVerifier, captured } from './_sec-harness.mjs';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests } from '../api/_auth.js';
import prices, { _resetStoreCache } from '../api/prices.js';
import basket from '../api/basket-compare.js';
import { manualPrice } from './_sec-harness.mjs';
import * as lkg from '../api/_search-lkg-config.js';

const R = makeRunner('Suite H — Security response validation');
const fresh = (o) => { reset(o); __resetAdminTokenForTests(); _resetStoreCache(); __setIdTokenVerifierForTests(syntheticVerifier); };

// A matrix of authorized + unauthorized requests; every body is collected.
async function matrix() {
  const bodies = [];
  const q = async (query, headers = {}) => bodies.push((await call(prices, { query, headers })).body);
  const b = async (body, headers = {}) => bodies.push((await call(basket, { method: 'POST', body, headers })).body);
  await q({ barcode: BC_OFFICIAL, userId: UID.bob }, bearer(TOKEN.alice));
  await q({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.alice));
  await q({ barcode: BC_MANUAL, groupId: GROUP_B }, bearer(TOKEN.alice));
  await q({ barcode: BC_MANUAL, groupId: GROUP_A }, bearer(TOKEN.alice));
  await q({ barcode: BC_MANUAL, groupId: GROUP_A });
  await q({ q: 'milk', userId: UID.alice, groupId: GROUP_A }, bearer(TOKEN.alice));
  await q({ q: 'milk', userId: UID.bob }, bearer(TOKEN.alice));
  await b({ items: [{ barcode: BC_MANUAL }, { barcode: BC_OTHER }], groupId: GROUP_A }, bearer(TOKEN.alice));
  await b({ items: [{ barcode: BC_MANUAL }], groupId: GROUP_B }, bearer(TOKEN.alice));
  bodies.push((await call(manualPrice, { method: 'POST', body: { barcode: GROUP_A, price: 1, chainName: 'x' } })).body);
  return bodies.map(x => JSON.stringify(x));
}

await R.t('H-01', 'no unauthorized override returned anywhere (bob\'s override/reason never reaches alice)', async () => {
  fresh(); const all = (await matrix()).join('\n');
  return { ok: !all.includes('BOB-PRIVATE-REASON') && !all.includes('"overridePrice":1.11') && !all.includes('ALICE-PRIVATE-REASON') };
});
await R.t('H-02', 'no unnecessary identity metadata (user ids, group ids, notes, other group data) in any response', async () => {
  fresh(); const all = (await matrix()).join('\n');
  return { ok: !all.includes(UID.alice) && !all.includes(UID.bob) && !all.includes('submittedByUserId') &&
               !all.includes('GROUP-A-PRIVATE-NOTE') && !all.includes('GROUP-B-PRIVATE-NOTE') && !all.includes('Bob Shop') &&
               !all.includes('"groupId"') };
});
await R.t('H-03', 'internal exception text not exposed (barcode-mode read failure → generic error code)', async () => {
  fresh({ failPaths: ['prices/'] });
  const r = await call(prices, { query: { barcode: BC_OFFICIAL } });
  const t = JSON.stringify(r.body);
  return { ok: r.body.error === 'price_lookup_failed' && !t.includes('REST HTTP') && !t.includes('sec-test-db') };
});
await R.t('H-04', 'search-mode and manual-price error paths use generic codes (source check)', async () => {
  const src = readFileSync(new URL('../api/prices.js', import.meta.url), 'utf8');
  const mp  = readFileSync(new URL('../api/health.js', import.meta.url), 'utf8').match(/if \(req\.query\?\.gone[\s\S]*?\n  \}\r?\n/)[0];
  return { ok: !/error:\s*e\.message/.test(src) && src.includes("error: 'search_failed'") && !/e\.message/.test(mp.replace(/^\s*\/\/.*$/gm, '')) };
});
await R.t('H-05', 'no ID token, admin access token, JWT assertion or private key in any response or log line', async () => {
  fresh(); const bodies = (await matrix()).join('\n');
  const logs = captured.join('\n');
  const key = process.env.FIREBASE_PRIVATE_KEY;
  const keyBody = key.split('\n').filter(l => l && !l.startsWith('-----'))[1];
  const secrets = [...Object.values(TOKEN), state.adminToken, 'BEGIN PRIVATE KEY', keyBody];
  const leaks = secrets.filter(s => bodies.includes(s) || logs.includes(s));
  const jwt = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./;
  return { ok: leaks.length === 0 && !jwt.test(bodies) && !jwt.test(logs) && !/Bearer\s+\S/.test(logs),
           detail: leaks.length ? `leaks=${leaks.length}` : `bodies+${captured.length} log lines scanned` };
});
await R.t('H-06', 'rejection bodies are minimal (error + message [+ echo of public barcode/query]) ', async () => {
  fresh();
  const r1 = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.bob }, headers: bearer(TOKEN.alice) });
  const r2 = await call(basket, { method: 'POST', body: { items: [{ barcode: BC_OFFICIAL }], groupId: GROUP_B }, headers: bearer(TOKEN.alice) });
  return { ok: Object.keys(r1.body).sort().join(',') === 'barcode,error,message' &&
               Object.keys(r2.body).sort().join(',') === 'error,message' };
});
await R.t('H-07', 'both LKG persistence approval gates remain FALSE', async () => {
  return { ok: lkg.SEARCH_LKG_PERSISTENCE_APPROVED === false && lkg.PICKER_LKG_PERSISTENCE_APPROVED === false };
});
await R.t('H-08', 'no DB writes across the whole request matrix', async () => {
  fresh(); await matrix();
  return { ok: state.writes.length === 0 };
});

R.finish();
