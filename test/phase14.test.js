'use strict';

/**
 * Bus purchase: server-side price, seat hold, buy, refund/release on failure.
 * MERPI is stubbed (merpi.get / post / delete are replaced); no network, no live key, no real money.
 */

process.env.NODE_ENV = 'test';
process.env.KORA_SECRET_KEY = 'test_secret_not_a_real_key';
process.env.BILLS_PROVIDER = 'vtuafrica';

const { test, before, after, beforeEach } = require('node:test');
const assert   = require('node:assert/strict');
const bcrypt   = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet; let seq = 0;
let User, MerpiTransaction, LedgerEntry, merpi, ctrl, cat, busBooking;
const realGet = {};

before(async () => {
  replSet = await MongoMemoryReplSet.create({ binary: { version: process.env.MONGOMS_VERSION || '6.0.14' }, instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 } });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_bus');
  User = require('../models/user');
  MerpiTransaction = require('../models/merpiTransaction');
  LedgerEntry = require('../models/ledgerEntry');
  merpi = require('../services/merpiService');
  ctrl = require('../controllers/merpiController');
  cat = require('../services/busCatalog');
  busBooking = require('../services/busBooking');
  Object.assign(realGet, { get: merpi.get, post: merpi.post, delete: merpi.delete });
  await Promise.all([User, LedgerEntry].map((m) => m.init())); // MerpiTransaction has a duplicate `reference` index declaration; init() would throw
});

after(async () => {
  Object.assign(merpi, realGet);
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([User, MerpiTransaction, LedgerEntry].map((m) => m.collection.deleteMany({})));
  cat._resetForTests();
});

const rawRoute = (over = {}) => ({
  id: 10, price: 2625, schedule_type: 'timed',
  price_breakdown: { ticket_price: 2500, convenience_fee: 50, merchant_commission: 75 },
  from: { address: 'A', city: { id: 2, name: 'Aba', state: { id: 1, name: 'Abia' } } },
  to:   { address: 'B', city: { id: 4, name: 'Lagos', state: { id: 2, name: 'Lagos' } } },
  terminal: { id: 7, name: 'Terminal One' },
  business: { id: 'biz-1', name: 'GUO', photo: null, slug: 'guo', type: 'bus' },
  ...over,
});

/** Install MERPI stubs; returns the call log. */
function stubMerpi({ routes = [rawRoute()], hold, buy, release } = {}) {
  const calls = { post: [], del: [] };
  merpi.get = async () => ({ data: { data: { routes, next_page: null } } });
  merpi.post = async (path, body) => {
    calls.post.push({ path, body });
    const h = path.includes('/validate') ? (hold || (() => ({ data: { data: { reservations: [{ reservation_id: 'res-1' }] } } }))) : (buy || (() => ({ data: { data: { reference: 'MER-1' } } })));
    const r = h(body);
    if (r instanceof Error) throw r;
    return r;
  };
  merpi.delete = async (path, opts) => { calls.del.push({ path, opts }); if (release instanceof Error) throw release; return { data: {} }; };
  return calls;
}
const httpErr = (status, message = 'x') => Object.assign(new Error(message), { response: { status, data: { message } } });
const netErr  = () => new Error('timeout of 30000ms exceeded');

async function makeUser(balance = 100000) {
  seq += 1;
  return User.create({
    firstName: 'Test', lastName: 'User', email: `bus${seq}@test.local`, phone: `+23481000${String(seq).padStart(5, '0')}`,
    passwordHash: 'x', transactionPinHash: await bcrypt.hash('123456', 4), walletBalance: balance,
  });
}
const balanceOf = async (u) => (await User.findById(u._id)).walletBalance;

