'use strict';

// These fixtures never read application configuration or contact a live provider/DB.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  REQUIRED_ENV, REQUIRED_PERMISSIONS, ERROR_CODES, readFacebookConfig,
  sealCredential, unsealCredential, createFacebookService
} = require('../facebook-auth');
const { createFacebookStore } = require('../facebook-store');

const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const SESSION_ID = '00000000-0000-4000-8000-000000000001';
const CALLBACK = 'https://vmpix-data.onrender.com/api/facebook/oauth/callback';
const PAGE_ID = '1234567890';
const APP_ID = '9876543210';
const SHORT_TOKEN = 'synthetic-short-user-token';
const USER_TOKEN = 'synthetic-long-user-token';
const PAGE_TOKEN = 'synthetic-private-page-token';
const envFixture = () => ({
  META_APP_ID: APP_ID,
  META_APP_SECRET: 'synthetic-private-app-secret',
  META_GRAPH_VERSION: 'v27.0',
  META_REDIRECT_URI: CALLBACK,
  FACEBOOK_PAGE_ID_TARGET: PAGE_ID,
  FACEBOOK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  DATABASE_URL: 'postgres://synthetic.invalid/unused'
});
const clone = value => structuredClone(value);
const errorIs = code => error => error?.code === code && ERROR_CODES.has(error.code);

function graphFixture(clock = () => NOW, overrides = {}) {
  const calls = [];
  const responses = {
    exchange: { access_token: SHORT_TOKEN, token_type: 'bearer', expires_in: 3600 },
    long: { access_token: USER_TOKEN, token_type: 'bearer', expires_in: 5184000 },
    user_debug: { data: { app_id: APP_ID, is_valid: true, user_id: '11223344',
      expires_at: Math.floor(clock() / 1000) + 5184000,
      data_access_expires_at: Math.floor(clock() / 1000) + 5184000,
      scopes: [...REQUIRED_PERMISSIONS],
      granular_scopes: REQUIRED_PERMISSIONS.map(scope => ({ scope, target_ids: [PAGE_ID] })) } },
    permissions: { data: REQUIRED_PERMISSIONS.map(permission => ({ permission, status: 'granted' })) },
    accounts: { data: [{ id: PAGE_ID, name: 'Synthetic Page', access_token: PAGE_TOKEN, tasks: ['CREATE_CONTENT'] }] },
    page_debug: { data: { app_id: APP_ID, is_valid: true, profile_id: PAGE_ID,
      expires_at: 0, data_access_expires_at: 0, scopes: [...REQUIRED_PERMISSIONS],
      granular_scopes: REQUIRED_PERMISSIONS.map(scope => ({ scope, target_ids: [PAGE_ID] })) } },
    page: { id: PAGE_ID, name: 'Synthetic Page' }
  };
  Object.assign(responses, overrides);
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://graph.facebook.com');
    assert.equal(options.redirect, 'error');
    let operation;
    if (url.pathname.endsWith('/oauth/access_token')) operation = url.searchParams.has('code') ? 'exchange' : 'long';
    else if (url.pathname.endsWith('/debug_token')) operation = url.searchParams.get('input_token') === PAGE_TOKEN ? 'page_debug' : 'user_debug';
    else if (url.pathname.endsWith('/me/permissions')) operation = 'permissions';
    else if (url.pathname.endsWith('/me/accounts')) operation = 'accounts';
    else if (url.pathname.endsWith('/me')) operation = 'page';
    else throw new Error('Unexpected synthetic Graph route.');
    calls.push({ operation, url, options });
    const response = responses[operation];
    if (typeof response === 'function') return response({ url, options, operation });
    if (response instanceof Error) throw response;
    return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, responses, fetchImpl };
}

