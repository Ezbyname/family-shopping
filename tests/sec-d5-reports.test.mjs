// tests/sec-d5-reports.test.mjs — PROD-AUTH-002 D5: community price reports (offline suites).
//
// Real code under test: api/prices.js (REAL handler over the synthetic network-isolated
// RTDB of tests/_sec-harness.mjs), js/price-reports.js (shared contract), the CURRENT
// app.js report reader/writer/warning functions and the BASELINE 3.2.7 (b9b437d)
// equivalents (extracted with `git show`), scripts/d5-migrate-price-reports.mjs.
// Firebase RULES enforcement is NOT tested here (see tests/emulator/d5-rules.emulator.mjs,
// which uses the real RTDB emulator). Synthetic data only; markers *-PII never leave.
import './_freshness-globals.mjs';
import { execSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reset, state, call, baseDb, makeRunner, BC_OFFICIAL, BC_OTHER, BC_MANUAL, captured } from './_sec-harness.mjs';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import prices, { _resetStoreCache } from '../api/prices.js';
import basket from '../api/basket-compare.js';
import * as pr from '../js/price-reports.js';
import { runMigration, assertSafeTarget, formatDiagnostics, sha256hex, UnsafeTargetError } from '../scripts/d5-migrate-price-reports.mjs';

const R = makeRunner('Suite D5 — community price reports (offline: API, client, migration, compatibility)');
const fresh = (opts) => { reset(opts); __resetAdminTokenForTests(); _resetStoreCache(); };
const NOW = Date.now(), DAY = 86400_000;
// Specific synthetic markers + identity field names. (Generic words such as `note` are not used: basket
// responses legitimately carry a non-personal `note` field.)
const PII = ['ALICE-NAME-PII', 'ALICE-NOTE-PII', 'aliceUid-PII', 'reportedBy', 'GROUP-PII', 'device-PII', 'a@pii.invalid'];
const piiIn = x => { const s = JSON.stringify(x ?? null); return PII.filter(m => s.includes(m)); };
const ROOT = new URL('..', import.meta.url);
const CUR_APP   = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const BASE_APP  = execSync('git show b9b437d:app.js', { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
const BASE_API  = execSync('git show b9b437d:api/prices.js', { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 << 20 });
const BASE_PD   = execSync('git show b9b437d:js/pd-location.js', { cwd: ROOT, encoding: 'utf8' });
const pdBase    = await import('data:text/javascript;base64,' + Buffer.from(BASE_PD).toString('base64'));

function extract(src, re, label, suffix = '') {
  const all = [...src.matchAll(new RegExp(re.source, 'g'))];
  if (!all.length) throw new Error('not found: ' + label);
  const start = all[all.length - 1].index;
  let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1) + suffix; }
  throw new Error('unbalanced ' + label);
}
const fnSrc  = (src, n) => extract(src, new RegExp(`(async\\s+)?function\\s+${n}\\s*\\(`), n);
const winSrc = (src, n) => extract(src, new RegExp(`window\\.${n}\\s*=\\s*(async\\s+)?function\\s*\\(`), n, ';');
const load   = (code, ret, ctx) => new Function('ctx', `with (ctx) {\n${code}\nreturn ${ret};\n}`)(ctx);

// ── Synthetic report data ─────────────────────────────────────────────────────
const CK = '1_1';                                  // official row chainId '1', storeId '1' (harness)
const rid = n => `r_${String(NOW - n * 1000).padStart(13, '0')}_${('abcdefgh' + n).slice(-8)}`;
const legacyRec = (price, ageDays, extra = {}) => ({
  barcode: BC_OFFICIAL, chainId: '1', storeId: '1', chainName: 'ChainOne', storeName: 'One', officialPrice: 10,
  reportedPrice: price, reportedByUserId: 'aliceUid-PII', reportedByDisplayName: 'ALICE-NAME-PII',
  reportedAt: new Date(NOW - ageDays * DAY).toISOString(), note: 'ALICE-NOTE-PII', evidenceType: 'user_report', status: 'pending', ...extra });
const pubRec = (price, ageDays) => ({ reportedPrice: price, reportedAt: NOW - ageDays * DAY });
function dbWithReports({ pub, legacy } = {}) {
  const d = baseDb();
  d.priceReports = legacy ?? { [BC_OFFICIAL]: { [CK]: { r_l1: legacyRec(8, 1), r_l2: legacyRec(9, 2) } } };
  d.priceReportsPublic = { v1: pub ?? { [BC_OFFICIAL]: { [CK]: { [rid(1)]: pubRec(8, 1), [rid(2)]: pubRec(9, 2) } } } };
  return d;
}
const reportReads = () => state.reads.filter(r => /^priceReports/.test(r.path));

