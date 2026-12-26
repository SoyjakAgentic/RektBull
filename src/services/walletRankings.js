/**
 * Wallets ranked by realised profit (the Wallet Tracker's next part, asked
 * for by the owner on 24 November 2026): "smart money" worth following,
 * found by stated rules instead of brought by the user.
 *
 * The source: every buy and sell on pump.fun's bonding curves, from the
 * Yellowstone stream RektBull already reads (pumpStream.js), so it costs no
 * extra data. Each trade event says the wallet, the coin, the SOL and tokens
 * moved, pump.fun's fee and the creator's fee, and the coin's creator.
 *
 * The rules (RULES), in the worker that streams:
 *   - A position is a wallet's holding of one coin, bought on the curve while
 *     RektBull watched. What it cost includes pump.fun's and the creator's
 *     fees; what a sale brings is after them.
 *   - A sale realises profit on the part of the position RektBull saw bought,
 *     at its average cost. Coins the wallet had before (bought elsewhere, or
 *     before the stream started) aren't counted.
 *   - A coin counts as closed when 99% of what was bought is sold: a win if
 *     the position made money, a loss if not.
 *   - Once a coin leaves the curve for PumpSwap, its open positions follow it
 *     there: the stream adds the pool (from pump.fun's migration event) to a
 *     filter of its own, at most RULES.max_amm_pools pools, those graduated
 *     last first, and only while a position on the coin is open. A sale on
 *     PumpSwap realises profit the same way, at what the user got after every
 *     fee; a buy there adds to a position already open, never starts one.
 *   - Left out: a coin's creator trading it; positions that started with a buy
 *     under 0.05 SOL; buys within 2 seconds of the coin's creation (snipes,
 *     counted apart).
 *   - A position still open after 7 days, or on a coin RektBull stops
 *     following (its pool didn't fit in the filter, or memory is full), is
 *     closed at the last price RektBull saw for the coin (nothing if none):
 *     "marked", so a wallet that never sells its losers doesn't look good.
 *   - What a copier would have made (the owner's plan, 3 December 2026): the
 *     same money, bought and sold RULES.copy_delay_s seconds after each of the
 *     wallet's trades, at the coin's price then (its last trade by then). The
 *     boards rank by it unless the wallet's own profit is asked for.
 *   - Ranked over 24 hours, 7, 30 or 90 days: a profit, and at least 3, 5, 10
 *     or 20 coins closed. Left out: a wallet with over 500 trades in any day of
 *     the window (a bot), more snipes than counted coins, or an average hold
 *     under a minute (too fast to copy). Marked "consistent" when on the 7-,
 *     30- and 90-day boards at once, "one big win" when one coin made over half.
 *
 * What's kept: per wallet and hour (wallet_pnl_hourly, 2 days, for the 24-hour
 * board) and per wallet and day (wallet_pnl_daily, 100 days), the sums, written
 * every minute; open positions stay in the worker's memory (at most
 * MAX_POSITIONS, the least recent marked first). Public onchain facts about
 * wallets, not about RektBull's users.
 *
 * BNB Chain (added 25 November 2026, the owner's option A): the same rules on
 * four.meme's bonding curves, from the trade service's WebSocket stream
 * (trade/memeStream.js), under a daily budget of its own (`rankings_daily_budget`,
 * 50,000 events: docs/COST_LIMITS.md). One ranker per chain (forChain): BNB
 * amounts are kept in gwei, nine decimals like lamports. The functions exported
 * at the top level are Solana's, as before.
 */
const db = require('../config/db');
const { fixed } = require('../lib/sqlText'); // a piece of SQL the code picks, only from a fixed list
const env = require('../config/env');
const logger = require('../config/logger');
const { cached } = require('../lib/cache');

