/**
 * Wallet rankings in the busiest DEX pools (services/dexRankings.js): which pools qualify, how often each is read, the
 * read budget across chains, trades counted once (from when a pool is first read, never twice), missed trades noticed,
 * a dropped pool's open positions marked, and a worker's turn end to end: trades read, sums written in dollars, the
 * board and the route. GeckoTerminal is a stand-in. The database part needs TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', DATABASE_URL: DB || '' });

const gt = require('../src/providers/geckoterminal');
const dr = require('../src/services/dexRankings');
const wr = require('../src/services/walletRankings');

const WETH = '0x4200000000000000000000000000000000000006';
const coin = i => '0x' + String(i).padStart(2, '0').repeat(20);
const poolOf = i => '0x' + String(i + 50).padStart(2, '0').repeat(20);
const listed = (i, { symbol = `C${i}`, quote = 'WETH', volume = 2_000_000, trades = 10_000, dex = 'uniswap-v3-base' } = {}) => ({
  pool: poolOf(i), dex, token: { address: coin(i), symbol }, quote, volume_24h_usd: volume, buys_24h: trades / 2, sells_24h: trades / 2,
});
let id = 0;
const trade = (wallet, i, side, usd, at, { tokens = 1000, anomalous = false } = {}) => ({
  id: `t${id++}`, at, wallet, kind: side, anomalous, usd,
  from_token: side === 'buy' ? WETH : coin(i), to_token: side === 'buy' ? coin(i) : WETH,
  from_amount: side === 'buy' ? usd / 3000 : tokens, to_amount: side === 'buy' ? tokens : usd / 3000,
});

test('which pools qualify, and how often each must be read to miss nothing', () => {
  assert.equal(dr.unfit(listed(1)), null);
  assert.equal(dr.unfit(listed(1, { symbol: 'WETH', quote: 'USDC' })), 'a base asset, not a coin');
  assert.equal(dr.unfit(listed(1, { symbol: 'cbBTC' })), 'a base asset, not a coin');
  assert.equal(dr.unfit(listed(1, { quote: 'PEPE' })), 'not quoted in a base asset');
  assert.equal(dr.unfit(listed(1, { dex: 'pumpswap' })), 'PumpSwap (pump.fun\'s board)');
  assert.equal(dr.unfit(listed(1, { volume: 50_000 })), 'too little volume');
  assert.equal(dr.unfit(listed(1, { trades: 100 })), 'too few trades');
  assert.equal(dr.unfit(listed(1, { volume: 9e9, trades: 600 })), 'a few giant trades');
  assert.equal(dr.unfit(listed(1, { trades: 300_000, volume: 9e8 })), 'too busy to read whole');
  assert.equal(dr.intervalFor(10_000), 600, 'a quiet pool: every 10 minutes at most');
  assert.equal(dr.intervalFor(86_400), 150, 'one trade a second: 150 of 300 new at each read');
  assert.equal(dr.intervalFor(250_000), null, 'over once a minute: not read');
});

test('pools are chosen by volume, a chain at a time, within the reads a minute; kept pools keep what they\'ve seen', async t => {
  const real = gt.busiestPools;
  t.after(() => { gt.busiestPools = real; dr._reset(); });
  dr._reset();
  // Base: 3 pools needing a read every 150 s (0.4 a minute each), BNB Chain 1, Solana's list unreadable.
  const lists = {
    base: [listed(1, { trades: 86_400, volume: 9e6 }), listed(2, { trades: 86_400, volume: 8e6 }), listed(3, { trades: 86_400, volume: 7e6 }), listed(4, { symbol: 'USDC' })],
    bsc: [listed(5, { trades: 10_000, quote: 'WBNB', volume: 1e6 })],
  };
  gt.busiestPools = async (chain, page) => {
    if (chain === 'solana') throw new Error('HTTP 429');
    return page === 1 ? lists[chain] : [];
  };
  dr.DEFAULTS.calls_per_minute = 1;
  t.after(() => { dr.DEFAULTS.calls_per_minute = 6; });
  await dr.choose(1_000_000);
  const pools = [...dr._state().pools.values()];
  // 0.4 (base 1) + 0.1 (bsc 5) + 0.4 (base 2) = 0.9; base 3 would make 1.3.
  assert.deepEqual(pools.map(p => p.pool), [poolOf(1), poolOf(5), poolOf(2)]);
  assert.equal(dr._state().listErrors.solana, 'HTTP 429');
  pools[0].lastAt = 123;
  // Not again within the hour; after it, base 2 drops out (less volume than base 3 now) and base 1 keeps its state.
  assert.equal(await dr.choose(1_000_000 + 60_000), false);
  lists.base = [listed(1, { trades: 86_400, volume: 9e6 }), listed(3, { trades: 86_400, volume: 8e6 })];
  const dropped = [];
  const ranker = wr.forChain('dex_base');
  const drop = ranker.drop;
  ranker.drop = (mints, ms) => { dropped.push([...mints]); return drop(mints, ms); };
  t.after(() => { ranker.drop = drop; });
  await dr.choose(1_000_000 + 3_600_000);
  assert.deepEqual([...dr._state().pools.values()].map(p => p.pool), [poolOf(1), poolOf(5), poolOf(3)]);
  assert.equal(dr._state().pools.get(`base:${poolOf(1)}`).lastAt, 123);
  assert.deepEqual(dropped, [[coin(2)]], 'base 2\'s coin: its open positions marked');
});

test('a pool\'s trades are counted once, from when it was first read; missed trades are noticed', async t => {
  const real = gt.poolTrades;
  t.after(() => { gt.poolTrades = real; dr._reset(); wr.forChain('dex_base').reset(); });
  const ranker = wr.forChain('dex_base');
  ranker.reset();
  const W = '0xAbCd' + 'e'.repeat(36);
  const p = { chain: 'base', pool: poolOf(1), token: coin(1), every: 600, since: 1000, lastAt: 0, seen: new Set(), nextAt: 0, reads: 0, trades: 0, gaps: 0, errors: 0 };
  let answer = [];
  gt.poolTrades = async () => answer;
  answer = [trade(W, 1, 'buy', 50, 990), trade(W, 1, 'buy', 100, 1000), trade('0xbot', 1, 'buy', 80, 1000, { anomalous: true }), trade(W, 1, 'buy', 100, 1010)];
  assert.equal(await dr.read(p, 5_000_000), 2, 'the trade before the pool was first read, and the anomalous one, aren\'t counted');
  const pos = ranker._state().positions.get(`${W.toLowerCase()}:${coin(1)}`);
  assert.equal(pos.c, 200e9, '$200, in billionths of a dollar');
  assert.equal(p.nextAt, 5_000_000 + 600_000);
  // The same list again with one more in the same second: only that one is new.
  answer = [...answer, trade(W, 1, 'sell', 150, 1010, { tokens: 1000 })];
  assert.equal(await dr.read(p, 5_600_000), 1);
  assert.equal(pos.s, 1000);
  assert.equal(p.gaps, 0);
  // 300 trades, all after the last one seen: some were missed, so the pool is read more often.
  answer = Array.from({ length: 300 }, (_, i) => trade('0x' + 'b'.repeat(40), 1, 'buy', 30, 2000 + i));
  await dr.read(p, 6_200_000);
  assert.equal(p.gaps, 1); assert.equal(p.every, 420);
  // A read that fails is counted and tried again at the next turn.
  gt.poolTrades = async () => { throw new Error('HTTP 500'); };
  assert.equal(await dr.read(p, 7_000_000), 0);
  assert.equal(p.errors, 1); assert.equal(p.lastError, 'HTTP 500');
});

test('a worker\'s turn: the pools read, the sums written in dollars, the board and the route', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const real = { busiestPools: gt.busiestPools, poolTrades: gt.poolTrades };
  t.after(async () => { Object.assign(gt, real); dr._reset(); wr.forChain('dex_base').reset(); await db.getPool().end(); });
  dr._reset();
  wr.forChain('dex_base').reset();
  dr.DEFAULTS.calls_per_minute = 20;
  t.after(() => { dr.DEFAULTS.calls_per_minute = 6; });

  const now = Date.now();
  const T0 = Math.floor(now / 1000) - 2 * 3600; // two hours ago
  const W = '0x' + 'a1'.repeat(20);
  const lists = { base: [1, 2, 3, 4, 5].map(i => listed(i, { trades: 2000 })), bsc: [], solana: [] };
  gt.busiestPools = async (chain, page) => (page === 1 ? lists[chain] : []);
  // In each of 5 coins, W buys $100 and sells for $150 two minutes later.
  const trades = Object.fromEntries([1, 2, 3, 4, 5].map(i => [poolOf(i), [trade(W, i, 'buy', 100, T0 + 60 * i), trade(W, i, 'sell', 150, T0 + 60 * i + 120)]]));
  gt.poolTrades = async (chain, pool) => trades[pool] || [];

  // The first reads are a second apart: one pool at this turn, the other four at the next.
  assert.deepEqual(await dr.tick(T0 * 1000), { read: 1, counted: 2 });
  assert.deepEqual(await dr.tick(T0 * 1000 + 5000), { read: 4, counted: 8 });
  assert.equal(dr.health().state, 'up');
  assert.equal(dr.health().chains.base.pools, 5);
  const { rows } = await db.query(`SELECT sum(realised)::bigint AS realised, sum(coins)::int AS coins FROM wallet_pnl_hourly WHERE chain = 'dex_base' AND wallet = $1`, [W]);
  assert.equal(Number(rows[0].realised), 250e9, '$250 made'); assert.equal(rows[0].coins, 5);
  const b = await wr.top('7d', 'dex_base', 'profit');
  assert.equal(b.unit, 'USD'); assert.equal(b.unit_usd, 1); assert.equal(b.stream, true);
  assert.equal(b.wallets[0].wallet, W); assert.equal(b.wallets[0].realised_usd, 250); assert.equal(b.wallets[0].avg_hold_s, 120);
  assert.match(b.rules.join(' '), /busiest DEX pools on Base/);
  assert.match(b.source, /GeckoTerminal/);

  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/v1/wallet-tracker/top?window=7d&chain=dex_base&sort=profit`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).wallets[0].realised_usd, 250);
  const all = await (await fetch(`${base}/v1/wallet-tracker/top?window=7d&chain=all`)).json();
  const row = all.wallets.find(w => w.address === W);
  assert.equal(row.venue, 'Base\'s busiest DEX pools'); assert.equal(row.board, 'dex_base'); assert.equal(row.chain, 'base');
  assert.equal((await fetch(`${base}/v1/wallet-tracker/top?chain=dex_mars`)).status, 400);

  // Switched off: the lock is let go.
  dr.DEFAULTS.on = false;
  t.after(() => { dr.DEFAULTS.on = true; });
  assert.equal(await dr.tick(), null);
  assert.equal(dr.health().state, 'off');
});
