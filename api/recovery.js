// api/recovery.js — POST /api/recovery (3.2.11): recovery codes for anonymous accounts.
//
//   { op:'status' }                       signed in   what is open for this user
//   { op:'enroll', next }                 signed in   first code (next = SHA-256 made on the device)
//   { op:'check', code }                  anyone      is this code the active one
//   { op:'recover', code, next, claim }   anyone      the one atomic change, then a 60-second sign-in token
//   { op:'replaceRequest' | 'replaceCancel' | 'replaceComplete', next? }   signed in
//
// Order in every call: format > limit > rollout > session or code > act as the user > one write.
// The server holds no write permission: it writes signed in as the user, and the rules decide.
// Codes, tokens, claims, uids and family names are never logged and never appear in an error.
import { createHash } from 'node:crypto';
import { getDbUrl, restGetPrivileged, setCors, checkOrigin } from './_firebase.js';
import { authenticateCaller, sessionState, GROUP_ID_RE, UID_RE } from './_auth.js';
import { signCustomToken, signInWithClaims, endEarlierSignIns } from './_firebase-user.js';
import * as M from './_recovery.js';

const SIGNED_IN = ['status', 'enroll', 'replaceRequest', 'replaceCancel', 'replaceComplete'];
const OPS = [...SIGNED_IN, 'check', 'recover'];
const STATUS = { bad_request: 400, signin: 401, invalid: 403, not_available: 403, exists: 409, none: 409, wait: 409, expired: 409, conflict: 409, busy: 429, unavailable: 503 };
class Stop extends Error { constructor(code, extra = {}) { super(code); this.code = code; this.extra = extra; } }