const LAMPORTS = 1e9; // and gwei: nine decimals for SOL and BNB alike
// Each chain's coin, launchpad, explorer and price; and where its trades come from.
const CHAINS = {
  solana: { unit: 'SOL', min_first_buy: 0.05 * LAMPORTS, priceId: 'coingecko:solana', explorer: 'https://solscan.io/account/', venue: 'pump.fun',
    source: 'Every buy and sell on pump.fun\'s bonding curves, and on PumpSwap once a coin moves there, read from the chain as it confirms them (Yellowstone gRPC); SOL\'s price from DefiLlama' },
  bsc: { unit: 'BNB', min_first_buy: 0.01 * LAMPORTS, priceId: 'coingecko:binancecoin', explorer: 'https://bscscan.com/address/', venue: 'four.meme',
    source: 'Every buy and sell on four.meme\'s bonding curves (BNB-quoted coins), read from TokenManager2\'s TokenPurchase and TokenSale events as BNB Chain pushes them (WebSocket), within a daily budget; BNB\'s price from DefiLlama' },
  // The busiest DEX pools (services/dexRankings.js): amounts in US dollars, "lamports" here being a billionth of a dollar.
  ...Object.fromEntries([['base', 'Base', 'https://basescan.org/address/'], ['bsc', 'BNB Chain', 'https://bscscan.com/address/'], ['solana', 'Solana', 'https://solscan.io/account/']]
    .map(([c, name, explorer]) => [`dex_${c}`, {
      unit: 'USD', usd: true, min_first_buy: 20 * LAMPORTS, priceId: null, explorer, venue: `${name}'s busiest DEX pools`,
      profit_line: 'Profit: dollars a wallet got back from selling a coin, less what that part cost, at each trade\'s dollar value (the pool\'s fee is in the price).',
      seen_line: `Only trades RektBull read: the busiest DEX pools on ${name} by dollar volume (not ETH, BNB, SOL, Bitcoin or stablecoins themselves${c === 'solana' ? ', and not PumpSwap, which pump.fun\'s board covers' : ''}), as many as the free data plan allows, each read often enough to see all its trades. A coin bought elsewhere, or before RektBull read its pool, isn\'t counted; a pool that drops out of the busiest has its open positions counted as sold at their last price.`,
      source: `Every trade in ${name}'s busiest DEX pools, with the wallet that sent it, read from GeckoTerminal's free API (pool trades) every few minutes`,
    }])),
};
const RULES = {
  min_first_buy_lamports: 0.05 * LAMPORTS, // Solana's; each chain's is CHAINS[chain].min_first_buy
  snipe_seconds: 2,
  closed_share: 0.99,
  open_days: 7, // a position still open this long is closed at the coin's last price seen (marked)
  min_coins: { '24h': 3, '7d': 5, '30d': 10, '90d': 20 }, // coins closed in the window to be ranked
  bot_trades_per_day: 500,
  min_hold_s: 60, // an average hold under a minute: too fast to copy
  copy_delay_s: 3, // a copier trades this long after the wallet: at the coin's price then (its last trade by then)
  settle_s: 120, // a closed position's copier trades still waiting this long are worked out at the coin's last price
  one_big_win_pct: 50, // one coin over half the profit: flagged
  max_amm_pools: 200, // PumpSwap pools followed on the stream at once
};
const FLUSH_MS = 60_000;
const MAX_POSITIONS = 400_000;
const MAX_CREATES = 50_000;
const MAX_PRICES = 100_000;
const MAX_SETTLING = 50_000;
const WINDOWS = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 }; // days ('24h': the last 24 hours, from the hourly sums)
const SORTS = ['copy', 'profit'];
const TOP = 50;

const MAX_AMM_KNOWN = 5000;
const hourOf = ms => `${new Date(ms).toISOString().slice(0, 13)}:00:00Z`;
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);
/** Moves a key to the end of a Map (the most recently used), so the oldest is first to go. */
const touch = (map, k, v) => { map.delete(k); map.set(k, v); };
const SUM_FIELDS = ['realised', 'cost', 'proceeds', 'coins', 'wins', 'losses', 'snipes', 'won', 'lost', 'hold_s', 'timed', 'copy_realised', 'copy_cost', 'copy_coins', 'marked'];
// A wallet's new hour or day added to what's recorded: each sum added, the best kept.
const ADD_SUMS = [...SUM_FIELDS, 'best'].map(n => (n === 'best' ? 'best = GREATEST(T.best, EXCLUDED.best)' : `${n} = T.${n} + EXCLUDED.${n}`)).join(', ');
const SORT_ORDER = { profit: 'sum(realised) DESC', copy: 'sum(copy_realised) DESC, sum(realised) DESC' };

