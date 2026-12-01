// tests/firebase-env.test.mjs — RG-07: exact-host Firebase environment selection (fail closed).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { selectFirebaseConfig, configConsistent, HOST_ENV, PROD_PROJECT_ID } from '../js/firebase-env.js';

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ✅ ' + name); } catch (e) { fail++; console.log('  ❌ ' + name + ' — ' + e.message); } };
console.log('\n── Suite RG-07 — Firebase environment selection ──');

const PROD_HOST = 'family-shopping-one.vercel.app';
const ISO_HOST = 'family-shopping-git-rg07-isolated-ezbynames-projects.vercel.app';
const APP = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const SW = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

t('ENV-01 Production host → Production project, byte-identical to the 3.2.7 hard-coded config', () => {
  const r = selectFirebaseConfig(PROD_HOST);
  assert.equal(r.env, 'production');
  assert.deepEqual({ ...r.config }, {
    apiKey: 'AIzaSyC_D-qyOz_N8EkvYUMmt3TAgpi5P9q7sTw', authDomain: 'family-shopping-list-7ad33.firebaseapp.com',
    databaseURL: 'https://family-shopping-list-7ad33-default-rtdb.europe-west1.firebasedatabase.app',
    projectId: 'family-shopping-list-7ad33', storageBucket: 'family-shopping-list-7ad33.firebasestorage.app',
    messagingSenderId: '844977987151', appId: '1:844977987151:web:09ca0aefa9b9727318543a' });
});
t('ENV-02 isolated Preview alias and local dev → isolated test project, never Production', () => {
  for (const h of [ISO_HOST, 'localhost', '127.0.0.1']) {
    const r = selectFirebaseConfig(h);
    assert.equal(r.config.projectId, 'fs-rg04-a-a4e862', h);
    assert.ok(!JSON.stringify(r.config).includes(PROD_PROJECT_ID), h);
  }
});
t('ENV-03 every other host fails closed (other Previews, look-alikes, suffix/prefix tricks, empty)', () => {
  for (const h of ['', 'family-shopping.vercel.app', 'family-shopping-iz8n25wse-ezbynames-projects.vercel.app',
    'family-shopping-git-main-ezbynames-projects.vercel.app', 'evil.family-shopping-one.vercel.app', 'family-shopping-one.vercel.app.evil.com',
    'FAMILY-SHOPPING-ONE.VERCEL.APP', 'localhost.evil.com', 'constructor', '__proto__', 'toString', undefined, null])
    assert.equal(selectFirebaseConfig(h), null, String(h));
});
t('ENV-04 inconsistent configs are rejected (mixed project / db host / authDomain)', () => {
  const ok = selectFirebaseConfig(PROD_HOST).config;
  assert.equal(configConsistent(ok), true);
  assert.equal(configConsistent({ ...ok, databaseURL: 'https://fs-rg04-a-a4e862-default-rtdb.europe-west1.firebasedatabase.app' }), false);
  assert.equal(configConsistent({ ...ok, authDomain: 'fs-rg04-a-a4e862.firebaseapp.com' }), false);
  assert.equal(configConsistent({ ...ok, appId: '1:225441107403:web:9bc5e14a2edd9db870fa4e' }), false);
  assert.equal(configConsistent(null), false);
});
t('ENV-05 host table is exact and frozen; only one host maps to Production', () => {
  assert.ok(Object.isFrozen(HOST_ENV));
  assert.deepEqual(Object.entries(HOST_ENV).filter(([, e]) => e === 'production').map(([h]) => h), [PROD_HOST]);
});
t('ENV-06 app.js has no hard-coded Firebase config and fails closed before initializeApp', () => {
  assert.ok(!/apiKey\s*:\s*["']AIza/.test(APP), 'hard-coded apiKey remains in app.js');
  const sel = APP.indexOf('selectFirebaseConfig(location.hostname)'), guard = APP.indexOf('if (!FB_ENV)'), init = APP.indexOf('initializeApp(FB)');
  assert.ok(sel > 0 && guard > sel && init > guard, 'selection → guard → initializeApp order');
  assert.ok(/throw new Error\('\[firebase-env\]/.test(APP.slice(guard, init)), 'guard throws');
});
t('ENV-07 service worker precaches the environment module (offline start)', () => {
  assert.ok(SW.includes("'/js/firebase-env.js'"));
});

console.log(`\n  ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
