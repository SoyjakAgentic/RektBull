/**
 * The "All venues" board (the owner's wallet rankings plan, 3 December 2026; docs/WALLET_TRACKER.md, "All venues"):
 * the boards RektBull keeps for each venue, in one list in US dollars, by each wallet's own profit.
 *
 *   - pump.fun (Solana) and four.meme (BNB Chain): services/walletRankings.js, at SOL's and BNB's price now;
 *   - the busiest DEX pools on Base, BNB Chain and Solana (services/dexRankings.js), already in dollars;
 *   - Polymarket: polymarket/rankings.js, already in dollars (pUSD);
 *   - GMX (perps on Arbitrum): gmx/rankings.js, already in dollars, profit after GMX's fees as GMX's leaderboard counts it.
 *
 * By the wallet's own profit, because what a copier would have made is worked out only on the meme venues; it's shown
 * where there is one. Each venue's own rules decide who is on it, so a row is never better vetted than its venue's
 * board. A venue whose board can't be read, or whose coin has no price now, is left out, and the board says which.
 */
const env = require('../config/env');
const logger = require('../config/logger');

const TOP = 50;

/** One venue's board as rows in dollars. */
async function memeRows(windowName, chain) {
  const b = await require('./walletRankings').top(windowName, chain, 'profit');
  if (!b.unit_usd) throw new Error(`no price for ${b.unit} now`);
  const usd = native => (native === null || native === undefined ? null : Math.round(native * b.unit_usd));
  return {
    venue: b.venue, rows: b.wallets.map(w => ({
      venue: b.venue, chain: chain.replace(/^dex_/, ''), board: chain, address: w.wallet, venue_rank: w.rank,
      profit_usd: w.realised_usd, return_pct: w.return_pct,
      copy_usd: w.copy_usd, copy_return_pct: w.copy_return_pct,
      count: w.coins, count_of: 'coins', win_rate_pct: w.win_rate_pct, profit_factor: w.profit_factor, no_losses: w.no_losses,
      avg_hold_s: w.avg_hold_s, best_usd: usd(w.best_coin_native), best_share_pct: w.best_share_pct,
      last_active: w.last_active, badges: w.badges, link: w.explorer, action: 'follow',
    })),
  };
}

async function polymarketRows(windowName) {
  const b = await require('../polymarket/rankings').board(windowName);
  if (!b.computed_at) throw new Error(b.empty_reason || 'not worked out yet');
  return {
    venue: 'Polymarket', rows: b.traders.map(t => ({
      venue: 'Polymarket', chain: 'polygon', address: t.address, name: t.name, venue_rank: t.rank,
      profit_usd: t.profit_usd, return_pct: t.return_pct, copy_usd: null, copy_return_pct: null,
      count: t.markets, count_of: 'markets', win_rate_pct: t.win_rate_pct, profit_factor: t.profit_factor, no_losses: t.no_losses,
      avg_hold_s: null, best_usd: t.best_usd, best_share_pct: t.best_share_pct, open_loss_usd: t.open_loss_usd,
      last_active: null, badges: t.badges, link: t.profile_url, action: 'look',
    })),
  };
}

async function gmxRows(windowName) {
  const b = await require('../gmx/rankings').board(windowName);
  return {
    venue: 'GMX', rows: b.traders.map(t => ({
      venue: 'GMX', chain: 'arbitrum', address: t.address, name: null, venue_rank: t.rank,
      profit_usd: t.profit_usd, return_pct: t.return_pct, copy_usd: null, copy_return_pct: null,
      count: t.closed, count_of: 'positions', win_rate_pct: t.win_rate_pct, profit_factor: null, no_losses: t.no_losses,
      avg_hold_s: null, best_usd: null, best_share_pct: null, open_loss_usd: t.open_profit_usd < 0 ? t.open_profit_usd : 0,
      last_active: null, badges: t.badges, link: t.link, action: 'gmx',
    })),
  };
}

/** The board: { window, wallets: [...], venues: [{ venue, wallets } | { venue, left_out }], rules, source }. */
async function board(windowName = '7d') {
  const venues = [
    ['pump.fun', () => memeRows(windowName, 'solana')],
    ['four.meme', () => memeRows(windowName, 'bsc')],
    ...['dex_base', 'dex_bsc', 'dex_solana'].map(c => [require('./walletRankings').CHAINS[c].venue, () => memeRows(windowName, c)]),
    ...(env.polymarketEnabled ? [['Polymarket', () => polymarketRows(windowName)]] : []),
    ...(env.gmxEnabled ? [['GMX', () => gmxRows(windowName)]] : []),
  ];
  const read = await Promise.all(venues.map(async ([venue, fn]) => {
    try { return await fn(); } catch (err) {
      logger.warn('All venues: a board was left out', { venue, error: err.message });
      return { venue, left_out: err.message };
    }
  }));
  const wallets = read.flatMap(r => r.rows || []).filter(r => r.profit_usd !== null && r.profit_usd > 0)
    .sort((a, b) => b.profit_usd - a.profit_usd).slice(0, TOP).map((r, i) => ({ rank: i + 1, ...r }));
  return {
    window: windowName, wallets,
    venues: read.map(r => (r.rows ? { venue: r.venue, wallets: r.rows.length } : { venue: r.venue, left_out: r.left_out })),
    rules: [
      'Each venue\'s own board, by its own rules (shown on each one), in one list: who is on it is decided there.',
      'Ordered by the wallet\'s own profit in US dollars: on pump.fun and four.meme at SOL\'s and BNB\'s price now, in DEX pools at each trade\'s dollar value, on Polymarket in pUSD, on GMX after GMX\'s fees (as GMX\'s own leaderboard counts it).',
      'What a copier would have made is shown where RektBull works it out (pump.fun, four.meme and DEX pools), not on Polymarket or GMX.',
      'A wallet on two venues is listed once for each (pump.fun and Solana\'s DEX pools, say): each venue\'s board counts only its own trades.',
      'Past profit says nothing sure about the next trade, and some wallets trade to be copied.',
    ],
    source: 'RektBull\'s boards for pump.fun, four.meme, the busiest DEX pools, Polymarket and GMX (each names its own source); SOL\'s and BNB\'s prices from DefiLlama',
  };
}

module.exports = { board, TOP };
