/**
 * Copy trading's live feed (docs/POLYMARKET.md, "Copy trading"): Polymarket's exchange contracts on Polygon log an
 * OrderFilled for every order a trade fills, with the order's owner (its `maker`: the trader's Polymarket wallet,
 * whether their order rested or crossed) as an indexed topic. The logs naming a followed trader are pushed here over a
 * WebSocket the moment their block is in. The log itself says what filled (the order's side, the outcome's token, the
 * pUSD and shares it moved), so the trade is recorded and copied from it at once (copy.readNow, fromFills), the market
 * named by its token (Gamma), without waiting the 1 to 3 seconds Polymarket's Data API takes to show it; the Data API is
 * then read as before, as the check of each fill (copy.watch), and for anything a fill couldn't name.
 *
 * - One connection to POLYMARKET_COPY_STREAM_WS (the provider's wss:// URL for Polygon, its key in it: a secret), through
 *   providers/evmStream.js. The filters name the exchanges RektBull's orders are signed for (polymarket/contracts.js),
 *   OrderFilled, and the followed traders' wallets, 100 to a filter: only their fills are pushed (each one a billed
 *   request). The provider sees which wallets are followed, as it does for the Wallet Tracker's; Polymarket isn't told.
 * - Past POLYMARKET_COPY_STREAM_DAILY_LOGS pushed logs in a UTC day (one very busy trader), it closes until the next.
 * - A fill is the trader's own order's: OrderFilled's maker is the order's owner, and every order a match fills logs its
 *   own (the taker's too, its taker the exchange), so their fills in a transaction, added up, are the trade the Data API
 *   records (checked against it, 20 December 2026). The logs come only from the exchanges' own addresses, as the
 *   provider's node reports them: like every onchain copy, a copy trusts that node. A log from a block that's undone
 *   (`removed`) is ignored; one that can't be read, or whose market Gamma can't name, leaves that trade to the Data API.
 *   With POLYMARKET_COPY_FROM_FILLS 'false', only what the Data API shows is copied (the log starts the read).
 * - The reads are spaced: a trader's fills in one burst are one read, DEBOUNCE_MS after the first; one trader at most
 *   every POLYMARKET_COPY_STREAM_GAP_MS unless the read copies from its fills; POLYMARKET_COPY_STREAM_READS_PER_MINUTE in
 *   all, PARALLEL at once.
 * - The poll stays as the backstop (copy.tick): while the feed is live, a trader it has covered since their last read is
 *   read every POLYMARKET_COPY_BACKSTOP_MS instead of every POLYMARKET_COPY_POLL_MS. Live: connected, every filter
 *   subscribed, and the connection answering (evmStream asks the node every 4 minutes); it stops counting the moment it
 *   drops, goes quiet (QUIET_MS, when it's opened again) or reaches the day's limit, and every trader is read at the
 *   poll's pace until the feed has been live since their next read.
 * - Runs in the trade service, on while the URL is set, POLYMARKET_COPY_STREAM isn't 'false' and copying is on. One
 *   instance streams (a Postgres advisory lock); its state is in the shared cache for the others' polls and the admin panel.
 */
const { ethers } = require('ethers');
const env = require('../config/env');
const db = require('../config/db');
const logger = require('../config/logger');
const cache = require('../lib/cache');
const coverage = require('../lib/feedCoverage');
const evmStream = require('../providers/evmStream');
const { C } = require('./contracts');

