'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createWrestlingPeoplePhotoStore, identity, SOURCE_SQL, LOAD_SQL, ATTEMPT_SQL, ALBUM_SQL,
  STORED_RESOLUTIONS_SQL, ATTRIBUTION_ROSTER_SQL, SHARED_ALBUM_IDS_SQL } = require('../wrestling-people-photo-store');
const NOW = Date.parse('2026-12-10T12:00:00Z');
const person = { id: 61, name: 'Alec Price', aliases: ['The Prize City OG'], teams: ['Bustah and the Brain'], relationship_fingerprint: 'source-a' };
const clone = value => JSON.parse(JSON.stringify(value));
function photos(records = []) {
  const rows = records.map(([image_key, caption]) => ({ image_key, caption }));
  Object.defineProperty(rows, 'aggregation', { value: { status: 'complete', complete: true, pages: 1,
    image_records: rows.length, missing_identity: 0, missing_caption: 0, verified_at: new Date(NOW).toISOString() } });
  return rows;
}
const complete = (count, ids = ['A']) => ({ person_id: 61, status: 'complete', complete: true, verified_count: count, album_ids: ids });

// SQL boundary fixture: transaction rollback, restart, read-back and competing attempts, no network.
function fixture() {
  const f = { now: NOW, source: clone(person), otherPeople: [], calls: [], active: 0, fail: null,
    resolutions: [], signature: identity(person) + ':' + person.relationship_fingerprint,
    data: { people: {}, albums: {} } };
  const roster = () => [f.source, ...f.otherPeople].filter(Boolean).sort((a, b) => a.id - b.id);
  const attributionFingerprint = () => crypto.createHash('md5').update(JSON.stringify(roster()
    .map(row => [row.id, row.name, row.aliases, row.teams]))).digest('hex');
  async function query(sql, values = [], tx) {
    f.calls.push(sql);
    if (f.fail === sql) throw Error('synthetic database failure');
    const data = tx?.data || f.data;
    if (sql === STORED_RESOLUTIONS_SQL) return { rows: values[1] === f.signature
      ? clone(f.resolutions.filter(row => values[2].includes(row.key))) : [] };
    if (sql === ATTRIBUTION_ROSTER_SQL) return { rows: roster().map(row => ({ ...clone(row),
      attribution_fingerprint: attributionFingerprint() })) };
    if (sql === SHARED_ALBUM_IDS_SQL) return { rows: Object.keys(data.albums).sort().slice(0, 1001).map(album_id => ({ album_id })) };
    if (sql === SOURCE_SQL) return { rows: f.source && f.source.id === values[0] ? [clone(f.source)] : [] };
    if (sql === LOAD_SQL) return { rows: values[0].flatMap(id => data.people[id] ? [{ ...clone(data.people[id]), current_person: clone(f.source),
      current_relationship_fingerprint: f.source.relationship_fingerprint,
      current_attribution_fingerprint: attributionFingerprint(),
      current_albums: Object.values(data.albums).map(a => ({ album_id: a.album_id, fingerprint: a.fingerprint, verified_at: a.verified_at })) }] : []) };
    if (sql === ATTEMPT_SQL) {
      const [id, verifiedJson, attemptJson, started] = values;
      const old = data.people[id], last = JSON.parse(attemptJson);
      if (old && (Date.parse(old.attempt_started_at) > Date.parse(started)
        || old.last_attempt.id === last.id && old.last_attempt.status === 'complete' && last.status !== 'complete')) return { rows: [] };
      const row = { person_id: id, verified: verifiedJson ? JSON.parse(verifiedJson) : old?.verified || null,
        last_attempt: { ...last, ...(!Object.hasOwn(last, 'known') && old?.last_attempt?.known ? { known: old.last_attempt.known } : {}) }, attempt_started_at: started };
      data.people[id] = row;
      return { rows: [clone(row)] };
    }
    if (sql === ALBUM_SQL) {
      const [id, json, fingerprint, verified_at] = values;
      if (!data.albums[id] || Date.parse(data.albums[id].verified_at) <= Date.parse(verified_at)) {
        data.albums[id] = { album_id: id, metadata: JSON.parse(json), fingerprint, verified_at };
      }
      return { rows: [] };
    }
    if (sql.startsWith('SELECT * FROM wrestling_person_photo_counts')) return { rows: data.people[values[0]] ? [clone(data.people[values[0]])] : [] };
    if (sql.startsWith('SELECT * FROM wrestling_photo_album_metadata')) return { rows: data.albums[values[0]] ? [clone(data.albums[values[0]])] : [] };
    if (sql.startsWith('SELECT album_id, fingerprint')) return { rows: values[0].flatMap(id => data.albums[id] ? [clone(data.albums[id])] : []) };
    if (sql === 'BEGIN') { tx.data = clone(f.data); return { rows: [] }; }
    if (sql === 'COMMIT') {
      f.data = tx.data;
      if (f.lostCommitAck) { f.lostCommitAck = false; throw Error('lost acknowledgement'); }
      return { rows: [] };
    }
    if (sql === 'ROLLBACK' || sql.startsWith('SET LOCAL') || sql.startsWith('LOCK TABLE')) return { rows: [] };
    throw Error('Unexpected SQL');
  }
  f.db = { query: (sql, values) => query(sql, values), connect: async () => {
    f.active += 1;
    const tx = {};
    return { query: (sql, values) => query(sql, values, tx), release: () => { f.active -= 1; } };
  } };
  f.store = () => createWrestlingPeoplePhotoStore({ db: f.db, clock: () => f.now, maxAgeMs: 600000 });
  f.publish = async (count = 1, albumMap = new Map([['A', photos([['i-Key1', 'Alec Price']])]]), result = complete(count)) => {
    const store = f.store();
    return store.publish(clone(person), store.newAttempt(), result, albumMap);
  };
  return f;
}

