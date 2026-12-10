'use strict';

const crypto = require('node:crypto');
const { guardClient, clientFailure, retryDatabaseRead } = require('./db-resilience');
const DEFINITION = 'wrestling_individual_caption_photos_v1';
const normalize = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
const imageKey = value => typeof value === 'string' && /^(?:i-)?[A-Za-z0-9]+$/.test(value.trim())
  ? value.trim().replace(/^i-/, '') : '';
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const words = value => [...new Set((Array.isArray(value) ? value : []).map(normalize).filter(Boolean))].sort();
const identity = person => hash([DEFINITION, Number(person.id), normalize(person.name), words(person.aliases), words(person.teams)]);
const fail = code => Object.assign(new Error(code), { code });
const validTime = value => value != null && Number.isFinite(Date.parse(value));
const timestamp = value => value instanceof Date ? value.getTime() : Date.parse(value);

// A conservative source fingerprint: changes anywhere in mapped show relationships mark counts stale.
// Calculated by PostgreSQL, so public reads do not transfer or scan provider photo populations.
const RELATIONSHIPS_SQL = `(SELECT md5(coalesce(jsonb_agg(s ORDER BY s.id), '[]'::jsonb)::text)
  FROM (SELECT id, show_id, show_key, promotion, date, show_date, matches FROM wrestling_shows) s)`;
// Shared attribution depends on every owner's names/aliases and team labels. This small roster
// fingerprint is an uncorrelated scalar; public reads never inspect stored photo captions.
const ATTRIBUTION_SQL = `(SELECT md5(coalesce(jsonb_agg(jsonb_build_array(id, name, aliases, teams)
  ORDER BY id), '[]'::jsonb)::text) FROM wrestling_people)`;
const ATTRIBUTION_ROSTER_SQL = `SELECT id, name, aliases, teams, ${ATTRIBUTION_SQL} AS attribution_fingerprint
  FROM wrestling_people ORDER BY id`;
const SHARED_ALBUM_IDS_SQL = 'SELECT album_id FROM wrestling_photo_album_metadata ORDER BY album_id LIMIT 1001';
const SOURCE_SQL = `SELECT p.*, ${RELATIONSHIPS_SQL} AS relationship_fingerprint FROM wrestling_people p WHERE id = $1`;
const LOAD_SQL = `SELECT c.*, to_jsonb(p) AS current_person, ${RELATIONSHIPS_SQL} AS current_relationship_fingerprint,
  CASE WHEN c.last_attempt->'known' ? 'attribution_fingerprint' THEN ${ATTRIBUTION_SQL}
    ELSE NULL END AS current_attribution_fingerprint,
  coalesce((SELECT jsonb_agg(jsonb_build_object('album_id', a.album_id, 'fingerprint', a.fingerprint, 'verified_at', a.verified_at))
    FROM wrestling_photo_album_metadata a WHERE a.album_id IN
      (SELECT entry->>'album_id' FROM jsonb_array_elements(coalesce(c.verified->'albums', '[]'::jsonb)
        || coalesce(c.last_attempt->'known'->'albums', '[]'::jsonb)) entry)), '[]'::jsonb) AS current_albums
  FROM wrestling_person_photo_counts c JOIN wrestling_people p ON p.id = c.person_id WHERE c.person_id = ANY($1::int[])`;
const ATTEMPT_SQL = `INSERT INTO wrestling_person_photo_counts (person_id, verified, last_attempt, attempt_started_at)
  VALUES ($1, $2::jsonb, $3::jsonb, $4::timestamptz)
  ON CONFLICT (person_id) DO UPDATE SET verified = coalesce(EXCLUDED.verified, wrestling_person_photo_counts.verified),
    last_attempt = EXCLUDED.last_attempt || CASE WHEN NOT (EXCLUDED.last_attempt ? 'known')
      AND wrestling_person_photo_counts.last_attempt ? 'known'
      THEN jsonb_build_object('known', wrestling_person_photo_counts.last_attempt->'known') ELSE '{}'::jsonb END,
    attempt_started_at = EXCLUDED.attempt_started_at
  WHERE wrestling_person_photo_counts.attempt_started_at <= EXCLUDED.attempt_started_at
    AND NOT (wrestling_person_photo_counts.last_attempt->>'id' = EXCLUDED.last_attempt->>'id'
      AND wrestling_person_photo_counts.last_attempt->>'status' = 'complete' AND EXCLUDED.last_attempt->>'status' <> 'complete') RETURNING *`;