// ── Client loaders (fake SDK: get/ref/set record + optional denial) ──────────
function fakeSdk({ tree, deny = [] }) {
  const writes = [], reads = [];
  const at = path => path.split('/').reduce((o, k) => (o == null ? null : o[k]), tree) ?? null;
  return { writes, reads,
    ref: (_db, path) => path,
    get: async path => { reads.push(path);
      if (deny.some(p => path.startsWith(p))) throw Object.assign(new Error('PERMISSION_DENIED: Permission denied'), { code: 'PERMISSION_DENIED' });
      const v = at(path); return { exists: () => v !== null, val: () => JSON.parse(JSON.stringify(v)) }; },
    set: async (path, value) => { if (deny.some(p => path.startsWith(p))) throw Object.assign(new Error('PERMISSION_DENIED: Permission denied'), { code: 'PERMISSION_DENIED' });
      writes.push({ path, value }); },
    serverTimestamp: () => ({ '.sv': 'timestamp' }) };
}
function loadReportClient(src, { sdk, chainKey = CK, myId = 'aliceUid-PII' } = {}) {
  const toasts = [], logs = [];
  const els = { 'report-price-input': { value: '7.25' }, 'report-note-input': { value: 'ALICE-NOTE-PII' }, 'report-overlay': { classList: { add() {}, remove() {} } } };
  const isValidBarcode = b => /^(?:\d{8}|\d{12,14})$/.test(String(b || ''));
  const isValidPrice = p => { const n = parseFloat(p); return !isNaN(n) && n > 0 && n < 10000; };
  const log = (...a) => logs.push(a.map(String).join(' '));
  const ctx = { db: {}, ...sdk, myId, myName: 'ALICE-NAME-PII', groupId: '', myProfile: {}, isValidBarcode, isValidPrice,
    sanitize: (s, m = 200) => String(s || '').trim().slice(0, m), console: { log, warn: log, error: log },
    document: { getElementById: id => els[id] || null }, toast: m => toasts.push(m), closeOL2() {},
    window: { showProductPricesEnhanced() {} }, selectedProduct: { barcode: BC_OFFICIAL }, _currentScanProduct: null, _pdBarcode: null,
    _reportContext: { chainKey, storeName: 'ChainOne', officialPrice: 10, productName: 'Milk' },
    ...pr, prBuildCommunityWarnings: pr.buildCommunityWarnings };
  const code = [fnSrc(src, 'fetchAllPriceLayers'), fnSrc(src, 'buildDisplayPrices'), fnSrc(src, 'buildCommunityWarnings'), winSrc(src, 'submitReport')].join('\n');
  const fns = load(code, '({ fetchAllPriceLayers, buildDisplayPrices, buildCommunityWarnings })', ctx);
  return { ...fns, submitReport: ctx.window.submitReport, toasts, logs };
}
const officialTree = () => ({ prices: { [BC_OFFICIAL]: { [CK]: { price: 10, chainId: '1', storeId: '1', chainName: 'ChainOne' } } } });

