const express = require('express');
const crypto = require('crypto');
const razorpay = require('../utils/razorpay');
const supabase = require('../utils/supabase');
const { auth } = require('../middleware/auth');

const router = express.Router();



// ── PUBLIC KEY (for frontend checkout) ─────────────────────────
router.get('/key', auth, (req, res) => {
  res.json({ key_id: process.env.RAZORPAY_KEY_ID || '' });
});

// ── FIXED-PRICE PURCHASES. Prices live on the server only. ──
const PRODUCTS = {
  consultation: { label: '30-minute consultation', amount: 499, role: 'citizen', advocateMoney: true },
  notice: { label: 'Advocate-reviewed legal notice', amount: 999, role: 'citizen', advocateMoney: true },
  pro: { label: 'Advocate Pro, 30 days', amount: 999, role: 'lawyer', needs: 'PRO_PAYMENTS' }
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
// If granting fails, reopen the order so the webhook retry can finish it.
async function fulfilSafely(orderId, paymentId) {
  try { await fulfil(orderId, paymentId); }
  catch (err) {
    await supabase.from('purchases').update({ status: 'created' }).eq('razorpay_order_id', orderId).eq('razorpay_payment_id', paymentId);
    throw err;
  }
}

router.post('/purchase', auth, async (req, res) => {
  try {
    const p = Object.hasOwn(PRODUCTS, req.body.product) && PRODUCTS[req.body.product];
    if (!p || p.role !== req.user.role) return res.status(400).json({ error: 'Not available for this account.' });
    if ((p.advocateMoney && process.env.ADVOCATE_PAYMENTS !== 'true') || (p.needs && process.env[p.needs] !== 'true')) return res.status(503).json({ error: 'This service is not open yet.' });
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
    await fulfilSafely(o, pid);
    res.json({ message: 'Payment received.' });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not record payment.' }); }
});

// Backup if the browser closes. Needs the raw body (see server.js).
router.webhook = async (req, res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret || !Buffer.isBuffer(req.body) || !same(String(req.get('x-razorpay-signature')), hmac(secret, req.body))) return res.sendStatus(400);
    const ev = JSON.parse(req.body);
    if (ev.event === 'payment.captured') await fulfilSafely(ev.payload.payment.entity.order_id, ev.payload.payment.entity.id);
    res.sendStatus(200);
  } catch (err) { console.error(err); res.sendStatus(500); }
};

module.exports = router;
