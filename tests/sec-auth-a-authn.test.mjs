// tests/sec-auth-a-authn.test.mjs — PROD-AUTH-002 Suite A: caller authentication.
// Synthetic, network-isolated (see tests/_sec-harness.mjs).
import { reset, state, call, bearer, TOKEN, UID, BC_OFFICIAL, makeRunner, syntheticVerifier,
         protectedDataReads, membershipReads } from './_sec-harness.mjs';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests, authenticateCaller, extractBearer } from '../api/_auth.js';
import prices, { _resetStoreCache } from '../api/prices.js';

const R = makeRunner('Suite A — Authentication (/api/prices userId scope)');
const fresh = () => { reset(); __resetAdminTokenForTests(); _resetStoreCache(); __setIdTokenVerifierForTests(syntheticVerifier); };
const ask = headers => call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.alice }, headers });
const zero = () => protectedDataReads().length === 0 && membershipReads().length === 0 && state.writes.length === 0;

// Owner decision 2026-11-26 (option B): an ABSENT Authorization header now gets a
// public-only 200 instead of 401. Invariants unchanged: zero protected reads, zero
// membership reads, zero writes, verifier never called, no protected data.
await R.t('A-01', 'absent Authorization header + userId → 200 PUBLIC-ONLY, protectedComplete:false, zero protected reads', async () => {
  fresh(); const r = await ask({});
  const t = JSON.stringify(r.body);
  return { ok: r.status === 200 && r.body.protectedComplete === false &&
               r.body.protectedStatus?.overrides === 'public_only' &&
               r.body.prices.length === 2 && r.body.prices.every(p => p.override === null && p.sourceDisplay === 'official') &&
               !t.includes('PRIVATE') && r.body.prices.every(p => p.displayPrice === p.price) &&
               zero() && state.verifyCalls === 0,
           detail: `status=${r.status}` };
});
await R.t('A-02', 'malformed Authorization header (Basic / bare / short) → 401 auth_invalid, verifier not called', async () => {
  fresh();
  const rs = [await ask({ authorization: 'Basic dXNlcjpwYXNz' }),
              await ask({ authorization: TOKEN.alice }),
              await ask({ authorization: 'Bearer short' }),
              await ask({ authorization: 'Bearer ' + TOKEN.alice + ' extra' })];
  return { ok: rs.every(r => r.status === 401 && r.body.error === 'auth_invalid') && zero() && state.verifyCalls === 0,
           detail: rs.map(r => r.status).join(',') };
});
await R.t('A-03', 'invalid token rejected by verifier → 401 auth_invalid, zero protected reads', async () => {
  fresh(); const r = await ask(bearer(TOKEN.rejected));
  return { ok: r.status === 401 && r.body.error === 'auth_invalid' && zero() && state.verifyCalls === 1 };
});
await R.t('A-04', 'expired token → 401 auth_invalid, zero protected reads', async () => {
  fresh(); const r = await ask(bearer(TOKEN.expired));
  return { ok: r.status === 401 && r.body.error === 'auth_invalid' && zero() };
});
await R.t('A-05', 'revoked token → 401 auth_invalid, zero protected reads', async () => {
  fresh(); const r = await ask(bearer(TOKEN.revoked));
  return { ok: r.status === 401 && zero() };
});
await R.t('A-06', 'verifier returns a uid that is not a valid uid → 401, zero protected reads', async () => {
  fresh(); const r = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.alice }, headers: bearer(TOKEN.badUid) });
  return { ok: r.status === 401 && zero() };
});
await R.t('A-07', 'verification service unavailable → no reject, protected layer NOT read, reported unavailable', async () => {
  fresh(); const r = await ask(bearer(TOKEN.unavailable));
  return { ok: r.status === 200 && r.body.protectedComplete === false &&
               r.body.protectedStatus?.overrides === 'unavailable' &&
               r.body.prices.length > 0 && r.body.prices.every(p => p.override === null) && zero(),
           detail: JSON.stringify(r.body.protectedStatus) };
});
await R.t('A-08', 'verifier hangs → times out (fail closed as unavailable), no protected read', async () => {
  fresh(); __setIdTokenVerifierForTests(() => new Promise(() => {}));
  const t0 = Date.now(); const r = await ask(bearer(TOKEN.alice));
  return { ok: r.status === 200 && r.body.protectedStatus?.overrides === 'unavailable' && zero() && Date.now() - t0 < 9000,
           detail: `${Date.now() - t0}ms` };
});
await R.t('A-09', 'valid authenticated user → 200, own override applied, protectedComplete true', async () => {
  fresh(); const r = await ask(bearer(TOKEN.alice));
  const row = r.body.prices.find(p => p._key === '1_1');
  return { ok: r.status === 200 && r.body.protectedComplete === true && row?.displayPrice === 8.5 &&
               protectedDataReads().length === 1 &&
               protectedDataReads()[0].path === `userPriceOverrides/${UID.alice}/${BC_OFFICIAL}` &&
               protectedDataReads()[0].authed === true && state.writes.length === 0,
           detail: protectedDataReads().map(x => x.path).join(';') };
});
// Option B: still NOT accepted as authentication — the query token is ignored, the
// verifier is never called, and only public data is served (was: 401).
await R.t('A-10', 'token supplied in query string is NOT accepted (ignored → public-only, verifier never called)', async () => {
  fresh();
  const r = await call(prices, { query: { barcode: BC_OFFICIAL, userId: UID.alice, idToken: TOKEN.alice, access_token: TOKEN.alice } });
  return { ok: r.status === 200 && r.body.protectedComplete === false && r.body.protectedStatus?.overrides === 'public_only' &&
               r.body.prices.every(p => p.override === null) && zero() && state.verifyCalls === 0 };
});
await R.t('A-11', 'public request (no protected scope) needs no token and never calls the verifier', async () => {
  fresh(); const r = await call(prices, { query: { barcode: BC_OFFICIAL } });
  return { ok: r.status === 200 && r.body.prices.length === 2 && state.verifyCalls === 0 &&
               !('protectedStatus' in r.body) && zero() };
});
await R.t('A-12', 'extractBearer: only "Bearer <token>" from the Authorization header', async () => {
  return extractBearer({ headers: {} }).state === 'missing' &&
         extractBearer({ headers: { authorization: ['Bearer x'] } }).state === 'malformed' &&
         extractBearer({ headers: { authorization: 'Bearer ' + TOKEN.bob } }).token === TOKEN.bob;
});

