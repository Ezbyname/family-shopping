// tests/fs-ux-dialog-001.test.mjs
// FS-UX-DIALOG-001 — user-facing native confirm() dialogs showed the browser
// hostname (e.g. the Preview URL) and broke the app look. Replaced with an
// app-style dialog (appConfirm) that reuses the .confirm-modal-* sheet styles.
//
// Flows covered:
//   • remove product from item preview (_ipPrevAskRemove → clearItemProduct)
//   • leave group (confirmLeaveGroup → remove member)
//
// Runs the REAL appConfirm / _ipPrevAskRemove / confirmLeaveGroup extracted from
// app.js against a minimal fake DOM (click events bubble button → overlay, so the
// backdrop guard is exercised realistically).
//
// Negative control: APP_JS=<path to HEAD app.js> node tests/fs-ux-dialog-001.test.mjs
// (expected to fail: HEAD calls native confirm()).
import { readFileSync } from 'fs';
import { execSync } from 'child_process';

const app = readFileSync(process.env.APP_JS || new URL('../app.js', import.meta.url), 'utf8');

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); fail++; }
}
function eq(a, b, m) { if (a !== b) throw new Error(`${m || 'eq'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
function ok(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function sliceFrom(start, label) {
  let i = app.indexOf('{', app.indexOf(')', start)), depth = 0;
  for (; i < app.length; i++) {
    if (app[i] === '{') depth++;
    else if (app[i] === '}' && --depth === 0) return app.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces in ${label}`);
}
function extractFn(name) {                       // function name(...) {...}
  const start = app.search(new RegExp(`(async\\s+)?function\\s+${name}\\s*\\(`));
  if (start < 0) throw new Error(`function ${name} not found in app.js`);
  return sliceFrom(start, name);
}
function extractWinFn(name) {                    // window.name = (async) function(...) {...}
  const start = app.search(new RegExp(`window\\.${name}\\s*=\\s*(async\\s+)?function\\s*\\(`));
  if (start < 0) throw new Error(`window.${name} not found in app.js`);
  return sliceFrom(start, name) + ';';
}

// ── Minimal fake DOM ─────────────────────────────────────────────────────────
function makeDom() {
  const byId = new Map();
  const docListeners = {};
  let focused = null;
  class El {
    constructor(tag) { this.tagName = tag; this.id = ''; this.className = ''; this.style = {}; this.attrs = {};
      this.textContent = ''; this.listeners = {}; this._cls = new Set(); this.parent = null; this._html = ''; }
    get classList() { const s = this._cls; return { add: c => s.add(c), remove: c => s.delete(c), contains: c => s.has(c) }; }
    setAttribute(k, v) { this.attrs[k] = v; }
    getAttribute(k) { return this.attrs[k]; }
    set innerHTML(h) {
      this._html = h;
      for (const m of h.matchAll(/<(\w+)[^>]*?\bid="([^"]+)"/g)) { const e = new El(m[1]); e.id = m[2]; e.parent = this; byId.set(e.id, e); }
    }
    get innerHTML() { return this._html; }
    addEventListener(t, f) { (this.listeners[t] ||= new Set()).add(f); }
    removeEventListener(t, f) { this.listeners[t]?.delete(f); }
    click() { const ev = { type: 'click', target: this }; for (let n = this; n; n = n.parent) for (const f of [...(n.listeners.click || [])]) f(ev); }
    focus() { focused = this; }
  }
  const body = new El('body');
  const document = {
    body,
    createElement: t => new El(t),
    getElementById: id => byId.get(id) || null,
    addEventListener: (t, f) => (docListeners[t] ||= new Set()).add(f),
    removeEventListener: (t, f) => docListeners[t]?.delete(f),
  };
  body.appendChild = el => { el.parent = body; if (el.id) byId.set(el.id, el); return el; };
  const key = k => { for (const f of [...(docListeners.keydown || [])]) f({ key: k }); };
  return { document, key, byId, docListeners, focused: () => focused };
}

const tick = () => new Promise(r => setTimeout(r, 0));

