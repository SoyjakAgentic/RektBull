/**
 * Copy trading's trades feed (docs/HYPERLIQUID.md, "Copy trading"): Hyperliquid's public WebSocket pushes every trade
 * in a market, each naming its buyer and seller (`users`). When one of them is a trader someone copies, that trader's
 * positions are read at once (copy.readNow) and the copies' orders sent at once (auto.sendNow, on Hyperliquid and on
 * Aster), rather than at the next poll: a copy goes out about a second or two after the trader's trade, not 15 to 30.
 *
 * - Public data only. The subscriptions name markets, never traders: Hyperliquid isn't told whom RektBull follows (its
 *   per-user feeds would be, and allow only 10 users per IP). Which trades matter is decided here, against the follows.
 * - One connection (wss://api.hyperliquid.xyz/ws, or the testnet's with HL_NETWORK), one `trades` subscription per
 *   market copying can open: Hyperliquid's own perps (not delisted) and the HIP-3 dexes automatic trading opens on
 *   (HL_AUTO_HIP3_DEXES, as copy.js reads them). Only markets Hyperliquid lists are subscribed: the list is read every
 *   5 minutes. At most MAX_SUBSCRIPTIONS (Hyperliquid allows 1,000 per IP).
 * - A subscription's first message is a snapshot of recent trades, skipped; so is any trade older than STALE_TRADE_MS
 *   (the poll's backstop reads those).
 * - The feed's reads are spaced: one trader at most every HL_COPY_STREAM_GAP_MS (a trader's burst of fills is one
 *   read, DEBOUNCE_MS after the first), and HL_COPY_STREAM_READS_PER_MINUTE in all (a read is weight 2 to 4 of the
 *   1,200 a minute Hyperliquid allows per IP: docs/COST_LIMITS.md). Past that, a read waits its turn.
 * - The poll stays as the backstop (copy.tick): while the feed is live, a trader it has covered since their last read
 *   is read every HL_COPY_BACKSTOP_MS instead of every HL_COPY_POLL_MS. The feed counts as live once every
 *   subscription is confirmed, and stops counting the moment the connection drops or goes quiet (no message for
 *   QUIET_MS, when it's closed and opened again): every trader is then read at the poll's pace until the feed has been
 *   live since their next read.
 * - Runs in the trade service, on while HL_COPY_STREAM isn't 'false' and copying is on for either venue. One instance
 *   streams (a Postgres advisory lock); its state is in the shared cache for the others' polls and the admin panel.
 */
const env = require('../config/env');
const db = require('../config/db');
const logger = require('../config/logger');
const cache = require('../lib/cache');
const coverage = require('../lib/feedCoverage');
const usage = require('../providers/usage');
const hl = require('../providers/hyperliquid');

const URLS = { mainnet: 'wss://api.hyperliquid.xyz/ws', testnet: 'wss://api.hyperliquid-testnet.xyz/ws' };
const LOCK_ID = 727042; // one streamer at a time, held while streaming (each lock's number is its own: test/advisoryLocks.test.js)
const PLAN_MS = 15_000;
const MARKETS_MS = 5 * 60_000;
const MAX_SUBSCRIPTIONS = 900;
const STALE_TRADE_MS = 10_000;
const SNAPSHOT_MS = 2000; // a subscription's first message this soon after it's confirmed is its snapshot
const DEBOUNCE_MS = 300;
const SEND_WAIT_MS = 10_000;
const PING_MS = 30_000; // Hyperliquid closes a connection that sends nothing for a minute
const QUIET_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;
const STATE_KEY = 'hl:copy:stream:state';
const STATE_TTL_S = 40;
const STATE_FRESH_MS = 45_000;
const FLUSH_MS = 60_000;
const PROVIDER = 'hyperliquid-ws';

let makeSocket = url => new WebSocket(url);

const blank = () => ({
  timer: null, leading: false, lock: null, ws: null, connected: false, liveSince: null, backoff: 1000, reconnect: null, ping: null,
  coins: [], coinsAt: 0, subscribed: new Set(), confirmed: new Map(), leaders: new Set(), covered: new Map(), lastRead: new Map(), due: new Map(),
  reads: [], queue: Promise.resolve(), sending: null, sendAgain: false, pending: new Set(), status: { since: null, last_message_at: null, last_error: null, reconnects: 0 },
  counts: { messages: 0, trades: 0, triggers: 0, reads: 0, waited: 0 }, unflushed: 0, flusher: null, plans: Promise.resolve(),
});
let st = blank();

const track = p => { st.pending.add(p); p.finally(() => st.pending.delete(p)); return p; };
const on = () => env.hlCopyStream && !(require('./copy').whyOff('hyperliquid') && require('./copy').whyOff('aster'));

