/**
 * Automatic trading on Hyperliquid perps (docs/HYPERLIQUID.md).
 *
 * The permission: the user's own wallet approves an agent wallet RektBull made
 * for this one grant (approveAgent, name "rektbull-auto", for at most 30 days).
 * Hyperliquid enforces that an agent can place and cancel orders and change
 * leverage for the account, and can never withdraw or transfer anything. Its
 * key is kept sealed under a KMS key by the signing service, the only service
 * that signs with it (or, once the owner moves Hyperliquid onto them, in an HSM
 * in KMS), and ends once the grant ends (agentKeys.js).
 *
 * The user's limits (per trade, per 24 hours, leverage, markets) and the market
 * risks they opted into are in terms their own wallet signs (signer/terms.js),
 * and are enforced by RektBull's services, not onchain: Hyperliquid has no such
 * limits for agents. This file checks them before it asks for a signature, and
 * the signing service (src/signer/, the only service allowed to sign with an
 * agent key) checks them again on its own reads before it signs. The page says
 * so, and that the most a user can lose is the margin in their Hyperliquid
 * account.
 *
 * Against a stolen agent key trading the account into an attacker's orders,
 * every automatic order is checked here before it's signed:
 *   - opens only under the market rules (hyperliquid/rules.js): deep markets,
 *     a price that agrees with the same thing's price elsewhere, a stock only
 *     while its market is open, unless the user opted into that risk; and at
 *     most HL_AUTO_BOOK_SHARE_PCT of the book it would close into (sized down);
 *   - immediate-or-cancel only, priced within HL_AUTO_PRICE_BAND_BPS of the
 *     mark price, and refused when the mark and the oracle disagree by more;
 *   - isolated margin, at most HL_AUTO_MAX_LEVERAGE (and the user's own cap);
 *   - the same relay rules as the page (relay.check): no transfer or
 *     withdrawal is ever signed, and the fee is RektBull's builder code only.
 * These hold twice: here, and in the signing service, which holds the only
 * permission to sign with the agent keys in KMS (the trade service can make,
 * read and disable them, never sign). Every signature is logged first, in
 * the signing service's own records, and matched daily against KMS's audit
 * log (agentKeyAudit.js).
 *
 * One trade service sends at a time (a Postgres advisory lock), so an agent's
 * nonces never collide.
 */
const crypto = require('crypto');
const liqStop = require('../lib/liqStop');
const db = require('../config/db');
const { fixed } = require('../lib/sqlText'); // a piece of SQL the code picks, only from a fixed list
const env = require('../config/env');
const logger = require('../config/logger');
const usage = require('../providers/usage');
const stops = require('../admin/stops');
const services = require('../admin/services');
const hl = require('../providers/hyperliquid');
const markets = require('./markets');
const relay = require('./relay');
const rules = require('./rules');
const H = require('../../public/hl-core.js');
const signerClient = require('../signer/client');
const termsLib = require('../signer/terms');
const keys = require('./agentKeys');

const AGENT_NAME = 'rektbull-auto';
const MAX_DAYS = 30;
const DAY = 86400000;
const MIN_ORDER_USD = 10; // Hyperliquid's smallest order
const STALE_MS = 2 * 60 * 1000; // a queued order older than this is refused, not sent at a price nobody saw
// Orders are sized to this much of the book's share (rules.assess); the signing service allows the whole share, on its
// own read a moment later, so a book that thinned a little meanwhile isn't refused there.
const SIZE_UNDER_SHARE = 0.9;
const LOCK_ID = 727033; // one trader at a time (each lock's number is its own: test/advisoryLocks.test.js)
const ACCOUNT_LOCK_ID = 727045; // with the account's id: one queue at a time per account, so two can't both pass the 24-hour check
const ROLE_TTL_S = 600; // how long Hyperliquid's word that an agent trades for this account is reused
const RECONCILE_AFTER_MS = 2 * 60 * 1000; // an unknown order is looked up once its expiresAfter (30 s) has long passed
const NEVER_PLACED_MS = 45 * 1000; // past its expiresAfter (30 s after signing): Hyperliquid will never place it now
const COPY_CLOSE_WAIT_MS = 30 * 60 * 1000; // a copy's close keeps trying this long (the price is read again each time)
const COPY_CLOSE_TRIES = 5; // closes sent for one copy, before the rest is left to the user
const EXITS_RETRY_AFTER_MS = 90 * 1000; // a stop-loss or take-profit signed before this is past its expiresAfter (30 s)
const EXITS_GIVE_UP_MS = 30 * 60 * 1000; // missing exits are tried this long, then left to the user (who is told)
// An order whose answer was lost counts at its full amount until Hyperliquid says what filled (audit B, finding 4).
const COUNTED = `('queued', 'sending', 'done', 'unknown')`;
const SENT = `('sending', 'done', 'unknown')`; // what's counted once an open is on its way

class AutoRefused extends Error {
  constructor(message, status = 422, code = 'auto_refused') { super(message); this.status = status; this.code = code; }
}
const no = (m, status, code) => { throw new AutoRefused(m, status, code); };
const walletChange = require('../auth/walletChange');
const { RISK_LINE } = require('../lib/risk'); // the line after every "most you can lose"

/* ── the grant's agent key (agentKeys.js) ── */

/** The main order's client id, made from the intent's id: an order whose answer was lost is looked up by it. */
const cloidOf = intent => `0x${String(intent.id).replace(/-/g, '')}`;
/** An open's stop-loss ('sl') or take-profit ('tp') client id, from the open's: whether it was placed can be read back. */
const exitCloid = (intent, kind) => `0x${crypto.createHash('sha256').update(`${intent.id}:${kind}`).digest('hex').slice(0, 32)}`;
const EXIT_KINDS = intent => [...(intent.stop_loss_pct ? ['sl'] : []), ...(intent.take_profit_pct ? ['tp'] : [])];

/**
 * Does this grant's agent still trade for this account, by Hyperliquid's own word? An agent order names no account:
 * Hyperliquid trades it on the account that approved the agent. So nothing is signed unless the account's approved
 * agents (extraAgents) hold the grant's key, unexpired, and Hyperliquid's role for that key (userRole) names this
 * account as the one it trades for. { ok } or { ok: false, why, unknown } (unknown: Hyperliquid couldn't be read, so
 * the grant isn't ended).
 */
async function agentApproved(g) {
  const ap = await markets.approvals(g.wallet, { ms: 0 });
  if (ap.agents_error) return { ok: false, unknown: true, why: ap.agents_error, ap };
  const a = (ap.agents || []).find(x => x.address === g.agent_address);
  if (!a) return { ok: false, why: 'RektBull\'s agent is no longer approved on your Hyperliquid account', ap };
  if (a.valid_until && Number(a.valid_until) < Date.now() + 30000) return { ok: false, why: 'RektBull\'s agent approval on your Hyperliquid account has expired', ap };
  // userRole weighs 60 (three ordinary reads): a matching answer is reused for 10 minutes; any other is read again fresh.
  const forUs = r => r?.role === 'agent' && String(r?.data?.user || '').toLowerCase() === g.wallet;
  let role;
  try {
    role = await hl.info({ type: 'userRole', user: g.agent_address }, { ttl: ROLE_TTL_S });
    if (!forUs(role)) role = await hl.info({ type: 'userRole', user: g.agent_address });
  } catch (err) {
    return { ok: false, unknown: true, why: `the agent's role couldn't be read: ${err.message}`, ap };
  }
  if (!forUs(role)) {
    const user = String(role?.data?.user || '').toLowerCase();
    logger.error('hyperliquid agent trades for another account, or for none', { grant: g.id, role: role?.role, user });
    return { ok: false, why: 'Hyperliquid doesn\'t show RektBull\'s agent as trading for your account', ap };
  }
  return { ok: true, ap };
}

let lastNonce = 0;
const nextNonce = () => { lastNonce = Math.max(Date.now(), lastNonce + 1); return lastNonce; };

/**
 * Has the signing service sign an L1 action with the grant's agent key (src/signer/policy.js): it checks the action
 * against the user's signed terms, the market rules and the relay's rules on its own reads, logs it and signs it, or
 * refuses. signer: the grant's key (agentKeys.signerFor), { key_id } or { key_version }; this service never signs with
 * it. A key the signing service finds shredded or disabled ends the grant, as agentKeys.signerFor's refusal does.
 */
async function signed(action, intent, g, signer, { held = false } = {}) {
  // The grant's terms as they are now, not as they were read before the checks: new terms are written to the grant
  // before they're sent to the signing service, so an open or leverage change checked against older ones is never sent.
  const { rows: [now] } = await db.query(`SELECT (terms->>'issuedAt')::bigint AS issued_at FROM hl_auto_grants WHERE id = $1`, [g.id]);
  const issuedAt = now?.issued_at == null ? null : Number(now.issued_at);
  const needsTerms = action.type === 'updateLeverage' || (action.type === 'order' && action.orders.some(o => !o.r));
  if (needsTerms && issuedAt !== (termsOf(g)?.issuedAt ?? null)) {
    throw new AutoRefused('Your terms for automatic trading changed while this was being checked, so it wasn\'t sent.', 409, 'terms_changed');
  }
  const nonce = nextNonce();
  try {
    const { payload } = await signerClient.sign({
      account: g.wallet, agent: g.agent_address, key_id: signer.key_id, key_version: signer.key_version, action, nonce, expires_after: nonce + 30000, purpose: intent.id,
      terms_issued_at: issuedAt,
    });
    return payload;
  } catch (err) {
    // Under the grant's hold (withGrantHeld), the grant is ended once the hold is let go: ended here, its update would
    // wait for the hold this waits inside (HL2-2).
    const endWhy = err instanceof signerClient.SignerRefused && err.code === 'agent_key_disabled' ? err.message.replace(/\.$/, '') : null;
    if (endWhy && !held) await endGrant(g, endWhy);
    if (err instanceof signerClient.SignerRefused) throw Object.assign(new AutoRefused(`RektBull's signing service refused it: ${err.message}`, err.status === 409 ? 409 : 422, err.code), held && endWhy ? { endGrantWhy: endWhy } : {});
    throw err;
  }
}

/* ── what's on, and the settings a user can choose ── */

function whyOff() {
  if (!env.hlEnabled) return 'Perps trading is switched off on this server (HL_ENABLED).';
  if (!env.hlAutoEnabled) return 'Automatic perps trading isn\'t switched on yet (HL_AUTO_ENABLED).';
  const noKeys = keys.whyNoKeys();
  if (noKeys) return noKeys;
  return null;
}

function status() {
  const off = whyOff();
  return {
    enabled: !off, why_off: off,
    agent_name: AGENT_NAME, max_days: MAX_DAYS, agent_key: keys.storage() === 'hsm'
      ? 'Each approval is for an agent key RektBull makes for your account alone, in Google Cloud KMS. It is disabled when automatic trading ends, and never used for anyone else.'
      : 'Each approval is for an agent key RektBull makes for your account alone, kept encrypted by Google Cloud KMS and used only by RektBull\'s signing service. It is deleted when automatic trading ends, and never used for anyone else.',
    // The fees: on orders the user queues, their own rate; on trades RektBull decides (the AI's, copy trading's), 0.05% to
    // open and 0.10% to close at a profit, nothing at a loss. The approval needed for those is the profit-close rate.
    fee: relay.autoBuilder() ? {
      builder: relay.builder().b, own_orders_rate: H.feeRate(relay.builder().f),
      decided: { open_rate: H.feeRate(relay.decidedRates().open), profit_close_rate: H.feeRate(relay.decidedRates().profitClose), loss_close_rate: '0%', tenths_bps: relay.decidedRates().profitClose },
    } : null,
    max_leverage: env.hlAutoMaxLeverage, price_band_pct: env.hlAutoPriceBandBps / 100,
    min_open_interest_usd: env.hlAutoMinOpenInterestUsd, new_min_open_interest_usd: env.hlAutoNewMinOpenInterestUsd, min_day_volume_usd: env.hlAutoMinDayVolumeUsd,
    outside_price_pct: env.hlAutoOutsidePriceBps / 100, book_share_pct: env.hlAutoBookSharePct, hip3_dexes: env.hlAutoHip3Dexes.filter(d => env.hlHip3Dexes.includes(d)),
    opt_ins: rules.OPT_INS, // the market risks a user may choose to take, each with its notice
    enforced_by_hyperliquid: 'The agent can place and cancel orders and change leverage, and can never withdraw or transfer funds. It ends when you revoke it or at the expiry you signed.',
    enforced_by_rektbull: 'Your per-trade and 24-hour amounts, the leverage cap, the markets and the market risks you opted into are in terms your wallet signs. RektBull\'s signing service, the only part of RektBull allowed to sign with your agent key, checks every order against them before it signs it, along with isolated margin, the market rules, and prices within a small band of the mark price. These are checked by RektBull\'s services, not onchain.',
    most_you_can_lose: `The margin in your Hyperliquid account. Keep there only what you are willing to let the agent trade. ${RISK_LINE}`,
  };
}

