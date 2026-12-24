/**
 * Copy trading on Polymarket (docs/POLYMARKET.md, "Copy trading").
 *
 * A user follows a Polymarket trader's wallet. Polymarket's trades are public:
 * RektBull reads each followed trader's trades from Polymarket's Data API
 * (GET /v2/trades, maker fills included) every POLYMARKET_COPY_POLL_MS, in the
 * trade service. Each new trade (one per transaction, outcome and side, its
 * fills added up) is a signal:
 *
 *   - Alerts and one-tap copies: the trade goes to the user's alert channels,
 *     and the page offers a copy: an order the user's own wallet signs, like any
 *     other on the page, with the main builder code (0.1%), never paying more
 *     than the trader's price plus the user's limit (a sale: never less than
 *     their price minus it).
 *   - Automatic copies (the owner's widening of the Session Key exception,
 *     3 December 2026): RektBull's Session Key places a fill-and-kill buy within
 *     that limit, inside the key's per-order and 24-hour limits, the stop date
 *     and the region check (polymarket/auto.js); and, if the user chose to
 *     follow sales, a fill-and-kill sale of what copying bought for this trader,
 *     in the same share of it as the trader sold of theirs. It never sells
 *     anything else the user holds, and the money stays in their Polymarket
 *     wallet: the key can't withdraw (Polymarket enforces that). These limits
 *     are kept by RektBull's trade service, not onchain. The fee is the AI
 *     builder code on every copy (1% taker by default), charged by Polymarket on
 *     fills only; no AI credits.
 *
 * What isn't copied automatically: a trade read more than POLYMARKET_COPY_MAX_AGE_S
 * after it happened, a buy smaller than the user's `min_leader_usd`, a market that
 * closes within `min_hours_left`, a buy whose price has moved past the limit (it
 * isn't chased), and anything the trader did before the follow began.
 *
 * Reading: a failed read is never taken as anything; the next read covers it
 * (each read goes back two minutes, so a trade Polymarket indexes late is still
 * caught, and the signal's key keeps it from being counted twice).
 *
 * The live feed (copyStream.js) hears a followed trader's order fill onchain,
 * from Polymarket's exchange contracts' logs on Polygon. The log says what filled,
 * so the trade is recorded and copied from it at once (readNow, fromFills: `via`
 * 'fill'), the market named by its token, and the Data API, read just after (it
 * shows a trade about 1 to 3 seconds after its block), checks it (confirmed_at);
 * a trade a fill couldn't name is copied once the Data API shows it. Each trader
 * is still read on the trade pass: every POLYMARKET_COPY_POLL_MS, or every
 * POLYMARKET_COPY_BACKSTOP_MS while the feed has been live since their last read.
 * One read of a trader at a time (a lock per trader). Each signal records how it
 * was found (`via`).
 */
const crypto = require('crypto');
const db = require('../config/db');
const coverage = require('../lib/feedCoverage');
const env = require('../config/env');
const logger = require('../config/logger');
const usage = require('../providers/usage');
const readLease = require('../lib/readLease'); // one read of a trader at a time (the poll's or the feed's)
const services = require('../admin/services');
const pm = require('../providers/polymarket');
const auto = require('./auto');
const desk = require('./desk');
const orders = require('./orders');
const markets = require('./markets');
const builders = require('./builders');

const MAX_FOLLOWS = 10; // traders one account may follow at once
const LOCK_ID = 727005; // one reader at a time (meme budgets 727004, hyperliquid copy 727003)
const wait = ms => new Promise(r => setTimeout(r, ms));
const MIN_COPY_USD = 5;
const LOOKBACK_S = 120;
const RETRY_AFTER_S = 30; // a copied sale that failed on a read is tried again this long after (retrySales)
// A sale still 'sending' with nothing signed this long after it was recorded, found under the trader's lease, was left
// by a stopped service: past one lease, so its sender can't post it (retrySales).
const STOPPED_AFTER_S = readLease.LEASE_S;
// A copied sale is sent only this soon after its claim was read (#216 review): one that waited longer for its hold (the
// hold pool's queue) could be sized from before a sale the user made by hand, so it's sized again on a retry instead.
const SALE = { sizedMaxMs: 5000 };
// A later trade of the trader's in the same outcome, by when it was traded (the id only breaks ties: trades are recorded
// in the order they're found, and an older one can be found after a newer one): a failed sale is tried again only while
// there's none, so it's never sold after a trade that came after it (#220 review).
const LATER_TRADE = `EXISTS (SELECT 1 FROM polymarket_copy_signals x WHERE x.leader = s.leader AND x.token_id = s.token_id
  AND (x.traded_at > s.traded_at OR (x.traded_at = s.traded_at AND x.id > s.id)))`;
/** A sale sized more than SALE.sizedMaxMs ago: not sent (a sale the user made by hand since might not be counted). */
class SizedTooLong extends Error {
  constructor(ms) { super(`it waited ${Math.round(ms / 1000)} seconds to be sent after it was sized, so a sale you made yourself meanwhile might not be counted`); this.name = 'SizedTooLong'; }
}
const PERIODS = ['day', 'week', 'month', 'all'];

class CopyRefused extends Error {
  constructor(message, status = 422, code = 'copy_refused') { super(message); this.status = status; this.code = code; }
}
const no = (m, status = 400, code = 'bad_request') => { throw new CopyRefused(m, status, code); };

const lower = a => String(a || '').toLowerCase();
const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const cents = p => `${Math.round(Number(p) * 1000) / 10}¢`;
const floor2 = x => Math.floor(x * 100) / 100;
const num = x => (x === null || x === undefined ? null : Number(x));

/**
 * Market risks a user may opt into for one followed trader's automatic copies (docs/POLYMARKET.md, "Copy trading"),
 * each with the notice the page shows first. Every other check is a protection, never waived.
 */
function optIns() {
  return {
    thin_books: {
      label: 'Thin books',
      notice: `Automatic copies of this trader also where the best bid and ask are more than ${env.polymarketCopyMaxSpreadCents}¢ apart, or the market has under $${env.polymarketCopyMinLiquidityUsd.toLocaleString('en-US')} of liquidity. Copies are priced from the trader's own trade, and in a thin book a trader can set that price themselves: rest orders far from a fair price and trade against them, so that their copiers buy from them, or sell to them, at a price they chose. A copied buy still pays no more than the trader's price plus your limit, within your per-order and 24-hour limits; a copied sale may get far less than the shares are worth. A book with no bid or no ask is never traded.`,
    },
  };
}

/** Why following is off, or null. */
function whyOff() {
  if (!env.polymarketEnabled) return 'Polymarket trading is switched off on this server.';
  if (!env.polymarketCopyEnabled) return 'Copy trading on Polymarket isn\'t switched on yet (POLYMARKET_COPY_ENABLED).';
  return null;
}
/** Why automatic copies are off, or null: following, and automatic trading through the Session Key. */
const autoWhyOff = () => whyOff() || auto.whyOff();

