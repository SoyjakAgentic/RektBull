/**
 * Copy trading on Hyperliquid perps (docs/HYPERLIQUID.md, "Copy trading").
 *
 * A user follows a trader's Hyperliquid address. When that trader opens a
 * position in a market, RektBull opens the same side for the user, at the
 * user's own size, leverage cap and stop-loss. When the trader closes it,
 * RektBull closes the user's copy.
 *
 * It runs on automatic trading (hyperliquid/auto.js): the same agent approval,
 * the same limits enforced by RektBull's trade service (not onchain), and the
 * same checks before each order is signed. The trades are RektBull's decision
 * (source 'agent'), so they carry its fees on decided trades: 0.05% to open,
 * 0.10% to close at a profit, nothing at a loss (relay.js). The trader being
 * copied is paid nothing and is told nothing.
 *
 * What is copied:
 *   - a new position (a market the trader didn't hold, or a flip to the other
 *     side): opened at the follower's trade size;
 *   - that position closed (gone, or flipped): the follower's copy closed.
 * What isn't:
 *   - adds and partial reductions, and positions the trader held before the
 *     follow began;
 *   - anything in a market where the follower holds a position copying didn't
 *     open;
 *   - an open once the price has moved more than HL_COPY_MAX_DRIFT_BPS against
 *     the follower since the trader's entry (it isn't chased).
 * Every copy carries the follower's own stop-loss, so it's protected even if
 * the trader's close is missed or comes late.
 *
 * Onto Aster (aster/copy.js): a follow with venue 'aster' copies the same Hyperliquid trader into the user's own Aster
 * account, through Aster automatic trading (the owner's exception of 30 November 2026), with the same rules. Onto GMX
 * (gmx/hlCopy.js): a follow with venue 'gmx' copies into the user's own GMX account, through automatic GMX trading (the
 * owner's approval of 13 December 2026, OPEN_ITEMS 8), with the same rules.
 *
 * How the trader is watched: their positions from Hyperliquid's info API
 * (clearinghouseState, weight 2). Hyperliquid's public trades feed
 * (copyStream.js) names the buyer and seller of every trade, so a followed
 * trader's trade has their positions read at once (readNow), and the orders
 * sent at once, about a second after it. The feed is public: it never tells
 * Hyperliquid whom RektBull follows (its per-user feeds would, and allow only
 * 10 users per IP). Each trader is still read on the trade pass: every
 * HL_COPY_POLL_MS, or every HL_COPY_BACKSTOP_MS while the feed has been live
 * since the trader's last read, so nothing the feed missed is missed for long.
 * One read of a trader at a time (a lock per trader). A read that fails is
 * never taken as a close. At most HL_COPY_MAX_LEADERS traders are watched
 * (docs/COST_LIMITS.md). How each change was seen, and when the trader's trade
 * was, is recorded (hl_copy_seen) for the copy delay (delays()).
 */
const crypto = require('crypto');
const db = require('../config/db');
const { ident } = require('../lib/sqlText'); // a table or column name, only from a fixed list
const coverage = require('../lib/feedCoverage');
const env = require('../config/env');
const logger = require('../config/logger');
const readLease = require('../lib/readLease'); // one read of a trader at a time (the poll's or the feed's)
const { UNFENCED } = readLease;
const services = require('../admin/services');
const hl = require('../providers/hyperliquid');
const markets = require('./markets');
const relay = require('./relay');
const auto = require('./auto');
const H = require('../../public/hl-core.js');

const MAX_FOLLOWS = 3; // traders one account may copy at once
const LOCK_ID = 727003; // one watcher at a time (each lock's number is its own: test/advisoryLocks.test.js)
const READ_NOW_TRIES = 40; // the feed's read waits for one under way (every 250 ms, up to 10 s), then reads again
const wait = ms => new Promise(r => setTimeout(r, ms));

