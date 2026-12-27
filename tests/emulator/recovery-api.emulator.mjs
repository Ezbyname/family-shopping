// tests/emulator/recovery-api.emulator.mjs — the REAL api/recovery.js, _auth.js, prices.js and agent.js on the real rules engine.
// Local emulator only, synthetic data. Usage: node tests/emulator/recovery-api.emulator.mjs <firebase-database-emulator.jar>
// Firebase Authentication is simulated: it checks the server's signature and puts the claims in the session.
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, createVerify, createHash, randomBytes } from 'node:crypto';
const PORT = 9332, EM = `http://127.0.0.1:${PORT}`, P = 'fs-rg04-a-a4e862', DB = `https://${P}-default-rtdb.europe-west1.firebasedatabase.app`, NS = 'demo-r1api';
const em = spawn('java', ['-jar', process.argv[2], '--host', '127.0.0.1', '--port', String(PORT)], { stdio: 'ignore' });
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
for (const k of ['VERCEL_ENV', 'VERCEL_GIT_COMMIT_REF', 'ALLOWED_ORIGINS']) delete process.env[k];
Object.assign(process.env, { FIREBASE_PROJECT_ID: P, FIREBASE_DATABASE_URL: DB, FIREBASE_CLIENT_EMAIL: `synthetic@${P}.iam.gserviceaccount.com`, FIREBASE_PRIVATE_KEY: privateKey });
const real = globalThis.fetch, sl = ms => new Promise(r => setTimeout(r, ms)), sec = () => Math.floor(Date.now() / 1000), enc = o => Buffer.from(JSON.stringify(o)).toString('base64url'), sha = s => createHash('sha256').update(s).digest('hex');
const own = async (m, p, v) => { const r = await real(`${EM}/${p}.json?ns=${NS}`, { method: m, headers: { Authorization: 'Bearer owner' }, body: v === undefined ? undefined : JSON.stringify(v) }); if (!r.ok) throw new Error('owner ' + p + r.status); return r.json(); };
const idTok = (uid, authTime = sec(), claims = {}) => `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ sub: uid, user_id: uid, aud: NS, iss: 'https://securetoken.google.com/' + NS, iat: sec(), exp: sec() + 3600, auth_time: authTime, firebase: { sign_in_provider: 'custom', identities: {} }, ...claims })}.`;
const pay = t => JSON.parse(Buffer.from(t.split('.')[1], 'base64url'));

