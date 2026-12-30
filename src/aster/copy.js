/**
 * Copying a Hyperliquid trader onto Aster (docs/ASTER.md, "Copy trading"). Aster doesn't publish other traders'
 * positions or fills, so the traders copied are Hyperliquid's (public), watched by hyperliquid/copy.js; a follow with
 * venue 'aster' has its copies placed in the user's own Aster account instead, through Aster automatic trading
 * (aster/auto.js): the same approval, limits and checks. Copies are RektBull's decision (source 'agent'), so they carry
 * its fees on decided trades: 0.05% to open, 0.10% to close at a profit, nothing at a loss.
 *
 * The market: the trader's coin as its USDT perpetual on Aster (BTC -> BTCUSDT), when Aster lists it and it's deep
 * enough; Hyperliquid's HIP-3 markets (stocks and more) have no Aster twin and aren't copied. The same rules as on
 * Hyperliquid: only new positions and their closes; nothing added to a position copying didn't open; not chased once
 * the price on Aster has moved more than HL_COPY_MAX_DRIFT_BPS against the follower since the trader's entry; every
 * copy carries the follower's own stop-loss.
 */
const crypto = require('crypto');
const db = require('../config/db');
const { UNFENCED } = require('../lib/readLease');
const env = require('../config/env');
const services = require('../admin/services');
const auto = require('./auto');

const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pct = x => Math.round(x * 10000) / 100;

/** The Aster market for a Hyperliquid coin, or null: its USDT perpetual, when listed. */
async function symbolFor(coin) {
  if (!/^[A-Z0-9]{2,15}$/.test(coin)) return null; // HIP-3 markets (dex:NAME) have no Aster twin
  return (await auto.market(`${coin}USDT`)) ? `${coin}USDT` : null;
}

async function record(f, p, symbol, status, reason, openIntent = null, q = db) {
  await q.query(
    `INSERT INTO hl_copy_trades (id, follow_id, coin, side, leader_entry_px, status, reason, aster_open_intent, closed_at)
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

/** The trader opened `p` on Hyperliquid: open the follower's copy on Aster, or record why not. */
async function copyOpen(f, p, lease = UNFENCED) {
  const skip = reason => record(f, p, null, 'skipped', reason);
  if (await services.isPaused('aster') || await services.isPaused('perps_copy')) return skip('Copy trading on Aster is paused by RektBull for now: nothing was opened.');
  const symbol = await symbolFor(p.coin).catch(() => null);
  if (!symbol) return skip(`${p.coin} has no USDT perpetual on Aster, so nothing was opened.`);
  const { rows: [prev] } = await db.query(
    `SELECT t.*, i.status AS open_status FROM hl_copy_trades t LEFT JOIN aster_auto_intents i ON i.id = t.aster_open_intent
     WHERE t.follow_id = $1 AND t.coin = $2 AND t.status = 'open'`, [f.id, p.coin]);
  if (prev && ['queued', 'sending'].includes(prev.open_status)) return;
  // Read with the key of the account's grant that's on for this wallet (copying runs only on one).
  const g = await auto.activeGrant(f.account_id);
  if (!g || g.wallet !== String(f.wallet).toLowerCase()) return skip('Automatic trading on Aster isn\'t on for this wallet, so nothing was opened.');
  let held;
  try { held = await auto.positionOf(g, symbol, `copy:${f.id}`); } catch (err) {
    return skip(`Your Aster positions couldn't be read (${err.message}), so nothing was opened.`);
  }
  const heldSide = held ? (Number(held.positionAmt) > 0 ? 'long' : 'short') : null;
  if (prev && !held) {
    await closeCopy(lease, prev.id, 'Closed outside copying (by its stop-loss or take-profit, or by you).');
  } else if (prev) return skip(`Your earlier copy in ${symbol} is still open, so it wasn't added to.`);
  let flipping = false;
  if (held && heldSide !== p.side) {
    const { rows: [closing] } = await db.query(
      `SELECT 1 FROM hl_copy_trades t JOIN aster_auto_intents i ON i.id = t.aster_close_intent
       WHERE t.follow_id = $1 AND t.coin = $2 AND t.side = $3 AND i.status IN ('queued', 'sending') LIMIT 1`, [f.id, p.coin, heldSide]);
    flipping = !!closing;
  }
  if (held && !flipping) return skip(`You hold a ${heldSide} in ${symbol} on Aster that copying didn't open, so nothing was added to it.`);
  const m = await auto.market(symbol);
  if (!m || !(m.mark > 0) || !(p.entry_px > 0)) return skip(`There's no Aster price for ${symbol} to compare with the trader's entry, so nothing was opened.`);
  const drift = (p.side === 'long' ? m.mark - p.entry_px : p.entry_px - m.mark) / p.entry_px;
  if (drift > env.hlCopyMaxDriftBps / 10000) {
    return skip(`Aster's price had moved ${pct(drift)}% against you since the trader's entry (${p.entry_px}), more than ${env.hlCopyMaxDriftBps / 100}%, so it wasn't chased.`);
  }
  const lev = Math.max(1, Math.min(p.leverage || 1, f.max_leverage, env.asterAutoMaxLeverage));
  try {
    await auto.queue({ id: f.account_id, wallet: f.wallet },
      { symbol, side: p.side, size_usd: Number(f.trade_usd), leverage: lev, stop_loss_pct: Number(f.stop_loss_pct), take_profit_pct: f.take_profit_pct === null ? null : Number(f.take_profit_pct) },
      { source: 'agent', reason: `Copying ${short(f.leader)} onto Aster: they opened a ${p.side} in ${p.coin}`, followId: f.id,
        // The read's lease fenced and the copy recorded with its order, in one transaction (hyperliquid/copy.js, fenced).
        inTx: { before: c => lease.fence(c), after: (c, row) => record(f, p, symbol, 'open', null, row.id, c) } });
  } catch (err) {
    if (!(err instanceof auto.AutoRefused)) throw err;
    await skip(err.message);
  }
}

