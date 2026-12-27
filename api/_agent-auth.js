// api/_agent-auth.js — Smart Agent credentials (FS-AGENT-SEC-001).
//
// The ONLY accepted credential is a personal key created in the app: 64 lowercase hex characters,
// stored as agentTokens/{key} → { uid }. There is no server-wide key: every caller is one user.
import { restGetPrivileged } from './_firebase.js';
import { UID_RE } from './_auth.js';

const KEY_RE = /^Bearer ([0-9a-f]{64})$/;

/** @returns {Promise<string|null>} uid of the key owner; null = not a valid key. Throws if the lookup failed. */
export async function resolveAgentUid(dbUrl, req) {
  const header = req.headers?.authorization;
  const key = typeof header === 'string' ? KEY_RE.exec(header.trim())?.[1] : null;
  if (!key) return null;
  const record = await restGetPrivileged(dbUrl, ['agentTokens', key], 4_000);
  const uid = typeof record?.uid === 'string' && UID_RE.test(record.uid) ? record.uid : null;
  if (!uid) return null;
  // 3.2.11: after a recovery only the key recorded for the user counts, so that a key hidden by a
  // lost device stops with it. Users who never recovered are not affected.
  if (await restGetPrivileged(dbUrl, ['sessionCutoff', uid], 4_000) === null) return uid;
  return await restGetPrivileged(dbUrl, ['userAgentTokens', uid, 'token'], 4_000) === key ? uid : null;
}
