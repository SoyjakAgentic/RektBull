/**
 * The Wallet Tracker, pushed (docs/WALLET_TRACKER.md, "How a trade is seen"): instead of asking every chain for
 * every followed wallet's Transfer events every 5 seconds, the chain pushes them as they happen, over a WebSocket
 * subscription (eth_subscribe "logs") on RektBull's own node, and the tracker reads the chain itself only as a
 * backstop, once a minute.
 *
 * - One connection per chain whose URL is set: RPC_WS_<CHAIN> (Chainstack's WebSocket URL, its key in it, so a secret
 *   in the environment's secret settings, never the repo or chat). Only that: the order triggers' MEME_STREAM_WS_*
 *   are never used, so the tracker never sends the followed wallets to, or bills, their account unless the owner
 *   sets RPC_WS_BASE or RPC_WS_BSC (to the same URL, if that's the account they want).
 * - Two filters per 100 followed wallets (Transfer from them, Transfer to them), every followed wallet with alerts
 *   on, kept equal to the list every 15 seconds.
 * - A pushed Transfer names a transaction. Its receipt (one request) gives every Transfer in it, so a swap is never
 *   read from half its logs, and the same rules as the polling (walletTracker.tradesIn) tell a trade from a
 *   transfer. The trade is recorded once (a trade both pushed and read by the backstop is recorded and alerted once:
 *   wallet_trades' unique key), then the same copy signals and alerts.
 * - The backstop: while a chain's subscriptions are live, the tracker reads it every `backstop_s` (60) seconds from
 *   where it left off, so nothing pushed and lost is missed for long; right after a connection opens (or comes back),
 *   at once, to catch up on what happened while it was down. A chain that isn't streamed (no URL, the connection
 *   down, or the day's budget used) is read every `poll_s` (5) seconds, as before.
 * - A budget: `daily_budget` pushed logs a day across all chains (300,000, about 9 million a month; Chainstack bills
 *   each pushed log as one request). At it, the subscriptions are dropped until the next UTC day and the chains go
 *   back to polling.
 *
 * Runs in the worker (where the tracker runs). One worker instance streams (a Postgres advisory lock); another reads
 * the streaming one's state from the cache to pace its own reads.
 */
const { ethers } = require('ethers');
const env = require('../config/env');
const db = require('../config/db');
const logger = require('../config/logger');
const cache = require('../lib/cache');
const settings = require('../admin/settings');
const evmStream = require('../providers/evmStream');
const rpc = require('../providers/rpc');

const SETTINGS_KEY = 'wallet_stream';
const DEFAULTS = { on: true, daily_budget: 300000, backstop_s: 60, poll_s: 5 };
// The backstop stays at half the tracker's two minutes (MAX_BEHIND_S) at most: further behind, it starts again from the
// newest block, so a backstop read that fails has a minute of retries (every run) before anything is skipped.
const LIMITS = { daily_budget: [1000, 20000000], backstop_s: [10, 60], poll_s: [5, 60] };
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

const PLAN_MS = 15_000;
const LOCK_ID = 727041; // one streamer at a time, held while streaming (each lock's number is its own: test/advisoryLocks.test.js)
const STATE_KEY = 'wallet:stream:state';
const STATE_FRESH_MS = 45_000;
const STATE_TTL_S = 40; // written every 15 s
const SAVE_MS = 5000; // today's count saved this often while leading
const FINAL_SAVE_TRIES = 5; // the count before the lock is let go (then on, every 10 s at most, while the lock holds)
const SAVE_RETRY_MAX_MS = 10_000;
const RECHECK_MS = 5000; // a pass still opening connections this long after it read the setting reads it again
const LOCK_CHECK_MS = 10_000; // the lock's connection, asked if it's still there: no answer by then counts as gone
const SAVE_WRITE_MS = 10_000; // a write of the count with no answer by then counts as failed (it may still land: never lowers)
// A transaction's pushed Transfers arrive together (its block's logs come at once): gathered this long, one receipt for
// all of them. 250 ms where blocks come under a second apart (Base 0.2 s, Arbitrum 0.3 s, BNB Chain 0.45 s, measured
// 20 December 2026), so a trade there isn't held longer than a block or two; 750 ms elsewhere.
const FLUSH_MS = { base: 250, arbitrum: 250, bsc: 250 };
const DEFAULT_FLUSH_MS = 750;
const flushMs = chain => FLUSH_MS[chain] ?? DEFAULT_FLUSH_MS;
const RECEIPT_RETRY_MS = 2000; // a node a moment behind the one that pushed: asked once more at once,
const RETRY_FOR_MS = 120_000; // then again on each plan (every 15 s) for two minutes, besides the backstop
const WALLETS_PER_FILTER = 100;
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const pad32 = a => ethers.zeroPadValue(a, 32).toLowerCase();

