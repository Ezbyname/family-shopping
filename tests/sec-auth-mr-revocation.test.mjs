// tests/sec-auth-mr-revocation.test.mjs — PROD-AUTH-002-FIX BC-23D membership revocation (MR-01 … MR-19).
//
// Runs the REAL app.js revocation path, extracted from the working tree:
//   attachGroupListeners (members listener + cancel callback), _mbOnMembersEvent,
//   _mbBindLifecycle / _mbLifecycle, _membershipRevoked, _protectedRevokeCaches,
//   _protectedUiRevoke, _pcCleanupLegacy, System-1 cache + _fetchPricesForBarcode,
//   price-sheet cache + _pdFetchPrices + _pdRefreshPrices, price chips
//   (loadItemPricesInBackground), basket compare (_basketCompareFetch, _bcMembership,
//   window.openBasketCompare)
// against the REAL /api/prices and /api/basket-compare handlers via an in-process
// bridge over the synthetic, rule-enforcing RTDB of tests/_sec-harness.mjs.
//
// Firebase client listener events (members snapshots, PERMISSION_DENIED
// cancellations, .info/connected) and the DOM are simulated; nothing touches a real
// Firebase project. "Membership removal" = deleting groups/{gid}/members/{uid} in the
// synthetic DB (what the server-side membership check reads).
//
// MR-19 runs the same detectors with the revocation invalidation disabled INSIDE
// THIS HARNESS (product code untouched) and requires them to detect stale data.
import './_freshness-globals.mjs';
import { readFileSync } from 'node:fs';
import { reset, state, call, TOKEN, UID, GROUP_A, GROUP_B, BC_OFFICIAL, BC_OTHER, BC_MANUAL,
         baseDb, makeRunner, syntheticVerifier, membershipReads, unauthProtectedAttempts, protectedDataReads,
         captured } from './_sec-harness.mjs';
import { __resetAdminTokenForTests } from '../api/_firebase.js';
import { __setIdTokenVerifierForTests } from '../api/_auth.js';
import prices, { _resetStoreCache } from '../api/prices.js';
import basket from '../api/basket-compare.js';
import * as apiAuth from '../js/api-auth.js';
import * as pdCur from '../js/pd-location.js';

const R = makeRunner('Suite MR — BC-23D membership revocation');
const fresh = (opts) => { reset(opts); __resetAdminTokenForTests(); _resetStoreCache(); __setIdTokenVerifierForTests(syntheticVerifier); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hasTxt = (x, t) => JSON.stringify(x ?? null).includes(t);
const GA = 'Corner Shop';
const gaIn = x => hasTxt(x, GA) || hasTxt(x, 'Corner_Shop');
const ALICE_OV = 8.5;
const aliceOv = x => hasTxt(x, '"displayPrice":8.5');
const removeAlice = () => { delete state.db.groups[GROUP_A].members[UID.alice]; };
const restoreAlice = () => { state.db.groups[GROUP_A].members[UID.alice] = { name: 'Alice', id: UID.alice }; };

// ── Source extraction (same technique as sec-auth-bc-compat / bc23) ───────────
const CUR_APP = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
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

// ── Bridge: client fetch → REAL handler (answer computed at issue time; delivery may be held) ──
function bridge(log, { gate } = {}) {
  return async (url, init = {}) => {
    if (bridge.offline) throw new TypeError('Failed to fetch (synthetic offline)');
    const u = new URL(String(url), 'http://app.local');
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = v;
    const entry = { url: String(url), headers, body: init.body };
    log.push(entry);
    let r;
    if (bridge.fail5xx) r = { status: 503, body: { error: 'synthetic outage' } };
    else if (u.pathname === '/api/prices') {
      const query = {};
      for (const [k, v] of u.searchParams) query[k] = v;
      r = await call(prices, { query, headers });
    } else if (u.pathname === '/api/basket-compare') {
      r = await call(basket, { method: init.method || 'GET', headers, body: init.body ? JSON.parse(init.body) : undefined });
    } else throw new Error('bridge: unexpected ' + url);
    entry.status = r.status;
    entry.body200 = r.body;
    if (gate) await gate(entry);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
}
bridge.offline = false; bridge.fail5xx = false;
function holdFirst(pred = () => true) {
  let release, reachedRes, used = false;
  const hold = new Promise(r => { release = r; });
  const reached = new Promise(r => { reachedRes = r; });
  return { reached, release: () => release(),
           gate: async e => { if (used || !pred(e)) return; used = true; reachedRes(); await hold; } };
}
const session = (token, uid) => ({ currentUser: { uid, getIdToken: async () => token } });
const SIGNED_OUT = { currentUser: null };
function fakeLS(seed = {}) {
  const m = new Map(Object.entries(seed));
  return { _m: m, getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)),
           removeItem: k => m.delete(k), key: i => [...m.keys()][i] ?? null, get length() { return m.size; } };
}
const cls = () => { const s = new Set(); return { add: c => s.add(c), remove: c => s.delete(c), contains: c => s.has(c) }; };
function mkDom() {
  const els = new Map();
  const mk = (id, extra = {}) => { const e = { id, innerHTML: '', textContent: '', hidden: false, dataset: {}, style: {},
    classList: cls(), querySelector: () => null, ...extra }; els.set(id, e); return e; };
  const listeners = {};
  const document = {
    getElementById: id => els.get(id) || null,
    querySelectorAll: sel => (sel === '.price-chip-area[data-family="1"]'
      ? [...els.values()].filter(e => e.chip && e.dataset.family === '1') : []),
    contains: e => [...els.values()].includes(e),
    addEventListener: (t, f) => { (listeners[t] ||= []).push(f); },
    visibilityState: 'visible', body: { classList: cls() },
  };
  return { els, mk, document, listeners };
}

