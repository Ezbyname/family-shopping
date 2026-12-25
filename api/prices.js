// api/prices.js — v6.3.0
// GET /api/prices?barcode=&q=&lat=&lng=&radiusKm=&groupId=&userId=&debug=1
//
// Price priority (deterministic):
//   A. userPriceOverrides/{userId}/{barcode}/{key}   — personal only
//   B. prices/{barcode}/{chainId_storeId}            — official XML (primary)
//   C. proxyCache/{barcode}/{chainKey}               — proxy TTL 1h, only if no official
//   D. manualPrices/{groupId}/{barcode}/{entryId}    — family scoped, only if no official/proxy
//   E. priceReportsPublic/v1 — warning signal only, never shown as real price (D5: sanitized node;
//      the legacy priceReports/ node with reporter identity is never read)
//
// v6.2.0: ALL Firebase reads via fetch() REST API — eliminates Admin SDK WebSocket hang
// v6.3.0: storeCoords index support — lightweight {lat,lng,city} read instead of full stores node

import { restGet, restGetPrivileged, getDbUrl, getAdminToken, haversine, setCors, isValidBarcode } from './_firebase.js';
import { authorizeProtectedScopes, applyProtectedCachePolicy } from './_auth.js';
import { translateIngredient } from './_normalize-he.js';
import { REPORTS_PUBLIC_ROOT, isReportBarcode, sanitizePublicReports, buildCommunityWarnings } from './_price-reports.js';
import { rankPrices, isOldPrice, priceFreshness, priceTime } from './_price-freshness.js';
import { resolveLocality } from './_localityResolver.js';
import { searchOpenFoodFacts } from './_openfoodfacts.js';
import { buildSearchLkgKey } from './_search-lkg.js';
import { resolveSearchWithLkg } from './_search-lkg-service.js';
import { createSearchLkgRuntime } from './_search-lkg-runtime.js';

// ── Constants ────────────────────────────────────────────────────────────────
const INIT_TIMEOUT_MS  = 8_000;   // admin token fetch budget
const READ_TIMEOUT_MS  = 5_000;   // per restGet call
const BUILD_TIMEOUT_MS = 10_000;  // whole buildLayeredPrices budget
const MAX_PRICES       = 50;      // cap price list per barcode response
const STORE_CACHE_MS   = 5 * 60_000;     // 5 min store index cache

// ── City compatibility ───────────────────────────────────────────────────────
// Historical price/store rows may contain supplier locality codes in `city`.
// API responses must expose a human-readable city only:
//   1. preserve an existing human-readable value,
//   2. prefer canonical store metadata over a legacy numeric price-row value,
//   3. resolve known numeric locality codes through the canonical resolver,
//   4. suppress unresolved numeric codes instead of leaking them to clients.
function cleanCity(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function isNumericCity(value) {
  const city = cleanCity(value);
  return city !== '' && /^\d+$/.test(city);
}

function cityForApi(record = {}, preferredCity = '') {
  const current = cleanCity(record?.city);

  // Existing human-readable metadata remains authoritative.
  if (current && !isNumericCity(current)) return current;

  // When the price row contains a legacy numeric value, canonical store
  // metadata takes precedence if available.
  const preferred = cleanCity(preferredCity);
  if (preferred && !isNumericCity(preferred)) return preferred;

  // Canonical records may already carry cityName even if city is absent/legacy.
  const cityName = cleanCity(record?.cityName);
  if (cityName && !isNumericCity(cityName)) return cityName;

  // Last compatibility path: resolve the supplier locality code.
  const rawCode =
    record?.rawCityCode ??
    record?.cityId ??
    current;

  const resolved = resolveLocality(rawCode);
  return resolved.resolved ? resolved.city : '';
}

// ── Timeout helper ───────────────────────────────────────────────────────────
function withTimeout(promise, ms, label = '') {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(Object.assign(new Error(`timeout:${label}`), { isTimeout: true })),
        ms
      )
    ),
  ]);
}

// ── Store index cache (module-level, reused across requests) ─────────────────
// Prefers full stores/ node (~141 KB) for storeName + address + coordinates.
// Falls back to lightweight storeCoords/{key}={lat,lng,city} (~28 KB) if
// stores/ is unavailable or empty — preserves radius filtering in that case.
let _storeCache    = null;
let _storeCacheExp = 0;
// Test-only export — resets module-level cache between test runs.
// Has no effect in production; Vercel only invokes the default export handler.
export function _resetStoreCache() { _storeCache = null; _storeCacheExp = 0; }

// Test-only Search LKG injection.
// Production never calls this, so no persistent LKG reads/writes occur yet.
let _searchLkgTestConfig = null;

