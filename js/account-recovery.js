// js/account-recovery.js — recovery code engine (3.2.11). No DOM; everything outside is passed in.
//
// The code is made on this device, shown once and never stored or logged: storage holds hashes only.
// It leaves the device in one case, when the user recovers with it: in the body of a request to our own
// server, which keeps only its hash.
export const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';   // 32 symbols without 0 O 1 I
export const CODE_LENGTH = 28;                                // 27 random symbols (135 bits) + 1 check symbol
export const PENDING_KEY = 'fsl_recovery_pending';
export const RETRY_MS = 10 * 60_000;                          // the server repeats a finished recovery for this long
export const DAY = 86_400_000, WAIT_MS = 3 * DAY, OPEN_MS = 7 * DAY;

// Check symbol: a weighted sum in GF(32) with a different weight for each place, so that any one wrong
// symbol and any two swapped symbols are always found.
const EXP = [], LOG = [];
for (let i = 0, x = 1; i < 31; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 32) x ^= 0b100101; }
const mul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 31] : 0);
const sum = v => v.reduce((s, x, i) => s ^ mul(x, EXP[i]), 0);

export function newCode(cryptoObj = globalThis.crypto) {
  const v = Array.from(cryptoObj.getRandomValues(new Uint8Array(CODE_LENGTH - 1)), b => b & 31);
  const s = sum(v);
  v.push(s ? EXP[(LOG[s] - (CODE_LENGTH - 1) + 31) % 31] : 0);
  return v.map(x => ALPHABET[x]).join('');
}
export const formatCode = c => c.match(/.{1,7}/g).join('-');

/** { kind: 'ok', code } | { kind: 'empty' | 'family' | 'invite' | 'length' | 'typo' } */
export function parseCode(raw) {
  const text = String(raw ?? '');
  if (/invite=/.test(text)) return { kind: 'invite' };
  const s = text.replace(/[\s\-_.,\u2010-\u2015\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').toUpperCase();
  if (!s) return { kind: 'empty' };
  if (/^\d{6}$/.test(s)) return { kind: 'family' };
  if (s.length !== CODE_LENGTH) return { kind: 'length' };
  const v = [...s].map(c => ALPHABET.indexOf(c));
  return v.includes(-1) || sum(v) !== 0 ? { kind: 'typo' } : { kind: 'ok', code: s };
}

export async function sha256(text, cryptoObj = globalThis.crypto) {
  return Array.from(new Uint8Array(await cryptoObj.subtle.digest('SHA-256', new TextEncoder().encode(text))), b => b.toString(16).padStart(2, '0')).join('');
}
const newClaim = c => Array.from(c.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');

/**
 * Our server answers { ok } or { error: 'text' }. The platform in front of it (firewall limit, time limit) answers in
 * its own format, which must never look like a refusal: an interrupted recovery would lose its claim.
 */
export function readReply(status, j) {
  if (status === 404 || status === 405) return { ok: false, error: 'not_available' };   // server without this operation
  if (j && (j.ok === true || typeof j.error === 'string')) return j;
  return { ok: false, error: status === 429 ? 'busy' : 'unavailable' };
}

/**
 * @param send     (body, idToken|null) => Promise<{ ok, error?, token?, retryAt? }>; rejects when there was no answer
 * @param idToken  () => Promise<string>
 */
export function createRecoveryClient({ send, idToken, storage, cryptoObj = globalThis.crypto, now = () => Date.now() }) {
  const pending = () => { try { const p = JSON.parse(storage.getItem(PENDING_KEY) || 'null'); return p && typeof p === 'object' && /^[0-9a-f]{64}$/.test(p.next || '') ? p : null; } catch (_) { return null; } };
  const setPending = p => { try { p ? storage.setItem(PENDING_KEY, JSON.stringify(p)) : storage.removeItem(PENDING_KEY); return true; } catch (_) { return false; } };
  const call = async (op, extra = {}, signedIn = true) => {
    try { return await send({ op, ...extra }, signedIn ? await idToken() : null); } catch (_) { return { ok: false, error: 'network' }; }
  };
  // 'network' and 'unavailable' do not say whether the change was made.
  const unsure = r => !r.ok && (r.error === 'network' || r.error === 'unavailable');

  /** First code, or the replacement of a lost one. The hash is noted first, so that a lost answer can be settled later. */
  async function activate(op, code, uid) {
    const next = await sha256(code, cryptoObj);
    if (!setPending({ kind: op, uid, next, at: now() })) return { ok: false, error: 'storage' };
    const r = await call(op, { next });
    if (!unsure(r)) setPending(null);
    return r;
  }
  /** Settles a lost answer against the server's record. 'active' | 'not_active' | null (nothing to settle) */
  function settle(uid, activeHash) {
    const p = pending();
    if (!p || p.kind === 'recover' || p.uid !== uid) return null;
    setPending(null);
    return activeHash === p.next ? 'active' : 'not_active';
  }

  /**
   * One recovery. The same call may be repeated: the claim makes the server treat it as the same request.
   * Before sending, only hashes and the claim are stored on the device.
   */
  async function recover(oldCode, nextHash) {
    const old = await sha256(oldCode, cryptoObj);
    let p = pending();
    if (!(p?.kind === 'recover' && p.old === old && now() - p.at < RETRY_MS)) {
      if (!nextHash) return { ok: false, error: 'invalid' };
      p = { kind: 'recover', old, next: nextHash, claim: newClaim(cryptoObj), at: now() };
      if (!setPending(p)) return { ok: false, error: 'storage' };
    }
    const r = await call('recover', { code: oldCode, next: p.next, claim: p.claim }, false);
    if (!r.ok && !unsure(r) && r.error !== 'busy') setPending(null);
    return r;
  }
  /** A recovery whose answer never came: { old, next, fresh } — fresh = the same device may still ask again. */
  function interrupted() {
    const p = pending();
    return p?.kind === 'recover' ? { old: p.old, next: p.next, fresh: now() - p.at < RETRY_MS } : null;
  }
  return { status: () => call('status'), check: code => call('check', { code }, false), activate, settle, recover, interrupted,
    requestReplace: () => call('replaceRequest'), cancelReplace: () => call('replaceCancel'), forget: () => setPending(null), hash: c => sha256(c, cryptoObj) };
}

/** none | waiting | ready | expired, by the server's clock. */
export function replaceState(at, serverNow) {
  if (typeof at !== 'number') return 'none';
  const age = serverNow - at;
  return age < WAIT_MS ? 'waiting' : age < WAIT_MS + OPEN_MS ? 'ready' : 'expired';
}

/**
 * OD-REC-05. One reminder state per identity: { last, shown, okAt }.
 * null | 'normal' | 'sole' | 'yearly'
 */
export function dueReminder({ state = {}, now, enrolledAt = null, pending = false, sole = false, hasContent = false }) {
  if (pending) return null;
  const shown = state.shown || 0, gap = state.last ? Math.max(0, now - state.last) : Infinity;
  if (gap < DAY) return null;
  if (enrolledAt) return now - Math.max(enrolledAt, state.okAt || 0) >= 365 * DAY && gap >= 7 * DAY ? 'yearly' : null;
  if (!hasContent) return null;
  if (sole) return shown === 0 || gap >= 7 * DAY ? 'sole' : null;
  return shown === 0 || gap >= (shown === 1 ? 7 : 30) * DAY ? 'normal' : null;
}

/** Was this session cut off by a recovery on another device? */
export const isCutOff = (cutoff, authTime) => typeof cutoff === 'number' && Number(authTime) < cutoff;
