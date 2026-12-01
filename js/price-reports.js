// js/price-reports.js — community price reports: public data contract (PROD-AUTH-002 D5).
//
// Community reports are a WARNING SIGNAL only ("N reports saw a different price at
// this chain/store"), never a price. The warning needs, per report: the reported
// price, when it was reported, and the product + chain/store it belongs to.
// Nothing else is needed, so nothing else is published:
//
//   priceReportsPublic/v1/{barcode}/{chainKey}/{reportId}
//       → { reportedPrice: number, reportedAt: number (server ms epoch) }
//
//   barcode  — EAN-8 / UPC-A / EAN-13 / ITF-14 digits (same contract as prices/)
//   chainKey — `${chainId}_${storeId}` of the official price row the report is about
//   reportId — `r_<13-digit ms>_<8 [a-z0-9]>`: random, carries NO user identifier
//
// NOT stored anywhere: reporter uid, display name, group, free-text note, device
// data. The legacy node priceReports/ (which held those) is closed by the rules.
// Shared by the client (app.js), the API (api/_price-reports.js) and the D5
// migration utility (scripts/d5-migrate-price-reports.mjs).

export const REPORTS_PUBLIC_ROOT = 'priceReportsPublic/v1';
export const REPORT_WINDOW_MS    = 30 * 24 * 3600 * 1000;   // warnings use the last 30 days (unchanged)
export const REPORT_MIN_COUNT    = 2;                         // ≥2 recent reports per chain (unchanged)
export const REPORT_PRICE_MIN    = 0.01;                      // product price contract (api/_firebase isValidPrice)
export const REPORT_PRICE_MAX    = 10_000;                    // exclusive upper bound, as the app's isValidPrice

// Identifier contracts (mirrored 1:1 in firebase-rules.json).
export const BARCODE_RE   = /^(?:[0-9]{8}|[0-9]{12,14})$/;
// chainId: GS1 company prefix (13 digits today; ≤14 allowed). storeId: worker
// normalizeStoreId() keeps digits (leading zeros stripped) or the raw string;
// Firebase-key-safe subset, ≤20 chars.
export const CHAIN_KEY_RE = /^[0-9]{1,14}_[0-9A-Za-z-]{1,20}$/;
export const REPORT_ID_RE = /^r_[0-9]{13}_[a-z0-9]{8}$/;

export const isReportBarcode  = b => typeof b === 'string' && BARCODE_RE.test(b);
export const isReportChainKey = k => typeof k === 'string' && CHAIN_KEY_RE.test(k);
export const isReportId       = k => typeof k === 'string' && REPORT_ID_RE.test(k);
export const isReportPrice    = p => typeof p === 'number' && Number.isFinite(p) &&
                                     p >= REPORT_PRICE_MIN && p < REPORT_PRICE_MAX;

/** Random report id — no user-derived component. */
export function newReportId(now = Date.now(), rand = defaultRand) {
  const ms = String(Math.trunc(now)).padStart(13, '0').slice(-13);
  return `r_${ms}_${rand(8)}`;
}
function defaultRand(n) {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const buf = new Uint8Array(n);
  globalThis.crypto.getRandomValues(buf);
  return Array.from(buf, b => abc[b % abc.length]).join('');
}

/** Path of one public report, or null when any identifier is invalid. */
export function publicReportPath(barcode, chainKey, reportId) {
  if (!isReportBarcode(barcode) || !isReportChainKey(chainKey) || !isReportId(reportId)) return null;
  return `${REPORTS_PUBLIC_ROOT}/${barcode}/${chainKey}/${reportId}`;
}

/** The ONLY record shape a client writes. `timestamp` is the SDK server-timestamp sentinel. */
export function buildPublicReport(price, timestamp) {
  const n = Math.round(Number(price) * 100) / 100;
  if (!isReportPrice(n)) return null;
  return { reportedPrice: n, reportedAt: timestamp };
}

/**
 * Reader-side allowlist (defence in depth): from a priceReportsPublic/v1/{barcode}
 * subtree keep only valid chainKey → reportId → { reportedPrice, reportedAt }.
 * Anything else (unknown fields, bad ids, bad types) is dropped, so a malformed or
 * hostile record can neither leak extra data nor corrupt the warning calculation.
 */
export function sanitizePublicReports(tree) {
  const out = {};
  if (!tree || typeof tree !== 'object') return out;
  for (const [chainKey, reports] of Object.entries(tree)) {
    if (!isReportChainKey(chainKey) || !reports || typeof reports !== 'object') continue;
    for (const [rid, r] of Object.entries(reports)) {
      if (!isReportId(rid) && !/^m_[0-9a-f]{20}$/.test(rid)) continue;   // client ids + migrated ids
      if (!r || typeof r !== 'object' || !isReportPrice(r.reportedPrice)) continue;
      if (typeof r.reportedAt !== 'number' || !Number.isFinite(r.reportedAt) || r.reportedAt <= 0) continue;
      (out[chainKey] ||= {})[rid] = { reportedPrice: r.reportedPrice, reportedAt: r.reportedAt };
    }
  }
  return out;
}