const ORDER_FILLED = ethers.id('OrderFilled(bytes32,address,address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32)');
// OrderFilled's data, after its three indexed topics (orderHash, maker, taker).
const FILL_DATA = ['uint8', 'uint256', 'uint256', 'uint256', 'uint256', 'bytes32', 'bytes32']; // side, tokenId, makerAmountFilled, takerAmountFilled, fee, builder, metadata
const CODER = ethers.AbiCoder.defaultAbiCoder();
const EXCHANGES = [C.exchangeCtf, C.exchangeNegRisk, C.exchangeV2].map(a => a.toLowerCase());
const LOCK_ID = 727051; // one streamer at a time, held while streaming (each lock's number is its own: test/advisoryLocks.test.js)
const PER_FILTER = 100;
const PLAN_MS = 15_000;
const DEBOUNCE_MS = 300;
const PARALLEL = 4; // reads at once (each may retry for up to 20 seconds while the Data API catches up)
const BUSY_RETRY_MS = 250;
const QUIET_MS = 5.5 * 60_000; // evmStream asks the node every 4 minutes: no answer by then, the connection is opened again
const STATE_KEY = 'pm:copy:stream:state';
const STATE_TTL_S = 40;
// The day's logs, kept past a restart or a change of leader: each instance starts at zero, so without it a new leader
// would get the day's whole allowance again (#203 review). Written with each pass's state, read when leading starts.
const usageKey = date => 'pm:copy:stream:logs:' + date;
const USAGE_TTL_S = 2 * 86400;
// The shared count is kept ahead of what's counted (#206 review): a block of logs (1% of the day's limit, at least 50) is
// added to it before they're counted, so a leader that stops without saving leaves a count that already holds all it
// used, and at most a block more: however often the lead changes, the day's allowance is never exceeded. With no block
// left the feed closes until one is added. The next day's first block is added too, from the start of each day
// (#206 review), so a process held up across midnight finds the new day's block already counted.
const RESERVE = () => Math.max(50, Math.floor(env.polymarketCopyStreamDailyLogs / 100));
const left = () => st.day.reserved - st.day.logs;
// In a day's last minute the feed is open only with the next day's first block added, so no log after midnight is ever
// counted with no block for it (#206 review).
const LAST_MINUTE_MS = 60_000;
const msLeftToday = () => 86_400_000 - (Date.now() % 86_400_000);
// The next day's block, only while it is still for a day to come (#209 review): a marker saved as midnight passed is not.
const nextReady = () => !!st.next && st.next.date > today();
const unreadyForTomorrow = () => msLeftToday() <= LAST_MINUTE_MS && !nextReady();
function newDay() {
  const reserved = st.next?.date === today() ? st.next.reserved : 0;
  st.next = null; // now the day's own block
  return { date: today(), logs: 0, reserved };
}
const STATE_FRESH_MS = 45_000;

// The URL carries the provider's key, so only wss:// (TLS); plain ws:// only to this machine (a local node, no key on the wire).
const usable = u => /^wss:\/\/[^\s]+$/.test(u || '') || /^ws:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[^\s]*)?$/.test(u || '');
const today = () => new Date(Date.now()).toISOString().slice(0, 10); // the same clock as msLeftToday()
const pad32 = a => ethers.zeroPadValue(a, 32).toLowerCase();

const blank = () => ({
  timer: null, lastMinute: null, leading: false, lock: null, conn: null, liveSince: null, expected: 0, leaders: new Set(), covered: new Map(), lastRead: new Map(),
  due: new Map(), reads: [], active: 0, pending: new Set(), day: { date: today(), logs: 0, reserved: 0 }, next: null, reserving: null, overBudget: false,
  status: { last_error: null }, counts: { logs: 0, removed: 0, unread: 0, triggers: 0, reads: 0, waited: 0 }, plans: Promise.resolve(),
});
let st = blank();

const track = p => { st.pending.add(p); p.finally(() => st.pending.delete(p)); return p; };
const configured = () => env.polymarketCopyStream && usable(env.polymarketCopyStreamWs);
const on = () => configured() && !require('./copy').whyOff();

/** The subscriptions for the followed traders: OrderFilled on the exchanges, the trader as the order's maker. */
function filters(leaders = [...st.leaders]) {
  const out = {};
  const sorted = [...leaders].sort();
  for (let i = 0; i < sorted.length; i += PER_FILTER) {
    out[`fills:${i / PER_FILTER}`] = { address: EXCHANGES, topics: [ORDER_FILLED, null, sorted.slice(i, i + PER_FILTER).map(pad32)] };
  }
  return out;
}

/* ── The connection ── */

