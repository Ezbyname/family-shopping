// api/basket-compare.js — v2.4.0
// POST /api/basket-compare
//
// Uses official XML prices first.
// Clearly marks items using proxy/manual fallback.
//
// v2.1.0: all Firebase reads via fetch() REST API (no Admin SDK WebSocket hang)
// v2.2.0: selective store loading, storeCoords pre-filter, travel cost, caps, logError
// v2.4.0: per-price freshness (FS-OPS-005-A); the store limit applies after the radius (FS-BASKET-CAP-001)
// v2.3.0: merged — REST bypass (v2.1) + all hardening features (v2.2)

import {
  restGet, restGetPrivileged, getDbUrl, getAdminToken,
  haversine, setCors, isValidBarcode, logError,
} from './_firebase.js';
import { authorizeProtectedScopes, applyProtectedCachePolicy } from './_auth.js';
import { priceFreshness, isOldPrice, priceTime, comparePrices } from './_price-freshness.js';

// ── Travel cost model ────────────────────────────────────────────────────────
const COST_PER_KM = parseFloat(process.env.COST_PER_KM_ILS || '1.50');

const round2 = n => Math.round(n * 100) / 100;

/**
 * BASKET-01 (3.2.8): the savings summary compares EQUIVALENT COMPLETE baskets only.
 * FS-OPS-005-A: `full` holds VERIFIED complete baskets only (every price official and current).
 * `full` = complete baskets sorted cheapest-first; `sorted` = full + partial (display order).
 * Partial baskets never influence cheapest/priciest/maxSavings. With fewer than two complete
 * baskets there is no comparison, so no savings claim (maxSavings/maxSavingsPct = null).
 * Savings are never negative (full is sorted ascending). Ranking/totals are not touched here.
 */
export function buildBasketSummary({ full, sorted, costPerKm = COST_PER_KM }) {
  if (!Array.isArray(sorted) || sorted.length < 1) return null;
  const fullList = Array.isArray(full) ? full : [];
  const cheapest = fullList[0] || null;
  const priciest = fullList.length ? fullList[fullList.length - 1] : null;
  const comparable = fullList.length >= 2;
  const maxSavings = comparable ? Math.max(0, round2(priciest.total - cheapest.total)) : null;
  const maxSavingsPct = comparable && priciest.total > 0 ? Math.round((maxSavings / priciest.total) * 100) : null;

  const withDist = sorted.filter(r => r.distanceKm !== null);
  const closest  = withDist.length
    ? withDist.reduce((a, b) => a.distanceKm < b.distanceKm ? a : b) : null;

  const bestFull = cheapest;

  // Net savings: gross price saving − extra round-trip cost vs closest (unchanged)
  let netSavingsVsClosest = null;
  if (bestFull && closest && bestFull !== closest && closest.travelCostILS !== undefined) {
    const grossSaving = closest.total - bestFull.total;
    const extraTravel = Math.max(0, (bestFull.travelCostILS ?? 0) - (closest.travelCostILS ?? 0));
    netSavingsVsClosest = round2(grossSaving - extraTravel);
  }

  return {
    cheapestTotal:       cheapest?.total     ?? null,
    priciestTotal:       priciest?.total     ?? null,
    maxSavings,
    maxSavingsPct,
    cheapestChain:       cheapest?.chainName ?? null,
    priciestChain:       priciest?.chainName ?? null,
    comparableFullBaskets: fullList.length,
    bestFullChain:       bestFull?.chainName ?? null,
    bestFullTotal:       bestFull?.total     ?? null,
    closestChain:        closest?.chainName  ?? null,
    closestKm:           closest?.distanceKm ?? null,
    netSavingsVsClosest,
    costPerKm,
    storesFound:         sorted.length,
  };
}

// ── Timeout budgets ──────────────────────────────────────────────────────────
const READ_TIMEOUT_MS   = 5_000;
const COORDS_TIMEOUT_MS = 4_000;
const STORE_TIMEOUT_MS  = 4_000;