/** A trader's wallet from what the user pasted: an address, or a polymarket.com profile link with one. */
function leaderFrom(input) {
  const m = String(input || '').trim().match(/(?:^|\/(?:profile\/)?|@)(0x[0-9a-fA-F]{40})(?:$|[/?#])/);
  if (!m) no('Paste the trader\'s Polymarket wallet address (0x and 40 hex characters), or a polymarket.com/profile/0x… link. A username alone can\'t be followed: open their profile and copy the address.');
  return m[1].toLowerCase();
}

function status() {
  const off = whyOff(); const aoff = autoWhyOff();
  const ai = builders.ai();
  return {
    enabled: !off, why_off: off, automatic_enabled: !aoff, automatic_why_off: aoff, max_follows: MAX_FOLLOWS,
    poll_seconds: env.polymarketCopyPollMs / 1000, max_age_seconds: env.polymarketCopyMaxAgeS, min_copy_usd: MIN_COPY_USD,
    how: require('./copyStream').configured()
      ? (env.polymarketCopyFromFills
        ? `RektBull sees each trader's orders fill on Polygon as they happen, and copies from the fill itself, usually a second or two after the trader's trade. A copy is placed then, at the price then, never the trader's. Should that feed be down, RektBull reads each trader every ${env.polymarketCopyPollMs / 1000} seconds instead.`
        : `RektBull sees each trader's orders fill on Polygon as they happen, and reads the trade from Polymarket's Data API once it has it, usually 1 to 3 seconds later. A copy is placed then, at the price then, never the trader's. Should that feed be down, RektBull reads each trader every ${env.polymarketCopyPollMs / 1000} seconds instead.`)
      : `RektBull reads each trader's trades from Polymarket's Data API every ${env.polymarketCopyPollMs / 1000} seconds. A copy is placed after that, at the price then, never the trader's.`,
    one_tap: `A one-tap copy is an order your own wallet signs, like any other on this page, carrying RektBull's builder fee of ${builders.feeText(builders.main())}, and it never pays more than the trader's price plus your limit.`,
    automatic: 'Automatic copies use your automatic-trading key (the Session Key) and its limits: your per-order and 24-hour limits and stop date apply to every copied buy, together with the AI\'s entries if you take them. A buy is fill-and-kill at no more than the trader\'s price plus your limit. If you follow sales, a sale is fill-and-kill at no less than the trader\'s price minus your limit, of what copying bought for that trader only, in the same share as the trader sold of theirs. Selling copied shares yourself ends copying\'s claim to them: what you sell of that outcome by hand counts against what copying bought first, so buying it again yourself later never makes those shares copying\'s to sell. The money from a sale stays in your Polymarket wallet.',
    doesnt_copy: `A trade read more than ${Math.round(env.polymarketCopyMaxAgeS / 60)} minutes after it happened, a buy smaller than your minimum, a market closing within your minimum hours, a buy whose price has moved past your limit (it isn't chased), an automatic copy where the book is thin (unless you opt in for that trader) or has no bid or no ask, and anything the trader did before you followed them.`,
    opt_ins: optIns(),
    fee: `Automatic copies carry RektBull's AI builder fee: ${builders.feeText(ai)}, charged by Polymarket on fills only; no AI credits. One-tap copies carry the usual ${builders.pct(builders.main().takerBps)}.`,
    enforced_by_rektbull: 'Which trades are copied, your limits, your stop date and your region are kept by RektBull\'s trade service, not onchain: Polymarket enforces only that the key can trade and never withdraw.',
    most_you_can_lose: auto.disclosures().most_you_can_lose,
    not_advice: 'RektBull doesn\'t vet traders: any wallet can be followed. Past results don\'t predict future ones. Not financial advice.',
    source: pm.SOURCES.data,
  };
}

const presentFollow = f => f && ({
  id: f.id, leader: f.leader, label: f.label, automatic: f.automatic, alerts: f.alerts, order_usd: Number(f.order_usd), max_over_cents: Number(f.max_over_cents),
  follow_sells: f.follow_sells, min_hours_left: Number(f.min_hours_left), min_leader_usd: Number(f.min_leader_usd), thin_books: !!f.thin_books, status: f.status, stop_reason: f.stop_reason,
  created_at: f.created_at, stopped_at: f.stopped_at,
});
const presentSignal = s => ({
  id: Number(s.id), leader: s.leader, side: s.side, asset_id: s.token_id, condition_id: s.condition_id, market_slug: s.slug, event_slug: s.event_slug, title: s.title,
  outcome: s.outcome, price: Number(s.price), shares: Number(s.shares), usd: Math.round(Number(s.usd) * 100) / 100, traded_at: new Date(Number(s.traded_at) * 1000).toISOString(),
  tx_hash: s.tx_hash, url: s.event_slug ? `https://polymarket.com/event/${s.event_slug}` : null,
});
const presentOrder = o => ({
  id: o.id, follow_id: o.follow_id, signal_id: num(o.signal_id), side: o.side, market: o.market, outcome: o.outcome, amount_usd: num(o.amount_usd), shares: num(o.shares),
  price_limit: num(o.price_limit), status: o.status, filled_usd: num(o.filled_usd), filled_shares: num(o.filled_shares), error: o.error, created_at: o.created_at,
  // A failed sale RektBull will try again: the next try (about), and the last moment one is made. Absent: no more tries.
  ...(o.retry_until ? { retry: { next_at: o.retry_at, until: o.retry_until } } : {}),
});

/* ── traders ── */

/** Polymarket's own leaderboard over a period: who to look at, not a recommendation. */
async function leaders({ period = 'week' } = {}) {
  if (!PERIODS.includes(period)) no(`period must be one of: ${PERIODS.join(', ')}.`);
  const out = await pm.leaderboard({ period, limit: 25 });
  const rows = Array.isArray(out?.data) ? out.data : [];
  return {
    period,
    leaders: rows.filter(r => /^0x[0-9a-fA-F]{40}$/.test(String(r.user_id || ''))).map(r => ({
      rank: r.rank, address: lower(r.user_id), name: r.user_name || null, pnl_usd: num(r.pnl), volume_shares: num(r.volume), verified: !!r.verified, x_username: r.x_username || null,
    })),
    how: period === 'all' ? 'Polymarket\'s all-time board counts realized profit only.' : 'Polymarket\'s board for a day, week or month counts the change in a trader\'s marked holdings, net of deposits and withdrawals.',
    note: status().not_advice, source: `${pm.SOURCES.data}: /v2/leaderboard`,
  };
}

async function part(fn) {
  try { return { ok: true, value: await fn() }; } catch (err) { return { ok: false, error: err.message }; }
}

/** A trader's results by Polymarket's own figures, and their latest trades. Each part says why when it couldn't be read. */
async function trader(input) {
  const address = leaderFrom(input);
  const [standings, recent, held] = await Promise.all([
    Promise.all(PERIODS.map(p => part(() => pm.standing(address, p)))),
    part(() => pm.trades(address, { start: Math.floor(Date.now() / 1000) - 7 * 86400, pages: 1, limit: 25 })),
    part(() => markets.positionsFor(address)),
  ]);
  const results = {};
  standings.forEach((s, i) => {
    results[PERIODS[i]] = s.ok
      ? (s.value ? { pnl_usd: num(s.value.pnl), rank: s.value.rank_pnl || null, volume_shares: num(s.value.volume) } : { note: 'Not on Polymarket\'s board for this period.' })
      : { error: `Couldn't be read: ${s.error}` };
  });
  const name = standings.map(s => s.ok && s.value?.user_name).find(Boolean) || null;
  return {
    address, name, results, results_how: 'Profit and loss by Polymarket\'s leaderboard: day, week and month count marked holdings net of deposits; all-time counts realized profit only.',
    recent_trades: recent.ok ? groupTrades(recent.value.trades).slice(0, 20).map(t => presentSignal({ ...t, leader: address, id: 0 })) : null,
    ...(recent.ok ? {} : { recent_trades_error: `Their trades couldn't be read: ${recent.error}` }),
    open_positions: held.ok ? { count: held.value.positions.filter(p => p.size > 0).length, value_usd: held.value.totals.value_usd } : null,
    ...(held.ok ? {} : { open_positions_error: `Their positions couldn't be read: ${held.error}` }),
    profile_url: `https://polymarket.com/profile/${address}`, note: status().not_advice, source: pm.SOURCES.data,
  };
}

/** Trades as signals: one per transaction, outcome and side, the fills added up (price: their average). */
function groupTrades(rows) {
  const by = new Map();
  for (const t of rows || []) {
    const side = String(t.side || '').toUpperCase();
    const shares = Number(t.size); const price = Number(t.price);
    if (!['BUY', 'SELL'].includes(side) || !(shares > 0) || !(price > 0) || !t.token_id || !t.transaction_hash) continue;
    const k = `${lower(t.transaction_hash)}|${t.token_id}|${side}`;
    const g = by.get(k) || {
      side, token_id: String(t.token_id), condition_id: t.condition_id || null, slug: t.slug || null, event_slug: t.event_slug || null, title: t.title || null,
      outcome: t.outcome || null, tx_hash: lower(t.transaction_hash), traded_at: 0, shares: 0, usd: 0,
    };
    g.shares += shares; g.usd += shares * price; g.traded_at = Math.max(g.traded_at, Number(t.timestamp) || 0);
    by.set(k, g);
  }
  return [...by.values()].map(g => ({ ...g, price: g.usd / g.shares })).sort((a, b) => b.traded_at - a.traded_at);
}

/* ── following ── */

function checkSettings(body, prev = null) {
  const pick = (k, d) => (body[k] === undefined || body[k] === null || body[k] === '' ? (prev ? prev[k] : d) : body[k]);
  const orderUsd = Number(pick('order_usd', 25));
  if (!(orderUsd >= MIN_COPY_USD && orderUsd <= 100000)) no(`order_usd must be $${MIN_COPY_USD} to $100,000.`);
  const over = Number(pick('max_over_cents', 3));
  if (!(over >= 0 && over <= 20)) no('max_over_cents must be 0 to 20 (cents a share past the trader\'s price).');
  const hours = Number(pick('min_hours_left', 24));
  if (!(hours >= 0 && hours <= 720)) no('min_hours_left must be 0 to 720.');
  const minLeader = Number(pick('min_leader_usd', 20));
  if (!(minLeader >= 0 && minLeader <= 1000000)) no('min_leader_usd must be 0 to 1,000,000.');
  const bool = (k, d) => { const v = pick(k, d); if (typeof v !== 'boolean') no(`${k} must be true or false.`); return v; };
  const label = pick('label', null);
  if (label !== null && (typeof label !== 'string' || label.length > 40)) no('label must be text of at most 40 characters.');
  const thinBooks = bool('thin_books', false);
  // A market risk: taken only with its notice accepted, each time it's turned on (optIns()).
  if (thinBooks && !prev?.thin_books && body.accept_risks !== true) no('Read the thin-books risk notice and accept it (accept_risks: true) to copy this trader where the book is thin.', 400, 'not_accepted');
  return {
    order_usd: Math.round(orderUsd * 100) / 100, max_over_cents: over, min_hours_left: hours, min_leader_usd: minLeader,
    automatic: bool('automatic', false), alerts: bool('alerts', true), follow_sells: bool('follow_sells', true), thin_books: thinBooks, label: label ? label.trim() || null : null,
  };
}

/** Automatic copies need the account's Session Key on, and copying not paused. */
async function canAuto(accountId) {
  const off = autoWhyOff();
  if (off) no(off, 503, 'not_enabled');
  if (await services.isPaused('predictions') || await services.isPaused('predictions_copy')) no('New automatic copies are paused by RektBull for now.', 503, 'paused');
  const sess = await auto.current(accountId);
  if (!sess || sess.status !== 'active') no('Automatic copies use your automatic-trading key: turn on automatic trading (the card below) and sign its authorization first.', 409, 'no_session');
  return sess;
}

/** Starts following a trader. `before` runs after the checks, before anything is written (the route's region check, for automatic copies). */
async function follow(account, body = {}, { before } = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  if (await services.isPaused('predictions_copy')) no('New follows are paused by RektBull for now.', 503, 'paused');
  const leader = leaderFrom(body.leader);
  const own = [lower(account.wallet), env.polymarketSessionAddress];
  try { own.push(lower(require('./wallets').depositWalletAddress(account.wallet))); } catch { /* not an EVM account */ }
  if (own.includes(leader)) no('That\'s your own wallet, or RektBull\'s key.');
  const s = checkSettings(body);
  if (s.automatic) await canAuto(account.id);
  const { rows: mine } = await db.query(`SELECT leader FROM polymarket_copy_follows WHERE account_id = $1 AND status = 'active'`, [account.id]);
  if (mine.some(f => f.leader === leader)) no('You already follow this trader.', 409, 'already_following');
  if (mine.length >= MAX_FOLLOWS) no(`You can follow up to ${MAX_FOLLOWS} traders at once. Stop one first.`, 409, 'too_many_follows');
  const { rows: watched } = await db.query(`SELECT DISTINCT leader FROM polymarket_copy_follows WHERE status = 'active'`);
  if (!watched.some(w => w.leader === leader) && watched.length >= env.polymarketCopyMaxLeaders) {
    no(`RektBull is reading as many traders as it can for now (${env.polymarketCopyMaxLeaders}). Follow one that others already follow, or try again later.`, 503, 'copy_full');
  }
  if (s.thin_books) await thinSigner(account);
  if (before) await before(s);
  const f = await db.tx(async c => {
    // From now on: what the trader did before isn't copied.
    await c.query(`INSERT INTO polymarket_copy_leaders (leader, since) VALUES ($1, extract(epoch from now())::bigint) ON CONFLICT (leader) DO NOTHING`, [leader]);
    const { rows: [r] } = await c.query(
      `INSERT INTO polymarket_copy_follows (id, account_id, leader, label, automatic, alerts, order_usd, max_over_cents, follow_sells, min_hours_left, min_leader_usd, thin_books, thin_books_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [crypto.randomUUID(), account.id, leader, s.label, s.automatic, s.alerts, s.order_usd, s.max_over_cents, s.follow_sells, s.min_hours_left, s.min_leader_usd, s.thin_books, s.thin_books ? acceptedBy(account) : null]);
    return r;
  });
  return { follow: presentFollow(f), note: 'Only trades from now on are copied, never what the trader already holds.' };
}

async function load(account, id) {
  const { rows: [f] } = /^[0-9a-f-]{36}$/.test(String(id)) ? await db.query('SELECT * FROM polymarket_copy_follows WHERE id = $1 AND account_id = $2', [id, account.id]) : { rows: [] };
  if (!f) no('No such follow.', 404, 'not_found');
  return f;
}

/** Changes a follow's settings. Turning automatic copies on needs the key (and the route's region check); off never waits. */
const COPY_SETTINGS = ['automatic', 'order_usd', 'max_over_cents', 'follow_sells', 'min_hours_left', 'min_leader_usd', 'thin_books'];
// What a copied sale depends on: whether it's copied at all, its price floor and the thin-books choice; a buy's size,
// market-time and trader-size settings don't change a sale (#216 review).
const SALE_SETTINGS = ['automatic', 'max_over_cents', 'follow_sells', 'thin_books'];
const SAVED = ['label', 'alerts', ...COPY_SETTINGS];

/**
 * Thin books are turned on only by the wallet that authorised the account's Session Key, signed in now (`sw`): never
 * for an older wallet's key after the account links another wallet. No active key: nothing to widen.
 */
function acceptedBy(account) {
  const sw = String(account.sw || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(sw)) no('Sign in with your EVM wallet to turn thin books on: the choice is kept as that wallet\'s.', 403, 'other_wallet');
  return sw;
}
async function thinSigner(account) {
  const { rows: [sess] } = await db.query(`SELECT signer FROM polymarket_sessions WHERE account_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1`, [account.id]);
  if (sess && String(sess.signer).toLowerCase() !== String(account.sw || '').toLowerCase()) {
    no(`Your automatic-trading key was authorised by ${sess.signer}: sign in with that wallet to copy in thin books, or authorise the key again with this one.`, 403, 'other_wallet');
  }
}

/** Whether settings `s` would copy more than the follow `f` does now. */
const widens = (s, f) => (s.automatic && !f.automatic) || (s.follow_sells && !f.follow_sells) || Number(s.order_usd) > Number(f.order_usd)
  || Number(s.max_over_cents) > Number(f.max_over_cents) || Number(s.min_hours_left) < Number(f.min_hours_left) || Number(s.min_leader_usd) < Number(f.min_leader_usd);

async function update(account, id, body = {}, { before } = {}) {
  const f = await load(account, id);
  if (f.status !== 'active') no('This follow has stopped: follow the trader again to start over.', 409, 'stopped');
  // The follow as the page showed it (`seen`, optional): a save from a page showing older settings than these is refused,
  // so it can't put them back (and turn thin books on with them).
  if (body.seen !== undefined) {
    if (!body.seen || typeof body.seen !== 'object' || Array.isArray(body.seen)) no('seen must be the follow\'s settings as the page showed them.', 400, 'bad_request');
    const shown = presentFollow(f);
    if (SAVED.some(k => k in body.seen && String(body.seen[k] ?? null) !== String(shown[k] ?? null))) no('This follow was changed elsewhere since this page showed it: reload it and save again. Nothing was saved.', 409, 'changed');
  }
  const s = checkSettings(body, presentFollow(f));
  if (s.thin_books && !f.thin_books) await thinSigner(account);
  // Thin books stay on: copying more under them (automatic turned on, a larger order or price limit, a shorter time left
  // or a smaller trade from the trader, sales followed) is the choice of the wallet that accepted them, never another
  // wallet signed in to the account. Narrowing, and turning thin books off, are anyone's.
  if (s.thin_books && f.thin_books && widens(s, f) && String(account.sw || '').toLowerCase() !== f.thin_books_by) {
    no(`Thin books were turned on by ${f.thin_books_by}: copy more under them only from that wallet, or turn thin books off (or on again from this wallet). Nothing was saved.`, 403, 'other_wallet');
  }
  if (s.automatic && !f.automatic) {
    await canAuto(account.id);
    if (before) await before(s);
  }
  const { rows: [r] } = await db.query(
    `UPDATE polymarket_copy_follows SET label = $2, automatic = $3, alerts = $4, order_usd = $5, max_over_cents = $6, follow_sells = $7, min_hours_left = $8, min_leader_usd = $9,
       thin_books = $10, thin_books_by = CASE WHEN NOT $10 THEN NULL WHEN thin_books THEN thin_books_by ELSE $21 END
     WHERE id = $1 AND status = 'active' AND (NOT $10 OR thin_books OR $11)
       AND label IS NOT DISTINCT FROM $12 AND automatic = $13 AND alerts = $14 AND order_usd = $15 AND max_over_cents = $16
       AND follow_sells = $17 AND min_hours_left = $18 AND min_leader_usd = $19 AND thin_books = $20 AND thin_books_by IS NOT DISTINCT FROM $22 RETURNING *`,
    [id, s.label, s.automatic, s.alerts, s.order_usd, s.max_over_cents, s.follow_sells, s.min_hours_left, s.min_leader_usd, s.thin_books, body.accept_risks === true,
      f.label, f.automatic, f.alerts, f.order_usd, f.max_over_cents, f.follow_sells, f.min_hours_left, f.min_leader_usd, f.thin_books,
      s.thin_books && !f.thin_books ? acceptedBy(account) : null, f.thin_books_by]);
  // Written only over the settings this save read (a setting it left out is kept as read, so it must still be that),
  // and thin books accepted against the row as it's written: a save that read them on, after another turned them off,
  // doesn't turn them back on without the notice accepted again.
  if (!r) {
    const now = await load(account, id);
    if (now.status !== 'active') no('This follow has stopped: follow the trader again to start over.', 409, 'stopped');
    if ([...SAVED, 'thin_books_by'].some(k => String(now[k]) !== String(f[k]))) no('This follow was changed elsewhere since it was read: reload it and save again. Nothing was saved.', 409, 'changed');
    no('Read the thin-books risk notice and accept it (accept_risks: true) to copy this trader where the book is thin.', 400, 'not_accepted');
  }
  return { follow: presentFollow(r) };
}

/** Stops following. Never blocked. What copying bought stays in the user's Polymarket wallet. */
async function stop(account, id) {
  const f = await load(account, id);
  if (f.status !== 'active') return { follow: presentFollow(f) };
  const { rows: [r] } = await db.query(`UPDATE polymarket_copy_follows SET status = 'stopped', stop_reason = 'Stopped by you.', stopped_at = now() WHERE id = $1 RETURNING *`, [id]);
  return { follow: presentFollow(r), note: 'What copying bought stays in your Polymarket wallet: sell or redeem it on this page when you choose.' };
}

/* ── one-tap copies: the user's own wallet signs ── */

/**
 * Prepares a copy of a followed trader's trade for the user's own wallet to sign (desk.prepare, main builder code):
 * a buy of `amount_usd` (the follow's amount by default) at no more than the trader's price plus the limit, or a sale
 * of `size` shares at no less than their price minus it. Only trades from the last 24 hours are offered.
 */
async function prepareCopy(account, signalId, input = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  const { rows: [sig] } = /^\d{1,18}$/.test(String(signalId)) ? await db.query('SELECT * FROM polymarket_copy_signals WHERE id = $1', [signalId]) : { rows: [] };
  if (!sig) no('No such trade.', 404, 'not_found');
  const { rows: [f] } = await db.query(`SELECT * FROM polymarket_copy_follows WHERE account_id = $1 AND leader = $2 AND status = 'active'`, [account.id, sig.leader]);
  if (!f) no('Follow this trader to copy their trades.', 403, 'not_following');
  if (Date.now() / 1000 - Number(sig.traded_at) > 86400) no('That trade is over a day old: it isn\'t offered as a copy any more.', 409, 'too_old');
  const over = input.max_over_cents === undefined ? Number(f.max_over_cents) : Number(input.max_over_cents);
  if (!(over >= 0 && over <= 20)) no('max_over_cents must be 0 to 20.');
  const price = Number(sig.price);
  const bound = sig.side === 'BUY' ? { maxPrice: Math.min(0.999, price + over / 100) } : { minPrice: Math.max(0.001, price - over / 100) };
  const order = {
    asset_id: sig.token_id, market_slug: sig.slug, side: sig.side, order_type: 'FAK', max_slippage_pct: 50,
    wallet_type: input.wallet_type, address: input.address,
    ...(sig.side === 'BUY' ? { amount_usd: String(input.amount_usd ?? f.order_usd) } : { size: String(input.size ?? '') }),
  };
  const out = await desk.prepare(account, order, { source: 'copy', copySignalId: Number(sig.id), ...bound });
  return { ...out, copy: { leader: sig.leader, trader_price: price, ...(bound.maxPrice ? { max_price: bound.maxPrice } : { min_price: bound.minPrice }), max_over_cents: over } };
}

/** A signal's side (BUY or SELL), or null: the route decides by it whether the region and pause checks apply. */
async function signalSide(id) {
  if (!/^\d{1,18}$/.test(String(id))) return null;
  const { rows: [r] } = await db.query('SELECT side FROM polymarket_copy_signals WHERE id = $1', [id]);
  return r?.side || null;
}

/* ── automatic copies: RektBull's Session Key ── */

/**
 * One copy order per follow and signal. A copied sale that failed on a read, never signed (`retry_at` set), is the one
 * row a later try records over (retrySales): taken over in place, so the order is still the follow's one for that trade.
 */
async function record(f, sess, sig, fields, client = db, { insertOnly = false } = {}) {
  const { rows: [r] } = await client.query(
    `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, signal_id, side, market, asset_id, outcome, amount_usd, shares, price_limit, status, error, retry_at, attempt)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, CASE WHEN $15::boolean THEN now() + make_interval(secs => ${RETRY_AFTER_S}) END, $16)
     ON CONFLICT (follow_id, signal_id) DO ${insertOnly ? 'NOTHING' : `UPDATE SET session_id = EXCLUDED.session_id, amount_usd = EXCLUDED.amount_usd, shares = EXCLUDED.shares,
       price_limit = EXCLUDED.price_limit, status = EXCLUDED.status, error = EXCLUDED.error, retry_at = EXCLUDED.retry_at, created_at = now(), attempt = EXCLUDED.attempt
       WHERE polymarket_copy_orders.retry_at IS NOT NULL AND polymarket_copy_orders.status = 'failed' AND polymarket_copy_orders.side = 'SELL'
         AND polymarket_copy_orders.order_hash IS NULL AND polymarket_copy_orders.signed_at IS NULL`}
     RETURNING *`,
    [crypto.randomUUID(), f.account_id, f.id, sess?.id || null, sig.id, sig.side, sig.slug, sig.token_id, sig.outcome,
      fields.amount_usd ?? null, fields.shares ?? null, fields.price_limit ?? null, fields.status || 'sending', fields.error ? String(fields.error).slice(0, 300) : null,
      fields.retry === true && sig.side === 'SELL', crypto.randomUUID()]);
  return r || null;
}
const skip = (f, sess, sig, why) => record(f, sess, sig, { status: 'skipped', error: why });

/**
 * Records how a copy order ended. Given the row its try recorded, it lands only while the row is still that try's: a
 * try a later one took over (retrySales, after a stop mid-send) changes nothing. Resolves to the row, or { superseded: true } then.
 */
async function finish(row, status, x = {}) {
  const { id, attempt = null } = row;
  const { rows: [u] } = await db.query(
    `UPDATE polymarket_copy_orders SET status = $2, clob_order_id = $3, filled_usd = $4, filled_shares = $5, error = $6,
       unknown_at = CASE WHEN $2 = 'unknown' THEN now() END,
       retry_at = CASE WHEN $7::boolean AND $2 = 'failed' AND side = 'SELL' AND order_hash IS NULL AND signed_at IS NULL THEN now() + make_interval(secs => ${RETRY_AFTER_S}) END
     WHERE id = $1 AND ($8::uuid IS NULL OR attempt = $8) RETURNING *`,
    [id, status, x.order_id || null, x.filled_usd ?? null, x.filled_shares ?? null, x.error ? String(x.error).slice(0, 300) : null, x.retry === true, attempt]);
  return u || { superseded: true };
}
/** A copy order's try that a later one took over: it writes nothing more and sends nothing. */
class Superseded extends Error {
  constructor() { super('a later try took this copy order over'); this.name = 'Superseded'; }
}

/** Signs and sends `built` with the key, then records what filled. A matched BUY pays makingAmount pUSD for takingAmount shares; a SELL the reverse. */
async function send(row, built, { exit = false, lease = readLease.UNFENCED, priced = null, sizedAt = null } = {}) {
  let sent = false; // from the moment its hash is kept, the order may be on its way
  let posting = false; // past the lease's last check: it goes out
  let answer;
  try {
    // The key and the follow as they are now, held until the order is answered (OPEN_ITEMS 9): one stopped since this
    // copy was planned, or while it's priced and sent, signs nothing, and a stop that lands meanwhile waits for this one
    // order. If they can't be read, nothing is sent (a stop may have just landed); a sale says so, so the user can sell
    // it themselves.
    let read = false;
    let blocked = null;
    let again = false; // a sale not sent now, but tried again (retrySales), priced and sized afresh
    try {
      await auto.clobCredentials(); // the key's CLOB credentials, before the hold: a stop never waits for them (#216 review)
      await auto.withKeyHeld(row.session_id, row.follow_id, async (now, follow, alive) => {
        read = true;
        blocked = !now ? 'the key is gone' : await (exit ? auto.exitBlockedReason(now) : auto.blockedReason(now));
        if (!blocked && !(follow?.status === 'active' && follow.automatic)) blocked = 'you stopped copying this trader automatically';
        // Priced and sized by the follow as the batch read it (`priced`): settings saved since (a smaller order, a tighter
        // price limit, sales no longer followed) mean this one isn't the user's copy any more (#216 review).
        if (!blocked && priced && (exit ? SALE_SETTINGS : COPY_SETTINGS).some(k => String(follow[k]) !== String(priced[k]))) { blocked = 'you changed your copy settings since it was priced'; again = exit; }
        // A sale that waited too long for its hold since it was sized: tried again, sized from a fresh read (#216 review).
        const sizedLate = () => exit && sizedAt && Date.now() - sizedAt > SALE.sizedMaxMs;
        if (!blocked && sizedLate()) {
          blocked = new SizedTooLong(Date.now() - sizedAt).message;
          again = true;
        }
        if (blocked) return;
        // The read's lease, once more just before signing, then checked as the order is posted (#206 review): renewed for
        // LEASE_S, and posted only while most of that is left (lease.held), so no other read can have taken the trader,
        // and copied their next trade, before this one goes out. Lost or too old, nothing is sent (LeaseLost, see stalledRow).
        answer = await auto.sendAsSession(built, async hash => {
          await lease.fence();
          await alive(); // the key and follow still held (#216 review): a hold lost, and so maybe a stop gone through, signs nothing
          if (sizedLate()) throw new SizedTooLong(Date.now() - sizedAt); // checked again after those waits (#220 review)
          sent = true;
          const kept = await db.query('UPDATE polymarket_copy_orders SET order_hash = $2 WHERE id = $1 AND attempt = $3', [row.id, hash, row.attempt]);
          if (!kept.rowCount) { sent = false; throw new Superseded(); } // taken over by a later try: nothing signed, nothing sent
          await alive(); // and again once the hash is kept, just before signing: a hold lost during that write signs nothing
        }, async () => {
          // Signed (its hash was kept before signing, so that alone doesn't say so): what the Health tab counts (#206 review).
          await db.query('UPDATE polymarket_copy_orders SET signed_at = now() WHERE id = $1 AND attempt = $2', [row.id, row.attempt]);
          await alive();
          if (sizedLate()) throw new SizedTooLong(Date.now() - sizedAt); // and once signed, before it's posted (#220 review)
          lease.held(); // last, after the hold's probe (#216 review): posted only while the lease still has its margin
          posting = true;
        });
      });
    } catch (err) {
      if (read) throw err;
      return await finish(row, 'failed', { retry: exit, error: exit
        ? `The trader sold, but RektBull couldn't read your key just before selling (${err.message}): nothing was sold yet. RektBull tries again while the trader's sale is recent; sell it on this page if you want out now.`
        : `Not sent: RektBull couldn't read your key just before signing (${err.message}). Nothing was sent.` });
    }
    if (blocked && again) return await finish(row, 'failed', { retry: true, error: `The trader sold, but ${blocked}: nothing was sold yet. RektBull tries again while the trader's sale is recent; sell it on this page if you want out now.` });
    if (blocked) return await finish(row, 'refused', { error: `Not sent: ${blocked}. Nothing was sent.` });
    if (!answer.success) return await finish(row, 'failed', { error: `Polymarket refused it: ${answer.errorMsg || answer.error || 'no reason given'}` });
    // 'delayed' or 'live': it may still fill, so it counts in full until auto.reconcile() reads it (audit B, finding 6).
    if (!auto.finalAnswer(answer)) return await finish(row, 'unknown', { order_id: answer.orderID, error: `Polymarket answered '${answer.status || 'nothing'}': it may still fill. RektBull is checking.` });
    const making = answer.status === 'matched' ? Number(answer.makingAmount || 0) / 1e6 : 0;
    const taking = answer.status === 'matched' ? Number(answer.takingAmount || 0) / 1e6 : 0;
    const [usd, shares] = built.summary.side === 'BUY' ? [making, taking] : [taking, making];
    if (!(usd > 0)) return await finish(row, 'unfilled', { order_id: answer.orderID, filled_usd: 0, filled_shares: 0 });
    return await finish(row, 'filled', { order_id: answer.orderID, filled_usd: usd, filled_shares: shares });
  } catch (err) {
    if (err instanceof Superseded) return { superseded: true }; // the row is the later try's now: it isn't touched
    // Once it may be on its way, it's never taken as failed: a lost answer, or one that couldn't be recorded, leaves it
    // unknown (counted in full, its sale's shares held), read back from Polymarket by its hash. Signed and stopped before
    // posting (the lease), it was never sent.
    // Sized too long before it would have gone out: never posted. Before its hash was kept it's tried again, sized
    // afresh; once kept (it may have been signed), it isn't, as for a lost hold below (#220 review).
    if (err instanceof SizedTooLong && !posting) {
      return finish(row, 'failed', { retry: !sent, error: `The trader sold, but ${err.message}: ${sent ? 'nothing was sold. Sell it on this page if you want to.' : "nothing was sold yet. RektBull tries again while the trader's sale is recent; sell it on this page if you want out now."}` });
    }
    // Signed but stopped before posting because the hold was lost: never sent.
    if (err instanceof db.HoldLost && !posting) {
      // Lost before its hash was kept (`sent`): a sale is tried again. Once it's kept, it isn't (finish sets a retry only
      // on a row with no hash and nothing signed), though nothing was signed or sold.
      return finish(row, 'failed', { retry: exit && !sent, error: exit
        ? `The trader sold, but ${err.message} just before selling: ${sent ? 'nothing was sold. Sell it on this page if you want to.' : "nothing was sold yet. RektBull tries again while the trader's sale is recent; sell it on this page if you want out now."}`
        : `Not sent: ${err.message} just before it was sent. Nothing was sent.` });
    }
    if (sent && !(err instanceof readLease.LeaseLost && !posting)) {
      return finish(row, 'unknown', { order_id: answer?.orderID, error: answer
        ? `It was sent, but its result couldn't be recorded (${err.message}): it may have filled. RektBull is checking, and counts it at its full amount until then.`
        : `No answer from Polymarket (${err.message}): it may have filled. RektBull is checking, and counts it at its full amount until then.` });
    }
    throw err;
  }
}

const refusedOr = (row, err) => finish(row, err?.isOrderRefused ? 'refused' : 'failed', { error: err.message });

/** Why a copy a stalled read recorded wasn't sent (see stalled()). */
const STALLED = {
  BUY: 'Not copied: RektBull\'s read of this trader stalled before copying it and a later read had taken over, so it wasn\'t copied out of order. Nothing was sent.',
  SELL: 'The trader sold, but RektBull\'s read of them stalled before copying it and a later read had taken over, so it wasn\'t copied out of order: nothing was sold. Sell it on this page if you want out.',
};
/** A copy order recorded, then its read's lease lost before it was sent: skipped, saying why, and the read ends. */
async function stalledRow(row, side, err) {
  await finish(row, 'skipped', { error: STALLED[side] });
  throw err;
}

/**
 * A book a trader can set the price of (audit B, finding 5): copies are priced from the trader's own fill, so in a thin
 * market they could rest orders far from fair value and trade with themselves to set it. Copies trade only where the
 * best bid and ask are close and the market has depth, unless the user opted into thin books for this trader (`f`);
 * never where the book has no bid or no ask. A reason, or null.
 */
function thinBook(book, market, f) {
  const bid = Number(book.best_bid); const ask = Number(book.best_ask);
  if (!(bid > 0) || !(ask > 0)) return 'its order book has no bid or no ask';
  if (f.thin_books) return null;
  if (ask - bid > env.polymarketCopyMaxSpreadCents / 100 + 1e-9) return `the best bid (${cents(bid)}) and ask (${cents(ask)}) are more than ${env.polymarketCopyMaxSpreadCents}¢ apart`;
  if (!(Number(market.liquidity_usd) >= env.polymarketCopyMinLiquidityUsd)) return `its liquidity ($${Math.round(Number(market.liquidity_usd) || 0).toLocaleString('en-US')}) is under $${env.polymarketCopyMinLiquidityUsd.toLocaleString('en-US')}`;
  return null;
}

/**
 * The follow as the thin-book check sees it: thin books are waived only if the follow, read again now, is still active,
 * still opted in, and still has every setting this copy was made by (`f`, read by the batch). An opt-out, or any other
 * change saved since, means the spread and liquidity checks apply: the waiver is never combined with older settings.
 */
async function thinBooksNow(f, sess) {
  const { rows: [r] } = await db.query(`SELECT * FROM polymarket_copy_follows WHERE id = $1 AND status = 'active'`, [f.id]);
  const same = r && COPY_SETTINGS.every(k => String(r[k]) === String(f[k]));
  // ...and accepted by the wallet that authorised the Session Key this copy trades with, never another wallet's choice
  return { ...f, thin_books: !!same && r.thin_books === true && r.thin_books_by === String(sess.signer).toLowerCase(), by: r?.thin_books_by };
}

/**
 * Why the book is too thin to copy into, or null. The follow is read again only when the waiver would decide it (the
 * batch saw thin books on, and the book fails the spread or liquidity check), so a deep book never waits on that read.
 */
async function thinRefusal(book, market, f, sess) {
  const strict = thinBook(book, market, { ...f, thin_books: false });
  if (!strict || !f.thin_books) return strict;
  const now = await thinBooksNow(f, sess);
  const why = thinBook(book, market, now);
  return why && now.by && now.by !== String(sess.signer).toLowerCase()
    ? `${why} (thin books were turned on by ${now.by}, not ${String(sess.signer).toLowerCase()}, whose key copies: turn them on again with it)` : why;
}

/** The trader bought: a fill-and-kill buy within the user's limits and price limit, or the reason it wasn't. */
async function copyBuy(f, sess, sig, lease = readLease.UNFENCED) {
  if (Number(sig.usd) < Number(f.min_leader_usd)) return null; // smaller than the user's minimum: not a signal for them
  if (await services.isPaused('predictions') || await services.isPaused('predictions_copy')) return skip(f, sess, sig, 'Automatic copies are paused by RektBull for now: nothing was bought.');
  const why = await auto.blockedReason(sess);
  if (why) return skip(f, sess, sig, `Not copied: ${why}.`);
  const limit = Math.min(0.999, Number(sig.price) + Number(f.max_over_cents) / 100);
  // The 24-hour check and the record under the session's lock, with the AI's entries for the same key (audit B, 3).
  // Fenced (lib/readLease.js): a read whose lease another read has taken since records no order, so it can't send one
  // after that read's later trades (#206 review). The session's lock first, then the trader's row, as everywhere.
  const got = await auto.withSessionLock(sess.id, async c => {
    await lease.fence(c);
    const room = Number(sess.max_day_usd) - await auto.usedToday(sess.id, c);
    const amount = floor2(Math.min(Number(f.order_usd), Number(sess.max_order_usd), room));
    if (amount < MIN_COPY_USD) return { full: true };
    return { amount, row: await record(f, sess, sig, { amount_usd: amount, price_limit: limit }, c) };
  });
  if (got.full) return skip(f, sess, sig, `Not copied: your 24-hour limit of $${Number(sess.max_day_usd)} is used up.`);
  const { amount, row } = got;
  if (!row) return null; // already copied
  try {
    const { book, market } = await desk.context(sig.token_id, sig.slug);
    const left = market.end_date ? (new Date(market.end_date) - Date.now()) / 3600000 : null;
    if (left !== null && left < Number(f.min_hours_left)) return finish(row, 'refused', { error: `The market closes in ${Math.max(0, Math.round(left))} hours, under your ${Number(f.min_hours_left)}: not copied.` });
    const thin = await thinRefusal(book, market, f, sess);
    if (thin) return finish(row, 'refused', { error: `Not copied: ${thin}, so the trader's price may not be a fair one. Nothing was sent.` });
    const b = builders.ai(); // copies are trades RektBull places: the AI builder code
    const built = orders.build({ asset_id: sig.token_id, side: 'BUY', order_type: 'FAK', amount_usd: String(amount), max_slippage_pct: env.polymarketCopyMaxSlippagePct }, {
      book, platformFee: market.platform_fee, builder: b.code, takerBps: b.takerBps, makerBps: b.makerBps, walletType: 'deposit', wallet: sess.wallet, signer: sess.wallet,
    });
    if (Number(built.summary.price) > limit) {
      return finish(row, 'refused', { error: `Buying $${amount} now would pay up to ${cents(built.summary.price)}, past the trader's ${cents(sig.price)} plus your ${Number(f.max_over_cents)}¢: not chased. Nothing was sent.` });
    }
    return await send(row, built, { lease, priced: f });
  } catch (err) {
    if (err instanceof readLease.LeaseLost) return stalledRow(row, 'BUY', err);
    return refusedOr(row, err);
  }
}

/**
 * What copying bought (and hasn't sold) for this follow in this outcome, in shares. A sale whose outcome isn't known yet
 * (being sent, or no clear answer) counts as sold in full until it's read back, so the next sale is never sized against
 * shares it may already have sold (and so never reaches the user's own). With `wallet`, only what copying bought and
 * sold in that Deposit Wallet (OPEN_ITEMS 9): after the account authorises another one, a sale there is never sized
 * from shares bought in the first, so never sells the new wallet's own shares of that outcome.
 */
const IN_WALLET = `($3::text IS NULL OR session_id IN (SELECT id FROM polymarket_sessions WHERE lower(wallet) = lower($3::text)))`;
async function copiedShares(followId, assetId, wallet = null) {
  const { rows: [r] } = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN status = 'filled' AND side = 'BUY' THEN filled_shares
                              WHEN status = 'filled' THEN -filled_shares
                              WHEN side = 'SELL' AND status IN ('sending', 'unknown') THEN -COALESCE(shares, 0) END), 0) AS n
     FROM polymarket_copy_orders WHERE follow_id = $1 AND asset_id = $2 AND ${IN_WALLET}`, [followId, assetId, wallet]);
  return Math.max(0, Number(r.n));
}

/**
 * Copying's claim to an outcome in a Deposit Wallet, follow by follow (OPEN_ITEMS 9): the wallet's history in it replayed
 * in order, from copying's first filled buy there. A filled copied buy adds to its follow's claim. A filled copied sale
 * takes off its own follow's, and the wallet's sale it shows up as isn't counted as the user's. Any other sale by the
 * wallet was the user's, by hand: it comes off the claims there are at that moment, shared between the follows in
 * proportion. Buys by hand add nothing. So a hand sale counts against copying's shares first, once, and only against
 * those copying held then: copying bought 40, the user sold 40 and bought 40 again, and none are copying's; the user then
 * sells those and copying buys 40 more, and those 40 are. Only sales Polymarket answered as filled count as copying's: one
 * still unresolved is the user's here, so it can only lower a claim, never raise one (#214 review). A trades read that
 * can't be completed is an error. Returns a Map of follow id to shares.
 */
async function claims(assetId, wallet) {
  const { rows } = await db.query(
    `SELECT follow_id, side, filled_shares, floor(extract(epoch from COALESCE(signed_at, created_at)))::bigint AS at
     FROM polymarket_copy_orders
     WHERE asset_id = $1 AND status = 'filled' AND filled_shares > 0
       AND session_id IN (SELECT id FROM polymarket_sessions WHERE lower(wallet) = lower($2))
     ORDER BY COALESCE(signed_at, created_at), id`, [String(assetId), wallet]);
  const out = new Map();
  const first = rows.find(r => r.side === 'BUY');
  if (!first) return out;
  const start = Number(first.at);
  const { trades, complete } = await pm.trades(wallet, { start: start - 1, pages: 5 });
  if (!complete) throw new Error('the wallet has more trades since copying bought than RektBull reads at once');
  // A copied order is placed in time when it was signed, just before it was posted (`signed_at`): a fill-and-kill order
  // is matched only once posted, so a wallet sale from an earlier second came before it, whenever the order was recorded
  // (#214 review). Within the same second (Polymarket's trades are to the second) copying's goes first: a buy then
  // takes that sale, if it was the user's, which leaves copied shares unsold rather than selling the user's own.
  const events = [
    ...rows.filter(r => Number(r.at) >= start).map((r, i) => ({ at: Number(r.at), order: 0, i, kind: r.side === 'BUY' ? 'buy' : 'copied_sale', follow: r.follow_id, n: Number(r.filled_shares) })),
    ...(trades || []).filter(t => String(t.token_id) === String(assetId) && String(t.side).toUpperCase() === 'SELL' && Number(t.timestamp) >= start)
      .map((t, i) => ({ at: Number(t.timestamp), order: 1, i, kind: 'sale', n: Number(t.size) || 0 })),
  ].sort((x, y) => x.at - y.at || x.order - y.order || x.i - y.i);
  let copiedSold = 0; // copying's sales whose fills haven't shown up among the wallet's sales yet
  for (const e of events) {
    if (e.kind === 'buy') out.set(e.follow, (out.get(e.follow) || 0) + e.n);
    else if (e.kind === 'copied_sale') { out.set(e.follow, Math.max(0, (out.get(e.follow) || 0) - e.n)); copiedSold += e.n; } else {
      const ours = Math.min(copiedSold, e.n); copiedSold -= ours;
      const byHand = e.n - ours;
      const total = [...out.values()].reduce((x, y) => x + y, 0);
      if (byHand > 0 && total > 0) {
        const cut = Math.min(byHand, total);
        for (const [k, v] of out) out.set(k, v - v * cut / total);
      }
    }
  }
  return out;
}

/** Whether a copied buy in this outcome is still being read back from Polymarket (it may have filled). */
async function buyPending(followId, assetId, wallet = null) {
  const { rows: [r] } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM polymarket_copy_orders WHERE follow_id = $1 AND asset_id = $2 AND side = 'BUY' AND status IN ('sending', 'unknown') AND ${IN_WALLET}) AS p`,
    [followId, assetId, wallet]);
  return r.p;
}