const storedKeys = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
async function storedFixture() {
  const f = fixture();
  await f.store().saveAlbum('A', photos([['i-K1', ' Alec  Price '], ['Team', 'Bustah and the Brain']]));
  await f.store().saveAlbum('B', photos([['K1', 'Alec Price'], ['K2', 'The Prize City OG'], ['Comma', 'Alec Price, Someone']]));
  f.resolutions = [{ key: storedKeys[0], album_id: 'A' }, { key: storedKeys[1], album_id: 'B' }];
  f.now += 86400001; // Expired scan operations are not fresh verification.
  f.calls = [];
  return f;
}

test('B5.2p historical stored metadata yields deduplicated partials, no album writes, and idempotent restart', async () => {
  const f = await storedFixture(), before = clone(f.data.albums);
  const first = await f.store().publishStored(person, storedKeys);
  assert.equal(first.known_count, 2); assert.equal(first.status, 'partial');
  assert.equal(first.provider_requests, 0); assert.equal(first.known_coverage.unresolved_albums, 1);
  assert.equal(first.known_coverage.stale_album_count, 2);
  assert.equal(f.data.people[61].verified, null);
  assert.deepEqual(f.data.albums, before);
  const countBefore = f.calls.filter(sql => sql === ATTEMPT_SQL).length;
  f.now++;
  const repeat = await f.store().publishStored(person, storedKeys);
  assert.equal(repeat.unchanged, true); assert.equal(repeat.known_count_at, first.known_count_at);
  assert.equal(f.calls.filter(sql => sql === ATTEMPT_SQL).length, countBefore);
  assert.ok(!f.calls.includes(ALBUM_SQL)); assert.equal(f.active, 0);
  const api = (await f.store().read([person])).get(61);
  assert.equal(api.knownCount, 2); assert.equal(api.knownStatus, 'partial'); assert.equal(api.complete, false);
});

test('B5.3a missing, corrupt, future and empty shared metadata remains unavailable', async () => {
  for (const mode of ['missing', 'corrupt', 'future', 'zero', 'team']) {
    const f = await storedFixture();
    delete f.data.albums.B;
    f.resolutions = [{ key: storedKeys[0], album_id: 'A' }];
    if (mode === 'missing') delete f.data.albums.A;
    if (mode === 'corrupt') f.data.albums.A.fingerprint = 'wrong';
    if (mode === 'future') f.data.albums.A.verified_at = new Date(f.now + 1).toISOString();
    if (mode === 'zero') await f.store().saveAlbum('A', photos([]));
    if (mode === 'team') await f.store().saveAlbum('A', photos([['Team', 'Bustah and the Brain']]));
    const result = await f.store().publishStored(person, storedKeys);
    assert.equal(result.status, 'unavailable', mode); assert.equal(result.known_count, null, mode);
    assert.equal(result.provider_requests, 0); assert.equal(f.data.people[61].verified, null);
    assert.equal((await f.store().read([person])).get(61).status, 'unavailable');
  }
});

