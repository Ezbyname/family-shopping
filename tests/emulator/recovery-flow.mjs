// tests/emulator/recovery-flow.mjs — account recovery through the real app in a real browser.
// Real app files, real api/recovery.js, real rules engine. Local emulator only, synthetic data. Only Firebase
// sign-in is simulated: it checks the server's signature, keeps the sign-in time, and ends earlier sign-ins when told.
// Usage: BETA_CHROME=<chrome.exe> [SHOTS=<folder>] [ONLY=S1,S2] [V=1] node tests/emulator/recovery-flow.mjs <firebase-database-emulator.jar>
import http from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, createVerify, createHash } from 'node:crypto';
import { newCode, formatCode } from '../../js/account-recovery.js';
const { chromium } = createRequire(new URL('../x.js', import.meta.url))('playwright-core');
const PORT = 9333, HOST = `127.0.0.1:${PORT}`, P = 'fs-rg04-a-a4e862', NS = P + '-default-rtdb', DB = `https://${NS}.europe-west1.firebasedatabase.app`, ROOT = new URL('../../', import.meta.url), { SHOTS, V } = process.env;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const em = spawn('java', ['-jar', process.argv[2], '--host', '127.0.0.1', '--port', String(PORT)], { stdio: 'ignore' });
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
for (const k of ['VERCEL_ENV', 'VERCEL_GIT_COMMIT_REF', 'ALLOWED_ORIGINS']) delete process.env[k];
Object.assign(process.env, { FIREBASE_PROJECT_ID: P, FIREBASE_DATABASE_URL: DB, FIREBASE_CLIENT_EMAIL: `synthetic@${P}.iam.gserviceaccount.com`, FIREBASE_PRIVATE_KEY: privateKey });
const real = globalThis.fetch, print = console.log.bind(console), sl = ms => new Promise(r => setTimeout(r, ms)), sec = () => Math.floor(Date.now() / 1000), sha = s => createHash('sha256').update(s).digest('hex');
const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url'), pay = t => JSON.parse(Buffer.from(t.split('.')[1], 'base64url'));
const session = (uid, at = sec(), claims = {}) => ({ sub: uid, user_id: uid, aud: P, iss: 'https://securetoken.google.com/' + P, iat: at, auth_time: at, exp: sec() + 3600, firebase: { sign_in_provider: 'anonymous', identities: {} }, ...claims });
const jwt = s => `${enc({ alg: 'none', typ: 'JWT' })}.${enc(s)}.`;
const accept = token => { const [h, p, s] = String(token).split('.'), c = pay(token); return createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, s, 'base64url') && c.exp + 300 > sec() ? c : null; };
const own = async (m, p, v) => { const r = await real(`http://${HOST}/${p}.json?ns=${NS}`, { method: m, headers: { Authorization: 'Bearer owner' }, body: v === undefined ? undefined : JSON.stringify(v) }); if (!r.ok) throw new Error('owner ' + p + ' ' + r.status); return r.json(); };

