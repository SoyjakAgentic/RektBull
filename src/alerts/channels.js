/**
 * Linking and managing where alerts go.
 *
 *   Telegram: the user opens t.me/<bot>?start=<code>; Telegram tells our
 *   webhook that chat <id> started the bot with <code>; the code (one use,
 *   15 minutes) names the account, so the chat is linked. Nobody can link a
 *   chat to someone else's account without that account's code.
 *
 *   Email: a confirmation link (one use, 24 hours) is sent to the address;
 *   clicking it verifies the channel. Every alert email carries a one-click
 *   unsubscribe link signed with JWT_SECRET.
 *
 *   Push: the browser's own subscription, sent from the signed-in page.
 */
const crypto = require('crypto');
const db = require('../config/db');
const env = require('../config/env');
const { telegram, email, push } = require('./transports');
const { escapeHtml } = require('./format');

class ChannelRefused extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const MAX_EMAIL_CONFIRMATIONS_PER_DAY = 3;
const code = () => crypto.randomBytes(16).toString('base64url');

async function newCode(accountId, kind, target, minutes, signer = null) {
  const c = code();
  await db.query('INSERT INTO alert_link_codes (code, account_id, kind, target, expires_at, signer) VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5), $6)', [c, accountId, kind, target, minutes, signer]);
  return c;
}

/** Uses a code once; returns its row or null when unknown, used or expired. */
async function useCode(c, kind, q = db) {
  const { rows } = await q.query(
    `UPDATE alert_link_codes SET used_at = now() WHERE code = $1 AND kind = $2 AND used_at IS NULL AND expires_at > now() RETURNING account_id, target, signer`,
    [String(c || ''), kind],
  );
  return rows[0] || null;
}

/** `linkedBy`: for Telegram, the wallet whose session asked for the code; unlinking that wallet turns the chat off. */
async function upsertVerified(accountId, kind, target, label, linkedBy = null, q = db) {
  // `newly`: not linked and active before this (the snapshot `prev` reads is from before the statement).
  const { rows } = await q.query(
    `WITH prev AS (SELECT 1 FROM alert_channels WHERE account_id = $1 AND kind = $2 AND target = $3 AND verified_at IS NOT NULL AND disabled_at IS NULL),
     -- a Telegram chat linked anew (removed or stopped before) trades only once "Trade from Telegram" is switched on again
     relinked AS (UPDATE telegram_trading SET chats = array_remove(chats, $3), updated_at = now()
       WHERE account_id = $1 AND $2 = 'telegram' AND $3 = ANY(chats) AND NOT EXISTS (SELECT 1 FROM prev))
     INSERT INTO alert_channels (account_id, kind, target, label, verified_at, linked_by) VALUES ($1, $2, $3, $4, now(), $5)
     ON CONFLICT (account_id, kind, target) DO UPDATE SET
       -- linked again while active: it keeps the time it was first verified (an unsent alert from before still goes to it);
       -- re-enabled after it was switched off: verified now, so alerts from while it was off aren't sent to it
       verified_at = CASE WHEN alert_channels.disabled_at IS NULL AND alert_channels.verified_at IS NOT NULL THEN alert_channels.verified_at ELSE now() END,
       disabled_at = NULL, disabled_reason = NULL, label = COALESCE(EXCLUDED.label, alert_channels.label),
       -- the latest link's wallet: only the chat itself can send its /start, so whoever linked it last holds the chat
       linked_by = EXCLUDED.linked_by
     RETURNING *, NOT EXISTS (SELECT 1 FROM prev) AS newly`,
    [accountId, kind, target, label, linkedBy],
  );
  const { newly, ...row } = rows[0];
  // A new place getting the alerts is told on every channel (web audit 2, WA-1); a Telegram chat is told where it's
  // linked (telegramUpdate, sign-in audit SI-3).
  if (newly && kind !== 'telegram') {
    const what = kind === 'email' ? `Email (${target})` : `Browser notifications (${row.label || 'a browser'})`;
    await accountNotice(accountId, `An alert channel was added to your RektBull account`,
      `${what} now gets your RektBull alerts. If this wasn't you, remove it on the Alerts page, sign in again, and check your linked wallets.`);
  }
  return row;
}

const present = c => ({
  id: c.id, kind: c.kind, label: c.label || (c.kind === 'push' ? 'This browser' : null), min_severity: c.min_severity,
  verified: !!c.verified_at, active: !!c.verified_at && !c.disabled_at, disabled_reason: c.disabled_reason, created_at: c.created_at,
});