// ═════════════ D5-P (API / client / logs) ═════════════
await R.t('D5-P06', 'API: barcode + search responses carry no reporter identity/notes; legacy priceReports/ never read', async () => {
  const hostile = { [BC_OFFICIAL]: { [CK]: { [rid(1)]: { ...pubRec(8, 1), reportedByUserId: 'aliceUid-PII', note: 'ALICE-NOTE-PII' },
                                             [rid(2)]: { ...pubRec(9, 2), reportedByDisplayName: 'ALICE-NAME-PII' } } } };
  fresh({ db: dbWithReports({ pub: hostile }) });
  const a = await call(prices, { query: { barcode: BC_OFFICIAL } });
  const s = await call(prices, { query: { q: 'milk' } });
  const legacyReads = reportReads().filter(r => r.path.startsWith('priceReports/') || r.path === 'priceReports');
  const w = a.body.communityWarning?.[0];
  return { ok: a.status === 200 && piiIn(a.body).length === 0 && piiIn(s.body).length === 0 && legacyReads.length === 0 &&
               w?.reportCount === 2 && w.reportedMin === 8 && w.reportedMax === 9 && a.body.communityStatus === 'ok',
           detail: `warning=${JSON.stringify(w && [w.reportCount, w.reportedMin, w.reportedMax])} legacyReads=${legacyReads.length} reportPaths=${reportReads().map(r => r.path).join(',')}` };
});
await R.t('D5-P07', 'client: layers/warnings (cached or rendered) and console logs carry no private report data', async () => {
  const tree = { ...officialTree(), priceReportsPublic: { v1: { [BC_OFFICIAL]: { [CK]: {
    [rid(1)]: { ...pubRec(8, 1), note: 'ALICE-NOTE-PII', reportedByUserId: 'aliceUid-PII' }, [rid(2)]: pubRec(9, 2) } } } } };
  const sdk = fakeSdk({ tree });
  const c = loadReportClient(CUR_APP, { sdk });
  const layers = await c.fetchAllPriceLayers(BC_OFFICIAL);
  const disp = c.buildDisplayPrices(layers);
  await c.submitReport();
  // A barcode is a product id, not personal data; the reported price and PII markers must not be logged.
  const logsPii = c.logs.filter(l => piiIn(l).length || /7\.25/.test(l));
  const capturedPii = captured.filter(l => piiIn(l).length);
  return { ok: piiIn(layers.reports).length === 0 && piiIn(disp).length === 0 && logsPii.length === 0 && capturedPii.length === 0 &&
               piiIn(sdk.writes).length === 0, detail: `logs=${JSON.stringify(c.logs)}` };
});
await R.t('D5-P08', 'client-generated report keys carry no user identifier (format r_<ms>_<8 random>)', async () => {
  const ids = Array.from({ length: 200 }, () => pr.newReportId());
  return { ok: ids.every(pr.isReportId) && new Set(ids).size === 200 && ids.every(i => !i.includes('alice')) };
});

// ═════════════ D5-F — Functional ═════════════
await R.t('D5-F01', 'valid submission writes exactly {reportedPrice, server-timestamp} at the public path; bad chainKey → no write', async () => {
  const sdk = fakeSdk({ tree: officialTree() });
  const c = loadReportClient(CUR_APP, { sdk });
  await c.submitReport();
  const w = sdk.writes[0];
  const parts = w?.path.split('/') || [];
  const sdk2 = fakeSdk({ tree: officialTree() });
  const c2 = loadReportClient(CUR_APP, { sdk: sdk2, chainKey: 'שופרסל_0' });           // legacy name-derived fallback key
  await c2.submitReport();
  return { ok: sdk.writes.length === 1 && parts.slice(0, 4).join('/') === `priceReportsPublic/v1/${BC_OFFICIAL}/${CK}` && pr.isReportId(parts[4]) &&
               JSON.stringify(w.value) === JSON.stringify({ reportedPrice: 7.25, reportedAt: { '.sv': 'timestamp' } }) &&
               c.toasts.some(t => t.startsWith('📢')) && sdk2.writes.length === 0 && c2.toasts.some(t => t.startsWith('⚠️')),
           detail: `path=${w?.path.replace(/r_\d+_\w+$/, 'r_…')} value=${JSON.stringify(w?.value)} badKeyWrites=${sdk2.writes.length}` };
});
// Baseline warning functions (b9b437d) for equivalence.
const baseClientWarn = load(fnSrc(BASE_APP, 'buildCommunityWarnings'), 'buildCommunityWarnings',
  { isValidPrice: p => { const n = parseFloat(p); return !isNaN(n) && n > 0 && n < 10000; } });
const baseServerWarn = load(fnSrc(BASE_API, 'buildCommunityWarning'), 'buildCommunityWarning',
  { isValidPrice: p => { const n = parseFloat(p); return isFinite(n) && n >= 0.01 && n <= 10_000; } });