export function _setSearchLkgRepositoryForTests(
  repository = null,
  ttlMs = null
) {
  if (repository === null) {
    _searchLkgTestConfig = null;
    return;
  }

  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error('positive LKG ttlMs required for test injection');
  }

  _searchLkgTestConfig = {
    repository,
    ttlMs,
  };
}

async function getStoreIndex(dbUrl) {
  const now = Date.now();
  if (_storeCache && _storeCacheExp > now) return _storeCache;

  // Load both metadata sources and merge per store.
  // stores/ owns branch metadata.
  // storeCoords/ can recover coordinates when the stores/ record is stale
  // or lost its geocoded coordinates during a later sync.
  const [storesResult, coordsResult] = await Promise.allSettled([
    restGet(dbUrl, 'stores', READ_TIMEOUT_MS),
    restGet(dbUrl, 'storeCoords', READ_TIMEOUT_MS),
  ]);

  const storesData =
    storesResult.status === 'fulfilled' &&
    storesResult.value &&
    typeof storesResult.value === 'object'
      ? storesResult.value
      : {};

  const coordsData =
    coordsResult.status === 'fulfilled' &&
    coordsResult.value &&
    typeof coordsResult.value === 'object'
      ? coordsResult.value
      : {};

  const keys = new Set([
    ...Object.keys(storesData),
    ...Object.keys(coordsData),
  ]);

  const merged = {};

  for (const key of keys) {
    const store = storesData[key] || {};
    const coords = coordsData[key] || {};

    const storeLat = store.latitude ?? store.lat ?? null;
    const storeLng = store.longitude ?? store.lng ?? null;
    const coordsLat = coords.lat ?? coords.latitude ?? null;
    const coordsLng = coords.lng ?? coords.longitude ?? null;

    const storeHasCoords =
      storeLat != null &&
      storeLng != null &&
      store.hasCoords !== false;

    const coordsHasCoords =
      coordsLat != null &&
      coordsLng != null;

    const useStoreCoords = storeHasCoords;
    const hasCoords = storeHasCoords || coordsHasCoords;

    merged[key] = {
      hasCoords,
      latitude: hasCoords
        ? (useStoreCoords ? storeLat : coordsLat)
        : null,
      longitude: hasCoords
        ? (useStoreCoords ? storeLng : coordsLng)
        : null,

      storeName: store.storeName || '',
      address: store.address || '',
      city: cityForApi(store, cityForApi(coords)),

      approximateLocation: useStoreCoords
        ? store.approximateLocation === true
        : coords.approximateLocation === true,

      geocodeConfidence: useStoreCoords
        ? (store.geocodeConfidence || null)
        : (coords.geocodeConfidence || null),

      coordinateResolutionSource: useStoreCoords
        ? (store.coordinateResolutionSource || null)
        : (coords.coordinateResolutionSource || null),

      geoSource: useStoreCoords
        ? (store.geoSource || store.geocodeProvider || null)
        : (coords.geoSource || coords.geocodeProvider || null),
    };
  }

  _storeCache = merged;
  _storeCacheExp = now + STORE_CACHE_MS;
  return _storeCache;
}

const isHebrew = s => /[֐-׿]/.test(s);

// Delegates to the canonical ingredient catalog + synonym layer.
const translate = q => translateIngredient(q);

