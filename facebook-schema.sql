-- SP3 provisioning only. Apply explicitly to the V3 PostgreSQL database before
-- enabling Facebook OAuth; application startup never executes this file.
-- Existing admin_sessions must already exist. No V2/plaintext credential import.
BEGIN;

CREATE TABLE IF NOT EXISTS facebook_connections (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  encrypted_credential TEXT,
  configuration_id TEXT,
  credential_version UUID,
  page_id TEXT,
  page_name TEXT,
  expires_at TIMESTAMPTZ,
  validated_at TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code IN
    ('AUTH_STATE', 'AUTH_DENIED', 'AUTH_SESSION', 'AUTH_CONFIG', 'AUTH_EXCHANGE', 'AUTH_PERMISSION',
     'AUTH_TARGET', 'AUTH_TOKEN', 'AUTH_PROVIDER', 'AUTH_STORAGE', 'AUTH_CONFLICT')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK ((encrypted_credential IS NULL AND configuration_id IS NULL AND credential_version IS NULL
      AND page_id IS NULL AND page_name IS NULL AND validated_at IS NULL AND expires_at IS NULL)
    OR (encrypted_credential IS NOT NULL AND configuration_id IS NOT NULL AND credential_version IS NOT NULL
      AND page_id IS NOT NULL AND page_name IS NOT NULL AND validated_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS facebook_oauth_attempts (
  attempt_id UUID PRIMARY KEY,
  request_digest TEXT UNIQUE CHECK (request_digest IS NULL OR request_digest ~ '^[0-9a-f]{64}$'),
  state_digest TEXT UNIQUE CHECK (state_digest IS NULL OR state_digest ~ '^[0-9a-f]{64}$'),
  browser_nonce_digest TEXT CHECK (browser_nonce_digest IS NULL OR browser_nonce_digest ~ '^[0-9a-f]{64}$'),
  configuration_id TEXT NOT NULL CHECK (configuration_id ~ '^[0-9a-f]{64}$'),
  admin_session_id UUID NOT NULL REFERENCES admin_sessions(session_id) ON DELETE CASCADE,
  baseline_credential_version UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  launched_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '6 minutes')
);
CREATE INDEX IF NOT EXISTS facebook_oauth_attempts_expiry_idx ON facebook_oauth_attempts (expires_at);

COMMIT;
