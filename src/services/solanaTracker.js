/**
 * The Wallet Tracker on Solana (walletTracker.js does Base, Ethereum, Arbitrum
 * and BNB Chain): follow Solana wallets, and get an alert within seconds when
 * one buys or sells a token, with RektBull's token check (and, for a token
 * under a week old, the bundle check) already run and the buy ready on the
 * Trade desk for your own wallet to sign. Asked for by the owner on
 * 23 November 2026.
 *
 * How a trade is seen: the followed wallets ride the one Yellowstone
 * subscription (pumpStream.js) as filters of 200, ahead of Meme Watch's
 * insider wallets, which get the room left. Per transaction and followed
 * wallet, from the transaction's own balances before and after (its token
 * balances, its SOL balance, and its wrapped SOL, which Jupiter and others use
 * on the way):
 *
 *   - a token came in and the wallet paid for it (SOL, a stablecoin, or
 *     another token went out): a buy of what came in;
 *   - a token went out and something came back (SOL, a stablecoin, or another
 *     token): a sale of what went out;
 *   - a token only came in, or only went out: a transfer or an airdrop, not a
 *     trade;
 *   - SOL, wrapped SOL, USDC and USDT are what trades are paid in, not what is
 *     traded. The fee is added back when the wallet paid it, and SOL moves
 *     under 0.001 SOL don't count as a payment. What a buy paid includes the
 *     rent for a new token account (about 0.002 SOL), so it says "about".
 *
 * Following Solana wallets needs the stream (YELLOWSTONE_GRPC_URL): there's no
 * affordable way to poll them. Without it, following one is refused, saying so.
 *
 * Their own stream, too ('wallets', startStream): the followed wallets alone, at
 * "processed" commitment, so a trade is seen as soon as the provider's node has
 * executed it, about half a second before the shared stream (at "confirmed",
 * which pump.fun's events, the rankings and the sniper need) has it. The
 * shared stream still carries them, as the backup: a trade both bring is
 * recorded, alerted and copied once (wallet_trades' unique key), from whichever
 * came first. A block seen at "processed" can still be dropped (rarely), and
 * then its trades never happened: a copied buy made from one is the user's own
 * trade all the same, within their copy budget's limits. A sale sells nothing
 * until it's confirmed (sold(), below). Chainstack's $49 Yellowstone
 * tier allows two streams (10 June 2026); should the provider refuse a second,
 * it's retried each minute and the shared stream carries them meanwhile.
 */
const db = require('../config/db');
const logger = require('../config/logger');
const env = require('../config/env');
const yellowstone = require('../providers/yellowstone');
const prices = require('../providers/prices');
const { cached } = require('../lib/cache');

const PREFIX = 'follow-';
const QUOTE = {
  So11111111111111111111111111111111111111112: { symbol: 'SOL', native: true },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: 'USDC', usd: 1 },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: 'USDT', usd: 1 },
};
const MIN_SOL_LAMPORTS = 1000000n; // 0.001 SOL: less than this isn't a payment (fees, rent dust)
const ALERTS_PER_MINUTE = 60; // a wallet trading in bursts: the rest are recorded and shown, not alerted
const whole = (raw, decimals) => (decimals === null || decimals === undefined ? null : Number(raw) / 10 ** decimals);

/** The Solana wallets someone follows with the tracker's alerts on. */
async function walletsWatched() {
  if (require('../admin/agentStates').isOff('wallet_tracker')) return [];
  const { rows } = await db.query(
    `SELECT DISTINCT f.address FROM followed_wallets f
     LEFT JOIN agent_settings s ON s.account_id = f.account_id AND s.agent = 'wallet_tracker'
     WHERE f.family = 'solana' AND COALESCE(s.enabled, true) ORDER BY f.address`);
  return rows.map(r => r.address);
}

/**
 * The trades in one transaction (yellowstone.readTransaction) for the
 * followed wallets in `watched`: [{ wallet, side, token, amount_raw,
 * decimals, other: { native, symbol, amount } | { token, symbol, amount } }].
 */
