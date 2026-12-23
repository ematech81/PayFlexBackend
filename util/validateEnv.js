'use strict';

/**
 * Startup environment checks. `fatal` problems stop the server (fail loudly);
 * `warnings` are printed. Phase 5 extends this with provider keys.
 */
function checkAuthEnv(env = process.env) {
  const fatal = [];
  const warnings = [];
  const isProd = env.NODE_ENV === 'production';

  const jwt = env.JWT_SECRET || '';
  if (!jwt) fatal.push('JWT_SECRET is not set.');
  else if (jwt.length < 32) (isProd ? fatal : warnings).push('JWT_SECRET is shorter than 32 characters.');

  if (isProd && !env.ALLOWED_ORIGINS) {
    warnings.push('ALLOWED_ORIGINS is empty in production: browser requests from ANY origin are accepted. Set it to your admin dashboard URL(s).');
  }
  return { fatal, warnings };
}

function assertAuthEnv(env = process.env) {
  const { fatal, warnings } = checkAuthEnv(env);
  warnings.forEach((w) => console.warn(`[env] WARNING: ${w}`));
  if (fatal.length) {
    fatal.forEach((f) => console.error(`[env] FATAL: ${f}`));
    throw new Error(`Invalid environment: ${fatal.join(' ')}`);
  }
}

// ─── Full environment check (Phase 5) ────────────────────────────────────────
const has = (env, k) => !!(env[k] && String(env[k]).trim());

/** 'test' | 'live' | 'unknown' from the key's prefix (Kora secret keys: sk_test_… / sk_live_…). */
function classifyKoraKey(key) {
  if (/^sk_test_/i.test(key || '')) return 'test';
  if (/^sk_live_/i.test(key || '')) return 'live';
  return 'unknown';
}

/**
 * Returns { fatal, warnings, summary }. Never prints key values.
 *
 * Rules:
 *  - Production must use LIVE credentials for every provider; sandbox/test ones are refused.
 *  - Outside production, LIVE credentials are refused unless ALLOW_LIVE_KEYS_OUTSIDE_PRODUCTION=true
 *    (so a developer's laptop cannot spend real money by accident).
 *  - Anything the running features need must be present; missing = refuse to start.
 */
