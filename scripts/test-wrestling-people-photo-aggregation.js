'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { AsyncLocalStorage } = require('node:async_hooks');

// Exercise production helpers with provider/relationship fixtures, without starting a server or DB.
const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function functionSource(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.notEqual(start, -1, name);
  const rest = source.slice(start);
  return rest.slice(0, rest.indexOf('\n}') + 2);
}
const person = { id: 61, name: 'Alec Price', aliases: ['The Prize City OG'], teams: ['Bustah and the Brain'] };
const image = (key, caption = 'Alec Price', extra = {}) => ({ Image: { ImageKey: key, Caption: caption, ...extra } });
const page = (images, total = images.length, start = 1, next = false) => ({ Response: {
  AlbumImage: images, Pages: { Total: total, Start: start, Count: images.length, ...(next ? { NextPage: 'next' } : {}) }
} });
const matchRow = (album = 'A', show = 1) => ({ show_id: show, match: { album_id: album, participants: ['Alec Price'] } });
function harness(provider = () => page([]), overrides = {}) {
  const calls = [];
  const ctx = vm.createContext({
    Map, Set, Date, console, URL, encodeURIComponent, setTimeout, crypto: require('node:crypto'),
    wrestlingPeopleAggregationStorage: new AsyncLocalStorage(),
    wrestlingPeoplePhotoAggregationPersonCache: new Map(),
    wrestlingPeoplePhotoAggregationAlbumPhotosCache: new Map(),
    wrestlingPeoplePhotoAggregationAlbumPhotosInFlight: new Map(),
    smugWrestlingAlbumIdCache: new Map(),
    WRESTLING_PEOPLE_PHOTO_COUNT_CACHE_TTL_MS: 60000, SMUG_WRESTLING_MATCH_PHOTOS_CACHE_TTL_MS: 60000,
    SMUG_WRESTLING_MATCH_PHOTOS_MAX_PAGES: 8, SMUG_WRESTLING_MATCH_PHOTOS_PAGE_LIMIT: 200,
    WRESTLING_PEOPLE_PHOTO_COUNT_MAX_MATCH_ALBUMS: 500, SMUG_REQUEST_CONCURRENCY: 2,
    SMUG_REQUEST_RETRIES: 2, SMUG_RETRY_DELAY_MS: 0, SMUG_USER_AGENT: 'fixture',
    isSmugMugConfigured: () => true, getActiveWrestlingPeopleRequestTrace: () => null,
    getSmugSafeEndpointLabel: () => 'redacted', normalizeSmugEndpoint: (value) => value,
    buildSmugApiUrl: (value) => value,
    fetch: async (endpoint) => {
      calls.push(endpoint);
      const result = await provider(endpoint, calls.length);
      return result.httpStatus ? { ok: false, status: result.httpStatus, text: async () => 'private provider text', headers: { get: () => null } }
        : { ok: true, json: async () => result };
    },
    buildSmugAlbumPhotoItem: (raw) => ({ image_key: raw.Image?.ImageKey || '', caption: raw.Image?.Caption || raw.Caption || '', thumbnail_url: 'fixture' }),
    getSmugImageKeywordValues: () => [], toIntegerCount: (value) => Math.max(0, Math.floor(Number(value) || 0)),
    splitWrestlingSemicolonList: (value) => String(value || '').split(';').filter(Boolean),
    getWrestlingPeoplePhotoAggregationTextArray: (value) => Array.isArray(value) ? value : [],
    buildWrestlingPeoplePhotoAggregationLookupEntries: (_name, rows) => rows.flatMap((row) => [row.name, ...row.aliases, ...row.teams]).map((name) => ({ key: name.toLowerCase() })),
    getWrestlingPeoplePhotoAggregationMatchedMatches: async () => [matchRow()],
    getWrestlingPeoplePhotoAggregationShowMatchRowsForMatchedEvents: async () => [matchRow()],
    getWrestlingPeoplePhotoAggregationShowIdentity: (row) => String(row.show_id),
    doesWrestlingPeoplePhotoAggregationMatchRowMatchLookupEntries: () => true,
    buildWrestlingPeoplePhotoAggregationMatchContext: () => ({}),
    resolveSmugWrestlingMatchAlbum: async (match) => ({ albumId: match.album_id }),
    ...overrides
  });
  const names = [
    'createWrestlingPeopleAggregationScope', 'consumeWrestlingPeopleAggregationRequest', 'assertWrestlingPeopleAggregationRunning',
    'recordWrestlingPeopleProviderFailure', 'fetchSmugJson', 'isSmugRateLimitStatus',
    'canonicalWrestlingArchiveImageKey', 'getSmugNestedField', 'getSmugAlbumImages', 'hasSmugNextPage', 'mapWithConcurrency', 'setCachedSmugWrestlingAlbumId',
    'normalizeWrestlingPersonExactMatchKey', 'getWrestlingPersonPhotoMatchKeys', 'getWrestlingCaptionTokenKeys',
    'getWrestlingPeoplePhotoAggregationPhotoKey', 'createWrestlingPeoplePhotoAggregationMatchersForRows',
    'getWrestlingPeoplePhotoAggregationPersonCacheKey', 'getCachedWrestlingPeoplePhotoAggregationPersonCount',
    'setCachedWrestlingPeoplePhotoAggregationPersonCount', 'getCachedWrestlingPeoplePhotoAggregationAlbumPhotos',
    'setCachedWrestlingPeoplePhotoAggregationAlbumPhotos', 'fetchWrestlingPeoplePhotoAggregationAlbumPhotos',
    'addWrestlingPeoplePagePhotoAggregationMatch', 'buildWrestlingPeoplePagePhotoAggregation',
    'buildWrestlingPeopleCachedPhotoAggregation', 'buildWrestlingPersonDbApiItem', 'prepareWrestlingPhotoRefreshPerson'
  ];
  vm.runInContext(names.map(functionSource).join('\n'), ctx);
  return { ctx, calls, album: (id = 'A') => ctx.fetchWrestlingPeoplePhotoAggregationAlbumPhotos(id),
    people: (rows = [person]) => ctx.buildWrestlingPeoplePagePhotoAggregation(rows) };
}

