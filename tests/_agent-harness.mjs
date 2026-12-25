// tests/_agent-harness.mjs — shared cases for the Smart Agent API security suites.
//
// The REAL api/agent.js handler runs against one of two backends:
//   offline   an in-memory database that applies the group membership rule
//   emulator  the real Realtime Database rules engine (tests/emulator/agent.emulator.mjs)
// All network is intercepted. Any host that is not expected throws. Synthetic data only.
//
// Credential model: a service-account token may only READ (roles/firebasedatabase.viewer);
// a user token is subject to the rules; a legacy database secret must never be sent.
import { generateKeyPairSync, createVerify } from 'node:crypto';

export const PROJECT = 'fs-rg04-a-a4e862';
export const DB_URL  = `https://${PROJECT}-default-rtdb.europe-west1.firebasedatabase.app`;
const SA_EMAIL = `synthetic@${PROJECT}.iam.gserviceaccount.com`;
const CUSTOM_AUD = 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

// The removed bypass credentials are deliberately present: setting them must change nothing.
export const SERVER_KEY = 'synthetic-server-key', NAMED_KEY = 'synthetic-named-key', DB_SECRET = 'synthetic-db-secret';
for (const k of ['VERCEL_ENV', 'VERCEL_GIT_COMMIT_REF']) delete process.env[k];
Object.assign(process.env, { FIREBASE_PROJECT_ID: PROJECT, FIREBASE_DATABASE_URL: DB_URL, FIREBASE_CLIENT_EMAIL: SA_EMAIL,
  FIREBASE_PRIVATE_KEY: privateKey, AGENT_API_KEY: SERVER_KEY, FIREBASE_DATABASE_SECRET: DB_SECRET });

export const KEY = { alice: 'a1'.repeat(32), removed: 'b2'.repeat(32), revoked: 'c3'.repeat(32), disabled: 'd4'.repeat(32), corrupt: 'e5'.repeat(32) };
export const UID = { alice: 'aliceUid0000000000000000001', removed: 'removedUid00000000000000001', victim: 'victimUid000000000000000001', disabled: 'disabledUid0000000000000001' };
export const A = '100001', B = '100002';
export const seed = () => ({
  agentTokens: { [KEY.alice]: { uid: UID.alice }, [KEY.removed]: { uid: UID.removed }, [KEY.disabled]: { uid: UID.disabled }, [KEY.corrupt]: { uid: '../groups' } },
  prices: { 7290000000001: { x: { price: 1 } } },
  groups: {
    [A]: { info: { name: 'Synthetic A' }, members: { [UID.alice]: { id: UID.alice, userId: UID.alice }, [UID.disabled]: { id: UID.disabled, userId: UID.disabled } },
      items: { own: { name: 'own item', qty: 2, bought: false, addedAt: 1, addedByDisplayName: 'Alice' }, 'odd%2e%2e': { name: 'odd key', bought: false, addedAt: 2 }, broken: 'text' } },
    [B]: { info: { name: 'Synthetic B' }, members: { [UID.victim]: { id: UID.victim, userId: UID.victim } },
      items: { v1: { name: 'victim item', qty: 1, bought: false, addedAt: 1 } } },
  },
});