/** Live: connected, every filter subscribed, answering, and within the day's logs. */
function live(now = Date.now()) {
  if (!st.conn || st.overBudget || !st.expected) return false;
  const s = st.conn.status();
  return !!(s.connected && s.subscriptions === st.expected && now - (s.last_message_at || Date.parse(s.since) || 0) < QUIET_MS);
}
function markLive() {
  if (live()) { if (!st.liveSince) { st.liveSince = Date.now(); logger.info('polymarket copy stream: live', { traders: st.leaders.size }); } } else if (st.liveSince) {
    st.liveSince = null;
    logger.warn('polymarket copy stream: not live; traders are read at the poll\'s pace until it\'s back');
  }
}

/**
 * The day's last minute, on a timer of its own while the feed is open: with no block added for the next day by then,
 * the feed closes before midnight (#206 review). A log or a pass is no clock for it: a pass can be slow, and no log may
 * come in that minute, and the first one after midnight would then be counted with no block for it. A process held up
 * past midnight (#206 review) runs this timer late, after the day it was for: then, with no block for the new day, it
 * closes the feed too. Messages that came in while it was held up may be handled first: the first of them, counted with
 * no block for the new day, closes the feed in onLog, and what was counted is saved to the shared count at once.
 */
function armLastMinute() {
  clearTimeout(st.lastMinute);
  let ms = msLeftToday() - LAST_MINUTE_MS;
  if (ms <= 0) ms += 86_400_000; // in the last minute now: planOnce and onLog see to it, and this is for the next day
  const day = new Date(Date.now() + ms).toISOString().slice(0, 10); // the day whose last minute this is
  st.lastMinute = setTimeout(() => {
    st.lastMinute = null;
    if (!st.conn) return;
    if (unreadyForTomorrow()) closeForMidnight();
    else if (today() !== day && !blockToday()) closeForMidnight(true); // run late, past midnight, with no block for today
    else armLastMinute();
  }, ms + 1);
  st.lastMinute.unref?.();
}
/** A block for today in the shared count: the next day's, added before midnight, or today's own, not used up. */
const blockToday = () => st.next?.date === today() || (st.day.date === today() && left() > 0);
function closeForMidnight(late = false) {
  st.status.last_error = late
    ? 'held up past midnight with no block of the new day\'s logs saved: closed until a pass saves one'
    : 'the next day\'s log count couldn\'t be saved ahead: closed until midnight passes and it is';
  logger.warn(late ? 'polymarket copy stream: held up past midnight with no block saved for the new day; closed until one is'
    : 'polymarket copy stream: the next day\'s log count couldn\'t be kept ahead; closed over midnight');
  disconnect('the next day\'s log count isn\'t being saved');
}

function connect() {
  if (st.conn) return;
  armLastMinute();
  st.conn = evmStream.connect('polygon', env.polymarketCopyStreamWs, {
    onLog: (key, log) => onLog(log),
    onStatus: x => { if (!x.connected) { st.status.last_error = x.last_error || 'the connection closed'; markLive(); } },
  });
}
function disconnect(why) {
  if (!st.conn) return;
  if (st.liveSince) logger.warn(`polymarket copy stream: ${why}; traders are read at the poll's pace until it's back`);
  st.conn.close();
  clearTimeout(st.lastMinute); st.lastMinute = null;
  st.conn = null; st.liveSince = null; st.expected = 0; st.covered.clear();
}

/* ── Fills → reads ── */

function onLog(log) {
  if (st.day.date !== today()) st.day = newDay();
  st.day.logs++; st.counts.logs++;
  if (unreadyForTomorrow() && st.conn) {
    closeForMidnight();
  } else if (left() <= 0 && st.conn) {
    // The block added to the shared count is used up and another couldn't be added: closed until a pass adds one.
    st.status.last_error = `the day's log count couldn't be kept ahead of the logs (${st.day.logs} counted): closed until it is`;
    logger.warn('polymarket copy stream: the day\'s log count couldn\'t be kept ahead; closed until it is', { logs: st.day.logs });
    disconnect('the day\'s log count isn\'t being saved');
    reserve(0); // what was counted past the block, saved now, not at the next pass (#206 review)
  } else if (left() < RESERVE() / 2) reserve();
  if (st.day.logs >= env.polymarketCopyStreamDailyLogs && !st.overBudget) {
    st.overBudget = true;
    st.status.last_error = `${st.day.logs} logs today, the day's limit (POLYMARKET_COPY_STREAM_DAILY_LOGS): closed until the next UTC day`;
    logger.warn('polymarket copy stream: the day\'s logs are spent; closed until the next UTC day', { logs: st.day.logs });
    disconnect('the day\'s logs are spent');
  }
  if (log?.removed) { st.counts.removed++; return; }
  const t = log?.topics;
  if (!Array.isArray(t) || String(t[0]).toLowerCase() !== ORDER_FILLED || typeof t[2] !== 'string' || !log.transactionHash) return;
  if (!EXCHANGES.includes(String(log.address || '').toLowerCase())) return;
  const leader = `0x${t[2].slice(-40)}`.toLowerCase();
  if (!st.leaders.has(leader)) return;
  const tx = String(log.transactionHash).toLowerCase();
  due(leader, tx, fillOf(log, tx));
}

