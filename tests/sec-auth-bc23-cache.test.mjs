// tests/sec-auth-bc23-cache.test.mjs — PROD-AUTH-002-FIX BC-23 cache isolation gate.
//
// Proves that authenticated, unauthorized, degraded and public-only price results
// cannot leak protected data (personal overrides / family manual prices) across
// users, groups or sessions through any cache the application uses:
//   - server: module-level caches in api/prices.js (store index, admin token),
//             Search-LKG (test-injected in-memory repository), no response cache;
//   - HTTP/CDN: Cache-Control emitted by the handlers + vercel.json / netlify.toml;
//   - client: _priceCache + localStorage pc_* (System-1), _pdCache (price sheet),
//             in-flight requests (stale responses after session change),
//             basket-compare in-flight response;
//   - Service Worker: the REAL sw.js fetch handler in a VM sandbox.
//
// Client code is the REAL app.js source (functions extracted, same technique as
// sec-auth-bc-compat / fs-cart-branch-nav-001); handlers are the REAL api modules
// behind an in-process bridge. Synthetic data only; network-isolated harness.
//
// BC-23G negative controls run the SAME detectors against deliberately defective
// variants constructed ONLY inside this test (3.2.7 unscoped cache helpers, a
// scope check defeated by injection, a seeded contaminated cache, sw.js with the
// /api/ exclusion removed, a handler wrapper that drops Cache-Control). Product code
// is never modified.
//
// BC-20N / BC-21B: missing BC-20 negative control and explicit finite request counts.
import './_freshness-globals.mjs';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { reset, state, call, bearer, TOKEN, UID, GROUP_A, GROUP_B, BC_OFFICIAL, BC_OTHER, BC_MANUAL, BC_OFF,
         baseDb, makeRunner, syntheticVerifier, protectedDataReads, membershipReads, unauthProtectedAttempts,
         captured } from './_sec-harness.mjs';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests, PROTECTED_CACHE_CONTROL } from '../api/_auth.js';
import prices, { _resetStoreCache, _setSearchLkgRepositoryForTests } from '../api/prices.js';
import basket from '../api/basket-compare.js';
import { createSearchLkgRepository } from '../api/_search-lkg-repository.js';
import * as apiAuth from '../js/api-auth.js';
import * as pdCur from '../js/pd-location.js';

const R = makeRunner('Suite BC-23 — Cache isolation');
const fresh = (opts) => { reset(opts); __resetAdminTokenForTests(); _resetStoreCache(); __setIdTokenVerifierForTests(syntheticVerifier); };
const getP  = (query, headers = {}) => call(prices, { query, headers });
const postB = (body, headers = {})  => call(basket, { method: 'POST', body, headers });
const tick  = () => new Promise(r => setTimeout(r, 0));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Synthetic protected markers (see _sec-harness baseDb) ─────────────────────
const ALICE_OV = 8.5, BOB_OV = 1.11;              // userPriceOverrides on BC_OFFICIAL/1_1
const GA = 'Corner Shop', GB = 'Bob Shop';        // manualPrices group A / group B on BC_MANUAL
const rowsOf = x => (Array.isArray(x) ? x : (x?.prices || x?.results || []));
const hasOv  = (x, v) => rowsOf(x).some(p => p?.displayPrice === v || p?.override?.overridePrice === v);
const hasTxt = (x, t) => JSON.stringify(x ?? null).includes(t);
/**
 * Structured protected-VALUE detector (replaces numeric substring search, which collided with
 * wall-clock ISO timestamps such as "…:58.512Z" ⊃ "8.5"). Walks the record tree — parsing JSON
 * held in strings (localStorage entries, LKG records) — and matches only WHOLE values: a number
 * leaf equal to v, or a whole numeric token in a string leaf equal to v (catches "₪8.50" or
 * "8.5" inside a formatted label). It never matches a value merely embedded in a longer number.
 */
function holdsValue(x, v) {
  const seen = new Set();
  const walk = n => {
    if (n === null || n === undefined) return false;
    if (typeof n === 'number') return n === v;
    if (typeof n === 'string') {
      const s = n.trim();
      if ((s.startsWith('{') || s.startsWith('[')) && !seen.has(s)) { seen.add(s); try { return walk(JSON.parse(s)); } catch (_) { /* not JSON */ } }
      // ISO date-times never carry prices; drop them first ("…T14:41:08.500Z" would otherwise yield 8.5).
      const noStamps = s.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/g, ' ');
      return noStamps.split('\n').some(line => (line.match(/(?<![\d.])\d+(?:\.\d+)?(?![\d.])/g) || []).some(t => Number(t) === v));
    }
    if (typeof n === 'object') return Object.values(n).some(walk);
    return false;
  };
  return walk(x);
}
const aliceIn = x => hasOv(x, ALICE_OV) || hasTxt(x, 'ALICE-PRIVATE');
const bobIn   = x => hasOv(x, BOB_OV) || hasTxt(x, 'BOB-PRIVATE');
// basket-compare keys manual stores by normalised chain name (e.g. "Corner_Shop_0").
const gaIn = x => hasTxt(x, GA) || hasTxt(x, GA.replace(/ /g, '_'));
const gbIn = x => hasTxt(x, GB) || hasTxt(x, GB.replace(/ /g, '_'));

/** Group A has BOTH alice and bob? No: alice ∈ A, bob ∈ B. dbBoth adds alice to B (one user, two groups). */
function dbBoth() {
  const db = baseDb();
  db.groups[GROUP_B].members[UID.alice] = { name: 'Alice', id: UID.alice };
  return db;
}

