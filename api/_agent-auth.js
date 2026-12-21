// api/_agent-auth.js — Bearer-token auth for Agent endpoints
//
// Server-key env vars (checked in order):
//   AGENT_KEYS=alice:key1,bob:key2   named multi-key (name becomes addedBy)
//   AGENT_API_KEY=singlekey          legacy single key (name = "agent")
//
// Personal tokens stored in Firebase (agentTokens/{token} → { uid }) are
// handled in agent.js — they give per-user, per-group scoped access.

function _parseNamedKeys(raw) {
  const result = new Map();
  for (const entry of raw.split(',')) {
    const colon = entry.indexOf(':');
    if (colon < 1) continue;
    const name = entry.slice(0, colon).trim();
    const key  = entry.slice(colon + 1).trim();
    if (name && key) result.set(key, name);
  }
  return result;
}

/** Returns { name } if token matches a server key, null otherwise. Never sends HTTP response. */
export function resolveServerKey(token) {
  if (!token) return null;
  const namedRaw = process.env.AGENT_KEYS || '';
  if (namedRaw) {
    const keys = _parseNamedKeys(namedRaw);
    const name = keys.get(token);
    return name ? { name } : null;
  }
  const singleKey = process.env.AGENT_API_KEY || '';
  if (singleKey) return token === singleKey ? { name: 'agent' } : null;
  return null;
}

/** Legacy helper: checks server keys only, sends 401/503 on failure. */
export function checkAgentAuth(req, res) {
  const header = req.headers['authorization'] || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) { res.status(401).json({ error: 'Unauthorized' }); return false; }
  const result = resolveServerKey(token);
  if (!result) { res.status(401).json({ error: 'Unauthorized' }); return false; }
  return result;
}