/** What a log says filled (null: it can't be read; the Data API then has the say). */
function fillOf(log, tx) {
  try {
    const [side, token, making, taking] = CODER.decode(FILL_DATA, log.data);
    const at = log.blockTimestamp ? Number(BigInt(log.blockTimestamp)) : null; // some nodes add the block's time to its logs
    return {
      key: `${tx}:${String(log.logIndex ?? log.data)}`, tx, side: Number(side), token: token.toString(), making: making.toString(), taking: taking.toString(),
      at: at > 1e9 ? at : Math.floor(Date.now() / 1000),
    };
  } catch { st.counts.unread++; return null; }
}

/**
 * A followed trader's order filled: one read of them, after a short wait for the rest of their fills (a transaction's
 * logs arrive together), and spaced.
 */
function due(leader, tx, fill = null) {
  st.counts.triggers++;
  const d = st.due.get(leader);
  if (d) { d.txs.add(tx); if (fill) d.fills.set(fill.key, fill); return; }
  const x = { txs: new Set([tx]), fills: new Map(fill ? [[fill.key, fill]] : []), timer: null };
  st.due.set(leader, x);
  // Copied from the fill: only the short wait. Else spaced from the trader's last read (each one reads the Data API).
  const gap = fill && env.polymarketCopyFromFills ? 0 : (st.lastRead.get(leader) || 0) + env.polymarketCopyStreamGapMs - Date.now();
  x.timer = setTimeout(() => fire(leader), Math.max(DEBOUNCE_MS, gap));
  x.timer.unref?.();
}

/** The minute's allowance: ms to wait for a read to be allowed (0: now). */
function allowance(now = Date.now()) {
  st.reads = st.reads.filter(t => now - t < 60_000);
  return st.reads.length < env.polymarketCopyStreamReadsPerMinute ? 0 : st.reads[0] + 60_000 - now;
}

function fire(leader) {
  const x = st.due.get(leader);
  if (!x) return;
  const waitMs = st.active >= PARALLEL ? BUSY_RETRY_MS : allowance();
  if (waitMs > 0) {
    if (st.active < PARALLEL) st.counts.waited++;
    x.timer = setTimeout(() => fire(leader), waitMs + (st.active >= PARALLEL ? 0 : 50));
    x.timer.unref?.();
    return;
  }
  st.due.delete(leader);
  st.reads.push(Date.now());
  st.lastRead.set(leader, Date.now());
  st.active++; st.counts.reads++;
  // The copies are sent as the read records them (copy.js: copyBuy and copySell send at once).
  track(Promise.resolve().then(() => (st.leading ? require('./copy').readNow(leader, [...x.txs], { fills: [...x.fills.values()] }) : 0))
    .catch(err => logger.warn('polymarket copy stream: a read failed (the poll reads them)', { leader, error: err.message }))
    .finally(() => { st.active--; }));
}

/* ── Leading and planning ── */

async function lead() {
  if (st.leading) {
    try { await st.lock.query('SELECT 1'); return true; } catch (err) { logger.warn('polymarket copy stream lost its lock: stopping', { error: err.message }); stopAll(); return false; }
  }
  const client = await db.getPool().connect();
  try {
    const { rows: [r] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!r.ok) { client.release(); return false; }
  } catch (err) { client.release(err); throw err; }
  client.on('error', () => stopAll());
  st.lock = client;
  st.leading = true;
  logger.info('polymarket copy stream: leading');
  return true;
}