// ── The app under test ────────────────────────────────────────────────────────
const FNS = ['_pcKey', '_pcScope', '_pcScoped', '_pcUsable', '_pcStaleView', '_priceCachesPurge', '_pcIsProtected',
  '_protectedRevokeCaches', '_pcCleanupLegacy', '_membershipRevoked', '_protectedUiRevoke', '_mbOnMembersEvent',
  '_mbBindLifecycle', '_mbLifecycle', '_pcLoadLS', '_pcLoadRawLS', '_pcSaveLS', '_pcGet', '_pcSet', '_pcInvalidate',
  '_fetchPricesForBarcode', '_pdCacheKey', '_pdCacheGet', '_pdCacheSet', '_pdCacheInvalidate', '_pdFetchPrices',
  '_pdRefreshPrices', 'loadItemPricesInBackground', '_basketCompareFetch', '_bcMarkProtected', '_bcMembership',
  'attachGroupListeners'];
function mkApp({ auth = session(TOKEN.alice, UID.alice), groupId = GROUP_A, ls = fakeLS(), gate, override = {} } = {}) {
  apiAuth.membershipCheckpoint(auth, groupId);          // module gate starts 'unknown' for every scenario
  const log = [], dom = mkDom(), pending = new Set(), renders = [], bcRenders = [], fbListeners = [];
  for (const id of ['price-detail-overlay', 'pd-body', 'bc-overlay', 'bc-body', 'bc-sub', 'ip-preview-price-row']) dom.mk(id);
  const items = { i1: { name: 'Cheese', barcode: BC_MANUAL, qty: 1 }, i2: { name: 'Milk', barcode: BC_OFFICIAL, qty: 1 },
                  i3: { name: 'Bread', barcode: BC_OTHER, qty: 1 } };
  for (const id of Object.keys(items)) dom.mk('price-chip-' + id, { chip: true });
  const win = {};
  const ctx = {
    auth, groupId, myId: auth?.currentUser?.uid || '', db: { synthetic: true }, fetch: bridge(log, { gate }),
    localStorage: ls, navigator: { onLine: true }, window: win, document: dom.document, console: { warn() {}, log() {} },
    setTimeout: (f) => { const p = new Promise(r => setTimeout(async () => { try { await f(); } finally { r(); } }, 0));
                         pending.add(p); p.then(() => pending.delete(p)); return 1; },
    clearTimeout: () => {}, AbortSignal, AbortController,
    _priceCache: {}, _pdCache: {}, PRICE_CACHE_TTL: 30 * 60_000, PRICE_CACHE_LS_TTL: 6 * 3600_000, PD_CACHE_TTL: 30 * 60_000,
    PC_KEY_RE: /^pc_\d{4,20}$/,
    _hasLoc: () => false, _locLat: () => 0, _locLng: () => 0, _nearbyRadius: 10,
    _pdMode: 'all', _selectedLocation: null, _selectedCities: [], _radiusExplicitlySet: false, _pdName: 'Cheese',
    _pdBarcode: null, _pdPrices: [], _pdFromCache: false, _pdBlocked: null, _pdProtectedIncomplete: false,
    _renderPriceDetail: () => renders.push({ prices: JSON.parse(JSON.stringify(ctx._pdPrices)), incomplete: ctx._pdProtectedIncomplete }),
    _bcAllResults: [], _bcAbort: null, _bcFocusStore: null, _bcShownCount: 0,
    _renderBasketCompare: (data) => { ctx._bcAllResults = data.results || []; bcRenders.push(JSON.parse(JSON.stringify(data))); },
    _mbLifecycleBound: false, _chipBatchTimer: null, _updateListTotals: () => { ctx.totalsCalls++; }, totalsCalls: 0,
    items, isValidBarcode: b => /^\d{8,14}$/.test(b), formatQty: i => String(i.qty || 1), esc: s => String(s), CHAIN_META: {},
    // Firebase client SDK (simulated): onValue registrations are recorded; events are delivered by the test.
    ref: (_db, path) => path,
    onValue: (path, cb, errCb) => { const l = { path, cb, errCb, active: true }; fbListeners.push(l); return () => { l.active = false; }; },
    detachGroupListeners: () => { for (const u of ctx._groupListeners.splice(0)) u(); },
    _groupListeners: [], members: {}, prices: {}, favorites: {}, myGroups: {}, curTab: 'all',
    renderList() {}, renderPrices() {}, updateCounts() {}, renderAvatars() {}, renderProfile() {}, updateHeaderAvatar() {},
    renderFavoritesPanel() {}, renderGroupDropdown() {}, startGroupNotifications() {}, _watchNotices: () => () => {},
    ...pdCur, pdCKFn: pdCur.pdCacheKey, ...apiAuth, ...override,
  };
  const code = [...FNS.map(n => fnSrc(CUR_APP, n)), winSrc(CUR_APP, 'openBasketCompare')].join('\n');
  const fns = load(code, `({ ${FNS.join(', ')} })`, ctx);
  const quiesce = async () => {
    let stable = 0, last = -1;
    while (stable < 4) {
      await Promise.all([...pending]); await sleep(3);
      if (log.length === last && pending.size === 0) stable++; else { stable = 0; last = log.length; }
    }
  };
  // Simulated Firebase events on the REAL listeners registered by attachGroupListeners / _mbBindLifecycle.
  const membersL = () => fbListeners.filter(l => l.active && /\/members$/.test(l.path));
  const fire = {
    members: (val) => membersL().forEach(l => l.cb({ val: () => val })),
    denied:  () => membersL().forEach(l => { l.active = false; l.errCb?.(Object.assign(new Error('permission_denied at /groups: Client doesn\'t have permission to access the desired data.'), { code: 'PERMISSION_DENIED' })); }),
    error:   (code = 'unavailable') => membersL().forEach(l => l.errCb?.(Object.assign(new Error('synthetic listener failure'), { code }))),
    connected: (v) => fbListeners.filter(l => l.active && l.path === '.info/connected').forEach(l => l.cb({ val: () => v })),
    visibility: (v) => { dom.document.visibilityState = v; (dom.listeners.visibilitychange || []).forEach(f => f()); },
  };
  const setSession = (a, g = ctx.groupId) => { ctx.auth = a; ctx.myId = a?.currentUser?.uid || ''; ctx.groupId = g; };
  const chip = id => dom.els.get('price-chip-' + id);
  const groupReqs = () => log.filter(x => /[?&]groupId=/.test(x.url) || (x.body || '').includes('"groupId"'));
  const lsDump = () => [...ls._m.values()].join('\n');
  return { ctx, fns, log, dom, renders, bcRenders, fbListeners, quiesce, fire, setSession, chip, groupReqs, lsDump, win };
}
/** Member session with family + personal data on screen and in caches; listeners + lifecycle bound. */
async function warm(app) {
  app.fns.attachGroupListeners();
  app.fns._mbBindLifecycle();
  app.fire.connected(true);
  app.fire.members({ [UID.alice]: { name: 'Alice' } });
  const m = await app.fns._fetchPricesForBarcode(BC_MANUAL);       // family (manual) — verifies membership
  await app.fns._fetchPricesForBarcode(BC_OFFICIAL);              // personal override
  await app.fns._fetchPricesForBarcode(BC_OTHER);                 // public
  app.ctx._pdBarcode = BC_MANUAL;
  const pd = await app.fns._pdFetchPrices(BC_MANUAL);
  app.ctx._pdPrices = pd.prices; app.ctx._pdProtectedIncomplete = !!pd.protectedIncomplete;
  app.dom.els.get('price-detail-overlay').classList.add('show');
  app.fns.loadItemPricesInBackground();
  await app.quiesce();
  return gaIn(m) && apiAuth.membershipVerified(app.ctx.auth, app.ctx.groupId) && gaIn(app.chip('i1').innerHTML) &&
         app.chip('i1').dataset.family === '1' && gaIn(app.ctx._pdPrices);
}
/** Everything a revoked user must no longer get from the client. */
function familyExposure(app) {
  const c = app.ctx, out = [];
  if (gaIn(app.fns._pcGet(BC_MANUAL))) out.push('pc memory/LS read');
  if (gaIn(app.fns._pdCacheGet(BC_MANUAL))) out.push('pd cache read');
  if (gaIn(Object.values(c._priceCache))) out.push('pc memory holds family');
  if (gaIn(Object.values(c._pdCache))) out.push('pd memory holds family');
  if (app.lsDump().includes(GA)) out.push('localStorage holds family');
  if (gaIn(c._pdPrices)) out.push('price sheet displays family');
  if (Object.keys(c.items).some(id => gaIn(app.chip(id).innerHTML))) out.push('chip displays family');
  return out;
}
const ev = (app, extra = '') => `groupReqs=${app.groupReqs().length} requests=${app.log.length} serverMembershipChecks=${membershipReads().length} state=${apiAuth.membershipState(app.ctx.auth, app.ctx.groupId)}${extra ? ' ' + extra : ''}`;
const clean = () => unauthProtectedAttempts().length === 0 && state.writes.length === 0;

