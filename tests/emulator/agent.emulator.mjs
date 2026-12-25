// tests/emulator/agent.emulator.mjs — the Smart Agent cases on the REAL Realtime Database rules engine.
// Local emulator only. Usage: AGENT_EMULATOR_HOST=127.0.0.1:9311 AGENT_RULES=<rules file> node tests/emulator/agent.emulator.mjs
import { readFileSync } from 'node:fs';
import { runAgentSuite, seed } from '../_agent-harness.mjs';
const HOST = process.env.AGENT_EMULATOR_HOST || '127.0.0.1:9311', NS = 'demo-agent-default-rtdb';
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(HOST)) { console.error('REFUSED: local emulator only'); process.exit(3); }
const RULES = readFileSync(process.env.AGENT_RULES || new URL('../../firebase-rules.json', import.meta.url), 'utf8');
const realFetch = globalThis.fetch, owner = { Authorization: 'Bearer owner' };
const url = (p, q = '') => `http://${HOST}/${p}.json?ns=${NS}${q}`;
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
for (let i = 0; ; i++) { try { await realFetch(url('')); break; } catch (e) { if (i > 80) { console.error('NOT VERIFIED: emulator unavailable'); process.exit(2); } await new Promise(r => setTimeout(r, 250)); } }
const put = await realFetch(url('.settings/rules'), { method: 'PUT', headers: owner, body: RULES });
if (!put.ok) { console.error('ABORT: rules rejected', put.status); process.exit(4); }
const tokens = new Map();
const { fail } = await runAgentSuite(process.env.AGENT_LABEL || 'emulator', {
  reset: async () => { await realFetch(url(''), { method: 'PUT', headers: owner, body: JSON.stringify(seed()) }); },
  dump: async () => (await realFetch(url(''), { headers: owner })).json(),
  removeMember: async (g, uid) => { await realFetch(url(`groups/${g}/members/${uid}`), { method: 'DELETE', headers: owner }); },
  set: async (segs, v) => { await realFetch(url(segs.map(encodeURIComponent).join('/')), { method: 'PUT', headers: owner, body: JSON.stringify(v) }); },
  idTokenFor(uid) {
    if (!tokens.has(uid)) { const n = Math.floor(Date.now() / 1000); tokens.set(uid, `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: uid, user_id: uid, aud: 'demo-agent', iss: 'https://securetoken.google.com/demo-agent', iat: n - 5, auth_time: n - 5, exp: n + 3600, firebase: { sign_in_provider: 'custom', identities: {} } })}.`); }
    return tokens.get(uid);
  },
  request: ({ method, segs, body, uid, headers: h }) => realFetch(url(segs.map(encodeURIComponent).join('/'), uid === null ? '' : `&auth=${tokens.get(uid)}`),
    { method, headers: { ...(uid === null ? owner : {}), ...Object.fromEntries(['x-firebase-etag', 'if-match'].filter(k => h.get(k)).map(k => [k, h.get(k)])) }, body: body === undefined ? undefined : JSON.stringify(body) }),
});
process.exit(fail ? 1 : 0);
