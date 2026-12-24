'use strict';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_jwt_secret_that_is_long_enough_for_validation_1234';
delete process.env.BULKSMS_API_TOKEN;

const { test, before, after, beforeEach } = require('node:test');
const assert   = require('node:assert/strict');
const fs       = require('node:fs');
const path     = require('node:path');
const bcrypt   = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet, User, LedgerEntry, AuditLog, auth, limits, helper, audit, verifyPin, validateEnv;
let seq = 0;
const LIMIT_ENV = ['LIMIT_MAX_FUNDING_SINGLE', 'LIMIT_MAX_WALLET_BALANCE', 'LIMIT_DAILY_PURCHASE_TOTAL', 'LIMIT_VELOCITY_MAX', 'LIMIT_VELOCITY_WINDOW_MIN'];

before(async () => {
  replSet = await MongoMemoryReplSet.create({
    binary: { version: process.env.MONGOMS_VERSION || '6.0.14' },
    instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 },
  });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p4');
  User = require('../models/user'); LedgerEntry = require('../models/ledgerEntry'); AuditLog = require('../models/auditLog');
  auth = require('../controllers/authController'); limits = require('../services/limits');
  helper = require('../util/paymentHelper'); audit = require('../services/audit');
  verifyPin = require('../middleware/verifyPin'); validateEnv = require('../util/validateEnv');
});
after(async () => { await mongoose.disconnect(); await replSet.stop(); });
beforeEach(() => { LIMIT_ENV.forEach((k) => delete process.env[k]); });

