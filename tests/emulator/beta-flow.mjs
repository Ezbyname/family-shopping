// tests/emulator/beta-flow.mjs — the whole app in a real browser, against LOCAL data only.
// Real app files, real API handlers, real Realtime Database rules engine (emulator), two synthetic
// users. Only Firebase sign-in is simulated. No Production or cloud test project is contacted.
// Usage: BETA_EMULATOR_HOST=127.0.0.1:9312 BETA_CHROME=<chrome.exe> [BETA_SHOTS=<folder>] node tests/emulator/beta-flow.mjs
import http from 'node:http';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { DB_URL, PROJECT } from '../_agent-harness.mjs';                 // also sets synthetic server settings
const { chromium } = createRequire(new URL('../x.js', import.meta.url))('playwright-core');
const ROOT = new URL('../../', import.meta.url), HOST = process.env.BETA_EMULATOR_HOST || '127.0.0.1:9312', NS = PROJECT + '-default-rtdb', SHOTS = process.env.BETA_SHOTS;
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(HOST)) { console.error('REFUSED: local emulator only'); process.exit(3); }
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const print = console.log.bind(console), realFetch = globalThis.fetch, owner = { Authorization: 'Bearer owner' };
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const claims = uid => { const n = Math.floor(Date.now() / 1000); return { sub: uid, user_id: uid, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`, iat: n - 5, auth_time: n - 5, exp: n + 3600, firebase: { sign_in_provider: 'anonymous', identities: {} } }; };
const jwt = uid => `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims(uid))}.`;
const adm = async (m, p, b) => { const r = await realFetch(`http://${HOST}/${p}.json?ns=${NS}`, { method: m, headers: owner, body: b === undefined ? undefined : JSON.stringify(b) }); return r.json(); };
for (let i = 0; ; i++) { try { await realFetch(`http://${HOST}/.json?ns=${NS}`); break; } catch { if (i > 80) { console.error('NOT VERIFIED: emulator unavailable'); process.exit(2); } await new Promise(r => setTimeout(r, 250)); } }
const put = await realFetch(`http://${HOST}/.settings/rules.json?ns=${NS}`, { method: 'PUT', headers: owner, body: readFileSync(process.env.BETA_RULES || new URL('firebase-rules.json', ROOT), 'utf8') });   // BETA_RULES: the current page on older rules
if (!put.ok) { console.error('ABORT: rules rejected'); process.exit(4); }

// ── Synthetic prices ──
const H = 3_600_000, now = Date.now(), MILK = '7290000066614', BREAD = '7290000066621', OLD = '7290000066638';
const LOC = { lat: 32.08, lng: 34.78, label: 'תל אביב', source: 'manual' };
const st = (k, chainName, storeName, d) => ({ [k]: { chainId: k.split('_')[0], storeId: k.split('_')[1], chainName, storeName, city: 'תל אביב', address: 'רחוב לדוגמה 1', latitude: LOC.lat + d, longitude: LOC.lng, hasCoords: true, approximateLocation: false } });
const stores = { ...st('shuf_1', 'שופרסל', 'דיל מרכז', .001), ...st('rami_1', 'רמי לוי', 'סניף מרכז', .004), ...st('osher_1', 'אושר עד', 'סניף צפון', .006) };
const pr = (bc, name, k, price, h) => ({ [k]: { barcode: bc, name, price, ...stores[k], syncedAt: h === null ? undefined : now - h * H, source: 'official', unit: 'יח' } });
const seedDb = { stores, storeCoords: Object.fromEntries(Object.entries(stores).map(([k, s]) => [k, { lat: s.latitude, lng: s.longitude, city: s.city }])), prices: {
  [MILK]: { ...pr(MILK, 'חלב בדיקה', 'shuf_1', 7, 3), ...pr(MILK, 'חלב בדיקה', 'rami_1', 6.5, 5), ...pr(MILK, 'חלב בדיקה', 'osher_1', 3, 24 * 40) },
  [BREAD]: { ...pr(BREAD, 'לחם בדיקה', 'shuf_1', 10, 3), ...pr(BREAD, 'לחם בדיקה', 'rami_1', 12, 5), ...pr(BREAD, 'לחם בדיקה', 'osher_1', 5, 2) },
  [OLD]: { ...pr(OLD, 'קפה בדיקה', 'shuf_1', 20, 24 * 10), ...pr(OLD, 'קפה בדיקה', 'rami_1', 22, null) } },
  syncStatus: { shuf: { lastSuccessAt: now - 3 * H }, rami: { lastSuccessAt: now - 5 * H } } };
await adm('PUT', '', seedDb);

