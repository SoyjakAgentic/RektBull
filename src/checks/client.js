/**
 * How the trade service asks the checks service (SERVICE_ROLE=checks) to check and sign a DEX budget trade. The checks
 * service is a private Cloud Run service that only the trade service's account may call (Cloud Run checks the ID
 * token; the service checks it names CHECKS_CALLER too). In local development and tests, where one process runs every
 * role and no CHECKS_SERVICE_URL is set, the call is made in the same process.
 *
 * The trade service never holds the checker's key: in production it has no permission to sign with it.
 */
const axios = require('axios');
const env = require('../config/env');

const METADATA = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
let token = { value: null, until: 0, audience: null };

/** A Google ID token for the checks service's URL, from the metadata server (kept 50 minutes; they last an hour). */
async function idToken(audience) {
  if (token.value && token.audience === audience && Date.now() < token.until) return token.value;
  const r = await axios.get(METADATA, { params: { audience }, headers: { 'Metadata-Flavor': 'Google' }, timeout: 5000 });
  token = { value: String(r.data), until: Date.now() + 50 * 60_000, audience };
  return token.value;
}

class ChecksUnavailable extends Error {}

async function call(path, body, local, { timeout = 30_000 } = {}) {
  if (!env.checksServiceUrl) {
    if (env.serviceRole !== 'all') throw new ChecksUnavailable('the checks service isn\'t set up (CHECKS_SERVICE_URL)');
    return local(body).catch(err => { if (err.status === 422) err.refused = true; throw err; });
  }
  try {
    const r = await axios.post(`${env.checksServiceUrl}${path}`, body, { headers: { authorization: `Bearer ${await idToken(env.checksServiceUrl)}` }, timeout });
    return r.data;
  } catch (err) {
    const msg = err.response?.data?.error;
    // The checks service refused this trade (422): its reason, and the checks it ran, as a refusal.
    if (err.response?.status === 422 && msg) throw Object.assign(new Error(msg), { refused: true, checks: err.response.data.checks || [] });
    throw new ChecksUnavailable(`the checks service didn't answer: ${msg || err.message}`);
  }
}

const solana = req => call('/internal/checks/solana', req, b => require('./service').checkSolana(b));
const evm = req => call('/internal/checks/evm', req, b => require('./service').checkEvm(b));

// Coins to check ahead of time (checks/ahead.js). In one process running every role there's nothing to tell: the
// trade service's own checks warmed the same caches.
const ahead = body => call('/internal/checks/ahead', body, async () => ({ queued: 0 }), { timeout: 5000 });

module.exports = { solana, evm, ahead, ChecksUnavailable, _reset: () => { token = { value: null, until: 0, audience: null }; } };
