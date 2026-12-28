// tests/account-recovery.test.mjs — code engine of account recovery. Offline, no Firebase.
import { ALPHABET, CODE_LENGTH, DAY, PENDING_KEY, newCode, formatCode, parseCode, sha256, createRecoveryClient, readReply, replaceState, dueReminder, isCutOff } from '../js/account-recovery.js';
import { RECOVERY_TEXT, recoveryText } from '../js/strings-recovery.js';
import { isCode, isHash, replaceState as serverState } from '../api/_recovery.js';
import { readFileSync } from 'node:fs';
let good = 0, bad = 0; const ck = (n, ok, d = '') => { ok ? good++ : bad++; console.log(`  ${ok ? '✅' : '❌'} ${n}${ok ? '' : ' — ' + JSON.stringify(d)}`); };
const root = new URL('..', import.meta.url);

// ── Code ──
const codes = Array.from({ length: 300 }, () => newCode());
ck('C1 28 symbols, all from the alphabet, accepted by the server format', codes.every(c => c.length === CODE_LENGTH && [...c].every(x => ALPHABET.includes(x)) && isCode(c)));
ck('C1 300 codes are all different; every symbol of the alphabet appears', new Set(codes).size === 300 && new Set(codes.join('')).size === 32);
ck('C1 every new code passes its own check', codes.every(c => parseCode(formatCode(c)).code === c));
let missed = 0, tried = 0;
for (const c of codes.slice(0, 20)) for (let i = 0; i < CODE_LENGTH; i++) for (const x of ALPHABET) if (x !== c[i]) { tried++; if (parseCode(c.slice(0, i) + x + c.slice(i + 1)).kind !== 'typo') missed++; }
ck(`C1 any one wrong symbol is found (${tried} cases)`, missed === 0, missed);
missed = 0; tried = 0;
for (const c of codes.slice(0, 60)) for (let i = 0; i < CODE_LENGTH; i++) for (let j = i + 1; j < CODE_LENGTH; j++) if (c[i] !== c[j]) { const a = [...c]; [a[i], a[j]] = [a[j], a[i]]; tried++; if (parseCode(a.join('')).kind !== 'typo') missed++; }
ck(`C1 any two swapped symbols are found (${tried} cases)`, missed === 0, missed);
const c0 = codes[0], g = formatCode(c0);
ck('C2 shown as 4 groups of 7', /^(\w{7}-){3}\w{7}$/.test(g));
ck('C2 lower case, spaces, line breaks, long dashes and direction marks are accepted', [g.toLowerCase(), g.replaceAll('-', ' '), g.replaceAll('-', '\n'), g.replaceAll('-', '–'), `\u200f\u2066${g}\u2069 `].every(x => parseCode(x).code === c0));
ck('C2 six digits, invitation link, empty, short and long are told apart', parseCode('123 456').kind === 'family' && parseCode('https://x/#invite=AbC').kind === 'invite' && parseCode(' - ').kind === 'empty' && parseCode(c0.slice(1)).kind === 'length' && parseCode(c0 + 'A').kind === 'length' && parseCode('0' + c0.slice(1)).kind === 'typo');

