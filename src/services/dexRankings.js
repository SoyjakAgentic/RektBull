/**
 * Wallet rankings for the busiest DEX pools on Base, BNB Chain and Solana (the owner's wallet rankings plan, 3 December
 * 2026: "busiest pools", not a paid feed; docs/WALLET_TRACKER.md, "DEX pools").
 *
 * Where the trades come from: GeckoTerminal's free API, which lists a pool's latest 300 trades (within 24 hours) with
 * the wallet that sent each. No RPC calls, and no paid plan.
 *
 * Which pools: each hour, the pools with the most dollar volume on each chain (GeckoTerminal's list), keeping only a
 * coin traded against a base asset (not ETH, BNB, SOL, Bitcoin or a stablecoin itself, a pool of two of those), with
 * at least RULES.min_trades_24h trades and RULES.min_volume_usd in 24 hours, an average trade under
 * RULES.max_avg_trade_usd (not a handful of giant trades), and not on PumpSwap (pump.fun's own board covers it).
 *
 * How often: each pool as often as its pace needs for no trade to be missed between two reads (300 trades, read when
 * about half of them would be new), at least every RULES.max_interval_s; a pool that would need reading more than once a
 * minute (most of its trades are bots) isn't read. Pools are added, the most volume first, a chain at a time, until
 * the reads a minute reach the admin setting `calls_per_minute` (GeckoTerminal's free plan allows about 30, shared with
 * the token page), at most `max_pools` a chain. When a read shows trades were missed (300 new ones, the oldest after the
 * last seen), the pool is read more often and the gap is counted for the health view.
 *
 * What's counted: each trade as a buy or sell of the pool's coin at its dollar value (the pool's fee is in the price),
 * by the wallet that sent it, through the same ranker as pump.fun's (services/walletRankings.js), as a venue in US
 * dollars per chain ('dex_base', 'dex_bsc', 'dex_solana'). Only trades from when RektBull started reading a pool count,
 * so a restart never counts one twice. A pool that drops out of the busiest has its coin's open positions counted as
 * sold at the last price.
 *
 * One worker reads (a Postgres advisory lock held while it leads); the positions live in its memory, as the streams'
 * do. On by default (the `dex_rankings` admin setting); the worker's `dex_rankings` job runs every minute.
 */
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const settings = require('../admin/settings');
const gt = require('../providers/geckoterminal');

const SETTINGS_KEY = 'dex_rankings';
const DEFAULTS = { on: true, calls_per_minute: 6, max_pools: 12 };
const LIMITS = { calls_per_minute: [1, 20], max_pools: [0, 40] };
const get = () => ({ ...DEFAULTS, ...(settings.get(SETTINGS_KEY) || {}) });
function check(input) {
  const out = {};
  if (input.on !== undefined) out.on = !!input.on;
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (input[k] === undefined) continue;
    const v = Number(input[k]);
    if (!(Number.isInteger(v) && v >= lo && v <= hi)) throw Object.assign(new Error(`${k} must be a whole number from ${lo} to ${hi}.`), { status: 400 });
    out[k] = v;
  }
  return out;
}

const RULES = {
  min_volume_usd: 100_000,
  min_trades_24h: 500,
  max_avg_trade_usd: 25_000,
  max_interval_s: 600,
  min_interval_s: 60,
  page_trades: 300, // what GeckoTerminal lists of a pool's trades
  pages: 3, // of GeckoTerminal's busiest pools (20 each), per chain
  refresh_ms: 3600_000,
};
const LOCK_ID = 727040; // one reader at a time, held while it leads (each lock's number is its own: test/advisoryLocks.test.js)
const VENUES = { base: 'dex_base', bsc: 'dex_bsc', solana: 'dex_solana' };
const LAMPORTS = 1e9; // the ranker's unit: a billionth of a dollar on these boards
// Base assets: a pool whose coin is one of these isn't a coin's pool; its quote must be one of QUOTES.
const MAJORS = new Set(['ETH', 'WETH', 'BNB', 'WBNB', 'SOL', 'WSOL', 'BTC', 'WBTC', 'CBBTC', 'BTCB', 'TBTC', 'LBTC', 'USDC', 'USDT', 'USDBC',
  'DAI', 'USDS', 'SUSDS', 'USDE', 'SUSDE', 'USD1', 'FDUSD', 'PYUSD', 'CRVUSD', 'GHO', 'LUSD', 'FRAX', 'EURC', 'CBETH', 'WSTETH', 'RETH', 'WEETH',
  'EZETH', 'JITOSOL', 'MSOL', 'BSOL', 'JUPSOL', 'INF', 'USDT0', 'USD₮0']);
const QUOTES = new Set(['ETH', 'WETH', 'BNB', 'WBNB', 'SOL', 'WSOL', 'USDC', 'USDT', 'USDBC', 'USD1', 'FDUSD', 'DAI', 'VIRTUAL', 'CBBTC', 'BTCB']);
const SKIP_DEXES = new Set(['pumpswap', 'pump-fun']); // pump.fun's own board covers PumpSwap

