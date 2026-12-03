/**
 * RektBull Points (docs/POINTS.md).
 *
 * Earned: a rebate of the trading fees RektBull earns from a user, 30% of the
 * fee by default, at $0.10 a point. Every trading fee counts: the swap fees
 * (EVM and Solana, signed or automatic), the 1% on an order the executor fills
 * (a stop-loss, take-profit, Meme Watch exit or limit buy), the Hyperliquid builder fee, the
 * Polymarket builder fee and the Polymarket profit share. A point is credited
 * only once the fee is known to have been earned (a confirmed trade, a fill
 * Hyperliquid or Polymarket reports, a confirmed redemption), and once per fee.
 *
 * At most 600,000,000 points are ever issued as rewards (CAP): 60% of the
 * token's total supply of 1,000,000,000 (TOTAL_SUPPLY), the owner's decision
 * (3 December 2026). When they run out, rebates stop; points already earned stay.
 *
 * Spent: on subscriptions (prepaid passes), at the point's value.
 *
 * These are not the monthly free points for safety checks
 * (payments/points.js): that's a separate allowance.
 *
 * The value, the rebate and the wording about a future token are admin
 * settings (`rewards`), changed with a reason and logged.
 */
const crypto = require('crypto');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const settings = require('../admin/settings');
const { product, PRODUCTS } = require('../payments/catalog');

const TOTAL_SUPPLY = 1_000_000_000; // points = tokens, 1:1
const CAP = 600_000_000; // 60% of the total supply, set aside for rewards
const LOCK_ID = 727010; // one issuer at a time, so the cap is never passed
const DEFAULTS = {
  point_usd: 0.10,
  rebate_bps: 3000, // 30% (owner's decision, 3 December 2026); a referred user gets 10% in cash and 20% in Points instead
  token_note: 'RektBull Points will be convertible 1:1 for a RektBull utility token at its token generation event (TGE).',
};
const SOURCES = {
  swap: 'Swap fee (trade you signed)',
  auto_swap: 'Swap fee (automatic trade)',
  perps: 'Hyperliquid perps fee',
  perps_auto: 'Hyperliquid perps fee (automatic)',
  polymarket_fill: 'Polymarket trading fee',
  polymarket_profit: 'Polymarket profit share',
  order_fill: 'Order fill fee (BNB Chain, Base)',
  solana_order_fill: 'Order fill fee (Solana)',
  budget_trade: 'Budget trade fee (BNB Chain, Base)',
  crosschain: 'Cross-chain swap fee',
  referral: 'Your referral\'s trading fee',
  cow_swap: 'CoW Swap fee (partner fee, after CoW DAO\'s share)',
  pass: 'Subscription bought with points',
  ai_topup: 'Safety Pro AI top-up bought with points',
};

function config() {
  const s = settings.get('rewards') || {};
  return {
    point_usd: Number(s.point_usd ?? DEFAULTS.point_usd),
    rebate_bps: Number(s.rebate_bps ?? DEFAULTS.rebate_bps),
    token_note: String(s.token_note ?? DEFAULTS.token_note),
    cap: CAP,
    total_supply: TOTAL_SUPPLY,
  };
}

// Down to 0.0001, ignoring float noise below it (12 × 0.3 / 0.1 is 35.99999…, which is 36 points, not 35.9999).
const round4 = n => Math.floor(n * 10000 + 1e-6) / 10000;
/** Points earned for a fee of feeUsd (rounded down to 0.0001). */
const pointsFor = (feeUsd, c = config()) => round4((Number(feeUsd) || 0) * c.rebate_bps / (10000 * c.point_usd));

/** Inserts one rebate row within the cap (in credit()'s transaction). */
async function grant(c, { accountId, source, ref, feeUsd, want, note }) {
  if (!(want > 0)) return null;
  const { rows: [{ issued }] } = await c.query('SELECT COALESCE(SUM(points), 0) AS issued FROM reward_points WHERE points > 0');
  const points = Math.min(want, round4(CAP - Number(issued)));
  if (!(points > 0)) return null;
  const { rows } = await c.query(
    `INSERT INTO reward_points (account_id, points, kind, source, ref, fee_usd, note) VALUES ($1, $2, 'rebate', $3, $4, $5, $6)
     ON CONFLICT (source, ref) DO NOTHING RETURNING *`,
    [accountId, points, source, String(ref), Number(feeUsd), note || (points < want ? `The last ${points} of the ${CAP.toLocaleString('en-US')} RektBull Points.` : null)],
  );
  return rows[0] || null;
}

