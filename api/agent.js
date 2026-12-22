// api/agent.js — v2.2.0
// All Firebase I/O via REST (avoids Admin SDK WebSocket hang on Vercel).
//
// GET   /api/agent?groupId=X          → list all items
// POST  /api/agent                     → add item  { groupId, name, qty? }
// PATCH /api/agent                     → mark bought { groupId, itemId, bought }
//
// Auth: Authorization: Bearer <token>
//   token can be:
//   - FS1.<groupId>.<personalKey>  — combined connection code (new)
//   - <personalKey>                — legacy; groupId must be in query/body

import { restGet, restGetPrivileged, getAdminToken, getDbUrl, setCors } from './_firebase.js';
import { resolveServerKey }                                              from './_agent-auth.js';

async function restWrite(dbUrl, method, path, data, ms = 8_000) {
  const secret = process.env.FIREBASE_DATABASE_SECRET;
  let url, headers;
  if (secret) {
    url     = `${dbUrl.replace(/\/$/, '')}/${path}.json?auth=${encodeURIComponent(secret)}`;
    headers = { 'Content-Type': 'application/json' };
  } else {
    const token = await getAdminToken();
    if (!token) throw new Error('No admin token and no DB secret');
    url     = `${dbUrl.replace(/\/$/, '')}/${path}.json`;
    headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` };
  }
  const r = await fetch(url, { method, headers, body: JSON.stringify(data), signal: AbortSignal.timeout(ms) });
  if (!r.ok) {
    let body = '';
    try { body = await r.text(); } catch (_) {}
    throw new Error(`REST ${method} ${r.status} path=${path} fb=${body.slice(0, 300)}`);
  }
  return await r.json();
}

async function lookupPersonalToken(dbUrl, token) {
  try {
    const data = await restGetPrivileged(dbUrl, ['agentTokens', token], 4_000);
    console.log(`[agent] tokenLookup tok=${token?.slice(0,8)} data=${JSON.stringify(data)}`);
    return data?.uid || null;
  } catch (e) {
    console.error(`[agent] tokenLookup error tok=${token?.slice(0,8)} err=${e.message}`);
    return null;
  }
}

async function isGroupMember(dbUrl, groupId, uid) {
  try {
    // Try direct key lookup first (fast path)
    const direct = await restGetPrivileged(dbUrl, ['groups', groupId, 'members', uid], 3_000);
    if (direct !== null) {
      console.log('[agent] membership ok (direct)', { groupId: groupId?.slice(0,12), uid: uid?.slice(0,8) });
      return true;
    }
    // Fallback: scan members for uid in any field (handles migrated fake-UID members)
    const all = await restGetPrivileged(dbUrl, ['groups', groupId, 'members'], 5_000);
    if (all && typeof all === 'object') {
      const entries = Object.entries(all);
      const found = entries.some(([k, m]) =>
        k === uid || m?.id === uid || m?.uid === uid || m?.firebaseUid === uid);
      const keySnippets  = entries.map(([k])    => k.slice(0, 8)).join('|');
      const idSnippets   = entries.map(([, m])  => (m?.id ?? m?.uid ?? '?').toString().slice(0, 8)).join('|');
      console.log(`[agent] membership fallback groupId=${groupId} uid=${uid?.slice(0,8)} found=${found} count=${entries.length} keys=${keySnippets} ids=${idSnippets}`);
      return found;
    }
    console.log('[agent] membership miss', { groupId: groupId?.slice(0,12), uid: uid?.slice(0,8) });
    return false;
  } catch (e) {
    console.error('[agent] membership error', { groupId: groupId?.slice(0,12), uid: uid?.slice(0,8), err: e.message });
    return false;
  }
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

// Parse FS1.<groupId>.<personalKey> connection code.
// Returns { groupId, personalKey } or null if not an FS1 code.
function parseConnectionCode(raw) {
  if (!raw || !raw.startsWith('FS1.')) return null;
  const rest  = raw.slice(4);                 // strip "FS1."
  const dot   = rest.indexOf('.');
  if (dot < 1) return null;                   // malformed — no second dot
  const groupId    = rest.slice(0, dot);
  const personalKey = rest.slice(dot + 1);
  if (!groupId || !personalKey) return null;
  return { groupId, personalKey };
}

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const dbUrl = getDbUrl();
  if (!dbUrl) return res.status(503).json({ error: 'Database not available' });

  // Auth: Bearer token — either FS1.<groupId>.<key> or bare <key>
  const header = req.headers['authorization'] || '';
  const rawToken = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!rawToken) return res.status(401).json({ error: 'Unauthorized' });

  // Decode connection code if present
  const cc = parseConnectionCode(rawToken);
  const token = cc ? cc.personalKey : rawToken;
  let codeGroupId = cc ? cc.groupId : null;   // groupId embedded in token

  const serverAuth = resolveServerKey(token);
  let callerName = serverAuth?.name ?? null;
  let callerUid  = null;

  if (!serverAuth) {
    callerUid = await lookupPersonalToken(dbUrl, token);
    if (!callerUid) return res.status(401).json({ error: 'Unauthorized' });
  }

  // Helper: resolve groupId for a request, enforcing FS1 group constraint.
  // Returns { groupId } or sends a 400/403 response and returns null.
  function resolveGroupId(requestGroupId) {
    const gid = requestGroupId || codeGroupId;
    if (!gid) return null;                              // caller handles missing
    if (codeGroupId && requestGroupId && requestGroupId !== codeGroupId)
      return 'MISMATCH';
    return gid;
  }

  // ── GET whoami — diagnostic ───────────────────────────────────────────────
  if (req.method === 'GET' && req.query.action === 'whoami') {
    return res.status(200).json({
      callerType: serverAuth ? 'server' : 'personal',
      uid: callerUid ? callerUid.slice(0, 8) + '…' : null,
      name: callerName,
    });
  }

  // ── GET — list items ──────────────────────────────────────────────────────
  if (req.method === 'GET') {
    const groupId = resolveGroupId(req.query.groupId);
    if (groupId === 'MISMATCH') return res.status(403).json({ error: 'groupId mismatch with connection code' });
    if (!groupId) return res.status(400).json({ error: 'groupId is required' });

    if (callerUid && !await isGroupMember(dbUrl, groupId, callerUid))
      return res.status(403).json({ error: 'Not a member of this group', groupId });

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

    const groupId = resolveGroupId(body?.groupId);
    const addedBy = body?.addedBy || callerName || 'agent';
    if (groupId === 'MISMATCH') return res.status(403).json({ error: 'groupId mismatch with connection code' });
    if (!groupId) return res.status(400).json({ error: 'groupId is required' });
    const { name, qty } = body || {};

    if (callerUid && !await isGroupMember(dbUrl, groupId, callerUid))
      return res.status(403).json({ error: 'Not a member of this group', groupId });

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
      const result = await restWrite(dbUrl, 'POST', `groups/${groupId}/items`, item);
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

    const { itemId, bought } = body || {};
    const groupId = resolveGroupId(body?.groupId);
    if (groupId === 'MISMATCH') return res.status(403).json({ error: 'groupId mismatch with connection code' });
    if (!groupId || !itemId) return res.status(400).json({ error: 'groupId and itemId are required' });
    if (typeof bought !== 'boolean') return res.status(400).json({ error: 'bought must be a boolean' });

    if (callerUid && !await isGroupMember(dbUrl, groupId, callerUid))
      return res.status(403).json({ error: 'Not a member of this group', groupId });

    let existing;
    try {
      existing = await restGet(dbUrl, `groups/${groupId}/items/${itemId}`, 5_000);
      if (!existing) return res.status(404).json({ error: 'Item not found' });
    } catch (e) {
      console.error('[agent] patch read', e.message);
      return res.status(500).json({ error: 'Failed to verify item' });
    }

    try {
      await restWrite(dbUrl, 'PATCH', `groups/${groupId}/items/${itemId}`, { bought });
      return res.status(200).json({ ok: true, itemId, item: itemToPublic(itemId, { ...existing, bought }) });
    } catch (e) {
      console.error('[agent] patch write', e.message);
      return res.status(500).json({ error: 'Failed to update item' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
