'use strict';

/**
 * Phase 1 — wallet funding & purchase integrity.
 *
 * Runs against an in-memory MongoDB REPLICA SET (needed for transactions) with
 * every provider stubbed. No network, no live keys, no real money.
 *
 *   npm test
 */

process.env.NODE_ENV = 'test';
process.env.KORA_SECRET_KEY = 'test_secret_not_a_real_key';
process.env.BILLS_PROVIDER = 'vtuafrica';

const { test, before, after, beforeEach } = require('node:test');
const assert   = require('node:assert/strict');
const crypto   = require('node:crypto');
const bcrypt   = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet;
let seq = 0;

// Models / services are required AFTER env is set.
let User, Transaction, LedgerEntry, IdempotencyKey, DataPlan;
let ledger, funding, payStack, payments, bills, reconciliation, idempotency, authController;

before(async () => {
  replSet = await MongoMemoryReplSet.create({ binary: { version: process.env.MONGOMS_VERSION || '6.0.14' }, instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 } });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test');

  User           = require('../models/user');
  Transaction    = require('../models/transaction');
  LedgerEntry    = require('../models/ledgerEntry');
  IdempotencyKey = require('../models/idempotencyKey');
  DataPlan       = require('../models/DataPlan');
  ledger         = require('../services/walletLedger');
  funding        = require('../services/walletFunding');
  payStack       = require('../controllers/payStackController');
  payments       = require('../controllers/paymentController');
  bills          = require('../services/vtuAfricaBillsService');
  reconciliation = require('../services/billsReconciliation');
  idempotency    = require('../middleware/idempotency');
  authController = require('../controllers/authController');

  await Promise.all([User, Transaction, LedgerEntry, IdempotencyKey, DataPlan].map((m) => m.init()));
});

after(async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([User, Transaction, LedgerEntry, IdempotencyKey, DataPlan].map((m) => m.collection.deleteMany({})));
  payStack.__setFetchChargeForTests(null);
});

// ── helpers ──────────────────────────────────────────────────────────────────
async function makeUser(balance = 0) {
  seq += 1;
  return User.create({
    firstName: 'Test', lastName: 'User',
    email: `user${seq}@test.local`,
    phone: `+23480000${String(seq).padStart(5, '0')}`,
    passwordHash: 'x',
    transactionPinHash: await bcrypt.hash('123456', 4),
    walletBalance: balance,
  });
}

const balanceOf = async (u) => (await User.findById(u._id)).walletBalance;

async function makeTopup(user, amount = 5000) {
  seq += 1;
  return Transaction.create({
    userId: user._id, type: 'wallet_topup', amount, status: 'pending',
    reference: `PF_TOPUP_TEST_${seq}`, paymentMethod: 'card',
  });
}

function fakeRes() {
  const r = { statusCode: 200, body: null, headers: {}, headersSent: false };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json   = (b) => { r.body = b; r.headersSent = true; return r; };
  r.set    = (k, v) => { r.headers[k] = v; return r; };
  return r;
}

const koraSig = (payload) =>
  crypto.createHmac('sha256', process.env.KORA_SECRET_KEY).update(JSON.stringify(payload.data)).digest('hex');

// ═════════════════════════════════════════════════════════════════════════════
// A. WALLET FUNDING
// ═════════════════════════════════════════════════════════════════════════════

test('A1 signature: accepts valid (data-object and whole-body forms), rejects bad/missing', () => {
  const payload = { event: 'charge.success', data: { reference: 'R1', status: 'success', amount: 100 } };
  const raw = Buffer.from(JSON.stringify(payload));
  const secret = process.env.KORA_SECRET_KEY;

  const sigData = crypto.createHmac('sha256', secret).update(JSON.stringify(payload.data)).digest('hex');
  const sigBody = crypto.createHmac('sha256', secret).update(raw).digest('hex');

  assert.equal(funding.verifyKoraSignature(raw, sigData, secret), true);
  assert.equal(funding.verifyKoraSignature(raw, sigBody, secret), true);
  assert.equal(funding.verifyKoraSignature(raw, 'deadbeef', secret), false);
  assert.equal(funding.verifyKoraSignature(raw, undefined, secret), false);
  assert.equal(funding.verifyKoraSignature(raw, sigData, ''), false);
  assert.equal(funding.verifyKoraSignature(raw, sigData, 'another_secret'), false);
});