/**
 * Credits the rebate for one fee. Idempotent per (source, ref). Returns the
 * row, or null when nothing is due (no fee, no account, the cap is reached,
 * or it was credited already).
 *
 * A referred user's fee, within their months (rewards/referrals.js), is split instead: the user's Points at
 * REFERRAL_REFEREE_POINTS_BPS in place of the usual rebate, the referrer's at REFERRAL_REFERRER_POINTS_BPS
 * (source 'referral'), and both sides' cash, all in this one transaction.
 */
async function credit({ accountId, source, ref, feeUsd, note = null }) {
  if (!env.databaseUrl || !accountId || !SOURCES[source] || source === 'referral' || !ref) return null;
  if (!(Number(feeUsd) > 0)) return null;
  return db.tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
    // Once per fee, to one account (final review, FR-A2): a fee already credited to anyone pays nothing more, neither
    // Points nor cash, even when it earned no Points the first time (under 0.0001, or past the cap).
    const { rowCount: first } = await c.query(
      'INSERT INTO fee_credits (source, ref, account_id, fee_usd) VALUES ($1, $2, $3, $4) ON CONFLICT (source, ref) DO NOTHING',
      [source, String(ref), accountId, Number(feeUsd)],
    );
    if (!first) return null;
    const cfg = config();
    const split = await require('./referrals').onFee(c, { accountId, source, ref, feeUsd });
    const row = await grant(c, { accountId, source, ref, feeUsd, note, want: pointsFor(feeUsd, split ? { ...cfg, rebate_bps: split.pointsBps } : cfg) });
    if (split?.referrer) {
      await grant(c, { accountId: split.referrer, source: 'referral', ref: `${source}:${ref}`, feeUsd, note: 'A referred user\'s trading fee', want: pointsFor(feeUsd, { ...cfg, rebate_bps: split.referrerPointsBps }) });
    }
    return row;
  });
}

/** credit(), for the places a fee is earned: a rebate that can't be written never stops the trade it's for. */
function safeCredit(args) {
  return credit(args).catch(err => { logger.error('RektBull Points rebate failed', { source: args.source, ref: args.ref, error: err.message }); return null; });
}

async function balance(accountId, c = db) {
  const { rows: [r] } = await c.query('SELECT COALESCE(SUM(points), 0) AS b FROM reward_points WHERE account_id = $1', [accountId]);
  return Number(r.b);
}

async function supply() {
  const { rows: [r] } = await db.query('SELECT COALESCE(SUM(points) FILTER (WHERE points > 0), 0) AS issued FROM reward_points');
  const issued = Number(r.issued);
  return { cap: CAP, total_supply: TOTAL_SUPPLY, issued, remaining: Math.max(0, CAP - issued) };
}

/** The passes (subscriptions) and what each costs in points. */
function passPrices(c = config()) {
  return Object.entries(PRODUCTS).filter(([, p]) => p.kind === 'pass').map(([id]) => {
    const p = product(id);
    return { id, title: p.title, days: p.days, price_usd: p.price_cents / 100, points: Math.ceil(p.price_cents / 100 / c.point_usd) };
  });
}

class NotEnoughPoints extends Error {
  constructor(have, need) { super(`This costs ${need} RektBull Points; you have ${have}.`); this.status = 402; this.code = 'not_enough_points'; }
}

/** Spends points on something else RektBull sells (an AI top-up): throws NotEnoughPoints, or records the spend. */
async function spend(accountId, points, { source, ref, note = null }) {
  if (!SOURCES[source] || !(points > 0)) throw new Error('nothing to spend');
  return db.tx(async c => {
    await c.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
    const have = await balance(accountId, c);
    if (have < points) throw new NotEnoughPoints(have, points);
    await c.query(`INSERT INTO reward_points (account_id, points, kind, source, ref, note) VALUES ($1, $2, 'spend', $3, $4, $5)`, [accountId, -points, source, String(ref), note]);
    return round4(have - points);
  });
}