test('B4 adapter shares persisted albums, resolver checkpoints and request budget across people', async () => {
  const f = harness(() => page([image('A')], 1));
  const albums = new Map(), resolved = new Map();
  let resolutionCalls = 0;
  const hooks = { budget: { provider_requests: 0, page_requests: 0, retries: 0, failures: 0 }, assertOwned() {},
    readAlbum: async id => albums.get(id) || null,
    albumComplete: async (id, photos) => { albums.set(id, photos); },
    resolve: async (key, resolve) => {
      if (!resolved.has(key)) { resolutionCalls++; resolved.set(key, await resolve()); }
      return resolved.get(key);
    } };
  const first = await f.ctx.prepareWrestlingPhotoRefreshPerson(person, hooks);
  assert.equal(first.result.verified_count, 1); assert.equal(albums.size, 1);
  f.ctx.wrestlingPeoplePhotoAggregationAlbumPhotosCache.clear();
  const second = await f.ctx.prepareWrestlingPhotoRefreshPerson({ ...person, id: 62 }, hooks);
  assert.equal(second.result.verified_count, 1); assert.equal(f.calls.length, 1);
  assert.equal(hooks.budget.provider_requests, 1); assert.equal(resolutionCalls, 1);
  hooks.budget.provider_requests = 100;
  albums.clear();
  const capped = await f.ctx.prepareWrestlingPhotoRefreshPerson(person, hooks);
  assert.equal(capped.limited, true); assert.notEqual(capped.result.status, 'complete');
  assert.equal(f.calls.length, 1);
});

test('B4 durable refresh boundary overrides warm metadata, and failed checkpoint is not complete', async () => {
  const f = harness(() => page([image('A')], 1));
  await f.album();
  const scope = f.ctx.createWrestlingPeopleAggregationScope();
  scope.readAlbum = async () => null; scope.assertOwned = () => {};
  scope.albumComplete = async () => { throw Error('synthetic checkpoint failure'); };
  const value = await f.ctx.wrestlingPeopleAggregationStorage.run(scope, () => f.album());
  assert.equal(f.calls.length, 2); assert.equal(value.aggregation.status, 'partial');
  assert.equal(value.aggregation.complete, false);
});

test('B4 abort signal forbids new provider calls', async () => {
  const f = harness();
  const controller = new AbortController(); controller.abort();
  const scope = f.ctx.createWrestlingPeopleAggregationScope(); scope.signal = controller.signal;
  const value = await f.ctx.wrestlingPeopleAggregationStorage.run(scope, () => f.album());
  assert.equal(f.calls.length, 0); assert.equal(scope.provider_requests, 0);
  assert.equal(value.aggregation.status, 'failed');
});

for (const total of [0, 200, 216, 235, 400]) {
  test(`complete enumeration: ${total} images, including exact page boundaries`, async () => {
    const f = harness((endpoint) => {
      const start = Number(new URL(endpoint, 'https://fixture.invalid').searchParams.get('start'));
      const size = Math.min(200, Math.max(0, total - start + 1));
      return page(Array.from({ length: size }, (_, i) => image(`K${start + i}`)), total, start, start + size <= total);
    });
    const photos = await f.album();
    assert.equal(photos.length, total);
    assert.equal(photos.aggregation.complete, true);
    assert.equal(f.calls.length, Math.max(1, Math.ceil(total / 200)));
    assert.equal(await f.album(), photos);
    assert.equal(f.calls.length, Math.max(1, Math.ceil(total / 200)));
  });
}

test('shared albums/in-flight data reused across people; global identity dedup; team-only excluded', async () => {
  const f = harness((url) => page(url.includes('/A!')
    ? [image('i-AbC'), image('Alias', ' The   Prize City OG '), image('Team', 'Bustah and the Brain'), image('Other', 'Bob Rox')]
    : [image('AbC'), image('Other', 'Bob Rox')]), {
    getWrestlingPeoplePhotoAggregationShowMatchRowsForMatchedEvents: async () => [matchRow('A'), matchRow('A'), matchRow('B')]
  });
  const [a, b] = await Promise.all([f.album(), f.album()]);
  assert.equal(a, b);
  const result = await f.people();
  assert.equal(result.counts.get('alec price'), 2);
  assert.equal(result.summary.people[0].verified_count, 2);
  assert.equal(result.summary.people[0].observed_team_only_count, 1);
  assert.equal(result.summary.people[0].duplicate_image_records, 2);
  assert.equal(f.calls.length, 2);
  const other = await f.people([{ id: 2, name: 'Bob Rox', aliases: [], teams: [] }]);
  assert.equal(other.counts.get('bob rox'), 1);
  assert.equal(f.calls.length, 2);
});

test('only semicolons delimit names; exact alias matching; stable identity is case-sensitive', async () => {
  const f = harness(() => page([image('A', 'alec   price'), image('a', 'The Prize City OG'),
    image('B', 'Alec Price, Bob Rox'), image('C', 'Alec Price-Bob Rox'), image('D', 'Alec Price; Bob Rox'),
    image('E', 'Alec'), image('Video', 'Alec Price', { IsVideo: true })]));
  const r = await f.people();
  assert.equal(r.counts.get('alec price'), 3);
  assert.equal(r.meta.get('alec price').status, 'complete');
});

test('explicit empty captions and complete empty albums allow verified zero', async () => {
  for (const images of [[], [image('A', '')], [image('A', 'Bustah and the Brain')]]) {
    const f = harness(() => page(images));
    const r = await f.people();
    assert.equal(r.counts.get('alec price'), 0);
    assert.equal(r.meta.get('alec price').status, 'complete');
    assert.equal(r.summary.people[0].verified_count, 0);
  }
});

