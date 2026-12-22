/**
 * Following GMX traders, live (docs/GMX.md, "Following traders"): GMX's EventEmitter on Arbitrum logs every position
 * change as an EventLog1 whose topics are the event's name (PositionIncrease, PositionDecrease) and the trader's
 * account. The logs naming a followed trader are pushed here over a WebSocket the moment their block is in, so that
 * trader's positions are read at once (copy.readNow, at that block or later) and their open or close alerted then,
 * within a few seconds, rather than at the next read every GMX_COPY_POLL_MS.
 *
 * - One connection to RPC_WS_ARBITRUM (the provider's wss:// URL for Arbitrum, its key in it: a secret; the same URL the
 *   Wallet Tracker streams Arbitrum on), through providers/evmStream.js. The filters name GMX's EventEmitter (fixed in
 *   gmx/constants.js), EventLog1, the two events and the followed traders' accounts, 100 to a filter: only their
 *   position changes are pushed (each one a billed request). The provider sees which accounts are followed, as it does
 *   for the Wallet Tracker's; GMX isn't told.
 * - A log only starts a read: what's alerted is what GMX's Reader holds, as on the poll (the same signals, deduplicated
 *   the same way, never anything from the log itself). A log from a block that's undone (`removed`) is ignored.
 * - The reads are batched: a trader's logs in one burst, and other traders' in the same DEBOUNCE_MS, are one read (one
 *   call per 25 traders), one at a time, at most GMX_COPY_STREAM_READS_PER_MINUTE.
 * - Past GMX_COPY_STREAM_DAILY_LOGS pushed logs in a UTC day (a very busy trader), it closes until the next.
 * - The poll stays as the backstop (copy.tick): while the feed is live, a trader checked since it went live is read
 *   every GMX_COPY_BACKSTOP_MS instead of every GMX_COPY_POLL_MS. Live: connected, every filter subscribed, and the
 *   connection answering (evmStream asks the node every 4 minutes); it stops counting the moment it drops, goes quiet
 *   (QUIET_MS, when it's opened again) or reaches the day's limit, and every trader is read at the poll's pace until the
 *   feed has been live since their next read.
 * - Runs in the worker (where the poll runs), on while the URL is set, GMX_COPY_STREAM isn't 'false' and GMX is on. One
 *   instance streams (a Postgres advisory lock); its state is in the shared cache for the others' polls and the admin panel.
 */
const { ethers } = require('ethers');
const env = require('../config/env');
const db = require('../config/db');
const logger = require('../config/logger');
const cache = require('../lib/cache');
const coverage = require('../lib/feedCoverage');
const evmStream = require('../providers/evmStream');
const C = require('./constants');

// GMX's EventUtils.EventLogData, as the event's signature spells it.
const DATA = '(((string,address)[],(string,address[])[]),((string,uint256)[],(string,uint256[])[]),((string,int256)[],(string,int256[])[]),((string,bool)[],(string,bool[])[]),((string,bytes32)[],(string,bytes32[])[]),((string,bytes)[],(string,bytes[])[]),((string,string)[],(string,string[])[]))';
const EVENT_LOG1 = ethers.id(`EventLog1(address,string,string,bytes32,${DATA})`);
const EVENTS = ['PositionIncrease', 'PositionDecrease'].map(n => ethers.id(n));
const EMITTER = C.ADDRESSES.eventEmitter;
const LOCK_ID = 727052; // one streamer at a time, held while streaming (each lock's number is its own: test/advisoryLocks.test.js)
const PER_FILTER = 100;
const PLAN_MS = 15_000;
const DEBOUNCE_MS = 300;
const QUIET_MS = 5.5 * 60_000; // evmStream asks the node every 4 minutes: no answer by then, the connection is opened again
const STATE_KEY = 'gmx:copy:stream:state';
const STATE_TTL_S = 40;
// The day's logs, kept past a restart or a change of leader: each instance starts at zero, so without it a new leader
// would get the day's whole allowance again (#203 review). Written with each pass's state, read when leading starts.
const usageKey = date => 'gmx:copy:stream:logs:' + date;
const USAGE_TTL_S = 2 * 86400;
// The shared count is kept ahead of what's counted (#206 review): a block of logs (1% of the day's limit, at least 50) is
// added to it before they're counted, so a leader that stops without saving leaves a count that already holds all it
// used, and at most a block more: however often the lead changes, the day's allowance is never exceeded. With no block
// left the feed closes until one is added. The next day's first block is added too, from the start of each day
// (#206 review), so a process held up across midnight finds the new day's block already counted.
const RESERVE = () => Math.max(50, Math.floor(env.gmxCopyStreamDailyLogs / 100));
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
const blockOf = b => (typeof b === 'string' && /^0x[0-9a-f]+$/i.test(b) ? parseInt(b, 16) : Number.isSafeInteger(b) ? b : null);