const COIN = /^[A-Za-z0-9:-]{1,20}$/;
function checkLimits(l) {
  const n = k => Number(l?.[k]);
  const out = { max_trade_usd: n('max_trade_usd'), max_day_usd: n('max_day_usd'), max_leverage: n('max_leverage'), markets: l?.markets ?? null };
  if (!(out.max_trade_usd >= MIN_ORDER_USD && out.max_trade_usd <= 1e6)) no(`max_trade_usd must be $${MIN_ORDER_USD} to $1,000,000.`, 400, 'bad_request');
  if (!(out.max_day_usd >= out.max_trade_usd && out.max_day_usd <= 1e7)) no('max_day_usd must be at least max_trade_usd and at most $10,000,000.', 400, 'bad_request');
  if (!(Number.isInteger(out.max_leverage) && out.max_leverage >= 1 && out.max_leverage <= env.hlAutoMaxLeverage)) no(`max_leverage must be a whole number from 1 to ${env.hlAutoMaxLeverage}.`, 400, 'bad_request');
  if (out.markets !== null) {
    if (!Array.isArray(out.markets) || !out.markets.length || out.markets.length > 50 || !out.markets.every(c => typeof c === 'string' && COIN.test(c))) no('markets must be null (any deep market) or a list of 1 to 50 market names, such as ["BTC", "ETH"].', 400, 'bad_request');
    out.markets = [...new Set(out.markets)];
  }
  return out;
}

/** The validity the signed approval names, in milliseconds, or a refusal. */
function grantValidUntil(action, now = Date.now()) {
  if (action?.type !== 'approveAgent') no('The grant is an approveAgent signed by your wallet.', 400, 'bad_request');
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(action.agentAddress || ''))) no('The approval names no agent address.', 400, 'bad_request');
  const m = new RegExp(`^${AGENT_NAME} valid_until (\\d+)$`).exec(action.agentName || '');
  if (!m) no(`The approval must name the agent "${AGENT_NAME}" with an expiry.`, 422, 'bad_agent_name');
  const until = Number(m[1]);
  if (until < now + 60 * 60 * 1000 || until > now + MAX_DAYS * DAY + 10 * 60 * 1000) no(`An automatic-trading approval runs from an hour to ${MAX_DAYS} days.`, 422, 'bad_expiry');
  return until;
}

const presentGrant = g => g && ({
  id: g.id, status: g.status, agent_address: g.agent_address, valid_until: g.valid_until,
  max_trade_usd: Number(g.max_trade_usd), max_day_usd: Number(g.max_day_usd), max_leverage: g.max_leverage, markets: g.markets, country: g.country || null,
  created_at: g.created_at, ended_at: g.ended_at,
  // The terms the user's wallet signed (never null for a grant: it's made with them; if it were, its opens would wait until they're signed), and
  // whether the signing service has them.
  terms: g.terms ? termsLib.present(g.terms) : null, opt_ins: g.opt_ins || { thin: false, exchange_priced: false, off_hours: false },
  terms_delivered: Boolean(g.terms_delivered_at),
});
const presentIntent = r => ({
  id: r.id, coin: r.coin, side: r.side, size_usd: r.size_usd === null ? null : Number(r.size_usd), leverage: r.leverage,
  stop_loss_pct: r.stop_loss_pct === null ? null : Number(r.stop_loss_pct), take_profit_pct: r.take_profit_pct === null ? null : Number(r.take_profit_pct),
  source: r.source, reason: r.reason, follow_id: r.follow_id || null, status: r.status, result: r.result, filled_usd: r.filled_usd === null ? null : Number(r.filled_usd), error: r.error,
  created_at: r.created_at, finished_at: r.finished_at,
});

async function activeGrant(accountId) {
  const { rows } = await db.query(`SELECT * FROM hl_auto_grants WHERE account_id = $1 AND status = 'active' AND valid_until > now() LIMIT 1`, [accountId]);
  return rows[0] || null;
}

/* ── grant and revoke ── */

/**
 * The user's wallet approved RektBull's agent: passes the signed approval on
 * to Hyperliquid and records the limits. `before` runs after the checks and
 * before anything is sent (the route's region check).
 */
async function grant(account, body, { before, place = null } = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  if (await stops.isStopped('auto_trading')) no('Automatic trading is paused by RektBull for now.', 503, 'stopped');
  const until = grantValidUntil(body?.approval?.action);
  const agent = String(body.approval.action.agentAddress).toLowerCase();
  // The key must be this account's own open one before anything goes to Hyperliquid; it's claimed with the grant below.
  if (!await keys.claimable(account, agent)) no('This approval names an agent key that isn\'t this account\'s open RektBull key. Reload the page for a fresh one.', 422, 'wrong_agent');
  // The terms the user's wallet signed for this agent: the limits and opt-ins the signing service enforces.
  const signedTerms = checkTerms(account, body?.terms, { agent, until });
  const limits = signedTerms.limits;
  const id = crypto.randomUUID();
  await keys.restoreGate(db); // nothing goes to Hyperliquid while the owner's `reshred` runs (checked again below)
  await relay.send(body.approval, { wallet: account.wallet, before }); // checks the user's own wallet signed it
  const g = await db.tx(async c => {
    await keys.restoreGate(c); // held to the end, before any row the owner's `reshred` may update (agentKeys.js)
    // The wallet that signed must still be the account's: an unlink meanwhile ended its automatic trading (#214 review).
    if (!await walletChange.stillLinked(c, account.id, account.wallet)) no(`${walletChange.CHANGED} To remove it on Hyperliquid too, sign its removal there with that wallet.`, 409, 'wallet_changed');
    await c.query(`UPDATE hl_auto_grants SET status = 'revoked', ended_at = now() WHERE account_id = $1 AND status = 'active'`, [account.id]);
    await c.query(`UPDATE hl_auto_intents SET status = 'cancelled', error = 'Cancelled: a new automatic-trading approval replaced the one it was queued under. Nothing was sent.', finished_at = now() WHERE account_id = $1 AND status = 'queued'`, [account.id]);
    await c.query(
      `INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage, markets, country, seen_at,
         terms, terms_chain_id, terms_signature, opt_ins)
       VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0), $6, $7, $8, $9, $10, now(), $11, $12, $13, $14)`,
      [id, account.id, account.wallet, agent, until, limits.max_trade_usd, limits.max_day_usd, limits.max_leverage, limits.markets, place,
        JSON.stringify(signedTerms.v.terms), signedTerms.v.chainId, signedTerms.v.signature, JSON.stringify(signedTerms.v.opt_ins)],
    );
    const k = await keys.claim(c, account, agent, id);
    const { rows } = await c.query('UPDATE hl_auto_grants SET agent_key_id = $2 WHERE id = $1 RETURNING *', [id, k.id]);
    return rows[0];
  });
  const out = await deliverTerms(g, body.terms);
  return { ...presentGrant(out), ...(out.terms_error ? { terms_error: out.terms_error } : {}) };
}

/**
 * Checks the terms a user's wallet signed for their grant's agent: signed by their own wallet just now, for this agent,
 * ending no later than the agent's approval. Returns { v (as signed), limits (as hl_auto_grants keeps them) }.
 */
function checkTerms(account, body, { agent, until }) {
  if (!body) no('Automatic trading needs your terms, signed by your wallet: the limits and the market risks you choose. Reload the Perps page and sign them.', 400, 'no_terms');
  let v;
  try {
    v = termsLib.verify(body, { account: account.wallet, agent, fresh: true });
  } catch (err) {
    if (err instanceof termsLib.TermsRefused) no(err.message, err.status, err.code);
    throw err;
  }
  if (v.terms.validUntil > Number(until) + 60000) no('Your terms run past the agent\'s approval. Sign them again with the same end.', 422, 'bad_terms');
  const limits = checkLimits({ max_trade_usd: v.terms.maxTradeUsd, max_day_usd: v.terms.maxDayUsd, max_leverage: v.terms.maxLeverage, markets: v.markets });
  return { v, limits };
}

/** The terms a grant records, as signed (jsonb, or text from an older driver), or null. */
const termsOf = g => (g?.terms ? (typeof g.terms === 'string' ? JSON.parse(g.terms) : g.terms) : null);

/**
 * Sends the signed terms to the signing service; the grant records that it has them, only while they're still the
 * grant's own (newer terms sent meanwhile aren't marked delivered by this one's answer).
 */
async function deliverTerms(g, body) {
  try {
    await signerClient.sendTerms(body);
    const { rows: [r] } = await db.query('UPDATE hl_auto_grants SET terms_delivered_at = now() WHERE id = $1 AND terms_signature = $2 RETURNING *', [g.id, body.signature]);
    if (!r) return { ...g, terms_error: 'Newer terms were sent for this grant meanwhile; the Perps page shows which are in force.' };
    return r;
  } catch (err) {
    logger.error('hyperliquid automatic-trading terms not delivered to the signing service', { grant: g.id, error: err.message });
    return { ...g, terms_error: `RektBull's signing service didn't take your terms (${err.message}). Sign them again on the Perps page; until then nothing new is opened.` };
  }
}

/**
 * New terms for the active grant, signed by the user's wallet: changed limits and opt-ins. The signing service keeps only the latest the user signed.
 */
async function setTerms(account, body) {
  const g = await activeGrant(account.id);
  if (!g) no('There is no active automatic-trading grant for this account. Approve RektBull\'s agent on the Perps page first.', 409, 'no_grant');
  const { v, limits } = checkTerms(account, body, { agent: g.agent_address, until: new Date(g.valid_until).getTime() });
  const { rows: [r] } = await db.query(
    `UPDATE hl_auto_grants SET max_trade_usd = $2, max_day_usd = $3, max_leverage = $4, markets = $5, terms = $6, terms_chain_id = $7, terms_signature = $8,
       opt_ins = $9, terms_delivered_at = NULL
     WHERE id = $1 AND status = 'active' AND (terms IS NULL OR (terms->>'issuedAt')::bigint < $10) RETURNING *`,
    [g.id, limits.max_trade_usd, limits.max_day_usd, limits.max_leverage, limits.markets, JSON.stringify(v.terms), v.chainId, v.signature, JSON.stringify(v.opt_ins), v.terms.issuedAt]);
  if (!r) no('The grant ended meanwhile, or newer terms are already in place for it.', 409, 'no_grant');
  const out = await deliverTerms(r, body);
  return { ...presentGrant(out), ...(out.terms_error ? { terms_error: out.terms_error } : {}) };
}

/**
 * Ends the grant: RektBull stops using it at once and cancels what's queued.
 * With `approval` (the page's replacement agent, whose key the browser threw
 * away), Hyperliquid drops RektBull's agent too.
 */
async function revoke(account, body = {}) {
  const { rows } = await db.query(`UPDATE hl_auto_grants SET status = 'revoked', ended_at = now() WHERE account_id = $1 AND status = 'active' RETURNING *`, [account.id]);
  await db.query(`UPDATE hl_auto_intents SET status = 'cancelled', error = 'The automatic-trading grant was revoked.', finished_at = now() WHERE account_id = $1 AND status = 'queued'`, [account.id]);
  let onHyperliquid = null;
  if (body.approval) {
    const a = body.approval.action;
    if (a?.type !== 'approveAgent' || !new RegExp(`^${AGENT_NAME}( |$)`).test(a.agentName || '') || await keys.isOurs(a.agentAddress)) {
      no(`To end RektBull's agent on Hyperliquid, approve a different address under the name "${AGENT_NAME}".`, 400, 'bad_request');
    }
    await relay.send(body.approval, { wallet: account.wallet });
    onHyperliquid = 'RektBull\'s agent is replaced on Hyperliquid by one nobody holds.';
  }
  return { revoked: rows.length > 0, grant: presentGrant(rows[0]) || null, on_hyperliquid: onHyperliquid || 'RektBull stopped using the agent. To remove it on Hyperliquid too, sign the replacement on the Perps page.' };
}

/* ── queueing an order ── */