/** The trader sold: sell the same share of what copying bought for them, at no less than their price minus the limit. */
async function copySell(f, sess, sig, lease = readLease.UNFENCED) {
  if (!f.follow_sells) return null;
  const copied = await copiedShares(f.id, sig.token_id, sess.wallet); // in this Deposit Wallet only
  if (!(copied >= 0.01)) {
    // A copied buy still being read back may hold shares: the sale isn't dropped silently, the user is told.
    if (await buyPending(f.id, sig.token_id, sess.wallet)) return skip(f, sess, sig, 'The trader sold, but what copying bought for them is still being checked with Polymarket: nothing was sold. Sell it on this page if you want out.');
    return null; // copying holds none of it: nothing to follow
  }
  const why = await auto.exitBlockedReason(sess); // a sale is never stopped by a pause or the region
  if (why) return skip(f, sess, sig, `The trader sold, but RektBull can't sell for you: ${why}. Sell it on this page.`);
  const floor = Math.max(0.001, Number(sig.price) - Number(f.max_over_cents) / 100);
  let held; let after; let claim = copied; let sizedAt = null;
  try {
    // Read fresh, not from the cache: a copy bought seconds ago, or the trader's sale, must show.
    held = (await markets.positionsFor(sess.wallet, { fresh: true })).positions.find(p => p.asset_id === String(sig.token_id))?.size || 0;
    after = (await markets.positionsFor(sig.leader, { fresh: true })).positions.find(p => p.asset_id === String(sig.token_id))?.size || 0;
    // What the user sold by hand since copying bought is taken off copying's shares first (OPEN_ITEMS 9), whatever the
    // positions read shows: it can lag or leave an outcome out, and a sale sized without it could sell the user's own.
    claim = Math.min(copied, (await claims(sig.token_id, sess.wallet)).get(f.id) || 0);
    sizedAt = Date.now();
  } catch (err) {
    return record(f, sess, sig, { status: 'failed', retry: true, price_limit: floor, error: `The trader sold, but your positions or trades couldn't be read from Polymarket (${err.message}): nothing was sold yet. RektBull tries again while the trader's sale is recent; sell it on this page if you want out now.` });
  }
  if (!(claim >= 0.01)) return skip(f, sess, sig, 'The trader sold, but you sold what copying bought for them yourself since: nothing was sold. What you hold now is yours, not copying\'s.');
  // Polymarket's figures can lag a copy bought moments ago: when they show none, what copying bought is tried (Polymarket
  // refuses a sale of shares the wallet doesn't hold, and the reason is recorded).
  const mine = held >= 0.01 ? Math.min(claim, held) : claim;
  const fraction = left => (left < 0.01 ? 1 : Math.min(1, Number(sig.shares) / (left + Number(sig.shares))));
  let shares = floor2(mine * fraction(after));
  const row = await db.tx(async c => { await lease.fence(c); return record(f, sess, sig, { shares, price_limit: floor }, c); }); // fenced, as a buy
  if (!row) return null;
  try {
    const { book, market } = await desk.context(sig.token_id, sig.slug);
    // What the trader has left, also from Polygon itself: the Data API's positions can lag a sale it hasn't indexed yet
    // (seen first in its fill), and a sale of all 100 would then read as half (#203 review). The lower of the two is
    // taken; when Polygon can't be read, the Data API's alone.
    try {
      const chain = await require('./wallets').sharesOf(sig.leader, sig.token_id, { positionSystem: market.position_system });
      if (chain < after) { after = chain; shares = floor2(mine * fraction(after)); }
    } catch (err) {
      logger.warn('Polymarket copy: the trader\'s shares couldn\'t be read from Polygon (the Data API\'s figure is used)', { leader: sig.leader, token: sig.token_id, error: err.message });
    }
    if (mine - shares < Number(book.min_order_size)) shares = floor2(mine); // too little would be left to sell later
    // Only while the row is still this try's: one a later try took over keeps that try's size (#228 review).
    if (shares !== Number(row.shares)) {
      const kept = await db.query('UPDATE polymarket_copy_orders SET shares = $2 WHERE id = $1 AND attempt = $3', [row.id, shares, row.attempt]);
      if (!kept.rowCount) throw new Superseded();
    }
    let thin;
    try { thin = await thinRefusal(book, market, f, sess); } catch (err) {
      return finish(row, 'failed', { retry: true, error: `The trader sold, but your thin-books choice couldn't be read (${err.message}) and the book is thin: nothing was sold yet. RektBull tries again while the trader's sale is recent; sell it on this page if you want out now.` });
    }
    if (thin) return finish(row, 'refused', { error: `The trader sold, but ${thin}, so the price may not be a fair one: nothing was sold. Sell it on this page if you want out.` });
    const b = builders.ai();
    const built = orders.build({ asset_id: sig.token_id, side: 'SELL', order_type: 'FAK', size: String(shares), max_slippage_pct: env.polymarketCopyMaxSlippagePct }, {
      book, platformFee: market.platform_fee, builder: b.code, takerBps: b.takerBps, makerBps: b.makerBps, walletType: 'deposit', wallet: sess.wallet, signer: sess.wallet,
    });
    if (Number(built.summary.price) < floor) {
      return finish(row, 'refused', { error: `Selling ${shares} shares now would take bids down to ${cents(built.summary.price)}, under the trader's ${cents(sig.price)} minus your ${Number(f.max_over_cents)}¢: nothing was sold. Sell it on this page if you want out.` });
    }
    return await send(row, built, { exit: true, lease, priced: f, sizedAt });
  } catch (err) {
    if (err instanceof Superseded) return { superseded: true }; // the row is the later try's now: it isn't touched
    if (err instanceof readLease.LeaseLost) return stalledRow(row, 'SELL', err);
    return refusedOr(row, err);
  }
}

