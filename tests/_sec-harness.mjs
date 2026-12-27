// tests/_sec-harness.mjs — synthetic, network-isolated infrastructure for the
// PROD-AUTH-002 security suites (tests/sec-auth-*.test.mjs).
//
//   - Blocks ALL real network: globalThis.fetch is replaced by a router that only
//     serves a synthetic RTDB (https://sec-test-db.invalid), a synthetic Google
//     OAuth endpoint and a synthetic Open Food Facts endpoint; node http/https
//     request/get throw. Any other URL is recorded and fails the suite.
//   - Synthetic RTDB enforces the same read rules as firebase-rules.json for the
//     protected roots (userPriceOverrides, manualPrices, groups): an
//     unauthenticated read gets 401, so a silent unauthenticated fallback would be
//     detected rather than masked.
//   - Records every DB read (path as the server URL-normalised it, authed?) and
//     every DB write (any non-GET), so tests assert side-effect boundaries, not
//     just status codes.
//   - Synthetic service-account key is generated per process (never a real key).
//   - ID-token verification is injected through the production hook
//     __setIdTokenVerifierForTests, mapping synthetic tokens to outcomes that
//     mirror firebase-admin error codes.
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';

export const DB_URL   = 'https://sec-test-db.invalid';
export const OAUTH    = 'https://oauth2.googleapis.com/token';
export const OFF_HOST = 'world.openfoodfacts.org';
const PROTECTED_TOP   = new Set(['userPriceOverrides', 'manualPrices', 'groups']);

// ── Network isolation ────────────────────────────────────────────────────────
export const blockedNodeRequests = [];
for (const mod of [http, https]) {
  for (const fn of ['request', 'get']) {
    mod[fn] = (target) => {
      blockedNodeRequests.push(String(target?.href || target?.hostname || target));
      throw new Error('NETWORK_BLOCKED (sec harness)');
    };
  }
}

// ── Synthetic credentials / environment ──────────────────────────────────────
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding:  { type: 'spki',  format: 'pem' },
});
process.env.FIREBASE_DATABASE_URL = DB_URL;
process.env.FIREBASE_PROJECT_ID   = 'sec-test-project';
process.env.FIREBASE_CLIENT_EMAIL = 'synthetic-sa@sec-test-project.iam.gserviceaccount.invalid';
process.env.FIREBASE_PRIVATE_KEY  = privateKey;
delete process.env.SEARCH_LKG_ENABLED;
delete process.env.PICKER_LKG_ENABLED;

// ── Synthetic identities and data ────────────────────────────────────────────
export const UID = {
  alice: 'aliceUid0000000000000000000A',
  bob:   'bobUid00000000000000000000B',
};
export const TOKEN = {
  alice:       'tok-alice-valid-0000000001',
  bob:         'tok-bob-valid-000000000001',
  expired:     'tok-expired-00000000000001',
  revoked:     'tok-revoked-00000000000001',
  rejected:    'tok-rejected-0000000000001',
  unavailable: 'tok-verifier-down-00000001',
  badUid:      'tok-baduid-000000000000001',
};
export const GROUP_A = '111111';   // alice is a member
export const GROUP_B = '222222';   // bob is a member
export const BC_OFFICIAL = '7290004131074';   // has official prices
export const BC_MANUAL   = '7290000000017';   // no official/proxy → manual layer
export const BC_OTHER    = '7290000000024';   // official, second basket item
export const BC_OFF      = '7290000000031';   // returned by synthetic OFF search