// The URL carries the provider's key, so only wss:// (TLS) is used; plain ws:// only to this machine (a local node, no key on the wire).
const usable = u => /^wss:\/\/[^\s]+$/.test(u || '') || /^ws:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[^\s]*)?$/.test(u || '');

/** The WebSocket URL for each EVM chain the tracker reads: RPC_WS_<CHAIN>, set for the tracker itself. */
function urls() {
  const out = {};
  for (const chain of require('./walletTracker').tracked()) {
    const url = String(process.env[`RPC_WS_${chain.toUpperCase()}`] || '').trim();
    if (usable(url)) out[chain] = url;
  }
  return out;
}
const configured = () => Object.keys(urls()).length > 0;

/* ── State ── */

const st = { epoch: 0, halted: false, queue: Promise.resolve(), busy: false, unlocking: Promise.resolve(), saving: Promise.resolve(), conns: {}, expected: {}, catchUp: new Map(), seq: 0, buffers: {}, retry: new Map(), retryMs: RECEIPT_RETRY_MS, saveRetryMs: 500, recheckMs: RECHECK_MS, lockCheckMs: LOCK_CHECK_MS, saveWriteMs: SAVE_WRITE_MS, budget: DEFAULTS.daily_budget, overBudget: false, used: { date: null, n: 0 }, seen: {}, lock: null, leading: false, streamed: false, saved: { date: null, n: 0 }, timer: null, pending: new Set(), wallets: [] };

function track(p) {
  st.pending.add(p);
  p.finally(() => st.pending.delete(p));
  return p;
}

const today = () => new Date().toISOString().slice(0, 10);
const usedKey = date => `wallet:stream:used:${date}`;

/**
 * Today's pushed logs, kept apart from the connections (which count only while they're open) and saved in the
 * shared cache, so switching the stream off and on, a restart or another worker taking over doesn't give the day's
 * budget back. Folds in what each open connection counted since the last time.
 */
function fold() {
  const d = today();
  if (st.used.date !== d) { st.used = { date: d, n: 0 }; st.seen = {}; }
  for (const [chain, c] of Object.entries(st.conns)) {
    const x = c.counts();
    const total = x.date === d ? x.total : 0;
    st.used.n += Math.max(0, total - (st.seen[chain] || 0));
    st.seen[chain] = total;
  }
  return st.used.n;
}
/**
 * Today's count, written to the database itself (a failed write is seen, unlike the cache's best effort), and never
 * lowered: a count already stored for the day that's higher stays. A save is tried every SAVE_MS while leading,
 * however long a plan runs, so an abrupt exit loses what was counted since the last save that went through: about
 * 5 seconds while the database answers, more while writes fail or are slow. Also saved on every plan, and when the
 * stream stops: then the lock is let go only once the count is saved (tried again and again while the lock's own
 * connection holds it; if that connection is gone, so is the lock). Saves run in order, and stopping waits for one
 * under way (the budget's). Only the leader saves: once stopAll() has let go, a late save never touches the next
 * leader's count. Resolves to whether this save went through.
 *
 * The stop's own save goes through the lock's connection (`via`), not the pool. A connection runs its statements one
 * after another, and its session (and so the lock) ends only once the statement under way has, so the lock is let go,
 * unlocked or with its connection closed, only after that write has ended, committed or not: never while it might
 * still land, under a next leader that already read a lower count. (A save through the pool given up on at its
 * deadline can still land late, but with a count no higher than the stop's, which never lowers a stored one.)
 */