// ── The API: real handlers; Google and database addresses are redirected to the emulator ──
const outside = [];
globalThis.fetch = async (input, o = {}) => {
  const u = new URL(String(input));
  if (u.href === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'SA' });
  if (u.host === 'identitytoolkit.googleapis.com') { const c = JSON.parse(Buffer.from(JSON.parse(o.body).token.split('.')[1], 'base64url')); return Response.json({ idToken: jwt(c.uid) }); }
  if (u.origin === DB_URL) {
    const h = new Headers(o.headers), sa = u.searchParams.get('access_token') === 'SA' || h.get('authorization') === 'Bearer SA';
    if (sa && (o.method || 'GET') !== 'GET') return Response.json({ error: 'Permission denied' }, { status: 401 });   // live service account is read-only
    u.searchParams.delete('access_token'); u.searchParams.set('ns', NS); h.delete('authorization'); if (sa) h.set('authorization', 'Bearer owner');
    return realFetch(`http://${HOST}${u.pathname}${u.search}`, { ...o, headers: h });
  }
  outside.push(u.host); return Response.json({}, { status: 503 });                                                     // no external product or proxy service
};
const { __setIdTokenVerifierForTests } = await import('../../api/_auth.js');
__setIdTokenVerifierForTests(async t => { const m = /^browser-token-(\w+)$/.exec(t); if (!m) throw new Error('invalid'); return { uid: m[1], sub: m[1], user_id: m[1] }; });
const handlers = {}, quiet = () => {}; console.log = console.warn = console.error = quiet;

// ── Web server ──
let VERSION = process.env.BETA_VERSION || 'work'; const old = {};   // BETA_VERSION = a Git commit: the old page on the current server and rules
const file = p => { if (VERSION === 'work') { const f = new URL(p, ROOT); return existsSync(f) ? readFileSync(f) : null; }
  return old[p] ??= (() => { try { return execFileSync('git', ['show', `${VERSION}:${p}`], { cwd: ROOT, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } })(); };
const CDN = 'https://www.gstatic.com/firebasejs/10.12.0/';
const FB = {
  'fb/firebase-database.js': `export * from '${CDN}firebase-database.js'; import { getDatabase as g, connectDatabaseEmulator as c } from '${CDN}firebase-database.js';
    export const getDatabase = a => { const d = g(a); c(d, '${HOST.split(':')[0]}', ${HOST.split(':')[1]}, { mockUserToken: { sub: localStorage.__uid, user_id: localStorage.__uid } }); return d; };`,
  'fb/firebase-auth.js': `const u = () => ({ uid: localStorage.__uid, isAnonymous: true, getIdToken: async () => 'browser-token-' + localStorage.__uid }); let me = null; const L = [];
    export const getAuth = () => ({ get currentUser() { return me; } }); export const signInAnonymously = async () => { me = u(); L.forEach(f => f(me)); return { user: me }; };
    export const signInWithCustomToken = async () => { throw new Error('not in this test'); }; export const signOut = async () => { me = null; L.forEach(f => f(me)); };
    export const onAuthStateChanged = (a, f) => { L.push(f); setTimeout(() => { if (localStorage.__signed) me = u(); localStorage.__signed = 1; f(me); }, 0); return () => {}; };` };
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', png: 'image/png', json: 'application/json' };
const srv = http.createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x'), p = u.pathname.slice(1) || 'index.html';
  if (p.startsWith('api/')) {
    const f = p.slice(4); let body = ''; for await (const c of q) body += c;
    if (!/^[\w-]+$/.test(f) || !existsSync(new URL(`api/${f}.js`, ROOT))) { r.writeHead(404); return r.end('{}'); }
    handlers[f] ??= (await import(`../../api/${f}.js`)).default;
    const res = { setHeader: (k, v) => r.setHeader(k, v), getHeader: k => r.getHeader(k), status(c) { r.statusCode = c; return res; }, json(b) { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(b)); return res; }, end: x => r.end(x) };
    let parsed = body; try { parsed = body ? JSON.parse(body) : undefined; } catch { /* handler decides */ }
    try { await handlers[f]({ method: q.method, headers: q.headers, query: Object.fromEntries(u.searchParams), body: parsed, url: q.url, socket: q.socket }, res); } catch (e) { r.statusCode = 500; r.end(JSON.stringify({ error: String(e.message) })); }
    return;
  }
  let b = FB[p] ?? file(p); if (b === null || p.includes('..')) { r.writeHead(404); return r.end(); }
  if (p === 'app.js' && VERSION === 'work' && process.env.BETA_APP) b = readFileSync(process.env.BETA_APP);   // optional: test another copy of app.js
  if (p === 'app.js') b = String(b).replaceAll(CDN + 'firebase-database.js', '/fb/firebase-database.js').replaceAll(CDN + 'firebase-auth.js', '/fb/firebase-auth.js');
  r.writeHead(200, { 'content-type': mime[p.split('.').pop()] || 'text/plain', 'cache-control': 'no-cache' }); r.end(b);
});
await new Promise(r => srv.listen(0, '127.0.0.1', r)); const BASE = `http://localhost:${srv.address().port}`;