/** One chain's ranker: its own positions, hour sums and counts, in the memory of the process that streams it. */
function createRanker(chain) {
const minFirstBuy = CHAINS[chain].min_first_buy;
let creators = new Map(); // mint -> its creator, where a creation event names it apart from the trades (four.meme)
// `${wallet}:${mint}` -> { u, b, c, s, p, r, at, first, snipe, q, ct, cso, cp }: what the wallet bought (b tokens for c),
// sold (s for p), made (r); and the copier's side: tokens (ct) for the same c, sold (cso) for cp, trades waiting on a price (q)
let positions = new Map();
let settling = new Map(); // closed positions whose copier still waits on a price: `${key}#n` -> { pos, closed (ms) }
let settleN = 0;
let pending = new Map(); // mint -> Set of position keys with a copier trade waiting on that coin's next price
let prices = new Map(); // mint -> { p: lamports per token, at (s) }: the last trade's price
let hours = new Map(); // `${wallet}|${hour}` -> sums written at the next flush
let trades = new Map(); // wallet -> trades today (bot detection), reset each UTC day
let tradesDay = null;
let creates = new Map(); // mint -> creation time (s), for the snipe rule
let amm = new Map(); // PumpSwap pool -> { mint, at }: graduated coins, the most recent last
let ammOverflow = 0;

function reset() {
  positions = new Map(); settling = new Map(); settleN = 0; pending = new Map(); prices = new Map(); hours = new Map(); trades = new Map();
  creates = new Map(); creators = new Map(); amm = new Map(); tradesDay = null; ammOverflow = 0;
}

function sums(wallet, ms) {
  const hour = hourOf(ms);
  const k = `${wallet}|${hour}`;
  let d = hours.get(k);
  if (!d) { d = { wallet, hour, best: 0 }; for (const f of SUM_FIELDS) d[f] = 0; hours.set(k, d); }
  return d;
}

/*
 * ── The copier: the same money, at the coin's price a few seconds after each of the wallet's trades ──
 * The price at a moment is the last trade's on the coin by then (the wallet's own, if nobody traded since). A copier
 * trade is worked out when the coin next trades after that moment: the price before that trade is the price then.
 */

function wait(mint, k) {
  let set = pending.get(mint);
  if (!set) { set = new Set(); pending.set(mint, set); }
  set.add(k);
}
/** Works out one copier trade at price pc (lamports per token). */
function fill(pos, item, pc) {
  if (item.buy) { pos.ct += item.tokens * item.pl / pc; return; }
  const sold = (pos.ct - pos.cso) * item.frac;
  pos.cso += sold;
  pos.cp += sold * item.ppt * pc / item.pl; // the wallet's proceeds per token, at the copier's price instead of theirs
}
/** The copier's result for a closed position, once nothing waits: added to the hour it closed in. */
function settle(k, entry) {
  settling.delete(k);
  const { pos } = entry;
  const d = sums(pos.u, entry.closed);
  d.copy_realised += pos.cp - pos.c; d.copy_cost += pos.c; d.copy_coins += 1;
}
/** The coin trades at `ts` (s): every copier trade due before then is worked out at the coin's price before this trade. */
function priced(mint, ts) {
  const set = pending.get(mint);
  if (!set) return;
  const pc = prices.get(mint)?.p;
  if (!(pc > 0)) return;
  for (const k of set) {
    const entry = settling.get(k);
    const pos = entry ? entry.pos : positions.get(k);
    if (!pos) { set.delete(k); continue; }
    while (pos.q.length && pos.q[0].due < ts) fill(pos, pos.q.shift(), pc);
    if (!pos.q.length) { set.delete(k); if (entry) settle(k, entry); }
  }
  if (!set.size) pending.delete(mint);
}
/** Whatever still waits is worked out at `price`, the coin's last (or, with none known, the wallet's own trade's). */
function flushQueue(pos, price) {
  while (pos.q.length) { const item = pos.q.shift(); fill(pos, item, price > 0 ? price : item.pl); }
}

/** Closes a position: the wallet's result, and the copier's once its trades have prices. `marked`: at the last price seen. */
function close(k, pos, ms, marked = false) {
  positions.delete(k);
  const d = sums(pos.u, ms);
  if (pos.snipe) { d.snipes += 1; return; }
  d.coins += 1;
  if (pos.r > 0) { d.wins += 1; d.won += pos.r; } else { d.losses += 1; d.lost += -pos.r; }
  if (pos.r > d.best) d.best = pos.r;
  d.hold_s += Math.max(0, Math.round((ms - pos.first) / 1000)); d.timed += 1;
  if (marked) d.marked += 1;
  const entry = { pos, closed: ms };
  if (!pos.q.length) return settle(k, entry);
  // Waits under a key of its own (the wallet can buy the coin again meanwhile, under `k`).
  const sk = `${k}#${++settleN}`;
  const set = pending.get(k.slice(k.indexOf(':') + 1));
  if (set) { set.delete(k); set.add(sk); }
  settling.set(sk, entry);
  while (settling.size > MAX_SETTLING) { const [k0, e0] = settling.entries().next().value; flushQueue(e0.pos, prices.get(k0.slice(k0.indexOf(':') + 1, k0.lastIndexOf('#')))?.p || 0); settle(k0, e0); }
}

/**
 * A position closed at the coin's last price RektBull saw (nothing, if it saw none): open too long, or dropped (its pool
 * not followed, or memory full). So a wallet that never sells its losers doesn't look like a winner.
 */
function mark(k, pos, ms) {
  const mint = k.slice(k.indexOf(':') + 1);
  const price = prices.get(mint)?.p || 0;
  const rem = pos.b - pos.s;
  if (rem > 0) {
    const value = rem * price;
    const costPart = pos.c * rem / pos.b;
    pos.r += value - costPart;
    if (!pos.snipe) { const d = sums(pos.u, ms); d.realised += value - costPart; d.cost += costPart; d.proceeds += value; }
  }
  flushQueue(pos, price);
  pos.cp += (pos.ct - pos.cso) * price; pos.cso = pos.ct;
  close(k, pos, ms, true);
}

/**
 * One trade event: pump.fun's (pumpStream.decodeEvent, SOL-quoted only), or four.meme's as the stream gives it
 * ({ type: 'create', mint, creator } and { type: 'trade', … } in gwei, BNB-quoted only). Pure memory:
 * the database is only touched by flush().
 */
function onEvent(e, now = Date.now()) {
  if (e.quote_mint !== undefined && !['So11111111111111111111111111111111111111112', '11111111111111111111111111111111'].includes(e.quote_mint)) return;
  if (e.type === 'create') {
    touch(creates, e.mint, e.timestamp);
    while (creates.size > MAX_CREATES) creates.delete(creates.keys().next().value);
    if (e.creator) { touch(creators, e.mint, e.creator); while (creators.size > MAX_CREATES) creators.delete(creators.keys().next().value); }
    return;
  }
  if (e.type === 'complete') return; // the curve is full: its migration to PumpSwap follows
  if (e.type === 'migrate') {
    // The coin moved to PumpSwap: its pool is followed (pools()), so open positions can still close there.
    if (e.pool) { touch(amm, e.pool, { mint: e.mint, at: e.timestamp > 0 ? e.timestamp * 1000 : now }); while (amm.size > MAX_AMM_KNOWN) amm.delete(amm.keys().next().value); }
    return;
  }
  if (e.type === 'swap') {
    // A PumpSwap trade, in a pool of a coin that left the curve, as a curve trade: what the user paid or got has every fee in it.
    const g = amm.get(e.pool);
    if (!g) return;
    // PumpSwap adds to positions; it never starts one (its price still counts).
    const priceOnly = e.is_buy && !positions.has(`${e.user}:${g.mint}`);
    e = { type: 'trade', mint: g.mint, sol_amount: e.quote_amount, token_amount: e.base_amount, is_buy: e.is_buy, user: e.user, timestamp: e.timestamp, creator: e.coin_creator, net: true, priceOnly };
  }
  if (e.type !== 'trade') return;
  const at = e.timestamp > 0 ? e.timestamp * 1000 : now;
  const ts = Math.floor(at / 1000);
  const sol = Number(e.sol_amount);
  const tokens = Number(e.token_amount);
  if (!(tokens > 0)) return;
  // The copier trades due before this one get the coin's price until now; then this trade's (before fees) is its price.
  const price = sol / tokens;
  priced(e.mint, ts);
  touch(prices, e.mint, { p: price, at: ts });
  while (prices.size > MAX_PRICES) prices.delete(prices.keys().next().value);
  if (e.priceOnly) return;
  const day = dayOf(at);
  if (day !== tradesDay) { trades = new Map(); tradesDay = day; }
  trades.set(e.user, (trades.get(e.user) || 0) + 1);
  const creator = e.creator || creators.get(e.mint);
  if (creator && e.user === creator) return; // a coin's creator trading their own coin
  const fees = e.net ? 0 : Number(e.fee || 0n) + Number(e.creator_fee || 0n); // PumpSwap's amounts are the user's own, fees in
  const k = `${e.user}:${e.mint}`;
  let pos = positions.get(k);
  const due = ts + RULES.copy_delay_s;
  if (e.is_buy) {
    const cost = sol + fees;
    if (!pos) {
      if (cost < minFirstBuy) return;
      const born = creates.get(e.mint);
      pos = { u: e.user, b: 0, c: 0, s: 0, p: 0, r: 0, at, first: at, snipe: born !== undefined && e.timestamp - born <= RULES.snipe_seconds, q: [], ct: 0, cso: 0, cp: 0 };
    }
    pos.b += tokens; pos.c += cost; pos.at = at;
    pos.q.push({ buy: true, due, pl: price, tokens });
    wait(e.mint, k);
    touch(positions, k, pos);
    while (positions.size > MAX_POSITIONS) { const [k0, p0] = positions.entries().next().value; mark(k0, p0, at); }
    return;
  }
  if (!pos) return; // a sale of coins RektBull didn't see bought
  const left = pos.b - pos.s;
  const covered = Math.min(tokens, left);
  if (covered <= 0) return;
  const proceeds = Math.max(0, sol - fees) * covered / tokens;
  const costPart = pos.c * covered / pos.b;
  pos.s += covered; pos.p += proceeds; pos.r += proceeds - costPart; pos.at = at;
  const closing = pos.s >= pos.b * RULES.closed_share;
  // The copier sells the same share of what it holds (all of it when the wallet closes), a few seconds later.
  pos.q.push({ buy: false, due, pl: price, ppt: proceeds / covered, frac: closing ? 1 : covered / left });
  wait(e.mint, k);
  if (!pos.snipe) { const d = sums(e.user, at); d.realised += proceeds - costPart; d.cost += costPart; d.proceeds += proceeds; }
  if (closing) close(k, pos, at);
  else touch(positions, k, pos);
}

/**
 * The PumpSwap pools to follow on the stream: those of graduated coins with a position still open, the most recently
 * graduated first, at most RULES.max_amm_pools. A coin left out has its open positions closed at its last price (they
 * can't close where RektBull sees them), and is counted for the health view.
 */
function pools(now = Date.now()) {
  const open = new Set();
  for (const k of positions.keys()) open.add(k.slice(k.indexOf(':') + 1));
  const live = [...amm.entries()].filter(([, g]) => open.has(g.mint)).reverse(); // the most recent first
  const kept = live.slice(0, RULES.max_amm_pools);
  const dropped = new Set(live.slice(RULES.max_amm_pools).map(([, g]) => g.mint));
  ammOverflow = dropped.size;
  if (dropped.size) for (const [k, p] of [...positions]) if (dropped.has(k.slice(k.indexOf(':') + 1))) mark(k, p, now);
  return kept.map(([pool]) => pool).sort();
}
const poolSummary = () => ({ watched: Math.min(RULES.max_amm_pools, amm.size), known: amm.size, overflow: ammOverflow });

/**
 * Positions still open after RULES.open_days are closed at the coin's last price; copier trades still waiting
 * RULES.settle_s after a close get the wallet's own price.
 */
function prune(now = Date.now()) {
  const cut = now - RULES.open_days * 86400_000;
  const old = [];
  for (const [k, p] of positions) { if (p.at >= cut) break; old.push([k, p]); } // oldest first
  for (const [k, p] of old) mark(k, p, now);
  const late = now - RULES.settle_s * 1000;
  for (const [k, e] of [...settling]) {
    if (e.closed >= late) continue;
    flushQueue(e.pos, prices.get(k.slice(k.indexOf(':') + 1, k.lastIndexOf('#')))?.p || 0);
    settle(k, e);
  }
}

/** Writes the hour sums gathered since the last flush, and the day sums they add up to (two statements), and prunes. */
async function flush(now = Date.now()) {
  prune(now);
  if (!hours.size || !env.databaseUrl) return 0;
  const rows = [...hours.values()];
  hours = new Map();
  const L = x => Math.round(x);
  const cols = list => [...SUM_FIELDS.map(f => list.map(r => L(r[f]))), list.map(r => L(r.best))];
  const types = ['bigint', 'bigint', 'bigint', 'int', 'int', 'int', 'int', 'bigint', 'bigint', 'bigint', 'int', 'bigint', 'bigint', 'int', 'int', 'bigint'];
  const names = [...SUM_FIELDS, 'best'];
  const unnest = (from) => names.map((n, i) => `$${from + i}::${types[i]}[]`).join(', ');
  // The hours (the 24-hour board).
  await db.query(
    `INSERT INTO wallet_pnl_hourly AS T (chain, wallet, hour, ${names.join(', ')})
     SELECT $1, w, h::timestamptz, ${names.join(', ')} FROM unnest($2::text[], $3::text[], ${unnest(4)}) AS x(w, h, ${names.join(', ')})
     ON CONFLICT (chain, wallet, hour) DO UPDATE SET ${ADD_SUMS}`,
    [chain, rows.map(r => r.wallet), rows.map(r => r.hour), ...cols(rows)]);
  // The days: the hours added up, with the day's trade count (the bot rule).
  const byDay = new Map();
  for (const r of rows) {
    const k = `${r.wallet}|${r.hour.slice(0, 10)}`;
    let d = byDay.get(k);
    if (!d) { d = { wallet: r.wallet, day: r.hour.slice(0, 10), best: 0 }; for (const f of SUM_FIELDS) d[f] = 0; byDay.set(k, d); }
    for (const f of SUM_FIELDS) d[f] += r[f];
    d.best = Math.max(d.best, r.best);
  }
  const days = [...byDay.values()];
  const n = names.length;
  await db.query(
    `INSERT INTO wallet_pnl_daily AS T (chain, wallet, day, ${names.join(', ')}, trades, bot)
     SELECT $1, w, d::date, ${names.join(', ')}, t, t > $${4 + n} FROM unnest($2::text[], $3::text[], ${unnest(4)}, $${5 + n}::int[]) AS x(w, d, ${names.join(', ')}, t)
     ON CONFLICT (chain, wallet, day) DO UPDATE SET ${ADD_SUMS},
       trades = GREATEST(T.trades, EXCLUDED.trades), bot = T.bot OR EXCLUDED.bot, updated_at = now()`,
    [chain, days.map(r => r.wallet), days.map(r => r.day), ...cols(days), RULES.bot_trades_per_day, days.map(r => (r.day === tradesDay ? trades.get(r.wallet) || 0 : 0))]);
  return days.length;
}

/** Coins RektBull stops following (a DEX pool no longer among the busiest): their open positions, marked at the last price. */
function drop(mints, ms = Date.now()) {
  if (!mints.size) return 0;
  let n = 0;
  for (const [k, p] of [...positions]) if (mints.has(k.slice(k.indexOf(':') + 1))) { mark(k, p, ms); n += 1; }
  return n;
}

return { onEvent, flush, prune, reset, pools, poolSummary, drop, _state: () => ({ positions, hours, trades, creates, creators, amm, settling, pending, prices }) };
}

