/**
 * The checks service's only routes (SERVICE_ROLE=checks): the trade service asks it to check and sign a DEX budget
 * trade (src/checks/service.js). Private: Cloud Run lets only the trade service's account call it (its invoker), and
 * Cloud Run checks the ID token before a request gets here; this checks the token names that account (CHECKS_CALLER)
 * too. Never mounted in the public web service.
 */
const express = require('express');
const env = require('../config/env');
const service = require('../checks/service');
const usage = require('../providers/usage');
const { claimsOf } = require('../lib/idToken');

/**
 * The caller must be the trade service's account, by the one token Cloud Run checked: X-Serverless-Authorization when
 * it's sent (Cloud Run then checks only that one and passes Authorization on unchecked), Authorization otherwise. A
 * request with both is refused, so no unchecked token is ever read (the signing service's rule, src/routes/signer.js;
 * the checks audit, CK2-3).
 */
function caller(req, res, next) {
  if (!env.checksCaller) {
    if (env.nodeEnv === 'production') return res.status(503).json({ error: 'CHECKS_CALLER isn\'t set: the checks service answers no one' });
    return next();
  }
  const serverless = req.get('x-serverless-authorization');
  const plain = req.get('authorization');
  if (serverless && plain) return res.status(403).json({ error: 'send one identity token, not two' });
  const claims = claimsOf(serverless || plain);
  if (!claims || String(claims.email || '').toLowerCase() !== env.checksCaller || claims.email_verified === false) return res.status(403).json({ error: 'not the trade service' });
  return next();
}

// A sale protects money already in a position: its reads here (its price, 0x's quote) are protective, as the trade
// service's own exit pass is (usage.protective, #217/#225), so a day's ordinary reads never leave a sale unpriced. The
// mark is per process, so it is set here, where the reads run (CK2-9). Only on the routes that check a trade, where
// `side` is the trade's: a hint's background scans are never a sale's, whatever its body says (#238 review).
const answer = (fn, { trade = false } = {}) => async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await (trade && b.side === 'sell' ? usage.protective(() => fn(b)) : fn(b)));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, checks: err.checks || [] });
  }
};

function router() {
  const r = express.Router();
  r.use(express.json({ limit: '64kb' }));
  r.use(caller);
  r.post('/internal/checks/solana', answer(service.checkSolana, { trade: true }));
  r.post('/internal/checks/evm', answer(service.checkEvm, { trade: true }));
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
