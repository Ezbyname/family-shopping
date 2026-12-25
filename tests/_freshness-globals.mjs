// tests/_freshness-globals.mjs — for tests that run single functions extracted from app.js.
// Makes the REAL freshness rules (js/price-freshness.js) and the REAL small app.js helpers that
// use them available as globals, because extracted code cannot see app.js's own imports.
import { readFileSync } from 'fs';
import * as freshness from '../js/price-freshness.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const pick = (re, label) => { const m = app.match(re); if (!m) throw new Error(`${label} not found in app.js`); return m[0]; };
const code = [
  pick(/function esc\(s\)\{[^\n]*/, 'esc'), pick(/function _jsAttr\(v\)\{[^\n]*/, '_jsAttr'), pick(/function _jsq\(v\)\{[^\n]*/, '_jsq'),
  pick(/function _cleanRecords\(v\)\{[\s\S]*?\n\}/, '_cleanRecords'),
  pick(/function oldPriceBadge\(p\) \{[\s\S]*?\n\}/, 'oldPriceBadge'),
  pick(/function _bcPriceWarnings\(s\) \{[\s\S]*?\n\}/, '_bcPriceWarnings'),
  pick(/const _bcVerified = [^\n]*;/, '_bcVerified'),
].join('\n');
Object.assign(globalThis, freshness, { _bcUnlinked: [], _bcUnlinkedNames: () => [] });   // these tests have every item linked; BC-02 covers the other case
Object.assign(globalThis, new Function(`${code}\nreturn { _jsq, _cleanRecords, oldPriceBadge, _bcPriceWarnings, _bcVerified };`)());