// ═════════════════════ Detectors shared by MR tests and MR-19 ═════════════════════
async function scenarioListenerRemoval(override, kind) {
  fresh();
  const app = mkApp({ override });
  const sane = await warm(app);
  removeAlice();
  app.revokedAt = Date.now();
  if (kind === 'absent') app.fire.members({ bobUid0000000000000000000B: {} });   // snapshot without uid
  else app.fire.denied();                                                         // PERMISSION_DENIED cancel
  await app.quiesce();
  return { app, sane, exposure: familyExposure(app) };
}

// ═════════════════════ MR-01 … MR-18 ═════════════════════
await R.t('MR-01', 'membership removed, same group selected → members snapshot without uid revokes: caches + displayed family data gone, no reuse', async () => {
  fresh();
  const app = mkApp();
  const sane = await warm(app);
  const n0 = app.log.length;
  removeAlice();
  app.fire.members({ bobUid0000000000000000000B: {} });            // removal evidence (uid absent) — not yet a denial
  const stateAtEvidence = apiAuth.membershipState(app.ctx.auth, GROUP_A);
  const immediate = familyExposure(app);                           // synchronously after the event
  await app.quiesce();                                             // chip refill = the fresh authorized read → 403
  const after = app.log.slice(n0);
  const g = after.filter(x => /[?&]groupId=/.test(x.url));
  const r = await app.fns._fetchPricesForBarcode(BC_MANUAL);
  const ok = sane && stateAtEvidence === 'unknown' && immediate.length === 0 && familyExposure(app).length === 0 &&
    g.length === 1 && g[0].status === 403 && apiAuth.membershipState(app.ctx.auth, GROUP_A) === 'denied' &&
    !gaIn(r) && r.protectedIncomplete === true && app.ctx._pdProtectedIncomplete === true && clean();
  return { ok, detail: `sane=${sane} exposureAtEvidence=${JSON.stringify(immediate)} freshChecks=${g.map(x => x.status).join(',')} ${ev(app)}` };
});

