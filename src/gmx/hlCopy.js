/**
 * Copying a Hyperliquid trader onto GMX (docs/GMX.md, "Copying Hyperliquid traders"), as Aster does (aster/copy.js):
 * the traders are Hyperliquid's (public), watched by hyperliquid/copy.js; a follow with venue 'gmx' has its copies
 * placed in the user's own GMX account through automatic GMX trading (gmx/auto.js): the same approval, terms and checks
 * as copies of GMX traders, and the automatic-order fee GMX takes on every automatic order.
 *
 * The market: the trader's coin as a GMX market with USDC as its short token (the collateral RektBull uses), the one with
 * the most liquidity available on the copy's side when GMX has several; Hyperliquid's HIP-3 markets (stocks and more)
 * have no GMX twin and aren't copied. The same rules as on Hyperliquid: only new positions and their closes; nothing
 * added to a position copying didn't open; not chased once GMX's price has moved more than HL_COPY_MAX_DRIFT_BPS against
 * the follower since the trader's entry; every copy carries the follower's own stop-loss.
 */
const crypto = require('crypto');
const db = require('../config/db');
const { UNFENCED } = require('../lib/readLease');
const env = require('../config/env');
const services = require('../admin/services');
const auto = require('./auto');
const chain = require('./chain');
const markets = require('./markets');
const C = require('./constants');

const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pct = x => Math.round(x * 10000) / 100;
// GMX names some index tokens by their wrapped form.
const ALIAS = { WETH: 'ETH', WBTC: 'BTC', 'BTC.B': 'BTC', 'WBTC.B': 'BTC' };
const coinOf = symbol => { const s = String(symbol || '').toUpperCase(); return ALIAS[s] || s; };

/**
 * The GMX market for a Hyperliquid coin on one side, read now, or null: the deepest on that side, when GMX lists one,
 * among `allowed` (the terms' markets) when they name any (GX2-10).
 */
async function marketFor(coin, side, allowed = null) {
  if (!/^[A-Z0-9]{2,15}$/.test(coin)) return null; // HIP-3 markets (dex:NAME) have no GMX twin
  const only = allowed?.length ? new Set(allowed.map(a => String(a).toLowerCase())) : null;
  const list = (await markets.read({ fresh: true })).filter(m => coinOf(m.symbol) === coin && (!only || only.has(m.market)));
  const depth = m => (side === 'long' ? m.liquidity_long_usd : m.liquidity_short_usd) || 0;
  return list.sort((a, b) => depth(b) - depth(a))[0] || null;
}

async function record(f, p, status, reason, openIntent = null, q = db) {
  await q.query(
    `INSERT INTO hl_copy_trades (id, follow_id, coin, side, leader_entry_px, status, reason, gmx_open_intent, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $6 = 'open' THEN NULL ELSE now() END)`,
    [crypto.randomUUID(), f.id, p.coin, p.side, p.entry_px, status, reason, openIntent],
  );
}

/** A copy closed without an order, under the read's fence and only while still open (hyperliquid/copy.js, closeCopy). */
async function closeCopy(lease, id, reason) {
  await db.tx(async c => {
    await lease.fence(c);
    await c.query(`UPDATE hl_copy_trades SET status = 'closed', reason = $2, closed_at = now() WHERE id = $1 AND status = 'open'`, [id, reason]);
  });
}

/** The user's GMX position in a market, either side, with USDC collateral, or null. Throws when it can't be read. */
async function heldIn(wallet, market) {
  const list = await chain.positions(wallet);
  return list.find(x => x.market === market && x.collateral_token === C.ADDRESSES.usdc && x.size_usd > 0n) || null;
}

