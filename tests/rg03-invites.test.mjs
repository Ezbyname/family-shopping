// tests/rg03-invites.test.mjs — RG-03 (3.2.8) offline: invitation module contract + client wiring.
// Rules enforcement is proven on the real engine in tests/emulator/rg03-groups.emulator.mjs.
import { readFileSync } from 'node:fs';
import * as gi from '../js/group-invites.js';

let passed = 0, failed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed++; console.log(`  ✅ ${name}`); } else { failed++; console.error(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); } };
const ROOT = new URL('../', import.meta.url);
const APP = readFileSync(new URL('app.js', ROOT), 'utf8'), HTML = readFileSync(new URL('index.html', ROOT), 'utf8'), SW = readFileSync(new URL('sw.js', ROOT), 'utf8');

console.log('\n── RG-03 invitation module ──');
{
  let asked = 0;
  const spy = { getRandomValues: a => { asked = a.length * a.BYTES_PER_ELEMENT; return globalThis.crypto.getRandomValues(a); } };
  const t = gi.newInviteToken(spy);
  check('RG3-U01 token = 16 CSPRNG bytes (128 bits) → 22-char base64url', asked === 16 && /^[A-Za-z0-9_-]{22}$/.test(t) && gi.isInviteToken(t), `bytes=${asked} token.length=${t.length}`);
  const set = new Set(Array.from({ length: 5000 }, () => gi.newInviteToken()));
  check('RG3-U02 5000 tokens are unique and well-formed', set.size === 5000 && [...set].every(gi.isInviteToken));
  let threw = false; try { gi.newInviteToken({}); } catch (_) { threw = true; }
  check('RG3-U03 no secure random → refuses (no Math.random fallback)', threw && !/Math\.random/.test(readFileSync(new URL('js/group-invites.js', ROOT), 'utf8')));
}
{
  const tk = gi.newInviteToken();
  const P = s => gi.parseInviteInput(s).kind;
  check('RG3-U04 parse: bare token, fragment link, query link → token; six-digit code and ?join= link → legacy; junk → invalid/empty',
    P(tk) === 'token' && gi.parseInviteInput(`https://x.app/#invite=${tk}`).token === tk && P(`https://x.app/?invite=${tk}`) === 'token'
    && P('123456') === 'legacy' && P('https://x.app/?join=123456') === 'legacy' && P('https://x.app/#invite=abc') === 'invalid'
    && P('12345') === 'invalid' && P('') === 'empty' && P('   ') === 'empty' && P(`${tk}x`) === 'invalid');
  check('RG3-U05 page-load detection: #invite=<token> → token, ?join=NNNNNN → legacy, nothing → none',
    gi.inviteFromLocation({ hash: `#invite=${tk}`, search: '' }).token === tk && gi.inviteFromLocation({ hash: '', search: '?join=111111' }).kind === 'legacy'
    && gi.inviteFromLocation({ hash: '', search: '' }).kind === 'none' && gi.inviteFromLocation({ hash: '#invite=bad', search: '' }).kind === 'invalid');
  check('RG3-U06 share link carries the token in the #fragment only', gi.inviteLink('https://x.app/', tk) === `https://x.app/#invite=${tk}`);
}
{
  const now = 1_700_000_000_000;
  const r = gi.buildInviteRecord({ groupId: '111111', groupName: 'משפחה'.repeat(20), uid: 'u1', now });
  const r7 = gi.buildInviteRecord({ groupId: '111111', groupName: 'x', uid: 'u1', now, ttl: 30 * 86400000 });
  check('RG3-U07 invite record = {g, n≤40, by, exp}; default 72 h; never beyond the 7-day rules cap',
    Object.keys(r).sort().join() === 'by,exp,g,n' && r.n.length === 40 && r.exp === now + 72 * 3600000 && r7.exp < now + 7 * 86400000);
  let bad = 0; for (const g of ['12345', '1234567', 'abcdef', 111111]) { try { gi.buildInviteRecord({ groupId: g, uid: 'u' }); } catch (_) { bad++; } }
  check('RG3-U08 invite for a malformed group id refused', bad === 4);
  check('RG3-U09 inviteStatus: ok / used / expired / missing (revoked = deleted)',
    gi.inviteStatus({ g: '111111', exp: now + 1 }, now) === 'ok' && gi.inviteStatus({ g: '111111', exp: now + 1, usedBy: 'u' }, now) === 'used'
    && gi.inviteStatus({ g: '111111', exp: now }, now) === 'expired' && gi.inviteStatus(null, now) === 'missing' && gi.inviteStatus({ g: 'x' }, now) === 'missing');
  const tk = gi.newInviteToken();
  const j = gi.buildJoinUpdate({ groupId: '111111', token: tk, uid: 'u9', memberRecord: { name: 'N', id: 'u9' } });
  check('RG3-U10 join = ONE atomic update: own member record carrying the token + usedBy = own uid (nothing else)',
    JSON.stringify(Object.keys(j).sort()) === JSON.stringify([`groupInvites/${tk}/usedBy`, 'groups/111111/members/u9']) && j['groups/111111/members/u9'].invite === tk && j[`groupInvites/${tk}/usedBy`] === 'u9');
  const c = gi.buildCreateUpdate({ groupId: '222222', groupName: 'G', uid: 'u9', memberRecord: { name: 'N', id: 'u9' } });
  check('RG3-U11 create = ONE atomic update: info + own member record only', JSON.stringify(Object.keys(c).sort()) === JSON.stringify(['groups/222222/info', 'groups/222222/members/u9']));
  check('RG3-U12 group ids are 6-digit identifiers', Array.from({ length: 200 }, () => gi.newGroupId()).every(g => /^\d{6}$/.test(g) && Number(g) >= 100000));
}