test('B5.3a shared captions work without individual resolution history and never establish complete coverage', async () => {
  for (const mode of ['none', 'stale', 'ambiguous']) {
    const f = await storedFixture();
    if (mode === 'none') f.resolutions = [];
    if (mode === 'stale') f.signature = 'stale-source';
    if (mode === 'ambiguous') f.resolutions = [{ key: storedKeys[0], album_id: 'A' }, { key: storedKeys[0], album_id: 'B' }];
    const before = clone(f.data.albums);
    const result = await f.store().publishStored(person, storedKeys);
    assert.equal(result.known_count, 2, mode); assert.equal(result.status, 'partial', mode);
    assert.equal(result.known_coverage.scope, 'shared_stored_album_captions');
    assert.equal(result.known_coverage.shared_album_count, 2);
    assert.equal(result.known_coverage.resolved_album_count, 0);
    assert.equal(result.provider_requests, 0); assert.equal(f.data.people[61].verified, null);
    assert.deepEqual(f.data.albums, before);
  }
});

test('B5.3a exact individual tokens exclude ambiguous owners and team aliases, not independent names', async () => {
  const f = fixture();
  f.source.aliases = ['The Prize City OG', ' The Prize  City OG ', 'Shared Alias', 'Jordan Oliver', 'Bustah and the Brain'];
  f.otherPeople = [{ id: 190, name: 'Jordan Oliver', aliases: ['Shared Alias'], teams: ['Bustah and the Brain'] }];
  await f.store().saveAlbum('A', photos([
    ['i-K1', ' Alec  Price '], ['K2', 'The Prize City OG'], ['K3', 'Someone; ALEC PRICE'],
    ['TeamPerson', 'Bustah and the Brain; Alec Price'],
    ['Shared', 'Shared Alias'], ['CanonicalCollision', 'Jordan Oliver'], ['Team', 'Bustah and the Brain'],
    ['Substring', 'Alec Price Jr'], ['Comma', 'Alec Price, Someone'], ['Slash', 'Alec Price / Someone']
  ]));
  await f.store().saveAlbum('B', photos([['K1', 'Alec Price'], ['K2', 'The Prize City OG']]));
  const result = await f.store().publishStored(clone(f.source), []);
  assert.equal(result.known_count, 4); assert.equal(result.status, 'partial');
  assert.equal(result.provider_requests, 0); assert.equal(f.data.people[61].verified, null);
});

test('B5.3a another person acquiring an alias invalidates shared attribution before republication', async () => {
  const f = await storedFixture();
  await f.store().publishStored(person, []);
  assert.equal((await f.store().read([person])).get(61).knownCount, 2);
  f.otherPeople.push({ id: 190, name: 'Jordan Oliver', aliases: ['The Prize City OG'], teams: [] });
  f.calls = [];
  const stale = (await f.store().read([person])).get(61);
  assert.equal(stale.knownCount, null); assert.equal(stale.knownStatus, 'stale');
  assert.ok(f.calls.every(sql => sql === LOAD_SQL));
  f.now++;
  assert.equal((await f.store().publishStored(person, [])).known_count, 1);
});

test('B5.3a legacy partial evidence survives deployment and same-count upgrade preserves its timestamp', async () => {
  const f = fixture();
  await f.publish(null, new Map([['A', photos([['K1', 'Alec Price'], ['K2', 'The Prize City OG']])]]),
    { person_id: 61, status: 'partial', complete: false, album_ids: ['A'], unresolved_albums: 1 });
  const legacy = clone(f.data.people[61].last_attempt.known);
  assert.equal(Object.hasOwn(legacy, 'attribution_fingerprint'), false);
  f.otherPeople.push({ id: 190, name: 'Jordan Oliver', aliases: [], teams: ['Bustah and the Brain'] });
  f.now += 86400001;
  assert.equal((await f.store().read([person])).get(61).knownCount, 2);
  const upgraded = await f.store().publishStored(person, []);
  assert.equal(upgraded.known_count, 2); assert.equal(upgraded.known_count_at, legacy.calculated_at);
  assert.equal(typeof f.data.people[61].last_attempt.known.attribution_fingerprint, 'string');
  assert.equal(f.data.people[61].verified, null);
});

test('B5.2p preserves fresh verified zero and stale verified totals without renewing timestamps', async () => {
  for (const count of [0, 1]) {
    const f = await storedFixture();
    f.now = NOW;
    await f.publish(count, new Map([['A', photos(count ? [['K3', 'Alec Price']] : [])]]));
    const verified = clone(f.data.people[61].verified), before = clone(f.data.people[61]);
    assert.equal((await f.store().publishStored(person, storedKeys)).verified_count, count);
    assert.deepEqual(f.data.people[61], before);
    f.now += 86400001;
    const partial = await f.store().publishStored(person, storedKeys);
    assert.equal(partial.known_count, 2 + count);
    assert.deepEqual(f.data.people[61].verified, verified);
    assert.equal((await f.store().read([person])).get(61).status, 'stale');
  }
});