/* ── The markets: Hyperliquid's own perps and the HIP-3 dexes copying reads ── */

async function coins() {
  const markets = require('./markets');
  const main = (await markets.markets({ ms: 60_000 })).filter(m => !m.delisted).map(m => m.coin);
  const dexes = env.hlAutoHip3Dexes.filter(d => env.hlHip3Dexes.includes(d));
  let extra = [];
  if (dexes.length) {
    // A dex whose markets couldn't be read now (the whole read, or that dex's own, `unread`) keeps what was subscribed
    // for it, rather than being dropped; a dex read now gets exactly its markets (#203 review).
    const h = await markets.hip3({ ms: 60_000 }).catch(() => null);
    const unread = new Set(h ? h.dexes.filter(d => d.unread).map(d => d.name) : dexes);
    const dexOf = c => String(c).split(':')[0];
    extra = [
      ...(h ? h.markets.filter(m => !m.delisted && dexes.includes(dexOf(m.coin)) && !unread.has(dexOf(m.coin))).map(m => m.coin) : []),
      ...st.coins.filter(c => c.includes(':') && unread.has(dexOf(c))),
    ];
  }
  return [...new Set([...main, ...extra])].slice(0, MAX_SUBSCRIPTIONS);
}

/* ── The connection ── */

function send(m) {
  if (st.ws && st.ws.readyState === 1) { st.ws.send(JSON.stringify(m)); return true; }
  return false;
}
const sub = (method, coin) => send({ method, subscription: { type: 'trades', coin } });

/** Live: connected, every wanted market's subscription confirmed, and messages arriving. */
function live(now = Date.now()) {
  return !!(st.connected && st.coins.length && st.coins.every(c => st.confirmed.has(c)) && now - (st.status.last_message_at || 0) < QUIET_MS);
}
function markLive() {
  if (!st.liveSince && live()) { st.liveSince = Date.now(); logger.info('hyperliquid copy stream: live', { markets: st.coins.length }); }
}

/** Makes the subscriptions match the markets wanted. */
function syncSubs() {
  if (!st.connected) return;
  const want = new Set(st.coins);
  for (const c of [...st.subscribed]) if (!want.has(c)) { sub('unsubscribe', c); st.subscribed.delete(c); st.confirmed.delete(c); }
  for (const c of st.coins) if (!st.subscribed.has(c) && sub('subscribe', c)) st.subscribed.add(c);
}

function open() {
  if (!st.leading || st.ws) return;
  let ws;
  try { ws = makeSocket(URLS[hl.network()]); } catch (err) { st.status.last_error = err.message; return later(); }
  st.ws = ws;
  ws.onopen = () => {
    if (st.ws !== ws) return;
    st.connected = true; st.backoff = 1000; st.status.since = new Date().toISOString(); st.status.last_error = null; st.status.last_message_at = Date.now();
    st.subscribed.clear(); st.confirmed.clear();
    syncSubs();
  };
  ws.onmessage = ev => {
    if (st.ws !== ws) return;
    const now = Date.now();
    st.status.last_message_at = now;
    st.counts.messages++; st.unflushed++;
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
    if (m.channel === 'subscriptionResponse') {
      const c = m.data?.subscription?.coin;
      if (m.data?.method === 'subscribe' && st.subscribed.has(c)) { st.confirmed.set(c, now); markLive(); }
      return;
    }
    if (m.channel === 'error') { st.status.last_error = String(m.data).slice(0, 300); return; }
    if (m.channel !== 'trades' || !Array.isArray(m.data) || !m.data.length) return;
    const c = m.data[0]?.coin;
    const at = st.confirmed.get(c);
    if (at && at > 0) {
      st.confirmed.set(c, -at); // its first message: the snapshot, when it comes right after the confirmation
      if (now - at < SNAPSHOT_MS) return;
    }
    for (const t of m.data) onTrade(t, now);
  };
  ws.onerror = ev => { if (st.ws === ws) st.status.last_error = ev?.message || 'connection error'; };
  ws.onclose = () => {
    if (st.ws !== ws) return;
    closed('the connection closed');
    later();
  };
}
function closed(why) {
  if (st.liveSince) logger.warn(`hyperliquid copy stream: ${why}; traders are read at the poll's pace until it's back`);
  const ws = st.ws;
  st.ws = null; st.connected = false; st.liveSince = null; st.covered.clear();
  st.subscribed.clear(); st.confirmed.clear();
  try { ws?.close(); } catch { /* closing anyway */ }
}
function later() {
  if (!st.leading) return;
  clearTimeout(st.reconnect);
  st.reconnect = setTimeout(() => { st.reconnect = null; st.status.reconnects++; open(); }, st.backoff);
  st.reconnect.unref?.();
  st.backoff = Math.min(MAX_BACKOFF_MS, st.backoff * 2);
}

