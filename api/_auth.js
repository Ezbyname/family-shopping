// api/_auth.js — caller authentication + authorization for protected price scopes
// PROD-AUTH-002 (D1/D2/D3).
//
// Public price data (prices/, stores/, proxyCache/, priceReports aggregate) needs
// no caller identity. Two scopes are PROTECTED and are served only to an
// authorized caller:
//   userId  → userPriceOverrides/{uid}   caller's verified uid must equal userId
//   groupId → manualPrices/{groupId}     caller's verified uid must be a member
//
// Identity comes ONLY from a Firebase ID token in `Authorization: Bearer <token>`,
// verified by firebase-admin (signature, expiry, issuer, audience). Caller-supplied
// userId / groupId are requests, never proof. Tokens are never read from the query
// string and never logged.
//
// Outcome contract (authorizeProtectedScopes):
//   400 invalid_identifier  malformed userId / groupId
//   (no reject) status 'public_only'  Authorization header ABSENT (legacy client):
//        protected scope discarded, PUBLIC data only, protectedComplete:false
//   401 auth_invalid        header present but empty/malformed, or token rejected
//   403 forbidden           userId ≠ verified uid, or uid not a member of groupId
//   (no reject) status 'unavailable'  verifier or privileged backend unavailable:
//        the request continues for PUBLIC data only; protected layers are NOT
//        read and the response reports them as unavailable (fail closed).
// Every rejection happens before any protected price record is read.

import { restGetPrivileged, firebaseEnvCheck } from './_firebase.js';

/** Firebase Auth uid as issued for this app (anonymous / provider uids). */
export const UID_RE      = /^[A-Za-z0-9_-]{1,128}$/;
/** Group code: 6 digits (generated as 100000–999999, joined via /^\d{6}$/). */
export const GROUP_ID_RE = /^\d{6}$/;

const BEARER_RE          = /^Bearer ([A-Za-z0-9._-]{16,4096})$/;
const VERIFY_TIMEOUT_MS  = 5_000;
const MEMBER_TIMEOUT_MS  = 5_000;
const VERIFIER_APP_NAME  = 'id-token-verifier';

// firebase-admin error codes that mean "the token is not acceptable" (→ 401).
// Anything else (network, internal, misconfiguration) means verification could
// not be performed (→ unavailable, fail closed).
const INVALID_TOKEN_CODES = new Set([
  'auth/argument-error',
  'auth/invalid-argument',
  'auth/id-token-expired',
  'auth/invalid-id-token',
  'auth/id-token-revoked',
  'auth/user-disabled',
  'auth/user-not-found',
]);

let _verifierOverride = null;
/** Test-only: replace the firebase-admin verifier. Pass null to restore. */
export function __setIdTokenVerifierForTests(fn) { _verifierOverride = fn; }

async function defaultVerifyIdToken(idToken) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId || !firebaseEnvCheck().ok) {   // RG-07: rejected environment → verifier unavailable (fail closed)
    const e = new Error('verifier not configured'); e.code = 'app/no-project-id'; throw e;
  }
  const { initializeApp, getApps } = await import('firebase-admin/app');
  const { getAuth }                = await import('firebase-admin/auth');
  // Named app with projectId only: verifying ID tokens needs no service-account
  // credential, so verification is independent of the (currently broken) key.
  const app = getApps().find(a => a.name === VERIFIER_APP_NAME)
           || initializeApp({ projectId }, VERIFIER_APP_NAME);
  return getAuth(app).verifyIdToken(idToken, false);
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => {
      t = setTimeout(() => { const e = new Error('verify timeout'); e.code = 'app/timeout'; reject(e); }, ms);
    }),
  ]);
}

/**
 * Read the bearer token from the Authorization header only.
 * 'missing' means the header is ABSENT (undefined/null). A header that is
 * present but empty or whitespace is 'malformed' — it must never be treated as
 * absent, so it can never reach the legacy public-only compatibility path.
 */
