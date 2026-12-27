// api/_recovery.js — account recovery data model (3.2.11). Pure functions, no I/O.
//
// Every change is ONE multi-path update, which the database applies completely or not at all.
// The rules (firebase-rules.json, "Account recovery") repeat every condition checked here.
// Recovery codes are never stored: only their SHA-256.
import { createHash, randomBytes } from 'node:crypto';

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const REPLACE_WAIT_MS  = 72 * HOUR;          // a lost code can be replaced after this
export const REPLACE_OPEN_MS  = 7 * DAY;            // ... for this long
export const RECOVER_GAP_MS   = 15 * MIN;           // between two recoveries of one user
export const RETRY_WINDOW_MS  = 10 * MIN;           // the same device may ask for its sign-in token again
export const TOKEN_LIFE_S     = 60;                 // device sign-in token; enforced by the rules through `rxp`

const NOW = { '.sv': 'timestamp' };
const HASH_RE = /^[0-9a-f]{64}$/, CODE_RE = /^[2-9A-HJ-NP-Z]{28}$/;
export const isHash = v => typeof v === 'string' && HASH_RE.test(v);
export const isCode = v => typeof v === 'string' && CODE_RE.test(v);
export const sha256 = s => createHash('sha256').update(s).digest('hex');
export const newId  = () => randomBytes(12).toString('hex');

const event   = (uid, type) => ({ [`accountEvents/${uid}/${newId()}`]: { at: NOW, type } });
const notices = (uid, type, groups) => Object.fromEntries(groups.map(g => [`securityNotices/${g}/${newId()}`, { at: NOW, type, uid }]));

export const enrollUpdate = ({ uid, next }) => ({
  [`recoveryCodes/${next}`]: { uid, createdAt: NOW },
  [`userRecovery/${uid}`]:   { hash: next, createdAt: NOW, how: 'enroll' },
  ...event(uid, 'enrolled'),
});

/** The old code out, the next code in, every earlier session and the agent key out: one write. */
export const recoverUpdate = ({ uid, old, oldCreatedAt, next, claimHash, cutoff, agentKey, groups }) => ({
  [`recoveryCodes/${old}`]:   { uid, createdAt: oldCreatedAt, usedAt: NOW, claim: claimHash, next },
  [`recoveryCodes/${next}`]:  { uid, createdAt: NOW },
  [`userRecovery/${uid}`]:    { hash: next, createdAt: NOW, how: 'recover' },
  [`sessionCutoff/${uid}`]:   cutoff,
  [`recoveryReplace/${uid}`]: null,
  [`userAgentTokens/${uid}`]: null,
  ...(agentKey ? { [`agentTokens/${agentKey}`]: null } : {}),
  ...event(uid, 'recovered'), ...notices(uid, 'recovered', groups),
});

export const recoverNotice = ({ uid, group }) => notices(uid, 'recovered', [group]);

export const replaceRequestUpdate = ({ uid, groups }) => ({
  [`recoveryReplace/${uid}`]: { at: NOW }, ...event(uid, 'replace_requested'), ...notices(uid, 'replace_requested', groups),
});
export const replaceCancelUpdate = ({ uid, groups }) => ({
  [`recoveryReplace/${uid}`]: null, ...event(uid, 'replace_cancelled'), ...notices(uid, 'replace_cancelled', groups),
});
export const replaceCompleteUpdate = ({ uid, old, next, groups }) => ({
  [`recoveryCodes/${old}`]:   null,
  [`recoveryCodes/${next}`]:  { uid, createdAt: NOW },
  [`userRecovery/${uid}`]:    { hash: next, createdAt: NOW, how: 'replace' },
  [`recoveryReplace/${uid}`]: null,
  ...event(uid, 'replaced'), ...notices(uid, 'replaced', groups),
});

/** none | waiting | ready | expired */
export function replaceState(rec, now = Date.now()) {
  if (typeof rec?.at !== 'number') return 'none';
  const age = now - rec.at;
  return age < REPLACE_WAIT_MS ? 'waiting' : age < REPLACE_WAIT_MS + REPLACE_OPEN_MS ? 'ready' : 'expired';
}

export function rolloutAllows(rollout, what, uid) {
  const mode = rollout?.[what];
  return mode === 'all' || (mode === 'list' && !!uid && rollout?.allow?.[uid] === true);
}