function checkEnv(env = process.env) {
  const { fatal, warnings } = checkAuthEnv(env);
  const isProd  = env.NODE_ENV === 'production';
  const allowLive = env.ALLOW_LIVE_KEYS_OUTSIDE_PRODUCTION === 'true';
  const need = (k, why) => { if (!has(env, k)) fatal.push(`${k} is not set (${why}).`); };
  const wantWarn = (k, why) => { if (!has(env, k)) warnings.push(`${k} is not set (${why}).`); };

  // Always
  need('MONGO_URI', 'database connection');

  // Railway must run as production: the OTP-leak and dev-OTP gates depend on it.
  if ((env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID) && !isProd) {
    fatal.push('Running on Railway but NODE_ENV is not "production". Set NODE_ENV=production.');
  }

  // ── Payment provider: Kora ────────────────────────────────────────────────
  const koraMode = classifyKoraKey(env.KORA_SECRET_KEY);
  if (isProd) {
    need('KORA_SECRET_KEY', 'wallet funding');
    if (koraMode === 'test') fatal.push('KORA_SECRET_KEY is a TEST key but NODE_ENV=production.');
    if (has(env, 'KORA_SECRET_KEY') && koraMode === 'unknown') warnings.push('KORA_SECRET_KEY has an unrecognised prefix; could not tell test from live.');
  } else if (koraMode === 'live' && !allowLive) {
    fatal.push('KORA_SECRET_KEY is a LIVE key outside production. Use a Kora test key, or set ALLOW_LIVE_KEYS_OUTSIDE_PRODUCTION=true if you really mean it.');
  } else if (koraMode === 'live') {
    warnings.push('LIVE Kora key in use outside production (ALLOW_LIVE_KEYS_OUTSIDE_PRODUCTION=true). Real card payments are possible.');
  }

  // ── VTU Africa (default bills provider) ───────────────────────────────────
  const vtuMode = String(env.VTUAFRICA_MODE || 'sandbox').toLowerCase().trim();
  if (!['sandbox', 'live'].includes(vtuMode)) fatal.push(`VTUAFRICA_MODE must be "sandbox" or "live" (got "${vtuMode}").`);
  if (isProd && vtuMode !== 'live') fatal.push('VTUAFRICA_MODE is not "live" but NODE_ENV=production.');
  if (!isProd && vtuMode === 'live' && !allowLive) fatal.push('VTUAFRICA_MODE=live outside production. Use sandbox, or set ALLOW_LIVE_KEYS_OUTSIDE_PRODUCTION=true if you really mean it.');
  need(vtuMode === 'live' ? 'VTUAFRICA_LIVE_KEY' : 'VTUAFRICA_SANDBOX_KEY', `VTU Africa ${vtuMode} credential`);

  // ── VTpass (alternate bills provider) ─────────────────────────────────────
  const billsProvider = String(env.BILLS_PROVIDER || 'vtuafrica').toLowerCase();
  if (!['vtuafrica', 'vtpass'].includes(billsProvider)) fatal.push(`BILLS_PROVIDER must be "vtuafrica" or "vtpass" (got "${billsProvider}").`);
  if (billsProvider === 'vtpass') {
    ['VTPASS_API_KEY', 'VTPASS_SECRET_KEY', 'VTPASS_PUBLIC_KEY'].forEach((k) => need(k, 'BILLS_PROVIDER=vtpass'));
    if (!['sandbox', 'live'].includes(String(env.VTPASS_ENV || '').toLowerCase())) fatal.push('VTPASS_ENV must be "sandbox" or "live" when BILLS_PROVIDER=vtpass (an unset value would silently mean LIVE).');
  }
  const vtpassEnv = String(env.VTPASS_ENV || '').toLowerCase();
  if (isProd && billsProvider === 'vtpass' && vtpassEnv !== 'live') fatal.push('VTPASS_ENV is not "live" but NODE_ENV=production.');
  if (!isProd && billsProvider === 'vtpass' && vtpassEnv === 'live' && !allowLive) fatal.push('VTPASS_ENV=live outside production.');

  // ── MERPI (bus / events / cinema / hotels) ────────────────────────────────
  const merpiUrl = env.MERPI_BASE_URL || 'https://api.syticks.com';
  if (has(env, 'MERPI_SECRET_KEY') || isProd) wantWarn('MERPI_SECRET_KEY', 'tickets and hotels will fail');
  if (isProd && /sandbox|staging|test|dev\./i.test(merpiUrl)) warnings.push('MERPI_BASE_URL looks like a non-production host while NODE_ENV=production.');
  if (!isProd && !/sandbox|staging|test|dev\./i.test(merpiUrl) && has(env, 'MERPI_SECRET_KEY')) {
    warnings.push('MERPI_BASE_URL points at the production host outside production — set a MERPI sandbox URL for development.');
  }

  // ── Amadeus / Travu (flights) ─────────────────────────────────────────────
  if (has(env, 'AMADEUS_API_KEY') || has(env, 'AMADEUS_CLIENT_ID')) warnings.push('AMADEUS_* variables are set but Amadeus is no longer used by the server.');
  if (env.FEATURE_FLIGHTS_ENABLED === 'true') wantWarn('TRAVU_API_KEY', 'flights are enabled');

  // ── CAC VAS ───────────────────────────────────────────────────────────────
  if (env.FEATURE_CAC_ENABLED === 'true') {
    ['CAC_VAS_BASE_URL', 'CAC_VAS_API_KEY'].forEach((k) => need(k, 'FEATURE_CAC_ENABLED=true'));
    wantWarn('CAC_VAS_WEBHOOK_SECRET', 'CAC webhooks cannot be verified');
  }

  // ── Production-only requirements ──────────────────────────────────────────
  if (isProd) {
    need('BASE_URL', 'webhook and redirect URLs');
    need('BULKSMS_API_TOKEN', 'login/verification codes cannot be delivered; OTPs must never be returned in responses');
    ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'].forEach((k) => wantWarn(k, 'verification and ops emails'));
    ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'].forEach((k) => wantWarn(k, 'document uploads'));
    if (env.RECONCILIATION_ENABLED !== 'true') {
      fatal.push('RECONCILIATION_ENABLED must be "true" in production: purchases held as pending after a vendor timeout are never confirmed or refunded without it.');
    }
    if (env.ENABLE_TEST_FUNDS === 'true') warnings.push('ENABLE_TEST_FUNDS=true is ignored in production; remove it.');
    if (env.FEATURE_TRANSFERS_ENABLED === 'true') warnings.push('FEATURE_TRANSFERS_ENABLED=true: bank transfers (money OUT) are enabled. Google Play posture requires this to be off.');
    if (env.LEGACY_A2C_WEBHOOK_ENABLED === 'true') warnings.push('LEGACY_A2C_WEBHOOK_ENABLED=true: legacy airtime-to-cash webhook is on.');
  }

  // ── Reviewer login ────────────────────────────────────────────────────────
  if (env.REVIEWER_LOGIN_ENABLED === 'true') {
    need('REVIEWER_PHONE', 'REVIEWER_LOGIN_ENABLED=true');
    if (!/^[A-Z0-9]{6}$/i.test(String(env.REVIEWER_ACCESS_KEY || ''))) fatal.push('REVIEWER_ACCESS_KEY must be exactly 6 letters/digits when REVIEWER_LOGIN_ENABLED=true.');
    warnings.push('Reviewer test login is ENABLED. Turn REVIEWER_LOGIN_ENABLED off once review is finished.');
  }

  const summary = {
    nodeEnv: env.NODE_ENV || '(unset)',
    kora: has(env, 'KORA_SECRET_KEY') ? koraMode : 'unset',
    vtuAfrica: vtuMode,
    billsProvider,
    vtpass: billsProvider === 'vtpass' ? (vtpassEnv || 'unset') : 'not used',
    merpi: /sandbox|staging|test|dev\./i.test(merpiUrl) ? 'sandbox-looking url' : 'production url',
    reviewerLogin: env.REVIEWER_LOGIN_ENABLED === 'true',
    transfersEnabled: env.FEATURE_TRANSFERS_ENABLED === 'true',
  };
  return { fatal, warnings, summary };
}

function assertEnv(env = process.env, log = console) {
  const { fatal, warnings, summary } = checkEnv(env);
  warnings.forEach((w) => log.warn(`[env] WARNING: ${w}`));
  log.log(`[env] mode summary: ${JSON.stringify(summary)}`);
  if (fatal.length) {
    fatal.forEach((f) => log.error(`[env] FATAL: ${f}`));
    throw new Error(`Invalid environment:\n - ${fatal.join('\n - ')}`);
  }
  return summary;
}

module.exports = { checkAuthEnv, assertAuthEnv, checkEnv, assertEnv, classifyKoraKey };
