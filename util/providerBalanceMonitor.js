'use strict';

/**
 * Low-balance alerts for the prepaid providers whose dashboards YOU fund:
 *   - MERPI / Syticks  (bus, event, cinema, hotel tickets)
 *   - checkmyninbvn.com.ng  (NIN / BVN verification)
 * (VTU Africa has its own monitor: util/vtuAfricaMonitor.js)
 *
 * Two independent safety nets, because a provider's balance endpoint may be missing or change:
 *
 *  1. PROACTIVE  — hourly balance check against the provider's balance endpoint, with WARN and
 *                  CRITICAL thresholds. NIN/BVN: https://checkmyninbvn.com.ng/api/balance.
 *                  MERPI: only if MERPI_BALANCE_PATH is set (no documented endpoint is known).
 *  2. REACTIVE   — whenever a provider call fails because the provider says it has no funds,
 *                  alert immediately and show the user a neutral message (never "provider wallet empty").
 *
 * Alerts go to OPS_ALERT_EMAIL (falls back to SMTP_FROM). Repeats are throttled so a drained
 * balance does not send an email every hour.
 *
 * Nothing here moves money or touches user data.
 */

const axios = require('axios');
const { sendEmail } = require('./sendEmail');

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };

const PROVIDERS = {
  ninbvn: {
    label: 'NIN/BVN verification (checkmyninbvn.com.ng)',
    warnEnv: 'NINBVN_BALANCE_WARN', criticalEnv: 'NINBVN_BALANCE_CRITICAL',
    warnDefault: 5000, criticalDefault: 1000,
  },
  merpi: {
    label: 'MERPI / Syticks (tickets)',
    warnEnv: 'MERPI_BALANCE_WARN', criticalEnv: 'MERPI_BALANCE_CRITICAL',
    warnDefault: 20000, criticalDefault: 5000,
  },
};

const thresholds = (provider, env = process.env) => {
  const p = PROVIDERS[provider];
  return { warn: num(env[p.warnEnv], p.warnDefault), critical: num(env[p.criticalEnv], p.criticalDefault) };
};

const opsEmail = (env = process.env) => env.OPS_ALERT_EMAIL || env.SMTP_FROM || null;

// ── throttling (in memory; one instance is enough for an ops email) ──────────
const lastAlert = {}; // key -> { level, at }
const THROTTLE_MS = () => num(process.env.PROVIDER_ALERT_REPEAT_HOURS, 12) * 3600 * 1000;
const REACTIVE_THROTTLE_MS = 30 * 60 * 1000;

function shouldAlert(key, level, now = Date.now(), repeatMs = THROTTLE_MS()) {
  const prev = lastAlert[key];
  if (!prev) return true;
  const worse = level === 'critical' && prev.level !== 'critical';
  return worse || now - prev.at >= repeatMs;
}
const markAlerted = (key, level, now = Date.now()) => { lastAlert[key] = { level, at: now }; };
const resetThrottle = () => { for (const k of Object.keys(lastAlert)) delete lastAlert[k]; };

// ── balance parsing ──────────────────────────────────────────────────────────
// The providers' response shapes are not documented here, so accept the usual ones.
const BALANCE_KEYS = ['balance', 'wallet_balance', 'walletBalance', 'available_balance', 'availableBalance', 'current_balance', 'currentBalance', 'amount'];

function extractBalance(payload, depth = 0) {
  if (payload == null || depth > 3) return null;
  if (typeof payload === 'number' && Number.isFinite(payload)) return payload;
  if (typeof payload === 'string') {
    const n = Number(payload.replace(/[₦,\s]/g, ''));
    return payload.trim() !== '' && Number.isFinite(n) ? n : null;
  }
  if (typeof payload !== 'object') return null;
  for (const k of BALANCE_KEYS) {
    if (k in payload) { const v = extractBalance(payload[k], depth + 1); if (v !== null) return v; }
  }
  for (const k of ['data', 'result', 'wallet', 'account']) {
    if (k in payload) { const v = extractBalance(payload[k], depth + 1); if (v !== null) return v; }
  }
  return null;
}

const levelFor = (balance, { warn, critical }) => (balance <= critical ? 'critical' : balance <= warn ? 'warn' : 'ok');

// ── fetchers ─────────────────────────────────────────────────────────────────
async function fetchNinBvnBalance() {
  const key = process.env.NIN_BVN_API_KEY;
  if (!key) return { skipped: 'NIN_BVN_API_KEY not set' };
  const { data } = await axios.get('https://checkmyninbvn.com.ng/api/balance', { headers: { 'x-api-key': key }, timeout: 15000 });
  return { raw: data, balance: extractBalance(data) };
}

async function fetchMerpiBalance() {
  const path = (process.env.MERPI_BALANCE_PATH || '').trim();
  if (!path) return { skipped: 'MERPI_BALANCE_PATH not set (no known MERPI balance endpoint); relying on failure alerts' };
  const merpi = require('../services/merpiService');
  const { data } = await merpi.get(path, { timeout: 15000 });
  return { raw: data, balance: extractBalance(data) };
}

const FETCHERS = { ninbvn: fetchNinBvnBalance, merpi: fetchMerpiBalance };

