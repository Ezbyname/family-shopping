// tests/fs-search-phone-001.test.mjs
// FS-SEARCH-PHONE-001 — the list chip showed a nationwide price (₪4.90) while the
// price-detail sheet, scoped to radius/city, got zero rows and claimed
// "אין מחירים זמינים / לא נמצאו מחירים רשמיים". Official prices DO exist nationally;
// only the selected area is empty. Fix: a scoped empty state with a
// "הצג מחירים בכל הארץ" action (_pdSetMode('all')) — pricing rules unchanged.
//
// FS-PD-WRONG-PRODUCT-001 — the name-search fallback used data.results?.[0] when the
// requested barcode was absent, so Cheetos (7290106663183) showed Cheese ravioli
// (7290003989539) rows. Fallback rows are accepted only from an exact barcode match.
//
// Runs the REAL _pdFetchPrices / _pdSetMode / _pdRefreshPrices / _renderPriceDetail
// extracted from app.js against a URL-routed fetch stub with fixtures taken from the
// 3.2.6 Preview reproduction.
//
// Negative control: PD_MODULE=<path to HEAD pd-location.js> APP_JS=<path to HEAD app.js>
// runs the same assertions against the pre-fix code (expected to fail).
import './_freshness-globals.mjs';
import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';

const pd  = await import(process.env.PD_MODULE ? pathToFileURL(process.env.PD_MODULE).href : '../js/pd-location.js');
// PROD-AUTH-002: _pdFetchPrices now depends on js/api-auth.js + the Firebase auth session.
globalThis.__apiAuth = await import('../js/api-auth.js');
const app = readFileSync(process.env.APP_JS || new URL('../app.js', import.meta.url), 'utf8');

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); fail++; }
}
function eq(a, b, m) { if (a !== b) throw new Error(`${m || 'eq'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
function ok(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function sliceBody(start, label) {
  let i = app.indexOf('{', app.indexOf(')', start)), depth = 0;
  for (; i < app.length; i++) {
    if (app[i] === '{') depth++;
    else if (app[i] === '}' && --depth === 0) return app.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces in ${label}`);
}
function extractFn(name) {
  const start = app.search(new RegExp(`(async\\s+)?function\\s+${name}\\s*\\(`));
  if (start < 0) throw new Error(`function ${name} not found in app.js`);
  return sliceBody(start, name);
}

const GENERIC   = 'אין מחירים זמינים';
const NO_OFFIC  = 'לא נמצאו מחירים רשמיים';
const CITY_MSG  = 'אין מחירים בערים שנבחרו';
const RADIUS_MSG = r => `אין מחירים בטווח של ${r} ק״מ`;
const NATIONAL  = 'הצג מחירים בכל הארץ';
const NAT_CTA   = `onclick="_pdSetMode('all')"`;
const MANUAL    = 'הוסף מחיר ידנית';

// ── Fixtures (3.2.6 Preview, 2026-11) ───────────────────────────────────────
const WHITE   = '7290004132903';   // גבינה לבנה 3% — 4 stores nationally
const CHEETOS = '7290106663183';   // צ׳יטוס Crunchy בטעם גבינה
const RAVIOLI = '7290003989539';   // Cheese ravioli
const EILAT   = { lat: 29.5577, lng: 34.9519, source: 'manual' };
const row = (store, price, extra = {}) => ({ source: 'official', chainName: 'שופרסל', storeId: store, storeName: `סניף ${store}`, price, displayPrice: price, ...extra });
const WHITE_NATIONAL = [row('11', 4.9), row('12', 5.2), row('13', 5.5), row('14', 5.9)];
const RAVIOLI_ROWS   = [1, 2, 3, 4, 5].map(i => row(`r${i}`, 12 + i, { distanceKm: i, name: 'Cheese ravioli' }));
const CHEETOS_ROW    = [row('c1', 5.4, { distanceKm: 2 })];

// Each route returns the parsed JSON for a URL; `log` records every request.
function routes(fallbackResults) {
  return url => {
    const u = new URL(url, 'https://x');
    const bc = u.searchParams.get('barcode');
    if (u.pathname === '/api/prices-by-city') return { results: [] };
    if (bc && u.searchParams.has('lat')) return { prices: [] };                  // nothing within radius
    if (bc === WHITE)   return { prices: WHITE_NATIONAL };                        // national
    if (bc)             return { prices: [] };
    if (u.searchParams.has('q')) return { results: fallbackResults };
    throw new Error('unexpected url ' + url);
  };
}

