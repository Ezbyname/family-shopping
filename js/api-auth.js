// js/api-auth.js — attach the signed-in user's Firebase ID token to price-API
// requests that ask for PROTECTED scope (PROD-AUTH-002).
//
// Protected scope = personal overrides (userId) and family manual prices (groupId).
// The server serves them only to a caller whose verified ID token matches
// (userId) or who is a verified group member (groupId).
//
// Rules this module guarantees:
//   - the token travels ONLY in the `Authorization: Bearer` header, never in a URL;
//   - the token is never logged or persisted by this module;
//   - token expiry is handled by Firebase (getIdToken auto-refreshes; on a 401
//     ONE forced refresh is attempted);
//   - bounded: at most 3 requests per call (protected, one refreshed retry,
//     one public-only fallback); no loops;
//   - on 401/403, or when there is no signed-in user, the PUBLIC request is made
//     instead so ordinary prices keep working, and the result is marked
//     protectedIncomplete so it is not mistaken for a complete personal/family view.

export const PROTECTED_QUERY_PARAMS = ['userId', 'groupId'];

/** Remove protected-scope query params from a same-origin API URL. */
export function stripProtectedParams(url) {
  const u = new URL(url, 'http://local.invalid');
  for (const p of PROTECTED_QUERY_PARAMS) u.searchParams.delete(p);
  const qs = u.searchParams.toString();
  return u.pathname + (qs ? `?${qs}` : '');
}

/** True when the URL carries a protected scope param. */
export function hasProtectedParams(url) {
  const u = new URL(url, 'http://local.invalid');
  return PROTECTED_QUERY_PARAMS.some(p => u.searchParams.has(p));
}

/** Build the bearer header from the active Firebase session, or null. */
export async function getAuthHeader(auth, forceRefresh = false) {
  const user = auth && auth.currentUser;
  if (!user || typeof user.getIdToken !== 'function') return null;
  try {
    const token = await user.getIdToken(forceRefresh);
    return token ? { Authorization: `Bearer ${token}` } : null;
  } catch (_) {
    return null;
  }
}

/** UID of the active Firebase session ('' when signed out). */
export function sessionUid(auth) {
  return (auth && auth.currentUser && typeof auth.currentUser.uid === 'string') ? auth.currentUser.uid : '';
}

/**
 * PROD-AUTH-002 (BC-23): identity partition for client-side caches of price
 * results that may contain protected layers (personal overrides, family manual
 * prices). A cached or in-flight result may be used ONLY by the same scope:
 * same signed-in uid AND same active group. Logout, user change and group change
 * all yield a different scope. The epoch changes when protected access is
 * refused (membership removed / auth failed), so results issued before that
 * refusal (cached or still in flight) no longer match either.
 */
let _scopeEpoch = 0;
export function protectedCacheScope(auth, groupId) {
  return `${sessionUid(auth) || '-'}|${(typeof groupId === 'string' && groupId) || '-'}#${_scopeEpoch}`;
}

/** Invalidate every cached and in-flight protected result of the current scope. */
export function invalidateProtectedScope() { _scopeEpoch++; }

