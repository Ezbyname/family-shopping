// tests/offline-queue.test.mjs — R1 / BLK-3 (QA-O1..O10): offline price edits never cross identities and are never lost.
import { readFileSync } from 'node:fs';
import { createOfflineQueue, entryPath, fromLegacy, QUEUE_KEY, LEGACY_QUEUE_KEY, HOLD_MS } from '../js/offline-queue.js';
let pass = 0, fail = 0;
const ck = (id, got, want = true) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; if (!ok) console.log(`  ❌ ${id}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); };
const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); }, m }; };
const T = '2026-12-27T10:00:00.000Z', G = '123456', BC = '7290000066614';
const personal = (uid, key = 'c_0', at = T) => ({ kind: 'personal', uid, groupId: null, barcode: BC, key, data: { overridePrice: 1, updatedAt: at } });
const family = (uid, key = 'm_1', g = G) => ({ kind: 'family', uid, groupId: g, barcode: BC, key, data: { price: 1, submittedByUserId: uid } });
const denied = () => Object.assign(new Error('PERMISSION_DENIED: x'), {});
function world(o = {}) {
  const w = { uid: o.uid ?? 'A', db: new Map(), refuse: new Set(), offline: false, writes: [], storage: o.storage || mem() , onWrite: null };
  w.q = createOfflineQueue({ storage: w.storage, timeoutMs: 60, now: o.now, currentUid: () => w.uid, isDenied: e => /PERMISSION_DENIED/.test(e.message),
    read: async p => { if (w.offline) return new Promise(() => {}); return w.db.get(p) ?? null; },
    write: async (p, d) => { if (w.offline) return new Promise(() => {}); if (w.onWrite) await w.onWrite(p); if (w.refuse.has(p)) throw denied(); w.writes.push([w.uid, p]); w.db.set(p, d); } });
  return w;
}

{ const w = world(); w.q.add(personal('A')); w.q.add(family('A')); w.uid = 'B'; const r = await w.q.flush();
  ck('O1 nothing of A is sent by B', w.writes, []); ck('O1 reported as foreign', r.foreign, 2); ck('O1 kept', w.q.entries().length, 2);
  w.uid = 'A'; ck('O9 the same user later sends both', (await w.q.flush()).sent, 2); ck('O9 queue empty', w.storage.getItem(QUEUE_KEY), null); }
{ const w = world(); w.q.add(family('A')); w.uid = 'B'; w.q.add(family('B', 'm_2')); await w.q.flush();
  ck('O2 same family: only the entry of B is sent', w.writes, [['B', `manualPrices/${G}/${BC}/m_2`]]); }
{ const w = world(); ck('O1 an entry cannot name another submitter', w.q.add({ ...family('A'), data: { price: 1, submittedByUserId: 'B' } }), false); }
{ const old = [{ path: `userPriceOverrides/A/${BC}/c_0`, data: { overridePrice: 3, updatedAt: T }, queuedAt: T }, { path: `manualPrices/${G}/${BC}/m_9`, data: { price: 3, submittedByUserId: 'A' }, queuedAt: T },
    { path: `manualPrices/${G}/${BC}/m_8`, data: { price: 3 }, queuedAt: T }, { path: 'groups/123456/info', data: { name: 'x' }, queuedAt: T }];
  const w = world({ storage: mem({ [LEGACY_QUEUE_KEY]: JSON.stringify(old) }), now: () => Date.parse(T) + 1000 }); w.uid = 'B'; await w.q.flush();
  ck('O3 old entries never sent by another user', w.writes, []); ck('O3 old list converted without loss', [w.q.entries().length, w.storage.getItem(LEGACY_QUEUE_KEY)], [4, null]);
  w.uid = 'A'; await w.q.flush(); ck('O3 owner sends the two that are his', w.writes.map(x => x[1]).sort(), [`manualPrices/${G}/${BC}/m_9`, `userPriceOverrides/A/${BC}/c_0`]); ck('O3 unknown owner stays unsent', w.q.entries().length, 2); }
{ const w = world({ storage: mem({ [LEGACY_QUEUE_KEY]: '{broken' }) }); ck('O3 damaged old list', (await w.q.flush()).sent, 0); const v = world({ storage: mem({ [QUEUE_KEY]: '{broken' }) }); ck('damaged new list', v.q.add(family('A')), true); }
{ const w = world(); w.q.add(family('A', 'm_1')); w.q.add(family('A', 'm_2')); w.refuse.add(`manualPrices/${G}/${BC}/m_1`); const r = await w.q.flush();
  ck('O4 a refused entry does not stop the next', [r.sent, r.refused], [1, 1]); ck('O4 set aside, not lost', w.q.entries().map(e => e.held), ['refused']); w.refuse.clear(); await w.q.flush(); ck('O4 not retried by itself', w.writes.length, 1); }
{ const w = world(); w.q.add(family('A', 'm_1')); let once = true; w.onWrite = async () => { if (once) { once = false; w.q.add(family('A', 'm_2')); } }; const r = await w.q.flush();
  ck('O5 a price added while sending is kept', [r.waiting, w.q.entries().map(e => e.key)], [1, ['m_2']]); await w.q.flush(); ck('O5 and sent next time', w.writes.length, 2); }
{ const w = world(); w.q.add(family('A', 'm_1')); const [a, b] = await Promise.all([w.q.flush(), w.q.flush()]); ck('O6 two calls send once', [w.writes.length, a === b], [1, true]); }
{ // two tabs share the storage and a lock
  const s = mem(); let chain = Promise.resolve(); const lock = f => (chain = chain.then(f, f)); const writes = [];
  const tab = () => createOfflineQueue({ storage: s, lock, currentUid: () => 'A', isDenied: () => false, read: async () => null, write: async p => { await new Promise(r => setTimeout(r, 5)); writes.push(p); } });
  const a = tab(), b = tab(); a.add(family('A', 'm_1')); a.add(family('A', 'm_2')); await Promise.all([a.flush(), b.flush()]); ck('O6 two tabs send each price once', writes.length, 2); }
{ const w = world(); w.q.add(personal('A')); w.db.set(`userPriceOverrides/A/${BC}/c_0`, { overridePrice: 9, updatedAt: '2026-12-27T11:00:00.000Z' }); const r = await w.q.flush();
  ck('O7 a newer price on the server is kept', [w.db.get(`userPriceOverrides/A/${BC}/c_0`).overridePrice, r.superseded, w.q.entries().length], [9, 1, 0]); }
{ const w = world(); w.q.add(personal('A')); w.db.set(`userPriceOverrides/A/${BC}/c_0`, { overridePrice: 9, updatedAt: '2026-12-26T11:00:00.000Z' }); await w.q.flush(); ck('O7 an older one is replaced', w.db.get(`userPriceOverrides/A/${BC}/c_0`).overridePrice, 1); }
{ const w = world(); w.q.add(family('A')); w.q.clear(); await w.q.flush(); ck('O8 revoked device: cleared, not sent', [w.writes.length, w.q.entries().length], [0, 0]); }
{ const w = world(); w.q.add(family('A', 'm_1')); w.q.add(family('A', 'm_2')); w.onWrite = async p => { if (p.endsWith('m_1')) w.uid = 'B'; }; await w.q.flush();
  ck('identity changes while sending: the rest is not sent', w.q.entries().map(e => e.key), ['m_2']); }
{ const w = world(); w.offline = true; w.q.add(family('A')); const r = await w.q.flush(); ck('no answer: stop and keep', [r.sent, r.waiting], [0, 1]); w.offline = false; ck('later sent', (await w.q.flush()).sent, 1); }
{ const w = world({ uid: '' }); w.q.add(family('A')); await w.q.flush(); ck('signed out: nothing sent', w.writes.length, 0); }
{ let t = 1e12; const w = world({ now: () => t }); w.q.add(family('A')); w.uid = 'B'; t += HOLD_MS - 1; await w.q.flush(); ck('foreign entry before 30 days', w.q.entries().length, 1); t += 2; await w.q.flush(); ck('foreign entry after 30 days', w.q.entries().length, 0);
  const v = world({ now: () => t }); v.offline = true; v.q.add(family('A')); t += HOLD_MS + 5; await v.q.flush(); ck('own unsent entry never expires', v.q.entries().length, 1); }
{ const s = mem(); s.setItem = () => { throw new Error('QuotaExceeded'); }; ck('storage full: reported, no crash', world({ storage: s }).q.add(family('A')), false); }
for (const [n, e] of [['slash in key', { ...personal('A'), key: 'a/b' }], ['barcode', { ...personal('A'), barcode: 'x' }], ['family id', family('A', 'm', '12')], ['kind', { ...personal('A'), kind: 'x' }], ['other uid path', { ...personal('../B') }]]) ck('path refused: ' + n, entryPath(e), null);
ck('legacy unknown', fromLegacy(null).uid, null);

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
ck('app uses the queue', /createOfflineQueue\(/.test(app) && !/_queueOfflineEdit\(path/.test(app));
ck('app sends at start-up and on reconnect', (app.match(/_flushOfflineQueue\b/g) || []).length >= 3);
// BLK-1 (QA-S4): profile pictures stay in the family record; Firebase Storage is not used anywhere.
ck('S4 no Storage code', /firebase-storage|uploadBytes|getDownloadURL/.test(app), false);
console.log(`offline-queue: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