const st = { lock: null, pools: new Map(), chosenAt: 0, since: 0, tooBusy: {}, listErrors: {} };
const on = () => !!(get().on && env.databaseUrl);
const ranker = chain => require('./walletRankings').forChain(VENUES[chain]);
const same = (chain, a, b) => (chain === 'solana' ? a === b : String(a || '').toLowerCase() === String(b || '').toLowerCase());

/** How often a pool must be read to miss nothing (seconds), from its trades in 24 hours; null when over once a minute. */
function intervalFor(trades24h) {
  const perS = Math.max(trades24h, 1) / 86400;
  const s = Math.floor(RULES.page_trades / 2 / perS);
  if (s < RULES.min_interval_s) return null;
  return Math.min(RULES.max_interval_s, s);
}

/** Does a pool from GeckoTerminal's list qualify? The reason it doesn't, or null. */
function unfit(p) {
  const trades = (p.buys_24h || 0) + (p.sells_24h || 0);
  if (SKIP_DEXES.has(p.dex)) return 'PumpSwap (pump.fun\'s board)';
  if (!p.token?.address) return 'no coin';
  if (MAJORS.has(String(p.token.symbol || '').toUpperCase())) return 'a base asset, not a coin';
  if (!QUOTES.has(String(p.quote || '').toUpperCase())) return 'not quoted in a base asset';
  if (!((p.volume_24h_usd || 0) >= RULES.min_volume_usd)) return 'too little volume';
  if (trades < RULES.min_trades_24h) return 'too few trades';
  if ((p.volume_24h_usd || 0) / trades > RULES.max_avg_trade_usd) return 'a few giant trades';
  if (intervalFor(trades) === null) return 'too busy to read whole';
  return null;
}

/**
 * The pools to read: each chain's qualifying pools by volume, added a chain at a time until the reads a minute reach
 * the budget. Pools kept keep what they've seen; the coins of pools dropped have their open positions marked.
 */
async function choose(now = Date.now()) {
  const s = get();
  if (st.pools.size && now - st.chosenAt < RULES.refresh_ms) return false;
  const lists = {};
  for (const chain of Object.keys(VENUES)) {
    try {
      const pages = [];
      for (let page = 1; page <= RULES.pages; page++) pages.push(...await gt.busiestPools(chain, page));
      lists[chain] = pages;
      delete st.listErrors[chain];
    } catch (err) {
      st.listErrors[chain] = err.message;
      lists[chain] = [...st.pools.values()].filter(p => p.chain === chain).map(p => p.info); // keep what's read now
      logger.warn('DEX rankings: the busiest pools could not be read', { chain, error: err.message });
    }
  }
  const queues = {};
  for (const [chain, list] of Object.entries(lists)) {
    const seen = new Set();
    st.tooBusy[chain] = 0;
    queues[chain] = list.filter(p => {
      if (!p || seen.has(p.pool)) return false;
      seen.add(p.pool);
      const why = unfit(p);
      if (why === 'too busy to read whole') st.tooBusy[chain] += 1;
      return !why;
    }).sort((a, b) => b.volume_24h_usd - a.volume_24h_usd);
  }
  const picked = [];
  let rate = 0;
  for (let more = true; more;) {
    more = false;
    for (const chain of Object.keys(VENUES)) {
      if (picked.filter(p => p.chain === chain).length >= s.max_pools) continue;
      const next = queues[chain].shift();
      if (!next) continue;
      const every = intervalFor(next.buys_24h + next.sells_24h);
      if (rate + 60 / every > s.calls_per_minute) { queues[chain] = []; continue; } // the budget's reached for this chain's next
      rate += 60 / every;
      picked.push({ chain, info: next, every });
      more = true;
    }
  }
  const before = st.pools;
  st.pools = new Map();
  picked.forEach(({ chain, info, every }, i) => {
    const key = `${chain}:${info.pool}`;
    const old = before.get(key);
    st.pools.set(key, old
      ? { ...old, info, every: Math.min(every, old.every) }
      : { chain, pool: info.pool, token: info.token.address, info, every, since: Math.floor(now / 1000), lastAt: 0, seen: new Set(), nextAt: now + i * 1000, reads: 0, trades: 0, gaps: 0, errors: 0, lastError: null });
  });
  // Coins no longer read: their open positions, marked at the last price (unless another pool still reads them).
  for (const chain of Object.keys(VENUES)) {
    const kept = new Set([...st.pools.values()].filter(p => p.chain === chain).map(p => p.token));
    const gone = new Set([...before.values()].filter(p => p.chain === chain && !kept.has(p.token)).map(p => p.token));
    if (gone.size) ranker(chain).drop(gone, now);
  }
  st.chosenAt = now;
  return true;
}

/** One trade, as a buy or sell of the pool's coin, to the chain's ranker. */
function feed(p, t) {
  if (t.anomalous || !t.wallet || !(t.usd > 0)) return false;
  const buy = same(p.chain, t.to_token, p.token);
  const sell = same(p.chain, t.from_token, p.token);
  if (buy === sell) return false;
  const tokens = buy ? t.to_amount : t.from_amount;
  if (!(tokens > 0)) return false;
  ranker(p.chain).onEvent({
    type: 'trade', mint: p.token, user: p.chain === 'solana' ? t.wallet : t.wallet.toLowerCase(), is_buy: buy, timestamp: t.at,
    token_amount: tokens, sol_amount: Math.round(t.usd * LAMPORTS), fee: 0, net: true,
  });
  return true;
}

