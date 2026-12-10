'use strict';

const crypto = require('node:crypto');
const { guardClient, clientFailure } = require('./db-resilience');
const { createWrestlingPeoplePhotoStore, identity } = require('./wrestling-people-photo-store');
const GATE = [19374, 4];
const fail = (code, status = 409) => Object.assign(new Error(code), { code, status });
const operationId = id => {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw fail('invalid_operation_id', 400);
  return id;
};
function selection(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('invalid_selection', 400);
  const ids = name => {
    const values = input[name] ?? [];
    if (!Array.isArray(values) || values.length > 500 || values.some(id => !Number.isSafeInteger(id) || id < 1 || id > 2147483647)) throw fail('invalid_selection', 400);
    return [...new Set(values)].sort((a, b) => a - b);
  };
  const albums = input.album_ids ?? [];
  if (!Array.isArray(albums) || albums.length > 75 || albums.some(id => typeof id !== 'string' || !/^[A-Za-z0-9]+$/.test(id))) throw fail('invalid_selection', 400);
  for (const key of ['force_refresh', 'stale_only']) if (input[key] != null && typeof input[key] !== 'boolean') throw fail('invalid_selection', 400);
  const person_ids = ids('person_ids'), show_ids = ids('show_ids');
  return { person_ids, show_ids, album_ids: [...new Set(albums)].sort(), force_refresh: input.force_refresh === true,
    stale_only: input.stale_only ?? (!person_ids.length && !show_ids.length && !albums.length) };
}

// A bounded step owns one advisory-lock session. All checkpoint/publication writes use that
// same guarded session, so loss of ownership aborts provider work and cannot borrow a new writer.
async function withWrestlingPhotoRefreshGate(db, work, { signal, budgetMs = 120000 } = {}) {
  const client = guardClient(await db.connect());
  const controller = new AbortController();
  let locked = false, closed = false, transactionOpen = false, releaseError;
  const abort = () => controller.abort();
  const assertOwned = () => {
    if (closed || controller.signal.aborted || clientFailure(client) || releaseError) throw fail('refresh_interrupted');
  };
  client.on?.('error', abort); client.on?.('end', abort);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(abort, budgetMs);
  const query = async (sql, values) => {
    assertOwned();
    if (/^BEGIN$/i.test(sql)) transactionOpen = true;
    const result = await client.query(sql, values);
    if (/^(COMMIT|ROLLBACK)$/i.test(sql)) transactionOpen = false;
    return result;
  };
  const owned = { query, connect: async () => { assertOwned(); return { query, release(error) { releaseError ||= error; } }; } };
  try {
    assertOwned();
    locked = (await query('SELECT pg_try_advisory_lock($1, $2) AS acquired', GATE)).rows[0]?.acquired === true;
    if (!locked) throw fail('refresh_active');
    return await work({ db: owned, signal: controller.signal, assertOwned });
  } finally {
    closed = true; controller.abort(); clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    client.removeListener?.('error', abort); client.removeListener?.('end', abort);
    let discard = clientFailure(client) || releaseError;
    if (transactionOpen && !clientFailure(client)) {
      try { await client.query('ROLLBACK'); } catch (error) { discard = error; }
    }
    if (locked && !discard) {
      try { await client.query('SELECT pg_advisory_unlock($1, $2)', GATE); }
      catch (error) { discard = error; }
    }
    client.release(discard || undefined);
  }
}

function report(row) {
  const data = row.data;
  const cursors = Object.values(data.resolution_progress || {});
  const people = Object.entries(data.people).map(([person_id, value]) => ({ person_id: Number(person_id),
    status: value.status, attempts: value.attempts, verified_count: value.verified_count ?? null,
    last_known_good_count: value.last_known_good_count ?? null, known_count: value.known_count ?? null,
    known_count_at: value.known_count_at ?? null, known_coverage: value.known_coverage || null,
    reason: value.reason || '', coverage: value.coverage || null }));
  return { operation_id: row.operation_id, status: row.status, created_at: row.created_at,
    resumable: !data.expired && ['pending', 'running', 'paused', 'partial', 'failed'].includes(row.status),
    updated_at: row.updated_at, last_progress_at: data.last_progress_at || row.created_at,
    progress: { people_total: people.length, people_verified: people.filter(p => p.status === 'complete').length,
      people_pending: people.filter(p => p.status === 'pending').length,
      albums_checkpointed: Object.keys(data.albums).length, resolutions_checkpointed: Object.keys(data.resolutions).length,
      album_pages_checkpointed: Object.values(data.albums).reduce((sum, album) => sum + album.pages, 0),
      image_records_checkpointed: Object.values(data.albums).reduce((sum, album) => sum + album.image_records, 0),
      ...data.counters, counters_checkpointed: true }, people, warnings: data.warnings || [],
    resolution_diagnostics: { stop_reason: data.stop_reason || '',
      missing_archive_metadata: cursors.filter(value => value.candidate_count === 0).length,
      cursors: cursors.length, candidate_attempts: cursors.reduce((sum, value) => sum + (value.attempts || []).length, 0),
      samples: cursors.flatMap(value => (value.attempts || []).map(attempt => ({
        show_id: value.show_id, candidate_index: attempt.index, path: attempt.path,
        response_code: attempt.response_code, outcome: attempt.outcome
      }))).slice(-25) },
    limits: { people_per_step: 5, provider_requests_per_step: 100, page_requests_per_step: 50,
      pages_per_album: 8, retries_per_request: 1, resolution_checkpoints: 5000, step_seconds: 120, operation_hours: 24,
      consecutive_provider_errors: 3, no_progress_candidates: 20, candidate_checkpoints: 5000 } };
}