/** The trader opened `p` on Hyperliquid: open the follower's copy on GMX, or record why not. */
async function copyOpen(f, p, lease = UNFENCED) {
  const skip = reason => record(f, p, 'skipped', reason);
  if (await services.isPaused('gmx_auto') || await services.isPaused('gmx') || await services.isPaused('perps_copy')) {
    return skip('Copying onto GMX is paused by RektBull for now: nothing was opened.');
  }
  // In the markets the account's terms allow, when they name any (queueHl refuses any other).
  const { rows: [grant] } = await db.query(`SELECT markets FROM gmx_auto_grants WHERE account_id = $1 AND status = 'active'`, [f.account_id]);
  let m;
  try { m = await marketFor(p.coin, p.side, grant?.markets); } catch (err) {
    return skip(`GMX's markets couldn't be read (${err.message}), so nothing was opened.`);
  }
  if (!m) return skip(`${p.coin} has no market on GMX with USDC collateral${grant?.markets?.length ? ' that your terms allow' : ''}, so nothing was opened.`);
  const { rows: [prev] } = await db.query(
    `SELECT t.*, i.status AS open_status, i.market AS open_market FROM hl_copy_trades t LEFT JOIN gmx_auto_intents i ON i.id = t.gmx_open_intent
     WHERE t.follow_id = $1 AND t.coin = $2 AND t.status = 'open'`, [f.id, p.coin]);
  if (prev && ['queued', 'sending', 'sent'].includes(prev.open_status)) return;
  let held;
  try { held = await heldIn(f.wallet, m.market); } catch (err) {
    return skip(`Your GMX positions couldn't be read (${err.message}), so nothing was opened.`);
  }
  const heldSide = held ? (held.is_long ? 'long' : 'short') : null;
  if (prev) {
    // The earlier copy is looked for in its own market: the one chosen now may differ (the terms' markets, or GMX's
    // depth, changed since), and a copy still open there is never forgotten as closed (the #260 review).
    let prevHeld = held;
    if (prev.open_market && prev.open_market !== m.market) {
      try { prevHeld = await heldIn(f.wallet, prev.open_market); } catch (err) {
        return skip(`Your GMX positions couldn't be read (${err.message}), so nothing was opened.`);
      }
    }
    if (prevHeld) return skip(`Your earlier copy of ${p.coin} on GMX is still open, so it wasn't added to.`);
    await closeCopy(lease, prev.id, 'Closed outside copying (by its stop-loss, or by you).');
  }
  let flipping = false;
  if (held && heldSide !== p.side) {
    const { rows: [closing] } = await db.query(
      `SELECT 1 FROM hl_copy_trades t JOIN gmx_auto_intents i ON i.id = t.gmx_close_intent
       WHERE t.follow_id = $1 AND t.coin = $2 AND t.side = $3 AND i.market = $4 AND i.status IN ('queued', 'sending', 'sent') LIMIT 1`, [f.id, p.coin, heldSide, m.market]);
    flipping = !!closing;
  }
  if (held && !flipping) return skip(`You hold a ${heldSide} in ${m.symbol} on GMX that copying didn't open, so nothing was added to it.`);
  if (!(m.price > 0) || !(p.entry_px > 0)) return skip(`There's no GMX price for ${m.symbol} to compare with the trader's entry, so nothing was opened.`);
  const drift = (p.side === 'long' ? m.price - p.entry_px : p.entry_px - m.price) / p.entry_px;
  if (drift > env.hlCopyMaxDriftBps / 10000) {
    return skip(`GMX's price had moved ${pct(drift)}% against you since the trader's entry (${p.entry_px}), more than ${env.hlCopyMaxDriftBps / 100}%, so it wasn't chased.`);
  }
  try {
    await auto.queueHl(f.account_id,
      { kind: 'open', hl_follow_id: f.id, coin: p.coin, market: m.market, is_long: p.side === 'long', size_usd: Number(f.trade_usd),
        leverage: Math.min(p.leverage || 1, Number(f.max_leverage)), stop_loss_pct: Number(f.stop_loss_pct), entry_px: p.entry_px },
      // The read's lease fenced and the copy recorded with its order, in one transaction (hyperliquid/copy.js, fenced).
      { inTx: { before: c => lease.fence(c), after: (c, row) => record(f, p, 'open', null, row.id, c) } });
  } catch (err) {
    if (!(err instanceof auto.AutoRefused)) throw err;
    await skip(err.message);
  }
}