const mockRes = () => { const r = { statusCode: 200, body: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
async function makeUser(balance = 0) {
  seq += 1;
  return User.create({
    firstName: 'Ada', lastName: 'Obi', email: `p4u${seq}@test.local`, phone: `+23483333${String(seq).padStart(5, '0')}`,
    passwordHash: 'x', pinHash: await bcrypt.hash('123456', 4), transactionPinHash: await bcrypt.hash('654321', 4),
    isPhoneVerified: true, walletBalance: balance, devices: ['dev1'],
  });
}
const balanceOf = async (u) => (await User.findById(u._id)).walletBalance;
const login = async (phone, pin) => { const res = mockRes(); await auth.login({ body: { phone, pin, deviceId: 'dev1' }, ip: '9.9.9.9' }, res, (e) => { throw e; }); return res; };

// ── F18 limits ───────────────────────────────────────────────────────────────
test('F18 funding: single-top-up and wallet-balance caps', () => {
  assert.throws(() => limits.assertFundingAllowed({ amount: 200001, currentBalance: 0 }), { code: 'LIMIT_EXCEEDED' });
  assert.doesNotThrow(() => limits.assertFundingAllowed({ amount: 200000, currentBalance: 0 }));
  assert.throws(() => limits.assertFundingAllowed({ amount: 100000, currentBalance: 450000 }), /at most/);
  process.env.LIMIT_MAX_FUNDING_SINGLE = '50000';
  assert.throws(() => limits.assertFundingAllowed({ amount: 50001, currentBalance: 0 }), { code: 'LIMIT_EXCEEDED' });
  process.env.LIMIT_MAX_FUNDING_SINGLE = '0'; process.env.LIMIT_MAX_WALLET_BALANCE = '0';
  assert.doesNotThrow(() => limits.assertFundingAllowed({ amount: 9e9, currentBalance: 9e9 }), '0 disables a limit');
});

test('F18 daily purchase total counts every service and ignores reversed purchases', async () => {
  process.env.LIMIT_DAILY_PURCHASE_TOTAL = '1000'; process.env.LIMIT_VELOCITY_MAX = '0';
  const u = await makeUser(5000);
  await helper.deductWalletBalance(u, 600, null, { reference: 'p4-a' });
  await assert.rejects(helper.deductWalletBalance(u, 500, null), { code: 'LIMIT_EXCEEDED' }, 'no-reference callers are limited too');
  assert.equal(await balanceOf(u), 4400, 'a rejected purchase never touches the balance');
  await helper.refundWalletBalance(u, 600);                      // purchase failed and was refunded
  await helper.deductWalletBalance(u, 900, null);                // limit is free again
  assert.equal(await balanceOf(u), 4100);
});

test('F18 velocity: too many purchases in the window are refused', async () => {
  process.env.LIMIT_VELOCITY_MAX = '3'; process.env.LIMIT_VELOCITY_WINDOW_MIN = '10'; process.env.LIMIT_DAILY_PURCHASE_TOTAL = '0';
  const u = await makeUser(10000);
  for (let i = 0; i < 3; i++) await helper.deductWalletBalance(u, 100, null);
  const err = await helper.deductWalletBalance(u, 100, null).catch((e) => e);
  assert.equal(err.code, 'LIMIT_EXCEEDED'); assert.equal(err.httpStatus, 429);
  assert.equal(await balanceOf(u), 9700);
});

// ── F19 audit ────────────────────────────────────────────────────────────────
test('F19 every debit and refund leaves a ledger row; ledger and audit log are append-only', async () => {
  const u = await makeUser(1000);
  await helper.deductWalletBalance(u, 100, null);
  await helper.refundWalletBalance(u, 100);
  assert.equal(await LedgerEntry.countDocuments({ userId: u._id }), 2);
  const row = await LedgerEntry.findOne({ userId: u._id });
  await assert.rejects(LedgerEntry.updateOne({ _id: row._id }, { amount: 1 }), /append-only/);
  await assert.rejects(LedgerEntry.deleteMany({ userId: u._id }), /append-only/);
  row.amount = 1; await assert.rejects(row.save(), /append-only/);

  await audit.record({ event: 'unit_test', userId: u._id });
  await assert.rejects(AuditLog.deleteMany({}), /append-only/);
});

test('F19 audit scrubber drops PINs, OTPs, tokens, hashes, emails, phones, IDs', async () => {
  const { scrub } = audit;
  const out = scrub({ reason: 'x', pin: '1', otp: '2', token: 't', passwordHash: 'h', nested: { authorization: 'Bearer z', email: 'a@b.c', phone: '080', nin: '1', ok: 5 }, accessKey: 'k' });
  assert.deepEqual(out, { reason: 'x', nested: { ok: 5 } });
});

test('F19 sensitive values are no longer logged', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const a = read('controllers/authController.js');
  assert.ok(!/transactionPinHash:\s*u\.transactionPinHash/.test(a), '/me must not log the PIN hash');
  assert.ok(!/"pinHash:",\s*user\.pinHash/.test(a), 'setPin must not log the PIN hash');
  assert.ok(!/User authenticated: \$\{user\.email\}/.test(read('middleware/auth.js')), 'no email per request');
  assert.ok(!/console\.log\('NIN:'/.test(read('controllers/verificationController.js')), 'no NIN in logs');
  assert.ok(!/morgan\("dev"\)/.test(read('server.js')), 'morgan must not log query strings');
});

// ── F20 brute force ──────────────────────────────────────────────────────────
test('F20 login: 5 wrong PINs lock the account, even the right PIN is refused, then it recovers', async () => {
  const u = await makeUser();
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await login(u.phone, '000000')).statusCode);
  assert.deepEqual(codes, [401, 401, 401, 401, 429]);
  const locked = await login(u.phone, '123456');
  assert.equal(locked.statusCode, 429); assert.equal(locked.body.token, undefined);

  await User.updateOne({ _id: u._id }, { $set: { loginLockedUntil: new Date(Date.now() - 1000) } });   // lock expires
  const ok = await login(u.phone, '123456');
  assert.equal(ok.statusCode, 200); assert.ok(ok.body.token);
  assert.equal((await User.findById(u._id).select('+loginFailCount +loginLockedUntil')).loginFailCount, 0);
});

test('F20 login: unknown phone and wrong PIN are indistinguishable', async () => {
  const u = await makeUser();
  const unknown = await login('+2348099999999', '123456');
  const wrong = await login(u.phone, '999999');
  assert.equal(unknown.statusCode, 401); assert.equal(wrong.statusCode, 401);
  assert.equal(unknown.body.message, wrong.body.message);
});

