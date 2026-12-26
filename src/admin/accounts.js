/**
 * Account lookup for the admin panel, and the one thing an admin may do for an
 * account here: block or unblock a wallet, with a reason, logged. None of it
 * moves money.
 */
const db = require('../config/db');
const settings = require('./settings');

const refused = (m, status = 400) => Object.assign(new Error(m), { status });
const blockKey = wallet => `blocked:${wallet}`;
const { isSolanaAddress } = require('../lib/base58');

/** Is this wallet blocked? From the minute-old copy (sign-in reads the database). */
const isBlocked = wallet => !!(wallet && settings.get(blockKey(String(wallet).toLowerCase())));

async function find(query) {
  const raw = String(query || '').trim();
  const q = raw.toLowerCase();
  const sol = isSolanaAddress(raw);
  if (!/^0x[0-9a-f]{40}$/.test(q) && !/^\d+$/.test(q) && !sol) throw refused('Search by wallet address (0x… or a Solana address) or account number.');
  const cols = 'id, wallet, solana_wallet, created_at';
  const { rows } = await db.query(
    /^\d+$/.test(q) ? `SELECT ${cols} FROM accounts WHERE id = $1` : sol ? `SELECT ${cols} FROM accounts WHERE solana_wallet = $1` : `SELECT ${cols} FROM accounts WHERE wallet = $1`,
    [sol ? raw : q],
  );
  if (!rows.length) throw refused('No account for that wallet: it has never signed in.', 404);
  return rows[0];
}

/** Everything the panel shows about one account. */
async function lookup(query) {
  const a = await find(query);
  const [agents, channels, block] = await Promise.all([
    db.query('SELECT agent, enabled FROM agent_settings WHERE account_id = $1', [a.id]),
    db.query('SELECT kind, label, verified_at IS NOT NULL AS verified, disabled_at IS NOT NULL AS disabled FROM alert_channels WHERE account_id = $1', [a.id]),
    Promise.all([a.wallet, a.solana_wallet].filter(Boolean).map(w => settings.read(blockKey(w.toLowerCase())))).then(bs => bs.find(Boolean) || null),
  ]);
  return {
    account: { ...a, blocked: block ? { since: block.at, reason: block.reason } : null },
    agents: agents.rows, alert_channels: channels.rows,
  };
}

/** A blocked wallet can't sign in, and its existing sessions stop working within a minute. */
async function setBlocked(query, blocked, { wallet, reason }) {
  if (typeof blocked !== 'boolean') throw refused('blocked must be true or false.');
  // A wallet given directly is blocked even if it never signed in; an account number blocks the account's wallets.
  const raw = String(query || '').trim();
  const direct = /^0x[0-9a-f]{40}$/i.test(raw) || isSolanaAddress(raw);
  const targets = direct ? [raw.toLowerCase()] : await find(query).then(a => [a.wallet, a.solana_wallet].filter(Boolean).map(w => w.toLowerCase()));
  const target = targets[0];
  if (targets.some(t => require('../config/env').adminWallets.includes(t))) throw refused('An admin wallet can\'t be blocked here; remove it from ADMIN_WALLETS first.');
  for (const t of targets) await settings.set(blockKey(t), blocked ? { at: new Date().toISOString(), reason } : null, { wallet, action: blocked ? 'block' : 'unblock', reason });
  return { wallet: target, wallets: targets, blocked };
}

module.exports = { lookup, setBlocked, isBlocked };