test('A2/A3 duplicate + racing webhooks and polls credit exactly once', async () => {
  const user = await makeUser(0);
  const tx   = await makeTopup(user, 5000);
  let providerCalls = 0;
  const fetchCharge = async () => { providerCalls += 1; return { status: 'success', amount: 5000, currency: 'NGN' }; };

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      funding.settleTopup({ reference: tx.reference, fetchCharge, source: i % 2 ? 'webhook' : 'poll' })
    )
  );

  assert.equal(results.filter((r) => r.state === 'credited').length, 1, 'exactly one caller credits');
  assert.equal(await balanceOf(user), 5000);
  assert.equal(await LedgerEntry.countDocuments({ userId: user._id, kind: 'topup' }), 1);
  assert.equal((await Transaction.findById(tx._id)).status, 'success');

  // a later duplicate webhook is a harmless no-op
  const again = await funding.settleTopup({ reference: tx.reference, fetchCharge });
  assert.equal(again.state, 'already_success');
  assert.equal(await balanceOf(user), 5000);
});

test('A2 amount / currency mismatch is never credited', async () => {
  const user = await makeUser(0);
  const tx   = await makeTopup(user, 5000);

  const low = await funding.settleTopup({ reference: tx.reference, fetchCharge: async () => ({ status: 'success', amount: 100, currency: 'NGN' }) });
  assert.equal(low.state, 'amount_mismatch');
  assert.equal(await balanceOf(user), 0);

  const tx2 = await makeTopup(user, 2000);
  const usd = await funding.settleTopup({ reference: tx2.reference, fetchCharge: async () => ({ status: 'success', amount: 2000, currency: 'USD' }) });
  assert.equal(usd.state, 'amount_mismatch');
  assert.equal(await balanceOf(user), 0);
  assert.equal(await LedgerEntry.countDocuments({}), 0);
});

test('A2 provider says pending/failed: no credit, claim released', async () => {
  const user = await makeUser(0);
  const tx   = await makeTopup(user, 1000);
  const pending = await funding.settleTopup({ reference: tx.reference, fetchCharge: async () => ({ status: 'processing', amount: 1000, currency: 'NGN' }) });
  assert.equal(pending.state, 'pending');
  assert.equal((await Transaction.findById(tx._id)).status, 'pending');

  const failed = await funding.settleTopup({ reference: tx.reference, fetchCharge: async () => ({ status: 'failed', amount: 1000, currency: 'NGN' }) });
  assert.equal(failed.state, 'failed');
  assert.equal(await balanceOf(user), 0);
});

test('A2 provider unreachable: claim is released so a retry can succeed', async () => {
  const user = await makeUser(0);
  const tx   = await makeTopup(user, 1000);
  await assert.rejects(funding.settleTopup({ reference: tx.reference, fetchCharge: async () => { throw new Error('network down'); } }));
  assert.equal((await Transaction.findById(tx._id)).status, 'pending');
  const ok = await funding.settleTopup({ reference: tx.reference, fetchCharge: async () => ({ status: 'success', amount: 1000, currency: 'NGN' }) });
  assert.equal(ok.state, 'credited');
});

