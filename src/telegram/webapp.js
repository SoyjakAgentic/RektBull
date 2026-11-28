/**
 * The Telegram Mini App (docs/TELEGRAM_APP.md): RektBull inside Telegram, opened from the bot's /app button.
 *
 * Who it is: Telegram hands the Mini App its launch data (initData), signed with a key derived from the bot's
 * token (core.telegram.org/bots/webapps, "Validating data received via the Mini App"). RektBull checks that
 * signature and its age, then finds the RektBull account the Telegram user linked for alerts (the private chat's
 * id is the user's id). A Telegram token (scope 'telegram', 12 hours) is issued for the Mini App's own routes
 * (/v1/tg/*) and nothing else: it can't change settings, link wallets, sign in to the site or delete data.
 *
 * What it can do: what Telegram commands can (telegram/perps.js), with buttons: see automatic trading and the
 * Hyperliquid positions, open (with "Trade from Telegram" on, confirmed, within the automatic-trading limits) and
 * close; and see the latest alerts, with their links. A copy of a followed wallet's buy opens in the user's
 * wallet app ("Open in your wallet", docs/MOBILE.md): every buy is still signed by the user's own wallet.
 *
 * Regions: the Mini App's requests come from the user's own device, so the region lists apply as on the site:
 * the Telegram list (no blocks by default) to the session, both Hyperliquid lists to every open. A visit also
 * records where the user is, for automatic orders (compliance/regions.js placeBlocked).
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const env = require('../config/env');

const MAX_AGE_S = 3600; // launch data older than an hour isn't accepted: open the Mini App again
const TOKEN_HOURS = 12;
const SCOPE = 'telegram';

class WebAppRefused extends Error {
  constructor(message, status = 401) { super(message); this.status = status; }
}
const no = (m, status) => { throw new WebAppRefused(m, status); };

/**
 * Checks Telegram's launch data: { user, authDate } when it's Telegram's and fresh, or a refusal. The
 * data-check-string is every field but hash, sorted by key, as key=value lines; the secret is HMAC-SHA-256 of
 * the bot's token keyed with "WebAppData"; the hash is HMAC-SHA-256 of the data-check-string keyed with it.
 */
function verifyInitData(initData, { botToken = env.telegramBotToken, now = Date.now(), maxAgeS = MAX_AGE_S } = {}) {
  if (!botToken) no('Telegram isn\'t set up on this server (TELEGRAM_BOT_TOKEN).', 503);
  const params = new URLSearchParams(String(initData || ''));
  const hash = params.get('hash') || '';
  if (!/^[0-9a-f]{64}$/.test(hash)) no('Open RektBull from Telegram: this page needs the launch data Telegram gives it.');
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const want = crypto.createHmac('sha256', secret).update(check).digest();
  if (!crypto.timingSafeEqual(want, Buffer.from(hash, 'hex'))) no('Telegram\'s launch data didn\'t check out. Open RektBull from Telegram again.');
  const authDate = Number(params.get('auth_date'));
  if (!(authDate > 0) || now / 1000 - authDate > maxAgeS) no('This Mini App session is too old. Close it and open RektBull from Telegram again.');
  let user;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { user = null; }
  if (!user || !Number.isSafeInteger(user.id)) no('Telegram\'s launch data has no user.');
  return { user, authDate };
}

/** The RektBull accounts whose alerts go to this Telegram user's private chat (its id is the user's id). */
async function accountsFor(telegramUserId) {
  const { rows } = await db.query(
    `SELECT a.id, a.wallet, a.solana_wallet FROM alert_channels c JOIN accounts a ON a.id = c.account_id
     WHERE c.kind = 'telegram' AND c.target = $1 AND c.verified_at IS NOT NULL AND c.disabled_at IS NULL ORDER BY a.id`, [String(telegramUserId)]);
  return rows;
}

/** Opening the Mini App: who it is, and a Telegram token for its own routes when the chat is linked to one account. */
async function session(initData) {
  const { user } = verifyInitData(initData);
  const accounts = await accountsFor(user.id);
  const name = user.username ? `@${user.username}` : user.first_name || 'Telegram';
  if (!accounts.length) {
    return { linked: false, telegram: name, how: 'Link this Telegram to your RektBull account first: on rektbull.com, open the AI agents page and press Connect Telegram. Then open the app again.' };
  }
  if (accounts.length > 1) {
    return { linked: false, telegram: name, how: 'This Telegram is linked to more than one RektBull account. Keep it linked to one (AI agents page on rektbull.com), then open the app again.' };
  }
  const a = accounts[0];
  const token = jwt.sign({ sub: String(a.id), wallet: a.wallet || null, ...(a.solana_wallet ? { sol: a.solana_wallet } : {}), scope: SCOPE, tg: user.id }, env.jwtSecret, { expiresIn: `${TOKEN_HOURS}h` });
  return { linked: true, telegram: name, token, expires_in_hours: TOKEN_HOURS, account: { wallet: a.wallet || null, solana_wallet: a.solana_wallet || null } };
}

/** A Telegram token is good only on the Mini App's own routes. */
const allowed = (_method, path) => path.startsWith('/v1/tg/') && path !== '/v1/tg/session';

/** Each call: the chat must still be linked to this account (unlinking or /stop ends the Mini App at once). */
async function stillLinked(account) {
  const { rows } = await db.query(
    `SELECT 1 FROM alert_channels WHERE account_id = $1 AND kind = 'telegram' AND target = $2 AND verified_at IS NOT NULL AND disabled_at IS NULL`,
    [account.id, String(account.tg)]);
  return rows.length > 0;
}

module.exports = { SCOPE, MAX_AGE_S, TOKEN_HOURS, WebAppRefused, verifyInitData, accountsFor, session, allowed, stillLinked };