const ended = {}, logs = [];
globalThis.fetch = async (input, o = {}) => {
  const u = new URL(String(input)), m = o.method || 'GET';
  if (u.href === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'SA' });
  if (u.host === 'identitytoolkit.googleapis.com') { const b = JSON.parse(o.body);
    if (u.pathname.endsWith('signInWithCustomToken')) { const c = accept(b.token); return c ? Response.json({ idToken: jwt(session(c.uid, sec(), c.claims || {})), refreshToken: 'r' }) : Response.json({}, { status: 400 }); }
    if (u.pathname.endsWith('accounts:update')) { const s = pay(b.idToken); ended[s.user_id] = s.auth_time; return Response.json({}); } }
  if (u.origin === DB) { const h = new Headers(o.headers), admin = u.searchParams.get('access_token') === 'SA' || h.get('authorization') === 'Bearer SA';
    if (admin && m !== 'GET') return Response.json({}, { status: 401 });
    u.searchParams.delete('access_token'); u.searchParams.set('ns', NS); h.delete('authorization'); if (admin) h.set('authorization', 'Bearer owner');
    return real(`http://${HOST}${u.pathname}${u.search}`, { ...o, headers: h }); }
  return Response.json({}, { status: 503 });
};
for (const k of ['log', 'warn', 'error']) console[k] = (...a) => logs.push(a.map(x => x instanceof Error ? x.stack : typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
const { __setIdTokenVerifierForTests: setV } = await import('../../api/_auth.js'), { __resetLimitsForTests: free } = await import('../../api/recovery.js');
setV(t => { let p; try { p = pay(t); } catch { throw Object.assign(new Error('x'), { code: 'auth/argument-error' }); } return { uid: p.user_id, ...p }; });

const CDN = 'https://www.gstatic.com/firebasejs/10.12.0/', handlers = {}, urls = [];
const FB = { 'fb/firebase-database.js': `export * from '${CDN}firebase-database.js'; import { getDatabase as g, connectDatabaseEmulator as c } from '${CDN}firebase-database.js';
    export const getDatabase = a => { const d = g(a), s = JSON.parse(localStorage.__sess || 'null') || { sub: localStorage.__uid, user_id: localStorage.__uid }; c(d, '127.0.0.1', ${PORT}, { mockUserToken: s }); return d; };`,
  'fb/firebase-auth.js': `let me = null; const L = [], KEY = '__sess', enc = o => btoa(unescape(encodeURIComponent(JSON.stringify(o)))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
    const sess = () => JSON.parse(localStorage.getItem(KEY) || 'null'), user = s => s && { uid: s.user_id, isAnonymous: true, getIdToken: async () => enc({ alg: 'none', typ: 'JWT' }) + '.' + enc(s) + '.', getIdTokenResult: async () => ({ claims: s }) };
    const A = { get currentUser() { return me; } }, tell = () => L.forEach(f => f(me)); window.__switch = () => { me = user(sess()); tell(); };   // what Firebase does in a second tab
    export const getAuth = () => A;
    export const signInAnonymously = async () => { localStorage.__anon = +(localStorage.__anon || 0) + 1; const s = await (await fetch('/fb/anon?uid=' + localStorage.__uid + (localStorage.__anon > 1 ? 'n' + localStorage.__anon : ''))).json(); const swap = sess()?.user_id !== s.user_id && window.__hadDb; localStorage.setItem(KEY, JSON.stringify(s)); me = user(s); tell(); return { user: me }; };
    export const signInWithCustomToken = async (a, token) => { const r = await fetch('/fb/custom', { method: 'POST', body: token }); if (!r.ok) throw new Error('auth/network-request-failed'); const s = await r.json(), same = me?.uid === s.user_id; localStorage.setItem(KEY, JSON.stringify(s)); me = user(s); if (!same) tell(); return { user: me }; };
    export const signOut = async () => { localStorage.removeItem(KEY); me = null; tell(); };
    export const onAuthStateChanged = (a, f) => { L.push(f); (async () => { const s = sess(); if (s && !me) { const r = await fetch('/fb/alive?uid=' + s.user_id + '&at=' + s.auth_time).then(r => r.json(), () => true); if (r) me = user(s); else localStorage.removeItem(KEY); } f(me); })(); return () => { L.splice(L.indexOf(f), 1); }; };` };
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', png: 'image/png', json: 'application/json' };
const srv = http.createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x'), p = u.pathname.slice(1) || 'index.html'; urls.push(q.url);
  let body = ''; if (q.method === 'POST') for await (const c of q) body += c;
  const js = (c, o) => { r.writeHead(c, { 'content-type': 'application/json' }); r.end(JSON.stringify(o)); };
  if (p === 'fb/anon') return js(200, session(u.searchParams.get('uid')));
  if (p === 'fb/alive') return js(200, !(ended[u.searchParams.get('uid')] > +u.searchParams.get('at')));
  if (p === 'fb/custom') { const c = accept(body), late = lateSignIn; lateSignIn = 0; return c ? js(200, session(c.uid, sec() + late, { ...c.claims, firebase: { sign_in_provider: 'custom', identities: {} } })) : js(400, {}); }
  if (p.startsWith('api/')) { const f = p.slice(4); if (!/^[\w-]+$/.test(f) || !existsSync(new URL(`api/${f}.js`, ROOT))) return js(404, {});
    handlers[f] ??= (await import(`../../api/${f}.js`)).default;
    const res = { setHeader: (k, v) => r.setHeader(k, v), getHeader: k => r.getHeader(k), status(c) { r.statusCode = c; return res; }, json(b) { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(b)); return res; }, end: x => r.end(x) };
    let parsed = body; try { parsed = body ? JSON.parse(body) : undefined; } catch { /* the handler decides */ }
    try { await handlers[f]({ method: q.method, headers: q.headers, query: Object.fromEntries(u.searchParams), body: parsed, url: q.url, socket: q.socket }, res); } catch (e) { js(500, { error: String(e.message) }); }
    return; }
  let b = FB[p]; if (!b) { const f = new URL(p, ROOT); b = !p.includes('..') && existsSync(f) ? readFileSync(f) : null; } if (!b) { r.writeHead(404); return r.end(); }
  if (p === 'app.js') b = String(b).replaceAll(CDN + 'firebase-database.js', '/fb/firebase-database.js').replaceAll(CDN + 'firebase-auth.js', '/fb/firebase-auth.js');
  r.writeHead(200, { 'content-type': mime[p.split('.').pop()] || 'text/plain', 'cache-control': 'no-cache' }); r.end(b);
});
await new Promise(r => srv.listen(0, '127.0.0.1', r)); const BASE = `http://localhost:${srv.address().port}`;
for (let i = 0; ; i++) { try { await real(`http://${HOST}/.json?ns=${NS}`); break; } catch (e) { if (i > 80) throw e; await sl(250); } }
const put = await real(`http://${HOST}/.settings/rules.json?ns=${NS}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: readFileSync(new URL('firebase-rules.json', ROOT), 'utf8') }); if (!put.ok) { print('ABORT rules refused'); process.exit(4); }

let lateSignIn = 0; let good = 0, bad = 0; const errs = [], codes = [], leaks = [];
const br = await chromium.launch({ executablePath: process.env.BETA_CHROME });
const until = async (f, ms = 9000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await f()) return true; } catch { /* page is reloading */ } await sl(120); } return false; };
const mk = () => { const c = newCode(); codes.push(c); return c; };
const PIC = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
let k = 0;
/** A synthetic person with families in the database. code: already enrolled. */
async function person({ code = true, families = 1, mate = true, photo = false } = {}) {
  const i = ++k, u = `synUser${i}x`, m = `synMate${i}x`, g = Array.from({ length: families }, (_, n) => String(600000 + i * 10 + n)), c = code ? mk() : null, d = {};
  for (const [n, id] of g.entries()) { d[`groups/${id}`] = { info: { name: `משפחה ${i}-${n + 1}`, code: id }, members: { [u]: { id: u, userId: u, name: 'דנה', displayName: 'דנה', avatarType: photo ? 'photo' : 'emoji', avatarValue: photo ? PIC : '🦊', role: 'member', joined: 1 }, ...(mate ? { [m]: { id: m, userId: m, name: 'רון', displayName: 'רון', avatarType: 'emoji', avatarValue: '🐻', role: 'member', joined: 1 } } : {}) }, items: { a: { name: `חלב ${i}`, qty: 2, ts: 1 }, b: { name: `לחם ${i}`, qty: 1, bought: true, ts: 2 } } }; d[`favorites/${id}/a`] = { name: `חלב ${i}` }; }
  d[`users/${u}`] = { userId: u, displayName: 'דנה', groupId: g[0], groups: Object.fromEntries([...g.map((id, n) => [id, { groupId: id, groupName: `משפחה ${i}-${n + 1}`, role: 'member', joinedAt: 10 - n }]), ['499999', { groupId: '499999', groupName: 'ישנה', joinedAt: 99 }]]) };
  if (mate) d[`users/${m}`] = { userId: m, displayName: 'רון', groupId: g[0], groups: { [g[0]]: { groupId: g[0], groupName: `משפחה ${i}-1`, joinedAt: 5 } } };
  d[`manualPrices/${g[0]}/7290000000017/x`] = { price: 5, name: 'גבינה', submittedByUserId: u, submittedAt: new Date().toISOString() }; d[`userPriceOverrides/${u}/7290000000017/x`] = { overridePrice: 4, updatedAt: '2026-12-01T00:00:00Z' };
  if (c) { d[`recoveryCodes/${sha(c)}`] = { uid: u, createdAt: Date.now() - 864e5 }; d[`userRecovery/${u}`] = { hash: sha(c), createdAt: Date.now() - 864e5, how: 'enroll' }; }
  await own('PATCH', '', d); return { u, m, g, c, i };
}
/** One device. as: the uid whose session and local copy it has; otherwise a new phone. */
async function device(as, { fam, name = 'דנה', at = sec() - 3600, opt = {}, ls = {}, init } = {}) {
  const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, locale: 'he-IL', serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'], ...opt }), fresh = `synTmp${++k}x`;
  const store = { __uid: as || fresh, ...(as ? { __sess: JSON.stringify(session(as, at)), fsl_v2: JSON.stringify({ myName: name, myId: as, groupId: fam, groupName: 'משפחה' }), fsl_uid: as, activeGroupId: fam, fsl_profile: JSON.stringify({ displayName: name, avatarType: 'emoji', avatarValue: '🦊' }) } : {}), ...ls };
  if (init) await ctx.addInitScript(init);
  await ctx.addInitScript(s => { if (!localStorage.__seeded) { for (const [a, b] of Object.entries(s)) localStorage[a] = b; localStorage.__seeded = 1; } }, store);
  const p = await ctx.newPage(); p.setDefaultTimeout(9000);
  p.on('pageerror', e => errs.push(e.message.slice(0, 200))); p.on('console', m => logs.push(m.text())); p.on('request', q => urls.push(q.url()));
  const d = { ctx, p, uid: as || fresh, view: v => p.waitForSelector(`#recovery-overlay.show[data-view="${v}"]`), rc: b => p.locator(`#recovery-overlay [data-rc="${b}"]`).first().click(), text: () => p.locator('#recovery-overlay .modal').innerText(), ls: key => p.evaluate(x => localStorage.getItem(x), key), all: () => p.evaluate(() => Object.entries(localStorage).flat().join('|')),
    settings: async () => { await p.evaluate(() => openAccountSheet()); }, sess: async () => JSON.parse(await d.ls('__sess') || 'null'),
    /** types the last four of the code on the screen and confirms; returns the code */
    save: async action => { const c = (await p.locator('.rc-code span').allInnerTexts()).join(''); codes.push(c); await d.rc('saved'); await d.view('confirm'); await p.fill('#rc-last4', c.slice(-4).toLowerCase()); await p.check('#rc-ack'); if (action) await d.rc(action); return c; },
    enter: async code => { await p.fill('#rc-code-in', code); await d.rc('next'); },
    /** the whole recovery up to the last confirmation */
    recover: async code => { await d.enter(code); await d.view('warn'); await d.rc('next'); await d.view('code'); return d.save('recoverNow'); },
    open: async () => { await p.goto(BASE); await p.waitForSelector('#splash-overlay', { state: 'hidden' }).catch(() => {}); return d; },
    entry: async () => { await p.waitForSelector('#setup-screen.active'); await p.click('#stab-have'); await p.click('#have-code-btn'); await d.view('entry'); }, main: () => p.waitForSelector('#main-screen.active') };
  return d;
}
const item = (d, text) => d.p.locator('#list-content .item-name', { hasText: text }).first().waitFor();
const shot = async (d, n) => { if (SHOTS) { await sl(350); await d.p.screenshot({ path: `${SHOTS}/${n}.png` }); } };
const later = u => own('PUT', `sessionCutoff/${u}`, sec() - 1000);       // as if the last recovery was long ago
const tree = async x => JSON.stringify(await Promise.all([...x.g.flatMap(g => [`groups/${g}/items`, `groups/${g}/info`, `favorites/${g}`]), `manualPrices/${x.g[0]}`, `userPriceOverrides/${x.u}`].map(q => own('GET', q))));
const member = async (x, g = x.g[0]) => { const v = await own('GET', `groups/${g}/members/${x.u}`); return [v?.displayName, v?.avatarType, v?.avatarValue].join(); };

