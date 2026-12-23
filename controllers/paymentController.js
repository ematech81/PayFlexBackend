'use strict';

/**
 * paymentController — VTpass services only.
 *
 * Provider map for this file:
 *   vtpass — Airtime, Data, Cable TV, Electricity
 *
 * Exam PINs  → examPinController  (VTU Africa)
 * Betting    → bettingController  (VTU Africa)
 * Wallet top-up → paystackController (Kora Pay)
 *
 * Fee model: pricing calculated via pricingService before calling VTpass.
 * Wallet is debited BEFORE the VTpass call (in a MongoDB session).
 * If VTpass fails or errors, the wallet is refunded in full.
 */

const axios    = require('axios');
const bcrypt   = require('bcryptjs');
const mongoose = require('mongoose');

const crypto         = require('crypto');
const Transaction        = require('../models/transaction');
const MerpiTransaction   = require('../models/merpiTransaction');
const User           = require('../models/user');
const pricingService         = require('../services/pricingService');
const vtuAfricaService       = require('../services/vtuAfricaService');
const vtuAfricaBillsService  = require('../services/vtuAfricaBillsService');
const DataPlan               = require('../models/DataPlan');
const CableTVPlan            = require('../models/CableTVPlan');
const { settleAirtimeToCash, reversePurchase } = require('../services/walletFunding');
const { isAmbiguousProviderError } = require('../util/providerErrors');
const {
  deductWalletBalance: _deductWallet,
  refundWalletBalance: _refundWallet,
} = require('../util/paymentHelper');

// Returns current bills provider — 'vtuafrica' (default) or 'vtpass'
const _billsProvider = () => (process.env.BILLS_PROVIDER || 'vtuafrica').toLowerCase();

// ─── VTpass API clients ───────────────────────────────────────────────────────
const vtpassApi = axios.create({
  baseURL: process.env.VTPASS_ENV === 'sandbox'
    ? 'https://sandbox.vtpass.com/api'
    : 'https://api.vtpass.com/api',
  headers: {
    'Content-Type': 'application/json',
    'api-key':    process.env.VTPASS_API_KEY,
    'secret-key': process.env.VTPASS_SECRET_KEY,
  },
});

const vtpassApiGet = axios.create({
  baseURL: process.env.VTPASS_ENV === 'sandbox'
    ? 'https://sandbox.vtpass.com/api'
    : 'https://api.vtpass.com/api',
  headers: {
    'Content-Type': 'application/json',
    'api-key':    process.env.VTPASS_API_KEY,
    'public-key': process.env.VTPASS_PUBLIC_KEY,
  },
});

// ─── Internal helpers ─────────────────────────────────────────────────────────
const generateRequestId = () => {
  const lagos    = new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Lagos' }));
  const datePart = lagos.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').slice(0, 12);
  return `${datePart}${Math.random().toString(36).substring(2, 10)}`;
};

const verifyUserAndPin = async (req, pin) => {
  const userId = req.user?.id || req.user?._id;
  if (!userId) throw new Error('Authentication required');
  const user = await User.findById(userId).select('+transactionPinHash');
  if (!user) throw new Error('User not found');
  if (!user.transactionPinHash) throw new Error('Transaction PIN not set');
  const isMatch = await bcrypt.compare(String(pin), user.transactionPinHash);
  if (!isMatch) throw new Error('Invalid Transaction PIN');
  return user;
};

/**
 * Make a VTpass /pay call. Returns a parsed result object.
 * Does NOT touch DB or wallets — callers own transaction lifecycle.
 */
const _callVtpass = async (payload) => {
  console.log('✅ VTpass request:', { request_id: payload.request_id, serviceID: payload.serviceID, amount: payload.amount });
  const response = await vtpassApi.post('/pay', payload);
  console.log('✅ VTpass Response code:', response.data?.code);

  const isSuccess =
    response.data.code === '000' &&
    (response.data.content?.transactions?.status === 'delivered' ||
     response.data.content?.transactions?.status === 'successful');

  const _txStatus = response.data.content?.transactions?.status;
  const pending   = !isSuccess && (
    response.data.code === '099' ||
    ['pending', 'initiated', 'processing'].includes(String(_txStatus || '').toLowerCase())
  );

  return {
    success:       isSuccess,
    pending,
    vtpassCode:    response.data.code,
    message:       response.data.response_description || 'Transaction processed',
    transactionId: response.data.content?.transactions?.transactionId || null,
    purchasedCode: response.data.content?.transactions?.purchased_code || null,
    rawResponse:   response.data,
  };
};


// ─── Safety helpers: price lookup, vendor refs, held/pending, reversal ───────
// Reverse a purchase exactly once (idempotent). The handler may already have set
// status 'failed'; the reversal is still allowed from that state.
const _reverse = (txDoc) =>
  reversePurchase({
    tx: txDoc,
    reason: txDoc.failureReason || 'Provider failed',
    allowedFrom: ['pending', 'processing', 'failed'],
  });

// Remember how to ask the vendor about this purchase later.
const _saveVendorRef = async (txDoc, vendor, vendorRef) => {
  txDoc.metadata = { ...(txDoc.metadata || {}), vendor, vendorRef };
  txDoc.markModified('metadata');
  await txDoc.save();
};

// The vendor's answer is unknown (timeout, 5xx, "pending"). Do NOT refund —
// the reconciliation job re-queries the vendor and either confirms or reverses.
const _holdAsPending = async (res, txDoc, { err } = {}) => {
  txDoc.status = 'pending';
  txDoc.metadata = {
    ...(txDoc.metadata || {}),
    ambiguousAt: new Date().toISOString(),
    ambiguousReason: err ? String(err.message || 'unknown').slice(0, 200) : 'provider reported pending',
  };
  txDoc.markModified('metadata');
  await txDoc.save();
  console.warn(`[paymentController] ${txDoc.type} ref ${txDoc.reference} held as PENDING (vendor outcome unknown).`);
  return res.status(202).json({
    success: true,
    pending: true,
    message: 'Your payment is being processed. If it does not complete, your wallet will be refunded automatically.',
    reference: txDoc.reference,
    data: txDoc,
  });
};

// Price comes from OUR catalogue / the vendor — never from the request body.
const _resolveDataCost = async ({ network, variation_code }) => {
  const key = String(network || '').toLowerCase();
  if (_billsProvider() === 'vtpass') {
    const serviceMap = { mtn: 'mtn-data', airtel: 'airtel-data', glo: 'glo-data', '9mobile': 'etisalat-data', etisalat: 'etisalat-data' };
    const serviceID  = serviceMap[key] || `${key}-data`;
    const response   = await vtpassApiGet.get(`/service-variations?serviceID=${serviceID}`, { timeout: 15000 });
    const variations = response.data?.content?.varations || response.data?.content?.variations || [];
    const v = variations.find((x) => x.variation_code === variation_code);
    return v ? parseFloat(v.variation_amount) : null;
  }
  const networkNorm = { mtn: 'MTN', airtel: 'Airtel', glo: 'GLO', '9mobile': '9Mobile', etisalat: '9Mobile' };
  const plan = await DataPlan.findOne({ network: networkNorm[key], dataPlanCode: variation_code, status: 'Active', provider: 'vtuafrica' });
  return plan ? Number(plan.costPrice) : null;
};

