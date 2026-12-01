// tests/emulator/rg03-groups.emulator.mjs — PROD-AUTH-002 RG-03 (3.2.8): group invitations and
// membership authorization on the REAL Firebase RTDB rules engine.
//
// Runs ONLY against a local RTDB emulator for a `demo-*` project. Loads the authoritative release
// rules (firebase-rules.json, or RG03_RULES) and the hash-pinned LIVE Production rules fixture
// (fixtures/live-rules-27b6d30a.json) into separate namespaces. Synthetic users/groups only.
//
//   firebase emulators:exec --only database --project demo-rg03 "node tests/emulator/rg03-groups.emulator.mjs"
// Env: RG03_EMULATOR_HOST (default 127.0.0.1:9311), RG03_PROJECT (default demo-rg03),
//      D5_FIREBASE_SDK_DIR = dir whose node_modules has firebase@10.12.0 (client section).
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const HOST = process.env.RG03_EMULATOR_HOST || '127.0.0.1:9311';
const PROJECT = process.env.RG03_PROJECT || 'demo-rg03';
if (!/^demo-[a-z0-9-]+$/.test(PROJECT) || !/^(127\.0\.0\.1|localhost):\d+$/.test(HOST)) { console.error('REFUSED: demo-* + local emulator only'); process.exit(3); }
const ROOT = new URL('../../', import.meta.url);
const sha = b => createHash('sha256').update(b).digest('hex');
const CAND = readFileSync(process.env.RG03_RULES || new URL('firebase-rules.json', ROOT), 'utf8');
const LIVE_BUF = readFileSync(new URL('tests/emulator/fixtures/live-rules-27b6d30a.json', ROOT));
if (sha(LIVE_BUF) !== '27b6d30aaa38a542c191da60559abf509e67ce8f604b054cc0282b342afd3b7b') { console.error('ABORT: live fixture hash mismatch'); process.exit(4); }
const LIVE = LIVE_BUF.toString('utf8');

let passed = 0, failed = 0;
const unauthorized = { attempted: 0, allowed: 0, reads: 0, readsAllowed: 0 };
const out = s => process.stdout.write(s + '\n');
async function t(id, req, fn) {
  let ok = false, detail = '';
  try { const r = await fn(); ok = r === true || r?.ok === true; detail = r?.detail || ''; } catch (e) { detail = 'threw: ' + e.message; }
  if (ok) passed++; else failed++;
  out(`  ${ok ? '✅' : '❌'} ${id} ${req}${detail ? ' — ' + detail : ''}`);
}

// ── REST helpers ──────────────────────────────────────────────────────────────
const B = `http://${HOST}`;
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = uid => { const n = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: uid, user_id: uid, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`,
    iat: n, exp: n + 3600, auth_time: n, firebase: { sign_in_provider: 'anonymous', identities: {} } })}.`; };
