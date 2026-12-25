// Low-balance alerts for MERPI and the NIN/BVN provider (no network, no database).
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const m = require('../util/providerBalanceMonitor');

const ENV = { OPS_ALERT_EMAIL: 'ops@example.test' };
const silent = { log: { log() {}, error() {} } };
const tick = () => new Promise((r) => setImmediate(r));
let sent;
const send = async (to, subject, body) => { sent.push({ to, subject, body }); };
beforeEach(() => { sent = []; m.resetThrottle(); });

test('balance parsing accepts the usual response shapes and rejects junk', () => {
  assert.equal(m.extractBalance({ balance: 1234.5 }), 1234.5);
  assert.equal(m.extractBalance({ data: { balance: '₦12,000.00' } }), 12000);
  assert.equal(m.extractBalance({ status: 'success', data: { wallet_balance: '800' } }), 800);
  assert.equal(m.extractBalance({ result: { available_balance: 0 } }), 0);
  assert.equal(m.extractBalance({ data: { wallet: { balance: 55 } } }), 55);
  assert.equal(m.extractBalance(250), 250);
  for (const bad of [null, undefined, {}, { message: 'ok' }, { balance: 'abc' }, { balance: null }, 'abc', []]) {
    assert.equal(m.extractBalance(bad), null, JSON.stringify(bad));
  }
});

test('levels: ok / warn / critical and env overrides', () => {
  const t = m.thresholds('ninbvn', {});
  assert.deepEqual(t, { warn: 5000, critical: 1000 });
  assert.equal(m.levelFor(5001, t), 'ok'); assert.equal(m.levelFor(5000, t), 'warn');
  assert.equal(m.levelFor(1001, t), 'warn'); assert.equal(m.levelFor(1000, t), 'critical'); assert.equal(m.levelFor(0, t), 'critical');
  assert.deepEqual(m.thresholds('merpi', { MERPI_BALANCE_WARN: '50000', MERPI_BALANCE_CRITICAL: '9000' }), { warn: 50000, critical: 9000 });
  assert.deepEqual(m.thresholds('merpi', { MERPI_BALANCE_WARN: 'abc', MERPI_BALANCE_CRITICAL: '-1' }), { warn: 20000, critical: 5000 });
});

test('proactive: healthy balance sends nothing; low balance emails once, then is throttled', async () => {
  const fetcher = (b) => async () => ({ raw: {}, balance: b });
  const run = (b, now) => m.checkProvider('ninbvn', { fetcher: fetcher(b), send, env: ENV, now, ...silent });

  assert.equal((await run(90000, 1000)).status, 'ok'); assert.equal(sent.length, 0);

  assert.equal((await run(4000, 2000)).status, 'warn'); assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /Warning.*NIN\/BVN/); assert.equal(sent[0].to, 'ops@example.test');

  await run(4000, 2000 + 3600 * 1000);                 // an hour later, same level: no spam
  assert.equal(sent.length, 1);

  await run(500, 2000 + 2 * 3600 * 1000);               // got worse: alert at once
  assert.equal(sent.length, 2); assert.match(sent[1].subject, /CRITICAL/);

  await run(500, 2000 + 3 * 3600 * 1000);               // still critical: throttled
  assert.equal(sent.length, 2);

  await run(500, 2000 + 20 * 3600 * 1000);              // 12h+ later: remind again
  assert.equal(sent.length, 3);
});

test('proactive: broken or unknown responses never send a false alarm', async () => {
  const run = (fetcher) => m.checkProvider('merpi', { fetcher, send, env: ENV, ...silent });
  assert.equal((await run(async () => ({ skipped: 'not configured' }))).status, 'skipped');
  assert.equal((await run(async () => ({ raw: { hello: 1 }, balance: null }))).status, 'unrecognised');
  assert.equal((await run(async () => { throw Object.assign(new Error('timeout'), { response: { status: 500 } }); })).status, 'fetch_failed');
  assert.equal(sent.length, 0);
});

