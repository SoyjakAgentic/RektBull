/**
 * The All venues board (services/allVenues.js): each venue's board in one list in dollars, by the wallet's own profit,
 * what a copier made where it's worked out, and a venue that can't be read (or has no price now) left out and named.
 * The venues' boards are stand-ins.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.POLYMARKET_ENABLED = 'true';
const wr = require('../src/services/walletRankings');
const pmr = require('../src/polymarket/rankings');
const allVenues = require('../src/services/allVenues');

const meme = (wallet, realisedUsd, over = {}) => ({
  rank: 1, wallet, realised_native: realisedUsd / 100, realised_usd: realisedUsd, return_pct: 40, copy_usd: Math.round(realisedUsd / 2), copy_return_pct: 20, copy_coins: 6,
  coins: 6, wins: 4, losses: 2, win_rate_pct: 67, profit_factor: 3, no_losses: false, avg_hold_s: 300, marked: 0, best_coin_native: 2, best_share_pct: 30,
  last_active: '2026-12-02', badges: [], explorer: `https://x/${wallet}`, ...over,
});

test('every venue\'s board in one list in dollars, by own profit; a venue that can\'t be read is left out and named', async t => {
  const real = { top: wr.top, board: pmr.board };
  t.after(() => { wr.top = real.top; pmr.board = real.board; });
  const asked = [];
  wr.top = async (w, chain, sort) => {
    asked.push([w, chain, sort]);
    if (chain.startsWith('dex_')) return { venue: wr.CHAINS[chain].venue, unit: 'USD', unit_usd: 1, wallets: chain === 'dex_base' ? [meme('0xdex', 600, { realised_native: 600, best_coin_native: 90 })] : [] };
    if (chain === 'bsc') return { venue: 'four.meme', unit: 'BNB', unit_usd: null, wallets: [meme('0xbnb', 900)] }; // no BNB price now
    return { venue: 'pump.fun', unit: 'SOL', unit_usd: 100, wallets: [meme('Sol1', 500), meme('Sol2', 50, { rank: 2, copy_usd: null, copy_return_pct: null }), meme('Sol3', 0, { rank: 3 })] };
  };
  pmr.board = async w => ({
    window: w, computed_at: new Date().toISOString(),
    traders: [{ rank: 1, address: '0x' + '1'.repeat(40), name: 'Poly', profit_usd: 700, return_pct: 12, markets: 9, win_rate_pct: 70, profit_factor: 4, no_losses: false, best_usd: 300, best_share_pct: 43, open_loss_usd: -20, badges: ['consistent'], profile_url: 'https://polymarket.com/profile/0x1' }],
  });
  const b = await allVenues.board('30d');
  assert.deepEqual(asked.map(a => [a[1], a[2]]), [['solana', 'profit'], ['bsc', 'profit'], ['dex_base', 'profit'], ['dex_bsc', 'profit'], ['dex_solana', 'profit']], 'each board by the wallet\'s own profit');
  assert.deepEqual(b.wallets.map(w => [w.rank, w.venue, w.address]), [[1, 'Polymarket', '0x' + '1'.repeat(40)], [2, 'Base\'s busiest DEX pools', '0xdex'], [3, 'pump.fun', 'Sol1'], [4, 'pump.fun', 'Sol2']], 'by profit in dollars; no profit, no place');
  const [poly, dex, sol] = b.wallets;
  assert.equal(dex.best_usd, 90, 'already in dollars'); assert.equal(dex.board, 'dex_base'); assert.equal(dex.chain, 'base');
  assert.equal(poly.copy_usd, null); assert.equal(poly.action, 'look'); assert.equal(poly.count_of, 'markets'); assert.deepEqual(poly.badges, ['consistent']);
  assert.equal(sol.copy_usd, 250); assert.equal(sol.best_usd, 200, '2 SOL at $100'); assert.equal(sol.action, 'follow'); assert.equal(sol.chain, 'solana');
  assert.deepEqual(b.venues, [{ venue: 'pump.fun', wallets: 3 }, { venue: 'four.meme', left_out: 'no price for BNB now' }, { venue: 'Base\'s busiest DEX pools', wallets: 1 },
    { venue: 'BNB Chain\'s busiest DEX pools', wallets: 0 }, { venue: 'Solana\'s busiest DEX pools', wallets: 0 }, { venue: 'Polymarket', wallets: 1 }]);
  assert.match(b.rules.join(' '), /own profit in US dollars/);

  pmr.board = async () => ({ computed_at: null, traders: [], empty_reason: 'still being worked out' });
  const later = await allVenues.board('7d');
  assert.deepEqual(later.venues.at(-1), { venue: 'Polymarket', left_out: 'still being worked out' });
});
