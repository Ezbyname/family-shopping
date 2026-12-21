// api/agent-list.js — v1.0.0
// GET /api/agent-list?groupId=X&listId=Y
// Returns the items of a shopping list for external agents (e.g. Muse).
// Auth: Bearer token via AGENT_API_KEY env var.
import { restGet, getDbUrl, setCors } from './_firebase.js';
import { checkAgentAuth }             from './_agent-auth.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET')    return res.status(405).json({ error: 'GET only' });
  if (!checkAgentAuth(req, res)) return;

  const { groupId, listId } = req.query;
  if (!groupId || !listId)
    return res.status(400).json({ error: 'groupId and listId are required' });

  const dbUrl = getDbUrl();
  if (!dbUrl) return res.status(503).json({ error: 'Database not available' });

  try {
    const list = await restGet(dbUrl, `lists/${groupId}/${listId}`, 6_000);
    if (!list) return res.status(404).json({ error: 'List not found' });

    const rawItems = list.items && typeof list.items === 'object' ? list.items : {};
    const items = Object.entries(rawItems).map(([id, v]) => ({
      id,
      name:     v?.name     ?? '',
      checked:  v?.checked  ?? false,
      quantity: v?.quantity ?? 1,
      unit:     v?.unit     ?? 'יחידות',
      addedAt:  v?.addedAt  ?? null,
      addedBy:  v?.addedBy  ?? null,
    })).sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0));

    return res.status(200).json({
      groupId,
      listId,
      listName: list.name ?? '',
      items,
      total:    items.length,
      pending:  items.filter(i => !i.checked).length,
    });
  } catch (e) {
    console.error('[agent-list]', e.message);
    return res.status(500).json({ error: 'Failed to read list' });
  }
}
