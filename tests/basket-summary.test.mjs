// tests/basket-summary.test.mjs — BASKET-01 (3.2.8): the savings summary compares equivalent
// COMPLETE baskets only. Pure-function cases, the REAL handler with synthetic Firebase REST data
// (ranking, partial baskets, missing counts, radius filtering), the REAL app.js banner condition,
// and a negative control proving the defective 3.2.7 calculation FAILS these expectations.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

process.env.FIREBASE_DATABASE_URL = 'https://test-project.firebaseio.com';
delete process.env.FIREBASE_CLIENT_EMAIL;
delete process.env.FIREBASE_PRIVATE_KEY;
const ROOT = new URL('../', import.meta.url);
const { default: handler, buildBasketSummary } = await import('../api/basket-compare.js');

let passed = 0, failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✅ ${name}`); } else { failed++; console.error(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Same ordering rule as the handler: full cheapest-first, then partial by completeness desc, total asc.
const S = (chainName, total, have, of = 2, distanceKm = null) => ({ chainName, total, availableItems: have, totalItems: of,
  missingItems: Array(of - have).fill('x'), completeness: Math.round(have / of * 100), distanceKm });
function arrange(rs) {
  const full = rs.filter(s => !s.missingItems.length).sort((a, b) => a.total - b.total);
  const partial = rs.filter(s => s.missingItems.length > 0 && s.availableItems > 0).sort((a, b) => b.completeness - a.completeness || a.total - b.total);
  return { full, sorted: [...full, ...partial] };
}
const sum = rs => buildBasketSummary(arrange(rs));

// REAL frontend banner condition (app.js), evaluated on each summary.
const APP = readFileSync(new URL('app.js', ROOT), 'utf8');
const cond = (APP.match(/if \((summary\?\.maxSavings > 0\.05)\)/g) || []);
const banner = new Function('summary', `return !!(${cond.length === 1 ? cond[0].slice(4, -1) : 'false'});`);
check('BASKET-00 app.js has exactly one savings-banner condition (summary?.maxSavings > 0.05)', cond.length === 1, `found=${cond.length}`);

console.log('\n── BASKET-01 summary over complete baskets only ──');
const CASES = {
  A: { label: 'one full + cheaper partial (observed 9.60 vs 7.35)', rs: [S('F1', 9.6, 2), S('P1', 7.35, 1)],
       exp: { maxSavings: null, maxSavingsPct: null, cheapestTotal: 9.6, priciestTotal: 9.6, banner: false } },
  B: { label: 'multiple full + MORE expensive partial', rs: [S('F1', 10, 2), S('F2', 10.5, 2), S('P1', 14, 1)],
       exp: { maxSavings: 0.5, maxSavingsPct: 5, cheapestTotal: 10, priciestTotal: 10.5, banner: true } },
  C: { label: 'multiple full + CHEAPER partial', rs: [S('F1', 10, 2), S('F2', 15, 2), S('P1', 3, 1)],
       exp: { maxSavings: 5, maxSavingsPct: 33, cheapestTotal: 10, priciestTotal: 15, banner: true } },
  D: { label: 'full baskets only (control)', rs: [S('F1', 10, 2), S('F2', 12.5, 2)],
       exp: { maxSavings: 2.5, maxSavingsPct: 20, cheapestTotal: 10, priciestTotal: 12.5, banner: true } },
  E: { label: 'partial baskets only', rs: [S('P1', 3, 1), S('P2', 9, 1)],
       exp: { maxSavings: null, maxSavingsPct: null, cheapestTotal: null, priciestTotal: null, banner: false } },
  F: { label: 'one full basket only', rs: [S('F1', 10, 2)],
       exp: { maxSavings: null, maxSavingsPct: null, cheapestTotal: 10, priciestTotal: 10, banner: false } },
  G: { label: 'identical full totals', rs: [S('F1', 10, 2), S('F2', 10, 2)],
       exp: { maxSavings: 0, maxSavingsPct: 0, cheapestTotal: 10, priciestTotal: 10, banner: false } },
  I: { label: 'monetary rounding (10.10 vs 10.30; 3.335 vs 7.105)', rs: [S('F1', 10.1, 2), S('F2', 10.3, 2)],
       exp: { maxSavings: 0.2, maxSavingsPct: 2, cheapestTotal: 10.1, priciestTotal: 10.3, banner: true } },
};
for (const [k, c] of Object.entries(CASES)) {
  const s = sum(c.rs);
  const got = { maxSavings: s.maxSavings, maxSavingsPct: s.maxSavingsPct, cheapestTotal: s.cheapestTotal, priciestTotal: s.priciestTotal, banner: banner(s) };
  check(`BASKET-${k} ${c.label}`, eq(got, c.exp) && (s.maxSavings === null || s.maxSavings >= 0) && s.storesFound === c.rs.length,
    `got=${JSON.stringify(got)} expected=${JSON.stringify(c.exp)}`);
}
{
  const s = sum([S('F1', 3.335, 2), S('F2', 7.105, 2)]);
  check('BASKET-I2 rounding has no float residue (7.105 − 3.335 = 3.77)', s.maxSavings === 3.77 && String(s.maxSavings) === '3.77', `got=${s.maxSavings}`);
}
check('BASKET-H empty results → summary null (no claim)', buildBasketSummary({ full: [], sorted: [] }) === null);
check('BASKET-H2 savings never negative over random complete baskets (500 trials)', (() => {
  for (let i = 0; i < 500; i++) {
    const rs = Array.from({ length: 1 + (i % 6) }, (_, j) => S('F' + j, Math.round(Math.random() * 10000) / 100, 2));
    const p = Array.from({ length: i % 4 }, (_, j) => S('P' + j, Math.round(Math.random() * 10000) / 100, 1));
    const s = sum([...rs, ...p]);
    if (s.maxSavings !== null && (s.maxSavings < 0 || s.maxSavings !== Math.round((s.priciestTotal - s.cheapestTotal) * 100) / 100)) return false;
    if (rs.length < 2 && s.maxSavings !== null) return false;
  }
  return true;
})());

// ── NEG control: the defective 3.2.7 (b9b437d) summary must FAIL the same expectations ──
const base = execSync('git show b9b437d:api/basket-compare.js', { cwd: ROOT, encoding: 'utf8' });
const a = base.indexOf('  const full    = storeResults.filter'), b = base.indexOf('  return res.status(200).json(');
const baseRun = new Function('storeResults', 'hasLoc', 'COST_PER_KM', base.slice(a, b) + '\nreturn summary;');
const baseFails = ['A', 'B', 'C'].filter(k => {
  const s = baseRun(CASES[k].rs, false, 1.5), e = CASES[k].exp;
  return !eq({ maxSavings: s.maxSavings, cheapestTotal: s.cheapestTotal, priciestTotal: s.priciestTotal, banner: banner(s) },
             { maxSavings: e.maxSavings, cheapestTotal: e.cheapestTotal, priciestTotal: e.priciestTotal, banner: e.banner });
});
const baseB = baseRun(CASES.B.rs, false, 1.5), baseC = baseRun(CASES.C.rs, false, 1.5), baseA = baseRun(CASES.A.rs, false, 1.5);
check('BASKET-NEG defective 3.2.7 calculation FAILS fixtures A, B, C (negative, overstated ₪4.00 banner, hidden real ₪5 saving)',
  baseFails.length === 3 && baseA.maxSavings < 0 && baseB.maxSavings === 4 && banner(baseB) && baseC.maxSavings < 0 && !banner(baseC),
  `failing=${baseFails.join(',')} A=${baseA.maxSavings} B=${baseB.maxSavings} C=${baseC.maxSavings}`);

// ── REAL handler with synthetic Firebase REST data ──
console.log('\n── REAL /api/basket-compare handler (synthetic REST) ──');
const B1 = '7290000000017', B2 = '7290000000024';
const store = (k, lat, lng) => { const [chainId, storeId] = k.split('_');
  return { chainId, chainName: 'Chain ' + chainId, storeId, storeName: 'Store ' + k, city: 'SynCity', address: 'Addr ' + k, latitude: lat, longitude: lng, hasCoords: true }; };
const STORES = { c1_1: store('c1_1', 32.001, 34.801), c2_2: store('c2_2', 32.002, 34.802), c3_3: store('c3_3', 32.003, 34.803),
                 c4_4: store('c4_4', 32.004, 34.804), c5_5: store('c5_5', 33.5, 35.5) };              // c5_5 is ~200 km away
const row = (bc, k, price) => { const s = STORES[k]; return { barcode: bc, name: 'P' + bc.slice(-2), price, chainId: s.chainId, chainName: s.chainName, storeId: s.storeId, storeName: s.storeName, source: 'official', syncedAt: Date.now() }; };
const PRICES = {
  [B1]: { c1_1: row(B1, 'c1_1', 5), c2_2: row(B1, 'c2_2', 6), c3_3: row(B1, 'c3_3', 18), c5_5: row(B1, 'c5_5', 4) },
  [B2]: { c1_1: row(B2, 'c1_1', 7), c2_2: row(B2, 'c2_2', 8), c4_4: row(B2, 'c4_4', 1), c5_5: row(B2, 'c5_5', 4) },
};
globalThis.fetch = async url => {
  const u = String(url);
  const json = v => ({ ok: true, status: 200, json: async () => v, text: async () => JSON.stringify(v) });
  for (const bc of [B1, B2]) if (u.includes(`/prices/${bc}.json`)) return json(PRICES[bc]);
  if (u.includes('/storeCoords.json')) return json(Object.fromEntries(Object.entries(STORES).map(([k, s]) => [k, { lat: s.latitude, lng: s.longitude, city: s.city }])));
  const m = u.match(/\/stores\/([^/.]+)\.json/); if (m) return json(STORES[decodeURIComponent(m[1])] || null);
  return json(null);
};
async function call(body) {
  const res = { _s: 200, _b: null, status(s) { this._s = s; return this; }, json(b) { this._b = b; return this; }, setHeader() { return this; }, end() { return this; } };
  await handler({ method: 'POST', body, headers: {} }, res);
  return { status: res._s, body: res._b };
}
const items = [{ barcode: B1, name: 'one', quantity: 1 }, { barcode: B2, name: 'two', quantity: 1 }];
const near = await call({ items, lat: 32.0, lng: 34.8, radiusKm: 5, includeApproximate: false });
const keys = r => r.results.map(x => `${x.chainId}_${x.storeId}:${x.total}:${x.missingItems.length}`);
check('BASKET-R1 ranking unchanged: full cheapest-first, then partial (completeness desc, total asc); totals and missing counts intact',
  near.status === 200 && eq(keys(near.body), ['c1_1:12:0', 'c2_2:14:0', 'c4_4:1:1', 'c3_3:18:1']) && near.body.bestFullBasket?.total === 12,
  `got=${JSON.stringify(near.body?.results && keys(near.body))}`);
check('BASKET-R2 partial baskets still presented (availableItems/totalItems/completeness) and excluded from the savings claim',
  near.body.results.filter(r => r.missingItems.length).every(r => r.availableItems === 1 && r.totalItems === 2 && r.completeness === 50)
  && near.body.summary.maxSavings === 2 && near.body.summary.priciestTotal === 14 && near.body.summary.cheapestTotal === 12 && banner(near.body.summary),
  `summary=${JSON.stringify(near.body.summary && { c: near.body.summary.cheapestTotal, p: near.body.summary.priciestTotal, s: near.body.summary.maxSavings })}`);
check('BASKET-R3 radius filtering unchanged: the far (cheapest) store is excluded within 5 km, distances present',
  !near.body.results.some(r => r.storeId === '5') && near.body.results.every(r => typeof r.distanceKm === 'number' && r.distanceKm < 5));
const all = await call({ items });
check('BASKET-R4 without location the far store is included and becomes the cheapest FULL basket; savings = 14 − 8 = 6 over full baskets only',
  all.status === 200 && all.body.results[0].storeId === '5' && all.body.results[0].total === 8 && all.body.summary.maxSavings === 6
  && all.body.summary.priciestTotal === 14 && all.body.summary.storesFound === 5, `results=${JSON.stringify(all.body?.results && keys(all.body))} summary=${all.body?.summary?.maxSavings}`);
const partialOnly = await call({ items: [...items, { barcode: '7290000000031', name: 'missing everywhere', quantity: 1 }], lat: 32.0, lng: 34.8, radiusKm: 5 });
check('BASKET-R5 no complete basket (an item missing everywhere) → no savings claim, banner hidden, partial results still listed',
  partialOnly.status === 200 && partialOnly.body.summary?.maxSavings === null && !banner(partialOnly.body.summary) && partialOnly.body.results.length === 4 && partialOnly.body.bestFullBasket === null,
  `summary=${JSON.stringify(partialOnly.body?.summary && { s: partialOnly.body.summary.maxSavings, c: partialOnly.body.summary.cheapestTotal })} n=${partialOnly.body?.results?.length}`);

console.log(`\nBASKET-01: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