test('B5.2p source races and transaction failures roll back; lost commit acknowledgements reconcile', async () => {
  const f = await storedFixture();
  f.source.aliases = [];
  await assert.rejects(f.store().publishStored(person, storedKeys), { code: 'source_changed' });
  assert.equal(f.data.people[61], undefined);
  f.source = clone(person); f.fail = ATTEMPT_SQL;
  await assert.rejects(f.store().publishStored(person, storedKeys));
  assert.equal(f.data.people[61], undefined); assert.equal(f.active, 0);
  f.fail = null; f.lostCommitAck = true;
  assert.equal((await f.store().publishStored(person, storedKeys)).known_count, 2);
  assert.equal(f.active, 0);
  await assert.rejects(f.store().publishStored(person, Array(501).fill(storedKeys[0])), { code: 'stored_publication_limit' });
});

test('verified totals and complete album metadata survive a new store instance', async () => {
  const f = fixture();
  await f.publish();
  const restored = f.store();
  const row = (await restored.read([person])).get(61);
  assert.equal(row.count, 1); assert.equal(row.status, 'complete'); assert.equal(row.source, 'postgres_verified');
  assert.equal(row.verifiedAt, new Date(NOW).toISOString());
  assert.equal((await restored.readAlbum('A'))[0].image_key, 'Key1');
  assert.equal((await restored.readAlbum('A')).aggregation.complete, true);
  assert.equal(f.active, 0);
});

test('PostgreSQL Date timestamps preserve milliseconds at a forced-refresh checkpoint boundary', async () => {
  const f = fixture(); await f.publish();
  f.now += 1000;
  f.data.albums.A.verified_at = new Date(NOW + 123);
  assert.ok(await f.store().readAlbum('A', { since: new Date(NOW + 123).toISOString() }));
  assert.equal(await f.store().readAlbum('A', { since: new Date(NOW + 124).toISOString() }), null);
});

test('global ImageKey dedup, aliases and team-only exclusion are independently verified before persistence', async () => {
  const f = fixture();
  await f.publish(2, new Map([
    ['A', photos([['i-Key1', ' Alec  Price '], ['Key2', 'THE PRIZE CITY OG'], ['Team', 'Bustah and the Brain']])],
    ['B', photos([['Key1', 'Alec Price'], ['Other', 'Alec Price, Someone']])]
  ]), complete(2, ['A', 'B']));
  assert.equal((await f.store().read([person])).get(61).count, 2);
  assert.equal(Object.keys(f.data.albums).length, 2);
});

test('complete empty album yields a durable verified zero', async () => {
  const f = fixture(); await f.publish(0, new Map([['A', photos([])]]));
  const row = (await f.store().read([person])).get(61);
  assert.equal(row.count, 0); assert.equal(row.status, 'complete');
});

test('B5.2n partial evidence survives restart and counts only complete individual-matched ImageKeys', async () => {
  const f = fixture();
  const incomplete = photos([['NotComplete', 'Alec Price']]); incomplete.aggregation.complete = false;
  const result = await f.publish(null, new Map([
    ['A', photos([['i-Key1', ' Alec  Price '], ['Key2', 'THE PRIZE CITY OG'], ['Team', 'Bustah and the Brain']])],
    ['B', photos([['Key1', 'Alec Price'], ['Comma', 'Alec Price, Other Person']])], ['C', incomplete]
  ]), { person_id: 61, status: 'partial', complete: false, album_ids: ['A', 'B', 'C'],
    missing_archive_metadata: 50, unresolved_albums: 50, provider_failures: 0 });
  assert.equal(result.known_count, 2); assert.equal(result.verified_count, null);
  assert.equal(f.data.people[61].verified, null); assert.equal(Object.keys(f.data.albums).length, 2);
  f.now += 600001;
  const row = (await f.store().read([person])).get(61);
  assert.equal(row.status, 'partial'); assert.equal(row.source, 'postgres_partial');
  assert.equal(row.knownCount, 2); assert.equal(row.count, 2); assert.equal(row.verifiedCount, null);
  assert.equal(row.complete, false); assert.equal(row.verifiedAt, null);
  assert.equal(row.knownCoverage.complete_album_count, 2); assert.equal(row.knownCoverage.missing_archive_metadata, 50);
  assert.equal(row.lastAttemptReason, 'missing_archive_metadata');
});

