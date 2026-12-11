'use strict';

// Only synthetic configuration and an in-memory Admin-session DB stub are used.
// Do not import server.js: it loads local configuration and starts the application.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { createV3AdminAuthRouter } = require('../v3-admin-auth');
const { createV3AdminSessionManager } = require('../v3-admin-session');
const { createFacebookRouters, COOKIE_NAME } = require('../facebook-status');
const { REQUIRED_ENV, createFacebookService } = require('../facebook-auth');

const ORIGIN = 'https://vmpix-v3.onrender.com';
const TOKEN = 'a'.repeat(64);
const HEADERS = { origin: ORIGIN, authorization: 'Bearer ' + TOKEN, 'x-v3-admin-request': '1' };
const configured = () => ({ META_APP_ID: '123', META_APP_SECRET: 'SYNTHETIC_PRIVATE_SECRET', META_GRAPH_VERSION: 'v27.0',
  META_REDIRECT_URI: 'https://vmpix-data.onrender.com/api/facebook/oauth/callback', FACEBOOK_PAGE_ID_TARGET: '456',
  FACEBOOK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString('base64'), DATABASE_URL: 'postgres://synthetic.invalid/unused' });

async function fixture(t, { env = {}, enabled = true, invalid = false, unavailable = false, malformedAuth = false,
  overrides = {} } = {}) {
  const queries = [], environmentReads = [];
  const db = { query: async (sql, values) => {
    queries.push({ sql, values });
    if (unavailable) throw new Error('PRIVATE_DATABASE_DETAIL');
    assert.match(sql, /FROM admin_sessions/);
    const valid = !invalid && values[0].equals(createHash('sha256').update(TOKEN).digest());
    return { rowCount: valid ? 1 : 0, rows: valid ? [{ session_id: '00000000-0000-4000-8000-000000000001',
      expires_at: new Date(Date.now() + 3600000) }] : [] };
  } };
  const adminAuth = createV3AdminAuthRouter({ sessions: createV3AdminSessionManager({ db }), env: {
    V3_ADMIN_AUTH_ENABLED: String(enabled), V3_ADMIN_AUTH_ORIGIN: ORIGIN,
    V3_ADMIN_PASSWORD_HASH: malformedAuth ? '' : 'scrypt$v1$' + '0'.repeat(32) + '$' + '0'.repeat(64)
  } });
  const observedEnv = new Proxy(env, { get(target, name) { environmentReads.push(name); return target[name]; } });
  const operations = [];
  const service = {
    getStatus: () => createFacebookService({ env: observedEnv, store: {
      readStatus: async () => ({ credential: null, last_error: null }) } }).getStatus(),
    beginAuthorization: async input => { operations.push({ name: 'start', input }); return { ok: true,
      authorization_url: 'https://vmpix-data.onrender.com/api/facebook/oauth/authorize?request=' + 'r'.repeat(43),
      expires_at: new Date(Date.now() + 300000).toISOString() }; },
    launchAuthorization: async input => { operations.push({ name: 'launch', input }); return {
      nonce: 'n'.repeat(43), authorization_url: 'https://www.facebook.com/v27.0/dialog/oauth?state=' + 's'.repeat(43) }; },
    completeAuthorization: async input => { operations.push({ name: 'complete', input }); return { ok: true }; },
    ...overrides
  };
  const app = express();
  const facebook = createFacebookRouters({ adminAuth, db, service });
  app.use('/api/admin/facebook', facebook.adminRouter);
  app.use('/api/facebook/oauth', facebook.oauthRouter);
  // A permissive legacy route must never receive any request to this namespace.
  app.use((_req, res) => res.status(599).json({ legacyBypass: true }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const request = ({ method = 'GET', pathname = '/api/admin/facebook/status', headers = HEADERS, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: pathname, method, headers }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text,
          body: text && res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : null }));
      });
      req.on('error', reject); req.end(body);
    });
  return { request, queries, environmentReads, operations };
}

