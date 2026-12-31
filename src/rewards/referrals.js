/**
 * Referrals (docs/REFERRALS.md). Owner's terms, 1 December 2026: one level; for REFERRAL_MONTHS (12) after each
 * sign-up, every fee RektBull earns from a referred user pays
 *   - the referrer: REFERRAL_REFERRER_CASH_BPS (30%) of it in cash, plus REFERRAL_REFERRER_POINTS_BPS (10%) in Points;
 *   - the referred user: REFERRAL_REFEREE_CASH_BPS (10%) in cash, plus REFERRAL_REFEREE_POINTS_BPS (20%) in Points,
 *     instead of the usual Points rebate.
 * The fee is the one RektBull earns (the Points rebate's own fee: rewards/points.js), so a payout is never more than
 * what came in. A partner rate set in the admin panel (at most REFERRAL_PARTNER_MAX_BPS) replaces the referrer's 30%.
 *
 * A code is attached once: within REFERRAL_ATTACH_DAYS of the account's creation, before its first fee, never to the
 * code's own account, and never changed. Cash is owed in dollars, withdrawable after REFERRAL_CASH_HOLD_HOURS, and paid
 * by rewards/payouts.js only for a withdrawal the receiving wallet signed itself. A frozen account (admin panel)
 * earns nothing new from referrals and can't withdraw until it's unfrozen.
 */
const crypto = require('crypto');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const payouts = require('./payouts');

const CODE_RE = /^[a-z0-9][a-z0-9_-]{2,23}$/;
const RESERVED = new Set(['admin', 'rektbull', 'rekt', 'support', 'official', 'team', 'help', 'api', 'www', 'root', 'null', 'undefined']);
const MESSAGE_TTL_MS = 10 * 60 * 1000;
const usd = n => Math.round(Number(n) * 1e6) / 1e6;
const money = n => `$${Number(n).toFixed(2)}`;
const refused = (msg, status = 400, code = 'referral_refused') => Object.assign(new Error(msg), { status, code });

/* ── Limits ───────────────────────────────────────────────────────────── */

const LIMIT_KEYS = ['user_daily_usd', 'payout_daily_usd', 'review_usd', 'flag_daily_usd'];
/**
 * The withdrawal limits: the admin panel's (`referrals` setting) over the environment's defaults. `saved` is that setting
 * as read straight from the database, where a stale copy mustn't count (the payout job's all-accounts limit: PO-1).
 */
function limits(saved) {
  const s = (saved === undefined ? require('../admin/settings').get('referrals') : saved) || {};
  const pick = (k, d) => (Number(s[k]) > 0 ? Number(s[k]) : d);
  return {
    user_daily_usd: pick('user_daily_usd', env.referralUserDailyUsd),
    payout_daily_usd: pick('payout_daily_usd', env.referralPayoutDailyUsd),
    review_usd: pick('review_usd', env.referralReviewUsd),
    flag_daily_usd: pick('flag_daily_usd', env.referralFlagDailyUsd),
  };
}

/** Checks a change to the limits: each a dollar amount over 0 (at most $10,000,000). */
function checkLimits(input = {}) {
  const out = {};
  for (const k of LIMIT_KEYS) {
    if (input[k] === undefined || input[k] === null || input[k] === '') continue;
    const v = Number(input[k]);
    if (!(v > 0 && v <= 10_000_000)) throw refused(`${k} must be a dollar amount over 0.`);
    out[k] = Math.round(v * 100) / 100;
  }
  return out;
}

/**
 * An account's daily withdrawal limit, in dollars, or null for none: the owner's own setting for it (a limit, or none),
 * else none for a partner (a partner rate is set), else the default. A partner is also exempt from the size and
 * earnings-spike reviews; every other check still applies.
 */
function accountLimit(code, l = limits()) {
  // A partner: a partner rate above 0% (a 0% rate stops an account's referrer cash; it lifts no limit: re-review RR-B9).
  const partner = Number(code?.partner_bps) > 0;
  if (code?.no_daily_limit) return { daily: null, partner };
  if (code?.daily_limit_usd !== null && code?.daily_limit_usd !== undefined) return { daily: Number(code.daily_limit_usd), partner };
  return { daily: partner ? null : l.user_daily_usd, partner };
}

