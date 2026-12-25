'use strict';

/**
 * Bus transporters (GUO, ABC, ...) from MERPI: GET /api/v1/merpi/business?business_type=bus
 * Response: data.business[] {id (UUID), name, photo|null, slug|null, type:'transport'}, data.next_page (int|null).
 *
 * The list changes rarely, so it is cached in memory for a few minutes. If MERPI is unreachable we serve the
 * last good copy rather than showing users an empty transporter list.
 */

const defaultClient = require('./merpiService');

const TTL_MS    = 10 * 60 * 1000;
const MAX_PAGES = 10;
let cache = { at: 0, list: null };

function normalise(b) {
  if (!b || b.id == null || !b.name) return null;
  return { id: String(b.id), name: String(b.name).trim(), photo: b.photo || null, slug: b.slug || null };
}

async function fetchAll(client) {
  const out = [];
  const seen = new Set();
  let page = 1;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const { data } = await client.get('/v1/merpi/business', { params: { business_type: 'bus', page } });
    const list = Array.isArray(data?.data?.business) ? data.data.business : [];
    for (const raw of list) {
      const b = normalise(raw);
      if (b && !seen.has(b.id)) { seen.add(b.id); out.push(b); }
    }
    const next = Number(data?.data?.next_page);
    if (!Number.isInteger(next) || next <= page) break;
    page = next;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function listOperators({ client = defaultClient, now = Date.now(), force = false } = {}) {
  if (!force && cache.list && now - cache.at < TTL_MS) return cache.list;
  try {
    const list = await fetchAll(client);
    cache = { at: now, list };
    return list;
  } catch (err) {
    if (cache.list) return cache.list;
    throw err;
  }
}

// ─── Routes of one transporter ────────────────────────────────────────────────
// GET /api/v2/merpi/transport/routes  → data.routes[] {id, price, schedule_type, price_breakdown{ticket_price,
// convenience_fee, merchant_commission}, from{address, city{id,name,state{id,name}}}, to{...}, terminal{id,name,...},
// business{id,name,...}}, data.next_page.
// `price` is the TOTAL MERPI bills: ticket_price + convenience_fee + merchant_commission.
const ROUTE_PAGES_MAX = 60;
const routeCache = new Map(); // businessId -> { at, value }

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const place = (p) => ({
  cityId:  num(p?.city?.id),
  city:    p?.city?.name ? String(p.city.name).trim() : '',
  stateId: num(p?.city?.state?.id),
  state:   p?.city?.state?.name ? String(p.city.state.name).trim() : '',
  address: p?.address ? String(p.address).trim() : '',
});
const placeLabel = (p) => [p.state, p.city].filter(Boolean).join(' - ');

function normaliseRoute(r) {
  const id = num(r?.id); const price = num(r?.price);
  if (id == null || price == null || price <= 0 || !r?.business?.id) return null;
  const pb = r.price_breakdown || {};
  const ticketPrice = num(pb.ticket_price), convenienceFee = num(pb.convenience_fee), commission = num(pb.merchant_commission);
  const from = place(r.from), to = place(r.to);
  if (from.cityId == null || to.cityId == null) return null;
  return {
    id, price,
    ticketPrice, convenienceFee, commission,
    scheduleType: r.schedule_type === 'random' ? 'random' : 'timed',
    from, to,
    terminal: r.terminal?.id != null ? { id: num(r.terminal.id), name: r.terminal.name || '' } : null,
    businessId: String(r.business.id),
  };
}

/** Departure list (unique cities) and, per departure, the destinations that operator really serves. */
function buildIndex(routes) {
  const departures = new Map();
  for (const r of routes) {
    let d = departures.get(r.from.cityId);
    if (!d) { d = { cityId: r.from.cityId, label: placeLabel(r.from), destinations: new Map() }; departures.set(r.from.cityId, d); }
    if (!d.destinations.has(r.to.cityId)) d.destinations.set(r.to.cityId, { cityId: r.to.cityId, label: placeLabel(r.to) });
  }
  return [...departures.values()]
    .map((d) => ({ cityId: d.cityId, label: d.label, destinations: [...d.destinations.values()].sort((a, b) => a.label.localeCompare(b.label)) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

async function fetchRoutePages(client, params) {
  const out = []; const seen = new Set();
  let page = 1;
  for (let i = 0; i < ROUTE_PAGES_MAX; i += 1) {
    const { data } = await client.get('/v2/merpi/transport/routes', { params: { ...params, page } });
    const list = Array.isArray(data?.data?.routes) ? data.data.routes : [];
    for (const raw of list) { const r = normaliseRoute(raw); if (r && !seen.has(r.id)) { seen.add(r.id); out.push(r); } }
    const next = Number(data?.data?.next_page);
    if (!Number.isInteger(next) || next <= page) break;
    page = next;
  }
  return out;
}

/**
 * All routes of ONE transporter, plus the departure → destination index.
 * We ask MERPI to filter by business_id, but ALSO filter here: the docs call business_id an integer while operators
 * have UUID ids, so we never trust the server-side filter alone. If MERPI rejects the parameter (400) we fall back to
 * the unfiltered catalogue and filter locally.
 */
async function listOperatorRoutes(businessId, { client = defaultClient, now = Date.now(), force = false } = {}) {
  const id = String(businessId || '').trim();
  if (!id) throw Object.assign(new Error('businessId is required'), { statusCode: 400 });
  const hit = routeCache.get(id);
  if (!force && hit && now - hit.at < TTL_MS) return hit.value;
  try {
    let routes;
    try {
      routes = await fetchRoutePages(client, { business_id: id });
    } catch (err) {
      if (err?.response?.status !== 400) throw err;
      routes = await fetchRoutePages(client, {});
    }
    routes = routes.filter((r) => r.businessId === id).sort((a, b) => a.id - b.id);
    const value = { routes, departures: buildIndex(routes) };
    routeCache.set(id, { at: now, value });
    return value;
  } catch (err) {
    if (err?.response?.status === 404) { // "No routes found"
      const value = { routes: [], departures: [] };
      routeCache.set(id, { at: now, value });
      return value;
    }
    if (hit) return hit.value;
    throw err;
  }
}

const _resetForTests = () => { cache = { at: 0, list: null }; routeCache.clear(); };

module.exports = { listOperators, listOperatorRoutes, normaliseRoute, buildIndex, _resetForTests, TTL_MS };
