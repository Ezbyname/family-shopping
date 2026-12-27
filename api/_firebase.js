// api/_firebase.js — v2.3.0 — lazy Firebase init, REST bypass, shared validators, timeouts, logging
//
// v2.3.0 merged:
//   main  (v2.1): REST bypass (getAdminToken/restGet), CSRF checkOrigin, getLastError/getDbUrl
//   branch (v2.2): withTimeout, logError, sanitizePhone, strict isValidBarcode, cors alias
let _db = null;
let _lastError = null;

// ── RG-07 (3.2.8): server Firebase environment guard — FAIL CLOSED ───────────
// Every Firebase access path (getDB, getDbUrl, admin token, ID-token verifier)
// goes through firebaseEnvCheck(). On a deployed function (VERCEL_ENV set) the
// configuration must be internally consistent AND match the deployment:
//   production                      → Production project only
//   preview of branch rg07-isolated → isolated test project only
// A mismatch (missing / mixed project / wrong DB endpoint / wrong credential
// project) disables Firebase for the request: no read, no token exchange.
// Outside Vercel (local tests) only presence is required, as before.
export const PROD_FIREBASE_PROJECT  = 'family-shopping-list-7ad33';
export const ISOLATED_TEST_PROJECT  = 'fs-rg04-a-a4e862';
export const ISOLATED_PREVIEW_BRANCH = 'rg07-isolated';

export function firebaseEnvCheck(env = process.env) {
  const projectId = env.FIREBASE_PROJECT_ID, url = env.FIREBASE_DATABASE_URL;
  if (!env.VERCEL_ENV) return url ? { ok: true, projectId: projectId || null, enforced: false } : { ok: false, reason: 'missing' };
  if (!projectId || !url) return { ok: false, reason: 'missing' };
  if (!/^[a-z0-9-]{6,30}$/.test(projectId)) return { ok: false, reason: 'bad_project_id' };
  let u; try { u = new URL(url); } catch (_) { return { ok: false, reason: 'bad_db_url' }; }
  const host = u.host.toLowerCase();
  const dbHosts = [`${projectId}-default-rtdb.europe-west1.firebasedatabase.app`, `${projectId}-default-rtdb.firebaseio.com`, `${projectId}.firebaseio.com`];
  if (u.protocol !== 'https:' || !dbHosts.includes(host) || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash)
    return { ok: false, reason: 'db_project_mismatch' };
  const email = env.FIREBASE_CLIENT_EMAIL;
  if (email && !String(email).toLowerCase().endsWith(`@${projectId}.iam.gserviceaccount.com`)) return { ok: false, reason: 'credential_project_mismatch' };
  if (env.VERCEL_ENV === 'production' && projectId !== PROD_FIREBASE_PROJECT) return { ok: false, reason: 'production_requires_production_project' };
  if (env.VERCEL_ENV !== 'production' && env.VERCEL_GIT_COMMIT_REF === ISOLATED_PREVIEW_BRANCH && projectId !== ISOLATED_TEST_PROJECT)
    return { ok: false, reason: 'isolated_preview_requires_test_project' };
  if (env.VERCEL_ENV === 'production' && projectId === ISOLATED_TEST_PROJECT) return { ok: false, reason: 'production_requires_production_project' };
  // The isolated test project is valid ONLY for local development or the isolated Preview branch.
  // A missing/other branch identifier cannot prove isolation → reject.
  if (projectId === ISOLATED_TEST_PROJECT && env.VERCEL_ENV !== 'development' &&
      !(env.VERCEL_ENV === 'preview' && env.VERCEL_GIT_COMMIT_REF === ISOLATED_PREVIEW_BRANCH))
    return { ok: false, reason: 'test_project_requires_isolated_preview_branch' };
  return { ok: true, projectId, enforced: true };
}
let _envWarned = false;
function _envOk() {
  const c = firebaseEnvCheck();
  if (!c.ok && !_envWarned) { _envWarned = true; console.error('[firebase] environment guard: Firebase disabled —', c.reason); }
  if (!c.ok) _lastError = `Firebase environment rejected: ${c.reason}`;
  return c.ok;
}

