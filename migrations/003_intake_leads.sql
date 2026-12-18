-- 003: keyword intake, leads (location optional), lawyer matching fields, re-verification expiry.
ALTER TABLE lawyers
  ADD COLUMN IF NOT EXISTS cities TEXT[] DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS languages TEXT[] DEFAULT '{en}',
  ADD COLUMN IF NOT EXISTS online_ok BOOLEAN DEFAULT true;

CREATE TABLE IF NOT EXISTS category_keywords (
  id        BIGSERIAL PRIMARY KEY,
  category  TEXT NOT NULL CHECK (category IN ('criminal','money','family','property','consumer','cyber')),
  term      TEXT NOT NULL,
  weight    INT NOT NULL CHECK (weight BETWEEN 1 AND 3),
  lang      TEXT NOT NULL CHECK (lang IN ('en','hi','te')),
  UNIQUE (category, term)
);

-- Leads are captured before any location question. The story text is never stored.
CREATE TABLE IF NOT EXISTS leads (
  id                   UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  phone                TEXT NOT NULL CHECK (phone ~ '^[6-9][0-9]{9}$'),
  category             TEXT,
  city                 TEXT,
  language             TEXT,
  consent              BOOLEAN NOT NULL CHECK (consent),
  consent_text_version TEXT NOT NULL,
  source               TEXT,
  status               TEXT DEFAULT 'new' CHECK (status IN ('new','contacted','converted','closed')),
  created_at           TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lawyers_cities ON lawyers USING GIN(cities);

-- Max 3 leads per phone per hour.
CREATE OR REPLACE FUNCTION leads_rate_limit() RETURNS TRIGGER AS $$
BEGIN
  IF (SELECT COUNT(*) FROM leads WHERE phone = NEW.phone AND created_at > NOW() - INTERVAL '1 hour') >= 3 THEN
    RAISE EXCEPTION 'Too many requests for this number';
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_leads_rate ON leads;
CREATE TRIGGER trg_leads_rate BEFORE INSERT ON leads FOR EACH ROW EXECUTE FUNCTION leads_rate_limit();

-- Yearly re-verification. Schedule daily with pg_cron: SELECT cron.schedule('expire-lawyers','0 2 * * *','SELECT expire_lawyers()');
CREATE OR REPLACE FUNCTION expire_lawyers() RETURNS INT AS $$
  WITH u AS (UPDATE lawyers SET status = 'suspended' WHERE status = 'verified' AND re_verify_due < CURRENT_DATE RETURNING 1)
  SELECT COUNT(*)::INT FROM u;
$$ LANGUAGE sql;

-- Backend uses the service key. RLS on, no public policies, so the anon key cannot read these tables.
ALTER TABLE category_keywords ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;

-- Seeded from utils/classifier.js fallback lexicon. Admin-editable.
INSERT INTO category_keywords(category, term, weight, lang) VALUES
('criminal','arrest',3,'en'),
('criminal','police',2,'en'),
('criminal','fir',3,'en'),
('criminal','bail',3,'en'),
('criminal','jail',2,'en'),
('criminal','murder',3,'en'),
('criminal','theft',2,'en'),
('criminal','गिरफ्तार',3,'hi'),
('criminal','पुलिस',2,'hi'),
('criminal','जमानत',3,'hi'),
('criminal','एफआईआर',3,'hi'),
('criminal','అరెస్ట్',3,'te'),
('criminal','పోలీస్',2,'te'),
('criminal','బెయిల్',3,'te'),
('money','cheque',3,'en'),
('money','check bounce',3,'en'),
('money','loan',2,'en'),
('money','recovery',2,'en'),
('money','cheat',2,'en'),
('money','fraud',2,'en'),
('money','चेक बाउंस',3,'hi'),
('money','चेक',2,'hi'),
('money','कर्ज',2,'hi'),
('money','उधार',2,'hi'),
('money','చెక్',2,'te'),
('money','బౌన్స్',3,'te'),
('money','అప్పు',2,'te'),
('money','మోసం',2,'te'),
('family','divorce',3,'en'),
('family','dowry',3,'en'),
('family','husband',1,'en'),
('family','wife',1,'en'),
('family','custody',3,'en'),
('family','maintenance',2,'en'),
('family','harass',1,'en'),
('family','तलाक',3,'hi'),
('family','दहेज',3,'hi'),
('family','पति',1,'hi'),
('family','पत्नी',1,'hi'),
('family','విడాకులు',3,'te'),
('family','భర్త',1,'te'),
('family','వరకట్నం',3,'te'),
('property','land',2,'en'),
('property','property',2,'en'),
('property','tenant',2,'en'),
('property','landlord',2,'en'),
('property','eviction',3,'en'),
('property','जमीन',2,'hi'),
('property','किराएदार',2,'hi'),
('property','मकान',1,'hi'),
('property','భూమి',2,'te'),
('property','ఆస్తి',2,'te'),
('property','అద్దె',2,'te'),
('consumer','refund',3,'en'),
('consumer','defective',3,'en'),
('consumer','warranty',2,'en'),
('consumer','consumer',3,'en'),
('consumer','delivery',1,'en'),
('consumer','रिफंड',3,'hi'),
('consumer','రీఫండ్',3,'te'),
('consumer','వినియోగదారు',3,'te'),
('cyber','hacked',3,'en'),
('cyber','online fraud',3,'en'),
('cyber','otp',2,'en'),
('cyber','upi',2,'en'),
('cyber','phishing',3,'en'),
('cyber','blackmail',3,'en'),
('cyber','हैक',3,'hi'),
('cyber','ऑनलाइन ठगी',3,'hi'),
('cyber','హ్యాక్',3,'te'),
('cyber','సైబర్',3,'te')
ON CONFLICT (category, term) DO NOTHING;
