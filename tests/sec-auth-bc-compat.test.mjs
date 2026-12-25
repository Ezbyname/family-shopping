// tests/sec-auth-bc-compat.test.mjs — PROD-AUTH-002-FIX backward compatibility (Owner option B).
//
// Contract under test (Owner decision 2026-11-26, strict option B):
//   - Authorization header ABSENT + protected scope (legacy 3.2.7 client)
//       → 200, PUBLIC data only, protectedComplete:false, protectedStatus 'public_only',
//         ZERO membership reads, ZERO override/manual reads, ZERO writes.
//   - Authorization header PRESENT but empty / malformed / invalid / expired → 401.
//   - Valid token, wrong user → 403; valid token, non-member → 403.
//   - Write endpoint (/api/manual-price) never gets the compatibility path → 410.
//
// BC-20 runs the REAL 3.2.7 client functions extracted from baseline commit b9b437d
// (`git show b9b437d:app.js` / `js/pd-location.js`) against the REAL handlers through
// an in-process bridge — no client behaviour is re-implemented here.
//
// Synthetic, network-isolated (see tests/_sec-harness.mjs).
import './_freshness-globals.mjs';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { reset, state, call, bearer, TOKEN, UID, GROUP_A, GROUP_B, BC_OFFICIAL, BC_OTHER, BC_MANUAL,
         makeRunner, syntheticVerifier, protectedDataReads, membershipReads, unauthProtectedAttempts,
         captured } from './_sec-harness.mjs';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests, extractBearer } from '../api/_auth.js';
import prices, { _resetStoreCache } from '../api/prices.js';
import basket from '../api/basket-compare.js';
import manualPrice from '../api/manual-price.js';
import * as apiAuth from '../js/api-auth.js';
import * as pdCur from '../js/pd-location.js';

const R = makeRunner('Suite BC — Backward compatibility (strict option B)');
const fresh = (opts) => { reset(opts); __resetAdminTokenForTests(); _resetStoreCache(); __setIdTokenVerifierForTests(syntheticVerifier); };
const zero = () => protectedDataReads().length === 0 && membershipReads().length === 0 && state.writes.length === 0;
const text = r => JSON.stringify(r.body);
const PRIVATE_MARKERS = ['PRIVATE', 'Corner Shop', 'Bob Shop', 'submittedByUserId', 'submittedByAvatar',
                         'reportedByUserId', UID.alice, UID.bob, 'reason'];
const leaksNothing = r => PRIVATE_MARKERS.every(m => !text(r).includes(m));
const getP  = (query, headers = {}) => call(prices, { query, headers });
const postB = (body, headers = {})  => call(basket, { method: 'POST', body, headers });
const basketItems = [{ barcode: BC_OFFICIAL, quantity: 1 }, { barcode: BC_OTHER, quantity: 1 }];
const isLegacy = (r, layers) => r.status === 200 && r.body.protectedComplete === false &&
  Object.entries(layers).every(([k, v]) => r.body.protectedStatus?.[k] === v);

// ── Source extraction (same technique as fs-cart-branch-nav-001) ──────────────
const ROOT = new URL('..', import.meta.url);
const BASE_APP = execSync('git show b9b437d:app.js', { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
const BASE_PD  = execSync('git show b9b437d:js/pd-location.js', { cwd: ROOT, encoding: 'utf8' });
const CUR_APP  = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const pdBase   = await import('data:text/javascript;base64,' + Buffer.from(BASE_PD).toString('base64'));

// Uses the LAST definition: app.js redefines some window.* handlers (e.g. an early
// openBasketCompare stub is overwritten later), and the last assignment is what runs.
function extract(src, re, label, suffix = '') {
  const all = [...src.matchAll(new RegExp(re.source, 'g'))];
  if (!all.length) throw new Error('not found: ' + label);
  const start = all[all.length - 1].index;
  let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1) + suffix;
  }
  throw new Error('unbalanced ' + label);
}
const fnSrc  = (src, n) => extract(src, new RegExp(`(async\\s+)?function\\s+${n}\\s*\\(`), n);
const winSrc = (src, n) => extract(src, new RegExp(`window\\.${n}\\s*=\\s*(async\\s+)?function\\s*\\(`), n, ';');
// Evaluate extracted source with every free variable supplied by `ctx` (sloppy-mode `with`).
const load = (code, ret, ctx) => new Function('ctx', `with (ctx) {\n${code}\nreturn ${ret};\n}`)(ctx);

