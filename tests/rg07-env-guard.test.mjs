// tests/rg07-env-guard.test.mjs — RG-07: server Firebase environment guard (fail closed).
// Negative controls: missing config, mixed client/server project, wrong DB endpoint, wrong
// credential project, deployment mapping. A rejected environment must make NO network request.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { firebaseEnvCheck, getDbUrl, getAdminToken, __resetAdminTokenForTests, PROD_FIREBASE_PROJECT, ISOLATED_TEST_PROJECT } from '../api/_firebase.js';
import { authenticateCaller } from '../api/_auth.js';
import prices, { _resetStoreCache } from '../api/prices.js';
import basket from '../api/basket-compare.js';
import health from '../api/health.js';

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('  ✅ ' + name); } catch (e) { fail++; console.log('  ❌ ' + name + ' — ' + e.message); } };
console.log('\n── Suite RG-07 — server Firebase environment guard ──');

const P = PROD_FIREBASE_PROJECT, A = ISOLATED_TEST_PROJECT;
const db = p => `https://${p}-default-rtdb.europe-west1.firebasedatabase.app`;
const sa = p => `svc@${p}.iam.gserviceaccount.com`;
const KEY = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
const isoPreview = (o = {}) => ({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'rg07-isolated', FIREBASE_PROJECT_ID: A, FIREBASE_DATABASE_URL: db(A), FIREBASE_CLIENT_EMAIL: sa(A), ...o });
const production = (o = {}) => ({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main', FIREBASE_PROJECT_ID: P, FIREBASE_DATABASE_URL: db(P), FIREBASE_CLIENT_EMAIL: sa(P), ...o });

await t('GUARD-01 isolated Preview with Project A config → accepted', () => {
  assert.deepEqual(firebaseEnvCheck(isoPreview()), { ok: true, projectId: A, enforced: true });
});
await t('GUARD-02 Production with Production config → accepted (all standard DB host forms, trailing slash)', () => {
  for (const u of [db(P), db(P) + '/', `https://${P}-default-rtdb.firebaseio.com`, `https://${P}.firebaseio.com/`])
    assert.equal(firebaseEnvCheck(production({ FIREBASE_DATABASE_URL: u })).ok, true, u);
});
await t('GUARD-03 missing configuration → rejected', () => {
  for (const k of ['FIREBASE_PROJECT_ID', 'FIREBASE_DATABASE_URL'])
    assert.equal(firebaseEnvCheck(isoPreview({ [k]: undefined })).reason, 'missing', k);
});
await t('GUARD-04 mixed project: isolated Preview inherits Production config → rejected', () => {
  assert.equal(firebaseEnvCheck(isoPreview({ FIREBASE_PROJECT_ID: P, FIREBASE_DATABASE_URL: db(P), FIREBASE_CLIENT_EMAIL: sa(P) })).reason, 'isolated_preview_requires_test_project');
  assert.equal(firebaseEnvCheck(isoPreview({ FIREBASE_DATABASE_URL: db(P) })).reason, 'db_project_mismatch');
  assert.equal(firebaseEnvCheck(isoPreview({ FIREBASE_CLIENT_EMAIL: sa(P) })).reason, 'credential_project_mismatch');
});
await t('GUARD-05 incorrect database endpoint → rejected', () => {
  for (const u of ['http://' + db(A).slice(8), db(A) + '/prices', db(A) + '?ns=x', 'https://evil.example', `https://${A}-default-rtdb.europe-west1.firebasedatabase.app.evil.com`, 'not a url'])
    assert.equal(firebaseEnvCheck(isoPreview({ FIREBASE_DATABASE_URL: u })).ok, false, u);
});
await t('GUARD-06 Production never runs on the test project; test project never in Production', () => {
  assert.equal(firebaseEnvCheck(production({ FIREBASE_PROJECT_ID: A, FIREBASE_DATABASE_URL: db(A), FIREBASE_CLIENT_EMAIL: sa(A) })).reason, 'production_requires_production_project');
  assert.equal(firebaseEnvCheck(production({ FIREBASE_PROJECT_ID: 'some-other-proj', FIREBASE_DATABASE_URL: db('some-other-proj'), FIREBASE_CLIENT_EMAIL: sa('some-other-proj') })).ok, false);
});
await t('GUARD-08 missing / other branch identifier with the test project → rejected; development allowed', () => {
  for (const ref of [undefined, '', 'main', 'rg07-isolated-x', 'fix/prod-auth-002-authorization'])
    assert.equal(firebaseEnvCheck(isoPreview({ VERCEL_GIT_COMMIT_REF: ref })).reason, 'test_project_requires_isolated_preview_branch', String(ref));
  assert.equal(firebaseEnvCheck(isoPreview({ VERCEL_ENV: 'development', VERCEL_GIT_COMMIT_REF: undefined })).ok, true);
});
await t('GUARD-07 outside Vercel (local tests) only presence is required — behaviour unchanged', () => {
  assert.equal(firebaseEnvCheck({ FIREBASE_PROJECT_ID: 'x', FIREBASE_DATABASE_URL: 'https://sec-test-db.invalid' }).ok, true);
  assert.equal(firebaseEnvCheck({}).ok, false);
});

// ── End-to-end: a rejected environment performs NO network request at all ──
const calls = [];
globalThis.fetch = async (u) => { calls.push(String(u).split('?')[0]); throw new Error('network must not be reached'); };
const mkRes = () => ({ statusCode: 200, body: null, headers: {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, setHeader(k, v) { this.headers[k] = v; }, end() { return this; } });
function setEnv(e) {
  for (const k of ['VERCEL_ENV', 'VERCEL_GIT_COMMIT_REF', 'FIREBASE_PROJECT_ID', 'FIREBASE_DATABASE_URL', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']) delete process.env[k];
  for (const [k, v] of Object.entries(e)) if (v !== undefined) process.env[k] = v;
  process.env.FIREBASE_PRIVATE_KEY = KEY;
  __resetAdminTokenForTests(); _resetStoreCache?.();
}
const BAD = {
  missing: isoPreview({ FIREBASE_DATABASE_URL: undefined }),
  inheritedProduction: isoPreview({ FIREBASE_PROJECT_ID: P, FIREBASE_DATABASE_URL: db(P), FIREBASE_CLIENT_EMAIL: sa(P) }),
  mixedDb: isoPreview({ FIREBASE_DATABASE_URL: db(P) }),
  wrongEndpoint: isoPreview({ FIREBASE_DATABASE_URL: 'https://evil.example' }),
  missingBranchId: isoPreview({ VERCEL_GIT_COMMIT_REF: undefined }),
};
for (const [name, env] of Object.entries(BAD)) {
  await t(`GUARD-E2E ${name}: prices / basket / health / token / verifier fail closed with zero network`, async () => {
    setEnv(env); calls.length = 0;
    const r1 = mkRes(); await prices({ method: 'GET', query: { barcode: '7290004131074', userId: 'u1', groupId: '111111' }, headers: { authorization: 'Bearer ' + 'x'.repeat(40) } }, r1);
    const r2 = mkRes(); await basket({ method: 'POST', body: { items: [{ barcode: '7290004131074' }], groupId: '111111' }, headers: {} }, r2);
    const r3 = mkRes(); await health({ method: 'GET', headers: {} }, r3);
    const tok = await getAdminToken();
    const a = await authenticateCaller({ headers: { authorization: 'Bearer ' + 'y'.repeat(40) } });
    assert.equal(getDbUrl(), null);
    assert.equal(r1.statusCode, 503); assert.equal(r2.statusCode, 503); assert.equal(r3.statusCode, 503);
    assert.ok(r3.body.firebaseEnv?.rejected, 'health reports the guard reason');
    assert.equal(tok, null); assert.equal(a.state, 'unavailable');
    assert.deepEqual(calls, [], 'network calls: ' + calls.join(','));
  });
}

console.log(`\n  ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
