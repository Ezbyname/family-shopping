#!/usr/bin/env node
// scripts/secret-scan.mjs — FS-SEC-SCAN-001. Stops a credential before it reaches Git or GitHub.
//   node scripts/secret-scan.mjs --staged   lines about to be committed   (.githooks/pre-commit)
//   node scripts/secret-scan.mjs --push     every commit about to be sent (.githooks/pre-push)
//   node scripts/secret-scan.mjs            all tracked files             (CI)
// Never prints a value: only file, line, rule and a short fingerprint.
// Exit 0 = clean, 1 = found, 2 = the scan could not run (treated as a failure by the hooks).
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { pathToFileURL } from 'url';

const RULES = [
  ['private key',            /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\n|\s)*([A-Za-z0-9+/=]{40,})/g],
  ['Google API key',         /\b(AIza[0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])/g],
  ['GitHub token',           /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ['AI provider key',        /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,})/g],
  ['AWS access key',         /\b(AKIA[0-9A-Z]{16})\b/g],
  ['Slack token or webhook', /(xox[abprs]-[A-Za-z0-9-]{20,}|hooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]{16,})/g],
  ['Vercel token',           /\b(vc[pkrai]_[A-Za-z0-9]{24,})/g],
  ['signed login token',     /\b(eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{20,})/g],
  ['protection bypass',      /bypass[\w-]*["'`]?\s*[=:,]\s*\\?["'`]?([A-Za-z0-9]{32})(?![A-Za-z0-9])/gi],
  ['named credential',       /(?:secret|token|passw(?:or)?d|api[_-]?key|credential)[\w-]*["'`]?\s*[=:]\s*\\?["'`]?([A-Za-z0-9_+/=-]{24,})/gi],
];
// Public by design: Firebase web keys identify a project and grant nothing (access = database rules).
const PUBLIC_WEB_KEY_FILES = /^(js\/firebase-env\.js|api\/_firebase-user\.js|tests\/)/;
// Known, reviewed values, by SHA-256. Add a value here only after checking that it is not a credential.
const ALLOWED = new Set([]);
// Credentials that leaked once. Always refused, in any form, although they are revoked.
const REVOKED = new Set(['6b2f31e60ed082bfe2f5dd7a2313be8aca6f22a040d6bb09c937bffcef22473d']);

const sha = v => createHash('sha256').update(v).digest('hex');
function entropy(s) { const n = {}; for (const c of s) n[c] = (n[c] || 0) + 1; return -Object.values(n).reduce((a, x) => a + x / s.length * Math.log2(x / s.length), 0); }
/** Placeholders, code and synthetic test values are not credentials. */
function looksReal(v) {
  if (/test|fake|synth|example|dummy|sample|placeholder|your|xxxx|0{8}|1234567|abcdef/i.test(v)) return false;
  return /\d/.test(v) && /[A-Za-z]/.test(v) && entropy(v) >= 3.4;
}

/** @returns {{file,line,rule,fingerprint}[]} */
export function scanText(text, file = '', lineOf = n => n) {
  const out = [], add = (index, rule, value) => {
    const h = sha(value); if (ALLOWED.has(h)) return;
    const line = lineOf(text.slice(0, index).split('\n').length);
    if (!out.some(o => o.line === line && o.fingerprint === h.slice(0, 8))) out.push({ file, line, rule, fingerprint: h.slice(0, 8) });
  };
  for (const m of text.matchAll(/[A-Za-z0-9]{32}/g)) if (REVOKED.has(sha(m[0]))) add(m.index, 'revoked credential', m[0]);
  for (const [rule, re] of RULES) for (const m of text.matchAll(re)) {
    if (m[1].startsWith('AIza') && PUBLIC_WEB_KEY_FILES.test(file)) continue;
    if (looksReal(m[1])) add(m.index, rule, m[1]);
  }
  return out;
}

/** Scans only the ADDED lines of a `git diff -U0` / `git log -p -U0` text. */
export function scanDiff(diff) {
  const out = []; let file = '', next = 0, buf = [], nums = [];
  const flush = () => { if (buf.length) out.push(...scanText(buf.join('\n'), file, n => nums[n - 1])); buf = []; nums = []; };
  let inHunk = false;
  for (const l of diff.split('\n')) {
    if (l.startsWith('diff --git ')) { flush(); inHunk = false; file = ''; }
    else if (!inHunk && l.startsWith('+++ ')) file = l.slice(4).replace(/^"?b\//, '').replace(/"$/, '').trim();
    else if (l.startsWith('@@ ')) { flush(); inHunk = true; next = Number(l.match(/\+(\d+)/)?.[1] || 1); }
    else if (inHunk && l.startsWith('+')) { buf.push(l.slice(1)); nums.push(next++); }
  }
  flush(); return out;
}

const git = (args, input) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 29, input, stdio: ['pipe', 'pipe', 'pipe'] });
const DIFF = ['--no-color', '--no-ext-diff', '--no-textconv', '-U0'];

function run(mode) {
  if (mode === '--staged') return scanDiff(git(['diff', '--cached', ...DIFF]));
  if (mode === '--push') {
    const found = [];
    for (const l of readFileSync(0, 'utf8').split('\n').filter(Boolean)) {   // <ref> <sha> <remote ref> <remote sha>
      const local = l.split(' ')[1]; if (/^0+$/.test(local)) continue;        // branch deletion
      // -m: a merge commit's own changes are scanned too.
      found.push(...scanDiff(git(['log', '-p', '-m', '--format=', ...DIFF, local, '--not', '--remotes'])));
    }
    return found;
  }
  const found = [];
  for (const file of git(['ls-files', '-z']).split('\0').filter(Boolean)) {
    let b; try { b = readFileSync(file); } catch { continue; }                // submodule entry or deleted file
    if (!b.subarray(0, 8000).includes(0)) found.push(...scanText(b.toString('utf8'), file));
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const found = run(process.argv[2]);
    for (const f of found) console.error(`BLOCKED  ${f.file}:${f.line}  ${f.rule}  (fingerprint ${f.fingerprint}, value not shown)`);
    if (found.length) console.error('\nRemove the value and read it from an environment variable. If it was ever pushed, revoke it.');
    else console.log('Secret scan: clean.');
    process.exit(found.length ? 1 : 0);
  } catch (e) { console.error('Secret scan could not run: ' + String(e.message).split('\n')[0]); process.exit(2); }
}