// In-process bridge: client fetch(url, init) → real handler. Records what the client sent.
function bridge(log) {
  return async (url, init = {}) => {
    const u = new URL(String(url), 'http://app.local');
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = v;
    log.push({ url: String(url), headers, body: init.body });
    let r;
    if (u.pathname === '/api/prices') {
      const query = {};
      for (const [k, v] of u.searchParams) query[k] = k in query ? [].concat(query[k], v) : v;
      r = await call(prices, { query, headers });
    } else if (u.pathname === '/api/basket-compare') {
      r = await call(basket, { method: init.method || 'GET', headers, body: init.body ? JSON.parse(init.body) : undefined });
    } else throw new Error('bridge: unexpected ' + url);
    log[log.length - 1].status = r.status;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
}

// ═════════════════════ Legacy (no Authorization header) ═════════════════════
await R.t('BC-01', 'legacy barcode request + userId, no header → 200 public-only, overrides public_only, zero protected/membership reads/writes', async () => {
  fresh(); const r = await getP({ barcode: BC_OFFICIAL, userId: UID.alice });
  return { ok: isLegacy(r, { overrides: 'public_only', manual: 'not_requested' }) && r.body.prices.length === 2 &&
               r.body.prices.every(p => p.override === null && p.sourceDisplay === 'official' && p.displayPrice === p.price) &&
               zero() && unauthProtectedAttempts().length === 0 && state.verifyCalls === 0 && leaksNothing(r) };
});
await R.t('BC-02', 'legacy barcode request + groupId, no header → public-only, manual NOT read, no group rows', async () => {
  fresh(); const rm = await getP({ barcode: BC_MANUAL, groupId: GROUP_A });
  const okManual = isLegacy(rm, { overrides: 'not_requested', manual: 'public_only' }) && rm.body.prices.length === 0 && zero();
  fresh(); const ro = await getP({ barcode: BC_OFFICIAL, groupId: GROUP_A });
  const okOfficial = isLegacy(ro, { manual: 'public_only' }) && ro.body.prices.length === 2 && zero();
  return { ok: okManual && okOfficial && leaksNothing(rm) && leaksNothing(ro) && state.verifyCalls === 0 };
});
await R.t('BC-03', 'legacy request with BOTH userId and groupId → both layers public_only, zero protected reads', async () => {
  fresh();
  const rs = [await getP({ barcode: BC_OFFICIAL, userId: UID.bob, groupId: GROUP_B }),
              await getP({ barcode: BC_MANUAL,   userId: UID.bob, groupId: GROUP_B })];
  return { ok: rs.every(r => isLegacy(r, { overrides: 'public_only', manual: 'public_only' }) && leaksNothing(r)) &&
               rs[0].body.prices.length === 2 && rs[1].body.prices.length === 0 && zero() && unauthProtectedAttempts().length === 0 };
});
await R.t('BC-04', 'legacy NAME-SEARCH request with userId+groupId → public results, protectedComplete:false, zero protected reads', async () => {
  fresh(); const r = await getP({ q: 'milk', userId: UID.alice, groupId: GROUP_A });
  return { ok: isLegacy(r, { overrides: 'public_only', manual: 'public_only' }) && r.body.results.length >= 1 &&
               r.body.results.every(p => (p.prices || []).every(x => x.override == null)) && zero() && leaksNothing(r) };
});
await R.t('BC-05', 'legacy group-scoped BASKET request, no header → public comparison, manual public_only, zero reads of protected data', async () => {
  fresh(); const pub = await postB({ items: basketItems });
  fresh(); const r = await postB({ items: [...basketItems, { barcode: BC_MANUAL, quantity: 1 }], groupId: GROUP_A });
  const totalsOk = r.body.results?.[0]?.total === pub.body.results?.[0]?.total;
  return { ok: isLegacy(r, { manual: 'public_only' }) && totalsOk && r.body.results.length === pub.body.results.length &&
               zero() && !text(r).includes('Corner Shop') && state.verifyCalls === 0,
           detail: `total=${r.body.results?.[0]?.total}` };
});

// ═════════════════════ Header present → no downgrade ═════════════════════
await R.t('BC-06', 'EMPTY Authorization header ("" / "   ") is NOT absent → 401 auth_invalid, zero reads, verifier not called', async () => {
  fresh();
  const rs = [await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, { authorization: '' }),
              await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, { authorization: '   ' }),
              await getP({ q: 'milk', groupId: GROUP_A }, { authorization: '' }),
              await postB({ items: basketItems, groupId: GROUP_A }, { authorization: '' })];
  const unit = extractBearer({ headers: { authorization: '' } }).state === 'malformed' &&
               extractBearer({ headers: { Authorization: '' } }).state === 'malformed' &&
               extractBearer({ headers: {} }).state === 'missing';
  return { ok: unit && rs.every(r => r.status === 401 && r.body.error === 'auth_invalid') && zero() &&
               state.verifyCalls === 0 && state.offCalls === 0, detail: rs.map(r => r.status).join(',') };
});
await R.t('BC-07', 'malformed Authorization header → 401, zero reads, no public downgrade', async () => {
  fresh();
  const hs = ['Basic dXNlcjpwYXNz', 'Bearer', 'Bearer ', 'bearer ' + TOKEN.alice, TOKEN.alice, 'Bearer ' + TOKEN.alice + ' x'];
  const rs = [];
  for (const h of hs) rs.push(await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, { authorization: h }));
  rs.push(await postB({ items: basketItems, groupId: GROUP_A }, { authorization: 'Basic x' }));
  return { ok: rs.every(r => r.status === 401 && !('prices' in r.body) && !('results' in r.body)) && zero() && state.verifyCalls === 0 };
});
await R.t('BC-08', 'invalid token (rejected by verifier) → 401 on prices, search and basket, zero reads', async () => {
  fresh();
  const rs = [await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.rejected)),
              await getP({ q: 'milk', groupId: GROUP_A }, bearer(TOKEN.rejected)),
              await postB({ items: basketItems, groupId: GROUP_A }, bearer(TOKEN.rejected))];
  return { ok: rs.every(r => r.status === 401 && r.body.error === 'auth_invalid') && zero() && state.offCalls === 0 };
});
await R.t('BC-09', 'expired token → 401, zero reads (no legacy downgrade)', async () => {
  fresh();
  const rs = [await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.expired)),
              await postB({ items: basketItems, groupId: GROUP_A }, bearer(TOKEN.expired))];
  return { ok: rs.every(r => r.status === 401 && r.body.error === 'auth_invalid') && zero() };
});
await R.t('BC-10', 'valid token + mismatched userId → 403, zero protected reads, no other-user data', async () => {
  fresh(); const r = await getP({ barcode: BC_OFFICIAL, userId: UID.bob }, bearer(TOKEN.alice));
  return { ok: r.status === 403 && r.body.error === 'forbidden' && zero() && !text(r).includes('BOB-PRIVATE') };
});
await R.t('BC-11', 'valid token + non-member groupId → 403 after ONE membership check, zero manualPrices reads', async () => {
  fresh();
  const r  = await getP({ barcode: BC_MANUAL, groupId: GROUP_B }, bearer(TOKEN.alice));
  const rb = await postB({ items: [{ barcode: BC_MANUAL, quantity: 1 }], groupId: GROUP_B }, bearer(TOKEN.alice));
  const m  = membershipReads();
  return { ok: r.status === 403 && rb.status === 403 && protectedDataReads().length === 0 && state.writes.length === 0 &&
               m.length === 2 && m.every(x => x.authed && x.path === `groups/${GROUP_B}/members/${UID.alice}`) &&
               !text(r).includes('Bob Shop') && !text(rb).includes('Bob Shop') };
});

