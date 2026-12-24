'use strict';
process.env.NODE_ENV = 'test';

const { test, before, after } = require('node:test');
const assert   = require('node:assert/strict');
const fs       = require('node:fs');
const path     = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet, User, Transaction, SupportReport, support, flags;
let seq = 0;

before(async () => {
  replSet = await MongoMemoryReplSet.create({
    binary: { version: process.env.MONGOMS_VERSION || '6.0.14' },
    instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 },
  });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p2');
  User          = require('../models/user');
  Transaction   = require('../models/transaction');
  SupportReport = require('../models/supportReport');
  support       = require('../controllers/supportController');
  flags         = require('../middleware/featureFlags');
});
after(async () => { await mongoose.disconnect(); await replSet.stop(); });

const mockRes = () => {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
async function makeUser() {
  seq += 1;
  return User.create({ firstName: 'T', lastName: 'U', email: `p2u${seq}@test.local`, phone: `+23481111${String(seq).padStart(5, '0')}`, passwordHash: 'x' });
}
async function makeTx(user) {
  seq += 1;
  return Transaction.create({ userId: user._id, type: 'airtime', serviceID: 'mtn', phoneNumber: '08011112222', amount: 500, status: 'failed', reference: `P2_REF_${seq}` });
}

// ── C: money-out lock ────────────────────────────────────────────────────────
test('C10 transfers are OFF by default: guard answers 404 and never calls next', () => {
  delete process.env.FEATURE_TRANSFERS_ENABLED;
  let nexted = false; const res = mockRes();
  flags.requireFeature('transfers')({}, res, () => { nexted = true; });
  assert.equal(res.statusCode, 404); assert.equal(nexted, false);

  for (const v of ['false', '1', 'TRUE', 'yes', '']) {
    process.env.FEATURE_TRANSFERS_ENABLED = v;
    const r = mockRes(); let n = false;
    flags.requireFeature('transfers')({}, r, () => { n = true; });
    assert.equal(n, false, `"${v}" must not enable transfers`);
  }
  process.env.FEATURE_TRANSFERS_ENABLED = 'true';
  let ok = false; flags.requireFeature('transfers')({}, mockRes(), () => { ok = true; });
  assert.equal(ok, true);
  delete process.env.FEATURE_TRANSFERS_ENABLED;
});

test('C10 server.js mounts BOTH transfer routers behind the flag', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  for (const p of ['/api/transfers', '/api/vtransfers']) {
    const line = src.split('\n').find((l) => l.includes(`app.use('${p}'`));
    assert.ok(line && line.includes("requireFeature('transfers')"), `${p} must be flag-guarded`);
  }
});

// ── D: report a problem ──────────────────────────────────────────────────────
test('D11 report is saved against the caller\'s own transaction', async () => {
  const u = await makeUser(); const tx = await makeTx(u);
  const res = mockRes();
  await support.createReport({ user: u, body: { reference: tx.reference, issueType: 'no_refund', description: 'x'.repeat(5000) } }, res);
  assert.equal(res.statusCode, 201);
  const row = await SupportReport.findOne({ ticketId: res.body.data.ticketId });
  assert.equal(String(row.userId), String(u._id));
  assert.equal(row.reference, tx.reference);
  assert.equal(row.description.length, 1000, 'description is capped');
});

test('D11 cannot attach a report to another user\'s transaction; bad type rejected', async () => {
  const a = await makeUser(); const b = await makeUser(); const tx = await makeTx(a);
  let res = mockRes();
  await support.createReport({ user: b, body: { reference: tx.reference, issueType: 'other' } }, res);
  assert.equal(res.statusCode, 404);
  assert.equal(await SupportReport.countDocuments({ userId: b._id }), 0);

  res = mockRes();
  await support.createReport({ user: a, body: { issueType: 'not-a-type' } }, res);
  assert.equal(res.statusCode, 400);
});

test('D11 report flood is rate-limited and reports can be filed without a reference', async () => {
  const u = await makeUser();
  const codes = [];
  for (let i = 0; i < 7; i++) {
    const res = mockRes();
    await support.createReport({ user: u, body: { issueType: 'other', description: `n${i}` } }, res);
    codes.push(res.statusCode);
  }
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429, 429]);
  const res = mockRes();
  await support.myReports({ user: u }, res);
  assert.equal(res.body.data.length, 5);
});