function tradesIn(tx, watched) {
  if (tx.failed) return [];
  const out = [];
  // Only a wallet that signed the transaction trades in it (trade service second audit, TS-1): a token's permanent
  // delegate can move it out of any holder's account, and anyone can send one coin in, which would read as the wallet
  // buying it, in a transaction it never signed, and start every automatic copy of the wallet.
  const signed = new Set(tx.signers || []);
  const owners = new Set((tx.balances || []).map(b => b.owner).filter(o => watched.has(o) && signed.has(o)));
  for (const w of tx.keys) if (watched.has(w) && signed.has(w)) owners.add(w);
  for (const w of owners) {
    const tokens = new Map(); // mint -> { delta, decimals }
    for (const b of tx.balances || []) if (b.owner === w) tokens.set(b.mint, { delta: (tokens.get(b.mint)?.delta || 0n) + (b.post - b.pre), decimals: b.decimals ?? null });
    // SOL: the wallet's own balance and its wrapped SOL, with the fee added back when it paid it.
    const lam = (tx.lamports || []).find(x => x.address === w);
    let sol = (lam ? lam.post - lam.pre : 0n) + (tokens.get('So11111111111111111111111111111111111111112')?.delta || 0n);
    if (tx.keys[0] === w) sol += tx.fee || 0n;
    tokens.delete('So11111111111111111111111111111111111111112');
    const stables = [...tokens.entries()].filter(([m]) => QUOTE[m]);
    const traded = [...tokens.entries()].filter(([m, t]) => !QUOTE[m] && t.delta !== 0n);
    const ins = traded.filter(([, t]) => t.delta > 0n);
    const outs = traded.filter(([, t]) => t.delta < 0n);
    const paid = sol <= -MIN_SOL_LAMPORTS ? { native: true, symbol: 'SOL', amount: whole(-sol, 9) }
      : stables.filter(([, t]) => t.delta < 0n).map(([m, t]) => ({ token: m, symbol: QUOTE[m].symbol, amount: whole(-t.delta, t.decimals) }))[0]
      || (outs[0] ? { token: outs[0][0], symbol: null, amount: whole(-outs[0][1].delta, outs[0][1].decimals) } : null);
    const got = sol >= MIN_SOL_LAMPORTS ? { native: true, symbol: 'SOL', amount: whole(sol, 9) }
      : stables.filter(([, t]) => t.delta > 0n).map(([m, t]) => ({ token: m, symbol: QUOTE[m].symbol, amount: whole(t.delta, t.decimals) }))[0]
      || (ins[0] ? { token: ins[0][0], symbol: null, amount: whole(ins[0][1].delta, ins[0][1].decimals) } : null);
    for (const [m, t] of ins) if (paid && paid.token !== m) out.push({ wallet: w, side: 'buy', token: m, amount_raw: t.delta, decimals: t.decimals, other: paid });
    for (const [m, t] of outs) if (got && got.token !== m) out.push({ wallet: w, side: 'sell', token: m, amount_raw: -t.delta, decimals: t.decimals, other: got });
  }
  return out;
}

/** Symbols from DexScreener (30 a call), kept a day; a token with none shows its address. */
async function symbols(mints) {
  const out = {};
  const missing = [];
  const cache = require('../lib/cache');
  for (const m of [...new Set(mints)]) {
    const got = await cache.get(`tracker:sol:sym:${m}`).catch(() => null);
    if (got) out[m] = got; else missing.push(m);
  }
  if (missing.length) {
    const found = await require('../providers/dexscreener').pairs('solana', missing.slice(0, 30)).catch(() => ({}));
    for (const [m, p] of Object.entries(found)) if (p.symbol) { out[m] = p.symbol; await cache.set(`tracker:sol:sym:${m}`, p.symbol, 86400); }
  }
  return out;
}

/** About how much it was worth: what was paid or received, priced (SOL from DefiLlama; a stablecoin at $1). */
async function worth(t) {
  if (QUOTE[t.other.token]?.usd && t.other.amount !== null) return Math.round(t.other.amount * 100) / 100;
  if (t.other.native && t.other.amount !== null) {
    const p = await cached('tracker:sol:price', 60, () => prices.usdPrice('coingecko:solana')).catch(() => null);
    return p ? Math.round(t.other.amount * p * 100) / 100 : null;
  }
  return null;
}

