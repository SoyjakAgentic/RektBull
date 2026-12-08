/**
 * An alert to RektBull's owners (the accounts whose EVM or Solana wallet is in ADMIN_WALLETS), at most once a day per
 * kind: an email, Telegram message or push, as each owner set it up (alerts/dispatch.js). Raising it again the same day
 * queues it again (deliveries already made aren't repeated), so a caller that retries after a failed queue is delivered.
 */
const db = require('../config/db');
const env = require('../config/env');

/** monitorKind: the alert's kind in monitor_alerts; source: what raised it, shown with the text. */
async function alertOwners({ monitorKind, source }, kind, title, text) {
  const day = new Date().toISOString().slice(0, 10);
  // The owners: accounts whose EVM or Solana wallet is in ADMIN_WALLETS (kept lower-case there; second re-review RR2-B6).
  const { rows } = await db.query('SELECT id, COALESCE(wallet, solana_wallet) AS wallet FROM accounts WHERE lower(wallet) = ANY($1::text[]) OR lower(solana_wallet) = ANY($1::text[])', [env.adminWallets]);
  const raised = [];
  const queue = [];
  for (const a of rows) {
    const { rows: ins } = await db.query(
      `INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, detail, dedupe_key)
       VALUES ($1, $2, $3, 'high', $4, $5, $6) ON CONFLICT (account_id, dedupe_key) DO NOTHING RETURNING id`,
      [a.id, a.wallet, monitorKind, title, JSON.stringify({ reasons: [{ text, source }] }), `${kind}:${day}`],
    );
    if (ins.length) { raised.push(ins[0].id); queue.push(ins[0].id); continue; }
    // Already raised today: queued again (each delivery is made once), in case queueing it failed the first time.
    const { rows: had } = await db.query('SELECT id FROM monitor_alerts WHERE account_id = $1 AND dedupe_key = $2', [a.id, `${kind}:${day}`]);
    if (had.length) queue.push(had[0].id);
  }
  if (queue.length) await require('./dispatch').enqueue(queue);
  return raised.length;
}

module.exports = { alertOwners };
