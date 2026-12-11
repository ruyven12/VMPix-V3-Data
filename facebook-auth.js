'use strict';

const crypto = require('node:crypto');

const CALLBACK_URL = 'https://vmpix-data.onrender.com/api/facebook/oauth/callback';
const LAUNCH_URL = 'https://vmpix-data.onrender.com/api/facebook/oauth/authorize';
const SYSTEM_URL = 'https://vmpix-v3.onrender.com/admin?station=system';
const REQUIRED_ENV = Object.freeze(['META_APP_ID', 'META_APP_SECRET', 'META_GRAPH_VERSION',
  'META_REDIRECT_URI', 'FACEBOOK_PAGE_ID_TARGET', 'FACEBOOK_TOKEN_ENCRYPTION_KEY', 'DATABASE_URL']);
const REQUIRED_PERMISSIONS = Object.freeze(['pages_show_list', 'pages_read_engagement', 'pages_manage_posts']);
const ERROR_CODES = new Set(['AUTH_STATE', 'AUTH_DENIED', 'AUTH_SESSION', 'AUTH_CONFIG', 'AUTH_EXCHANGE',
  'AUTH_PERMISSION', 'AUTH_TARGET', 'AUTH_TOKEN', 'AUTH_PROVIDER', 'AUTH_STORAGE', 'AUTH_CONFLICT']);
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FRESH_MS = 5 * 60 * 1000;
const fault = code => Object.assign(new Error(ERROR_CODES.has(code) ? code : 'AUTH_PROVIDER'),
  { code: ERROR_CODES.has(code) ? code : 'AUTH_PROVIDER' });
const safeCode = error => ERROR_CODES.has(error?.code) ? error.code : 'AUTH_PROVIDER';
const digest = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const nonce = () => crypto.randomBytes(32).toString('base64url');
const tokenLike = value => typeof value === 'string' && value.length >= 8 && value.length <= 8192 && !/[\s\x00-\x1f\x7f]/.test(value);
const timestamp = value => value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN;
const iso = value => new Date(value).toISOString();

function readFacebookConfig(env = process.env) {
  const values = Object.fromEntries(REQUIRED_ENV.map(name => {
    const value = env[name];
    return [name, typeof value === 'string' ? value.trim() : ''];
  }));
  const present = Object.fromEntries(REQUIRED_ENV.map(name => [name, values[name].length > 0]));
  const missing = REQUIRED_ENV.filter(name => !present[name]);
  let key = null;
  try {
    const decoded = Buffer.from(values.FACEBOOK_TOKEN_ENCRYPTION_KEY, 'base64');
    if (decoded.length === 32 && decoded.toString('base64') === values.FACEBOOK_TOKEN_ENCRYPTION_KEY) key = decoded;
  } catch { /* Invalid configuration remains unavailable. */ }
  const configured = missing.length === 0 && /^\d{1,32}$/.test(values.META_APP_ID) &&
    /^\d{1,32}$/.test(values.FACEBOOK_PAGE_ID_TARGET) && /^v\d{1,3}\.\d{1,2}$/.test(values.META_GRAPH_VERSION) &&
    values.META_REDIRECT_URI === CALLBACK_URL && values.META_APP_SECRET.length <= 512 && !!key;
  const configurationId = configured ? digest(JSON.stringify(REQUIRED_ENV.filter(name => name !== 'DATABASE_URL').map(name => values[name]))) : '';
  return { configured, configurationId, key, appId: values.META_APP_ID, appSecret: values.META_APP_SECRET,
    graphVersion: values.META_GRAPH_VERSION, redirectUri: values.META_REDIRECT_URI, pageId: values.FACEBOOK_PAGE_ID_TARGET,
    configuration: { required: [...REQUIRED_ENV], present, missing, valid: configured,
      error_code: configured ? null : 'invalid_configuration' } };
}

function sealCredential(value, config) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', config.key, iv);
  cipher.setAAD(Buffer.from('facebook-v1:' + config.configurationId + ':page-credential'));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.');
}