/* ── Codes ────────────────────────────────────────────────────────────── */

const randomCode = () => Array.from(crypto.randomBytes(8), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');

/** The account's code, made on first use. */
async function codeFor(accountId) {
  const { rows } = await db.query('SELECT * FROM referral_codes WHERE account_id = $1', [accountId]);
  if (rows.length) return rows[0];
  for (let i = 0; i < 5; i++) {
    const { rows: made } = await db.query(
      `INSERT INTO referral_codes (account_id, code) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING *`, [accountId, randomCode()],
    );
    if (made.length) return made[0];
    const { rows: again } = await db.query('SELECT * FROM referral_codes WHERE account_id = $1', [accountId]);
    if (again.length) return again[0];
  }
  throw new Error('couldn\'t make a referral code');
}

/** Replaces the account's code with one it chooses: once only. */
async function setCode(accountId, input) {
  const code = String(input || '').trim().toLowerCase();
  if (!CODE_RE.test(code)) throw refused('A code is 3 to 24 letters, digits, - or _, starting with a letter or digit.');
  if (RESERVED.has(code) || code.includes('rektbull')) throw refused('That code is reserved.');
  const cur = await codeFor(accountId);
  if (cur.custom) throw refused('You\'ve already chosen your code; it can\'t be changed again (links already shared use it).', 409);
  try {
    const { rows } = await db.query('UPDATE referral_codes SET code = $2, custom = true WHERE account_id = $1 AND NOT custom RETURNING *', [accountId, code]);
    if (!rows.length) throw refused('You\'ve already chosen your code.', 409);
    return rows[0];
  } catch (err) {
    if (err.code === '23505') throw refused('That code is taken.', 409);
    throw err;
  }
}

/**
 * Attaches a referral code to a new account. Refused once the account is over REFERRAL_ATTACH_DAYS old or has earned
 * a fee, for its own code, and when it already has one. Returns { attached, referrer_code, ends_at }.
 */
async function attach(account, input) {
  const code = String(input || '').trim().toLowerCase();
  if (!CODE_RE.test(code)) throw refused('That isn\'t a referral code.');
  return db.tx(async c => {
    const { rows: [me] } = await c.query('SELECT id, created_at FROM accounts WHERE id = $1 FOR UPDATE', [account.id]);
    if (!me) throw refused('No such account.', 404);
    const { rows: had } = await c.query('SELECT r.*, rc.code AS referrer_code FROM referrals r JOIN referral_codes rc ON rc.account_id = r.referrer_id WHERE r.referee_id = $1', [account.id]);
    if (had.length) {
      if (had[0].referrer_code === code) return { attached: true, referrer_code: code, ends_at: had[0].ends_at, already: true };
      throw refused('This account already signed up with another referral code.', 409);
    }
    const { rows: [owner] } = await c.query('SELECT account_id FROM referral_codes WHERE code = $1', [code]);
    if (!owner) throw refused('No referral code like that.', 404);
    if (String(owner.account_id) === String(account.id)) throw refused('That\'s your own code.', 409);
    if (Date.now() - new Date(me.created_at).getTime() > env.referralAttachDays * 86400e3) throw refused(`A referral code can only be added in the first ${env.referralAttachDays} days after signing up.`, 409);
    // Any fee credited to it, including one that earned no Points (final review: under 0.0001, or past the cap).
    const { rows: [fees] } = await c.query(
      `SELECT ((SELECT COUNT(*) FROM fee_credits WHERE account_id = $1) + (SELECT COUNT(*) FROM reward_points WHERE account_id = $1 AND kind = 'rebate'))::int AS n`,
      [account.id],
    );
    if (fees.n > 0) throw refused('A referral code can only be added before your first trade.', 409);
    const { rows: [r] } = await c.query(
      `INSERT INTO referrals (referee_id, referrer_id, code, ends_at) VALUES ($1, $2, $3, now() + make_interval(months => $4)) RETURNING *`,
      [account.id, owner.account_id, code, env.referralMonths],
    );
    return { attached: true, referrer_code: code, ends_at: r.ends_at };
  });
}

/* ── Earning (called by rewards/points.js inside its transaction, once per fee) ── */

/**
 * For a fee earned from `accountId`: when it's a referred user within their months, records the cash for both sides
 * and returns the Points split ({ pointsBps, referrer, referrerPointsBps }); otherwise null (the usual rebate).
 * Idempotent per fee: a fee recorded twice pays once.
 */
/**
 * The shares of one fee, each within what the earlier ones left of it (final review, FR-A7): whatever the settings, the
 * cash and Points together never come to more than the fee. The referrer's cash comes last.
 */
function shares(referrerCashBps = env.referralReferrerCashBps) {
  let room = 10000;
  const take = b => { const x = Math.max(0, Math.min(Number(b) || 0, room)); room -= x; return x; };
  return { refereeCash: take(env.referralRefereeCashBps), refereePoints: take(env.referralRefereePointsBps), referrerPoints: take(env.referralReferrerPointsBps), referrerCash: take(referrerCashBps) };
}

async function onFee(c, { accountId, source, ref, feeUsd }) {
  const fee = Number(feeUsd);
  if (!(fee > 0)) return null;
  const { rows: [r] } = await c.query(
    `SELECT r.referrer_id, r.ends_at, rc.partner_bps, rc.frozen_at AS referrer_frozen, me.frozen_at AS me_frozen
       FROM referrals r LEFT JOIN referral_codes rc ON rc.account_id = r.referrer_id LEFT JOIN referral_codes me ON me.account_id = r.referee_id
      WHERE r.referee_id = $1`,
    [accountId],
  );
  if (!r || new Date(r.ends_at) <= new Date() || r.me_frozen) return null;
  const availableAt = new Date(Date.now() + env.referralCashHoldHours * 3600e3);
  const pay = async (account, role, bps) => {
    const amount = usd(fee * bps / 10000);
    if (!(amount > 0)) return;
    await c.query(
      `INSERT INTO referral_cash (account_id, role, referee_id, source, ref, fee_usd, bps, amount_usd, available_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (role, source, ref) DO NOTHING`,
      [account, role, accountId, source, String(ref), fee, bps, amount, availableAt],
    );
  };
  const s = shares(r.partner_bps === null || r.partner_bps === undefined ? env.referralReferrerCashBps : Math.min(r.partner_bps, env.referralPartnerMaxBps));
  await pay(accountId, 'referee', s.refereeCash);
  const referrerOn = !r.referrer_frozen;
  if (referrerOn) await pay(r.referrer_id, 'referrer', s.referrerCash);
  return { pointsBps: s.refereePoints, referrer: referrerOn ? r.referrer_id : null, referrerPointsBps: s.referrerPoints };
}

/* ── Balances ─────────────────────────────────────────────────────────── */

/** { earned, on_hold, available, withdrawn, pending, withdrawable } in dollars. */
async function balance(accountId, c = db) {
  const { rows: [r] } = await c.query(
    `SELECT COALESCE(SUM(amount_usd), 0) AS earned,
            COALESCE(SUM(amount_usd) FILTER (WHERE available_at > now()), 0) AS on_hold,
            (SELECT COALESCE(SUM(amount_usd) FILTER (WHERE status = 'sent'), 0) FROM referral_withdrawals WHERE account_id = $1) AS withdrawn,
            (SELECT COALESCE(SUM(amount_usd) FILTER (WHERE status IN ('review', 'queued', 'sending')), 0) FROM referral_withdrawals WHERE account_id = $1) AS pending
       FROM referral_cash WHERE account_id = $1`,
    [accountId],
  );
  const earned = Number(r.earned); const onHold = Number(r.on_hold); const withdrawn = Number(r.withdrawn); const pending = Number(r.pending);
  const withdrawable = Math.max(0, usd(earned - onHold - withdrawn - pending));
  return { earned: usd(earned), on_hold: usd(onHold), withdrawn: usd(withdrawn), pending: usd(pending), withdrawable };
}

/* ── Withdrawing ──────────────────────────────────────────────────────── */

/** The account's own wallet for an asset, and how long it's been linked. */
async function destination(accountId, asset) {
  const a = payouts.ASSETS[asset];
  const { rows: [acct] } = await db.query('SELECT wallet, solana_wallet, wallet_linked_at, solana_linked_at, created_at FROM accounts WHERE id = $1', [accountId]);
  const sol = a.kind === 'solana';
  const to = sol ? acct?.solana_wallet : acct?.wallet;
  if (!to) throw refused(sol ? 'Link a Solana wallet to withdraw in SOL.' : 'Link an EVM wallet to withdraw in stablecoins.', 409);
  const since = new Date((sol ? acct.solana_linked_at : acct.wallet_linked_at) || acct.created_at);
  return { to: sol ? to : to.toLowerCase(), since };
}

/** Step 1: the message the receiving wallet signs. Nothing is reserved until it's signed. */
async function prepareWithdrawal(account, { asset, amount_usd: amountIn } = {}) {
  const a = Object.hasOwn(payouts.ASSETS, asset) ? payouts.ASSETS[asset] : null; // never a name from Object's prototype (PO-2)
  if (!a) throw refused(`asset must be one of: ${Object.keys(payouts.ASSETS).join(', ')}.`);
  if (!payouts.configured(asset)) throw refused(`Withdrawals in ${a.label} aren't open yet.`, 409, 'payouts_not_ready');
  const code = await codeFor(account.id);
  if (code.frozen_at) throw refused('Withdrawals from this account are paused while it\'s reviewed. Contact support.', 403, 'frozen');
  const { to, since } = await destination(account.id, asset);
  const hours = (Date.now() - since.getTime()) / 3600e3;
  if (hours < env.referralNewWalletHours) throw refused(`This wallet was linked ${Math.floor(hours)} hours ago: a newly linked wallet can receive withdrawals after ${env.referralNewWalletHours} hours.`, 409, 'wallet_too_new');
  const b = await balance(account.id);
  // In whole cents, rounded down: the message the wallet signs ("Send $10.00") is exactly what's paid (final review, FR-B6).
  const amount = Math.floor(usd(amountIn === undefined || amountIn === null || amountIn === '' ? b.withdrawable : Number(amountIn)) * 100 + 1e-6) / 100;
  const min = payouts.minFor(asset);
  if (!(amount > 0)) throw refused('Nothing to withdraw yet.');
  if (amount < min) throw refused(`The least you can withdraw in ${a.label} is ${money(min)}${b.withdrawable < min ? `; you have ${money(b.withdrawable)} ready` : ''}.`);
  if (amount > b.withdrawable + 1e-6) throw refused(`You have ${money(b.withdrawable)} ready to withdraw${b.on_hold > 0 ? ` (${money(b.on_hold)} more is on its ${env.referralCashHoldHours}-hour hold)` : ''}.`);
  const id = crypto.randomUUID();
  const now = new Date();
  const message = [
    'RektBull referral withdrawal',
    `Send ${money(amount)} in ${a.label} to this wallet.`,
    `Wallet: ${to}`,
    ...(a.kind === 'evm' ? [`Chain ID: ${a.chainId}`] : []),
    `Request: ${id}`,
    `Issued At: ${now.toISOString()}`,
    `Expiration Time: ${new Date(now.getTime() + MESSAGE_TTL_MS).toISOString()}`,
  ].join('\n');
  await db.query(`INSERT INTO referral_withdrawals (id, account_id, asset, to_address, amount_usd, message) VALUES ($1, $2, $3, $4, $5, $6)`, [id, account.id, asset, to, amount, message]);
  return { id, asset, label: a.label, to_address: to, amount_usd: amount, message, sign_with: a.kind };
}

/** Step 2: the receiving wallet's signature. Queues the withdrawal, or holds it for review, within the limits. */
async function confirmWithdrawal(account, id, signature) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw refused('No such withdrawal.', 404);
  const { rows: [w] } = await db.query('SELECT * FROM referral_withdrawals WHERE id = $1 AND account_id = $2', [id, account.id]);
  if (!w) throw refused('No such withdrawal.', 404);
  if (w.status !== 'unsigned') throw refused(`This withdrawal is ${w.status}.`, 409);
  if (Date.now() - new Date(w.created_at).getTime() > MESSAGE_TTL_MS) {
    await db.query(`UPDATE referral_withdrawals SET status = 'rejected', status_detail = 'not signed in time', finished_at = now() WHERE id = $1 AND status = 'unsigned'`, [id]);
    throw refused('This request is over 10 minutes old: start again.', 409, 'expired');
  }
  const a = payouts.ASSETS[w.asset];
  // Signed by the receiving wallet itself: a stolen session alone can't withdraw. A smart wallet's signature is checked
  // on the payout chain (the message names it), so it's a wallet that exists there.
  const siwe = require('../auth/siwe');
  const ok = a.kind === 'solana'
    ? require('../auth/siws').signedBy(w.message, signature, w.to_address)
    : siwe.signedBy(w.message, signature, w.to_address) || await siwe.signedByContract(w.message, signature, w.to_address);
  if (!ok) throw refused(`That signature isn't from the receiving wallet ${w.to_address}.`, 401, 'bad_signature');

  return db.tx(async c => {
    await c.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [account.id]); // one withdrawal at a time per account
    const { rows: [code] } = await c.query('SELECT frozen_at, partner_bps, daily_limit_usd, no_daily_limit FROM referral_codes WHERE account_id = $1', [account.id]);
    if (code?.frozen_at) throw refused('Withdrawals from this account are paused while it\'s reviewed. Contact support.', 403, 'frozen');
    const { to } = await destination(account.id, w.asset);
    if (to !== w.to_address) throw refused('Your linked wallet changed since this was asked for: start again.', 409);
    const b = await balance(account.id, c);
    if (Number(w.amount_usd) > b.withdrawable + 1e-6) throw refused(`You have ${money(b.withdrawable)} ready to withdraw now.`, 409);
    const { rows: [day] } = await c.query(
      `SELECT COALESCE(SUM(amount_usd), 0) AS n FROM referral_withdrawals WHERE account_id = $1 AND status IN ('review', 'queued', 'sending', 'sent') AND requested_at > now() - interval '24 hours'`, [account.id],
    );
    // Held for the owner's review, never refused: over the account's daily limit (none for partners), or, for anyone
    // but a partner, a large withdrawal or referral earnings that jumped today.
    const l = limits();
    const lim = accountLimit(code, l);
    const { rows: [today] } = await c.query(`SELECT COALESCE(SUM(amount_usd), 0) AS n FROM referral_cash WHERE account_id = $1 AND created_at > now() - interval '24 hours'`, [account.id]);
    const amount = Number(w.amount_usd);
    const why = lim.daily !== null && Number(day.n) + amount > lim.daily + 1e-6 ? `over your daily limit of ${money(lim.daily)}: checked by the team before it's sent`
      : !lim.partner && amount > l.review_usd ? `over ${money(l.review_usd)}: checked by the team before it's sent`
        : !lim.partner && Number(today.n) > l.flag_daily_usd ? 'your referral earnings rose sharply today: checked by the team before it\'s sent' : null;
    const { rows: [done] } = await c.query(
      `UPDATE referral_withdrawals SET status = $2, status_detail = $3, signature = $4, requested_at = now() WHERE id = $1 AND status = 'unsigned' RETURNING *`,
      [id, why ? 'review' : 'queued', why || 'queued: it goes out within a minute or two', signature],
    );
    // Confirmed at the same moment by another request: that one queued it (final review, FR-B8).
    if (!done) throw refused('This withdrawal was already confirmed.', 409);
    if (why) logger.warn('referral withdrawal held for review', { withdrawal: id, account: account.id, amount: Number(w.amount_usd) });
    return present(done);
  });
}