// Builds a sandbox with the real functions. `nativeConfirm` records any native call.
function sandbox(extra = '') {
  const dom = makeDom();
  const spy = { nativeConfirm: 0, cleared: [], closedPreview: 0, closedGroupSheet: 0, removed: [], reloaded: 0, toasts: [], lsRemoved: [] };
  const win = {};
  const factory = new Function('document', 'window', 'spy', `
    const confirm = () => { spy.nativeConfirm++; return true; };   // would auto-accept — proves it is never used
    const alert   = () => { spy.nativeConfirm++; };
    let _ipPrevItemId = 'item-42', _ipPrevEncodedItemName = 'x';
    const closeIpPreview   = () => { spy.closedPreview++; _ipPrevItemId = null; };
    const clearItemProduct = id => { spy.cleared.push(id); };
    let groupId = 'g1', groupName = 'משפחת כהן', myId = 'u1', db = {};
    const closeGroupSheet = () => { spy.closedGroupSheet++; };
    const ref    = (_db, path) => path;
    const remove = async path => { spy.removed.push(path); };
    const update = async (_r, u) => { spy.removed.push(u); }, serverTimestamp = () => 'NOW', members = { u1: { id: 'u1', name: 'דנה', invite: 'old' } };
    const _isDenied = () => false, _ls = { del: k => spy.lsRemoved.push(k) };
    ${extractFn('_leaveFamily')}
    const toast  = m => spy.toasts.push(m);
    const localStorage = { removeItem: k => spy.lsRemoved.push(k) };
    const location = { reload: () => { spy.reloaded++; } };
    ${app.includes('function appConfirm') ? extractFn('appConfirm') : 'function appConfirm(){ throw new Error("appConfirm missing"); }'}
    ${app.includes('_appConfirmSettle') ? 'let _appConfirmSettle = null;' : ''}
    ${extractWinFn('_ipPrevAskRemove')}
    ${extractWinFn('confirmLeaveGroup')}
    ${extra}
    return { ask: window._ipPrevAskRemove, leave: window.confirmLeaveGroup, appConfirm };`);
  const fns = factory(dom.document, win, spy);
  return { ...fns, dom, spy };
}
const $ = (s, id) => s.dom.document.getElementById(id);
const isOpen = s => $(s, 'app-confirm-overlay')?.classList.contains('show') === true;

// ══ Remove product ═══════════════════════════════════════════════════════════
console.log('\nFS-UX-DIALOG-001 — remove product (item preview)');

await test('1. opens the app dialog — native confirm() is never called', async () => {
  const s = sandbox(); s.ask(); await tick();
  ok(isOpen(s), 'app dialog shown');
  eq(s.spy.nativeConfirm, 0, 'native confirm calls');
  eq(s.spy.cleared.length, 0, 'nothing removed yet');
});

await test('2. Hebrew title / body / actions, RTL, destructive styling, no hostname', async () => {
  const s = sandbox(); s.ask(); await tick();
  const ov = $(s, 'app-confirm-overlay');
  eq($(s, 'app-confirm-title').textContent, 'הסרת מוצר');
  eq($(s, 'app-confirm-body').textContent, 'האם אתה בטוח שברצונך להסיר את המוצר?');
  eq($(s, 'app-confirm-cancel').textContent, 'ביטול');
  eq($(s, 'app-confirm-ok').textContent, 'הסר מוצר');
  eq(ov.getAttribute('dir'), 'rtl', 'RTL');
  ok(ov.className.includes('confirm-modal-overlay'), 'reuses app confirm-modal styles');
  ok(/id="app-confirm-ok"/.test(ov.innerHTML) && /class="confirm-btn-delete" id="app-confirm-ok"/.test(ov.innerHTML), 'confirm uses destructive (red) button class');
  ok(/class="confirm-btn-cancel" id="app-confirm-cancel"/.test(ov.innerHTML), 'cancel uses neutral button class');
  ok(/role="alertdialog"/.test(ov.innerHTML) && /aria-modal="true"/.test(ov.innerHTML), 'accessible dialog role');
  ok(!/https?:|vercel\.app|localhost/i.test(ov.innerHTML + $(s, 'app-confirm-title').textContent + $(s, 'app-confirm-body').textContent), 'no hostname');
  eq(s.dom.focused()?.id, 'app-confirm-cancel', 'safe default focus on cancel');
  eq(Number(ov.style.zIndex) > 950, true, 'stacks above the item-preview overlay (z 950)');
});