test('missing identity/caption metadata cannot become a confirmed zero or use record ID', async () => {
  for (const raw of [{ Image: { ImageKey: 'A' } }, { Image: { id: 'A', Caption: 'Alec Price' } }]) {
    const f = harness(() => page([raw]));
    const r = await f.people();
    assert.equal(r.meta.get('alec price').status, 'partial');
    assert.equal(r.meta.get('alec price').source, 'none');
    assert.equal(r.summary.people[0].verified_count, null);
    assert.equal(f.ctx.wrestlingPeoplePhotoAggregationAlbumPhotosCache.size, 0);
  }
});

for (const [label, provider, overrides] of [
  ['missing pagination', () => ({ Response: { AlbumImage: [image('A')] } }), {}],
  ['missing second page', (_, n) => n === 1 ? page([image('A')], 2) : page([], 2, 2), {}],
  ['provider failure', () => { throw Error('private secret'); }, {}],
  ['repeated page', (_, n) => page([image('A')], 3, n), {}],
  ['changing total', (_, n) => page([image(`K${n}`)], n + 2, n), {}],
  ['overlapping pages', (_, n) => page(n === 1 ? [image('A'), image('B')] : [image('B'), image('C')], 4, n === 1 ? 1 : 3), {}],
  ['invalid total', () => page([], false), {}],
  ['page cap', () => page([image('A')], 2), { SMUG_WRESTLING_MATCH_PHOTOS_MAX_PAGES: 1 }],
  ['wrong start', () => page([image('A')], 1, 2), {}],
  ['incorrect count', () => ({ Response: { AlbumImage: [image('A')], Pages: { Total: 1, Start: 1, Count: 2 } } }), {}]
]) {
  test(`${label} remains incomplete and does not poison the album cache`, async () => {
    const f = harness(provider, overrides);
    const r = await f.people();
    assert.notEqual(r.meta.get('alec price').status, 'complete');
    assert.equal(r.meta.get('alec price').source, 'none');
    assert.equal(r.summary.people[0].verified_count, null);
    assert.equal(f.ctx.wrestlingPeoplePhotoAggregationAlbumPhotosCache.size, 0);
    assert.equal(f.ctx.wrestlingPeoplePhotoAggregationAlbumPhotosInFlight.size, 0);
    assert.ok(!JSON.stringify(r.summary).includes('private'));
  });
}

test('failed albums are memoized within one diagnostic, recoverable on explicit next attempt', async () => {
  const f = harness((_, n) => { if (n === 1) throw Error('failure'); return page([image('A')]); });
  const scope = f.ctx.createWrestlingPeopleAggregationScope();
  await f.ctx.wrestlingPeopleAggregationStorage.run(scope, async () => {
    assert.equal((await f.album()).aggregation.status, 'failed');
    assert.equal((await f.album()).aggregation.status, 'failed');
  });
  assert.equal(f.calls.length, 1);
  assert.equal((await f.people()).counts.get('alec price'), 1);
  assert.equal(f.calls.length, 2);
});

test('unresolved albums and DB lookup failures never publish verified zero', async () => {
  for (const overrides of [
    { resolveSmugWrestlingMatchAlbum: async () => ({ albumId: '' }) },
    { resolveSmugWrestlingMatchAlbum: async () => ({ source: 'error' }) },
    { getWrestlingPeoplePhotoAggregationMatchedMatches: async (_, warnings) => { warnings.push('DB unavailable'); return []; } },
    { getWrestlingPeoplePhotoAggregationMatchedMatches: async () => [], getWrestlingPeoplePhotoAggregationShowMatchRowsForMatchedEvents: async () => [] }
  ]) {
    const f = harness(() => page([]), overrides);
    const r = await f.people();
    assert.notEqual(r.summary.status, 'complete');
    assert.equal(r.summary.people[0].verified_count, null);
  }
});

test('provider/page limits include retries, resolution calls, and concurrent work', async () => {
  const f = harness(() => ({ httpStatus: 429 }));
  const scope = f.ctx.createWrestlingPeopleAggregationScope();
  scope.limits.provider_requests = 3;
  scope.limits.page_requests = 2;
  await f.ctx.wrestlingPeopleAggregationStorage.run(scope, async () => {
    const results = await Promise.allSettled([f.ctx.fetchSmugJson('/album/A!images'), f.ctx.fetchSmugJson('/album/B!images')]);
    assert.ok(results.every((r) => r.status === 'rejected'));
    assert.equal(f.calls.length, 2);
    await assert.rejects(f.ctx.fetchSmugJson('/folder/path'), /limit reached/);
    await assert.rejects(f.ctx.fetchSmugJson('/folder/path'), /limit reached/);
  });
  // Once either execution budget is exhausted, even a different request kind must stop.
  assert.equal(scope.provider_requests, 2);
  assert.equal(scope.page_requests, 2);
});

test('one retry maximum within aggregation; unrelated provider requests retain configured retries', async () => {
  const f = harness(() => ({ httpStatus: 429 }));
  const scope = f.ctx.createWrestlingPeopleAggregationScope();
  await f.ctx.wrestlingPeopleAggregationStorage.run(scope, async () => {
    await assert.rejects(f.ctx.fetchSmugJson('/album/A!images'), /429/);
  });
  assert.equal(f.calls.length, 2);
  assert.equal(scope.retries, 1);
  await assert.rejects(f.ctx.fetchSmugJson('/album/A!images'), /429/);
  assert.equal(f.calls.length, 5);
});