export async function getDB() {
  if (_db) return _db;
  if (!_envOk()) return null;
  const projectId   = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey  = process.env.FIREBASE_PRIVATE_KEY;
  const url         = process.env.FIREBASE_DATABASE_URL;

  if (!projectId || !clientEmail || !privateKey || !url) {
    _lastError = 'Missing env vars: ' + [
      !projectId   && 'PROJECT_ID',
      !clientEmail && 'CLIENT_EMAIL',
      !privateKey  && 'PRIVATE_KEY',
      !url         && 'DB_URL',
    ].filter(Boolean).join(', ');
    return null;
  }

  try {
    const { initializeApp, cert, getApps } = await import('firebase-admin/app');
    const { getDatabase }                  = await import('firebase-admin/database');
    // PROD-AUTH-002: check for the DEFAULT app specifically. A named app (the
    // ID-token verifier in _auth.js) must not suppress default-app init.
    if (!getApps().some(a => a.name === '[DEFAULT]')) {
      initializeApp({
        credential:  cert({ projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') }),
        databaseURL: url,
      });
    }
    _db = getDatabase();
    return _db;
  } catch (e) {
    _lastError = `Firebase init failed: ${e.message}`;
    console.error('[firebase] init error:', e.message);
    return null;
  }
}

export function getLastError() { return _lastError; }

// ── REST bypass — avoids Admin SDK WebSocket hang in Vercel ─────────────────
let _adminToken    = null;
let _adminTokenExp = 0;
let _tokenPromise  = null;

export function getDbUrl() {
  if (!_envOk()) return null;
  return process.env.FIREBASE_DATABASE_URL || null;
}

async function _generateAdminToken() {
  if (!_envOk()) return null;
  const email = process.env.FIREBASE_CLIENT_EMAIL || '';
  const key   = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!email || !key) return null;
  try {
    const now    = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claim  = Buffer.from(JSON.stringify({
      iss:   email,
      scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
      aud:   'https://oauth2.googleapis.com/token',
      iat:   now,
      exp:   now + 3600,
    })).toString('base64url');
    const { createSign } = await import('crypto');
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${claim}`);
    const jwt = `${header}.${claim}.${signer.sign(key, 'base64url')}`;
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method:  'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body:    `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
      signal:  AbortSignal.timeout(6_000),
    });
    if (!r.ok) { console.error('[firebase] token HTTP', r.status); return null; }
    return (await r.json()).access_token || null;
  } catch (e) {
    console.error('[firebase] token error:', e.message);
    return null;
  }
}

// PROD-AUTH-002: a failed exchange is remembered for ADMIN_TOKEN_FAILURE_BACKOFF_MS
// so a broken credential cannot cause an OAuth request on every Firebase read
// (previously every restGet() re-attempted the exchange).
export const ADMIN_TOKEN_FAILURE_BACKOFF_MS = 60_000;
let _adminTokenFailedUntil = 0;

export async function getAdminToken() {
  const now = Date.now();
  if (_adminToken && _adminTokenExp > now) return _adminToken;
  if (!_adminToken && _adminTokenFailedUntil > now) return null;
  if (!_tokenPromise) {
    _tokenPromise = _generateAdminToken().then(t => {
      _adminToken    = t;
      _adminTokenExp = Date.now() + 50 * 60_000;
      _adminTokenFailedUntil = t ? 0 : Date.now() + ADMIN_TOKEN_FAILURE_BACKOFF_MS;
      _tokenPromise  = null;
      return t;
    }).catch(() => {
      _adminTokenFailedUntil = Date.now() + ADMIN_TOKEN_FAILURE_BACKOFF_MS;
      _tokenPromise = null;
      return null;
    });
  }
  return _tokenPromise;
}

/** Test-only: clear the admin-token cache and failure backoff. */
export function __resetAdminTokenForTests() {
  _adminToken = null; _adminTokenExp = 0; _tokenPromise = null; _adminTokenFailedUntil = 0;
}

// ── Privileged (protected-path) REST read ────────────────────────────────────
// PROD-AUTH-002. Used ONLY for rule-protected paths (userPriceOverrides,
// manualPrices, groups/*/members) AFTER the caller has been authorized.
//   - every path segment is validated and URI-encoded (no traversal / injection);
//   - NEVER falls back to an unauthenticated request: without a service-account
//     token it throws PRIVILEGED_AUTH_UNAVAILABLE so callers fail closed.
const SAFE_SEGMENT_RE = /^[^.#$[\]/\\\u0000-\u001f\u007f]{1,768}$/;

export function isSafePathSegment(seg) {
  return typeof seg === 'string' && SAFE_SEGMENT_RE.test(seg);
}

export class PrivilegedReadError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status ?? null; }
}