class FakeStore {
  constructor(clock = () => NOW) {
    this.clock = clock;
    this.attempts = new Map();
    this.credential = null;
    this.lastError = null;
    this.active = true;
    this.saved = 0;
    this.validationWrites = 0;
    this.statusReads = 0;
    this.fail = null;
  }
  available() { if (this.fail) throw new Error(this.fail); }
  live(attempt) { return this.active && attempt && attempt.expires_at.getTime() > this.clock(); }
  async readStatus() {
    this.available(); this.statusReads += 1;
    return { credential: clone(this.credential), last_error: this.lastError };
  }
  async createAttempt(input) {
    this.available();
    if (!this.active || input.sessionId !== SESSION_ID) return null;
    assert.match(input.requestDigest, /^[a-f0-9]{64}$/);
    const attempt = { ...input, baseline: this.credential?.credential_version ?? null,
      expires_at: new Date(this.clock() + 300000), launched: false, consumed: false };
    this.attempts.set(attempt.id, attempt);
    return { id: attempt.id, expires_at: new Date(attempt.expires_at) };
  }
  async launchAttempt(input) {
    this.available();
    const attempt = [...this.attempts.values()].find(row => row.requestDigest === input.requestDigest);
    if (!this.live(attempt) || attempt.launched || attempt.consumed || attempt.configurationId !== input.configurationId) return null;
    assert.match(input.stateDigest, /^[a-f0-9]{64}$/);
    assert.match(input.nonceDigest, /^[a-f0-9]{64}$/);
    Object.assign(attempt, { requestDigest: null, stateDigest: input.stateDigest, nonceDigest: input.nonceDigest, launched: true });
    return { id: attempt.id, expires_at: new Date(attempt.expires_at) };
  }
  async consumeAttempt(input) {
    this.available();
    const attempt = [...this.attempts.values()].find(row => row.stateDigest === input.stateDigest);
    if (!this.live(attempt) || !attempt.launched || attempt.consumed || attempt.configurationId !== input.configurationId || attempt.nonceDigest !== input.nonceDigest) return null;
    attempt.consumed = true;
    return { id: attempt.id, expires_at: new Date(attempt.expires_at) };
  }
  async saveCredential(input) {
    this.available();
    const attempt = this.attempts.get(input.attemptId);
    if (!this.live(attempt) || !attempt.consumed || attempt.configurationId !== input.configurationId ||
        attempt.baseline !== (this.credential?.credential_version ?? null)) return false;
    this.credential = {
      encrypted_credential: input.encryptedCredential, configuration_id: input.configurationId,
      credential_version: input.credentialVersion, page_id: input.pageId, page_name: input.pageName,
      expires_at: input.expiresAt, validated_at: input.validatedAt
    };
    this.lastError = null; this.saved += 1;
    return true;
  }
  async recordError({ attemptId, code }) {
    this.available();
    assert(ERROR_CODES.has(code));
    if (this.attempts.get(attemptId)?.consumed) this.lastError = code;
  }
  async markValidated({ credentialVersion, configurationId, expiresAt, validatedAt, pageName }) {
    this.available();
    this.validationWrites += 1;
    if (this.credential?.credential_version !== credentialVersion || this.credential.configuration_id !== configurationId) return false;
    this.credential.expires_at = expiresAt; this.credential.validated_at = validatedAt;
    this.credential.page_name = pageName;
    return true;
  }
}

function setup({ env = envFixture(), overrides = {} } = {}) {
  let now = NOW;
  const clock = () => now;
  const store = new FakeStore(clock);
  const graph = graphFixture(clock, overrides);
  const service = createFacebookService({ store, env, fetchImpl: graph.fetchImpl, clock });
  const restart = (nextEnv = env) => createFacebookService({ store, env: nextEnv, fetchImpl: graph.fetchImpl, clock });
  return { env, clock, store, graph, service, restart, advance: amount => { now += amount; } };
}