const curClient = loadReportClient(CUR_APP, { sdk: fakeSdk({ tree: {} }) });
const OFFICIAL = [{ chainId: '1', storeId: '1', chainName: 'ChainOne', price: 10 }, { chainId: '2', storeId: '1', chainName: 'ChainTwo', price: 12 }];
function scenario() {   // equivalent legacy (ISO) and public (ms) forms; valid data only
  const legacy = {}, pub = {};
  const add = (ck, n, price, ageDays) => {
    (legacy[ck] ||= {})['r' + n] = { reportedPrice: price, reportedAt: new Date(NOW - ageDays * DAY).toISOString() };
    (pub[ck] ||= {})[rid(n)] = pubRec(price, ageDays);
  };
  add('1_1', 1, 8, 1); add('1_1', 2, 9.5, 3); add('1_1', 3, 7, 29);        // 3 recent → warning 7–9.5
  add('2_1', 4, 11, 2);                                                      // 1 report → no warning
  add('3_1', 5, 4, 1); add('3_1', 6, 5, 2);                                  // no official row for 3_1
  add('1_1', 7, 1, 31);                                                       // outside window
  return { legacy, pub };
}
await R.t('D5-F02', 'warning calculation identical to baseline 3.2.7 (client AND server) for valid data', async () => {
  const { legacy, pub } = scenario();
  const strip = a => JSON.stringify((a || []).map(({ message, ...w }) => w));
  const bc = baseClientWarn(legacy, OFFICIAL), cc = curClient.buildCommunityWarnings(pub, OFFICIAL);
  fresh({ db: dbWithReports({ pub: { [BC_OFFICIAL]: { '1_1': pub['1_1'], '2_1': pub['2_1'], '3_1': pub['3_1'] } } }) });
  const api = await call(prices, { query: { barcode: BC_OFFICIAL } });
  const bs = baseServerWarn(legacy, OFFICIAL);
  const apiW = (api.body.communityWarning || []).map(w => ({ ...w, officialPrice: w.officialPrice }));
  return { ok: strip(bc) === strip(cc) && JSON.stringify(bs.map(w => w.message)) === JSON.stringify(apiW.map(w => w.message)) &&
               bs.length === 1 && bs[0].reportCount === 3 && bs[0].reportedMin === 7 && bs[0].reportedMax === 9.5,
           detail: `client=${strip(cc)} server=${JSON.stringify(apiW.map(w => w.message))}` };
});
await R.t('D5-F03', 'age filtering: 29.9 days counted, 30.1 days excluded; >5 min in the future excluded', async () => {
  const pub = { '1_1': { [rid(1)]: pubRec(8, 29.9), [rid(2)]: pubRec(9, 30.1), [rid(3)]: pubRec(9, 0.5), [rid(4)]: { reportedPrice: 1, reportedAt: NOW + 3600_000 } } };
  const w = pr.buildCommunityWarnings(pr.sanitizePublicReports(pub), OFFICIAL, { now: NOW })[0];
  return { ok: w.reportCount === 2 && w.reportedMin === 8 && w.reportedMax === 9, detail: JSON.stringify(w) };
});
await R.t('D5-F04', 'chain association: warning bound to the official chainId_storeId; API skips chains without official row (unchanged)', async () => {
  const { pub } = scenario();
  const cw = curClient.buildCommunityWarnings(pub, OFFICIAL);
  const sw = pr.buildCommunityWarnings(pr.sanitizePublicReports(pub), OFFICIAL, { requireOfficial: true });
  return { ok: cw.find(w => w.chainKey === '1_1')?.chainName === 'ChainOne' && cw.some(w => w.chainKey === '3_1' && w.chainName === '') &&
               sw.length === 1 && sw[0].chainKey === '1_1', detail: `client=${cw.map(w => w.chainKey)} server=${sw.map(w => w.chainKey)}` };
});
await R.t('D5-F05', 'multiple legitimate reports → count/min/max; a single report → no warning', async () => {
  const many = { '1_1': Object.fromEntries([5, 6, 7, 8].map((p, i) => [rid(i + 1), pubRec(p, i + 1)])) };
  const one  = { '1_1': { [rid(9)]: pubRec(5, 1) } };
  const a = pr.buildCommunityWarnings(many, OFFICIAL), b = pr.buildCommunityWarnings(one, OFFICIAL);
  return { ok: a[0].reportCount === 4 && a[0].reportedMin === 5 && a[0].reportedMax === 8 && b.length === 0 };
});
await R.t('D5-F06', 'no reports → no warning, communityStatus ok (API) and reportsUnavailable=false (client)', async () => {
  fresh({ db: dbWithReports({ pub: {} }) });
  const a = await call(prices, { query: { barcode: BC_OFFICIAL } });
  const c = loadReportClient(CUR_APP, { sdk: fakeSdk({ tree: officialTree() }) });
  const layers = await c.fetchAllPriceLayers(BC_OFFICIAL);
  return { ok: a.body.communityWarning === null && a.body.communityStatus === 'ok' && layers.reportsUnavailable === false && layers.official.length === 1 };
});
await R.t('D5-F07', 'report layer unavailable → official prices still served; status unavailable (not "no reports"); UI note wired', async () => {
  fresh({ db: dbWithReports(), failPaths: ['priceReportsPublic/'] });
  const a = await call(prices, { query: { barcode: BC_OFFICIAL } });
  const sdk = fakeSdk({ tree: officialTree(), deny: ['priceReportsPublic/'] });
  const c = loadReportClient(CUR_APP, { sdk });
  const layers = await c.fetchAllPriceLayers(BC_OFFICIAL);
  const disp = c.buildDisplayPrices(layers);
  const uiWired = /const communityNote = layers\.reportsUnavailable[\s\S]{0,200}אזהרות קהילה אינן זמינות כרגע/.test(CUR_APP) &&
                  /spreadHTML \+ communityNote \+ firstPage/.test(CUR_APP);
  return { ok: a.status === 200 && a.body.prices.length === 2 && a.body.communityStatus === 'unavailable' && a.body.communityWarning === null &&
               layers.reportsUnavailable === true && layers.official.length === 1 && disp.prices.length === 1 && uiWired,
           detail: `api=${a.status}/${a.body.communityStatus} client.unavailable=${layers.reportsUnavailable} uiNote(source)=${uiWired}` };
});
await R.t('D5-F08', 'invalid / hostile report data cannot corrupt calculations (types, ranges, keys, nesting, future)', async () => {
  const hostile = { '1_1': { [rid(1)]: pubRec(8, 1), [rid(2)]: pubRec(9, 2), [rid(3)]: { reportedPrice: '0.5', reportedAt: NOW },
      [rid(4)]: { reportedPrice: -3, reportedAt: NOW }, [rid(5)]: { reportedPrice: 1e9, reportedAt: NOW }, [rid(6)]: { reportedPrice: NaN, reportedAt: NOW },
      [rid(7)]: { reportedPrice: 2, reportedAt: 'yesterday' }, [rid(8)]: { reportedPrice: { $gt: 0 }, reportedAt: NOW }, [rid(9)]: null,
      'bad key': pubRec(0.02, 1), [rid(10)]: { reportedPrice: 0.03, reportedAt: NOW + 86400_000 } },
    'not_a_chain/../x': { [rid(11)]: pubRec(1, 1) }, '__proto__': { [rid(12)]: pubRec(1, 1) } };
  const san = pr.sanitizePublicReports(hostile);
  const w = pr.buildCommunityWarnings(san, OFFICIAL, { now: NOW });
  fresh({ db: dbWithReports({ pub: { [BC_OFFICIAL]: hostile } }) });
  const a = await call(prices, { query: { barcode: BC_OFFICIAL } });
  const aw = a.body.communityWarning?.[0];
  return { ok: w.length === 1 && w[0].reportCount === 2 && w[0].reportedMin === 8 && w[0].reportedMax === 9 &&
               a.status === 200 && aw?.reportedMin === 8 && aw?.reportedMax === 9 && aw.reportCount === 2 && Object.keys(san).join() === '1_1',
           detail: `sanitizedChains=${Object.keys(san)} warning=${JSON.stringify(w[0] && [w[0].reportCount, w[0].reportedMin, w[0].reportedMax])}` };
});
await R.t('D5-F09', 'public product search unaffected', async () => {
  fresh({ db: dbWithReports() });
  const s = await call(prices, { query: { q: 'milk' } });
  return { ok: s.status === 200 && (s.body.results || []).length > 0 && piiIn(s.body).length === 0 };
});
await R.t('D5-F10', 'price details (barcode API) and basket comparison unaffected', async () => {
  fresh({ db: dbWithReports() });
  const d = await call(prices, { query: { barcode: BC_OFFICIAL } });
  const b = await call(basket, { method: 'POST', body: { items: [{ barcode: BC_OFFICIAL, quantity: 1 }, { barcode: BC_OTHER, quantity: 1 }] } });
  return { ok: d.status === 200 && d.body.prices.length === 2 && b.status === 200 && b.body.results[0].total === 13 && piiIn(b.body).length === 0 };
});

