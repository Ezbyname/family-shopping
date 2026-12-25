// tests/fs-cart-branch-nav-001.test.mjs
// FS-CART-BRANCH-NAV-001 — in the full-cart comparison only the top branch (hero)
// showed a navigation action; ranked cards had one only inside the collapsed
// "פירוט" breakdown, only with truthy lat/lng (no address fallback). In addition,
// every such button inlined JSON.stringify("…") strings into a double-quoted
// onclick attribute, which ends the attribute early and leaves a truncated handler.
//
// Fix: each hero/card registers ITS OWN branch target (branchNavTarget: coords,
// else specific address, else none) and the button carries only a key → _bcNav(key)
// → navigateToStoreDirect → existing Google Maps / Waze chooser.
//
// Runs the REAL _renderBasketCompare / _bcRenderCard / _bcShowMore / _bcNav from
// app.js and evaluates each rendered onclick exactly as an HTML parser would read
// the attribute (a double-quoted value ends at the next `"`).
//
// Negative control: APP_JS=<path to 7bc1730 app.js> (expected to fail).
import './_freshness-globals.mjs';
import { readFileSync } from 'fs';
import { execSync } from 'child_process';
import * as ui from '../js/store-ui.js';

const ROOT = new URL('..', import.meta.url);
const app  = readFileSync(process.env.APP_JS || new URL('../app.js', import.meta.url), 'utf8');
const BASE = execSync('git show 7bc1730:app.js', { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); fail++; }
}
function eq(a, b, m) { if (a !== b) throw new Error(`${m || 'eq'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
function ok(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function extract(src, re, label, suffix = '') {
  const start = src.search(re);
  if (start < 0) return null;
  let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1) + suffix;
  }
  throw new Error('unbalanced ' + label);
}
const fn    = (src, n) => extract(src, new RegExp(`function\\s+${n}\\s*\\(`), n);
const winFn = (src, n) => extract(src, new RegExp(`window\\.${n}\\s*=\\s*(async\\s+)?function\\s*\\(`), n, ';');

// ── Sandbox: real render code + spy on navigateToStoreDirect ────────────────
function sandbox(src = app) {
  const body = { innerHTML: '', querySelector: () => null, appendChild(c) { this.innerHTML += c.html; } };
  const document = {
    getElementById: id => (id === 'bc-body' ? body : null),
    createElement: () => { const t = { html: '' }; Object.defineProperty(t, 'innerHTML', { set(v) { t.html = v; } });
      Object.defineProperty(t, 'firstElementChild', { get() { return { html: t.html }; } }); return t; },
  };
  const navCalls = [];
  const win = {};
  const parts = [fn(src, '_bcNavButton'), winFn(src, '_bcNav'), fn(src, '_renderBasketCompare'), fn(src, '_bcRenderCard'), winFn(src, '_bcShowMore')]
    .filter(Boolean).join('\n');
  const s = new Function('document', 'window', 'ui', 'navCalls', `
    const { branchNavTarget, navDestination } = ui;
    const esc = ${fn(src, 'esc')};
    const _hasLoc = () => true, _nextRadius = () => 15;
    let _bcAllResults = [], _bcShownCount = 0, _bcNavTargets = {};
    const _BC_PAGE = 10;
    const navigateToStoreDirect = (lat, lng, address, name, city) => {
      navCalls.push({ lat, lng, address, name, city, dest: navDestination({ lat, lng, address, city, name }) });
    };
    ${parts}
    return { render: _renderBasketCompare, showMore: window._bcShowMore, nav: window._bcNav };`)(document, win, ui, navCalls);
  return { ...s, body, navCalls, win };
}

// HTML-spec reading of each element segment: hero, then bc-card-N.
function segments(html) {
  const out = {};
  const idx = [...html.matchAll(/id="bc-card-(\d+)"/g)].map(m => ({ key: 'c' + m[1], at: m.index }));
  const heroAt = html.indexOf('class="bc-hero"');
  if (heroAt >= 0) out.hero = html.slice(heroAt, idx[0]?.at ?? html.length);
  idx.forEach((m, i) => { out[m.key] = html.slice(m.at, idx[i + 1]?.at ?? html.length); });
  return out;
}
// onclick handlers of navigation buttons in a segment, read as a browser would.
function navHandlers(seg) {
  const res = [];
  for (const m of seg.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const label = m[2];
    if (!/נווט/.test(label) && !/navigateToStoreDirect|_bcNav/.test(m[1])) continue;
    const on = /\bonclick="([^"]*)"/.exec(m[1]);
    res.push({ label: label.trim(), code: on ? on[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&') : '' });
  }
  return res;
}
// Tap a navigation button: compile the attribute value like a browser would.
function tap(sb, handler) {
  let compiled;
  try { compiled = new Function('_bcNav', 'navigateToStoreDirect', handler.code); }
  catch (e) { throw new Error(`onclick does not compile (${e.message}): ${handler.code}`); }
  const before = sb.navCalls.length;
  compiled(sb.nav, () => { throw new Error('inline navigateToStoreDirect'); });
  ok(sb.navCalls.length === before + 1, 'tap opened navigation once');
  return sb.navCalls.at(-1);
}

// ── Fixtures ─────────────────────────────────────────────────────────────────
const item = (n, p) => ({ name: n, barcode: '729' + n.length, quantity: 1, totalPrice: p });
const mk = (o) => ({ chainId: '', storeId: '', availableItems: 3, totalItems: 3, missingItems: [], distanceKm: null,
  items: [item('חלב', 6), item('לחם', 8), item('ביצים', o.total - 14)], ...o });
const A = mk({ chainName: 'שופרסל', storeName: 'דיל אילת', city: 'אילת', address: 'הזגג 11', latitude: 29.5577, longitude: 34.9519, total: 100, distanceKm: 1.2 });
const B = mk({ chainName: 'רמי לוי', storeName: 'אילת', city: 'אילת', address: 'שדרות התמרים 37', latitude: 29.5612, longitude: 34.9405, total: 110, distanceKm: 2.4 });
const C = mk({ chainName: 'ויקטורי', storeName: 'עזריאלי', city: 'תל אביב-יפו', address: 'דרך מנחם בגין 132 "עזריאלי" (קומה 1) & שער #2', latitude: null, longitude: null, total: 120 });
const D = mk({ chainName: 'יוחננוף', storeName: 'יוחננוף', city: 'חיפה', address: 'כתובת לא זמינה', latitude: 0, longitude: 0, total: 130 });
const E = mk({ chainName: 'אושר עד', storeName: 'באר שבע', city: 'באר שבע', address: 'חברון 4', latitude: 31.2501, longitude: 34.7915, total: 70,
  availableItems: 2, missingItems: [{ name: 'ביצים', barcode: '7291' }], items: [item('חלב', 6), item('לחם', 8)] });
const data = (results, best) => ({ results, bestFullBasket: best, summary: { maxSavings: 30 } });
const FULL = () => data([A, B, C, D, E].map(o => structuredClone(o)), structuredClone(A));

// ══ Pure helper ══════════════════════════════════════════════════════════════
console.log('\nFS-CART-BRANCH-NAV-001 — branchNavTarget');

await test('helper: coords → own coords; address-only → own address; insufficient → null', () => {
  ok(typeof ui.branchNavTarget === 'function', 'branchNavTarget exported');
  const a = ui.branchNavTarget(A); eq(a.lat, 29.5577); eq(a.lng, 34.9519);
  const c = ui.branchNavTarget(C); eq(c.lat, null); eq(c.address, C.address); eq(c.city, 'תל אביב-יפו');
  eq(ui.branchNavTarget(D), null, 'placeholder address + 0/0 coords');
  eq(ui.branchNavTarget({ chainName: 'שופרסל', city: 'אילת' }), null, 'city alone');
  eq(ui.branchNavTarget({ chainName: 'שופרסל', city: 'אילת', address: 'אילת' }), null, 'address == city');
  eq(ui.branchNavTarget({ chainName: 'שופרסל', storeName: 'דיל', address: 'שופרסל' }), null, 'chain name as address');
  eq(ui.branchNavTarget({ chainName: 'שופרסל', city: 'אילת', latitude: 29.55, longitude: 34.95, approximateLocation: true }), null, 'approximate coords, no address');
  eq(ui.branchNavTarget({ latitude: 29.55, longitude: 34.95, approximateLocation: true, address: 'הזגג 11', city: 'אילת' }).lat, null, 'approximate → address fallback');
  eq(ui.branchNavTarget({ latitude: 40.7, longitude: -74, address: '', city: 'אילת' }), null, 'out-of-Israel coords');
  eq(ui.branchNavTarget(null), null);
});

// ══ Rendered sheet ═══════════════════════════════════════════════════════════
console.log('\nFS-CART-BRANCH-NAV-001 — full-cart comparison rendering');
const sb = sandbox(); sb.render(FULL(), []);
const seg = segments(sb.body.innerHTML);
// full = [A,B,C,D] → c0..c3 ; partial E → c4
const one = key => { const h = navHandlers(seg[key] || ''); return h; };

await test('1. Branch A card navigates to A\'s own coordinates', () => {
  const h = one('c0'); eq(h.length, 1, 'one nav action on card A');
  const call = tap(sb, h[0]);
  eq(call.dest.kind, 'coords'); eq(call.dest.lat, 29.5577); eq(call.dest.lng, 34.9519);
  ok(ui.googleMapsUrl(call.dest).includes('destination=29.5577,34.9519'));
  ok(ui.wazeUrl(call.dest).includes('ll=29.5577,34.9519'));
});

await test('2+3. Branch B card navigates to B\'s own (different) coordinates', () => {
  const h = one('c1'); eq(h.length, 1, 'one nav action on card B');
  const b = tap(sb, h[0]); eq(b.dest.kind, 'coords'); eq(b.dest.lat, 29.5612); eq(b.dest.lng, 34.9405);
  const a = tap(sb, one('c0')[0]);
  ok(ui.googleMapsUrl(a.dest) !== ui.googleMapsUrl(b.dest), 'A and B targets differ');
});

await test('4. Branch C (no coords) navigates by ITS OWN full address', () => {
  const h = one('c2'); eq(h.length, 1, 'one nav action on card C');
  const c = tap(sb, h[0]);
  eq(c.dest.kind, 'address');
  eq(c.dest.query, `${C.address}, תל אביב-יפו, ישראל`);
});

await test('5. Branch D (placeholder address, 0/0 coords) has NO active navigation action', () => {
  eq(one('c3').length, 0, 'nav buttons on card D');
  ok(seg.c3.includes('יוחננוף') && seg.c3.includes('₪130.00'), 'card D itself still rendered');
});

await test('6. no branch uses another branch\'s data (every target equals its own branch)', () => {
  const own = { c0: A, c1: B, c2: C, c4: E };
  for (const [k, br] of Object.entries(own)) {
    const call = tap(sb, one(k)[0]);
    const exp = ui.navDestination({ ...ui.branchNavTarget(br) });
    eq(JSON.stringify(call.dest), JSON.stringify(exp), k);
    eq(call.city, br.city, k + ' city');
  }
  const urls = Object.keys(own).map(k => ui.googleMapsUrl(tap(sb, one(k)[0]).dest));
  eq(new Set(urls).size, urls.length, 'all targets distinct');
});

await test('6b. partial-basket card (E) gets its own navigation too', () => {
  const e = tap(sb, one('c4')[0]); eq(e.dest.lat, 31.2501); eq(e.dest.lng, 34.7915);
});

await test('7. first branch is not special: hero without location → no hero nav, other cards still navigable', () => {
  const s2 = sandbox(); s2.render(data([D, A, B].map(o => structuredClone(o)), structuredClone(D)), []);
  const g = segments(s2.body.innerHTML);
  eq(navHandlers(g.hero).length, 0, 'no misleading hero nav for D');
  eq(navHandlers(g.c0).length, 0, 'card D (rank 1) none');
  eq(tap(s2, navHandlers(g.c1)[0]).dest.lat, A.latitude, 'rank 2 → A');
  eq(tap(s2, navHandlers(g.c2)[0]).dest.lat, B.latitude, 'rank 3 → B');
});

await test('7b. cards loaded via "הצג עוד" (show more) get their own navigation', () => {
  const many = Array.from({ length: 12 }, (_, i) => mk({ chainName: 'רשת ' + i, storeName: 'סניף ' + i, city: 'אילת', address: `הרצל ${i + 1}`,
    latitude: 29.50 + i / 1000, longitude: 34.90, total: 50 + i }));
  const s3 = sandbox(); s3.render(data(many, many[0]), []);
  s3.showMore();
  const g = segments(s3.body.innerHTML);
  eq(Object.keys(g).filter(k => k.startsWith('c')).length, 12, 'all 12 cards rendered');
  eq(tap(s3, navHandlers(g.c11)[0]).dest.lat, 29.511, 'card 12 → its own coords');
  eq(tap(s3, navHandlers(g.c3)[0]).dest.lat, 29.503, 'card 4 → its own coords');
});

await test('11. existing first-branch (hero) navigation works and targets the cheapest branch', () => {
  const h = navHandlers(seg.hero); eq(h.length, 1, 'hero nav present'); eq(h[0].label, '🗺 נווט');
  const call = tap(sb, h[0]);
  eq(call.dest.lat, A.latitude); eq(call.dest.lng, A.longitude);
  eq(call.name, 'שופרסל — דיל אילת', 'hero name line preserved');
});

await test('12. Hebrew / spaces / quotes / punctuation are safely encoded', () => {
  const html = sb.body.innerHTML;
  for (const m of html.matchAll(/<button\b([^>]*)>/g)) {
    const on = /\bonclick="([^"]*)"/.exec(m[1]);
    if (on && /_bcNav/.test(on[1])) ok(/^_bcNav\('(hero|c\d+)'\)$/.test(on[1]), 'onclick carries only a key: ' + on[1]);
  }
  const c = tap(sb, one('c2')[0]);
  const g = ui.googleMapsUrl(c.dest), w = ui.wazeUrl(c.dest);
  // encodeURIComponent keeps ( ) — legal in URLs; everything that could break the URL is encoded
  ok(!/[\s"#&֐-׿]/.test(g.split('query=')[1]), 'google query percent-encoded');
  ok(!/[\s"#֐-׿]/.test(w.split('q=')[1].split('&navigate')[0]), 'waze query percent-encoded');
  ok(w.split('q=')[1].split('&navigate')[0].includes('%26'), 'address "&" encoded, not a param separator');
  eq(decodeURIComponent(g.split('query=')[1]), `${C.address}, תל אביב-יפו, ישראל`, 'round-trips exactly');
});

// ══ Data safety: identical ranking / totals / missing vs 7bc1730 ════════════
console.log('\nFS-CART-BRANCH-NAV-001 — data safety (vs 7bc1730)');

const signature = html => [...html.matchAll(/id="bc-card-(\d+)"[\s\S]*?class="bc-rank-name">([\s\S]*?)<\/div>[\s\S]*?class="bc-rank-price[^"]*">([^<]*)<[\s\S]*?class="bc-rank-items">([\s\S]*?)<\/div>/g)]
  .map(m => [m[1], m[2], m[3], m[4]].map(s => s.replace(/\s+/g, ' ').trim()).join(' | '));
const strip = html => html.replace(/&quot;/g, '"')   // 3.2.10 escapes quotes; the visible text is the same
 
  .replace(/<button\b[^>]*onclick="(?:navigateToStoreDirect|_bcNav)[\s\S]*?<\/button>/g, '')
  .replace(/\s+/g, ' ');

const base = sandbox(BASE);
for (const [label, mkData] of [['full + partial', FULL], ['hero without location', () => data([D, A, B, C].map(o => structuredClone(o)), structuredClone(D))]]) {
  await test(`8–10. ${label}: ranking, totals, missing counts, savings identical to 7bc1730`, () => {
    const d1 = mkData(), d2 = mkData(), snap = JSON.stringify(d1);
    const s = sandbox(); s.render(d1, []); base.render(d2, []);
    eq(JSON.stringify(d1), snap, 'render must not mutate basket data');
    const now = signature(s.body.innerHTML), was = signature(base.body.innerHTML);
    ok(now.length >= 3, 'cards parsed');
    eq(JSON.stringify(now), JSON.stringify(was), 'order / names / totals / items+missing per card');
    eq(strip(s.body.innerHTML), strip(base.body.innerHTML), 'all non-navigation markup identical');
  });
}

await test('source guard: no location text inlined into basket onclick; no first-result-only nav', () => {
  const r = fn(app, '_renderBasketCompare') + fn(app, '_bcRenderCard');
  ok(!/onclick="navigateToStoreDirect\(/.test(r), 'no inline navigateToStoreDirect(...) in basket markup');
  ok(!/JSON\.stringify\([^)]*\)\s*\}[^`]*onclick|onclick="[^"]*\$\{JSON\.stringify/.test(r), 'no JSON.stringify inside onclick');
  ok(fn(app, '_bcRenderCard').includes("_bcNavButton('c' + rank"), 'every card registers its own target');
  ok(!/s\.latitude && s\.longitude \?/.test(r), 'no truthy-coords-only gate');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
