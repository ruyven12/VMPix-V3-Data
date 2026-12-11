'use strict';

const { createV3AdminSessionManager } = require('./v3-admin-session');

// Derive the existing Admin expiry policy without changing shared authentication.
// Each state transition is a single atomic PostgreSQL statement. No raw launch
// ticket, browser nonce, OAuth state, authorization code or user token is stored.
function createFacebookStore({ db } = {}) {
  const policy = createV3AdminSessionManager({ db }).policy;
  const liveSession = alias => `${alias}.revoked_at IS NULL
    AND ${alias}.expires_at > clock_timestamp()
    AND ${alias}.created_at <= clock_timestamp()
    AND ${alias}.created_at > clock_timestamp() - ($1::bigint * INTERVAL '1 millisecond')
    AND ${alias}.last_activity_at <= clock_timestamp()
    AND ${alias}.last_activity_at > clock_timestamp() - ($2::bigint * INTERVAL '1 millisecond')`;
  const query = (text, values = []) => db.query({ text, values, query_timeout: 5000 });
  const authenticated = (text, values) => query(text, [policy.absoluteLifetimeMs, policy.idleTimeoutMs, ...values]);
  const single = result => {
    if (!result || !Array.isArray(result.rows) || result.rows.length > 1) throw new Error('Facebook storage unavailable.');
    return result.rows[0] || null;
  };

  async function createAttempt({ id, requestDigest, configurationId, sessionId }) {
    return single(await authenticated(`
      WITH obsolete AS (
        DELETE FROM facebook_oauth_attempts WHERE expires_at <= clock_timestamp()
      )
      INSERT INTO facebook_oauth_attempts
        (attempt_id, request_digest, configuration_id, admin_session_id, baseline_credential_version, expires_at)
      SELECT $3::uuid, $4, $5, s.session_id,
        (SELECT credential_version FROM facebook_connections WHERE id = 1),
        clock_timestamp() + INTERVAL '5 minutes'
      FROM admin_sessions s
      WHERE s.session_id = $6::uuid AND ${liveSession('s')}
      RETURNING attempt_id AS id, expires_at`, [id, requestDigest, configurationId, sessionId]));
  }

  async function launchAttempt({ requestDigest, stateDigest, nonceDigest, configurationId }) {
    return single(await authenticated(`
      UPDATE facebook_oauth_attempts a
      SET request_digest = NULL, state_digest = $4, browser_nonce_digest = $5, launched_at = clock_timestamp()
      FROM admin_sessions s
      WHERE a.request_digest = $3 AND a.configuration_id = $6 AND a.launched_at IS NULL
        AND a.consumed_at IS NULL AND a.expires_at > clock_timestamp()
        AND a.admin_session_id = s.session_id AND ${liveSession('s')}
      RETURNING a.attempt_id AS id, a.expires_at`, [requestDigest, stateDigest, nonceDigest, configurationId]));
  }

  async function consumeAttempt({ stateDigest, nonceDigest, configurationId }) {
    return single(await authenticated(`
      UPDATE facebook_oauth_attempts a
      SET consumed_at = clock_timestamp(), state_digest = NULL, browser_nonce_digest = NULL
      FROM admin_sessions s
      WHERE a.state_digest = $3 AND a.browser_nonce_digest = $4 AND a.configuration_id = $5
        AND a.launched_at IS NOT NULL AND a.consumed_at IS NULL AND a.expires_at > clock_timestamp()
        AND a.admin_session_id = s.session_id AND ${liveSession('s')}
      RETURNING a.attempt_id AS id`, [stateDigest, nonceDigest, configurationId]));
  }

  async function saveCredential({ attemptId, configurationId, encryptedCredential, pageId, pageName,
    expiresAt, validatedAt, credentialVersion }) {
    const row = single(await authenticated(`
      WITH eligible AS (
        SELECT a.attempt_id, a.baseline_credential_version
        FROM facebook_oauth_attempts a JOIN admin_sessions s ON s.session_id = a.admin_session_id
        WHERE a.attempt_id = $3::uuid AND a.configuration_id = $4
          AND a.consumed_at IS NOT NULL AND a.completed_at IS NULL AND a.expires_at > clock_timestamp()
          AND ${liveSession('s')}
        FOR UPDATE OF a FOR SHARE OF s
      ), saved AS (
        INSERT INTO facebook_connections (id, encrypted_credential, configuration_id, credential_version,
          page_id, page_name, expires_at, validated_at, last_error_code, updated_at)
        SELECT 1, $5, $4, $6::uuid, $7, $8, $9::timestamptz, $10::timestamptz, NULL, clock_timestamp()
        FROM eligible
        ON CONFLICT (id) DO UPDATE SET encrypted_credential = EXCLUDED.encrypted_credential,
          configuration_id = EXCLUDED.configuration_id, credential_version = EXCLUDED.credential_version,
          page_id = EXCLUDED.page_id, page_name = EXCLUDED.page_name, expires_at = EXCLUDED.expires_at,
          validated_at = EXCLUDED.validated_at, last_error_code = NULL, updated_at = clock_timestamp()
        WHERE facebook_connections.credential_version IS NOT DISTINCT FROM
          (SELECT baseline_credential_version FROM eligible)
        RETURNING id
      ), completed AS (
        UPDATE facebook_oauth_attempts SET completed_at = clock_timestamp()
        WHERE attempt_id = $3::uuid AND EXISTS (SELECT 1 FROM saved) RETURNING attempt_id
      ) SELECT EXISTS (SELECT 1 FROM completed) AS saved`,
    [attemptId, configurationId, encryptedCredential, credentialVersion, pageId, pageName, expiresAt, validatedAt]));
    return row?.saved === true;
  }

  async function recordError({ attemptId, code }) {
    await query(`WITH eligible AS (
        UPDATE facebook_oauth_attempts SET completed_at = clock_timestamp()
        WHERE attempt_id = $1::uuid AND consumed_at IS NOT NULL AND completed_at IS NULL
        RETURNING baseline_credential_version
      )
      INSERT INTO facebook_connections (id, last_error_code)
      SELECT 1, $2 FROM eligible
      ON CONFLICT (id) DO UPDATE SET last_error_code = EXCLUDED.last_error_code, updated_at = clock_timestamp()
      WHERE facebook_connections.credential_version IS NOT DISTINCT FROM
        (SELECT baseline_credential_version FROM eligible)`, [attemptId, code]);
  }

  async function readStatus() {
    const row = single(await query(`SELECT encrypted_credential, configuration_id, credential_version,
      page_id, page_name, expires_at, validated_at, last_error_code FROM facebook_connections WHERE id = 1`));
    return { credential: row?.encrypted_credential ? row : null, last_error: row?.last_error_code || null };
  }

  async function markValidated({ credentialVersion, configurationId, expiresAt, validatedAt, pageName }) {
    const row = single(await query(`UPDATE facebook_connections SET expires_at = $3::timestamptz,
      validated_at = $4::timestamptz, page_name = $5, updated_at = clock_timestamp()
      WHERE id = 1 AND credential_version = $1::uuid AND configuration_id = $2 RETURNING id`,
    [credentialVersion, configurationId, expiresAt, validatedAt, pageName]));
    return row?.id === 1;
  }

  return { createAttempt, launchAttempt, consumeAttempt, saveCredential, recordError, readStatus, markValidated };
}

module.exports = { createFacebookStore };
