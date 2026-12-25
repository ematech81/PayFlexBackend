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

// ── routes of one transporter ────────────────────────────────────────────────
const city = (id, name, sid, sname) => ({ address: `${name} park`, city: { id, name, state: { id: sid, name: sname } } });
const route = (id, from, to, biz, price = 2625, extra = {}) => ({
  id, price, schedule_type: 'timed',
  price_breakdown: { ticket_price: 2500, convenience_fee: 50, merchant_commission: 75 },
  from, to, terminal: { id: 7, name: 'Terminal One' }, business: { id: biz, name: 'Op', type: 'bus' }, ...extra,
});
const ABA = city(1, 'Aba', 10, 'Abia'), UMU = city(2, 'Umuahia', 10, 'Abia'), IYA = city(3, 'Iyana-Ipaja', 20, 'Lagos'), COK = city(4, 'Coker', 20, 'Lagos');
const rpage = (routes, next = null) => ({ data: { success: true, data: { routes, next_page: next } } });

test('operator routes: normalised, price breakdown kept, departure → destination index built', async () => {
  const c = stub([rpage([route(2, UMU, COK, 'guo'), route(1, ABA, IYA, 'guo'), route(3, ABA, COK, 'guo')])]);
  const out = await cat.listOperatorRoutes('guo', { client: c });
  assert.deepEqual(c.calls[0], { path: '/v2/merpi/transport/routes', params: { business_id: 'guo', page: 1 } });
  assert.deepEqual(out.routes.map((r) => r.id), [1, 2, 3]);
  assert.deepEqual(out.routes[0], {
    id: 1, price: 2625, ticketPrice: 2500, convenienceFee: 50, commission: 75, scheduleType: 'timed',
    from: { cityId: 1, city: 'Aba', stateId: 10, state: 'Abia', address: 'Aba park' },
    to: { cityId: 3, city: 'Iyana-Ipaja', stateId: 20, state: 'Lagos', address: 'Iyana-Ipaja park' },
    terminal: { id: 7, name: 'Terminal One' }, businessId: 'guo',
  });
  assert.deepEqual(out.departures, [
    { cityId: 1, label: 'Abia - Aba', destinations: [{ cityId: 4, label: 'Lagos - Coker' }, { cityId: 3, label: 'Lagos - Iyana-Ipaja' }] },
    { cityId: 2, label: 'Abia - Umuahia', destinations: [{ cityId: 4, label: 'Lagos - Coker' }] },
  ]);
});

test('operator routes: other transporters\' routes are filtered out even if MERPI ignores business_id', async () => {
  const c = stub([rpage([route(1, ABA, IYA, 'guo'), route(2, ABA, COK, 'abc'), route(3, UMU, COK, 'guo')])]);
  const out = await cat.listOperatorRoutes('guo', { client: c });
  assert.deepEqual(out.routes.map((r) => r.id), [1, 3]);
});

test('operator routes: follows pages; falls back to the unfiltered catalogue when MERPI rejects business_id', async () => {
  const bad = Object.assign(new Error('bad param'), { response: { status: 400 } });
  const c = stub([bad, rpage([route(1, ABA, IYA, 'guo'), route(2, ABA, COK, 'abc')], 2), rpage([route(3, UMU, COK, 'guo')])]);
  const out = await cat.listOperatorRoutes('guo', { client: c });
  assert.deepEqual(c.calls.map((x) => x.params), [{ business_id: 'guo', page: 1 }, { page: 1 }, { page: 2 }]);
  assert.deepEqual(out.routes.map((r) => r.id), [1, 3]);
});

test('operator routes: junk entries dropped, 404 means "no routes", empty id refused', async () => {
  const junk = [{ id: 9 }, route(5, ABA, IYA, 'guo', 0), route(6, { address: 'x' }, IYA, 'guo'), route(7, ABA, IYA, 'guo', 3000)];
  assert.deepEqual((await cat.listOperatorRoutes('guo', { client: stub([rpage(junk)]) })).routes.map((r) => r.id), [7]);
  cat._resetForTests();
  const nf = Object.assign(new Error('No routes found'), { response: { status: 404 } });
  assert.deepEqual(await cat.listOperatorRoutes('guo', { client: stub([nf]) }), { routes: [], departures: [] });
  await assert.rejects(cat.listOperatorRoutes('  ', { client: stub([]) }), /businessId is required/);
});

test('operator routes: cached per transporter, stale copy survives an outage', async () => {
  const c = stub([rpage([route(1, ABA, IYA, 'guo')]), rpage([route(2, ABA, COK, 'abc')]), new Error('ENOTFOUND')]);
  const t0 = 5_000_000;
  await cat.listOperatorRoutes('guo', { client: c, now: t0 });
  await cat.listOperatorRoutes('guo', { client: c, now: t0 + 1000 });
  assert.equal(c.calls.length, 1, 'cached');
  assert.equal((await cat.listOperatorRoutes('abc', { client: c, now: t0 })).routes[0].id, 2, 'separate cache per transporter');
  const stale = await cat.listOperatorRoutes('guo', { client: c, now: t0 + cat.TTL_MS + 1 });
  assert.equal(stale.routes[0].id, 1, 'MERPI down: last good copy');
});