function createWrestlingPeoplePhotoRefresh({ db, selectPeople, prepare, maxAgeMs = 600000, clock = Date.now }) {
  const storeFor = (connection, data) => createWrestlingPeoplePhotoStore({ db: connection, maxAgeMs, clock,
    evidenceSince: data?.reuse_after || null });
  async function read(id, connection = db) {
    const row = (await connection.query('SELECT * FROM wrestling_photo_refresh_operations WHERE operation_id = $1', [operationId(id)])).rows[0];
    if (!row) throw fail('operation_not_found', 404);
    return row;
  }
  async function save(row, connection) {
    row.data.last_progress_at = new Date(clock()).toISOString();
    const result = await connection.query(`UPDATE wrestling_photo_refresh_operations SET status = $2, data = $3::jsonb,
      updated_at = NOW() WHERE operation_id = $1 RETURNING *`, [row.operation_id, row.status, JSON.stringify(row.data)]);
    if (!result.rows.length) throw fail('checkpoint_failed');
    row.updated_at = result.rows[0].updated_at;
  }
  async function plan(input, connection = db) {
    const options = selection(input);
    const selected = await selectPeople(connection, options);
    if (selected.people.length > 500) throw fail('selection_limit', 400);
    const states = await storeFor(connection).read(selected.people);
    const people = selected.people.filter(person => !options.stale_only || states.get(Number(person.id))?.status !== 'complete');
    return { options, people: people.map(person => {
      const state = states.get(Number(person.id));
      return { person_id: Number(person.id), status: state?.status || 'unavailable',
        last_known_good_count: state?.source === 'postgres_verified' ? state.count : null };
    }),
      warnings: selected.warnings || [], readOnly: true, databaseMutated: false };
  }
  async function start(input = {}) {
    if (input.confirm !== true) throw fail('confirmation_required', 400);
    return withWrestlingPhotoRefreshGate(db, async ({ db: owned }) => {
      const id = input.operation_id ? operationId(input.operation_id) : crypto.randomUUID();
      const previous = (await owned.query('SELECT * FROM wrestling_photo_refresh_operations WHERE operation_id = $1', [id])).rows[0];
      if (previous) {
        if (JSON.stringify(selection(previous.data.options)) !== JSON.stringify(selection(input))) throw fail('operation_selection_conflict');
        return report(previous);
      }
      if ((await owned.query("SELECT operation_id FROM wrestling_photo_refresh_operations WHERE status IN ('pending','running','paused') LIMIT 1")).rows.length) throw fail('operation_active');
      const planned = await plan(input, owned);
      const now = new Date(clock()).toISOString();
      const data = { options: planned.options, warnings: planned.warnings, started_at: now,
        reuse_after: new Date(clock() - maxAgeMs).toISOString(),
        people: Object.fromEntries(planned.people.map(p => [p.person_id, { status: 'pending', attempts: 0,
          last_known_good_count: p.last_known_good_count }])),
        albums: {}, resolutions: {}, counters: { steps: 0, provider_requests: 0, page_requests: 0, retries: 0 } };
      await owned.query('BEGIN');
      try {
        const row = (await owned.query(`INSERT INTO wrestling_photo_refresh_operations (operation_id, status, data)
          VALUES ($1, $2, $3::jsonb) RETURNING *`, [id, planned.people.length ? 'pending' : 'complete', JSON.stringify(data)])).rows[0];
        const store = storeFor(owned);
        for (const person of planned.people) await store.invalidate(person.person_id, { id, started_at: now });
        await owned.query('COMMIT');
        return report(row);
      } catch (error) { try { await owned.query('ROLLBACK'); } catch (_) {} throw error; }
    });
  }
  async function step(id, input = {}, { signal } = {}) {
    if (input.confirm !== true) throw fail('confirmation_required', 400);
    const size = input.batch_size ?? 1;
    if (!Number.isInteger(size) || size < 1 || size > 5 || (input.retry_failed != null && typeof input.retry_failed !== 'boolean')) throw fail('invalid_batch', 400);
    return withWrestlingPhotoRefreshGate(db, async gate => {
      const row = await read(id, gate.db), data = row.data;
      if (row.status === 'complete' || row.status === 'cancelled') return report(row);
      if (clock() - Date.parse(data.started_at) > 86400000) {
        row.status = 'failed'; data.expired = true;
        data.warnings = ['Operation expired; create a new targeted operation.']; await save(row, gate.db); return report(row);
      }
      if ((await gate.db.query("SELECT operation_id FROM wrestling_photo_refresh_operations WHERE status IN ('pending','running','paused') AND operation_id <> $1 LIMIT 1", [id])).rows.length) throw fail('operation_active');
      if (['partial', 'failed'].includes(row.status) && !input.retry_failed) return report(row);
      if (input.retry_failed) for (const value of Object.values(data.people)) if (value.status !== 'complete') {
        value.status = 'pending'; value.verified_count = null;
      }
      // Old operations lack cursors; add only diagnostic state, preserving album/resolution evidence.
      data.resolution_progress ||= {};
      data.stop_reason = '';
      row.status = 'running'; data.counters.steps += 1; await save(row, gate.db);
      const store = storeFor(gate.db, data);
      // Completed people are rechecked against source changes before continuing a paused job.
      const completedIds = Object.keys(data.people).filter(key => data.people[key].status === 'complete').map(Number);
      const currentSources = await store.readSources(completedIds);
      for (const [key, value] of Object.entries(data.people)) {
        if (value.status !== 'complete') continue;
        const current = currentSources.get(Number(key));
        if (!current || value.source_signature !== identity(current) + ':' + current.relationship_fingerprint) {
          value.status = 'pending'; value.verified_count = null;
          data.resolutions = {}; data.resolution_progress = {}; data.resolution_since = new Date(clock()).toISOString();
        }
      }
      const budget = { provider_requests: 0, page_requests: 0, retries: 0, failures: 0, candidate_not_found: 0 };
      const baseCounters = { ...data.counters };
      const checkpoint = async () => {
        for (const name of ['provider_requests', 'page_requests', 'retries', 'failures', 'candidate_not_found']) data.counters[name] = (baseCounters[name] || 0) + budget[name];
        data.stop_reason = budget.stop_reason || (budget.limit_reached ? 'request_limit' : '');
        await save(row, gate.db);
      };
      const resolutionsInFlight = new Map();
      const hooks = {
        ...gate, budget, store, resolutionSince: data.resolution_since || data.started_at,
        readAlbum: async albumId => store.readAlbum(albumId, {
          since: data.options.force_refresh || data.options.album_ids.includes(albumId) ? data.started_at : data.reuse_after
        }),
        resolve: async (key, resolve, showId) => {
          if (data.resolutions[key]) return data.resolutions[key];
          if (!resolutionsInFlight.has(key)) resolutionsInFlight.set(key, (async () => {
            gate.assertOwned();
            const progress = {
              state: null,
              initialize: async (signature, details = {}) => {
                if (!data.resolution_progress[key] || data.resolution_progress[key].signature !== signature) {
                  if (!data.resolution_progress[key] && Object.keys(data.resolution_progress).length >= 5000) {
                    budget.stop_reason = 'resolution_checkpoint_limit'; throw fail('resolution_checkpoint_limit');
                  }
                  data.resolution_progress[key] = { signature, show_id: showId, next_index: 0, attempts: [] };
                }
                progress.state = data.resolution_progress[key];
                if (Number.isInteger(details.candidate_count) && details.candidate_count >= 0 && details.candidate_count <= 140) {
                  progress.state.candidate_count = details.candidate_count;
                  progress.state.reason = details.candidate_count ? '' : 'missing_archive_metadata';
                }
              },
              record: async (index, entry, advance) => {
                gate.assertOwned();
                const state = progress.state;
                if (!state || !Number.isInteger(index) || index < 0 || index >= 140
                  || typeof entry.path !== 'string' || entry.path.length > 512 || /[?#\x00-\x1f]/.test(entry.path)
                  || !/^(Wrestling\/|\/album\/[A-Za-z0-9]+$)/.test(entry.path)
                  || !['resolved', 'candidate_not_found', 'album_not_found', 'authentication_failed', 'rate_limited', 'provider_error'].includes(entry.outcome)) {
                  budget.stop_reason = 'invalid_resolution_diagnostic'; throw fail('invalid_resolution_diagnostic');
                }
                const previous = state.attempts.findIndex(attempt => attempt.index === index);
                if (previous < 0 && Object.values(data.resolution_progress).reduce((n, value) => n + value.attempts.length, 0) >= 5000) {
                  budget.stop_reason = 'resolution_checkpoint_limit'; throw fail('resolution_checkpoint_limit');
                }
                const attempt = { index, path: entry.path, outcome: entry.outcome,
                  response_code: Number.isInteger(entry.response_code) && entry.response_code >= 100 && entry.response_code <= 599 ? entry.response_code : null };
                if (previous >= 0) state.attempts[previous] = attempt; else state.attempts.push(attempt);
                if (advance) state.next_index = index + 1;
                try { await checkpoint(); }
                catch (error) { budget.stop_reason = 'checkpoint_failed'; throw error; }
              }
            };
            const resolved = await resolve(progress);
            if (resolved?.albumId) {
              if (Object.keys(data.resolutions).length >= 5000) throw fail('resolution_checkpoint_limit');
              data.resolutions[key] = { albumId: resolved.albumId, show_id: showId, source: 'operation_checkpoint' };
              await checkpoint();
            }
            return resolved;
          })());
          return resolutionsInFlight.get(key);
        },
        albumComplete: async (albumId, photos) => {
          gate.assertOwned();
          data.albums[albumId] = await store.saveAlbum(albumId, photos);
          await checkpoint();
        }
      };
      try {
        const pending = Object.keys(data.people).filter(key => data.people[key].status === 'pending').slice(0, size);
        for (const key of pending) {
          gate.assertOwned();
          if (budget.stop_reason || budget.provider_requests >= 100 || budget.page_requests >= 50) break;
          const person = await store.readSource(Number(key)), progress = data.people[key];
          if (!person) { progress.status = 'unavailable'; progress.reason = 'person_missing'; await save(row, gate.db); continue; }
          const signature = identity(person) + ':' + person.relationship_fingerprint;
          if (progress.source_signature && progress.source_signature !== signature) {
            data.resolutions = {}; data.resolution_progress = {}; resolutionsInFlight.clear();
            data.resolution_since = hooks.resolutionSince = new Date(clock()).toISOString();
          }
          progress.source_signature = signature; progress.attempts += 1;
          await checkpoint();
          const before = Object.keys(data.albums).length;
          const beforeCandidates = Object.values(data.resolution_progress).reduce((n, value) => n + value.next_index, 0);
          const attempt = store.newAttempt();
          try {
            const outcome = await prepare(person, hooks);
            gate.assertOwned();
            if (outcome.stop_reason) outcome.result = { ...outcome.result, status: 'partial', complete: false, verified_count: null };
            const publication = await store.publish(person, attempt, outcome.result, outcome.albums);
            const capped = outcome.limited === true;
            progress.status = publication.status;
            const candidateProgress = Object.values(data.resolution_progress).reduce((n, value) => n + value.next_index, 0) > beforeCandidates;
            if (capped && !outcome.stop_reason && (Object.keys(data.albums).length > before || candidateProgress)) progress.status = 'pending';
            if (outcome.stop_reason) progress.status = 'partial';
            progress.verified_count = publication.verified_count;
            progress.last_known_good_count = publication.last_known_good_count;
            progress.known_count = publication.known_count ?? null;
            progress.known_count_at = publication.known_count_at ?? null;
            progress.known_coverage = publication.known_coverage || null;
            progress.reason = outcome.stop_reason || (capped ? 'request_limit' : publication.status === 'complete' ? ''
              : outcome.result?.missing_archive_metadata > 0 ? 'missing_archive_metadata' : 'incomplete_album_coverage');
            progress.coverage = outcome.coverage || null;
          } catch (_) {
            gate.assertOwned();
            progress.status = 'failed'; progress.verified_count = null; progress.reason = 'refresh_failed';
            await store.recordFailure(Number(key), attempt);
          }
          await checkpoint();
        }
        const states = Object.values(data.people).map(p => p.status);
        row.status = states.every(s => s === 'complete') ? 'complete' : states.includes('pending') ? 'paused'
          : states.every(s => s === 'failed') ? 'failed' : 'partial';
        await checkpoint();
        return report(row);
      } catch (_) {
        // The last durable person/album checkpoint remains resumable. A lost/aborted gate cannot write.
        return { ...report(row), status: 'interrupted', resumable: true };
      }
    }, { signal });
  }
  async function cancel(id, input) {
    if (input?.confirm !== true) throw fail('confirmation_required', 400);
    return withWrestlingPhotoRefreshGate(db, async ({ db: owned }) => {
      const row = await read(id, owned);
      if (row.status !== 'complete') { row.status = 'cancelled'; await save(row, owned); }
      return report(row);
    });
  }
  async function status(id) { return report(await read(id)); }
  async function recent() {
    return (await db.query('SELECT * FROM wrestling_photo_refresh_operations ORDER BY created_at DESC LIMIT 20')).rows.map(report);
  }
  return { plan, start, step, cancel, status, recent };
}

module.exports = { createWrestlingPeoplePhotoRefresh, withWrestlingPhotoRefreshGate, selection, report };