const rankers = { solana: createRanker('solana') };
/** A venue's ranker ('solana', 'bsc', or a DEX board: 'dex_base', 'dex_bsc', 'dex_solana'), made the first time it's asked for. */
const forChain = chain => {
  if (!CHAINS[chain]) throw new Error(`no wallet rankings for ${chain}`);
  return rankers[chain] || (rankers[chain] = createRanker(chain));
};
const solanaRanker = rankers.solana;

/* ── The ranking (web role) ── */

const sol = l => Math.round(Number(l) / LAMPORTS * 1000) / 1000; // SOL or BNB, from lamports or gwei
const pct = (a, b) => (Number(b) > 0 ? Math.round(Number(a) / Number(b) * 1000) / 10 : null);

/** One board, kept five minutes: the wallets that meet the window's rules, in order. */
function board(chain, w, sort) {
  return cached(`wallets:top:${chain}:${w}:${sort}`, 300, async () => {
    const hourly = w === '24h';
    const order = fixed(SORT_ORDER[sort === 'profit' ? 'profit' : 'copy'], SORT_ORDER);
    const { rows } = await db.query(
      `SELECT wallet, sum(realised)::bigint AS realised, sum(cost)::bigint AS cost, sum(coins)::int AS coins, sum(wins)::int AS wins, sum(losses)::int AS losses,
              sum(snipes)::int AS snipes, max(best)::bigint AS best, sum(won)::bigint AS won, sum(lost)::bigint AS lost,
              sum(hold_s)::bigint AS hold_s, sum(timed)::int AS timed, sum(copy_realised)::bigint AS copy_realised, sum(copy_cost)::bigint AS copy_cost,
              sum(copy_coins)::int AS copy_coins, sum(marked)::int AS marked, max(${hourly ? 'hour' : 'day'}) AS last_active
         FROM ${hourly ? 'wallet_pnl_hourly' : 'wallet_pnl_daily'} p
        WHERE chain = $1 AND ${hourly ? `hour > now() - interval '24 hours'` : `day > current_date - $5::int`}
        GROUP BY wallet
       HAVING sum(coins) >= $2 AND sum(snipes) <= sum(coins) AND sum(realised) > 0
          AND (sum(timed) = 0 OR sum(hold_s) >= $3::bigint * sum(timed))
          AND NOT EXISTS (SELECT 1 FROM wallet_pnl_daily b WHERE b.chain = $1 AND b.wallet = p.wallet AND b.bot AND b.day > current_date - $5::int)
        ORDER BY ${order} LIMIT $4`,
      [chain, RULES.min_coins[w], RULES.min_hold_s, TOP, hourly ? 2 : WINDOWS[w]]);
    return rows;
  });
}