test('A1/A3 webhook handler: bad signature -> 401 no credit; duplicates credit once', async () => {
  const user = await makeUser(0);
  const tx   = await makeTopup(user, 3000);
  payStack.__setFetchChargeForTests(async () => ({ status: 'success', amount: 3000, currency: 'NGN' }));

  const payload = { event: 'charge.success', data: { reference: tx.reference, status: 'success', amount: 3000 } };
  const raw = Buffer.from(JSON.stringify(payload));

  const bad = fakeRes();
  await payStack.handleWebhook({ body: raw, headers: { 'x-korapay-signature': 'nope' } }, bad);
  assert.equal(bad.statusCode, 401);
  assert.equal(await balanceOf(user), 0);

  const good = () => ({ body: raw, headers: { 'x-korapay-signature': koraSig(payload) } });
  const rs = await Promise.all(Array.from({ length: 5 }, async () => { const r = fakeRes(); await payStack.handleWebhook(good(), r); return r; }));
  rs.forEach((r) => assert.equal(r.statusCode, 200));
  assert.equal(await balanceOf(user), 3000);
  assert.equal(await LedgerEntry.countDocuments({ kind: 'topup' }), 1);
});

test('A2 /verify is scoped to the calling user', async () => {
  const owner = await makeUser(0);
  const other = await makeUser(0);
  const tx    = await makeTopup(owner, 1000);
  payStack.__setFetchChargeForTests(async () => ({ status: 'success', amount: 1000, currency: 'NGN' }));

  const res = fakeRes();
  await payStack.verifyPayment({ params: { reference: tx.reference }, user: { _id: other._id } }, res);
  assert.equal(res.statusCode, 404);
  assert.equal(await balanceOf(owner), 0);

  const res2 = fakeRes();
  await payStack.verifyPayment({ params: { reference: tx.reference }, user: { _id: owner._id } }, res2);
  assert.equal(res2.body.status, 'success');
  assert.equal(await balanceOf(owner), 1000);
});

// ═════════════════════════════════════════════════════════════════════════════
// B. PURCHASES
// ═════════════════════════════════════════════════════════════════════════════

test('B5 concurrent debits never overspend or go negative', async () => {
  const user = await makeUser(1000);
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) =>
      ledger.debit({ userId: user._id, amount: 300, kind: 'purchase', reference: `race-${i}` })
    )
  );
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  assert.equal(ok, 3, 'only 3 x 300 fits in 1000');
  assert.equal(await balanceOf(user), 100);
  assert.equal(await LedgerEntry.countDocuments({ userId: user._id, direction: 'debit' }), 3);
  results.filter((r) => r.status === 'rejected').forEach((r) => assert.equal(r.reason.code, 'INSUFFICIENT_FUNDS'));
});

test('B8 reversal is idempotent under concurrency', async () => {
  const user = await makeUser(0);
  await User.updateOne({ _id: user._id }, { walletBalance: 1000 });
  const tx = await Transaction.create({
    userId: user._id, type: 'airtime', serviceID: 'mtn', phoneNumber: '08030000000',
    amount: 500, reference: 'rev-1', status: 'pending', paymentMethod: 'wallet',
  });
  await ledger.debit({ userId: user._id, amount: 500, kind: 'purchase', reference: 'rev-1' });
  assert.equal(await balanceOf(user), 500);

  const rs = await Promise.all(Array.from({ length: 6 }, () => funding.reversePurchase({ tx, reason: 'vendor failed' })));
  assert.equal(rs.filter((r) => r.reversed).length, 1);
  assert.equal(await balanceOf(user), 1000, 'refunded once, not six times');
  assert.equal(await LedgerEntry.countDocuments({ kind: 'reversal' }), 1);
});

async function buyAirtimeAs(user, body = {}) {
  const res = fakeRes();
  await payments.buyAirtime({
    body: { phoneNumber: '08031234567', amount: 500, network: 'mtn', pin: '123456', ...body },
    user: { id: user._id },
  }, res);
  return res;
}

test('B8 vendor definite failure => wallet reversed automatically', async () => {
  const user = await makeUser(10000);
  bills.purchaseAirtime = async () => { const e = new Error('Amount is below our minimum'); e.code = 405; throw e; };

  const res = await buyAirtimeAs(user);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.success, false);
  assert.equal(await balanceOf(user), 10000, 'money back');
  const tx = await Transaction.findOne({ userId: user._id });
  assert.equal(tx.status, 'failed');
  assert.equal(await LedgerEntry.countDocuments({ userId: user._id, kind: 'purchase' }), 1);
  assert.equal(await LedgerEntry.countDocuments({ userId: user._id, kind: 'reversal' }), 1);
});