/* ── Trades → reads → orders ── */

function onTrade(t, now = Date.now()) {
  st.counts.trades++;
  const time = Number(t?.time);
  if (!Array.isArray(t?.users) || !(time > 0) || now - time > STALE_TRADE_MS) return;
  for (const u of t.users) {
    const leader = String(u).toLowerCase();
    if (st.leaders.has(leader)) due(leader, t.coin, time);
  }
}

/** A followed trader traded: one read of them, after a short wait for the rest of their fills, and spaced. */
function due(leader, coin, time) {
  st.counts.triggers++;
  const d = st.due.get(leader);
  if (d) { if (!d.times.has(coin) || d.times.get(coin) > time) d.times.set(coin, time); return; }
  const x = { times: new Map([[coin, time]]), timer: null };
  st.due.set(leader, x);
  const gap = (st.lastRead.get(leader) || 0) + env.hlCopyStreamGapMs - Date.now();
  x.timer = setTimeout(() => fire(leader), Math.max(DEBOUNCE_MS, gap));
  x.timer.unref?.();
}

/** Reads one minute's allowance: ms to wait for a read to be allowed (0: now). */
function allowance(now = Date.now()) {
  st.reads = st.reads.filter(t => now - t < 60_000);
  return st.reads.length < env.hlCopyStreamReadsPerMinute ? 0 : st.reads[0] + 60_000 - now;
}

function fire(leader) {
  const x = st.due.get(leader);
  if (!x) return;
  const waitMs = allowance();
  if (waitMs > 0) {
    st.counts.waited++;
    x.timer = setTimeout(() => fire(leader), waitMs + 50);
    x.timer.unref?.();
    return;
  }
  st.due.delete(leader);
  st.reads.push(Date.now());
  st.lastRead.set(leader, Date.now());
  // One read at a time: the trader's positions, then the copies' orders, sent without waiting for the next read.
  const p = st.queue.then(async () => {
    if (!st.leading) return;
    st.counts.reads++;
    const read = await require('./copy').readNow(leader, x.times).catch(err => { logger.warn('hyperliquid copy stream: a read failed (the poll reads them)', { leader, error: err.message }); return false; });
    if (read) sendOrders();
  });
  st.queue = p.catch(() => {});
  track(p);
}

/** The copies just queued, sent now on both venues. One send at a time; one more after it if asked meanwhile. */
function sendOrders() {
  if (st.sending) { st.sendAgain = true; return st.sending; }
  st.sending = track((async () => {
    do {
      st.sendAgain = false;
      // A trade pass that holds the sender may have picked its orders before these were queued: waited for, up to 10 s.
      await require('./auto').sendNow({ waitMs: SEND_WAIT_MS }).catch(err => logger.warn('hyperliquid copy stream: orders not sent now (the trade pass sends them)', { error: err.message }));
      await require('../aster/auto').sendNow({ waitMs: SEND_WAIT_MS }).catch(err => logger.warn('hyperliquid copy stream: Aster orders not sent now (the trade pass sends them)', { error: err.message }));
    } while (st.sendAgain);
  })().finally(() => { st.sending = null; }));
  return st.sending;
}

/* ── Leading and planning ── */

async function lead() {
  if (st.leading) {
    try { await st.lock.query('SELECT 1'); return true; } catch (err) { logger.warn('hyperliquid copy stream lost its lock: stopping', { error: err.message }); stopAll(); return false; }
  }
  const client = await db.getPool().connect();
  try {
    const { rows: [r] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!r.ok) { client.release(); return false; }
  } catch (err) { client.release(err); throw err; }
  client.on('error', () => stopAll());
  st.lock = client;
  st.leading = true;
  logger.info('hyperliquid copy stream: leading');
  return true;
}

function stopAll() {
  clearTimeout(st.reconnect); st.reconnect = null;
  for (const x of st.due.values()) clearTimeout(x.timer);
  st.due.clear();
  closed('stopped');
  st.leading = false;
  if (st.lock) {
    const client = st.lock;
    st.lock = null;
    client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {}).finally(() => client.release());
  }
}

function stateNow() {
  return {
    written_at: new Date().toISOString(), on: on(), connected: st.connected, live: live(), live_since: st.liveSince ? new Date(st.liveSince).toISOString() : null, covered: coverage.toState(st.covered),
    markets: st.coins.length, confirmed: st.confirmed.size, traders: st.leaders.size, ...st.status, counts: { ...st.counts },
    worker: `${require('os').hostname()}:${process.pid}`,
  };
}
const publish = () => cache.set(STATE_KEY, stateNow(), STATE_TTL_S).catch(() => {});