// ── Safety caps ──────────────────────────────────────────────────────────────
const MAX_ITEMS          = 50;
const MAX_STORES_TO_LOAD = 100;
const MAX_RESULTS        = 100;

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
  catch (_) {
    applyProtectedCachePolicy(req, res, {});
    return res.status(400).json({ error: 'Invalid JSON' });
  }

  const { items, lat, lng, radiusKm, groupId, includeApproximate } = body || {};
  // PROD-AUTH-002 (BC-23E): personalized requests are never HTTP/CDN-cacheable.
  applyProtectedCachePolicy(req, res, { groupId });
  if (!Array.isArray(items) || !items.length)
    return res.status(400).json({ error: 'items array required' });

  if (items.length > MAX_ITEMS)
    return res.status(400).json({ error: `Max ${MAX_ITEMS} items per request` });

  const userLat         = parseFloat(lat || '');
  const userLng         = parseFloat(lng || '');
  const radius          = parseFloat(radiusKm || '10');
  const hasLoc          = !isNaN(userLat) && !isNaN(userLng);
  const wantApproximate = includeApproximate === true || includeApproximate === 'true';

  const validItems = items
    .map(i => ({
      barcode: String(i.barcode || '').replace(/\D/g, ''),
      qty:     Math.max(1, parseInt(i.quantity || 1)),
      name:    String(i.name || '').trim().slice(0, 100),
    }))
    .filter(i => isValidBarcode(i.barcode));

  if (!validItems.length) return res.status(400).json({ error: 'No valid barcodes' });

  const dbUrl = getDbUrl();
  if (!dbUrl) return res.status(503).json({ error: 'Database unavailable (missing FIREBASE_DATABASE_URL)' });

  // PROD-AUTH-002 (D3): a groupId requests the protected family manual-price
  // layer. Authenticate + verify membership BEFORE any price read; reject
  // unauthorized requests outright. Without groupId the comparison is public.
  const access = await authorizeProtectedScopes(req, dbUrl, { groupId });
  if (access.reject) return res.status(access.reject.status).json(access.reject.body);
  const manualGroupId = access.scope.manualGroupId;   // non-null only for a verified member
  let manualStatus = access.status.manual;            // 'not_requested' | 'authorized' | 'unavailable'

  // Pre-warm admin token so parallel reads don't all race to generate it
  await getAdminToken().catch(() => {});

  // ── 1. Fetch prices for all barcodes in parallel ──────────────────────────
  // Prices first → we know exactly which stores matter before loading store records.
  const priceMap = {}; // barcode → { storeKey → priceEntry }
  await Promise.all(validItems.map(async ({ barcode }) => {
    const results = await Promise.allSettled([
      restGet(dbUrl, `prices/${barcode}`,       READ_TIMEOUT_MS),
      restGet(dbUrl, `proxyCache/${barcode}`,    READ_TIMEOUT_MS),
      manualGroupId
        ? restGetPrivileged(dbUrl, ['manualPrices', manualGroupId, barcode], READ_TIMEOUT_MS)
        : Promise.resolve(null),
    ]);
    if (manualGroupId && results[2].status === 'rejected') manualStatus = 'unavailable';

    priceMap[barcode] = {};
    const now = Date.now();

    // Official (highest priority per store)
    const officialData = results[0].status === 'fulfilled' ? results[0].value : null;
    if (officialData && typeof officialData === 'object') {
      Object.entries(officialData).forEach(([k, p]) => {
        if (p?.price > 0) priceMap[barcode][k] = { ...p, source: 'official' };
      });
    }

    // Proxy — only fill gaps not covered by official
    const proxyData = results[1].status === 'fulfilled' ? results[1].value : null;
    if (proxyData && typeof proxyData === 'object') {
      Object.entries(proxyData).forEach(([k, p]) => {
        if (p?.price > 0 && !priceMap[barcode][k] && (now - (p.fetchedAt || 0)) < 3_600_000) {
          priceMap[barcode][k] = { ...p, source: 'proxy' };
        }
      });
    }

    // Manual — only fill gaps; group by chain, use cheapest
    const manualData = results[2].status === 'fulfilled' ? results[2].value : null;
    if (manualData && typeof manualData === 'object') {
      const byChain = {};
      Object.values(manualData).forEach(p => {
        if (!p?.price) return;
        const k = (p.chainName || '').replace(/\s/g, '_') + '_0';
        const row = { ...p, source: 'manual' };   // a recent family price is preferred over an older, cheaper one
        if (!byChain[k] || comparePrices(row, byChain[k]) < 0) byChain[k] = row;
      });
      Object.entries(byChain).forEach(([k, p]) => {
        if (!priceMap[barcode][k]) priceMap[barcode][k] = p;
      });
    }
  }));

  // ── 2. Collect the set of storeKeys that actually have prices ─────────────
  const relevantStoreKeys = new Set();
  for (const storeEntries of Object.values(priceMap)) {
    for (const key of Object.keys(storeEntries)) relevantStoreKeys.add(key);
  }
  let candidateKeys = [...relevantStoreKeys];

  // ── 3. storeCoords pre-filter (lightweight radius filter) ─────────────────
  // storeCoords/{key} = { lat, lng, city } ~28 KB vs ~141 KB for full stores node.
  // Gracefully skipped if the index doesn't exist yet (first deploy / not synced).
  let usedCoordsPrefilt = false;
  if (hasLoc && candidateKeys.length > 0) {
    try {
      const coordsData = await restGet(dbUrl, 'storeCoords', COORDS_TIMEOUT_MS);
      if (coordsData && typeof coordsData === 'object') {
        candidateKeys = candidateKeys.filter(k => {
          const c = coordsData[k];
          if (!c) return true; // not in storeCoords yet → include (safe default)
          const clat = c.lat ?? c.latitude ?? null;
          const clng = c.lng ?? c.longitude ?? null;
          if (clat == null || clng == null) return true;
          return haversine(userLat, userLng, clat, clng) <= radius;
        });
        usedCoordsPrefilt = true;
      }
    } catch (e) {
      logError('basket-compare:storeCoords', e, { phase: 'coords-prefilt' });
      // storeCoords read failed → fall through to post-load radius filter
    }
  }

  // ── 4. Load only relevant stores in parallel (REST, no WebSocket) ─────────
  // FS-BASKET-CAP-001: the limit used to cut the list BEFORE the radius check, so most nearby
  // stores were never compared. Many candidates → read the store list once; only if that read
  // fails, keep the stores that can offer the most items at current prices.
  let storeIndex = {}, haveAllStores = false;
  if (candidateKeys.length > MAX_STORES_TO_LOAD) {
    try {
      const all = await restGet(dbUrl, 'stores', STORE_TIMEOUT_MS);
      if (all && typeof all === 'object') { storeIndex = all; haveAllStores = true; }
    } catch (e) { logError('basket-compare:stores', e, { phase: 'store-list' }); }
    if (!haveAllStores) {
      const score = k => validItems.reduce((n, { barcode }) => { const p = priceMap[barcode]?.[k]; return n + (p?.price > 0 ? (isOldPrice(p) ? 1 : 100) : 0); }, 0);
      candidateKeys = candidateKeys.map(k => [k, score(k)]).sort((a, b) => b[1] - a[1]).slice(0, MAX_STORES_TO_LOAD).map(([k]) => k);
    }
  }
  if (!haveAllStores) await Promise.allSettled(
    candidateKeys.map(async key => {
      try {
        // Manual-row keys derive from stored chainName text: encode the segment.
        const data = await restGet(dbUrl, `stores/${encodeURIComponent(key)}`, STORE_TIMEOUT_MS);
        if (data && typeof data === 'object') storeIndex[key] = data;
      } catch (_) {}
    })
  );

  // ── 5. Final radius validation using loaded store coordinates ─────────────
  // Always validate the fully loaded store record. The lightweight storeCoords
  // pre-filter is only an optimization and must never be treated as proof that
  // a store is inside the requested radius.
  const nearbyKeys = hasLoc
    ? candidateKeys.filter(k => {
        const s = storeIndex[k];

        // Radius results must always have a verifiable location.
        // Missing coordinates can never be proven to be inside the requested radius.
        if (!s?.hasCoords || s.latitude == null || s.longitude == null) return false;

        // Approximate/city-level coordinates are excluded from strict-radius mode.
        if (!wantApproximate && s.approximateLocation === true) return false;

        return haversine(userLat, userLng, s.latitude, s.longitude) <= radius;
      })
    : candidateKeys.filter(k => wantApproximate || storeIndex[k]?.approximateLocation !== true);

  // ── 6. Calculate basket per store ─────────────────────────────────────────
  const storeResults = nearbyKeys.map(storeKey => {
    const store = storeIndex[storeKey] || {};
    const foundItems = [], missingItems = [];
    let total = 0, hasFallback = false, oldestSyncedAt = null;
    const count = { fresh: 0, stale: 0, unknown: 0, user: 0 };

    validItems.forEach(({ barcode, qty, name: reqName }) => {
      const p = priceMap[barcode]?.[storeKey];
      if (p?.price > 0) {
        const lineTotal = Math.round(p.price * qty * 100) / 100;
        total += lineTotal;
        if (p.source !== 'official') hasFallback = true;
        const freshness = priceFreshness(p), syncedAt = priceTime(p);
        count[freshness]++;
        if (syncedAt && (oldestSyncedAt === null || syncedAt < oldestSyncedAt)) oldestSyncedAt = syncedAt;
        foundItems.push({
          barcode, name: p.name || reqName || barcode, quantity: qty,
          unitPrice: p.price, totalPrice: lineTotal,
          source: p.source || 'official',
          isFallback: p.source !== 'official',
          freshness, syncedAt,
        });
      } else {
        missingItems.push({ barcode, name: reqName || barcode });
      }
    });

    total = Math.round(total * 100) / 100;
    if (!foundItems.length) return null;

    const dist = (hasLoc && store.hasCoords)
      ? Math.round(haversine(userLat, userLng, store.latitude, store.longitude) * 10) / 10
      : null;

    return {
      chainId:         store.chainId    || '',
      chainName:       store.chainName  || storeKey,
      storeId:         store.storeId    || '',
      storeName:       store.storeName  || '',
      city:            store.city       || '',
      address:         store.address    || '',
      latitude:        store.latitude   ?? null,
      longitude:       store.longitude  ?? null,
      distanceKm:      dist,
      total,
      availableItems:  foundItems.length,
      missingItems,
      totalItems:      validItems.length,
      completeness:    Math.round(foundItems.length / validItems.length * 100),
      hasFallbackData: hasFallback,
      // verified = complete and every price current; unverified = complete, but some prices are
      // old, undated or entered by the family; incomplete = some products have no price here.
      basketStatus:     missingItems.length ? 'incomplete' : (count.stale + count.unknown + count.user ? 'unverified' : 'verified'),
      staleItems:       count.stale,
      unknownDateItems: count.unknown,
      userPriceItems:   count.user,
      oldestSyncedAt,
      items:           foundItems,
    };
  }).filter(Boolean);

  // Sort: verified complete baskets cheapest first, then complete baskets with unverified prices
  // (fewest first), then incomplete ones by completeness, unverified prices and price.
  const weak       = s => s.staleItems + s.unknownDateItems + s.userPriceItems;
  const verified   = storeResults.filter(s => s.basketStatus === 'verified').sort((a, b) => a.total - b.total);
  const unverified = storeResults.filter(s => s.basketStatus === 'unverified').sort((a, b) => weak(a) - weak(b) || a.total - b.total);
  const partial = storeResults
    .filter(s => s.missingItems.length > 0 && s.availableItems > 0)
    .sort((a, b) => b.completeness - a.completeness || weak(a) - weak(b) || a.total - b.total);
  const sorted  = [...verified, ...unverified, ...partial];

  // ── 7. Travel cost awareness ──────────────────────────────────────────────
  if (hasLoc) {
    sorted.forEach(r => {
      if (r.distanceKm !== null) {
        r.travelCostILS = Math.round(r.distanceKm * 2 * COST_PER_KM * 100) / 100;
      }
    });
  }

  // ── 8. Summary object ─────────────────────────────────────────────────────
  const summary = buildBasketSummary({ full: verified, sorted, costPerKm: COST_PER_KM });

  return res.status(200).json({
    version:        '2.4.0',
    radiusKm:       radius,
    itemsRequested: validItems.length,
    // Never a basket with old or unverified prices. Null = no verified complete basket.
    bestFullBasket: verified[0] || null,
    basketCounts:   { verified: verified.length, unverified: unverified.length, incomplete: partial.length },
    summary,
    results:        sorted.slice(0, MAX_RESULTS),
    note: 'Items marked isFallback:true use proxy/manual prices — official XML sync pending',
    ...(manualStatus !== 'not_requested' ? {
      protectedStatus:   { manual: manualStatus === 'authorized' ? 'ok' : manualStatus },
      // 'public_only' = legacy request without Authorization header (public data only).
      protectedComplete: manualStatus !== 'unavailable' && manualStatus !== 'public_only',
    } : {}),
  });
}