/**
 * Community warnings — same semantics as before D5 (30-day window, ≥2 reports per
 * chainKey, min/max of valid reported prices, matched to an official row by
 * `${chainId}_${storeId}`). Input MUST be sanitizePublicReports() output.
 * `requireOfficial`: the API only warns for chains with an official row (unchanged);
 * the client always emitted the warning (unchanged).
 */
export function buildCommunityWarnings(reports, official, { now = Date.now(), requireOfficial = false } = {}) {
  const warnings = [];
  const since = now - REPORT_WINDOW_MS;
  for (const [chainKey, chainReports] of Object.entries(reports || {})) {
    const recent = Object.values(chainReports || {}).filter(r => r.reportedAt > since && r.reportedAt <= now + 5 * 60_000);
    if (recent.length < REPORT_MIN_COUNT) continue;
    const prices = recent.map(r => r.reportedPrice).filter(isReportPrice);
    if (!prices.length) continue;
    const minP = Math.min(...prices), maxP = Math.max(...prices);
    const off = (official || []).find(p => `${p.chainId || ''}_${p.storeId || ''}` === chainKey);
    if (requireOfficial && !off) continue;
    warnings.push({ chainKey, chainName: off?.chainName || '', officialPrice: off?.price,
                    reportCount: recent.length, reportedMin: minP, reportedMax: maxP });
  }
  return warnings;
}

// ── D5 migration transform (legacy priceReports → public v1) ──────────────────
// Pure and deterministic. Only reportedPrice + reportedAt + (barcode, chainKey) are
// carried over; identity, notes, store text, status and every other field are
// dropped. Output ids are a hash of the legacy location (not user-derived), so a
// re-run produces identical keys (idempotent upsert). Diagnostics are COUNTS and
// reason codes only — never values from the legacy records.
export const MIGRATION_REASONS = ['bad_barcode', 'bad_chain_key', 'not_object', 'bad_price', 'bad_timestamp',
                                  'future_timestamp', 'outside_window'];
export async function transformLegacyReports(legacy, { asOf, maxAgeMs = REPORT_WINDOW_MS, hash } = {}) {
  if (!Number.isFinite(asOf)) throw new Error('asOf (ms epoch) is required for a deterministic transform');
  if (typeof hash !== 'function') throw new Error('hash(text) → hex is required');
  const out = {};
  const stats = { barcodes: 0, inputRecords: 0, migrated: 0, rejected: Object.fromEntries(MIGRATION_REASONS.map(r => [r, 0])) };
  for (const [barcode, chains] of Object.entries(legacy && typeof legacy === 'object' ? legacy : {})) {
    stats.barcodes++;
    const chainEntries = chains && typeof chains === 'object' ? Object.entries(chains) : [];
    if (!isReportBarcode(barcode)) {
      for (const [, recs] of chainEntries) stats.inputRecords += countRecords(recs), stats.rejected.bad_barcode += countRecords(recs);
      continue;
    }
    for (const [chainKey, recs] of chainEntries) {
      const n = countRecords(recs);
      stats.inputRecords += n;
      if (!isReportChainKey(chainKey)) { stats.rejected.bad_chain_key += n; continue; }
      for (const [rid, r] of Object.entries(recs && typeof recs === 'object' ? recs : {})) {
        if (!r || typeof r !== 'object') { stats.rejected.not_object++; continue; }
        const price = typeof r.reportedPrice === 'number' ? Math.round(r.reportedPrice * 100) / 100 : NaN;
        if (!isReportPrice(price)) { stats.rejected.bad_price++; continue; }
        const at = typeof r.reportedAt === 'number' ? r.reportedAt
                 : typeof r.reportedAt === 'string' ? Date.parse(r.reportedAt) : NaN;
        if (!Number.isFinite(at) || at <= 0) { stats.rejected.bad_timestamp++; continue; }
        if (at > asOf + 5 * 60_000) { stats.rejected.future_timestamp++; continue; }
        if (at <= asOf - maxAgeMs) { stats.rejected.outside_window++; continue; }
        const id = 'm_' + (await hash(`${barcode}/${chainKey}/${rid}`)).slice(0, 20);
        ((out[barcode] ||= {})[chainKey] ||= {})[id] = { reportedPrice: price, reportedAt: at };
        stats.migrated++;
      }
    }
  }
  return { publicTree: out, stats };
}
function countRecords(recs) { return recs && typeof recs === 'object' ? Object.keys(recs).length : 0; }