// ── Source extraction (same technique as sec-auth-bc-compat) ──────────────────
const ROOT     = new URL('..', import.meta.url);
const CUR_APP  = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const BASE_APP = execSync('git show b9b437d:app.js', { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
const BASE_PD  = execSync('git show b9b437d:js/pd-location.js', { cwd: ROOT, encoding: 'utf8' });
const pdBase   = await import('data:text/javascript;base64,' + Buffer.from(BASE_PD).toString('base64'));
const SW_SRC   = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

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
const load   = (code, ret, ctx) => new Function('ctx', `with (ctx) {\n${code}\nreturn ${ret};\n}`)(ctx);

// In-process bridge client fetch → REAL handler. The handler runs at ISSUE time
// (server answers for the caller that sent the request); `gate` can then hold the
// response delivery to simulate a delayed response.
function bridge(log, { gate, around } = {}) {
  return async (url, init = {}) => {
    const u = new URL(String(url), 'http://app.local');
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = v;
    const entry = { url: String(url), headers, body: init.body };
    log.push(entry);
    let r;
    if (u.pathname === '/api/prices') {
      const query = {};
      for (const [k, v] of u.searchParams) query[k] = k in query ? [].concat(query[k], v) : v;
      r = around ? await around(entry, () => call(prices, { query, headers })) : await call(prices, { query, headers });
    } else if (u.pathname === '/api/basket-compare') {
      const run = () => call(basket, { method: init.method || 'GET', headers, body: init.body ? JSON.parse(init.body) : undefined });
      r = around ? await around(entry, run) : await run();
    } else throw new Error('bridge: unexpected ' + url);
    entry.status = r.status;
    if (gate) await gate(entry);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
}
/** Gate that holds the FIRST response until release(); `reached` resolves when it is held. */
function holdFirst() {
  let release, reachedRes, used = false;
  const hold = new Promise(r => { release = r; });
  const reached = new Promise(r => { reachedRes = r; });
  return { reached, release: () => release(), gate: async () => { if (used) return; used = true; reachedRes(); await hold; } };
}

const session = (token, uid) => ({ currentUser: { uid, getIdToken: async () => token } });
const SIGNED_OUT = { currentUser: null };
function fakeLS() {
  const m = new Map();
  return { _m: m, getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)),
           removeItem: k => m.delete(k), key: i => [...m.keys()][i] ?? null, get length() { return m.size; } };
}

// REAL client cache + fetch functions from app.js (or a defective variant).
const CLIENT_FNS = ['_pcKey', '_pcScope', '_pcScoped', '_pcUsable', '_pcStaleView', '_priceCachesPurge', '_pcIsProtected',
                    '_protectedRevokeCaches', '_membershipRevoked', '_pcLoadLS', '_pcLoadRawLS', '_pcSaveLS', '_pcGet', '_pcSet',
                    '_fetchPricesForBarcode', '_pdCacheKey', '_pdCacheGet', '_pdCacheSet', '_pdFetchPrices'];
function loadClient({ auth, groupId = '', fetchImpl, fromBase = [], ctxOver = {} }) {
  apiAuth.membershipCheckpoint(auth, groupId);   // BC-23D gate starts 'unknown' for every scenario
  const code = CLIENT_FNS.map(n => fnSrc(fromBase.includes(n) ? BASE_APP : CUR_APP, n)).join('\n');
  const ctx = {
    auth, groupId, myId: auth?.currentUser?.uid || '', fetch: fetchImpl, localStorage: fakeLS(),
    navigator: { onLine: true }, window: {}, console: { warn() {}, log() {} }, setTimeout: () => 0, _updateListTotals() {},
    _priceCache: {}, _pdCache: {}, PRICE_CACHE_TTL: 30 * 60_000, PRICE_CACHE_LS_TTL: 6 * 3600_000, PD_CACHE_TTL: 30 * 60_000,
    _hasLoc: () => false, _locLat: () => 0, _locLng: () => 0, _nearbyRadius: 10,
    _pdMode: 'all', _selectedLocation: null, _selectedCities: [], _radiusExplicitlySet: false, _pdName: 'Milk',
    ...pdCur, pdCKFn: pdCur.pdCacheKey, ...apiAuth, AbortSignal,
    PC_KEY_RE: /^pc_\d{4,20}$/, _protectedUiRevoke: () => false,   // UI revocation covered by MR suite
    ...ctxOver,
  };
  const fns = load(code, `({ ${CLIENT_FNS.join(', ')} })`, ctx);
  const setSession = (a, g = ctx.groupId) => { ctx.auth = a; ctx.myId = a?.currentUser?.uid || ''; ctx.groupId = g; };
  const reload = () => { for (const k of Object.keys(ctx._priceCache)) delete ctx._priceCache[k];
                         for (const k of Object.keys(ctx._pdCache)) delete ctx._pdCache[k]; };   // memory gone, LS kept
  const lsDump = () => [...ctx.localStorage._m.values()].join('\n');
  return { ctx, fns, setSession, reload, lsDump };
}

// ═════════════════════ Detectors (used by positive tests AND negative controls) ═════════════════════
/** Personal: alice caches her override; bob / signed-out / alice-after-bob must never see the other's. */
async function personalLeak(mk) {
  fresh();
  const log = [];
  const c = mk({ auth: session(TOKEN.alice, UID.alice), groupId: '', fetchImpl: bridge(log) });
  const ra = await c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  const sane = aliceIn(ra) && holdsValue(c.lsDump(), ALICE_OV);
  const leaks = [];
  c.reload(); c.setSession(session(TOKEN.bob, UID.bob));                     // reload as another user (LS persists)
  if (aliceIn(c.fns._pcGet(BC_OFFICIAL))) leaks.push('ls→bob');
  const rb = await c.fns._fetchPricesForBarcode(BC_OFFICIAL);                 // user change, same tab
  if (aliceIn(rb)) leaks.push('fetch→bob');
  const pdB = await c.fns._pdFetchPrices(BC_OFFICIAL);
  if (aliceIn(pdB)) leaks.push('pd→bob');
  c.setSession(SIGNED_OUT);                                                  // logout
  if (aliceIn(c.fns._pcGet(BC_OFFICIAL)) || bobIn(c.fns._pcGet(BC_OFFICIAL))) leaks.push('cache→signedout');
  const rp = await c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  if (aliceIn(rp) || bobIn(rp)) leaks.push('fetch→signedout');
  c.setSession(session(TOKEN.alice, UID.alice));
  const ra2 = await c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  if (bobIn(ra2)) leaks.push('fetch→alice(bob data)');
  return { leaks, sane: sane && bobIn(rb) && aliceIn(ra2), log, c };
}

/** Family: alice (member of A and B) switches group; bob (B only) and signed-out never get A rows. */
async function familyLeak(mk) {
  fresh({ db: dbBoth() });
  const log = [];
  const c = mk({ auth: session(TOKEN.alice, UID.alice), groupId: GROUP_A, fetchImpl: bridge(log) });
  const ra = await c.fns._fetchPricesForBarcode(BC_MANUAL);
  const pa = await c.fns._pdFetchPrices(BC_MANUAL);
  const sane1 = hasTxt(ra, GA) && hasTxt(pa, GA);
  const leaks = [];
  c.setSession(c.ctx.auth, GROUP_B);                                         // group change
  if (hasTxt(c.fns._pcGet(BC_MANUAL), GA) || hasTxt(c.fns._pdCacheGet(BC_MANUAL), GA)) leaks.push('cache A→B');
  const rb = await c.fns._fetchPricesForBarcode(BC_MANUAL);
  const pb = await c.fns._pdFetchPrices(BC_MANUAL);
  if (hasTxt(rb, GA) || hasTxt(pb, GA)) leaks.push('fetch A→B');
  c.reload(); c.setSession(session(TOKEN.bob, UID.bob), GROUP_A);             // non-member of A, same device
  if (hasTxt(c.fns._pcGet(BC_MANUAL), GA) || hasTxt(c.fns._pcGet(BC_MANUAL), GB)) leaks.push('ls→non-member');
  const rn = await c.fns._fetchPricesForBarcode(BC_MANUAL);
  if (hasTxt(rn, GA) || hasTxt(rn, GB)) leaks.push('fetch→non-member');
  c.setSession(c.ctx.auth, GROUP_A);
  return { leaks, sane: sane1 && hasTxt(rb, GB) && hasTxt(pb, GB) && rn?.protectedIncomplete === true, log, c };
}

/** Stale in-flight response: request issued for session S1, session changes, response lands. */
async function staleLeak(mk, { which, from, to, barcode, marker, db }) {
  fresh(db ? { db } : undefined);
  const log = [], h = holdFirst();
  const c = mk({ auth: from.auth, groupId: from.groupId, fetchImpl: bridge(log, { gate: h.gate }) });
  const p = which === 'pd' ? c.fns._pdFetchPrices(barcode, true) : c.fns._fetchPricesForBarcode(barcode);
  await h.reached;                                       // server already answered for S1; delivery held
  const deliveredFor = hasTxt(log[0]?.status, '') ? null : null; void deliveredFor;
  c.setSession(to.auth, to.groupId);
  h.release();
  const r = await p;
  const leaks = [];
  if (marker(r)) leaks.push('result→new session');
  if (marker(c.fns._pcGet(barcode)) || marker(c.fns._pdCacheGet(barcode))) leaks.push('cache→new session');
  if (marker(c.lsDump()) && marker(c.fns._pcLoadLS(barcode))) leaks.push('ls→new session');
  return { leaks, r, log };
}

// ═════════════════════ BC-23A — Personal price isolation ═════════════════════
await R.t('BC-23A.1', 'server: alice authorized gets HER override; bob gets only his; legacy/public get none (sequential, warm module caches)', async () => {
  fresh();
  const a  = await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.alice));
  const b  = await getP({ barcode: BC_OFFICIAL, userId: UID.bob },   bearer(TOKEN.bob));
  const bx = await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.bob));      // bob asks for alice
  const lg = await getP({ barcode: BC_OFFICIAL, userId: UID.alice });                          // no header (legacy)
  const pu = await getP({ barcode: BC_OFFICIAL });                                             // public
  const reads = protectedDataReads().map(r => r.path);
  const ok = aliceIn(a.body) && !bobIn(a.body) && a.body.protectedComplete === true &&
    bobIn(b.body) && !aliceIn(b.body) &&
    bx.status === 403 && !aliceIn(bx.body) &&
    lg.status === 200 && !aliceIn(lg.body) && lg.body.protectedComplete === false && lg.body.protectedStatus.overrides === 'public_only' &&
    !aliceIn(pu.body) && !('protectedComplete' in pu.body) &&
    reads.length === 2 && reads[0] === `userPriceOverrides/${UID.alice}/${BC_OFFICIAL}` && reads[1] === `userPriceOverrides/${UID.bob}/${BC_OFFICIAL}` &&
    unauthProtectedAttempts().length === 0 && state.writes.length === 0;
  return { ok, detail: `statuses=${[a, b, bx, lg, pu].map(r => r.status).join(',')} protectedReads=${reads.length}` };
});

