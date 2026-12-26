/**
 * AI proposals: a forecast offered to the signed-in users who asked for them.
 * Offering one and acting on it ("Review the order") are free. Nothing is
 * traded here: approving a proposal opens the order for the user to check and
 * sign themselves, carrying RektBull's AI builder code, whose fee Polymarket
 * charges on fills only (docs/POLYMARKET.md): that is all RektBull earns from it.
 */
const crypto = require('crypto');
const db = require('../config/db');
const { ident } = require('../lib/sqlText'); // a table or column name, only from a fixed list
const logger = require('../config/logger');

const VENUES = ['polymarket', 'hyperliquid', 'meme']; // meme: meme coin proposals (memes/signals.js)

async function getSettings(accountId) {
  const { rows: [r] } = await db.query('SELECT polymarket, hyperliquid, meme, max_per_day FROM ai_proposal_settings WHERE account_id = $1', [accountId]);
  return r || { polymarket: false, hyperliquid: false, meme: false, max_per_day: 5 };
}

async function saveSettings(accountId, input) {
  const cur = await getSettings(accountId);
  const flag = k => (input[k] === undefined ? cur[k] : !!input[k]);
  const next = {
    polymarket: flag('polymarket'), hyperliquid: flag('hyperliquid'), meme: flag('meme'),
    max_per_day: input.max_per_day === undefined ? cur.max_per_day : Number(input.max_per_day),
  };
  if (!(Number.isInteger(next.max_per_day) && next.max_per_day >= 1 && next.max_per_day <= 50)) throw Object.assign(new Error('max_per_day must be 1 to 50.'), { status: 400 });
  await db.query(`INSERT INTO ai_proposal_settings (account_id, polymarket, hyperliquid, meme, max_per_day) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (account_id) DO UPDATE SET polymarket = $2, hyperliquid = $3, meme = $4, max_per_day = $5, updated_at = now()`, [accountId, next.polymarket, next.hyperliquid, next.meme, next.max_per_day]);
  return next;
}

/** The accounts that asked for this venue's proposals, under their daily limit for that venue. */
async function subscribers(venue) {
  if (!VENUES.includes(venue)) throw new Error(`unknown venue ${venue}`);
  const { rows } = await db.query(`SELECT s.account_id, s.max_per_day,
      (SELECT COUNT(*) FROM ai_proposals p WHERE p.account_id = s.account_id AND p.venue = $1 AND p.created_at > now() - interval '24 hours')::int AS today
    FROM ai_proposal_settings s WHERE s.${ident(venue, VENUES)} = true`, [venue]);
  return rows.filter(r => r.today < r.max_per_day);
}

/** Offers a forecast to one account. Returns the proposal, or null when the account has this forecast already. */
async function offer(accountId, { forecast, side, assetId = null, priceLimit = null }) {
  const id = crypto.randomUUID();
  const { rows: [p] } = await db.query(
    `INSERT INTO ai_proposals (id, account_id, forecast_id, venue, market, side, asset_id, price_limit)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (account_id, forecast_id) DO NOTHING RETURNING *`,
    [id, accountId, forecast.id, forecast.venue, forecast.market, side, assetId, priceLimit],
  );
  if (!p) return null;
  logger.info('AI proposal offered', { account: accountId, forecast: forecast.id, venue: forecast.venue });
  return p;
}

/** Offers a meme pick (memes/signals.js) to one account, free (the trade's 1% fee pays for it). */
async function offerSignal(accountId, { signal }) {
  const id = crypto.randomUUID();
  const { rows: [p] } = await db.query(
    `INSERT INTO ai_proposals (id, account_id, signal_id, venue, chain, market, side, asset_id, price_limit)
     VALUES ($1, $2, $3, 'meme', $4, $5, 'buy', $6, NULL) ON CONFLICT (account_id, signal_id) WHERE signal_id IS NOT NULL DO NOTHING RETURNING *`,
    [id, accountId, signal.id, signal.chain, signal.symbol || signal.token, signal.token],
  );
  if (p) logger.info('meme proposal offered', { account: accountId, signal: signal.id });
  return p || null;
}

