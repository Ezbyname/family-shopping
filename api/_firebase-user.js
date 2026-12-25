// api/_firebase-user.js — Realtime Database access AS A SPECIFIC USER (FS-AGENT-SEC-001/002/003/005).
//
// The server signs a short-lived Firebase custom token for one uid and exchanges it for a normal
// user ID token. Every request made with it is evaluated by the database rules as that user, so
// the rules enforce family membership even if a check in the API is missing or wrong.
// Signing needs only the existing service-account key: no write role, no database secret.
// Tokens are never logged and never included in errors.
import { firebaseEnvCheck, isSafePathSegment } from './_firebase.js';

// Public web API keys (identifiers, not secrets); identical to js/firebase-env.js, asserted by a test.
export const WEB_API_KEYS = Object.freeze({
  'family-shopping-list-7ad33': 'AIzaSyC_D-qyOz_N8EkvYUMmt3TAgpi5P9q7sTw',
  'fs-rg04-a-a4e862':           'AIzaSyBVML2VaLAzkelxK3SlfI_i5ep6V4W95ks',
});

const AUDIENCE = 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';
const EXCHANGE = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken';
const CACHE_MS = 50 * 60_000, CACHE_MAX = 500;
const _tokens  = new Map();   // uid → { idToken, until }

/** Codes: INVALID_PATH, USER_REJECTED, USER_AUTH_UNAVAILABLE, DB_DENIED, DB_CONFLICT, DB_FAILED. */
export class UserDbError extends Error {
  constructor(code, status = null) { super(code); this.code = code; this.status = status; }
}

async function mintIdToken(uid) {
  const env    = firebaseEnvCheck();
  const apiKey = env.ok ? WEB_API_KEYS[env.projectId] : null;
  const email  = process.env.FIREBASE_CLIENT_EMAIL;
  const key    = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!apiKey || !email || !key) throw new UserDbError('USER_AUTH_UNAVAILABLE');
  let r, body;
  try {
    const { createSign } = await import('node:crypto');
    const now = Math.floor(Date.now() / 1000);
    const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iss: email, sub: email, aud: AUDIENCE, iat: now, exp: now + 300, uid })}`;
    const token = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url')}`;
    r = await fetch(`${EXCHANGE}?key=${apiKey}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, returnSecureToken: true }), signal: AbortSignal.timeout(6_000),
    });
    body = await r.json();
  } catch (_) { throw new UserDbError('USER_AUTH_UNAVAILABLE'); }
  if (!r.ok && /^USER_(DISABLED|NOT_FOUND)/.test(body?.error?.message || '')) throw new UserDbError('USER_REJECTED', r.status);
  if (!r.ok || !body?.idToken) throw new UserDbError('USER_AUTH_UNAVAILABLE', r.status);
  return body.idToken;
}

async function idTokenFor(uid) {
  const hit = _tokens.get(uid);
  if (hit && hit.until > Date.now()) return hit.idToken;
  const idToken = await mintIdToken(uid);
  if (_tokens.size >= CACHE_MAX) _tokens.delete(_tokens.keys().next().value);
  _tokens.set(uid, { idToken, until: Date.now() + CACHE_MS });
  return idToken;
}

/** Test-only: forget cached user tokens. */
export function __resetUserTokensForTests() { _tokens.clear(); }

/** Database access bound to one user. Paths are arrays of single segments, never strings. */
export function userDb(dbUrl, uid) {
  async function send(method, segments, data, ms, { headers = {}, withEtag = false } = {}) {
    if (!dbUrl || !isSafePathSegment(uid) || !Array.isArray(segments) || !segments.length || !segments.every(isSafePathSegment))
      throw new UserDbError('INVALID_PATH');
    const idToken = await idTokenFor(uid);
    let r;
    try {
      r = await fetch(`${dbUrl.replace(/\/$/, '')}/${segments.map(encodeURIComponent).join('/')}.json?auth=${encodeURIComponent(idToken)}`, {
        method, signal: AbortSignal.timeout(ms),
        headers: { ...headers, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      });
    } catch (_) { throw new UserDbError('DB_FAILED'); }
    if (r.status === 401 || r.status === 403) { _tokens.delete(uid); throw new UserDbError('DB_DENIED', r.status); }
    if (r.status === 412) throw new UserDbError('DB_CONFLICT', 412);
    if (!r.ok) throw new UserDbError('DB_FAILED', r.status);
    const value = await r.json();
    if (!withEtag) return value;
    const etag = r.headers.get('etag');
    if (!etag) throw new UserDbError('DB_FAILED', r.status);
    return { value, etag };
  }
  return {
    get:   (segments, ms = 6_000)       => send('GET',   segments, undefined, ms),
    push:  (segments, data, ms = 8_000) => send('POST',  segments, data, ms),
    patch: (segments, data, ms = 8_000) => send('PATCH', segments, data, ms),
    /** Reads a record together with its version, for replaceIfUnchanged. */
    getVersioned: (segments, ms = 5_000) => send('GET', segments, undefined, ms, { headers: { 'X-Firebase-ETag': 'true' }, withEtag: true }),
    /** Writes only if the record did not change since getVersioned; otherwise throws DB_CONFLICT. */
    replaceIfUnchanged: (segments, data, etag, ms = 8_000) => send('PUT', segments, data, ms, { headers: { 'if-match': etag } }),
    /** Deletes exactly one shopping-list item. Any other path is refused before a request is made. */
    removeItem: async (segments, ms = 8_000) => {
      if (!Array.isArray(segments) || segments.length !== 4 || segments[0] !== 'groups' || segments[2] !== 'items') throw new UserDbError('INVALID_PATH');
      return send('DELETE', segments, undefined, ms);
    },
  };
}
