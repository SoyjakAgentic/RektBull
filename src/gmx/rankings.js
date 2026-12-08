/**
 * RektBull's board of GMX traders (docs/WALLET_TRACKER.md, "GMX traders"): GMX v2 accounts on Arbitrum ranked by
 * their profit after GMX's fees over 24 hours, 7, 30 or 90 days, by stated rules.
 *
 * The figures are GMX's own: each account's stats over the period from GMX's indexer (periodAccountStats, the query
 * GMX's leaderboard makes) and the positions open now, combined exactly as GMX's leaderboard combines them
 * (gmx-interface, src/context/SyntheticsStateContext/selectors/leaderboardSelectors.ts, read 7 December 2026):
 *
 *   profit = realised profit + open positions' profit now − their profit at the period's start
 *            − (fees paid + open positions' fees now − their fees at the start) − swap fees
 *            + price impact + swap impact + funding received
 *
 * and the return is that profit over the most capital the account had in at once in the period (maxCapital).
 *
 * GMX's indexer counts periods from 00:00 UTC and allows under 90 days, so a window starts at 00:00 UTC that many
 * days ago (the 90-day one 89 days ago): it covers the whole days since then and today so far.
 *
 * Who is ranked: accounts with at least RULES.min_capital_usd in at once, at least RULES.min_closed positions closed
 * in the window, and a profit. Read at most once per RULES.refresh_minutes (lib/cache); a board that can't be read is
 * said so, never guessed.
 */
const gmx = require('../providers/gmx');
const { cached } = require('../lib/cache');
const C = require('./constants');

const WINDOWS = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 }; // days
const RULES = {
  min_capital_usd: 1000,
  min_closed: { '24h': 2, '7d': 5, '30d': 10, '90d': 20 },
  top: 50,
  refresh_minutes: 15,
  max_pages: 20, // pages of 1,000 open positions read for the profit now (GMX had about 2,000 open on 7 December 2026)
};
const E30 = 10n ** 30n;
const usd = v => Math.round(C.toNumber(v, 30) * 100) / 100;

/** Where a window starts: 00:00 UTC, `days` days before today (89 for 90: GMX's indexer allows under 90 days). */
function fromFor(windowName, now = Math.floor(Date.now() / 1000)) {
  return now - (now % 86400) - Math.min(WINDOWS[windowName], 89) * 86400;
}

const STATS = `query Stats($capital: String, $from: Int) {
  periodAccountStats(limit: 100000, where: { maxCapital_gte: $capital, from: $from }) {
    id closedCount wins losses maxCapital volume realizedPnl realizedFees realizedSwapFees realizedPriceImpact realizedSwapImpact
    positiveFundingFeesUsd startUnrealizedPnl startUnrealizedFees
  }
}`;
const OPEN = `query Open($capital: BigInt, $limit: Int, $offset: Int) {
  positions(where: { isSnapshot_eq: false, maxCapital_gt: $capital }, limit: $limit, offset: $offset) { account unrealizedPnl unrealizedFees }
}`;

/** Every open position's profit and fees now, by account (lower case). The same floor GMX's leaderboard reads ($100). */
async function openNow() {
  const by = new Map();
  for (let page = 0; page < RULES.max_pages; page++) {
    const { positions } = await gmx.squid(OPEN, { capital: (100n * E30).toString(), limit: 1000, offset: page * 1000 });
    if (!Array.isArray(positions)) throw new gmx.GmxError('GMX\'s indexer answered the open positions in a form RektBull doesn\'t read');
    for (const p of positions) {
      const a = String(p.account || '').toLowerCase();
      const o = by.get(a) || { pnl: 0n, fees: 0n };
      o.pnl += BigInt(p.unrealizedPnl); o.fees += BigInt(p.unrealizedFees);
      by.set(a, o);
    }
    if (positions.length < 1000) return by;
  }
  throw new gmx.GmxError(`more than ${RULES.max_pages * 1000} positions are open on GMX: the profit now couldn't all be read`);
}

