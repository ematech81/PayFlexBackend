// Referrals: a referral counts only when the friend has funded ≥ ₦1,000 AND completed a purchase.
process.env.NODE_ENV = 'test';
process.env.KORA_SECRET_KEY = 'test_secret_not_a_real_key';
process.env.BILLS_PROVIDER = 'vtuafrica';
process.env.JWT_SECRET = 'test-secret-'.repeat(5);

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet, User, Transaction, LedgerEntry, PendingRegistration, auth, ref, referral, funding, seq = 0;
before(async () => {
  replSet = await MongoMemoryReplSet.create({ binary: { version: process.env.MONGOMS_VERSION || '6.0.14' }, instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 } });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p11');
  User = require('../models/user'); Transaction = require('../models/transaction'); LedgerEntry = require('../models/ledgerEntry');
  PendingRegistration = require('../models/PendingRegistration');
  auth = require('../controllers/authController'); ref = require('../controllers/referralController');
  referral = require('../services/referral'); funding = require('../services/walletFunding');
});
after(async () => { await mongoose.disconnect(); await replSet?.stop(); });
beforeEach(async () => { await Promise.all([User, Transaction, LedgerEntry, PendingRegistration].map((m) => m.collection.deleteMany({}))); });

const quiet = { log: { error() {}, log() {} } };
const fakeRes = () => { const r = { statusCode: 200, body: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
async function mk(extra = {}) {
  seq += 1;
  return User.create({ firstName: 'T', lastName: `U${seq}`, email: `p11_${seq}@test.local`, phone: `+23480110${String(seq).padStart(5, '0')}`, passwordHash: 'x', transactionPinHash: await bcrypt.hash('123456', 4), walletBalance: 0, referralCode: `CODE${seq}X`, ...extra });
}
const total = async (u) => (await User.findById(u._id)).totalReferrals || 0;
const counted = async (u) => Boolean((await User.findById(u._id)).referralQualifiedAt);
let txSeq = 0;
const addTx = (user, fields) => { txSeq += 1; return Transaction.create({ userId: user._id, amount: 500, status: 'success', reference: `P11_${txSeq}`, serviceID: 'mtn', phoneNumber: '08011112222', ...fields }); };
const fundTx = (user, amount = 1000, status = 'success') => addTx(user, { type: 'wallet_topup', amount, status, paymentMethod: 'card' });
const buyTx = (user, type = 'airtime', status = 'success') => addTx(user, { type, status });

async function signUp(referralCode) {
  seq += 1;
  const body = { firstName: 'New', lastName: 'Person', email: `new${seq}@test.local`, phone: `0803${String(2000000 + seq)}`, password: 'Passw0rd!x', acceptedTerms: true, ...(referralCode !== undefined ? { referralCode } : {}) };
  const r = fakeRes(); await auth.register({ body }, r, (e) => { throw e; });
  if (r.statusCode !== 201) return { register: r };
  const v = fakeRes(); await auth.verifyPhoneOtpPublic({ body: { phone: body.phone, otp: r.body.devOtp, deviceId: 'd1' } }, v, (e) => { throw e; });
  return { register: r, verify: v, user: await User.findOne({ email: body.email }) };
}
async function topup(user, amount) {
  txSeq += 1;
  const tx = await Transaction.create({ userId: user._id, type: 'wallet_topup', amount, status: 'pending', reference: `PF_TOPUP_P11_${txSeq}`, paymentMethod: 'card' });
  return funding.settleTopup({ reference: tx.reference, userId: user._id, fetchCharge: async () => ({ status: 'success', amount, currency: 'NGN' }), source: 'test' });
}

// ── sign-up ──────────────────────────────────────────────────────────────────
test('sign-up: a valid code links the new user to the referrer; nothing is counted or paid', async () => {
  const referrer = await mk({ referralCode: 'ADA123' });
  const { user, verify } = await signUp('ada123 ');
  assert.equal(verify.statusCode, 200, JSON.stringify(verify.body));
  assert.equal(String(user.referredBy), String(referrer._id));
  assert.equal(await total(referrer), 0);
  assert.equal((await User.findById(referrer._id)).walletBalance, 0);
  assert.equal(await LedgerEntry.countDocuments({ userId: referrer._id }), 0);
});

test('sign-up: a wrong code is refused; no code or a blank one is fine; inactive referrer codes are refused', async () => {
  const bad = await signUp('NOPE999');
  assert.equal(bad.register.statusCode, 400); assert.match(bad.register.body.message, /referral code/i);
  assert.equal(await PendingRegistration.countDocuments({}), 0);
  assert.equal((await signUp(undefined)).user.referredBy, undefined);
  assert.equal((await signUp('   ')).user.referredBy, undefined);
  await mk({ referralCode: 'GONE01', isActive: false });
  assert.equal((await signUp('GONE01')).register.statusCode, 400);
});

// ── the two conditions ───────────────────────────────────────────────────────
test('funding alone does NOT count; the first purchase completes it', async () => {
  const referrer = await mk({ referralCode: 'REF001' });
  const { user } = await signUp('REF001');

  assert.equal((await topup(user, 1000)).state, 'credited');           // real flow: top-up hook runs
  assert.equal(await total(referrer), 0, 'funded but has not bought anything');
  assert.equal(await counted(user), false);

  await buyTx(user, 'airtime');
  assert.equal((await referral.qualifyReferral(user._id, quiet)).qualified, true);
  assert.equal(await total(referrer), 1);
  assert.equal((await User.findById(referrer._id)).walletBalance, 0, 'the referrer is paid only by milestones');
});

test('a purchase alone does NOT count; the qualifying top-up completes it (top-up hook)', async () => {
  const referrer = await mk({ referralCode: 'REF002' });
  const referred = await mk({ referredBy: referrer._id });
  await buyTx(referred, 'data');                                       // e.g. paid from a reward/other credit
  assert.equal((await referral.qualifyReferral(referred._id, quiet)).qualified, false);
  assert.equal(await total(referrer), 0);

  assert.equal((await topup(referred, 1000)).state, 'credited');       // the hook fires from settleTopup
  assert.equal(await total(referrer), 1);
});

test('small top-ups, test money, failed purchases and non-purchase services do not satisfy the rules', async () => {
  const referrer = await mk({ referralCode: 'REF003' });
  const referred = await mk({ referredBy: referrer._id });
  const check = async () => (await referral.qualifyReferral(referred._id, quiet)).qualified;

  await fundTx(referred, 999.99); await buyTx(referred, 'airtime');
  assert.equal(await check(), false, 'top-up below the minimum');

  await fundTx(referred, 5000, 'failed');
  assert.equal(await check(), false, 'failed top-up');
  await fundTx(referred, 5000, 'pending');
  assert.equal(await check(), false, 'pending top-up');

  await fundTx(referred, 1000);                                        // now funded…
  await User.collection.updateOne({ _id: referred._id }, { $set: { walletBalance: 0 } });
  await Transaction.collection.deleteMany({ userId: referred._id, type: 'airtime' });
  await buyTx(referred, 'airtime', 'failed'); await buyTx(referred, 'data', 'refunded'); await buyTx(referred, 'data', 'pending');
  await buyTx(referred, 'nin_verification'); await buyTx(referred, 'referral_bonus');
  assert.equal(await check(), false, '…but no successful purchase of a counted type yet');

  await buyTx(referred, 'electricity');
  assert.equal(await check(), true);
  assert.equal(await total(referrer), 1);
});

test('every counted purchase type works; inactive (deleted) friends never count', async () => {
  for (const type of referral.PURCHASE_TYPES) {
    const r = await mk({ referralCode: `T${type.toUpperCase().slice(0, 8)}${seq}` });
    const f = await mk({ referredBy: r._id }); await fundTx(f); await buyTx(f, type);
    assert.equal((await referral.qualifyReferral(f._id, quiet)).qualified, true, type);
  }
  const r = await mk({ referralCode: 'DEL001' });
  const gone = await mk({ referredBy: r._id, isActive: false }); await fundTx(gone); await buyTx(gone);
  assert.equal((await referral.qualifyReferral(gone._id, quiet)).qualified, false);
  assert.equal(await total(r), 0);
});

test('users nobody referred never move any counter', async () => {
  const bystander = await mk(); const lone = await mk();
  await fundTx(lone, 20000); await buyTx(lone);
  assert.equal((await referral.qualifyReferral(lone._id, quiet)).qualified, false);
  assert.equal(await total(bystander), 0);
  assert.equal(await User.countDocuments({ totalReferrals: { $gt: 0 } }), 0);
});

test('simultaneous qualification calls and a concurrent sweep count exactly once', async () => {
  const referrer = await mk({ referralCode: 'RACE01' });
  const referred = await mk({ referredBy: referrer._id }); await fundTx(referred); await buyTx(referred);
  const results = await Promise.all([
    ...Array.from({ length: 6 }, () => referral.qualifyReferral(referred._id, quiet)),
    referral.sweepPendingReferrals({ ...quiet }), referral.sweepPendingReferrals({ ...quiet }),
  ]);
  assert.equal(results.slice(0, 6).filter((r) => r.qualified).length + results.slice(6).reduce((n, s) => n + s.qualified, 0), 1);
  assert.equal(await total(referrer), 1);
});

test('a vanished referrer leaves no half-done state', async () => {
  const referrer = await mk({ referralCode: 'VAN001' });
  const referred = await mk({ referredBy: referrer._id }); await fundTx(referred); await buyTx(referred);
  await User.collection.deleteOne({ _id: referrer._id });
  assert.equal((await referral.qualifyReferral(referred._id, quiet)).qualified, false);
  assert.equal((await User.findById(referred._id)).referralQualifiedAt, null);
});

// ── the sweep ────────────────────────────────────────────────────────────────
test('sweep: counts friends who funded AND bought, skips everyone else, and is safe to repeat', async () => {
  const referrer = await mk({ referralCode: 'SWP001' });
  const both = []; for (let i = 0; i < 3; i += 1) { const f = await mk({ referredBy: referrer._id }); await fundTx(f); await buyTx(f); both.push(f); }
  const onlyFunded = await mk({ referredBy: referrer._id }); await fundTx(onlyFunded);
  const onlyBought = await mk({ referredBy: referrer._id }); await buyTx(onlyBought);
  await mk({ referredBy: referrer._id });

  const first = await referral.sweepPendingReferrals({ ...quiet });
  assert.deepEqual(first, { checked: 6, qualified: 3 });
  assert.equal(await total(referrer), 3);
  const second = await referral.sweepPendingReferrals({ ...quiet });
  assert.deepEqual(second, { checked: 3, qualified: 0 });
  assert.equal(await total(referrer), 3);

  await buyTx(onlyFunded);                                              // the missing purchase happens later
  assert.equal((await referral.sweepPendingReferrals({ ...quiet })).qualified, 1);
  assert.equal(await total(referrer), 4);
});

test('sweep: works across batches', async () => {
  const referrer = await mk({ referralCode: 'SWP002' });
  for (let i = 0; i < 7; i += 1) { const f = await mk({ referredBy: referrer._id }); await fundTx(f); await buyTx(f); }
  const s = await referral.sweepPendingReferrals({ batch: 3, ...quiet });
  assert.deepEqual(s, { checked: 7, qualified: 7 });
  assert.equal(await total(referrer), 7);
});

// ── configuration ────────────────────────────────────────────────────────────
test('settings have safe defaults and ignore junk', () => {
  assert.equal(referral.minFunding({}), 1000); assert.equal(referral.minFunding({ REFERRAL_QUALIFY_MIN_FUNDING: '2500' }), 2500);
  assert.equal(referral.holdDays({}), 14); assert.equal(referral.holdDays({ REFERRAL_HOLD_DAYS: '30' }), 30);
  assert.equal(referral.monthlyCap({}), 250000); assert.equal(referral.monthlyCap({ REFERRAL_MONTHLY_CAP: '100000' }), 100000);
  for (const junk of ['x', '0', '-5', '', undefined]) {
    assert.equal(referral.minFunding({ REFERRAL_QUALIFY_MIN_FUNDING: junk }), 1000, String(junk));
    assert.equal(referral.holdDays({ REFERRAL_HOLD_DAYS: junk }), 14, String(junk));
    assert.equal(referral.monthlyCap({ REFERRAL_MONTHLY_CAP: junk }), 250000, String(junk));
  }
  assert.equal(referral.rewardsPaused({}), false); assert.equal(referral.rewardsPaused({ REFERRAL_REWARDS_PAUSED: 'true' }), true);
  assert.equal(referral.rewardsPaused({ REFERRAL_REWARDS_PAUSED: 'yes' }), false, 'only exactly "true" pauses');
});

// ── late code entry ──────────────────────────────────────────────────────────
test('late "apply code" only links, pays nothing, and has guard rails', async () => {
  const referrer = await mk({ referralCode: 'LATE01' });
  const apply = async (u, code) => { const r = fakeRes(); await ref.applyReferralCode({ user: { _id: u._id }, body: { referralCode: code } }, r); return r; };

  const u = await mk();
  const ok = await apply(u, 'late01');
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body)); assert.equal(ok.body.data.rewardAmount, undefined);
  assert.equal(String((await User.findById(u._id)).referredBy), String(referrer._id));
  assert.equal(await total(referrer), 0); assert.equal((await User.findById(referrer._id)).walletBalance, 0);

  assert.equal((await apply(u, 'late01')).statusCode, 400, 'only once');
  assert.equal((await apply(await mk(), 'NOPE')).statusCode, 404);
  assert.equal((await apply(referrer, 'LATE01')).statusCode, 400, 'not your own code');
  const old = await mk({ createdAt: new Date(Date.now() - 8 * 86400000) });
  const late = await apply(old, 'LATE01');
  assert.equal(late.statusCode, 400); assert.match(late.body.message, /within 7 days/);
});

test('validate-code no longer leaks the referrer email', async () => {
  const referrer = await mk({ referralCode: 'INFO01' }); const caller = await mk();
  const v = fakeRes(); await ref.validateReferralCode({ user: { _id: caller._id }, body: { referralCode: 'info01' } }, v);
  assert.equal(v.statusCode, 200); assert.equal(v.body.data.referrerEmail, undefined); assert.ok(v.body.data.referrerName);
  void referrer;
});