/**
 * The top wallets over a window ('24h', '7d', '30d' or '90d'), by what a copier would have made ('copy', the default) or
 * by the wallet's own realised profit ('profit'): { window, sort, rules, wallets: [...], source }.
 */
async function top(windowName = '7d', chain = 'solana', sortName = 'copy') {
  const w = WINDOWS[windowName] ? windowName : '7d';
  if (!CHAINS[chain]) chain = 'solana';
  const sort = SORTS.includes(sortName) ? sortName : 'copy';
  const C = CHAINS[chain];
  const rows = await board(chain, w, sort);
  // "Consistent": on the 7-, 30- and 90-day boards at once.
  const longer = await Promise.all(['7d', '30d', '90d'].map(x => board(chain, x, sort)));
  const on = longer.map(b => new Set(b.map(r => r.wallet)));
  const unitUsd = C.usd ? 1 : await require('../providers/prices').usdPrice(C.priceId).catch(() => null);
  const { rows: [since] } = await db.query(`SELECT min(day) AS first FROM wallet_pnl_daily WHERE chain = $1`, [chain]);
  return {
    chain, unit: C.unit, venue: C.venue, window: w, days: WINDOWS[w], hours: w === '24h' ? 24 : undefined, sort, counted_since: since?.first || null,
    sol_usd: chain === 'solana' ? unitUsd : undefined, unit_usd: unitUsd,
    // without its stream nothing is counted
    stream: C.usd ? require('./dexRankings').on() : chain === 'solana' ? require('../providers/yellowstone').configured() : require('../trade/memeStream').rankingsOn(),
    rules: describe(chain),
    source: C.source,
    wallets: rows.map((r, i) => {
      const bestShare = Number(r.realised) > 0 ? Math.min(100, Math.round(Number(r.best) / Number(r.realised) * 100)) : null;
      const badges = [];
      if (on.every(s => s.has(r.wallet))) badges.push('consistent');
      if (bestShare !== null && bestShare > RULES.one_big_win_pct) badges.push('one_big_win');
      return {
        rank: i + 1, wallet: r.wallet,
        realised_native: sol(r.realised), ...(chain === 'solana' ? { realised_sol: sol(r.realised) } : {}), realised_usd: unitUsd ? Math.round(Number(r.realised) / LAMPORTS * unitUsd) : null,
        return_pct: pct(r.realised, r.cost),
        copy_native: r.copy_coins ? sol(r.copy_realised) : null, copy_usd: r.copy_coins && unitUsd ? Math.round(Number(r.copy_realised) / LAMPORTS * unitUsd) : null,
        copy_return_pct: r.copy_coins ? pct(r.copy_realised, r.copy_cost) : null, copy_coins: r.copy_coins,
        coins: r.coins, wins: r.wins, losses: r.losses, win_rate_pct: r.coins ? Math.round(r.wins / r.coins * 100) : null,
        profit_factor: Number(r.lost) > 0 ? Math.round(Number(r.won) / Number(r.lost) * 100) / 100 : null, no_losses: Number(r.lost) === 0,
        avg_hold_s: r.timed ? Math.round(Number(r.hold_s) / r.timed) : null, marked: r.marked,
        best_coin_native: sol(r.best), ...(chain === 'solana' ? { best_coin_sol: sol(r.best) } : {}), best_share_pct: bestShare,
        snipes: r.snipes, last_active: r.last_active, badges,
        explorer: `${C.explorer}${r.wallet}`, ...(chain === 'solana' ? { solscan: `${C.explorer}${r.wallet}` } : {}),
      };
    }),
  };
}

