'use strict';

// Opt-in disposable LOCAL PostgreSQL only. Never load .env, db.js, server.js or DATABASE_URL.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { installPoolSafety } = require('../db-resilience');
const { createWrestlingPeoplePhotoStore, identity: personIdentity } = require('../wrestling-people-photo-store');
const { createWrestlingPeoplePhotoRefresh, withWrestlingPhotoRefreshGate } = require('../wrestling-people-photo-refresh');

function testConfig(env) {
  if (env.WRESTLING_PHOTO_TEST_MODE !== 'isolated-b3' || env.NODE_ENV === 'production') throw Error('ISOLATED_TEST_CONFIG_REQUIRED');
  const url = new URL(env.TEST_DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' || url.port !== '55433'
    || url.pathname !== '/vmpix_wrestling_b3_test' || decodeURIComponent(url.username) !== 'vmpix_wrestling_b3_test'
    || !url.password || url.search || url.hash) throw Error('ISOLATED_TEST_CONFIG_REJECTED');
  return { host: url.hostname, port: 55433, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    database: 'vmpix_wrestling_b3_test', ssl: false, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000 };
}

test('isolated PostgreSQL: B5.3a shared attribution, expired operations, restart and preservation', {
  skip: process.env.WRESTLING_PHOTO_TEST_MODE !== 'isolated-b3' ? 'Dedicated local test database is not configured.' : false
}, async () => {
  const config = testConfig(process.env);
  const schema = `wrestling_b3_test_${crypto.randomBytes(8).toString('hex')}`;
  const db = installPoolSafety(new Pool({ ...config, options: `-c search_path=${schema}` }), () => {});
  let created = false;
  try {
    const target = (await db.query(`SELECT current_database() AS db, current_user AS usr,
      host(inet_server_addr()) AS host, inet_server_port() AS port, r.rolsuper AS superuser,
      d.datdba = r.oid AS owner FROM pg_roles r JOIN pg_database d ON d.datname = current_database()
      WHERE r.rolname = current_user`)).rows[0];
    assert.deepEqual(target, { db: config.database, usr: config.user, host: '127.0.0.1', port: 55433, superuser: false, owner: true });
    await db.query(`CREATE SCHEMA ${schema}`); created = true;
    await db.query(`CREATE TABLE wrestling_people (id integer PRIMARY KEY, name text, aliases text[], teams text[]);
      CREATE TABLE wrestling_shows (id integer PRIMARY KEY, show_id integer, show_key text, promotion text, date text, show_date date, matches jsonb);
      INSERT INTO wrestling_people VALUES (61, 'Alec Price', ARRAY['The Prize City OG'], ARRAY['Bustah and the Brain']),
        (190, 'Jordan Oliver', ARRAY['Smiley', 'Bustah and the Brain'], '{}'),
        (150, 'Gabriel Skye', ARRAY['Smiley'], '{}'), (325, 'Tristen Thai', ARRAY['Tristen Thai'], '{}');
      INSERT INTO wrestling_shows VALUES (1, 1, 'fixture', 'fixture', '12/10/26', '2026-12-10', '[]');`);
    const ddl = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
    const start = ddl.indexOf('CREATE TABLE IF NOT EXISTS wrestling_photo_album_metadata');
    const end = ddl.indexOf('CREATE TABLE IF NOT EXISTS wrestling_venues', start);
    assert.ok(start > 0 && end > start);
    await db.query(ddl.slice(start, end));
    let now = Date.now();
    const store = connection => createWrestlingPeoplePhotoStore({ db: connection || db, clock: () => now });
    const person = await store().readSource(61), keys = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
    const photos = records => {
      const result = records.map(([image_key, caption]) => ({ image_key, caption }));
      Object.defineProperty(result, 'aggregation', { value: { status: 'complete', complete: true, pages: 1,
        missing_identity: 0, missing_caption: 0, image_records: result.length, verified_at: new Date(now).toISOString() } });
      return result;
    };
    await store().saveAlbum('A', photos([['i-K1', 'Alec Price'], ['Team', 'Bustah and the Brain']]));
    await store().saveAlbum('B', photos([['K1', 'Alec Price'], ['K2', 'The Prize City OG']]));
    const operation = { started_at: new Date(now - 86400001).toISOString(), expired: true,
      people: { 61: { source_signature: personIdentity(person) + ':' + person.relationship_fingerprint } },
      resolutions: { [keys[0]]: { albumId: 'A' }, [keys[1]]: { albumId: 'B' } },
      albums: { A: { image_records: 2 }, B: { image_records: 2 } } };
    await db.query('INSERT INTO wrestling_photo_refresh_operations (operation_id, status, data) VALUES ($1, $2, $3)',
      [crypto.randomUUID(), 'partial', operation]);
    const fingerprints = async () => (await db.query(`SELECT
      (SELECT md5(jsonb_agg(a ORDER BY album_id)::text) FROM wrestling_photo_album_metadata a) AS albums,
      (SELECT md5(jsonb_agg(o ORDER BY operation_id)::text) FROM wrestling_photo_refresh_operations o) AS operations`)).rows[0];
    const before = await fingerprints();
    now += 86400001;
    const publish = () => withWrestlingPhotoRefreshGate(db, gate => store(gate.db).publishStored(person, keys));
    const first = await publish();
    assert.equal(first.known_count, 2); assert.equal(first.status, 'partial');
    assert.equal(first.provider_requests, 0); assert.equal(first.known_coverage.unresolved_albums, 1);
    assert.equal(first.known_coverage.stale_album_count, 2);
    const rowBefore = (await db.query('SELECT * FROM wrestling_person_photo_counts WHERE person_id=61')).rows[0];
    assert.equal(rowBefore.verified, null);
    now++;
    assert.equal((await publish()).unchanged, true);
    assert.deepEqual((await db.query('SELECT * FROM wrestling_person_photo_counts WHERE person_id=61')).rows[0], rowBefore);
    assert.deepEqual(await fingerprints(), before);
    assert.equal((await store().read([person])).get(61).knownCount, 2);
    // Shared albums need no per-person resolution history. Team-only/ambiguous/composite
    // captions are excluded and duplicate ImageKeys count once across albums.
    await store().saveAlbum('C', photos([['J1', 'Jordan Oliver; Gabriel Skye'], ['G1', 'Gabriel Skye'],
      ['T1', ' Tristen  Thai '], ['Ambiguous', 'Smiley'], ['TeamOnly', 'Bustah and the Brain'],
      ['Composite', 'Jordan Oliver, Someone'], ['Substring', 'Jordan Oliver Jr.']]));
    await store().saveAlbum('D', photos([['i-J1', 'Jordan Oliver']]));
    const sharedBefore = await fingerprints();
    for (const [id, count] of [[190, 1], [150, 2], [325, 1]]) {
      const source = await store().readSource(id);
      const result = await withWrestlingPhotoRefreshGate(db, gate => store(gate.db).publishStored(source, []));
      assert.equal(result.status, 'partial'); assert.equal(result.known_count, count);
      assert.equal(result.provider_requests, 0); assert.equal(result.known_coverage.resolved_album_count, 0);
      assert.equal(result.known_coverage.scope, 'shared_stored_album_captions');
      assert.equal((await store().read([source])).get(id).knownCount, count);
      const known = (await db.query('SELECT last_attempt FROM wrestling_person_photo_counts WHERE person_id=$1', [id])).rows[0].last_attempt.known;
      assert.deepEqual(known.albums.map(album => album.album_id), id === 190 ? ['C', 'D'] : ['C']);
    }
    assert.deepEqual(await fingerprints(), sharedBefore);
    // Removing a person's resolution history no longer removes exact canonical matches.
    const jordan = await store().readSource(190);
    await db.query("UPDATE wrestling_people SET aliases = ARRAY['Smiley', 'Jordan Oliver'] WHERE id=150");
    assert.equal((await store().read([jordan])).get(190).knownCount, null);
    const collision = await withWrestlingPhotoRefreshGate(db, gate => store(gate.db).publishStored(jordan, []));
    assert.equal(collision.status, 'unavailable'); assert.equal(collision.known_count, null);
    await db.query("UPDATE wrestling_people SET aliases = ARRAY['Smiley'] WHERE id=150");
    // A complete zero is retained unchanged; an aged zero is not re-verified by stored publication.
    now++;
    await store().publish(person, store().newAttempt(), { person_id: 61, complete: true, status: 'complete',
      verified_count: 0, album_ids: ['Empty'] }, new Map([['Empty', photos([])]]));
    const verified = (await db.query('SELECT verified FROM wrestling_person_photo_counts WHERE person_id=61')).rows[0].verified;
    assert.equal((await publish()).verified_count, 0);
    now += 86400001;
    assert.equal((await publish()).known_count, 2);
    assert.deepEqual((await db.query('SELECT verified FROM wrestling_person_photo_counts WHERE person_id=61')).rows[0].verified, verified);
    assert.equal((await store().read([person])).get(61).status, 'stale');
    // A changed alias invalidates old evidence; an explicit shared publication can still
    // establish the remaining canonical-name subset, never a verified total.
    await db.query("UPDATE wrestling_people SET aliases = '{}' WHERE id=61");
    const changed = await store().readSource(61);
    const partial = await withWrestlingPhotoRefreshGate(db, gate => store(gate.db).publishStored(changed, keys));
    assert.equal(partial.known_count, 1); assert.equal(partial.status, 'partial');
    assert.equal((await store().read([changed])).get(61).knownCount, 1);
    assert.deepEqual((await db.query('SELECT verified FROM wrestling_person_photo_counts WHERE person_id=61')).rows[0].verified, verified);
    assert.equal(db.totalCount, db.idleCount); assert.equal(db.waitingCount, 0);
  } finally {
    if (created) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
});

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

test('isolated PostgreSQL: B4 checkpoint recovery, shared reuse, fencing, invalidation and bounded refresh', {
  skip: process.env.WRESTLING_PHOTO_TEST_MODE !== 'isolated-b3' ? 'Dedicated local test database is not configured.' : false
}, async t => {
  const config = testConfig(process.env);
  const schema = `wrestling_b3_test_${crypto.randomBytes(8).toString('hex')}`;
  const db = installPoolSafety(new Pool({ ...config, options: `-c search_path=${schema}` }), () => {});
  let created = false;
  try {
    const target = (await db.query(`SELECT current_database() AS db, current_user AS usr,
      host(inet_server_addr()) AS host, inet_server_port() AS port, r.rolsuper AS superuser,
      d.datdba = r.oid AS owner FROM pg_roles r JOIN pg_database d ON d.datname = current_database()
      WHERE r.rolname = current_user`)).rows[0];
    assert.deepEqual(target, { db: config.database, usr: config.user, host: '127.0.0.1', port: 55433, superuser: false, owner: true });
    await db.query(`CREATE SCHEMA ${schema}`); created = true;
    await db.query(`CREATE TABLE wrestling_people (id integer PRIMARY KEY, name text, aliases text[], teams text[]);
      CREATE TABLE wrestling_shows (id integer PRIMARY KEY, show_id integer, show_key text, promotion text, date text, show_date date, matches jsonb);
      INSERT INTO wrestling_people VALUES (61, 'Alec Price', ARRAY['The Prize City OG'], ARRAY['Team']),
        (62, 'Aaron Rourke', '{}', '{}'), (63, 'Zero Person', '{}', '{}');
      INSERT INTO wrestling_shows VALUES (1, 1, 'fixture', 'fixture', '12/10/26', '2026-12-10', '[]');`);
    const ddl = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
    const start = ddl.indexOf('CREATE TABLE IF NOT EXISTS wrestling_photo_album_metadata');
    const end = ddl.indexOf('CREATE TABLE IF NOT EXISTS wrestling_venues', start);
    assert.ok(start > 0 && end > start);
    await db.query(ddl.slice(start, end)); await db.query(ddl.slice(start, end));
    let now = Date.now(), interrupt = false, incomplete = false, capped = false, block;
    let controller = new AbortController();
    const calls = {}, resolutions = {};
    const records = { A: [['i-K1', 'Alec Price'], ['K2', 'The Prize City OG'], ['Team', 'Team'], ['K3', 'Aaron Rourke']],
      B: [['K1', 'Alec Price']], Empty: [] };
    const normalize = value => value.trim().replace(/\s+/g, ' ').toLowerCase();
    const store = () => createWrestlingPeoplePhotoStore({ db, clock: () => now });
    const service = () => createWrestlingPeoplePhotoRefresh({ db, clock: () => now,
      selectPeople: async (connection, options) => ({ people: (await connection.query('SELECT * FROM wrestling_people ORDER BY id')).rows
        .filter(person => !options.person_ids.length || options.person_ids.includes(person.id)) }),
      prepare: async (person, hooks) => {
        if (block) await block;
        const ids = person.id === 63 ? ['Empty'] : person.id === 62 ? ['A'] : ['A', 'B'];
        const albums = new Map();
        for (const id of ids) {
          const resolved = await hooks.resolve(id, async () => { resolutions[id] = (resolutions[id] || 0) + 1; return { albumId: id }; }, 1);
          assert.equal(resolved.albumId, id);
          let photos = await hooks.readAlbum(id);
          if (!photos) {
            calls[id] = (calls[id] || 0) + 1;
            hooks.budget.provider_requests++; hooks.budget.page_requests++;
            photos = records[id].map(([image_key, caption]) => ({ image_key, caption }));
            Object.defineProperty(photos, 'aggregation', { value: { status: 'complete', complete: true, pages: 1,
              image_records: photos.length, missing_identity: 0, missing_caption: 0, verified_at: new Date(now).toISOString() } });
            if (!incomplete) await hooks.albumComplete(id, photos);
          }
          albums.set(id, photos);
          if (interrupt) { interrupt = false; controller.abort(); hooks.assertOwned(); }
          if (capped) { capped = false; return { result: { person_id: person.id, status: 'partial', complete: false, album_ids: ids }, albums, limited: true }; }
        }
        const names = new Set([person.name, ...person.aliases].map(normalize));
        const keys = new Set([...albums.values()].flatMap(photos => photos.filter(p => p.caption.split(';').map(normalize).some(s => names.has(s)))
          .map(p => p.image_key.replace(/^i-/, ''))));
        return { albums: incomplete ? new Map() : albums,
          result: { person_id: person.id, status: incomplete ? 'partial' : 'complete', complete: !incomplete,
            verified_count: keys.size, album_ids: ids } };
      }
    });
    let operation;
    await t.test('read-only planning, idempotent start, active-operation exclusion and repeated schema', async () => {
      const planned = await service().plan({ person_ids: [61, 62, 63] });
      assert.equal(planned.people.length, 3); assert.equal(planned.databaseMutated, false);
      for (const table of ['wrestling_photo_refresh_operations', 'wrestling_person_photo_counts', 'wrestling_photo_album_metadata']) {
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0);
      }
      const input = { confirm: true, person_ids: [61, 62, 63], operation_id: crypto.randomUUID() };
      operation = await service().start(input);
      assert.equal((await service().start(input)).operation_id, operation.operation_id);
      await assert.rejects(service().start({ confirm: true, person_ids: [61] }), { code: 'operation_active' });
      await assert.rejects(service().step(operation.operation_id, { confirm: true, batch_size: 6 }), { code: 'invalid_batch' });
    });
    await t.test('interruption retains completed album, restart resumes without rescanning', async () => {
      interrupt = true;
      const interrupted = await service().step(operation.operation_id, { confirm: true }, { signal: controller.signal });
      assert.equal(interrupted.status, 'interrupted');
      assert.equal((await service().status(operation.operation_id)).progress.albums_checkpointed, 1);
      assert.equal(calls.A, 1);
      controller = new AbortController(); now += 1000;
      const resumed = await service().step(operation.operation_id, { confirm: true });
      assert.equal(resumed.status, 'paused'); assert.equal(resumed.people[0].verified_count, 2);
      assert.equal(calls.A, 1); assert.equal(calls.B, 1); assert.equal(resolutions.A, 1);
    });
    await t.test('shared album reuse, individual-only counts and confirmed empty album', async () => {
      now += 1000;
      const done = await service().step(operation.operation_id, { confirm: true, batch_size: 2 });
      assert.equal(done.status, 'complete'); assert.equal(calls.A, 1); assert.equal(calls.Empty, 1);
      assert.deepEqual(done.people.map(p => p.verified_count), [2, 1, 0]);
      const current = await store().read((await db.query('SELECT * FROM wrestling_people ORDER BY id')).rows);
      assert.equal(current.get(61).count, 2); assert.equal(current.get(63).status, 'complete'); assert.equal(current.get(63).count, 0);
      assert.equal(done.progress.album_pages_checkpointed, 3);
    });
    await t.test('two coordinators cannot issue simultaneous provider work', async () => {
      now += 1000;
      operation = await service().start({ confirm: true, person_ids: [61] });
      let release; block = new Promise(resolve => { release = resolve; });
      const pending = service().step(operation.operation_id, { confirm: true });
      // Wait for durable running marker, not a timing guess.
      for (let i = 0; i < 50; i++) {
        if ((await service().status(operation.operation_id)).status === 'running') break;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      try { await assert.rejects(service().step(operation.operation_id, { confirm: true }), { code: 'refresh_active' }); }
      finally { block = null; release(); }
      assert.equal((await pending).status, 'complete');
    });
    await t.test('explicit album caption refresh invalidates other owners and preserves good totals on failure', async () => {
      now += 1000; records.A[0][1] = 'Aaron Rourke'; records.B[0][1] = '';
      operation = await service().start({ confirm: true, person_ids: [61], force_refresh: true });
      incomplete = true;
      const partial = await service().step(operation.operation_id, { confirm: true });
      assert.equal(partial.status, 'partial'); assert.equal(partial.people[0].verified_count, null);
      assert.equal(partial.people[0].last_known_good_count, 2);
      assert.equal((await store().read([await store().readSource(61)])).get(61).status, 'stale');
      incomplete = false; now += 1000;
      assert.equal((await service().step(operation.operation_id, { confirm: true, retry_failed: true })).people[0].verified_count, 1);
      assert.equal((await store().read([await store().readSource(62)])).get(62).status, 'stale');
    });
    await t.test('name/alias and relationship invalidation; completed checkpoint revisited on paused resume', async () => {
      now += 1000;
      operation = await service().start({ confirm: true, person_ids: [61, 62] });
      await service().step(operation.operation_id, { confirm: true });
      await db.query("UPDATE wrestling_people SET aliases = '{}' WHERE id = 61");
      await db.query("UPDATE wrestling_shows SET matches = '[{\"match_url\":\"new\"}]' WHERE id = 1");
      assert.equal((await store().read([await store().readSource(61)])).get(61).status, 'stale');
      now += 1000;
      const updated = await service().step(operation.operation_id, { confirm: true, batch_size: 2 });
      assert.equal(updated.status, 'complete'); assert.equal(updated.people[0].verified_count, 0);
      assert.equal(updated.people[1].verified_count, 2);
    });
    await t.test('request-limited step checkpoints evidence then resumes; persisted evidence has finite horizon', async () => {
      now += 1000;
      operation = await service().start({ confirm: true, person_ids: [61], force_refresh: true });
      capped = true;
      const limited = await service().step(operation.operation_id, { confirm: true });
      assert.equal(limited.status, 'paused'); assert.equal(limited.people[0].verified_count, null);
      const previousCalls = calls.A;
      now += 601000;
      assert.equal((await service().step(operation.operation_id, { confirm: true })).status, 'complete');
      assert.equal(calls.A, previousCalls);
      operation = await service().start({ confirm: true, person_ids: [61] });
      now += 86400001;
      assert.equal((await service().step(operation.operation_id, { confirm: true })).status, 'failed');
    });
    await t.test('B5.2e legacy checkpoints survive cursor persistence, interruption and explicit recovery', async () => {
      now += 1000;
      let mode = 'seed', examined = [], abort = new AbortController();
      const reliable = () => createWrestlingPeoplePhotoRefresh({ db, clock: () => now,
        selectPeople: async connection => ({ people: (await connection.query('SELECT * FROM wrestling_people WHERE id = 61')).rows }),
        prepare: async (person, hooks) => {
          const albums = new Map();
          for (let i = 0; i < 50; i++) {
            const id = `Saved${i}`;
            await hooks.resolve(id, async () => ({ albumId: id }), 1);
            let photos = await hooks.readAlbum(id);
            if (mode === 'seed') {
              photos = Array.from({ length: i === 49 ? 113 : 100 }, (_, n) => ({ image_key: `K${i}n${n}`, caption: 'Alec Price' }));
              Object.defineProperty(photos, 'aggregation', { value: { status: 'complete', complete: true, pages: 1,
                image_records: photos.length, missing_identity: 0, missing_caption: 0, verified_at: new Date(now).toISOString() } });
              await hooks.albumComplete(id, photos);
            } else assert.ok(photos?.aggregation.complete, 'existing album must be reused');
            albums.set(id, photos);
          }
          if (mode !== 'seed') await hooks.resolve('cursor', async progress => {
            await progress.initialize('fixture-candidates-v1');
            const index = progress.state.next_index;
            examined.push(index);
            await progress.record(index, { path: `Wrestling/Fixture/${index}/Match-1`,
              response_code: mode === 'provider-error' ? 503 : 404,
              outcome: mode === 'provider-error' ? 'provider_error' : 'candidate_not_found' }, mode !== 'provider-error');
            if (mode === 'interrupt') { abort.abort(); hooks.assertOwned(); }
            if (mode === 'provider-error') hooks.budget.stop_reason = 'provider_error_circuit_open';
            return { source: 'candidates_exhausted' };
          }, 1);
          return { albums, limited: mode === 'seed', stop_reason: hooks.budget.stop_reason || '',
            result: { person_id: person.id, complete: false, status: 'partial', album_ids: [...albums.keys(), 'Unresolved'] } };
        }
      });
      const op = await reliable().start({ confirm: true, person_ids: [61] });
      const seeded = await reliable().step(op.operation_id, { confirm: true });
      assert.equal(seeded.status, 'paused'); assert.equal(seeded.progress.albums_checkpointed, 50);
      assert.equal(seeded.progress.image_records_checkpointed, 5013);
      const fingerprint = async () => (await db.query("SELECT md5(jsonb_agg(a ORDER BY album_id)::text) AS value FROM wrestling_photo_album_metadata a WHERE album_id LIKE 'Saved%' ")).rows[0].value;
      const before = await fingerprint();
      mode = 'interrupt';
      const interrupted = await reliable().step(op.operation_id, { confirm: true }, { signal: abort.signal });
      assert.equal(interrupted.status, 'interrupted');
      assert.equal((await db.query("SELECT data->'resolution_progress'->'cursor'->>'next_index' AS n FROM wrestling_photo_refresh_operations WHERE operation_id=$1", [op.operation_id])).rows[0].n, '1');
      abort = new AbortController(); mode = 'provider-error';
      const failed = await reliable().step(op.operation_id, { confirm: true });
      assert.equal(failed.status, 'partial'); assert.equal(failed.people[0].verified_count, null);
      assert.equal(failed.resolution_diagnostics.stop_reason, 'provider_error_circuit_open');
      assert.deepEqual(examined, [0, 1]);
      const notRetried = await reliable().step(op.operation_id, { confirm: true });
      assert.equal(notRetried.resolution_diagnostics.stop_reason, 'provider_error_circuit_open');
      assert.equal(notRetried.progress.steps, failed.progress.steps);
      assert.deepEqual(examined, [0, 1], 'ordinary continuation must not retry a failed person');
      mode = 'recovery';
      const resumed = await reliable().step(op.operation_id, { confirm: true, retry_failed: true });
      assert.deepEqual(examined, [0, 1, 1], 'intentional retry resumes failed candidate, not prior 404');
      assert.equal(resumed.progress.albums_checkpointed, 50); assert.equal(resumed.progress.image_records_checkpointed, 5013);
      assert.equal(resumed.status, 'partial'); assert.equal(resumed.people[0].verified_count, null);
      assert.equal(resumed.resolution_diagnostics.candidate_attempts, 2);
      assert.equal(await fingerprint(), before);
      await db.query("UPDATE wrestling_people SET aliases = ARRAY['Changed alias'] WHERE id = 61");
      await reliable().step(op.operation_id, { confirm: true, retry_failed: true });
      assert.deepEqual(examined, [0, 1, 1, 0], 'source fingerprint change invalidates the candidate cursor');
      assert.equal(await fingerprint(), before);
      await reliable().cancel(op.operation_id, { confirm: true });
    });
    await t.test('aborted transaction releases/discards ownership and leaves no checked-out connection', async () => {
      const abort = new AbortController();
      await assert.rejects(withWrestlingPhotoRefreshGate(db, async gate => {
        await gate.db.query('BEGIN');
        await gate.db.query("UPDATE wrestling_people SET name = 'must rollback' WHERE id = 61");
        abort.abort(); gate.assertOwned();
      }, { signal: abort.signal }), { code: 'refresh_interrupted' });
      assert.equal((await db.query('SELECT name FROM wrestling_people WHERE id = 61')).rows[0].name, 'Alec Price');
      assert.equal(await withWrestlingPhotoRefreshGate(db, async () => 'released'), 'released');
      assert.equal(db.totalCount, db.idleCount); assert.equal(db.waitingCount, 0);
    });
  } finally {
    if (created) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
});

test('isolated PostgreSQL: B5.2n additive DDL, partial counts, real JSONB, restart and stale preservation', {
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
    const shared = [{ image_key: 'A', caption: 'Alec Price' }, { image_key: 'Alias', caption: 'The Prize City OG' }];
    Object.defineProperty(shared, 'aggregation', { value: { ...photos.aggregation } });
    await store.publish(person, store.newAttempt(), { ...result, complete: false, status: 'partial',
      verified_count: null, album_ids: ['A', 'B'], missing_archive_metadata: 50, unresolved_albums: 50 },
    new Map([['A', photos], ['B', shared]]));
    const partial = (await makeStore().read([person])).get(61);
    assert.equal(partial.knownCount, 2); assert.equal(partial.verifiedCount, null);
    assert.equal(partial.source, 'postgres_partial'); assert.equal(partial.complete, false);
    assert.equal(partial.knownCoverage.missing_archive_metadata, 50);
    now++;
    await makeStore().recordFailure(61, store.newAttempt());
    assert.equal((await makeStore().read([person])).get(61).knownCount, 2);
    assert.equal((await db.query('SELECT verified FROM wrestling_person_photo_counts WHERE person_id = 61')).rows[0].verified, null);
    now++;
    await store.publish(person, store.newAttempt(), result, new Map([['A', photos]]));
    const restarted = makeStore();
    assert.equal((await restarted.read([person])).get(61).count, 1);
    assert.equal((await restarted.read([person])).get(61).status, 'complete');
    assert.equal((await restarted.readAlbum('A'))[0].image_key, 'A');
    now += 1000;
    await restarted.recordFailure(61, restarted.newAttempt());
    const stale = (await restarted.read([person])).get(61);
    assert.equal(stale.count, 1); assert.equal(stale.status, 'stale');
    assert.equal(stale.knownCount, 1);
    assert.ok(stale.verifiedAt);
    now += 1000;
    const empty = [];
    Object.defineProperty(empty, 'aggregation', { value: { ...photos.aggregation, image_records: 0, verified_at: new Date(now).toISOString() } });
    await restarted.publish(person, restarted.newAttempt(), { ...result, verified_count: 0 }, new Map([['A', empty]]));
    assert.equal((await restarted.read([person])).get(61).count, 0);
    assert.equal((await restarted.read([person])).get(61).status, 'complete');
    now++;
    await restarted.publish(person, restarted.newAttempt(), { ...result, status: 'partial', complete: false, verified_count: null }, new Map([['A', empty]]));
    const unknownZero = (await makeStore().read([person])).get(61);
    assert.equal(unknownZero.knownCount, 0); assert.equal(unknownZero.complete, false);
    assert.equal(unknownZero.verifiedCount, 0); // Preserved prior complete zero, not a new verification.
    await db.query("UPDATE wrestling_shows SET matches = '[{\"match_url\":\"changed\"}]' WHERE id = 1");
    assert.equal((await restarted.read([person])).get(61).status, 'stale');
    assert.equal((await restarted.read([person])).get(61).knownCount, null);
    now++;
    const currentPerson = await restarted.readSource(61);
    const refreshed = photos.map(photo => ({ ...photo }));
    Object.defineProperty(refreshed, 'aggregation', { value: { ...photos.aggregation, verified_at: new Date(now).toISOString() } });
    await restarted.publish(currentPerson, restarted.newAttempt(), result, new Map([['A', refreshed]]));
    assert.equal((await makeStore().read([currentPerson])).get(61).status, 'complete');
  } finally {
    // Only the random schema created by this test in the identity-checked disposable database.
    if (created) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
});