const _resolveTvCost = async ({ provider, variation_code, subscriptionType, smartcardNumber, serviceID }) => {
  if (_billsProvider() === 'vtpass') {
    if (subscriptionType === 'renew') {
      const r = await vtpassApi.post('/merchant-verify', { serviceID, billersCode: smartcardNumber });
      const renewal = parseFloat(r.data?.content?.Renewal_Amount);
      return Number.isFinite(renewal) && renewal > 0 ? renewal : null;
    }
    const response   = await vtpassApiGet.get(`/service-variations?serviceID=${serviceID}`, { timeout: 15000 });
    const variations = response.data?.content?.varations || response.data?.content?.variations || [];
    const v = variations.find((x) => x.variation_code === variation_code);
    return v ? parseFloat(v.variation_amount) : null;
  }
  if (!variation_code) return null;
  const plan = await CableTVPlan.findOne({
    provider: String(provider).toLowerCase(), variationCode: variation_code, status: 'Active', vtuProvider: 'vtuafrica',
  });
  return plan ? Number(plan.costPrice) : null;
};

// Tolerate sub-naira rounding only; anything else means the app showed a stale/forged price.
const _priceMatches = (clientAmount, serverCost) => Math.abs(Number(clientAmount) - Number(serverCost)) <= 1;

// ─── Airtime ──────────────────────────────────────────────────────────────────
const buyAirtime = async (req, res) => {
  try {
    const { phoneNumber, amount, network, pin } = req.body;

    if (!phoneNumber || !amount || !network || !pin) {
      return res.status(400).json({ success: false, message: 'phoneNumber, amount, network, and pin are required.' });
    }

    const user = await verifyUserAndPin(req, pin);

    const networkMap = { mtn: 'mtn', airtel: 'airtel', glo: 'glo', '9mobile': 'etisalat', etisalat: 'etisalat' };
    const serviceID  = networkMap[network.toLowerCase()] || network.toLowerCase();

    const forSomeoneElse = Boolean(
      (user.phoneNumber || user.phone) &&
      phoneNumber.replace(/\s/g, '') !== (user.phoneNumber || user.phone || '').replace(/\s/g, '')
    );

    const pricing = pricingService.getAirtimePrice({ network, amount: Number(amount), forSomeoneElse });

    if ((user.walletBalance || 0) < pricing.userPays) {
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance. Required: ₦${pricing.userPays.toLocaleString()}, Available: ₦${(user.walletBalance || 0).toLocaleString()}.`,
      });
    }

    const reference  = `ref_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const request_id = generateRequestId();

    // Phase 1: Create transaction + deduct wallet atomically
    const session = await mongoose.startSession();
    let txDoc;
    try {
      session.startTransaction();
      txDoc = new Transaction({
        userId: user._id, serviceID, phoneNumber, amount: pricing.userPays,
        reference, request_id, status: 'pending', type: 'airtime', paymentMethod: 'wallet',
        provider: pricing.provider, userPaid: pricing.userPays,
        providerCost: pricing.ourCost, providerFee: pricing.providerFee,
        recipientFee: pricing.recipientFee, ourMargin: pricing.ourMargin,
        marginType: pricing.marginType, forSomeoneElse,
        pricingConfigVersion: pricingService.getConfigVersion(),
      });
      await txDoc.save({ session });
      await _deductWallet(user, pricing.userPays, session, { reference, kind: 'purchase' });
      await session.commitTransaction();
    } catch (dbErr) {
      await session.abortTransaction();
      if (dbErr && dbErr.code === 'INSUFFICIENT_FUNDS') {
        return res.status(400).json({ success: false, message: 'Insufficient wallet balance.' });
      }
      if (dbErr && dbErr.code === 'LIMIT_EXCEEDED') {
        return res.status(dbErr.httpStatus || 400).json({ success: false, message: dbErr.message });
      }
      console.error('[paymentController] buyAirtime DB phase failed:', dbErr.message);
      return res.status(500).json({ success: false, message: 'Could not initiate transaction. Please try again.' });
    } finally {
      session.endSession();
    }

    // Phase 2: Call provider
    try {
      if (_billsProvider() === 'vtpass') {
        // ── VTpass path (unchanged) ──────────────────────────────────────────
        await _saveVendorRef(txDoc, 'vtpass', request_id);
        const result = await _callVtpass({ request_id, serviceID, amount: String(amount), phone: phoneNumber });
        if (result.pending) return _holdAsPending(res, txDoc, {});
        if (!result.success) {
          txDoc.status = 'failed'; txDoc.failureReason = result.message; txDoc.response = result.rawResponse;
          await txDoc.save();
          try { await _reverse(txDoc); } catch (e) {
            console.error('[paymentController] CRITICAL: airtime refund failed:', { reference, amount: pricing.userPays, error: e.message });
          }
          return res.status(400).json({ success: false, message: result.message || 'Airtime purchase failed. Your wallet has been refunded.' });
        }
        txDoc.status = 'success'; txDoc.transactionId = result.transactionId; txDoc.response = result.rawResponse;
        await txDoc.save();
      } else {
        // ── VTU Africa path ──────────────────────────────────────────────────
        const vtuNetwork = network.toLowerCase() === 'etisalat' ? '9mobile' : network.toLowerCase();
        const vtuRef     = `payflex-air-${crypto.randomUUID()}`;
        await _saveVendorRef(txDoc, 'vtuafrica', vtuRef);
        const vtuResult  = await vtuAfricaBillsService.purchaseAirtime({
          network: vtuNetwork,
          phone:   phoneNumber,
          amount:  Number(amount),
          ref:     vtuRef,
        });
        txDoc.status        = 'success';
        txDoc.transactionId = vtuResult.referenceId;
        txDoc.response      = vtuResult.raw;
        txDoc.vtuAfricaCommission = vtuResult.vtuAfricaCommission;
        await txDoc.save();
      }
    } catch (providerErr) {
      console.error('[paymentController] airtime provider error after debit:', providerErr.message);
      if (isAmbiguousProviderError(providerErr)) return _holdAsPending(res, txDoc, { err: providerErr });
      txDoc.status = 'failed'; txDoc.failureReason = providerErr.message;
      await txDoc.save();
      try { await _reverse(txDoc); } catch (e) {
        console.error('[paymentController] CRITICAL: airtime refund failed:', { reference, amount: pricing.userPays, error: e.message });
      }
      return res.status(502).json({ success: false, message: 'Service provider is unavailable. Your wallet has been refunded.' });
    }

    return res.json({
      success: true,
      message: `₦${Number(amount).toLocaleString()} airtime sent to ${phoneNumber}.`,
      reference,
      data:    txDoc,
    });

  } catch (error) {
    console.error('[paymentController] buyAirtime error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error while processing airtime purchase.' });
  }
};