test('public cache reads preserve response/appearance counts and never trigger a provider scan', async () => {
  const f = harness(() => page([image('A')]));
  const cold = f.ctx.buildWrestlingPeopleCachedPhotoAggregation([person]);
  assert.equal(cold.meta.get('alec price').source, 'none');
  assert.equal(f.calls.length, 0);
  await f.people();
  f.ctx.isSmugMugConfigured = () => false;
  const warm = f.ctx.buildWrestlingPeopleCachedPhotoAggregation([person]);
  const item = f.ctx.buildWrestlingPersonDbApiItem(person, new Map([['alec price', { event_count: 19, match_count: 25 }]]), warm.counts, warm.meta);
  assert.equal(item.photo_count, 1);
  assert.equal(item.photo_count_status, 'complete');
  assert.equal(item.event_count, 19);
  assert.equal(item.match_count, 25);
  assert.deepEqual(item.aliases, person.aliases);
  assert.deepEqual(item.teams, person.teams);
  assert.equal(f.calls.length, 1);
  assert.equal(f.ctx.buildWrestlingPeopleCachedPhotoAggregation([person]).counts.get('alec price'), 1);
  assert.doesNotMatch(functionSource('handleWrestlingPeopleDbRequest'), /await buildWrestlingPeoplePagePhotoAggregation/);
});

test('partial cache reads remain unavailable; expiry and aliases invalidate count cache', async () => {
  const f = harness(() => { throw Error('failed'); });
  await f.people();
  const cached = f.ctx.buildWrestlingPeopleCachedPhotoAggregation([person]);
  assert.equal(cached.meta.get('alec price').source, 'none');
  assert.equal(cached.meta.get('alec price').status, 'failed');
  assert.equal(f.calls.length, 1);
  for (const value of f.ctx.wrestlingPeoplePhotoAggregationPersonCache.values()) value.fetchedAt = 0;
  assert.equal(f.ctx.buildWrestlingPeopleCachedPhotoAggregation([person]).meta.get('alec price').status, 'unavailable');
  assert.equal(f.ctx.buildWrestlingPeopleCachedPhotoAggregation([{ ...person, aliases: ['New alias'] }]).meta.get('alec price').source, 'none');
});

test('incomplete person does not invalidate another person with independent complete coverage', async () => {
  const other = { id: 2, name: 'Bob Rox', aliases: [], teams: [] };
  const matches = [matchRow('A', 1), matchRow('B', 2)];
  const f = harness((url) => { if (url.includes('/A!')) throw Error('failure'); return page([image('B', 'Bob Rox')]); }, {
    getWrestlingPeoplePhotoAggregationMatchedMatches: async () => matches,
    getWrestlingPeoplePhotoAggregationShowMatchRowsForMatchedEvents: async () => matches,
    doesWrestlingPeoplePhotoAggregationMatchRowMatchLookupEntries: (row, entries) => row.show_id === (entries[0].key === 'alec price' ? 1 : 2)
  });
  const r = await f.people([person, other]);
  assert.equal(r.meta.get('alec price').status, 'failed');
  assert.equal(r.meta.get('bob rox').status, 'complete');
  assert.equal(r.counts.get('bob rox'), 1);
  assert.equal(r.summary.status, 'partial');
});

test('bounded diagnostics do not poison the shared gallery resolution cache', async () => {
  const f = harness();
  await f.ctx.wrestlingPeopleAggregationStorage.run(f.ctx.createWrestlingPeopleAggregationScope(), async () => {
    f.ctx.setCachedSmugWrestlingAlbumId('failed-path', '');
    f.ctx.setCachedSmugWrestlingAlbumId('good-path', 'A');
  });
  assert.equal(f.ctx.smugWrestlingAlbumIdCache.has('failed-path'), false);
  assert.equal(f.ctx.smugWrestlingAlbumIdCache.get('good-path').albumId, 'A');
  f.ctx.setCachedSmugWrestlingAlbumId('normal-gallery-negative', '');
  assert.equal(f.ctx.smugWrestlingAlbumIdCache.has('normal-gallery-negative'), true);
});

test('match cap stays partial and unconfigured provider stays unavailable', async () => {
  const f = harness(() => page([image('A')]), {
    WRESTLING_PEOPLE_PHOTO_COUNT_MAX_MATCH_ALBUMS: 1,
    getWrestlingPeoplePhotoAggregationShowMatchRowsForMatchedEvents: async () => [matchRow('A'), matchRow('B')]
  });
  assert.equal((await f.people()).meta.get('alec price').status, 'partial');
  f.ctx.isSmugMugConfigured = () => false;
  assert.equal((await f.people()).meta.get('alec price').status, 'unavailable');
  assert.equal(f.calls.length, 1);
});

function resolutionHarness(provider, paths = ['Wrestling/Limitless/110825/Match-1']) {
  const f = harness(provider, {
    getWrestlingMatchAlbumPathCandidates: () => paths,
    extractSmugAlbumKeyFromUrl: value => String(value || '').match(/\/album\/([A-Za-z0-9]+)/)?.[1] || '',
    getSmugPathSegments: value => String(value || '').split('/').filter(Boolean),
    buildSmugFolderAlbumsEndpointFromPath: value => `/folder/user/fixture/${value}!albums`,
    buildSmugApiDebugUrl: value => value,
    getCachedSmugWrestlingFolderAlbums: () => null, setCachedSmugWrestlingFolderAlbums() {},
    smugWrestlingFolderAlbumsInFlight: new Map(),
    albumMatchesSmugMusicShowPath: (album, value) => album.path === value,
    isSmugHttpStatusError: (err, status) => err.status === status
  });
  vm.runInContext(['uniqueWrestlingSmugSourceValues', 'getWrestlingMatchAlbumSourceValues',
    'getConfirmedWrestlingShowArchiveFolder', 'getConfirmedWrestlingMatchArchivePaths',
    'isLikelySmugAlbumKeyCandidate', 'getWrestlingPeopleResolutionCandidates', 'resolveWrestlingPeopleAlbumCandidates',
    'fetchSmugWrestlingFolderAlbums', 'getSmugAlbums', 'getSmugAlbumObject', 'getSmugAlbumKey'].map(functionSource).join('\n'), f.ctx);
  const scope = f.ctx.createWrestlingPeopleAggregationScope(); scope.resolution_reliability = true;
  const progress = { state: { next_index: 0, attempts: [] },
    async initialize(signature) {
      if (this.state.signature && this.state.signature !== signature) this.state = { next_index: 0, attempts: [] };
      this.state.signature = signature;
    },
    async record(index, entry, advance) {
      this.state.attempts[index] = entry;
      if (advance) this.state.next_index = index + 1;
    }
  };
  return { ...f, scope, progress,
    resolve: (match = { match_url: 'Match-1' }) => f.ctx.wrestlingPeopleAggregationStorage.run(scope,
      () => f.ctx.resolveWrestlingPeopleAlbumCandidates(match, {}, {}, progress)) };
}

