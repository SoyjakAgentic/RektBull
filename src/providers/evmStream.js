/**
 * Event logs pushed over a WebSocket (eth_subscribe "logs"), one connection per
 * chain, for trade/memeStream.js (MEME_STREAM_WS_BASE, MEME_STREAM_WS_BSC) and the
 * Wallet Tracker (services/walletStream.js, RPC_WS_<CHAIN>). The URL is the
 * provider's WebSocket endpoint (Chainstack's, with its key in the URL), in the
 * environment's secret settings, never the repo or chat.
 *
 * - sync(filters) keeps the live subscriptions equal to `filters` ({ key: filter }):
 *   new keys are subscribed, missing ones unsubscribed, unchanged ones left alone, one sync at a time. An
 *   unsubscribe the provider doesn't confirm, or a subscribe it doesn't answer, closes the connection, which comes
 *   back with only what's wanted.
 * - Reconnects by itself (1 s, doubling to 30 s) and subscribes everything again.
 *   Nothing is replayed: the trade service's polling covers what happened meanwhile.
 * - Asks eth_chainId every 4 minutes: Chainstack closes a connection idle for an hour.
 * - Counts what the provider bills: each subscribe, and each pushed log (Chainstack: one
 *   request each). Per key and per UTC day, flushed to provider_usage every minute.
 */
const logger = require('../config/logger');
const usage = require('./usage');

const KEEPALIVE_MS = 4 * 60_000;
const FLUSH_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;
let requestMs = 15_000; // a request with no answer by then has failed (its answer may still come: see subscribe)

let makeSocket = url => new WebSocket(url); // Node 22's own WebSocket

const hostOf = url => { try { return new URL(url).hostname; } catch { return 'ws'; } };
const today = () => new Date().toISOString().slice(0, 10);

/**
 * A connection for one chain. onLog(key, log) gets each pushed log with the key of the filter it matched.
 * Returns { sync, close, status, counts }.
 */
