/**
 * Coin checks ahead of time (docs/SNIPER.md, "Checked ahead of time").
 *
 * A copy checks its coin when the followed wallet's buy arrives. For a coin nobody has checked lately, every source
 * is read then (the token scan, DexScreener's market, the bundle check), and that's most of a copy's delay. Followed
 * wallets often buy the same coins within minutes of each other, so this keeps those sources' caches warm for the coins
 * followed wallets bought in the last COIN_CHECKS_AHEAD_WINDOW_MIN minutes, on the chains where an automatic copy
 * budget is open, refreshed every COIN_CHECKS_AHEAD_REFRESH_S (under the market's 2-minute cache), within
 * COIN_CHECKS_AHEAD_PER_HOUR runs (the sources' free data plans). Nothing is warmed while no copy budget is open.
 *
 * On Solana it also reads RugCheck's summary (providers/rugcheck.js), a source a check never waits for: it's read only
 * ahead of time, here and in the background when a token is checked.
 *
 * It decides nothing: a copy still runs every check when it fires, and the sources keep their usual cache times (the
 * token scan 6 hours, the market 2 minutes, the bundle check 30 minutes). What it saves is the wait for a source.
 *
 * The checks service (the second key on DEX budget trades) is told the same coins, and when a copy signal arrives, the
 * signal's coin. It runs its own checks, with its own reads, into its own memory (lib/cache.js): it never takes a
 * result from the trade service, and a hint can only make it spend its own hourly runs (a signal's coin, runs of its
 * own, as many an hour). A hint doesn't fix what it signs on: the scan it signs a buy on is at most
 * CHECKS_COIN_SCAN_TTL_SECONDS (5 minutes) old, however recently a hint had it checked (the checks audit, CK2-4).
 */
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const { cached } = require('../lib/cache');

const EVERY_MS = 15_000; // how often the trade service looks for coins to warm
const PER_TICK = 10; // at most this many coins warmed at a time
const PARALLEL = 4;
const HINT_MAX = 20; // coins in one hint to the checks service

const SOLANA_QUOTES = new Set([
  'So11111111111111111111111111111111111111112', // wrapped SOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
]);

const isEvm = a => /^0x[0-9a-fA-F]{40}$/.test(a);
const isMint = a => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);

/** A token's symbol, kept a day (it doesn't change): from `read` when given (an onchain read), else DexScreener. Never throws: null. */
function symbolOf(chain, token, read = null) {
  return cached(`symbol:${chain}:${token}`, 86400, async () => {
    const v = read ? await read() : (await require('../providers/dexscreener').pairs(chain, [token]))[token]?.symbol;
    return v ? String(v) : undefined; // not found: not kept, asked again next time
  }).then(v => v || null, () => null);
}

/** The chains a copy could buy on now: an open automatic copy budget on each. */
async function copyChains() {
  const { rows } = await db.query(
    `SELECT 'solana'::text AS chain FROM sol_budgets WHERE kind = 'copy' AND state = 'open' AND valid_until > now()
     UNION SELECT chain FROM meme_budgets WHERE kind = 'copy' AND state = 'open' AND valid_until > now()
     UNION SELECT chain FROM dex_budgets WHERE state = 'open' AND valid_until > now()`);
  return rows.map(r => r.chain);
}

/** The quote assets on a chain (wrapped native coin, stablecoins, VIRTUAL): bought by followed wallets, but never copied. */
function quotes(chain) {
  if (chain === 'solana') return SOLANA_QUOTES;
  const out = new Set();
  try { for (const q of require('../trade/dexBudgets').quotesOf(chain)) out.add(q.address); } catch { /* not a DEX budgets chain */ }
  if (chain === 'bsc' || chain === 'base') try { for (const q of require('../trade/memeBudgets').quotesOf(chain)) out.add(String(q.address).toLowerCase()); } catch { /* no launchpads here */ }
  return out;
}

/** Coins followed wallets bought lately, on chains a copy could buy on: most buyers first, then the newest. */
async function candidates(limit = 50) {
  const chains = await copyChains();
  if (!chains.length) return [];
  const { rows } = await db.query(
    `SELECT chain, token, count(DISTINCT wallet)::int AS wallets, max(seen_at) AS last FROM wallet_trades
      WHERE side = 'buy' AND seen_at > now() - make_interval(mins => $1) AND chain = ANY($2::text[])
      GROUP BY chain, token ORDER BY wallets DESC, last DESC LIMIT $3`, [env.coinChecksAheadWindowMin, chains, limit]);
  return rows.filter(r => !quotes(r.chain).has(r.chain === 'solana' ? r.token : String(r.token).toLowerCase())).map(r => ({ chain: r.chain, coin: r.token }));
}

/* ── Each process's own runs: when each coin was last warmed here, and the runs in the last hour ── */

const warmed = new Map(); // `${chain}:${coin}` → ms
let runs = []; // ms of each run in the last hour
let signalRuns = []; // the same for signals' coins (the checks service), counted on their own (CK2-4)

