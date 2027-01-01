// Deterministic keyword classifier. No AI, so it cannot hallucinate.
// The lexicon below is the fallback. Admin-editable rows in category_keywords override it (cached 5 min).
const LABELS = { criminal: 'Criminal', money: 'Money and cheques', family: 'Family', property: 'Property', consumer: 'Consumer', cyber: 'Cyber crime' };
const LEX = {
  criminal: [['arrest',3],['police',2],['fir',3],['bail',3],['jail',2],['murder',3],['theft',2],['गिरफ्तार',3],['पुलिस',2],['जमानत',3],['एफआईआर',3],['అరెస్ట్',3],['పోలీస్',2],['బెయిల్',3]],
  money: [['cheque',3],['check bounce',3],['loan',2],['recovery',2],['cheat',2],['fraud',2],['चेक बाउंस',3],['चेक',2],['कर्ज',2],['उधार',2],['చెక్',2],['బౌన్స్',3],['అప్పు',2],['మోసం',2]],
  family: [['divorce',3],['dowry',3],['husband',1],['wife',1],['custody',3],['maintenance',2],['harass',1],['तलाक',3],['दहेज',3],['पति',1],['पत्नी',1],['విడాకులు',3],['భర్త',1],['వరకట్నం',3]],
  property: [['land',2],['property',2],['tenant',2],['landlord',2],['eviction',3],['जमीन',2],['किराएदार',2],['मकान',1],['భూమి',2],['ఆస్తి',2],['అద్దె',2]],
  consumer: [['refund',3],['defective',3],['warranty',2],['consumer',3],['delivery',1],['रिफंड',3],['రీఫండ్',3],['వినియోగదారు',3]],
  cyber: [['hacked',3],['online fraud',3],['otp',2],['upi',2],['phishing',3],['blackmail',3],['हैक',3],['ऑनलाइन ठगी',3],['హ్యాక్',3],['సైబర్',3]]
};
const URGENT = ['arrest','fir','bail','beaten','threat','गिरफ्तार','जमानत','धमकी','అరెస్ట్','బెయిల్','బెదిరింపు'];
const MAX_LEN = 2000;
let cache = { at: 0, lex: LEX };

async function loadLexicon(supabase) {
  if (Date.now() - cache.at < 5 * 60 * 1000) return cache.lex;
  try {
    const { data, error } = await supabase.from('category_keywords').select('category, term, weight');
    if (error || !data || !data.length) throw error || new Error('empty');
    const lex = {};
    for (const r of data) (lex[r.category] = lex[r.category] || []).push([r.term.toLowerCase(), r.weight]);
    cache = { at: Date.now(), lex };
  } catch (e) { cache = { at: Date.now(), lex: LEX }; }
  return cache.lex;
}

// English terms match whole words ("fir" must not match "first"). Other scripts match as substrings.
function has(text, term) {
  if (!/^[a-z ]+$/.test(term)) return text.includes(term);
  return new RegExp(`(?<![a-z])${term}(?:s|d|ed|en|ing|ened|ment)?(?![a-z])`).test(text);
}

function classify(story, lex = LEX) {
  const t = String(story || '').normalize('NFC').toLowerCase().slice(0, MAX_LEN);
  const scores = Object.entries(lex)
    .map(([k, w]) => [k, w.reduce((a, [term, wt]) => a + (has(t, term) ? wt : 0), 0)])
    .filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]);
  const [a, b] = scores;
  const confident = !!a && a[1] >= 3 && (!b || a[1] >= b[1] * 1.5);
  return {
    category: confident ? a[0] : null,
    confident,
    options: (scores.length ? scores.slice(0, 3).map(x => x[0]) : Object.keys(LABELS)).map(k => ({ key: k, label: LABELS[k] || k })),
    urgent: URGENT.some(u => has(t, u))
  };
}
module.exports = { classify, loadLexicon, LABELS, LEX };