// ═════════════ D5-M — Migration (synthetic only) ═════════════
const AS_OF = NOW;
function legacyFixture() {
  return {
    [BC_OFFICIAL]: { [CK]: { r_1: legacyRec(8, 1), r_2: legacyRec(9.456, 2), r_old: legacyRec(5, 45) },
                     '2_1': { r_3: legacyRec(11, 3) } },
    [BC_OTHER]: { '1_1': { r_4: legacyRec(0, 1), r_5: legacyRec(20000, 1), r_6: legacyRec('7', 1), r_7: legacyRec(4, 1, { reportedAt: 'not-a-date' }),
                           r_8: legacyRec(4, 1, { reportedAt: new Date(NOW + 2 * DAY).toISOString() }), r_9: 'garbage' } },
    'not-a-barcode': { '1_1': { r_10: legacyRec(3, 1) } },
    [BC_MANUAL]: { 'שופרסל_0': { r_11: legacyRec(3, 1) } },
  };
}
const migrate = async (legacy, apply = false) => {
  const writes = [];
  const res = await runMigration({ mode: apply ? 'emulator' : 'file', apply, project: 'demo-d5', emulatorHost: '127.0.0.1:9311', asOf: AS_OF,
    io: { readLegacy: async () => legacy, writePublic: async (p, v) => { writes.push({ p, v }); } } });
  return { ...res, writes };
};
await R.t('D5-M01', 'synthetic legacy report transforms into the sanitized public record', async () => {
  const r = await migrate(legacyFixture());
  const recs = Object.values(r.publicTree[BC_OFFICIAL][CK]);
  return { ok: recs.length === 2 && recs.every(x => Object.keys(x).sort().join() === 'reportedAt,reportedPrice'), detail: JSON.stringify(recs) };
});
await R.t('D5-M02', 'reporter identity excluded from public output (values AND keys)', async () => {
  const r = await migrate(legacyFixture());
  const s = JSON.stringify(r.publicTree);
  return { ok: !s.includes('aliceUid-PII') && !s.includes('ALICE-NAME-PII') && !s.includes('reportedBy') &&
               Object.keys(r.publicTree[BC_OFFICIAL][CK]).every(k => /^m_[0-9a-f]{20}$/.test(k)) };
});
await R.t('D5-M03', 'free-text notes (and store text, status, evidence type) excluded', async () => {
  const s = JSON.stringify((await migrate(legacyFixture())).publicTree);
  return { ok: !s.includes('ALICE-NOTE-PII') && !s.includes('note') && !s.includes('pending') && !s.includes('storeName') && !s.includes('user_report') };
});
await R.t('D5-M04', 'valid price (2-dp), timestamp (ISO → ms) and barcode/chain association preserved', async () => {
  const r = await migrate(legacyFixture());
  const vals = Object.values(r.publicTree[BC_OFFICIAL][CK]).sort((a, b) => a.reportedPrice - b.reportedPrice);
  const t1 = Date.parse(legacyRec(8, 1).reportedAt);
  return { ok: vals[0].reportedPrice === 8 && Math.abs(vals[0].reportedAt - t1) < 2 && vals[1].reportedPrice === 9.46 &&
               Object.keys(r.publicTree[BC_OFFICIAL]).sort().join() === '1_1,2_1', detail: JSON.stringify(vals) };
});
await R.t('D5-M05', 'malformed historical records handled explicitly (counted per reason, never migrated)', async () => {
  const { stats } = await migrate(legacyFixture());
  const rj = stats.rejected;
  return { ok: stats.inputRecords === 12 && stats.migrated === 3 && rj.bad_price === 3 && rj.bad_timestamp === 1 && rj.future_timestamp === 1 &&
               rj.not_object === 1 && rj.outside_window === 1 && rj.bad_barcode === 1 && rj.bad_chain_key === 1 &&
               stats.migrated + Object.values(rj).reduce((a, b) => a + b, 0) === stats.inputRecords, detail: JSON.stringify(stats) };
});
await R.t('D5-M06', 'repeated transformation is deterministic (identical keys + values; idempotent upsert)', async () => {
  const a = await migrate(legacyFixture()), b = await migrate(legacyFixture());
  return { ok: JSON.stringify(a.publicTree) === JSON.stringify(b.publicTree) && JSON.stringify(a.stats) === JSON.stringify(b.stats) };
});
await R.t('D5-M07', 'dry-run (default) performs ZERO writes; --apply on the emulator writes exactly the migrated count', async () => {
  const d = await migrate(legacyFixture(), false);
  const w = await migrate(legacyFixture(), true);
  return { ok: d.dryRun === true && d.writes.length === 0 && w.writes.length === 3 && w.writes.every(x => x.p.startsWith('priceReportsPublic/v1/')),
           detail: `dryRunWrites=${d.writes.length} emulatorApplyWrites=${w.writes.length}` };
});
await R.t('D5-M08', 'production / non-demo / non-emulator targets rejected (API + CLI exit 3); file mode cannot --apply', async () => {
  const cases = [{ project: 'family-shopping-prod', emulatorHost: '127.0.0.1:9000' }, { project: 'demo-x', emulatorHost: undefined },
                 { project: 'demo-x', emulatorHost: 'family-shopping.firebaseio.com:443' }, { project: undefined, emulatorHost: '127.0.0.1:9000' }];
  const refused = cases.every(c => { try { assertSafeTarget(c); return false; } catch (e) { return e instanceof UnsafeTargetError; } });
  let fileApply = false;
  try { await runMigration({ mode: 'file', apply: true, io: { readLegacy: async () => ({}) }, asOf: AS_OF }); } catch (e) { fileApply = e instanceof UnsafeTargetError; }
  const env = { ...process.env }; delete env.FIREBASE_DATABASE_EMULATOR_HOST;
  const cli = spawnSync(process.execPath, ['scripts/d5-migrate-price-reports.mjs', '--emulator', '--project', 'family-shopping-prod', '--as-of', '2026-11-29T00:00:00Z', '--apply'],
    { cwd: ROOT, env, encoding: 'utf8' });
  const cli2 = spawnSync(process.execPath, ['scripts/d5-migrate-price-reports.mjs', '--emulator', '--project', 'demo-d5', '--as-of', '2026-11-29T00:00:00Z', '--apply'],
    { cwd: ROOT, env: { ...env, FIREBASE_DATABASE_EMULATOR_HOST: 'prod.example.invalid:443' }, encoding: 'utf8' });
  return { ok: refused && fileApply && cli.status === 3 && cli2.status === 3, detail: `cliProd=${cli.status} cliRemoteHost=${cli2.status}` };
});
await R.t('D5-M09', 'diagnostics (API + CLI output) contain counts/reason codes only — no PII, ids, barcodes or prices', async () => {
  const r = await migrate(legacyFixture());
  const diag = formatDiagnostics(r);
  const dir = mkdtempSync(join(tmpdir(), 'd5-'));
  const f = join(dir, 'fixture.json');
  writeFileSync(f, JSON.stringify(legacyFixture()));
  const cli = spawnSync(process.execPath, ['scripts/d5-migrate-price-reports.mjs', '--input', f, '--as-of', new Date(AS_OF).toISOString()], { cwd: ROOT, encoding: 'utf8' });
  const outAll = diag + cli.stdout + cli.stderr;
  const leaks = [...piiIn(outAll), ...[BC_OFFICIAL, BC_OTHER, 'r_1', 'm_', '9.46', CK].filter(m => outAll.includes(m))];
  return { ok: cli.status === 0 && leaks.length === 0 && JSON.parse(cli.stdout).stats.migrated === 3, detail: `cli=${cli.stdout.trim().slice(0, 140)} leaks=${leaks}` };
});

