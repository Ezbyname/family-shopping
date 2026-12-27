// sw.js — Family Shopping PWA Service Worker v3
// Strategy: Network-first for API/Firebase, Cache-first for app shell

const CACHE_VERSION = 'fsl-v56';

const APP_SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/appinline.js',
  '/sw-killer.js',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/splash.png',
  '/js/product-taxonomy.js',
  '/js/pd-location.js',
  '/js/api-auth.js',
  '/js/price-reports.js',
  '/js/price-freshness.js',
  '/js/group-invites.js',
  '/js/firebase-env.js',
  '/js/offline-queue.js',
  '/js/account-recovery.js',
  '/js/strings-recovery.js',
  '/js/recovery-ui.js',
  '/js/bp-search.js',
  '/js/store-ui.js',
  '/js/bp-intent.js',
  '/js/bp-results.js',
  '/js/bp-translation.js',
  '/js/bp-strict.js',
  '/js/nearby-state.js',
];

// Patterns that should NEVER be served from cache
const NETWORK_ONLY_PATTERNS = [
  /firebase\.googleapis\.com/,
  /firebaseio\.com/,
  /googleapis\.com/,
  /\/api\//,
  /openfoodfacts\.org/,
];

// ── Install: pre-cache app shell ──────────────────────────────────────────────
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

// ── Activate: clean up old caches ─────────────────────────────────────────────
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => key !== CACHE_VERSION)
          .map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

// ── [DIAG] Message handler — replies with cache version for runtime proof ────
self.addEventListener('message', event => {
  if (event.data?.type === 'GET_CACHE_VERSION') {
    event.source?.postMessage({ type: 'CACHE_VERSION_REPLY', version: CACHE_VERSION });
  }
});

// ── Fetch: tiered strategy ────────────────────────────────────────────────────
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = request.url;

  // Skip non-GET and network-only patterns
  if (request.method !== 'GET') return;
  if (NETWORK_ONLY_PATTERNS.some(p => p.test(url))) return;

  // Navigation requests (HTML): network-first, fall back to cached /index.html
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(res => {
          // Cache a fresh copy of the app shell on successful navigation
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_VERSION).then(c => c.put(request, clone));
          }
          return res;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Static assets: cache-first
  event.respondWith(
    caches.match(request).then(cached => {
      if (cached) return cached;
      return fetch(request).then(res => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_VERSION).then(c => c.put(request, clone));
        }
        return res;
      }).catch(() => cached); // if fetch fails and not cached, let it fail naturally
    })
  );
});
