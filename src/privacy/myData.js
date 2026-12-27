/**
 * A signed-in user's own data: download all of it, or delete what can be
 * deleted. Only a normal sign-in can do either (an extension token can't).
 *
 * Deleting removes: the email address, alert channels (Telegram, email,
 * push) and their delivery records, risk monitor wallets and alerts, AI
 * agent settings (switches, schedules, watched tokens, last runs),
 * extension links, trading safety settings, free-use counters and pending
 * codes. It keeps what other records depend on, tied to the wallet address:
 * credits, top-ups, deposits, passes, paid runs, claims, and trades made through
 * RektBull (a payment or trade record has to say who it was for). Anything
 * onchain is public and can't be deleted by anyone.
 */
const db = require('../config/db');
const { ident } = require('../lib/sqlText'); // a table or column name, only from a fixed list

class DataRefused extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const TABLES = {
  credit_ledger: 'SELECT delta_cents, reason, ref, created_at FROM credit_ledger WHERE account_id = $1 ORDER BY created_at',
  invoices: 'SELECT id, status, chain, token, amount_cents, paid_cents, deposit_address, product, created_at, expires_at FROM invoices WHERE account_id = $1 ORDER BY created_at',
  deposits: 'SELECT chain, token, tx_hash, from_address, amount_cents, status, seen_at, credited_at FROM deposits WHERE account_id = $1 ORDER BY seen_at',
  passes: 'SELECT product, starts_at, ends_at FROM passes WHERE account_id = $1 ORDER BY starts_at',
  runs: 'SELECT product, payment_method, price_cents, status, input, created_at FROM runs WHERE account_id = $1 ORDER BY created_at',
  monthly_counters: `SELECT key, period, allowance, used FROM period_usage WHERE subject = 'account:' || $1 ORDER BY period`,
  trade_settings: 'SELECT * FROM trade_settings WHERE account_id = $1',
  trade_proposals: 'SELECT * FROM trade_proposals WHERE account_id = $1 ORDER BY created_at',
  positions: 'SELECT chain, token, amount_raw, cost_usd, updated_at FROM positions WHERE account_id = $1',
  trade_permissions: 'SELECT id, wallet, chain_id, wallet_type, router, delegate, expires_at, status, created_at, revoked_at FROM trade_permissions WHERE account_id = $1',
  trade_intents: 'SELECT * FROM trade_intents WHERE account_id = $1 ORDER BY created_at',
  solana_orders: 'SELECT o.*, (SELECT json_agg(f ORDER BY f.created_at) FROM solana_order_fills f WHERE f.order_id = o.id) AS fills FROM solana_orders o WHERE account_id = $1 ORDER BY created_at',
  evm_orders: 'SELECT o.*, (SELECT json_agg(f ORDER BY f.created_at) FROM meme_order_fills f WHERE f.order_id = o.id) AS fills FROM meme_orders o WHERE account_id = $1 ORDER BY created_at',
  monitored_wallets: 'SELECT wallet, label, created_at, last_checked_at FROM monitored_wallets WHERE account_id = $1',
  followed_wallets: 'SELECT address, family, label, created_at FROM followed_wallets WHERE account_id = $1 ORDER BY created_at',
  monitor_alerts: 'SELECT wallet, kind, severity, title, detail, created_at, read_at FROM monitor_alerts WHERE account_id = $1 ORDER BY created_at',
  alert_channels: 'SELECT kind, label, target, min_severity, verified_at, disabled_at FROM alert_channels WHERE account_id = $1',
  telegram_trading: 'SELECT enabled, updated_at FROM telegram_trading WHERE account_id = $1',
  contract_audits: 'SELECT run_id, chain, address, created_at FROM audit_reports WHERE account_id = $1 ORDER BY created_at',
  ai_agents: 'SELECT agent, enabled, every_hours, settings, last_run_at, last_result, last_error, updated_at FROM agent_settings WHERE account_id = $1 ORDER BY agent',
  extension_links: 'SELECT label, created_at, expires_at, last_used_at, revoked_at FROM extension_tokens WHERE account_id = $1',
  governance_spaces: 'SELECT space_id, created_at FROM governance_spaces WHERE account_id = $1',
  governance_governors: 'SELECT chain, address, name, created_at FROM governance_governors WHERE account_id = $1',
  governance_votes: 'SELECT wallet, space_id, proposal_id, choice, receipt_id, created_at FROM governance_votes WHERE account_id = $1 ORDER BY created_at',
  hosted_checkouts: 'SELECT gateway, amount_cents, product, status, pay_currency, created_at, paid_at FROM hosted_invoices WHERE account_id = $1 ORDER BY created_at',
  yield_moves: 'SELECT wallet, chain, asset, from_protocol, to_protocol, amount_raw, fee_raw, fee_bps, fee_wallet, status, tx_hashes, fee_paid_raw, created_at, confirmed_at FROM yield_moves WHERE account_id = $1 ORDER BY created_at',
  yield_permissions: 'SELECT wallet, chain_id, router, status, expires_at, created_at, revoked_at FROM yield_permissions WHERE account_id = $1',
  yield_auto_actions: 'SELECT a.kind, a.from_venue, a.to_venue, a.asset, a.amount_raw, a.reason, a.status, a.tx_hash, a.created_at FROM yield_auto_actions a JOIN yield_permissions p ON p.id = a.permission_id WHERE p.account_id = $1 ORDER BY a.created_at',
  aster_auto_grants: 'SELECT g.wallet, g.agent_address, g.valid_until, g.max_trade_usd, g.max_day_usd, g.max_leverage, g.markets, g.opt_ins, g.terms, g.status, g.created_at, g.ended_at FROM aster_auto_grants g WHERE g.account_id = $1 ORDER BY g.created_at',
  aster_agent_keys: 'SELECT address, status, created_at, ready_at, granted_at, ended_at, disabled_at FROM aster_agent_keys WHERE account_id = $1 ORDER BY created_at',
  polymarket_copy_follows: 'SELECT leader, label, automatic, alerts, order_usd, max_over_cents, follow_sells, min_hours_left, min_leader_usd, thin_books, thin_books_by, status, created_at, stopped_at FROM polymarket_copy_follows WHERE account_id = $1 ORDER BY created_at',
  gmx_copy_follows: 'SELECT leader, label, alerts, collateral_usdc, max_leverage, stop_loss_pct, max_drift_pct, automatic, status, created_at, stopped_at FROM gmx_copy_follows WHERE account_id = $1 ORDER BY created_at',
  gmx_auto_grants: 'SELECT wallet, subaccount, valid_until, max_trade_usd, max_day_usd, max_leverage, markets, thin_markets, max_count, float_wei, top_up_wei, country, seen_at, terms, status, end_reason, created_at, activated_at, ended_at, swept_at, sweep_tx FROM gmx_auto_grants WHERE account_id = $1 ORDER BY created_at',
  gmx_auto_orders: 'SELECT kind, market, is_long, size_usd, collateral_usdc, leverage, stop_loss_pct, status, tx_hash, order_key, filled_usd, error, created_at, sent_at, finished_at FROM gmx_auto_intents WHERE account_id = $1 ORDER BY created_at',
  polymarket_copy_orders: 'SELECT side, market, asset_id, outcome, amount_usd, shares, price_limit, status, filled_usd, filled_shares, error, created_at FROM polymarket_copy_orders WHERE account_id = $1 ORDER BY created_at',
  claims: 'SELECT wallet, chain, items, fee_bps, fee_wallet, status, tx_hashes, received, fee_paid, created_at, confirmed_at FROM claims WHERE account_id = $1 ORDER BY created_at',
};