/** One account's figures for a window, GMX's way (above). */
function score(s, open) {
  const o = open || { pnl: 0n, fees: 0n };
  const b = k => BigInt(s[k] || 0);
  const pnl = b('realizedPnl') + o.pnl - b('startUnrealizedPnl');
  const fees = b('realizedFees') + o.fees - b('startUnrealizedFees');
  const profit = pnl - fees - b('realizedSwapFees') + b('realizedPriceImpact') + b('realizedSwapImpact') + b('positiveFundingFeesUsd');
  const capital = b('maxCapital');
  const closed = Number(s.closedCount) || 0;
  const wins = Number(s.wins) || 0;
  const losses = Number(s.losses) || 0;
  return {
    profit_usd: usd(profit), return_pct: capital > 0n ? Number((profit * 10000n) / capital) / 100 : null,
    open_profit_usd: usd(o.pnl - b('startUnrealizedPnl')), fees_usd: usd(fees),
    closed, wins, losses, win_rate_pct: wins + losses > 0 ? Math.round(wins / (wins + losses) * 100) : null, no_losses: losses === 0 && wins > 0,
    max_capital_usd: usd(capital), volume_usd: usd(b('volume')),
  };
}

/** Why a scored account isn't on a window's board, or null. */
function leftOut(t, windowName) {
  if (t.max_capital_usd < RULES.min_capital_usd) return `under $${RULES.min_capital_usd.toLocaleString('en-US')} in at once`;
  if (t.closed < RULES.min_closed[windowName]) return `fewer than ${RULES.min_closed[windowName]} positions closed`;
  if (!(t.profit_usd > 0)) return 'no profit';
  return null;
}

/** All four boards, read now: { computed_at, boards: { window: [rows] } }. */
async function read(now = Math.floor(Date.now() / 1000)) {
  const open = await openNow();
  const boards = {};
  for (const w of Object.keys(WINDOWS)) {
    const { periodAccountStats: rows } = await gmx.squid(STATS, { capital: (BigInt(RULES.min_capital_usd) * E30).toString(), from: fromFor(w, now) });
    if (!Array.isArray(rows)) throw new gmx.GmxError('GMX\'s indexer answered the traders\' stats in a form RektBull doesn\'t read');
    boards[w] = rows
      .filter(r => /^0x[0-9a-fA-F]{40}$/.test(String(r.id || '')))
      .map(r => ({ address: r.id.toLowerCase(), ...score(r, open.get(r.id.toLowerCase())) }))
      .filter(t => !leftOut(t, w))
      .sort((a, b) => b.profit_usd - a.profit_usd)
      .slice(0, RULES.top);
  }
  const on = ['7d', '30d', '90d'].map(w => new Set(boards[w].map(t => t.address)));
  for (const w of Object.keys(boards)) {
    boards[w] = boards[w].map((t, i) => ({ rank: i + 1, ...t, badges: on.every(set => set.has(t.address)) ? ['consistent'] : [] }));
  }
  return { computed_at: new Date(now * 1000).toISOString(), boards };
}

/** The rules in plain words, shown with the board. */
function describe() {
  const m = RULES.min_closed;
  return [
    'Profit as GMX\'s own leaderboard counts it: what the trader realised in the window, plus what their open positions are up or down now less what they were at the window\'s start, after GMX\'s fees, price impact and funding.',
    `A window starts at 00:00 UTC: yesterday for 24 hours, 7 or 30 days ago, and 89 days ago for 90 days (GMX's data allows under 90). Each includes today so far.`,
    `Ranked: a profit, at least $${RULES.min_capital_usd.toLocaleString('en-US')} in at once, and at least ${m['24h']} positions closed in 24 hours, ${m['7d']} in 7 days, ${m['30d']} in 30 days or ${m['90d']} in 90 days.`,
    'The return is the profit over the most the trader had in at once in the window.',
    'Marked "Consistent" when on the 7-, 30- and 90-day boards at once.',
    `Not worked out here: what a copier would have made. A copy opens after the trader, at the price then. Read again every ${RULES.refresh_minutes} minutes.`,
    'Past profit says nothing sure about the next trade, and some traders trade to be copied.',
  ];
}

/** A board: { window, computed_at, traders, rules, source }. Throws (GmxError) when GMX's indexer can't be read. */
async function board(windowName = '7d') {
  const w = WINDOWS[windowName] ? windowName : '7d';
  const all = await cached('gmx:trader-boards', RULES.refresh_minutes * 60, () => read());
  return {
    window: w, days: WINDOWS[w], computed_at: all.computed_at,
    traders: (all.boards[w] || []).map(t => ({ ...t, link: `https://app.gmx.io/#/traders/${t.address}?network=arbitrum&v=2` })),
    rules: describe(),
    source: `${gmx.SQUID_SOURCE}: periodAccountStats (each trader's results in the window) and positions (open now), combined as GMX's leaderboard does`,
  };
}

module.exports = { WINDOWS, RULES, fromFor, score, leftOut, read, board, describe };