// ═════════════════════ Authorized / degraded ═════════════════════
await R.t('BC-12', 'valid token + own userId → override applied, allowlisted, protectedComplete:true, own path only', async () => {
  fresh(); const r = await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.alice));
  const reads = protectedDataReads();
  const row = r.body.prices.find(p => p.override);
  return { ok: r.status === 200 && r.body.protectedComplete === true && r.body.protectedStatus.overrides === 'ok' &&
               row && row.displayPrice === 8.5 && Object.keys(row.override).sort().join() === 'overridePrice,updatedAt' &&
               reads.length === 1 && reads[0].authed && reads[0].path === `userPriceOverrides/${UID.alice}/${BC_OFFICIAL}` &&
               !text(r).includes('ALICE-PRIVATE-REASON') && state.writes.length === 0 };
});
await R.t('BC-13', 'valid token + member groupId → group manual rows (allowlisted), protectedComplete:true; basket includes manual', async () => {
  fresh();
  const r = await getP({ barcode: BC_MANUAL, groupId: GROUP_A }, bearer(TOKEN.alice));
  const row = r.body.prices[0];
  const rowOk = row && row.price === 21.5 && !('submittedByUserId' in row) && !('note' in row) && !('groupId' in row);
  const rb = await postB({ items: [{ barcode: BC_MANUAL, quantity: 1 }], groupId: GROUP_A }, bearer(TOKEN.alice));
  return { ok: r.status === 200 && r.body.protectedComplete === true && r.body.protectedStatus.manual === 'ok' && rowOk &&
               rb.status === 200 && rb.body.protectedComplete === true && rb.body.results.length >= 1 &&
               protectedDataReads().every(x => x.authed && x.path.startsWith(`manualPrices/${GROUP_A}/`)) &&
               !text(r).includes('GROUP-A-PRIVATE-NOTE') && !text(r).includes('Bob Shop') && state.writes.length === 0 };
});
await R.t('BC-14', 'authorization infrastructure unavailable → public data, status unavailable, protectedComplete:false, no privileged reads', async () => {
  fresh();   // (a) token verifier unavailable
  const a  = await getP({ barcode: BC_OFFICIAL, userId: UID.alice, groupId: GROUP_A }, bearer(TOKEN.unavailable));
  const aOk = a.status === 200 && a.body.protectedComplete === false && a.body.protectedStatus.overrides === 'unavailable' &&
              a.body.protectedStatus.manual === 'unavailable' && a.body.prices.length === 2 && zero();
  fresh({ oauthMode: 'fail400' });   // (b) service-account auth broken (observed Production state)
  const b  = await getP({ barcode: BC_MANUAL, userId: UID.alice, groupId: GROUP_A }, bearer(TOKEN.alice));
  const bb = await postB({ items: basketItems, groupId: GROUP_A }, bearer(TOKEN.alice));
  const bOk = b.status === 200 && b.body.protectedComplete === false && b.body.protectedStatus.manual === 'unavailable' &&
              b.body.protectedStatus.overrides === 'unavailable' && b.body.prices.length === 0 &&
              bb.status === 200 && bb.body.protectedComplete === false && bb.body.protectedStatus.manual === 'unavailable' &&
              protectedDataReads().length === 0 && unauthProtectedAttempts().length === 0 && state.writes.length === 0;
  return { ok: aOk && bOk };
});
await R.t('BC-15', 'protected read FAILS after successful authorization → unavailable, protectedComplete:false (never true)', async () => {
  fresh({ failPaths: ['userPriceOverrides'] });
  const a = await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.alice));
  fresh({ failPaths: ['manualPrices'] });
  const b = await getP({ barcode: BC_MANUAL, groupId: GROUP_A }, bearer(TOKEN.alice));
  const bb = await postB({ items: [{ barcode: BC_MANUAL, quantity: 1 }], groupId: GROUP_A }, bearer(TOKEN.alice));
  return { ok: a.status === 200 && a.body.protectedComplete === false && a.body.protectedStatus.overrides === 'unavailable' &&
               a.body.prices.length === 2 && a.body.prices.every(p => p.override === null) &&
               b.status === 200 && b.body.protectedComplete === false && b.body.protectedStatus.manual === 'unavailable' &&
               bb.status === 200 && bb.body.protectedComplete === false && unauthProtectedAttempts().length === 0 };
});

