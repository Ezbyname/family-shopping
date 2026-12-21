// api/agent.js — v1.1.0
// Unified agent endpoint (merged to stay within Vercel Hobby 12-function limit)
//
// GET  /api/agent?groupId=X            → list groups (all lists in group)
// GET  /api/agent?groupId=X&listId=Y   → list items in a list
// POST /api/agent                       → add item  { groupId, listId, name, quantity?, unit?, addedBy? }
// PATCH /api/agent                      → check/uncheck item { groupId, listId, itemId, checked }
//
// Auth: Authorization: Bearer <AGENT_API_KEY>

import { getDB, restGet, getDbUrl, setCors } from './_firebase.js';
import { checkAgentAuth }                    from './_agent-auth.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!checkAgentAuth(req, res)) return;

  const dbUrl = getDbUrl();
  if (!dbUrl) return res.status(503).json({ error: 'Database not available' });

  // ── GET ──────────────────────────────────────────────────────────────────
  if (req.method === 'GET') {
    const { groupId, listId } = req.query;
    if (!groupId) return res.status(400).json({ error: 'groupId is required' });

    // GET with listId → list items
    if (listId) {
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
          groupId, listId,
          listName: list.name ?? '',
          items,
          total:   items.length,
          pending: items.filter(i => !i.checked).length,
        });
      } catch (e) {
        console.error('[agent] list-items', e.message);
        return res.status(500).json({ error: 'Failed to read list' });
      }
    }

    // GET without listId → list groups
    try {
      const listsNode = await restGet(dbUrl, `lists/${groupId}`, 8_000);
      if (!listsNode || typeof listsNode !== 'object')
        return res.status(404).json({ error: 'Group not found or has no lists' });

      const lists = Object.entries(listsNode).map(([lid, list]) => {
        const items   = list.items && typeof list.items === 'object' ? Object.values(list.items) : [];
        const pending = items.filter(i => !i?.checked).length;
        return { listId: lid, name: list.name ?? '', itemCount: items.length, pendingCount: pending, completedAt: list.completedAt ?? null };
      });

      return res.status(200).json({ groupId, lists, total: lists.length });
    } catch (e) {
      console.error('[agent] list-groups', e.message);
      return res.status(500).json({ error: 'Failed to read group' });
    }
  }

  // ── POST — add item ───────────────────────────────────────────────────────
  if (req.method === 'POST') {
    let body;
    try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
    catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }

    const { groupId, listId, name, addedBy, quantity, unit } = body || {};
    if (!groupId || !listId) return res.status(400).json({ error: 'groupId and listId are required' });

    const cleanName = String(name || '').trim().substring(0, 200);
    if (!cleanName) return res.status(400).json({ error: 'name is required' });

    const cleanUnit = unit ? String(unit).trim().substring(0, 20) : 'יחידות';
    const cleanQty  = (quantity != null && !isNaN(Number(quantity)) && Number(quantity) > 0)
      ? Number(quantity) : 1;

    const db = await getDB();
    if (!db) return res.status(503).json({ error: 'Database write unavailable' });

    try {
      const itemRef = db.ref(`lists/${groupId}/${listId}/items`).push();
      const item = {
        name:     cleanName,
        checked:  false,
        quantity: cleanQty,
        unit:     cleanUnit,
        addedAt:  Date.now(),
        addedBy:  String(addedBy || 'agent').trim().substring(0, 50),
      };
      await itemRef.set(item);
      return res.status(201).json({ ok: true, itemId: itemRef.key, item: { id: itemRef.key, ...item } });
    } catch (e) {
      console.error('[agent] add-item', e.message);
      return res.status(500).json({ error: 'Failed to add item' });
    }
  }

  // ── PATCH — check/uncheck item ────────────────────────────────────────────
  if (req.method === 'PATCH') {
    let body;
    try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
    catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }

    const { groupId, listId, itemId, checked } = body || {};
    if (!groupId || !listId || !itemId)
      return res.status(400).json({ error: 'groupId, listId and itemId are required' });
    if (typeof checked !== 'boolean')
      return res.status(400).json({ error: 'checked must be a boolean' });

    let existing;
    try {
      existing = await restGet(dbUrl, `lists/${groupId}/${listId}/items/${itemId}`, 5_000);
      if (!existing) return res.status(404).json({ error: 'Item not found' });
    } catch (e) {
      console.error('[agent] check-item read', e.message);
      return res.status(500).json({ error: 'Failed to verify item' });
    }

    const db = await getDB();
    if (!db) return res.status(503).json({ error: 'Database write unavailable' });

    try {
      await db.ref(`lists/${groupId}/${listId}/items/${itemId}`).update({ checked });
      return res.status(200).json({
        ok: true, itemId,
        item: { id: itemId, name: existing.name ?? '', checked, quantity: existing.quantity ?? 1, unit: existing.unit ?? 'יחידות', addedAt: existing.addedAt ?? null, addedBy: existing.addedBy ?? null },
      });
    } catch (e) {
      console.error('[agent] check-item write', e.message);
      return res.status(500).json({ error: 'Failed to update item' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
