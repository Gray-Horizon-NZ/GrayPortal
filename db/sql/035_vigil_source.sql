-- Vigil source protocol v1, GrayPortal's side (Vigil: products/vigil/SOURCE-PROTOCOL.md).
-- Vigil calls GET /api/vigil/v1/watches and POST /api/vigil/v1/readings, signed
-- with one key. GrayPortal is one business, so there is one live key at a time:
-- making a new one revokes the old one at once.
--
-- The secret is stored encrypted (pgp_sym_encrypt with VIGIL_SOURCE_ENCRYPTION_KEY,
-- the same pattern as xero_connections), because every request has to be
-- checked against it. Admin only: requests are checked before any caller exists,
-- through withAdminScope, as mcp_api_keys is.
-- Apply by hand, once:  node scripts/apply-sql.mjs db/sql/035_vigil_source.sql

CREATE TABLE IF NOT EXISTS vigil_source_keys (
  key_id uuid PRIMARY KEY,
  encrypted_secret bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
-- At most one live key
CREATE UNIQUE INDEX IF NOT EXISTS vigil_source_keys_one_live ON vigil_source_keys ((true)) WHERE revoked_at IS NULL;

-- Nonces seen in the last 11 minutes (protocol section 3, step 4)
CREATE TABLE IF NOT EXISTS vigil_nonces (
  key_id text NOT NULL CHECK (length(key_id) <= 64),
  nonce text NOT NULL CHECK (nonce ~ '^[A-Za-z0-9_-]{16,64}$'),
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key_id, nonce)
);
CREATE INDEX IF NOT EXISTS vigil_nonces_seen ON vigil_nonces (seen_at);

ALTER TABLE vigil_source_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE vigil_nonces ENABLE ROW LEVEL SECURITY;

CREATE POLICY vigil_source_keys_admin_only ON vigil_source_keys FOR ALL
  USING (current_setting('app.role', true) = 'admin');
CREATE POLICY vigil_nonces_admin_only ON vigil_nonces FOR ALL
  USING (current_setting('app.role', true) = 'admin');

GRANT SELECT, INSERT, UPDATE ON vigil_source_keys TO grayportal_app;
-- Old nonces are deleted as new ones arrive, so this table needs DELETE
GRANT SELECT, INSERT, DELETE ON vigil_nonces TO grayportal_app;
