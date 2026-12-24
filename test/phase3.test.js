'use strict';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_jwt_secret_not_real';
delete process.env.BULKSMS_API_TOKEN;
delete process.env.SMTP_HOST; delete process.env.SMTP_USER; delete process.env.SMTP_PASS;

const { test, before, after, beforeEach } = require('node:test');
const assert   = require('node:assert/strict');
const bcrypt   = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet, User, Transaction, LedgerEntry, PassengerProfile, auth, reviewer, reviewerGuard, deletion, PendingRegistration;
let seq = 0;
const REVIEWER_PHONE = '08068745098';
const KEY = 'ZK7Q2M';

before(async () => {
  replSet = await MongoMemoryReplSet.create({
    binary: { version: process.env.MONGOMS_VERSION || '6.0.14' },
    instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 },
  });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p3');
  User = require('../models/user'); Transaction = require('../models/transaction');
  LedgerEntry = require('../models/ledgerEntry'); PassengerProfile = require('../models/PassengerProfile');
  PendingRegistration = require('../models/PendingRegistration');
  auth = require('../controllers/authController');
  reviewer = require('../util/reviewer'); reviewerGuard = require('../middleware/reviewerGuard');
  deletion = require('../services/accountDeletion');
});
after(async () => { await mongoose.disconnect(); await replSet.stop(); });

beforeEach(async () => {
  await User.deleteMany({ phone: '+2348068745098' });
  delete process.env.REVIEWER_LOGIN_ENABLED;
  process.env.REVIEWER_PHONE = REVIEWER_PHONE;
  process.env.REVIEWER_ACCESS_KEY = KEY;
  reviewer._resetForTests();
});

const mockRes = () => {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
async function makeUser({ phone, balance = 0, pin = '123456' } = {}) {
  seq += 1;
  return User.create({
    firstName: 'Ada', lastName: 'Obi', email: `p3u${seq}@test.local`,
    phone: phone || `+23482222${String(seq).padStart(5, '0')}`,
    passwordHash: 'x', pinHash: await bcrypt.hash(pin, 4),
    transactionPinHash: await bcrypt.hash('123456', 4),
    isPhoneVerified: true, walletBalance: balance, devices: ['dev1'], expoPushToken: 'ExponentPushToken[abc]',
    ninVerification: { nin: '12345678901', firstName: 'Ada' }, referralCode: `REF${seq}`,
  });
}
const verifyDevice = (phone, otp) => {
  const res = mockRes();
  return auth.verifyDeviceOtp({ body: { phone, otp, deviceId: 'new-device' }, ip: '1.2.3.4' }, res, (e) => { throw e; }).then(() => res);
};

// ── E16 reviewer login ───────────────────────────────────────────────────────
test('E16 reviewer login is OFF by default, even with the right key', async () => {
  await makeUser({ phone: '+2348068745098' });
  assert.equal(reviewer.isReviewerPhone(REVIEWER_PHONE), false);
  assert.equal(reviewer.keyMatches(KEY), false);
  const res = await verifyDevice(REVIEWER_PHONE, KEY);
  assert.notEqual(res.statusCode, 200);
  assert.equal(res.body.token, undefined);
});

test('E16 enabled: works for the ONE designated phone only (old any-user bypass is closed)', async () => {
  process.env.REVIEWER_LOGIN_ENABLED = 'true';
  await makeUser({ phone: '+2348068745098' });
  const other = await makeUser();
  const ok = await verifyDevice(REVIEWER_PHONE, KEY);
  assert.equal(ok.statusCode, 200); assert.ok(ok.body.token);

  const bad = await verifyDevice(other.phone, KEY);
  assert.notEqual(bad.statusCode, 200, 'the reviewer key must NOT log in any other account');
  assert.equal(bad.body.token, undefined);

  const wrong = await verifyDevice(REVIEWER_PHONE, 'AAAAAA');
  assert.notEqual(wrong.statusCode, 200);
});

test('E16 reviewer attempts are rate-limited', async () => {
  process.env.REVIEWER_LOGIN_ENABLED = 'true';
  await makeUser({ phone: '+2348068745098' });
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await verifyDevice(REVIEWER_PHONE, 'BAD00' + i)).statusCode);
  assert.equal(codes.filter((c) => c === 429).length, 2);
});

