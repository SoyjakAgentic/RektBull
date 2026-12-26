/**
 * The daily free allowances, by product key. Signed in, a wallet gets the higher number;
 * without signing in, the counter is keyed by a hashed IP address.
 */
const env = require('../config/env');
const db = require('../config/db');

const FREE_LIMITS = {
  home_lookup: { account: 120, anonymous: 30 },
  claims_check: { account: 30, anonymous: 5 },
  claims_prepare: { account: 30, anonymous: 10 },
  portfolio: { account: 30, anonymous: 5 },
};

const today = () => new Date().toISOString().slice(0, 10);

/** Takes one of today's `limit` uses of `key` for `subject` (an account, or a hashed IP). True if there was one left. */
async function takeAllowance(subject, key, limit) {
  const { rows } = await db.query(
    `INSERT INTO free_usage (subject, product, day, count) VALUES ($1, $2, $3, 1)
     ON CONFLICT (subject, product, day) DO UPDATE SET count = free_usage.count + 1
     WHERE free_usage.count < $4 RETURNING count`,
    [subject, key, today(), limit],
  );
  return rows.length === 1;
}

/** Takes one use of `key` for this request's account or IP. { ok, limit, signedIn } */
async function takeFree(req, key) {
  const limits = FREE_LIMITS[key];
  const signedIn = !!req.account;
  const [subject, limit] = signedIn ? [`account:${req.account.id}`, limits.account] : [require('../privacy/ipKey').ipSubject(req.ip), limits.anonymous];
  const ok = !env.databaseUrl || await takeAllowance(subject, key, limit);
  return { ok, limit, signedIn };
}

module.exports = { FREE_LIMITS, takeFree, takeAllowance };
