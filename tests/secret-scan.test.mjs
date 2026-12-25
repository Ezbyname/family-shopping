// tests/secret-scan.test.mjs — FS-SEC-SCAN-001, offline. All "credentials" are random and built here.
// The commit and push checks use a temporary index and object folder; the repository is not changed.
import { execFileSync, spawnSync } from 'child_process';
import { randomBytes, createHash } from 'crypto';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { scanText, scanDiff } from '../scripts/secret-scan.mjs';
const ROOT = fileURLToPath(new URL('..', import.meta.url)); process.chdir(ROOT);
let pass = 0, fail = 0;
const t = (n, f) => { try { f(); pass++; console.log(`  ✅ ${n}`); } catch (e) { fail++; console.log(`  ❌ ${n} — ${String(e.message).slice(0, 200)}`); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const rnd = n => { for (;;) { const s = [...randomBytes(n)].map(b => chars[b % 62]).join(''); if (/\d/.test(s) && scanText('api_key = "' + s.padEnd(24, 'Qz7') + '"', 'x.js').length) return s; } };
const cases = { 'bypass variable': 'VERCEL_BYPASS=' + rnd(32), 'bypass header': "'x-vercel-protection-bypass': '" + rnd(32) + "'", 'printed example': "console.log('$env:VERCEL_BYPASS=\"" + rnd(32) + "\"')",
  'private key': '-----BEGIN PRIVATE' + ' KEY-----\\n' + rnd(64), 'Google key': 'k: "AI' + 'za' + rnd(35) + '"', GitHub: 'gh' + 'p_' + rnd(36), 'agent key': 'token: "' + randomBytes(32).toString('hex') + '"',
  AWS: 'AK' + 'IA' + 'Q7RZ2MWX9KLP4TVB', Slack: 'https://hooks.slack' + '.com/services/T0A1B2C3D/B4E5F6G7H/' + rnd(24), 'login token': 'ey' + 'J' + rnd(30) + '.ey' + 'J' + rnd(40) + '.' + rnd(40), password: 'password = "' + rnd(28) + '"' };
t(`SS-01 ${Object.keys(cases).length} kinds of credential are found`, () => { for (const [k, v] of Object.entries(cases)) ok(scanText(v, 'x.js').length === 1, `${k}: ${scanText(v, 'x.js').length}`); });
t('SS-02 public web keys, placeholders, synthetic keys and code are not reported', () => { for (const [v, f] of [['apiKey: "AI' + 'za' + rnd(35) + '"', 'js/firebase-env.js'], ['VERCEL_BYPASS=<from your own shell>', 'x'], ["token = 'a1'.repeat(32)", 'x'], ['API_KEY=your_api_key_goes_here_1234567', 'x'], ['const token = process.env.VERY_LONG_TOKEN_NAME_2', 'x'], ['password: resolvePasswordFromSettings', 'x']]) ok(!scanText(v, f).length, v.slice(0, 40)); });
t('SS-03 the same web key in any other file is reported', () => ok(scanText('apiKey: "AI' + 'za' + rnd(35) + '"', 'api/new.js').length === 1, 'not found'));
t('SS-04 only added lines are checked, with the right file and line', () => { const s = 'VERCEL_BYPASS=' + rnd(32), d = h => `diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -5 +7,2 @@\n${h}\n`; ok(!scanDiff(d('-' + s)).length, 'removed line reported'); const r = scanDiff(d('+x\n+' + s)); ok(r.length === 1 && r[0].file === 'a.js' && r[0].line === 8, JSON.stringify(r)); });
const tmp = mkdtempSync(join(tmpdir(), 'fs-scan-'));
try {
  const git = (a, o = {}) => execFileSync('git', a, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...o }).trim(), objects = resolve(git(['rev-parse', '--git-path', 'objects']));
  const who = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const env = { ...process.env, ...who, GIT_INDEX_FILE: join(tmp, 'index'), GIT_OBJECT_DIRECTORY: tmp, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects }, secret = rnd(32);
  const tree = text => { git(['read-tree', 'HEAD'], { env }); const h = git(['hash-object', '-w', '--stdin'], { env, input: text }); git(['update-index', '--add', '--cacheinfo', `100644,${h},notes.txt`], { env }); return git(['write-tree'], { env }); };
  const scan = (mode, input = '') => { const r = spawnSync(process.execPath, ['scripts/secret-scan.mjs', mode], { env, input, encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
  const bad = tree('VERCEL_BYPASS=' + secret + '\n'), s1 = scan('--staged');
  t('SS-05 a commit with a credential is blocked and the value is not printed', () => ok(s1.code === 1 && /notes\.txt:1/.test(s1.out) && !s1.out.includes(secret) && s1.out.includes(createHash('sha256').update(secret).digest('hex').slice(0, 8)), s1.code + ' ' + s1.out.replace(secret, '***')));
  const clean = tree('hello\n'), s2 = scan('--staged'); t('SS-06 a clean commit passes', () => ok(s2.code === 0, s2.out));
  const c1 = git(['commit-tree', bad, '-p', 'HEAD', '-m', 'x'], { env }), c2 = git(['commit-tree', clean, '-p', c1, '-m', 'y'], { env }), z = '0'.repeat(40), s3 = scan('--push', `refs/heads/x ${c2} refs/heads/x ${z}\n`);
  t('SS-07 a push is blocked even if a later commit removed the credential', () => ok(s3.code === 1 && !s3.out.includes(secret), s3.code + ''));
  const s4 = scan('--push', `(delete) ${z} refs/heads/x ${c1}\n`); t('SS-08 deleting a remote branch is allowed', () => ok(s4.code === 0, s4.out)); const s5 = scan('--push', `refs/heads/x ${'1'.repeat(40)} refs/heads/x ${z}\n`); t('SS-09 if the scan cannot run, the push stops', () => ok(s5.code === 2, s5.code + ''));
} finally { rmSync(tmp, { recursive: true, force: true }); }
t('SS-10 hooks and CI call the scanner', () => { ok(/--staged/.test(readFileSync('.githooks/pre-commit', 'utf8')) && /--push/.test(readFileSync('.githooks/pre-push', 'utf8')) && /secret-scan\.mjs/.test(readFileSync('.github/workflows/secret-scan.yml', 'utf8')), 'missing'); });
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