test('F20 a few wrong PINs followed by the right one resets the counter', async () => {
  const u = await makeUser();
  for (let i = 0; i < 3; i++) await login(u.phone, '000000');
  assert.equal((await login(u.phone, '123456')).statusCode, 200);
  for (let i = 0; i < 4; i++) assert.equal((await login(u.phone, '000000')).statusCode, 401, 'counter started again from zero');
});

test('F20 device OTP: 5 wrong codes destroy the code, the right one no longer works', async () => {
  const u = await makeUser();
  await User.updateOne({ _id: u._id }, { $set: { phoneOTP: await bcrypt.hash('AB12CD', 4), phoneOTPExpires: new Date(Date.now() + 600000) } });
  const verify = async (otp) => { const r = mockRes(); await auth.verifyDeviceOtp({ body: { phone: u.phone, otp, deviceId: 'brand-new' }, ip: '8.8.8.8' }, r, (e) => { throw e; }); return r; };
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await verify('ZZZZZ' + i)).statusCode);
  assert.deepEqual(codes, [400, 400, 400, 400, 429]);
  const afterLock = await verify('AB12CD');
  assert.notEqual(afterLock.statusCode, 200); assert.equal(afterLock.body.token, undefined);
});

test('F20 reset code is stored hashed and capped at 5 guesses', async () => {
  const u = await makeUser();
  const r1 = mockRes(); await auth.forgotLoginPin({ body: { phone: u.phone } }, r1);
  const code = r1.body.devOtp; assert.match(code, /^[A-Z0-9]{6}$/);
  const stored = await User.findById(u._id).select('+resetCode');
  assert.notEqual(stored.resetCode, code, 'reset code must not be stored in plaintext');
  for (let i = 0; i < 5; i++) { const r = mockRes(); await auth.verifyResetCode({ body: { phone: u.phone, code: 'WRONG' + i } }, r); assert.equal(r.statusCode, 400); }
  const r2 = mockRes(); await auth.verifyResetCode({ body: { phone: u.phone, code } }, r2);
  assert.equal(r2.statusCode, 400, 'code is dead after 5 wrong guesses');
});

test('F20 transaction PIN lockout survives a restart (stored in the database)', async () => {
  const u = await makeUser();
  const call = async (pin) => { const res = mockRes(); let nexted = false; await verifyPin({ user: { id: u._id, _id: u._id }, body: { pin }, ip: '1.1.1.1' }, res, () => { nexted = true; }); return { res, nexted }; };
  const codes = []; for (let i = 0; i < 5; i++) codes.push((await call('000000')).res.statusCode);
  assert.deepEqual(codes, [403, 403, 403, 403, 429]);
  const stored = await User.findById(u._id).select('+txPinLockedUntil');
  assert.ok(stored.txPinLockedUntil > new Date(), 'lock is persisted on the user');
  const blocked = await call('654321'); assert.equal(blocked.nexted, false); assert.equal(blocked.res.statusCode, 429);
  await User.updateOne({ _id: u._id }, { $set: { txPinLockedUntil: new Date(Date.now() - 1) } });
  assert.equal((await call('654321')).nexted, true);
});

test('F20 startup validation: JWT_SECRET is required, short ones fail in production', () => {
  assert.deepEqual(validateEnv.checkAuthEnv({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40), ALLOWED_ORIGINS: 'https://a.b' }), { fatal: [], warnings: [] });
  assert.equal(validateEnv.checkAuthEnv({ NODE_ENV: 'production' }).fatal.length, 1);
  assert.equal(validateEnv.checkAuthEnv({ NODE_ENV: 'production', JWT_SECRET: 'short', ALLOWED_ORIGINS: 'x' }).fatal.length, 1);
  assert.equal(validateEnv.checkAuthEnv({ NODE_ENV: 'development', JWT_SECRET: 'short' }).fatal.length, 0);
  assert.throws(() => validateEnv.assertAuthEnv({}), /Invalid environment/);
  assert.ok(validateEnv.checkAuthEnv({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40) }).warnings.length === 1, 'warns when ALLOWED_ORIGINS is empty in production');
});
