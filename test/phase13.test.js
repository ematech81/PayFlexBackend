// Bus transporters list: paging, normalising, caching, stale fallback. MERPI is stubbed; no network.
process.env.NODE_ENV = 'test';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const cat = require('../services/busCatalog');

beforeEach(() => cat._resetForTests());

const page = (business, next = null) => ({ data: { success: true, data: { business, next_page: next, count: business.length, per_page: 20 } } });
const guo = { id: 'u-guo', name: ' GUO Transport ', photo: 'https://x/guo.jpg', slug: 'guo', type: 'transport' };
const abc = { id: 'u-abc', name: 'ABC Transport', photo: null, slug: null, type: 'transport' };

function stub(pages) {
  const calls = [];
  return { calls, get: async (path, opts) => { calls.push({ path, params: opts.params }); const r = pages.shift(); if (r instanceof Error) throw r; return r; } };
}

test('asks MERPI for bus businesses on the documented path and normalises the result', async () => {
  const c = stub([page([guo, abc])]);
  const list = await cat.listOperators({ client: c });
  assert.deepEqual(c.calls, [{ path: '/v1/merpi/business', params: { business_type: 'bus', page: 1 } }]);
  assert.deepEqual(list, [
    { id: 'u-abc', name: 'ABC Transport', photo: null, slug: null },
    { id: 'u-guo', name: 'GUO Transport', photo: 'https://x/guo.jpg', slug: 'guo' },
  ]);
});

test('follows next_page and drops duplicates and malformed entries', async () => {
  const c = stub([page([guo, null, { id: 'x' }, { name: 'no id' }], 2), page([abc, guo], null)]);
  const list = await cat.listOperators({ client: c });
  assert.equal(c.calls.length, 2); assert.equal(c.calls[1].params.page, 2);
  assert.deepEqual(list.map((o) => o.id), ['u-abc', 'u-guo']);
});

test('a looping next_page cannot hang the request', async () => {
  const pages = Array.from({ length: 50 }, () => page([guo], 1));
  const c = stub(pages);
  await cat.listOperators({ client: c });
  assert.equal(c.calls.length, 1, 'next_page that does not advance stops the loop');
  cat._resetForTests();
  const c2 = stub(Array.from({ length: 50 }, (_, i) => page([{ ...guo, id: `g${i}` }], i + 2)));
  await cat.listOperators({ client: c2 });
  assert.equal(c2.calls.length, 10, 'hard page cap');
});

test('result is cached, refreshed after the TTL, and the last good copy survives a MERPI outage', async () => {
  const c = stub([page([guo]), page([guo, abc]), new Error('ENOTFOUND')]);
  const t0 = 1_000_000;
  assert.equal((await cat.listOperators({ client: c, now: t0 })).length, 1);
  assert.equal((await cat.listOperators({ client: c, now: t0 + 60_000 })).length, 1);
  assert.equal(c.calls.length, 1, 'served from cache');
  assert.equal((await cat.listOperators({ client: c, now: t0 + cat.TTL_MS + 1 })).length, 2, 'refreshed');
  const stale = await cat.listOperators({ client: c, now: t0 + 2 * cat.TTL_MS + 5 });
  assert.equal(stale.length, 2, 'MERPI down: keep showing the last good list');
});

test('with no cached copy a MERPI failure is reported, not hidden', async () => {
  await assert.rejects(cat.listOperators({ client: stub([new Error('ENOTFOUND')]) }), /ENOTFOUND/);
});

test('empty list is a valid answer', async () => {
  assert.deepEqual(await cat.listOperators({ client: stub([page([])]) }), []);
});