async function writeUsed(date, n, via = null) {
  const text = `INSERT INTO cache (key, value, expires_at) VALUES ($1, to_jsonb($2::bigint), now() + interval '2 days')
     ON CONFLICT (key) DO UPDATE SET expires_at = EXCLUDED.expires_at,
       value = CASE WHEN cache.expires_at <= now() THEN EXCLUDED.value
                    ELSE to_jsonb(GREATEST(COALESCE((cache.value #>> '{}')::numeric, 0), $2::numeric)::bigint) END`;
  const values = [usedKey(date), n];
  // No read deadline on the lock's connection: its later statements (a retry, the unlock) wait behind this one.
  if (via) { await via.query(text, values); return; }
  // With a read deadline of its own: past it, the pool closes that connection rather than keep it waiting, so writes
  // that hang never pile up and take the pool's connections from everything else.
  await db.query({ query_timeout: st.saveWriteMs, text, values });
}
function saveUsed({ tries = 1, hold = null } = {}) {
  if (!st.leading || !st.used.date) return st.saving;
  const date = st.used.date, n = st.used.n;
  const attempt = async () => {
    for (let i = 1; ; i++) {
      // Saved meanwhile (a save queued ahead of this one, of the same count): nothing left to write, or to hold for.
      if (st.saved.date === date && st.saved.n >= n) return true;
      try {
        // A hung write never stalls a halt; held, the check below waits behind it, and past its deadline the lock's
        // connection is closed: the lock then goes when that write ends, not before.
        await within(writeUsed(date, n, hold), st.saveWriteMs);
        if (st.saved.date !== date || n > st.saved.n) st.saved = { date, n }; // what the database is known to hold
        return true;
      } catch (err) {
        if (i === tries) logger.warn(hold ? 'wallet stream: today\'s count not saved yet; the lock is kept (no worker streams) until it is' : 'wallet stream: today\'s count not saved', { error: err.message, tries });
        if (i >= tries) {
          // Shutting down (halt): the lock goes with the process's connections. Its own connection gone, the lock went
          // with it. Either way, nothing left to hold.
          if (!hold || st.halted) return false;
          if (!(await within(hold.query('SELECT 1'), st.lockCheckMs).then(() => true, () => false))) return false;
        }
        await wait(Math.min(st.saveRetryMs * i, SAVE_RETRY_MAX_MS));
      }
    }
  };
  const p = st.saving.then(attempt);
  st.saving = p;
  return p;
}
async function loadUsed() {
  const d = today();
  // From the database itself, not this process's in-memory copy, which can be an older count from when it last led.
  const { rows } = await db.query('SELECT value FROM cache WHERE key = $1 AND expires_at > now()', [usedKey(d)]);
  const n = Number(rows[0]?.value) || 0;
  st.used = { date: d, n: Math.max(n, st.used.date === d ? st.used.n : 0) };
  // What the database holds is saved already: only a count above it is owed before the lock is let go.
  if (st.saved.date !== d || n > st.saved.n) st.saved = { date: d, n };
  st.seen = {};
}

/** Two filters per group of wallets: Transfers from them and Transfers to them. */
function filtersFor(wallets) {
  const filters = {};
  for (let i = 0; i < wallets.length; i += WALLETS_PER_FILTER) {
    const group = wallets.slice(i, i + WALLETS_PER_FILTER).map(pad32);
    filters[`out:${i / WALLETS_PER_FILTER}`] = { topics: [TRANSFER, group] };
    filters[`in:${i / WALLETS_PER_FILTER}`] = { topics: [TRANSFER, null, group] };
  }
  return filters;
}

/**
 * One planning pass: who leads, which chains to stream and what to subscribe, and the state for the health view.
 * Passes run one at a time, in order (a pass never overlaps another), and one that the stream was stopped under
 * (the switch, a failed read, the lock lost: stopAll, which moves `epoch` on) opens and subscribes nothing more.
 */
function plan() {
  const p = st.queue.then(planOnce);
  st.queue = p.catch(() => {});
  return p;
}