function stopAll() {
  for (const x of st.due.values()) clearTimeout(x.timer);
  st.due.clear();
  disconnect('stopped');
  const s = st; // this lead's own state, whatever st is by the time the reservation is written
  const restored = s.restored;
  const day = s.day;
  st.leading = false;
  st.restored = false;
  if (!st.lock) { st.next = null; return; }
  const client = st.lock;
  st.lock = null;
  // A reservation still being written is waited for first (#209 review), so what it adds is in what's given back, not
  // counted after it. The lock is held until then; if its connection died, a lead taken meanwhile keeps its own next block.
  (st.reserving || Promise.resolve()).then(() => {
    const next = s.lock ? null : s.next;
    if (!s.lock) s.next = null;
    const settle = restored ? { ...day, next } : null;
    // The block added ahead and unused is given back before the lead is (#206 review): the shared count set to what was
    // counted, on the lock's own connection, queued ahead of the unlock (not the pool's, which a shutdown may be closing).
    // A process that stops without getting here leaves its block counted: the day is at most a block short, never over.
    if (settle) {
      const warn = err => logger.warn('copy stream: the day\'s unused log block not given back on stopping (it stays counted)', { error: err.message });
      cache.settleCount(usageKey(settle.date), 'logs', settle.logs, settle.reserved, USAGE_TTL_S, client).catch(warn);
      if (settle.next && settle.next.date !== settle.date) cache.settleCount(usageKey(settle.next.date), 'logs', 0, settle.next.reserved, USAGE_TTL_S, client).catch(warn);
    }
    client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {}).finally(() => client.release());
  });
}

function stateNow() {
  return {
    written_at: new Date().toISOString(), on: on(), connected: !!st.conn?.status().connected, live: live(),
    live_since: st.liveSince ? new Date(st.liveSince).toISOString() : null, covered: coverage.toState(st.covered), traders: st.leaders.size, filters: st.expected,
    subscribed: st.conn?.status().subscriptions || 0, logs_today: st.day.logs, daily_logs: env.polymarketCopyStreamDailyLogs,
    over_budget: st.overBudget, last_error: st.status.last_error, reconnects: st.conn?.status().reconnects || 0, counts: { ...st.counts },
    worker: `${require('os').hostname()}:${process.pid}`,
  };
}
const publish = async () => {
  await cache.set(STATE_KEY, stateNow(), STATE_TTL_S).catch(() => {});
  // A block added while the feed is open; closed, only what was counted past the last one.
  if (st.restored && (st.conn ? left() < RESERVE() / 2 || !nextReady() : left() < 0)) {
    await reserve(st.conn ? RESERVE() : 0);
  }
};

/**
 * The shared count raised to `ahead` logs past what's counted (at most the day's limit), before they're counted (cache
 * .raiseCount: raised, never lowered, so a leader that counted less can't undo another's). One at a time; a failure is
 * shown and leaves the block as it was (onLog closes the feed when it's used up).
 */
function reserve(ahead = RESERVE()) {
  if (!st.restored) return Promise.resolve();
  if (st.reserving) return st.reserving;
  st.reserving = (async () => {
    const { date, logs, reserved } = st.day;
    const to = Math.min(env.polymarketCopyStreamDailyLogs, logs + ahead);
    if (to > reserved) {
      await cache.raiseCount(usageKey(date), 'logs', to, USAGE_TTL_S);
      if (st.day.date === date) st.day.reserved = Math.max(st.day.reserved, to);
    }
    // The next day's first block, as soon as this day's is added (#206 review): not left to the day's last minutes, so
    // a process held up across midnight finds the new day's block already counted.
    if (ahead && !nextReady()) {
      const next = new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);
      await cache.raiseCount(usageKey(next), 'logs', RESERVE(), USAGE_TTL_S);
      // The day may have turned during the writes (#209 review): a block for what's now today is today's own, never
      // kept as the next day's.
      if (st.day.date === next) st.day.reserved = Math.max(st.day.reserved, RESERVE());
      else if (next > today()) st.next = { date: next, reserved: RESERVE() };
    }
  })().catch(err => { st.status.last_error = `the day's log count couldn't be saved: ${err.message}`; })
    .finally(() => { st.reserving = null; });
  return st.reserving;
}