// ── BC-23D: family-membership gate ──────────────────────────────────────────
// Family-protected data (manual group prices) may be REUSED from a client cache
// only while membership is 'verified' by a SERVER-AUTHORITATIVE signal: an
// authorized API response whose protectedStatus.manual is 'ok' / 'not_needed'
// (the server checked groups/{gid}/members/{uid} with the service account at
// that moment). Listener snapshots are NOT positive evidence (they can reflect
// local optimistic writes or SDK memory cache); listeners only supply NEGATIVE
// evidence. No time-based grace: verification is lost on disconnect, resume,
// reconnect, user/group change and any revocation signal.
//   'unknown'  — not verified: family cache not reusable; protected request allowed
//   'verified' — server confirmed membership in this live period
//   'denied'   — server/rules refused (API 403 or listener PERMISSION_DENIED):
//                family scope is not requested again until the next lifecycle
//                checkpoint (resume / reconnect / reload / re-selection) → bounded
const _mb = { key: null, state: 'unknown' };
/** Membership key for the current session + group, or null when no family scope applies. */
export function membershipKey(auth, groupId) {
  const uid = sessionUid(auth);
  return uid && typeof groupId === 'string' && groupId ? `${uid}|${groupId}` : null;
}
function _mbAt(auth, groupId) {
  const key = membershipKey(auth, groupId);
  if (_mb.key !== key) { _mb.key = key; _mb.state = 'unknown'; }   // new user / group / logout
  return key;
}
export function membershipState(auth, groupId) {
  return _mbAt(auth, groupId) ? _mb.state : 'none';
}
export function membershipVerified(auth, groupId) {
  return !!_mbAt(auth, groupId) && _mb.state === 'verified';
}
/** Server-authoritative confirmation (authorized response for this exact key). */
export function noteMembershipVerified(auth, groupId) {
  if (_mbAt(auth, groupId) && _mb.state !== 'denied') _mb.state = 'verified';
}
export function noteMembershipDenied(auth, groupId) {
  if (_mbAt(auth, groupId)) _mb.state = 'denied';
}
/** Verification no longer current (disconnect, unclassified listener error, removal evidence). */
export function noteMembershipUnverified(auth, groupId) {
  if (_mbAt(auth, groupId) && _mb.state === 'verified') _mb.state = 'unknown';
}
/** Lifecycle checkpoint (resume / reconnect): drop verification; allow ONE fresh check after a denial. */
export function membershipCheckpoint(auth, groupId) {
  if (_mbAt(auth, groupId)) _mb.state = 'unknown';
}
/** True when a protected response proves the server verified membership just now. */
export function manualStatusVerifiesMembership(body) {
  const s = body && body.protectedStatus && body.protectedStatus.manual;
  return s === 'ok' || s === 'not_needed';
}
/**
 * Classify a members-listener event. Only a PERMISSION_DENIED cancellation is a
 * confirmed denial; other errors are 'error' (not removal). A snapshot is
 * 'absent' when the members node is missing (group deleted) or lacks the uid.
 */
export function classifyMembershipEvent({ error, members, uid } = {}) {
  if (error !== undefined) {
    const t = `${error && error.code || ''} ${error && error.message || ''}`.toLowerCase();
    return /permission[_ ]denied/.test(t) ? 'denied' : 'error';
  }
  if (!members || typeof members !== 'object' || !uid || !Object.prototype.hasOwnProperty.call(members, uid)) return 'absent';
  return 'listed';
}

/** True when a protected-scope request was refused for this session (401/403 downgrade). */
export function protectedAccessDenied(reason) {
  return reason === 'forbidden' || reason === 'auth_failed';
}

function withHeaders(init, extra) {
  return { ...init, headers: { ...(init && init.headers ? init.headers : {}), ...extra } };
}

/**
 * Perform a price-API request that carries protected scope.
 *
 * @param {object}   o
 * @param {Function} o.fetchImpl      fetch implementation
 * @param {object}   o.auth           Firebase Auth instance (currentUser)
 * @param {{url:string, init?:object}} o.protectedReq  request WITH protected scope
 * @param {{url:string, init?:object}} o.publicReq     same request WITHOUT protected scope
 * @returns {Promise<{response: Response, protectedIncomplete: boolean, reason: string|null}>}
 */
export async function fetchWithProtectedScope({ fetchImpl, auth, protectedReq, publicReq }) {
  const doPublic = async reason => ({
    response: await fetchImpl(publicReq.url, publicReq.init || {}),
    protectedIncomplete: true,
    reason,
  });

  let header = await getAuthHeader(auth, false);
  if (!header) return doPublic('no_session');

  let res = await fetchImpl(protectedReq.url, withHeaders(protectedReq.init || {}, header));
  if (res.status === 401) {
    header = await getAuthHeader(auth, true);           // one forced refresh
    if (!header) return doPublic('auth_failed');
    res = await fetchImpl(protectedReq.url, withHeaders(protectedReq.init || {}, header));
  }
  if (res.status === 401) return doPublic('auth_failed');
  if (res.status === 403) return doPublic('forbidden');
  return { response: res, protectedIncomplete: false, reason: null };
}

/** True when a parsed API body reports that protected layers could not be served. */
export function bodyProtectedIncomplete(body) {
  return !!body && body.protectedComplete === false;
}
