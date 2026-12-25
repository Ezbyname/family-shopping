// api/_openfoodfacts.js
//
// Shared server-side Open Food Facts transport + result classification.
// No HTTP handler logic and no application-specific ranking/filtering.

const OFF_BASE = 'https://world.openfoodfacts.org/cgi/search.pl';
const OFF_FIELDS =
  'product_name,product_name_he,product_name_ar,brands,quantity,image_small_url,code,countries_tags,categories_tags';
const OFF_IL =
  '&tagtype_0=countries&tag_contains_0=contains&tag_0=israel';

const OFF_UA = 'FamilyShoppingIL/7.0';
const OFF_TIMEOUT_MS = 7_500;

// Two bounded retries, only for upstream HTTP 5xx responses: one retry still left about a
// quarter of the searches without an answer (measured 2026-12-25), a second one almost none.
//
// We intentionally do NOT retry:
// - 4xx: request/client condition, not expected to recover immediately
// - timeout: retrying can push the sequential OFF search too close to the
//   serverless execution budget
// - parse/network errors: preserve existing bounded failure semantics
//
// The short delay gives transient OFF failures a chance to recover without
// introducing an unbounded retry loop or request burst.
const OFF_5XX_RETRY_COUNT = 2;
const OFF_5XX_RETRY_DELAY_MS = 500;

// Limits for one whole search, whatever the catalog does: at most 5 requests + 4 retries, and an
// answer before the app gives up (26 s) or the function is stopped (30 s).
const OFF_SEARCH_RETRIES = 4;
const OFF_SEARCH_BUDGET_MS = 20_000;

export const OFF_ERR = {
  HTTP_4XX: 'off_http_4xx',
  HTTP_5XX: 'off_http_5xx',
  TIMEOUT: 'off_timeout',
  PARSE: 'off_parse',
  NETWORK: 'off_network',
};

export function buildOffUrl(q, pageSize, ilFilter) {
  const enc = encodeURIComponent(q);
  const filter = ilFilter ? OFF_IL : '';

  return (
    `${OFF_BASE}?search_terms=${enc}` +
    `&search_simple=1` +
    `&action=process` +
    `&json=1` +
    `&page_size=${pageSize}` +
    `&fields=${OFF_FIELDS}` +
    filter
  );
}

export async function fetchOffBatch(strategy, url, budget = { retries: OFF_5XX_RETRY_COUNT, deadline: Infinity }) {
  for (
    let attempt = 0;
    attempt <= OFF_5XX_RETRY_COUNT;
    attempt++
  ) {
    const timeLeft = budget.deadline - Date.now();
    if (timeLeft <= 0) return { strategy, products: [], error: attempt ? OFF_ERR.HTTP_5XX : OFF_ERR.TIMEOUT };
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': OFF_UA,
        },
        signal: AbortSignal.timeout(Math.min(OFF_TIMEOUT_MS, timeLeft)),
      });

      if (!response.ok) {
        const is5xx = response.status >= 500;

        if (
          is5xx &&
          attempt < OFF_5XX_RETRY_COUNT &&
          budget.retries > 0
        ) {
          budget.retries--;
          await new Promise(resolve =>
            setTimeout(resolve, OFF_5XX_RETRY_DELAY_MS)
          );
          continue;
        }

        return {
          strategy,
          products: [],
          error: is5xx
            ? OFF_ERR.HTTP_5XX
            : OFF_ERR.HTTP_4XX,
        };
      }

      let data;

      try {
        data = await response.json();
      } catch (_) {
        return {
          strategy,
          products: [],
          error: OFF_ERR.PARSE,
        };
      }

      if (!data || !Array.isArray(data.products)) {
        return {
          strategy,
          products: [],
          error: OFF_ERR.PARSE,
        };
      }

      return {
        strategy,
        products: data.products,
        error: null,
      };
    } catch (error) {
      const isTimeout =
        error?.name === 'TimeoutError' ||
        error?.name === 'AbortError';

      return {
        strategy,
        products: [],
        error: isTimeout
          ? OFF_ERR.TIMEOUT
          : OFF_ERR.NETWORK,
      };
    }
  }

  // Defensive fallback. The loop always returns before reaching here.
  return {
    strategy,
    products: [],
    error: OFF_ERR.HTTP_5XX,
  };
}

// The catalog matches words exactly, and the same Hebrew name is stored as צ'יטוס, צ׳יטוס or
// ציטוס. Returns the other spellings of a query with an apostrophe after a Hebrew letter.
export function hebrewSpellings(q) {
  const mark = /([א-ת])['’׳]/g;
  return [...new Set([q.replace(mark, '$1'), q.replace(mark, '$1׳')])].filter(s => s !== q && s.trim());
}

export function classifyOffBatches(batches) {
  const totalProducts = batches.reduce(
    (count, batch) => count + batch.products.length,
    0
  );

  const anyFailure = batches.some(
    batch => batch.error !== null
  );

  if (totalProducts > 0) {
    return 'ok';
  }

  if (!anyFailure) {
    return 'SUCCESS_WITH_ZERO_RESULTS';
  }

  return 'REMOTE_FAILURE';
}

export async function searchOpenFoodFacts({
  q,
  translatedQ = q,
  pageSize = 20,
  budgetMs = OFF_SEARCH_BUDGET_MS,
}) {
  const budget = { retries: OFF_SEARCH_RETRIES, deadline: Date.now() + budgetMs };
  const strategyDefs = [
    {
      strategy: 'original_il',
      url: buildOffUrl(q, pageSize, true),
    },

    ...(translatedQ !== q
      ? [
          {
            strategy: 'translated_il',
            url: buildOffUrl(translatedQ, 15, true),
          },
        ]
      : []),

    {
      strategy: 'translated_broad',
      url: buildOffUrl(translatedQ, 20, false),
    },
  ];

  // Sequential intentionally:
  // preserves deterministic order and avoids OFF request bursts.
  const batches = [];

  for (const def of strategyDefs) {
    const batch = await fetchOffBatch(def.strategy, def.url, budget);
    batches.push(batch);

    // Nothing for the typed spelling: ask for the other ones. Not after a timeout, to stay
    // inside the execution budget.
    if (def.strategy !== 'original_il' || batch.products.length || batch.error === OFF_ERR.TIMEOUT) continue;
    for (const spelling of hebrewSpellings(q)) {
      const other = await fetchOffBatch('spelling_il', buildOffUrl(spelling, pageSize, true), budget);
      batches.push(other);
      if (other.error === OFF_ERR.TIMEOUT) break;
    }
  }

  return {
    status: classifyOffBatches(batches),
    batches,
  };
}
