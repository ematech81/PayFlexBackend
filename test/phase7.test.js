// Business rule: on AIRTIME and DATA purchases a user is never charged more than ₦5
// above the face value (airtime) / vendor plan price (data) — markup + pay-for-others fee combined.
process.env.NODE_ENV = 'test';
process.env.KORA_SECRET_KEY = 'test_secret_not_a_real_key';
process.env.BILLS_PROVIDER = 'vtuafrica';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const pricing = require('../services/pricingService');
const CAP = 5;
const near = (a, b) => Math.abs(a - b) < 0.0001;

// ── pure pricing ─────────────────────────────────────────────────────────────
test('airtime: own number pays face value; for others at most ₦5 extra; ₦100 never above ₦105', () => {
  const amounts = [50, 99, 100, 150, 200, 500, 1000, 2500, 5000, 10000, 50000];
  for (const network of ['mtn', 'airtel', 'glo', '9mobile', 'etisalat', 'MTN', 'unknown']) {
    for (const amount of amounts) {
      const own = pricing.getAirtimePrice({ network, amount, forSomeoneElse: false });
      assert.equal(own.userPays, amount, `${network} ${amount} own number`);
      assert.equal(own.recipientFee, 0);

      const other = pricing.getAirtimePrice({ network, amount, forSomeoneElse: true });
      assert.ok(other.userPays - amount <= CAP, `${network} ${amount} others: +${other.userPays - amount}`);
      assert.ok(other.userPays >= amount);
      assert.ok(other.recipientFee <= CAP);
    }
  }
  assert.ok(pricing.getAirtimePrice({ network: 'mtn', amount: 100, forSomeoneElse: true }).userPays <= 105);
});

test('airtime: the network % is our vendor discount and is never added to what the user pays', () => {
  const p = pricing.getAirtimePrice({ network: 'airtel', amount: 1000 });
  assert.equal(p.userPays, 1000);
  assert.ok(near(p.ourCost, 965), 'we pay the vendor 96.5% (Airtel discount 3.5%)');
  assert.ok(near(p.ourMargin, 35));
});

test('data: every plan price is at most ₦5 above the vendor price, self or for others; ₦100 plan <= ₦105', () => {
  const costs = [0, 1, 50, 99.5, 100, 199, 200, 350, 500, 1000, 1500, 2500, 5000, 10000, 20000, 75000, 100000];
  for (const vtpassCost of costs) {
    for (const forSomeoneElse of [false, true]) {
      const p = pricing.getDataPrice({ vtpassCost, forSomeoneElse });
      const extra = Math.round((p.userPays - vtpassCost) * 100) / 100;
      assert.ok(extra <= CAP, `cost ${vtpassCost} others=${forSomeoneElse}: +${extra}`);
      assert.ok(extra >= 0);
      assert.ok(near(p.ourMargin, extra), 'recorded margin equals what the user was actually charged');
      assert.ok(p.recipientFee <= p.ourMargin);
      assert.equal(p.ourCost, vtpassCost);
    }
  }
  assert.ok(pricing.getDataPrice({ vtpassCost: 100, forSomeoneElse: true }).userPays <= 105);
});

test('pricing rejects nonsense input instead of mispricing', () => {
  assert.throws(() => pricing.getAirtimePrice({ network: 'mtn', amount: 0 }));
  assert.throws(() => pricing.getAirtimePrice({ network: 'mtn', amount: -100 }));
  assert.throws(() => pricing.getAirtimePrice({ network: 'mtn', amount: NaN }));
  assert.throws(() => pricing.getDataPrice({ vtpassCost: -1 }));
  assert.throws(() => pricing.getDataPrice({ vtpassCost: 'abc' }));
});

test('the cap cannot be raised through the environment (only lowered)', () => {
  const run = (env) => JSON.parse(execFileSync(process.execPath, ['-e', `
    const p = require('./services/pricingService');
    const d = p.getDataPrice({ vtpassCost: 1000, forSomeoneElse: true });
    const a = p.getAirtimePrice({ network: 'mtn', amount: 1000, forSomeoneElse: true });
    console.log(JSON.stringify({ dataExtra: d.userPays - 1000, airExtra: a.userPays - 1000 }));
  `], { cwd: require('node:path').join(__dirname, '..'), env: { ...process.env, ...env }, encoding: 'utf8' }).trim().split('\n').pop());

  const hostile = { PRICING_DATA_MIN_MARGIN: '50', PRICING_DATA_MARKUP: '0.2', PRICING_RECIPIENT_FEE_AIRTIME_DATA: '100', PRICING_AIRTIME_DATA_MAX_SURCHARGE: '500' };
  assert.deepEqual(run(hostile), { dataExtra: 5, airExtra: 5 });
  assert.deepEqual(run({ ...hostile, PRICING_AIRTIME_DATA_MAX_SURCHARGE: '2' }), { dataExtra: 2, airExtra: 2 });
  assert.deepEqual(run({ ...hostile, PRICING_AIRTIME_DATA_MAX_SURCHARGE: '0' }), { dataExtra: 0, airExtra: 0 });
  assert.deepEqual(run({ ...hostile, PRICING_AIRTIME_DATA_MAX_SURCHARGE: 'abc' }), { dataExtra: 5, airExtra: 5 });
  assert.deepEqual(run({ ...hostile, PRICING_AIRTIME_DATA_MAX_SURCHARGE: '-3' }), { dataExtra: 5, airExtra: 5 });
});