await R.t('BC-23A.2', 'client (real app.js caches): alice override never served to bob, signed-out, or via localStorage after reload', async () => {
  const r = await personalLeak(loadClient);
  const ok = r.sane && r.leaks.length === 0 && r.log.every(x => !x.url.includes(TOKEN.alice) && !x.url.includes(TOKEN.bob));
  return { ok, detail: `sane=${r.sane} leaks=${JSON.stringify(r.leaks)} requests=${r.log.length}` };
});

await R.t('BC-23A.3', 'client: legacy 3.2.7 pc_* entry (no scope) holding alice override is never served to any session', async () => {
  fresh();
  const c = loadClient({ auth: session(TOKEN.alice, UID.alice), fetchImpl: bridge([]) });
  c.ctx.localStorage.setItem('pc_' + BC_OFFICIAL, JSON.stringify({ prices: [{ displayPrice: ALICE_OV, override: { overridePrice: ALICE_OV } }], ts: Date.now() }));
  const asAlice = c.fns._pcGet(BC_OFFICIAL);
  c.setSession(session(TOKEN.bob, UID.bob));
  const asBob = c.fns._pcGet(BC_OFFICIAL);
  return { ok: asAlice === null && asBob === null };
});

// ═════════════════════ BC-23B — Family price isolation ═════════════════════
await R.t('BC-23B.1', 'server: group A and group B manual rows never cross; non-member 403 before any manualPrices read', async () => {
  fresh({ db: dbBoth() });
  const a  = await getP({ barcode: BC_MANUAL, groupId: GROUP_A }, bearer(TOKEN.alice));
  const b  = await getP({ barcode: BC_MANUAL, groupId: GROUP_B }, bearer(TOKEN.bob));
  const ab = await getP({ barcode: BC_MANUAL, groupId: GROUP_B }, bearer(TOKEN.alice));        // alice also in B
  const readsBefore = protectedDataReads().length;
  const nm = await getP({ barcode: BC_MANUAL, groupId: GROUP_A }, bearer(TOKEN.bob));          // bob ∉ A
  const nmReads = protectedDataReads().length - readsBefore;
  const ba = await postB({ items: [{ barcode: BC_MANUAL, quantity: 1 }], groupId: GROUP_A }, bearer(TOKEN.alice));
  const bb = await postB({ items: [{ barcode: BC_MANUAL, quantity: 1 }], groupId: GROUP_B }, bearer(TOKEN.bob));
  const bn = await postB({ items: [{ barcode: BC_MANUAL, quantity: 1 }], groupId: GROUP_A }, bearer(TOKEN.bob));
  const ok = hasTxt(a.body, GA) && !hasTxt(a.body, GB) && hasTxt(b.body, GB) && !hasTxt(b.body, GA) &&
    hasTxt(ab.body, GB) && !hasTxt(ab.body, GA) &&
    nm.status === 403 && !hasTxt(nm.body, GA) && nmReads === 0 &&
    gaIn(ba.body) && !gbIn(ba.body) && gbIn(bb.body) && !gaIn(bb.body) &&
    bn.status === 403 && !gaIn(bn.body) && unauthProtectedAttempts().length === 0 && state.writes.length === 0;
  return { ok, detail: `statuses=${[a, b, ab, nm, ba, bb, bn].map(r => r.status).join(',')} nonMemberManualReads=${nmReads}` };
});

await R.t('BC-23B.2', 'client: group switch never shows A rows for B; non-member on same device never gets cached A rows', async () => {
  const r = await familyLeak(loadClient);
  return { ok: r.sane && r.leaks.length === 0, detail: `sane=${r.sane} leaks=${JSON.stringify(r.leaks)} requests=${r.log.length}` };
});

// ═════════════════════ BC-23C — Public / degraded response isolation ═════════════════════
await R.t('BC-23C.1', 'authorized response is not reused for a public request (server: no response cache; client: public scope ≠ authorized scope)', async () => {
  fresh();
  const a  = await getP({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.alice));
  const pu = await getP({ barcode: BC_OFFICIAL });
  const log = [];
  const c = loadClient({ auth: session(TOKEN.alice, UID.alice), fetchImpl: bridge(log) });
  await c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  c.setSession(SIGNED_OUT);
  const r = await c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  const ok = aliceIn(a.body) && !aliceIn(pu.body) && !aliceIn(r) && r.fromCache === false && log.length === 2 &&
    !/userId=|groupId=/.test(log[1].url) && !('authorization' in log[1].headers);
  return { ok, detail: `requests=${log.length}` };
});

await R.t('BC-23C.2', 'public-only / degraded results stay flagged incomplete — also when served from cache (System-1 + price sheet)', async () => {
  fresh({ oauthMode: 'fail400' });                    // privileged backend down → protected layers unavailable
  const log = [];
  const c = loadClient({ auth: session(TOKEN.alice, UID.alice), groupId: GROUP_A, fetchImpl: bridge(log) });
  const r1 = await c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  const r2 = await c.fns._fetchPricesForBarcode(BC_OFFICIAL);                  // cache hit
  const p1 = await c.fns._pdFetchPrices(BC_OFFICIAL);
  const p2 = await c.fns._pdFetchPrices(BC_OFFICIAL);                          // cache hit
  c.setSession(SIGNED_OUT, GROUP_A);                  // group selected but no session → public-only, cached, re-read
  const s1 = await c.fns._fetchPricesForBarcode(BC_OTHER);
  const s2 = await c.fns._fetchPricesForBarcode(BC_OTHER);
  const ok = r1.protectedIncomplete === true && r2.fromCache === true && r2.protectedIncomplete === true &&
    p1.protectedIncomplete === true && p2.fromCache === true && p2.protectedIncomplete === true &&
    s1.protectedIncomplete === true && s2.fromCache === true && s2.protectedIncomplete === true &&
    !aliceIn(r1) && !hasTxt(r1, GA) && log.length === 3;
  return { ok, detail: `requests=${log.length} cacheHits flagged=${[r2, p2, s2].map(x => x.protectedIncomplete).join(',')}` };
});

await R.t('BC-23C.3', 'a DELAYED degraded response never replaces a LATER successful authorized result (both caches)', async () => {
  fresh();
  const out = {};
  for (const which of ['pc', 'pd']) {
    __resetAdminTokenForTests();
    let n = 0, release;
    const held = new Promise(r => { release = r; });
    // Request #1 is served while the privileged backend is down (degraded), and its delivery is delayed.
    // Request #2 (issued later) is served normally and lands first.
    const around = async (entry, run) => {
      const k = ++n;
      if (k === 1) { state.oauthMode = 'fail400'; __resetAdminTokenForTests(); const r = await run(); state.oauthMode = 'ok'; __resetAdminTokenForTests(); entry.k = 1; return r; }
      return run();
    };
    const gate = async entry => { if (entry.k === 1) await held; };
    const c = loadClient({ auth: session(TOKEN.alice, UID.alice), fetchImpl: bridge([], { around, gate }) });
    const f = which === 'pc' ? (() => { c.fns._pcInvalidate?.(BC_OFFICIAL); return c.fns._fetchPricesForBarcode(BC_OFFICIAL); })
                             : (() => c.fns._pdFetchPrices(BC_OFFICIAL, true));
    const p1 = f();
    await sleep(5);
    if (which === 'pc') { delete c.ctx._priceCache[BC_OFFICIAL]; c.ctx.localStorage.removeItem('pc_' + BC_OFFICIAL); }
    const r2 = await f();
    release();
    const r1 = await p1;
    const cached = which === 'pc' ? c.fns._pcGet(BC_OFFICIAL) : c.fns._pdCacheGet(BC_OFFICIAL);
    out[which] = { degradedFlagged: r1?.protectedIncomplete === true, newer: aliceIn(r2) && r2.protectedIncomplete === false,
                   cacheKeepsNewer: aliceIn(cached) && cached.protectedIncomplete === false };
  }
  const ok = Object.values(out).every(o => o.degradedFlagged && o.newer && o.cacheKeepsNewer);
  return { ok, detail: JSON.stringify(out) };
});

