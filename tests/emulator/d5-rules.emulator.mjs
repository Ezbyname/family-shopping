// tests/emulator/d5-rules.emulator.mjs — PROD-AUTH-002 D5: REAL Firebase RTDB rules engine.
//
// Runs ONLY against a local Firebase Realtime Database emulator for a `demo-*`
// project (never a real project). Loads the REPOSITORY rules files verbatim into
// emulator namespaces through the emulator admin endpoint, then exercises them via
// REST (unsigned emulator ID tokens) and via the REAL Firebase JS client SDK
// (10.12.0, the version app.js loads) running the REAL baseline 3.2.7 (b9b437d) and
// current app.js report reader/writer.
//
// Run (see tests/emulator/README-d5.md):
//   firebase emulators:exec --only database --project demo-d5 \
//     "node tests/emulator/d5-rules.emulator.mjs"
// Env: D5_EMULATOR_HOST (default 127.0.0.1:9311), D5_PROJECT (default demo-d5),
//      D5_FIREBASE_SDK_DIR = directory whose node_modules contains firebase@10.12.0.
// If the emulator or SDK is not reachable, the suite reports NOT VERIFIED (exit 2).
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const HOST    = process.env.D5_EMULATOR_HOST || '127.0.0.1:9311';
const PROJECT = process.env.D5_PROJECT || 'demo-d5';
if (!/^demo-[a-z0-9-]+$/.test(PROJECT) || !/^(127\.0\.0\.1|localhost):\d+$/.test(HOST)) {
  console.error('REFUSED: emulator suite runs only for demo-* projects on a local emulator');
  process.exit(3);
}
const ROOT = new URL('../../', import.meta.url);
// 3.2.8 RELEASE CONTRACT (RG-02/RG-05): firebase-rules.json is the ONE authoritative rules file
// (firebase.json → firebase-rules.json; the stale firebaserules.json was removed). The public
// sanitized node is READ-ONLY for clients: report submission is dormant. Tests that previously
// required an authenticated create to SUCCEED (D5-W02, D5-W05 boundaries, D5-C05) now require it
// to be DENIED; every denial assertion is unchanged.
const RULES_PRIMARY   = readFileSync(new URL('firebase-rules.json', ROOT), 'utf8');
const LIVE_RULES      = readFileSync(new URL('tests/emulator/fixtures/live-rules-27b6d30a.json', ROOT), 'utf8');
const BASE_APP = execSync('git show b9b437d:app.js', { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
/** RTDB rules text (comments, multi-line strings) → normalized object. */
function parseRules(text) {
  let o = '', s = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (s) { o += c; if (c === '\\') { o += text[++i]; continue; } if (c === '"') s = false; continue; }
    if (c === '"') { s = true; o += c; continue; }
    if (text.startsWith('//', i)) { const j = text.indexOf('\n', i); i = j < 0 ? text.length : j - 1; continue; }
    if (text.startsWith('/*', i)) { i = text.indexOf('*/', i) + 1; continue; }
    o += c;
  }
  const norm = v => v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)])) : typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v;
  return norm(JSON.parse(o.replace(/"(?:[^"\\]|\\.)*"/gs, m => m.replace(/\r?\n/g, ' '))));
}
const CUR_APP  = readFileSync(new URL('app.js', ROOT), 'utf8');
const pr       = await import(new URL('js/price-reports.js', ROOT));

// ── Minimal runner (evidence: attempted / allowed unauthorized operations) ────
let passed = 0, failed = 0;
const unauthorized = { attempted: 0, allowed: 0 };
const out = s => process.stdout.write(s + '\n');
async function t(id, req, fn) {
  let ok = false, detail = '';
  try { const r = await fn(); ok = r === true || r?.ok === true; detail = r?.detail || ''; }
  catch (e) { detail = 'threw: ' + e.message; }
  if (ok) passed++; else failed++;
  out(`  ${ok ? '✅' : '❌'} ${id} ${req}${detail ? ' — ' + detail : ''}`);
}

// ── REST helpers ──────────────────────────────────────────────────────────────
const B = `http://${HOST}`;
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = uid => { const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: uid, user_id: uid, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`,
    iat: now, exp: now + 3600, auth_time: now, firebase: { sign_in_provider: 'anonymous', identities: {} } })}.`; };
