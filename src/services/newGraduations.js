/**
 * New Graduations: an alert when a coin graduates from Virtuals' (Base), four.meme's (BNB Chain) or pump.fun's
 * (Solana) bonding curve and passes RektBull's checks, for the accounts that switched it on (off by default, one tap
 * on the Live card's "Just graduated" column or the agent's card).
 *
 * Graduating only means a curve sold out: it says nothing about whether a coin is safe or will hold its price, and
 * insiders and launch bundles often sell into the new pool. So a coin is told only if every check passed:
 *   - RektBull's token check (dueDiligence.quickCheck): no critical or high risk;
 *   - Launch Safety's bundle check (launches.forTrade): no launch bundle or insiders flagged;
 *   - on Solana, the mint itself (Solana RPC): no mint or freeze authority left.
 * A check that couldn't run fails the coin (the reason is kept), so nothing is told on a guess.
 *
 * Where graduations come from: the Launches page's live feed (liveLaunches.live), the launchpads' own events on Base
 * and BNB Chain and pump.fun's stream on Solana. Only coins seen within FRESH_MINUTES of graduating are checked and
 * told: an alert after that is too late to be news.
 *
 * Limits: at most MAX_CHECKS_PER_HOUR coins checked (the checks use free data plans), and at most MAX_PER_DAY alerts
 * to an account in any 24 hours. Never trades: an alert links the coin's page and a buy on the Trade desk for the
 * user's wallet to review and sign. Nothing here is a recommendation or financial advice.
 */
const db = require('../config/db');
const logger = require('../config/logger');
const agentStates = require('../admin/agentStates');

const AGENT = 'new_graduations';
const CHAINS = ['base', 'bsc', 'solana'];
const CHAIN_NAMES = { base: 'Base', bsc: 'BNB Chain', solana: 'Solana' };
const PADS = {
  virtuals: { name: 'Virtuals', dex: 'Uniswap' },
  fourmeme: { name: 'four.meme', dex: 'PancakeSwap' },
  pumpfun: { name: 'pump.fun', dex: 'PumpSwap' },
};
const FRESH_MINUTES = 30;
const MAX_CHECKS_PER_HOUR = 60;
const MAX_CHECKS_PER_PASS = 6;
const MAX_PER_DAY = 10;
const NOTE = 'Most new coins fall soon after they graduate. Nothing here is a recommendation or financial advice.';

const keyOf = (chain, token) => (chain === 'solana' ? token : String(token).toLowerCase());
const tokenLink = (chain, token) => (chain === 'solana' ? `/safety?chain=solana&token=${token}#check-card` : `/token?chain=${chain}&token=${token}`);
const buyLink = (chain, token) => `/trade?chain=${chain}&token=${token}&side=buy#trade-card`;
const short = t => `${t.slice(0, 6)}…${t.slice(-4)}`;

/**
 * One coin's checks: { passed, checks: [{ check, ok, detail, source }], reason }. Every read starts at once; they're
 * judged in order, and the first that fails (or couldn't run) is the reason.
 */
async function checkCoin(chain, token) {
  const checks = [];
  const fail = reason => ({ passed: false, checks, reason });
  const riskP = require('./dueDiligence').quickCheck({ chain, token }).catch(err => ({ incomplete: err.message }));
  const launchP = require('./launches').forTrade({ chain, token })
    .catch(err => ({ risk: 'unknown', detail: `the bundle check couldn't run: ${err.message}`, flags: [] }));
  const flagsP = chain === 'solana' ? require('./solanaLaunches').mintFlags([token]).catch(err => ({ [token]: { not_checked: err.message } })) : null;

  const risk = await riskP;
  if (risk.incomplete) {
    checks.push({ check: 'token_risk', ok: false, detail: `couldn't run: ${risk.incomplete}`, source: 'RektBull\'s token check' });
    return fail(`The token check couldn't run (${risk.incomplete}).`);
  }
  const bad = (risk.flags || []).filter(f => f.severity === 'critical' || f.severity === 'high');
  checks.push({ check: 'token_risk', ok: !bad.length, detail: bad.length ? bad.map(f => f.title).join('; ') : `verdict ${risk.verdict}, no critical or high risk`, source: 'RektBull\'s token check' });
  if (bad.length) return fail(`The token check found ${bad[0].severity === 'critical' ? 'a critical' : 'a high'} risk: ${bad[0].title}.`);

  const launch = await launchP;
  checks.push({ check: 'bundle', ok: launch.risk === 'ok', detail: launch.detail, source: 'Launch Safety (bundles and insiders)' });
  if (launch.risk !== 'ok') {
    return fail(launch.risk === 'unknown' ? `The bundle check couldn't run (${launch.detail}).` : `The bundle check found a risk: ${(launch.flags || [])[0]?.title || launch.detail}.`);
  }

  if (flagsP) {
    const flags = (await flagsP)[token];
    const mintBad = flags?.not_checked ? `couldn't be read (${flags.not_checked})` : (flags?.flags || []).filter(f => f.level !== 'ok').map(f => f.text).join('; ');
    checks.push({ check: 'mint', ok: !mintBad, detail: mintBad || 'no mint or freeze authority left', source: 'Solana RPC (the mint)' });
    if (mintBad) return fail(`Its mint ${mintBad.startsWith('couldn') ? mintBad : `has an authority: ${mintBad}`}.`);
  }
  return { passed: true, checks, reason: null };
}