console.log('\n── RG-03 client wiring (app.js / index.html / sw.js) ──');
const fn = name => { const i = APP.indexOf(name); return i < 0 ? '' : APP.slice(i, APP.indexOf('\n};', i) + 3); };
const ens = APP.slice(APP.indexOf('async function ensureGroupMembership'), APP.indexOf('function renderGroupDropdown'));
check('RG3-W01 no six-digit join link is generated and group codes no longer use Math.random', !/\?join=\$\{/.test(APP) && !/Math\.random\(\)\s*\*\s*900000/.test(APP));
check('RG3-W02 duplicate-name profile transfer removed (no dialog, no deletion of another member record)', !APP.includes('_showDuplicateMemberDialog') && !/members\/\$\{dupUid\}/.test(APP));
check('RG3-W03 ensureGroupMembership reads its own record first and never recreates a missing one', /get\(ref\(db, `groups\/\$\{gId\}\/members\/\$\{realUid\}`\)\)/.test(ens) && ens.indexOf('mine.exists()') > -1 && ens.indexOf('mine.exists()') < ens.indexOf('await update('));
check('RG3-W04 creation paths use one atomic update (no separate info write)', !/set\(ref\(db, *`groups\/\$\{(code|newCode)\}\/info`/.test(APP) && /buildCreateUpdate\(/.test(APP));
check('RG3-W05 join paths go through the invitation (createGroup/joinGroup/joinAnotherGroup never self-write members/ directly)',
  /_joinWithInvite\(raw, fbUser\.uid, name\)/.test(fn('window.joinGroup')) && /_joinWithInvite\(raw, fbUser\.uid/.test(fn('window.joinAnotherGroup'))
  && !/members\/\$\{myId\}/.test(fn('window.joinGroup')) && !/info`\)\)/.test(fn('window.joinAnotherGroup')));
const tokenLogs = APP.split('\n').filter(l => /console\.(log|warn|error|info)\(/.test(l) && /\btoken\b|inviteUrl|_pendingInviteToken/.test(l));
check('RG3-W06 the invitation token is never logged, never put in localStorage/sessionStorage', tokenLogs.length === 0 && !/(localStorage|sessionStorage)\.setItem\([^)]*(token|invite)/i.test(APP), tokenLogs.join(' | '));
check('RG3-W07 invite link arrives in the #fragment and the address bar is cleaned', /inviteFromLocation\(location\)/.test(APP) && /history\.replaceState\(\{\}, '', location\.pathname\)/.test(APP));
check('RG3-W08 join inputs accept a pasted link (no 6-digit-only maxlength / numeric filter)', !/id="jn-code"[^>]*maxlength="6"/.test(HTML) && !/id="ag-join-code"[^>]*maxlength="6"/.test(HTML) && !/jn-code[\s\S]{0,200}replace\(\/\\D\/g/.test(HTML));
check('RG3-W09 service worker precaches the new module', SW.includes("'/js/group-invites.js'"));

console.log(`\nRG-03 offline: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