test('no ops email configured: alert is logged, nothing is sent, nothing crashes', async () => {
  const errors = [];
  const r = await m.checkProvider('ninbvn', { fetcher: async () => ({ raw: {}, balance: 10 }), send, env: {}, log: { log() {}, error: (x) => errors.push(x) } });
  assert.equal(r.status, 'critical'); assert.equal(sent.length, 0);
  assert.ok(errors.some((e) => /No OPS_ALERT_EMAIL/.test(e)));
});

test('a failing email provider does not break the check', async () => {
  const r = await m.checkProvider('ninbvn', { fetcher: async () => ({ raw: {}, balance: 10 }), send: async () => { throw new Error('brevo down'); }, env: ENV, ...silent });
  assert.equal(r.status, 'critical');
});

test('insufficient-funds detection: real provider wording yes, ordinary errors no', () => {
  const e = (status, data, message) => ({ response: { status, data }, message });
  for (const yes of [
    e(402, {}, 'x'), e(400, { message: 'Insufficient balance' }, 'x'), e(400, { error: 'Insufficient funds in merchant wallet' }, 'x'),
    e(403, { message: 'Please fund your wallet to continue' }, 'x'), e(400, { message: 'Low balance' }, 'x'),
    e(500, 'Not enough balance', 'x'), e(400, {}, 'Wallet is empty'), e(400, { msg: 'You have no units left' }, 'x'),
  ]) assert.equal(m.isInsufficientFunds(yes), true, JSON.stringify(yes));
  for (const no of [
    e(400, { message: 'Invalid NIN' }, 'x'), e(404, { message: 'Not found' }, 'x'), e(500, {}, 'timeout of 30000ms exceeded'),
    e(422, { message: 'Seat unavailable' }, 'x'), null, undefined,
  ]) assert.equal(m.isInsufficientFunds(no), false, JSON.stringify(no));
});

test('reactive: out-of-funds failure alerts ops once per window and tells the caller to hide the detail', async () => {
  const err = { response: { status: 400, data: { message: 'Insufficient balance' } }, message: 'Request failed' };
  assert.equal(m.reportProviderError('merpi', err, { send, env: ENV, now: 1000, ...silent }), true);
  await tick(); assert.equal(sent.length, 1); assert.match(sent[0].subject, /MERPI/);

  assert.equal(m.reportProviderError('merpi', err, { send, env: ENV, now: 2000, ...silent }), true, 'still tells caller to hide the detail');
  await tick(); assert.equal(sent.length, 1, 'but no second email inside 30 minutes');

  m.reportProviderError('merpi', err, { send, env: ENV, now: 1000 + 31 * 60 * 1000, ...silent });
  await tick(); assert.equal(sent.length, 2);

  m.reportProviderError('ninbvn', err, { send, env: ENV, now: 5000, ...silent });
  await tick(); assert.equal(sent.length, 3, 'each provider is tracked separately');
});

test('reactive: ordinary errors and unknown providers are ignored and never throw', async () => {
  assert.equal(m.reportProviderError('merpi', { response: { status: 400, data: { message: 'Invalid seat' } } }, { send, env: ENV, ...silent }), false);
  assert.equal(m.reportProviderError('nope', { response: { status: 402 } }, { send, env: ENV, ...silent }), false);
  assert.equal(m.reportProviderError('merpi', null, { send, env: ENV, ...silent }), false);
  await tick(); assert.equal(sent.length, 0);
});

test('scheduler stays off outside production unless asked, and off when disabled', () => {
  const keep = { NODE_ENV: process.env.NODE_ENV, A: process.env.PROVIDER_BALANCE_MONITOR };
  try {
    process.env.NODE_ENV = 'test'; delete process.env.PROVIDER_BALANCE_MONITOR;
    assert.equal(m.startProviderBalanceMonitor(silent), null);
    process.env.NODE_ENV = 'production'; process.env.PROVIDER_BALANCE_MONITOR = 'false';
    assert.equal(m.startProviderBalanceMonitor(silent), null);
  } finally {
    process.env.NODE_ENV = keep.NODE_ENV;
    if (keep.A === undefined) delete process.env.PROVIDER_BALANCE_MONITOR; else process.env.PROVIDER_BALANCE_MONITOR = keep.A;
  }
});