const ALBUM_SQL = `INSERT INTO wrestling_photo_album_metadata (album_id, metadata, fingerprint, verified_at)
  VALUES ($1, $2::jsonb, $3, $4::timestamptz) ON CONFLICT (album_id) DO UPDATE SET
    metadata = EXCLUDED.metadata, fingerprint = EXCLUDED.fingerprint, verified_at = EXCLUDED.verified_at
  WHERE wrestling_photo_album_metadata.verified_at <= EXCLUDED.verified_at`;
const STORED_RESOLUTIONS_SQL = `SELECT DISTINCT r.key, r.value->>'albumId' AS album_id
  FROM wrestling_photo_refresh_operations o CROSS JOIN LATERAL jsonb_each(o.data->'resolutions') r
  WHERE o.data->'people'->$1->>'source_signature' = $2 AND r.key = ANY($3::text[])
  LIMIT 1001`;

function sharedIdentityTokens(person, roster) {
  const owners = new Map(), teams = new Set();
  for (const row of roster) {
    words(row.teams).forEach(token => teams.add(token));
    for (const token of new Set([normalize(row.name), ...words(row.aliases)].filter(Boolean))) {
      if (!owners.has(token)) owners.set(token, new Set());
      owners.get(token).add(Number(row.id));
    }
  }
  return new Set([normalize(person.name), ...words(person.aliases)].filter(token =>
    token && owners.get(token)?.size === 1 && owners.get(token).has(Number(person.id)) && !teams.has(token)));
}

function albumRecord(albumId, photos) {
  const coverage = photos?.aggregation;
  if (!/^[A-Za-z0-9]+$/.test(albumId) || !Array.isArray(photos) || photos.length > 1600
    || coverage?.complete !== true || coverage.status !== 'complete' || !validTime(coverage.verified_at)
    || !Number.isSafeInteger(coverage.pages) || coverage.pages < 1 || coverage.pages > 8
    || !Number.isSafeInteger(coverage.image_records) || coverage.image_records < photos.length || coverage.image_records > 1600
    || coverage.missing_identity !== 0 || coverage.missing_caption !== 0) throw fail('invalid_album_metadata');
  const records = photos.map(photo => {
    const key = imageKey(photo.image_key);
    if (!key || typeof photo.caption !== 'string') throw fail('invalid_album_metadata');
    return { image_key: key, caption: photo.caption };
  });
  const metadata = { definition: DEFINITION, photos: records, coverage: { ...coverage } };
  if (Buffer.byteLength(JSON.stringify(metadata)) > 2 * 1024 * 1024) throw fail('album_payload_limit');
  return { album_id: albumId, metadata, fingerprint: hash(records), verified_at: new Date(coverage.verified_at).toISOString() };
}