const present = r => ({
  id: r.id, venue: r.venue, market: r.market, side: r.side, asset_id: r.asset_id, price_limit: r.price_limit === null ? null : Number(r.price_limit),
  status: r.status, created_at: r.created_at,
  ...(r.venue === 'meme' && r.s_token ? {
    chain: r.chain,
    signal: {
      token: r.s_token, symbol: r.s_symbol, name: r.s_name, price_usd: Number(r.s_price), facts: r.s_facts, checks: r.s_checks,
      reason: r.s_reason, risks: r.s_risks, model: r.s_model, picked_at: r.s_at,
      trade: `/trade?chain=${r.chain}&token=${encodeURIComponent(r.s_token)}&side=buy#trade-card`,
    },
  } : {}),
  forecast: r.question === undefined || r.question === null ? undefined : {
    question: r.question, outcome: r.outcome, ai_prob: Number(r.ai_prob), market_prob: r.market_prob === null ? null : Number(r.market_prob),
    confidence: r.confidence, reasoning: r.reasoning, sources: r.sources, model: r.model, made_at: r.forecast_at,
  },
});

async function list(accountId) {
  const { rows } = await db.query(`SELECT p.*, f.question, f.outcome, f.ai_prob, f.market_prob, f.confidence, f.reasoning, f.sources, f.model, f.created_at AS forecast_at,
      s.token AS s_token, s.symbol AS s_symbol, s.name AS s_name, s.price_usd AS s_price, s.facts AS s_facts, s.checks AS s_checks,
      s.reason AS s_reason, s.risks AS s_risks, s.model AS s_model, s.created_at AS s_at
    FROM ai_proposals p LEFT JOIN ai_forecasts f ON f.id = p.forecast_id LEFT JOIN meme_signals s ON s.id = p.signal_id
    WHERE p.account_id = $1 ORDER BY p.created_at DESC LIMIT 50`, [accountId]);
  return rows.map(present);
}

/** Approving is acting on the proposal (opening its order for the user to sign); dismissing sets it aside. Both are free. */
async function act(accountId, id, status) {
  if (!['approved', 'dismissed'].includes(status)) throw Object.assign(new Error('status must be approved or dismissed'), { status: 400 });
  if (status === 'approved') {
    const { rows: [cur] } = await db.query(`SELECT p.venue, p.status, s.created_at AS picked_at FROM ai_proposals p LEFT JOIN meme_signals s ON s.id = p.signal_id
      WHERE p.id = $1 AND p.account_id = $2`, [id, accountId]);
    // A meme pick past its expiry can't be acted on: the facts behind it are stale.
    if (cur?.venue === 'meme' && cur.status === 'offered' && cur.picked_at && Date.now() - new Date(cur.picked_at).getTime() > require('./settings').get().meme_expiry_hours * 3600000) {
      await db.query(`UPDATE ai_proposals SET status = 'expired', acted_at = now() WHERE id = $1`, [id]);
      throw Object.assign(new Error('This pick has expired: it was picked too long ago for its facts to hold. Wait for a fresh one.'), { status: 409, code: 'expired' });
    }
  }
  const { rows: [r] } = await db.query(`UPDATE ai_proposals SET status = $3, acted_at = now() WHERE id = $1 AND account_id = $2 AND status = 'offered' RETURNING *`, [id, accountId, status]);
  if (!r) throw Object.assign(new Error('Only an offered proposal can be approved or dismissed.'), { status: 409 });
  return present(r);
}

/** The approved proposal an order is being prepared from: the account's own, for its outcome, a buy. */
async function forOrder(accountId, id, input) {
  const refuse = m => { throw Object.assign(new Error(m), { status: 422, isOrderRefused: true, code: 'bad_proposal' }); };
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) refuse('No such proposal.');
  const { rows: [p] } = await db.query(`SELECT * FROM ai_proposals WHERE id = $1 AND account_id = $2 AND venue = 'polymarket'`, [id, accountId]);
  if (!p) refuse('No such proposal.');
  if (p.status !== 'approved') refuse('Approve the proposal first.');
  if (String(input.asset_id) !== String(p.asset_id)) refuse('That isn\'t the outcome the proposal is for.');
  if (String(input.side || '').toUpperCase() !== 'BUY') refuse('A proposal is a buy.');
  return p;
}

module.exports = { VENUES, getSettings, saveSettings, subscribers, offer, offerSignal, list, act, present, forOrder };
