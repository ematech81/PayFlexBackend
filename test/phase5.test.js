'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkEnv, assertEnv, classifyKoraKey } = require('../util/validateEnv');

const SECRET = 'x'.repeat(40);
const prodOk = () => ({
  NODE_ENV: 'production', MONGO_URI: 'mongodb://x', JWT_SECRET: SECRET, ALLOWED_ORIGINS: 'https://admin.example',
  BASE_URL: 'https://api.example', KORA_SECRET_KEY: 'sk_live_abc', VTUAFRICA_MODE: 'live', VTUAFRICA_LIVE_KEY: 'live-key',
  BULKSMS_API_TOKEN: 't', SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: 'p', MERPI_SECRET_KEY: 'm',
  CLOUDINARY_CLOUD_NAME: 'a', CLOUDINARY_API_KEY: 'b', CLOUDINARY_API_SECRET: 'c', RECONCILIATION_ENABLED: 'true',
});
const devOk = () => ({ NODE_ENV: 'development', MONGO_URI: 'mongodb://x', JWT_SECRET: SECRET, VTUAFRICA_MODE: 'sandbox', VTUAFRICA_SANDBOX_KEY: '08000000000', KORA_SECRET_KEY: 'sk_test_abc' });
const fatal = (env) => checkEnv(env).fatal.join(' | ');

test('G22 a correct production config passes cleanly', () => {
  const r = checkEnv(prodOk());
  assert.deepEqual(r.fatal, []); assert.deepEqual(r.warnings, []);
  assert.equal(r.summary.kora, 'live'); assert.equal(r.summary.vtuAfrica, 'live');
});

test('G22 production refuses sandbox/test credentials', () => {
  assert.match(fatal({ ...prodOk(), KORA_SECRET_KEY: 'sk_test_abc' }), /TEST key/);
  assert.match(fatal({ ...prodOk(), VTUAFRICA_MODE: 'sandbox' }), /VTUAFRICA_MODE is not "live"/);
  assert.match(fatal({ ...prodOk(), BILLS_PROVIDER: 'vtpass', VTPASS_API_KEY: 'a', VTPASS_SECRET_KEY: 'b', VTPASS_PUBLIC_KEY: 'c', VTPASS_ENV: 'sandbox' }), /VTPASS_ENV is not "live"/);
});

test('G22 production fails loudly on every missing required variable', () => {
  for (const k of ['MONGO_URI', 'JWT_SECRET', 'BASE_URL', 'KORA_SECRET_KEY', 'VTUAFRICA_LIVE_KEY', 'BULKSMS_API_TOKEN', 'RECONCILIATION_ENABLED']) {
    const env = prodOk(); delete env[k];
    assert.ok(checkEnv(env).fatal.length >= 1, `${k} missing must be fatal`);
  }
  assert.throws(() => assertEnv({ NODE_ENV: 'production' }, { log() {}, warn() {}, error() {} }), /Invalid environment/);
});

test('G22 outside production live credentials are refused unless explicitly allowed', () => {
  assert.deepEqual(checkEnv(devOk()).fatal, []);
  assert.match(fatal({ ...devOk(), KORA_SECRET_KEY: 'sk_live_abc' }), /LIVE key outside production/);
  assert.match(fatal({ ...devOk(), VTUAFRICA_MODE: 'live', VTUAFRICA_LIVE_KEY: 'k' }), /live outside production/);
  const allowed = checkEnv({ ...devOk(), KORA_SECRET_KEY: 'sk_live_abc', VTUAFRICA_MODE: 'live', VTUAFRICA_LIVE_KEY: 'k', ALLOW_LIVE_KEYS_OUTSIDE_PRODUCTION: 'true' });
  assert.deepEqual(allowed.fatal, []); assert.ok(allowed.warnings.some((w) => /LIVE Kora key/.test(w)));
});

test('G22 VTpass: an unset VTPASS_ENV is refused (it would silently mean LIVE)', () => {
  const env = { ...devOk(), BILLS_PROVIDER: 'vtpass', VTPASS_API_KEY: 'a', VTPASS_SECRET_KEY: 'b', VTPASS_PUBLIC_KEY: 'c' };
  assert.match(fatal(env), /VTPASS_ENV must be/);
  assert.deepEqual(checkEnv({ ...env, VTPASS_ENV: 'sandbox' }).fatal, []);
  assert.match(fatal({ ...devOk(), BILLS_PROVIDER: 'nope' }), /BILLS_PROVIDER/);
});

test('G22 Railway must run as production (OTP-leak gate depends on it)', () => {
  assert.match(fatal({ ...devOk(), RAILWAY_ENVIRONMENT: 'production', NODE_ENV: undefined }), /NODE_ENV/);
});

test('G22 feature-dependent variables and the reviewer switch are validated', () => {
  assert.match(fatal({ ...devOk(), FEATURE_CAC_ENABLED: 'true' }), /CAC_VAS_API_KEY/);
  assert.match(fatal({ ...devOk(), REVIEWER_LOGIN_ENABLED: 'true' }), /REVIEWER_PHONE/);
  assert.match(fatal({ ...devOk(), REVIEWER_LOGIN_ENABLED: 'true', REVIEWER_PHONE: '0806', REVIEWER_ACCESS_KEY: 'abc' }), /exactly 6/);
  const ok = checkEnv({ ...devOk(), REVIEWER_LOGIN_ENABLED: 'true', REVIEWER_PHONE: '0806', REVIEWER_ACCESS_KEY: 'ZK7Q2M' });
  assert.deepEqual(ok.fatal, []); assert.ok(ok.warnings.some((w) => /Reviewer test login is ENABLED/.test(w)));
  assert.ok(checkEnv({ ...prodOk(), FEATURE_TRANSFERS_ENABLED: 'true' }).warnings.some((w) => /money OUT/.test(w)));
});

test('G22 key classification and the summary never leak key values', () => {
  assert.equal(classifyKoraKey('sk_test_1'), 'test'); assert.equal(classifyKoraKey('sk_live_1'), 'live'); assert.equal(classifyKoraKey('zzz'), 'unknown');
  const r = checkEnv({ ...prodOk(), KORA_SECRET_KEY: 'sk_live_SUPERSECRETVALUE', VTUAFRICA_LIVE_KEY: 'SUPERSECRETLIVEKEY' });
  assert.ok(!JSON.stringify(r).includes('SUPERSECRET'));
});