function makeSheet({ barcode, name, mode, location = null, cities = [], route }) {
  const body = { innerHTML: '' };
  const log = { urls: [] };
  const fetchStub = url => { log.urls.push(url); return Promise.resolve({ ok: true, json: async () => route(url) }); };
  const win = {};
  const factory = new Function(
    'document', 'navigator', 'window', 'fetch', 'pd', `
    const { pdBuildRequestUrl, pdExtractRows, pdRowEligible, pdShouldUseFallback, pdNameFallbackUrl,
            pdFallbackRows, pdEmptyStateKind, pdCacheKey: pdCKFn, pdEffectiveRadius: pdEffR } = pd;
    let _selectedLocation = ${JSON.stringify(location)}, _selectedCities = ${JSON.stringify(cities)};
    let _radiusExplicitlySet = false, _nearbyRadius = 3;
    let _pdProtectedIncomplete = false; // PROD-AUTH-002 state used by _renderPriceDetail
    let _pdPrices = [], _pdFromCache = false, _pdBlocked = null, _pdGpsState = 'idle', _pdGpsError = null;
    let _pdMode = ${JSON.stringify(mode)}, _pdLastUpdateBy = null, _pdFilters = new Set(), _pdSort = 'cheapest', _pdQty = 1;
    const _pdBarcode = ${JSON.stringify(barcode)}, _pdName = ${JSON.stringify(name)};
    const myId = 'u1', groupId = 'g1', PRICE_CACHE_TTL = 0, CHAIN_META = {};
    const { fetchWithProtectedScope, stripProtectedParams, hasProtectedParams, sessionUid,
            protectedCacheScope, protectedAccessDenied, membershipState, membershipVerified,
            noteMembershipVerified, noteMembershipUnverified, manualStatusVerifiesMembership } = globalThis.__apiAuth;
    const auth = { currentUser: { uid: myId, getIdToken: async () => 'test-id-token-000000000000' } };
    // PROD-AUTH-002 (BC-23): pd cache entries are identity-scoped; real _pcScope, purge not exercised here.
    ${extractFn('_pcScope')}
    const _priceCachesPurge = () => {}, _membershipRevoked = () => {};   // BC-23D handlers not exercised here
    const _pcGet = () => null, esc = s => String(s), _jsAttr = s => JSON.stringify(s);
    const _syncPdLocationUI = () => {}, _pdGpsErrorHtml = () => '';
    const sourceBadge = () => '', storeRowTitle = p => p.storeName, storeAddressLine = () => '',
          _freshnessLabel = () => ({ cls: '', label: '' }), normalizeStoreInfo = p => p;
    const _pdCache = {}; const PD_CACHE_TTL = 30 * 60 * 1000;
    ${extractFn('_pdCacheKey')}
    ${extractFn('_pdCacheGet')}
    ${extractFn('_pdCacheSet')}
    ${extractFn('_pdCacheInvalidate')}
    ${extractFn('_pdFetchPrices')}
    ${extractFn('_pdRefreshPrices')}
    ${extractFn('_pdSetMode')}
    ${extractFn('_renderPriceDetail')}
    return { refresh: _pdRefreshPrices, setMode: _pdSetMode, fetchOnce: _pdFetchPrices,
             state: () => ({ mode: _pdMode, barcode: _pdBarcode, name: _pdName, prices: _pdPrices, blocked: _pdBlocked }) };`);
  const s = factory({ getElementById: id => (id === 'pd-body' ? body : null) }, { onLine: true }, win, fetchStub, pd);
  return { ...s, body, log };
}
const settle = () => new Promise(r => setTimeout(r, 0));
async function open(opts) { const s = makeSheet(opts); s.refresh(); await settle(); await settle(); return s; }

// ══ A. FS-SEARCH-PHONE-001 ═════════════════════════════════════════════════
console.log('\nFS-SEARCH-PHONE-001 — scoped empty state');

await test('A1 pdEmptyStateKind: radius request with zero rows → no-prices-in-scope', () => {
  eq(pd.pdEmptyStateKind(null, 'radius', 'idle'), 'no-prices-in-scope');
  eq(pd.pdEmptyStateKind(null, 'radius'), 'no-prices-in-scope');
});
await test('A2 pdEmptyStateKind: city request with zero rows → no-prices-in-scope', () => {
  eq(pd.pdEmptyStateKind(null, 'city', 'idle'), 'no-prices-in-scope');
  eq(pd.pdEmptyStateKind(undefined, 'city'), 'no-prices-in-scope');
});
await test('A3 pdEmptyStateKind: all mode with zero rows → ordinary no-prices', () => {
  eq(pd.pdEmptyStateKind(null, 'all', 'idle'), 'no-prices');
  eq(pd.pdEmptyStateKind(null, 'all', 'location-error'), 'no-prices');
});
await test('A7 location-required / GPS / blocked / failed states unchanged', () => {
  eq(pd.pdEmptyStateKind('no-location', 'radius', 'idle'), 'location-required');
  eq(pd.pdEmptyStateKind('no-location', 'radius', 'locating'), 'locating');
  eq(pd.pdEmptyStateKind(null, 'radius', 'location-error'), 'location-error');
  eq(pd.pdEmptyStateKind('no-cities', 'city', 'idle'), 'no-prices', 'city without cities made no request');
  eq(pd.pdEmptyStateKind('request-failed', 'radius'), 'no-prices', 'failed request is not "in scope"');
  eq(pd.pdEmptyStateKind('request-failed', 'city'), 'no-prices');
});