/** One signal for one follow: an alert, and an automatic copy when the follow has them. */
async function onSignal(f, sig, lease = readLease.UNFENCED) {
  await alert(f, sig);
  return copyOne(f, sig, lease);
}

/** The alert for one signal, if the follow has them (once per signal: deduplicated). */
async function alert(f, sig) {
  const automatic = f.automatic && !autoWhyOff();
  if (f.alerts && (sig.side === 'BUY' ? Number(sig.usd) >= Number(f.min_leader_usd) : true)) {
    const who = f.label || short(sig.leader);
    await require('../services/myAgents').raise(f.account_id, [{
      kind: 'polymarket_copy', severity: 'medium', wallet: sig.leader, dedupe: `pmcopy:${sig.id}`,
      title: `${who} ${sig.side === 'BUY' ? 'bought' : 'sold'} ${sig.outcome || 'shares'} at ${cents(sig.price)} ($${Math.round(Number(sig.usd))}): ${sig.title || sig.slug || 'a Polymarket market'}`,
      detail: {
        leader: sig.leader, side: sig.side, signal_id: Number(sig.id), automatic, link: `/predictions?signal=${sig.id}#copy-card`,
        reasons: [{ text: automatic ? 'RektBull copies it automatically within your limits; see what it did on the Predictions page.' : 'Review and copy it on the Predictions page: your wallet signs.', source: pm.SOURCES.data }],
      },
    }]).catch(err => logger.warn('Polymarket copy alert failed', { error: err.message }));
  }
}

