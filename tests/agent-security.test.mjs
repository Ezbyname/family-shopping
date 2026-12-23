// tests/agent-security.test.mjs — Smart Agent API (FS-AGENT-SEC-001/002/003/005), offline.
import { readFileSync, readdirSync } from 'node:fs';
import { runAgentSuite, offlineBackend, PROJECT } from './_agent-harness.mjs';
const { fail } = await runAgentSuite('offline', offlineBackend());
let bad = fail;
const check = (n, ok, d = '') => { if (!ok) bad++; process.stdout.write(`  ${ok ? '✅' : '❌'} ${n}${ok ? '' : ' — ' + d}\n`); };
const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const files = readdirSync(new URL('../api/', import.meta.url)).filter(f => f.endsWith('.js'));

process.stdout.write('\n Source and client\n');
const hits = files.filter(f => /AGENT_API_KEY|AGENT_KEYS|FIREBASE_DATABASE_SECRET/.test(read('api/' + f)));
check('AG-60 no API file refers to the removed credentials', !hits.length, hits.join());
check('AG-61 at most 12 Vercel functions', files.filter(f => !f.startsWith('_')).length <= 12);
const { WEB_API_KEYS } = await import('../api/_firebase-user.js').catch(() => ({}));
const { selectFirebaseConfig } = await import('../js/firebase-env.js');
const prod = selectFirebaseConfig('family-shopping-one.vercel.app').config, iso = selectFirebaseConfig('localhost').config;
check('AG-62 server uses the same public web key per project as the client', !!WEB_API_KEYS && iso.projectId === PROJECT && WEB_API_KEYS[prod.projectId] === prod.apiKey && WEB_API_KEYS[iso.projectId] === iso.apiKey && Object.keys(WEB_API_KEYS).length === 2);
const app = read('app.js'), panel = app.slice(app.indexOf('── Agent token management'));
check('AG-63 key status never claims a connection', !/לא מחובר|מפתח פעיל/.test(panel) && /מפתח נוצר/.test(panel));
check('AG-64 copied setup uses the permanent address in Production', /AGENT_PUBLIC_ENDPOINT\s*=\s*'https:\/\/family-shopping-one\.vercel\.app\/api\/agent'/.test(app) && /FB_ENV\.env === 'production' \? AGENT_PUBLIC_ENDPOINT/.test(panel));
process.exit(bad ? 1 : 0);
