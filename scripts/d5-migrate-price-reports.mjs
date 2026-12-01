#!/usr/bin/env node
// scripts/d5-migrate-price-reports.mjs — PROD-AUTH-002 D5 migration utility.
//
// Transforms legacy priceReports/{barcode}/{chainKey}/{rid} (which contain reporter
// identity and free-text notes) into the sanitized public contract
// priceReportsPublic/v1/{barcode}/{chainKey}/m_<hash> → { reportedPrice, reportedAt }.
//
// SAFETY CONTRACT
//   - DRY-RUN BY DEFAULT. Writes happen only with --apply AND only to a local
//     Firebase emulator (FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1|localhost:<port>)
//     for a `demo-*` project. Every other target is REFUSED (exit 3).
//   - There is NO live/production execution path in this tool. Running against the
//     real project requires a separate, explicitly authorized change (Owner approval).
//   - Diagnostics are COUNTS and reason codes only. No barcode, report id, price,
//     uid, name or note is ever printed or written to a log/evidence file.
//   - Input file mode (--input) never touches any database.
//
// Usage (synthetic data / emulator only):
//   node scripts/d5-migrate-price-reports.mjs --input fixture.json --as-of 2026-11-29T00:00:00Z
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9000 \
//     node scripts/d5-migrate-price-reports.mjs --emulator --project demo-d5 --as-of <iso> [--apply]
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { transformLegacyReports, REPORTS_PUBLIC_ROOT } from '../js/price-reports.js';

export class UnsafeTargetError extends Error {
  constructor(msg) { super(msg); this.code = 'UNSAFE_TARGET'; }
}

const EMULATOR_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}$/;

/** Throws unless the target is a local emulator for a demo-* project. */
export function assertSafeTarget({ project, emulatorHost } = {}) {
  if (typeof project !== 'string' || !/^demo-[a-z0-9-]{1,40}$/.test(project))
    throw new UnsafeTargetError('refused: only demo-* projects are allowed (live execution needs separate Owner authorization)');
  if (typeof emulatorHost !== 'string' || !EMULATOR_HOST_RE.test(emulatorHost))
    throw new UnsafeTargetError('refused: FIREBASE_DATABASE_EMULATOR_HOST must point to a local emulator');
  return true;
}

export const sha256hex = async text => createHash('sha256').update(text).digest('hex');

/**
 * @param {object} o
 * @param {'file'|'emulator'} o.mode
 * @param {boolean} [o.apply=false]   write the result (emulator only)
 * @param {object} o.io               { readLegacy(): tree, writePublic(path, value) }  (injected)
 * @param {number} o.asOf             ms epoch used for the retention window (deterministic)
 * @returns {{ dryRun:boolean, writes:number, stats:object }}
 */
export async function runMigration({ mode, apply = false, project, emulatorHost, io, asOf, maxAgeMs } = {}) {
  if (mode !== 'file' && mode !== 'emulator') throw new UnsafeTargetError('refused: unknown mode');
  if (mode === 'emulator') assertSafeTarget({ project, emulatorHost });
  if (mode === 'file' && apply) throw new UnsafeTargetError('refused: --apply is only valid with --emulator');
  const legacy = await io.readLegacy();
  const { publicTree, stats } = await transformLegacyReports(legacy, { asOf, maxAgeMs, hash: sha256hex });
  let writes = 0;
  if (apply) {
    for (const [barcode, chains] of Object.entries(publicTree))
      for (const [chainKey, recs] of Object.entries(chains))
        for (const [id, rec] of Object.entries(recs)) {
          await io.writePublic(`${REPORTS_PUBLIC_ROOT}/${barcode}/${chainKey}/${id}`, rec);   // idempotent upsert
          writes++;
        }
  }
  return { dryRun: !apply, writes, stats, publicTree };
}

/** Diagnostics: counts only. */
export function formatDiagnostics(result) {
  return JSON.stringify({ dryRun: result.dryRun, writes: result.writes, stats: result.stats });
}

function arg(argv, name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; }

async function main(argv) {
  const asOf = Date.parse(arg(argv, '--as-of') || '');
  if (!Number.isFinite(asOf)) { console.error('missing/invalid --as-of <ISO date>'); return 2; }
  const apply = argv.includes('--apply');
  try {
    if (argv.includes('--emulator')) {
      const project = arg(argv, '--project');
      const emulatorHost = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
      assertSafeTarget({ project, emulatorHost });
      const base = `http://${emulatorHost}`;
      const ns = `?ns=${project}-default-rtdb`;
      const io = {
        // Emulator admin access ("Bearer owner") — emulator-only credential, not a real secret.
        readLegacy: async () => (await (await fetch(`${base}/priceReports.json${ns}`, { headers: { Authorization: 'Bearer owner' } })).json()),
        writePublic: async (path, value) => {
          const r = await fetch(`${base}/${path}.json${ns}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: JSON.stringify(value) });
          if (!r.ok) throw new Error(`emulator write failed: HTTP ${r.status}`);
        },
      };
      const res = await runMigration({ mode: 'emulator', apply, project, emulatorHost, io, asOf });
      console.log(formatDiagnostics(res));
      return 0;
    }
    const input = arg(argv, '--input');
    if (!input) { console.error('use --input <file.json> (dry-run) or --emulator --project demo-*'); return 2; }
    const io = { readLegacy: async () => JSON.parse(readFileSync(input, 'utf8')), writePublic: async () => { throw new Error('no writes in file mode'); } };
    const res = await runMigration({ mode: 'file', apply, io, asOf });
    console.log(formatDiagnostics(res));
    return 0;
  } catch (e) {
    console.error(e.code === 'UNSAFE_TARGET' ? e.message : 'migration failed');
    return e.code === 'UNSAFE_TARGET' ? 3 : 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