function project(row, requestedPerson, now, maxAgeMs) {
  const v = row?.verified;
  const k = row?.last_attempt?.known;
  const current = new Map((row?.current_albums || []).map(album => [album.album_id, album]));
  // A known subset is historical evidence, not a freshness/completeness claim. Source or album
  // fingerprint changes invalidate it; elapsed time alone must not erase durable partial counts.
  const knownValid = k?.definition === DEFINITION && k.person_id === Number(requestedPerson.id)
    && Number.isSafeInteger(k.photo_count) && k.photo_count >= 0 && validTime(k.calculated_at)
    && Date.parse(k.calculated_at) <= now && Array.isArray(k.albums) && k.albums.length > 0
    && k.identity_fingerprint === identity(requestedPerson) && k.identity_fingerprint === identity(row.current_person)
    && (!Object.hasOwn(k, 'attribution_fingerprint') || k.attribution_fingerprint === row.current_attribution_fingerprint)
    && k.relationship_fingerprint === row.current_relationship_fingerprint
    && k.albums.every(album => current.get(album.album_id)?.fingerprint === album.fingerprint);
  const known = { knownCount: knownValid ? k.photo_count : null, knownAt: knownValid ? k.calculated_at : null,
    knownStatus: knownValid ? 'partial' : k ? 'stale' : 'unavailable',
    knownCoverage: knownValid ? k.coverage : null, verifiedCount: null,
    lastAttemptReason: row?.last_attempt?.reason || '' };
  const valid = v?.definition === DEFINITION && v.complete === true && v.person_id === Number(requestedPerson.id)
    && Number.isSafeInteger(v.photo_count) && v.photo_count >= 0 && validTime(v.verified_at)
    && Array.isArray(v.albums) && v.albums.length > 0;
  if (!valid) return { ...known, count: knownValid ? k.photo_count : 0,
    status: knownValid ? 'partial' : 'unavailable', source: knownValid ? 'postgres_partial' : 'none', verifiedAt: null, complete: false,
    lastAttemptStatus: row?.last_attempt?.status || 'unavailable', warning: 'No verified complete individual photo count is stored.' };
  const stale = row.last_attempt?.status !== 'complete' || v.identity_fingerprint !== identity(requestedPerson)
    || v.identity_fingerprint !== identity(row.current_person) || v.relationship_fingerprint !== row.current_relationship_fingerprint
    || now - Date.parse(v.verified_at) > maxAgeMs || Date.parse(v.verified_at) > now
    || v.albums.some(album => current.get(album.album_id)?.fingerprint !== album.fingerprint
      || !validTime(album.verified_at) || now - Date.parse(album.verified_at) > maxAgeMs || Date.parse(album.verified_at) > now);
  return { ...known, verifiedCount: v.photo_count, count: v.photo_count, status: stale ? 'stale' : 'complete', source: 'postgres_verified',
    verifiedAt: v.verified_at, complete: !stale, lastAttemptStatus: row.last_attempt?.status || 'unavailable',
    coverage: { album_count: v.albums.length, scope: 'resolved_match_albums_of_related_shows' },
    warning: stale ? 'Last-known-good count; current relationship, album freshness, or refresh verification is incomplete.' : '' };
}