test('configuration status exposes fixed names/booleans, never values or assumed connection', async () => {
  const status = env => createFacebookService({ env, store: { readStatus: async () => ({ credential: null }) } }).getStatus();
  const absent = await status({});
  assert.equal(absent.status, 'not_configured');
  assert.equal(absent.configured, false);
  assert.deepEqual(absent.configuration.missing, REQUIRED_ENV);
  assert(Object.values(absent.configuration.present).every(value => value === false));
  const partial = await status({ META_APP_ID: '   ', META_APP_SECRET: 123, META_GRAPH_VERSION: 'synthetic-version' });
  assert.equal(partial.configuration.present.META_APP_ID, false);
  assert.equal(partial.configuration.present.META_APP_SECRET, false);
  assert.equal(partial.configuration.present.META_GRAPH_VERSION, true);
  const ready = await status({ ...configured(), connected: true, facebook_token: 'V2_PRIVATE_TOKEN' });
  assert.equal(ready.status, 'not_connected');
  assert.equal(ready.configured, true);
  assert.equal(ready.connected, false);
  assert.deepEqual(ready.connection, { evidence: 'none', page: null, validated_at: null, expires_at: null });
  assert.deepEqual(ready.capabilities, { oauth: true, publishing: false });
  assert.deepEqual(ready.configuration.missing, []);
  assert(!JSON.stringify(ready).includes('SYNTHETIC_PRIVATE_'));
  assert(!JSON.stringify(ready).includes('V2_PRIVATE_TOKEN'));
});

test('real V3 Admin boundary protects status and uses read-only session validation', async t => {
  const x = await fixture(t, { env: configured() });
  const response = await x.request();
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'not_connected');
  assert.equal(response.body.connected, false);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['access-control-allow-origin'], ORIGIN);
  assert.equal(response.headers['access-control-allow-credentials'], undefined);
  assert.deepEqual(x.environmentReads, REQUIRED_ENV);
  assert.equal(x.queries.length, 1);
  const sql = x.queries[0].sql;
  assert(!/\b(UPDATE|INSERT|DELETE|CREATE|ALTER|FOR UPDATE|pg_.*lock)\b/i.test(sql));
  for (const condition of ['revoked_at IS NULL', 'expires_at > checked_at', 'created_at <= checked_at',
    'last_activity_at <= checked_at', 'last_activity_at > checked_at - ($3::bigint']) assert(sql.includes(condition));
  assert(!response.text.includes('SYNTHETIC_PRIVATE_'));
});

test('authenticated missing configuration remains a successful but not-configured status', async t => {
  const x = await fixture(t);
  const response = await x.request();
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'not_configured');
  assert.equal(response.body.connected, false);
  assert.deepEqual(response.body.configuration.missing, REQUIRED_ENV);
});

test('missing, malformed and unrecognized sessions cannot inspect configuration', async t => {
  const x = await fixture(t, { env: configured() });
  for (const headers of [
    { origin: ORIGIN, 'x-v3-admin-request': '1' },
    { ...HEADERS, authorization: 'Bearer invalid' },
    { ...HEADERS, authorization: 'Bearer ' + 'b'.repeat(64) }
  ]) {
    const response = await x.request({ headers });
    assert.equal(response.status, 401);
    assert.equal(response.body.configuration, undefined);
  }
  assert.deepEqual(x.environmentReads, []);
  assert.equal(x.queries.length, 1);
});

test('legacy tokens, cookies and query credentials never bypass the V3 Admin session', async t => {
  const x = await fixture(t, { env: configured() });
  for (const headers of [
    { origin: ORIGIN, 'x-v3-admin-request': '1', 'x-admin-token': TOKEN },
    { origin: ORIGIN, 'x-v3-admin-request': '1', cookie: '__Host-v3_admin_session=' + TOKEN }
  ]) assert.equal((await x.request({ headers })).status, 401);
  assert.equal((await x.request({ pathname: '/api/admin/facebook/status?token=' + TOKEN })).status, 404);
  assert.deepEqual(x.environmentReads, []);
  assert.equal(x.queries.length, 0);
});

test('missing request marker and untrusted or missing origin fail before session/configuration access', async t => {
  const x = await fixture(t, { env: configured() });
  for (const headers of [
    { authorization: HEADERS.authorization, origin: ORIGIN },
    { authorization: HEADERS.authorization, 'x-v3-admin-request': '1' },
    { ...HEADERS, origin: 'https://untrusted.invalid' }
  ]) assert.equal((await x.request({ headers })).status, 403);
  assert.deepEqual(x.environmentReads, []);
  assert.equal(x.queries.length, 0);
});