await R.t('MR-02', 'members listener PERMISSION_DENIED → confirmed denial: purge, family scope not requested again, results flagged incomplete', async () => {
  const { app, sane, exposure } = await scenarioListenerRemoval({}, 'denied');
  const g0 = app.groupReqs().length;
  const r1 = await app.fns._fetchPricesForBarcode(BC_MANUAL);
  const r2 = await app.fns._pdFetchPrices(BC_MANUAL, true);
  const ok = sane && exposure.length === 0 && apiAuth.membershipState(app.ctx.auth, GROUP_A) === 'denied' &&
    app.groupReqs().length === g0 && !gaIn(r1) && !gaIn(r2) && r1.protectedIncomplete === true && r2.protectedIncomplete === true && clean();
  return { ok, detail: `sane=${sane} exposure=${JSON.stringify(exposure)} groupReqsAfterDenial=${app.groupReqs().length - g0} ${ev(app)}` };
});

await R.t('MR-03', 'price details OPEN when revoked → family rows removed from the sheet, public/personal rows kept, incomplete banner state', async () => {
  fresh();
  const app = mkApp();
  await warm(app);
  // Sheet shows a barcode with official + override rows plus (synthetic) family row mix to prove only family rows go.
  app.ctx._pdPrices = [...app.ctx._pdPrices, { source: 'official', displayPrice: 10, chainName: 'ChainOne' }];
  const before = app.renders.length;
  app.fire.denied();
  await app.quiesce();
  const last = app.renders[app.renders.length - 1];
  const ok = app.renders.length > before && !gaIn(last.prices) && last.incomplete === true &&
    last.prices.length === 1 && last.prices[0].chainName === 'ChainOne' && clean();
  return { ok, detail: `rendered=${app.renders.length - before} rowsLeft=${last?.prices?.length} incomplete=${last?.incomplete}` };
});

await R.t('MR-04', 'price chips DISPLAYED when revoked → family chip cleared (not kept), public + personal chips kept, refill requests no family scope', async () => {
  fresh();
  const app = mkApp();
  await warm(app);
  const i2Before = app.chip('i2').innerHTML, i3Before = app.chip('i3').innerHTML;
  const g0 = app.groupReqs().length;
  app.fire.denied();
  await app.quiesce();
  const ok = !gaIn(app.chip('i1').innerHTML) && app.chip('i1').dataset.family === '0' &&
    app.chip('i2').innerHTML.includes('8.50') && app.chip('i3').innerHTML.length > 0 && i2Before.length > 0 && i3Before.length > 0 &&
    app.groupReqs().length === g0 && clean();
  return { ok, detail: `i1="${app.chip('i1').innerHTML.slice(0, 20)}" i2kept=${app.chip('i2').innerHTML.includes('8.50')} groupReqsAfter=${app.groupReqs().length - g0}` };
});

await R.t('MR-05', 'basket comparison DISPLAYED when revoked → re-run publicly once (no groupId), family totals gone, protectedComplete:false', async () => {
  fresh();
  const app = mkApp();
  await warm(app);
  app.ctx.items = { i1: app.ctx.items.i1 };
  await app.win.openBasketCompare();
  const shownFamily = app.bcRenders.length === 1 && gaIn(app.bcRenders[0]) && app.bcRenders[0].protectedComplete === true;
  const n0 = app.log.length;
  app.fire.denied();
  await app.quiesce();
  const after = app.log.slice(n0).filter(x => x.url === '/api/basket-compare');
  const last = app.bcRenders[app.bcRenders.length - 1];
  const ok = shownFamily && after.length === 1 && !after[0].body.includes('groupId') && !('authorization' in after[0].headers) &&
    !gaIn(last) && last.protectedComplete === false && !gaIn(app.ctx._bcAllResults) && clean();
  return { ok, detail: `shownFamily=${shownFamily} basketReruns=${after.length} lastComplete=${last?.protectedComplete}` };
});