/** Buys a pass (subscription) with points, in one transaction. */
async function buyPass(accountId, productId) {
  const p = product(productId);
  if (!p || p.kind !== 'pass') throw Object.assign(new Error(`${productId} is not a subscription`), { status: 400 });
  const cost = Math.ceil(p.price_cents / 100 / config().point_usd);
  return db.tx(async c => {
    await c.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [accountId]); // one spend at a time per account
    const have = await balance(accountId, c);
    if (have < cost) throw new NotEnoughPoints(have, cost);
    await c.query(`INSERT INTO reward_points (account_id, points, kind, source, ref, note) VALUES ($1, $2, 'spend', 'pass', $3, $4)`,
      [accountId, -cost, crypto.randomUUID(), `${p.title}`]);
    const { rows } = await c.query(
      `INSERT INTO passes (account_id, product, starts_at, ends_at)
       SELECT $1, $2, s, s + make_interval(days => $3)
       FROM (SELECT GREATEST(now(), COALESCE(MAX(ends_at), now())) AS s FROM passes WHERE account_id = $1 AND product = $2) t
       RETURNING product, starts_at, ends_at`,
      [accountId, productId, p.days],
    );
    return { pass: rows[0], points_spent: cost, balance: round4(have - cost) };
  });
}

/** What the Points page shows. */
async function overview(accountId) {
  const c = config();
  const [b, s, { rows }, { rows: [ref] }] = await Promise.all([
    balance(accountId), supply(),
    db.query('SELECT points, kind, source, fee_usd, note, created_at FROM reward_points WHERE account_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100', [accountId]),
    db.query('SELECT ends_at FROM referrals WHERE referee_id = $1 AND ends_at > now()', [accountId]),
  ]);
  // A referred user, within their months: Points at the referral rate, plus cash (rewards/referrals.js).
  const rebate = ref ? env.referralRefereePointsBps : c.rebate_bps;
  return {
    balance: b, value_usd: Math.round(b * c.point_usd * 100) / 100, point_usd: c.point_usd, rebate_pct: rebate / 100,
    referred_until: ref ? ref.ends_at : null,
    how: `You earn RektBull Points worth ${rebate / 100}% of the trading fees you pay RektBull (swaps, perps, Polymarket trading fees and profit share), at $${c.point_usd} a point${ref ? `, plus ${env.referralRefereeCashBps / 100}% back in cash, because you signed up with a referral (until ${new Date(ref.ends_at).toISOString().slice(0, 10)})` : ''}. Spend them on subscriptions. At most ${CAP.toLocaleString('en-US')} points will ever be issued; ${s.remaining.toLocaleString('en-US', { maximumFractionDigits: 0 })} remain.`,
    token_note: c.token_note,
    supply: s,
    subscriptions: passPrices(c),
    history: rows.map(r => ({ points: Number(r.points), kind: r.kind, source: SOURCES[r.source] || r.source, fee_usd: r.fee_usd === null ? null : Number(r.fee_usd), note: r.note, at: r.created_at })),
  };
}

/** Admin: the value, the rebate and the token wording. */
function checkSettings(input) {
  const out = {};
  if (input.point_usd !== undefined) {
    const v = Number(input.point_usd);
    if (!(v >= 0.001 && v <= 100)) throw Object.assign(new Error('point_usd must be $0.001 to $100.'), { status: 400 });
    out.point_usd = v;
  }
  if (input.rebate_bps !== undefined) {
    const v = Number(input.rebate_bps);
    if (!(Number.isInteger(v) && v >= 0 && v <= 10000)) throw Object.assign(new Error('rebate_bps must be a whole number from 0 to 10000 (100%).'), { status: 400 });
    out.rebate_bps = v;
  }
  if (input.token_note !== undefined) {
    const v = String(input.token_note).trim();
    if (v.length > 500) throw Object.assign(new Error('token_note must be at most 500 characters.'), { status: 400 });
    out.token_note = v;
  }
  return out;
}

module.exports = { CAP, TOTAL_SUPPLY, DEFAULTS, SOURCES, config, pointsFor, credit, safeCredit, balance, supply, passPrices, buyPass, spend, overview, checkSettings, NotEnoughPoints };