const NS = { cand: `${PROJECT}-cand`, live: `${PROJECT}-live` };
async function q(method, p, { body, who = null, ns = NS.cand, query = '' } = {}) {
  const auth = who === 'owner' ? '' : who ? `&auth=${idToken(who)}` : '';
  const r = await fetch(`${B}/${p}.json?ns=${ns}${auth}${query}`, { method,
    headers: who === 'owner' ? { Authorization: 'Bearer owner' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { status: r.status, json };
}
const okS = s => s >= 200 && s < 300;
/** An operation that MUST be denied: counted as an unauthorized attempt. */
async function bad(method, p, opts = {}) {
  const r = await q(method, p, opts);
  if (method === 'GET') { unauthorized.reads++; if (okS(r.status)) unauthorized.readsAllowed++; }
  else { unauthorized.attempted++; if (okS(r.status)) unauthorized.allowed++; }
  return r;
}
const own = p => q('GET', p, { who: 'owner' });
const setRules = (ns, text) => fetch(`${B}/.settings/rules.json?ns=${ns}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: text });
const canon = v => v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const allDenied = rs => ({ ok: rs.length > 0 && rs.every(r => !okS(r.status) && (r.status === 401 || r.status === 400)), detail: `${rs.length} attempts, statuses=${[...new Set(rs.map(r => r.status))].join(',')}` });

// ── Synthetic identities and data ─────────────────────────────────────────────
const U = n => `${n}Uid`.padEnd(28, '0');
const ALICE = U('alice'), BOB = U('bob'), CAROL = U('carol'), DAVE = U('dave'), EVE = U('eve'), FRANK = U('frank'), JOE = U('joe'), MAL = U('mallory'), KIM = U('kim'), OSC = U('oscar');   // OSC never joins anything
const G1 = '111111', G2 = '222222', G0 = '333333', GNEW = '444444', GNEW2 = '555555';
const now = Date.now(), HOUR = 3600_000;
let tokN = 0;
const tok = () => { const r = createHash('sha256').update(`rg03-${tokN++}-${now}`).digest('base64url').slice(0, 22); return r; };
const T = { exp: tok(), used: tok(), g2: tok(), staleIssuer: tok() };
const inv = (g, by, exp = now + HOUR, n = 'Fam') => ({ g, n, by, exp });
const seedTree = () => ({
  prices: { '7290004131074': { s1: { price: 6.5 } } },
  groups: {
    [G1]: { info: { name: 'SynFamily', code: G1 }, members: { [ALICE]: { name: 'A', id: ALICE }, [BOB]: { name: 'B', id: BOB }, [FRANK]: { name: 'F', id: FRANK } },
            items: { i1: { name: 'Milk', bought: false } } },
    [G2]: { info: { name: 'Other', code: G2 }, members: { [DAVE]: { name: 'D', id: DAVE }, [FRANK]: { name: 'F', id: FRANK } }, items: { i9: { name: 'Bread' } } },
    [G0]: { info: { name: 'Abandoned', code: G0 }, items: { s: { name: 'ORPHAN-PII' } } },        // zero members
  },
  groupInvites: { [T.exp]: inv(G1, ALICE, now - 1000), [T.used]: { ...inv(G1, ALICE), usedBy: KIM }, [T.g2]: inv(G2, DAVE),
                  [T.staleIssuer]: inv(G1, EVE) },                                               // EVE is no longer a member
  manualPrices: { [G1]: { '7290004131074': { m1: { price: 9 } } } },
  notifications: { [G1]: { n1: { text: 'x' } } }, favorites: { [G1]: { f1: { name: 'Milk' } } },
  users: { [ALICE]: { groups: { [G1]: { groupId: G1 } } } },
});

// ── Install + seed ────────────────────────────────────────────────────────────
try { await fetch(`${B}/.json?ns=${NS.cand}`, { signal: AbortSignal.timeout(3000) }); }
catch (_) { out('NOT VERIFIED: emulator not reachable at ' + HOST); process.exit(2); }
for (const [ns, text] of [[NS.cand, CAND], [NS.live, LIVE]]) {
  const r = await setRules(ns, text);
  if (r.status !== 200) { out(`NOT VERIFIED: rules rejected for ${ns}: HTTP ${r.status} ${await r.text()}`); process.exit(2); }
  await q('PUT', '', { body: seedTree(), who: 'owner', ns });
}
const back = await (await fetch(`${B}/.settings/rules.json?ns=${NS.cand}`, { headers: { Authorization: 'Bearer owner' } })).text();
out(`  (candidate rules sha256 ${sha(Buffer.from(CAND))} — emulator round-trip ${back === CAND ? 'byte-identical' : 'NOT identical'})`);
out(`\n── Suite RG-03 GROUPS (REAL RTDB emulator, project ${PROJECT}) ──`);

const join = (uid, g, token, extra = {}) => ({ [`groups/${g}/members/${uid}`]: { name: 'N', id: uid, joined: now, invite: token, ...extra }, [`groupInvites/${token}/usedBy`]: uid });
const issue = (who, token, rec, ns) => q('PUT', `groupInvites/${token}`, { who, body: rec, ns });

await t('RG3-01', 'existing members keep access: group read, list items push/update/delete, info rename, own profile set+update, family data; multi-group member reads both', async () => {
  const r = [await q('GET', `groups/${G1}`, { who: ALICE }), await q('POST', `groups/${G1}/items`, { who: ALICE, body: { name: 'Eggs' } }),
    await q('PATCH', `groups/${G1}/items/i1`, { who: BOB, body: { bought: true } }), await q('PATCH', `groups/${G1}/items`, { who: ALICE, body: { 'i1/qty': 2, 'i2': { name: 'Tea' } } }),
    await q('DELETE', `groups/${G1}/items/i2`, { who: ALICE }), await q('PUT', `groups/${G1}/info/name`, { who: ALICE, body: 'SynFamily2' }),
    await q('PUT', `groups/${G1}/members/${BOB}`, { who: BOB, body: { userId: BOB, displayName: 'Bobby', role: 'member', joinedAt: now } }),
    await q('PATCH', `groups/${G1}/members/${ALICE}`, { who: ALICE, body: { userId: ALICE, displayName: 'A', role: 'member', updatedAt: now } }),
    await q('GET', `manualPrices/${G1}`, { who: ALICE }), await q('GET', `notifications/${G1}`, { who: BOB }), await q('GET', `favorites/${G1}`, { who: ALICE }),
    await q('GET', `groups/${G1}`, { who: FRANK }), await q('GET', `groups/${G2}`, { who: FRANK }), await q('GET', `groups/${G1}/info`, { who: FRANK })];
  return { ok: r.every(x => x.status === 200), detail: `${r.length} ops, statuses=${r.map(x => x.status).join(',')}` };
});
await t('RG3-02', 'legitimate group creation: one atomic update (info + creator member) succeeds; creator reads + writes list', async () => {
  const c = await q('PATCH', '', { who: CAROL, body: { [`groups/${GNEW}/info`]: { name: 'CarolFam', code: GNEW }, [`groups/${GNEW}/members/${CAROL}`]: { name: 'C', id: CAROL, joined: now } } });
  const r = await q('GET', `groups/${GNEW}`, { who: CAROL }), w = await q('POST', `groups/${GNEW}/items`, { who: CAROL, body: { name: 'x' } });
  return { ok: c.status === 200 && r.status === 200 && w.status === 200 && !!r.json?.members?.[CAROL], detail: `create=${c.status} read=${r.status} item=${w.status}` };
});
let T1;
await t('RG3-03', 'valid invite: member issues (128-bit token, ≤7d), invitee reads exact token, joins atomically (member + usedBy), then reads group', async () => {
  T1 = tok();
  const i = await issue(ALICE, T1, inv(G1, ALICE));
  const rd = await q('GET', `groupInvites/${T1}`, { who: JOE });
  const j = await q('PATCH', '', { who: JOE, body: join(JOE, G1, T1) });
  const g = await q('GET', `groups/${G1}`, { who: JOE });
  return { ok: i.status === 200 && rd.status === 200 && Object.keys(rd.json).sort().join() === 'by,exp,g,n' && j.status === 200 && g.status === 200 && (await own(`groupInvites/${T1}/usedBy`)).json === JOE,
    detail: `issue=${i.status} read=${rd.status} fields=${Object.keys(rd.json || {}).sort().join('+')} join=${j.status} groupRead=${g.status}` };
});
await t('RG3-04', 'six-digit group ID alone grants nothing: self-join PUT/PATCH (no invite, invite=group id, invite=null) and info read denied', async () =>
  allDenied([await bad('PUT', `groups/${G1}/members/${MAL}`, { who: MAL, body: { name: 'M', id: MAL } }),
    await bad('PATCH', `groups/${G1}/members/${MAL}`, { who: MAL, body: { name: 'M', userId: MAL, role: 'member' } }),
    await bad('PATCH', '', { who: MAL, body: join(MAL, G1, G1) }), await bad('PUT', `groups/${G1}/members/${MAL}`, { who: MAL, body: { name: 'M', invite: G1 } }),
    await bad('GET', `groups/${G1}/info`, { who: MAL }), await bad('GET', `groups/${G1}/info`), await bad('GET', `groups/${G1}`, { who: MAL })]));
await t('RG3-05', 'invalid invites rejected: unknown well-formed token, malformed tokens, non-string invite', async () => {
  const u = tok();
  return allDenied([await bad('PATCH', '', { who: MAL, body: join(MAL, G1, u) }), await bad('PATCH', '', { who: MAL, body: join(MAL, G1, 'short') }),
    await bad('PATCH', '', { who: MAL, body: join(MAL, G1, '../../groups/111111') }),
    await bad('PUT', `groups/${G1}/members/${MAL}`, { who: MAL, body: { name: 'M', invite: 12345 } })]);
});
await t('RG3-06', 'expired invite rejected; issuing an invite already expired or lasting > 7 days rejected', async () =>
  allDenied([await bad('PATCH', '', { who: MAL, body: join(MAL, G1, T.exp) }),
    await bad('PUT', `groupInvites/${tok()}`, { who: ALICE, body: inv(G1, ALICE, now - 1) }),
    await bad('PUT', `groupInvites/${tok()}`, { who: ALICE, body: inv(G1, ALICE, now + 8 * 24 * HOUR) })]));
await t('RG3-07', 'revocation: any member deletes an invite → it can no longer be used; a non-member cannot revoke', async () => {
  const T2 = tok(), T3 = tok();
  const i2 = await issue(ALICE, T2, inv(G1, ALICE)), i3 = await issue(ALICE, T3, inv(G1, ALICE));
  const rv = await q('DELETE', `groupInvites/${T2}`, { who: BOB });
  const use = await bad('PATCH', '', { who: MAL, body: join(MAL, G1, T2) });
  const nm = await bad('DELETE', `groupInvites/${T3}`, { who: MAL });
  return { ok: i2.status === 200 && i3.status === 200 && rv.status === 200 && use.status === 401 && nm.status === 401 && (await own(`groupInvites/${T3}`)).json !== null,
    detail: `revokeByMember=${rv.status} useRevoked=${use.status} revokeByNonMember=${nm.status}` };
});
await t('RG3-08', 'wrong-group invite rejected (a valid G2 invite cannot join G1)', async () =>
  allDenied([await bad('PATCH', '', { who: MAL, body: join(MAL, G1, T.g2) }),
    await bad('PATCH', '', { who: MAL, body: { [`groups/${G1}/members/${MAL}`]: { name: 'M', id: MAL, invite: T.g2 }, [`groupInvites/${T.g2}/usedBy`]: MAL } })]));
await t('RG3-09', 'unauthorized invite creation/mutation rejected: non-member, forged issuer, other group, schema/extra field, bad token, overwrite, exp change', async () => {
  const T4 = tok(); await issue(ALICE, T4, inv(G1, ALICE));
  return allDenied([await bad('PUT', `groupInvites/${tok()}`, { who: MAL, body: inv(G1, MAL) }), await bad('PUT', `groupInvites/${tok()}`, { who: ALICE, body: inv(G1, BOB) }),
    await bad('PUT', `groupInvites/${tok()}`, { who: ALICE, body: inv(G2, ALICE) }), await bad('PUT', `groupInvites/${tok()}`, { who: ALICE, body: { ...inv(G1, ALICE), role: 'admin' } }),
    await bad('PUT', `groupInvites/${tok()}`, { who: ALICE, body: { g: G1, by: ALICE, exp: now + HOUR } }), await bad('PUT', `groupInvites/${tok()}`, { who: ALICE, body: { ...inv(G1, ALICE), usedBy: ALICE } }),
    await bad('PUT', 'groupInvites/abc', { who: ALICE, body: inv(G1, ALICE) }), await bad('PUT', `groupInvites/${T4}`, { who: ALICE, body: inv(G1, ALICE, now + 2 * HOUR) }),
    await bad('PUT', `groupInvites/${T4}/exp`, { who: ALICE, body: now + 5 * HOUR }), await bad('PUT', `groupInvites/${T4}/g`, { who: ALICE, body: G2 }),
    await bad('PUT', `groupInvites/${T4}/usedBy`, { who: ALICE, body: ALICE })]);
});
await t('RG3-10', 'no enumeration/listing: groupInvites root (full, shallow, ordered), groups root, public group info — unauth, outsider and member', async () => {
  const rs = [];
  for (const who of [null, MAL, ALICE]) {
    for (const query of ['', '&shallow=true', '&orderBy="$key"&limitToFirst=5']) rs.push(await bad('GET', 'groupInvites', { who, query }));
    rs.push(await bad('GET', 'groups', { who }), await bad('GET', 'groups', { who, query: '&shallow=true' }));
  }
  rs.push(await bad('GET', `groups/${G2}/info`, { who: ALICE }), await bad('GET', `groups/${G0}/info`));
  return allDenied(rs);
});
await t('RG3-11', 'replay after membership loss: JOE leaves (and is revoked) — the used invite cannot restore him or admit anyone else', async () => {
  const leave = await q('DELETE', `groups/${G1}/members/${JOE}`, { who: JOE });
  const r = [await bad('PATCH', '', { who: JOE, body: join(JOE, G1, T1) }), await bad('PUT', `groups/${G1}/members/${JOE}`, { who: JOE, body: { name: 'J', id: JOE, invite: T1 } }),
    await bad('PATCH', '', { who: MAL, body: join(MAL, G1, T1) }), await bad('PATCH', '', { who: MAL, body: join(MAL, G1, T.used) }), await bad('GET', `groups/${G1}`, { who: JOE })];
  const a = allDenied(r);
  return { ok: leave.status === 200 && a.ok, detail: `leave=${leave.status}; ${a.detail}` };
});
await t('RG3-12', 'removed member cannot silently rejoin: own-record PUT/PATCH (ensureGroupMembership shape) denied; invites issued by the removed member are dead', async () =>
  allDenied([await bad('PATCH', `groups/${G1}/members/${EVE}`, { who: EVE, body: { userId: EVE, displayName: 'E', role: 'member', updatedAt: now } }),
    await bad('PUT', `groups/${G1}/members/${EVE}`, { who: EVE, body: { userId: EVE, displayName: 'E', role: 'member', joinedAt: now } }),
    await bad('PATCH', '', { who: MAL, body: join(MAL, G1, T.staleIssuer) }), await bad('PATCH', '', { who: EVE, body: join(EVE, G1, T.staleIssuer) })]));
await t('RG3-13', 'member-record mutation by others denied (PUT/PATCH/DELETE another member, group-level PATCH); own role escalation, id spoof, invite rewrite denied', async () => {
  const before = (await own(`groups/${G1}/members/${BOB}`)).json;
  const r = [await bad('PUT', `groups/${G1}/members/${BOB}`, { who: ALICE, body: { name: 'hijack', id: BOB } }), await bad('PATCH', `groups/${G1}/members/${BOB}`, { who: ALICE, body: { name: 'hijack' } }),
    await bad('DELETE', `groups/${G1}/members/${BOB}`, { who: ALICE }), await bad('PATCH', `groups/${G1}`, { who: ALICE, body: { [`members/${BOB}`]: null } }),
    await bad('PATCH', `groups/${G1}/members`, { who: ALICE, body: { [MAL]: { name: 'M' } } }), await bad('PATCH', `groups/${G1}/members/${ALICE}`, { who: ALICE, body: { role: 'admin' } }),
    await bad('PATCH', `groups/${G1}/members/${ALICE}`, { who: ALICE, body: { id: BOB } }), await bad('PATCH', `groups/${G1}/members/${ALICE}`, { who: ALICE, body: { userId: BOB } })];
  const a = allDenied(r); const after = (await own(`groups/${G1}/members/${BOB}`)).json;
  return { ok: a.ok && same(before, after), detail: `${a.detail}; BOB record unchanged=${same(before, after)}` };
});
await t('RG3-14', 'matching display name grants no ownership: invited MAL joins as "Bobby" (BOB\'s name) but cannot edit/delete/replace BOB\'s record', async () => {
  const T5 = tok(); await issue(ALICE, T5, inv(G1, ALICE));
  const before = (await own(`groups/${G1}/members/${BOB}`)).json;
  const j = await q('PATCH', '', { who: MAL, body: join(MAL, G1, T5, { name: 'Bobby', displayName: 'Bobby' }) });
  const r = [await bad('PUT', `groups/${G1}/members/${BOB}`, { who: MAL, body: { ...before, id: BOB } }), await bad('DELETE', `groups/${G1}/members/${BOB}`, { who: MAL }),
    await bad('PATCH', '', { who: MAL, body: { [`groups/${G1}/members/${BOB}`]: null, [`groups/${G1}/members/${MAL}/displayName`]: 'Bobby' } })];
  const after = (await own(`groups/${G1}/members/${BOB}`)).json;
  return { ok: j.status === 200 && allDenied(r).ok && same(before, after), detail: `legit invited join=${j.status}; takeover ${allDenied(r).detail}; BOB unchanged=${same(before, after)}` };
});
await t('RG3-15', 'existing zero-member group cannot be claimed (self-join, atomic create over it, info write, invite issue) and its data stays unreadable', async () =>
  allDenied([await bad('PUT', `groups/${G0}/members/${MAL}`, { who: MAL, body: { name: 'M', id: MAL } }),
    await bad('PATCH', '', { who: MAL, body: { [`groups/${G0}/info`]: { name: 'Mine', code: G0 }, [`groups/${G0}/members/${MAL}`]: { name: 'M', id: MAL } } }),
    await bad('PATCH', '', { who: MAL, body: { [`groups/${G0}/members/${MAL}`]: { name: 'M', id: MAL } } }), await bad('PUT', `groups/${G0}/info`, { who: MAL, body: { name: 'x' } }),
    await bad('PUT', `groupInvites/${tok()}`, { who: MAL, body: inv(G0, MAL) }), await bad('GET', `groups/${G0}`, { who: MAL }), await bad('GET', `groups/${G0}/items`, { who: MAL })]));
await t('RG3-16', 'parent-level writes cannot bypass: PUT/PATCH/DELETE at groups/{id}, groups/{id}/members, groups, groupInvites (member and outsider)', async () => {
  const snap = (await own(`groups/${G1}`)).json;
  const r = [await bad('PUT', `groups/${G1}`, { who: ALICE, body: { ...snap, members: { [ALICE]: snap.members[ALICE] } } }), await bad('DELETE', `groups/${G1}`, { who: ALICE }),
    await bad('PUT', `groups/${G1}/members`, { who: ALICE, body: { [ALICE]: { name: 'A', id: ALICE } } }), await bad('DELETE', `groups/${G1}/members`, { who: ALICE }),
    await bad('PUT', `groups/${G1}`, { who: OSC, body: { members: { [OSC]: { name: 'M' } } } }), await bad('PATCH', 'groups', { who: OSC, body: { [`${G1}/members/${OSC}`]: { name: 'M' } } }),
    await bad('PUT', 'groups', { who: ALICE, body: {} }), await bad('PUT', 'groupInvites', { who: ALICE, body: {} }), await bad('DELETE', 'groupInvites', { who: ALICE }),
    await bad('PATCH', 'groupInvites', { who: OSC, body: { [tok()]: inv(G1, OSC) } }), await bad('PUT', '', { who: ALICE, body: seedTree() })];
  const after = (await own(`groups/${G1}`)).json, a = allDenied(r);
  return { ok: a.ok && same(after, snap), detail: `${a.detail}; group unchanged=${same(after, snap)}` };
});
await t('RG3-17', 'multi-location updates cannot bypass: join without consuming, consume without joining, consume for another uid, join+mutate others, join+forge invite, mixed legit+illegal (atomic, no side effects)', async () => {
  const T6 = tok(); await issue(ALICE, T6, inv(G1, ALICE));
  const T7 = tok();
  const r = [await bad('PATCH', '', { who: CAROL, body: { [`groups/${G1}/members/${CAROL}`]: { name: 'C', id: CAROL, invite: T6 } } }),
    await bad('PATCH', '', { who: CAROL, body: { [`groupInvites/${T6}/usedBy`]: CAROL } }),
    await bad('PATCH', '', { who: CAROL, body: { [`groups/${G1}/members/${CAROL}`]: { name: 'C', id: CAROL, invite: T6 }, [`groupInvites/${T6}/usedBy`]: MAL } }),
    await bad('PATCH', '', { who: CAROL, body: { ...join(CAROL, G1, T6), [`groups/${G1}/members/${BOB}`]: null } }),
    await bad('PATCH', '', { who: CAROL, body: { ...join(CAROL, G1, T6), [`groupInvites/${T7}`]: inv(G1, CAROL) } }),
    await bad('PATCH', '', { who: CAROL, body: { ...join(CAROL, G1, T6), [`groups/${G2}/members/${CAROL}`]: { name: 'C', id: CAROL, invite: T6 } } }),
    await bad('PATCH', '', { who: OSC, body: { [`users/${OSC}/groups/${G1}`]: { groupId: G1 }, [`groups/${G1}/members/${OSC}/name`]: 'x', [`groups/${G1}/items/zz`]: { name: 'x' } } }),
    await bad('PATCH', '', { who: ALICE, body: { [`groups/${G1}/items/zz`]: { name: 'ok' }, [`groups/${G1}/members/${BOB}/name`]: 'x' } })];
  const side = [(await own(`groups/${G1}/members/${CAROL}`)).json, (await own(`groupInvites/${T6}/usedBy`)).json, (await own(`groupInvites/${T7}`)).json,
    (await own(`groups/${G1}/items/zz`)).json, (await own(`users/${OSC}`)).json, (await own(`groups/${G2}/members/${CAROL}`)).json];
  const a = allDenied(r);
  return { ok: a.ok && side.every(x => x === null), detail: `${a.detail}; side effects=${side.filter(x => x !== null).length}` };
});
await t('RG3-18', 'shopping lists stay member-only: outsider read/push/update/delete items denied; members unaffected (RG3-01)', async () =>
  allDenied([await bad('GET', `groups/${G1}/items`, { who: OSC }), await bad('GET', `groups/${G1}/items`), await bad('POST', `groups/${G1}/items`, { who: CAROL, body: { name: 'x' } }),
    await bad('PATCH', `groups/${G1}/items/i1`, { who: DAVE, body: { bought: true } }), await bad('DELETE', `groups/${G1}/items/i1`, { who: CAROL }),
    await bad('GET', `manualPrices/${G1}`, { who: DAVE }), await bad('GET', `notifications/${G1}`, { who: OSC })]));
await t('RG3-19', 'invite holder sees only {g, n, by, exp}; the group itself, members and lists stay unreadable until joined', async () => {
  const T8 = tok(); await issue(ALICE, T8, inv(G1, ALICE, now + HOUR, 'SynFamily'));
  const r = await q('GET', `groupInvites/${T8}`, { who: KIM });
  const d = [await bad('GET', `groups/${G1}`, { who: KIM }), await bad('GET', `groups/${G1}/members`, { who: KIM }), await bad('GET', `groups/${G1}/info`, { who: KIM })];
  return { ok: r.status === 200 && Object.keys(r.json).sort().join() === 'by,exp,g,n' && allDenied(d).ok, detail: `invite fields=${Object.keys(r.json || {}).sort().join('+')}; ${allDenied(d).detail}` };
});
await t('RG3-20', 'creation edge cases: new group without own member / with someone else as member / info only / member only → denied (no orphan, no squatting)', async () =>
  allDenied([await bad('PUT', `groups/${GNEW2}/info`, { who: MAL, body: { name: 'x', code: GNEW2 } }),
    await bad('PATCH', '', { who: MAL, body: { [`groups/${GNEW2}/info`]: { name: 'x' }, [`groups/${GNEW2}/members/${ALICE}`]: { name: 'A', id: ALICE } } }),
    await bad('PUT', `groups/${GNEW2}/members/${MAL}`, { who: MAL, body: { name: 'M', id: MAL } }),
    await bad('PUT', `groups/${GNEW2}`, { who: MAL, body: { info: { name: 'x' }, members: { [MAL]: { name: 'M', id: MAL } } } })]));

// ── Negative controls: the same detectors FIRE on the LIVE (pre-RG-03) rules ────
await t('RG3-N01', 'negative controls on LIVE rules (27b6d30a): six-digit self-join, empty-group claim, public info read, member mutates/deletes another member, group-level PUT — all ALLOWED there', async () => {
  const L = { ns: NS.live };
  const r = { selfJoin: await q('PUT', `groups/${G1}/members/${MAL}`, { who: MAL, body: { name: 'M' }, ...L }),
    orphanClaim: await q('PUT', `groups/${G0}/members/${MAL}`, { who: MAL, body: { name: 'M' }, ...L }),
    publicInfo: await q('GET', `groups/${G1}/info`, L), mutateOther: await q('PATCH', `groups/${G1}/members/${BOB}`, { who: ALICE, body: { name: 'hijack' }, ...L }),
    deleteOther: await q('DELETE', `groups/${G1}/members/${FRANK}`, { who: ALICE, ...L }), groupPut: await q('PATCH', `groups/${G1}`, { who: ALICE, body: { x: 1 }, ...L }) };
  const fired = Object.entries(r).filter(([, v]) => okS(v.status)).map(([k]) => k);
  return { ok: fired.length === 6, detail: `fired on live: ${fired.join(',')} (${fired.length}/6)` };
});

// ── Differential: everything OUTSIDE groups/groupInvites behaves identically (live vs candidate) ──
await t('RG3-D01', 'unrelated rules unchanged on the real engine: public prices, priceReports closed, users, userPriceOverrides, manualPrices/notifications/favorites, analytics, unknown paths', async () => {
  const ops = [];
  const P = ['prices', 'priceReports', 'userPriceOverrides/' + ALICE, `users/${ALICE}`, `manualPrices/${G1}`, `notifications/${G1}`, `favorites/${G1}`, 'unknownTop', 'analytics/events/2026-11-30'];
  for (const who of [null, ALICE, DAVE, MAL]) for (const p of P) ops.push(['GET', p, who]);
  for (const who of [ALICE, MAL]) for (const [m, p, body] of [['PUT', `users/${who}/x`, 1], ['PUT', `userPriceOverrides/${who}/b/k`, { price: 1 }], ['PUT', `manualPrices/${G1}/b/m9`, { price: 1 }],
    ['PUT', `notifications/${G1}/n9`, { t: 1 }], ['PUT', `favorites/${G1}/f9`, { n: 1 }], ['PUT', 'prices/x/y', 1], ['PUT', 'priceReports/x/y/z', 1], ['PUT', 'unknownTop/x', 1]]) ops.push([m, p, who, body]);
  const diffs = [];
  for (const [m, p, who, body] of ops) {
    const a = await q(m, p, { who, body, ns: NS.live }), b = await q(m, p, { who, body, ns: NS.cand });
    if (a.status !== b.status || (m === 'GET' && !same(a.json, b.json))) diffs.push(`${m} ${p} ${who ? who.slice(0, 5) : 'unauth'} live=${a.status} cand=${b.status}`);
  }
  return { ok: diffs.length === 0, detail: `${ops.length} ops × 2 rule sets, differences=${diffs.length}${diffs.length ? ': ' + diffs.slice(0, 4).join(' | ') : ''}` };
});

// ═════════════ RG3-C — REAL client code + REAL Firebase JS SDK 10.12.0 ═════════════
const SDK_DIR = process.env.D5_FIREBASE_SDK_DIR;
let sdk = null;
if (SDK_DIR) { try { const req = createRequire(SDK_DIR.replace(/\/?$/, '/') + 'package.json');
  sdk = { ...(await import(pathToFileURL(req.resolve('firebase/app')).href)), ...(await import(pathToFileURL(req.resolve('firebase/database')).href)) }; } catch (e) { out('  (SDK load failed: ' + e.message + ')'); } }
const CLIENT_IDS = ['RG3-C01', 'RG3-C02', 'RG3-C03', 'RG3-C04', 'RG3-C05', 'RG3-C06', 'RG3-C07', 'RG3-C08', 'RG3-C09'];
let clientMod = null;
try { clientMod = await import(new URL('tests/emulator/rg03-client.mjs', ROOT)); } catch (e) { out('  (client section unavailable: ' + e.message + ')'); }
if (!sdk || !clientMod) for (const id of CLIENT_IDS) out(`  ⚪ ${id} NOT VERIFIED — ${!sdk ? 'Firebase JS SDK not available (set D5_FIREBASE_SDK_DIR)' : 'client harness missing'}`);
else await clientMod.run({ sdk, t, q, own, bad, same, HOST, PROJECT, NS, ROOT, now, HOUR, ids: { ALICE, BOB, CAROL, DAVE, EVE, FRANK, JOE, MAL, KIM, OSC }, groups: { G1, G2, G0 }, inv, tok, issue, execSync, unauthorized });

out(`\nUNAUTHORIZED on candidate — reads: ${unauthorized.reads} attempted / ${unauthorized.readsAllowed} successful; writes: ${unauthorized.attempted} attempted / ${unauthorized.allowed} successful`);
out(`\nRG03 RESULT: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