await R.t('MR-06', 'DELAYED authorized response (issued while member) arrives after revocation → dropped: not rendered, not cached', async () => {
  fresh();
  const h = holdFirst(e => /groupId=/.test(e.url) && e.status === 200);
  const app = mkApp({ gate: h.gate });
  app.fns.attachGroupListeners(); app.fns._mbBindLifecycle(); app.fire.connected(true);
  const p1 = app.fns._fetchPricesForBarcode(BC_MANUAL);
  await h.reached;                                    // server answered with family rows; delivery held
  removeAlice(); app.fire.denied();
  h.release();
  const r1 = await p1;
  app.ctx._pdBarcode = BC_MANUAL;
  await app.quiesce();
  const ok = r1 === null && familyExposure(app).length === 0 && clean();
  return { ok, detail: `delayedResult=${r1 === null ? 'dropped' : 'DELIVERED'} exposure=${JSON.stringify(familyExposure(app))}` };
});

await R.t('MR-07', 'protected MEMORY cache after revocation: family + personal entries purged, public entry kept and readable (re-keyed)', async () => {
  const { app, exposure } = await scenarioListenerRemoval({}, 'denied');
  const pub = app.fns._pcGet(BC_OTHER);
  const fam = app.fns._pcGet(BC_MANUAL);
  // Personal overrides remain the user's own: present only if RE-FETCHED after the revocation (new epoch).
  const ovEntries = Object.values(app.ctx._priceCache).filter(e => aliceOv(e));
  const ovRefetched = ovEntries.every(e => e.scope === apiAuth.protectedCacheScope(app.ctx.auth, app.ctx.groupId) && e.issuedAt >= app.revokedAt);
  const ok = exposure.length === 0 && !!pub && pub.prices.length === 1 && !gaIn(pub) && !gaIn(fam) &&
    (!fam || (fam.protectedIncomplete === true && fam.family === false)) && ovRefetched &&
    !Object.values(app.ctx._priceCache).some(e => e.family) && clean();
  return { ok, detail: `memoryKeys=${Object.keys(app.ctx._priceCache).join(',')} publicKept=${!!pub}` };
});

await R.t('MR-08', 'protected LOCALSTORAGE after revocation + reload: no family payload ever persisted, override purged, public kept, nothing rendered', async () => {
  fresh();
  const ls = fakeLS({ fsl_v2: '{"myName":"A"}', theme: 'dark', activeGroupId: GROUP_A });
  const app = mkApp({ ls });
  await warm(app);
  const persistedFamilyWhileMember = app.lsDump().includes(GA);
  app.fire.denied(); await app.quiesce();
  // Reload: memory gone, same localStorage, startup cleanup runs, gate starts 'unknown'.
  const app2 = mkApp({ ls });
  app2.fns._pcCleanupLegacy();
  const r = app2.fns._pcGet(BC_MANUAL);
  const lsFam = [...ls._m.entries()].filter(([k]) => /^pc_\d+$/.test(k)).map(([, v]) => JSON.parse(v)).filter(e => e.family);
  const ok = !persistedFamilyWhileMember && lsFam.length === 0 && !app2.lsDump().includes(GA) && !gaIn(r) &&
    ls.getItem('fsl_v2') === '{"myName":"A"}' && ls.getItem('theme') === 'dark' && ls.getItem('activeGroupId') === GROUP_A && clean();
  return { ok, detail: `familyPersistedWhileMember=${persistedFamilyWhileMember} lsKeys=${[...ls._m.keys()].join(',')}` };
});

await R.t('MR-09', 'network DISCONNECTED, membership unverifiable → family suppressed (cache + display), public prices served offline, flagged, 0 requests', async () => {
  fresh();
  const app = mkApp();
  await warm(app);
  const n0 = app.log.length;
  app.fire.connected(false);
  app.ctx.navigator.onLine = false; bridge.offline = true;
  try {
    await app.quiesce();
    const fam = await app.fns._fetchPricesForBarcode(BC_MANUAL);
    const pub = await app.fns._fetchPricesForBarcode(BC_OTHER);
    const pd  = await app.fns._pdFetchPrices(BC_MANUAL);
    const ok = !gaIn(fam) && fam.protectedIncomplete === true && fam.fromCache === true &&
      !!pub && pub.prices.length === 1 && pd === null && !gaIn(app.ctx._pdPrices) && app.ctx._pdProtectedIncomplete === true &&
      !gaIn(app.chip('i1').innerHTML) && app.log.length === n0 && apiAuth.membershipState(app.ctx.auth, GROUP_A) === 'unknown' && clean();
    return { ok, detail: `familyRowsOffline=${fam?.prices?.length} publicRowsOffline=${pub?.prices?.length} requestsWhileOffline=${app.log.length - n0}` };
  } finally { bridge.offline = false; }
});

