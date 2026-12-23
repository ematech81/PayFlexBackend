'use strict';

/**
 * billsReconciliation — resolve airtime / data / electricity / TV purchases that
 * were left PENDING because the vendor's answer was unknown (timeout, 5xx,
 * "pending", or VTU Africa code 104).
 *
 * For each one we ask the vendor what really happened:
 *   delivered / Completed  → mark success (customer keeps the service, no refund)
 *   clearly failed         → reverse the wallet exactly once (status 'refunded')
 *   still processing / unknown → leave pending, try again next run
 *
 * We NEVER guess: an unknown answer is not a refund. Anything still pending after
 * STALE_ALERT_MS raises a loud ops alert for manual review.
 */

const axios       = require('axios');
const Transaction = require('../models/transaction');
const { reversePurchase } = require('./walletFunding');

const BILL_TYPES      = ['airtime', 'data', 'electricity', 'tv'];
const GRACE_MS        = 5 * 60 * 1000;        // give the vendor 5 min before we query
const STALE_ALERT_MS  = 2 * 60 * 60 * 1000;   // ops alert threshold

const VTU_FAILED = new Set(['failed', 'declined', 'rejected', 'reversed', 'refunded', 'cancelled', 'canceled']);

// ── Vendor adapters (injectable for tests) ────────────────────────────────────

async function defaultQueryVtuAfrica(ref) {
  const vtu = require('./vtuAfricaService');
  const r = await vtu.queryTransaction({ ref });
  const status = String(r.description?.Status || '').toLowerCase();
  if (r.ok && status === 'completed') return { outcome: 'success', raw: r.description };
  if (VTU_FAILED.has(status))         return { outcome: 'failed',  raw: r.description, reason: r.description?.message || status };
  return { outcome: 'pending', raw: r.description };
}

async function defaultQueryVtpass(requestId) {
  const base = process.env.VTPASS_ENV === 'sandbox' ? 'https://sandbox.vtpass.com/api' : 'https://api.vtpass.com/api';
  const { data } = await axios.post(
    `${base}/requery`,
    { request_id: requestId },
    { headers: { 'api-key': process.env.VTPASS_API_KEY, 'secret-key': process.env.VTPASS_SECRET_KEY }, timeout: 20000 }
  );
  const st = String(data?.content?.transactions?.status || '').toLowerCase();
  if (st === 'delivered' || st === 'successful') return { outcome: 'success', raw: data };
  if (st === 'failed' || st === 'rejected' || st === 'reversed') return { outcome: 'failed', raw: data, reason: data?.response_description || st };
  return { outcome: 'pending', raw: data };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function resolvePendingBills({
  queryVtuAfrica = defaultQueryVtuAfrica,
  queryVtpass    = defaultQueryVtpass,
  graceMs        = GRACE_MS,
  now            = new Date(),
} = {}) {
  const txs = await Transaction.find({
    type:      { $in: BILL_TYPES },
    status:    'pending',
    createdAt: { $lte: new Date(now - graceMs) },
  });

  const summary = { checked: txs.length, success: 0, reversed: 0, stillPending: 0, errors: 0, noVendorRef: 0 };

  for (const tx of txs) {
    const vendor    = tx.metadata?.vendor;
    const vendorRef = tx.metadata?.vendorRef;
    const age       = now - new Date(tx.createdAt);

    try {
      if (!vendor || !vendorRef) {
        summary.noVendorRef += 1;
        console.error(`[billsReconciliation] ALERT: ${tx.type} ref ${tx.reference} pending but has no vendor reference — manual review required.`);
        continue;
      }

      const result = vendor === 'vtpass' ? await queryVtpass(vendorRef) : await queryVtuAfrica(vendorRef);

      if (result.outcome === 'success') {
        await Transaction.updateOne(
          { _id: tx._id, status: 'pending' },
          { $set: { status: 'success', paidAt: new Date(), response: result.raw, 'metadata.resolvedBy': 'reconciliation' } }
        );
        summary.success += 1;
      } else if (result.outcome === 'failed') {
        const r = await reversePurchase({
          tx,
          reason: result.reason || 'Vendor confirmed failure',
          response: result.raw,
          finalStatus: 'refunded',
        });
        if (r.reversed) summary.reversed += 1;
      } else {
        summary.stillPending += 1;
        if (age >= STALE_ALERT_MS) {
          console.error(`[billsReconciliation] ALERT: ${tx.type} ref ${tx.reference} still pending after >2h — manual review required.`);
        }
      }
    } catch (err) {
      summary.errors += 1;
      console.error(`[billsReconciliation] Error resolving ${tx.type} ref ${tx.reference}:`, err.message);
    }
  }

  return summary;
}

module.exports = { resolvePendingBills };