// ── Client: a server that is told what to do ──
const box = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), dump: () => [...m.entries()].flat().join('|') }; };
function setup(answers, clock = { t: 1e12 }) { const st = box(), sent = []; const client = createRecoveryClient({ storage: st, idToken: async () => 'TOKEN', now: () => clock.t, send: async (b, tok) => { sent.push({ ...b, tok }); const a = answers.shift(); if (a === 'lost') throw new Error('network'); return a; } }); return { st, sent, client, clock }; }
{
  const { st, sent, client } = setup([{ ok: true }]); const code = newCode(), r = await client.activate('enroll', code, 'u1');
  ck('C6 enrollment sends only the hash', r.ok && sent[0].next === await sha256(code) && isHash(sent[0].next) && sent[0].tok === 'TOKEN' && !JSON.stringify(sent).includes(code) && st.dump() === '');
}
{
  const { st, client } = setup(['lost', 'lost', 'lost', { ok: false, error: 'exists' }]); const code = newCode(), h = await sha256(code);
  ck('lost answer: error, and only the hash waits on the device', (await client.activate('enroll', code, 'u1')).error === 'network' && st.dump().includes(h) && !st.dump().includes(code));
  ck('settled as active when the server has it; for another user nothing happens', client.settle('u2', h) === null && client.settle('u1', h) === 'active' && client.settle('u1', h) === null);
  await client.activate('enroll', code, 'u1'); ck('settled as not active when the server has another', client.settle('u1', 'f'.repeat(64)) === 'not_active');
  await client.activate('replaceComplete', code, 'u1'); ck('settled as not active when the server has none', client.settle('u1', null) === 'not_active');
  ck('a clear refusal leaves nothing behind', (await client.activate('enroll', code, 'u1')).error === 'exists' && st.dump() === '');
}
{
  const { st, sent, client, clock } = setup(['lost', { ok: true, token: 'T1' }, { ok: true, token: 'T2' }]); const old = newCode(), next = await sha256(newCode());
  ck('I2 lost reply: the old code is not stored', (await client.recover(old, next)).error === 'network' && !st.dump().includes(old) && client.interrupted().fresh && client.interrupted().next === next);
  const r = await client.recover(old, await sha256(newCode()));
  ck('I2 retry repeats the same claim and the same next code', r.token === 'T1' && sent[0].claim === sent[1].claim && sent[1].next === next && isHash(sent[0].claim) && sent[0].tok === null);
  ck('the sign-in token is never stored', !st.dump().includes('T1'));
  clock.t += 11 * 60_000; ck('I4 after ten minutes the attempt is no longer fresh', client.interrupted().fresh === false);
  await client.recover(old, await sha256(newCode())); ck('I4 a later attempt is a new request', sent[2].claim !== sent[0].claim); client.forget(); ck('forgotten after success', client.interrupted() === null);
}
{
  const { st, client } = setup([{ ok: false, error: 'invalid' }, { ok: false, error: 'busy' }]); await client.recover(newCode(), 'a'.repeat(64)); ck('refused recovery leaves nothing behind', st.dump() === '');
  await client.recover(newCode(), 'a'.repeat(64)); ck('too many attempts: the request can still be repeated', client.interrupted() !== null);
  st.setItem(PENDING_KEY, '{broken'); ck('damaged record is ignored', client.interrupted() === null && client.settle('u', null) === null);
}
{
  // FS-SEC-REC-RATE-001: the platform in front of our server (firewall limit, time limit) answers in its own format.
  const wall = { error: { code: '429', message: 'Too Many Requests', id: 'fra1::x' } };
  const { st, sent, client } = setup(['lost', readReply(429, wall), { ok: true, token: 'T1' }]); const old = newCode(), next = await sha256(newCode()); await client.recover(old, next);
  const r = await client.recover(old, next); ck('I2 lost reply, then the firewall limit: "too many attempts", and the request stays repeatable', r.error === 'busy' && client.interrupted()?.next === next, [r, st.dump().length]);
  await client.recover(old, next); ck('I2 after the limit the same claim is sent again', sent[2].claim === sent[0].claim && sent[2].next === next);
  ck('platform error without our format: the result is unknown, never "refused"', [readReply(504, { error: { code: '504' } }), readReply(502, null), readReply(403, { error: { code: '403' } }), readReply(200, {})].every(x => x.ok === false && x.error === 'unavailable'));
  ck('our own replies pass unchanged; a server without the operation is told apart', readReply(429, { ok: false, error: 'busy' }).error === 'busy' && readReply(403, { ok: false, error: 'wait', retryAt: 5 }).retryAt === 5 && readReply(200, { ok: true, token: 'T' }).token === 'T' && readReply(404, null).error === 'not_available' && readReply(429, null).error === 'busy');
  ck('the app reads every reply this way', /return readReply\(r\.status, await r\.json\(\)\.catch\(\(\) => null\)\)/.test(readFileSync(new URL('app.js', root), 'utf8')));
}
{
  const full = createRecoveryClient({ storage: { getItem: () => null, setItem() { throw new Error('quota'); }, removeItem() {} }, idToken: async () => 'T', send: async () => { throw new Error('must not be sent'); } });
  ck('storage full: nothing is sent', (await full.recover(newCode(), 'a'.repeat(64))).error === 'storage' && (await full.activate('enroll', newCode(), 'u')).error === 'storage');
}

