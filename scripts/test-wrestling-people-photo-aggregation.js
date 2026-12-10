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
    'createWrestlingPeopleAggregationScope', 'consumeWrestlingPeopleAggregationRequest', 'fetchSmugJson', 'isSmugRateLimitStatus',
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
  assert.equal(scope.provider_requests, 3);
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