test('E16 reviewer cannot move money; other users and flag-off are unaffected', async () => {
  const run = (user, method, url) => {
    const res = mockRes(); let nexted = false;
    reviewerGuard({ user, method, originalUrl: url }, res, () => { nexted = true; });
    return { nexted, status: res.statusCode };
  };
  const rev = { phone: '+2348068745098' }; const normal = { phone: '+2348011112222' };

  assert.equal(run(rev, 'POST', '/api/payments/buy-airtime').nexted, true, 'flag off => guard inactive');
  process.env.REVIEWER_LOGIN_ENABLED = 'true';
  for (const u of ['/api/payments/buy-airtime', '/api/payment/initialize', '/api/exam-pins/purchase', '/api/betting/fund', '/api/cac/anything', '/api/transfers/initiate']) {
    const r = run(rev, 'POST', u);
    assert.equal(r.nexted, false, u); assert.equal(r.status, 403, u);
  }
  assert.equal(run(rev, 'GET', '/api/auth/me').nexted, true);
  assert.equal(run(rev, 'POST', '/api/auth/verify-login-pin').nexted, true);
  assert.equal(run(rev, 'POST', '/api/support/report').nexted, true);
  assert.equal(run(normal, 'POST', '/api/payments/buy-airtime').nexted, true);
});

// ── S3 OTP leakage ───────────────────────────────────────────────────────────
const regBody = (extra = {}) => { seq += 1; return { firstName: 'Ngozi', lastName: 'Eze', email: `reg${seq}@test.local`, phone: `0803${String(1000000 + seq)}`, password: 'Passw0rd!x', ...extra }; };
const register = async (body) => { const res = mockRes(); await auth.register({ body }, res, (e) => { throw e; }); return res; };

test('S3 devOtp is returned outside production, never in production', async () => {
  const dev = await register(regBody({ acceptedTerms: true }));
  assert.equal(dev.statusCode, 201); assert.match(dev.body.devOtp, /^[A-Z0-9]{6}$/);

  process.env.NODE_ENV = 'production';
  try {
    const prod = await register(regBody({ acceptedTerms: true }));
    assert.equal(prod.statusCode, 201);
    assert.equal(prod.body.devOtp, undefined, 'production must never return the OTP');
  } finally { process.env.NODE_ENV = 'test'; }
});

// ── E15 consent ──────────────────────────────────────────────────────────────
test('E15 sign-up needs consent; consent time is stored on the pending and final user', async () => {
  for (const v of [undefined, false, 'true', 1]) {
    const r = await register(regBody({ acceptedTerms: v }));
    assert.equal(r.statusCode, 400, `acceptedTerms=${String(v)} must be refused`);
  }
  const body = regBody({ acceptedTerms: true });
  const r = await register(body);
  assert.equal(r.statusCode, 201);
  const pending = await PendingRegistration.findOne({ email: body.email.toLowerCase() });
  assert.ok(pending.consentAt instanceof Date);

  const res = mockRes();
  await auth.verifyPhoneOtpPublic({ body: { phone: body.phone, otp: r.body.devOtp, deviceId: 'd1' } }, res, (e) => { throw e; });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const user = await User.findOne({ email: body.email.toLowerCase() });
  assert.ok(user.consentAt instanceof Date);
});

// ── E13 account deletion ─────────────────────────────────────────────────────
const del = async (user, pin = '123456', extra = {}) => {
  const res = mockRes();
  await auth.deleteAccount({ user: { id: user._id }, body: { pin, ...extra } }, res, (e) => { throw e; });
  return res;
};
const mkTx = (user, status) => { seq += 1; return Transaction.create({ userId: user._id, type: 'airtime', serviceID: 'mtn', phoneNumber: '08011112222', amount: 500, status, reference: `P3_${seq}` }); };