// ─── Data ─────────────────────────────────────────────────────────────────────
const getDataPlans = async (req, res) => {
  try {
    const { network } = req.query;
    if (!network) return res.status(400).json({ success: false, message: 'Network parameter is required.' });

    if (_billsProvider() === 'vtpass') {
      // ── VTpass path (unchanged) ──────────────────────────────────────────
      const serviceMap = {
        mtn: 'mtn-data', airtel: 'airtel-data', glo: 'glo-data',
        '9mobile': 'etisalat-data', etisalat: 'etisalat-data',
        'mtn-data': 'mtn-data', 'airtel-data': 'airtel-data',
        'glo-data': 'glo-data', 'etisalat-data': 'etisalat-data',
      };
      const serviceID = serviceMap[network.toLowerCase()];
      if (!serviceID) return res.status(400).json({ success: false, message: `Invalid network: ${network}` });

      const response   = await vtpassApiGet.get(`/service-variations?serviceID=${serviceID}`, { timeout: 15000 });
      let variations   = response.data?.content?.varations || response.data?.content?.variations || [];
      variations       = variations.filter(v => !['glo-wtf-25','glo-wtf-50','glo-wtf-100','Glo-opera-25','Glo-opera-50','Glo-opera-100','mtn-xtratalk-300'].includes(v.variation_code));

      const catalogData = pricingService.getCatalog().data;
      const plans = variations.map(v => {
        const vtpassCost = parseFloat(v.variation_amount || 0);
        const rawMargin  = Math.round(vtpassCost * parseFloat(catalogData.markup));
        const margin     = Math.max(rawMargin, catalogData.minMargin);
        return { ...v, variation_amount: vtpassCost, userPays: vtpassCost + margin, convenienceFee: margin };
      });
      return res.json({ success: true, content: { variations: plans }, data: { content: { variations: plans } } });
    }

    // ── VTU Africa path — fetch from DB ─────────────────────────────────────
    const networkNorm = { mtn: 'MTN', airtel: 'Airtel', glo: 'GLO', '9mobile': '9Mobile', etisalat: '9Mobile' };
    const dbNetwork   = networkNorm[network.toLowerCase()];
    if (!dbNetwork) return res.status(400).json({ success: false, message: `Invalid network: ${network}` });

    const dbPlans = await DataPlan.find({ network: dbNetwork, status: 'Active', provider: 'vtuafrica' })
      .sort({ costPrice: 1 })
      .lean();

    const catalogData = pricingService.getCatalog().data;
    const plans = dbPlans.map(plan => {
      const pricing = pricingService.getDataPrice({ vtpassCost: plan.costPrice, forSomeoneElse: false });
      return {
        variation_code:   plan.dataPlanCode,
        variation_amount: plan.costPrice,
        name:             `${plan.size} — ${plan.validity}`,
        description:      plan.description,
        size:             plan.size,
        validity:         plan.validity,
        serviceCode:      plan.serviceCode,
        serviceType:      plan.serviceType,
        userPays:         pricing.userPays,
        convenienceFee:   pricing.ourMargin,
      };
    });

    return res.json({ success: true, content: { variations: plans }, data: { content: { variations: plans } } });

  } catch (error) {
    console.error('[paymentController] getDataPlans error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to fetch data plans.' });
  }
};

