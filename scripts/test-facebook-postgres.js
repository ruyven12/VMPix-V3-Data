'use strict';

// Opt-in LOCAL fixtures only; never load .env, db.js, server.js or production configuration.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { installPoolSafety } = require('../db-resilience');
const { createFacebookStore } = require('../facebook-store');
const { sealCredential, unsealCredential } = require('../facebook-auth');

function localConfig() {
  if (process.env.FACEBOOK_TEST_MODE !== 'isolated-sp3' || process.env.NODE_ENV === 'production') {
    throw Error('ISOLATED_TEST_CONFIG_REQUIRED');
  }
  const url = new URL(process.env.TEST_DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1'
    || url.port !== '55433' || url.pathname !== '/vmpix_wrestling_b3_test'
    || decodeURIComponent(url.username) !== 'vmpix_wrestling_b3_test' || !url.password || url.search || url.hash) {
    throw Error('ISOLATED_TEST_CONFIG_REJECTED');
  }
  return { host: url.hostname, port: 55433, database: 'vmpix_wrestling_b3_test',
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), ssl: false,
    max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000 };
}

test('isolated PostgreSQL: Facebook persistence and OAuth transitions', {
  skip: process.env.FACEBOOK_TEST_MODE !== 'isolated-sp3' ? 'Dedicated local database is not configured.' : false
}, async t => {
  const config = localConfig();
  const schema = `facebook_sp3_test_${crypto.randomBytes(8).toString('hex')}`;
  const db = installPoolSafety(new Pool({ ...config, options: `-c search_path=${schema}` }), () => {});
  const digest = () => crypto.randomBytes(32).toString('hex');
  const encryption = { key: crypto.randomBytes(32), configurationId: digest() };
  const store = createFacebookStore({ db });
  const ddl = fs.readFileSync(path.join(__dirname, '..', 'facebook-schema.sql'), 'utf8');
  let created = false;
  try {
    const target = (await db.query(`SELECT current_database() AS db, current_user AS usr,
      host(inet_server_addr()) AS host, inet_server_port() AS port, r.rolsuper AS superuser,
      d.datdba = r.oid AS owner FROM pg_roles r JOIN pg_database d ON d.datname = current_database()
      WHERE r.rolname = current_user`)).rows[0];
    assert.deepEqual(target, { db: config.database, usr: config.user, host: '127.0.0.1', port: 55433, superuser: false, owner: true });
    await db.query(`CREATE SCHEMA ${schema}`); created = true;
    const base = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
    const start = base.indexOf('CREATE TABLE IF NOT EXISTS admin_sessions (');
    const end = base.indexOf('WHERE revoked_at IS NULL;', start);
    assert.ok(start >= 0 && end > start);
    await db.query(base.slice(start, end + 'WHERE revoked_at IS NULL;'.length));
    await db.query(ddl);
    await db.query(ddl);
    const newSession = async () => {
      const id = crypto.randomUUID();
      await db.query(`INSERT INTO admin_sessions (session_id, token_digest, expires_at)
        VALUES ($1, $2, clock_timestamp() + INTERVAL '1 hour')`, [id, crypto.randomBytes(32)]);
      return id;
    };
    const sessionId = await newSession();
    const originalSession = (await db.query('SELECT * FROM admin_sessions WHERE session_id=$1', [sessionId])).rows[0];
    const attempt = async (owner = sessionId) => {
      const a = { id: crypto.randomUUID(), requestDigest: digest(), stateDigest: digest(), nonceDigest: digest(),
        configurationId: encryption.configurationId, sessionId: owner };
      assert.ok(await store.createAttempt(a));
      return a;
    };
    const consumed = async owner => {
      const a = await attempt(owner);
      assert.ok(await store.launchAttempt(a));
      assert.ok(await store.consumeAttempt(a));
      return a;
    };
    const token = { pageToken: 'synthetic-local-fixture-token', pageId: '12345' };
    const credential = a => ({ attemptId: a.id, configurationId: encryption.configurationId,
      encryptedCredential: sealCredential(token, encryption), pageId: token.pageId, pageName: 'Fixture Page',
      expiresAt: new Date(Date.now() + 3600000), validatedAt: new Date(), credentialVersion: crypto.randomUUID() });

    await t.test('single-use launch/state, nonce/config binding and concurrent consumption', async () => {
      const a = await attempt();
      assert.equal(await store.launchAttempt({ ...a, configurationId: digest() }), null);
      assert.ok(await store.launchAttempt(a));
      assert.equal(await store.launchAttempt(a), null);
      assert.equal(await store.consumeAttempt({ ...a, nonceDigest: digest() }), null);
      assert.equal(await store.consumeAttempt({ ...a, configurationId: digest() }), null);
      const results = await Promise.all([store.consumeAttempt(a), store.consumeAttempt(a)]);
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(await store.consumeAttempt(a), null);
      const row = (await db.query('SELECT * FROM facebook_oauth_attempts WHERE attempt_id=$1', [a.id])).rows[0];
      assert.equal(row.admin_session_id, sessionId);
      for (const key of ['request_digest', 'state_digest', 'browser_nonce_digest']) assert.equal(row[key], null);
    });

    await t.test('encrypted storage, new-store readback and non-destructive schema reapplication', async () => {
      const a = await consumed();
      assert.equal(await store.saveCredential(credential(a)), true);
      const before = (await db.query('SELECT * FROM facebook_connections')).rows;
      assert.ok(!JSON.stringify(before).includes(token.pageToken));
      assert.deepEqual(unsealCredential(before[0].encrypted_credential, encryption), token);
      assert.throws(() => unsealCredential(before[0].encrypted_credential, { ...encryption, key: crypto.randomBytes(32) }), { code: 'AUTH_TOKEN' });
      const attempts = (await db.query('SELECT * FROM facebook_oauth_attempts ORDER BY attempt_id')).rows;
      await db.query(ddl);
      assert.deepEqual((await db.query('SELECT * FROM facebook_connections')).rows, before);
      assert.deepEqual((await db.query('SELECT * FROM facebook_oauth_attempts ORDER BY attempt_id')).rows, attempts);
      const restored = await createFacebookStore({ db }).readStatus();
      assert.deepEqual(unsealCredential(restored.credential.encrypted_credential, encryption), token);
    });

    await t.test('expired attempts and revoked/expired/idle initiating sessions fail closed', async () => {
      const expired = await attempt();
      await db.query(`UPDATE facebook_oauth_attempts SET created_at=clock_timestamp()-INTERVAL '6 minutes',
        expires_at=clock_timestamp()-INTERVAL '1 minute' WHERE attempt_id=$1`, [expired.id]);
      assert.equal(await store.launchAttempt(expired), null);
      const launched = await attempt();
      await store.launchAttempt(launched);
      await db.query(`UPDATE facebook_oauth_attempts SET created_at=clock_timestamp()-INTERVAL '6 minutes',
        expires_at=clock_timestamp()-INTERVAL '1 minute' WHERE attempt_id=$1`, [launched.id]);
      assert.equal(await store.consumeAttempt(launched), null);
      for (const change of [
        'revoked_at=clock_timestamp()',
        "created_at=clock_timestamp()-INTERVAL '2 hours', last_activity_at=clock_timestamp()-INTERVAL '2 hours', expires_at=clock_timestamp()-INTERVAL '1 hour'",
        "created_at=clock_timestamp()-INTERVAL '2 hours', last_activity_at=clock_timestamp()-INTERVAL '2 hours'"
      ]) {
        const owner = await newSession();
        const a = await consumed(owner);
        await db.query(`UPDATE admin_sessions SET ${change} WHERE session_id=$1`, [owner]);
        assert.equal(await store.saveCredential(credential(a)), false);
        assert.equal(await store.createAttempt({ ...a, id: crypto.randomUUID(), requestDigest: digest() }), null);
      }
      assert.deepEqual((await db.query('SELECT * FROM admin_sessions WHERE session_id=$1', [sessionId])).rows[0], originalSession);
    });

    await t.test('failed reconnect and stale concurrent reconnect preserve the valid connection', async () => {
      const before = (await store.readStatus()).credential;
      const failed = await consumed();
      await store.recordError({ attemptId: failed.id, code: 'AUTH_PROVIDER' });
      const after = await store.readStatus();
      assert.equal(after.last_error, 'AUTH_PROVIDER');
      assert.deepEqual({ ...after.credential, last_error_code: before.last_error_code }, before);
      const first = await consumed(), second = await consumed();
      assert.equal(await store.saveCredential(credential(first)), true);
      const winner = await store.readStatus();
      assert.equal(await store.saveCredential(credential(second)), false);
      await store.recordError({ attemptId: second.id, code: 'AUTH_CONFLICT' });
      assert.deepEqual(await store.readStatus(), winner);
    });
  } finally {
    if (created) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
});
