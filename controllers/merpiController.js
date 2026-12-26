'use strict';

const merpi            = require('../services/merpiService');
const providerBalance = require('../util/providerBalanceMonitor');
const MerpiTransaction = require('../models/merpiTransaction');
const User             = require('../models/user');
const {
  validateWalletBalance,
  deductWalletBalance,
  refundWalletBalance,
} = require('../util/paymentHelper');

// ─── Helpers ──────────────────────────────────────────────────────────────────


function genRef(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
}

function merpiErrMsg(err) {
  return err.response?.data?.message || err.response?.data?.error || err.message || 'MERPI request failed';
}

// Purchase failures: if MERPI itself is out of funds, alert ops and show users a neutral message.
function purchaseFailureMessage(err) {
  return providerBalance.reportProviderError('merpi', err)
    ? 'This service is temporarily unavailable. Please try again later.'
    : merpiErrMsg(err);
}

function isDeprecated(err, data) {
  const msg = (data?.message || data?.error || err?.message || '').toLowerCase();
  return (
    err?.response?.status === 410 ||
    msg.includes('deprecated') ||
    msg.includes('v1') && msg.includes('not supported')
  );
}

function isNotFoundErr(err) {
  return err.response?.status === 404;
}

// Normalize a Nigerian phone number to "234XXXXXXXXXX" (13 digits, incl.
// country code, no leading "+" or "0") regardless of how it's currently stored.
function normalizeNgPhone(phone) {
  let digits = (phone || '').replace(/\D/g, '');
  if (digits.startsWith('234')) digits = digits.slice(3);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return `234${digits}`;
}

async function buyTicket({ req, res, type, merpiPath, extraValidate }) {
  const userId = req.user.id || req.user._id;

  // Extra validation before touching wallet (e.g. attendance_date for cinema)
  if (extraValidate) {
    const validationError = extraValidate(req.body);
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }
  }

  const amount = Number(req.body.amount);
  if (!amount || amount <= 0) {
    return res.status(400).json({ success: false, message: 'Valid amount is required.' });
  }

  let user;
  try {
    user = await User.findById(userId).select('+walletBalance');
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    validateWalletBalance(user, amount);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const reference = genRef(type.toUpperCase().replace('_', ''));
  let txn = null;

  // Phase 1 — deduct wallet + create pending record
  try {
    await deductWalletBalance(user, amount);

    txn = await MerpiTransaction.create({
      userId,
      type,
      reference,
      amount,
      status: 'pending',
      walletDeducted: true,
    });
  } catch (err) {
    // If wallet was already deducted before error, refund
    if (txn === null && user.walletBalance !== undefined) {
      await refundWalletBalance(user, amount).catch(() => {});
    }
    console.error(`[merpi] ${type} DB phase failed:`, err.message);
    return res.status(500).json({ success: false, message: 'Could not initiate booking. Please try again.' });
  }

  // Phase 2 — call MERPI API
  try {
    const { pin, amount: _amt, ...ticketData } = req.body;

    // Normalize phone numbers and backfill dob in customer_info — MERPI's
    // hotel booking endpoint rejects requests missing/malformed customer_info
    // (see bookHotelRoom), so bring bus/event payloads in line with it.
    if (ticketData.customer_info) {
      if (ticketData.customer_info.phone_number) {
        ticketData.customer_info.phone_number = normalizeNgPhone(ticketData.customer_info.phone_number);
      }
      if (ticketData.customer_info.kin?.phone_number) {
        ticketData.customer_info.kin.phone_number = normalizeNgPhone(ticketData.customer_info.kin.phone_number);
      }
      if (!ticketData.customer_info.dob) {
        const dob = user.ninVerification?.dateOfBirth || user.bvnVerification?.dateOfBirth;
        if (dob) ticketData.customer_info.dob = dob;
      }
    }

    console.log(`[merpi] ${type} request sent, ref ${reference}`);
    const merpiRes = await merpi.post(merpiPath, { ...ticketData, reference });
    const data = merpiRes.data;

    // V1 deprecation guard
    if (isDeprecated(null, data)) {
      console.warn(`[merpi] ${type}: V1 endpoint deprecated response`);
      await refundWalletBalance(user, amount).catch(() => {});
      await MerpiTransaction.findByIdAndUpdate(txn._id, { status: 'failed', bookingDetails: data }).catch(() => {});
      return res.json({
        success: false,
        message: 'Bus booking temporarily unavailable. Please try again later.',
      });
    }

    await MerpiTransaction.findByIdAndUpdate(txn._id, {
      status: 'confirmed',
      bookingDetails: data,
    }).catch(() => {});

    return res.json({
      success:   true,
      reference,
      booking:   data?.data ?? data,
      newBalance: user.walletBalance,
    });

  } catch (err) {
    console.error(`[merpi] ${type} MERPI call failed:`, merpiErrMsg(err));
    console.error(`[merpi] ${type} MERPI error response body:`, JSON.stringify(err.response?.data));

    await refundWalletBalance(user, amount).catch((re) =>
      console.error(`[merpi] ${type} refund failed:`, re.message)
    );
    await MerpiTransaction.findByIdAndUpdate(txn._id, {
      status: 'failed',
      bookingDetails: err.response?.data ?? { error: err.message },
    }).catch(() => {});

    if (isDeprecated(err, err.response?.data)) {
      return res.json({
        success: false,
        message: 'Bus booking temporarily unavailable. Please try again later.',
      });
    }

    return res.status(err.response?.status || 502).json({
      success: false,
      message: purchaseFailureMessage(err),
    });
  }
}