const buyDataBundle = async (req, res) => {
  try {
    const { phoneNumber, amount, network, variation_code, pin } = req.body;

    if (!phoneNumber || !amount || !network || !variation_code || !pin) {
      return res.status(400).json({ success: false, message: 'phoneNumber, amount, network, variation_code, and pin are required.' });
    }

    const user = await verifyUserAndPin(req, pin);

    const networkMap = { mtn: 'mtn-data', airtel: 'airtel-data', glo: 'glo-data', '9mobile': 'etisalat-data', etisalat: 'etisalat-data' };
    const serviceID  = networkMap[network.toLowerCase()] || `${network.toLowerCase()}-data`;

    const forSomeoneElse = Boolean(
      (user.phoneNumber || user.phone) &&
      phoneNumber.replace(/\s/g, '') !== (user.phoneNumber || user.phone || '').replace(/\s/g, '')
    );

    const vendorCost = await _resolveDataCost({ network, variation_code });
    if (!vendorCost) {
      return res.status(400).json({ success: false, message: 'Selected data plan is not available. Please refresh and try again.' });
    }
    if (!_priceMatches(amount, vendorCost)) {
      return res.status(409).json({ success: false, message: 'The price of this plan has changed. Please refresh and try again.' });
    }
    const pricing = pricingService.getDataPrice({ vtpassCost: vendorCost, forSomeoneElse });

    if ((user.walletBalance || 0) < pricing.userPays) {
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance. Required: ₦${pricing.userPays.toLocaleString()}, Available: ₦${(user.walletBalance || 0).toLocaleString()}.`,
      });
    }

    const reference  = `ref_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const request_id = generateRequestId();

    const session = await mongoose.startSession();
    let txDoc;
    try {
      session.startTransaction();
      txDoc = new Transaction({
        userId: user._id, serviceID, phoneNumber, billersCode: phoneNumber,
        variation_code, amount: pricing.userPays, reference, request_id,
        status: 'pending', type: 'data', paymentMethod: 'wallet',
        provider: pricing.provider, userPaid: pricing.userPays,
        providerCost: pricing.ourCost, providerFee: pricing.providerFee,
        recipientFee: pricing.recipientFee, ourMargin: pricing.ourMargin,
        marginType: pricing.marginType, forSomeoneElse,
        pricingConfigVersion: pricingService.getConfigVersion(),
      });
      await txDoc.save({ session });
      await _deductWallet(user, pricing.userPays, session, { reference, kind: 'purchase' });
      await session.commitTransaction();
    } catch (dbErr) {
      await session.abortTransaction();
      if (dbErr && dbErr.code === 'INSUFFICIENT_FUNDS') {
        return res.status(400).json({ success: false, message: 'Insufficient wallet balance.' });
      }
      if (dbErr && dbErr.code === 'LIMIT_EXCEEDED') {
        return res.status(dbErr.httpStatus || 400).json({ success: false, message: dbErr.message });
      }
      return res.status(500).json({ success: false, message: 'Could not initiate transaction. Please try again.' });
    } finally {
      session.endSession();
    }

    // Phase 2: Call provider
    try {
      if (_billsProvider() === 'vtpass') {
        // ── VTpass path (unchanged) ──────────────────────────────────────────
        await _saveVendorRef(txDoc, 'vtpass', request_id);
        const result = await _callVtpass({ request_id, serviceID, billersCode: phoneNumber, variation_code, amount: String(vendorCost), phone: phoneNumber });
        if (result.pending) return _holdAsPending(res, txDoc, {});
        if (!result.success) {
          txDoc.status = 'failed'; txDoc.failureReason = result.message; txDoc.response = result.rawResponse; await txDoc.save();
          try { await _reverse(txDoc); } catch (e) {
            console.error('[paymentController] CRITICAL: data refund failed:', { reference, error: e.message });
          }
          return res.status(400).json({ success: false, message: result.message || 'Data purchase failed. Your wallet has been refunded.' });
        }
        txDoc.status = 'success'; txDoc.transactionId = result.transactionId; txDoc.response = result.rawResponse;
        await txDoc.save();
      } else {
        // ── VTU Africa path ──────────────────────────────────────────────────
        // variation_code from frontend is the dataPlanCode when using VTU Africa
        const networkNorm = { mtn: 'MTN', airtel: 'Airtel', glo: 'GLO', '9mobile': '9Mobile', etisalat: '9Mobile' };
        const dbNetwork   = networkNorm[network.toLowerCase()];
        const plan        = await DataPlan.findOne({ network: dbNetwork, dataPlanCode: variation_code, status: 'Active', provider: 'vtuafrica' });

        if (!plan) {
          txDoc.status = 'failed'; txDoc.failureReason = 'Data plan not found'; await txDoc.save();
          await _reverse(txDoc);
          return res.status(400).json({ success: false, message: 'Selected data plan is no longer available. Your wallet has been refunded.' });
        }

        const vtuRef    = `payflex-data-${crypto.randomUUID()}`;
        await _saveVendorRef(txDoc, 'vtuafrica', vtuRef);
        const vtuResult = await vtuAfricaBillsService.purchaseData({
          service:      plan.serviceCode,
          MobileNumber: phoneNumber,
          DataPlan:     plan.dataPlanCode,
          costPrice:    plan.costPrice,
          ref:          vtuRef,
        });
        txDoc.status        = 'success';
        txDoc.transactionId = vtuResult.referenceId;
        txDoc.response      = vtuResult.raw;
        await txDoc.save();
      }
    } catch (providerErr) {
      console.error('[paymentController] data provider error after debit:', providerErr.message);
      if (isAmbiguousProviderError(providerErr)) return _holdAsPending(res, txDoc, { err: providerErr });
      txDoc.status = 'failed'; txDoc.failureReason = providerErr.message; await txDoc.save();
      try { await _reverse(txDoc); } catch (e) {
        console.error('[paymentController] CRITICAL: data refund failed:', { reference, error: e.message });
      }
      return res.status(502).json({ success: false, message: providerErr.message || 'Data purchase failed. Your wallet has been refunded.' });
    }

    return res.json({ success: true, message: 'Data bundle purchased successfully.', reference, data: txDoc });

  } catch (error) {
    console.error('[paymentController] buyDataBundle error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error while processing data purchase.' });
  }
};