/**
 * The trader closed (or the user stopped copying with a close) before the copy's open executed on GMX, as read before.
 * Decided under a lock on the open (gmx/auto.js readBack marks it executed and reads close_wanted_at in one transaction
 * on that row, so the two can't miss each other: GX2-5): still queued and never claimed, it isn't sent at all; claimed
 * (it may be signed and on its way: GX2-1), being sent or awaiting GMX's keepers, its close is queued as soon as it
 * executes (afterDone); executed meanwhile, { done: true }, for the caller to close it now.
 */
async function closeWhenDone(lease, t, why) {
  return db.tx(async c => {
    await lease.fence(c);
    const { rows: [open] } = await c.query('SELECT status, nonce, filled_usd FROM gmx_auto_intents WHERE id = $1 FOR UPDATE', [t.gmx_open_intent]);
    if (open?.status === 'done') return { done: true, filled_usd: open.filled_usd };
    if (open?.status === 'queued' && (open.nonce === null || open.nonce === undefined)) {
      await c.query(`UPDATE gmx_auto_intents SET status = 'cancelled', error = $2, finished_at = now() WHERE id = $1 AND status = 'queued'`,
        [t.gmx_open_intent, `Cancelled: ${why.toLowerCase()}, so it wasn't sent.`]);
      await c.query(`UPDATE hl_copy_trades SET status = 'closed', reason = $2, closed_at = now() WHERE id = $1 AND status = 'open'`, [t.id, `${why}: it wasn't sent.`]);
      return { cancelled: true };
    }
    if (!open || ['failed', 'cancelled'].includes(open.status)) {
      await c.query(`UPDATE hl_copy_trades SET status = 'closed', reason = $2, closed_at = now() WHERE id = $1 AND status = 'open'`, [t.id, `${why}: it hadn't opened, so there was nothing to close.`]);
      return { cancelled: true };
    }
    await c.query(`UPDATE hl_copy_trades SET close_wanted_at = now(), reason = $2 WHERE id = $1 AND status = 'open'`, [t.id, `${why}: it's closed as soon as GMX executes it.`]);
    return { close_when_done: true };
  });
}

/**
 * A copy whose close waits for its open to execute (closeWhenDone), where GMX then cancelled or failed that open, or
 * executed it with nothing filled: nothing opened, so nothing is closed (afterDone queues a close only for what filled),
 * and the copy is closed here, under the same lock on the open as closeWhenDone and readBack. True if it was (#271 review:
 * a reopen waiting on it goes ahead).
 */
async function closeUnopened(lease, copyId) {
  return db.tx(async c => {
    await lease.fence(c);
    const { rows: [t] } = await c.query(`SELECT gmx_open_intent FROM hl_copy_trades WHERE id = $1 AND status = 'open' AND close_wanted_at IS NOT NULL`, [copyId]);
    if (!t) return false;
    const { rows: [open] } = await c.query('SELECT status, filled_usd FROM gmx_auto_intents WHERE id = $1 FOR UPDATE', [t.gmx_open_intent]);
    const unopened = ['failed', 'cancelled'].includes(open?.status) || (open?.status === 'done' && !(Number(open.filled_usd) > 0));
    if (!unopened) return false; // still on its way (or filled: afterDone closes it)
    const { rowCount } = await c.query(`UPDATE hl_copy_trades SET status = 'closed', reason = $2, closed_at = now() WHERE id = $1 AND status = 'open'`,
      [copyId, 'The trader closed before your copy executed on GMX, and it didn\'t open, so there was nothing to close.']);
    return rowCount > 0;
  });
}