function createWrestlingPeoplePhotoStore({ db, maxAgeMs = 600000, clock = Date.now, evidenceSince = null }) {
  const acceptableAge = time => validTime(time) && timestamp(time) <= clock() &&
    (clock() - timestamp(time) <= maxAgeMs || (validTime(evidenceSince) && timestamp(time) >= timestamp(evidenceSince)
      && clock() - timestamp(evidenceSince) <= 86400000));
  async function readSource(id, client = db) {
    return (await client.query(SOURCE_SQL, [id])).rows[0] || null;
  }
  async function readSources(ids) {
    if (!ids.length) return new Map();
    const result = await db.query(`SELECT p.*, ${RELATIONSHIPS_SQL} AS relationship_fingerprint
      FROM wrestling_people p WHERE id = ANY($1::int[])`, [ids]);
    return new Map(result.rows.map(person => [Number(person.id), person]));
  }
  async function read(people) {
    if (!people.length) return new Map();
    const result = await retryDatabaseRead(() => db.query(LOAD_SQL, [people.map(person => Number(person.id))]));
    const rows = new Map(result.rows.map(row => [Number(row.person_id), row]));
    return new Map(people.map(person => [Number(person.id), project(rows.get(Number(person.id)), person, clock(), maxAgeMs)]));
  }
  async function readAlbum(albumId, { since = null } = {}) {
    const row = (await retryDatabaseRead(() => db.query('SELECT * FROM wrestling_photo_album_metadata WHERE album_id = $1', [albumId]))).rows[0];
    if (!row || row.metadata?.definition !== DEFINITION || !acceptableAge(row.verified_at)
      || (since && timestamp(row.verified_at) < timestamp(since))) return null;
    const photos = row.metadata.photos;
    if (!Array.isArray(photos)) return null;
    Object.defineProperty(photos, 'aggregation', { value: { ...row.metadata.coverage, verified_at: new Date(row.verified_at).toISOString() }, configurable: true });
    try { if (albumRecord(albumId, photos).fingerprint !== row.fingerprint) return null; }
    catch (_) { return null; }
    return photos;
  }
  function newAttempt() {
    return { id: crypto.randomUUID(), started_at: new Date(clock()).toISOString() };
  }
  async function saveAlbum(albumId, photos) {
    const album = albumRecord(albumId, photos);
    await db.query(ALBUM_SQL, [album.album_id, JSON.stringify(album.metadata), album.fingerprint, album.verified_at]);
    return { album_id: album.album_id, fingerprint: album.fingerprint, verified_at: album.verified_at,
      pages: album.metadata.coverage.pages, image_records: album.metadata.coverage.image_records };
  }
  async function invalidate(personId, attempt) {
    await db.query(ATTEMPT_SQL, [personId, null, JSON.stringify({ ...attempt, status: 'partial', reason: 'explicit_refresh_pending' }), attempt.started_at]);
  }
  async function recordFailure(personId, attempt, reason = 'refresh_failed') {
    const last = { ...attempt, status: 'failed', reason, finished_at: new Date(clock()).toISOString() };
    await db.query(ATTEMPT_SQL, [personId, null, JSON.stringify(last), attempt.started_at]);
  }
  // Provider-free publication: this store imports only crypto and database safety helpers.
  // Shared captions establish only known subsets; individual coverage still owns verification.
  async function publishStored(person, resolutionKeys) {
    if (!Array.isArray(resolutionKeys) || resolutionKeys.length > 500
      || resolutionKeys.some(key => !/^[a-f0-9]{64}$/.test(key))) throw fail('stored_publication_limit');
    const keys = [...new Set(resolutionKeys)].sort();
    const attempt = newAttempt();
    const client = guardClient(await db.connect());
    let committed = false, publicationError, expected, output;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '2s'");
      await client.query('LOCK TABLE wrestling_people, wrestling_shows IN SHARE MODE');
      const currentPerson = await readSource(person.id, client);
      if (!currentPerson || identity(currentPerson) !== identity(person)
        || currentPerson.relationship_fingerprint !== person.relationship_fingerprint) throw fail('source_changed');
      const previous = (await client.query(LOAD_SQL, [[person.id]])).rows[0];
      const existing = project(previous, person, clock(), maxAgeMs);
      // A valid complete count (including zero) needs no partial replacement or new timestamp.
      if (existing.status === 'complete') {
        output = { person_id: person.id, status: 'complete', verified_count: existing.count,
          verified_at: existing.verifiedAt, unchanged: true, provider_requests: 0 };
      } else {
        const resolutions = (await client.query(STORED_RESOLUTIONS_SQL,
          [String(person.id), identity(person) + ':' + person.relationship_fingerprint, keys])).rows;
        if (resolutions.length > 1000) throw fail('stored_publication_limit');
        const candidates = new Map();
        for (const row of resolutions) {
          if (!keys.includes(row.key)) continue;
          if (!candidates.has(row.key)) candidates.set(row.key, new Set());
          candidates.get(row.key).add(row.album_id);
        }
        const resolvedIds = [...new Set([...candidates.values()].filter(values => values.size === 1)
          .map(values => [...values][0]).filter(id => typeof id === 'string' && /^[A-Za-z0-9]+$/.test(id)))].sort();
        const roster = (await client.query(ATTRIBUTION_ROSTER_SQL)).rows;
        const attributionFingerprint = roster[0]?.attribution_fingerprint;
        if (!attributionFingerprint) throw fail('source_changed');
        const ids = (await client.query(SHARED_ALBUM_IDS_SQL)).rows.map(row => row.album_id);
        if (ids.length > 1000) throw fail('stored_publication_limit');
        const matched = new Set(), albums = [], contributingAlbums = [];
        const tokens = sharedIdentityTokens(person, roster);
        let records = 0, staleAlbums = 0;
        // Read one bounded album at a time; do not load the whole archive into memory.
        for (const id of ids) {
          const row = (await client.query('SELECT * FROM wrestling_photo_album_metadata WHERE album_id = $1 FOR SHARE', [id])).rows[0];
          if (!row || row.metadata?.definition !== DEFINITION || !validTime(row.verified_at)
            || timestamp(row.verified_at) > clock()) continue;
          const photos = row.metadata.photos;
          if (!Array.isArray(photos)) continue;
          Object.defineProperty(photos, 'aggregation', { value: { ...row.metadata.coverage,
            verified_at: new Date(row.verified_at).toISOString() }, configurable: true });
          let album;
          try { album = albumRecord(id, photos); } catch (_) { continue; }
          if (album.fingerprint !== row.fingerprint) continue;
          records += album.metadata.coverage.image_records;
          if (records > 200000) throw fail('stored_publication_limit');
          if (!acceptableAge(row.verified_at)) staleAlbums++;
          albums.push({ album_id: id, fingerprint: album.fingerprint, verified_at: album.verified_at,
            pages: album.metadata.coverage.pages, image_records: album.metadata.coverage.image_records });
          let contributes = false;
          album.metadata.photos.forEach(photo => {
            if (photo.caption.split(';').map(normalize).some(token => tokens.has(token))) {
              matched.add(photo.image_key); contributes = true;
            }
          });
          if (contributes) contributingAlbums.push(albums[albums.length - 1]);
        }
        const resolvedKeys = [...candidates.values()].filter(values => values.size === 1
          && albums.some(album => album.album_id === [...values][0])).length;
        const coverage = { complete_album_count: albums.length, resolved_album_count: resolvedIds.length,
          shared_album_count: albums.length,
          candidate_count: keys.length, unresolved_albums: keys.length - resolvedKeys,
          missing_stored_albums: resolvedIds.filter(id => !albums.some(album => album.album_id === id)).length,
          stale_album_count: staleAlbums,
          provider_failures: 0, image_records: records, scope: 'shared_stored_album_captions',
          attribution: 'unique_exact_name_or_alias_v1',
          mode: 'stored_metadata_only', historical: true };
        const evidence = { definition: DEFINITION, person_id: Number(person.id), photo_count: matched.size,
          identity_fingerprint: identity(person), attribution_fingerprint: attributionFingerprint,
          // Public reads validate only albums supporting this person's positive subset.
          relationship_fingerprint: person.relationship_fingerprint, albums: contributingAlbums, coverage };
        const fingerprint = hash(evidence);
        const unchanged = previous?.last_attempt?.publication_fingerprint === fingerprint;
        expected = unchanged ? previous.last_attempt : { ...attempt, finished_at: attempt.started_at,
          status: matched.size > 0 ? 'partial' : 'unavailable', reason: 'stored_metadata_only',
          publication_fingerprint: fingerprint,
          // An incomplete zero is not evidence of an empty archive.
          known: matched.size > 0 ? { ...evidence, calculated_at:
            existing.knownCount === matched.size ? existing.knownAt : attempt.started_at } : null };
        if (!unchanged) {
          const saved = await client.query(ATTEMPT_SQL, [person.id, null, JSON.stringify(expected), attempt.started_at]);
          if (!saved.rows.length) throw fail('superseded_attempt');
        }
        output = { person_id: person.id, status: expected.status, known_count: expected.known?.photo_count ?? null,
          known_count_at: expected.known?.calculated_at ?? null, known_coverage: coverage,
          last_known_good_count: previous?.verified?.photo_count ?? null, unchanged, provider_requests: 0 };
      }
      await client.query('COMMIT'); committed = true;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      publicationError = error;
    } finally {
      client.release(clientFailure(client) || (!committed ? new Error('publication_failed') : undefined));
    }
    if (expected) {
      // Read-back also reconciles a lost COMMIT acknowledgement without replaying a write.
      const persisted = (await retryDatabaseRead(() => db.query('SELECT * FROM wrestling_person_photo_counts WHERE person_id = $1', [person.id]))).rows[0];
      if (hash(persisted?.last_attempt || null) !== hash(expected)) throw publicationError || fail('publication_readback_failed');
    } else if (publicationError) throw publicationError;
    return output;
  }
  async function publish(person, attempt, result, albumPhotos) {
    const albums = [...albumPhotos].filter(([, photos]) => photos.aggregation?.complete)
      .map(([id, photos]) => albumRecord(id, photos)).sort((a, b) => a.album_id.localeCompare(b.album_id));
    const byId = new Map(albums.map(album => [album.album_id, album]));
    const ids = [...new Set(result?.album_ids || [])].sort();
    let verified = null;
    const last = { ...attempt, finished_at: new Date(clock()).toISOString(),
      status: ['complete', 'partial', 'failed', 'unavailable'].includes(result?.status) ? result.status : 'failed',
      reason: result?.complete ? '' : result?.provider_failures > 0 ? 'provider_failure'
        : result?.missing_archive_metadata > 0 ? 'missing_archive_metadata' : 'album_coverage_incomplete' };
    const client = guardClient(await db.connect());
    let committed = false;
    let publicationError;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '2s'");
      // Short publication-only lock. No checked-out connection or transaction during provider work.
      await client.query('LOCK TABLE wrestling_people, wrestling_shows IN SHARE MODE');
      const current = await readSource(person.id, client);
      if (!current || identity(current) !== identity(person) || current.relationship_fingerprint !== person.relationship_fingerprint) {
        last.status = 'partial'; last.reason = 'source_changed';
      } else if (Number(result?.person_id) === Number(person.id)) {
        const knownIds = ids.filter(id => byId.has(id) && acceptableAge(byId.get(id).verified_at));
        const tokens = new Set([normalize(person.name), ...words(person.aliases)]);
        const matched = new Set();
        knownIds.forEach(id => byId.get(id).metadata.photos.forEach(photo => {
          if (photo.caption.split(';').map(normalize).some(token => tokens.has(token))) matched.add(photo.image_key);
        }));
        const evidence = { definition: DEFINITION, person_id: Number(person.id), photo_count: matched.size,
          identity_fingerprint: identity(person), relationship_fingerprint: person.relationship_fingerprint,
          albums: knownIds.map(id => {
            const album = byId.get(id);
            return { album_id: id, fingerprint: album.fingerprint, verified_at: album.verified_at,
              pages: album.metadata.coverage.pages, image_records: album.metadata.coverage.image_records };
          }) };
        if (knownIds.length) last.known = { ...evidence, calculated_at: last.finished_at,
          coverage: { complete_album_count: knownIds.length, resolved_album_count: ids.length,
            missing_archive_metadata: Number.isSafeInteger(result.missing_archive_metadata) ? result.missing_archive_metadata : 0,
            unresolved_albums: Number.isSafeInteger(result.unresolved_albums) ? result.unresolved_albums : null,
            provider_failures: Number.isSafeInteger(result.provider_failures) ? result.provider_failures : 0,
            scope: 'resolved_match_albums_of_related_shows' } };
        if (result.complete === true && result.status === 'complete' && ids.length && knownIds.length === ids.length) {
          if (matched.size !== result.verified_count) throw fail('count_verification_mismatch');
          verified = { ...evidence, complete: true, verified_at: last.finished_at };
        }
      }
      if (!verified && last.status === 'complete') {
        last.status = 'partial'; last.reason = 'album_coverage_incomplete';
      }
      // Fence older attempts before modifying shared metadata. A losing attempt is rolled back.
      const saved = await client.query(ATTEMPT_SQL, [person.id, verified && JSON.stringify(verified), JSON.stringify(last), attempt.started_at]);
      if (!saved.rows.length) throw fail('superseded_attempt');
      for (const album of albums) await client.query(ALBUM_SQL, [album.album_id, JSON.stringify(album.metadata), album.fingerprint, album.verified_at]);
      if (verified || last.known) {
        const evidenceIds = (verified || last.known).albums.map(album => album.album_id);
        const currentAlbums = await client.query('SELECT album_id, fingerprint FROM wrestling_photo_album_metadata WHERE album_id = ANY($1::text[])', [evidenceIds]);
        const fingerprints = new Map(currentAlbums.rows.map(album => [album.album_id, album.fingerprint]));
        if (evidenceIds.some(id => fingerprints.get(id) !== byId.get(id).fingerprint)) throw fail('album_changed_before_publication');
      }
      await client.query('COMMIT');
      committed = true;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) { /* Discard failed connections below. */ }
      publicationError = error;
    } finally {
      client.release(clientFailure(client) || (!committed ? new Error('publication_failed') : undefined));
    }
    // A lost COMMIT acknowledgement is reconciled with a fresh connection, never blindly replayed.
    let persisted;
    try { persisted = (await retryDatabaseRead(() => db.query('SELECT * FROM wrestling_person_photo_counts WHERE person_id = $1', [person.id]))).rows[0]; }
    catch (error) { throw publicationError || error; }
    if (persisted?.last_attempt?.id !== attempt.id || hash(persisted.verified) !== hash(verified || persisted.verified)
      || (last.known && hash(persisted.last_attempt.known) !== hash(last.known))) throw fail('publication_readback_failed');
    return { status: last.status, verified_count: verified?.photo_count ?? null, verified_at: verified?.verified_at ?? null,
      known_count: last.known?.photo_count ?? null, known_count_at: last.known?.calculated_at ?? null,
      known_coverage: last.known?.coverage ?? null,
      last_known_good_count: persisted.verified?.photo_count ?? null, albums_persisted: albums.length };
  }
  return { read, readAlbum, readSource, readSources, publish, publishStored, newAttempt, recordFailure, saveAlbum, invalidate };
}

module.exports = { createWrestlingPeoplePhotoStore, identity, albumRecord, project, DEFINITION,
  SOURCE_SQL, LOAD_SQL, ATTEMPT_SQL, ALBUM_SQL, STORED_RESOLUTIONS_SQL, ATTRIBUTION_ROSTER_SQL, SHARED_ALBUM_IDS_SQL };
