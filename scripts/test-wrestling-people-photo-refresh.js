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
