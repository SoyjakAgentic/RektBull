/**
 * The signing service's only routes (SERVICE_ROLE=signer, src/signer/): the trade service asks it to sign a Hyperliquid
 * automatic-trading action, and the API sends it the terms a user just signed. Private: Cloud Run lets only those two
 * services' accounts call it (its invokers) and checks the ID token before a request gets here; this checks the token
 * names the right one too: signing only for SIGNER_CALLERS (the trade service), terms for those or SIGNER_TERMS_CALLERS
 * (the API, which is public-facing, so it can never ask for a signature). Never mounted in the public web service.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const policy = require('../signer/policy');

/**
 * The caller must be one of the accounts `allowed()` lists (Cloud Run has already verified the token's signature). With
 * SIGNER_CALLERS unset, production answers no one; development, anyone.
 */
const caller = allowed => (req, res, next) => {
  if (!env.signerCallers.length) {
    if (env.nodeEnv === 'production') return res.status(503).json({ error: 'SIGNER_CALLERS isn\'t set: the signing service answers no one' });
    return next();
  }
  const raw = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const claims = raw ? jwt.decode(raw) : null;
  if (!claims || !allowed().includes(String(claims.email || '').toLowerCase()) || claims.email_verified === false) return res.status(403).json({ error: 'not a service the signing service answers here' });
  return next();
};
const signers = () => env.signerCallers;
const termsSenders = () => [...env.signerCallers, ...env.signerTermsCallers];

const answer = fn => async (req, res) => {
  try {
    res.json(await fn(req.body || {}));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || null, checks: err.checks || [] });
  }
};

function router() {
  const r = express.Router();
  r.use(express.json({ limit: '64kb' }));
  r.post('/internal/signer/hl/sign', caller(signers), answer(b => policy.sign(b)));
  r.post('/internal/signer/hl/terms', caller(termsSenders), answer(b => policy.receiveTerms(b)));
  r.post('/internal/signer/hl/terms/current', caller(termsSenders), answer(async b => ({ terms: await policy.currentTerms(b.agent) })));
  return r;
}

/** The signing service's own small app: its routes and a health check, nothing else. */
function app() {
  const a = express();
  a.disable('x-powered-by');
  a.get('/healthz', (_q, res) => res.send('ok'));
  a.use(router());
  return a;
}

module.exports = { router, app, caller };