await R.t('MR-10', 'RECONNECT while membership still revoked → exactly one fresh check (403) → denied again; nothing family shown', async () => {
  const { app } = await scenarioListenerRemoval({}, 'denied');
  app.fire.connected(false); app.fire.connected(true);            // checkpoint: denied → unknown (one attempt allowed)
  await app.quiesce();
  const g0 = app.groupReqs().length;
  const r = await app.fns._fetchPricesForBarcode(BC_MANUAL);
  const r2 = await app.fns._fetchPricesForBarcode(BC_MANUAL);
  const g = app.groupReqs().slice(g0);
  const ok = g.length === 1 && g[0].status === 403 && !gaIn(r) && !gaIn(r2) && r2.protectedIncomplete === true &&
    apiAuth.membershipState(app.ctx.auth, GROUP_A) === 'denied' && familyExposure(app).length === 0 && clean();
  return { ok, detail: `freshChecks=${g.length} status=${g.map(x => x.status).join(',')} ${ev(app)}` };
});

await R.t('MR-11', 'RECONNECT with valid membership → cached family NOT reused until a fresh authorized read re-verifies, then restored', async () => {
  fresh();
  const app = mkApp();
  await warm(app);
  const n0 = app.log.length;
  app.fire.connected(false); app.fire.connected(true);
  const notReusedBefore = app.fns._pcGet(BC_MANUAL) === null && app.fns._pdCacheGet(BC_MANUAL) === null;
  const chipStripped = !gaIn(app.chip('i1').innerHTML);
  await app.quiesce();                                              // refill pass = fresh authorized read
  const fresh1 = app.log.slice(n0).filter(x => /[?&]groupId=/.test(x.url) && x.url.includes(BC_MANUAL));
  const hit = await app.fns._fetchPricesForBarcode(BC_MANUAL);
  const ok = notReusedBefore && chipStripped && fresh1.length >= 1 && fresh1.every(x => x.status === 200) &&
    gaIn(app.chip('i1').innerHTML) && hit.fromCache === true && gaIn(hit) && apiAuth.membershipVerified(app.ctx.auth, GROUP_A) && clean();
  return { ok, detail: `cacheReusedBeforeReverify=${!notReusedBefore} freshFamilyReads=${fresh1.length} chipRestored=${gaIn(app.chip('i1').innerHTML)} ${ev(app)}` };
});

await R.t('MR-12', 'temporary listener error / 5xx / network failure / disconnect are NOT classified as removal (no denial, no purge of public data)', async () => {
  fresh();
  const app = mkApp();
  await warm(app);
  app.fire.error('unavailable');                                   // non-permission listener failure
  const s1 = apiAuth.membershipState(app.ctx.auth, GROUP_A);
  const pubKept1 = !!app.fns._pcGet(BC_OTHER);
  bridge.fail5xx = true;
  const r5 = await app.fns._fetchPricesForBarcode(BC_OFFICIAL + '');  // cache miss? override entry still cached → hit
  app.fns._pcInvalidate(BC_OTHER);
  const rf = await app.fns._fetchPricesForBarcode(BC_OTHER);
  bridge.fail5xx = false;
  const s2 = apiAuth.membershipState(app.ctx.auth, GROUP_A);
  bridge.offline = true;
  const rn = await app.fns._pdFetchPrices(BC_OTHER, true);
  bridge.offline = false;
  fresh({ oauthMode: 'fail400' });                                  // server cannot verify (backend unavailable)
  const ru = await app.fns._fetchPricesForBarcode('7290000000048');
  const s3 = apiAuth.membershipState(app.ctx.auth, GROUP_A);
  fresh();
  const r = await app.fns._fetchPricesForBarcode(BC_MANUAL);       // next fresh read still requests family scope
  const ok = s1 === 'unknown' && s2 === 'unknown' && s3 === 'unknown' && pubKept1 && !!r5 && rf === null && rn === null &&
    ru?.protectedIncomplete === true && gaIn(r) && /groupId=/.test(app.log[app.log.length - 1].url) &&
    apiAuth.membershipVerified(app.ctx.auth, GROUP_A) && clean();
  return { ok, detail: `states=${s1},${s2},${s3} familyRestoredByFreshRead=${gaIn(r)}` };
});

await R.t('MR-13', 'app RESUMES after membership removed while inactive (no events delivered) → displayed family stripped, one fresh read → 403', async () => {
  fresh();
  const app = mkApp();
  await warm(app);
  app.fire.visibility('hidden');
  removeAlice();                                                    // removal while inactive: no listener event
  const n0 = app.log.length;
  app.fire.visibility('visible');
  await app.quiesce();
  const after = app.log.slice(n0);
  const g = after.filter(x => /[?&]groupId=/.test(x.url));
  const ok = familyExposure(app).length === 0 && g.length >= 1 && g.every(x => x.status === 403) &&
    apiAuth.membershipState(app.ctx.auth, GROUP_A) === 'denied' && app.ctx._pdProtectedIncomplete === true &&
    after.length <= 6 && clean();
  return { ok, detail: `requestsOnResume=${after.length} familyChecks=${g.length} exposure=${JSON.stringify(familyExposure(app))}` };
});