async function list(accountId) {
  const { rows } = await db.query('SELECT * FROM alert_channels WHERE account_id = $1 ORDER BY created_at', [accountId]);
  return {
    channels: rows.map(present),
    available: { telegram: telegram.enabled(), email: email.enabled(), push: push.enabled() },
    push_public_key: env.vapidPublicKey || null,
  };
}

/* ── Telegram ── */
/**
 * `signer`: the wallet the session signed in with (a full session's `sw`; the route needs one). The chat it links is
 * recorded as linked by that wallet, so unlinking the wallet (a leaked key, say) turns the chat off with the sessions it
 * signed in (auth/walletChange.js telegramEnds).
 */
async function startTelegram(accountId, signer) {
  if (!telegram.enabled()) throw new ChannelRefused('Telegram alerts are not set up on this server yet.', 503);
  if (!signer) throw new ChannelRefused('Sign in with your wallet to link Telegram.', 403);
  const c = await newCode(accountId, 'telegram', null, 15, String(signer));
  return { link: `https://t.me/${env.telegramBotUsername}?start=${c}`, expires_in_minutes: 15 };
}

const secretOk = got => {
  const a = Buffer.from(String(got || '')), b = Buffer.from(env.telegramWebhookSecret);
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** Telegram's webhook: "/start <code>" links the chat; "/stop" unlinks it. Always answers 200 for well-formed calls. */
async function telegramUpdate(headers, update) {
  if (!secretOk(headers['x-telegram-bot-api-secret-token'])) throw new ChannelRefused('forbidden', 403);
  // Channels and Post/Skip taps go to Channel Poster (src/services/channelPoster.js). Always 200, or Telegram retries.
  const forPoster = update?.callback_query?.data?.startsWith('cp:') ? 'callback' : update?.my_chat_member?.chat?.type === 'channel' ? 'membership' : null;
  if (forPoster) {
    if (!env.databaseUrl) return { ok: true };
    try { return (await require('../services/channelPoster')[forPoster](update.callback_query || update.my_chat_member)) || { ok: true }; } catch (err) {
      require('../config/logger').error('channel poster failed', { error: err.message });
      return { ok: true };
    }
  }
  // Confirm and Cancel taps on a perps order from Telegram (src/telegram/perps.js).
  if (update?.callback_query?.data?.startsWith('tp:')) {
    if (!env.databaseUrl) return { ok: true };
    try { await require('../telegram/perps').callback(update.callback_query); } catch (err) { require('../config/logger').error('telegram perps failed', { error: err.message }); }
    return { ok: true, perps: true };
  }
  if (update?.channel_post || update?.callback_query) return { ok: true };
  // The bot does nothing in groups, or with membership changes. Always 200, or Telegram retries.
  if (update?.my_chat_member || update?.chat_member) return { ok: true };
  const msg = update?.message;
  const chatId = msg?.chat?.id;
  const text = String(msg?.text || '').trim();
  if (!chatId || msg.chat.type !== 'private') return { ok: true };
  const reply = t => telegram.send(String(chatId), { text: t }).catch(() => {});
  const start = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{10,64})$/.exec(text);
  if (start) {
    const who = msg.from?.username ? `@${msg.from.username}` : msg.from?.first_name || 'Telegram';
    // The code's use, the check that the wallet that asked for it is still linked, and the chat's link are one
    // transaction under the account's lock the unlink takes (#276 review): a code asked for from a wallet unlinked
    // since links nothing, and an unlink that comes after finds the chat and names it.
    const { row, linked } = await db.tx(async q => {
      const r = await useCode(start[1], 'telegram', q);
      if (!r) return {};
      if (!(await require('../auth/walletChange').signerLinked(q, r.account_id, r.signer))) return { row: r };
      return { row: r, linked: await upsertVerified(r.account_id, 'telegram', String(chatId), who, r.signer, q) };
    });
    if (!row) { await reply('This link has expired or was already used. Open RektBull and press "Connect Telegram" again.'); return { ok: true }; }
    if (!linked) { await reply('This link was made from a wallet that has since been unlinked from the RektBull account, so it links nothing. Open RektBull and press "Connect Telegram" again.'); return { ok: true, linked: false }; }
    await reply('Linked. RektBull will send your alerts here (your agents, and RektBull about your account). Send /stop to turn them off.');
    // The owner is told on every channel (sign-in audit SI-3): a linked chat gets the account's alerts and its Mini App.
    await accountNotice(row.account_id, 'A Telegram chat was linked to your RektBull account',
      `${who} (chat ${linked.target}) now gets your RektBull alerts and can open RektBull inside Telegram. It trades only once you switch on "Trade from Telegram" again on the Perps page. If this wasn't you, remove it on the Alerts page, sign in again, and check your linked wallets.`);
    return { ok: true, linked: true };
  }
  if (/^\/poster/i.test(text) && env.databaseUrl) {
    try { await require('../services/channelPoster').command(msg); } catch (err) { require('../config/logger').error('channel poster failed', { error: err.message }); }
    return { ok: true, poster: true };
  }
  // The Mini App (src/telegram/webapp.js): a button that opens RektBull inside Telegram.
  if (/^\/app(?:@\w+)?$/i.test(text)) {
    await require('../providers/telegramBot').webApp(String(chatId), 'RektBull inside Telegram: your Hyperliquid positions and automatic trading, and your latest alerts. Your wallet still signs every buy.', 'Open RektBull', `${env.publicUrl}/tg`).catch(() => {});
    return { ok: true, app: true };
  }
  // Hyperliquid perps from Telegram: /perps, /long, /short, /close, /stopauto (src/telegram/perps.js).
  if (env.databaseUrl && require('../telegram/perps').COMMAND.test(text)) {
    await require('../telegram/perps').command(msg);
    return { ok: true, perps: true };
  }
  if (/^\/(start|help)(?:@\w+)?$/.test(text)) {
    await reply('This is RektBull\'s bot. It does three things:\n\n1. Your alerts: link it from the AI agents or Safety page on rektbull.com. /app opens RektBull inside Telegram.\n2. Hyperliquid perps: with automatic trading on and "Trade from Telegram" switched on on the Perps page, /perps, /long BTC 100 3x sl 5 tp 10, /short, /close BTC and /stopauto.\n3. Channel Poster: add it to your channel as an admin to get post drafts here, posted only when you approve them. /poster\n\nRektBull never asks for a seed phrase or private key, and never DMs first.');
    return { ok: true };
  }
  if (/^\/stop(?:@\w+)?$/.test(text)) {
    await db.query(`UPDATE alert_channels SET disabled_at = now(), disabled_reason = 'Turned off in Telegram (/stop)' WHERE kind = 'telegram' AND target = $1 AND disabled_at IS NULL`, [String(chatId)]);
    await reply('Alerts turned off. You can link this chat again from RektBull.');
    return { ok: true, stopped: true };
  }
  await reply('This bot only sends RektBull alerts. Link it from the AI agents or Safety page on rektbull.com.');
  return { ok: true };
}