/** Reads one pool's trades and counts the new ones. */
async function read(p, now = Date.now()) {
  p.nextAt = now + p.every * 1000;
  let list;
  try { list = await gt.poolTrades(p.chain, p.pool); } catch (err) {
    p.errors += 1; p.lastError = err.message;
    return 0;
  }
  p.reads += 1; p.lastError = null;
  if (!list.length) return 0;
  // 300 new trades, the oldest after the last one seen: some were missed. Read it more often.
  if (p.lastAt && list.length >= RULES.page_trades && list[0].at > p.lastAt) {
    p.gaps += 1;
    p.every = Math.max(RULES.min_interval_s, Math.floor(p.every * 0.7));
  }
  let n = 0;
  for (const t of list) {
    if (t.at < p.since || t.at < p.lastAt || (t.at === p.lastAt && p.seen.has(t.id))) continue;
    if (feed(p, t)) n += 1;
  }
  const last = list[list.length - 1].at;
  if (last > p.lastAt) { p.lastAt = last; p.seen = new Set(); }
  for (const t of list) if (t.at === p.lastAt) p.seen.add(t.id);
  p.trades += n;
  return n;
}

/** Takes the lock on a connection of its own (kept while leading); false when another worker reads. */
async function lead() {
  if (st.lock) {
    try { await st.lock.query('SELECT 1'); return true; } catch (err) {
      logger.warn('DEX rankings lost the lock: starting over', { error: err.message });
      st.lock = null; st.pools = new Map(); st.chosenAt = 0;
      for (const chain of Object.keys(VENUES)) ranker(chain).reset();
    }
  }
  const client = await db.getPool().connect();
  try {
    const { rows: [r] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (r.ok) { st.lock = client; client.on('error', () => {}); st.since = Math.floor(Date.now() / 1000); return true; }
  } catch (err) {
    client.release(err);
    throw err;
  }
  client.release();
  return false;
}

/** Lets the lock go (switched off). */
function stop() {
  if (!st.lock) return;
  const client = st.lock;
  st.lock = null; st.pools = new Map(); st.chosenAt = 0;
  client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {}).finally(() => client.release());
}

/**
 * The worker's job, every minute: the pools chosen (hourly), those due read (at most calls_per_minute), and each
 * chain's sums written, pruned at the time its pools are read up to (not the clock: the reads lag the trades).
 */
async function tick(now = Date.now()) {
  if (!on()) { stop(); return null; }
  if (!(await lead())) return null;
  await choose(now);
  const due = [...st.pools.values()].filter(p => p.nextAt <= now).sort((a, b) => a.nextAt - b.nextAt).slice(0, get().calls_per_minute);
  let counted = 0;
  for (const p of due) counted += await read(p, now);
  for (const chain of Object.keys(VENUES)) {
    const reading = [...st.pools.values()].filter(p => p.chain === chain && p.lastAt);
    const upTo = reading.length ? Math.min(...reading.map(p => p.lastAt)) * 1000 : now;
    await ranker(chain).flush(Math.min(now, upTo));
  }
  return { read: due.length, counted };
}

/** For the admin panel's health view. */
function health() {
  const s = get();
  const pools = [...st.pools.values()];
  const chains = Object.fromEntries(Object.keys(VENUES).map(c => {
    const ps = pools.filter(p => p.chain === c);
    return [c, { pools: ps.length, reads_a_minute: Math.round(ps.reduce((a, p) => a + 60 / p.every, 0) * 10) / 10, trades: ps.reduce((a, p) => a + p.trades, 0),
      gaps: ps.reduce((a, p) => a + p.gaps, 0), failing: ps.filter(p => p.lastError).length, too_busy: st.tooBusy[c] || 0, list_error: st.listErrors[c] || null }];
  }));
  const state = !s.on ? 'off' : !env.databaseUrl ? 'off' : st.lock ? (pools.length ? 'up' : 'starting') : 'standby';
  return {
    name: 'DEX pool rankings (GeckoTerminal)', state, settings: s, chains,
    note: state === 'off' ? 'Switched off in the admin panel (dex_rankings).'
      : state === 'standby' ? 'Another worker reads the pools.'
        : `${pools.length} pools read, ${Object.values(chains).reduce((a, c) => a + c.reads_a_minute, 0).toFixed(1)} reads a minute of ${s.calls_per_minute}.`,
  };
}

module.exports = {
  SETTINGS_KEY, DEFAULTS, LIMITS, RULES, VENUES, MAJORS, QUOTES, get, check, on, tick, choose, read, feed, unfit, intervalFor, health, stop,
  _state: () => st,
  _reset: () => { stop(); st.pools = new Map(); st.chosenAt = 0; st.since = 0; st.tooBusy = {}; st.listErrors = {}; },
};
