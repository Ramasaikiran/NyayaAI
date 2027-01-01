-- Only the server (service key) may read these. No public policies.
ALTER TABLE ratings ENABLE ROW LEVEL SECURITY;
ALTER TABLE complaints ENABLE ROW LEVEL SECURITY;
-- Logins are now lowercase. Rows that would collide are left for manual review.
UPDATE users u SET email = lower(email) WHERE email <> lower(email)
  AND (SELECT count(*) FROM users x WHERE lower(x.email) = lower(u.email)) = 1;