/** What automatic opens used of the last 24 hours: what filled, or the full amount while that isn't known yet. */
async function usedToday(accountId, { client = db, except = null, statuses = COUNTED } = {}) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(COALESCE(filled_usd, size_usd)), 0) AS used FROM hl_auto_intents
     WHERE account_id = $1 AND side <> 'close' AND status IN ${fixed(statuses, [COUNTED, SENT])} AND created_at > now() - interval '24 hours'
       AND ($2::uuid IS NULL OR id <> $2)`,
    [accountId, except],
  );
  return Number(rows[0].used);
}

/**
 * Queues an automatic order: { coin, side: long|short|close, size_usd, leverage,
 * stop_loss_pct?, take_profit_pct? }. Checked now against the grant; checked
 * again against the market just before it's signed.
 */
async function queue(account, input, { source = 'user', reason = null, followId = null, notifyChat = null, closeOf = null, inTx = null } = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  if (await stops.isStopped('auto_trading')) no('Automatic trading is paused by RektBull for now. You can still trade on the Perps page yourself.', 503, 'stopped');
  const g = await activeGrant(account.id);
  if (!g) no('There is no active automatic-trading grant for this account. Approve RektBull\'s agent on the Perps page first.', 409, 'no_grant');
  const coin = String(input?.coin || '');
  if (!COIN.test(coin)) no('coin must be a market name, such as BTC.', 400, 'bad_request');
  const side = input?.side;
  if (!['long', 'short', 'close'].includes(side)) no('side must be long, short or close.', 400, 'bad_request');
  if (side !== 'close' && g.markets && !g.markets.includes(coin)) no(`Your grant only covers ${g.markets.join(', ')}.`, 422, 'market_not_allowed');
  let size = null; let lev = null; let sl = null; let tp = null;
  if (side !== 'close') {
    // Read only for an open: a close needs nothing of the market here, so a market read that fails never keeps one from
    // being queued (HL2-3).
    const m = await markets.market(coin);
    if (!g.terms) no('Sign your automatic-trading terms on the Perps page first (once): RektBull\'s signing service checks every order against them.', 409, 'no_terms');
    const q = rules.quick(m);
    if (q.closed) no(`Automatic trading doesn't open positions in ${coin}: ${q.closed}.`, 422, 'market_not_deep');
    let missing = q.needs.filter(n => !g.opt_ins?.[n]);
    // The quick verdict reads only open interest and the last 24 hours: the full check (a market's first-week floor, its
    // average over the days it's been listed) may find it isn't thin after all.
    if (missing.length) missing = (await rules.assess(m, { side, optIns: g.opt_ins || {} })).needs.filter(n => missing.includes(n));
    if (missing.length) no(`Automatic trading opens positions in ${coin} only for users who opted into ${missing.map(n => rules.OPT_INS[n].label.toLowerCase()).join(' and ')} (open interest $${Math.round(m.open_interest_usd || 0).toLocaleString('en-US')}, 24-hour volume $${Math.round(m.day_volume_usd || 0).toLocaleString('en-US')}).`, 422, 'needs_opt_in');
    size = Number(input.size_usd);
    if (!(size >= MIN_ORDER_USD)) no(`size_usd must be at least $${MIN_ORDER_USD}, Hyperliquid's smallest order.`, 400, 'bad_request');
    if (size > Number(g.max_trade_usd)) no(`$${size} is over your per-trade amount of $${Number(g.max_trade_usd)}.`, 422, 'over_trade_limit');
    lev = Number(input.leverage ?? 1);
    const cap = Math.min(g.max_leverage, m.max_leverage || 1);
    if (!(Number.isInteger(lev) && lev >= 1 && lev <= cap)) no(`leverage must be a whole number from 1 to ${cap} (your grant's cap and ${coin}'s).`, 422, 'over_leverage');
    if (input.stop_loss_pct !== undefined && input.stop_loss_pct !== null) {
      sl = Number(input.stop_loss_pct);
      if (!(sl >= 0.5 && sl < 100 / lev)) no(`stop_loss_pct must be at least 0.5 and under ${Math.floor(10000 / lev) / 100} at ${lev}x (a stop past that would trigger after liquidation).`, 400, 'bad_request');
    }
    if (input.take_profit_pct !== undefined && input.take_profit_pct !== null) {
      tp = Number(input.take_profit_pct);
      if (!(tp >= 0.5 && tp <= 500)) no('take_profit_pct must be 0.5 to 500.', 400, 'bad_request');
    }
  }
  // The 24-hour check and the insert under one lock per account: the web API, Telegram and copy trading queue from
  // separate processes, and two checks made side by side would both pass (audit B, finding 3).
  const row = await db.tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock($1, $2)', [ACCOUNT_LOCK_ID, Number(account.id)]);
    // inTx (copy trading): the read's lease fenced before the insert, and its copy's record after, in this transaction.
    if (inTx?.before) await inTx.before(c);
    if (side !== 'close') {
      const used = await usedToday(account.id, { client: c });
      if (used + size > Number(g.max_day_usd)) no(`That would open $${used + size} in 24 hours, over your $${Number(g.max_day_usd)} a day.`, 422, 'over_day_limit');
    }
    const { rows } = await c.query(
      `INSERT INTO hl_auto_intents (id, account_id, grant_id, coin, side, size_usd, leverage, stop_loss_pct, take_profit_pct, source, reason, follow_id, notify_chat, close_of)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
      [crypto.randomUUID(), account.id, g.id, coin, side, size, lev, sl, tp, source === 'agent' ? 'agent' : 'user', reason ? String(reason).slice(0, 500) : null, followId, notifyChat, side === 'close' ? closeOf : null],
    );
    if (inTx?.after) await inTx.after(c, rows[0]);
    return rows[0];
  });
  return presentIntent(row);
}

/* ── the fee on each order ── */

/** Did RektBull decide this trade (the AI's, copy trading's), not the user? Only those carry RektBull's higher fees. */
const decided = intent => intent.source === 'agent';

/**
 * The builder field for an automatic order (null for none):
 *   - an order the user queued: their own rate (0.025%), on a close only where it's approved;
 *   - one RektBull decided: 0.05% to open; to close, 0.10% at a profit (by Hyperliquid's own unrealized profit and loss
 *     when the close is sent), nothing at a loss, and never more than the account has approved.
 */
function feeFor(intent, { close, pos = null, approved = Infinity }) {
  const own = relay.builder();
  if (!own) return null;
  if (!decided(intent)) return !close || approved >= own.f ? own : null;
  if (!close) return relay.autoBuilder();
  const profit = Number(pos?.unrealized_pnl_usd) > 0;
  if (!profit) return null;
  const pc = relay.profitCloseBuilder();
  return approved >= pc.f ? pc : approved >= relay.autoBuilder().f ? relay.autoBuilder() : approved >= own.f ? own : null;
}

/* ── sending ── */

async function fail(intent, message) {
  await db.query(`UPDATE hl_auto_intents SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [intent.id, message]);
  logger.info('automatic perps order refused', { intent: intent.id, reason: message });
  await finished(intent.id);
}

/**
 * The order was sent, but its answer was lost: it may have filled. It counts at its full amount until reconcile() reads
 * it from Hyperliquid by its client id (audit B, finding 4).
 */
async function unknown(intent, message, results = []) {
  // The copy's stop-loss and take-profit, when they were placed, are kept, so its close can still cancel them. The main
  // order's own answer isn't: settle() records what it filled, from Hyperliquid, so it's never counted twice.
  const exits = results.filter(x => x.exit);
  await db.query(`UPDATE hl_auto_intents SET status = 'unknown', error = $2, result = $3, finished_at = now() WHERE id = $1`,
    [intent.id, `${message} It may have filled: RektBull is checking with Hyperliquid, and counts it at its full amount until then. Check your positions on the Perps page.`, exits.length ? JSON.stringify(exits) : null]);
  logger.warn('automatic perps order outcome unknown', { intent: intent.id, reason: message });
  await finished(intent.id);
}

/**
 * A copy's close that can't be sized yet: back in the queue, to be tried again on a later pass. tried_at puts it behind
 * orders not yet tried, so closes that wait never hold up the rest of the queue.
 */
async function later(intent, why) {
  await db.query(`UPDATE hl_auto_intents SET status = 'queued', error = $2, tried_at = now() WHERE id = $1 AND status = 'sending'`, [intent.id, why]);
}

/**
 * A copy's close that took only part of the copy: another is queued for the rest (sized again from what's left), up to
 * COPY_CLOSE_TRIES in all. Returns what the user is told.
 */
async function closeRest(intent, what, q = db) { // q: the transaction that records the close, so both or neither land
  const { rows: [{ n }] } = await q.query(`SELECT count(*)::int AS n FROM hl_auto_intents WHERE close_of = $1 AND side = 'close'`, [intent.close_of]);
  if (n >= COPY_CLOSE_TRIES) return `${what}, after ${n} tries. Close the rest on the Perps page; the copy's stop-loss stays on it until then.`;
  await q.query(
    `INSERT INTO hl_auto_intents (id, account_id, grant_id, coin, side, size_usd, leverage, source, reason, follow_id, close_of)
     SELECT $2, account_id, grant_id, coin, 'close', size_usd, leverage, source, reason, follow_id, close_of FROM hl_auto_intents WHERE id = $1`,
    [intent.id, crypto.randomUUID()]);
  return `${what}: the rest is being closed next.`;
}

/** Ends a grant whose agent Hyperliquid no longer lists for the account, and cancels what it had queued. */
/** The grant's key (agentKeys.signerFor); a key disabled in KMS ends the grant. */
async function grantSigner(g) {
  try {
    return await keys.signerFor(g);
  } catch (err) {
    if (err.code === 'agent_key_disabled') await endGrant(g, err.message.replace(/\.$/, ''));
    throw err;
  }
}

async function endGrant(g, why) {
  await db.query(`UPDATE hl_auto_grants SET status = 'revoked', ended_at = now() WHERE id = $1 AND status = 'active'`, [g.id]);
  await db.query(`UPDATE hl_auto_intents SET status = 'cancelled', error = $2, finished_at = now() WHERE grant_id = $1 AND status = 'queued'`, [g.id, `Cancelled: ${why}. Nothing was sent.`]);
  logger.warn('automatic perps grant ended', { grant: g.id, why });
}

/**
 * What a copy's close may close: at most what the copy itself filled, on its side, and nothing once its own stop-loss
 * or take-profit has filled (audit B, finding 2). { size, exits } in coins, with the copy's stop-loss and take-profit
 * still resting (cancelled once the copy is closed), or { none: reason } when there's nothing to close. A copy whose
 * answer was lost is read from Hyperliquid first: its close is sized from what it filled, never from what it asked for.
 */
async function copiedSize(intent, pos, wallet) {
  let { rows: [open] } = await db.query('SELECT * FROM hl_auto_intents WHERE id = $1 AND account_id = $2', [intent.close_of, intent.account_id]);
  if (!open || open.side === 'close') return { none: 'the copy it closes isn\'t known' };
  if (pos.side !== open.side) return { none: `your ${intent.coin} position is a ${pos.side}, and the copy was a ${open.side}: copying didn't open it` };
  if (open.status === 'unknown') {
    open = await settle({ ...open, wallet }, { neverPlacedAfterMs: NEVER_PLACED_MS });
    if (open.status === 'unknown') return { wait: `what the copy filled can't be read from Hyperliquid yet (${open.why || 'it isn\'t settled'})` };
  }
  if (open.status !== 'done') return { none: 'the copy never opened' };
  const copied = filledOf(open.result);
  if (!(copied > 0)) return { none: 'the copy never filled' };
  // What earlier closes of this copy already took (one that only partly filled is followed by another).
  const { rows: before } = await db.query(`SELECT status, result FROM hl_auto_intents WHERE close_of = $1 AND side = 'close' AND id <> $2 AND status IN ('sending', 'unknown', 'done')`, [open.id, intent.id]);
  if (before.some(b => b.status !== 'done')) return { wait: 'an earlier close of this copy is still being read back' };
  const size = copied - before.reduce((a, b) => a + filledOf(b.result), 0);
  if (!(size > copied * 1e-9)) return { none: 'the copy is already closed' };
  const results = Array.isArray(open.result) ? open.result : [];
  const exits = [];
  let closedByExit = false;
  let triggered = false;
  const seen = [];
  for (const x of results.filter(r => r.exit && r.oid)) seen.push({ oid: Number(x.oid), st: await hl.info({ type: 'orderStatus', user: wallet, oid: x.oid }) });
  seen.push(...await unrecordedExits(open, wallet)); // one placed late whose answer was lost (restoreExits)
  for (const { oid, st } of seen) { // its stop-loss and take-profit
    if (st?.order?.status === 'filled') closedByExit = true;
    if (st?.order?.status === 'triggered') triggered = true;
    if (st?.order?.status === 'open') exits.push(oid);
  }
  // One that has triggered is an order now, not yet filled (it may fill only in part, or not at all): until it settles,
  // nothing is sent and the other still rests, so the copy is never left without its stop-loss.
  if (triggered && !closedByExit) return { wait: 'the copy\'s stop-loss or take-profit has triggered and hasn\'t settled yet' };
  // Closed already by one of its exits: nothing is sent, and the other, if it still rests, is cancelled, so it can't
  // close the user's own position later.
  if (closedByExit) return { none: 'the copy was already closed by its own stop-loss or take-profit', exits };
  // Something else reduced the position since the copy opened (the user, or a liquidation): that counts as closing the
  // copy first (OPEN_ITEMS 9), so what's left to close is only what copying opened and nothing else closed. What the
  // user opened since is never closed, and a copy closed in full by hand closes nothing.
  const ours = new Set([...seen.map(x => x.oid), ...before.flatMap(b => (Array.isArray(b.result) ? b.result : []).filter(x => x.filled && x.oid).map(x => Number(x.oid)))]);
  // Counted from the copy's own first fill, not from when it was queued: what the user traded before it filled was their
  // own position's, not the copy's (#215 review). Its fills are among those read; if they aren't, from the queue.
  const queued = new Date(open.created_at).getTime();
  const fills = await fillsSince(wallet, queued);
  const entry = Number(results.find(x => !x.exit && x.oid)?.oid || 0);
  const filledAt = Math.min(...fills.filter(f => entry && Number(f.oid) === entry).map(f => Number(f.time)).filter(n => n > 0));
  const since = Number.isFinite(filledAt) ? filledAt : queued;
  const reducing = open.side === 'long' ? 'A' : 'B';
  const byHand = fills.filter(f => f.coin === intent.coin && f.side === reducing && Number(f.time) >= since && !ours.has(Number(f.oid)))
    .reduce((a, f) => a + (Number(f.sz) || 0), 0);
  const left = size - byHand;
  if (!(left > copied * 1e-9)) {
    return { none: `your ${intent.coin} position was reduced outside copying since the copy opened, by at least what copying opened, so what's held now is your own: close it on the Perps page if you want to`, exits };
  }
  return { size: Math.min(pos.size, left), exits };
}

