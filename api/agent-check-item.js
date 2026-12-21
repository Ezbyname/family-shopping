// api/agent-check-item.js — v1.0.0
// PATCH /api/agent-check-item
// Body: { groupId, listId, itemId, checked }
// Marks an item as checked (purchased) or unchecked. Auth: Bearer via AGENT_API_KEY.
import { getDB, restGet, getDbUrl, setCors } from './_firebase.js';
import { checkAgentAuth }                    from './_agent-auth.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'PATCH')  return res.status(405).json({ error: 'PATCH only' });
  if (!checkAgentAuth(req, res)) return;

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
  catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }

  const { groupId, listId, itemId, checked } = body || {};
  if (!groupId || !listId || !itemId)
    return res.status(400).json({ error: 'groupId, listId and itemId are required' });
  if (typeof checked !== 'boolean')
    return res.status(400).json({ error: 'checked must be a boolean' });

  const dbUrl = getDbUrl();
  if (!dbUrl) return res.status(503).json({ error: 'Database not available' });

  // Read existing item (verify + capture fields for response)
  let existing;
  try {
    existing = await restGet(dbUrl, `lists/${groupId}/${listId}/items/${itemId}`, 5_000);
    if (!existing) return res.status(404).json({ error: 'Item not found' });
  } catch (e) {
    console.error('[agent-check-item] read:', e.message);
    return res.status(500).json({ error: 'Failed to verify item' });
  }

  const db = await getDB();
  if (!db) return res.status(503).json({ error: 'Database write unavailable' });

  try {
    await db.ref(`lists/${groupId}/${listId}/items/${itemId}`).update({ checked });
    return res.status(200).json({
      ok:   true,
      itemId,
      item: { id: itemId, name: existing.name ?? '', checked, quantity: existing.quantity ?? 1, unit: existing.unit ?? 'יחידות', addedAt: existing.addedAt ?? null, addedBy: existing.addedBy ?? null },
    });
  } catch (e) {
    console.error('[agent-check-item] write:', e.message);
    return res.status(500).json({ error: 'Failed to update item' });
  }
}
