# RG-04 — Real Firebase integration test catalog (INT-01 – INT-34)

Authoritative catalog for release gate RG-04 (version 3.2.8, PROD-AUTH-002).
Do not renumber or substitute objectives. No credentials belong in this file.

Execution target: isolated, non-production Firebase projects only (never `family-shopping-list-7ad33`).
Modes: **A** = working isolated backend credential; **B** = backend credential missing/unavailable.

## Authentication and authorization
- **INT-01** — Valid real Firebase ID token accepted.
- **INT-02** — Tampered or invalid token rejected.
- **INT-03** — Expired real token rejected (genuinely expired signed token; claims never altered).
- **INT-04** — Token issued for another Firebase project rejected.
- **INT-05** — Authorized personal-price access succeeds.
- **INT-06** — Cross-user personal-price access denied.
- **INT-07** — Authorized family-price access succeeds.
- **INT-08** — Cross-group family-price access denied.
- **INT-09** — Public-only legacy requests return no protected information.

## Group invitation security
- **INT-10** — Existing member can use the existing group.
- **INT-11** — New group creation succeeds atomically.
- **INT-12** — Valid single-use invitation succeeds.
- **INT-13** — Six-digit group ID alone cannot grant membership.
- **INT-14** — Used, expired, revoked and wrong-group invitations rejected.
- **INT-15** — Two concurrent attempts to consume one invitation result in exactly one successful join.
- **INT-16** — Removed invitation issuer cannot grant membership through an outstanding invitation.
- **INT-17** — Matching display name does not permit profile takeover.
- **INT-18** — Unauthorized member mutations and ancestor-level bypasses denied.

## Membership revocation
- **INT-19** — Remove a synthetic member while the real Firebase listener is active.
- **INT-20** — Capture the actual listener event or permission-denied cancellation.
- **INT-21** — Protected prices disappear from the active client after revocation evidence.
- **INT-22** — Pending responses from the old scope are discarded.
- **INT-23** — `ensureGroupMembership` cannot recreate the removed membership.
- **INT-24** — Used invitation cannot restore membership.
- **INT-25** — A fresh legitimate invitation allows authorized rejoining.

## Degraded authentication mode
- **INT-26** — With the isolated backend credential unavailable, official public prices remain usable.
- **INT-27** — Protected layers are correctly marked incomplete.
- **INT-28** — No unauthorized fallback read occurs.
- **INT-29** — No unbounded refresh, retry or authentication loop occurs.

## Rules and regression protection
- **INT-30** — Legacy raw price reports remain inaccessible.
- **INT-31** — Sanitized public reports are readable and client writes remain denied.
- **INT-32** — Existing legitimate shopping-list and group operations remain functional.
- **INT-33** — No invitation credential appears in logs, browser persistence or unintended API responses.
- **INT-34** — Verify all applicable tests using the exact final rules candidate
  (`firebase-rules.json`, sha256 `fa7741ad3056af2e15e1e7d6d0963b6a6bb9432a2002f240adc6fa6459058246`).
