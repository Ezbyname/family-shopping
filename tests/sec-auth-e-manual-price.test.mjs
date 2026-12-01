// tests/sec-auth-e-manual-price.test.mjs — PROD-AUTH-002 Suite E: /api/manual-price disabled (D4).
import { readFileSync } from 'node:fs';
import { reset, state, call, bearer, TOKEN, UID, GROUP_A, BC_MANUAL, makeRunner, syntheticVerifier, captured } from './_sec-harness.mjs';
import { __setIdTokenVerifierForTests } from '../api/_auth.js';
import manualPrice from '../api/manual-price.js';

const R = makeRunner('Suite E — Disabled manual-price write endpoint (D4)');
__setIdTokenVerifierForTests(syntheticVerifier);
const validBody = { barcode: GROUP_A, price: '9.90', chainName: 'X', userId: UID.alice, groupId: GROUP_A, submittedBy: 'spoof' };
const disabled = r => r.status === 410 && r.body?.error === 'endpoint_disabled';
const noSideEffects = () => state.reads.length === 0 && state.writes.length === 0 && state.oauthCalls === 0 && state.verifyCalls === 0;

await R.t('E-01', 'unauthenticated POST with a valid-looking body → 410, zero reads/writes, no token exchange', async () => {
  reset(); const r = await call(manualPrice, { method: 'POST', body: validBody });
  return { ok: disabled(r) && noSideEffects() };
});
await R.t('E-02', 'authenticated POST (valid member token) cannot activate it → 410, zero reads/writes', async () => {
  reset(); const r = await call(manualPrice, { method: 'POST', body: { ...validBody, barcode: BC_MANUAL }, headers: bearer(TOKEN.alice) });
  return { ok: disabled(r) && noSideEffects() };
});
await R.t('E-03', 'malformed inputs (bad JSON, empty, huge, GET/PUT/DELETE) → 410, zero side effects', async () => {
  reset();
  const rs = [
    await call(manualPrice, { method: 'POST', body: '{not json' }),
    await call(manualPrice, { method: 'POST', body: undefined }),
    await call(manualPrice, { method: 'POST', body: { barcode: '1'.repeat(5000), price: -1 } }),
    await call(manualPrice, { method: 'GET' }),
    await call(manualPrice, { method: 'PUT', body: validBody }),
    await call(manualPrice, { method: 'DELETE' }),
  ];
  return { ok: rs.every(disabled) && noSideEffects(), detail: rs.map(r => r.status).join(',') };
});
await R.t('E-04', 'Firebase Admin is never initialized by the endpoint', async () => {
  const { getApps } = await import('firebase-admin/app');
  return { ok: getApps().length === 0, detail: `apps=${getApps().length}` };
});
await R.t('E-05', 'controlled output: no internal exception text, no echo of submitted data', async () => {
  reset(); const r = await call(manualPrice, { method: 'POST', body: validBody });
  const t = JSON.stringify(r.body);
  return { ok: Object.keys(r.body).sort().join(',') === 'error,message' && !t.includes('detail') &&
               !t.includes('spoof') && !t.includes(UID.alice) && !captured.some(l => l.includes('spoof')) };
});
await R.t('E-06', 'source no longer references getDB / db.ref / .set( (static containment check)', async () => {
  const src = readFileSync(new URL('../api/manual-price.js', import.meta.url), 'utf8')
    .split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  return { ok: !/getDB|\.ref\(|\.set\(|restGet|getAdminToken/.test(src) };
});
await R.t('E-07', 'OPTIONS preflight → 204 with no side effects', async () => {
  reset(); const r = await call(manualPrice, { method: 'OPTIONS' });
  return { ok: r.status === 204 && noSideEffects() };
});

R.finish();
