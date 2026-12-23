/**
 * The signing service's only routes (SERVICE_ROLE=signer, src/signer/): the trade service asks it to sign a Hyperliquid
 * automatic-trading action (or a GMX one, signer/gmx.js) and to make and shred the agent keys it keeps, and the API sends it the terms a user just
 * signed. Private: Cloud Run lets only those two services' accounts call it (its invokers) and checks the ID token
 * before a request gets here; this checks the token names the right one too: signing and keys only for SIGNER_CALLERS
 * (the trade service), terms for those or SIGNER_TERMS_CALLERS (the API, which is public-facing, so it can never ask for
 * a signature or a key). Never mounted in the public web service.
 */
const express = require('express');
const env = require('../config/env');
const policy = require('../signer/policy');
const keystore = require('../signer/keystore');
const gmx = require('../signer/gmx');

/** The claims of a JWT, read without checking its signature (Cloud Run has checked it), or null. */
function claimsOf(raw) {
  const part = String(raw || '').replace(/^Bearer\s+/i, '').split('.')[1];
  if (!part) return null;
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
}

/**
 * The caller must be one of the accounts `allowed()` lists, by the one token Cloud Run checked: X-Serverless-Authorization
 * when it's sent (Cloud Run then checks only that one and passes Authorization on unchecked), Authorization otherwise. A
 * request with both is refused, so no unchecked token is ever read. With SIGNER_CALLERS unset, production answers no one;
 * development, anyone.
 */
const caller = allowed => (req, res, next) => {
  if (!env.signerCallers.length) {
    if (env.nodeEnv === 'production') return res.status(503).json({ error: 'SIGNER_CALLERS isn\'t set: the signing service answers no one' });
    return next();
  }
  const serverless = req.get('x-serverless-authorization');
  const plain = req.get('authorization');
  if (serverless && plain) return res.status(403).json({ error: 'send one identity token, not two' });
  const claims = claimsOf(serverless || plain);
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
  // The trade service asks for a grant's agent key to be made (it gets the address) and shredded (signer/keystore.js).
  r.post('/internal/signer/hl/keys', caller(signers), answer(b => keystore.make({ ...b, venue: 'hyperliquid' })));
  r.post('/internal/signer/hl/keys/shred', caller(signers), answer(b => keystore.shred({ ...b, venue: 'hyperliquid' })));
  // GMX automatic trading (signer/gmx.js): the same, for a grant's GMX subaccount key.
  r.post('/internal/signer/gmx/sign', caller(signers), answer(b => gmx.sign(b)));
  r.post('/internal/signer/gmx/terms', caller(termsSenders), answer(b => gmx.receiveTerms(b)));
  r.post('/internal/signer/gmx/keys', caller(signers), answer(b => keystore.make({ ...b, venue: 'gmx' })));
  r.post('/internal/signer/gmx/keys/shred', caller(signers), answer(b => keystore.shred({ ...b, venue: 'gmx' })));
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