// ── Times ──
const H = 3_600_000, T0 = 1e12;
ck('P1 same limits on the device and on the server', [0, 72 * H - 1, 72 * H, 240 * H - 1, 240 * H].every(d => replaceState(T0, T0 + d) === serverState({ at: T0 }, T0 + d)) && replaceState(undefined, T0) === 'none' && replaceState(T0, T0 + 72 * H) === 'ready');
const due = o => dueReminder({ now: T0, hasContent: true, ...o }), ago = d => T0 - d * DAY;
ck('M1 first reminder only when there is something to lose', due({}) === 'normal' && due({ hasContent: false }) === null);
ck('M1 then after 7 days, then every 30', due({ state: { last: ago(6.9), shown: 1 } }) === null && due({ state: { last: ago(7), shown: 1 } }) === 'normal' && due({ state: { last: ago(29.9), shown: 2 } }) === null && due({ state: { last: ago(30), shown: 2 } }) === 'normal');
ck('M1 sole member: every 7 days; back to 30 when someone joins', due({ sole: true }) === 'sole' && due({ sole: true, state: { last: ago(7), shown: 5 } }) === 'sole' && due({ sole: true, state: { last: ago(6), shown: 5 } }) === null && due({ state: { last: ago(8), shown: 5 } }) === null);
ck('M1 at most one a day', due({ sole: true, state: { last: ago(.9), shown: 0 } }) === null);
ck('M3 none after enrollment; yearly question; an answer restarts the year', due({ enrolledAt: ago(300) }) === null && due({ enrolledAt: ago(365) }) === 'yearly' && due({ enrolledAt: ago(800), state: { okAt: ago(10), last: ago(10) } }) === null && due({ enrolledAt: ago(400), state: { last: ago(2) } }) === null);
ck('M1 none while a replacement is pending', due({ pending: true }) === null && due({ pending: true, enrolledAt: ago(400) }) === null);
ck('cut-off: earlier sign-in is out, same second and later stay', isCutOff(100, 99) && !isCutOff(100, 100) && !isCutOff(100, 101) && !isCutOff(undefined, 1) && !isCutOff(null, 1));

// ── Texts and source ──
const { he, en } = RECOVERY_TEXT, keys = Object.keys(he), vars = s => (s.match(/\{\w+\}/g) || []).sort().join();
ck('X1 every text exists in both languages with the same parts', keys.length === Object.keys(en).length && keys.every(k => en[k] && vars(he[k]) === vars(en[k])), keys.filter(k => !en[k] || vars(he[k]) !== vars(en[k])));
ck('X1 no Latin words in Hebrew, no Hebrew in English', keys.every(k => !/[A-Za-z]{2,}/.test(he[k].replace(/\{\w+\}|AI/g, '')) && !/[א-ת]/.test(en[k])), keys.filter(k => /[A-Za-z]{2,}/.test(he[k].replace(/\{\w+\}|AI/g, ''))));
const ui = readFileSync(new URL('js/recovery-ui.js', root), 'utf8'), eng = readFileSync(new URL('js/account-recovery.js', root), 'utf8'), app = readFileSync(new URL('app.js', root), 'utf8');
const used = new Set([...`${ui}\n${app}`.matchAll(/(?:\bt|_t|btn|main)\('(\w+)'/g)].map(m => m[1])); ck('X1 every text the screens ask for exists', [...used].every(k => he[k]), [...used].filter(k => !he[k]));
ck('X1 a text comes out with its values', recoveryText()('stOn', { date: '1.1.2027' }) === 'נוצר ב-1.1.2027');
ck('C6 engine and screens never log and never build HTML', !/console\.|innerHTML|insertAdjacentHTML|document\.write/.test(ui + eng));
console.log(`\n${good} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