// Run the real coordinator -> server adapter -> resolver chain, mocking only I/O boundaries.
function refreshResolutionHarness(provider, paths) {
  const clone = value => JSON.parse(JSON.stringify(value));
  const now = Date.now(), publications = [], albumPhotos = new Map();
  let saved = { operation_id: 'fixture', status: 'paused', data: {
    started_at: new Date(now).toISOString(), reuse_after: new Date(now - 600000).toISOString(),
    options: { force_refresh: false, album_ids: [] },
    people: { 61: { status: 'pending', attempts: 3, source_signature: 'identity:relationships' } },
    albums: Object.fromEntries(Array.from({ length: 100 }, (_, n) => [`Saved${n}`,
      { pages: 1, image_records: n === 99 ? 137 : 87, fingerprint: `F${n}` }])),
    resolutions: { saved: { albumId: 'Saved0', show_id: 37, source: 'operation_checkpoint' } },
    counters: { steps: 3, provider_requests: 214, page_requests: 103, failures: 98, retries: 0 }
  } };
  const originalAlbums = clone(saved.data.albums), originalResolutions = clone(saved.data.resolutions);
  const db = { query: async (sql, values) => {
    if (sql.startsWith('SELECT * FROM wrestling_photo_refresh_operations')) return { rows: [clone(saved)] };
    if (sql.includes('operation_id <>')) return { rows: [] };
    if (sql.startsWith('UPDATE wrestling_photo_refresh_operations')) {
      saved = { ...saved, status: values[1], data: JSON.parse(values[2]), updated_at: new Date(now).toISOString() };
      return { rows: [clone(saved)] };
    }
    throw Error('Unexpected fixture query');
  } };
  const refresh = fs.readFileSync(path.join(__dirname, '..', 'wrestling-people-photo-refresh.js'), 'utf8');
  const rest = refresh.slice(refresh.indexOf('function createWrestlingPeoplePhotoRefresh('));
  const coordinator = vm.createContext({
    report: require('../wrestling-people-photo-refresh').report,
    identity: () => 'identity', operationId: value => value,
    fail: code => Object.assign(Error(code), { code }),
    withWrestlingPhotoRefreshGate: async (_db, work) => work({ db, assertOwned() {} }),
    createWrestlingPeoplePhotoStore: () => ({
      readSources: async () => new Map(), readSource: async () => ({ ...person, relationship_fingerprint: 'relationships' }),
      newAttempt: () => ({}), readAlbum: async id => albumPhotos.get(id) || null,
      saveAlbum: async (id, photos) => {
        assert.equal(photos.aggregation.complete, true);
        albumPhotos.set(id, photos);
        return { pages: photos.aggregation.pages, image_records: photos.length, fingerprint: 'fixture' };
      },
      publish: async (_person, _attempt, result) => {
        publications.push(clone(result));
        assert.equal(result.verified_count !== null, result.complete);
        return { ...result, last_known_good_count: null };
      },
      recordFailure: async () => { assert.fail('Unexpected preparation failure'); }
    })
  });
  vm.runInContext(rest.slice(0, rest.indexOf('\n}') + 2), coordinator);
  function restart() {
    const f = resolutionHarness(provider, paths);
    const rows = [{ show_id: 38, match: { match_url: 'Match-1', participants: ['Alec Price'] } }];
    f.ctx.getWrestlingPeoplePhotoAggregationMatchedMatches = async () => rows;
    f.ctx.getWrestlingPeoplePhotoAggregationShowMatchRowsForMatchedEvents = async () => rows;
    f.ctx.getWrestlingShowDateParts = () => ({ dateFolder: '110825' });
    f.ctx.getCachedSmugWrestlingAlbumId = () => { assert.fail('Persistent refresh bypassed the cursor-enabled resolver'); };
    vm.runInContext(functionSource('resolveSmugWrestlingMatchAlbum'), f.ctx);
    const service = coordinator.createWrestlingPeoplePhotoRefresh({ db, clock: () => now,
      prepare: f.ctx.prepareWrestlingPhotoRefreshPerson });
    return { ...f, step: input => service.step('fixture', { confirm: true, batch_size: 1, ...input }) };
  }
  return { restart, publications, saved: () => clone(saved), assertPreserved() {
    for (const [id, album] of Object.entries(originalAlbums)) assert.deepEqual(saved.data.albums[id], album);
    assert.equal(Object.values(originalAlbums).reduce((sum, album) => sum + album.image_records, 0), 8750);
    assert.deepEqual(saved.data.resolutions.saved, originalResolutions.saved);
  } };
}

