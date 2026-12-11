'use strict';

const express = require('express');
const { createV3AdminSessionManager } = require('./v3-admin-session');
const { createFacebookStore } = require('./facebook-store');
const { createFacebookService, REQUIRED_ENV, ERROR_CODES, SYSTEM_URL, safeCode, fault } = require('./facebook-auth');

const COOKIE_NAME = '__Secure-v3_facebook_oauth';
const COOKIE_PATH = '/api/facebook/oauth/callback';
const NONCE = /^[A-Za-z0-9_-]{43}$/;

function createFacebookRouters({ adminAuth, db, env = process.env, service, sessions } = {}) {
  if (typeof adminAuth?.authorizeSession !== 'function' || typeof adminAuth?.controlPlaneCors !== 'function') {
    throw new TypeError('V3 Admin authentication is required.');
  }
  const adminRouter = express.Router({ caseSensitive: true, strict: true });
  const oauthRouter = express.Router({ caseSensitive: true, strict: true });
  let activeService = service, manager = sessions;
  const getService = () => {
    if (!activeService) activeService = createFacebookService({ store: createFacebookStore({ db }), env });
    return activeService;
  };
  const securityHeaders = res => res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" });
  const fail = (res, status, error) => res.status(status).json({ ok: false, error,
    ...(ERROR_CODES.has(error) ? { error_code: error } : {}) });
  const finish = (res, result) => {
    res.set('Set-Cookie', COOKIE_NAME + '=; Path=' + COOKIE_PATH + '; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
    return res.redirect(303, SYSTEM_URL + '#facebook=' + result);
  };
  const browserNonce = req => {
    const matches = String(req.headers.cookie || '').split(';').map(item => item.trim())
      .filter(item => item.startsWith(COOKIE_NAME + '='));
    if (matches.length !== 1) return null;
    const value = matches[0].slice(COOKIE_NAME.length + 1);
    return NONCE.test(value) ? value : null;
  };

  adminRouter.use(async (req, res) => {
    securityHeaders(res);
    const expected = req.path === '/status' ? 'GET' : req.path === '/oauth/start' ? 'POST' : null;
    if (!expected || req.url !== req.path) return fail(res, 404, 'not_found');
    try {
      if (req.method === 'OPTIONS') {
        if (req.headers['access-control-request-method'] !== expected) return fail(res, 403, 'request_rejected');
        return adminAuth.controlPlaneCors(req, res, () => fail(res, 403, 'request_rejected'));
      }
      if (req.method !== expected) {
        res.set('Allow', expected + ', OPTIONS'); return fail(res, 405, 'method_not_allowed');
      }
      const authorized = await adminAuth.authorizeSession(req, res, { readOnly: true });
      if (authorized !== true) {
        if (!res.headersSent) return fail(res, 401, 'admin_required');
        return;
      }
      if (req.destroyed && !req.complete || res.destroyed || res.writableEnded) return;
      if (req.path === '/status') return res.json(await getService().getStatus());
      // This endpoint accepts no caller-selected target, redirect, scopes or body.
      if (req.headers['transfer-encoding'] !== undefined ||
          req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')
        return fail(res, 400, 'invalid_request');
      if (!manager) manager = createV3AdminSessionManager({ db });
      const header = req.headers.authorization;
      const result = await manager.validateSession(typeof header === 'string' ? header.slice(7) : '', { readOnly: true });
      if (result?.ok !== true) return fail(res, result?.error === 'invalid_session' ? 401 : 503, 'AUTH_SESSION');
      return res.json(await getService().beginAuthorization({ sessionId: result.sessionId }));
    } catch (error) {
      if (!res.headersSent && !res.destroyed) return fail(res, 503, safeCode(error));
    }
  });

  // Public OAuth transport owns all of its failures before application CORS,
  // body parsers, legacy Admin handling, or URL/error logging. No dynamic return URL.
  oauthRouter.use(async (req, res) => {
    securityHeaders(res);
    if (!['/authorize', '/callback'].includes(req.path)) return fail(res, 404, 'not_found');
    if (req.method !== 'GET') { res.set('Allow', 'GET'); return fail(res, 405, 'method_not_allowed'); }
    try {
      if (req.originalUrl.length > 8192) throw fault('AUTH_STATE');
      const query = new URLSearchParams(req.url.slice(req.path.length).replace(/^\?/, ''));
      const names = [...query.keys()];
      if (names.some(name => query.getAll(name).length !== 1)) throw fault('AUTH_STATE');
      if (req.path === '/authorize') {
        if (names.length !== 1 || names[0] !== 'request') throw fault('AUTH_STATE');
        const launched = await getService().launchAuthorization({ request: query.get('request') });
        res.set('Set-Cookie', COOKIE_NAME + '=' + launched.nonce + '; Path=' + COOKIE_PATH +
          '; Max-Age=300; HttpOnly; Secure; SameSite=Lax');
        return res.redirect(303, launched.authorization_url);
      }
      if (names.some(name => !['state', 'code', 'error', 'error_reason', 'error_description'].includes(name))) throw fault('AUTH_STATE');
      await getService().completeAuthorization({ state: query.get('state'), nonce: browserNonce(req), code: query.get('code'),
        ...(query.has('error') ? { error: query.get('error') } : {}) });
      return finish(res, 'connected');
    } catch (error) { return finish(res, safeCode(error)); }
  });

  return { adminRouter, oauthRouter };
}

module.exports = { REQUIRED_ENV, createFacebookRouters, COOKIE_NAME, COOKIE_PATH };
