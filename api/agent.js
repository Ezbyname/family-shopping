// api/agent.js — v3.1.0 — Smart Agent API (external AI agents such as Muse)
//
// GET   /api/agent?groupId=X   → list all items
// POST  /api/agent             → add item     { groupId, name, qty?, addedBy? }
// PATCH /api/agent             → mark bought  { groupId, itemId, bought }
// DELETE /api/agent            → delete ONE item { groupId, itemId }, in the body or in the address
//                                (404 = already deleted or wrong itemId; safe to retry)
// Full instructions: docs/AGENT_API.md
//
// Auth: Authorization: Bearer <personal key created in the app>
//
// The agent acts AS the key's owner:
//   1. the key resolves to a uid (revoked key → 401);
//   2. current membership is checked on every request (→ 403);
//   3. identifiers are validated before they are used in a path (→ 400);
//   4. list data is read and written with the owner's own Firebase identity, so the database
//      rules enforce the same family boundary independently of this file.
// Keys, uids and member data are never logged.
import { restGetPrivileged, getDbUrl, setCors, isSafePathSegment } from './_firebase.js';
import { GROUP_ID_RE }     from './_auth.js';
import { resolveAgentUid } from './_agent-auth.js';
import { userDb }          from './_firebase-user.js';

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

function sendError(res, op, e, message) {
  const code = e?.code || 'ERROR';
  console.error(`[agent] ${op} failed: ${code}${e?.status ? ' ' + e.status : ''}`);
  if (code === 'DB_DENIED')             return res.status(403).json({ error: 'Not a member of this group' });
  if (code === 'USER_REJECTED')         return res.status(401).json({ error: 'Unauthorized' });
  if (code === 'USER_AUTH_UNAVAILABLE' || code === 'DB_CONFLICT') return res.status(503).json({ error: 'Temporarily unavailable' });
  return res.status(500).json({ error: message });
}

export default async function handler(req, res) {
  setCors(res);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  const dbUrl = getDbUrl();
  if (!dbUrl) return res.status(503).json({ error: 'Database not available' });

  let uid;
  try { uid = await resolveAgentUid(dbUrl, req); }
  catch (e) {
    console.error(`[agent] key lookup failed: ${e?.code || 'ERROR'}`);
    return res.status(503).json({ error: 'Temporarily unavailable' });
  }
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });

  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  if (req.method === 'GET' && req.query?.action === 'whoami')
    return res.status(200).json({ callerType: 'personal', uid: null, name: null });

  let input = req.query;
  if (req.method !== 'GET') {
    try { input = typeof req.body === 'string' ? JSON.parse(req.body || (req.method === 'DELETE' ? '{}' : '')) : req.body; }
    catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }
  }
  if (req.method === 'DELETE') {
    // Some HTTP clients cannot send a body with DELETE, so the address is accepted too.
    // If both name an item, they must agree.
    const body = input && typeof input === 'object' ? input : {}, q = req.query || {};
    for (const k of ['groupId', 'itemId'])
      if (body[k] !== undefined && q[k] !== undefined && body[k] !== q[k]) return res.status(400).json({ error: `${k} differs between the address and the body` });
    input = { groupId: body.groupId ?? q.groupId, itemId: body.itemId ?? q.itemId };
  }
  const { groupId, itemId, bought, name, qty, addedBy } = input || {};

  if (!groupId) return res.status(400).json({ error: 'groupId is required' });
  if (typeof groupId !== 'string' || !GROUP_ID_RE.test(groupId)) return res.status(400).json({ error: 'groupId is invalid' });
  if (req.method === 'DELETE' && !isSafePathSegment(itemId))
    return res.status(400).json({ error: 'itemId is missing or invalid. List the items and send the exact id of one item; if several items match, ask the user which one.' });
  if (req.method === 'PATCH') {
    if (!isSafePathSegment(itemId)) return res.status(400).json({ error: 'itemId is missing or invalid' });
    if (typeof bought !== 'boolean') return res.status(400).json({ error: 'bought must be a boolean' });
  }
  const cleanName = String(name || '').trim().substring(0, 200);
  if (req.method === 'POST' && !cleanName) return res.status(400).json({ error: 'name is required' });

  try {
    if (await restGetPrivileged(dbUrl, ['groups', groupId, 'members', uid], 4_000) === null)
      return res.status(403).json({ error: 'Not a member of this group', groupId });
  } catch (e) {
    console.error(`[agent] membership check failed: ${e?.code || 'ERROR'}`);
    return res.status(503).json({ error: 'Temporarily unavailable' });
  }

  const db = userDb(dbUrl, uid), itemsPath = ['groups', groupId, 'items'];

  if (req.method === 'GET') {
    try {
      const raw   = await db.get(itemsPath);
      const items = Object.entries(raw && typeof raw === 'object' ? raw : {})
        .map(([id, v]) => itemToPublic(id, v))
        .sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0));
      return res.status(200).json({ groupId, items, total: items.length, pending: items.filter(i => !i.bought).length });
    } catch (e) { return sendError(res, 'list', e, 'Failed to read items'); }
  }

  if (req.method === 'POST') {
    const now  = Date.now();
    const item = {
      name:               cleanName,
      qty:                Number(qty) > 0 && Number.isFinite(Number(qty)) ? Math.round(Number(qty)) : 1,
      bought:             false,
      fav:                false,
      barcode:            null,
      addedByDisplayName: String(addedBy || 'agent').trim().substring(0, 50),
      addedByUserId:      'agent',
      addedAt:            now,
      ts:                 now,
    };
    try {
      const id = (await db.push(itemsPath, item))?.name;
      if (!id) throw new Error('no item id');
      return res.status(201).json({ ok: true, itemId: id, item: itemToPublic(id, item) });
    } catch (e) { return sendError(res, 'add', e, 'Failed to add item'); }
  }

  const itemPath = [...itemsPath, itemId];

  if (req.method === 'DELETE') {
    try {
      const existing = await db.get(itemPath, 5_000);
      if (!existing || typeof existing !== 'object') return res.status(404).json({ error: 'Item not found (already deleted, or wrong itemId)' });
      await db.removeItem(itemPath);
      return res.status(200).json({ ok: true, itemId, deleted: itemToPublic(itemId, existing) });
    } catch (e) { return sendError(res, 'delete', e, 'Failed to delete item'); }
  }

  // Conditional write: if another member deletes or edits the item at the same moment, read it
  // again. A plain update would bring a deleted item back without a name.
  try {
    for (let attempt = 1; ; attempt++) {
      const { value: existing, etag } = await db.getVersioned(itemPath);
      if (!existing || typeof existing !== 'object') return res.status(404).json({ error: 'Item not found' });
      const item = { ...existing, bought };
      try { await db.replaceIfUnchanged(itemPath, item, etag); }
      catch (e) { if (e?.code === 'DB_CONFLICT' && attempt < 4) continue; throw e; }
      return res.status(200).json({ ok: true, itemId, item: itemToPublic(itemId, item) });
    }
  } catch (e) { return sendError(res, 'mark', e, 'Failed to update item'); }
}
