// api/_agent-auth.js — Bearer-token auth for Agent endpoints
//
// Supports two env-var formats (checked in order):
//
//   AGENT_KEYS=alice:key1,bob:key2,muse:key3
//     Named keys — each caller gets a name that becomes "addedBy" automatically.
//     Format: comma-separated   name:key   pairs.
//
//   AGENT_API_KEY=singlekey
//     Legacy single key — name defaults to "agent".
//
// Returns false (after sending the response) on auth failure.
// Returns { name } on success, so callers can use the name as addedBy.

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

export function checkAgentAuth(req, res) {
  const header = req.headers['authorization'] || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }

  // Named multi-key support
  const namedRaw = process.env.AGENT_KEYS || '';
  if (namedRaw) {
    const keys = _parseNamedKeys(namedRaw);
    if (keys.size === 0) {
      res.status(503).json({ error: 'Agent API misconfigured' });
      return false;
    }
    const name = keys.get(token);
    if (!name) {
      res.status(401).json({ error: 'Unauthorized' });
      return false;
    }
    return { name };
  }

  // Legacy single-key fallback
  const singleKey = process.env.AGENT_API_KEY || '';
  if (!singleKey) {
    res.status(503).json({ error: 'Agent API not configured' });
    return false;
  }
  if (token !== singleKey) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return { name: 'agent' };
}