// Real firebase-admin verifier (no override): tokens that fail BEFORE any key
// fetch prove the production verifier path rejects them. Network is blocked, so
// a key fetch would surface as 'unavailable' and fail these assertions.
await R.t('A-13', 'REAL firebase-admin verifier rejects a malformed token (auth/argument-error → invalid)', async () => {
  __setIdTokenVerifierForTests(null);
  const r = await authenticateCaller({ headers: bearer('not-a-jwt-but-long-enough-token') });
  return { ok: r.state === 'invalid', detail: r.state };
});
await R.t('A-14', 'REAL firebase-admin verifier rejects wrong-audience and alg=none JWTs without network', async () => {
  __setIdTokenVerifierForTests(null);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const nowS = Math.floor(Date.now() / 1000);
  const claims = aud => ({ aud, iss: `https://securetoken.google.com/${aud}`, sub: UID.alice, iat: nowS, exp: nowS + 600, auth_time: nowS });
  const wrongAud = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims('other-project'))}.c2ln`;
  const algNone  = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims('sec-test-project'))}.c2ln`;
  const r1 = await authenticateCaller({ headers: bearer(wrongAud) });
  const r2 = await authenticateCaller({ headers: bearer(algNone) });
  return { ok: r1.state === 'invalid' && r2.state === 'invalid', detail: `${r1.state},${r2.state}` };
});

R.finish();