/* ── Email ── */
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[A-Za-z]{2,24}$/;

async function startEmail(accountId, address) {
  if (!email.enabled()) throw new ChannelRefused('Email alerts are not set up on this server yet.', 503);
  const to = String(address || '').trim().toLowerCase();
  if (!EMAIL_RE.test(to)) throw new ChannelRefused('That doesn\'t look like an email address.');
  // Confirmation codes last a day, so the ones not yet expired are the ones sent in the last 24 hours.
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM alert_link_codes WHERE account_id = $1 AND kind = 'email' AND expires_at > now()`, [accountId]);
  if (rows[0].n >= MAX_EMAIL_CONFIRMATIONS_PER_DAY) throw new ChannelRefused('Too many confirmation emails today; try again tomorrow.', 429);
  const c = await newCode(accountId, 'email', to, 24 * 60);
  const url = `${env.publicUrl}/v1/alerts/confirm-email?code=${c}`;
  await email.send({
    to, subject: 'Confirm your RektBull alerts',
    text: `Confirm that RektBull may send your alerts (your agents, and RektBull about your account) to this address:\n${url}\n\nIf you didn't ask for this, ignore this email.`,
    html: `<p>Confirm that RektBull may send your alerts (your agents, and RektBull about your account) to this address:</p><p><a href="${escapeHtml(url)}">Confirm my email</a></p><p style="color:#5d6673;font-size:12px">If you didn't ask for this, ignore this email.</p>`,
  });
  return { sent: true, to };
}

async function confirmEmail(c) {
  const row = await useCode(c, 'email');
  if (!row) return null;
  return present(await upsertVerified(row.account_id, 'email', row.target, row.target));
}

const unsubscribeToken = channelId => crypto.createHmac('sha256', env.jwtSecret || 'unset').update(`unsubscribe:${channelId}`).digest('base64url');
const unsubscribeUrl = channelId => `${env.publicUrl}/v1/alerts/unsubscribe?c=${channelId}&t=${unsubscribeToken(channelId)}`;