test('B8 vendor TIMEOUT => held pending (no refund), then reconciled both ways', async () => {
  const user = await makeUser(10000);
  bills.purchaseAirtime = async () => { const e = new Error('timeout of 30000ms exceeded'); e.code = 'ECONNABORTED'; throw e; };

  const res = await buyAirtimeAs(user);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.pending, true);

  const tx = await Transaction.findOne({ userId: user._id });
  assert.equal(tx.status, 'pending');
  assert.ok(tx.metadata.vendorRef, 'vendor reference saved so we can query later');
  const debited = 10000 - (await balanceOf(user));
  assert.ok(debited >= 500, 'customer is still debited while we find out');
  assert.equal(await LedgerEntry.countDocuments({ kind: 'reversal' }), 0);

  // vendor says: still processing -> nothing changes
  let s = await reconciliation.resolvePendingBills({ graceMs: 0, queryVtuAfrica: async () => ({ outcome: 'pending' }) });
  assert.equal(s.stillPending, 1);
  assert.equal((await Transaction.findById(tx._id)).status, 'pending');

  // vendor says: it WAS delivered -> success, no refund
  s = await reconciliation.resolvePendingBills({ graceMs: 0, queryVtuAfrica: async () => ({ outcome: 'success', raw: { Status: 'Completed' } }) });
  assert.equal(s.success, 1);
  assert.equal((await Transaction.findById(tx._id)).status, 'success');
  assert.equal(10000 - (await balanceOf(user)), debited, 'no refund for a delivered purchase');
});

test('B8 timeout then vendor confirms failure => refunded exactly once', async () => {
  const user = await makeUser(10000);
  bills.purchaseAirtime = async () => { const e = new Error('socket hang up'); e.code = 'ECONNRESET'; throw e; };
  await buyAirtimeAs(user);
  const tx = await Transaction.findOne({ userId: user._id });

  const failedQuery = async () => ({ outcome: 'failed', reason: 'Vendor: failed', raw: { Status: 'Failed' } });
  await reconciliation.resolvePendingBills({ graceMs: 0, queryVtuAfrica: failedQuery });
  await reconciliation.resolvePendingBills({ graceMs: 0, queryVtuAfrica: failedQuery }); // second run is a no-op

  assert.equal(await balanceOf(user), 10000);
  assert.equal((await Transaction.findById(tx._id)).status, 'refunded');
  assert.equal(await LedgerEntry.countDocuments({ kind: 'reversal' }), 1);
});

test('B8 VTU Africa code 104 (already processed) is treated as unknown, not failed', async () => {
  const user = await makeUser(10000);
  bills.purchaseAirtime = async () => { const e = new Error('already processed'); e.code = 104; throw e; };
  const res = await buyAirtimeAs(user);
  assert.equal(res.statusCode, 202);
  assert.equal(await LedgerEntry.countDocuments({ kind: 'reversal' }), 0);
});

test('B5 insufficient balance is refused before any vendor call', async () => {
  const user = await makeUser(100);
  let called = false;
  bills.purchaseAirtime = async () => { called = true; return {}; };
  const res = await buyAirtimeAs(user, { amount: 500 });
  assert.equal(res.statusCode, 400);
  assert.equal(called, false);
  assert.equal(await balanceOf(user), 100);
});

