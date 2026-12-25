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

const _resetForTests = () => { cache = { at: 0, list: null }; };

module.exports = { listOperators, _resetForTests, TTL_MS };
