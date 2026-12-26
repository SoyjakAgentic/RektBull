/**
 * The daily free allowances, by product key. Signed in, a wallet gets the higher number;
 * without signing in, the counter is keyed by a hashed IP address.
 */
const env = require('../config/env');
const { takeAllowance } = require('./gate');

const FREE_LIMITS = {
  home_lookup: { account: 120, anonymous: 30 },
  claims_check: { account: 30, anonymous: 5 },
  claims_prepare: { account: 30, anonymous: 10 },
  portfolio: { account: 30, anonymous: 5 },
};

/** Takes one use of `key` for this request's account or IP. { ok, limit, signedIn } */
async function takeFree(req, key) {
  const limits = FREE_LIMITS[key];
  const signedIn = !!req.account;
  const [subject, limit] = signedIn ? [`account:${req.account.id}`, limits.account] : [require('../privacy/ipKey').ipSubject(req.ip), limits.anonymous];
  const ok = !env.databaseUrl || await takeAllowance(subject, key, limit);
  return { ok, limit, signedIn };
}

module.exports = { FREE_LIMITS, takeFree };