/* ── on the stream ── */

let watched = new Set();
let latest = []; // the followed wallets, as last read
let sharedRoom = 0; // the filters the shared stream gives them (pumpStream.js)
const window = { at: 0, sent: 0 };
let chain = Promise.resolve();

/** The followed wallets, read one call at a time, so the newest read is always the one kept. */
let loading = Promise.resolve();
let readWallets = walletsWatched;
// Read for: every wallet either stream may carry (their own takes MAX_FILTERS of 200 while it runs or retries).
const recount = () => { watched = new Set(latest.slice(0, Math.max(sharedRoom, own.control ? yellowstone.MAX_FILTERS : 0) * yellowstone.MAX_ACCOUNTS)); };
function load() {
  const run = loading.then(async () => {
    latest = await readWallets();
    recount();
    return latest;
  });
  loading = run.catch(() => {});
  return run;
}

/** Filters of 200 for the first `room` × 200 wallets. */
function filtersFor(wallets, room) {
  const per = yellowstone.MAX_ACCOUNTS;
  const filters = {};
  for (let i = 0; i < wallets.length && i / per < room; i += per) filters[`${PREFIX}${i / per}`] = { accountInclude: wallets.slice(i, i + per) };
  return filters;
}

/**
 * How many followed wallets a stream carries now: their own while it's live, else only what the shared stream has
 * room for (its backup). `backup`: how many the shared stream carries either way.
 */
function summaryNow() {
  const per = yellowstone.MAX_ACCOUNTS;
  const backup = Math.min(latest.length, sharedRoom * per);
  const ownLive = own.open && yellowstone.status(OWN).live;
  const covered = ownLive ? Math.max(backup, Math.min(latest.length, yellowstone.MAX_FILTERS * per)) : backup;
  return { wallets: latest.length, watched: covered, overflow: latest.length - covered, backup, own_stream: ownStatus() };
}

/** The shared stream's filters for the followed wallets, at most `room` of 200 each (pumpStream.js, each minute). */
async function prepare(room) {
  sharedRoom = room;
  const wallets = await load();
  const summary = summaryNow();
  if (summary.overflow) logger.warn('solana tracker: more followed wallets than the streams carry now', { overflow: summary.overflow, own_stream_live: !!summary.own_stream?.live });
  return { filters: filtersFor(wallets, room), ...summary };
}

/* ── their own stream, at "processed" ── */

const OWN = 'wallets';
const OWN_REFRESH_MS = 60_000;
const own = { control: null, stop: null, timer: null, sweep: null, open: false };
const ownStatus = () => (own.control ? { commitment: 'processed', ...yellowstone.status(OWN) } : null);

/**
 * Opens their own stream, or changes its filters to the followed wallets now (none: closed until there are). Each
 * call keeps to the control it started under: once the stream is stopped (the worker gave up its lock), an open that
 * finishes late is closed, never kept.
 */
async function refreshOwn() {
  const control = own.control;
  if (!control) return;
  const wallets = await load();
  if (own.control !== control || control.stopped) return;
  const filters = filtersFor(wallets, yellowstone.MAX_FILTERS);
  if (!Object.keys(filters).length) {
    if (own.open) { own.stop?.(); own.open = false; own.stop = null; own.control = { stopped: false, commitment: 'processed' }; }
    return;
  }
  control.filters = filters; // a restart after a failure opens with these
  if (own.open) { yellowstone.updateFilters(OWN, filters); return; }
  own.open = true; // opening: a refresh meanwhile changes its filters rather than opening a second
  const stop = await yellowstone.subscribe(OWN, filters, t => onTransaction(yellowstone.readTransaction(t), { processed: true }), control);
  if (own.control !== control || control.stopped) { stop(); return; }
  own.stop = stop;
}