test('B5.2n incomplete zero stays unverified and partial publication is atomic', async () => {
  const f = fixture();
  const partial = { person_id: 61, status: 'partial', complete: false, album_ids: ['A'], provider_failures: 1 };
  await f.publish(null, new Map([['A', photos([['Team', 'Bustah and the Brain']])]]), partial);
  const row = (await f.store().read([person])).get(61);
  assert.equal(row.knownCount, 0); assert.equal(row.verifiedCount, null); assert.equal(row.complete, false);
  assert.equal(row.lastAttemptReason, 'provider_failure');
  const original = clone(f.data);
  f.now++; f.fail = ALBUM_SQL;
  await assert.rejects(f.publish(null, new Map([['A', photos([['New', 'Alec Price']])]]), partial));
  assert.deepEqual(f.data, original); assert.equal(f.active, 0);
});

test('B5.2n partial refresh and subsequent failure preserve last-known-good verified and known snapshots separately', async () => {
  const f = fixture(); await f.publish(); const verified = clone(f.data.people[61].verified);
  f.now++;
  await f.publish(null, new Map([['A', photos([['Key1', 'Alec Price'], ['Key2', 'Alec Price']])]]),
    { person_id: 61, complete: false, status: 'partial', album_ids: ['A'] });
  const known = clone(f.data.people[61].last_attempt.known);
  f.now++; await f.store().recordFailure(61, f.store().newAttempt());
  assert.deepEqual(f.data.people[61].verified, verified);
  assert.deepEqual(f.data.people[61].last_attempt.known, known);
  const row = (await f.store().read([person])).get(61);
  assert.equal(row.count, 1); assert.equal(row.verifiedCount, 1); assert.equal(row.knownCount, 2);
  assert.equal(row.status, 'stale'); assert.equal(row.knownStatus, 'partial'); assert.equal(row.lastAttemptStatus, 'failed');
});

test('B5.2n metadata/identity changes invalidate known totals, and explicit publication recovers', async () => {
  for (const change of [f => { f.source.aliases = ['new']; }, f => { f.source.relationship_fingerprint = 'new'; },
    f => { f.data.albums.A.fingerprint = 'new'; }]) {
    const f = fixture();
    await f.publish(null, new Map([['A', photos([['Key1', 'Alec Price']])]]),
      { person_id: 61, complete: false, status: 'partial', album_ids: ['A'] });
    change(f);
    const old = (await f.store().read([f.source])).get(61);
    assert.equal(old.knownCount, null); assert.equal(old.status, 'unavailable');
    f.now++;
    await f.store().publish(f.source, f.store().newAttempt(), complete(1), new Map([['A', photos([['Key1', 'Alec Price']])]]));
    assert.equal((await f.store().read([f.source])).get(61).status, 'complete');
  }
});

test('incomplete attempt has no confirmed zero; failed refresh preserves last-known-good count and timestamp', async () => {
  const f = fixture(), store = f.store();
  await f.publish(0, new Map(), { person_id: 61, complete: false, status: 'partial' });
  assert.equal(f.data.people[61].verified, null);
  assert.equal((await store.read([person])).get(61).status, 'unavailable');
  f.now += 1000; await f.publish();
  const verified = clone(f.data.people[61].verified);
  f.now += 1000; await store.recordFailure(61, store.newAttempt());
  assert.deepEqual(f.data.people[61].verified, verified);
  const row = (await store.read([person])).get(61);
  assert.equal(row.count, 1); assert.equal(row.status, 'stale'); assert.equal(row.lastAttemptStatus, 'failed');
});

test('relationships, identity, album changes and age invalidate freshness without rewriting counts', async () => {
  for (const change of [
    f => { f.source.relationship_fingerprint = 'changed'; },
    f => { f.source.aliases = ['changed']; },
    f => { f.data.albums.A.fingerprint = 'changed'; },
    f => { f.now += 600001; }
  ]) {
    const f = fixture(); await f.publish(); const saved = clone(f.data.people);
    change(f);
    assert.equal((await f.store().read([person])).get(61).status, 'stale');
    assert.deepEqual(f.data.people, saved);
  }
});

test('source changes during preparation prevent publishing a new verified count', async () => {
  const f = fixture(); await f.publish();
  f.now += 1000; f.source.relationship_fingerprint = 'changed';
  const result = await f.publish();
  assert.equal(result.status, 'partial');
  assert.equal(f.data.people[61].last_attempt.reason, 'source_changed');
  assert.equal(f.data.people[61].verified.relationship_fingerprint, 'source-a');
});

test('transaction/album-write failure rolls back both metadata and count', async () => {
  const f = fixture(); await f.publish(); const original = clone(f.data);
  f.now += 1000; f.fail = ALBUM_SQL;
  await assert.rejects(f.publish(2, new Map([['A', photos([['A', 'Alec Price'], ['B', 'Alec Price']])]])));
  assert.deepEqual(f.data, original); assert.equal(f.active, 0);
});

