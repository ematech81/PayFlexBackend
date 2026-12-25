// Unauthenticated account endpoints must not reveal whether a phone number is registered.
process.env.NODE_ENV = 'test';
process.env.KORA_SECRET_KEY = 'test_secret_not_a_real_key';
process.env.JWT_SECRET = 'test-secret-'.repeat(5);

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet, User, auth;
before(async () => {
  replSet = await MongoMemoryReplSet.create({ binary: { version: process.env.MONGOMS_VERSION || '6.0.14' }, instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 } });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p12');
  User = require('../models/user'); auth = require('../controllers/authController');
});
after(async () => { await mongoose.disconnect(); await replSet?.stop(); });
beforeEach(async () => { await User.collection.deleteMany({}); });

const fakeRes = () => { const r = { statusCode: 200, body: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
const REGISTERED = '08031234567', UNKNOWN = '08039999999';
async function seed() {
  return User.create({ firstName: 'T', lastName: 'U', email: 't12@test.local', phone: '+2348031234567', passwordHash: 'x', transactionPinHash: await bcrypt.hash('123456', 4), walletBalance: 0, referralCode: 'P12CODE' });
}
const call = async (fn, body) => { const res = fakeRes(); await fn({ body, ip: '1.2.3.4', headers: {} }, res, () => {}); return res; };

test('forgot-pin: registered and unknown numbers get the same status and message', async () => {
  await seed();
  const known = await call(auth.forgotLoginPin, { phone: REGISTERED });
  const unknown = await call(auth.forgotLoginPin, { phone: UNKNOWN });
  assert.equal(known.statusCode, 200); assert.equal(unknown.statusCode, 200);
  assert.equal(known.body.success, true); assert.equal(unknown.body.success, true);
  assert.equal(known.body.message, unknown.body.message);
  assert.match(unknown.body.message, /If this number is registered/);
  assert.equal(unknown.body.devOtp, undefined, 'nothing is generated for an unknown number');
});

test('verify device key: an unknown number looks exactly like a registered number with no code pending', async () => {
  await seed();
  const noCode = await call(auth.verifyDeviceOtp, { phone: REGISTERED, otp: 'ABC123', deviceId: 'dev-1' });
  const unknown = await call(auth.verifyDeviceOtp, { phone: UNKNOWN, otp: 'ABC123', deviceId: 'dev-1' });
  assert.equal(unknown.statusCode, noCode.statusCode);
  assert.notEqual(unknown.statusCode, 404);
  assert.equal(unknown.body.success, false);
  assert.equal(unknown.body.message, noCode.body.message);
  assert.equal(unknown.body.shouldRetryLogin, noCode.body.shouldRetryLogin);
});

test('resend access key: an unknown number gets the same reply shape as success and no 404', async () => {
  const res = await call(auth.resendDeviceOtp, { phone: UNKNOWN });
  assert.equal(res.statusCode, 200); assert.equal(res.body.success, true);
  assert.match(res.body.message, /If this number is registered/);
  assert.equal(res.body.devOtp, undefined);
});
