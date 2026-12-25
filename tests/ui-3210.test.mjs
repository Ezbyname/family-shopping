// tests/ui-3210.test.mjs — 3.2.10 small UI fixes, offline. Runs real functions from app.js.
import { readFileSync } from 'fs';
const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const app = read('app.js'), css = read('styles.css'), html = read('index.html');
let pass = 0, fail = 0;
const t = async (n, f) => { try { await f(); pass++; console.log(`  ✅ ${n}`); } catch (e) { fail++; console.log(`  ❌ ${n} — ${String(e.message).slice(0, 200)}`); } };
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const line = re => { const m = app.match(re); if (!m) throw new Error('not found: ' + re); return m[0]; };
const { esc, _jsAttr, _jsq } = new Function(`${line(/function _jsq\(v\)\{.*\}/)}\n${line(/function esc\(s\)\{.*\}/)}\n${line(/function _jsAttr\(v\)\{.*\}/)}\nreturn { esc, _jsAttr, _jsq };`)();
const decode = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const names = ["צ'יטוס", 'שמנת 15"', "x');alert(1);('", '" onmouseover="alert(1)', '<img src=x onerror=alert(1)>', 'a&#39;b', '\\'];
await t('UI-01 a name with quotes cannot leave an attribute', () => { for (const n of names) { eq(/["'<>]/.test(esc(n)), false, n); eq(decode(esc(n)), n, 'round trip'); } });
await t('UI-02 the favorite button receives the exact name and runs nothing else', () => {
  const attr = line(/toggleSavedFavorite\('\$\{_jsq\(item\.id\)\}'.*?\)"/).slice(0, -1);
  for (const name of names) {
    const code = decode(new Function('item', '_jsAttr', '_jsq', 'return `' + attr + '`')({ id: name, name, barcode: name }, _jsAttr, _jsq));
    const got = []; new Function('toggleSavedFavorite', 'alert', code)((...a) => got.push(a), () => { throw new Error('injected code ran'); }); eq(got, [[name, name, name]], name);
  }
});
await t('UI-03 no user text is placed inside a quoted string of a click handler', () => eq(app.match(/on[a-z]+="[^"]*'\$\{esc\([^"]*"/g), null, 'handlers'));
await t('UI-08 every value inside a click handler is encoded for that place', () => {
  const safe = /^(_jsq|_jsAttr|encodeURIComponent)\(|^(i|idx|rank|v|qty|displayP|p\.price|sdIdx|_sdIdx|_encId|_encImg|_encAtName|_encAtBrand|_encAtSize|_encItemName|s|r\.store|storeKey|e|c\.id|c\.e|t\.id|s\.replace\(\/\\s\/g,'_'\))$/, bad = [];   // the short names are loop numbers and fixed lists in the code
  for (const m of app.matchAll(/\son[a-z]+="((?:[^"$]|\$\{[^}]*\}|\$)*)"/g)) for (const x of m[1].matchAll(/\$\{([^}]*)\}/g)) if (!safe.test(x[1])) bad.push(x[1]);
  eq([...new Set(bad)], [], 'not encoded'); eq(/JSON\.stringify\([^)]*\)\}\)"/.test(app), false, 'raw JSON in a handler');
});
await t('UI-09 a member picture or emoji is always escaped', () => eq(app.match(/<img[^>`]*src="\$\{(?!esc\()[^}]*\}/g) || [], [], 'pictures') || eq(/(-av"|px")[^>]*>\$\{(e|av|avatarValue)\}</.test(app), false, 'emoji'));
await t('UI-04 purchased card: the card and its buttons are not faded, the content is', () => {
  eq(/\.item-card\.bought\{[^}]*opacity/.test(css), false, 'card opacity'); eq(css.includes('.item-card.bought>:not(.item-acts):not(.item-body),.item-card.bought>.item-body>*{opacity:.42}'), true, 'content');
  eq(/\.item-card\.bought \.item-name\{text-decoration:line-through/.test(css), true, 'line through');
});
await t('UI-05 delete button has a spoken name', () => eq(/act-btn del" onclick="deleteItem\([^"]*" aria-label="[^"]+\$\{esc\(item\.name\)\}"/.test(app), true, 'aria-label'));
await t('UI-06 every function called from index.html exists on window (FS-UX-SEARCH-001)', () => {
  const inline = read('appinline.js'), calls = new Set([...html.matchAll(/\son[a-z]+="([^"]*)"/g)].flatMap(m => [...m[1].matchAll(/(?<![.\w])([A-Za-z_$][\w$]*)\s*\(/g)].map(x => x[1])));
  for (const k of ['if', 'event', 'setTimeout', 'function']) calls.delete(k);
  eq([...calls].filter(f => !new RegExp(`window\\.${f.replace('$', '\\$')}\\s*=`).test(app + inline) && !new RegExp(`^(async )?function ${f}\\(`, 'm').test(inline)), [], 'missing');
});
await t('UI-07 copy key / address / everything (FS-AGENT-UX-001)', async () => {
  const start = app.indexOf("const AGENT_PUBLIC_ENDPOINT"), copyStart = app.indexOf('const _agentEndpoint');
  const src = app.slice(start, app.indexOf('\n', start)) + '\n' + app.slice(copyStart, app.indexOf('\n};', app.indexOf('window.copyAgentSetup', copyStart)) + 3);
  const clip = [], window = { location: { origin: 'http://localhost' } }, token = 'ab'.repeat(32);
  new Function('window', 'navigator', 'toast', 'FB_ENV', 'groupId', '_agentTokenData', src)(window, { clipboard: { writeText: async x => { clip.push(x); } } }, () => {}, { env: 'production' }, '100001', { token });
  await window.copyAgentKey(); await window.copyAgentUrl(); await window.copyAgentSetup();
  eq(clip.slice(0, 2), [token, 'https://family-shopping-one.vercel.app/api/agent'], 'single values');
  eq(clip[2].split('\n').slice(0, 3), ['Endpoint: https://family-shopping-one.vercel.app/api/agent', 'Group ID: 100001', 'API Key:  ' + token], 'first lines unchanged'); eq(/DELETE/.test(clip[2]) && /Never guess/.test(clip[2]), true, 'instructions');
  for (const id of ['agent-copy-key-btn', 'agent-copy-url-btn', 'agent-copy-btn']) eq(html.includes(`id="${id}"`) && app.includes(`'${id}'`), true, id);
});
await t('PF-20 a family price is judged by the date it was entered; a personal correction stays the user\'s choice', async () => {
  const f = await import('../js/price-freshness.js'), now = Date.now(), H = 3_600_000, iso = h => new Date(now - h * H).toISOString();
  const official = { price: 6.5, source: 'official', syncedAt: iso(5), chainId: 'a' }, old = { price: 2, source: 'manual', submittedAt: iso(24 * 60), chainId: 'b' }, today = { price: 3, source: 'manual', submittedAt: iso(2), chainId: 'c' }, undated = { price: 1, source: 'manual', chainId: 'd' };
  eq([old, today, undated].map(p => f.priceFreshness(p)), ['stale', 'user', 'unknown'], 'class'); eq(f.rankPrices([undated, old, official]).map(p => p.price), [6.5, 1, 2], 'an old family price is below a current official one');
  eq(f.summarizePrices([old, undated, official]).min, 6.5, 'cheapest'); eq(/^מחיר משפחתי ישן · הוזן ב-\d+\.\d+\.\d{4}$/.test(f.oldPriceLabel(old)), true, f.oldPriceLabel(old)); eq(f.oldPriceLabel(undated), 'מחיר משפחתי · מועד ההזנה לא ידוע', 'undated'); eq(f.oldPriceLabel(today), '', 'today');
  eq(f.priceFreshness({ price: 5, displayPrice: 4, source: 'official', override: { overridePrice: 4 }, syncedAt: iso(900) }), 'user', 'correction');
});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
