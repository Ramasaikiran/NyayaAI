const express = require('express');
const supabase = require('../utils/supabase');
const { auth } = require('../middleware/auth');

const router = express.Router();

// Generate case ID
function genCaseId() {
  return 'NYA-' + Date.now().toString(36).toUpperCase();
}

// ── GENERATE PETITION (AI) ────────────────────────────────────
router.post('/generate', auth, async (req, res) => {
  try {
    const {
      case_type, case_label, complainant, opponent,
      court, facts, relief, amount, incident_date, docs_available
    } = req.body;

    if (!facts || !relief) return res.status(400).json({ error: 'Case facts and relief are required' });
    if (!complainant?.name || !complainant?.address || !complainant?.phone) {
      return res.status(400).json({ error: 'Complainant name, address and phone are required' });
    }
    if (!opponent?.name) {
      return res.status(400).json({ error: 'Opposite party name is required' });
    }
    if (facts.length > 8000 || relief.length > 2000) {
      return res.status(400).json({ error: 'Facts or relief text is too long' });
    }

    // Call Anthropic API
    // Keep names, phones and addresses out of the AI request; restore them afterwards.
    // Free-text facts are sent as typed.
    const pii = {
      '[[C_NAME]]': complainant.name, '[[C_FATHER]]': complainant.father || '[father]',
      '[[C_ADDRESS]]': complainant.address, '[[C_PHONE]]': complainant.phone, '[[C_EMAIL]]': complainant.email || '',
      '[[O_NAME]]': opponent.name, '[[O_ADDRESS]]': opponent.address || '[address]'
    };
    const restore = s => Object.entries(pii).reduce((t, [k, v]) => t.split(k).join(String(v)), String(s));

    const prompt = `You are a senior Indian legal drafter. Return ONLY a JSON object — no markdown, no backticks — with these exact keys:
"draft": string, "suggestions": array of 5 strings, "strength": number 1-10,
"strengthItems": array of 4 {text,type} where type is "good"/"warn"/"bad",
"sections": array of 2-4 {section,confidence} where confidence is "high"/"verify"/"consult"

CASE: ${case_label}
COMPLAINANT: [[C_NAME]], S/O [[C_FATHER]], Age ${complainant.age||'[age]'}, ${complainant.occupation||'[occupation]'}, [[C_ADDRESS]], Ph: [[C_PHONE]] [[C_EMAIL]]
OPPOSITE PARTY: [[O_NAME]] (${opponent.role||'party'}), [[O_ADDRESS]]
COURT: ${court}
AMOUNT: ${amount||'not specified'}
INCIDENT DATE: ${incident_date||'not specified'}
FACTS: ${facts}
RELIEF: ${relief}
DOCUMENTS AVAILABLE: ${(docs_available||[]).join(', ')||'none'}

DRAFT RULES: Complete formal petition, Indian court format, numbered paragraphs, correct BNS/BNSS 2023. For missing facts write [TO BE FILLED BY COMPLAINANT: what is needed] — NEVER invent specifics. End with prayer clause, verification with note: "NOTE: A false statement in this verification is punishable by law." Copy [[...]] placeholders exactly.
SUGGESTIONS: 5 items: legal strength/weakness, missing document, filing tip, rejection risk, strategic tip. 1-2 sentences each.`;

    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6',
        max_tokens: 4000,
        messages: [{ role: 'user', content: prompt }]
      })
    });

    if (!aiRes.ok) {
      console.error('AI request failed:', aiRes.status);
      return res.status(502).json({ error: 'Drafting is unavailable. Nothing was saved. Try again.' });
    }
    let parsed;
    try {
      const aiData = await aiRes.json();
      const raw = aiData.content.map(b => b.text || '').join('').replace(/```json|```/g, '').trim();
      parsed = JSON.parse(raw);
      if (typeof parsed.draft !== 'string' || !parsed.draft.trim()) throw new Error('empty draft');
      parsed.draft = restore(parsed.draft);
    } catch (e) {
      console.error('Bad AI response:', e.message);
      return res.status(502).json({ error: 'Could not draft this. Nothing was saved. Try again.' });
    }

    // Save petition to DB
    const case_id = genCaseId();
    const { data: petition, error } = await supabase.from('petitions').insert({
      case_id,
      user_id: req.user.id,
      case_type,
      case_label,
      complainant,
      opponent,
      court,
      facts,
      relief,
      amount,
      incident_date: incident_date || null,
      docs_available: docs_available || [],
      draft_text: parsed.draft,
      strength_score: parsed.strength,
      suggestions: { items: parsed.suggestions, strengthItems: parsed.strengthItems, sections: parsed.sections },
      status: 'draft'
    }).select().single();

    if (error) throw error;

    res.json({ petition_id: petition.id, case_id, ...parsed });
  } catch (err) {
    console.error('Generate error:', err);
    res.status(500).json({ error: 'Failed to generate petition' });
  }
});

// ── GET ALL PETITIONS FOR USER ────────────────────────────────
router.get('/', auth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('petitions')
      .select('id, case_id, case_label, case_type, opponent, court, status, strength_score, created_at')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json({ petitions: data });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch petitions' });
  }
});

// ── GET SINGLE PETITION ───────────────────────────────────────
router.get('/:id', auth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('petitions')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .single();

    if (error || !data) return res.status(404).json({ error: 'Petition not found' });
    res.json({ petition: data });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch petition' });
  }
});

// ── DELETE PETITION ───────────────────────────────────────────
router.delete('/:id', auth, async (req, res) => {
  try {
    const { error } = await supabase.from('petitions').delete().eq('id', req.params.id).eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ message: 'Petition deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete petition' });
  }
});

module.exports = router;