// ─── BUS / TRANSPORT ─────────────────────────────────────────────────────────
// Confirmed base: https://merpi.syticks.com/api
// All transport paths: /v1/merpi/transport/...

const getStates = async (req, res) => {
  try {
    const { data } = await merpi.get('/v1/merpi/transport/states', { params: req.query });
    console.log('[merpi] getStates count:', Array.isArray(data?.data?.states) ? data.data.states.length : 'N/A',
      '| sample id/name:', JSON.stringify(data?.data?.states?.[0])?.slice(0, 100));
    res.json({ success: true, data });
  } catch (err) {
    console.error('[merpi] getStates:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getCities = async (req, res) => {
  try {
    const { data } = await merpi.get('/v1/merpi/transport/cities', { params: req.query });
    console.log('[merpi] getCities count:', Array.isArray(data?.data?.cities) ? data.data.cities.length : 'N/A',
      '| sample:', JSON.stringify(data?.data?.cities?.[0])?.slice(0, 150));
    res.json({ success: true, data });
  } catch (err) {
    console.error('[merpi] getCities:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getRoutes = async (req, res) => {
  try {
    const { from_city_id, to_city_id, price, business_id, search, page } = req.query;
    console.log('[merpi] getRoutes params:', { from_city_id, to_city_id, page });
    const { data } = await merpi.get('/v2/merpi/transport/routes', {
      params: { from_city_id, to_city_id, price, business_id, search, page },
    });
    console.log('[merpi] getRoutes raw response keys:', Object.keys(data || {}),
      '| data.data type:', typeof data?.data,
      '| routes count:', Array.isArray(data?.data?.routes) ? data.data.routes.length : 'N/A',
      '| sample:', JSON.stringify(data?.data)?.slice(0, 300));
    res.json({ success: true, data });
  } catch (err) {
    console.error('[merpi] getRoutes error:', err.response?.status, merpiErrMsg(err));
    console.error('[merpi] getRoutes error body:', JSON.stringify(err.response?.data));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

// Buses are the physical vehicles assigned to a schedule — fetched via path param
const getBuses = async (req, res) => {
  try {
    const { data } = await merpi.get(`/v1/merpi/transport/buses/${req.params.schedule_id}`);
    res.json({ success: true, data });
  } catch (err) {
    console.error('[merpi] getBuses:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getSchedules = async (req, res) => {
  try {
    const { route_id, terminal_id, date } = req.query;
    const { data } = await merpi.get('/v1/merpi/transport/schedules', { params: { route_id, terminal_id, date } });
    res.json({ success: true, data });
  } catch (err) {
    console.error('[merpi] getSchedules:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

// V2 "packages" endpoint — for random schedules this is the only source of
// schedule.operating_hours and schedule.buses[] (bus_id + start_time/end_time
// per bus), which the v1 /schedules endpoint does not return.
const getSchedulePackages = async (req, res) => {
  try {
    const { route_id, departure_date, from_city_id, to_city_id, business_id, terminal_id } = req.query;
    const { data } = await merpi.get('/v2/merpi/transport/schedules/packages', {
      params: { route_id, departure_date, from_city_id, to_city_id, business_id, terminal_id },
    });
    res.json({ success: true, data });
  } catch (err) {
    console.error('[merpi] getSchedulePackages:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getSeats = async (req, res) => {
  try {
    const { schedule_id, bus_id, departure_date } = req.params;
    const { data } = await merpi.get(
      `/v1/merpi/transport/bus/seats/${schedule_id}/${bus_id}/${departure_date}`
    );
    res.json({ success: true, data });
  } catch (err) {
    console.error('[merpi] getSeats:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

// Bus purchase: price is fixed by the SERVER, seats are held first, and the wallet is refunded on any definite failure.
//   1 plan (validate + server price)  2 debit wallet  3 hold seats  4 buy  5 confirm
// A buy call that returns NO response (timeout/network) is ambiguous — MERPI may have issued the ticket — so that one
// case is left 'pending' (not refunded) for manual reconciliation instead of risking a refund plus a ticket.
const buyBusTicket = async (req, res) => {
  const busBooking = require('../services/busBooking');
  const userId = req.user.id || req.user._id;

  const planned = await busBooking.planBooking(req.body, { normalisePhone: normalizeNgPhone });
  if (planned.error) {
    return res.status(planned.error.status).json({ success: false, code: planned.error.code, message: planned.error.message });
  }
  const { plan } = planned;
  const amount = plan.charge;

  let user;
  try {
    user = await User.findById(userId).select('+walletBalance');
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    validateWalletBalance(user, amount);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const reference = genRef('BUSTICKET');
  const refund = async (why) =>
    refundWalletBalance(user, amount, null, { kind: 'refund', reference: `${reference}-refund`, meta: { why } })
      .catch((re) => console.error(`[merpi] bus_ticket refund failed (${reference}):`, re.message));
  const markFailed = (txn, details) =>
    MerpiTransaction.findByIdAndUpdate(txn._id, { status: 'failed', bookingDetails: details }).catch(() => {});

  // Debit + pending record
  let txn;
  try {
    await deductWalletBalance(user, amount, null, { kind: 'purchase', reference });
    try {
      txn = await MerpiTransaction.create({ userId, type: 'bus_ticket', reference, amount, status: 'pending', walletDeducted: true });
    } catch (e) {
      await refund('record_failed');
      throw e;
    }
  } catch (err) {
    if (err.code === 'LIMIT_EXCEEDED') return res.status(400).json({ success: false, message: err.message });
    if (/insufficient/i.test(err.message || '')) return res.status(400).json({ success: false, message: err.message });
    console.error('[merpi] bus_ticket DB phase failed:', err.message);
    return res.status(500).json({ success: false, message: 'Could not initiate booking. Please try again.' });
  }

  // Hold the seats
  let reservationIds = [];
  try {
    const { data } = await merpi.post('/v1/merpi/validate', busBooking.holdPayload(plan));
    reservationIds = busBooking.reservationIdsOf(data);
    if (reservationIds.length === 0) throw new Error('MERPI returned no reservation');
  } catch (err) {
    console.error('[merpi] bus_ticket hold failed -> status', err.response?.status, 'body', JSON.stringify(err.response?.data));
    await refund('hold_failed');
    await markFailed(txn, err.response?.data ?? { error: err.message });
    const status = err.response?.status;
    const message = status === 409 ? 'Those seats were just taken. Please choose different seats.' : purchaseFailureMessage(err);
    return res.status(status && status < 500 ? status : 502).json({ success: false, message });
  }

  // Buy
  try {
    const { data } = await merpi.post('/v2/merpi/transport/buy/tickets', busBooking.buyPayload(plan, reservationIds, reference));
    await MerpiTransaction.findByIdAndUpdate(txn._id, { status: 'confirmed', bookingDetails: data }).catch(() => {});
    return res.json({ success: true, reference, booking: data?.data ?? data, newBalance: user.walletBalance });
  } catch (err) {
    console.error('[merpi] bus_ticket buy failed -> status', err.response?.status, 'body', JSON.stringify(err.response?.data));

    if (!err.response) {
      // No answer from MERPI: the ticket may or may not exist. Do not refund automatically.
      await MerpiTransaction.findByIdAndUpdate(txn._id, { bookingDetails: { unconfirmed: true, error: err.message } }).catch(() => {});
      console.error(`[merpi] bus_ticket ${reference} UNCONFIRMED — needs manual check with MERPI before refunding.`);
      return res.status(202).json({
        success: false, pending: true, reference,
        message: 'We could not confirm your booking yet. If it did not go through, your wallet will be refunded. Please check My Orders before trying again.',
      });
    }

    // MERPI answered with an error: the ticket was NOT issued. Free the seats and refund.
    await Promise.all(reservationIds.map((id) =>
      merpi.delete(`/v1/merpi/validate/${id}`, { data: { customer_info: busBooking.holdPayload(plan).customer_info } }).catch(() => {})
    ));
    await refund('buy_failed');
    await markFailed(txn, err.response?.data ?? { error: err.message });
    const status = err.response?.status;
    const message =
      status === 409 ? 'One of the seats was just taken. Please choose different seats.'
      : status === 404 ? 'Your seat hold expired. Please try again.'
      : purchaseFailureMessage(err);
    return res.status(status < 500 ? status : 502).json({ success: false, message });
  }
};

// ─── EVENTS / EXPERIENCES ────────────────────────────────────────────────────
// Same /v1/merpi/experience endpoint as cinema, distinguished by cinema=false.

const getExperiences = async (req, res) => {
  try {
    const { data } = await merpi.get('/v1/merpi/experience', {
      params: { ...req.query, cinema: false },
    });
    console.log('[merpi] getExperiences raw response keys:', Object.keys(data || {}),
      '| data.data type:', Array.isArray(data?.data) ? `array(${data.data.length})` : typeof data?.data,
      '| sample:', JSON.stringify(data?.data)?.slice(0, 200));
    res.json({ success: true, data: data.data });
  } catch (err) {
    console.error('[merpi] getExperiences:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getExperienceDetails = async (req, res) => {
  try {
    const { data } = await merpi.get(`/v1/merpi/experience/v/${req.params.id}`);
    res.json({ success: true, data: data.data });
  } catch (err) {
    console.error('[merpi] getExperienceDetails:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getExperienceTickets = async (req, res) => {
  try {
    const { data } = await merpi.get(`/v1/merpi/experience/tickets/${req.params.id}`, {
      params: req.query,
    });
    res.json({ success: true, data: data.data });
  } catch (err) {
    console.error('[merpi] getExperienceTickets:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

// Custom buy — mirrors buyCinemaTickets: builds customer_info server-side and
// tries multiple path variants since event docs don't specify the buy path.
const buyExperienceTickets = async (req, res) => {
  const userId = req.user.id || req.user._id;
  const { tickets, experience_id, amount } = req.body;

  if (!experience_id) {
    return res.status(400).json({ success: false, message: 'experience_id is required.' });
  }
  if (!Array.isArray(tickets) || tickets.length === 0) {
    return res.status(400).json({ success: false, message: 'At least one ticket is required.' });
  }
  const numAmount = Number(amount);
  if (!numAmount || numAmount <= 0) {
    return res.status(400).json({ success: false, message: 'Valid amount is required.' });
  }

  let user;
  try {
    user = await User.findById(userId).select('+walletBalance');
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    validateWalletBalance(user, numAmount);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const dob = user.ninVerification?.dateOfBirth || user.bvnVerification?.dateOfBirth;
  const customerInfo = {
    name:         user.fullName,
    email:        user.email,
    phone_number: normalizeNgPhone(user.phone),
    ...(dob && { dob }),
  };

  const reference = genRef('EVENTTICKET');
  let txn = null;

  try {
    await deductWalletBalance(user, numAmount);
    txn = await MerpiTransaction.create({
      userId, type: 'event_ticket', reference, amount: numAmount, status: 'pending', walletDeducted: true,
    });
  } catch (err) {
    console.error('[merpi] event_ticket DB phase failed:', err.message);
    return res.status(500).json({ success: false, message: 'Could not initiate booking. Please try again.' });
  }

  const buyPayload = {
    experience_id,
    tickets: tickets.map((t) => ({ id: t.id || t.ticket_id, count: t.count || t.quantity })),
    customer_info: customerInfo,
  };

  const eventBuyPaths = [
    '/v1/merpi/experience/buy/tickets',
    '/v1/merpi/experiences/tickets/buy',
    '/v1/merpi/experience/tickets/buy',
  ];

  let data, lastErr;
  for (const path of eventBuyPaths) {
    try {
      console.log('[merpi] event_ticket buy request sent:', path);
      const res2 = await merpi.post(path, buyPayload);
      data = res2.data;
      console.log('[merpi] event_ticket buy response:', JSON.stringify(data));
      break;
    } catch (err) {
      lastErr = err;
      console.error('[merpi] event_ticket buy failed for path', path,
        '-> status', err.response?.status, 'body', JSON.stringify(err.response?.data));
      if (!isNotFoundErr(err)) break;
    }
  }

  if (!data) {
    await refundWalletBalance(user, numAmount).catch((re) =>
      console.error('[merpi] event_ticket refund failed:', re.message)
    );
    await MerpiTransaction.findByIdAndUpdate(txn._id, {
      status: 'failed',
      bookingDetails: lastErr.response?.data ?? { error: lastErr.message },
    }).catch(() => {});
    return res.status(lastErr.response?.status || 502).json({
      success: false,
      message: purchaseFailureMessage(lastErr),
    });
  }

  await MerpiTransaction.findByIdAndUpdate(txn._id, {
    status: 'confirmed',
    bookingDetails: data.data,
  }).catch(() => {});

  return res.json({
    success:    true,
    reference:  data.data?.reference || reference,
    booking:    data.data,
    newBalance: user.walletBalance,
  });
};

// ─── CINEMA ───────────────────────────────────────────────────────────────────
// Cinema experiences share the /v1/merpi/experience endpoints with cinema=true.
// Scope: daily and weekly cinemas only (monthly is not supported).

const getMovies = async (req, res) => {
  try {
    const { data } = await merpi.get('/v1/merpi/experience', {
      params: { ...req.query, cinema: true },
    });
    res.json({ success: true, data: data.data });
  } catch (err) {
    console.error('[merpi] getMovies:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getCinemaDetails = async (req, res) => {
  try {
    const { data } = await merpi.get(`/v1/merpi/experience/v/${req.params.id}`);
    res.json({ success: true, data: data.data });
  } catch (err) {
    console.error('[merpi] getCinemaDetails:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const MONTH_NAME_TO_NUM = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

const isInvalidMonthErr = (err) => err.response?.status === 400 && !!err.response?.data?.errors?.month;

const getAvailableDates = async (req, res) => {
  const { id, month } = req.params;
  const monthNum = MONTH_NAME_TO_NUM[month.toLowerCase()];

  // The MERPI docs say `month` should be a capitalized name (e.g. "January"),
  // but the live API rejects that as "The selected month is invalid." —
  // try lowercase name, then numeric month, as fallbacks.
  const candidates = [month, month.toLowerCase(), monthNum].filter(
    (v, i, arr) => v != null && arr.indexOf(v) === i
  );

  let lastErr;
  for (const candidate of candidates) {
    try {
      const { data } = await merpi.get(`/v1/merpi/experience/cinema/dates/${id}/${candidate}`);
      return res.json({ success: true, data: data.data });
    } catch (err) {
      lastErr = err;
      console.error('[merpi] getAvailableDates failed for month', JSON.stringify(candidate),
        '-> status', err.response?.status, 'body', JSON.stringify(err.response?.data));
      if (!isInvalidMonthErr(err)) break;
    }
  }

  return res.status(lastErr.response?.status || 502).json({ success: false, message: merpiErrMsg(lastErr) });
};

const getCinemaTicketTypes = async (req, res) => {
  try {
    const { data } = await merpi.get(`/v1/merpi/experience/tickets/${req.params.id}`, {
      params: { cinema_location_id: req.query.cinema_location_id },
    });
    res.json({ success: true, data: data.data });
  } catch (err) {
    console.error('[merpi] getCinemaTicketTypes:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const buyCinemaTickets = async (req, res) => {
  const userId = req.user.id || req.user._id;
  const {
    experience_id,
    cinema_location_id,
    attendance_date,
    time_id,
    tickets,
    amount,
  } = req.body;

  if (!experience_id) {
    return res.status(400).json({ success: false, message: 'experience_id is required.' });
  }
  if (!attendance_date) {
    return res.status(400).json({ success: false, message: 'attendance_date is required for cinema tickets.' });
  }
  if (!time_id) {
    return res.status(400).json({ success: false, message: 'time_id is required.' });
  }
  if (!Array.isArray(tickets) || tickets.length === 0) {
    return res.status(400).json({ success: false, message: 'At least one ticket is required.' });
  }

  const numAmount = Number(amount);
  if (!numAmount || numAmount <= 0) {
    return res.status(400).json({ success: false, message: 'Valid amount is required.' });
  }

  let user;
  try {
    user = await User.findById(userId).select('+walletBalance');
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    validateWalletBalance(user, numAmount);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const dob = user.ninVerification?.dateOfBirth || user.bvnVerification?.dateOfBirth;
  const customerInfo = {
    name:         user.fullName,
    email:        user.email,
    phone_number: normalizeNgPhone(user.phone),
    ...(dob && { dob }),
  };

  const reference = genRef('CINEMATICKET');
  let txn = null;

  // Phase 1 — deduct wallet + create pending record
  try {
    await deductWalletBalance(user, numAmount);

    txn = await MerpiTransaction.create({
      userId,
      type: 'cinema_ticket',
      reference,
      amount: numAmount,
      status: 'pending',
      walletDeducted: true,
    });
  } catch (err) {
    console.error('[merpi] cinema_ticket DB phase failed:', err.message);
    return res.status(500).json({ success: false, message: 'Could not initiate booking. Please try again.' });
  }

  let reservationIds;

  // Phase 2a — hold inventory
  try {
    const holdPayload = {
      tickets: tickets.map((t) => ({
        ticket_type: 'entertainment',
        resource_id: t.id,
        quantity:    t.count,
      })),
      customer_info: {
        email:        customerInfo.email,
        phone_number: customerInfo.phone_number,
      },
    };

    console.log('[merpi] cinema_ticket hold request sent');
    const { data } = await merpi.post('/v1/merpi/validate', holdPayload);
    console.log('[merpi] cinema_ticket hold response:', JSON.stringify(data));
    reservationIds = data.data.reservations.map((r) => r.reservation_id);
  } catch (err) {
    console.error('[merpi] cinema_ticket hold failed -> status', err.response?.status, 'body', JSON.stringify(err.response?.data));
    await refundWalletBalance(user, numAmount).catch((re) =>
      console.error('[merpi] cinema_ticket refund failed:', re.message)
    );
    await MerpiTransaction.findByIdAndUpdate(txn._id, {
      status: 'failed',
      bookingDetails: err.response?.data ?? { error: err.message },
    }).catch(() => {});

    return res.status(err.response?.status || 502).json({
      success: false,
      message: purchaseFailureMessage(err),
    });
  }

  // Phase 2b — confirm booking
  try {
    const buyPayload = {
      reservation_ids: reservationIds,
      tickets: tickets.map((t) => ({ id: t.id, count: t.count })),
      experience_id,
      ...(cinema_location_id != null ? { cinema_location_id: Number(cinema_location_id) } : {}),
      attendance_date,
      time_id: Number(time_id),
      customer_info: customerInfo,
    };

    // Try multiple known path variants — MERPI docs show inconsistent casing
    // between singular/plural and path ordering.
    const cinemaBuyPaths = [
      '/v1/merpi/experience/buy/tickets',
      '/v1/merpi/experiences/buy/tickets',
      '/v1/merpi/experience/tickets/buy',
    ];

    let data;
    let lastErr;
    for (const path of cinemaBuyPaths) {
      try {
        console.log('[merpi] cinema_ticket buy request sent:', path);
        const res2 = await merpi.post(path, buyPayload);
        data = res2.data;
        console.log('[merpi] cinema_ticket buy response:', JSON.stringify(data));
        break;
      } catch (err) {
        lastErr = err;
        console.error('[merpi] cinema_ticket buy failed for path', path,
          '-> status', err.response?.status, 'body', JSON.stringify(err.response?.data));
        if (!isNotFoundErr(err)) break;
      }
    }

    if (!data) throw lastErr;

    await MerpiTransaction.findByIdAndUpdate(txn._id, {
      status: 'confirmed',
      bookingDetails: data.data,
    }).catch(() => {});

    return res.json({
      success:    true,
      reference:  data.data.reference,
      booking:    data.data,
      newBalance: user.walletBalance,
    });
  } catch (err) {
    console.error('[merpi] cinema_ticket buy failed -> status', err.response?.status, 'body', JSON.stringify(err.response?.data));
    await refundWalletBalance(user, numAmount).catch((re) =>
      console.error('[merpi] cinema_ticket refund failed:', re.message)
    );
    await MerpiTransaction.findByIdAndUpdate(txn._id, {
      status: 'failed',
      bookingDetails: err.response?.data ?? { error: err.message },
    }).catch(() => {});

    return res.status(err.response?.status || 502).json({
      success: false,
      message: purchaseFailureMessage(err),
    });
  }
};

// ─── HOSPITALITY / HOTELS ──────────────────────────────────────────────────────
// Hotels, apartments, resorts and inns. Single-call booking (no hold/validate phase).

const getHotels = async (req, res) => {
  try {
    const { data } = await merpi.get('/v2/merpi/hotels', { params: req.query });
    res.json({ success: true, data: data.data });
  } catch (err) {
    console.error('[merpi] getHotels:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getHotelRooms = async (req, res) => {
  try {
    const { data } = await merpi.get(`/v2/merpi/hotels/${req.params.id}/rooms`, { params: req.query });
    res.json({ success: true, data: data.data });
  } catch (err) {
    console.error('[merpi] getHotelRooms:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const bookHotelRoom = async (req, res) => {
  const userId = req.user.id || req.user._id;
  const { room_id, number_of_guests, number_of_rooms, checkin_date, checkout_date, amount, guest_info } = req.body;

  if (!room_id) {
    return res.status(400).json({ success: false, message: 'room_id is required.' });
  }
  if (!number_of_guests || !number_of_rooms) {
    return res.status(400).json({ success: false, message: 'number_of_guests and number_of_rooms are required.' });
  }
  if (!checkin_date || !checkout_date) {
    return res.status(400).json({ success: false, message: 'checkin_date and checkout_date are required.' });
  }
  if (!guest_info || !guest_info.name || !guest_info.email || !guest_info.phone_number || !guest_info.dob) {
    return res.status(400).json({ success: false, message: 'guest_info (name, email, phone_number, dob) is required.' });
  }

  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (new Date(`${checkin_date}T00:00:00`) <= today) {
    return res.status(400).json({ success: false, message: 'checkin_date must be in the future.' });
  }

  const numAmount = Number(amount);
  if (!numAmount || numAmount <= 0) {
    return res.status(400).json({ success: false, message: 'Valid amount is required.' });
  }

  let user;
  try {
    user = await User.findById(userId).select('+walletBalance');
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    validateWalletBalance(user, numAmount);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const customerInfo = {
    name:         guest_info.name,
    email:        guest_info.email,
    phone_number: normalizeNgPhone(guest_info.phone_number),
    dob:          guest_info.dob,
  };

  const reference = genRef('HOTELBOOKING');
  let txn = null;

  // Phase 1 — deduct wallet + create pending record
  try {
    await deductWalletBalance(user, numAmount);

    txn = await MerpiTransaction.create({
      userId,
      type: 'hotel_booking',
      reference,
      amount: numAmount,
      status: 'pending',
      walletDeducted: true,
    });
  } catch (err) {
    console.error('[merpi] hotel_booking DB phase failed:', err.message);
    return res.status(500).json({ success: false, message: 'Could not initiate booking. Please try again.' });
  }

  // Phase 2 — call MERPI. Docs say POST /v2/merpi/hotels/buy, but the example
  // code snippets post to /v2/merpi/hotels/book — try both, in that order.
  const bookingPayload = {
    room_id,
    number_of_guests,
    number_of_rooms,
    checkin_date,
    checkout_date,
    customer_info: customerInfo,
  };

  let data, lastErr;
  for (const path of ['/v2/merpi/hotels/buy', '/v2/merpi/hotels/book']) {
    try {
      console.log('[merpi] hotel_booking request sent:', path);
      const res2 = await merpi.post(path, bookingPayload);
      data = res2.data;
      console.log('[merpi] hotel_booking response:', JSON.stringify(data));
      break;
    } catch (err) {
      lastErr = err;
      console.error('[merpi] hotel_booking failed for path', path,
        '-> status', err.response?.status, 'body', JSON.stringify(err.response?.data));
      if (!isNotFoundErr(err)) break;
    }
  }

  if (!data) {
    await refundWalletBalance(user, numAmount).catch((re) =>
      console.error('[merpi] hotel_booking refund failed:', re.message)
    );
    await MerpiTransaction.findByIdAndUpdate(txn._id, {
      status: 'failed',
      bookingDetails: lastErr.response?.data ?? { error: lastErr.message },
    }).catch(() => {});

    return res.status(lastErr.response?.status || 502).json({
      success: false,
      message: purchaseFailureMessage(lastErr),
    });
  }

  await MerpiTransaction.findByIdAndUpdate(txn._id, {
    status: 'confirmed',
    bookingDetails: data.data,
  }).catch(() => {});

  return res.json({
    success:    true,
    reference:  data.data.reference,
    booking:    data.data,
    newBalance: user.walletBalance,
  });
};

// ─── GENERAL ──────────────────────────────────────────────────────────────────

const getCategories = async (req, res) => {
  // MERPI doesn't expose a dedicated categories endpoint — return empty array
  // gracefully so the category filter strip is simply hidden rather than
  // crashing the caller with a 404.
  const paths = ['/v1/merpi/categories', '/v1/merpi/experience/categories'];
  for (const path of paths) {
    try {
      const { data } = await merpi.get(path);
      return res.json({ success: true, data: data.data ?? data });
    } catch (err) {
      if (!isNotFoundErr(err)) {
        console.error('[merpi] getCategories:', merpiErrMsg(err));
        return res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
      }
    }
  }
  // All paths returned 404 — return empty list so UI degrades gracefully
  return res.json({ success: true, data: [] });
};

// One transporter's routes (with prices) plus the departure → destination index.
const getOperatorRoutes = async (req, res) => {
  try {
    const result = await require('../services/busCatalog').listOperatorRoutes(req.params.businessId);
    res.json({ success: true, data: result });
  } catch (err) {
    console.error('[merpi] getOperatorRoutes:', merpiErrMsg(err));
    res.status(err.statusCode || err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

// Bus transporters (GUO, ABC, ...) for the operator picker.
const getBusOperators = async (req, res) => {
  try {
    const operators = await require('../services/busCatalog').listOperators();
    res.json({ success: true, data: { operators } });
  } catch (err) {
    console.error('[merpi] getBusOperators:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getBusinesses = async (req, res) => {
  try {
    // Docs: GET /api/v1/merpi/business (singular), optional business_type=entertainment|bus|hospitality
    const { data } = await merpi.get('/v1/merpi/business', { params: req.query });
    res.json({ success: true, data });
  } catch (err) {
    console.error('[merpi] getBusinesses:', merpiErrMsg(err));
    res.status(err.response?.status || 502).json({ success: false, message: merpiErrMsg(err) });
  }
};

const getTransaction = async (req, res) => {
  try {
    // Check local DB first — fall back to MERPI API
    const local = await MerpiTransaction.findOne({
      reference: req.params.reference,
      userId:    req.user.id || req.user._id,
    }).lean();

    let merpiData = null;
    try {
      const { data } = await merpi.get(`/v1/merpi/transactions/${req.params.reference}`);
      merpiData = data;
      // Sync status from MERPI if local record exists
      if (local && merpiData?.status && local.status !== merpiData.status) {
        await MerpiTransaction.findByIdAndUpdate(local._id, {
          status:         merpiData.status,
          bookingDetails: merpiData,
        }).catch(() => {});
      }
    } catch {
      // MERPI query failure is non-fatal — return local record
    }

    if (!local && !merpiData) {
      return res.status(404).json({ success: false, message: 'Transaction not found.' });
    }

    res.json({ success: true, local, merpiData });
  } catch (err) {
    console.error('[merpi] getTransaction:', err.message);
    res.status(500).json({ success: false, message: 'Could not retrieve transaction.' });
  }
};

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  // Bus
  getStates, getCities, getRoutes, getBuses, getBusOperators, getOperatorRoutes,
  getSchedules, getSchedulePackages, getSeats, buyBusTicket,
  // Events
  getExperiences, getExperienceDetails, getExperienceTickets, buyExperienceTickets,
  // Cinema
  getMovies, getCinemaDetails, getAvailableDates, getCinemaTicketTypes, buyCinemaTickets,
  // Hospitality
  getHotels, getHotelRooms, bookHotelRoom,
  // General
  getCategories, getBusinesses, getTransaction,
};
