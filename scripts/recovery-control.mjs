// scripts/recovery-control.mjs — Owner's switch for account recovery (3.2.11). Local use only; never deployed.
//
//   node scripts/recovery-control.mjs <projectId> status
//   node scripts/recovery-control.mjs <projectId> <enroll|recover|both> <off|list|all>  [--apply]
//   node scripts/recovery-control.mjs <projectId> <allow|deny> <uid>                    [--apply]
//
// Access token from the environment: GT=$(gcloud auth print-access-token --configuration=<the project's configuration>).
// Without --apply it only shows what would change. It writes recoveryRollout and nothing else, prints counts only,
// and does not touch users, families, codes or cut-offs: revoked devices stay revoked when recovery is off.
const PROJECTS = { 'fs-rg04-a-a4e862': '225441107403', 'family-shopping-list-7ad33': '844977987151' };
const [project, what, value, ...rest] = process.argv.slice(2), apply = rest.includes('--apply');
const stop = (m, c = 2) => { console.error(m); process.exit(c); };
if (!Object.hasOwn(PROJECTS, project || '')) stop(`first argument: one of ${Object.keys(PROJECTS).join(', ')}`);
if (!process.env.GT) stop('GT (access token) is missing');
const DB = process.env.RECOVERY_CONTROL_EMULATOR || `https://${project}-default-rtdb.europe-west1.firebasedatabase.app`, emulator = !!process.env.RECOVERY_CONTROL_EMULATOR;
if (emulator && !/^http:\/\/127\.0\.0\.1:\d+$/.test(DB)) stop('emulator address must be local');
const H = { Authorization: `Bearer ${process.env.GT}`, 'Content-Type': 'application/json' }, q = emulator ? `?ns=${project}-default-rtdb` : '';
const call = async (method, path, body) => { const r = await fetch(`${DB}/${path}.json${q}`, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) }); if (!r.ok) stop(`${method} ${path}: ${r.status}`, 1); return r.json(); };

if (!emulator) {   // the live project number must match, whatever the name says
  const p = await (await fetch(`https://cloudresourcemanager.googleapis.com/v1/projects/${project}`, { headers: { Authorization: H.Authorization }, signal: AbortSignal.timeout(20_000) })).json();
  if (p.projectId !== project || p.projectNumber !== PROJECTS[project]) stop('project identity check failed', 3);
}
const now = await call('GET', 'recoveryRollout') || {};
const show = r => `enroll=${r.enroll || 'off'} recover=${r.recover || 'off'} allowed=${Object.values(r.allow || {}).filter(v => v === true).length}`;
let change;
if (what === 'status') {
  const [active, cut, open, codes] = await Promise.all(['userRecovery', 'sessionCutoff', 'recoveryReplace', 'recoveryCodes'].map(p => call('GET', p)));
  const list = Object.values(codes || {}), hour = Date.now() - 3_600_000;
  console.log(`${project}: ${show(now)}`);
  console.log(`users with a code: ${Object.keys(active || {}).length} · users who recovered: ${Object.keys(cut || {}).length} · replacements pending: ${Object.keys(open || {}).length}`);
  console.log(`recoveries: ${list.filter(c => c.usedAt).length} · in the last hour: ${list.filter(c => c.usedAt > hour).length} · codes without an owner record: ${Object.values(codes || {}).filter(c => !c.usedAt && !(active || {})[c.uid]).length}`);
  process.exit(0);
} else if (['enroll', 'recover', 'both'].includes(what) && ['off', 'list', 'all'].includes(value)) change = Object.fromEntries((what === 'both' ? ['enroll', 'recover'] : [what]).map(k => [k, value]));
else if (['allow', 'deny'].includes(what) && /^[A-Za-z0-9]{20,64}$/.test(value || '')) change = { [`allow/${value}`]: what === 'allow' ? true : null };
else stop('see the usage at the top of this file');
console.log(`${project} now: ${show(now)}`);
if (!apply) { console.log(`would change: ${Object.keys(change).map(k => k.startsWith('allow/') ? `${what} one user` : `${k}=${change[k]}`).join(', ')} (add --apply)`); process.exit(0); }
await call('PATCH', 'recoveryRollout', change);
console.log(`${project} after: ${show(await call('GET', 'recoveryRollout') || {})}`);