/** The stream's leader starts it (pumpStream.js) and stops it with its own. */
async function startStream() {
  // The pending sales' sweep, while this instance leads (pending sales of an earlier leader included).
  if (!own.sweep && env.databaseUrl) {
    own.sweep = setInterval(() => sweep().catch(err => logger.warn('solana tracker: pending sales not swept', { error: err.message })), SWEEP.everyMs);
    own.sweep.unref?.();
  }
  if (own.control || !yellowstone.configured()) return;
  own.control = { stopped: false, commitment: 'processed' };
  const run = () => refreshOwn().catch(err => logger.warn('solana tracker: its own stream not refreshed', { error: err.message }));
  own.timer = setInterval(run, OWN_REFRESH_MS);
  own.timer.unref?.();
  await run();
}
function stopStream() {
  clearInterval(own.timer);
  clearInterval(own.sweep);
  own.sweep = null;
  if (own.control) own.control.stopped = true; // an open still under way is closed when it finishes (yellowstone.js)
  own.stop?.();
  Object.assign(own, { control: null, stop: null, timer: null, open: false });
}

/* ── a sale seen at "processed" ── */

/**
 * A followed wallet's sale fires its copies' exits (walletTracker.copySold: one-tap copies' sell-with-wallet orders, and
 * copy budgets' positions). Those need the sale to have happened, so one first seen at "processed" waits until its
 * block is confirmed: by Solana's RPC (getSignatureStatuses, every half second for up to 15 seconds) or by the shared
 * stream, at "confirmed", bringing the same sale, whichever is first. It's kept in solana_pending_sales, not only in
 * memory (#203 review): past those 15 seconds, or after a restart, a sweep (every SWEEP.everyMs, while this instance
 * leads the stream) reads the rest from the RPC, and fires each once it's confirmed, or drops it once it failed or
 * SWEEP.dropAfterMs have passed without a confirmation (its block dropped): then its exits don't fire, logged. Its exits
 * are the copies that were open when the sale was seen: one opened since isn't sold for it (nor one closed and reopened
 * since, which has a later opened_at). The pending row is written in the same transaction as the trade, and marked
 * fired in the same transaction as the exits it requests, so neither can be recorded without the other (#206 review).
 */
const CONFIRM = { waitMs: 15_000, everyMs: 500 };
const SWEEP = { everyMs: 3000, dropAfterMs: 5 * 60_000 };
const waiting = new Set(); // pending ids this instance is polling quickly
const confirming = new Set();

/**
 * Fires a pending sale's exits, once (whichever confirmation comes first claims it): the claim and both exits' requests
 * in one transaction, so a failure leaves it pending for the sweep, never fired with an exit missing.
 */
async function fire(id) {
  return db.tx(async c => {
    const { rows: [p] } = await c.query(
      `UPDATE solana_pending_sales SET fired_at = now() WHERE id = $1 AND fired_at IS NULL AND dropped_at IS NULL RETURNING *`, [id]);
    if (!p) return 0;
    return require('./walletTracker').copySold(p.sale, { positions: p.positions, orders: p.orders.map(Number) }, c);
  }).catch(err => {
    logger.warn('solana tracker: a sale\'s exits not requested (it stays pending, tried again)', { pending: id, error: err.message });
    return 0;
  });
}
async function drop(id, why) {
  const { rowCount } = await db.query(`UPDATE solana_pending_sales SET dropped_at = now(), dropped_why = $2 WHERE id = $1 AND fired_at IS NULL AND dropped_at IS NULL`, [id, why]);
  return rowCount;
}

/** A sale brought by the shared stream at "confirmed": one waiting here is confirmed. */
async function saleConfirmed(d) {
  const { rows: [p] } = await db.query(`SELECT id FROM solana_pending_sales WHERE tx = $1 AND wallet = $2 AND token = $3`, [d.tx, d.wallet, d.token]);
  if (p) await fire(p.id);
}

const statusOf = (signatures, history) => require('../providers/rpc').solanaRpc('getSignatureStatuses', [signatures, { searchTransactionHistory: history }])
  .then(r => r?.value || []);
const confirmed = s => s && !s.err && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized');