test('unknown commit outcome is reconciled by read-back; a failure cannot downgrade the same committed attempt', async () => {
  const f = fixture(), store = f.store(), attempt = store.newAttempt();
  f.lostCommitAck = true;
  const result = await store.publish(person, attempt, complete(1), new Map([['A', photos([['A', 'Alec Price']])]]));
  assert.equal(result.status, 'complete'); assert.equal(f.active, 0);
  await store.recordFailure(61, attempt);
  assert.equal(f.data.people[61].last_attempt.status, 'complete');
});

test('old attempts cannot replace newer verified counts or shared album metadata', async () => {
  const f = fixture(), store = f.store(), old = store.newAttempt();
  f.now += 1000; await f.publish(); const original = clone(f.data);
  await assert.rejects(store.publish(person, old, complete(0), new Map([['A', photos([])]])));
  assert.deepEqual(f.data, original); assert.equal(f.active, 0);
});

test('unverified metadata and count disagreement cannot be persisted', async () => {
  const f = fixture();
  await assert.rejects(f.publish(99), /publication_readback_failed/);
  const incomplete = photos([['A', 'Alec Price']]); incomplete.aggregation.complete = false;
  const r = await f.publish(1, new Map([['A', incomplete]]));
  assert.equal(r.status, 'partial'); assert.equal(f.data.people[61].verified, null);
  assert.equal(Object.keys(f.data.albums).length, 0);
});

test('read operations are SELECT-only, paginated results use the same ID total, and missing IDs are unavailable', async () => {
  const f = fixture(); await f.publish(); f.calls = [];
  const store = f.store();
  const full = await store.read([person, { ...person, id: 99 }]);
  const selected = await store.read([person]);
  assert.deepEqual(full.get(61), selected.get(61)); assert.equal(full.get(99).status, 'unavailable');
  assert.ok(f.calls.every(sql => sql.startsWith('SELECT')));
});

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function fn(name) {
  const start = server.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0); const rest = server.slice(start); return rest.slice(0, rest.indexOf('\n}') + 2);
}
test('actual public adapter/serializer use IDs, retain event/match totals, and degrade safely without storage', async () => {
  const f = fixture(); await f.publish();
  const ctx = vm.createContext({ Map, getWrestlingPeoplePhotoStore: () => f.store(),
    normalizeWrestlingPersonExactMatchKey: value => value.toLowerCase(), toIntegerCount: value => Number(value) || 0 });
  vm.runInContext(fn('buildWrestlingPeoplePersistentPhotoAggregation') + '\n' + fn('buildWrestlingPersonDbApiItem'), ctx);
  const people = [person, { ...person, id: 99 }];
  const result = await ctx.buildWrestlingPeoplePersistentPhotoAggregation(people);
  const item = ctx.buildWrestlingPersonDbApiItem(person, new Map([['alec price', { event_count: 19, match_count: 25 }]]), result.counts, result.meta);
  assert.equal(item.photo_count, 1); assert.equal(item.photo_count_verified_at, new Date(NOW).toISOString());
  assert.equal(item.event_count, 19); assert.equal(item.match_count, 25);
  assert.equal(ctx.buildWrestlingPersonDbApiItem(people[1], new Map(), result.counts, result.meta).photo_count_status, 'unavailable');
  f.fail = LOAD_SQL;
  const failed = await ctx.buildWrestlingPeoplePersistentPhotoAggregation(people);
  assert.equal(failed.meta.get(61).source, 'none'); assert.equal(failed.meta.get(61).status, 'unavailable');
  assert.doesNotMatch(fn('handleWrestlingPeopleDbRequest'), /await buildWrestlingPeoplePagePhotoAggregation/);
  assert.match(fn('handleWrestlingPeopleDbRequest'), /await buildWrestlingPeoplePersistentPhotoAggregation/);
});