// Per-instance limit. It bounds cost; guessing a 135-bit code is not practical at any rate.
const LIMIT = 30, WINDOW = 15 * M.MIN, _hits = new Map();
function limited(key) {
  const now = Date.now(), e = _hits.get(key);
  if (!e || now > e.until) {
    if (_hits.size > 5000) for (const [k, v] of _hits) if (now > v.until) _hits.delete(k);
    if (_hits.size > 5000) _hits.clear();
    _hits.set(key, { n: 1, until: now + WINDOW }); return false;
  }
  return ++e.n > LIMIT;
}
/** Test-only. */
export function __resetLimitsForTests() { _hits.clear(); }
const ipKey = req => createHash('sha256').update((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown').digest('hex').slice(0, 16);

const read = (dbUrl, ...segs) => restGetPrivileged(dbUrl, segs, 5_000);

/** One atomic multi-path update with a user session. 'ok' | 'denied' | 'unknown' (no answer: it may have been applied). */
async function write(dbUrl, idToken, update) {
  let r;
  try {
    r = await fetch(`${dbUrl.replace(/\/$/, '')}/.json?auth=${encodeURIComponent(idToken)}&print=silent`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(update), signal: AbortSignal.timeout(8_000) });
  } catch (_) { return 'unknown'; }
  return r.ok ? 'ok' : r.status === 401 || r.status === 403 ? 'denied' : 'unknown';
}

/**
 * Families the user really belongs to now. A stale list entry must not block the change.
 * The user's own sessions write this list and these records, so a stolen phone can make them huge:
 * only key names are read, and `complete: false` means that not every family could be checked.
 */
const MAX_FAMILIES = 100;
async function familiesOf(dbUrl, uid) {
  const keys = (...segs) => restGetPrivileged(dbUrl, segs, 3_000, { shallow: true });
  try {
    const listed = Object.keys(await keys('users', uid, 'groups') || {}).filter(g => GROUP_ID_RE.test(g)), some = listed.slice(0, MAX_FAMILIES);
    const found  = await Promise.all(some.map(g => keys('groups', g, 'members', uid).catch(() => undefined)));
    return { groups: some.filter((_, i) => found[i]), unsure: some.filter((_, i) => found[i] === undefined), complete: listed.length === some.length && !found.includes(undefined) };
  } catch (_) { return { groups: [], unsure: [], complete: false }; }
}
/** The user's agent key, if it is really the user's own. Deleting a key of someone else would be refused. */
async function agentKeyOf(dbUrl, uid) {
  try {
    const key = await read(dbUrl, 'userAgentTokens', uid, 'token');
    return M.isHash(key) && await read(dbUrl, 'agentTokens', key, 'uid') === uid ? key : null;
  } catch (_) { return null; }   // the recorded key is removed in any case, and an unrecorded key is refused after a recovery
}

/** The code's record if it is the active code of a user, or the finished recovery of the same device. */
async function findCode(dbUrl, code, claimHash) {
  const hash = M.sha256(code), rec = await read(dbUrl, 'recoveryCodes', hash);
  if (!rec || typeof rec.uid !== 'string' || !UID_RE.test(rec.uid)) return null;
  const active = await read(dbUrl, 'userRecovery', rec.uid);
  if (!rec.usedAt) return active?.hash === hash ? { hash, rec, uid: rec.uid, active } : null;
  const same = claimHash && rec.claim === claimHash && active?.hash === rec.next && Date.now() - rec.usedAt < M.RETRY_WINDOW_MS;
  return same ? { hash, rec, uid: rec.uid, active, done: true } : null;
}

async function deviceToken(uid) {
  // `rxp` is the deadline the database rules enforce. Firebase itself accepts the token for about five minutes more.
  const deadline = Math.floor(Date.now() / 1000) + M.TOKEN_LIFE_S;
  return signCustomToken(uid, { rxp: deadline }, M.TOKEN_LIFE_S);
}

async function check(dbUrl, body, rollout) {
  if (!M.isCode(body.code)) throw new Stop('bad_request');
  const hit = await findCode(dbUrl, body.code);
  if (!hit || !M.rolloutAllows(rollout, 'recover', hit.uid)) throw new Stop('invalid');
  await notTooSoon(dbUrl, hit.uid);
  return {};
}

async function notTooSoon(dbUrl, uid) {
  const last = await read(dbUrl, 'sessionCutoff', uid);
  if (typeof last === 'number' && last * 1000 >= Date.now() - M.RECOVER_GAP_MS) throw new Stop('wait', { retryAt: last * 1000 + M.RECOVER_GAP_MS + 5_000 });
}

async function recover(dbUrl, body, rollout) {
  const { code, next, claim } = body;
  if (!M.isCode(code) || !M.isHash(next) || !M.isHash(claim) || M.sha256(code) === next) throw new Stop('bad_request');
  const claimHash = M.sha256(claim);
  let hit = await findCode(dbUrl, code, claimHash);
  if (!hit || !M.rolloutAllows(rollout, 'recover', hit.uid)) throw new Stop('invalid');
  for (let attempt = 1; !hit.done; attempt++) {
    const { uid, hash, rec } = hit;
    await notTooSoon(dbUrl, uid);
    const [families, agentKey, session] = await Promise.all([familiesOf(dbUrl, uid), agentKeyOf(dbUrl, uid), signInWithClaims(uid, { srv: 'rec' })]);
    // Someone holding an old session must not be able to block this change. If the notices could make it
    // fail (families not checked, or changing under us), the change goes first and alone, the notices follow.
    const alone = !families.complete || attempt === 3;
    // Firebase's own clock, so that the device's new sign-in can never look older than the cut-off.
    const result = await write(dbUrl, session.idToken, M.recoverUpdate({ uid, old: hash, oldCreatedAt: rec.createdAt, next, claimHash,
      cutoff: session.authTime, agentKey: alone ? null : agentKey, groups: alone ? [] : families.groups }));
    // The record decides, not the reply: a lost reply may hide a finished change.
    const now = await findCode(dbUrl, code, claimHash);
    if (!now) throw new Stop('invalid');
    if (now.done) {
      if (alone && now.rec.claim === claimHash) await Promise.allSettled([...families.groups, ...families.unsure].map(g => write(dbUrl, session.idToken, M.recoverNotice({ uid, group: g }))));
      hit = now; break;
    }
    if (result === 'unknown' || attempt === 3) throw new Stop('unavailable');
    hit = now;                                        // refused, code still active: a family or key changed meanwhile
  }
  // A cut-off device cannot reach the data, but Firebase would still let it renew or delete the
  // sign-in account. Ending earlier sign-ins closes that. The recovery does not depend on it.
  const uid = hit.uid;
  let ended = false;
  try { ended = await endEarlierSignIns(await signInWithClaims(uid, { srv: 'end' })); } catch (_) {}
  if (!ended) console.error('[recovery] earlier sign-ins not ended');
  return { token: await deviceToken(uid) };
}

async function signedIn(req, dbUrl, op, body, rollout) {
  const who = await authenticateCaller(req);
  if (who.state === 'unavailable') throw new Stop('unavailable');
  if (who.state !== 'ok') throw new Stop('signin');
  const s = await sessionState(dbUrl, who.uid, who.authTime);
  if (s === 'unavailable') throw new Stop('unavailable');
  if (s !== 'ok') throw new Stop('signin');
  const uid = who.uid;
  if (op !== 'status' && limited('u' + uid)) throw new Stop('busy');
  const open = M.rolloutAllows(rollout, 'enroll', uid);
  if (op === 'status') return { enroll: open, recover: ['all', 'list'].includes(rollout?.recover) };
  // Cancelling stays possible when the rollout is off: it only protects the user.
  if (!open && op !== 'replaceCancel') throw new Stop('not_available');

  const [active, pending] = await Promise.all([read(dbUrl, 'userRecovery', uid), read(dbUrl, 'recoveryReplace', uid)]);
  const state = M.replaceState(pending), needsNext = op === 'enroll' || op === 'replaceComplete';
  if (needsNext && !M.isHash(body.next)) throw new Stop('bad_request');
  if (needsNext && active?.hash === body.next) return {};              // the reply was lost, the change was made
  const build = {
    enroll:          () => { if (active) throw new Stop('exists'); return () => M.enrollUpdate({ uid, next: body.next }); },
    replaceRequest:  () => { if (!active) throw new Stop('none'); if (state === 'waiting' || state === 'ready') return null; return groups => M.replaceRequestUpdate({ uid, groups }); },
    replaceCancel:   () => state === 'none' ? null : groups => M.replaceCancelUpdate({ uid, groups }),
    replaceComplete: () => { if (!active || state === 'none') throw new Stop('none'); if (state === 'waiting') throw new Stop('wait', { retryAt: pending.at + M.REPLACE_WAIT_MS }); if (state === 'expired') throw new Stop('expired');
      return groups => M.replaceCompleteUpdate({ uid, old: active.hash, next: body.next, groups }); },
  }[op]();
  if (!build) return {};
  const [families, session] = await Promise.all([op === 'enroll' ? { groups: [], complete: true } : familiesOf(dbUrl, uid), signInWithClaims(uid, { srv: 'acct', ca: who.authTime })]);
  // A replacement that cannot be announced to every family is not opened. Cancelling only protects the user.
  if (!families.complete && op !== 'replaceCancel') throw new Stop('unavailable');
  const r = await write(dbUrl, session.idToken, build(families.complete ? families.groups : []));
  if (r === 'ok') return {};
  if (needsNext && (await read(dbUrl, 'userRecovery', uid))?.hash === body.next) return {};
  throw new Stop(r === 'denied' ? 'conflict' : 'unavailable');
}

export default async function handler(req, res) {
  setCors(res);
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const fail = (code, extra = {}) => res.status(STATUS[code] || 500).json({ ok: false, error: code, ...extra });
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method' });
  if (!checkOrigin(req)) return fail('signin');
  try {
    let body = req.body;
    if (typeof body === 'string') { if (body.length > 2000) throw new Stop('bad_request'); try { body = JSON.parse(body); } catch (_) { throw new Stop('bad_request'); } }
    if (!body || typeof body !== 'object' || Array.isArray(body) || !OPS.includes(body.op)) throw new Stop('bad_request');
    const { op } = body, open = !SIGNED_IN.includes(op);
    if (open && limited('i' + ipKey(req))) throw new Stop('busy');
    const dbUrl = getDbUrl();
    if (!dbUrl) throw new Stop('unavailable');
    const rollout = await read(dbUrl, 'recoveryRollout');
    if (open && !['all', 'list'].includes(rollout?.recover)) throw new Stop('not_available');
    const out = op === 'check' ? await check(dbUrl, body, rollout) : op === 'recover' ? await recover(dbUrl, body, rollout) : await signedIn(req, dbUrl, op, body, rollout);
    return res.status(200).json({ ok: true, ...out });
  } catch (e) {
    if (e instanceof Stop) return fail(e.code, e.extra);
    console.error(`[recovery] failed: ${/^[A-Z_]{3,40}$/.test(e?.code || '') ? e.code : 'ERROR'}`);
    return fail('unavailable');
  }
}