function connect(chain, url, { onLog, onStatus = () => {} } = {}) {
  const provider = `ws:${hostOf(url)}`;
  let ws = null;
  let closed = false;
  let backoff = 1000;
  let nextId = 1;
  let reconnectTimer = null;
  const pending = new Map(); // request id -> { resolve, reject }
  const wanted = new Map(); // key -> filter (what sync asked for)
  const live = new Map(); // key -> { id: subscription id, filter }
  const byId = new Map(); // subscription id -> key
  const status = { chain, provider, connected: false, since: null, last_message_at: null, last_error: null, reconnects: 0 };
  const day = { date: today(), total: 0, byKey: new Map() };
  let unflushed = 0;

  const count = (key, n = 1) => {
    if (day.date !== today()) { day.date = today(); day.total = 0; day.byKey.clear(); }
    day.total += n;
    unflushed += n;
    if (key) day.byKey.set(key, (day.byKey.get(key) || 0) + n);
  };
  const flusher = setInterval(() => { const n = unflushed; unflushed = 0; usage.add(provider, n); }, FLUSH_MS);
  flusher.unref?.();

  function request(method, params) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) return reject(new Error('not connected'));
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      setTimeout(() => { if (pending.delete(id)) reject(Object.assign(new Error(`${method}: no answer in ${requestMs / 1000} s`), { noAnswer: true })); }, requestMs).unref?.();
    });
  }

  /**
   * Subscribes. A subscribe with no answer in time may still have been made at the provider, under an id this side
   * never learns (pushing and billing, and never unsubscribed): the connection is closed and opened again with only
   * what's wanted, as for an unconfirmed unsubscribe. A refusal (an error answer) made nothing, so it's retried.
   */
  async function subscribe(key, filter) {
    count(key);
    try {
      const id = await request('eth_subscribe', ['logs', filter]);
      live.set(key, { id, filter });
      byId.set(id, key);
      return true;
    } catch (err) {
      if (err.noAnswer) rotate('a subscribe was not answered', key);
      throw err;
    }
  }
  function rotate(why, key) {
    if (!ws || ws.readyState !== 1) return;
    status.last_error = `${why}: reconnecting`;
    logger.warn(`evm stream: ${why}; reconnecting with only the wanted subscriptions`, { chain, key });
    try { ws.close(); } catch { /* closing anyway */ }
  }
  /**
   * Ends a subscription. Unless the provider confirms it, the connection is closed and opened again with only what's
   * wanted, since a subscription the provider still holds keeps pushing (and billing) logs. Returns false then.
   */
  async function unsubscribe(key) {
    const s = live.get(key);
    live.delete(key);
    if (!s) return true;
    byId.delete(s.id);
    const ok = await request('eth_unsubscribe', [s.id]).then(r => r === true, () => false);
    if (!ok) rotate('an unsubscribe was not confirmed', key);
    return ok;
  }

  /**
   * Makes the live subscriptions match `filters`. Failures are logged and retried on the next sync. One sync at a
   * time per connection, each on what's wanted when it runs: two at once (the caller's and a reconnect's) could both
   * subscribe a key before either is answered, leaving one subscription this side has no id for, still billing.
   */
  let syncing = Promise.resolve();
  function sync(filters) {
    wanted.clear();
    for (const [k, f] of Object.entries(filters)) wanted.set(k, f);
    const p = syncing.then(reconcile);
    syncing = p.catch(() => {});
    return p;
  }
  async function reconcile() {
    if (!status.connected) return;
    const sock = ws;
    const moved = () => ws !== sock || !status.connected; // closed or reopened meanwhile: the reopening's sync does it
    for (const key of [...live.keys()]) {
      if (moved()) return;
      if (!wanted.has(key) || JSON.stringify(wanted.get(key)) !== JSON.stringify(live.get(key).filter)) {
        if (!(await unsubscribe(key))) return; // reconnecting: it subscribes what's wanted once it's back
      }
    }
    for (const [key, filter] of [...wanted]) {
      if (moved()) return;
      // What's wanted can change while a subscribe waits for its answer: a filter dropped or replaced meanwhile is
      // never sent (it would bill, and name wallets no longer followed); the sync queued with the change adds the new.
      if (live.has(key) || wanted.get(key) !== filter) continue;
      const ok = await subscribe(key, filter).catch(err => { logger.warn('evm stream: not subscribed', { chain, key, error: err.message }); return !err.noAnswer; });
      if (!ok) return; // reconnecting: it subscribes what's wanted once it's back
    }
  }

  function open() {
    if (closed) return;
    try { ws = makeSocket(url); } catch (err) { status.last_error = err.message; return later(); }
    ws.onopen = () => {
      status.connected = true; status.since = new Date().toISOString(); status.last_error = null; backoff = 1000;
      live.clear(); byId.clear();
      onStatus({ ...status });
      sync(Object.fromEntries(wanted)).catch(err => logger.warn('evm stream: resubscribe failed', { chain, error: err.message }));
    };
    ws.onmessage = ev => {
      status.last_message_at = Date.now();
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
      if (m.id !== undefined && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        return m.error ? p.reject(new Error(m.error.message || 'error')) : p.resolve(m.result);
      }
      if (m.method === 'eth_subscription' && m.params?.result) {
        const key = byId.get(m.params.subscription);
        count(key || null);
        if (key) {
          try { onLog(key, m.params.result); } catch (err) { logger.warn('evm stream: a log was not handled', { chain, key, error: err.message }); }
        }
      }
    };
    ws.onerror = ev => { status.last_error = ev?.message || 'connection error'; };
    ws.onclose = () => {
      status.connected = false;
      for (const p of pending.values()) p.reject(new Error('connection closed'));
      pending.clear();
      onStatus({ ...status });
      later();
    };
  }
  function later() {
    if (closed) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => { status.reconnects++; open(); }, backoff);
    reconnectTimer.unref?.();
    backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
  }
  const keepalive = setInterval(() => { if (status.connected) { count(null); request('eth_chainId', []).catch(() => {}); } }, KEEPALIVE_MS);
  keepalive.unref?.();

  open();
  return {
    sync,
    close() {
      closed = true;
      clearInterval(keepalive); clearInterval(flusher); clearTimeout(reconnectTimer);
      usage.add(provider, unflushed); unflushed = 0;
      try { ws?.close(); } catch { /* already closed */ }
    },
    status: () => ({ ...status, subscriptions: live.size }),
    counts: () => ({ date: day.date, total: day.total, byKey: Object.fromEntries(day.byKey) }),
    _socket: () => ws,
  };
}

module.exports = { connect, _setSocket: fn => { makeSocket = fn || (url => new WebSocket(url)); }, _setRequestMs: ms => { requestMs = ms || 15_000; } };