test('B5.2j refresh operation forwards progress, persists diagnostics and resumes without repeating exhausted paths', async () => {
  const paths = ['Wrestling/Missing/110825/Match-1', 'Wrestling/Found/110825/Match-1', 'Wrestling/Never/110825/Match-1'];
  let recovered = false;
  const f = refreshResolutionHarness(endpoint => {
    if (endpoint.includes('/Missing/')) return { httpStatus: 404 };
    if (endpoint.includes('/Found/')) return recovered
      ? { Response: { Album: [{ AlbumKey: 'NewAlbum', path: paths[1] }] } } : { httpStatus: 429 };
    if (endpoint.startsWith('/album/NewAlbum!images')) return page([
      image('Individual'), image('Individual'), image('Team', 'Bustah and the Brain')
    ]);
    assert.fail('Unexpected provider request');
  }, paths);
  const cold = f.restart(), stopped = await cold.step();
  assert.equal(stopped.resolution_diagnostics.cursors, 1, 'refresh wrapper must forward the coordinator progress argument');
  assert.equal(stopped.status, 'partial');
  assert.equal(stopped.resolution_diagnostics.stop_reason, 'provider_rate_limited');
  assert.deepEqual(stopped.resolution_diagnostics.samples.map(s => [s.path, s.outcome, s.response_code]), [
    [paths[0], 'candidate_not_found', 404], [paths[1], 'rate_limited', 429]
  ]);
  assert.equal(cold.calls.length, 2);
  assert.equal(stopped.progress.failures, 99); assert.equal(stopped.progress.candidate_not_found, 1);
  assert.equal(stopped.progress.albums_checkpointed, 100); assert.equal(stopped.progress.image_records_checkpointed, 8750);
  assert.equal(Object.values(f.saved().data.resolution_progress)[0].next_index, 1);
  assert.equal(stopped.people[0].verified_count, null);
  f.assertPreserved();

  const resumed = f.restart();
  await resumed.step();
  assert.equal(resumed.calls.length, 0, 'ordinary continuation must not retry a stopped failure');
  recovered = true;
  const completed = await resumed.step({ retry_failed: true });
  assert.equal(completed.status, 'complete');
  assert.equal(resumed.calls.length, 2, 'retry only the retained candidate and its image page');
  assert.equal(resumed.calls.some(endpoint => endpoint.includes('/Missing/') || endpoint.includes('/Never/')), false);
  assert.equal(completed.people[0].verified_count, 1, 'deduplicate ImageKeys and exclude team-only captions');
  assert.equal(completed.progress.albums_checkpointed, 101); assert.equal(completed.progress.image_records_checkpointed, 8753);
  assert.equal(completed.progress.provider_requests, 218); assert.equal(completed.progress.page_requests, 104);
  assert.equal(completed.progress.failures, 99); assert.equal(completed.progress.retries, 0);
  assert.equal(completed.resolution_diagnostics.samples[1].outcome, 'resolved');
  assert.equal(f.publications.at(-1).complete, true);
  f.assertPreserved();
});

test('B5.2j refresh operation enforces the no-progress circuit breaker through the real resolver', async () => {
  const paths = Array.from({ length: 25 }, (_, i) => `Wrestling/Missing${i}/110825/Match-1`);
  const f = refreshResolutionHarness(() => ({ httpStatus: 404 }), paths);
  const run = f.restart(), result = await run.step();
  assert.equal(result.status, 'partial');
  assert.equal(result.resolution_diagnostics.stop_reason, 'resolution_no_progress');
  assert.equal(result.resolution_diagnostics.candidate_attempts, 20);
  assert.equal(Object.values(f.saved().data.resolution_progress)[0].next_index, 20);
  assert.equal(run.calls.length, 20); assert.equal(result.progress.failures, 98);
  assert.equal(result.progress.candidate_not_found, 20); assert.equal(result.people[0].verified_count, null);
  f.assertPreserved();
});

test('B5.2n empty candidate cursors make no provider requests and recover after metadata is supplied', async () => {
  const paths = [];
  const f = refreshResolutionHarness(endpoint => endpoint.includes('!images') ? page([image('Known')])
    : { Response: { Album: [{ AlbumKey: 'NewAlbum', path: paths[0] }] } }, paths);
  const first = f.restart(), incomplete = await first.step();
  assert.equal(first.calls.length, 0); assert.equal(incomplete.status, 'partial');
  assert.equal(incomplete.resolution_diagnostics.missing_archive_metadata, 1);
  assert.equal(incomplete.people[0].reason, 'missing_archive_metadata');
  assert.equal(Object.values(f.saved().data.resolution_progress)[0].candidate_count, 0);
  await first.step(); assert.equal(first.calls.length, 0);
  paths.push('Wrestling/Limitless/110825/Match-1');
  const resumed = f.restart(), complete = await resumed.step({ retry_failed: true });
  assert.equal(complete.status, 'complete'); assert.equal(complete.people[0].verified_count, 1);
  assert.equal(complete.resolution_diagnostics.missing_archive_metadata, 0);
  assert.equal(resumed.calls.length, 2); f.assertPreserved();
});

test('B5.2e missing candidate 404 is a recorded miss, not a provider failure, and is not repeated', async () => {
  const f = resolutionHarness(() => ({ httpStatus: 404 }));
  assert.equal((await f.resolve()).source, 'candidates_exhausted');
  assert.equal(f.scope.failures, 0); assert.equal(f.scope.candidate_not_found, 1);
  assert.equal(f.progress.state.next_index, 1);
  assert.equal(f.progress.state.attempts[0].response_code, 404);
  assert.equal(f.progress.state.attempts[0].outcome, 'candidate_not_found');
  assert.doesNotMatch(JSON.stringify(f.progress.state), /private|APIKey|token/);
  await f.resolve(); assert.equal(f.calls.length, 1);
});

for (const [status, reason] of [[401, 'provider_authentication_failed'], [403, 'provider_authentication_failed'], [429, 'provider_rate_limited']]) {
  test(`B5.2e HTTP ${status} stops all subsequent scheduling without retry`, async () => {
    const f = resolutionHarness(() => ({ httpStatus: status }));
    await assert.rejects(f.resolve(), { code: 'AGGREGATION_STOPPED' });
    assert.equal(f.scope.stop_reason, reason); assert.equal(f.scope.failures, 1);
    assert.equal(f.scope.retries, 0); assert.equal(f.progress.state.next_index, 0);
    assert.equal(f.progress.state.attempts[0].response_code, status);
    await assert.rejects(f.resolve(), { code: 'AGGREGATION_STOPPED' });
    assert.equal(f.calls.length, 1);
  });
}

