// tests/_verified-caller.mjs — PROD-AUTH-002 helper for pre-existing API suites.
//
// Before PROD-AUTH-002, suites exercised the personal-override / family-manual
// layers by sending userId / groupId with NO caller identity and NO service-account
// credential — i.e. through the unauthenticated REST fallback that was the defect.
// The layers are now served only to a verified caller via an authenticated
// (service-account) read. This helper supplies, for a test case:
//   - a synthetic service-account key (generated in-process, never a real key),
//   - an injected ID-token verifier accepting exactly one synthetic token,
//   - the Authorization header to send,
// so those suites keep asserting the SAME functional behaviour under the new contract.
import { generateKeyPairSync } from 'node:crypto';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests } from '../api/_auth.js';

export const TEST_UID      = 'legacyTestUid000000000001';
export const TEST_GROUP    = '123456';   // real group-code format (6 digits)
export const TEST_ID_TOKEN = 'legacy-test-id-token-000000001';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding:  { type: 'spki',  format: 'pem' },
});

/** Call inside the test case, right before the handler call. Returns request headers. */
export function useVerifiedCaller({ uid = TEST_UID } = {}) {
  process.env.FIREBASE_CLIENT_EMAIL = 'synthetic-sa@test-project.iam.gserviceaccount.invalid';
  process.env.FIREBASE_PRIVATE_KEY  = privateKey;
  if (!process.env.FIREBASE_PROJECT_ID) process.env.FIREBASE_PROJECT_ID = 'test-project';
  __resetAdminTokenForTests();
  __setIdTokenVerifierForTests(async token => {
    if (token === TEST_ID_TOKEN) return { uid };
    throw Object.assign(new Error('rejected'), { code: 'auth/argument-error' });
  });
  return { authorization: `Bearer ${TEST_ID_TOKEN}` };
}

/** True for the server-side membership lookup groups/{gid}/members/{uid}. */
export const isMembershipUrl = url => /\/groups\/\d{6}\/members\/[^/?]+\.json/.test(String(url));
