import { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import User from '../models/User.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import PaymentReceipt from '../models/PaymentReceipt.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();
const PRICE_KOBO = 3000000;
const PAYMENT_WINDOW_MS = 20 * 60 * 1000;
const TERM_MS = 30 * 24 * 60 * 60 * 1000;
const PAYSTACK_API = 'https://api.paystack.co';

function secret() {
  if (!process.env.PAYSTACK_SECRET_KEY) throw Object.assign(new Error('Paystack payments are not configured on the backend.'), { status: 503 });
  return process.env.PAYSTACK_SECRET_KEY;
}
async function paystack(path, method = 'GET', body) {
  const response = await fetch(`${PAYSTACK_API}${path}`, {
    method, headers: { Authorization: `Bearer ${secret()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.status === false) {
    console.error('Paystack request failed:', { path, status: response.status, message: result.message || 'No Paystack message returned.' });
    throw Object.assign(new Error('Paystack could not prepare your bank account. Please try again.'), { status: 502 });
  }
  return result.data;
}
function userAccount(user) {
  return user.paystackAccountNumber ? { accountName: user.paystackAccountName, accountNumber: user.paystackAccountNumber, bankName: user.paystackBankName } : null;
}
async function ensureAccount(user) {
  secret();
  if (userAccount(user)) return userAccount(user);
  if (!user.phone) throw Object.assign(new Error('Add a phone number to your account before subscribing.'), { status: 400 });
  if (!user.paystackCustomerCode) {
    const name = String(user.name || '').trim().split(/\s+/);
    const customer = await paystack('/customer', 'POST', {
      email: user.email, phone: user.phone, first_name: name[0] || user.name, last_name: name.slice(1).join(' ') || name[0] || '',
      metadata: { washeaseeUserId: String(user.id) },
    });
    if (!customer?.customer_code) throw Object.assign(new Error('Paystack did not return a customer code. Please try again.'), { status: 502 });
    user.paystackCustomerCode = customer.customer_code;
    await user.save();
  } else {
    await paystack(`/customer/${encodeURIComponent(user.paystackCustomerCode)}`, 'PUT', { phone: user.phone });
  }
  const account = await paystack('/dedicated_account', 'POST', {
    customer: user.paystackCustomerCode, preferred_bank: process.env.PAYSTACK_PREFERRED_BANK || 'titan-paystack',
  });
  const details = { accountName: account?.account_name, accountNumber: String(account?.account_number || ''), bankName: account?.bank?.name || account?.bank };
  if (!details.accountName || !/^\d{10,}$/.test(details.accountNumber) || !details.bankName) {
    throw Object.assign(new Error('Paystack is still assigning your dedicated account. Please try again in a moment.'), { status: 503 });
  }
  user.paystackAccountName = details.accountName;
  user.paystackAccountNumber = details.accountNumber;
  user.paystackBankName = details.bankName;
  user.paystackDedicatedAccountId = String(account.id || '');
  await user.save();
  return details;
}
function serialize(attempt, user) {
  return {
    id: String(attempt.id), status: attempt.status, amount: attempt.amountKobo / 100, currency: attempt.currency,
    expiresAt: attempt.expiresAt, paidAt: attempt.paidAt, subscriptionExpiresAt: attempt.subscriptionExpiresAt,
    account: userAccount(user), message: attempt.failureReason || '',
  };
}
async function expire(attempt) {
  if (attempt?.status === 'pending' && attempt.expiresAt <= new Date()) {
    attempt.status = 'expired';
    attempt.failureReason = 'The 20-minute payment window ended.';
    await attempt.save();
  }
  return attempt;
}
function equal(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function validSignature(req) {
  if (!Buffer.isBuffer(req.rawBody)) return false;
  const key = process.env.PAYSTACK_SECRET_KEY || '';
  const oldSig = req.get('x-paystack-signature');
  if (oldSig && key) {
    const digest = createHmac('sha512', key).update(req.rawBody).digest('hex');
    if (equal(digest, oldSig)) return true;
  }
  const keys = (process.env.PAYSTACK_WEBHOOK_SECRET || '').split(',').map((v) => v.trim()).filter(Boolean);
  const header = req.get('paystack-signature');
  if (!header || !keys.length) return false;
  let timestamp = null;
  const signatures = [];
  for (const part of header.split(',')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const field = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (field === 't') {
      if (timestamp !== null || !/^\d+$/.test(value)) return false;
      timestamp = Number(value);
    } else if (field === 'v1') {
      const colon = value.indexOf(':');
      if (colon > 0) signatures.push(value.slice(colon + 1));
    }
  }
  if (timestamp === null || Math.abs(Date.now() / 1000 - timestamp) > 300 || !signatures.length) return false;
  return keys.some((signingKey) => {
    const digest = createHmac('sha512', signingKey).update(`${timestamp}.`).update(req.rawBody).digest('hex');
    return signatures.some((signature) => equal(digest, signature));
  });
}
async function applyPayment(attempt, user, paidAt, transactionId, reference) {
  const end = new Date(paidAt.getTime() + TERM_MS);
  const paid = await PaymentAttempt.findOneAndUpdate(
    { _id: attempt.id, status: 'pending' },
    { $set: { status: 'paid', paidAt, subscriptionExpiresAt: end, providerTransactionId: transactionId, providerReference: reference || null, failureReason: null } },
    { new: true },
  );
  if (!paid) return null;
  if (!user.subscriptionStartsAt || user.subscriptionStartsAt <= paidAt) {
    user.subscriptionStatus = 'active';
    user.subscriptionStartsAt = paidAt;
    user.subscriptionExpiresAt = end;
    user.nextBillingDate = end;
    user.subscriptionPaymentAttemptId = paid.id;
    await user.save();
  }
  return paid;
}

router.use('/subscriptions', requireAuth);

router.post('/subscriptions', async (req, res, next) => {
  try {
    const user = req.user;
    const now = new Date();
    const currentEnd = user.subscriptionExpiresAt || user.nextBillingDate;
    if (user.subscriptionStatus === 'active' && currentEnd && currentEnd > now) return res.status(409).json({ error: 'Your subscription is already active.' });
    let attempt = await PaymentAttempt.findOne({ userId: user.id, status: 'pending', expiresAt: { $gt: now } }).sort({ createdAt: -1 });
    if (attempt) return res.json({ attempt: serialize(attempt, user), serverTime: now });
    const unresolved = await PaymentAttempt.findOne({ userId: user.id, status: 'review' }).sort({ createdAt: -1 });
    if (unresolved) return res.status(409).json({ error: 'A previous transfer is still being checked. Please contact WashEasee before starting another payment.' });
    await PaymentAttempt.updateMany({ userId: user.id, status: 'pending', expiresAt: { $lte: now } }, { $set: { status: 'expired', failureReason: 'The 20-minute payment window ended.' } });
    await ensureAccount(user);
    attempt = await PaymentAttempt.create({ userId: user.id, amountKobo: PRICE_KOBO, expiresAt: new Date(Date.now() + PAYMENT_WINDOW_MS) });
    res.status(201).json({ attempt: serialize(attempt, user), serverTime: new Date() });
  } catch (error) { next(error); }
});

router.get('/subscriptions/current', async (req, res, next) => {
  try {
    let attempt = await PaymentAttempt.findOne({ userId: req.user.id }).sort({ createdAt: -1 });
    attempt = await expire(attempt);
    res.json({ attempt: attempt ? serialize(attempt, req.user) : null, serverTime: new Date() });
  } catch (error) { next(error); }
});

router.get('/subscriptions/:attemptId', async (req, res, next) => {
  try {
    let attempt = await PaymentAttempt.findOne({ _id: req.params.attemptId, userId: req.user.id });
    if (!attempt) return res.status(404).json({ error: 'Payment attempt not found.' });
    attempt = await expire(attempt);
    res.json({ attempt: serialize(attempt, req.user), serverTime: new Date() });
  } catch (error) {
    if (error?.name === 'CastError') return res.status(400).json({ error: 'Invalid payment attempt.' });
    next(error);
  }
});

router.post('/paystack/webhook', async (req, res) => {
  if (!validSignature(req)) return res.status(401).json({ error: 'Invalid Paystack signature.' });
  const { event, data } = req.body || {};
  if (event !== 'charge.success' || !data || data.status !== 'success') return res.sendStatus(200);
  const transactionId = Number(data.id);
  if (!Number.isSafeInteger(transactionId) || transactionId <= 0) return res.sendStatus(200);
  if (data.channel && data.channel !== 'dedicated_nuban') return res.sendStatus(200);

  const amountKobo = Number(data.amount);
  const reference = typeof data.reference === 'string' ? data.reference : null;
  const when = data.paid_at || data.transaction_date;
  const paidAt = when && !Number.isNaN(new Date(when).valueOf()) ? new Date(when) : new Date();
  const customer = typeof data.customer === 'object' ? data.customer : {};
  const customerCode = customer.customer_code || data.customer_code;
  const email = typeof customer.email === 'string' ? customer.email.toLowerCase() : '';
  const receiver = data.authorization?.receiver_account_number || data.authorization?.account_number || '';
  let user = customerCode ? await User.findOne({ paystackCustomerCode: customerCode }) : null;
  if (!user && receiver) user = await User.findOne({ paystackAccountNumber: String(receiver) });
  if (!user && email) user = await User.findOne({ email });

  let attempt = user ? await PaymentAttempt.findOne({ userId: user.id, status: { $in: ['pending', 'expired'] } }).sort({ createdAt: -1 }) : null;
  let outcome = 'unmatched';
  let receiptAttemptId = null;
  if (attempt) {
    receiptAttemptId = attempt.id;
    if (amountKobo !== attempt.amountKobo) {
      attempt.status = 'review'; attempt.failureReason = 'Transfer amount does not match the subscription price.';
      attempt.providerTransactionId = transactionId; attempt.providerReference = reference; await attempt.save();
      outcome = 'amount_mismatch';
    } else if (paidAt > attempt.expiresAt) {
      attempt.status = 'review'; attempt.failureReason = 'Transfer arrived after the payment window ended.';
      attempt.providerTransactionId = transactionId; attempt.providerReference = reference; await attempt.save();
      outcome = 'late';
    } else {
      if (attempt.status === 'expired') {
        attempt.status = 'pending';
        await attempt.save();
      }
      const paid = await applyPayment(attempt, user, paidAt, transactionId, reference);
      if (paid) { attempt = paid; outcome = 'matched'; }
    }
  }
  try {
    await PaymentReceipt.create({
      providerTransactionId: transactionId, userId: user?._id || null, attemptId: receiptAttemptId,
      amountKobo: Number.isFinite(amountKobo) ? amountKobo : 0, currency: data.currency || 'NGN',
      providerReference: reference, receivedAt: paidAt, outcome,
    });
  } catch (error) {
    if (error?.code !== 11000) console.error('Could not save Paystack receipt:', error.message);
  }
  if (outcome !== 'matched') console.warn('Paystack transfer requires reconciliation:', { transactionId, outcome, userId: user?.id || null });
  return res.sendStatus(200);
});

export default router;