/** Everything RektBull holds about the account, as one JSON document. */
async function exportAll(account) {
  const { rows: [acct] } = await db.query('SELECT wallet, solana_wallet, email, created_at FROM accounts WHERE id = $1', [account.id]);
  const out = { exported_at: new Date().toISOString(), account: acct };
  for (const [name, sql] of Object.entries(TABLES)) {
    try { out[name] = (await db.query(sql, [account.id])).rows; } catch (err) { out[name] = { not_exported: err.message }; }
  }
  return out;
}

/** Deletes the account's personal data that nothing else depends on. Returns what was removed. */
async function deleteMine(account, { confirm } = {}) {
  if (account.scope) throw new DataRefused('Sign in on rektbull.com to delete your data.', 403);
  if (confirm !== 'DELETE') throw new DataRefused('Type DELETE to confirm.');
  return db.tx(async c => {
    // Checked inside the deletion's own transaction, with the account row locked (OPEN_ITEMS 10). A grant, permission,
    // Session Key, order or follow is saved with a foreign key to it, which waits on this lock: one being saved now is
    // either seen by the checks below (it committed first) or saved after the deletion, as something done since.
    await c.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [account.id]);
    const count = async sql => (await c.query(sql, [account.id])).rows[0].n;
    if (await count(`SELECT count(*)::int AS n FROM trade_permissions WHERE account_id = $1 AND status = 'active' AND expires_at > now()`)) {
      throw new DataRefused('Stop automatic trading first (on the Trade page, "Stop all automatic trading"), so no permission is left running.', 409);
    }
    // Automatic trading on perps and predictions: a grant or Session Key still on would keep trading for the account.
    for (const [sql, where] of [
      [`SELECT count(*)::int AS n FROM hl_auto_grants WHERE account_id = $1 AND status = 'active' AND valid_until > now()`, 'on Hyperliquid (on the Perps page)'],
      [`SELECT count(*)::int AS n FROM aster_auto_grants WHERE account_id = $1 AND status = 'active' AND valid_until > now()`, 'on Aster (on the Aster page)'],
      [`SELECT count(*)::int AS n FROM polymarket_sessions WHERE account_id = $1 AND status IN ('pending', 'active')`, 'on Polymarket (on the Predictions page)'],
      [`SELECT count(*)::int AS n FROM gmx_auto_grants WHERE account_id = $1 AND status IN ('pending', 'active')`, 'on GMX (on the GMX page)'],
    ]) {
      if (await count(sql)) throw new DataRefused(`Stop automatic trading ${where} first, so no permission is left running.`, 409);
    }
    if (await count(`SELECT count(*)::int AS n FROM yield_permissions WHERE account_id = $1 AND status = 'active' AND expires_at > now()`)) {
      throw new DataRefused('Stop automatic yield rebalancing first, so no permission is left running.', 409);
    }
    // An order goes from prepared to open without touching the account row, so its rows are locked and read as they
    // are: one opened meanwhile is seen here; one opened after waits, and finds its row deleted.
    const live = async table => (await c.query(`SELECT state FROM ${ident(table, ['solana_orders', 'meme_orders'])} WHERE account_id = $1 FOR UPDATE`, [account.id])).rows.some(o => ['open', 'triggered'].includes(o.state));
    if (await live('solana_orders')) throw new DataRefused('Cancel your Solana orders first (on the Trade page), so none is left for RektBull to fill.', 409);
    if (await live('meme_orders')) throw new DataRefused('Cancel your orders on BNB Chain and Base first (on the Trade page), so none is left for RektBull to fill.', 409);
    const removed = {};
    const run = async (name, sql) => { removed[name] = (await c.query(sql, [account.id])).rowCount; };
    await run('alert_channels', 'DELETE FROM alert_channels WHERE account_id = $1'); // with their deliveries
    await run('alert_link_codes', 'DELETE FROM alert_link_codes WHERE account_id = $1');
    await run('telegram_trading', 'DELETE FROM telegram_trading WHERE account_id = $1');
    await run('telegram_pending', 'DELETE FROM telegram_pending WHERE account_id = $1');
    await run('monitor_alerts', 'DELETE FROM monitor_alerts WHERE account_id = $1');
    await run('monitored_wallets', 'DELETE FROM monitored_wallets WHERE account_id = $1');
    await run('followed_wallets', 'DELETE FROM followed_wallets WHERE account_id = $1');
    // Polymarket traders followed: stopped and their names removed; the copies made (trades) stay, like other trades.
    await run('polymarket_copy_follows', `UPDATE polymarket_copy_follows SET status = 'stopped', label = NULL, automatic = false, alerts = false, thin_books = false, thin_books_by = NULL,
      stop_reason = 'Your data was deleted.', stopped_at = COALESCE(stopped_at, now()) WHERE account_id = $1 AND (status = 'active' OR label IS NOT NULL OR thin_books_by IS NOT NULL)`);
    // GMX traders followed: deleted. The automatic copies made (trades, kept like other trades) lose only their link to the follow.
    await c.query('UPDATE gmx_auto_intents SET follow_id = NULL WHERE account_id = $1 AND follow_id IS NOT NULL', [account.id]);
    await run('gmx_copy_follows', 'DELETE FROM gmx_copy_follows WHERE account_id = $1');
    // Ended automatic GMX approvals stay (their keys are retired from them), without where the user was last seen.
    await run('gmx_auto_grant_locations', `UPDATE gmx_auto_grants SET country = NULL, seen_at = NULL WHERE account_id = $1 AND status = 'ended' AND (country IS NOT NULL OR seen_at IS NOT NULL)`);
    await run('ai_agents', 'DELETE FROM agent_settings WHERE account_id = $1');
    const { rows: links } = await c.query('DELETE FROM extension_tokens WHERE account_id = $1 RETURNING jti', [account.id]);
    removed.extension_links = links.length;
    require('../auth/extensionTokens').forget(links.map(l => l.jti)); // stop them working at once
    await run('trade_settings', 'DELETE FROM trade_settings WHERE account_id = $1');
    await run('solana_orders', 'DELETE FROM solana_orders WHERE account_id = $1'); // with their fills
    await run('evm_orders', 'DELETE FROM meme_orders WHERE account_id = $1'); // with their fills
    await run('governance_spaces', 'DELETE FROM governance_spaces WHERE account_id = $1');
    await run('governance_governors', 'DELETE FROM governance_governors WHERE account_id = $1');
    await run('governance_votes', 'DELETE FROM governance_votes WHERE account_id = $1'); // the votes themselves are public on Snapshot
    await run('free_use_counters', `DELETE FROM free_usage WHERE subject = 'account:' || $1`);
    await run('email', 'UPDATE accounts SET email = NULL WHERE id = $1 AND email IS NOT NULL');
    return { removed, kept: 'Credits, top-ups, deposits, passes, paid runs, claims and yield moves (with their fees) and trades stay, tied to your wallet address: they are records of payments and trades. Anything onchain is public and permanent.' };
  });
}

module.exports = { exportAll, deleteMine, DataRefused };
