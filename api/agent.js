// api/agent.js — v2.1.0
// All Firebase I/O via REST (avoids Admin SDK WebSocket hang on Vercel).
//
// GET   /api/agent?groupId=X          → list all items
// POST  /api/agent                     → add item  { groupId, name, qty? }
// PATCH /api/agent                     → mark bought { groupId, itemId, bought }
//
// Auth: Authorization: Bearer <AGENT_API_KEY>

import { restGet, getAdminToken, getDbUrl, setCors } from './_firebase.js';
import { checkAgentAuth }                            from './_agent-auth.js';

async function restPost(dbUrl, path, data, ms = 8_000) {
  const token = await getAdminToken();
  if (!token) throw new Error('No admin token');
  const url = `${dbUrl.replace(/\/$/, '')}/${path}.json?access_token=${encodeURIComponent(token)}`;
  const r = await fetch(url, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(data),
    signal:  AbortSignal.timeout(ms),
  });
  if (!r.ok) throw new Error(`REST POST ${r.status}`);
  return await r.json(); // { name: "-Nxxx" }
}

async function restPatch(dbUrl, path, data, ms = 8_000) {
  const token = await getAdminToken();
  if (!token) throw new Error('No admin token');
  const url = `${dbUrl.replace(/\/$/, '')}/${path}.json?access_token=${encodeURIComponent(token)}`;
  const r = await fetch(url, {
    method:  'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(data),
    signal:  AbortSignal.timeout(ms),
  });
  if (!r.ok) throw new Error(`REST PATCH ${r.status}`);
  return await r.json();
}

function itemToPublic(id, v) {
  return {
    id,
    name:    v?.name    ?? '',
    qty:     v?.qty     ?? 1,
    bought:  v?.bought  ?? false,
    fav:     v?.fav     ?? false,
    barcode: v?.barcode ?? null,
    addedBy: v?.addedByDisplayName ?? null,
    addedAt: v?.addedAt ?? null,
  };
}

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const auth = checkAgentAuth(req, res);
  if (!auth) return;

  const dbUrl = getDbUrl();
  if (!dbUrl) return res.status(503).json({ error: 'Database not available' });

  // ── GET — list items ──────────────────────────────────────────────────────
  if (req.method === 'GET') {
    const { groupId } = req.query;
    if (!groupId) return res.status(400).json({ error: 'groupId is required' });

    try {
      const rawItems = await restGet(dbUrl, `groups/${groupId}/items`, 6_000);
      if (!rawItems || typeof rawItems !== 'object')
        return res.status(200).json({ groupId, items: [], total: 0, pending: 0 });

      const items = Object.entries(rawItems)
        .map(([id, v]) => itemToPublic(id, v))
        .sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0));

      return res.status(200).json({
        groupId,
        items,
        total:   items.length,
        pending: items.filter(i => !i.bought).length,
      });
    } catch (e) {
      console.error('[agent] list', e.message);
      return res.status(500).json({ error: 'Failed to read items' });
    }
  }

  // ── POST — add item ───────────────────────────────────────────────────────
  if (req.method === 'POST') {
    let body;
    try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
    catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }

    const { groupId, name, qty } = body || {};
    const addedBy = body?.addedBy || auth.name;
    if (!groupId) return res.status(400).json({ error: 'groupId is required' });

    const cleanName = String(name || '').trim().substring(0, 200);
    if (!cleanName) return res.status(400).json({ error: 'name is required' });

    const cleanQty = (qty != null && !isNaN(Number(qty)) && Number(qty) > 0)
      ? Math.round(Number(qty)) : 1;

    try {
      const now  = Date.now();
      const item = {
        name:               cleanName,
        qty:                cleanQty,
        bought:             false,
        fav:                false,
        barcode:            null,
        addedByDisplayName: String(addedBy || 'muse').trim().substring(0, 50),
        addedByUserId:      'agent',
        addedAt:            now,
        ts:                 now,
      };
      const result = await restPost(dbUrl, `groups/${groupId}/items`, item);
      const itemId = result?.name;
      if (!itemId) throw new Error('No item ID returned');
      return res.status(201).json({ ok: true, itemId, item: itemToPublic(itemId, item) });
    } catch (e) {
      console.error('[agent] add', e.message);
      return res.status(500).json({ error: 'Failed to add item' });
    }
  }

  // ── PATCH — mark bought / unbought ────────────────────────────────────────
  if (req.method === 'PATCH') {
    let body;
    try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
    catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }

    const { groupId, itemId, bought } = body || {};
    if (!groupId || !itemId) return res.status(400).json({ error: 'groupId and itemId are required' });
    if (typeof bought !== 'boolean') return res.status(400).json({ error: 'bought must be a boolean' });

    let existing;
    try {
      existing = await restGet(dbUrl, `groups/${groupId}/items/${itemId}`, 5_000);
      if (!existing) return res.status(404).json({ error: 'Item not found' });
    } catch (e) {
      console.error('[agent] patch read', e.message);
      return res.status(500).json({ error: 'Failed to verify item' });
    }

    try {
      await restPatch(dbUrl, `groups/${groupId}/items/${itemId}`, { bought });
      return res.status(200).json({ ok: true, itemId, item: itemToPublic(itemId, { ...existing, bought }) });
    } catch (e) {
      console.error('[agent] patch write', e.message);
      return res.status(500).json({ error: 'Failed to update item' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
