const express = require('express');
const crypto = require('crypto');
const razorpay = require('../utils/razorpay');
const supabase = require('../utils/supabase');
const { auth } = require('../middleware/auth');

const router = express.Router();

const PLAN_AMOUNTS = { basic: 299, standard: 599, premium: 999 };

function genReviewId() {
  return 'REV-' + Date.now().toString(36).toUpperCase();
}

// ── PUBLIC KEY (for frontend checkout) ─────────────────────────
router.get('/key', auth, (req, res) => {
  res.json({ key_id: process.env.RAZORPAY_KEY_ID || '' });
});

// ── CREATE ORDER ────────────────────────────────────────────────
router.post('/create-order', auth, async (req, res) => {
  try {
    const { petition_id, plan } = req.body;

    if (!petition_id || !plan) return res.status(400).json({ error: 'Petition ID and plan are required' });
    if (!PLAN_AMOUNTS[plan]) return res.status(400).json({ error: 'Invalid plan' });

    // Verify petition belongs to user
    const { data: petition, error: petErr } = await supabase
      .from('petitions').select('id').eq('id', petition_id).eq('user_id', req.user.id).single();
    if (petErr || !petition) return res.status(404).json({ error: 'Petition not found' });

    const amount = PLAN_AMOUNTS[plan] * 100; // paise

    const order = await razorpay.orders.create({
      amount,
      currency: 'INR',
      receipt: 'rcpt_' + petition_id.slice(0, 8) + '_' + Date.now(),
      notes: { petition_id, plan, user_id: req.user.id }
    });

    res.json({ order_id: order.id, amount: order.amount, currency: order.currency, key_id: process.env.RAZORPAY_KEY_ID || '' });
  } catch (err) {
    console.error('Create order error:', err);
    res.status(500).json({ error: 'Failed to create payment order' });
  }
});

// ── VERIFY PAYMENT & CREATE REVIEW REQUEST ──────────────────────
router.post('/verify', auth, async (req, res) => {
  try {
    const {
      razorpay_order_id, razorpay_payment_id, razorpay_signature,
      petition_id, plan, client_phone, client_email, client_notes
    } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing payment verification fields' });
    }
    if (!petition_id || !plan || !client_phone || !client_email) {
      return res.status(400).json({ error: 'Petition ID, plan, phone and email are required' });
    }
    if (!PLAN_AMOUNTS[plan]) return res.status(400).json({ error: 'Invalid plan' });

    // Verify signature
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
      .update(razorpay_order_id + '|' + razorpay_payment_id)
      .digest('hex');

    const sigBuf = Buffer.from(razorpay_signature || '', 'hex');
    const expBuf = Buffer.from(expectedSignature, 'hex');
    const signatureValid = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
    if (!signatureValid) {
      return res.status(400).json({ error: 'Payment verification failed. Signature mismatch.' });
    }

    // Verify petition belongs to user
    const { data: petition, error: petErr } = await supabase
      .from('petitions').select('id, case_label').eq('id', petition_id).eq('user_id', req.user.id).single();
    if (petErr || !petition) return res.status(404).json({ error: 'Petition not found' });

    // Prevent double-processing of the same payment
    const { data: existing } = await supabase
      .from('review_requests').select('id').eq('razorpay_payment_id', razorpay_payment_id).single();
    if (existing) return res.status(409).json({ error: 'This payment has already been processed' });

    const review_id = genReviewId();
    const { data: review, error } = await supabase.from('review_requests').insert({
      review_id,
      petition_id,
      user_id: req.user.id,
      plan,
      amount_paid: PLAN_AMOUNTS[plan],
      client_phone,
      client_email,
      client_notes,
      status: 'pending',
      payment_status: 'paid',
      razorpay_order_id,
      razorpay_payment_id
    }).select().single();

    if (error) throw error;

    // Update petition status
    await supabase.from('petitions').update({ status: 'review_requested' }).eq('id', petition_id);

    // Notify admin
    const { data: admin } = await supabase.from('users').select('id').eq('role', 'admin').single();
    if (admin) {
      await supabase.from('notifications').insert({
        user_id: admin.id,
        type: 'review_request',
        title: 'New review request',
        message: `${petition.case_label} — ${plan} plan (₹${PLAN_AMOUNTS[plan]}) paid, needs lawyer assignment.`,
        metadata: { review_id: review.id }
      });
    }

    res.status(201).json({ message: 'Payment verified. An advocate will be assigned within 24 hours.', review_id, id: review.id });
  } catch (err) {
    console.error('Verify payment error:', err);
    res.status(500).json({ error: 'Failed to verify payment' });
  }
});