await test('A1/A4 national 4 rows + radius 0 → scoped radius message + national action (no false "no official prices")', async () => {
  const s = await open({ barcode: WHITE, name: 'גבינה לבנה 3%', mode: 'radius', location: EILAT, route: routes([{ barcode: WHITE, prices: [] }]) });
  ok(s.log.urls[0].includes(`barcode=${WHITE}&lat=29.5577&lng=34.9519&radiusKm=10`), 'radius-10 request: ' + s.log.urls[0]);
  const html = s.body.innerHTML;
  ok(html.includes(RADIUS_MSG(10)), 'radius message with N=10');
  ok(html.includes(NATIONAL) && html.includes(NAT_CTA), 'national action wired to _pdSetMode(\'all\')');
  ok(html.includes(MANUAL), 'manual-price action kept');
  ok(!html.includes(NO_OFFIC), 'must not claim no official prices');
  ok(!html.includes(GENERIC), 'must not show generic empty title');
});

await test('A2/A5 national 4 rows + city 0 → scoped city message + national action', async () => {
  const s = await open({ barcode: WHITE, name: 'גבינה לבנה 3%', mode: 'city', cities: ['תל אביב'], route: routes([]) });
  ok(s.log.urls[0].startsWith('/api/prices-by-city?barcode=' + WHITE), 'city request');
  eq(s.log.urls.length, 1, 'no name fallback in city mode');
  const html = s.body.innerHTML;
  ok(html.includes(CITY_MSG), 'city message');
  ok(html.includes(NATIONAL) && html.includes(NAT_CTA), 'national action');
  ok(html.includes(MANUAL), 'manual-price action kept');
  ok(!html.includes(NO_OFFIC) && !html.includes(GENERIC), 'no false claim');
});

await test('A6 "הצג מחירים בכל הארץ" → _pdSetMode(\'all\') reloads the SAME barcode nationally and shows its 4 prices', async () => {
  const s = await open({ barcode: WHITE, name: 'גבינה לבנה 3%', mode: 'radius', location: EILAT, route: routes([{ barcode: WHITE, prices: [] }]) });
  const before = s.log.urls.length;
  s.setMode('all'); await settle(); await settle();
  const url = s.log.urls[before];
  eq(url, `/api/prices?barcode=${WHITE}&userId=u1&groupId=g1`, 'national request for same barcode');
  eq(s.state().mode, 'all'); eq(s.state().barcode, WHITE);
  eq(s.state().prices.length, 4, 'national rows');
  ok(s.body.innerHTML.includes('₪4.90'), 'cheapest national price shown');
  ok(!s.body.innerHTML.includes(RADIUS_MSG(10)), 'scoped message gone');
});

await test('A3 all mode with zero rows → existing generic empty state (unchanged)', async () => {
  const s = await open({ barcode: CHEETOS, name: '', mode: 'all', route: routes([]) });
  ok(s.body.innerHTML.includes(GENERIC) && s.body.innerHTML.includes(NO_OFFIC), 'generic text kept for national scope');
  ok(!s.body.innerHTML.includes(NAT_CTA), 'no national action when already national');
});

await test('failed request in radius mode → not reported as scoped-empty', async () => {
  const s = makeSheet({ barcode: WHITE, name: 'x', mode: 'radius', location: EILAT, route: () => { throw new Error('boom'); } });
  s.refresh(); await settle(); await settle();
  eq(s.state().blocked, 'request-failed');
  ok(!s.body.innerHTML.includes(RADIUS_MSG(10)), 'no scoped message for a failed request');
});

// ══ B. FS-PD-WRONG-PRODUCT-001 ═════════════════════════════════════════════
console.log('\nFS-PD-WRONG-PRODUCT-001 — fallback accepts only an exact barcode match');