/** In-memory backend: GET/POST/PATCH with the membership rule for user tokens. */
export function offlineBackend() {
  let db = seed(), n = 0;
  const etag = v => 'e' + Buffer.from(JSON.stringify(v ?? null)).toString('base64url');
  const at = segs => segs.reduce((o, s) => o?.[s], db);
  return {
    reset: async () => { db = seed(); },
    dump: async () => JSON.parse(JSON.stringify(db)),
    removeMember: async (g, uid) => { delete db.groups[g].members[uid]; },
    set: async (segs, v) => { const p = segs.slice(0, -1).reduce((o, s) => o[s], db), k = segs.at(-1); if (v === null) delete p[k]; else p[k] = v; },
    idTokenFor: uid => 'idtoken.' + uid,
    async request({ method, segs, body, uid, headers }) {
      if (uid !== null) {
        const g = segs[0] === 'groups' && segs[1] && db.groups[segs[1]];
        if (!g || !g.members?.[uid]) return Response.json({ error: 'Permission denied' }, { status: 401 });
      }
      if (method === 'GET') return Response.json(at(segs) ?? null, { headers: headers.get('x-firebase-etag') === 'true' ? { ETag: etag(at(segs)) } : {} });
      if (headers.get('if-match') && headers.get('if-match') !== etag(at(segs))) return Response.json({ error: 'etag mismatch' }, { status: 412 });
      if (method === 'DELETE' || method === 'PUT') { const p = segs.slice(0, -1).reduce((o, s) => o?.[s], db); if (method === 'PUT') p[segs.at(-1)] = body; else if (p) delete p[segs.at(-1)]; return Response.json(method === 'PUT' ? body : null); }
      const node = segs.reduce((o, s) => (o[s] ??= {}), db);
      if (method === 'POST') { const id = '-synthetic' + (++n); node[id] = body; return Response.json({ name: id }); }
      if (method === 'PATCH') { Object.assign(node, body); return Response.json(body); }
      return Response.json({ error: 'unsupported' }, { status: 405 });
    },
  };
}

