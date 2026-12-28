/**
 * The admin panel's dashboard: trading fees, claim fees, accounts and AI spend
 * over the last N days, each figure from its own table (named in `source`).
 * Fees are those credited to a signed-in account for RektBull Points
 * (fee_credits, once per fee); a trade by a wallet with no account isn't in it, and neither are Aster's builder fees
 * nor GMX's UI fees and referral rewards, which Aster and GMX pay out themselves (`not_counted`, #257 review).
 */
const db = require('../config/db');
const claude = require('../ai/claude');
const { SOURCES } = require('../rewards/points');

async function summary(days = 30) {
  const d = Math.min(Math.max(Number(days) || 30, 1), 365);
  const q = (sql, params = []) => db.query(sql, [d, ...params]).then(r => r.rows);
  const [fees, accounts, claimFees, ai, clicks] = await Promise.all([
    q(`SELECT source, count(*)::int AS fees, COALESCE(sum(fee_usd), 0)::float AS usd
         FROM fee_credits WHERE created_at > now() - make_interval(days => $1) GROUP BY source ORDER BY usd DESC`),
    q(`SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at > now() - make_interval(days => $1))::int AS new FROM accounts`),
    q(`SELECT count(*)::int AS paid FROM claims WHERE fee_paid IS NOT NULL AND created_at > now() - make_interval(days => $1)`),
    claude.usageReport(d),
    // Its own report: one that fails leaves the rest of the dashboard as it is (#249 review).
    clickSpeed(d).catch(err => { require('../config/logger').warn('click speed report failed', { error: err.message }); return null; }),
  ]);
  const byDay = {};
  for (const r of ai) {
    const day = new Date(r.day).toISOString().slice(0, 10);
    byDay[day] = (byDay[day] || 0) + (r.estimated_usd || 0);
  }
  const r2 = n => Math.round(n * 100) / 100;
  return {
    days: d,
    fees: {
      total_usd: r2(fees.reduce((s, f) => s + f.usd, 0)),
      by_source: fees.map(f => ({ ...f, label: SOURCES[f.source] || f.source, usd: r2(f.usd) })),
      claim_fees_paid: claimFees[0].paid,
      source: 'fee_credits (trading fees credited to signed-in accounts), claims (fees paid in the claimed token; counted, not priced)',
      not_counted: 'Aster perps (Aster Code builder fees) and GMX perps (UI fees, referral rewards): Aster and GMX take and pay these out, and RektBull doesn\'t record them; read them from Aster\'s and GMX\'s own records. Nor fees on trades by a wallet with no RektBull account.',
    },
    accounts: { ...accounts[0], source: 'accounts' },
    click_speed: clicks,
    ai: { total_usd: r2(Object.values(byDay).reduce((s, v) => s + v, 0)), by_day: Object.entries(byDay).sort().map(([day, usd]) => ({ day, usd: r2(usd) })), source: 'ai_usage (estimated at list prices)' },
  };
}

/**
 * Click speed on the Trade desk (trade/proposals.js trade): one-click trades' times, by chain. From the click to the
 * wallet being asked, the server's checks, the checks as the page waited for them, the signing guard, and each check
 * on its own (the slowest is what a click waited for). Medians and the 95th percentile, in ms.
 */
async function clickSpeed(days = 30) {
  const d = Math.min(Math.max(Number(days) || 30, 1), 365);
  const pct = (path, p) => `round(percentile_cont(${p}) WITHIN GROUP (ORDER BY (${path})::numeric))::int`;
  const [byChain, bySteps] = await Promise.all([
    db.query(
      `SELECT chain, count(*)::int AS trades,
              count(*) FILTER (WHERE (plan->'timing'->>'previewed')::boolean)::int AS on_a_preview,
              ${pct("plan->'timing'->>'click_to_prompt_ms'", 0.5)} AS click_to_wallet_p50, ${pct("plan->'timing'->>'click_to_prompt_ms'", 0.95)} AS click_to_wallet_p95,
              ${pct("plan->'timing'->>'total_ms'", 0.5)} AS checks_p50, ${pct("plan->'timing'->>'total_ms'", 0.95)} AS checks_p95,
              ${pct("plan->'timing'->'page'->>'checks_ms'", 0.5)} AS page_checks_p50,
              ${pct("plan->'timing'->'page'->>'guard_ms'", 0.5)} AS guard_p50, ${pct("plan->'timing'->'page'->>'guard_ms'", 0.95)} AS guard_p95
         FROM trade_proposals
        WHERE plan->'timing' IS NOT NULL AND created_at > now() - make_interval(days => $1)
        GROUP BY chain ORDER BY trades DESC`, [d]),
    db.query(
      `SELECT chain, s.key AS step, count(*)::int AS n,
              round(percentile_cont(0.5) WITHIN GROUP (ORDER BY s.value::text::numeric))::int AS p50,
              round(percentile_cont(0.95) WITHIN GROUP (ORDER BY s.value::text::numeric))::int AS p95
         FROM trade_proposals, jsonb_each(plan->'timing'->'steps') s
        WHERE jsonb_typeof(plan->'timing'->'steps') = 'object' AND jsonb_typeof(s.value) = 'number'
          AND created_at > now() - make_interval(days => $1)
        GROUP BY chain, s.key ORDER BY chain, p50 DESC`, [d]),
  ]);
  return {
    days: d,
    chains: byChain.rows.map(r => ({ ...r, steps: bySteps.rows.filter(x => x.chain === r.chain).map(({ chain: _c, ...x }) => x) })),
    source: 'trade_proposals.plan.timing: the trade service\'s own clock for the checks, the page\'s for the rest (one-click trades only)',
  };
}

module.exports = { summary, clickSpeed };