/**
 * The wallet's fills since `since` (ms), oldest first, all of them (Hyperliquid's userFillsByTime gives at most 2000 a
 * read, from the 10,000 most recent): one that can't be read in full throws, so nothing is sized from part of them.
 */
async function fillsSince(wallet, since) {
  const all = [];
  const seen = new Set();
  let from = since;
  for (let page = 0; page < 5; page++) {
    const got = await hl.info({ type: 'userFillsByTime', user: wallet, startTime: from, aggregateByTime: false }, { ttl: 0 });
    if (!Array.isArray(got)) throw new Error('your fills couldn\'t be read');
    // The next read starts at the last one's last millisecond (startTime is inclusive), so fills that share it aren't
    // skipped; those already read are counted once (#215 review).
    for (const f of got) { const k = `${f.tid}:${f.oid}:${f.time}`; if (!seen.has(k)) { seen.add(k); all.push(f); } }
    if (got.length < 2000) return all;
    const last = Math.max(...got.map(f => Number(f.time)));
    if (!(last > from)) throw new Error('your fills couldn\'t be read in full (a full read all in one millisecond)');
    from = last;
  }
  throw new Error('you have more fills since the copy opened than RektBull reads at once');
}

/**
 * What an order whose answer was lost filled, from the user's own fills on Hyperliquid (the fills carry the order's
 * id): { size, usd }, or null when its fills aren't all there yet.
 */
async function fillsOf(wallet, oid, filledSz) {
  const fills = (await hl.info({ type: 'userFills', user: wallet }, { ttl: 0 }) || []).filter(f => Number(f.oid) === Number(oid));
  const size = fills.reduce((s, f) => s + Number(f.sz), 0);
  const usd = fills.reduce((s, f) => s + Number(f.sz) * Number(f.px), 0);
  if (!(size > 0) || Math.abs(size - filledSz) > filledSz * 1e-6 || !(usd > 0)) return null;
  return { size, usd };
}

/**
 * Reads one order whose answer was lost from Hyperliquid, by the client id it was sent with, and records what it did:
 * the row as it is now, with `why` when it's still unknown. Hyperliquid's own fills give what it paid or got (a sale can
 * fill above its limit). One Hyperliquid has never seen neverPlacedAfterMs after it was signed never will be: each
 * carried an expiresAfter 30 seconds on.
 */
async function settle(r, { neverPlacedAfterMs }) {
  const still = why => ({ ...r, why });
  const st = await hl.info({ type: 'orderStatus', user: r.wallet, oid: cloidOf(r) }, { ttl: 0 });
  if (st?.status === 'unknownOid') {
    if (Date.now() - new Date(r.finished_at).getTime() < neverPlacedAfterMs) return still('Hyperliquid doesn\'t show it yet');
    const { rows: [u] } = await db.query(`UPDATE hl_auto_intents SET status = 'failed', filled_usd = 0, error = 'Hyperliquid has no record of this order: it was never placed.' WHERE id = $1 AND status = 'unknown' RETURNING *`, [r.id]);
    return u || (await db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [r.id])).rows[0];
  }
  const o = st?.order?.order;
  if (!o || ['open', 'triggered'].includes(st.order.status)) return still('it isn\'t settled yet');
  const filledSz = Math.max(0, Number(o.origSz) - Number(o.sz));
  if (!Number.isFinite(filledSz)) return still('Hyperliquid\'s answer about it couldn\'t be read');
  let usd = 0;
  let avgPx = null;
  if (filledSz > 0) {
    const f = await fillsOf(r.wallet, o.oid, filledSz);
    if (!f) return still('its fills aren\'t all on Hyperliquid yet');
    usd = Math.round(f.usd * 100) / 100;
    avgPx = f.usd / f.size;
  }
  // An open that filled with exits still to place: the next passes place them (restoreExits), reading back by client id
  // any whose answer was lost too.
  const due = filledSz > 0 && r.side !== 'close' && missingExits(r, Array.isArray(r.result) ? r.result : []).length > 0;
  const note = due ? ` It filled; ${EXITS_PENDING.charAt(0).toLowerCase()}${EXITS_PENDING.slice(1)}` : '';
  // A copy's close that filled in full: its copy's exits are to be cancelled (afterCopyClosed, below). That's recorded
  // with the close itself, so the next passes (retryCancels) look for them and cancel them if the service stops first.
  const closed = (!!r.close_of || !!coversOf(r.result)) && filledSz > 0 && Number(o.sz) === 0; // a direct close's too (HL2-1)
  const recorded = [{ reconciled: true, status: st.order.status, filled: filledSz > 0, size: filledSz, avg_px: avgPx, oid: o.oid }];
  if (closed) recorded.push({ exit: true, not_cancelled: [], recheck: true, close_cleanup: true });
  // Recorded together with the close of the rest, when only part of a copy closed (its exits kept): both or neither.
  const u = await db.tx(async c => {
    const { rows: [d] } = await c.query(`UPDATE hl_auto_intents SET status = 'done', filled_usd = $2, result = COALESCE(result, '[]'::jsonb) || $3::jsonb, error = $4,
        exits_missing_since = CASE WHEN $5 THEN now() END WHERE id = $1 AND status = 'unknown' RETURNING *`,
      [r.id, usd, JSON.stringify(recorded), `Its answer was lost; Hyperliquid shows it ${st.order.status}.${note}${closed ? ` ${cancelPending(r.coin)}` : ''}`, due || closed]);
    if (!d || !r.close_of || !(Number(o.sz) > 0)) return d;
    const w = await closeRest(d, `Hyperliquid closed ${filledSz} of the copy's ${o.origSz} ${r.coin}`, c);
    return (await c.query('UPDATE hl_auto_intents SET error = $2 WHERE id = $1 RETURNING *', [d.id, `${d.error} ${w}`])).rows[0];
  });
  // A copy's close that filled in full, read back here: its copy's stop-loss and take-profit are cancelled now, as
  // execute() does when the answer comes back.
  if (u && closed) return afterCopyClosed(u, r.wallet);
  return u || (await db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [r.id])).rows[0];
}

/**
 * Why RektBull may not sign for a grant now, outside a queued order (a read-back's cancels): the grant has ended (the
 * user stopped automatic trading, or it lapsed) or automatic trading is paused by RektBull. Null when it may.
 */
async function mayNotSign(grantId) {
  const { rows: [g] } = await db.query(`SELECT 1 FROM hl_auto_grants WHERE id = $1 AND status = 'active' AND valid_until > now()`, [grantId]);
  if (!g) return 'automatic trading has ended for this account';
  if (await stops.isStopped('auto_trading')) return 'automatic trading is paused by RektBull';
  return null;
}

/**
 * A copy's close that sends nothing (no copy left to close), whose copy's exits are to be cancelled: failed, with a note
 * that they're being cancelled and the marker the next passes (retryCancels) look for, in one write; then cancelled as
 * after a close (afterCopyClosed). The Telegram chat it came from hears how it ended.
 */
async function failClosed(intent, message, wallet) {
  const { rows: [row] } = await db.query(`UPDATE hl_auto_intents SET status = 'failed', error = $2, finished_at = now(),
      result = COALESCE(result, '[]'::jsonb) || $3::jsonb, exits_missing_since = now() WHERE id = $1 RETURNING *`,
    [intent.id, `${message} ${cancelPending(intent.coin)}`, JSON.stringify([{ exit: true, not_cancelled: [], recheck: true, close_cleanup: true }])]);
  logger.info('automatic perps order refused', { intent: intent.id, reason: message });
  try {
    await afterCopyClosed(row, wallet);
  } catch (err) { // the note stays, and the next passes look for them again
    logger.error('copy\'s exits not looked for after its close', { intent: intent.id, error: err.message });
  }
  await finished(intent.id);
}

/** A copy's close read back as filled: cancels the copy's resting exits, and records a warning when one can't be. */
async function afterCopyClosed(row, wallet) {
  const { rows: [open] } = row.close_of ? await db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [row.close_of]) : { rows: [] };
  const exits = [];
  for (const x of (Array.isArray(open?.result) ? open.result : []).filter(e => e.exit && e.oid)) {
    // One that can't be read is taken as still resting: cancelling is safe, and a cancel that fails warns the user.
    const st = await hl.info({ type: 'orderStatus', user: wallet, oid: x.oid }, { ttl: 0 }).catch(() => null);
    if (!st?.order || st.order.status === 'open') exits.push(Number(x.oid));
  }
  const results = [];
  let warning;
  // A read-back records the cleanup with the close (settle): done here, unless something below is left to retry.
  const pending = recheckDue(row.result);
  try {
    if (open) for (const { oid, st } of await unrecordedExits(open, wallet)) if (st.order.status === 'open') exits.push(oid);
    if (!row.close_of) exits.push(...await directExits(row, wallet)); // a direct close's (HL2-1)
    if (pending) results.push({ exit: true, rechecked: true });
  } catch (err) { // looked for again by the next passes (retryCancels), and cancelled if it rests
    results.push({ exit: true, not_cancelled: [], recheck: true, error: err.message });
    warning = cancelLeftWarning(row.coin, !row.close_of);
  }
  if (!exits.length && !results.length) return row;
  if (exits.length) {
    try {
      // Nothing is signed once the user has stopped automatic trading or RektBull has paused it: the user is told instead.
      const why = await mayNotSign(row.grant_id);
      if (why) throw new Error(why);
      const { rows: [g] } = await db.query('SELECT * FROM hl_auto_grants WHERE id = $1', [row.grant_id]);
      const signer = await grantSigner(g); // the grant's own key: refused once the grant has ended
      // Nothing is signed unless Hyperliquid shows the grant's key approved by this account, as before any order.
      const agent = await agentApproved(g);
      if (!agent.ok) {
        if (!agent.unknown) await endGrant(g, agent.why); // as before an order: a definite answer ends the grant
        throw new Error(agent.why);
      }
      const m = await markets.market(row.coin, { ms: 0 });
      warning = (await cancelExits(exits, m.asset, row, g, signer, results)) || warning;
    } catch (err) {
      results.push({ exit: true, not_cancelled: exits, error: err.message });
      warning = cancelLeftWarning(row.coin, !row.close_of);
    }
  }
  // A read-back's note that the cancel is under way (settle) gives way to how it went.
  if (pending) warning = swapPending(row, warning || '') ?? warning;
  else if (warning && row.error) warning = `${row.error} ${warning}`; // kept with what the close says
  // One left resting is cancelled by the next passes (restoreExits), once signing is allowed again.
  const { rows: [u] } = await db.query(`UPDATE hl_auto_intents SET result = COALESCE(result, '[]'::jsonb) || $2::jsonb, error = COALESCE($3, error),
      exits_missing_since = CASE WHEN $4 THEN now() WHEN $5 THEN NULL ELSE exits_missing_since END WHERE id = $1 RETURNING *`,
    [row.id, JSON.stringify(results), warning, cancelLeft(results), pending]);
  return u;
}

/** Orders whose answer was lost, read back from Hyperliquid once their expiresAfter has long passed. */
async function reconcile() {
  const { rows } = await db.query(
    `SELECT i.*, g.wallet FROM hl_auto_intents i JOIN hl_auto_grants g ON g.id = i.grant_id
     WHERE i.status = 'unknown' AND i.finished_at < now() - make_interval(secs => $1) ORDER BY random() LIMIT 10`, [RECONCILE_AFTER_MS / 1000]);
  // In random order: ten that can't be read yet never hold up the rest.
  for (const r of rows) {
    try {
      await settle(r, { neverPlacedAfterMs: RECONCILE_AFTER_MS });
    } catch (err) {
      logger.warn('automatic perps order not reconciled yet', { intent: r.id, error: err.message });
    }
  }
}

/**
 * Cancelled orders asked for from Telegram, however they were cancelled (the user's stop or a replacement approval, a
 * grant ended, RektBull's pause, the owner's shred or reshred, none of which can reach Telegram themselves): each is
 * told to its chat once (marked first, so a run that stops never tells it twice), so a close the chat asked for never
 * goes unanswered while the position stays open. A job of its own (`hl_telegram_cancelled`, src/server.js), never
 * inside the trade pass: a slow Telegram never holds up orders or protection. Only cancellations of the last hour are
 * told; older ones are marked without a message, and telegram/perps.js sends only to a chat still linked to the account.
 * A message Telegram doesn't take is tried again next run (a timed-out one may then arrive twice).
 */