function fakeRes() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
const future = () => { const d = new Date(Date.now() + 5 * 864e5); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const customer = () => ({ name: 'Ada Obi', email: 'ada@test.local', phone_number: '08031234567' });
const timedBody = (over = {}) => ({
  schedule_type: 'timed', route_id: 10, business_id: 'biz-1', schedule_id: 5, seats: [11, 12],
  departure_date: `${future()} 07:00`, customer_info: customer(), amount: 5250, ...over,
});
const randomBody = (over = {}) => ({
  schedule_type: 'random', route_id: 10, business_id: 'biz-1', schedule_id: 5, bus_id: 3, no_of_passengers: 2,
  departure_date: future(), departure_time: '09:30', customer_info: customer(), amount: 5250, ...over,
});

async function buy(user, body) {
  const res = fakeRes();
  await ctrl.buyBusTicket({ user: { id: user._id }, body }, res);
  return res;
}

// ── planning / price ──────────────────────────────────────────────────────────
const plan = (body) => busBooking.planBooking(body, { normalisePhone: (p) => `234${String(p).replace(/^0/, '')}` });

test('price comes from the server: tampered amount is rejected, exact amount accepted', async () => {
  stubMerpi();
  const low = await plan(timedBody({ amount: 100 }));
  assert.equal(low.error.code, 'PRICE_CHANGED'); assert.equal(low.error.status, 409);
  const high = await plan(timedBody({ amount: 99999 }));
  assert.equal(high.error.code, 'PRICE_CHANGED');
  const ok = await plan(timedBody());
  assert.equal(ok.plan.charge, 2625 * 2);
});

test('random schedule: never below the route price, never absurdly above', async () => {
  stubMerpi({ routes: [rawRoute({ schedule_type: 'random' })] });
  assert.equal((await plan(randomBody({ amount: 5000 }))).error.code, 'PRICE_CHANGED');
  assert.equal((await plan(randomBody({ amount: 5250 * 4 }))).error.code, 'PRICE_CHANGED');
  assert.equal((await plan(randomBody({ amount: 5500 }))).plan.charge, 5500);
});

test('rejects bad input: seats, duplicates, past dates, missing trip ids, unknown route', async () => {
  stubMerpi();
  assert.ok((await plan(timedBody({ seats: [] }))).error);
  assert.ok((await plan(timedBody({ seats: [1, 1] }))).error);
  assert.ok((await plan(timedBody({ seats: Array.from({ length: 11 }, (_, i) => i + 1) }))).error);
  assert.ok((await plan(timedBody({ departure_date: '2020-01-01 07:00' }))).error);
  assert.equal((await plan(timedBody({ business_id: undefined }))).error.code, 'STALE_TRIP');
  assert.equal((await plan(timedBody({ route_id: 999 }))).error.code, 'ROUTE_GONE');
  assert.ok((await plan(timedBody({ customer_info: { name: 'A' } }))).error);
});

test('hold payload follows the MERPI schema (schedule_type metadata) and matches the buy identity', async () => {
  stubMerpi();
  const { plan: p } = await plan(timedBody());
  const hold = busBooking.holdPayload(p);
  assert.deepEqual(hold.tickets[0].metadata.schedule_type, 'timed');
  assert.deepEqual(hold.tickets[0].metadata.seat_ids, [11, 12]);
  assert.equal(hold.tickets[0].ticket_type, 'bus'); assert.equal(hold.tickets[0].quantity, 2); assert.equal(hold.tickets[0].resource_id, 5);
  const buyP = busBooking.buyPayload(p, ['res-1'], 'REF');
  assert.deepEqual(buyP.reservation_ids, ['res-1']);
  assert.equal(buyP.customer_info.email, hold.customer_info.email);
  assert.equal(buyP.customer_info.phone_number, hold.customer_info.phone_number);
});

// ── purchase flow ─────────────────────────────────────────────────────────────
test('success: charges the SERVER price, holds before buying, confirms the record', async () => {
  const calls = stubMerpi(); const u = await makeUser(100000);
  const res = await buy(u, timedBody());
  assert.equal(res.body.success, true);
  assert.equal(await balanceOf(u), 100000 - 5250);
  assert.deepEqual(calls.post.map((c) => c.path), ['/v1/merpi/validate', '/v2/merpi/transport/buy/tickets']);
  assert.deepEqual(calls.post[1].body.reservation_ids, ['res-1']);
  const t = await MerpiTransaction.findOne({ userId: u._id });
  assert.equal(t.status, 'confirmed'); assert.equal(t.amount, 5250);
});

test('tampered amount: no charge, MERPI never called', async () => {
  const calls = stubMerpi(); const u = await makeUser(100000);
  const res = await buy(u, timedBody({ amount: 1 }));
  assert.equal(res.statusCode, 409); assert.equal(res.body.code, 'PRICE_CHANGED');
  assert.equal(await balanceOf(u), 100000); assert.equal(calls.post.length, 0);
  assert.equal(await MerpiTransaction.countDocuments({}), 0);
});

test('insufficient balance: rejected before any hold', async () => {
  const calls = stubMerpi(); const u = await makeUser(1000);
  const res = await buy(u, timedBody());
  assert.equal(res.statusCode, 400); assert.equal(calls.post.length, 0); assert.equal(await balanceOf(u), 1000);
});

test('seats taken at HOLD (409): wallet refunded, nothing bought', async () => {
  const calls = stubMerpi({ hold: () => httpErr(409, 'Insufficient inventory') }); const u = await makeUser(100000);
  const res = await buy(u, timedBody());
  assert.equal(res.statusCode, 409); assert.match(res.body.message, /seats were just taken/i);
  assert.equal(await balanceOf(u), 100000);
  assert.equal(calls.post.length, 1);
  assert.equal((await MerpiTransaction.findOne({ userId: u._id })).status, 'failed');
});

test('BUY fails with an answer from MERPI: holds released, wallet refunded exactly once', async () => {
  const calls = stubMerpi({ buy: () => httpErr(409, 'seat gone') }); const u = await makeUser(100000);
  const res = await buy(u, timedBody());
  assert.equal(res.body.success, false);
  assert.equal(await balanceOf(u), 100000);
  assert.deepEqual(calls.del.map((d) => d.path), ['/v1/merpi/validate/res-1']);
  assert.equal((await MerpiTransaction.findOne({ userId: u._id })).status, 'failed');
  const refunds = await LedgerEntry.countDocuments({ userId: u._id, kind: 'refund' });
  assert.equal(refunds, 1);
});

test('BUY gets NO answer (timeout): not refunded automatically, left pending for manual check', async () => {
  stubMerpi({ buy: () => netErr() }); const u = await makeUser(100000);
  const res = await buy(u, timedBody());
  assert.equal(res.statusCode, 202); assert.equal(res.body.pending, true);
  assert.equal(await balanceOf(u), 100000 - 5250, 'money stays held until someone confirms with MERPI');
  const t = await MerpiTransaction.findOne({ userId: u._id });
  assert.equal(t.status, 'pending'); assert.equal(t.bookingDetails.unconfirmed, true);
});

test('hold with no reservation id is treated as a failure and refunded', async () => {
  stubMerpi({ hold: () => ({ data: { data: { reservations: [] } } }) }); const u = await makeUser(100000);
  const res = await buy(u, timedBody());
  assert.equal(res.body.success, false); assert.equal(await balanceOf(u), 100000);
});

test('random schedule sends the random payload shape', async () => {
  const calls = stubMerpi({ routes: [rawRoute({ schedule_type: 'random' })] }); const u = await makeUser(100000);
  const res = await buy(u, randomBody());
  assert.equal(res.body.success, true);
  const hold = calls.post[0].body.tickets[0];
  assert.deepEqual(hold.metadata, { schedule_type: 'random', bus_id: 3, route_id: 10, departure_date: future() });
  const b = calls.post[1].body;
  assert.equal(b.no_of_passengers, 2); assert.equal(b.departure_time, '09:30'); assert.equal(b.merchant_reference.startsWith('BUSTICKET'), true);
});