function unsealCredential(value, config) {
  try {
    if (typeof value !== 'string' || value.length > 32768) throw new Error();
    const [version, ivText, tagText, ciphertextText, extra] = value.split('.');
    if (version !== 'v1' || extra !== undefined || !ciphertextText) throw new Error();
    const [iv, tag, ciphertext] = [ivText, tagText, ciphertextText].map(text => {
      const bytes = Buffer.from(text, 'base64');
      if (bytes.toString('base64') !== text) throw new Error();
      return bytes;
    });
    if (iv.length !== 12 || tag.length !== 16) throw new Error();
    const decipher = crypto.createDecipheriv('aes-256-gcm', config.key, iv);
    decipher.setAAD(Buffer.from('facebook-v1:' + config.configurationId + ':page-credential'));
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
  } catch { throw fault('AUTH_TOKEN'); }
}

function createFacebookService({ store, env = process.env, fetchImpl = global.fetch, clock = Date.now,
  timeoutMs = {} } = {}) {
  const config = readFacebookConfig(env);
  let inFlight = null;
  const checkDeadline = context => { if (context?.signal.aborted) throw fault('AUTH_PROVIDER'); };
  const bounded = async (work, maximum, configured) => {
    const ms = Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, maximum) : maximum;
    const controller = new AbortController();
    const context = { signal: controller.signal, deadline: Date.now() + ms };
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(fault('AUTH_PROVIDER')); }, ms);
    });
    try { return await Promise.race([work(context), timeout]); }
    finally { clearTimeout(timer); }
  };
  const requireConfig = () => { if (!config.configured) throw fault('AUTH_CONFIG'); };
  const dbCall = async (method, args, context) => {
    checkDeadline(context);
    try {
      if (typeof store?.[method] !== 'function') throw new Error();
      const result = await store[method](args);
      checkDeadline(context);
      return result;
    } catch (error) {
      if (context?.signal.aborted) throw fault('AUTH_PROVIDER');
      throw fault('AUTH_STORAGE');
    }
  };
  const currentTime = () => {
    const at = clock();
    if (!Number.isSafeInteger(at) || at < 0) throw fault('AUTH_PROVIDER');
    return at;
  };
  const proof = token => crypto.createHmac('sha256', config.appSecret).update(token).digest('hex');

  // Fixed Meta origin and version, bounded response/time, no redirects or retries.
  // Provider bodies and credential-bearing URLs never become logs or public errors.
  async function graph(pathname, { token, params = {}, form, failure = 'AUTH_PROVIDER', context } = {}) {
    checkDeadline(context);
    const url = new URL('https://graph.facebook.com/' + config.graphVersion + pathname);
    Object.entries(params).forEach(([name, value]) => url.searchParams.set(name, String(value)));
    if (token && !pathname.endsWith('/debug_token')) url.searchParams.set('appsecret_proof', proof(token));
    const controller = new AbortController();
    const cancel = () => controller.abort();
    context?.signal.addEventListener('abort', cancel, { once: true });
    const remaining = context ? Math.max(1, context.deadline - Date.now()) : 8000;
    const timer = setTimeout(cancel, Math.min(8000, remaining));
    try {
      const response = await fetchImpl(url.href, { method: form ? 'POST' : 'GET', redirect: 'error',
        signal: controller.signal, headers: { Accept: 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
        ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
      const chunks = []; let size = 0;
      for await (const chunk of response.body || []) {
        checkDeadline(context);
        size += chunk.byteLength;
        if (size > 1024 * 1024) { controller.abort(); throw fault('AUTH_PROVIDER'); }
        chunks.push(Buffer.from(chunk));
      }
      checkDeadline(context);
      if (!response.ok) throw fault(response.status === 429 || response.status >= 500 ? 'AUTH_PROVIDER' : failure);
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.error) throw fault(failure);
      return data;
    } catch (error) { throw fault(ERROR_CODES.has(error?.code) ? error.code : 'AUTH_PROVIDER'); }
    finally { clearTimeout(timer); context?.signal.removeEventListener('abort', cancel); }
  }

  function expiry(data, page) {
    const values = [data.expires_at, ...(data.data_access_expires_at === undefined ? [] : [data.data_access_expires_at])];
    if (values.some(value => !Number.isSafeInteger(value) || value < 0)) throw fault('AUTH_TOKEN');
    if (!page && data.expires_at === 0) throw fault('AUTH_TOKEN');
    const positive = values.filter(value => value > 0).map(value => value * 1000);
    if (positive.some(value => !Number.isSafeInteger(value) || value <= currentTime() + 30000)) throw fault('AUTH_TOKEN');
    return positive.length ? iso(Math.min(...positive)) : null;
  }

  async function validateToken(token, page = false, context) {
    const response = await graph('/debug_token', { token: config.appId + '|' + config.appSecret,
      params: { input_token: token }, failure: 'AUTH_TOKEN', context });
    const data = response.data;
    if (!data || data.is_valid !== true || String(data.app_id) !== config.appId ||
        !Array.isArray(data.scopes) || !REQUIRED_PERMISSIONS.every(scope => data.scopes.includes(scope))) throw fault('AUTH_TOKEN');
    if (page && data.profile_id !== undefined && String(data.profile_id) !== config.pageId) throw fault('AUTH_TARGET');
    if (data.granular_scopes !== undefined) {
      if (!Array.isArray(data.granular_scopes) || data.granular_scopes.length > 100) throw fault('AUTH_PERMISSION');
      for (const scope of data.granular_scopes) {
        if (REQUIRED_PERMISSIONS.includes(scope?.scope) && scope.target_ids !== undefined &&
            (!Array.isArray(scope.target_ids) || !scope.target_ids.map(String).includes(config.pageId))) throw fault('AUTH_PERMISSION');
      }
    }
    return { expiresAt: expiry(data, page) };
  }

  async function validatePage(pageToken, context) {
    const checked = await validateToken(pageToken, true, context);
    const page = await graph('/me', { token: pageToken, params: { fields: 'id,name' }, failure: 'AUTH_TOKEN', context });
    if (String(page.id) !== config.pageId) throw fault('AUTH_TARGET');
    if (typeof page.name !== 'string' || !page.name.trim() || page.name.length > 200) throw fault('AUTH_TARGET');
    return { page: { id: config.pageId, name: page.name }, expiresAt: checked.expiresAt, validatedAt: iso(currentTime()) };
  }

  async function exchangeAndValidate(code, context) {
    const short = await graph('/oauth/access_token', { params: { client_id: config.appId, client_secret: config.appSecret,
      redirect_uri: config.redirectUri, code }, failure: 'AUTH_EXCHANGE', context });
    if (!tokenLike(short.access_token)) throw fault('AUTH_EXCHANGE');
    const long = await graph('/oauth/access_token', { params: { grant_type: 'fb_exchange_token', client_id: config.appId,
      client_secret: config.appSecret, fb_exchange_token: short.access_token }, failure: 'AUTH_EXCHANGE', context });
    if (!tokenLike(long.access_token)) throw fault('AUTH_EXCHANGE');
    const userToken = long.access_token;
    await validateToken(userToken, false, context);
    const permissions = await graph('/me/permissions', { token: userToken, failure: 'AUTH_PERMISSION', context });
    if (!Array.isArray(permissions.data) || permissions.data.length > 100 ||
        !REQUIRED_PERMISSIONS.every(scope => permissions.data.some(item => item?.permission === scope && item.status === 'granted')))
      throw fault('AUTH_PERMISSION');
    let cursor, selected;
    const cursors = new Set();
    for (let count = 0; count < 5; count += 1) {
      const pages = await graph('/me/accounts', { token: userToken,
        params: { fields: 'id,name,access_token,tasks', limit: 100, ...(cursor ? { after: cursor } : {}) }, failure: 'AUTH_TARGET', context });
      if (!Array.isArray(pages.data) || pages.data.length > 100) throw fault('AUTH_PROVIDER');
      const matches = pages.data.filter(page => String(page?.id) === config.pageId);
      if (matches.length > 1) throw fault('AUTH_TARGET');
      if (matches.length) { selected = matches[0]; break; }
      if (!pages.paging?.next) break;
      const next = pages.paging?.cursors?.after;
      if (typeof next !== 'string' || !next || next.length > 1024 || cursors.has(next)) throw fault('AUTH_PROVIDER');
      cursors.add(next); cursor = next;
    }
    if (!selected || !tokenLike(selected.access_token)) throw fault('AUTH_TARGET');
    if (!Array.isArray(selected.tasks) || !selected.tasks.includes('CREATE_CONTENT')) throw fault('AUTH_PERMISSION');
    const validated = await validatePage(selected.access_token, context);
    return { ...validated, pageToken: selected.access_token };
  }

  async function beginAuthorization({ sessionId } = {}) {
    requireConfig();
    if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw fault('AUTH_SESSION');
    const request = nonce();
    const row = await dbCall('createAttempt', { id: crypto.randomUUID(), requestDigest: digest(request),
      configurationId: config.configurationId, sessionId });
    if (!row) throw fault('AUTH_SESSION');
    const expiresAt = timestamp(row.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= currentTime() || expiresAt > currentTime() + FRESH_MS + 10000)
      throw fault('AUTH_STORAGE');
    return { ok: true, authorization_url: LAUNCH_URL + '?request=' + request, expires_at: iso(expiresAt) };
  }

  async function launchAuthorization({ request } = {}) {
    requireConfig();
    if (typeof request !== 'string' || !NONCE.test(request)) throw fault('AUTH_STATE');
    const state = nonce(), browserNonce = nonce();
    const row = await dbCall('launchAttempt', { requestDigest: digest(request), stateDigest: digest(state),
      nonceDigest: digest(browserNonce), configurationId: config.configurationId });
    if (!row) throw fault('AUTH_STATE');
    const url = new URL('https://www.facebook.com/' + config.graphVersion + '/dialog/oauth');
    Object.entries({ client_id: config.appId, redirect_uri: config.redirectUri, state, response_type: 'code',
      scope: REQUIRED_PERMISSIONS.join(','), auth_type: 'rerequest' }).forEach(([name, value]) => url.searchParams.set(name, value));
    return { authorization_url: url.href, nonce: browserNonce };
  }

  async function completeAuthorizationInner({ state, nonce: browserNonce, code, error } = {}, context) {
    requireConfig();
    if (typeof state !== 'string' || !NONCE.test(state) || typeof browserNonce !== 'string' || !NONCE.test(browserNonce))
      throw fault('AUTH_STATE');
    const attempt = await dbCall('consumeAttempt', { stateDigest: digest(state), nonceDigest: digest(browserNonce),
      configurationId: config.configurationId }, context);
    if (!attempt) throw fault('AUTH_STATE');
    try {
      if (error !== undefined) throw fault('AUTH_DENIED');
      if (typeof code !== 'string' || !code || code.length > 2048 || /[\x00-\x1f\x7f]/.test(code)) throw fault('AUTH_STATE');
      const validated = await exchangeAndValidate(code, context);
      const encryptedCredential = sealCredential({ pageToken: validated.pageToken, pageId: validated.page.id,
        scopes: [...REQUIRED_PERMISSIONS], tasks: ['CREATE_CONTENT'], expiresAt: validated.expiresAt }, config);
      // Leave the bounded DB query enough time before the overall callback deadline.
      if (context.deadline - Date.now() < 5500) throw fault('AUTH_PROVIDER');
      const saved = await dbCall('saveCredential', { attemptId: attempt.id, configurationId: config.configurationId,
        encryptedCredential, pageId: validated.page.id, pageName: validated.page.name, expiresAt: validated.expiresAt,
        validatedAt: validated.validatedAt, credentialVersion: crypto.randomUUID() }, context);
      if (saved !== true) throw fault('AUTH_CONFLICT');
      return { ok: true };
    } catch (error) {
      const code = safeCode(error);
      try { await dbCall('recordError', { attemptId: attempt.id, code }); } catch { /* Preserve the original bounded error. */ }
      throw fault(code);
    }
  }

  function baseStatus() {
    return { ok: true, provider: 'facebook', status: config.configured ? 'not_connected' : 'not_configured',
      connected: false, configured: config.configured, configuration: config.configuration,
      connection: { evidence: 'none', page: null, validated_at: null, expires_at: null },
      capabilities: { oauth: config.configured, publishing: false }, error_code: config.configured ? null : 'AUTH_CONFIG' };
  }

  async function getStatusInner(context) {
    const result = baseStatus();
    if (!config.configured) return result;
    try {
      const stored = await dbCall('readStatus', undefined, context);
      result.error_code = ERROR_CODES.has(stored?.last_error) ? stored.last_error : null;
      const row = stored?.credential;
      if (!row) return result;
      if (row.configuration_id !== config.configurationId || !UUID.test(row.credential_version || '') || row.page_id !== config.pageId)
        throw fault('AUTH_TOKEN');
      const credential = unsealCredential(row.encrypted_credential, config);
      if (!tokenLike(credential?.pageToken) || credential.pageId !== config.pageId ||
          !Array.isArray(credential.scopes) || !REQUIRED_PERMISSIONS.every(scope => credential.scopes.includes(scope)) ||
          !Array.isArray(credential.tasks) || !credential.tasks.includes('CREATE_CONTENT')) throw fault('AUTH_TOKEN');
      const at = currentTime();
      for (const expiry of [credential.expiresAt, row.expires_at]) {
        if (expiry !== null && (!Number.isFinite(timestamp(expiry)) || timestamp(expiry) <= at + 30000)) throw fault('AUTH_TOKEN');
      }
      let verifiedAt = timestamp(row.validated_at);
      let metadata = { page: { id: row.page_id, name: row.page_name }, validatedAt: row.validated_at,
        expiresAt: row.expires_at === null ? null : iso(timestamp(row.expires_at)) };
      if (!Number.isFinite(verifiedAt) || verifiedAt > at) throw fault('AUTH_TOKEN');
      if (at - verifiedAt >= FRESH_MS) {
        if (!inFlight || inFlight.version !== row.credential_version) {
          const entry = { version: row.credential_version };
          entry.promise = (async () => {
            const checked = await validatePage(credential.pageToken, context);
            const saved = await dbCall('markValidated', { credentialVersion: row.credential_version,
              configurationId: config.configurationId, expiresAt: checked.expiresAt, validatedAt: checked.validatedAt,
              pageName: checked.page.name }, context);
            if (saved !== true) throw fault('AUTH_CONFLICT');
            return checked;
          })().finally(() => { if (inFlight === entry) inFlight = null; });
          inFlight = entry;
        }
        metadata = await inFlight.promise;
        verifiedAt = timestamp(metadata.validatedAt);
      }
      if (typeof metadata.page.name !== 'string' || !metadata.page.name.trim() || metadata.page.name.length > 200) throw fault('AUTH_TOKEN');
      result.connected = true; result.status = 'connected';
      result.connection = { evidence: 'meta_validated', page: metadata.page,
        validated_at: iso(verifiedAt), expires_at: metadata.expiresAt };
      return result;
    } catch (error) { result.error_code = safeCode(error); return result; }
  }

  const completeAuthorization = input => bounded(context => completeAuthorizationInner(input, context), 30000, timeoutMs.callback);
  const getStatus = async () => {
    try { return await bounded(getStatusInner, 12000, timeoutMs.status); }
    catch (error) { return { ...baseStatus(), error_code: safeCode(error) }; }
  };
  return { beginAuthorization, launchAuthorization, completeAuthorization, getStatus };
}

module.exports = { CALLBACK_URL, LAUNCH_URL, SYSTEM_URL, REQUIRED_ENV, REQUIRED_PERMISSIONS, ERROR_CODES,
  readFacebookConfig, sealCredential, unsealCredential, createFacebookService, safeCode, fault };