async function awaitConfirmed(id, signature) {
  const until = Date.now() + CONFIRM.waitMs;
  try {
    while (Date.now() < until) {
      await new Promise(r => setTimeout(r, CONFIRM.everyMs));
      const { rows: [p] } = await db.query('SELECT fired_at, dropped_at FROM solana_pending_sales WHERE id = $1', [id]);
      if (!p || p.fired_at || p.dropped_at) return;
      const s = await statusOf([signature], false).then(v => v[0] ?? null).catch(() => undefined);
      if (s?.err) { await drop(id, 'the sale failed: nothing was sold'); return; }
      if (confirmed(s)) { await fire(id); return; }
    }
  } finally { waiting.delete(id); }
  // Not confirmed yet: the sweep reads it from here.
}

/** The pending sales nobody here is polling (past the quick wait, or from before a restart): confirmed, failed or too old. */
async function sweep() {
  const { rows } = await db.query(
    `SELECT id, tx, seen_at FROM solana_pending_sales WHERE fired_at IS NULL AND dropped_at IS NULL ORDER BY seen_at LIMIT 256`);
  const due = rows.filter(r => !waiting.has(Number(r.id)));
  if (!due.length) return 0;
  const statuses = await statusOf(due.map(r => r.tx), true);
  let n = 0;
  for (const [i, r] of due.entries()) {
    const s = statuses[i] ?? null;
    if (s?.err) { await drop(r.id, 'the sale failed: nothing was sold'); continue; }
    if (confirmed(s)) { await fire(r.id); n++; continue; }
    if (Date.now() - new Date(r.seen_at).getTime() > SWEEP.dropAfterMs && await drop(r.id, 'never confirmed (its block dropped): nothing was sold')) {
      logger.warn('solana tracker: a sale seen at "processed" was not confirmed; the copies that sell with it were not sold', { tx: r.tx });
    }
  }
  return n;
}

/**
 * A sale seen at "processed", kept pending in `c` (the trade's own transaction), bound to the copies open now: the
 * exits it fires once confirmed are these, never one opened meanwhile: only those opened by `seenAt` (the database's
 * clock when the sale arrived, read before its symbols and price, which take a while; #206 review). Positions with their
 * opened_at, so one closed and reopened under the same row since isn't one of them. Its id, or null if it was kept already.
 */
async function keepPending(c, d, seenAt) {
  const { rows: [p] } = await c.query(
    `INSERT INTO solana_pending_sales (tx, wallet, token, sale, positions, orders)
     SELECT $1, $2, $3, $4,
            (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'opened_at', opened_at) ORDER BY id), '[]'::jsonb)
               FROM sol_budget_positions WHERE copy_wallet = $2 AND mint = $3 AND state = 'open' AND sell_requested IS NULL AND opened_at <= $5),
            (SELECT COALESCE(array_agg(id ORDER BY id), '{}')
               FROM solana_orders WHERE copy_wallet = $2 AND token = $3 AND kind = 'stop_loss' AND state = 'open' AND valid_until > now() AND created_at <= $5)
     ON CONFLICT (tx, wallet, token) DO NOTHING RETURNING id`,
    [d.tx, d.wallet, d.token, JSON.stringify(d), seenAt]);
  return p ? Number(p.id) : null;
}

/** A confirmed sale fires its exits at once; a pending one (kept with its trade) is polled for its confirmation here. */
async function sold(d, pendingId) {
  if (pendingId === undefined) return require('./walletTracker').copySold(d);
  if (pendingId === null) return null;
  const id = pendingId;
  waiting.add(id);
  const w = awaitConfirmed(id, d.tx).catch(err => logger.warn('solana tracker: a sale\'s confirmation not read', { tx: d.tx, error: err.message }))
    .finally(() => confirming.delete(w));
  confirming.add(w);
  return null;
}

