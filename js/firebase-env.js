// js/firebase-env.js — RG-07 (3.2.8): select the Firebase client project from the EXACT page host.
//
// One artifact serves every environment; only the host decides which Firebase project the
// browser talks to:
//   - the Production host                      → Production project
//   - the dedicated isolated Preview alias     → isolated test project (fs-rg04-a-a4e862)
//   - local development (localhost/127.0.0.1)  → isolated test project (never Production)
//   - ANY other host (other Previews, unknown) → null: the app must not start (fail closed)
// Promoting the isolated Preview deployment cannot carry the test project into Production:
// on the Production host this module returns the Production project.
// Web API keys and app ids are public identifiers, not secrets. No credential lives here.

export const PROD_PROJECT_ID = 'family-shopping-list-7ad33';

const PROD = Object.freeze({
  apiKey: 'AIzaSyC_D-qyOz_N8EkvYUMmt3TAgpi5P9q7sTw',
  authDomain: 'family-shopping-list-7ad33.firebaseapp.com',
  databaseURL: 'https://family-shopping-list-7ad33-default-rtdb.europe-west1.firebasedatabase.app',
  projectId: 'family-shopping-list-7ad33',
  storageBucket: 'family-shopping-list-7ad33.firebasestorage.app',
  messagingSenderId: '844977987151',
  appId: '1:844977987151:web:09ca0aefa9b9727318543a',
});

const ISOLATED_TEST = Object.freeze({
  apiKey: 'AIzaSyBVML2VaLAzkelxK3SlfI_i5ep6V4W95ks',
  authDomain: 'fs-rg04-a-a4e862.firebaseapp.com',
  databaseURL: 'https://fs-rg04-a-a4e862-default-rtdb.europe-west1.firebasedatabase.app',
  projectId: 'fs-rg04-a-a4e862',
  storageBucket: 'fs-rg04-a-a4e862.firebasestorage.app',
  messagingSenderId: '225441107403',
  appId: '1:225441107403:web:9bc5e14a2edd9db870fa4e',
});

/** Exact host → environment. No suffix/substring matching. */
export const HOST_ENV = Object.freeze({
  'family-shopping-one.vercel.app': 'production',
  'family-shopping-git-main-ezbynames-projects.vercel.app': 'production',
  'family-shopping-git-rg07-isolated-ezbynames-projects.vercel.app': 'isolated-preview',
  'localhost': 'local',
  '127.0.0.1': 'local',
});

const CONFIG_BY_ENV = Object.freeze({ production: PROD, 'isolated-preview': ISOLATED_TEST, local: ISOLATED_TEST });

/** Internal consistency: every field must name the same project, or the config is rejected. */
export function configConsistent(c) {
  if (!c || typeof c.projectId !== 'string' || !/^[a-z0-9-]{6,30}$/.test(c.projectId)) return false;
  let dbHost = '';
  try { dbHost = new URL(c.databaseURL).host; } catch (_) { return false; }
  return c.authDomain === `${c.projectId}.firebaseapp.com`
    && dbHost === `${c.projectId}-default-rtdb.europe-west1.firebasedatabase.app`
    && typeof c.appId === 'string' && c.appId.startsWith(`1:${c.messagingSenderId}:web:`)
    && typeof c.apiKey === 'string' && c.apiKey.length > 20;
}

/**
 * @param {string} hostname  location.hostname
 * @returns {{env:string, config:object}|null}  null = unknown/inconsistent → do not start
 */
export function selectFirebaseConfig(hostname) {
  const env = Object.prototype.hasOwnProperty.call(HOST_ENV, hostname) ? HOST_ENV[hostname] : null;
  if (!env) return null;
  const config = CONFIG_BY_ENV[env];
  if (!configConsistent(config)) return null;
  // Production project only on the Production host; the test project never on it.
  if ((env === 'production') !== (config.projectId === PROD_PROJECT_ID)) return null;
  return { env, config };
}
