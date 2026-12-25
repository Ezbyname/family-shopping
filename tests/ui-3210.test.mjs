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
// Found by the Owner on a phone: the catalog knows this snack as ציטוס and צ׳יטוס, never with a straight apostrophe.
const catalog = { 'ציטוס': ['ציטוס שמנת בצל', 'ציטוס Puff'], 'צ׳יטוס': ['צ׳יטוס Crunchy בטעם גבינה'], "צ'יטוס": [], "קוטג'": ["קוטג' 5%"], 'Cheetos': ['Cheetos Puffs'] };
const withCatalog = async (fn, down = () => false) => {
  const real = globalThis.fetch, asked = [];
  globalThis.fetch = async u => { const p = new URL(u).searchParams, q = p.get('search_terms'), il = p.has('tag_0'); asked.push((il ? 'il:' : 'all:') + q); if (down(q, il)) return { ok: false, status: 503 };
    return { ok: true, status: 200, json: async () => ({ products: (catalog[q] || []).map((n, i) => ({ code: q + i, product_name_he: n, product_name: n, countries_tags: ['en:israel'] })) }) }; };
  try { return { r: await fn((await import('../api/_openfoodfacts.js')).searchOpenFoodFacts), asked }; } finally { globalThis.fetch = real; }
};
const found = r => r.batches.flatMap(b => b.products.map(p => p.product_name_he));
await t("SR-01 צ'יטוס finds the products the catalog spells without or with another apostrophe", async () => {
  const { r } = await withCatalog(s => s({ q: "צ'יטוס", pageSize: 40 })); eq(r.status, 'ok', 'status'); eq(found(r).sort(), ['ציטוס Puff', 'ציטוס שמנת בצל', 'צ׳יטוס Crunchy בטעם גבינה'].sort(), 'products');
});
await t('SR-02 the other spellings are asked only when the typed one found nothing', async () => {
  eq((await withCatalog(s => s({ q: "קוטג'", translatedQ: 'cottage cheese' }))).asked, ["il:קוטג'", 'il:cottage cheese', 'all:cottage cheese'], 'found at once');
  eq((await withCatalog(s => s({ q: 'Cheetos' }))).asked, ['il:Cheetos', 'all:Cheetos'], 'no Hebrew'); eq((await withCatalog(s => s({ q: 'אבגדה' }))).asked, ['il:אבגדה', 'all:אבגדה'], 'no apostrophe');
});
await t('SR-03 an empty answer is still told apart from a catalog that is down', async () => {
  eq((await withCatalog(s => s({ q: "ז'אבגד" }))).r.status, 'SUCCESS_WITH_ZERO_RESULTS', 'nothing exists'); eq((await withCatalog(s => s({ q: "צ'יטוס" }), () => true)).r.status, 'REMOTE_FAILURE', 'down');
  const { bpIsIncompleteHebrewCorpus } = await import('../js/bp-search.js'); const { r } = await withCatalog(s => s({ q: "צ'יטוס" }), (q, il) => !il || q === "צ'יטוס");
  eq([r.status, bpIsIncompleteHebrewCorpus(r.batches, 'he')], ['ok', false], 'one spelling answered');
});
await t('SR-04 a catalog that is down costs at most 9 requests and stops at the time limit; 4xx is never repeated', async () => {
  const all = await withCatalog(s => s({ q: "צ'יטוס", translatedQ: 'cheetos' }), () => true); eq([all.r.status, all.asked.length <= 9, all.r.batches.every(b => b.error === 'off_http_5xx')], ['REMOTE_FAILURE', true, true], all.asked.length + ' requests');
  const real = globalThis.fetch, run = async (reply, budgetMs) => { let n = 0; globalThis.fetch = (u, o) => { n++; return reply(o); }; const from = Date.now(); try { const r = await (await import('../api/_openfoodfacts.js')).searchOpenFoodFacts({ q: "צ'יטוס", translatedQ: 'cheetos', budgetMs }); return { status: r.status, n, ms: Date.now() - from }; } finally { globalThis.fetch = real; } };
  const hang = await run(o => new Promise((_, no) => { const k = setInterval(() => {}, 1000); o.signal.addEventListener('abort', () => { clearInterval(k); no(o.signal.reason); }); }), 400); eq([hang.status, hang.ms < 1500], ['REMOTE_FAILURE', true], 'silent catalog ' + hang.ms + ' ms');
  const refused = await run(async () => ({ ok: false, status: 400 }), 5000); eq([refused.status, refused.n], ['REMOTE_FAILURE', 5], '4xx');
});
const basket = (items, data) => {
  const part = (a, b) => { const i = app.indexOf(a); if (i < 0) throw new Error('not found: ' + a); return app.slice(i, app.indexOf(b, i) + b.length); }, body = { innerHTML: '' };
  const src = [part('function _bcUnlinkedNames(', '\n}\n'), part('let _bcUnlinked', '\n'), part('function _renderBasketCompare(', '\n}\n'), part('function _bcRenderCard(', '\n}\n')].join('\n');
  new Function('items', 'data', 'document', 'esc', 'isValidBarcode', '_bcPriceWarnings', '_bcVerified', 'oldPriceBadge', src + "\nlet _bcNavTargets, _bcAllResults, _bcShownCount; const _BC_PAGE = 20, _hasLoc = () => false, _bcNavButton = () => '';\n_renderBasketCompare(data, []);")(items, data, { getElementById: () => body }, esc, b => /^\d{8,14}$/.test(b || ''), () => '', s => !s.missingItems.length, () => '');
  return body.innerHTML;
};
const shop = (n, total) => ({ chainName: n, storeName: n, total, availableItems: 1, totalItems: 1, missingItems: [], items: [] }), two = { results: [shop('א', 6.5), shop('ב', 7.2)], bestFullBasket: shop('א', 6.5), summary: { maxSavings: .7 } };
const milk = { name: 'חלב', attached: { barcode: '7290004131074' } };
await t('BC-01 every product is linked: the cheapest basket is still named', () => { const h = basket({ a: milk, b: { name: 'ישן', bought: true } }, two); eq([/🏆 הכי זול בשבילך/.test(h), /תחסוך/.test(h), /🥇/.test(h), /לא נכלל/.test(h)], [true, true, true, false], 'marks'); });
await t('BC-02 a product without a link is named, and no basket is called the cheapest', () => {
  const h = basket({ a: milk, b: { name: "צ'יטוס <b>" } }, two); eq([/🏆/.test(h), /תחסוך/.test(h), /🥇/.test(h), /כל הרשימה/.test(h)], [false, false, false, false], 'marks');
  eq([h.includes("צ&#39;יטוס &lt;b&gt;"), h.includes('<strong>1</strong>/2 מוצרים'), /₪6\.50/.test(h)], [true, true, true], 'explained, and prices stay');
});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