/** The live feed's graduations, newly seen ones stored. Returns the chains that couldn't be read, and why. */
async function collect() {
  const notRead = [];
  const live = require('./liveLaunches');
  for (const chain of CHAINS) {
    let items;
    try { items = (await live.live({ chain })).columns.graduated.items || []; } catch (err) { notRead.push(`${chain}: ${err.message}`); continue; }
    const fresh = items.filter(i => i.token && i.at && Date.now() - Date.parse(i.at) < FRESH_MINUTES * 60000);
    if (!fresh.length) continue;
    await db.query(
      `INSERT INTO graduation_feed (chain, token, launchpad, symbol, graduated_at)
       SELECT $1, t, l, s, g FROM unnest($2::text[], $3::text[], $4::text[], $5::timestamptz[]) AS x(t, l, s, g)
       ON CONFLICT (chain, token) DO NOTHING`,
      [chain, fresh.map(i => keyOf(chain, i.token)), fresh.map(i => i.launchpad || null), fresh.map(i => i.symbol || null), fresh.map(i => new Date(i.at).toISOString())]);
  }
  return notRead;
}

/** Fresh coins not yet checked, within the hour's allowance. */
async function runChecks() {
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM graduation_feed WHERE checked_at > now() - interval '1 hour'`);
  const room = Math.min(MAX_CHECKS_PER_PASS, Math.max(0, module.exports.MAX_CHECKS_PER_HOUR - n));
  if (!room) return 0;
  const { rows } = await db.query(
    `SELECT chain, token FROM graduation_feed WHERE checked_at IS NULL AND graduated_at > now() - make_interval(mins => $1)
     ORDER BY graduated_at DESC LIMIT $2`, [FRESH_MINUTES, room]);
  await Promise.all(rows.map(async r => {
    let c;
    try { c = await module.exports.checkCoin(r.chain, r.token); } catch (err) { c = { passed: false, checks: [], reason: `The checks couldn't run (${err.message}).` }; }
    await db.query('UPDATE graduation_feed SET checked_at = now(), passed = $3, checks = $4, reason = $5 WHERE chain = $1 AND token = $2',
      [r.chain, r.token, c.passed, JSON.stringify(c.checks), c.reason]);
  }));
  return rows.length;
}

/** The alert for one coin that passed. */
function alertFor(coin, wallet) {
  const pad = PADS[coin.launchpad] || { name: coin.launchpad || 'its launchpad', dex: 'an exchange' };
  const name = coin.symbol || short(coin.token);
  return {
    kind: AGENT, severity: 'medium', wallet, dedupe: `newgrad:${coin.chain}:${coin.token}`,
    title: `${name} on ${CHAIN_NAMES[coin.chain]} graduated from ${pad.name} to ${pad.dex}, and passed RektBull's checks`,
    detail: {
      reasons: [
        ...(coin.checks || []).map(c => ({ text: c.detail, source: c.source })),
        { text: NOTE, source: 'RektBull' },
      ],
      token: { chain: coin.chain, token: coin.token }, link: tokenLink(coin.chain, coin.token), buy: buyLink(coin.chain, coin.token),
    },
  };
}

/** Coins that passed and haven't been told: each account on, within its day's limit. */
async function tell(accounts) {
  const { rows: coins } = await db.query(
    `SELECT * FROM graduation_feed WHERE passed AND told_at IS NULL AND graduated_at > now() - make_interval(mins => $1)
     ORDER BY graduated_at`, [FRESH_MINUTES]);
  if (!coins.length) return 0;
  const raise = require('./myAgents').raise;
  let raised = 0;
  for (const coin of coins) {
    const { rows: room } = await db.query(
      `SELECT a.id, a.wallet FROM accounts a WHERE a.id = ANY($1::bigint[])
         AND (SELECT count(*) FROM monitor_alerts m WHERE m.account_id = a.id AND m.kind = $2 AND m.created_at > now() - interval '1 day') < $3`,
      [accounts, AGENT, module.exports.MAX_PER_DAY]);
    for (const a of room) {
      try { raised += await raise(a.id, [alertFor(coin, a.wallet || '')]); } catch (err) { logger.warn('new graduations: an alert couldn\'t be raised', { error: err.message }); }
    }
    await db.query('UPDATE graduation_feed SET told_at = now() WHERE chain = $1 AND token = $2', [coin.chain, coin.token]);
  }
  return raised;
}

/** One pass: graduations collected, checked, and told to the accounts that switched it on. */
async function tick() {
  if (agentStates.isOff(AGENT)) return { skipped: 'off' };
  const { rows } = await db.query(`SELECT account_id::text AS id FROM agent_settings WHERE agent = $1 AND enabled`, [AGENT]);
  if (!rows.length) return { accounts: 0 }; // nobody to tell: nothing read or checked
  const notRead = await collect();
  const checked = await runChecks();
  const alerts = await tell(rows.map(r => r.id));
  return { accounts: rows.length, checked, alerts, ...(notRead.length ? { not_read: notRead } : {}) };
}

module.exports = { tick, collect, runChecks, tell, checkCoin, alertFor, MAX_CHECKS_PER_HOUR, MAX_PER_DAY, FRESH_MINUTES, CHAINS };