// ── Browser ──
let bad = 0, good = 0; const ck = (n, ok, d = '') => { ok ? good++ : bad++; print(`  ${ok ? '✅' : '❌'} ${n}${ok ? '' : ' — ' + String(d).slice(0, 260)}`); };
const ONLY = process.env.BETA_STEPS?.split(',');   // optional: run only these steps (first launch always runs)
const step = async (n, f) => { if (ONLY && !['new user', 'invite', ...ONLY].includes(n)) return; try { await f(); } catch (e) { ck(n, false, String(e.message).split('\n').slice(0, 3).join(' | ')); } };
const br = await chromium.launch({ executablePath: process.env.BETA_CHROME }), hosts = new Set(), errs = [];
async function user(uid) {
  const c = await br.newContext({ viewport: { width: 390, height: 844 }, locale: 'he-IL', hasTouch: true, permissions: ['clipboard-read', 'clipboard-write'] });
  await c.addInitScript(u => { if (!localStorage.__uid) localStorage.__uid = u; }, uid);
  const p = await c.newPage(); p.setDefaultTimeout(5000);
  p.on('pageerror', e => errs.push(`${uid}: ${e.message.slice(0, 160)}`)); p.on('request', q => hosts.add(new URL(q.url()).host)); p.on('websocket', w => hosts.add(new URL(w.url()).host));
  return { c, p, uid };
}
const shot = async (p, n) => { if (SHOTS) await p.screenshot({ path: `${SHOTS}/${n}.png` }); };
const main = p => p.waitForSelector('#main-screen.active'), splash = p => p.waitForSelector('#splash-overlay', { state: 'hidden' }).catch(() => {});
const card = (p, name) => p.locator('#list-content .item-card', { has: p.locator('.item-name', { hasText: name }) }).first();
const add = async (p, name) => { await p.fill('#new-item-input', name); await p.click('[data-testid="add-item-btn"]'); await card(p, name).waitFor(); };
const items = async () => Object.entries(await adm('GET', `groups/${G}/items`) || {});
const idOf = async name => (await items()).find(([, v]) => v.name === name)?.[0];
const until = async (f, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return true; await new Promise(r => setTimeout(r, 100)); } return false; };
let G = '';
const A = await user('synAliceUid0000000000000001'), B = await user('synBobUid000000000000000001');

print('\nFIRST LAUNCH, FAMILY AND INVITATION');
await step('new user', async () => {
  await A.p.goto(BASE); await splash(A.p); await A.p.waitForSelector('#setup-screen.active'); ck('new user sees the welcome screen', true);
  await shot(A.p, '01-welcome'); await A.p.fill('#cn-name', 'אמא'); await A.p.fill('#cn-group', 'משפחת בדיקה'); await A.p.click('button[onclick="createGroup()"]');
  await until(async () => (G = Object.keys(await adm('GET', 'groups') || {})[0] || '')); ck('family created under the real rules', /^\d{6}$/.test(G), G);
  await A.p.waitForFunction(() => document.querySelector('#main-screen.active,#profile-screen.active')); if (await A.p.isVisible('#profile-screen.active')) { await A.p.evaluate(() => { const i = document.getElementById('profile-name-input'); if (i && !i.value) i.value = 'אמא'; }); await A.p.locator('#profile-screen .btn-p').first().click(); }
  await main(A.p); ck('main screen opens', true);
});
await step('invite', async () => {
  const inv = await import('../../js/group-invites.js'), token = inv.newInviteToken(); const g = await adm('GET', `groups/${G}/info`);
  const r = await realFetch(`http://${HOST}/groupInvites/${token}.json?ns=${NS}&auth=${jwt(A.uid)}`, { method: 'PUT', body: JSON.stringify(inv.buildInviteRecord({ groupId: G, groupName: g.name, uid: A.uid })) }); ck('member can issue an invitation', r.ok, r.status);
  await B.p.goto(inv.inviteLink(BASE, token)); await splash(B.p); await B.p.waitForSelector('#setup-screen.active'); await B.p.locator('#stab-join').click(); await B.p.fill('#jn-name', 'אבא');
  if (!await B.p.inputValue('#jn-code')) await B.p.fill('#jn-code', inv.inviteLink(BASE, token));
  await B.p.click('button[onclick="joinGroup()"]'); ck('second user joined with the link', await until(async () => (await adm('GET', `groups/${G}/members`))?.[B.uid]));
  await B.p.waitForFunction(() => document.querySelector('#main-screen.active,#profile-screen.active')); if (await B.p.isVisible('#profile-screen.active')) { await B.p.evaluate(() => { const i = document.getElementById('profile-name-input'); if (i && !i.value) i.value = 'אבא'; }); await B.p.locator('#profile-screen .btn-p').first().click(); } await main(B.p);
  ck('invitation cannot be used twice', (await adm('GET', `groupInvites/${token}`))?.usedBy === B.uid);
});