/**
 * The user cancels their own withdrawal while it's still queued or held for review (re-review RR-B6: a wallet they've
 * since lost, say): its amount is available again. One the payout job is signing at that moment isn't sent: the job
 * records a payout only while it's still queued.
 */
async function cancelWithdrawal(account, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw refused('No such withdrawal.', 404);
  const { rows: [w] } = await db.query(
    `UPDATE referral_withdrawals SET status = 'cancelled', status_detail = 'cancelled by you', finished_at = now()
     WHERE id = $1 AND account_id = $2 AND status IN ('unsigned', 'queued', 'review') RETURNING *`, [id, account.id]);
  if (!w) throw refused('Only a withdrawal that is queued or waiting for review can be cancelled; one being sent can\'t be stopped.', 409);
  return present(w);
}

function present(w) {
  const a = payouts.ASSETS[w.asset];
  return {
    id: w.id, asset: w.asset, label: a?.label, to_address: w.to_address, amount_usd: Number(w.amount_usd), status: w.status, status_detail: w.status_detail,
    amount: w.amount_raw === null || w.amount_raw === undefined ? null : require('ethers').formatUnits(BigInt(w.amount_raw), a.decimals), symbol: a?.symbol,
    tx_hash: w.tx_hash, tx_url: w.tx_hash && a ? a.explorer(w.tx_hash) : null, created_at: w.created_at, requested_at: w.requested_at, finished_at: w.finished_at,
  };
}