async function notifyCancelled() {
  await db.query(
    `UPDATE hl_auto_intents SET cancel_notified_at = now()
     WHERE status = 'cancelled' AND notify_chat IS NOT NULL AND cancel_notified_at IS NULL AND finished_at <= now() - interval '1 hour'`);
  // One at a time, each marked just before its message: a run that stops loses at most the one it was sending (which
  // may have reached Telegram), never the rest. One Telegram didn't take is unmarked, for the next run (within the hour),
  // and goes behind every one not yet tried, so a chat Telegram keeps refusing never holds up anyone else's.
  const start = new Date();
  for (let n = 0; n < 20; n++) {
    const { rows: [row] } = await db.query(
      `UPDATE hl_auto_intents SET cancel_notified_at = now() WHERE id = (
         SELECT id FROM hl_auto_intents WHERE status = 'cancelled' AND notify_chat IS NOT NULL AND cancel_notified_at IS NULL
           AND (cancel_notify_failed_at IS NULL OR cancel_notify_failed_at < $1)
         ORDER BY cancel_notify_failed_at NULLS FIRST, finished_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [start]);
    if (!row) return;
    const sent = await require('../telegram/perps').notify(row).catch(err => { logger.warn('telegram cancellation not sent', { intent: row.id, error: err.message }); return false; });
    if (!sent) await db.query('UPDATE hl_auto_intents SET cancel_notified_at = NULL, cancel_notify_failed_at = clock_timestamp() WHERE id = $1', [row.id]);
  }
}

/** An order asked for from Telegram: its result goes back to that chat (telegram/perps.js). */
async function finished(id) {
  const { rows: [row] } = await db.query('SELECT * FROM hl_auto_intents WHERE id = $1 AND notify_chat IS NOT NULL', [id]);
  if (row) await require('../telegram/perps').notify(row).catch(err => logger.warn('telegram result not sent', { error: err.message }));
}

async function send(payload) {
  const answer = await hl.exchange(payload);
  if (answer?.status !== 'ok') no(`Hyperliquid refused it: ${typeof answer?.response === 'string' ? answer.response : 'no reason given'}`, 422, 'hyperliquid_refused');
  return relay.summarize(answer) || [];
}

const band = () => env.hlAutoPriceBandBps / 10000;
/** A trigger price `pct` percent away from `ref`, up or down, on Hyperliquid's tick. */
const triggerAt = (ref, pct, up, szDecimals) => H.formatPrice(ref * (1 + (up ? 1 : -1) * pct / 100), szDecimals);

const LIQ_READ_MS = 3000;
/** A position's liquidation price as Hyperliquid shows it, or null: unread (failed, or slower than LIQ_READ_MS), or none. */
async function liqOf(wallet, coin) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), LIQ_READ_MS); });
  try {
    return await Promise.race([markets.account(wallet, { ms: 0 }).then(a => a?.positions?.find(p => p.coin === coin)?.liquidation_px ?? null, () => null), late]);
  } finally { clearTimeout(timer); }
}

/**
 * An open's stop-loss and take-profit (those of `kinds` it asked for): reduce-only market triggers, so they can only close
 * what was opened, at its fill price (avgPx) and size (sz, formatted), each with its own client id (exitCloid).
 */
function exitOrders(intent, m, avgPx, sz, kinds = EXIT_KINDS(intent), { liq = null, notes = [] } = {}) {
  const isBuy = intent.side === 'long';
  return kinds.map(kind => {
    let t = triggerAt(avgPx, Number(kind === 'sl' ? intent.stop_loss_pct : intent.take_profit_pct), kind === 'sl' ? !isBuy : isBuy, m.sz_decimals);
    // A stop-loss the position's liquidation (at liq, as Hyperliquid shows it) would always come before is brought in to
    // just inside it (AS2-4); `notes` gets what the user is told.
    const inside = kind === 'sl' ? liqStop.stopInside(t, { entry: avgPx, liq, long: isBuy }) : null;
    if (inside !== null) {
      // Rounded towards the entry, and placed only strictly inside the liquidation: with no tick between them, as asked,
      // and the user told so (#264 review).
      const asked = t;
      // Towards the entry first; if that lands on it, the other way, if that's still inside the liquidation.
      const fits = px => liqStop.inside(px, { entry: avgPx, liq, long: isBuy });
      const brought = [H.formatPrice(inside, m.sz_decimals, isBuy ? 'up' : 'down'), H.formatPrice(inside, m.sz_decimals, isBuy ? 'down' : 'up')].find(fits);
      const mark = Number(m.mark_px);
      if (brought && mark > 0 && liqStop.firesAt(brought, mark, isBuy) && !liqStop.firesAt(asked, mark, isBuy)) {
        // Brought in past the mark it would trigger at once, where the one asked for still waits: placed as asked, so
        // the position keeps a stop, and the user told (#264 review 8).
        notes.push(liqStop.markPast(asked, brought, mark, liq, isBuy));
      } else if (brought) {
        t = brought;
        notes.push(liqStop.broughtIn(asked, t, liq, isBuy));
      } else notes.push(liqStop.noRoom(asked, liq, isBuy));
    }
    return H.orderWire({ asset: m.asset, isBuy: !isBuy, px: H.slippagePrice(Number(t), !isBuy, 0.1, m.sz_decimals), sz, reduceOnly: true, trigger: { triggerPx: t, isMarket: true, tpsl: kind }, cloid: exitCloid(intent, kind) });
  });
}

/**
 * Signs and sends an open's exits, each answer added to `results` as it comes (tagged exit, and sl or tp). On a trade
 * RektBull decided, the take-profit closes at a profit and carries that fee, sent on its own; the stop-loss nothing.
 */
async function sendExits(exits, intent, g, signer, results, extra = {}) {
  const groups = decided(intent)
    ? [[exits.filter(o => o.t.trigger.tpsl === 'sl'), null], [exits.filter(o => o.t.trigger.tpsl === 'tp'), relay.profitCloseBuilder()]]
    : [[exits, null]];
  for (const [orders, builder] of groups) {
    if (!orders.length) continue;
    const answers = await send(await signed(H.orderAction(orders, { builder }), intent, g, signer));
    results.push(...answers.map((x, i) => ({ ...x, exit: true, tpsl: orders[i]?.t.trigger.tpsl, ...extra })));
  }
}

/** The note of a brought-in stop-loss Hyperliquid confirmed (an order id), recorded on it (liq_note); or null. */
function slNote(results, notes) {
  const sl = results.find(x => x.exit && x.tpsl === 'sl' && x.oid);
  if (!sl || !notes.length) return null;
  sl.liq_note = notes.join(' ');
  return sl.liq_note;
}

/** The exits an open asked for that its results don't show placed (by Hyperliquid's answer with an order id). */
const missingExits = (intent, results) => EXIT_KINDS(intent).filter(k => !results.some(x => x.exit && x.oid && x.tpsl === k));
const filledOf = rs => (Array.isArray(rs) ? rs : []).filter(x => x.filled && !x.exit).reduce((s, x) => s + Number(x.size), 0);

/**
 * An open's exits Hyperliquid has that its results don't record (sent, and its answer lost): found by client id, so a
 * copy's close cancels them too. [{ oid, st }] of those Hyperliquid shows. Throws when one can't be read: never taken as
 * "none there" (one left resting could close the user's own position later).
 */
async function unrecordedExits(open, wallet) {
  const out = [];
  for (const k of missingExits(open, Array.isArray(open.result) ? open.result : [])) {
    const st = await hl.info({ type: 'orderStatus', user: wallet, oid: exitCloid(open, k) }, { ttl: 0 });
    if (st?.status === 'unknownOid') continue;
    if (!st?.order?.order?.oid) throw new Error(`its ${EXIT_NAME[k]}'s status couldn't be read from Hyperliquid`);
    out.push({ oid: Number(st.order.order.oid), st });
  }
  return out;
}
/** What a direct close covers (HL2-1): { side, size, before } recorded on it before it's sent, or null. */
const coversOf = result => (Array.isArray(result) ? result : []).find(x => x.exit && x.covers)?.covers || null;

/**
 * A direct close's leftovers (HL2-1): the stop-losses and take-profits still resting of the automatic opens it closed,
 * the user's own and the ones RektBull decided (copies' too), on that coin and side, filled before the position it
 * closed was read, for the same wallet. Placed at those opens' sizes and prices and reduce-only, left resting they
 * could close part of a position the user opens later. Read from Hyperliquid's open orders, once: those recorded by
 * order id, and any placed with its answer lost by its client id. [oid]. Throws when they can't be read: never taken
 * as "none there".
 */
async function directExits(close, wallet) {
  const covers = coversOf(close.result);
  if (!covers) return [];
  const { rows: opens } = await db.query(
    // Every one of them, however many (#271 review): only those that had exits, and only what finding them needs.
    `SELECT i.id, i.result, i.stop_loss_pct, i.take_profit_pct FROM hl_auto_intents i JOIN hl_auto_grants g ON g.id = i.grant_id
     WHERE i.account_id = $1 AND i.coin = $2 AND i.side = $3 AND i.status = 'done' AND g.wallet = $4
       AND i.finished_at < $5::timestamptz
       AND (i.stop_loss_pct IS NOT NULL OR i.take_profit_pct IS NOT NULL OR jsonb_path_exists(i.result, '$[*] ? (@.exit == true)'))`,
    [close.account_id, close.coin, covers.side, wallet, covers.before]);
  const oids = new Set(); const cloids = new Set();
  for (const o of opens) {
    for (const x of (Array.isArray(o.result) ? o.result : []).filter(e => e.exit && e.oid)) oids.add(Number(x.oid));
    for (const k of EXIT_KINDS(o)) cloids.add(exitCloid(o, k).toLowerCase());
  }
  if (!oids.size && !cloids.size) return [];
  const dex = rules.parts(close.coin).dex;
  const open = await hl.info({ type: 'frontendOpenOrders', user: wallet, ...(dex ? { dex } : {}) }, { ttl: 0 });
  if (!Array.isArray(open)) throw new Error('your open orders couldn\'t be read from Hyperliquid');
  return [...new Set(open.filter(o => oids.has(Number(o.oid)) || (o.cloid && cloids.has(String(o.cloid).toLowerCase()))).map(o => Number(o.oid)))];
}

const EXITS_PENDING = 'Its stop-loss or take-profit isn\'t placed yet: RektBull is placing it, and says so here if it can\'t.';
const EXIT_NAME = { sl: 'stop-loss', tp: 'take-profit' };
const names = kinds => kinds.map(k => EXIT_NAME[k]).join(' and ');

/**
 * Opens that filled without all their stop-loss and take-profit (exits_missing_since): places what's missing, once any
 * signed before are past their expiresAfter, so one Hyperliquid took is read back by its client id and never sent twice.
 * RektBull's pause doesn't hold this up (it only adds protection: reduce-only orders); it stops, and tells the user, when
 * the grant ends, the position (or the copy) is closed, the price has passed a trigger, or after EXITS_GIVE_UP_MS.
 */
async function restoreExits() {
  const { rows } = await db.query(
    `SELECT i.* FROM hl_auto_intents i WHERE i.status IN ('done', 'failed') AND i.exits_missing_since IS NOT NULL
       AND i.exits_missing_since < now() - make_interval(secs => $1) ORDER BY random() LIMIT 10`, [EXITS_RETRY_AFTER_MS / 1000]);
  // In random order: ten that can't be placed yet never hold up the rest.
  for (const r of rows) {
    try {
      await restoreExitsOf(r);
    } catch (err) {
      logger.warn('automatic perps exits not placed yet', { intent: r.id, error: err.message });
    }
  }
}

/**
 * Records a recovery pass (restoreExits): what it did, a new note for the user (null keeps the last), and whether it's
 * finished. A new note also goes to the Telegram chat the order came from, if any: the order shows done, so the user
 * would otherwise not hear that its stop-loss or take-profit wasn't placed or cancelled.
 */
async function recordExits(r, results, message, done) {
  await db.query(
    `UPDATE hl_auto_intents SET result = COALESCE(result, '[]'::jsonb) || $2::jsonb, error = COALESCE($3, error),
       exits_missing_since = CASE WHEN $4 THEN NULL ELSE exits_missing_since END WHERE id = $1 AND exits_missing_since IS NOT NULL`,
    [r.id, JSON.stringify(results), message, done]);
  if (message && message !== r.error) await finished(r.id);
}

async function restoreExitsOf(r) {
  if (r.side === 'close') return retryCancels(r);
  const past = Array.isArray(r.result) ? r.result : [];
  const results = [];
  const record = (done, message) => recordExits(r, results, message, done);
  const finish = message => record(true, message);
  const due = missingExits(r, past);
  const left = (kinds, why) => `The position opened, but its ${names(kinds)} couldn't be placed: ${why}. Set ${kinds.length > 1 ? 'them' : 'it'} on the Perps page.`;
  const { rows: [g] } = await db.query('SELECT * FROM hl_auto_grants WHERE id = $1', [r.grant_id]);
  // Stopping here hands the exits back to the user: first, without signing anything, one sent before whose answer was
  // lost is looked for by its client id, so the user isn't told to set one Hyperliquid holds (or told when it can't say).
  const handBack = async say => {
    const live = [];
    const unread = [];
    for (const k of due) {
      const st = g ? await hl.info({ type: 'orderStatus', user: g.wallet, oid: exitCloid(r, k) }, { ttl: 0 }).catch(() => null) : null;
      if (st?.status === 'unknownOid') continue;
      if (!st?.order?.order) { unread.push(k); continue; }
      if (['open', 'triggered', 'filled'].includes(st.order.status)) {
        live.push(k);
        results.push({ exit: true, tpsl: k, oid: st.order.order.oid, read_back: true, status: st.order.status });
      }
    }
    const rest = due.filter(k => !live.includes(k) && !unread.includes(k));
    const notes = [];
    if (rest.length) notes.push(say(rest));
    if (live.length) notes.push(`Hyperliquid shows its ${names(live)} placed though the answer was lost: check on the Perps page that ${live.length > 1 ? 'they still match' : 'it still matches'} the position.`);
    if (unread.length) notes.push(`Whether its ${names(unread)} was placed (its answer was lost) couldn't be read from Hyperliquid, and RektBull has stopped trying: check the Perps page, and set ${unread.length > 1 ? 'them' : 'it'} there if ${unread.length > 1 ? 'they aren\'t' : 'it isn\'t'}.`);
    return finish(notes.join(' ') || null);
  };
  const entry = [...past].reverse().find(x => x.filled && !x.exit && Number(x.avg_px) > 0 && Number(x.size) > 0);
  if (!due.length) return finish(null);
  if (!entry) return handBack(k => left(k, 'its fill price couldn\'t be read'));
  if (Date.now() - new Date(r.exits_missing_since).getTime() > EXITS_GIVE_UP_MS) return handBack(k => left(k, `RektBull tried for ${EXITS_GIVE_UP_MS / 60000} minutes`));
  if (!g || g.status !== 'active' || new Date(g.valid_until).getTime() < Date.now() + 30000) return handBack(k => left(k, 'automatic trading ended for this account first'));
  // A copy is closed only when its close has filled: one queued, being sent or read back is waited for (its close cancels
  // what's placed; placing during it could leave one behind), and one that failed leaves the copy to protect.
  let closedSz = 0;
  const closeOids = new Set();
  if (r.follow_id) {
    const { rows: [c] } = await db.query('SELECT status, close_intent FROM hl_copy_trades WHERE open_intent = $1', [r.id]);
    const { rows: closes } = await db.query(`SELECT status, result FROM hl_auto_intents WHERE close_of = $1 AND side = 'close'`, [r.id]);
    // Closed without a close of its own (outside copying, by the user or an exit): nothing of the copy is left to protect.
    if (c && c.status !== 'open' && !c.close_intent && !closes.length) return handBack(k => `The copy closed before its ${names(k)} was placed: none is needed now.`);
    if (closes.some(x => ['queued', 'sending', 'unknown'].includes(x.status))) return null; // its close is under way: next pass
    for (const x of closes.filter(y => y.status === 'done')) {
      closedSz += filledOf(x.result);
      for (const f of (Array.isArray(x.result) ? x.result : []).filter(y => y.filled && !y.exit && y.oid)) closeOids.add(Number(f.oid));
    }
    if (closedSz >= Number(entry.size) * (1 - 1e-9)) return handBack(k => `The copy closed before its ${names(k)} was placed: none is needed now.`);
  }
  let signer;
  try {
    signer = await grantSigner(g);
  } catch (err) {
    if (err.code === 'agent_key_disabled') return handBack(k => left(k, err.message));
    throw err;
  }
  const agent = await agentApproved(g);
  if (!agent.ok) {
    if (agent.unknown) return null; // tried again next pass
    await endGrant(g, agent.why);
    return handBack(k => left(k, agent.why));
  }
  const m = await markets.market(r.coin, { ms: 0 });
  const acct = await markets.account(g.wallet, { ms: 0 });
  if (acct.positions_error) return null;
  const dexOf = rules.parts(r.coin).dex;
  if (dexOf) {
    const d = (acct.dexes || []).find(x => x.dex === dexOf);
    if (!d || d.error) return null;
  }
  const pos = acct.positions.find(p => p.coin === r.coin);
  if (!pos || pos.side !== r.side) return handBack(k => `The position was closed before its ${names(k)} was placed: none is needed now.`);
  // The same position, not one opened since on the same side: nothing in this market was sold back (bought back, for a
  // short) since the open, but a copy's own closes. Otherwise its exits, at the old fill price, aren't placed.
  const fills = await hl.info({ type: 'userFills', user: g.wallet }, { ttl: 0 });
  if (!Array.isArray(fills)) return null;
  // From the open's own first fill (what the user traded before it filled was their own), else from the queue (#264 review).
  const entryOid = Number(entry?.oid);
  const filledAt = Math.min(...fills.filter(f => entryOid && Number(f.oid) === entryOid).map(f => Number(f.time)).filter(n => n > 0));
  const since = Number.isFinite(filledAt) ? filledAt : new Date(r.created_at).getTime();
  const reducing = r.side === 'long' ? 'A' : 'B';
  if (fills.some(f => f.coin === r.coin && f.side === reducing && Number(f.time) >= since && !closeOids.has(Number(f.oid)))) {
    return handBack(k => left(k, 'the position was reduced or closed since it opened, so they would no longer match it'));
  }

  // Any Hyperliquid took though its answer was lost: read back by client id, never sent twice.
  // Only one resting, triggered or filled counts as placed; one Hyperliquid rejected or cancelled isn't sent again under
  // the same client id: the user is told.
  const missing = [];
  for (const k of due) {
    const st = await hl.info({ type: 'orderStatus', user: g.wallet, oid: exitCloid(r, k) }, { ttl: 0 });
    if (st?.status === 'unknownOid') missing.push(k);
    else if (st?.order?.order?.oid && ['open', 'triggered', 'filled'].includes(st.order.status)) results.push({ exit: true, tpsl: k, oid: st.order.order.oid, status: st.order.status, read_back: true });
    else if (st?.order?.order?.oid) results.push({ exit: true, tpsl: k, status: st.order.status, read_back: true, not_placed: [k], error: `Hyperliquid shows it ${st.order.status}` });
    else return null; // couldn't be read: next pass
  }
  const mark = m.mark_px;
  if (!(mark > 0)) return null;
  // At the size opened, never more than the position now (reduce-only either way), at the open's fill price.
  const sz = H.formatSize(Math.min(Number(entry.size) - closedSz, pos.size), m.sz_decimals);
  const liqNotes = [];
  const orders = exitOrders(r, m, Number(entry.avg_px), sz, missing, { liq: pos.liquidation_px, notes: liqNotes });
  // One whose trigger the price has already passed would fire at once: not placed, and the user told.
  const passed = orders.filter(o => {
    const trig = Number(o.t.trigger.triggerPx);
    const waits = (o.t.trigger.tpsl === 'tp') === !o.b ? trig > mark : trig < mark;
    return !waits;
  });
  const placeNow = orders.filter(o => !passed.includes(o));
  if (placeNow.length) {
    try {
      await sendExits(placeNow, r, g, signer, results, { restored: true });
    } catch (err) {
      if (!(err instanceof AutoRefused)) { // no answer (the signing service or Hyperliquid): next pass, keeping what was placed
        slNote(results, liqNotes); // a confirmed stop-loss keeps its note for the pass that places the rest (#264 review)
        await record(false, null);
        throw err;
      }
      results.push({ exit: true, error: err.message, not_placed: placeNow.map(o => o.t.trigger.tpsl) });
    }
  }
  const notes = [];
  const placed = results.filter(x => x.oid).map(x => x.tpsl);
  if (placed.length) notes.push(`Its ${names(placed)} ${placed.length > 1 ? 'were' : 'was'} placed after a delay.`);
  // The stop-loss's note: this one's, once confirmed, else the one placed before (kept when only a take-profit is placed
  // now, #264 review).
  const note = slNote(results, liqNotes) || past.find(x => x.exit && x.tpsl === 'sl' && x.oid && x.liq_note)?.liq_note;
  if (note) notes.push(note);
  const refused = results.filter(x => x.error);
  if (refused.length) {
    const kinds = [...new Set(refused.flatMap(x => x.not_placed || [x.tpsl]).filter(Boolean))];
    notes.push(left(kinds.length ? kinds : missing, refused.map(x => x.error).join('; ')));
  }
  for (const o of passed) {
    notes.push(`The price (${mark}) passed its ${EXIT_NAME[o.t.trigger.tpsl]} (${o.t.trigger.triggerPx}) before it could be placed, so it wasn't: close or protect the position on the Perps page.`);
  }
  return finish(notes.join(' ') || null);
}

/**
 * A copy's close whose stop-loss or take-profit couldn't be cancelled: the cancel is sent again (cancelling one already
 * gone is harmless), under the same conditions as the read-back's (nothing signed once the grant has ended, its agent is
 * gone, or while RektBull has paused automatic trading), for up to EXITS_GIVE_UP_MS; the user was told already.
 */
async function retryCancels(r) {
  const past = Array.isArray(r.result) ? r.result : [];
  const results = [];
  const record = (done, message) => recordExits(r, results, message, done);
  const finish = message => record(true, message);
  // Stopping without having cancelled them: a read-back's note that the cancel was under way becomes the warning.
  const giveUp = () => finish(swapPending(r, cancelLeftWarning(r.coin, !r.close_of)));
  const done = new Set(past.flatMap(x => x.cancelled || []).map(Number));
  const left = [...new Set(past.flatMap(x => x.not_cancelled || []).map(Number))].filter(o => !done.has(o));
  const recheck = recheckDue(past);
  if (!left.length && !recheck) return finish(null);
  if (Date.now() - new Date(r.exits_missing_since).getTime() > EXITS_GIVE_UP_MS) return giveUp(); // the warning stands
  const why = await mayNotSign(r.grant_id);
  if (why === 'automatic trading is paused by RektBull') return null; // tried again once the pause ends
  if (why) return giveUp();
  const { rows: [g] } = await db.query('SELECT * FROM hl_auto_grants WHERE id = $1', [r.grant_id]);
  let signer;
  try {
    signer = await grantSigner(g);
  } catch (err) {
    if (err.code === 'agent_key_disabled') return giveUp();
    throw err;
  }
  const agent = await agentApproved(g);
  if (!agent.ok) {
    if (agent.unknown) return null;
    await endGrant(g, agent.why);
    return giveUp();
  }
  // Exits not yet looked for: one placed with its answer lost and unreadable at the close, or all of them when the
  // service stopped between recording a read-back close and cancelling them. Looked for again (a failed read throws).
  if (recheck) {
    const { rows: [open] } = await db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [r.close_of]);
    for (const x of (Array.isArray(open?.result) ? open.result : []).filter(e => e.exit && e.oid)) {
      // One that can't be read is taken as still resting, as at the close: cancelling is safe.
      const st = await hl.info({ type: 'orderStatus', user: g.wallet, oid: x.oid }, { ttl: 0 }).catch(() => null);
      if ((!st?.order || st.order.status === 'open') && !done.has(Number(x.oid)) && !left.includes(Number(x.oid))) left.push(Number(x.oid));
    }
    if (open) for (const { oid, st } of await unrecordedExits(open, g.wallet)) if (st.order.status === 'open' && !done.has(oid) && !left.includes(oid)) left.push(oid);
    if (!r.close_of) for (const oid of await directExits(r, g.wallet)) if (!done.has(oid) && !left.includes(oid)) left.push(oid); // HL2-1
    results.push({ exit: true, rechecked: true });
  }
  if (left.length) {
    const m = await markets.market(r.coin, { ms: 0 });
    const w = await cancelExits(left, m.asset, r, g, signer, results);
    if (w) return record(false, swapPending(r, w)); // still resting: the next pass tries again, the user told
  }
  const warned = cancelLeftWarning(r.coin, !r.close_of);
  return finish(String(r.error || '').includes(warned)
    ? r.error.replace(warned, r.close_of ? 'The copy was closed; its stop-loss and take-profit were cancelled after a delay.'
      : `Your ${r.coin} position was closed; the stop-losses and take-profits RektBull placed on it were cancelled after a delay.`)
    : swapPending(r, 'Its stop-loss and take-profit were cancelled.'));
}

/**
 * Runs fn(alive) once the grant (and the copy's follow), read again now and held FOR SHARE until fn returns, still let
 * this opening go ahead (HL2-2, as Aster's withGrantHeld): a revoke, a follow stopped or a wallet change that lands
 * meanwhile waits for that one opening, and nothing is signed once it has. fn writes nothing to the grant or the follow
 * (it would wait for its own hold). { refused } or { out }.
 */
const withGrantHeld = (g, intent, fn) => db.holdTx(async (c, alive) => { // from the hold pool: see db.holdTx
  // The grant first, then the follow: the order a wallet change ends them in (auth/walletChange.js), so the two never
  // wait for each other.
  const { rows: [now] } = await c.query('SELECT status, valid_until FROM hl_auto_grants WHERE id = $1 FOR SHARE', [g.id]);
  if (intent.follow_id) {
    const { rows: [f] } = await c.query('SELECT status FROM hl_copy_follows WHERE id = $1 FOR SHARE', [intent.follow_id]);
    if (f?.status !== 'active') return { refused: 'Not opened: you stopped copying this trader. Nothing was sent.' };
  }
  if (!now || now.status !== 'active' || new Date(now.valid_until).getTime() < Date.now() + 30000) {
    return { refused: 'Not opened: automatic trading was stopped or ended before this was sent. Nothing was sent.' };
  }
  return { out: await fn(alive) };
});

/** Signs and sends one queued order. Every check is made again against the market as it is now. */
async function execute(row) {
  const { rows: [intent] } = await db.query(`UPDATE hl_auto_intents SET status = 'sending' WHERE id = $1 AND status = 'queued' RETURNING *`, [row.id]);
  if (!intent) return; // cancelled or taken meanwhile
  let inFlight = false; // the main order is on its way: a lost answer then leaves its outcome unknown, not failed
  let sent = false; // Hyperliquid answered the main order: from here on, a failure to record it isn't a failed order
  let recorded = false;
  const results = []; // outside the try: a failure to record keeps what was placed (the copy's exits) for the read-back
  try {
    const { rows: [g] } = await db.query(`SELECT * FROM hl_auto_grants WHERE id = $1`, [intent.grant_id]);
    if (!g || g.status !== 'active' || new Date(g.valid_until).getTime() < Date.now() + 30000) return fail(intent, 'The automatic-trading grant ended before this was sent. Nothing was sent.');
    if (intent.close_of && Date.now() - new Date(intent.created_at).getTime() > COPY_CLOSE_WAIT_MS) return fail(intent, `Not sent: the copy couldn't be closed within ${COPY_CLOSE_WAIT_MS / 60000} minutes (${intent.error || 'see above'}). Close it on the Perps page.`);
    if (!intent.close_of && Date.now() - new Date(intent.created_at).getTime() > STALE_MS) return fail(intent, 'Not sent: it waited too long, and the price has moved since. Nothing was sent.');
    // An agent order names no account: Hyperliquid trades it on the account that approved the agent. So nothing is
    // signed unless Hyperliquid shows this grant's own key approved by this account, and trading for it, right now.
    let signer;
    try {
      signer = await grantSigner(g);
    } catch (err) {
      if (err.code === 'agent_key_disabled') return fail(intent, `${err.message} Automatic trading has ended for this account. Nothing was sent.`);
      throw err;
    }
    const agent = await agentApproved(g);
    if (!agent.ok) {
      if (agent.unknown) return fail(intent, `Your approved agents couldn't be read from Hyperliquid (${agent.why}), so nothing was sent.`);
      await endGrant(g, agent.why);
      return fail(intent, `${agent.why}, so automatic trading has ended for this account. Approve it again on the Perps page to restart. Nothing was sent.`);
    }
    const m = await markets.market(intent.coin, { ms: 0 });
    const mark = m.mark_px;
    if (!(mark > 0) || !(m.oracle_px > 0)) return fail(intent, `Hyperliquid shows no mark or oracle price for ${intent.coin} right now. Nothing was sent.`);
    if (Math.abs(mark - m.oracle_px) / m.oracle_px > band()) return fail(intent, `${intent.coin}'s mark price (${mark}) and oracle price (${m.oracle_px}) are more than ${band() * 100}% apart, so the market may be off. Nothing was sent.`);
    const readAt = new Date(); // a direct close covers the automatic opens recorded as filled before this read (HL2-1)
    const acct = await markets.account(g.wallet, { ms: 0 });
    if (acct.positions_error) return fail(intent, `${acct.positions_error}. Nothing was sent.`);
    // A HIP-3 market's positions are on its own dex: that dex must have been read, or a position there would look absent.
    const dexOf = rules.parts(intent.coin).dex;
    if (dexOf) {
      const d = (acct.dexes || []).find(x => x.dex === dexOf);
      if (!d || d.error) return fail(intent, `Your ${dexOf} positions couldn't be read from Hyperliquid (${d?.error || acct.dexes_error || 'that dex isn\'t listed'}). Nothing was sent.`);
    }
    const pos = acct.positions.find(p => p.coin === intent.coin) || null;
    let closeFee = null; // the fee a close carried, for its Points
    let warning = null; // something the user must see on an order that otherwise went through
    let rest = null; // a copy's close that took only part of it: what the user is told as the rest is queued
    let exitsMissing = false; // an open that filled without all its exits: placed by the next passes (restoreExits)

    if (intent.side === 'close') {
      // Nothing held: the copy is closed already (by its own stop-loss or take-profit, or outside copying). Its exits,
      // one placed with its answer lost included, are still looked for and cancelled, as after a close.
      if (!pos && intent.close_of) return failClosed(intent, `There is no ${intent.coin} position to close: the copy is already closed. Nothing was sent.`, g.wallet);
      if (!pos) return fail(intent, `There is no ${intent.coin} position to close.`);
      let size = pos.size;
      let exits = [];
      if (intent.close_of) { // a copy's close: only what the copy itself opened, never the user's own position
        let c;
        try {
          c = await copiedSize(intent, pos, g.wallet);
        } catch (err) { // Hyperliquid couldn't be read: the close waits and is tried again, it isn't dropped
          c = { wait: `what the copy filled couldn't be read from Hyperliquid (${err.message})` };
        }
        if (c.wait) return later(intent, `Waiting: ${c.wait}. Nothing was sent yet; it's tried again shortly.`);
        if (c.none) {
          // The copy's exits still resting are cancelled, as after a close (its own exit closed it, or something else
          // reduced the position): recorded with the failed close, so the next passes finish it if this stops.
          if (c.exits?.length) return failClosed(intent, `Nothing to close: ${c.none}. Nothing was sent.`, g.wallet);
          return fail(intent, `Nothing to close: ${c.none}. Nothing was sent.`);
        }
        size = c.size;
        exits = c.exits;
      }
      const sz = H.formatSize(size, m.sz_decimals);
      if (!intent.close_of && Number(sz) > 0) {
        // A direct close, of the whole position (HL2-1): once it closes all of it, the stop-losses and take-profits of the
        // automatic opens it closed are cancelled, as a copy's close cancels its copy's. What it covers is recorded before
        // it's sent, so a lost answer, or a stop while sending, still leaves it to the read-back (settle). A close is
        // never held up by that write: one that fails is logged, and the close goes on.
        results.push({ exit: true, covers: { side: pos.side, size: Number(sz), before: readAt.toISOString() } });
        await db.query(`UPDATE hl_auto_intents SET result = $2 WHERE id = $1 AND status = 'sending'`, [intent.id, JSON.stringify(results)])
          .catch(err => logger.warn('direct perps close: what it covers not recorded before sending', { intent: intent.id, error: err.message }));
      }
      if (!(Number(sz) > 0)) return fail(intent, `What copying opened in ${intent.coin} is smaller than Hyperliquid's smallest order. Nothing was sent.`);
      const isBuy = pos.side === 'short';
      const order = H.orderWire({ asset: m.asset, isBuy, px: H.slippagePrice(mark, isBuy, band(), m.sz_decimals), sz, reduceOnly: true, tif: 'Ioc', cloid: cloidOf(intent) });
      // The fee on a close (feeFor): a position can always be closed, whatever is approved (relay.js).
      const bf = relay.builder() ? agent.ap.builder_fee : null;
      const b = feeFor(intent, { close: true, pos, approved: bf?.approved_tenths_bps ?? 0 });
      closeFee = b;
      const action = await signed(H.orderAction([order], { builder: b }), intent, g, signer);
      inFlight = true;
      results.push(...await send(action));
      inFlight = false;
      sent = true;
      const closed = results.filter(x => x.filled && !x.exit).reduce((a, x) => a + Number(x.size), 0);
      if (intent.close_of && closed < Number(sz) * (1 - 1e-9)) {
        // Only part of the copy closed: its stop-loss and take-profit stay (they protect the rest), and the rest is sent
        // again, queued in the same transaction that records this close (below).
        rest = `Hyperliquid closed ${closed} of the copy's ${sz} ${intent.coin}`;
      } else if (exits.length) {
        warning = await cancelExits(exits, m.asset, intent, g, signer, results);
      } else if (!intent.close_of && closed >= Number(sz) * (1 - 1e-9)) {
        // The whole position closed directly: what it left resting is cancelled now; what can't be read or cancelled is
        // left to the next passes (retryCancels), the user told. Only part closed: they stay, protecting what's left.
        let left;
        try {
          left = await directExits({ ...intent, result: results }, g.wallet);
        } catch (err) {
          results.push({ exit: true, not_cancelled: [], recheck: true, error: err.message });
          warning = cancelLeftWarning(intent.coin, true);
        }
        if (left?.length) warning = await cancelExits(left, m.asset, intent, g, signer, results);
      }
    } else {
      // Only under the terms the signing service has: the user's latest, delivered (it refuses anything else too).
      if (!g.terms_delivered_at) return fail(intent, 'Not opened: RektBull\'s signing service doesn\'t have your latest terms. Sign them again on the Perps page. Nothing was sent.');
      if (Number(intent.size_usd) > Number(g.max_trade_usd)) return fail(intent, `Not opened: $${Number(intent.size_usd)} is over your per-trade amount of $${Number(g.max_trade_usd)} (changed since it was queued). Nothing was sent.`);
      // The market rules (hyperliquid/rules.js), on the market as it is now; the signing service checks them again, at
      // the book's share exactly, so this sizes a little under it (a book that thinned meanwhile still passes there).
      const a = await rules.assess(m, { side: intent.side, optIns: g.opt_ins || {}, shareSlack: SIZE_UNDER_SHARE });
      const why = rules.why(a);
      if (why) return fail(intent, `Not opened in ${intent.coin}: ${why}. Nothing was sent.`);
      // A pause made after this was queued holds for it too (closes are never paused).
      if (await services.isPaused('perps') || (intent.follow_id && await services.isPaused('perps_copy'))) return fail(intent, 'Not opened: RektBull paused this for now. Nothing was sent.');
      // The 24-hour limit again, against what was sent or may have filled since it was queued (one sender at a time).
      const used = await usedToday(intent.account_id, { except: intent.id, statuses: SENT });
      if (used + Number(intent.size_usd) > Number(g.max_day_usd)) return fail(intent, `Not opened: it would make $${used + Number(intent.size_usd)} in 24 hours, over your $${Number(g.max_day_usd)} a day. Nothing was sent.`);
      // Where the user was last seen: RektBull's servers send this, so the venue can't check it. Closing always works.
      const where = require('../compliance/regions').placeBlocked(g.country, ['hyperliquid', 'hyperliquid_auto']);
      if (where) return fail(intent, `Not opened: ${where}. Nothing was sent; closing positions still works.`);
      const isBuy = intent.side === 'long';
      if (pos && pos.side !== intent.side) return fail(intent, `You hold a ${pos.side} in ${intent.coin}; an automatic ${intent.side} would close or flip it. Close it first. Nothing was sent.`);
      if (pos && pos.margin_mode !== 'isolated') return fail(intent, `You hold a cross-margin ${intent.coin} position; automatic trading only uses isolated margin. Nothing was sent.`);
      if (pos && pos.leverage > g.max_leverage) return fail(intent, `Your ${intent.coin} position uses ${pos.leverage}x, over your grant's ${g.max_leverage}x. Nothing was sent.`);
      // Opening needs its fee approved: the user's own rate on an order they queued; on one RektBull decided, RektBull's
      // full schedule (0.05% to open, up to 0.10% to close at a profit), so its close can carry what's due.
      const b = feeFor(intent, { close: false });
      if (b) {
        const { ap } = agent;
        const ok = decided(intent) ? ap.builder_fee?.auto_approved : ap.builder_fee?.approved;
        if (!ok) {
          return fail(intent, decided(intent)
            ? `RektBull's fees on the trades it decides (${H.feeRate(relay.decidedRates().open)} to open, ${H.feeRate(relay.decidedRates().profitClose)} to close at a profit) aren't approved on this account${ap.builder_fee?.error ? ` (${ap.builder_fee.error})` : ''}. Approve them on the Perps page. Nothing was sent.`
            : `RektBull's ${H.feeRate(b.f)} fee isn't approved on this account${ap.builder_fee?.error ? ` (${ap.builder_fee.error})` : ''}. Approve it on the Perps page. Nothing was sent.`);
        }
      }
      // At most the book's share (HL_AUTO_BOOK_SHARE_PCT of what it would close into, within the band): sized down, with why.
      let sizeUsd = Number(intent.size_usd);
      if (sizeUsd > a.cap_usd) {
        warning = `Sized down from $${sizeUsd} to $${a.cap_usd}: ${intent.coin}'s book within ${band() * 100}% of the mark holds only enough for that (RektBull keeps each automatic order to ${env.hlAutoBookSharePct}% of it, so it can be closed again).`;
        sizeUsd = a.cap_usd;
      }
      if (sizeUsd < MIN_ORDER_USD) return fail(intent, `Not opened: ${intent.coin}'s book is too thin for even Hyperliquid's smallest order within ${band() * 100}% of the mark. Nothing was sent.`);
      const sz = H.formatSize(sizeUsd / mark, m.sz_decimals);
      if (!(Number(sz) > 0)) return fail(intent, `$${sizeUsd} is less than the smallest ${intent.coin} order. Nothing was sent.`);
      const entry = H.orderWire({ asset: m.asset, isBuy, px: H.slippagePrice(mark, isBuy, band(), m.sz_decimals), sz, reduceOnly: false, tif: 'Ioc', cloid: cloidOf(intent) });
      // The last read of the grant and the copy's follow, held (FOR SHARE) until the leverage change and the open are
      // answered (HL2-2, as on Aster): a stop of automatic trading, a follow stopped or a wallet change that lands
      // meanwhile waits for this one opening, and nothing is signed once it has. Each signature is asked for only while
      // the hold is still alive (a hold lost may mean a stop went through). The open's exits, which only protect it, are
      // placed after, whatever happens meanwhile.
      let h;
      try {
        h = await withGrantHeld(g, intent, async alive => {
          if (!pos) {
            await alive();
            const lev = H.updateLeverageAction({ asset: m.asset, isCross: false, leverage: intent.leverage });
            const levAction = await signed(lev, intent, g, signer, { held: true });
            await alive(); // and again once it's signed, just before it's posted: lost while signing, nothing is sent (#271 review)
            await send(levAction);
          }
          await alive();
          const entryAction = await signed(H.orderAction([entry], { builder: b }), intent, g, signer, { held: true });
          await alive();
          inFlight = true;
          const filled = await send(entryAction);
          inFlight = false;
          sent = true;
          results.push(...filled);
          return filled.find(x => x.filled);
        });
      } catch (err) {
        if (err.endGrantWhy) await endGrant(g, err.endGrantWhy); // the hold let go: see signed()
        throw err;
      }
      if (h.refused) return fail(intent, h.refused);
      const f = h.out;
      if (f && EXIT_KINDS(intent).length) {
        // The stop and the take-profit: reduce-only, so they can only close what was opened. What isn't placed now is
        // placed by the next passes (restoreExits), which read back by client id what was.
        let liq = null;
        const liqNotes = [];
        try {
          // The position's liquidation price as Hyperliquid shows it now (AS2-4): unread, the stop is placed as asked.
          // Read only for a stop-loss, and for at most LIQ_READ_MS, so the exits aren't held up by a slow read (#264 review).
          liq = EXIT_KINDS(intent).includes('sl') ? await liqOf(g.wallet, intent.coin) : null;
          await sendExits(exitOrders(intent, m, f.avg_px, H.formatSize(f.size, m.sz_decimals), EXIT_KINDS(intent), { liq, notes: liqNotes }), intent, g, signer, results);
        } catch (err) {
          results.push({ exit: true, error: `The stop-loss or take-profit couldn't be placed yet: ${err.message}.` });
        }
        // The stop-loss's note only once Hyperliquid confirms it (an order id), kept with it though a take-profit after
        // it fails, and recorded on it so a later message keeps it (#264 review).
        const note = slNote(results, liqNotes);
        if (note) warning = warning ? `${warning} ${note}` : note;
        if (missingExits(intent, results).length) {
          exitsMissing = true;
          warning = warning ? `${warning} ${EXITS_PENDING}` : EXITS_PENDING;
        }
      }
    }
    const filledUsd = results.filter(x => x.filled && !x.exit).reduce((s, x) => s + x.size * x.avg_px, 0);
    const refusedAll = results.length && results.filter(x => !x.exit).every(x => x.error);
    await db.tx(async c => {
      if (rest && !refusedAll) warning = await closeRest(intent, rest, c);
      await c.query(
        `UPDATE hl_auto_intents SET status = $2, result = $3, filled_usd = $4, error = $5, finished_at = now(),
           exits_missing_since = CASE WHEN $6 THEN now() END WHERE id = $1`,
        [intent.id, refusedAll ? 'failed' : 'done', JSON.stringify(results), Math.round(filledUsd * 100) / 100, refusedAll ? results.map(x => x.error).join(' ') : warning, (exitsMissing && !refusedAll) || cancelLeft(results)],
      );
    });
    recorded = true;
    logger.info('automatic perps order sent', { intent: intent.id, filled_usd: filledUsd });
    await finished(intent.id);
    const charged = intent.side === 'close' ? closeFee : feeFor(intent, { close: false });
    if (charged && filledUsd > 0) {
      await require('../rewards/points').safeCredit({ accountId: intent.account_id, source: 'perps_auto', ref: intent.id, feeUsd: filledUsd * charged.f / 100000 });
    }
  } catch (err) {
    // Hyperliquid's own refusal (AutoRefused from send) means nothing was placed; a lost answer means it may have been.
    // (A rate limit, RektBull's own or Hyperliquid's 429, is the one error known to have sent nothing.)
    // What a direct close covers is kept with it (unknown keeps only its results' exit entries), for the read-back (HL2-1).
    if (inFlight && !(err instanceof AutoRefused) && !(err.isHyperliquid && err.status === 503)) return unknown(intent, `No answer from Hyperliquid (${err.message}).`, results);
    // Recorded already: what failed came after (it's logged, and the order stands as recorded).
    if (recorded) return logger.error('automatic perps order recorded, then failed', { intent: intent.id, error: err.message });
    // Sent and answered, but not recorded: read back from Hyperliquid like a lost answer, never taken as not sent.
    if (sent) return unknown(intent, `It was sent, but its result couldn't be recorded (${err.message}).`, results);
    // A copy's close that couldn't be sent for want of an answer (the signing service, a read): it waits and is tried
    // again, as when it can't be sized, until COPY_CLOSE_WAIT_MS; the trader's close is never just dropped.
    if (intent.close_of && !inFlight && !(err instanceof AutoRefused)) return later(intent, `Waiting: ${err.message}. Nothing was sent yet; it's tried again shortly.`);
    await fail(intent, err instanceof AutoRefused || err.isHyperliquid ? err.message : `Not sent: ${err.message}`);
  }
}

/**
 * Once a copy is closed, its own stop-loss and take-profit are cancelled: they were placed at the copy's size, and left
 * resting they could later close a position the user holds themselves in the same coin. They're cancelled after the
 * close, not before, so a close that doesn't go through leaves the copy still protected. Returns a warning for the
 * user when one couldn't be cancelled (null when all were).
 */
async function cancelExits(oids, asset, intent, g, signer, results) {
  // At most 20 to an action, as the relay's rules allow (relay.check): a direct close can leave more (#271 review). Each
  // batch is recorded on its own, so one refused leaves only its own to the next passes (retryCancels).
  if (oids.length > CANCELS_PER_ACTION) {
    let warning = null;
    for (let i = 0; i < oids.length; i += CANCELS_PER_ACTION) {
      warning = (await cancelExits(oids.slice(i, i + CANCELS_PER_ACTION), asset, intent, g, signer, results)) || warning;
    }
    return warning;
  }
  try {
    const answer = await hl.exchange(await signed({ type: 'cancel', cancels: oids.map(o => ({ a: asset, o })) }, intent, g, signer));
    const statuses = answer?.status === 'ok' ? answer.response?.data?.statuses || [] : [];
    // "already canceled, or filled": Hyperliquid may have cancelled it itself when the position closed.
    const left = oids.filter((o, i) => statuses[i] !== 'success' && !/already canceled/i.test(statuses[i]?.error || ''));
    results.push({ exit: true, cancelled: oids.filter(o => !left.includes(o)), ...(left.length ? { not_cancelled: left } : {}) });
    if (!left.length) return null;
    logger.error('copy closed, but its stop-loss or take-profit couldn\'t be cancelled', { intent: intent.id, left, answer });
  } catch (err) {
    results.push({ exit: true, not_cancelled: oids, error: err.message });
    logger.error('copy closed, but its stop-loss or take-profit couldn\'t be cancelled', { intent: intent.id, error: err.message });
  }
  return cancelLeftWarning(intent.coin, !intent.close_of);
}
const CANCELS_PER_ACTION = 20;
const cancelLeftWarning = (coin, direct = false) => (direct
  ? `Your ${coin} position was closed, but a stop-loss or take-profit RektBull placed on it couldn't be cancelled: cancel it on the Perps page, or it could close part of a ${coin} position you open later. RektBull keeps trying for ${EXITS_GIVE_UP_MS / 60000} minutes.`
  : `The copy was closed, but its stop-loss or take-profit couldn't be cancelled: cancel it on the Perps page, or it could close part of your own ${coin} position. RektBull keeps trying for ${EXITS_GIVE_UP_MS / 60000} minutes.`);
// Recorded with a copy's close read back as filled, until its exits' cancel has gone through (or not): see settle().
const cancelPending = coin => `Its stop-loss and take-profit are being cancelled: if this note stays, cancel them on the Perps page, or they could close part of your own ${coin} position.`;
/** The row's error with that note replaced by `to`; null when it has none. */
const swapPending = (r, to) => {
  const e = String(r.error || '');
  return e.includes(cancelPending(r.coin)) ? e.replace(cancelPending(r.coin), to).replace(/\s+$/, '') : null;
};
const cancelLeft = results => results.some(x => x.exit && (x.not_cancelled?.length || x.recheck));
/** Whether a close's copy has exits still to look for (a recheck marker not followed by a recheck). */
const recheckDue = result => {
  const r = Array.isArray(result) ? result : [];
  return r.some(x => x.recheck) && !r.some(x => x.rechecked);
};

/** One pass of the trade service: end lapsed grants, honour the emergency stop, send what's queued. */
async function tick() {
  if (!env.hlAutoEnabled) {
    // Switched off: nothing is sent, but the keys of grants that ended are still disabled.
    await keys.retire().catch(err => logger.error('hyperliquid agent keys not retired yet', { error: err.message }));
    return;
  }
  const client = await db.getPool().connect();
  try {
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!lock.ok) return;
    let retiring = null;
    try {
      await db.query(`UPDATE hl_auto_grants SET status = 'expired', ended_at = now() WHERE status = 'active' AND valid_until <= now()`);
      // The keys of grants that ended, and of keys left unapproved, are ended first thing, alongside the work below
      // rather than before it: a slow signing service or KMS never holds up protection, and a stalled pass never holds
      // up a key's end. Awaited before the pass ends; one that fails is tried next pass.
      retiring = keys.retire().catch(err => logger.error('hyperliquid agent keys not retired yet', { error: err.message }));
      // An order that was being sent when a service stopped: its outcome is unknown, so it isn't sent again; it counts
      // at its full amount until Hyperliquid says what filled.
      await db.query(`UPDATE hl_auto_intents SET status = 'unknown', error = 'The trade service stopped while sending this; RektBull is checking with Hyperliquid. Check your positions on the Perps page.', finished_at = now() WHERE status = 'sending' AND created_at < now() - interval '10 minutes'`);
      await reconcile();
      // Protection first, and not held up by RektBull's pause: an open's missing stop-loss and take-profit.
      await restoreExits();
      if (await stops.isStopped('auto_trading')) {
        await db.query(`UPDATE hl_auto_intents SET status = 'cancelled', error = 'Cancelled: automatic trading was paused by RektBull. Nothing was sent.', finished_at = now() WHERE status = 'queued'`);
        return;
      }
      // Orders never tried first: a copy's close waiting to be sized (tried_at) never holds up the rest.
      const { rows } = await db.query(`SELECT * FROM hl_auto_intents WHERE status = 'queued' ORDER BY tried_at NULLS FIRST, created_at LIMIT 10`);
      for (const i of rows) await (i.side === 'close' ? usage.protective(() => execute(i)) : execute(i)).catch(err => logger.error('automatic perps order failed', { intent: i.id, error: err.message }));
    } finally {
      await retiring;
      // Keys accounts asked for are made after protection and queued orders, so a slow make never holds those up.
      await keys.provision().catch(err => logger.error('hyperliquid agent keys not made yet', { error: err.message }));
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

/**
 * Sends queued orders now, between passes: a copy the trades feed just queued (hyperliquid/copyStream.js). Takes the
 * sender's lock, waiting up to `waitMs` for a pass that holds it (which may have picked its orders before these were
 * queued); if the pass keeps it longer, the next pass sends them. Sends nothing under the emergency stop (the pass
 * cancels what's queued). Resolves to what it did.
 */
async function sendNow({ waitMs = 2000 } = {}) {
  if (!env.hlAutoEnabled) return { skipped: 'off' };
  const client = await db.getPool().connect();
  try {
    let got = false;
    for (let i = 0; i <= Math.ceil(waitMs / 250) && !got; i++) {
      ({ rows: [{ ok: got }] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]));
      if (!got) await new Promise(r => setTimeout(r, 250));
    }
    if (!got) return { skipped: 'a pass is sending' };
    try {
      if (await stops.isStopped('auto_trading')) return { stopped: true };
      const { rows } = await db.query(`SELECT * FROM hl_auto_intents WHERE status = 'queued' AND tried_at IS NULL ORDER BY created_at LIMIT 10`);
      for (const i of rows) await (i.side === 'close' ? usage.protective(() => execute(i)) : execute(i)).catch(err => logger.error('automatic perps order failed', { intent: i.id, error: err.message }));
      return { sent: rows.length };
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

async function overview(account, { place } = {}) {
  // A visit: where the user is now, for the next automatic open (as Polymarket's automatic entries do).
  if (place !== undefined) await db.query(`UPDATE hl_auto_grants SET country = $2, seen_at = now() WHERE account_id = $1 AND status = 'active'`, [account.id, place]);
  const [g, { rows }] = await Promise.all([
    db.query(`SELECT * FROM hl_auto_grants WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`, [account.id]),
    db.query(`SELECT * FROM hl_auto_intents WHERE account_id = $1 ORDER BY created_at DESC LIMIT 50`, [account.id]),
  ]);
  const grantRow = g.rows[0] || null;
  return { ...status(), grant: presentGrant(grantRow), used_24h_usd: grantRow ? await usedToday(account.id) : 0, intents: rows.map(presentIntent) };
}

async function cancel(account, id) {
  const { rows } = await db.query(`UPDATE hl_auto_intents SET status = 'cancelled', finished_at = now() WHERE id = $1 AND account_id = $2 AND status = 'queued' RETURNING *`, [id, account.id]);
  if (!rows.length) no('Only a queued order can be cancelled.', 409, 'not_queued');
  return presentIntent(rows[0]);
}

module.exports = {
  AGENT_NAME, MAX_DAYS, MIN_ORDER_USD, AutoRefused, whyOff, activeGrant, presentIntent, status, checkLimits, grantValidUntil, grant, setTerms, revoke, queue, execute, tick, sendNow, overview, cancel,
  reconcile, restoreExits, notifyCancelled, exitCloid, cloidOf, agentApproved, _resetNonce: () => { lastNonce = 0; }, _fillsSince: fillsSince, _exitOrders: exitOrders, _liqOf: liqOf,
};
