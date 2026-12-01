// api/manual-price.js — v3.0.0 — DISABLED (PROD-AUTH-002, defect D4)
//
// This endpoint previously accepted anonymous POSTs and wrote to
// manualPrices/{barcode}/{entryId} with the Firebase Admin SDK, bypassing the
// database rules (no caller authentication, no group membership check, caller-
// supplied userId/groupId/submittedBy stored as-is).
//
// Source inventory (2026-11-26) found NO legitimate consumer: the app writes
// family manual prices directly with the client SDK to
// manualPrices/{groupId}/{barcode}/{entryId}, where the RTDB rules enforce
// membership. The endpoint is therefore disabled rather than re-designed.
//
// Contract: every request → 410 Gone. Nothing is parsed, no Firebase module is
// imported or initialized, and no database read or write is attempted.
//
// Known separate issue (documented, not migrated here): the old server write path
// manualPrices/{barcode}/{entryId} does not match the read schema
// manualPrices/{groupId}/{barcode}/{entryId}.
import { setCors } from './_firebase.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  return res.status(410).json({
    error: 'endpoint_disabled',
    message: 'This endpoint is no longer available',
  });
}