/* ── The page ─────────────────────────────────────────────────────────── */

function terms() {
  return {
    referrer_cash_pct: env.referralReferrerCashBps / 100, referrer_points_pct: env.referralReferrerPointsBps / 100,
    referee_cash_pct: env.referralRefereeCashBps / 100, referee_points_pct: env.referralRefereePointsBps / 100,
    months: env.referralMonths, attach_days: env.referralAttachDays, hold_hours: env.referralCashHoldHours, new_wallet_hours: env.referralNewWalletHours,
    daily_limit_usd: limits().user_daily_usd, review_over_usd: limits().review_usd,
    assets: Object.entries(payouts.ASSETS).map(([id, a]) => ({ id, label: a.label, min_usd: payouts.minFor(id), open: payouts.configured(id), wallet_kind: a.kind })),
  };
}

async function overview(account) {
  const code = await codeFor(account.id);
  const [b, { rows: [stats] }, { rows: mine }, { rows: ws }, { rows: pts }] = await Promise.all([
    balance(account.id),
    db.query(
      `SELECT COUNT(*)::int AS referred, COUNT(*) FILTER (WHERE ends_at > now())::int AS active,
              (SELECT COALESCE(SUM(amount_usd), 0) FROM referral_cash WHERE account_id = $1 AND role = 'referrer') AS as_referrer,
              (SELECT COALESCE(SUM(amount_usd), 0) FROM referral_cash WHERE account_id = $1 AND role = 'referee') AS as_referee
         FROM referrals WHERE referrer_id = $1`, [account.id]),
    db.query(`SELECT r.ends_at, r.code, r.created_at FROM referrals r WHERE r.referee_id = $1`, [account.id]),
    db.query('SELECT * FROM referral_withdrawals WHERE account_id = $1 AND status <> \'unsigned\' ORDER BY created_at DESC LIMIT 20', [account.id]),
    db.query(`SELECT COALESCE(SUM(points), 0) AS p FROM reward_points WHERE account_id = $1 AND source = 'referral'`, [account.id]),
  ]);
  return {
    code: code.code, custom: code.custom, link: `${env.publicUrl || ''}/?ref=${code.code}`, frozen: !!code.frozen_at,
    partner_pct: code.partner_bps === null ? null : Math.min(code.partner_bps, env.referralPartnerMaxBps) / 100,
    referred: stats.referred, active: stats.active,
    earned_as_referrer_usd: usd(stats.as_referrer), earned_as_referee_usd: usd(stats.as_referee), points_from_referrals: Number(pts[0].p),
    referred_by: mine[0] ? { code: mine[0].code, since: mine[0].created_at, ends_at: mine[0].ends_at, active: new Date(mine[0].ends_at) > new Date() } : null,
    balance: b, withdrawals: ws.map(present), terms: terms(),
    // This account's own limit (null: none) and whether large withdrawals are reviewed.
    daily_limit_usd: accountLimit(code).daily, reviewed_over_usd: accountLimit(code).partner ? null : limits().review_usd,
  };
}