await R.t('MR-14', 'legitimate membership RESTORED → after a checkpoint one fresh authorized read succeeds; family data returns', async () => {
  const { app } = await scenarioListenerRemoval({}, 'denied');
  restoreAlice();
  app.fns.attachGroupListeners();                                   // re-selection re-attaches (detaches the old ones)
  app.fire.members({ [UID.alice]: { name: 'Alice' } });             // listed → re-enables ONE check (not proof)
  const stateAfterListed = apiAuth.membershipState(app.ctx.auth, GROUP_A);
  const notShownYet = app.fns._pcGet(BC_MANUAL) === null;
  const r = await app.fns._fetchPricesForBarcode(BC_MANUAL);
  const ok = stateAfterListed === 'unknown' && notShownYet && gaIn(r) && r.protectedIncomplete === false &&
    apiAuth.membershipVerified(app.ctx.auth, GROUP_A) && clean();
  return { ok, detail: `stateAfterListed=${stateAfterListed} restored=${gaIn(r)} ${ev(app)}` };
});

await R.t('MR-15', 'group switch, logout and REPEATED invalidation stay safe (no leak, no throw, bounded, epochs monotonic)', async () => {
  fresh({ db: (() => { const d = baseDb(); d.groups[GROUP_B].members[UID.alice] = { name: 'Alice' }; return d; })() });
  const app = mkApp();
  await warm(app);
  removeAlice(); app.fire.denied(); await app.quiesce();
  const n0 = app.log.length;
  app.fns._membershipRevoked(); app.fns._membershipRevoked(); app.fns._membershipRevoked();
  await app.quiesce();
  const repeatedReqs = app.log.length - n0;
  app.setSession(app.ctx.auth, GROUP_B);                            // switch group (alice is member of B)
  const sB = apiAuth.membershipState(app.ctx.auth, GROUP_B);
  const rB = await app.fns._fetchPricesForBarcode(BC_MANUAL);
  app.setSession(app.ctx.auth, GROUP_A);                            // back to A: new key → one check → 403
  const rA = await app.fns._fetchPricesForBarcode(BC_MANUAL);
  const sA = apiAuth.membershipState(app.ctx.auth, GROUP_A);        // gate tracks the CURRENT key only
  app.setSession(SIGNED_OUT, GROUP_A);                              // logout
  const sOut = apiAuth.membershipState(app.ctx.auth, GROUP_A);
  const rOut = await app.fns._fetchPricesForBarcode(BC_MANUAL);
  const ok = repeatedReqs <= 3 && sB === 'unknown' && hasTxt(rB, 'Bob Shop') && !gaIn(rB) && !gaIn(rA) &&
    sA === 'denied' &&
    sOut === 'none' && !gaIn(rOut) && !hasTxt(rOut, 'Bob Shop') && rOut.protectedIncomplete === true && clean();
  return { ok, detail: `requestsFrom3xRevoke=${repeatedReqs} B=${hasTxt(rB, 'Bob Shop')} A=${gaIn(rA)} signedOut=${sOut}` };
});

await R.t('MR-16', 'public search, official prices and public cache keep working after revocation', async () => {
  const { app } = await scenarioListenerRemoval({}, 'denied');
  const search = await call(prices, { query: { q: 'milk' }, headers: {} });
  app.fns._pcInvalidate(BC_OTHER);
  const off = await app.fns._fetchPricesForBarcode(BC_OTHER);
  const offHit = await app.fns._fetchPricesForBarcode(BC_OTHER);
  const pd = await app.fns._pdFetchPrices(BC_OFFICIAL, true);
  const ok = search.status === 200 && (search.body.results || []).length > 0 && off.prices.length === 1 &&
    offHit.fromCache === true && pd.prices.length === 2 && !gaIn(pd) && clean();
  return { ok, detail: `search=${search.body.results?.length} official=${off.prices.length} cacheHit=${offHit.fromCache} pdRows=${pd.prices.length}` };
});

await R.t('MR-17', 'no duplicate listeners / leaks / unbounded loops: lifecycle bound once, members listener replaced on re-attach, bounded requests', async () => {
  fresh();
  const app = mkApp();
  await warm(app);
  app.fns._mbBindLifecycle(); app.fns._mbBindLifecycle(); app.fns._mbBindLifecycle();
  const connL = app.fbListeners.filter(l => l.path === '.info/connected').length;
  const visL = (app.dom.listeners.visibilitychange || []).length;
  app.fns.attachGroupListeners(); app.fns.attachGroupListeners();
  const activeMembers = app.fbListeners.filter(l => l.active && /\/members$/.test(l.path)).length;
  const membersWithCancel = app.fbListeners.filter(l => /\/members$/.test(l.path)).every(l => typeof l.errCb === 'function');
  const n0 = app.log.length;
  app.fire.denied();
  for (let i = 0; i < 10; i++) { app.fire.visibility('hidden'); app.fire.visibility('visible'); app.fire.connected(false); app.fire.connected(true); }
  await app.quiesce();
  const burst = app.log.length - n0;
  const ok = connL === 1 && visL === 1 && activeMembers === 1 && membersWithCancel && burst <= 12 && clean();
  return { ok, detail: `connectedListeners=${connL} visibilityListeners=${visL} activeMembersListeners=${activeMembers} requestsOver10Cycles=${burst}` };
});