test('catalog advertises the cap and the capped pay-for-others fee', () => {
  const c = pricing.getCatalog();
  assert.equal(c.airtime.maxSurcharge, CAP); assert.equal(c.data.maxSurcharge, CAP);
  assert.ok(c.airtime.recipientFee <= CAP); assert.ok(c.data.recipientFee <= CAP);
});

// ── through the real controllers (in-memory DB, vendor stubbed) ───────────────
let replSet, User, Transaction, DataPlan, payments, bills, seq = 0;
before(async () => {
  replSet = await MongoMemoryReplSet.create({ binary: { version: process.env.MONGOMS_VERSION || '6.0.14' }, instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 } });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p7');
  User = require('../models/user'); Transaction = require('../models/transaction'); DataPlan = require('../models/DataPlan');
  payments = require('../controllers/paymentController'); bills = require('../services/vtuAfricaBillsService');
});
after(async () => { await mongoose.disconnect(); await replSet?.stop(); });
beforeEach(async () => { await Promise.all([User, Transaction, DataPlan].map((m) => m.collection.deleteMany({}))); });

const fakeRes = () => {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
async function makeUser(balance) {
  seq += 1;
  return User.create({
    firstName: 'T', lastName: 'U', email: `p7_${seq}@test.local`, phone: `+23480000${String(seq).padStart(5, '0')}`,
    passwordHash: 'x', transactionPinHash: await bcrypt.hash('123456', 4), walletBalance: balance,
  });
}
const balanceOf = async (u) => (await User.findById(u._id)).walletBalance;

test('buyAirtime charges ₦100 for own number and at most ₦105 for someone else', async () => {
  bills.purchaseAirtime = async () => ({ referenceId: 'r', raw: {}, vtuAfricaCommission: 0 });
  const u = await makeUser(10000);

  const own = fakeRes();
  await payments.buyAirtime({ body: { phoneNumber: u.phone, amount: 100, network: 'mtn', pin: '123456' }, user: { id: u._id } }, own);
  assert.equal(own.statusCode, 200, JSON.stringify(own.body));
  assert.equal(10000 - (await balanceOf(u)), 100);

  const other = fakeRes();
  await payments.buyAirtime({ body: { phoneNumber: '08031234567', amount: 100, network: 'mtn', pin: '123456' }, user: { id: u._id } }, other);
  assert.equal(other.statusCode, 200, JSON.stringify(other.body));
  assert.equal(10000 - 100 - (await balanceOf(u)), 105);

  const tx = await Transaction.findOne({ userId: u._id, forSomeoneElse: true });
  assert.equal(tx.amount, 105); assert.equal(tx.userPaid, 105); assert.equal(tx.recipientFee, 5);
});

test('buyDataBundle charges plan price + at most ₦5, and the plan list shows the same price', async () => {
  bills.purchaseData = async () => ({ referenceId: 'r', raw: {} });
  const u = await makeUser(50000);
  await DataPlan.create({ network: 'MTN', serviceType: 'SME', serviceCode: 'MTNSME', dataPlanCode: 'P100', description: 'd', size: '100MB', validity: '1 Day', costPrice: 100, provider: 'vtuafrica' });
  await DataPlan.create({ network: 'MTN', serviceType: 'SME', serviceCode: 'MTNSME', dataPlanCode: 'P5GB', description: 'd', size: '5GB', validity: '30 Days', costPrice: 1500, provider: 'vtuafrica' });

  const list = fakeRes();
  await payments.getDataPlans({ query: { network: 'mtn' }, user: { id: u._id } }, list);
  const plans = list.body.content.variations;
  assert.equal(plans.length, 2);
  for (const p of plans) assert.ok(p.userPays - p.variation_amount <= CAP && p.userPays >= p.variation_amount, `${p.name}: ${p.userPays}`);
  assert.equal(plans.find((p) => p.variation_code === 'P100').userPays, 105);

  for (const [code, amount, expected] of [['P100', 100, 105], ['P5GB', 1500, 1505]]) {
    for (const phone of [u.phone, '08031234567']) {
      const before = await balanceOf(u);
      const res = fakeRes();
      await payments.buyDataBundle({ body: { phoneNumber: phone, amount, network: 'mtn', variation_code: code, pin: '123456' }, user: { id: u._id } }, res);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(before - (await balanceOf(u)), expected, `${code} to ${phone}`);
    }
  }
});