/* ── Admin: freeze, partner rates, reviews. None of these moves money or names where it goes. ── */

async function adminOverview() {
  const [{ rows: [t] }, { rows: review }, { rows: top }, floats] = await Promise.all([
    db.query(`SELECT (SELECT COALESCE(SUM(amount_usd), 0) FROM referral_cash) AS earned,
                     (SELECT COALESCE(SUM(amount_usd), 0) FROM referral_withdrawals WHERE status = 'sent') AS paid,
                     (SELECT COALESCE(SUM(amount_usd), 0) FROM referral_withdrawals WHERE status IN ('review', 'queued', 'sending')) AS pending,
                     (SELECT COALESCE(SUM(amount_usd), 0) FROM referral_withdrawals WHERE status IN ('sending', 'sent') AND sent_at > now() - interval '24 hours') AS sent_24h,
                     (SELECT COUNT(*)::int FROM referrals) AS referrals`),
    db.query(`SELECT w.*, a.wallet, a.solana_wallet FROM referral_withdrawals w JOIN accounts a ON a.id = w.account_id WHERE w.status IN ('review', 'queued', 'sending') ORDER BY w.requested_at`),
    db.query(`SELECT c.account_id, rc.code, rc.partner_bps, rc.frozen_at, rc.frozen_reason, rc.daily_limit_usd, rc.no_daily_limit,
                     COUNT(DISTINCT c.referee_id)::int AS referees, SUM(c.amount_usd) AS earned
                FROM referral_cash c JOIN referral_codes rc ON rc.account_id = c.account_id WHERE c.role = 'referrer'
               GROUP BY c.account_id, rc.code, rc.partner_bps, rc.frozen_at, rc.frozen_reason, rc.daily_limit_usd, rc.no_daily_limit ORDER BY earned DESC LIMIT 50`),
    payouts.floats(),
  ]);
  return {
    totals: { earned_usd: usd(t.earned), paid_usd: usd(t.paid), owed_usd: usd(Number(t.earned) - Number(t.paid)), pending_usd: usd(t.pending), sent_24h_usd: usd(t.sent_24h), referrals: t.referrals },
    limits: { ...limits(), partner_max_pct: env.referralPartnerMaxBps / 100 },
    open: review.map(w => ({ ...present(w), account_id: w.account_id, stuck: !!w.stuck_at })),
    top_referrers: top.map(r => ({ account_id: r.account_id, code: r.code, referees: r.referees, earned_usd: usd(r.earned), partner_pct: r.partner_bps === null ? null : r.partner_bps / 100, frozen: !!r.frozen_at, frozen_reason: r.frozen_reason, daily_limit_usd: accountLimit(r).daily, custom_limit: r.no_daily_limit || r.daily_limit_usd !== null })),
    floats,
  };
}

