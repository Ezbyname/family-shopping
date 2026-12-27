// tests/rules-release-artifact.test.mjs — RG-02/RG-05/RG-03 (3.2.8): deployment-correctness guard.
// The ONLY rules file a `firebase deploy --only database` could use is firebase-rules.json, and it
// must be byte-identical to the reviewed, emulator-verified release artifact. Any edit to the
// rules file fails this test until the artifact is re-reviewed and the pinned hash updated.
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const RELEASE_RULES_SHA256 = '5cb5357429dadde014a4788011fb90e487f0fc72adde31b172683082164b0883';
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
// 3.2.11: every signed-in rule starts with the session check: not a late recovery sign-in, not older than the user's cut-off.
const CO = "root.child('sessionCutoff').child(auth.uid)", LIVE = `(auth.token.rxp === null || auth.token.auth_time <= auth.token.rxp) && (!${CO}.exists() || auth.token.auth_time >= ${CO}.val())`;
const RECOVERY = ['recoveryRollout', 'recoveryCodes', 'userRecovery', 'sessionCutoff', 'recoveryReplace', 'accountEvents', 'securityNotices'];
const plain = x => JSON.parse(JSON.stringify(x).split(` && ${LIVE}`).join(''));
const outside = x => { const y = { ...x }; for (const k of ['priceReports', 'priceReportsPublic', 'groups', 'groupInvites', 'agentTokens', 'userAgentTokens', 'users', ...RECOVERY]) delete y[k]; return JSON.stringify(y); };
const memberOnly = v => JSON.stringify(v).split('"auth !== null && root.child(\'groups\')').join('"root.child(\'groups\')');
check('RULES-07 without the session check, every rule outside reports/groups/invites/agent keys/users/recovery is identical to Production', memberOnly(JSON.parse(outside(plain(r)))) === memberOnly(JSON.parse(outside(live))));
check('RULES-08 root deny-all $other preserved', JSON.stringify(r.$other) === '{".read":false,".write":false}');

// 3.2.9: Smart Agent personal keys. The agent writes as the key's owner, so no rule may trust a service account.
const at = r.agentTokens?.$token || {}, ut = r.userAgentTokens?.$uid || {};
check('RULES-09 agent keys: key table unreadable and unlistable; own uid only; strict shape; own copy private to its owner',
  JSON.stringify(Object.keys(r.agentTokens || {})) === '["$token"]' && at['.read'] === false && /matches\(\/\^\[0-9a-f\]\{64\}\$\/\)/.test(at['.write']) &&
  at['.write'].includes("(!data.exists() || data.child('uid').val() === auth.uid)") && at['.write'].includes("(!newData.exists() || (newData.child('uid').val() === auth.uid && newData.parent().parent().child('userAgentTokens').child(auth.uid).child('token').val() === $token))") &&
  at.uid?.['.validate'] === 'newData.val() === auth.uid' && at.$other?.['.validate'] === false &&
  JSON.stringify(Object.keys(r.userAgentTokens || {})) === '["$uid"]' && ['.read', '.write'].every(k => ut[k] === `auth !== null && ${LIVE} && auth.uid === $uid`) && ut.$other?.['.validate'] === false);
const walk = (x, path = []) => Object.entries(x).flatMap(([k, v]) => typeof v === 'string' ? [{ path: [...path, k], v }] : v && typeof v === 'object' ? walk(v, [...path, k]) : []);
const all = walk(r), claims = v => [...new Set([...v.matchAll(/auth\.token(?:\.(\w+)|\[)/g)].map(m => m[1]))];
check('RULES-10 no rule trusts a service account or provider; the server mark (srv, ca) counts only in the recovery section and never elsewhere',
  !/gserviceaccount|auth\.provider|sign_in_provider/i.test(JSON.stringify(r)) &&
  all.every(({ path, v }) => claims(v).every(c => ['auth_time', 'rxp'].includes(c) || (['srv', 'ca'].includes(c) && RECOVERY.includes(path[0])))));
const signedIn = all.filter(({ path, v }) => /^\.(read|write)$/.test(path.at(-1)) && /\bauth\b/.test(v));
const MARK = "auth.token.auth_time * 1000 > now - 60000";
check('RULES-11 every read and write rule for signed-in users holds the session check, or is a fresh server mark, or is a user reading the own cut-off',
  signedIn.length >= 25 && signedIn.every(({ path, v }) => v.startsWith(`auth !== null && ${LIVE}`) || (RECOVERY.includes(path[0]) && v.includes("auth.token.srv === 'rec'")) || path.join('/') === 'sessionCutoff/$uid/.read'),
  signedIn.filter(({ v }) => !v.includes(LIVE)).map(x => x.path.join('/')).join(' '));
check('RULES-12 a server mark counts for 60 seconds, and an acting session is compared with the cut-off',
  ['recoveryCodes/$hash', 'userRecovery/$uid', 'recoveryReplace/$uid', 'accountEvents/$uid/$id', 'securityNotices/$groupId/$id'].every(p => { const v = p.split('/').reduce((o, k) => o[k], r)['.write']; return v.includes(MARK) && v.includes(`auth.token.ca >= ${CO}.val()`); }) &&
  r.sessionCutoff.$uid['.write'].includes("auth.token.srv === 'rec'"));
check('RULES-13 codes and switches cannot be read or listed, and nobody writes the switches',
  r.recoveryCodes.$hash['.read'] === false && !('.read' in r.recoveryCodes) && !('.write' in r.recoveryCodes) && JSON.stringify(r.recoveryRollout) === '{".read":false,".write":false}');

console.log(`\nRULES artifact: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