export function extractBearer(req) {
  const headers = req?.headers || {};
  const h = Object.prototype.hasOwnProperty.call(headers, 'authorization') ? headers.authorization
          : Object.prototype.hasOwnProperty.call(headers, 'Authorization') ? headers.Authorization
          : undefined;
  if (h === undefined || h === null) return { state: 'missing' };
  if (typeof h !== 'string' || h.trim() === '') return { state: 'malformed' };
  const m = BEARER_RE.exec(h.trim());
  return m ? { state: 'present', token: m[1] } : { state: 'malformed' };
}

/**
 * Verify the caller. Returns one of:
 *   { state: 'ok', uid, authTime } | { state: 'missing' } | { state: 'invalid' } | { state: 'unavailable' }
 */
export async function authenticateCaller(req) {
  const b = extractBearer(req);
  if (b.state === 'missing')   return { state: 'missing' };
  if (b.state === 'malformed') return { state: 'invalid' };
  const verify = _verifierOverride || defaultVerifyIdToken;
  try {
    const decoded = await withTimeout(Promise.resolve().then(() => verify(b.token)), VERIFY_TIMEOUT_MS);
    const uid = decoded && typeof decoded.uid === 'string' ? decoded.uid : null;
    if (!uid || !UID_RE.test(uid)) return { state: 'invalid' };
    const authTime = Number(decoded.auth_time);
    // 3.2.11: a sign-in token issued by a recovery counts for 60 seconds only (same check in the rules).
    if (decoded.rxp !== undefined && !(authTime <= decoded.rxp)) return { state: 'invalid' };
    return { state: 'ok', uid, authTime: Number.isFinite(authTime) ? authTime : null };
  } catch (e) {
    return INVALID_TOKEN_CODES.has(e?.code) ? { state: 'invalid' } : { state: 'unavailable' };
  }
}

/**
 * 3.2.11: is this session older than the user's last recovery? 'ok' | 'revoked' | 'unavailable'.
 * The rules enforce the same cut-off, but the server reads protected data with its own account.
 */
export async function sessionState(dbUrl, uid, authTime) {
  try {
    const cutoff = await restGetPrivileged(dbUrl, ['sessionCutoff', uid], MEMBER_TIMEOUT_MS);
    if (cutoff === null || cutoff === undefined) return 'ok';
    return typeof cutoff === 'number' && typeof authTime === 'number' && authTime >= cutoff ? 'ok' : 'revoked';
  } catch (_) {
    return 'unavailable';
  }
}

/**
 * Server-side membership check: groups/{groupId}/members/{uid} must exist.
 * Returns 'member' | 'not_member' | 'unavailable'. Never cached, so a removed
 * member loses access on the next request.
 */
export async function checkGroupMembership(dbUrl, groupId, uid) {
  try {
    const rec = await restGetPrivileged(dbUrl, ['groups', groupId, 'members', uid], MEMBER_TIMEOUT_MS);
    return rec !== null && rec !== undefined && rec !== false ? 'member' : 'not_member';
  } catch (_) {
    return 'unavailable';
  }
}

/**
 * PROD-AUTH-002 (BC-23E): HTTP cache policy for potentially personalized
 * responses. A request that names a protected scope (userId / groupId) or carries
 * an Authorization header may produce a personal or family view (or an error /
 * degraded answer about one), so the response must never be stored by a shared
 * (CDN/proxy) cache or the browser HTTP cache. Applied BEFORE any early return so
 * success, error and degraded responses are all covered. Requests with neither
 * are public and keep their existing (platform-default) caching unchanged.
 */
export const PROTECTED_CACHE_CONTROL = 'private, no-store, max-age=0';
export function applyProtectedCachePolicy(req, res, requested = {}) {
  const present = v => v !== undefined && v !== null && v !== '';
  const personalized = present(requested.userId) || present(requested.groupId) ||
                       extractBearer(req).state !== 'missing';
  if (!personalized) return false;
  res.setHeader('Cache-Control', PROTECTED_CACHE_CONTROL);
  res.setHeader('Vary', 'Authorization');
  return true;
}