/** The rules in plain words, shown with the ranking. */
function describe(chain = 'solana') {
  const C = CHAINS[chain] || CHAINS.solana;
  const m = RULES.min_coins;
  return [
    C.profit_line || (chain === 'bsc'
      ? 'Profit: BNB a wallet got back from selling a coin, less what that part cost, after four.meme\'s fee.'
      : 'Profit: SOL a wallet got back from selling a coin, less what that part cost, after pump.fun\'s and the creator\'s fees.'),
    `What a copier would have made: the same money, bought and sold ${RULES.copy_delay_s} seconds after each of the wallet's trades, at the coin's price then (its last trade by then, which may be the wallet's own), with the same fees. Ranked by it unless you choose the wallet's own profit: a wallet that wins by being first, leaving copiers a worse price, ranks low.`,
    C.seen_line || (chain === 'bsc'
      ? 'Only trades RektBull saw: positions bought on four.meme\'s bonding curves (coins priced in BNB), and their sales there. A coin bought before RektBull watched, or sold after it moved to PancakeSwap, isn\'t counted; on a busy day the stream\'s daily budget can run out, and trades after it aren\'t counted either.'
      : 'Only trades RektBull saw: positions bought on pump.fun\'s bonding curves, and their sales there or, once the coin moves, on PumpSwap. A coin bought before RektBull watched, or bought first on PumpSwap, isn\'t counted.'),
    `A coin counts once ${Math.round(RULES.closed_share * 100)}% of what was bought is sold. One still held after ${RULES.open_days} days (or that RektBull stops following) is counted as sold at the last price RektBull saw for it, nothing if it saw none: a wallet that never sells its losers doesn't look like a winner.`,
    `Left out: a coin's creator trading it; positions that started under ${C.min_first_buy / LAMPORTS} ${C.unit}; buys within ${RULES.snipe_seconds} seconds of a coin's creation (snipes, shown apart).`,
    `Ranked: a profit, and at least ${m['24h']} coins closed in the last 24 hours, ${m['7d']} in 7 days, ${m['30d']} in 30 days or ${m['90d']} in 90 days. Left out: wallets with over ${RULES.bot_trades_per_day} trades in a day (bots), more snipes than counted coins, or an average hold under ${RULES.min_hold_s} seconds (too fast to copy).`,
    `Marked: "Consistent" when a wallet is on the 7-, 30- and 90-day boards at once; "One big win" when one coin made over ${RULES.one_big_win_pct}% of its profit. The profit factor is what its winning coins made over what its losing ones lost.`,
    'Not yet caught: wallets a coin\'s creator funded (bundles), and wash trading between a person\'s own wallets.',
    'Past profit says nothing sure about the next trade: copying a wallet buys after it, at a worse price, and some wallets trade to be copied.',
  ];
}

module.exports = {
  RULES, CHAINS, FLUSH_MS, WINDOWS, SORTS, top, describe, forChain,
  // Solana's ranker, as before
  onEvent: (...a) => solanaRanker.onEvent(...a), flush: (...a) => solanaRanker.flush(...a), prune: (...a) => solanaRanker.prune(...a),
  reset: () => solanaRanker.reset(), pools: (...a) => solanaRanker.pools(...a), poolSummary: () => solanaRanker.poolSummary(), _state: () => solanaRanker._state(),
};