// ── alert emails ─────────────────────────────────────────────────────────────
async function alert({ provider, level, subject, body, send = sendEmail, log = console, env = process.env, now = Date.now() }) {
  const to = opsEmail(env);
  log.error(`[providerBalance] ${subject}`);
  if (!to) { log.error('[providerBalance] No OPS_ALERT_EMAIL / SMTP_FROM set; alert logged only.'); return false; }
  try { await send(to, subject, body); markAlerted(provider, level, now); return true; }
  catch (e) { log.error('[providerBalance] could not send alert email:', e.message); return false; }
}

/** Check one provider's balance and alert if needed. Returns { provider, status, balance?, level? }. */
async function checkProvider(provider, deps = {}) {
  const { fetcher = FETCHERS[provider], send, log = console, env = process.env, now = Date.now() } = deps;
  const label = PROVIDERS[provider].label;
  let r;
  try { r = await fetcher(); }
  catch (e) {
    log.error(`[providerBalance] ${provider}: could not fetch balance: ${e.response?.status || ''} ${e.message}`);
    return { provider, status: 'fetch_failed' };
  }
  if (r.skipped) { log.log(`[providerBalance] ${provider}: skipped — ${r.skipped}`); return { provider, status: 'skipped' }; }
  if (r.balance === null || r.balance === undefined) {
    log.error(`[providerBalance] ${provider}: balance response not recognised (top-level keys: ${Object.keys(r.raw || {}).join(', ') || 'none'}). Tell the developer so the parser can be updated.`);
    return { provider, status: 'unrecognised' };
  }

  const t = thresholds(provider, env);
  const level = levelFor(r.balance, t);
  if (level === 'ok') { log.log(`[providerBalance] ${provider}: balance OK (${r.balance})`); return { provider, status: 'ok', balance: r.balance, level }; }

  const critical = level === 'critical';
  if (shouldAlert(provider, level, now)) {
    await alert({
      provider, level, send, log, env, now,
      subject: `${critical ? '🚨 PayFlex CRITICAL' : '⚠️ PayFlex Warning'}: ${label} balance is ${critical ? 'critically ' : ''}low`,
      body:
        `Your ${label} balance is ${r.balance.toLocaleString()}.\n\n` +
        `That is below the ${critical ? 'critical' : 'warning'} threshold of ${(critical ? t.critical : t.warn).toLocaleString()}. ` +
        `${critical ? 'Purchases that use this provider will start failing for your users.' : 'Please top up soon to avoid interruptions.'}\n\n` +
        `Log in to the provider's dashboard and fund the account.`,
    });
  }
  return { provider, status: level, balance: r.balance, level };
}

async function checkAllProviders(deps = {}) {
  const results = [];
  for (const p of Object.keys(PROVIDERS)) results.push(await checkProvider(p, deps));
  return results;
}

// ── reactive: a provider call failed because the provider has no funds ───────
const INSUFFICIENT_RE = /insufficient|not enough (fund|balance)|low (wallet )?balance|fund (your|the) (wallet|account)|top[\s-]?up (your|the) (wallet|account)|wallet.*(empty|exhausted)|out of (credit|units)|no (credit|units)/i;

function isInsufficientFunds(err) {
  if (!err) return false;
  if (err.response?.status === 402) return true;
  const d = err.response?.data;
  const text = [d?.message, d?.error, d?.msg, typeof d === 'string' ? d : '', err.message].filter(Boolean).join(' | ');
  return INSUFFICIENT_RE.test(text);
}

/**
 * Call from a provider call's catch block. If the failure is "provider has no funds":
 * alert ops (throttled) and return true so the caller shows a neutral message to the user.
 * Never throws.
 */
function reportProviderError(provider, err, deps = {}) {
  try {
    if (!PROVIDERS[provider] || !isInsufficientFunds(err)) return false;
    const { send, log = console, env = process.env, now = Date.now() } = deps;
    if (shouldAlert(`${provider}:reactive`, 'critical', now, REACTIVE_THROTTLE_MS)) {
      markAlerted(`${provider}:reactive`, 'critical', now);
      alert({
        provider, level: 'critical', send, log, env, now,
        subject: `🚨 PayFlex: ${PROVIDERS[provider].label} rejected a purchase — balance likely empty`,
        body:
          `A user purchase just failed because ${PROVIDERS[provider].label} reported insufficient funds.\n\n` +
          `The user's wallet was not charged (or was refunded). Please fund your account on the provider's dashboard now.`,
      }).catch(() => {});
    }
    return true;
  } catch { return false; }
}

// ── scheduler ────────────────────────────────────────────────────────────────
function startProviderBalanceMonitor({ log = console } = {}) {
  const prod = process.env.NODE_ENV === 'production';
  if (!prod && process.env.PROVIDER_BALANCE_MONITOR !== 'true') {
    log.log('[providerBalance] monitor off outside production (set PROVIDER_BALANCE_MONITOR=true to test it).');
    return null;
  }
  if (process.env.PROVIDER_BALANCE_MONITOR === 'false') { log.log('[providerBalance] monitor disabled by PROVIDER_BALANCE_MONITOR=false.'); return null; }
  const run = () => checkAllProviders().catch((e) => log.error('[providerBalance] unhandled:', e.message));
  setTimeout(run, 60 * 1000);                 // first check a minute after boot
  return setInterval(run, 60 * 60 * 1000);    // then hourly
}

module.exports = {
  PROVIDERS, thresholds, levelFor, extractBalance, shouldAlert, resetThrottle,
  isInsufficientFunds, reportProviderError, checkProvider, checkAllProviders, startProviderBalanceMonitor,
};
