// js/offline-queue.js — price edits made without a connection (R1 / BLK-3, 3.2.11).
//
// Every entry belongs to the identity that created it: { id, uid, groupId, kind, barcode, key, data, at }.
// The database path is rebuilt from those fields at sending time and never taken from storage.
//   * sent only while the same uid is signed in; never under another identity;
//   * each entry is removed on its own, only after the server accepted it;
//   * an entry the server refuses is set aside and does not block the others;
//   * no connection: stop and keep everything;
//   * entries that belong to someone else, or were refused, are deleted after 30 days.
export const QUEUE_KEY = 'priceEditQueue_v2';
export const LEGACY_QUEUE_KEY = 'priceEditQueue_v1';
export const HOLD_MS = 30 * 24 * 3600 * 1000;
const SEND_TIMEOUT_MS = 15_000;

const seg = s => typeof s === 'string' && s.length > 0 && s.length <= 200 && !/[.#$/[\]\u0000-\u001f\u007f]/.test(s);
const newId = () => { const a = new Uint32Array(3); globalThis.crypto.getRandomValues(a); return [...a].map(n => n.toString(36)).join(''); };

/** The only place that turns an entry into a path. null = the entry is not valid. */
export function entryPath(e) {
  if (!e || !seg(e.uid) || !/^\d{6,14}$/.test(e.barcode || '') || !seg(e.key) || !e.data || typeof e.data !== 'object') return null;
  if (e.kind === 'personal') return `userPriceOverrides/${e.uid}/${e.barcode}/${e.key}`;
  if (e.kind === 'family' && /^\d{6}$/.test(e.groupId || '') && e.data.submittedByUserId === e.uid) return `manualPrices/${e.groupId}/${e.barcode}/${e.key}`;
  return null;
}

/** Entry written by 3.2.10 or earlier. The owner is known from the path or from the price itself. */
export function fromLegacy(old, now = Date.now()) {
  const p = String(old?.path || '').split('/'), at = Date.parse(old?.queuedAt) || now, base = { id: newId(), at, data: old?.data, barcode: p[2], key: p.slice(3).join('/') };
  if (p[0] === 'userPriceOverrides') return { ...base, kind: 'personal', uid: p[1] || null, groupId: null };
  if (p[0] === 'manualPrices') return { ...base, kind: 'family', uid: old?.data?.submittedByUserId || null, groupId: p[1] };
  return { ...base, kind: 'unknown', uid: null, groupId: null };
}

/**
 * @param storage   localStorage-like
 * @param write     (path, data) => Promise; rejects when the server refuses
 * @param read      (path) => Promise<value|null>
 * @param currentUid () => uid of the signed-in user, or ''
 * @param isDenied  (error) => true when the server refused (not a connection problem)
 * @param lock      (fn) => Promise; one sender at a time across tabs
 */
export function createOfflineQueue({ storage, write, read, currentUid, isDenied, lock, now = () => Date.now(), timeoutMs = SEND_TIMEOUT_MS }) {
  const load = () => {
    try { const v = JSON.parse(storage.getItem(QUEUE_KEY) || '[]'); return Array.isArray(v) ? v.filter(e => e && typeof e === 'object') : []; } catch (_) { return []; }
  };
  const save = q => { if (q.length) storage.setItem(QUEUE_KEY, JSON.stringify(q)); else storage.removeItem(QUEUE_KEY); };
  const change = fn => { const q = load(); save(fn(q)); };   // always on the current content: entries added meanwhile survive

  function migrate() {
    const raw = storage.getItem(LEGACY_QUEUE_KEY);
    if (raw === null) return 0;
    let old; try { old = JSON.parse(raw); } catch (_) { old = []; }
    const list = (Array.isArray(old) ? old : []).map(e => fromLegacy(e, now()));
    if (list.length) change(q => [...q, ...list]);           // saved first, removed second: nothing is lost in between
    storage.removeItem(LEGACY_QUEUE_KEY);
    return list.length;
  }

  function add(entry) {
    const e = { ...entry, id: newId(), at: now() };
    if (!entryPath(e)) return false;
    try { change(q => [...q, e]); return true; } catch (_) { return false; }   // storage full: the caller tells the user
  }

  const timed = p => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error('timeout')), timeoutMs); })]).finally(() => clearTimeout(t)); };

  async function sendAll() {
    const r = { sent: 0, superseded: 0, refused: 0, foreign: 0, waiting: 0 };
    migrate();
    change(q => q.filter(e => now() - (e.at || 0) < HOLD_MS || (!e.held && e.uid === currentUid())));
    const uid = currentUid();
    for (const { id } of load()) {
      const e = load().find(x => x.id === id);
      if (!e || e.held) continue;
      if (!uid || currentUid() !== uid) break;               // signed out or changed while sending
      if (e.uid !== uid) { r.foreign++; continue; }
      const path = entryPath(e);
      const hold = why => { change(q => q.map(x => x.id === id ? { ...x, held: why } : x)); r.refused++; };
      if (!path) { hold('invalid'); continue; }
      try {
        if (e.kind === 'personal') {
          const cur = await timed(read(path));
          if (cur && Date.parse(cur.updatedAt) > Date.parse(e.data.updatedAt)) { change(q => q.filter(x => x.id !== id)); r.superseded++; continue; }
          if (currentUid() !== uid) break;
        }
        await timed(write(path, e.data));
        change(q => q.filter(x => x.id !== id)); r.sent++;
      } catch (err) {
        if (isDenied(err)) { hold('refused'); continue; }
        break;
      }
    }
    r.waiting = load().filter(e => !e.held && e.uid === uid).length;
    return r;
  }

  let running = null;
  return {
    add, migrate, entries: load,
    flush: () => running || (running = Promise.resolve((lock || (f => f()))(sendAll)).finally(() => { running = null; })),
    /** Revoked device: the local copy is removed, nothing is sent. */
    clear() { storage.removeItem(QUEUE_KEY); storage.removeItem(LEGACY_QUEUE_KEY); },
  };
}
