'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { selection, report, withWrestlingPhotoRefreshGate } = require('../wrestling-people-photo-refresh');
const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function fn(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0); const rest = source.slice(start); return rest.slice(0, rest.indexOf('\n}') + 2);
}

test('strict bounded selection and explicit refresh policy', () => {
  assert.equal(selection({}).stale_only, true);
  assert.deepEqual(selection({ person_ids: [62, 61, 61], album_ids: ['A'] }).person_ids, [61, 62]);
  assert.equal(selection({ person_ids: [61] }).stale_only, false);
  for (const invalid of [null, [], { person_ids: ['61'] }, { person_ids: [0] }, { album_ids: ['../A'] },
    { force_refresh: 'true' }, { person_ids: Array(501).fill(1) }, { album_ids: Array(76).fill('A') }]) {
    assert.throws(() => selection(invalid), { code: 'invalid_selection' });
  }
});

test('operation reporting excludes raw metadata, captions, tokens and identity fingerprints', () => {
  const output = report({ operation_id: 'fixture', status: 'paused', data: {
    people: { 61: { status: 'partial', attempts: 1, source_signature: 'private-fingerprint', raw: 'private-data' } },
    albums: { A: { pages: 2, image_records: 216, caption: 'private-caption' } },
    resolutions: { privatepath: { albumId: 'A' } }, counters: { provider_requests: 3 }, options: { secret: 'private-secret' }
  } });
  assert.equal(output.progress.album_pages_checkpointed, 2);
  assert.equal(output.progress.image_records_checkpointed, 216);
  assert.doesNotMatch(JSON.stringify(output), /private-/);
});

test('asynchronous gate disconnect aborts provider ownership and discards the session', async () => {
  class Client extends EventEmitter {
    query(sql, ...args) {
      const callback = args.pop();
      queueMicrotask(() => callback(null, { rows: sql.includes('pg_try_advisory_lock') ? [{ acquired: true }] : [] }));
    }
    release(error) { this.discarded = !!error; }
  }
  const client = new Client();
  await assert.rejects(withWrestlingPhotoRefreshGate({ connect: async () => client }, async gate => {
    client.emit('error', Object.assign(Error('synthetic disconnect'), { code: 'ECONNRESET' }));
    assert.equal(gate.signal.aborted, true);
    gate.assertOwned();
  }), { code: 'refresh_interrupted' });
  assert.equal(client.discarded, true);
});

test('read-only admin batch auth accepts header/session, rejects query credential, and never touches activity', async () => {
  let auth, readOnly;
  const ctx = vm.createContext({ String,
    app: { use: (...args) => { auth = args[2]; } }, express: { json: () => null },
    v3AdminAuthRouter: { censusBatchCors() {}, authorizeSession: async (_req, _res, options) => { readOnly = options.readOnly; return null; } },
    getConfiguredAdminSecrets: () => ['synthetic'], adminTokenMatches: token => token === 'synthetic',
    handleWrestlingPeoplePhotoRefreshOperation() {}
  });
  const start = source.indexOf("app.use('/api/admin/wrestling/people/photo-count/operations'");
  const end = source.indexOf("\napp.use('/api/v3/admin/auth'", start);
  vm.runInContext(source.slice(start, end), ctx);
  let passed = 0;
  const req = { get: () => '', query: { admin_token: 'synthetic' } };
  const res = { set() {}, status(value) { this.code = value; return this; }, json(value) { this.value = value; } };
  await auth(req, res, () => passed++);
  assert.equal(res.code, 401); assert.equal(passed, 0); assert.equal(readOnly, true);
  req.get = header => header === 'x-admin-token' ? 'synthetic' : '';
  await auth(req, res, () => passed++); assert.equal(passed, 1);
  req.get = () => '';
  ctx.v3AdminAuthRouter.authorizeSession = async (_req, _res, options) => { assert.equal(options.readOnly, true); return true; };
  await auth(req, res, () => passed++); assert.equal(passed, 2);
});

test('actual operations dispatcher separates plan/status from explicit step/start/cancel', async () => {
  const calls = [];
  const service = Object.fromEntries(['plan', 'start', 'step', 'cancel', 'recent', 'status'].map(name =>
    [name, async (...args) => { calls.push([name, args]); return { status: 'fixture' }; }]));
  const ctx = vm.createContext({ AbortController, Set, String, getWrestlingPeoplePhotoRefreshCoordinator: () => service });
  vm.runInContext(fn('handleWrestlingPeoplePhotoRefreshOperation'), ctx);
  for (const [method, route, body, expected] of [
    ['GET', '/', {}, 'recent'], ['POST', '/', {}, 'plan'], ['POST', '/', { action: 'start' }, 'start'],
    ['GET', '/abcd', {}, 'status'], ['POST', '/abcd/step', { confirm: true }, 'step'], ['POST', '/abcd/cancel', { confirm: true }, 'cancel']
  ]) {
    const req = Object.assign(new EventEmitter(), { method, path: route, body });
    const res = Object.assign(new EventEmitter(), { status(value) { this.code = value; return this; }, json(value) { this.value = value; } });
    await ctx.handleWrestlingPeoplePhotoRefreshOperation(req, res);
    assert.equal(calls.at(-1)[0], expected); assert.equal(res.value.ok, true);
    assert.equal(req.listenerCount('aborted'), 0); assert.equal(res.listenerCount('close'), 0);
  }
});