const S = {
  async S1(ck) {   // first code
    const x = await person({ code: false }), d = await (await device(x.u, { fam: x.g[0] })).open(); await d.main(); await item(d, `חלב ${x.i}`);
    await d.p.click('#hdr-grp-pill'); await until(async () => (await d.p.innerText('#acc-status')) === 'עדיין לא נוצר'); ck('U1 settings row says no code yet', await d.p.innerText('#acc-status') === 'עדיין לא נוצר'); await d.p.locator('#acc-open-btn').scrollIntoViewIfNeeded(); await shot(d, '01-settings');
    await d.p.click('#acc-open-btn'); await d.view('none'); await shot(d, '02-none'); await d.rc('create'); await d.view('intro'); await shot(d, '03-intro'); await d.rc('next'); await d.view('code'); await shot(d, '04-code');
    const shown = (await d.p.locator('.rc-code span').allInnerTexts()).join(''); codes.push(shown); await d.rc('copy'); ck('X3 copy puts the code on the clipboard', await until(async () => await d.p.evaluate(() => navigator.clipboard.readText()) === formatCode(shown)));
    await d.p.evaluate(() => closeOL2('recovery-overlay')); await d.p.waitForSelector('#app-confirm-overlay.show'); await shot(d, '05-leave-question'); await d.p.click('#app-confirm-cancel'); ck('X3 Back asks before a shown code is lost; staying keeps it', (await d.p.locator('.rc-code span').allInnerTexts()).join('') === shown);
    await d.rc('saved'); await d.view('confirm'); ck('U4 cannot go on without the acknowledgment', await d.p.locator('[data-rc="activate"]').isDisabled()); await d.p.check('#rc-ack'); await d.p.fill('#rc-last4', '2222'); await d.rc('activate'); ck('U4 wrong last four characters are refused and nothing is written', /לא מתאימים/.test(await d.text()) && await own('GET', `userRecovery/${x.u}`) === null); await shot(d, '06-confirm');
    await d.p.fill('#rc-last4', shown.slice(-4)); await d.rc('activate'); await d.view('active'); await shot(d, '07-active'); ck('the code is active and only its hash is stored', (await own('GET', `userRecovery/${x.u}`)).hash === sha(shown)); await d.rc('done');
    ck('M3 no reminder once a code exists', await d.p.locator('#account-strip').isHidden()); await d.settings(); await d.view('have'); await shot(d, '08-have'); await d.rc('history'); await d.view('history'); ck('U1 history shows the event', /נוצר קוד שחזור/.test(await d.text()));
  },
  async S2(ck) {   // new phone: everything comes back; old phone is out
    const x = await person({ families: 2, photo: true }), before = await tree(x), pic = await member(x), old = await (await device(x.u, { fam: x.g[0] })).open(); await old.main(); await item(old, `חלב ${x.i}`);
    const mate = await (await device(x.m, { fam: x.g[0], name: 'רון' })).open(); await mate.main(); const kept = await member(x);
    const key = 'ab'.repeat(32); await own('PATCH', '', { [`userAgentTokens/${x.u}`]: { token: key, createdAt: 1 }, [`agentTokens/${key}`]: { uid: x.u } });
    const n = await (await device()).open(); await n.p.waitForSelector('#setup-screen.active'); await n.p.click('#stab-have'); await shot(n, '10-setup-have'); await n.p.click('#have-code-btn'); await n.view('entry');
    const says = async (v, re, t) => { await n.p.fill('#rc-code-in', v); await n.rc('next'); ck(t, await until(async () => re.test(await n.p.innerText('.rc-err')), 4000), await n.p.innerText('.rc-err')); };
    await says('', /הזן את הקוד/, 'U7 empty'); await says('123456', /מספר המשפחה/, 'C2 six digits explained'); await says(x.c.slice(1), /28 תווים/, 'U7 too short'); await says((x.c[0] === '2' ? '3' : '2') + x.c.slice(1), /טעות הקלדה/, 'C1 typing mistake found on the phone'); await says(mk(), /לא תקף/, 'C3 unknown code'); await shot(n, '11-entry-error');
    await n.enter(formatCode(x.c).toLowerCase().replaceAll('-', '  ')); await n.view('warn'); await shot(n, '12-warn'); await n.rc('next'); await n.view('code'); await shot(n, '13-next-code'); const next = await n.save('recoverNow');
    await n.view('success'); await n.main(); await shot(n, '14-success'); const t = await n.text(); ck('U12 both families are listed, the stale entry is not', t.includes(`משפחה ${x.i}-1`) && t.includes(`משפחה ${x.i}-2`) && !t.includes('ישנה'), t); ck('U12 members are shown', t.includes('דנה') && t.includes('רון'));
    ck('D1 same user', (await n.sess()).user_id === x.u); await n.rc('toList'); await item(n, `חלב ${x.i}`); await sl(1500);
    ck('D1 list, favorites and both kinds of prices are unchanged', await tree(x) === before); ck('D3 name and picture survive an empty phone', await member(x) === kept && (await n.ls('fsl_profile')).includes(PIC) === kept.includes(PIC), [pic.slice(0, 20), kept.slice(0, 20), (await member(x)).slice(0, 20)]);
    ck('D2 member counts unchanged', Object.keys(await own('GET', `groups/${x.g[0]}/members`)).length === 2 && Object.keys(await own('GET', `groups/${x.g[1]}/members`)).length === 2); ck('D4 the temporary user left nothing', !JSON.stringify(await own('GET', '')).includes(n.uid));
    ck('A1 the old agent key is gone', await own('GET', `agentTokens/${key}`) === null && await own('GET', `userAgentTokens/${x.u}`) === null);
    await old.p.waitForSelector('#account-screen[data-view="out"].active'); await shot(old, '15-old-phone'); const l = await old.all(); ck('V8 old phone: signed out screen, local copy cleared', !l.includes('דנה') && !l.includes(x.g[0]) && !l.includes('fsl_v2'), l.slice(0, 200)); ck('V8 no trace of the list in the page', !(await old.p.innerText('body')).includes(`חלב ${x.i}`) && !(await old.p.content()).includes(`חלב ${x.i}`));
    await old.p.reload(); await old.p.waitForSelector('#account-screen[data-view="out"].active'); await sl(1200); ck('V8 stays there after a restart, with no new account', await old.ls('__anon') === null && await old.p.isVisible('#account-screen'));
    ck('D7 N1 the family sees the notice', await until(async () => /דנה: החשבון שוחזר/.test(await mate.p.innerText('#account-strip')))); await shot(mate, '16-notice'); await mate.p.click('#account-strip [data-rc="hide"]'); ck('N2 hidden for this member only', await until(async () => !/החשבון שוחזר/.test(await mate.p.innerText('#account-strip'))) && Object.keys(await own('GET', `securityNotices/${x.g[0]}`)).length === 1); await mate.p.reload(); await mate.main(); await sl(2000); ck('N2 stays hidden after a restart', await mate.p.locator('#account-strip').isHidden());
    ck('N1 every family was told', !!await own('GET', `securityNotices/${x.g[1]}`));
    await old.p.click('#account-screen [data-rc="enterCode"]'); await old.view('entry'); await old.enter(next); ck('I9 second recovery at once: asked to wait', await until(async () => /לפני רגע/.test(await old.p.innerText('.rc-err')))); await shot(old, '17-wait'); await old.enter(x.c); ck('C3 the used code answers like an unknown one', await until(async () => /לא תקף/.test(await old.p.innerText('.rc-err'))));
    await later(x.u); await old.recover(next); await old.view('success'); ck('I9 later it works, and the first new phone is out', (await old.sess()).user_id === x.u && await until(async () => n.p.isVisible('#account-screen[data-view="out"]')));
  },
  async S3(ck) {   // the reply is lost, on the same screen
    const x = await person(), d = await (await device()).open(); await d.entry(); let hits = 0; await d.ctx.route('**/api/recovery', async r => { if (r.request().postDataJSON().op === 'recover' && ++hits === 1) { await r.fetch(); return r.abort(); } return r.continue(); });
    const next = await d.recover(x.c); await d.view('cut'); await shot(d, '20-cut'); const h = (await own('GET', `userRecovery/${x.u}`)).hash, local = await d.all(); ck('I2 the change was made once; the phone holds only hashes', h === sha(next) && !local.includes(x.c) && !local.includes(next)); const events = Object.keys(await own('GET', `accountEvents/${x.u}`)).length;
    await d.rc('retry'); await d.view('success'); ck('I2 retry brings the same user, no second change', (await d.sess()).user_id === x.u && (await own('GET', `userRecovery/${x.u}`)).hash === h && Object.keys(await own('GET', `accountEvents/${x.u}`)).length === events);
  },
  async S4(ck) {   // the reply is lost and the app closes
    const x = await person(), d = await (await device()).open(); await d.entry(); let hits = 0; await d.ctx.route('**/api/recovery', async r => { if (r.request().postDataJSON().op === 'recover' && ++hits === 1) { await r.fetch(); return r.abort(); } return r.continue(); });
    await d.recover(x.c); await d.view('cut'); await d.p.reload(); await d.entry(); ck('U11 says that a recovery was interrupted', /נקטע/.test(await d.text())); await shot(d, '21-interrupted'); await d.enter(x.c); await d.view('success'); ck('I3 the old code typed again on the same phone finishes it', (await d.sess()).user_id === x.u);
  },
  async S5(ck) {   // more than ten minutes later
    const x = await person(), d = await (await device()).open(); await d.entry(); let hits = 0; await d.ctx.route('**/api/recovery', async r => { if (r.request().postDataJSON().op === 'recover' && ++hits === 1) { await r.fetch(); return r.abort(); } return r.continue(); });
    const next = await d.recover(x.c); await d.view('cut'); await d.p.evaluate(() => { const p = JSON.parse(localStorage.fsl_recovery_pending); p.at -= 11 * 60_000; localStorage.fsl_recovery_pending = JSON.stringify(p); }); const rec = await own('GET', `recoveryCodes/${sha(x.c)}`); await own('PATCH', `recoveryCodes/${sha(x.c)}`, { usedAt: rec.usedAt - 11 * 60_000 }); await later(x.u);
    await d.p.reload(); await d.entry(); await d.enter(x.c); ck('I4 the old code is refused and the new one is suggested', await until(async () => /השתמש בקוד החדש/.test(await d.p.innerText('.rc-err')))); await d.recover(next); await d.view('success'); ck('I4 the new code brings the user back', (await d.sess()).user_id === x.u);
  },
  async S6(ck) {   // no connection before the change
    const x = await person(), d = await (await device()).open(); await d.entry(); let hits = 0; await d.ctx.route('**/api/recovery', r => r.request().postDataJSON().op === 'recover' && ++hits === 1 ? r.abort() : r.continue());
    const next = await d.recover(x.c); await d.view('cut'); ck('I1 nothing changed, the old code is still the active one', (await own('GET', `userRecovery/${x.u}`)).hash === sha(x.c)); await d.rc('retry'); await d.view('success'); ck('I1 retry succeeds with the code that was saved', (await own('GET', `userRecovery/${x.u}`)).hash === sha(next));
    const y = await person(), e = await (await device()).open(); await e.entry(); await e.enter(y.c); await e.view('warn'); await e.rc('next'); await e.view('code'); await e.p.reload(); await e.entry(); ck('I1 closing before the confirmation changes nothing', (await own('GET', `userRecovery/${y.u}`)).hash === sha(y.c) && !/נקטע/.test(await e.text()));
  },
  async S7(ck) {   // replacement of a lost code
    const x = await person(), d = await (await device(x.u, { fam: x.g[0], init: () => { const D = Date, s = 5 * 864e5; Date = class extends D { constructor(...a) { a.length ? super(...a) : super(D.now() + s); } static now() { return D.now() + s; } }; } })).open(); await d.main();
    const mate = await (await device(x.m, { fam: x.g[0], name: 'רון' })).open(); await mate.main(); await d.settings(); await d.view('have'); await d.rc('lost'); await d.view('lost'); ck('U16 the family will be told', /נודיע לבני המשפחה/.test(await d.text())); await shot(d, '30-lost'); await d.rc('ask'); await d.view('waiting'); await shot(d, '31-waiting');
    ck('P2 the wait follows the server, not a phone clock that is five days ahead', /3 ימים|2 ימים/.test(await d.text()), await d.text()); ck('N1 the family is told', await until(async () => /התבקשה החלפה/.test(await mate.p.innerText('#account-strip')))); await d.rc('close'); ck('the user sees it too', await until(async () => /בקשה להחלפת קוד פתוחה/.test(await d.p.innerText('#account-strip')))); await shot(d, '32-strip-pending');
    await d.settings(); await d.view('waiting'); await d.rc('cancelAsk'); await d.view('have'); ck('P3 cancelled, old code still active', /בוטלה/.test(await d.text()) && await own('GET', `recoveryReplace/${x.u}`) === null && (await own('GET', `userRecovery/${x.u}`)).hash === sha(x.c));
    await d.rc('lost'); await d.view('lost'); await d.rc('ask'); await d.view('waiting'); await own('PUT', `recoveryReplace/${x.u}`, { at: Date.now() - 73 * 36e5 }); await d.p.reload(); await d.main(); await d.settings(); await d.view('ready'); await shot(d, '33-ready');
    let hits = 0; await d.ctx.route('**/api/recovery', async r => { if (r.request().postDataJSON().op === 'replaceComplete' && ++hits === 1) { await r.fetch(); return r.abort(); } return r.continue(); }); await d.rc('makeNew'); await d.view('code'); const c = await d.save('activate'); await d.view('lost-reply'); await shot(d, '34-reply-lost'); await d.p.reload(); await d.main(); await d.settings(); await d.view('have');
    ck('P4 a lost answer is settled from the server', /הקוד האחרון שיצרת פעיל/.test(await d.text()) && (await own('GET', `userRecovery/${x.u}`)).hash === sha(c) && await own('GET', `recoveryCodes/${sha(x.c)}`) === null);
    await own('PUT', `recoveryReplace/${x.u}`, { at: Date.now() - 11 * 864e5 }); await d.p.reload(); await d.main(); await d.settings(); await d.view('have'); ck('U19 an expired request is explained', /הבקשה פגה/.test(await d.text()));
  },
  async S8(ck) {   // reminders
    const x = await person({ code: false, mate: false }), d = await (await device(x.u, { fam: x.g[0] })).open(); await d.main(); await item(d, `חלב ${x.i}`); ck('U21 sole member: clearer text', await until(async () => /אין עוד חברים/.test(await d.p.innerText('#account-strip')), 14000)); await shot(d, '40-reminder'); await item(d, `חלב ${x.i}`); await d.p.fill('#new-item-input', 'ביצים'); await d.p.click('[data-testid="add-item-btn"]'); await item(d, 'ביצים'); ck('M2 the list works while the reminder is shown', true);
    await d.p.click('#account-strip [data-rc="later"]'); ck('U21 dismissed', await d.p.locator('#account-strip').isHidden()); await d.p.reload(); await d.main(); await sl(9500); ck('M1 not again the same day', await d.p.locator('#account-strip').isHidden());
    await own('PUT', `recoveryRollout`, { enroll: 'all', recover: 'all' }); const set = days => d.p.evaluate(([u, n]) => { localStorage['fsl_reminder_' + u] = JSON.stringify({ last: Date.now() - n * 864e5, shown: 1 }); }, [x.u, days]); await set(7.1); await d.p.reload(); await d.main(); await d.p.waitForTimeout(6000); await d.p.click('#new-item-input'); await sl(4500); ck('M2 not while typing', await d.p.locator('#account-strip').isHidden()); await d.p.reload(); await d.main(); ck('M1 again after seven days', await until(() => d.p.locator('#account-strip').isVisible(), 14000)); await d.p.click('#account-strip [data-rc="create"]'); await d.view('none'); ck('U21 opens the code screen', true);
  },
  async S9(ck) {   // identity lost; only local settings lost
    const x = await person({ families: 2 }), d = await (await device(x.u, { fam: x.g[1] })).open(); await d.main(); await sl(800); await d.p.evaluate(() => { localStorage.removeItem('fsl_v2'); localStorage.removeItem('fsl_profile'); localStorage.removeItem('activeGroupId'); }); const m = await member(x, x.g[1]); await d.p.reload(); await d.main(); await item(d, `חלב ${x.i}`); await sl(1200);
    ck('only settings lost: the last family opens by itself, name and picture unchanged', JSON.parse(await d.ls('fsl_v2')).groupId === x.g[1] && await member(x, x.g[1]) === m); await d.p.evaluate(() => localStorage.removeItem('__sess')); await d.p.reload(); await d.p.waitForSelector('#account-screen[data-view="gone"].active'); await shot(d, '50-gone'); await sl(800);
    ck('U15 lost identity: explanation, no empty list, no automatic new account', await d.ls('__anon') === null && !(await d.all()).includes('דנה')); await d.p.click('#account-screen [data-rc="enterCode"]'); await d.view('entry'); await d.recover(x.c); await d.view('success'); ck('U15 the code brings the user back', (await d.sess()).user_id === x.u);
    const y = await person(), e = await (await device(y.u, { fam: y.g[0], at: 100 })).open(); await e.main(); ended[y.u] = 200; await e.p.reload(); await e.p.waitForSelector('#account-screen[data-view="gone"].active'); await e.p.evaluate(() => { localStorage.__uid = 'synFresh1x'; }); await e.p.click('#account-screen [data-rc="newFamily"]'); await e.p.waitForSelector('#app-confirm-overlay.show'); await e.p.click('#app-confirm-ok'); await e.p.waitForSelector('#setup-screen.active'); ck('U14 a new start only by choice, as another user', await until(async () => (await e.sess())?.user_id && (await e.sess()).user_id !== y.u)); ck('the old account is untouched', !!await own('GET', `groups/${y.g[0]}/members/${y.u}`));
  },
  async S10(ck) {  // a phone that already has another account
    const x = await person(), y = await person({ code: false }), d = await (await device(y.u, { fam: y.g[0] })).open(); await d.main(); await d.p.evaluate(() => openRecoveryEntry()); await d.view('entry'); await d.enter(x.c); await d.view('own'); await shot(d, '55-own'); ck('D5 stopped; nothing changed on either account', (await own('GET', `userRecovery/${x.u}`)).hash === sha(x.c) && (await d.sess()).user_id === y.u); await d.rc('ownCreate'); await d.view('none'); ck('U22 offers a code for this account', true);
    const z = await person(), e = await (await device(z.u, { fam: z.g[0] })).open(); await e.main(); await sl(5500); await e.p.evaluate(q => { localStorage.priceEditQueue_v2 = JSON.stringify([{ id: 'q1', uid: q.u, groupId: q.g[0], kind: 'family', barcode: '7290000000024', key: 'k1', data: { price: 3, submittedByUserId: q.u }, at: Date.now() }]); }, z);
    await e.settings(); await e.view('have'); await e.rc('otherAccount'); await e.view('entry'); await e.recover(x.c); await e.view('success'); await e.rc('toList'); await sl(6500); ck('D1 with a code the phone may change accounts', (await e.sess()).user_id === x.u); ck('O1 O10 the price of the previous account is not sent by the new one, and is kept', await own('GET', `manualPrices/${z.g[0]}/7290000000024`) === null && (await e.ls('priceEditQueue_v2')).includes(z.u)); ck('the first account is intact', await member(z) === 'דנה,emoji,🦊');
  },
  async S11(ck) {  // the old phone left a family
    const x = await person({ families: 2, photo: true }), d = await (await device(x.u, { fam: x.g[0] })).open(); await d.main(); await item(d, `חלב ${x.i}`); await sl(700); const m = await member(x); await d.p.click('#hdr-grp-pill'); await d.p.evaluate(() => { confirmLeaveGroup(); }); await d.p.waitForSelector('#app-confirm-overlay.show'); await d.p.click('#app-confirm-ok'); await until(async () => await member(x) === ',,');
    ck('leaving is recorded in the same change', typeof (await own('GET', `groups/${x.g[0]}/left/${x.u}`)) === 'number' && await own('GET', `users/${x.u}/groups/${x.g[0]}`) === null); ck('U4 the other family opens after leaving', await until(async () => JSON.parse(await d.ls('fsl_v2') || '{}').groupId === x.g[1]));
    await sl(1200); const n = await (await device()).open(); await n.entry(); await n.recover(x.c); await n.view('success'); await shot(n, '60-undo'); ck('U13 offers to return', /נראה שעזבו/.test(await n.text())); await n.rc('undoYes'); ck('D6 back in the family with the same name and picture', await until(async () => await member(x) === m), await member(x)); ck('D6 the family is in the list again', await until(async () => !!await own('GET', `users/${x.u}/groups/${x.g[0]}`)));
  },
  async S12(ck) {  // offline prices
    const q = x => JSON.stringify([{ id: 'q1', uid: x.u, groupId: x.g[0], kind: 'family', barcode: '7290000000024', key: 'k1', data: { price: 3, submittedByUserId: x.u }, at: Date.now() }]);
    const x = await person(), d = await (await device(x.u, { fam: x.g[0], at: 100, ls: { priceEditQueue_v2: q(x) } })); await own('PUT', `sessionCutoff/${x.u}`, sec() - 1000); await d.open(); await d.p.waitForSelector('#account-screen[data-view="out"].active'); await sl(5000); ck('O8 cut-off phone: the waiting price is cleared, not sent', await d.ls('priceEditQueue_v2') === null && await own('GET', `manualPrices/${x.g[0]}/7290000000024`) === null);
    const y = await person(), e = await (await device(y.u, { fam: y.g[0], at: 100, ls: { priceEditQueue_v2: q(y) } })); ended[y.u] = 200; await e.open(); await e.p.waitForSelector('#account-screen[data-view="gone"].active'); await e.p.click('#account-screen [data-rc="enterCode"]'); await e.view('entry'); await e.recover(y.c); await e.view('success'); ck('O9 same user back on the same phone: the price is sent', await until(async () => (await own('GET', `manualPrices/${y.g[0]}/7290000000024/k1`))?.price === 3, 12000));
  },
  async S16(ck) {  // late sign-in; no connection after lost settings; two tabs; a later cut-off after a failed attempt
    const x = await person(), d = await (await device()).open(); await d.entry(); lateSignIn = 200; const nx = await d.recover(x.c); await d.view('cut'); ck('W2 a sign-in after the deadline is not shown as success', await d.ls('fsl_recovered') === null && await d.sess() === null);
    await d.rc('retry'); await d.view('success'); ck('W2 retry: signed in, families back, one change', (await d.sess()).user_id === x.u && (await own('GET', `userRecovery/${x.u}`)).hash === sha(nx));
    const y = await person(), e = await (await device(y.u, { fam: y.g[0] })).open(); await e.main(); await sl(500); await e.p.evaluate(() => ['fsl_v2', 'fsl_profile', 'activeGroupId'].forEach(k => localStorage.removeItem(k))); await e.p.addInitScript(() => { const W = WebSocket; window.WebSocket = function (...a) { if (!window.__net) throw new Error('offline'); return new W(...a); }; }); await e.ctx.route(u => u.host === HOST || u.pathname.includes('.lp'), r => r.abort()); await e.p.reload(); await e.p.waitForSelector('#recovery-overlay.show[data-view="load-fail"]', { timeout: 20000 }); ck('U15 no connection: asks to try again, no empty start screen', !(await e.p.isVisible('#setup-screen.active')) && /לטעון/.test(await e.text()) && !/השחזור הצליח/.test(await e.text()));
    const z = await person(), v = await person({ code: false }), a = await (await device(v.u, { fam: v.g[0] })).open(); await a.main(); const t2 = await a.ctx.newPage(); await t2.goto(BASE); await t2.waitForSelector('#main-screen.active'); await t2.evaluate(() => { window.__same = 1; }); await a.p.evaluate(s => { localStorage.setItem('__sess', s); localStorage.removeItem('fsl_v2'); }, JSON.stringify(session(z.u, sec()))); await t2.evaluate(() => window.__switch()); ck('O10 another tab starts again when the account changes', await until(async () => await t2.evaluate(() => window.__same === undefined && document.querySelector('#main-screen.active') !== null)));
  },
  async S13(ck) {  // dark, small phone, large text
    for (const [n, opt, css] of [['dark', { viewport: { width: 320, height: 568 } }, ''], ['large', { viewport: { width: 360, height: 640 } }, 'html{zoom:2}']]) {
      const x = await person(), d = await (await device(null, { opt, ls: n === 'dark' ? { theme: 'dark' } : {} })).open(); if (css) await d.p.addStyleTag({ content: css }); const fits = () => d.p.evaluate(() => { const b = document.querySelector('#recovery-overlay .modal'), r = b.getBoundingClientRect(); return b.scrollWidth <= b.clientWidth + 1 && r.left >= -1 && r.right <= innerWidth * (parseFloat(getComputedStyle(document.documentElement).zoom) || 1) + 2; });
      await d.p.waitForSelector('#setup-screen.active'); ck(`X2 ${n}: three choices fit`, await d.p.evaluate(() => { const t = document.querySelector('.setup-tabs'); return t.scrollWidth <= t.clientWidth + 1; })); await shot(d, `70-${n}-setup`); await d.entry(); const ok = [await fits()]; await shot(d, `71-${n}-entry`); await d.enter(x.c); await d.view('warn'); ok.push(await fits()); await d.rc('next'); await d.view('code'); ok.push(await fits()); await shot(d, `72-${n}-code`); await d.save(); ok.push(await fits()); await d.p.locator('[data-rc="recoverNow"]').scrollIntoViewIfNeeded(); await shot(d, `73-${n}-confirm`); ck(`X2 ${n}: nothing is cut sideways`, ok.every(Boolean), ok); await d.rc('recoverNow'); await d.view('success'); ck(`X2 ${n}: works to the end`, true);
    }
    const x = await person(), d = await (await device()).open(); await d.entry(); const a = await d.p.evaluate(() => { const m = document.querySelector('#recovery-overlay .modal'); return [m.getAttribute('role'), m.getAttribute('aria-modal'), document.getElementById(m.getAttribute('aria-labelledby')).textContent, document.querySelector('label[for=rc-code-in]').textContent, document.activeElement.id, document.querySelector('.rc-err').getAttribute('role'), document.querySelector('#recovery-overlay').dir]; }); ck('X2 names for a screen reader, direction', JSON.stringify(a) === JSON.stringify(['dialog', 'true', 'הזן את קוד השחזור שלך', 'קוד שחזור', 'rc-code-in', 'alert', 'rtl']), a); ck('X1 no language selector', !(await d.p.content()).match(/English|lang-select/));
  },
  async S14(ck) {  // the first screen, for someone without a code
    const d = await (await device()).open(); await d.p.waitForSelector('#setup-screen.active'); await d.p.fill('#cn-name', 'אמא'); await d.p.fill('#cn-group', 'בדיקה'); await d.p.click('button[onclick="createGroup()"]'); await d.p.waitForFunction(() => document.querySelector('#main-screen.active,#profile-screen.active')); let g; await until(async () => (g = Object.keys(await own('GET', `users/${d.uid}/groups`) || {})[0])); ck('U4 a new user creates a family as before', /^\d{6}$/.test(g || ''), g);
    if (await d.p.isVisible('#profile-screen.active')) await d.p.locator('#profile-screen .btn-p').first().click(); await d.main(); await d.p.evaluate(() => { copyCode(); }); let inv; await until(async () => (inv = Object.values(await own('GET', 'groupInvites') || {}).find(v => v.g === g))); ck('V5 an invitation carries the server time', Math.abs(inv?.at - Date.now()) < 60000);
    await d.p.evaluate(() => { confirmLeaveGroup(); }); await d.p.waitForSelector('#app-confirm-overlay.show'); await d.p.click('#app-confirm-ok'); await until(async () => await own('GET', `groups/${g}/members/${d.uid}`) === null); ck('U4 leaving the only family returns to the first screen', await until(() => d.p.isVisible('#setup-screen.active'))); ck('and the account is the same one', (await d.sess()).user_id === d.uid);
  },
  async S15(ck) {  // switches off
    const x = await person({ code: false }), y = await person(), d = await (await device(x.u, { fam: x.g[0] })).open(); await d.main(); await d.settings(); await d.view('off'); await shot(d, '80-off'); ck('L2 U1 off: says not available', /עוד לא זמין/.test(await d.text())); await sl(9000); ck('M3 no reminder while off', await d.p.locator('#account-strip').isHidden());
    const n = await (await device()).open(); await n.entry(); await n.enter(y.c); ck('L2 off: a real code does nothing, the screen says not available', await until(async () => /עוד לא זמין/.test(await n.p.innerText('.rc-err'))), await n.p.innerText('.rc-err')); await d.ctx.route('**/api/recovery', r => r.fulfill({ status: 404, body: 'x' })); await d.p.evaluate(() => closeOL2('recovery-overlay')); await d.settings(); await d.view('off'); ck('U3 new page on an old server: not available, no error', true);
  },
};
const only = process.env.ONLY?.split(','), names = Object.keys(S).filter(n => !only || only.includes(n));
async function run(n) { const out = [], b = bad; const ck = (t, ok, d = '') => { ok ? good++ : bad++; out.push(`  ${ok ? '✅' : '❌'} ${t}${ok ? '' : ' — ' + JSON.stringify(d)?.slice(0, 300)}`); }; const t0 = Date.now(); free(); try { await S[n](ck); } catch (e) { ck('stopped', false, e.message.split('\n').slice(0, 4).join(' | ')); } print(`${bad === b || !out.some(x => x.includes('❌')) ? '✅' : '❌'} ${n} (${Math.round((Date.now() - t0) / 1000)} s)`); for (const l of out) if (V || l.includes('❌')) print(l); }
await own('PUT', 'recoveryRollout', { enroll: 'all', recover: 'all' });
const queue = names.filter(n => n !== 'S15'); await Promise.all(Array.from({ length: +process.env.PAR || 5 }, async () => { for (let n; (n = queue.shift());) await run(n); }));
if (names.includes('S15')) { await own('PUT', 'recoveryRollout', { enroll: 'off', recover: 'off' }); await run('S15'); }
const everything = JSON.stringify(await own('GET', '')), places = { database: everything, console: logs.join('\n'), addresses: urls.join('\n') };
for (const [w, t] of Object.entries(places)) { const l = [...new Set(codes)].filter(c => t.includes(c) || t.includes(formatCode(c))); l.length ? bad++ : good++; print(`${l.length ? '❌' : '✅'} C6 none of ${new Set(codes).size} codes appears in the ${w}`); }
const e = [...new Set(errs)]; e.length ? bad++ : good++; print(`${e.length ? '❌' : '✅'} no script errors ${e.join(' | ').slice(0, 600)}`);
print(`\n${good} passed, ${bad} failed`); await br.close(); srv.close(); em.kill(); process.exit(bad ? 1 : 0);