test('B5.2n public list/team/dossier projections share known totals without provider calls or writes', async () => {
  const f = fixture();
  await f.publish(null, new Map([['A', photos([['Key1', 'Alec Price']])]]),
    { person_id: 61, complete: false, status: 'partial', album_ids: ['A'], missing_archive_metadata: 50 });
  const ctx = vm.createContext({ Map, getWrestlingPeoplePhotoStore: () => f.store(),
    normalizeWrestlingPersonExactMatchKey: value => value.toLowerCase(), toIntegerCount: value => Number(value) || 0 });
  vm.runInContext(fn('buildWrestlingPeoplePersistentPhotoAggregation') + '\n' + fn('buildWrestlingPersonDbApiItem'), ctx);
  f.calls = [];
  const outputs = [];
  for (const rows of [[person, { ...person, id: 99 }], [person], [{ ...person }]]) {
    const result = await ctx.buildWrestlingPeoplePersistentPhotoAggregation(rows);
    outputs.push(ctx.buildWrestlingPersonDbApiItem(rows[0], new Map([['alec price', { event_count: 19, match_count: 25 }]]), result.counts, result.meta));
  }
  assert.deepEqual(outputs[0], outputs[1]); assert.deepEqual(outputs[1], outputs[2]);
  assert.equal(outputs[0].photo_count_known, 1); assert.equal(outputs[0].photo_count_verified_total, null);
  assert.equal(outputs[0].photo_count_complete, false); assert.equal(outputs[0].photo_count_source, 'postgres_partial');
  assert.equal(outputs[0].event_count, 19); assert.equal(outputs[0].match_count, 25);
  assert.ok(f.calls.every(sql => sql.startsWith('SELECT')));
});

test('actual album aggregation helper reuses durable metadata after restart with zero provider requests', async () => {
  const f = fixture(); await f.publish();
  const storage = new AsyncLocalStorage();
  const scope = { store: f.store(), albumResults: new Map() };
  let cached;
  const ctx = vm.createContext({ wrestlingPeopleAggregationStorage: storage,
    getCachedWrestlingPeoplePhotoAggregationAlbumPhotos: () => null,
    setCachedWrestlingPeoplePhotoAggregationAlbumPhotos: (_id, value) => { cached = value; },
    fetchSmugJson: () => { throw Error('Provider requests are forbidden in this test'); } });
  vm.runInContext(fn('fetchWrestlingPeoplePhotoAggregationAlbumPhotos'), ctx);
  await storage.run(scope, async () => {
    const restored = await ctx.fetchWrestlingPeoplePhotoAggregationAlbumPhotos('A');
    assert.equal(restored[0].image_key, 'Key1');
    assert.equal(restored.aggregation.complete, true);
    assert.equal(cached, restored);
    assert.equal(await ctx.fetchWrestlingPeoplePhotoAggregationAlbumPhotos('A'), restored);
  });
});

test('expired album evidence cannot be republished as a current verified total', async () => {
  const f = fixture(); await f.publish();
  f.now += 600001;
  const result = await f.publish();
  assert.equal(result.status, 'partial');
  const stale = (await f.store().read([person])).get(61);
  assert.equal(stale.status, 'stale'); assert.equal(stale.count, 1);
});

test('actual refresh handler requires explicit admin authentication and confirmation; only one person is published', async () => {
  let handler, publications = 0;
  const f = fixture(), base = f.store();
  const store = { ...base, publish: async (...args) => { publications++; return base.publish(...args); } };
  const storage = new AsyncLocalStorage();
  const ctx = vm.createContext({ Number, Map, Set, String, AbortController,
    app: { post: (_route, _parser, callback) => { handler = callback; } }, express: { json: () => null },
    getConfiguredAdminSecrets: () => ['synthetic'], adminTokenMatches: token => token === 'synthetic',
    wrestlingPeoplePhotoRefreshes: new Set(), getWrestlingPeoplePhotoStore: () => store,
    dbPool: f.db, WRESTLING_PEOPLE_PHOTO_COUNT_CACHE_TTL_MS: 600000,
    createWrestlingPeoplePhotoStore: () => store,
    assertNoWrestlingPhotoRefreshOperation: async () => {},
    withWrestlingPhotoRefreshGate: async (_db, work) => work({ db: f.db, assertOwned() {}, signal: new AbortController().signal }),
    wrestlingPeopleAggregationStorage: storage,
    createWrestlingPeopleAggregationScope: () => ({ albumResults: new Map(), limits: {} }),
    buildWrestlingPeoplePagePhotoAggregation: async rows => {
      assert.equal(rows.length, 1);
      storage.getStore().albumResults.set('A', Promise.resolve(photos([['A', 'Alec Price']])));
      return { summary: { people: [complete(1)] } };
    }
  });
  const start = server.indexOf("app.post('/api/admin/wrestling/people/:person_id/photo-count/refresh'");
  vm.runInContext(server.slice(start, server.indexOf('\n});', start) + 4), ctx);
  const req = { params: { person_id: '61' }, body: { confirm: true }, get: () => '', query: { admin_token: 'synthetic' } };
  const res = { locals: {}, code: 200, once() {}, removeListener() {}, status(n) { this.code = n; return this; }, json(value) { this.value = value; return this; } };
  await handler(req, res); assert.equal(res.code, 401); assert.equal(publications, 0);
  req.get = header => header === 'x-admin-token' ? 'synthetic' : '';
  req.body.confirm = false; await handler(req, res); assert.equal(res.code, 400); assert.equal(publications, 0);
  req.body.confirm = true; await handler(req, res); assert.equal(res.value.status, 'complete'); assert.equal(publications, 1);
  assert.equal(ctx.wrestlingPeoplePhotoRefreshes.size, 0);
});

