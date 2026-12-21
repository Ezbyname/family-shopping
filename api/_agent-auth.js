// api/_agent-auth.js — shared Bearer-token auth for Agent endpoints
// Set AGENT_API_KEY in Vercel env vars. If unset, all agent endpoints return 503.

export function checkAgentAuth(req, res) {
  const key = process.env.AGENT_API_KEY;
  if (!key) {
    res.status(503).json({ error: 'Agent API not configured' });
    return false;
  }
  const header = req.headers['authorization'] || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || token !== key) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}
