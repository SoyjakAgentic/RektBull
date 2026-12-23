/**
 * Who may call the signing service (routes/signer.js): it signs, and makes and shreds agent keys, only for the trade
 * service's account (SIGNER_CALLERS);
 * the API's account (SIGNER_TERMS_CALLERS) may only hand over terms a user just signed; anyone else, nothing; and in
 * production, with SIGNER_CALLERS unset, no one at all. (Cloud Run verifies the ID token's signature first.) The
 * identity is read only from the token Cloud Run checked: X-Serverless-Authorization when sent, and a request with both
 * headers (one of them unchecked) is refused.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.DATABASE_URL = '';
const env = require('../src/config/env');
const routes = require('../src/routes/signer');

const TRADE = 'rektbull-trade@p.iam.gserviceaccount.com';
const API = 'rektbull-api@p.iam.gserviceaccount.com';
const token = email => jwt.sign({ email, email_verified: true }, 'any'); // Cloud Run checked the real signature

async function serve(t) {
  const server = routes.app().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (path, who, extra = {}) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${token(who)}` } : {}), ...extra }, body: '{}' });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
}

test('the signing service signs only for the trade service; the API may only hand over terms', async t => {
  const saved = { callers: env.signerCallers, terms: env.signerTermsCallers, nodeEnv: env.nodeEnv };
  t.after(() => Object.assign(env, { signerCallers: saved.callers, signerTermsCallers: saved.terms, nodeEnv: saved.nodeEnv }));
  Object.assign(env, { signerCallers: [TRADE], signerTermsCallers: [API] });
  const call = await serve(t);
  const passed = r => r.status !== 403 && r.status !== 503; // past the caller check (then refused for its empty body)

  assert.ok(passed(await call('/internal/signer/hl/sign', TRADE)));
  assert.equal((await call('/internal/signer/hl/sign', API)).status, 403, 'the API never asks for a signature');
  assert.ok(passed(await call('/internal/signer/hl/terms', API)));
  assert.ok(passed(await call('/internal/signer/hl/terms', TRADE)));
  // Nobody reads the signing service's terms back (the API keeps the grant's own copy).
  assert.equal((await call('/internal/signer/hl/terms/current', API)).status, 404);
  // Making and shredding agent keys: the trade service only.
  for (const p of ['/internal/signer/hl/keys', '/internal/signer/hl/keys/shred']) {
    assert.ok(passed(await call(p, TRADE)));
    assert.equal((await call(p, API)).status, 403, 'the API never makes or shreds a key');
  }
  // GMX's (signer/gmx.js): the same callers. (Past the caller check a request may still be refused with 503, automatic
  // GMX trading being off here, so only the 403s tell.)
  for (const p of ['/internal/signer/gmx/sign', '/internal/signer/gmx/keys', '/internal/signer/gmx/keys/shred']) {
    assert.notEqual((await call(p, TRADE)).status, 403);
    assert.equal((await call(p, API)).status, 403, 'the API never asks for a GMX signature or key');
  }
  assert.ok(passed(await call('/internal/signer/gmx/terms', API)));
  for (const p of ['/internal/signer/hl/sign', '/internal/signer/hl/terms', '/internal/signer/hl/keys', '/internal/signer/hl/keys/shred',
    '/internal/signer/gmx/sign', '/internal/signer/gmx/terms', '/internal/signer/gmx/keys', '/internal/signer/gmx/keys/shred']) {
    assert.equal((await call(p, 'someone@else.iam.gserviceaccount.com')).status, 403);
    assert.equal((await call(p, null)).status, 403);
  }
  // The identity Cloud Run checked: X-Serverless-Authorization alone counts as much as Authorization alone; with both
  // (Cloud Run checks only X-Serverless-Authorization then), the request is refused, whichever names the trade service.
  assert.ok(passed(await call('/internal/signer/hl/sign', null, { 'x-serverless-authorization': `Bearer ${token(TRADE)}` })));
  assert.equal((await call('/internal/signer/hl/sign', null, { 'x-serverless-authorization': `Bearer ${token(API)}` })).status, 403);
  assert.equal((await call('/internal/signer/hl/sign', TRADE, { 'x-serverless-authorization': `Bearer ${token(API)}` })).status, 403);
  assert.equal((await call('/internal/signer/hl/sign', API, { 'x-serverless-authorization': `Bearer ${token(TRADE)}` })).status, 403);
  // A token whose signature Cloud Run stripped still names its account.
  assert.ok(passed(await call('/internal/signer/hl/sign', null, { authorization: `Bearer ${token(TRADE).split('.').slice(0, 2).join('.')}.` })));
  // Production with no callers set: nothing.
  Object.assign(env, { signerCallers: [], nodeEnv: 'production' });
  assert.equal((await call('/internal/signer/hl/sign', TRADE)).status, 503);
  assert.equal((await call('/internal/signer/hl/terms', API)).status, 503);
});
