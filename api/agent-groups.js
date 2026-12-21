// api/agent-groups.js — v1.0.0
// GET /api/agent-groups?groupId=X
// Returns all lists in a group with item counts.
// Auth: Bearer token via AGENT_API_KEY env var.
import { restGet, getDbUrl, setCors } from './_firebase.js';
import { checkAgentAuth }             from './_agent-auth.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET')    return res.status(405).json({ error: 'GET only' });
  if (!checkAgentAuth(req, res)) return;

  const { groupId } = req.query;
  if (!groupId) return res.status(400).json({ error: 'groupId is required' });

  const dbUrl = getDbUrl();
  if (!dbUrl) return res.status(503).json({ error: 'Database not available' });

  try {
    const listsNode = await restGet(dbUrl, `lists/${groupId}`, 8_000);
    if (!listsNode || typeof listsNode !== 'object')
      return res.status(404).json({ error: 'Group not found or has no lists' });

    const lists = Object.entries(listsNode).map(([listId, list]) => {
      const items   = list.items && typeof list.items === 'object' ? Object.values(list.items) : [];
      const pending = items.filter(i => !i?.checked).length;
      return {
        listId,
        name:        list.name ?? '',
        itemCount:   items.length,
        pendingCount: pending,
        completedAt: list.completedAt ?? null,
      };
    });

    return res.status(200).json({ groupId, lists, total: lists.length });
  } catch (e) {
    console.error('[agent-groups]', e.message);
    return res.status(500).json({ error: 'Failed to read group' });
  }
}