// ─── PIN verification standalone endpoint ─────────────────────────────────────
const verfyTransactionPin = async (req, res) => {
  try {
    const { pin }  = req.body;
    const userId   = req.user._id || req.user.id;
    const user     = await User.findById(userId).select('+transactionPinHash');
    if (!user?.transactionPinHash) return res.status(403).json({ success: false, message: 'Transaction PIN not set' });
    const isMatch  = await bcrypt.compare(String(pin), user.transactionPinHash);
    if (!isMatch)  return res.status(403).json({ success: false, message: 'Invalid Transaction PIN' });
    res.status(200).json({ success: true, message: 'Transaction PIN verified' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
};

// ─── Electricity ──────────────────────────────────────────────────────────────
const DISCO_MAP = {
  ikedc: 'ikeja-electric', ekedc: 'eko-electric', kedco: 'kano-electric',
  phed: 'portharcourt-electric', jed: 'jos-electric', ibedc: 'ibadan-electric',
  kaedco: 'kaduna-electric', aedc: 'abuja-electric', eedc: 'enugu-electric',
  bedc: 'benin-electric', aba: 'aba-electric', yedc: 'yola-electric',
};

const verifyMeterNumber = async (req, res) => {
  try {
    const { meterNumber, disco, meterType } = req.body;
    if (!meterNumber || !disco || !meterType) {
      return res.status(400).json({ success: false, message: 'meterNumber, disco, and meterType are required.' });
    }
    if (!/^\d{10,13}$/.test(meterNumber)) {
      return res.status(400).json({ success: false, message: 'Invalid meter number format. Must be 10-13 digits.' });
    }

    const serviceID = DISCO_MAP[disco.toLowerCase()] || disco;

    if (_billsProvider() === 'vtpass') {
      // ── VTpass path (unchanged) ────────────────────────────────────────────
      const response  = await vtpassApi.post('/merchant-verify', { serviceID, billersCode: meterNumber });
      if (response.data.code === '000' || response.data.content?.Customer_Name) {
        return res.json({
          success: true,
          message: 'Meter verified successfully',
          data: {
            customerName:       response.data.content?.Customer_Name || 'Customer',
            address:            response.data.content?.Address || null,
            meterNumber:        response.data.content?.Meter_Number || meterNumber,
            outstandingBalance: response.data.content?.Outstanding_Balance || 0,
            customerDistrict:   response.data.content?.Customer_District || null,
            accountType:        meterType,
          },
        });
      }
      return res.status(400).json({ success: false, message: response.data.response_description || 'Meter verification failed.' });
    }

    // ── VTU Africa path ──────────────────────────────────────────────────────
    const vtuResult = await vtuAfricaBillsService.verifyMeter({
      service:   serviceID,
      meterNo:   meterNumber,
      metertype: meterType,
    });
    return res.json({
      success: true,
      message: 'Meter verified successfully',
      data: {
        customerName:  vtuResult.customerName,
        address:       vtuResult.address,
        meterNumber:   vtuResult.meterNumber,
        meterType:     vtuResult.meterType,
        customerNo:    vtuResult.customerNo,
        accountType:   meterType,
      },
    });

  } catch (error) {
    console.error('[paymentController] verifyMeterNumber error:', error.message);
    res.status(400).json({
      success: false,
      message: error.message || 'Could not verify meter. Please try again.',
    });
  }
};

const payElectricityBill = async (req, res) => {
  try {
    const { meterNumber, disco, meterType, amount, phone, phoneNumber: bodyPhone, pin } = req.body;

    if (!meterNumber || !disco || !meterType || !amount || !pin) {
      return res.status(400).json({ success: false, message: 'meterNumber, disco, meterType, amount, and pin are required.' });
    }

    const user      = await verifyUserAndPin(req, pin);
    const serviceID = DISCO_MAP[disco.toLowerCase()] || disco;
    const pricing   = pricingService.getElectricityPrice({ vtpassCost: Number(amount) });

    if ((user.walletBalance || 0) < pricing.userPays) {
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance. Required: ₦${pricing.userPays.toLocaleString()}, Available: ₦${(user.walletBalance || 0).toLocaleString()}.`,
      });
    }

    const reference  = `ref_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const request_id = generateRequestId();
    const phoneNum   = phone || bodyPhone || user.phone || user.phoneNumber;

    const session = await mongoose.startSession();
    let txDoc;
    try {
      session.startTransaction();
      txDoc = new Transaction({
        userId: user._id, serviceID, phoneNumber: phoneNum, billersCode: meterNumber,
        variation_code: meterType, amount: pricing.userPays, reference, request_id,
        status: 'pending', type: 'electricity', paymentMethod: 'wallet',
        provider: pricing.provider, userPaid: pricing.userPays,
        providerCost: pricing.ourCost, providerFee: pricing.providerFee,
        recipientFee: pricing.recipientFee, ourMargin: pricing.ourMargin,
        marginType: pricing.marginType, forSomeoneElse: pricing.forSomeoneElse,
        pricingConfigVersion: pricingService.getConfigVersion(),
      });
      await txDoc.save({ session });
      await _deductWallet(user, pricing.userPays, session, { reference, kind: 'purchase' });
      await session.commitTransaction();
    } catch (dbErr) {
      await session.abortTransaction();
      if (dbErr && dbErr.code === 'INSUFFICIENT_FUNDS') {
        return res.status(400).json({ success: false, message: 'Insufficient wallet balance.' });
      }
      if (dbErr && dbErr.code === 'LIMIT_EXCEEDED') {
        return res.status(dbErr.httpStatus || 400).json({ success: false, message: dbErr.message });
      }
      return res.status(500).json({ success: false, message: 'Could not initiate transaction. Please try again.' });
    } finally {
      session.endSession();
    }

    // Phase 2: Call provider
    try {
      if (_billsProvider() === 'vtpass') {
        // ── VTpass path (unchanged) ──────────────────────────────────────────
        await _saveVendorRef(txDoc, 'vtpass', request_id);
        const result = await _callVtpass({ request_id, serviceID, billersCode: meterNumber, variation_code: meterType, amount: String(amount), phone: phoneNum });
        if (result.pending) return _holdAsPending(res, txDoc, {});
        if (!result.success) {
          txDoc.status = 'failed'; txDoc.failureReason = result.message; txDoc.response = result.rawResponse; await txDoc.save();
          try { await _reverse(txDoc); } catch (e) {
            console.error('[paymentController] CRITICAL: electricity refund failed:', { reference, error: e.message });
          }
          return res.status(400).json({ success: false, message: result.message || 'Payment failed. Your wallet has been refunded.' });
        }
        if (result.purchasedCode) txDoc.purchasedCode = result.purchasedCode;
        txDoc.status = 'success'; txDoc.transactionId = result.transactionId; txDoc.response = result.rawResponse;
        await txDoc.save();
      } else {
        // ── VTU Africa path ──────────────────────────────────────────────────
        const vtuRef    = `payflex-elec-${crypto.randomUUID()}`;
        await _saveVendorRef(txDoc, 'vtuafrica', vtuRef);
        const vtuResult = await vtuAfricaBillsService.purchaseElectricity({
          service:   serviceID,
          meterNo:   meterNumber,
          metertype: meterType,
          amount:    Number(amount),
          ref:       vtuRef,
        });
        txDoc.status        = 'success';
        txDoc.transactionId = vtuResult.referenceId;
        txDoc.response      = vtuResult.raw;
        // Store token immediately if delivered in API response
        if (vtuResult.token) {
          txDoc.purchasedCode = vtuResult.token;
          txDoc.tokenUnits    = vtuResult.unit;
        }
        await txDoc.save();
      }
    } catch (providerErr) {
      console.error('[paymentController] electricity provider error after debit:', providerErr.message);
      if (isAmbiguousProviderError(providerErr)) return _holdAsPending(res, txDoc, { err: providerErr });
      txDoc.status = 'failed'; txDoc.failureReason = providerErr.message; await txDoc.save();
      try { await _reverse(txDoc); } catch (e) {
        console.error('[paymentController] CRITICAL: electricity refund failed:', { reference, error: e.message });
      }
      return res.status(502).json({ success: false, message: providerErr.message || 'Payment failed. Your wallet has been refunded.' });
    }

    return res.json({ success: true, message: 'Electricity payment successful.', reference, data: txDoc });

  } catch (error) {
    console.error('[paymentController] payElectricityBill error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error while processing payment.' });
  }
};

// ─── Cable TV ─────────────────────────────────────────────────────────────────
const TV_PROVIDER_MAP = { dstv: 'dstv', gotv: 'gotv', startimes: 'startimes', showmax: 'showmax' };

const getTVBouquets = async (req, res) => {
  try {
    const { provider } = req.query;
    if (!provider) return res.status(400).json({ success: false, message: 'TV provider is required.' });

    const serviceID = TV_PROVIDER_MAP[provider.toLowerCase()];
    if (!serviceID) return res.status(400).json({ success: false, message: `Invalid TV provider: ${provider}` });

    if (_billsProvider() === 'vtpass') {
      // ── VTpass path (unchanged) ──────────────────────────────────────────
      const response  = await vtpassApiGet.get(`/service-variations?serviceID=${serviceID}`, { timeout: 15000 });
      let variations  = response.data?.content?.varations || response.data?.content?.variations || [];
      variations      = variations.filter(v => parseFloat(v.variation_amount || 0) >= 1000);
      const bouquets  = variations.map(v => {
        const vtpassCost = parseFloat(v.variation_amount || 0);
        const pricing    = pricingService.getCablePrice({ vtpassCost });
        return { ...v, variation_amount: vtpassCost, userPays: pricing.userPays, convenienceFee: pricing.ourMargin };
      });
      return res.json({ success: true, message: 'TV bouquets fetched successfully', data: { provider, bouquets } });
    }

    // ── VTU Africa path — fetch from DB ──────────────────────────────────────
    const dbPlans = await CableTVPlan.find({ provider: provider.toLowerCase(), status: 'Active', vtuProvider: 'vtuafrica' })
      .sort({ costPrice: 1 })
      .lean();

    const bouquets = dbPlans.map(plan => {
      const pricing = pricingService.getCablePrice({ vtpassCost: plan.costPrice });
      return {
        variation_code:   plan.variationCode,
        variation_amount: plan.costPrice,
        name:             plan.planName,
        billingPeriod:    plan.billingPeriod,
        userPays:         pricing.userPays,
        convenienceFee:   pricing.ourMargin,
      };
    });

    return res.json({ success: true, message: 'TV bouquets fetched successfully', data: { provider, bouquets } });

  } catch (error) {
    console.error('[paymentController] getTVBouquets error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to fetch TV bouquets.' });
  }
};

const verifySmartcard = async (req, res) => {
  try {
    const { smartcardNumber, provider, variation_code } = req.body;
    if (!smartcardNumber || !provider) return res.status(400).json({ success: false, message: 'Smartcard number and provider are required.' });
    if (!/^\d{10,11}$/.test(smartcardNumber)) return res.status(400).json({ success: false, message: 'Invalid smartcard number format.' });

    const serviceID = TV_PROVIDER_MAP[provider.toLowerCase()];
    if (!serviceID) return res.status(400).json({ success: false, message: `Invalid TV provider: ${provider}` });

    if (_billsProvider() === 'vtpass') {
      // ── VTpass path (unchanged) ────────────────────────────────────────────
      const response = await vtpassApi.post('/merchant-verify', { serviceID, billersCode: smartcardNumber });
      const hasError    = response.data.content?.error || response.data.content?.Error;
      const hasCustomer = response.data.content?.Customer_Name || response.data.content?.customerName;
      if (hasError)     return res.status(400).json({ success: false, message: hasError || 'Invalid smartcard number.' });
      if (!hasCustomer) return res.status(400).json({ success: false, message: 'Invalid smartcard number or no customer data found.' });
      return res.json({
        success: true,
        message: 'Smartcard verified successfully',
        data: {
          customerName:       response.data.content?.Customer_Name || 'Customer',
          smartcardNumber:    response.data.content?.Customer_Number || smartcardNumber,
          currentBouquet:     response.data.content?.Current_Bouquet || null,
          currentBouquetCode: response.data.content?.Current_Bouquet_Code || null,
          renewalAmount:      response.data.content?.Renewal_Amount || null,
          dueDate:            response.data.content?.Due_Date || null,
          status:             response.data.content?.Status || 'Active',
        },
      });
    }

    // ── VTU Africa path ──────────────────────────────────────────────────────
    // variation_code is needed by the VTU Africa verify endpoint.
    // If not provided (user hasn't picked a plan yet), look up the cheapest
    // active plan for this provider from the DB so we always send a valid code.
    let variation = variation_code;
    if (!variation) {
      const cheapest = await CableTVPlan.findOne({ provider: provider.toLowerCase(), status: 'Active' })
        .sort({ costPrice: 1 })
        .lean();
      variation = cheapest?.variationCode;
    }
    if (!variation) {
      return res.status(400).json({ success: false, message: `No active plans found for ${provider}. Please try again later.` });
    }
    const vtuResult = await vtuAfricaBillsService.verifySmartcard({
      service:   provider.toLowerCase(),
      smartNo:   smartcardNumber,
      variation,
    });
    return res.json({
      success: true,
      message: 'Smartcard verified successfully',
      data: {
        customerName:    vtuResult.customerName,
        smartcardNumber: vtuResult.smartNo || smartcardNumber,
        currentBouquet:  vtuResult.currentBouquet,
        dueDate:         vtuResult.dueDate,
        status:          vtuResult.currentStatus,
        customerNumber:  vtuResult.customerNumber,
      },
    });

  } catch (error) {
    console.error('[paymentController] verifySmartcard error:', error.message);
    res.status(400).json({
      success: false,
      message: error.message || 'Could not verify smartcard. Please try again.',
    });
  }
};

// Shared logic for subscribe (change) and renew TV subscriptions
const _subscribeTVHelper = async (req, res, subscriptionType) => {
  try {
    const { smartcardNumber, provider, variation_code, amount, phone, pin } = req.body;

    if (!smartcardNumber || !provider || !amount || !pin) {
      return res.status(400).json({ success: false, message: 'smartcardNumber, provider, amount, and pin are required.' });
    }
    if (subscriptionType === 'change' && !variation_code) {
      return res.status(400).json({ success: false, message: 'variation_code is required for bouquet change.' });
    }

    const user      = await verifyUserAndPin(req, pin);
    const serviceID = TV_PROVIDER_MAP[provider.toLowerCase()];
    if (!serviceID) return res.status(400).json({ success: false, message: `Invalid TV provider: ${provider}` });

    const vendorCost = await _resolveTvCost({ provider, variation_code, subscriptionType, smartcardNumber, serviceID });
    if (!vendorCost) {
      return res.status(400).json({ success: false, message: 'Please select a valid bouquet plan and try again.' });
    }
    if (!_priceMatches(amount, vendorCost)) {
      return res.status(409).json({ success: false, message: 'The price of this plan has changed. Please refresh and try again.' });
    }
    const pricing = pricingService.getCablePrice({ vtpassCost: vendorCost });

    if ((user.walletBalance || 0) < pricing.userPays) {
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance. Required: ₦${pricing.userPays.toLocaleString()}, Available: ₦${(user.walletBalance || 0).toLocaleString()}.`,
      });
    }

    const reference  = `ref_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const request_id = generateRequestId();
    const phoneNum   = phone || user.phone || user.phoneNumber;

    const session = await mongoose.startSession();
    let txDoc;
    try {
      session.startTransaction();
      txDoc = new Transaction({
        userId: user._id, serviceID, phoneNumber: phoneNum, billersCode: smartcardNumber,
        variation_code, subscription_type: subscriptionType, amount: pricing.userPays,
        reference, request_id, status: 'pending', type: 'tv', paymentMethod: 'wallet',
        provider: pricing.provider, userPaid: pricing.userPays,
        providerCost: pricing.ourCost, providerFee: pricing.providerFee,
        recipientFee: pricing.recipientFee, ourMargin: pricing.ourMargin,
        marginType: pricing.marginType, forSomeoneElse: pricing.forSomeoneElse,
        pricingConfigVersion: pricingService.getConfigVersion(),
      });
      await txDoc.save({ session });
      await _deductWallet(user, pricing.userPays, session, { reference, kind: 'purchase' });
      await session.commitTransaction();
    } catch (dbErr) {
      await session.abortTransaction();
      if (dbErr && dbErr.code === 'INSUFFICIENT_FUNDS') {
        return res.status(400).json({ success: false, message: 'Insufficient wallet balance.' });
      }
      if (dbErr && dbErr.code === 'LIMIT_EXCEEDED') {
        return res.status(dbErr.httpStatus || 400).json({ success: false, message: dbErr.message });
      }
      return res.status(500).json({ success: false, message: 'Could not initiate transaction. Please try again.' });
    } finally {
      session.endSession();
    }

    // Phase 2: Call provider
    try {
      if (_billsProvider() === 'vtpass') {
        // ── VTpass path (unchanged) ────────────────────────────────────────
        const payload = {
          request_id, serviceID, billersCode: smartcardNumber,
          amount: String(vendorCost), phone: phoneNum, subscription_type: subscriptionType,
        };
        if (variation_code) payload.variation_code = variation_code;
        await _saveVendorRef(txDoc, 'vtpass', request_id);
        const result = await _callVtpass(payload);
        if (result.pending) return _holdAsPending(res, txDoc, {});
        if (!result.success) {
          txDoc.status = 'failed'; txDoc.failureReason = result.message; txDoc.response = result.rawResponse; await txDoc.save();
          try { await _reverse(txDoc); } catch (e) {
            console.error('[paymentController] CRITICAL: TV refund failed:', { reference, error: e.message });
          }
          return res.status(400).json({ success: false, message: result.message || 'TV subscription failed. Your wallet has been refunded.' });
        }
        if (result.purchasedCode) txDoc.purchasedCode = result.purchasedCode;
        txDoc.status = 'success'; txDoc.transactionId = result.transactionId; txDoc.response = result.rawResponse;
        await txDoc.save();
      } else {
        // ── VTU Africa path ──────────────────────────────────────────────────
        if (!variation_code) {
          txDoc.status = 'failed'; txDoc.failureReason = 'variation_code required'; await txDoc.save();
          await _reverse(txDoc);
          return res.status(400).json({ success: false, message: 'Please select a bouquet plan. Your wallet has been refunded.' });
        }
        const vtuRef    = `payflex-tv-${crypto.randomUUID()}`;
        await _saveVendorRef(txDoc, 'vtuafrica', vtuRef);
        const vtuResult = await vtuAfricaBillsService.purchaseTVSubscription({
          service:   provider.toLowerCase(),
          smartNo:   smartcardNumber,
          variation: variation_code,
          costPrice: vendorCost,
          ref:       vtuRef,
        });
        txDoc.status        = 'success';
        txDoc.transactionId = vtuResult.referenceId;
        txDoc.response      = vtuResult.raw;
        await txDoc.save();
      }
    } catch (providerErr) {
      console.error('[paymentController] TV provider error after debit:', providerErr.message);
      if (isAmbiguousProviderError(providerErr)) return _holdAsPending(res, txDoc, { err: providerErr });
      txDoc.status = 'failed'; txDoc.failureReason = providerErr.message; await txDoc.save();
      try { await _reverse(txDoc); } catch (e) {
        console.error('[paymentController] CRITICAL: TV refund failed:', { reference, error: e.message });
      }
      return res.status(502).json({ success: false, message: providerErr.message || 'TV subscription failed. Your wallet has been refunded.' });
    }

    return res.json({ success: true, message: 'TV subscription successful.', reference, data: txDoc });

  } catch (error) {
    console.error('[paymentController] TV subscription error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error while processing TV subscription.' });
  }
};

const subscribeTVBouquet  = (req, res) => _subscribeTVHelper(req, res, 'change');
const renewTVSubscription = (req, res) => _subscribeTVHelper(req, res, 'renew');

// ─── Transaction history & stats ──────────────────────────────────────────────
const getTransactionByReference = async (req, res) => {
  try {
    const { reference } = req.params;
    const userId        = req.user?.id || req.user?._id;
    let transaction = await Transaction.findOne({ reference, userId }).lean();
    if (!transaction) {
      const merpi = await MerpiTransaction.findOne({ reference, userId }).lean();
      if (merpi) transaction = { ...merpi, isMerpi: true };
    }
    if (!transaction) return res.status(404).json({ success: false, message: 'Transaction not found.' });
    res.json({ success: true, data: transaction });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch transaction.', error: error.message });
  }
};

const MERPI_TYPES = ['bus_ticket', 'event_ticket', 'cinema_ticket', 'hotel_booking'];

const getTransactionHistory = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { category, status, startDate, endDate, page = 1, limit = 20 } = req.query;

    const dateFilter = {};
    if (startDate || endDate) {
      dateFilter.createdAt = {};
      if (startDate) dateFilter.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        dateFilter.createdAt.$lte = end;
      }
    }

    const uid          = new mongoose.Types.ObjectId(userId);
    const isMerpiCat   = MERPI_TYPES.includes(category);
    const isRegularCat = category && category !== 'all' && !isMerpiCat;

    // Regular transactions
    let regularTxns = [];
    if (!isMerpiCat) {
      const q = { userId: uid, ...dateFilter };
      if (isRegularCat) q.type = category;
      if (status && status !== 'all') q.status = status;
      regularTxns = await Transaction.find(q).sort({ createdAt: -1 }).limit(500).lean();
    }

    // MERPI transactions (confirmed = success in MERPI world)
    let merpiTxns = [];
    if (!isRegularCat) {
      const q = { userId: uid, ...dateFilter };
      if (isMerpiCat) q.type = category;
      if (status && status !== 'all') {
        q.status = status === 'success' ? 'confirmed' : status;
      }
      const raw = await MerpiTransaction.find(q).sort({ createdAt: -1 }).limit(500).lean();
      merpiTxns = raw.map((t) => ({ ...t, isMerpi: true }));
    }

    // Merge, sort descending, paginate in-memory
    const all        = [...regularTxns, ...merpiTxns].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const totalCount = all.length;
    const pageInt    = parseInt(page);
    const limitInt   = parseInt(limit);
    const transactions = all.slice((pageInt - 1) * limitInt, pageInt * limitInt);

    res.json({
      success: true,
      data: {
        transactions,
        pagination: {
          currentPage: pageInt,
          totalPages:  Math.ceil(totalCount / limitInt),
          totalCount,
          hasMore:     pageInt < Math.ceil(totalCount / limitInt),
        },
        stats: { totalAmount: 0, successCount: 0, failedCount: 0, pendingCount: 0 },
      },
    });
  } catch (error) {
    console.error('[paymentController] getTransactionHistory error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch transaction history.', error: error.message });
  }
};

