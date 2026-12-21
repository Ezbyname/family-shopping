// api/agent-add-item.js — v1.0.0
// POST /api/agent-add-item
// Body: { groupId, listId, name, addedBy? }
// Adds one item to a shopping list. Auth: Bearer via AGENT_API_KEY.
import { getDB, getDbUrl, setCors } from './_firebase.js';
import { checkAgentAuth }           from './_agent-auth.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST')   return res.status(405).json({ error: 'POST only' });
  if (!checkAgentAuth(req, res)) return;

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
  catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }

  const { groupId, listId, name, addedBy } = body || {};
  if (!groupId || !listId)       return res.status(400).json({ error: 'groupId and listId are required' });

  const cleanName = String(name || '').trim().substring(0, 200);
  if (!cleanName)                return res.status(400).json({ error: 'name is required' });

  const dbUrl = getDbUrl();
  if (!dbUrl) return res.status(503).json({ error: 'Database not available' });

  const db = await getDB();
  if (!db)   return res.status(503).json({ error: 'Database write unavailable' });

  try {
    const itemRef = db.ref(`lists/${groupId}/${listId}/items`).push();
    const item = {
      name:    cleanName,
      checked: false,
      addedAt: Date.now(),
      addedBy: String(addedBy || 'agent').trim().substring(0, 50),
    };
    await itemRef.set(item);

    return res.status(201).json({
      ok:     true,
      itemId: itemRef.key,
      item:   { id: itemRef.key, ...item },
    });
  } catch (e) {
    console.error('[agent-add-item]', e.message);
    return res.status(500).json({ error: 'Failed to add item' });
  }
}