// ═════════════════════ Identifier validation (legacy cannot bypass) ═════════════════════
await R.t('BC-16', 'malformed / repeated / ambiguous identifiers → 400 WITH and WITHOUT a header, zero reads', async () => {
  fresh();
  const bad = [{ userId: [UID.alice, UID.bob] }, { groupId: [GROUP_A, GROUP_B] }, { userId: 'a b' }, { userId: 'x'.repeat(129) },
               { groupId: '12345' }, { groupId: 'abcdef' }, { groupId: '1111111' }, { userId: 'a.b' }, { userId: 'a#b' }];
  const rs = [];
  for (const q of bad) {
    rs.push(await getP({ barcode: BC_OFFICIAL, ...q }));
    rs.push(await getP({ barcode: BC_OFFICIAL, ...q }, bearer(TOKEN.alice)));
    rs.push(await getP({ q: 'milk', ...q }));
  }
  for (const groupId of [[GROUP_A], 111111, 'abc', { x: 1 }]) rs.push(await postB({ items: basketItems, groupId }));
  return { ok: rs.every(r => r.status === 400 && r.body.error === 'invalid_identifier') && state.reads.length === 0 &&
               state.writes.length === 0 && state.verifyCalls === 0 && state.offCalls === 0, detail: `requests=${rs.length}` };
});
await R.t('BC-17', 'path-traversal-like identifiers → 400 (legacy and authenticated), nothing read outside public paths', async () => {
  fresh();
  const ids = [{ userId: `../userPriceOverrides/${UID.bob}` }, { userId: `${UID.alice}/../${UID.bob}` }, { userId: '..%2F' + UID.bob },
               { groupId: `../${GROUP_B}` }, { groupId: `${GROUP_A}/members` }, { groupId: '%2e%2e' }];
  const rs = [];
  for (const q of ids) { rs.push(await getP({ barcode: BC_OFFICIAL, ...q })); rs.push(await getP({ barcode: BC_OFFICIAL, ...q }, bearer(TOKEN.alice))); }
  return { ok: rs.every(r => r.status === 400) && state.reads.length === 0 && state.writes.length === 0 };
});
await R.t('BC-18', 'legacy responses expose NO protected data or identity metadata (full matrix)', async () => {
  fresh();
  const rs = [await getP({ barcode: BC_OFFICIAL, userId: UID.alice, groupId: GROUP_A }),
              await getP({ barcode: BC_MANUAL,   userId: UID.bob,   groupId: GROUP_B }),
              await getP({ q: 'milk', userId: UID.bob, groupId: GROUP_B }),
              await postB({ items: [...basketItems, { barcode: BC_MANUAL, quantity: 1 }], groupId: GROUP_B })];
  return { ok: rs.every(r => r.status === 200 && leaksNothing(r) && r.body.protectedComplete === false) && zero() &&
               unauthProtectedAttempts().length === 0 };
});