await test('B pdFallbackRows: no exact match → zero rows (never results[0])', () => {
  ok(typeof pd.pdFallbackRows === 'function', 'pdFallbackRows exported');
  eq(pd.pdFallbackRows({ results: [{ barcode: RAVIOLI, prices: RAVIOLI_ROWS }] }, CHEETOS).length, 0);
  eq(pd.pdFallbackRows({ results: [] }, CHEETOS).length, 0);
  eq(pd.pdFallbackRows({}, CHEETOS).length, 0);
  eq(pd.pdFallbackRows(null, CHEETOS).length, 0);
  eq(pd.pdFallbackRows({ results: [{ prices: RAVIOLI_ROWS }] }, CHEETOS).length, 0, 'missing barcode is not a match');
});
await test('B pdFallbackRows: exact match among later entries is selected (not required to be results[0])', () => {
  const data = { results: [{ barcode: RAVIOLI, prices: RAVIOLI_ROWS }, { barcode: '729010666318', prices: RAVIOLI_ROWS }, { barcode: CHEETOS, prices: CHEETOS_ROW }] };
  eq(pd.pdFallbackRows(data, CHEETOS), CHEETOS_ROW);
});
await test('B pdFallbackRows: barcode identity is exact (prefix / similar name never matches)', () => {
  eq(pd.pdFallbackRows({ results: [{ barcode: '07290106663183', name: 'צ׳יטוס Crunchy בטעם גבינה', prices: RAVIOLI_ROWS }] }, CHEETOS).length, 0);
  eq(pd.pdFallbackRows({ results: [{ barcode: 7290106663183, prices: CHEETOS_ROW }] }, CHEETOS), CHEETOS_ROW, 'numeric barcode equal by value');
});

await test('B Cheetos radius sheet + fallback returning only Cheese ravioli → ZERO rows, no ravioli, scoped-empty', async () => {
  const s = await open({ barcode: CHEETOS, name: 'צ׳יטוס Crunchy בטעם גבינה', mode: 'radius', location: EILAT,
    route: routes([{ barcode: RAVIOLI, name: 'Cheese ravioli', prices: RAVIOLI_ROWS }]) });
  ok(s.log.urls.some(u => u.startsWith('/api/prices?q=')), 'fallback ran');
  eq(s.state().prices.length, 0, 'accepted rows');
  eq(s.state().barcode, CHEETOS, 'requested barcode stays active');
  eq(s.state().name, 'צ׳יטוס Crunchy בטעם גבינה', 'requested name kept');
  const html = s.body.innerHTML;
  for (const r of RAVIOLI_ROWS) ok(!html.includes(r.storeName) && !html.includes(`₪${r.price.toFixed(2)}`), 'ravioli row leaked: ' + r.storeName);
  ok(html.includes(RADIUS_MSG(10)) && html.includes(NAT_CTA), 'scoped-empty state');
  ok(html.includes(`openMp2("${CHEETOS}"`), 'manual action targets Cheetos');
});

await test('B Cheetos all-mode sheet + fallback returning only ravioli → generic empty, never ravioli', async () => {
  const s = await open({ barcode: CHEETOS, name: 'צ׳יטוס Crunchy בטעם גבינה', mode: 'all',
    route: routes([{ barcode: RAVIOLI, name: 'Cheese ravioli', prices: RAVIOLI_ROWS.map(r => ({ ...r, distanceKm: undefined })) }]) });
  eq(s.state().prices.length, 0, 'accepted rows');
  ok(s.body.innerHTML.includes(GENERIC), 'ordinary empty state');
  ok(!s.body.innerHTML.includes('סניף r1'), 'no ravioli rows');
});

await test('B fallback with Cheetos as a later entry → only Cheetos rows rendered', async () => {
  const s = await open({ barcode: CHEETOS, name: 'צ׳יטוס Crunchy בטעם גבינה', mode: 'radius', location: EILAT,
    route: routes([{ barcode: RAVIOLI, prices: RAVIOLI_ROWS }, { barcode: CHEETOS, prices: CHEETOS_ROW }]) });
  eq(s.state().prices.length, 1);
  ok(s.body.innerHTML.includes('סניף c1') && s.body.innerHTML.includes('₪5.40'), 'Cheetos row');
  ok(!s.body.innerHTML.includes('סניף r1'), 'no ravioli rows');
});

await test('B source guard: app.js fallback no longer falls back to results[0]', () => {
  const fn = extractFn('_pdFetchPrices');
  ok(!/results\?\.\[0\]|results\[0\]/.test(fn), '_pdFetchPrices must not reference results[0]');
  ok(fn.includes('pdFallbackRows(data, barcode)'), 'uses pdFallbackRows');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