await R.t('BC-23C.4', 'protectedComplete / protectedStatus accurate across authorized → degraded → recovered → legacy (no stickiness)', async () => {
  fresh();
  const q = { barcode: BC_MANUAL, userId: UID.alice, groupId: GROUP_A };
  const ok1 = await getP(q, bearer(TOKEN.alice));
  fresh({ oauthMode: 'fail400' });
  const down = await getP(q, bearer(TOKEN.alice));
  fresh();
  const up = await getP(q, bearer(TOKEN.alice));
  const leg = await getP(q);
  const vd = await getP(q, bearer(TOKEN.unavailable));
  const st = r => `${r.body.protectedComplete}:${r.body.protectedStatus?.overrides}/${r.body.protectedStatus?.manual}`;
  const ok = st(ok1) === 'true:ok/ok' && st(down) === 'false:unavailable/unavailable' && st(up) === 'true:ok/ok' &&
    st(leg) === 'false:public_only/public_only' && st(vd) === 'false:unavailable/unavailable' &&
    hasTxt(ok1.body, GA) && hasTxt(up.body, GA) && !hasTxt(down.body, GA) && !hasTxt(leg.body, GA) && !hasTxt(vd.body, GA);
  return { ok, detail: [ok1, down, up, leg, vd].map(st).join(' ') };
});

await R.t('BC-23C.5', 'server Search-LKG cache stores only pre-enrichment public products — no override/manual data, no identity', async () => {
  const db = baseDb();
  db.userPriceOverrides[UID.alice][BC_OFF] = { '1_1': { overridePrice: 6.25, reason: 'ALICE-PRIVATE-REASON', updatedAt: 'x' } };
  fresh({ db });
  const mem = new Map();
  _setSearchLkgRepositoryForTests(createSearchLkgRepository({
    read: async k => mem.get(k) ?? null, write: async (k, v) => { mem.set(k, v); }, remove: async k => { mem.delete(k); } }), 60_000);
  try {
    const a = await getP({ q: 'milk', userId: UID.alice }, bearer(TOKEN.alice));
    const b = await getP({ q: 'milk', userId: UID.bob }, bearer(TOKEN.bob));
    const pu = await getP({ q: 'milk' });
    const lkg = JSON.stringify([...mem.values()]);
    const aSaw = holdsValue(a.body, 6.25);
    const ok = aSaw && mem.size >= 1 && !holdsValue(lkg, 6.25) && !lkg.includes('PRIVATE') && !lkg.includes(UID.alice) &&
      !lkg.includes('override') && !holdsValue(b.body, 6.25) && !holdsValue(pu.body, 6.25);
    return { ok, detail: `lkgRecords=${mem.size} aliceSawOwn=${aSaw}` };
  } finally { _setSearchLkgRepositoryForTests(null); }
});

// ═════════════════════ BC-23D — Session changes (cached + in-flight) ═════════════════════
const A_SESS = { auth: session(TOKEN.alice, UID.alice), groupId: GROUP_A };
const STALE_CASES = [
  ['logout',      { auth: SIGNED_OUT, groupId: '' }],
  ['user change', { auth: session(TOKEN.bob, UID.bob), groupId: GROUP_B }],
  ['group change',{ auth: session(TOKEN.alice, UID.alice), groupId: GROUP_B }],
];
await R.t('BC-23D.1', 'delayed response from previous session (logout / user change / group change) never reaches new session result, cache or LS', async () => {
  const res = [];
  for (const [label, to] of STALE_CASES) {
    for (const which of ['pc', 'pd']) {
      const ov = await staleLeak(loadClient, { which, from: A_SESS, to, barcode: BC_OFFICIAL, marker: aliceIn });
      const gm = await staleLeak(loadClient, { which, from: A_SESS, to, barcode: BC_MANUAL, marker: x => hasTxt(x, GA), db: dbBoth() });
      res.push({ label, which, leaks: [...ov.leaks, ...gm.leaks], dropped: ov.r === null && gm.r === null });
    }
  }
  const bad = res.filter(x => x.leaks.length || !x.dropped);
  return { ok: bad.length === 0, detail: bad.length ? JSON.stringify(bad) : `${res.length} delayed-response cases dropped` };
});

await R.t('BC-23D.2', 'membership removal: next protected request (403) purges ALL cached group/personal rows; delayed pre-removal response is dropped', async () => {
  fresh();
  const log = [];
  const h = holdFirst();
  let holdOn = false;
  const c = loadClient({ ...A_SESS, fetchImpl: bridge(log, { gate: async e => { if (holdOn) await h.gate(e); } }) });
  const m1 = await c.fns._fetchPricesForBarcode(BC_MANUAL);                 // member → group rows cached
  await c.fns._fetchPricesForBarcode(BC_OFFICIAL);                          // personal override cached
  await c.fns._pdFetchPrices(BC_MANUAL);
  const sane = hasTxt(m1, GA) && hasTxt(c.fns._pcGet(BC_MANUAL), GA) && aliceIn(c.fns._pcGet(BC_OFFICIAL));
  // A pre-removal request is in flight (server already answered with group rows) ...
  holdOn = true;
  delete c.ctx._priceCache[BC_MANUAL]; c.ctx.localStorage.removeItem('pc_' + BC_MANUAL);
  const pre = c.fns._fetchPricesForBarcode(BC_MANUAL);
  await h.reached; holdOn = false;
  // ... then alice is removed from group A and a newer request is made (cache miss → network → 403).
  delete state.db.groups[GROUP_A].members[UID.alice];
  const post = await c.fns._fetchPricesForBarcode(BC_OTHER);
  h.release();
  const preR = await pre;
  const leaks = [];
  if (hasTxt(c.fns._pcGet(BC_MANUAL), GA)) leaks.push('pc A rows');
  if (aliceIn(c.fns._pcGet(BC_OFFICIAL))) leaks.push('pc override (purged with scope)');
  if (hasTxt(c.fns._pdCacheGet(BC_MANUAL), GA)) leaks.push('pd A rows');
  if (c.lsDump().includes(GA)) leaks.push('localStorage A rows');
  if (preR !== null) leaks.push('delayed pre-removal response delivered');
  const again = await c.fns._fetchPricesForBarcode(BC_MANUAL);
  if (hasTxt(again, GA)) leaks.push('refetch A rows');
  const ok = sane && leaks.length === 0 && post.protectedIncomplete === true && again.protectedIncomplete === true;
  return { ok, detail: `sane=${sane} leaks=${JSON.stringify(leaks)} post403=${log.some(x => x.status === 403)}` };
});

await R.t('BC-23D.3', 'authentication failure (token rejected after refresh) purges cached protected rows; result public-only, flagged', async () => {
  fresh();
  const log = [];
  const tok = { v: TOKEN.alice };
  const auth = { currentUser: { uid: UID.alice, getIdToken: async () => tok.v } };
  const c = loadClient({ auth, groupId: GROUP_A, fetchImpl: bridge(log) });
  await c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  await c.fns._fetchPricesForBarcode(BC_MANUAL);
  const sane = aliceIn(c.fns._pcGet(BC_OFFICIAL)) && hasTxt(c.fns._pcGet(BC_MANUAL), GA);
  tok.v = TOKEN.revoked;                                                     // session's token now rejected
  const n0 = log.length;
  const r = await c.fns._fetchPricesForBarcode(BC_OTHER);
  const reqs = log.slice(n0);
  const ok = sane && r.protectedIncomplete === true && reqs.length === 3 && reqs[0].status === 401 && reqs[1].status === 401 &&
    !('authorization' in reqs[2].headers) && c.fns._pcGet(BC_OFFICIAL) === null && c.fns._pcGet(BC_MANUAL) === null &&
    !c.lsDump().includes(GA) && !holdsValue(c.lsDump(), ALICE_OV);
  return { ok, detail: `sane=${sane} requests=${reqs.map(x => x.status).join(',')}` };
});