/** Records one trade and alerts its followers (within ALERTS_PER_MINUTE). */
async function handle(tx, t, { processed = false, seenAt = null } = {}) {
  const wt = require('./walletTracker');
  // Read (not only asked for) before the symbols and price, which take a while: a copy opened since isn't bound to it.
  const keptAt = t.side === 'sell' && processed ? await (seenAt || arrivedAt()) : null;
  const sym = (await symbols([t.token, ...(t.other.token && !QUOTE[t.other.token] ? [t.other.token] : [])]));
  const d = {
    chain: 'solana', wallet: t.wallet, tx: tx.signature, block: tx.slot ? Number(tx.slot) : 0, side: t.side, token: t.token, symbol: sym[t.token] || null,
    amount_whole: whole(t.amount_raw, t.decimals), other: { ...t.other, symbol: t.other.symbol || sym[t.other.token] || null }, usd: await worth(t),
  };
  const insert = q => q.query(
    `INSERT INTO wallet_trades (chain, wallet, tx_hash, block, side, token, symbol, amount, other, usd)
     VALUES ('solana', $1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (chain, tx_hash, wallet, token, side) DO NOTHING RETURNING id`,
    [d.wallet, d.tx, d.block, d.side, d.token, d.symbol, d.amount_whole, JSON.stringify(d.other), d.usd]).then(r => r.rows);
  // A sale seen at "processed": the trade and its pending exits in one transaction, so a retry never finds the trade
  // recorded without them (#206 review).
  let pendingId; // undefined: not kept pending (fires at once)
  const rows = d.side === 'sell' && processed
    ? await db.tx(async c => { const r = await insert(c); if (r.length) pendingId = await keepPending(c, d, keptAt); return r; })
    : await insert(db);
  if (!rows.length) {
    // Seen already. A sale first seen at "processed", now brought by the shared stream at "confirmed": confirmed.
    if (d.side === 'sell' && !processed) await saleConfirmed(d);
    return 0;
  }
  if (d.side === 'sell') await sold(d, pendingId); // the copies that sell with this wallet, alerted or not
  // A buy someone copies automatically (copy budgets, trade/sniper.js): the trade service checks and buys it at once,
  // whatever the alerts' own limit below.
  if (d.side === 'buy') await require('../trade/sniper').onFollowedBuy(d.wallet, d.token, d.tx, tx);
  const now = Date.now();
  if (now - window.at > 60000) { window.at = now; window.sent = 0; }
  if (window.sent >= ALERTS_PER_MINUTE) { logger.warn('solana tracker: too many trades at once; recorded, not alerted', { wallet: d.wallet }); return 0; }
  window.sent++;
  const checks = d.side === 'buy' ? await wt.checksFor('solana', d.token) : null;
  const { rows: followers } = await db.query(
    `SELECT f.account_id, f.label, f.copy_usd, f.copy_stop_pct, f.copy_take_pct, f.copy_sell_with FROM followed_wallets f
     LEFT JOIN agent_settings s ON s.account_id = f.account_id AND s.agent = 'wallet_tracker'
     WHERE f.address = $1 AND COALESCE(s.enabled, true)`, [d.wallet]);
  let n = 0;
  for (const f of followers) n += await require('./myAgents').raise(f.account_id, [wt.alertFor(d, f, checks)]);
  return n;
}

/**
 * When a sale seen at "processed" arrived, read at once: the database's clock (what positions' opened_at is set by), or,
 * if that read fails, this process's clock at the same moment, never a later reading (#206 review).
 */
function arrivedAt() {
  const here = new Date();
  return db.query('SELECT now() AS at').then(r => r.rows[0].at, () => here);
}

/** One transaction from a stream (`processed`: their own): the followed wallets' trades in it, handled one at a time, in order. */
function onTransaction(tx, opts = {}) {
  if (!watched.size) return;
  const trades = tradesIn(tx, watched);
  // A sale seen at "processed" sells only the copies open when it arrived: the time read now, not after the trades
  // queued ahead of it (#206 review).
  let seenAt = null;
  if (opts.processed && trades.some(t => t.side === 'sell')) seenAt = arrivedAt();
  for (const t of trades) chain = chain.then(() => handle(tx, t, { ...opts, seenAt })).catch(err => logger.warn('solana tracker: a trade could not be handled', { tx: tx.signature, error: err.message }));
}

module.exports = { PREFIX, QUOTE, MIN_SOL_LAMPORTS, walletsWatched, tradesIn, prepare, onTransaction, handle, startStream, stopStream, refreshOwn, summary: summaryNow, CONFIRM, SWEEP, sweep, _drain: () => chain.then(() => Promise.all([...confirming])), _set: w => { watched = new Set(w); },
  _setFollowed: (w, room) => { latest = w; sharedRoom = room; recount(); }, _walletsWatched: fn => { readWallets = fn || walletsWatched; } };
