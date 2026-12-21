/**
 * The checks service's only routes (SERVICE_ROLE=checks): the trade service asks it to check and sign a DEX budget
 * trade (src/checks/service.js). Private: Cloud Run lets only the trade service's account call it (its invoker), and
 * Cloud Run checks the ID token before a request gets here; this checks the token names that account (CHECKS_CALLER)
 * too. Never mounted in the public web service.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const service = require('../checks/service');

/** The caller must be the trade service's account (Cloud Run has already verified the token's signature). */
function caller(req, res, next) {
  if (!env.checksCaller) {
    if (env.nodeEnv === 'production') return res.status(503).json({ error: 'CHECKS_CALLER isn\'t set: the checks service answers no one' });
    return next();
  }
  const raw = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const claims = raw ? jwt.decode(raw) : null;
  if (!claims || String(claims.email || '').toLowerCase() !== env.checksCaller || claims.email_verified === false) return res.status(403).json({ error: 'not the trade service' });
  return next();
}

const answer = fn => async (req, res) => {
  try {
    res.json(await fn(req.body || {}));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, checks: err.checks || [] });
  }
};

function router() {
  const r = express.Router();
  r.use(express.json({ limit: '64kb' }));
  r.use(caller);
  r.post('/internal/checks/solana', answer(service.checkSolana));
  r.post('/internal/checks/evm', answer(service.checkEvm));
  // Coins the trade service expects copies of: checked here ahead of time, with this service's own reads (checks/ahead.js).
  r.post('/internal/checks/ahead', answer(async b => require('../checks/ahead').accept(b)));
  return r;
}

/** The checks service's own small app: its routes and a health check, nothing else. */
function app() {
  const a = express();
  a.disable('x-powered-by');
  a.get('/healthz', (_q, res) => res.send('ok'));
  a.use(router());
  return a;
}

module.exports = { router, app, caller };