test('B5.2e three provider errors open the circuit; explicit new scope can recover the same candidate', async () => {
  let good = false;
  const target = 'Wrestling/Limitless/110825/Match-1';
  const f = resolutionHarness(() => good ? { Response: { Album: [{ AlbumKey: 'A', path: target }] } } : { httpStatus: 503 });
  for (let n = 0; n < 2; n++) assert.equal((await f.resolve()).source, 'error');
  await assert.rejects(f.resolve(), { code: 'AGGREGATION_STOPPED' });
  assert.equal(f.scope.stop_reason, 'provider_error_circuit_open'); assert.equal(f.calls.length, 3);
  good = true;
  const fresh = f.ctx.createWrestlingPeopleAggregationScope(); fresh.resolution_reliability = true;
  const result = await f.ctx.wrestlingPeopleAggregationStorage.run(fresh, () => f.ctx.resolveWrestlingPeopleAlbumCandidates({}, {}, {}, f.progress));
  assert.equal(result.albumId, 'A'); assert.equal(f.calls.length, 4);
});

test('B5.2e no-progress breaker advances cursor and leaves unresolved coverage incomplete', async () => {
  const paths = Array.from({ length: 30 }, (_, n) => `Wrestling/Unknown/${n}/Match-1`);
  const f = resolutionHarness(() => ({ httpStatus: 404 }), paths);
  await assert.rejects(f.resolve(), { code: 'AGGREGATION_STOPPED' });
  assert.equal(f.scope.stop_reason, 'resolution_no_progress'); assert.equal(f.calls.length, 20);
  assert.equal(f.progress.state.next_index, 20); assert.equal(f.scope.failures, 0);
  const fresh = f.ctx.createWrestlingPeopleAggregationScope(); fresh.resolution_reliability = true;
  assert.equal((await f.ctx.wrestlingPeopleAggregationStorage.run(fresh,
    () => f.ctx.resolveWrestlingPeopleAlbumCandidates({}, {}, {}, f.progress))).source, 'candidates_exhausted');
  assert.equal(f.calls.length, 30); assert.equal(new Set(f.calls).size, 30);
});

test('B5.2e budget boundary preserves unattempted candidate and schedules no extra requests', async () => {
  const f = resolutionHarness(() => ({ httpStatus: 404 }), ['Wrestling/A/Match-1', 'Wrestling/B/Match-1']);
  f.scope.limits.provider_requests = 1;
  await assert.rejects(f.resolve(), { code: 'AGGREGATION_REQUEST_LIMIT' });
  assert.equal(f.calls.length, 1); assert.equal(f.progress.state.next_index, 1);
  await assert.rejects(f.resolve(), { code: 'AGGREGATION_REQUEST_LIMIT' });
  assert.equal(f.calls.length, 1);
});

test('B5.2e known album identity precedes speculative paths; successful cursor remains recoverable until resolution checkpoint', async () => {
  const f = resolutionHarness(() => ({ Response: { Album: { AlbumKey: 'Known' } } }));
  assert.equal((await f.resolve({ album_id: 'Known', match_url: 'Match-1' })).albumId, 'Known');
  assert.match(f.calls[0], /^\/album\/Known\?/); assert.equal(f.calls.length, 1);
  assert.equal(f.progress.state.next_index, 0);
  assert.equal(f.progress.state.attempts[0].outcome, 'resolved');
  assert.equal(f.ctx.getWrestlingPeopleResolutionCandidates({ match_url: 'Match1' }, {}, {})[0].kind, 'path');
});

test('B5.2e strict candidates omit display-date folder splits without changing normal gallery candidates', () => {
  const f = resolutionHarness(() => page([]));
  Object.assign(f.ctx, {
    normalizeWrestlingSmugPathSegment: value => String(value || '').trim(),
    getSmugAlbumPathFromUrl: () => '',
    getWrestlingSmugPathSegmentVariants: value => value ? [value] : [],
    getWrestlingSmugPromotionSegment: value => value.replace(/ Wrestling$/, ''),
    getWrestlingShowDateParts: () => ({ dateFolder: '110825', year: '2025', dateSegments: ['110825', '11/8/25'] })
  });
  vm.runInContext(['addWrestlingMatchAlbumPathCandidate', 'getWrestlingMatchAlbumPathCandidates'].map(functionSource).join('\n'), f.ctx);
  const row = { promotion: 'Limitless Wrestling', show_name: 'Fixture' };
  const strict = f.ctx.getWrestlingPeopleResolutionCandidates({ match_url: 'Match-1' }, row, {});
  assert.equal(strict[0].value, 'Wrestling/Limitless/110825/Match-1');
  assert.ok(strict.every(candidate => !candidate.path.includes('11/8/25')));
  assert.ok(f.ctx.getWrestlingMatchAlbumPathCandidates({ match_url: 'Match-1' }, row, {}).some(value => value.includes('11/8/25')));
});

test('B5.2e cancellation is not a provider failure and keeps the candidate retryable', async () => {
  const abort = new AbortController();
  const f = resolutionHarness(() => { abort.abort(); throw Error('synthetic cancellation'); });
  f.scope.signal = abort.signal;
  await assert.rejects(f.resolve(), { code: 'AGGREGATION_STOPPED' });
  assert.equal(f.scope.failures, 0); assert.equal(f.progress.state.next_index, 0);
  assert.equal(f.progress.state.attempts.length, 0); assert.equal(f.calls.length, 1);
  await assert.rejects(f.resolve(), { code: 'AGGREGATION_STOPPED' });
  assert.equal(f.calls.length, 1);
});