async function planOnce() {
  if (st.halted) return { off: true }; // halt() came first: a pass queued behind it does nothing
  // Taken before the first wait: a stop while this pass waits (halt, the switch, a failed read) is seen after each one.
  const epoch = st.epoch;
  const stale = () => st.epoch !== epoch || st.halted;
  if (!configured() || !env.databaseUrl) { stopAll(); await publish(); return { off: true }; }
  // The saved setting, read from the database each pass: a worker that just started has no copy of the admin settings
  // yet, and must not stream (send the followed wallets to the provider) on the default while the owner switched it off.
  // If it can't be read, the stream stops (its permission can't be checked) and the pass fails: the tracker polls.
  const readSetting = async () => {
    let saved;
    try { saved = await settings.read(SETTINGS_KEY); } catch (err) { stopAll(); throw err; }
    return { ...DEFAULTS, ...(saved || {}) };
  };
  const switchedOff = x => !x.on || require('../admin/agentStates').isOff('wallet_tracker');
  let s = await readSetting();
  let readAt = Date.now();
  if (stale()) return { stale: true };
  if (switchedOff(s)) { stopAll(); await publish(s); return { off: true }; }
  if (!(await lead())) return { standby: true };
  // Stopped while it took the lock: it lets the lock go again and opens nothing.
  if (stale()) { stopAll(); return { stale: true }; }
  st.wallets = (await require('./walletTracker').walletsWatched()).sort();
  if (st.used.date !== today()) await loadUsed();
  if (stale()) return { stale: true };
  // Over today's budget: no connection at all until tomorrow. Closing the socket ends every subscription at the
  // provider, which an unsubscribe can't promise (one lost or unanswered leaves it billing).
  const overBudget = async () => {
    closeConns();
    await saveUsed();
    await cache.set(STATE_KEY, stateNow(s), STATE_TTL_S).catch(() => {});
    return { chains: [], wallets: st.wallets.length, over_budget: true };
  };
  const budgetFrom = x => { st.budget = x.daily_budget; st.overBudget = st.overBudget || fold() >= x.daily_budget; };
  st.budget = s.daily_budget;
  st.overBudget = fold() >= s.daily_budget;
  if (st.overBudget) return overBudget();
  const filters = !st.wallets.length ? {} : filtersFor(st.wallets);
  const chains = Object.keys(urls());
  for (const chain of chains) {
    // A slow pass (a node slow to answer) doesn't open or subscribe on an old reading of the setting: switched off
    // since, it stops here, and a budget lowered since applies from here.
    if (Date.now() - readAt >= st.recheckMs) {
      s = await readSetting();
      readAt = Date.now();
      if (stale()) return { stale: true };
      if (switchedOff(s)) { stopAll(); await publish(s); return { off: true }; }
      budgetFrom(s);
    }
    // Checked right before each connection, after every wait: stopped meanwhile, or the budget used (a burst while the
    // last one subscribed or the setting was read).
    if (stale()) return { stale: true };
    if (st.overBudget) return overBudget();
    if (!st.conns[chain]) {
      st.streamed = true; // from here this lead may have counted logs: it owes a save before it lets go
      st.conns[chain] = evmStream.connect(chain, urls()[chain], {
        onLog: (key, log) => onLog(chain, log),
        onStatus: x => { if (x.connected) st.catchUp.set(chain, ++st.seq); }, // opened or back: read the chain at once, from where it left off
      });
    }
    st.expected[chain] = Object.keys(filters).length;
    await st.conns[chain].sync(filters);
  }
  if (stale()) return { stale: true };
  if (st.overBudget) return overBudget();
  for (const chain of Object.keys(st.conns)) if (!chains.includes(chain)) { fold(); st.conns[chain].close(); delete st.conns[chain]; delete st.expected[chain]; delete st.seen[chain]; }
  fold(); // what the subscribes just counted too
  await saveUsed();
  // Pushed transactions whose receipt couldn't be read yet: again, for two minutes.
  const again = {};
  for (const [k, since] of st.retry) {
    if (Date.now() - since > RETRY_FOR_MS) { st.retry.delete(k); continue; }
    const [c, hash] = k.split('|');
    if (st.conns[c]) (again[c] ||= []).push(hash);
  }
  for (const [c, hashes] of Object.entries(again)) track(handle(c, hashes).catch(err => logger.warn('wallet stream: pushed trades not handled (the backstop reads them)', { chain: c, error: err.message })));
  // Shorter-lived than STATE_FRESH_MS: another worker's in-memory copy of it is never older than it allows.
  await cache.set(STATE_KEY, stateNow(s), STATE_TTL_S).catch(() => {});
  return { chains, wallets: st.wallets.length, over_budget: st.overBudget };
}