print('\nSHOPPING LIST, TWO USERS');
await step('list', async () => {
  for (const n of ['חלב', "צ'יטוס", 'ביצים']) await add(A.p, n);
  await card(B.p, 'ביצים').waitFor(); ck('items added by one user appear for the other', true);
  await B.p.locator(`button[onclick="toggleBought('${await idOf('ביצים')}')"]`).first().click(); ck('purchase by the other user is saved', await until(async () => (await items()).find(([, v]) => v.name === 'ביצים')?.[1].bought === true));
  await A.p.waitForSelector('.item-card.bought'); ck('and shown to the first user', true);
  await B.p.evaluate(id => changeQty(id, 1), await idOf('חלב')); ck('quantity change is saved', await until(async () => (await items()).find(([, v]) => v.name === 'חלב')?.[1].qty === 2));
});
await step('icons', async () => {
  const c = A.p.locator('.item-card.bought').first(), look = () => c.evaluate(e => { const fade = n => { let o = 1; for (; n && n !== document.body; n = n.parentElement) o *= +getComputedStyle(n).opacity; return o; }; const q = s => e.querySelector(s), r = q('.act-btn.del').getBoundingClientRect(); const hit = (x, y) => document.elementFromPoint(x, y)?.closest('button') === q('.act-btn.del');
    return { del: fade(q('.act-btn.del')), fav: fade(q('.fav-star-btn')), name: fade(q('.item-name')), line: getComputedStyle(q('.item-name')).textDecorationLine, label: q('.act-btn.del').getAttribute('aria-label'), w: [-8, r.width + 7].every(x => hit(r.left + x, r.top + r.height / 2)), h: hit(r.left + r.width / 2, r.bottom + 8) }; });
  await A.p.waitForTimeout(400); await c.scrollIntoViewIfNeeded(); let s = await look();
  ck('purchased, not favorite: both buttons at full strength, name still faded and struck through', s.del === 1 && s.fav === 1 && s.name < .5 && s.line === 'line-through', JSON.stringify(s)); ck('delete touch area is wider than the icon and has a spoken name', s.w && s.h && /ביצים/.test(s.label), JSON.stringify(s)); await shot(A.p, '02-purchased');
  await c.locator('.fav-star-btn').click(); ck('purchased item can be added to favorites', await until(async () => Object.values(await adm('GET', `favorites/${G}`) || {}).some(f => f.name === 'ביצים')));
  await A.p.waitForSelector('.item-card.bought .fav-star-btn.starred'); await A.p.waitForTimeout(500); s = await look(); ck('purchased favorite: star at full strength', s.fav === 1, JSON.stringify(s)); await shot(A.p, '03-purchased-favorite');
  await card(A.p, "צ'יטוס").locator('.fav-star-btn').click(); ck("favorite works for a name with an apostrophe (צ'יטוס)", await until(async () => Object.values(await adm('GET', `favorites/${G}`) || {}).some(f => f.name === "צ'יטוס")));
  await c.locator('.act-btn.del').click(); await A.p.locator('#confirm-delete-overlay.show button[onclick="confirmDeleteItem()"]').click(); ck('purchased item deleted; favorites kept', await until(async () => !await idOf('ביצים')) && Object.values(await adm('GET', `favorites/${G}`)).some(f => f.name === 'ביצים'));
});

