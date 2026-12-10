'use strict';

// Opt-in disposable LOCAL PostgreSQL only. Never load .env, db.js, server.js or DATABASE_URL.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { installPoolSafety } = require('../db-resilience');
const { createWrestlingPeoplePhotoStore } = require('../wrestling-people-photo-store');

function testConfig(env) {
  if (env.WRESTLING_PHOTO_TEST_MODE !== 'isolated-b3' || env.NODE_ENV === 'production') throw Error('ISOLATED_TEST_CONFIG_REQUIRED');
  const url = new URL(env.TEST_DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' || url.port !== '55433'
    || url.pathname !== '/vmpix_wrestling_b3_test' || decodeURIComponent(url.username) !== 'vmpix_wrestling_b3_test'
    || !url.password || url.search || url.hash) throw Error('ISOLATED_TEST_CONFIG_REJECTED');
  return { host: url.hostname, port: 55433, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    database: 'vmpix_wrestling_b3_test', ssl: false, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000 };
}

test('PostgreSQL guard rejects production/remote/implicit configuration before connecting', () => {
  const env = { WRESTLING_PHOTO_TEST_MODE: 'isolated-b3', TEST_DATABASE_URL: 'postgres://vmpix_wrestling_b3_test:synthetic@127.0.0.1:55433/vmpix_wrestling_b3_test' };
  assert.equal(testConfig(env).database, 'vmpix_wrestling_b3_test');
  for (const change of [{ TEST_DATABASE_URL: undefined }, { WRESTLING_PHOTO_TEST_MODE: undefined }, { NODE_ENV: 'production' },
    ...['production.invalid', 'localhost'].map(host => ({ TEST_DATABASE_URL: env.TEST_DATABASE_URL.replace('127.0.0.1', host) })),
    { TEST_DATABASE_URL: env.TEST_DATABASE_URL.replace('55433', '5432') },
    { TEST_DATABASE_URL: env.TEST_DATABASE_URL.replace('/vmpix_wrestling_b3_test', '/postgres') }]) {
    assert.throws(() => testConfig({ ...env, ...change }));
  }
});

test('isolated PostgreSQL: additive DDL, real JSONB, transactions, restart and stale preservation', {
  skip: process.env.WRESTLING_PHOTO_TEST_MODE !== 'isolated-b3' ? 'Dedicated local test database is not configured.' : false
}, async () => {
  const config = testConfig(process.env);
  const schema = `wrestling_b3_test_${crypto.randomBytes(8).toString('hex')}`;
  assert.match(schema, /^wrestling_b3_test_[a-f0-9]{16}$/);
  const db = installPoolSafety(new Pool({ ...config, options: `-c search_path=${schema}` }), () => {});
  let created = false;
  try {
    const identity = (await db.query(`SELECT current_database() AS db, current_user AS usr,
      host(inet_server_addr()) AS host, inet_server_port() AS port, r.rolsuper AS superuser,
      d.datdba = r.oid AS owner FROM pg_roles r JOIN pg_database d ON d.datname = current_database()
      WHERE r.rolname = current_user`)).rows[0];
    assert.deepEqual(identity, { db: config.database, usr: config.user, host: '127.0.0.1', port: 55433, superuser: false, owner: true });
    await db.query(`CREATE SCHEMA ${schema}`); created = true;
    await db.query(`CREATE TABLE wrestling_people (id integer PRIMARY KEY, name text, aliases text[], teams text[]);
      CREATE TABLE wrestling_shows (id integer PRIMARY KEY, show_id integer, show_key text, promotion text, date text, show_date date, matches jsonb);
      INSERT INTO wrestling_people VALUES (61, 'Alec Price', ARRAY['The Prize City OG'], ARRAY['Bustah and the Brain']);
      INSERT INTO wrestling_shows VALUES (1, 1, 'fixture', 'fixture', '12/10/26', '2026-12-10', '[]');`);
    const source = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
    const start = source.indexOf('CREATE TABLE IF NOT EXISTS wrestling_photo_album_metadata');
    const end = source.indexOf('CREATE TABLE IF NOT EXISTS wrestling_venues', start);
    assert.ok(start > 0 && end > start);
    await db.query(source.slice(start, end));
    await db.query(source.slice(start, end)); // Additive DDL is idempotent.
    let now = Date.now();
    const makeStore = () => createWrestlingPeoplePhotoStore({ db, clock: () => now });
    const store = makeStore(), person = await store.readSource(61);
    const photos = [{ image_key: 'i-A', caption: 'Alec Price' }, { image_key: 'Team', caption: 'Bustah and the Brain' }];
    Object.defineProperty(photos, 'aggregation', { value: { status: 'complete', complete: true, pages: 1,
      missing_identity: 0, missing_caption: 0, image_records: 2, verified_at: new Date(now).toISOString() } });
    const result = { person_id: 61, status: 'complete', complete: true, verified_count: 1, album_ids: ['A'] };
    await store.publish(person, store.newAttempt(), result, new Map([['A', photos]]));
    const restarted = makeStore();
    assert.equal((await restarted.read([person])).get(61).count, 1);
    assert.equal((await restarted.read([person])).get(61).status, 'complete');
    assert.equal((await restarted.readAlbum('A'))[0].image_key, 'A');
    now += 1000;
    await restarted.recordFailure(61, restarted.newAttempt());
    const stale = (await restarted.read([person])).get(61);
    assert.equal(stale.count, 1); assert.equal(stale.status, 'stale');
    assert.ok(stale.verifiedAt);
    now += 1000;
    const empty = [];
    Object.defineProperty(empty, 'aggregation', { value: { ...photos.aggregation, image_records: 0, verified_at: new Date(now).toISOString() } });
    await restarted.publish(person, restarted.newAttempt(), { ...result, verified_count: 0 }, new Map([['A', empty]]));
    assert.equal((await restarted.read([person])).get(61).count, 0);
    assert.equal((await restarted.read([person])).get(61).status, 'complete');
    await db.query("UPDATE wrestling_shows SET matches = '[{\"match_url\":\"changed\"}]' WHERE id = 1");
    assert.equal((await restarted.read([person])).get(61).status, 'stale');
  } finally {
    // Only the random schema created by this test in the identity-checked disposable database.
    if (created) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
});