/** A chain's subscriptions are all up: pushed Transfers can be relied on, and the backstop is enough. */
function liveHere(chain) {
  const c = st.conns[chain];
  if (!c || st.overBudget || !st.expected[chain]) return false;
  const x = c.status();
  return !!x.connected && x.subscriptions >= st.expected[chain];
}

/**
 * The state the admin panel and other workers read. It names the chains whose URL is set on this worker (never the
 * URLs), since the web role that shows the panel doesn't hold the worker's secrets.
 */
function stateNow(s = get()) {
  return {
    written_at: new Date().toISOString(), configured: Object.keys(urls()), on: s.on, daily_budget: s.daily_budget, today: st.used.n, over_budget: st.overBudget,
    wallets: st.wallets.length, worker: `${require('os').hostname()}:${process.pid}`,
    chains: Object.fromEntries(Object.entries(st.conns).map(([chain, c]) => [chain, { ...c.status(), today: c.counts().total, live: liveHere(chain), filters: st.expected[chain] || 0 }])),
  };
}

/** Written by a worker that doesn't stream (no URL set, or switched off), so the panel says why. */
const publish = (s = get()) => (env.databaseUrl ? cache.set(STATE_KEY, stateNow(s), STATE_TTL_S).catch(() => {}) : Promise.resolve());

/**
 * How often the tracker should read each chain itself, in seconds: `backstop_s` while it's streamed, `poll_s`
 * otherwise, and 0 (now) right after its connection opened. The streaming instance knows; another reads its state.
 */
async function paces(chains) {
  const s = get();
  const out = Object.fromEntries(chains.map(c => [c, s.poll_s]));
  if (!s.on || !configured()) return out;
  if (st.leading) {
    for (const c of chains) if (st.catchUp.has(c)) out[c] = 0; else if (liveHere(c)) out[c] = s.backstop_s;
    return out;
  }
  const x = await cache.get(STATE_KEY).catch(() => null);
  if (!x || Date.now() - Date.parse(x.written_at) > STATE_FRESH_MS) return out;
  for (const c of chains) if (x.chains?.[c]?.live) out[c] = s.backstop_s;
  return out;
}

/** Which catch-up a read of the chain starting now answers (0 for none): taken before the read, given to read(). */
const mark = chain => st.catchUp.get(chain) || 0;

/**
 * The tracker read the chain itself: the catch-up it started under is done once the chain's subscriptions are up.
 * One asked for while it read (the connection dropped and came back meanwhile) stays, for the next run.
 */
function read(chain, started = mark(chain)) {
  if (started && st.catchUp.get(chain) === started && liveHere(chain)) st.catchUp.delete(chain);
}

/* ── Handling what's pushed ── */

function onLog(chain, log) {
  // The budget, checked on every log (not only each plan): a burst stops the subscriptions as soon as it's used.
  // It's RektBull's own threshold, so a few logs already on their way still arrive; the provider's plan is the hard cap.
  if (!st.overBudget && fold() >= st.budget) {
    st.overBudget = true;
    logger.warn('wallet stream: today\'s budget is used; every chain is read every few seconds until tomorrow', { used: st.used.n, budget: st.budget });
    // After this message is handled: the sockets close, ending every subscription. Unless the stream stopped first
    // (stopAll closed them and saved the count itself).
    const epoch = st.epoch;
    setImmediate(() => { if (st.epoch === epoch) { closeConns(); saveUsed(); } });
    return;
  }
  if (!log || log.removed || !log.transactionHash) return; // a block undone: the backstop reads what's final
  const b = st.buffers[chain] || (st.buffers[chain] = { txs: new Set(), timer: null });
  b.txs.add(String(log.transactionHash).toLowerCase());
  if (b.timer) return;
  b.timer = setTimeout(() => {
    const txs = [...b.txs];
    b.txs.clear(); b.timer = null;
    track(handle(chain, txs).catch(err => logger.warn('wallet stream: pushed trades not handled (the backstop reads them)', { chain, error: err.message })));
  }, flushMs(chain));
  b.timer.unref?.();
}