print('\nHOSTILE DATA WRITTEN BY A FAMILY MEMBER');
await step('injection', async () => {
  // Every field a member, or an outside product source, can fill. Nothing may run, add elements or break a button.
  const P = ['<img src=x data-pwn onerror=pwn(1)>', "');pwn(2);('", '" data-pwn onmouseover=pwn(3) x="', "\\');pwn(4)//", '&apos;);pwn(5);(&apos;', '"><svg data-pwn onload=pwn(6)></svg>', '";pwn(7);"', "'+pwn(8)+'", '\${pwn(9)}'];
  const C = await user('synEveVictimUid00000000001'), g = '900001', key = s => s.replace(/[.#$/[\]]/g, '_'), all = f => Object.fromEntries(P.map((x, i) => [key(x), f(x, i)]));
  const av = i => ({ avatarType: ['emoji', 'cartoon', 'photo'][i % 3], avatarValue: P[i], avatarEmoji: P[i] }), at = x => ({ name: x, brand: x, size: x, image: x, barcode: x });
  const me = { id: C.uid, userId: C.uid, name: 'קורבן', displayName: 'קורבן', role: 'member', avatarType: 'emoji', avatarValue: '👤' };
  const item = (x, i) => ({ name: x, qty: 1, bought: i % 2 === 1, barcode: i % 3 ? x : MILK, addedByUserId: 'm' + i, checkedByUserId: 'm' + i, addedByDisplayName: x, addedByAvatarType: ['emoji', 'cartoon', 'photo'][i % 3], addedByAvatarValue: x, addedByAvatarEmoji: x, attached: i % 2 ? at(x) : null, addedAt: now + i, ts: now + i });
  await adm('PUT', 'groups/' + g, { info: { name: P[0] }, members: { [C.uid]: me, ...Object.fromEntries(P.map((x, i) => ['m' + i, { id: 'm' + i, name: x, displayName: x, ...av(i) }])) },
    items: { ...all(item), strqty: { name: 'כמות', qty: P[0], bought: false, addedAt: now }, noname: { name: { a: 1 }, qty: 1, bought: false, addedAt: now } } });
  await adm('PUT', 'favorites/' + g, all((x, i) => ({ name: x, defaultQty: x, barcode: x, addedAt: now + i, attached: i % 2 ? at(x) : null })));
  await adm('PUT', 'notifications/' + g, all((x, i) => ({ type: i % 2 ? 'item_added' : x, itemName: x, createdBy: 'm' + i, createdByName: x, createdByAvatarType: ['emoji', 'cartoon', 'photo'][i % 3], createdByAvatar: x, createdAt: now + i, targetUsers: { [C.uid]: true } })));
  await adm('PUT', 'users/' + C.uid + '/groups', { [g]: { groupId: g, groupName: P[0], joinedAt: 1 }, ...all((x, i) => ({ groupId: x, groupName: x, joinedAt: i + 2 })) });
  await adm('PUT', 'manualPrices/' + g + '/' + MILK, all((x, i) => ({ price: 4 + i, chainName: x, storeName: x, chainId: x, storeId: x, city: x, address: x, unit: x, distanceKm: x, source: 'manual', submittedByDisplayName: x, submittedByAvatarValue: x, submittedBy: 'm' + i, createdAt: now, updatedAt: now })));
  await C.c.addInitScript(() => { window.__pwn = []; window.pwn = n => { window.__pwn.push(n); return ''; }; });
  await C.p.goto(BASE); await C.p.evaluate(s => localStorage.setItem('fsl_v2', s), JSON.stringify({ myName: 'קורבן', myId: C.uid, groupId: g, groupName: 'x' })); await C.p.reload(); await main(C.p); await splash(C.p);
  const seen = {}, scan = async where => { await C.p.waitForTimeout(250); const r = await C.p.evaluate(() => {
    const bad = [], any = new Proxy(function () {}, { get: (t, k) => k === Symbol.toPrimitive ? () => '' : any, apply: () => any, set: () => true }); let handlers = 0, data = 0;
    for (const e of document.querySelectorAll('*')) { if (e.hasAttribute('data-pwn')) bad.push('element ' + e.outerHTML.slice(0, 90)); if (e.children.length === 0 && e.textContent.includes('pwn(')) data++;
      for (const a of e.attributes) if (/^on/.test(a.name)) { handlers++; let hit = false; const box = new Proxy({}, { has: () => true, get: (t, k) => k === Symbol.unscopables ? undefined : k === 'pwn' ? () => { hit = true; } : any, set: () => true });
        try { new Function('box', 'with(box){' + a.value + '\n}').call(any, box); } catch (x) { if (x instanceof SyntaxError) bad.push('broken ' + a.value.slice(0, 110)); } if (hit) bad.push('runs ' + a.value.slice(0, 110)); } }
    return { bad, ran: window.__pwn.length, handlers, data }; }); seen[where] = r.data; ck('hostile data is only text: ' + where, !r.bad.length && !r.ran && r.data > 0, JSON.stringify({ ran: r.ran, n: r.bad.length, data: r.data, bad: r.bad.slice(0, 3) })); };
  const ev = (f, a) => C.p.evaluate(f, a);
  await C.p.waitForSelector('#list-content .item-card'); await scan('shopping list'); ck('one malformed item does not hide the list', await C.p.locator('#list-content .item-card').count() >= P.length, await C.p.locator('#list-content .item-card').count());
  await ev(() => setDeptMode(true)); await scan('list by department'); await ev(() => { setDeptMode(false); setTab('bought'); }); await scan('purchased tab'); await ev(() => setTab('fav')); await scan('favorites'); await ev(() => setTab('all'));
  await ev(() => openMembers()); await scan('members window'); await ev(() => document.getElementById('members-overlay').classList.remove('show')); await ev(() => openGroupSheet()); await scan('family sheet and family list'); await ev(() => closeGroupSheet());
  await ev(() => openNotifications()); await scan('notifications'); await ev(() => window.closeNotifications?.()); await ev(k => deleteItem(k), key(P[0])); await scan('delete confirmation'); await ev(() => document.getElementById('confirm-delete-overlay').classList.remove('show'));
  await ev(() => openPriceDetailModal('7290000066614', '<img src=x data-pwn onerror=pwn(1)>', 1)); await C.p.waitForFunction(() => /₪/.test(document.getElementById('pd-body')?.textContent || '')).catch(() => {}); await scan('price list with family prices'); await ev(() => closePriceDetail?.());
  await ev(() => openBasketCompare()); await C.p.waitForTimeout(900); await scan('basket'); await ev(() => closeBasketCompare());
  // Search: product, store and city names from outside sources, and the search text itself (a list chip sends an item name).
  let mode = 'rows'; await C.p.route('**/api/prices?*', r => r.fulfill({ json: mode === 'rows' ? { results: P.map((x, i) => ({ name: x, brand: x, size: x, image: x, barcode: MILK, unit: x, prices: P.map((y, j) => ({ chainName: y, chainId: y, storeId: y, storeName: y, city: y, address: y, unit: y, price: 5 + j, distanceKm: y, syncedAt: now, source: 'official' })) })) }
    : mode === 'far' ? { hasProductsButNoNearbyPrices: true, radiusKm: 5, approximateNearbyCount: 2, results: [{ name: 'x', prices: [], totalPricesBeforeRadius: mode === 'far' ? 3 : 0 }] } : { results: [{ name: P[0], brand: P[2], size: P[5], image: P[2], barcode: P[2], prices: [] }] } }));
  await ev(l => { localStorage.setItem('selectedLocation', JSON.stringify(l)); setTab('price'); }, { ...LOC, label: P[0] });
  for (const m of ['rows', 'none', 'far']) { mode = m; for (const q of [P[2], P[1], P[6]]) { await ev(x => quickSearch(x), q); await C.p.waitForTimeout(500); await scan('search ' + m + ' ' + P.indexOf(q)); }
    if (m === 'rows') { await ev(() => document.querySelector('.pc2')?.click()); await scan('product window'); await ev(() => window.closeProductModal?.()); await ev(() => window.openFilterDrawer?.()); await scan('filters'); await ev(() => window.closeFilterDrawer?.()); } }
  await shot(C.p, '11-hostile'); await C.c.close();
});

print('\nPRICES AND BASKET');
await step('prices', async () => {
  const milk = await idOf('חלב'); await adm('PATCH', `groups/${G}/items/${milk}`, { barcode: MILK, qty: 1 });
  await adm('PATCH', `groups/${G}/items`, { synbread: { name: 'לחם', qty: 1, bought: false, barcode: BREAD, addedAt: now, ts: now }, syncoffee: { name: 'קפה', qty: 1, bought: false, barcode: OLD, addedAt: now, ts: now } });
  await A.p.evaluate(l => { localStorage.setItem('selectedLocation', JSON.stringify(l)); localStorage.setItem('nearbyRadius', '10'); }, LOC); await A.p.reload(); await splash(A.p); await main(A.p);
  const chip = A.p.locator(`#price-chip-${milk}`); await A.p.waitForFunction(id => /₪/.test(document.getElementById('price-chip-' + id)?.textContent || ''), milk);
  ck('chip shows the cheapest CURRENT price (6.50), not the 40-day-old 3.00', /6\.50/.test(await chip.textContent()), await chip.textContent());
  await A.p.waitForFunction(() => /₪/.test(document.getElementById('price-chip-syncoffee')?.textContent || '')); ck('product with only old prices is marked on the chip', /מחיר ישן/.test(await A.p.locator('#price-chip-syncoffee').textContent())); await shot(A.p, '04-chips');
  await A.p.evaluate(id => openPriceChipDetail(id), milk); await A.p.waitForFunction(() => /6\.50/.test(document.getElementById('pd-body')?.textContent || '')); await A.p.waitForTimeout(400); const t = await A.p.locator('#pd-body').innerText();
  ck('price list: old price is shown last with its date and never as the cheapest', /מחיר ישן · עודכן ב-\d+\.\d+\.\d{4}/.test(t) && t.lastIndexOf('3.00') > t.indexOf('7.00'), t.replace(/\s+/g, ' ')); await shot(A.p, '05-price-list'); await A.p.evaluate(() => closePriceDetail?.());
  await A.p.evaluate(() => openPriceChipDetail('syncoffee')); await A.p.waitForFunction(() => /20\.00/.test(document.getElementById('pd-body')?.textContent || '')); await A.p.waitForTimeout(300); const o = await A.p.locator('#pd-body').innerText();
  ck('only old prices: clear message, no "cheapest", undated price marked', /אין כרגע מחיר עדכני/.test(o) && !/הכי זול 🏆|🏆 הכי זול|אפשר לחסוך/.test(o) && /מועד העדכון לא ידוע/.test(o), o.replace(/\s+/g, ' ')); await shot(A.p, '06-only-old'); await A.p.evaluate(() => closePriceDetail?.());
});
await step('basket', async () => {
  const open = async () => { await A.p.evaluate(() => { closeBasketCompare(); openBasketCompare(); }); await A.p.waitForFunction(() => /₪/.test(document.getElementById('bc-body')?.textContent || '')); await A.p.waitForTimeout(300); return (await A.p.locator('#bc-body').innerText()).replace(/\s+/g, ' '); };
  // The Owner's case: a product on the list was never linked. The basket must say so and crown nobody.
  const loose = (await items()).filter(([, v]) => !v.bought && !(v.barcode || v.attached?.barcode)); let t = await open();
  ck('a product that is not linked is named, and no basket is called the cheapest', loose.length > 0 && loose.every(([, v]) => t.includes(v.name)) && /לא נכלל/.test(t) && !/🏆/.test(t), t); await shot(A.p, '06b-basket-unlinked');
  for (const [id] of loose) await adm('PATCH', `groups/${G}/items/${id}`, { bought: true }); await A.p.waitForTimeout(500);
  t = await open(); ck('basket with an old price in every store: no winner is claimed', !/🏆/.test(t), t); await shot(A.p, '07-basket-no-winner');
  await adm('DELETE', `groups/${G}/items/syncoffee`); await A.p.waitForFunction(() => !document.getElementById('price-chip-syncoffee')); t = await open();
  const hero = (await A.p.locator('.bc-hero').innerText()).replace(/\s+/g, ' '); ck('winner is the cheapest verified basket (17.00), not the cheaper one with an old price (8.00)', /17\.00/.test(hero) && !/8\.00/.test(hero), hero); ck('basket with an old price is marked unverified', /סל לא מאומת: מחיר ישן אחד/.test(t), t); await shot(A.p, '08-basket-winner'); await A.p.evaluate(() => closeBasketCompare());
  for (const [id] of loose) await adm('PATCH', `groups/${G}/items/${id}`, { bought: false });
});
await step('search', async () => { await A.p.evaluate(() => setTab('price')); await A.p.fill('#price-search-input', 'חלב'); ck('clear button appears while typing', await A.p.locator('#psi-clear.show').count() === 1); await A.p.locator('#psi-clear').click(); ck('and clears the field', await A.p.inputValue('#price-search-input') === '' && await A.p.locator('#psi-clear.show').count() === 0); await A.p.evaluate(() => setTab('all')); });

print('\nSMART AGENT');
await step('agent', async () => {
  await A.p.evaluate(() => openGroupSheet()); await A.p.evaluate(() => loadAgentToken()); await A.p.waitForTimeout(300); await A.p.evaluate(() => generateAgentToken()); await A.p.waitForFunction(() => /מפתח נוצר/.test(document.getElementById('agent-token-status').textContent));
  const clip = async f => { await A.p.evaluate(x => window[x](), f); await A.p.waitForTimeout(100); return A.p.evaluate(() => navigator.clipboard.readText()); };
  const key = await clip('copyAgentKey'), url = await clip('copyAgentUrl'), all = await clip('copyAgentSetup'); ck('key, address and everything are copied separately; the key is unchanged', /^[0-9a-f]{64}$/.test(key) && url === BASE + '/api/agent' && all.includes(key) && (await adm('GET', `userAgentTokens/${A.uid}`)).token === key);
  await A.p.locator('#agent-copy-btn').scrollIntoViewIfNeeded(); await A.p.evaluate(() => { document.getElementById('agent-token-status').textContent = 'מפתח נוצר: (מוסתר בצילום)'; }); await shot(A.p, '09-agent-buttons'); await A.p.evaluate(() => closeGroupSheet());
  const ag = async (m, b, q = '') => { const r = await realFetch(url + q, { method: m, headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: b && JSON.stringify({ groupId: G, ...b }) }); return { s: r.status, b: await r.json() }; };
  ck('agent lists items', (await ag('GET', null, '?groupId=' + G)).b.items?.some(i => i.name === 'חלב')); const n = await ag('POST', { name: 'גבינה מהסוכן' }), n2 = await ag('POST', { name: 'זיתים מהסוכן' }); await card(B.p, 'גבינה מהסוכן').waitFor(); ck('agent adds; both users see it', n.s === 201);
  const m1 = await ag('PATCH', { itemId: n.b.itemId, bought: true }); ck('agent marks purchased', m1.s === 200 && await until(async () => (await items()).find(([k]) => k === n.b.itemId)[1].bought)); const before = (await items()).length;
  const d = await ag('DELETE', { itemId: n.b.itemId }), d2 = await ag('DELETE', null, `?groupId=${G}&itemId=${n2.b.itemId}`); ck('agent deletes a purchased and an unpurchased item', d.s === 200 && d2.s === 200 && (await items()).length === before - 2, `${d.s} ${d2.s}`);
  for (const [w, u] of [['first', A], ['second', B]]) ck(`deleted items disappear for the ${w} user without a refresh`, await until(async () => await u.p.locator('#list-content .item-name', { hasText: 'מהסוכן' }).count() === 0));
  ck('repeated delete is safe', (await ag('DELETE', { itemId: n.b.itemId })).s === 404); const favs = Object.values(await adm('GET', `favorites/${G}`)).length; ck('favorites unchanged', favs === 2, favs);
  await adm('DELETE', `agentTokens/${key}`); ck('revoked key is refused at once', (await ag('GET', null, '?groupId=' + G)).s === 401);
});

print('\nOFFLINE PRICES AND PICTURE (R1: BLK-3, BLK-1)');
await step('offline prices', async () => {
  const p = A.p, prices = async () => Object.values(await adm('GET', `manualPrices/${G}/${BREAD}`) || {}).map(x => [x.price, x.submittedByUserId]);
  const queue = () => p.evaluate(() => JSON.parse(localStorage.getItem('priceEditQueue_v2') || '[]'));
  const enter = async (price, tab) => { await p.evaluate(([bc, t]) => { openMp2(bc, 'לחם בדיקה', false, '', 0); setMp2Tab(t); }, [BREAD, tab]); await p.fill('#mp2-price-input', String(price)); await p.evaluate(() => { const s = document.getElementById('mp2-store-input'); if (s) s.value = 'מכולת'; return saveMp2Price(); }); };
  const before = (await prices()).length;
  await A.c.setOffline(true); await enter(4.4, 'family'); await enter(5.5, 'override');
  const q = await queue(); ck('offline: both prices wait and name their owner', q.length === 2 && q.every(e => e.uid === A.uid), JSON.stringify(q.map(e => [e.kind, e.uid])));
  await A.c.setOffline(false);
  ck('back online: family price saved once under its owner', await until(async () => (await prices()).filter(x => x[0] === 4.4 && x[1] === A.uid).length === 1 && (await queue()).length === 0) && (await prices()).length === before + 1, JSON.stringify(await prices()));
  // Another member of the SAME family signs in on the same phone while a price is waiting.
  const inject = async (key, price) => p.evaluate(([u, g, bc, k, pr]) => localStorage.setItem('priceEditQueue_v1', JSON.stringify([{ path: `manualPrices/${g}/${bc}/${k}`, queuedAt: new Date().toISOString(), data: { barcode: bc, price: pr, submittedByUserId: u, submittedAt: new Date().toISOString(), source: 'manual' } }])), [A.uid, G, BREAD, key, price]);
  await inject('m_old_1', 6.6); await p.evaluate(u => { localStorage.__uid = u; }, B.uid); await p.reload(); await splash(p); await main(p); await p.waitForTimeout(5200);
  ck('another identity never sends it (same family)', !(await prices()).some(x => x[0] === 6.6) && (await queue()).length === 1, JSON.stringify(await prices()));
  await p.evaluate(u => { localStorage.__uid = u; }, A.uid); await p.reload(); await splash(p); await main(p);
  ck('its owner sends it at start-up, without a reconnect', await until(async () => (await prices()).some(x => x[0] === 6.6 && x[1] === A.uid), 9000) && (await queue()).length === 0);
});
await step('picture', async () => {
  const p = A.p, seen = []; p.on('request', q => { if (/storage/i.test(q.url())) seen.push(new URL(q.url()).host); });
  const png = await p.evaluate(async () => { const c = document.createElement('canvas'); c.width = c.height = 1600; const x = c.getContext('2d'); for (let i = 0; i < 400; i++) { x.fillStyle = `hsl(${i * 37 % 360} 80% 50%)`; x.fillRect(i * 71 % 1600, i * 131 % 1600, 260, 260); } return c.toDataURL('image/png').split(',')[1]; });
  await p.evaluate(() => openProfileEdit()); await p.setInputFiles('#pe-gallery-input, input[onchange*="handleProfilePhotoEdit"]', { name: 'a.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await p.waitForFunction(() => /נטענה/.test(document.getElementById('pe-photo-preview').textContent)); const t0 = Date.now(); await p.evaluate(() => saveProfileEdit());
  const rec = () => adm('GET', `groups/${G}/members/${A.uid}`); ck('picture saved in the member record', await until(async () => (await rec())?.avatarValue?.startsWith('data:image/jpeg')) && Date.now() - t0 < 4000, Date.now() - t0);
  const len = (await rec()).avatarValue.length; ck('picture is small', len > 500 && len < 150000, len);
  ck('other member sees it', await B.p.waitForFunction(v => [...document.images].some(i => i.src === v) || document.body.innerHTML.includes(v.slice(0, 200)), (await rec()).avatarValue).then(() => true, () => false));
  ck('no file-storage request', seen.length === 0, seen.join());
  await p.evaluate(() => openProfileEdit()); await p.setInputFiles('#pe-gallery-input, input[onchange*="handleProfilePhotoEdit"]', { name: 'bad.png', mimeType: 'image/png', buffer: Buffer.from('not a picture') });
  ck('damaged picture: message, nothing changed', await p.waitForFunction(() => /לא הצלחנו להקטין/.test(document.body.innerText)).then(() => true, () => false) && (await rec()).avatarValue.length === len); await p.evaluate(() => closeOL2('profile-edit-overlay'));
});

print('\nOFFLINE, RESTART AND UPGRADE FROM 3.2.10');
await step('offline', async () => {
  await A.p.evaluate(() => navigator.serviceWorker.ready); await A.p.reload(); await main(A.p); ck('list survives a refresh', await until(() => card(A.p, 'חלב').isVisible()));
  await A.p.waitForTimeout(600); await A.c.setOffline(true); await A.p.reload().catch(() => {}); ck('app opens without a network', await until(async () => await A.p.locator('#main-screen.active,#loading-screen.active').count() === 1)); await shot(A.p, '10-offline'); await A.c.setOffline(false); await A.p.reload(); await main(A.p); ck('list returns when the network returns', await until(() => card(A.p, 'חלב').isVisible()));
});
await step('upgrade', async () => {
  VERSION = 'ccf75fc'; const C = await user('synAliceUid0000000000000001'); await C.p.goto(BASE); await C.p.evaluate(s => localStorage.setItem('fsl_v2', s), JSON.stringify({ myName: 'אמא', myId: A.uid, groupId: G, groupName: 'משפחת בדיקה' })); await C.p.reload(); await main(C.p); await card(C.p, 'חלב').waitFor(); if (SHOTS) { await adm('PATCH', `groups/${G}/items`, { synold: { name: 'ביצים', qty: 1, bought: true, addedAt: now, ts: now } }); await C.p.waitForSelector('.item-card.bought'); await C.p.waitForTimeout(500); await C.p.locator('.item-card.bought').first().scrollIntoViewIfNeeded(); await splash(C.p); await shot(C.p, '00-before-3.2.9-purchased'); } await C.p.evaluate(() => navigator.serviceWorker.ready); await C.p.waitForTimeout(800);
  const st = () => C.p.evaluate(async () => ({ v: document.getElementById('gs-version')?.textContent || '', c: await caches.keys(), u: localStorage.__uid, s: localStorage.fsl_v2 })); const a = await st(); ck('3.2.10 is installed first', a.c.includes('fsl-v55'), a.c); const snap = JSON.stringify(await adm('GET', `groups/${G}`));
  VERSION = 'work'; await C.p.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update(); }); await until(async () => { const k = await C.p.evaluate(() => caches.keys()).catch(() => []); return k.length === 1 && k[0] === 'fsl-v56'; }); await C.p.waitForTimeout(500); await C.p.goto(BASE); await main(C.p); await card(C.p, 'חלב').waitFor(); if (SHOTS) { await C.p.waitForTimeout(500); await C.p.locator('.item-card.bought').first().scrollIntoViewIfNeeded(); await splash(C.p); await shot(C.p, '00-after-3.2.10-purchased'); await C.p.evaluate(() => applyTheme('dark')); await C.p.waitForTimeout(300); await shot(C.p, '00-after-dark'); await C.p.evaluate(() => applyTheme('light')); } await C.p.evaluate(() => openGroupSheet()); await C.p.waitForTimeout(300); const b = await st();
  ck('3.2.11 replaces it without clearing data', b.c.join() === 'fsl-v56' && /3\.2\.11/.test(b.v), JSON.stringify(b)); ck('same user, same family', a.u === b.u && JSON.parse(b.s).groupId === G); const g1 = JSON.parse(snap), g2 = await adm('GET', `groups/${G}`); ck('list and members unchanged by the upgrade', JSON.stringify(g1.items) === JSON.stringify(g2.items) && Object.keys(g1.members).join() === Object.keys(g2.members).join());
});
ck('no script errors', !errs.length, errs.join(' ; ')); ck('no Production or cloud database contacted', ![...hosts, ...outside].some(h => /firebasedatabase|firebaseio|vercel/.test(h)), [...hosts, ...outside].join());
await br.close(); srv.close(); print(`\nbeta flow: ${good} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