/** The automatic copy of one signal, when the follow has them. */
async function copyOne(f, sig, lease = readLease.UNFENCED) {
  if (!(await wouldCopy(f, sig))) return null;
  if (Date.now() / 1000 - Number(sig.traded_at) > env.polymarketCopyMaxAgeS) {
    const late = `Read ${Math.round((Date.now() / 1000 - Number(sig.traded_at)) / 60)} minutes after the trade, too late to copy at the trader's price: nothing was sent.`;
    return skip(f, null, sig, sig.side === 'SELL' ? `${late} Sell it on this page if you want out.` : late);
  }
  const { rows: [sess] } = await db.query(`SELECT * FROM polymarket_sessions WHERE account_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1`, [f.account_id]);
  if (!sess) {
    await db.query(`UPDATE polymarket_copy_follows SET automatic = false WHERE id = $1`, [f.id]);
    return skip(f, null, sig, 'Your automatic-trading key has ended, so automatic copies are off: copy by hand, or turn automatic trading on again.');
  }
  return sig.side === 'BUY' ? copyBuy(f, sess, sig, lease) : usage.protective(() => copySell(f, sess, sig, lease));
}

/** A trade the follow couldn't be read for, just before copying it, with the follow as the pass read it: its alert (as
 *  for any trade), and a failed copy if it would have copied it (a sale: of something copying bought for this trader). */
