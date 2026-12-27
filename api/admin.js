// api/admin.js — merged admin-status + admin-unlock
// (merged to stay within Vercel Hobby 12-function limit)
//
// GET  /api/admin  → returns latestPriceSanityStatus (requires Firebase ID token + admin role)
// POST /api/admin  → validates PIN and grants admin session (requires Firebase ID token + admin role + ADMIN_PIN)

import { timingSafeEqual, createHash } from 'crypto';
import { getDB, checkOrigin, getDbUrl } from './_firebase.js';
import { sessionState }                from './_auth.js';

const ADMIN_PIN      = process.env.ADMIN_PIN;
const _failMap       = new Map();
const RATE_MAX_FAILS = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000;

function getRawIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}
function hashIp(rawIp) { return createHash('sha256').update(rawIp).digest('hex').slice(0, 16); }
function isRateLimited(ipHash) {
  const e = _failMap.get(ipHash);
  if (!e) return false;
  if (Date.now() > e.resetAt) { _failMap.delete(ipHash); return false; }
  return e.count >= RATE_MAX_FAILS;
}
function recordFailure(ipHash) {
  const now = Date.now(), e = _failMap.get(ipHash);
  if (!e || now > e.resetAt) _failMap.set(ipHash, { count: 1, resetAt: now + RATE_WINDOW_MS });
  else e.count += 1;
}
function safeComparePin(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(supplied, 'utf8'), b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) { timingSafeEqual(b, b); return false; }
  return timingSafeEqual(a, b);
}

async function initDbAndVerifyToken(req) {
  const db = await getDB();
  if (!db) throw Object.assign(new Error('Service unavailable'), { status: 503 });
  const { getAuth } = await import('firebase-admin/auth');
  const authHeader  = req.headers['authorization'] || '';
  const idToken     = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!idToken) throw Object.assign(new Error('Access denied'), { status: 401 });
  let decoded;
  try { decoded = await getAuth().verifyIdToken(idToken); }
  catch { throw Object.assign(new Error('Access denied'), { status: 401 }); }
  // 3.2.11: a session from before the user's last recovery, or a late sign-in token, is refused.
  if (decoded.rxp !== undefined && !(decoded.auth_time <= decoded.rxp)) throw Object.assign(new Error('Access denied'), { status: 401 });
  const s = await sessionState(getDbUrl(), decoded.uid, decoded.auth_time);
  if (s !== 'ok') throw Object.assign(new Error('Access denied'), { status: s === 'revoked' ? 401 : 503 });
  return { db, uid: decoded.uid };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!checkOrigin(req)) return res.status(403).json({ ok: false, error: 'Access denied' });

  // ── GET — admin status ──────────────────────────────────────────────────
  if (req.method === 'GET') {
    try {
      const { db, uid } = await initDbAndVerifyToken(req);
      const roleSnap = await db.ref(`users/${uid}/roles/admin`).once('value');
      if (roleSnap.val() !== true) return res.status(403).json({ ok: false, error: 'Access denied' });

      const snap   = await db.ref('latestPriceSanityStatus').once('value');
      const status = snap.val();
      if (!status) return res.status(404).json({ ok: false, error: 'No sanity status found' });

      return res.status(200).json({
        ok: true, status,
        meta: { deployedSha: (process.env.VERCEL_GIT_COMMIT_SHA || 'unknown').slice(0, 7), deployedEnv: process.env.VERCEL_ENV || 'local' },
      });
    } catch (e) {
      return res.status(e.status || 500).json({ ok: false, error: e.message || 'Access denied' });
    }
  }

  // ── POST — admin unlock ─────────────────────────────────────────────────
  if (req.method === 'POST') {
    if (!ADMIN_PIN || ADMIN_PIN.length < 4)
      return res.status(503).json({ ok: false, error: 'Access denied' });

    const ipHash = hashIp(getRawIp(req));
    if (isRateLimited(ipHash)) return res.status(429).json({ ok: false, error: 'Access denied' });

    let pin, uid = null;
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      pin = String(body?.pin ?? '');
    } catch { return res.status(400).json({ ok: false, error: 'Access denied' }); }

    try {
      const { db, uid: u } = await initDbAndVerifyToken(req);
      uid = u;
      const roleSnap = await db.ref(`users/${uid}/roles/admin`).once('value');
      const pinMatch  = safeComparePin(pin, ADMIN_PIN);
      const granted   = roleSnap.val() === true && pinMatch;

      if (!granted) recordFailure(ipHash);
      try {
        await db.ref(`adminAuditLogs/${Date.now()}_${uid}`).set({
          uid, success: granted, ipHash,
          userAgent: (req.headers['user-agent'] || '').slice(0, 200),
          createdAt: new Date().toISOString(),
        });
      } catch (auditErr) { console.error('[admin] audit log:', auditErr.message); }

      if (!granted) return res.status(401).json({ ok: false, error: 'Access denied' });
      return res.status(200).json({ ok: true });
    } catch (e) {
      if (uid) recordFailure(ipHash);
      return res.status(e.status || 500).json({ ok: false, error: 'Access denied' });
    }
  }

  return res.status(405).json({ ok: false, error: 'Method not allowed' });
}