test('B9 data price comes from the server catalogue, not the client', async () => {
  const user = await makeUser(50000);
  await DataPlan.create({
    network: 'MTN', serviceType: 'SME', serviceCode: 'MTNSME', dataPlanCode: 'P5GB',
    description: 'MTN SME', size: '5GB', validity: '30 Days', costPrice: 1500, provider: 'vtuafrica',
  });
  let vendorCalled = false;
  bills.purchaseData = async () => { vendorCalled = true; return { referenceId: 'x', raw: {} }; };

  const res = fakeRes();
  await payments.buyDataBundle({
    body: { phoneNumber: '08031234567', amount: 100, network: 'mtn', variation_code: 'P5GB', pin: '123456' },
    user: { id: user._id },
  }, res);

  assert.equal(res.statusCode, 409, 'cheap client price on an expensive plan is rejected');
  assert.equal(vendorCalled, false);
  assert.equal(await balanceOf(user), 50000);
  assert.equal(await Transaction.countDocuments({}), 0);

  // correct price works and charges the server price
  const ok = fakeRes();
  await payments.buyDataBundle({
    body: { phoneNumber: '08031234567', amount: 1500, network: 'mtn', variation_code: 'P5GB', pin: '123456' },
    user: { id: user._id },
  }, ok);
  assert.equal(ok.statusCode, 200);
  assert.ok(50000 - (await balanceOf(user)) >= 1500);

  // unknown plan code
  const bad = fakeRes();
  await payments.buyDataBundle({
    body: { phoneNumber: '08031234567', amount: 100, network: 'mtn', variation_code: 'NOPE', pin: '123456' },
    user: { id: user._id },
  }, bad);
  assert.equal(bad.statusCode, 400);
});

test('B6 idempotency: same key replays; in-flight => 409; different body => 422', async () => {
  const user = await makeUser(0);
  const mw = idempotency();
  const mk = (key, body) => ({
    get: (h) => (h.toLowerCase() === 'idempotency-key' ? key : undefined),
    method: 'POST', baseUrl: '/api/payments', path: '/buy-airtime',
    body, user: { _id: user._id },
  });

  // first request runs and stores its answer
  let ran = 0;
  const r1 = fakeRes();
  await mw(mk('key-12345678', { amount: 500, pin: '111111' }), r1, () => { ran += 1; r1.status(200).json({ success: true, reference: 'abc' }); });
  assert.equal(ran, 1);
  await new Promise((r) => setTimeout(r, 100)); // let the async store finish

  // retry with the same key: replay, handler NOT run again
  const r2 = fakeRes();
  let ran2 = 0;
  await mw(mk('key-12345678', { amount: 500, pin: '222222' }), r2, () => { ran2 += 1; });
  assert.equal(ran2, 0);
  assert.equal(r2.body.reference, 'abc');
  assert.equal(r2.headers['Idempotent-Replayed'], 'true');

  // same key, different request
  const r3 = fakeRes();
  await mw(mk('key-12345678', { amount: 9999 }), r3, () => {});
  assert.equal(r3.statusCode, 422);

  // still in flight
  const rA = fakeRes();
  await mw(mk('key-inflight-1', { amount: 1 }), rA, () => { /* never responds */ });
  const rB = fakeRes();
  await mw(mk('key-inflight-1', { amount: 1 }), rB, () => {});
  assert.equal(rB.statusCode, 409);

  // malformed key
  const rC = fakeRes();
  await mw(mk('bad key!', {}), rC, () => {});
  assert.equal(rC.statusCode, 400);
});

test('B6 idempotency end-to-end: double-submitted purchase charges once', async () => {
  const user = await makeUser(10000);
  bills.purchaseAirtime = async ({ ref }) => ({ referenceId: ref, raw: {}, vtuAfricaCommission: 0 });
  const mw = idempotency();

  const send = async () => {
    const res = fakeRes();
    const req = {
      get: (h) => (h.toLowerCase() === 'idempotency-key' ? 'tap-tap-0001' : undefined),
      method: 'POST', baseUrl: '/api/payments', path: '/buy-airtime',
      body: { phoneNumber: '08031234567', amount: 500, network: 'mtn', pin: '123456' },
      user: { id: user._id, _id: user._id },
    };
    await mw(req, res, async () => { await payments.buyAirtime(req, res); });
    return res;
  };

  const first = await send();
  await new Promise((r) => setTimeout(r, 100));
  const second = await send();

  assert.equal(first.statusCode, 200);
  assert.equal(second.headers['Idempotent-Replayed'], 'true');
  assert.equal(await Transaction.countDocuments({ userId: user._id }), 1, 'one purchase, not two');
  assert.equal(await LedgerEntry.countDocuments({ userId: user._id, kind: 'purchase' }), 1);
});