const wait = ms => new Promise(r => setTimeout(r, ms).unref?.());
const within = (p, ms) => Promise.race([p, wait(ms).then(() => { throw new Error(`no answer in ${ms / 1000} s`); })]);

/** The receipt of a pushed transaction (its every log), asked once more if the node hasn't got it yet. */
async function receiptOf(chain, hash) {
  const ask = () => cache.cached(`tracker:receipt:${chain}:${hash}`, 600, async () => {
    const r = await rpc.evmRpc(chain, 'eth_getTransactionReceipt', [hash]);
    if (!r) throw new Error('no receipt yet');
    return r;
  });
  try { return await ask(); } catch { await wait(st.retryMs); return ask(); }
}

/** The pushed transactions on a chain: their trades read from their receipts, then recorded and alerted. */
async function handle(chain, txs) {
  if (require('../admin/agentStates').isOff('wallet_tracker')) return { trades: 0 };
  const epoch = st.epoch; // the stream stopped meanwhile (switched off, the lock lost): nothing recorded or alerted from here
  const wt = require('./walletTracker');
  const walletSet = new Set(st.wallets);
  // When each was first asked, taken now: a retry still under way when a plan expires its entry never adds it back
  // (nor with a new time), so nothing is asked for longer than RETRY_FOR_MS.
  const firstAsked = new Map(txs.map(hash => [hash, st.retry.get(`${chain}|${hash}`) ?? Date.now()]));
  // A stopped stream's retries were cleared with it (and a new one's may have the same hashes): from a stream that's
  // gone, nothing is asked again or settled.
  const askAgain = hash => {
    const key = `${chain}|${hash}`, since = firstAsked.get(hash);
    if (st.epoch === epoch && !st.retry.has(key) && Date.now() - since <= RETRY_FOR_MS) st.retry.set(key, since);
  };
  const forget = hash => { if (st.epoch === epoch) st.retry.delete(`${chain}|${hash}`); };
  let logs = [];
  const receipts = new Map();
  for (const hash of txs) {
    const r = await receiptOf(chain, hash).catch(err => {
      askAgain(hash);
      logger.warn('wallet stream: receipt not read yet (asked again on the next plans; the backstop reads it too)', { chain, tx: hash, error: err.message });
      return null;
    });
    // Its retry entry (and the time it was first asked) stays until it's settled: reverted, no Transfer in it, or its
    // age checked. So a check that keeps failing doesn't keep the transaction past RETRY_FOR_MS.
    if (r?.status === '0x0') forget(hash);
    if (!r || r.status === '0x0') continue; // reverted: nothing moved
    receipts.set(hash, r);
    for (const l of r.logs || []) if (l.topics?.[0] === TRANSFER) logs.push({ ...l, transactionHash: l.transactionHash || hash, blockNumber: l.blockNumber || r.blockNumber });
  }
  const settled = () => { for (const hash of receipts.keys()) forget(hash); };
  if (!logs.length) { settled(); return { trades: 0 }; }
  if (st.epoch !== epoch) return { trades: 0 };
  // Fresh only, by the tracker's own rule (its reads skip what's over 50 blocks and MAX_BEHIND_S behind): an older
  // transaction isn't a signal (a subscription pushes only new blocks, so it's a provider replaying it), whether
  // recorded before or not. If that can't be checked, the transactions are asked again on the next plans.
  let old;
  try {
    const head = Number(await cache.cached(`tracker:head:${chain}`, 5, () => rpc.evmRpc(chain, 'eth_blockNumber', [])));
    // An answer that isn't a number checks nothing: it's asked again, as a lookup that failed is.
    if (!(Number.isSafeInteger(head) && head > 0) || logs.some(l => !Number.isSafeInteger(Number(l.blockNumber)))) throw new Error('newest block or block number unreadable');
    const far = logs.filter(l => head - Number(l.blockNumber) > 50);
    const pace = far.length ? await wt.secondsPerBlock(chain, head) : 1;
    if (!(pace > 0)) throw new Error('block times unreadable');
    const maxBehind = far.length ? Math.ceil(wt.MAX_BEHIND_S / pace) : Infinity;
    old = new Set(far.filter(l => head - Number(l.blockNumber) > maxBehind).map(l => l.transactionHash));
  } catch (err) {
    for (const hash of receipts.keys()) askAgain(hash);
    logger.warn('wallet stream: pushed transactions not checked for age yet (asked again on the next plans; the backstop reads them too)', { chain, error: err.message });
    return { trades: 0 };
  }
  settled();
  if (old.size) {
    logger.warn('wallet stream: pushed transactions too old to be a signal, left out', { chain, txs: [...old] });
    logs = logs.filter(l => !old.has(l.transactionHash));
    if (!logs.length) return { trades: 0, old: old.size };
  }
  if (st.epoch !== epoch) return { trades: 0 };
  const txOf = hash => cache.cached(`tracker:tx:${chain}:${hash}`, 600, async () => {
    const tx = await rpc.evmRpc(chain, 'eth_getTransactionByHash', [hash]);
    if (!tx) throw new Error('the transaction not found yet'); // not kept as nothing (#272 review)
    return tx;
  });
  const found = await wt.tradesIn(chain, logs, walletSet, txOf, async hash => receipts.get(hash) || receiptOf(chain, hash));
  // Left to the tracker's own reads (its cursor never moved for these), which the leader or the polling still do.
  if (st.epoch !== epoch || require('../admin/agentStates').isOff('wallet_tracker')) return { trades: 0, stopped: true };
  return wt.record(chain, found, wt.alertWindow(), { source: 'stream' });
}