const now = Date.now();
export function baseDb() {
  return {
    prices: {
      [BC_OFFICIAL]: {
        '1_1': { price: 10, chainId: '1', storeId: '1', chainName: 'ChainOne', name: 'Milk', syncedAt: now },
        '2_1': { price: 12, chainId: '2', storeId: '1', chainName: 'ChainTwo', name: 'Milk', syncedAt: now },
      },
      [BC_OTHER]: {
        '1_1': { price: 3, chainId: '1', storeId: '1', chainName: 'ChainOne', name: 'Bread', syncedAt: now },
      },
      [BC_OFF]: {
        '1_1': { price: 7, chainId: '1', storeId: '1', chainName: 'ChainOne', name: 'Synthetic Milk', syncedAt: now },
      },
    },
    stores: {
      '1_1': { chainId: '1', storeId: '1', chainName: 'ChainOne', storeName: 'One', city: 'TestCity', hasCoords: false },
      '2_1': { chainId: '2', storeId: '1', chainName: 'ChainTwo', storeName: 'Two', city: 'TestCity', hasCoords: false },
    },
    storeCoords: {},
    proxyCache: {},
    priceReports: {},
    syncSummary: { lastSync: now },
    groups: {
      [GROUP_A]: { members: { [UID.alice]: { name: 'Alice', id: UID.alice } } },
      [GROUP_B]: { members: { [UID.bob]:   { name: 'Bob',   id: UID.bob } } },
    },
    userPriceOverrides: {
      [UID.alice]: { [BC_OFFICIAL]: { '1_1': { overridePrice: 8.5, reason: 'ALICE-PRIVATE-REASON', createdAt: 'x', updatedAt: '2026-11-01' } } },
      [UID.bob]:   { [BC_OFFICIAL]: { '1_1': { overridePrice: 1.11, reason: 'BOB-PRIVATE-REASON', updatedAt: '2026-11-02' } } },
    },
    manualPrices: {
      [GROUP_A]: { [BC_MANUAL]: { m1: {
        barcode: BC_MANUAL, name: 'Cheese', price: 21.5, chainName: 'Corner Shop', storeName: 'Corner Shop',
        groupId: GROUP_A, submittedByUserId: UID.alice, submittedByDisplayName: 'Alice',
        submittedByAvatarValue: 'A', note: 'GROUP-A-PRIVATE-NOTE', submittedAt: '2026-11-03T00:00:00Z', source: 'manual',
      } } },
      [GROUP_B]: { [BC_MANUAL]: { m2: {
        barcode: BC_MANUAL, name: 'Cheese', price: 99, chainName: 'Bob Shop', storeName: 'Bob Shop',
        groupId: GROUP_B, submittedByUserId: UID.bob, submittedByDisplayName: 'Bob',
        note: 'GROUP-B-PRIVATE-NOTE', submittedAt: '2026-11-04T00:00:00Z', source: 'manual',
      } } },
    },
  };
}

// ── State + synthetic fetch router ───────────────────────────────────────────
export const state = {
  db: baseDb(),
  oauthMode: 'ok',          // 'ok' | 'fail400' | 'throw'
  adminToken: 'synthetic-admin-access-token',
  failPaths: [],            // DB path prefixes that return HTTP 500
  reads: [], writes: [], oauthCalls: 0, offCalls: 0, unknown: [], verifyCalls: 0,
};

export function reset({ db, oauthMode = 'ok', failPaths = [] } = {}) {
  state.db = db || baseDb();
  state.oauthMode = oauthMode;
  state.failPaths = failPaths;
  state.reads = []; state.writes = []; state.oauthCalls = 0; state.offCalls = 0; state.verifyCalls = 0;
}

function getAt(path) {
  let cur = state.db;
  for (const seg of path.split('/').filter(Boolean)) {
    if (cur === null || typeof cur !== 'object') return null;
    cur = cur[seg];
  }
  return cur === undefined ? null : JSON.parse(JSON.stringify(cur));
}

