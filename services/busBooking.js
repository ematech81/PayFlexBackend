'use strict';

/**
 * Bus booking helpers: validate the request, work out the price ON THE SERVER, build the MERPI hold / buy / release
 * payloads. Pure functions plus one catalog lookup (injectable), so they are tested without a network.
 *
 * MERPI flow (docs): POST /v1/merpi/validate  → hold seats (3 min), returns data.reservations[].reservation_id
 *                    POST /v2/merpi/transport/buy/tickets → buy with reservation_ids
 *                    DELETE /v1/merpi/validate/{id} → release a hold
 * The email/phone in customer_info must be identical on hold, buy and release.
 */

const catalog = require('./busCatalog');

const MAX_SEATS = 10;                       // MERPI hold accepts 1–10 tickets
const RANDOM_PRICE_CEILING = 3;             // a random-schedule bus price may differ from the route price, but not wildly
const TOLERANCE_NGN = 1;

const isInt = (v) => Number.isInteger(Number(v)) && Number(v) > 0;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const YMDHM = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const fail = (message, status = 400, code = 'BAD_REQUEST') => ({ error: { message, status, code } });

function todayYMD(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/**
 * Validate the booking request and compute what the user must pay. Returns { plan } or { error }.
 * `body` is req.body; `normalisePhone` is the controller's normalizeNgPhone.
 */
async function planBooking(body, { normalisePhone, now = new Date(), client } = {}) {
  const b = body || {};
  const type = b.schedule_type === 'random' ? 'random' : b.schedule_type === 'timed' ? 'timed' : null;
  if (!type) return fail('Invalid schedule type.');

  const routeId = Number(b.route_id);
  if (!isInt(routeId) || !b.business_id) return fail('Please go back and select your trip again.', 400, 'STALE_TRIP');

  const ci = b.customer_info || {};
  const email = ci.email ? String(ci.email).trim() : '';
  const phone = ci.phone_number ? normalisePhone(ci.phone_number) : '';
  if (!email && !phone) return fail('Passenger email or phone number is required.');
  if (!ci.name || !String(ci.name).trim()) return fail('Passenger name is required.');

  const today = todayYMD(now);
  let seatIds = null; let count; let departureDate; let departureTime = null; let scheduleId;

  if (type === 'timed') {
    if (!isInt(b.schedule_id)) return fail('Please go back and select your trip again.', 400, 'STALE_TRIP');
    scheduleId = Number(b.schedule_id);
    if (!Array.isArray(b.seats) || b.seats.length < 1 || b.seats.length > MAX_SEATS || !b.seats.every(isInt)) {
      return fail(`Select between 1 and ${MAX_SEATS} seats.`);
    }
    seatIds = [...new Set(b.seats.map(Number))];
    if (seatIds.length !== b.seats.length) return fail('The same seat was selected twice.');
    count = seatIds.length;
    if (!YMDHM.test(String(b.departure_date || ''))) return fail('Invalid departure date.');
    departureDate = String(b.departure_date);
    if (departureDate.slice(0, 10) < today) return fail('Departure date is in the past.');
  } else {
    if (!isInt(b.bus_id) || !isInt(b.schedule_id)) return fail('Please go back and select your trip again.', 400, 'STALE_TRIP');
    scheduleId = Number(b.schedule_id);
    if (!isInt(b.no_of_passengers) || Number(b.no_of_passengers) > MAX_SEATS) return fail(`Select between 1 and ${MAX_SEATS} passengers.`);
    count = Number(b.no_of_passengers);
    if (!YMD.test(String(b.departure_date || ''))) return fail('Invalid departure date.');
    departureDate = String(b.departure_date);
    if (departureDate < today) return fail('Departure date is in the past.');
    if (!HHMM.test(String(b.departure_time || ''))) return fail('Invalid departure time.');
    departureTime = String(b.departure_time);
  }

  // ── Server-side price. The phone's `amount` is only compared against it, never trusted. ──
  let route;
  try {
    const { routes } = await catalog.listOperatorRoutes(String(b.business_id), client ? { client } : undefined);
    route = routes.find((r) => r.id === routeId);
  } catch (e) {
    return fail('Could not confirm the ticket price. Please try again.', 502, 'PRICE_UNAVAILABLE');
  }
  if (!route) return fail('This trip is no longer available. Please search again.', 409, 'ROUTE_GONE');
  if (route.scheduleType !== type) return fail('This trip changed. Please search again.', 409, 'ROUTE_CHANGED');

  const expected = route.price * count;
  const claimed = Number(b.amount);
  if (!Number.isFinite(claimed) || claimed <= 0) return fail('Valid amount is required.');

  let charge;
  if (type === 'timed') {
    if (Math.abs(claimed - expected) > TOLERANCE_NGN) {
      return fail('The ticket price has changed. Please go back and check the new price.', 409, 'PRICE_CHANGED');
    }
    charge = expected;
  } else {
    // Random schedules can carry a bus-level price that differs from the route price. Never accept LESS than the
    // route price (underpaying MERPI is our loss), and refuse absurd amounts.
    if (claimed + TOLERANCE_NGN < expected || claimed > expected * RANDOM_PRICE_CEILING) {
      return fail('The ticket price has changed. Please go back and check the new price.', 409, 'PRICE_CHANGED');
    }
    charge = claimed;
  }

  const customerInfo = {
    name: String(ci.name).trim(),
    ...(email && { email }),
    ...(phone && { phone_number: phone }),
    ...(ci.dob && { dob: ci.dob }),
    ...(ci.kin && { kin: ci.kin }),
  };

  return {
    plan: {
      type, scheduleId, routeId, businessId: String(b.business_id), busId: type === 'random' ? Number(b.bus_id) : null,
      seatIds, count, departureDate, departureTime, customerInfo, charge,
      operatorName: route.terminal?.name || '',
    },
  };
}

/** Hold payload: the customer identity here must equal the one sent on buy. */
function holdPayload(plan) {
  const metadata = plan.type === 'timed'
    ? { schedule_type: 'timed', schedule_timestamp: plan.departureDate, seat_ids: plan.seatIds }
    : { schedule_type: 'random', bus_id: plan.busId, route_id: plan.routeId, departure_date: plan.departureDate };
  const { email, phone_number } = plan.customerInfo;
  return {
    tickets: [{ ticket_type: 'bus', resource_id: plan.scheduleId, quantity: plan.count, metadata }],
    customer_info: { ...(email && { email }), ...(phone_number && { phone_number }) },
  };
}

function buyPayload(plan, reservationIds, reference) {
  const common = { reservation_ids: reservationIds, customer_info: plan.customerInfo, merchant_reference: reference };
  return plan.type === 'timed'
    ? { schedule_type: 'timed', schedule_id: plan.scheduleId, seats: plan.seatIds, departure_date: plan.departureDate, ...common }
    : {
        schedule_type: 'random', route_id: plan.routeId, bus_id: plan.busId, no_of_passengers: plan.count,
        departure_date: plan.departureDate, departure_time: plan.departureTime, ...common,
      };
}

const reservationIdsOf = (data) =>
  (Array.isArray(data?.data?.reservations) ? data.data.reservations : []).map((r) => r.reservation_id).filter(Boolean);

module.exports = { planBooking, holdPayload, buyPayload, reservationIdsOf, MAX_SEATS };