async function launch(x, service = x.service) {
  const begin = await service.beginAuthorization({ sessionId: SESSION_ID });
  assert.equal(begin.ok, true);
  const bridge = new URL(begin.authorization_url);
  assert.equal(bridge.origin, 'https://vmpix-data.onrender.com');
  assert.equal(bridge.pathname, '/api/facebook/oauth/authorize');
  assert.deepEqual([...bridge.searchParams.keys()], ['request']);
  const request = bridge.searchParams.get('request');
  assert.match(request, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(new Date(begin.expires_at).getTime(), x.clock() + 300000);
  const authorization = await service.launchAuthorization({ request });
  const meta = new URL(authorization.authorization_url);
  assert.equal(meta.origin, 'https://www.facebook.com');
  assert.equal(meta.searchParams.get('redirect_uri'), CALLBACK);
  assert.equal(meta.searchParams.get('client_id'), APP_ID);
  assert.deepEqual(meta.searchParams.get('scope').split(',').sort(), [...REQUIRED_PERMISSIONS].sort());
  const state = meta.searchParams.get('state');
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(authorization.nonce, /^[A-Za-z0-9_-]{43}$/);
  return { request, state, nonce: authorization.nonce, code: 'synthetic-one-use-code' };
}

async function connect(x, service = x.service) {
  const flow = await launch(x, service);
  assert.deepEqual(await service.completeAuthorization(flow), { ok: true });
  return flow;
}

test('configuration accepts only the fixed callback and dedicated canonical encryption key', () => {
  const valid = readFacebookConfig(envFixture());
  assert.equal(valid.configured, true);
  assert.equal(valid.configuration.valid, true);
  assert.equal(valid.configuration.error_code, null);
  assert.equal(REQUIRED_ENV.length, 7);
  assert.deepEqual(REQUIRED_PERMISSIONS, ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts']);
  for (const changes of [
    { META_APP_ID: 'not-numeric' }, { FACEBOOK_PAGE_ID_TARGET: 'not-numeric' },
    { META_GRAPH_VERSION: 'v27.0/path' }, { META_REDIRECT_URI: CALLBACK + '?next=untrusted' },
    { META_REDIRECT_URI: 'https://untrusted.invalid/api/facebook/oauth/callback' },
    { FACEBOOK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(31).toString('base64') },
    { FACEBOOK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64').replace(/=+$/, '') },
    { DATABASE_URL: '' }
  ]) assert.equal(readFacebookConfig({ ...envFixture(), ...changes }).configured, false);
  const absent = readFacebookConfig({});
  assert.equal(absent.configured, false);
  assert.deepEqual(absent.configuration.missing, REQUIRED_ENV);
  assert(!JSON.stringify(valid.configuration).includes('synthetic-private'));
});

test('AES-GCM ciphertext survives restart and is random, authenticated and configuration-bound', () => {
  const config = readFacebookConfig(envFixture());
  const value = { pageToken: PAGE_TOKEN, purpose: 'synthetic-fixture' };
  const first = sealCredential(value, config), second = sealCredential(value, config);
  assert.equal(typeof first, 'string');
  assert.notEqual(first, second);
  assert(!first.includes(PAGE_TOKEN));
  assert.deepEqual(unsealCredential(first, readFacebookConfig(envFixture())), value);
  const index = Math.floor(first.length / 2);
  const tampered = first.slice(0, index) + (first[index] === 'A' ? 'B' : 'A') + first.slice(index + 1);
  assert.throws(() => unsealCredential(tampered, config));
  for (const changes of [
    { FACEBOOK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString('base64') },
    { FACEBOOK_PAGE_ID_TARGET: '22334455' }, { META_APP_ID: '55667788' }
  ]) assert.throws(() => unsealCredential(first, readFacebookConfig({ ...envFixture(), ...changes })));
});

test('successful OAuth stores only encrypted Page credentials and returns truthful status after restart', async () => {
  const x = setup();
  const flow = await connect(x);
  assert.equal(x.store.saved, 1);
  assert.deepEqual(x.graph.calls.map(call => call.operation),
    ['exchange', 'long', 'user_debug', 'permissions', 'accounts', 'page_debug', 'page']);
  assert.equal(x.graph.calls[0].options.method, 'GET');
  assert.equal(x.graph.calls[0].url.searchParams.get('code'), flow.code);
  assert.equal(x.graph.calls[0].url.searchParams.get('redirect_uri'), CALLBACK);
  assert.equal(x.graph.calls[1].options.method, 'GET');
  assert.equal(x.graph.calls[1].url.searchParams.get('grant_type'), 'fb_exchange_token');
  assert.equal(x.graph.calls[1].url.searchParams.get('fb_exchange_token'), SHORT_TOKEN);
  for (const call of x.graph.calls) {
    if (['exchange', 'long'].includes(call.operation)) {
      assert.equal(call.url.searchParams.get('client_id'), APP_ID);
      assert.equal(call.url.searchParams.get('client_secret'), x.env.META_APP_SECRET);
      assert.equal(call.options.body, undefined);
    } else assert(!call.url.href.includes(x.env.META_APP_SECRET));
    if (['user_debug', 'page_debug'].includes(call.operation)) {
      assert.equal(call.options.headers.Authorization, 'Bearer ' + APP_ID + '|' + x.env.META_APP_SECRET);
    }
    if (['permissions', 'accounts'].includes(call.operation)) {
      assert.equal(call.options.headers.Authorization, 'Bearer ' + USER_TOKEN);
      assert.match(call.url.searchParams.get('appsecret_proof'), /^[a-f0-9]{64}$/);
    }
  }
  const persistent = JSON.stringify({ attempts: [...x.store.attempts], credential: x.store.credential });
  for (const secret of [PAGE_TOKEN, USER_TOKEN, SHORT_TOKEN, flow.state, flow.nonce, flow.request, flow.code]) assert(!persistent.includes(secret));
  assert.equal(x.store.credential.page_id, PAGE_ID);
  const opened = JSON.stringify(unsealCredential(x.store.credential.encrypted_credential, readFacebookConfig(x.env)));
  assert(opened.includes(PAGE_TOKEN));
  assert(!opened.includes(USER_TOKEN));
  assert(!opened.includes(SHORT_TOKEN));
  const before = x.graph.calls.length;
  const status = await x.restart().getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.status, 'connected');
  assert.equal(status.connected, true);
  assert.equal(status.connection.evidence, 'meta_validated');
  assert.deepEqual(status.connection.page, { id: PAGE_ID, name: 'Synthetic Page' });
  assert.equal(status.error_code, null);
  assert.equal(status.capabilities.oauth, true);
  assert.equal(status.capabilities.publishing, false);
  assert.equal(x.graph.calls.length, before, 'persisted fresh validation avoids unnecessary provider calls after restart');
  assert(!JSON.stringify(status).includes(PAGE_TOKEN));
  assert(!JSON.stringify(status).includes(USER_TOKEN));
});

test('launch tickets and callbacks are single-use; wrong browser nonce cannot consume valid state', async () => {
  const x = setup(), flow = await launch(x);
  await assert.rejects(x.service.launchAuthorization({ request: flow.request }), errorIs('AUTH_STATE'));
  await assert.rejects(x.service.completeAuthorization({ ...flow, nonce: 'z'.repeat(43) }), errorIs('AUTH_STATE'));
  assert.equal(x.graph.calls.length, 0);
  assert.equal(x.store.lastError, null);
  assert.deepEqual(await x.service.completeAuthorization(flow), { ok: true });
  const calls = x.graph.calls.length;
  await assert.rejects(x.service.completeAuthorization(flow), errorIs('AUTH_STATE'));
  assert.equal(x.graph.calls.length, calls);
  assert.equal(x.store.saved, 1);
});

test('expired state and revoked initiating sessions fail before any exchange', async () => {
  for (const mode of ['expired', 'revoked']) {
    const x = setup(), flow = await launch(x);
    if (mode === 'expired') x.advance(300001); else x.store.active = false;
    await assert.rejects(x.service.completeAuthorization(flow), error => ['AUTH_STATE', 'AUTH_SESSION'].includes(error.code));
    assert.equal(x.graph.calls.length, 0);
    assert.equal(x.store.saved, 0);
  }
});

test('provider denial consumes genuine state and stores only a safe error code', async () => {
  const x = setup(), flow = await launch(x);
  await assert.rejects(x.service.completeAuthorization({ ...flow, code: undefined, error: 'access_denied PRIVATE_PROVIDER_DETAIL' }), errorIs('AUTH_DENIED'));
  assert.equal(x.store.lastError, 'AUTH_DENIED');
  assert.equal(x.graph.calls.length, 0);
  await assert.rejects(x.service.completeAuthorization(flow), errorIs('AUTH_STATE'));
  assert.equal(x.store.credential, null);
});

test('missing permissions, wrong Page, wrong app and invalid tokens never become Connected', async () => {
  const cases = [
    { response: 'permissions', value: { data: REQUIRED_PERMISSIONS.map(permission => ({ permission, status: 'declined' })) }, code: 'AUTH_PERMISSION' },
    { response: 'accounts', value: { data: [{ id: '999', name: 'Wrong Page', access_token: PAGE_TOKEN, tasks: ['CREATE_CONTENT'] }] }, code: 'AUTH_TARGET' },
    { response: 'accounts', value: { data: [{ id: PAGE_ID, name: 'Synthetic Page', access_token: PAGE_TOKEN, tasks: ['ANALYZE'] }] }, code: 'AUTH_PERMISSION' },
    { response: 'page', value: { id: '999', name: 'Wrong Page' }, code: 'AUTH_TARGET' }
  ];
  for (const item of cases) {
    const x = setup({ overrides: { [item.response]: item.value } }), flow = await launch(x);
    await assert.rejects(x.service.completeAuthorization(flow), errorIs(item.code));
    assert.equal(x.store.saved, 0);
    assert.equal((await x.service.getStatus()).connected, false);
  }
  for (const mutation of [{ is_valid: false }, { app_id: '0000' }, { expires_at: Math.floor(NOW / 1000) - 1 }]) {
    const x = setup();
    Object.assign(x.graph.responses.page_debug.data, mutation);
    await assert.rejects(x.service.completeAuthorization(await launch(x)), errorIs('AUTH_TOKEN'));
    assert.equal(x.store.saved, 0);
  }
});

test('a failed reconnect preserves the existing encrypted connection and safe failure survives restart', async () => {
  const x = setup();
  await connect(x);
  const before = clone(x.store.credential);
  x.graph.responses.permissions = { data: [] };
  await assert.rejects(x.service.completeAuthorization(await launch(x)), errorIs('AUTH_PERMISSION'));
  assert.deepEqual(x.store.credential, before);
  const status = await x.restart().getStatus();
  assert.equal(status.connected, true);
  assert.equal(status.error_code, 'AUTH_PERMISSION');
  assert.equal(x.store.saved, 1);
});

test('initiator revocation during exchange prevents persistence and preserves earlier credentials', async () => {
  const x = setup();
  await connect(x);
  const before = clone(x.store.credential);
  const page = clone(x.graph.responses.page);
  x.graph.responses.page = () => {
    x.store.active = false;
    return new Response(JSON.stringify(page), { status: 200 });
  };
  await assert.rejects(x.service.completeAuthorization(await launch(x)), error => ['AUTH_SESSION', 'AUTH_CONFLICT'].includes(error.code));
  assert.deepEqual(x.store.credential, before);
  assert.equal(x.store.saved, 1);
});

test('status fails closed for corrupt ciphertext, changed configuration and expired records', async () => {
  for (const mode of ['corrupt', 'configuration', 'expiry']) {
    const x = setup();
    await connect(x);
    const before = x.graph.calls.length;
    let service = x.restart();
    if (mode === 'corrupt') x.store.credential.encrypted_credential = 'invalid-ciphertext';
    if (mode === 'configuration') service = x.restart({ ...x.env, FACEBOOK_PAGE_ID_TARGET: '11111' });
    if (mode === 'expiry') x.store.credential.expires_at = new Date(x.clock() - 1);
    const status = await service.getStatus();
    assert.equal(status.connected, false);
    assert.equal(status.status, 'not_connected');
    assert.equal(status.connection.evidence, 'none');
    assert.equal(status.connection.page, null);
    assert.equal(x.graph.calls.length, before);
  }
});

test('stale status revalidates once for concurrent callers and provider failure preserves ciphertext', async () => {
  const x = setup();
  await connect(x);
  const before = clone(x.store.credential);
  x.advance(300001);
  x.graph.responses.page.name = 'Renamed Synthetic Page';
  const callsBefore = x.graph.calls.length;
  const statuses = await Promise.all([x.service.getStatus(), x.service.getStatus(), x.service.getStatus()]);
  assert(statuses.every(status => status.connected));
  assert(statuses.every(status => status.connection.page.name === 'Renamed Synthetic Page'));
  const refreshedCallCount = x.graph.calls.length;
  const cached = await x.service.getStatus();
  assert.equal(cached.connection.page.name, 'Renamed Synthetic Page');
  assert.equal(x.graph.calls.length, refreshedCallCount);
  assert.equal(x.store.credential.page_name, 'Renamed Synthetic Page');
  const operations = x.graph.calls.slice(callsBefore).map(call => call.operation);
  assert.equal(operations.filter(operation => operation === 'page_debug').length, 1);
  assert.equal(operations.filter(operation => operation === 'page').length, 1);
  x.advance(300001);
  x.graph.responses.page_debug = new Error('PRIVATE_NETWORK_DETAIL ' + PAGE_TOKEN);
  const failed = await x.service.getStatus();
  assert.equal(failed.connected, false);
  assert.equal(failed.error_code, 'AUTH_PROVIDER');
  assert.equal(x.store.credential.encrypted_credential, before.encrypted_credential);
  assert(!JSON.stringify(failed).includes('PRIVATE_NETWORK_DETAIL'));
  assert(!JSON.stringify(failed).includes(PAGE_TOKEN));
});

test('aggregate status deadline aborts pending provider work and prevents later writes or requests', async () => {
  const x = setup();
  await connect(x);
  x.advance(300001);
  const credential = clone(x.store.credential);
  const before = x.graph.calls.length;
  const debug = clone(x.graph.responses.page_debug);
  let aborted = false;
  x.graph.responses.page_debug = async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    return new Response(JSON.stringify(debug), { status: 200 });
  };
  x.graph.responses.page = ({ options }) => new Promise((_resolve, reject) => {
    const cancel = () => { aborted = true; reject(new Error('PRIVATE_ABORT_DETAIL')); };
    if (options.signal.aborted) return cancel();
    options.signal.addEventListener('abort', cancel, { once: true });
  });
  const bounded = createFacebookService({ store: x.store, env: x.env,
    fetchImpl: x.graph.fetchImpl, clock: x.clock, timeoutMs: { status: 100, callback: 100 } });
  const started = Date.now();
  const status = await bounded.getStatus();
  assert(Date.now() - started < 1500, 'aggregate deadline must complete before the per-request timeout');
  assert.equal(status.connected, false);
  assert.equal(status.error_code, 'AUTH_PROVIDER');
  assert.equal(aborted, true);
  assert.deepEqual(x.graph.calls.slice(before).map(call => call.operation), ['page_debug', 'page']);
  const requests = x.graph.calls.length;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(x.graph.calls.length, requests);
  assert.equal(x.store.validationWrites, 0);
  assert.equal(x.store.saved, 1);
  assert.deepEqual(x.store.credential, credential);
  assert(!JSON.stringify(status).includes('PRIVATE_ABORT_DETAIL'));
});

test('provider and storage failures never expose private bodies or configuration', async () => {
  const x = setup();
  x.graph.responses.exchange = () => new Response(JSON.stringify({ error: { message: 'PRIVATE_PROVIDER_DETAIL ' + PAGE_TOKEN } }), { status: 500 });
  await assert.rejects(x.service.completeAuthorization(await launch(x)), error => {
    assert(ERROR_CODES.has(error.code));
    assert(!String(error).includes('PRIVATE_PROVIDER_DETAIL'));
    assert(!String(error).includes(PAGE_TOKEN));
    return true;
  });
  assert.equal(x.store.saved, 0);
  x.store.fail = 'PRIVATE_DATABASE_DETAIL';
  const status = await x.service.getStatus();
  assert.equal(status.connected, false);
  assert.equal(status.error_code, 'AUTH_STORAGE');
  assert(!JSON.stringify(status).includes('PRIVATE_DATABASE_DETAIL'));
});

test('invalid configuration never reaches persistence or the provider', async () => {
  const x = setup({ env: { ...envFixture(), FACEBOOK_TOKEN_ENCRYPTION_KEY: '' } });
  const status = await x.service.getStatus();
  assert.equal(status.connected, false);
  assert.equal(status.status, 'not_configured');
  assert.equal(status.configuration.valid, false);
  assert.equal(status.configuration.error_code, 'invalid_configuration');
  assert.deepEqual(status.configuration.missing, ['FACEBOOK_TOKEN_ENCRYPTION_KEY']);
  assert.equal(status.capabilities.oauth, false);
  await assert.rejects(x.service.beginAuthorization({ sessionId: SESSION_ID }), errorIs('AUTH_CONFIG'));
  assert.equal(x.store.statusReads, 0);
  assert.equal(x.store.attempts.size, 0);
  assert.equal(x.graph.calls.length, 0);
});

test('granular permission targets must authorize the configured Page; absent target_ids allows all', async () => {
  const x = setup();
  x.graph.responses.user_debug.data.granular_scopes = REQUIRED_PERMISSIONS.map(scope => ({ scope, target_ids: ['999'] }));
  await assert.rejects(x.service.completeAuthorization(await launch(x)), errorIs('AUTH_PERMISSION'));
  assert.equal(x.store.saved, 0);
  const allTargets = setup();
  allTargets.graph.responses.user_debug.data.granular_scopes = REQUIRED_PERMISSIONS.map(scope => ({ scope }));
  allTargets.graph.responses.page_debug.data.granular_scopes = REQUIRED_PERMISSIONS.map(scope => ({ scope }));
  await connect(allTargets);
  assert.equal((await allTargets.service.getStatus()).connected, true);
});

test('Page debug may omit data-access expiry while present malformed or expired values fail closed', async () => {
  const omitted = setup();
  delete omitted.graph.responses.page_debug.data.data_access_expires_at;
  await connect(omitted);
  const status = await omitted.service.getStatus();
  assert.equal(status.connected, true);
  assert.equal(status.connection.expires_at, null);
  for (const expiry of ['unknown', -1, Math.floor(NOW / 1000) - 1]) {
    const x = setup();
    x.graph.responses.page_debug.data.data_access_expires_at = expiry;
    await assert.rejects(x.service.completeAuthorization(await launch(x)), errorIs('AUTH_TOKEN'));
    assert.equal(x.store.saved, 0);
  }
});

test('Page discovery follows bounded cursors on the fixed Meta origin, never arbitrary next URLs', async () => {
  const x = setup();
  const selected = clone(x.graph.responses.accounts);
  let pages = 0;
  x.graph.responses.accounts = ({ url }) => {
    pages += 1;
    const body = pages === 1 ? { data: [], paging: { next: 'https://untrusted.invalid/steal', cursors: { after: 'synthetic-cursor' } } } : selected;
    if (pages === 2) assert.equal(url.searchParams.get('after'), 'synthetic-cursor');
    return new Response(JSON.stringify(body), { status: 200 });
  };
  await connect(x);
  assert.equal(pages, 2);
  const cyclic = setup();
  cyclic.graph.responses.accounts = { data: [], paging: { next: 'https://untrusted.invalid/steal', cursors: { after: 'same-cursor' } } };
  await assert.rejects(cyclic.service.completeAuthorization(await launch(cyclic)), errorIs('AUTH_PROVIDER'));
  assert.equal(cyclic.graph.calls.filter(call => call.operation === 'accounts').length, 2);
  assert.equal(cyclic.store.saved, 0);
});

test('oversized, malformed and redirected provider responses remain bounded safe failures', async () => {
  for (const response of [
    () => new Response('x'.repeat(1024 * 1024 + 1), { status: 200 }),
    () => new Response('not-json PRIVATE_PROVIDER_DETAIL', { status: 200 }),
    () => new Response('', { status: 302, headers: { location: 'https://untrusted.invalid/steal' } })
  ]) {
    const x = setup({ overrides: { exchange: response } });
    await assert.rejects(x.service.completeAuthorization(await launch(x)), error => {
      assert(ERROR_CODES.has(error.code));
      assert(!String(error).includes('PRIVATE_PROVIDER_DETAIL'));
      assert(!String(error).includes('untrusted.invalid'));
      return true;
    });
    assert.equal(x.graph.calls.length, 1);
    assert.equal(x.store.saved, 0);
  }
});

test('a late completion cannot overwrite credentials saved by a concurrent successful flow', async () => {
  const x = setup();
  const first = await launch(x), second = await launch(x);
  assert.deepEqual(await x.service.completeAuthorization(first), { ok: true });
  const before = clone(x.store.credential);
  await assert.rejects(x.service.completeAuthorization(second), errorIs('AUTH_CONFLICT'));
  assert.deepEqual(x.store.credential, before);
  assert.equal(x.store.saved, 1);
});

test('PostgreSQL transitions enforce the existing Admin expiry policy and consume state atomically', async () => {
  const queries = [];
  const db = { query: async request => {
    queries.push(request);
    return { rows: [{ id: SESSION_ID, expires_at: new Date(NOW + 300000) }] };
  } };
  const store = createFacebookStore({ db });
  await store.createAttempt({ id: SESSION_ID, requestDigest: 'a'.repeat(64), configurationId: 'config', sessionId: SESSION_ID });
  await store.launchAttempt({ requestDigest: 'a'.repeat(64), stateDigest: 'b'.repeat(64), nonceDigest: 'c'.repeat(64), configurationId: 'config' });
  await store.consumeAttempt({ stateDigest: 'b'.repeat(64), nonceDigest: 'c'.repeat(64), configurationId: 'config' });
  assert.equal(queries.length, 3, 'each transition uses one PostgreSQL statement');
  for (const { text, values, query_timeout } of queries) {
    assert.equal(query_timeout, 5000);
    assert.deepEqual(values.slice(0, 2), [8 * 60 * 60 * 1000, 30 * 60 * 1000]);
    for (const predicate of ['revoked_at IS NULL', 'expires_at > clock_timestamp()',
      'created_at <= clock_timestamp()', 'last_activity_at <= clock_timestamp()',
      "last_activity_at > clock_timestamp() - ($2::bigint * INTERVAL '1 millisecond')"])
      assert(text.includes(predicate));
    assert(!/UPDATE\s+admin_sessions/i.test(text));
    assert(!/SET\s+last_activity_at/i.test(text));
  }
  const consume = queries[2].text;
  assert.match(consume, /UPDATE facebook_oauth_attempts/);
  assert.match(consume, /SET consumed_at = clock_timestamp\(\), state_digest = NULL, browser_nonce_digest = NULL/);
  assert.match(consume, /a\.state_digest = \$3 AND a\.browser_nonce_digest = \$4/);
  assert.match(consume, /a\.configuration_id = \$5/);
  assert.match(consume, /a\.consumed_at IS NULL AND a\.expires_at > clock_timestamp\(\)/);
});

test('credential persistence rechecks live session and version; errors cannot mutate token fields', async () => {
  const queries = [];
  const db = { query: async request => { queries.push(request); return { rows: [{ saved: true }] }; } };
  const store = createFacebookStore({ db });
  assert.equal(await store.saveCredential({ attemptId: SESSION_ID, configurationId: 'config',
    encryptedCredential: 'synthetic-ciphertext', credentialVersion: SESSION_ID,
    pageId: PAGE_ID, pageName: 'Synthetic Page', expiresAt: null, validatedAt: new Date(NOW) }), true);
  const save = queries[0];
  assert.match(save.text, /a\.consumed_at IS NOT NULL AND a\.completed_at IS NULL/);
  assert.match(save.text, /s\.revoked_at IS NULL/);
  assert.match(save.text, /FOR UPDATE OF a FOR SHARE OF s/);
  assert.match(save.text, /facebook_connections\.credential_version IS NOT DISTINCT FROM/);
  assert.match(save.text, /SELECT baseline_credential_version FROM eligible/);
  assert.match(save.text, /WHERE attempt_id = \$3::uuid AND EXISTS \(SELECT 1 FROM saved\)/);
  await store.recordError({ attemptId: SESSION_ID, code: 'AUTH_PERMISSION' });
  const failure = queries[1].text;
  assert.match(failure, /consumed_at IS NOT NULL AND completed_at IS NULL/);
  assert.match(failure, /credential_version IS NOT DISTINCT FROM/);
  assert(!/encrypted_credential\s*=|page_id\s*=|page_name\s*=/i.test(failure));
  assert.deepEqual(queries[1].values, [SESSION_ID, 'AUTH_PERMISSION']);
});