test('E13 deletion anonymises personal data and keeps financial records', async () => {
  const u = await makeUser();
  await mkTx(u, 'success');
  await PassengerProfile.collection.insertOne({ userId: u._id, firstName: 'Saved' });
  const res = await del(u);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));

  const after = await User.findById(u._id).select('+pinHash +transactionPinHash +passwordHash +ninVerification.nin');
  assert.equal(after.isActive, false);
  assert.equal(after.firstName, 'Deleted'); assert.equal(after.email, null);
  assert.match(after.phone, /^deleted_/);
  assert.equal(after.pinHash, undefined); assert.equal(after.transactionPinHash, undefined); assert.equal(after.passwordHash, undefined);
  assert.equal(after.expoPushToken, null); assert.deepEqual(after.devices, []);
  assert.equal(after.referralCode, undefined);
  assert.equal(after.ninVerification?.nin, undefined);
  assert.equal(await PassengerProfile.countDocuments({ userId: u._id }), 0);
  assert.equal(await Transaction.countDocuments({ userId: u._id }), 1, 'financial records are retained');
});

test('E13 wrong PIN, pending transactions and leftover balance all block deletion', async () => {
  const a = await makeUser();
  assert.equal((await del(a, '000000')).statusCode, 400);
  assert.equal((await User.findById(a._id)).isActive, true);

  const b = await makeUser(); await mkTx(b, 'pending');
  const rb = await del(b); assert.equal(rb.statusCode, 409); assert.equal(rb.body.code, 'PENDING_TRANSACTIONS');

  const c = await makeUser({ balance: 1500 });
  const rc = await del(c); assert.equal(rc.statusCode, 409); assert.equal(rc.body.code, 'BALANCE_REMAINING'); assert.equal(rc.body.balance, 1500);
  assert.equal((await User.findById(c._id)).isActive, true);

  const rd = await del(c, '123456', { acknowledgeBalance: true });
  assert.equal(rd.statusCode, 200);
  assert.equal((await User.findById(c._id)).walletBalance, 0);
  const entry = await LedgerEntry.findOne({ userId: c._id, kind: 'account_closure' });
  assert.equal(entry.amount, 1500);
});

test('E13 deletion removes the Cloudinary profile photo, best effort (an outage never blocks deletion)', async () => {
  const cloudPath = require.resolve('../config/cloudinary');
  const saved = require.cache[cloudPath];
  const savedEnv = { n: process.env.CLOUDINARY_CLOUD_NAME, s: process.env.CLOUDINARY_API_SECRET };
  const destroyed = [];
  let fail = false;
  require.cache[cloudPath] = { id: cloudPath, filename: cloudPath, loaded: true,
    exports: { uploader: { destroy: async (id) => { if (fail) throw new Error('cloudinary down'); destroyed.push(id); return { result: 'ok' }; } } } };
  process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud'; process.env.CLOUDINARY_API_SECRET = 'test-secret';
  try {
    const a = await makeUser();
    await User.updateOne({ _id: a._id }, { profileImage: 'https://res.cloudinary.com/x/photo.jpg' });
    assert.equal((await del(a)).statusCode, 200);
    assert.deepEqual(destroyed, [`payflex/profile_photos/user_${a._id}`]);

    const b = await makeUser(); // no photo → no Cloudinary call
    assert.equal((await del(b)).statusCode, 200);
    assert.equal(destroyed.length, 1);

    fail = true;
    const c = await makeUser();
    await User.updateOne({ _id: c._id }, { profileImage: 'https://res.cloudinary.com/x/other.jpg' });
    assert.equal((await del(c)).statusCode, 200, 'Cloudinary failure must not block deletion');
    assert.equal((await User.findById(c._id)).isActive, false);
  } finally {
    if (saved) require.cache[cloudPath] = saved; else delete require.cache[cloudPath];
    if (savedEnv.n === undefined) delete process.env.CLOUDINARY_CLOUD_NAME; else process.env.CLOUDINARY_CLOUD_NAME = savedEnv.n;
    if (savedEnv.s === undefined) delete process.env.CLOUDINARY_API_SECRET; else process.env.CLOUDINARY_API_SECRET = savedEnv.s;
  }
});