function reject(status, error, message) {
  return { reject: { status, body: { error, message } } };
}

/**
 * Authorize the protected scopes a request asks for.
 *
 * @param {object} req          incoming request (headers read for the bearer token)
 * @param {string} dbUrl        RTDB base URL
 * @param {{userId?:any, groupId?:any}} requested  raw caller-supplied scope values
 * @returns {{reject?:{status:number, body:object},
 *            scope:{uid:string|null, overrideUid:string|null, manualGroupId:string|null},
 *            status:{overrides:string, manual:string}}}
 *   status values: 'not_requested' | 'authorized' | 'unavailable'
 */
export async function authorizeProtectedScopes(req, dbUrl, requested = {}) {
  const wantsUser  = requested.userId  !== undefined && requested.userId  !== null && requested.userId  !== '';
  const wantsGroup = requested.groupId !== undefined && requested.groupId !== null && requested.groupId !== '';
  const result = {
    scope:  { uid: null, overrideUid: null, manualGroupId: null },
    status: { overrides: 'not_requested', manual: 'not_requested' },
  };
  if (!wantsUser && !wantsGroup) return result;

  // 1. Identifier validation (no I/O).
  if (wantsUser  && (typeof requested.userId  !== 'string' || !UID_RE.test(requested.userId)))
    return reject(400, 'invalid_identifier', 'Invalid userId');
  if (wantsGroup && (typeof requested.groupId !== 'string' || !GROUP_ID_RE.test(requested.groupId)))
    return reject(400, 'invalid_identifier', 'Invalid groupId');

  // 2. Authentication.
  const authn = await authenticateCaller(req);
  if (authn.state === 'missing') {
    // Owner decision (option B, 2026-11-26): legacy 3.2.7 clients send userId /
    // groupId WITHOUT any Authorization header. Serve PUBLIC data only: the
    // protected scope is discarded (no membership lookup, no override / manual
    // read) and reported as 'public_only' so the response is never complete.
    // Applies ONLY when the header is entirely absent; read endpoints only.
    if (wantsUser)  result.status.overrides = 'public_only';
    if (wantsGroup) result.status.manual    = 'public_only';
    result.legacyPublicOnly = true;
    return result;
  }
  if (authn.state === 'invalid')
    return reject(401, 'auth_invalid', 'Authentication failed');
  if (authn.state === 'unavailable') {
    if (wantsUser)  result.status.overrides = 'unavailable';
    if (wantsGroup) result.status.manual    = 'unavailable';
    return result;   // public data only
  }
  const uid = authn.uid;
  const session = await sessionState(dbUrl, uid, authn.authTime);
  if (session === 'revoked') return reject(401, 'auth_invalid', 'Authentication failed');
  if (session === 'unavailable') {
    if (wantsUser)  result.status.overrides = 'unavailable';
    if (wantsGroup) result.status.manual    = 'unavailable';
    return result;   // public data only
  }
  result.scope.uid = uid;

  // 3. Personal scope: identity must match (no I/O).
  if (wantsUser) {
    if (requested.userId !== uid) return reject(403, 'forbidden', 'Not authorized for this user');
    result.scope.overrideUid  = uid;
    result.status.overrides   = 'authorized';
  }

  // 4. Family scope: verified membership BEFORE any manualPrices read.
  if (wantsGroup) {
    const m = await checkGroupMembership(dbUrl, requested.groupId, uid);
    if (m === 'not_member') return reject(403, 'forbidden', 'Not a member of this group');
    if (m === 'member') {
      result.scope.manualGroupId = requested.groupId;
      result.status.manual       = 'authorized';
    } else {
      result.status.manual = 'unavailable';
    }
  }
  return result;
}