test('show and album targeting include associated individuals without widening to the entire directory', async () => {
  const people = [{ id: 61, name: 'Alec Price' }, { id: 62, name: 'Aaron Rourke' }, { id: 63, name: 'Unrelated' }];
  const queries = [];
  const db = { query: async (sql) => {
    queries.push(sql);
    if (sql.includes('FROM wrestling_people')) return { rows: people };
    if (sql.includes('FROM wrestling_person_photo_counts')) return { rows: [{ person_id: 61 }] };
    if (sql.includes('FROM wrestling_photo_refresh_operations')) return { rows: [{ show_id: 10 }] };
    if (sql.includes('FROM wrestling_shows')) return { rows: [{ show_id: 10, matches: [{ participants: ['Alec Price', 'Aaron Rourke'], album_id: 'A' }] }] };
    throw Error('Unexpected SQL');
  } };
  const ctx = vm.createContext({ Set, Number, String, Array,
    buildWrestlingPeoplePhotoAggregationLookupEntries: name => [name],
    doesWrestlingPeoplePhotoAggregationMatchRowMatchLookupEntries: ({ match }, entries) => match.participants.some(name => entries.includes(name)),
    getWrestlingMatchAlbumSourceValues: match => [match.album_id], extractSmugAlbumKeyFromUrl: () => '' });
  vm.runInContext(fn('selectWrestlingPhotoRefreshPeople'), ctx);
  for (const input of [{ show_ids: [10] }, { album_ids: ['A'] }, { person_ids: [61] }]) {
    const chosen = await ctx.selectWrestlingPhotoRefreshPeople(db, selection(input));
    assert.equal(chosen.people.length, input.person_ids ? 1 : 2);
    assert.ok(chosen.people.every(p => p.id !== 63));
  }
  await assert.rejects(ctx.selectWrestlingPhotoRefreshPeople(db, selection({ show_ids: [999] })), { code: 'selection_unresolved' });
  assert.ok(queries.every(sql => sql.startsWith('SELECT')));
});

test('B5.2g candidate signature invalidates only affected cursors and retains all 50 album checkpoints', async () => {
  const clone = value => JSON.parse(JSON.stringify(value));
  const now = Date.now();
  let saved = { operation_id: 'fixture', status: 'paused', data: {
    started_at: new Date(now).toISOString(), reuse_after: new Date(now - 600000).toISOString(),
    options: { force_refresh: false, album_ids: [] },
    people: { 61: { status: 'pending', attempts: 2, source_signature: 'identity:relationships' } },
    albums: Object.fromEntries(Array.from({ length: 50 }, (_, n) => [`A${n}`, { pages: 1, image_records: n === 49 ? 113 : 100, fingerprint: `F${n}` }])),
    resolutions: { good: { albumId: 'A0', show_id: 38 } },
    resolution_progress: {
      unrelated: { signature: 'unchanged', show_id: 38, next_index: 17, attempts: [] },
      ...Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`match${n + 1}`, { signature: 'old-speculative-list', show_id: 37, next_index: 120, attempts: [] }]))
    }, counters: { steps: 2, provider_requests: 157, page_requests: 53, failures: 97, retries: 0 }
  } };
  const oldAlbums = JSON.stringify(saved.data.albums), oldUnrelated = JSON.stringify(saved.data.resolution_progress.unrelated);
  const db = { query: async (sql, values) => {
    if (sql.startsWith('SELECT * FROM wrestling_photo_refresh_operations')) return { rows: [clone(saved)] };
    if (sql.includes('operation_id <>')) return { rows: [] };
    if (sql.startsWith('UPDATE wrestling_photo_refresh_operations')) {
      saved = { ...saved, status: values[1], data: JSON.parse(values[2]), updated_at: new Date(now).toISOString() };
      return { rows: [clone(saved)] };
    }
    throw Error('Unexpected fixture query');
  } };
  const ctx = vm.createContext({ report, selection, identity: () => 'identity', operationId: value => value,
    fail: code => Object.assign(Error(code), { code }),
    withWrestlingPhotoRefreshGate: async (_db, work) => work({ db, assertOwned() {} }),
    createWrestlingPeoplePhotoStore: () => ({ readSources: async () => new Map(),
      readSource: async () => ({ id: 61, relationship_fingerprint: 'relationships' }), newAttempt: () => ({}),
      publish: async () => ({ status: 'partial', verified_count: null, last_known_good_count: null }) }) });
  const refresh = fs.readFileSync(path.join(__dirname, '..', 'wrestling-people-photo-refresh.js'), 'utf8');
  const start = refresh.indexOf('function createWrestlingPeoplePhotoRefresh(');
  const rest = refresh.slice(start);
  vm.runInContext(rest.slice(0, rest.indexOf('\n}') + 2), ctx);
  const service = ctx.createWrestlingPeoplePhotoRefresh({ db, clock: () => now, prepare: async (_person, hooks) => {
    assert.equal((await hooks.resolve('good', () => { throw Error('existing resolution must be reused'); }, 38)).albumId, 'A0');
    for (let n = 1; n <= 10; n++) await hooks.resolve(`match${n}`, async progress => {
      await progress.initialize(`confirmed-folder-match-${n}`);
      assert.equal(progress.state.next_index, 0);
      await progress.record(0, { path: `Wrestling/Limitless/110825/Match-${n}`, response_code: 200, outcome: 'resolved' }, false);
      return { albumId: `Confirmed${n}` };
    }, 37);
    return { result: { status: 'partial', complete: false }, albums: new Map() };
  } });
  const result = await service.step('fixture', { confirm: true, batch_size: 1 });
  assert.equal(result.people[0].verified_count, null);
  assert.equal(result.progress.albums_checkpointed, 50); assert.equal(result.progress.image_records_checkpointed, 5013);
  assert.equal(JSON.stringify(saved.data.albums), oldAlbums);
  assert.equal(JSON.stringify(saved.data.resolution_progress.unrelated), oldUnrelated);
  assert.equal(saved.data.resolutions.good.albumId, 'A0');
  assert.equal(Object.keys(saved.data.resolutions).length, 11);
});