// ── FIXED-PRICE PURCHASES. Prices live on the server only. ──
const PRODUCTS = {
  consultation: { label: '30-minute consultation', amount: 499, role: 'citizen', advocateMoney: true },
  notice: { label: 'Advocate-reviewed legal notice', amount: 999, role: 'citizen', advocateMoney: true },
  pro: { label: 'Advocate Pro, 30 days', amount: 999, role: 'lawyer' }
};
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest('hex');

// Marks an order paid exactly once, then grants Pro.
async function fulfil(orderId, paymentId) {
  const { data, error } = await supabase.from('purchases')
    .update({ status: 'paid', razorpay_payment_id: paymentId, paid_at: new Date().toISOString() })
    .eq('razorpay_order_id', orderId).eq('status', 'created').select();
  if (error) throw error;
  if (data[0] && data[0].product === 'pro') {
    const { data: l, error: e1 } = await supabase.from('lawyers').select('pro_until').eq('user_id', data[0].user_id).single();
    if (e1) throw e1;
    const from = Math.max(Date.now(), Date.parse(l.pro_until) || 0);
    const { error: e2 } = await supabase.from('lawyers').update({ pro_until: new Date(from + 30 * 864e5).toISOString() }).eq('user_id', data[0].user_id);
    if (e2) throw e2;
  }
}

router.post('/purchase', auth, async (req, res) => {
  try {
    const p = Object.hasOwn(PRODUCTS, req.body.product) && PRODUCTS[req.body.product];
    if (!p || p.role !== req.user.role) return res.status(400).json({ error: 'Not available for this account.' });
    if (p.advocateMoney && process.env.ADVOCATE_PAYMENTS !== 'true') return res.status(503).json({ error: 'This service is not open yet.' });
    const order = await razorpay.orders.create({ amount: p.amount * 100, currency: 'INR', receipt: 'p_' + Date.now() });
    const { error } = await supabase.from('purchases').insert({ user_id: req.user.id, product: req.body.product, amount: p.amount, razorpay_order_id: order.id });
    if (error) throw error;
    res.json({ order_id: order.id, amount: order.amount, label: p.label, key_id: process.env.RAZORPAY_KEY_ID });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not start payment.' }); }
});

router.post('/purchase/verify', auth, async (req, res) => {
  try {
    const { razorpay_order_id: o, razorpay_payment_id: pid, razorpay_signature: sig } = req.body;
    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret || !o || !pid || !same(String(sig), hmac(secret, o + '|' + pid))) return res.status(400).json({ error: 'Verification failed.' });
    await fulfil(o, pid);
    res.json({ message: 'Payment received.' });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not record payment.' }); }
});

// Backup if the browser closes. Needs the raw body (see server.js).
router.webhook = async (req, res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret || !Buffer.isBuffer(req.body) || !same(String(req.get('x-razorpay-signature')), hmac(secret, req.body))) return res.sendStatus(400);
    const ev = JSON.parse(req.body);
    if (ev.event === 'payment.captured') await fulfil(ev.payload.payment.entity.order_id, ev.payload.payment.entity.id);
    res.sendStatus(200);
  } catch (err) { console.error(err); res.sendStatus(500); }
};

module.exports = router;