async function readFailed(f, sig, err) {
  await alert(f, sig);
  if (!(await wouldCopy(f, sig))) return null;
  const why = String(err.message).slice(0, 120);
  return record(f, null, sig, { status: 'failed', retry: true, error: sig.side === 'SELL'
    ? `The trader sold, but RektBull couldn't read your copy settings just before selling (${why}): nothing was sold yet. RektBull tries again while the trader's sale is recent; sell it on this page if you want out now.`
    : `Not copied: RektBull couldn't read your copy settings just before copying (${why}). Nothing was sent.` });
}

/** Whether an automatic copy would act on this signal: a buy at least the user's minimum; a sale of something copying
 *  bought for this trader. */
async function wouldCopy(f, sig) {
  if (!f.automatic || autoWhyOff()) return false;
  return sig.side === 'BUY' ? Number(sig.usd) >= Number(f.min_leader_usd)
    : Boolean(f.follow_sells && (await copiedShares(f.id, sig.token_id) >= 0.01 || await buyPending(f.id, sig.token_id)));
}

/**
 * A trade this read recorded but stopped before copying, its lease another read's by then (#206 review): only this read
 * would have copied it (the signal is recorded, so no other read takes it as new), and copying it now could land after
 * that read's later trades. Its alert, as for any trade, and a skipped copy that says why, if it would have copied it.
 * Recorded only if the trade has no copy order yet: one it has is left as it is, such as a sale the copy pass's recovery
 * queued to try again (retrySales), which this read's sender, stopped, handed over (#240 review).
 */
async function stalled(f, sig) {
  await alert(f, sig);
  if (!(await wouldCopy(f, sig))) return null;
  return record(f, null, sig, { status: 'skipped', error: STALLED[sig.side] }, db, { insertOnly: true });
}

/**
 * Reads one trader from where it was left (less two minutes), records their new trades, and copies them. `via`: what
 * started the read ('stream': the live feed saw their trade; 'poll').
 */
async function watch(leader, { via = 'poll', lease = readLease.UNFENCED } = {}) {
  await db.query('UPDATE polymarket_copy_leaders SET checked_at = now() WHERE leader = $1', [leader]);
  const { rows: [l] } = await db.query('SELECT * FROM polymarket_copy_leaders WHERE leader = $1', [leader]);
  if (!l) return 0;
  let read;
  try { read = await pm.trades(leader, { start: Number(l.since) - LOOKBACK_S }); } catch (err) {
    await db.query('UPDATE polymarket_copy_leaders SET error = $2 WHERE leader = $1', [leader, String(err.message).slice(0, 300)]);
    return 0;
  }
  const groups = groupTrades(read.trades).filter(g => g.traded_at >= Number(l.since) - LOOKBACK_S).reverse(); // oldest first
  const n = await signals(leader, l, groups, via, lease);
  const newest = Math.max(Number(l.since), ...groups.map(g => g.traded_at));
  // Never moved back, and fenced: a read whose lease lapsed (readLease) and finishes late can't undo a later read's
  // progress. Its signals and orders are unique per trade and per follow, so it can't copy a trade twice either.
  await db.tx(async c => {
    await lease.fence(c);
    await c.query('UPDATE polymarket_copy_leaders SET since = GREATEST(since, $2), read_at = now(), error = NULL WHERE leader = $1', [leader, newest]);
  });
  return n;
}

/**
 * Records a trader's trades (`groups`, oldest first) as signals and copies the new ones for each follow, returning how
 * many were new. A trade already recorded from its fill (`via` 'fill') and now read from the Data API is that fill's
 * check: confirmed_at, and the Data API's block time for its traded_at (a fill's is when its log arrived, unless the node
 * gave the block's). A gap between the two is logged; the copy has already been made from the fill.
 */
