'use strict';

/**
 * Decide whether a failed vendor call is a DEFINITE failure (the vendor
 * rejected it — safe to refund at once) or AMBIGUOUS (we do not know whether
 * the vendor delivered — must be re-queried before any refund).
 *
 * Refunding an ambiguous failure can hand the customer the airtime/data/token
 * AND their money back.
 *
 * Definite:  vendor business error codes (insufficient funds at vendor, invalid
 *            amount, bad service code…) and HTTP 4xx.
 * Ambiguous: timeouts, dropped connections, no response, HTTP 5xx, and VTU
 *            Africa code 104 ("already processed" — typically seen when a retry
 *            follows a first attempt whose response we never received).
 */

const AMBIGUOUS_NET_CODES = new Set([
  'ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ESOCKETTIMEDOUT', 'ERR_NETWORK',
]);

function isAmbiguousProviderError(err) {
  if (!err) return false;
  if (err.isAmbiguous === true) return true;

  // VTU Africa business codes arrive as numeric err.code
  if (typeof err.code === 'number') return err.code === 104;

  if (typeof err.code === 'string' && AMBIGUOUS_NET_CODES.has(err.code)) return true;

  const status = err.statusCode || err.response?.status;
  if (status) return status >= 500;

  // vtuGet() converts "no response" into statusCode 503 with vtuRaw === null; handled above.
  if (/timeout|timed out|socket hang up/i.test(String(err.message || ''))) return true;

  return false;
}

module.exports = { isAmbiguousProviderError };