test('B5.2e authentication circuit opens on headers without reading private response bodies', async () => {
  const f = resolutionHarness(() => page([]));
  let cancelled = false;
  f.ctx.fetch = async endpoint => {
    f.calls.push(endpoint);
    return { ok: false, status: 401, text: async () => { throw Error('body must not be read'); },
      headers: { get: () => null }, body: { cancel: async () => { cancelled = true; assert.equal(f.scope.stop_reason, 'provider_authentication_failed'); } } };
  };
  await assert.rejects(f.resolve(), { code: 'AGGREGATION_STOPPED' });
  assert.equal(cancelled, true); assert.equal(f.calls.length, 1);
  assert.equal(f.progress.state.attempts[0].response_code, 401);
});

test('B5.2e concurrent resolutions drain already-started requests without scheduling after circuit opens', async () => {
  const f = resolutionHarness(() => page([]));
  const releases = [];
  f.ctx.fetch = async endpoint => {
    f.calls.push(endpoint);
    return new Promise(resolve => releases.push(() => resolve({ ok: false, status: 403,
      text: async () => '', headers: { get: () => null } })));
  };
  const first = f.resolve({ album_id: 'A' });
  const secondProgress = { ...f.progress, state: { next_index: 0, attempts: [] } };
  const second = f.ctx.wrestlingPeopleAggregationStorage.run(f.scope,
    () => f.ctx.resolveWrestlingPeopleAlbumCandidates({ album_id: 'B' }, {}, {}, secondProgress));
  while (releases.length < 2) await new Promise(resolve => setImmediate(resolve));
  releases[0](); await assert.rejects(first, { code: 'AGGREGATION_STOPPED' });
  await assert.rejects(f.resolve({ album_id: 'C' }), { code: 'AGGREGATION_STOPPED' });
  assert.equal(f.calls.length, 2);
  releases[1](); await assert.rejects(second, { code: 'AGGREGATION_STOPPED' });
  assert.equal(f.scope.failures, 2);
});

const massacre = { show_id: 37, show_name: 'Massacre In Maine', date: '11/8/25', promotion: 'GCW and Limitless Wrestling' };
function mappedResolutionHarness(albums) {
  const f = resolutionHarness(() => ({ Response: { Album: albums } }));
  Object.assign(f.ctx, {
    getWrestlingShowDateParts: row => ({ dateFolder: row.date === '11/8/25' ? '110825' : '010126' }),
    smugWrestlingFolderAlbumsCache: new Map(), SMUG_WRESTLING_MATCH_PHOTOS_CACHE_VERSION: 'fixture'
  });
  vm.runInContext(['getCachedSmugWrestlingFolderAlbums', 'setCachedSmugWrestlingFolderAlbums'].map(functionSource).join('\n'), f.ctx);
  return f;
}

test('B5.2g confirmed mapping preserves IDs and promotion and is isolated to show 37/date/name', () => {
  const f = mappedResolutionHarness([]);
  const match = { match_url: 'Match-1', album_id: 'Conflicting' };
  const before = JSON.stringify([massacre, match]);
  const candidates = f.ctx.getWrestlingPeopleResolutionCandidates(match, massacre, {});
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].path, 'Wrestling/Limitless/110825/Match-1');
  assert.equal(JSON.stringify([massacre, match]), before);
  for (const row of [{ ...massacre, show_id: 38 }, { ...massacre, date: '1/1/26' }, { ...massacre, show_name: 'Different' }]) {
    assert.equal(f.ctx.getWrestlingPeopleResolutionCandidates(match, row, {})[0].kind, 'album');
  }
  assert.equal(f.ctx.getWrestlingPeopleResolutionCandidates({ match_order: 1 }, massacre, {}).length, 0);
  assert.equal(f.ctx.getWrestlingPeopleResolutionCandidates({ match_url: '../Other' }, massacre, {}).length, 0);
  // The normal gallery path builder also returns only the confirmed path, before speculative logic.
  vm.runInContext(functionSource('getWrestlingMatchAlbumPathCandidates'), f.ctx);
  assert.equal(f.ctx.getWrestlingMatchAlbumPathCandidates(match, massacre, {}).join(), 'Wrestling/Limitless/110825/Match-1');
});

test('B5.2g all ten exact match albums share one event listing, including subsequent warm requests', async () => {
  const albums = Array.from({ length: 10 }, (_, i) => ({ AlbumKey: `Album${i + 1}`, path: `Wrestling/Limitless/110825/Match-${i + 1}` }));
  const f = mappedResolutionHarness(albums);
  const resolve = n => {
    const progress = { ...f.progress, state: { signature: 'old-speculative-list', next_index: 120, attempts: [] } };
    return f.ctx.wrestlingPeopleAggregationStorage.run(f.scope, async () => {
      const result = await f.ctx.resolveWrestlingPeopleAlbumCandidates({ match_url: `Match-${n}` }, massacre, {}, progress);
      assert.equal(progress.state.attempts[0].path, `Wrestling/Limitless/110825/Match-${n}`);
      return result.albumId;
    });
  };
  assert.deepEqual(await Promise.all(Array.from({ length: 10 }, (_, i) => resolve(i + 1))), albums.map(a => a.AlbumKey));
  assert.equal(await resolve(1), 'Album1');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0], '/folder/user/fixture/Wrestling/Limitless/110825!albums');
});

test('B5.2g missing confirmed match remains unresolved without speculative fallback', async () => {
  const f = mappedResolutionHarness([{ AlbumKey: 'WrongMatch', path: 'Wrestling/Limitless/110825/Match-2' }]);
  const result = await f.ctx.wrestlingPeopleAggregationStorage.run(f.scope,
    () => f.ctx.resolveWrestlingPeopleAlbumCandidates({ match_url: 'Match-1' }, massacre, {}, f.progress));
  assert.equal(result.source, 'candidates_exhausted'); assert.equal(result.albumId, undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(f.progress.state.attempts[0].outcome, 'album_not_found');
});