/** The trader closed `p` on Hyperliquid: close the follower's GMX copy, if copying opened one. */
async function copyClose(f, p, lease = UNFENCED) {
  const { rows: [t] } = await db.query(
    `SELECT t.*, i.status AS open_status, i.filled_usd FROM hl_copy_trades t LEFT JOIN gmx_auto_intents i ON i.id = t.gmx_open_intent
     WHERE t.follow_id = $1 AND t.coin = $2 AND t.side = $3 AND t.status = 'open'`, [f.id, p.coin, p.side]); // that side's copy only (#271 review)
  if (!t) return;
  if (['failed', 'cancelled'].includes(t.open_status) || (t.open_status === 'done' && !(Number(t.filled_usd) > 0))) {
    return closeCopy(lease, t.id, 'The trader closed; your copy hadn\'t opened, so there was nothing to close.');
  }
  if (t.open_status !== 'done') {
    const w = await closeWhenDone(lease, t, 'The trader closed before your copy executed on GMX');
    if (!w.done) return w;
    if (!(Number(w.filled_usd) > 0)) return closeCopy(lease, t.id, 'The trader closed; your copy hadn\'t opened, so there was nothing to close.');
  }
  try {
    // close_of: the close is sized to what this copy opened, less what else closed of it (gmx/auto.js, leftOfCopy).
    await auto.queueHl(f.account_id, { kind: 'close', close_of: t.gmx_open_intent }, {
      inTx: {
        before: c => lease.fence(c),
        after: async (c, row) => {
          const { rowCount } = await c.query(`UPDATE hl_copy_trades SET status = 'closed', gmx_close_intent = $2, reason = 'Closed when the trader closed.', closed_at = now() WHERE id = $1 AND status = 'open'`, [t.id, row.id]);
          if (!rowCount) throw new Error('this copy was closed meanwhile');
        },
      },
    });
  } catch (err) {
    if (!(err instanceof auto.AutoRefused)) throw err;
    await db.query(`UPDATE hl_copy_trades SET reason = $2 WHERE id = $1`, [t.id, `The trader closed, but the close couldn't be queued: ${err.message} Close it on the GMX page.`]);
  }
}

/** Closes a follow's open GMX copies when the user stops copying and asks to close them (their own decision). */
async function closeAll(account, f) {
  const { rows: open } = await db.query(
    `SELECT t.*, i.status AS open_status FROM hl_copy_trades t JOIN gmx_auto_intents i ON i.id = t.gmx_open_intent WHERE t.follow_id = $1 AND t.status = 'open'`, [f.id]);
  const closes = [];
  for (const t of open) {
    if (t.open_status !== 'done') {
      const w = await closeWhenDone(UNFENCED, t, 'You stopped copying before this copy executed on GMX');
      if (!w.done) { closes.push({ coin: t.coin, ...w }); continue; }
    }
    try {
      // Only while the copy is still open, in the same transaction as its close (as copyClose): a close the watcher
      // copied meanwhile is the copy's one close, never a second of the same size (GX2-6).
      const intent = await auto.queueHl(account.id, { kind: 'close', close_of: t.gmx_open_intent }, {
        inTx: {
          after: async (c, row) => {
            const { rowCount } = await c.query(`UPDATE hl_copy_trades SET status = 'closed', gmx_close_intent = $2, reason = 'Closed when you stopped copying.', closed_at = now() WHERE id = $1 AND status = 'open'`, [t.id, row.id]);
            if (!rowCount) throw new auto.AutoRefused('This copy was already being closed.', 409, 'already_closing');
          },
        },
      });
      closes.push({ coin: t.coin, intent: { id: intent.id, status: intent.status } });
    } catch (err) {
      if (!(err instanceof auto.AutoRefused)) throw err;
      if (err.code === 'already_closing') { closes.push({ coin: t.coin, note: err.message }); continue; }
      closes.push({ coin: t.coin, error: `${err.message} Close it on the GMX page.` });
    }
  }
  return closes;
}

module.exports = { marketFor, copyOpen, copyClose, closeAll, closeUnopened, _coinOf: coinOf, _short: short };
