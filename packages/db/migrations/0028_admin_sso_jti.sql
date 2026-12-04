-- Single-use ledger for Cloud admin SSO tokens. The primary key makes a replayed
-- token fail on INSERT. Rows older than a day are pruned by the receiving route.
CREATE TABLE IF NOT EXISTS admin_sso_jti (
  jti TEXT PRIMARY KEY,
  seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_sso_jti_seen_at ON admin_sso_jti(seen_at);
