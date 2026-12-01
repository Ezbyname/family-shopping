# PROD-AUTH-002 D5 — Community price reports: containment, migration and rollout plan

Status: **PLAN ONLY — nothing here has been executed.** Every live step needs separate,
explicit Owner approval. No real report record has been read, exported or migrated.

> **Superseded for 3.2.8 (2026-11-30):** the legacy containment (§2) is LIVE in Production
> (rules sha256 `27b6d30a…`). The 3.2.8 release rules (`firebase-rules.json`, sha256 `fa7741ad…`)
> are built from those live rules and make `priceReportsPublic/v1` **read-only** for clients
> (no create-only grant; submission dormant; no migration for 3.2.8). The create-only write rule
> and step 3 (migration) below are deferred until community reporting is separately approved.

## 1. What changes

| | Before (3.2.7) | After (D5) |
|---|---|---|
| Public path | `priceReports/{barcode}/{chainKey}/{rid}` — `.read: true` | `priceReportsPublic/v1/{barcode}/{chainKey}/{rid}` — `.read: true` |
| Record | barcode, chainId, chainName, storeId, storeName, officialPrice, reportedPrice, **reportedByUserId, reportedByDisplayName**, reportedAt (ISO), **note**, evidenceType, status | `{ reportedPrice: number, reportedAt: server ms }` only |
| Write rule | `auth !== null` (any signed-in incl. anonymous; overwrite + delete allowed, no validation) | create-only at record level, `auth !== null`, exact schema, price 0.01–<10000, `reportedAt === now`, id/barcode/chainKey patterns, no delete, no ancestor grants |
| Legacy node | public | `.read: false, .write: false` |
| Private store | — | **none** (no field has a product purpose: warnings count reports, not reporters; no edit/delete/moderation/dedup exists) |

## 2. Immediate containment option (separate approval; independent of the app release)

Deploy **only** this rules change: `"priceReports": { ".read": false, ".write": false }`.

* Stops public reading of reporter uid / display name / note and stops new unsafe writes.
* Customer impact: community warnings stop showing in 3.2.7 (client read denied →
  handled, verified in D5-C01) and in the API (server reads denied). No other feature
  is affected: official prices, search, price details, basket compare, lists (D5-C03).
  Report submission in 3.2.7 fails with an error toast (D5-C02) — its entry button is
  not rendered in 3.2.7, so normal users cannot reach it.
* Does not need the (broken) service-account credential and does not depend on any
  app deployment. It is the recommended first step if the full release is not imminent.

## 3. Full rollout order

1. **Owner approval** of this plan, the rules diff and the release.
2. **Rules** (`firebase-rules.json` as in this branch): legacy closed + `priceReportsPublic/v1`
   create-only. (Equivalent to step 2 + the new node; safe for 3.2.7, see §5.)
   Verify on the live project with read-only checks: unauthenticated GET
   `priceReports` → 401; GET `priceReportsPublic/v1/<synthetic barcode>` → 200/null.
3. **Migration** (separate approval, §4).
4. **App release** (new client + API) with APP_VERSION/CACHE_VERSION bump.
5. **Post-release verification** (§6), then a separate decision to delete the legacy node.

Rules must go before the app: the new client writes only to `priceReportsPublic/v1`,
which the old rules do not grant.

## 4. Migration (historical warning data)

* Only reports that can still influence a warning are worth keeping: the warning window
  is 30 days, so the transform keeps reports with `reportedAt` within 30 days of `--as-of`
  (configurable). Older records add nothing to the product and are not copied.
* Transform (`js/price-reports.js transformLegacyReports`, CLI
  `scripts/d5-migrate-price-reports.mjs`): keeps `reportedPrice` (2-dp) and `reportedAt`
  (ISO → ms) under the same barcode/chainKey; drops every other field; output id
  `m_<sha256(barcode/chainKey/rid)[0:20]>` — deterministic (idempotent re-run), not
  user-derived. Invalid records are counted by reason and not migrated.
* The CLI is dry-run by default and **refuses every target except a local emulator for
  a `demo-*` project** (exit 3). It has no production code path: a live run requires a
  separately authorized change that adds one, reviewed on its own.
* Live procedure (when authorized): admin read of `priceReports` in memory → transform →
  dry-run counts reviewed by the Owner → admin upsert to `priceReportsPublic/v1` →
  compare counts. Diagnostics are counts/reason codes only.
* Reports created during migration: with the rules of step 2 in place, new reports
  can only go to `priceReportsPublic/v1` and the legacy node is frozen — no race.
* **Backups:** a raw export of `priceReports` contains personal data. Prefer no export.
  If the Owner requires one for recovery, keep it encrypted, access-restricted, outside
  the repo and CI artifacts, with a written deletion date (e.g. 30 days after cutover).
  It is never needed to restore service (§7).

## 5. Compatibility during cutover (executed in D5-C06 / emulator D5-C01–C05)

| Client | Legacy denied, public node live | Public node not yet live | Report layer unavailable |
|---|---|---|---|
| 3.2.7 | official prices ✓, no warnings, submit ✗ (toast) | same | same |
| D5 | official ✓, warnings ✓, submit ✓ | official ✓, "warnings unavailable" note, submit ✗ | same as middle |

Installed 3.2.7 clients keep working for prices, search, price details and baskets.
A CACHE_VERSION bump does **not** guarantee every installed client updates promptly;
until they do, they simply show no community warnings and cannot submit reports.

## 6. Verification (after each live step)

Read-only, with synthetic barcodes only: legacy read denied (unauth + anonymous user);
public read works; an anonymous synthetic report write with an extra field is rejected;
API `/api/prices?barcode=<official barcode>` returns official prices and
`communityStatus`. No customer record is opened during verification.

## 7. Recovery

* If the public node or app misbehaves: roll the **app** back; warnings disappear, nothing
  else breaks. Never restore `".read": true` on the legacy node — recovery never requires it.
* If migration output is wrong: delete `priceReportsPublic/v1/*/*/m_*` (admin) and re-run;
  the transform is deterministic. The legacy node is untouched until §3 step 5.

## 8. Remaining abuse risk (not solved by rules)

Anonymous auth is free to obtain, so one actor can submit many reports (≥2 → warning).
Rules cannot rate-limit or deduplicate without storing an identity. Options needing their
own design/approval: App Check, server-side submission endpoint with per-uid rate limits
(private, non-public ledger), raising the warning threshold, or moderation before display.