// ═════════════════════ Write endpoint never gets compatibility ═════════════════════
await R.t('BC-19', '/api/manual-price stays disabled for every header variant → 410, zero reads/writes, no token exchange', async () => {
  fresh();
  const body = { barcode: BC_MANUAL, price: 5, chainName: 'X', userId: UID.alice, groupId: GROUP_A };
  const rs = [await call(manualPrice, { method: 'POST', body }),
              await call(manualPrice, { method: 'POST', body, headers: { authorization: '' } }),
              await call(manualPrice, { method: 'POST', body, headers: bearer(TOKEN.alice) }),
              await call(manualPrice, { method: 'POST', body: '{bad', headers: bearer(TOKEN.expired) }),
              await call(manualPrice, { method: 'GET', query: { barcode: BC_MANUAL } })];
  return { ok: rs.every(r => r.status === 410 && r.body.error === 'endpoint_disabled' && !text(r).includes(BC_MANUAL)) &&
               state.reads.length === 0 && state.writes.length === 0 && state.oauthCalls === 0 && state.verifyCalls === 0 };
});

// ═════════════════════ BC-20 — REAL 3.2.7 client code from b9b437d ═════════════════════
await R.t('BC-20', 'baseline b9b437d client (_fetchPricesForBarcode, _pdFetchPrices, openBasketCompare) works against the new server', async () => {
  fresh();
  const log = [];
  const fetch = bridge(log);
  const common = { fetch, navigator: { onLine: true }, myId: UID.alice, groupId: GROUP_A, console: { warn() {}, log() {} } };

  // 1. Price chip / list lookup (System-1)
  const fp = load(fnSrc(BASE_APP, '_fetchPricesForBarcode'), '_fetchPricesForBarcode', {
    ...common, window: {}, _pcGet: () => null, _pcSet: () => {}, _priceCache: {}, _pcLoadLS: () => null,
    _hasLoc: () => false, _locLat: () => 0, _locLng: () => 0, _nearbyRadius: 10 });
  const r1 = await fp(BC_OFFICIAL);
  const r1m = await fp(BC_MANUAL);

  // 2. Price-details sheet, national ('all') mode — the path that would break under a strict 401
  const pdf = load(fnSrc(BASE_APP, '_pdFetchPrices'), '_pdFetchPrices', {
    ...common, ...pdBase, _pdCacheGet: () => null, _pdCacheSet: () => {}, _pdMode: 'all', _selectedLocation: null,
    _selectedCities: [], _radiusExplicitlySet: false, _nearbyRadius: 10, _pdName: 'Milk' });
  const r2 = await pdf(BC_OFFICIAL);

  // 3. Full-basket comparison with groupId in the POST body
  const el = () => ({ innerHTML: '', textContent: '', classList: { add() {}, remove() {} } });
  const nodes = { 'bc-overlay': el(), 'bc-body': el(), 'bc-sub': el() };
  let rendered = null;
  const win = {};
  load(winSrc(BASE_APP, 'openBasketCompare'), 'null', {
    ...common, window: win, document: { getElementById: id => nodes[id] || null, body: el() },
    items: { a: { name: 'Milk', barcode: BC_OFFICIAL, qty: 1 }, b: { name: 'Bread', barcode: BC_OTHER, qty: 1 } },
    isValidBarcode: b => /^\d{8,14}$/.test(b), _hasLoc: () => false, _locLat: () => 0, _locLng: () => 0, _nearbyRadius: 10,
    _bcFocusStore: null, _bcAbort: null, esc: s => String(s),
    _renderBasketCompare: (data, reqItems) => { rendered = { data, reqItems }; } });
  await win.openBasketCompare();

  const sentScope = log.filter(x => /userId=|groupId=/.test(x.url) || (x.body && x.body.includes('groupId')));
  const noAuthSent = log.every(x => !('authorization' in x.headers));
  const ok =
    r1 && !r1.fromCache && r1.prices.length === 2 && r1.prices.every(p => p.override === null) &&
    r1m && Array.isArray(r1m.prices) && r1m.prices.length === 0 &&
    r2 && r2.prices.length === 2 &&
    rendered && rendered.data.results.length === 2 && rendered.data.results[0].total === 13 &&
    !nodes['bc-body'].innerHTML.includes('לא ניתן לטעון') &&
    log.length === 4 && log.every(x => x.status === 200) && sentScope.length === 4 && noAuthSent &&
    zero() && unauthProtectedAttempts().length === 0;
  return { ok, detail: `calls=${log.map(x => x.status).join(',')} chip=${r1?.prices?.length} pd=${r2?.prices?.length} basket=${rendered?.data?.results?.length}` };
});

