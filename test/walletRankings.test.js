/**
 * Wallets ranked (src/services/walletRankings.js): the rules applied to
 * pump.fun's trade events as the stream reads them, what a copier would have
 * made, positions marked at the coin's last price, the hour and day sums
 * written to the database, and the boards over 24 hours, 7, 30 and 90 days
 * with their exclusions, order and badges.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });
const env = require('../src/config/env');
const wr = require('../src/services/walletRankings');

const SOL = 1_000_000_000n;
const T = 1795000000; // seconds
const A = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const DEV = '8sNW9oXSdyMZSHHRrRwnXGgS7WhW1gMTFSuUWhMkMvD5';
const mint = i => `Mint${String(i).padStart(40, '1')}`;
// A trade as pumpStream.decodeEvent gives it: sol_amount before fees; 1% to pump.fun and 0.3% to the creator.
const trade = (user, m, isBuy, solAmount, tokens, at = T + 100, creator = DEV) => ({
  type: 'trade', mint: m, user, is_buy: isBuy, sol_amount: BigInt(solAmount), token_amount: BigInt(tokens), timestamp: at,
  fee: BigInt(solAmount) / 100n, creator, creator_fee: BigInt(solAmount) * 3n / 1000n, quote_mint: 'So11111111111111111111111111111111111111112',
});
// A wallet's sums for a UTC day, added up from the hours the ranker holds.
const day = (s, wallet = A, at = T + 100) => {
  const want = new Date(at * 1000).toISOString().slice(0, 10);
  const rows = [...s.hours.values()].filter(h => h.wallet === wallet && h.hour.startsWith(want));
  if (!rows.length) return undefined;
  const d = {};
  for (const r of rows) for (const [k, v] of Object.entries(r)) if (typeof v === 'number') d[k] = k === 'best' ? Math.max(d[k] || 0, v) : (d[k] || 0) + v;
  return d;
};

test('realised profit: what a sale brought less what that part cost, fees included; only what RektBull saw bought', () => {
  wr.reset();
  // Bought 1 SOL (plus 1.3% fees) of 1,000,000 tokens; sold half for 0.8 SOL, then the rest for 0.9 SOL.
  wr.onEvent(trade(A, mint(1), true, SOL, 1_000_000));
  wr.onEvent(trade(A, mint(1), false, 8n * SOL / 10n, 500_000));
  let s = wr._state();
  assert.equal(s.positions.size, 1, 'half sold: still open');
  assert.equal(day(s).coins, 0);
  wr.onEvent(trade(A, mint(1), false, 9n * SOL / 10n, 500_000));
  s = wr._state();
  assert.equal(s.positions.size, 0, 'all sold: closed');
  const d = day(s);
  const cost = 1.013e9;
  const proceeds = 0.8e9 * 0.987 + 0.9e9 * 0.987;
  assert.equal(Math.round(d.cost), cost);
  assert.equal(Math.round(d.realised), Math.round(proceeds - cost), 'about +0.665 SOL');
  assert.deepEqual([d.coins, d.wins, d.losses, d.snipes], [1, 1, 0, 0]);
  assert.equal(Math.round(d.best), Math.round(proceeds - cost));

  // A sale of coins RektBull never saw bought; more sold than was seen bought (only the part seen counts).
  wr.reset();
  wr.onEvent(trade(A, mint(2), false, SOL, 1_000_000));
  assert.equal(wr._state().hours.size, 0, 'not counted');
  wr.onEvent(trade(A, mint(3), true, SOL, 1_000_000));
  wr.onEvent(trade(A, mint(3), false, 3n * SOL, 2_000_000)); // sells twice what it was seen buying
  const d2 = day(wr._state());
  assert.equal(Math.round(d2.realised), Math.round(1.5e9 * 0.987 - 1.013e9), 'half of the sale: the part seen bought');
  assert.equal(d2.losses, 0);
});

test('left out: a coin\'s creator, dust, snipes (counted apart), positions on a coin that left the curve, and old positions', () => {
  wr.reset();
  wr.onEvent(trade(DEV, mint(1), true, SOL, 1_000_000));
  wr.onEvent(trade(DEV, mint(1), false, 2n * SOL, 1_000_000));
  assert.equal(wr._state().hours.size, 0, 'the creator trading their own coin');

  wr.onEvent(trade(A, mint(2), true, SOL / 100n, 1_000_000)); // 0.01 SOL: under 0.05
  assert.equal(wr._state().positions.size, 0, 'a position starting under 0.05 SOL');

  // A buy 1 second after the coin's creation: a snipe; its profit isn't counted, the snipe is.
  wr.onEvent({ type: 'create', mint: mint(3), timestamp: T + 99 });
  wr.onEvent(trade(A, mint(3), true, SOL, 1_000_000, T + 100));
  wr.onEvent(trade(A, mint(3), false, 5n * SOL, 1_000_000, T + 160));
  const d = day(wr._state());
  assert.deepEqual([d.coins, d.snipes, Math.round(d.realised)], [0, 1, 0]);

  // The coin left the curve: its open positions follow it to PumpSwap (below); with no pool for it, they stay open.
  wr.onEvent(trade(A, mint(4), true, SOL, 1_000_000));
  wr.onEvent({ type: 'complete', mint: mint(4), timestamp: T + 200 });
  assert.equal(wr._state().positions.has(`${A}:${mint(4)}`), true);
  wr.reset();

  // A position untouched for over 7 days is closed at the coin's last price: here the price it was bought at, so its
  // loss is the fees.
  wr.onEvent(trade(A, mint(5), true, SOL, 1_000_000, T));
  wr.prune((T + 8 * 86400) * 1000);
  assert.equal(wr._state().positions.size, 0);
  const m = day(wr._state(), A, T + 8 * 86400);
  assert.deepEqual([m.coins, m.marked, m.losses], [1, 1, 1]);
  assert.equal(Math.round(m.realised), -13_000_000, 'marked at 1 SOL: the 1.3% fees lost');

  // Curves priced in something other than SOL are left out.
  wr.onEvent({ ...trade(A, mint(6), true, SOL, 1_000_000), quote_mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' });
  assert.equal(wr._state().positions.size, 0);
});

test('a coin that moves to PumpSwap: its positions followed there, its pool on the stream while they\'re open, capped', () => {
  wr.reset();
  const B = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
  const POOL = 'FLkA8e9yqSSu3pNswV8tQSqqD8Zz5FKtsTWw6Py8VSaQ';
  const swap = (user, isBuy, quote, base, pool = POOL, creator = DEV) => ({ type: 'swap', is_buy: isBuy, user, pool, base_amount: BigInt(base), quote_amount: BigInt(quote), coin_creator: creator, timestamp: T + 400 });
  wr.onEvent(trade(A, mint(7), true, SOL, 1_000_000)); // bought on the curve: 1.013 SOL with fees
  assert.deepEqual(wr.pools(), [], 'no pool before the coin moves');
  wr.onEvent({ type: 'complete', mint: mint(7), timestamp: T + 200 });
  wr.onEvent({ type: 'migrate', mint: mint(7), pool: POOL, timestamp: T + 205 });
  assert.deepEqual(wr.pools(), [POOL], 'its pool is followed while a position on it is open');
  // On PumpSwap: a new wallet's buy doesn't start a position; the open one adds, then sells all of it.
  wr.onEvent(swap(B, true, SOL, 500_000));
  assert.equal(wr._state().positions.has(`${B}:${mint(7)}`), false, 'PumpSwap never starts a position');
  wr.onEvent(swap(A, true, SOL / 2n, 250_000)); // 0.5 SOL, fees in
  wr.onEvent(swap(A, false, 3n * SOL, 1_250_000)); // 3 SOL to the user, after every fee
  const d = day(wr._state());
  assert.deepEqual([d.coins, d.wins], [1, 1]);
  assert.equal(Math.round(d.realised), Math.round(3e9 - 1.013e9 - 0.5e9), 'what it got, less the curve cost and the PumpSwap buy, fees in both');
  assert.deepEqual(wr.pools(), [], 'nothing open on the coin: its pool is no longer followed');
  // A trade in a pool RektBull doesn't know: nothing.
  wr.onEvent(swap(A, false, SOL, 1, 'Unkn0wnPoo1111111111111111111111111111111111'));
  // The coin's creator selling on PumpSwap: left out.
  wr.onEvent(trade(DEV, mint(8), true, SOL, 1_000_000, T + 100, A));
  wr.onEvent({ type: 'migrate', mint: mint(8), pool: 'Poo1Two1111111111111111111111111111111111111', timestamp: T + 205 });
  assert.equal(wr._state().positions.size, 1);
  // More pools than the stream takes: the most recently graduated kept, the rest's positions dropped.
  const max = wr.RULES.max_amm_pools;
  wr.RULES.max_amm_pools = 1;
  wr.onEvent(trade(A, mint(9), true, SOL, 1_000_000));
  wr.onEvent({ type: 'migrate', mint: mint(9), pool: 'Poo1Three111111111111111111111111111111111111', timestamp: T + 206 });
  assert.deepEqual(wr.pools(), ['Poo1Three111111111111111111111111111111111111']);
  assert.deepEqual(wr.poolSummary(), { watched: 1, known: 3, overflow: 1 });
  assert.equal(wr._state().positions.has(`${DEV}:${mint(8)}`), false, 'the older coin\'s position: dropped, it can\'t close where RektBull sees it');
  wr.RULES.max_amm_pools = max;
  assert.match(wr.describe().join(' '), /once the coin moves, on PumpSwap/);
});

test('the rules are stated with the ranking', () => {
  const rules = wr.describe().join(' ');
  assert.match(rules, /What a copier would have made: the same money, bought and sold 3 seconds after/);
  assert.match(rules, /at least 3 coins closed in the last 24 hours, 5 in 7 days, 10 in 30 days or 20 in 90 days/);
  assert.match(rules, /over 500 trades in a day \(bots\)/);
  assert.match(rules, /average hold under 60 seconds \(too fast to copy\)/);
  assert.match(rules, /counted as sold at the last price RektBull saw/);
  assert.match(rules, /"Consistent"/); assert.match(rules, /"One big win"/);
  assert.match(rules, /Not yet caught: wallets a coin's creator funded/);
  assert.match(rules, /Past profit says nothing sure/);
});

test('what a copier would have made: the same money, at the coin\'s price 3 seconds after each of the wallet\'s trades', () => {
  wr.reset();
  const B = 'Bbbb111111111111111111111111111111111111111';
  const C = 'Cccc111111111111111111111111111111111111111';
  // A buys at 1,000 lamports a token; B trades 2 seconds later at 1,200 (before the copier would); C 5 seconds later at
  // 1,400 (after). The copier pays the coin's price at A's trade + 3 s: B's 1,200.
  wr.onEvent(trade(A, mint(1), true, SOL, 1_000_000, T));
  wr.onEvent(trade(B, mint(1), true, 12n * SOL / 10n, 1_000_000, T + 2));
  let pos = wr._state().positions.get(`${A}:${mint(1)}`);
  assert.equal(pos.ct, 0, 'not worked out until the coin trades after the 3 seconds');
  wr.onEvent(trade(C, mint(1), true, 14n * SOL / 10n, 1_000_000, T + 5));
  pos = wr._state().positions.get(`${A}:${mint(1)}`);
  assert.equal(Math.round(pos.ct), Math.round(1_000_000 * 1000 / 1200), 'the same money at 1,200');
  // A sells everything at 1,500 (gets 1,500 × 0.987 a token); C sells at T + 202 (1,100), B at T + 210 (1,300): the
  // copier sells at the price at T + 203, C's sale's.
  wr.onEvent(trade(A, mint(1), false, 15n * SOL / 10n, 1_000_000, T + 200));
  assert.equal(wr._state().settling.size, 1, 'closed; the copier\'s sale waits on a price');
  wr.onEvent(trade(C, mint(1), false, 11n * SOL / 10n, 1_000_000, T + 202));
  wr.onEvent(trade(B, mint(1), false, 13n * SOL / 10n, 1_000_000, T + 210));
  assert.deepEqual([...wr._state().settling.keys()].filter(k => k.startsWith(A)), [], 'A\'s copier settled (B\'s own sale still waits)');
  const d = day(wr._state(), A, T);
  const copierTokens = 1_000_000 * 1000 / 1200;
  const copierProceeds = copierTokens * (1.5e9 * 0.987 / 1_000_000) * 1100 / 1500;
  assert.equal(Math.round(d.realised), Math.round(1.5e9 * 0.987 - 1.013e9), 'the wallet made about +0.47 SOL');
  assert.equal(Math.round(d.copy_realised), Math.round(copierProceeds - 1.013e9), 'a copier lost: bought dearer, sold cheaper');
  assert.equal(d.copy_coins, 1); assert.equal(d.copy_cost, 1.013e9);
  assert.equal(d.hold_s, 200); assert.equal(d.timed, 1);

  // Nobody else trades the coin: the copier gets the wallet's own prices, once its sale has waited 2 minutes.
  wr.reset();
  wr.onEvent(trade(A, mint(2), true, SOL, 1_000_000, T));
  wr.onEvent(trade(A, mint(2), false, 2n * SOL, 1_000_000, T + 300));
  wr.prune((T + 300 + 60) * 1000);
  assert.equal(wr._state().settling.size, 1, 'still waiting');
  wr.prune((T + 300 + 121) * 1000);
  const d2 = day(wr._state(), A, T);
  assert.equal(Math.round(d2.copy_realised), Math.round(d2.realised));

  // The wallet buys the coin again while the copier of its last position still waits: each is worked out on its own.
  wr.reset();
  wr.onEvent(trade(A, mint(3), true, SOL, 1_000_000, T));
  wr.onEvent(trade(A, mint(3), false, 2n * SOL, 1_000_000, T + 100));
  wr.onEvent(trade(A, mint(3), true, SOL, 500_000, T + 101));
  wr.onEvent(trade(B, mint(3), true, SOL, 500_000, T + 110));
  const s = wr._state();
  assert.equal(s.settling.size, 0, 'the closed one settled');
  const again = s.positions.get(`${A}:${mint(3)}`);
  assert.equal(again.q.length, 0); assert.equal(Math.round(again.ct), 500_000, 'the new one bought at its own price (2,000)');
  assert.equal(day(s, A, T).copy_coins, 1);

  // A position marked after 7 days: the copier's coins too, at the coin's last price.
  wr.reset();
  wr.onEvent(trade(A, mint(4), true, SOL, 1_000_000, T));
  wr.onEvent(trade(B, mint(4), false, SOL / 2n, 1_000_000, T + 10)); // a sale RektBull didn't see bought: only its price (500)
  wr.prune((T + 8 * 86400) * 1000);
  const m = day(wr._state(), A, T + 8 * 86400);
  assert.equal(Math.round(m.realised), Math.round(1_000_000 * 500 - 1.013e9));
  assert.equal(Math.round(m.copy_realised), Math.round(1_000_000 * 500 - 1.013e9), 'the copier bought at 1,000 too, and is marked at 500');
  assert.deepEqual([m.marked, m.copy_coins], [1, 1]);
});

test('the day sums are written each minute and the ranking applies the rules', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  require('../src/providers/prices').usdPrice = async () => 150;
  t.after(async () => { await db.getPool().end(); });
  let now = Math.floor(Date.now() / 1000);
  // The trades below run to now + 300 s; keep them inside one UTC day, or near midnight they split across two day rows.
  if (now % 86400 > 86400 - 600) now -= 600;
  const wallets = {
    good: 'Good1111111111111111111111111111111111111111', few: 'Few11111111111111111111111111111111111111111', bot: 'Bot11111111111111111111111111111111111111111',
    sniper: 'Snipe111111111111111111111111111111111111111', loser: 'Lose1111111111111111111111111111111111111111', fast: 'Fast1111111111111111111111111111111111111111',
    first: 'First111111111111111111111111111111111111111', lucky: 'Lucky111111111111111111111111111111111111111', crowd: 'Crowd111111111111111111111111111111111111111',
  };
  // Each closes coins, held 2 minutes: good 21 wins of +0.5 SOL; few 3 wins of +5 SOL; loser 6 losses; sniper 1 counted
  // win and 3 snipes; fast 6 big wins held 30 seconds; first 5 wins of +3 SOL, but the crowd buys a second after it (at
  // 3,000 a token), so a copier pays triple; lucky 4 small losses and one big win.
  const round = (user, i, buy, sell, at = now, held = 120) => { wr.onEvent(trade(user, mint(i), true, buy, 1_000_000, at)); wr.onEvent(trade(user, mint(i), false, sell, 1_000_000, at + held)); };
  wr.reset();
  for (let i = 0; i < 21; i++) round(wallets.good, 100 + i, SOL, 3n * SOL / 2n);
  for (let i = 0; i < 3; i++) round(wallets.few, 200 + i, SOL, 6n * SOL);
  for (let i = 0; i < 6; i++) round(wallets.loser, 300 + i, SOL, SOL / 2n);
  for (let i = 0; i < 6; i++) round(wallets.bot, 400 + i, SOL, 4n * SOL);
  for (let i = 0; i < 600; i++) wr.onEvent(trade(wallets.bot, mint(999), true, 1, 1, now)); // 600 more trades today: a bot
  round(wallets.sniper, 500, SOL, 10n * SOL);
  for (let i = 0; i < 3; i++) { wr.onEvent({ type: 'create', mint: mint(510 + i), timestamp: now }); round(wallets.sniper, 510 + i, SOL, 20n * SOL); }
  for (let i = 0; i < 6; i++) round(wallets.fast, 600 + i, SOL, 9n * SOL, now, 30);
  for (let i = 0; i < 5; i++) {
    wr.onEvent(trade(wallets.first, mint(700 + i), true, SOL, 1_000_000, now));
    wr.onEvent(trade(wallets.crowd, mint(700 + i), true, 3n * SOL, 1_000_000, now + 1));
    wr.onEvent(trade(wallets.first, mint(700 + i), false, 4n * SOL, 1_000_000, now + 120));
  }
  for (let i = 0; i < 4; i++) round(wallets.lucky, 800 + i, SOL, 9n * SOL / 10n);
  round(wallets.lucky, 804, SOL, 5n * SOL);
  // Flushed 5 minutes on: the copiers' sales have settled at the coins' last prices.
  assert.equal(await wr.flush((now + 300) * 1000), 8, "the crowd closed nothing");
  // A second minute: the good wallet's sums add up.
  wr.onEvent(trade(wallets.good, mint(110), true, SOL, 1_000_000, now));
  wr.onEvent(trade(wallets.good, mint(110), false, 2n * SOL, 1_000_000, now + 120));
  await wr.flush((now + 300) * 1000);
  const { rows: [g] } = await db.query(`SELECT sum(coins)::int AS coins, sum(wins)::int AS wins, bool_or(bot) AS bot, sum(timed)::int AS timed, sum(hold_s)::int AS hold_s, sum(copy_coins)::int AS copy_coins FROM wallet_pnl_daily WHERE wallet = $1`, [wallets.good]);
  assert.deepEqual(g, { coins: 22, wins: 22, bot: false, timed: 22, hold_s: 22 * 120, copy_coins: 22 });
  const { rows: [gh] } = await db.query(`SELECT sum(coins)::int AS coins, sum(realised)::bigint AS realised FROM wallet_pnl_hourly WHERE wallet = $1`, [wallets.good]);
  const { rows: [gd] } = await db.query(`SELECT sum(realised)::bigint AS realised FROM wallet_pnl_daily WHERE wallet = $1`, [wallets.good]);
  assert.equal(gh.coins, 22); assert.equal(gh.realised, gd.realised, 'the hours add up to the days');
  const { rows: [b] } = await db.query(`SELECT bot, trades FROM wallet_pnl_daily WHERE wallet = $1`, [wallets.bot]);
  assert.equal(b.bot, true);

  // 7 days, by what a copier made: few has 3 coins, the loser lost, the bot, the sniper and the too-fast wallet are left
  // out; first made the most itself, but a copier paid triple behind the crowd.
  const top = await wr.top('7d');
  assert.equal(top.sort, 'copy');
  assert.deepEqual(top.wallets.map(w => w.wallet), [wallets.good, wallets.lucky, wallets.first]);
  const w = top.wallets[0];
  assert.equal(w.rank, 1);
  assert.equal(w.coins, 22);
  assert.equal(w.win_rate_pct, 100);
  assert.ok(w.realised_sol > 10 && w.realised_sol < 12, `${w.realised_sol}`);
  assert.equal(w.copy_native, w.realised_native, 'nobody else traded its coins: a copier got its prices');
  assert.equal(w.realised_usd, Math.round(w.realised_sol * 150));
  assert.equal(w.avg_hold_s, 120); assert.equal(w.no_losses, true); assert.equal(w.profit_factor, null);
  assert.deepEqual(w.badges, ['consistent'], 'on the 7-, 30- and 90-day boards (21 coins and more)');
  const f = top.wallets.find(x => x.wallet === wallets.first);
  assert.ok(f.realised_native > 14, `${f.realised_native}`); assert.ok(f.copy_native < f.realised_native / 3, `${f.copy_native}`);
  assert.deepEqual(f.badges, [], 'not on the 30- and 90-day boards (5 coins)');
  const l = top.wallets.find(x => x.wallet === wallets.lucky);
  assert.deepEqual(l.badges, ['one_big_win']); assert.ok(l.profit_factor > 5, `${l.profit_factor}`);
  assert.match(top.source, /pump\.fun's bonding curves/);
  assert.equal(top.rules.length, wr.describe().length);
  // By the wallet's own profit: first leads.
  assert.deepEqual((await wr.top('7d', 'solana', 'profit')).wallets.map(x => x.wallet), [wallets.first, wallets.good, wallets.lucky]);
  // 24 hours needs 3 coins: few is on it; 30 and 90 days need 10 and 20: only good.
  assert.deepEqual((await wr.top('24h', 'solana', 'profit')).wallets.map(x => x.wallet), [wallets.few, wallets.first, wallets.good, wallets.lucky], 'few: 3 × 4.9 SOL');
  assert.deepEqual((await wr.top('30d')).wallets.map(x => x.wallet), [wallets.good]);
  assert.deepEqual((await wr.top('90d')).wallets.map(x => x.wallet), [wallets.good]);
  // An unknown window or order: the defaults.
  const fallback = await wr.top('1y', 'solana', 'luck');
  assert.deepEqual([fallback.window, fallback.sort], ['7d', 'copy']);

  // Days over 100 days old, and hours over 2 days old: deleted by the retention job.
  await db.query(`INSERT INTO wallet_pnl_daily (chain, wallet, day, realised, coins) VALUES ('solana', 'Old', current_date - 101, 1, 1), ('solana', 'Kept', current_date - 90, 1, 1)`);
  await db.query(`INSERT INTO wallet_pnl_hourly (chain, wallet, hour, realised, coins) VALUES ('solana', 'Old', now() - interval '3 days', 1, 1), ('solana', 'Kept', now() - interval '30 hours', 1, 1)`);
  await require('../src/privacy/retention').purge();
  assert.deepEqual((await db.query(`SELECT wallet FROM wallet_pnl_daily WHERE wallet IN ('Old', 'Kept')`)).rows.map(r => r.wallet), ['Kept']);
  assert.deepEqual((await db.query(`SELECT wallet FROM wallet_pnl_hourly WHERE wallet IN ('Old', 'Kept')`)).rows.map(r => r.wallet), ['Kept']);
  assert.equal(env.databaseUrl, DB);
});