async function unsubscribe(channelId, token) {
  const expected = Buffer.from(unsubscribeToken(Number(channelId)));
  const got = Buffer.from(String(token || ''));
  if (!env.jwtSecret || got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return false;
  await db.query(`UPDATE alert_channels SET disabled_at = now(), disabled_reason = 'Unsubscribed from an email' WHERE id = $1 AND disabled_at IS NULL`, [Number(channelId)]);
  return true;
}

/* ── Push ── */
/**
 * The browsers' own push services, the only hosts a push subscription may name (web audit 2, WA-2): Chrome and the
 * browsers built on it (FCM), Firefox (Mozilla's), Safari (Apple's) and Edge (WNS).
 */
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
const PUSH_SUFFIXES = ['.notify.windows.com'];
function pushService(endpoint) {
  let u;
  try { u = new URL(String(endpoint || '')); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  return PUSH_HOSTS.includes(u.hostname) || PUSH_SUFFIXES.some(x => u.hostname.endsWith(x));
}

async function addPush(accountId, subscription, label) {
  if (!push.enabled()) throw new ChannelRefused('Browser notifications are not set up on this server yet.', 503);
  const s = subscription || {};
  if (!pushService(s.endpoint) || !s.keys?.p256dh || !s.keys?.auth) throw new ChannelRefused('That isn\'t a browser push subscription (from Chrome, Firefox, Safari or Edge).');
  const target = JSON.stringify({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } });
  return present(await upsertVerified(accountId, 'push', target, label ? String(label).slice(0, 60) : 'Browser'));
}

/* ── Settings ── */
async function update(accountId, id, { min_severity: sev }) {
  if (!SEVERITIES.includes(sev)) throw new ChannelRefused(`min_severity must be one of: ${SEVERITIES.join(', ')}`);
  const { rows } = await db.query('UPDATE alert_channels SET min_severity = $3 WHERE id = $1 AND account_id = $2 RETURNING *', [id, accountId, sev]);
  if (!rows.length) throw new ChannelRefused('not found', 404);
  return present(rows[0]);
}

async function remove(accountId, id) {
  const { rows: [gone] } = await db.query('DELETE FROM alert_channels WHERE id = $1 AND account_id = $2 RETURNING *', [id, accountId]);
  if (!gone) throw new ChannelRefused('not found', 404);
  // The removed channel is told too, so a session that removes the owner's channels before linking a wallet can't do it
  // unseen (sign-in audit SI-4).
  const what = gone.kind === 'email' ? `Email (${gone.target})` : gone.kind === 'telegram' ? `Telegram (${gone.label || 'a chat'})` : `Browser notifications (${gone.label || 'a browser'})`;
  await accountNotice(accountId, 'An alert channel was removed from your RektBull account',
    `${what} no longer gets your RektBull alerts. If this wasn't you, sign in, check your linked wallets and channels, and contact support.`,
    { removed: gone.verified_at && !gone.disabled_at ? gone : null });
  return { ok: true };
}

/**
 * A change to how the account is reached, told on every channel it has (and on a channel just removed), at critical so
 * no channel's minimum severity holds it back (sign-in audit SI-3, SI-4). Best effort: the change itself is already
 * saved, and a failed notice is logged.
 */
async function accountNotice(accountId, title, text, { removed = null } = {}) {
  try {
    const { rows: [a] } = await db.query('SELECT wallet, solana_wallet FROM accounts WHERE id = $1', [accountId]);
    if (!a) return;
    const { rows: [alert] } = await db.query(
      `INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, detail, dedupe_key)
       VALUES ($1, $2, 'account_channels', 'critical', $3, $4, $5) ON CONFLICT (account_id, dedupe_key) DO NOTHING RETURNING *`,
      [accountId, a.wallet || a.solana_wallet || '', title, JSON.stringify({ reasons: [{ text, source: 'RektBull account' }] }), `account_channels:${crypto.randomUUID()}`]);
    if (!alert) return;
    await require('./dispatch').enqueue([alert.id]);
    if (removed) await require('./dispatch').sendOne(removed, alert);
  } catch (err) {
    require('../config/logger').warn('an account notice failed', { account: accountId, error: err.message });
  }
}

module.exports = {
  list, upsertVerified, pushService, startTelegram, telegramUpdate, startEmail, confirmEmail, unsubscribe, unsubscribeUrl, unsubscribeToken,
  addPush, update, remove, ChannelRefused, SEVERITIES,
};