export async function restGetPrivileged(dbUrl, segments, timeoutMs = 5_000, { shallow = false } = {}) {
  if (!dbUrl || !Array.isArray(segments) || !segments.length || !segments.every(isSafePathSegment)) {
    throw new PrivilegedReadError('INVALID_PATH');
  }
  const token = await getAdminToken();
  if (!token) throw new PrivilegedReadError('PRIVILEGED_AUTH_UNAVAILABLE');
  const path = segments.map(encodeURIComponent).join('/');
  const url  = `${dbUrl.replace(/\/$/, '')}/${path}.json?access_token=${encodeURIComponent(token)}${shallow ? '&shallow=true' : ''}`;
  let r;
  try {
    r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (_) {
    throw new PrivilegedReadError('PRIVILEGED_READ_FAILED');
  }
  if (!r.ok) throw new PrivilegedReadError('PRIVILEGED_READ_FAILED', r.status);
  return await r.json();
}

/** Fetch a Firebase RTDB node via REST (bypasses Admin SDK WebSocket hang). */
export async function restGet(dbUrl, path, timeoutMs = 5_000) {
  const token = await getAdminToken();
  const auth  = token ? `?access_token=${encodeURIComponent(token)}` : '';
  const url   = `${dbUrl.replace(/\/$/, '')}/${path}.json${auth}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`REST HTTP ${r.status} for ${path}`);
    return await r.json();
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw Object.assign(new Error(`timeout:rest:${path}`), { isTimeout: true });
    }
    throw e;
  }
}

export function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2-lat1)*Math.PI/180, dLng = (lng2-lng1)*Math.PI/180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLng/2)**2;
  return R*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));
}

/** Set permissive CORS headers. */
export const cors = (res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
};
/** Alias for cors() — used by older API modules. */
export const setCors = cors;

// ── CSRF: Origin validation ──────────────────────────────────────────────────
export function checkOrigin(req) {
  const origin  = req.headers['origin'];
  if (!origin) return true;
  const allowed = (process.env.ALLOWED_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  if (allowed.length === 0) return true;
  return allowed.includes(origin);
}

// ── Validators ───────────────────────────────────────────────────────────────

/**
 * Accept barcodes with exactly 8, 12, 13, or 14 digits (EAN-8, UPC-A, EAN-13, ITF-14).
 * Rejects empty strings, all-zeros, non-string inputs.
 */
export function isValidBarcode(code) {
  if (!code || typeof code !== 'string') return false;
  const s = code.replace(/\D/g, '');
  if (!/^(8|12|13|14)$/.test(String(s.length))) return false;
  if (/^0+$/.test(s)) return false;
  return true;
}

/** Accept prices in the range 0.01 – 10 000 ILS. */
export function isValidPrice(p) {
  const n = parseFloat(p);
  return isFinite(n) && n >= 0.01 && n <= 10_000;
}

// ── Shared utilities (hardening sprint) ─────────────────────────────────────

/**
 * Race a promise against a timeout.
 * Rejects with { isTimeout: true } so callers can distinguish timeouts from errors.
 */
export function withTimeout(promise, ms = 8000, label = 'operation') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error(`timeout:${label} after ${ms}ms`), { isTimeout: true })),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Emit a structured JSON error log line indexed by Vercel.
 */
export function logError(context, err, meta = {}) {
  console.error(JSON.stringify({
    ts:  new Date().toISOString(),
    ctx: context,
    err: err?.message ?? String(err),
    ...(process.env.NODE_ENV !== 'production' && err?.stack
      ? { stack: err.stack.split('\n').slice(0, 4).join(' | ') }
      : {}),
    ...meta,
  }));
}

/**
 * Sanitize a phone number for use in a tel: URI.
 * Allowlist: digits, +, -, spaces, parentheses only.
 * Returns null if the value cannot be an E.164 phone number (prevents tel: injection).
 */
export function sanitizePhone(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const stripped = raw.replace(/[^\d+\-\s()]/g, '').trim();
  const digits   = stripped.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return stripped;
}