test('disabled, malformed or unavailable Admin authentication fails closed without environment access', async t => {
  for (const options of [
    { enabled: false, headers: {}, expected: 401 },
    { enabled: false, headers: HEADERS, expected: 404 },
    { malformedAuth: true, headers: HEADERS, expected: 503 },
    { invalid: true, headers: HEADERS, expected: 401 },
    { unavailable: true, headers: HEADERS, expected: 503 }
  ]) {
    const x = await fixture(t, { ...options, env: configured() });
    const response = await x.request({ headers: options.headers });
    assert.equal(response.status, options.expected);
    assert.deepEqual(x.environmentReads, []);
    assert(!response.text.includes('PRIVATE_DATABASE_DETAIL'));
  }
});

test('preflight uses existing V3 origin/header policy and allows only GET', async t => {
  const x = await fixture(t, { env: configured() });
  const headers = { origin: ORIGIN, 'access-control-request-method': 'GET',
    'access-control-request-headers': 'Authorization, X-V3-Admin-Request' };
  const accepted = await x.request({ method: 'OPTIONS', headers });
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers['access-control-allow-origin'], ORIGIN);
  assert.equal(accepted.headers['access-control-allow-methods'], 'GET');
  assert.equal(accepted.headers['access-control-allow-credentials'], undefined);
  for (const rejected of [
    { ...headers, origin: 'https://untrusted.invalid' },
    { ...headers, 'access-control-request-method': 'POST' },
    { ...headers, 'access-control-request-headers': 'Authorization' },
    { ...headers, 'access-control-request-headers': 'X-V3-Admin-Request, X-Admin-Token' }
  ]) assert.equal((await x.request({ method: 'OPTIONS', headers: rejected })).status, 403);
  assert.deepEqual(x.environmentReads, []);
  assert.equal(x.queries.length, 0);
});

test('unsupported methods and unavailable callback/publishing paths fail closed', async t => {
  const x = await fixture(t, { env: configured() });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
    const response = await x.request({ method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.allow, 'GET, OPTIONS');
  }
  for (const suffix of ['/oauth/callback', '/publish', '/status/', '/STATUS']) {
    assert.equal((await x.request({ pathname: '/api/admin/facebook' + suffix })).status, 404);
  }
  assert.deepEqual(x.environmentReads, []);
  assert.equal(x.queries.length, 0);
});

test('configuration read failures are sanitized and never returned as connected', async t => {
  const env = Object.defineProperty({}, 'META_APP_ID', { get() { throw new Error('PRIVATE_CONFIG_DETAIL'); } });
  const x = await fixture(t, { env });
  const response = await x.request();
  assert.equal(response.status, 503);
  assert.deepEqual(response.body, { ok: false, error: 'AUTH_PROVIDER', error_code: 'AUTH_PROVIDER' });
  assert(!response.text.includes('PRIVATE_CONFIG_DETAIL'));
});

test('production status mount precedes shared CORS and legacy Admin bypass', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const mount = source.indexOf("app.use('/api/admin/facebook', facebook.adminRouter);");
  assert(mount > source.indexOf('const v3AdminAuthRouter = createV3AdminAuthRouter'));
  assert(mount < source.indexOf('app.use(allowCors)'));
  assert(mount < source.indexOf("app.use(['/api/admin', '/admin/import'"));
  assert(source.indexOf("app.use('/api/facebook/oauth', facebook.oauthRouter);") < source.indexOf('app.use(allowCors)'));
});

test('OAuth start requires real V3 Admin session and accepts no caller-selected body', async t => {
  const x = await fixture(t);
  const pathname = '/api/admin/facebook/oauth/start';
  assert.equal((await x.request({ method: 'POST', pathname, headers: {} })).status, 403);
  assert.equal((await x.request({ method: 'POST', pathname,
    headers: { ...HEADERS, 'content-length': '2', 'content-type': 'application/json' }, body: '{}' })).status, 400);
  assert.equal(x.operations.length, 0);
  const response = await x.request({ method: 'POST', pathname });
  assert.equal(response.status, 200);
  assert.equal(x.operations[0].name, 'start');
  assert.equal(x.operations[0].input.sessionId, '00000000-0000-4000-8000-000000000001');
  assert.match(response.body.authorization_url, /^https:\/\/vmpix-data\.onrender\.com\/api\/facebook\/oauth\/authorize\?request=[A-Za-z0-9_-]{43}$/);
  assert(x.queries.every(({ sql }) => !/UPDATE|INSERT|DELETE|FOR UPDATE/.test(sql)));
  assert.equal(response.headers['access-control-allow-credentials'], undefined);
});