class CopyRefused extends Error {
  constructor(message, status = 422, code = 'copy_refused', extra = null) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
const no = (m, status, code, extra) => { throw new CopyRefused(m, status, code, extra); };

const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pct = x => Math.round(x * 10000) / 100;

/** The automatic trading a venue's copies run on: Hyperliquid's, Aster's or GMX's. */
const autoOf = venue => (venue === 'aster' ? require('../aster/auto') : venue === 'gmx' ? require('../gmx/auto') : auto);
const VENUES = ['hyperliquid', 'aster', 'gmx'];
const anyOn = () => VENUES.some(v => !whyOff(v));

/** Why copying into a venue is off (null when on): Hyperliquid's automatic trading, Aster's or GMX's. */
function whyOff(venue = 'hyperliquid') {
  const v = autoOf(venue).whyOff();
  return v || (env.hlCopyEnabled ? null : 'Copy trading isn\'t switched on yet (HL_COPY_ENABLED).');
}
const venueOf = v => (VENUES.includes(v) ? v : 'hyperliquid');

function status(venue = 'hyperliquid') {
  const off = whyOff(venue);
  const a = autoOf(venue).status();
  return {
    enabled: !off, why_off: off, max_follows: MAX_FOLLOWS,
    poll_seconds: env.hlCopyPollMs / 1000, max_drift_pct: env.hlCopyMaxDriftBps / 100,
    fee: a.fee,
    copies: 'A new position the trader opens (or a flip to the other side), at your trade size and up to your leverage cap, with your stop-loss; and its close, when the trader closes: only what the copy opened and nothing else has closed. What you close of that position yourself counts as closing the copy first, so the trader\'s exit never closes a position you opened yourself.',
    doesnt_copy: 'Adds and partial reductions, positions the trader held before you started, anything in a market where you hold a position copying didn\'t open, and an open once the price has moved past the limit since the trader\'s entry.',
    delay: env.hlCopyStream
      ? `RektBull sees the trader's trades on Hyperliquid's live trades feed and places the copy about a second or two after, at the price then, never the trader's. Should the feed be down, it reads the trader's positions every ${env.hlCopyPollMs / 1000} seconds instead (a copy then ${env.hlCopyPollMs / 1000} to ${2 * env.hlCopyPollMs / 1000} seconds after).`
      : `RektBull reads the trader's positions every ${env.hlCopyPollMs / 1000} seconds, so a copy is placed about ${env.hlCopyPollMs / 1000} to ${2 * env.hlCopyPollMs / 1000} seconds after the trader's trade, at the price then, never the trader's.`,
    ...(venue === 'aster' ? { venue, enforced_by_aster: a.enforced_by_aster, markets: 'The trader\'s coin as its USDT perpetual on Aster (BTC to BTCUSDT), when Aster lists it and it\'s deep enough. Hyperliquid\'s HIP-3 markets aren\'t copied.' }
      : venue === 'gmx' ? { venue, enforced_by_gmx: a.gmx_enforces, markets: 'The trader\'s coin as a GMX market with USDC collateral (the deepest on the copy\'s side, when GMX has several), when GMX lists one. Hyperliquid\'s HIP-3 markets aren\'t copied. Copies carry your stop-loss; GMX copies don\'t take a take-profit.', copies_by: a.copies }
        : { enforced_by_hyperliquid: a.enforced_by_hyperliquid }),
    enforced_by_rektbull: venue === 'aster'
      ? `Your automatic-trading limits (per trade, per 24 hours, leverage, markets) and the copy's own settings. These are checked by RektBull's trade service, not onchain.`
      : venue === 'gmx'
        ? `Your automatic-trading terms on GMX (per trade, per 24 hours, leverage, markets, thin markets) and the copy's own settings. These are checked by RektBull's signing service on every order, not onchain and not by GMX; which trades are copied, and when, is RektBull's trade service's rule.`
        : `Your automatic-trading terms (per trade, per 24 hours, leverage, markets, and the market risks you chose) and the copy's own settings. These are checked by RektBull's signing service on every order, not onchain.`,
    ...(venue !== 'hyperliquid' ? {} : {
      market_risks: 'A copy opens only where your terms allow: in a thin market, a market priced only by its exchange (a pre-launch token, a pre-IPO stock, an index) or a stock outside its market hours only if you chose that risk when you signed your terms. A trade the trader makes in a market you didn\'t choose isn\'t copied, and the copy says why. Change your choices under Automatic trading.',
    }),
    most_you_can_lose: a.most_you_can_lose,
    not_advice: 'RektBull doesn\'t vet traders: any address can be copied. Past results don\'t predict future ones.',
  };
}

const presentFollow = f => f && ({
  id: f.id, leader: f.leader, venue: f.venue || 'hyperliquid', trade_usd: Number(f.trade_usd), max_leverage: f.max_leverage,
  stop_loss_pct: Number(f.stop_loss_pct), take_profit_pct: f.take_profit_pct === null ? null : Number(f.take_profit_pct),
  status: f.status, stop_reason: f.stop_reason, created_at: f.created_at, stopped_at: f.stopped_at,
});
const presentTrade = t => ({
  id: t.id, follow_id: t.follow_id, leader: t.leader, coin: t.coin, side: t.side,
  leader_entry_px: t.leader_entry_px === null ? null : Number(t.leader_entry_px), status: t.status, reason: t.reason,
  open_intent: t.open_intent || t.aster_open_intent || t.gmx_open_intent || null, close_intent: t.close_intent || t.aster_close_intent || t.gmx_close_intent || null, created_at: t.created_at, closed_at: t.closed_at,
});

/* ── reading traders ── */

/**
 * A Hyperliquid account's open positions: on Hyperliquid's own perps and on each HIP-3 dex automatic trading may open on
 * (HL_AUTO_HIP3_DEXES; their coins name the dex, as in "xyz:NVDA"). Throws when Hyperliquid's own perps can't be read:
 * never taken as "no positions", which would close the copies. `.dexes` names the HIP-3 dexes read; one that wasn't (it
 * couldn't be, or it isn't tradable) has its positions neither copied nor taken as closed.
 */
async function positionsOf(user, ms = 0) {
  const read = async dex => {
    const s = await hl.info({ type: 'clearinghouseState', user, ...(dex ? { dex } : {}) }, { ms });
    if (!s || !Array.isArray(s.assetPositions)) throw new Error(`Hyperliquid answered without a positions list${dex ? ` for ${dex}` : ''}`);
    return s.assetPositions.map(markets.position).filter(p => p.size > 0);
  };
  const auto = env.hlAutoHip3Dexes.filter(d => env.hlHip3Dexes.includes(d));
  // Each dex automatic trading opens on is read; one whose markets couldn't be read is a failed read, never "no positions
  // there" (that would close the copies). A dex that isn't tradable for a known reason (its margin token) has no copies.
  // A dex that couldn't be read (its markets or its positions) is left out of `.dexes`, not taken as empty: the rest of
  // the account is still read, and watch() keeps that dex's last snapshot (no closes, no opens there) until it's read.
  let listed = [];
  let unlisted = false;
  if (auto.length) {
    try {
      listed = (await markets.hip3({ ms: Math.max(ms, 10000) })).dexes.filter(d => auto.includes(d.name));
    } catch { unlisted = true; /* none read: Hyperliquid's own perps only */ }
  }
  const tradable = listed.filter(d => d.tradable).map(d => d.name);
  const [main, ...rest] = await Promise.all([read(null), ...tradable.map(d => read(d).catch(() => null))]);
  const positions = [...main, ...rest.filter(Boolean).flat()];
  positions.dexes = tradable.filter((d, i) => rest[i] !== null);
  // `.unread`: the dexes that may be tradable and weren't read (all of them when their markets couldn't be listed).
  positions.unread = unlisted ? auto : [...listed.filter(d => d.unread).map(d => d.name), ...tradable.filter((d, i) => rest[i] === null)];
  return positions;
}
const dexOf = coin => (String(coin).includes(':') ? String(coin).split(':')[0] : null);
/** The dex a follow's baseline entry ("side coin", or "* dex" for a whole dex unread at the follow) is on; null: Hyperliquid's own. */
const baselineDex = b => (b.startsWith('* ') ? b.slice(2) : dexOf(b.slice(b.indexOf(' ') + 1)));

async function part(fn) {
  try { return { ok: true, value: await fn() } } catch (err) { return { ok: false, error: err.message }; }
}

/** A trader's results by Hyperliquid's own portfolio figures (perps only), and what they hold now. */
async function traderProfile(address) {
  if (!markets.isAddress(address)) no('The trader must be a Hyperliquid account address (0x and 40 hex characters).', 400, 'bad_request');
  const user = address.toLowerCase();
  const [state, portfolio] = await Promise.all([
    part(() => hl.info({ type: 'clearinghouseState', user }, { ms: 5000 })),
    part(() => hl.info({ type: 'portfolio', user }, { ttl: 300 })),
  ]);
  const out = { address: user, network: hl.network(), source: hl.SOURCE, note: status().not_advice };
  if (state.ok && Array.isArray(state.value?.assetPositions)) {
    out.account_value_usd = Number(state.value.marginSummary?.accountValue ?? NaN) || 0;
    out.positions = state.value.assetPositions.map(markets.position).filter(p => p.size > 0)
      .map(p => ({ coin: p.coin, side: p.side, value_usd: p.value_usd, entry_px: p.entry_px, leverage: p.leverage, unrealized_pnl_usd: p.unrealized_pnl_usd }));
  } else out.positions_error = `Their positions couldn't be read: ${state.ok ? 'Hyperliquid answered without them' : state.error}`;
  if (portfolio.ok && Array.isArray(portfolio.value)) {
    const windows = Object.fromEntries(portfolio.value);
    const last = h => (Array.isArray(h) && h.length ? Number(h.at(-1)[1]) : null);
    const window = name => (windows[name] ? { pnl_usd: last(windows[name].pnlHistory), volume_usd: Number(windows[name].vlm ?? NaN) || 0 } : null);
    out.results = { day: window('perpDay'), week: window('perpWeek'), month: window('perpMonth'), all_time: window('perpAllTime'), what: 'Profit and loss on perps over each window, from Hyperliquid\'s portfolio figures.' };
  } else out.results_error = `Their results couldn't be read: ${portfolio.ok ? 'Hyperliquid answered without them' : portfolio.error}`;
  return out;
}

/* ── following ── */

function checkSettings(body, g) {
  const trade = Number(body.trade_usd);
  if (!(trade >= auto.MIN_ORDER_USD && trade <= Number(g.max_trade_usd))) no(`trade_usd must be $${auto.MIN_ORDER_USD} to your per-trade amount of $${Number(g.max_trade_usd)}.`, 400, 'bad_request');
  const lev = Number(body.max_leverage ?? 1);
  if (!(Number.isInteger(lev) && lev >= 1 && lev <= g.max_leverage)) no(`max_leverage must be a whole number from 1 to ${g.max_leverage} (your automatic-trading cap).`, 400, 'bad_request');
  const sl = Number(body.stop_loss_pct);
  if (!(sl >= 0.5 && sl < 100 / lev)) no(`Every copy carries your own stop-loss: stop_loss_pct must be at least 0.5 and under ${Math.floor(10000 / lev) / 100} at ${lev}x (a stop past that would trigger after liquidation).`, 400, 'bad_request');
  let tp = null;
  if (body.take_profit_pct !== undefined && body.take_profit_pct !== null && body.take_profit_pct !== '') {
    tp = Number(body.take_profit_pct);
    if (!(tp >= 0.5 && tp <= 500)) no('take_profit_pct must be 0.5 to 500.', 400, 'bad_request');
  }
  return { trade, lev, sl, tp };
}

/** Writes a trader's positions as the last seen, and marks them read. */
/** Saves a trader's read. `dexes`: the HIP-3 dexes the snapshot covers (it holds their positions, even none). */
async function saveSnapshot(c, leader, positions, dexes) {
  await c.query(`DELETE FROM hl_copy_leader_positions WHERE leader = $1`, [leader]);
  for (const p of positions) {
    await c.query(`INSERT INTO hl_copy_leader_positions (leader, coin, side, size, entry_px, leverage) VALUES ($1, $2, $3, $4, $5, $6)`,
      [leader, p.coin, p.side, p.size, p.entry_px, p.leverage]);
  }
  await c.query(`UPDATE hl_copy_leaders SET read_at = now(), checked_at = now(), error = NULL, read_dexes = $2 WHERE leader = $1`, [leader, dexes]);
}

/**
 * Starts copying a trader. Needs automatic trading on (an active grant) and
 * RektBull's fees on decided trades approved. `before` runs after the checks and
 * before anything is written (the route's region check).
 */
async function follow(account, body, { before } = {}) {
  const venue = venueOf(body.venue);
  const off = whyOff(venue);
  if (off) no(off, 503, 'not_enabled');
  const asterAuto = venue === 'aster' ? require('../aster/auto') : null;
  const gmxAuto = venue === 'gmx' ? require('../gmx/auto') : null;
  let g;
  if (gmxAuto) {
    g = await gmxAuto.liveGrant(account.id);
    if (g && !(g.status === 'active' && new Date(g.valid_until) > new Date())) g = null;
  } else g = asterAuto ? await asterAuto.activeGrant(account.id) : await auto.activeGrant(account.id);
  if (!g) no(`Copy trading runs on automatic trading: ${gmxAuto ? 'approve automatic GMX trading, with your limits, on the GMX page' : `approve RektBull's ${asterAuto ? 'Aster key' : 'agent'}, with your limits, in the Automatic trading section`} first.`, 409, 'no_grant');
  if (gmxAuto && String(account.wallet || '').toLowerCase() !== g.wallet) no('Your linked wallet changed since you approved automatic GMX trading: approve it again with this one.', 409, 'wallet_changed');
  if (!markets.isAddress(body.leader)) no('The trader must be a Hyperliquid account address (0x and 40 hex characters).', 400, 'bad_request');
  const leader = body.leader.toLowerCase();
  if (leader === account.wallet.toLowerCase()) no('That\'s your own account.', 400, 'bad_request');
  if (leader === relay.builder()?.b || await require('./agentKeys').isOurs(leader) || await require('../aster/agentKeys').isOurs(leader)) no('That address is RektBull\'s own.', 400, 'bad_request');
  const s = checkSettings(body, g);
  // GMX copies carry the follow's stop-loss (a StopLossDecrease GMX cancels when the position closes); not a take-profit.
  if (gmxAuto && s.tp !== null) no('Copies onto GMX carry your stop-loss only: leave take_profit_pct empty.', 400, 'bad_request');
  if (asterAuto && require('../aster/relay').builder()) {
    // Copies are trades RektBull decides: their fees must be approved on the Aster account (read with the grant's key).
    const r = require('../aster/relay').decidedRates();
    let approved = 0;
    try { approved = await asterAuto.approvedRate(g, 'follow'); } catch (err) {
      no(`What's approved on your Aster account couldn't be read (${err.message}), so copying can't start yet.`, 503, 'aster_unavailable');
    }
    if (approved < Number(r.profitClose)) {
      no(`Copies are trades RektBull decides, so they carry its fees on those: ${Number(r.open) * 100}% to open, ${Number(r.profitClose) * 100}% to close at a profit, nothing at a loss. Approve them on your Aster account first (at most ${Number(r.profitClose) * 100}% of a fill).`,
        409, 'fee_not_approved', { fee: { builder: require('../aster/relay').builder().address, rate: r.profitClose } });
    }
  } else if (!asterAuto && relay.builder()) {
    const ap = await markets.approvals(account.wallet, { ms: 0 });
    if (!ap.builder_fee?.auto_approved) {
      const r = relay.decidedRates();
      no(`Copies are trades RektBull decides, so they carry its fees on those: ${H.feeRate(r.open)} to open, ${H.feeRate(r.profitClose)} to close at a profit, nothing at a loss. Approve them first (at most ${H.feeRate(r.profitClose)} of a fill)${ap.builder_fee?.error ? ` (${ap.builder_fee.error})` : ''}.`,
        409, 'fee_not_approved', { fee: { builder: relay.builder().b, tenths_bps: r.profitClose, rate: H.feeRate(r.profitClose) } });
    }
  }
  const { rows: mine } = await db.query(`SELECT leader, venue FROM hl_copy_follows WHERE account_id = $1 AND status = 'active'`, [account.id]);
  if (mine.some(f => f.leader === leader && f.venue === venue)) no(`You already copy this trader${venue === 'aster' ? ' onto Aster' : venue === 'gmx' ? ' onto GMX' : ''}.`, 409, 'already_following');
  if (mine.length >= MAX_FOLLOWS) no(`You can copy up to ${MAX_FOLLOWS} traders at once. Stop one first.`, 409, 'too_many_follows');
  const { rows: watched } = await db.query(`SELECT DISTINCT leader FROM hl_copy_follows WHERE status = 'active'`);
  if (!watched.some(w => w.leader === leader) && watched.length >= env.hlCopyMaxLeaders) {
    no(`RektBull is watching as many traders as it can for now (${env.hlCopyMaxLeaders}). Copy one that others already copy, or try again later.`, 503, 'copy_full');
  }
  if (before) await before();
  // What they hold now is the starting point: it's never copied.
  let now;
  try { now = await positionsOf(leader); } catch (err) {
    no(`The trader's positions couldn't be read from Hyperliquid (${err.message}), so copying can't start yet. Nothing was set up.`, 503, 'hyperliquid_unavailable');
  }
  const f = await db.tx(async c => {
    const { rows: [fresh] } = await c.query(`INSERT INTO hl_copy_leaders (leader) VALUES ($1) ON CONFLICT (leader) DO NOTHING RETURNING leader`, [leader]);
    const { rows: [known] } = await c.query(`SELECT read_at, read_dexes FROM hl_copy_leaders WHERE leader = $1 FOR UPDATE`, [leader]);
    // A dex this read couldn't cover isn't in the snapshot's read_dexes: watch() takes its first read of it as a starting
    // point too, so what the trader holds there is never copied as new (only what they open there after that read).
    const first = Boolean(fresh) || !known.read_at;
    // A snapshot that already covers a dex this read couldn't: what the trader opened there since would be copied to
    // this new follower too, once it's read, though they held it before the follow. So the follow waits for that read.
    const blind = first ? [] : (now.unread || []).filter(d => (known.read_dexes || []).includes(d));
    if (blind.length) no(`The trader's positions on ${blind.join(', ')} couldn't be read just now, so copying can't start yet (what they opened there meanwhile would be copied as new). Try again in a minute. Nothing was set up.`, 503, 'hyperliquid_unavailable');
    if (first) await saveSnapshot(c, leader, now, now.dexes);
    const { rows } = await c.query(
      `INSERT INTO hl_copy_follows (id, account_id, leader, trade_usd, max_leverage, stop_loss_pct, take_profit_pct, venue, baseline)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      // A dex this read couldn't cover ("* dex"): all of it is the follow's starting point, until a read after the follow.
      [crypto.randomUUID(), account.id, leader, s.trade, s.lev, s.sl, s.tp, venue, [...now.map(p => `${p.side} ${p.coin}`), ...(now.unread || []).map(d => `* ${d}`)]],
    );
    return { ...rows[0], first };
  });
  const notes = [];
  if (now.length) notes.push('What the trader holds now isn\'t copied: only what they open from here.');
  if (f.first && now.unread?.length) notes.push(`Their positions on ${now.unread.join(', ')} couldn't be read just now: nothing held there by the time RektBull first reads it is copied, only what they open there after that.`);
  return { follow: presentFollow(f), not_copied: now.map(p => `${p.side} ${p.coin}`), note: notes.join(' ') || null };
}

/**
 * Stops copying. Copies already open stay open, with their stop-loss, unless
 * `close` asks to close them too: those closes are the user's own decision, so
 * they carry the user's own rate. Stopping is never blocked by a pause.
 */
async function stop(account, id, { close = false } = {}) {
  const { rows: [f] } = await db.query(`SELECT * FROM hl_copy_follows WHERE id = $1 AND account_id = $2`, [id, account.id]);
  if (!f) no('No such copy.', 404, 'not_found');
  let row = f;
  if (f.status === 'active') {
    ({ rows: [row] } = await db.query(`UPDATE hl_copy_follows SET status = 'stopped', stop_reason = 'Stopped by you.', stopped_at = now() WHERE id = $1 RETURNING *`, [id]));
  }
  // Opens this follow queued and hasn't sent yet are cancelled with it (audit B, finding 9); closes go ahead.
  for (const table of ['hl_auto_intents', 'aster_auto_intents']) {
    await db.query(`UPDATE ${ident(table, ['hl_auto_intents', 'aster_auto_intents'])} SET status = 'cancelled', error = 'Cancelled: you stopped copying this trader. Nothing was sent.', finished_at = now()
      WHERE follow_id = $1 AND status = 'queued' AND side <> 'close'`, [id]);
  }
  // On GMX, an open never claimed is cancelled the same way; one claimed before (it may be signed and on its way: its
  // answer lost, GX2-1), or already on its way, is left to gmx/auto.js (which asks the signing service, and fails it only
  // if nothing was signed, as the follow is stopped) and to the copy's record (a close asked for below is queued as soon
  // as it executes, gmx/hlCopy.js closeWhenDone).
  if (!close) {
    await db.query(`UPDATE gmx_auto_intents SET status = 'cancelled', error = 'Cancelled: you stopped copying this trader. Nothing was sent.', finished_at = now()
      WHERE hl_follow_id = $1 AND status = 'queued' AND kind = 'open' AND nonce IS NULL`, [id]);
  }
  const closes = [];
  if (close && f.venue === 'aster') return { follow: presentFollow(row), closes: await require('../aster/copy').closeAll(account, f) };
  if (close && f.venue === 'gmx') return { follow: presentFollow(row), closes: await require('../gmx/hlCopy').closeAll(account, f) };
  if (close) {
    const { rows: open } = await db.query(`SELECT * FROM hl_copy_trades WHERE follow_id = $1 AND status = 'open'`, [id]);
    for (const t of open) {
      try {
        const intent = await auto.queue(account, { coin: t.coin, side: 'close' }, { source: 'user', reason: `You stopped copying ${short(f.leader)} and closed its copies`, followId: f.id, closeOf: t.open_intent });
        await db.query(`UPDATE hl_copy_trades SET status = 'closed', close_intent = $2, reason = 'Closed when you stopped copying.', closed_at = now() WHERE id = $1`, [t.id, intent.id]);
        closes.push({ coin: t.coin, intent });
      } catch (err) {
        if (!(err instanceof auto.AutoRefused)) throw err;
        closes.push({ coin: t.coin, error: `${err.message} Close it on the Perps page.` });
      }
    }
  }
  return { follow: presentFollow(row), closes };
}

/* ── copying ── */

async function record(f, p, status, reason, openIntent = null, q = db) {
  await q.query(
    `INSERT INTO hl_copy_trades (id, follow_id, coin, side, leader_entry_px, status, reason, open_intent, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $6 = 'open' THEN NULL ELSE now() END)`,
    [crypto.randomUUID(), f.id, p.coin, p.side, p.entry_px, status, reason, openIntent],
  );
}

/**
 * The read's lease fenced and the copy recorded in the same transaction as its order (auto.queue's inTx): a read whose
 * lease lapsed queues nothing (readLease.fence), and a second open for the same copy fails on hl_copy_trades_one_open,
 * taking its order with it.
 */
const fenced = (lease, after) => ({ before: c => lease.fence(c), after });

/** A close recorded with its order: only a copy still open, so two reads can't both close it. */
async function closedBy(c, t, column, intentId, reason) {
  const { rowCount } = await c.query(`UPDATE hl_copy_trades SET status = 'closed', ${ident(column, ['close_intent'])} = $2, reason = $3, closed_at = now() WHERE id = $1 AND status = 'open'`, [t.id, intentId, reason]);
  if (!rowCount) throw new Error('this copy was closed meanwhile');
}

/**
 * A copy a read closes without an order (closed outside copying, or never opened): under the read's fence, and only
 * while it's still open, so a read whose lease lapsed can't close a copy a newer read opened since (#206 review).
 */
async function closeCopy(lease, id, reason) {
  await db.tx(async c => {
    await lease.fence(c);
    await c.query(`UPDATE hl_copy_trades SET status = 'closed', reason = $2, closed_at = now() WHERE id = $1 AND status = 'open'`, [id, reason]);
  });
}

/** The trader opened `p`: open the follower's copy, or record why not. */
async function copyOpen(f, p, lease = UNFENCED) {
  const skip = reason => record(f, p, 'skipped', reason);
  if (await services.isPaused('perps') || await services.isPaused('perps_copy')) return skip('Copy trading is paused by RektBull for now: nothing was opened.');
  let held;
  try {
    const mine = await positionsOf(f.wallet);
    if (dexOf(p.coin) && !mine.dexes.includes(dexOf(p.coin))) throw new Error(`your ${dexOf(p.coin)} positions weren't read`);
    held = mine.find(x => x.coin === p.coin) || null;
  } catch (err) {
    return skip(`Your positions couldn't be read from Hyperliquid (${err.message}), so nothing was opened.`);
  }
  const { rows: [prev] } = await db.query(
    `SELECT t.*, i.status AS open_status FROM hl_copy_trades t LEFT JOIN hl_auto_intents i ON i.id = t.open_intent
     WHERE t.follow_id = $1 AND t.coin = $2 AND t.status = 'open'`, [f.id, p.coin]);
  if (prev && ['queued', 'sending'].includes(prev.open_status)) return; // this open is already on its way (a change seen twice)
  if (prev && !held) {
    await closeCopy(lease, prev.id, 'Closed outside copying (by its stop-loss or take-profit, or by you).');
  } else if (prev) return skip(`Your earlier copy in ${p.coin} is still open, so it wasn't added to.`);
  // A flip: the copy of the old side is being closed just before this, in order, so it doesn't count as held.
  if (held && held.side !== p.side) {
    const { rows: [closing] } = await db.query(
      `SELECT 1 FROM hl_copy_trades t JOIN hl_auto_intents i ON i.id = t.close_intent
       WHERE t.follow_id = $1 AND t.coin = $2 AND t.side = $3 AND i.status IN ('queued', 'sending') LIMIT 1`, [f.id, p.coin, held.side]);
    if (closing) held = null;
  }
  if (held) return skip(`You hold a ${held.side} in ${p.coin} that copying didn't open, so nothing was added to it.`);
  let m;
  try { m = await markets.market(p.coin); } catch (err) { return skip(`${p.coin}'s price couldn't be read (${err.message}), so nothing was opened.`); }
  if (!m || !(m.mark_px > 0) || !(p.entry_px > 0)) return skip(`There's no price for ${p.coin} to compare with the trader's entry, so nothing was opened.`);
  const drift = (p.side === 'long' ? m.mark_px - p.entry_px : p.entry_px - m.mark_px) / p.entry_px;
  if (drift > env.hlCopyMaxDriftBps / 10000) {
    return skip(`The price had moved ${pct(drift)}% against you since the trader's entry (${p.entry_px}), more than ${env.hlCopyMaxDriftBps / 100}%, so it wasn't chased.`);
  }
  const lev = Math.max(1, Math.min(p.leverage || 1, f.max_leverage, m.max_leverage || 1));
  try {
    await auto.queue({ id: f.account_id, wallet: f.wallet },
      { coin: p.coin, side: p.side, size_usd: Number(f.trade_usd), leverage: lev, stop_loss_pct: Number(f.stop_loss_pct), take_profit_pct: f.take_profit_pct === null ? null : Number(f.take_profit_pct) },
      { source: 'agent', reason: `Copying ${short(f.leader)}: they opened a ${p.side} in ${p.coin}`, followId: f.id,
        inTx: fenced(lease, (c, row) => record(f, p, 'open', null, row.id, c)) });
  } catch (err) {
    if (!(err instanceof auto.AutoRefused)) throw err;
    await skip(err.message);
  }
}

/** The trader closed `p`: close the follower's copy, if copying opened one. */
async function copyClose(f, p, lease = UNFENCED) {
  const { rows: [t] } = await db.query(
    `SELECT t.*, i.status AS open_status, i.filled_usd FROM hl_copy_trades t LEFT JOIN hl_auto_intents i ON i.id = t.open_intent
     WHERE t.follow_id = $1 AND t.coin = $2 AND t.side = $3 AND t.status = 'open'`, [f.id, p.coin, p.side]);
  // The copy of the side the trader closed: a close seen again (watch keeps it, HL2-3) leaves a copy of the side they
  // opened since alone (#271 review).
  if (!t) return;
  if (['failed', 'cancelled'].includes(t.open_status) || (t.open_status === 'done' && !(Number(t.filled_usd) > 0))) {
    return closeCopy(lease, t.id, 'The trader closed; your copy hadn\'t opened, so there was nothing to close.');
  }
  try {
    // closeOf: the close is sized to what this copy filled, not the whole position (hyperliquid/auto.js, copiedSize).
    await auto.queue({ id: f.account_id, wallet: f.wallet }, { coin: p.coin, side: 'close' },
      { source: 'agent', reason: `Copying ${short(f.leader)}: they closed their ${p.side} in ${p.coin}`, followId: f.id, closeOf: t.open_intent,
        inTx: fenced(lease, (c, row) => closedBy(c, t, 'close_intent', row.id, 'Closed when the trader closed.')) });
  } catch (err) {
    // Not a refusal (a read or the database, for now): watch marks the copy to be closed on the next read (HL2-3).
    if (!(err instanceof auto.AutoRefused)) throw err;
    // The copy stays open with its stop-loss; the user is told to close it.
    await db.query(`UPDATE hl_copy_trades SET reason = $2 WHERE id = $1`, [t.id, `The trader closed, but the close couldn't be queued: ${err.message} Close it on the Perps page.`]);
  }
}

/**
 * Reads one trader and copies what changed since the last read. `via`: what started the read ('stream': the trades
 * feed saw their trade; 'poll'), and `times`: the feed's time of their first trade in each coin since the last read.
 */
async function watch(leader, { via = 'poll', times = null } = {}, lease = UNFENCED) {
  // When this read starts, by the database's clock (a follow's created_at is too): see the baselines below.
  const { rows: [r] } = await db.query(`UPDATE hl_copy_leaders SET checked_at = now() WHERE leader = $1 RETURNING clock_timestamp() AS started`, [leader]);
  const started = r?.started || new Date(0); // no row: nobody follows them yet, so no baseline to drop
  let now;
  try { now = await positionsOf(leader); } catch (err) {
    await db.query(`UPDATE hl_copy_leaders SET error = $2 WHERE leader = $1`, [leader, String(err.message).slice(0, 300)]);
    return; // never taken as a close
  }
  const { rows: [l] } = await db.query(`SELECT read_at, read_dexes FROM hl_copy_leaders WHERE leader = $1`, [leader]);
  const { rows: prev } = await db.query(`SELECT * FROM hl_copy_leader_positions WHERE leader = $1`, [leader]);
  // Only what both reads covered is compared. A dex this read covers for the first time (newly reviewed, or read since
  // this change) is a starting point, as at a follow: what's held there isn't copied. A dex the last read covered and this
  // one didn't keeps its last snapshot: never taken as closed.
  const covered = new Set(l?.read_dexes || []);
  const readNow = new Set(now.dexes);
  const kept = prev.filter(p => dexOf(p.coin) && !readNow.has(dexOf(p.coin)));
  const unreadDex = coin => !!dexOf(coin) && !readNow.has(dexOf(coin)); // what the trader holds there isn't known
  if (l?.read_at) {
    // Copies whose trader closed but whose close couldn't be queued on an earlier read (HL2-3): tried again first, each
    // by its own copy and side, so a trader who reopened since is copied after it (#271 review). The snapshot isn't held
    // back for them: the other followers copy the trader's moves as they come.
    const deferred = new Set(); // `${follow} ${coin}`: an open that waits for that follower's old copy to close (below)
    const { rows: retries } = await db.query(
      `SELECT f.*, a.wallet, t.id AS copy_id, t.coin, t.side FROM hl_copy_trades t JOIN hl_copy_follows f ON f.id = t.follow_id JOIN accounts a ON a.id = f.account_id
       WHERE f.leader = $1 AND f.status = 'active' AND t.status = 'open' AND t.close_retry_at IS NOT NULL ORDER BY t.close_retry_at`, [leader]);
    for (const { copy_id: copyId, coin, side, ...f } of retries) {
      const into = f.venue === 'aster' ? require('../aster/copy') : f.venue === 'gmx' ? require('../gmx/hlCopy') : { copyClose };
      try {
        // Should the trader hold that coin again (a flip, or the same side reopened), that's copied once this close is done,
        // when the old copy is no longer held (below). Marked before the close is queued, so it's never lost to a failure
        // after (#271 review); kept too where it isn't known whether the trader holds it (a HIP-3 dex this read couldn't
        // read), and where GMX queues the close only once the copy's own open has executed (close_wanted_at).
        await db.query('UPDATE hl_copy_trades SET reopen_pending = $2 WHERE id = $1', [copyId, now.some(p => p.coin === coin) || unreadDex(coin)]);
        await into.copyClose(f, { coin, side }, lease);
        // Queued, or refused (the copy says why, and stays open: nothing to reopen after).
        await db.query(`UPDATE hl_copy_trades SET close_retry_at = NULL, reopen_pending = reopen_pending AND (status = 'closed' OR close_wanted_at IS NOT NULL) WHERE id = $1`, [copyId]);
      } catch (err) {
        if (err instanceof readLease.LeaseLost) throw err;
        logger.error('copy close retry failed', { follow: f.id, coin, error: err.message });
      }
    }
    // Those opens: while the old copy is being closed, nothing is opened there for that follower. That's until the copy is
    // closed (GMX may still be waiting to queue it) and no close of its open is on its way or of unknown outcome (the
    // rest of one that filled in part included), and while the trader's positions there are read. Then what the trader
    // holds there now, if anything, is copied as any open is, with every check an open has.
    const { rows: reopens } = await db.query(
      `SELECT f.*, a.wallet, t.id AS copy_id, t.coin, t.status AS copy_status, t.close_wanted_at,
         EXISTS (SELECT 1 FROM hl_auto_intents i WHERE i.close_of = t.open_intent AND i.side = 'close' AND i.status IN ('queued', 'sending', 'unknown'))
         OR EXISTS (SELECT 1 FROM aster_auto_intents i WHERE i.close_of = t.aster_open_intent AND i.side = 'close' AND i.status IN ('queued', 'sending', 'unknown'))
         OR EXISTS (SELECT 1 FROM gmx_auto_intents i WHERE i.close_of = t.gmx_open_intent AND i.kind = 'close' AND i.status IN ('queued', 'sending', 'sent')) AS closing
         FROM hl_copy_trades t JOIN hl_copy_follows f ON f.id = t.follow_id JOIN accounts a ON a.id = f.account_id
        WHERE f.leader = $1 AND f.status = 'active' AND t.reopen_pending ORDER BY t.closed_at`, [leader]);
    for (const { copy_id: copyId, coin, copy_status: status, close_wanted_at: wanted, closing, ...f } of reopens) {
      deferred.add(`${f.id} ${coin}`); // not opened again below in this read
      let copyStatus = status;
      // GMX's open, whose close was waiting for it to execute, was cancelled or failed, or filled nothing: the copy is
      // closed (nothing to close), and the reopen goes ahead (#271 review).
      if (copyStatus === 'open' && wanted && f.venue === 'gmx' && await require('../gmx/hlCopy').closeUnopened(lease, copyId)) copyStatus = 'closed';
      if (closing || (copyStatus === 'open' && wanted) || unreadDex(coin)) continue;
      const done = () => db.query('UPDATE hl_copy_trades SET reopen_pending = false WHERE id = $1', [copyId]);
      const p = now.find(x => x.coin === coin);
      const { rows: [open] } = await db.query(`SELECT 1 FROM hl_copy_trades WHERE follow_id = $1 AND coin = $2 AND status = 'open'`, [f.id, coin]);
      if (copyStatus !== 'closed' || !p || open) { await done(); continue; } // nothing to reopen, or opened already
      const into = f.venue === 'aster' ? require('../aster/copy') : f.venue === 'gmx' ? require('../gmx/hlCopy') : { copyOpen };
      // Done once the open is queued or refused (a skip is recorded); an error leaves it for the next read (#271 review).
      try {
        await into.copyOpen(f, p, lease);
        await done();
      } catch (err) {
        if (err instanceof readLease.LeaseLost) throw err;
        logger.error('copy reopen failed', { follow: f.id, coin, error: err.message });
      }
    }
    const before = new Map(prev.map(p => [p.coin, p]));
    const after = new Map(now.map(p => [p.coin, p]));
    const closed = prev.filter(p => !kept.includes(p) && after.get(p.coin)?.side !== p.side);
    const opened = now.filter(p => (!dexOf(p.coin) || covered.has(dexOf(p.coin))) && before.get(p.coin)?.side !== p.side);
    if (closed.length || opened.length) {
      // How each change was seen, and when the trade was (the feed's time), for the copy's delay.
      const seen = new Map();
      for (const [change, list] of [['close', closed], ['open', opened]]) {
        for (const p of list) {
          const at = times?.get(p.coin);
          const { rows: [x] } = await db.query(`INSERT INTO hl_copy_seen (leader, coin, side, change, via, trade_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [leader, p.coin, p.side, change, via, at ? new Date(at) : null]).catch(err => { logger.warn('copy: how a change was seen not recorded', { leader, error: err.message }); return { rows: [] }; });
          if (x) seen.set(`${change} ${p.side} ${p.coin}`, x.id);
        }
      }
      const { rows: follows } = await db.query(
        `SELECT f.*, a.wallet FROM hl_copy_follows f JOIN accounts a ON a.id = f.account_id WHERE f.leader = $1 AND f.status = 'active' ORDER BY f.created_at`, [leader]);
      for (const f of follows) {
        // Closes first, so a flip closes the old side before the new one opens. A follow onto Aster or GMX copies there.
        const into = f.venue === 'aster' ? require('../aster/copy') : f.venue === 'gmx' ? require('../gmx/hlCopy') : { copyOpen, copyClose };
        // A lapsed lease ends the read (readLease): nothing more is copied or saved.
        const failed = what => err => { if (err instanceof readLease.LeaseLost) throw err; logger.error(`copy ${what} failed`, { follow: f.id, error: err.message }); };
        // A close that couldn't be queued (not refused) is marked on the copy and tried again on the next read (above). If
        // even that can't be written, the read ends here, unsaved: the next one sees the same change again.
        for (const p of closed) {
          await into.copyClose(f, p, lease).catch(async err => {
            failed(`close in ${p.coin}`)(err);
            const { rowCount } = await db.query(`UPDATE hl_copy_trades SET close_retry_at = COALESCE(close_retry_at, now()), reason = $4
               WHERE follow_id = $1 AND coin = $2 AND side = $3 AND status = 'open'`,
            [f.id, p.coin, p.side, `The trader closed, but the close couldn't be queued yet (${String(err.message).replace(/\.+$/, '')}): RektBull tries again on its next read of the trader.`]);
            if (rowCount) deferred.add(`${f.id} ${p.coin}`); // a flip's new side waits for it (above), never skipped for it
          });
        }
        // What the trader held when this follow started isn't new to it, though the snapshot (shared by every follower)
        // may not have caught up with it yet. Kept until a read started after the follow has covered it (below).
        const held = new Set(f.baseline || []);
        for (const p of opened) {
          if (deferred.has(`${f.id} ${p.coin}`)) continue;
          if (held.has(`${p.side} ${p.coin}`) || (dexOf(p.coin) && held.has(`* ${dexOf(p.coin)}`))) {
            await record(f, p, 'skipped', 'The trader held this when you started copying them: only what they open from then on is copied.').catch(err => logger.error('copy skip not recorded', { follow: f.id, error: err.message }));
            continue;
          }
          await into.copyOpen(f, p, lease).catch(failed(`open in ${p.coin}`));
        }
      }
      // The copies (and skips) this read made, tied to how their change was seen.
      const ids = follows.map(f => f.id);
      for (const [key, id] of seen) {
        const [change, side, coin] = key.split(' ');
        const sql = change === 'open'
          ? `UPDATE hl_copy_trades SET open_seen = $1 WHERE follow_id = ANY($2) AND coin = $3 AND side = $4 AND created_at >= $5 AND open_seen IS NULL`
          : `UPDATE hl_copy_trades SET close_seen = $1 WHERE follow_id = ANY($2) AND coin = $3 AND side = $4 AND closed_at >= $5 AND close_seen IS NULL`;
        await db.query(sql, [id, ids, coin, side, started]).catch(err => logger.warn('copy: a copy not tied to how it was seen', { leader, error: err.message }));
      }
      logger.info('copied a trader', { leader, via, opened: opened.map(p => p.coin), closed: closed.map(p => p.coin), follows: follows.length });
    }
  }
  // Saved after copying: should this stop partway, the next read sees the same change again, and the one open copy
  // per market (hl_copy_trades_one_open) keeps it from opening twice.
  await db.tx(async c => {
    await lease.fence(c); // a read whose lease lapsed never overwrites the snapshot another read may have saved
    await saveSnapshot(c, leader, [...now, ...kept], [...new Set([...now.dexes, ...covered])]);
    // A follow's starting positions are in the snapshot now, held or not, where this read, started after the follow,
    // covered them: they're dropped from its baseline, so a later reopen there is copied. Those on a dex this read couldn't
    // cover stay until one does; a read started before the follow (saved after it) drops nothing.
    const { rows: due } = await c.query(`SELECT id, baseline FROM hl_copy_follows
      WHERE leader = $1 AND status = 'active' AND cardinality(baseline) > 0 AND created_at < $2 FOR UPDATE`, [leader, started]);
    for (const f of due) {
      const left = f.baseline.filter(b => { const d = baselineDex(b); return d && !readNow.has(d); });
      if (left.length < f.baseline.length) await c.query('UPDATE hl_copy_follows SET baseline = $2 WHERE id = $1', [f.id, left]);
    }
  });
}

/** watch() under the trader's own lock: false (nothing read) while another read of them is under way. */
async function watchOne(leader, opts) {
  return (await readLease.withLease('hl_copy_leaders', leader, lease => watch(leader, opts, lease))).taken;
}

/**
 * The trades feed saw `leader` trade (copyStream.js): reads them now. A read of them already under way may have started
 * before the trade, so this waits for it to end and reads again. Resolves to whether it read.
 */
async function readNow(leader, times = null) {
  if (!anyOn()) return false;
  for (let i = 0; i < READ_NOW_TRIES; i++) {
    if (await watchOne(leader, { via: 'stream', times })) return true;
    await wait(250);
  }
  logger.warn('copy: the feed\'s read of a trader waited too long (the poll reads them)', { leader });
  return false;
}

/**
 * One pass: end copies whose automatic trading ended, then read the traders that are due: every HL_COPY_POLL_MS, or
 * every HL_COPY_BACKSTOP_MS for a trader read since the trades feed went live (it reads them as they trade). Run before
 * auto.tick().
 */
async function tick() {
  if (!anyOn()) return;
  const client = await db.getPool().connect();
  try {
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!lock.ok) return;
    try {
      await db.query(
        `UPDATE hl_copy_follows f SET status = 'stopped', stopped_at = now(), stop_reason = 'Stopped: your automatic-trading approval ended.'
         WHERE f.status = 'active' AND f.venue = 'hyperliquid' AND NOT EXISTS (SELECT 1 FROM hl_auto_grants g WHERE g.account_id = f.account_id AND g.status = 'active' AND g.valid_until > now())`);
      await db.query(
        `UPDATE hl_copy_follows f SET status = 'stopped', stopped_at = now(), stop_reason = 'Stopped: your automatic-trading approval on Aster ended.'
         WHERE f.status = 'active' AND f.venue = 'aster' AND NOT EXISTS (SELECT 1 FROM aster_auto_grants g WHERE g.account_id = f.account_id AND g.status = 'active' AND g.valid_until > now())`);
      await db.query(
        `UPDATE hl_copy_follows f SET status = 'stopped', stopped_at = now(), stop_reason = 'Stopped: your automatic-trading approval on GMX ended.'
         WHERE f.status = 'active' AND f.venue = 'gmx' AND NOT EXISTS (SELECT 1 FROM gmx_auto_grants g WHERE g.account_id = f.account_id AND g.status = 'active' AND g.valid_until > now())`);
      // The traders the feed covers, each since the pass that took them in (null: it isn't live). One read before then,
      // or not taken in yet, is read at the poll's pace (lib/feedCoverage.js).
      const cov = await require('./copyStream').covering().catch(() => null);
      const { rows } = await db.query(
        `SELECT DISTINCT ON (f.leader) f.leader, l.checked_at FROM hl_copy_follows f JOIN hl_copy_leaders l ON l.leader = f.leader
         WHERE f.status = 'active' AND ${coverage.dueSql(1)}`,
        coverage.dueParams(cov, env.hlCopyBackstopMs, env.hlCopyPollMs));
      rows.sort((a, b) => (a.checked_at ? +new Date(a.checked_at) : 0) - (b.checked_at ? +new Date(b.checked_at) : 0));
      // One being read by the feed just now is skipped: that read is newer.
      for (const r of rows.slice(0, env.hlCopyMaxLeaders)) await watchOne(r.leader).catch(err => logger.error('copy watch failed', { leader: r.leader, error: err.message }));
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

async function overview(account, { venue = 'hyperliquid' } = {}) {
  const v = venueOf(venue);
  const [{ rows: follows }, { rows: trades }] = await Promise.all([
    db.query(`SELECT * FROM hl_copy_follows WHERE account_id = $1 AND venue = $2 ORDER BY status = 'active' DESC, created_at DESC LIMIT 20`, [account.id, v]),
    db.query(`SELECT t.*, f.leader FROM hl_copy_trades t JOIN hl_copy_follows f ON f.id = t.follow_id WHERE f.account_id = $1 AND f.venue = $2 ORDER BY t.created_at DESC LIMIT 50`, [account.id, v]),
  ]);
  return { ...status(v), follows: follows.map(presentFollow), trades: trades.map(presentTrade) };
}

/**
 * How long copies took over the last `days` days, by how the trader's change was seen: from the trader's trade (the
 * feed's time) to RektBull seeing it, and to the copy's order being answered by the exchange. The poll doesn't know
 * when the trade was, so it has counts only.
 */
async function delays(days = 7) {
  const { rows } = await db.query(
    `SELECT s.via, count(*)::int AS changes,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM s.seen_at - s.trade_at)) AS seen_p50_s,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM s.seen_at - s.trade_at)) AS seen_p90_s
       FROM hl_copy_seen s WHERE s.seen_at > now() - make_interval(days => $1) GROUP BY s.via ORDER BY s.via`, [days]);
  const { rows: [sent] } = await db.query(
    `SELECT count(*)::int AS orders,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM x.at - x.trade_at)) AS p50_s,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM x.at - x.trade_at)) AS p90_s
       -- Only orders the exchange answered (its answer recorded, done or refused by it): never one cancelled or refused
       -- here before it was sent, nor one whose answer never came (#203 review).
       FROM (SELECT s.trade_at,
                    COALESCE(CASE WHEN hi.result IS NOT NULL AND hi.status IN ('done', 'failed') THEN hi.finished_at END,
                             CASE WHEN ai.result IS NOT NULL AND ai.status IN ('done', 'failed') THEN ai.finished_at END,
                             -- GMX answers when its keepers execute or cancel the order, read back from its events.
                             CASE WHEN gi.mined_block IS NOT NULL AND gi.status IN ('done', 'failed') THEN gi.finished_at END) AS at
               FROM hl_copy_seen s
               JOIN hl_copy_trades t ON t.open_seen = s.id OR t.close_seen = s.id
               LEFT JOIN hl_auto_intents hi ON hi.id = CASE WHEN t.open_seen = s.id THEN t.open_intent ELSE t.close_intent END
               LEFT JOIN aster_auto_intents ai ON ai.id = CASE WHEN t.open_seen = s.id THEN t.aster_open_intent ELSE t.aster_close_intent END
               LEFT JOIN gmx_auto_intents gi ON gi.id = CASE WHEN t.open_seen = s.id THEN t.gmx_open_intent ELSE t.gmx_close_intent END
              WHERE s.via = 'stream' AND s.trade_at IS NOT NULL AND s.seen_at > now() - make_interval(days => $1)) x
      WHERE x.at IS NOT NULL`, [days]);
  const r = x => (x === null || x === undefined ? null : Math.round(Number(x) * 10) / 10);
  return {
    days,
    seen: rows.map(x => ({ via: x.via, changes: x.changes, p50_s: r(x.seen_p50_s), p90_s: r(x.seen_p90_s) })),
    placed: { orders: sent?.orders || 0, p50_s: r(sent?.p50_s), p90_s: r(sent?.p90_s) },
    source: 'hl_copy_seen (the trader\'s trade, timed by Hyperliquid\'s trades feed), hl_auto_intents, aster_auto_intents and gmx_auto_intents (when the exchange answered the copy\'s order)',
  };
}

module.exports = { MAX_FOLLOWS, CopyRefused, whyOff, status, traderProfile, follow, stop, tick, watch, watchOne, readNow, delays, overview, copyOpen, copyClose, closeCopy, _positionsOf: positionsOf };