/** On taking the lead: the day's logs the last leader counted, so its allowance isn't spent twice (and a spent one stays so). */
async function restoreUsage() {
  const date = today();
  const shared = await cache.readCount(usageKey(date), 'logs'); // from the database itself; a failed read throws (below)
  st.next = null;
  if (st.day.date !== date) st.day = { date, logs: 0, reserved: 0 };
  // All the shared count holds is taken as used (a block the last leader added and didn't use included): what this
  // process adds ahead starts from there.
  if (shared > st.day.logs) st.day.logs = shared;
  st.day.reserved = shared;
  if (st.day.logs >= env.polymarketCopyStreamDailyLogs && !st.overBudget) {
    st.overBudget = true;
    st.status.last_error = `${st.day.logs} logs today, the day's limit (POLYMARKET_COPY_STREAM_DAILY_LOGS): closed until the next UTC day`;
  }
  st.restored = true;
}

/** One planning pass, one at a time: who leads, which traders, and the connection. */
function plan() {
  const p = st.plans.then(planOnce);
  st.plans = p.catch(() => {});
  return p;
}
async function planOnce() {
  if (!on() || !env.databaseUrl) { if (st.leading) stopAll(); return { off: true }; }
  if (!(await lead())) return { standby: true };
  // Not before the day's usage is read: on a failed read, nothing is opened this pass (the next one tries again).
  if (!st.restored) {
    try { await restoreUsage(); } catch (err) { st.status.last_error = `the day's log count couldn't be read: ${err.message}`; await publish(); return { usage_unread: true }; }
  }
  if (st.overBudget && st.day.date !== today()) { st.overBudget = false; st.day = newDay(); st.status.last_error = null; }
  if (st.day.date !== today()) st.day = newDay(); // a new day's block is the new day's (reserve() saves the day it's for)
  const { rows } = await db.query(`SELECT DISTINCT leader FROM polymarket_copy_follows WHERE status = 'active'`);
  st.leaders = new Set(rows.map(r => String(r.leader).toLowerCase()).filter(a => /^0x[0-9a-f]{40}$/.test(a)));
  if (!st.leaders.size || st.overBudget) {
    // Nobody to copy, or the day's logs spent: no connection at all.
    disconnect(st.overBudget ? 'the day\'s logs are spent' : 'no trader is followed');
    await publish();
    return { traders: st.leaders.size, over_budget: st.overBudget };
  }
  // Not opened before a block of logs is added to the shared count ahead of them (#206 review).
  if (left() < RESERVE() / 2 || unreadyForTomorrow()) {
    await reserve();
    if (left() <= 0 || unreadyForTomorrow()) {
      disconnect('the day\'s log count isn\'t being saved');
      return { usage_unsaved: true };
    }
    if (/^the (next )?day's log count/.test(st.status.last_error || '')) st.status.last_error = null;
  }
  if (st.conn) {
    const s = st.conn.status();
    if (s.connected && Date.now() - (s.last_message_at || Date.parse(s.since) || 0) >= QUIET_MS) disconnect('the connection went quiet');
  }
  connect();
  const f = filters();
  st.expected = Object.keys(f).length;
  await st.conn.sync(f).catch(err => { st.status.last_error = `not subscribed: ${err.message}`; });
  markLive();
  coverage.update(st.covered, st.leaders, live()); // each trader covered from the pass that subscribed them
  await publish();
  return { traders: st.leaders.size, filters: st.expected, live: live() };
}

/**
 * Since when the feed has been live, in ms (null: it isn't): this instance's own word while it streams, else the
 * streaming instance's state from the shared cache. copy.tick() reads traders covered since then at the backstop's pace.
 */
async function coveredSince(now = Date.now()) {
  if (!on()) return null;
  if (st.leading) return live(now) ? st.liveSince : null;
  const x = await cache.get(STATE_KEY).catch(() => null);
  if (!x || now - Date.parse(x.written_at) > STATE_FRESH_MS || !x.live || !x.live_since) return null;
  return Date.parse(x.live_since);
}

/** Which traders the feed covers, and since when (lib/feedCoverage.js), or null while it isn't live: for copy.tick(). */
async function covering(now = Date.now()) {
  if (!on()) return null;
  if (st.leading) return live(now) ? coverage.view(st.liveSince, [...st.covered]) : null;
  const x = await cache.get(STATE_KEY).catch(() => null);
  if (!x || now - Date.parse(x.written_at) > STATE_FRESH_MS || !x.live || !x.live_since) return null;
  return coverage.fromState(Date.parse(x.live_since), x.covered);
}

/** The trade service's start: plans every 15 seconds (it does nothing while off). */
function start() {
  if (st.timer) return;
  const run = () => plan().catch(err => logger.warn('polymarket copy stream: plan failed', { error: err.message }));
  st.timer = setInterval(run, PLAN_MS);
  st.timer.unref?.();
  run();
}
function halt() {
  clearInterval(st.timer);
  st.timer = null;
  stopAll();
}

/** For the admin panel's health view (the web role reads what the trade service wrote), with the copy delays. */
async function health(now = Date.now()) {
  const name = 'Polymarket copy trading: live fills feed (Polygon logs)';
  const poll = `traders are read every ${env.polymarketCopyPollMs / 1000} seconds`;
  const delays = await require('./copy').delays().catch(() => null);
  const placed = (delays?.placed?.orders ? ` Over 7 days, ${delays.placed.orders} automatic copy order(s) were placed a median ${delays.placed.p50_s} s (90% within ${delays.placed.p90_s} s) after the trader's trade.` : '')
    + (delays?.unconfirmed ? ` ${delays.unconfirmed} trade(s) recorded from their fill in 7 days were never shown by the Data API, so the trader's trade wasn't corroborated: worth a look (polymarket_copy_signals, via 'fill', confirmed_at empty). Copy orders were signed, and so may have been sent, for ${delays.unconfirmed_sent} of them (polymarket_copy_orders, by signal_id).` : '');
  const x = await cache.get(STATE_KEY).catch(() => null);
  // The streaming service's own state first: the web service, which shows this, has no feed URL of its own (a secret
  // kept on the service that streams), so its settings can't say whether the feed is on (#203 review).
  if (!x || now - Date.parse(x.written_at) > 120_000 || !x.on) {
    if (!env.polymarketCopyStream) return { name, state: 'off', delays, note: `POLYMARKET_COPY_STREAM is 'false': ${poll}.` };
    if (!configured() && x?.on !== false) return { name, state: 'not running', delays, note: `No fresh state from the service that streams. Off there unless POLYMARKET_COPY_STREAM_WS is set on it (the provider's wss:// URL, in the environment's secret settings): ${poll}.` };
    return { name, state: x?.on === false ? 'off' : 'not running', delays, note: `No fresh state from the trade service (copy trading may be off): ${poll}.${placed}` };
  }
  if (!x.traders) return { name, state: 'idle', delays, worker: x.worker, note: `Nobody is followed, so there's no connection.${placed}` };
  return {
    name, state: x.live ? 'live' : 'down', delays, worker: x.worker, traders: x.traders, live_since: x.live_since, events: x.counts?.logs ?? null,
    logs_today: x.logs_today, last_written_at: x.written_at,
    note: x.live
      ? `Live since ${x.live_since}: ${x.traders} trader(s) followed; ${x.logs_today} of ${x.daily_logs} logs today; ${x.counts.reads} read(s) of traders since the service started (${x.counts.waited} waited for the per-minute allowance).${placed}`
      : `Not live (${x.last_error || 'connecting'}; ${x.subscribed} of ${x.filters} filters subscribed): ${poll} until it's back.${placed}`,
  };
}

module.exports = {
  ORDER_FILLED, FILL_DATA, EXCHANGES, LOCK_ID, start, halt, plan, health, coveredSince, covering, live, filters, configured,
  _state: () => st, _reset: () => { halt(); st = blank(); }, _drain: () => Promise.all([...st.pending]), _onLog: onLog,
};