/* ── Leading, starting, stopping ── */

async function lead() {
  if (st.leading) {
    try { await st.lock.query('SELECT 1'); return true; } catch (err) { logger.warn('wallet stream lost its lock: stopping', { error: err.message }); stopAll(); return false; }
  }
  await st.unlocking; // this process's own lock, just let go, is free before it's asked for again
  const client = await db.getPool().connect();
  try {
    const { rows: [r] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!r.ok) { client.release(); return false; }
  } catch (err) { client.release(err); throw err; }
  client.on('error', () => stopAll());
  st.lock = client;
  st.leading = true;
  st.streamed = false;
  // What this day used before (another worker, or before a restart). Unread, it doesn't lead: a count it can't check
  // could reopen subscriptions over the day's budget.
  try { await loadUsed(); } catch (err) { stopAll(); throw err; }
  logger.info('wallet stream: leading (followed wallets\' Transfers pushed over WebSocket)');
  return true;
}

/** Closes every connection (counting what they used first); still leading. */
function closeConns() {
  fold();
  for (const c of Object.values(st.conns)) c.close();
  for (const b of Object.values(st.buffers)) clearTimeout(b.timer);
  st.conns = {}; st.expected = {}; st.buffers = {}; st.seen = {}; st.catchUp.clear(); st.retry.clear();
}

function stopAll() {
  st.epoch++; // a pass under way when the stream stops opens nothing more
  const had = Object.keys(st.conns).length > 0;
  closeConns();
  // Today's count is saved before the lock is let go, so the next leader starts from all of it: tried again until it
  // is, while the lock's connection holds (if that connection is lost, the lock goes with it anyway).
  // Owed by a lead that opened connections, open now or not (the budget may have closed them, its one save failing),
  // and only while it counted more than the database is known to hold: one that never streamed (the lock taken, then
  // the count unreadable), or whose count is already saved, lets go at once (after a save under way).
  const owed = st.streamed && st.used.date && !(st.saved.date === st.used.date && st.saved.n >= st.used.n);
  const saved = st.lock && owed ? saveUsed({ tries: FINAL_SAVE_TRIES, hold: st.lock }) : st.saving;
  // And the shared state says nothing is streamed, so no worker paces its reads on a stream that's gone.
  if (had) cache.set(STATE_KEY, stateNow(), STATE_TTL_S).catch(() => {});
  if (st.lock) {
    const client = st.lock;
    st.lock = null;
    // Unlocked within a deadline, or the connection is closed (which lets the lock go with it), never kept hanging.
    st.unlocking = saved.finally(() => within(client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]), st.lockCheckMs)
      .then(() => client.release(), err => client.release(err)).catch(() => {}));
  }
  st.leading = false;
}

