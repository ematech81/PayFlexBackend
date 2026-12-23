'use strict';

const crypto        = require('crypto');
const Transaction   = require('../models/transaction');
const SupportReport = require('../models/supportReport');

const MAX_REPORTS_PER_HOUR = 5;
const ISSUE_TYPES = SupportReport.schema.path('issueType').enumValues;

/** POST /api/support/report  { reference?, issueType, description? } */
exports.createReport = async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const { reference, issueType } = req.body || {};
    const description = String((req.body || {}).description || '').trim().slice(0, 1000);

    if (!ISSUE_TYPES.includes(issueType)) {
      return res.status(400).json({ success: false, message: 'Please choose a valid issue type.' });
    }

    // A reference must belong to the caller — never let one user attach to another's transaction.
    let tx = null;
    if (reference) {
      tx = await Transaction.findOne({ reference: String(reference), userId }).select('_id reference');
      if (!tx) {
        return res.status(404).json({ success: false, message: 'Transaction not found.' });
      }
    }

    const recent = await SupportReport.countDocuments({ userId, createdAt: { $gte: new Date(Date.now() - 3600 * 1000) } });
    if (recent >= MAX_REPORTS_PER_HOUR) {
      return res.status(429).json({ success: false, message: 'Too many reports. Please try again later or contact support directly.' });
    }

    const ticketId = `PF-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    await SupportReport.create({
      userId, ticketId, issueType, description,
      reference: tx ? tx.reference : undefined,
      transactionId: tx ? tx._id : undefined,
    });

    return res.status(201).json({ success: true, message: 'Report received.', data: { ticketId } });
  } catch (err) {
    console.error('[support] createReport error:', err.message);
    return res.status(500).json({ success: false, message: 'Could not submit your report. Please try again.' });
  }
};

/** GET /api/support/reports — the caller's own reports */
exports.myReports = async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const rows = await SupportReport.find({ userId }).sort({ createdAt: -1 }).limit(50)
      .select('ticketId reference issueType status createdAt -_id');
    return res.json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Could not load reports.' });
  }
};