const F = {}; const net = { writes: 0, adminWrites: 0, ended: [], other: [] };   // F = failures to force
const accept = token => { const [h, p, s] = token.split('.'), c = JSON.parse(Buffer.from(p, 'base64url')); if (!createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, s, 'base64url')) return null; return c.exp + 300 > sec() ? c : null; };
globalThis.fetch = async (input, o = {}) => {
  const u = new URL(String(input)), m = o.method || 'GET';
  if (u.href === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'SA' });
  if (u.host === 'identitytoolkit.googleapis.com') {
    const b = JSON.parse(o.body);
    if (u.pathname.endsWith('signInWithCustomToken')) { if (F.signIn) throw new Error('down'); const c = accept(b.token); return c ? Response.json({ idToken: idTok(c.uid, sec(), c.claims || {}), refreshToken: 'r' }) : Response.json({ error: { message: 'INVALID_CUSTOM_TOKEN' } }, { status: 400 }); }
    if (u.pathname.endsWith('accounts:update')) { if (F.end) return Response.json({}, { status: 500 }); net.ended.push(pay(b.idToken).user_id); return Response.json({}); }
  }
  if (u.origin === DB) {
    const admin = u.searchParams.get('access_token') === 'SA', q = new URLSearchParams({ ns: NS }); if (u.searchParams.get('auth')) q.set('auth', u.searchParams.get('auth'));
    if (admin && m !== 'GET') { net.adminWrites++; return Response.json({}, { status: 401 }); }
    if (F.read && m === 'GET' && u.pathname.includes(F.read)) return Response.json({}, { status: 500 });
    if (m === 'PATCH') { net.writes++; if (F.beforeWrite) { const f = F.beforeWrite; delete F.beforeWrite; await f(); } if (F.noWrite) throw new Error('no network'); }
    const r = await real(EM + u.pathname + '?' + q, { method: m, body: o.body, headers: { ...(admin ? { Authorization: 'Bearer owner' } : {}), ...Object.fromEntries(Object.entries(o.headers || {}).filter(([k]) => /etag|if-match/i.test(k))) } });
    if (m === 'PATCH' && F.lostReply) { await r.text(); throw new Error('reply lost'); }
    return r;
  }
  net.other.push(u.host); throw new Error('NETWORK_BLOCKED ' + u.host);
};
const logs = []; const print = console.log; for (const k of ['log', 'warn', 'error']) { console[k] = (...a) => logs.push(a.map(x => x instanceof Error ? x.stack : typeof x === 'string' ? x : JSON.stringify(x)).join(' ')); }
const { default: recovery, __resetLimitsForTests: free } = await import('../../api/recovery.js');
const { __setIdTokenVerifierForTests: setV } = await import('../../api/_auth.js');
const { default: agent } = await import('../../api/agent.js'); const { default: prices } = await import('../../api/prices.js'); const { default: basket } = await import('../../api/basket-compare.js');
const { userDb, __resetUserTokensForTests: resetTok } = await import('../../api/_firebase-user.js');
setV(t => { if (F.verify) throw Object.assign(new Error('x'), { code: 'app/down' }); let p; try { p = pay(t); } catch { throw Object.assign(new Error('x'), { code: 'auth/argument-error' }); } return { uid: p.user_id, ...p }; });
const bodies = []; const hit = (h, { method = 'POST', body, query = {}, t, ip = randomBytes(4).toString('hex'), headers = {} } = {}) => new Promise((ok, no) => { const r = { status: 200, h: {} }; const res = { setHeader(k, v) { r.h[k.toLowerCase()] = v; return res; }, status(c) { r.status = c; return res; }, json(j) { r.body = j; bodies.push(JSON.stringify(j)); ok(r); return res; }, end() { ok(r); return res; } }; Promise.resolve(h({ method, body, query, headers: { 'x-forwarded-for': ip, ...(t ? { authorization: 'Bearer ' + t } : {}), ...headers }, socket: {} }, res)).catch(no); });
const api = (op, x = {}, t, o = {}) => hit(recovery, { body: { op, ...x }, t, ...o }).then(r => ({ s: r.status, ...r.body }));