// ═════════════ D5-C — Legacy compatibility (offline counterparts; real-SDK versions in emulator suite) ═════════════
await R.t('D5-C03', 'baseline 3.2.7 price paths (chip, sheet, basket) still work against the D5 server', async () => {
  fresh({ db: dbWithReports() });
  const log = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(String(url), 'http://app.local'); log.push(String(url));
    const r = u.pathname === '/api/prices' ? await call(prices, { query: Object.fromEntries(u.searchParams) })
            : await call(basket, { method: 'POST', body: JSON.parse(init.body) });
    return { ok: r.status === 200, status: r.status, json: async () => r.body };
  };
  const common = { fetch, navigator: { onLine: true }, myId: '', groupId: '', console: { warn() {}, log() {} } };
  const fp = load(fnSrc(BASE_APP, '_fetchPricesForBarcode'), '_fetchPricesForBarcode', { ...common, window: {}, _pcGet: () => null, _pcSet: () => {},
    _priceCache: {}, _pcLoadLS: () => null, _hasLoc: () => false, _locLat: () => 0, _locLng: () => 0, _nearbyRadius: 10 });
  const pdf = load(fnSrc(BASE_APP, '_pdFetchPrices'), '_pdFetchPrices', { ...common, ...pdBase, _pdCacheGet: () => null, _pdCacheSet: () => {},
    _pdMode: 'all', _selectedLocation: null, _selectedCities: [], _radiusExplicitlySet: false, _nearbyRadius: 10, _pdName: 'Milk' });
  const r1 = await fp(BC_OFFICIAL), r2 = await pdf(BC_OFFICIAL);
  const b = await fetch('/api/basket-compare', { body: JSON.stringify({ items: [{ barcode: BC_OFFICIAL, quantity: 1 }] }) });
  const bb = await b.json();
  return { ok: r1.prices.length === 2 && r2.prices.length === 2 && bb.results.length === 2 && log.every(u => !u.includes('priceReports')) };
});
await R.t('D5-C06', 'old/new client behaviour matrix during cutover (documented, executed)', async () => {
  const matrix = [];
  for (const [label, deny, tree] of [
    ['legacy denied, public available', ['priceReports/'], { ...officialTree(), priceReportsPublic: { v1: { [BC_OFFICIAL]: { [CK]: { [rid(1)]: pubRec(8, 1), [rid(2)]: pubRec(9, 1) } } } } }],
    ['legacy denied, public not yet deployed', ['priceReports/', 'priceReportsPublic/'], officialTree()],
    ['report layer unavailable', ['priceReports', 'priceReportsPublic'], officialTree()]]) {
    for (const [who, src] of [['3.2.7', BASE_APP], ['current', CUR_APP]]) {
      const sdk = fakeSdk({ tree, deny });
      const c = loadReportClient(src, { sdk });
      const layers = await c.fetchAllPriceLayers(BC_OFFICIAL);
      const d = c.buildDisplayPrices(layers);
      await c.submitReport();
      matrix.push({ label, who, official: layers.official.length, warnings: d.warnings.length, flagged: !!layers.reportsUnavailable,
                    submit: (c.toasts.find(t => /^(📢|❌|⚠️)/.test(t)) || '-').match(/^(📢|❌|⚠️|-)/)[0] });
    }
  }
  const out = matrix.map(m => `${m.who}|${m.label}: official=${m.official} warnings=${m.warnings} unavailableFlag=${m.flagged} submit=${m.submit}`).join('; ');
  const ok = matrix.every(m => m.official === 1) &&
    matrix.filter(m => m.who === '3.2.7').every(m => m.warnings === 0 && m.submit === '❌') &&
    matrix.find(m => m.who === 'current' && m.label.startsWith('legacy denied, public available')).warnings === 1 &&
    matrix.filter(m => m.who === 'current' && m.label !== 'legacy denied, public available').every(m => m.warnings === 0 && m.flagged);
  return { ok, detail: out };
});

