// api/health.js — v1.2.0
// GET /api/health           — lightweight Firebase connectivity probe
// GET /api/health?coverage=1 — chain coverage diagnostics (merged from coverage.js)
// (merged to stay within Vercel Hobby 12-function limit)

import { getDbUrl, getAdminToken, restGet, setCors, firebaseEnvCheck } from './_firebase.js';

const INIT_TIMEOUT_MS = 8_000;
const PING_TIMEOUT_MS = 5_000;

async function coverageHandler(req, res, dbUrl) {
  try { await getAdminToken(); }
  catch { return res.status(503).json({ error: 'Auth failed' }); }

  const [summary, chainStatus] = await Promise.all([
    restGet(dbUrl, 'syncSummary', 6_000).catch(() => null),
    restGet(dbUrl, 'syncStatus',  6_000).catch(() => null),
  ]);
  const chains = chainStatus
    ? Object.entries(chainStatus).map(([id, v]) => ({
        id, name: v.chainName || id,
        lastSyncDate: v.lastSyncDate || null,
        itemsProcessed: v.itemsProcessed ?? null,
        storesProcessed: v.storesProcessed ?? null,
        errors: v.errors ?? 0,
        ok: !v.errors || v.errors === 0,
      }))
    : [];
  return res.status(200).json({
    lastSync: summary?.lastSyncDate || null, totalProducts: summary?.totalProducts || null,
    chainsSucceeded: summary?.chainsSucceeded ?? null, chainsFailed: summary?.chainsFailed ?? null,
    chains, timestamp: new Date().toISOString(),
  });
}

export default async function handler(req, res) {
  setCors(res);
  // /api/manual-price (disabled since PROD-AUTH-002) is answered here through a rewrite, so that the
  // project stays within 12 functions. Nothing is parsed, read or written.
  if (req.query?.gone === '1') {
    if (req.method === 'OPTIONS') return res.status(204).end();
    return res.status(410).json({ error: 'endpoint_disabled', message: 'This endpoint is no longer available' });
  }
  if (req.method === 'OPTIONS') return res.status(200).end();

  const dbUrl = getDbUrl();
  if (req.query?.coverage === '1') return coverageHandler(req, res, dbUrl);

  const t0 = Date.now();
  const timings = { initMs: null, pingMs: null, totalMs: null };

  // ── 1. Config check ───────────────────────────────────────────────────────
  // RG-07: non-secret environment identity (public project id / guard reason code only).
  const envCheck = firebaseEnvCheck();
  const firebaseEnv = envCheck.ok ? { projectId: envCheck.projectId, enforced: envCheck.enforced } : { rejected: envCheck.reason };
  if (!dbUrl) {
    timings.totalMs = Date.now() - t0;
    return res.status(503).json({
      ok: false,
      firebaseEnv,
      error: 'Firebase not initialized (missing FIREBASE_DATABASE_URL)',
      timestamp: new Date().toISOString(),
      timings,
    });
  }

  // ── 2. Admin token (measures cold-start OAuth2 fetch; ~0 ms warm) ─────────
  try {
    const tInit = Date.now();
    await Promise.race([
      getAdminToken(),
      new Promise((_, rej) =>
        setTimeout(() => rej(Object.assign(new Error('timeout:init'), { isTimeout: true })), INIT_TIMEOUT_MS)
      ),
    ]);
    timings.initMs = Date.now() - tInit;
  } catch (e) {
    timings.totalMs = Date.now() - t0;
    return res.status(503).json({
      ok: false,
      error: e.isTimeout ? 'Admin token fetch timed out' : `Token error: ${e.message}`,
      timestamp: new Date().toISOString(),
      timings,
    });
  }

  // ── 3. Firebase ping — read syncSummary via REST ──────────────────────────
  let pingData = null;
  try {
    const tPing = Date.now();
    const data  = await restGet(dbUrl, 'syncSummary', PING_TIMEOUT_MS);
    timings.pingMs = Date.now() - tPing;
    if (data !== null) {
      pingData = { lastSyncDate: data.lastSyncDate, totalProducts: data.totalProducts };
    }
  } catch (e) {
    timings.pingMs  = Date.now() - t0 - (timings.initMs || 0);
    timings.totalMs = Date.now() - t0;
    return res.status(503).json({
      ok: false,
      error: e.isTimeout ? 'Firebase ping timed out' : `Firebase read error: ${e.message}`,
      timestamp: new Date().toISOString(),
      timings,
    });
  }

  timings.totalMs = Date.now() - t0;
  return res.status(200).json({
    ok: true,
    firebaseEnv,
    timestamp: new Date().toISOString(),
    timings,
    db: pingData,
  });
}