/** The worker's start: plans every 15 seconds (it does nothing until a URL is set). */
function start() {
  if (st.timer) return;
  st.halted = false;
  const run = () => {
    if (st.busy) return; // the last pass is still running (a slow database or node): skipped, not queued up
    st.busy = true;
    plan().catch(err => logger.warn('wallet stream: plan failed', { error: err.message })).finally(() => { st.busy = false; });
  };
  st.timer = setInterval(run, PLAN_MS);
  st.timer.unref?.();
  st.saver = setInterval(() => { if (st.leading) { fold(); saveUsed(); } }, SAVE_MS); // apart from the plans, which can run long
  st.saver.unref?.();
  run();
}
function halt() { st.halted = true; clearInterval(st.timer); clearInterval(st.saver); st.timer = null; st.saver = null; stopAll(); }

/**
 * For the admin panel. The web role reads what the worker wrote: the URLs are the worker's secrets, so whether they're
 * set (and on which chains) comes from the worker's state, and only without one from this process's own.
 */
async function health(now = Date.now()) {
  const name = 'Wallet Tracker: trades pushed over WebSocket';
  const s = get();
  const x = await cache.get(STATE_KEY).catch(() => null);
  const fresh = !!x && now - Date.parse(x.written_at) < 120_000;
  const set = fresh && Array.isArray(x.configured) ? x.configured : Object.keys(urls());
  const base = { name, configured: set.length > 0, configured_chains: set };
  if (!set.length) {
    return { ...base, state: 'not set', note: fresh
      ? 'No RPC_WS_<CHAIN> is set on the worker (a wss:// URL): the tracker reads each chain every few seconds instead.'
      : 'No word from the worker yet, and no RPC_WS_<CHAIN> is set here: the tracker reads each chain every few seconds.' };
  }
  if (!s.on) return { ...base, state: 'off', note: `Switched off in the admin panel: the tracker reads each chain every ${s.poll_s} seconds.` };
  const chains = x?.chains || {};
  if (fresh && x.over_budget) {
    return { ...base, state: 'over budget', today: x.today || 0, budget: s.daily_budget, chains, worker: x.worker || null,
      note: `${(x.today || 0).toLocaleString('en-US')} of today's ${s.daily_budget.toLocaleString('en-US')} pushed logs used. Over budget: every chain is read every few seconds until tomorrow (no connection is open).` };
  }
  const live = fresh && Object.values(chains).some(c => c.connected);
  return {
    ...base, state: live ? 'live' : 'down', today: x?.today || 0, budget: s.daily_budget, chains, worker: x?.worker || null,
    note: live
      ? `${(x.today || 0).toLocaleString('en-US')} of today's ${s.daily_budget.toLocaleString('en-US')} pushed logs used, ${x.wallets} followed wallets.${x.over_budget ? ' Over budget: every chain is read every few seconds until tomorrow.' : ''} ${Object.entries(chains).map(([c, v]) => `${c}: ${v.live ? `live (read itself every ${s.backstop_s} s)` : v.connected ? 'connected, subscribing' : 'down (read every few seconds)'}`).join('; ')}.`
      : 'No fresh state from the worker: the tracker reads each chain every few seconds until the stream is back.',
  };
}

module.exports = {
  DEFAULTS, LIMITS, SETTINGS_KEY, get, check, configured, urls, plan, start, halt, health, paces, mark, read, filtersFor,
  flushMs, _state: st, _drain: async () => { for (const b of Object.values(st.buffers)) if (b.timer) { await wait(DEFAULT_FLUSH_MS + 50); break; } await Promise.all([...st.pending]); }, _stopAll: stopAll,
};