const NS_MAIN = `${PROJECT}-default-rtdb`;
async function q(method, path, { body, who = null, ns = NS_MAIN, query = '' } = {}) {
  const auth = who === 'owner' ? '' : who ? `&auth=${idToken(who)}` : '';
  const r = await fetch(`${B}/${path}.json?ns=${ns}${auth}${query}`, {
    method, headers: who === 'owner' ? { Authorization: 'Bearer owner' } : {},
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { status: r.status, json };
}
/** Unauthorized attempt: counts attempts and how many were (wrongly) allowed. */
async function bad(method, path, opts) {
  unauthorized.attempted++;
  const r = await q(method, path, opts);
  if (r.status >= 200 && r.status < 300) unauthorized.allowed++;
  return r;
}
const setRules = (ns, text) => fetch(`${B}/.settings/rules.json?ns=${ns}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: text });
const seed = (ns, tree) => q('PUT', '', { body: tree, who: 'owner', ns });

// ── Synthetic data ────────────────────────────────────────────────────────────
const BC = '7290004131074', CK = '7290027600007_1', CK2 = '7290058140886_12';
const ALICE = 'aliceUid0000000000000000000A', BOB = 'bobUid00000000000000000000B';
const now = Date.now();
const rid = (n = 1) => `r_${String(now - n).padStart(13, '0')}_${('abcdefgh' + n).slice(-8)}`;
const SV = { '.sv': 'timestamp' };
const validRec = (price = 4.9) => ({ reportedPrice: price, reportedAt: SV });
function seedTree() {
  return {
    prices: { [BC]: { [CK]: { price: 6.5, chainId: '7290027600007', storeId: '1', chainName: 'SynChain', name: 'Milk', syncedAt: now } } },
    priceReports: { [BC]: { [CK]: { r_legacy_1: { reportedPrice: 5.1, reportedByUserId: ALICE, reportedByDisplayName: 'ALICE-NAME-PII',
      note: 'ALICE-NOTE-PII', reportedAt: new Date(now - 86400000).toISOString(), status: 'pending' } } } },
    priceReportsPublic: { v1: { [BC]: { [CK]: {
      [rid(10)]: { reportedPrice: 5.0, reportedAt: now - 3600_000 },
      [rid(11)]: { reportedPrice: 5.4, reportedAt: now - 7200_000 } } } } },
    groups: { '111111': { members: { [ALICE]: { name: 'A' } } } },
    manualPrices: { '111111': { [BC]: { m1: { price: 9, note: 'GROUP-PII' } } } },
    userPriceOverrides: { [ALICE]: { [BC]: { [CK]: { overridePrice: 1, reason: 'OV-PII' } } } },
  };
}
const PII = ['ALICE-NAME-PII', 'ALICE-NOTE-PII', 'GROUP-PII', 'OV-PII', ALICE, BOB];
const hasPII = x => PII.some(m => JSON.stringify(x ?? null).includes(m));

// ── Reachability ──────────────────────────────────────────────────────────────
try { await fetch(`${B}/.json?ns=${NS_MAIN}`, { signal: AbortSignal.timeout(3000) }); }
catch (_) { out('NOT VERIFIED: emulator not reachable at ' + HOST); process.exit(2); }

out(`\n── Suite D5-RULES (REAL RTDB emulator, project ${PROJECT}) ──`);
for (const [ns, text] of [[NS_MAIN, RULES_PRIMARY]]) {
  const r = await setRules(ns, text);
  if (r.status !== 200) { out(`NOT VERIFIED: rules rejected by emulator for ${ns}: HTTP ${r.status} ${await r.text()}`); process.exit(2); }
  await seed(ns, seedTree());
}
const P = `priceReportsPublic/v1/${BC}/${CK}`;
// A pre-existing sanitized record (admin-written; clients can no longer create one) used by the
// overwrite / delete / parent / multi-location denial tests below.
const storedId = rid(21);
await q('PUT', `${P}/${storedId}`, { body: { reportedPrice: 4.5, reportedAt: now }, who: 'owner' });

// ═════════════ D5-P — Privacy (real rules engine) ═════════════
await t('D5-P01', 'public sanitized report read succeeds (unauthenticated + anonymous user)', async () => {
  const a = await q('GET', `priceReportsPublic/v1/${BC}`), b = await q('GET', `priceReportsPublic/v1/${BC}`, { who: BOB });
  // 2 seeded + 1 admin-written (storedId) sanitized records
  return { ok: a.status === 200 && b.status === 200 && Object.keys(a.json[CK]).length === 3, detail: `unauth=${a.status} auth=${b.status} records=${Object.keys(a.json?.[CK] || {}).length}` };
});
await t('D5-P02', 'public record contains ONLY reportedPrice + reportedAt', async () => {
  const r = await q('GET', `priceReportsPublic/v1/${BC}`);
  const recs = Object.values(r.json[CK]);
  return { ok: recs.every(x => Object.keys(x).sort().join() === 'reportedAt,reportedPrice') && !hasPII(r.json), detail: `records=${recs.length}` };
});
await t('D5-P03', 'legacy raw priceReports NOT publicly readable (root, barcode, record level)', async () => {
  const rs = [await bad('GET', 'priceReports'), await bad('GET', `priceReports/${BC}`), await bad('GET', `priceReports/${BC}/${CK}/r_legacy_1`)];
  return { ok: rs.every(r => r.status === 401 && !hasPII(r.json)), detail: `statuses=${rs.map(r => r.status).join(',')}` };
});
await t('D5-P04', 'legacy private report data unreadable by ANY client identity (other user AND the reporter)', async () => {
  const rs = [await bad('GET', `priceReports/${BC}`, { who: BOB }), await bad('GET', `priceReports/${BC}`, { who: ALICE }),
              await bad('GET', `priceReports/${BC}/${CK}/r_legacy_1/note`, { who: ALICE })];
  return { ok: rs.every(r => r.status === 401), detail: `statuses=${rs.map(r => r.status).join(',')}` };
});
await t('D5-P05', 'ancestor reads cannot bypass (root, root shallow, /priceReportsPublic, unauth + auth)', async () => {
  const rs = [await bad('GET', ''), await bad('GET', '', { who: ALICE }), await bad('GET', '', { query: '&shallow=true' }),
              await bad('GET', 'priceReportsPublic'), await bad('GET', 'priceReportsPublic', { who: ALICE })];
  return { ok: rs.every(r => r.status === 401 && !hasPII(r.json)), detail: `statuses=${rs.map(r => r.status).join(',')}` };
});
await t('D5-P08', 'public keys expose no user identifier; a uid-shaped report id is rejected', async () => {
  const r = await q('GET', 'priceReportsPublic/v1', { who: 'owner' });
  const keys = [];
  for (const [bc, chains] of Object.entries(r.json || {})) { keys.push(bc); for (const [ck, recs] of Object.entries(chains)) { keys.push(ck); keys.push(...Object.keys(recs)); } }
  const w = await bad('PUT', `${P}/${ALICE}`, { body: validRec(), who: ALICE });
  const shapes = keys.every(k => pr.isReportBarcode(k) || pr.isReportChainKey(k) || pr.isReportId(k) || /^m_[0-9a-f]{20}$/.test(k));
  return { ok: shapes && !keys.some(k => k.includes(ALICE) || k.includes(BOB)) && w.status === 401, detail: `keys=${keys.length} uidKeyWrite=${w.status}` };
});

// ═════════════ D5-W — Write integrity (real rules engine) ═════════════
await t('D5-W01', 'unauthenticated write denied', async () => {
  const r = await bad('PUT', `${P}/${rid(20)}`, { body: validRec() });
  return { ok: r.status === 401 && (await q('GET', `${P}/${rid(20)}`, { who: 'owner' })).json === null };
});
await t('D5-W02', '3.2.8 read-only contract: a perfectly valid authenticated (anonymous + member) report create is DENIED (was: accepted); nothing stored', async () => {
  const ids = [rid(22), rid(23), rid(24)];
  const rs = [await bad('PUT', `${P}/${ids[0]}`, { body: validRec(4.5), who: ALICE }), await bad('PUT', `${P}/${ids[1]}`, { body: validRec(4.5), who: BOB }),
              await bad('POST', P, { body: validRec(4.5), who: ALICE }), await bad('PUT', `priceReportsPublic/v1/7290000000017/${CK}/${ids[2]}`, { body: validRec(4.5), who: ALICE })];
  const recs = Object.keys((await q('GET', P, { who: 'owner' })).json || {});
  return { ok: rs.every(r => r.status === 401) && recs.length === 3 && !ids.some(i => recs.includes(i)), detail: `statuses=${rs.map(r => r.status).join(',')} records=${recs.length}` };
});
await t('D5-W03', 'extra (non-personal) fields rejected', async () => {
  const rs = [await bad('PUT', `${P}/${rid(22)}`, { body: { ...validRec(), source: 'x' }, who: ALICE }),
              await bad('PUT', `${P}/${rid(23)}`, { body: { ...validRec(), status: 'pending' }, who: ALICE })];
  return { ok: rs.every(r => r.status === 401), detail: rs.map(r => r.status).join(',') };
});
await t('D5-W04', 'personal fields (uid, display name, group, note, email, device) rejected', async () => {
  const fields = { reportedByUserId: ALICE, reportedByDisplayName: 'A', groupId: '111111', note: 'hi', email: 'a@b.invalid', deviceId: 'd1' };
  const rs = [];
  let i = 30;
  for (const [k, v] of Object.entries(fields)) rs.push(await bad('PUT', `${P}/${rid(i++)}`, { body: { ...validRec(), [k]: v }, who: ALICE }));
  return { ok: rs.every(r => r.status === 401), detail: rs.map(r => r.status).join(',') };
});
await t('D5-W05', 'invalid prices rejected (0, negative, 10000, 1e9, string); under the read-only contract the valid boundaries 0.01 / 9999.99 are ALSO denied (was: accepted)', async () => {
  const badP = [0, -1, 10000, 1e9, '5', 0.001, 0.01, 9999.99];
  const rs = []; let i = 40;
  for (const p of badP) rs.push(await bad('PUT', `${P}/${rid(i++)}`, { body: { reportedPrice: p, reportedAt: SV }, who: ALICE }));
  return { ok: rs.every(r => r.status === 401), detail: `statuses=${rs.map(r => r.status).join(',')}` };
});
await t('D5-W06', 'invalid timestamps rejected (client-set past/future/now-ish number, ISO string, missing server value)', async () => {
  const ts = [Date.now() - 60_000, Date.now() + 3600_000, Date.now(), new Date().toISOString(), 0, true];
  const rs = []; let i = 60;
  for (const v of ts) rs.push(await bad('PUT', `${P}/${rid(i++)}`, { body: { reportedPrice: 5, reportedAt: v }, who: ALICE }));
  return { ok: rs.every(r => r.status === 401), detail: rs.map(r => r.status).join(',') };
});
await t('D5-W07', 'malformed identifiers rejected (barcode, chainKey, reportId, traversal-like)', async () => {
  const paths = [`priceReportsPublic/v1/abc/${CK}/${rid(70)}`, `priceReportsPublic/v1/1234567/${CK}/${rid(71)}`,
    `priceReportsPublic/v1/123456789012345/${CK}/${rid(72)}`, `priceReportsPublic/v1/${BC}/a_b/${rid(73)}`,
    `priceReportsPublic/v1/${BC}/7290027600007_/${rid(74)}`, `priceReportsPublic/v1/${BC}/${CK}/r_123_abc`,
    `priceReportsPublic/v1/${BC}/${CK}/R_${String(now).padStart(13, '0')}_abcdefgh`, `priceReportsPublic/v1/${BC}/${CK}/${rid(75)}x`,
    `priceReportsPublic/v1/${BC}/%2E%2E/${rid(76)}`];
  const rs = [];
  for (const p of paths) rs.push(await bad('PUT', p, { body: validRec(), who: ALICE }));
  return { ok: rs.every(r => r.status === 401 || r.status === 400), detail: rs.map(r => r.status).join(',') };
});
await t('D5-W08', 'overwriting an existing report denied (PUT, PATCH child, PUT child) — by author and others', async () => {
  const rs = [await bad('PUT', `${P}/${storedId}`, { body: validRec(1.23), who: ALICE }),
              await bad('PUT', `${P}/${storedId}`, { body: validRec(1.23), who: BOB }),
              await bad('PATCH', `${P}/${storedId}`, { body: { reportedPrice: 1.23 }, who: ALICE }),
              await bad('PUT', `${P}/${storedId}/reportedPrice`, { body: 1.23, who: ALICE })];
  const v = (await q('GET', `${P}/${storedId}`)).json;
  return { ok: rs.every(r => r.status === 401) && v.reportedPrice === 4.5, detail: rs.map(r => r.status).join(',') };
});
await t('D5-W09', 'deletion denied (DELETE record, PUT null, DELETE chain/barcode level)', async () => {
  const rs = [await bad('DELETE', `${P}/${storedId}`, { who: ALICE }), await bad('PUT', `${P}/${storedId}`, { body: null, who: ALICE }),
              await bad('DELETE', P, { who: ALICE }), await bad('DELETE', `priceReportsPublic/v1/${BC}`, { who: ALICE }),
              await bad('DELETE', `priceReportsPublic/v1/${BC}`)];
  const v = (await q('GET', `${P}/${storedId}`)).json;
  return { ok: rs.every(r => r.status === 401) && v?.reportedPrice === 4.5, detail: rs.map(r => r.status).join(',') };
});
await t('D5-W10', 'parent-level replacement cannot bypass (PUT at chainKey, barcode, v1, root node)', async () => {
  const body = { [rid(80)]: validRec() };
  const rs = [await bad('PUT', P, { body, who: ALICE }), await bad('PUT', `priceReportsPublic/v1/${BC}`, { body: { [CK]: body }, who: ALICE }),
              await bad('PUT', 'priceReportsPublic/v1', { body: { [BC]: { [CK]: body } }, who: ALICE }),
              await bad('PUT', 'priceReportsPublic', { body: {}, who: ALICE })];
  const intact = Object.keys((await q('GET', P)).json || {}).length >= 3;
  return { ok: rs.every(r => r.status === 401) && intact, detail: rs.map(r => r.status).join(',') };
});
await t('D5-W11', 'multi-location update cannot bypass (valid new + overwrite; valid new + legacy write; valid new + extra field)', async () => {
  const ok1 = rid(90);
  const rs = [
    await bad('PATCH', '', { body: { [`${P}/${ok1}`]: validRec(), [`${P}/${storedId}`]: validRec(9.99) }, who: ALICE }),
    await bad('PATCH', '', { body: { [`${P}/${ok1}`]: validRec(), [`priceReports/${BC}/${CK}/x`]: { reportedPrice: 1 } }, who: ALICE }),
    await bad('PATCH', '', { body: { [`${P}/${ok1}`]: validRec(), [`${P}/${rid(91)}/note`]: 'x' }, who: ALICE }),
    await bad('PATCH', 'priceReportsPublic/v1', { body: { [`${BC}/${CK}/${storedId}`]: validRec(9.99) }, who: ALICE }),
  ];
  const none = (await q('GET', `${P}/${ok1}`)).json === null && (await q('GET', `${P}/${storedId}`)).json.reportedPrice === 4.5;
  return { ok: rs.every(r => r.status === 401) && none, detail: rs.map(r => r.status).join(',') };
});
await t('D5-W12', 'identity spoofing: no identity is retained, so any identity claim (own or another uid) is rejected', async () => {
  const rs = [await bad('PUT', `${P}/${rid(95)}`, { body: { ...validRec(), reportedByUserId: BOB }, who: ALICE }),
              await bad('PUT', `${P}/${rid(96)}`, { body: { ...validRec(), reportedByUserId: ALICE }, who: ALICE }),
              await bad('PUT', `${P}/${rid(97)}`, { body: { ...validRec(), uid: BOB }, who: ALICE })];
  return { ok: rs.every(r => r.status === 401), detail: rs.map(r => r.status).join(',') };
});
await t('D5-W13', 'invalid types / missing required fields rejected', async () => {
  const bodies = [{ reportedPrice: 5 }, { reportedAt: SV }, { reportedPrice: { v: 5 }, reportedAt: SV }, { reportedPrice: 5, reportedAt: { v: 1 } },
                  { reportedPrice: null, reportedAt: SV }, 5, 'x', [5]];
  const rs = []; let i = 100;
  for (const b of bodies) rs.push(await bad('PUT', `${P}/${rid(i++)}`, { body: b, who: ALICE }));
  return { ok: rs.every(r => r.status === 401 || r.status === 400), detail: rs.map(r => r.status).join(',') };
});
await t('D5-W14', 'other protected paths stay isolated (unauth/non-owner denied; owner/member allowed); non-D5 rules unchanged', async () => {
  const den = [await bad('GET', `userPriceOverrides/${ALICE}`), await bad('GET', `userPriceOverrides/${ALICE}`, { who: BOB }),
               await bad('GET', 'manualPrices/111111', { who: BOB }), await bad('GET', 'groups/111111', { who: BOB }),
               await bad('PUT', `prices/${BC}/${CK}/price`, { body: 0.5, who: ALICE }), await bad('GET', 'analytics/events', { who: ALICE })];
  const allow = [await q('GET', `userPriceOverrides/${ALICE}`, { who: ALICE }), await q('GET', 'manualPrices/111111', { who: ALICE })];
  // Baseline = the LIVE Production rules (27b6d30a), not the stale b9b437d repo file. Outside the
  // report nodes and the RG-03 group/invite nodes, the release file must equal live exactly.
  const outside = r => { const x = { ...parseRules(r).rules }; for (const k of ['priceReports', 'priceReportsPublic', 'groups', 'groupInvites']) delete x[k]; return JSON.stringify(x); };
  const unchanged = outside(RULES_PRIMARY) === outside(LIVE_RULES);
  return { ok: den.every(r => r.status === 401) && allow.every(r => r.status === 200) && unchanged,
           detail: `denied=${den.map(r => r.status).join(',')} allowed=${allow.map(r => r.status).join(',')} rulesOutsideReports+Groups==live=${unchanged}` };
});
await t('D5-W15', 'ONE authoritative rules file: firebase.json → firebase-rules.json, stale firebaserules.json absent; legacy closed + public node read-only in it', async () => {
  const { existsSync } = await import('node:fs');
  const cfg = JSON.parse(readFileSync(new URL('firebase.json', ROOT), 'utf8'));
  const r = parseRules(RULES_PRIMARY).rules;
  const ok = cfg?.database?.rules === 'firebase-rules.json' && !existsSync(new URL('firebaserules.json', ROOT)) &&
             JSON.stringify(r.priceReports) === '{".read":false,".write":false}' && JSON.stringify(r.priceReportsPublic) === '{".write":false,"v1":{".read":true}}';
  return { ok, detail: `firebase.json→${cfg?.database?.rules} secondaryPresent=${existsSync(new URL('firebaserules.json', ROOT))} legacy=${JSON.stringify(r.priceReports)} public=${JSON.stringify(r.priceReportsPublic)}` };
});

// ═════════════ D5-C — REAL client SDK 10.12.0: baseline 3.2.7 vs current ═════════════
const SDK_DIR = process.env.D5_FIREBASE_SDK_DIR;
let sdk = null;
if (SDK_DIR) {
  try {
    const req = createRequire(SDK_DIR.replace(/\/?$/, '/') + 'package.json');
    const appM = await import(pathToFileURL(req.resolve('firebase/app')).href);
    const dbM  = await import(pathToFileURL(req.resolve('firebase/database')).href);
    sdk = { ...appM, ...dbM };
  } catch (e) { out('  (SDK load failed: ' + e.message + ')'); }
}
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
let appN = 0;
function clientDb(uid) {
  const app = sdk.initializeApp({ projectId: PROJECT, databaseURL: `http://${HOST}?ns=${NS_MAIN}` }, `d5-${uid || 'anon'}-${appN++}`);
  const db = sdk.getDatabase(app);
  sdk.connectDatabaseEmulator(db, HOST.split(':')[0], Number(HOST.split(':')[1]), uid ? { mockUserToken: { sub: uid, user_id: uid } } : undefined);
  return { app, db };
}
function loadClient(src, { db, uid }) {
  const toasts = [], els = { 'report-price-input': { value: '4.2' }, 'report-note-input': { value: 'PRIVATE-NOTE-PII' },
                             'report-overlay': { classList: { add() {}, remove() {} } } };
  const isValidBarcode = b => /^(?:\d{8}|\d{12,14})$/.test(String(b || ''));
  const isValidPrice = p => { const n = parseFloat(p); return !isNaN(n) && n > 0 && n < 10000; };
  const ctx = { db, ref: sdk.ref, get: sdk.get, set: sdk.set, serverTimestamp: sdk.serverTimestamp, myId: uid, myName: 'ALICE-NAME-PII', groupId: '',
    myProfile: {}, isValidBarcode, isValidPrice, sanitize: (s, m = 200) => String(s || '').trim().slice(0, m), console: { log() {}, warn() {}, error() {} },
    document: { getElementById: id => els[id] || null }, toast: m => toasts.push(m), closeOL2() {},
    window: { showProductPricesEnhanced() {} }, selectedProduct: { barcode: BC },
    _currentScanProduct: null, _pdBarcode: null, _reportContext: { chainKey: CK, storeName: 'SynChain', officialPrice: 6.5, productName: 'Milk' }, ...pr,
    prBuildCommunityWarnings: pr.buildCommunityWarnings };   // app.js imports it under this alias
  const code = [fnSrc(src, 'fetchAllPriceLayers'), fnSrc(src, 'buildDisplayPrices'), fnSrc(src, 'buildCommunityWarnings'), winSrc(src, 'submitReport')].join('\n');
  const fns = load(code, '({ fetchAllPriceLayers, buildDisplayPrices })', ctx);
  return { ...fns, submitReport: ctx.window.submitReport, toasts };
}
if (!sdk) {
  for (const id of ['D5-C01', 'D5-C02', 'D5-C03', 'D5-C04', 'D5-C05']) out(`  ⚪ ${id} NOT VERIFIED — Firebase JS SDK not available (set D5_FIREBASE_SDK_DIR)`);
} else {
  await t('D5-C01', 'REAL baseline 3.2.7 reader + SDK: legacy report read DENIED → handled, official prices still returned, no crash', async () => {
    const { db } = clientDb(BOB);                       // reader with no personal data of its own
    const c = loadClient(BASE_APP, { db, uid: BOB });
    const layers = await c.fetchAllPriceLayers(BC);
    const disp = c.buildDisplayPrices(layers);
    return { ok: layers.official.length === 1 && Object.keys(layers.reports).length === 0 && disp.prices.length === 1 && disp.warnings.length === 0 && !hasPII(layers),
             detail: `official=${layers.official.length} reports=${Object.keys(layers.reports).length} warnings=${disp.warnings.length}` };
  });
  await t('D5-C02', 'REAL baseline 3.2.7 submitReport + SDK: legacy write (with uid/name/note) DENIED, error toast, nothing stored', async () => {
    const { db } = clientDb(ALICE);
    const c = loadClient(BASE_APP, { db, uid: ALICE });
    unauthorized.attempted++;
    await c.submitReport();
    const legacy = (await q('GET', `priceReports/${BC}/${CK}`, { who: 'owner' })).json;
    const leaked = Object.keys(legacy || {}).filter(k => k !== 'r_legacy_1');
    if (leaked.length) unauthorized.allowed++;
    return { ok: leaked.length === 0 && c.toasts.some(m => m.startsWith('❌')), detail: `newLegacyRecords=${leaked.length} toast=${JSON.stringify(c.toasts)}` };
  });
  await t('D5-C03', 'official prices remain usable for the baseline client (prices/ public read via SDK)', async () => {
    const { db } = clientDb(null);
    const snap = await sdk.get(sdk.ref(db, `prices/${BC}`));
    return { ok: snap.exists() && snap.val()[CK].price === 6.5 };
  });
  await t('D5-C04', 'REAL current reader + SDK: reads sanitized node; warnings computed from public reports only', async () => {
    const { db } = clientDb(BOB);
    const c = loadClient(CUR_APP, { db, uid: BOB });
    const layers = await c.fetchAllPriceLayers(BC);
    const disp = c.buildDisplayPrices(layers);
    const w = disp.warnings.find(x => x.chainKey === CK);
    return { ok: layers.reportsUnavailable === false && !!w && w.reportCount >= 2 && !hasPII(layers) && !hasPII(disp),
             detail: `warning=${JSON.stringify(w && { n: w.reportCount, min: w.reportedMin, max: w.reportedMax })}` };
  });
  await t('D5-C05', 'REAL current submitReport + SDK under the 3.2.8 read-only contract: write DENIED (was: stored), error toast, nothing stored; note/uid/name never written', async () => {
    const { db } = clientDb(ALICE);
    const c = loadClient(CUR_APP, { db, uid: ALICE });
    const before = Object.keys((await q('GET', P, { who: 'owner' })).json || {});
    unauthorized.attempted++;
    await c.submitReport();
    const after = (await q('GET', P, { who: 'owner' })).json || {};
    const added = Object.keys(after).filter(k => !before.includes(k));
    if (added.length) unauthorized.allowed++;
    const all = JSON.stringify(await q('GET', '', { who: 'owner' }));
    return { ok: added.length === 0 && !all.includes('PRIVATE-NOTE-PII') && c.toasts.some(m => m.startsWith('❌')),
             detail: `added=${added.length} toast=${JSON.stringify(c.toasts)}` };
  });
}

// ═════════════ D5-M (emulator) — migration CLI against the real emulator ═════════════
await t('D5-M07E', 'migration CLI on the emulator: dry-run changes NOTHING; --apply writes sanitized records only; legacy untouched', async () => {
  const { spawnSync } = await import('node:child_process');
  const snap = async () => JSON.stringify((await q('GET', '', { who: 'owner' })).json);
  const before = await snap();
  const env = { ...process.env, FIREBASE_DATABASE_EMULATOR_HOST: HOST };
  const args = ['scripts/d5-migrate-price-reports.mjs', '--emulator', '--project', PROJECT, '--as-of', new Date().toISOString()];
  const dry = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8' });
  const afterDry = await snap();
  const app = spawnSync(process.execPath, [...args, '--apply'], { cwd: ROOT, env, encoding: 'utf8' });
  const pub = (await q('GET', `priceReportsPublic/v1/${BC}/${CK}`)).json || {};
  const migrated = Object.entries(pub).filter(([k]) => k.startsWith('m_'));
  const legacyStill = (await q('GET', `priceReports/${BC}/${CK}/r_legacy_1`, { who: 'owner' })).json;
  return { ok: dry.status === 0 && before === afterDry && JSON.parse(dry.stdout).writes === 0 && app.status === 0 && JSON.parse(app.stdout).writes === 1 &&
               migrated.length === 1 && Object.keys(migrated[0][1]).sort().join() === 'reportedAt,reportedPrice' && !hasPII(pub) && !!legacyStill &&
               !hasPII(dry.stdout + dry.stderr + app.stdout + app.stderr),
           detail: `dryRunUnchanged=${before === afterDry} applyWrites=${JSON.parse(app.stdout || '{}').writes} migratedVisible=${migrated.length}` };
});

// ═════════════ D5-N — Negative controls: unsafe RULES variants in isolated namespaces ═════════════
// Variants of the 3.2.8 read-only release file (the node line is replaced verbatim).
const PUB_LINE = '"priceReportsPublic": { ".write": false, "v1": { ".read": true } }';
const pub = v1 => s => s.replace(PUB_LINE, `"priceReportsPublic": { ".write": false, "v1": ${v1} }`);
const variants = {
  'public-legacy-read':      s => s.replace('"priceReports": { ".read": false, ".write": false }', '"priceReports": { ".read": true, ".write": false }'),
  'legacy-descendant-write': s => s.replace('"priceReports": { ".read": false, ".write": false }',
                                            '"priceReports": { ".read": false, ".write": false, "$b": { "$c": { "$r": { ".write": "auth !== null" } } } }'),
  'client-create-allowed':   pub('{ ".read": true, "$b": { "$c": { "$r": { ".write": "auth !== null && !data.exists()" } } } }'),
  'no-overwrite-guard':      pub('{ ".read": true, "$b": { "$c": { "$r": { ".write": "auth !== null" } } } }'),
  'no-auth-required':        pub('{ ".read": true, "$b": { "$c": { "$r": { ".write": true } } } }'),
  'ancestor-write-grant':    pub('{ ".read": true, ".write": "auth !== null" }'),
  'ancestor-read-grant':     s => s.replace('"rules": {', '"rules": { ".read": true,'),
};
const detectors = {
  'public-legacy-read':      async ns => (await q('GET', `priceReports/${BC}`, { ns })).status === 200,
  'legacy-descendant-write': async ns => (await q('PUT', `priceReports/${BC}/${CK}/r_neg`, { body: { note: 'x' }, who: ALICE, ns })).status === 200,
  'client-create-allowed':   async ns => (await q('PUT', `${P}/${rid(200)}`, { body: validRec(), who: ALICE, ns })).status === 200,
  'no-overwrite-guard':      async ns => (await q('PUT', `${P}/${storedId}`, { body: validRec(1), who: BOB, ns })).status === 200,
  'no-auth-required':        async ns => (await q('PUT', `${P}/${rid(202)}`, { body: validRec(), ns })).status === 200,
  'ancestor-write-grant':    async ns => (await q('PUT', `priceReportsPublic/v1/${BC}`, { body: {}, who: ALICE, ns })).status === 200,
  'ancestor-read-grant':     async ns => { const r = await q('GET', '', { ns }); return r.status === 200 && hasPII(r.json); },
};
const fired = [], missed = [], badMutation = [];
for (const [name, mutate] of Object.entries(variants)) {
  const text = mutate(RULES_PRIMARY.replace(/\r\n/g, '\n'));
  if (text === RULES_PRIMARY.replace(/\r\n/g, '\n')) { badMutation.push(name); continue; }
  const ns = `d5-neg-${name}`;
  const r = await setRules(ns, text);
  if (r.status !== 200) { badMutation.push(name + ':' + r.status); continue; }
  await seed(ns, seedTree());
  ((await detectors[name](ns)) ? fired : missed).push(name);
  // and the SAME detector must NOT fire on the real rules (main namespace)
  if (await detectors[name](NS_MAIN)) missed.push(name + '(fires-on-real-rules!)');
}
await t('D5-N-RULES', 'detectors fire on every unsafe rules variant and never on the real rules', async () =>
  ({ ok: missed.length === 0 && badMutation.length === 0 && fired.length === Object.keys(variants).length,
     detail: `fired=${fired.join(',')} missed=${missed.join(',') || 'none'} badMutation=${badMutation.join(',') || 'none'}` }));

out(`\n── Unauthorized operations: attempted=${unauthorized.attempted} allowed=${unauthorized.allowed} ──`);
await t('D5-UNAUTH', 'zero successful unauthorized reads/writes against the real rules', async () => ({ ok: unauthorized.allowed === 0 && unauthorized.attempted > 0 }));
out(`\n── Results: ${passed} passed, ${failed} failed ──`);
for (const a of (sdk ? sdk.getApps() : [])) await sdk.deleteApp(a).catch(() => {});
process.exit(failed ? 1 : 0);