// ═════════════════════ BC-21 — updated client handles incomplete protected data ═════════════════════
function curPdFetch({ auth, groupId = GROUP_A, mode = 'all' }) {
  const log = [];
  const fn = load(fnSrc(CUR_APP, '_pdFetchPrices'), '_pdFetchPrices', {
    fetch: bridge(log), navigator: { onLine: true }, console: { warn() {}, log() {} }, auth, groupId,
    ...pdCur, ...apiAuth, _pdCacheGet: () => null, _pdCacheSet: () => {}, _pdMode: mode, _selectedLocation: null,
    // PROD-AUTH-002 (BC-23): identity scope helpers used by _pdFetchPrices (purge covered by BC-23D).
    _pcScope: () => apiAuth.protectedCacheScope(auth, groupId), _priceCachesPurge: () => {},
    _membershipRevoked: () => {},   // BC-23D revocation handler (covered by sec-auth-mr-revocation)
    _selectedCities: [], _radiusExplicitlySet: false, _nearbyRadius: 10, _pdName: 'Milk' });
  return { fn, log };
}
const session = (token, uid) => ({ currentUser: { uid, getIdToken: async () => token } });
function curRenderEmpty(incomplete) {
  const body = { innerHTML: '' };
  load(fnSrc(CUR_APP, '_renderPriceDetail'), '_renderPriceDetail', {
    document: { getElementById: () => body }, navigator: { onLine: true }, _pdLastUpdateBy: null, _pdFromCache: false,
    _pcGet: () => null, PRICE_CACHE_TTL: 0, _pdBarcode: BC_MANUAL, _pdName: 'Cheese', _pdPrices: [], _pdBlocked: null,
    _pdMode: 'all', _pdGpsState: 'idle', _pdGpsError: null, _pdGpsErrorHtml: () => '', pdEmptyStateKind: pdCur.pdEmptyStateKind,
    pdEffR: pdCur.pdEffectiveRadius, _radiusExplicitlySet: false, _nearbyRadius: 10, esc: s => String(s),
    _jsAttr: s => JSON.stringify(s), _pdProtectedIncomplete: incomplete })();
  return body.innerHTML;
}
function curRenderBasket(data) {
  const body = { innerHTML: '' };
  load(fnSrc(CUR_APP, '_renderBasketCompare'), '_renderBasketCompare', {
    document: { getElementById: () => body }, _bcNavTargets: {}, _bcAllResults: [], _bcShownCount: 0,
    _hasLoc: () => false, _nextRadius: () => 20 })(data, []);
  return body.innerHTML;
}
await R.t('BC-21', 'updated client: incomplete protected data is flagged and shown (pd sheet + basket), complete results are not', async () => {
  const BANNER = 'מחירים אישיים ומשפחתיים אינם זמינים כרגע';
  const BC_BANNER = 'מחירים משפחתיים אינם זמינים כרגע';
  fresh();                                    // (a) member, backend OK → complete, Bearer only in header
  let t = curPdFetch({ auth: session(TOKEN.alice, UID.alice) });
  const a = await t.fn(BC_OFFICIAL);
  const aOk = a.protectedIncomplete === false && t.log.length === 1 && t.log[0].headers.authorization === 'Bearer ' + TOKEN.alice &&
              !t.log[0].url.includes(TOKEN.alice);
  fresh({ oauthMode: 'fail400' });            // (b) backend down → body protectedComplete:false → incomplete
  t = curPdFetch({ auth: session(TOKEN.alice, UID.alice) });
  const b = await t.fn(BC_OFFICIAL);
  const bOk = b.protectedIncomplete === true && b.prices.length === 2 && t.log.length === 1;
  fresh();                                    // (c) signed out → explicit public request (scope stripped), incomplete
  t = curPdFetch({ auth: { currentUser: null } });
  const c = await t.fn(BC_OFFICIAL);
  const cOk = c.protectedIncomplete === true && t.log.length === 1 && !/userId=|groupId=/.test(t.log[0].url) &&
              !('authorization' in t.log[0].headers);
  fresh();                                    // (d) non-member → 403 → ONE public fallback, no refresh loop
  t = curPdFetch({ auth: session(TOKEN.alice, UID.alice), groupId: GROUP_B });
  const d = await t.fn(BC_MANUAL);
  // Requests: protected (403) → ONE public barcode fallback → existing public name-search
  // fallback (empty barcode result). No retry of the protected request, no token after the 403.
  const dOk = d.protectedIncomplete === true && t.log[0].status === 403 &&
              t.log.filter(x => x.url.includes('barcode=')).length === 2 &&
              t.log.slice(1).every(x => !/groupId=|userId=/.test(x.url) && !('authorization' in x.headers));
  fresh();                                    // (e) persistent 401 → bounded (≤3 requests)
  t = curPdFetch({ auth: session(TOKEN.expired, UID.alice) });
  const e = await t.fn(BC_OFFICIAL);
  const eOk = e.protectedIncomplete === true && t.log.length === 3;
  // (f) UI: empty result with incomplete protected data is NOT shown as a plain "no prices" answer
  const htmlInc = curRenderEmpty(true), htmlOk = curRenderEmpty(false);
  const fOk = htmlInc.includes(BANNER) && htmlInc.includes('אין מחירים זמינים') && !htmlOk.includes(BANNER);
  // (g) basket: protectedComplete:false shows the note (also on an empty comparison); complete does not
  const gOk = curRenderBasket({ results: [], protectedComplete: false }).includes(BC_BANNER) &&
              !curRenderBasket({ results: [], protectedComplete: true }).includes(BC_BANNER) &&
              !curRenderBasket({ results: [] }).includes(BC_BANNER);
  return { ok: aOk && bOk && cOk && dOk && eOk && fOk && gOk, detail: [aOk, bOk, cOk, dOk, eOk, fOk, gOk].map(Number).join('') };
});