const getTransactionStats = async (req, res) => {
  try {
    const userId     = req.user?.id || req.user?._id;
    const { period = 'month' } = req.query;

    const now = new Date();
    let startDate;
    switch (period) {
      case 'day':  startDate = new Date(now.setHours(0, 0, 0, 0)); break;
      case 'week': startDate = new Date(now.setDate(now.getDate() - 7)); break;
      case 'year': startDate = new Date(now.setFullYear(now.getFullYear() - 1)); break;
      default:     startDate = new Date(now.setMonth(now.getMonth() - 1));
    }

    const stats = await Transaction.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(userId), createdAt: { $gte: startDate } } },
      { $group: {
        _id:          '$type',
        count:        { $sum: 1 },
        totalAmount:  { $sum: '$amount' },
        successCount: { $sum: { $cond: [{ $eq: ['$status', 'success'] }, 1, 0] } },
      }},
    ]);

    res.json({ success: true, data: { period, stats } });
  } catch (error) {
    console.error('[paymentController] getTransactionStats error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch transaction statistics.', error: error.message });
  }
};

// ─── Airtime2Cash ─────────────────────────────────────────────────────────────

const verifyAirtimeToCash = async (req, res) => {
  try {
    const { network } = req.body;
    const result = await vtuAfricaService.verifyAirtime2Cash({ network });

    // transferPhone is the only hard requirement — ok (code===101) may differ per sandbox vs live
    if (!result.transferPhone) {
      console.warn(`[verifyAirtimeToCash] No transferPhone returned for ${network}. code=${result.code} raw=`, JSON.stringify(result.raw));
      return res.status(503).json({
        success: false,
        message: `${network.toUpperCase()} Airtime to Cash is currently unavailable. Please try again later.`,
      });
    }

    const pricing = pricingService.getAirtime2CashRate({ network, amount: 1000 });

    return res.json({
      success:       true,
      transferPhone: result.transferPhone,
      network:       result.network || network,
      deductionRate: pricing.deductionRate,
      message:       result.message,
    });
  } catch (err) {
    console.error('[verifyAirtimeToCash] error:', err.message);
    return res.status(502).json({ success: false, message: 'Service verification failed. Please try again.' });
  }
};

