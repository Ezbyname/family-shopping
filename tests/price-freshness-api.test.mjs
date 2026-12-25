// tests/price-freshness-api.test.mjs — FS-OPS-005-A + FS-BASKET-CAP-001, offline, synthetic data.
// Runs the REAL api/prices.js, api/prices-by-city.js and api/basket-compare.js handlers.
process.env.FIREBASE_DATABASE_URL = 'https://synthetic-default-rtdb.example.test';
for (const k of ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY', 'VERCEL_ENV', 'VERCEL_GIT_COMMIT_REF']) delete process.env[k];

const H = 3_600_000, NOW = Date.now(), ago = h => NOW - h * H;
const A = '7290000066614', C = '7290000066621';
const LOC = { lat: 32.08, lng: 34.78 };
const store = (id, chain, o = {}) => ({ chainId: chain, chainName: chain.toUpperCase(), storeId: String(id), storeName: `${chain} ${id}`,
  city: 'תל אביב', address: 'רחוב 1', latitude: LOC.lat, longitude: LOC.lng, hasCoords: true, approximateLocation: false, ...o });
const row = (chain, id, price, syncedAt) => ({ barcode: A, name: 'חלב', price, chainId: chain, chainName: chain.toUpperCase(), storeId: String(id), storeName: `${chain} ${id}`, ...(syncedAt === undefined ? {} : { syncedAt }) });

let db = {};
globalThis.fetch = async input => {
  const u = new URL(String(input));
  if (u.host !== 'synthetic-default-rtdb.example.test') throw new Error('NETWORK_BLOCKED ' + u.host);
  const v = u.pathname.replace(/\.json$/, '').split('/').filter(Boolean).map(decodeURIComponent).reduce((o, s) => o?.[s], db);
  return Response.json(v ?? null);
};
const real = { log: console.log, warn: console.warn, error: console.error };
console.log = console.warn = console.error = () => {};
const [{ default: prices }, { default: byCity }, { default: basket }] = await Promise.all([import('../api/prices.js'), import('../api/prices-by-city.js'), import('../api/basket-compare.js')]);
const call = (h, req) => new Promise((resolve, reject) => {
  const res = { setHeader() {}, getHeader() {}, status(c) { res.c = c; return res; }, json(b) { resolve({ status: res.c || 200, ...b }); }, end() { resolve({ status: res.c }); } };
  Promise.resolve(h({ headers: {}, query: {}, ...req }, res)).catch(reject);
});
let pass = 0, fail = 0, n = 0;
const t = async (name, fn) => { try { await fn(); pass++; real.log(`  ✅ ${name}`); } catch (e) { fail++; real.log(`  ❌ ${name} — ${String(e.message).slice(0, 220)}`); } };
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
// The store index is cached inside the handler, so every test uses the same stores.
const stores = {};
for (const [c, ids] of [['alpha', 3], ['beta', 3], ['gamma', 3]]) for (let i = 1; i <= ids; i++) stores[`${c}_${i}`] = store(i, c);
const barcode = q => call(prices, { method: 'GET', query: { barcode: A, ...q } });

real.log('\nPRICE LIST');
await t('PF-01 an old cheap price is flagged and ranked below current prices, even though another chain is fresh', async () => {
  db = { stores, prices: { [A]: { alpha_1: row('alpha', 1, 3, ago(1100)), beta_1: row('beta', 1, 5, ago(5)), gamma_1: row('gamma', 1, 4.5, ago(20)) } } };
  const r = await barcode(); eq(r.prices.map(p => [p.storeId && p.chainId, p.isStale]), [['gamma', false], ['beta', false], ['alpha', true]], 'order and flags');
  eq(r.hasStalePrices, true, 'summary flag'); eq(r.isStale, false, 'at least one current price');
});
await t('PF-02 limit is 36 h for each price', async () => {
  db = { stores, prices: { [A]: { alpha_1: row('alpha', 1, 3, ago(35.9)), beta_1: row('beta', 1, 2, ago(36.1)) } } };
  eq((await barcode()).prices.map(p => [p.chainId, p.freshness]), [['alpha', 'fresh'], ['beta', 'stale']], 'boundary');
});
await t('PF-03 missing, invalid and future times are "unknown", never current', async () => {
  for (const bad of [undefined, null, 0, 'not a date', '', NaN, {}, -5, NOW + 48 * H]) {
    db = { stores, prices: { [A]: { alpha_1: row('alpha', 1, 3, bad), beta_1: row('beta', 1, 9, ago(1)) } } };
    const p = (await barcode()).prices; eq([p[0].chainId, p[1].freshness, p[1].isStale], ['beta', 'unknown', true], 'time ' + String(bad));
  }
});
await t('PF-04 only old prices: all shown, all flagged, not hidden', async () => {
  db = { stores, prices: { [A]: { alpha_1: row('alpha', 1, 3, ago(100)), beta_1: row('beta', 1, 5, ago(200)) } } };
  const r = await barcode(); eq([r.prices.length, r.isStale, r.prices.every(p => p.isStale)], [2, true, true], 'rows'); eq(new Date(r.lastUpdated).getTime(), ago(100), 'last update');
});
await t('PF-05 the 50-row limit never drops a current price in favour of old ones', async () => {
  const p = {}; for (let i = 0; i < 60; i++) p[`old_${i}`] = row('old', i, 1 + i / 100, ago(500)); p.beta_1 = row('beta', 1, 9, ago(2));
  db = { stores, prices: { [A]: p } }; const r = await barcode(); eq([r.prices.length, r.prices[0].chainId], [50, 'beta'], 'first row');
});
await t('PF-06 each row keeps its own sync time', async () => {
  db = { stores, prices: { [A]: { alpha_1: row('alpha', 1, 3, ago(100)), beta_1: row('beta', 1, 5, ago(5)) } } };
  eq((await barcode()).prices.map(p => p.syncedAt), [ago(5), ago(100)], 'times');
});
await t('PF-07 city view: old rows below current ones', async () => {
  db = { stores, prices: { [A]: { alpha_1: row('alpha', 1, 3, ago(100)), beta_1: row('beta', 1, 5, ago(5)) } } };
  const r = await call(byCity, { method: 'GET', query: { barcode: A, city: 'תל אביב' } }); eq(r.results.map(p => [p.chainId, p.isStale]), [['beta', false], ['alpha', true]], 'city');
});

real.log('\nBASKET');
const cmp = (o = {}) => call(basket, { method: 'POST', body: { items: [{ barcode: A, quantity: 1, name: 'חלב' }, { barcode: C, quantity: 2, name: 'לחם' }], ...LOC, radiusKm: 5, ...o } });
await t('PB-01 a cheaper basket with an old price never wins', async () => {
  db = { stores, prices: { [A]: { alpha_1: row('alpha', 1, 1, ago(900)), beta_1: row('beta', 1, 5, ago(5)) }, [C]: { alpha_1: row('alpha', 1, 1, ago(5)), beta_1: row('beta', 1, 5, ago(5)) } } };
  const r = await cmp(); eq([r.bestFullBasket.chainId, r.bestFullBasket.total], ['beta', 15], 'winner'); eq(r.results.map(s => [s.chainId, s.basketStatus, s.staleItems]), [['beta', 'verified', 0], ['alpha', 'unverified', 1]], 'statuses');
  eq([r.summary.maxSavings, r.summary.cheapestTotal, r.summary.comparableFullBaskets], [null, 15, 1], 'no savings claim from old prices');
});
await t('PB-02 only old complete baskets: no verified winner, baskets still returned', async () => {
  db = { stores, prices: { [A]: { alpha_1: row('alpha', 1, 1, ago(900)), beta_1: row('beta', 1, 5, ago(50)) }, [C]: { alpha_1: row('alpha', 1, 1, ago(5)), beta_1: row('beta', 1, 5, ago(5)) } } };
  const r = await cmp(); eq([r.bestFullBasket, r.results.length, r.summary.maxSavings, r.summary.cheapestTotal], [null, 2, null, null], 'winner');
});
await t('PB-03 missing, old and unknown prices are reported separately', async () => {
  db = { stores, prices: { [A]: { alpha_1: row('alpha', 1, 1, ago(5)), beta_1: row('beta', 1, 5, 'bad'), gamma_1: row('gamma', 1, 2, ago(5)) }, [C]: { beta_1: row('beta', 1, 5, ago(90)), gamma_1: row('gamma', 1, 2, ago(5)) } } };
  const by = Object.fromEntries((await cmp()).results.map(s => [s.chainId, [s.basketStatus, s.missingItems.length, s.staleItems, s.unknownDateItems]]));
  eq(by, { gamma: ['verified', 0, 0, 0], beta: ['unverified', 0, 1, 1], alpha: ['incomplete', 1, 0, 0] }, 'classes');
});
await t('PB-04 every item carries its freshness and sync time', async () => {
  const s = (await cmp()).results.find(x => x.chainId === 'beta'); eq(s.items.map(i => i.freshness), ['unknown', 'stale'], 'items'); eq(s.items[1].syncedAt, ago(90), 'time'); eq(s.oldestSyncedAt, ago(90), 'oldest');
});
const many = () => { const s = {}, p = {}, q = {}; for (let i = 0; i < 150; i++) { s[`aaa_${i}`] = store(i, 'aaa', { latitude: 29.55, longitude: 34.95 }); p[`aaa_${i}`] = row('aaa', i, 1, ago(1)); q[`aaa_${i}`] = row('aaa', i, 1, ago(1)); } s.zzz_1 = store(1, 'zzz'); p.zzz_1 = row('zzz', 1, 4, ago(1)); q.zzz_1 = row('zzz', 1, 4, ago(1)); return { s, p, q }; };
await t('PB-05 a nearby store is found although 150 far stores come first', async () => {
  const { s, p, q } = many(); db = { stores: s, storeCoords: Object.fromEntries(Object.entries(s).map(([k, v]) => [k, { lat: v.latitude, lng: v.longitude }])), prices: { [A]: p, [C]: q } };
  eq((await cmp()).bestFullBasket?.chainId, 'zzz', 'with the coordinate index'); delete db.storeCoords; eq((await cmp()).bestFullBasket?.chainId, 'zzz', 'without the coordinate index');
});
await t('PB-06 without a location, the store limit keeps the best complete current baskets', async () => {
  const s = {}, p = {}, q = {}; for (let i = 0; i < 150; i++) { s[`aaa_${i}`] = store(i, 'aaa'); p[`aaa_${i}`] = row('aaa', i, 1, ago(i % 2 ? 1 : 900)); } s.zzz_1 = store(1, 'zzz'); p.zzz_1 = row('zzz', 1, 4, ago(1)); q.zzz_1 = row('zzz', 1, 4, ago(1));
  db = { stores: s, prices: { [A]: p, [C]: q } }; eq((await cmp({ lat: undefined, lng: undefined })).bestFullBasket?.chainId, 'zzz', 'winner');
});
Object.assign(console, real);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