// ═════════════════════════════════════════════════════════════════════════════
// STOP-SHIP FIXES
// ═════════════════════════════════════════════════════════════════════════════

test('S1 add-test-funds is OFF by default and impossible in production', async () => {
  const user = await makeUser(0);
  const call = async () => { const res = fakeRes(); await authController.addTestFunds({ body: { amount: 5000 }, user: { id: user._id, phone: user.phone } }, res, (e) => { throw e; }); return res; };

  delete process.env.ENABLE_TEST_FUNDS;
  assert.equal((await call()).statusCode, 404);

  process.env.ENABLE_TEST_FUNDS = 'true';
  process.env.NODE_ENV = 'production';
  assert.equal((await call()).statusCode, 404, 'flag on but production => still off');
  assert.equal(await balanceOf(user), 0);

  process.env.NODE_ENV = 'test';
  delete process.env.TEST_FUNDS_ALLOWED_USERS;
  assert.equal((await call()).statusCode, 404, 'flag on but nobody allowlisted => fail closed');
  assert.equal(await balanceOf(user), 0);

  process.env.TEST_FUNDS_ALLOWED_USERS = `${user.email}|${user.phone}`;
  const ok = await call();
  assert.equal(ok.statusCode, 200);
  assert.equal(await balanceOf(user), 5000);
  assert.equal(await LedgerEntry.countDocuments({ kind: 'test_funds' }), 1);
  delete process.env.ENABLE_TEST_FUNDS;
  delete process.env.TEST_FUNDS_ALLOWED_USERS;
});

test('S2 legacy airtime-to-cash webhook is off by default (cannot be used to mint money)', async () => {
  const user = await makeUser(0);
  const tx = await Transaction.create({
    userId: user._id, type: 'airtime_conversion', amount: 700, reference: 'a2c-1',
    status: 'pending', paymentMethod: 'airtime',
  });
  delete process.env.LEGACY_A2C_WEBHOOK_ENABLED;
  const res = fakeRes();
  await payments.handleAirtimeToCashWebhook({ body: { ref: tx.reference, status: 'Completed', credit: 1000000 } }, res);
  assert.equal(res.statusCode, 404);
  assert.equal(await balanceOf(user), 0);
});

test('S2 airtime-to-cash credit: only the server-computed amount, only once', async () => {
  const user = await makeUser(0);
  const tx = await Transaction.create({
    userId: user._id, type: 'airtime_conversion', amount: 700, reference: 'a2c-2',
    status: 'pending', paymentMethod: 'airtime',
  });
  const rs = await Promise.all(Array.from({ length: 6 }, () => funding.settleAirtimeToCash({ reference: tx.reference })));
  assert.equal(rs.filter((r) => r.state === 'credited').length, 1);
  assert.equal(await balanceOf(user), 700, 'exactly the pre-computed payout');
  assert.equal(await LedgerEntry.countDocuments({ kind: 'a2c_credit' }), 1);
});

test('A4 creditOnce / refundWalletBalance: same reference credits once, leaves a ledger entry', async () => {
  const user = await makeUser(100);
  const rs = await Promise.all(Array.from({ length: 8 }, () =>
    ledger.creditOnce({ userId: user._id, amount: 250, kind: 'referral_milestone', reference: `milestone:${user._id}:10` })));
  assert.equal(rs.filter((r) => !r.duplicate).length, 1);
  assert.equal(await balanceOf(user), 350);
  assert.equal(await LedgerEntry.countDocuments({ userId: user._id, kind: 'referral_milestone' }), 1);

  const { refundWalletBalance } = require('../util/paymentHelper');
  const u = await User.findById(user._id).select('+walletBalance');
  await refundWalletBalance(u, 50, null, { reference: 'recon-ref-1', kind: 'reversal' });
  await refundWalletBalance(u, 50, null, { reference: 'recon-ref-1', kind: 'reversal' });
  assert.equal(await balanceOf(user), 400, 'second refund with same reference is skipped');
});
