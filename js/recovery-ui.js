// js/recovery-ui.js — screens of account recovery (3.2.11). Draws only; decisions are in
// js/account-recovery.js and on the server. Text goes in through textContent, never as HTML.
// A code on the screen lives in one local variable and is dropped when the window closes.
import { newCode, formatCode, parseCode, replaceState, WAIT_MS, OPEN_MS } from './account-recovery.js';

const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.filter(Boolean));
  return n;
};

/**
 * app: { uid, serverNow, status(), account() => { recovery, replace } | null, ownFamily() => 'none'|'unprotected'|'protected'|null,
 *        sole(), signIn(token), events(), confirm(opts), toast(msg), track(name), startFresh(tab), changed() }
 */
export function createRecoveryUi({ t, client, app }) {
  const ERR = { invalid: 'eInvalid', network: 'eNetwork', busy: 'eBusy', unavailable: 'eUnavailable', not_available: 'eNotAvailable', signin: 'eSignin',
    storage: 'eStorage', conflict: 'eConflict', exists: 'eExists', none: 'eNone', expired: 'eExpired', family: 'eFamily', invite: 'eInvite', length: 'eLength', typo: 'eTypo', empty: 'eEmpty' };
  const unit = (n, one, many) => n === 1 ? t(one) : t(many, { n });
  function duration(ms) {
    const m = Math.max(0, Math.ceil(ms / 60_000)), d = Math.floor(m / 1440), h = Math.floor(m % 1440 / 60);
    if (d) return h ? t('and', { a: unit(d, 'day', 'days'), b: unit(h, 'hour', 'hours') }) : unit(d, 'day', 'days');
    if (h) return m % 60 ? t('and', { a: unit(h, 'hour', 'hours'), b: unit(m % 60, 'minute', 'minutes') }) : unit(h, 'hour', 'hours');
    return m < 2 ? t('minute') : t('minutes', { n: m });
  }
  const date = ms => new Date(ms).toLocaleDateString('he-IL');
  const errText = r => r.error === 'wait' ? t('eWait', { time: duration((r.retryAt || 0) - app.serverNow()) }) : t(ERR[r.error] || 'eUnavailable');

  // ── Window ──
  let guard = null, onBack = null, view = 0;       // guard: ask before a code is lost; view: drops answers that arrive late
  const box = () => document.getElementById('recovery-overlay');
  function draw(id, title, body, actions = [], opt = {}) {
    let ov = box();
    if (!ov) {
      ov = el('div', { id: 'recovery-overlay', class: 'overlay rc-overlay', dir: 'rtl' }, el('div', { class: 'modal rc-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'rc-title' }));
      document.body.append(ov);
    }
    guard = opt.guard || null; onBack = opt.back || null; view++;
    const h = el('h2', { id: 'rc-title', class: 'rc-title', tabindex: '-1', text: title });
    ov.firstChild.replaceChildren(h, ...body.filter(Boolean),
      ...(actions.length ? [el('div', { class: 'rc-actions' }, ...actions)] : []));
    ov.dataset.view = id; ov.classList.add('show'); ov.firstChild.scrollTop = 0; h.focus({ preventScroll: true });
    return view;
  }
  const p = (text, cls = '') => text && el('p', { class: `rc-p ${cls}`, text });
  const btn = (key, fn, cls = 'ghost', id) => el('button', { type: 'button', class: `mbtn ${cls} rc-btn`, 'data-rc': id || key, onclick: fn, text: t(key) });
  const main = (key, fn) => btn(key, fn, 'primary');
  const errorLine = () => el('p', { class: 'rc-err', role: 'alert' });
  function hide() { guard = null; onBack = null; view++; const ov = box(); if (ov) { ov.classList.remove('show'); ov.firstChild.replaceChildren(); ov.dataset.view = ''; } }
  /** Close button and the phone's Back button. */
  async function close() {
    if (guard === 'block') return;
    if (guard && !await app.confirm({ title: t('leaveTitle'), body: t('leaveBody'), confirmLabel: t('leaveYes'), cancelLabel: t('leaveNo') })) return;
    const go = onBack; hide(); go?.();
  }
  const closeBtn = () => btn('close', close);
  const wait = () => draw('loading', t('loading'), [], []);
  const fail = retry => draw('fail', t('failTitle'), [p(t('failBody'))], [main('retry', retry), closeBtn()]);

  // ── U1 settings, U16-U19 replacement ──
  async function settings(note = '') {
    const mine = wait();
    const [acc, st] = await Promise.all([app.account(), client.status()]);
    if (mine !== view) return;
    if (!acc || (!st.ok && !['signin', 'not_available'].includes(st.error))) return fail(() => settings(note));
    const settled = client.settle(app.uid(), acc.recovery?.hash ?? null);
    if (settled) { note = t(settled === 'active' ? 'wasActive' : 'notActive'); app.changed(); }
    const other = btn('otherAccount', () => entry());
    if (!acc.recovery) {
      if (!st.enroll) return draw('off', t('offTitle'), [p(t('offBody'))], [st.recover && other, closeBtn()].filter(Boolean));
      return draw('none', t('noneTitle'), [p(note, 'rc-note'), p(t('noneBody'))], [main('create', intro), closeBtn()]);
    }
    const now = app.serverNow(), state = replaceState(acc.replace?.at, now), history = btn('history', events);
    if (state === 'waiting') return draw('waiting', t('waitTitle'), [p(t('waitBody', { time: duration(acc.replace.at + WAIT_MS - now) })), p(t('waitNotYou'))], [btn('cancelAsk', cancel), history, closeBtn()]);
    if (state === 'ready') return draw('ready', t('readyTitle'), [p(note, 'rc-note'), p(t('readyBody', { time: duration(acc.replace.at + WAIT_MS + OPEN_MS - now) })), p(t('waitNotYou'))],
      [main('makeNew', () => makeCode('replaceComplete')), btn('cancelAsk', cancel), closeBtn()]);
    draw('have', t('haveTitle'), [p(note, 'rc-note'), p(t('haveBody', { date: date(acc.recovery.createdAt) })), state === 'expired' && p(`${t('expiredTitle')}. ${t('expiredBody')}`, 'rc-note')],
      [btn('lost', lost), history, other, closeBtn()]);
  }
  const lost = () => draw('lost', t('lostTitle'), [p(t('lostBody')), p(t(app.sole() ? 'lostSole' : 'lostFamily'))], [main('ask', () => act(client.requestReplace, () => settings())), closeBtn()]);
  const cancel = () => act(client.cancelReplace, () => settings(t('cancelled')));
  async function act(op, then) {
    const mine = wait(), r = await op();
    if (mine !== view) return;
    app.changed();
    if (r.ok) return then();
    draw('error', t('failTitle'), [p(errText(r))], [main('retry', () => settings()), closeBtn()]);
  }
  async function events() {
    const mine = wait(), list = await app.events();
    if (mine !== view) return;
    if (!list) return fail(events);
    const name = { enrolled: 'evEnrolled', recovered: 'evRecovered', replace_requested: 'evReplaceRequested', replace_cancelled: 'evReplaceCancelled', replaced: 'evReplaced' };
    draw('history', t('history'), [el('ul', { class: 'rc-list' }, ...list.slice(0, 20).map(e => el('li', { text: `${date(e.at)} · ${t(name[e.type] || 'history')}` })))], [main('back', () => settings())]);
  }

  // ── U2-U5 a new code ──
  const intro = () => draw('intro', t('introTitle'), [p(t('intro1')), p(t('intro2')), p(t('intro3'))], [main('next', () => makeCode('enroll')), closeBtn()]);
  /** Shows a new code and asks for its last four symbols. use(code) runs only after that. */
  function codeSteps({ title, lines, action, use, back }) {
    const code = newCode(), groups = formatCode(code).split('-');
    const show = () => {
      const copyMsg = el('p', { class: 'rc-note', role: 'status' });
      draw('code', title, [...lines.map(x => p(x)),
        el('div', { class: 'rc-code', dir: 'ltr', role: 'group', 'aria-label': t('codeLabel') }, ...groups.map(g => el('span', { text: g }))), copyMsg],
      [main('saved', confirm), btn('copy', async () => { let ok = true; try { await navigator.clipboard.writeText(groups.join('-')); } catch (_) { ok = false; } copyMsg.textContent = t(ok ? 'copied' : 'copyFail'); }), closeBtn()], { guard: 'code', back });
    };
    const confirm = () => {
      const err = errorLine(), input = el('input', { id: 'rc-last4', dir: 'ltr', maxlength: '4', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
      const ack = el('input', { type: 'checkbox', id: 'rc-ack' }), go = main(action, () => {
        if (input.value.trim().toUpperCase() !== code.slice(-4)) { err.textContent = t('last4Bad'); return input.focus(); }
        use(code);
      });
      go.disabled = true; ack.addEventListener('change', () => { go.disabled = !ack.checked; });
      draw('confirm', t('confirmTitle'), [el('div', { class: 'field' }, el('label', { for: 'rc-last4', text: t('last4') }), input), el('label', { class: 'rc-ack' }, ack, el('span', { text: t('ack') })), err],
        [go, btn('showAgain', show), closeBtn()], { guard: 'code', back });
    };
    show();
  }
  function makeCode(op) {
    const replacing = op === 'replaceComplete';
    codeSteps({ title: t('showTitle'), lines: [t('showBody'), t('showNotYet')], action: 'activate', async use(code) {
      const mine = draw('busy', t('loading'), [], [], { guard: 'block' }), r = await client.activate(op, code, app.uid());
      if (mine !== view) return;
      app.changed();
      if (r.ok) { app.track('recovery_enrolled'); return draw('active', t('activeTitle'), [p(t(replacing ? 'replacedBody' : 'activeBody'))], [main('done', close)]); }
      if (r.error === 'network' || r.error === 'unavailable') return draw('lost-reply', t('lostReplyTitle'), [p(t(replacing ? 'lostReplyBody' : 'lostReplyFirst'))], [main('retry', () => settings()), closeBtn()]);
      draw('error', t('failTitle'), [p(r.error === 'exists' ? t('existsBody') : errText(r)), p(t('notActive'))], [main('back', () => settings()), closeBtn()]);
    } });
  }

  // ── U7-U11 recovery ──
  function entry({ message = '', value = '' } = {}) {
    const cut = client.interrupted(), err = errorLine();
    err.textContent = message;
    const input = el('textarea', { id: 'rc-code-in', rows: '2', dir: 'ltr', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', maxlength: '300', 'aria-describedby': 'rc-hint' });
    input.value = value;
    const go = main('next', async () => {
      const got = parseCode(input.value);
      if (got.kind !== 'ok') { err.textContent = t(ERR[got.kind]); return input.focus(); }
      go.disabled = true; err.textContent = '';
      const mine = view, say = m => { if (mine === view) { err.textContent = m; go.disabled = false; } };
      const hash = await client.hash(got.code), again = client.interrupted();
      if (again?.fresh && again.old === hash) return mine === view && run(got.code, again.next);
      const own = await app.ownFamily();
      if (own === null) return say(t('eNetwork'));
      if (own === 'unprotected') return mine === view && ownAccount();
      const r = await client.check(got.code);
      if (!r.ok) return say(r.error === 'invalid' && again?.old === hash ? t('cutUseNew') : errText(r));
      if (mine === view) warn(got.code);
    });
    draw('entry', t('entryTitle'), [cut && p(t(cut.fresh ? 'cutRetype' : 'cutOld'), 'rc-note'),
      el('div', { class: 'field' }, el('label', { for: 'rc-code-in', text: t('codeLabel') }), input, el('div', { id: 'rc-hint', class: 'rc-hint', text: t('entryHint') })), err], [go, closeBtn()]);
    input.focus();
  }
  const ownAccount = () => draw('own', t('ownTitle'), [p(t('ownBody'))], [main('ownCreate', () => settings()), closeBtn()]);
  const warn = code => draw('warn', t('warnTitle'), [el('ul', { class: 'rc-list' }, ...['warn1', 'warn2', 'warn3'].map(k => el('li', { text: t(k) })))], [main('next', () => nextCode(code)), closeBtn()]);
  const nextCode = old => codeSteps({ title: t('nextTitle'), lines: [t('nextBody'), t('showBody'), t('keepBoth')], action: 'recoverNow', use: async code => run(old, await client.hash(code)) });
  async function run(old, next) {
    const mine = draw('working', t('workTitle'), [p(t('workBody'))], [], { guard: 'block' });
    let r = await client.recover(old, next);
    if (r.ok) { try { await app.signIn(r.token); return; } catch (_) { r = { ok: false, error: 'network' }; } }   // signIn reloads the page
    if (mine !== view) return;
    if (r.error === 'network' || r.error === 'unavailable' || r.error === 'busy') return draw('cut', t('cutTitle'), [p(t('cutBody')), p(t('keepBoth')), r.error === 'busy' && p(errText(r))], [main('retry', () => run(old, next)), closeBtn()]);
    entry({ message: r.error === 'invalid' ? `${t('eInvalid')} ${t('cutUseNew')}` : errText(r) });
  }

  // ── U12, U13 after the recovery ──
  /** families: [{ id, name }], members: names of the open family, undo: [{ id, name }] that the old device left */
  function success({ families, members, undo, rejoin, toList }) {
    const names = list => el('ul', { class: 'rc-list' }, ...list.map(text => el('li', { text })));
    draw('success', t('okTitle'), [families.length ? names(families.map(f => f.name)) : p(t('okNoFamily')), p(t('okCode')),
      members.length > 0 && p(t('okMembers')), members.length > 0 && names(members), p(t('okAgent')),
      ...undo.map(f => { const msg = errorLine(); const b = btn('undoYes', async () => { b.disabled = true; if (!await rejoin(f)) { msg.textContent = t('undoFail'); } });
        return el('div', { class: 'rc-undo' }, p(t('undoTitle')), p(t('undoBody', { name: f.name })), b, msg); })],
    [main(families.length ? 'toList' : 'close', close)], { back: toList });
  }
  const loadFail = (retry, text = 'loadFail') => draw('load-fail', t('failTitle'), [p(t(text))], [main('retry', retry)], { guard: 'block' });

  // ── U14, U15 full screens ──
  function fullScreen(kind) {
    hide();
    let s = document.getElementById('account-screen');
    if (!s) { s = el('div', { id: 'account-screen', class: 'screen', dir: 'rtl' }); (document.getElementById('setup-screen')?.parentNode || document.body).append(s); }
    const cut = client.interrupted(), fresh = tab => async () => {
      if (await app.confirm({ title: t(tab === 'join' ? 'withInvite' : kind === 'out' ? 'fresh' : 'newFamily'), body: t('freshBody'), confirmLabel: t('next'), cancelLabel: t('back') })) app.startFresh(tab);
    };
    s.dataset.view = kind;
    s.replaceChildren(el('div', { class: 'setup-logo', 'aria-hidden': 'true', text: '🔒' }), el('div', { class: 'setup-card' },
      el('h1', { class: 'rc-title', text: t(kind === 'out' ? 'outTitle' : 'goneTitle') }), p(t(kind === 'out' ? 'outBody' : 'goneBody')), kind === 'out' && p(t('outNotYou')), cut && p(t(cut.fresh ? 'cutRetype' : 'cutOld'), 'rc-note'),
      el('div', { class: 'rc-actions' }, main('enterCode', () => entry()), btn('withInvite', fresh('join')), btn(kind === 'out' ? 'fresh' : 'newFamily', fresh('create')))));
    document.querySelectorAll('.screen').forEach(x => x.classList.toggle('active', x === s));
  }

  // ── U20, U21 the strip above the list. Never covers anything and never blocks ──
  function strip(kind, text, actions) {
    const host = document.getElementById('account-strip');
    if (!host) return;
    host.dataset.kind = kind || ''; host.hidden = !kind;
    host.replaceChildren(...(kind ? [el('span', { class: 'rc-strip-text', text }), el('div', { class: 'rc-strip-actions' }, ...actions.map(([key, fn]) => btn(key, fn)))] : []));
  }
  return { settings, entry, lost, success, loadFail, fullScreen, strip, close, hide, duration, isOpen: () => !!box()?.classList.contains('show') };
}