// ═════════════ D5-N — Negative controls (offline; rules variants run in the emulator suite) ═════════════
await R.t('D5-N1', 'NEG: sanitizer disabled → hostile public record leaks PII and corrupts the warning (DETECTED)', async () => {
  const hostile = { '1_1': { [rid(1)]: { ...pubRec(8, 1), note: 'ALICE-NOTE-PII' }, [rid(2)]: { reportedPrice: 1e9, reportedAt: NOW } } };
  const unsafe = pr.buildCommunityWarnings(hostile, OFFICIAL);           // identity "sanitizer"
  const safe = pr.buildCommunityWarnings(pr.sanitizePublicReports(hostile), OFFICIAL);
  const leakedIntoCalc = unsafe.length === 1;                           // 1e9 counted as a report when unsanitized
  return { ok: leakedIntoCalc && piiIn(hostile).length > 0 && piiIn(pr.sanitizePublicReports(hostile)).length === 0 && safe.length === 0 };
});
await R.t('D5-N2', 'NEG: unsanitized migration (raw copy) → identity + notes in public output (DETECTED by M02/M03 detectors)', async () => {
  const raw = legacyFixture();
  const s = JSON.stringify(raw[BC_OFFICIAL]);
  return { ok: s.includes('aliceUid-PII') && s.includes('ALICE-NOTE-PII') && s.includes('reportedBy') };
});
await R.t('D5-N3', 'NEG: baseline writer (3.2.7 submitReport) → identity + note written (DETECTED by D5-P07/F01 detectors)', async () => {
  const sdk = fakeSdk({ tree: officialTree() });
  const c = loadReportClient(BASE_APP, { sdk });
  await c.submitReport();
  return { ok: sdk.writes.length === 1 && piiIn(sdk.writes).length >= 2 && sdk.writes[0].path.startsWith('priceReports/') };
});
await R.t('D5-N4', 'NEG: baseline API (reads legacy priceReports/) → legacy path read DETECTED by D5-P06 detector', async () => {
  return { ok: /restGet\(dbUrl, `priceReports\/\$\{barcode\}`/.test(BASE_API) && !/`priceReports\/\$\{barcode\}`/.test(readFileSync(new URL('../api/prices.js', import.meta.url), 'utf8')),
           detail: 'source inspection: baseline reads priceReports/{barcode}; current does not' };
});

await R.t('D5-H', 'no PII marker in any captured log line of this suite', async () => ({ ok: captured.every(l => piiIn(l).length === 0) }));
R.finish();