async function signals(leader, l, groups, via, lease = readLease.UNFENCED) {
  const fresh = [];
  let lost = null; // the lease another read's (#206 review): nothing more recorded or copied, and the read ends
  for (const g of groups) {
    let rows;
    try {
      ({ rows } = await db.tx(async c => {
        await lease.fence(c);
        return c.query(
          `INSERT INTO polymarket_copy_signals (leader, side, token_id, condition_id, slug, event_slug, title, outcome, price, shares, usd, traded_at, tx_hash, via)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) ON CONFLICT (leader, tx_hash, token_id, side) DO NOTHING RETURNING *`,
          [leader, g.side, g.token_id, g.condition_id, g.slug, g.event_slug, g.title, g.outcome, g.price.toFixed(6), g.shares.toFixed(6), g.usd.toFixed(6), g.traded_at, g.tx_hash, via]);
      }));
    } catch (err) {
      if (!(err instanceof readLease.LeaseLost)) throw err;
      lost = err;
      break;
    }
    if (!rows.length) { if (via !== 'fill') await confirm(leader, g); continue; }
    // A market already copied from this transaction's fills but shown by the Data API as another outcome or side:
    // recorded, never copied a second time (it would be the same trade); logged, since the two should agree. Another
    // market in the same transaction is another trade, copied as usual (#203 review). A trade the Data API names no
    // market for can't be told apart, so it isn't copied a second time either.
    if (via !== 'fill') {
      const { rows: [f] } = await db.query(
        `SELECT id FROM polymarket_copy_signals WHERE leader = $1 AND tx_hash = $2 AND via = 'fill' AND ($3::text IS NULL OR condition_id IS NULL OR condition_id = $3) LIMIT 1`,
        [leader, g.tx_hash, g.condition_id || null]);
      if (f) {
        logger.warn('Polymarket copy: the Data API shows a trade its fills didn\'t (not copied again)', { leader, tx: g.tx_hash, signal: Number(rows[0].id), fill_signal: Number(f.id), token: g.token_id, side: g.side });
        continue;
      }
    }
    // Only what happened after the first follow: the first read's window reaches two minutes back.
    if (g.traded_at >= Number(l.since) - (l.read_at ? LOOKBACK_S : 0)) fresh.push(rows[0]);
  }
  if (fresh.length) {
    const { rows: follows } = await db.query(`SELECT * FROM polymarket_copy_follows WHERE leader = $1 AND status = 'active' ORDER BY created_at`, [leader]);
    const before = (first, sig) => Math.floor(new Date(first.created_at).getTime() / 1000) > Number(sig.traded_at); // before this user followed (block times are whole seconds)
    const done = new Set();
    const copyAll = async () => {
      for (const sig of fresh) {
        for (const first of follows) {
          if (before(first, sig)) continue;
          // Each signal with the follow as it is now: a stop or a change saved during the pass applies to the next signal.
          // A failed read fails this follow's copy of this signal only, as a failed copy does, never the rest of the pass.
          let f;
          try {
            ({ rows: [f] } = await db.query(`SELECT * FROM polymarket_copy_follows WHERE status = 'active' AND id = $1`, [first.id]));
          } catch (err) {
            logger.error('Polymarket copy failed', { follow: first.id, signal: sig.id, error: err.message });
            // The signal is already recorded, so no later pass copies it: say so on the page, as a failed copy.
            await readFailed(first, sig, err).catch(e => logger.error('Polymarket copy failure not recorded', { follow: first.id, signal: sig.id, error: e.message }));
            done.add(`${sig.id}|${first.id}`);
            continue;
          }
          if (f) {
            await onSignal(f, sig, lease).catch(err => {
              if (err instanceof readLease.LeaseLost) throw err; // the read ends: see below
              logger.error('Polymarket copy failed', { follow: first.id, signal: sig.id, error: err.message });
            });
          }
          done.add(`${sig.id}|${first.id}`);
        }
      }
    };
    if (!lost) {
      try { await copyAll(); } catch (err) {
        if (!(err instanceof readLease.LeaseLost)) throw err;
        lost = err;
      }
    }
    // The trades this read recorded but didn't get to copy: told, as skipped (stalled()), never copied late.
    if (lost) {
      for (const sig of fresh) {
        for (const first of follows) {
          if (before(first, sig) || done.has(`${sig.id}|${first.id}`)) continue;
          await stalled(first, sig).catch(e => logger.error('Polymarket copy: a stalled read\'s trade not recorded as skipped', { follow: first.id, signal: sig.id, error: e.message }));
        }
      }
    }
    logger.info('Polymarket trader read', { leader, via, trades: fresh.length, follows: follows.length, ...(lost ? { stalled: true } : {}) });
  }
  if (lost) throw lost;
  return fresh.length;
}

/** The Data API's word on a trade first recorded from its fill (see signals()). */
async function confirm(leader, g) {
  const { rows: [s] } = await db.query(
    `UPDATE polymarket_copy_signals SET confirmed_at = now(), traded_at = LEAST(traded_at, $5)
      WHERE leader = $1 AND tx_hash = $2 AND token_id = $3 AND side = $4 AND via = 'fill' AND confirmed_at IS NULL RETURNING id, shares, price`,
    [leader, g.tx_hash, g.token_id, g.side, g.traded_at]);
  if (s && (Math.abs(Number(s.shares) - g.shares) > Math.max(0.01, g.shares * 0.01) || Math.abs(Number(s.price) - g.price) > 0.005)) {
    logger.warn('Polymarket copy: a fill and the Data API disagree on a trade', {
      leader, signal: Number(s.id), tx: g.tx_hash, fill: { shares: Number(s.shares), price: Number(s.price) }, data_api: { shares: g.shares, price: g.price },
    });
  }
}

/**
 * The live feed's fills as trades (copyStream.js, fillOf): one per transaction, outcome and side, the fills added up.
 * Side 0 is a buy (the order gave pUSD, makerAmountFilled, for shares, takerAmountFilled), 1 a sale (shares for pUSD);
 * both in 6 decimals. Price: pUSD per share, which must be between 0 and 1.
 */
function groupFills(fills) {
  const by = new Map(); const seen = new Set();
  for (const f of fills || []) {
    if (!f || seen.has(f.key) || ![0, 1].includes(f.side) || !/^\d{1,80}$/.test(String(f.token)) || !/^0x[0-9a-f]{64}$/.test(lower(f.tx))) continue;
    seen.add(f.key);
    const making = Number(f.making) / 1e6; const taking = Number(f.taking) / 1e6;
    const side = f.side === 0 ? 'BUY' : 'SELL';
    const shares = side === 'BUY' ? taking : making; const usd = side === 'BUY' ? making : taking;
    if (!(shares > 0) || !(usd > 0)) continue;
    const k = `${lower(f.tx)}|${f.token}|${side}`;
    const g = by.get(k) || { side, token_id: String(f.token), tx_hash: lower(f.tx), traded_at: 0, shares: 0, usd: 0 };
    g.shares += shares; g.usd += usd; g.traded_at = Math.max(g.traded_at, Number(f.at) || 0);
    by.set(k, g);
  }
  return [...by.values()].map(g => ({ ...g, price: g.usd / g.shares })).filter(g => g.price > 0 && g.price < 1).sort((a, b) => a.traded_at - b.traded_at);
}

/**
 * Records and copies a trader's trades straight from the live feed's fills (readNow), the market each outcome is in named
 * by Gamma (its token). Not before the trader's first read (it sets where copying starts), and not a trade whose market
 * can't be named: the Data API's read records those.
 */
async function fromFills(leader, fills, lease = readLease.UNFENCED) {
  const { rows: [l] } = await db.query('SELECT * FROM polymarket_copy_leaders WHERE leader = $1', [leader]);
  if (!l || !l.read_at) return 0;
  const named = [];
  for (const g of groupFills(fills)) {
    let m;
    try { m = await pm.marketByToken(g.token_id); } catch (err) { logger.warn('Polymarket copy: a fill\'s market couldn\'t be named (the Data API read records it)', { leader, token: g.token_id, error: err.message }); continue; }
    if (!m?.slug) continue;
    let outcomes = []; let ids = [];
    try { outcomes = JSON.parse(m.outcomes || '[]'); ids = JSON.parse(m.clobTokenIds || '[]').map(String); } catch { /* unnamed outcome */ }
    named.push({ ...g, condition_id: m.conditionId || null, slug: m.slug, event_slug: m.events?.[0]?.slug || null, title: m.question || null, outcome: outcomes[ids.indexOf(g.token_id)] || null });
  }
  return named.length ? signals(leader, l, named, 'fill', lease) : 0;
}

/**
 * Copied sales that failed on a read (positions, trades, the key, the thin-books choice; never signed) tried again, under
 * the trader's lease as a read is (OPEN_ITEMS 9): every RETRY_AFTER_S while the trader's sale is still recent enough to
 * copy (POLYMARKET_COPY_MAX_AGE_S), with the same checks (copyOne), and only while the trader hasn't traded that outcome
 * since: a later trade of theirs there is copied in its own order, never after a sale that came before it. A try that
 * fails on a read again is tried again; one with nothing left to sell stops trying. Returns how many were tried.
 */
const KEY_ENDED = 'The trader sold, but automatic trading was stopped before RektBull could try again: nothing was sold, and it won\'t be tried again. Sell it on this page if you want out.';
async function retrySales(leader, lease = readLease.UNFENCED) {
  // A sale a stopped (or stalled) service left 'sending' with nothing signed (#220 review). Its sender held this trader's
  // lease to record it; this pass holds it now, so that lease has lapsed, and a sender whose lease lapsed never posts
  // (its next lease.fence() fails, and lease.held() refuses once LEASE_S - POST_MARGIN_S has passed since its last
  // fence). With no hash kept, nothing was signed, so it was never sent: tried again now, as one that failed on a read
  // is. One with its hash kept may have gone out, and is read back instead (auto.reconcile). Only under a real lease.
  // Its try is retired in the same write (a new attempt): should its sender ever go on, what it writes after (its hash,
  // its shares, a result, or 'skipped' for a lost lease) lands nowhere, and the retry stays due (#228 review).
  if (lease !== readLease.UNFENCED) {
    await db.query(
      `UPDATE polymarket_copy_orders o SET status = 'failed', retry_at = now(), attempt = gen_random_uuid(),
         error = 'The trader sold, but RektBull stopped before selling it: nothing was sold yet. RektBull tries again while the trader''s sale is recent; sell it on this page if you want out now.'
       FROM polymarket_copy_signals s
       WHERE s.id = o.signal_id AND s.leader = $1 AND o.side = 'SELL' AND o.status = 'sending' AND o.order_hash IS NULL AND o.signed_at IS NULL
         AND o.created_at < now() - make_interval(secs => $2)`, [leader, STOPPED_AFTER_S]);
  }
  // A retry belongs to the automatic trading it was recorded under: once the account's key was revoked after it (the user
  // stopped automatic trading, or unlinked the wallet), it's never tried, even under a key authorized since (#240 review).
  const { rows } = await db.query(
    `SELECT o.id AS copy_order_id, o.follow_id AS copy_follow_id,
       EXISTS (SELECT 1 FROM polymarket_sessions ps WHERE ps.account_id = o.account_id AND ps.status = 'revoked' AND ps.ended_at >= o.created_at) AS copy_key_ended,
       s.* FROM polymarket_copy_orders o JOIN polymarket_copy_signals s ON s.id = o.signal_id
     WHERE s.leader = $1 AND o.side = 'SELL' AND o.status = 'failed' AND o.retry_at <= now() AND o.order_hash IS NULL AND o.signed_at IS NULL
       AND s.traded_at > extract(epoch from now()) - $2
       AND NOT ${LATER_TRADE}
     ORDER BY s.traded_at, s.id LIMIT 20`, [leader, env.polymarketCopyMaxAgeS]);
  let n = 0;
  for (const { copy_order_id: id, copy_follow_id: followId, copy_key_ended: keyEnded, ...sig } of rows) {
    // Only the schedule this pass found due: one a later pass set since (it took the trader over) is left for it.
    const stopTrying = (error = null) => db.query(`UPDATE polymarket_copy_orders SET retry_at = NULL, error = COALESCE($2, error) WHERE id = $1 AND status = 'failed' AND retry_at <= now()`, [id, error]);
    if (keyEnded) { await stopTrying(KEY_ENDED); continue; }
    const { rows: [f] } = await db.query(`SELECT * FROM polymarket_copy_follows WHERE id = $1 AND status = 'active'`, [followId]);
    if (!f) { await stopTrying(); continue; }
    n += 1;
    let out;
    try { out = await copyOne(f, sig, lease); } catch (err) {
      if (err instanceof readLease.LeaseLost) throw err;
      logger.error('Polymarket copy: a failed sale tried again failed', { follow: f.id, signal: sig.id, error: err.message });
      continue; // still failed, still due: the next pass tries it again
    }
    if (out === null) await stopTrying(); // nothing to do any more (copying holds none of it, or copies are off)
  }
  return n;
}

/** fn(lease) under the trader's own lease: null (nothing done) while another read of them is under way; 0 when the lease
 *  lapsed during it (lease.fence: it stopped, and the read that has the lease now carries on). */