async function setFrozen(accountId, frozen, { wallet, reason }) {
  await codeFor(accountId);
  const { rows: [r] } = await db.query(
    `UPDATE referral_codes SET frozen_at = $2, frozen_reason = $3 WHERE account_id = $1 RETURNING account_id, code, frozen_at`,
    [accountId, frozen ? new Date() : null, frozen ? reason : null],
  );
  // Its queued withdrawals wait for the owner too (referral audit, F8); the payout job checks the freeze again.
  if (frozen) await db.query(`UPDATE referral_withdrawals SET status = 'review', status_detail = 'the account is frozen: held for review' WHERE account_id = $1 AND status = 'queued'`, [accountId]);
  await require('../admin/settings').note({ wallet, action: frozen ? 'referral_freeze' : 'referral_unfreeze', key: `referrals:${accountId}`, reason });
  return { account_id: r.account_id, code: r.code, frozen: !!r.frozen_at };
}

async function setPartner(accountId, pct, { wallet, reason }) {
  const bps = pct === null || pct === '' || pct === undefined ? null : Math.round(Number(pct) * 100);
  const most = Math.min(env.referralPartnerMaxBps, shares(10000).referrerCash); // what the other shares leave of the fee
  if (bps !== null && !(bps >= 0 && bps <= most)) throw refused(`A partner rate is 0% to ${most / 100}%.`);
  await codeFor(accountId);
  const { rows: [r] } = await db.query('UPDATE referral_codes SET partner_bps = $2 WHERE account_id = $1 RETURNING account_id, code, partner_bps', [accountId, bps]);
  await require('../admin/settings').note({ wallet, action: 'referral_partner', key: `referrals:${accountId}`, after: { partner_bps: bps }, reason });
  return { account_id: r.account_id, code: r.code, partner_pct: bps === null ? null : bps / 100 };
}