let bad = 0, n = 0; const ck = (w, g, want = true) => { n++; if (JSON.stringify(g) === JSON.stringify(want)) { if (process.env.V) print('  ok', w); } else { bad++; print('  FAIL', w, '— got', JSON.stringify(g), 'want', JSON.stringify(want)); } };
const AB = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ', code = () => Array.from(randomBytes(28), b => AB[b & 31]).join(''), claim = () => randomBytes(32).toString('hex');
const codes = []; const mk = () => { const c = code(); codes.push(c); return c; };
let k = 0; const OLD = 864000;
/** A user with a code, two families (one shared), one stale list entry, an agent key and data. */
async function person({ enrolled = true, agentKey = true } = {}) {
  const i = ++k, u = 'u' + i, m = 'm' + i, g1 = String(500000 + i * 2), g2 = String(500001 + i * 2), c = mk(), key = agentKey ? randomBytes(32).toString('hex') : null;
  await own('PATCH', '', { [`groups/${g1}`]: { info: { name: 'S' }, members: { [u]: { id: u, name: 'Dana', avatar: 'x' }, [m]: { id: m, name: 'M' } }, items: { a: { name: 'milk', qty: 2, bought: true } } }, [`groups/${g2}`]: { info: { name: 'S2' }, members: { [u]: { id: u, name: 'Dana' } } },
    [`users/${u}`]: { displayName: 'Dana', groups: { [g1]: { groupName: 'S' }, [g2]: { groupName: 'S2' }, 499999: { groupName: 'gone' } } }, [`favorites/${g1}/f`]: { name: 'f' }, [`manualPrices/${g1}/7290000000017/x`]: { price: 5, name: 'Cheese', chainName: 'Z', submittedByUserId: u, submittedAt: new Date().toISOString() }, [`userPriceOverrides/${u}/7290000000017/x`]: { overridePrice: 4, updatedAt: 'x' }, ...(key ? { [`userAgentTokens/${u}`]: { token: key, createdAt: 1 }, [`agentTokens/${key}`]: { uid: u } } : {}) });
  await own('PUT', 'recoveryRollout/allow/' + u, true);
  const t = idTok(u, sec() - OLD); if (enrolled) { const r = await api('enroll', { next: sha(c) }, t); if (!r.ok) throw new Error('enroll ' + JSON.stringify(r)); }
  return { u, m, g1, g2, c, key, t, mt: idTok(m, sec() - OLD) };
}
const data = async p => JSON.stringify(await Promise.all([`groups/${p.g1}`, `groups/${p.g2}`, `users/${p.u}`, `favorites/${p.g1}`, `manualPrices/${p.g1}`, `userPriceOverrides/${p.u}`].map(x => own('GET', x))));
const recState = async p => JSON.stringify(await Promise.all([`userRecovery/${p.u}`, `sessionCutoff/${p.u}`, `recoveryReplace/${p.u}`, `accountEvents/${p.u}`, `securityNotices/${p.g1}`, `securityNotices/${p.g2}`, `userAgentTokens/${p.u}`].map(x => own('GET', x))));
const works = async c => { const r = await api('check', { code: c }); return r.ok || r.error === 'wait'; };
const oneOf = async (p, a, b) => [await works(a), await works(b)];
const quiet = u => own('PUT', 'sessionCutoff/' + u, sec() - 901);
const clear = () => { for (const f of Object.keys(F)) delete F[f]; free(); };
const T = async (name, fn) => { const b = bad; clear(); try { await fn(); } catch (e) { bad++; n++; print('  ERROR', name, e.message.slice(0, 200)); } clear(); print(bad === b ? '✅' : '❌', name); };