await test('3. cancel → dialog closes, product remains, preview stays open', async () => {
  const s = sandbox(); const p = s.ask(); await tick();
  $(s, 'app-confirm-cancel').click(); await p;
  ok(!isOpen(s), 'closed');
  eq(s.spy.cleared.length, 0, 'clearItemProduct calls');
  eq(s.spy.closedPreview, 0, 'preview untouched (same as old cancel)');
});

await test('4. confirm → dialog closes, clearItemProduct(itemId) exactly once, preview closed', async () => {
  const s = sandbox(); const p = s.ask(); await tick();
  $(s, 'app-confirm-ok').click(); await p;
  ok(!isOpen(s), 'closed');
  eq(JSON.stringify(s.spy.cleared), JSON.stringify(['item-42']), 'cleared the captured item once');
  eq(s.spy.closedPreview, 1, 'preview closed once');
});

await test('5. source: no native confirm/alert/prompt call remains in the remove-product flow (or app.js)', () => {
  const fn = extractWinFn('_ipPrevAskRemove');
  ok(!/\bconfirm\s*\(/.test(fn), '_ipPrevAskRemove must not call confirm()');
  ok(fn.includes('appConfirm('), 'uses appConfirm');
  const code = app.split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  ok(!/(^|[^\w.$])(window\.)?(confirm|alert|prompt)\s*\(/m.test(code), 'no native dialog calls left in app.js');
});

await test('6. backdrop tap cancels — never confirms', async () => {
  const s = sandbox(); const p = s.ask(); await tick();
  $(s, 'app-confirm-overlay').click(); await p;
  ok(!isOpen(s), 'closed by backdrop');
  eq(s.spy.cleared.length, 0, 'nothing removed');
});

await test('6b. taps inside the sheet (title/body) neither confirm nor close', async () => {
  const s = sandbox(); s.ask(); await tick();
  $(s, 'app-confirm-title').click(); $(s, 'app-confirm-body').click(); await tick();
  ok(isOpen(s), 'still open');
  eq(s.spy.cleared.length, 0, 'nothing removed');
});

await test('7. Escape cancels safely; listener is removed afterwards', async () => {
  const s = sandbox(); const p = s.ask(); await tick();
  s.dom.key('Escape'); await p;
  ok(!isOpen(s), 'closed by Escape');
  eq(s.spy.cleared.length, 0, 'nothing removed');
  eq(s.dom.docListeners.keydown?.size || 0, 0, 'keydown listener cleaned up');
  s.dom.key('Enter');                                // other keys never confirm
  eq(s.spy.cleared.length, 0);
});

await test('8. rapid double / triple tap on confirm removes exactly once', async () => {
  const s = sandbox(); const p = s.ask(); await tick();
  const okBtn = $(s, 'app-confirm-ok');
  okBtn.click(); okBtn.click(); okBtn.click(); await p; await tick();
  eq(s.spy.cleared.length, 1, 'clearItemProduct calls');
  eq(s.spy.closedPreview, 1, 'preview closed once');
  okBtn.click(); $(s, 'app-confirm-cancel').click(); await tick();   // stale clicks after close
  eq(s.spy.cleared.length, 1, 'no extra removal from stale clicks');
});

await test('8b. confirm then Escape/backdrop in the same burst still removes once', async () => {
  const s = sandbox(); const p = s.ask(); await tick();
  $(s, 'app-confirm-ok').click(); s.dom.key('Escape'); $(s, 'app-confirm-overlay').click(); await p;
  eq(s.spy.cleared.length, 1);
});

await test('8c. reopening reuses one overlay; a superseded dialog resolves as cancel', async () => {
  const s = sandbox();
  const p1 = s.ask(); await tick();
  const p2 = s.ask(); await tick();                 // second tap on "הסר מוצר" in preview
  await p1;
  eq(s.spy.cleared.length, 0, 'superseded dialog did not remove');
  ok(isOpen(s), 'newest dialog open');
  $(s, 'app-confirm-ok').click(); await p2;
  eq(s.spy.cleared.length, 1, 'exactly one removal');
  eq([...s.dom.byId.keys()].filter(k => k === 'app-confirm-overlay').length, 1, 'single overlay element');
});

await test('8d. item id is captured when the dialog opens (async-safe)', async () => {
  const s = sandbox(); const p = s.ask(); await tick();
  $(s, 'app-confirm-ok').click(); await p;
  eq(s.spy.cleared[0], 'item-42');
});

await test('9. delete logic unchanged: clearItemProduct body identical to HEAD 3941963/e377594', () => {
  if (process.env.APP_JS) return;                   // only meaningful against the working tree
  const head = execSync('git show e377594:app.js', { cwd: new URL('..', import.meta.url), encoding: 'utf8', maxBuffer: 64 << 20 });
  const pick = raw => { const src = raw.replace(/\r\n/g, '\n'), i = src.indexOf('window.clearItemProduct = function'); return src.slice(i, src.indexOf('};', i) + 2); };
  eq(pick(app), pick(head), 'clearItemProduct');
});

// ══ Leave group ══════════════════════════════════════════════════════════════
console.log('\nFS-UX-DIALOG-001 — leave group');

await test('L1. leave group opens app dialog with Hebrew text (group name as text, not HTML)', async () => {
  const s = sandbox(); s.leave(); await tick();
  ok(isOpen(s), 'dialog shown'); eq(s.spy.nativeConfirm, 0, 'native confirm calls');
  eq($(s, 'app-confirm-title').textContent, 'עזיבת קבוצה');
  // RG-03 (3.2.8): rejoining requires a new invitation (the six-digit code alone no longer works).
  eq($(s, 'app-confirm-body').textContent, 'עזוב את "משפחת כהן"?\nכדי לחזור תצטרך קישור הזמנה חדש מבן משפחה.');
  eq($(s, 'app-confirm-ok').textContent, 'עזוב קבוצה');
  eq($(s, 'app-confirm-cancel').textContent, 'ביטול');
});

await test('L2. cancel / backdrop / Escape → stays in group (no remove, no reload)', async () => {
  for (const how of ['cancel', 'backdrop', 'escape']) {
    const s = sandbox(); const p = s.leave(); await tick();
    if (how === 'cancel') $(s, 'app-confirm-cancel').click();
    else if (how === 'backdrop') $(s, 'app-confirm-overlay').click();
    else s.dom.key('Escape');
    await p;
    eq(s.spy.removed.length, 0, how + ': remove'); eq(s.spy.reloaded, 0, how + ': reload'); eq(s.spy.lsRemoved.length, 0, how + ': storage');
  }
});

await test('L3. confirm → same behavior as before: close sheet, remove member once, clear storage, reload', async () => {
  const s = sandbox(); const p = s.leave(); await tick();
  const okBtn = $(s, 'app-confirm-ok'); okBtn.click(); okBtn.click(); await p;
  eq(s.spy.closedGroupSheet, 1, 'group sheet closed');
  eq(s.spy.removed.length, 1, 'one change');   // 3.2.11: leaving and its record are one update
  eq(JSON.stringify(s.spy.removed[0]), JSON.stringify({ 'groups/g1/members/u1': null, 'groups/g1/left/u1': 'NOW', 'users/u1/groups/g1': null, 'users/u1/left/g1': { groupName: 'משפחת כהן', at: 'NOW', me: { id: 'u1', name: 'דנה' } } }), 'member removed once, departure recorded');
  eq(JSON.stringify(s.spy.lsRemoved), JSON.stringify(['fsl_v2', 'activeGroupId', 'fsl_groupId', 'fsl_groupName']));
  eq(s.spy.reloaded, 1, 'reload');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
