/**
 * Polymarket fills carrying RektBull's builder code, read from Polymarket's
 * public builder-trades feed (GET clob.polymarket.com/builder/trades,
 * docs.polymarket.com/api-reference/trade/get-builder-trades), for RektBull
 * Points: each confirmed fill of an order RektBull prepared earns its user a
 * rebate of the builder fee on it.
 *
 * A fill is matched to a user only by what proves the user's own key is behind it (final review, FR-A1, A3):
 *   - a TAKER fill, by the hash of the order RektBull prepared (`takerOrderHash`), when that order was for the fill's
 *     wallet. The hash covers the order's signer, the account's own key, so a filled order with it was that key's;
 *     an automatic entry's (or automatic copy's) hash is the order RektBull's Session Key signed for the user's Deposit Wallet;
 *   - otherwise, by the fill's wallet, only when it's derived from an account's own key: the key itself (an EOA) or
 *     the Deposit Wallet worked out from it. A wallet an account only named (a Proxy, a Safe, an older Deposit
 *     Wallet; anyone can name any address) is never matched this way.
 * The fee is RektBull's builder rate on the fill's USDC size (`sizeUsdc`, six
 * decimals): the taker rate for a TAKER trade, the maker rate otherwise. The
 * feed's own fee fields aren't documented as the builder fee, so they aren't
 * used. A fill credited once is never credited again (rewards/points.js).
 */
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const pm = require('../providers/polymarket');
const points = require('../rewards/points');
const builders = require('./builders');

const LOOKBACK_S = 2 * 86400; // every pass reads the last two days: a fill missed once is caught next time
const MAX_PAGES = 50;
const END = 'LTE='; // the feed's last-page cursor

/** Is `wallet` derived from `signer` (the account's own key): the key itself, or its Deposit Wallet? */
function ownedBy(wallet, signer) {
  if (!/^0x[0-9a-f]{40}$/i.test(String(signer || ''))) return false;
  const w = String(wallet).toLowerCase();
  if (w === String(signer).toLowerCase()) return true;
  try { return w === require('./wallets').depositWalletAddress(signer).toLowerCase(); } catch { return false; }
}

/** The account a fill belongs to: by the order RektBull prepared, else by a wallet derived from its own key; or null. */
async function accountFor(t) {
  const maker = String(t.maker || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(maker)) return null;
  const hash = String(t.takerOrderHash || '').toLowerCase();
  // takerOrderHash is the taker's order: RektBull's user's only on a TAKER fill (FR-A3).
  if (hash && String(t.tradeType || '').toUpperCase() === 'TAKER') {
    const { rows: [o] } = await db.query('SELECT account_id, wallet FROM polymarket_orders WHERE lower(order_hash) = $1 ORDER BY created_at LIMIT 1', [hash]);
    if (o && String(o.wallet).toLowerCase() === maker) return o.account_id;
    const { rows: [a] } = await db.query(
      `SELECT a.account_id, s.wallet FROM polymarket_auto_orders a JOIN polymarket_sessions s ON s.id = a.session_id WHERE lower(a.order_hash) = $1 LIMIT 1`,
      [hash],
    );
    if (a && String(a.wallet).toLowerCase() === maker) return a.account_id;
    // An automatic copy of a followed trader (polymarket/copy.js), signed by the Session Key for the Deposit Wallet.
    const { rows: [c] } = await db.query(
      `SELECT c.account_id, s.wallet FROM polymarket_copy_orders c JOIN polymarket_sessions s ON s.id = c.session_id WHERE lower(c.order_hash) = $1 LIMIT 1`,
      [hash],
    );
    if (c && String(c.wallet).toLowerCase() === maker) return c.account_id;
  }
  // By the wallet: the newest order or session for it whose own key it's derived from.
  const { rows } = await db.query(
    `SELECT account_id, signer, created_at FROM polymarket_orders WHERE wallet = $1 AND wallet_type IN ('eoa', 'deposit')
     UNION ALL SELECT account_id, signer, created_at FROM polymarket_sessions WHERE lower(wallet) = $1
     ORDER BY created_at DESC LIMIT 20`,
    [maker],
  );
  return rows.find(r => ownedBy(maker, r.signer))?.account_id || null;
}

/** RektBull's builder fee on one fill, in dollars, at the rates of the code it carried. */
function feeOf(t, b = builders.main()) {
  const usd = Number(t.sizeUsdc) / 1e6;
  if (!(usd > 0)) return 0;
  const bps = String(t.tradeType).toUpperCase() === 'TAKER' ? b.takerBps : b.makerBps;
  return usd * bps / 10000;
}

/** One pass: read the recent fills and credit the rebates not yet credited. */
async function tick({ now = Date.now() } = {}) {
  if (!env.polymarketBuilderCode || !env.databaseUrl) return { read: 0, credited: 0 };
  const after = String(Math.floor(now / 1000) - LOOKBACK_S);
  let read = 0; let credited = 0;
  for (const b of builders.all()) { // the main code and the AI code each have their own feed
    let cursor = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const out = await pm.builderTrades(b.code, { cursor, after });
      const trades = Array.isArray(out?.data) ? out.data : [];
      for (const t of trades) {
        read++;
        if (String(t.builder || '').toLowerCase() !== b.code) continue;
        if (!/CONFIRMED/i.test(String(t.status || ''))) continue; // only fills settled onchain
        const accountId = await accountFor(t);
        const feeUsd = feeOf(t, b);
        if (!accountId || !(feeUsd > 0)) continue;
        const row = await points.safeCredit({ accountId, source: 'polymarket_fill', ref: String(t.id), feeUsd });
        if (row) credited++;
      }
      cursor = out?.next_cursor;
      if (!cursor || cursor === END || !trades.length) break;
    }
  }
  if (credited) logger.info('Polymarket fills rebated in RektBull Points', { read, credited });
  return { read, credited };
}

module.exports = { tick, feeOf, accountFor, ownedBy, LOOKBACK_S };