test('OAuth start preflight supports only the existing explicit-origin header policy', async t => {
  const x = await fixture(t);
  const pathname = '/api/admin/facebook/oauth/start';
  const headers = { origin: ORIGIN, 'access-control-request-method': 'POST',
    'access-control-request-headers': 'Authorization, X-V3-Admin-Request' };
  assert.equal((await x.request({ method: 'OPTIONS', pathname, headers })).status, 204);
  assert.equal((await x.request({ method: 'OPTIONS', pathname,
    headers: { ...headers, 'access-control-request-method': 'GET' } })).status, 403);
  assert.equal(x.operations.length, 0);
  assert.equal(x.queries.length, 0);
});

test('OAuth start errors expose only actionable allowlisted codes', async t => {
  const x = await fixture(t, { overrides: { beginAuthorization: async () => {
    throw Object.assign(new Error('PRIVATE_PROVIDER_DETAIL'), { code: 'AUTH_CONFIG' });
  } } });
  const response = await x.request({ method: 'POST', pathname: '/api/admin/facebook/oauth/start' });
  assert.equal(response.status, 503);
  assert.deepEqual(response.body, { ok: false, error: 'AUTH_CONFIG', error_code: 'AUTH_CONFIG' });
  assert(!response.text.includes('PRIVATE_PROVIDER_DETAIL'));
});

test('first-party launch sets callback-scoped protected cookie without needing Admin bearer', async t => {
  const x = await fixture(t);
  const response = await x.request({ pathname: '/api/facebook/oauth/authorize?request=' + 'r'.repeat(43), headers: {} });
  assert.equal(response.status, 303);
  assert.match(response.headers.location, /^https:\/\/www\.facebook\.com\//);
  const cookie = response.headers['set-cookie'][0];
  for (const value of [COOKIE_NAME + '=', 'HttpOnly', 'Secure', 'SameSite=Lax',
    'Path=/api/facebook/oauth/callback', 'Max-Age=300']) assert(cookie.includes(value));
  assert(!cookie.includes('Domain='));
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(x.operations[0].name, 'launch');
  assert.equal(x.queries.length, 0);
});

test('callback validates browser-cookie shape and always returns to fixed System URL', async t => {
  const x = await fixture(t, { overrides: { completeAuthorization: async input => {
    if (input.nonce !== 'n'.repeat(43)) throw Object.assign(new Error('PRIVATE_STATE_DETAIL'), { code: 'AUTH_STATE' });
  } } });
  const pathname = '/api/facebook/oauth/callback?state=' + 's'.repeat(43) + '&code=synthetic-code';
  const fixed = 'https://vmpix-v3.onrender.com/admin?station=system#facebook=';
  const accepted = await x.request({ pathname, headers: { cookie: COOKIE_NAME + '=' + 'n'.repeat(43) } });
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.location, fixed + 'connected');
  assert(accepted.headers['set-cookie'][0].includes('Max-Age=0'));
  for (const headers of [{}, { cookie: COOKIE_NAME + '=' + 'n'.repeat(43) + '; ' + COOKIE_NAME + '=' + 'n'.repeat(43) }]) {
    const rejected = await x.request({ pathname, headers });
    assert.equal(rejected.headers.location, fixed + 'AUTH_STATE');
    assert(!rejected.text.includes('PRIVATE_STATE_DETAIL'));
  }
  for (const query of ['&state=duplicate', '&redirect_uri=https://untrusted.invalid', '&return=https://untrusted.invalid']) {
    const rejected = await x.request({ pathname: pathname + query, headers: {} });
    assert.equal(rejected.headers.location, fixed + 'AUTH_STATE');
  }
  assert.equal((await x.request({ method: 'POST', pathname, headers: {} })).status, 405);
  assert.equal(x.queries.length, 0);
});