try {
  for (let i = 0; ; i++) { try { await real(EM); break; } catch (e) { if (i > 80) throw e; await sl(200); } }
  const L = await real(`${EM}/.settings/rules.json?ns=${NS}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: readFileSync(new URL('../../firebase-rules.json', import.meta.url), 'utf8') }); if (!L.ok) throw new Error('rules refused');
  await own('PUT', 'recoveryRollout', { enroll: 'list', recover: 'list', allow: { zz: true } });

  await T('Request format, method, session', async () => {
    const p = await person({ enrolled: false });
    for (const b of [undefined, null, 'x{', '[]', [], {}, { op: 'x' }, { op: 'constructor' }, { op: ['enroll'] }, 'x'.repeat(5000)]) ck('body ' + JSON.stringify(b)?.slice(0, 20), (await hit(recovery, { body: b, t: p.t })).status, 400);
    ck('GET', (await hit(recovery, { method: 'GET' })).status, 405); ck('never stored', (await hit(recovery, { body: { op: 'status' }, t: p.t })).h['cache-control'], 'private, no-store, max-age=0');
    for (const x of ['', 'AB', sha('a').toUpperCase(), 5, null, { a: 1 }, sha('a') + '0']) ck('bad next', (await api('enroll', { next: x }, p.t)).s, 400);
    for (const x of ['', '123456', 'O'.repeat(28), 'a'.repeat(28), 5, null, '../' + code().slice(3)]) ck('bad code', (await api('check', { code: x })).s, 400);
    for (const op of ['status', 'enroll', 'replaceRequest', 'replaceCancel', 'replaceComplete']) { ck(op + ' without a session', (await api(op, { next: sha('1') })).s, 401); }
    F.verify = 1; ck('sign-in check unavailable', (await api('status', {}, p.t)).s, 503);
  });
  await T('L1/L2 rollout: list, off, all, separately', async () => {
    const p = await person({ enrolled: false }), q = await person({ enrolled: false }); await own('PUT', 'recoveryRollout/allow/' + q.u, null);
    ck('listed', await api('status', {}, p.t), { s: 200, ok: true, enroll: true, recover: true }); ck('not listed', (await api('status', {}, q.t)).enroll, false);
    for (const op of ['enroll', 'replaceRequest', 'replaceComplete']) ck('not listed ' + op, (await api(op, { next: sha('q') }, q.t)).error, 'not_available');
    await own('PUT', 'recoveryRollout/enroll', 'all'); ck('all', (await api('enroll', { next: sha(q.c) }, q.t)).ok); await own('PUT', 'recoveryRollout/enroll', 'list');
    ck('not listed: code answers like a wrong one', await api('check', { code: q.c }), { s: 403, ok: false, error: 'invalid' }); ck('not listed: recover', (await api('recover', { code: q.c, next: sha(mk()), claim: claim() })).error, 'invalid');
    await own('PUT', 'recoveryRollout/recover', 'off'); ck('off', (await api('check', { code: q.c })).error, 'not_available'); await own('PUT', 'recoveryRollout/recover', 'list');
    await own('PUT', 'recoveryRollout/allow/' + q.u, true); ck('listed again', (await api('check', { code: q.c })).ok);
  });
  await T('C4 enrollment: repeated, second code, twenty at once', async () => {
    const p = await person({ enrolled: false }), a = sha(p.c); ck('first', (await api('enroll', { next: a }, p.t)).ok); const s = await recState(p); ck('same again', (await api('enroll', { next: a }, p.t)).ok); ck('nothing changed', await recState(p), s); ck('another', (await api('enroll', { next: sha(mk()) }, p.t)).error, 'exists');
    const q = await person({ enrolled: false }); const cs = Array.from({ length: 20 }, mk), rs = await Promise.all(cs.map(c => api('enroll', { next: sha(c) }, q.t))); ck('one wins', rs.filter(r => r.ok).length, 1); const ok = await Promise.all(cs.map(works)); ck('its code works, no other', ok, rs.map(r => !!r.ok));
    F.lostReply = 1; const z = await person({ enrolled: false }); ck('reply lost but written: reported as done', (await api('enroll', { next: sha(z.c) }, z.t)).ok);
  });
  await T('C3 wrong, used, replaced and unknown codes: same answer', async () => {
    const p = await person(), nx = mk(); ck('recover', (await api('recover', { code: p.c, next: sha(nx), claim: claim() })).ok); const w = await api('check', { code: mk() }); ck('unknown', w, { s: 403, ok: false, error: 'invalid' }); ck('used', await api('check', { code: p.c }), w); ck('used, recover', await api('recover', { code: p.c, next: sha(mk()), claim: claim() }), w);
  });
  await T('D1/N1 recovery: same user, all families, data unchanged, agent key and old sessions out', async () => {
    const p = await person(); await api('replaceRequest', {}, p.t); const before = await data(p), mBefore = await own('GET', 'groups/' + p.g1 + '/members'); const nx = mk(), r = await api('recover', { code: p.c, next: sha(nx), claim: claim() });
    ck('ok', r.ok); const c = accept(r.token); ck('token: same user', c.uid, p.u); ck('token: 60 s', c.exp - c.iat, 60); ck('token: only the deadline', Object.keys(c.claims), ['rxp']); ck('answer has nothing else', Object.keys(r).sort(), ['ok', 's', 'token']);
    ck('data unchanged', await data(p), before); ck('members unchanged', await own('GET', 'groups/' + p.g1 + '/members'), mBefore); ck('agent key', [await own('GET', 'agentTokens/' + p.key), await own('GET', 'userAgentTokens/' + p.u)], [null, null]); ck('replacement cancelled', await own('GET', 'recoveryReplace/' + p.u), null);
    for (const g of [p.g1, p.g2]) ck('family told ' + g, Object.values(await own('GET', 'securityNotices/' + g)).filter(x => x.type === 'recovered' && x.uid === p.u).length, 1); ck('no notice in a family left long ago', await own('GET', 'securityNotices/499999'), null);
    ck('earlier sign-ins ended', net.ended.includes(p.u)); const dev = idTok(p.u, sec(), c.claims), get = (x, t) => real(`${EM}/${x}.json?ns=${NS}&auth=${t}`).then(r => r.ok); ck('old session', await get('groups/' + p.g1, p.t), false); ck('new session', await get('groups/' + p.g1, dev)); ck('other member', await get('groups/' + p.g1, p.mt));
    ck('late sign-in token', (await api('status', {}, idTok(p.u, c.claims.rxp + 1, c.claims))).s, 401); ck('old session at the recovery address', (await api('status', {}, p.t)).s, 401); ck('new session there', (await api('status', {}, dev)).ok);
    for (const op of ['enroll', 'replaceRequest', 'replaceCancel', 'replaceComplete']) ck('V7 old session: ' + op, (await api(op, { next: sha(mk()) }, p.t)).s, 401);
    ck('codes in the database: only hashes', JSON.stringify(await own('GET', 'recoveryCodes')).includes(p.c) || JSON.stringify(await own('GET', 'recoveryCodes')).includes(nx), false);
  });
  await T('I1/I2/I10 failure forced at every step: exactly one code works, repeats change nothing', async () => {
    const p = await person(); let nx = mk(), cl = claim(), s = await recState(p); const go = (x = {}) => api('recover', { code: p.c, next: sha(nx), claim: cl, ...x });
    for (const [w, f] of [['code lookup', { read: 'recoveryCodes' }], ['status lookup', { read: 'userRecovery' }], ['cut-off lookup', { read: 'sessionCutoff' }], ['rollout lookup', { read: 'recoveryRollout' }], ['sign-in service', { signIn: 1 }], ['network before the write', { noWrite: 1 }]]) { Object.assign(F, f); ck(w + ': answer', (await go()).error, 'unavailable'); clear(); ck(w + ': nothing changed', await recState(p), s); ck(w + ': old code only', await oneOf(p, p.c, nx), [true, false]); }
    F.lostReply = 1; F.end = 1; const r = await go(); clear(); ck('reply of the database lost: the record decides', r.ok); ck('new code only', await oneOf(p, p.c, nx), [false, true]); s = await recState(p); ck('same device again: same user', accept((await go()).token).uid, p.u); ck('no second change', await recState(p), s);
    ck('I7 another device', (await go({ claim: claim() })).error, 'invalid'); ck('I2 same device, another next code', (await go({ next: sha(mk()) })).ok); ck('still the first next code', (JSON.parse(await recState(p)))[0].hash, sha(nx));
    F.signIn = 1; ck('I5 sign-in service down after the write: token still made', (await go()).ok); clear();
    const rec = await own('GET', 'recoveryCodes/' + sha(p.c)); await own('PUT', `recoveryCodes/${sha(p.c)}/usedAt`, rec.usedAt - 601000); ck('I4 after 10 minutes', (await go()).error, 'invalid'); const w = await api('check', { code: nx }); ck('I9 next code too soon', [w.error, w.retryAt > Date.now() && w.retryAt < Date.now() + 906000], ['wait', true]); ck('I9 recover too soon', (await api('recover', { code: nx, next: sha(mk()), claim: claim() })).error, 'wait'); await quiet(p.u); ck('I4 next code works', (await api('recover', { code: nx, next: sha(mk()), claim: claim() })).ok);
  });
  await T('I6 twenty devices with one code at once', async () => {
    const p = await person(), t = Array.from({ length: 20 }, () => ({ next: mk(), claim: claim() })), rs = await Promise.all(t.map(x => api('recover', { code: p.c, next: sha(x.next), claim: x.claim }))); const w = rs.map((r, i) => r.ok ? i : -1).filter(i => i >= 0); ck('one wins', w.length, 1); ck('its next code is active', JSON.parse(await recState(p))[0].hash, sha(t[w[0]].next)); ck('losers: not valid', rs.filter(r => !r.ok).every(r => ['invalid', 'wait'].includes(r.error))); ck('one event', Object.values(await own('GET', 'accountEvents/' + p.u)).filter(e => e.type === 'recovered').length, 1);
    const q = await person(), c1 = claim(), nx = mk(), same = await Promise.all(Array.from({ length: 6 }, () => api('recover', { code: q.c, next: sha(nx), claim: c1 }))); ck('one device sending six times: all answered', same.every(r => r.ok)); ck('one change', Object.values(await own('GET', 'accountEvents/' + q.u)).filter(e => e.type === 'recovered').length, 1);
  });
  await T('A4/D2 family or agent key changed during the recovery', async () => {
    const p = await person(), nk = 'e'.repeat(64); F.beforeWrite = async () => { await own('PATCH', '', { [`userAgentTokens/${p.u}`]: { token: nk, createdAt: 2 }, [`agentTokens/${nk}`]: { uid: p.u } }); await own('PUT', `groups/${p.g2}/members/${p.u}`, null); };
    const r = await api('recover', { code: p.c, next: sha(mk()), claim: claim() }); ck('succeeds on the second try', r.ok); ck('A4 new key is not recorded', await own('GET', 'userAgentTokens/' + p.u), null); const a = await hit(agent, { method: 'GET', query: { groupId: p.g1 }, headers: { authorization: 'Bearer ' + nk } }); ck('A4 key made during the recovery is refused', a.status, 401);
  });
  await T('W1 an old session cannot block the recovery (agent key of another user, long lists, big records, constant changes)', async () => {
    const told = async g => Object.values(await own('GET', 'securityNotices/' + g) || {}).filter(x => x.type === 'recovered').length, asOld = (p, path, v) => real(`${EM}/${path}.json?ns=${NS}&auth=${p.t}`, { method: 'PUT', body: JSON.stringify(v) }).then(r => r.ok);
    const go = p => api('recover', { code: p.c, next: sha(mk()), claim: claim() }), out = async p => (await real(`${EM}/users/${p.u}.json?ns=${NS}&auth=${p.t}`)).ok === false;
    const o = await person(), a = await person(); ck('the old session names the key of another user', await asOld(a, 'userAgentTokens/' + a.u, { token: o.key, createdAt: 1 })); ck('recovery works', (await go(a)).ok); ck('old session is out', await out(a)); ck('the other user keeps the key', (await own('GET', 'agentTokens/' + o.key)).uid, o.u); ck('families told', [await told(a.g1), await told(a.g2)], [1, 1]);
    const b = await person(); ck('thousands of families in the list', await asOld(b, 'users/' + b.u + '/groups/300000', { x: 1 })); await own('PATCH', `users/${b.u}/groups`, Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [100000 + i, { groupName: 'x' }]))); ck('recovery works', (await go(b)).ok); ck('old session is out', await out(b));
    const c = await person(); F.read = 'members'; ck('family records cannot be read: recovery works', (await go(c)).ok); clear(); ck('old session is out', await out(c)); ck('families told all the same', [await told(c.g1), await told(c.g2)], [1, 1]);
    const d = await person(); let i = 0; const again = async () => { const nk = randomBytes(32).toString('hex'); await own('PATCH', '', { [`userAgentTokens/${d.u}`]: { token: nk, createdAt: 2 }, [`agentTokens/${nk}`]: { uid: d.u }, [`groups/${i++ ? d.g1 : d.g2}/members/${d.u}`]: null }); if (i < 9) F.beforeWrite = again; }; F.beforeWrite = again; const r = await go(d); clear(); ck('family and key change before every write: recovery works', r.ok, true); ck('old session is out', await out(d)); ck('recorded key is gone', await own('GET', 'userAgentTokens/' + d.u), null);
    const e = await person(); F.read = 'members'; const q = await api('replaceRequest', {}, e.t); clear(); ck('a replacement that cannot be announced is not opened', [q.error, await own('GET', 'recoveryReplace/' + e.u)], ['unavailable', null]); await api('replaceRequest', {}, e.t); F.read = 'members'; ck('cancelling always works', (await api('replaceCancel', {}, e.t)).ok); clear(); ck('cancelled', await own('GET', 'recoveryReplace/' + e.u), null);
  });
  await T('P/I8 replacement: wait, window, cancel, repeat, lost reply, against a recovery', async () => {
    const p = await person(), at = ms => own('PUT', `recoveryReplace/${p.u}/at`, Date.now() - ms), H = 36e5, nx = mk();
    ck('complete without a request', (await api('replaceComplete', { next: sha(nx) }, p.t)).error, 'none'); ck('cancel nothing', (await api('replaceCancel', {}, p.t)).ok); ck('request', (await api('replaceRequest', {}, p.t)).ok); const s = await recState(p); ck('again', (await api('replaceRequest', {}, p.t)).ok); ck('no second start, no second notice', await recState(p), s);
    await at(72 * H - 4000); const w = await api('replaceComplete', { next: sha(nx) }, p.t); ck('P1 71:59', [w.error, Math.abs(w.retryAt - Date.now() - 4000) < 1500], ['wait', true]); await at(240 * H + 1000); ck('P1 after 10 days', (await api('replaceComplete', { next: sha(nx) }, p.t)).error, 'expired'); ck('P4 old code all along', await oneOf(p, p.c, nx), [true, false]);
    ck('P3 new request after expiry', (await api('replaceRequest', {}, p.t)).ok); ck('P3 full wait again', (await api('replaceComplete', { next: sha(nx) }, p.t)).error, 'wait'); ck('P3 cancel', (await api('replaceCancel', {}, p.t)).ok); ck('cancelled', await own('GET', 'recoveryReplace/' + p.u), null); await api('replaceRequest', {}, p.t); await at(240 * H - 5000);
    F.lostReply = 1; ck('P4 last moment, reply lost', (await api('replaceComplete', { next: sha(nx) }, p.t)).ok); clear(); ck('P4 new code only', await oneOf(p, p.c, nx), [false, true]); ck('repeat', (await api('replaceComplete', { next: sha(nx) }, p.t)).ok); ck('sessions stay', (await api('status', {}, p.t)).ok);
    for (const first of ['recover', 'replace']) { const q = await person(), a = mk(), b = mk(); await api('replaceRequest', {}, q.t); await own('PUT', `recoveryReplace/${q.u}/at`, Date.now() - 73 * H); const R = () => api('recover', { code: q.c, next: sha(a), claim: claim() }), C = () => api('replaceComplete', { next: sha(b) }, q.t); let rr, cc; if (first === 'recover') { F.beforeWrite = async () => { cc = await C(); }; rr = await R(); } else { F.beforeWrite = async () => { rr = await R(); }; cc = await C(); } ck(`I8 ${first} started first: one wins`, [!!rr.ok, !!cc.ok].filter(Boolean).length, 1); const o = [await works(q.c), await works(a), await works(b)]; ck('I8 exactly the winner\'s code works', o, [false, !!rr.ok, !!cc.ok]); }
    const z = await person(); await api('replaceRequest', {}, z.t); await api('recover', { code: mk(), next: sha(mk()), claim: claim() }); ck('P5 failed recovery leaves the request', (await own('GET', 'recoveryReplace/' + z.u))?.at > 0); await own('PUT', 'recoveryRollout/allow/' + z.u, null); ck('cancel works with the rollout off', (await api('replaceCancel', {}, z.t)).ok);
  });
  await T('V4 price and basket functions; A1-A3 agent', async () => {
    const p = await person(), q = { barcode: '7290000000017', userId: p.u, groupId: p.g1 }, pr = t => hit(prices, { method: 'GET', query: q, t }), pub = JSON.stringify; const a = await pr(p.t); ck('before: family price', pub(a.body).includes('Cheese')); ck('agent before', (await hit(agent, { method: 'GET', query: { groupId: p.g1 }, headers: { authorization: 'Bearer ' + p.key } })).status, 200); await sl(1100);   // the server now stores a session that is older than the recovery below
    const r = await api('recover', { code: p.c, next: sha(mk()), claim: claim() }), dev = idTok(p.u, sec(), accept(r.token).claims); const o = await pr(p.t); ck('old session refused', o.status, 401); ck('no family data', /Cheese|overridePrice/.test(pub(o.body)), false); ck('new session', pub((await pr(dev)).body).includes('Cheese')); ck('late token', (await pr(idTok(p.u, sec() + 99, accept(r.token).claims))).status, 401);
    ck('public prices without a session', (await hit(prices, { method: 'GET', query: { barcode: '7290000000017' } })).status, 200); F.read = 'sessionCutoff'; const un = await pr(dev); ck('check unavailable: public only', [un.status, /Cheese/.test(pub(un.body))], [200, false]); clear();
    const bk = t => hit(basket, { method: 'POST', t, body: { items: [{ barcode: '7290000000017', qty: 1 }], userId: p.u, groupId: p.g1 } }); ck('basket, old session', (await bk(p.t)).status, 401); ck('basket, new session', (await bk(dev)).status !== 401);
    const ag = (key, m = 'GET', x = {}) => hit(agent, { method: m, query: m === 'GET' ? { groupId: p.g1 } : {}, body: m === 'GET' ? undefined : { groupId: p.g1, ...x }, headers: { authorization: 'Bearer ' + key } }); ck('A1 old key', (await ag(p.key)).status, 401); await own('PUT', 'agentTokens/' + 'f'.repeat(64), { uid: p.u }); ck('A1 unrecorded key', (await ag('f'.repeat(64))).status, 401);
    const nk = randomBytes(32).toString('hex'); await own('PATCH', '', { [`userAgentTokens/${p.u}`]: { token: nk, createdAt: 3 }, [`agentTokens/${nk}`]: { uid: p.u } }); ck('A2 new key, first request, server still holds the old session', (await ag(nk, 'POST', { name: 'bread' })).status, 201); ck('A2 list', (await ag(nk)).status, 200);
    const e = await person({ enrolled: false }); await own('PUT', 'agentTokens/' + '9'.repeat(64), { uid: e.u }); ck('A3 user without recovery: unrecorded old key as before', (await hit(agent, { method: 'GET', query: { groupId: e.g1 }, headers: { authorization: 'Bearer ' + '9'.repeat(64) } })).status, 200);
    resetTok(); const d = userDb(DB, p.u); await own('PUT', 'sessionCutoff/' + p.u, sec() + 3); let den = 0; try { await d.get(['groups', p.g1, 'items']); } catch (x) { den = x.code; } ck('refusal ends after one more try', den, 'DB_DENIED');
  });
  await T('C5 limits', async () => {
    const rs = []; for (let i = 0; i < 32; i++) rs.push((await api('check', { code: mk() }, undefined, { ip: 'same' })).s); ck('30 tries, then 429', [rs[29], rs[30], rs[31]], [403, 429, 429]); ck('another address not affected', (await api('check', { code: mk() }, undefined, { ip: 'other' })).s, 403);
    const p = await person(); for (let i = 0; i < 31; i++) await api('replaceCancel', {}, p.t); ck('per user', (await api('replaceCancel', {}, p.t)).s, 429); ck('status still answers', (await api('status', {}, p.t)).ok); ck('one user does not block another', (await api('replaceCancel', {}, (await person()).t)).ok);
  });
  await T('C6/L3 nothing secret in answers or logs; the server account never writes', async () => {
    const all = logs.join('\n') + bodies.filter(b => !b.includes('"token"')).join('\n'); ck('codes', codes.filter(c => all.includes(c) || all.includes(sha(c))).length, 0); ck('uids and tokens in logs', /\bu\d+\b|eyJ|PRIVATE KEY|Dana/.test(logs.join('\n')), false); ck('writes by the server account', net.adminWrites, 0); ck('unexpected hosts', net.other.filter(h => !/openfoodfacts/.test(h)), []);
    ck('switches unreadable and unwritable', (await real(`${EM}/recoveryRollout.json?ns=${NS}&auth=${idTok('u1', sec(), { srv: 'rec' })}`)).ok || (await real(`${EM}/recoveryRollout/enroll.json?ns=${NS}&auth=${idTok('u1', sec(), { srv: 'rec' })}`, { method: 'PUT', body: '"all"' })).ok, false);
  });
} catch (e) { bad++; print('ERROR', e.message); } finally { em.kill(); print(`recovery API on the rules engine: ${n - bad}/${n}`); process.exit(bad ? 1 : 0); }
