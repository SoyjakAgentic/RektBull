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
  const [fees, accounts, claimFees, ai] = await Promise.all([
    q(`SELECT source, count(*)::int AS fees, COALESCE(sum(fee_usd), 0)::float AS usd
         FROM fee_credits WHERE created_at > now() - make_interval(days => $1) GROUP BY source ORDER BY usd DESC`),
    q(`SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at > now() - make_interval(days => $1))::int AS new FROM accounts`),
    q(`SELECT count(*)::int AS paid FROM claims WHERE fee_paid IS NOT NULL AND created_at > now() - make_interval(days => $1)`),
    claude.usageReport(d),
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
    ai: { total_usd: r2(Object.values(byDay).reduce((s, v) => s + v, 0)), by_day: Object.entries(byDay).sort().map(([day, usd]) => ({ day, usd: r2(usd) })), source: 'ai_usage (estimated at list prices)' },
  };
}

module.exports = { summary };
