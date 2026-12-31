const { sendText, siteUrl } = require('../utils/email');
const express = require('express');
const rateLimit = require('express-rate-limit');
const supabase = require('../utils/supabase');
const { classify, loadLexicon, LABELS } = require('../utils/classifier');

const router = express.Router();
const leadLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, message: { error: 'Too many requests. Try again later.' } });
const PHONE = /^[6-9]\d{9}$/;

// Anonymous counts only: no story, phone or IP is stored.
router.post('/event', async (req, res) => {
  const name = (req.body || {}).name;
  if (!['check', 'callback'].includes(name)) return res.sendStatus(400);
  await supabase.from('events').insert({ name });
  res.sendStatus(204);
});

// Classify a story. Stateless: the story text is never stored or logged.
router.post('/classify', async (req, res) => {
  const story = req.body && req.body.story;
  if (typeof story !== 'string' || story.trim().length < 8) return res.status(400).json({ error: 'Describe your problem in a few words.' });
  res.json(classify(story, await loadLexicon(supabase)));
});

// Save a callback lead. Location is optional on purpose, so no lead is lost to a city field.
router.post('/leads', leadLimiter, async (req, res) => {
  const { phone, category, city, language, consent } = req.body || {};
  if (!PHONE.test(String(phone || ''))) return res.status(400).json({ error: 'Enter a valid 10-digit mobile number.' });
  if (consent !== true) return res.status(400).json({ error: 'Please agree to be contacted.' });
  if (category && !LABELS[category]) return res.status(400).json({ error: 'Unknown category.' });
  const { error } = await supabase.from('leads').insert({
    phone, category: category || null, city: city ? String(city).slice(0, 60) : null,
    language: ['en', 'hi', 'te'].includes(language) ? language : null, consent: true, consent_text_version: 'v1', source: 'intake'
  });
  if (error) return res.status(/Too many/.test(error.message) ? 429 : 500).json({ error: /Too many/.test(error.message) ? 'Too many requests for this number.' : 'Could not save. Try again.' });
  await sendText(process.env.ADMIN_EMAIL, 'New callback lead', `Category: ${LABELS[category] || 'not set'}. Open the admin panel: ${siteUrl()}`);
  res.status(201).json({ message: 'Saved. We will call you soon.' });
});

// Public matched lawyers. No bar number, email, phone, rating or price. Sorted by city match, never by reviews (Rule 36 caution).
router.get('/lawyers', async (req, res) => {
  const { category, city } = req.query;
  if (!LABELS[category]) return res.status(400).json({ error: 'Pick a category first.' });
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await supabase.from('lawyers')
    .select('id, name, state_bar, specialisation, experience_years, cities, languages, online_ok, re_verify_due')
    .eq('status', 'verified').ilike('specialisation', `%${LABELS[category].split(' ')[0]}%`).limit(50);
  if (error) return res.status(500).json({ error: 'Could not load lawyers.' });
  const c = city ? String(city).toLowerCase() : null;
  const rows = (data || []).filter(l => !l.re_verify_due || l.re_verify_due >= today)
    .map(l => ({ id: l.id, name: l.name, state_bar: l.state_bar, specialisation: l.specialisation, experience_years: l.experience_years,
      languages: l.languages, mode: c && (l.cities || []).some(x => x.toLowerCase() === c) ? 'nearby' : (l.online_ok ? 'online' : 'other') }))
    .filter(l => l.mode !== 'other')
    .sort((a, b) => (b.mode === 'nearby') - (a.mode === 'nearby') || a.name.localeCompare(b.name));
  res.json({ lawyers: rows, nearby_used: !!c });
});

module.exports = router;