function roomNow(now = Date.now()) {
  runs = runs.filter(t => t > now - 3600_000);
  return Math.max(0, env.coinChecksAheadPerHour - runs.length);
}
function signalRoom(now = Date.now()) {
  signalRuns = signalRuns.filter(t => t > now - 3600_000);
  return Math.max(0, env.coinChecksAheadPerHour - signalRuns.length);
}

function due(c, now = Date.now()) {
  const at = warmed.get(`${c.chain}:${c.coin}`);
  return !at || now - at >= env.coinChecksAheadRefreshS * 1000;
}

function mark(c, now = Date.now()) {
  if (warmed.size > 5000) warmed.clear();
  warmed.set(`${c.chain}:${c.coin}`, now);
  runs.push(now);
}

/**
 * The coin's checks (the sniper's on Solana), run here so their sources are read now. On Solana the trade service also
 * reads RugCheck's summary here, since a check only takes what's kept of it (providers/rugcheck.js); the checks service
 * doesn't, so RugCheck is asked once.
 */
async function warmOne(c) {
  const t0 = Date.now();
  const rc = c.chain === 'solana' && env.serviceRole !== 'checks' ? require('../providers/rugcheck').read(c.coin).catch(() => null) : null;
  const r = await require('./service').coinChecks(c.chain, c.coin);
  await rc;
  return { ...c, passed: !!r?.passed, ms: Date.now() - t0 };
}

async function pool(items, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      out.push(await fn(item).catch(err => ({ ...item, error: err.message })));
    }
  }));
  return out;
}

/** The trade service's job: the coins due, warmed here, and the checks service told. → what it warmed. */
async function tick() {
  if (!env.coinChecksAheadPerHour || !env.databaseUrl) return [];
  const room = roomNow();
  if (!room) return [];
  const now = Date.now();
  const todo = (await candidates()).filter(c => due(c, now)).slice(0, Math.min(room, PER_TICK));
  if (!todo.length) return [];
  for (const c of todo) mark(c, now);
  hint(todo);
  const done = await pool(todo, warmOne);
  const failed = done.filter(d => d.error);
  if (failed.length) logger.warn('coin checks ahead: some couldn\'t run', { coins: failed.map(d => `${d.chain}:${d.coin}`), error: failed[0].error });
  return done;
}

/** Tells the checks service which coins to check now (never waits for it, never throws). `signal`: one coin a copy is about to buy. */
function hint(coins, { signal = false } = {}) {
  if (!env.checksServiceUrl || !coins.length) return; // one process runs every role: the trade service's own checks warmed it
  require('./client').ahead({ coins: coins.slice(0, HINT_MAX), signal })
    .catch(err => logger.warn('coin checks ahead: the checks service wasn\'t told', { error: err.message }));
}

/**
 * The checks service's side: coins the trade service expects copies of. Checked here in the background, with this
 * service's own reads, within its own COIN_CHECKS_AHEAD_PER_HOUR; a signal's one coin (a copy about to ask this service
 * to sign) counts against as many runs an hour of its own, since that signature's own check would read the same sources
 * moments later. Off (0), none is taken, a signal's neither. → { queued }.
 */
function accept(body = {}) {
  const list = Array.isArray(body.coins) ? body.coins : [];
  const signal = body.signal === true;
  if (list.length > (signal ? 1 : HINT_MAX)) throw Object.assign(new Error(`at most ${signal ? 1 : HINT_MAX} coins at a time`), { status: 400 });
  const chains = new Set(['solana', ...require('../services/launchSafety').CHAINS]);
  const coins = [];
  for (const x of list) {
    const chain = String(x?.chain || '');
    let coin = String(x?.coin || '');
    if (!chains.has(chain)) continue;
    if (chain === 'solana' ? !isMint(coin) : !isEvm(coin)) continue;
    if (chain !== 'solana') coin = coin.toLowerCase();
    if (!coins.some(c => c.chain === chain && c.coin === coin)) coins.push({ chain, coin });
  }
  const now = Date.now();
  let todo = coins.filter(c => due(c, now));
  // Off (0) is off for a signal's coin too (#205 review); on, a signal's one coin counts against signals' own runs.
  if (!env.coinChecksAheadPerHour) todo = [];
  else todo = todo.slice(0, signal ? signalRoom(now) : roomNow(now));
  for (const c of todo) {
    if (!signal) { mark(c, now); continue; }
    warmed.set(`${c.chain}:${c.coin}`, now);
    signalRuns.push(now);
  }
  if (todo.length) {
    pool(todo, warmOne).then(done => {
      const failed = done.filter(d => d.error);
      if (failed.length) logger.warn('coin checks ahead: some couldn\'t run here', { coins: failed.map(d => `${d.chain}:${d.coin}`), error: failed[0].error });
    });
  }
  return { queued: todo.length };
}

let timer = null;
/** Starts the trade service's job (once). */
function start() {
  if (timer || !env.coinChecksAheadPerHour) return;
  const jobs = require('../admin/jobs');
  timer = setInterval(() => jobs.run('coin_checks_ahead', () => tick()), EVERY_MS);
}

function _reset() { warmed.clear(); runs = []; signalRuns = []; }

module.exports = { symbolOf, copyChains, candidates, tick, hint, accept, start, EVERY_MS, _reset, _warmed: warmed };
