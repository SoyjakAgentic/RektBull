/**
 * What ends when an account's EVM wallet is unlinked (OPEN_ITEMS 9): the automatic trading that wallet approved. An
 * Aster grant, a Hyperliquid grant, a GMX grant and a Polymarket Session Key each act in the first wallet's own account there (its
 * Aster and Hyperliquid accounts, its Deposit Wallet), and the account's next wallet isn't that one. They're ended as a
 * revoke ends them (what's queued and not yet sent is cancelled), and the copying that runs on them stops: Hyperliquid
 * and Aster follows are stopped, and Polymarket follows stop copying automatically (copying by hand, which the user's
 * own wallet signs, carries on). Positions and orders already on the venue stay there, in that wallet's account.
 *
 * A wallet is linked only into an empty slot (siwe.linkWallet), so a change is always an unlink first: this runs in
 * the unlink's transaction, with the account row locked, and the page says what ends before the user confirms.
 */

/** The automatic trading the account's EVM wallet has on now, named for the page (none: an empty list). */
async function whatEnds(c, accountId) {
  const n = async sql => (await c.query(sql, [accountId])).rows[0].n;
  const out = [];
  if (await n(`SELECT count(*)::int AS n FROM hl_auto_grants WHERE account_id = $1 AND status = 'active'`)) out.push('automatic trading on Hyperliquid');
  if (await n(`SELECT count(*)::int AS n FROM aster_auto_grants WHERE account_id = $1 AND status = 'active'`)) out.push('automatic trading on Aster');
  if (await n(`SELECT count(*)::int AS n FROM polymarket_sessions WHERE account_id = $1 AND status IN ('pending', 'active')`)) out.push('automatic trading on Polymarket (its Session Key)');
  const hl = await n(`SELECT count(*)::int AS n FROM hl_copy_follows WHERE account_id = $1 AND status = 'active'`);
  if (hl) out.push(`copying ${hl} trader${hl === 1 ? '' : 's'} on Hyperliquid or Aster`);
  const pm = await n(`SELECT count(*)::int AS n FROM polymarket_copy_follows WHERE account_id = $1 AND status = 'active' AND automatic`);
  if (pm) out.push(`copying ${pm} Polymarket trader${pm === 1 ? '' : 's'} automatically`);
  // GMX's grant trades for the wallet that approved it, and ends at its next send once that wallet is gone: asked here
  // and ended with the rest, so the page says so first (sign-in audit SI-7).
  if (await n(`SELECT count(*)::int AS n FROM gmx_auto_grants WHERE account_id = $1 AND status IN ('pending', 'active')`)) out.push('automatic trading on GMX');
  const gmx = await n(`SELECT count(*)::int AS n FROM gmx_copy_follows WHERE account_id = $1 AND status = 'active' AND automatic`);
  if (gmx) out.push(`copying ${gmx} GMX trader${gmx === 1 ? '' : 's'} automatically`);
  return out;
}

const WHY = 'Your EVM wallet was unlinked from the account.';

/** Ends it all, in the unlink's transaction (`c`). Returns what ended, by kind. */
async function end(c, accountId) {
  const run = async (sql, params = [accountId]) => (await c.query(sql, params)).rowCount;
  const ended = {
    hyperliquid: await run(`UPDATE hl_auto_grants SET status = 'revoked', ended_at = now() WHERE account_id = $1 AND status = 'active'`),
    aster: await run(`UPDATE aster_auto_grants SET status = 'revoked', ended_at = now() WHERE account_id = $1 AND status = 'active'`),
    polymarket: await run(`UPDATE polymarket_sessions SET status = 'revoked', ended_at = now() WHERE account_id = $1 AND status IN ('pending', 'active')`),
  };
  for (const table of ['hl_auto_intents', 'aster_auto_intents']) {
    await run(`UPDATE ${table} SET status = 'cancelled', error = $2, finished_at = now() WHERE account_id = $1 AND status = 'queued'`, [accountId, `Cancelled: ${WHY} Nothing was sent.`]);
  }
  ended.follows = await run(`UPDATE hl_copy_follows SET status = 'stopped', stop_reason = $2, stopped_at = now() WHERE account_id = $1 AND status = 'active'`, [accountId, WHY]);
  ended.polymarket_automatic_copies = await run(`UPDATE polymarket_copy_follows SET automatic = false WHERE account_id = $1 AND status = 'active' AND automatic`);
  // GMX: ended as gmx/auto.js ends a grant (its unsent opens and closes failed; a copy's stop-loss, and the key's ETH
  // sent back to the wallet that approved it, still go out under the key while it's kept). Automatic GMX follows stop
  // copying automatically; copying by hand carries on.
  const gmxAuto = require('../gmx/auto');
  const { rows: grants } = await c.query(`SELECT * FROM gmx_auto_grants WHERE account_id = $1 AND status IN ('pending', 'active')`, [accountId]);
  ended.gmx = 0;
  for (const g of grants) if (await gmxAuto.end(g, 'the account\'s linked wallet changed', c)) ended.gmx++;
  ended.gmx_automatic_copies = await run(`UPDATE gmx_copy_follows SET automatic = false WHERE account_id = $1 AND status = 'active' AND automatic`);
  return ended;
}

/**
 * For a transaction that records an approval (a Hyperliquid or Aster grant, a Polymarket Session Key): whether the
 * account's EVM wallet is still `wallet`, its row locked as the unlink locks it (#214 review). An unlink that commits
 * first ends what was recorded before it; this keeps one from being recorded after it, for a wallet no longer linked.
 */
async function stillLinked(c, accountId, wallet) {
  const { rows: [a] } = await c.query('SELECT wallet FROM accounts WHERE id = $1 FOR SHARE', [accountId]);
  return !!a?.wallet && String(a.wallet).toLowerCase() === String(wallet || '').toLowerCase();
}

const CHANGED = 'Your EVM wallet was unlinked from the account while this was being approved, so RektBull recorded nothing and won\'t use its key.';

module.exports = { whatEnds, end, stillLinked, WHY, CHANGED };
