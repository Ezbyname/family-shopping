// tests/deploy-assets.test.mjs — FS-BUG-006, offline. Which tracked files does Vercel receive?
// .vercelignore uses .gitignore syntax, so git itself evaluates it.
import { execFileSync } from 'child_process';
import { readFileSync, existsSync } from 'fs';
import { posix } from 'path';
process.chdir(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').filter(Boolean);
const listed = [...new Set([...git('ls-files', '-c'), ...git('ls-files', '-o', '--exclude-standard', 'api', 'js')])];   // new api/js files too
const ignored = new Set([...git('ls-files', '-c', '-i', '-X', '.vercelignore'), ...git('ls-files', '-o', '-i', '-X', '.vercelignore')]);
const sent = new Set(listed.filter(f => !ignored.has(f)));
let pass = 0, fail = 0;
const t = (name, bad) => { if (bad.length) { fail++; console.log(`  ❌ ${name} — ${bad.slice(0, 8).join(', ')}`); } else { pass++; console.log(`  ✅ ${name}`); } };

const ALLOWED = /^(api\/(_data\/)?[\w-]+\.js|js\/([\w-]+\/)?[\w-]+\.js|\.well-known\/assetlinks\.json|vercel\.json|package\.json|index\.html|app\.js|appinline\.js|styles\.css|sw\.js|sw-killer\.js|manifest\.json|icon-(192|512)\.png|splash\.png)$/;
t('DA-01 only app files are deployed', [...sent].filter(f => !ALLOWED.test(f)));
t('DA-02 tests, docs, rules, scripts, worker and Android sources are not deployed',
  ['tests/search-health.mjs', 'tests/coverage-report.mjs', 'tests/README.md', 'CLAUDE.md', 'firebase-rules.json', 'firebase.json', 'ADMIN_MODE_README.md', 'DEPLOY_PATCHES_SAFE.sh', 'capacitor.config.json', 'docs/CHAIN-ONBOARDING.md', 'android/build.gradle', 'workers/prices/index.js', '.claude/DEPLOYMENT_GUIDE.md'].filter(f => sent.has(f) || !existsSync(f)));

// Everything the app loads must still be deployed.
const read = f => readFileSync(f, 'utf8');
const need = new Set(['vercel.json', 'package.json', '.well-known/assetlinks.json', 'index.html', 'sw.js', 'manifest.json']);
for (const m of read('sw.js').match(/const APP_SHELL = \[([\s\S]*?)\]/)[1].matchAll(/'\/([^']+)'/g)) need.add(m[1]);
for (const m of read('index.html').matchAll(/(?:src|href)="([^"#:]+)"/g)) need.add(m[1].replace(/^\//, '').split('?')[0]);
for (const f of listed.filter(f => /^api\/[^/]+\.js$/.test(f))) need.add(f);
const queue = [...need].filter(f => f.endsWith('.js')), seen = new Set();
while (queue.length) {
  const f = queue.pop(); if (seen.has(f) || !existsSync(f)) continue; seen.add(f); need.add(f);
  for (const m of read(f).matchAll(/(?:from\s*|import\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) queue.push(posix.normalize(posix.join(posix.dirname(f), m[1])));
}
t(`DA-03 all ${need.size} files that the app, service worker and API use are deployed`, [...need].filter(f => !sent.has(f)));
t('DA-04 every module the app imports is in the offline list', [...seen].filter(f => f.startsWith('js/') && read('app.js').includes(`from './${f}'`) && !read('sw.js').includes(`'/${f}'`)));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