// ═════════════════════ BC-22 — public structural compatibility ═════════════════════
await R.t('BC-22', 'public price + basket responses: no protected fields; legacy response = public response + 2 status fields', async () => {
  fresh();
  const pub = await getP({ barcode: BC_OFFICIAL });
  const leg = await getP({ barcode: BC_OFFICIAL, userId: UID.alice, groupId: GROUP_A });
  const pubS = await getP({ q: 'milk' });
  const legS = await getP({ q: 'milk', userId: UID.alice });
  const pubB = await postB({ items: basketItems });
  const legB = await postB({ items: basketItems, groupId: GROUP_A });
  const keys = o => Object.keys(o).filter(k => k !== 'protectedStatus' && k !== 'protectedComplete').sort().join();
  const rowKeys = r => (r.body.prices || []).map(p => Object.keys(p).sort().join()).join('|');
  const noProt = r => !('protectedStatus' in r.body) && !('protectedComplete' in r.body);
  const ok = [pub, pubS, pubB].every(noProt) &&
    keys(pub.body) === keys(leg.body) && rowKeys(pub) === rowKeys(leg) &&
    JSON.stringify(pub.body.prices.map(p => p.displayPrice)) === JSON.stringify(leg.body.prices.map(p => p.displayPrice)) &&
    keys(pubS.body) === keys(legS.body) && pubS.body.results.length === legS.body.results.length &&
    keys(pubB.body) === keys(legB.body) && pubB.body.results[0].total === legB.body.results[0].total &&
    Array.isArray(pub.body.prices) && typeof pub.body.source === 'string' && Array.isArray(pubB.body.results);
  return { ok: ok && zero() };
});

// Secret hygiene over everything this suite logged.
await R.t('BC-H', 'no token or admin access token in any captured log line', async () => {
  const all = captured.join('\n');
  return Object.values(TOKEN).every(t => !all.includes(t)) && !all.includes(state.adminToken);
});

R.finish();