/** The owner sets an account's daily withdrawal limit: a dollar amount, `unlimited`, or back to the default (null). */
async function setAccountLimit(accountId, { daily_limit_usd: v, unlimited }, { wallet, reason }) {
  await codeFor(accountId);
  let limit = null;
  if (!unlimited && v !== null && v !== undefined && v !== '') {
    limit = Number(v);
    if (!(limit > 0 && limit <= 10_000_000)) throw refused('daily_limit_usd must be a dollar amount over 0.');
  }
  const { rows: [r] } = await db.query(
    'UPDATE referral_codes SET daily_limit_usd = $2, no_daily_limit = $3 WHERE account_id = $1 RETURNING *', [accountId, limit, !!unlimited],
  );
  await require('../admin/settings').note({ wallet, action: 'referral_limit', key: `referrals:${accountId}`, after: { daily_limit_usd: limit, unlimited: !!unlimited }, reason });
  return { account_id: r.account_id, code: r.code, daily_limit_usd: accountLimit(r).daily };
}

/** Releases a held withdrawal (to the wallet it was signed for, unchanged) or refuses it (the amount is available again). */
async function review(id, approve, { wallet, reason }) {
  if (approve) {
    // A frozen account's withdrawal can only be refused, or released once the account is unfrozen (F8).
    const { rows: [f] } = await db.query('SELECT rc.frozen_at FROM referral_withdrawals w JOIN referral_codes rc ON rc.account_id = w.account_id WHERE w.id = $1', [id]);
    if (f?.frozen_at) throw refused('This account is frozen: unfreeze it first, or refuse the withdrawal.', 409, 'frozen');
  }
  const { rows: [w] } = await db.query(
    `UPDATE referral_withdrawals SET status = $2, status_detail = $3, reviewed_by = $4, finished_at = CASE WHEN $2 = 'rejected' THEN now() ELSE finished_at END
     WHERE id = $1 AND status = 'review' RETURNING *`,
    [id, approve ? 'queued' : 'rejected', approve ? 'released after review' : `refused in review${reason ? `: ${reason}` : ''}`, wallet],
  );
  if (!w) throw refused('No withdrawal waiting for review with that id.', 404);
  await require('../admin/settings').note({ wallet, action: approve ? 'referral_withdrawal_release' : 'referral_withdrawal_refuse', key: `referral_withdrawals:${id}`, reason });
  return present(w);
}

module.exports = {
  codeFor, setCode, attach, onFee, shares, balance, prepareWithdrawal, confirmWithdrawal, cancelWithdrawal, overview, terms, present,
  adminOverview, setFrozen, setPartner, setAccountLimit, review, limits, checkLimits, accountLimit, CODE_RE,
};