const blank = () => ({
  timer: null, lastMinute: null, leading: false, lock: null, conn: null, liveSince: null, expected: 0, leaders: new Set(), covered: new Map(),
  due: new Map(), flushTimer: null, reading: false, reads: [], pending: new Set(), day: { date: today(), logs: 0, reserved: 0 }, next: null, reserving: null, overBudget: false,
  status: { last_error: null }, counts: { logs: 0, removed: 0, triggers: 0, reads: 0, waited: 0, signals: 0 }, plans: Promise.resolve(),
});
let st = blank();

const track = p => { st.pending.add(p); p.finally(() => st.pending.delete(p)); return p; };
const configured = () => env.gmxCopyStream && usable(env.gmxCopyStreamWs);
const on = () => configured() && !require('./copy').whyOff();

/** The subscriptions for the followed traders: EventLog1 from GMX's EventEmitter, a position event, the trader's account. */
function filters(leaders = [...st.leaders]) {
  const out = {};
  const sorted = [...leaders].sort();
  for (let i = 0; i < sorted.length; i += PER_FILTER) {
    out[`positions:${i / PER_FILTER}`] = { address: EMITTER, topics: [EVENT_LOG1, EVENTS, sorted.slice(i, i + PER_FILTER).map(pad32)] };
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
  if (live()) { if (!st.liveSince) { st.liveSince = Date.now(); logger.info('gmx copy stream: live', { traders: st.leaders.size }); } } else if (st.liveSince) {
    st.liveSince = null;
    logger.warn('gmx copy stream: not live; traders are read at the poll\'s pace until it\'s back');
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
  logger.warn(late ? 'gmx copy stream: held up past midnight with no block saved for the new day; closed until one is'
    : 'gmx copy stream: the next day\'s log count couldn\'t be kept ahead; closed over midnight');
  disconnect('the next day\'s log count isn\'t being saved');
}

function connect() {
  if (st.conn) return;
  armLastMinute();
  st.conn = evmStream.connect('arbitrum', env.gmxCopyStreamWs, {
    onLog: (key, log) => onLog(log),
    onStatus: x => { if (!x.connected) { st.status.last_error = x.last_error || 'the connection closed'; markLive(); } },
  });
}
function disconnect(why) {
  if (!st.conn) return;
  if (st.liveSince) logger.warn(`gmx copy stream: ${why}; traders are read at the poll's pace until it's back`);
  st.conn.close();
  clearTimeout(st.lastMinute); st.lastMinute = null;
  st.conn = null; st.liveSince = null; st.expected = 0; st.covered.clear();
}

/* ── Logs → reads ── */

function onLog(log) {
  if (st.day.date !== today()) st.day = newDay();
  st.day.logs++; st.counts.logs++;
  if (unreadyForTomorrow() && st.conn) {
    closeForMidnight();
  } else if (left() <= 0 && st.conn) {
    // The block added to the shared count is used up and another couldn't be added: closed until a pass adds one.
    st.status.last_error = `the day's log count couldn't be kept ahead of the logs (${st.day.logs} counted): closed until it is`;
    logger.warn('gmx copy stream: the day\'s log count couldn\'t be kept ahead; closed until it is', { logs: st.day.logs });
    disconnect('the day\'s log count isn\'t being saved');
    reserve(0); // what was counted past the block, saved now, not at the next pass (#206 review)
  } else if (left() < RESERVE() / 2) reserve();
  if (st.day.logs >= env.gmxCopyStreamDailyLogs && !st.overBudget) {
    st.overBudget = true;
    st.status.last_error = `${st.day.logs} logs today, the day's limit (GMX_COPY_STREAM_DAILY_LOGS): closed until the next UTC day`;
    logger.warn('gmx copy stream: the day\'s logs are spent; closed until the next UTC day', { logs: st.day.logs });
    disconnect('the day\'s logs are spent');
  }
  if (log?.removed) { st.counts.removed++; return; }
  const t = log?.topics;
  if (!Array.isArray(t) || String(t[0]).toLowerCase() !== EVENT_LOG1 || !EVENTS.includes(String(t[1]).toLowerCase()) || typeof t[2] !== 'string') return;
  if (String(log.address || '').toLowerCase() !== EMITTER) return;
  const block = blockOf(log.blockNumber);
  if (!block) return;
  const leader = `0x${t[2].slice(-40)}`.toLowerCase();
  if (st.leaders.has(leader)) due(leader, block);
}

/** A followed trader's position changed in `block`: a read of them (with whoever else is due) DEBOUNCE_MS on. */
function due(leader, block) {
  st.counts.triggers++;
  st.due.set(leader, Math.max(st.due.get(leader) || 0, block));
  if (!st.flushTimer && !st.reading) schedule(DEBOUNCE_MS);
}
function schedule(ms) {
  clearTimeout(st.flushTimer);
  st.flushTimer = setTimeout(flush, ms);
  st.flushTimer.unref?.();
}

/** The minute's allowance: ms to wait for a read to be allowed (0: now). */
function allowance(now = Date.now()) {
  st.reads = st.reads.filter(t => now - t < 60_000);
  return st.reads.length < env.gmxCopyStreamReadsPerMinute ? 0 : st.reads[0] + 60_000 - now;
}

/** Reads every trader due, in one go, then any that came due meanwhile. One read at a time. */
function flush() {
  st.flushTimer = null;
  if (st.reading || !st.due.size) return;
  const waitMs = allowance();
  if (waitMs > 0) { st.counts.waited++; schedule(waitMs + 50); return; }
  const batch = st.due;
  st.due = new Map();
  st.reads.push(Date.now());
  st.reading = true; st.counts.reads++;
  track(Promise.resolve().then(() => (st.leading ? require('./copy').readNow(batch) : []))
    .then(found => { st.counts.signals += found.length; })
    .catch(err => logger.warn('gmx copy stream: a read failed (the poll reads them)', { traders: batch.size, error: err.message }))
    .finally(() => { st.reading = false; if (st.due.size) schedule(DEBOUNCE_MS); }));
}

/* ── Leading and planning ── */

async function lead() {
  if (st.leading) {
    try { await st.lock.query('SELECT 1'); return true; } catch (err) { logger.warn('gmx copy stream lost its lock: stopping', { error: err.message }); stopAll(); return false; }
  }
  const client = await db.getPool().connect();
  try {
    const { rows: [r] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!r.ok) { client.release(); return false; }
  } catch (err) { client.release(err); throw err; }
  client.on('error', () => stopAll());
  st.lock = client;
  st.leading = true;
  logger.info('gmx copy stream: leading');
  return true;
}

function stopAll() {
  clearTimeout(st.flushTimer);
  st.flushTimer = null;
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
    subscribed: st.conn?.status().subscriptions || 0, logs_today: st.day.logs, daily_logs: env.gmxCopyStreamDailyLogs,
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
    const to = Math.min(env.gmxCopyStreamDailyLogs, logs + ahead);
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
  if (st.day.logs >= env.gmxCopyStreamDailyLogs && !st.overBudget) {
    st.overBudget = true;
    st.status.last_error = `${st.day.logs} logs today, the day's limit (GMX_COPY_STREAM_DAILY_LOGS): closed until the next UTC day`;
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
  const { rows } = await db.query(`SELECT DISTINCT leader FROM gmx_copy_follows WHERE status = 'active'`);
  st.leaders = new Set(rows.map(r => String(r.leader).toLowerCase()).filter(a => /^0x[0-9a-f]{40}$/.test(a)));
  if (!st.leaders.size || st.overBudget) {
    // Nobody followed, or the day's logs spent: no connection at all.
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
 * streaming instance's state from the shared cache. copy.tick() reads traders checked since then at the backstop's pace.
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

/** The worker's start: plans every 15 seconds (it does nothing while off). */
function start() {
  if (st.timer) return;
  const run = () => plan().catch(err => logger.warn('gmx copy stream: plan failed', { error: err.message }));
  st.timer = setInterval(run, PLAN_MS);
  st.timer.unref?.();
  run();
}
function halt() {
  clearInterval(st.timer);
  st.timer = null;
  stopAll();
}

/** For the admin panel's health view (the web role reads what the worker wrote), with how soon opens were seen. */
async function health(now = Date.now()) {
  const name = 'GMX traders followed: live position feed (Arbitrum logs)';
  const poll = `traders are read every ${env.gmxCopyPollMs / 1000} seconds`;
  const delays = await require('./copy').delays().catch(() => null);
  const feed = delays?.seen?.find(x => x.via === 'feed');
  const seen = feed?.signals ? ` Over 7 days, ${feed.signals} open(s) seen by the feed a median ${feed.p50_s} s (90% within ${feed.p90_s} s) after the trader's open.` : '';
  const x = await cache.get(STATE_KEY).catch(() => null);
  // The streaming service's own state first: the web service, which shows this, has no feed URL of its own (a secret
  // kept on the service that streams), so its settings can't say whether the feed is on (#203 review).
  if (!x || now - Date.parse(x.written_at) > 120_000 || !x.on) {
    if (!env.gmxCopyStream) return { name, state: 'off', delays, note: `GMX_COPY_STREAM is 'false': ${poll}.` };
    if (!configured() && x?.on !== false) return { name, state: 'not running', delays, note: `No fresh state from the service that streams. Off there unless RPC_WS_ARBITRUM is set on it (the provider's wss:// URL, in the environment's secret settings): ${poll}.` };
    return { name, state: x?.on === false ? 'off' : 'not running', delays, note: `No fresh state from the worker (GMX may be off): ${poll}.${seen}` };
  }
  if (!x.traders) return { name, state: 'idle', delays, worker: x.worker, note: `Nobody is followed, so there's no connection.${seen}` };
  return {
    name, state: x.live ? 'live' : 'down', delays, worker: x.worker, traders: x.traders, live_since: x.live_since, events: x.counts?.logs ?? null,
    logs_today: x.logs_today, last_written_at: x.written_at,
    note: x.live
      ? `Live since ${x.live_since}: ${x.traders} trader(s) followed; ${x.logs_today} of ${x.daily_logs} logs today; ${x.counts.reads} read(s) since the worker started (${x.counts.waited} waited for the per-minute allowance).${seen}`
      : `Not live (${x.last_error || 'connecting'}; ${x.subscribed} of ${x.filters} filters subscribed): ${poll} until it's back.${seen}`,
  };
}

module.exports = {
  EVENT_LOG1, EVENTS, EMITTER, LOCK_ID, start, halt, plan, health, coveredSince, covering, live, filters, configured,
  _state: () => st, _reset: () => { halt(); st = blank(); }, _drain: () => Promise.all([...st.pending]), _onLog: onLog,
};