const convertAirtimeToCash = async (req, res) => {
  try {
    const { network, senderNumber, amount, sitePhone, pin } = req.body;

    // Verify PIN
    const user = await User.findById(req.user.id).select('+transactionPinHash +walletBalance');
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    const pinMatch = await require('bcryptjs').compare(pin, user.transactionPinHash || '');
    if (!pinMatch) return res.status(401).json({ success: false, message: 'Incorrect transaction PIN.' });

    const numAmount = parseFloat(amount);
    const pricing   = pricingService.getAirtime2CashRate({ network, amount: numAmount });
    const ref       = `payflex-a2c-${crypto.randomUUID()}`;

    // Create pending transaction (no wallet deduction — this is a credit flow)
    const txDoc = await Transaction.create({
      userId:        req.user.id,
      reference:     ref,
      type:          'airtime_conversion',
      network:       network.toLowerCase(),
      phoneNumber:   senderNumber,
      amount:        pricing.userReceives,
      status:        'pending',
      paymentMethod: 'airtime',
      description:   `${network.toUpperCase()} Airtime2Cash — ₦${numAmount.toLocaleString()} submitted`,
      metadata: {
        submittedAmount: numAmount,
        deductionRate:   pricing.deductionRate,
        ourMargin:       pricing.ourMargin,
        sitePhone:       sitePhone || null,
      },
    });

    // Call VTU Africa
    let vtuResult;
    try {
      vtuResult = await vtuAfricaService.convertAirtime({
        network,
        sender:       user.email,
        sendernumber: senderNumber,
        amount:       numAmount,
        sitephone:    sitePhone || undefined,
        ref,
        webhookURL:   process.env.VTUAFRICA_WEBHOOK_URL || '',
      });
    } catch (networkErr) {
      console.error('[convertAirtimeToCash] VTU Africa network error:', networkErr.message);
      txDoc.status = 'pending';
      await txDoc.save();
      return res.status(202).json({
        success: true,
        pending: true,
        message: 'Your conversion request has been submitted. Your wallet will be credited once VTU Africa confirms receipt of your airtime.',
        data:    { ref, transactionId: txDoc._id },
      });
    }

    if (!vtuResult.ok) {
      txDoc.status = 'failed';
      await txDoc.save();
      return res.status(400).json({ success: false, message: vtuResult.description?.message || 'Conversion request rejected. Please try again.' });
    }

    txDoc.status = 'pending';
    txDoc.metadata = { ...txDoc.metadata, vtuReferenceId: vtuResult.referenceId };
    await txDoc.save();

    return res.json({
      success: true,
      pending: true,
      message: 'Conversion request submitted successfully. Your wallet will be credited once we receive your airtime.',
      data: {
        ref,
        transactionId:   txDoc._id,
        submittedAmount: numAmount,
        expectedPayout:  pricing.userReceives,
        deductionRate:   pricing.deductionRate,
      },
    });
  } catch (err) {
    console.error('[convertAirtimeToCash] error:', err.message);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// LEGACY airtime-to-cash webhook.
// The live callback is /api/vtu-africa/webhook (VTUAFRICA_WEBHOOK_URL). This older
// route used to trust the request body and had no authentication, so anyone could
// credit a wallet. It is now OFF unless LEGACY_A2C_WEBHOOK_ENABLED=true, and when on it
// applies the SAME checks as the live webhook (MD5 apikey + independent transaction
// query) and credits only the amount we computed when the request was created.
const handleAirtimeToCashWebhook = async (req, res) => {
  if (process.env.LEGACY_A2C_WEBHOOK_ENABLED !== 'true') {
    return res.status(404).json({ code: 404, message: 'Not found' });
  }
  try {
    const ref = req.body?.ref;
    if (!ref) return res.status(400).json({ code: 400, message: 'Reference missing' });

    const verification = await vtuAfricaService.verifyWebhook({ ...req.body, ref });
    if (!verification.valid) {
      console.warn(`[handleAirtimeToCashWebhook] Rejected (${verification.reason}) for ref ${ref}`);
      return res.status(401).json({ code: 401, message: 'Unauthorized' });
    }

    const outcome = await settleAirtimeToCash({ reference: ref });
    if (outcome.state === 'not_found') return res.status(404).json({ code: 404, message: 'Transaction not found' });
    return res.json({ code: 101, status: 'Completed', message: 'Webhook processed' });
  } catch (error) {
    console.error('[handleAirtimeToCashWebhook] error:', error.message);
    return res.status(500).json({ code: 500, message: 'Webhook processing failed' });
  }
};

// ─── Exports ──────────────────────────────────────────────────────────────────
module.exports = {
  buyAirtime,
  verfyTransactionPin,
  getDataPlans,
  buyDataBundle,
  verifyMeterNumber,
  payElectricityBill,
  getTVBouquets,
  verifySmartcard,
  subscribeTVBouquet,
  renewTVSubscription,
  verifyAirtimeToCash,
  convertAirtimeToCash,
  handleAirtimeToCashWebhook,
  getTransactionByReference,
  getTransactionHistory,
  getTransactionStats,
};