test('B5.2p actual protected operation route never invokes coordinator/provider, including missing metadata', async () => {
  const { EventEmitter } = require('node:events');
  let chain, publications = 0, providerCalls = 0, warningsFail = false, session = null;
  const forbidden = () => { providerCalls++; throw Error('Provider path forbidden'); };
  const ctx = vm.createContext({ Number, Map, Set, String, AbortController, crypto: require('node:crypto'),
    app: { use: (_path, ...handlers) => { chain = handlers; } }, express: { json: () => (_req, _res, next) => next() },
    getConfiguredAdminSecrets: () => ['synthetic'], adminTokenMatches: token => token === 'synthetic',
    v3AdminAuthRouter: { censusBatchCors: (_req, _res, next) => next(), authorizeSession: async () => session },
    dbPool: {}, WRESTLING_PEOPLE_PHOTO_COUNT_CACHE_TTL_MS: 600000,
    withWrestlingPhotoRefreshGate: async (_db, work) => work({ db: {}, assertOwned() {} }),
    createWrestlingPeoplePhotoStore: () => ({ readSource: async id => id === 61 ? person : null,
      publishStored: async (_person, keys) => { publications++; assert.equal(keys.length, 1);
        return { person_id: 61, status: 'unavailable', known_count: null, provider_requests: 0 }; } }),
    buildWrestlingPeoplePhotoAggregationLookupEntries: () => [],
    getWrestlingPeoplePhotoAggregationMatchedMatches: async (_entries, warnings) => {
      if (warningsFail) warnings.push('failed'); return [{ show_id: 1 }, { show_id: 2 }]; },
    doesWrestlingPeoplePhotoAggregationMatchRowMatchLookupEntries: row => row.show_id === 1,
    getWrestlingPeoplePhotoAggregationShowIdentity: row => String(row.show_id),
    getWrestlingPeoplePhotoAggregationShowMatchRowsForMatchedEvents: async related => {
      assert.equal(related.length, 1);
      return [{ id: 1, show_id: 1, match: {} }, { id: 2, show_id: 2, match: {} }]; },
    getWrestlingPeoplePhotoRefreshCoordinator: forbidden, fetchSmugJson: forbidden,
    resolveSmugWrestlingMatchAlbum: forbidden, buildWrestlingPeoplePagePhotoAggregation: forbidden });
  vm.runInContext(fn('publishWrestlingStoredPhotoCounts') + '\n' + fn('handleWrestlingPeoplePhotoRefreshOperation'), ctx);
  const start = server.indexOf("app.use('/api/admin/wrestling/people/photo-count/operations'");
  vm.runInContext(server.slice(start, server.indexOf('\n\n', start)), ctx);
  async function request(token, body, adminSession = null) {
    session = adminSession;
    const req = Object.assign(new EventEmitter(), { path: '/', method: 'POST', body,
      get: name => name === 'x-admin-token' ? token : '', query: { admin_token: 'synthetic' } });
    const res = Object.assign(new EventEmitter(), { code: 200, writableEnded: false, set() {},
      status(code) { this.code = code; return this; }, json(value) { this.value = value; return this; } });
    let index = 0;
    const next = async () => { const handler = chain[index++]; if (handler.length < 4) return handler(req, res, next); };
    await next(); return res;
  }
  const body = { action: 'publish_stored', confirm: true, person_ids: [61] };
  assert.equal((await request('', body)).code, 401);
  assert.equal((await request('wrong', body)).code, 401);
  assert.equal((await request('synthetic', { ...body, confirm: false })).code, 400);
  assert.equal((await request('synthetic', { ...body, force_refresh: true })).code, 400);
  assert.equal((await request('synthetic', { ...body, person_ids: [] })).code, 400);
  assert.equal(publications, 0);
  assert.equal((await request('synthetic', body)).value.people[0].status, 'unavailable');
  assert.equal((await request('', body, true)).value.provider_requests, 0);
  warningsFail = true;
  assert.equal((await request('synthetic', body)).value.error, 'relationship_lookup_failed');
  assert.equal(publications, 2); assert.equal(providerCalls, 0);
});