function resp(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input);
  const method = String(init.method || 'GET').toUpperCase();
  if (url.startsWith(OAUTH)) {
    state.oauthCalls++;
    if (state.oauthMode === 'ok')      return resp(200, { access_token: state.adminToken });
    if (state.oauthMode === 'fail400') return resp(400, { error: 'invalid_grant' });
    throw new Error('ECONNRESET (synthetic)');
  }
  if (url.includes(OFF_HOST)) {
    state.offCalls++;
    return resp(200, { products: [{ code: BC_OFF, product_name: 'Synthetic Milk', brands: 'Syn' }] });
  }
  if (url.startsWith(DB_URL + '/')) {
    const u = new URL(url);                       // WHATWG-normalised, as a real server would see it
    const path = decodeURIComponent(u.pathname.replace(/^\//, '').replace(/\.json$/, ''));
    const authed = u.searchParams.get('access_token') === state.adminToken;
    const rec = { path, authed, method };
    if (method !== 'GET') { state.writes.push(rec); return resp(200, null); }
    state.reads.push(rec);
    if (state.failPaths.some(p => path.startsWith(p))) return resp(500, { error: 'synthetic failure' });
    if (PROTECTED_TOP.has(path.split('/')[0]) && !authed) return resp(401, { error: 'Permission denied' });
    return resp(200, getAt(path));
  }
  state.unknown.push(url);
  throw new Error('NETWORK_BLOCKED ' + url);
};

export const protectedDataReads = () =>
  state.reads.filter(r => r.path.startsWith('userPriceOverrides') || r.path.startsWith('manualPrices'));
export const membershipReads = () => state.reads.filter(r => r.path.startsWith('groups'));
export const unauthProtectedAttempts = () =>
  state.reads.filter(r => PROTECTED_TOP.has(r.path.split('/')[0]) && !r.authed);

// ── Synthetic ID-token verifier (mirrors firebase-admin error codes) ─────────
export function syntheticVerifier(token) {
  state.verifyCalls++;
  const err = code => Object.assign(new Error(code), { code });
  switch (token) {
    case TOKEN.alice:       return { uid: UID.alice };
    case TOKEN.bob:         return { uid: UID.bob };
    case TOKEN.expired:     throw err('auth/id-token-expired');
    case TOKEN.revoked:     throw err('auth/id-token-revoked');
    case TOKEN.unavailable: throw err('app/network-error');
    case TOKEN.badUid:      return { uid: '../evil' };
    default:                throw err('auth/argument-error');
  }
}

// /api/manual-price is answered by api/health.js through a rewrite (3.2.11, 12-function limit). This is the
// request exactly as the platform passes it on: the caller's own query cannot remove the rewrite's parameter.
const _mp = new URL(JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).rewrites.find(r => r.source === '/api/manual-price')?.destination || '/none', 'https://x.invalid');
export async function manualPrice(req, res) {
  if (_mp.pathname !== '/api/health') throw new Error('rewrite missing');
  const { default: health } = await import('../api/health.js');
  return health({ ...req, query: { ...(req.query || {}), ...Object.fromEntries(_mp.searchParams) } }, res);
}

// ── Request/response helpers ─────────────────────────────────────────────────
export const bearer = t => ({ authorization: `Bearer ${t}` });
export async function call(handler, { method = 'GET', query = {}, headers = {}, body } = {}) {
  const res = { _status: 200, _body: null, _headers: {} };
  res.status = s => { res._status = s; return res; };
  res.json   = b => { res._body = b; return res; };
  res.setHeader = (k, v) => { res._headers[k] = v; return res; };
  res.end    = () => res;
  await handler({ method, query, headers, body }, res);
  return { status: res._status, body: res._body, headers: res._headers };   // headers: BC-23E
}

// ── Console capture (secret-leak checks) ─────────────────────────────────────
export const captured = [];
for (const lvl of ['log', 'warn', 'error', 'info']) {
  const orig = console[lvl].bind(console);
  console[lvl] = (...a) => {
    captured.push(a.map(x => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' '));
    if (process.env.SEC_VERBOSE) orig(...a);
  };
}
const out = (...a) => process.stdout.write(a.join(' ') + '\n');

// ── Minimal runner ───────────────────────────────────────────────────────────
export function makeRunner(suiteName) {
  let passed = 0, failed = 0;
  const results = [];
  out(`\n── ${suiteName} ──`);
  return {
    async t(id, requirement, fn) {
      let ok = false, detail = '';
      try {
        const r = await fn();
        ok = r === true || r?.ok === true;
        detail = r?.detail || '';
      } catch (e) { detail = 'threw: ' + e.message; }
      const ev = `protectedReads=${protectedDataReads().length} membershipReads=${membershipReads().length} ` +
                 `unauthProtected=${unauthProtectedAttempts().length} writes=${state.writes.length}`;
      results.push({ id, requirement, ok, detail, ev });
      if (ok) { passed++; out(`  ✅ ${id} ${requirement} [${ev}]${detail ? ' — ' + detail : ''}`); }
      else    { failed++; out(`  ❌ ${id} ${requirement} [${ev}] — ${detail}`); }
    },
    finish() {
      if (state.unknown.length || blockedNodeRequests.length) {
        failed++;
        out(`  ❌ NETWORK-ISOLATION unexpected network: ${JSON.stringify([...state.unknown, ...blockedNodeRequests])}`);
      } else { passed++; out('  ✅ NETWORK-ISOLATION no real network attempted'); }
      out(`\n── Results: ${passed} passed, ${failed} failed ──`);
      if (process.env.SEC_EVIDENCE_DIR) {
        import('node:fs').then(fs => fs.writeFileSync(
          `${process.env.SEC_EVIDENCE_DIR}/${suiteName.replace(/[^A-Za-z0-9]+/g, '_')}.json`,
          JSON.stringify(results, null, 1)));
      }
      if (failed) process.exitCode = 1;
    },
  };
}