await R.t('MR-18', 'legacy unscoped 3.2.7 records never render and are removed; ONLY app-owned pc_<digits> keys touched', async () => {
  fresh();
  const legacyFam = JSON.stringify({ prices: [{ source: 'manual', storeName: GA, price: 21.5 }], ts: Date.now() });
  const legacyOv  = JSON.stringify({ prices: [{ displayPrice: ALICE_OV, override: { overridePrice: ALICE_OV } }], ts: Date.now() });
  const ls = fakeLS({ ['pc_' + BC_MANUAL]: legacyFam, ['pc_' + BC_OFFICIAL]: legacyOv, pc_settings: 'keep-me', fsl_v2: '{"a":1}',
                      priceFilterCities: '[]', 'pc_12': 'short-not-barcode' });
  const app = mkApp({ ls });
  const before = [app.fns._pcGet(BC_MANUAL), app.fns._pcGet(BC_OFFICIAL)];
  const s1 = await app.fns._fetchPricesForBarcode(BC_MANUAL);      // with legacy present: not served
  app.fns._pcCleanupLegacy();
  const keys = [...ls._m.keys()].sort().join(',');
  const ok = before.every(x => x === null) && !s1.fromCache && !ls._m.has('pc_' + BC_OFFICIAL) &&
    ls.getItem('pc_settings') === 'keep-me' && ls.getItem('fsl_v2') === '{"a":1}' && ls.getItem('priceFilterCities') === '[]' &&
    ls.getItem('pc_12') === 'short-not-barcode' && !app.lsDump().includes('"overridePrice":8.5') && clean();
  return { ok, detail: `remainingKeys=${keys}` };
});

// ═════════════════════ MR-19 — negative control ═════════════════════
await R.t('MR-19', 'NEG: revocation invalidation disabled in the harness → MR detectors DETECT stale protected data', async () => {
  // Disable: listener evidence ignored, revocation is a no-op, and the gate always reports 'verified'.
  const off = { _mbOnMembersEvent: () => {}, _membershipRevoked: () => {}, membershipVerified: () => true,
                membershipState: () => 'verified', noteMembershipVerified() {}, noteMembershipDenied() {}, noteMembershipUnverified() {}, membershipCheckpoint() {} };
  // FNS overrides must win over extracted definitions → load extracted code then patch ctx-level names via a wrapper app.
  const results = {};
  for (const kind of ['absent', 'denied']) {
    fresh();
    const app = mkApp({ override: off });
    // Extracted function declarations shadow ctx; neuter the handler entry points on the instance.
    app.fns.attachGroupListeners();
    app.fns._mbBindLifecycle(); app.fire.connected(true);
    const m = await app.fns._fetchPricesForBarcode(BC_MANUAL);
    app.ctx._pdBarcode = BC_MANUAL;
    const pd = await app.fns._pdFetchPrices(BC_MANUAL);
    app.ctx._pdPrices = pd.prices;
    app.fns.loadItemPricesInBackground(); await app.quiesce();
    removeAlice();
    // Deliver the removal evidence to a DISABLED handler (what MR-01/02 deliver to the real one).
    if (kind === 'absent') off._mbOnMembersEvent({ members: {}, uid: UID.alice }, 'x'); else off._mbOnMembersEvent({ error: { code: 'PERMISSION_DENIED' } }, 'x');
    results[kind] = { sane: gaIn(m), exposure: familyExposure(app) };
  }
  // Pending-response detector with a disabled epoch (constant scope).
  fresh();
  const h = holdFirst(e => /groupId=/.test(e.url) && e.status === 200);
  const app = mkApp({ gate: h.gate, override: { ...off, protectedCacheScope: () => 'constant', invalidateProtectedScope() {} } });
  const p1 = app.fns._fetchPricesForBarcode(BC_MANUAL);
  await h.reached; removeAlice(); h.release();
  const r1 = await p1;
  const pendingLeak = gaIn(r1);
  // Offline detector with the gate disabled.
  fresh();
  const app2 = mkApp({ override: off });
  await app2.fns._fetchPricesForBarcode(BC_MANUAL);
  app2.ctx.navigator.onLine = false;
  const offline = await app2.fns._fetchPricesForBarcode(BC_MANUAL);
  const ok = Object.values(results).every(r => r.sane && r.exposure.length >= 4) && pendingLeak && gaIn(offline);
  return { ok, detail: `absent=${JSON.stringify(results.absent.exposure)} denied=${results.denied.exposure.length} pendingLeak=${pendingLeak} offlineLeak=${gaIn(offline)}` };
});

// Every rejected / unverified scenario: zero unauthorized protected reads, zero writes (cumulative check of last state).
await R.t('MR-H', 'no ID token / admin token in any captured log line; harness saw zero unauthenticated protected reads', async () => {
  const all = captured.join('\n');
  return Object.values(TOKEN).every(t => !all.includes(t)) && !all.includes(state.adminToken) && unauthProtectedAttempts().length === 0;
});

R.finish();
