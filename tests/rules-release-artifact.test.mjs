// tests/rules-release-artifact.test.mjs — RG-02/RG-05/RG-03 (3.2.8): deployment-correctness guard.
// The ONLY rules file a `firebase deploy --only database` could use is firebase-rules.json, and it
// must be byte-identical to the reviewed, emulator-verified release artifact. Any edit to the
// rules file fails this test until the artifact is re-reviewed and the pinned hash updated.
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const RELEASE_RULES_SHA256 = '7c5ee045115770bca4fce034b9f3f2a1451ed8e81a5a065bf7ec20e179209787';
const LIVE_RULES_SHA256 = '27b6d30aaa38a542c191da60559abf509e67ce8f604b054cc0282b342afd3b7b';   // Production, 2026-11-30
let passed = 0, failed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed++; console.log(`  ✅ ${name}`); } else { failed++; console.error(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); } };
const ROOT = new URL('../', import.meta.url);
const sha = b => createHash('sha256').update(b).digest('hex');

function parseRules(text) {                 // RTDB rules text (comments, multi-line strings) → object
  let o = '', s = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (s) { o += c === '\n' || c === '\r' ? ' ' : c; if (c === '\\') { o += text[++i]; continue; } if (c === '"') s = false; continue; }
    if (c === '"') { s = true; o += c; continue; }
    if (text.startsWith('//', i)) { const j = text.indexOf('\n', i); i = j < 0 ? text.length : j - 1; continue; }
    if (text.startsWith('/*', i)) { i = text.indexOf('*/', i) + 1; continue; }
    o += c;
  }
  return JSON.parse(o);
}

console.log('\n── Rules release artifact (deployment configuration) ──');
const cfg = JSON.parse(readFileSync(new URL('firebase.json', ROOT), 'utf8'));
check('RULES-01 firebase.json deploys database rules ONLY from firebase-rules.json', cfg?.database?.rules === 'firebase-rules.json' && Object.keys(cfg.database).length === 1, JSON.stringify(cfg?.database));
check('RULES-02 the stale secondary rules file (firebaserules.json) is absent', !existsSync(new URL('firebaserules.json', ROOT)));
const buf = readFileSync(new URL('firebase-rules.json', ROOT));
check('RULES-03 firebase-rules.json is byte-identical to the reviewed release artifact', sha(buf) === RELEASE_RULES_SHA256, `sha256=${sha(buf)}`);
const r = parseRules(buf.toString('utf8')).rules, live = parseRules(readFileSync(new URL('tests/emulator/fixtures/live-rules-27b6d30a.json', ROOT), 'utf8')).rules;
check('RULES-04 live fixture is the hash-pinned Production baseline', sha(readFileSync(new URL('tests/emulator/fixtures/live-rules-27b6d30a.json', ROOT))) === LIVE_RULES_SHA256);
check('RULES-05 legacy priceReports closed; priceReportsPublic read-only (v1 read, no write anywhere)',
  JSON.stringify(r.priceReports) === '{".read":false,".write":false}' && JSON.stringify(r.priceReportsPublic) === '{".write":false,"v1":{".read":true}}');
const g = r.groups?.$groupId || {};
check('RULES-06 no ancestor write grant on groups / groups/$groupId / groupInvites; no public info read; no invite listing',
  !('.write' in (r.groups || {})) && !('.write' in g) && !('.read' in (g.info || {})) && !('.read' in r.groupInvites) && !('.write' in r.groupInvites) && '$token' in r.groupInvites);
const outside = x => { const y = { ...x }; for (const k of ['priceReports', 'priceReportsPublic', 'groups', 'groupInvites', 'agentTokens', 'userAgentTokens']) delete y[k]; return JSON.stringify(y); };
check('RULES-07 every rule outside reports/groups/invites/agent keys is identical to live Production', outside(r) === outside(live));
check('RULES-08 root deny-all $other preserved', JSON.stringify(r.$other) === '{".read":false,".write":false}');

// 3.2.9: Smart Agent personal keys. The agent writes as the key's owner, so no rule may trust a service account.
const at = r.agentTokens?.$token || {}, ut = r.userAgentTokens?.$uid || {};
check('RULES-09 agent keys: key table unreadable and unlistable; own uid only; strict shape; own copy private to its owner',
  JSON.stringify(Object.keys(r.agentTokens || {})) === '["$token"]' && at['.read'] === false && /matches\(\/\^\[0-9a-f\]\{64\}\$\/\)/.test(at['.write']) &&
  at['.write'].includes("(!data.exists() || data.child('uid').val() === auth.uid)") && at['.write'].includes("(!newData.exists() || newData.child('uid').val() === auth.uid)") &&
  at.uid?.['.validate'] === 'newData.val() === auth.uid' && at.$other?.['.validate'] === false &&
  JSON.stringify(Object.keys(r.userAgentTokens || {})) === '["$uid"]' && ['.read', '.write'].every(k => ut[k] === 'auth !== null && auth.uid === $uid') && ut.$other?.['.validate'] === false);
check('RULES-10 no rule grants anything to a service account or custom claim', !/gserviceaccount|auth\.token|auth\.provider/i.test(JSON.stringify(r)));

console.log(`\nRULES artifact: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
