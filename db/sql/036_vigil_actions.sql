-- Vigil acting on GrayPortal (Vigil ADR-0019 and ADR-0031, SOURCE-PROTOCOL 6c and 6d).
-- One row per act request that got past the signature: the idempotency record (a repeat
-- of a key gets the first answer back and changes nothing), the per-key hourly limit's
-- count, and the audit of what Vigil did and who approved it.
--
-- The owner's switch is vigil_source_settings.actions_on, off by default. While it is off
-- GrayPortal publishes no action at all. Turn it on or off with
--   node scripts/vigil-actions.mjs on|off
-- Apply by hand, once:  node scripts/apply-sql.mjs db/sql/036_vigil_actions.sql

CREATE TABLE IF NOT EXISTS vigil_act_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id text NOT NULL CHECK (length(key_id) <= 64),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  action text NOT NULL CHECK (length(action) <= 60),
  status text NOT NULL CHECK (status IN ('done', 'already_done', 'refused', 'failed')),
  result text CHECK (length(result) <= 500),
  approval jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS vigil_act_log_recent ON vigil_act_log (key_id, created_at DESC);

-- One row, ever
CREATE TABLE IF NOT EXISTS vigil_source_settings (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  actions_on boolean NOT NULL DEFAULT false,
  changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO vigil_source_settings (only_row) VALUES (true) ON CONFLICT DO NOTHING;

ALTER TABLE vigil_act_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE vigil_source_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY vigil_act_log_admin_only ON vigil_act_log FOR ALL USING (current_setting('app.role', true) = 'admin');
CREATE POLICY vigil_source_settings_admin_only ON vigil_source_settings FOR ALL USING (current_setting('app.role', true) = 'admin');

-- The log is never changed or deleted by the app
GRANT SELECT, INSERT ON vigil_act_log TO grayportal_app;
GRANT SELECT, UPDATE ON vigil_source_settings TO grayportal_app;
