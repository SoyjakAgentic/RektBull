/**
 * The alerts inbox: what an account's agents and RektBull itself raised (monitor_alerts), newest first, read on the
 * Safety page and sent to the account's channels (alerts/dispatch.js).
 */
const db = require('../config/db');

async function alerts(accountId, { unreadOnly = false } = {}) {
  const { rows } = await db.query(
    `SELECT id, wallet, kind, severity, title, detail, created_at, read_at FROM monitor_alerts
     WHERE account_id = $1 ${unreadOnly ? 'AND read_at IS NULL' : ''} ORDER BY created_at DESC, id DESC LIMIT 100`, [accountId]);
  // An agent's alert links what it offers (its coin, a sale or buy to review).
  const { links } = require('./format');
  return rows.map(r => { const l = links(r); return l ? { ...r, links: l } : r; });
}

async function unread(accountId) {
  const { rows } = await db.query('SELECT count(*)::int AS n FROM monitor_alerts WHERE account_id = $1 AND read_at IS NULL', [accountId]);
  return rows[0].n;
}

async function markRead(accountId, ids) {
  if (Array.isArray(ids) && ids.length) {
    const own = ids.map(Number).filter(Number.isSafeInteger);
    await db.query('UPDATE monitor_alerts SET read_at = now() WHERE account_id = $1 AND id = ANY($2::bigint[]) AND read_at IS NULL', [accountId, own]);
  } else {
    await db.query('UPDATE monitor_alerts SET read_at = now() WHERE account_id = $1 AND read_at IS NULL', [accountId]);
  }
  return { ok: true };
}

module.exports = { alerts, unread, markRead };
