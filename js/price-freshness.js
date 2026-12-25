// js/price-freshness.js — one definition of "is this price current?" for the app and the API
// (FS-OPS-005-A). Pure functions, no DOM and no network.
//
// The decision is made for EACH price from its own time, never from another price's time:
//   fresh    synced at most 36 h ago
//   stale    synced more than 36 h ago
//   unknown  the time is missing, invalid or in the future: never treated as current
//   user     a personal correction, or a family price entered in the last 36 h: entered by people,
//            not an official price. It never makes a price or a basket "verified".
// A family price is judged by the time it was entered; an older one is stale like any other.

export const STALE_MS = 36 * 3_600_000;
const FUTURE_TOLERANCE_MS = 10 * 60_000;   // small clock differences only

/** @returns {number|null} milliseconds, or null when the value is not a usable past time. */
export function parsePriceTime(value, now = Date.now()) {
  let ms = null;
  if (typeof value === 'number') ms = value;
  else if (typeof value === 'string' && value.trim()) ms = /^\d+$/.test(value.trim()) ? Number(value) : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 && ms <= now + FUTURE_TOLERANCE_MS ? ms : null;
}

const isCorrection = p => p?.source === 'user_override' || p?.sourceDisplay === 'user_override' || !!p?.override;

const isFamilyPrice = p => p?.source === 'manual' && !isCorrection(p);

/** Time of this price: sync time, live (proxy) fetch time, or the time a family price was entered. */
export function priceTime(p, now = Date.now()) {
  if (isFamilyPrice(p)) return parsePriceTime(p.submittedAt ?? p.syncedAt, now);
  return parsePriceTime(p?.syncedAt ?? (p?.source === 'proxy' ? p?.fetchedAt : null), now);
}

/** @returns {'fresh'|'stale'|'unknown'|'user'} */
export function priceFreshness(p, now = Date.now()) {
  if (isCorrection(p)) return 'user';
  const ms = priceTime(p, now);
  if (ms === null) return 'unknown';
  return now - ms > STALE_MS ? 'stale' : isFamilyPrice(p) ? 'user' : 'fresh';
}

/** True for prices that need an "old price" warning. */
export function isOldPrice(p, now = Date.now()) {
  const f = priceFreshness(p, now);
  return f === 'stale' || f === 'unknown';
}

export const priceValue = p => Number(p?.displayPrice ?? p?.price) || Infinity;

/** Sort order: current prices first, old prices last; inside each part cheapest, then nearest, then store key. */
export function comparePrices(a, b, now = Date.now()) {
  const oa = isOldPrice(a, now), ob = isOldPrice(b, now);
  if (oa !== ob) return oa ? 1 : -1;
  const pa = priceValue(a), pb = priceValue(b);
  if (pa !== pb) return pa < pb ? -1 : 1;
  const da = a?.distanceKm ?? Infinity, db = b?.distanceKm ?? Infinity;
  if (da !== db) return da < db ? -1 : 1;
  const ka = `${a?.chainId || ''}_${a?.storeId || ''}`, kb = `${b?.chainId || ''}_${b?.storeId || ''}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/** A sorted copy (see comparePrices). */
export function rankPrices(rows, now = Date.now()) {
  return [...(Array.isArray(rows) ? rows : [])].sort((a, b) => comparePrices(a, b, now));
}

/**
 * What may be claimed about a list of prices. min, max and best use current prices only,
 * so an old price can never be "the cheapest" or create a saving.
 */
export function summarizePrices(rows, now = Date.now()) {
  const ranked = rankPrices(rows, now), current = ranked.filter(p => !isOldPrice(p, now) && priceValue(p) < Infinity);
  return { best: current[0] || null, min: current.length ? priceValue(current[0]) : null,
    max: current.length ? Math.max(...current.map(priceValue)) : null, currentCount: current.length, oldCount: ranked.length - current.length };
}

/** Hebrew warning for an old price with its real date; '' for a current one. */
export function oldPriceLabel(p, now = Date.now()) {
  const f = priceFreshness(p, now);
  const family = isFamilyPrice(p);
  if (f === 'unknown') return family ? 'מחיר משפחתי · מועד ההזנה לא ידוע' : 'מחיר לא מאומת · מועד העדכון לא ידוע';
  if (f !== 'stale') return '';
  const d = new Date(priceTime(p, now));
  return `${family ? 'מחיר משפחתי ישן · הוזן' : 'מחיר ישן · עודכן'} ב-${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear()}`;
}
