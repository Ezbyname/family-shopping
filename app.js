import { pdHasLoc as _pdHasLocFn, pdInitialMode, pdEffectiveRadius as pdEffR, pdCacheKey as pdCKFn, pdRowEligible, pdBuildRequestUrl, pdExtractRows, pdNameFallbackUrl, pdShouldUseFallback, pdFallbackRows, pdEmptyStateKind, pdGpsErrorKind } from './js/pd-location.js';
import { bpSelectName, bpConsumeBatches, bpFetchCorpus, bpIsIncompleteHebrewCorpus } from './js/bp-search.js';
import { fetchWithProtectedScope, stripProtectedParams, hasProtectedParams, sessionUid, bodyProtectedIncomplete, protectedCacheScope, protectedAccessDenied, invalidateProtectedScope,
         membershipKey, membershipState, membershipVerified, noteMembershipVerified, noteMembershipDenied,
         noteMembershipUnverified, membershipCheckpoint, manualStatusVerifiesMembership, classifyMembershipEvent } from './js/api-auth.js';
import { storeRowTitle, storeAddressLine, navDestination, branchNavTarget, googleMapsUrl, wazeUrl, NAV_ICON_GOOGLE, NAV_ICON_WAZE } from './js/store-ui.js';
import { bpSelectBroadCandidates, IL_BRAND_TOKENS } from './js/bp-intent.js';
import { bpDedupeProducts, bpPickerView, bpPage, RESULT_CAP, PICKER_INITIAL } from './js/bp-results.js';
import { bpTranslate } from './js/bp-translation.js';
import { bpSelectStrictCandidates } from './js/bp-strict.js';
import { NEARBY_MODE_KEY, restoreNearbyMode, persistNearbyMode } from './js/nearby-state.js';
import { REPORTS_PUBLIC_ROOT, isReportBarcode, isReportChainKey, newReportId, publicReportPath, buildPublicReport,
         sanitizePublicReports, buildCommunityWarnings as prBuildCommunityWarnings } from './js/price-reports.js';
import { comparePrices, isOldPrice, summarizePrices, oldPriceLabel } from './js/price-freshness.js';
import { INVITE_ROOT, INVITE_MSG, newInviteToken, inviteLink, parseInviteInput, inviteFromLocation, buildInviteRecord,
         inviteStatus, buildJoinUpdate, buildCreateUpdate, newGroupId } from './js/group-invites.js';
import { selectFirebaseConfig } from './js/firebase-env.js';
import { createOfflineQueue } from './js/offline-queue.js';
import { createRecoveryClient, dueReminder, replaceState, isCutOff, DAY } from './js/account-recovery.js';
import { recoveryText } from './js/strings-recovery.js';
import { createRecoveryUi } from './js/recovery-ui.js';
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getDatabase, ref, set, get, push, onValue, update, remove, serverTimestamp, goOffline, goOnline }
  from "https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js";
import { getAuth, signInAnonymously, signInWithCustomToken, signOut, onAuthStateChanged }
  from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";

// RG-07: Firebase project chosen from the EXACT host (js/firebase-env.js). Unknown host → fail closed.
const FB_ENV = selectFirebaseConfig(location.hostname);
if (!FB_ENV) {
  document.body.innerHTML = '<p dir="rtl" style="padding:24px;font:16px sans-serif">⚠️ סביבה לא מוכרת — האפליקציה לא הופעלה.</p>';
  throw new Error('[firebase-env] unknown or inconsistent host — Firebase not initialized');
}
const FB = FB_ENV.config;
const app = initializeApp(FB);
const db  = getDatabase(app);

// ── APP VERSION ────────────────────────────────────────────────────────────
// Single source of truth for the frontend build. BUMP on every shipped fix so
// "which build am I running?" is answerable from the UI (group/settings sheet).
const APP_VERSION = '3.2.11';   // 2026-12: account recovery (R1), offline prices bound to their owner

// ── DEPARTMENT GROUPING (Stage 4) ──────────────────────────────────────────
import { DEPARTMENTS, DEPT_OVERRIDES, DEPT_KEYWORDS, _normText, getItemDepartment } from './js/product-taxonomy.js';

// ── PRODUCE QTY HELPERS ───────────────────────────────────────────────────────
function isProduceItem(item) { return getItemDepartment(item).id === 'produce'; }
function getQtyMode(item) { return item.qtyMode === 'kg' ? 'kg' : 'unit'; }
function getQtyStep(item) { return getQtyMode(item) === 'kg' ? 0.5 : 1; }
function normalizeQtyForMode(mode) { return 1; } // always reset to 1 on mode switch
function formatQty(item) {
  const mode    = getQtyMode(item);
  const qty     = item.qty || 1;
  const qtyStr  = typeof qty !== 'number' ? '1' : qty % 1 === 0 ? String(qty) : qty.toFixed(1);
  if (mode === 'kg') return `${qtyStr} ק״ג`;
  if (isProduceItem(item)) return `${qtyStr} יח׳`;
  return qtyStr;
}

// ── DEPT MODE STATE — persisted in localStorage, never in Firebase ──────────
let deptMode = localStorage.getItem('fsl_dept_mode') === '1';

function setDeptMode(val) {
  deptMode = !!val;
  try { localStorage.setItem('fsl_dept_mode', deptMode ? '1' : '0'); } catch(_) {}
  renderList();
}
window.setDeptMode = setDeptMode;

// [DIAG] counter to track _renderDeptToggle call sequence
let _diagToggleCalls = 0;
function _renderDeptToggle() {
  const bar = document.getElementById('dept-mode-toggle');
  // [DIAG-BUG3] log every call: element existence, curTab, computed display
  _diagToggleCalls++;
  const computed = bar ? window.getComputedStyle(bar).display : 'N/A';
  console.log(`[diag-toggle #${_diagToggleCalls}] bar=${bar?'found':'MISSING'} curTab=${curTab} deptMode=${deptMode} computedDisplay=${computed} inlineDisplay=${bar?bar.style.display:'N/A'}`);
  if (!bar) return;
  const show = curTab === 'all';
  bar.style.display = show ? 'flex' : 'none';
  console.log(`[diag-toggle #${_diagToggleCalls}] → set display=${show?'flex':'none'} (show=${show})`);
  if (!show) return;
  bar.querySelector('[data-mode="manual"]').classList.toggle('active', !deptMode);
  bar.querySelector('[data-mode="dept"]').classList.toggle('active',   deptMode);
}

// ── USER IDENTITY ─────────────────────────────────────────────────────────
// Silent upsert — called on every auth. Never blocks UI, never fails loudly.
// Single update() call: Firebase server sets createdAt only if not present
// (via server-side no-op on existing fields is not supported in RTDB, so we
//  use a transaction-free two-field approach: update always, set createdAt
//  only on first write via a separate path check avoided by using update with
//  a createdAt that gets overwritten — acceptable tradeoff vs extra read).
// Actual approach: update() merges fields — safe to call repeatedly.
async function upsertUserProfile(uid) {
  if (!uid) return;
  try {
    const now = Date.now();
    // update() is idempotent and merge-safe in RTDB — will not delete
    // existing fields. createdAt will be overwritten on repeat calls;
    // to preserve it, we'd need a read first (extra RTT not worth it for
    // a background profile. Clients should treat createdAt as "last seen
    // on this device" until a server timestamp is available).
    await update(ref(db, `users/${uid}`), {
      userId:           uid,
      ...(myName  ? { displayName: myName } : {}),     // an empty device never erases what is stored
      ...(groupId ? { groupId }             : {}),
      lastSeen:         now,
      appVersion:       APP_VERSION,
      migrationVersion: 1,
    });
  } catch(e) {
    // Never block the app over a profile write failure
    console.warn('[identity] upsertUserProfile failed (non-fatal):', e.message);
  }
}

// ── WHATSAPP / SMS DATA MODEL (Phase 6 — design only, not implemented) ────
//
// FIREBASE SCHEMA:
//   incomingMessages/{groupId}/{messageId}
//   → {
//       raw:          string,   // original message text
//       source:       'whatsapp' | 'sms' | 'api',
//       senderId:     string,   // phone number or user uid
//       senderName:   string,
//       receivedAt:   number,   // ms timestamp
//       processed:    boolean,
//       processedAt:  number | null,
//       parsedAction: 'add' | 'bought' | 'query' | 'unknown',
//       parsedItems:  [{ name: string, quantity: number, unit: string | null }],
//       resultItemIds: string[], // Firebase item keys created/updated
//       error:        string | null,
//     }
//
// PARSER FLOW:
//   1. Webhook (Cloud Function or API route) receives raw message
//   2. Hebrew NLP tokenizer splits into action + items
//      "לקנות 2 חלב טרה" → action=add, items=[{name:'חלב טרה', quantity:2}]
//      "קניתי יוגורט"     → action=bought, items=[{name:'יוגורט', quantity:1}]
//   3. Fuzzy match against existing items in groups/{groupId}/items
//   4. Write to Firebase: add item or mark bought
//   5. Update incomingMessages/{groupId}/{messageId}.processed = true
//
// DEDUPLICATION:
//   - Key: hash(groupId + senderId + raw + floor(receivedAt / 60000))
//   - Prevents duplicate processing if webhook fires twice
//
// SECURITY:
//   - Webhook validates sender is a known group member (phone linked to uid)
//   - incomingMessages writable only by server (service account)
//   - App reads incomingMessages for audit trail; users cannot write
//
// CAPACITOR MIGRATION ARCHITECTURE (Phase 5):
//   Problem: Firebase anonymous auth is per-browser-context.
//            Capacitor WebView = new context = new anonymous UID.
//   Solution (3-step):
//     Step A — Before Capacitor release: link anonymous account to phone number
//              via Firebase Phone Auth. UID remains the SAME after linking.
//              App shows one-time "Secure your account" prompt.
//     Step B — Capacitor app signs in with phone auth on first launch.
//              Same UID → same group membership → seamless transition.
//     Step C — Migration code (fallback): if user skips Step A,
//              generate a one-time 8-character transfer code stored at
//              transferCodes/{code} → { uid, groupId, expiresAt }.
//              User enters code in new app. New UID is added to group.
//              Old UID record kept (can be cleaned up later).
//   localStorage migration:
//     Capacitor uses @capacitor/preferences instead of localStorage.
//     Wrap all localStorage calls in a storage adapter before Capacitor release:
//       storage.get(key) / storage.set(key, val) / storage.remove(key)
//     Web: delegates to localStorage. Capacitor: delegates to Preferences plugin.
//   Service worker:
//     Not supported in Capacitor. Replace SW offline strategy with
//     Firebase enableIndexedDbPersistence() before Capacitor migration.
window._lastApiVersion = null; // last `version` seen from /api/prices (server-side build)

window._renderVersionFooter = function() {
  const el = document.getElementById('gs-version');
  if (!el) return;
  const api = window._lastApiVersion ? ` · API v${window._lastApiVersion}` : '';
  el.innerHTML = `📦 גרסה ${APP_VERSION}${api}<br><span style="opacity:.7">לחץ להעתקת פרטי גרסה</span>`;
};

window._copyVersionInfo = function() {
  const info = `Family Shopping\nApp: v${APP_VERSION}\nAPI: v${window._lastApiVersion || '—'}\nURL: ${location.host}\nUA: ${navigator.userAgent}`;
  (navigator.clipboard?.writeText(info) || Promise.reject())
    .then(() => toast('📋 פרטי הגרסה הועתקו'))
    .catch(() => toast(`גרסה ${APP_VERSION}`));
};

// ── AUTH READY HELPER ──────────────────────────────────────────────────
// Returns Promise<FirebaseUser> — always the real anonymous Firebase UID.
// Cached after first resolution so all subsequent calls are instant.
// NEVER falls back to a fake local ID.
let _authUser          = null;   // cached resolved user
let _authReadyPromise  = null;   // singleton promise

function waitForAuthReady() {
  if (_authUser)          return Promise.resolve(_authUser);
  if (_authReadyPromise)  return _authReadyPromise;
  const _auth = getAuth(app);
  _authReadyPromise = new Promise((resolve, reject) => {
    const unsub = onAuthStateChanged(_auth, user => {
      if (user) {
        unsub();
        _authUser = user;
        resolve(user);
      }
      // user===null: main onAuthStateChanged will call signInAnonymously,
      // which fires this listener again with the real user.
    }, err => { unsub(); reject(err); });
  });
  return _authReadyPromise;
}
// ──────────────────────────────────────────────────────────────────────

let myName='', myId='', groupId='', groupName='';
let items={}, members={}, prices={}, favorites={};
let _membershipOk = false; // set true once ensureGroupMembership succeeds
let curTab='all', priceRadius=10;
let listSearchQuery = '';
const STORES=['שופרסל','רמי לוי','ויקטורי','יינות ביתן','מחסני להב','אושר עד'];
let activeStores=new Set(STORES);

// Safe in HTML text and inside quoted attributes. For a value inside onclick="f(...)" use _jsAttr.
function esc(s){return String(s===0?0:s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')}
function _jsAttr(v){return JSON.stringify(v??'').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
// Value inside a quoted string of a click handler ('...'): everything except letters, digits, _ - and space
// becomes a \uXXXX code, so data can never end the string. Ordinary ids are unchanged.
function _jsq(v){return String(v??'').replace(/[^A-Za-z0-9_\- \u05D0-\u05EA]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));}
// Family records are written by other devices: a damaged one must not stop the whole list from showing.
function _cleanRecords(v){
  const out={};
  for(const [id,r] of Object.entries(v||{})){
    if(!r||typeof r!=='object') continue;
    const c={...r}, str=(o,k)=>{ if(o[k]!=null&&typeof o[k]!=='string') o[k]=typeof o[k]==='object'?'':String(o[k]); };
    ['name','displayName','barcode','addedBy','addedByDisplayName','addedByAvatarValue','addedByAvatarEmoji','avatarValue','avatarEmoji'].forEach(k=>str(c,k));
    ['qty','defaultQty'].forEach(k=>{ if(c[k]!=null) c[k]=Number(c[k])>0?Number(c[k]):1; });
    if(c.attached&&typeof c.attached==='object'){ c.attached={...c.attached}; ['name','brand','size','image','barcode'].forEach(k=>str(c.attached,k)); } else if(c.attached) c.attached=null;
    out[id]=c;
  }
  return out;
}
function showScreen(id){document.querySelectorAll('.screen').forEach(s=>s.classList.remove('active'));document.getElementById(id).classList.add('active')}

function saveLocal(){
  localStorage.setItem('fsl_v2',JSON.stringify({myName,myId,groupId,groupName}));
  if(myId&&!/^u_\d+$/.test(myId)) localStorage.setItem('fsl_uid',myId);   // R1: this device belongs to an account
}

// ── SETUP SCREEN TAB SWITCHER ──
window.switchSetupTab = function(tab) {
  ['create','join','have'].forEach(t => {
    document.getElementById(`stab-${t}`)?.classList.toggle('active', t === tab);
    document.getElementById(`spane-${t}`)?.classList.toggle('active', t === tab);
  });
};

window.createGroup=async function(){
  const name=document.getElementById('cn-name').value.trim();
  const grp=document.getElementById('cn-group').value.trim();
  if(!name||!grp){toast('⚠️ מלא שם וקבוצה');return;}

  // ── Step 1: real Firebase UID (8s timeout) ──
  let fbUser;
  try {
    const _authTimeout = new Promise((_,rej)=>setTimeout(()=>rej(new Error('auth_ready_timeout')),8000));
    fbUser = await Promise.race([waitForAuthReady(), _authTimeout]);
  } catch(e) {
    console.error('[createGroup] auth_ready_failed:', e.message);
    toast('לא הצלחנו ליצור קבוצה — בעיית אימות');
    return;
  }

  // ── Step 2: create group info + own member record in ONE atomic update (RG-03) ──
  let code;
  try {
    code = await _createGroupAtomic(grp, fbUser.uid, { name, id: fbUser.uid, joined: Date.now() });
  } catch(e) {
    console.error('[createGroup] group_create_failed:', e.message);
    toast('לא הצלחנו ליצור קבוצה — בדוק חיבור והרשאות');
    return;
  }
  groupId=code; groupName=grp;
  myId=fbUser.uid;
  myName=name;
  console.log('[createGroup] created | uid:', myId, '| group:', code);

  saveLocal(); connectToGroup();
  upsertUserProfile(myId).catch(() => {});
};

// RG-03: the SDK reports a denial as 'PERMISSION_DENIED: …' on writes but 'Permission denied' on get().
const _isDenied = e => /PERMISSION_DENIED|permission denied/i.test(String(e?.message || e || ''));

// RG-03: a group is created only as ONE atomic update (info + the creator's own member
// record); the rules refuse it if the ID already exists, so retry with a fresh ID.
async function _createGroupAtomic(grpName, uid, memberRecord) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = newGroupId();
    try {
      await update(ref(db), buildCreateUpdate({ groupId: code, groupName: grpName, uid, memberRecord }));
      return code;
    } catch (e) {
      lastErr = e;
      if (!_isDenied(e)) break;   // network etc.: no blind retries
    }
  }
  throw lastErr || new Error('group_create_failed');
}

// RG-03: join with a single-use invitation. Returns { groupId, groupName } or null (toast shown).
// The six-digit group ID alone is never enough; the token is never logged or persisted.
async function _joinWithInvite(rawInput, uid, memberName) {
  const parsed = parseInviteInput(rawInput);
  if (parsed.kind !== 'token') { toast(parsed.kind === 'legacy' ? INVITE_MSG.legacy : INVITE_MSG.invalid); return null; }
  const token = parsed.token;
  let rec;
  try {
    const snap = await get(ref(db, `${INVITE_ROOT}/${token}`));
    rec = snap.exists() ? snap.val() : null;
  } catch (e) {
    console.error('[join] invite_read_failed');
    toast(_isDenied(e) ? INVITE_MSG.missing : INVITE_MSG.network);
    return null;
  }
  const st = inviteStatus(rec);
  // Already a member (e.g. reopened an old link): never consume the invite, just continue.
  if (rec?.g) {
    try {
      const mine = await get(ref(db, `groups/${rec.g}/members/${uid}`));
      if (mine.exists()) return { groupId: rec.g, groupName: rec.n || rec.g, already: true };
    } catch (_) { /* not a member: membership read is denied — continue */ }
  }
  if (st !== 'ok') { toast(INVITE_MSG[st] || INVITE_MSG.denied); return null; }
  try {
    await update(ref(db), buildJoinUpdate({ groupId: rec.g, token, uid,
      memberRecord: { name: memberName, id: uid, joined: Date.now() } }));
  } catch (e) {
    console.error('[join] member_write_failed:', _isDenied(e) ? 'PERMISSION_DENIED' : 'error');
    toast(_isDenied(e) ? INVITE_MSG.denied : INVITE_MSG.network);
    return null;
  }
  return { groupId: rec.g, groupName: rec.n || rec.g, already: false };
}

// RG-03 (3.2.8): joining requires a single-use invitation link/token. The six-digit
// group code alone never grants membership. Automatic profile transfer by matching
// display name was REMOVED: a name proves nothing, and an invitation authorizes
// joining, not taking over another member's profile or deleting their record.
window.joinGroup=async function(){
  const name=document.getElementById('jn-name').value.trim();
  const raw=document.getElementById('jn-code').value.trim();
  if(!name||!raw){toast('⚠️ מלא שם והדבק קישור הזמנה');return;}

  // ── Step 1: real Firebase UID (8s timeout) ──
  let fbUser;
  try {
    const _authTimeout = new Promise((_,rej)=>setTimeout(()=>rej(new Error('auth_ready_timeout')),8000));
    fbUser = await Promise.race([waitForAuthReady(), _authTimeout]);
  } catch(e) {
    console.error('[joinGroup] auth_ready_failed:', e.message);
    toast('לא הצלחנו להצטרף — בעיית אימות');
    return;
  }

  // ── Step 2: validate + consume the invitation atomically with our own member record ──
  const joined = await _joinWithInvite(raw, fbUser.uid, name);
  if (!joined) return;

  groupId=joined.groupId; groupName=joined.groupName;
  myId=fbUser.uid;
  myName=name;
  const codeEl=document.getElementById('jn-code'); if(codeEl) codeEl.value='';   // do not keep the token in the DOM
  console.log('[joinGroup] joined | uid:', myId, '| group:', groupId);

  saveLocal(); connectToGroup();
  upsertUserProfile(myId).catch(() => {});
};

// ── ANALYTICS ────────────────────────────────────────────────────────────────
// Batched event queue — writes to analytics/events/{YYYY-MM-DD} via Firebase push().
// Requires auth (auth !== null rule) — events sent only when connected to a group.
const _analyticsQueue      = [];
let   _analyticsFlushPending = false;
const _ANALYTICS_MAX_QUEUE   = 50; // drop events if queue grows unexpectedly large (abuse guard)

function trackEvent(eventName, props = {}) {
  if (!db || !groupId) return;
  if (_analyticsQueue.length >= _ANALYTICS_MAX_QUEUE) return;
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const entry = {
    event:    eventName,
    ts:       Date.now(),
    group:    groupId.slice(0, 6), // anonymized group prefix only
    platform: 'pwa',
    props,
  };
  _analyticsQueue.push({ today, entry });
  if (_analyticsFlushPending) return;
  _analyticsFlushPending = true;
  // Batch flush after 2 s to avoid spamming writes on rapid interactions
  setTimeout(() => {
    _analyticsFlushPending = false;
    const batch = _analyticsQueue.splice(0);
    batch.forEach(({ today: d, entry: e }) => {
      try { push(ref(db, `analytics/events/${d}`), e).catch(() => {}); } catch (_) {}
    });
  }, 2000);
}

// ── SYNC HEALTH MONITOR ──────────────────────────────────────────────────────
// Reads syncStatus once on app connect. Shows a dismissible banner only when the
// newest SUCCESSFUL price-chain sync is more than 24 h old (FS-SYNC-STALE-001).
// syncSummary.lastSync is not used: it is written at the end of every run, failed
// runs included. Failed chains alone never trigger the banner.
const _STALE_HOURS = 24;

// Newest valid syncStatus/*.lastSuccessAt in ms, or null. Skips *-stores entries
// (store-list syncs, not prices) and missing / malformed timestamps.
function _newestPriceSyncSuccessMs(syncStatus) {
  if (!syncStatus || typeof syncStatus !== 'object') return null;
  let newest = null;
  for (const [key, s] of Object.entries(syncStatus)) {
    if (key.endsWith('-stores') || !s || typeof s !== 'object') continue;
    const raw = s.lastSuccessAt;
    const ms  = typeof raw === 'number' ? raw : typeof raw === 'string' && raw ? Date.parse(raw) : NaN;
    if (!Number.isFinite(ms) || ms <= 0) continue;
    if (newest === null || ms > newest) newest = ms;
  }
  return newest;
}

// Strictly greater than 24 h — exactly 24 h is still fresh.
function _isSyncStale(lastSuccessMs, now) {
  return lastSuccessMs != null && (now - lastSuccessMs) > _STALE_HOURS * 3_600_000;
}

async function checkSyncHealth() {
  if (!db) return;
  try {
    const snap = await withClientTimeout(get(ref(db, 'syncStatus')), 5_000, 'syncStatus');
    if (!snap?.exists()) return;
    const lastSuccessMs = _newestPriceSyncSuccessMs(snap.val());
    const now = Date.now();
    if (_isSyncStale(lastSuccessMs, now)) {
      const ageHours = (now - lastSuccessMs) / 3_600_000;
      showSyncStaleBanner(`${Math.round(ageHours)} שעות`);
      trackEvent('sync_stale_banner_shown', { ageHours: Math.round(ageHours) });
    }
  } catch (_) {} // non-blocking — ignore all failures silently
}

function showSyncStaleBanner(ageLabel) {
  if (document.getElementById('sync-stale-banner')) return; // show once per session
  const banner = document.createElement('div');
  banner.id = 'sync-stale-banner';
  banner.style.cssText = [
    'position:fixed;top:0;left:0;right:0;z-index:9999',
    'background:rgba(248,113,113,.92);backdrop-filter:blur(6px)',
    'padding:10px 14px;display:flex;align-items:center;gap:8px',
    'font-family:Heebo,sans-serif;font-size:13px;font-weight:600;color:#111',
    'direction:rtl;box-shadow:0 2px 12px rgba(0,0,0,.3)',
  ].join(';');
  banner.innerHTML = `
    <span style="flex:1">⚠️ המחירים עשויים להיות לא מעודכנים — הסנכרון האחרון היה לפני ${esc(ageLabel)}</span>
    <button onclick="this.parentElement.remove()" style="background:transparent;border:none;font-size:18px;cursor:pointer;color:#111;line-height:1">✕</button>`;
  document.body.prepend(banner);
}

function connectToGroup(){
  // [DIAG-BUG3] log asset version proof: SW cache name, index.html toggle presence
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistration().then(reg => {
      console.log('[diag-version] SW scope=' + (reg ? reg.scope : 'none') +
        ' SW active state=' + (reg?.active ? reg.active.state : 'none'));
      if (reg?.active) {
        // Post message to SW to get cache version — SW must handle it (no-op if not implemented)
        navigator.serviceWorker.controller?.postMessage({ type: 'GET_CACHE_VERSION' });
      }
    });
  }
  // Prove toggle exists in loaded DOM right now
  const toggleEl = document.getElementById('dept-mode-toggle');
  const searchBarEl = document.getElementById('list-search-bar');
  console.log('[diag-version] connectToGroup start:' +
    ' #dept-mode-toggle exists=' + !!toggleEl +
    ' #dept-mode-toggle.inline=' + (toggleEl ? toggleEl.style.display : 'N/A') +
    ' #list-search-bar exists=' + !!searchBarEl +
    ' #list-search-bar.inline=' + (searchBarEl ? searchBarEl.style.display : 'N/A'));
  showScreen('main-screen');
  setTab('all');
  // Cleanup old notifications silently (>30 days)
  setTimeout(() => cleanupOldNotifications(), 5000);
  document.getElementById('hdr-group-name').textContent=groupName;
  document.getElementById('hdr-group-code').textContent=groupId;
  if(document.getElementById('modal-code'))
    document.getElementById('modal-code').textContent=groupId;

  // Connection status listener (global, not group-scoped)
  onValue(ref(db,'.info/connected'),snap=>{
    document.getElementById('online-dot').style.opacity=snap.val()?'1':'.3';
  });

  // Attach all group-scoped listeners (detaches previous ones automatically)
  attachGroupListeners();
  _mbBindLifecycle();   // BC-23D: membership checkpoints (registered once)

  // Save active group to localStorage
  localStorage.setItem('activeGroupId', groupId);

  // Ensure member record + users/{userId}/groups entry
  ensureGroupMembership(groupId, groupName);

  // Load header avatar
  setTimeout(updateHeaderAvatar, 300);
  // Attach hidden admin long-press gesture (silently no-ops for non-admins)
  setTimeout(initAdminGesture, 600);
  setTimeout(_maybeRemind, 8000);
  // Check sync health — warn users if prices are stale (>24 h since last successful sync)
  setTimeout(checkSyncHealth, 4000);

  toast('👋 שלום '+myName+'!');

  // If the user arrived via an invite link — offer to join that group too (RG-03:
  // the token is held in memory only; an old six-digit link only explains what to do).
  if (window._legacyJoinLink) {
    window._legacyJoinLink = false;
    setTimeout(() => toast(INVITE_MSG.legacy), 1200);
  }
  if (window._pendingInviteToken) {
    const token = window._pendingInviteToken;
    window._pendingInviteToken = null;
    setTimeout(() => {
      const codeInput = document.getElementById('ag-join-code');
      if (codeInput) codeInput.value = token;
      if (typeof switchAddGroupTab === 'function') switchAddGroupTab('join');
      document.getElementById('add-group-overlay')?.classList.add('show');
      toast('🔗 הוזמנת להצטרף לקבוצה — לחץ "הצטרף"');
    }, 1000);
  }
}


function _warnPermission(){ toast('⚠️ אין הרשאה — רענן את האפליקציה'); }
// Light haptic tap on supported mobile devices (no-op elsewhere)
function _haptic(ms){ try{ navigator.vibrate && navigator.vibrate(ms||15); }catch(_){} }
window.toggleFav=function(id){const i=items[id];update(ref(db,`groups/${groupId}/items/${id}`),{fav:!i.fav}).then(()=>toast(i.fav?'הוסר מהמועדפים':'⭐ נוסף למועדפים')).catch(e=>{if((e.message||'').includes('PERMISSION_DENIED'))_warnPermission();else toast('❌ '+e.message);});};
window.changeQty=function(id,d){
  const i=items[id];
  const mode=getQtyMode(i);
  const step=getQtyStep(i);
  const min=mode==='kg'?0.5:1;
  const raw=(i.qty||1)+(d*step);
  const next=Math.max(min,Math.round(raw*10)/10);
  update(ref(db,`groups/${groupId}/items/${id}`),{qty:next}).catch(e=>{if((e.message||'').includes('PERMISSION_DENIED'))_warnPermission();});
};
window.setQtyMode=function(id,mode){
  const i=items[id];
  if(!i||getQtyMode(i)===mode)return;
  const patch={qtyMode:mode,qty:1};
  if(mode==='unit')patch.qtyMode=null;
  update(ref(db,`groups/${groupId}/items/${id}`),patch).catch(e=>{if((e.message||'').includes('PERMISSION_DENIED'))_warnPermission();});
};
window.clearBought=function(){Object.entries(items).forEach(([id,i])=>{if(i.bought)remove(ref(db,`groups/${groupId}/items/${id}`))});toast('🗑 נקנים נמחקו')};

window.setTab=function(tab){
  curTab=tab;
  clearListSearch();
  ['all','fav','bought','price'].forEach(t=>{
    const el=document.getElementById('tab-'+t);if(el)el.classList.toggle('active',t===tab);
  });
  ['list','fav','price','members'].forEach(n=>{
    const el=document.getElementById('nav-'+n);if(el)el.classList.remove('active');
  });
  if(tab==='price'){document.getElementById('nav-price').classList.add('active');}
  else if(tab==='fav'){document.getElementById('nav-fav').classList.add('active');}
  else{document.getElementById('nav-list').classList.add('active');}

  const isPrice = tab === 'price';
  const isFav   = tab === 'fav';

  document.getElementById('add-bar').style.display   = isPrice ? 'none' : 'flex';
  document.getElementById('list-panel').style.display = (isPrice || isFav) ? 'none' : 'flex';
  document.getElementById('price-panel').style.display = isPrice ? 'flex' : 'none';

  const favPanel = document.getElementById('fav-panel');
  if (favPanel) favPanel.style.display = isFav ? 'flex' : 'none';

  // Show price-tools (scan/basket) only on price tab
  const pt = document.getElementById('price-tools');
  if (pt) pt.style.display = isPrice && pt.children.length ? 'flex' : 'none';

  // Show search bar only on list tabs (not price tab)
  const searchBar = document.getElementById('list-search-bar');
  if (searchBar) searchBar.style.display = (isPrice || isFav) ? 'none' : 'flex';

  if (isPrice) renderPrices();
  else if (isFav) renderFavoritesPanel();
  else renderList();
};

window.onListSearch = function(val) {
  // [DIAG-BUG3] fires when oninput fires on #list-search-input
  console.log('[diag-search] onListSearch fired val=' + JSON.stringify(val) + ' activeEl=' + (document.activeElement ? document.activeElement.tagName + '#' + (document.activeElement.id || '?') : 'N/A'));
  listSearchQuery = val;
  renderList();
};

window.clearListSearch = function() {
  listSearchQuery = '';
  const input = document.getElementById('list-search-input');
  if (input) input.value = '';
  const clearBtn = document.getElementById('list-search-clear');
  if (clearBtn) clearBtn.style.display = 'none';
};

// Pure read-only relevance scorer for shopping-list search.
// item.name matches outrank attached product/brand fallback matches.
// Never writes to item.order or Firebase.
function _listRelevanceScore(item, q) {
  const n  = (item.name || '').toLowerCase();
  const an = (item.attached?.name  || '').toLowerCase();
  const ab = (item.attached?.brand || '').toLowerCase();
  // item.name tiers (primary)
  if (n === q)              return 100;
  if (n.startsWith(q))      return 80;
  if (n.split(/\s+/).some(w => w.startsWith(q))) return 60;
  if (n.includes(q))        return 40;
  // attached product / brand fallback (lower than any name match)
  if (an.startsWith(q) || ab.startsWith(q)) return 20;
  if (an.includes(q)   || ab.includes(q))   return 10;
  return 0;
}

function renderList(){
  _renderDeptToggle();
  const wrap=document.getElementById('list-content');
  // ── Step 1: build + sort ──
  let list=Object.entries(items).map(([id,v])=>({...v,id}));
  list.sort((a,b)=>{
    if(!a.bought&&!b.bought){
      const ao=a.order,bo=b.order;
      if(ao!=null&&bo!=null)return ao-bo;
      if(ao!=null)return -1;
      if(bo!=null)return 1;
      return(b.ts||0)-(a.ts||0);
    }
    return(b.ts||0)-(a.ts||0);
  });
  // ── Step 2: tab filter ──
  if(curTab==='fav') list=list.filter(i=>i.fav);
  if(curTab==='bought') list=list.filter(i=>i.bought);
  // ── Step 3: search filter + relevance sort (always runs, even in dept mode) ──
  if(listSearchQuery){
    const q=listSearchQuery.trim().toLowerCase();
    list=list.filter(i=>{
      const n=(i.name||'').toLowerCase();
      const an=(i.attached?.name||'').toLowerCase();
      const ab=(i.attached?.brand||'').toLowerCase();
      return n.includes(q)||an.includes(q)||ab.includes(q);
    });
    // Capture pre-sort index so ties resolve to existing (manual) order.
    list.forEach((i,idx)=>i._searchIdx=idx);
    list.sort((a,b)=>{
      const diff=_listRelevanceScore(b,q)-_listRelevanceScore(a,q);
      return diff!==0?diff:a._searchIdx-b._searchIdx;
    });
    list.forEach(i=>delete i._searchIdx);
  }
  if(!list.length){
    const isSearch=!!listSearchQuery;
    const m={all:{e:'🛒',t:'הרשימה ריקה'},fav:{e:'⭐',t:'אין מועדפים'},bought:{e:'✅',t:'עדיין לא קנית'}};
    const d=isSearch?{e:'🔎',t:`לא נמצאו פריטים עבור "${listSearchQuery}"`}:(m[curTab]||m.all);
    wrap.innerHTML=`<div class="empty"><div class="em">${d.e}</div><p>${esc(d.t)}</p></div>`;return;
  }
  const pending=list.filter(i=>!i.bought), bList=list.filter(i=>i.bought);
  let html='';
  // ── Step 4+5: classify → group (dept mode, all tab only) ──
  if(deptMode && curTab==='all'){
    // Group by department — does NOT touch item.order
    const grouped=new Map(DEPARTMENTS.map(d=>[d.id,[]]));
    for(const item of pending) grouped.get(getItemDepartment(item).id).push(item);
    for(const dept of DEPARTMENTS){
      const dItems=grouped.get(dept.id);
      if(!dItems.length) continue;
      html+=`<div class="dept-header"><span class="dept-icon">${dept.icon}</span><span class="dept-label">${esc(dept.label)}</span><span class="dept-count">${dItems.length}</span></div>`;
      dItems.forEach(i=>html+=itemHTML(i,true));
    }
  } else {
    if(pending.length){
      if(curTab!=='bought')html+=`<div class="sec-label">לקנות (${pending.length})</div>`;
      pending.forEach(i=>html+=itemHTML(i,false));
    }
  }
  if(bList.length){
    html+=`<div class="sec-label">✅ נקנה (${bList.length})</div>`;
    bList.forEach(i=>html+=itemHTML(i,false));
    if(curTab!=='fav')html+=`<button class="clear-btn" onclick="clearBought()">🗑 מחק את כל הנקנים</button>`;
  }
  wrap.innerHTML=html;
  initDragDrop();
  // [DIAG-BUG3] full state snapshot after each renderList — open DevTools console
  (function _diagRenderListState() {
    const toggle = document.getElementById('dept-mode-toggle');
    const searchBar = document.getElementById('list-search-bar');
    const searchInput = document.getElementById('list-search-input');
    const cs = s => s ? window.getComputedStyle(s).display : 'N/A';
    console.log('[diag-renderList] curTab=' + curTab +
      ' deptMode=' + deptMode +
      ' listSearchQuery=' + JSON.stringify(listSearchQuery) +
      ' items=' + Object.keys(items).length +
      ' | toggle exists=' + !!toggle +
      ' toggle.inline=' + (toggle ? toggle.style.display : 'N/A') +
      ' toggle.computed=' + cs(toggle) +
      ' | searchBar.inline=' + (searchBar ? searchBar.style.display : 'N/A') +
      ' searchBar.computed=' + cs(searchBar) +
      ' | searchInput exists=' + !!searchInput +
      ' searchInput.computed=' + cs(searchInput) +
      ' activeEl=' + (document.activeElement ? document.activeElement.tagName + '#' + (document.activeElement.id || '?') : 'N/A'));
  })();
  // Load cheapest price chips for pending items with barcodes (non-blocking)
  if(curTab==='all') setTimeout(loadItemPricesInBackground, 80);
}

// itemHTML defined below with attribution support

function updateCounts(){
  const all=Object.keys(items).length;
  const favCount=Object.keys(favorites).length;
  const bought=Object.values(items).filter(i=>i.bought).length;
  const pending=all-bought;
  document.getElementById('cnt-all').textContent=all;
  document.getElementById('cnt-fav').textContent=favCount;
  document.getElementById('cnt-bought').textContent=bought;
  // Cart badge in header: show pending (not bought) count
  const cartBadge = document.getElementById('hdr-cart-badge');
  if (cartBadge) {
    cartBadge.textContent = pending > 0 ? pending : '';
    cartBadge.classList.toggle('show', pending > 0);
  }
}

function renderAvatars(){
  // Keep hidden av-stack populated for any code that might read it
  const stack=document.getElementById('av-stack');
  if(stack){
    stack.innerHTML=Object.values(members).slice(0,4).map(m=>{
      const name = m.displayName || m.name || '?';
      if(m.avatarType==='photo'&&m.avatarValue&&!m.avatarValue.startsWith('blob:')) {
        return `<div class="av" title="${esc(name)}" style="overflow:hidden;padding:0">
          <img src="${esc(m.avatarValue)}" style="width:100%;height:100%;object-fit:cover;border-radius:50%">
        </div>`;
      }
      const e = m.avatarType==='cartoon'?(m.avatarEmoji||'🧑'):(m.avatarValue||name.charAt(0)||'?');
      return `<div class="av" title="${esc(name)}">${esc(e)}</div>`;
    }).join('');
  }
  // Update group pill member count
  const cnt = document.getElementById('hdr-grp-cnt');
  if (cnt) {
    const n = dedupMembers(Object.values(members)).length;
    cnt.textContent = n > 0 ? n : '';
  }
}

// ── LIVE PRICE SEARCH ──
let lastSearchQuery = '';
let searchResults = [];
let selectedProduct = null;
// Request-identity guards — only the LATEST request may render. Prevents a slow
// first response (cold Vercel / cold Firebase) from overwriting a newer, valid one.
let _searchSeq = 0;   // increments per price search
let _pdSeq     = 0;   // increments per product price-detail view
// Search-product store-list pagination (10 at a time, reset on every new product view)
let _spdPrices    = [];
let _spdWarnings  = null;
let _spdSpreadHTML = '';
let _spdPage      = 1;
const SPD_PAGE    = 10;

window.setRadius=function(v){
  priceRadius=+v;
  const el=document.getElementById('radius-val');
  if(el) el.textContent=v+' ק"מ';
};
window.toggleStore=function(s){
  if(activeStores.has(s))activeStores.delete(s); else activeStores.add(s);
  if(selectedProduct) showProductPrices(selectedProduct);
};

function renderQuickItems(){
  const wrap = document.getElementById('quick-items');
  if(!wrap) return;
  const pending = Object.values(items).filter(i=>!i.bought).slice(0,10);
  if(!pending.length){wrap.style.display='none';return;}
  wrap.style.display='flex';
  wrap.innerHTML = pending.map(i=>
    `<button class="quick-chip" onclick="quickSearch(${_jsAttr(i.name||'')})">${esc(i.name)}</button>`
  ).join('');
}

window.quickSearch = function(name){
  document.getElementById('price-search-input').value = name;
  searchPrices();
};

window.searchPrices = async function(){
  const q = document.getElementById('price-search-input').value.trim();
  if(!q || q.length < 2){toast('⚠️ הכנס שם מוצר לחיפוש');return;}

  // Run through translation resolver pipeline
  await resolveAndSearch(q, async (resolvedQuery) => {
    const mySeq = ++_searchSeq;          // claim latest — older responses self-cancel
    lastSearchQuery = resolvedQuery;
    selectedProduct = null;
    const wrap = document.getElementById('price-content');
    const locationLabel = _hasLoc()
      ? ` · 📍 סניפים עד ${_nearbyRadius} ק"מ`
      : ' בכל הסופרמרקטים';
    wrap.innerHTML = `<div class="price-loading"><div class="spin"></div><p>מחפש "${esc(q)}"${locationLabel}...</p></div>`;
    // Broadening: for multi-word queries, fire up to 2 parallel single-token searches.
    // Tokens: non-numeric (filter /^\d+$/), min 2 chars, sorted longest-first (JS stable sort
    // preserves original order on length ties), capped at 2.
    // Budget: max 3 total requests per user search (1 primary + up to 2 broader), all in flight
    // simultaneously. Latency: max(primary, broader1, broader2) — never additive.
    // Each broader request has its own AbortController with a 15 s timeout.
    const _mbToks = resolvedQuery.trim().split(/\s+/);
    const _broaderPromises = [];
    if (_mbToks.length > 1) {
      const _candidateToks = _mbToks
        .filter(t => !/^\d+$/.test(t) && t.length >= 2)
        .sort((a, b) => b.length - a.length)
        .slice(0, 2);
      for (const _tok of _candidateToks) {
        let _bUrl = `/api/prices?q=${encodeURIComponent(_tok)}`;
        if (_hasLoc()) _bUrl += `&lat=${_locLat()}&lng=${_locLng()}&radiusKm=${_nearbyRadius}`;
        const _bc = new AbortController();
        const _bt = setTimeout(() => _bc.abort(), 15000);
        _broaderPromises.push(
          fetch(_bUrl, { signal: _bc.signal })
            .then(async r => { clearTimeout(_bt); return r.ok ? r.json() : null; })
            .catch(() => { clearTimeout(_bt); return null; })
        );
      }
    }
    try {
      let _apiUrl = `/api/prices?q=${encodeURIComponent(resolvedQuery)}`;
      if (_hasLoc()) {
        _apiUrl += `&lat=${_locLat()}&lng=${_locLng()}&radiusKm=${_nearbyRadius}`;
      }
      // 15s client timeout so a hung first request can't strand the UI on "loading"
      const ctrl = new AbortController();
      const tmo  = setTimeout(() => ctrl.abort(), 15000);
      let res, data;
      try {
        res  = await fetch(_apiUrl, { signal: ctrl.signal });
        data = await res.json();
      } finally { clearTimeout(tmo); }

      if (mySeq !== _searchSeq) return;  // a newer search superseded this one

      if (data.version) window._lastApiVersion = data.version;  // track deployed API build

      // Server timeout / error (504/503) → offer RETRY, never a false "no results"
      if (!res.ok || data.error) {
        wrap.innerHTML = _renderSearchRetry(q);
        return;
      }

      // Await all broader results (all already in flight). Promise.all resolves when
      // the last in-flight request completes — no extra latency vs single broader fetch.
      const _broaderDataArr = _broaderPromises.length ? await Promise.all(_broaderPromises) : [];
      if (mySeq !== _searchSeq) return;
      const _broaderPool = _broaderDataArr.flatMap(d => d?.results || []);

      if (!data.results || !data.results.length) {
        if (_broaderPool.length) {
          const limited = _limitMerged(_normalizeResults(_mergeByBarcode([], _broaderPool)), resolvedQuery);
          searchResults = limited;
          renderSearchResults(limited, resolvedQuery);
        } else {
          wrap.innerHTML = `<div class="search-hint"><div class="sh-icon">🔍</div><p>לא נמצאו תוצאות עבור "${esc(q)}"</p><small>נסה שם שונה</small></div>`;
        }
        return;
      }

      // Products exist but radius filtered ALL prices — show friendly no-nearby UI
      if (data.hasProductsButNoNearbyPrices) {
        wrap.innerHTML = _renderNearbyNoResults(q, data);
        return;
      }

      // Merge primary + broader candidates; dedup by barcode; normalize (same-name store
      // merge); rank by original full query; cap at _SEARCH_RESULT_LIMIT (20) so the limit
      // is applied to already-merged products, not raw rows.
      const limited = _limitMerged(
        _normalizeResults(_mergeByBarcode(data.results, _broaderPool)),
        resolvedQuery
      );
      searchResults = limited;
      if (limited.length === 1 && !limited[0].prices?.length) {
        wrap.innerHTML = renderManualFallback(q, limited[0]);
      } else {
        renderSearchResults(limited, resolvedQuery);
      }
    } catch(e) {
      if (mySeq !== _searchSeq) return;  // superseded — stay silent
      // Network failure / abort → RETRY affordance, not a fake empty/manual state
      wrap.innerHTML = _renderSearchRetry(q);
    }
  });
};

// Retry card shown on network error / timeout (never a false "no prices")
function _renderSearchRetry(q) {
  return `<div class="search-hint"><div class="sh-icon">⏳</div>
    <p>החיפוש לקח יותר מדי זמן</p>
    <small>בדוק את החיבור ונסה שוב</small>
    <button class="nnr-btn primary" style="margin-top:12px"
      onclick="searchPrices()">🔄 נסה שוב</button></div>`;
}

// ── NO-NEARBY-RESULTS: context-aware feedback with action buttons ─────────────
function _renderNearbyNoResults(q, data) {
  const radius  = data.radiusKm || _nearbyRadius;
  const locName = _selectedLocation?.label || 'המיקום הנבחר';

  // Distinguish: coords exist but no stores nearby vs no geocoded stores at all
  const hasGeocoded = data.results?.some(r => (r.totalPricesBeforeRadius || 0) > 0);

  if (!hasGeocoded) {
    // Stores haven't been geocoded yet
    return `<div class="nearby-no-results">
      <div class="nnr-icon">🗺️</div>
      <div class="nnr-title">החנויות עדיין לא ממופות למיקום</div>
      <div class="nnr-sub">טרם בוצע גאוקוד לחנויות.<br>ניתן לחפש ללא סינון קרבה או לשנות מיקום.</div>
      <div class="nnr-actions">
        <button class="nnr-btn primary" onclick="searchEverywhere(${_jsAttr(q)})">🌍 חפש בכל הארץ</button>
        <button class="nnr-btn ghost" onclick="openManualAddressModal()">📌 בחר מיקום אחר</button>
      </div>
    </div>`;
  }

  // Geocoded stores exist, but none within this radius carry the product
  const maxBefore   = Math.max(...(data.results || []).map(r => r.totalPricesBeforeRadius || 0));
  const approxCount = data.approximateNearbyCount || 0;
  return `<div class="nearby-no-results">
    <div class="nnr-icon">📍</div>
    <div class="nnr-title">מצאתי מוצרים — אבל לא בחנויות קרובות</div>
    <div class="nnr-sub">
      ליד <strong>${esc(locName)}</strong> אין מחיר על "${esc(q)}"<br>
      בטווח ${radius} ק"מ.
      ${maxBefore > 0 ? `נמצאו מחירים ב-${maxBefore} חנויות אחרות בארץ.` : ''}
    </div>
    <div class="nnr-actions">
      <button class="nnr-btn primary" onclick="increaseRadius()">🔭 הגדל רדיוס ל-${_nextRadius()} ק"מ</button>
      ${approxCount > 0 ? `<button class="nnr-btn ghost" onclick="searchPricesWithApproximate(${_jsAttr(q)})">📍 הצג גם מיקומים משוערים (${approxCount})</button>` : ''}
      <button class="nnr-btn ghost" onclick="searchEverywhere(${_jsAttr(q)})">🌍 חפש בכל הארץ</button>
      <button class="nnr-btn ghost" onclick="openManualAddressModal()">📌 בחר מיקום אחר</button>
    </div>
  </div>`;
}

// Return the next larger radius step from the current
function _nextRadius() {
  const steps = [1, 3, 5, 10, 25, 50];
  const idx = steps.indexOf(_nearbyRadius);
  return idx >= 0 && idx < steps.length - 1 ? steps[idx + 1] : 50;
}

// Bump to the next radius step and re-search
window.increaseRadius = function() {
  setNearbyRadius(_nextRadius());
};

// Run the search without any location filter (one-shot, does not clear _selectedLocation)
window.searchEverywhere = async function(q) {
  const wrap = document.getElementById('price-content');
  if (!q) q = lastSearchQuery;
  if (!q) return;
  wrap.innerHTML = `<div class="price-loading"><div class="spin"></div><p>מחפש "${esc(q)}" בכל הארץ...</p></div>`;
  try {
    const res  = await fetch(`/api/prices?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    if (!data.results?.length) {
      wrap.innerHTML = `<div class="search-hint"><div class="sh-icon">🔍</div>
        <p>לא נמצאו תוצאות עבור "${esc(q)}"</p><small>נסה שם שונה</small></div>`;
      return;
    }
    searchResults = data.results;
    // Add a banner noting we're showing all-country results
    renderSearchResults(data.results, q);
    const content = document.getElementById('price-content');
    if (content) {
      const banner = document.createElement('div');
      banner.style.cssText = 'text-align:center;font-size:11px;color:var(--muted);padding:6px 0 2px;';
      banner.textContent = '🌍 מציג מחירים מכל הארץ';
      content.insertBefore(banner, content.firstChild);
    }
  } catch(e) {
    wrap.innerHTML = renderManualFallback(q, null);
  }
};

// Re-run last search including APPROXIMATE location stores (one-shot, user-initiated)
window.searchPricesWithApproximate = async function(q) {
  const wrap = document.getElementById('price-content');
  if (!q) q = lastSearchQuery;
  if (!q) return;
  wrap.innerHTML = `<div class="price-loading"><div class="spin"></div><p>מחפש "${esc(q)}" כולל מיקומים משוערים...</p></div>`;
  try {
    let url = `/api/prices?q=${encodeURIComponent(q)}&includeApproximate=true`;
    if (_hasLoc()) url += `&lat=${_locLat()}&lng=${_locLng()}&radiusKm=${_nearbyRadius}`;
    const res  = await fetch(url);
    const data = await res.json();
    if (!data.results?.length) {
      wrap.innerHTML = `<div class="search-hint"><div class="sh-icon">🔍</div>
        <p>לא נמצאו תוצאות עבור "${esc(q)}"</p><small>נסה שם שונה</small></div>`;
      return;
    }
    searchResults = data.results;
    renderSearchResults(data.results, q);
    const content = document.getElementById('price-content');
    if (content) {
      const banner = document.createElement('div');
      banner.style.cssText = 'text-align:center;font-size:11px;color:#f59e0b;padding:6px 0 2px;';
      banner.textContent = '📍 כולל חנויות במיקום משוער';
      content.insertBefore(banner, content.firstChild);
    }
  } catch(e) {
    wrap.innerHTML = renderManualFallback(q, null);
  }
};

// ── SEARCH RESULTS v2 ────────────────────────────────────────────────

const CHAIN_META = {
  'שופרסל':     { color: '#f97316', bg: '#431407' },
  'רמי לוי':    { color: '#3b82f6', bg: '#0f1a35' },
  'ויקטורי':    { color: '#8b5cf6', bg: '#1d1135' },
  'יינות ביתן': { color: '#ec4899', bg: '#3b0a2a' },
  'אושר עד':    { color: '#10b981', bg: '#052e16' },
  'מחסני להב':  { color: '#f59e0b', bg: '#1c1007' },
};

// ── NEARBY MODE ──────────────────────────────────────────────────────────────
// Enabled: stores/{key}.latitude/longitude are populated from the 422-store sync.
const NEARBY_COORDS_READY = true;

let _nearbyMode           = false;
let _selectedLocation     = null;  // { label, lat, lng, source: 'gps'|'manual' }
let _nearbyRadius         = 3;     // km, persisted in localStorage
let _radiusExplicitlySet  = localStorage.getItem('nearbyRadius') !== null;
let _recentLocations      = [];    // up to 5 manual locations, persisted in localStorage

// Convenience helpers (replaces raw _userLat / _userLng access)
const _locLat    = () => _selectedLocation?.lat  ?? null;
const _locLng    = () => _selectedLocation?.lng  ?? null;
const _hasLoc    = () => Boolean(_nearbyMode && _selectedLocation?.lat);
// Price-detail location helper — independent of _nearbyMode toggle (delegates to js/pd-location.js)
const _pdHasLoc  = () => _pdHasLocFn(_selectedLocation);

(function _initNearbyState() {
  const r = parseInt(localStorage.getItem('nearbyRadius') || '3', 10);
  if ([1,3,5,10,25,50].includes(r)) _nearbyRadius = r;
  try {
    const sl = localStorage.getItem('selectedLocation');
    if (sl) _selectedLocation = JSON.parse(sl);
  } catch (_) {}
  try {
    const rl = localStorage.getItem('recentLocations');
    if (rl) _recentLocations = JSON.parse(rl);
  } catch (_) {}
  // FS-RADIUS-001: restore the nearby toggle only when a valid saved location exists
  try { _nearbyMode = restoreNearbyMode(localStorage.getItem(NEARBY_MODE_KEY), _selectedLocation); } catch (_) {}
  if (_nearbyMode) setTimeout(_syncNearbyUI, 0);  // DOM-dependent; run after module init
})();

function _syncNearbyUI() {
  const btn        = document.getElementById('nearby-toggle-btn');
  const strip      = document.getElementById('nearby-strip');
  const labelBar   = document.getElementById('loc-label-bar');
  const labelTxt   = document.getElementById('loc-label-txt');
  const srcBtn     = document.getElementById('loc-source-btn');
  const srcIcon    = document.getElementById('loc-source-icon');
  const srcLabel   = document.getElementById('loc-source-label');
  if (!btn || !strip) return;

  btn.classList.toggle('active', _nearbyMode);
  strip.classList.toggle('show', _nearbyMode);

  // Location label bar (visible when nearby mode ON and location is set)
  const hasLoc = _hasLoc();
  if (labelBar) labelBar.classList.toggle('show', hasLoc);
  if (labelTxt && _selectedLocation) {
    labelTxt.textContent = `משווה מחירים ליד: ${_selectedLocation.label}`;
  }

  // Source button state
  if (srcBtn) srcBtn.classList.toggle('has-loc', Boolean(_selectedLocation));
  if (srcIcon && srcLabel && _selectedLocation) {
    srcIcon.textContent  = _selectedLocation.source === 'gps' ? '✅' : '📌';
    srcLabel.textContent = _selectedLocation.label;
  } else if (srcLabel) {
    srcLabel.textContent = 'בחר מיקום';
    if (srcIcon) srcIcon.textContent = '📍';
  }

  // Radius buttons
  document.querySelectorAll('#radius-seg .radius-seg-btn').forEach((b, i) => {
    b.classList.toggle('active', [1,3,5,10,25,50][i] === _nearbyRadius);
  });

  // Populate recent locations in dropdown
  _renderRecentLocOpts();
}

window.toggleNearbyMode = function() {
  if (!NEARBY_COORDS_READY) {
    toast('📍 סינון לפי מיקום יהיה זמין בקרוב — נתוני קואורדינטות סניפים בתהליך איסוף');
    return;
  }
  _nearbyMode = !_nearbyMode;
  persistNearbyMode(localStorage, _nearbyMode);
  _syncNearbyUI();
  if (_nearbyMode && !_hasLoc()) toggleLocDropdown();
};

window.setNearbyRadius = function(km) {
  _nearbyRadius = km;
  _radiusExplicitlySet = true;
  localStorage.setItem('nearbyRadius', String(km));
  _syncNearbyUI();
  if (_hasLoc() && lastSearchQuery) searchPrices();
};

// ── LOCATION MANAGEMENT ──────────────────────────────────────────────────────

// Set the active location and persist to localStorage
function _setLocation(loc) {
  _selectedLocation = loc;
  _pdGpsState = 'idle';  // any new location ends a pending/failed in-sheet GPS state
  try { localStorage.setItem('selectedLocation', JSON.stringify(loc)); } catch(_) {}
  _syncNearbyUI();
  // Refresh price-detail sheet if it is open and in radius mode — location change affects radius results.
  // Do NOT reset _pdMode: user may have explicitly switched mode; _pdInitMode() is only called on sheet open.
  if (_pdBarcode && document.getElementById('price-detail-overlay')?.classList.contains('show')) {
    _syncPdLocationUI();
    if (_pdMode === 'radius') _pdRefreshPrices();
  }
}

// Clear the active location
window.clearLocation = function() {
  _selectedLocation = null;
  _pdGpsState = 'idle';
  _pdGpsError = null;
  try { localStorage.removeItem('selectedLocation'); } catch(_) {}
  _syncNearbyUI();
  // Same price-detail refresh as _setLocation — with no location the radius tab
  // falls back to the location-required panel via _pdRefreshPrices.
  if (_pdBarcode && document.getElementById('price-detail-overlay')?.classList.contains('show')) {
    _syncPdLocationUI();
    if (_pdMode === 'radius') _pdRefreshPrices();
  }
  if (lastSearchQuery) searchPrices();
};

// Save a manual location to recent list (max 5, deduped by address or label)
function _saveRecentLocation(loc) {
  if (loc.source !== 'manual') return;
  const key = loc.address || loc.label;
  _recentLocations = _recentLocations.filter(r => (r.address || r.label) !== key);
  _recentLocations.unshift({ ...loc, lastUsedAt: new Date().toISOString() });
  if (_recentLocations.length > 5) _recentLocations.length = 5;
  try { localStorage.setItem('recentLocations', JSON.stringify(_recentLocations)); } catch(_) {}
}

// Remove a recent location by index
window.deleteRecentLocation = function(idx, ev) {
  ev?.stopPropagation();
  const removed = _recentLocations.splice(idx, 1)[0];
  try { localStorage.setItem('recentLocations', JSON.stringify(_recentLocations)); } catch(_) {}
  if (removed && _selectedLocation?.address === removed.address) clearLocation();
  else _syncNearbyUI();
};

// Render recent locations inside the dropdown
function _renderRecentLocOpts() {
  const el = document.getElementById('loc-recent-opts');
  if (!el) return;
  if (!_recentLocations.length) { el.innerHTML = ''; return; }
  el.innerHTML = _recentLocations.map((r, i) => `
    <div class="loc-opt" onclick="selectRecentLocation(${i})">
      <span class="loc-opt-ic">📌</span>
      <span class="loc-opt-lbl">${esc(r.label || r.address)}</span>
      <button class="loc-opt-del" onclick="deleteRecentLocation(${i},event)" title="מחק">✕</button>
    </div>`).join('');
}

// Select a recent location by index
window.selectRecentLocation = function(idx) {
  const loc = _recentLocations[idx];
  if (!loc) return;
  loc.lastUsedAt = new Date().toISOString();
  _setLocation(loc);
  closeLocDropdown();
  if (lastSearchQuery) searchPrices();
};

// ── GPS location ──────────────────────────────────────────────────────────────
// Resolves true when a location was set; otherwise the failure reason:
// 'denied' | 'unavailable' | 'timeout' | 'unknown' | 'unsupported'.
window.selectLocGPS = async function() {
  closeLocDropdown();
  if (!navigator.geolocation) { toast('⚠️ GPS לא נתמך בדפדפן זה'); return 'unsupported'; }
  const srcLabel = document.getElementById('loc-source-label');
  const srcIcon  = document.getElementById('loc-source-icon');
  if (srcLabel) srcLabel.textContent = 'מאתר...';
  if (srcIcon)  srcIcon.textContent  = '⏳';
  try {
    const pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject,
        { timeout: 8000, maximumAge: 60000, enableHighAccuracy: false })
    );
    _setLocation({
      label:  'המיקום שלי עכשיו',
      lat:    pos.coords.latitude,
      lng:    pos.coords.longitude,
      source: 'gps',
    });
    toast('📍 מיקום נמצא!');
    if (lastSearchQuery) searchPrices();
    return true;
  } catch (e) {
    _syncNearbyUI(); // restore button state
    toast('⚠️ לא ניתן לקבל מיקום — בדוק הרשאות GPS');
    return pdGpsErrorKind(e);
  }
};

// Backward-compat alias (called from HTML and modal)
window.requestLocation = window.selectLocGPS;

// ── Location dropdown ────────────────────────────────────────────────────────
window.toggleLocDropdown = function() {
  const dd = document.getElementById('loc-dropdown');
  if (!dd) return;
  _renderRecentLocOpts();
  dd.classList.toggle('open');
  if (dd.classList.contains('open')) {
    // Close on outside click
    setTimeout(() => document.addEventListener('click', _closeLocDropdownOutside, { once: true }), 0);
  }
};

function _closeLocDropdownOutside(e) {
  const wrap = document.getElementById('loc-source-wrap');
  if (wrap && !wrap.contains(e.target)) closeLocDropdown();
}

window.closeLocDropdown = function() {
  document.getElementById('loc-dropdown')?.classList.remove('open');
};

// ── Manual address modal ──────────────────────────────────────────────────────
window.openManualAddressModal = function() {
  closeLocDropdown();
  document.getElementById('addr-input').value = '';
  document.getElementById('addr-error').textContent = '';
  document.getElementById('addr-result').textContent = '';
  document.getElementById('addr-submit-btn').textContent = 'חפש כתובת';
  document.getElementById('addr-submit-btn').disabled = false;
  document.getElementById('addr-overlay').classList.add('show');
  setTimeout(() => document.getElementById('addr-input')?.focus(), 300);
};

window.closeManualAddressModal = function() {
  document.getElementById('addr-overlay').classList.remove('show');
};

// Hebrew message per /api/geocode HTTP status (FS-I18N-ADDR-001). The backend's
// `data.error` is English and never shown — it stays an internal API contract.
const _GEOCODE_ERROR_HE = {
  422: 'הכתובת כללית מדי — יש להזין רחוב, מספר ועיר',
  404: 'לא הצלחנו למצוא את הכתובת — בדוק את הפרטים ונסה שוב',
  429: 'בוצעו יותר מדי ניסיונות — המתן מעט ונסה שוב',
  503: 'שירות איתור הכתובת אינו זמין כרגע — נסה שוב מאוחר יותר',
};
const _GEOCODE_ERROR_HE_DEFAULT = 'לא הצלחנו לאתר את הכתובת — נסה שוב';
function _geocodeErrorMessage(status) {
  return _GEOCODE_ERROR_HE[status] || _GEOCODE_ERROR_HE_DEFAULT;
}

window.submitManualAddress = async function() {
  const input   = document.getElementById('addr-input');
  const errEl   = document.getElementById('addr-error');
  const resEl   = document.getElementById('addr-result');
  const btn     = document.getElementById('addr-submit-btn');
  const address = (input?.value || '').trim();

  if (!address || address.length < 3) {
    input?.classList.add('error');
    errEl.textContent = 'נא להזין כתובת (לפחות 3 תווים)';
    return;
  }
  input?.classList.remove('error');
  errEl.textContent = '';
  btn.textContent   = '⏳ מחפש...';
  btn.disabled      = true;
  if (resEl) resEl.textContent = '';

  try {
    const res  = await fetch(`/api/geocode?address=${encodeURIComponent(address)}`);

    if (!res.ok) {
      // Error bodies may be non-JSON (e.g. a platform 502 page) — still show the mapped message.
      const errData = await res.json().catch(() => ({}));
      errEl.textContent = _geocodeErrorMessage(res.status);
      if (errData?.suggestion && resEl) resEl.textContent = `אולי התכוונת: ${errData.suggestion}`;
      input?.classList.add('error');
      btn.textContent = 'חפש כתובת';
      btn.disabled    = false;
      return;
    }

    const data = await res.json();
    if (resEl) resEl.textContent = `✅ ${data.formattedAddress}`;

    const loc = {
      label:            data.formattedAddress || address,
      address,
      lat:              data.lat,
      lng:              data.lng,
      source:           'manual',
      createdAt:        new Date().toISOString(),
    };
    _saveRecentLocation(loc);
    _setLocation(loc);
    closeManualAddressModal();
    toast(`📌 מיקום נבחר: ${loc.label.slice(0, 40)}`);
    if (lastSearchQuery) searchPrices();
  } catch (e) {
    errEl.textContent = 'שגיאת חיבור — נסה שוב';
    btn.textContent   = 'חפש כתובת';
    btn.disabled      = false;
  }
};

async function _fetchNearby(barcode) {
  if (!barcode || !_hasLoc()) return null;
  try {
    const url = `/api/prices?barcode=${encodeURIComponent(barcode)}&lat=${_locLat()}&lng=${_locLng()}&radiusKm=${_nearbyRadius}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = await res.json();
    const ps = Array.isArray(data.prices) ? data.prices : [];
    if (!ps.length) return null;
    return {
      results: ps
        .map(p => ({
          chainName:  p.chainName  || '',
          storeName:  p.storeName  || `סניף ${p.storeId}`,
          storeId:    p.storeId    || '',
          city:       p.city       || '',
          price:      parseFloat(p.displayPrice ?? p.price) || 0,
          distanceKm: p.distanceKm != null ? p.distanceKm : null,
          syncedAt:   p.syncedAt   || null,
          source:     p.source     || '',
          fetchedAt:  p.fetchedAt  || null,
          override:   p.override   || null,
        }))
        .filter(p => p.price > 0)
        .sort((a, b) => comparePrices(a, b)),
    };
  } catch (_) { return null; }
}

// ── CITY FILTER — MULTI-CITY CHIP SELECTOR ───────────────────────────────────
let _cityFilterActive  = false;
let _selectedCities    = [];    // display city names chosen from suggestions
let _cityDebounce      = null;
let _citySugItems      = [];    // current suggestion list [{ city, count }]
let _citySugFocusIdx   = -1;    // keyboard-nav index into _citySugItems

// ── Restore from localStorage ──
(function _initCityState() {
  try {
    const saved = JSON.parse(localStorage.getItem('priceFilterCities') || '[]');
    if (Array.isArray(saved)) {
      _selectedCities = saved.filter(c => typeof c === 'string' && c.trim().length > 0);
    }
  } catch (_) {}
  // Auto-show strip if persisted cities exist
  if (_selectedCities.length > 0) _cityFilterActive = true;
})();

// ── Render chips inside city-chips-container ──
function _renderCityChips() {
  const container = document.getElementById('city-chips-container');
  const input     = document.getElementById('city-filter-input');
  if (!container) return;
  container.innerHTML = _selectedCities.map(city =>
    `<span class="city-chip">
       <span class="city-chip-label">${esc(city)}</span>
       <button class="city-chip-x" onclick="_removeCityChip(${_jsAttr(city)})" title="הסר">×</button>
     </span>`
  ).join('');
  if (input) input.placeholder = _selectedCities.length ? 'הוסף עיר נוספת...' : 'הוסף עיר...';
}

// ── Sync button + strip visibility ──
function _syncCityUI() {
  const btn   = document.getElementById('city-toggle-btn');
  const strip = document.getElementById('city-filter-strip');
  if (!btn || !strip) return;
  const show = _cityFilterActive || _selectedCities.length > 0;
  btn.classList.toggle('active', show);
  strip.classList.toggle('show',  show);
  _renderCityChips();
}

// ── Public: toggle filter panel ──
window.toggleCityFilter = function() {
  _cityFilterActive = !_cityFilterActive;
  _syncCityUI();
  if (_cityFilterActive) {
    setTimeout(() => document.getElementById('city-filter-input')?.focus(), 80);
  } else {
    _hideCitySuggestions();
  }
};

// ── Public: clear ALL selected cities ──
window.clearCityFilter = function() {
  _selectedCities    = [];
  _cityFilterActive  = false;
  _hideCitySuggestions();
  const inp = document.getElementById('city-filter-input');
  if (inp) { inp.value = ''; }
  localStorage.setItem('priceFilterCities', '[]');
  _syncCityUI();
};

// ── Add a city chip (called on suggestion tap / Enter) ──
window._addCityChip = function(city) {
  if (!city || _selectedCities.includes(city)) return;
  _selectedCities = [..._selectedCities, city];
  localStorage.setItem('priceFilterCities', JSON.stringify(_selectedCities));
  _hideCitySuggestions();
  const inp = document.getElementById('city-filter-input');
  if (inp) { inp.value = ''; inp.focus(); }
  _syncCityUI();
};

// ── Remove a city chip ──
window._removeCityChip = function(city) {
  _selectedCities = _selectedCities.filter(c => c !== city);
  localStorage.setItem('priceFilterCities', JSON.stringify(_selectedCities));
  if (_selectedCities.length === 0) _cityFilterActive = false;
  _syncCityUI();
};

// ── Render suggestion dropdown ──
function _renderCitySuggestions(q) {
  const panel = document.getElementById('city-suggestions-panel');
  if (!panel) return;

  const filtered = _citySugItems.filter(s => !_selectedCities.includes(s.city));
  if (!filtered.length) {
    panel.innerHTML = `<div class="city-sug-empty">לא נמצאו ערים מתאימות</div>`;
    panel.classList.add('open');
    return;
  }

  panel.innerHTML = filtered.map((s, i) => {
    const label = _highlightMatch(esc(s.city), q);
    return `<div class="city-sug-item${i === _citySugFocusIdx ? ' focused' : ''}"
                 onclick="_addCityChip(${_jsAttr(s.city)})"
                 data-idx="${i}">
               <span>${label}</span>
               <span class="city-sug-count">${s.count} סניף${s.count !== 1 ? 'ים' : ''}</span>
             </div>`;
  }).join('');
  panel.classList.add('open');
}

/** Bold the matched substring in a city label (safe — esc() already applied). */
function _highlightMatch(escapedCity, q) {
  if (!q) return escapedCity;
  const idx = escapedCity.indexOf(q);
  if (idx < 0) return escapedCity;
  return escapedCity.slice(0, idx)
    + `<strong>${escapedCity.slice(idx, idx + q.length)}</strong>`
    + escapedCity.slice(idx + q.length);
}

function _hideCitySuggestions() {
  const panel = document.getElementById('city-suggestions-panel');
  if (panel) { panel.innerHTML = ''; panel.classList.remove('open'); }
  _citySugFocusIdx = -1;
  _citySugItems    = [];
}

// ── Fetch suggestions from API ──
async function _loadCitySuggestions(q) {
  try {
    const res = await fetch(`/api/stores-cities?q=${encodeURIComponent(q)}`);
    if (!res.ok) { _hideCitySuggestions(); return; }
    _citySugItems    = await res.json();
    _citySugFocusIdx = -1;
    _renderCitySuggestions(q);
  } catch (_) { _hideCitySuggestions(); }
}

// ── Input handler (debounced 200ms) ──
window._onCityInput = function(val) {
  clearTimeout(_cityDebounce);
  if (!val.trim()) { _hideCitySuggestions(); return; }
  _cityDebounce = setTimeout(() => _loadCitySuggestions(val.trim()), 200);
};

// ── Keyboard navigation ──
window._onCityKeydown = function(e) {
  const panel   = document.getElementById('city-suggestions-panel');
  const visible = panel?.classList.contains('open');
  const filtered = _citySugItems.filter(s => !_selectedCities.includes(s.city));

  if (e.key === 'ArrowDown' && visible) {
    e.preventDefault();
    _citySugFocusIdx = Math.min(_citySugFocusIdx + 1, filtered.length - 1);
    _renderCitySuggestions(e.target.value.trim());
  } else if (e.key === 'ArrowUp' && visible) {
    e.preventDefault();
    _citySugFocusIdx = Math.max(_citySugFocusIdx - 1, -1);
    _renderCitySuggestions(e.target.value.trim());
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const pick = _citySugFocusIdx >= 0 ? filtered[_citySugFocusIdx] : filtered[0];
    if (pick) _addCityChip(pick.city);
  } else if (e.key === 'Backspace' && !e.target.value && _selectedCities.length > 0) {
    // Remove last chip on backspace when input is empty
    _removeCityChip(_selectedCities[_selectedCities.length - 1]);
  } else if (e.key === 'Escape') {
    _hideCitySuggestions();
  }
};

// Close suggestions when clicking outside
document.addEventListener('click', e => {
  const strip = document.getElementById('city-filter-strip');
  const panel = document.getElementById('city-suggestions-panel');
  if (!strip?.contains(e.target) && !panel?.contains(e.target)) {
    _hideCitySuggestions();
  }
}, true);

/** Fetch /api/prices-by-city for all selected cities. */
async function _fetchByCity(barcode) {
  if (!barcode || _selectedCities.length === 0) return null;
  try {
    const params = new URLSearchParams({ barcode });
    for (const city of _selectedCities) params.append('city', city);
    const res = await fetch(`/api/prices-by-city?${params.toString()}`);
    if (!res.ok) return null;
    return await res.json();
  } catch (_) { return null; }
}

// Score how well a product name matches the search query
function matchScore(name, query) {
  const n = (name || '').trim().toLowerCase();
  const q = (query || '').trim().toLowerCase();
  if (!q) return 50;
  if (n === q) return 100;
  if (n.startsWith(q)) return n[q.length] === ' ' ? 90 : 85;
  const words = n.split(/\s+/);
  if (words[0] === q) return 88;
  if (words.includes(q)) return 75;
  if (n.includes(q)) return 60;
  const qWords = q.split(/\s+/);
  if (qWords.length > 1 && qWords.every(qw => words.some(w => w.startsWith(qw)))) return 40;
  return 10;
}

// Filter state – active (applied) and drawer (in-progress editing)
let _filterState = { chains: new Set(), officialOnly: false, matchQuality: 'all' };
// Chain-grouped data from last successful search
let _chainGroups = [];

function _normalizeResults(results) {
  // API v6 returns: { name, barcode, prices: [{chainName, storeName, displayPrice, price, unit, ...}] }
  // Also handles already-normalized items (stores[] present) so the function is idempotent.
  const normalized = results.map(r => {
    // If already normalized (stores[] present), pass through without remapping prices.
    if (Array.isArray(r.stores)) {
      return { name: r.name || '', brand: r.brand || '', size: r.size || '',
               image: r.image || '', barcode: r.barcode || '', stores: r.stores };
    }
    // Primary: r.prices[] from buildLayeredPrices (official / proxy / manual)
    const rawPrices = Array.isArray(r.prices) ? r.prices : [];
    const stores = rawPrices
      .map(p => ({
        store:               p.chainName || p.storeName || p.chain || '',
        storeName:           p.storeName || '',
        storeId:             p.storeId   || '',
        city:                p.city      || '',
        distanceKm:          p.distanceKm != null ? p.distanceKm : null,
        price:               parseFloat(p.displayPrice ?? p.price) || 0,
        unit:                p.unit || '',
        source:              p.source || '',
        override:            p.override || null,
        syncedAt:            p.syncedAt || null,
        fetchedAt:           p.fetchedAt || null,
        approximateLocation: p.approximateLocation === true,
      }))
      .filter(sp => sp.price > 0 && sp.store);
    return {
      name: r.name || '', brand: r.brand || '', size: r.size || '',
      image: r.image || '', barcode: r.barcode || '',
      stores
    };
  }).filter(r => r.name.length > 0);

  // De-duplicate by name
  const seen = new Set(), deduped = [];
  normalized.forEach(r => {
    const key = r.name.trim().toLowerCase().substring(0, 40);
    if (!seen.has(key)) { seen.add(key); deduped.push(r); }
    else {
      const ex = deduped.find(g => g.name.trim().toLowerCase().substring(0, 40) === key);
      if (ex) ex.stores.push(...r.stores);
    }
  });
  return deduped;
}

function _buildChainGroups(deduped, query) {
  const map = new Map();
  deduped.forEach(product => {
    const score = matchScore(product.name, query);
    product.stores.forEach(sp => {
      const chain = sp.store;
      if (!map.has(chain)) map.set(chain, { name: chain, products: [] });
      const existing = map.get(chain).products.find(
        p => p.product.name.trim().toLowerCase() === product.name.trim().toLowerCase()
      );
      if (!existing) {
        map.get(chain).products.push({ product, score, chainPrice: sp.price, unit: sp.unit, row: sp });
      } else if (comparePrices(sp, existing.row) < 0) {   // current before old, then cheapest
        existing.chainPrice = sp.price;
        existing.unit = sp.unit;
        existing.row  = sp;
      }
    });
  });
  map.forEach(g => g.products.sort((a, b) => b.score - a.score || a.chainPrice - b.chainPrice));
  return [...map.entries()]
    .sort((a, b) => b[1].products.length - a[1].products.length)
    .map(([, g]) => g);
}

function _applyFilter(groups) {
  return groups.map(group => {
    if (_filterState.chains.size > 0 && !_filterState.chains.has(group.name)) return null;
    let products = group.products;
    if (_filterState.matchQuality === 'good')  products = products.filter(p => p.score >= 60);
    if (_filterState.matchQuality === 'exact') products = products.filter(p => p.score >= 85);
    if (_filterState.officialOnly) products = products.filter(p => p.chainPrice > 0);
    return products.length ? { ...group, products } : null;
  }).filter(Boolean);
}

// Merge two result arrays (primary + broader candidates), deduplicating by barcode.
// Primary results take precedence. Products without a barcode pass through; name-level
// dedup happens downstream in _normalizeResults.
function _mergeByBarcode(primary, broader) {
  if (!broader?.length) return primary;
  const seen = new Set(primary.map(r => r.barcode).filter(Boolean));
  const extras = broader.filter(r => !r.barcode || !seen.has(r.barcode));
  return [...primary, ...extras];
}

// Rank merged candidates by matchScore against the original query and limit to n.
// Applied after merge+dedup so broader/weaker results are cut before weaker cherry matches.
// No-op when merged.length <= n (single-query path unchanged).
const _SEARCH_RESULT_LIMIT = 20; // mirrors API ranked.slice(0, 20)
function _limitMerged(results, query, limit = _SEARCH_RESULT_LIMIT) {
  if (results.length <= limit) return results;
  return [...results]
    .sort((a, b) => matchScore(b.name || '', query) - matchScore(a.name || '', query))
    .slice(0, limit);
}

function renderSearchResults(results, query) {
  const deduped = _normalizeResults(results);
  _chainGroups = _buildChainGroups(deduped, query);
  _filterState = { chains: new Set(), officialOnly: false, matchQuality: 'all' };

  const filterRow = document.getElementById('sr-filter-row');
  if (filterRow) filterRow.style.display = '';
  const badge = document.getElementById('sr-filter-badge');
  if (badge) { badge.textContent = '0'; badge.classList.remove('show'); }
  const btn = document.getElementById('sr-filter-btn');
  if (btn) btn.classList.remove('active');

  _updateFdChains();
  _renderChainGroups();
}

function _renderChainGroups() {
  const wrap = document.getElementById('price-content');
  const filtered = _applyFilter(_chainGroups);
  const total = filtered.reduce((s, g) => s + g.products.length, 0);

  const countEl = document.getElementById('sr-count');
  if (countEl) countEl.textContent = total > 0 ? `${total} מוצרים` : '';

  if (!filtered.length) {
    wrap.innerHTML = `<div class="search-hint"><div class="sh-icon">🔍</div>
      <p>לא נמצאו תוצאות</p><small>נסה להסיר פילטרים</small></div>`;
    wrap._groups = null;
    return;
  }

  let html = '';
  filtered.forEach(group => {
    const meta = CHAIN_META[group.name] || { color: '#7d8590', bg: '#161b22' };
    // Old prices are shown with a warning but never set the "from" price or a cheap/expensive badge.
    const prices = group.products.filter(p => !isOldPrice(p.row)).map(p => p.chainPrice).filter(Boolean);
    const minP = prices.length ? Math.min(...prices) : null;
    const maxP = prices.length ? Math.max(...prices) : null;

    html += `<div class="chain-group">
      <div class="chain-group-header" style="color:${meta.color}">
        <div class="chain-dot" style="background:${meta.color}"></div>
        <div class="chain-name">${esc(group.name)}</div>
        <div class="chain-count">${group.products.length} מוצרים</div>
        ${minP ? `<div class="chain-min-price">מ-₪${minP.toFixed(2)}</div>` : ''}
      </div>
      <div class="chain-row">`;

    group.products.forEach((item, i) => {
      const { product, chainPrice, unit } = item;
      const isOld   = isOldPrice(item.row);
      const isBest  = !isOld && chainPrice && prices.length > 1 && chainPrice === minP;
      const isWorst = !isOld && chainPrice && prices.length > 1 && chainPrice === maxP && maxP !== minP;

      html += `<div class="pc2" onclick="openProductModal(${_jsAttr(group.name)},${i})"
          style="border-color:${meta.color}33">
        ${isBest  ? `<div class="pc2-badge">🏆 זול</div>` : ''}
        ${isWorst ? `<div class="pc2-badge worst">יקר</div>` : ''}
        ${product.image
          ? `<img class="pc2-img" src="${esc(product.image)}" onerror="this.style.display='none'" loading="lazy">`
          : `<div class="pc2-img-ph">🛍</div>`}
        <div class="pc2-name">${esc(product.name)}</div>
        ${product.brand ? `<div class="pc2-brand">${esc(product.brand)}</div>` : ''}
        <div class="pc2-price">${chainPrice ? `₪${chainPrice.toFixed(2)}` : '—'}</div>
        ${unit ? `<div class="pc2-unit">${esc(unit)}</div>` : ''}
        ${chainPrice ? oldPriceBadge(item.row) : ''}
      </div>`;
    });

    html += `</div></div>`;
  });

  wrap.innerHTML = html;
  wrap._groups = null; // chain mode — legacy _groups not used
}

// ── FILTER DRAWER ─────────────────────────────────────────────────────

function _updateFdChains() {
  const container = document.getElementById('fd-chains');
  if (!container) return;
  container.innerHTML = _chainGroups.map(g => {
    const meta = CHAIN_META[g.name] || { color: '#7d8590' };
    return `<button class="fd-chip" data-chain="${esc(g.name)}"
      onclick="fdToggleChain(this,${_jsAttr(g.name)})">${esc(g.name)}</button>`;
  }).join('');
}

function _syncFdUI() {
  document.querySelectorAll('#fd-chains .fd-chip').forEach(btn => {
    btn.classList.toggle('on',
      _filterState.chains.size === 0 || _filterState.chains.has(btn.dataset.chain));
  });
  document.querySelectorAll('#fd-quality .fd-chip').forEach(btn => {
    btn.classList.toggle('on', btn.dataset.q === _filterState.matchQuality);
  });
  const offEl = document.getElementById('fd-official-only');
  if (offEl) offEl.checked = _filterState.officialOnly;
}

window.openFilterDrawer = function() {
  _syncFdUI();
  document.getElementById('fd-overlay').classList.add('show');
  document.getElementById('fd-drawer').classList.add('show');
  document.body.classList.add('sheet-open');
};
window.closeFilterDrawer = function() {
  document.getElementById('fd-overlay').classList.remove('show');
  document.getElementById('fd-drawer').classList.remove('show');
  document.body.classList.remove('sheet-open');
};
window.fdToggleChain = function(btn, chain) {
  if (_filterState.chains.has(chain)) {
    _filterState.chains.delete(chain);
  } else {
    _filterState.chains.add(chain);
  }
  if (_filterState.chains.size === _chainGroups.length) _filterState.chains.clear();
  _syncFdUI();
};
window.fdQuality = function(btn) {
  _filterState.matchQuality = btn.dataset.q;
  _syncFdUI();
};
window.clearFilters = function() {
  _filterState = { chains: new Set(), officialOnly: false, matchQuality: 'all' };
  _syncFdUI();
};
window.applyFilters = function() {
  const offEl = document.getElementById('fd-official-only');
  if (offEl) _filterState.officialOnly = offEl.checked;

  let count = 0;
  if (_filterState.chains.size > 0) count++;
  if (_filterState.officialOnly) count++;
  if (_filterState.matchQuality !== 'all') count++;

  const badge = document.getElementById('sr-filter-badge');
  if (badge) { badge.textContent = count; badge.classList.toggle('show', count > 0); }
  const fbtn = document.getElementById('sr-filter-btn');
  if (fbtn) fbtn.classList.toggle('active', count > 0);

  closeFilterDrawer();
  _renderChainGroups();
};

// ── PRODUCT MODAL ─────────────────────────────────────────────────────

let _pmChainName = '', _pmProducts = [], _pmIndex = 0;
let _pmSwipeStartX = 0, _pmSwipeStartY = 0;

window.openProductModal = function(chainName, productIndex) {
  const filtered = _applyFilter(_chainGroups);
  const group = filtered.find(g => g.name === chainName);
  if (!group) return;
  _pmChainName = chainName;
  _pmProducts  = group.products;
  _pmIndex     = productIndex;

  const overlay = document.getElementById('pm-overlay');
  const sheet   = document.getElementById('pm-sheet');
  overlay.classList.add('show');
  document.body.classList.add('sheet-open');
  sheet.scrollTop = 0;
  _renderProductModal();

  sheet.addEventListener('touchstart', _pmTouchStart, { passive: true });
  sheet.addEventListener('touchend',   _pmTouchEnd,   { passive: true });
};

window.closeProductModal = function() {
  const overlay = document.getElementById('pm-overlay');
  const sheet   = document.getElementById('pm-sheet');
  overlay.classList.remove('show');
  document.body.classList.remove('sheet-open');
  sheet.removeEventListener('touchstart', _pmTouchStart);
  sheet.removeEventListener('touchend',   _pmTouchEnd);
};

function _pmTouchStart(e) {
  _pmSwipeStartX = e.changedTouches[0].clientX;
  _pmSwipeStartY = e.changedTouches[0].clientY;
}
function _pmTouchEnd(e) {
  const dx = e.changedTouches[0].clientX - _pmSwipeStartX;
  const dy = e.changedTouches[0].clientY - _pmSwipeStartY;
  if (Math.abs(dy) > Math.abs(dx) || Math.abs(dx) < 45) return;
  // RTL: swipe right → previous (higher index in visual RTL), swipe left → next
  if (dx < -45 && _pmIndex < _pmProducts.length - 1) { _pmIndex++; _renderProductModal(); }
  else if (dx > 45 && _pmIndex > 0)                   { _pmIndex--; _renderProductModal(); }
}

function _renderProductModal() {
  const posEl = document.getElementById('pm-pos');
  if (posEl) posEl.textContent = _pmProducts.length > 1
    ? `${_pmIndex + 1} / ${_pmProducts.length}` : '';

  const item = _pmProducts[_pmIndex];
  if (!item) return;
  const { product } = item;

  // Cross-chain prices sorted cheapest first (one entry per chain from search results)
  const allPrices = product.stores
    .filter(s => s.price > 0)
    .sort((a, b) => comparePrices(a, b));
  const { min: minPrice, max: maxPrice } = summarizePrices(allPrices);   // current prices only

  // Price spread header
  const modalSpread = (allPrices.length > 1 && maxPrice > minPrice)
    ? `<div style="display:flex;align-items:center;gap:7px;padding:6px 10px;background:var(--card2);border-radius:9px;margin-bottom:9px;font-size:12px;flex-wrap:wrap">
         <span style="color:var(--green);font-weight:800">₪${minPrice.toFixed(2)}</span>
         <span style="color:var(--muted)">→</span>
         <span style="color:var(--red);font-weight:800">₪${maxPrice.toFixed(2)}</span>
         <span style="color:var(--muted);font-size:11px;margin-right:auto">חיסכון <strong style="color:var(--accent)">₪${(maxPrice-minPrice).toFixed(2)}</strong></span>
       </div>`
    : '';

  const pricesHtml = allPrices.length
    ? modalSpread + allPrices.map(s => {
        const isBest = s.price === minPrice && !isOldPrice(s);
        const m2 = CHAIN_META[s.store] || { color: '#7d8590' };
        // Show storeName (sub-brand) when available and different from chain name
        const label = (s.storeName && s.storeName !== s.store) ? esc(s.storeName) : esc(s.store);
        const metaParts = [];
        if (s.city) metaParts.push(esc(s.city));
        if (s.distanceKm != null) metaParts.push(`📍 ${esc(s.distanceKm)} ק"מ`);
        const staleBadge   = oldPriceBadge(s);
        const approxBadge  = s.approximateLocation ? `<span class="approx-badge">📍 מיקום משוער</span>` : '';
        return `<div class="spr${isBest ? ' best' : ''}">
          <div style="flex:1;min-width:0">
            <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap">
              <span class="spr-name" style="color:${m2.color}">${label}</span>
              ${isBest ? `<span class="best-badge">הכי זול 🏆</span>` : ''}
              ${staleBadge}${approxBadge}
            </div>
            ${metaParts.length ? `<div style="font-size:10px;color:var(--muted);margin-top:1px">${metaParts.join(' · ')}</div>` : ''}
          </div>
          <span class="spr-price" style="flex-shrink:0;margin-right:8px">₪${s.price.toFixed(2)}${s.unit ? ` / ${esc(s.unit)}` : ''}</span>
        </div>`;
      }).join('')
    : `<div class="spr no-data" style="justify-content:center;font-size:12px">אין מחירים רשמיים</div>`;

  const nearbySection = (_nearbyMode && product.barcode) ? `
    <div class="pm-sec-label" style="margin-top:14px">
      📍 סניפים קרובים · ${_nearbyRadius} ק"מ
    </div>
    <div id="pm-nearby" class="store-prices">
      ${NEARBY_COORDS_READY
        ? `<div style="text-align:center;padding:14px;color:var(--muted);font-size:12px">
             <div class="spin" style="width:18px;height:18px;border-width:2px;margin:0 auto 6px"></div>
             טוען...
           </div>`
        : `<div style="text-align:center;padding:14px 18px;color:var(--muted);font-size:12px;line-height:1.5">
             📍 סינון לפי מיקום אינו זמין עדיין<br>
             <span style="font-size:11px">קואורדינטות סניפים בתהליך איסוף — בקרוב</span>
           </div>`}
    </div>` : '';

  document.getElementById('pm-body').innerHTML = `
    <div class="pm-img-row">
      ${product.image
        ? `<img class="pm-img" src="${esc(product.image)}" onerror="this.style.display='none'" loading="lazy">`
        : `<div class="pm-img-ph">🛍</div>`}
    </div>
    <div class="pm-name">${esc(product.name)}</div>
    <div class="pm-sub">${[product.brand, product.size].filter(Boolean).map(esc).join(' · ')}</div>
    <div class="pm-sec-label">מחירים לפי רשת</div>
    <div class="store-prices">${pricesHtml}</div>
    ${nearbySection}
    ${(_selectedCities.length > 0 && product.barcode) ? `
      <div class="city-sec-label">🏙 סניפים ב${esc(_selectedCities.join(' / '))}</div>
      <div id="pm-city" style="padding:0 14px 4px">
        <div style="text-align:center;padding:12px;color:var(--muted);font-size:12px">
          <div class="spin" style="width:16px;height:16px;border-width:2px;margin:0 auto 4px"></div>
          טוען...
        </div>
      </div>` : ''}
    <button class="pm-add-btn" onclick="_pmAddToList()">➕ הוסף לרשימה</button>
    <button class="pm-detail-btn" onclick="_pmShowDetail()">השוואה מפורטת ←</button>
    ${_pmProducts.length > 1 ? `<div class="pm-swipe-hint">← החלק לניווט בין מוצרים →</div>` : ''}
  `;

  // Async-populate city filter section
  if (_selectedCities.length > 0 && product.barcode) {
    _fetchByCity(product.barcode).then(data => {
      const el = document.getElementById('pm-city');
      if (!el) return;
      if (!data || !data.results || !data.results.length) {
        el.innerHTML = `<div style="text-align:center;padding:12px;color:var(--muted);font-size:12px">
          אין מחירים זמינים בערים שנבחרו</div>`;
        return;
      }
      el.innerHTML = data.results.slice(0, 12).map((r, i) => {
        const meta      = CHAIN_META[r.chainName] || { color: '#7d8590' };
        const isBest    = i === 0 && !isOldPrice(r);
        const name      = r.storeName || `סניף ${r.storeId}`;
        const subName   = r.subChainName && r.subChainName !== r.chainName ? r.subChainName : '';
        const addrLine  = [subName, r.address].filter(Boolean).join(' · ');
        const age       = r.syncedAt && !isOldPrice(r)
          ? Math.round((Date.now() - new Date(r.syncedAt).getTime()) / 3600000) + 'ש׳'
          : '';
        return `<div class="city-row${isBest ? ' best' : ''}">
          <div class="city-dot" style="background:${meta.color}"></div>
          <div class="city-info">
            ${isBest ? `<div class="city-trophy">🏆 הכי זול בעיר</div>` : ''}
            <div class="city-chain" style="color:${meta.color}">${esc(r.chainName)}</div>
            <div class="city-store">${esc(name)}${r.city ? ' · ' + esc(r.city) : ''}</div>
            ${addrLine ? `<div class="city-store" style="font-size:10px">${esc(addrLine)}</div>` : ''}
          </div>
          <div class="city-right">
            <div class="city-price">₪${r.price.toFixed(2)}</div>
            <div class="city-meta">סניף ${esc(String(r.storeId))}${age ? ' · ' + age : ''}</div>
            ${oldPriceBadge(r)}
          </div>
        </div>`;
      }).join('');
    });
  }

  // Async-populate the nearby section (skipped entirely until coordinate enrichment lands)
  if (NEARBY_COORDS_READY && _nearbyMode && product.barcode) {
    if (!_hasLoc()) {
      const el = document.getElementById('pm-nearby');
      if (el) el.innerHTML = `<div class="spr no-data" style="justify-content:center;font-size:12px">
        יש לבחור מיקום לסינון קרוב 📍</div>`;
    } else {
      _fetchNearby(product.barcode).then(data => {
        const el = document.getElementById('pm-nearby');
        if (!el) return;
        if (!data || !data.results || !data.results.length) {
          el.innerHTML = `<div class="spr no-data" style="justify-content:center;font-size:12px">
            אין סניפים עם מחיר בטווח ${_nearbyRadius} ק"מ</div>`;
          return;
        }
        el.innerHTML = data.results.slice(0, 10).map((r, i) => {
          const meta   = CHAIN_META[r.chainName] || { color: '#7d8590' };
          const isBest = i === 0 && !isOldPrice(r);
          const name   = r.storeName || `סניף ${r.storeId}`;
          const age    = r.syncedAt && !isOldPrice(r)
            ? Math.round((Date.now() - new Date(r.syncedAt).getTime()) / 3600000) + 'ש׳'
            : '';
          return `<div class="nb-row${isBest ? ' best' : ''}">
            <div class="nb-dot" style="background:${meta.color}"></div>
            <div class="nb-info">
              ${isBest ? `<div class="nb-trophy">🏆 הכי זול קרוב</div>` : ''}
              <div class="nb-chain" style="color:${meta.color}">${esc(r.chainName)}</div>
              <div class="nb-store">${esc(name)}${r.city ? ' · ' + esc(r.city) : ''}</div>
            </div>
            <div class="nb-right">
              <div class="nb-price">₪${r.price.toFixed(2)}</div>
              <div class="nb-dist">${esc(r.distanceKm)} ק"מ${age ? ' · ' + age : ''}</div>
              ${oldPriceBadge(r)}
            </div>
          </div>`;
        }).join('');
      });
    }
  }
}

window._pmAddToList = function() {
  const item = _pmProducts[_pmIndex];
  if (!item) return;
  const name = item.product.name;
  if (!groupId) { toast('💡 בחר קבוצה תחילה'); return; }

  // Duplicate detection — same as addItem: increment qty instead of new row
  const existing = findExistingListItem(name, item.product.barcode || null);
  if (existing) {
    const newQty = (existing.qty || 1) + 1;
    update(ref(db, `groups/${groupId}/items/${existing.id}`), { qty: newQty });
    toast(`➕ ${name} × ${newQty}`);
    closeProductModal();
    return;
  }

  const m = myProfile || {};
  const newRef = push(ref(db, `groups/${groupId}/items`));
  set(newRef, {
    name, qty: 1, bought: false, fav: false,
    barcode: item.product.barcode || null,
    addedByUserId:      myId,
    addedByDisplayName: myName,
    addedByAvatarType:  m.avatarType  || 'emoji',
    addedByAvatarValue: m.avatarValue || '👤',
    addedByAvatarEmoji: m.avatarEmoji || null,
    addedAt: Date.now(), ts: Date.now(),
  });
  if (typeof logActivity === 'function') logActivity('item_added', newRef.key, name);
  toast(`✅ ${name} נוסף לרשימה`);
  closeProductModal();
};

window._pmShowDetail = function() {
  const item = _pmProducts[_pmIndex];
  if (!item) return;
  selectedProduct = item.product;
  _currentScanProduct = selectedProduct;
  closeProductModal();
  window.showProductPricesEnhanced(selectedProduct);
};


function showProductPrices(product){
  const wrap = document.getElementById('price-content');
  const STORE_LIST = ['שופרסל','רמי לוי','ויקטורי','יינות ביתן','מחסני להב','אושר עד'];
  const relevant = STORE_LIST.filter(s => activeStores.has(s));

  const storesHTML = STORE_LIST.map(s=>
    `<button class="store-chip${activeStores.has(s)?' on':''}" onclick="toggleStore('${s}')">${s}</button>`
  ).join('');

  // Build price map
  const priceMap = {};
  product.stores.forEach(s => { if (!priceMap[s.store] || comparePrices(s, priceMap[s.store]) < 0) priceMap[s.store] = s; });

  const relevantPrices = relevant.map(s => ({store:s, price:priceMap[s]?.price||null, old:!!priceMap[s] && isOldPrice(priceMap[s]), row:priceMap[s]}));
  const withPrice = relevantPrices.filter(r=>r.price!==null && !r.old);
  const minPrice = withPrice.length ? Math.min(...withPrice.map(r=>r.price)) : null;
  const maxPrice = withPrice.length ? Math.max(...withPrice.map(r=>r.price)) : null;
  const savings = (minPrice && maxPrice && maxPrice>minPrice) ? (maxPrice-minPrice).toFixed(2) : null;

  const pricesHTML = relevantPrices.map(r => {
    const isBest = r.price!==null && !r.old && r.price===minPrice && withPrice.length>1;
    const isWorst = r.price!==null && !r.old && r.price===maxPrice && withPrice.length>1 && r.price!==minPrice;
    const storeKey = r.store.replace(/\s/g,'_');
    if (r.price !== null) {
      return `<div class="spr${isBest?' best':''}">
        <span class="spr-name">${r.store}</span>
        <span style="display:flex;align-items:center;gap:5px">
          ${oldPriceBadge(r.row)}
          ${isBest?'<span class="best-badge">הכי זול 🏆</span>':''}
          ${isWorst?'<span style="font-size:9px;background:rgba(248,113,113,.15);color:var(--red);border-radius:4px;padding:1px 5px;font-weight:700">הכי יקר</span>':''}
          <span class="spr-price">₪${r.price.toFixed(2)}</span>
        </span>
      </div>`;
    } else {
      return `<div class="spr no-data" style="gap:8px">
        <span class="spr-name" style="flex-shrink:0">${r.store}</span>
        <span style="display:flex;align-items:center;gap:5px;flex:1;justify-content:flex-end;direction:ltr">
          <span style="font-size:13px;font-weight:700;color:var(--accent);flex-shrink:0">₪</span>
          <input type="number" id="mp-${storeKey}" placeholder="0.00"
            step="0.01" min="0"
            style="width:80px;background:var(--card);border:1px solid var(--border);
              border-radius:8px;padding:4px 8px;color:var(--text);font-family:'Rubik',sans-serif;
              font-size:12px;text-align:left;outline:none;direction:ltr">
          <button onclick="saveManualPrice('${r.store}','mp-${storeKey}')"
            style="background:var(--accent);color:#fff;border:none;border-radius:7px;
              padding:4px 10px;font-family:'Rubik',sans-serif;font-size:11px;font-weight:700;cursor:pointer;">
            שמור
          </button>
        </span>
      </div>`;
    }
  }).join('');

  let html = `
  <button onclick="backToResults()" style="background:transparent;border:none;color:var(--muted);font-family:'Rubik',sans-serif;font-size:13px;font-weight:600;cursor:pointer;padding:4px 0 8px;display:flex;align-items:center;gap:4px;">
    ← חזרה לתוצאות
  </button>

  <div class="compare-card">
    <div style="display:flex;gap:10px;align-items:center;margin-bottom:12px">
      ${product.image
        ? `<img class="product-img" src="${esc(product.image)}" onerror="this.style.display='none'" loading="lazy">`
        : `<div class="product-img-placeholder">🛍</div>`}
      <div>
        <div style="font-size:14px;font-weight:700">${esc(product.name)}</div>
        ${product.brand?`<div style="font-size:11px;color:var(--muted)">${esc(product.brand)}</div>`:''}
        ${product.size?`<div style="font-size:11px;color:var(--muted)">${esc(product.size)}</div>`:''}
      </div>
    </div>

    <div class="price-ctrl" style="margin-bottom:10px">
      <div class="price-ctrl-title">⚙️ חנויות להשוואה</div>
      <div class="radius-row">
        <label>רדיוס</label>
        <input type="range" min="1" max="50" value="${priceRadius}" oninput="setRadius(this.value)">
        <span class="radius-val" id="radius-val">${priceRadius} ק"מ</span>
      </div>
      <div class="stores-row">${storesHTML}</div>
    </div>

    <div class="store-prices">${pricesHTML}</div>

    ${savings ? `<div class="savings-bar">💰 חיסכון פוטנציאלי: ₪${savings} בקנייה בחנות הזולה</div>` : ''}
  </div>

  <div style="padding:8px 0 4px;font-size:11px;color:var(--muted);text-align:center">
    מחירים מהאתרים הרשמיים של הרשתות. מחיר ישן מסומן בתאריך העדכון שלו
  </div>`;

  wrap.innerHTML = html;
  wrap._groups = null; // cleared, use backToResults to restore
}

window.backToResults = function(){
  if (_chainGroups.length > 0) {
    // Restore chain-grouped view without re-fetching
    const filterRow = document.getElementById('sr-filter-row');
    if (filterRow) filterRow.style.display = '';
    _renderChainGroups();
  } else if (lastSearchQuery) {
    searchPrices();
  }
};

window.saveManualPrice = function(storeName, inputId) {
  const val = parseFloat(document.getElementById(inputId)?.value);
  if (!val || val <= 0) { toast('⚠️ הכנס מחיר תקין'); return; }
  if (!selectedProduct) return;
  // Add to product stores
  const existing = selectedProduct.stores.find(s => s.store === storeName);
  if (existing) { existing.price = val; existing.source = 'manual'; existing.submittedAt = new Date().toISOString(); }
  else selectedProduct.stores.push({ store: storeName, price: val, unit: '', source: 'manual', submittedAt: new Date().toISOString() });
  showProductPrices(selectedProduct);
  toast('💰 מחיר נשמר!');
};

function renderManualFallback(query, product){
  const STORE_LIST = ['שופרסל','רמי לוי','ויקטורי','יינות ביתן','מחסני להב','אושר עד'];
  const storeInputs = STORE_LIST.map(s=>`
    <div class="spr">
      <span class="spr-name">${s}</span>
      <div style="display:flex;align-items:center;gap:4px;direction:ltr">
        <span style="font-size:13px;font-weight:700;color:var(--accent);flex-shrink:0">₪</span>
        <input class="pi" type="number" id="manual-${s.replace(/\s/g,'_')}"
          placeholder="0.00" step="0.01" min="0"
          style="width:80px;text-align:left;padding-right:4px">
      </div>
    </div>`).join('');

  // Product header with image
  const imgHTML = (product?.image)
    ? `<img class="product-img" src="${esc(product.image)}" onerror="this.style.display='none'" loading="lazy">`
    : `<div class="product-img-placeholder">🛍</div>`;

  const name    = product?.name  || query;
  const brand   = product?.brand || '';
  const size    = product?.size  || '';
  const barcode = product?.barcode || '';

  return `<div class="compare-card">
    <div style="display:flex;gap:12px;align-items:center;margin-bottom:12px">
      ${imgHTML}
      <div>
        <div style="font-size:14px;font-weight:700">${esc(name)}</div>
        ${brand ? `<div style="font-size:11px;color:var(--muted)">${esc(brand)}</div>` : ''}
        ${size  ? `<div style="font-size:11px;color:var(--muted)">${esc(size)}</div>`  : ''}
        ${barcode ? `<div style="font-size:10px;color:var(--muted);margin-top:2px">ברקוד: ${esc(barcode)}</div>` : ''}
      </div>
    </div>
    <div style="font-size:11px;color:var(--muted);margin-bottom:10px;background:var(--card2);
      border-radius:8px;padding:8px;text-align:center">
      📝 לא נמצאו מחירים רשמיים — הכנס ידנית:
    </div>
    <div class="store-prices">${storeInputs}</div>
    <button onclick="saveManualPrices(${_jsAttr(query)})" 
      style="margin-top:10px;width:100%;background:var(--accent);color:#fff;border:none;
        border-radius:10px;padding:10px;font-family:'Rubik',sans-serif;font-size:14px;font-weight:700;cursor:pointer;">
      💾 שמור מחירים
    </button>
  </div>`;
}

window.saveManualPrices = function(query){
  toast('💰 מחירים נשמרו!');
};

function renderPrices(){
  if(curTab!=='price') return;
  renderQuickItems();
  const wrap = document.getElementById('price-content');
  if(!lastSearchQuery){
    const pending = Object.values(items).filter(i=>!i.bought);
    wrap.innerHTML = `<div class="search-hint">
      <div class="sh-icon">🔍</div>
      <p>חפש מוצר להשוואת מחירים</p>
      <small>המחירים נטענים מאתרי הסופרמרקטים בזמן אמת</small>
    </div>`;
  }
}

window.openMembers=function(){
  document.getElementById('modal-code').textContent=groupId;
  document.getElementById('members-list').innerHTML=dedupMembers(Object.values(members)).map(m=>`
    <div class="member-row">
      <div class="member-av">${esc((m.name||m.displayName||'?').charAt(0))}</div>
      <div><div class="member-name">${esc(m.name)}</div>
        <div class="member-sub">${m.id===myId?'👤 זה אתה':'חבר קבוצה'}</div></div>
    </div>`).join('');
  document.getElementById('members-overlay').classList.add('show');
};

// RG-03: every share creates a NEW single-use invitation (72 h). The token travels only in
// the link's #fragment and is never logged or stored by this app.
window.copyCode = async function() {
  if (!db || !groupId || !myId) { toast('⚠️ אין קבוצה פעילה'); return; }
  let inviteUrl;
  try {
    const token = newInviteToken();
    const record = buildInviteRecord({ groupId, groupName, uid: myId }), put = rec => set(ref(db, `${INVITE_ROOT}/${token}`), rec);
    await put({ ...record, at: serverTimestamp() }).catch(e => { if (!_isDenied(e)) throw e; return put(record); });   // second try: rules without `at`
    inviteUrl = inviteLink(location.origin, token);
  } catch (e) {
    console.error('[invite] create_failed:', _isDenied(e) ? 'PERMISSION_DENIED' : 'error');
    toast(_isDenied(e) ? INVITE_MSG.lost : 'לא הצלחנו ליצור הזמנה — נסה שוב');
    return;
  }
  const shareTitle = `הצטרף לקבוצה "${groupName}" 🛒`;
  const shareText  = 'קישור אישי להצטרפות לרשימת הקניות המשותפת (לאדם אחד, תקף ל-72 שעות)';

  if (navigator.share) {
    navigator.share({ title: shareTitle, text: shareText, url: inviteUrl })
      .catch(err => {
        // AbortError = user dismissed the native share sheet — no action needed
        if (err.name !== 'AbortError') {
          navigator.clipboard.writeText(inviteUrl)
            .then(() => toast('🔗 קישור הועתק!'))
            .catch(() => _copyFallback(inviteUrl));
        }
      });
  } else {
    navigator.clipboard.writeText(inviteUrl)
      .then(() => toast('🔗 קישור הוזמנה הועתק!'))
      .catch(() => _copyFallback(inviteUrl));
  }
};

function _copyFallback(text) {
  const el = document.createElement('input');
  el.value = text;
  el.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
  document.body.appendChild(el);
  el.select();
  try { document.execCommand('copy'); toast('🔗 קישור הוזמנה הועתק!'); }
  catch (_) { toast('העתק ידנית: ' + text); }
  document.body.removeChild(el);
}

// RG-03: detect #invite=<token> (fragment: never sent to the server or in a Referer) at page
// load. The token is kept in memory only and the address bar is cleaned immediately. An old
// ?join=NNNNNN link is recognised only to tell the user to ask for a new invitation.
// Must run before onAuthStateChanged so it is ready when the app decides which screen to show.
(function _handleInviteParam() {
  try {
    const found = inviteFromLocation(location);
    if (found.kind === 'none') return;
    if (found.kind === 'token') window._pendingInviteToken = found.token;
    else window._legacyJoinLink = true;
    history.replaceState({}, '', location.pathname); // clean URL (drops ?query and #fragment), no reload
  } catch (_) {}
})();

window.openShare=function(){
  const pending=Object.values(items).filter(i=>!i.bought);
  const bought=Object.values(items).filter(i=>i.bought);
  let text=`🛒 רשימת קניות — ${groupName}\n${'─'.repeat(22)}\n\n`;
  if(pending.length){text+='📋 לקנות:\n';pending.forEach(i=>{text+=`${i.fav?'⭐ ':'• '}${i.name}  ×${formatQty(i)}\n`});}
  if(bought.length){text+='\n✅ כבר קניתי:\n';bought.forEach(i=>{text+=`✓ ${i.name}  ×${formatQty(i)}\n`});}
  if(!Object.keys(items).length)text+='(הרשימה ריקה)';
  document.getElementById('share-box').textContent=text;
  document.getElementById('share-overlay').classList.add('show');
};

window.doShare=function(){
  const text=document.getElementById('share-box').textContent;
  if(navigator.share){navigator.share({title:'רשימת קניות',text});closeOL2('share-overlay');return;}
  navigator.clipboard.writeText(text).then(()=>{closeOL2('share-overlay');toast('📋 הועתק!')});
};

window.closeOL=function(e,id){if(e.target===document.getElementById(id))closeOL2(id)};
window.closeOL2=function(id){
  if(id==='recovery-overlay'){_accountUi.close();return;}   // asks first when a code is on the screen (also the phone's Back button)
  document.getElementById(id).classList.remove('show');
};

window.toast=function(msg){
  const t=document.getElementById('toast');
  t.textContent=msg;t.classList.add('show');
  clearTimeout(window._toastT);
  window._toastT=setTimeout(()=>t.classList.remove('show'),2200);
};

// ── App-style confirmation dialog (FS-UX-DIALOG-001) ─────────────────────────
// Replaces native confirm(), which shows the browser hostname and breaks the app
// look. Reuses the existing .confirm-modal-* bottom-sheet styles (styles.css) and
// builds its own markup on first use, so no index.html change is needed.
// Resolves true ONLY via the confirm button; the cancel button, backdrop tap and
// Escape all resolve false. Each dialog settles exactly once, so a rapid double
// tap on confirm cannot run the caller's action twice.
let _appConfirmSettle = null;
function appConfirm({ title, body = '', confirmLabel, cancelLabel = 'ביטול', icon = '' }) {
  if (_appConfirmSettle) _appConfirmSettle(false);   // a newer dialog supersedes an open one
  let ov = document.getElementById('app-confirm-overlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'app-confirm-overlay';
    ov.className = 'confirm-modal-overlay';
    ov.style.zIndex = '1200';                          // above sheets/overlays (ip-preview is 950)
    ov.setAttribute('dir', 'rtl');
    ov.innerHTML = `<div class="confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="app-confirm-title" aria-describedby="app-confirm-body">
        <div class="confirm-modal-handle"></div>
        <div class="confirm-modal-icon" id="app-confirm-icon"></div>
        <div class="confirm-modal-title" id="app-confirm-title"></div>
        <div id="app-confirm-body" style="font-size:14px;color:var(--muted);text-align:center;white-space:pre-line;line-height:1.5;margin-bottom:20px"></div>
        <div class="confirm-btns">
          <button type="button" class="confirm-btn-cancel" id="app-confirm-cancel"></button>
          <button type="button" class="confirm-btn-delete" id="app-confirm-ok"></button>
        </div>
      </div>`;
    document.body.appendChild(ov);
  }
  const iconEl    = document.getElementById('app-confirm-icon');
  const cancelBtn = document.getElementById('app-confirm-cancel');
  const okBtn     = document.getElementById('app-confirm-ok');
  // textContent only — titles/bodies may contain user data (e.g. group names)
  iconEl.textContent = icon;
  iconEl.style.display = icon ? '' : 'none';
  document.getElementById('app-confirm-title').textContent = title;
  document.getElementById('app-confirm-body').textContent  = body;
  cancelBtn.textContent = cancelLabel;
  okBtn.textContent     = confirmLabel;

  return new Promise(resolve => {
    let done = false;
    const onKey      = e => { if (e.key === 'Escape') settle(false); };
    const onBackdrop = e => { if (e.target === ov) settle(false); };
    const onCancel   = () => settle(false);
    const onOk       = () => settle(true);
    function settle(value) {
      if (done) return;
      done = true;
      if (_appConfirmSettle === settle) _appConfirmSettle = null;
      ov.classList.remove('show');
      document.removeEventListener('keydown', onKey);
      ov.removeEventListener('click', onBackdrop);
      cancelBtn.removeEventListener('click', onCancel);
      okBtn.removeEventListener('click', onOk);
      resolve(value);
    }
    _appConfirmSettle = settle;
    document.addEventListener('keydown', onKey);
    ov.addEventListener('click', onBackdrop);
    cancelBtn.addEventListener('click', onCancel);
    okBtn.addEventListener('click', onOk);
    ov.classList.add('show');
    try { cancelBtn.focus(); } catch (_) {}            // safe default focus
  });
}
window.appConfirm = appConfirm;


// ══════════════════════════════════════════════════
// PROFILE & AVATAR SYSTEM
// ══════════════════════════════════════════════════

const EMOJIS = ['🛒','🍎','🥛','🧀','🥚','🍞','☕','🍋','🍇','🥕',
  '🧅','🥦','🐔','🐟','🦁','🐯','🐻','🦊','🐼','🐸',
  '😀','😎','🤩','🥳','🎉','⭐','🌟','💪','🏃','👨‍👩‍👧'];

const CARTOONS = [
  {id:'c01',e:'👨'},  {id:'c02',e:'👩'},  {id:'c03',e:'👴'},  {id:'c04',e:'👵'},
  {id:'c05',e:'👦'},  {id:'c06',e:'👧'},  {id:'c07',e:'🧑'},  {id:'c08',e:'👱'},
  {id:'c09',e:'🧔'},  {id:'c10',e:'👲'},  {id:'c11',e:'🧕'},  {id:'c12',e:'👮'},
  {id:'c13',e:'🕵️'}, {id:'c14',e:'👩‍🍳'},{id:'c15',e:'🧑‍🚀'},{id:'c16',e:'🧑‍🎨'},
];

let _profileAvatar = { type: 'emoji', value: '🛒' };

function renderProfileSetup() {
  // Emoji grid
  const eg = document.getElementById('emoji-grid');
  if (eg) eg.innerHTML = EMOJIS.map(e =>
    `<button class="emoji-btn" onclick="pickEmoji('${e}')">${e}</button>`).join('');
  // Cartoon grid
  const cg = document.getElementById('cartoon-grid');
  if (cg) cg.innerHTML = CARTOONS.map(c =>
    `<button class="cartoon-btn" onclick="pickCartoon('${c.id}','${c.e}')">${c.e}</button>`).join('');
}

window.showAvatarPanel = function(type) {
  document.getElementById('emoji-panel').style.display   = type==='emoji'   ? 'block' : 'none';
  document.getElementById('cartoon-panel').style.display = type==='cartoon' ? 'block' : 'none';
};

window.pickEmoji = function(emoji) {
  _profileAvatar = { type: 'emoji', value: emoji };
  updateProfilePreview();
  document.querySelectorAll('.emoji-btn').forEach(b => b.classList.toggle('sel', b.textContent===emoji));
};

window.pickCartoon = function(id, emoji) {
  _profileAvatar = { type: 'cartoon', value: id, emoji };
  updateProfilePreview();
  document.querySelectorAll('.cartoon-btn').forEach(b => b.classList.toggle('sel', b.textContent===emoji));
};

window.triggerPhotoUpload = function(source) {
  document.getElementById(source==='camera' ? 'camera-input' : 'gallery-input').click();
};

window.handlePhotoUpload = async function(input) {
  const file = input.files[0];
  if (!file) return;
  if (file.size > 5*1024*1024) { toast('⚠️ תמונה גדולה מדי (מקס 5MB)'); return; }
  // Compress to canvas
  let url;
  try { url = await compressImage(file, 200); } catch (_) { toast(AVATAR_TOO_LARGE); return; }
  _profileAvatar = { type: 'photo', value: url };
  updateProfilePreview();
};

async function compressImage(file, maxPx) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onerror = img.onerror = () => reject(new Error('image_unreadable'));
    reader.onload = e => {
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const ratio = Math.min(maxPx/img.width, maxPx/img.height, 1);
        canvas.width = img.width * ratio; canvas.height = img.height * ratio;
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

function updateProfilePreview() {
  const wrap = document.getElementById('profile-preview-wrap');
  const content = document.getElementById('profile-preview-content');
  if (_profileAvatar.type === 'photo') {
    content.innerHTML = `<img src="${esc(_profileAvatar.value)}" style="width:100%;height:100%;object-fit:cover;border-radius:50%">`;
  } else {
    const e = _profileAvatar.type==='cartoon' ? _profileAvatar.emoji : _profileAvatar.value;
    content.innerHTML = `<span style="font-size:38px">${esc(e)}</span>`;
  }
}

window.saveProfile = async function() {
  const name = document.getElementById('profile-name-input').value.trim();
  if (!name) { toast('⚠️ הכנס שם'); return; }

  // R1 / BLK-1: the picture is the small compressed image itself, kept in the member record, so it
  // is protected by the same database rules as the rest of the family data. No file service is used.
  const avatarValue = _profileAvatar.value;
  if (_avatarTooLarge(_profileAvatar.type, avatarValue)) { toast(AVATAR_TOO_LARGE); return; }

  const profile = {
    displayName:    name,
    avatarType:     _profileAvatar.type,
    avatarValue:    avatarValue,
    avatarEmoji:    _profileAvatar.emoji || null,
  };

  // Save to localStorage for quick access
  localStorage.setItem('fsl_profile', JSON.stringify(profile));

  // Save to Firebase groups/{groupId}/members/{myId}
  if (groupId && myId) {
    try {
      await set(ref(db, `groups/${groupId}/members/${myId}`), {
        userId:      myId,
        displayName: name,
        avatarType:  _profileAvatar.type,
        avatarValue: avatarValue,
        avatarEmoji: _profileAvatar.emoji || null,
        role:        'member',
        joinedAt:    Date.now(),
      });
    } catch (e) { console.warn('Profile save to Firebase failed:', e); }
  }

  // Update local state
  myName = name;
  myProfile = profile;
  showScreen('main-screen');
  toast(`👋 שלום ${name}!`);
};

const AVATAR_MAX_CHARS = 150_000;   // a 200 px picture is normally 10,000 to 30,000
const AVATAR_TOO_LARGE = '⚠️ לא הצלחנו להקטין את התמונה. בחר תמונה אחרת';
const _avatarTooLarge = (type, value) => type === 'photo' && String(value || '').length > AVATAR_MAX_CHARS;

// ══════════════════════════════════════════════════
// AVATAR RENDERING HELPER
// ══════════════════════════════════════════════════
function renderAvatar(avatarType, avatarValue, avatarEmoji, size=18) {
  if (avatarType === 'photo' && avatarValue) {
    return `<div class="item-av" style="width:${size}px;height:${size}px"><img src="${esc(avatarValue)}"></div>`;
  }
  const e = avatarType==='cartoon' ? (avatarEmoji||'🧑') : (avatarValue||'👤');
  return `<div class="item-av" style="width:${size}px;height:${size}px;font-size:${size-4}px">${esc(e)}</div>`;
}

// ══════════════════════════════════════════════════
// ENHANCED ITEM HTML WITH ATTRIBUTION
// ══════════════════════════════════════════════════
// Override itemHTML to include attribution
const _origItemHTML = window.itemHTML || null;

function itemHTML(item, suppressDrag = false) {
  const byMe = item.addedByUserId === myId || item.addedByDisplayName === myName;
  const isFavTab = curTab === 'fav';
  const isFavSaved = isItemInFavorites(item.name, item.barcode);

  // Live member data is PRIMARY source — snapshot is FALLBACK only
  const addedMember = item.addedByUserId ? (members[item.addedByUserId] || null) : null;
  const displayName = addedMember?.displayName || item.addedByDisplayName || item.addedBy || '?';
  const avatarType  = addedMember?.avatarType  || item.addedByAvatarType  || 'emoji';
  const avatarValue = addedMember?.avatarValue || item.addedByAvatarValue || '👤';
  const avatarEmoji = addedMember?.avatarEmoji || item.addedByAvatarEmoji || null;

  const boughtBtn = isFavTab ? '' : `<button class="${item.bought?'bought-tag':'pending-tag'}" onclick="toggleBought('${_jsq(item.id)}')" aria-pressed="${item.bought?'true':'false'}" aria-label="${item.bought?'בטל סימון — נקנה':'סמן כמוצר שנקנה'}">${item.bought?'החזר לעגלה':'קניתי'}</button>`;

  // ── Product attachment tile (replaces check-btn) ──
  const at = item.attached;
  let ipTile;
  if (!isFavTab && at && at.name) {
    const label = esc(at.name.split(' ').slice(0, 3).join(' '));
    const sub   = esc([at.brand, at.size].filter(Boolean).join(' · '));
    const iconHtml = at.image
      ? `<img class="ip-tile-img" src="${esc(at.image)}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='block'"><span class="ip-tile-icon" style="display:none">${_ipEmoji(item.name)}</span>`
      : `<span class="ip-tile-icon">${_ipEmoji(item.name)}</span>`;
    const _encId       = _jsq(item.id);
    const _encImg      = encodeURIComponent(at.image||'').replace(/'/g,'%27');
    const _encAtName   = encodeURIComponent(at.name||'').replace(/'/g,'%27');
    const _encAtBrand  = encodeURIComponent(at.brand||'').replace(/'/g,'%27');
    const _encAtSize   = encodeURIComponent(at.size||'').replace(/'/g,'%27');
    const _encItemName = encodeURIComponent(item.name||'').replace(/'/g,'%27');
    const _enlargeBtn  = at.image
      ? `<button class="ip-enlarge-btn" onclick="openIpPreview('${_encId}','${_encImg}','${_encAtName}','${_encAtBrand}','${_encAtSize}','${_encItemName}',event)" title="הגדל תמונה" aria-label="הגדל תמונה">🔍</button>`
      : '';
    ipTile = `<div class="ip-tile-wrap">
      <button class="ip-tile has-product" onclick="openBrandPicker('attach','${_jsq(item.id)}','${encodeURIComponent(item.name||'').replace(/'/g,'%27')}')" title="${label}">
        ${iconHtml}
        <span class="ip-tile-label">${label}</span>
        ${sub ? `<span class="ip-tile-sub">${sub}</span>` : ''}
      </button>
      ${_enlargeBtn}
      <button class="ip-clear-btn" onclick="clearItemProduct('${_jsq(item.id)}',event)" title="הסר מוצר">✕</button>
    </div>`;
  } else if (!isFavTab) {
    ipTile = `<button class="ip-tile" onclick="openBrandPicker('attach','${_jsq(item.id)}','${encodeURIComponent(item.name||'').replace(/'/g,'%27')}')" title="בחר מוצר ספציפי">
      <span class="ip-tile-icon">${_ipEmoji(item.name)}</span>
      <span class="ip-tile-label" style="color:var(--muted)">בחר מוצר</span>
    </button>`;
  } else {
    ipTile = '';
  }

  const barcode = item.barcode || item.attached?.barcode || '';
  const hasPriceSource = !isFavTab && !item.bought && barcode && isValidBarcode(barcode);
  const priceChipHTML = hasPriceSource
    ? `<div class="price-chip-area" id="price-chip-${esc(item.id)}"><div class="price-chip-shimmer"></div></div>`
    : '';

  const dragHandle = (!suppressDrag && !isFavTab && !item.bought && curTab === 'all' && !listSearchQuery)
    ? `<div class="drag-handle" title="גרור לשינוי סדר">⠿</div>` : '';

  return `<div class="item-card${(!isFavTab&&item.bought)?' bought':''}${item.fav?' fav':''}" data-id="${esc(item.id)}">
    ${ipTile}
    <div class="item-body">
      <div class="item-name">${esc(item.name)}</div>
      <div class="item-attribution">
        ${renderAvatar(avatarType, avatarValue, avatarEmoji, 18)}
        <span class="item-by-name">${esc(displayName)}${byMe?' (אתה)':''}</span>
        ${item.checkedByUserId && item.bought ? `<span class="item-by-name" style="margin-right:5px">· ✅ ${esc(members[item.checkedByUserId]?.displayName || 'מישהו')}</span>` : ''}
      </div>
      <div class="qty-row">
        <button class="qty-btn" onclick="changeQty('${_jsq(item.id)}',-1)">−</button>
        <span class="qty-num">${formatQty(item)}</span>
        <button class="qty-btn" onclick="changeQty('${_jsq(item.id)}',1)">+</button>
        ${isProduceItem(item) ? `<span class="qty-mode-toggle">
          <button class="qty-mode-btn${getQtyMode(item)==='unit'?' active':''}" onclick="setQtyMode('${_jsq(item.id)}','unit')">יח׳</button><button class="qty-mode-btn${getQtyMode(item)==='kg'?' active':''}" onclick="setQtyMode('${_jsq(item.id)}','kg')">ק״ג</button>
        </span>` : ''}
      </div>
      ${priceChipHTML}
    </div>
    ${boughtBtn}
    <div class="item-acts">
      <button class="fav-star-btn${isFavSaved?' starred':''}"
        onclick="toggleSavedFavorite('${_jsq(item.id)}',${_jsAttr(item.name||'')},'${_jsq(item.barcode)}')"
        aria-pressed="${isFavSaved?'true':'false'}"
        aria-label="${isFavSaved?'הסר ממועדפים':'הוסף למועדפים'}"
        title="${isFavSaved?'הסר ממועדפים':'שמור במועדפים'}"
      >${isFavSaved?'⭐':'☆'}</button>
      <button class="act-btn del" onclick="deleteItem('${_jsq(item.id)}')" aria-label="מחק מהרשימה: ${esc(item.name)}" title="מחק מהרשימה">🗑️</button>
    </div>
    ${dragHandle}
  </div>`;
}

// ── Drag-and-drop ordering ────────────────────────
// [DIAG] count how many times initDragDrop registers a touchstart listener
let _diagDragDropCalls = 0;
function initDragDrop() {
  if (curTab !== 'all' || listSearchQuery || deptMode) return;
  const content = document.getElementById('list-content');
  if (!content) return;
  // [DIAG-BUG3] log each registration — proves whether listeners accumulate
  _diagDragDropCalls++;
  console.log(`[diag-dragdrop #${_diagDragDropCalls}] registering touchstart on #list-content (passive:false)`);

  let dragging = null, clone = null, fingerOffsetY = 0;

  function pendingCards() {
    return [...content.querySelectorAll('.item-card:not(.bought):not(.dragging)')];
  }

  function startDrag(card, clientY) {
    dragging = card;
    const rect = card.getBoundingClientRect();
    fingerOffsetY = clientY - rect.top;
    clone = card.cloneNode(true);
    Object.assign(clone.style, {
      position:'fixed', left:rect.left+'px', top:rect.top+'px',
      width:rect.width+'px', margin:'0', zIndex:'9999',
      pointerEvents:'none', opacity:'0.88',
      boxShadow:'0 8px 28px rgba(0,0,0,.28)',
      transition:'none', animation:'none',
    });
    document.body.appendChild(clone);
    card.classList.add('dragging');
  }

  function moveDrag(clientY) {
    if (!dragging) return;
    clone.style.top = (clientY - fingerOffsetY) + 'px';
    const cards = pendingCards();
    let placed = false;
    for (const c of cards) {
      const r = c.getBoundingClientRect();
      if (clientY < r.top + r.height / 2) { c.before(dragging); placed = true; break; }
    }
    if (!placed && cards.length) cards[cards.length - 1].after(dragging);
  }

  function endDrag() {
    if (!dragging) return;
    dragging.classList.remove('dragging');
    clone.remove();
    const ids = [...content.querySelectorAll('.item-card:not(.bought)')]
      .map(c => c.dataset.id).filter(Boolean);
    saveDragOrder(ids);
    dragging = clone = null;
  }

  content.addEventListener('touchstart', e => {
    // [DIAG-BUG3] fires for every touch on #list-content — if this fires on search-input tap,
    // we have a containment bug. Log target and whether preventDefault will be called.
    const isHandle = !!e.target.closest('.drag-handle');
    console.log(`[diag-dragdrop touchstart handler#${_diagDragDropCalls}] target=${e.target.tagName}#${e.target.id||'?'}.${e.target.className||'?'} isHandle=${isHandle}`);
    if (!e.target.closest('.drag-handle')) return;
    e.preventDefault();
    const card = e.target.closest('.item-card');
    if (!card || card.classList.contains('bought')) return;
    startDrag(card, e.touches[0].clientY);
    const onMove = ev => { ev.preventDefault(); moveDrag(ev.touches[0].clientY); };
    const onEnd = () => {
      endDrag();
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
    };
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onEnd);
  }, { passive: false });

  content.addEventListener('mousedown', e => {
    if (!e.target.closest('.drag-handle')) return;
    e.preventDefault();
    const card = e.target.closest('.item-card');
    if (!card || card.classList.contains('bought')) return;
    startDrag(card, e.clientY);
    const onMove = ev => moveDrag(ev.clientY);
    const onEnd = () => {
      endDrag();
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onEnd);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onEnd);
  });
}

function saveDragOrder(orderedIds) {
  if (!groupId) return;
  const updates = {};
  orderedIds.forEach((id, i) => { updates[`${id}/order`] = i * 100; });
  update(ref(db, `groups/${groupId}/items`), updates).catch(() => {});
}

// ══════════════════════════════════════════════════
// ACTIVITY FEED
// ══════════════════════════════════════════════════
let _activityOpen = false;

window.toggleActivityFeed = function() {
  _activityOpen = !_activityOpen;
  document.getElementById('activity-feed').style.display = _activityOpen ? 'block' : 'none';
  document.getElementById('act-toggle-icon').textContent = _activityOpen ? '▲' : '▼';
};

function renderActivityFeed(activityData) {
  const feed = document.getElementById('activity-feed');
  if (!feed) return;
  const acts = Object.values(activityData||{})
    .sort((a,b) => (b.createdAt||0) - (a.createdAt||0))
    .slice(0, 20);
  if (!acts.length) { feed.innerHTML = '<div style="text-align:center;color:var(--muted);font-size:11px;padding:8px">אין פעילות עדיין</div>'; return; }

  const typeLabel = { item_added:'הוסיף', item_checked:'סימן', item_removed:'מחק', quantity_changed:'שינה כמות', manual_price_added:'הוסיף מחיר' };

  feed.innerHTML = acts.map(a => {
    const m = members[a.userId] || {};
    const av = renderAvatar(m.avatarType||a.avatarType||'emoji', m.avatarValue||a.avatarValue||'👤', m.avatarEmoji, 20);
    return `<div class="act-item">
      ${av}
      <span><b>${esc(m.displayName||a.displayName||'מישהו')}</b> ${esc(typeLabel[a.type]||a.type)} <b>${esc(a.itemName||'')}</b></span>
    </div>`;
  }).join('');
}

async function logActivity(type, itemId, itemName) {
  if (!groupId || !listId) return;
  const m = myProfile || {};
  const actId = 'act_' + Date.now();
  try {
    await set(ref(db, `shoppingLists/${groupId}/${listId}/activity/${actId}`), {
      type, itemId, itemName,
      userId:       myId,
      displayName:  myName,
      avatarType:   m.avatarType  || 'emoji',
      avatarValue:  m.avatarValue || '👤',
      avatarEmoji:  m.avatarEmoji || null,
      createdAt:    Date.now(),
    });
  } catch (_) {}
}

// ══════════════════════════════════════════════════
// BASKET COMPARE
// ══════════════════════════════════════════════════
let basketRadius = 10;

window.setBasketRadius = function(v) {
  basketRadius = +v;
  document.getElementById('basket-radius-val').textContent = v + ' ק"מ';
};

window.openBasketCompare = function() {
  document.getElementById('basket-overlay').classList.add('show');
};

window.runBasketCompare = async function() {
  const pending = Object.entries(items).filter(([,v]) => !v.bought);
  if (!pending.length) { toast('⚠️ הרשימה ריקה'); return; }

  const wrap = document.getElementById('basket-results-wrap');
  wrap.innerHTML = `<div class="price-loading"><div class="spin"></div><p>משווה מחירים...</p></div>`;

  // Use selectedLocation; if nearby mode off or no location, run without filter
  const lat = _hasLoc() ? _locLat() : null;
  const lng = _hasLoc() ? _locLng() : null;
  const locationLabel = _selectedLocation?.label || null;

  // Build items array (use barcode if available, else name)
  const basketItems = pending
    .filter(([,v]) => v.barcode)
    .map(([,v]) => ({ barcode: v.barcode, quantity: v.qty || 1 }));

  if (!basketItems.length) {
    wrap.innerHTML = '<div style="text-align:center;padding:20px;color:var(--muted);font-size:13px">אין פריטים עם ברקוד לשוואה</div>';
    return;
  }

  try {
    const body = { items: basketItems, radiusKm: basketRadius };
    if (lat) { body.lat = lat; body.lng = lng; body.locationLabel = locationLabel; }

    const res = await fetch('/api/basket-compare', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    renderBasketResults(data, basketItems.length);
  } catch (e) {
    wrap.innerHTML = `<div style="text-align:center;padding:20px;color:var(--red)">${esc(e.message)}</div>`;
  }
};

function renderBasketResults(data, totalItems) {
  const wrap = document.getElementById('basket-results-wrap');
  const { results, bestFullBasket } = data;

  if (!results?.length) {
    wrap.innerHTML = '<div style="text-align:center;padding:20px;color:var(--muted);font-size:13px">לא נמצאו חנויות בטווח</div>';
    return;
  }

  let html = '';
  if (bestFullBasket) {
    html += `<div style="font-size:10px;font-weight:700;color:var(--green);letter-spacing:.7px;text-transform:uppercase;margin-bottom:6px">🏆 הכי זול לסל המלא</div>`;
  }

  results.forEach(r => {
    const priceWarn = _bcPriceWarnings(r);
    const isBest = bestFullBasket && r.storeId === bestFullBasket.storeId && r.chainId === bestFullBasket.chainId;
    const completePct = Math.round((r.availableItems / totalItems) * 100);
    html += `<div class="basket-result-card${isBest?' best':''}">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px">
        <div class="basket-chain">${esc(r.chainName)}</div>
        ${isBest?'<span class="best-badge-full">הכי זול ✅</span>':''}
      </div>
      <div style="display:flex;align-items:baseline;gap:6px">
        <div class="basket-total">₪${r.total.toFixed(2)}</div>
        ${r.distanceKm ? `<span class="distance-label">📍 ${esc(r.distanceKm)} ק"מ</span>` : ''}
      </div>
      <div class="basket-meta">
        <span>✅ ${r.availableItems}/${totalItems} פריטים (${completePct}%)</span>
        ${r.city ? `<span>🏙 ${esc(r.city)}</span>` : ''}
      </div>
      ${priceWarn ? `<div><span class="old-price-badge">⚠ סל לא מאומת: ${priceWarn}</span></div>` : ''}
      ${(Array.isArray(r.missingItems) ? r.missingItems.length : (r.missingItems||0)) > 0 ? `<div class="basket-missing">חסרים ${Array.isArray(r.missingItems) ? r.missingItems.length : r.missingItems} פריטים</div>` : ''}
      <div class="basket-items-mini">
        ${(r.items||[]).slice(0,4).map(i => `
          <div class="basket-item-row">
            <span>${esc(i.name||i.barcode)}</span>
            <span>₪${i.totalPrice.toFixed(2)}</span>
          </div>`).join('')}
        ${r.items?.length > 4 ? `<div class="basket-item-row" style="color:var(--muted);text-align:center">ועוד ${r.items.length-4}...</div>` : ''}
      </div>
    </div>`;
  });

  wrap.innerHTML = html;
}

// ══════════════════════════════════════════════════
// ENHANCED SHOPPING LIST ACTIONS WITH ATTRIBUTION + ACTIVITY
// ══════════════════════════════════════════════════
// Store listId (default: 'default')
let listId = 'default';
let myProfile = null;

// ── BRAND PICKER ──
let _bpAbortCtrl  = null;   // cancel in-flight OFF requests when picker re-opens/closes
let _bpMode       = 'new';  // 'new' | 'attach'
let _bpItemId     = null;   // item ID when mode==='attach'
let _bpProducts   = [];     // current result list (indexed by button onclick)
let _bpSearchTimer = null;
let _bpSearchSeq  = 0;      // monotonically increasing; guards against stale async results
// Session corpus cache: keyed by "he:<rootToken>" for Hebrew queries.
// Populated once per root term per picker session; cleared on picker close.
// bpSelectName, bpConsumeBatches, bpFetchCorpus imported from js/bp-search.js
const _bpSelectName = bpSelectName;

function _boldKeyword(text, keyword) {
  if (!keyword || !text) return esc(text);
  try {
    const kw = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text.split(new RegExp(`(${kw})`, 'gi'))
      .map(p => p.toLowerCase() === keyword.toLowerCase() ? `<strong>${esc(p)}</strong>` : esc(p))
      .join('');
  } catch(_) { return esc(text); }
}

window._onAddInputChange = function() {
  const btn = document.getElementById('brand-pick-btn');
  const val = document.getElementById('new-item-input')?.value.trim() || '';
  btn?.classList.toggle('show', val.length > 1);
};

// Internal search runner — used by both 'new' and 'attach' modes
// Product Picker Hebrew→English translation uses the shared catalog
// through the compatibility layer in ./js/bp-translation.js


// Canonical query-normalization synonyms used before Product Picker translation.
// Add entries here to cover misspellings, alternative phrasing, singular/plural.
const _BP_SYNONYMS = {
  // toilet paper variants & typos
  'נייר שירותים':  'נייר טואלט',
  'טישו טואלט':    'נייר טואלט',
  'נייר טואלת':    'נייר טואלט',
  'ניר טואלט':     'נייר טואלט',   // missing yod
  'ניר טואלת':     'נייר טואלט',
  // paper towel
  'נייר מגבות':    'נייר מגבת',
  'ניר מגבת':      'נייר מגבת',
  // other
  'מגבונים לחים':  'מגבונים',
  'משחת שיניים':   'קרם שיניים',
  'משחה לשיניים':  'קרם שיניים',
  'סבון כלים':     'נוזל כלים',
  'ג\'ל רחצה':     'סבון',
  'חיתול':         'חיתולים',
  'טיטול':         'טיטולים',
  'שמפו לשיניים':  'קרם שיניים',
  // common Hebrew typos
  "קוטץ":          "קוטג'",         // ץ/ג final-letter confusion
};

// Full text normalization — Unicode, punctuation, separators, whitespace.
// Applied before ALL matching: translation, synonym, scoring, API queries.
// Raw query is preserved separately for display only.
function normalizeProductQuery(q) {
  if (!q) return '';
  let s = String(q).normalize('NFKC');
  // Remove emoji and pictographic symbols (common in WhatsApp messages: 🛒 ✅ 🔥 ❤️)
  s = s.replace(/\p{Extended_Pictographic}/gu, '');
  // Strip leading NL action prefixes (may survive from WhatsApp import item names)
  s = s.replace(/^(לקנות|צריך|תוסיף|להוסיף|קנה|קני|נצטרך|צריכים|תקני|תקנה|מחק|תמחק|קניתי|כבר יש)\s*:?\s*/u, '');
  // Normalize apostrophe/geresh variants → straight apostrophe U+0027
  s = s.replace(/[''׳`ʼ']/g, "'");
  // Normalize quote/gershayim variants → straight double-quote, then strip wrapping quotes
  s = s.replace(/[""״]/g, '"').replace(/^"(.+)"$/, '$1').replace(/^'(.+)'$/, '$1');
  // Replace separator characters with spaces
  s = s.replace(/[-–—,;:/\\|_]/g, ' ');
  // Replace bracket/parenthesis chars with spaces (keep inner content)
  s = s.replace(/[()[\]{}]/g, ' ');
  // Remove trailing dots and ellipsis
  s = s.replace(/[.…]+$/, '').replace(/^[.…]+/, '');
  // Remove internal dots (Hebrew product queries never use decimal notation)
  s = s.replace(/\.+/g, ' ');
  // Collapse whitespace
  return s.replace(/\s+/g, ' ').trim();
}

// Apply synonym map after full normalization.
function _bpNormalizeQuery(q) {
  const s = normalizeProductQuery(q);
  return _BP_SYNONYMS[s] || s;
}

// Extract quantity and brand from a normalized query.
// qty and brand are stored for future use; product is the search term.
// "2 קוטג' תנובה" → { product: "קוטג'", qty: 2, brand: "תנובה" }
function _bpParseQueryMeta(normQ) {
  let s = normQ;
  let qty = null, brand = null, m;
  if ((m = s.match(/^(\d+)\s*x?\s+/i))     && +m[1] > 0) { qty = +m[1]; s = s.slice(m[0].length).trim(); }
  else if ((m = s.match(/\s+x?(\d+)$/i))   && +m[1] > 0) { qty = +m[1]; s = s.slice(0, -m[0].length).trim(); }
  const sLow = s.toLowerCase();
  for (const br of _IL_BRANDS_SET) {
    if (sLow.endsWith(' ' + br)) { brand = br; s = s.slice(0, -(br.length + 1)).trim(); break; }
    else if (sLow === br)        { brand = br; s = '';                                   break; }
  }
  return { product: s || normQ, qty, brand };
}

// Levenshtein distance for short tokens — used in fuzzy scoring.
// Fast-exits when string lengths differ by more than 3 (tokens are short).
function _levenshtein(a, b) {
  if (!a) return b.length; if (!b) return a.length;
  if (Math.abs(a.length - b.length) > 3) return Math.max(a.length, b.length);
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = a[i-1] === b[j-1] ? dp[i-1][j-1] : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
  return dp[a.length][b.length];
}

function _bpTranslate(q) {
  // Single shared deterministic Hebrew translation pipeline.
  // Same source of truth is used by the backend and Product Picker.
  return bpTranslate(q);
}

// ── Language detection & relevance scoring ──────────────────────────────────
const _RE_HEB  = /[א-ת]/;   // Hebrew alphabet
const _RE_ARAB = /[؀-ۿ]/;   // Arabic alphabet

function _bpDetectLang(t) {
  return _RE_HEB.test(t) ? 'he' : _RE_ARAB.test(t) ? 'ar' : 'latin';
}

// Known Israeli/Israel-common brand tokens (lowercase) — scoring bonus
const _IL_BRANDS_SET = IL_BRAND_TOKENS; // shared with js/bp-strict.js

// Score a candidate product for a given query.
// Higher = more relevant. Negative = should be filtered out.
// queryBrand (optional): extracted brand token — gives a ranking boost.
function _bpScore(p, query, queryLang, enQuery, queryBrand) {
  let score = 0;
  const nameLang = _bpDetectLang(p.name);
  const nLow     = p.name.toLowerCase();
  const qLow     = query.toLowerCase();
  const eLow     = (enQuery || '').toLowerCase();
  const bLow     = (p.brand || '').toLowerCase();

  // ── 1. Language alignment (most important) ──────────────────────────────
  // Big bonus when the product name is in the same language as the query
  if (queryLang === 'he' && nameLang === 'he') score += 50;
  if (queryLang === 'ar' && nameLang === 'ar') score += 50;
  // Heavily penalise non-Israeli Latin results when query is Hebrew/Arabic —
  // this is what filters out Kinder/Jaouda/Carrefour junk
  if (queryLang !== 'latin' && nameLang === 'latin' && !p.isIsraeli) score -= 25;

  // ── 2. Israeli origin ───────────────────────────────────────────────────
  if (p.isIsraeli) score += 25;
  if (bLow.split(/[\s,/]+/).some(w => w && _IL_BRANDS_SET.has(w))) score += 15;

  // ── 3. Name phrase match — exclusive tiers (highest wins, not additive) ─────
  if (nLow === qLow)                                          score += 40; // exact full match
  else if (nLow.startsWith(qLow))                            score += 30; // name starts with query
  else if (nLow.split(/\s+/).some(w => w.startsWith(qLow))) score += 15; // any word starts with query
  else if (nLow.includes(qLow))                              score += 20; // contains phrase
  // Word-level coverage (how many query words appear in name)
  const qWords = qLow.split(/\s+/).filter(w => w.length > 1);
  if (qWords.length) {
    score += (qWords.filter(w => nLow.includes(w)).length / qWords.length) * 25;
  }
  // Multi-token prefix bonus: query tokens match candidate tokens in order from the start.
  // Handles partial Hebrew phrases like "גבינה לבנ" → "גבינה לבנה 5%".
  // Order-preserving: each query token must be a prefix of the candidate token at the same position.
  if (qWords.length >= 2) {
    const nTokens = nLow.split(/\s+/);
    const allInOrder = qWords.every((w, i) => i < nTokens.length && nTokens[i].startsWith(w));
    if (allInOrder) score += 18;
  }

  // ── 4. English translation match ─────────────────────────────────────────
  if (eLow && eLow !== qLow) {
    const eWords = eLow.split(/\s+/).filter(w => w.length > 2);
    if (eWords.length) {
      score += (eWords.filter(w => nLow.includes(w)).length / eWords.length) * 15;
    }
    if (nLow.includes(eLow)) score += 10;
  }

  // ── 5. Extracted query brand match ───────────────────────────────────────
  if (queryBrand) {
    const qbLow = queryBrand.toLowerCase();
    if (bLow.split(/[\s,/]+/).some(w => w === qbLow) || nLow.includes(qbLow)) score += 20;
  }

  // ── 6. Fuzzy token match — Levenshtein distance (typo tolerance) ─────────
  // Adds score for tokens that are close but not exact (edit distance 1-2).
  // Handles: "ניר" vs "נייר", "קוטץ" vs "קוטג", "טואלת" vs "טואלט"
  const qTokens = qLow.split(/\s+/).filter(w => w.length >= 3);
  const nTokens = nLow.split(/\s+/).filter(w => w.length >= 3);
  if (qTokens.length && nTokens.length) {
    let fuzzyHits = 0;
    for (const qt of qTokens) {
      if (nLow.includes(qt)) continue; // exact already scored in component 3
      const bestDist = Math.min(...nTokens.map(nt => _levenshtein(qt, nt)));
      if (bestDist === 1) fuzzyHits += 1;
      else if (bestDist === 2 && qt.length >= 5) fuzzyHits += 0.5;
    }
    if (fuzzyHits > 0) score += (fuzzyHits / qTokens.length) * 12;
  }

  // ── 7. Hebrew-field bonus for Hebrew queries ─────────────────────────────
  // If the product has a Hebrew name field (nameHe), score it directly against
  // the query. This catches products whose display name was selected as English
  // (because product_name_he was absent but product_name_he was later populated),
  // and ensures Hebrew/local field phrase matches outrank translated English.
  // Only fires for Hebrew queries; does not change display selection.
  if (queryLang === 'he' && p.nameHe) {
    const heLow = p.nameHe.toLowerCase();
    if (heLow === qLow)              score += 35;
    else if (heLow.startsWith(qLow)) score += 25;
    else if (heLow.includes(qLow))   score += 15;
    else {
      const heTokens = heLow.split(/\s+/);
      const qW = qLow.split(/\s+/).filter(w => w.length > 1);
      if (qW.length) score += (qW.filter(w => heLow.includes(w)).length / qW.length) * 20;
      if (qW.length >= 2) {
        const allInOrder = qW.every((w, i) => i < heTokens.length && heTokens[i].startsWith(w));
        if (allInOrder) score += 15;
      }
    }
  }

  return score;
}
// ────────────────────────────────────────────────────────────────────────────

async function _bpRunSearch(query, signal, seq) {
  // [DIAG-BUG5A] instrument full search pipeline
  const _diagBpSearchSeq = _diagBpSeq; // inherit bp call sequence
  console.log(`[diag-bp-search #${_diagBpSearchSeq}] _bpRunSearch START query=${JSON.stringify(query)} seq=${seq} signal.aborted=${signal.aborted}`);
  const resultsEl = document.getElementById('bp-results');
  const queryEl   = document.getElementById('bp-query-text');
  if (queryEl)   queryEl.textContent = `מחפש "${query}"...`;
  if (resultsEl) resultsEl.innerHTML = '<div class="bp-loading">🔍 מחפש מוצרים...</div>';
  try {
    const rawQuery  = query;                           // preserved for display only
    const normQ     = _bpNormalizeQuery(rawQuery);     // normalized + synonym-resolved
    const meta      = _bpParseQueryMeta(normQ);        // extract qty, brand, clean product
    const queryBrand = meta.brand;                     // null or extracted brand token
    const productQ  = meta.product;                    // query with qty/brand stripped
    const queryLang = _bpDetectLang(normQ);            // lang detection on clean text
    const enQuery   = queryLang === 'he' ? (_bpTranslate(productQ) || normQ) : normQ;
    // ── Corpus: same-origin OFF proxy with root-token cache (dfb0623 semantics) ──
    const _heTokens    = queryLang === 'he' ? normQ.split(/\s+/).filter(w => w.length > 0) : [];
    const _rootToken   = _heTokens.length > 0 ? _heTokens[0] : '';
    const cacheKey     = (queryLang === 'he' && _rootToken.length >= 2) ? `he:${_rootToken}` : '';
    const corpusPageSize = cacheKey ? 40 : 20;
    let _cacheHit = false;

    if (signal.aborted) return;
    let raw = [];
    const _corpusResult = await bpFetchCorpus(normQ, enQuery, cacheKey, corpusPageSize, { signal });

    if (signal.aborted) { console.log(`[diag-bp-search #${_diagBpSearchSeq}] ABORTED after corpus fetch`); return; }
    if (seq !== _bpSearchSeq) { console.log(`[diag-bp-search #${_diagBpSearchSeq}] STALE seq=${seq} current=${_bpSearchSeq} — discarding`); return; }

    if (_corpusResult.status === 'REMOTE_FAILURE') {
      console.log(`[diag-bp-search #${_diagBpSearchSeq}] OFF proxy REMOTE_FAILURE stale=${_corpusResult.stale}`);
      _bpProducts = [];
      if (queryEl)   queryEl.textContent  = 'לא ניתן לחפש כרגע — נסה שוב';
      if (resultsEl) resultsEl.innerHTML  = '<div class="bp-loading">⚠️ שגיאה בחיפוש, נסה שוב</div>';
      return;
    }
    _cacheHit = _corpusResult.fromCache || false;
    bpConsumeBatches(_corpusResult.batches, new Set(), raw, queryLang);
    // Zero usable corpus, OR a Hebrew query whose Israel-filtered batches both failed so only the
    // unfiltered English batch survived: that is a transport failure, not a trustworthy result set.
    if (_corpusResult.partialFailure && (raw.length === 0 || bpIsIncompleteHebrewCorpus(_corpusResult.batches, queryLang))) {
      console.log(`[diag-bp-search #${_diagBpSearchSeq}] OFF partial failure — unavailable (raw=${raw.length})`);
      _bpProducts = [];
      if (queryEl)   queryEl.textContent  = 'לא ניתן לחפש כרגע — נסה שוב';
      if (resultsEl) resultsEl.innerHTML  = '<div class="bp-loading">⚠️ שגיאה בחיפוש, נסה שוב</div>';
      return;
    }
    console.log(`[diag-bp-search #${_diagBpSearchSeq}] corpus ${_cacheHit ? 'cache HIT' : 'cache MISS'} size=${raw.length} partial=${_corpusResult.partialFailure || false}`);
    console.log(`[diag-bp-search #${_diagBpSearchSeq}] raw candidates=${raw.length} queryLang=${queryLang} normQ=${JSON.stringify(normQ)} cacheHit=${_cacheHit}`);

    // Eligibility: name language must be compatible with query language (before scoring)
    const eligible = raw.filter(p => {
      const nl = _bpDetectLang(p.name);
      if (queryLang === 'he') return nl === 'he' || nl === 'latin';
      if (queryLang === 'ar') return nl === 'ar' || nl === 'he' || nl === 'latin';
      return true;
    });

    console.log(`[diag-bp-search #${_diagBpSearchSeq}] eligible (lang-compatible)=${eligible.length} of raw=${raw.length}`);

    // ── Fix B: stable sort comparator ────────────────────────────────────────
    // Tie-break by barcode (asc) so equal-score products always appear in the
    // same order regardless of Array.sort's implementation ordering.
    const _stableSort = (a, b) =>
      (b._s - a._s) || String(a.barcode || '').localeCompare(String(b.barcode || ''));

    // ── Strict candidate selection — Hebrew first, translated fallback ───────
    let _bpFallback   = false;
    let _heStrictUsed = false;

    const _strictResult = bpSelectStrictCandidates(eligible, {
      queryLang,
      normQ,
      enQuery,
    });

    _heStrictUsed = _strictResult.used;

    if (_strictResult.used) {
      const _strictCandidates = _strictResult.candidates;

      console.log(
        `[diag-bp-search #${_diagBpSearchSeq}] strict mode=${_strictResult.mode} ` +
        `bucket=${_strictCandidates.length} of eligible=${eligible.length}`
      );

      if (_strictCandidates.length > 0) {
        _bpProducts = _strictCandidates
          .map(p => ({
            ...p,
            _s: _bpScore(p, normQ, queryLang, enQuery, queryBrand)
          }))
          .sort(_stableSort)
          .map(({ _s, ...p }) => p);

        console.log(
          `[diag-bp-search #${_diagBpSearchSeq}] strict used ` +
          `mode=${_strictResult.mode}, _bpProducts=${_bpProducts.length}`
        );

        console.log('[search-quality]', {
          rawQuery,
          normalizedQuery: normQ,
          translatedQuery: enQuery,
          resultCount: _bpProducts.length,
          candidateCount: raw.length,
          heStrict: true,
          strictMode: _strictResult.mode,
          cacheHit: _cacheHit
        });
      } else {
        _bpProducts = [];

        console.log(
          `[diag-bp-search #${_diagBpSearchSeq}] strict empty — ` +
          `no results shown (fallthrough blocked)`
        );

        console.log('[search-quality]', {
          rawQuery,
          normalizedQuery: normQ,
          translatedQuery: enQuery,
          resultCount: 0,
          candidateCount: raw.length,
          heStrict: true,
          strictMode: 'empty',
          emptyStrict: true,
          cacheHit: _cacheHit
        });
      }
    }

    // ── Broad category query ("גבינה"): the whole product family, not one phrase ──
    let _broadUsed = false;
    if (!_heStrictUsed) {
      const _broad = bpSelectBroadCandidates(eligible, { queryLang, normQ, enQuery });
      if (_broad.used && _broad.candidates.length > 0) {
        _broadUsed = true;
        _bpProducts = _broad.candidates
          .map(p => ({ ...p, _s: _bpScore(p, normQ, queryLang, enQuery, queryBrand) }))
          .sort(_stableSort)
          .map(({ _s, ...p }) => p);
        console.log('[search-quality]', { rawQuery, normalizedQuery: normQ, translatedQuery: enQuery, broadCategory: true, resultCount: _bpProducts.length, candidateCount: raw.length, cacheHit: _cacheHit });
      }
    }

    if (!_heStrictUsed && !_broadUsed) {
      // Score every candidate, filter irrelevant ones, sort by relevance
      const MIN_SCORE = queryLang !== 'latin' ? -10 : -20;
      const _scored = eligible.map(p => ({ ...p, _s: _bpScore(p, normQ, queryLang, enQuery, queryBrand) }));
      const topScore = _scored.length ? Math.max(..._scored.map(p => p._s)) : 0;
      _bpProducts = _scored
        .filter(p => p._s > MIN_SCORE)
        .sort(_stableSort)
        .map(({ _s, ...p }) => p);
      // Layer 5: if strict filter removed everything, show best non-negative candidates anyway
      if (!_bpProducts.length && raw.length > 0) {
        const nonNeg = _scored.filter(p => p._s >= 0);
        if (nonNeg.length) {
          _bpFallback = true;
          _bpProducts = nonNeg.sort(_stableSort).slice(0, 8).map(({ _s, ...p }) => p);
        }
      }
      console.log(`[diag-bp-search #${_diagBpSearchSeq}] _bpProducts=${_bpProducts.length} _bpFallback=${_bpFallback} topScore=${topScore} MIN_SCORE=${MIN_SCORE}`);
      console.log('[search-quality]', { rawQuery, normalizedQuery: normQ, translatedQuery: enQuery, topScore, resultCount: _bpProducts.length, candidateCount: raw.length, fallback: _bpFallback });
    }

    // [DIAG-BUG5A] confirm DOM target exists and overlay is visible
    const overlayVisible = document.getElementById('bp-overlay')?.classList.contains('show');
    const resultsVisible = resultsEl ? window.getComputedStyle(resultsEl).display !== 'none' : false;
    console.log(`[diag-bp-search #${_diagBpSearchSeq}] overlayVisible=${overlayVisible} resultsElExists=${!!resultsEl} resultsVisible=${resultsVisible}`);

    // dedup -> (ranked order kept) -> total; the picker shows the first PICKER_INITIAL
    _bpProducts = bpDedupeProducts(_bpProducts).slice(0, RESULT_CAP);
    if (queryEl) queryEl.textContent = _bpProducts.length
      ? `מצאנו ${_bpProducts.length} מוצרים עבור "${query}"`
      : `לא נמצאו תוצאות עבור "${query}"`;
    if (!_bpProducts.length) {
      if (resultsEl) resultsEl.innerHTML = '<div class="bp-loading">😕 לא נמצאו מוצרים<br><small>נסה מילה אחרת</small></div>';
      return;
    }
    const _fallbackNotice = (_bpFallback
      ? '<div class="bp-fallback-note">לא נמצאה התאמה מדויקת — מציגים תוצאות דומות</div>'
      : '')
      + (_corpusResult.partialFailure
      ? '<div class="bp-fallback-note">חלק מהתוצאות לא נטענו — נסה שוב לתוצאות מלאות</div>'
      : '')
      + (_corpusResult.cacheStatus === 'stale-if-error'
      ? '<div class="bp-fallback-note">מוצגות תוצאות שמורות — ייתכן שאינן העדכניות ביותר</div>'
      : '');
    _bpQueryNorm = normQ;
    _bpQueryLabel = query;
    const _view = bpPickerView(_bpProducts);
    if (resultsEl) resultsEl.innerHTML = _fallbackNotice
      + _view.shown.map((p, i) => _bpItemHtml(p, i)).join('')
      + (_view.remaining > 0
        ? `<button class="bp-more-btn" onclick="openBpMore()">ראה עוד (${_view.remaining})</button>`
        : '');
  } catch(e) {
    // [DIAG-BUG5A] catch — distinguishes abort from real error
    console.log(`[diag-bp-search] CAUGHT name=${e.name} message=${e.message}`);
    if (e.name === 'AbortError') return;
    const resultsEl = document.getElementById('bp-results');
    if (resultsEl) resultsEl.innerHTML = `<div class="bp-loading">⚠️ ${esc(e.message)}</div>`;
  }
}

let _bpQueryNorm = '';
let _bpQueryLabel = '';
let _bpMorePage = 1;

// One product row; i is the index into the full ranked _bpProducts list.
function _bpItemHtml(p, i) {
  const isAttach = _bpMode === 'attach' || _bpMode === 'fav-attach';
  const nameHtml = _boldKeyword(p.name, _bpQueryNorm);
  const sub = [p.brand, p.size].filter(Boolean).join(' · ');
  const imgTag = p.image
    ? `<img class="bp-item-img" src="${esc(p.image)}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
    : '';
  const phStyle = p.image ? 'style="display:none"' : '';
  return `<div class="bp-item">
        ${imgTag}<div class="bp-img-ph" ${phStyle}>🛒</div>
        <div class="bp-item-info">
          <div class="bp-item-name">${nameHtml}</div>
          ${sub ? `<div class="bp-item-sub">${esc(sub)}</div>` : ''}
        </div>
        <button class="bp-add-btn" onclick="selectBrandProduct(${i})">${isAttach ? 'בחר' : 'הוסף'}</button>
      </div>`;
}

// Expanded results: the same ranked list, paginated. Selecting reuses selectBrandProduct.
function _bpRenderMore() {
  const el = document.getElementById('bp-more');
  if (!el) return;
  const pg = bpPage(_bpProducts, _bpMorePage);
  _bpMorePage = pg.page;
  el.innerHTML = `<div class="bp-more-head">
      <button class="bp-more-back" onclick="closeBpMore()">→ חזרה</button>
      <div class="bp-more-title">"${esc(_bpQueryLabel)}" · ${pg.total} מוצרים</div>
    </div>
    <div class="bp-more-list" id="bp-more-list">${pg.items.map((p, k) => _bpItemHtml(p, pg.start + k)).join('')}</div>
    <div class="bp-more-pager">
      <button class="bp-pg-btn" id="bp-pg-prev" ${pg.hasPrev ? '' : 'disabled'} onclick="bpMorePage(-1)">קודם</button>
      <span class="bp-pg-info">עמוד ${pg.page} מתוך ${pg.pages}</span>
      <button class="bp-pg-btn" id="bp-pg-next" ${pg.hasNext ? '' : 'disabled'} onclick="bpMorePage(1)">הבא</button>
    </div>`;
  document.getElementById('bp-more-list')?.scrollTo?.(0, 0);
}

window.openBpMore = function() {
  if (_bpProducts.length <= PICKER_INITIAL) return;
  let el = document.getElementById('bp-more');
  if (!el) {
    el = document.createElement('div');
    el.id = 'bp-more';
    el.className = 'bp-more';
    el.setAttribute('role', 'dialog');
    document.body.appendChild(el);
  }
  _bpMorePage = 1;
  _bpRenderMore();
};

window.bpMorePage = function(delta) {
  _bpMorePage += delta;
  _bpRenderMore();
};

window.closeBpMore = function() {
  document.getElementById('bp-more')?.remove();
};

// openBrandPicker(mode='new')           — from add-bar brand button
// openBrandPicker('attach', id, name)   — from ip-tile on existing items
// [DIAG] sequence counter for openBrandPicker calls
let _diagBpSeq = 0;
window.openBrandPicker = async function(mode, itemId, itemName) {
  const seq = ++_diagBpSeq;
  console.log(`[diag-bp #${seq}] openBrandPicker called mode=${mode} itemId=${itemId} itemName=${itemName}`);
  _bpMode   = (mode === 'attach') ? 'attach' : (mode === 'fav-attach') ? 'fav-attach' : 'new';
  _bpItemId = itemId || null;
  try { itemName = decodeURIComponent(itemName || ''); } catch(_) {}

  const hadPrevCtrl = !!_bpAbortCtrl;
  if (_bpAbortCtrl) _bpAbortCtrl.abort();
  _bpAbortCtrl = new AbortController();
  const signal = _bpAbortCtrl.signal;
  console.log(`[diag-bp #${seq}] abortedPrev=${hadPrevCtrl} newSignal created`);

  const isAttachMode = _bpMode === 'attach' || _bpMode === 'fav-attach';
  const query = isAttachMode
    ? (itemName || '')
    : (document.getElementById('new-item-input')?.value.trim() || '');
  console.log(`[diag-bp #${seq}] isAttachMode=${isAttachMode} query=${JSON.stringify(query)}`);
  if (!query) { console.warn(`[diag-bp #${seq}] EMPTY QUERY — returning early`); return; }

  // Show/hide mode-specific controls
  const hintEl      = document.getElementById('bp-item-hint');
  const searchWrap  = document.getElementById('bp-search-wrap');
  const searchEl    = document.getElementById('bp-search');
  const queryBar    = document.getElementById('bp-query-bar');
  if (isAttachMode) {
    if (hintEl)     { hintEl.textContent = `עבור: ${itemName}`; hintEl.style.display = 'block'; }
    if (searchWrap) searchWrap.style.display = 'block';
    if (searchEl)   { searchEl.value = query; }
    if (queryBar)   queryBar.style.display = 'none';
  } else {
    if (hintEl)     hintEl.style.display = 'none';
    if (searchWrap) searchWrap.style.display = 'none';
    if (queryBar)   queryBar.style.display = 'block';
  }

  document.getElementById('bp-overlay')?.classList.add('show');
  document.body.classList.add('sheet-open');
  const bpSeq = ++_bpSearchSeq;
  console.log(`[diag-bp #${seq}] overlay shown, calling _bpRunSearch bpSeq=${bpSeq}`);
  await _bpRunSearch(query, signal, bpSeq);
  console.log(`[diag-bp #${seq}] _bpRunSearch returned _bpProducts.length=${_bpProducts.length}`);
};

window._bpOnSearchInput = function() {
  clearTimeout(_bpSearchTimer);
  const val = document.getElementById('bp-search')?.value.trim();
  const clearBtn = document.getElementById('bp-search-clear');
  if (clearBtn) clearBtn.style.display = val ? 'flex' : 'none';
  if (!val) {
    ++_bpSearchSeq;                                    // invalidate any in-flight request
    if (_bpAbortCtrl) { _bpAbortCtrl.abort(); _bpAbortCtrl = null; }
    _bpProducts = [];
    const resultsEl = document.getElementById('bp-results');
    if (resultsEl) resultsEl.innerHTML = '';
    const queryEl = document.getElementById('bp-query-text');
    if (queryEl) queryEl.textContent = '';
    return;
  }
  if (_bpAbortCtrl) _bpAbortCtrl.abort();
  _bpAbortCtrl = new AbortController();
  const seq = ++_bpSearchSeq;
  _bpSearchTimer = setTimeout(() => _bpRunSearch(val, _bpAbortCtrl.signal, seq), 380);
};

window._bpClearSearch = function(e) {
  e.preventDefault();
  e.stopPropagation();
  const input = document.getElementById('bp-search');
  if (input) { input.value = ''; input.focus(); }
  window._bpOnSearchInput();
};

window.selectBrandProduct = function(nameOrIdx, barcode) {
  if (_bpMode === 'attach' || _bpMode === 'fav-attach') {
    // nameOrIdx is an index into _bpProducts
    const p = _bpProducts[nameOrIdx];
    if (p && _bpItemId) {
      const payload = { name: p.name, brand: p.brand||null, size: p.size||null,
                        barcode: p.barcode||null, image: p.image||null };
      const path = _bpMode === 'fav-attach'
        ? `favorites/${groupId}/${_bpItemId}`
        : `groups/${groupId}/items/${_bpItemId}`;
      update(ref(db, path), { attached: payload })
        .catch(e => console.warn('[bp-attach] failed:', e.message));
    }
    closeBrandPicker();
    return;
  }
  // 'new' mode — nameOrIdx is the product index into _bpProducts
  const p = _bpProducts[nameOrIdx];
  if (!p) return;
  window._pendingBarcode = p.barcode || null;
  const input = document.getElementById('new-item-input');
  if (input) input.value = p.name;
  closeBrandPicker();
  window.addItem();
};

window.closeBrandPicker = function() {
  document.getElementById('bp-more')?.remove();
  clearTimeout(_bpSearchTimer);
  if (_bpAbortCtrl) { _bpAbortCtrl.abort(); _bpAbortCtrl = null; }
  document.getElementById('bp-overlay')?.classList.remove('show');
  document.body.classList.remove('sheet-open');
  _bpMode = 'new'; _bpItemId = null; _bpProducts = [];
};

// ── ip-tile helpers (emoji + clear; picker reuses bp-overlay) ──
function _ipEmoji(name) {
  const n = (name || '').toLowerCase();
  if (n.includes('חלב'))                          return '🥛';
  if (n.includes('לחמ') || n.includes('לחם'))     return '🍞';
  if (n.includes('ביצ'))                          return '🥚';
  if (n.includes('עוף') || n.includes('פרגית'))   return '🍗';
  if (n.includes('בשר') || n.includes('סטייק'))   return '🥩';
  if (n.includes('דג'))                           return '🐟';
  if (n.includes('גבינ'))                         return '🧀';
  if (n.includes('יוגורט'))                       return '🥄';
  if (n.includes('תפוח') || n.includes('פרי'))    return '🍎';
  if (n.includes('ירק') || n.includes('עגבנ'))    return '🥦';
  if (n.includes('אורז'))                         return '🍚';
  if (n.includes('פסטה') || n.includes('ספגטי'))  return '🍝';
  if (n.includes('קפה'))                          return '☕';
  if (n.includes('תה'))                           return '🍵';
  if (n.includes('שמן'))                          return '🫙';
  if (n.includes('סוכר') || n.includes('מלח'))    return '🧂';
  if (n.includes('שוקולד') || n.includes('חטיף')) return '🍫';
  if (n.includes('עוגי') || n.includes('ביסקוי')) return '🍪';
  if (n.includes('מיץ') || n.includes('שתייה'))   return '🧃';
  if (n.includes('חומוס') || n.includes('טחינ'))  return '🫘';
  if (n.includes('ממרח') || n.includes('חמאה'))   return '🧈';
  if (n.includes('שמפו') || n.includes('סבון'))   return '🧴';
  if (n.includes('ניקוי') || n.includes('כביסה')) return '🧹';
  return '🛒';
}

window.clearItemProduct = function(itemId, e) {
  if (e) e.stopPropagation();
  update(ref(db, `groups/${groupId}/items/${itemId}`), { attached: null })
    .catch(e => console.warn('[ip] clear failed:', e.message));
};

// ── Product image preview overlay ────────────────────────────────────────────
let _ipPrevItemId = null;
let _ipPrevEncodedItemName = null;

window.openIpPreview = function(itemId, imageUrl, name, brand, size, encodedItemName, e) {
  if (e) e.stopPropagation();
  try { imageUrl = decodeURIComponent(imageUrl); } catch(_){}
  try { name     = decodeURIComponent(name);     } catch(_){}
  try { brand    = decodeURIComponent(brand);    } catch(_){}
  try { size     = decodeURIComponent(size);     } catch(_){}

  _ipPrevItemId = itemId;
  _ipPrevEncodedItemName = encodedItemName;

  const img    = document.getElementById('ip-preview-img');
  const nameEl = document.getElementById('ip-preview-name');
  const subEl  = document.getElementById('ip-preview-sub');
  const priceRow = document.getElementById('ip-preview-price-row');

  if (img)     { img.src = imageUrl; img.alt = name; }
  if (nameEl)  nameEl.textContent = name;
  if (subEl)   {
    const sub = [brand, size].filter(Boolean).join(' · ');
    subEl.textContent = sub;
    subEl.hidden = !sub;
  }
  if (priceRow) priceRow.hidden = true;

  document.getElementById('ip-preview-overlay')?.classList.add('show');
  document.body.classList.add('sheet-open');

  // Load cheapest price non-blocking
  const item = items && _ipPrevItemId ? Object.values(items).find(i => i.id === _ipPrevItemId || (items[_ipPrevItemId] && i === items[_ipPrevItemId])) : null;
  const barcode = (item && (item.barcode || item.attached?.barcode)) ||
    (items && items[_ipPrevItemId] && (items[_ipPrevItemId].barcode || items[_ipPrevItemId].attached?.barcode));
  if (barcode && isValidBarcode(barcode) && typeof _fetchPricesForBarcode === 'function') {
    _fetchPricesForBarcode(barcode).then(result => {
      if (!document.getElementById('ip-preview-overlay')?.classList.contains('show')) return;
      if (!result?.prices?.length) return;
      const best = [...result.prices].sort((a, b) => comparePrices(a, b))[0];
      const p = best.displayPrice || best.price;
      if (!p) return;
      const chainLabel = best.chainName || best.storeName || '';
      const chainColor = (CHAIN_META[best.chainName] || {}).color || 'var(--green)';
      const chainCount = new Set(result.prices.map(r => r.chainName).filter(Boolean)).size;
      const valEl   = document.getElementById('ip-preview-price-val');
      const chainEl = document.getElementById('ip-preview-price-chain');
      const row     = document.getElementById('ip-preview-price-row');
      if (valEl)   valEl.textContent = `₪${p.toFixed(2)}`;
      if (chainEl) {
        chainEl.textContent = chainLabel;
        chainEl.style.color = chainColor;
      }
      if (row) {
        row.hidden = false;
        row.dataset.family = result.prices.some(r => r && r.source === 'manual') ? '1' : '0';   // BC-23D
        const moreEl = row.querySelector('.ip-preview-price-more');
        if (moreEl) moreEl.textContent = oldPriceLabel(best) || (chainCount > 1 ? `מתוך ${chainCount} רשתות` : '');
      }
    }).catch(() => {});
  }
};

window.closeIpPreview = function() {
  document.getElementById('ip-preview-overlay')?.classList.remove('show');
  document.body.classList.remove('sheet-open');
  _ipPrevItemId = null;
  _ipPrevEncodedItemName = null;
};

window._ipPrevChooseAnother = function() {
  const itemId = _ipPrevItemId;
  const enc    = _ipPrevEncodedItemName;
  closeIpPreview();
  if (itemId && enc !== null) openBrandPicker('attach', itemId, enc);
};

window._ipPrevAskRemove = async function() {
  const itemId = _ipPrevItemId;   // captured now — the dialog is async (FS-UX-DIALOG-001)
  const ok = await appConfirm({
    title: 'הסרת מוצר',
    body: 'האם אתה בטוח שברצונך להסיר את המוצר?',
    confirmLabel: 'הסר מוצר',
    icon: '🗑',
  });
  if (!ok) return;
  closeIpPreview();
  if (itemId) clearItemProduct(itemId);
};

// Override addItem to include attribution and activity
window.addItem = function() {
  const input = document.getElementById('new-item-input');
  const name = input.value.trim();
  if (!name) return;

  // Duplicate detection — increase quantity instead of adding a new row
  const existing = findExistingListItem(name, null);
  if (existing) {
    const newQty = (existing.qty || 1) + 1;
    update(ref(db, `groups/${groupId}/items/${existing.id}`), { qty: newQty });
    toast(`➕ ${name} × ${newQty}`);
    input.value = '';
    return;
  }

  const m = myProfile || {};
  const barcode = window._pendingBarcode || null;
  window._pendingBarcode = null;
  const newRef = push(ref(db, `groups/${groupId}/items`));
  set(newRef, {
    name, qty: 1, bought: false, fav: false,
    barcode,
    addedByUserId:      myId,
    addedByDisplayName: myName,
    addedByAvatarType:  m.avatarType  || 'emoji',
    addedByAvatarValue: m.avatarValue || '👤',
    addedByAvatarEmoji: m.avatarEmoji || null,
    addedAt:            Date.now(),
    ts:                 Date.now(),
  });
  logActivity('item_added', newRef.key, name);
  input.value = '';
  window._onAddInputChange(); // hide the 🔍 button after adding
  toast('✅ ' + name + ' נוסף');
};

// Override toggleBought to save checkedByUserId
const _origToggleBought = window.toggleBought;
window.toggleBought = async function(id) {
  const item = items[id];
  if (!item) return;
  const nowBought = !item.bought;
  _haptic(nowBought ? 18 : 12);

  await update(ref(db, `groups/${groupId}/items/${id}`), {
    bought:              nowBought,
    checkedByUserId:     nowBought ? myId   : null,   // legacy field (kept for compatibility)
    checkedAt:           nowBought ? Date.now() : null, // legacy field
    purchasedByUserId:   nowBought ? myId   : null,   // Phase 4 canonical field
    purchasedByName:     nowBought ? myName : null,
    purchasedAt:         nowBought ? Date.now() : null,
  });

  if (nowBought) {
    logActivity('item_checked', id, item.name);
    // Notify item owner if different user
    const isOther = item.addedByUserId && item.addedByUserId !== myId;
    if (isOther) {
      const targets = {};
      targets[item.addedByUserId] = true;
      await createNotification({
        type: 'item_bought', itemId: id,
        itemName: item.name, targetUsersObj: targets,
      });
    }
  } else {
    logActivity('item_unbought', id, item.name);
    const isOther = item.addedByUserId && item.addedByUserId !== myId;
    if (isOther) {
      const targets = {};
      targets[item.addedByUserId] = true;
      await createNotification({
        type: 'item_unbought', itemId: id,
        itemName: item.name, targetUsersObj: targets,
      });
    }
  }
};

// Override deleteItem to log activity
const _origDeleteItem = window.deleteItem;

// ══════════════════════════════════════════════════
// PROFILE INIT ON APP LOAD
// ══════════════════════════════════════════════════
function loadSavedProfile() {
  const saved = localStorage.getItem('fsl_profile');
  if (saved) {
    try { myProfile = JSON.parse(saved); myName = myProfile.displayName || myName; } catch (_) {}
  }
}

// ══════════════════════════════════════════════════
// BASKET COMPARE BUTTON IN HEADER
// ══════════════════════════════════════════════════
// ── ADD BASKET COMPARE BUTTON → price toolbar (keeps main header clean) ──
function addBasketButton() {
  if (document.getElementById('basket-compare-btn')) return;
  const toolbar = document.getElementById('price-tools');
  if (!toolbar) return;
  const btn = document.createElement('button');
  btn.id = 'basket-compare-btn'; btn.className = 'pt-btn'; btn.title = 'השוואת סל';
  btn.innerHTML = '🧺 השווה סל'; btn.onclick = openBasketCompare;
  toolbar.appendChild(btn);
}

// ══════════════════════════════════════════════════
// FIREBASE PATH UPDATE: use shoppingLists/{groupId}/{listId}/items
// ══════════════════════════════════════════════════
// Override connectToGroup to use new schema
const _origConnectToGroup = connectToGroup;
// We patch this after the module loads via init hook
function patchFirebasePaths() {
  if (!groupId || !listId) return;
  // Listen to items at new path
  onValue(ref(db, `shoppingLists/${groupId}/${listId}/items`), snap => {
    items = snap.val() || {};
    renderList(); updateCounts();
  });
  // Listen to activity
  onValue(ref(db, `shoppingLists/${groupId}/${listId}/activity`), snap => {
    const container = document.getElementById('activity-feed-container');
    if (container) container.style.display = snap.exists() ? 'block' : 'none';
    renderActivityFeed(snap.val() || {});
  });
}

// ══════════════════════════════════════════════════
// INIT HOOK
// ══════════════════════════════════════════════════
const _origInit = window._origInit || null;
window._profileSystemReady = true;

// Run after Firebase connected
const _origConnectFn = connectToGroup;
window._patchConnectToGroup = function() {
  loadSavedProfile();
  renderProfileSetup();
  addBasketButton();

  // Check if profile is set — if not, show profile screen
  if (!myProfile || !myProfile.displayName) {
    const savedUser = localStorage.getItem('fsl_v2');
    if (savedUser) {
      // Has group but no profile — show profile setup
      showScreen('profile-screen');
      return;
    }
  }
};

// Call patch on connect
const _realConnectToGroup = connectToGroup;




// ══════════════════════════════════════════════════
// PRICE SYSTEM — LAYERED ARCHITECTURE
// Layer 1: Official XML (GitHub Actions → Firebase) — primary
// Layer 2: Proxy (Vercel Edge) — experimental fallback
// Layer 3: Manual (Barcode scan + user input) — always available
// ══════════════════════════════════════════════════

const STORE_LIST_ALL = ['שופרסל','רמי לוי','ויקטורי','יינות ביתן','מחסני להב','אושר עד'];
let _currentScanProduct = null;
let _scannerStream = null;
let _barcodeDetector = null;
let _scanTimer = null;

let _overrideContext = null;
let _reportContext = null;
// ── SOURCE BADGE HELPER ──

// ── GET ALL PRICES FOR BARCODE (layered) ──
async function getAllPricesForBarcode(barcode) {
  if (!barcode) return { official: [], manual: [], proxy: [] };

  // Layer 1: Official from Firebase (synced from XML)
  let official = [];
  try {
    const snap = await get(ref(db, `prices/${barcode}`));
    if (snap.exists()) {
      official = Object.values(snap.val())
        .filter(p => p?.price > 0 && p?.source !== 'manual')
        .map(p => ({ ...p, source: 'official' }))
        .sort((a,b) => a.price - b.price);
    }
  } catch (_) {}

  // Layer 2: Manual prices from Firebase
  let manual = [];
  try {
    const snap = await get(ref(db, `manualPrices/${barcode}`));
    if (snap.exists()) {
      manual = Object.values(snap.val())
        .filter(p => p?.price > 0)
        .map(p => ({ ...p, source: 'manual' }))
        .sort((a,b) => a.price - b.price);
    }
  } catch (_) {}

  // Layer 3: Proxy (experimental — non-blocking)
  let proxy = [];
  // Proxy attempt runs in background — don't await here for speed

  return { official, manual, proxy };
}

// ── OPEN BARCODE SCANNER ──



// ── HANDLE SCANNED BARCODE ──

// ── PRICE SUBMIT MODAL ──

// ── SUBMIT MANUAL PRICES ──

// ── ENHANCED PRICE DISPLAY in showProductPrices ──
// Override to show badges per source
const _origShowProductPrices = window.showProductPrices;

// Override selectProduct to use enhanced version

// ── SAVE SINGLE PRICE (from price tab inline input) ──
window.saveSinglePrice = async function(storeName, inputId, barcode, productName) {
  const val = parseFloat(document.getElementById(inputId)?.value);
  if (!val || val <= 0) { toast('⚠️ הכנס מחיר תקין'); return; }
  const m = myProfile || {};
  const entryId = `m_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
  try {
    await set(ref(db, `manualPrices/${barcode}/${entryId}`), {
      barcode, name: productName,
      price: Math.round(val*100)/100,
      chainName: storeName, storeName,
      groupId: groupId||null,
      submittedByUserId:      myId,
      submittedByDisplayName: myName,
      submittedByAvatarType:  m.avatarType  || 'emoji',
      submittedByAvatarValue: m.avatarValue || '👤',
      submittedAt: new Date().toISOString(),
      source: 'manual',
    });
    toast(`💰 מחיר נשמר: ₪${val.toFixed(2)} ב${storeName}`);
    // Refresh display
    if (selectedProduct) window.showProductPricesEnhanced(selectedProduct);
  } catch(e) { toast('❌ ' + e.message); }
};

// ── OPEN SCANNER FOR SPECIFIC PRODUCT ──
window.openScannerForProduct = function(name, barcode) {
  _currentScanProduct = { name, barcode, brand:'', size:'', image:'' };
  openPriceSubmitModal(_currentScanProduct, [], []);
  document.getElementById('price-submit-overlay').classList.add('show');
};

// ── ADD SCAN BUTTON TO HEADER ──

// ── PROXY ATTEMPT (experimental, non-blocking) ──
async function tryProxyFetch(query, storeName) {
  const storeMap = {'שופרסל':'shufersal','רמי לוי':'ramilevi'};
  const storeId = storeMap[storeName];
  if (!storeId) return null;
  try {
    const res = await fetch(
      `/api/proxy-prices?q=${encodeURIComponent(query)}&store=${storeId}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.ok && data?.data?.results?.[0]?.price) {
      return { price: data.data.results[0].price, source: 'proxy' };
    }
  } catch (_) {}
  return null;
}




// ══════════════════════════════════════════════════════════════
// PRICE PRIORITY SYSTEM v3.0
//
// Priority (deterministic, per barcode+chain):
//   A. userPriceOverrides/{userId}/{barcode}/{key}     personal only
//   B. prices/{barcode}/{chainId_storeId}              official XML  ← primary source of truth
//   C. proxyCache/{barcode}/{chainKey}                 proxy TTL 1h  only if no official
//   D. manualPrices/{groupId}/{barcode}/{entryId}      family-scoped only if no B/C
//   E. priceReportsPublic/v1 → warning signal only, never real price (D5: sanitized, no identity)
//
// Badges: ✅ רשמי | ✏️ תיקון אישי | ⚡ חי | 📝 משפחה | 🚨 אזהרה
// ══════════════════════════════════════════════════════════════

// STORE_LIST_ALL defined above

// ── Validation ──
// Strict EAN-8 / UPC-A / EAN-13 / ITF-14 barcode validation (matches api/_firebase.js)
function isValidBarcode(b) {
  const s = String(b || '').replace(/\D/g, '');
  if (!/^(?:8|12|13|14)$/.test(String(s.length))) return false;
  if (/^0+$/.test(s)) return false;
  return true;
}
function isValidPrice(p)   { const n=parseFloat(p); return !isNaN(n)&&n>0&&n<10000; }
function sanitize(s,max=200) { return String(s||'').trim().replace(/[<>]/g,'').substring(0,max); }
/**
 * Phone number sanitizer — allowlist: digits, +, -, spaces, parentheses.
 * Returns null for anything that fails E.164 digit-count rules (7–15 digits).
 * Prevents tel: URI injection if Firebase phone field contains crafted values.
 */
function sanitizePhone(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const stripped = raw.replace(/[^\d+\-\s()]/g, '').trim();
  const digits   = stripped.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return stripped;
}
/** Race a Firebase promise against a timeout. Returns { isTimeout: true } on expiry. */
function withClientTimeout(promise, ms, label = '') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error(`timeout:${label}`), { isTimeout: true })),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ── OLD PRICE BADGE (FS-OPS-005-A) — visible warning with the price's own date; '' when current ──
function oldPriceBadge(p) {
  const label = oldPriceLabel(p);
  return label ? `<span class="old-price-badge">⚠ ${label}</span>` : '';
}

// ── SOURCE BADGE ──
function sourceBadge(source, submittedBy) {
  if (source==='official')     return '<span class="badge-official">✅ רשמי</span>';
  if (source==='user_override') return '<span class="badge-override">✏️ תיקון אישי</span>';
  if (source==='proxy')        return '<span class="badge-proxy">⚡ חי</span>';
  if (source==='manual')       return `<span class="badge-manual">📝 ${esc(submittedBy||'משפחה')}</span>`;
  return '<span class="badge-none">אין מחיר</span>';
}

// ── FETCH ALL PRICE LAYERS ──
async function fetchAllPriceLayers(barcode) {
  if (!db || !isValidBarcode(barcode)) return { official:[], proxy:[], manual:[], overrides:{}, reports:{} };
  console.log(`[prices] fetching layers for ${barcode}`);

  const tasks = {
    official: get(ref(db, `prices/${barcode}`)),
    proxy:    get(ref(db, `proxyCache/${barcode}`)),
    reports:  get(ref(db, `${REPORTS_PUBLIC_ROOT}/${barcode}`)),   // D5: sanitized public node only
    overrides: myId ? get(ref(db, `userPriceOverrides/${myId}/${barcode}`)) : Promise.resolve(null),
    manual:    groupId ? get(ref(db, `manualPrices/${groupId}/${barcode}`)) : Promise.resolve(null),
  };

  const snaps = {};
  await Promise.all(Object.entries(tasks).map(async ([k,p]) => {
    try { snaps[k] = await p; } catch (e) { console.warn(`[prices] ${k} fetch failed:`, e.message); snaps[k] = null; }
  }));

  const now = Date.now();
  const overrides = snaps.overrides?.exists() ? snaps.overrides.val() : {};

  // B. Official XML
  const official = snaps.official?.exists()
    ? Object.entries(snaps.official.val())
        .filter(([,p]) => p?.price > 0)
        .map(([key,p]) => ({
          ...p, _key: key, source: 'official',
          displayPrice: overrides[key]?.overridePrice ?? p.price,
          override: overrides[key] || null,
          sourceDisplay: overrides[key] ? 'user_override' : 'official',
        }))
        .sort((a,b) => a.displayPrice - b.displayPrice)
    : [];

  // C. Proxy (TTL 1h) — only used when no official
  const proxy = snaps.proxy?.exists()
    ? Object.values(snaps.proxy.val())
        .filter(p => p?.price>0 && (now-(p.fetchedAt||0))<3_600_000)
        .map(p => ({ ...p, source:'proxy', displayPrice:p.price, sourceDisplay:'proxy' }))
    : [];

  // D. Manual family prices — latest per chain
  const manualRaw = snaps.manual?.exists()
    ? Object.values(snaps.manual.val()).filter(p=>p?.price>0).map(p=>({...p,source:'manual',displayPrice:p.price,sourceDisplay:'manual'}))
    : [];
  const manualByChain = {};
  manualRaw.forEach(p => {
    const k = p.chainName||p.storeName||'';
    if (!manualByChain[k]||new Date(p.submittedAt)>new Date(manualByChain[k].submittedAt)) manualByChain[k]=p;
  });
  const manual = Object.values(manualByChain);

  // E. Reports (warning only) — D5: reader-side allowlist; a failed read is NOT "no reports"
  const reports = snaps.reports?.exists() ? sanitizePublicReports(snaps.reports.val()) : {};
  const reportsUnavailable = snaps.reports === null;

  return { official, proxy, manual, overrides, reports, reportsUnavailable };
}

// ── BUILD DISPLAY PRICES (deterministic priority) ──
function buildDisplayPrices(layers) {
  const { official, proxy, manual, reports } = layers;

  // De-duplicate official prices by sub-brand (storeName).
  // Shufersal alone may have 422 raw entries; de-duping keeps one entry per
  // unique sub-brand name (e.g. "שופרסל דיל", "שופרסל שלי") — cheapest wins.
  // Fallback key: chainName_storeId (when storeName is absent).
  const storeNameMap = {};
  official.forEach(p => {
    const k = (p.storeName && p.storeName !== p.chainName)
      ? p.storeName
      : `${p.chainName || ''}_${p.storeId || ''}`;
    if (!storeNameMap[k] || comparePrices(p, storeNameMap[k]) < 0) {
      storeNameMap[k] = p;
    }
  });
  const officialDeduped = Object.values(storeNameMap);

  // Start with official (highest priority)
  const result = [...officialDeduped];
  const coveredChains = new Set(officialDeduped.map(p => p.chainName||p.chainId||''));

  // Add proxy only for chains without official
  proxy.filter(p => !coveredChains.has(p.chainName||p.chainId||'')).forEach(p => {
    result.push(p);
    coveredChains.add(p.chainName||p.chainId||'');
  });

  // Add manual only for chains without official or proxy
  manual.filter(p => !coveredChains.has(p.chainName||p.storeName||'')).forEach(p => result.push(p));

  // Sort: current prices before old ones, then cheapest, with deterministic tie-breakers
  // (distance, then store key) so equal prices never reshuffle between renders / pages.
  result.sort((a, b) => comparePrices(a, b));

  // Attach community warnings (reports only as signal, never as price)
  const warnings = buildCommunityWarnings(reports, official);

  return { prices: result, warnings };
}

function buildCommunityWarnings(reports, official) {
  // D5: shared contract (js/price-reports.js) — 30 days, ≥2 reports, min/max; input re-sanitized.
  return prBuildCommunityWarnings(sanitizePublicReports(reports), official);
}

// ── RENDER PRICE ROW ──
function renderPriceRow(p, isFirst, total, warnings) {
  // Use storeName (sub-brand) when it differs from chainName for clearer display
  const chainDisplay = p.chainName || p.chainId || '';
  const store = (p.storeName && p.storeName !== p.chainName && p.storeName !== p.chainId)
    ? p.storeName
    : chainDisplay || p.storeName || p.store || '';
  const chainKey = `${p.chainId||chainDisplay.replace(/\s/g,'_')}_${p.storeId||'0'}`;
  const isBest = isFirst && total > 1 && !isOldPrice(p);   // an old price is never "the cheapest"
  const badge = sourceBadge(p.sourceDisplay||p.source, p.submittedByDisplayName);

  let submittedLine = '';
  if ((p.source==='manual'||p.sourceDisplay==='manual') && p.submittedByDisplayName) {
    const av = p.submittedByAvatarValue||'👤';
    submittedLine = `<div class="submitted-by"><div class="submitted-av">${esc(av)}</div><span>${esc(p.submittedByDisplayName)}</span></div>`;
  }

  let overrideLine = '';
  if (p.override) {
    overrideLine = `<div style="font-size:10px;color:var(--muted);margin-top:1px">
      <span class="spr-official-struck">₪${p.price.toFixed(2)}</span>
      <span style="color:var(--blue)"> → ₪${p.displayPrice.toFixed(2)} (תיקון אישי)</span>
      <button onclick="event.stopPropagation();removeOverride('${_jsq(chainKey)}',${_jsAttr(store||'')})"
        style="background:transparent;border:none;color:var(--red);cursor:pointer;font-size:10px;margin-right:6px">✕ בטל</button>
    </div>`;
  }

  // Community warning (reports signal)
  const warn = warnings?.find(w => w.chainKey===chainKey);
  let warnLine = '';
  if (warn) {
    warnLine = `<div class="community-warning">
      ⚠️ <strong>${warn.reportCount} משתמשים</strong> דיווחו: ₪${warn.reportedMin.toFixed(2)}${warn.reportedMin!==warn.reportedMax?`–₪${warn.reportedMax.toFixed(2)}`:''}
    </div>`;
  }

  // Action buttons — only for official/override. stopPropagation so tapping a
  // button does NOT also trigger the row's store-detail click.
  let actions = '';
  if (p.source==='official'||p.source==='user_override') {
    const pname = sanitize(_currentScanProduct?.name||selectedProduct?.name||'');
    actions = `<div class="override-actions" onclick="event.stopPropagation()">
      <button class="override-btn primary" onclick="event.stopPropagation();openOverrideModal(${_jsAttr(chainKey)},${_jsAttr(store)},${p.price},${_jsAttr(pname)})">✏️ תקן אישי</button>
    </div>`;
    // "דווח שגיאה" (openReportModal) intentionally not rendered for now; handler kept intact.
  }

  // City + distance meta line
  const metaParts = [];
  const _addrLine = storeAddressLine(p);
  if (_addrLine) metaParts.push(esc(_addrLine));
  if (p.distanceKm != null) metaParts.push(`📍 ${esc(p.distanceKm)} ק"מ`);
  const metaLine = metaParts.length
    ? `<div style="font-size:10px;color:var(--muted);margin-top:1px">${metaParts.join(' · ')}</div>`
    : '';

  // Freshness badge — only flag old rows (current rows are silent = default)
  const staleBadge = oldPriceBadge(p);

  // Cache row data for the store-detail panel (safe index reference, no inline
  // JSON) so the row is tappable → opens existing openStoreDetail.
  const _sdIdx = (window._sdRows = window._sdRows || []).length;
  window._sdRows.push(normalizeStoreInfo(p));

  return `<div class="spr${isBest?' best':''}" style="cursor:pointer"
      onclick="openStoreDetail(window._sdRows[${_sdIdx}])">
    <div style="flex:1;min-width:0">
      <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
        <span class="spr-name">${esc(storeRowTitle(p))}</span> ${badge} ${staleBadge}
        ${isBest&&total>1?'<span class="best-badge">הכי זול 🏆</span>':''}
      </div>
      ${metaLine}${submittedLine}${overrideLine}${warnLine}${actions}
    </div>
    <span class="spr-price" style="flex-shrink:0;margin-right:8px">₪${p.displayPrice.toFixed(2)}</span>
  </div>`;
}

// ── showProductPricesEnhanced ──
window.showProductPricesEnhanced = async function(product) {
  if (!product) return;
  const mySeq = ++_pdSeq;                         // request-identity guard
  const wrap = document.getElementById('price-content');
  const barcode = product.barcode || '';

  // No barcode → this product was never linked to the catalog. Do NOT claim
  // "no prices" — say so honestly and offer to link a product / add manually.
  if (!isValidBarcode(barcode)) {
    wrap.innerHTML = `
      <button onclick="backToResults()" style="background:transparent;border:none;color:var(--muted);font-family:'Rubik',sans-serif;font-size:13px;font-weight:600;cursor:pointer;padding:4px 0 10px">← חזרה</button>
      <div class="compare-card" style="text-align:center;padding:24px 16px">
        <div style="font-size:34px;margin-bottom:8px">🔗</div>
        <div style="font-size:15px;font-weight:800;margin-bottom:6px">${esc(product.name||'המוצר')} לא מקושר לברקוד עדיין</div>
        <div style="font-size:12px;color:var(--muted);line-height:1.6;margin-bottom:16px">
          כדי להשוות מחירים צריך לקשר מוצר ספציפי מהקטלוג (עם ברקוד).
        </div>
        <button class="mbtn primary" style="width:100%"
          onclick="openBrandPicker('new')">🔍 בחר מוצר</button>
      </div>`;
    return;
  }

  wrap.innerHTML = `<div class="price-loading"><div class="spin"></div><p>בודק מחירים...</p></div>`;

  let layers = { official:[], proxy:[], manual:[], overrides:{}, reports:{} };
  try {
    layers = await fetchAllPriceLayers(barcode);
  } catch (e) {
    if (mySeq !== _pdSeq) return;
    wrap.innerHTML = `<div class="search-hint"><div class="sh-icon">⏳</div>
      <p>טעינת המחירים נכשלה</p><small>בדוק חיבור ונסה שוב</small>
      <button class="nnr-btn primary" style="margin-top:12px"
        onclick="showProductPricesEnhanced(selectedProduct)">🔄 נסה שוב</button></div>`;
    return;
  }
  if (mySeq !== _pdSeq) return;                   // a newer view superseded this one

  const { prices, warnings } = buildDisplayPrices(layers);

  // ── Radius mode (Option B) ────────────────────────────────────────────────
  // Price records carry no coordinates, so when a location is selected we ask
  // the API (which joins store coords server-side) for distances, then keep
  // only NEARBY stores in the main list and surface the cheapest out-of-radius
  // option in a separate card. Any failure → fall back to the full list.
  let displayRows = prices, outsideCard = null, noLocationHint = false, radiusActive = false;
  if (_hasLoc()) {
    // Nearby list uses the real radius; the outside-area candidate comes from a
    // separate national read and can never replace or empty the nearby list.
    const [nearbyRows, outsideRows] = await Promise.all([
      _fetchPricesWithDistance(barcode),
      _fetchPricesWithDistance(barcode, OUTSIDE_CANDIDATE_RADIUS_KM),
    ]);
    if (mySeq !== _pdSeq) return;                 // superseded during await
    const view = _buildNearbyView(nearbyRows, outsideRows, _nearbyRadius);
    if (view.active) {
      displayRows = view.nearby;                  // outside + unknown excluded
      outsideCard = view.outsideCard;
      radiusActive = true;
    }
  } else {
    noLocationHint = true;                         // Part 2: prompt to set location
  }

  const coveredChains = new Set(displayRows.map(p=>p.chainName||p.storeName||p.store||''));
  const missing = STORE_LIST_ALL.filter(s=>!coveredChains.has(s));

  // Price spread header — shows ₪min → ₪max + potential saving
  const { min: minP, max: maxP } = summarizePrices(displayRows);   // current prices only
  const spreadHTML = (minP != null && maxP > minP) ? `
    <div style="display:flex;align-items:center;gap:8px;padding:8px 12px;background:var(--card2);border-radius:10px;margin-bottom:10px;flex-wrap:wrap">
      <span style="font-size:13px;font-weight:900;color:var(--green)">₪${minP.toFixed(2)}</span>
      <span style="color:var(--muted);font-size:13px">→</span>
      <span style="font-size:13px;font-weight:900;color:var(--red)">₪${maxP.toFixed(2)}</span>
      <span style="font-size:11px;color:var(--muted);margin-right:auto">
        חיסכון עד <strong style="color:var(--accent)">₪${(maxP-minP).toFixed(2)}</strong>
      </span>
    </div>` : '';

  // Store full sorted set for pagination; reset to page 1 on every product view.
  _spdPrices     = displayRows;
  _spdWarnings   = warnings;
  _spdSpreadHTML = spreadHTML;
  _spdPage       = 1;

  // Location hint (Part 2) — shown when no location/radius is set.
  const locationHintHTML = noLocationHint ? `
    <div style="background:var(--card2);border:1px solid var(--border);border-radius:10px;
      padding:9px 12px;margin-bottom:10px;font-size:12px;color:var(--muted);line-height:1.5">
      📍 הגדר מיקום ורדיוס כדי להשוות חנויות קרובות אליך.
    </div>` : '';

  // Cheapest-outside-area card (Part 3) — separate, never in the nearby list/count.
  const outsideCardHTML = outsideCard ? (() => {
    const oName = (outsideCard.storeName && outsideCard.storeName !== outsideCard.chainName)
      ? outsideCard.storeName : (outsideCard.chainName || '');
    const oCity = outsideCard.city ? ` · ${esc(outsideCard.city)}` : '';
    return `<div style="margin-top:12px;border:1.5px dashed var(--border);border-radius:13px;
        padding:12px;background:var(--card2)">
        <div style="font-size:11px;font-weight:800;color:var(--muted);margin-bottom:6px">
          ${displayRows.length ? '🔭 הזול ביותר מחוץ לאזור שלך' : `אין מחירים בטווח ${_nearbyRadius} ק"מ · ${isOldPrice(outsideCard) ? 'מחיר מחוץ לאזור' : 'הזול ביותר מחוץ לאזור'}:`}
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span style="font-size:15px;font-weight:900;color:var(--accent)">₪${(outsideCard.displayPrice ?? outsideCard.price).toFixed(2)}</span>
          <span style="font-size:13px;font-weight:700">${esc(oName)}${oCity}</span>
          ${oldPriceBadge(outsideCard)}
        </div>
        <div style="font-size:11px;color:var(--muted);margin-top:3px">
          ${outsideCard.distanceKm != null ? `${esc(outsideCard.distanceKm)} ק"מ ממך — מחוץ לרדיוס ${_nearbyRadius} ק"מ` : 'מחוץ לאזור הנבחר'}
        </div>
      </div>`;
  })() : '';

  window._sdRows = [];   // reset row cache before rendering (indices align with renderPriceRow pushes)
  const firstPage = displayRows.slice(0, SPD_PAGE);
  const emptyMsg = radiusActive
    ? `אין מחירים בטווח ${_nearbyRadius} ק"מ`
    : 'עדיין אין מחיר למוצר הזה';
  // D5: community warnings could not be loaded → say so (never imply "no reports").
  const communityNote = layers.reportsUnavailable
    ? `<div class="community-warning-unavailable" style="font-size:11px;color:var(--muted);margin:2px 0 6px">ℹ אזהרות קהילה אינן זמינות כרגע</div>` : '';
  const pricesHTML = displayRows.length
    ? spreadHTML + communityNote + firstPage.map((p,i)=>renderPriceRow(p,i===0,displayRows.length,warnings)).join('')
    : `<div style="text-align:center;padding:18px 14px;background:var(--accent-dim);
         border:1.5px dashed rgba(22,163,74,.35);border-radius:13px">
         <div style="font-size:30px;margin-bottom:8px">🏷️</div>
         <div style="font-size:14px;font-weight:800;margin-bottom:5px">${emptyMsg}</div>
         <div style="font-size:12px;color:var(--muted);line-height:1.6">
           ${radiusActive ? 'הגדל את הרדיוס או' : 'ראית את המחיר בסופר?'}<br>הוסף מחיר למטה ועזור למשפחה לחסוך 👇
         </div>
       </div>`;

  const missingHTML = missing.length ? `
    <div style="margin-top:10px">
      <div style="font-size:10px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.7px;margin-bottom:6px">📝 הכנס מחיר ידנית:</div>
      ${missing.map(s=>`<div class="spr no-data">
        <span class="spr-name" style="flex-shrink:0">${s} <span class="badge-none">אין מחיר</span></span>
        <span style="display:flex;align-items:center;gap:5px;direction:ltr">
          <span class="ps-currency">₪</span>
          <input type="number" id="mp-${s.replace(/\s/g,'_')}" placeholder="0.00" step="0.01" min="0" class="ps-input">
          <button onclick="saveSingleManualPrice('${s}','mp-${s.replace(/\s/g,'_')}','${_jsq(barcode)}',${_jsAttr(product.name||'')})"
            style="background:var(--accent);color:#fff;border:none;border-radius:7px;padding:4px 10px;font-family:'Rubik',sans-serif;font-size:11px;font-weight:700;cursor:pointer">שמור</button>
        </span>
      </div>`).join('')}
    </div>` : '';

  const savings = (minP && maxP && maxP > minP) ? (maxP - minP).toFixed(2) : null;

  wrap.innerHTML = `
    <button onclick="backToResults()" style="background:transparent;border:none;color:var(--muted);font-family:'Rubik',sans-serif;font-size:13px;font-weight:600;cursor:pointer;padding:4px 0 10px;display:flex;align-items:center;gap:4px">← חזרה לתוצאות</button>
    <div class="compare-card">
      <div style="display:flex;gap:10px;align-items:center;margin-bottom:12px">
        ${product.image?`<img class="product-img" src="${esc(product.image)}" loading="lazy" onerror="this.style.display='none'">`:
          `<div class="product-img-placeholder">🛍</div>`}
        <div>
          <div style="font-size:14px;font-weight:700">${esc(product.name||'')}</div>
          ${product.brand?`<div style="font-size:11px;color:var(--muted)">${esc(product.brand)}</div>`:''}
          ${product.size?`<div style="font-size:11px;color:var(--muted)">${esc(product.size)}</div>`:''}
          ${barcode?`<div style="font-size:10px;color:var(--muted)">🔖 ${esc(barcode)}</div>`:''}
        </div>
      </div>
      <div style="font-size:10px;color:var(--muted);margin-bottom:8px;display:flex;gap:8px;flex-wrap:wrap">
        <span class="badge-official">✅ רשמי</span> XML ממשלתי &nbsp;
        <span class="badge-proxy">⚡ חי</span> Proxy &nbsp;
        <span class="badge-manual">📝</span> משפחה &nbsp;
        <span class="badge-override">✏️</span> תיקון אישי שלך
      </div>
      ${locationHintHTML}
      <div class="store-prices">${pricesHTML}</div>
      <div id="spd-more"></div>
      ${outsideCardHTML}
      ${missingHTML}
      ${barcode?`<button onclick="openScanner()" class="clear-btn" style="margin-top:10px">📷 סרוק בסופר ועדכן מחיר</button>`:''}
    </div>
    <div style="font-size:10px;color:var(--muted);text-align:center;padding:8px 0">
      ✏️ תיקון אישי גלוי רק לך · 📝 מחיר משפחה גלוי לקבוצה בלבד
    </div>`;

  _renderSpdMore();   // populate "show more 10" button + "showing X of N"
};

// ── Search-product store-list pagination helpers ──
function _renderSpdStoreRows() {
  const cont = document.querySelector('.store-prices');
  if (!cont) return;
  window._sdRows = [];   // reset so onclick indices match the re-rendered rows
  const shown = _spdPrices.slice(0, SPD_PAGE * _spdPage);
  cont.innerHTML = _spdSpreadHTML +
    shown.map((p,i) => renderPriceRow(p, i === 0, _spdPrices.length, _spdWarnings)).join('');
  _renderSpdMore();
}

function _renderSpdMore() {
  const el = document.getElementById('spd-more');
  if (!el) return;
  const total = _spdPrices.length;
  const shown = Math.min(SPD_PAGE * _spdPage, total);
  if (total <= SPD_PAGE || shown >= total) { el.innerHTML = ''; return; }
  const next = Math.min(SPD_PAGE, total - shown);
  el.innerHTML = `
    <div style="text-align:center;font-size:11px;color:var(--muted);margin:8px 0 6px">
      מציג ${shown} מתוך ${total}
    </div>
    <button class="clear-btn" style="margin-top:0" onclick="_spdShowMore()">⬇️ הצג עוד ${next}</button>`;
}

window._spdShowMore = function() {
  _spdPage++;
  _renderSpdStoreRows();   // re-renders the store-prices container in place (scroll preserved)
};

window.selectProduct = function(idx) {
  const groups = document.getElementById('price-content')._groups;
  if (!groups) return;
  selectedProduct = groups[idx];
  _currentScanProduct = selectedProduct;
  window.showProductPricesEnhanced(selectedProduct);
};

// ── SAVE SINGLE MANUAL PRICE ──
window.saveSingleManualPrice = async function(storeName, inputId, barcode, productName) {
  const val = parseFloat(document.getElementById(inputId)?.value);
  if (!isValidPrice(val)) { toast('⚠️ הכנס מחיר תקין'); return; }
  if (!isValidBarcode(barcode)) { toast('⚠️ ברקוד לא תקין'); return; }
  if (!groupId) { toast('⚠️ לא חובר לקבוצה'); return; }

  const m = myProfile || {};
  const entryId = `m_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
  console.log(`[manual] saving ${barcode}/${storeName} ₪${val}`);

  try {
    // Save to manualPrices/{groupId}/{barcode} — NEVER to prices/
    await set(ref(db, `manualPrices/${groupId}/${barcode}/${entryId}`), {
      barcode, name: sanitize(productName),
      price: Math.round(val*100)/100,
      chainName: storeName, storeName,
      groupId,
      submittedByUserId:      myId,
      submittedByDisplayName: myName,
      submittedByAvatarType:  m.avatarType  || 'emoji',
      submittedByAvatarValue: m.avatarValue || '👤',
      submittedByAvatarEmoji: m.avatarEmoji || null,
      submittedAt: new Date().toISOString(),
      source: 'manual',
    });
    toast(`💰 ₪${val.toFixed(2)} ב${storeName} נשמר`);
    if (selectedProduct) window.showProductPricesEnhanced(selectedProduct);
  } catch(e) { console.error('[manual] error:', e.message); toast('❌ ' + e.message); }
};

// ── OVERRIDE SYSTEM ──
window.openOverrideModal = function(chainKey, storeName, officialPrice, productName) {
  _overrideContext = { chainKey, storeName, officialPrice: parseFloat(officialPrice), productName };
  document.getElementById('override-product-info').innerHTML =
    `<strong>${esc(storeName)}</strong> · מחיר רשמי: ₪${parseFloat(officialPrice).toFixed(2)}<br>
     <span style="font-size:11px;color:var(--muted)">${esc(productName)}</span>`;
  document.getElementById('override-price-input').value = '';
  document.getElementById('override-reason-input').value = '';
  document.getElementById('override-overlay').classList.add('show');
};

window.saveOverride = async function() {
  if (!_overrideContext) return;
  const { chainKey, storeName, officialPrice, productName } = _overrideContext;
  const price = parseFloat(document.getElementById('override-price-input').value);
  const reason = sanitize(document.getElementById('override-reason-input').value, 300);
  if (!isValidPrice(price)) { toast('⚠️ הכנס מחיר תקין'); return; }
  const barcode = _currentScanProduct?.barcode || selectedProduct?.barcode || '';
  if (!isValidBarcode(barcode)) { toast('⚠️ ברקוד חסר'); return; }
  const now = new Date().toISOString();
  console.log(`[override] ${barcode}/${chainKey} ₪${price}`);
  try {
    await set(ref(db, `userPriceOverrides/${myId}/${barcode}/${chainKey}`), {
      barcode, chainId: chainKey.split('_')[0]||'', chainName: storeName,
      storeId: chainKey.split('_')[1]||'', storeName,
      officialPrice, overridePrice: Math.round(price*100)/100,
      reason: reason||null, createdAt: now, updatedAt: now, source: 'user_override',
    });
    closeOL2('override-overlay');
    toast(`✏️ תיקון אישי נשמר ב${storeName}`);
    if (selectedProduct) window.showProductPricesEnhanced(selectedProduct);
  } catch(e) { console.error('[override]', e.message); toast('❌ '+e.message); }
};

window.removeOverride = async function(chainKey, storeName) {
  const barcode = _currentScanProduct?.barcode || selectedProduct?.barcode || '';
  if (!barcode) return;
  try {
    await remove(ref(db, `userPriceOverrides/${myId}/${barcode}/${chainKey}`));
    toast(`↩️ חזרת למחיר הרשמי ב${storeName}`);
    if (selectedProduct) window.showProductPricesEnhanced(selectedProduct);
  } catch(e) { toast('❌ '+e.message); }
};

// ── REPORT SYSTEM ──
window.openReportModal = function(chainKey, storeName, officialPrice, productName) {
  _reportContext = { chainKey, storeName, officialPrice: parseFloat(officialPrice), productName };
  document.getElementById('report-product-info').innerHTML =
    `<strong>${esc(storeName)}</strong> · מחיר רשמי: ₪${parseFloat(officialPrice).toFixed(2)}<br>
     <span style="font-size:11px;color:var(--muted)">${esc(productName)}</span>`;
  document.getElementById('report-price-input').value = '';
  const _noteEl = document.getElementById('report-note-input');   // D5: notes are not collected
  if (_noteEl) _noteEl.value = '';
  document.getElementById('report-overlay').classList.add('show');
};

window.submitReport = async function() {
  if (!_reportContext) return;
  const { chainKey } = _reportContext;
  const price = parseFloat(document.getElementById('report-price-input').value);
  if (!isValidPrice(price)) { toast('⚠️ הכנס מחיר שראיתי'); return; }
  const barcode = String(_currentScanProduct?.barcode || selectedProduct?.barcode || _pdBarcode || '');
  if (!isValidBarcode(barcode) || !isReportBarcode(barcode)) { toast('⚠️ ברקוד חסר'); return; }
  // PROD-AUTH-002 D5: public, sanitized record ONLY — reported price + server time.
  // No uid, display name, group, note or store text is written anywhere.
  const path = publicReportPath(barcode, chainKey, newReportId());
  const record = buildPublicReport(price, serverTimestamp());
  if (!path || !isReportChainKey(chainKey) || !record) { toast('⚠️ לא ניתן לדווח על סניף זה'); return; }
  console.log('[report] submitting community report');
  try {
    await set(ref(db, path), record);
    closeOL2('report-overlay');
    toast('📢 תודה! הדיווח נשלח לבדיקה');
    if (selectedProduct) window.showProductPricesEnhanced(selectedProduct);
  } catch(e) { console.error('[report] failed:', e?.code || 'error'); toast('❌ שליחת הדיווח נכשלה'); }
};

// ── BARCODE SCANNER ──
window.openScanner = async function() {
  document.getElementById('scanner-overlay').classList.add('show');
  const hint = document.getElementById('scanner-hint');
  document.getElementById('scanner-barcode-input').value = '';
  try {
    _scannerStream = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:'environment' } });
    document.getElementById('scanner-video').srcObject = _scannerStream;
    if ('BarcodeDetector' in window) {
      _barcodeDetector = new BarcodeDetector({ formats:['ean_13','ean_8','code_128','upc_a'] });
      const video = document.getElementById('scanner-video');
      _scanTimer = setInterval(async () => {
        if (video.readyState < 2) return;
        try {
          const codes = await _barcodeDetector.detect(video);
          if (codes.length > 0) { closeScanner(); await handleBarcodeScanned(codes[0].rawValue); }
        } catch(_){}
      }, 250);
      hint.textContent = '📷 כוון את הברקוד למסגרת';
    } else {
      hint.textContent = '⌨️ הכנס ברקוד ידנית למטה';
    }
  } catch(e) {
    hint.textContent = '❌ אין גישה למצלמה — הכנס ברקוד ידנית';
  }
};

window.closeScanner = function() {
  document.getElementById('scanner-overlay').classList.remove('show');
  if (_scanTimer) { clearInterval(_scanTimer); _scanTimer = null; }
  if (_scannerStream) { _scannerStream.getTracks().forEach(t=>t.stop()); _scannerStream=null; }
};

window.submitManualBarcode = async function() {
  const val = document.getElementById('scanner-barcode-input').value.trim();
  if (!isValidBarcode(val)) { toast('⚠️ הכנס ברקוד תקין'); return; }
  closeScanner();
  await handleBarcodeScanned(val);
};

async function handleBarcodeScanned(barcode) {
  toast(`🔍 מחפש ברקוד ${barcode}...`);
  let product = { barcode, name: barcode, brand:'', size:'', image:'' };
  try {
    const r = await fetch(`https://world.openfoodfacts.org/api/v0/product/${barcode}.json`,
      { headers:{'User-Agent':'FamilyShoppingIL/3.0'}, signal:AbortSignal.timeout(8000) });
    const d = await r.json();
    if (d.status===1&&d.product) {
      const p = d.product;
      product = { barcode, name:p.product_name_he||p.product_name||barcode,
        brand:p.brands||'', size:p.quantity||'', image:p.image_small_url||'' };
    }
  } catch(_){}

  const layers = await fetchAllPriceLayers(barcode);
  _currentScanProduct = product;
  selectedProduct = product;

  // Open price submit with existing data
  openPriceSubmitModal(product, layers);
}

function openPriceSubmitModal(product, layers) {
  const { official, manual } = layers;
  const info = document.getElementById('ps-product-info');
  info.innerHTML = `
    ${product.image
      ?`<img src="${esc(product.image)}" style="width:52px;height:52px;border-radius:10px;object-fit:contain;background:white;padding:3px;flex-shrink:0" onerror="this.style.display='none'">`
      :`<div style="width:52px;height:52px;border-radius:10px;background:var(--card2);display:flex;align-items:center;justify-content:center;font-size:24px;flex-shrink:0">🛍</div>`}
    <div>
      <div style="font-size:14px;font-weight:700">${esc(product.name)}</div>
      ${product.brand?`<div style="font-size:11px;color:var(--muted)">${esc(product.brand)}</div>`:''}
      <div style="font-size:10px;color:var(--muted)">🔖 ${esc(product.barcode)}</div>
    </div>`;

  const note = document.getElementById('ps-official-note');
  if (official.length > 0) {
    note.style.display='block';
    note.innerHTML=`✅ מחיר רשמי קיים: ₪${official[0].price.toFixed(2)} — הכנסתך תסומן "ידני" ולא תחליף את הרשמי`;
  } else { note.style.display='none'; }

  const officialChains = new Set(official.map(p=>p.chainName||p.chainId||''));
  document.getElementById('ps-store-inputs').innerHTML = STORE_LIST_ALL.map(store => {
    const off = official.find(p=>(p.chainName||p.chainId||'')===store);
    const man = manual.find(p=>(p.chainName||p.storeName||'')===store);
    const existing = man?.price;
    return `<div class="ps-store-row">
      <div>
        <div class="ps-store-name">${store}</div>
        ${off?`<div style="font-size:9px;color:var(--green)">✅ רשמי: ₪${off.price.toFixed(2)}</div>`:''}
        ${!off&&man?`<div style="font-size:9px;color:var(--accent)">📝 ₪${man.price.toFixed(2)} (${esc(man.submittedByDisplayName||'משפחה')})</div>`:''}
      </div>
      <div class="ps-input-wrap">
        <span class="ps-currency">₪</span>
        <input class="ps-input" id="ps-${store.replace(/\s/g,'_')}"
          type="number" placeholder="0.00" step="0.01" min="0"
          value="${existing?existing.toFixed(2):''}">
      </div>
    </div>`;
  }).join('');

  document.getElementById('price-submit-overlay').classList.add('show');
}

window.submitManualPrices = async function() {
  if (!_currentScanProduct) return;
  const { barcode, name } = _currentScanProduct;
  if (!isValidBarcode(barcode)) { toast('⚠️ ברקוד לא תקין'); return; }
  if (!groupId) { toast('⚠️ לא חובר לקבוצה'); return; }

  const m = myProfile || {};
  let count = 0;

  for (const store of STORE_LIST_ALL) {
    const input = document.getElementById(`ps-${store.replace(/\s/g,'_')}`);
    const val = parseFloat(input?.value);
    if (!isValidPrice(val)) continue;
    const entryId = `m_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
    try {
      // ALWAYS to manualPrices/{groupId}/... NEVER to prices/
      await set(ref(db, `manualPrices/${groupId}/${barcode}/${entryId}`), {
        barcode, name: sanitize(name),
        price: Math.round(val*100)/100,
        chainName: store, storeName: store, groupId,
        submittedByUserId:      myId,
        submittedByDisplayName: myName,
        submittedByAvatarType:  m.avatarType  || 'emoji',
        submittedByAvatarValue: m.avatarValue || '👤',
        submittedByAvatarEmoji: m.avatarEmoji || null,
        submittedAt: new Date().toISOString(),
        source: 'manual',
      });
      count++;
    } catch(e) { console.error('[manual]', e.message); }
  }

  if (!count) { toast('⚠️ הכנס לפחות מחיר אחד'); return; }
  closeOL2('price-submit-overlay');
  toast(`✅ ${count} מחירים ידניים נשמרו לקבוצה`);
  logActivity('manual_price_added', barcode, name);
  if (curTab==='price') renderPrices();
};

// ── PROXY (experimental, non-blocking) ──
async function tryProxy(query, chainName) {
  const map = {'שופרסל':'shufersal','רמי לוי':'ramilevi'};
  const storeId = map[chainName];
  if (!storeId) return null;
  try {
    const r = await fetch(`/api/proxy-prices?q=${encodeURIComponent(query)}&store=${storeId}`,
      { signal:AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const d = await r.json();
    return d.ok && d.results?.length ? d.results[0] : null;
  } catch(_) { return null; } // fail silently
}

// ── ADD SCAN BUTTON → price toolbar (keeps main header clean) ──
function addScanButton() {
  if (document.getElementById('global-scan-btn')) return;
  const toolbar = document.getElementById('price-tools');
  if (!toolbar) return;
  const btn = document.createElement('button');
  btn.id = 'global-scan-btn'; btn.className = 'pt-btn'; btn.title = 'סרוק ברקוד';
  btn.innerHTML = '📷 סרוק'; btn.onclick = openScanner;
  toolbar.appendChild(btn);
}


// ══════════════════════════════════════════════════
// PROFILE EDIT SYSTEM
// ══════════════════════════════════════════════════

let _peAvatar = { type: 'emoji', value: '🛒', emoji: null }; // working copy during edit

// ── OPEN PROFILE EDIT MODAL ──
window.openProfileEdit = function() {
  const m = myProfile || {};

  // Pre-fill name
  const nameInput = document.getElementById('pe-name-input');
  nameInput.value = myName || '';
  document.getElementById('pe-name-preview').textContent = myName || 'שמך';

  // Pre-fill avatar
  _peAvatar = {
    type:  m.avatarType  || 'emoji',
    value: m.avatarValue || '🛒',
    emoji: m.avatarEmoji || null,
  };
  updatePeAvatarPreview();

  // Render grids
  renderPeEmojiGrid();
  renderPeCartoonGrid();

  // Switch to current tab
  switchAvTab(_peAvatar.type, null);

  // Close members modal first
  closeOL2('members-overlay');
  document.getElementById('profile-edit-overlay').classList.add('show');
};

// ── SWITCH AVATAR TAB ──
window.switchAvTab = function(type, clickedEl) {
  // Update tab styles
  document.querySelectorAll('.av-tab').forEach(t => t.classList.remove('active'));
  if (clickedEl) clickedEl.classList.add('active');
  else {
    // Activate by type
    const tabs = document.querySelectorAll('.av-tab');
    const map = { emoji: 0, cartoon: 1, photo: 2 };
    if (tabs[map[type]]) tabs[map[type]].classList.add('active');
  }
  // Show/hide panels
  document.getElementById('pe-emoji-panel').classList.toggle('show',   type === 'emoji');
  document.getElementById('pe-cartoon-panel').classList.toggle('show', type === 'cartoon');
  document.getElementById('pe-photo-panel').classList.toggle('show',   type === 'photo');
};

// ── RENDER EMOJI GRID ──
function renderPeEmojiGrid() {
  const grid = document.getElementById('pe-emoji-grid');
  if (!grid || grid.dataset.rendered) return;
  grid.innerHTML = EMOJIS.map(e =>
    `<button class="emoji-btn${_peAvatar.value===e&&_peAvatar.type==='emoji'?' sel':''}"
      onclick="pickPeEmoji('${e}')">${e}</button>`
  ).join('');
  grid.dataset.rendered = '1';
}

function renderPeCartoonGrid() {
  const grid = document.getElementById('pe-cartoon-grid');
  if (!grid || grid.dataset.rendered) return;
  grid.innerHTML = CARTOONS.map(c =>
    `<button class="cartoon-btn${_peAvatar.value===c.id&&_peAvatar.type==='cartoon'?' sel':''}"
      onclick="pickPeCartoon('${c.id}','${c.e}')">${c.e}</button>`
  ).join('');
  grid.dataset.rendered = '1';
}

window.pickPeEmoji = function(emoji) {
  _peAvatar = { type: 'emoji', value: emoji, emoji: null };
  updatePeAvatarPreview();
  document.querySelectorAll('#pe-emoji-grid .emoji-btn').forEach(b =>
    b.classList.toggle('sel', b.textContent === emoji));
};

window.pickPeCartoon = function(id, emoji) {
  _peAvatar = { type: 'cartoon', value: id, emoji };
  updatePeAvatarPreview();
  document.querySelectorAll('#pe-cartoon-grid .cartoon-btn').forEach(b =>
    b.classList.toggle('sel', b.textContent === emoji));
};

window.handleProfilePhotoEdit = async function(input) {
  const file = input.files[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { toast('⚠️ תמונה גדולה מדי (מקס 5MB)'); return; }
  let dataUrl;
  try { dataUrl = await compressImage(file, 200); } catch (_) { toast(AVATAR_TOO_LARGE); return; }
  _peAvatar = { type: 'photo', value: dataUrl };
  updatePeAvatarPreview();
  document.getElementById('pe-photo-preview').textContent = '✅ תמונה נטענה — לחץ "שמור" לאישור';
};

function updatePeAvatarPreview() {
  const wrap    = document.getElementById('pe-avatar-preview');
  const content = document.getElementById('pe-avatar-content');
  if (!wrap || !content) return;

  if (_peAvatar.type === 'photo' && _peAvatar.value) {
    const src = _peAvatar.value;
    content.innerHTML = `<img src="${esc(src)}" style="width:100%;height:100%;object-fit:cover;border-radius:50%">`;
  } else {
    const e = _peAvatar.type === 'cartoon' ? (_peAvatar.emoji || '🧑') : (_peAvatar.value || '🛒');
    content.innerHTML = `<span style="font-size:34px">${esc(e)}</span>`;
  }
}

// ── SAVE PROFILE EDIT ──
window.saveProfileEdit = async function() {
  const name = document.getElementById('pe-name-input').value.trim();
  if (!name) { toast('⚠️ הכנס שם תצוגה'); return; }

  const avatarValue = _peAvatar.value;
  const avatarType  = _peAvatar.type;
  const avatarEmoji = _peAvatar.emoji || null;

  if (_avatarTooLarge(avatarType, avatarValue)) { toast(AVATAR_TOO_LARGE); return; }

  const updatedProfile = {
    displayName: name,
    avatarType,
    avatarValue,
    avatarEmoji,
  };

  // Update local state
  myName    = name;
  myProfile = { ...myProfile, ...updatedProfile };
  localStorage.setItem('fsl_profile', JSON.stringify(myProfile));

  // Validate: do not store blob: URLs or data: URLs in Firebase
  if (avatarType === 'photo' && avatarValue && avatarValue.startsWith('blob:')) {
    toast('⚠️ שגיאה בהעלאת תמונה — נסה שוב'); return;
  }

  // Update groups/{groupId}/members/{myId} — triggers onValue → re-render
  if (db && groupId && myId) {
    try {
      await update(ref(db, `groups/${groupId}/members/${myId}`), {
        userId:      myId,
        displayName: name,
        avatarType,
        avatarValue,
        avatarEmoji,
        role:      'member',
        updatedAt: Date.now(),
      });
      console.log('[profile-edit] Firebase member updated');
    } catch (e) {
      console.warn('[profile-edit] Firebase update failed:', e.message);
    }
  }

  // Also update users/{myId}/groups/{groupId} entry
  if (db && myId && groupId) {
    try {
      await update(ref(db, `users/${myId}/groups/${groupId}`), {
        groupName,
        role: 'member',
      });
    } catch (_) {}
  }

  // Update header avatar display
  updateHeaderAvatar();

  closeOL2('profile-edit-overlay');
  toast(`✅ פרופיל עודכן — שלום ${name}!`);

  // Re-render list to show updated attribution
  renderList();
};

// ── UPDATE HEADER AVATAR ──
function updateHeaderAvatar() {
  const hdrAv = document.getElementById('hdr-my-avatar');
  if (!hdrAv) return;
  const m = myProfile || {};
  if (m.avatarType === 'photo' && m.avatarValue) {
    hdrAv.innerHTML = `<img src="${esc(m.avatarValue)}" style="width:100%;height:100%;object-fit:cover;border-radius:50%">`;
  } else {
    const e = m.avatarType === 'cartoon' ? (m.avatarEmoji || '🧑') : (m.avatarValue || '👤');
    hdrAv.textContent = e;
  }
}


// ══════════════════════════════════════════════════
// FAVORITES SYSTEM v1.0
// Firebase path: favorites/{groupId}/{itemId}
// Source of truth: favorites collection only
// ══════════════════════════════════════════════════

// ── UTILS ──

// Collapse duplicate names — keeps the entry for the current session's UID,
// or the most-recently-updated entry when neither is the current session.
// After selecting the winner, merges "richer" profile fields from the loser
// so a stale default on the winner never silently downgrades role or avatar.
// Runs at render time; no Firebase writes.
function dedupMembers(list) {
  const seen = new Map(); // normalizedName → { winner, loser | null }

  for (const m of list) {
    const key = normalizeName(m.displayName || m.name || '');
    if (!key) continue;
    const existing = seen.get(key);
    if (!existing) { seen.set(key, { winner: m, loser: null }); continue; }

    const mTs    = m.updatedAt || m.joined || 0;
    const exTs   = existing.winner.updatedAt || existing.winner.joined || 0;
    const mIsMe  = (m.uid || m.id) === myId;
    const exIsMe = (existing.winner.uid || existing.winner.id) === myId;

    let winner, loser;
    if      (mIsMe)               { winner = m;               loser = existing.winner; }
    else if (exIsMe)              { winner = existing.winner; loser = m; }
    else if (mTs > exTs)          { winner = m;               loser = existing.winner; }
    else                          { winner = existing.winner; loser = m; }

    seen.set(key, { winner, loser });
  }

  return Array.from(seen.values()).map(({ winner, loser }) => {
    if (!loser) return winner;
    // Merge richer fields from loser so winner is never silently downgraded.
    const merged = { ...winner };
    // Role: admin outranks member — never strip admin
    if (loser.role === 'admin' && merged.role !== 'admin') merged.role = 'admin';
    if (loser.roles?.admin && !merged.roles?.admin)
      merged.roles = { ...(merged.roles || {}), admin: true };
    // Avatar: prefer non-default over default emoji '👤'
    const winnerIsDefault = !merged.avatarType || merged.avatarType === 'emoji' &&
                            (merged.avatarValue === '👤' || !merged.avatarValue);
    const loserIsRicher   = loser.avatarType && !(loser.avatarType === 'emoji' &&
                            (loser.avatarValue === '👤' || !loser.avatarValue));
    if (winnerIsDefault && loserIsRicher) {
      merged.avatarType  = loser.avatarType;
      merged.avatarValue = loser.avatarValue;
      merged.avatarEmoji = loser.avatarEmoji;
    }
    return merged;
  });
}

// Normalize name for duplicate detection
function normalizeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[\u0591-\u05C7]/g, '') // strip Hebrew niqqud
    .replace(/\s+/g, '')
    .replace(/[^\w\u0590-\u05FF]/g, '');
}

// Check if an item name/barcode is already in favorites
function isItemInFavorites(name, barcode) {
  const norm = normalizeName(name);
  return Object.values(favorites).some(f =>
    (barcode && f.barcode && f.barcode === barcode) ||
    normalizeName(f.name) === norm
  );
}

// Check if an item name/barcode exists in the active shopping list
function isItemInActiveList(name, barcode) {
  const norm = normalizeName(name);
  return Object.values(items).some(i =>
    !i.bought && (
      (barcode && i.barcode && i.barcode === barcode) ||
      normalizeName(i.name) === norm
    )
  );
}

// Find existing shopping list item by name/barcode
function findExistingListItem(name, barcode) {
  const norm = normalizeName(name);
  const entry = Object.entries(items).find(([, i]) =>
    !i.bought && (
      (barcode && i.barcode && i.barcode === barcode) ||
      normalizeName(i.name) === norm
    )
  );
  return entry ? { id: entry[0], ...entry[1] } : null;
}

// ── TOGGLE SAVED FAVORITE (from shopping list item star button) ──
window.toggleSavedFavorite = async function(itemId, name, barcode) {
  if (!groupId) return;
  const alreadySaved = isItemInFavorites(name, barcode);
  _haptic(alreadySaved ? 12 : 18);

  if (alreadySaved) {
    // Remove from favorites — find its key
    const entry = Object.entries(favorites).find(([, f]) =>
      (barcode && f.barcode === barcode) ||
      normalizeName(f.name) === normalizeName(name)
    );
    if (entry) {
      try {
        await remove(ref(db, `favorites/${groupId}/${entry[0]}`));
        toast('☆ הוסר ממועדפים');
        console.log('[favorites] removed:', name);
      } catch (e) { toast('❌ ' + e.message); }
    }
  } else {
    // Add to favorites
    const item = items[itemId] || {};
    const favId = 'fav_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    try {
      await set(ref(db, `favorites/${groupId}/${favId}`), {
        itemId:         favId,
        name:           sanitize(name, 200),
        normalizedName: normalizeName(name),
        barcode:        barcode || null,
        defaultQty:     item.qty || 1,
        unit:           item.unit || null,
        category:       item.category || null,
        addedBy:        myId,
        addedByName:    myName,
        addedAt:        Date.now(),
        updatedAt:      Date.now(),
      });
      toast('⭐ נוסף למועדפים!');
      console.log('[favorites] saved:', name);
    } catch (e) { toast('❌ ' + e.message); }
  }
};

// ── ADD SINGLE FAVORITE TO SHOPPING LIST ──
window.addFavoriteToList = async function(favId) {
  const fav = favorites[favId];
  if (!fav || !groupId) return;

  // Duplicate detection — prefer increasing quantity
  const existing = findExistingListItem(fav.name, fav.barcode);

  if (existing) {
    // STRATEGY A: increase quantity
    const newQty = (existing.qty || 1) + (fav.defaultQty || 1);
    try {
      await update(ref(db, `groups/${groupId}/items/${existing.id}`), { qty: newQty });
      toast(`➕ כמות עודכנה: ${fav.name} × ${newQty}`);
      console.log('[favorites] qty increased:', fav.name, '->', newQty);
    } catch (e) { toast('❌ ' + e.message); }
    return;
  }

  // Add as new item
  const m = myProfile || {};
  const newRef = push(ref(db, `groups/${groupId}/items`));
  try {
    await set(newRef, {
      name:               fav.name,
      barcode:            fav.barcode || null,
      qty:                fav.defaultQty || 1,
      bought:             false,
      fav:                false,
      addedByUserId:      myId,
      addedByDisplayName: myName,
      addedByAvatarType:  m.avatarType  || 'emoji',
      addedByAvatarValue: m.avatarValue || '👤',
      addedByAvatarEmoji: m.avatarEmoji || null,
      addedAt:            Date.now(),
      ts:                 Date.now(),
    });
    toast(`✅ ${fav.name} נוסף לרשימה`);
    console.log('[favorites] added to list:', fav.name);

    // Switch to list tab to show the item
    window.setTab('all');
  } catch (e) { toast('❌ ' + e.message); }
};

// ── ADD ALL FAVORITES TO SHOPPING LIST ──
window.addAllFavoritesToList = async function() {
  const favList = Object.entries(favorites);
  if (!favList.length) return;

  const btn = document.getElementById('add-all-fav-btn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ מוסיף...'; }

  let added = 0, updated = 0;
  const m = myProfile || {};

  for (const [favId, fav] of favList) {
    const existing = findExistingListItem(fav.name, fav.barcode);
    if (existing) {
      // Increase quantity for already-in-list items
      const newQty = (existing.qty || 1) + (fav.defaultQty || 1);
      try {
        await update(ref(db, `groups/${groupId}/items/${existing.id}`), { qty: newQty });
        updated++;
      } catch (e) { console.warn('[favorites] qty update failed:', e.message); }
    } else {
      const newRef = push(ref(db, `groups/${groupId}/items`));
      try {
        await set(newRef, {
          name:               fav.name,
          barcode:            fav.barcode || null,
          qty:                fav.defaultQty || 1,
          bought:             false,
          fav:                false,
          addedByUserId:      myId,
          addedByDisplayName: myName,
          addedByAvatarType:  m.avatarType  || 'emoji',
          addedByAvatarValue: m.avatarValue || '👤',
          addedByAvatarEmoji: m.avatarEmoji || null,
          addedAt:            Date.now(),
          ts:                 Date.now(),
        });
        added++;
      } catch (e) { console.warn('[favorites] add failed:', e.message); }
    }
  }

  if (btn) { btn.disabled = false; btn.textContent = '➕ הוסף הכל'; }

  const parts = [];
  if (added > 0)   parts.push(`✅ ${added} נוספו`);
  if (updated > 0) parts.push(`➕ ${updated} עודכנו`);
  toast(parts.join(' · ') || '✅ הכל ברשימה');

  console.log('[favorites] addAll:', { added, updated });

  // Switch to list
  window.setTab('all');
};

// ── REMOVE FROM FAVORITES ──
window.removeFavorite = async function(favId) {
  const fav = favorites[favId];
  if (!fav) return;
  try {
    await remove(ref(db, `favorites/${groupId}/${favId}`));
    toast('☆ הוסר ממועדפים');
    console.log('[favorites] removed:', fav.name);
  } catch (e) { toast('❌ ' + e.message); }
};

// ── CHANGE DEFAULT QTY OF FAVORITE ──
window.changeFavQty = function(favId, delta) {
  const fav = favorites[favId];
  if (!fav || !groupId) return;
  const newQty = Math.max(1, (fav.defaultQty || 1) + delta);
  update(ref(db, `favorites/${groupId}/${favId}`), { defaultQty: newQty })
    .catch(e => console.warn('[fav-qty] failed:', e.message));
};

// ── CLEAR ATTACHED PRODUCT FROM FAVORITE ──
window.clearFavProduct = function(favId, ev) {
  if (ev) ev.stopPropagation();
  if (!groupId) return;
  update(ref(db, `favorites/${groupId}/${favId}`), { attached: null })
    .catch(e => console.warn('[fav-clear] failed:', e.message));
};

// ── RENDER FAVORITES PANEL ──
function renderFavoritesPanel() {
  const wrap = document.getElementById('fav-list-content');
  const badge = document.getElementById('fav-count-badge');
  const addAllBtn = document.getElementById('add-all-fav-btn');
  if (!wrap) return;

  const favList = Object.entries(favorites)
    .map(([id, f]) => ({ ...f, _id: id }))
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));

  // Update count badge
  if (badge) badge.textContent = favList.length ? `(${favList.length})` : '';

  // Enable/disable add-all button
  if (addAllBtn) addAllBtn.disabled = favList.length === 0;

  if (!favList.length) {
    wrap.innerHTML = `
      <div class="fav-empty">
        <div class="fav-em">⭐</div>
        <p>אין מועדפים עדיין<br>
          <span style="font-size:11px;opacity:.7">
            לחץ ☆ ליד פריט ברשימה כדי לשמור אותו כמועדף
          </span>
        </p>
      </div>`;
    return;
  }

  wrap.innerHTML = favList.map(fav => {
    const inList = isItemInActiveList(fav.name, fav.barcode);
    const qty    = fav.defaultQty || 1;
    const at     = fav.attached;

    // ip-tile — product attachment
    let ipTile;
    if (at && at.name) {
      const label   = esc(at.name.split(' ').slice(0, 3).join(' '));
      const iconHtml = at.image
        ? `<img class="ip-tile-img" src="${esc(at.image)}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='block'"><span class="ip-tile-icon" style="display:none">${_ipEmoji(fav.name)}</span>`
        : `<span class="ip-tile-icon">${_ipEmoji(fav.name)}</span>`;
      ipTile = `<div class="ip-tile-wrap">
        <button class="ip-tile has-product" onclick="openBrandPicker('fav-attach','${_jsq(fav._id)}','${encodeURIComponent(fav.name||'').replace(/'/g,'%27')}')" title="${label}">
          ${iconHtml}
          <span class="ip-tile-label">${label}</span>
        </button>
        <button class="ip-clear-btn" onclick="clearFavProduct('${_jsq(fav._id)}',event)" title="הסר מוצר">✕</button>
      </div>`;
    } else {
      ipTile = `<button class="ip-tile" onclick="openBrandPicker('fav-attach','${_jsq(fav._id)}','${encodeURIComponent(fav.name||'').replace(/'/g,'%27')}')" title="בחר מוצר ספציפי">
        <span class="ip-tile-icon">${_ipEmoji(fav.name)}</span>
        <span class="ip-tile-label" style="color:var(--muted)">בחר מוצר</span>
      </button>`;
    }

    return `
      <div class="fav-item-card${inList ? ' in-list' : ''}">
        ${ipTile}
        <div class="fav-item-body">
          <div class="fav-item-name">${esc(fav.name)}</div>
          <div class="qty-row">
            <button class="qty-btn" onclick="changeFavQty('${_jsq(fav._id)}',-1)">−</button>
            <span class="qty-num">${esc(qty)}</span>
            <button class="qty-btn" onclick="changeFavQty('${_jsq(fav._id)}',1)">+</button>
            ${inList ? `<span class="fav-in-list-badge">✅ ברשימה</span>` : ''}
          </div>
        </div>
        <div class="fav-actions">
          <button class="fav-add-btn${inList ? ' in-list' : ''}"
            onclick="addFavoriteToList('${_jsq(fav._id)}')"
            title="${inList ? 'הוסף עוד אחד' : 'הוסף לרשימה'}">
            ${inList ? '➕' : '+'}
          </button>
          <button class="fav-remove-btn"
            onclick="removeFavorite('${_jsq(fav._id)}')"
            title="הסר ממועדפים">
            ✕
          </button>
        </div>
      </div>`;
  }).join('');
}


// ══════════════════════════════════════════════════
// MULTI-GROUP SYSTEM v1.0
// Firebase: users/{userId}/groups/{groupId}
//           groups/{groupId}/members/{userId}
// ══════════════════════════════════════════════════

// Active Firebase listeners — stored so we can detach when switching groups
let _groupListeners = []; // array of unsubscribe functions

// My groups map: groupId → { groupId, groupName, role, joinedAt }
let myGroups = {};

// ── DETACH ALL GROUP LISTENERS ──
function detachGroupListeners() {
  _groupListeners.forEach(unsub => { try { unsub(); } catch(_) {} });
  _groupListeners = [];
  // Also stop notification listener for previous group
  stopNotificationListener();
  _allNotifications = {};
  updateNotifBadge();
  console.log('[multi-group] listeners detached');
}

// ── ATTACH GROUP LISTENERS (replaces connectToGroup body) ──
function attachGroupListeners() {
  detachGroupListeners();

  const unsubItems = onValue(ref(db, `groups/${groupId}/items`), snap => {
    items = _cleanRecords(snap.val());
    renderList(); renderPrices(); updateCounts();
  });
  const mbKey = membershipKey(auth, groupId);   // BC-23D: evidence applies only to this user+group
  const unsubMembers = onValue(ref(db, `groups/${groupId}/members`), snap => {
    members = _cleanRecords(snap.val());
    renderAvatars();
    renderList();      // ← live avatar update on all items
    renderProfile();   // ← update header avatar if own profile changed
    updateHeaderAvatar();
    _mbOnMembersEvent({ members: snap.val(), uid: sessionUid(auth) }, mbKey);
  }, err => _mbOnMembersEvent({ error: err }, mbKey));
  const unsubPrices = onValue(ref(db, `groups/${groupId}/prices`), snap => {
    prices = snap.val() || {};
    if (curTab === 'price') renderPrices();
  });
  const unsubFavs = onValue(ref(db, `favorites/${groupId}`), snap => {
    favorites = _cleanRecords(snap.val());
    if (curTab === 'fav') renderFavoritesPanel();
    renderList();
    updateCounts();
  });
  const unsubMyGroups = onValue(ref(db, `users/${myId}/groups`), snap => {
    myGroups = snap.val() || {};
    renderGroupDropdown();
  });

  _groupListeners.push(unsubItems, unsubMembers, unsubPrices, unsubFavs, unsubMyGroups, _watchNotices());
  console.log('[multi-group] listeners attached for', groupId);

  // Start notification listener for new group
  startGroupNotifications();
}

// ── SWITCH TO A DIFFERENT GROUP ──
window.switchGroup = async function(newGroupId) {
  if (newGroupId === groupId) { closeGroupDropdown(); return; }

  // Look up group name from myGroups or Firebase
  let newGroupName = myGroups[newGroupId]?.groupName || '';
  if (!newGroupName) {
    try {
      const snap = await get(ref(db, `groups/${newGroupId}/info`));
      if (snap.exists()) newGroupName = snap.val().name || newGroupId;
    } catch(_) { newGroupName = newGroupId; }
  }

  console.log('[multi-group] switching to', newGroupId, newGroupName);

  // Update state
  groupId   = newGroupId;
  groupName = newGroupName;
  items = {}; members = {}; prices = {}; favorites = {};
  _updateListTotals();

  // Persist active group
  localStorage.setItem('activeGroupId', groupId);
  saveLocal();

  // Update header
  document.getElementById('hdr-group-name').textContent = groupName;
  document.getElementById('hdr-group-code').textContent = groupId;
  if (document.getElementById('modal-code'))
    document.getElementById('modal-code').textContent = groupId;

  // Ensure we're in the members list for this group
  await ensureGroupMembership(newGroupId, newGroupName);

  // Reattach listeners
  attachGroupListeners();

  // Reset tab to list
  setTab('all');
  closeGroupDropdown();
  toast(`📂 עברת לקבוצה: ${groupName}`);
};

// ── ENSURE MEMBERSHIP in the group ──
async function ensureGroupMembership(gId, gName) {
  // ── 1. Always resolve the real Firebase UID first ──
  let fbUser;
  try { fbUser = await waitForAuthReady(); }
  catch(e) { console.error('[auth] ensureGroupMembership: waitForAuthReady failed:', e.message); return; }
  const realUid = fbUser.uid;

  // ── 2. Correct myId if it was set to a fake local UID before auth resolved ──
  if (myId !== realUid) {
    console.warn('[auth] myId mismatch — correcting', JSON.stringify(myId), '→', realUid);
    myId = realUid;
    saveLocal();
  }

  // ── 3. RG-03: refresh our OWN EXISTING member record only. A missing record means the
  //    membership was lost (left elsewhere / revoked): never recreate it — rejoining needs a
  //    new invitation (the rules enforce the same; this avoids any silent self-restore).
  try {
    const mine = await get(ref(db, `groups/${gId}/members/${realUid}`));
    if (!mine.exists()) throw new Error('PERMISSION_DENIED: membership missing');
    // R1: a device without a local name or picture takes them from the family and never erases them.
    const stored = mine.val();
    if (!myName) myName = stored.displayName || stored.name || '';
    if (!myProfile?.avatarValue && stored.avatarValue) {
      myProfile = { displayName: myName, avatarType: stored.avatarType || 'emoji', avatarValue: stored.avatarValue, avatarEmoji: stored.avatarEmoji || null };
      localStorage.setItem('fsl_profile', JSON.stringify(myProfile));
    }
    const m = myProfile || {};
    await update(ref(db, `groups/${gId}/members/${realUid}`), {
      userId:      realUid,
      ...(myName ? { displayName: myName } : {}),
      avatarType:  m.avatarType  || 'emoji',
      avatarValue: m.avatarValue || '👤',
      avatarEmoji: m.avatarEmoji || null,
      role:        'member',
      updatedAt:   Date.now(),
    });
    _membershipOk = true;

    // ── 4. Detect stale fake u_* members (warn, don't auto-delete) ──
    get(ref(db, `groups/${gId}/members`)).then(snap => {
      if (!snap.exists()) return;
      const fakeKeys = Object.keys(snap.val()).filter(k => /^u_\d{10,}$/.test(k));
      if (fakeKeys.length) {
        console.warn('[auth] Recovered fake local UID membership — fake keys:', fakeKeys,
          '| real UID now registered:', realUid);
      }
    }).catch(() => {});
  } catch(e) {
    _membershipOk = false;
    console.warn('[multi-group] ensureMembership (members write) failed:', e.message);
    if (_isDenied(e) && !_identityChanging && await _isCutOffNow(fbUser) !== true) {
      toast(INVITE_MSG.lost);   // RG-03: membership lost → ask a family member for a new invitation
    }
    return; // don't attempt users write if members write failed
  }

  // ── 5. users/{uid}/groups — best-effort, separate try/catch ──
  //    (may fail if no Firebase rule — non-critical, does not affect group access)
  try {
    await set(ref(db, `users/${realUid}/groups/${gId}`), {
      groupId:   gId,
      groupName: gName,
      role:      'member',
      joinedAt:  Date.now(),
    });
  } catch(ue) {
    console.warn('[auth] users path write skipped (add "users" rule to Firebase if needed):', ue.message);
  }
}

// ── RENDER GROUP DROPDOWN ──
function renderGroupDropdown() {
  const list = document.getElementById('gdrop-list');
  if (!list) return;

  const groupList = Object.values(myGroups)
    .sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0));

  if (!groupList.length) {
    list.innerHTML = `<div style="padding:8px 14px;font-size:12px;color:var(--muted)">
      אין קבוצות</div>`;
    return;
  }

  list.innerHTML = groupList.map(g => `
    <div class="gdrop-item${g.groupId === groupId ? ' active-group' : ''}"
      onclick="switchGroup('${_jsq(g.groupId)}')">
      <div class="gdrop-item-dot"></div>
      <div class="gdrop-item-name">${esc(g.groupName || g.groupId)}</div>
      <div class="gdrop-item-code">${esc(g.groupId)}</div>
    </div>`).join('');
}

// ── TOGGLE DROPDOWN ──
window.toggleGroupDropdown = function() {
  const dd    = document.getElementById('group-dropdown');
  const arrow = document.getElementById('gdrop-arrow');
  if (!dd) return;
  const isOpen = dd.classList.toggle('show');
  if (arrow) arrow.classList.toggle('open', isOpen);
  if (isOpen) {
    renderGroupDropdown();
    // Close on outside click
    setTimeout(() => {
      document.addEventListener('click', closeGroupDropdownOnOutside, { once: true });
    }, 0);
  }
};

function closeGroupDropdownOnOutside(e) {
  const dd = document.getElementById('group-dropdown');
  const sw = document.getElementById('group-switcher');
  if (dd && !sw?.contains(e.target)) closeGroupDropdown();
}

function closeGroupDropdown() {
  const dd    = document.getElementById('group-dropdown');
  const arrow = document.getElementById('gdrop-arrow');
  dd?.classList.remove('show');
  arrow?.classList.remove('open');
  // Also close the group sheet if it's open
  closeGroupSheet();
}

// ── GROUP SHEET ──────────────────────────────────────────────────────

// ── GROUP SHEET STATE ─────────────────────────────────────────────────
let _gsSwipeStartY = 0, _gsSwipeActive = false;

window.openGroupSheet = function() {
  _renderGroupSheet();
  _renderVersionFooter();
  loadAgentToken();
  document.getElementById('gs-overlay').classList.add('show');
  const sheet = document.getElementById('gs-sheet');
  sheet.classList.add('show');
  _renderAccountRow();
  sheet.scrollTop = 0;
  document.body.classList.add('sheet-open');
  // Sticky shadow: add .scrolled to sticky-top when sheet is scrolled
  const stickyTop = document.getElementById('gs-sticky-top');
  function _onSheetScroll() {
    if (stickyTop) stickyTop.classList.toggle('scrolled', sheet.scrollTop > 8);
  }
  sheet._sheetScrollHandler = _onSheetScroll;
  sheet.addEventListener('scroll', _onSheetScroll, { passive: true });
  // Attach swipe-to-close
  sheet.addEventListener('touchstart', _gsTouchStart, { passive: true });
  sheet.addEventListener('touchmove',  _gsTouchMove,  { passive: false });
  sheet.addEventListener('touchend',   _gsTouchEnd,   { passive: true });
};

window.closeGroupSheet = function() {
  const overlay = document.getElementById('gs-overlay');
  const sheet   = document.getElementById('gs-sheet');
  if (!overlay || !sheet) return;
  // Fast ease-in for close (feels snappy vs the springy open)
  sheet.style.transition = 'transform .26s cubic-bezier(.55,0,.9,.45)';
  overlay.classList.remove('show');
  sheet.classList.remove('show');
  sheet.style.transform = '';
  document.body.classList.remove('sheet-open');
  // Remove sticky shadow
  const stickyTop = document.getElementById('gs-sticky-top');
  if (stickyTop) stickyTop.classList.remove('scrolled');
  // Clean up scroll listener
  if (sheet._sheetScrollHandler) {
    sheet.removeEventListener('scroll', sheet._sheetScrollHandler);
    sheet._sheetScrollHandler = null;
  }
  sheet.removeEventListener('touchstart', _gsTouchStart);
  sheet.removeEventListener('touchmove',  _gsTouchMove);
  sheet.removeEventListener('touchend',   _gsTouchEnd);
  // Restore spring transition after close animation
  setTimeout(() => { if (sheet) sheet.style.transition = ''; }, 300);
};

function _gsTouchStart(e) {
  // Don't hijack taps on interactive elements — let click fire normally
  if (e.target.closest('button,a,input,select,textarea')) { _gsSwipeActive = false; return; }
  const sheet = document.getElementById('gs-sheet');
  // Only start swipe-down tracking when at the top of the scroll area
  if (sheet.scrollTop > 4) { _gsSwipeActive = false; return; }
  _gsSwipeStartY = e.touches[0].clientY;
  _gsSwipeActive = true;
}
function _gsTouchMove(e) {
  if (!_gsSwipeActive) return;
  const dy = e.touches[0].clientY - _gsSwipeStartY;
  if (dy <= 0) return;
  e.preventDefault(); // prevent page scroll while dragging the sheet down
  document.getElementById('gs-sheet').style.transform = `translateY(${Math.min(dy, 300)}px)`;
}
function _gsTouchEnd(e) {
  if (!_gsSwipeActive) return;
  _gsSwipeActive = false;
  const dy = e.changedTouches[0].clientY - _gsSwipeStartY;
  if (dy > 90) {
    closeGroupSheet();
  } else {
    // Spring back — same spring curve as open for consistency
    const sheet = document.getElementById('gs-sheet');
    sheet.style.transition = 'transform .38s cubic-bezier(.34,1.28,.64,1)';
    sheet.style.transform = '';
    setTimeout(() => { sheet.style.transition = ''; }, 420);
  }
}

// Esc key closes any open sheet/drawer
(function _registerEscKey() {
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    closeGroupSheet();
    if (typeof closeFilterDrawer === 'function') closeFilterDrawer();
    if (typeof closeProductModal === 'function') closeProductModal();
  });
})();

function _renderGroupSheet() {
  // Hero
  const heroName = document.getElementById('gs-hero-name');
  const heroCode = document.getElementById('gs-hero-code');
  if (heroName) heroName.textContent = groupName || 'משפחה';
  if (heroCode) heroCode.textContent = groupId   || '------';

  // Members — smart ordering: me → admins → online → offline
  const membersEl = document.getElementById('gs-members');
  if (membersEl) {
    const mList = dedupMembers(Object.values(members || {}));
    if (!mList.length) {
      membersEl.innerHTML =
        `<div style="padding:10px 20px;font-size:12px;color:var(--muted)">אין חברים עדיין</div>`;
    } else {
      const NOW = Date.now();
      const ONLINE_TTL = 5 * 60 * 1000; // 5 min window = "online"
      mList.sort((a, b) => {
        // Tier 0 — me
        const aMe = (a.uid || a.id) === myId ? 0 : 1;
        const bMe = (b.uid || b.id) === myId ? 0 : 1;
        if (aMe !== bMe) return aMe - bMe;
        // Tier 1 — admins
        const aAdm = a.roles?.admin ? 0 : 1;
        const bAdm = b.roles?.admin ? 0 : 1;
        if (aAdm !== bAdm) return aAdm - bAdm;
        // Tier 2 — recently seen (online)
        const aOn = (a.lastSeen || 0) > NOW - ONLINE_TTL ? 0 : 1;
        const bOn = (b.lastSeen || 0) > NOW - ONLINE_TTL ? 0 : 1;
        if (aOn !== bOn) return aOn - bOn;
        // Tier 3 — alphabetical
        return (a.displayName || a.name || '').localeCompare(b.displayName || b.name || '', 'he');
      });

      // Lazy render: show first 20 immediately, collapse the rest
      const LAZY_LIMIT = 20;
      const visible = mList.slice(0, LAZY_LIMIT);
      const hidden  = mList.slice(LAZY_LIMIT);

      function _memberRow(m) {
        const name  = m.displayName || m.name || '?';
        const uid   = m.uid || m.id;
        const isMe  = uid === myId;
        const isAdm = m.roles?.admin === true;
        const isOn  = isMe || (m.lastSeen || 0) > NOW - ONLINE_TTL;
        let avHtml;
        if (m.avatarType === 'photo' && m.avatarValue && !m.avatarValue.startsWith('blob:')) {
          avHtml = `<div class="gs-mem-av"><img src="${esc(m.avatarValue)}" loading="lazy"></div>`;
        } else {
          const e = m.avatarType === 'cartoon' ? (m.avatarEmoji || '🧑')
                  : (m.avatarValue || name.charAt(0) || '?');
          avHtml = `<div class="gs-mem-av">${esc(e)}</div>`;
        }
        const dot = `<div class="gs-mem-dot${isOn ? ' online' : ''}"></div>`;
        const meLabel   = isMe  ? `<span style="font-size:9px;background:var(--accent-dim);color:var(--accent);border-radius:4px;padding:1px 5px;font-weight:700;margin-right:5px">אני</span>` : '';
        const admLabel  = isAdm && !isMe ? `<span style="font-size:9px;background:rgba(99,102,241,.15);color:#a5b4fc;border-radius:4px;padding:1px 5px;font-weight:700;margin-right:5px">מנהל</span>` : '';
        const status    = isMe ? 'מחובר' : isOn ? 'פעיל עכשיו' : 'חבר קבוצה';
        return `<div class="gs-member">${avHtml}<div class="gs-mem-info"><div class="gs-mem-name">${meLabel}${admLabel}${esc(name)}</div><div class="gs-mem-status">${status}</div></div>${dot}</div>`;
      }

      let html = visible.map(_memberRow).join('');
      if (hidden.length) {
        const collapsedHtml = hidden.map(_memberRow).join('');
        html += `<div id="gs-members-more" style="display:none">${collapsedHtml}</div>
          <button onclick="
            document.getElementById('gs-members-more').style.display='';
            this.style.display='none';
          " style="display:flex;align-items:center;justify-content:center;gap:6px;
            width:100%;padding:10px 20px;background:none;border:none;
            font-family:'Rubik',sans-serif;font-size:12px;font-weight:600;
            color:var(--muted);cursor:pointer">
            ▾ עוד ${hidden.length} חברים
          </button>`;
      }
      membersEl.innerHTML = html;
    }
  }

  // Groups list (switch group)
  const groupsEl = document.getElementById('gs-groups-list');
  if (groupsEl) {
    const gList = Object.values(typeof myGroups !== 'undefined' ? myGroups : {})
      .sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0));
    if (gList.length <= 1) {
      // Only one group — hide the section
      groupsEl.closest ? (groupsEl.innerHTML = '') : (groupsEl.innerHTML = '');
      const label = groupsEl.previousElementSibling;
      if (label && label.classList.contains('gs-sec-label')) label.style.display = 'none';
      const sep   = groupsEl.nextElementSibling;
      if (sep   && sep.classList.contains('gs-sep'))       sep.style.display   = 'none';
    } else {
      groupsEl.previousElementSibling?.style &&
        (groupsEl.previousElementSibling.style.display = '');
      groupsEl.nextElementSibling?.style &&
        (groupsEl.nextElementSibling.style.display = '');
      groupsEl.innerHTML = gList.map(g => {
        const isActive = g.groupId === groupId;
        return `<div class="gs-grp-item${isActive ? ' active-g' : ''}"
            onclick="switchGroup('${_jsq(g.groupId)}'); closeGroupSheet()">
          <div class="gs-grp-dot"></div>
          <div class="gs-grp-name">${esc(g.groupName || g.groupId)}</div>
          ${!isActive ? `<div class="gs-grp-code">${esc(g.groupId)}</div>` : ''}
          ${isActive  ? `<span class="gs-grp-chk">✓</span>` : ''}
        </div>`;
      }).join('');
    }
  }
}

// Leave group — removes member from Firebase then resets to onboarding
window.confirmLeaveGroup = async function() {
  const ok = await appConfirm({                      // FS-UX-DIALOG-001
    title: 'עזיבת קבוצה',
    body: `עזוב את "${groupName}"?\nכדי לחזור תצטרך קישור הזמנה חדש מבן משפחה.`,
    confirmLabel: 'עזוב קבוצה',
    icon: '🚪',
  });
  if (!ok) return;
  closeGroupSheet();
  try {
    await _leaveFamily(groupId, groupName);
  } catch(e) {
    console.error('[leaveGroup] remove failed:', e.message);
    toast('שגיאה ביציאה מהקבוצה — נסה שוב');
    return;
  }
  groupId = ''; groupName = '';
  ['fsl_v2', 'activeGroupId', 'fsl_groupId', 'fsl_groupName'].forEach(_ls.del);   // start-up opens another family, or the first screen
  location.reload();
};

// Wire: old dropdown toggle → sheet
window.toggleGroupDropdown = function() {
  openGroupSheet();
};

// ── OPEN JOIN/CREATE PANEL from dropdown ──
window.openJoinGroupPanel = function() {
  closeGroupDropdown();
  switchAddGroupTab('join');
  document.getElementById('add-group-overlay').classList.add('show');
};

window.openCreateGroupPanel = function() {
  closeGroupDropdown();
  switchAddGroupTab('create');
  document.getElementById('add-group-overlay').classList.add('show');
};

window.switchAddGroupTab = function(tab) {
  document.getElementById('ag-join-panel').style.display   = tab === 'join'   ? 'block' : 'none';
  document.getElementById('ag-create-panel').style.display = tab === 'create' ? 'block' : 'none';
  document.getElementById('agtab-join').className    = 'mbtn ' + (tab === 'join'   ? 'primary' : 'ghost');
  document.getElementById('agTab-create').className = 'mbtn ' + (tab === 'create' ? 'primary' : 'ghost');
};

// ── JOIN ANOTHER GROUP ──
window.joinAnotherGroup = async function() {
  const input = document.getElementById('ag-join-code');
  const raw = (input?.value || '').trim();
  if (!raw) { toast('⚠️ הדבק קישור הזמנה'); return; }
  let fbUser;
  try { fbUser = await waitForAuthReady(); }
  catch (_) { toast('לא הצלחנו להצטרף — בעיית אימות'); return; }
  const joined = await _joinWithInvite(raw, fbUser.uid, myName || 'חבר');   // RG-03: invitation required
  if (!joined) return;
  if (input) input.value = '';                                                 // do not keep the token in the DOM
  if (myGroups && !myGroups[joined.groupId]) myGroups[joined.groupId] = { groupId: joined.groupId, groupName: joined.groupName };
  closeOL2('add-group-overlay');
  await switchGroup(joined.groupId);
  toast(joined.already ? '✅ כבר חבר בקבוצה זו' : `✅ הצטרפת לקבוצה: ${joined.groupName}`);
};

// ── CREATE ANOTHER GROUP ──
window.createAnotherGroup = async function() {
  const name = document.getElementById('ag-create-name').value.trim();
  if (!name) { toast('⚠️ הכנס שם קבוצה'); return; }
  try {
    const fbUser = await waitForAuthReady();
    // RG-03: info + own member record in ONE atomic update (retries on ID collision)
    const newCode = await _createGroupAtomic(name, fbUser.uid, { name: myName || 'חבר', id: fbUser.uid, joined: Date.now() });
    if (myGroups && !myGroups[newCode]) myGroups[newCode] = { groupId: newCode, groupName: name };
    closeOL2('add-group-overlay');
    await switchGroup(newCode);
    toast(`✨ קבוצה נוצרה: ${name}`);
  } catch(e) { toast('❌ ' + (_isDenied(e) ? 'לא הצלחנו ליצור קבוצה — בדוק חיבור והרשאות' : e.message)); }
};

// ── renderProfile (called on members update) ──
function renderProfile() {
  const live = members[myId];
  if (!live) return;
  // Update local profile from Firebase if changed
  if (live.displayName && live.displayName !== myName) {
    myName = live.displayName;
  }
  if (live.avatarValue && myProfile) {
    myProfile.avatarType  = live.avatarType  || myProfile.avatarType;
    myProfile.avatarValue = live.avatarValue || myProfile.avatarValue;
    myProfile.avatarEmoji = live.avatarEmoji || myProfile.avatarEmoji;
    localStorage.setItem('fsl_profile', JSON.stringify(myProfile));
  }
  updateHeaderAvatar();
}


// ══════════════════════════════════════════════════
// NOTIFICATION SYSTEM v1.0
// Firebase: notifications/{groupId}/{notifId}
// Architecture ready for FCM, activity feed, mentions
// ══════════════════════════════════════════════════

// ── TYPES ──
const NOTIF_TYPES = {
  item_deleted:  { icon: '🗑',  verb: 'מחק את'        },
  item_bought:   { icon: '✅',  verb: 'סימן כנקנה את' },
  item_unbought: { icon: '↩️',  verb: 'ביטל קנייה של' },
  item_added:    { icon: '➕',  verb: 'הוסיף את'       },
  item_updated:  { icon: '✏️',  verb: 'עדכן את'        },
};

// ── NOTIFICATION LISTENER ──
let _notifListener = null;
let _allNotifications = {}; // { notifId: notifObj }

function startNotificationListener() {
  if (!db || !groupId || !myId) return;
  if (_notifListener) { _notifListener(); _notifListener = null; }

  _notifListener = onValue(
    ref(db, `notifications/${groupId}`),
    snap => {
      _allNotifications = snap.val() || {};
      updateNotifBadge();
    }
  );
  console.log('[notif] listener started for group', groupId);
}

function stopNotificationListener() {
  if (_notifListener) { _notifListener(); _notifListener = null; }
}

// ── UNREAD COUNT ──
function getUnreadCount() {
  return Object.values(_allNotifications).filter(n =>
    n.targetUsers?.[myId] &&           // addressed to me
    !n.readBy?.[myId] &&               // not read by me
    n.createdBy !== myId               // not my own action
  ).length;
}

function updateNotifBadge() {
  const badge = document.getElementById('notif-badge');
  if (!badge) return;
  const count = getUnreadCount();
  badge.textContent = count > 9 ? '9+' : count;
  badge.classList.toggle('show', count > 0);
}

// ── CREATE NOTIFICATION ──
// Reusable — call this from any action
async function createNotification({ type, itemId, itemName, targetUsersObj }) {
  if (!groupId || !myId || !itemName) return;
  // Don't notify if no other group members
  const otherMembers = Object.keys(members).filter(uid => uid !== myId);
  if (!otherMembers.length && !targetUsersObj) return;

  const targets = targetUsersObj || {};
  otherMembers.forEach(uid => { targets[uid] = true; });

  const m = myProfile || {};
  const notifId = `n_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;

  const notif = {
    type,
    itemId:          itemId || null,
    itemName:        sanitize(itemName, 200),
    createdBy:       myId,
    createdByName:   myName,
    createdByAvatar: m.avatarValue || '👤',
    createdByAvatarType: m.avatarType || 'emoji',
    targetUsers:     targets,
    readBy:          {},
    createdAt:       Date.now(),
  };

  try {
    await set(ref(db, `notifications/${groupId}/${notifId}`), notif);
    console.log('[notif] created:', type, itemName);
  } catch(e) {
    console.warn('[notif] create failed:', e.message);
  }
}

// ── MARK AS READ ──
async function markNotificationRead(notifId) {
  if (!notifId || !myId) return;
  try {
    await set(ref(db, `notifications/${groupId}/${notifId}/readBy/${myId}`), true);
  } catch(e) { console.warn('[notif] markRead failed:', e.message); }
}

window.markAllNotificationsRead = async function() {
  const unread = Object.keys(_allNotifications).filter(id => {
    const n = _allNotifications[id];
    return n.targetUsers?.[myId] && !n.readBy?.[myId] && n.createdBy !== myId;
  });
  await Promise.all(unread.map(id => markNotificationRead(id)));
  renderNotificationList();
};

// ── OPEN / CLOSE NOTIFICATIONS ──
window.openNotifications = function() {
  document.getElementById('notif-overlay').classList.add('show');
  document.body.classList.add('sheet-open');
  renderNotificationList();
  // Mark visible notifications as read after a short delay
  setTimeout(() => {
    Object.keys(_allNotifications).forEach(id => {
      const n = _allNotifications[id];
      if (n.targetUsers?.[myId] && !n.readBy?.[myId] && n.createdBy !== myId) {
        markNotificationRead(id);
      }
    });
  }, 1200);
};

window.closeNotifications = function() {
  document.getElementById('notif-overlay').classList.remove('show');
  document.body.classList.remove('sheet-open');
};

// ── RENDER NOTIFICATION LIST ──
function renderNotificationList() {
  const list = document.getElementById('notif-list');
  if (!list) return;

  const myNotifs = Object.entries(_allNotifications)
    .map(([id, n]) => ({ ...n, _id: id }))
    .filter(n => n.targetUsers?.[myId] && n.createdBy !== myId)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 50);

  if (!myNotifs.length) {
    list.innerHTML = `
      <div class="notif-empty">
        <div class="ne-icon">🔔</div>
        <p>אין התראות עדיין</p>
      </div>`;
    return;
  }

  list.innerHTML = myNotifs.map(n => {
    const isUnread = !n.readBy?.[myId];
    const meta = NOTIF_TYPES[n.type] || { icon: '📣', verb: 'עדכן' };
    const timeStr = formatNotifTime(n.createdAt);

    // Avatar
    let avHTML = '';
    if (n.createdByAvatarType === 'photo' && n.createdByAvatar &&
        !n.createdByAvatar.startsWith('blob:')) {
      avHTML = `<div class="notif-av">
        <img src="${esc(n.createdByAvatar)}" loading="lazy"></div>`;
    } else {
      const e = n.createdByAvatarType === 'cartoon'
        ? (n.createdByAvatar || '🧑')
        : (n.createdByAvatar || '👤');
      avHTML = `<div class="notif-av">${esc(e)}</div>`;
    }

    return `<div class="notif-item${isUnread ? ' unread' : ''}"
      onclick="markNotificationRead('${_jsq(n._id)}');this.classList.remove('unread')">
      ${avHTML}
      <div class="notif-body">
        <div class="notif-text">
          <strong>${esc(n.createdByName || 'מישהו')}</strong>
          ${meta.verb} <strong>${esc(n.itemName)}</strong>
          ${meta.icon}
        </div>
        <div class="notif-time">${timeStr}</div>
      </div>
    </div>`;
  }).join('');
}

// ── TIME FORMATTER ──
function formatNotifTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60000)  return 'עכשיו';
  if (diff < 3600000) return `לפני ${Math.round(diff/60000)} דקות`;
  if (diff < 86400000) return `לפני ${Math.round(diff/3600000)} שעות`;
  return new Date(ts).toLocaleDateString('he-IL');
}

// ── Hook notification listener into group connect/switch ──
// Called from attachGroupListeners
function startGroupNotifications() {
  startNotificationListener();
}

// ══════════════════════════════════════════════════
// DELETE CONFIRMATION SYSTEM
// ══════════════════════════════════════════════════

let _pendingDeleteId   = null;
let _pendingDeleteItem = null;

// ── SHOW CONFIRM DELETE MODAL ──
window.deleteItem = function(id) {
  const item = items[id];
  if (!item) return;

  _pendingDeleteId   = id;
  _pendingDeleteItem = item;

  // Populate modal
  document.getElementById('confirm-item-name').textContent = item.name || 'פריט';

  // Show who added it
  const addedMember  = members[item.addedByUserId] || null;
  const adderName    = addedMember?.displayName || item.addedByDisplayName || item.addedBy || '';
  const adderAvType  = addedMember?.avatarType  || item.addedByAvatarType  || 'emoji';
  const adderAvValue = addedMember?.avatarValue || item.addedByAvatarValue || '👤';
  const adderEmoji   = addedMember?.avatarEmoji || item.addedByAvatarEmoji || null;
  const isOtherUser  = item.addedByUserId && item.addedByUserId !== myId;

  const byEl = document.getElementById('confirm-item-by');
  if (adderName && isOtherUser) {
    // Build avatar
    let avHTML = '';
    if (adderAvType === 'photo' && adderAvValue && !adderAvValue.startsWith('blob:')) {
      avHTML = `<div class="confirm-modal-by-av">
        <img src="${esc(adderAvValue)}" style="width:100%;height:100%;object-fit:cover"></div>`;
    } else {
      const e = adderAvType === 'cartoon' ? (adderEmoji || '🧑') : (adderAvValue || '👤');
      avHTML = `<div class="confirm-modal-by-av">${esc(e)}</div>`;
    }
    byEl.innerHTML = `${avHTML}<span>הוסף על ידי ${esc(adderName)}</span>`;
    byEl.style.display = 'flex';
  } else {
    byEl.style.display = 'none';
  }

  // Open modal
  document.getElementById('confirm-delete-overlay').classList.add('show');

  // ESC key support
  document.addEventListener('keydown', handleDeleteEsc, { once: true });
};

function handleDeleteEsc(e) {
  if (e.key === 'Escape') closeConfirmDelete();
}

window.closeConfirmDelete = function() {
  document.getElementById('confirm-delete-overlay').classList.remove('show');
  _pendingDeleteId   = null;
  _pendingDeleteItem = null;
};

// ── CONFIRM AND EXECUTE DELETE ──
window.confirmDeleteItem = async function() {
  const id   = _pendingDeleteId;
  const item = _pendingDeleteItem;
  if (!id || !item) return;

  // Close modal immediately (optimistic)
  closeConfirmDelete();

  const addedByUserId = item.addedByUserId;
  const isOtherUser   = addedByUserId && addedByUserId !== myId;

  try {
    // 1. Remove from Firebase
    await remove(ref(db, `groups/${groupId}/items/${id}`));
    console.log('[delete] removed item:', item.name);

    // 2. Create notification for item owner (if different user)
    if (isOtherUser) {
      const targets = {};
      targets[addedByUserId] = true;
      await createNotification({
        type:           'item_deleted',
        itemId:         id,
        itemName:       item.name,
        targetUsersObj: targets,
      });
    }

    // 3. Log to activity feed
    logActivity('item_removed', id, item.name);

    toast(`🗑 ${item.name} נמחק`);

  } catch(e) {
    console.error('[delete] failed:', e.message);
    toast('❌ מחיקה נכשלה: ' + e.message);
  }
};

// Notifications are started from connectToGroup via startGroupNotifications()
// (called inside attachGroupListeners which is called by connectToGroup)



// ══════════════════════════════════════════════════
// SHARED UTILITIES
// ══════════════════════════════════════════════════

// Cleanup notifications older than 30 days
async function cleanupOldNotifications() {
  if (!db || !groupId) return;
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  const toDelete = Object.entries(_allNotifications)
    .filter(([, n]) => (n.createdAt || 0) < cutoff)
    .map(([id]) => id);
  if (!toDelete.length) return;
  console.log('[notif] cleanup:', toDelete.length, 'old notifications');
  await Promise.all(
    toDelete.map(id =>
      remove(ref(db, `notifications/${groupId}/${id}`)).catch(() => {})
    )
  );
}

// Reusable avatar HTML builder
function buildAvatarHTML(avatarType, avatarValue, avatarEmoji, size = 36) {
  const px = size + 'px';
  const style = `width:${px};height:${px};border-radius:50%;background:var(--card2);`
    + `display:flex;align-items:center;justify-content:center;`
    + `font-size:${Math.round(size*0.5)}px;overflow:hidden;flex-shrink:0`;
  if (avatarType === 'photo' && avatarValue && !avatarValue.startsWith('blob:')) {
    return `<div style="${style}"><img src="${esc(avatarValue)}"
      style="width:100%;height:100%;object-fit:cover;border-radius:50%" loading="lazy"></div>`;
  }
  const e = avatarType === 'cartoon' ? (avatarEmoji || '🧑') : (avatarValue || '👤');
  return `<div style="${style}">${esc(e)}</div>`;
}

// SERVICE WORKER
// Release gate: sw.js serves app.js / modules cache-first, so a page opened under the
// OLD worker runs old code even after the new one installs. When the new worker takes
// control (skipWaiting + clients.claim) reload once so this tab runs the new build.
// - first-ever install (no controller before registration) → no reload
// - at most once per tab session (sessionStorage guard) → no reload loop
// - sessionStorage unavailable → no guard possible → no reload (update applies next launch)
const SW_RELOAD_SESSION_KEY = 'fs-sw-update-reloaded';
function _installSwUpdateReload(sw, getStorage, reload) {
  const hadController = !!sw.controller;
  let reloading = false;
  sw.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    try {
      const storage = getStorage();
      if (storage.getItem(SW_RELOAD_SESSION_KEY)) return;
      storage.setItem(SW_RELOAD_SESSION_KEY, '1');
    } catch (_) { return; }
    reloading = true;
    reload();
  });
}
if('serviceWorker' in navigator){
  _installSwUpdateReload(navigator.serviceWorker, () => window.sessionStorage, () => window.location.reload());
  navigator.serviceWorker.register('sw.js').catch(()=>{});
}

// ── TRANSLATION RESOLVER INTEGRATION ──
// Dynamically import resolver modules
let resolverReady = false;
let resolveProductTerm, confirmResolution, initMemory, loadUserDictionary, setCachedDict;

async function initResolver() {
  try {
    const resolver  = await import('./js/translation/resolver.js');
    const memoryMod = await import('./js/translation/memory.js');
    resolveProductTerm = resolver.resolveProductTerm;
    confirmResolution  = resolver.confirmResolution;
    initMemory         = memoryMod.initMemory;
    loadUserDictionary = memoryMod.loadUserDictionary;
    setCachedDict      = memoryMod.setCachedDict;
    resolverReady = true;
    console.log('✅ Translation resolver ready');
  } catch(e) {
    console.warn('Resolver not available:', e.message);
  }
}
initResolver();

// Pending resolve callback
let _resolveCallback = null;

// Main entry: try to resolve a Hebrew term, show popup if needed
window.resolveAndSearch = async function(hebrewTerm, onResolved) {
  if (!resolverReady || !resolveProductTerm) {
    onResolved(hebrewTerm); return;
  }
  // Init memory with current db + user
  if (initMemory && db && myId) {
    initMemory(db, myId);
    const userDict = await loadUserDictionary();
    setCachedDict(userDict);
  }

  const result = await resolveProductTerm(hebrewTerm);

  if (result.resolved) {
    // Resolved directly — proceed
    onResolved(result.resolved);
  } else if (result.needsConfirmation) {
    // Show popup
    _resolveCallback = async (chosenEnglish) => {
      if (chosenEnglish) {
        await confirmResolution(hebrewTerm, chosenEnglish);
        onResolved(chosenEnglish);
      }
    };
    showResolverPopup(hebrewTerm, result.suggestions || [], result.manualOnly);
  }
};

function showResolverPopup(term, suggestions, manualOnly) {
  document.getElementById('resolver-term').textContent = term;
  const suggestionsEl = document.getElementById('resolver-suggestions');

  if (manualOnly || suggestions.length === 0) {
    suggestionsEl.innerHTML = `<div style="text-align:center;color:var(--muted);font-size:13px;padding:8px">
      לא נמצאו הצעות אוטומטיות — הכנס ידנית</div>`;
    showManualEntry();
  } else {
    suggestionsEl.innerHTML = suggestions.map((s, i) => `
      <button class="resolver-btn" onclick="pickSuggestion(${_jsAttr(s.label)})">
        <span>${esc(s.label)}</span>
        ${s.confidence ? `<span class="conf">${Math.round(s.confidence*100)}%</span>` : 
          `<span class="conf">${s.source === 'ai' ? '🤖 AI' : ''}</span>`}
      </button>`).join('');
  }

  document.getElementById('resolver-manual').classList.remove('show');
  document.getElementById('resolver-overlay').classList.add('show');
}

window.pickSuggestion = async function(englishTerm) {
  document.getElementById('resolver-overlay').classList.remove('show');
  if (_resolveCallback) { await _resolveCallback(englishTerm); _resolveCallback = null; }
};

window.showManualEntry = function() {
  document.getElementById('resolver-none-btn').style.display = 'none';
  document.getElementById('resolver-manual').classList.add('show');
  document.getElementById('resolver-manual-input').focus();
};

window.confirmManualEntry = async function() {
  const val = document.getElementById('resolver-manual-input').value.trim();
  if (!val) { toast('⚠️ הכנס שם מוצר'); return; }
  document.getElementById('resolver-overlay').classList.remove('show');
  document.getElementById('resolver-none-btn').style.display = '';
  document.getElementById('resolver-manual-input').value = '';
  if (_resolveCallback) { await _resolveCallback(val); _resolveCallback = null; }
};

// ── FIREBASE ANONYMOUS AUTH + INIT ──
const auth = getAuth();

// ══════════════════════════════════════════════════
// ACCOUNT RECOVERY (3.2.11) — engine: js/account-recovery.js, screens: js/recovery-ui.js
// Local marks: fsl_uid = the account of this device; fsl_out = it was signed out by a recovery
// elsewhere; fsl_recovered = a recovery has just finished here.
// ══════════════════════════════════════════════════
const _t = recoveryText('he');
const _ls = {
  get: k => { try { return localStorage.getItem(k); } catch (_) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) {} },
  del: k => { try { localStorage.removeItem(k); } catch (_) {} },
};
let _identityChanging = false;   // sign-in events are ignored while one identity replaces another
let _ownRecovery      = false;   // this device is the one recovering: its old session is about to end
let _justCreated      = false;   // the anonymous user was created in this visit, so it has no data
let _clockOffset      = 0;
let _accLive = {}, _accUnsubs = [], _accStatus = null, _noticeSeen = null, _notices = {}, _stripHidden = {}, _reminderKind = null;
const _serverNow = () => Date.now() + _clockOffset;

const _recoveryClient = createRecoveryClient({
  storage: localStorage,
  idToken: () => auth.currentUser.getIdToken(),
  async send(body, token) {
    const r = await fetch('/api/recovery', { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(30_000),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    if (r.status === 404 || r.status === 405) return { ok: false, error: 'not_available' };   // server without this operation
    const j = await r.json();
    return j && (j.ok === true || j.error) ? j : { ok: false, error: 'unavailable' };
  },
});
const _baseRecover = _recoveryClient.recover;
_recoveryClient.recover = async (...a) => {
  _ownRecovery = true;
  const r = await _baseRecover(...a);
  if (!r.ok && !['network', 'unavailable'].includes(r.error)) _ownRecovery = false;   // certainly not done: a later cut-off is someone else's
  return r;
};

const _readOnce = async path => { const s = await withClientTimeout(get(ref(db, path)), 8_000, 'account'); return s.exists() ? s.val() : null; };
/** A sign-in that finished after the deadline of its token. The rules refuse it for good; the same recovery can ask for a new one. */
async function _tooLate(user) {
  try { const c = (await user.getIdTokenResult()).claims; return c.rxp !== undefined && !(Number(c.auth_time) <= c.rxp); } catch (_) { return false; }
}
const _readOwn  = async path => { try { return await _readOnce(path); } catch (e) { if (_isDenied(e)) return null; throw e; } };

/** Signed-in families that really have this user as a member. Entries left behind are skipped. */
async function _myFamilies(uid, index) {
  const list = Object.entries(index || {}).filter(([g]) => /^\d{6}$/.test(g));
  const mine = await Promise.all(list.map(([g]) => Promise.all([_readOwn(`groups/${g}/members/${uid}`), _readOwn(`groups/${g}/info/name`)])));
  return list.map(([id, e], i) => ({ id, name: String(mine[i][1] || e?.groupName || id), at: e?.joinedAt || 0, me: mine[i][0] })).filter(f => f.me);
}

const _accountUi = createRecoveryUi({ t: _t, client: _recoveryClient, app: {
  uid: () => auth.currentUser?.uid || '', serverNow: _serverNow, toast: m => toast(m), confirm: o => appConfirm(o), track: n => trackEvent(n),
  sole: () => Object.keys(members).length <= 1,
  changed: () => { _accStatus = null; _renderAccountRow(); _renderAccountStrip(); },
  async account() {
    const uid = auth.currentUser?.uid;
    if (!uid) return null;
    try { const [recovery, replace] = await Promise.all([_readOwn(`userRecovery/${uid}`), _readOwn(`recoveryReplace/${uid}`)]); return { recovery, replace }; } catch (_) { return null; }
  },
  async events() {
    try { return Object.values(await _readOwn(`accountEvents/${auth.currentUser.uid}`) || {}).sort((a, b) => b.at - a.at); } catch (_) { return null; }
  },
  /** Would a recovery here drop an account that has a family and no code? null = could not check. */
  async ownFamily() {
    const uid = auth.currentUser?.uid;
    if (!uid || _ls.get('fsl_out') === uid || (_justCreated && !groupId)) return 'none';
    try {
      if (!(await _myFamilies(uid, await _readOwn(`users/${uid}/groups`))).length) return 'none';
      return await _readOwn(`userRecovery/${uid}`) ? 'protected' : 'unprotected';
    } catch (_) { return null; }
  },
  async signIn(token) {
    _identityChanging = true;
    goOffline(db);                                 // changes still waiting in memory must not be sent under the new identity
    let user;
    try {
      user = (await signInWithCustomToken(auth, token)).user;
      if (await _tooLate(user)) { await signOut(auth); throw new Error('late'); }
    }
    catch (e) { goOnline(db); _identityChanging = false; throw e; }
    _clearLocalAccount();
    _ls.del('fsl_out'); _ls.set('fsl_uid', user.uid); _ls.set('fsl_recovered', user.uid);
    location.reload();
    return new Promise(() => {});
  },
  async startFresh(tab) {
    _identityChanging = true;
    _clearLocalAccount(); _ls.del('fsl_out'); _ls.del('fsl_uid');
    goOnline(db);
    try { if (auth.currentUser) await signOut(auth); } catch (_) {}
    _authUser = null; _identityChanging = false;
    showScreen('setup-screen'); switchSetupTab(tab);
    _justCreated = true;
    try { await signInAnonymously(auth); } catch (_) { toast(_t('eNetwork')); }
  },
} });
window.openAccountSheet  = () => { closeGroupSheet(); _accountUi.settings(); };
window.openRecoveryEntry = () => _accountUi.entry();

/** The local copy of an account. Prices waiting to be sent stay unless `queue`: they are bound to their owner. */
function _clearLocalAccount({ queue = false } = {}) {
  myName = ''; myId = ''; groupId = ''; groupName = ''; myProfile = null;
  ['fsl_v2', 'fsl_profile', 'activeGroupId', 'fsl_groupId', 'fsl_groupName', 'selectedLocation', 'recentLocations', 'priceFilterCities'].forEach(_ls.del);
  try { for (const k of Object.keys(localStorage)) if (PC_KEY_RE.test(k)) localStorage.removeItem(k); } catch (_) {}
  if (queue) _offlineQueue.clear();
}

/** true = cut off by a recovery elsewhere, false = not, null = could not check */
async function _isCutOffNow(user) {
  try {
    const v = await _readOnce(`sessionCutoff/${user.uid}`);
    return v === null ? false : isCutOff(v, (await user.getIdTokenResult()).claims.auth_time);
  } catch (e) { return _isDenied(e) ? false : null; }          // rules without recovery deny this path
}
function _goOut(uid) {
  if (_identityChanging || _ownRecovery) return;
  _identityChanging = true;
  goOffline(db);
  _clearLocalAccount({ queue: true });
  _ls.set('fsl_out', uid);
  if (_ls.get('fsl_out') === uid) location.reload();            // drops everything that is still on the screen or in memory
  else _accountUi.fullScreen('out');
}

function _watchAccount(user) {
  _accUnsubs.forEach(u => u()); _accUnsubs = []; _accLive = {};
  const uid = user.uid, on = (path, fn) => _accUnsubs.push(onValue(ref(db, path), s => fn(s.val()), () => {}));
  on('.info/serverTimeOffset', v => { _clockOffset = Number(v) || 0; });
  on(`sessionCutoff/${uid}`, async v => {
    if (v === null) return;
    try { if (isCutOff(v, (await user.getIdTokenResult()).claims.auth_time)) _goOut(uid); } catch (_) {}
  });
  on(`userRecovery/${uid}`,    v => { _accLive.recovery = v; if (v) _reminderKind = null; _renderAccountRow(); _renderAccountStrip(); });
  on(`recoveryReplace/${uid}`, v => { _accLive.replace  = v; _renderAccountRow(); _renderAccountStrip(); });
}

/** Families and profile back from the server. false = this user has no family. Rejects without a connection. */
async function _restoreAccount(user, { recovered = false } = {}) {
  // A refusal here is an error, never "no families": every live session may read its own record.
  const uid = user.uid, own = k => _readOnce(`users/${uid}/${k}`), [groups, last, displayName, left] = await Promise.all([own('groups'), own('groupId'), own('displayName'), recovered ? own('left') : null]);
  const data = { groups, groupId: last, displayName, left };
  const families = await _myFamilies(uid, data.groups);
  const open = families.find(f => f.id === String(data.groupId)) || families.sort((a, b) => b.at - a.at)[0];
  const me = open?.me || {};
  myId = uid; myName = me.displayName || me.name || data.displayName || '';
  if (open) {
    groupId = open.id; groupName = open.name;
    if (myName) { myProfile = { displayName: myName, avatarType: me.avatarType || 'emoji', avatarValue: me.avatarValue || '👤', avatarEmoji: me.avatarEmoji || null }; _ls.set('fsl_profile', JSON.stringify(myProfile)); }
    saveLocal(); connectToGroup(); upsertUserProfile(uid).catch(() => {});
  } else showScreen('setup-screen');
  if (recovered) {
    const cut = await _readOwn(`sessionCutoff/${uid}`).catch(() => null), has = new Set(families.map(f => f.id));
    const undo = Object.entries(data.left || {}).filter(([g, l]) => /^\d{6}$/.test(g) && !has.has(g) && l?.at < cut * 1000 + 1000 && l.at > _serverNow() - 30 * DAY)
      .map(([id, l]) => ({ id, name: String(l.groupName || id), me: l.me || {} }));
    const all = open ? Object.values(_cleanRecords(await _readOwn(`groups/${open.id}/members`).catch(() => null))).map(m => m.displayName || m.name).filter(Boolean) : [];
    _recoveryClient.forget(); _ls.del('fsl_recovered');
    _accountUi.success({ families, members: all, undo, rejoin: _undoLeaving, toList: () => {} });
  }
  return !!open;
}
async function _undoLeaving({ id, name, me }) {
  const uid = auth.currentUser.uid, nm = me.displayName || me.name || myName || _t('someone');
  try {
    await update(ref(db), { [`groups/${id}/members/${uid}`]: { ...me, name: nm, displayName: nm, id: uid, userId: uid, role: 'member', joined: Date.now() }, [`users/${uid}/left/${id}`]: null });
  } catch (e) { console.warn('[account] return to family refused:', _isDenied(e) ? 'PERMISSION_DENIED' : 'error'); return false; }
  await set(ref(db, `users/${uid}/groups/${id}`), { groupId: id, groupName: name, role: 'member', joinedAt: Date.now() }).catch(() => {});
  _accountUi.hide(); await _restoreAccount(auth.currentUser); toast(_t('undoDone'));
  return true;
}
async function _finishRecovery(user) {
  try { await _restoreAccount(user, { recovered: true }); }
  catch (_) { _accountUi.loadFail(() => { _accountUi.hide(); _finishRecovery(user); }); }
}

/** Leaving is recorded, so that a departure made by a device that is later cut off can be undone. */
async function _leaveFamily(g, name) {
  const { invite: _drop, ...me } = JSON.parse(JSON.stringify(members[myId] || {}));
  try {
    await update(ref(db), { [`groups/${g}/members/${myId}`]: null, [`groups/${g}/left/${myId}`]: serverTimestamp(),
      [`users/${myId}/groups/${g}`]: null, [`users/${myId}/left/${g}`]: { groupName: name, at: serverTimestamp(), me } });
  } catch (e) {
    if (!_isDenied(e)) throw e;
    await remove(ref(db, `groups/${g}/members/${myId}`));      // rules without the record of departures
  }
}

// ── Status row, notices and reminders ──
async function _recoveryStatus() { return _accStatus || (_accStatus = await _recoveryClient.status().then(r => { if (!r.ok) setTimeout(() => { _accStatus = null; }, 0); return r; })); }
async function _renderAccountRow() {
  const row = document.getElementById('acc-status');
  if (!row) return;
  const { recovery, replace } = _accLive, st = replaceState(replace?.at, _serverNow());
  if (recovery) { row.textContent = st === 'waiting' || st === 'ready' ? _t('stPending') : _t('stOn', { date: new Date(recovery.createdAt).toLocaleDateString('he-IL') }); return; }
  row.textContent = '';
  if (!document.getElementById('gs-sheet')?.classList.contains('show')) return;
  const s = await _recoveryStatus();
  if (!_accLive.recovery) row.textContent = _t(s.enroll ? 'stNone' : 'stOff');
}
const NOTICE_TEXT = { recovered: 'nRecovered', replace_requested: 'nRequested', replace_cancelled: 'nCancelled', replaced: 'nReplaced' };
function _watchNotices() {
  const uid = auth.currentUser?.uid, g = groupId;
  _notices = {};
  if (!uid) return () => {};
  if (!_noticeSeen) _readOwn(`users/${uid}/noticeSeen`).then(v => { _noticeSeen = v || {}; _renderAccountStrip(); }).catch(() => {});
  return onValue(ref(db, `securityNotices/${g}`), s => {
    _notices = s.val() || {};
    for (const [id, n] of Object.entries(_notices)) if (n.at < _serverNow() - 366 * DAY) remove(ref(db, `securityNotices/${g}/${id}`)).catch(() => {});
    _renderAccountStrip();
  }, () => { _notices = {}; });
}
function _renderAccountStrip() {
  const uid = auth.currentUser?.uid, st = replaceState(_accLive.replace?.at, _serverNow());
  if (!uid) return;
  if ((st === 'waiting' || st === 'ready') && !_stripHidden.pending)
    return _accountUi.strip('pending', _t(st === 'ready' ? 'readyTitle' : 'waitTitle'), [['open', () => _accountUi.settings()], ['close', () => { _stripHidden.pending = true; _renderAccountStrip(); }]]);
  const next = _noticeSeen && Object.entries(_notices).filter(([id, n]) => n.uid !== uid && !_noticeSeen[id] && NOTICE_TEXT[n.type] && n.at > _serverNow() - 30 * DAY).sort((a, b) => b[1].at - a[1].at)[0];
  if (next) {
    const [id, n] = next, m = members[n.uid];
    return _accountUi.strip('notice', _t(NOTICE_TEXT[n.type], { name: m?.displayName || m?.name || _t('someone') }), [['hide', () => {
      _noticeSeen[id] = true; _renderAccountStrip(); set(ref(db, `users/${uid}/noticeSeen/${id}`), true).catch(() => {}); }]]);
  }
  if (_reminderKind) {
    const done = ok => () => { if (ok) _saveReminder({ okAt: _serverNow() }); _reminderKind = null; _renderAccountStrip(); };
    const later = () => { trackEvent('recovery_reminder_dismissed', { kind: 'later' }); done(false)(); };
    return _reminderKind === 'yearly' ? _accountUi.strip('yearly', _t('remYearly'), [['yes', done(true)], ['lost', () => { done(false)(); _accountUi.lost(); }]])
      : _accountUi.strip(_reminderKind, _t(_reminderKind === 'sole' ? 'remSole' : 'remNormal'), [['create', () => { done(false)(); _accountUi.settings(); }], ['later', later]]);
  }
  _accountUi.strip(null);
}
const _reminderKey   = () => `fsl_reminder_${auth.currentUser.uid}`;
const _loadReminder  = () => { try { return JSON.parse(_ls.get(_reminderKey()) || '{}') || {}; } catch (_) { return {}; } };
const _saveReminder  = more => _ls.set(_reminderKey(), JSON.stringify({ ..._loadReminder(), ...more }));
/** Someone is in the middle of something: this opening is skipped. */
function _isBusy() {
  const a = document.activeElement;
  return document.hidden || !document.getElementById('main-screen')?.classList.contains('active') || curTab === 'price' || !!listSearchQuery
    || (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) || !!document.querySelector('.overlay.show,.confirm-modal-overlay.show,.gs-sheet.show,[id$="-overlay"].show,#fd-drawer.show');
}
let _touchedAt = 0;
document.addEventListener('pointerdown', () => { _touchedAt = Date.now(); }, true);
async function _maybeRemind() {
  if (!navigator.onLine || !auth.currentUser || _reminderKind || _isBusy() || Date.now() - _touchedAt < 5_000 || _accLive.recovery === undefined) return;
  const args = () => ({ state: _loadReminder(), now: _serverNow(), enrolledAt: _accLive.recovery?.createdAt ?? null, sole: Object.keys(members).length <= 1,
    pending: ['waiting', 'ready'].includes(replaceState(_accLive.replace?.at, _serverNow())), hasContent: Object.keys(items).length > 0 || Object.keys(favorites).length > 0 || Object.keys(members).length > 1 });
  if (!dueReminder(args())) return;
  if (!(await _recoveryStatus()).enroll || _isBusy()) return;
  const kind = dueReminder(args());
  if (!kind) return;
  _reminderKind = kind;
  _saveReminder({ last: _serverNow(), shown: (_loadReminder().shown || 0) + 1 });
  trackEvent('recovery_reminder_shown', { kind });
  _renderAccountStrip();
}



// ── CONTINUE OPTION — shown on setup screen when user already has a group ──
window.showContinueIfReturning = function() {
  const saved = (() => { try { return JSON.parse(localStorage.getItem('fsl_v2') || '{}'); } catch(_) { return {}; } })();
  if (!saved.groupId || !saved.myName) return; // new user — show normal setup

  const existing = document.getElementById('setup-continue-card');
  if (existing) return; // already shown

  const card = document.createElement('div');
  card.id = 'setup-continue-card';
  card.style.cssText = 'background:#fff;border:2px solid var(--accent);border-radius:16px;padding:16px 18px;margin:12px 16px 0;text-align:center;';

  // Build DOM nodes to avoid XSS from user-controlled name/groupName fields
  const welcome = document.createElement('div');
  welcome.style.cssText = 'font-size:14px;color:var(--muted);margin-bottom:6px';
  welcome.textContent = 'ברוך השב!';

  const identity = document.createElement('div');
  identity.style.cssText = 'font-size:16px;font-weight:700;margin-bottom:12px';
  identity.textContent = `${saved.myName} · ${saved.groupName || saved.groupId}`;

  const btn = document.createElement('button');
  btn.className = 'btn-p';
  btn.style.width = '100%';
  btn.textContent = '▶ המשך לקבוצה';
  btn.addEventListener('click', function() {
    const u = (() => { try { return JSON.parse(localStorage.getItem('fsl_v2') || '{}'); } catch(_) { return {}; } })();
    if (!u.groupId) return;
    myName = u.myName; myId = u.myId || myId; groupId = u.groupId; groupName = u.groupName;
    loadSavedProfile(); connectToGroup();
  });

  card.appendChild(welcome);
  card.appendChild(identity);
  card.appendChild(btn);

  const setupEl = document.getElementById('setup-screen');
  if (setupEl) setupEl.insertBefore(card, setupEl.firstChild);
};

onAuthStateChanged(auth, async (user) => {
  if (_identityChanging) return;
  if (user) {
    const firebaseUid = user.uid;
    // Another tab changed the account: nothing of the previous one may stay in this page's memory.
    if (_authUser && _authUser.uid !== firebaseUid) { _identityChanging = true; goOffline(db); location.reload(); return; }
    if (_ls.get('fsl_uid') !== firebaseUid && await _tooLate(user)) { await signOut(auth).catch(() => {}); return; }
    if (_ls.get('fsl_out') === firebaseUid) {                       // signed out by a recovery elsewhere, unless this is a new sign-in
      if (await _isCutOffNow(user) !== false) { _accountUi.fullScreen('out'); return; }
      _ls.del('fsl_out');
    }
    _watchAccount(user);

    // Warm the waitForAuthReady() cache so all subsequent calls resolve instantly
    _authUser = user;
    setTimeout(_flushOfflineQueue, 4000);   // prices left from an earlier visit, not only after a reconnect

    if (_ls.get('fsl_recovered') === firebaseUid) { _finishRecovery(user); return; }

    // Load saved session
    let saved = localStorage.getItem('fsl_v2');
    // R1: a local copy that belongs to another account is never used for this one.
    try { const owner = JSON.parse(saved || '{}').myId; if (owner && owner !== firebaseUid && !/^u_\d+$/.test(owner)) { _clearLocalAccount(); saved = null; } } catch (_) {}
    if (saved) {
      try {
        const u = JSON.parse(saved);
        myName = u.myName; myId = firebaseUid; // always real Firebase UID
        groupId = u.groupId; groupName = u.groupName;
        localStorage.setItem('fsl_v2', JSON.stringify({ ...u, myId: firebaseUid }));

        // ── Startup verification log ──
        console.log('[auth] ✓ signed in | uid:', firebaseUid, '| myId:', myId, '| groupId:', groupId || '(none)');
        if (groupId) {
          get(ref(db, `groups/${groupId}/members/${firebaseUid}`))
            .then(snap => console.log('[auth] membership under auth.uid:', snap.exists() ? '✓ exists' : '✗ missing — ensureGroupMembership will add it'))
            .catch(() => {});
          get(ref(db, `groups/${groupId}/members`))
            .then(snap => {
              if (!snap.exists()) return;
              const fakeKeys = Object.keys(snap.val()).filter(k => /^u_\d{10,}$/.test(k));
              if (fakeKeys.length) console.warn('[auth] ⚠ fake u_* members detected in group:', fakeKeys);
            }).catch(() => {});
        }

        loadSavedProfile();
        connectToGroup();
        // [DIAG-BUG3] attach focus/blur/touchstart instrumentation on search input (once)
        setTimeout(() => {
          const si = document.getElementById('list-search-input');
          if (si && !si._diagAttached) {
            si._diagAttached = true;
            si.addEventListener('focus', () => console.log('[diag-search] INPUT FOCUSED activeEl=' + document.activeElement?.id));
            si.addEventListener('blur',  () => console.log('[diag-search] INPUT BLURRED'));
            si.addEventListener('touchstart', e => console.log('[diag-search] INPUT touchstart target=' + e.target.id), { passive: true });
            console.log('[diag-search] listeners attached to #list-search-input');
          } else if (!si) {
            console.warn('[diag-search] #list-search-input NOT FOUND after connectToGroup');
          }
        }, 200);
        setTimeout(updateHeaderAvatar, 300);
        upsertUserProfile(firebaseUid).catch(() => {}); // fire-and-forget
      } catch(_) {
        showScreen('setup-screen');
      }
    } else {
      console.log('[auth] ✓ signed in | uid:', firebaseUid, '| no saved session');
      // R1: only the local settings were lost. The account is still here, so its family opens by itself.
      if (!_justCreated) {
        for (let back; back === undefined;) {
          try { back = await _restoreAccount(user); }
          catch (_) { if (_identityChanging) return; await new Promise(again => _accountUi.loadFail(() => { _accountUi.hide(); again(); }, 'loadFailPlain')); }
          if (back || _identityChanging) return;
        }
      }
      showScreen('setup-screen');
      showContinueIfReturning();

      // Pre-fill join form if user arrived via an invite link (RG-03: token in memory only)
      if (window._pendingInviteToken) {
        const token = window._pendingInviteToken;
        window._pendingInviteToken = null;
        setTimeout(() => {
          if (typeof switchSetupTab === 'function') switchSetupTab('join');
          const codeInput = document.getElementById('jn-code');
          if (codeInput) codeInput.value = token;
          document.getElementById('jn-name')?.focus();
          toast('🔗 הוזמנת להצטרף — הזן את שמך');
        }, 400);
      } else if (window._legacyJoinLink) {
        window._legacyJoinLink = false;
        setTimeout(() => { if (typeof switchSetupTab === 'function') switchSetupTab('join'); toast(INVITE_MSG.legacy); }, 400);
      }
    }
  } else {
    if (_authUser) { location.reload(); return; }                   // the session ended while the app was open
    // R1: this device had an account and lost it. Never replace it silently with an empty one.
    let had = _ls.get('fsl_uid');
    try { const u = JSON.parse(_ls.get('fsl_v2') || '{}'); had = had || (u.groupId && u.myId); } catch (_) {}
    if (_ls.get('fsl_out')) { _accountUi.fullScreen('out'); return; }
    if (had) { _ls.set('fsl_uid', had); _clearLocalAccount(); _accountUi.fullScreen('gone'); return; }
    // Not signed in — sign in anonymously (onAuthStateChanged fires again with user)
    console.log('[auth] not signed in — requesting anonymous sign-in...');
    _justCreated = true;
    try {
      await signInAnonymously(auth);
    } catch(e) {
      console.error('[auth] anonymous sign-in failed:', e.message);
      // Auth failed entirely — show setup screen, DO NOT use fake local IDs
      showScreen('setup-screen');
      toast('❌ בעיית חיבור — בדוק אינטרנט ורענן');
    }
  }
});

// ── DEV DEBUG OBJECT — safe, no secrets ──
// Available in browser console on localhost and vercel.app
if (location.hostname.includes('localhost') || location.hostname.includes('vercel.app')) {
  window.__debugAuth = {
    getUid:     () => getAuth(app).currentUser?.uid   || '(no firebase auth)',
    getMyId:    () => myId                            || '(not set)',
    getGroupId: () => groupId                         || '(not set)',
    isFakeId:   () => /^u_\d{10,}$/.test(myId),
    getMembersPath: () => groupId ? `groups/${groupId}/members/${myId}` : '(no group)',
  };
  console.log('[debug] window.__debugAuth ready — __debugAuth.getUid() | getMyId() | getGroupId() | isFakeId()');
}

// ════════════════════════════════════════════════════════════════════
// ADMIN UNLOCK — hidden long-press gesture on avatar
// Security model:
//   1. Client reads users/{uid}/roles/admin from Firebase (fast pre-check)
//   2. PIN + Firebase ID token sent to /api/admin-unlock (server validates both)
//   3. Session stored in sessionStorage with 15-min TTL
//   4. Status data fetched from /api/admin-status (server-gated)
// ════════════════════════════════════════════════════════════════════

const ADMIN_SESSION_MS = 15 * 60 * 1000; // 15 minutes
let _adminPressTimer = null;
let _adminRoleCache = null; // null=unknown, true/false
let _adminRevokeListenerActive = false;

// ── Admin panel session telemetry ─────────────────────────────────────
// adminPanelSessions/{uid}/{sessionId} = { openedAt, closedAt, userAgent, revoked, timedOut }
// Goal: detect abandoned sessions and suspicious usage patterns.
let _adminSessionRef   = null; // Firebase ref for the active session record
let _adminSessionTimer = null; // setTimeout handle for TTL-based timedOut marker

async function _openAdminSession() {
  if (!myId) return;
  // If a previous session ref leaked, close it as abandoned before opening a new one
  if (_adminSessionRef) await _closeAdminSession('abandoned');
  const sessionId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  _adminSessionRef = ref(db, `adminPanelSessions/${myId}/${sessionId}`);
  try {
    await set(_adminSessionRef, {
      openedAt:  new Date().toISOString(),
      closedAt:  null,
      userAgent: navigator.userAgent.slice(0, 200),
      revoked:   false,
      timedOut:  false,
    });
  } catch {
    _adminSessionRef = null; // telemetry failure is non-critical
    return;
  }
  // Auto-mark timedOut when the 15-min session TTL expires while the panel is still open
  const elapsed = Date.now() - parseInt(sessionStorage.getItem('adminUnlocked') || '0', 10);
  const msLeft  = Math.max(ADMIN_SESSION_MS - elapsed, 0);
  if (_adminSessionTimer) clearTimeout(_adminSessionTimer);
  _adminSessionTimer = setTimeout(async () => {
    _adminSessionTimer = null;
    await _updateAdminSession({ closedAt: new Date().toISOString(), timedOut: true });
    _adminSessionRef = null;
    // Session expired — next API call will 401; UI shows error naturally
  }, msLeft);
}

async function _updateAdminSession(fields) {
  if (!_adminSessionRef) return;
  try { await update(_adminSessionRef, fields); } catch { /* non-critical */ }
}

async function _closeAdminSession(reason = 'manual') {
  if (_adminSessionTimer) { clearTimeout(_adminSessionTimer); _adminSessionTimer = null; }
  await _updateAdminSession({
    closedAt: new Date().toISOString(),
    revoked:  reason === 'revoked',
    timedOut: reason === 'timeout',
  });
  _adminSessionRef = null;
}

// ── Live admin-role revocation listener ──────────────────────────────
// Watches users/{uid}/roles/admin in Firebase. If an admin revokes their own
// (or another admin revokes their) role while the panel is open, the session
// is invalidated immediately and the panel closes without a page reload.
// Emergency revoke: set users/{uid}/roles/admin = false in Firebase console.
function initAdminRevokeListener() {
  if (_adminRevokeListenerActive || !myId) return;
  _adminRevokeListenerActive = true;

  let firstFire = true;
  onValue(ref(db, `users/${myId}/roles/admin`), snap => {
    const isAdmin = snap.val() === true;

    if (firstFire) {
      // Seed the cache from live DB value on first fire (replaces one-time get())
      _adminRoleCache = isAdmin;
      firstFire = false;
      return; // Don't react to the initial read — only to changes
    }

    // Role changed after initial load — update cache unconditionally
    _adminRoleCache = isAdmin;

    if (!isAdmin) {
      // Admin access was revoked externally. Wipe local session immediately.
      sessionStorage.removeItem('adminUnlocked');

      // Close the admin panel if it is currently visible
      const overlay = document.getElementById('admin-overlay');
      if (overlay && overlay.classList.contains('show')) {
        closeAdminOverlay('revoked');
        toast('🔒 הרשאת אדמין בוטלה');
      }
    }
  });
}

// ── Attach long-press to avatar after connectToGroup ────────────────
function initAdminGesture() {
  const avatar = document.getElementById('hdr-my-avatar');
  if (!avatar || avatar._adminGestureAttached) return;
  avatar._adminGestureAttached = true;

  // Start the revocation listener alongside the gesture (one-time, idempotent)
  initAdminRevokeListener();

  const HOLD_MS = 3000;

  function startPress() {
    if (_adminPressTimer) return;
    _adminPressTimer = setTimeout(async () => {
      _adminPressTimer = null;
      avatar.classList.remove('admin-press-active');
      await onAdminLongPress();
    }, HOLD_MS);
    avatar.classList.add('admin-press-active');
  }

  function cancelPress() {
    if (_adminPressTimer) {
      clearTimeout(_adminPressTimer);
      _adminPressTimer = null;
    }
    avatar.classList.remove('admin-press-active');
  }

  avatar.addEventListener('pointerdown', startPress);
  avatar.addEventListener('pointerup',   cancelPress);
  avatar.addEventListener('pointerleave', cancelPress);
  avatar.addEventListener('contextmenu', e => e.preventDefault());
}

async function onAdminLongPress() {
  // Silently check Firebase admin role first
  const isAdmin = await checkAdminRole();
  if (!isAdmin) return; // no feedback — not admin

  // Haptic feedback if available
  if (navigator.vibrate) navigator.vibrate(40);

  // Check if already unlocked with valid session
  if (isAdminSessionValid()) {
    openAdminPanel();
  } else {
    openAdminUnlock();
  }
}

async function checkAdminRole() {
  // Return cached value to avoid repeated DB reads
  if (_adminRoleCache !== null) return _adminRoleCache;
  if (!myId) return false;
  try {
    const snap = await get(ref(db, `users/${myId}/roles/admin`));
    _adminRoleCache = snap.val() === true;
    return _adminRoleCache;
  } catch {
    return false;
  }
}

function isAdminSessionValid() {
  // ⚠️ sessionStorage is NOT a security boundary.
  // It prevents accidental access but is trivially bypassed by anyone with
  // DevTools. Real security is enforced server-side on every /api/admin-* call.
  const ts = parseInt(sessionStorage.getItem('adminUnlocked') || '0', 10);
  return ts > 0 && (Date.now() - ts) < ADMIN_SESSION_MS;
}

// ── Unlock modal ─────────────────────────────────────────────────────
function openAdminUnlock() {
  document.getElementById('admin-unlock-modal').style.display = 'block';
  document.getElementById('admin-panel-modal').style.display  = 'none';
  document.getElementById('admin-overlay').classList.add('show');
  document.getElementById('admin-pin-input').value = '';
  document.getElementById('admin-pin-error').textContent = '';
  document.getElementById('admin-unlock-btn').disabled = false;
  setTimeout(() => document.getElementById('admin-pin-input').focus(), 100);
}

window.submitAdminPin = async function() {
  const pin = document.getElementById('admin-pin-input').value.trim();
  if (!pin) return;

  const btn = document.getElementById('admin-unlock-btn');
  btn.disabled = true;
  btn.textContent = '...';
  document.getElementById('admin-pin-error').textContent = '';

  try {
    const user = auth.currentUser;
    if (!user) throw new Error('not-auth');
    const idToken = await user.getIdToken();

    const res = await fetch('/api/admin-unlock', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({ pin }),
    });

    const data = await res.json();

    if (data.ok) {
      sessionStorage.setItem('adminUnlocked', String(Date.now()));
      if (navigator.vibrate) navigator.vibrate([30, 20, 30]);
      openAdminPanel();
    } else {
      document.getElementById('admin-pin-error').textContent = '❌ קוד שגוי או אין הרשאה';
      document.getElementById('admin-pin-input').value = '';
      document.getElementById('admin-pin-input').focus();
    }
  } catch {
    document.getElementById('admin-pin-error').textContent = '❌ שגיאת חיבור';
  } finally {
    btn.disabled = false;
    btn.textContent = 'כניסה';
  }
};

// ── Admin status panel ────────────────────────────────────────────────
async function openAdminPanel() {
  document.getElementById('admin-unlock-modal').style.display = 'none';
  document.getElementById('admin-panel-modal').style.display  = 'block';
  document.getElementById('admin-overlay').classList.add('show');
  document.getElementById('admin-panel-content').innerHTML =
    '<div style="text-align:center;color:var(--muted);padding:32px 0">' +
    '<div style="font-size:32px;margin-bottom:8px">⏳</div>טוען נתונים...</div>';
  _openAdminSession(); // non-blocking telemetry
  await loadAdminStatus();
}

async function loadAdminStatus() {
  try {
    const user = auth.currentUser;
    if (!user) throw new Error('not-auth');
    const idToken = await user.getIdToken();

    const res = await fetch('/api/admin-status', {
      headers: { 'Authorization': `Bearer ${idToken}` },
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'failed');
    renderAdminPanel(data.status, data.meta || {});
  } catch (err) {
    document.getElementById('admin-panel-content').innerHTML =
      `<div style="color:#ef4444;text-align:center;padding:24px">❌ ${esc(err.message)}</div>`;
  }
}

function renderAdminPanel(s, meta = {}) {
  const statusLabel  = s.statusLabel        || 'unknown';
  const coverage     = s.productionCoverage || 'unknown';
  const checkedAt    = s.checkedAt          || null;
  const disabledIds  = s.disabledChainIds   || [];
  const enabledReq   = s.enabledRequiredChains ?? '?';
  const disabledCnt  = s.disabledChains     ?? disabledIds.length;
  const results      = s.results            || {};

  // Banner
  let bannerCls, bannerIcon, bannerTitle, bannerSub;
  if (statusLabel === 'full_pass') {
    bannerCls = 'pass'; bannerIcon = '✅';
    bannerTitle = 'FULL PASS — כל הרשתות פעילות';
    bannerSub   = 'כיסוי ייצור מלא';
  } else if (statusLabel === 'baseline_pass') {
    bannerCls = 'warn'; bannerIcon = '⚠️';
    bannerTitle = 'BASELINE PASS — כיסוי חלקי';
    bannerSub   = s.message || 'רק רשתות מופעלות נבדקו';
  } else {
    bannerCls = 'fail'; bannerIcon = '❌';
    bannerTitle = 'FAIL — בדיקת הסניטי נכשלה';
    bannerSub   = 'רשת חובה אחת או יותר לא מחזירה מחירים';
  }
  if (checkedAt) bannerSub += ` · ${adminTimeAgo(checkedAt)}`;

  // Coverage warning
  const warnHtml = coverage === 'partial'
    ? `<div class="admin-coverage-warn">
        <strong>⚠️ כיסוי חלקי — כרגע רק שופרסל פעילה</strong>
        רשתות נוספות (רמי לוי, ויקטורי, יינות ביתן, אושר עד, מחסני להב) מושבתות בהמתנה לאימות endpoints.
       </div>`
    : '';

  // Meta pills
  const checkedStr = checkedAt
    ? new Date(checkedAt).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })
    : '—';
  const metaHtml = `
    <div class="admin-meta-row">
      <div class="admin-meta-pill">
        <div class="aml">סטטוס</div>
        <div class="amv ${bannerCls}">${statusLabel === 'full_pass' ? 'Full' : statusLabel === 'baseline_pass' ? 'Base' : 'Fail'}</div>
      </div>
      <div class="admin-meta-pill">
        <div class="aml">כיסוי</div>
        <div class="amv ${coverage === 'full' ? 'pass' : 'warn'}">${coverage === 'full' ? 'מלא' : 'חלקי'}</div>
      </div>
      <div class="admin-meta-pill">
        <div class="aml">פעילות</div>
        <div class="amv ${enabledReq > 0 ? 'pass' : 'fail'}">${enabledReq}</div>
      </div>
      <div class="admin-meta-pill">
        <div class="aml">מושבתות</div>
        <div class="amv ${disabledCnt > 0 ? 'warn' : 'pass'}">${disabledCnt}</div>
      </div>
    </div>
    <div style="font-size:11px;color:var(--muted);text-align:center;margin-bottom:14px">
      בדיקה אחרונה: ${esc(checkedStr)}
    </div>`;

  // Sample product
  const passing = Object.values(results).find(r => r.status === 'pass');
  const productHtml = passing && passing.barcode ? `
    <div class="admin-section-label">מוצר לדוגמה</div>
    <div class="admin-product-card">
      <div class="admin-product-barcode">${esc(passing.barcode)}</div>
      <div class="admin-product-name">${esc(passing.name || '—')}</div>
      <div class="admin-product-price">₪${passing.price != null ? Number(passing.price).toFixed(2) : '—'}</div>
      ${passing.storeId ? `<div class="admin-product-store">סניף ${esc(passing.storeId)}</div>` : ''}
    </div>` : '';

  // Chains
  const allChainIds = [...Object.keys(results), ...disabledIds.filter(id => !results[id])];
  const enabledRows = allChainIds
    .filter(id => !disabledIds.includes(id))
    .map(id => {
      const r = results[id] || {};
      const pass = r.status === 'pass';
      const price = r.price != null ? `₪${Number(r.price).toFixed(2)}` : '';
      const err = r.error ? esc(r.error.substring(0, 50)) : '';
      return `<div class="admin-chain-row">
        <span class="acdot ${pass ? 'pass' : 'fail'}"></span>
        <span class="admin-chain-id">${esc(id)}</span>
        ${price ? `<span class="admin-chain-price">${price}</span>` : ''}
        ${err  ? `<span class="admin-chain-err">${err}</span>` : ''}
      </div>`;
    }).join('');

  const disabledRows = disabledIds.map(id => `
    <div class="admin-chain-row disabled">
      <span class="acdot dis"></span>
      <span class="admin-chain-id">${esc(id)}</span>
      <span class="admin-chain-err">ממתין לאימות endpoint</span>
    </div>`).join('');

  const chainsHtml = `
    ${enabledRows ? `<div class="admin-section-label">רשתות פעילות</div>${enabledRows}` : ''}
    ${disabledRows ? `<div class="admin-section-label" style="margin-top:12px">רשתות מושבתות</div>${disabledRows}` : ''}`;

  // ── Version / build footer ──────────────────────────────────────────
  const sha       = esc(meta.deployedSha || 'unknown');
  const env       = esc(meta.deployedEnv || (location.hostname === 'localhost' ? 'local' : 'unknown'));
  const envColor  = env === 'production' ? '#34d399' : env === 'preview' ? '#16a34a' : '#7d8590';
  const svVer     = esc(s.sanityVersion  || '—');
  const footerHtml = `
    <div style="margin-top:18px;padding:12px 14px;background:#0d1117;border-radius:10px;
                font-size:10px;color:var(--muted);line-height:1.7">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
        <span style="font-weight:700;letter-spacing:.5px;text-transform:uppercase">Build Info</span>
        <span style="background:${envColor}22;color:${envColor};padding:1px 7px;border-radius:4px;
                     font-weight:700;letter-spacing:.5px;text-transform:uppercase">${env}</span>
      </div>
      <div>Git SHA: <code style="color:var(--text)">${sha}</code></div>
      <div>Sanity: <code style="color:var(--text)">v${svVer}</code></div>
      <div>runId: <code style="color:var(--text);font-size:9px">${esc(s.runId || '—')}</code></div>
    </div>`;

  document.getElementById('admin-panel-content').innerHTML = `
    <div class="admin-status-banner ${bannerCls}">
      <span class="asb-icon">${bannerIcon}</span>
      <div>
        <div class="asb-title">${esc(bannerTitle)}</div>
        <div class="asb-sub">${esc(bannerSub)}</div>
      </div>
    </div>
    ${warnHtml}
    ${metaHtml}
    ${productHtml}
    ${chainsHtml}
    ${footerHtml}
  `;
}

// ── Close overlay ─────────────────────────────────────────────────────
window.closeAdminOverlay = async function(reason = 'manual') {
  await _closeAdminSession(reason); // telemetry — non-blocking for UI timing
  document.getElementById('admin-overlay').classList.remove('show');
  document.getElementById('admin-pin-input').value = '';
};

function adminTimeAgo(iso) {
  const diff = Math.round((Date.now() - new Date(iso)) / 1000);
  if (diff < 60)   return `לפני ${diff}ש`;
  if (diff < 3600) return `לפני ${Math.round(diff/60)}ד`;
  return `לפני ${Math.round(diff/3600)}ש`;
}

// initAdminGesture is called from connectToGroup() directly (line above auth block).

// ══════════════════════════════════════════════════
// PRICE CACHE SYSTEM v2
// Dual-layer: in-memory (30 min) + localStorage (6 h)
// Includes metadata: cachedAt, expiresAt, sourceCount, hasOfficial, hasManual
// ══════════════════════════════════════════════════
const _priceCache = {};
const PRICE_CACHE_TTL    = 30 * 60 * 1000;   // 30 min in-memory
const PRICE_CACHE_LS_TTL =  6 * 60 * 60 * 1000; // 6 h localStorage

function _pcKey(barcode) { return 'pc_' + barcode; }

// PROD-AUTH-002 (BC-23): price entries may hold protected layers (personal
// overrides, family manual prices). Every entry records the identity scope
// (session uid + active group) it was fetched under and is served ONLY to that
// scope. Entries without a scope (written by 3.2.7) are never served.
function _pcScope() { return protectedCacheScope(auth, groupId); }
function _pcScoped(e) { return e && e.scope === _pcScope() ? e : null; }
// BC-23D: application-owned price-cache keys ONLY (never any other localStorage key).
const PC_KEY_RE = /^pc_\d{4,20}$/;
// BC-23D: an entry holding family-protected rows (manual group prices) is reusable
// only while membership is SERVER-verified (see js/api-auth.js membership gate).
// Online: otherwise a cache miss -> fresh authorized read. Never persisted.
function _pcUsable(e) {
  const s = _pcScoped(e);
  if (!s || (s.family && !membershipVerified(auth, groupId))) return null;
  // A public-only result cached BECAUSE of a denial is reused only while the denial holds
  // (after a checkpoint / restoration a fresh read must decide).
  if (s.familyDenied && membershipState(auth, groupId) !== 'denied') return null;
  return s;
}
/** Offline / failure view of a scoped entry: family rows suppressed (flagged) unless verified. */
function _pcStaleView(e) {
  const s = _pcScoped(e);
  if (!s || !s.family || membershipVerified(auth, groupId)) return s;
  return { ...s, prices: s.prices.filter(p => !(p && p.source === 'manual')), protectedIncomplete: true, familySuppressed: true };
}
/** Drop every cached price result (memory + localStorage + price-detail cache)
 *  and invalidate results still in flight for the current scope. */
function _priceCachesPurge() {
  invalidateProtectedScope();
  for (const k of Object.keys(_priceCache)) delete _priceCache[k];
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && PC_KEY_RE.test(k)) localStorage.removeItem(k);
    }
  } catch(_) {}
  for (const k of Object.keys(_pdCache)) delete _pdCache[k];
}
/** BC-23D: protected = family rows or a personal override. */
function _pcIsProtected(e) {
  return !!e && (!!e.family || (e.prices || []).some(p => p && (p.source === 'manual' || p.override)));
}
/**
 * BC-23D: membership revoked / unverifiable. Invalidate the scope (epoch++ -> every
 * response still in flight for it is dropped), purge PROTECTED entries from memory,
 * localStorage and the price-sheet cache, and re-key purely public entries to the
 * new scope so public prices stay usable (also offline).
 */
function _protectedRevokeCaches() {
  const old = _pcScope();
  invalidateProtectedScope();
  const cur = _pcScope();
  for (const [k, e] of Object.entries(_priceCache)) {
    if (!e || e.scope !== old) continue;
    if (_pcIsProtected(e)) delete _priceCache[k]; else e.scope = cur;
  }
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || !PC_KEY_RE.test(k)) continue;
      let e = null; try { e = JSON.parse(localStorage.getItem(k)); } catch(_) {}
      if (!e || e.scope !== old) continue;
      if (_pcIsProtected(e)) localStorage.removeItem(k);
      else { e.scope = cur; localStorage.setItem(k, JSON.stringify(e)); }
    }
  } catch(_) {}
  for (const [k, e] of Object.entries(_pdCache)) {
    if (!e || e.scope !== old) continue;
    if (_pcIsProtected(e)) delete _pdCache[k]; else e.scope = cur;
  }
}
/** BC-23D: remove 3.2.7 unscoped entries and any persisted family entry (app-owned keys only). */
function _pcCleanupLegacy() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || !PC_KEY_RE.test(k)) continue;
      let e = null; try { e = JSON.parse(localStorage.getItem(k)); } catch(_) {}
      if (!e || typeof e.scope !== 'string' || e.family || (e.prices || []).some(p => p && p.source === 'manual'))
        localStorage.removeItem(k);
    }
  } catch(_) {}
}
_pcCleanupLegacy();

/**
 * BC-23D: membership revocation. `denied` = confirmed (API 403 / listener
 * PERMISSION_DENIED); otherwise removal EVIDENCE (members snapshot without the uid,
 * group deleted) that a fresh authorized read must settle. Either way: scope epoch++
 * (pending responses dropped), protected cache entries purged, displayed family
 * prices removed. Shopping-list data and server membership are never touched.
 */
function _membershipRevoked({ denied = true, skipBasket = false } = {}) {
  if (denied) noteMembershipDenied(auth, groupId); else noteMembershipUnverified(auth, groupId);
  _protectedRevokeCaches();
  _protectedUiRevoke({ skipBasket });
}

/**
 * BC-23D: remove family-protected prices from what is CURRENTLY displayed and flag
 * the result incomplete (existing banners). Public rows stay. Returns true when
 * anything family-protected was on screen. Bounded: one chip pass, one basket re-run.
 */
function _protectedUiRevoke({ skipBasket = false } = {}) {
  let shown = false;
  // Price-detail sheet
  if (Array.isArray(_pdPrices) && _pdPrices.some(p => p && p.source === 'manual')) {
    shown = true;
    _pdPrices = _pdPrices.filter(p => !(p && p.source === 'manual'));
    _pdProtectedIncomplete = true;
    if (document.getElementById('price-detail-overlay')?.classList.contains('show')) _renderPriceDetail();
  }
  // Price chips that display a family price
  let chips = 0;
  document.querySelectorAll('.price-chip-area[data-family="1"]').forEach(el => {
    el.innerHTML = ''; el.dataset.family = '0'; delete el.dataset.loaded; delete el.dataset.fingerprint; chips++;
  });
  const ipRow = document.getElementById('ip-preview-price-row');
  if (ipRow && ipRow.dataset.family === '1') { ipRow.hidden = true; ipRow.dataset.family = '0'; shown = true; }
  // Basket comparison showing family prices (or with a request in flight for this scope)
  const bcOpen = document.getElementById('bc-overlay')?.classList.contains('show');
  const bcFamily = (_bcAllResults || []).some(st => (st.items || []).some(i => i && i.source === 'manual'));
  if (!skipBasket && bcOpen && (bcFamily || _bcAbort)) { shown = true; window.openBasketCompare(_bcFocusStore); }
  else if (!skipBasket && bcFamily) { _bcAllResults = []; shown = true; }
  if (chips) { shown = true; loadItemPricesInBackground(); }
  _updateListTotals();
  return shown;
}

/** BC-23D: members-listener evidence for the key it was attached for. */
function _mbOnMembersEvent(evt, forKey) {
  if (!forKey || membershipKey(auth, groupId) !== forKey) return;   // stale listener (old user/group)
  const kind = classifyMembershipEvent(evt);
  if (kind === 'listed') {                       // NOT proof (may be local/optimistic) — only re-enables a check
    if (membershipState(auth, groupId) === 'denied') membershipCheckpoint(auth, groupId);
    return;
  }
  if (kind === 'error') { noteMembershipUnverified(auth, groupId); return; }   // not a removal
  _membershipRevoked({ denied: kind === 'denied' });                          // 'denied' | 'absent'
}

/** BC-23D: lifecycle checkpoints (single registration; no polling). */
let _mbLifecycleBound = false;
function _mbBindLifecycle() {
  if (_mbLifecycleBound) return;
  _mbLifecycleBound = true;
  onValue(ref(db, '.info/connected'), snap => _mbLifecycle(snap.val() === true ? 'reconnect' : 'disconnect'));
  document.addEventListener('visibilitychange', () =>
    _mbLifecycle(document.visibilityState === 'visible' ? 'resume' : 'hidden'));
}
function _mbLifecycle(kind) {
  if (!membershipKey(auth, groupId)) return;
  if (kind === 'hidden' || kind === 'disconnect') noteMembershipUnverified(auth, groupId);
  else membershipCheckpoint(auth, groupId);       // resume / reconnect: must be re-established
  if (kind === 'hidden') return;
  // Displayed family prices are no longer verified: remove them; online, one fresh
  // authorized read restores them for a member (403 for a removed one).
  const pdHadFamily = Array.isArray(_pdPrices) && _pdPrices.some(p => p && p.source === 'manual');
  _protectedUiRevoke({ skipBasket: kind === 'disconnect' });
  if (kind !== 'disconnect' && pdHadFamily && navigator.onLine &&
      document.getElementById('price-detail-overlay')?.classList.contains('show')) _pdRefreshPrices();
}

function _pcLoadLS(barcode) {
  try {
    const raw = localStorage.getItem(_pcKey(barcode));
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || Date.now() - (obj.ts || 0) > PRICE_CACHE_LS_TTL) return null;
    return _pcUsable(obj);
  } catch(_) { return null; }
}
/** Raw (TTL-checked) localStorage entry; callers apply _pcScoped/_pcStaleView. */
function _pcLoadRawLS(barcode) {
  try {
    const obj = JSON.parse(localStorage.getItem(_pcKey(barcode)) || 'null');
    return obj && Date.now() - (obj.ts || 0) <= PRICE_CACHE_LS_TTL ? obj : null;
  } catch(_) { return null; }
}
function _pcSaveLS(barcode, entry) {
  try { localStorage.setItem(_pcKey(barcode), JSON.stringify(entry)); } catch(_) {}
}
function _pcGet(barcode) {
  const m = _pcUsable(_priceCache[barcode]);
  if (m && Date.now() - m.ts < PRICE_CACHE_TTL) return m;
  const ls = _pcLoadLS(barcode);
  if (ls) { _priceCache[barcode] = ls; return ls; }
  return null;
}
function _pcSet(barcode, prices, meta = {}) {
  const now = Date.now();
  const scope = meta.scope ?? _pcScope();
  // BC-23: a slower, OLDER request never replaces a result from a newer one.
  const prev = _priceCache[barcode];
  if (prev && prev.scope === scope && meta.issuedAt != null && prev.issuedAt > meta.issuedAt) return;
  const family = prices.some(p => p && p.source === 'manual');   // BC-23D: family-protected rows
  const entry = {
    prices, ts: now, barcode, scope, family, familyDenied: !!meta.familyDenied,
    issuedAt:    meta.issuedAt ?? now,
    protectedIncomplete: !!meta.protectedIncomplete,
    cachedAt:    new Date(now).toISOString(),
    expiresAt:   new Date(now + PRICE_CACHE_TTL).toISOString(),
    sourceCount: prices.length,
    hasOfficial: prices.some(p => p.source === 'official' || p.source === 'user_override'),
    hasManual:   prices.some(p => p.source === 'manual'),
    hasOverrides:prices.some(p => p.override),
  };
  _priceCache[barcode] = entry;
  // BC-23D: family-protected payloads are memory-only (never persisted).
  if (family) { try { localStorage.removeItem(_pcKey(barcode)); } catch(_) {} }
  else _pcSaveLS(barcode, entry);
  // Recompute basket totals whenever a barcode is cached/updated
  setTimeout(_updateListTotals, 50);
}
function _pcInvalidate(barcode) {
  delete _priceCache[barcode];
  try { localStorage.removeItem(_pcKey(barcode)); } catch(_) {}
}

// Fetch prices for a barcode, using cache when available.
// Returns { prices, ts, fromCache, stale? } or null on total failure.
// API barcode mode returns: { barcode, prices: [...], source, isStale, ... }
async function _fetchPricesForBarcode(barcode) {
  let scope = _pcScope();     // identity scope this request is made for
  const issuedAt = Date.now();
  const cached = _pcGet(barcode);
  if (cached) return { ...cached, fromCache: true };
  if (!navigator.onLine) {
    // Offline — return stale entry if any (bypass TTL); family rows only if membership verified
    const stale = _pcStaleView(_priceCache[barcode]) || _pcStaleView(_pcLoadRawLS(barcode));
    if (stale) return { ...stale, stale: true, fromCache: true };
    return null;
  }
  try {
    // PROD-AUTH-002: personal/family layers need the verified session; identity
    // comes from the active Firebase session, sent only as a Bearer header.
    const uid = sessionUid(auth);
    // BC-23D: after a confirmed denial the family scope is not requested again
    // until the next lifecycle checkpoint (bounded; result flagged incomplete).
    const famGroup = (groupId && membershipState(auth, groupId) !== 'denied') ? groupId : '';
    let url = `/api/prices?barcode=${encodeURIComponent(barcode)}`;
    if (uid)     url += `&userId=${encodeURIComponent(uid)}`;
    if (famGroup) url += `&groupId=${encodeURIComponent(famGroup)}`;
    if (_hasLoc()) url += `&lat=${_locLat()}&lng=${_locLng()}&radiusKm=${_nearbyRadius}&includeApproximate=true`;
    const init = { signal: AbortSignal.timeout(12000) };
    const { response: res, protectedIncomplete, reason } = hasProtectedParams(url)
      ? await fetchWithProtectedScope({ fetchImpl: fetch, auth,
          protectedReq: { url, init }, publicReq: { url: stripProtectedParams(url), init } })
      : { response: await fetch(url, init), protectedIncomplete: false };
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    // BC-23: a response for a previous user/group session never reaches this one.
    if (_pcScope() !== scope) return null;
    // Access refused: 403 = membership revoked (BC-23D handler), 401 = auth failure (full purge).
    if (reason === 'forbidden' && famGroup) { _membershipRevoked(); scope = _pcScope(); }
    else if (protectedAccessDenied(reason)) { _priceCachesPurge(); noteMembershipUnverified(auth, groupId); scope = _pcScope(); }
    else if (famGroup && manualStatusVerifiesMembership(data)) noteMembershipVerified(auth, groupId);
    if (data.version) window._lastApiVersion = data.version;  // track deployed API build
    // Barcode mode: top-level { prices: [...] }
    const prices = (data.prices || []).filter(p => (p.displayPrice || p.price || 0) > 0);
    const incomplete = protectedIncomplete || bodyProtectedIncomplete(data) || (!!groupId && !famGroup);
    _pcSet(barcode, prices, { scope, issuedAt, protectedIncomplete: incomplete,
                              familyDenied: !!groupId && (!famGroup || reason === 'forbidden') });
    if (incomplete) console.warn('[priceCache] personal/family price layers unavailable for', barcode);
    return { prices, ts: Date.now(), fromCache: false, protectedIncomplete: incomplete };
  } catch(e) {
    console.warn('[priceCache] fetch failed:', barcode, e.message);
    // Prefer stale cache over empty — never erase valid data (family rows only if verified)
    const stale = _pcStaleView(_priceCache[barcode]) || _pcStaleView(_pcLoadRawLS(barcode));
    if (stale) return { ...stale, stale: true, fromCache: true };
    return null;
  }
}

// Fetch price rows WITH per-store distance for the current location, using the
// active nearby radius (price records carry no coords; the API joins store
// coords server-side and returns distanceKm). The radius must be applied by the
// server BEFORE its MAX_PRICES cap — a huge radius returned the 50 cheapest
// stores nationwide, so nearby stores were cut and the 3 km view showed 0.
// Used by System-1. Returns rows[] or null on failure.
async function _fetchPricesWithDistance(barcode, radiusKm = _nearbyRadius) {
  if (!_hasLoc() || !navigator.onLine) return null;
  try {
    const url = `/api/prices?barcode=${encodeURIComponent(barcode)}`
      + `&lat=${_locLat()}&lng=${_locLng()}&radiusKm=${radiusKm}&includeApproximate=true`;
    const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.prices || []).filter(p => (p.displayPrice || p.price || 0) > 0);
  } catch (_) { return null; }
}

// National read used ONLY for the "cheapest outside your area" card. Its
// MAX_PRICES cap is safe here: the card shows only when nothing is nearby or
// the outside row is cheaper than every nearby row, so it is always among the
// cheapest rows nationwide.
const OUTSIDE_CANDIDATE_RADIUS_KM = 99999;

// Combine System-1 nearby rows (real radius) with the outside candidate rows.
// nearby comes only from nearbyRows; outsideRows only supplies the card.
// Active when either read returned rows (same trigger as the old single read),
// but never when the nearby read itself failed — that keeps the full-list fallback.
function _buildNearbyView(nearbyRows, outsideRows, radiusKm) {
  const nearby = _partitionByRadius(nearbyRows || [], radiusKm).nearby;
  const cheapestOutside = _partitionByRadius(outsideRows || [], radiusKm).cheapestOutside;
  const active = nearbyRows != null && (nearby.length > 0 || Boolean(outsideRows && outsideRows.length));
  // Compare with the cheapest CURRENT nearby price; an old outside price is shown only when nothing is nearby.
  const minNearby = summarizePrices(nearby).min ?? Infinity;
  const outP = cheapestOutside ? (cheapestOutside.displayPrice ?? cheapestOutside.price ?? Infinity) : Infinity;
  const showOutside = !!cheapestOutside && (nearby.length === 0 || (!isOldPrice(cheapestOutside) && outP < minNearby));
  return { active, nearby, outsideCard: showOutside ? cheapestOutside : null };
}

// Client mirror of api/prices.js partitionByRadius (kept in sync; tested there).
function _partitionByRadius(prices, radiusKm) {
  const rows = Array.isArray(prices) ? prices : [];
  const nearby = [], outside = [], unknown = [];
  for (const p of rows) {
    if (p.distanceKm == null) unknown.push(p);
    else if (p.distanceKm <= radiusKm) nearby.push(p);
    else outside.push(p);
  }
  const cmp = (a, b) => comparePrices(a, b);   // current before old, then price, distance, store key
  nearby.sort(cmp); outside.sort(cmp);
  const cheapestOutside = outside[0] || null;
  const minNearby = summarizePrices(nearby).min ?? Infinity;
  const outP = cheapestOutside ? (cheapestOutside.displayPrice ?? cheapestOutside.price ?? Infinity) : Infinity;
  return { nearby, outside, unknown, cheapestOutside,
           showOutsideCard: !!cheapestOutside && (nearby.length === 0 || (!isOldPrice(cheapestOutside) && outP < minNearby)) };
}

// Client mirror of api/prices.js isStoreOpenNow (kept in sync; tested there).
function isStoreOpenNow(openingHours, now = new Date()) {
  if (!openingHours || typeof openingHours !== 'object') return null;
  const keys = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
  const today = openingHours[keys[now.getDay()]];
  if (today == null || today === '') return null;
  if (today === 'סגור' || /closed/i.test(String(today))) return false;
  const m = String(today).match(/(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const cur = now.getHours()*60 + now.getMinutes();
  const open = (+m[1])*60 + (+m[2]); let close = (+m[3])*60 + (+m[4]);
  if (close < open) close += 1440;
  const curAdj = cur < open ? cur + 1440 : cur;
  return curAdj >= open && curAdj <= close;
}

// ── Freshness label ──────────────────────────────────────────────────────────
function _freshnessLabel(syncedAt) {
  if (!syncedAt) return { label: 'לא מעודכן', cls: 'fresh-stale' };
  const ageMs = Date.now() - new Date(syncedAt).getTime();
  const ageH  = ageMs / 3600000;
  if (ageH < 1)  return { label: 'עודכן עכשיו',               cls: 'fresh-now'   };
  if (ageH < 24) return { label: `לפני ${Math.floor(ageH)} ש'`, cls: 'fresh-hour'  };
  if (ageH < 48) return { label: 'אתמול',                      cls: 'fresh-day'   };
  return              { label: 'לא מעודכן',                    cls: 'fresh-stale' };
}

// ══════════════════════════════════════════════════
// OFFLINE DETECTION & EDIT QUEUE
// ══════════════════════════════════════════════════
// R1 / BLK-3: every waiting price belongs to one identity and is never sent under another (js/offline-queue.js).
const _offlineQueue = createOfflineQueue({
  storage: localStorage,
  write: (path, data) => set(ref(db, path), data),
  read:  async path => { const s = await get(ref(db, path)); return s.exists() ? s.val() : null; },
  currentUid: () => auth.currentUser?.uid || '',
  isDenied: e => _isDenied(e),
  lock: navigator.locks ? fn => navigator.locks.request('fsl-price-queue', fn) : undefined,
});

function _updateOfflineIndicator() {
  document.getElementById('offline-pill')?.classList.toggle('show', !navigator.onLine);
}
function _queueOfflineEdit(entry) {
  toast(_offlineQueue.add(entry) ? '📥 המחיר יסונכרן כשהחיבור יחזור' : '❌ לא הצלחנו לשמור את המחיר בטלפון. נסה שוב כשיש חיבור');
}
async function _flushOfflineQueue() {
  if (!navigator.onLine || !auth.currentUser) return;
  try {
    const r = await _offlineQueue.flush();
    if (r.sent)    toast('✅ מחירים ממתינים סונכרנו');
    if (r.foreign && _ls.get('fsl_foreign_told') !== auth.currentUser.uid) { _ls.set('fsl_foreign_told', auth.currentUser.uid); toast(_t('foreignPrices')); }
    if (r.refused) toast('⚠️ מחיר שהוזן בלי חיבור לא התקבל. הזן אותו שוב אם הוא עדיין נכון');
  } catch (e) {
    console.warn('[offline queue] flush failed:', e?.code || 'error');
  }
}
window.addEventListener('online',  () => { _updateOfflineIndicator(); setTimeout(_flushOfflineQueue, 600); });
window.addEventListener('offline', _updateOfflineIndicator);
_updateOfflineIndicator();

// [DIAG-BUG3] receive SW cache version reply — proves which SW version is active
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data?.type === 'CACHE_VERSION_REPLY') {
      console.log('[diag-version] SW CACHE_VERSION=' + event.data.version +
        ' | expected fsl-v18 or newer | loaded index.html has #dept-mode-toggle=' +
        !!document.getElementById('dept-mode-toggle'));
    }
  });
}

// ══════════════════════════════════════════════════
// SHOPPING LIST PRICE CHIPS  (stability-safe)
// ══════════════════════════════════════════════════
let _chipBatchTimer = null;

async function loadItemPricesInBackground() {
  clearTimeout(_chipBatchTimer);
  _chipBatchTimer = setTimeout(async () => {
    const pending = Object.entries(items)
      .map(([id, v]) => ({ ...v, id }))
      .filter(i => !i.bought);

    for (const item of pending) {
      const barcode = item.barcode || item.attached?.barcode;
      if (!barcode || !isValidBarcode(barcode)) continue;
      const chipArea = document.getElementById('price-chip-' + item.id);
      if (!chipArea) continue;

      const alreadyLoaded = chipArea.dataset.loaded === '1';

      // Always fetch (cache-first) — but only show shimmer on first load
      try {
        const result = await _fetchPricesForBarcode(barcode);
        // Guard: chipArea might have been removed if list re-rendered during await
        if (!document.contains(chipArea)) continue;

        if (!result?.prices?.length) {
          // BC-23D: a previously shown FAMILY price is not kept when no longer served.
          if (!alreadyLoaded || chipArea.dataset.family === '1') {
            chipArea.innerHTML = ''; chipArea.dataset.family = '0';
            delete chipArea.dataset.loaded; delete chipArea.dataset.fingerprint;
          }
          continue;
        }

        const prices  = [...result.prices].sort((a, b) => comparePrices(a, b));
        const best    = prices[0];
        const qty     = item.qty || 1;
        const qtyLabel = formatQty(item);
        const unitP   = best.displayPrice || best.price || 0;
        const totalP  = unitP * qty;
        const oldLabel = oldPriceLabel(best);          // every known price is old → say so on the chip
        const isStale  = !!oldLabel || result.stale;
        const hasMulti = prices.length > 1;
        const chainLabel = esc(best.chainName || best.storeName || '');

        // Stable fingerprint — browsers normalise innerHTML so string compare is unreliable.
        // Instead compare the values that would cause a visible change.
        const chainCount = new Set(prices.map(p => p.chainName).filter(Boolean)).size;
        const chainColor = (CHAIN_META[best.chainName] || {}).color || 'var(--accent)';
        const distLabel  = best.distanceKm != null ? `${esc(best.distanceKm)} ק"מ` : '';
        const storeLabel = (best.storeName && best.storeName !== best.chainName) ? esc(best.storeName) : '';
        // Chip shows unit price + qty badge so the user can verify: unitP × qty = what the bar totals
        const fingerprint = `${unitP.toFixed(2)}|${chainLabel}|${isStale?1:0}|${chainCount}|${qtyLabel}|${distLabel}`;
        if (chipArea.dataset.fingerprint !== fingerprint) {
          chipArea.innerHTML = `<button class="price-chip${hasMulti && !oldLabel?' best':''}${isStale?' stale':''}"
            onclick="openPriceChipDetail('${_jsq(item.id)}')"
            title="${oldLabel || 'השווה מחירים'}">
            <span class="price-chip-dot" style="background:${chainColor}"></span>
            <span class="price-chip-chain">${chainLabel}${storeLabel ? ` · ${storeLabel}` : ''}</span>
            <span class="price-chip-price">₪${unitP.toFixed(2)}</span>
            ${qty > 1 ? `<span class="price-chip-qty">×${qtyLabel}</span>` : ''}
            ${chainCount > 1 ? `<span class="price-chip-more">${chainCount} רשתות</span>` : ''}
            ${distLabel ? `<span class="price-chip-dist">📍${distLabel}</span>` : ''}
            ${oldLabel ? '<span class="old-price-badge">⚠ מחיר ישן</span>' : isStale ? '<span style="color:var(--red)">⚠</span>' : ''}
          </button>`;
          chipArea.dataset.fingerprint = fingerprint;
        }
        chipArea.dataset.loaded = '1';
        chipArea.dataset.family = prices.some(p => p && p.source === 'manual') ? '1' : '0';   // BC-23D
      } catch(e) {
        // Never erase an existing chip on failure
        if (!alreadyLoaded) {
          const el = document.getElementById('price-chip-' + item.id);
          if (el) el.innerHTML = '';
        }
      }
    }
    // Always recompute basket totals after chip pass
    _updateListTotals();
  }, 150);
}

// ══════════════════════════════════════════════════
// BASKET TOTALS BAR
// ══════════════════════════════════════════════════
function _updateListTotals() {
  const bar      = document.getElementById('basket-totals-bar');
  const priceEl  = document.getElementById('bt-price');
  const savingEl = document.getElementById('bt-saving');
  if (!bar || !priceEl) return;
  // Only show on the "all" tab
  if (curTab !== 'all') { bar.classList.remove('show'); return; }

  const pending = Object.entries(items)
    .map(([id, v]) => ({ ...v, id }))
    .filter(i => !i.bought);

  if (!pending.length) { bar.classList.remove('show'); return; }

  let bestTotal  = 0;
  let worstTotal = 0;
  let covered    = 0;
  let oldOnly    = 0;   // items whose every known price is old: not part of the total

  for (const item of pending) {
    const barcode = item.barcode || item.attached?.barcode;
    if (!barcode) continue;
    const cached = _pcGet(barcode);
    if (!cached?.prices?.length) continue;
    const { min, max } = summarizePrices(cached.prices);
    if (min == null) { oldOnly++; continue; }
    const qty     = item.qty || 1;
    bestTotal  += min * qty;
    worstTotal += max * qty;
    covered++;
  }

  if (!covered) { bar.classList.remove('show'); return; }

  const saving  = worstTotal - bestTotal;
  const oldNote = oldOnly ? ` · ${oldOnly} עם מחיר ישן בלבד` : '';
  bar.classList.add('show');
  priceEl.textContent = '₪' + bestTotal.toFixed(2);
  if (savingEl) {
    if (saving > 0.1) {
      savingEl.innerHTML = `חסכון אפשרי: <strong style="color:var(--green)">₪${saving.toFixed(2)}</strong>
        <small>(${covered}/${pending.length} פריטים${oldNote})</small>`;
    } else {
      savingEl.innerHTML = `<small>${covered}/${pending.length} פריטים עם מחיר${oldNote}</small>`;
    }
  }
}

// ══════════════════════════════════════════════════
// PRICE DETAIL BOTTOM SHEET  (cache-first + real-time)
// ══════════════════════════════════════════════════
let _pdBarcode      = null;
let _pdName         = '';
let _pdQty          = 1;
let _pdSort         = 'cheapest';
let _pdFilters      = new Set();
let _pdPrices       = [];
let _pdFromCache    = false;
let _pdBlocked      = null;   // 'no-location' | 'no-cities' | 'request-failed' | null — why there is no completed request
let _pdProtectedIncomplete = false; // PROD-AUTH-002: personal/family layers requested but not served
let _pdUnsub        = null;   // Firebase real-time unsub
let _pdLastUpdateBy = null;   // track who just updated for notification
let _pdMode         = 'all';  // 'city' | 'radius' | 'all' — recomputed on each open
let _pdGpsState     = 'idle'; // 'idle' | 'locating' | 'location-error' — in-sheet current-location feedback
let _pdGpsError     = null;   // failure reason from selectLocGPS while _pdGpsState is 'location-error'

// ── PD LOCATION SYSTEM ────────────────────────────────────────────────────────

function _pdEffectiveRadius() {
  return pdEffR(_radiusExplicitlySet, _nearbyRadius);
}

function _pdInitMode() {
  return pdInitialMode(_selectedCities, _selectedLocation);
}

function _pdSetMode(mode) {
  _pdMode = mode;
  _syncPdLocationUI();
  _pdRefreshPrices();
}

function _pdCacheKey(barcode) {
  return pdCKFn(barcode, _pdMode, _selectedLocation, _selectedCities, _radiusExplicitlySet, _nearbyRadius);
}

const _pdCache = {};
const PD_CACHE_TTL = 30 * 60 * 1000; // 30 min

function _pdCacheGet(barcode) {
  const key = _pdCacheKey(barcode);
  const m = _pdCache[key];
  // PROD-AUTH-002 (BC-23): served only to the identity scope it was fetched for.
  // BC-23D: family rows reusable only while membership is server-verified.
  if (m && m.scope === _pcScope() && (!m.family || membershipVerified(auth, groupId)) &&
      (!m.familyDenied || membershipState(auth, groupId) === 'denied') &&
      Date.now() - m.ts < PD_CACHE_TTL) return m;
  return null;
}

function _pdCacheSet(barcode, prices, meta = {}) {
  const key = _pdCacheKey(barcode);
  const scope = meta.scope ?? _pcScope();
  // BC-23: a slower, OLDER request never replaces a result from a newer one.
  const prev = _pdCache[key];
  if (prev && prev.scope === scope && meta.issuedAt != null && prev.issuedAt > meta.issuedAt) return;
  _pdCache[key] = { prices, ts: Date.now(), scope, issuedAt: meta.issuedAt ?? Date.now(),
                    family: prices.some(p => p && p.source === 'manual'), familyDenied: !!meta.familyDenied,
                    protectedIncomplete: !!meta.protectedIncomplete };
}

function _pdCacheInvalidate(barcode) {
  const prefix = `pd_${barcode}_`;
  for (const k of Object.keys(_pdCache)) {
    if (k.startsWith(prefix)) delete _pdCache[k];
  }
}

async function _pdFetchPrices(barcode, forceRefresh = false) {
  if (!forceRefresh) {
    const cached = _pdCacheGet(barcode);
    if (cached) return { prices: cached.prices, ts: cached.ts, fromCache: true,
                         protectedIncomplete: !!cached.protectedIncomplete };
  }
  if (!navigator.onLine) return null;
  let scope = _pcScope();     // identity scope this request is made for
  const issuedAt = Date.now();
  // BC-23D: family scope not requested after a confirmed denial (until next checkpoint).
  const famGroup = (groupId && membershipState(auth, groupId) !== 'denied') ? groupId : '';

  try {
    let prices;
    const { url: reqUrl, isCityMode, blocked } = pdBuildRequestUrl(
      barcode, _pdMode, _selectedLocation, _selectedCities,
      _radiusExplicitlySet, _nearbyRadius, sessionUid(auth), famGroup
    );
    // Blocked filtered mode (city with no cities, radius with no location):
    // return empty without issuing a national request.
    if (!reqUrl) return { prices: [], ts: Date.now(), fromCache: false, blocked };
    // PROD-AUTH-002: /api/prices with userId/groupId requires the Bearer ID token.
    const reqInit = { signal: AbortSignal.timeout(12000) };
    const { response: res, protectedIncomplete: scopeIncomplete, reason: scopeReason } = (!isCityMode && hasProtectedParams(reqUrl))
      ? await fetchWithProtectedScope({ fetchImpl: fetch, auth,
          protectedReq: { url: reqUrl, init: reqInit },
          publicReq:    { url: stripProtectedParams(reqUrl), init: reqInit } })
      : { response: await fetch(reqUrl, reqInit), protectedIncomplete: false };
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    // Personal/family layers not served (no session, 401/403, backend down, or
    // server public-only): the result must not be presented as complete.
    const protectedIncomplete = !isCityMode && (scopeIncomplete || (!!data && data.protectedComplete === false) ||
                                                (!!groupId && !famGroup));
    prices = pdExtractRows(data, isCityMode)
      .filter(p => (p.displayPrice || p.price || 0) > 0)
      .filter(p => pdRowEligible(p, _pdMode));

    // Fallback: name search when barcode returns empty results and product name is known.
    // Skipped in city mode — the name search endpoint is national and would silently
    // replace a city-filtered view with unrelated national results.
    if (pdShouldUseFallback(prices, _pdName, _pdMode)) {
      try {
        const fallbackUrl = pdNameFallbackUrl(_pdName, _pdMode, _selectedLocation, _radiusExplicitlySet, _nearbyRadius);
        if (fallbackUrl) {
          const res  = await fetch(fallbackUrl, { signal: AbortSignal.timeout(10000) });
          const data = await res.json();
          // Exact barcode match only — never another product's prices (FS-PD-WRONG-PRODUCT-001)
          prices = pdFallbackRows(data, barcode)
            .filter(p => (p.displayPrice || p.price || 0) > 0)
            .filter(p => pdRowEligible(p, _pdMode));
        }
      } catch(_) {}
    }

    // BC-23: a response for a previous user/group session never reaches this one.
    if (_pcScope() !== scope) return null;
    // Access refused (removed member / failed auth): drop previously cached protected data.
    if (scopeReason === 'forbidden' && famGroup) { _membershipRevoked(); scope = _pcScope(); }
    else if (protectedAccessDenied(scopeReason)) { _priceCachesPurge(); noteMembershipUnverified(auth, groupId); scope = _pcScope(); }
    else if (famGroup && !isCityMode && manualStatusVerifiesMembership(data)) noteMembershipVerified(auth, groupId);
    _pdCacheSet(barcode, prices, { scope, issuedAt, protectedIncomplete,
                                   familyDenied: !isCityMode && !!groupId && (!famGroup || scopeReason === 'forbidden') });
    return { prices, ts: Date.now(), fromCache: false, protectedIncomplete };
  } catch(e) {
    console.warn('[pdFetch] failed:', barcode, e.message);
    return null;
  }
}

function _pdAddCity(city) {
  if (!city || _selectedCities.includes(city)) return;
  _selectedCities.push(city);
  try { localStorage.setItem('priceFilterCities', JSON.stringify(_selectedCities)); } catch(_) {}
  _syncCityUI();
  _syncPdLocationUI();
  _pdRefreshPrices();
}

function _pdRemoveCity(city) {
  _selectedCities = _selectedCities.filter(c => c !== city);
  try { localStorage.setItem('priceFilterCities', JSON.stringify(_selectedCities)); } catch(_) {}
  _syncCityUI();
  _syncPdLocationUI();
  _pdRefreshPrices();
}

function _pdSetRadius(km) {
  _nearbyRadius = km;
  _radiusExplicitlySet = true;
  localStorage.setItem('nearbyRadius', String(km));
  _syncNearbyUI();
  _syncPdLocationUI();
  _pdRefreshPrices();
}

function _pdSelectGPS() {
  openManualAddressModal();
}

// System-2 "use current location": feedback is rendered inside the sheet because the
// global toast and the search-strip status are both covered by the price-detail overlay.
async function _pdUseCurrentLocation() {
  _pdGpsState = 'locating';
  _renderPriceDetail();
  const result = await selectLocGPS();
  if (result === true) return;  // _setLocation reset the state and refreshed the sheet
  _pdGpsError = result;
  _pdGpsState = 'location-error';
  _renderPriceDetail();
}
window._pdUseCurrentLocation = _pdUseCurrentLocation;

// In-sheet message for a failed current-location request. A web page cannot open the
// Android app-permission screen, so permission denial gets written instructions only.
function _pdGpsErrorHtml(kind) {
  const title  = t => `<div style="font-size:14px;font-weight:700;margin-bottom:6px">${t}</div>`;
  const detail = t => `<div style="font-size:12px;color:var(--muted);margin-bottom:14px">${t}</div>`;
  let content;
  if (kind === 'denied') {
    content = title('לאפליקציה אין הרשאה להשתמש במיקום שלך')
      + detail('כדי להשתמש בחיפוש לפי מרחק, יש לאפשר ל-Chrome גישה למיקום.')
      + `<div class="pd-gps-help" style="font-size:12px;text-align:right;line-height:1.6;margin-bottom:14px">
          <b>ב-Android:</b><br>הגדרות &gt; אפליקציות &gt; Chrome &gt; הרשאות &gt; מיקום &gt; אפשר בזמן השימוש<br>
          ודא שגם הרשאת המיקום לאתר הזה מאופשרת ב-Chrome.
        </div>`;
  } else if (kind === 'unavailable') {
    content = title('לא הצלחנו לזהות את המיקום כרגע.')
      + detail('ודא ששירותי המיקום במכשיר פעילים ונסה שוב.');
  } else if (kind === 'timeout') {
    content = title('איתור המיקום ארך יותר מדי זמן.')
      + detail('נסה שוב.');
  } else {
    content = title('לא הצלחנו לקבל את המיקום הנוכחי')
      + detail('נסה שוב או הזן כתובת.');
  }
  return `<div class="pd-empty pd-gps-error pd-gps-${kind || 'unknown'}"><div class="pe-icon">${kind === 'denied' ? '🔒' : '⚠️'}</div>${content}</div>`;
}

function _pdRefreshPrices() {
  if (!_pdBarcode) return;
  _pdCacheInvalidate(_pdBarcode);
  const body = document.getElementById('pd-body');
  if (body) body.innerHTML = `<div class="pd-loading"><div class="spin"></div><p>טוען מחירים...</p></div>`;
  _pdFetchPrices(_pdBarcode).then(result => {
    _pdPrices    = result?.prices || [];
    _pdFromCache = result?.fromCache || false;
    _pdBlocked   = result ? (result.blocked || null) : 'request-failed';
    _pdProtectedIncomplete = !!result?.protectedIncomplete;
    _renderPriceDetail();
  }).catch(() => { _pdPrices = []; _pdBlocked = 'request-failed'; _renderPriceDetail(); });
}

function _syncPdLocationUI() {
  const container = document.getElementById('pd-loc-controls');
  if (!container) return;

  const tabs = [
    { id: 'all',    label: '🌍 הכל' },
    { id: 'city',   label: '🏙 עיר' },
    { id: 'radius', label: '📍 מרחק' },
  ];
  const tabsHtml = `<div class="pd-mode-tabs">${
    tabs.map(t => `<button class="pd-tab${_pdMode === t.id ? ' active' : ''}"
      onclick="_pdSetMode('${t.id}')">${t.label}</button>`).join('')
  }</div>`;

  let panelHtml = '';

  if (_pdMode === 'city') {
    // Chips row is populated via DOM after innerHTML assignment — dataset.city
    // assignment bypasses HTML parsing entirely, safe for any city name including
    // apostrophes (ג'סר א-זרקא) and double quotes (עיר "בדיקה").
    panelHtml = `<div class="pd-city-panel">
      <div class="pd-city-chips-row"></div>
      <div class="pd-city-input-wrap">
        <input class="pd-city-input" id="pd-city-input" type="text" placeholder="הוסף עיר..."
          oninput="_pdOnCityInput(this.value)" onkeydown="_pdOnCityKeydown(event)">
        <div class="pd-city-sug" id="pd-city-sug"></div>
      </div>
    </div>`;
  } else if (_pdMode === 'radius') {
    const locLabel = _pdHasLoc()
      ? `<span class="pd-loc-label">${esc(_selectedLocation.label)}</span>`
      : `<span class="pd-loc-label pd-loc-missing">לא נבחר מיקום</span>`;
    const radii = [1, 3, 5, 10, 25, 50];
    const r = _pdEffectiveRadius();
    const segs = radii.map(v =>
      `<button class="radius-seg-btn${v === r ? ' active' : ''}" onclick="_pdSetRadius(${v})">${v} ק"מ</button>`
    ).join('');
    panelHtml = `<div class="pd-radius-panel">
      <div class="pd-radius-loc-row">
        ${locLabel}
        <button class="pd-change-loc-btn" onclick="_pdSelectGPS()">שנה מיקום</button>
        ${_pdHasLoc() ? `<button class="pd-change-loc-btn pd-clear-loc-btn" onclick="clearLocation()">נקה מיקום</button>` : ''}
      </div>
      <div class="pd-radius-seg">${segs}</div>
    </div>`;
  }

  container.innerHTML = tabsHtml + panelHtml;

  // Build city chips via DOM — dataset.city assignment is HTML-injection-safe
  // for any city name including apostrophes and double quotes.
  if (_pdMode === 'city') {
    const chipsRow = container.querySelector('.pd-city-chips-row');
    if (chipsRow) {
      _selectedCities.forEach(c => {
        const span = document.createElement('span');
        span.className = 'city-chip';
        span.textContent = c;
        const btn = document.createElement('button');
        btn.className = 'pd-remove-city';
        btn.setAttribute('aria-label', 'הסר עיר');
        btn.textContent = '×';
        btn.dataset.city = c;
        span.appendChild(btn);
        chipsRow.appendChild(span);
      });
    }
  }

  // Delegated handler for chip remove — named property prevents accumulation across re-renders
  if (container._pdChipHandler) container.removeEventListener('click', container._pdChipHandler);
  container._pdChipHandler = function(e) {
    const btn = e.target.closest('.pd-remove-city');
    if (btn) _pdRemoveCity(btn.dataset.city);
  };
  container.addEventListener('click', container._pdChipHandler);
}

window._pdSetMode      = _pdSetMode;
window._pdAddCity      = _pdAddCity;
window._pdRemoveCity   = _pdRemoveCity;
window._pdSetRadius    = _pdSetRadius;
window._pdSelectGPS    = _pdSelectGPS;

window._pdOnCityInput = function(val) {
  const sug = document.getElementById('pd-city-sug');
  if (!sug) return;
  const q = (val || '').trim();
  if (!q) { sug.innerHTML = ''; sug.style.display = 'none'; return; }
  const matches = _citySugItems
    .filter(c => c.city.includes(q) && !_selectedCities.includes(c.city))
    .slice(0, 6);
  if (!matches.length) { sug.innerHTML = ''; sug.style.display = 'none'; return; }
  sug.style.display = 'block';
  sug.innerHTML = '';
  // Build suggestion items via DOM — dataset.city is HTML-injection-safe
  matches.forEach(c => {
    const div = document.createElement('div');
    div.className = 'pd-city-sug-item';
    div.textContent = c.city;
    div.dataset.city = c.city;
    sug.appendChild(div);
  });
  // Delegated — named property prevents accumulation when suggestions update
  if (sug._pdSugHandler) sug.removeEventListener('click', sug._pdSugHandler);
  sug._pdSugHandler = function(e) {
    const item = e.target.closest('.pd-city-sug-item');
    if (item) {
      _pdAddCity(item.dataset.city);
      const inp = document.getElementById('pd-city-input');
      if (inp) inp.value = '';
    }
  };
  sug.addEventListener('click', sug._pdSugHandler);
};

window._pdOnCityKeydown = function(e) {
  if (e.key === 'Enter') {
    const val = e.target.value.trim();
    if (val) { _pdAddCity(val); e.target.value = ''; }
  }
};

// Stable-key entry from the list price chip. Looks the item up by its Firebase
// id (safe inline) so a product NAME — single- or multi-word, with quotes,
// apostrophes, % — is never embedded in an HTML attribute (which truncated the
// old onclick and broke the chip click for every product). Barcode is the
// primary lookup key; name is used only for the modal title.
window.openPriceChipDetail = function(id) {
  const it = items[id];
  if (!it) return;
  const bc = it.barcode || it.attached?.barcode || '';
  if (!bc || !isValidBarcode(bc)) return;
  openPriceDetailModal(bc, it.name || '', it.qty || 1);
};

window.openPriceDetailModal = async function(barcode, name, qty) {
  if (!barcode) return;
  _pdBarcode   = barcode;
  _pdName      = name || '';
  _pdQty       = qty  || 1;
  _pdSort      = 'cheapest';
  _pdFilters   = new Set();
  _pdLastUpdateBy = null;
  _pdGpsState  = 'idle';
  _pdMode      = _pdInitMode();

  const overlay = document.getElementById('price-detail-overlay');
  const body    = document.getElementById('pd-body');
  const nameEl  = document.getElementById('pd-product-name');
  const qtyEl   = document.getElementById('pd-qty-badge');

  if (nameEl) nameEl.textContent = _pdName || 'מחירים';
  if (qtyEl)  { qtyEl.style.display = _pdQty > 1 ? '' : 'none'; qtyEl.textContent = '×' + _pdQty; }

  // Reset sort/filter UI
  document.querySelectorAll('.pd-sort-btn').forEach(b  => b.classList.remove('active'));
  document.querySelectorAll('.pd-filter-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('pd-sort-cheapest')?.classList.add('active');

  // Render in-sheet location controls
  _syncPdLocationUI();

  // Detach previous real-time listener
  if (_pdUnsub) { _pdUnsub(); _pdUnsub = null; }

  overlay?.classList.add('show');
  document.body.classList.add('sheet-open');

  // ── Cache-first: render immediately if cached ────────────────────────────
  const cached = _pdCacheGet(barcode);
  if (cached?.prices?.length) {
    _pdPrices    = cached.prices;
    _pdFromCache = true;
    _pdBlocked   = null;
    _pdProtectedIncomplete = !!cached.protectedIncomplete;   // recorded with the cached result (BC-23)
    _renderPriceDetail();
    // Background refresh — bypass cache so a real network request is made
    _pdFetchPrices(barcode, true).then(result => {
      if (result && !result.fromCache && _pdBarcode === barcode) {
        _pdPrices    = result.prices;
        _pdFromCache = false;
        _pdBlocked   = result.blocked || null;
        _pdProtectedIncomplete = !!result.protectedIncomplete;
        _renderPriceDetail();
      }
    }).catch(() => {});
  } else {
    // No cache — show loading spinner and wait
    if (body) body.innerHTML = `<div class="pd-loading"><div class="spin"></div><p>טוען מחירים...</p></div>`;
    const result = await _pdFetchPrices(barcode).catch(() => null);
    _pdPrices    = result?.prices || [];
    _pdFromCache = result?.fromCache || false;
    _pdBlocked   = result ? (result.blocked || null) : 'request-failed';
    _pdProtectedIncomplete = !!result?.protectedIncomplete;
    _renderPriceDetail();
  }

  // ── Real-time Firebase listener for family manual prices ──────────────────
  if (groupId && db) {
    const manualPath = `manualPrices/${groupId}/${barcode}`;
    let firstSnap = true;
    _pdUnsub = onValue(ref(db, manualPath), snap => {
      if (firstSnap) { firstSnap = false; return; } // skip initial event
      if (!document.getElementById('price-detail-overlay')?.classList.contains('show')) return;
      if (_pdBarcode !== barcode) return;
      // A family member updated — invalidate cache and refresh
      _pdCacheInvalidate(barcode);
      _pdFetchPrices(barcode).then(result => {
        if (!result) return;
        _pdPrices = result.prices || [];
        _pdBlocked = result.blocked || null;
        _pdProtectedIncomplete = !!result.protectedIncomplete;
        if (snap.exists()) {
          const vals = Object.values(snap.val() || {});
          const latest = vals.sort((a,b) => (b.submittedAt||'') > (a.submittedAt||'') ? 1 : -1)[0];
          if (latest?.submittedByDisplayName && latest.submittedByDisplayName !== myName) {
            _pdLastUpdateBy = latest.submittedByDisplayName;
          }
        }
        _renderPriceDetail();
        setTimeout(() => {
          document.querySelectorAll('.pd-row').forEach(r => {
            r.classList.add('price-updated');
            setTimeout(() => r.classList.remove('price-updated'), 1400);
          });
        }, 100);
      }).catch(() => {});
    });
  }
};

window.closePriceDetail = function() {
  document.getElementById('price-detail-overlay')?.classList.remove('show');
  document.body.classList.remove('sheet-open');
  if (_pdUnsub) { _pdUnsub(); _pdUnsub = null; }
};

window.setPdSort = function(mode) {
  _pdSort = mode;
  document.querySelectorAll('.pd-sort-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('pd-sort-' + mode)?.classList.add('active');
  _renderPriceDetail();
};

window.togglePdFilter = function(type) {
  const btn = document.getElementById('pd-filter-' + type);
  if (_pdFilters.has(type)) { _pdFilters.delete(type); btn?.classList.remove('active'); }
  else                      { _pdFilters.add(type);    btn?.classList.add('active');    }
  _renderPriceDetail();
};

function _renderPriceDetail() {
  const body = document.getElementById('pd-body');
  if (!body) return;

  // ── Banners ──────────────────────────────────────────────────────────────
  const updateByBanner = _pdLastUpdateBy
    ? `<div class="pd-updated-by">✨ ${esc(_pdLastUpdateBy)} עדכן מחיר זה עכשיו</div>` : '';
  const offlineBanner  = !navigator.onLine
    ? `<div class="pd-warn-banner">📵 מציג מחירים ממטמון — אין חיבור לרשת</div>` : '';
  const staleBanner    = _pdFromCache && _pcGet(_pdBarcode)?.ts && (Date.now() - _pcGet(_pdBarcode).ts > PRICE_CACHE_TTL * 0.9)
    ? `<div class="pd-warn-banner">⚠ ייתכן שהמחירים אינם עדכניים לחלוטין</div>` : '';
  // PROD-AUTH-002: personal/family price layers were requested but not served.
  const protectedBanner = _pdProtectedIncomplete && navigator.onLine
    ? `<div class="pd-warn-banner pd-protected-incomplete">ℹ מחירים אישיים ומשפחתיים אינם זמינים כרגע — מוצגים מחירים ציבוריים בלבד</div>` : '';

  // Defensive de-dup: each Firebase store key should render once
  const _seenKeys = new Set();
  const _pdPricesDeduped = _pdPrices.filter(p => {
    if (!p._key) return true;
    if (_seenKeys.has(p._key)) return false;
    _seenKeys.add(p._key);
    return true;
  });

  // Radius tab with no saved location: no request was made — ask for a location,
  // never claim "no prices". A sheet-initiated GPS request shows its own state here.
  const emptyKind = _pdPricesDeduped.length ? null : pdEmptyStateKind(_pdBlocked, _pdMode, _pdGpsState);
  if (emptyKind === 'location-required' || emptyKind === 'locating' || emptyKind === 'location-error') {
    const status = emptyKind === 'locating'
      ? `<div class="pd-loading pd-gps-locating"><div class="spin"></div><p>מאתר מיקום...</p></div>`
      : emptyKind === 'location-error'
      ? _pdGpsErrorHtml(_pdGpsError)
      : `<div class="pd-empty pd-loc-required">
        <div class="pe-icon">📍</div>
        <div style="font-size:14px;font-weight:700;margin-bottom:6px">בחר מיקום כדי לראות מחירים לפי מרחק</div>
        <div style="font-size:12px;color:var(--muted);margin-bottom:14px">עוד לא נבחר מיקום לחיפוש לפי מרחק</div>
      </div>`;
    const failed = emptyKind === 'location-error';
    const gpsBtn = emptyKind === 'locating' ? ''
      : `<button class="pd-manual-btn" onclick="_pdUseCurrentLocation()">📍 ${failed ? 'נסה שוב' : 'השתמש במיקום הנוכחי'}</button>`;
    body.innerHTML = updateByBanner + offlineBanner + status + gpsBtn + `
      <button class="pd-manual-btn" onclick="openManualAddressModal()">📌 ${failed ? 'הזן כתובת במקום' : 'הזן כתובת'}</button>`;
    return;
  }

  // Radius/city request returned nothing: only the selected area is empty — official
  // prices may exist elsewhere, so never claim "no official prices" (FS-SEARCH-PHONE-001).
  if (emptyKind === 'no-prices-in-scope') {
    const scopeMsg = _pdMode === 'city'
      ? 'אין מחירים בערים שנבחרו'
      : `אין מחירים בטווח של ${pdEffR(_radiusExplicitlySet, _nearbyRadius)} ק״מ`;
    body.innerHTML = updateByBanner + offlineBanner + protectedBanner + `
      <div class="pd-empty pd-empty-scope">
        <div class="pe-icon">📍</div>
        <div style="font-size:14px;font-weight:700;margin-bottom:6px">${scopeMsg}</div>
        <div style="font-size:12px;color:var(--muted);margin-bottom:14px">אפשר להציג מחירים מכל הארץ או להוסיף מחיר ידנית</div>
      </div>
      <button class="pd-manual-btn" onclick="_pdSetMode('all')">🌍 הצג מחירים בכל הארץ</button>
      <button class="pd-manual-btn" onclick="openMp2(${_jsAttr(_pdBarcode)},${_jsAttr(_pdName)},false,'',0)">📝 הוסף מחיר ידנית</button>`;
    return;
  }

  if (!_pdPricesDeduped.length) {
    body.innerHTML = updateByBanner + offlineBanner + protectedBanner + `
      <div class="pd-empty">
        <div class="pe-icon">🔍</div>
        <div style="font-size:14px;font-weight:700;margin-bottom:6px">אין מחירים זמינים</div>
        <div style="font-size:12px;color:var(--muted);margin-bottom:14px">
          ${!navigator.onLine ? 'אין חיבור — לא ניתן לחפש מחירים' : 'לא נמצאו מחירים רשמיים. הוסף ידנית:'}
        </div>
      </div>
      ${navigator.onLine ? `<button class="pd-manual-btn" onclick="openMp2(${_jsAttr(_pdBarcode)},${_jsAttr(_pdName)},false,'',0)">📝 הוסף מחיר ידנית</button>` : ''}`;
    return;
  }

  // ── Filter ───────────────────────────────────────────────────────────────
  let filtered = [..._pdPrices];
  if (_pdFilters.size > 0) {
    filtered = filtered.filter(p => {
      const src = p.source || '';
      if (_pdFilters.has('official') && (src === 'official' || src === 'user_override' || src === 'proxy')) return true;
      if (_pdFilters.has('manual')   && src === 'manual') return true;
      if (_pdFilters.has('approx')   && p.approximateLocation) return true;
      return false;
    });
  }

  // ── Sort ─────────────────────────────────────────────────────────────────
  if (_pdSort === 'nearest') {
    filtered.sort((a, b) => (a.distanceKm ?? 9999) - (b.distanceKm ?? 9999));
  } else if (_pdSort === 'fresh') {
    filtered.sort((a, b) => {
      const ta = a.syncedAt ? new Date(a.syncedAt).getTime() : 0;
      const tb = b.syncedAt ? new Date(b.syncedAt).getTime() : 0;
      return tb - ta;
    });
  } else {
    filtered.sort((a, b) => comparePrices(a, b));
  }

  if (!filtered.length) {
    body.innerHTML = updateByBanner + `<div class="pd-empty">
      <div class="pe-icon">🔍</div>
      <div style="font-size:13px;font-weight:600;margin-bottom:6px">אין תוצאות לסינון הנוכחי</div>
      <div style="font-size:12px;color:var(--muted)">נסה להסיר את הסינון</div>
    </div>`;
    return;
  }

  // ── Summary hero ─────────────────────────────────────────────────────────
  const qty      = _pdQty || 1;
  // Range, saving and the "cheapest" mark use current prices only, whatever the sort order.
  const { best: bestRow, min, max, currentCount } = summarizePrices(filtered);
  const bestRaw  = min ?? 0;
  const worstRaw = max ?? 0;
  const bestTot  = bestRaw  * qty;
  const worstTot = worstRaw * qty;
  const saving   = worstTot - bestTot;

  const onlyOldBanner = currentCount ? ''
    : `<div class="pd-warn-banner pd-only-old">⚠ אין כרגע מחיר עדכני למוצר הזה. מוצגים מחירים ישנים או לא מאומתים בלבד</div>`;
  const summaryHTML = currentCount > 1 ? `
    <div class="pd-summary">
      <div class="pd-summary-min">₪${bestTot.toFixed(2)}</div>
      <div class="pd-summary-sep">—</div>
      <div class="pd-summary-max">₪${worstTot.toFixed(2)}</div>
      ${qty > 1 ? `<div style="font-size:10px;color:var(--muted)">×${qty}</div>` : ''}
      ${saving > 0.05 ? `<div class="pd-summary-save">אפשר לחסוך עד<br><strong>₪${saving.toFixed(2)}</strong></div>` : ''}
    </div>` : '';

  // ── Price rows ───────────────────────────────────────────────────────────
  // Store data is cached in _sdRows[] by index to avoid unsafe inline JSON.
  window._sdRows = [];

  const rowsHTML = filtered.map((p, i) => {
    const isBest      = p === bestRow;
    const displayP    = (p.displayPrice || p.price || 0);
    const totalP      = displayP * qty;
    const src         = p.source || '';
    const isOverride  = !!p.override;
    const badge       = sourceBadge(p.sourceDisplay || src, p.submittedByDisplayName);
    const chainName    = p.chainName || p.chainId || '';
    const chainColor   = (CHAIN_META[chainName] || {}).color || '#7d8590';
    const primaryName  = storeRowTitle(p);
    const chainKey     = p._key || `${p.chainId || chainName.replace(/\s/g,'_')}_${p.storeId || '0'}`;
    const approxMark   = p.approximateLocation ? `<span class="approx-badge">~משוער</span>` : '';
    const addrLine     = storeAddressLine(p);

    // Freshness label
    const freshInfo   = _freshnessLabel(p.syncedAt ?? p.submittedAt);
    const freshBadge  = oldPriceBadge(p) || `<span class="fresh-label ${freshInfo.cls}">${freshInfo.label}</span>`;

    const metaParts = [];
    if (p.distanceKm != null) metaParts.push(`📍 ${esc(p.distanceKm)} ק"מ`);

    // Cache store data for the details modal (safe index reference, no inline JSON)
    const sdIdx = window._sdRows.length;
    window._sdRows.push(normalizeStoreInfo(p));

    const actionBtns = (src === 'official' || src === 'user_override') ? `
      <div class="pd-row-actions" onclick="event.stopPropagation()">
        <button class="pd-row-act"
          onclick="event.stopPropagation();openMp2(${_jsAttr(_pdBarcode)},${_jsAttr(_pdName)},true,${_jsAttr(chainName)},${displayP},${_jsAttr(chainKey)})">✏️ תקן</button>
      </div>` : '';
    // "דווח" (openReportModal) intentionally not rendered for now; handler kept intact.

    // Override rows get a distinct background; all rows are tappable → opens store detail
    const rowCls = ['pd-row', isBest ? 'best' : '', isOverride ? 'is-override' : ''].filter(Boolean).join(' ');

    return `<div class="${rowCls}" data-tappable="1"
        data-barcode="${esc(_pdBarcode)}" data-chain="${esc(chainName)}"
        data-store="${esc(p.storeId||'')}" data-source="${esc(src)}"
        onclick="openStoreDetail(window._sdRows[${sdIdx}])">
      <div class="pd-row-left">
        ${isBest && filtered.length > 1 ? '<div class="pd-row-trophy">🏆 הכי זול</div>' : ''}
        <div class="pd-row-chain">
          <span class="pd-chain-dot" style="background:${chainColor}"></span>
          ${esc(primaryName)} ${badge} ${approxMark}
        </div>
        ${addrLine ? `<div class="pd-row-addr">כתובת: ${esc(addrLine)}</div>` : ''}
        <div class="pd-row-meta">${[...metaParts, freshBadge].join(' · ')}</div>
        ${isOverride ? '<div style="font-size:10px;color:var(--blue);margin-top:2px">✏️ תיקון אישי שלך</div>' : ''}
        ${actionBtns}
      </div>
      <div class="pd-row-right">
        <div class="pd-row-price">₪${totalP.toFixed(2)}</div>
        ${qty > 1 ? `<div class="pd-row-unit">₪${displayP.toFixed(2)} יח'</div>` : ''}
        <button class="pd-nav-btn" onclick="event.stopPropagation();_sdNav(${sdIdx})" title="נווט לסניף">🧭 נווט</button>
      </div>
    </div>`;
  }).join('');

  const hasOfficial = filtered.some(p => p.source === 'official' || p.source === 'user_override');
  body.innerHTML = updateByBanner + offlineBanner + staleBanner + protectedBanner + onlyOldBanner + summaryHTML + rowsHTML;
}

// ══════════════════════════════════════════════════
// MANUAL PRICE MODAL v2 — unified personal + family
// ══════════════════════════════════════════════════
let _mp2Context = null;
let _mp2Tab     = 'override';

window.openMp2 = function(barcode, name, hasOfficial, store, officialPrice, chainKeyOverride) {
  _mp2Context = { barcode, name, hasOfficial, store: store || '', officialPrice: +officialPrice || 0, chainKeyOverride: chainKeyOverride || null };
  _mp2Tab     = hasOfficial ? 'override' : 'family';

  const titleEl   = document.getElementById('mp2-title');
  const productEl = document.getElementById('mp2-product');
  const storeEl   = document.getElementById('mp2-store-input');
  const priceEl   = document.getElementById('mp2-price-input');
  const tabOvr    = document.getElementById('mp2-tab-override');

  if (titleEl)   titleEl.textContent   = hasOfficial ? '✏️ תיקון / הוספת מחיר' : '📝 הוסף מחיר';
  if (productEl) productEl.textContent = name || '';
  if (storeEl)   storeEl.value  = store || '';
  if (priceEl)   priceEl.value  = _mp2Context.officialPrice ? (+_mp2Context.officialPrice).toFixed(2) : '';
  if (tabOvr)    tabOvr.style.display  = hasOfficial ? '' : 'none';

  setMp2Tab(_mp2Tab);
  document.getElementById('mp2-overlay')?.classList.add('show');
  document.body.classList.add('sheet-open');
  setTimeout(() => priceEl?.focus(), 320);
};

window.closeMp2 = function() {
  document.getElementById('mp2-overlay')?.classList.remove('show');
  document.body.classList.remove('sheet-open');
};

window.setMp2Tab = function(tab) {
  _mp2Tab = tab;
  document.querySelectorAll('.mp2-tab').forEach(b => b.classList.remove('active'));
  document.getElementById('mp2-tab-' + tab)?.classList.add('active');

  const hintEl  = document.getElementById('mp2-hint');
  const storeEl = document.getElementById('mp2-store-input');
  const ctx     = _mp2Context;
  const offP    = ctx?.officialPrice ? `₪${ctx.officialPrice.toFixed(2)}` : null;

  if (tab === 'override') {
    if (hintEl) hintEl.innerHTML =
      `<strong>תיקון אישי</strong> — גלוי רק לך, לא לשאר המשפחה.<br>
       המחיר הרשמי <strong>נשאר ללא שינוי</strong>${offP ? ` (${offP})` : ''} לשאר המשתמשים.`;
    if (storeEl) storeEl.style.display = 'none';
  } else {
    if (hintEl) hintEl.innerHTML =
      `<strong>מחיר משפחה</strong> — גלוי לכל חברי הקבוצה.<br>
       השתמש רק כשאין מחיר רשמי — מחיר רשמי תמיד גובר.`;
    if (storeEl) storeEl.style.display = '';
  }
};

window.saveMp2Price = async function() {
  if (!_mp2Context) return;
  const { barcode, name, store, officialPrice } = _mp2Context;
  const priceEl = document.getElementById('mp2-price-input');
  const storeEl = document.getElementById('mp2-store-input');

  const price = parseFloat(priceEl?.value);
  if (!isValidPrice(price)) { toast('⚠️ הכנס מחיר תקין'); return; }
  if (!isValidBarcode(barcode)) { toast('⚠️ ברקוד לא תקין'); return; }

  if (_mp2Tab === 'override') {
    const storeName = store || 'לא ידוע';
    const chainKey  = _mp2Context.chainKeyOverride || (storeName.replace(/\s/g,'_') + '_0');
    const now       = new Date().toISOString();
    const path      = `userPriceOverrides/${myId}/${barcode}/${chainKey}`;
    const data      = {
      barcode, chainId: chainKey.split('_')[0], chainName: storeName,
      storeId: '0', storeName, officialPrice: officialPrice || null,
      overridePrice: Math.round(price * 100) / 100,
      reason: null, createdAt: now, updatedAt: now, source: 'user_override',
    };
    if (!navigator.onLine) { _queueOfflineEdit({ kind: 'personal', uid: myId, groupId: null, barcode, key: chainKey, data }); closeMp2(); return; }
    try {
      await set(ref(db, path), data);
      closeMp2();
      _pcInvalidate(barcode);
      toast(`✏️ תיקון אישי נשמר ב${storeName}`);
      _refreshPdAfterSave(barcode);
    } catch(e) { toast('❌ ' + e.message); }
  } else {
    if (!groupId) { toast('⚠️ לא חובר לקבוצה'); return; }
    const storeName = sanitize(storeEl?.value || 'לא ידוע', 60);
    const m         = myProfile || {};
    const entryId   = `m_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
    const path      = `manualPrices/${groupId}/${barcode}/${entryId}`;
    const data      = {
      barcode, name: sanitize(name, 100),
      price: Math.round(price * 100) / 100,
      chainName: storeName, storeName, groupId,
      submittedByUserId:      myId,
      submittedByDisplayName: myName,
      submittedByAvatarType:  m.avatarType  || 'emoji',
      submittedByAvatarValue: m.avatarValue || '👤',
      submittedByAvatarEmoji: m.avatarEmoji || null,
      submittedAt: new Date().toISOString(),
      source: 'manual',
    };
    if (!navigator.onLine) { _queueOfflineEdit({ kind: 'family', uid: myId, groupId, barcode, key: entryId, data }); closeMp2(); return; }
    try {
      await set(ref(db, path), data);
      closeMp2();
      _pcInvalidate(barcode);
      toast(`💰 ₪${price.toFixed(2)} ב${storeName} נשמר לקבוצה`);
      _refreshPdAfterSave(barcode);
    } catch(e) { toast('❌ ' + e.message); }
  }
};

// Refresh price detail sheet after a save — without full loading spinner
async function _refreshPdAfterSave(barcode) {
  const overlay = document.getElementById('price-detail-overlay');
  if (!overlay?.classList.contains('show') || _pdBarcode !== barcode) return;
  const res = await _fetchPricesForBarcode(barcode).catch(() => null);
  if (res?.prices) {
    _pdPrices = res.prices;
    _renderPriceDetail();
  }
}

// ══════════════════════════════════════════════════
// STAGE 2 — SEARCH CLEAR BUTTON
// ══════════════════════════════════════════════════
// Exported: index.html calls it from oninput, and app.js is a module (FS-UX-SEARCH-001).
window._updatePsiClear = _updatePsiClear;
function _updatePsiClear() {
  const btn = document.getElementById('psi-clear');
  if (!btn) return;
  btn.classList.toggle('show', (document.getElementById('price-search-input')?.value?.length || 0) > 0);
}

window.clearPriceSearch = function() {
  const inp = document.getElementById('price-search-input');
  if (inp) { inp.value = ''; inp.focus(); }
  _updatePsiClear();
  const wrap = document.getElementById('price-content');
  if (wrap) wrap.innerHTML = `<div class="search-hint">
    <div class="sh-icon">🔍</div>
    <p>חפש מוצר לקבלת מחירים</p>
    <small>קורנפלקס, חלב, ביצים...</small>
  </div>`;
  searchResults = [];
  if (typeof lastSearchQuery !== 'undefined') lastSearchQuery = '';
  if (typeof selectedProduct !== 'undefined') selectedProduct = null;
  document.getElementById('price-tools')?.setAttribute('style', 'display:none');
  document.getElementById('sr-filter-row')?.setAttribute('style', 'display:none');
};

// ══════════════════════════════════════════════════
// STAGE 1 — STORE DETAILS MODAL
// ══════════════════════════════════════════════════
let _sdStore = null;

window._sdNav = function(i) {
  const s = window._sdRows && window._sdRows[i];
  if (!s) return;
  navigateToStoreDirect(s.latitude, s.longitude, s.address || '', s.storeName || s.chainName || '', s.city || '');
};

function normalizeStoreInfo(p) {
  return {
    chainName:           p.chainName           || p.chainId || '',
    chainId:             p.chainId             || '',
    storeId:             p.storeId             || '',
    storeName:           p.storeName           || '',
    city:                p.city                || '',
    address:             p.address             || '',
    distanceKm:          p.distanceKm          ?? null,
    latitude:            p.latitude            ?? null,
    longitude:           p.longitude           ?? null,
    approximateLocation: p.approximateLocation || false,
    openingHours:        p.openingHours        || null,
    price:               p.displayPrice        ?? p.price ?? null,
    unit:                p.unit                || '',
    quantity:            p.quantity            || '',
    syncedAt:            p.syncedAt            || null,   // the price's own sync time only
    source:              p.source              || '',
    override:            p.override            || null,
    fetchedAt:           p.fetchedAt           || null,
  };
}

window.openStoreDetail = function(storeData) {
  if (!storeData) return;
  _sdStore = storeData;

  // Header
  document.getElementById('sd-chain').textContent = storeData.chainName || '';
  const nameEl = document.getElementById('sd-name');
  nameEl.textContent = (storeData.storeName && storeData.storeName !== storeData.chainName)
    ? storeData.storeName : storeData.chainName || '';
  document.getElementById('sd-city').textContent = storeData.city || '';

  // Confidence + distance tags
  const tags = [];
  if (storeData.approximateLocation) {
    tags.push(`<span class="sd-tag approx">📍 מיקום משוער</span>`);
  } else if (storeData.latitude) {
    tags.push(`<span class="sd-tag precise">✅ מיקום מדויק</span>`);
  }
  if (storeData.distanceKm != null) {
    tags.push(`<span class="sd-tag dist">📏 ${esc(storeData.distanceKm)} ק"מ ממך</span>`);
  }
  // Open/closed badge (only when hours data is parseable — never guess)
  const openNow = isStoreOpenNow(storeData.openingHours);
  if (openNow === true)  tags.push(`<span class="sd-tag" style="background:var(--green-dim);color:var(--green)">🟢 פתוח עכשיו</span>`);
  if (openNow === false) tags.push(`<span class="sd-tag" style="background:rgba(248,113,113,.12);color:var(--red)">🔴 סגור עכשיו</span>`);
  // Selected product price + price-per-unit
  if (storeData.price != null) {
    tags.push(`<span class="sd-tag" style="background:var(--accent-dim);color:var(--accent)">₪${Number(storeData.price).toFixed(2)}</span>`);
    const qty = parseFloat(storeData.quantity);
    if (qty > 0 && storeData.unit) {
      const per = (Number(storeData.price) / qty);
      tags.push(`<span class="sd-tag" style="color:var(--muted)">₪${per.toFixed(2)} ל-1 ${esc(storeData.unit)}</span>`);
    }
  }
  // Last updated — only show tag when we actually have data
  if (storeData.price != null && isOldPrice(storeData)) {
    tags.push(oldPriceBadge(storeData));
  } else if (storeData.syncedAt) {
    tags.push(`<span class="sd-tag" style="color:var(--muted)">🕒 ${_freshnessLabel(storeData.syncedAt).label}</span>`);
  }
  document.getElementById('sd-tags').innerHTML = tags.join('');

  // Address section
  const addrSec = document.getElementById('sd-address-sec');
  const addrEl  = document.getElementById('sd-address');
  if (storeData.address || storeData.city) {
    const parts = [storeData.address, storeData.city].filter(Boolean);
    addrEl.textContent = parts.join(', ');
    addrSec.style.display = '';
  } else {
    addrSec.style.display = 'none';
  }

  // Opening hours
  const hoursSec     = document.getElementById('sd-hours-sec');
  const hoursContent = document.getElementById('sd-hours-content');
  const oh = storeData.openingHours;
  if (oh && typeof oh === 'object' && Object.keys(oh).length > 0) {
    const dayKeys  = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const dayNames = ['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'];
    const todayKey = dayKeys[new Date().getDay()];
    hoursContent.innerHTML = `<div class="sd-hours-grid">` +
      dayKeys.map((k, idx) => {
        const isToday = k === todayKey;
        const cls     = isToday ? ' sd-hours-today' : '';
        return `<div class="sd-hours-day${cls}">${dayNames[idx]}:</div>
                <div class="sd-hours-time${cls}">${esc(oh[k] || 'סגור')}</div>`;
      }).join('') +
      `</div>`;
  } else {
    hoursContent.innerHTML = `<div class="sd-fallback">שעות פעילות לא זמינות כרגע</div>`;
  }
  hoursSec.style.display = '';

  document.getElementById('sd-overlay')?.classList.add('show');
  document.body.classList.add('sheet-open');
};

window.closeStoreDetail = function() {
  document.getElementById('sd-overlay')?.classList.remove('show');
  document.body.classList.remove('sheet-open');
};

window.navigateToStore = function() {
  if (!_sdStore) return;
  const { latitude, longitude, address, storeName, chainName, city } = _sdStore;
  navigateToStoreDirect(latitude, longitude, address || '', storeName || chainName || '', city || '');
};

window.searchStoreProducts = function() {
  if (!_sdStore) return;
  closeStoreDetail();
  setTab('price');
  const name = _sdStore.storeName || _sdStore.chainName || '';
  toast(`🔍 חיפוש מוצרים ב${name}`);
};

window.compareListAtStore = function() {
  closeStoreDetail();
  openBasketCompare(_sdStore);
};

// ══════════════════════════════════════════════════
// STAGE 3 — FULL BASKET COMPARISON
// ══════════════════════════════════════════════════
let _bcAbort = null;
let _bcFocusStore = null; // optional store to highlight

// PROD-AUTH-002 (D3): a groupId asks /api/basket-compare for the protected family
// manual-price layer, which requires the Bearer ID token of a verified member.
// Without a session, or on 401/403, the public comparison (no groupId) is used.
async function _basketCompareFetch(payload, signal) {
  const init = body => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), ...(signal ? { signal } : {}),
  });
  if (!payload.groupId) return fetch('/api/basket-compare', init(payload));
  const { groupId: _omit, ...publicPayload } = payload;
  // BC-23D: after a confirmed denial, do not request the family scope again (until a checkpoint).
  if (membershipState(auth, groupId) === 'denied') {
    const r = await fetch('/api/basket-compare', init(publicPayload));
    r._protectedIncomplete = true;
    return r;
  }
  const { response, protectedIncomplete, reason } = await fetchWithProtectedScope({
    fetchImpl: fetch, auth,
    protectedReq: { url: '/api/basket-compare', init: init(payload) },
    publicReq:    { url: '/api/basket-compare', init: init(publicPayload) },
  });
  // Mark a public-only fallback so the caller never presents it as complete.
  if (protectedIncomplete) response._protectedIncomplete = true;
  response._protectedReason = reason || null;
  response._familyRequested = true;
  return response;
}

/** BC-23D: membership evidence from a basket response (call AFTER the stale-session check). */
function _bcMembership(res, data) {
  if (!res) return;
  if (res._protectedReason === 'forbidden') _membershipRevoked({ skipBasket: true });
  else if (res._familyRequested && manualStatusVerifiesMembership(data)) noteMembershipVerified(auth, groupId);
}

/** PROD-AUTH-002: fold a client-side public-only fallback into the parsed body. */
function _bcMarkProtected(res, data) {
  if (res && res._protectedIncomplete && data && typeof data === 'object') data.protectedComplete = false;
  return data;
}

window.openBasketCompare = async function(focusStore = null) {
  _bcFocusStore = focusStore || null;
  const overlay = document.getElementById('bc-overlay');
  const body    = document.getElementById('bc-body');
  const sub     = document.getElementById('bc-sub');
  if (!overlay || !body) return;

  overlay.classList.add('show');
  document.body.classList.add('sheet-open');

  // Gather items with barcodes
  const listItems = Object.entries(items || {})
    .map(([id, v]) => ({ ...v, id }))
    .filter(i => {
      if (i.bought) return false;
      const bc = i.barcode || i.attached?.barcode;
      return bc && isValidBarcode(bc);
    });

  if (!listItems.length) {
    body.innerHTML = `<div style="text-align:center;padding:50px 20px">
      <div style="font-size:40px;margin-bottom:10px">🛒</div>
      <div style="font-size:14px;font-weight:700;margin-bottom:6px">אין מוצרים עם ברקוד ברשימה</div>
      <div style="font-size:12px;color:var(--muted)">הוסף ברקוד למוצרים כדי להשוות מחירים</div>
    </div>`;
    if (sub) sub.textContent = '';
    return;
  }

  const hasLoc  = _hasLoc();
  const payload = {
    items: listItems.map(i => ({
      barcode:  i.barcode || i.attached?.barcode,
      name:     i.name || '',
      quantity: i.qty || 1,
    })),
    ...(hasLoc ? { lat: _locLat(), lng: _locLng(), radiusKm: _nearbyRadius } : {}),
    includeApproximate: false,
    ...(groupId ? { groupId } : {}),
  };

  body.innerHTML = `<div class="bc-loading"><div class="spin"></div>
    <p>משווה את כל הרשימה...</p></div>`;
  if (sub) sub.textContent =
    `${listItems.length} מוצרים${hasLoc ? ` · עד ${_nearbyRadius} ק"מ` : ' · כל הארץ'}`;

  try {
    if (_bcAbort) _bcAbort.abort();
    const ctrl = new AbortController();
    _bcAbort   = ctrl;
    const scope = protectedCacheScope(auth, groupId);
    const res  = await _basketCompareFetch(payload, ctrl.signal);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = _bcMarkProtected(res, await res.json());
    if (protectedCacheScope(auth, groupId) !== scope) return;   // BC-23: stale session response
    _bcAbort = null;
    _bcMembership(res, data);                                    // BC-23D
    _renderBasketCompare(data, payload.items);
  } catch (e) {
    if (e.name === 'AbortError') return;
    body.innerHTML = `<div style="text-align:center;padding:40px 16px">
      <div style="font-size:36px;margin-bottom:10px">⚠️</div>
      <div style="font-size:14px;font-weight:700;margin-bottom:6px">לא ניתן לטעון נתונים</div>
      <div style="font-size:12px;color:var(--muted);margin-bottom:14px">${esc(e.message)}</div>
      <div class="bc-action-btns">
        <button class="bc-action-btn primary" onclick="openBasketCompare(_bcFocusStore)">🔄 נסה שוב</button>
      </div>
    </div>`;
  }
};

window.closeBasketCompare = function() {
  document.getElementById('bc-overlay')?.classList.remove('show');
  document.body.classList.remove('sheet-open');
  if (_bcAbort) { _bcAbort.abort(); _bcAbort = null; }
};

// Pagination state for basket compare
let _bcAllResults = [];
let _bcShownCount = 0;
let _bcUnlinked   = [];   // names of list items the comparison cannot include
// Items still to buy that have no product (barcode) yet: they have no price anywhere.
function _bcUnlinkedNames() {
  return Object.values(items || {}).filter(i => i && !i.bought && !isValidBarcode(i.barcode || i.attached?.barcode || '')).map(i => i.name || '');
}
const _BC_PAGE = 10;

// ── Per-branch navigation for basket compare (FS-CART-BRANCH-NAV-001) ────────
// Every hero/card registers ITS OWN branch's location under its own key; the button
// carries only that key. No location text is inlined into onclick — the previous
// inline JSON.stringify("…") strings closed the double-quoted onclick attribute early,
// leaving a truncated handler. Branches without reliable location get no button.
let _bcNavTargets = {};
function _bcNavButton(key, s, name, cls, label, style = '') {
  const t = branchNavTarget(s);
  if (!t) return '';
  _bcNavTargets[key] = { ...t, name: name || '' };
  return `<button class="${cls}"${style ? ` style="${style}"` : ''} onclick="_bcNav('${_jsq(key)}')">${label}</button>`;
}
window._bcNav = function(key) {
  const t = _bcNavTargets[key];
  if (!t) return;
  navigateToStoreDirect(t.lat, t.lng, t.address, t.name, t.city);
};

// FS-OPS-005-A: why a complete basket is not "verified". '' when every price is current.
function _bcPriceWarnings(s) {
  const n = (count, one, many) => count > 1 ? `${count} ${many}` : count === 1 ? one : '';
  return [n(s.staleItems, 'מחיר ישן אחד', 'מחירים ישנים'), n(s.unknownDateItems, 'מחיר אחד ללא מועד עדכון', 'מחירים ללא מועד עדכון'),
    n(s.userPriceItems, 'מחיר משפחתי אחד', 'מחירים משפחתיים')].filter(Boolean).join(' · ');
}
const _bcVerified = s => !(s.missingItems?.length) && !_bcPriceWarnings(s);

function _renderBasketCompare(data, requestItems) {
  const body = document.getElementById('bc-body');
  if (!body) return;
  _bcNavTargets = {};

  const results  = data.results || [];
  const full     = results.filter(s => !(s.missingItems?.length));
  const partial  = results.filter(s => (s.missingItems?.length || 0) > 0 && s.availableItems > 0);
  const verified = full.filter(_bcVerified);
  _bcUnlinked    = _bcUnlinkedNames();
  const left     = _bcUnlinked.length;
  const cheapest = left ? null : data.bestFullBasket;   // never an old price (API), never a part of the list
  const summary  = left ? null : data.summary;
  const hasLoc   = _hasLoc();
  _bcAllResults  = results;
  _bcShownCount  = 0;
  // PROD-AUTH-002: family manual prices were requested but not served.
  const protectedNote = (data.protectedComplete === false
    ? `<div class="pd-warn-banner bc-protected-incomplete">ℹ מחירים משפחתיים אינם זמינים כרגע — ההשוואה מבוססת על מחירים ציבוריים בלבד</div>` : '')
    + (left ? `<div class="pd-warn-banner">⚠ ${left === 1 ? 'מוצר אחד ברשימה לא נכלל' : `${left} מוצרים ברשימה לא נכללו`} בהשוואה: ${_bcUnlinked.slice(0, 5).map(esc).join(', ')}${left > 5 ? ' ועוד' : ''}. כדי לראות מה הסל הזול ביותר, לחץ "בחר מוצר" ליד כל אחד מהם ברשימה.</div>` : '');
  let html = protectedNote;

  if (!results.length) {
    body.innerHTML = protectedNote + `<div class="bc-no-full">
      <div class="bc-ns-icon">🔍</div>
      <p>לא מצאנו חנויות עם מחירים${hasLoc ? ' בטווח הזה' : ''}</p>
      <small>ייתכן שהמחירים טרם סונכרנו לאזור שלך</small>
      <div class="bc-action-btns" style="margin-top:10px">
        ${hasLoc ? `<button class="bc-action-btn primary" onclick="_bcIncreaseRadius()">🔭 הגדל רדיוס ל-${_nextRadius()} ק"מ</button>` : ''}
        <button class="bc-action-btn" onclick="_bcSearchAll()">🌍 השווה ללא סינון מיקום</button>
      </div>
    </div>`;
    return;
  }

  // Savings banner
  if (summary?.maxSavings > 0.05) {
    html += `<div class="bc-savings-banner">💰 תחסוך ₪${summary.maxSavings.toFixed(2)} אם תבחר בסופר הזול ביותר</div>`;
  }

  // Hero — cheapest full basket
  if (cheapest) {
    const nextTotal    = verified.length > 1 ? verified[1].total : null;
    const maxTotal     = verified.length > 1 ? verified[verified.length - 1].total : null;
    const savingVsNext = nextTotal != null ? (nextTotal - cheapest.total) : 0;
    const savingVsMax  = maxTotal  != null ? (maxTotal  - cheapest.total) : 0;
    const nameLine = [cheapest.chainName, cheapest.storeName !== cheapest.chainName ? cheapest.storeName : '']
      .filter(Boolean).join(' — ');
    html += `<div class="bc-hero">
      <div class="bc-hero-label">🏆 הכי זול בשבילך</div>
      <div class="bc-hero-name">${esc(nameLine)}</div>
      <div class="bc-hero-city">${esc(cheapest.city || '')}${cheapest.distanceKm != null ? ` · 📍 ${esc(cheapest.distanceKm)} ק"מ` : ''}</div>
      <div class="bc-hero-price">₪${cheapest.total.toFixed(2)}</div>
      ${savingVsNext > 0.05 ? `<div class="bc-hero-saving">חסכת ₪${savingVsNext.toFixed(2)} לעומת הסופר הבא</div>` : ''}
      ${savingVsMax  > 0.05 ? `<div class="bc-hero-note">אפשר לחסוך עד ₪${savingVsMax.toFixed(2)} לעומת הסופר היקר ביותר</div>` : ''}
      <div class="bc-hero-actions">
        ${_bcNavButton('hero', cheapest, nameLine, 'bc-hero-btn', '🗺 נווט')}
        <button class="bc-hero-btn ghost" onclick="_bcToggleBreakdown(0)">📋 פירוט</button>
      </div>
    </div>`;
  } else if (full.length && !left) {
    html += `<div class="bc-no-full bc-only-old">
      <div class="bc-ns-icon">⚠️</div>
      <p>אין כרגע סל מלא שכל המחירים בו עדכניים${hasLoc ? ' בטווח הזה' : ''}</p>
      <small>הסלים למטה כוללים מחירים ישנים או לא מאומתים, לכן לא סימנו את הזול ביותר</small>
      <div class="bc-action-btns" style="margin-top:8px">
        ${hasLoc ? `<button class="bc-action-btn primary" onclick="_bcIncreaseRadius()">🔭 הגדל רדיוס ל-${_nextRadius()} ק"מ</button>` : ''}
        <button class="bc-action-btn" onclick="_bcSearchAll()">🌍 השווה ללא סינון מיקום</button>
      </div>
    </div>`;
  } else if (!full.length && partial.length) {
    html += `<div class="bc-no-full">
      <div class="bc-ns-icon">⚠️</div>
      <p>לא מצאנו סופר אחד עם כל הרשימה${hasLoc ? ' בטווח הזה' : ''}</p>
      <small>הוצגות החנויות עם הכי הרבה מוצרים זמינים</small>
      <div class="bc-action-btns" style="margin-top:8px">
        ${hasLoc ? `<button class="bc-action-btn primary" onclick="_bcIncreaseRadius()">🔭 הגדל רדיוס ל-${_nextRadius()} ק"מ</button>` : ''}
        <button class="bc-action-btn" onclick="_bcSearchAll()">🌍 השווה ללא סינון מיקום</button>
        <button class="bc-action-btn" onclick="_bcSplitShopping()">✂️ פצל קנייה בין כמה סופרים</button>
      </div>
    </div>`;
  }

  // Full basket results with pagination
  if (full.length > 0) {
    const firstPage = Math.min(_BC_PAGE, full.length);
    if (full.length > 1) {
      html += `<div class="bc-section-header">
        <span class="bc-section-title">${left ? 'המוצרים שנכללו' : 'כל הרשימה'} — ${full.length} חנויות</span>
        <span class="bc-status-line" id="bc-status">מציג 1–${firstPage} מתוך ${full.length}</span>
      </div>`;
    }
    full.slice(0, firstPage).forEach((s, i) => {
      html += _bcRenderCard(s, i, cheapest?.total, i === 0 && !!cheapest);
    });
    _bcShownCount = firstPage;
    if (full.length > firstPage) {
      html += `<button class="bc-show-more-btn" id="bc-show-more" onclick="_bcShowMore()">הצג עוד חנויות · נותרו ${full.length - firstPage}</button>`;
    }
  }

  // Partial results
  if (partial.length > 0) {
    html += `<span class="bc-section-title">חסרים חלק מהמוצרים</span>`;
    partial.slice(0, 6).forEach((s, i) => {
      html += _bcRenderCard(s, full.length + i, cheapest?.total, false);
    });
  }

  // Diagnostics link
  html += `<div class="bc-diag-wrap"><button class="bc-diag-btn" onclick="_bcShowDiagnostics()">📊 נתוני כיסוי רשתות</button></div>`;

  body.innerHTML = html;
}

function _bcRenderCard(s, rank, bestTotal, isChampion) {
  const priceWarn   = _bcPriceWarnings(s);
  const verified    = !priceWarn && !(s.missingItems?.length) && !_bcUnlinked.length;
  // A difference is meaningful only between complete baskets whose prices are all current.
  const delta       = (bestTotal != null && !isChampion && verified) ? (s.total - bestTotal) : 0;
  const missingCnt  = s.missingItems?.length || 0;
  const missing3    = (s.missingItems || []).slice(0, 3).map(m => esc(m.name || m.barcode)).join('، ');
  const moreMissing = missingCnt > 3 ? ` ו-${missingCnt - 3} נוספים` : '';
  const nameParts   = [s.chainName, s.storeName && s.storeName !== s.chainName ? s.storeName : ''].filter(Boolean);

  // Medal display for top 3
  const medals      = ['🥇', '🥈', '🥉'];
  const rankInner   = rank < 3 && verified
    ? `<span style="font-size:14px;line-height:1">${medals[rank]}</span>`
    : `${rank + 1}`;

  // Address — skip generic placeholders
  const addrParts = [s.address, s.city].filter(v => v && v.trim() && !v.includes('לא זמינה') && !v.includes('unavailable'));
  const addrLine  = addrParts.join(', ');

  return `<div class="bc-rank-card${isChampion ? ' best' : ''}" id="bc-card-${rank}">
    <div class="bc-rank-top">
      <div class="bc-rank-num${isChampion ? ' best' : ''}">${rankInner}</div>
      <div class="bc-rank-name">${nameParts.length > 1
          ? esc(nameParts[0]) + '<br><span style="font-size:11px;font-weight:400;color:var(--muted)">' + esc(nameParts[1]) + '</span>'
          : esc(nameParts[0] || '')}</div>
      <div class="bc-rank-price${isChampion ? ' best' : ''}">₪${s.total.toFixed(2)}</div>
    </div>
    <div class="bc-rank-meta">
      ${addrLine ? `<span>📍 ${esc(addrLine)}</span>` : s.city ? `<span>${esc(s.city)}</span>` : ''}
      ${s.distanceKm != null ? `<span>🚗 ${esc(s.distanceKm)} ק"מ</span>` : ''}
      ${_bcNavButton('c' + rank, s, s.chainName || '', 'bc-expand-btn', '🗺 נווט לסניף', 'display:inline-block;padding:0')}
    </div>
    <div class="bc-rank-footer">
      <div class="bc-rank-items">
        <strong>${s.availableItems}</strong>/${s.totalItems + _bcUnlinked.length} מוצרים
        ${missingCnt > 0 ? `<span class="bc-rank-missing"> · חסרים ${missingCnt}: ${missing3}${moreMissing}</span>` : ''}
      </div>
      ${isChampion ? `<div class="bc-rank-delta cheaper">🏆 הכי זול</div>`
        : delta > 0.05 ? `<div class="bc-rank-delta pricier">+₪${delta.toFixed(2)}</div>` : ''}
    </div>
    ${priceWarn ? `<div class="bc-price-warn"><span class="old-price-badge">⚠ סל לא מאומת: ${priceWarn}</span></div>` : ''}
    <button class="bc-expand-btn" onclick="_bcToggleBreakdown(${rank})">📋 פירוט →</button>
    <div class="bc-breakdown" id="bc-breakdown-${rank}">
      ${(s.items || []).map(item => `<div class="bc-item-row">
        <span class="bc-item-name">${esc(item.name || item.barcode)}${item.freshness === 'user' ? ' <span class="old-price-badge">מחיר משפחתי</span>'
          : item.freshness ? ` ${oldPriceBadge({ price: item.unitPrice, source: item.source === 'proxy' ? 'official' : item.source, syncedAt: item.syncedAt })}` : ''}</span>
        <span class="bc-item-qty">×${item.quantity}</span>
        <span class="bc-item-price">₪${item.totalPrice.toFixed(2)}</span>
      </div>`).join('')}
      ${(s.missingItems || []).map(m => `<div class="bc-item-row">
        <span class="bc-item-name missing">✗ ${esc(m.name || m.barcode)}</span>
        <span class="bc-item-qty"></span>
        <span class="bc-item-price missing">לא זמין</span>
      </div>`).join('')}
    </div>
  </div>`;
}

window._bcToggleBreakdown = function(rank) {
  const el  = document.getElementById('bc-breakdown-' + rank);
  const btn = el?.previousElementSibling;
  if (!el) return;
  const showing = el.classList.toggle('show');
  if (btn) btn.textContent = showing ? '📋 הסתר פירוט ↑' : '📋 פירוט →';
};

window._bcIncreaseRadius = function() {
  setNearbyRadius(_nextRadius());
  openBasketCompare(_bcFocusStore);
};

window._bcSearchAll = async function() {
  const body = document.getElementById('bc-body');
  const sub  = document.getElementById('bc-sub');
  const listItems = Object.entries(items || {})
    .map(([id, v]) => ({ ...v, id }))
    .filter(i => !i.bought && (i.barcode || i.attached?.barcode) && isValidBarcode(i.barcode || i.attached?.barcode));
  const payload = {
    items: listItems.map(i => ({
      barcode: i.barcode || i.attached?.barcode, name: i.name || '', quantity: i.qty || 1,
    })),
    ...(groupId ? { groupId } : {}),
  };
  if (body) body.innerHTML = `<div class="bc-loading"><div class="spin"></div><p>משווה בכל הארץ...</p></div>`;
  if (sub)  sub.textContent = 'ללא סינון מיקום';
  try {
    const scope = protectedCacheScope(auth, groupId);
    const res  = await _basketCompareFetch(payload);
    const data = _bcMarkProtected(res, await res.json());
    if (protectedCacheScope(auth, groupId) !== scope) return;   // BC-23: stale session response
    _bcMembership(res, data);                                    // BC-23D
    _renderBasketCompare(data, payload.items);
  } catch (e) {
    if (body) body.innerHTML = `<div style="text-align:center;padding:30px">
      <div style="font-size:13px;font-weight:700">⚠️ שגיאה בטעינת הנתונים</div></div>`;
  }
};

window._bcSplitShopping = function() {
  toast('🚧 פיצול קנייה — בקרוב!');
};

window._bcShowMore = function() {
  const full         = _bcAllResults.filter(s => !(s.missingItems?.length));
  const cheapestTotal = _bcUnlinked.length ? null : full.find(_bcVerified)?.total ?? null;
  const nextBatch    = full.slice(_bcShownCount, _bcShownCount + _BC_PAGE);
  const prevShown    = _bcShownCount;

  const btn      = document.getElementById('bc-show-more');
  const statusEl = document.getElementById('bc-status');
  const body     = document.getElementById('bc-body');
  const diagWrap = body?.querySelector('.bc-diag-wrap');
  if (btn) btn.remove();

  nextBatch.forEach((s, i) => {
    const tmp = document.createElement('div');
    tmp.innerHTML = _bcRenderCard(s, prevShown + i, cheapestTotal, false);
    if (diagWrap) body.insertBefore(tmp.firstElementChild, diagWrap);
    else body.appendChild(tmp.firstElementChild);
  });

  _bcShownCount += nextBatch.length;
  if (statusEl) statusEl.textContent = `מציג 1–${_bcShownCount} מתוך ${full.length}`;

  if (_bcShownCount < full.length) {
    const newBtn = document.createElement('button');
    newBtn.className = 'bc-show-more-btn';
    newBtn.id = 'bc-show-more';
    newBtn.onclick = _bcShowMore;
    newBtn.textContent = `הצג עוד חנויות · נותרו ${full.length - _bcShownCount}`;
    if (diagWrap) body.insertBefore(newBtn, diagWrap);
    else body.appendChild(newBtn);
  }
};

let _bcDiagSavedHTML = '';

window._bcShowDiagnostics = async function() {
  const body = document.getElementById('bc-body');
  if (!body) return;
  _bcDiagSavedHTML = body.innerHTML;
  body.innerHTML = `<div class="bc-loading"><div class="spin"></div><p>טוען נתוני כיסוי...</p></div>`;
  try {
    const res  = await fetch('/api/coverage');
    const data = await res.json();
    const chainRows = (data.chains || []).map(c => {
      const icon   = c.errors > 0 ? '⚠️' : '✅';
      const items  = c.itemsProcessed  != null ? `${c.itemsProcessed.toLocaleString()} מוצרים` : '';
      const stores = c.storesProcessed != null ? `${c.storesProcessed} חנויות` : '';
      return `<div class="bc-diag-row">
        <span>${icon} ${esc(c.name || c.id)}</span>
        <span class="bc-diag-meta">${[stores, items].filter(Boolean).join(' · ')}</span>
      </div>`;
    }).join('');
    body.innerHTML = `<div class="bc-diag-panel">
      <div class="bc-diag-header">
        <strong>📊 כיסוי רשתות</strong>
        <button class="bc-close-diag" onclick="_bcCloseDiagnostics()">✕ סגור</button>
      </div>
      ${data.lastSync ? `<div class="bc-diag-sync">עדכון אחרון: ${esc(data.lastSync)}</div>` : ''}
      ${data.totalProducts ? `<div class="bc-diag-sync">סה"כ מוצרים: ${data.totalProducts.toLocaleString()}</div>` : ''}
      <div class="bc-diag-chains">${chainRows || '<div style="color:var(--muted);padding:10px">אין נתוני רשת</div>'}</div>
    </div>`;
  } catch (e) {
    body.innerHTML = `<div style="text-align:center;padding:30px">
      <div style="font-size:13px;font-weight:700">⚠️ לא ניתן לטעון נתוני כיסוי</div>
      <button class="bc-action-btn" style="margin-top:12px;width:auto;padding:8px 20px" onclick="_bcCloseDiagnostics()">חזור</button>
    </div>`;
  }
};

window._bcCloseDiagnostics = function() {
  const body = document.getElementById('bc-body');
  if (body && _bcDiagSavedHTML) body.innerHTML = _bcDiagSavedHTML;
};

// Navigate directly using coordinates from basket compare results
// Asks which app to use (Google Maps / Waze); both receive the same destination
// from navDestination() (js/store-ui.js): trusted coords, else address + city.
window.navigateToStoreDirect = function(lat, lng, address, name, city) {
  const dest = navDestination({ lat, lng, address, city, name });
  if (!dest) { toast('אין כתובת לניווט'); return; }
  _openNavChooser(dest);
};

function _closeNavChooser() {
  document.getElementById('nav-chooser')?.remove();
}

function _openNavChooser(dest) {
  _closeNavChooser();
  const el = document.createElement('div');
  el.id = 'nav-chooser';
  el.className = 'nav-chooser';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'בחר אפליקציית ניווט');
  el.innerHTML = `<div class="nav-chooser-sheet">
      <div class="nav-chooser-title">נווט באמצעות</div>
      <div class="nav-tiles">
        <button class="nav-chooser-btn nav-tile" data-nav="google">${NAV_ICON_GOOGLE}<span>Google Maps</span></button>
        <button class="nav-chooser-btn nav-tile" data-nav="waze">${NAV_ICON_WAZE}<span>Waze</span></button>
      </div>
      <button class="nav-chooser-btn cancel" data-nav="cancel">ביטול</button>
    </div>`;
  el.addEventListener('click', e => {
    const t = e.target.closest('[data-nav]');
    if (!t && e.target !== el) return;
    const which = t ? t.dataset.nav : 'cancel';
    if (which === 'google') window.open(googleMapsUrl(dest), '_blank');
    else if (which === 'waze') window.open(wazeUrl(dest), '_blank');
    _closeNavChooser();
  });
  document.body.appendChild(el);
}


// ══ THEME SYSTEM ══════════════════════════════════════════════════════════════
const _THEMES = {
  light: {
    '--bg':'#f3f7f3','--surface':'#ffffff','--card':'#eaf2ea','--card2':'#ddeedd',
    '--accent':'#16a34a','--accent-dim':'rgba(22,163,74,.12)',
    '--green':'#16a34a','--green-dim':'rgba(22,163,74,.10)',
    '--red':'#dc2626','--text':'#111827','--muted':'#6b7280','--border':'#d8e8d8',
    '--blue':'#2563eb','--blue-dim':'rgba(37,99,235,.12)',
    '--grad-tint':'rgba(22,163,74,.07)','--grad-tint2':'rgba(22,163,74,.08)',
    '--shadow-accent':'rgba(22,163,74,.35)','--shadow-accent-h':'rgba(22,163,74,.45)',
  },
  dark: {
    '--bg':'#0d1117','--surface':'#161b22','--card':'#1f2937','--card2':'#273040',
    '--accent':'#f0b429','--accent-dim':'rgba(240,180,41,.15)',
    '--green':'#34d399','--green-dim':'rgba(52,211,153,.12)',
    '--red':'#f87171','--text':'#e6edf3','--muted':'#7d8590','--border':'#30363d',
    '--blue':'#60a5fa','--blue-dim':'rgba(96,165,250,.12)',
    '--grad-tint':'rgba(240,180,41,.07)','--grad-tint2':'rgba(240,180,41,.08)',
    '--shadow-accent':'rgba(240,180,41,.4)','--shadow-accent-h':'rgba(240,180,41,.5)',
  }
};

window._currentTheme = 'light';

window.applyTheme = function(theme) {
  if (!_THEMES[theme]) return;
  window._currentTheme = theme;
  const root = document.documentElement;
  const vars = _THEMES[theme];
  for (const [k,v] of Object.entries(vars)) root.style.setProperty(k, v);
  localStorage.setItem('theme', theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'dark' ? '#0d1117' : '#16a34a';
  // Update any visible seg buttons
  document.querySelectorAll('.theme-seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.theme === theme);
  });
};

// Apply saved theme immediately (before paint)
(function() {
  const saved = localStorage.getItem('theme') || 'light';
  applyTheme(saved);
})();
// ══════════════════════════════════════════════════════════════════════════════

// ═══ TEXT IMPORT (WhatsApp / SMS) ═══
// V1 scope: line-based parser only. Each line = one item.
// Multi-item lines are treated as a single item name.
// Bulk-bought triggers one notification per item (same as manual toggle — by design).
// Bulk-duplicate qty race under rapid import (same as rapid manual adds — V2 item).

let _importParsed = [];

// Extract quantity from start or end: "3 קפה" / "קפה 3" / "קפה x3" → { qty: 3, rest: "קפה" }
function _extractLeadingQty(s) {
  let m;
  // Leading: "3 " or "3x "
  m = s.match(/^(\d+)\s*x?\s+/i);
  if (m && +m[1] >= 1 && +m[1] <= 999) return { qty: +m[1], rest: s.slice(m[0].length).trim() };
  // Trailing: " 3" or " x3"
  m = s.match(/\s+x?(\d+)$/i);
  if (m && +m[1] >= 1 && +m[1] <= 999) return { qty: +m[1], rest: s.slice(0, -m[0].length).trim() };
  return { qty: 1, rest: s };
}

function _parseImportLines(raw) {
  const CHECKBOX_RE  = /^[✅☑✔]\s*/u;
  const NOISE_RE     = /^[-–—•*#\s]*$/u;
  const BULLET_RE    = /^[*\-–—•]\s+/u;
  const NL_REMOVE_RE = /^(מחק|תמחק|תוריד|להוריד|הסר|לא צריך|אין צורך ב|בלי)\s+/u;
  const NL_BOUGHT_RE = /^(קניתי|כבר קניתי|סיימתי לקנות|כבר יש|נקנה|כבר קנינו)\s+/u;
  const NL_ADD_RE    = /^(לקנות|צריך|תוסיף|להוסיף|קנה|קני|נצטרך|צריכים|תקני|תקנה)\s+/u;
  const result = [];

  // Split a cleaned name on commas → multiple items (e.g. "חמוצים, תירס, תירס גמדי")
  function pushItems(name, action, qty) {
    const parts = name.split(',').map(p => p.trim()).filter(Boolean);
    if (parts.length > 1) {
      // qty applies to first part only when commas split a multi-item line
      parts.forEach((p, i) => result.push({ name: p, action, qty: i === 0 ? qty : 1 }));
    } else {
      result.push({ name, action, qty });
    }
  }

  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t || NOISE_RE.test(t)) continue;
    if (CHECKBOX_RE.test(t)) {
      const n = t.replace(CHECKBOX_RE, '').trim();
      if (n) result.push({ name: n, action: 'bought', qty: 1 });
    } else if (NL_REMOVE_RE.test(t)) {
      const n = t.replace(NL_REMOVE_RE, '').trim();
      if (n) result.push({ name: n, action: 'remove', qty: 1 });
    } else if (NL_BOUGHT_RE.test(t)) {
      const n = t.replace(NL_BOUGHT_RE, '').trim();
      if (n) result.push({ name: n, action: 'bought', qty: 1 });
    } else if (NL_ADD_RE.test(t)) {
      const raw2 = t.replace(NL_ADD_RE, '').trim();
      const { qty, rest } = _extractLeadingQty(raw2);
      if (rest) pushItems(rest, 'add', qty);
    } else {
      const raw2 = t.replace(BULLET_RE, '').trim();
      const { qty, rest } = _extractLeadingQty(raw2);
      if (rest) pushItems(rest, 'add', qty);
    }
  }
  return result;
}

window.openImportModal = function() {
  const el = document.getElementById('import-overlay');
  if (el) el.style.display = 'flex';
  _importShowTextarea();
  const ta = document.getElementById('import-textarea');
  if (ta) { ta.value = ''; setTimeout(() => ta.focus(), 50); }
};

window.closeImportModal = function() {
  const el = document.getElementById('import-overlay');
  if (el) el.style.display = 'none';
  _importParsed = [];
};

function _importShowTextarea() {
  const tv = document.getElementById('import-textarea-view');
  const pv = document.getElementById('import-preview-view');
  if (tv) tv.style.display = 'flex';
  if (pv) pv.style.display = 'none';
}

function _importShowPreview(parsed) {
  const tv = document.getElementById('import-textarea-view');
  const pv = document.getElementById('import-preview-view');
  if (tv) tv.style.display = 'none';
  if (!pv) return;
  pv.style.display = 'flex';
  const ICON = { add: '➕', bought: '✅', remove: '🗑' };
  const html = parsed.map(({ name, action, qty }) => {
    const norm = normalizeName(name);
    const missing = action === 'remove' &&
      !Object.values(items).some(i => normalizeName(i.name) === norm);
    const qtyLabel = (action === 'add' && qty > 1) ? `<span class="import-preview-qty">×${qty}</span>` : '';
    return '<div class="import-preview-row' + (missing ? ' import-preview-missing' : '') + '">' +
      '<span class="import-preview-icon">' + ICON[action] + '</span>' +
      '<span class="import-preview-name">' + esc(name) + '</span>' +
      qtyLabel +
      (missing ? '<span class="import-preview-note">לא ברשימה</span>' : '') +
      '</div>';
  }).join('');
  document.getElementById('import-preview-list').innerHTML =
    html || '<div style="color:var(--muted);text-align:center;padding:16px">לא נמצאו פריטים</div>';
  _importParsed = parsed;
}

window.runImport = function() {
  const raw = document.getElementById('import-textarea')?.value || '';
  const parsed = _parseImportLines(raw);
  if (!parsed.length) { toast('⚠️ לא נמצאו פריטים לייבוא'); return; }
  _importShowPreview(parsed);
};

window.backToImportEdit = function() { _importShowTextarea(); };

window.executeImport = async function() {
  if (!_importParsed.length) return;
  const m = myProfile || {};
  let added = 0, bought = 0, removed = 0;

  for (const { name, action, qty: itemQty } of _importParsed) {
    const qty = itemQty || 1;

    if (action === 'bought') {
      const existing = findExistingListItem(name, null);
      if (existing) {
        await toggleBought(existing.id);
      } else {
        const newRef = push(ref(db, `groups/${groupId}/items`));
        await set(newRef, {
          name, qty: 1, bought: false, fav: false, barcode: null,
          addedByUserId: myId, addedByDisplayName: myName,
          addedByAvatarType:  m.avatarType  || 'emoji',
          addedByAvatarValue: m.avatarValue || '👤',
          addedByAvatarEmoji: m.avatarEmoji || null,
          addedAt: Date.now(), ts: Date.now(),
        });
        logActivity('item_added', newRef.key, name);
        await toggleBought(newRef.key);
      }
      bought++;

    } else if (action === 'remove') {
      const norm = normalizeName(name);
      const id = Object.keys(items).find(k => normalizeName(items[k].name) === norm);
      if (id) {
        const item = items[id];
        try {
          await remove(ref(db, `groups/${groupId}/items/${id}`));
          if (item.addedByUserId && item.addedByUserId !== myId) {
            const targets = {};
            targets[item.addedByUserId] = true;
            await createNotification({
              type: 'item_deleted', itemId: id, itemName: item.name, targetUsersObj: targets,
            });
          }
          logActivity('item_removed', id, name);
          removed++;
        } catch(e) {
          console.error('[import] delete failed:', e.message);
        }
      }

    } else {
      const existing = findExistingListItem(name, null);
      if (existing) {
        await update(ref(db, `groups/${groupId}/items/${existing.id}`), { qty: (existing.qty || 1) + qty });
      } else {
        const newRef = push(ref(db, `groups/${groupId}/items`));
        set(newRef, {
          name, qty, bought: false, fav: false, barcode: null,
          addedByUserId: myId, addedByDisplayName: myName,
          addedByAvatarType:  m.avatarType  || 'emoji',
          addedByAvatarValue: m.avatarValue || '👤',
          addedByAvatarEmoji: m.avatarEmoji || null,
          addedAt: Date.now(), ts: Date.now(),
        });
        logActivity('item_added', newRef.key, name);
      }
      added++;
    }
  }

  closeImportModal();
  const parts = [];
  if (added)   parts.push('➕ ' + added);
  if (bought)  parts.push('✅ ' + bought);
  if (removed) parts.push('🗑 ' + removed);
  toast(parts.length ? '📋 יובאו: ' + parts.join(' · ') : '⚠️ לא בוצעו פעולות');
};

// ── Agent token management ────────────────────────────────────────────────────
let _agentTokenData = null;
// Always hand out the permanent address in Production: other Vercel addresses of the same
// project are not stable and may require a Vercel login.
const AGENT_PUBLIC_ENDPOINT = 'https://family-shopping-one.vercel.app/api/agent';

window.loadAgentToken = async function() {
  const uid = auth.currentUser?.uid;
  const statusEl = document.getElementById('agent-token-status');
  if (!uid || !statusEl) return;
  statusEl.textContent = 'טוען…';
  try {
    const snap = await get(ref(db, `userAgentTokens/${uid}`));
    _agentTokenData = snap.exists() ? snap.val() : null;
  } catch(_) { _agentTokenData = null; }
  _renderAgentTokenUI();
};

function _renderAgentTokenUI() {
  const statusEl  = document.getElementById('agent-token-status');
  const copyBtns  = ['agent-copy-key-btn', 'agent-copy-url-btn', 'agent-copy-btn'].map(id => document.getElementById(id)).filter(Boolean);
  const revokeBtn = document.getElementById('agent-revoke-btn');
  const btnLbl    = document.getElementById('agent-btn-lbl');
  if (!statusEl) return;
  if (_agentTokenData?.token) {
    const t = _agentTokenData.token;
    statusEl.textContent = 'מפתח נוצר: ' + t.slice(0,8) + '…' + t.slice(-4);
    statusEl.style.color = 'var(--accent, #2a7)';
    copyBtns.forEach(b => { b.style.display = ''; });
    if (revokeBtn) revokeBtn.style.display = '';
    if (btnLbl)    btnLbl.textContent      = 'חדש מפתח';
  } else {
    statusEl.textContent = 'עדיין לא נוצר מפתח';
    statusEl.style.color = 'var(--muted)';
    copyBtns.forEach(b => { b.style.display = 'none'; });
    if (revokeBtn) revokeBtn.style.display = 'none';
    if (btnLbl)    btnLbl.textContent      = 'צור מפתח חיבור';
  }
}

window.generateAgentToken = async function() {
  const uid = auth.currentUser?.uid;
  if (!uid) return toast('יש להתחבר קודם');
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map(b => b.toString(16).padStart(2,'0')).join('');
  const updates = {};
  updates[`userAgentTokens/${uid}`]  = { token, createdAt: Date.now() };
  updates[`agentTokens/${token}`]    = { uid };
  if (_agentTokenData?.token)
    updates[`agentTokens/${_agentTokenData.token}`] = null;
  try {
    await update(ref(db), updates);
    _agentTokenData = { token, createdAt: Date.now() };
    _renderAgentTokenUI();
    toast('✅ מפתח נוצר — העתק אותו לסוכן');
  } catch(e) { toast('❌ שגיאה: ' + e.message); }
};

window.revokeAgentToken = async function() {
  const uid = auth.currentUser?.uid;
  if (!uid || !_agentTokenData?.token) return;
  if (!await appConfirm({ title: 'לבטל את המפתח?', body: 'הסוכן לא יוכל עוד לגשת לרשימות.', confirmLabel: 'בטל מפתח', cancelLabel: 'חזרה' })) return;
  if (!_agentTokenData?.token) return;
  const updates = {};
  updates[`userAgentTokens/${uid}`]              = null;
  updates[`agentTokens/${_agentTokenData.token}`] = null;
  try {
    await update(ref(db), updates);
    _agentTokenData = null;
    _renderAgentTokenUI();
    toast('🗑️ מפתח בוטל');
  } catch(e) { toast('❌ שגיאה: ' + e.message); }
};

const _agentEndpoint = () => FB_ENV.env === 'production' ? AGENT_PUBLIC_ENDPOINT : window.location.origin + '/api/agent';
async function _agentCopy(text, doneMsg) {
  try { await navigator.clipboard.writeText(text); toast(doneMsg); }
  catch(_) { toast('❌ לא הצלחנו להעתיק — נסה ידנית'); }
}
// FS-AGENT-UX-001: each value alone, exactly as an agent's form expects it. The key is not changed.
window.copyAgentKey = () => _agentTokenData?.token && _agentCopy(_agentTokenData.token, '📋 המפתח הועתק');
window.copyAgentUrl = () => _agentCopy(_agentEndpoint(), '📋 הכתובת הועתקה');

window.copyAgentSetup = async function() {
  if (!_agentTokenData?.token) return;
  const text = [
    'Endpoint: ' + _agentEndpoint(),
    'Group ID: ' + (groupId || ''),
    'API Key:  ' + _agentTokenData.token,
    '',
    // Same text as docs/AGENT_API.md
    'Every request: header "Authorization: Bearer <API Key>". Send and receive JSON.',
    'List items:    GET ?groupId=<Group ID>',
    'Add item:      POST {"groupId","name","qty"}',
    'Mark item:     PATCH {"groupId","itemId","bought":true or false}',
    'Delete item:   DELETE {"groupId","itemId"}. Without a body: DELETE ?groupId=...&itemId=...',
    'Before marking or deleting, list the items and use the exact id.',
    'If more than one item matches the name, ask me which one. Never guess.',
    'Delete one item at a time, and only when I ask. 404 on delete means it is already gone.',
  ].join('\n');
  await _agentCopy(text, '📋 פרטי החיבור הועתקו');
};