async function asLeader(leader, fn) {
  const r = await readLease.withLease('polymarket_copy_leaders', leader, fn);
  if (!r.taken) return null;
  return r.lost ? 0 : r.value;
}

/** watch() under the trader's own lease: null (nothing read) while another read of them is under way. */
const watchOne = (leader, opts = {}) => asLeader(leader, lease => watch(leader, { ...opts, lease }));

/**
 * The live feed saw `leader`'s orders fill in transactions `txs` (copyStream.js), with what each log says filled
 * (`fills`): records and copies those trades from the fills at once (fromFills, unless POLYMARKET_COPY_FROM_FILLS is
 * 'false'), then reads the trader from the Data API, again each second until it has every one of those trades (it shows
 * them about 1 to 3 seconds after their block; for a fill, that's its check), up to READ_NOW_FOR_MS; past that, the poll
 * reads them. A read of them under way may have started before the trade: this waits for it to end and goes again.
 * Resolves to the signals recorded meanwhile.
 */
const READ_NOW_FOR_MS = 20_000;
const FILL_CHECK_AFTER_MS = 1000; // the Data API shows a trade about 1 to 3 seconds after its block
async function readNow(leader, txs = [], { forMs = READ_NOW_FOR_MS, fills = [] } = {}) {
  if (whyOff() || !env.databaseUrl) return 0;
  const want = [...new Set(txs.map(lower))];
  const until = Date.now() + forMs;
  let n = 0;
  if (fills.length && env.polymarketCopyFromFills) {
    for (;;) {
      const got = await asLeader(leader, lease => fromFills(leader, fills, lease));
      if (got !== null) { n += got; break; }
      if (Date.now() > until) break;
      await wait(100); // another read of them: then again
    }
    if (n) await wait(FILL_CHECK_AFTER_MS);
  }
  for (;;) {
    const got = await watchOne(leader, { via: 'stream' });
    if (got === null) { if (Date.now() > until) break; await wait(250); continue; } // another read of them: then again
    n += got;
    // Done once the Data API has shown each transaction (a fill's signal counts once it's confirmed).
    const { rows } = await db.query(
      `SELECT DISTINCT tx_hash FROM polymarket_copy_signals WHERE leader = $1 AND tx_hash = ANY($2)
          AND NOT EXISTS (SELECT 1 FROM polymarket_copy_signals u WHERE u.leader = $1 AND u.tx_hash = polymarket_copy_signals.tx_hash AND u.via = 'fill' AND u.confirmed_at IS NULL)`,
      [leader, want]);
    if (rows.length >= want.length || Date.now() > until) break;
    await wait(1000);
  }
  return n;
}

/**
 * One pass of the trade service: the traders due a read, the least recently read first: every POLYMARKET_COPY_POLL_MS,
 * or every POLYMARKET_COPY_BACKSTOP_MS for a trader read since the live feed went live (it reads them as they trade).
 */
async function tick() {
  if (whyOff() || !env.databaseUrl) return 0;
  const client = await db.getPool().connect();
  try {
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!lock.ok) return 0;
    try {
      // The traders the feed covers, each since the pass that subscribed them (null: it isn't live). One read before
      // then, or not subscribed yet, is read at the poll's pace (lib/feedCoverage.js).
      const cov = await require('./copyStream').covering().catch(() => null);
      const { rows } = await db.query(
        `SELECT l.leader FROM polymarket_copy_leaders l
         WHERE EXISTS (SELECT 1 FROM polymarket_copy_follows f WHERE f.leader = l.leader AND f.status = 'active')
           AND ${coverage.dueSql(2)}
         ORDER BY l.checked_at NULLS FIRST LIMIT $1`,
        [env.polymarketCopyMaxLeaders, ...coverage.dueParams(cov, env.polymarketCopyBackstopMs, env.polymarketCopyPollMs)]);
      let n = 0;
      // One being read by the feed just now is skipped: that read is newer.
      for (const r of rows) n += await watchOne(r.leader).then(x => x || 0, err => { logger.error('Polymarket copy read failed', { leader: r.leader, error: err.message }); return 0; });
      // Copied sales that failed on a read, tried again (retrySales): each trader's under their lease, after their read.
      // And sales a stopped service left mid-send with nothing signed (#220 review).
      const { rows: again } = await db.query(
        `SELECT DISTINCT s.leader FROM polymarket_copy_orders o JOIN polymarket_copy_signals s ON s.id = o.signal_id
         WHERE o.side = 'SELL' AND o.order_hash IS NULL AND o.signed_at IS NULL
           AND ((o.status = 'failed' AND o.retry_at <= now()) OR (o.status = 'sending' AND o.created_at < now() - make_interval(secs => $2)))
           AND s.traded_at > extract(epoch from now()) - $1 AND NOT ${LATER_TRADE} LIMIT 50`, [env.polymarketCopyMaxAgeS, STOPPED_AFTER_S]);
      for (const r of again) await asLeader(r.leader, lease => usage.protective(() => retrySales(r.leader, lease))).catch(err => logger.error('Polymarket copy: failed sales not tried again', { leader: r.leader, error: err.message }));
      return n;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

/** The page's view: the status and disclosures, the follows, their trades from the last 7 days, and the automatic copies. */
async function overview(account) {
  const [{ rows: follows }, { rows: signals }, { rows: copies }] = await Promise.all([
    db.query(`SELECT * FROM polymarket_copy_follows WHERE account_id = $1 ORDER BY status = 'active' DESC, created_at DESC LIMIT 30`, [account.id]),
    db.query(`SELECT s.* FROM polymarket_copy_signals s
      WHERE s.leader IN (SELECT leader FROM polymarket_copy_follows WHERE account_id = $1 AND status = 'active')
        AND s.created_at > now() - interval '7 days' ORDER BY s.traded_at DESC LIMIT 60`, [account.id]),
    // Whether a failed sale will be tried again, and until when (#220 review): the same rule retrySales goes by, which
    // needs the try due while the trader's sale is still recent, so one due only after that isn't announced (#228 review).
    db.query(`SELECT o.*, CASE WHEN o.side = 'SELL' AND o.status = 'failed' AND o.retry_at IS NOT NULL AND o.order_hash IS NULL AND o.signed_at IS NULL
                 AND s.traded_at > extract(epoch from now()) - $2 AND o.retry_at < to_timestamp(s.traded_at + $2) AND NOT ${LATER_TRADE}
                 THEN to_timestamp(s.traded_at + $2) END AS retry_until
      FROM polymarket_copy_orders o LEFT JOIN polymarket_copy_signals s ON s.id = o.signal_id
      WHERE o.account_id = $1 ORDER BY o.created_at DESC LIMIT 50`, [account.id, env.polymarketCopyMaxAgeS]),
  ]);
  const sess = await auto.current(account.id);
  return {
    ...status(), follows: follows.map(presentFollow), signals: signals.map(presentSignal), copies: copies.map(presentOrder),
    session: sess && ['pending', 'active'].includes(sess.status) ? { status: sess.status, max_order_usd: Number(sess.max_order_usd), max_day_usd: Number(sess.max_day_usd), stop_at: sess.stop_at } : null,
  };
}

/** For the admin panel. */
async function adminSummary() {
  const { rows: [a] } = await db.query(`SELECT COUNT(*)::int AS follows, COUNT(DISTINCT leader)::int AS leaders, COUNT(*) FILTER (WHERE automatic)::int AS automatic FROM polymarket_copy_follows WHERE status = 'active'`);
  const { rows: [o] } = await db.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(filled_usd), 0)::float AS usd FROM polymarket_copy_orders WHERE status = 'filled' AND created_at > now() - interval '24 hours'`);
  return { why_off: whyOff(), automatic_why_off: autoWhyOff(), ...a, filled_24h: o.n, filled_usd_24h: Math.round(o.usd * 100) / 100 };
}

/**
 * How long copies took over the last `days` days, by how the trader's trade was found: from the trade (its block time,
 * whole seconds) to the signal being recorded, and to the automatic copy being placed. A trade recorded from its fill
 * counts once the Data API has confirmed it (and so given its block time); `unconfirmed`: fills it never showed, 10
 * minutes on (each one's copy was made from the fill alone: worth a look).
 */
const timed = `(s.via <> 'fill' OR s.confirmed_at IS NOT NULL)`;
async function delays(days = 7) {
  const { rows } = await db.query(
    `SELECT s.via, count(*)::int AS signals,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM s.created_at) - s.traded_at) AS p50_s,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM s.created_at) - s.traded_at) AS p90_s
       FROM polymarket_copy_signals s WHERE s.created_at > now() - make_interval(days => $1) AND ${timed} GROUP BY s.via ORDER BY s.via`, [days]);
  const { rows: [o] } = await db.query(
    `SELECT count(*)::int AS orders,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM o.created_at) - s.traded_at) AS p50_s,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM o.created_at) - s.traded_at) AS p90_s
       FROM polymarket_copy_orders o JOIN polymarket_copy_signals s ON s.id = o.signal_id
      WHERE o.status NOT IN ('skipped') AND o.created_at > now() - make_interval(days => $1) AND ${timed}`, [days]);
  // A fill the Data API never showed says only that the trader's trade wasn't corroborated; what was done for followers
  // is their copy orders' own status, counted apart (#203 review): only an order that was signed (signed_at, set just
  // before it's posted; its hash is kept before signing, so isn't proof), so may have been sent; not a copy recorded
  // and never signed, nor one whose signing failed (#206 review). An order the service stopped between signing and
  // posting counts too: it can't be told apart, so it's counted as maybe sent.
  const { rows: [u] } = await db.query(
    `SELECT count(*)::int AS n,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM polymarket_copy_orders o WHERE o.signal_id = s.id AND o.signed_at IS NOT NULL
                                             AND o.status NOT IN ('skipped', 'refused', 'failed')))::int AS sent
       FROM polymarket_copy_signals s
      WHERE s.via = 'fill' AND s.confirmed_at IS NULL AND s.created_at > now() - make_interval(days => $1) AND s.created_at < now() - interval '10 minutes'`, [days]);
  const r = x => (x === null || x === undefined ? null : Math.round(Number(x) * 10) / 10);
  return {
    days,
    seen: rows.map(x => ({ via: x.via, signals: x.signals, p50_s: r(x.p50_s), p90_s: r(x.p90_s) })),
    placed: { orders: o?.orders || 0, p50_s: r(o?.p50_s), p90_s: r(o?.p90_s) },
    unconfirmed: u?.n || 0,
    unconfirmed_sent: u?.sent || 0,
    note: 'Polymarket times a trade in whole seconds (its block time), so each figure may be up to a second over.',
    source: 'polymarket_copy_signals (the trade\'s block time, from Polymarket\'s Data API) and polymarket_copy_orders (when the automatic copy was placed)',
  };
}

module.exports = {
  CopyRefused, MAX_FOLLOWS, MIN_COPY_USD, status, leaders, trader, follow, update, stop, prepareCopy, signalSide, watch, watchOne, readNow, delays, tick, overview, adminSummary,
  groupTrades, groupFills, fromFills, leaderFrom, copiedShares, whyOff, autoWhyOff,
  _send: send, _finish: finish, _stalled: stalled, _claims: claims, _sale: SALE, retrySales,
};