export async function runAgentSuite(label, backend) {
  const net = { secretUsed: 0, saWrites: 0, exchanges: 0, badExchange: [], unexpected: [], failExchange: false, failLookup: false, beforeItemWrite: null };
  const uidByToken = new Map();
  globalThis.fetch = async (input, o = {}) => {
    const u = new URL(String(input)), method = o.method || 'GET', headers = new Headers(o.headers);
    if (u.href === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'SA-ACCESS-TOKEN' });
    if (u.host === 'identitytoolkit.googleapis.com') {
      net.exchanges++;
      if (net.failExchange) return Response.json({ error: { message: 'BACKEND' } }, { status: 503 });
      const b = JSON.parse(o.body), [h, p, s] = b.token.split('.'), c = JSON.parse(Buffer.from(p, 'base64url'));
      const now = Date.now() / 1000;
      const good = u.pathname === '/v1/accounts:signInWithCustomToken' && u.searchParams.get('key')?.startsWith('AIza') && b.returnSecureToken === true
        && JSON.parse(Buffer.from(h, 'base64url')).alg === 'RS256' && createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, s, 'base64url')
        && c.iss === SA_EMAIL && c.sub === SA_EMAIL && c.aud === CUSTOM_AUD && c.exp > now && c.exp - c.iat <= 3600;
      if (!good) { net.badExchange.push(c.uid); return Response.json({ error: { message: 'INVALID_CUSTOM_TOKEN' } }, { status: 400 }); }
      if (c.uid === UID.disabled) return Response.json({ error: { message: 'USER_DISABLED' } }, { status: 400 });
      const t = backend.idTokenFor(c.uid); uidByToken.set(t, c.uid);
      return Response.json({ idToken: t, refreshToken: 'unused', expiresIn: '3600' });
    }
    if (u.origin === DB_URL) {
      const auth = u.searchParams.get('auth');
      if (auth === DB_SECRET) net.secretUsed++;
      const sa = u.searchParams.get('access_token') === 'SA-ACCESS-TOKEN' || headers.get('authorization') === 'Bearer SA-ACCESS-TOKEN';
      const uid = uidByToken.get(auth);
      // Path exactly as the server would see it after URL normalisation.
      const segs = u.pathname.replace(/\.json$/, '').split('/').filter(Boolean).map(decodeURIComponent);
      if (sa && method !== 'GET') { net.saWrites++; return Response.json({ error: 'Permission denied' }, { status: 401 }); }
      if (net.failLookup && segs[0] === 'agentTokens') return Response.json({ error: 'down' }, { status: 503 });
      if (auth !== DB_SECRET && !sa && uid === undefined) return Response.json({ error: 'Permission denied' }, { status: 401 });
      if (net.beforeItemWrite && !sa && ['PUT', 'PATCH', 'DELETE'].includes(method)) { const f = net.beforeItemWrite; net.beforeItemWrite = null; await f(); }
      return backend.request({ method, segs, headers, body: o.body ? JSON.parse(o.body) : undefined, uid: sa || auth === DB_SECRET ? null : uid });
    }
    net.unexpected.push(u.host); throw new Error('NETWORK_BLOCKED');
  };

  const logs = [], real = { log: console.log, error: console.error, warn: console.warn };
  for (const k of Object.keys(real)) console[k] = (...a) => logs.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
  const print = s => process.stdout.write(s + '\n');
  const { default: handler } = await import('../api/agent.js');
  const bodies = [];
  const call = (method, key, p = {}, raw = {}) => new Promise((resolve, reject) => {
    const r = { status: 200, headers: {} };
    const res = { setHeader(k, v) { r.headers[k.toLowerCase()] = v; }, status(c) { r.status = c; return res; },
      json(j) { r.body = j; bodies.push(JSON.stringify(j)); resolve(r); }, end() { resolve(r); } };
    Promise.resolve(handler({ method, headers: key === null ? {} : { authorization: raw.auth ?? 'Bearer ' + key }, query: raw.query ?? (method === 'GET' ? p : {}), body: method === 'GET' ? undefined : (raw.body ?? p) }, res)).catch(reject);
  });
  let pass = 0, fail = 0;
  const t = async (name, fn) => {
    await backend.reset(); net.failExchange = net.failLookup = false; net.beforeItemWrite = null;
    try { await fn(); pass++; print(`  ✅ ${name}`); } catch (e) { fail++; print(`  ❌ ${name} — ${String(e.message).split('\n')[0].slice(0, 170)}`); }
  };
  // Key order is irrelevant (the real database returns keys sorted).
  const canon = v => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
  const eq = (a, b, m) => { if (JSON.stringify(canon(a)) !== JSON.stringify(canon(b))) throw new Error(`${m}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
  const unchanged = async (m = 'database changed') => eq(await backend.dump(), JSON.parse(JSON.stringify(seed())), m);
  const denied = async (r, codes, m) => { if (!codes.includes(r.status)) throw new Error(`${m}: status ${r.status}`); if (/victim|Synthetic B/i.test(JSON.stringify(r.body))) throw new Error(m + ': other family data returned'); await unchanged(m); };

  print(`\nSMART AGENT — ${label}\n Supported operations and response contract`);
  await t('AG-01 list own items: same fields, order and totals as before', async () => {
    const r = await call('GET', KEY.alice, { groupId: A }); eq(r.status, 200, 'status');
    eq([r.body.groupId, r.body.total, r.body.pending], [A, 3, 3], 'totals');
    eq(r.body.items.find(i => i.id === 'own'), { id: 'own', name: 'own item', qty: 2, bought: false, fav: false, barcode: null, addedBy: 'Alice', addedAt: 1 }, 'item');
  });
  await t('AG-02 add item: 201, same response, stored in own group only', async () => {
    const r = await call('POST', KEY.alice, { groupId: A, name: '  milk ', qty: 2, addedBy: 'Muse' }); eq(r.status, 201, 'status');
    eq([r.body.ok, r.body.item.name, r.body.item.qty, r.body.item.bought, r.body.item.addedBy], [true, 'milk', 2, false, 'Muse'], 'response');
    const d = await backend.dump(), s = d.groups[A].items[r.body.itemId]; eq([s.name, s.addedByUserId], ['milk', 'agent'], 'stored'); eq(d.groups[B], seed().groups[B], 'other family');
  });
  await t('AG-03 mark purchased', async () => { const r = await call('PATCH', KEY.alice, { groupId: A, itemId: 'own', bought: true }); eq([r.status, r.body.ok, r.body.itemId, r.body.item.bought], [200, true, 'own', true], 'response'); eq((await backend.dump()).groups[A].items.own.bought, true, 'stored'); });
  await t('AG-04 mark not purchased', async () => { await call('PATCH', KEY.alice, { groupId: A, itemId: 'own', bought: true }); const r = await call('PATCH', KEY.alice, { groupId: A, itemId: 'own', bought: false }); eq(r.status, 200, 'status'); eq((await backend.dump()).groups[A].items.own.bought, false, 'stored'); });
  await t('AG-05 JSON sent as a string body still works', async () => { const r = await call('PATCH', KEY.alice, {}, { body: JSON.stringify({ groupId: A, itemId: 'own', bought: true }) }); eq(r.status, 200, 'status'); });
  await t('AG-06 item key containing percent signs is treated literally', async () => { const r = await call('PATCH', KEY.alice, { groupId: A, itemId: 'odd%2e%2e', bought: true }); eq(r.status, 200, 'status'); eq((await backend.dump()).groups[A].items['odd%2e%2e'].bought, true, 'stored'); });

  print(' Other families');
  await t('AG-10 list denied', async () => denied(await call('GET', KEY.alice, { groupId: B }), [403], 'list'));
  await t('AG-11 add denied', async () => denied(await call('POST', KEY.alice, { groupId: B, name: 'x' }), [403], 'add'));
  await t('AG-12 mark denied', async () => denied(await call('PATCH', KEY.alice, { groupId: B, itemId: 'v1', bought: true }), [403], 'mark'));
  const bad = ['../../100002/items/v1', '../../100002/info', '../../100002/items', '../../100002/members', '../../../prices', '../../../agentTokens', '..', '.', '', '/', 'own/../own', '%2e%2e/%2e%2e/100002/items/v1',
    '..\\..\\100002', 'own?x=1/../..', 'own#x', 'own.json', 'a[b]', '$x', 'own\n', 'own\u0000', 'x'.repeat(800), 0, 1, true, null, {}, [], ['own'], { toString: 'own' }];
  await t(`AG-13 ${bad.length} malformed itemId values: 400, nothing read or written elsewhere`, async () => { for (const itemId of bad) await denied(await call('PATCH', KEY.alice, { groupId: A, itemId, bought: true }), [400], 'itemId ' + JSON.stringify(itemId)?.slice(0, 40)); });
  await t('AG-14 encoded and double-encoded traversal never reaches another path', async () => { for (const itemId of ['%2e%2e', '%2e%2e%2f%2e%2e%2f100002%2finfo', '%252e%252e%252f100002', '..%2f..%2f100002']) await denied(await call('PATCH', KEY.alice, { groupId: A, itemId, bought: true }), [400, 404], 'itemId ' + itemId); });
  const badG = ['../100002', '100001/../100002', '%2e%2e', '100001?x', '100001#', '10000', '1000011', ' 100001', 'abcdef', 100001, ['100001'], { a: 1 }, true];
  await t(`AG-15 ${badG.length} malformed groupId values: 400 for all three operations`, async () => { for (const groupId of badG) for (const [m, x] of [['GET', {}], ['POST', { name: 'x' }], ['PATCH', { itemId: 'own', bought: true }]]) await denied(await call(m, KEY.alice, { groupId, ...x }), [400], `${m} ${JSON.stringify(groupId)}`); });
  await t('AG-16 marking a missing item: 404 and no record created', async () => denied(await call('PATCH', KEY.alice, { groupId: A, itemId: 'missing', bought: true }), [404], 'missing'));
  await t('AG-17 marking something that is not an item: 404', async () => denied(await call('PATCH', KEY.alice, { groupId: A, itemId: 'broken', bought: true }), [404], 'broken'));

  print(' Credentials');
  await t('AG-20 missing, empty, non-Bearer and malformed keys: 401', async () => { eq((await call('GET', null, { groupId: A })).status, 401, 'missing');
    for (const auth of ['', 'Bearer ', 'Basic ' + KEY.alice, KEY.alice, 'Bearer x', 'Bearer ../groups', 'Bearer ' + KEY.alice + '0', 'Bearer ' + KEY.alice.toUpperCase(), 'Bearer FS1.100001.' + KEY.alice]) await denied(await call('GET', '', { groupId: A }, { auth }), [401], auth.slice(0, 14)); });
  await t('AG-21 revoked or unknown key: 401 for every operation', async () => { for (const [m, x] of [['GET', {}], ['POST', { name: 'x' }], ['PATCH', { itemId: 'own', bought: true }]]) await denied(await call(m, KEY.revoked, { groupId: A, ...x }), [401], m); });
  await t('AG-22 removed member: 403 for every operation', async () => { for (const [m, x] of [['GET', {}], ['POST', { name: 'x' }], ['PATCH', { itemId: 'own', bought: true }]]) await denied(await call(m, KEY.removed, { groupId: A, ...x }), [403], m); });
  await t('AG-23 removal takes effect immediately, even after a successful call', async () => { eq((await call('GET', KEY.alice, { groupId: A })).status, 200, 'before'); await backend.removeMember(A, UID.alice); eq((await call('GET', KEY.alice, { groupId: A })).status, 403, 'list after'); eq((await call('POST', KEY.alice, { groupId: A, name: 'x' })).status, 403, 'add after'); });
  await t('AG-24 disabled user: 401', async () => denied(await call('GET', KEY.disabled, { groupId: A }), [401], 'disabled'));
  await t('AG-25 key record with a malformed uid: 401', async () => denied(await call('GET', KEY.corrupt, { groupId: A }), [401], 'corrupt'));
  await t('AG-26 server key and named key are rejected although the variables are set', async () => {
    for (const named of [false, true]) { if (named) process.env.AGENT_KEYS = 'muse:' + NAMED_KEY; else delete process.env.AGENT_KEYS;
      for (const k of [SERVER_KEY, NAMED_KEY]) for (const [m, x] of [['GET', {}], ['POST', { name: 'x' }], ['PATCH', { itemId: 'v1', bought: true }]]) await denied(await call(m, k, { groupId: B, ...x }), [401], `${m} server key`); }
    delete process.env.AGENT_KEYS;
  });
  await t('AG-27 no user identity is requested for a key owner who is not a member', async () => { const n = net.exchanges; await call('GET', KEY.removed, { groupId: A }); await call('POST', KEY.removed, { groupId: B, name: 'x' }); eq(net.exchanges, n, 'exchanges'); });

  print(' Backend failure and defence in depth');
  await t('AG-30 user-token service down: 503, nothing written, no fallback credential', async () => { net.failExchange = true; const { __resetUserTokensForTests: reset } = await import('../api/_firebase-user.js'); reset(); await denied(await call('POST', KEY.alice, { groupId: A, name: 'x' }), [503], 'add'); });
  await t('AG-31 key lookup down: 503, not "invalid key"', async () => { net.failLookup = true; await denied(await call('GET', KEY.alice, { groupId: A }), [503], 'list'); });
  await t('AG-32 database rules still block another family when the API check is skipped', async () => { const { userDb } = await import('../api/_firebase-user.js'); const d = userDb(DB_URL, UID.alice);
    for (const f of [() => d.get(['groups', B, 'items']), () => d.push(['groups', B, 'items'], { name: 'x' }), () => d.patch(['groups', B, 'items', 'v1'], { bought: true }), () => d.patch(['agentTokens'], { bought: true })]) { let s = null; try { await f(); } catch (e) { s = e.status; } eq(s, 401, 'rules status'); } await unchanged(); });
  await t('AG-33 user database helper refuses unsafe path segments before any request', async () => { const { userDb } = await import('../api/_firebase-user.js'); const d = userDb(DB_URL, UID.alice), n = net.exchanges; for (const s of ['..', 'a/b', '', 'x?y=.', null]) { let c = null; try { await d.get(['groups', s]); } catch (e) { c = e.code; } eq(c, 'INVALID_PATH', String(s)); } eq(net.exchanges, n, 'requests'); });
  await t('AG-34 repeated calls reuse one user token', async () => { await call('GET', KEY.alice, { groupId: A }); const n = net.exchanges; await call('GET', KEY.alice, { groupId: A }); await call('POST', KEY.alice, { groupId: A, name: 'x' }); eq(net.exchanges, n, 'exchanges'); });

  print(' Other requests');
  await t('AG-40 invalid input keeps its 400 responses', async () => { for (const [m, p] of [['GET', {}], ['POST', { groupId: A }], ['POST', { groupId: A, name: '  ' }], ['PATCH', { groupId: A, itemId: 'own' }], ['PATCH', { groupId: A, itemId: 'own', bought: 'yes' }], ['PATCH', { groupId: A, bought: true }]]) await denied(await call(m, KEY.alice, p), [400], m + JSON.stringify(p)); eq((await call('POST', KEY.alice, {}, { body: '{bad' })).status, 400, 'bad JSON'); });
  await t('AG-41 OPTIONS 200 and offers DELETE; PUT 405', async () => { const o = await call('OPTIONS', null); eq(o.status, 200, 'options'); eq(/DELETE/.test(o.headers['access-control-allow-methods']), true, 'cors'); for (const m of ['PUT']) await denied(await call(m, KEY.alice, { groupId: A }), [405], m); });
  await t('AG-42 whoami confirms the key without revealing the uid', async () => { const r = await call('GET', KEY.alice, { action: 'whoami' }); eq([r.status, r.body.callerType], [200, 'personal'], 'whoami'); if (JSON.stringify(r.body).includes(UID.alice.slice(0, 6))) throw new Error('uid returned'); });
  await t('AG-43 responses are not cacheable', async () => { eq((await call('GET', KEY.alice, { groupId: A })).headers['cache-control'], 'private, no-store', 'cache-control'); });

  print(' Delete one item (FS-AGENT-DELETE-001)');
  const without = id => { const s = JSON.parse(JSON.stringify(seed())); delete s.groups[A].items[id]; return s; };
  const del = (key, p, raw) => call('DELETE', key, p, raw);
  await t('AG-70 delete an item not yet purchased: only that record disappears', async () => { const r = await del(KEY.alice, { groupId: A, itemId: 'own' }); eq([r.status, r.body.ok, r.body.itemId, r.body.deleted.name], [200, true, 'own', 'own item'], 'response'); eq(await backend.dump(), without('own'), 'database'); });
  await t('AG-71 delete a purchased item', async () => { await call('PATCH', KEY.alice, { groupId: A, itemId: 'own', bought: true }); const r = await del(KEY.alice, { groupId: A, itemId: 'own' }); eq([r.status, r.body.deleted.bought], [200, true], 'response'); eq(await backend.dump(), without('own'), 'database'); });
  await t('AG-72 identifiers in the address work for clients that send no DELETE body', async () => { for (const body of [undefined, '', null, {}]) { await backend.reset(); const r = await del(KEY.alice, {}, { query: { groupId: A, itemId: 'own' }, body: body ?? '' }); eq(r.status, 200, 'status'); eq(await backend.dump(), without('own'), 'database'); } });
  await t('AG-73 different identifiers in address and body: 400, nothing deleted', async () => { for (const [query, body] of [[{ groupId: A, itemId: 'own' }, { groupId: A, itemId: 'odd%2e%2e' }], [{ groupId: B, itemId: 'own' }, { groupId: A, itemId: 'own' }]]) await denied(await del(KEY.alice, {}, { query, body }), [400], 'conflict'); });
  await t('AG-74 repeated delete: 404 and nothing else changes', async () => { await del(KEY.alice, { groupId: A, itemId: 'own' }); eq((await del(KEY.alice, { groupId: A, itemId: 'own' })).status, 404, 'second'); eq(await backend.dump(), without('own'), 'database'); });
  await t('AG-75 two deletes at the same time: both finish cleanly, one item gone', async () => { const r = await Promise.all([1, 2].map(() => del(KEY.alice, { groupId: A, itemId: 'own' }))); if (!r.every(x => [200, 404].includes(x.status)) || !r.some(x => x.status === 200)) throw new Error(r.map(x => x.status).join()); eq(await backend.dump(), without('own'), 'database'); });
  await t('AG-76 other family, removed member, revoked and disabled key: refused', async () => { await denied(await del(KEY.alice, { groupId: B, itemId: 'v1' }), [403], 'other family'); await denied(await del(KEY.removed, { groupId: A, itemId: 'own' }), [403], 'removed'); await denied(await del(KEY.revoked, { groupId: A, itemId: 'own' }), [401], 'revoked'); await denied(await del(KEY.disabled, { groupId: A, itemId: 'own' }), [401], 'disabled'); await denied(await del(null, { groupId: A, itemId: 'own' }), [401], 'no key'); });
  await t('AG-77 malformed, missing and traversal identifiers: 400/404, nothing deleted, never the whole list', async () => { for (const itemId of [...bad, undefined]) await denied(await del(KEY.alice, { groupId: A, itemId }), [400], 'itemId ' + JSON.stringify(itemId)?.slice(0, 40)); for (const itemId of ['%2e%2e', '%2e%2e%2f%2e%2e%2f100002%2finfo', 'missing', 'broken']) await denied(await del(KEY.alice, { groupId: A, itemId }), [400, 404], itemId); for (const groupId of [...badG, undefined]) await denied(await del(KEY.alice, { groupId, itemId: 'own' }), [400], 'groupId'); });
  await t('AG-78 a list of ids, a name or an "all" flag never deletes anything', async () => { for (const p of [{ itemIds: ['own', 'odd%2e%2e'] }, { itemId: ['own', 'x'] }, { name: 'own item' }, { all: true }, { itemId: '*' }]) await denied(await del(KEY.alice, { groupId: A, ...p }), [400, 404], JSON.stringify(p)); });
  await t('AG-79 database helper deletes only groups/<id>/items/<id>, and rules block another family', async () => { const { userDb } = await import('../api/_firebase-user.js'); const d = userDb(DB_URL, UID.alice);
    for (const p of [['groups', A], ['groups', A, 'items'], ['groups', A, 'members', UID.alice], ['groups', A, 'info', 'name'], ['favorites', A, 'items', 'x'], ['groups', A, 'items', 'own', 'name']]) { let c = null; try { await d.removeItem(p); } catch (e) { c = e.code; } eq(c, 'INVALID_PATH', p.join('/')); }
    let s = null; try { await d.removeItem(['groups', B, 'items', 'v1']); } catch (e) { s = e.status; } eq(s, 401, 'rules status'); await unchanged(); });
  await t('AG-80 marking an item that is deleted at the same moment does not bring back an empty item', async () => { net.beforeItemWrite = () => backend.set(['groups', A, 'items', 'own'], null); eq((await call('PATCH', KEY.alice, { groupId: A, itemId: 'own', bought: true })).status, 404, 'status'); eq(await backend.dump(), without('own'), 'database'); });
  await t('AG-81 marking keeps a change another member made at the same moment', async () => { net.beforeItemWrite = () => backend.set(['groups', A, 'items', 'own', 'qty'], 7); const r = await call('PATCH', KEY.alice, { groupId: A, itemId: 'own', bought: true }); eq([r.status, r.body.item.qty], [200, 7], 'response'); const i = (await backend.dump()).groups[A].items.own; eq([i.qty, i.bought, i.name], [7, true, 'own item'], 'stored'); });

  print(' Whole run');
  await t('AG-50 database secret never sent; service account never writes; no unexpected host', async () => eq([net.secretUsed, net.saWrites, net.unexpected, net.badExchange], [0, 0, [], []], 'usage'));
  await t('AG-51 no key, uid, token or secret in logs or responses', async () => { const l = logs.join('\n'), b = bodies.join('\n'); for (const [n, v] of [...Object.entries(KEY).map(([k, v]) => ['key ' + k, v.slice(0, 8)]), ...Object.entries(UID).map(([k, v]) => ['uid ' + k, v.slice(0, 8)]), ['SA token', 'SA-ACCESS'], ['db secret', DB_SECRET], ['server key', SERVER_KEY], ['id token', 'idtoken.'], ['private key', 'PRIVATE KEY']]) { if (l.includes(v)) throw new Error(n + ' in logs'); if (b.includes(v)) throw new Error(n + ' in responses'); } });
  Object.assign(console, real);
  print(`\n${label}: ${pass} passed, ${fail} failed`);
  return { pass, fail };
}
