// api/agent.js — v3.0.0 — Smart Agent API (external AI agents such as Muse)
//
// GET   /api/agent?groupId=X   → list all items
// POST  /api/agent             → add item     { groupId, name, qty?, addedBy? }
// PATCH /api/agent             → mark bought  { groupId, itemId, bought }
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
  if (code === 'USER_AUTH_UNAVAILABLE') return res.status(503).json({ error: 'Temporarily unavailable' });
  return res.status(500).json({ error: message });
}

export default async function handler(req, res) {
  setCors(res);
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

  if (!['GET', 'POST', 'PATCH'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  if (req.method === 'GET' && req.query?.action === 'whoami')
    return res.status(200).json({ callerType: 'personal', uid: null, name: null });

  let input = req.query;
  if (req.method !== 'GET') {
    try { input = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
    catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }
  }
  const { groupId, itemId, bought, name, qty, addedBy } = input || {};

  if (!groupId) return res.status(400).json({ error: 'groupId is required' });
  if (typeof groupId !== 'string' || !GROUP_ID_RE.test(groupId)) return res.status(400).json({ error: 'groupId is invalid' });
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

  try {
    const existing = await db.get([...itemsPath, itemId], 5_000);
    if (!existing || typeof existing !== 'object') return res.status(404).json({ error: 'Item not found' });
    await db.patch([...itemsPath, itemId], { bought });
    return res.status(200).json({ ok: true, itemId, item: itemToPublic(itemId, { ...existing, bought }) });
  } catch (e) { return sendError(res, 'mark', e, 'Failed to update item'); }
}
