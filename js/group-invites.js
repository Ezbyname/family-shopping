// js/group-invites.js — PROD-AUTH-002 RG-03 (3.2.8): family-group invitations.
//
// Contract (mirrored 1:1 in firebase-rules.json → groupInvites / groups/$groupId/members/$uid):
//   groupInvites/{token} → { g: groupId (6 digits), n: group name (≤40), by: issuer uid, exp: ms [, usedBy: uid] }
//   * token  = 128 bits from crypto.getRandomValues, base64url → exactly 22 chars. It is a SECRET:
//              never logged, never persisted, carried only in the URL FRAGMENT (#invite=…), which
//              browsers never send to the server or in a Referer header.
//   * single-use: joining writes the member record { …, invite: token } and usedBy = uid in ONE
//     atomic update; a used, expired, revoked (deleted) or stale-issuer invite grants nothing.
//   * a six-digit group ID is only an identifier and never grants membership.
//   * creating a group = ONE atomic update of info + the creator's own member record.

export const INVITE_ROOT = 'groupInvites';
export const INVITE_TTL_MS = 72 * 3600 * 1000;          // client default; rules cap at 7 days
export const INVITE_MAX_TTL_MS = 7 * 24 * 3600 * 1000;
export const INVITE_NAME_MAX = 40;
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const GROUP_RE = /^\d{6}$/;

export const isInviteToken = t => typeof t === 'string' && TOKEN_RE.test(t);
export const isGroupId = g => typeof g === 'string' && GROUP_RE.test(g);

/** 16 random bytes (128 bits) from a CSPRNG → base64url without padding (22 chars). */
export function newInviteToken(cryptoObj = globalThis.crypto) {
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') throw new Error('secure random unavailable');
  const bytes = new Uint8Array(16);
  cryptoObj.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Share link: the token lives in the fragment only (not sent to the server / Referer). */
export const inviteLink = (origin, token) => `${String(origin).replace(/\/+$/, '')}/#invite=${token}`;

/**
 * Classify what the user typed or opened.
 *   { kind: 'token', token }  — an invite token or a link that carries one
 *   { kind: 'legacy' }        — a bare six-digit code or an old ?join=NNNNNN link (no longer sufficient)
 *   { kind: 'empty' } | { kind: 'invalid' }
 */
export function parseInviteInput(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { kind: 'empty' };
  if (isInviteToken(s)) return { kind: 'token', token: s };
  if (GROUP_RE.test(s)) return { kind: 'legacy' };
  const m = s.match(/[#&?]invite=([A-Za-z0-9_-]+)/);
  if (m) return isInviteToken(m[1]) ? { kind: 'token', token: m[1] } : { kind: 'invalid' };
  if (/[?&]join=\d{6}\b/.test(s)) return { kind: 'legacy' };
  return { kind: 'invalid' };
}

/** Token/legacy detection on page load from a Location-like object. */
export function inviteFromLocation(loc) {
  const hash = String(loc?.hash || ''), search = String(loc?.search || '');
  const m = hash.match(/^#(?:.*&)?invite=([A-Za-z0-9_-]+)/);
  if (m) return isInviteToken(m[1]) ? { kind: 'token', token: m[1] } : { kind: 'invalid' };
  if (/[?&]join=\d{6}(?:&|$)/.test(search)) return { kind: 'legacy' };
  return { kind: 'none' };
}

export function buildInviteRecord({ groupId, groupName, uid, now = Date.now(), ttl = INVITE_TTL_MS }) {
  if (!isGroupId(groupId) || !uid) throw new Error('invalid invite input');
  return { g: groupId, n: String(groupName || '').slice(0, INVITE_NAME_MAX), by: uid, exp: now + Math.min(ttl, INVITE_MAX_TTL_MS - 60_000) };
}

/** Client-side pre-check of a fetched invite record (the rules are the authority). */
export function inviteStatus(rec, now = Date.now()) {
  if (!rec || typeof rec !== 'object' || !isGroupId(rec.g)) return 'missing';   // unknown or revoked (deleted)
  if (rec.usedBy) return 'used';
  if (!(typeof rec.exp === 'number' && rec.exp > now)) return 'expired';
  return 'ok';
}

/** ONE atomic multi-path update: own member record (carrying the token) + consume the invite. */
export function buildJoinUpdate({ groupId, token, uid, memberRecord }) {
  if (!isGroupId(groupId) || !isInviteToken(token) || !uid) throw new Error('invalid join input');
  return {
    [`groups/${groupId}/members/${uid}`]: { ...memberRecord, invite: token },
    [`${INVITE_ROOT}/${token}/usedBy`]: uid,
  };
}

/** ONE atomic multi-path update: group info + the creator's own member record. */
export function buildCreateUpdate({ groupId, groupName, uid, memberRecord }) {
  if (!isGroupId(groupId) || !uid) throw new Error('invalid create input');
  return {
    [`groups/${groupId}/info`]: { name: groupName, code: groupId },
    [`groups/${groupId}/members/${uid}`]: memberRecord,
  };
}

/** Six-digit group identifier (an ID, not a credential). */
export function newGroupId(cryptoObj = globalThis.crypto) {
  const a = new Uint32Array(1);
  cryptoObj.getRandomValues(a);
  return String(100000 + (a[0] % 900000));
}

/** Hebrew user-facing messages (RTL). */
export const INVITE_MSG = {
  legacy:   '🔒 קוד של 6 ספרות כבר לא מספיק להצטרפות — בקש מבן משפחה קישור הזמנה חדש',
  invalid:  '⚠️ קישור ההזמנה אינו תקין — בקש מבן משפחה קישור חדש',
  missing:  '❌ ההזמנה לא נמצאה או בוטלה — בקש מבן משפחה קישור חדש',
  used:     '❌ ההזמנה כבר נוצלה — כל קישור תקף לאדם אחד. בקש קישור חדש',
  expired:  '⌛ פג תוקף ההזמנה — בקש מבן משפחה קישור חדש',
  denied:   '❌ ההזמנה אינה תקפה עוד — בקש מבן משפחה קישור חדש',
  lost:     '🔒 אינך חבר בקבוצה זו עוד — בקש מבן משפחה קישור הזמנה חדש',
  network:  '❌ שגיאת רשת — נסה שוב',
};