// Basket compare: REAL window.openBasketCompare + _basketCompareFetch + _bcMarkProtected from app.js.
function loadBasket(src, { auth, groupId, fetchImpl, scopeFn }) {
  const el = () => ({ innerHTML: '', textContent: '', classList: { add() {}, remove() {} } });
  const nodes = { 'bc-overlay': el(), 'bc-body': el(), 'bc-sub': el() };
  const rendered = [];
  const win = {};
  const ctx = { auth, groupId, myId: auth?.currentUser?.uid || '', fetch: fetchImpl, window: win, navigator: { onLine: true },
    document: { getElementById: id => nodes[id] || null, body: el() }, console: { warn() {}, log() {} },
    items: { a: { name: 'Cheese', barcode: BC_MANUAL, qty: 1 } }, isValidBarcode: b => /^\d{8,14}$/.test(b),
    _hasLoc: () => false, _locLat: () => 0, _locLng: () => 0, _nearbyRadius: 10, _bcFocusStore: null, _bcAbort: null,
    esc: s => String(s), AbortController, _renderBasketCompare: data => rendered.push(data), ...apiAuth,
    _membershipRevoked: () => {},   // BC-23D handler (UI/cache effects covered by the MR suite)
    ...(scopeFn ? { protectedCacheScope: scopeFn } : {}) };
  const code = [fnSrc(src, '_basketCompareFetch'), fnSrc(src, '_bcMarkProtected'),
                ...(/function\s+_bcMembership\s*\(/.test(src) ? [fnSrc(src, '_bcMembership')] : []),
                winSrc(src, 'openBasketCompare'), winSrc(src, '_bcSearchAll')].join('\n');
  load(code, 'null', ctx);
  return { ctx, win, rendered, nodes };
}
async function basketStaleLeak(scopeFn) {
  const out = [];
  for (const [label, to] of STALE_CASES) {
    for (const entry of ['openBasketCompare', '_bcSearchAll']) {
      fresh();
      const h = holdFirst();
      const b = loadBasket(CUR_APP, { ...A_SESS, fetchImpl: bridge([], { gate: h.gate }), scopeFn });
      const p = b.win[entry]();
      await h.reached;
      b.ctx.auth = to.auth; b.ctx.groupId = to.groupId;
      h.release();
      await p;
      out.push({ label, entry, leaked: b.rendered.some(d => gaIn(d)) });
    }
  }
  return out;
}
await R.t('BC-23D.4', 'basket compare: delayed response from previous session (logout / user / group change) is never rendered', async () => {
  fresh();
  const ctl = loadBasket(CUR_APP, { ...A_SESS, fetchImpl: bridge([]) });     // sanity: same session renders group rows
  await ctl.win.openBasketCompare();
  const sane = ctl.rendered.length === 1 && gaIn(ctl.rendered[0]);
  const out = await basketStaleLeak();
  const bad = out.filter(x => x.leaked);
  return { ok: sane && bad.length === 0, detail: `sane=${sane} cases=${out.length} leaked=${JSON.stringify(bad)}` };
});

// ═════════════════════ BC-23E — HTTP / Vercel caching ═════════════════════
const CC = r => r.headers?.['Cache-Control'];
const VARY = r => r.headers?.Vary;
const noStore = r => CC(r) === PROTECTED_CACHE_CONTROL && /no-store/.test(CC(r)) && /private/.test(CC(r)) && VARY(r) === 'Authorization';
async function headerMatrix(pricesH = prices, basketH = basket) {
  const gp = (q, h = {}) => call(pricesH, { query: q, headers: h });
  const pb = (b, h = {}) => call(basketH, { method: 'POST', body: b, headers: h });
  const items = [{ barcode: BC_OFFICIAL, quantity: 1 }];
  const rows = [];
  const add = (label, r) => rows.push({ label, status: r.status, cc: CC(r), vary: VARY(r), ok: noStore(r) });
  fresh();
  add('prices barcode authorized 200',       await gp({ barcode: BC_OFFICIAL, userId: UID.alice, groupId: GROUP_A }, bearer(TOKEN.alice)));
  add('prices barcode legacy public_only',   await gp({ barcode: BC_OFFICIAL, userId: UID.alice }));
  add('prices barcode 401',                  await gp({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.expired)));
  add('prices barcode 401 header-only',      await gp({ barcode: BC_OFFICIAL }, { authorization: 'Bearer' }));
  add('prices barcode 403 user',             await gp({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.bob)));
  add('prices barcode 403 group',            await gp({ barcode: BC_MANUAL, groupId: GROUP_A }, bearer(TOKEN.bob)));
  add('prices barcode 400 identifier',       await gp({ barcode: BC_OFFICIAL, userId: '../x' }, bearer(TOKEN.alice)));
  add('prices barcode 400 barcode+scope',    await gp({ barcode: '12', userId: UID.alice }, bearer(TOKEN.alice)));
  add('prices search authorized',            await gp({ q: 'milk', userId: UID.alice }, bearer(TOKEN.alice)));
  add('prices search 401',                   await gp({ q: 'milk', groupId: GROUP_A }, bearer(TOKEN.rejected)));
  add('prices verifier unavailable 200',     await gp({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.unavailable)));
  fresh({ oauthMode: 'fail400' });
  add('prices degraded 200 (backend down)',  await gp({ barcode: BC_MANUAL, userId: UID.alice, groupId: GROUP_A }, bearer(TOKEN.alice)));
  fresh({ failPaths: ['prices/'] });
  add('prices error 200 (lookup failed)',    await gp({ barcode: BC_OFFICIAL, userId: UID.alice }, bearer(TOKEN.alice)));
  fresh();
  add('basket authorized 200',               await pb({ items, groupId: GROUP_A }, bearer(TOKEN.alice)));
  add('basket legacy public_only',           await pb({ items, groupId: GROUP_A }));
  add('basket 401',                          await pb({ items, groupId: GROUP_A }, bearer(TOKEN.expired)));
  add('basket 403',                          await pb({ items, groupId: GROUP_A }, bearer(TOKEN.bob)));
  add('basket 400 identifier',               await pb({ items, groupId: 'abc' }, bearer(TOKEN.alice)));
  add('basket 400 items+scope',              await pb({ items: [], groupId: GROUP_A }, bearer(TOKEN.alice)));
  add('basket 400 invalid JSON + header',    await call(basketH, { method: 'POST', body: '{bad', headers: bearer(TOKEN.alice) }));
  fresh({ oauthMode: 'fail400' });
  add('basket degraded 200',                 await pb({ items, groupId: GROUP_A }, bearer(TOKEN.alice)));
  fresh();
  const pub = [await gp({ barcode: BC_OFFICIAL }), await gp({ q: 'milk' }), await pb({ items })];
  return { rows, pubUnchanged: pub.every(r => r.status === 200 && CC(r) === undefined && VARY(r) === undefined) };
}
await R.t('BC-23E.1', 'every protected / personalized response (success, legacy, 400/401/403, degraded, error) is private, no-store, Vary: Authorization', async () => {
  const m = await headerMatrix();
  const bad = m.rows.filter(r => !r.ok);
  return { ok: bad.length === 0 && m.rows.length === 21, detail: bad.length ? JSON.stringify(bad) : `${m.rows.length} responses no-store; statuses=${m.rows.map(r => r.status).join(',')}` };
});
await R.t('BC-23E.2', 'public responses (no scope, no Authorization) keep their existing headers — public caching policy unchanged', async () => {
  const m = await headerMatrix();
  return { ok: m.pubUnchanged };
});
await R.t('BC-23E.3', 'vercel.json / netlify.toml contain no header rule that could override the API cache policy', async () => {
  const v = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const n = readFileSync(new URL('../netlify.toml', import.meta.url), 'utf8');
  const apiRules = (v.headers || []).filter(h => /api|\(\.\*\)|:path\*|^\/\*?$|\/\(.*\)/.test(h.source));
  const cacheish = (v.headers || []).flatMap(h => h.headers || []).filter(x => /cache-control|cdn-cache-control|vercel-cdn-cache-control|surrogate/i.test(x.key));
  const cacheOnlyAssetLinks = (v.headers || []).every(h => h.source === '/.well-known/assetlinks.json' || !(h.headers || []).some(x => /cache/i.test(x.key)));
  const rewritesIdentity = (v.rewrites || []).every(r => !/^\/api/.test(r.source) || r.destination === r.source);
  const ok = apiRules.length === 0 && cacheOnlyAssetLinks && cacheish.length <= 1 && rewritesIdentity &&
    !/\[\[headers\]\]/.test(n) && !/Cache-Control/i.test(n) && !('cleanUrls' in v && false);
  return { ok, detail: `vercel header rules=${(v.headers || []).map(h => h.source).join(',')} apiRules=${apiRules.length} netlifyHeaders=${/\[\[headers\]\]/.test(n)}` };
});

// ═════════════════════ BC-23F — Service Worker / browser caches ═════════════════════
function loadSW(src, network) {
  const handlers = {}, store = new Map(), puts = [], netCalls = [];
  const key = r => (typeof r === 'string' ? r : r.url);
  const cache = { put: async (r, res) => { puts.push(key(r)); store.set(key(r), res); }, addAll: async list => list.forEach(u => store.set(u, { shell: u })) };
  const sandbox = {
    self: { addEventListener: (t, f) => { handlers[t] = f; }, skipWaiting: () => Promise.resolve(), clients: { claim: () => Promise.resolve() } },
    caches: { open: async () => cache, match: async r => store.get(key(r)) ?? store.get(new URL(key(r)).pathname),
              keys: async () => [], delete: async () => true },
    fetch: async req => { netCalls.push(key(req)); return network(req); },
    console: { log() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const dispatch = async request => {
    let p = null;
    handlers.fetch({ request, respondWith: x => { p = x; } });
    const res = p ? await p : null;
    await tick(); await tick();
    return { intercepted: !!p, res };
  };
  const shell = vm.runInContext('APP_SHELL', sandbox);
  return { dispatch, puts, store, netCalls, shell, handlers };
}
const ORIGIN = 'https://app.example.test';
/** Same personalized URL fetched for two identities/states; leak if the 2nd gets the 1st's body. */
async function swLeak(src) {
  let body = { rows: [GA], who: 'alice-member' };
  const sw = loadSW(src, () => ({ ok: true, status: 200, clone() { return this; }, body }));
  const url = `${ORIGIN}/api/prices?barcode=${BC_MANUAL}&userId=${UID.alice}&groupId=${GROUP_A}`;
  const first = await sw.dispatch({ url, method: 'GET', mode: 'cors' });
  body = { rows: [], who: 'alice-removed' };
  const second = await sw.dispatch({ url, method: 'GET', mode: 'cors' });
  const pub = await sw.dispatch({ url: `${ORIGIN}/api/prices?barcode=${BC_MANUAL}`, method: 'GET', mode: 'cors' });
  return { leaked: !!second.res && hasTxt(second.res.body, GA), apiPuts: sw.puts.filter(u => u.includes('/api/')), first, pub, sw };
}
await R.t('BC-23F.1', 'real sw.js: protected API GETs (cors + navigate), basket POST and Firebase calls bypass the SW and are never cached', async () => {
  const sw = loadSW(SW_SRC, () => ({ ok: true, status: 200, clone() { return this; }, body: { rows: [GA] } }));
  const reqs = [
    { url: `${ORIGIN}/api/prices?barcode=${BC_OFFICIAL}&userId=${UID.alice}&groupId=${GROUP_A}`, method: 'GET', mode: 'cors' },
    { url: `${ORIGIN}/api/prices?barcode=${BC_OFFICIAL}&userId=${UID.alice}`, method: 'GET', mode: 'navigate' },
    { url: `${ORIGIN}/api/prices?q=milk&groupId=${GROUP_A}`, method: 'GET', mode: 'cors' },
    { url: `${ORIGIN}/api/basket-compare`, method: 'POST', mode: 'cors' },
    { url: `${ORIGIN}/api/prices?barcode=${BC_OFFICIAL}`, method: 'GET', mode: 'cors' },
    { url: 'https://synthetic-rtdb.firebaseio.com/manualPrices/111111.json', method: 'GET', mode: 'cors' },
  ];
  const results = [];
  for (const r of reqs) results.push((await sw.dispatch(r)).intercepted);
  const ok = results.every(x => x === false) && sw.puts.length === 0 && sw.netCalls.length === 0 &&
    sw.shell.every(u => !u.includes('/api/'));
  return { ok, detail: `intercepted=${results.join(',')} cachePuts=${sw.puts.length} shellApiEntries=${sw.shell.filter(u => u.includes('/api/')).length}` };
});
await R.t('BC-23F.2', 'real sw.js: static assets still cache-first (app shell preserved); API responses never enter the static cache', async () => {
  const sw = loadSW(SW_SRC, req => ({ ok: true, status: 200, clone() { return this; }, body: 'asset:' + req.url }));
  await new Promise(r => sw.handlers.install({ waitUntil: p => p.then(r, r) }));
  const a1 = await sw.dispatch({ url: `${ORIGIN}/js/extra-asset.js`, method: 'GET', mode: 'no-cors' });
  const a2 = await sw.dispatch({ url: `${ORIGIN}/js/extra-asset.js`, method: 'GET', mode: 'no-cors' });
  const leak = await swLeak(SW_SRC);
  const ok = a1.intercepted && a2.intercepted && sw.puts.includes(`${ORIGIN}/js/extra-asset.js`) && sw.netCalls.length === 1 &&
    sw.store.has('/app.js') && sw.store.has('/index.html') && sw.store.has('/js/api-auth.js') &&
    !leak.leaked && leak.apiPuts.length === 0 && !leak.first.intercepted;
  return { ok, detail: `assetNet=${sw.netCalls.length} shellCached=${sw.store.size} apiPuts=${leak.apiPuts.length}` };
});
await R.t('BC-23F.3', 'browser storage: no sessionStorage/IndexedDB price cache; only pc_* (scoped, purgeable) holds price results', async () => {
  const lsWrites = [...CUR_APP.matchAll(/localStorage\.setItem\(\s*([^,]+),/g)].map(m => m[1].trim());
  const priceLike = lsWrites.filter(k => !/^'(fsl_dept_mode|fsl_v2|fsl_profile|activeGroupId|theme|nearbyRadius|selectedLocation|recentLocations|priceFilterCities)'$|^NEARBY_MODE_KEY$|^OFFLINE_QUEUE_KEY$/.test(k));
  const ssWrites = [...CUR_APP.matchAll(/sessionStorage\.setItem\(\s*([^,]+),/g)].map(m => m[1].trim());
  const idb = /indexedDB\.open\(/.test(CUR_APP);
  // BC-23D: the only dynamic-key write (`k`) is the re-key loop, which must be guarded by PC_KEY_RE.
  const dyn = priceLike.filter(k => k === 'k');
  const rekey = fnSrc(CUR_APP, '_protectedRevokeCaches');
  const dynGuarded = dyn.length <= 1 && (dyn.length === 0 || (/PC_KEY_RE\.test\(k\)/.test(rekey) && /localStorage\.setItem\(k,/.test(rekey)));
  const ok = priceLike.filter(k => k !== 'k').length === 1 && priceLike.includes('_pcKey(barcode)') && dynGuarded &&
    ssWrites.every(k => k === "'adminUnlocked'") && !idb;
  return { ok, detail: `localStorage price keys=${JSON.stringify(priceLike)} sessionStorage=${JSON.stringify(ssWrites)} idb=${idb}` };
});

// ═════════════════════ BC-23G — Negative controls (detectors must fire on defective variants) ═════════════════════
await R.t('BC-23G.1', 'NEG: 3.2.7 unscoped cache helpers (_pcGet/_pcSet/_pcLoadLS/_pdCacheGet/_pdCacheSet) → personal + family leaks DETECTED', async () => {
  const mk = o => loadClient({ ...o, fromBase: ['_pcGet', '_pcSet', '_pcLoadLS', '_pdCacheGet', '_pdCacheSet'] });
  const p = await personalLeak(mk);
  const f = await familyLeak(mk);
  return { ok: p.leaks.length > 0 && f.leaks.length > 0, detail: `personal=${JSON.stringify(p.leaks)} family=${JSON.stringify(f.leaks)}` };
});
await R.t('BC-23G.2', 'NEG: deliberately contaminated synthetic cache (alice rows stored under bob scope) → detector FIRES', async () => {
  fresh();
  const c = loadClient({ auth: session(TOKEN.bob, UID.bob), groupId: GROUP_B, fetchImpl: bridge([]) });
  const contaminated = { prices: [{ displayPrice: ALICE_OV, override: { overridePrice: ALICE_OV } }, { storeName: GA, price: 21.5 }],
                         ts: Date.now(), scope: c.fns._pcScope(), issuedAt: Date.now() };
  c.ctx._priceCache[BC_OFFICIAL] = contaminated;
  const served = await c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  return { ok: aliceIn(served) && hasTxt(served, GA), detail: 'contamination visible to detector (cache cannot self-heal a mis-keyed entry; isolation relies on keying, which BC-23A/B verify)' };
});
await R.t('BC-23G.3', 'NEG: scope check defeated (constant scope) → delayed previous-session response DETECTED in new session', async () => {
  const mk = o => loadClient({ ...o, ctxOver: { protectedCacheScope: () => 'constant', invalidateProtectedScope: () => {} } });
  const leaks = [];
  for (const [label, to] of STALE_CASES) {
    const r = await staleLeak(mk, { which: 'pc', from: A_SESS, to, barcode: BC_OFFICIAL, marker: aliceIn });
    if (r.leaks.length) leaks.push(label);
  }
  const bl = (await basketStaleLeak(() => 'constant')).filter(x => x.leaked).length;
  return { ok: leaks.length === STALE_CASES.length && bl === STALE_CASES.length * 2, detail: `pcLeaks=${leaks.join(',')} basketLeaks=${bl}` };
});
await R.t('BC-23G.4', 'NEG: newest-wins guard absent (3.2.7 _pcSet) → delayed degraded response DETECTED replacing newer authorized result', async () => {
  fresh();
  let n = 0, release;
  const held = new Promise(r => { release = r; });
  const around = async (entry, run) => {
    if (++n === 1) { state.oauthMode = 'fail400'; __resetAdminTokenForTests(); const r = await run(); state.oauthMode = 'ok'; __resetAdminTokenForTests(); entry.k = 1; return r; }
    return run();
  };
  const c = loadClient({ auth: session(TOKEN.alice, UID.alice), fetchImpl: bridge([], { around, gate: async e => { if (e.k === 1) await held; } }),
                         fromBase: ['_pcSet'] });
  const p1 = c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  await sleep(5);
  await c.fns._fetchPricesForBarcode(BC_OFFICIAL);
  release(); await p1;
  const cached = c.ctx._priceCache[BC_OFFICIAL];
  return { ok: !!cached && !aliceIn(cached), detail: 'older degraded result overwrote newer authorized entry in the defective variant' };
});
await R.t('BC-23G.5', 'NEG: sw.js with the /api/ exclusion removed → protected API response cached and REPLAYED (DETECTED)', async () => {
  const defective = SW_SRC.replace(/^\s*\/\\\/api\\\/\/,\s*$/m, '');
  if (defective === SW_SRC) return { ok: false, detail: 'mutation did not apply' };
  const r = await swLeak(defective);
  return { ok: r.leaked && r.apiPuts.length > 0, detail: `apiPuts=${r.apiPuts.length}` };
});
await R.t('BC-23G.6', 'NEG: handler wrapper dropping Cache-Control/Vary → header matrix FAILS every protected row (DETECTED)', async () => {
  const strip = h => async (req, res) => {
    const orig = res.setHeader;
    res.setHeader = (k, v) => (/^(cache-control|vary)$/i.test(k) ? res : orig(k, v));
    return h(req, res);
  };
  const m = await headerMatrix(strip(prices), strip(basket));
  return { ok: m.rows.length === 21 && m.rows.every(r => !r.ok), detail: `${m.rows.filter(r => !r.ok).length}/${m.rows.length} flagged` };
});

// ═════════════════════ BC-20N — negative control for BC-20 ═════════════════════
// Same baseline (b9b437d) client calls as BC-20, against a STRICT server variant that
// answers 401 whenever a protected scope arrives without an Authorization header
// (the contract option B rejected). The BC-20 predicate must FAIL there and PASS
// against the real server, proving the BC-20 harness detects the strict-401 regression.
function strictBridge(log) {
  const real = bridge(log);
  return async (url, init = {}) => {
    const u = new URL(String(url), 'http://app.local');
    const hasAuth = Object.keys(init.headers || {}).some(k => k.toLowerCase() === 'authorization');
    const body = init.body ? JSON.parse(init.body) : {};
    const scoped = u.searchParams.has('userId') || u.searchParams.has('groupId') || !!body.groupId;
    if (scoped && !hasAuth) {
      log.push({ url: String(url), headers: {}, body: init.body, status: 401 });
      return { ok: false, status: 401, json: async () => ({ error: 'auth_required' }) };
    }
    return real(url, init);
  };
}
async function bc20Predicate(mkFetch) {
  fresh();
  const log = [];
  const fetch = mkFetch(log);
  const common = { fetch, navigator: { onLine: true }, myId: UID.alice, groupId: GROUP_A, console: { warn() {}, log() {} } };
  const fp = load(fnSrc(BASE_APP, '_fetchPricesForBarcode'), '_fetchPricesForBarcode', {
    ...common, window: {}, _pcGet: () => null, _pcSet: () => {}, _priceCache: {}, _pcLoadLS: () => null,
    _hasLoc: () => false, _locLat: () => 0, _locLng: () => 0, _nearbyRadius: 10 });
  const r1 = await fp(BC_OFFICIAL);
  const r1m = await fp(BC_MANUAL);
  const pdf = load(fnSrc(BASE_APP, '_pdFetchPrices'), '_pdFetchPrices', {
    ...common, ...pdBase, _pdCacheGet: () => null, _pdCacheSet: () => {}, _pdMode: 'all', _selectedLocation: null,
    _selectedCities: [], _radiusExplicitlySet: false, _nearbyRadius: 10, _pdName: 'Milk' });
  const r2 = await pdf(BC_OFFICIAL);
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
  // Identical predicate to BC-20 (sec-auth-bc-compat.test.mjs).
  const sentScope = log.filter(x => /userId=|groupId=/.test(x.url) || (x.body && x.body.includes('groupId')));
  const noAuthSent = log.every(x => !('authorization' in x.headers));
  const ok =
    r1 && !r1.fromCache && r1.prices.length === 2 && r1.prices.every(p => p.override === null) &&
    r1m && Array.isArray(r1m.prices) && r1m.prices.length === 0 &&
    r2 && r2.prices.length === 2 &&
    rendered && rendered.data.results.length === 2 && rendered.data.results[0].total === 13 &&
    !nodes['bc-body'].innerHTML.includes('לא ניתן לטעון') &&
    log.length === 4 && log.every(x => x.status === 200) && sentScope.length === 4 && noAuthSent &&
    protectedDataReads().length === 0 && membershipReads().length === 0 && state.writes.length === 0 && unauthProtectedAttempts().length === 0;
  return { ok, statuses: log.map(x => x.status).join(','), chip: r1?.prices?.length ?? null, pd: r2?.prices?.length ?? null,
           basketErr: nodes['bc-body'].innerHTML.includes('לא ניתן לטעון') };
}
await R.t('BC-20N', 'NEG: baseline 3.2.7 client vs STRICT-401 server variant → BC-20 predicate FAILS (regression detected); vs real server PASSES', async () => {
  const strict = await bc20Predicate(strictBridge);
  const real   = await bc20Predicate(log => bridge(log));
  return { ok: !strict.ok && real.ok === true,
           detail: `strict: ok=${strict.ok} statuses=${strict.statuses} chip=${strict.chip} pd=${strict.pd} basketError=${strict.basketErr} | real: ok=${real.ok} statuses=${real.statuses}` };
});

// ═════════════════════ BC-21B — bounded request counts (auth retries vs public name-search fallback) ═════════════════════
function classify(log) {
  const protectedReqs = log.filter(x => /userId=|groupId=/.test(x.url) || (x.body && x.body.includes('"groupId"')));
  const authRetries   = Math.max(0, protectedReqs.length - 1);
  const publicBarcode = log.filter(x => /[?&]barcode=/.test(x.url) && !/userId=|groupId=/.test(x.url));
  const nameSearch    = log.filter(x => /[?&]q=/.test(x.url));
  const publicBasket  = log.filter(x => x.url === '/api/basket-compare' && !(x.body || '').includes('"groupId"'));
  return { total: log.length, protected: protectedReqs.length, authRetries, publicFallback: publicBarcode.length + publicBasket.length,
           nameSearch: nameSearch.length, nameSearchClean: nameSearch.every(x => !/userId=|groupId=/.test(x.url) && !('authorization' in x.headers)) };
}
await R.t('BC-21B', 'explicit finite request counts per scenario; auth retries (≤1) distinguished from the public name-search fallback', async () => {
  const scen = [
    // [label, auth, groupId, barcode, fn, expected {total, protected, authRetries, publicFallback, nameSearch}]
    ['pd member OK',            session(TOKEN.alice, UID.alice), GROUP_A, BC_OFFICIAL, 'pd', [1, 1, 0, 0, 0]],
    ['pd backend down',         session(TOKEN.alice, UID.alice), GROUP_A, BC_OFFICIAL, 'pd', [1, 1, 0, 0, 0], { oauthMode: 'fail400' }],
    ['pd signed out',           SIGNED_OUT,                      GROUP_A, BC_OFFICIAL, 'pd', [1, 0, 0, 1, 0]],
    ['pd signed out, empty',    SIGNED_OUT,                      GROUP_A, BC_MANUAL,   'pd', [2, 0, 0, 1, 1]],
    ['pd 403 non-member',       session(TOKEN.alice, UID.alice), GROUP_B, BC_MANUAL,   'pd', [3, 1, 0, 1, 1]],
    ['pd 403, official exists', session(TOKEN.alice, UID.alice), GROUP_B, BC_OFFICIAL, 'pd', [2, 1, 0, 1, 0]],
    ['pd persistent 401',       session(TOKEN.expired, UID.alice), GROUP_A, BC_OFFICIAL, 'pd', [3, 2, 1, 1, 0]],
    ['pd persistent 401, empty',session(TOKEN.expired, UID.alice), GROUP_A, BC_MANUAL,   'pd', [4, 2, 1, 1, 1]],
    ['chip persistent 401',     session(TOKEN.expired, UID.alice), GROUP_A, BC_MANUAL,   'pc', [3, 2, 1, 1, 0]],
    ['chip 403 non-member',     session(TOKEN.alice, UID.alice), GROUP_B, BC_MANUAL,   'pc', [2, 1, 0, 1, 0]],
    ['chip member OK',          session(TOKEN.alice, UID.alice), GROUP_A, BC_MANUAL,   'pc', [1, 1, 0, 0, 0]],
    ['basket persistent 401',   session(TOKEN.expired, UID.alice), GROUP_A, null,      'bc', [3, 2, 1, 1, 0]],
    ['basket 403 non-member',   session(TOKEN.alice, UID.alice), GROUP_B, null,        'bc', [2, 1, 0, 1, 0]],
  ];
  const bad = [], seen = [];
  for (const [label, auth, groupId, bc, fn, exp, opts] of scen) {
    fresh(opts);
    const log = [];
    if (fn === 'bc') {
      const b = loadBasket(CUR_APP, { auth, groupId, fetchImpl: bridge(log) });
      await b.win.openBasketCompare();
    } else {
      const c = loadClient({ auth, groupId, fetchImpl: bridge(log) });
      await (fn === 'pd' ? c.fns._pdFetchPrices(bc) : c.fns._fetchPricesForBarcode(bc));
    }
    const k = classify(log);
    const got = [k.total, k.protected, k.authRetries, k.publicFallback, k.nameSearch];
    seen.push(`${label}=${got.join('/')}`);
    if (got.join() !== exp.join() || !k.nameSearchClean || k.total > 4 || k.authRetries > 1) bad.push({ label, exp: exp.join('/'), got: got.join('/') });
  }
  return { ok: bad.length === 0, detail: bad.length ? JSON.stringify(bad) : seen.join('; ') };
});

// ── Detector self-tests (RG-04 test-evidence gap): whole-value matching, never substrings ──
await R.t('BC-23T.1', 'detector ignores timestamp/number collisions that broke the old substring check ("…:58.512Z" ⊃ "8.5", "…:56.251Z" ⊃ "6.25", 18.5, epoch ms)', async () => {
  const clean = [
    [JSON.stringify({ cachedAt: '2026-11-30T14:41:58.512Z', expiresAt: '2026-11-30T15:11:58.512Z', ts: 1796049682518 }), ALICE_OV],
    [JSON.stringify({ cachedAt: '2026-11-30T14:41:08.500Z', at: '2026-11-30T14:41:08.5+02:00' }), ALICE_OV],
    [{ source: 'firebase_cache', lastUpdated: '2026-11-30T14:41:56.251Z', prices: [{ price: 16.25 }, { price: 18.5 }] }, 6.25],
    [`pc_x\n${JSON.stringify({ prices: [{ displayPrice: 28.5 }], ts: 1764518.5 })}`, ALICE_OV],
  ];
  const fired = clean.filter(([x, v]) => holdsValue(x, v));
  return { ok: fired.length === 0 && clean.every(([x, v]) => JSON.stringify(x).includes(String(v))), detail: `false positives=${fired.length}/${clean.length} (old substring check would fire on all ${clean.length})` };
});
await R.t('BC-23T.2', 'NEG: detector still fires on real protected values — number field, nested override, JSON-in-localStorage, formatted label', async () => {
  const dirty = [
    [{ prices: [{ displayPrice: ALICE_OV }] }, ALICE_OV], [{ results: [{ override: { overridePrice: 6.25 } }] }, 6.25],
    [`pc_1\n${JSON.stringify({ prices: [{ override: { overridePrice: ALICE_OV } }], ts: Date.now(), cachedAt: new Date().toISOString() })}`, ALICE_OV],
    [{ label: '₪8.50 (מחיר אישי)' }, ALICE_OV], [JSON.stringify([{ v: JSON.stringify({ price: 6.25 }) }]), 6.25],
  ];
  const missed = dirty.filter(([x, v]) => !holdsValue(x, v));
  return { ok: missed.length === 0, detail: `detected=${dirty.length - missed.length}/${dirty.length}` };
});
await R.t('BC-23T.3', 'NEG: an intentionally CONTAMINATED real client cache (alice override persisted after revocation) fails the BC-23D.3 purge predicate', async () => {
  fresh();
  const c = loadClient({ auth: { currentUser: { uid: UID.alice, getIdToken: async () => TOKEN.alice } }, groupId: GROUP_A, fetchImpl: bridge([]) });
  const cleanBefore = !holdsValue(c.lsDump(), ALICE_OV);
  c.ctx.localStorage.setItem('pc_' + BC_OTHER, JSON.stringify({ prices: [{ displayPrice: ALICE_OV, override: { overridePrice: ALICE_OV } }], ts: Date.now(), cachedAt: new Date().toISOString() }));
  const purgePredicate = !c.lsDump().includes(GA) && !holdsValue(c.lsDump(), ALICE_OV);   // identical to BC-23D.3's final check
  return { ok: cleanBefore && purgePredicate === false, detail: `cleanBefore=${cleanBefore} predicateOnContaminated=${purgePredicate}` };
});
await R.t('BC-23T.4', 'NEG: an intentionally CONTAMINATED Search-LKG record (override 6.25 stored) fails the BC-23C.5 predicate; a clean record with a colliding timestamp passes', async () => {
  const bad = JSON.stringify([{ products: [{ barcode: BC_OFF, price: 7.9, override: { overridePrice: 6.25 } }], storedAt: '2026-11-30T14:41:56.251Z' }]);
  const good = JSON.stringify([{ products: [{ barcode: BC_OFF, price: 7.9 }], storedAt: '2026-11-30T14:41:56.251Z' }]);
  const pred = lkg => !holdsValue(lkg, 6.25) && !lkg.includes('PRIVATE') && !lkg.includes(UID.alice) && !lkg.includes('override');   // BC-23C.5's LKG checks
  return { ok: pred(bad) === false && pred(good) === true, detail: `contaminated→${pred(bad)} clean+collidingTimestamp→${pred(good)}` };
});

// Secret hygiene over everything this suite logged.
await R.t('BC-23-H', 'no ID token or admin access token in any captured log line', async () => {
  const all = captured.join('\n');
  return Object.values(TOKEN).every(t => !all.includes(t)) && !all.includes(state.adminToken);
});

R.finish();
