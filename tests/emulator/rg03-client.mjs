// tests/emulator/rg03-client.mjs — RG3-C: the REAL app.js group functions (3.2.8 working copy AND
// cached baseline 3.2.7 = b9b437d) executed with the REAL Firebase JS SDK 10.12.0 against the
// candidate rules on the local emulator. Loaded by rg03-groups.emulator.mjs (not run directly).
import { readFileSync } from 'node:fs';

export async function run(H) {
  const { sdk, t, own, same, HOST, PROJECT, NS, ROOT, now, HOUR, ids, groups, inv, tok, issue, execSync } = H;
  const { ALICE, BOB, DAVE, EVE } = ids, { G1, G2 } = groups;
  const CUR_APP = readFileSync(new URL('app.js', ROOT), 'utf8');
  const BASE_APP = execSync('git show b9b437d:app.js', { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
  const gi = await import(new URL('js/group-invites.js', ROOT));

  function extract(src, re, label, suffix = '') {
    const all = [...src.matchAll(new RegExp(re.source, 'g'))]; if (!all.length) throw new Error('not found: ' + label);
    const start = all[all.length - 1].index; let i = src.indexOf('{', src.indexOf(')', start)), d = 0;
    for (; i < src.length; i++) { if (src[i] === '{') d++; else if (src[i] === '}' && --d === 0) return src.slice(start, i + 1) + suffix; }
    throw new Error('unbalanced ' + label);
  }
  const fnSrc = (s, n) => extract(s, new RegExp(`(async\\s+)?function\\s+${n}\\s*\\(`), n);
  const winSrc = (s, n) => extract(s, new RegExp(`window\\.${n}\\s*=\\s*(async\\s+)?function\\s*\\(`), n, ';');
  let appN = 0;
  function clientDb(uid) {
    const app = sdk.initializeApp({ projectId: PROJECT, databaseURL: `http://${HOST}?ns=${NS.cand}` }, `rg3c-${appN++}`);
    const db = sdk.getDatabase(app);
    sdk.connectDatabaseEmulator(db, HOST.split(':')[0], Number(HOST.split(':')[1]), { mockUserToken: { sub: uid, user_id: uid } });
    return db;
  }
  /** Load the named functions from a real app.js source into a stub browser context. */
  function client(src, uid, { win = [], fns = [], state = {}, inputs = {} } = {}) {
    const toasts = [], logs = [], calls = { connect: 0, switchGroup: [], shares: [] };
    const els = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, { value: v, focus() {}, classList: { add() {}, remove() {} } }]));
    const log = (...a) => logs.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
    const ctx = {
      db: clientDb(uid), ref: sdk.ref, set: sdk.set, get: sdk.get, update: sdk.update, remove: sdk.remove, push: sdk.push,
      myId: uid, myName: 'SYN', groupId: '', groupName: '', myProfile: {}, myGroups: {}, _membershipOk: false, ...state,
      waitForAuthReady: async () => ({ uid }), saveLocal() {}, connectToGroup() { calls.connect++; }, upsertUserProfile: async () => {},
      closeOL2() {}, switchGroup: async g => { calls.switchGroup.push(g); }, toast: m => toasts.push(m),
      normalizeName: s => String(s || '').trim().toLowerCase(), localStorage: { setItem() {}, getItem() { return null; } },
      console: { log, warn: log, error: log, info: log }, setTimeout, Promise, Date, JSON, Error, Object, String, Math, Array,
      document: { getElementById: id => els[id] || null, createElement: () => ({ style: {}, remove() {} }), body: { appendChild() {}, removeChild() {} } },
      location: { origin: 'https://app.example' },
      navigator: { share: async d => { calls.shares.push(d); } , clipboard: { writeText: async () => {} } },
      ...gi, window: {},
    };
    const consts = (src.match(/^const _isDenied = [^\n]+/m) || [''])[0];   // real helper from the same source (3.2.8 only)
    const code = [consts, ...fns.map(n => fnSrc(src, n)), ...win.map(n => winSrc(src, n))].join('\n');
    const ret = `({ ${fns.join(', ')} })`;
    const f = new Function('ctx', `with (ctx) {\n${code}\nreturn ${ret};\n}`)(ctx);
    return { ctx, f, w: ctx.window, toasts, logs, calls, els };
  }
  const noToken = (logs, token) => !logs.some(l => l.includes(token));
  const CUR = { win: ['createGroup', 'joinGroup', 'joinAnotherGroup', 'createAnotherGroup', 'copyCode'], fns: ['_createGroupAtomic', '_joinWithInvite', 'ensureGroupMembership'] };
  const BASE = { win: ['createGroup', 'joinGroup', 'joinAnotherGroup', 'createAnotherGroup'], fns: ['_showDuplicateMemberDialog', 'ensureGroupMembership'] };
  const U = n => `${n}Uid`.padEnd(28, '0');
  const NEW1 = U('newone'), NEW2 = U('newtwo'), NEW3 = U('newthree'), OLD1 = U('oldclient');

  await t('RG3-C01', 'REAL 3.2.8 createGroup + SDK: one atomic update creates info + own member record (no orphan step), connects', async () => {
    const c = client(CUR_APP, NEW1, { ...CUR, inputs: { 'cn-name': 'Nina', 'cn-group': 'NewFam' } });
    await c.w.createGroup();
    const g = c.ctx.groupId, grp = g ? (await own(`groups/${g}`)).json : null;
    return { ok: /^\d{6}$/.test(g) && grp?.info?.name === 'NewFam' && grp?.members?.[NEW1]?.id === NEW1 && c.calls.connect === 1 && c.toasts.length === 0,
      detail: `group=${g} info=${!!grp?.info} member=${!!grp?.members?.[NEW1]} toasts=${JSON.stringify(c.toasts)}` };
  });
  let link1;
  await t('RG3-C02', 'REAL 3.2.8 copyCode + SDK: new single-use invite (22-char CSPRNG token, ≤72h) shared ONLY in the #fragment; token never logged', async () => {
    const c = client(CUR_APP, ALICE, { ...CUR, state: { groupId: G1, groupName: 'SynFamily' } });
    await c.w.copyCode();
    link1 = c.calls.shares[0]?.url || '';
    const m = link1.match(/^https:\/\/app\.example\/#invite=([A-Za-z0-9_-]{22})$/);
    const rec = m ? (await own(`groupInvites/${m[1]}`)).json : null;
    return { ok: !!m && !link1.includes('?') && rec?.g === G1 && rec?.by === ALICE && rec.exp > Date.now() && rec.exp <= Date.now() + 72 * HOUR + 60_000 && !rec.usedBy && noToken(c.logs, m[1]),
      detail: `link=${link1.replace(/=.*/, '=<token>')} record=${rec ? Object.keys(rec).sort().join('+') : null} tokenInLogs=${m ? !noToken(c.logs, m[1]) : '?'}` };
  });
  await t('RG3-C03', 'REAL 3.2.8 joinGroup + SDK with the shared link: joins G1 atomically, invite consumed, token cleared from the input, never logged', async () => {
    const c = client(CUR_APP, NEW2, { ...CUR, inputs: { 'jn-name': 'Noa', 'jn-code': link1 } });
    await c.w.joinGroup();
    const token = link1.split('#invite=')[1];
    const mem = (await own(`groups/${G1}/members/${NEW2}`)).json, used = (await own(`groupInvites/${token}/usedBy`)).json;
    return { ok: c.ctx.groupId === G1 && mem?.invite === token && used === NEW2 && c.els['jn-code'].value === '' && c.calls.connect === 1 && noToken(c.logs, token),
      detail: `group=${c.ctx.groupId} member=${!!mem} usedBy=${used === NEW2} inputCleared=${c.els['jn-code'].value === ''} toasts=${JSON.stringify(c.toasts)}` };
  });
  await t('RG3-C04', 'REAL 3.2.8 joinGroup: six-digit code and old ?join= link refused with the "ask for a new invitation" message; nothing written', async () => {
    const r = [];
    for (const v of [G1, 'https://family-shopping-one.vercel.app/?join=111111']) {
      const c = client(CUR_APP, NEW3, { ...CUR, inputs: { 'jn-name': 'X', 'jn-code': v } });
      await c.w.joinGroup(); r.push(c.toasts[0] === gi.INVITE_MSG.legacy && c.ctx.groupId === '');
    }
    return { ok: r.every(Boolean) && (await own(`groups/${G1}/members/${NEW3}`)).json === null, detail: `legacy handled=${r.join(',')}` };
  });
  await t('RG3-C05', 'REAL 3.2.8 joinGroup: used, expired, revoked and malformed invites → controlled Hebrew messages; nothing written', async () => {
    const tExp = tok(), tRev = tok();
    await own(''); await H.q('PUT', `groupInvites/${tExp}`, { who: 'owner', body: inv(G1, ALICE, now - 1000) });
    await issue(ALICE, tRev, inv(G1, ALICE)); await H.q('DELETE', `groupInvites/${tRev}`, { who: BOB });
    const cases = [[link1, 'used'], [`https://app.example/#invite=${tExp}`, 'expired'], [`https://app.example/#invite=${tRev}`, 'missing'], ['https://app.example/#invite=abc', 'invalid']];
    const res = [];
    for (const [v, k] of cases) {
      const c = client(CUR_APP, NEW3, { ...CUR, inputs: { 'jn-name': 'X', 'jn-code': v } });
      await c.w.joinGroup(); res.push(`${k}:${c.toasts[0] === gi.INVITE_MSG[k] && c.ctx.groupId === ''}`);
    }
    return { ok: res.every(x => x.endsWith('true')) && (await own(`groups/${G1}/members/${NEW3}`)).json === null, detail: res.join(' ') };
  });
  await t('RG3-C06', 'REAL 3.2.8 ensureGroupMembership: refreshes an existing record; for a removed member it writes NOTHING and asks for a new invitation', async () => {
    const a = client(CUR_APP, ALICE, { ...CUR, state: { myName: 'A' } });
    await a.f.ensureGroupMembership(G1, 'SynFamily');
    const e = client(CUR_APP, EVE, { ...CUR, state: { myName: 'E' } });
    await e.f.ensureGroupMembership(G1, 'SynFamily');
    const rec = (await own(`groups/${G1}/members/${ALICE}`)).json, eve = (await own(`groups/${G1}/members/${EVE}`)).json;
    return { ok: a.ctx._membershipOk === true && rec?.displayName === 'A' && e.ctx._membershipOk === false && eve === null && e.toasts.includes(gi.INVITE_MSG.lost),
      detail: `member refreshed=${a.ctx._membershipOk} | removed: written=${eve !== null} toast=${JSON.stringify(e.toasts)}` };
  });
  await t('RG3-C07', 'REAL 3.2.8 joinAnotherGroup (invite) + createAnotherGroup (atomic) + switching: multi-group member joins G1, creates a group, switches to both', async () => {
    const tk = tok(); await issue(ALICE, tk, inv(G1, ALICE));
    const c = client(CUR_APP, DAVE, { ...CUR, state: { groupId: G2, myName: 'D' }, inputs: { 'ag-join-code': `https://app.example/#invite=${tk}`, 'ag-create-name': 'DaveTwo' } });
    await c.w.joinAnotherGroup();
    await c.w.createAnotherGroup();
    const created = c.calls.switchGroup[1], grp = created ? (await own(`groups/${created}`)).json : null;
    const readBoth = [await H.q('GET', `groups/${G1}/items`, { who: DAVE }), await H.q('GET', `groups/${G2}/items`, { who: DAVE })];
    return { ok: c.calls.switchGroup[0] === G1 && (await own(`groups/${G1}/members/${DAVE}`)).json?.invite === tk && grp?.members?.[DAVE] && grp?.info?.name === 'DaveTwo' && readBoth.every(r => r.status === 200),
      detail: `switched=${c.calls.switchGroup.join(',')} createdHasOwnMember=${!!grp?.members?.[DAVE]} reads=${readBoth.map(r => r.status).join(',')} toasts=${JSON.stringify(c.toasts)}` };
  });
  await t('RG3-C08', 'CACHED 3.2.7 client (b9b437d) + SDK: existing member keeps access (ensureGroupMembership, items); create/join/join-another/create-another fail with existing controlled toasts; no orphan; no bypass', async () => {
    const m = client(BASE_APP, ALICE, { ...BASE, state: { myName: 'A' } });
    await m.f.ensureGroupMembership(G1, 'SynFamily');
    const item = await sdk.push(sdk.ref(m.ctx.db, `groups/${G1}/items`), { name: 'FromOldClient' }).then(() => 200, () => 401);
    const cr = client(BASE_APP, OLD1, { ...BASE, inputs: { 'cn-name': 'Old', 'cn-group': 'OldFam' } }); await cr.w.createGroup();
    const orphan = cr.ctx.groupId ? (await own(`groups/${cr.ctx.groupId}`)).json : 'no-code';
    const jn = client(BASE_APP, OLD1, { ...BASE, inputs: { 'jn-name': 'A', 'jn-code': G1 } }); await jn.w.joinGroup();
    const ja = client(BASE_APP, OLD1, { ...BASE, inputs: { 'ag-join-code': G1 } }); await ja.w.joinAnotherGroup();
    const ca = client(BASE_APP, OLD1, { ...BASE, inputs: { 'ag-create-name': 'OldTwo' } }); await ca.w.createAnotherGroup();
    const ev = client(BASE_APP, EVE, { ...BASE, state: { myName: 'E' } }); await ev.f.ensureGroupMembership(G1, 'SynFamily');
    const anyOld = JSON.stringify((await own('groups')).json).includes(OLD1) || (await own(`groups/${G1}/members/${EVE}`)).json !== null;
    const ok = m.ctx._membershipOk === true && item === 200 && orphan === null && cr.toasts[0] === 'לא הצלחנו ליצור קבוצה — בדוק חיבור והרשאות'
      && /אין גישה/.test(jn.toasts[0] || '') && /שגיאת הרשאות/.test(ja.toasts[0] || '') && /^❌/.test(ca.toasts[0] || '') && ev.ctx._membershipOk === false && !anyOld;
    return { ok, detail: `member ok=${m.ctx._membershipOk} item=${item} | create toast=${JSON.stringify(cr.toasts)} orphan=${orphan === null ? 'none' : 'PRESENT'} | join=${JSON.stringify(jn.toasts)} | joinAnother=${JSON.stringify(ja.toasts)} | createAnother=${JSON.stringify(ca.toasts)} | removed ensure toast=${JSON.stringify(ev.toasts)} | any old-client write=${anyOld}` };
  });
  await t('RG3-C09', 'duplicate display name: REAL 3.2.8 join as "Bobby" (an existing member\'s name) shows no transfer dialog, creates a SEPARATE member, BOB untouched', async () => {
    const before = (await own(`groups/${G1}/members/${BOB}`)).json, tk = tok(); await issue(ALICE, tk, inv(G1, ALICE));
    const NEW4 = U('newfour');
    const c = client(CUR_APP, NEW4, { ...CUR, inputs: { 'jn-name': before?.displayName || before?.name || 'B', 'jn-code': tk } });
    await c.w.joinGroup();
    const after = (await own(`groups/${G1}/members/${BOB}`)).json, mine = (await own(`groups/${G1}/members/${NEW4}`)).json;
    return { ok: c.ctx.groupId === G1 && !!mine && same(before, after) && !CUR_APP.includes('_showDuplicateMemberDialog'),
      detail: `joined=${!!mine} BOB unchanged=${same(before, after)} transfer code present=${CUR_APP.includes('_showDuplicateMemberDialog')}` };
  });
}