/** One planning pass, one at a time: who leads, which traders and markets, and the connection. */
function plan() {
  const p = st.plans.then(planOnce);
  st.plans = p.catch(() => {});
  return p;
}
async function planOnce() {
  if (!on() || !env.databaseUrl) { if (st.leading) stopAll(); return { off: true }; }
  if (!(await lead())) return { standby: true };
  const { rows } = await db.query(`SELECT DISTINCT leader FROM hl_copy_follows WHERE status = 'active'`);
  st.leaders = new Set(rows.map(r => String(r.leader).toLowerCase()));
  if (!st.leaders.size) {
    // Nobody to copy: no connection at all.
    if (st.ws) closed('no trader is followed');
    await publish();
    return { traders: 0 };
  }
  if (!st.coins.length || Date.now() - st.coinsAt > MARKETS_MS) {
    try {
      const list = await coins();
      if (list.length) { st.coins = list; st.coinsAt = Date.now(); }
    } catch (err) {
      st.status.last_error = `the market list couldn't be read: ${err.message}`;
      if (!st.coins.length) { await publish(); return { markets: 0 }; }
    }
  }
  if (st.ws && st.connected && Date.now() - (st.status.last_message_at || 0) >= QUIET_MS) { closed('no message for a minute'); later(); }
  if (!st.ws && !st.reconnect) open();
  else if (!st.ws) { /* reconnecting */ } else syncSubs();
  // A subscription not confirmed after a pass is asked for again.
  if (st.connected) for (const c of st.coins) if (st.subscribed.has(c) && !st.confirmed.has(c)) sub('subscribe', c);
  markLive();
  coverage.update(st.covered, st.leaders, live()); // each trader covered from the pass that took them in
  await publish();
  return { traders: st.leaders.size, markets: st.coins.length, live: live() };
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
  const run = () => plan().catch(err => logger.warn('hyperliquid copy stream: plan failed', { error: err.message }));
  st.timer = setInterval(run, PLAN_MS);
  st.timer.unref?.();
  st.ping = setInterval(() => { if (st.connected) send({ method: 'ping' }); }, PING_MS);
  st.ping.unref?.();
  st.flusher = setInterval(() => { const n = st.unflushed; st.unflushed = 0; usage.add(PROVIDER, n); }, FLUSH_MS);
  st.flusher.unref?.();
  run();
}
function halt() {
  clearInterval(st.timer); clearInterval(st.ping); clearInterval(st.flusher);
  st.timer = st.ping = st.flusher = null;
  usage.add(PROVIDER, st.unflushed); st.unflushed = 0;
  stopAll();
}

/** For the admin panel's health view (the web role reads what the trade service wrote), with the copy delays. */
async function health(now = Date.now()) {
  const name = 'Hyperliquid copy trading: live trades feed (WebSocket)';
  if (!env.hlCopyStream) return { name, state: 'off', note: `HL_COPY_STREAM is 'false': traders are read every ${env.hlCopyPollMs / 1000} seconds.` };
  const delays = await require('./copy').delays().catch(() => null);
  const placed = delays?.placed?.orders ? ` Over 7 days, ${delays.placed.orders} copy order(s) answered a median ${delays.placed.p50_s} s (90% within ${delays.placed.p90_s} s) after the trader's trade.` : '';
  const x = await cache.get(STATE_KEY).catch(() => null);
  if (!x || now - Date.parse(x.written_at) > 120_000 || !x.on) {
    return { name, state: x?.on === false ? 'off' : 'not running', delays, note: `No fresh state from the trade service (copy trading may be off, or nobody is followed yet): traders are read every ${env.hlCopyPollMs / 1000} seconds.${placed}` };
  }
  if (!x.traders) return { name, state: 'idle', delays, worker: x.worker, note: `Nobody is followed, so there's no connection.${placed}` };
  return {
    name, state: x.live ? 'live' : 'down', delays, worker: x.worker, markets: x.markets, traders: x.traders, live_since: x.live_since,
    events: x.counts?.trades ?? null, last_written_at: x.written_at,
    note: x.live
      ? `Live since ${x.live_since}: ${x.markets} markets, ${x.traders} trader(s) followed; ${x.counts.reads} read(s) of traders since the service started (${x.counts.waited} waited for the per-minute allowance).${placed}`
      : `Not live (${x.last_error || 'connecting'}; ${x.confirmed} of ${x.markets} markets subscribed): traders are read every ${env.hlCopyPollMs / 1000} seconds until it's back.${placed}`,
  };
}

module.exports = {
  URLS, LOCK_ID, start, halt, plan, health, coveredSince, covering, live,
  _state: () => st, _reset: () => { halt(); st = blank(); }, _drain: () => Promise.all([...st.pending]), _onTrade: onTrade, _open: open, _coins: () => coins(),
  _setSocket: fn => { makeSocket = fn || (url => new WebSocket(url)); },
};