// ── Relevance scoring (Hebrew-aware) ─────────────────────────────────────────
// Normalizes Hebrew/English product text so that "חלב 3%", "חלב 3 אחוז" and
// "תנובה חלב 3%" collapse to comparable token sets. Pure + deterministic so it
// can be unit-tested in isolation.
export function normalizeProductText(s) {
  if (!s) return '';
  let t = String(s).toLowerCase();
  // Hebrew final letters → standard forms
  t = t.replace(/ך/g, 'כ').replace(/ם/g, 'מ').replace(/ן/g, 'נ').replace(/ף/g, 'פ').replace(/ץ/g, 'צ');
  // Percent: "3 אחוז" / "3%" → "3"
  t = t.replace(/אחוז/g, '%').replace(/%/g, ' ');
  // Unit normalization → canonical tokens
  t = t.replace(/מ["'׳]?ל|ml|מיליליטר/g, ' ml ');
  t = t.replace(/ק["'׳]?ג|קילו(?:גרם)?|kg/g, ' kg ');
  t = t.replace(/ליטר|ל["'׳]/g, ' l ');
  t = t.replace(/גרם|ג["'׳]|gr?\b/g, ' g ');
  // Strip punctuation / quotes / apostrophes
  t = t.replace(/["'`׳״.,()\[\]/\\\-_+]/g, ' ');
  // Collapse whitespace
  return t.replace(/\s+/g, ' ').trim();
}

function _tokens(s) { return normalizeProductText(s).split(' ').filter(Boolean); }

// Score one product name against one query string (both pre-normalized inside).
// Returns 0–100. Head-noun (first token) match is weighted so that the product
// TYPE wins: "חלב תנובה" outranks "שוקולד חלב" for query "חלב".
function _scoreOne(query, name) {
  const qn = normalizeProductText(query);
  const nn = normalizeProductText(name);
  if (!qn || !nn) return 0;
  if (nn === qn) return 100;
  if (nn.startsWith(qn + ' ') || nn === qn) return 94;

  const qTok = qn.split(' ').filter(Boolean);
  const nTok = nn.split(' ').filter(Boolean);
  const nSet = new Set(nTok);
  const matched = qTok.filter(t => nSet.has(t)).length;
  const coverage = qTok.length ? matched / qTok.length : 0;

  let base;
  if (coverage >= 1)        base = 80;            // all query tokens present
  else if (coverage >= 0.5) base = 50 + coverage * 25;
  else if (nn.includes(qn)) base = 50;            // loose substring
  else                      base = coverage * 40; // weak

  // Head-noun bonus: query's first token IS the product's first token → it's
  // the main product type, not an incidental mention.
  if (qTok[0] && nTok[0] === qTok[0]) base += 10;
  // Starts-with the full query → strong
  if (nn.startsWith(qn)) base += 6;

  return Math.min(100, Math.round(base));
}

// Best score across Hebrew query, English query, and the product brand line.
export function scoreProductMatch(heQuery, enQuery, product, _debugOut) {
  const name  = product.name || '';
  const brand = product.brand || '';
  const nameScore = Math.max(
    _scoreOne(heQuery, name),
    enQuery && enQuery !== heQuery ? _scoreOne(enQuery, name) : 0
  );
  // Brand-only match (query is a brand like "תנובה") gives a moderate score.
  const brandScore = Math.max(
    _scoreOne(heQuery, brand),
    enQuery && enQuery !== heQuery ? _scoreOne(enQuery, brand) : 0
  );
  let score = Math.max(nameScore, brandScore * 0.6);
  if (product.isIsraeli) score += 6;   // modest tiebreaker, never dominant
  const final = Math.round(Math.min(100, score));
  if (_debugOut) {
    _debugOut.normalizedQuery = normalizeProductText(heQuery);
    _debugOut.normalizedName  = normalizeProductText(name);
    _debugOut.normalizedBrand = normalizeProductText(brand);
    _debugOut.nameScore  = nameScore;
    _debugOut.brandScore = brandScore;
    _debugOut.isIsraeli  = !!product.isIsraeli;
  }
  return final;
}

// ── Main handler ─────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  const t0 = Date.now();
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

  const {
    barcode, q, lat, lng, radiusKm, groupId, userId,
    includeApproximate, debug, debugScore,
  } = req.query || {};
  // PROD-AUTH-002 (BC-23E): personalized requests are never HTTP/CDN-cacheable.
  applyProtectedCachePolicy(req, res, { userId, groupId });
  const isDebug      = debug === '1' || debug === 'true';
  const isDebugScore = debugScore === '1' || debugScore === 'true';
  const wantApproximate =
    includeApproximate === true ||
    includeApproximate === 'true' ||
    includeApproximate === '1';
  const timings = { initMs: 0, priceReadMs: 0, storeReadMs: 0, totalMs: 0 };

  const userLat = parseFloat(lat  || '');
  const userLng = parseFloat(lng  || '');
  const radius  = parseFloat(radiusKm || '0');
  const hasLoc  = !isNaN(userLat) && !isNaN(userLng) && radius > 0;

  // ── MODE A: Direct barcode lookup ─────────────────────────────────────────
  if (barcode) {
    const clean = String(barcode).replace(/\D/g, '');
    if (!isValidBarcode(clean)) return res.status(400).json({ error: 'Invalid barcode' });

    const dbUrl = getDbUrl();
    if (!dbUrl) {
      timings.totalMs = Date.now() - t0;
      return res.status(503).json({
        barcode: clean, prices: [], source: 'none',
        error: 'Firebase not initialized (missing FIREBASE_DATABASE_URL)',
        ...(isDebug ? { timings } : {}),
      });
    }

    // PROD-AUTH-002: authorize protected scopes (userId / groupId) BEFORE any read.
    const access = await authorizeProtectedScopes(req, dbUrl, { userId, groupId });
    if (access.reject) return res.status(access.reject.status).json({ ...access.reject.body, barcode: clean });

    // Pre-warm admin token (measures cold-start OAuth2 fetch; ~0 ms on warm)
    const tInit = Date.now();
    await getAdminToken().catch(() => {});
    timings.initMs = Date.now() - tInit;

    // Build prices with hard total budget
    try {
      const result = await withTimeout(
        buildLayeredPrices(
          dbUrl, clean, access,
          hasLoc, userLat, userLng, radius,
          wantApproximate, timings
        ),
        BUILD_TIMEOUT_MS,
        'buildLayeredPrices'
      );
      timings.totalMs = Date.now() - t0;

      const { protectedStatus, ...publicResult } = result;
      const response = { version: '6.3.0', barcode: clean, ...publicResult,
        ...protectedStatusFields(access, [protectedStatus]) };
      if (isDebug) response.timings = timings;
      return res.status(200).json(response);

    } catch (e) {
      timings.totalMs = Date.now() - t0;
      const isTimeoutLike = e.isTimeout || e.name === 'TimeoutError' || e.name === 'AbortError';
      if (isTimeoutLike) {
        console.error(`[prices] build timeout ${timings.totalMs}ms barcode=${clean}`);
        return res.status(504).json({
          error: 'Firebase read timed out',
          message: 'Price lookup timed out — try again in a moment',
          barcode: clean,
          ...(isDebug ? { timings } : {}),
        });
      }
      console.error('[prices] barcode error:', e.message);
      return res.status(200).json({
        barcode: clean, prices: [], source: 'firebase_cache',
        isStale: true, lastUpdated: null,
        warning: 'Price data temporarily unavailable — please try again',
        error: 'price_lookup_failed',
        ...protectedStatusFields(access, [null]),
        ...(isDebug ? { timings } : {}),
      });
    }
  }

  // ── MODE B: Product name search ───────────────────────────────────────────
  if (!q || String(q).trim().length < 2)
    return res.status(400).json({ error: 'Provide ?barcode= or ?q=' });

  const query  = String(q).trim();
  const hebrew = isHebrew(query);
  const en     = hebrew ? (translate(query) || query) : query;
  const translated = hebrew && translate(query) !== null;
  if (hebrew && !translated) {
    // Structured log for unmapped query backlog — parse with: jq 'select(.event=="unmapped_query")'
    console.log(JSON.stringify({ event: 'unmapped_query', query, ts: new Date().toISOString() }));
  }
  console.log(`[prices v6.3] search: "${query}" → "${en}" translated=${translated}`);

  const dbUrl = getDbUrl();

  // PROD-AUTH-002: same protected-scope authorization as barcode mode, BEFORE any read.
  const access = await authorizeProtectedScopes(req, dbUrl, { userId, groupId });
  if (access.reject) return res.status(access.reject.status).json({ ...access.reject.body, query });

  // Persistent Search LKG runtime.
  //
  // Safety:
  // - test injection has priority;
  // - production runtime is constructed with the source-controlled hard gate;
  // - while SEARCH_LKG_PERSISTENCE_APPROVED=false, this creates no repository
  //   and performs no Search-LKG Firebase reads/writes.
  const persistentLkgRuntime = _searchLkgTestConfig
    ? null
    : createSearchLkgRuntime({
        dbUrl,
        tokenProvider: getAdminToken,
      });

  const activeSearchLkgConfig =
    _searchLkgTestConfig ||
    (persistentLkgRuntime?.enabled
      ? {
          repository: persistentLkgRuntime.repository,
          ttlMs: persistentLkgRuntime.ttlMs,
        }
      : null);

  try {
    const tInit = Date.now();
    // OFF search + token pre-warm in parallel
    const [offSearch] = await Promise.all([
      searchOFF(query, en),
      getAdminToken().catch(() => {}),
    ]);
    timings.initMs = Date.now() - tInit;

    const offProducts = offSearch.products;
    const offPartialFailure =
      offSearch.status === 'ok' &&
      offSearch.batches.some(batch => batch.error !== null);

    let searchProducts = offProducts;
    let lkgResolution = null;

    if (activeSearchLkgConfig) {
      const lkgKey = buildSearchLkgKey({
        normalizedQuery: normalizeProductText(query),
        normalizedTranslatedQuery: normalizeProductText(en),
      });

      lkgResolution = await resolveSearchWithLkg({
        repository: activeSearchLkgConfig.repository,
        key: lkgKey,
        current: {
          status: offSearch.status,
          partialFailure: offPartialFailure,
          products: offProducts,
        },
        ttlMs: activeSearchLkgConfig.ttlMs,
      });

      searchProducts = lkgResolution.products;
    }

    if (offSearch.status === 'REMOTE_FAILURE') {
      console.warn(JSON.stringify({
        event: 'off_remote_failure',
        query,
        englishQuery: en,
        errors: offSearch.batches
          .filter(batch => batch.error !== null)
          .map(batch => ({
            strategy: batch.strategy,
            error: batch.error,
          })),
        ts: new Date().toISOString(),
      }));
    }

    // Load store index once for radius filtering (search mode)
    let storeIndex = {};
    if (hasLoc && dbUrl) {
      try {
        const tStore = Date.now();
        storeIndex = await getStoreIndex(dbUrl);
        timings.storeReadMs = Date.now() - tStore;
      } catch (_) {}
    }

    const layerStatuses = [];
    const enriched = await Promise.all(searchProducts.map(async p => {
      if (!p.barcode || !isValidBarcode(p.barcode) || !dbUrl)
        return { ...p, prices: [], source: 'none' };
      const layered = await buildLayeredPrices(
        dbUrl, p.barcode, access,
        hasLoc, userLat, userLng, radius,
        wantApproximate, {},
        storeIndex
      ).catch(() => ({ prices: [], source: 'none', communityWarning: null, protectedStatus: null }));
      const { protectedStatus, ...publicLayered } = layered;
      layerStatuses.push(protectedStatus);
      return { ...p, ...publicLayered };
    }));

    // Relevance score per product (deterministic, Hebrew-aware)
    for (const p of enriched) {
      const dbg = isDebugScore ? {} : undefined;
      p._score = scoreProductMatch(query, en, p, dbg);
      if (isDebugScore) p._debug = dbg;
    }

    // Rank: relevance first, then availability (has prices), then source quality.
    // This ensures "חלב תנובה" beats "שוקולד חלב"/"Kinder Chocolate" for query "חלב".
    const ORDER = { official: 0, override: 0, proxy: 1, manual: 2, none: 3 };
    enriched.sort((a, b) =>
      (b._score - a._score) ||
      ((b.prices?.length ? 1 : 0) - (a.prices?.length ? 1 : 0)) ||
      ((ORDER[a.source] ?? 3) - (ORDER[b.source] ?? 3)) ||
      ((b.prices?.length || 0) - (a.prices?.length || 0))
    );

    // Drop weak matches. Fallback ladder:
    //   1. strong (score ≥ 50) — preferred
    //   2. MIN_FALLBACK_SCORE threshold — blocks isIsraeli-only and weak partial-English matches
    //   3. everything — last resort so we never return empty
    const MIN_FALLBACK_SCORE = 10;
    const strong = enriched.filter(p => p._score >= 50);
    const hasAny = enriched.filter(p => p._score >  MIN_FALLBACK_SCORE);
    const ranked = strong.length >= 3 ? strong
                 : hasAny.length  >= 3 ? hasAny
                 : enriched;

    if (isDebugScore) {
      console.log(`[search-audit] query="${query}" en="${en}" ` +
        `candidates=${enriched.length} strong=${strong.length} fallback=${hasAny.length}\n` +
        enriched.slice(0, 50).map((p, i) =>
          `${i + 1}. ${p.name} score=${p._score} israeli=${!!p.isIsraeli} src=${p.source}`
        ).join('\n')
      );
    }

    let syncStatus = null;
    if (dbUrl) {
      try {
        const data = await restGet(dbUrl, 'syncSummary', 3_000);
        if (data !== null) syncStatus = data;
      } catch (_) {}
    }

    timings.totalMs = Date.now() - t0;
    const results = ranked.slice(0, 20);
    if (results.length === 0) {
      console.log(JSON.stringify({ event: 'zero_results', query, englishQuery: en, translated, ts: new Date().toISOString() }));
    }
    if (!isDebugScore) results.forEach(p => { delete p._score; delete p._debug; });
    const response = {
      version: '6.3.2', query, englishQuery: en,
      results, total: ranked.length,
      syncStatus,
      offStatus: offSearch.status,
      offPartialFailure,
      ...protectedStatusFields(access, layerStatuses),
      ...(lkgResolution ? {
        lkgSource: lkgResolution.source,
        lkgDegraded: lkgResolution.degraded,
        lkgRepositoryReadStatus: lkgResolution.repositoryReadStatus,
        lkgMutationStatus: lkgResolution.mutationStatus,
      } : {}),
    };
    if (isDebug) response.timings = timings;
    return res.status(200).json(response);

  } catch (e) {
    console.error('[prices] search error:', e.message);
    timings.totalMs = Date.now() - t0;
    return res.status(200).json({
      version: '6.3.0', query, results: [], error: 'search_failed',
      ...protectedStatusFields(access, [null]),
      ...(isDebug ? { timings } : {}),
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// buildLayeredPrices — core priority logic
// Returns { prices, source, isStale?, lastUpdated?, warning?, communityWarning }
//
// All Firebase reads go via restGet() (HTTP REST) — no Admin SDK WebSocket.
//
// Read strategy (sequential, not parallel):
//   1. Official + user-override in parallel (always needed)
//   2. If official found → read reports (for warnings), return
//   3. If no official → proxy + manual in parallel, return
//
// storeIndex: pass pre-loaded stores (search mode) or undefined to lazy-load (barcode mode)
// ─────────────────────────────────────────────────────────────────────────────
async function buildLayeredPrices(
  dbUrl, barcode, access,
  hasLoc, lat, lng, radius,
  wantApproximate = false,
  timings = {},           // filled by barcode-mode caller
  storeIndex = undefined  // undefined = lazy-load if hasLoc; object = already loaded
) {
  // PROD-AUTH-002: protected layers are read ONLY for scopes that
  // authorizeProtectedScopes() authorized, via restGetPrivileged() (never an
  // unauthenticated fallback). Each layer's outcome is reported, never hidden.
  const scope = access?.scope  || {};
  const ps = {
    overrides: access?.status?.overrides || 'not_requested',
    manual:    access?.status?.manual    || 'not_requested',
  };
  if (!dbUrl) return { prices: [], source: 'none', communityWarning: null, protectedStatus: ps };

  // ── Phase 1: Official + user-override (parallel, always needed) ──────────
  const tPrice = Date.now();
  const [officialData, overrideData] = await Promise.all([
    restGet(dbUrl, `prices/${barcode}`, READ_TIMEOUT_MS),
    (ps.overrides === 'authorized' && scope.overrideUid)
      ? restGetPrivileged(dbUrl, ['userPriceOverrides', scope.overrideUid, barcode], READ_TIMEOUT_MS)
          .then(v => { ps.overrides = 'ok'; return v; })
          .catch(() => { ps.overrides = 'unavailable'; return null; })
      : Promise.resolve(null),
  ]);
  timings.priceReadMs = Date.now() - tPrice;

  const overrides = (overrideData && typeof overrideData === 'object') ? overrideData : {};

  // ── Process official prices ──────────────────────────────────────────────
  let official = [];
  if (officialData && typeof officialData === 'object') {
    official = Object.entries(officialData)
      .filter(([, p]) => p?.price > 0)
      .map(([key, p]) => ({
        ...p, _key: key, source: 'official',
        displayPrice:  overrides[key]?.overridePrice ?? p.price,
        override:      publicOverride(overrides[key]),
        sourceDisplay: overrides[key] ? 'user_override' : 'official',
      }));

    // Enrich every official row with branch metadata from stores/ (or storeCoords fallback).
    // Runs regardless of whether a radius is provided — fixes blank storeName/address/city
    // for all price cards, not only the nearby view.
    if (official.length > 0) {
      let idx = storeIndex;
      if (idx === undefined) {
        const tStore = Date.now();
        try {
          idx = await getStoreIndex(dbUrl);
        } catch (_) {
          idx = {};
        }
        timings.storeReadMs = Date.now() - tStore;
      }

      // Fill missing metadata while normalizing historical numeric city values.
      // Human-readable price-row metadata is preserved. A legacy numeric city
      // may be replaced by canonical store metadata or resolved locally.
      for (const p of official) {
        const store = idx[p._key] ?? idx[`${p.chainId || ''}_${p.storeId || ''}`];

        if (store) {
          if (!p.storeName) p.storeName = store.storeName || '';
          if (!p.address)   p.address   = store.address   || '';
        }

        p.city = cityForApi(p, store?.city || '');
      }

      // Radius filter — uses the same already-loaded index.
      // Continues to own distanceKm calculation and lat/lng enrichment.
      if (hasLoc) {
        official = filterByRadius(
          official, lat, lng, radius, idx, wantApproximate
        );
      }
    }

    // FS-OPS-005-A: freshness is decided per price; old prices never rank above current ones.
    official = rankPrices(official).map(withFreshness);
  }

  // ── Return official result ───────────────────────────────────────────────
  if (official.length > 0) {
    // D5: public sanitized reports only; reader-side allowlist (no identity can pass).
    // A failed read is reported as communityStatus:'unavailable' — never as "no reports".
    let reportsData = null, communityStatus = 'ok';
    if (isReportBarcode(barcode)) {
      try {
        reportsData = await restGet(dbUrl, `${REPORTS_PUBLIC_ROOT}/${barcode}`, 3_000);
      } catch (_) { communityStatus = 'unavailable'; }
    }

    const communityWarning = buildCommunityWarning(sanitizePublicReports(reportsData), official);
    const latestSync  = Math.max(0, ...official.map(p => priceTime(p) || 0));
    const staleCount  = official.filter(p => p.isStale).length;
    const isStale     = staleCount === official.length;   // true only when nothing is current
    const lastUpdated = latestSync ? new Date(latestSync).toISOString() : null;

    if (ps.manual === 'authorized') ps.manual = 'not_needed';   // official wins; manual layer not consulted
    return {
      prices:    official.slice(0, MAX_PRICES),
      source:    'firebase_cache',
      isStale,
      hasStalePrices: staleCount > 0,
      staleCount,
      lastUpdated,
      warning:   isStale ? 'Prices may be outdated — sync pending' : null,
      communityWarning,
      communityStatus,
      protectedStatus: ps,
    };
  }

  // ── Phase 2: No official — try proxy + manual in parallel ────────────────
  const [proxyData, manualData] = await Promise.all([
    restGet(dbUrl, `proxyCache/${barcode}`, READ_TIMEOUT_MS).catch(() => null),
    (ps.manual === 'authorized' && scope.manualGroupId)
      ? restGetPrivileged(dbUrl, ['manualPrices', scope.manualGroupId, barcode], READ_TIMEOUT_MS)
          .then(v => { ps.manual = 'ok'; return v; })
          .catch(() => { ps.manual = 'unavailable'; return null; })
      : Promise.resolve(null),
  ]);

  const now = Date.now();

  // C. Proxy cache (TTL 1 hour)
  let proxy = [];
  if (proxyData && typeof proxyData === 'object') {
    proxy = Object.values(proxyData)
      .filter(p => p?.price > 0 && (now - (p.fetchedAt || 0)) < 3_600_000)
      .map(p => ({
        ...p,
        source: 'proxy',
        displayPrice: p.price,
        city: cityForApi(p),
      })).map(withFreshness);
    if (hasLoc) {
      const idx = storeIndex ?? {};
      proxy = filterByRadius(
        proxy, lat, lng, radius, idx, wantApproximate
      );
    }
    proxy.sort((a, b) => a.displayPrice - b.displayPrice);
  }

  if (proxy.length > 0) {
    if (ps.manual === 'ok') ps.manual = 'not_needed';
    return { prices: proxy.slice(0, MAX_PRICES), source: 'proxy', communityWarning: null, protectedStatus: ps };
  }

  // D. Manual family prices (groupId scoped)
  let manual = [];
  if (manualData && typeof manualData === 'object') {
    const seen = new Set();
    manual = Object.values(manualData)
      .filter(p => p?.price > 0)
      .map(p => ({
        ...publicManualRow(p),
        source: 'manual',
        displayPrice: p.price,
        city: cityForApi(p),
      })).map(withFreshness)
      .sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0))
      .filter(p => {
        const k = p.chainName || p.storeName || '';
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });

    // Manual family prices currently do not carry a canonical store key or
    // verified coordinates. In radius mode they must satisfy the same
    // measurable-location contract as official/proxy rows; otherwise they are
    // excluded rather than guessed into the requested radius.
    if (hasLoc) {
      manual = filterByRadius(
        manual, lat, lng, radius, storeIndex ?? {}, wantApproximate
      );
    }
  }

  if (manual.length > 0) {
    return { prices: manual.slice(0, MAX_PRICES), source: 'manual', communityWarning: null, protectedStatus: ps };
  }

  return { prices: [], source: 'none', communityWarning: null, protectedStatus: ps };
}

// FS-OPS-005-A: 'fresh' | 'stale' | 'unknown' (no usable time) | 'user' (personal or family price).
function withFreshness(p) {
  return { ...p, freshness: priceFreshness(p), isStale: isOldPrice(p) };
}

// ── PROD-AUTH-002: protected-field allowlists ─────────────────────────────────
// Overrides: the client only needs to know an override applied (its price is
// already reflected in displayPrice). Personal notes (`reason`) are not returned.
function publicOverride(o) {
  if (!o || typeof o !== 'object') return null;
  return { overridePrice: o.overridePrice ?? null, updatedAt: o.updatedAt ?? null };
}

// Manual family rows: store/price/display fields only. Never echo internal
// identity metadata (submittedByUserId, userId, submittedBy, groupId), avatars
// or free-text notes. submittedByDisplayName is returned to verified members only
// (the caller passed the membership check) and is what the existing UI badge shows.
const MANUAL_PUBLIC_FIELDS = [
  'barcode', 'name', 'price', 'chainId', 'chainName', 'storeId', 'storeName',
  'address', 'city', 'unit', 'quantity', 'submittedAt', 'submittedByDisplayName',
  'approximateLocation',
];
function publicManualRow(p) {
  const out = {};
  for (const k of MANUAL_PUBLIC_FIELDS) if (p[k] !== undefined) out[k] = p[k];
  return out;
}

// Response fields describing protected layers. Emitted only when a protected
// scope was requested. `protectedComplete:false` means personal/family layers
// could not be served, so the result must not be treated as complete.
//   per layer: 'ok' | 'not_needed' | 'unavailable' | 'public_only' | 'not_requested'
//   'public_only' = legacy request without an Authorization header: the protected
//   scope was discarded and only public data was served (never complete).
const STATUS_RANK = { unavailable: 3, ok: 1, not_needed: 1, authorized: 1, not_requested: 0 };
function worstStatus(list, requested) {
  if (requested === 'not_requested') return 'not_requested';
  if (requested === 'unavailable')   return 'unavailable';
  if (requested === 'public_only')   return 'public_only';
  let worst = null;
  for (const s of list) {
    if (s == null) return 'unavailable';
    if (worst === null || (STATUS_RANK[s] ?? 3) > (STATUS_RANK[worst] ?? 3)) worst = s;
  }
  if (worst === null || worst === 'authorized') return 'ok';
  return worst;
}
function protectedStatusFields(access, layerStatuses) {
  const req = access?.status || {};
  if ((req.overrides || 'not_requested') === 'not_requested' &&
      (req.manual    || 'not_requested') === 'not_requested') return {};
  const list = Array.isArray(layerStatuses) ? layerStatuses : [];
  const overrides = worstStatus(list.map(s => (s == null ? null : s.overrides)), req.overrides || 'not_requested');
  const manual    = worstStatus(list.map(s => (s == null ? null : s.manual)),    req.manual    || 'not_requested');
  return {
    protectedStatus:   { overrides, manual },
    protectedComplete: ![overrides, manual].some(s => s === 'unavailable' || s === 'public_only'),
  };
}

// ── Filter prices to stores within radius ────────────────────────────────────
function filterByRadius(
  prices, lat, lng, radius, storeIndex, wantApproximate = false
) {
  return prices.filter(p => {
    const key   = p._key || `${p.chainId || ''}_${p.storeId || ''}`;
    const store = storeIndex[key];

    // Keep the API contract safe even when radius filtering receives legacy
    // rows directly (for example proxy rows).
    p.city = cityForApi(p, store?.city || '');

    // Radius results must always have coordinates that can actually be measured.
    // Unknown-location stores cannot be proven to be inside the requested radius.
    if (!store?.hasCoords ||
        store.latitude == null ||
        store.longitude == null) {
      return false;
    }

    const approximate =
      store.approximateLocation === true ||
      p.approximateLocation === true;

    if (!wantApproximate && approximate) return false;

    const dist = haversine(lat, lng, store.latitude, store.longitude);

    if (dist <= radius) {
      p.distanceKm = Math.round(dist * 10) / 10;
      p.latitude   = store.latitude;
      p.longitude  = store.longitude;
      p.address    = p.address || store.address || '';
      p.approximateLocation = approximate;

      if (store.geocodeConfidence) {
        p.geocodeConfidence = store.geocodeConfidence;
      }

      if (store.coordinateResolutionSource) {
        p.coordinateResolutionSource = store.coordinateResolutionSource;
      }

      if (store.geoSource) {
        p.geoSource = store.geoSource;
      }

      return true;
    }

    return false;
  });
}

// ── Build community warning from price reports ────────────────────────────────
function buildCommunityWarning(reports, officialPrices) {
  // D5: input is sanitizePublicReports() output — { chainKey: { id: {reportedPrice, reportedAt} } }.
  // Same semantics as before (30 days, ≥2 reports, official row required), shared with the client.
  const warnings = buildCommunityWarnings(reports, officialPrices, { requireOfficial: true }).map(w => ({
    ...w,
    message: `${w.reportCount} משתמשים דיווחו מחיר שונה: ₪${w.reportedMin.toFixed(2)}${w.reportedMin !== w.reportedMax ? `–₪${w.reportedMax.toFixed(2)}` : ''}`,
  }));
  return warnings.length > 0 ? warnings : null;
}

// ── Open Food Facts search — shared structured transport ──────────────────────
async function searchOFF(hebrewQuery, englishQuery) {
  const off = await searchOpenFoodFacts({
    q: hebrewQuery,
    translatedQ: englishQuery,
    pageSize: 10,
  });

  const seen = new Set();
  const products = [];

  for (const batch of off.batches) {
    for (const p of batch.products) {
      const code = p.code || '';

      if (code && seen.has(code)) continue;
      if (code) seen.add(code);

      const name = p.product_name_he || p.product_name || '';
      if (!name) continue;

      const isIsraeli = (p.countries_tags || [])
        .some(country => country.includes('israel'));

      products.push({
        name,
        brand: p.brands || '',
        size: p.quantity || '',
        image: p.image_small_url || '',
        barcode: code,
        isIsraeli,
        prices: [],
        source: 'none',
      });
    }
  }

  products.sort(
    (a, b) =>
      (b.isIsraeli ? 1 : 0) -
      (a.isIsraeli ? 1 : 0)
  );

  return {
    status: off.status,
    batches: off.batches,
    products: products.slice(0, 12),
  };
}