/** The trader closed `p` on Hyperliquid: close the follower's Aster copy, if copying opened one. */
async function copyClose(f, p, lease = UNFENCED) {
  const { rows: [t] } = await db.query(
    `SELECT t.*, i.status AS open_status, i.filled_usd, i.symbol FROM hl_copy_trades t LEFT JOIN aster_auto_intents i ON i.id = t.aster_open_intent
     WHERE t.follow_id = $1 AND t.coin = $2 AND t.side = $3 AND t.status = 'open'`, [f.id, p.coin, p.side]); // that side's copy only (#271 review)
  if (!t) return;
  if (['failed', 'cancelled'].includes(t.open_status) || (t.open_status === 'done' && !(Number(t.filled_usd) > 0))) {
    return closeCopy(lease, t.id, 'The trader closed; your copy hadn\'t opened, so there was nothing to close.');
  }
  try {
    // closeOf: the close is sized to what this copy filled, not the whole position (aster/auto.js, copiedSize).
    await auto.queue({ id: f.account_id, wallet: f.wallet }, { symbol: t.symbol, side: 'close' },
      { source: 'agent', reason: `Copying ${short(f.leader)} onto Aster: they closed their ${p.side} in ${p.coin}`, followId: f.id, closeOf: t.aster_open_intent,
        inTx: {
          before: c => lease.fence(c),
          after: async (c, row) => {
            const { rowCount } = await c.query(`UPDATE hl_copy_trades SET status = 'closed', aster_close_intent = $2, reason = 'Closed when the trader closed.', closed_at = now() WHERE id = $1 AND status = 'open'`, [t.id, row.id]);
            if (!rowCount) throw new Error('this copy was closed meanwhile');
          },
        } });
  } catch (err) {
    if (!(err instanceof auto.AutoRefused)) throw err;
    await db.query(`UPDATE hl_copy_trades SET reason = $2 WHERE id = $1`, [t.id, `The trader closed, but the close couldn't be queued: ${err.message} Close it on the Aster page.`]);
  }
}

/** Closes a follow's open Aster copies when the user stops copying and asks to close them (their own decision). */
async function closeAll(account, f) {
  const { rows: open } = await db.query(
    `SELECT t.*, i.symbol FROM hl_copy_trades t JOIN aster_auto_intents i ON i.id = t.aster_open_intent WHERE t.follow_id = $1 AND t.status = 'open'`, [f.id]);
  const closes = [];
  for (const t of open) {
    try {
      const intent = await auto.queue(account, { symbol: t.symbol, side: 'close' }, { source: 'user', reason: `You stopped copying ${short(f.leader)} and closed its copies`, followId: f.id, closeOf: t.aster_open_intent });
      await db.query(`UPDATE hl_copy_trades SET status = 'closed', aster_close_intent = $2, reason = 'Closed when you stopped copying.', closed_at = now() WHERE id = $1`, [t.id, intent.id]);
      closes.push({ coin: t.coin, symbol: t.symbol, intent });
    } catch (err) {
      if (!(err instanceof auto.AutoRefused)) throw err;
      closes.push({ coin: t.coin, symbol: t.symbol, error: `${err.message} Close it on the Aster page.` });
    }
  }
  return closes;
}

module.exports = { symbolFor, copyOpen, copyClose, closeAll };
