CREATE TABLE IF NOT EXISTS purchases (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  product TEXT NOT NULL CHECK (product IN ('consultation','notice','pro')),
  amount INT NOT NULL,
  razorpay_order_id TEXT UNIQUE NOT NULL,
  razorpay_payment_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created','paid','refunded')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  paid_at TIMESTAMPTZ
);
ALTER TABLE purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE lawyers ADD COLUMN IF NOT EXISTS pro_until TIMESTAMPTZ;
